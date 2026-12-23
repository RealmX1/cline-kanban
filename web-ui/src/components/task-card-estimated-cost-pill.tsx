import { Coins } from "lucide-react";
import { type ReactElement, useEffect } from "react";

import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeTaskEstimatedCostSummary, RuntimeTaskEstimatedCostUsage } from "@/runtime/types";
import {
	formatTaskEstimatedCostWindowShortLabel,
	retainExtraTaskEstimatedCostWorkspace,
	useTaskEstimatedCostSummaryValue,
	useTaskEstimatedCostWindowPreference,
} from "@/stores/task-estimated-cost-store";

export function formatEstimatedCostUsdCompact(usd: number): string {
	if (usd <= 0) return "$0.00";
	if (usd < 0.01) return "<$0.01";
	if (usd >= 100) return `$${Math.round(usd)}`;
	return `$${usd.toFixed(2)}`;
}

function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(tokens);
}

/** 有未定价用量时，已定价部分只是下界，加「≥」；完全无法定价时显示「未定价」。 */
export function formatEstimatedCostValue(costUsd: number | null, unpricedTokens: number): string {
	if (costUsd === null) return unpricedTokens > 0 ? "未定价" : "—";
	if (unpricedTokens === 0) return formatEstimatedCostUsdCompact(costUsd);
	// 不足一美分时紧凑格式是「<$0.01」，不能再叠加「≥」。
	return `≥${costUsd < 0.01 ? "$0.00" : formatEstimatedCostUsdCompact(costUsd)}`;
}

/** 看板只采集这些 harness 的子代理转录；Codex、OMP 等的子代理没有记录，不能当成零费用。 */
export const SUBAGENT_COST_COLLECTED_HARNESS_LABEL = "Claude、Antigravity、Kimi";

/** 没有子代理记录时显示「—」而不是 $0.00：可能确实没派出，也可能没有采集。 */
export function formatSubagentEstimatedCostValue(
	subagent: RuntimeTaskEstimatedCostUsage,
	window: "total" | "recent",
): string {
	if (subagent.totalRequestCount === 0 && (window === "total" || subagent.recentWindowRequestCount === 0)) return "—";
	return window === "total"
		? formatEstimatedCostValue(subagent.totalEstimatedCostUsd, subagent.unpricedTokens)
		: formatEstimatedCostValue(subagent.recentWindowEstimatedCostUsd, subagent.recentWindowUnpricedTokens);
}

function addEstimatedCostUsd(
	directCostUsd: number | null,
	subagentCostUsd: number | null,
	unpricedTokens: number,
): number | null {
	const sum = (directCostUsd ?? 0) + (subagentCostUsd ?? 0);
	if (sum > 0) return sum;
	// 没有子代理记录时小计是 0；它不能把「未定价」或「无用量」的直接会话变成 $0.00。
	return directCostUsd === null || subagentCostUsd === null || unpricedTokens > 0 ? null : 0;
}

/** 直接管理会话与其自发子代理相加。旧版对端没有子代理小计，此时原样返回直接会话部分。 */
export function combineDirectAndSubagentEstimatedCostUsage(
	direct: RuntimeTaskEstimatedCostUsage,
	subagent: RuntimeTaskEstimatedCostUsage | undefined,
): RuntimeTaskEstimatedCostUsage {
	if (!subagent) return direct;
	const unpricedTokens = direct.unpricedTokens + subagent.unpricedTokens;
	const recentWindowUnpricedTokens = direct.recentWindowUnpricedTokens + subagent.recentWindowUnpricedTokens;
	const recentWindowRequestCount = direct.recentWindowRequestCount + subagent.recentWindowRequestCount;
	const totalEstimatedCostUsd = addEstimatedCostUsd(
		direct.totalEstimatedCostUsd,
		subagent.totalEstimatedCostUsd,
		unpricedTokens,
	);
	return {
		totalEstimatedCostUsd,
		// 合计已有定价用量、窗口内又没有请求时，近期费用明确为 0；与运行时对单一部分的规则一致。
		recentWindowEstimatedCostUsd:
			addEstimatedCostUsd(
				direct.recentWindowEstimatedCostUsd,
				subagent.recentWindowEstimatedCostUsd,
				recentWindowUnpricedTokens,
			) ?? (totalEstimatedCostUsd !== null && recentWindowRequestCount === 0 ? 0 : null),
		totalTokens: direct.totalTokens + subagent.totalTokens,
		recentWindowTokens: direct.recentWindowTokens + subagent.recentWindowTokens,
		unpricedTokens,
		recentWindowUnpricedTokens,
		totalRequestCount: direct.totalRequestCount + subagent.totalRequestCount,
		recentWindowRequestCount,
		lastUsageObservedAtEpochMs:
			Math.max(direct.lastUsageObservedAtEpochMs ?? 0, subagent.lastUsageObservedAtEpochMs ?? 0) || null,
		unpricedModelIds: [...new Set([...direct.unpricedModelIds, ...subagent.unpricedModelIds])].sort(),
	};
}

/** 任务合计：药丸、悬浮提示与详情面板共用，避免各处口径分叉。 */
export function resolveTaskEstimatedCostTotalUsage(
	summary: RuntimeTaskEstimatedCostSummary,
): RuntimeTaskEstimatedCostUsage {
	return combineDirectAndSubagentEstimatedCostUsage(
		{ ...summary, ...summary.coverage },
		summary.agentSpawnedSubagentUsage,
	);
}

export function hasRecentEstimatedCostActivity(usage: RuntimeTaskEstimatedCostUsage): boolean {
	return (usage.recentWindowEstimatedCostUsd ?? 0) > 0 || usage.recentWindowUnpricedTokens > 0;
}

