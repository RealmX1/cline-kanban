import type {
	RuntimeTaskEstimatedCostBoundKind,
	RuntimeTaskEstimatedCostSessionBreakdown,
	RuntimeTaskEstimatedCostSessionRole,
	RuntimeTaskEstimatedCostSummary,
} from "../core/api-contract";
import type { DailyWorkProgressTaskDirectManagedSessionMetadata } from "./daily-work-progress-statistics-collector";
import { formatTokenUsageTaskKey } from "./daily-work-progress-token-usage-collector";
import type {
	DailyWorkProgressTokenUsageTaskSessionLifetimeRow,
	DailyWorkProgressTokenUsageTaskSessionMinuteRow,
} from "./daily-work-progress-token-usage-database";
import {
	DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
	estimateDailyWorkProgressTokenUsageCostUsd,
} from "./daily-work-progress-token-usage-pricing";

export interface TaskEstimatedCostCoverageSignal {
	isBackfillPending: boolean;
	unsupportedAgentIds: readonly string[];
	missingTranscriptSessionCount: number;
	unreadableTranscriptSessionCount: number;
	oversizedLinesSkipped: number;
	verifiedReadableSessionIds?: ReadonlySet<string>;
	problematicSessionIds?: ReadonlySet<string>;
}

export interface TaskEstimatedCostProjectionInput {
	lifetimeRows: readonly DailyWorkProgressTokenUsageTaskSessionLifetimeRow[];
	recentMinuteRows: readonly DailyWorkProgressTokenUsageTaskSessionMinuteRow[];
	nowEpochMs: number;
	recentWindowMinutes: number;
	directManagedSessionsByTaskKey: Readonly<
		Record<string, readonly DailyWorkProgressTaskDirectManagedSessionMetadata[]>
	>;
	taskIncarnationCreatedAtByTaskKey: Readonly<Record<string, number>>;
	coverageSignalByTaskKey: (taskKey: string) => TaskEstimatedCostCoverageSignal;
	includeSessionBreakdown: boolean;
	/** 仅查询单卡时传入，即使该卡尚无任何 token 行也返回结构化覆盖摘要。 */
	explicitTargetTask?: {
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs?: number;
	};
}

interface SessionAccumulator {
	conversationSessionId: string;
	role: RuntimeTaskEstimatedCostSessionRole;
	agentId: string;
	totalPricedCostUsd: number;
	totalPricedTokens: number;
	totalUnpricedTokens: number;
	totalTokens: number;
	totalRequestCount: number;
	recentPricedCostUsd: number;
	recentPricedTokens: number;
	recentUnpricedTokens: number;
	recentTokens: number;
	recentRequestCount: number;
	lastUsageObservedAtEpochMs: number | null;
	unpricedModelIds: Set<string>;
}

interface TaskAccumulator {
	workspaceId: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
	sessionsById: Map<string, SessionAccumulator>;
}

const SESSION_ROLE_SORT_ORDER: Record<RuntimeTaskEstimatedCostSessionRole, number> = {
	main: 0,
	former_main: 1,
	task_collaborator: 2,
	by_the_way: 3,
	unknown: 4,
};

function readRowTokens(row: DailyWorkProgressTokenUsageTaskSessionLifetimeRow): number {
	return (
		row.uncachedInputTokens +
		row.cacheWrite5mInputTokens +
		row.cacheWrite1hInputTokens +
		row.cacheWriteUnspecifiedInputTokens +
		row.cacheReadInputTokens +
		row.outputTokens
	);
}

function readUnpricedModelLabel(row: DailyWorkProgressTokenUsageTaskSessionLifetimeRow): string {
	const model = row.modelId === "" ? `${row.providerId}:（未记录模型）` : row.modelId;
	return row.speed === "standard" ? model : `${model}（${row.speed}）`;
}

function inferAgentIdFromProvider(providerId: string): string {
	if (providerId === "anthropic") return "claude";
	if (providerId === "openai") return "codex";
	if (providerId === "antigravity") return "antigravity";
	if (providerId === "kimi-code" || providerId === "kimi-custom" || providerId.startsWith("kimi-custom:"))
		return "kimi";
	if (providerId === "omp" || providerId.startsWith("omp:")) return "omp";
	return providerId;
}

