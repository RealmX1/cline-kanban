import type {
	RuntimeTaskEstimatedCostBoundKind,
	RuntimeTaskEstimatedCostSessionBreakdown,
	RuntimeTaskEstimatedCostSessionRole,
	RuntimeTaskEstimatedCostSummary,
	RuntimeTaskEstimatedCostUsage,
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

interface UsageAccumulator {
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

interface SessionAccumulator {
	conversationSessionId: string;
	role: RuntimeTaskEstimatedCostSessionRole;
	agentId: string;
	/** 已登记为直接管理会话，或有直接用量行；只有子代理行的会话不计入会话数与覆盖数。 */
	countsAsDirectManagedSession: boolean;
	directUsage: UsageAccumulator;
	agentSpawnedSubagentUsage: UsageAccumulator;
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

/** 多个版本的运行时共用同一用量库：遇到本版本不认识的归属时跳过，不误算进直接管理会话。 */
function hasKnownAttributionScope(row: DailyWorkProgressTokenUsageTaskSessionLifetimeRow): boolean {
	return row.attributionScope === "direct_managed_session" || row.attributionScope === "agent_spawned_subagent";
}

/** 会话拆解按含子代理的合计排序，与界面「总计」列一致。 */
function readSessionCombinedCostUsd(session: RuntimeTaskEstimatedCostSessionBreakdown): number {
	return (session.totalEstimatedCostUsd ?? 0) + (session.agentSpawnedSubagentUsage?.totalEstimatedCostUsd ?? 0);
}

function readSessionCombinedTokens(session: RuntimeTaskEstimatedCostSessionBreakdown): number {
	return session.totalTokens + (session.agentSpawnedSubagentUsage?.totalTokens ?? 0);
}

function createEmptyUsageAccumulator(): UsageAccumulator {
	return {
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

function observeLastUsage(usage: UsageAccumulator, occurredAtEpochMs: number | null): void {
	if (occurredAtEpochMs === null || occurredAtEpochMs <= 0) return;
	usage.lastUsageObservedAtEpochMs = Math.max(usage.lastUsageObservedAtEpochMs ?? 0, occurredAtEpochMs);
}

function addLifetimeRow(usage: UsageAccumulator, row: DailyWorkProgressTokenUsageTaskSessionLifetimeRow): void {
	const tokens = readRowTokens(row);
	const costUsd = estimateDailyWorkProgressTokenUsageCostUsd(row);
	usage.totalTokens += tokens;
	usage.totalRequestCount += row.requestCount;
	observeLastUsage(usage, row.lastOccurredAtEpochMs);
	if (costUsd === null) {
		usage.totalUnpricedTokens += tokens;
		if (tokens > 0) usage.unpricedModelIds.add(readUnpricedModelLabel(row));
	} else {
		usage.totalPricedTokens += tokens;
		usage.totalPricedCostUsd += costUsd;
	}
}

function addRecentMinuteRow(usage: UsageAccumulator, row: DailyWorkProgressTokenUsageTaskSessionMinuteRow): void {
	const tokens = readRowTokens(row);
	const costUsd = estimateDailyWorkProgressTokenUsageCostUsd(row);
	usage.recentTokens += tokens;
	usage.recentRequestCount += row.requestCount;
	observeLastUsage(usage, row.lastOccurredAtEpochMs);
	if (costUsd === null) {
		usage.recentUnpricedTokens += tokens;
		if (tokens > 0) usage.unpricedModelIds.add(readUnpricedModelLabel(row));
	} else {
		usage.recentPricedTokens += tokens;
		usage.recentPricedCostUsd += costUsd;
	}
}

function mergeUsage(target: UsageAccumulator, source: UsageAccumulator): void {
	target.totalPricedCostUsd += source.totalPricedCostUsd;
	target.totalPricedTokens += source.totalPricedTokens;
	target.totalUnpricedTokens += source.totalUnpricedTokens;
	target.totalTokens += source.totalTokens;
	target.totalRequestCount += source.totalRequestCount;
	target.recentPricedCostUsd += source.recentPricedCostUsd;
	target.recentPricedTokens += source.recentPricedTokens;
	target.recentUnpricedTokens += source.recentUnpricedTokens;
	target.recentTokens += source.recentTokens;
	target.recentRequestCount += source.recentRequestCount;
	observeLastUsage(target, source.lastUsageObservedAtEpochMs);
	for (const modelId of source.unpricedModelIds) target.unpricedModelIds.add(modelId);
}

function projectDirectUsage(usage: UsageAccumulator): RuntimeTaskEstimatedCostUsage {
	return {
		totalEstimatedCostUsd: usage.totalPricedTokens > 0 ? usage.totalPricedCostUsd : null,
		recentWindowEstimatedCostUsd: resolveNullableCostUsd(
			usage.recentPricedTokens,
			usage.recentPricedCostUsd,
			usage.totalPricedTokens > 0,
			usage.recentRequestCount,
		),
		totalTokens: usage.totalTokens,
		recentWindowTokens: usage.recentTokens,
		unpricedTokens: usage.totalUnpricedTokens,
		recentWindowUnpricedTokens: usage.recentUnpricedTokens,
		totalRequestCount: usage.totalRequestCount,
		recentWindowRequestCount: usage.recentRequestCount,
		lastUsageObservedAtEpochMs: usage.lastUsageObservedAtEpochMs,
		unpricedModelIds: [...usage.unpricedModelIds].sort(),
	};
}

/** 与直接用量的唯一差别：没有子代理记录时费用为 0。未采集的子代理同样没有记录，展示方须结合请求数判断。 */
function projectAgentSpawnedSubagentUsage(usage: UsageAccumulator): RuntimeTaskEstimatedCostUsage {
	const hasNoUsageOrPricedBaseline = usage.totalRequestCount === 0 || usage.totalPricedTokens > 0;
	return {
		...projectDirectUsage(usage),
		totalEstimatedCostUsd: resolveNullableCostUsd(
			usage.totalPricedTokens,
			usage.totalPricedCostUsd,
			hasNoUsageOrPricedBaseline,
			usage.totalRequestCount,
		),
		recentWindowEstimatedCostUsd: resolveNullableCostUsd(
			usage.recentPricedTokens,
			usage.recentPricedCostUsd,
			hasNoUsageOrPricedBaseline,
			usage.recentRequestCount,
		),
	};
}

function createEmptySessionAccumulator(
	conversationSessionId: string,
	role: RuntimeTaskEstimatedCostSessionRole,
	agentId: string,
	countsAsDirectManagedSession: boolean,
): SessionAccumulator {
	return {
		conversationSessionId,
		role,
		agentId,
		countsAsDirectManagedSession,
		directUsage: createEmptyUsageAccumulator(),
		agentSpawnedSubagentUsage: createEmptyUsageAccumulator(),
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
					createEmptySessionAccumulator(session.conversationSessionId, session.role, session.agentId, true),
				);
			}
			tasksByCompositeKey.set(compositeKey, accumulator);
		}
		return accumulator;
	}

	function resolveRowUsageAccumulator(
		taskAccumulator: TaskAccumulator,
		row: DailyWorkProgressTokenUsageTaskSessionLifetimeRow,
	): UsageAccumulator {
		const taskKey = formatTokenUsageTaskKey(taskAccumulator.workspaceId, taskAccumulator.taskId);
		const metadata = sessionMetadataByTaskKey.get(taskKey)?.get(row.conversationSessionId);
		let session = taskAccumulator.sessionsById.get(row.conversationSessionId);
		if (!session) {
			session = createEmptySessionAccumulator(
				row.conversationSessionId,
				metadata?.role ?? (row.conversationSessionId === taskAccumulator.taskId ? "main" : "unknown"),
				metadata?.agentId ?? inferAgentIdFromProvider(row.providerId),
				false,
			);
			taskAccumulator.sessionsById.set(row.conversationSessionId, session);
		}
		if (row.attributionScope === "agent_spawned_subagent") return session.agentSpawnedSubagentUsage;
		session.countsAsDirectManagedSession = true;
		return session.directUsage;
	}

	for (const row of input.lifetimeRows) {
		if (!hasKnownAttributionScope(row)) continue;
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
		addLifetimeRow(resolveRowUsageAccumulator(taskAccumulator, row), row);
	}

	const windowStartEpochMs = input.nowEpochMs - input.recentWindowMinutes * 60_000;
	const earliestFullMinuteBucketStartEpochMs = Math.ceil(windowStartEpochMs / 60_000) * 60_000;
	const currentMinuteStartEpochMs = Math.floor(input.nowEpochMs / 60_000) * 60_000;
	for (const row of input.recentMinuteRows) {
		if (!hasKnownAttributionScope(row)) continue;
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
		addRecentMinuteRow(resolveRowUsageAccumulator(taskAccumulator, row), row);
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
		const directUsage = createEmptyUsageAccumulator();
		const agentSpawnedSubagentUsage = createEmptyUsageAccumulator();
		let observedDirectManagedSessionCount = 0;
		let coveredSessionCount = 0;
		const sessionBreakdowns: RuntimeTaskEstimatedCostSessionBreakdown[] = [];

		for (const session of taskAccumulator.sessionsById.values()) {
			mergeUsage(directUsage, session.directUsage);
			mergeUsage(agentSpawnedSubagentUsage, session.agentSpawnedSubagentUsage);
			if (session.countsAsDirectManagedSession) {
				observedDirectManagedSessionCount += 1;
				const isProblematicSession =
					coverageSignal.problematicSessionIds?.has(session.conversationSessionId) ?? false;
				const isVerifiedReadable =
					coverageSignal.verifiedReadableSessionIds?.has(session.conversationSessionId) ?? false;
				if (!isProblematicSession && (session.directUsage.totalRequestCount > 0 || isVerifiedReadable)) {
					coveredSessionCount += 1;
				}
			}
			if (input.includeSessionBreakdown) {
				sessionBreakdowns.push({
					conversationSessionId: session.conversationSessionId,
					role: session.role,
					agentId: session.agentId,
					...projectDirectUsage(session.directUsage),
					costBoundKind: resolveCostBoundKind(
						session.directUsage.totalPricedTokens,
						session.directUsage.totalUnpricedTokens,
					),
					agentSpawnedSubagentUsage: projectAgentSpawnedSubagentUsage(session.agentSpawnedSubagentUsage),
				});
			}
		}

		const directManagedSessionCount = Math.max(knownSessions.length, observedDirectManagedSessionCount);
		if (input.includeSessionBreakdown) {
			sessionBreakdowns.sort(
				(left, right) =>
					SESSION_ROLE_SORT_ORDER[left.role] - SESSION_ROLE_SORT_ORDER[right.role] ||
					readSessionCombinedCostUsd(right) - readSessionCombinedCostUsd(left) ||
					readSessionCombinedTokens(right) - readSessionCombinedTokens(left) ||
					left.conversationSessionId.localeCompare(right.conversationSessionId),
			);
		}

		const projectedDirectUsage = projectDirectUsage(directUsage);
		summaries.push({
			workspaceId: taskAccumulator.workspaceId,
			taskId: taskAccumulator.taskId,
			taskIncarnationCreatedAtEpochMs: taskAccumulator.taskIncarnationCreatedAtEpochMs,
			scope: "direct_managed_sessions",
			pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
			generatedAtEpochMs: input.nowEpochMs,
			recentWindowMinutes: input.recentWindowMinutes,
			totalEstimatedCostUsd: projectedDirectUsage.totalEstimatedCostUsd,
			recentWindowEstimatedCostUsd: projectedDirectUsage.recentWindowEstimatedCostUsd,
			totalRequestCount: projectedDirectUsage.totalRequestCount,
			recentWindowRequestCount: projectedDirectUsage.recentWindowRequestCount,
			lastUsageObservedAtEpochMs: projectedDirectUsage.lastUsageObservedAtEpochMs,
			costBoundKind: resolveCostBoundKind(directUsage.totalPricedTokens, directUsage.totalUnpricedTokens),
			coverage: {
				directManagedSessionCount,
				coveredSessionCount,
				totalTokens: projectedDirectUsage.totalTokens,
				recentWindowTokens: projectedDirectUsage.recentWindowTokens,
				unpricedTokens: projectedDirectUsage.unpricedTokens,
				recentWindowUnpricedTokens: projectedDirectUsage.recentWindowUnpricedTokens,
				unpricedModelIds: projectedDirectUsage.unpricedModelIds,
				unsupportedAgentIds: [...coverageSignal.unsupportedAgentIds].sort(),
				missingTranscriptSessionCount: coverageSignal.missingTranscriptSessionCount,
				unreadableTranscriptSessionCount: coverageSignal.unreadableTranscriptSessionCount,
				oversizedLinesSkipped: coverageSignal.oversizedLinesSkipped,
				isBackfillPending: coverageSignal.isBackfillPending,
			},
			agentSpawnedSubagentUsage: projectAgentSpawnedSubagentUsage(agentSpawnedSubagentUsage),
			...(input.includeSessionBreakdown ? { sessions: sessionBreakdowns } : {}),
		});
	}

	summaries.sort(
		(left, right) => left.workspaceId.localeCompare(right.workspaceId) || left.taskId.localeCompare(right.taskId),
	);
	return summaries;
}