export function buildTaskEstimatedCostPillTooltipContent(
	summary: RuntimeTaskEstimatedCostSummary,
	showRecentWindow: boolean,
): string {
	const usage = resolveTaskEstimatedCostTotalUsage(summary);
	const subagentUsage = summary.agentSpawnedSubagentUsage;
	const lines = [
		`估算总成本 ${formatEstimatedCostValue(usage.totalEstimatedCostUsd, usage.unpricedTokens)}（${usage.totalRequestCount} 次请求 · ${formatCompactTokens(usage.totalTokens)} tok）`,
		subagentUsage
			? `直接管理会话 ${formatEstimatedCostValue(summary.totalEstimatedCostUsd, summary.coverage.unpricedTokens)} · 子代理 ${formatSubagentEstimatedCostValue(subagentUsage, "total")}`
			: "仅含直接管理会话：对端版本未提供子代理费用",
	];
	if (showRecentWindow) {
		const windowLabel = formatTaskEstimatedCostWindowShortLabel(summary.recentWindowMinutes);
		const recentText = formatEstimatedCostValue(usage.recentWindowEstimatedCostUsd, usage.recentWindowUnpricedTokens);
		lines.push(
			`近 ${windowLabel}：${recentText}（${usage.recentWindowRequestCount} 次请求 · ${formatCompactTokens(usage.recentWindowTokens)} tok）`,
		);
	}
	if (usage.lastUsageObservedAtEpochMs !== null) {
		lines.push(`最近计费请求：${new Date(usage.lastUsageObservedAtEpochMs).toLocaleTimeString()}`);
	}
	lines.push(
		`覆盖 ${summary.coverage.coveredSessionCount}/${summary.coverage.directManagedSessionCount} 个直接管理会话${subagentUsage ? `；子代理仅统计 ${SUBAGENT_COST_COLLECTED_HARNESS_LABEL}` : ""}`,
	);
	if (usage.unpricedModelIds.length > 0) {
		lines.push(`未定价模型（费用为下界）：${usage.unpricedModelIds.join("、")}`);
	}
	if (summary.coverage.unsupportedAgentIds.length > 0) {
		lines.push(`暂不支持逐请求计费：${summary.coverage.unsupportedAgentIds.join("、")}`);
	}
	if (summary.coverage.missingTranscriptSessionCount > 0) {
		lines.push(`${summary.coverage.missingTranscriptSessionCount} 个会话的转录文件缺失，费用未计入`);
	}
	if (summary.coverage.unreadableTranscriptSessionCount > 0) {
		lines.push(`${summary.coverage.unreadableTranscriptSessionCount} 个会话的转录暂时不可读`);
	}
	if (summary.coverage.oversizedLinesSkipped > 0) {
		lines.push(`跳过了 ${summary.coverage.oversizedLinesSkipped} 行超长转录记录，费用可能略偏少`);
	}
	if (summary.coverage.isBackfillPending) {
		lines.push("历史转录仍在后台回填，数值可能继续增长");
	}
	lines.push(`公开 API 等效估算（价目快照 ${summary.pricingSnapshotAsOfDate}，非实际账单）`);
	return lines.join("\n");
}

/**
 * 卡片的估算成本药丸（直接管理会话与其自发子代理的合计）：按 (workspaceId, taskCardId) 订阅叶子 store，支持本机当前项目与跨项目/跨实例卡片同步展示。
 */
export function TaskCardEstimatedCostPill({
	workspaceId,
	taskCardId,
	taskCreatedAtEpochMs,
	isTrashCard,
	revealHoverActionTooltip,
	showLeadingSeparator = true,
}: {
	workspaceId: string | null | undefined;
	taskCardId: string;
	taskCreatedAtEpochMs?: number | null;
	isTrashCard: boolean;
	showLeadingSeparator?: boolean;
	revealHoverActionTooltip: (label: string | null) => string | undefined;
}): ReactElement | null {
	const summary = useTaskEstimatedCostSummaryValue(workspaceId, taskCardId, taskCreatedAtEpochMs);
	const windowPreference = useTaskEstimatedCostWindowPreference();
	useEffect(() => retainExtraTaskEstimatedCostWorkspace(workspaceId), [workspaceId]);
	if (!summary) return null;
	const usage = resolveTaskEstimatedCostTotalUsage(summary);
	const hasAnyVisibleUsage = usage.totalEstimatedCostUsd !== null || usage.unpricedTokens > 0;
	if (!hasAnyVisibleUsage) return null;

	const showRecentWindow = windowPreference !== "off";
	const hasRecentActivity = showRecentWindow && hasRecentEstimatedCostActivity(usage);

	return (
		<>
			{showLeadingSeparator ? <span className="text-text-tertiary">·</span> : null}
			<Tooltip
				content={revealHoverActionTooltip(buildTaskEstimatedCostPillTooltipContent(summary, showRecentWindow))}
				contentClassName="whitespace-pre-line"
			>
				<span
					data-task-estimated-cost-pill=""
					className={cn(
						"inline-flex shrink-0 items-center gap-0.5 text-[10px] leading-none tabular-nums",
						isTrashCard ? "text-text-tertiary" : "text-text-secondary",
					)}
				>
					<Coins size={8} className="shrink-0" />
					<span>{formatEstimatedCostValue(usage.totalEstimatedCostUsd, usage.unpricedTokens)}</span>
					{hasRecentActivity ? (
						<span className="text-text-tertiary">
							({formatTaskEstimatedCostWindowShortLabel(summary.recentWindowMinutes)}{" "}
							{formatEstimatedCostValue(usage.recentWindowEstimatedCostUsd, usage.recentWindowUnpricedTokens)})
						</span>
					) : null}
				</span>
			</Tooltip>
		</>
	);
}