function resolveCostBoundKind(pricedTokens: number, unpricedTokens: number): RuntimeTaskEstimatedCostBoundKind {
	if (pricedTokens === 0) return "unavailable";
	return unpricedTokens > 0 ? "lower_bound_with_unpriced_usage" : "exact_catalog_estimate";
}

function resolveNullableCostUsd(
	pricedTokens: number,
	pricedCostUsd: number,
	hasOverallPricedBaseline: boolean,
	windowRequestCount: number,
): number | null {
	if (pricedTokens > 0) return pricedCostUsd;
	// 近期窗口内没有新请求，但整个任务/会话有已定价用量时，窗口成本明确为 0（而非 unavailable）。
	if (hasOverallPricedBaseline && windowRequestCount === 0) return 0;
	return null;
}

function createEmptySessionAccumulator(
	conversationSessionId: string,
	role: RuntimeTaskEstimatedCostSessionRole,
	agentId: string,
): SessionAccumulator {
	return {
		conversationSessionId,
		role,
		agentId,
		totalPricedCostUsd: 0,
		totalPricedTokens: 0,
		totalUnpricedTokens: 0,
		totalTokens: 0,
		totalRequestCount: 0,
		recentPricedCostUsd: 0,
		recentPricedTokens: 0,
		recentUnpricedTokens: 0,
		recentTokens: 0,
		recentRequestCount: 0,
		lastUsageObservedAtEpochMs: null,
		unpricedModelIds: new Set(),
	};
}

