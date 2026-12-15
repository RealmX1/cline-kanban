import { Coins } from "lucide-react";
import { type ReactElement, useEffect } from "react";

import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeTaskEstimatedCostSummary } from "@/runtime/types";
import {
	formatTaskEstimatedCostWindowShortLabel,
	requestExtraTaskEstimatedCostWorkspace,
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

export function buildTaskEstimatedCostPillTooltipContent(
	summary: RuntimeTaskEstimatedCostSummary,
	showRecentWindow: boolean,
): string {
	const prefix = summary.costBoundKind === "lower_bound_with_unpriced_usage" ? "≥" : "";
	const totalText =
		summary.totalEstimatedCostUsd !== null
			? `${prefix}${formatEstimatedCostUsdCompact(summary.totalEstimatedCostUsd)}`
			: "未定价";
	const lines = [
		`估算总成本 ${totalText}（${summary.totalRequestCount} 次请求 · ${formatCompactTokens(summary.coverage.totalTokens)} tok）`,
	];
	if (showRecentWindow) {
		const windowLabel = formatTaskEstimatedCostWindowShortLabel(summary.recentWindowMinutes);
		const recentText =
			summary.recentWindowEstimatedCostUsd !== null
				? formatEstimatedCostUsdCompact(summary.recentWindowEstimatedCostUsd)
				: summary.coverage.recentWindowUnpricedTokens > 0
					? "未定价"
					: "$0.00";
		lines.push(
			`近 ${windowLabel}：${recentText}（${summary.recentWindowRequestCount} 次请求 · ${formatCompactTokens(summary.coverage.recentWindowTokens)} tok）`,
		);
	}
	if (summary.lastUsageObservedAtEpochMs !== null) {
		lines.push(`最近计费请求：${new Date(summary.lastUsageObservedAtEpochMs).toLocaleTimeString()}`);
	}
	lines.push(
		`覆盖 ${summary.coverage.coveredSessionCount}/${summary.coverage.directManagedSessionCount} 个直接管理会话（不含 Agent 自发子代理）`,
	);
	if (summary.coverage.unpricedModelIds.length > 0) {
		lines.push(`未定价模型（费用为下界）：${summary.coverage.unpricedModelIds.join("、")}`);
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
 * 卡片的估算成本药丸：按 (workspaceId, taskCardId) 订阅叶子 store，支持本机当前项目与跨项目卡片同步展示。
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
	useEffect(() => {
		if (!summary && workspaceId && !workspaceId.includes("~")) {
			requestExtraTaskEstimatedCostWorkspace(workspaceId);
		}
	}, [summary, workspaceId]);
	if (!summary) return null;
	const hasAnyVisibleUsage = summary.totalEstimatedCostUsd !== null || summary.coverage.unpricedTokens > 0;
	if (!hasAnyVisibleUsage) return null;

	const showRecentWindow = windowPreference !== "off";
	const boundPrefix = summary.costBoundKind === "lower_bound_with_unpriced_usage" ? "≥" : "";
	const totalLabel =
		summary.totalEstimatedCostUsd !== null
			? `${boundPrefix}${formatEstimatedCostUsdCompact(summary.totalEstimatedCostUsd)}`
			: "未定价";
	const hasRecentActivity =
		showRecentWindow &&
		((summary.recentWindowEstimatedCostUsd !== null && summary.recentWindowEstimatedCostUsd > 0) ||
			summary.coverage.recentWindowUnpricedTokens > 0);
	const recentWindowLabel = formatTaskEstimatedCostWindowShortLabel(summary.recentWindowMinutes);
	const recentCostLabel =
		summary.recentWindowEstimatedCostUsd !== null && summary.recentWindowEstimatedCostUsd > 0
			? `${summary.coverage.recentWindowUnpricedTokens > 0 ? "≥" : ""}${formatEstimatedCostUsdCompact(summary.recentWindowEstimatedCostUsd)}`
			: "未定价";

	return (
		<>
			{showLeadingSeparator ? <span className="text-text-tertiary">·</span> : null}
			<Tooltip
				content={revealHoverActionTooltip(buildTaskEstimatedCostPillTooltipContent(summary, showRecentWindow))}
			>
				<span
					data-task-estimated-cost-pill=""
					className={cn(
						"inline-flex shrink-0 items-center gap-0.5 text-[10px] leading-none tabular-nums",
						isTrashCard ? "text-text-tertiary" : "text-text-secondary",
					)}
				>
					<Coins size={8} className="shrink-0" />
					<span>{totalLabel}</span>
					{hasRecentActivity ? (
						<span className="text-text-tertiary">
							({recentWindowLabel} {recentCostLabel})
						</span>
					) : null}
				</span>
			</Tooltip>
		</>
	);
}
