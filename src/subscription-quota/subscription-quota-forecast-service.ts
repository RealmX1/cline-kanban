import type {
	ClaudeStatusLineRateLimitsIngestInput,
	SubscriptionQuotaAccountProjection,
	SubscriptionQuotaForecastSnapshot,
	SubscriptionQuotaNotificationChannelInput,
	SubscriptionQuotaNotificationChannelRedacted,
	SubscriptionQuotaObserverSettings,
	SubscriptionQuotaPeerReplicationResponse,
	SubscriptionQuotaProviderId,
	SubscriptionQuotaRawAccountObservation,
	SubscriptionQuotaVisibilityState,
} from "../core/subscription-quota-contract";
import { CodexDeviceUsage } from "./codex-device-usage";
import {
	buildQuotaTransitionIdempotencyKey,
	dispatchQuotaTransitionNotifications,
	type QuotaAdvisoryTransitionEvent,
} from "./external-quota-notification-dispatcher";
import {
	mergeSubscriptionQuotaAccountObservations,
	type OnlinePeerQuotaParticipant,
	resolveActivePollerLeaderInstanceId,
} from "./peer-subscription-quota-coordinator";
import { probeAntigravityQuotaReadOnly, resolveAntigravityAccountIdentity } from "./probes/antigravity-quota-probe";
import {
	computeClaudeAccountFingerprint,
	mergeClaudeStatusLineIngest,
	probeClaudeQuotaReadOnly,
	readClaudeOAuthAccessTokenReadOnly,
	readClaudeOAuthCredentialsWithKeychainFallbackReadOnly,
} from "./probes/claude-quota-probe";
import {
	parseCodexRolloutRateLimitsPayload,
	probeCodexQuotaViaAppServer,
	resolveCodexAccountIdentity,
	resolveCodexHomePathFromRolloutPath,
} from "./probes/codex-quota-probe";
import { probeKimiQuotaReadOnly, readKimiLocalCredentialsReadOnly } from "./probes/kimi-quota-probe";
import {
	buildQuotaAccountKey,
	buildQuotaPoolKey,
	type PersistedPendingQuotaNotificationEvent,
	type PersistedQuotaControlPlaneState,
	pruneDeliveredNotificationKeys,
	prunePendingOutboxEvents,
	SubscriptionQuotaControlPlaneStorage,
} from "./quota-control-plane-storage";
import { QuotaObserverCapabilityTokenManager } from "./quota-observer-capability-token";
import {
	evaluateSubscriptionQuotaPoolProjection,
	isVisibilityStateSurfaced,
	pickHigherSeverityVisibilityState,
	VISIBILITY_STATE_SEVERITY_ORDER,
} from "./subscription-quota-math-engine";

// 本地运行时唯一真相源：确定性订阅配额采集、速率预测、滞回门槛、跨设备去重与通知分发服务。
// 绝不运行任何 LLM；绝不向 Working Agent 暴露状态。

const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000;
const DEFAULT_INITIAL_POLL_DELAY_MS = 15_000;
// F13：丢弃超过 30 分钟的 Codex 历史 rollout 回扫记录，避免重启后污染实时速率与滞回状态。
const MAX_PASSIVE_ROLLOUT_EVENT_AGE_MS = 30 * 60_000;

export interface SubscriptionQuotaProviderProbes {
	probeCodex: (options: {
		samplingInstanceId: string;
		now: () => number;
		signal?: AbortSignal;
	}) => Promise<SubscriptionQuotaRawAccountObservation>;
	probeClaude: (options: {
		samplingInstanceId: string;
		previous: SubscriptionQuotaRawAccountObservation | null;
		forceBypassLiveDeferral?: boolean;
		now: () => number;
		signal?: AbortSignal;
	}) => Promise<SubscriptionQuotaRawAccountObservation>;
	probeKimi: (options: {
		samplingInstanceId: string;
		now: () => number;
		signal?: AbortSignal;
	}) => Promise<SubscriptionQuotaRawAccountObservation>;
	probeAntigravity: (options: {
		samplingInstanceId: string;
		now: () => number;
		signal?: AbortSignal;
	}) => Promise<SubscriptionQuotaRawAccountObservation>;
}

export interface CreateSubscriptionQuotaForecastServiceOptions {
	localInstanceId: string;
	localInstanceDisplayName: string;
	storage?: SubscriptionQuotaControlPlaneStorage;
	capabilityTokenManager?: QuotaObserverCapabilityTokenManager;
	probes?: Partial<SubscriptionQuotaProviderProbes>;
	pollIntervalMs?: number;
	initialPollDelayMs?: number;
	disableAutomaticBackgroundPolling?: boolean;
	now?: () => number;
	fetchImpl?: typeof fetch;
	// F02：只广播无数值失效序号（绝不在共享 WebSocket 传配额详情）！
	onGatedForecastRevisionUpdated?: (revision: number) => void;
	fetchPeerReplications?: () => Promise<SubscriptionQuotaPeerReplicationResponse[]>;
	warn?: (message: string) => void;
}

export class SubscriptionQuotaForecastService {
	readonly codexDeviceUsage: CodexDeviceUsage;
	private readonly localInstanceId: string;
	private readonly localInstanceDisplayName: string;
	private readonly storage: SubscriptionQuotaControlPlaneStorage;
	private readonly capabilityTokenManager: QuotaObserverCapabilityTokenManager;
	private readonly probes: SubscriptionQuotaProviderProbes;
	private readonly pollIntervalMs: number;
	private readonly initialPollDelayMs: number;
	private readonly disableAutomaticBackgroundPolling: boolean;
	private readonly now: () => number;
	private readonly fetchImpl?: typeof fetch;
	private readonly onGatedForecastRevisionUpdated?: (revision: number) => void;
	private readonly fetchPeerReplications?: () => Promise<SubscriptionQuotaPeerReplicationResponse[]>;
	private readonly warn?: (message: string) => void;