export function buildTaskEstimatedCostSummaries(
	input: TaskEstimatedCostProjectionInput,
): RuntimeTaskEstimatedCostSummary[] {
	const tasksByCompositeKey = new Map<string, TaskAccumulator>();
	const sessionMetadataByTaskKey = new Map<string, Map<string, DailyWorkProgressTaskDirectManagedSessionMetadata>>();
	for (const [taskKey, sessions] of Object.entries(input.directManagedSessionsByTaskKey)) {
		const map = new Map<string, DailyWorkProgressTaskDirectManagedSessionMetadata>();
		for (const session of sessions) map.set(session.conversationSessionId, session);
		sessionMetadataByTaskKey.set(taskKey, map);
	}

	function ensureTaskAccumulator(
		workspaceId: string,
		taskId: string,
		taskIncarnationCreatedAtEpochMs: number,
	): TaskAccumulator {
		const taskKey = formatTokenUsageTaskKey(workspaceId, taskId);
		const compositeKey = `${taskKey}\0${taskIncarnationCreatedAtEpochMs}`;
		let accumulator = tasksByCompositeKey.get(compositeKey);
		if (!accumulator) {
			accumulator = {
				workspaceId,
				taskId,
				taskIncarnationCreatedAtEpochMs,
				sessionsById: new Map(),
			};
			const knownSessions = input.directManagedSessionsByTaskKey[taskKey] ?? [];
			for (const session of knownSessions) {
				accumulator.sessionsById.set(
					session.conversationSessionId,
					createEmptySessionAccumulator(session.conversationSessionId, session.role, session.agentId),
				);
			}
			tasksByCompositeKey.set(compositeKey, accumulator);
		}
		return accumulator;
	}

	function ensureSessionAccumulator(
		taskAccumulator: TaskAccumulator,
		row: DailyWorkProgressTokenUsageTaskSessionLifetimeRow,
	): SessionAccumulator {
		const taskKey = formatTokenUsageTaskKey(taskAccumulator.workspaceId, taskAccumulator.taskId);
		const metadata = sessionMetadataByTaskKey.get(taskKey)?.get(row.conversationSessionId);
		let session = taskAccumulator.sessionsById.get(row.conversationSessionId);
		if (!session) {
			session = createEmptySessionAccumulator(
				row.conversationSessionId,
				metadata?.role ?? (row.conversationSessionId === taskAccumulator.taskId ? "main" : "unknown"),
				metadata?.agentId ?? inferAgentIdFromProvider(row.providerId),
			);
			taskAccumulator.sessionsById.set(row.conversationSessionId, session);
		}
		return session;
	}

	for (const row of input.lifetimeRows) {
		if (row.attributionScope !== "direct_managed_session") continue;
		const taskKey = formatTokenUsageTaskKey(row.workspaceId, row.taskId);
		const currentIncarnation = input.taskIncarnationCreatedAtByTaskKey[taskKey];
		// 如果当前卡片已确认最新代次，过滤掉同名旧代次的遗留桶，防止串台。
		if (
			input.explicitTargetTask?.taskIncarnationCreatedAtEpochMs === undefined &&
			currentIncarnation !== undefined &&
			row.taskIncarnationCreatedAtEpochMs !== currentIncarnation
		)
			continue;
		const taskAccumulator = ensureTaskAccumulator(row.workspaceId, row.taskId, row.taskIncarnationCreatedAtEpochMs);
		const session = ensureSessionAccumulator(taskAccumulator, row);
		const tokens = readRowTokens(row);
		const costUsd = estimateDailyWorkProgressTokenUsageCostUsd(row);
		session.totalTokens += tokens;
		session.totalRequestCount += row.requestCount;
		if (row.lastOccurredAtEpochMs > 0) {
			session.lastUsageObservedAtEpochMs = Math.max(
				session.lastUsageObservedAtEpochMs ?? 0,
				row.lastOccurredAtEpochMs,
			);
		}
		if (costUsd === null) {
			session.totalUnpricedTokens += tokens;
			if (tokens > 0) session.unpricedModelIds.add(readUnpricedModelLabel(row));
		} else {
			session.totalPricedTokens += tokens;
			session.totalPricedCostUsd += costUsd;
		}
	}

	const windowStartEpochMs = input.nowEpochMs - input.recentWindowMinutes * 60_000;
	const earliestFullMinuteBucketStartEpochMs = Math.ceil(windowStartEpochMs / 60_000) * 60_000;
	const currentMinuteStartEpochMs = Math.floor(input.nowEpochMs / 60_000) * 60_000;
	for (const row of input.recentMinuteRows) {
		if (row.attributionScope !== "direct_managed_session") continue;
		// 分钟桶精度严格界定在 [ceil(windowStart), floor(now)] 内：不纳入早于窗口起点的不完整旧分钟桶，也不纳入未来分钟桶。
		if (row.bucketStartEpochMs > currentMinuteStartEpochMs) continue;
		if (row.bucketStartEpochMs < earliestFullMinuteBucketStartEpochMs) continue;
		const taskKey = formatTokenUsageTaskKey(row.workspaceId, row.taskId);
		const currentIncarnation = input.taskIncarnationCreatedAtByTaskKey[taskKey];
		if (
			input.explicitTargetTask?.taskIncarnationCreatedAtEpochMs === undefined &&
			currentIncarnation !== undefined &&
			row.taskIncarnationCreatedAtEpochMs !== currentIncarnation
		)
			continue;
		const taskAccumulator = ensureTaskAccumulator(row.workspaceId, row.taskId, row.taskIncarnationCreatedAtEpochMs);
		const session = ensureSessionAccumulator(taskAccumulator, row);
		const tokens = readRowTokens(row);
		const costUsd = estimateDailyWorkProgressTokenUsageCostUsd(row);
		session.recentTokens += tokens;
		session.recentRequestCount += row.requestCount;
		if (row.lastOccurredAtEpochMs > 0) {
			session.lastUsageObservedAtEpochMs = Math.max(
				session.lastUsageObservedAtEpochMs ?? 0,
				row.lastOccurredAtEpochMs,
			);
		}
		if (costUsd === null) {
			session.recentUnpricedTokens += tokens;
			if (tokens > 0) session.unpricedModelIds.add(readUnpricedModelLabel(row));
		} else {
			session.recentPricedTokens += tokens;
			session.recentPricedCostUsd += costUsd;
		}
	}

	if (!input.explicitTargetTask) {
		// 对尚无用量行但存在覆盖告警（缺失/不可读/不支持/待回填）的任务也产出摘要，便于监控方区分真无用量与覆盖异常。
		for (const [taskKey, incarnation] of Object.entries(input.taskIncarnationCreatedAtByTaskKey)) {
			const signal = input.coverageSignalByTaskKey(taskKey);
			const hasCoverageIssue =
				signal.missingTranscriptSessionCount > 0 ||
				signal.unreadableTranscriptSessionCount > 0 ||
				signal.oversizedLinesSkipped > 0 ||
				signal.unsupportedAgentIds.length > 0 ||
				signal.isBackfillPending;
			if (!hasCoverageIssue) continue;
			const separatorIndex = taskKey.indexOf("\0");
			if (separatorIndex <= 0) continue;
			const workspaceId = taskKey.slice(0, separatorIndex);
			const taskId = taskKey.slice(separatorIndex + 1);
			ensureTaskAccumulator(workspaceId, taskId, incarnation);
		}
	}

	if (input.explicitTargetTask) {
		const targetKey = formatTokenUsageTaskKey(input.explicitTargetTask.workspaceId, input.explicitTargetTask.taskId);
		const hasAnyRowForTarget = [...tasksByCompositeKey.values()].some(
			(item) =>
				item.workspaceId === input.explicitTargetTask?.workspaceId &&
				item.taskId === input.explicitTargetTask?.taskId,
		);
		if (!hasAnyRowForTarget) {
			const fallbackIncarnation =
				input.explicitTargetTask.taskIncarnationCreatedAtEpochMs ??
				input.taskIncarnationCreatedAtByTaskKey[targetKey] ??
				0;
			ensureTaskAccumulator(
				input.explicitTargetTask.workspaceId,
				input.explicitTargetTask.taskId,
				fallbackIncarnation,
			);
		}
	}

	const summaries: RuntimeTaskEstimatedCostSummary[] = [];
	for (const taskAccumulator of tasksByCompositeKey.values()) {
		const taskKey = formatTokenUsageTaskKey(taskAccumulator.workspaceId, taskAccumulator.taskId);
		const coverageSignal = input.coverageSignalByTaskKey(taskKey);
		const knownSessions = input.directManagedSessionsByTaskKey[taskKey] ?? [];
		let totalPricedCostUsd = 0;
		let totalPricedTokens = 0;
		let totalUnpricedTokens = 0;
		let totalTokens = 0;
		let totalRequestCount = 0;
		let recentPricedCostUsd = 0;
		let recentPricedTokens = 0;
		let recentUnpricedTokens = 0;
		let recentTokens = 0;
		let recentRequestCount = 0;
		let lastUsageObservedAtEpochMs: number | null = null;
		let coveredSessionCount = 0;
		const unpricedModelIds = new Set<string>();
		const sessionBreakdowns: RuntimeTaskEstimatedCostSessionBreakdown[] = [];

		for (const session of taskAccumulator.sessionsById.values()) {
			totalPricedCostUsd += session.totalPricedCostUsd;
			totalPricedTokens += session.totalPricedTokens;
			totalUnpricedTokens += session.totalUnpricedTokens;
			totalTokens += session.totalTokens;
			totalRequestCount += session.totalRequestCount;
			recentPricedCostUsd += session.recentPricedCostUsd;
			recentPricedTokens += session.recentPricedTokens;
			recentUnpricedTokens += session.recentUnpricedTokens;
			recentTokens += session.recentTokens;
			recentRequestCount += session.recentRequestCount;
			if (session.lastUsageObservedAtEpochMs !== null) {
				lastUsageObservedAtEpochMs = Math.max(lastUsageObservedAtEpochMs ?? 0, session.lastUsageObservedAtEpochMs);
			}
			for (const modelId of session.unpricedModelIds) unpricedModelIds.add(modelId);
			const isProblematicSession = coverageSignal.problematicSessionIds?.has(session.conversationSessionId) ?? false;
			const isVerifiedReadable =
				coverageSignal.verifiedReadableSessionIds?.has(session.conversationSessionId) ?? false;
			if (!isProblematicSession && (session.totalRequestCount > 0 || isVerifiedReadable)) {
				coveredSessionCount += 1;
			}
			if (input.includeSessionBreakdown) {
				const sessionCostBoundKind = resolveCostBoundKind(session.totalPricedTokens, session.totalUnpricedTokens);
				sessionBreakdowns.push({
					conversationSessionId: session.conversationSessionId,
					role: session.role,
					agentId: session.agentId,
					totalEstimatedCostUsd: session.totalPricedTokens > 0 ? session.totalPricedCostUsd : null,
					recentWindowEstimatedCostUsd: resolveNullableCostUsd(
						session.recentPricedTokens,
						session.recentPricedCostUsd,
						session.totalPricedTokens > 0,
						session.recentRequestCount,
					),
					totalTokens: session.totalTokens,
					recentWindowTokens: session.recentTokens,
					unpricedTokens: session.totalUnpricedTokens,
					recentWindowUnpricedTokens: session.recentUnpricedTokens,
					totalRequestCount: session.totalRequestCount,
					recentWindowRequestCount: session.recentRequestCount,
					lastUsageObservedAtEpochMs: session.lastUsageObservedAtEpochMs,
					costBoundKind: sessionCostBoundKind,
					unpricedModelIds: [...session.unpricedModelIds].sort(),
				});
			}
		}

		const costBoundKind = resolveCostBoundKind(totalPricedTokens, totalUnpricedTokens);
		const directManagedSessionCount = Math.max(knownSessions.length, taskAccumulator.sessionsById.size);
		if (input.includeSessionBreakdown) {
			sessionBreakdowns.sort(
				(left, right) =>
					SESSION_ROLE_SORT_ORDER[left.role] - SESSION_ROLE_SORT_ORDER[right.role] ||
					(right.totalEstimatedCostUsd ?? -1) - (left.totalEstimatedCostUsd ?? -1) ||
					right.totalTokens - left.totalTokens ||
					left.conversationSessionId.localeCompare(right.conversationSessionId),
			);
		}

		summaries.push({
			workspaceId: taskAccumulator.workspaceId,
			taskId: taskAccumulator.taskId,
			taskIncarnationCreatedAtEpochMs: taskAccumulator.taskIncarnationCreatedAtEpochMs,
			scope: "direct_managed_sessions",
			pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
			generatedAtEpochMs: input.nowEpochMs,
			recentWindowMinutes: input.recentWindowMinutes,
			totalEstimatedCostUsd: totalPricedTokens > 0 ? totalPricedCostUsd : null,
			recentWindowEstimatedCostUsd: resolveNullableCostUsd(
				recentPricedTokens,
				recentPricedCostUsd,
				totalPricedTokens > 0,
				recentRequestCount,
			),
			totalRequestCount,
			recentWindowRequestCount: recentRequestCount,
			lastUsageObservedAtEpochMs,
			costBoundKind,
			coverage: {
				directManagedSessionCount,
				coveredSessionCount,
				totalTokens,
				recentWindowTokens: recentTokens,
				unpricedTokens: totalUnpricedTokens,
				recentWindowUnpricedTokens: recentUnpricedTokens,
				unpricedModelIds: [...unpricedModelIds].sort(),
				unsupportedAgentIds: [...coverageSignal.unsupportedAgentIds].sort(),
				missingTranscriptSessionCount: coverageSignal.missingTranscriptSessionCount,
				unreadableTranscriptSessionCount: coverageSignal.unreadableTranscriptSessionCount,
				oversizedLinesSkipped: coverageSignal.oversizedLinesSkipped,
				isBackfillPending: coverageSignal.isBackfillPending,
			},
			...(input.includeSessionBreakdown ? { sessions: sessionBreakdowns } : {}),
		});
	}

	summaries.sort(
		(left, right) => left.workspaceId.localeCompare(right.workspaceId) || left.taskId.localeCompare(right.taskId),
	);
	return summaries;
}
