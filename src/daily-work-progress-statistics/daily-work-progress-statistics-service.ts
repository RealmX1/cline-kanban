import { dirname, join } from "node:path";
import type {
	RuntimeClaimDailyWorkProgressCelebrationsRequest,
	RuntimeClaimDailyWorkProgressCelebrationsResponse,
	RuntimeDailyWorkProgressRequest,
	RuntimeDailyWorkProgressSummary,
	RuntimeDailyWorkProgressTokenUsageSummary,
	RuntimeSetDailyWorkProgressWorkDayStartRequest,
	RuntimeSetDailyWorkProgressWorkDayStartResponse,
	RuntimeTaskEstimatedCostBatchRequest,
	RuntimeTaskEstimatedCostBatchResponse,
	RuntimeTaskEstimatedCostDetailRequest,
	RuntimeTaskEstimatedCostDetailResponse,
} from "../core/api-contract";
import { DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY } from "../core/daily-work-progress-work-day";
import {
	createDailyWorkProgressCollectionCostRecorder,
	measureDailyWorkProgressSynchronousStage,
} from "../diagnostics/daily-work-progress-collection-cost-recorder";
import type {
	DailyWorkProgressCollector,
	DailyWorkProgressTaskDirectManagedSessionMetadata,
} from "./daily-work-progress-statistics-collector";
import {
	buildDailyWorkProgressSummary,
	type DailyWorkProgressWorkspaceCoverage,
} from "./daily-work-progress-statistics-projection";
import {
	createEmptyDailyWorkProgressStatisticsStore,
	type DailyWorkProgressStatisticsStore,
	mutateDailyWorkProgressStatisticsStore,
} from "./daily-work-progress-statistics-store";
import { DAILY_WORK_PROGRESS_TOKEN_USAGE_DATABASE_FILE_NAME } from "./daily-work-progress-token-usage-database";
import {
	createDailyWorkProgressTokenUsageTracker,
	type DailyWorkProgressTokenUsageTracker,
} from "./daily-work-progress-token-usage-tracker";
import {
	createDailyWorkProgressWorkDaySettingsStore,
	type DailyWorkProgressWorkDaySettingsStore,
} from "./daily-work-progress-work-day-settings-store";
import { isTaskUserPromptStatisticsCursorParserOutdated } from "./task-user-prompt-statistics-transcript-reader";

export interface DailyWorkProgressStatisticsService {
	getSummary(request: RuntimeDailyWorkProgressRequest): Promise<RuntimeDailyWorkProgressSummary>;
	getTokenUsageSummary(request: RuntimeDailyWorkProgressRequest): Promise<RuntimeDailyWorkProgressTokenUsageSummary>;
	getTaskEstimatedCostBatch(
		request: RuntimeTaskEstimatedCostBatchRequest,
	): Promise<RuntimeTaskEstimatedCostBatchResponse>;
	getTaskEstimatedCostDetail(
		request: RuntimeTaskEstimatedCostDetailRequest,
	): Promise<RuntimeTaskEstimatedCostDetailResponse>;
	claimCelebrations(
		request: RuntimeClaimDailyWorkProgressCelebrationsRequest,
	): Promise<RuntimeClaimDailyWorkProgressCelebrationsResponse>;
	setWorkDayStart(
		request: RuntimeSetDailyWorkProgressWorkDayStartRequest,
	): Promise<RuntimeSetDailyWorkProgressWorkDayStartResponse>;
	getWorkDayStartMinuteOfDay(): Promise<number>;
	/** 若已完成初始化则同步返回当前日界线（供跨机扇出立即与本机查询并行），否则返回 null。 */
	peekWorkDayStartMinuteOfDay(): number | null;
	refresh(): Promise<void>;
	start(): void;
	close(): Promise<void>;
}
interface WatchedDailyWorkProgressView {
	request: RuntimeDailyWorkProgressRequest;
	achievementIds: Set<string>;
}
function buildCoverage(
	state: DailyWorkProgressStatisticsStore,
	projects: RuntimeDailyWorkProgressSummary["projects"],
): DailyWorkProgressWorkspaceCoverage[] {
	return projects.map(({ workspaceId }) => {
		const sources = Object.entries(state.nativeSourcesByIdentityKey).filter(
			([, source]) => source.workspaceId === workspaceId,
		);
		const sourceInventoryDiscovered = state.workspacePromptSourceInventoryDiscoveryCompleted[workspaceId] === true;
		const incomplete =
			sources.length === 0 ||
			sources.some(([key, source]) => {
				const cursor = state.transcriptCursorsByIdentityKey[key];
				return (
					!cursor?.rejectedDescendantSession &&
					(!cursor?.complete || isTaskUserPromptStatisticsCursorParserOutdated(source.sourceAgentId, cursor))
				);
			});
		const captureStartedAt = state.ledgerCaughtUp
			? (state.workspaceCaptureStartedAtEpochMs[workspaceId] ?? null)
			: null;
		const warnings = [
			...(state.workspaceWarnings[workspaceId] ?? []),
			...(!sourceInventoryDiscovered ? ["尚未确认项目人工 prompt 来源清单"] : []),
			...(sources.length === 0 ? ["尚无可确认的人工 prompt 历史来源"] : []),
			...(incomplete ? ["部分人工 prompt 历史仍在读取或暂时不可读"] : []),
			...(!state.ledgerCaughtUp ? ["正在追赶任务流转历史"] : []),
		];
		return {
			workspaceId,
			taskHistoryCompleteSinceEpochMs: captureStartedAt,
			promptHistoryCompleteSinceEpochMs: incomplete || warnings.length ? null : captureStartedAt,
			warnings,
		};
	});
}
function statisticsSignature(state: DailyWorkProgressStatisticsStore): string {
	return JSON.stringify([
		Object.keys(state.factsByEventId).length,
		state.ledgerCaughtUp,
		state.workspaceCaptureStartedAtEpochMs,
		state.workspacePromptSourceInventoryDiscoveryCompleted,
		state.workspaceWarnings,
		Object.entries(state.nativeSourcesByIdentityKey).map(([key, source]) => [
			key,
			source.workspaceId,
			state.transcriptCursorsByIdentityKey[key]?.complete ?? false,
			state.transcriptCursorsByIdentityKey[key]?.rejectedDescendantSession ?? false,
			state.transcriptCursorsByIdentityKey[key]?.parserVersion ?? 0,
		]),
	]);
}

