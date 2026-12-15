import * as Popover from "@radix-ui/react-popover";
import { Coins } from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";

import { formatEstimatedCostUsdCompact } from "@/components/task-card-estimated-cost-pill";
import { cn } from "@/components/ui/cn";
import { readTaskEstimatedCostDetail } from "@/runtime/daily-work-progress-statistics-query";
import type { RuntimeTaskEstimatedCostSessionRole, RuntimeTaskEstimatedCostSummary } from "@/runtime/types";
import {
	formatTaskEstimatedCostWindowShortLabel,
	resolveEffectiveTaskEstimatedCostWindowMinutes,
	retainExtraTaskEstimatedCostWorkspace,
	setTaskEstimatedCostWindowPreference,
	TASK_ESTIMATED_COST_WINDOW_OPTIONS,
	useTaskEstimatedCostSummaryValue,
	useTaskEstimatedCostWindowPreference,
} from "@/stores/task-estimated-cost-store";

const SESSION_ROLE_LABEL: Record<RuntimeTaskEstimatedCostSessionRole, string> = {
	main: "主会话",
	former_main: "前主会话",
	task_collaborator: "协作会话",
	by_the_way: "旁路会话",
	unknown: "会话",
};

function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(tokens);
}

function formatSessionCostValue(costUsd: number | null, unpricedTokens: number, isLowerBound: boolean): string {
	if (costUsd === null) return unpricedTokens > 0 ? "未定价" : "—";
	return `${isLowerBound ? "≥" : ""}${formatEstimatedCostUsdCompact(costUsd)}`;
}

/**
 * 看板顶部快捷窗口选择器：无需打开任务详情即可全局切换卡片的近期成本统计窗口。
 */