	private settings: SubscriptionQuotaObserverSettings;
	private state: PersistedQuotaControlPlaneState;
	private onlinePeersByInstanceId = new Map<string, OnlinePeerQuotaParticipant>();
	private initialPollTimer: ReturnType<typeof setTimeout> | null = null;
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private stopAbortController: AbortController | null = null;
	private inFlightRefreshPromise: Promise<SubscriptionQuotaForecastSnapshot> | null = null;
	private inFlightDispatchPromise: Promise<void> | null = null;
	// R3：记录异步分发期间是否又有新事件入队，在当前批次结束后立即追加调度，绝不丢事件。
	private outboxDispatchRequestedWhileInFlight = false;
	private forecastRevision = 0;
	private started = false;

	constructor(options: CreateSubscriptionQuotaForecastServiceOptions) {
		this.localInstanceId = options.localInstanceId;
		this.localInstanceDisplayName = options.localInstanceDisplayName;
		this.storage = options.storage ?? new SubscriptionQuotaControlPlaneStorage();
		this.capabilityTokenManager =
			options.capabilityTokenManager ?? new QuotaObserverCapabilityTokenManager(this.storage);
		this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.initialPollDelayMs = options.initialPollDelayMs ?? DEFAULT_INITIAL_POLL_DELAY_MS;
		this.disableAutomaticBackgroundPolling = options.disableAutomaticBackgroundPolling ?? false;
		this.now = options.now ?? Date.now;
		this.codexDeviceUsage = new CodexDeviceUsage(() => this.settings.enabled, this.now);
		this.fetchImpl = options.fetchImpl;
		this.onGatedForecastRevisionUpdated = options.onGatedForecastRevisionUpdated;
		this.fetchPeerReplications = options.fetchPeerReplications;
		this.warn = options.warn;

		this.probes = {
			probeCodex:
				options.probes?.probeCodex ??
				(({ samplingInstanceId, now, signal }) =>
					probeCodexQuotaViaAppServer({
						samplingInstanceId,
						now,
						fetchImpl: this.fetchImpl,
						signal,
						onRateLimits: this.codexDeviceUsage.observe,
					})),
			probeClaude:
				options.probes?.probeClaude ??
				(({ samplingInstanceId, previous, forceBypassLiveDeferral, now, signal }) =>
					probeClaudeQuotaReadOnly({
						samplingInstanceId,
						previous,
						forceBypassLiveDeferral,
						now,
						fetchImpl: this.fetchImpl,
						signal,
					})),
			probeKimi:
				options.probes?.probeKimi ??
				(({ samplingInstanceId, now, signal }) =>
					probeKimiQuotaReadOnly({ samplingInstanceId, now, fetchImpl: this.fetchImpl, signal })),
			probeAntigravity:
				options.probes?.probeAntigravity ??
				(({ samplingInstanceId, now, signal }) =>
					probeAntigravityQuotaReadOnly({ samplingInstanceId, now, signal })),
		};

		this.settings = this.storage.readSettings();
		this.state = this.storage.readState();
	}

	start(): void {
		if (this.started) {
			return;
		}
		this.started = true;
		this.stopAbortController = new AbortController();
		this.capabilityTokenManager.initializeForRuntimeBoot();
		this.emitForecastRevisionInvalidation();

		if (this.disableAutomaticBackgroundPolling) {
			return;
		}

		if (this.settings.enabled) {
			this.initialPollTimer = setTimeout(() => {
				this.initialPollTimer = null;
				if (!this.started || !this.settings.enabled) {
					return;
				}
				void this.refreshNow({ forceBypassLeaderElection: false }).catch((error: unknown) => {
					this.warn?.(`订阅配额初次采样失败：${error instanceof Error ? error.message : String(error)}`);
				});
			}, this.initialPollDelayMs);
			this.initialPollTimer.unref?.();
		}

		this.pollTimer = setInterval(() => {
			if (!this.started || !this.settings.enabled) {
				return;
			}
			void this.refreshNow({ forceBypassLeaderElection: false }).catch((error: unknown) => {
				this.warn?.(`订阅配额定时采样失败：${error instanceof Error ? error.message : String(error)}`);
			});
		}, this.pollIntervalMs);
		this.pollTimer.unref?.();
	}

	async stop(): Promise<void> {
		if (!this.started) {
			return;
		}
		this.started = false;
		if (this.initialPollTimer) {
			clearTimeout(this.initialPollTimer);
			this.initialPollTimer = null;
		}
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
		this.stopAbortController?.abort();
		this.stopAbortController = null;
		if (this.inFlightRefreshPromise) {
			await this.inFlightRefreshPromise.catch(() => undefined);
		}
		if (this.inFlightDispatchPromise) {
			await this.inFlightDispatchPromise.catch(() => undefined);
		}
		this.capabilityTokenManager.revokeAndRemoveFile();
	}

	validateObserverCapabilityToken(token: string | null | undefined): boolean {
		return this.capabilityTokenManager.validate(token);
	}

	getObserverTokenFilePath(): string {
		return this.capabilityTokenManager.getTokenFilePath();
	}

	getSettings(): SubscriptionQuotaObserverSettings {
		return this.settings;
	}

	saveSettings(next: SubscriptionQuotaObserverSettings): SubscriptionQuotaObserverSettings {
		this.settings = this.storage.writeSettings(next);
		if (this.settings.enabled) {
			this.evaluateAndPersistAndNotify();
		}
		this.emitForecastRevisionInvalidation();
		return this.settings;
	}

	listNotificationChannels(): SubscriptionQuotaNotificationChannelRedacted[] {
		return this.storage.listRedactedNotificationChannels();
	}

	saveNotificationChannel(
		input: SubscriptionQuotaNotificationChannelInput,
	): SubscriptionQuotaNotificationChannelRedacted {
		return this.storage.upsertNotificationChannel(input);
	}

