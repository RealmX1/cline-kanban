import { randomUUID } from "node:crypto";
import type {
	ClaudeAccountUsageAnomalyRecord,
	ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesRequest,
	ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesResponse,
	ClaudeAccountUsageMonitorAcknowledgeAnomalyRequest,
	ClaudeAccountUsageMonitorAcknowledgeAnomalyResponse,
	ClaudeAccountUsageMonitorListHistoryRequest,
	ClaudeAccountUsageMonitorListHistoryResponse,
	ClaudeAccountUsageMonitorPollNowRequest,
	ClaudeAccountUsageMonitorPollNowResponse,
	ClaudeAccountUsageMonitorSettingsPatch,
	ClaudeAccountUsageMonitorStatus,
	ClaudeAccountUsageSampleClassification,
	ClaudeAccountUsageSampleRecord,
	ClaudeSessionWeeklyShare,
	RuntimeClaudeAccountUsageMonitorSnapshot,
} from "../core/claude-account-usage-monitor-contract";
import type { PeerClaudeActivityRequest, PeerClaudeActivityResult } from "../core/device-account-usage-contract";
import {
	type ClaudeAccountUsageMonitorStore,
	createClaudeAccountUsageMonitorStore,
	createInMemoryFallbackClaudeAccountUsageMonitorStore,
} from "./claude-account-usage-monitor-store";
import { type ClaudeAccountUsageProbe, createPersistentPtyClaudeUsageProbe } from "./claude-account-usage-probe";
import {
	createLocalClaudeActivityDetector,
	type LocalClaudeActivityDetector,
	type WorkspaceTaskSessionSummaryEntry,
} from "./local-claude-activity-detector";
import { createPeerActivityVerifier } from "./peer-activity";
import { calculateSessionWeeklyShare } from "./session-weekly-share";
import { compareUsageAccounts, evaluateClaudeUsageDelta, reconcilePeerActivity } from "./usage-delta-anomaly-evaluator";

const MANUAL_POLL_COOLDOWN_MS = 30_000;
const MANUAL_POLL_FAILURE_COOLDOWN_MS = 10_000;
const INITIAL_STARTUP_POLL_DELAY_MS = 2_000;
const RATE_LIMIT_BACKOFF_SCHEDULE_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000] as const;

export interface ClaudeAccountUsageMonitorServiceOptions {
	checkPeerActivity?: (request: PeerClaudeActivityRequest, signal: AbortSignal) => Promise<PeerClaudeActivityResult>;
	peerActivityDetector?: LocalClaudeActivityDetector;
	storageDatabasePath: string;
	previousDatabasePath?: string;
	probeWorkingDirectoryPath: string;
	listKanbanSessionSummaries: () => WorkspaceTaskSessionSummaryEntry[];
	onSnapshotUpdated?: (snapshot: RuntimeClaudeAccountUsageMonitorSnapshot) => void;
	warn?: (message: string) => void;
	probe?: ClaudeAccountUsageProbe;
	activityDetector?: LocalClaudeActivityDetector;
	store?: ClaudeAccountUsageMonitorStore;
	env?: NodeJS.ProcessEnv;
	initialStartupPollDelayMs?: number;
	manualPollCooldownMs?: number;
	now?: () => number;
}

