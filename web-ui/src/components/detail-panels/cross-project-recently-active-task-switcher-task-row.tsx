import {
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
	type CrossProjectTaskSwitcherPromptCacheWarmthEstimate,
	isCrossProjectTaskSwitcherEntryInterruptedMidWork,
	isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance,
	isCrossProjectTaskSwitcherEntryRunning,
	resolveRunningTaskEntryQuietState,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import {
	describeAutomaticAgentFailureContinuation,
	isAutomaticAgentFailureContinuationWaiting,
} from "@runtime-session-activity";
import { resolveTaskPinboardPinRevisitState } from "@runtime-task-pinboard-pinning";
import type { ViewingSystemSectionId } from "@runtime-viewing-system-task-section-grouping";
import {
	AlertOctagon,
	BellRing,
	Cpu,
	Hourglass,
	ListOrdered,
	Moon,
	Pencil,
	Pin,
	PinOff,
	Target,
	Users,
	Wrench,
} from "lucide-react";
import { type ReactElement, type ReactNode, type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import {
	BacklogTaskCardBatchStartSelectionCheckbox,
	isBacklogTaskCardBatchStartSelectionModifierClick,
	useBacklogTaskCardBatchStartSelectionStateOfCard,
	useToggleBacklogTaskCardBatchStartSelection,
} from "@/components/backlog-task-card-batch-start-selection";
import { CrossProjectTaskSwitcherFullTaskCardInListExpansionToggleButton } from "@/components/detail-panels/cross-project-recently-active-task-switcher-full-task-card-in-list-expansion-toggle-button";
import { CROSS_PROJECT_TASK_SWITCHER_FULL_TASK_CARD_FRAME_GEOMETRY_CLASS_NAME } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-expanded-task-card";
import { CrossProjectTaskSwitcherAgentStartupProgressStatusNotice } from "@/components/detail-panels/cross-project-task-switcher-agent-startup-progress-status-notice";
import { CrossProjectTaskSwitcherRowAgentAndTitle } from "@/components/detail-panels/cross-project-task-switcher-row-agent-and-title";
import { CrossProjectTaskSwitcherRowSummaryMetadata } from "@/components/detail-panels/cross-project-task-switcher-row-summary-metadata";
import {
	TASK_CARD_SURFACE_TONE_CLASS_NAMES_ON_ANOTHER_KANBAN_INSTANCE,
	useIsTaskOwnedByAnotherKanbanInstance,
} from "@/components/kanban-instance-device-label";
import { crossProjectTaskSwitcherSectionRowAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import {
	focusTaskCardKeyboardEntryIncludingPortalledActionToolbars,
	getTaskCardDomRootsIncludingPortalledActionToolbars,
	TaskCardActionToolbar,
} from "@/components/task-card-action-toolbar";
import { TaskCardCornerStatusIndicators } from "@/components/task-card-corner-status-indicators";
import { TaskMessageDraftBadge } from "@/components/task-message-draft/task-message-draft-badge";
import { TaskPromptSubmissionAcceptanceNotice } from "@/components/task-prompt-submission-acceptance-notice";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { VIEWING_SYSTEM_SECTION_PRESENTATION } from "@/data/viewing-system-section-presentation";
import { useCrossProjectTaskSwitcherHoverFloatingCardViewportPosition } from "@/hooks/use-cross-project-task-switcher-hover-floating-card-viewport-position";
import type { CrossProjectTaskSwitcherRowHoverExpansionTriggerProps } from "@/hooks/use-cross-project-task-switcher-row-hover-expansion-in-place";
import { useCallbackRefHandingOffInListExpansionToggleKeyboardFocusWhenElementIsRemoved } from "@/hooks/use-cross-project-task-switcher-row-in-list-expansion-toggle-keyboard-focus-handoff";
import { useLocalPersistentKanbanInstanceId } from "@/hooks/use-local-persistent-kanban-instance-id";
import { useSharedFineClockTimestampMs } from "@/hooks/use-shared-fine-clock";
import type { RuntimeCrossProjectTaskSwitcherEntry, RuntimeTaskPeerInstanceOwnershipTransfer } from "@/runtime/types";
import { formatCompactElapsedSince } from "@/utils/format-compact-elapsed";
import { describePeerInstanceReleaseDestination } from "@/utils/peer-task-claim-card-presentation";

function describeInterruptedMidWorkNotice(entry: RuntimeCrossProjectTaskSwitcherEntry): {
	shortLabel: string;
	label: string;
	explanation: string;
} {
	if (entry.userTurnKind === "error" && entry.agentTurnFailureType === "rate_limit")
		return {
			shortLabel: "触限",
			label: "已达到使用上限",
			explanation: "这一轮因用量限额停下，尚未交付审查；限制解除后可继续",
		};
	if (entry.userTurnKind === "error" || entry.liveness === "failed")
		return {
			shortLabel: "出错",
			label: entry.agentTurnFailureType ? `执行出错中断（${entry.agentTurnFailureType}）` : "执行出错中断",
			explanation: "任务在代理工作到一半时出错中断，尚未交付审查；打开任务可恢复继续执行",
		};
	return {
		shortLabel: "中断",
		label: "工作中途被打断",
		explanation: "任务在代理工作到一半时被打断，尚未交付审查；打开任务可恢复继续执行",
	};
}

function describeActiveLegalBackgroundWorkNotice(
	entry: CrossProjectTaskSwitcherEntryInProject["entry"],
): { icon: ReactElement; label: string; description: string } | null {
	const bg = entry.activeBackgroundWork;
	if (bg) {
		if (bg.runningSubagentCount > 0)
			return {
				icon: <Users size={10} className="shrink-0" aria-hidden="true" />,
				label: `×${bg.runningSubagentCount}`,
				description: `子代理运行中 (${bg.runningSubagentCount})`,
			};
		if (bg.runningTaskCount > 0)
			return {
				icon: <Cpu size={10} className="shrink-0" aria-hidden="true" />,
				label: `×${bg.runningTaskCount}`,
				description: `后台任务运行中 (${bg.runningTaskCount})`,
			};
		if (bg.hasLiveShellToolProcess || bg.inFlightToolCallCount > 0)
			return {
				icon: <Wrench size={10} className="shrink-0" aria-hidden="true" />,
				label: "",
				description: "命令/工具执行中",
			};
		if (bg.pendingInputCount > 0)
			return {
				icon: <ListOrdered size={10} className="shrink-0" aria-hidden="true" />,
				label: `×${bg.pendingInputCount}`,
				description: `排队消息待执行 (${bg.pendingInputCount})`,
			};
	}
	if (entry.isParkedAwaitingDispatchedBackgroundWork)
		return {
			icon: <Hourglass size={10} className="shrink-0" aria-hidden="true" />,
			label: "",
			description: "等待后台任务",
		};
	return null;
}

// 已迁出的墓碑卡在「已迁出」分区里：精简行上写明去向及已同步的终态，免得和本机还在做的卡混在一起。
function CrossProjectTaskSwitcherMovedOutToPeerInstanceNotice({
	transfer,
}: {
	transfer: Extract<RuntimeTaskPeerInstanceOwnershipTransfer, { role: "releasing_to_peer_instance" }>;
}): ReactElement {
	const localInstanceId = useLocalPersistentKanbanInstanceId();
	const terminalKind = transfer.claimedTaskTerminalState?.terminalKind;
	const terminalSuffix =
		terminalKind === "done" ? " · 已完成" : terminalKind === "permanently_deleted" ? " · 已删除" : "";
	const title =
		terminalKind === "done"
			? "只读的已迁出卡，迁移后的任务已在对方实例结案（Done）。"
			: terminalKind === "permanently_deleted"
				? "只读的已迁出卡，迁移后的任务已在对方实例永久删除。"
				: "只读的已迁出卡，迁移后的卡在对方实例上继续。";
	return (
		<span className="shrink-0 text-text-secondary" title={title}>
			已迁到{describePeerInstanceReleaseDestination(transfer, localInstanceId)}
			{terminalSuffix}
		</span>
	);
}

/**
 * 一行在列表里的形态。hover 展开是临时的（离开卡片延时收回，焦点与弹窗可保留，见
 * use-cross-project-task-switcher-row-hover-expansion-in-place）；固定展开由用户点右上角开关决定，按任务记。
 */
export type CrossProjectTaskSwitcherRowInPlaceExpansionState =
	| "compact_row"
	| "expanded_in_place_by_hover"
	| "kept_expanded_in_list";

/**
 * 跨项目切换面板的一行。默认态是精简行（只用 projects 广播里的条目）；指针停够 hover 意图（触屏长按）后，这一行在列表里
 * 保留精简行占位，完整卡片绝对定位覆盖相邻内容；点右上角「Keep expanded in list」后固定展开，收起开关在卡片自己的 hover 动作组里。
 * 完整卡片（`fullTaskCard`）由面板按「当前项目读浏览器 board / 其他项目读服务端」备好。
 *
 * 三种形态共用行根节点，精简行与完整卡片的首行同一套度量、
 * 同一个左上角起点，hover 动作组同一个坐标（叠在首行上方）（见 cross-project-task-switcher-row-agent-and-title.tsx）：
 * 空间充足时卡体左上角对齐原行；底部不足时只有悬浮卡片向上避让。
 *
 * 精简行的结构是「主按钮 + 叠在右上角的 hover 动作组」而不是一整个按钮：按钮里不能嵌按钮。
 */
export function CrossProjectRecentlyActiveTaskSwitcherTaskRow({
	entryInProject,
	sectionId,
	isFocused,
	isUnreadHandoff,
	nowMs,
	promptCacheWarmthEstimate,
	showsProjectName,
	currentProjectId,
	inPlaceExpansionState,
	fullTaskCard,
	focusedTaskScrollAnchorKey,
	isFocusedTaskStickyCopy = false,
	isOutsideSectionsFocusedTaskCopy = false,
	focusedTaskSourcePositionReturnAction,
	onKeepExpandedInListAsFullTaskCard,
	rowHoverExpansionTriggerProps,
	hoverExpansionScrollContainerRef,
	onOpen,
	onTogglePinnedToTaskPinboard,
	onEditTaskPinboardPinReason,
}: {
	entryInProject: CrossProjectTaskSwitcherEntryInProject;
	sectionId?: ViewingSystemSectionId;
	isFocused: boolean;
	isUnreadHandoff: boolean;
	nowMs: number;
	promptCacheWarmthEstimate?: CrossProjectTaskSwitcherPromptCacheWarmthEstimate;
	showsProjectName: boolean;
	// 决定行上 git 元数据读哪个来源（当前项目的推流 store / 其他项目的轮询 store）。
	currentProjectId: string | null;
	inPlaceExpansionState: CrossProjectTaskSwitcherRowInPlaceExpansionState;
	// 展开时显示；精简行在 hover 意图计时期间也给出，隐藏挂载，借此在展开前就读好其他项目的卡（展开时是同一个实例）。
	fullTaskCard?: ReactNode;
	focusedTaskScrollAnchorKey?: string;
	isFocusedTaskStickyCopy?: boolean;
	isOutsideSectionsFocusedTaskCopy?: boolean;
	focusedTaskSourcePositionReturnAction?: ReactNode;
	onKeepExpandedInListAsFullTaskCard?: () => void;
	rowHoverExpansionTriggerProps?: CrossProjectTaskSwitcherRowHoverExpansionTriggerProps;
	hoverExpansionScrollContainerRef?: RefObject<HTMLElement | null>;
	onOpen: () => void;
	onTogglePinnedToTaskPinboard: () => void;
	onEditTaskPinboardPinReason?: () => void;
}): ReactElement {
	const { entry, workspaceId, projectName } = entryInProject;
	// 其他设备的任务与卡面同口径：虚线外框、底色略暗（见设备标识模块）。
	const isOwnedByAnotherKanbanInstance = useIsTaskOwnedByAnotherKanbanInstance(workspaceId);
	const automaticRecoveryClockNowMs = useSharedFineClockTimestampMs(
		isAutomaticAgentFailureContinuationWaiting(entry.automaticAgentFailureContinuation),
	);
	const isPinned = entry.pinnedToTaskPinboardAt !== null;
	// 副本行（Pinned）：不挂验证锚点（锚点在主行）、显示置顶理由与编辑入口。
	const isCopyOfMainRow = sectionId ? VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId].rowsAreCopiesOfMainRows : false;
	const revisitState = isCopyOfMainRow
		? resolveTaskPinboardPinRevisitState(
				{
					pinnedToTaskPinboardAt: entry.pinnedToTaskPinboardAt ?? undefined,
					taskPinboardPinRevisitWithinMs: entry.taskPinboardPinRevisitWithinMs ?? undefined,
				},
				entry.lastOpenedByUserAt,
				nowMs,
			)
		: null;
	const revisitLastAttentionText = revisitState
		? formatCompactElapsedSince(revisitState.lastAttentionAt, nowMs, 1) === "now"
			? entry.lastOpenedByUserAt !== null && entry.lastOpenedByUserAt >= (entry.pinnedToTaskPinboardAt ?? 0)
				? "刚刚打开"
				: "刚刚置顶"
			: `${formatCompactElapsedSince(revisitState.lastAttentionAt, nowMs, 1)}未打开`
		: null;
	// 多选发起：可启动的 Backlog 行左侧有复选框，按住 Shift / ⌘ / Ctrl 点行也是勾选（不打开编辑器）。
	const entryKey = buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId);
	const batchStartSelectionStateOfRow = useBacklogTaskCardBatchStartSelectionStateOfCard(entryKey);
	const toggleBacklogTaskCardBatchStartSelection = useToggleBacklogTaskCardBatchStartSelection();
	const isBatchStartSelectable =
		!isFocusedTaskStickyCopy && !isOutsideSectionsFocusedTaskCopy && batchStartSelectionStateOfRow.isSelectable;
	const movedOutTransfer =
		isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry) &&
		entry.taskPeerInstanceOwnershipTransfer?.role === "releasing_to_peer_instance"
			? entry.taskPeerInstanceOwnershipTransfer
			: null;
	// 「已迁出」分区里的行都按只读墓碑显示：包括由接续卡推断、说不出去向而保持原样的来源卡。
	const isShownAsMovedOutToPeerInstance = movedOutTransfer !== null || sectionId === "peer_moved_out";
	const isEntryRunning = !isShownAsMovedOutToPeerInstance && isCrossProjectTaskSwitcherEntryRunning(entry, nowMs);
	const runningQuietState = isEntryRunning ? resolveRunningTaskEntryQuietState(entry, nowMs) : null;
	const isAgentRunningQuiet = runningQuietState?.isQuiet === true;
	const cornerIndicators = !isShownAsMovedOutToPeerInstance ? (
		<TaskCardCornerStatusIndicators
			workspaceId={workspaceId}
			taskId={entry.taskId}
			createdAt={entry.createdAt}
			isPinned={isPinned}
			pinReason={entry.taskPinboardPinReason}
			isAgentRunning={isEntryRunning}
			isAgentQuiet={isAgentRunningQuiet}
			hasUnreadHandoffNotification={isUnreadHandoff}
		/>
	) : null;
	const legalBackgroundWorkNotice =
		isEntryRunning && runningQuietState?.waitingOnLegalBackgroundWork
			? describeActiveLegalBackgroundWorkNotice(entry)
			: null;
	const isEntryInterruptedMidWork =
		!isShownAsMovedOutToPeerInstance && isCrossProjectTaskSwitcherEntryInterruptedMidWork(entry);
	const interruptedNotice = describeInterruptedMidWorkNotice(entry);
	const rowContainerAttributes = {
		"data-cross-project-task-switcher-section": isOutsideSectionsFocusedTaskCopy ? undefined : sectionId,
		"data-cross-project-task-switcher-workspace-id": workspaceId,
		"data-cross-project-task-switcher-task-id": isOutsideSectionsFocusedTaskCopy ? undefined : entry.taskId,
		"data-cross-project-focused-task-scroll-anchor":
			isFocusedTaskStickyCopy || isOutsideSectionsFocusedTaskCopy ? undefined : focusedTaskScrollAnchorKey,
		"data-cross-project-task-switcher-row-in-place-expansion-state": inPlaceExpansionState,
		// Pinned 行不挂锚点：Pinned 点击后要跳到的正是下方区里的这一行。
		"data-verification-anchor":
			isCopyOfMainRow || isFocusedTaskStickyCopy || isOutsideSectionsFocusedTaskCopy
				? undefined
				: crossProjectTaskSwitcherSectionRowAnchorKey(workspaceId, entry.taskId),
	};

	const showsFullTaskCard = inPlaceExpansionState !== "compact_row" && fullTaskCard !== undefined;
	const isHoverExpandedCardVisible = showsFullTaskCard && inPlaceExpansionState === "expanded_in_place_by_hover";
	// Sticky 自身已有视口限高，hover 直接展开内容，避免浮层越过 rail 的裁切边界。
	const isHoverFloatingCardVisible = isHoverExpandedCardVisible && !isFocusedTaskStickyCopy;
	const { rowElementRef, fullTaskCardContentElementRef, floatingCardViewportStyle, requiresInternalScrolling } =
		useCrossProjectTaskSwitcherHoverFloatingCardViewportPosition({
			isFloatingCardVisible: isHoverFloatingCardVisible,
			hostingScrollContainerRef: hoverExpansionScrollContainerRef,
			allowUpwardShift: !isOutsideSectionsFocusedTaskCopy,
		});
	const compactRowPlaceholderRef = useRef<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		if (!isHoverExpandedCardVisible) return;
		const activeElement = document.activeElement;
		if (
			activeElement instanceof HTMLElement &&
			compactRowPlaceholderRef.current != null &&
			getTaskCardDomRootsIncludingPortalledActionToolbars(compactRowPlaceholderRef.current).some((root) =>
				root.contains(activeElement),
			) &&
			activeElement.matches(":focus-visible")
		) {
			const targetSelector =
				isOutsideSectionsFocusedTaskCopy ||
				activeElement.hasAttribute("data-cross-project-task-switcher-full-task-card-in-list-expansion-state")
					? '[data-testid="cross-project-task-switcher-full-task-card-in-list-expansion-toggle-button"]'
					: "[data-task-card-title][tabindex], [data-cross-project-task-switcher-full-task-card-unavailable-fallback-open-task-keyboard-entry]";
			const fullCard = fullTaskCardContentElementRef.current;
			if (fullCard) focusTaskCardKeyboardEntryIncludingPortalledActionToolbars(fullCard, targetSelector);
		}
	}, [isHoverExpandedCardVisible, isOutsideSectionsFocusedTaskCopy, fullTaskCardContentElementRef]);
	// 键盘按展开开关切换形态时，旧形态（连同它的开关）整块卸载：把焦点交给新形态下同一坐标的开关，不落到 body。
	const compactRowElementRefHandingOffToggleKeyboardFocus =
		useCallbackRefHandingOffInListExpansionToggleKeyboardFocusWhenElementIsRemoved();
	const attachCompactRowPlaceholder = useCallback(
		(element: HTMLDivElement | null) => {
			compactRowPlaceholderRef.current = element;
			compactRowElementRefHandingOffToggleKeyboardFocus(element);
		},
		[compactRowElementRefHandingOffToggleKeyboardFocus],
	);
	const fullTaskCardFrameElementRefHandingOffToggleKeyboardFocus =
		useCallbackRefHandingOffInListExpansionToggleKeyboardFocusWhenElementIsRemoved();

	return (
		<div
			ref={rowElementRef}
			className={cn(
				"relative flex min-w-0 shrink-0 flex-col",
				inPlaceExpansionState === "kept_expanded_in_list" || (isFocusedTaskStickyCopy && showsFullTaskCard)
					? CROSS_PROJECT_TASK_SWITCHER_FULL_TASK_CARD_FRAME_GEOMETRY_CLASS_NAME
					: "rounded-md",
				isHoverFloatingCardVisible && "z-20",
				isFocused && !isHoverFloatingCardVisible && "bg-surface-3 ring-1 ring-border-focus",
				!isFocused && inPlaceExpansionState === "kept_expanded_in_list" && "ring-border/60",
			)}
			{...rowContainerAttributes}
			{...rowHoverExpansionTriggerProps}
		>
			{/* 普通形态角标跟随行，悬浮形态跟随浮层卡体。已迁出卡（只读墓碑）不显示运行与未读角标：执行已在另一台实例上。 */}
			{!isHoverFloatingCardVisible && cornerIndicators}
			{inPlaceExpansionState === "kept_expanded_in_list" ? null : (
				<div
					ref={attachCompactRowPlaceholder}
					data-cross-project-task-switcher-compact-row-placeholder=""
					data-task-card-owning-kanban-instance={isOwnedByAnotherKanbanInstance ? "peer" : undefined}
					aria-hidden={isHoverExpandedCardVisible || undefined}
					{...{ inert: isHoverExpandedCardVisible ? "" : undefined }}
					className={cn(
						"group group/card flex min-w-0 rounded-md hover:bg-surface-3 [@media(hover:none),(pointer:coarse)]:min-h-11",
						// cn 不做 tailwind-merge，.relative 在样式表中排在 .absolute 之后，必须互斥以免 sticky 占位留在文档流。
						isFocusedTaskStickyCopy && isHoverExpandedCardVisible
							? "absolute inset-x-0 top-0 max-h-full overflow-hidden"
							: "relative",
						isOwnedByAnotherKanbanInstance
							? TASK_CARD_SURFACE_TONE_CLASS_NAMES_ON_ANOTHER_KANBAN_INSTANCE.compactRow
							: "bg-surface-2/35 ring-1 ring-inset ring-border-bright/65",
						isHoverExpandedCardVisible && "invisible pointer-events-none",
					)}
				>
					<div
						className={cn(
							"relative flex min-w-0 flex-1 flex-col py-1.5 pr-2 text-left",
							isBatchStartSelectable ? "pl-6" : "pl-2",
						)}
						onClick={(event) => {
							if (!event.currentTarget.contains(event.target as Node)) return;
							if (isBatchStartSelectable && isBacklogTaskCardBatchStartSelectionModifierClick(event)) {
								event.preventDefault();
								toggleBacklogTaskCardBatchStartSelection(entryKey);
								return;
							}
							onOpen();
						}}
					>
						<button
							type="button"
							data-cross-project-task-switcher-compact-row-open-task=""
							aria-description={legalBackgroundWorkNotice?.description}
							aria-current={isFocused ? "true" : undefined}
							className={cn(
								"absolute inset-0 rounded-md focus-visible:outline-2 focus-visible:outline-accent",
								isOutsideSectionsFocusedTaskCopy ? "cursor-default" : "cursor-pointer",
							)}
							aria-label={`${
								isFocusedTaskStickyCopy
									? "返回当前任务所在位置"
									: isOutsideSectionsFocusedTaskCopy
										? "当前聚焦任务"
										: "打开任务"
							}：${entry.title}`}
						/>
						{isBatchStartSelectable ? (
							<BacklogTaskCardBatchStartSelectionCheckbox
								taskCardKey={entryKey}
								taskCardTitle={entry.title}
								className="absolute left-1.5 top-1/2 -translate-y-1/2 z-[1] mt-0!"
							/>
						) : null}
						<div className="pointer-events-none relative [@media(hover:none),(pointer:coarse)]:pr-11">
							<CrossProjectTaskSwitcherRowSummaryMetadata
								entryInProject={entryInProject}
								currentProjectId={currentProjectId}
								projectName={showsProjectName ? projectName : null}
								nowMs={nowMs}
								sectionId={sectionId}
								promptCacheWarmthEstimate={promptCacheWarmthEstimate}
							/>
							<CrossProjectTaskSwitcherRowAgentAndTitle
								entry={entry}
								trailingStatus={
									legalBackgroundWorkNotice && (
										<span
											role="img"
											className={cn(
												"pointer-events-auto inline-flex max-w-[40%] select-none items-center gap-0.5 self-center truncate text-[10px] leading-snug text-status-blue",
												isOutsideSectionsFocusedTaskCopy ? "cursor-default" : "cursor-pointer",
											)}
											data-task-card-legal-background-work-notice=""
											aria-label={legalBackgroundWorkNotice.description}
											title={`${legalBackgroundWorkNotice.description}，等待期间保持正常运行状态`}
										>
											{legalBackgroundWorkNotice.icon}
											{legalBackgroundWorkNotice.label ? (
												<span className="truncate">{legalBackgroundWorkNotice.label}</span>
											) : null}
										</span>
									)
								}
							/>
						</div>
						<div
							data-task-card-status-notices=""
							className="pointer-events-none relative flex flex-wrap gap-1 text-[10px] leading-snug text-text-secondary empty:hidden"
						>
							<TaskMessageDraftBadge
								workspaceId={workspaceId}
								taskId={entry.taskId}
								taskCreatedAtEpochMs={entry.createdAt}
							/>
							{movedOutTransfer ? (
								<CrossProjectTaskSwitcherMovedOutToPeerInstanceNotice transfer={movedOutTransfer} />
							) : null}
							<CrossProjectTaskSwitcherAgentStartupProgressStatusNotice
								entryInProject={entryInProject}
								isHiddenByHoverFloatingCard={isHoverFloatingCardVisible}
							/>
							{entry.automaticAgentFailureContinuation &&
							entry.automaticAgentFailureContinuation.phase !== "recovered" ? (
								<span className="max-w-full break-words text-status-orange">
									{describeAutomaticAgentFailureContinuation(
										entry.automaticAgentFailureContinuation,
										automaticRecoveryClockNowMs,
										1,
									)}
								</span>
							) : entry.turnOwner === "agent" && entry.liveness === "retrying" ? (
								<span className="shrink-0 text-status-orange" title="正在自动重连，当前任务回合尚未结束">
									等待自动恢复
								</span>
							) : null}

							{/* 条目事实：任务处于 Running（agent 持有回合）时才有意义，与它落在哪个分区无关。 */}
							{isEntryRunning && isAgentRunningQuiet && runningQuietState?.quietForMs !== null ? (
								<span
									role="img"
									className="pointer-events-auto inline-flex shrink-0 items-center gap-0.5 text-status-orange"
									data-task-card-running-quiet-notice=""
									aria-label={`静默 ${formatCompactElapsedSince(nowMs - runningQuietState.quietForMs, nowMs, 1)}`}
									title={`静默 ${formatCompactElapsedSince(nowMs - runningQuietState.quietForMs, nowMs, 1)}：超过 15 分钟无有效对话推进，且未观测到在途后台脚本、子代理或挂起任务，可能停滞或等待输入`}
								>
									<Moon size={10} className="shrink-0" aria-hidden="true" />
									<span>{formatCompactElapsedSince(nowMs - runningQuietState.quietForMs, nowMs, 1)}</span>
								</span>
							) : null}
							{isEntryInterruptedMidWork ? (
								<span
									role="img"
									className="pointer-events-auto inline-flex shrink-0 items-center gap-0.5 text-status-red"
									data-task-card-interrupted-notice=""
									aria-label={interruptedNotice.label}
									title={`${interruptedNotice.label}：${interruptedNotice.explanation}`}
								>
									<AlertOctagon size={10} className="shrink-0" aria-hidden="true" />
									<span>{interruptedNotice.shortLabel}</span>
								</span>
							) : null}
							{isCrossProjectTaskSwitcherEntryRunning(entry, nowMs) &&
								entry.codexNativeTurnVerificationPending && (
									<span className="inline-flex items-center gap-1 text-status-orange">
										<AgentBrandIcon agentId="codex" size={10} />
										<span>
											{entry.codexNativeTurnVerificationPending.reason === "native_execution_unavailable"
												? "待核验原生回合"
												: "待核验原生失败原因"}
											{" · "}
											预计{" "}
											{new Date(entry.codexNativeTurnVerificationPending.nextCheckAtMs).toLocaleTimeString()}{" "}
											重查
										</span>
									</span>
								)}
							{entry.ownedBackgroundWorkWaitingStatus && (
								<span className="text-status-purple">
									{
										{
											background_execution_running: "后台执行中",
											waiting_for_machine_evidence: "等待机器证据",
											waiting_for_result_continuation: "等待结果接续",
										}[entry.ownedBackgroundWorkWaitingStatus]
									}
								</span>
							)}
							{entry.longRunningProgressDigest &&
								(() => {
									const d = entry.longRunningProgressDigest;
									const isTargetDigest = !(d.s === "blocked" && d.h) && d.t > 0;
									const isBgDigest =
										!(d.s === "blocked" && d.h) &&
										d.t <= 0 &&
										d.bg > 0 &&
										!entry.ownedBackgroundWorkWaitingStatus;
									const text =
										d.s === "blocked" && d.h
											? d.h
											: isTargetDigest
												? `${d.a}/${d.t}${d.dv > 1 ? ` · ${d.dv}设备` : ""}`
												: isBgDigest
													? `×${d.bg}${d.dv > 1 ? ` · ${d.dv}设备` : ""}`
													: !entry.ownedBackgroundWorkWaitingStatus
														? (d.h ?? "")
														: "";
									if (!text) return null;
									return (
										<span
											data-task-row-progress-digest-pill=""
											className={cn(
												"pointer-events-auto inline-flex items-center gap-0.5 truncate",
												d.s === "blocked"
													? "text-status-red"
													: d.s === "warning"
														? "text-status-orange"
														: d.s === "waiting"
															? "text-status-purple"
															: "text-text-secondary",
											)}
											title={
												d.h ??
												(isTargetDigest
													? `目标 ${d.a}/${d.t}`
													: isBgDigest
														? `后台任务 ×${d.bg}`
														: undefined)
											}
										>
											{isTargetDigest ? <Target size={10} className="shrink-0" aria-hidden="true" /> : null}
											{isBgDigest ? <Cpu size={10} className="shrink-0" aria-hidden="true" /> : null}
											<span className="truncate">{text}</span>
										</span>
									);
								})()}
							<TaskPromptSubmissionAcceptanceNotice
								acceptance={entry.agentConversationPromptSubmissionAcceptance}
							/>
						</div>
						{revisitState ? (
							<span
								className={cn(
									"pointer-events-auto relative inline-flex items-center gap-0.5 truncate text-[11px] cursor-default",
									revisitState.isDue ? "text-status-orange" : "text-text-secondary",
								)}
								title={`${revisitState.isDue ? "需 revisit · " : ""}上次关注：${new Date(revisitState.lastAttentionAt).toLocaleString()}\nRevisit 到期：${new Date(revisitState.revisitDueAt).toLocaleString()}`}
							>
								{revisitState.isDue ? (
									<>
										<BellRing size={10} className="shrink-0" aria-hidden="true" />
										<span className="sr-only">需 revisit · </span>
									</>
								) : null}
								<span className="truncate">{revisitLastAttentionText}</span>
							</span>
						) : null}
						{isCopyOfMainRow && entry.taskPinboardPinReason ? (
							<span
								className="pointer-events-none relative truncate text-[11px] text-text-secondary"
								title={entry.taskPinboardPinReason}
							>
								{entry.taskPinboardPinReason}
							</span>
						) : null}
					</div>
					<TaskCardActionToolbar
						sourceCardAnchorElementRef={compactRowPlaceholderRef}
						isCompactTaskRow
						actionToolbarRightInsetPx={4}
						hidden={isHoverExpandedCardVisible}
					>
						{focusedTaskSourcePositionReturnAction}
						{isCopyOfMainRow && onEditTaskPinboardPinReason ? (
							<Button
								icon={<Pencil size={12} />}
								variant="ghost"
								size="xs"
								onClick={onEditTaskPinboardPinReason}
								aria-label="Edit pin reason"
								title="Edit pin reason"
							/>
						) : null}
						{/* 已迁出的卡不给置顶（Pinboard 也不收它们，同单项目看板）。 */}
						{isShownAsMovedOutToPeerInstance ? null : (
							<Button
								icon={isPinned && isCopyOfMainRow ? <PinOff size={12} /> : <Pin size={12} />}
								variant="ghost"
								size="xs"
								className={isPinned ? "text-accent" : undefined}
								onClick={onTogglePinnedToTaskPinboard}
								aria-label={isPinned ? "Unpin from Pinboard" : "Pin to Pinboard"}
								title={
									isPinned
										? entry.taskPinboardPinReason
											? `Unpin from Pinboard · ${entry.taskPinboardPinReason}`
											: "Unpin from Pinboard"
										: "Pin to Pinboard"
								}
							/>
						)}
						{onKeepExpandedInListAsFullTaskCard ? (
							<CrossProjectTaskSwitcherFullTaskCardInListExpansionToggleButton
								expansionState="collapsed_to_compact_row"
								onToggleInListExpansion={onKeepExpandedInListAsFullTaskCard}
							/>
						) : null}
					</TaskCardActionToolbar>
				</div>
			)}
			{/* 保持固定的 React 子节点位置：精简行 ↔ 展开之间完整卡片是同一个实例，不重挂载、不重读。 */}
			{fullTaskCard !== undefined ? (
				<div
					ref={fullTaskCardFrameElementRefHandingOffToggleKeyboardFocus}
					hidden={!showsFullTaskCard}
					data-cross-project-task-switcher-hover-floating-card={isHoverFloatingCardVisible ? "" : undefined}
					style={floatingCardViewportStyle}
					className={cn(
						"min-w-0",
						isHoverFloatingCardVisible && "absolute inset-x-0 z-20",
						isHoverFloatingCardVisible && requiresInternalScrolling && "overflow-y-auto overscroll-contain",
					)}
				>
					<div
						ref={fullTaskCardContentElementRef}
						className={cn(
							"relative min-w-0",
							isHoverFloatingCardVisible && CROSS_PROJECT_TASK_SWITCHER_FULL_TASK_CARD_FRAME_GEOMETRY_CLASS_NAME,
							isHoverFloatingCardVisible &&
								(isFocused ? "bg-surface-3 ring-border-focus" : "bg-surface-2 ring-border"),
						)}
					>
						{isHoverFloatingCardVisible && cornerIndicators}
						{fullTaskCard}
					</div>
				</div>
			) : null}
		</div>
	);
}