export function createDailyWorkProgressStatisticsService(deps: {
	storageFilePath: string;
	costRecorder?: ReturnType<typeof createDailyWorkProgressCollectionCostRecorder>;
	readCostRecorderRuntimeIdentity?: () => { runtimeProcessInstanceId: string; runtimeOrigin: string };
	collect: DailyWorkProgressCollector;
	workDaySettings?: DailyWorkProgressWorkDaySettingsStore;
	/** 测试注入；默认按 KANBAN_DAILY_WORK_PROGRESS_TOKEN_USAGE_DISABLED 决定是否启用，库文件与统计 JSON 同目录。 */
	tokenUsage?: DailyWorkProgressTokenUsageTracker;
	onUpdated?: (revision: number) => void;
	/** 只有 token 区块变化；已按固定窗口合并。 */
	onTokenUsageUpdated?: (tokenUsageRevision: number) => void;
	now?: () => number;
	warn: (message: string) => void;
}): DailyWorkProgressStatisticsService {
	const now = deps.now ?? Date.now;
	const costRecorder =
		deps.costRecorder ??
		createDailyWorkProgressCollectionCostRecorder({ readRuntimeIdentity: deps.readCostRecorderRuntimeIdentity });
	const workDaySettings =
		deps.workDaySettings ??
		createDailyWorkProgressWorkDaySettingsStore({
			filePath: join(dirname(deps.storageFilePath), "work-day-settings.json"),
			now,
		});
	const tokenUsage =
		deps.tokenUsage ??
		createDailyWorkProgressTokenUsageTracker({
			databasePath: join(dirname(deps.storageFilePath), DAILY_WORK_PROGRESS_TOKEN_USAGE_DATABASE_FILE_NAME),
			disabled: process.env.KANBAN_DAILY_WORK_PROGRESS_TOKEN_USAGE_DISABLED === "1",
			now,
			runMeasured: (operation) => costRecorder.run("token_usage_refresh", operation),
			onUpdated: (tokenUsageRevision) => deps.onTokenUsageUpdated?.(tokenUsageRevision),
		});
	let tokenUsageBackfillPending = false;
	let tokenRefreshInFlight: Promise<void> | null = null;
	let activeSourceIdentityKeys: string[] = [];
	let nonDoneTaskIdentityKeys: string[] = [];
	let recentActivityIdentityKeys: string[] = [];
	let sideSessionCreatedAtEpochMsByIdentityKey: Record<string, number> = {};
	let unsupportedTokenUsageAgentIdsByWorkspaceId: Record<string, string[]> = {};
	let unsupportedTokenUsageAgentIdsByTaskKey: Record<string, string[]> = {};
	let directManagedSessionsByTaskKey: Record<string, DailyWorkProgressTaskDirectManagedSessionMetadata[]> = {};
	let taskIncarnationCreatedAtByTaskKey: Record<string, number> = {};
	let workDayStartMinuteOfDay = DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY;
	let workDaySettingsProblem: string | null = null;
	let state = createEmptyDailyWorkProgressStatisticsStore(now());
	let projects: RuntimeDailyWorkProgressSummary["projects"] = [];
	let initialized = false;
	let lastRefreshFailed = false;
	let closed = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let refreshInFlight: Promise<void> | null = null;
	let serializationTail: Promise<unknown> = Promise.resolve();
	let hasPendingHistoricalReads = false;
	const views = new Map<string, WatchedDailyWorkProgressView>();
	const summaryCache = new Map<string, RuntimeDailyWorkProgressSummary>();
	function serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = serializationTail.then(operation);
		serializationTail = result.catch(() => {});
		return result;
	}
	function project(request: RuntimeDailyWorkProgressRequest): RuntimeDailyWorkProgressSummary {
		const key = JSON.stringify(request);
		let summary = summaryCache.get(key);
		if (!summary) {
			summary = measureDailyWorkProgressSynchronousStage("statistics_summary_projection", () =>
				buildDailyWorkProgressSummary({
					facts: Object.values(state.factsByEventId),
					coverage: buildCoverage(state, projects),
					projects,
					request,
					workDayStartMinuteOfDay,
					revision: state.revision,
				}),
			);
			if (workDaySettingsProblem && !summary.coverage.warnings.includes(workDaySettingsProblem))
				summary = {
					...summary,
					coverage: { ...summary.coverage, warnings: [...summary.coverage.warnings, workDaySettingsProblem] },
				};
			summaryCache.set(key, summary);
		}
		return {
			...summary,
			celebrationEligibleAchievementIds: summary.achievements
				.filter(
					(achievement) =>
						state.eligibleAchievementIds[achievement.achievementId] !== undefined &&
						state.claimedAchievementIds[achievement.achievementId] === undefined,
				)
				.map((achievement) => achievement.achievementId),
		};
	}
	/**
	 * 读取共享日界线。变化时所有 achievementId 都换新，先把各观察中的视图静默重建基线，
	 * 否则随后到来的实时事实会把当天已达成的里程碑全部重新判为可庆祝。
	 */
	async function synchronizeWorkDaySettings(): Promise<boolean> {
		let settings: Awaited<ReturnType<DailyWorkProgressWorkDaySettingsStore["read"]>>;
		try {
			settings = await workDaySettings.read();
		} catch {
			settings = { workDayStartMinuteOfDay, problem: "日界线设置暂时无法读取，沿用上次读到的设置" };
		}
		const problemChanged = settings.problem !== workDaySettingsProblem;
		workDaySettingsProblem = settings.problem;
		if (settings.workDayStartMinuteOfDay === workDayStartMinuteOfDay) {
			if (problemChanged) summaryCache.clear();
			return problemChanged;
		}
		workDayStartMinuteOfDay = settings.workDayStartMinuteOfDay;
		summaryCache.clear();
		for (const view of views.values())
			view.achievementIds = new Set(
				project(view.request).achievements.map((achievement) => achievement.achievementId),
			);
		return true;
	}
	async function refresh(): Promise<void> {
		if (closed) return;
		if (!refreshInFlight)
			refreshInFlight = serialize(async () => {
				await costRecorder.run("refresh", async () => {
					const workDayChanged = await synchronizeWorkDaySettings();
					const mutation = await mutateDailyWorkProgressStatisticsStore(deps.storageFilePath, async (current) => {
						const before = statisticsSignature(current);
						const precedingFactIds = new Set(Object.keys(current.factsByEventId));
						const collected = await deps.collect(current);
						const liveIds = new Set(collected.liveFactEventIds);
						const historicalFacts = Object.values(current.factsByEventId).filter(
							(fact) => !precedingFactIds.has(fact.eventId) && !liveIds.has(fact.eventId),
						);
						const projectSetChanged = JSON.stringify(projects) !== JSON.stringify(collected.projects);
						projects = collected.projects;
						hasPendingHistoricalReads = collected.hasPendingHistoricalReads;
						activeSourceIdentityKeys = collected.activeSourceIdentityKeys ?? activeSourceIdentityKeys;
						nonDoneTaskIdentityKeys = collected.nonDoneTaskIdentityKeys ?? nonDoneTaskIdentityKeys;
						recentActivityIdentityKeys = collected.recentActivityIdentityKeys ?? recentActivityIdentityKeys;
						sideSessionCreatedAtEpochMsByIdentityKey =
							collected.sideSessionCreatedAtEpochMsByIdentityKey ?? sideSessionCreatedAtEpochMsByIdentityKey;
						unsupportedTokenUsageAgentIdsByWorkspaceId =
							collected.unsupportedTokenUsageAgentIdsByWorkspaceId ?? unsupportedTokenUsageAgentIdsByWorkspaceId;
						unsupportedTokenUsageAgentIdsByTaskKey =
							collected.unsupportedTokenUsageAgentIdsByTaskKey ?? unsupportedTokenUsageAgentIdsByTaskKey;
						directManagedSessionsByTaskKey =
							collected.directManagedSessionsByTaskKey ?? directManagedSessionsByTaskKey;
						taskIncarnationCreatedAtByTaskKey =
							collected.taskIncarnationCreatedAtByTaskKey ?? taskIncarnationCreatedAtByTaskKey;
						const changed =
							before !== statisticsSignature(current) ||
							projectSetChanged ||
							(collected.retractedFactCount ?? 0) > 0;
						if (changed) current.revision++;
						state = current;
						if (changed) summaryCache.clear();
						for (const view of changed ? views.values() : []) {
							const summary = project(view.request);
							const liveMetrics = new Set(
								collected.liveFactEventIds.flatMap((id) => {
									const fact = current.factsByEventId[id];
									return fact &&
										(view.request.workspaceId === null || view.request.workspaceId === fact.workspaceId)
										? [fact.metric]
										: [];
								}),
							);
							const quietlyBackfilledMetrics = new Set(
								historicalFacts
									.filter(
										(fact) =>
											view.request.workspaceId === null || view.request.workspaceId === fact.workspaceId,
									)
									.map((fact) => fact.metric),
							);
							for (const achievement of summary.achievements) {
								if (
									!projectSetChanged &&
									!view.achievementIds.has(achievement.achievementId) &&
									liveMetrics.has(achievement.metric) &&
									!quietlyBackfilledMetrics.has(achievement.metric)
								)
									current.eligibleAchievementIds[achievement.achievementId] = now();
							}
							view.achievementIds = new Set(
								summary.achievements.map((achievement) => achievement.achievementId),
							);
						}
						// 过期领取仅用于避免重复反馈；历史成果事实保留，供今后的日纪录比较。
						for (const records of [current.eligibleAchievementIds, current.claimedAchievementIds])
							for (const [id, timestamp] of Object.entries(records))
								if (now() - timestamp > 14 * 86_400_000) delete records[id];
						return changed;
					});
					state = mutation.state;
					initialized = true;
					const recovered = lastRefreshFailed;
					lastRefreshFailed = false;
					if (mutation.result || recovered || workDayChanged) deps.onUpdated?.(state.revision);
				});
			})
				.catch((error: unknown) => {
					if (!lastRefreshFailed) {
						lastRefreshFailed = true;
						deps.onUpdated?.(state.revision);
					}
					throw error;
				})
				.finally(() => {
					refreshInFlight = null;
				});
		try {
			await refreshInFlight;
		} finally {
			// 进展刷新失败也照常读取 token：两者只共享来源清单快照，互不阻塞。
			await refreshTokenUsage();
		}
	}
	/**
	 * token 采集在统计 JSON 锁和串行链之外、单独计量地运行：只读本轮已确认的来源清单快照，
	 * 失败只降级 token 区块，庆祝领取也不必等它。
	 */
	function refreshTokenUsage(): Promise<void> {
		if (closed) return Promise.resolve();
		tokenRefreshInFlight ??= tokenUsage
			.refresh({
				sourcesByIdentityKey: state.nativeSourcesByIdentityKey,
				activeIdentityKeys: activeSourceIdentityKeys,
				nonDoneTaskIdentityKeys,
				recentActivityIdentityKeys,
				sideSessionCreatedAtEpochMsByIdentityKey,
				currentBoardTaskIncarnationCreatedAtByTaskKey: taskIncarnationCreatedAtByTaskKey,
				unsupportedAgentIdsByWorkspaceId: unsupportedTokenUsageAgentIdsByWorkspaceId,
				unsupportedAgentIdsByTaskKey: unsupportedTokenUsageAgentIdsByTaskKey,
			})
			.then((pending) => {
				tokenUsageBackfillPending = pending;
			})
			.finally(() => {
				tokenRefreshInFlight = null;
			});
		return tokenRefreshInFlight;
	}
	function schedule(): void {
		if (closed || timer !== null) return;
		timer = setTimeout(
			() => {
				timer = null;
				void refresh()
					.catch(() => deps.warn("今日进展统计更新失败；保留已有记录并稍后重试。"))
					.finally(schedule);
			},
			hasPendingHistoricalReads ? 200 : tokenUsageBackfillPending ? 1_000 : 2_000,
		);
		timer.unref();
	}
	return {
		async getSummary(request) {
			if (!initialized) await refresh();
			if (lastRefreshFailed) throw new Error("统计持久记录暂时不可读，已有记录未覆盖");
			if (request.workspaceId !== null && !projects.some((project) => project.workspaceId === request.workspaceId))
				throw new Error("统计项目不在当前已登记项目中");
			const summary = project(request);
			const key = JSON.stringify(request);
			if (!views.has(key)) {
				if (views.size >= 128) {
					const firstKey = views.keys().next().value;
					if (firstKey) {
						views.delete(firstKey);
						summaryCache.delete(firstKey);
					}
				}
				views.set(key, {
					request,
					achievementIds: new Set(summary.achievements.map((achievement) => achievement.achievementId)),
				});
			}
			return summary;
		},
		async getTokenUsageSummary(request) {
			if (!initialized) await refresh();
			if (request.workspaceId !== null && !projects.some((project) => project.workspaceId === request.workspaceId))
				throw new Error("统计项目不在当前已登记项目中");
			return tokenUsage.getSummary(
				request,
				request.workDayStartMinuteOfDay ?? workDayStartMinuteOfDay,
				projects.map((project) => project.workspaceId),
			);
		},
		async getTaskEstimatedCostBatch(request) {
			if (!initialized) await refresh();
			return tokenUsage.getTaskEstimatedCostBatch(
				request,
				projects.map((project) => project.workspaceId),
				{
					directManagedSessionsByTaskKey,
					taskIncarnationCreatedAtByTaskKey,
				},
			);
		},
		async getTaskEstimatedCostDetail(request) {
			if (!initialized) await refresh();
			if (!projects.some((project) => project.workspaceId === request.workspaceId))
				throw new Error("统计项目不在当前已登记项目中");
			return tokenUsage.getTaskEstimatedCostDetail(request, {
				directManagedSessionsByTaskKey,
				taskIncarnationCreatedAtByTaskKey,
			});
		},
		async claimCelebrations(request) {
			if (!initialized) await refresh();
			if (lastRefreshFailed) throw new Error("统计持久记录暂时不可读，暂不领取庆祝");
			return serialize(() =>
				costRecorder.run("celebration_claim", async () => {
					const result = await mutateDailyWorkProgressStatisticsStore(deps.storageFilePath, async (current) => {
						state = current;
						summaryCache.clear();
						const summary = project(request);
						const requested = new Set(request.achievementIds);
						const achievements = summary.achievements.filter(
							(achievement) =>
								requested.has(achievement.achievementId) &&
								current.eligibleAchievementIds[achievement.achievementId] !== undefined &&
								current.claimedAchievementIds[achievement.achievementId] === undefined,
						);
						for (const achievement of achievements)
							current.claimedAchievementIds[achievement.achievementId] = now();
						return { achievements };
					});
					state = result.state;
					return result.result;
				}),
			);
		},
		async setWorkDayStart(request) {
			if (!initialized) await refresh();
			return serialize(async () => {
				await workDaySettings.write(request.workDayStartMinuteOfDay);
				if (await synchronizeWorkDaySettings()) deps.onUpdated?.(state.revision);
				return { workDayStartMinuteOfDay };
			});
		},
		async getWorkDayStartMinuteOfDay() {
			if (!initialized) await refresh();
			return workDayStartMinuteOfDay;
		},
		peekWorkDayStartMinuteOfDay() {
			return initialized ? workDayStartMinuteOfDay : null;
		},
		refresh,
		start() {
			schedule();
		},
		async close() {
			closed = true;
			if (timer !== null) clearTimeout(timer);
			timer = null;
			await serializationTail;
			await tokenRefreshInFlight;
			tokenUsage.close();
			costRecorder.close();
		},
	};
}