	deleteNotificationChannel(channelId: string): boolean {
		return this.storage.deleteNotificationChannel(channelId);
	}

	async testNotificationChannel(channelId: string): Promise<{ ok: boolean; error: string | null }> {
		const channel = this.storage.readNotificationChannels().find((entry) => entry.id === channelId);
		if (!channel) {
			return { ok: false, error: "找不到指定通知通道。" };
		}
		const nowEpochMs = this.now();
		const syntheticEvent: QuotaAdvisoryTransitionEvent = {
			idempotencyKey: `test:${channelId}:${nowEpochMs}`,
			occurredAtEpochMs: nowEpochMs,
			providerId: "codex",
			accountFingerprint: "test-diagnostic-preview",
			poolId: "default",
			poolLabel: "Codex Subscription（连通性测试）",
			previousState: "suppressed",
			currentState: "surfaced",
			instanceDisplayName: this.localInstanceDisplayName,
			detail: {
				gating: {
					slackRatioRho: 1.52,
					remainingSecondaryCombinedTopShare: 0.99,
					remainingTopShare: 0.65,
					kOn: this.settings.defaultKOn,
					kOff: this.settings.defaultKOn + this.settings.hysteresisDelta,
					minRemainingTopRatio: this.settings.minRemainingTopRatio,
					alphaSec: 0.12,
					alphaSampleCount: 5,
					calibrationStatus: "calibrated",
					triggerReasons: ["top_slower_than_secondary_cap"],
				},
				topWindow: {
					windowId: "codex-weekly",
					label: "Weekly Limit",
					kind: "weekly",
					usedPercent: 35,
					remainingPercent: 65,
					windowMinutes: 10_080,
					resetsAtEpochMs: nowEpochMs + 40 * 3_600_000,
					resetDescription: null,
				},
				secondaryWindow: {
					windowId: "codex-5h",
					label: "5h Session Window",
					kind: "session_5h",
					usedPercent: 30,
					remainingPercent: 70,
					windowMinutes: 300,
					resetsAtEpochMs: nowEpochMs + 2 * 3_600_000,
					resetDescription: null,
				},
				intermediateWindows: [],
				paces: {
					currentSessionTopPercentPerHour: 1.2,
					currentSessionSecondaryPercentPerHour: 10,
					sessionPaceConfidence: "normal",
					rollingShortSecondaryPercentPerHour: 9,
					rollingLongTopPercentPerHour: 0.5,
				},
				forecasts: {
					expectedSecondaryUsagePercentAtReset: { bySessionPace: 50, byRollingPace: 48 },
					expectedTopUsagePercentAtResetByRollingPace: 55,
					expectedTopUnburnedWastePercentAtReset: 45,
					estimatedMsToSecondaryCapBySessionPace: 7 * 3_600_000,
					estimatedMsToSecondaryCapByRollingPace: 7.7 * 3_600_000,
				},
				resetCredits: [],
				overflowBalance: null,
				provenance: {
					sampledAtEpochMs: nowEpochMs,
					stalenessMs: 0,
					isStale: false,
					sourceKind: "active_rpc",
					samplingInstanceId: this.localInstanceId,
				},
			},
		};
		const result = await dispatchQuotaTransitionNotifications({
			event: syntheticEvent,
			channels: [channel],
			deliveredIdempotencyKeys: {},
			nowEpochMs,
			bypassCooldownAndIdempotency: true,
			fetchImpl: this.fetchImpl,
		});
		const failed = result.failedDeliveries[0];
		return failed ? { ok: false, error: failed.error } : { ok: true, error: null };
	}

	/**
	 * F13 + F21：被动接收来自本地 Codex rollout JSONL 的 rate_limits：
	 * - 当服务关闭（settings.enabled === false）时直接跳过；
	 * - 严格使用原始事件时间戳并过滤 >30m 的历史回扫；
	 * - 优先从 rolloutPath 反推所属 codexHomePath 归属正确账号。
	 */
	ingestPassiveCodexRolloutRateLimits(input: {
		rateLimitsPayload: unknown;
		codexHomePath?: string;
		rolloutPath?: string;
		observedAtEpochMs?: number | null;
		sampledAtEpochMs?: number;
	}): void {
		if (!this.settings.enabled) {
			return;
		}
		const nowEpochMs = this.now();
		const effectiveSampledAt = input.observedAtEpochMs ?? input.sampledAtEpochMs ?? nowEpochMs;
		if (nowEpochMs - effectiveSampledAt > MAX_PASSIVE_ROLLOUT_EVENT_AGE_MS) {
			return;
		}
		const resolvedCodexHome = input.codexHomePath ?? resolveCodexHomePathFromRolloutPath(input.rolloutPath);
		const identity = resolveCodexAccountIdentity(resolvedCodexHome);
		if (input.observedAtEpochMs != null || input.sampledAtEpochMs != null) {
			this.codexDeviceUsage.observe({
				accountFingerprint: identity.accountFingerprint,
				payload: input.rateLimitsPayload,
				sampledAtEpochMs: effectiveSampledAt,
			});
		}
		const parsed = parseCodexRolloutRateLimitsPayload({
			rateLimitsPayload: input.rateLimitsPayload,
			sampledAtEpochMs: effectiveSampledAt,
			samplingInstanceId: this.localInstanceId,
			accountFingerprint: identity.accountFingerprint,
		});
		if (!parsed) {
			return;
		}
		this.mergeObservationAndEmit(parsed);
	}

	/**
	 * F21：被动接收来自本地 Claude Code statusline stdin 的实时配额更新。
	 */
	ingestClaudeStatusLineRateLimits(input: ClaudeStatusLineRateLimitsIngestInput): boolean {
		if (!this.settings.enabled) {
			return false;
		}
		const accountFingerprint = computeClaudeAccountFingerprint(input.configDir);
		const accountKey = buildQuotaAccountKey("claude", accountFingerprint);
		const previous = this.state.observationsByAccountKey[accountKey] ?? null;
		const merged = mergeClaudeStatusLineIngest({
			ingest: input,
			previous,
			samplingInstanceId: this.localInstanceId,
			nowEpochMs: this.now(),
			accountFingerprintOverride: accountFingerprint,
		});
		if (!merged) {
			return false;
		}
		this.mergeObservationAndEmit(merged);
		return true;
	}