export interface ClaudeAccountUsageMonitorService {
	checkLocalActivity: (request: PeerClaudeActivityRequest) => Promise<PeerClaudeActivityResult>;
	start: () => void;
	close: () => Promise<void>;
	observeKanbanSessionSummaries: (entries: readonly WorkspaceTaskSessionSummaryEntry[]) => void;
	getSnapshot: () => RuntimeClaudeAccountUsageMonitorSnapshot;
	listHistory: (request: ClaudeAccountUsageMonitorListHistoryRequest) => ClaudeAccountUsageMonitorListHistoryResponse;
	updateSettings: (patch: ClaudeAccountUsageMonitorSettingsPatch) => Promise<RuntimeClaudeAccountUsageMonitorSnapshot>;
	pollNow: (request?: ClaudeAccountUsageMonitorPollNowRequest) => Promise<ClaudeAccountUsageMonitorPollNowResponse>;
	acknowledgeAnomaly: (
		request: ClaudeAccountUsageMonitorAcknowledgeAnomalyRequest,
	) => ClaudeAccountUsageMonitorAcknowledgeAnomalyResponse;
	acknowledgeAllAnomalies: (
		request: ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesRequest,
	) => ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesResponse;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) {
		return false;
	}
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function isClaudeAccountUsageMonitorAutoStartDisabledByEnvironment(
	env: NodeJS.ProcessEnv = process.env,
	hasInjectedProbe: boolean = false,
): boolean {
	if (isTruthyEnvFlag(env.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED)) {
		return true;
	}
	if (hasInjectedProbe || isTruthyEnvFlag(env.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_FORCE_ENABLE_IN_TEST)) {
		return false;
	}
	return isTruthyEnvFlag(env.VITEST) || env.NODE_ENV === "test";
}

function initializeMonitorStoreSafely(input: {
	injectedStore?: ClaudeAccountUsageMonitorStore;
	storageDatabasePath: string;
	previousDatabasePath?: string;
	disabledByEnvironment: boolean;
	warn?: (message: string) => void;
}): { store: ClaudeAccountUsageMonitorStore; initErrorMessage: string | null } {
	if (input.injectedStore) {
		return { store: input.injectedStore, initErrorMessage: null };
	}
	if (input.disabledByEnvironment) {
		return {
			store: createInMemoryFallbackClaudeAccountUsageMonitorStore(),
			initErrorMessage: null,
		};
	}
	try {
		return {
			store: createClaudeAccountUsageMonitorStore(input.storageDatabasePath, input.previousDatabasePath, input.warn),
			initErrorMessage: null,
		};
	} catch (error) {
		const message = `监测数据库初始化失败（已降级为内存模式）：${error instanceof Error ? error.message : String(error)}`;
		input.warn?.(`[claude-account-usage-monitor] ${message}`);
		return {
			store: createInMemoryFallbackClaudeAccountUsageMonitorStore(),
			initErrorMessage: message,
		};
	}
}

