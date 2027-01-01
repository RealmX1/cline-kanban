import {
	getRuntimeAgentCatalogEntry,
	isRuntimeAgentSessionSummaryRenderedAsConversationPanel,
} from "@runtime-agent-catalog";
import { collectTaskConversationSessionActivityObservations } from "@runtime-agent-conversation-activity-observation";
import {
	buildCrossProjectTaskSwitcherEntryKey,
	isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import {
	deriveSessionRecentEffectiveActivityDisplayLiveness,
	doesConversationSessionBelongToTask,
	isAutomaticAgentFailureContinuationWaiting,
	isNeverStartedPlaceholderTaskSessionSummary,
	isParkedAwaitingDispatchedBackgroundWork,
	isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation,
	isTaskCardMainSessionNeverSuccessfullyLaunched,
	resolveMainTaskConversationSessionId,
	resolveSessionFacets,
} from "@runtime-session-activity";
import { buildTaskWorktreeDisplayPath } from "@runtime-task-worktree-path";
import {
	AlertCircle,
	AlertTriangle,
	Archive,
	ArchiveRestore,
	Check,
	CheckCheck,
	CirclePause,
	ClipboardCheck,
	Copy,
	Eye,
	FileText,
	Hourglass,
	ListOrdered,
	Lock,
	MessagesSquare,
	Pencil,
	Pin,
	PinOff,
	Play,
	RotateCcw,
	StickyNote,
	Trash2,
	Undo2,
} from "lucide-react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentWorkProgress } from "@/components/agent-work-progress";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { AutomaticAgentFailureContinuationNotice } from "@/components/automatic-agent-failure-continuation-notice";
import {
	BacklogTaskCardBatchStartSelectionCheckbox,
	isBacklogTaskCardBatchStartSelectionModifierClick,
	useBacklogTaskCardBatchStartSelectionStateOfCard,
	useToggleBacklogTaskCardBatchStartSelection,
} from "@/components/backlog-task-card-batch-start-selection";
import { BacklogTaskCreationTime } from "@/components/backlog-task-creation-time";
import { BacklogTaskDescriptionLastUpdatedPill } from "@/components/backlog-task-description-last-updated-pill";
import { BacklogTaskStartReadinessReviewNotice } from "@/components/backlog-task-start-readiness-review";
import {
	resolveTaskCardInterruptionNotice,
	TaskInterruptionNotice,
	type TaskInterruptionNoticeSource,
} from "@/components/detail-panels/task-interruption-notice";
import {
	TASK_CARD_SURFACE_TONE_CLASS_NAMES_ON_ANOTHER_KANBAN_INSTANCE,
	useIsTaskOwnedByAnotherKanbanInstance,
	useIsTaskOwnedByReadOnlyOrDisconnectedPeerInstance,
} from "@/components/kanban-instance-device-label";
import { nativeChatSessionStatus } from "@/components/native-chat-session-status";
import { NativePlanReviewButton } from "@/components/native-plan-review-button";
import {
	ClaimTaskToThisInstanceToolbarButton,
	TaskCardPeerInstanceOwnershipTransferNotice,
} from "@/components/peer-task-claim/task-card-peer-instance-ownership-transfer-notice";
import { PostDeployVerificationEntryNavigationButton } from "@/components/post-deploy-verification/post-deploy-verification-entry-navigation-button";
import { PrimaryActionButtonWithAdditionalActionMenu } from "@/components/primary-action-button-with-additional-action-menu";
import { TaskActivityElapsedTimePills } from "@/components/task-activity-elapsed-time-pills";
import { TaskCardActionToolbar } from "@/components/task-card-action-toolbar";
import { useTaskCardBodyVisualDensity } from "@/components/task-card-body-visual-density-context";
import { TaskCardContextUsagePill } from "@/components/task-card-context-usage-pill";
import { TaskCardCornerStatusIndicatorsFromRuntimeState } from "@/components/task-card-corner-status-indicators-from-runtime-state";
import { TaskCardEstimatedCostPill } from "@/components/task-card-estimated-cost-pill";
import { TaskCardResourceUsagePill } from "@/components/task-card-resource-usage-pill";
import { TaskCardSideAttachments } from "@/components/task-card-side-attachments";
import { TaskCardStickers } from "@/components/task-card-stickers";
import { TaskCardSummaryMetadata } from "@/components/task-card-summary-metadata";
import { TaskClosureSummaryAndHistory } from "@/components/task-closure-summary-and-history";
import { useTaskCommentsDialog } from "@/components/task-comments-dialog-provider";
import { TaskExternalWorkflowRunReference } from "@/components/task-external-workflow-run-reference";
import { TaskLongRunningProgressPreviewButton } from "@/components/task-long-running-progress-preview-button";
import { TaskMessageDraftBadge } from "@/components/task-message-draft/task-message-draft-badge";
import { TaskOriginalPromptDialog } from "@/components/task-original-prompt-dialog";
import { TaskPromptSubmissionAcceptanceNotice } from "@/components/task-prompt-submission-acceptance-notice";
import { TaskRelatedTasksPreviewButton } from "@/components/task-related-tasks-preview-button";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { resolveBoardColumnTitle } from "@/data/board-data";
import { resolveSessionActivityDotBreathingOpacityAtSharedFineClockTimestamp } from "@/hooks/use-session-activity-dot-breathing-opacity-on-shared-fine-clock";
import { useSharedCoarseClockTimestampMs } from "@/hooks/use-shared-coarse-clock";
import { useSharedFineClockTimestampMs } from "@/hooks/use-shared-fine-clock";
import { resolveTaskStickerOverlayExplicitActivationSource, useTaskCardStickers } from "@/hooks/use-task-card-stickers";
import { selectTaskWorktreeGitMetadataSnapshotForCrossProjectTaskSwitcherEntry } from "@/hooks/use-task-worktree-git-metadata-for-cross-project-task-switcher-entry";
import { summarizeQueuedTaskPromptDeliveryCountIndicator } from "@/runtime/queued-task-prompt-delivery-status-wording";
import type {
	PermanentlyDeletedTaskCardEntry,
	RuntimeAgentId,
	RuntimeInitiative,
	RuntimeTaskConversationSessionActivityObservation,
	RuntimeTaskLongRunningProgressDigest,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import { useCrossProjectTaskWorktreeGitMetadataPollObservation } from "@/stores/cross-project-task-worktree-git-metadata-store";
import { useQueuedTaskPromptDeliveryProjectionsForTask } from "@/stores/queued-task-prompt-delivery-projection-store";
import { useTaskWorkspaceInfoValue, useTaskWorkspaceSnapshotValue } from "@/stores/workspace-metadata-store";
import { describeTerminalDeliveryContention } from "@/terminal/terminal-delivery-contention-notice";
import type { BoardCard as BoardCardModel, BoardColumnId, ReviewTaskWorkspaceSnapshot } from "@/types";
import type { TaskCardMoveIntoDoneRequestHandler } from "@/types/task-card-move-into-done-request";
import { isKeyboardEventEmittedDuringImeComposition } from "@/utils/keyboard-event-ime-composition-detection";
import { formatPathForDisplay } from "@/utils/path-display";
import { isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer } from "@/utils/peer-task-claim-card-presentation";
import { resolveTaskAgentSessionLaunchHistoryEvidence } from "@/utils/task-agent-session-launch-history-evidence";
import { normalizePromptForDisplay, truncateTaskPromptLabel } from "@/utils/task-prompt";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";
import {
	type CardSessionActivity,
	deriveCardSessionActivity,
	isCardCreditLimitError,
	SESSION_ACTIVITY_COLOR,
} from "./board-card-session-activity";

// 会跳转的列（单击打开详情、替换看板）上，单击先延迟这么久，留出双击改标题的拦截窗口。
const CLICK_ACTIVATION_DELAY_MS = 220;

function reconstructTaskWorktreeDisplayPath(taskId: string, workspacePath: string | null | undefined): string | null {
	if (!workspacePath) {
		return null;
	}
	try {
		return buildTaskWorktreeDisplayPath(taskId, workspacePath);
	} catch {
		return null;
	}
}

/**
 * 钉在宿主行右下角；纯 overlay，不占文本流宽度；hover 时左侧渐变遮住末行被挡字符。
 */
function TaskCardTitleRowHoverActions({ children }: { children: ReactNode }): React.ReactElement {
	return (
		<div
			className={cn(
				"pointer-events-none absolute bottom-0 right-0 z-10 flex items-end opacity-0 transition-opacity",
				// 与卡面同底色的左向渐变：hover 时才显现，避免为按钮预留 pr-* 挤占换行宽度。
				"bg-gradient-to-l from-surface-2 from-45% to-transparent pl-4 group-hover/card:from-surface-3",
				"group-hover/title:opacity-100 group-hover/title:pointer-events-auto group-focus-within/title:opacity-100 group-focus-within/title:pointer-events-auto",
			)}
		>
			<div className="pointer-events-auto mb-px flex rounded-md bg-surface-3 px-0.5 shadow-sm">{children}</div>
		</div>
	);
}

/**
 * 卡片的业务 props：与「这份卡体被渲染成什么角色」（可拖本体 / sticky 卡头副本 / 置顶板分身）无关的
 * 领域回调与数据。四个渲染点共用同一套，且一律经 `buildTaskCardBusinessProps` 装配，
 * 确保「分身与原卡行为完全相同」不靠各处自觉复制粘贴。
 */
export interface TaskCardBusinessProps {
	card: BoardCardModel;
	columnId: BoardColumnId;
	sessionSummary?: RuntimeTaskSessionSummary;
	taskConversationSessionActivityObservations?: RuntimeTaskConversationSessionActivityObservation[];
	selected?: boolean;
	onClick?: (card: BoardCardModel) => void;
	onStart?: (taskId: string) => void;
	onMoveToTrash?: TaskCardMoveIntoDoneRequestHandler;
	onMoveToValidation?: (taskId: string) => void;
	// 手动把 In Progress 卡翻入 Review（仅终端 agent；卡死/空闲会话拖不进 Review 的兜底入口）。
	onMoveToReview?: (taskId: string) => void;
	onRestoreFromTrash?: (taskId: string) => void;
	onDeleteTask?: (taskId: string) => void;
	onSaveTitle?: (taskId: string, title: string | undefined, taskSubtitle?: string) => void;
	onOpenTaskEditor?: (card: BoardCardModel) => void;
	// Task Pinboard（置顶板）：请求置顶（由上层弹原因对话框，确认后才真正写盘）与直接取消置顶。
	onRequestPinToTaskPinboard?: (taskId: string) => void;
	onUnpinFromTaskPinboard?: (taskId: string) => void;
	initiatives?: readonly RuntimeInitiative[];
	onSetTaskInitiative?: (taskId: string, initiativeId: string | null) => void;
	onSetTaskShelvingState?: (taskId: string, isShelved: boolean) => void;
	isMoveToTrashLoading?: boolean;
	isMoveToValidationLoading?: boolean;
	isMoveToReviewLoading?: boolean;
	workspacePath?: string | null;
	/** 只读解析预定工作区的绝对路径；Backlog 不需要创建工作树或启动会话。 */
	resolveTaskWorkspaceAbsoluteDirectoryPath?: (task: BoardCardModel) => Promise<string | null>;
	defaultAgentId?: RuntimeAgentId | null;
}

/**
 * 同一张任务卡在界面上可能同时存在多份 DOM，本枚举声明「这一份是哪一份」。
 *
 * 卡体一律不输出 `data-task-id` / 任务卡验证锚点：统一任务视图里任务的 DOM 身份与锚点在它的主行上
 * （`cross-project-task-switcher-section-row:*`），单项目看板与它的可拖本体卡已随统一任务视图退役。
 */
export type TaskCardBodyRenderRole =
	// 统一任务视图左栏的当前任务副本：分组外保底展示或上下沿 Sticky，无本体 DOM 身份与卡级导航。
	| "focused_task_card_copy_in_cross_project_task_switcher"
	// 手机详情顶部的当前任务副本：完整元数据、常驻触控动作，不点击跳转。
	| "focused_task_card_copy_in_mobile_detail_header"
	// 统一任务视图里原地展开的一行（hover 展开 / 固定展开，可以是任何项目的卡）。不持有 DOM 身份，带全部动作按钮。
	// 单击与点那一行的精简行同一结果（面板的主动作是切换任务）：不延迟、不接双击改标题（铅笔照旧可改），Done 也能点开。
	// Backlog 行与精简行共用多选发起的选择（键 = (workspaceId, taskId)）。
	| "expanded_card_copy_in_cross_project_task_switcher_row"
	// Post-Deploy Verification 面板里一个任务条目的上半部分（下半部分的核对清单由条目 wrapper 自己渲染）。
	// `data-task-id` 与 verification 锚点留在 wrapper 上（wrapper 挂 `verification-panel-task:<taskId>`）。单击进详情
	// （会跳转的列延迟单击留出双击窗口）、双击改标题、全部动作按钮（结案 等动作照样经同一组 handler，因而同样过 PDV
	// 门禁）；Done 卡也可点开。所在列由 wrapper 的徽标表达。
	| "task_card_copy_in_post_deploy_verification_panel_entry"
	// 关联列表旁的完整可操作副本：不递归打开关联预览。
	| "task_card_copy_in_related_task_preview"
	| "permanently_deleted_task_history_card";

/**
 * 仅 All projects 切换面板的行副本（`expanded_card_copy_in_cross_project_task_switcher_row`）：精简行上有、卡体本身没有的
 * 行级信息与开关。并进卡体已有的位置，不在卡片上方另叠一条——另叠一条会把标题往下挤，hover 前后标题跳位。
 */
export interface TaskCardBodyCrossProjectTaskSwitcherRowElements {
	/** 元信息行最左，对应精简行摘要最左的项目名；null = 只有一个项目。 */
	projectName: string | null;
	/** 精简行和展开行复用同一摘要，避免快照或资源药丸改变分组宽度。 */
	summaryMetadata?: ReactNode;
	/** 启动、恢复与中断提示放在标题下，与其他状态共用提示区。 */
	statusNotices?: ReactNode;
	interruptionNotice?: TaskInterruptionNoticeSource;
	isKeptExpandedInList?: boolean;
	/** 元信息行右侧药丸组最前，对应精简行摘要右侧。 */
	promptCacheWarmthPill: ReactNode;
	/** hover 动作组最右一格：与精简行上的展开开关同一坐标（动作组位置见下方常量）。 */
	inListExpansionToggle: ReactNode;
	/**
	 * true = 这一行刚因 hover 原地展开、指针还在它上面：第一帧就以 hover 态呈现（动作组、底色）。展开发生在静止的
	 * 光标下，卡体要等指针再动一下才收到 mouseenter——否则精简行上刚看到的展开开关会在换成卡片的那一刻消失。
	 */
	isPresentedAsHoveredFromFirstFrame: boolean;
	/** 分组外「当前聚焦任务」展开副本：单击卡体无导航动作，不展示手型指针、假标题按钮或 Backlog 批量勾选框。 */
	isPassiveRowWithoutActivation?: boolean;
	/** 跨项目精简行已携带的轻摘要，让右侧「进度」页签在首帧即可标出阻塞/后台状态。 */
	longRunningProgressDigest?: RuntimeTaskLongRunningProgressDigest | null;
}

/**
 * 任务卡的纯展示卡体（卡壳 + 内层可视卡 + 全部展示态/交互）。
 *
 * 各渲染角色见 `TaskCardBodyRenderRole`；本组件对角色差异的处理全部收敛在下方那组派生布尔里，
 * 各处 JSX 只读布尔、不再重复判角色。
 */
type TaskCardBodyLivePresentationProps = TaskCardBusinessProps & {
	renderRole: TaskCardBodyRenderRole;
	/**
	 * 非 null = 这张卡属于**另一个**项目（All projects 面板的展开行）。卡体里几个推流 store 只按 taskId 分键、只装
	 * 当前项目的数据，跨项目同号会读到别人的值，所以此时一律不读它们：git 元数据改读跨项目轮询 store，资源占用与
	 * 排队 prompt 不显示（这两样只对当前项目推流）。
	 */
	taskCardOwnedByOtherProjectWorkspaceId?: string | null;
	/** 当前项目展开卡的轮询复合键；普通看板卡继续只订阅推流 store。 */
	taskCardWorkspaceIdForCrossProjectGitMetadataPolling?: string | null;
	/** 完整关联预览只消费已核对创建时间的局部快照；null 或缺省均表示未知，不回退到共享 store。 */
	relatedTaskPreviewWorktreeGitMetadataSnapshot?: ReviewTaskWorkspaceSnapshot | null;
	/** 仅限关联预览已核实主会话只存在于落盘快照的情形。 */
	relatedPreviewHasNoLiveSummary?: boolean;
	/** 仅 All projects 切换面板的行副本，见 TaskCardBodyCrossProjectTaskSwitcherRowElements。其他角色下忽略。 */
	crossProjectTaskSwitcherRowElementsMergedIntoCardCopy?: TaskCardBodyCrossProjectTaskSwitcherRowElements | null;
};
type TaskCardBodyResolvedPresentationProps = Omit<TaskCardBodyLivePresentationProps, "columnId"> & {
	columnId: BoardColumnId | null;
};
interface PermanentlyDeletedTaskCardBodyProps {
	historicalTaskCard: PermanentlyDeletedTaskCardEntry;
	historicalProjectName?: string;
	onOpenHistoricalPrompt: () => void;
}

export const TaskCardBody = memo(function TaskCardBody(
	input: TaskCardBodyLivePresentationProps | PermanentlyDeletedTaskCardBodyProps,
): React.ReactElement {
	const historicalContext = "historicalTaskCard" in input ? input : null;
	const historicalSnapshot = historicalContext?.historicalTaskCard;
	// 只供 JSX 使用的视图模型，不进入 board，也不传入任何任务变更命令。
	const presentation: TaskCardBodyResolvedPresentationProps = historicalSnapshot
		? {
				card: {
					id: historicalSnapshot.kanbanBoardCard.taskId,
					title: historicalSnapshot.titleBeforePermanentRemoval ?? "标题未留存",
					prompt: historicalSnapshot.promptPreview ?? "",
					taskStickerEntries: historicalSnapshot.taskStickerEntries,
					createdAt: historicalSnapshot.kanbanBoardCard.taskIncarnationCreatedAtEpochMs,
					updatedAt: historicalSnapshot.permanentlyRemovedFromBoardAt,
					startInPlanMode: false,
					baseRef: "",
				},
				columnId: null,
				renderRole: "permanently_deleted_task_history_card",
				onClick: () => historicalContext?.onOpenHistoricalPrompt(),
			}
		: (input as TaskCardBodyLivePresentationProps);
	const {
		card,
		columnId,
		sessionSummary,
		taskConversationSessionActivityObservations,
		selected = false,
		onClick,
		onStart,
		onMoveToTrash,
		onMoveToValidation,
		onMoveToReview,
		onRestoreFromTrash,
		onDeleteTask,
		onSaveTitle,
		onOpenTaskEditor,
		onRequestPinToTaskPinboard,
		onUnpinFromTaskPinboard,
		initiatives,
		onSetTaskInitiative,
		onSetTaskShelvingState,
		isMoveToTrashLoading = false,
		isMoveToValidationLoading = false,
		isMoveToReviewLoading = false,
		workspacePath,
		resolveTaskWorkspaceAbsoluteDirectoryPath,
		defaultAgentId = null,
		renderRole,
		taskCardOwnedByOtherProjectWorkspaceId = null,
		taskCardWorkspaceIdForCrossProjectGitMetadataPolling = null,
		relatedTaskPreviewWorktreeGitMetadataSnapshot = null,
		relatedPreviewHasNoLiveSummary = false,
		crossProjectTaskSwitcherRowElementsMergedIntoCardCopy = null,
	} = presentation;

	const visualDensity = useTaskCardBodyVisualDensity();
	const isCompactRowInFocusViewLeftColumn = visualDensity === "compact_row_in_focus_view_left_column";
	const isRelatedTaskPreviewCopy = renderRole === "task_card_copy_in_related_task_preview";
	const sideAttachmentsId = useId();
	const [isHovered, setIsHovered] = useState(false);
	const [isPromptViewerOpen, setIsPromptViewerOpen] = useState(false);
	const [isEditingTitle, setIsEditingTitle] = useState(false);
	const [draftSubtitle, setDraftSubtitle] = useState<string>();
	const [draftTitle, setDraftTitle] = useState<string>();
	const titleInputRef = useRef<HTMLTextAreaElement | null>(null);
	const titleEditCancelledRef = useRef(false);
	const isTaskCardOwnedByOtherProject = historicalSnapshot != null || taskCardOwnedByOtherProjectWorkspaceId !== null;
	const taskCommentsDialog = useTaskCommentsDialog();
	const taskCommentsWorkspaceId =
		taskCardOwnedByOtherProjectWorkspaceId ??
		taskCardWorkspaceIdForCrossProjectGitMetadataPolling ??
		taskCommentsDialog?.currentWorkspaceId;
	const taskWorkspaceId =
		taskCardOwnedByOtherProjectWorkspaceId ??
		taskCardWorkspaceIdForCrossProjectGitMetadataPolling ??
		taskCommentsDialog?.currentWorkspaceId ??
		null;
	const usesIdentityBoundRelatedTaskPreviewGitMetadata = renderRole === "task_card_copy_in_related_task_preview";
	const currentProjectReviewWorkspaceSnapshot = useTaskWorkspaceSnapshotValue(
		isTaskCardOwnedByOtherProject || usesIdentityBoundRelatedTaskPreviewGitMetadata ? null : card.id,
	);
	const gitPoll = useCrossProjectTaskWorktreeGitMetadataPollObservation(
		taskWorkspaceId ?? "",
		card.id,
		!usesIdentityBoundRelatedTaskPreviewGitMetadata && taskWorkspaceId != null,
	);
	const currentProjectWorkspaceInfo = useTaskWorkspaceInfoValue(isTaskCardOwnedByOtherProject ? null : card.id);
	const streamSnapshot = isTaskCardOwnedByOtherProject ? null : (currentProjectReviewWorkspaceSnapshot ?? null);
	const gitSelection = selectTaskWorktreeGitMetadataSnapshotForCrossProjectTaskSwitcherEntry({
		currentProjectSnapshot: streamSnapshot,
		currentProjectWorktreeExists: currentProjectWorkspaceInfo?.exists ?? null,
		polledSnapshot: gitPoll?.snapshot ?? null,
	});
	const reviewWorkspaceSnapshot = usesIdentityBoundRelatedTaskPreviewGitMetadata
		? relatedTaskPreviewWorktreeGitMetadataSnapshot
		: (gitSelection.snapshot ?? (gitPoll ? null : streamSnapshot));
	// 展示时不能漏掉已删除的工作树，启动历史证据仍只接受与卡片基准匹配的信息。
	const taskWorkspaceInfo =
		card.baseRef && currentProjectWorkspaceInfo?.baseRef !== card.baseRef ? null : currentProjectWorkspaceInfo;
	const taskAgentSessionLaunchHistoryEvidence = resolveTaskAgentSessionLaunchHistoryEvidence({
		mostRecentlyLaunchedAgentSessionAgentId: card.mostRecentlyLaunchedAgentSessionAgentId,
		taskWorktreeExists: taskWorkspaceInfo?.exists ?? gitPoll?.worktreeExists ?? undefined,
		taskPeerInstanceOwnershipTransfer: card.taskPeerInstanceOwnershipTransfer,
		mainSessionSummary: sessionSummary,
	});
	const [openedQuickActionMenu, setOpenedQuickActionMenu] = useState<"done" | "prompt" | null>(null);
	const isTrashCard = columnId === "trash";
	// 左栏当前任务副本（分组外保底展示或上下沿 Sticky）是只读镜像：卡级指针交互一律关闭。
	const isPassiveFocusedTaskCardCopy = renderRole === "focused_task_card_copy_in_cross_project_task_switcher";
	const isMobileDetailHeaderCopy = renderRole === "focused_task_card_copy_in_mobile_detail_header";
	// All projects 切换面板的行副本：单击必须与点精简行同一结果（见 TaskCardBodyRenderRole），Done 卡也能点开。
	const usesInFlowActionToolbar = isMobileDetailHeaderCopy || isRelatedTaskPreviewCopy;
	const isCrossProjectTaskSwitcherRowCopy = renderRole === "expanded_card_copy_in_cross_project_task_switcher_row";
	const crossProjectTaskSwitcherRowElements = isCrossProjectTaskSwitcherRowCopy
		? crossProjectTaskSwitcherRowElementsMergedIntoCardCopy
		: null;
	const isPassiveRowWithoutActivation = crossProjectTaskSwitcherRowElements?.isPassiveRowWithoutActivation === true;
	// 多选发起：统一任务视图里展开成整卡的 Backlog 行与它的精简行共用同一选择，键 = (workspaceId, taskId)。
	const backlogBatchStartSelectionKey =
		isCrossProjectTaskSwitcherRowCopy && !isPassiveRowWithoutActivation && taskWorkspaceId
			? buildCrossProjectTaskSwitcherEntryKey(taskWorkspaceId, card.id)
			: null;
	const backlogBatchStartSelectionStateOfCard = useBacklogTaskCardBatchStartSelectionStateOfCard(
		backlogBatchStartSelectionKey ?? "",
	);
	const toggleBacklogTaskCardBatchStartSelection = useToggleBacklogTaskCardBatchStartSelection();
	const isBacklogBatchStartSelectable =
		backlogBatchStartSelectionKey !== null &&
		columnId === "backlog" &&
		backlogBatchStartSelectionStateOfCard.isSelectable;
	const isCardInteractive = !isPassiveFocusedTaskCardCopy;
	// 切换面板的行副本：「点卡体 = 打开任务」只挂在卡壳的 onClick 上，键盘够不到（精简行有主按钮，展开后没有）。
	// 标题兼作打开任务的键盘入口（Enter / Space，与点卡体同一个 onClick）；标题里没有别的可交互元素，不形成交互元素
	// 嵌套，也不改标题几何。其他角色不变。
	const isTitleKeyboardEntryOpeningTaskFromCrossProjectTaskSwitcherRow =
		(isCrossProjectTaskSwitcherRowCopy || isRelatedTaskPreviewCopy || historicalSnapshot != null) && onClick != null;
	// 动作组 / 底色 / 复制按钮的 hover 呈现；Tooltip 常驻以覆盖首次悬停和键盘聚焦。
	const isHoverPresentationShown =
		historicalSnapshot != null ||
		isHovered ||
		openedQuickActionMenu !== null ||
		crossProjectTaskSwitcherRowElements?.isPresentedAsHoveredFromFirstFrame === true;
	// 会跳转的列上双击改标题需先拦截单击；这些列单击会打开详情、替换看板。
	const isNavigatingColumn =
		columnId === "in_progress" || columnId === "review" || columnId === "validation" || isTrashCard;
	// 双击改标题覆盖 in_progress / review / validation / done(trash)，不含 backlog；只读镜像不参与编辑；
	// 切换面板的行副本也不接（单击要立即生效，改标题走铅笔）。
	const isInlineTitleEditEnabled =
		!isPassiveFocusedTaskCardCopy &&
		!isCrossProjectTaskSwitcherRowCopy &&
		!isRelatedTaskPreviewCopy &&
		onSaveTitle != null &&
		(isNavigatingColumn || isTrashCard);
	const delaysSingleClickActivationForDoubleClickTitleEdit =
		isNavigatingColumn && !isCrossProjectTaskSwitcherRowCopy && !isRelatedTaskPreviewCopy;
	const clickActivationTimerRef = useRef<number | null>(null);
	// 卡所属的项目：设备标注、贴纸与卡面虚线（其他设备的卡）都按它取。
	const owningWorkspaceIdOfTaskCard =
		historicalSnapshot?.kanbanBoardCard.workspaceId ?? taskWorkspaceId ?? taskCommentsWorkspaceId ?? null;
	const isOwnedByAnotherKanbanInstance = useIsTaskOwnedByAnotherKanbanInstance(owningWorkspaceIdOfTaskCard);
	const isOwnedByReadOnlyOrDisconnectedPeerInstance =
		useIsTaskOwnedByReadOnlyOrDisconnectedPeerInstance(owningWorkspaceIdOfTaskCard);
	const taskStickers = useTaskCardStickers({
		card,
		workspaceId: owningWorkspaceIdOfTaskCard,
		readOnly: Boolean(historicalContext) || isOwnedByReadOnlyOrDisconnectedPeerInstance,
	});

	const notice = isCrossProjectTaskSwitcherRowCopy
		? crossProjectTaskSwitcherRowElements?.interruptionNotice
		: historicalContext || !columnId
			? null
			: resolveTaskCardInterruptionNotice(
					owningWorkspaceIdOfTaskCard,
					card,
					columnId,
					sessionSummary,
					isRelatedTaskPreviewCopy && relatedPreviewHasNoLiveSummary,
				);
	const interruption = notice?.entry.interruption;
	// 旧端只有回合分类也能给出标签；失联条目的显示状态要沿用列表降级后的回合，不能回读磁盘上的活会话。
	const showsInterruptionNotice = !!notice;
	const unclaimed =
		interruption?.kind === "runtime_lost" ||
		(notice?.entry.startupBlocker === "claude_workspace_trust" && notice.entry.liveness === "interrupted");
	const runtimeSummary = unclaimed ? undefined : sessionSummary;
	const recovery = runtimeSummary?.automaticAgentFailureContinuation;
	const recoveryNowMs = useSharedFineClockTimestampMs(isAutomaticAgentFailureContinuationWaiting(recovery));
	const rawSessionActivity = useMemo(
		() =>
			unclaimed || notice?.entry.startupBlocker
				? null
				: deriveCardSessionActivity(sessionSummary, recoveryNowMs, showsInterruptionNotice),
		[sessionSummary, recoveryNowMs, showsInterruptionNotice, unclaimed, notice?.entry.startupBlocker],
	);
	const lastSessionActivityRef = useRef<CardSessionActivity | null>(null);
	const lastSessionActivityCardIdRef = useRef<string | null>(null);
	if (lastSessionActivityCardIdRef.current !== card.id) {
		lastSessionActivityCardIdRef.current = card.id;
		lastSessionActivityRef.current = null;
	}
	if (rawSessionActivity || showsInterruptionNotice) {
		lastSessionActivityRef.current = rawSessionActivity;
	}
	const sessionActivity = rawSessionActivity ?? lastSessionActivityRef.current;
	const activityDotColor =
		interruption?.kind === "idle_reclaimed" ? SESSION_ACTIVITY_COLOR.secondary : sessionActivity?.dotColor;
	// 状态点脉动只表示最近有可信有效活动；静默不代表模型停算或回合结束。
	const sessionFacets = notice?.entry ?? (sessionSummary ? resolveSessionFacets(sessionSummary) : null);
	// 已派发后台工作期间保留等待徽标，不以屏幕重绘制造活动脉冲。
	const isParkedAwaitingBackgroundWork = isParkedAwaitingDispatchedBackgroundWork(runtimeSummary);
	// 程序化投递正等着这张卡的终端输入框腾出来（计划 §4.4）：在看板上就要看得见，否则又是一次「机器在等、屏幕不说」。
	// 排队 prompt（主会话的队列；by-the-way 子会话的队列只在详情视图里看）。按 taskId 订阅 store，
	// 只有这张卡自己的队列变了才重渲。
	const queuedPromptProjections = useQueuedTaskPromptDeliveryProjectionsForTask(
		isTaskCardOwnedByOtherProject ? null : card.id,
	);
	const queuedPromptCountIndicator = useMemo(
		() => summarizeQueuedTaskPromptDeliveryCountIndicator(queuedPromptProjections),
		[queuedPromptProjections],
	);
	const terminalDeliveryContentionNotice = describeTerminalDeliveryContention(
		runtimeSummary?.terminalDeliveryContention ?? null,
	);
	const isLiveAgentTurn = sessionFacets?.turnOwner === "agent" && sessionFacets.liveness === "live";
	// channel B（distinction ②）：终端 agent 进程已退、任务仍等你审 → liveness==="exited"（Cline SDK 在
	// 进程内运行、恒 live，永不进此分支）。卡片状态点改「空心环」表达「进程已退但仍待你处理」，与实心 live
	// 点区分；点的颜色仍随 channel C（review绿/needs_input金/error红）。pulse 仅 agent 回合开启、与本互斥。
	const isExitedAwaiting = sessionFacets?.liveness === "exited";
	const activityNowMs = useSharedFineClockTimestampMs(isLiveAgentTurn && !isParkedAwaitingBackgroundWork);
	// 头部时长读数的常开粗 tick（30s）：读数粒度是分/时/天，30s 足够，且常开不分 live/idle
	// （与上面仅 live 卡的 1s 活动 tick 解耦）。走进程内单例时钟而非每卡一个 setInterval：
	// 200 张卡原先 = 200 个常开定时器，且完全不分标签页可见性。共享时钟只留一个定时器 +
	// 一个 visibilitychange 监听，隐藏时整体停摆。
	const elapsedNowMs = useSharedCoarseClockTimestampMs();

	const sessionActivityObservations = useMemo(
		() =>
			taskConversationSessionActivityObservations ??
			collectTaskConversationSessionActivityObservations(card, sessionSummary ? [sessionSummary] : []),
		[taskConversationSessionActivityObservations, card, sessionSummary],
	);
	const isAgentRecentlyActive =
		isLiveAgentTurn && !isParkedAwaitingBackgroundWork && sessionSummary != null
			? deriveSessionRecentEffectiveActivityDisplayLiveness(sessionSummary, activityNowMs) ===
				"recent_effective_activity"
			: false;
	const sessionActivityDotBreathingOpacity =
		!isTrashCard && isAgentRecentlyActive
			? resolveSessionActivityDotBreathingOpacityAtSharedFineClockTimestamp(activityNowMs)
			: undefined;
	const displayTitle = useMemo(
		() => normalizePromptForDisplay(card.title) || truncateTaskPromptLabel(card.prompt),
		[card.prompt, card.title],
	);

	// 卸载时清掉尚未触发的延迟单击计时器，避免对已销毁卡片调用 onClick。
	useEffect(
		() => () => {
			if (clickActivationTimerRef.current != null) {
				clearTimeout(clickActivationTimerRef.current);
				clickActivationTimerRef.current = null;
			}
			if (directoryCopyResetTimerRef.current != null) {
				clearTimeout(directoryCopyResetTimerRef.current);
				directoryCopyResetTimerRef.current = null;
			}
		},
		[],
	);

	// 未编辑的字段跟随推流，只有卡片身份变化才放弃输入。
	useEffect(() => {
		setIsEditingTitle(false);
	}, [card.id, card.createdAt]);
	const beginTitleEdit = () => {
		setDraftTitle(undefined);
		setDraftSubtitle(undefined);
		titleEditCancelledRef.current = false;
		setIsEditingTitle(true);
	};

	useLayoutEffect(() => {
		if (!isEditingTitle) {
			return;
		}
		// 输入框挂载后立即聚焦，避免延迟回调覆盖用户随后选中的副标题。
		titleInputRef.current?.focus();
		titleInputRef.current?.select();
	}, [isEditingTitle]);

	const stopEvent = (event: MouseEvent<HTMLElement>) => {
		event.preventDefault();
		event.stopPropagation();
	};

	const submitTitle = () => {
		if (titleEditCancelledRef.current) {
			titleEditCancelledRef.current = false;
			return;
		}
		setIsEditingTitle(false);
		if (!onSaveTitle) {
			return;
		}
		const trimmed = draftTitle?.trim() ?? card.title;
		const subtitle = draftSubtitle?.replaceAll(/\s+/gu, " ").trim() ?? card.taskSubtitle ?? "";
		if (subtitle !== (card.taskSubtitle ?? "")) {
			onSaveTitle(card.id, trimmed === card.title ? undefined : trimmed, subtitle);
			return;
		}
		if (trimmed === card.title) {
			return;
		}
		onSaveTitle(card.id, trimmed);
	};

	const handleTitleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		// 输入法组字期间，按键属于输入法本身（上屏字符原文、翻候选页、取消组字），处理器必须整体让开。
		if (isKeyboardEventEmittedDuringImeComposition(event)) {
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
			event.currentTarget.blur();
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			titleEditCancelledRef.current = true;
			setDraftTitle(card.title);
			setDraftSubtitle(card.taskSubtitle ?? "");
			setIsEditingTitle(false);
			event.currentTarget.blur();
		}
	};

	const isCreditLimit = isCardCreditLimitError(sessionSummary);
	const renderStatusMarker = () => {
		if (isCreditLimit) {
			return <AlertTriangle size={12} className="text-status-orange" />;
		}
		if (columnId === "in_progress") {
			// 旧 `state==="failed"`（spawn 失败）→ facet 真相源：严格等价 turnOwner==="user" && liveness==="failed"
			// （projectLegacyState 仅此组合投影回 failed；agent 回合先投影为 running）。复用上方已解析的 sessionFacets。
			if (sessionFacets?.turnOwner === "user" && sessionFacets.liveness === "failed") {
				return <AlertCircle size={12} className="text-status-red" />;
			}
			// 运行指示由卡片左上角统一表达，不占标题行宽度。
			return null;
		}
		return null;
	};
	const statusMarker = renderStatusMarker();
	const showWorkspaceStatus =
		columnId === "in_progress" || columnId === "review" || columnId === "validation" || isTrashCard;
	const reviewWorkspacePath = reviewWorkspaceSnapshot
		? formatPathForDisplay(reviewWorkspaceSnapshot.path)
		: isTrashCard
			? card.worktreeMode === "inplace"
				? workspacePath
					? formatPathForDisplay(workspacePath)
					: null
				: reconstructTaskWorktreeDisplayPath(card.id, workspacePath)
			: null;
	const showDirectoryRow = showWorkspaceStatus && Boolean(reviewWorkspacePath || reviewWorkspaceSnapshot);
	const showTitleEditButton =
		(onSaveTitle != null || onOpenTaskEditor != null) && !isPassiveFocusedTaskCardCopy && !isEditingTitle;
	// 「已置顶」由 pinnedToTaskPinboardAt 的存在表达（见 state/task-pinboard-pinning.ts），没有冗余布尔。
	const isPinnedToTaskPinboard = card.pinnedToTaskPinboardAt !== undefined;
	// hover 动作组里那颗按钮：图标表示**动作**（要做什么），至于「这张卡已置顶」的常驻提示走卡片角标，
	// 因为动作组在非 hover 态是 opacity-0，只靠它的话浏览原 stage 时根本看不出哪张卡被置顶了。
	const taskPinboardToggle = useMemo(() => {
		if (isPinnedToTaskPinboard) {
			if (!onUnpinFromTaskPinboard) {
				return null;
			}
			return {
				isPinned: true,
				tooltip: card.taskPinboardPinReason
					? `Unpin from pinboard · ${card.taskPinboardPinReason}`
					: "Unpin from pinboard",
				ariaLabel: "Unpin task from pinboard",
				activate: () => onUnpinFromTaskPinboard(card.id),
			};
		}
		if (!onRequestPinToTaskPinboard) {
			return null;
		}
		return {
			isPinned: false,
			tooltip: "Pin to pinboard",
			ariaLabel: "Pin task to pinboard",
			activate: () => onRequestPinToTaskPinboard(card.id),
		};
	}, [
		card.id,
		card.taskPinboardPinReason,
		isPinnedToTaskPinboard,
		onRequestPinToTaskPinboard,
		onUnpinFromTaskPinboard,
	]);
	const availableInitiatives = (initiatives ?? []).filter(
		(initiative) => initiative.archivedAt === null || initiative.initiativeId === card.taskInitiativeId,
	);
	const currentInitiativeIsMissing = Boolean(
		card.taskInitiativeId &&
			!(initiatives ?? []).some((initiative) => initiative.initiativeId === card.taskInitiativeId),
	);
	// 首启失败不锁定 Agent，已有对话的卡回到 Backlog 后仍显示会话 Agent。
	const awaitingFirstLaunch =
		columnId === "backlog" && isTaskCardMainSessionNeverSuccessfullyLaunched(card, sessionSummary);
	const isPinnedBacklogAgent = awaitingFirstLaunch && Boolean(card.agentId);
	const isDefaultBacklogAgent = awaitingFirstLaunch && !card.agentId;
	const effectiveAgentId =
		(awaitingFirstLaunch ? undefined : sessionSummary?.agentId) ?? card.agentId ?? defaultAgentId;
	const agentLabel = useMemo(() => {
		if (!effectiveAgentId) {
			return null;
		}
		return effectiveAgentId === "cline"
			? "Cline（已退役）"
			: (getRuntimeAgentCatalogEntry(effectiveAgentId)?.label ?? effectiveAgentId);
	}, [effectiveAgentId]);
	const modelOverrideLabel =
		effectiveAgentId === "cline"
			? [card.clineSettings?.providerId, card.clineSettings?.modelId, card.clineSettings?.reasoningEffort]
					.filter(Boolean)
					.join(" · ") || null
			: null;
	const taskAgentSettingsLabel = useMemo(() => {
		const parts = [agentLabel, modelOverrideLabel].filter((value): value is string => Boolean(value));
		return parts.length > 0 ? parts.join(" · ") : null;
	}, [agentLabel, modelOverrideLabel]);
	// 复制与 Git 元数据、目录行独立；无回调的宿主只可使用已知绝对路径，不能复制展示用的 ~/ 简写。
	const knownTaskWorkspaceAbsoluteDirectoryPath =
		card.worktreeMode === "inplace" ? workspacePath : reviewWorkspaceSnapshot?.path;
	// resolver 的函数身份可能随宿主重渲改变；只按影响路径的任务/项目参数失效。
	const directoryPathResolutionForCopy = useMemo(
		() => ({ directoryPath: null as string | null, promise: null as Promise<string> | null }),
		[card.id, card.baseRef, card.worktreeMode, workspacePath, taskCardOwnedByOtherProjectWorkspaceId],
	);
	const currentDirectoryPathResolutionForCopyRef = useRef(directoryPathResolutionForCopy);
	currentDirectoryPathResolutionForCopyRef.current = directoryPathResolutionForCopy;
	const prepareTaskWorkspaceDirectoryPathForCopy = (): Promise<string> => {
		if (knownTaskWorkspaceAbsoluteDirectoryPath) {
			return Promise.resolve(knownTaskWorkspaceAbsoluteDirectoryPath);
		}
		if (!directoryPathResolutionForCopy.promise) {
			directoryPathResolutionForCopy.promise = (
				resolveTaskWorkspaceAbsoluteDirectoryPath?.(card) ?? Promise.resolve(null)
			)
				.then((directoryPath) => {
					if (currentDirectoryPathResolutionForCopyRef.current !== directoryPathResolutionForCopy) {
						throw new Error("Task workspace settings changed. Please copy again.");
					}
					if (!directoryPath) {
						throw new Error("Could not resolve the task workspace directory.");
					}
					directoryPathResolutionForCopy.directoryPath = directoryPath;
					return directoryPath;
				})
				.catch((error) => {
					directoryPathResolutionForCopy.promise = null;
					throw error;
				});
		}
		return directoryPathResolutionForCopy.promise;
	};
	const prefetchTaskWorkspaceDirectoryPathForCopy = () => {
		void prepareTaskWorkspaceDirectoryPathForCopy().catch(() => {});
	};
	const showDirectoryCopyButton = Boolean(
		resolveTaskWorkspaceAbsoluteDirectoryPath || knownTaskWorkspaceAbsoluteDirectoryPath,
	);
	const [isDirectoryPathCopied, setIsDirectoryPathCopied] = useState(false);
	const directoryCopyResetTimerRef = useRef<number | null>(null);
	const handleCopyDirectoryPath = async () => {
		setIsDirectoryPathCopied(false);
		if (directoryCopyResetTimerRef.current != null) {
			clearTimeout(directoryCopyResetTimerRef.current);
		}
		try {
			const directoryPath = knownTaskWorkspaceAbsoluteDirectoryPath ?? directoryPathResolutionForCopy.directoryPath;
			if (!directoryPath && navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
				// 在点击手势内启动写入；只把内容的解析延后，WebKit 不接受网络 await 后才调用 write。
				await navigator.clipboard.write([
					new ClipboardItem({
						"text/plain": prepareTaskWorkspaceDirectoryPathForCopy().then(
							(path) => new Blob([path], { type: "text/plain" }),
						),
					}),
				]);
			} else if (!directoryPath) {
				// HTTP 无异步 Clipboard API：预取尚未完成时保留下一次点击的原生复制手势。
				prefetchTaskWorkspaceDirectoryPathForCopy();
				throw new Error("Directory path is still loading. Please try copying again.");
			} else {
				// 局域网 HTTP 没有 Clipboard API 时，helper 退回原生复制通道并检查其返回值。
				await writeTextToSystemClipboardWithInsecureContextFallback(directoryPath);
			}
			setIsDirectoryPathCopied(true);
			directoryCopyResetTimerRef.current = window.setTimeout(() => {
				setIsDirectoryPathCopied(false);
				directoryCopyResetTimerRef.current = null;
			}, 1500);
		} catch (error) {
			notifyError(error instanceof Error ? error.message : String(error));
		}
	};

	// ── 两种视觉密度共用的信息项（见 TaskCardBodyVisualDensity）：内容只此一份，密度只决定摆在哪里 ──
	const agentBadgeTooltip = taskAgentSettingsLabel
		? awaitingFirstLaunch
			? `${card.agentId ? "固定" : "跟随默认"} · ${taskAgentSettingsLabel}`
			: taskAgentSettingsLabel
		: null;
	const agentBadge = agentBadgeTooltip ? (
		<Tooltip content={agentBadgeTooltip}>
			<span
				data-agent-badge=""
				role="img"
				aria-label={agentBadgeTooltip}
				className="inline-flex shrink-0 items-center"
			>
				<AgentBrandIcon
					agentId={effectiveAgentId}
					size={isCompactRowInFocusViewLeftColumn ? 13 : 12}
					muted={!isTrashCard && isDefaultBacklogAgent}
					colorClassName={isTrashCard ? "text-text-tertiary" : undefined}
					badge={
						isPinnedBacklogAgent ? (
							<Lock
								size={8}
								className="absolute -bottom-0.5 -right-1 rounded-full bg-surface-1 text-text-primary"
								aria-hidden="true"
							/>
						) : undefined
					}
				/>
			</span>
		</Tooltip>
	) : null;
	const ownedMainSessionSummaryForTimePills =
		sessionSummary && doesConversationSessionBelongToTask(sessionSummary, card.id) ? sessionSummary : undefined;
	const elapsedTimePills = (
		<>
			<TaskCardContextUsagePill
				agentId={ownedMainSessionSummaryForTimePills?.agentId}
				live={sessionFacets?.liveness === "live"}
				modelId={
					ownedMainSessionSummaryForTimePills?.lastAgentConversationPromptCacheReferenceObservation
						?.antigravityNativeResponse?.modelId
				}
				usage={
					!historicalContext &&
					columnId !== "trash" &&
					ownedMainSessionSummaryForTimePills?.taskId === resolveMainTaskConversationSessionId(card) &&
					(
						ownedMainSessionSummaryForTimePills.lastAgentConversationPromptCacheReferenceObservation ??
						ownedMainSessionSummaryForTimePills.lastMainAgentConversationModelRequestDispatchObservation
					)?.evidenceKind !==
						"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request"
						? ownedMainSessionSummaryForTimePills.contextUsage
						: undefined
				}
				workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId}
			/>
			<TaskActivityElapsedTimePills
				task={{
					...ownedMainSessionSummaryForTimePills,
					createdAt: card.createdAt,
					turnOwner: sessionFacets?.turnOwner,
					isParkedAwaitingDispatchedBackgroundWork: isParkedAwaitingBackgroundWork,
					fallbackMainHandoffSessionId: ownedMainSessionSummaryForTimePills?.taskId ?? null,
					taskConversationSessionActivityObservations: sessionActivityObservations,
				}}
				nowMs={elapsedNowMs}
				revealTooltip
			/>
			{columnId === "backlog" ? (
				<BacklogTaskDescriptionLastUpdatedPill
					card={card}
					elapsedNowMs={elapsedNowMs}
					revealHoverActionTooltip={(label) => label ?? undefined}
				/>
			) : null}
			{columnId === "backlog" && card.backlogTaskStartReadinessReview?.phase === "reviewing" ? (
				<span role="status" className="text-xs text-text-primary">
					启动前复核
				</span>
			) : null}
		</>
	);
	const chatStatus = historicalContext || isTrashCard ? null : nativeChatSessionStatus(runtimeSummary, activityNowMs);
	const submissionStatusNotices = (
		<>
			{chatStatus &&
			runtimeSummary?.nativePlanDecisionId &&
			runtimeSummary.runtimeSessionIncarnationId &&
			chatStatus.live &&
			onClick &&
			owningWorkspaceIdOfTaskCard &&
			!card.sessionTransportSwitch &&
			!card.taskShelvingState?.isShelved &&
			!isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(card) &&
			!isOwnedByAnotherKanbanInstance &&
			!isOwnedByReadOnlyOrDisconnectedPeerInstance &&
			!isPassiveFocusedTaskCardCopy &&
			!isMobileDetailHeaderCopy &&
			!isPassiveRowWithoutActivation ? (
				<NativePlanReviewButton
					key={runtimeSummary.nativePlanDecisionId}
					workspaceId={owningWorkspaceIdOfTaskCard}
					taskId={runtimeSummary.taskId}
					generation={runtimeSummary.runtimeSessionIncarnationId}
					decisionId={runtimeSummary.nativePlanDecisionId}
					onEdit={() => onClick(card)}
				/>
			) : chatStatus && (!chatStatus.live || chatStatus.modal || chatStatus.quiet) ? (
				<span className="text-xs text-status-orange" title={chatStatus.detail}>
					{chatStatus.label}
				</span>
			) : null}
			<TaskPromptSubmissionAcceptanceNotice
				acceptance={sessionSummary?.agentConversationPromptSubmissionAcceptance}
			/>
			{sessionSummary?.codexConfigurationProfileRetainedInputRecovery && (
				<span
					role="status"
					className="text-[10px] text-status-gold"
					title={sessionSummary.codexConfigurationProfileRetainedInputRecovery.reason}
				>
					续接输入已保留
				</span>
			)}
		</>
	);

	const resourceUsagePill = isTaskCardOwnedByOtherProject ? null : (
		<TaskCardResourceUsagePill
			taskCardId={card.id}
			isTrashCard={isTrashCard}
			revealHoverActionTooltip={(label) => label ?? undefined}
			showLeadingSeparator={!crossProjectTaskSwitcherRowElements?.summaryMetadata}
		/>
	);
	const estimatedCostPill =
		historicalSnapshot != null ? null : (
			<TaskCardEstimatedCostPill
				workspaceId={owningWorkspaceIdOfTaskCard}
				taskCardId={card.id}
				taskCreatedAtEpochMs={card.createdAt}
				isTrashCard={isTrashCard}
				revealHoverActionTooltip={(label) => label ?? undefined}
				showLeadingSeparator={!crossProjectTaskSwitcherRowElements?.summaryMetadata}
			/>
		);
	const shelvedStageTitle = columnId ? resolveBoardColumnTitle(columnId) : "";
	const shelvedStageLabel =
		card.taskShelvingState?.isShelved && columnId ? (
			<Tooltip content={`原阶段：${shelvedStageTitle}`}>
				<span role="img" aria-label={`原阶段：${shelvedStageTitle}`} className="inline-flex shrink-0 items-center">
					<ColumnIndicator columnId={columnId} size={11} />
				</span>
			</Tooltip>
		) : null;

	// 「机器在等」的三种徽标（parked / 程序化投递等输入框 / 排队 prompt）。内容与判据两种密度一致，
	// 紧凑密度只是缩成行内小标签。
	const machineWaitingBadgeSizeClassName = isCompactRowInFocusViewLeftColumn
		? "gap-0.5 rounded-sm px-1 text-[10px] leading-4"
		: "gap-1 rounded-md px-1.5 py-0.5 text-xs";
	const machineWaitingBadgeIconSize = isCompactRowInFocusViewLeftColumn ? 10 : 12;
	const machineWaitingBadges: Array<{ machineWaitingBadgeKey: string; machineWaitingBadgeElement: ReactNode }> = [];
	if (!isTrashCard && isParkedAwaitingBackgroundWork) {
		machineWaitingBadges.push({
			machineWaitingBadgeKey: "parked_awaiting_dispatched_background_work",
			machineWaitingBadgeElement: (
				<span
					className={cn(
						"inline-flex max-w-full items-center border border-status-purple/30 bg-status-purple/10 text-status-purple",
						machineWaitingBadgeSizeClassName,
					)}
				>
					<Hourglass size={machineWaitingBadgeIconSize} className="shrink-0" />
					<span className="truncate">
						{sessionSummary?.awaitingDispatchedBackgroundWork?.label
							? `Parked — awaiting ${sessionSummary.awaitingDispatchedBackgroundWork.label}`
							: "Parked — awaiting dispatched background work"}
					</span>
				</span>
			),
		});
	}
	if (!isTrashCard && terminalDeliveryContentionNotice) {
		machineWaitingBadges.push({
			machineWaitingBadgeKey: "programmatic_terminal_delivery_waiting_for_input_box",
			machineWaitingBadgeElement: (
				<span
					className={cn(
						"inline-flex max-w-full items-center border border-status-orange/30 bg-status-orange/10 text-status-orange",
						machineWaitingBadgeSizeClassName,
					)}
				>
					<CirclePause size={machineWaitingBadgeIconSize} className="shrink-0" />
					<span className="truncate">{terminalDeliveryContentionNotice.headline}</span>
				</span>
			),
		});
	}
	// 仅在无争用提示时显示：两条「机器在等」的提示叠在一起只会互相淹没，争用那条更紧急。
	if (!isTrashCard && !terminalDeliveryContentionNotice && queuedPromptCountIndicator.pendingCount > 0) {
		machineWaitingBadges.push({
			machineWaitingBadgeKey: "queued_task_prompt_deliveries",
			machineWaitingBadgeElement: (
				<span
					className={cn(
						"inline-flex max-w-full items-center border",
						machineWaitingBadgeSizeClassName,
						queuedPromptCountIndicator.hasEntriesAwaitingReconfirmationAfterRestart
							? "border-status-orange/30 bg-status-orange/10 text-status-orange"
							: "border-border-bright bg-surface-3 text-text-secondary",
					)}
				>
					<ListOrdered size={machineWaitingBadgeIconSize} className="shrink-0" />
					<span className="truncate">
						{queuedPromptCountIndicator.pendingCount} queued
						{queuedPromptCountIndicator.hasEntriesAwaitingReconfirmationAfterRestart
							? " · confirm after restart"
							: ""}
					</span>
				</span>
			),
		});
	}
	const localBoardCardProgressDigest: RuntimeTaskLongRunningProgressDigest | null =
		crossProjectTaskSwitcherRowElements?.longRunningProgressDigest ??
		(() => {
			const phases = card.taskDeliveryObjectivePhases ?? [];
			let activeTotal = 0;
			let activeAchieved = 0;
			let activeOpen = 0;
			let activeBlocked = 0;
			let archivedPhases = 0;
			for (const phase of phases) {
				if (phase.status === "archived") {
					archivedPhases += 1;
					continue;
				}
				for (const obj of phase.objectives) {
					activeTotal += 1;
					if (obj.status === "achieved") activeAchieved += 1;
					else if (obj.status === "open") activeOpen += 1;
					else if (obj.status === "blocked") activeBlocked += 1;
				}
			}
			const autoCont = recovery;
			const isBlocked =
				activeBlocked > 0 ||
				autoCont?.phase === "failed" ||
				autoCont?.phase === "expired" ||
				sessionFacets?.userTurnKind === "permission";
			const isWarning =
				!isBlocked &&
				(autoCont?.phase === "waiting_backoff" ||
					autoCont?.phase === "waiting_machine_evidence" ||
					sessionFacets?.userTurnKind === "plan_review" ||
					sessionFacets?.userTurnKind === "question" ||
					(sessionFacets?.userTurnKind === "needs_input" && !runtimeSummary?.startupBlocker));
			const isWaiting = !isBlocked && !isWarning && Boolean(runtimeSummary?.awaitingDispatchedBackgroundWork);
			if (activeTotal === 0 && archivedPhases === 0 && !isBlocked && !isWarning && !isWaiting) return null;
			return {
				t: activeTotal,
				a: activeAchieved,
				o: activeOpen,
				b: activeBlocked,
				ar: archivedPhases,
				bg: runtimeSummary?.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds?.length ?? 0,
				dv: 0,
				s: isBlocked ? "blocked" : isWarning ? "warning" : isWaiting ? "waiting" : "none",
				h: null,
				lp: null,
				u: false,
			};
		})();
	const taskLongRunningProgressPreviewShortcut =
		!historicalContext && !isRelatedTaskPreviewCopy ? (
			<TaskLongRunningProgressPreviewButton
				workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
				taskId={card.id}
				taskIncarnationCreatedAtEpochMs={card.createdAt}
				taskCardUpdatedAt={card.updatedAt}
				deliveryObjectivePhases={card.taskDeliveryObjectivePhases}
				progressDigest={localBoardCardProgressDigest}
				canMutateObjectives={
					!isOwnedByAnotherKanbanInstance &&
					!isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(card) &&
					columnId !== "trash"
				}
				refreshSignal={`${sessionSummary?.updatedAt ?? 0}:${card.updatedAt}`}
			/>
		) : null;
	const relatedTasksPreviewShortcut =
		!historicalContext && !isRelatedTaskPreviewCopy ? (
			<TaskRelatedTasksPreviewButton
				workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
				taskId={card.id}
				taskIncarnationCreatedAtEpochMs={card.createdAt}
			/>
		) : null;
	const postDeployVerificationEntryNavigationShortcut =
		!historicalContext && !isOwnedByAnotherKanbanInstance ? (
			<PostDeployVerificationEntryNavigationButton
				taskId={card.id}
				workspaceId={taskCardOwnedByOtherProjectWorkspaceId}
			/>
		) : null;

	const directoryCopyButton = (
		<Tooltip side="bottom" content={card.id} delayDuration={0}>
			<Button
				icon={isDirectoryPathCopied ? <Check size={12} className="text-status-green" /> : <Copy size={12} />}
				variant="ghost"
				size="xs"
				aria-label="Copy directory path"
				onPointerEnter={prefetchTaskWorkspaceDirectoryPathForCopy}
				onFocus={prefetchTaskWorkspaceDirectoryPathForCopy}
				onMouseDown={stopEvent}
				onClick={(event) => {
					stopEvent(event);
					void handleCopyDirectoryPath();
				}}
			/>
		</Tooltip>
	);

	const cardShell = (
		<div
			ref={(element) => {
				taskStickers.cardElementRef.current = element;
			}}
			aria-owns={!historicalContext ? sideAttachmentsId : undefined}
			className={cn(
				"kb-board-card-shell group/task-card-shell relative min-w-0",
				isMobileDetailHeaderCopy && "[&_button]:min-h-[44px] [&_button]:min-w-[44px] [&_button_svg]:size-4",
				isRelatedTaskPreviewCopy && "max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11",
			)}
			data-task-card-render-role={renderRole}
			data-column-id={columnId ?? undefined}
			data-selected={selected}
			onClick={
				isPassiveFocusedTaskCardCopy || isMobileDetailHeaderCopy
					? undefined
					: (event) => {
							// Radix Portal（如 TaskOriginalPromptDialog）挂载到 document.body，但 React 合成 click 仍沿
							// 组件树冒泡回卡片 shell；下方基于 DOM 祖先链的 closest() 守卫对 portal 内容不生效，
							// 所以先做 DOM containment 检查。
							if (!event.currentTarget.contains(event.target as Node)) {
								return;
							}
							if (!isCardInteractive) {
								return;
							}
							const target = event.target as HTMLElement | null;
							if (target?.closest("button, a, input, textarea, [contenteditable='true']")) {
								return;
							}
							// 多选发起：Backlog 里按住 Shift / ⌘ / Ctrl 点卡是勾选，不打开编辑器。
							if (isBacklogBatchStartSelectable && isBacklogTaskCardBatchStartSelectionModifierClick(event)) {
								event.preventDefault();
								if (backlogBatchStartSelectionKey !== null)
									toggleBacklogTaskCardBatchStartSelection(backlogBatchStartSelectionKey);
								return;
							}
							if (!onClick) {
								return;
							}
							// 双击的第二击：交给 onDoubleClick 处理，单击逻辑直接放行。
							if (event.detail > 1) {
								return;
							}
							// 会跳转的列：延迟单击，留出双击拦截窗口（双击会清掉这个计时器）。
							if (delaysSingleClickActivationForDoubleClickTitleEdit) {
								if (clickActivationTimerRef.current != null) {
									clearTimeout(clickActivationTimerRef.current);
								}
								clickActivationTimerRef.current = window.setTimeout(() => {
									clickActivationTimerRef.current = null;
									onClick(card);
								}, CLICK_ACTIVATION_DELAY_MS);
								return;
							}
							// backlog 立即开编辑弹窗；其他列（含 Done）打开完整任务工作台。
							onClick(card);
						}
			}
			onDoubleClick={
				isPassiveFocusedTaskCardCopy || isMobileDetailHeaderCopy
					? undefined
					: (event) => {
							if (!event.currentTarget.contains(event.target as Node)) {
								return;
							}
							if (!isInlineTitleEditEnabled) {
								return;
							}
							const target = event.target as HTMLElement | null;
							if (target?.closest("button, a, input, textarea, [contenteditable='true']")) {
								return;
							}
							event.preventDefault();
							event.stopPropagation();
							// 取消尚未触发的单击跳转，改为进入标题编辑。
							if (clickActivationTimerRef.current != null) {
								clearTimeout(clickActivationTimerRef.current);
								clickActivationTimerRef.current = null;
							}
							beginTitleEdit();
						}
			}
			style={{
				// 展开行 / PDV 面板条目等单击进详情 → pointer；左栏当前任务只读镜像、分组外被动副本与手机详情头什么都不做 → default。
				cursor:
					isPassiveFocusedTaskCardCopy || isMobileDetailHeaderCopy || isPassiveRowWithoutActivation
						? "default"
						: "pointer",
			}}
			onPointerEnter={(event) => {
				if (event.pointerType !== "mouse" || !event.currentTarget.contains(event.target as Node)) return;
				setIsHovered(true);
				taskStickers.pointerEnter();
				if (taskStickers.entries.length > 0) taskStickers.activate();
			}}
			onPointerLeave={() => {
				setIsHovered(false);
				taskStickers.pointerLeave();
			}}
		>
			{/* 各种卡片角色共享完整卡面宽度，附着区独立定位。 */}
			<div
				className={
					isCompactRowInFocusViewLeftColumn
						? // 紧凑密度与 All projects 精简行共用低对比边界，hover 保留现有强调。其他设备的卡换成虚线（见设备标识模块）。
							cn(
								"kb-board-card-surface group/card relative flex flex-col rounded-md px-2 py-1.5",
								isOwnedByAnotherKanbanInstance
									? isCrossProjectTaskSwitcherRowCopy
										? TASK_CARD_SURFACE_TONE_CLASS_NAMES_ON_ANOTHER_KANBAN_INSTANCE.compactRowExpandedOverOtherRows
										: TASK_CARD_SURFACE_TONE_CLASS_NAMES_ON_ANOTHER_KANBAN_INSTANCE.compactRow
									: isCrossProjectTaskSwitcherRowCopy
										? "bg-surface-2 ring-1 ring-inset ring-border-bright/65"
										: "bg-surface-2/35 ring-1 ring-inset ring-border-bright/65",

								historicalSnapshot && "pr-14 sm:pr-10",
								isCardInteractive &&
									(isPassiveRowWithoutActivation ? "hover:bg-surface-3" : "cursor-pointer hover:bg-surface-3"),
								isHoverPresentationShown && isCardInteractive && "bg-surface-3",
							)
						: cn(
								"kb-board-card-surface group/card relative flex flex-col rounded-md border p-2.5 pt-4",
								isOwnedByAnotherKanbanInstance
									? TASK_CARD_SURFACE_TONE_CLASS_NAMES_ON_ANOTHER_KANBAN_INSTANCE.fullCard
									: "border-border-bright bg-surface-2",

								isMobileDetailHeaderCopy && "flex flex-col",
								isCardInteractive &&
									(isOwnedByAnotherKanbanInstance
										? "cursor-pointer hover:bg-surface-3"
										: "cursor-pointer hover:bg-surface-3 hover:border-border-bright"),
								isHovered &&
									isCardInteractive &&
									(isOwnedByAnotherKanbanInstance ? "bg-surface-3" : "bg-surface-3 border-border-bright"),
							)
				}
				data-task-card-owning-kanban-instance={isOwnedByAnotherKanbanInstance ? "peer" : undefined}
			>
				{isCrossProjectTaskSwitcherRowCopy ||
				historicalSnapshot ||
				isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(card) ? null : (
					<TaskCardCornerStatusIndicatorsFromRuntimeState
						taskConversationSessionActivityObservations={sessionActivityObservations}
						createdAt={card.createdAt}
						isPinned={isPinnedToTaskPinboard}
						pinReason={card.taskPinboardPinReason}
						taskId={card.id}
						workspaceId={taskWorkspaceId ?? null}
						columnId={columnId}
						sessionSummary={runtimeSummary}
					/>
				)}
				<div className={cn(!usesInFlowActionToolbar && "min-w-0 [@media(hover:none),(pointer:coarse)]:pr-11")}>
					{crossProjectTaskSwitcherRowElements?.summaryMetadata ?? (
						<TaskCardSummaryMetadata
							workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
							projectName={
								isCrossProjectTaskSwitcherRowCopy
									? crossProjectTaskSwitcherRowElements?.projectName
									: workspacePath?.replace(/\/+$/, "").split("/").pop()
							}
							task={card}
							snapshot={reviewWorkspaceSnapshot}
							showGitMetadata={!historicalContext && showDirectoryRow}
							gitPollStatus={
								!historicalContext && showWorkspaceStatus && !gitSelection.usesCurrentProjectStreamSnapshot
									? gitPoll?.pollStatus
									: undefined
							}
							timePills={
								<>
									{crossProjectTaskSwitcherRowElements?.promptCacheWarmthPill}
									{elapsedTimePills}
									{estimatedCostPill}
									{resourceUsagePill}
									{shelvedStageLabel}
								</>
							}
						/>
					)}
					<div
						className={cn(
							isCompactRowInFocusViewLeftColumn ? "flex items-start gap-1.5" : "flex items-start gap-2 pt-0.5",
						)}
						style={isCompactRowInFocusViewLeftColumn ? undefined : { minHeight: 24 }}
					>
						{isBacklogBatchStartSelectable ? (
							<BacklogTaskCardBatchStartSelectionCheckbox
								taskCardKey={backlogBatchStartSelectionKey ?? ""}
								taskCardTitle={card.title}
								className={isCompactRowInFocusViewLeftColumn ? "mt-[3px]" : undefined}
							/>
						) : null}
						{!isCrossProjectTaskSwitcherRowCopy && statusMarker ? (
							<div className={cn("inline-flex items-center", isCompactRowInFocusViewLeftColumn && "mt-[3px]")}>
								{statusMarker}
							</div>
						) : null}
						{agentBadge ? <span className="mt-[3px] inline-flex shrink-0 items-center">{agentBadge}</span> : null}
						<div className={cn("relative min-w-0 flex-1", showTitleEditButton && "group/title")}>
							{isEditingTitle ? (
								<div
									className="space-y-1"
									onBlur={(event) => {
										if (
											!(event.relatedTarget instanceof Node) ||
											!event.currentTarget.contains(event.relatedTarget)
										)
											submitTitle();
									}}
								>
									<textarea
										data-mobile-focus-view-idle-collapse-suspension=""
										ref={titleInputRef}
										aria-label="任务名称"
										value={draftTitle ?? card.title}
										rows={1}
										onChange={(event) => setDraftTitle(event.currentTarget.value)}
										onKeyDown={handleTitleKeyDown}
										onMouseDown={(event) => {
											event.stopPropagation();
										}}
										className="w-full resize-none rounded-md border border-border-focus bg-surface-2 px-2 py-1 text-sm font-medium text-text-primary focus:outline-none [field-sizing:content]"
									/>
									<textarea
										data-mobile-focus-view-idle-collapse-suspension=""
										aria-label="任务副标题"
										value={draftSubtitle ?? card.taskSubtitle ?? ""}
										maxLength={120}
										rows={1}
										placeholder="发现、方案或结果（可选）"
										onChange={(event) => setDraftSubtitle(event.currentTarget.value)}
										onKeyDown={handleTitleKeyDown}
										onMouseDown={(event) => event.stopPropagation()}
										className="w-full resize-none rounded-md border border-border bg-surface-2 px-2 py-1 text-xs text-text-secondary focus:border-border-focus focus:outline-none [field-sizing:content]"
									/>
								</div>
							) : (
								<>
									<p
										data-task-card-title=""
										role={
											isTitleKeyboardEntryOpeningTaskFromCrossProjectTaskSwitcherRow ? "button" : undefined
										}
										tabIndex={isTitleKeyboardEntryOpeningTaskFromCrossProjectTaskSwitcherRow ? 0 : undefined}
										onKeyDown={
											isTitleKeyboardEntryOpeningTaskFromCrossProjectTaskSwitcherRow
												? (event) => {
														if (event.key === "Enter" || event.key === " ") {
															event.preventDefault();
															onClick?.(card);
														}
													}
												: undefined
										}
										className={cn(
											"line-clamp-3 m-0 font-medium",
											isCompactRowInFocusViewLeftColumn ? "text-[13px] leading-snug" : "text-sm",
											isTrashCard && "line-through text-text-tertiary",
											isTitleKeyboardEntryOpeningTaskFromCrossProjectTaskSwitcherRow &&
												"rounded-sm focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent",
										)}
									>
										{displayTitle}
									</p>
									{card.taskSubtitle && card.taskSubtitle !== displayTitle ? (
										<p
											data-task-card-subtitle=""
											title={card.taskSubtitle}
											className={cn(
												"mt-0.5 break-words text-xs text-text-secondary",
												isCompactRowInFocusViewLeftColumn || isCrossProjectTaskSwitcherRowCopy
													? "line-clamp-1"
													: "line-clamp-2",
											)}
										>
											{card.taskSubtitle}
										</p>
									) : null}
								</>
							)}
							{showTitleEditButton &&
							!isCompactRowInFocusViewLeftColumn &&
							!isMobileDetailHeaderCopy &&
							!isRelatedTaskPreviewCopy ? (
								<TaskCardTitleRowHoverActions>
									<Tooltip side="bottom" content={onOpenTaskEditor ? "Edit task" : "Edit title"}>
										<Button
											icon={<Pencil size={12} />}
											variant="ghost"
											size="xs"
											aria-label="Edit task title"
											onMouseDown={stopEvent}
											onClick={(event) => {
												stopEvent(event);
												if (onOpenTaskEditor) {
													onOpenTaskEditor(card);
													return;
												}
												beginTitleEdit();
											}}
										/>
									</Tooltip>
								</TaskCardTitleRowHoverActions>
							) : null}
						</div>
					</div>
				</div>
				<TaskCardActionToolbar
					sourceCardAnchorElementRef={taskStickers.cardElementRef}
					isSourceCardInteractionActive={isHoverPresentationShown || taskStickers.open}
					isCompactTaskRow={isCrossProjectTaskSwitcherRowCopy || isCompactRowInFocusViewLeftColumn}
					actionToolbarRightInsetPx={isCrossProjectTaskSwitcherRowCopy ? 4 : 0}
					usesDocumentFlowActionToolbar={usesInFlowActionToolbar}
				>
					{showTitleEditButton &&
					(isCompactRowInFocusViewLeftColumn || isMobileDetailHeaderCopy || isRelatedTaskPreviewCopy) ? (
						<Tooltip side="bottom" content={onOpenTaskEditor ? "Edit task" : "Edit title"}>
							<Button
								icon={<Pencil size={12} />}
								variant="ghost"
								size="xs"
								aria-label="Edit task title"
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									if (onOpenTaskEditor) onOpenTaskEditor(card);
									else {
										beginTitleEdit();
									}
								}}
							/>
						</Tooltip>
					) : null}

					<ClaimTaskToThisInstanceToolbarButton
						card={card}
						workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
						readOnly={Boolean(historicalContext)}
					/>
					{onSetTaskShelvingState ? (
						<Tooltip side="bottom" content={card.taskShelvingState?.isShelved ? "取消搁置" : "搁置任务"}>
							<Button
								variant="status-cyan"
								size="xs"
								icon={card.taskShelvingState?.isShelved ? <ArchiveRestore size={12} /> : <Archive size={12} />}
								aria-label={card.taskShelvingState?.isShelved ? "取消搁置" : "搁置任务"}
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									onSetTaskShelvingState(card.id, !card.taskShelvingState?.isShelved);
								}}
							/>
						</Tooltip>
					) : null}
					{onSetTaskInitiative && (availableInitiatives.length > 0 || currentInitiativeIsMissing) ? (
						<select
							aria-label="Task initiative"
							title="Assign task to initiative"
							value={card.taskInitiativeId ?? ""}
							onPointerDown={stopEvent}
							onMouseDown={stopEvent}
							onClick={stopEvent}
							onChange={(event) => onSetTaskInitiative(card.id, event.currentTarget.value || null)}
							className="h-7 max-w-24 cursor-pointer truncate rounded-md border-none bg-transparent text-[11px] text-text-secondary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
						>
							<option value="">No initiative</option>
							{currentInitiativeIsMissing ? (
								<option value={card.taskInitiativeId}>Unavailable initiative (current)</option>
							) : null}
							{availableInitiatives.map((initiative) => (
								<option key={initiative.initiativeId} value={initiative.initiativeId}>
									{initiative.title}
									{initiative.archivedAt !== null ? " · Archived" : ""}
								</option>
							))}
						</select>
					) : null}
					{taskPinboardToggle ? (
						<Tooltip side="bottom" content={taskPinboardToggle.tooltip}>
							<Button
								icon={taskPinboardToggle.isPinned ? <PinOff size={12} /> : <Pin size={12} />}
								variant="ghost"
								size="xs"
								className={taskPinboardToggle.isPinned ? "text-accent" : undefined}
								aria-label={taskPinboardToggle.ariaLabel}
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									taskPinboardToggle.activate();
								}}
							/>
						</Tooltip>
					) : null}
					{!taskStickers.readOnly ? (
						<Tooltip content={"添加便签"}>
							<Button
								aria-label="添加便签"
								variant="ghost"
								size="xs"
								icon={<StickyNote size={12} />}
								onMouseDown={stopEvent}
								onPointerDown={(event) => event.stopPropagation()}
								onClick={(event) => {
									stopEvent(event);
									taskStickers.startNew(
										event.currentTarget,
										resolveTaskStickerOverlayExplicitActivationSource(event),
									);
								}}
							/>
						</Tooltip>
					) : null}
					{taskCommentsDialog && taskCommentsWorkspaceId && !historicalContext ? (
						<Tooltip content={"任务评论"}>
							<Button
								aria-label="任务评论"
								variant="ghost"
								size="xs"
								icon={<MessagesSquare size={12} />}
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									taskCommentsDialog.openTaskComments(
										taskCommentsWorkspaceId,
										card.id,
										card.createdAt,
										event.currentTarget,
									);
								}}
							/>
						</Tooltip>
					) : null}
					{historicalContext ? (
						<Tooltip side="bottom" content={"查看完整 Prompt"}>
							<Button
								icon={<FileText size={12} />}
								variant="ghost"
								size="xs"
								aria-label="查看完整 Prompt"
								className="min-h-11 min-w-11 sm:min-h-7 sm:min-w-7"
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									event.currentTarget.focus({ preventScroll: true });
									historicalContext.onOpenHistoricalPrompt();
								}}
							/>
						</Tooltip>
					) : (
						<PrimaryActionButtonWithAdditionalActionMenu
							open={openedQuickActionMenu === "prompt"}
							onOpenChange={(open) =>
								setOpenedQuickActionMenu((current) => (open ? "prompt" : current === "prompt" ? null : current))
							}
							icon={<FileText size={12} />}
							touchAdditionalActionTrigger="long_press_primary_button"
							primaryLabel="查看原始 Prompt"
							primaryAccessibleLabel="View original prompt"
							onPrimaryAction={(trigger) => {
								trigger.focus({ preventScroll: true });
								setIsPromptViewerOpen(true);
							}}
							additionalAction={{
								label: "复制原始 Prompt",
								icon: <Copy size={14} />,
								onSelect: () => {
									void writeTextToSystemClipboardWithInsecureContextFallback(card.prompt)
										.then(() => {
											showAppToast({ intent: "success", message: "已复制原始 Prompt", timeout: 2000 });
										})
										.catch(() => notifyError("无法复制原始 Prompt，请打开查看后手动复制。"));
								},
							}}
						/>
					)}
					{/* 「In Progress 但从没真正起过会话」包括运行时 attach 时造的占位 summary：启动前段失败（如建 worktree
					    时锁等待超时）后卡片上留下的正是它，不认它的话这张卡在看板上就没有任何重试入口。
					    但占位形状也可能是硬中断后退化的老会话，所以占位时只在有**正面证据**（任务 worktree 不存在、
					    卡片也没有启动记录）时才给「以原 prompt 重新启动」；说不清的交给详情面板把两种出路都摆出来。 */}
					{(columnId === "backlog" && onStart) ||
					((columnId === "in_progress" ||
						((columnId === "review" || columnId === "validation") &&
							isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation(card))) &&
						(sessionSummary == null ||
							(isNeverStartedPlaceholderTaskSessionSummary(sessionSummary) &&
								taskAgentSessionLaunchHistoryEvidence === "never_launched")) &&
						onStart) ? (
						<Tooltip side="bottom" content={columnId === "in_progress" ? "Retry task start" : "Start task"}>
							<Button
								icon={<Play size={12} />}
								variant="ghost"
								size="xs"
								aria-label={columnId === "in_progress" ? "Retry task start" : "Start task"}
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									onStart?.(card.id);
								}}
							/>
						</Tooltip>
					) : null}
					{columnId === "review" && !card.taskShelvingState?.isShelved ? (
						<Tooltip side="bottom" content={"Move to validation"}>
							<Button
								icon={isMoveToValidationLoading ? <Spinner size={12} /> : <ClipboardCheck size={12} />}
								variant="status-gold"
								size="xs"
								disabled={isMoveToValidationLoading}
								aria-label="Move task to validation"
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									onMoveToValidation?.(card.id);
								}}
							/>
						</Tooltip>
					) : null}
					{/* 仅终端 agent（claude/codex…，排除进程内 Cline SDK 与无会话）的 In Progress 卡：手动翻入 Review。
					    用于会话卡死/空闲（Stop hook 未触发、进程未退）拖不进 Review 列、被反复打回的兜底。 */}
					{columnId === "in_progress" &&
					!card.taskShelvingState?.isShelved &&
					sessionSummary?.agentId != null &&
					!isRuntimeAgentSessionSummaryRenderedAsConversationPanel(sessionSummary) ? (
						<Tooltip side="bottom" content={"Move to review"}>
							<Button
								icon={isMoveToReviewLoading ? <Spinner size={12} /> : <Eye size={12} />}
								variant="status-purple"
								size="xs"
								disabled={isMoveToReviewLoading}
								aria-label="Move task to review"
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									onMoveToReview?.(card.id);
								}}
							/>
						</Tooltip>
					) : null}
					{/* Validation 卡撤回到 Review（撤销「移入 Validation」这一步，不动会话）。 */}
					{columnId === "validation" && !card.taskShelvingState?.isShelved && onMoveToReview ? (
						<Tooltip side="bottom" content={"Move back to review"}>
							<Button
								icon={isMoveToReviewLoading ? <Spinner size={12} /> : <Undo2 size={12} />}
								variant="status-purple"
								size="xs"
								disabled={isMoveToReviewLoading}
								aria-label="Move task back to review"
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									onMoveToReview(card.id);
								}}
							/>
						</Tooltip>
					) : null}
					{!card.taskShelvingState?.isShelved && (columnId === "review" || columnId === "validation") ? (
						<PrimaryActionButtonWithAdditionalActionMenu
							open={openedQuickActionMenu === "done"}
							onOpenChange={(open) =>
								setOpenedQuickActionMenu((current) => (open ? "done" : current === "done" ? null : current))
							}
							icon={isMoveToTrashLoading ? <Spinner size={12} /> : <CheckCheck size={12} />}
							touchAdditionalActionTrigger="long_press_primary_button"
							variant="status-green"
							primaryLabel="结案"
							primaryAccessibleLabel="结案任务"
							disabled={isMoveToTrashLoading || !onMoveToTrash}
							onPrimaryAction={() => onMoveToTrash?.(card.id)}
							additionalAction={{
								label: "添加评论并结案…",
								icon: <MessagesSquare size={14} />,
								onSelect: () => onMoveToTrash?.(card.id, { requestTaskCommentBeforeMovingIntoDone: true }),
							}}
						/>
					) : null}
					{columnId === "trash" && !card.taskShelvingState?.isShelved && Boolean(onRestoreFromTrash) ? (
						<Tooltip
							side="bottom"
							content={
								<>
									重新打开已结案任务
									<br />
									复用原工作树；已清理时从归档恢复
								</>
							}
						>
							<Button
								icon={<RotateCcw size={12} />}
								variant="ghost"
								size="xs"
								aria-label="重新打开已结案任务"
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									onRestoreFromTrash?.(card.id);
								}}
							/>
						</Tooltip>
					) : null}
					{onDeleteTask ? (
						<Tooltip side="bottom" content={"Delete permanently"}>
							<Button
								icon={<Trash2 size={12} />}
								variant="danger"
								size="xs"
								aria-label="Delete task permanently"
								onMouseDown={stopEvent}
								onClick={(event) => {
									event.stopPropagation();
									onDeleteTask(card.id);
								}}
							/>
						</Tooltip>
					) : null}
					{showDirectoryCopyButton ? (
						<span data-task-directory-copy-actions="" className="inline-flex">
							{directoryCopyButton}
						</span>
					) : null}
					{crossProjectTaskSwitcherRowElements?.inListExpansionToggle}
				</TaskCardActionToolbar>
				{isPromptViewerOpen ? (
					<TaskOriginalPromptDialog open card={card} onClose={() => setIsPromptViewerOpen(false)} />
				) : null}
				<div
					data-task-card-status-notices=""
					className="flex flex-wrap items-center gap-1 text-[10px] empty:hidden [&:not(:empty)]:mt-1"
				>
					{historicalContext ? null : (
						<TaskMessageDraftBadge
							workspaceId={owningWorkspaceIdOfTaskCard}
							taskId={card.id}
							taskCreatedAtEpochMs={card.createdAt}
						/>
					)}
					{crossProjectTaskSwitcherRowElements?.statusNotices}
					{notice ? <TaskInterruptionNotice entryInProject={notice} /> : null}
					{submissionStatusNotices}
					{machineWaitingBadges.map(({ machineWaitingBadgeKey, machineWaitingBadgeElement }) => (
						<span key={machineWaitingBadgeKey} className="inline-flex min-w-0">
							{machineWaitingBadgeElement}
						</span>
					))}
					<AutomaticAgentFailureContinuationNotice
						summary={runtimeSummary}
						workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
						executionForbidden={isTrashCard || !!card.taskShelvingState?.isShelved}
					/>
					<TaskCardPeerInstanceOwnershipTransferNotice
						card={card}
						workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
						readOnly={Boolean(historicalContext)}
					/>
				</div>
				<div data-task-card-expandable-details="" className="contents">
					{isCrossProjectTaskSwitcherRowCopy && columnId === "backlog" ? (
						<BacklogTaskCreationTime createdAt={card.createdAt} />
					) : null}
					{historicalSnapshot ? (
						<div
							className="mt-1 flex flex-col gap-1 text-xs text-text-secondary"
							data-permanently-deleted-task-card=""
						>
							<div className="flex flex-wrap items-center gap-2">
								<span
									className="min-w-0 break-words"
									title={historicalSnapshot.workspaceRepositoryPath ?? undefined}
								>
									{historicalContext?.historicalProjectName ?? historicalSnapshot.kanbanBoardCard.workspaceId}
								</span>
								<span className="font-mono">{card.id}</span>
								<span>已永久删除</span>
								<time
									className="min-w-0 break-words"
									dateTime={new Date(historicalSnapshot.permanentlyRemovedFromBoardAt).toISOString()}
									title={new Date(historicalSnapshot.permanentlyRemovedFromBoardAt).toString()}
								>
									{new Date(historicalSnapshot.permanentlyRemovedFromBoardAt).toLocaleString()}
								</time>
							</div>
							{historicalSnapshot.promptPreview !== null ? (
								<p className="m-0 line-clamp-3 whitespace-pre-wrap break-words">
									{historicalSnapshot.promptPreview || "删除前 Prompt 为空"}
								</p>
							) : (
								<p className="m-0">删除前 Prompt 未留存或正文不可用，可查看其他版本。</p>
							)}
							{historicalSnapshot.matchedPromptVersions.includes("at_creation") ? (
								<span>命中创建时 Prompt</span>
							) : null}
						</div>
					) : null}
					{card.taskDescription &&
					card.taskDescription.trim() !== card.taskSubtitle &&
					card.taskDescription.trim() !== displayTitle ? (
						<p className="mt-1 line-clamp-2 break-words text-xs text-text-secondary" title={card.taskDescription}>
							{card.taskDescription}
						</p>
					) : null}
					<AgentWorkProgress summary={sessionSummary} />
					{!historicalSnapshot && (columnId === "backlog" || card.backlogTaskStartReadinessReview) && (
						<BacklogTaskStartReadinessReviewNotice
							key={`${taskCommentsWorkspaceId}:${card.id}:${card.createdAt}`}
							card={card}
							workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
							canStart={columnId === "backlog" && Boolean(onStart) && !card.taskShelvingState?.isShelved}
						/>
					)}
					<TaskExternalWorkflowRunReference
						card={card}
						workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
					/>
					{sessionActivity ? (
						<div
							data-task-card-session-activity=""
							className={cn("flex gap-1.5 items-start", isCompactRowInFocusViewLeftColumn ? "mt-1" : "mt-[6px]")}
							style={{
								color: isTrashCard ? SESSION_ACTIVITY_COLOR.muted : undefined,
							}}
						>
							<span
								className="inline-block shrink-0 rounded-full"
								data-session-activity-dot-breathing-on-shared-fine-clock={
									sessionActivityDotBreathingOpacity !== undefined ? "true" : undefined
								}
								title={
									!isTrashCard && isExitedAwaiting
										? (interruption?.label ?? "Agent process exited — still awaiting your review")
										: isAgentRecentlyActive
											? "近期有效活动（不能推断模型是否正在计算）"
											: undefined
								}
								style={{
									width: 6,
									height: 6,
									// exited（进程已退）：空心环（transparent 底 + 同色描边，box-sizing:border-box 下留中空）；
									// 否则实心点。trash 卡一律 muted 实心、不参与 exited 区分。
									backgroundColor:
										isTrashCard || isExitedAwaiting
											? isTrashCard
												? SESSION_ACTIVITY_COLOR.muted
												: "transparent"
											: activityDotColor,
									border: !isTrashCard && isExitedAwaiting ? `1.5px solid ${activityDotColor}` : undefined,
									marginTop: 4,
									opacity: sessionActivityDotBreathingOpacity,
								}}
							/>
							<div className="min-w-0 flex-1">
								<p className="m-0 font-mono break-words line-clamp-2" style={{ fontSize: 12 }}>
									{sessionActivity.text}
								</p>
							</div>
						</div>
					) : null}
					{crossProjectTaskSwitcherRowElements?.summaryMetadata ? (
						<div
							data-task-card-expanded-resource-usage=""
							className="flex flex-wrap items-center gap-1 empty:hidden [&:not(:empty)]:mt-1"
						>
							{resourceUsagePill}
						</div>
					) : null}
					<TaskClosureSummaryAndHistory
						card={card}
						workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
						isClosed={isTrashCard}
					/>
				</div>
			</div>
			{!historicalContext ? (
				<TaskCardSideAttachments
					id={sideAttachmentsId}
					cardElementRef={taskStickers.cardElementRef}
					isCardActive={isHoverPresentationShown || isPromptViewerOpen}
				>
					{taskLongRunningProgressPreviewShortcut}
					{postDeployVerificationEntryNavigationShortcut}
					{relatedTasksPreviewShortcut}
				</TaskCardSideAttachments>
			) : null}
			<TaskCardStickers controller={taskStickers} />
		</div>
	);

	return cardShell;
});