	buildLocalPeerReplicationResponse(): SubscriptionQuotaPeerReplicationResponse {
		// R6：关闭本地配额监测时绝不向对端声明凭据或参与选主，防止已禁用节点压制其他已启用设备轮询。
		if (!this.settings.enabled) {
			return {
				instanceId: this.localInstanceId,
				generatedAtEpochMs: this.now(),
				observations: [],
				knownCredentialFingerprints: [],
			};
		}
		const observations = Object.values(this.state.observationsByAccountKey).filter(
			(obs) => obs.samplingInstanceId === this.localInstanceId,
		);
		const knownCredentialFingerprints = this.discoverLocalValidCredentialFingerprints();
		return {
			instanceId: this.localInstanceId,
			generatedAtEpochMs: this.now(),
			observations,
			knownCredentialFingerprints,
		};
	}

	ingestPeerReplicationResponse(replication: SubscriptionQuotaPeerReplicationResponse): void {
		if (replication.instanceId === this.localInstanceId) {
			return;
		}
		this.onlinePeersByInstanceId.set(replication.instanceId, {
			instanceId: replication.instanceId,
			lastSeenAtEpochMs: replication.generatedAtEpochMs,
			knownCredentialFingerprints: replication.knownCredentialFingerprints,
		});
		if (!this.settings.enabled) {
			return;
		}
		let changed = false;
		for (const obs of replication.observations) {
			const accountKey = buildQuotaAccountKey(obs.providerId, obs.accountFingerprint);
			const existing = this.state.observationsByAccountKey[accountKey] ?? null;
			// R9：经对端复制时保留局部快照标记（statusline_stdin / passive_transcript 绝不伪装成权威全量删除 Fable 池）。
			const isPartial =
				obs.isPartialSnapshot === true ||
				obs.sourceKind === "statusline_stdin" ||
				obs.sourceKind === "passive_transcript";
			const merged = mergeSubscriptionQuotaAccountObservations(existing, {
				...obs,
				sourceKind: "peer_replicated",
				...(isPartial ? { isPartialSnapshot: true } : {}),
			});
			this.state.observationsByAccountKey[accountKey] = merged;
			changed = true;
		}
		if (changed) {
			this.evaluateAndPersistAndNotify();
			this.emitForecastRevisionInvalidation();
		}
	}

	// F14 + F21：纯只读查询严格使用 readOnlyProjection=true，不推进滞回状态机；关闭服务时返回全静默空视图。
	getGatedForecastSnapshot(): SubscriptionQuotaForecastSnapshot {
		if (!this.settings.enabled) {
			return this.buildDisabledSnapshot("gated");
		}
		return this.buildForecastSnapshot("gated", false);
	}

	getDiagnosticsRawSnapshot(): SubscriptionQuotaForecastSnapshot {
		if (!this.settings.enabled) {
			return this.buildDisabledSnapshot("diagnostics_raw");
		}
		return this.buildForecastSnapshot("diagnostics_raw", false);
	}

	async refreshNow(options?: { forceBypassLeaderElection?: boolean }): Promise<SubscriptionQuotaForecastSnapshot> {
		if (!this.settings.enabled) {
			return this.buildDisabledSnapshot("gated");
		}
		if (this.inFlightRefreshPromise) {
			return this.inFlightRefreshPromise;
		}
		const run = this.executeRefreshCycle(options?.forceBypassLeaderElection ?? true).finally(() => {
			this.inFlightRefreshPromise = null;
		});
		this.inFlightRefreshPromise = run;
		return run;
	}

	/** 供测试等待后台异步通知出站队列落定（传入 forceDispatchNow=true 时主动触发一次队列重试）。 */
	async flushPendingNotificationsForTests(options?: { forceDispatchNow?: boolean }): Promise<void> {
		let waitedInFlight = false;
		while (this.inFlightDispatchPromise) {
			waitedInFlight = true;
			await this.inFlightDispatchPromise;
		}
		if (options?.forceDispatchNow || !waitedInFlight) {
			await this.dispatchPendingOutboxSafely();
			while (this.inFlightDispatchPromise) {
				await this.inFlightDispatchPromise;
			}
		}
	}

	private buildDisabledSnapshot(mode: "gated" | "diagnostics_raw"): SubscriptionQuotaForecastSnapshot {
		return {
			generatedAtEpochMs: this.now(),
			mode,
			anySurfaced: false,
			highestVisibilityState: "suppressed",
			accounts: [],
		};
	}

	private emitForecastRevisionInvalidation(): void {
		this.forecastRevision += 1;
		this.onGatedForecastRevisionUpdated?.(this.forecastRevision);
	}

	/**
	 * F12 + F13 + R15：仅声明本机真实持有有效、未过期主动凭据的账号指纹参与跨设备主轮询选举；
	 * 各供应商凭据读取相互隔离，单一文件异常（EISDIR/EACCES）绝不中断其他供应商或对端同步。
	 */
	private discoverLocalValidCredentialFingerprints(): Array<{
		providerId: SubscriptionQuotaProviderId;
		accountFingerprint: string;
	}> {
		const nowEpochMs = this.now();
		const list: Array<{ providerId: SubscriptionQuotaProviderId; accountFingerprint: string }> = [];
		try {
			const codexId = resolveCodexAccountIdentity();
			if (codexId.hasValidLocalCredentials) {
				list.push({ providerId: "codex", accountFingerprint: codexId.accountFingerprint });
			}
		} catch {
			// isolate provider credential read errors
		}
		try {
			const claudeCreds = readClaudeOAuthAccessTokenReadOnly();
			if (claudeCreds.hasCredentials && !claudeCreds.isExpired) {
				list.push({ providerId: "claude", accountFingerprint: claudeCreds.accountFingerprint });
			}
		} catch {
			// isolate provider credential read errors
		}
		try {
			const kimiCreds = readKimiLocalCredentialsReadOnly(undefined, nowEpochMs);
			if (kimiCreds.hasFile && kimiCreds.isFresh) {
				list.push({ providerId: "kimi", accountFingerprint: kimiCreds.accountFingerprint });
			}
		} catch {
			// isolate provider credential read errors
		}
		try {
			const agyIdentity = resolveAntigravityAccountIdentity();
			if (agyIdentity.hasLocalAccountFile) {
				list.push({ providerId: "antigravity", accountFingerprint: agyIdentity.accountFingerprint });
			}
		} catch {
			// isolate provider credential read errors
		}
		return list;
	}