export function createClaudeAccountUsageMonitorService(
	options: ClaudeAccountUsageMonitorServiceOptions,
): ClaudeAccountUsageMonitorService {
	const now = options.now ?? (() => Date.now());
	const env = options.env ?? process.env;
	const manualPollCooldownMs = options.manualPollCooldownMs ?? MANUAL_POLL_COOLDOWN_MS;
	const initialStartupPollDelayMs = options.initialStartupPollDelayMs ?? INITIAL_STARTUP_POLL_DELAY_MS;
	const disabledByEnvironment = isClaudeAccountUsageMonitorAutoStartDisabledByEnvironment(
		env,
		options.probe !== undefined,
	);

	const { store, initErrorMessage } = initializeMonitorStoreSafely({
		injectedStore: options.store,
		storageDatabasePath: options.storageDatabasePath,
		previousDatabasePath: options.previousDatabasePath,
		disabledByEnvironment,
		warn: options.warn,
	});

	const probe =
		options.probe ??
		createPersistentPtyClaudeUsageProbe({
			probeWorkingDirectoryPath: options.probeWorkingDirectoryPath,
			env,
			now,
		});
	const activityDetector =
		options.activityDetector ??
		createLocalClaudeActivityDetector({
			listKanbanSessionSummaries: options.listKanbanSessionSummaries,
			env,
			warn: options.warn,
			now,
		});

	const initialSample = store.getLatestSample();
	let baselineAnchorSample: ClaudeAccountUsageSampleRecord | null = store.getBaselineAnchorSample();
	let status: ClaudeAccountUsageMonitorStatus =
		initErrorMessage !== null
			? "probe_error"
			: !disabledByEnvironment && store.getSettings().enabled
				? "starting_probe"
				: "disabled";
	let latestSample: ClaudeAccountUsageSampleRecord | null = initialSample;
	let cachedWeeklyShare: ClaudeSessionWeeklyShare | undefined;
	let lastSampleClassification: ClaudeAccountUsageSampleClassification | null = initialSample?.classification ?? null;
	let lastPollAttemptAtEpochMs: number | null = initialSample?.sampledAtEpochMs ?? null;
	let lastSuccessfulPollAtEpochMs: number | null = initialSample?.sampledAtEpochMs ?? null;
	let lastPollSucceeded = false;
	let hasVerifiedReading = false;
	let nextScheduledPollAtEpochMs: number | null = null;
	let backoffUntilEpochMs: number | null = null;
	let consecutiveRateLimitCount = 0;
	const storageDegradedErrorMessage: string | null = initErrorMessage;
	let lastErrorMessage: string | null = initErrorMessage;
	let updatedAtEpochMs = now();

	let pollTimer: NodeJS.Timeout | null = null;
	let activePollPromise: Promise<{
		sample: ClaudeAccountUsageSampleRecord | null;
		anomaly: ClaudeAccountUsageAnomalyRecord | null;
		succeeded: boolean;
	}> | null = null;
	let activePollAbortController: AbortController | null = null;
	let settingsMutationQueue: Promise<unknown> = Promise.resolve();
	let closed = false;
	let started = false;

	const buildSnapshotUnsafe = (): RuntimeClaudeAccountUsageMonitorSnapshot => {
		const settings = store.getSettings();
		const latestReading =
			hasVerifiedReading && baselineAnchorSample && settings.enabled ? (latestSample?.reading ?? null) : null;
		// 每个新读数只查一次历史，复用缓存、重启验证旧样本和刷新快照均走同一入口。
		let currentSessionWeeklyShare = latestReading ? cachedWeeklyShare : undefined;
		if (latestReading && !currentSessionWeeklyShare) {
			try {
				currentSessionWeeklyShare = calculateSessionWeeklyShare(
					latestReading,
					store.listSamplesSinceWithPredecessor,
				);
				cachedWeeklyShare = currentSessionWeeklyShare;
			} catch {
				currentSessionWeeklyShare = { kind: "unavailable", reason: "missing_history" };
				options.warn?.("[claude-account-usage-monitor] 无法读取当前窗口的周用量历史");
			}
		}
		return {
			status,
			settings,
			latestReading,
			currentSessionWeeklyShare,
			lastSampleClassification,
			lastPollAttemptAtEpochMs,
			lastSuccessfulPollAtEpochMs,
			nextScheduledPollAtEpochMs,
			backoffUntilEpochMs,
			lastErrorMessage,
			probePid: probe.getProbePid(),
			openAnomalyCount: store.countOpenAnomalies(),
			latestOpenAnomaly: store.getLatestOpenAnomaly(),
			updatedAtEpochMs,
		};
	};

	const peerDetector =
		options.peerActivityDetector ??
		createLocalClaudeActivityDetector({
			baselineDetector: activityDetector,
			listKanbanSessionSummaries: options.listKanbanSessionSummaries,
			env,
			now,
		});
	const verifier = createPeerActivityVerifier({ detector: peerDetector, now, probe, snapshot: () => buildSnapshot() });
	let cachedSnapshot: RuntimeClaudeAccountUsageMonitorSnapshot = buildSnapshotUnsafe();

	const buildSnapshot = (): RuntimeClaudeAccountUsageMonitorSnapshot => {
		if (closed) {
			return cachedSnapshot;
		}
		cachedSnapshot = buildSnapshotUnsafe();
		return cachedSnapshot;
	};

	const emitSnapshot = (): RuntimeClaudeAccountUsageMonitorSnapshot => {
		if (closed) {
			return cachedSnapshot;
		}
		updatedAtEpochMs = now();
		const snapshot = buildSnapshot();
		options.onSnapshotUpdated?.(snapshot);
		return snapshot;
	};

	const clearScheduledPollTimer = (): void => {
		if (pollTimer !== null) {
			clearTimeout(pollTimer);
			pollTimer = null;
		}
		nextScheduledPollAtEpochMs = null;
	};

	const scheduleNextPoll = (delayMs: number): void => {
		clearScheduledPollTimer();
		if (closed || disabledByEnvironment || !store.getSettings().enabled) {
			return;
		}
		const safeDelayMs = Math.max(status === "auth_required" ? 5 * 60_000 : 250, Math.trunc(delayMs));
		nextScheduledPollAtEpochMs = now() + safeDelayMs;
		pollTimer = setTimeout(() => {
			pollTimer = null;
			nextScheduledPollAtEpochMs = null;
			void runPollInternal({ bypassFreshCache: false }).catch((error) => {
				options.warn?.(
					`[claude-account-usage-monitor] 后台轮询异常：${error instanceof Error ? error.message : String(error)}`,
				);
			});
		}, safeDelayMs);
		pollTimer.unref();
	};

	const runPollInternal = async (input: {
		bypassFreshCache: boolean;
	}): Promise<{
		sample: ClaudeAccountUsageSampleRecord | null;
		anomaly: ClaudeAccountUsageAnomalyRecord | null;
		succeeded: boolean;
	}> => {
		if (activePollPromise) {
			return activePollPromise;
		}

		const execute = async (): Promise<{
			sample: ClaudeAccountUsageSampleRecord | null;
			anomaly: ClaudeAccountUsageAnomalyRecord | null;
			succeeded: boolean;
		}> => {
			if (closed) {
				return { sample: null, anomaly: null, succeeded: false };
			}
			const settings = store.getSettings();
			if (disabledByEnvironment || !settings.enabled) {
				status = "disabled";
				clearScheduledPollTimer();
				emitSnapshot();
				return { sample: null, anomaly: null, succeeded: false };
			}

			clearScheduledPollTimer();
			const pollStartedAtMs = now();
			lastPollAttemptAtEpochMs = pollStartedAtMs;
			if (status === "disabled") {
				status = "starting_probe";
			}
			emitSnapshot();

			const abortController = new AbortController();
			activePollAbortController = abortController;

			const pollIntervalMs = settings.pollIntervalMinutes * 60_000;
			const minFreshFetchedAtEpochMs = Math.max(0, pollStartedAtMs - Math.floor(pollIntervalMs * 0.8));

			try {
				let probeResult: Awaited<ReturnType<ClaudeAccountUsageProbe["refresh"]>>;
				try {
					probeResult = await probe.refresh({
						minFreshFetchedAtEpochMs,
						bypassFreshCache: input.bypassFreshCache || !baselineAnchorSample,
						signal: abortController.signal,
					});
				} catch (error) {
					probeResult = {
						ok: false,
						errorKind: "probe_error",
						errorMessage: error instanceof Error ? error.message : String(error),
					};
				}

				// 关停或被停用/重启用中止的旧轮询直接退出，绝不接触已关闭 DB 或覆写新状态/定时器。
				if (closed || abortController.signal.aborted || !store.getSettings().enabled) {
					return { sample: null, anomaly: null, succeeded: false };
				}
				const completedAtMs = now();
				const accountMatch =
					probeResult.ok && latestSample ? compareUsageAccounts(latestSample.reading, probeResult.reading) : null;
				const staleReading =
					probeResult.ok &&
					latestSample &&
					probeResult.reading.fetchedAtEpochMs <= latestSample.reading.fetchedAtEpochMs;
				if (
					probeResult.ok &&
					!baselineAnchorSample &&
					latestSample &&
					(probeResult.fromFreshCache || staleReading)
				) {
					probeResult = { ok: false, errorKind: "probe_error", errorMessage: "等待 Claude 刷新读数后重建基线。" };
				} else if (staleReading && accountMatch === "unknown") {
					probeResult = {
						ok: false,
						errorKind: "probe_error",
						errorMessage: "无法确认缓存读数所属账号，等待新读数。",
					};
				}
				if (!probeResult.ok) {
					lastPollSucceeded = false;
					if (probeResult.errorKind !== "rate_limited" && !probeResult.transientReadFailure) {
						verifier.observeIdentity(null, completedAtMs);
						hasVerifiedReading = false;
					}
					lastErrorMessage = probeResult.errorMessage;
					if (probeResult.errorKind === "auth_required") {
						status = "auth_required";
						lastErrorMessage = storageDegradedErrorMessage;
						consecutiveRateLimitCount = 0;
						backoffUntilEpochMs = null;
						if (baselineAnchorSample) {
							store.clearBaseline();
							baselineAnchorSample = null;
						}
						// 保持用户的开关，未登录期间仅低频复查身份。
						scheduleNextPoll(pollIntervalMs);
					} else if (probeResult.errorKind === "rate_limited") {
						consecutiveRateLimitCount += 1;
						const backoffIndex = Math.min(
							consecutiveRateLimitCount - 1,
							RATE_LIMIT_BACKOFF_SCHEDULE_MS.length - 1,
						);
						const backoffMs = RATE_LIMIT_BACKOFF_SCHEDULE_MS[backoffIndex] ?? 60 * 60_000;
						status = "rate_limited";
						backoffUntilEpochMs = completedAtMs + backoffMs;
						scheduleNextPoll(backoffMs);
					} else {
						status = probeResult.errorKind;
						backoffUntilEpochMs = null;
						scheduleNextPoll(pollIntervalMs);
					}
					emitSnapshot();
					return { sample: null, anomaly: null, succeeded: false };
				}

				consecutiveRateLimitCount = 0;
				backoffUntilEpochMs = null;
				// 若 SQLite 初始化失败已降级为内存模式，始终保留可见告警，不被后续正常采样静默覆盖。
				lastErrorMessage = storageDegradedErrorMessage;
				lastPollSucceeded = true;
				if (accountMatch !== "same") hasVerifiedReading = false;
				lastSuccessfulPollAtEpochMs = completedAtMs;
				verifier.observeIdentity(probeResult.reading.accountUuid, probeResult.reading.fetchedAtEpochMs);
				status = storageDegradedErrorMessage !== null ? "probe_error" : "healthy";

				// 仅同账号比较缓存时间戳。其他账号的独立读数即使时间更早，也要记录换号并切断历史。
				if (latestSample && staleReading && accountMatch === "same") {
					hasVerifiedReading = true;
					scheduleNextPoll(pollIntervalMs);
					emitSnapshot();
					return { sample: latestSample, anomaly: null, succeeded: true };
				}

				const comparisonAnchor =
					baselineAnchorSample && accountMatch === "different" ? latestSample : baselineAnchorSample;
				// 归因窗口严格以读数真实采集时刻 fetchedAtEpochMs 为界：
				// 1) 起点取锚点读数的 fetchedAtEpochMs，防止缓存复用造成的窗口前移漏检本机活动；
				// 2) 终点不超过当前读数的 fetchedAtEpochMs，防止外部增长之后才启动的本机任务反向掩盖告警。
				const effectiveWindowEndMs = Math.min(completedAtMs, probeResult.reading.fetchedAtEpochMs);
				const windowStartEpochMs = comparisonAnchor
					? Math.min(comparisonAnchor.reading.fetchedAtEpochMs, effectiveWindowEndMs)
					: Math.max(0, effectiveWindowEndMs - pollIntervalMs);

				const localActivity = await activityDetector.collectLocalClaudeActivityEvidence({
					windowStartEpochMs,
					windowEndEpochMs: effectiveWindowEndMs,
					graceWindowMs: settings.localActivityGraceWindowMinutes * 60_000,
					probePid: probe.getProbePid(),
				});

				if (closed || abortController.signal.aborted || !store.getSettings().enabled) {
					return { sample: null, anomaly: null, succeeded: false };
				}

				let evaluation = evaluateClaudeUsageDelta({
					previousReading: comparisonAnchor?.reading ?? null,
					currentReading: probeResult.reading,
					localActivity,
					minimumAlertDeltaPercent: settings.minimumAlertDeltaPercent,
					lastLocalClaudeActivityAtEpochMs:
						activityDetector.getLastLocalClaudeActivityAtEpochMs(effectiveWindowEndMs),
				});

				const checkPeerActivity = options.checkPeerActivity;
				if (evaluation.classification === "unexplained_increase" && checkPeerActivity) {
					evaluation = await reconcilePeerActivity({
						evaluation,
						previousReading: comparisonAnchor?.reading ?? null,
						currentReading: probeResult.reading,
						localActivity,
						check: (request) =>
							checkPeerActivity(request, AbortSignal.any([abortController.signal, AbortSignal.timeout(15_000)])),
					});
					if (closed || abortController.signal.aborted || !store.getSettings().enabled)
						return { sample: null, anomaly: null, succeeded: false };
				}
				let anomaly: ClaudeAccountUsageAnomalyRecord | null = null;
				if (evaluation.classification === "unexplained_increase") {
					anomaly = {
						anomalyId: randomUUID(),
						detectedAtEpochMs: completedAtMs,
						previousSampledAtEpochMs: comparisonAnchor?.reading.fetchedAtEpochMs ?? null,
						accountUuid: probeResult.reading.accountUuid,
						emailAddress: probeResult.reading.emailAddress,
						summaryText: evaluation.summaryText,
						dimensionDeltas: evaluation.significantPositiveDeltas,
						breakdownDeltas: evaluation.breakdownDeltas,
						previousReading: comparisonAnchor?.reading ?? null,
						currentReading: probeResult.reading,
						localActivityEvidence: localActivity,
						status: "open",
						acknowledgedAtEpochMs: null,
						note: null,
					};
				}

				const sample: ClaudeAccountUsageSampleRecord = {
					sampleId: randomUUID(),
					sampledAtEpochMs: completedAtMs,
					classification: evaluation.classification,
					reading: probeResult.reading,
					dimensionDeltas: evaluation.dimensionDeltas,
					localActivityEvidence: localActivity,
					anomalyId: anomaly?.anomalyId ?? null,
				};

				// 仅在「本机完全空闲 + 无显著增长 + 无回落 + 无新出现维度」时保留旧基线以累积微小持续增长；
				// 一旦本机发生真实活动、出现新指标、回落、重置或触发告警，立即推进基线，防止旧活动无限延长归因窗口。
				const shouldUpdateBaselineAnchor =
					!comparisonAnchor ||
					localActivity.hasLocalClaudeActivity ||
					evaluation.classification !== "no_increase" ||
					evaluation.anyMetricDecreased ||
					evaluation.hasNewlyAppearedMetric;

				store.recordSampleAndAnomaly({
					sample,
					anomaly,
					updateBaselineAnchor: shouldUpdateBaselineAnchor,
					nowEpochMs: completedAtMs,
				});

				latestSample = sample;
				hasVerifiedReading = true;
				cachedWeeklyShare = undefined;
				if (shouldUpdateBaselineAnchor) {
					baselineAnchorSample = sample;
				}
				lastSampleClassification = sample.classification;
				scheduleNextPoll(pollIntervalMs);
				emitSnapshot();
				return { sample, anomaly, succeeded: true };
			} catch (error) {
				if (closed || abortController.signal.aborted || !store.getSettings().enabled) {
					return { sample: null, anomaly: null, succeeded: false };
				}
				const message = error instanceof Error ? error.message : String(error);
				options.warn?.(`[claude-account-usage-monitor] 轮询执行失败：${message}`);
				lastPollSucceeded = false;
				status = "probe_error";
				lastErrorMessage = `监测轮询执行异常：${message}`;
				scheduleNextPoll(pollIntervalMs);
				emitSnapshot();
				return { sample: null, anomaly: null, succeeded: false };
			} finally {
				if (activePollAbortController === abortController) {
					activePollAbortController = null;
				}
			}
		};

		const promise = execute().finally(() => {
			if (activePollPromise === promise) {
				activePollPromise = null;
			}
		});
		activePollPromise = promise;
		return promise;
	};

	const start = (): void => {
		if (started || closed) {
			return;
		}
		started = true;
		if (disabledByEnvironment || !store.getSettings().enabled) {
			status = "disabled";
			clearScheduledPollTimer();
			emitSnapshot();
			return;
		}
		status = "starting_probe";
		scheduleNextPoll(initialStartupPollDelayMs);
		emitSnapshot();
	};

	const close = async (): Promise<void> => {
		if (closed) {
			return;
		}
		closed = true;
		verifier.observeIdentity(null, now());
		clearScheduledPollTimer();
		activePollAbortController?.abort();
		try {
			await probe.dispose();
		} catch {
			// Ignore probe cleanup errors during shutdown.
		}
		// 必须等在途轮询彻底退出后再关闭 SQLite，防止关停竞态抛出 database connection is not open。
		if (activePollPromise) {
			await activePollPromise.catch(() => undefined);
		}
		store.close();
	};

	const observeKanbanSessionSummaries = (entries: readonly WorkspaceTaskSessionSummaryEntry[]): void => {
		if (closed) {
			return;
		}
		activityDetector.observeKanbanSessionSummaries(entries, now());
		peerDetector.observeKanbanSessionSummaries(entries, now());
	};

	const updateSettings = (
		patch: ClaudeAccountUsageMonitorSettingsPatch,
	): Promise<RuntimeClaudeAccountUsageMonitorSnapshot> => {
		const run = async (): Promise<RuntimeClaudeAccountUsageMonitorSnapshot> => {
			if (closed) {
				return cachedSnapshot;
			}
			const previousSettings = store.getSettings();
			const nextSettings = store.updateSettings(patch);

			if (disabledByEnvironment) {
				status = "disabled";
				clearScheduledPollTimer();
				return emitSnapshot();
			}

			if (previousSettings.enabled && !nextSettings.enabled) {
				clearScheduledPollTimer();
				activePollAbortController?.abort();
				await probe.dispose();
				if (activePollPromise) {
					await activePollPromise.catch(() => undefined);
				}
				if (closed) {
					return cachedSnapshot;
				}
				status = "disabled";
				verifier.observeIdentity(null, now());
				lastPollSucceeded = false;
				hasVerifiedReading = false;
				backoffUntilEpochMs = null;
				lastErrorMessage = storageDegradedErrorMessage;
				return emitSnapshot();
			}

			if (!previousSettings.enabled && nextSettings.enabled) {
				if (activePollPromise) {
					await activePollPromise.catch(() => undefined);
				}
				if (closed) {
					return cachedSnapshot;
				}
				status = storageDegradedErrorMessage !== null ? "probe_error" : "starting_probe";
				backoffUntilEpochMs = null;
				consecutiveRateLimitCount = 0;
				lastErrorMessage = storageDegradedErrorMessage;
				if (started) {
					scheduleNextPoll(250);
				}
				return emitSnapshot();
			}

			if (nextSettings.enabled && started && !activePollPromise && backoffUntilEpochMs === null) {
				scheduleNextPoll(nextSettings.pollIntervalMinutes * 60_000);
			}
			return emitSnapshot();
		};

		// 串行化设置切换，杜绝「暂停尚未清理完毕就重新启用」导致的定时器永久丢失或状态倒覆。
		const queued = settingsMutationQueue.then(run, run);
		settingsMutationQueue = queued.then(
			() => undefined,
			() => undefined,
		);
		return queued;
	};

	const pollNow = async (
		request: ClaudeAccountUsageMonitorPollNowRequest = {},
	): Promise<ClaudeAccountUsageMonitorPollNowResponse> => {
		if (closed) {
			return {
				outcome: "disabled",
				cooldownRemainingMs: null,
				sample: null,
				anomaly: null,
				snapshot: cachedSnapshot,
			};
		}
		const settings = store.getSettings();
		if (disabledByEnvironment || !settings.enabled) {
			return {
				outcome: "disabled",
				cooldownRemainingMs: null,
				sample: null,
				anomaly: null,
				snapshot: buildSnapshot(),
			};
		}

		if (activePollPromise) {
			const coalesced = await activePollPromise;
			return {
				outcome: "in_progress_coalesced",
				cooldownRemainingMs: null,
				sample: coalesced.sample,
				anomaly: coalesced.anomaly,
				snapshot: buildSnapshot(),
			};
		}

		const force = request.force === true;
		const currentMs = now();
		if (!force) {
			// 429 退避期内非强制手动检测遵守退避截止时间，避免连点把退避推到 60 分钟。
			if (status === "rate_limited" && backoffUntilEpochMs !== null && currentMs < backoffUntilEpochMs) {
				return {
					outcome: "cooldown_skipped",
					cooldownRemainingMs: backoffUntilEpochMs - currentMs,
					sample: null,
					anomaly: null,
					snapshot: buildSnapshot(),
				};
			}
			if (lastPollSucceeded && lastSuccessfulPollAtEpochMs !== null) {
				const elapsedMs = currentMs - lastSuccessfulPollAtEpochMs;
				if (elapsedMs >= 0 && elapsedMs < manualPollCooldownMs) {
					return {
						outcome: "cooldown_skipped",
						cooldownRemainingMs: manualPollCooldownMs - elapsedMs,
						sample: null,
						anomaly: null,
						snapshot: buildSnapshot(),
					};
				}
			} else if (!lastPollSucceeded && lastPollAttemptAtEpochMs !== null) {
				const elapsedMs = currentMs - lastPollAttemptAtEpochMs;
				if (elapsedMs >= 0 && elapsedMs < MANUAL_POLL_FAILURE_COOLDOWN_MS) {
					return {
						outcome: "cooldown_skipped",
						cooldownRemainingMs: MANUAL_POLL_FAILURE_COOLDOWN_MS - elapsedMs,
						sample: null,
						anomaly: null,
						snapshot: buildSnapshot(),
					};
				}
			}
		}

		// 手动立即检测总是绕过 80% 周期的旧缓存短路，触发真实刷新。
		const result = await runPollInternal({ bypassFreshCache: true });
		return {
			outcome: result.succeeded ? "polled" : status === "auth_required" ? "disabled" : "failed",
			cooldownRemainingMs: null,
			sample: result.sample,
			anomaly: result.anomaly,
			snapshot: buildSnapshot(),
		};
	};

	const acknowledgeAnomaly = (
		request: ClaudeAccountUsageMonitorAcknowledgeAnomalyRequest,
	): ClaudeAccountUsageMonitorAcknowledgeAnomalyResponse => {
		if (closed) {
			return { updated: false, anomaly: null, snapshot: cachedSnapshot };
		}
		const updated = store.acknowledgeAnomaly({
			anomalyId: request.anomalyId,
			status: request.status,
			note: request.note,
			acknowledgedAtEpochMs: now(),
		});
		const snapshot = updated ? emitSnapshot() : buildSnapshot();
		return {
			updated: updated !== null,
			anomaly: updated,
			snapshot,
		};
	};

	const acknowledgeAllAnomalies = (
		request: ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesRequest,
	): ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesResponse => {
		if (closed) {
			return { updatedCount: 0, snapshot: cachedSnapshot };
		}
		const updatedCount = store.acknowledgeAllOpenAnomalies({
			status: request.status,
			note: request.note,
			acknowledgedAtEpochMs: now(),
		});
		const snapshot = updatedCount > 0 ? emitSnapshot() : buildSnapshot();
		return {
			updatedCount,
			snapshot,
		};
	};

	return {
		start,
		close,
		observeKanbanSessionSummaries,
		getSnapshot: buildSnapshot,
		checkLocalActivity: verifier.check,
		listHistory: (request) =>
			closed
				? { samples: [], anomalies: [] }
				: {
						samples: store.listSamples(request.sampleLimit),
						anomalies: store.listAnomalies({ status: request.anomalyStatus, limit: request.anomalyLimit }),
					},
		updateSettings,
		pollNow,
		acknowledgeAnomaly,
		acknowledgeAllAnomalies,
	};
}
