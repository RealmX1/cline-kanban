import * as Popover from "@radix-ui/react-popover";
import { Activity, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { TaskLongRunningProgressContent } from "@/components/detail-panels/task-long-running-progress-content";
import { cn } from "@/components/ui/cn";
import { useTaskCardPortalWheelScrollForwarding } from "@/hooks/use-task-card-portal-wheel-scroll-forwarding";
import { useTaskLongRunningProgressSnapshot } from "@/hooks/use-task-long-running-progress-snapshot";
import type { RuntimeTaskDeliveryObjectivePhase, RuntimeTaskLongRunningProgressDigest } from "@/runtime/types";

let activeTaskProgressPreview: { id: string; close: () => void } | null = null;

export const OPEN_TASK_PROGRESS_WORKBENCH_EVENT = "kanban:open-task-progress-workbench";

const PENDING_OPEN_WORKBENCH_INTENT_TTL_MS = 10_000;
let pendingOpenTaskProgressWorkbenchIntent: {
	workspaceId: string | null;
	taskId: string;
	requestedAtMs: number;
} | null = null;

export function recordPendingOpenTaskProgressWorkbenchIntent(input: { workspaceId: string | null; taskId: string }) {
	pendingOpenTaskProgressWorkbenchIntent = {
		workspaceId: input.workspaceId,
		taskId: input.taskId,
		requestedAtMs: Date.now(),
	};
}

export function consumePendingOpenTaskProgressWorkbenchIntent(input: {
	workspaceId: string | null;
	taskId: string;
}): boolean {
	const pending = pendingOpenTaskProgressWorkbenchIntent;
	if (!pending) return false;
	if (Date.now() - pending.requestedAtMs > PENDING_OPEN_WORKBENCH_INTENT_TTL_MS) {
		pendingOpenTaskProgressWorkbenchIntent = null;
		return false;
	}
	if (pending.taskId !== input.taskId) return false;
	if (pending.workspaceId && input.workspaceId && pending.workspaceId !== input.workspaceId) return false;
	pendingOpenTaskProgressWorkbenchIntent = null;
	return true;
}

function summarizeButtonIndicator(
	digest: RuntimeTaskLongRunningProgressDigest | null | undefined,
	phases: readonly RuntimeTaskDeliveryObjectivePhase[] | undefined,
): { label: string; dotClass: string | null } {
	if (digest) {
		const dotClass =
			digest.s === "blocked"
				? "bg-status-red"
				: digest.s === "warning"
					? "bg-status-orange"
					: digest.s === "waiting" || digest.bg > 0
						? "bg-status-purple"
						: null;
		if (digest.t > 0) {
			return { label: `进度 ${digest.a}/${digest.t}`, dotClass };
		}
		if (digest.bg > 0) {
			return { label: `进度 ·${digest.bg}`, dotClass };
		}
		return { label: "进度", dotClass };
	}
	const activeObjectives = (phases ?? [])
		.filter((phase) => phase.status === "active")
		.flatMap((phase) => phase.objectives);
	if (activeObjectives.length > 0) {
		const achieved = activeObjectives.filter((item) => item.status === "achieved").length;
		const hasBlocked = activeObjectives.some((item) => item.status === "blocked");
		return {
			label: `进度 ${achieved}/${activeObjectives.length}`,
			dotClass: hasBlocked ? "bg-status-red" : null,
		};
	}
	return { label: "进度", dotClass: null };
}

export function TaskLongRunningProgressPreviewButton({
	workspaceId,
	taskId,
	taskIncarnationCreatedAtEpochMs,
	taskCardUpdatedAt,
	deliveryObjectivePhases,
	progressDigest,
	canMutateObjectives = false,
	refreshSignal,
}: {
	workspaceId: string | null;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
	taskCardUpdatedAt?: number | null;
	deliveryObjectivePhases?: readonly RuntimeTaskDeliveryObjectivePhase[];
	progressDigest?: RuntimeTaskLongRunningProgressDigest | null;
	canMutateObjectives?: boolean;
	refreshSignal?: number | string | null;
}) {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const instanceId = useId();
	const dialogId = useId();
	const triggerRef = useRef<HTMLButtonElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const forwardWheelRef = useTaskCardPortalWheelScrollForwarding<HTMLDivElement>(triggerRef, contentRef);
	const [isOpen, setIsOpen] = useState(false);
	const pinnedOpen = useRef(false);
	const requestedKeyboardFocus = useRef(false);
	const skipNextTriggerFocus = useRef(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const clearTimer = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	const close = useCallback(() => {
		clearTimer();
		pinnedOpen.current = false;
		setIsOpen(false);
		if (activeTaskProgressPreview?.id === instanceId) activeTaskProgressPreview = null;
	}, [clearTimer, instanceId]);

	const openPreview = useCallback(() => {
		clearTimer();
		if (activeTaskProgressPreview && activeTaskProgressPreview.id !== instanceId) {
			activeTaskProgressPreview.close();
		}
		activeTaskProgressPreview = { id: instanceId, close };
		setIsOpen(true);
	}, [clearTimer, close, instanceId]);

	const scheduleClose = useCallback(() => {
		if (pinnedOpen.current) return;
		clearTimer();
		timerRef.current = setTimeout(() => {
			if (!pinnedOpen.current) close();
		}, 220);
	}, [clearTimer, close]);

	useEffect(() => {
		return () => {
			clearTimer();
			if (activeTaskProgressPreview?.id === instanceId) activeTaskProgressPreview = null;
		};
	}, [clearTimer, instanceId]);

	const restoreTriggerFocus = useCallback(() => {
		skipNextTriggerFocus.current = true;
		triggerRef.current?.focus();
		queueMicrotask(() => {
			skipNextTriggerFocus.current = false;
		});
	}, []);

	const progressState = useTaskLongRunningProgressSnapshot({
		workspaceId,
		taskId,
		expectedTaskIncarnationCreatedAtEpochMs: taskIncarnationCreatedAtEpochMs,
		enabled: isOpen && Boolean(workspaceId),
		refreshSignal,
	});

	if (!workspaceId) return null;

	const indicator = summarizeButtonIndicator(progressDigest, deliveryObjectivePhases);

	const handleOpenInWorkbench = () => {
		close();
		// 先持久化待消费意图（跨首页/跨项目异步挂载详情页时不会丢失），再导航并同步广播给已挂载的当前详情页。
		recordPendingOpenTaskProgressWorkbenchIntent({ workspaceId, taskId });
		host?.onOpenTaskInProject(workspaceId, taskId, taskIncarnationCreatedAtEpochMs);
		window.dispatchEvent(
			new CustomEvent(OPEN_TASK_PROGRESS_WORKBENCH_EVENT, {
				detail: { workspaceId, taskId },
			}),
		);
	};

	return (
		<span
			className="inline-flex"
			onPointerDown={(event) => event.stopPropagation()}
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}
		>
			<button
				ref={triggerRef}
				type="button"
				aria-label="查看长程任务进度"
				aria-haspopup="dialog"
				aria-expanded={isOpen}
				aria-controls={isOpen ? dialogId : undefined}
				data-task-progress-preview-button=""
				className={cn(
					"inline-flex w-full cursor-pointer items-center justify-center gap-1 rounded px-1.5 py-1 text-[10px] font-medium transition-colors hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent max-md:min-h-11 max-md:w-auto max-md:px-2.5",
					isOpen ? "bg-surface-3 text-text-primary" : "text-text-secondary",
				)}
				onPointerEnter={() => {
					clearTimer();
					timerRef.current = setTimeout(() => openPreview(), 250);
				}}
				onPointerLeave={scheduleClose}
				onFocus={() => {
					if (skipNextTriggerFocus.current) return;
					clearTimer();
					openPreview();
				}}
				onBlur={scheduleClose}
				onMouseDown={(event) => event.stopPropagation()}
				onPointerDown={(event) => event.stopPropagation()}
				onClick={(event) => {
					event.stopPropagation();
					clearTimer();
					pinnedOpen.current = true;
					openPreview();
				}}
				onKeyDown={(event) => {
					event.stopPropagation();
					if (["Enter", " ", "ArrowDown"].includes(event.key)) {
						event.preventDefault();
						pinnedOpen.current = true;
						requestedKeyboardFocus.current = true;
						openPreview();
						contentRef.current?.focus();
					}
					if (event.key === "Escape") {
						close();
						restoreTriggerFocus();
					}
				}}
			>
				{indicator.dotClass ? (
					<span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", indicator.dotClass)} aria-hidden="true" />
				) : (
					<Activity size={11} aria-hidden="true" className="shrink-0" />
				)}
				<span className="truncate">{indicator.label}</span>
			</button>
			{isOpen ? (
				<Popover.Root
					open
					onOpenChange={(open) => {
						if (!open) close();
					}}
				>
					<Popover.Anchor virtualRef={triggerRef} />
					<Popover.Portal>
						<Popover.Content
							ref={forwardWheelRef}
							id={dialogId}
							tabIndex={-1}
							data-task-progress-preview-dialog=""
							aria-modal={false}
							aria-label="长程任务进度详情预览"
							aria-describedby={undefined}
							side="right"
							align="start"
							sideOffset={6}
							collisionPadding={8}
							className="z-[45] flex w-[min(42rem,calc(100vw-1rem))] max-h-[min(40rem,80dvh,var(--radix-popover-content-available-height))] flex-col overflow-hidden rounded-lg border border-border-bright bg-surface-2 font-sans text-text-primary shadow-xl focus:outline-none"
							onOpenAutoFocus={(event) => {
								if (!requestedKeyboardFocus.current) event.preventDefault();
								else contentRef.current?.focus();
								requestedKeyboardFocus.current = false;
							}}
							onCloseAutoFocus={(event) => event.preventDefault()}
							onEscapeKeyDown={(event) => {
								event.stopPropagation();
								event.preventDefault();
								close();
								restoreTriggerFocus();
							}}
							onInteractOutside={(event) => {
								if (event.target instanceof Node && triggerRef.current?.contains(event.target)) {
									event.preventDefault();
								}
							}}
							onPointerEnter={clearTimer}
							onPointerLeave={scheduleClose}
							onPointerDown={(event) => event.stopPropagation()}
							onClick={(event) => event.stopPropagation()}
							onKeyDown={(event) => event.stopPropagation()}
						>
							<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
								<span className="text-xs font-medium">任务进度与证据</span>
								<button
									type="button"
									aria-label="关闭进度预览"
									className="rounded p-1 text-text-tertiary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent max-md:min-h-11 max-md:min-w-11"
									onClick={() => {
										close();
										restoreTriggerFocus();
									}}
								>
									<X size={14} />
								</button>
							</div>
							<TaskLongRunningProgressContent
								snapshot={progressState.snapshot}
								loading={progressState.loading}
								refreshing={progressState.refreshing}
								errorKind={progressState.errorKind}
								errorMessage={progressState.errorMessage}
								staleAfterRefreshError={progressState.staleAfterRefreshError}
								surface="card_popover"
								canMutateObjectives={canMutateObjectives}
								mutatingObjectives={progressState.mutatingObjectives}
								taskCardUpdatedAt={progressState.latestTaskCardUpdatedAt ?? taskCardUpdatedAt}
								onRefresh={progressState.refreshNow}
								onMutateObjectives={progressState.mutateObjectives}
								onOpenInWorkbench={handleOpenInWorkbench}
								onKeepOpen={() => {
									pinnedOpen.current = true;
									clearTimer();
								}}
								onOpenRelatedTask={(targetWorkspaceId, targetTaskId, targetIncarnation) => {
									host?.onOpenTaskInProject(targetWorkspaceId, targetTaskId, targetIncarnation);
									close();
								}}
								onCreateRelatedTask={
									host?.onRequestCreateRelatedTask
										? () => {
												restoreTriggerFocus();
												close();
												host.onRequestCreateRelatedTask?.({
													workUnitType: "kanban_board_card",
													workspaceId,
													taskId,
													taskIncarnationCreatedAtEpochMs,
												});
											}
										: undefined
								}
							/>
						</Popover.Content>
					</Popover.Portal>
				</Popover.Root>
			) : null}
		</span>
	);
}