	/**
	 * R6：判断本机是否对该账号具备有效凭据（含本机主动观测兜底，供测试注入 mock 探针且无在线对端时仍可独立选主；
	 * 若存在持有该账号凭据的在线对端而本机无有效凭据，则返回 false，确保通知选主与轮询选主完全一致）。
	 */
	private hasLocalValidCredentialsForAccount(
		providerId: SubscriptionQuotaProviderId,
		accountFingerprint: string,
		validLocalCredentialKeys: ReadonlySet<string>,
	): boolean {
		const key = buildQuotaAccountKey(providerId, accountFingerprint);
		if (validLocalCredentialKeys.has(key)) {
			return true;
		}
		// 若已有在线对端明确声明持有该账号凭据，则无本机有效凭据的节点绝不得自认主节点。
		for (const peer of this.onlinePeersByInstanceId.values()) {
			const peerHasCreds = peer.knownCredentialFingerprints.some(
				(entry) => entry.providerId === providerId && entry.accountFingerprint === accountFingerprint,
			);
			if (peerHasCreds) {
				return false;
			}
		}
		// 单机无对端且为本机观测（如测试注入 mock 探针）：允许本机继续作为本地主节点。
		const obs = this.state.observationsByAccountKey[key];
		return obs !== undefined && obs.samplingInstanceId === this.localInstanceId;
	}

	private isLocalLeaderForAccount(
		providerId: SubscriptionQuotaProviderId,
		accountFingerprint: string,
		localHasValidCredentials: boolean,
	): boolean {
		const { isLocalLeader } = resolveActivePollerLeaderInstanceId({
			localInstanceId: this.localInstanceId,
			localHasValidCredentials,
			providerId,
			accountFingerprint,
			onlinePeers: Array.from(this.onlinePeersByInstanceId.values()),
			nowEpochMs: this.now(),
		});
		return isLocalLeader;
	}

	private shouldPollLocallyForAccount(
		providerId: SubscriptionQuotaProviderId,
		accountFingerprint: string,
		localHasValidCredentials: boolean,
		forceBypassLeaderElection: boolean,
	): boolean {
		if (forceBypassLeaderElection) {
			return true;
		}
		return this.isLocalLeaderForAccount(providerId, accountFingerprint, localHasValidCredentials);
	}

