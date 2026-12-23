import { performance } from "node:perf_hooks";
import type {
	RuntimeDailyWorkProgressRequest,
	RuntimeDailyWorkProgressTokenUsageSummary,
	RuntimeTaskEstimatedCostBatchRequest,
	RuntimeTaskEstimatedCostBatchResponse,
	RuntimeTaskEstimatedCostDetailRequest,
	RuntimeTaskEstimatedCostDetailResponse,
} from "../core/api-contract";
import { measureDailyWorkProgressSynchronousStage } from "../diagnostics/daily-work-progress-collection-cost-recorder";
import type { DailyWorkProgressTaskDirectManagedSessionMetadata } from "./daily-work-progress-statistics-collector";
import {
	createDailyWorkProgressTokenUsageCollector,
	type DailyWorkProgressTokenUsageCollectionResult,
	type DailyWorkProgressTokenUsageCollector,
	type DailyWorkProgressTokenUsageSourceInventory,
} from "./daily-work-progress-token-usage-collector";
import {
	type DailyWorkProgressTokenUsageDatabase,
	openDailyWorkProgressTokenUsageDatabase,
} from "./daily-work-progress-token-usage-database";
import { DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE } from "./daily-work-progress-token-usage-pricing";
import {
	aggregateDailyWorkProgressTokenUsageDays,
	buildDailyWorkProgressTokenUsageSummary,
	buildUnavailableDailyWorkProgressTokenUsageSummary,
	createDailyWorkProgressTokenUsageWorkDateResolver,
	DAILY_WORK_PROGRESS_TOKEN_USAGE_DAILY_SERIES_DAYS,
	type DailyWorkProgressTokenUsageDayAggregates,
	readDailyWorkProgressTokenUsageFirstSeriesDate,
} from "./daily-work-progress-token-usage-projection";
import {
	buildTaskEstimatedCostSummaries,
	type TaskEstimatedCostCoverageSignal,
} from "./task-estimated-cost-projection";

// token 区块与进展统计分开计版本：token 变化不重读进展与庆祝，广播按固定窗口合并，避免回填期间刷屏。
const DEFAULT_BROADCAST_COALESCING_MS = 15_000;
const DEFAULT_MINIMUM_REFRESH_INTERVAL_MS = 1_000;
const MAXIMUM_CACHED_SUMMARIES = 32;
const MAXIMUM_CACHED_HISTORY_SCOPES = 16;
const MAXIMUM_CACHED_WORK_DATES_PER_CALENDAR = 64_000;
// 实时写入只落在最近两天：更早的部分按 6 小时对齐的分界缓存，只有回填写入更早的数据时才重算。
const RECENT_PART_SPAN_MS = 48 * 3_600_000;
const HISTORY_SPLIT_ALIGNMENT_MS = 6 * 3_600_000;
const UNSUPPORTED_AGENT_DISPLAY_NAMES: Record<string, string> = {
	antigravity: "Antigravity",
	kimi: "Kimi",
	cursor: "Cursor",
	omp: "oh-my-pi",
	droid: "Droid",
	kiro: "Kiro",
	cline: "Cline",
};

export interface DailyWorkProgressTokenUsageTaskEstimatedCostContext {
	directManagedSessionsByTaskKey: Readonly<
		Record<string, readonly DailyWorkProgressTaskDirectManagedSessionMetadata[]>
	>;
	taskIncarnationCreatedAtByTaskKey: Readonly<Record<string, number>>;
}

export interface DailyWorkProgressTokenUsageTracker {
	/** 在 JSON 统计锁之外运行；失败只降级 token 区块。返回是否仍有待回填的来源。 */
	refresh(inventory: DailyWorkProgressTokenUsageSourceInventory): Promise<boolean>;
	/** registeredWorkspaceIds 是当前已登记项目；「全部项目」只汇总它们，与进展三项口径一致。 */
	getSummary(
		request: RuntimeDailyWorkProgressRequest,
		workDayStartMinuteOfDay: number,
		registeredWorkspaceIds: readonly string[],
	): RuntimeDailyWorkProgressTokenUsageSummary;
	getTaskEstimatedCostBatch(
		request: RuntimeTaskEstimatedCostBatchRequest,
		registeredWorkspaceIds: readonly string[],
		context: DailyWorkProgressTokenUsageTaskEstimatedCostContext,
	): RuntimeTaskEstimatedCostBatchResponse;
	getTaskEstimatedCostDetail(
		request: RuntimeTaskEstimatedCostDetailRequest,
		context: DailyWorkProgressTokenUsageTaskEstimatedCostContext,
	): RuntimeTaskEstimatedCostDetailResponse;
	close(): void;
}

