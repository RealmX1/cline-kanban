import * as Popover from "@radix-ui/react-popover";
import { GitCommitHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/components/ui/cn";
import { useTaskCardPortalWheelScrollForwarding } from "@/hooks/use-task-card-portal-wheel-scroll-forwarding";
import { useTaskRetainedCommittedLineChangeHistory } from "@/hooks/use-task-retained-committed-line-change-history";
import type {
	RuntimeTaskCommitIntegrationTrackingStatus,
	RuntimeTaskRetainedCommittedLineChangeSummary,
} from "@/runtime/types";
import { formatLineChangeCountWithThousandsSuffix } from "@/utils/format-line-change-count-with-thousands-suffix";

function describeUnavailableTotal(
	reason: string | null | undefined,
	trackingStatus?: RuntimeTaskCommitIntegrationTrackingStatus,
): string {
	// 工作树已清理或探测异常时，摘要可能缺失或只给出通用原因。优先保留已有的具体行数统计错误。
	if ((!reason || reason === "task_commit_history_unavailable") && trackingStatus && trackingStatus !== "complete") {
		reason = trackingStatus;
	}
	switch (reason) {
		case "git_probe_unavailable":
			return "暂时无法读取任务的 Git 状态。";
		case "task_commit_ownership_history_incomplete":
			return "提交归属记录不完整，无法确认哪些提交属于此任务。";
		case "inplace_task_commit_ownership_unavailable":
			return "原地任务无法单独确认自有提交。";
		case "legacy_history_unavailable":
			return "缺少历史提交归属记录，无法确认任务累计。";
		case "task_commit_history_unavailable":
			return "暂时无法核实任务的最新提交记录。";
		case "commit_statistics_unavailable":
		case "commit_statistics_incomplete":
			return "暂时无法统计所有提交的增删行数。";
		default:
			return "当前累计暂无法确认。";
	}
}

export function shouldDisplayTaskRetainedCommittedLineChangeSummary(
	summary?: RuntimeTaskRetainedCommittedLineChangeSummary,
): boolean {
	return summary?.status !== "complete" || summary.additions !== 0 || summary.deletions !== 0;
}

export function TaskRetainedCommittedLineChangeIndicator({
	workspaceId,
	taskId,
	baseRef,
	summary,
	trackingStatus,
	showCommittedChangeBackground = false,
	allowLineWrapping = false,
}: {
	workspaceId: string | null;
	taskId: string;
	baseRef: string;
	summary?: RuntimeTaskRetainedCommittedLineChangeSummary;
	trackingStatus?: RuntimeTaskCommitIntegrationTrackingStatus;
	showCommittedChangeBackground?: boolean;
	allowLineWrapping?: boolean;
}): React.ReactElement {
	const [isOpen, setIsOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popoverContentRef = useRef<HTMLDivElement>(null);
	const forwardWheelRef = useTaskCardPortalWheelScrollForwarding(triggerRef, popoverContentRef);
	const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const isPinnedOpenRef = useRef(false);
	const historyVersion = summary?.historyVersion ?? "unavailable";
	const { history, hasError, retry } = useTaskRetainedCommittedLineChangeHistory({
		workspaceId,
		taskId,
		baseRef,
		historyVersion,
		isOpen,
	});
	const clearCloseTimer = () => {
		if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
		closeTimerRef.current = null;
	};
	useEffect(
		() => () => {
			if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
		},
		[],
	);
	const scheduleClose = () => {
		clearCloseTimer();
		if (!isPinnedOpenRef.current) closeTimerRef.current = setTimeout(() => setIsOpen(false), 200);
	};
	const committedAddedLineCount = summary?.additions;
	const committedDeletedLineCount = summary?.deletions;
	const isComplete =
		summary?.status === "complete" && committedAddedLineCount != null && committedDeletedLineCount != null;
	const hasHistoryTotals =
		history?.summary.status === "complete" &&
		history.summary.commitCount != null &&
		history.summary.additions != null &&
		history.summary.deletions != null;
	const visibleSummary = isComplete
		? `已提交 +${committedAddedLineCount} −${committedDeletedLineCount}`
		: "已提交累计暂无法确认";
	const additionsTextColorClassName = showCommittedChangeBackground
		? "text-[color-mix(in_oklab,var(--color-status-green)_30%,var(--color-text-primary))]"
		: "text-status-green";
	const deletionsTextColorClassName = showCommittedChangeBackground
		? "text-[color-mix(in_oklab,var(--color-status-red)_30%,var(--color-text-primary))]"
		: "text-status-red";
	return (
		<span
			className={cn(
				"inline-flex align-baseline font-mono",
				allowLineWrapping ? "min-w-0 max-w-full" : "whitespace-nowrap",
			)}
			data-task-retained-committed-line-change-indicator=""
		>
			<button
				ref={triggerRef}
				type="button"
				className={cn(
					"inline-flex cursor-pointer items-baseline gap-1 rounded-sm text-inherit focus-visible:outline-2 focus-visible:outline-accent",
					allowLineWrapping && "min-w-0 max-w-full flex-wrap [&>span]:min-w-0 [&>span]:[overflow-wrap:anywhere]",
					showCommittedChangeBackground &&
						"bg-status-blue/30 px-0.5 text-text-primary ring-1 ring-inset ring-status-blue/70",
				)}
				aria-label={visibleSummary}
				aria-haspopup="dialog"
				aria-expanded={isOpen}
				onPointerEnter={() => {
					clearCloseTimer();
					setIsOpen(true);
				}}
				onPointerLeave={scheduleClose}
				onFocus={() => {
					clearCloseTimer();
					setIsOpen(true);
				}}
				onMouseDown={(event) => event.stopPropagation()}
				onPointerDown={(event) => event.stopPropagation()}
				onClick={(event) => {
					event.stopPropagation();
					clearCloseTimer();
					isPinnedOpenRef.current = true;
					setIsOpen(true);
				}}
				onKeyDown={(event) => {
					event.stopPropagation();
					if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						clearCloseTimer();
						isPinnedOpenRef.current = true;
						setIsOpen(true);
						popoverContentRef.current?.focus();
					}
					if (event.key === "Escape") {
						isPinnedOpenRef.current = false;
						setIsOpen(false);
					}
				}}
			>
				<GitCommitHorizontal size={10} className="shrink-0 self-center" aria-hidden="true" />
				{isComplete ? (
					<>
						<span className={additionsTextColorClassName}>
							+{formatLineChangeCountWithThousandsSuffix(committedAddedLineCount)}
						</span>{" "}
						<span className={deletionsTextColorClassName}>
							−{formatLineChangeCountWithThousandsSuffix(committedDeletedLineCount)}
						</span>
					</>
				) : (
					<span>?</span>
				)}
			</button>
			{/* 只有展开时挂 Radix 上下文与明细 DOM，数百张闲置卡片不挂常驻浮层。 */}
			{isOpen ? (
				<Popover.Root
					open
					onOpenChange={(open) => {
						setIsOpen(open);
						if (!open) isPinnedOpenRef.current = false;
					}}
				>
					<Popover.Anchor virtualRef={triggerRef} />
					<Popover.Portal>
						<Popover.Content
							ref={forwardWheelRef}
							side="bottom"
							align="start"
							sideOffset={5}
							aria-label="任务已提交增删行明细"
							className="z-50 max-h-[min(24rem,70dvh)] w-[min(26rem,calc(100vw-1rem))] overflow-y-auto rounded-md border border-border bg-surface-2 p-3 text-xs text-text-primary shadow-lg"
							onOpenAutoFocus={(event) => {
								if (!isPinnedOpenRef.current) event.preventDefault();
							}}
							onCloseAutoFocus={(event) => event.preventDefault()}
							onEscapeKeyDown={() => {
								if (popoverContentRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
							}}
							onPointerEnter={clearCloseTimer}
							onPointerLeave={scheduleClose}
							onClick={(event) => event.stopPropagation()}
							onPointerDown={(event) => event.stopPropagation()}
							onKeyDown={(event) => event.stopPropagation()}
						>
							<div className="mb-2 font-medium">任务已提交累计</div>
							{!isComplete ? (
								<p className="mb-2">
									{describeUnavailableTotal(summary?.unavailableReason, trackingStatus)}
									{hasHistoryTotals ? "以下为最后保存的记录，可能未包含最新提交。" : null}
								</p>
							) : null}
							{workspaceId === null ? (
								<p>暂无法确定任务所属项目</p>
							) : hasError ? (
								<p>
									明细加载失败{" "}
									<button type="button" className="text-accent underline" onClick={retry}>
										重试
									</button>
								</p>
							) : !history ? (
								<p role="status">正在读取提交明细…</p>
							) : (
								<>
									{!hasHistoryTotals ? (
										<p>暂无可显示的提交明细。</p>
									) : (
										<>
											{isComplete && history.summary.historyVersion !== historyVersion ? (
												<p className="mb-2">提交历史已更新，卡片总计正在刷新。</p>
											) : null}
											<div className="mb-2 font-mono">
												{history.summary.commitCount} 次提交 ·{" "}
												<span className="text-status-green">+{history.summary.additions}</span>{" "}
												<span className="text-status-red">−{history.summary.deletions}</span>
											</div>
											{history.commits.length === 0 ? (
												<p>{isComplete ? "尚无已提交改动。" : "这份记录中没有已提交改动。"}</p>
											) : (
												<ol className="space-y-2">
													{history.commits.map((commit) => (
														<li
															key={commit.commitSha}
															className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5"
														>
															<span className="min-w-0 break-words">
																{commit.subject || "无标题提交"}
															</span>
															<span className="whitespace-nowrap font-mono">
																<span className="text-status-green">+{commit.additions}</span>{" "}
																<span className="text-status-red">−{commit.deletions}</span>
															</span>
															<span className="col-span-2 text-text-secondary">
																<code>{commit.commitSha.slice(0, 8)}</code> ·{" "}
																{new Date(commit.committedAtMs).toLocaleString("zh-CN")}
															</span>
														</li>
													))}
												</ol>
											)}
										</>
									)}
									<p className="mt-2 text-text-secondary">
										逐提交加和，不含当前 dirty、base 同步 merge 和二进制文件行数。
									</p>
								</>
							)}
						</Popover.Content>
					</Popover.Portal>
				</Popover.Root>
			) : null}
		</span>
	);
}