	private async executeRefreshCycle(forceBypassLeaderElection: boolean): Promise<SubscriptionQuotaForecastSnapshot> {
		if (this.fetchPeerReplications) {
			try {
				const peerReplies = await this.fetchPeerReplications();
				for (const reply of peerReplies) {
					this.ingestPeerReplicationResponse(reply);
				}
			} catch (error) {
				this.warn?.(`拉取跨设备订阅配额快照失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}

		const nowEpochMs = this.now();
		const signal = this.stopAbortController?.signal;
		const tasks: Array<Promise<SubscriptionQuotaRawAccountObservation | null>> = [];

		// R15：每个供应商的身份发现与探针调度独立 try/catch，单个文件异常绝不阻塞其他供应商刷新。
		try {
			const codexIdentity = resolveCodexAccountIdentity();
			if (
				this.shouldPollLocallyForAccount(
					"codex",
					codexIdentity.accountFingerprint,
					codexIdentity.hasValidLocalCredentials,
					forceBypassLeaderElection,
				)
			) {
				tasks.push(
					this.probes
						.probeCodex({ samplingInstanceId: this.localInstanceId, now: this.now, signal })
						.catch(() => null),
				);
			}
		} catch {
			// isolate codex discovery failure
		}

		// R8：异步预热 Claude Keychain 凭据缓存，确保 Keychain 专属账号与主动探针、429 历史记录和选主使用同一指纹！
		try {
			const claudeCreds = await readClaudeOAuthCredentialsWithKeychainFallbackReadOnly();
			if (
				this.shouldPollLocallyForAccount(
					"claude",
					claudeCreds.accountFingerprint,
					claudeCreds.hasCredentials && !claudeCreds.isExpired,
					forceBypassLeaderElection,
				)
			) {
				const previousClaude =
					this.state.observationsByAccountKey[buildQuotaAccountKey("claude", claudeCreds.accountFingerprint)] ??
					null;
				tasks.push(
					this.probes
						.probeClaude({
							samplingInstanceId: this.localInstanceId,
							previous: previousClaude,
							forceBypassLiveDeferral: forceBypassLeaderElection,
							now: this.now,
							signal,
						})
						.catch(() => null),
				);
			}
		} catch {
			// isolate claude discovery failure
		}

		try {
			const kimiCreds = readKimiLocalCredentialsReadOnly(undefined, nowEpochMs);
			if (
				this.shouldPollLocallyForAccount(
					"kimi",
					kimiCreds.accountFingerprint,
					kimiCreds.hasFile && kimiCreds.isFresh,
					forceBypassLeaderElection,
				)
			) {
				tasks.push(
					this.probes
						.probeKimi({ samplingInstanceId: this.localInstanceId, now: this.now, signal })
						.catch(() => null),
				);
			}
		} catch {
			// isolate kimi discovery failure
		}

		try {
			// F12 + R14：统一使用 resolveAntigravityAccountIdentity() 生成跨设备一致指纹。
			const agyIdentity = resolveAntigravityAccountIdentity();
			if (
				this.shouldPollLocallyForAccount(
					"antigravity",
					agyIdentity.accountFingerprint,
					agyIdentity.hasLocalAccountFile,
					forceBypassLeaderElection,
				)
			) {
				tasks.push(
					this.probes
						.probeAntigravity({ samplingInstanceId: this.localInstanceId, now: this.now, signal })
						.catch(() => null),
				);
			}
		} catch {
			// isolate antigravity discovery failure
		}

		const results = await Promise.all(tasks);
		if (signal?.aborted) {
			return this.buildForecastSnapshot("gated", false);
		}
		for (const obs of results) {
			if (!obs) {
				continue;
			}
			const accountKey = buildQuotaAccountKey(obs.providerId, obs.accountFingerprint);
			const existing = this.state.observationsByAccountKey[accountKey] ?? null;
			this.state.observationsByAccountKey[accountKey] = mergeSubscriptionQuotaAccountObservations(existing, obs);
		}

		const gated = this.evaluateAndPersistAndNotify();
		this.emitForecastRevisionInvalidation();
		return gated;
	}

	private mergeObservationAndEmit(observation: SubscriptionQuotaRawAccountObservation): void {
		if (!this.settings.enabled) {
			return;
		}
		const accountKey = buildQuotaAccountKey(observation.providerId, observation.accountFingerprint);
		const existing = this.state.observationsByAccountKey[accountKey] ?? null;
		this.state.observationsByAccountKey[accountKey] = mergeSubscriptionQuotaAccountObservations(
			existing,
			observation,
		);
		this.evaluateAndPersistAndNotify();
		this.emitForecastRevisionInvalidation();
	}

	private evaluateAndPersistAndNotify(): SubscriptionQuotaForecastSnapshot {
		const nowEpochMs = this.now();
		const newlyEnqueuedEvents: PersistedPendingQuotaNotificationEvent[] = [];
		const snapshot = this.buildForecastSnapshot("gated", true, newlyEnqueuedEvents);

		if (newlyEnqueuedEvents.length > 0) {
			const existingKeys = new Set(this.state.pendingNotificationOutbox.map((entry) => entry.idempotencyKey));
			for (const evt of newlyEnqueuedEvents) {
				if (!existingKeys.has(evt.idempotencyKey)) {
					this.state.pendingNotificationOutbox.push(evt);
					existingKeys.add(evt.idempotencyKey);
				}
			}
		}
		this.state.pendingNotificationOutbox = prunePendingOutboxEvents(this.state.pendingNotificationOutbox, nowEpochMs);
		try {
			this.storage.writeState(this.state);
		} catch (error) {
			this.warn?.(`保存订阅配额状态失败：${error instanceof Error ? error.message : String(error)}`);
		}

		if (this.state.pendingNotificationOutbox.length > 0) {
			this.scheduleOutboxDispatch();
		}
		return snapshot;
	}

	private scheduleOutboxDispatch(): void {
		if (this.inFlightDispatchPromise) {
			// R3：记录在途期间新增了待发事件，当前批次落定后立即再跑一轮。
			this.outboxDispatchRequestedWhileInFlight = true;
			return;
		}
		const promise = this.dispatchPendingOutboxSafely().finally(() => {
			if (this.inFlightDispatchPromise === promise) {
				this.inFlightDispatchPromise = null;
			}
			if (this.outboxDispatchRequestedWhileInFlight) {
				this.outboxDispatchRequestedWhileInFlight = false;
				if (this.settings.enabled && this.state.pendingNotificationOutbox.length > 0) {
					this.scheduleOutboxDispatch();
				}
			}
		});
		this.inFlightDispatchPromise = promise;
	}

	/**
	 * F11 + F15 + R3 + R7：
	 * - 每次重读最新磁盘通道列表；
	 * - 仅将通道级状态补丁局部合并回仍然存在且 URL 未变的通道，绝不复活用户已删除通道；
	 * - R3：合并异步发送期间新入队的事件（按 idempotencyKey 差量回写），绝不覆盖丢失并发新增通知；
	 * - R7：重试前按当前时刻重新核验服务开关、主节点资格、实时门控可见态与 ResetCredit 仍未过期，
	 *   以实时详情替代冻结倒计时，已失效或已过期的陈旧事件直接丢弃；
	 * - 全程捕获错误，绝不产生未处理 Promise Rejection 触发运行时退出！
	 */
	private async dispatchPendingOutboxSafely(): Promise<void> {
		if (!this.settings.enabled || this.state.pendingNotificationOutbox.length === 0) {
			return;
		}
		try {
			const channels = this.storage.readNotificationChannels();
			if (channels.length === 0) {
				return;
			}
			const nowEpochMs = this.now();
			const validLocalCredentialKeys = new Set(
				this.discoverLocalValidCredentialFingerprints().map((entry) =>
					buildQuotaAccountKey(entry.providerId, entry.accountFingerprint),
				),
			);
			const batchSnapshot = [...this.state.pendingNotificationOutbox];
			const processedKeys = new Set<string>();
			const retryByKey = new Map<string, PersistedPendingQuotaNotificationEvent>();
			const statusPatches = new Map<
				string,
				{
					id: string;
					expectedWebhookUrl: string;
					lastDeliveredAtEpochMs?: number | null;
					lastError: string | null;
				}
			>();
			let stateDirty = false;

			for (const pendingEvent of batchSnapshot) {
				processedKeys.add(pendingEvent.idempotencyKey);

				// R7：发送/重试前按当前实时状态重检资格（服务关闭、失去主节点资格、池已恢复/过期、券已过期/用掉 -> 直接丢弃）。
				if (!this.settings.enabled) {
					stateDirty = true;
					continue;
				}
				const stillLocalLeader = this.isLocalLeaderForAccount(
					pendingEvent.providerId,
					pendingEvent.accountFingerprint,
					this.hasLocalValidCredentialsForAccount(
						pendingEvent.providerId,
						pendingEvent.accountFingerprint,
						validLocalCredentialKeys,
					),
				);
				if (!stillLocalLeader) {
					stateDirty = true;
					continue;
				}
				const liveAccountObs =
					this.state.observationsByAccountKey[
						buildQuotaAccountKey(pendingEvent.providerId, pendingEvent.accountFingerprint)
					] ?? null;
				const liveRawPool = liveAccountObs?.pools.find((pool) => pool.poolId === pendingEvent.poolId) ?? null;
				if (!liveAccountObs || !liveRawPool) {
					stateDirty = true;
					continue;
				}
				const livePoolKey = buildQuotaPoolKey(
					pendingEvent.providerId,
					pendingEvent.accountFingerprint,
					pendingEvent.poolId,
				);
				const liveEval = evaluateSubscriptionQuotaPoolProjection({
					providerId: liveAccountObs.providerId,
					rawPool: liveRawPool,
					sampledAtEpochMs: liveAccountObs.sampledAtEpochMs,
					sourceKind: liveAccountObs.sourceKind,
					samplingInstanceId: liveAccountObs.samplingInstanceId,
					previousTrackerState: this.state.poolTrackersByPoolKey[livePoolKey] ?? null,
					settings: this.settings,
					nowEpochMs,
					projectionMode: "gated",
					readOnlyProjection: true,
				});
				if (!isVisibilityStateSurfaced(liveEval.projection.visibilityState) || !liveEval.projection.detail) {
					stateDirty = true;
					continue;
				}
				if (pendingEvent.focusResetCreditId || pendingEvent.currentState === "urgent_reset_credit") {
					const matchingCredit = pendingEvent.focusResetCreditId
						? liveEval.projection.detail.resetCredits.find(
								(credit) => credit.creditId === pendingEvent.focusResetCreditId,
							)
						: liveEval.projection.detail.resetCredits.find(
								(credit) => credit.status.toLowerCase() === "available" && credit.urgencyTier !== "normal",
							);
					const creditStillValid =
						matchingCredit !== undefined &&
						matchingCredit.status.toLowerCase() === "available" &&
						matchingCredit.urgencyTier !== "normal" &&
						(matchingCredit.expiresAtEpochMs === null || matchingCredit.expiresAtEpochMs > nowEpochMs);
					if (!creditStillValid) {
						stateDirty = true;
						continue;
					}
				}

				const liveEvent: QuotaAdvisoryTransitionEvent = {
					...pendingEvent,
					detail: liveEval.projection.detail,
				};
				const outcome = await dispatchQuotaTransitionNotifications({
					event: liveEvent,
					channels,
					deliveredIdempotencyKeys: this.state.deliveredNotificationIdempotencyKeys,
					lastDeliveredAtByChannelScopeKey: this.state.lastDeliveredAtByChannelScopeKey,
					nowEpochMs,
					fetchImpl: this.fetchImpl,
				});
				for (const patch of outcome.channelStatusPatches) {
					statusPatches.set(patch.id, patch);
				}
				for (const [key, ts] of Object.entries(outcome.newIdempotencyKeys)) {
					this.state.deliveredNotificationIdempotencyKeys[key] = ts;
					stateDirty = true;
				}
				for (const [scopeKey, ts] of Object.entries(outcome.updatedChannelScopeCooldowns)) {
					this.state.lastDeliveredAtByChannelScopeKey[scopeKey] = ts;
					stateDirty = true;
				}
				if (outcome.hasRetryablePendingChannels) {
					retryByKey.set(pendingEvent.idempotencyKey, {
						...pendingEvent,
						attemptCount:
							outcome.failedDeliveries.length > 0 ? pendingEvent.attemptCount + 1 : pendingEvent.attemptCount,
					});
				} else {
					stateDirty = true;
				}
			}

			if (statusPatches.size > 0) {
				this.storage.applyNotificationChannelDeliveryStatusPatches(Array.from(statusPatches.values()));
			}

			// R3：保留在异步发送期间新入队的事件（不在 processedKeys 中），再合入需重试事件，绝不整表覆盖！
			const mergedOutbox: PersistedPendingQuotaNotificationEvent[] = [];
			for (const currentEntry of this.state.pendingNotificationOutbox) {
				if (!processedKeys.has(currentEntry.idempotencyKey)) {
					mergedOutbox.push(currentEntry);
				} else {
					const retryEntry = retryByKey.get(currentEntry.idempotencyKey);
					if (retryEntry) {
						mergedOutbox.push(retryEntry);
					}
				}
			}
			const prevLen = this.state.pendingNotificationOutbox.length;
			this.state.pendingNotificationOutbox = prunePendingOutboxEvents(mergedOutbox, nowEpochMs);
			if (stateDirty || this.state.pendingNotificationOutbox.length !== prevLen) {
				this.state.deliveredNotificationIdempotencyKeys = pruneDeliveredNotificationKeys(
					this.state.deliveredNotificationIdempotencyKeys,
					nowEpochMs,
				);
				this.storage.writeState(this.state);
			}
		} catch (error) {
			this.warn?.(`外部配额通知分发失败：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private buildForecastSnapshot(
		mode: "gated" | "diagnostics_raw",
		mutateTrackerState: boolean,
		collectedOutboxEvents?: PersistedPendingQuotaNotificationEvent[],
	): SubscriptionQuotaForecastSnapshot {
		const nowEpochMs = this.now();
		const accounts: SubscriptionQuotaAccountProjection[] = [];
		let highestVisibilityState: SubscriptionQuotaVisibilityState = "unavailable";

		const sortedObservations = Object.values(this.state.observationsByAccountKey).sort((a, b) =>
			`${a.providerId}:${a.accountFingerprint}`.localeCompare(`${b.providerId}:${b.accountFingerprint}`),
		);

		const validLocalCredentialKeys = new Set(
			this.discoverLocalValidCredentialFingerprints().map((entry) =>
				buildQuotaAccountKey(entry.providerId, entry.accountFingerprint),
			),
		);

		for (const obs of sortedObservations) {
			const poolProjections = [];
			let accountVisibility: SubscriptionQuotaVisibilityState = "unavailable";
			// R6：与轮询选主使用同一套本机有效凭据判定，彻底消除无凭据节点重复发通知。
			const localHasValidCredentials = this.hasLocalValidCredentialsForAccount(
				obs.providerId,
				obs.accountFingerprint,
				validLocalCredentialKeys,
			);
			const isLocalLeader = this.isLocalLeaderForAccount(
				obs.providerId,
				obs.accountFingerprint,
				localHasValidCredentials,
			);

			for (const rawPool of obs.pools) {
				const poolKey = buildQuotaPoolKey(obs.providerId, obs.accountFingerprint, rawPool.poolId);
				const prevTracker = this.state.poolTrackersByPoolKey[poolKey] ?? null;
				const evalResult = evaluateSubscriptionQuotaPoolProjection({
					providerId: obs.providerId,
					rawPool,
					sampledAtEpochMs: obs.sampledAtEpochMs,
					sourceKind: obs.sourceKind,
					samplingInstanceId: obs.samplingInstanceId,
					previousTrackerState: prevTracker,
					settings: this.settings,
					nowEpochMs,
					projectionMode: mode,
					readOnlyProjection: !mutateTrackerState,
				});

				if (mutateTrackerState) {
					this.state.poolTrackersByPoolKey[poolKey] = evalResult.nextTrackerState;

					// F11 + F14（astra #14）：仅主轮询节点派发外部聊天 Webhook，避免跨设备重复推送。
					if (collectedOutboxEvents && isLocalLeader && evalResult.projection.detail) {
						const prevSev = VISIBILITY_STATE_SEVERITY_ORDER[evalResult.previousVisibilityState];
						const currSev = VISIBILITY_STATE_SEVERITY_ORDER[evalResult.projection.visibilityState];

						// 1. F10：优先为每一张 ResetCredit 的紧急档位跃迁（warn_24h -> urgent_6h -> critical_1h）发独立事件！
						if (evalResult.resetCreditTierCrossings.length > 0) {
							for (const crossing of evalResult.resetCreditTierCrossings) {
								const isUrgentTier =
									crossing.currentTier === "urgent_6h" || crossing.currentTier === "critical_1h";
								const idempotencyKey = buildQuotaTransitionIdempotencyKey({
									providerId: obs.providerId,
									accountFingerprint: obs.accountFingerprint,
									poolId: rawPool.poolId,
									currentState: evalResult.projection.visibilityState,
									detail: evalResult.projection.detail,
									creditCrossingSuffix: `${crossing.credit.creditId}:${crossing.credit.expiresAtEpochMs ?? 0}:${crossing.currentTier}`,
								});
								collectedOutboxEvents.push({
									idempotencyKey,
									occurredAtEpochMs: nowEpochMs,
									enqueuedAtEpochMs: nowEpochMs,
									attemptCount: 0,
									providerId: obs.providerId,
									accountFingerprint: obs.accountFingerprint,
									poolId: rawPool.poolId,
									poolLabel: rawPool.poolLabel,
									previousState: evalResult.previousVisibilityState,
									currentState: isUrgentTier ? "urgent_reset_credit" : evalResult.projection.visibilityState,
									detail: evalResult.projection.detail,
									instanceDisplayName: this.localInstanceDisplayName,
									isUrgentCreditOverride: isUrgentTier,
									focusResetCreditId: crossing.credit.creditId,
								});
							}
						} else if (isVisibilityStateSurfaced(evalResult.projection.visibilityState) && currSev > prevSev) {
							// 2. 常规主门槛状态升级（SUPPRESSED -> SURFACED -> URGENT）。
							const idempotencyKey = buildQuotaTransitionIdempotencyKey({
								providerId: obs.providerId,
								accountFingerprint: obs.accountFingerprint,
								poolId: rawPool.poolId,
								currentState: evalResult.projection.visibilityState,
								detail: evalResult.projection.detail,
							});
							collectedOutboxEvents.push({
								idempotencyKey,
								occurredAtEpochMs: nowEpochMs,
								enqueuedAtEpochMs: nowEpochMs,
								attemptCount: 0,
								providerId: obs.providerId,
								accountFingerprint: obs.accountFingerprint,
								poolId: rawPool.poolId,
								poolLabel: rawPool.poolLabel,
								previousState: evalResult.previousVisibilityState,
								currentState: evalResult.projection.visibilityState,
								detail: evalResult.projection.detail,
								instanceDisplayName: this.localInstanceDisplayName,
								isUrgentCreditOverride: false,
							});
						}
					}
				}

				accountVisibility = pickHigherSeverityVisibilityState(
					accountVisibility,
					evalResult.projection.visibilityState,
				);
				poolProjections.push(evalResult.projection);
			}

			highestVisibilityState = pickHigherSeverityVisibilityState(highestVisibilityState, accountVisibility);
			accounts.push({
				providerId: obs.providerId,
				accountFingerprint: obs.accountFingerprint,
				planTierLabel: obs.planTierLabel,
				visibilityState: accountVisibility,
				pools: poolProjections,
				updatedAtEpochMs: obs.sampledAtEpochMs,
				samplingInstanceId: obs.samplingInstanceId,
				isLocalPollerLeader: isLocalLeader,
			});
		}

		return {
			generatedAtEpochMs: nowEpochMs,
			mode,
			anySurfaced: isVisibilityStateSurfaced(highestVisibilityState),
			highestVisibilityState,
			accounts,
		};
	}
}