function isTransientDatabaseOpenFailure(error: unknown): boolean {
	const code = (error as { code?: string } | null)?.code;
	return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}

export function createDailyWorkProgressTokenUsageTracker(deps: {
	databasePath: string;
	disabled: boolean;
	now: () => number;
	runMeasured: <T>(operation: () => Promise<T>) => Promise<T>;
	onUpdated?: (revision: number) => void;
	openDatabase?: (path: string) => DailyWorkProgressTokenUsageDatabase;
	createCollector?: (database: DailyWorkProgressTokenUsageDatabase) => DailyWorkProgressTokenUsageCollector;
	broadcastCoalescingMs?: number;
	/** 两次采集之间的最短间隔；进展回填按 200ms 调度时，token 不跟着每 200ms 读满预算。 */
	minimumRefreshIntervalMs?: number;
}): DailyWorkProgressTokenUsageTracker {
	const broadcastCoalescingMs = deps.broadcastCoalescingMs ?? DEFAULT_BROADCAST_COALESCING_MS;
	const minimumRefreshIntervalMs = deps.minimumRefreshIntervalMs ?? DEFAULT_MINIMUM_REFRESH_INTERVAL_MS;
	let database: DailyWorkProgressTokenUsageDatabase | null = null;
	let collector: DailyWorkProgressTokenUsageCollector | null = null;
	let permanentUnavailableReason: string | null = null;
	let transientUnavailableReason: string | null = null;
	let lastDataVersion: number | null = null;
	let revision = 0;
	let historyRevision = 0;
	let refreshedOnce = false;
	let lastRefreshStartedAt = Number.NEGATIVE_INFINITY;
	let lastResult: DailyWorkProgressTokenUsageCollectionResult | null = null;
	let refreshProblem: string | null = null;
	let lastBroadcastAtEpochMs = Number.NEGATIVE_INFINITY;
	let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
	let closed = false;
	const summaryCache = new Map<string, { revision: number; summary: RuntimeDailyWorkProgressTokenUsageSummary }>();
	const historyCache = new Map<
		string,
		{
			historyRevision: number;
			history: DailyWorkProgressTokenUsageDayAggregates;
			earliestBucketStartEpochMs: number | null;
		}
	>();
	const workDatesByCalendar = new Map<string, Map<number, string>>();

	function ensureDatabase(): DailyWorkProgressTokenUsageDatabase | null {
		if (deps.disabled || closed || permanentUnavailableReason !== null) return null;
		if (!database) {
			try {
				database = (deps.openDatabase ?? openDailyWorkProgressTokenUsageDatabase)(deps.databasePath);
				collector = (
					deps.createCollector ??
					((opened) => createDailyWorkProgressTokenUsageCollector({ database: opened, now: deps.now }))
				)(database);
				transientUnavailableReason = null;
			} catch (error) {
				database = null;
				// 另一运行时正在建库时会短暂忙，下一轮重试；其他错误（例如原生模块 ABI 不匹配）本次运行内不再重试。
				if (isTransientDatabaseOpenFailure(error))
					transientUnavailableReason = "token 用量存储正被其他运行时初始化，稍后重试";
				else permanentUnavailableReason = "token 用量存储无法打开，本次运行暂不统计 token";
				return null;
			}
		}
		return database;
	}
	function broadcast(): void {
		broadcastTimer = null;
		lastBroadcastAtEpochMs = Date.now();
		deps.onUpdated?.(revision);
	}
	function scheduleBroadcast(): void {
		if (closed || !deps.onUpdated || broadcastTimer !== null) return;
		const delay = Math.max(0, lastBroadcastAtEpochMs + broadcastCoalescingMs - Date.now());
		if (delay === 0) {
			broadcast();
			return;
		}
		broadcastTimer = setTimeout(broadcast, delay);
		broadcastTimer.unref();
	}
	function coverageSignature(): string {
		return JSON.stringify([
			refreshProblem,
			lastResult?.hasPendingBackfill,
			[...(lastResult?.unsupportedAgentIdsByWorkspaceId ?? new Map<string, Set<string>>())].map(([id, agents]) => [
				id,
				[...agents].sort(),
			]),
			[...(lastResult?.oversizedLinesSkippedByWorkspaceId ?? [])],
			[...(lastResult?.unreadableSourceCountByWorkspaceId ?? [])],
			[...(lastResult?.missingSourceCountByWorkspaceId ?? [])],
			[...(lastResult?.truncatedSubagentSourceCountByWorkspaceId ?? [])],
			[...(lastResult?.unreadableSubagentDirectoryCountByWorkspaceId ?? [])],
		]);
	}
	function readCoverageWarnings(workspaceIds: ReadonlySet<string>): string[] {
		const warnings: string[] = [];
		if (refreshProblem) warnings.push(refreshProblem);
		const unsupported = new Set<string>();
		for (const [id, agents] of lastResult?.unsupportedAgentIdsByWorkspaceId ?? [])
			if (workspaceIds.has(id))
				for (const agent of agents) unsupported.add(UNSUPPORTED_AGENT_DISPLAY_NAMES[agent] ?? agent);
		if (unsupported.size)
			warnings.push(`${[...unsupported].sort().join("、")} 会话的转录不含可核验的逐请求用量，暂不计入 token`);
		const sum = (counts: Map<string, number> | undefined) =>
			[...(counts ?? [])].reduce((total, [id, count]) => total + (workspaceIds.has(id) ? count : 0), 0);
		const oversized = sum(lastResult?.oversizedLinesSkippedByWorkspaceId);
		if (oversized) warnings.push(`跳过了 ${oversized} 行超过 16 MiB 的转录记录，用量可能略偏少`);
		const missing = sum(lastResult?.missingSourceCountByWorkspaceId);
		if (missing) warnings.push(`${missing} 个会话的转录文件已不存在，其用量未计入`);
		if (sum(lastResult?.unreadableSourceCountByWorkspaceId)) warnings.push("部分会话转录暂时不可读，稍后重试");
		if (sum(lastResult?.truncatedSubagentSourceCountByWorkspaceId))
			warnings.push("部分 Claude 子代理目录超出扫描上限，用量统计可能偏低");
		if (sum(lastResult?.unreadableSubagentDirectoryCountByWorkspaceId))
			warnings.push("部分 Claude 子代理目录暂时不可读，已统计其余可读转录");
		return warnings;
	}
	function readTaskCoverageSignal(taskKey: string): TaskEstimatedCostCoverageSignal {
		const unsupportedAgents = lastResult?.unsupportedAgentIdsByTaskKey?.get(taskKey);
		return {
			isBackfillPending: !refreshedOnce || (lastResult?.pendingBackfillTaskKeys?.has(taskKey) ?? false),
			unsupportedAgentIds: unsupportedAgents ? [...unsupportedAgents].sort() : [],
			missingTranscriptSessionCount: lastResult?.missingSourceCountByTaskKey?.get(taskKey) ?? 0,
			unreadableTranscriptSessionCount: lastResult?.unreadableSourceCountByTaskKey?.get(taskKey) ?? 0,
			oversizedLinesSkipped: lastResult?.oversizedLinesSkippedByTaskKey?.get(taskKey) ?? 0,
			verifiedReadableSessionIds: lastResult?.verifiedReadableSessionIdsByTaskKey?.get(taskKey),
			problematicSessionIds: lastResult?.problematicSessionIdsByTaskKey?.get(taskKey),
		};
	}

	function readWorkDateResolver(timeZone: string, workDayStartMinuteOfDay: number) {
		const calendarKey = `${timeZone}|${workDayStartMinuteOfDay}`;
		let cache = workDatesByCalendar.get(calendarKey);
		if (!cache || cache.size > MAXIMUM_CACHED_WORK_DATES_PER_CALENDAR) {
			if (workDatesByCalendar.size >= 8) workDatesByCalendar.clear();
			cache = new Map();
			workDatesByCalendar.set(calendarKey, cache);
		}
		return createDailyWorkProgressTokenUsageWorkDateResolver(timeZone, workDayStartMinuteOfDay, cache);
	}

	return {
		async refresh(inventory) {
			const opened = ensureDatabase();
			if (!opened || !collector || closed) return lastResult?.hasPendingBackfill ?? false;
			if (performance.now() - lastRefreshStartedAt < minimumRefreshIntervalMs)
				return lastResult?.hasPendingBackfill ?? false;
			lastRefreshStartedAt = performance.now();
			const activeCollector = collector;
			const coverageBefore = coverageSignature();
			let changed = false;
			try {
				const dataVersion = opened.readDataVersion();
				// 其他运行时提交后 data_version 变化；本连接自己的提交不改变它，需另看插入数。
				// 不知道对方写了哪些日子，历史缓存一并失效。
				if (lastDataVersion !== null && dataVersion !== lastDataVersion) {
					changed = true;
					historyRevision += 1;
				}
				lastDataVersion = dataVersion;
				lastResult = await deps.runMeasured(() => activeCollector(inventory));
				refreshProblem = null;
				if (lastResult.insertedRequestCount > 0) changed = true;
				const earliestInserted = lastResult.earliestInsertedOccurredAtEpochMs;
				if (
					earliestInserted !== null &&
					earliestInserted < deps.now() - RECENT_PART_SPAN_MS - HISTORY_SPLIT_ALIGNMENT_MS
				)
					historyRevision += 1;
			} catch {
				refreshProblem = "token 用量暂时无法更新，显示已有记录";
			}
			if (!refreshedOnce || coverageSignature() !== coverageBefore) changed = true;
			refreshedOnce = true;
			if (changed) {
				revision += 1;
				summaryCache.clear();
				scheduleBroadcast();
			}
			return lastResult?.hasPendingBackfill ?? false;
		},
		getSummary(request, workDayStartMinuteOfDay, registeredWorkspaceIds) {
			const nowEpochMs = deps.now();
			if (deps.disabled)
				return buildUnavailableDailyWorkProgressTokenUsageSummary({
					request,
					workDayStartMinuteOfDay,
					nowEpochMs,
					status: "disabled",
					reason: "token 用量统计已通过 KANBAN_DAILY_WORK_PROGRESS_TOKEN_USAGE_DISABLED 关闭",
				});
			const opened = ensureDatabase();
			if (!opened)
				return buildUnavailableDailyWorkProgressTokenUsageSummary({
					request,
					workDayStartMinuteOfDay,
					nowEpochMs,
					status: "unavailable",
					reason: permanentUnavailableReason ?? transientUnavailableReason ?? "token 用量存储尚未就绪",
				});
			const workspaceIds = (
				request.workspaceId === null ? [...registeredWorkspaceIds] : [request.workspaceId]
			).sort();
			const key = JSON.stringify([
				request.workspaceId,
				request.dateKey,
				request.timeZone,
				workDayStartMinuteOfDay,
				workspaceIds,
			]);
			const cached = summaryCache.get(key);
			// 没有新数据时缓存仍有效；生成时刻按本次响应重写，浏览器据此锚定滚动窗口。
			if (cached?.revision === revision) return { ...cached.summary, generatedAtEpochMs: nowEpochMs };
			const resolveWorkDate = readWorkDateResolver(request.timeZone, workDayStartMinuteOfDay);
			const firstSeriesDate = readDailyWorkProgressTokenUsageFirstSeriesDate(request.dateKey);
			const splitEpochMs =
				Math.floor(nowEpochMs / HISTORY_SPLIT_ALIGNMENT_MS) * HISTORY_SPLIT_ALIGNMENT_MS - RECENT_PART_SPAN_MS;
			const historyKey = JSON.stringify([
				workspaceIds,
				request.timeZone,
				workDayStartMinuteOfDay,
				request.dateKey,
				splitEpochMs,
			]);
			let history = historyCache.get(historyKey);
			if (history?.historyRevision !== historyRevision) {
				const historyRows = measureDailyWorkProgressSynchronousStage("token_usage_database_query", () =>
					opened.queryQuarterHourAggregates({
						workspaceIds,
						fromEpochMs: nowEpochMs - (DAILY_WORK_PROGRESS_TOKEN_USAGE_DAILY_SERIES_DAYS + 2) * 86_400_000,
						toEpochMs: splitEpochMs,
					}),
				);
				history = {
					historyRevision,
					history: measureDailyWorkProgressSynchronousStage("token_usage_projection", () =>
						aggregateDailyWorkProgressTokenUsageDays(
							historyRows,
							resolveWorkDate,
							firstSeriesDate,
							request.dateKey,
						),
					),
					earliestBucketStartEpochMs: opened.readEarliestBucketStartEpochMs(workspaceIds),
				};
				if (historyCache.size >= MAXIMUM_CACHED_HISTORY_SCOPES) historyCache.clear();
				historyCache.set(historyKey, history);
			}
			const quarterHourRows = measureDailyWorkProgressSynchronousStage("token_usage_database_query", () =>
				opened.queryQuarterHourAggregates({ workspaceIds, fromEpochMs: splitEpochMs }),
			);
			const minuteRows = measureDailyWorkProgressSynchronousStage("token_usage_database_query", () =>
				opened.queryMinuteAggregates({ workspaceIds, fromEpochMs: nowEpochMs - 24 * 3_600_000 - 60_000 }),
			);
			// 历史缓存之后才出现第一条记录的项目，最早时刻取近期部分。
			let earliestBucketStartEpochMs = history.earliestBucketStartEpochMs;
			for (const row of quarterHourRows)
				if (earliestBucketStartEpochMs === null || row.bucketStartEpochMs < earliestBucketStartEpochMs)
					earliestBucketStartEpochMs = row.bucketStartEpochMs;
			const historyAggregates = history.history;
			const summary = measureDailyWorkProgressSynchronousStage("token_usage_projection", () =>
				buildDailyWorkProgressTokenUsageSummary({
					request,
					workDayStartMinuteOfDay,
					nowEpochMs,
					history: historyAggregates,
					quarterHourRows,
					minuteRows,
					earliestBucketStartEpochMs,
					coverageWarnings: readCoverageWarnings(new Set(workspaceIds)),
					backfillPending: !refreshedOnce || (lastResult?.hasPendingBackfill ?? false),
					resolveWorkDate,
				}),
			);
			if (summaryCache.size >= MAXIMUM_CACHED_SUMMARIES) summaryCache.clear();
			summaryCache.set(key, { revision, summary });
			return summary;
		},
		getTaskEstimatedCostBatch(request, registeredWorkspaceIds, context) {
			const nowEpochMs = deps.now();
			const recentWindowMinutes = request.recentWindowMinutes;
			if (deps.disabled) {
				return {
					status: "disabled",
					unavailableReason: "token 用量统计已通过 KANBAN_DAILY_WORK_PROGRESS_TOKEN_USAGE_DISABLED 关闭",
					generatedAtEpochMs: nowEpochMs,
					recentWindowMinutes,
					pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
					items: [],
				};
			}
			const opened = ensureDatabase();
			if (!opened) {
				return {
					status: "unavailable",
					unavailableReason: permanentUnavailableReason ?? transientUnavailableReason ?? "token 用量存储尚未就绪",
					generatedAtEpochMs: nowEpochMs,
					recentWindowMinutes,
					pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
					items: [],
				};
			}
			const registeredSet = new Set(registeredWorkspaceIds);
			const workspaceIds = (
				request.workspaceIds === undefined
					? [...registeredWorkspaceIds]
					: request.workspaceIds.filter((workspaceId) => registeredSet.has(workspaceId))
			).sort();
			const lifetimeRows = measureDailyWorkProgressSynchronousStage("token_usage_database_query", () =>
				opened.queryTaskSessionLifetimeAggregates({
					workspaceIds,
					attributionScope: "direct_managed_session",
				}),
			);
			const recentMinuteRows = measureDailyWorkProgressSynchronousStage("token_usage_database_query", () =>
				opened.queryTaskSessionMinuteAggregates({
					workspaceIds,
					fromEpochMs: nowEpochMs - recentWindowMinutes * 60_000 - 60_000,
					toEpochMs: nowEpochMs + 60_000,
					attributionScope: "direct_managed_session",
				}),
			);
			const scopedWorkspaceSet = new Set(workspaceIds);
			const scopedTaskIncarnationCreatedAtByTaskKey: Record<string, number> = {};
			for (const [taskKey, incarnation] of Object.entries(context.taskIncarnationCreatedAtByTaskKey)) {
				const separatorIndex = taskKey.indexOf("\0");
				if (separatorIndex > 0 && scopedWorkspaceSet.has(taskKey.slice(0, separatorIndex))) {
					scopedTaskIncarnationCreatedAtByTaskKey[taskKey] = incarnation;
				}
			}
			const items = measureDailyWorkProgressSynchronousStage("token_usage_projection", () =>
				buildTaskEstimatedCostSummaries({
					lifetimeRows,
					recentMinuteRows,
					nowEpochMs,
					recentWindowMinutes,
					directManagedSessionsByTaskKey: context.directManagedSessionsByTaskKey,
					taskIncarnationCreatedAtByTaskKey: scopedTaskIncarnationCreatedAtByTaskKey,
					coverageSignalByTaskKey: readTaskCoverageSignal,
					includeSessionBreakdown: false,
				}),
			);
			return {
				status: "ready",
				unavailableReason: null,
				generatedAtEpochMs: nowEpochMs,
				recentWindowMinutes,
				pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
				items,
			};
		},
		getTaskEstimatedCostDetail(request, context) {
			const nowEpochMs = deps.now();
			const recentWindowMinutes = request.recentWindowMinutes;
			if (deps.disabled) {
				return {
					status: "disabled",
					unavailableReason: "token 用量统计已通过 KANBAN_DAILY_WORK_PROGRESS_TOKEN_USAGE_DISABLED 关闭",
					generatedAtEpochMs: nowEpochMs,
					recentWindowMinutes,
					pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
					summary: null,
				};
			}
			const opened = ensureDatabase();
			if (!opened) {
				return {
					status: "unavailable",
					unavailableReason: permanentUnavailableReason ?? transientUnavailableReason ?? "token 用量存储尚未就绪",
					generatedAtEpochMs: nowEpochMs,
					recentWindowMinutes,
					pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
					summary: null,
				};
			}
			const lifetimeRows = measureDailyWorkProgressSynchronousStage("token_usage_database_query", () =>
				opened.queryTaskSessionLifetimeAggregates({
					workspaceIds: [request.workspaceId],
					taskId: request.taskId,
					taskIncarnationCreatedAtEpochMs: request.taskIncarnationCreatedAtEpochMs,
					attributionScope: "direct_managed_session",
				}),
			);
			const recentMinuteRows = measureDailyWorkProgressSynchronousStage("token_usage_database_query", () =>
				opened.queryTaskSessionMinuteAggregates({
					workspaceIds: [request.workspaceId],
					taskId: request.taskId,
					taskIncarnationCreatedAtEpochMs: request.taskIncarnationCreatedAtEpochMs,
					fromEpochMs: nowEpochMs - recentWindowMinutes * 60_000 - 60_000,
					toEpochMs: nowEpochMs + 60_000,
					attributionScope: "direct_managed_session",
				}),
			);
			const summaries = measureDailyWorkProgressSynchronousStage("token_usage_projection", () =>
				buildTaskEstimatedCostSummaries({
					lifetimeRows,
					recentMinuteRows,
					nowEpochMs,
					recentWindowMinutes,
					directManagedSessionsByTaskKey: context.directManagedSessionsByTaskKey,
					taskIncarnationCreatedAtByTaskKey: context.taskIncarnationCreatedAtByTaskKey,
					coverageSignalByTaskKey: readTaskCoverageSignal,
					includeSessionBreakdown: true,
					explicitTargetTask: {
						workspaceId: request.workspaceId,
						taskId: request.taskId,
						taskIncarnationCreatedAtEpochMs: request.taskIncarnationCreatedAtEpochMs,
					},
				}),
			);
			return {
				status: "ready",
				unavailableReason: null,
				generatedAtEpochMs: nowEpochMs,
				recentWindowMinutes,
				pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
				summary: summaries[0] ?? null,
			};
		},
		close() {
			closed = true;
			if (broadcastTimer !== null) clearTimeout(broadcastTimer);
			broadcastTimer = null;
			database?.close();
			database = null;
		},
	};
}