export function TaskEstimatedCostWindowSelectorPopover(): ReactElement {
	const windowPreference = useTaskEstimatedCostWindowPreference();
	const currentLabel = windowPreference === "off" ? "总计" : formatTaskEstimatedCostWindowShortLabel(windowPreference);
	return (
		<Popover.Root>
			<Popover.Trigger asChild>
				<button
					type="button"
					data-task-estimated-cost-window-selector-trigger=""
					aria-label={`卡片成本窗口：${currentLabel}`}
					title="切换 Task Card 近期估算成本窗口（默认 1 小时）"
					className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-sm px-1.5 text-xs text-text-secondary tabular-nums hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
				>
					<Coins size={13} className="shrink-0" />
					<span className="max-[769px]:hidden">{currentLabel}</span>
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					aria-label="卡片近期成本统计窗口"
					align="end"
					sideOffset={4}
					data-mobile-focus-view-idle-collapse-suspension=""
					className="z-50 w-56 rounded-md border border-border-bright bg-surface-1 p-2.5 text-xs text-text-primary shadow-lg"
				>
					<div className="space-y-2">
						<div className="font-medium text-text-primary">卡片近期成本窗口</div>
						<div role="group" aria-label="切换卡片近期成本窗口" className="grid grid-cols-3 gap-1">
							{TASK_ESTIMATED_COST_WINDOW_OPTIONS.map((option) => {
								const isSelected = windowPreference === option.value;
								return (
									<button
										key={String(option.value)}
										type="button"
										onClick={() => setTaskEstimatedCostWindowPreference(option.value)}
										aria-pressed={isSelected}
										className={cn(
											"rounded-sm px-2 py-1 text-[11px] transition-colors",
											isSelected
												? "bg-accent font-medium text-surface-0"
												: "bg-surface-2 text-text-secondary hover:text-text-primary",
										)}
									>
										{option.shortLabel}
									</button>
								);
							})}
						</div>
						<p className="text-[11px] text-text-tertiary">作用于全部项目卡片药丸与详情拆解。</p>
					</div>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}

export function TaskEstimatedCostDetailPanel({
	workspaceId,
	taskCardId,
	taskCreatedAtEpochMs,
}: {
	workspaceId: string | null;
	taskCardId: string;
	taskCreatedAtEpochMs: number;
}): ReactElement | null {
	const batchSummary = useTaskEstimatedCostSummaryValue(workspaceId, taskCardId, taskCreatedAtEpochMs);
	const windowPreference = useTaskEstimatedCostWindowPreference();
	const effectiveWindowMinutes = resolveEffectiveTaskEstimatedCostWindowMinutes(windowPreference);
	const [isOpen, setIsOpen] = useState(false);
	const [detailSummary, setDetailSummary] = useState<RuntimeTaskEstimatedCostSummary | null>(null);
	const [detailUnavailableReason, setDetailUnavailableReason] = useState<string | null>(null);
	const [isLoadingDetail, setIsLoadingDetail] = useState(false);

	useEffect(() => retainExtraTaskEstimatedCostWorkspace(workspaceId), [workspaceId]);

	useEffect(() => {
		// 关闭弹窗或切换窗口/任务时清空旧详情缓存，确保工具栏始终反映最新 batchSummary，不会出现新窗口标签配旧金额。
		if (!isOpen || !workspaceId) {
			setDetailSummary(null);
			setDetailUnavailableReason(null);
			setIsLoadingDetail(false);
			return;
		}
		let cancelled = false;
		setDetailSummary(null);
		setIsLoadingDetail(true);
		void readTaskEstimatedCostDetail({
			workspaceId,
			taskId: taskCardId,
			taskIncarnationCreatedAtEpochMs: taskCreatedAtEpochMs,
			recentWindowMinutes: effectiveWindowMinutes,
		})
			.then((response) => {
				if (cancelled) return;
				if (response.status === "ready") {
					setDetailSummary(response.summary);
					setDetailUnavailableReason(null);
				} else {
					setDetailSummary(null);
					setDetailUnavailableReason(response.unavailableReason ?? "估算成本暂不可用");
				}
			})
			.catch((error: unknown) => {
				if (cancelled) return;
				setDetailUnavailableReason(error instanceof Error ? error.message : "估算成本读取失败");
			})
			.finally(() => {
				if (!cancelled) setIsLoadingDetail(false);
			});
		return () => {
			cancelled = true;
		};
	}, [isOpen, workspaceId, taskCardId, taskCreatedAtEpochMs, effectiveWindowMinutes, batchSummary]);

	if (!workspaceId) return null;

	const isDetailFresh =
		isOpen &&
		detailSummary !== null &&
		detailSummary.workspaceId === workspaceId &&
		detailSummary.taskId === taskCardId &&
		detailSummary.recentWindowMinutes === effectiveWindowMinutes;
	// 工具栏按钮始终以实时批量快照为准（或在弹窗已打开且已拉到同窗口最新详情时取详情）。
	const triggerSummary = isDetailFresh ? detailSummary : batchSummary;
	const activeSummary = isDetailFresh ? detailSummary : batchSummary;
	const showRecentWindow = windowPreference !== "off";
	const isActiveSummaryWindowFresh = activeSummary?.recentWindowMinutes === effectiveWindowMinutes;
	const windowLabel = formatTaskEstimatedCostWindowShortLabel(effectiveWindowMinutes);
	const totalBoundPrefix = triggerSummary?.costBoundKind === "lower_bound_with_unpriced_usage" ? "≥" : "";
	const triggerTotalText =
		triggerSummary && triggerSummary.totalEstimatedCostUsd !== null
			? `${totalBoundPrefix}${formatEstimatedCostUsdCompact(triggerSummary.totalEstimatedCostUsd)}`
			: triggerSummary && triggerSummary.coverage.unpricedTokens > 0
				? "未定价"
				: "成本";
	const triggerHasRecent =
		showRecentWindow &&
		triggerSummary != null &&
		triggerSummary.recentWindowMinutes === effectiveWindowMinutes &&
		triggerSummary.recentWindowEstimatedCostUsd !== null &&
		triggerSummary.recentWindowEstimatedCostUsd > 0;

	return (
		<Popover.Root open={isOpen} onOpenChange={setIsOpen}>
			<Popover.Trigger asChild>
				<button
					type="button"
					data-task-estimated-cost-detail-trigger=""
					aria-label="任务估算成本"
					className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-sm px-2 text-xs text-text-secondary tabular-nums hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent max-[769px]:h-11 max-[769px]:px-2"
				>
					<Coins size={14} className="shrink-0" />
					<span className="max-[769px]:hidden">{triggerTotalText}</span>
					{triggerHasRecent ? (
						<span className="text-[11px] text-text-tertiary max-[769px]:hidden">
							{windowLabel} {formatEstimatedCostUsdCompact(triggerSummary.recentWindowEstimatedCostUsd ?? 0)}
						</span>
					) : null}
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					aria-label="任务估算成本详情"
					align="end"
					sideOffset={4}
					data-mobile-focus-view-idle-collapse-suspension=""
					data-task-estimated-cost-detail-popover=""
					className="z-50 max-h-[var(--radix-popover-content-available-height)] w-96 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-md border border-border-bright bg-surface-1 p-3 text-xs text-text-primary shadow-lg"
				>
					<div className="space-y-3">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span className="font-medium text-text-primary">Session 估算成本</span>
							<div
								role="group"
								aria-label="近期成本统计窗口"
								className="inline-flex flex-wrap items-center gap-1"
							>
								{TASK_ESTIMATED_COST_WINDOW_OPTIONS.map((option) => {
									const isSelected = windowPreference === option.value;
									return (
										<button
											key={String(option.value)}
											type="button"
											onClick={() => setTaskEstimatedCostWindowPreference(option.value)}
											aria-pressed={isSelected}
											className={cn(
												"rounded-sm px-1.5 py-0.5 text-[11px] transition-colors",
												isSelected
													? "bg-accent text-surface-0 font-medium"
													: "bg-surface-2 text-text-secondary hover:text-text-primary",
											)}
										>
											{option.shortLabel}
										</button>
									);
								})}
							</div>
						</div>

						{detailUnavailableReason ? (
							<p className="text-text-secondary">{detailUnavailableReason}</p>
						) : activeSummary ? (
							<>
								<div
									className={cn(
										"grid gap-2 rounded-md border border-border bg-surface-0/50 p-2 tabular-nums",
										showRecentWindow ? "grid-cols-2" : "grid-cols-1",
									)}
								>
									<div>
										<div className="text-[11px] text-text-tertiary">任务累计（直接管理会话）</div>
										<div className="mt-0.5 text-sm font-medium text-text-primary">
											{formatSessionCostValue(
												activeSummary.totalEstimatedCostUsd,
												activeSummary.coverage.unpricedTokens,
												activeSummary.costBoundKind === "lower_bound_with_unpriced_usage",
											)}
										</div>
										<div className="text-[11px] text-text-secondary">
											{activeSummary.totalRequestCount} 次请求 ·{" "}
											{formatCompactTokens(activeSummary.coverage.totalTokens)} tok
										</div>
									</div>
									{showRecentWindow ? (
										<div>
											<div className="text-[11px] text-text-tertiary">近 {windowLabel} 估算</div>
											{isActiveSummaryWindowFresh ? (
												<>
													<div className="mt-0.5 text-sm font-medium text-text-primary">
														{formatSessionCostValue(
															activeSummary.recentWindowEstimatedCostUsd,
															activeSummary.coverage.recentWindowUnpricedTokens,
															activeSummary.coverage.recentWindowUnpricedTokens > 0 &&
																activeSummary.recentWindowEstimatedCostUsd !== null &&
																activeSummary.recentWindowEstimatedCostUsd > 0,
														)}
													</div>
													<div className="text-[11px] text-text-secondary">
														{activeSummary.recentWindowRequestCount} 次请求 ·{" "}
														{formatCompactTokens(activeSummary.coverage.recentWindowTokens)} tok
													</div>
												</>
											) : (
												<div className="mt-1 text-[11px] text-text-tertiary">
													正在加载近 {windowLabel} 数据…
												</div>
											)}
										</div>
									) : null}
								</div>

								{activeSummary.sessions && activeSummary.sessions.length > 0 ? (
									<div className="space-y-1">
										<div className="text-[11px] text-text-tertiary">
											按直接管理会话拆解（{activeSummary.sessions.length} 个）
										</div>
										<table className="w-full text-[11px] tabular-nums">
											<thead>
												<tr className="border-b border-border text-left text-text-tertiary">
													<th className="py-1 pr-2 font-normal">会话</th>
													<th className="py-1 pr-2 font-normal">Harness</th>
													<th className={cn("py-1 font-normal text-right", showRecentWindow && "pr-2")}>
														总计
													</th>
													{showRecentWindow ? (
														<th className="py-1 text-right font-normal">近 {windowLabel}</th>
													) : null}
												</tr>
											</thead>
											<tbody>
												{activeSummary.sessions.map((session) => (
													<tr
														key={session.conversationSessionId}
														className="border-b border-border/50 last:border-b-0"
													>
														<td className="py-1 pr-2 text-text-primary">
															{SESSION_ROLE_LABEL[session.role]}
															<span className="ml-1 text-[10px] text-text-tertiary">
																({session.totalRequestCount})
															</span>
														</td>
														<td className="py-1 pr-2 text-text-secondary">{session.agentId}</td>
														<td
															className={cn(
																"py-1 text-right text-text-primary",
																showRecentWindow && "pr-2",
															)}
														>
															{formatSessionCostValue(
																session.totalEstimatedCostUsd,
																session.unpricedTokens,
																session.costBoundKind === "lower_bound_with_unpriced_usage",
															)}
														</td>
														{showRecentWindow ? (
															<td className="py-1 text-right text-text-secondary">
																{formatSessionCostValue(
																	session.recentWindowEstimatedCostUsd,
																	session.recentWindowUnpricedTokens,
																	session.recentWindowUnpricedTokens > 0 &&
																		session.recentWindowEstimatedCostUsd !== null &&
																		session.recentWindowEstimatedCostUsd > 0,
																)}
															</td>
														) : null}
													</tr>
												))}
											</tbody>
										</table>
									</div>
								) : isLoadingDetail ? (
									<p className="text-[11px] text-text-tertiary">正在加载会话明细…</p>
								) : null}

								<div className="space-y-1 border-t border-border pt-2 text-[11px] text-text-tertiary">
									{activeSummary.lastUsageObservedAtEpochMs !== null ? (
										<p>最近计费请求：{new Date(activeSummary.lastUsageObservedAtEpochMs).toLocaleString()}</p>
									) : null}
									<p>
										覆盖 {activeSummary.coverage.coveredSessionCount}/
										{activeSummary.coverage.directManagedSessionCount} 个直接管理会话（不含 Agent
										自发子代理）。
									</p>
									{activeSummary.coverage.unpricedModelIds.length > 0 ? (
										<p className="text-status-gold">
											未定价模型（显示费用为下界）：{activeSummary.coverage.unpricedModelIds.join("、")}
										</p>
									) : null}
									{activeSummary.coverage.unsupportedAgentIds.length > 0 ? (
										<p>暂不支持逐请求计费：{activeSummary.coverage.unsupportedAgentIds.join("、")}</p>
									) : null}
									{activeSummary.coverage.missingTranscriptSessionCount > 0 ? (
										<p className="text-status-orange">
											{activeSummary.coverage.missingTranscriptSessionCount}{" "}
											个会话的转录文件缺失，费用未计入。
										</p>
									) : null}
									{activeSummary.coverage.unreadableTranscriptSessionCount > 0 ? (
										<p className="text-status-orange">
											{activeSummary.coverage.unreadableTranscriptSessionCount} 个会话的转录暂时不可读。
										</p>
									) : null}
									{activeSummary.coverage.oversizedLinesSkipped > 0 ? (
										<p>
											跳过了 {activeSummary.coverage.oversizedLinesSkipped} 行超长转录记录，费用可能略偏少。
										</p>
									) : null}
									{activeSummary.coverage.isBackfillPending ? (
										<p>历史转录仍在后台回填，数值可能继续增长。</p>
									) : null}
									<p>公开 API 等效估算（价目快照 {activeSummary.pricingSnapshotAsOfDate}，非实际账单）。</p>
								</div>
							</>
						) : (
							<p className="text-text-secondary">
								{isLoadingDetail ? "正在读取估算成本…" : "该任务尚无可核验的直接管理会话模型计费记录。"}
							</p>
						)}
					</div>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
