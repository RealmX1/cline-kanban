import type {
	DraggableProvidedDraggableProps,
	DraggableProvidedDragHandleProps,
	DraggableStyle,
} from "@hello-pangea/dnd";
import {
	getRuntimeAgentCatalogEntry,
	isRuntimeAgentSessionSummaryRenderedAsConversationPanel,
} from "@runtime-agent-catalog";
import { collectTaskConversationSessionActivityObservations } from "@runtime-agent-conversation-activity-observation";
import {
	deriveSessionRecentEffectiveActivityDisplayLiveness,
	isNeverStartedPlaceholderTaskSessionSummary,
	isParkedAwaitingDispatchedBackgroundWork,
	resolveSessionFacets,
} from "@runtime-session-activity";
import { buildTaskWorktreeDisplayPath } from "@runtime-task-worktree-path";
import {
	AlertCircle,
	AlertTriangle,
	Archive,
	ArchiveRestore,
	Check,
	ChevronDown,
	ChevronUp,
	ClipboardCheck,
	Copy,
	Eye,
	FileText,
	Hourglass,
	ListOrdered,
	MessagesSquare,
	Pencil,
	Pin,
	PinOff,
	Play,
	RotateCcw,
	StickyNote,
	Trash2,
} from "lucide-react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { memo, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AgentWorkProgress } from "@/components/agent-work-progress";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { AutomaticAgentFailureContinuationNotice } from "@/components/automatic-agent-failure-continuation-notice";
import {
	BacklogTaskCardBatchStartSelectionCheckbox,
	isBacklogTaskCardBatchStartSelectionModifierClick,
	useBacklogTaskCardBatchStartSelectionStateOfCard,
	useToggleBacklogTaskCardBatchStartSelection,
} from "@/components/backlog-task-card-batch-start-selection";
import { BacklogTaskDescriptionLastUpdatedPill } from "@/components/backlog-task-description-last-updated-pill";
import { BacklogTaskStartReadinessReviewNotice } from "@/components/backlog-task-start-readiness-review";
import {
	TASK_CARD_SURFACE_TONE_CLASS_NAMES_ON_ANOTHER_KANBAN_INSTANCE,
	useIsTaskOwnedByAnotherKanbanInstance,
} from "@/components/kanban-instance-device-label";
import {
	ClaimTaskToThisInstanceToolbarButton,
	TaskCardPeerInstanceOwnershipTransferNotice,
} from "@/components/peer-task-claim/task-card-peer-instance-ownership-transfer-notice";
import { PostDeployVerificationEntryNavigationButton } from "@/components/post-deploy-verification/post-deploy-verification-entry-navigation-button";
import { boardTaskCardAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import { PrimaryActionButtonWithAdditionalActionMenu } from "@/components/primary-action-button-with-additional-action-menu";
import { TaskActivityElapsedTimePills } from "@/components/task-activity-elapsed-time-pills";
import { TaskCardActionToolbar } from "@/components/task-card-action-toolbar";
import { useTaskCardBodyVisualDensity } from "@/components/task-card-body-visual-density-context";
import { TaskCardCornerStatusIndicatorsFromRuntimeState } from "@/components/task-card-corner-status-indicators-from-runtime-state";
import { TaskCardResourceUsagePill } from "@/components/task-card-resource-usage-pill";
import { TaskCardSideAttachments } from "@/components/task-card-side-attachments";
import { TaskCardStickers } from "@/components/task-card-stickers";
import { TaskCardSummaryMetadata } from "@/components/task-card-summary-metadata";
import { TaskClosureSummaryAndHistory } from "@/components/task-closure-summary-and-history";
import { useTaskCommentsDialog } from "@/components/task-comments-dialog-provider";
import { TaskExternalWorkflowRunReference } from "@/components/task-external-workflow-run-reference";
import { TaskOriginalPromptDialog } from "@/components/task-original-prompt-dialog";
import { TaskPromptSubmissionAcceptanceNotice } from "@/components/task-prompt-submission-acceptance-notice";
import { TaskRelatedTasksPreviewButton } from "@/components/task-related-tasks-preview-button";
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
import { summarizeQueuedTaskPromptDeliveryCountIndicator } from "@/runtime/queued-task-prompt-delivery-status-wording";
import type {
	PermanentlyDeletedTaskCardEntry,
	RuntimeAgentId,
	RuntimeTaskConversationSessionActivityObservation,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import {
	isCompactTaskRowExpandedInSession,
	setCompactTaskRowExpandedInSession,
} from "@/stores/compact-task-row-expansion-session";
import { useCrossProjectTaskWorktreeGitMetadataSnapshotValue } from "@/stores/cross-project-task-worktree-git-metadata-store";
import { useQueuedTaskPromptDeliveryProjectionsForTask } from "@/stores/queued-task-prompt-delivery-projection-store";
import { useTaskWorkspaceInfoValue, useTaskWorkspaceSnapshotValue } from "@/stores/workspace-metadata-store";
import { describeTerminalDeliveryContention } from "@/terminal/terminal-delivery-contention-notice";
import type { BoardCard as BoardCardModel, BoardColumnId, ReviewTaskWorkspaceSnapshot } from "@/types";
import { getTaskAutoReviewCancelButtonLabel } from "@/types";
import type { TaskCardMoveIntoDoneRequestHandler } from "@/types/task-card-move-into-done-request";
import { isKeyboardEventEmittedDuringImeComposition } from "@/utils/keyboard-event-ime-composition-detection";
import { formatPathForDisplay } from "@/utils/path-display";
import { resolveTaskAgentSessionLaunchHistoryEvidence } from "@/utils/task-agent-session-launch-history-evidence";
import { normalizePromptForDisplay, truncateTaskPromptLabel } from "@/utils/task-prompt";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";
import { getAgentVisual } from "./agent-visual";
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
	onSaveTitle?: (taskId: string, title: string) => void;
	onOpenTaskEditor?: (card: BoardCardModel) => void;
	onCancelAutomaticAction?: (taskId: string) => void;
	// Task Pinboard（置顶板）：请求置顶（由上层弹原因对话框，确认后才真正写盘）与直接取消置顶。
	onRequestPinToTaskPinboard?: (taskId: string) => void;
	onUnpinFromTaskPinboard?: (taskId: string) => void;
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
 * 注入式 DnD 绑定。由 `BoardCard` 从 `@hello-pangea/dnd` 的 `provided`/`snapshot`
 * 装配后下传；`TaskCardBody` 自身不引用 `<Draggable>`，因此可被各种无 DnD 的副本渲染角色复用。
 */
export interface TaskCardBodyDragBindings {
	innerRef: (element?: HTMLElement | null) => void;
	draggableProps: DraggableProvidedDraggableProps;
	dragHandleProps: DraggableProvidedDragHandleProps | null;
	isDragging: boolean;
	draggableStyle?: DraggableStyle;
}

/**
 * 同一张任务卡在界面上可能同时存在多份 DOM，本枚举声明「这一份是哪一份」。
 *
 * 只有 `canonical_card_in_its_stage_list` 那一份携带 `data-task-id` / `data-verification-anchor`
 * 并绑定 DnD。这不是风格偏好而是硬约束：程序化拖动、Focus View 居中滚动、sticky 几何测量、
 * Post-Deploy Verification 高亮全都以「`data-task-id` 全局唯一」为前提。
 */
export type TaskCardBodyRenderRole =
	// 本体：卡片在它自己所属 stage 列表里的那一份，唯一可拖、唯一持有 DOM 身份。
	| "canonical_card_in_its_stage_list"
	// Focus View：焦点卡滚出视野时，跟着 sticky stage 卡头一起留在视野里的那份只读副本。
	// 纯为「别让我正在看的任务跑出屏幕」而存在，因此关掉全部卡级指针交互，只留 hover 动作组。
	| "focused_card_copy_under_sticky_stage_header"
	// All projects 左栏的当前任务副本：分组外保底展示或上下沿 Sticky，无本体 DOM 身份与卡级导航。
	| "focused_task_card_copy_in_cross_project_task_switcher"
	// 手机详情顶部的当前任务副本：完整元数据、常驻触控动作，不拖拽、不持有本体 DOM 身份、不点击跳转。
	| "focused_task_card_copy_in_mobile_detail_header"
	// Task Pinboard：被置顶的卡片在置顶板里的分身。除不可拖、不持有 DOM 身份外，
	// 交互与本体一致（单击进详情、双击改标题、全部动作按钮）。
	| "pinned_card_copy_in_task_pinboard"
	// All projects 切换面板里原地展开的一行（hover 展开 / 固定展开，可以是任何项目的卡）。同置顶板分身：不可拖、
	// 不持有 DOM 身份，动作按钮与本体一致；不显示置顶板专属的 stage 标签与原因行。单击与点那一行的精简行
	// 同一结果（面板的主动作是切换任务）：不延迟、不接双击改标题（铅笔照旧可改），Done 也能点开。
	| "expanded_card_copy_in_cross_project_task_switcher_row"
	// Post-Deploy Verification 面板里一个任务条目的上半部分（下半部分的核对清单由条目 wrapper 自己渲染）。
	// 不可拖；`data-task-id` 与 verification 锚点留在 wrapper 上（wrapper 挂 `verification-panel-task:<taskId>`），
	// 卡体副本一律不输出。其余交互与置顶板分身一致、即与本体一致：单击进详情（会跳转的列延迟单击留出双击窗口）、
	// 双击改标题、全部动作按钮（结案 等动作照样经看板同一组 handler，因而同样过 PDV 门禁）；Done 卡也可点开。
	// 不显示置顶板专属的 stage 标签与原因行——所在列由 wrapper 的徽标表达。
	| "task_card_copy_in_post_deploy_verification_panel_entry"
	// 关联列表旁的完整可操作副本：无本体身份、无拖拽，也不递归打开关联预览。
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
	/** 启动准备与恢复提示放在标题下，与其他状态共用提示区。 */
	agentStartupProgressStatusNotice?: ReactNode;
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
}

/**
 * 任务卡的纯展示卡体（卡壳 + 内层可视卡 + 全部展示态/交互）。
 *
 * 各渲染角色见 `TaskCardBodyRenderRole`；本组件对角色差异的处理全部收敛在下方那组派生布尔里，
 * 各处 JSX 只读布尔、不再重复判角色。
 */
type TaskCardBodyLivePresentationProps = TaskCardBusinessProps & {
	drag?: TaskCardBodyDragBindings | null;
	renderRole?: TaskCardBodyRenderRole;
	compactRowWithExpandableDetails?: boolean;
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
	/** 仅置顶板分身：分身上 stage 标签的展示名，取自该卡真正所在 board 列的 `title`（trash 即 "已结案"）。 */
	stageDisplayNameForTaskPinboardCopy?: string;
	/** 仅置顶板分身：点 stage 标签跳回原 stage 里的本体卡并高亮。 */
	onNavigateToCanonicalCardInItsStage?: (taskId: string) => void;
	/** 仅置顶板分身：点置顶原因行编辑原因。 */
	onEditTaskPinboardPinReason?: (taskId: string) => void;
	/** 仅 All projects 切换面板的行副本，见 TaskCardBodyCrossProjectTaskSwitcherRowElements。其他角色下忽略。 */
	crossProjectTaskSwitcherRowElementsMergedIntoCardCopy?: TaskCardBodyCrossProjectTaskSwitcherRowElements | null;
	/**
	 * 本体在 DOM 上的身份键，缺省是 card.id。同源项目合成看板里其他设备的卡（兄弟卡）任务号可能与本机的卡相同，
	 * 用合成后的复合 ID 输出 `data-task-id`，保住全局唯一；这样的卡不输出 PDV 锚点（锚点只指向当前项目的卡）。
	 */
	canonicalDomIdentityTaskKey?: string;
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
		onCancelAutomaticAction,
		onRequestPinToTaskPinboard,
		onUnpinFromTaskPinboard,
		onSetTaskShelvingState,
		isMoveToTrashLoading = false,
		isMoveToValidationLoading = false,
		isMoveToReviewLoading = false,
		workspacePath,
		resolveTaskWorkspaceAbsoluteDirectoryPath,
		defaultAgentId = null,
		drag = null,
		renderRole = "canonical_card_in_its_stage_list",
		compactRowWithExpandableDetails = false,
		stageDisplayNameForTaskPinboardCopy,
		onNavigateToCanonicalCardInItsStage,
		onEditTaskPinboardPinReason,
		taskCardOwnedByOtherProjectWorkspaceId = null,
		taskCardWorkspaceIdForCrossProjectGitMetadataPolling = null,
		relatedTaskPreviewWorktreeGitMetadataSnapshot = null,
		crossProjectTaskSwitcherRowElementsMergedIntoCardCopy = null,
		canonicalDomIdentityTaskKey,
	} = presentation;

	const visualDensity = useTaskCardBodyVisualDensity();
	const isCompactRowInFocusViewLeftColumn =
		compactRowWithExpandableDetails || visualDensity === "compact_row_in_focus_view_left_column";
	const isRelatedTaskPreviewCopy = renderRole === "task_card_copy_in_related_task_preview";
	const sideAttachmentsId = useId();
	const [isHovered, setIsHovered] = useState(false);
	const [isPromptViewerOpen, setIsPromptViewerOpen] = useState(false);
	const [isEditingTitle, setIsEditingTitle] = useState(false);
	const [draftTitle, setDraftTitle] = useState(card.title);
	const titleInputRef = useRef<HTMLTextAreaElement | null>(null);
	const titleEditCancelledRef = useRef(false);
	const isTaskCardOwnedByOtherProject = historicalSnapshot != null || taskCardOwnedByOtherProjectWorkspaceId !== null;
	const taskCommentsDialog = useTaskCommentsDialog();
	const taskCommentsWorkspaceId =
		taskCardOwnedByOtherProjectWorkspaceId ??
		taskCardWorkspaceIdForCrossProjectGitMetadataPolling ??
		taskCommentsDialog?.currentWorkspaceId;
	const taskWorkspaceId =
		taskCardOwnedByOtherProjectWorkspaceId ?? taskCardWorkspaceIdForCrossProjectGitMetadataPolling;
	const compactTaskRowIdentity = JSON.stringify([
		renderRole,
		taskCommentsWorkspaceId ?? workspacePath ?? null,
		card.id,
		card.createdAt,
		compactRowWithExpandableDetails,
	]);
	const [, refreshCompactTaskRowExpansion] = useReducer((revision: number) => revision + 1, 0);
	const isCompactTaskRowExpanded = isCompactTaskRowExpandedInSession(compactTaskRowIdentity);
	const isCompactTaskRowCollapsed = compactRowWithExpandableDetails && !isCompactTaskRowExpanded;
	const usesIdentityBoundRelatedTaskPreviewGitMetadata = renderRole === "task_card_copy_in_related_task_preview";
	const currentProjectReviewWorkspaceSnapshot = useTaskWorkspaceSnapshotValue(
		isTaskCardOwnedByOtherProject || usesIdentityBoundRelatedTaskPreviewGitMetadata ? null : card.id,
	);
	const polledReviewWorkspaceSnapshot = useCrossProjectTaskWorktreeGitMetadataSnapshotValue(
		taskWorkspaceId ?? "",
		card.id,
		!usesIdentityBoundRelatedTaskPreviewGitMetadata &&
			taskWorkspaceId != null &&
			(isTaskCardOwnedByOtherProject || currentProjectReviewWorkspaceSnapshot == null),
	);
	const reviewWorkspaceSnapshot = usesIdentityBoundRelatedTaskPreviewGitMetadata
		? relatedTaskPreviewWorktreeGitMetadataSnapshot
		: isTaskCardOwnedByOtherProject
			? polledReviewWorkspaceSnapshot
			: (currentProjectReviewWorkspaceSnapshot ?? polledReviewWorkspaceSnapshot);
	const taskWorkspaceInfo = useTaskWorkspaceInfoValue(isTaskCardOwnedByOtherProject ? null : card.id, card.baseRef);
	const taskAgentSessionLaunchHistoryEvidence = resolveTaskAgentSessionLaunchHistoryEvidence({
		mostRecentlyLaunchedAgentSessionAgentId: card.mostRecentlyLaunchedAgentSessionAgentId,
		taskWorktreeExists: taskWorkspaceInfo?.exists,
	});
	const [openedQuickActionMenu, setOpenedQuickActionMenu] = useState<"done" | "prompt" | null>(null);
	const isTrashCard = columnId === "trash";
	// 只有本体持有 DOM 身份（data-task-id / data-verification-anchor）与 DnD 绑定，见 TaskCardBodyRenderRole。
	const emitsCanonicalDomIdentity = renderRole === "canonical_card_in_its_stage_list";
	// 多选发起（只在各 Stage 列表里的本体卡上）：选择键与 DOM 身份一致（合成看板里其他设备的卡是复合 ID）。
	const backlogBatchStartSelectionKey = canonicalDomIdentityTaskKey ?? card.id;
	const backlogBatchStartSelectionStateOfCard =
		useBacklogTaskCardBatchStartSelectionStateOfCard(backlogBatchStartSelectionKey);
	const toggleBacklogTaskCardBatchStartSelection = useToggleBacklogTaskCardBatchStartSelection();
	const isBacklogBatchStartSelectable =
		emitsCanonicalDomIdentity && columnId === "backlog" && backlogBatchStartSelectionStateOfCard.isSelectable;
	// sticky 卡头副本纯为「别让焦点卡跑出屏幕」而存在，是只读镜像：卡级指针交互一律关闭。
	const isPassiveFocusedTaskCardCopy =
		renderRole === "focused_card_copy_under_sticky_stage_header" ||
		renderRole === "focused_task_card_copy_in_cross_project_task_switcher";
	const isMobileDetailHeaderCopy = renderRole === "focused_task_card_copy_in_mobile_detail_header";
	// 置顶板分身专属的 stage 标签 / 原因行只认这一个角色；PDV 面板条目副本（task_card_copy_in_post_deploy_verification_panel_entry）
	// 在下面每个派生布尔里都落在与置顶板分身相同的一侧：不可拖、无 DOM 身份、可单击 / 双击。
	const isTaskPinboardCopy = renderRole === "pinned_card_copy_in_task_pinboard";
	// All projects 切换面板的行副本：单击必须与点精简行同一结果（见 TaskCardBodyRenderRole），Done 卡也能点开。
	const usesInFlowActionToolbar =
		compactRowWithExpandableDetails || isMobileDetailHeaderCopy || isRelatedTaskPreviewCopy;
	const isCrossProjectTaskSwitcherRowCopy = renderRole === "expanded_card_copy_in_cross_project_task_switcher_row";
	const crossProjectTaskSwitcherRowElements = isCrossProjectTaskSwitcherRowCopy
		? crossProjectTaskSwitcherRowElementsMergedIntoCardCopy
		: null;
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
	const cardDragBindings = isMobileDetailHeaderCopy || isRelatedTaskPreviewCopy ? null : drag;
	const isDragging = cardDragBindings?.isDragging ?? false;
	// 卡所属的项目：设备标注、贴纸与卡面虚线（其他设备的卡）都按它取。
	const owningWorkspaceIdOfTaskCard =
		historicalSnapshot?.kanbanBoardCard.workspaceId ?? taskWorkspaceId ?? taskCommentsWorkspaceId ?? null;
	const isOwnedByAnotherKanbanInstance = useIsTaskOwnedByAnotherKanbanInstance(owningWorkspaceIdOfTaskCard);
	const taskStickers = useTaskCardStickers({
		card,
		workspaceId: owningWorkspaceIdOfTaskCard,
		readOnly: Boolean(historicalContext),
		isDragging: Boolean(cardDragBindings?.isDragging),
	});

	const rawSessionActivity = useMemo(() => deriveCardSessionActivity(sessionSummary), [sessionSummary]);
	const lastSessionActivityRef = useRef<CardSessionActivity | null>(null);
	const lastSessionActivityCardIdRef = useRef<string | null>(null);
	if (lastSessionActivityCardIdRef.current !== card.id) {
		lastSessionActivityCardIdRef.current = card.id;
		lastSessionActivityRef.current = null;
	}
	if (rawSessionActivity) {
		lastSessionActivityRef.current = rawSessionActivity;
	}
	const sessionActivity = rawSessionActivity ?? lastSessionActivityRef.current;
	// 状态点脉动只表示最近有可信有效活动；静默不代表模型停算或回合结束。
	const sessionFacets = sessionSummary ? resolveSessionFacets(sessionSummary) : null;
	// 已派发后台工作期间保留等待徽标，不以屏幕重绘制造活动脉冲。
	const isParkedAwaitingBackgroundWork = isParkedAwaitingDispatchedBackgroundWork(sessionSummary);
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
		sessionSummary?.terminalDeliveryContention ?? null,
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

	useEffect(() => {
		setDraftTitle(card.title);
		setIsEditingTitle(false);
	}, [card.id, card.title]);

	useEffect(() => {
		if (!isEditingTitle) {
			return;
		}
		window.requestAnimationFrame(() => {
			titleInputRef.current?.focus();
			titleInputRef.current?.select();
		});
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
		const trimmed = draftTitle.trim();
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
			titleInputRef.current?.blur();
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			titleEditCancelledRef.current = true;
			setDraftTitle(card.title);
			setIsEditingTitle(false);
			titleInputRef.current?.blur();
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
	// hover 动作组里那颗按钮：图标表示**动作**（要做什么），至于「这张卡已置顶」的常驻提示走顶部摘要，
	// 因为动作组在非 hover 态是 opacity-0，只靠它的话浏览原 stage 时根本看不出哪张卡被置顶了。
	const taskPinboardToggle = useMemo(() => {
		if (isPinnedToTaskPinboard) {
			if (!onUnpinFromTaskPinboard) {
				return null;
			}
			return {
				isPinned: true,
				tooltip: "Unpin from pinboard",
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
	}, [card.id, isPinnedToTaskPinboard, onRequestPinToTaskPinboard, onUnpinFromTaskPinboard]);
	// 置顶原因行同时是「编辑置顶原因」的唯一入口，所以原因为空时这一行不能整行消失：空原因是受支持的正常置顶
	// 路径（对话框只给一次填写机会、不设门槛）。整行消失后已置顶的分身上就只剩 Unpin，想事后补一句原因只能
	// unpin 再 pin —— 而 re-pin 会刷新 pinnedToTaskPinboardAt，把卡顶到置顶板最前、白白丢掉原有的排序位置。
	// 因此原因为空且接了编辑回调时，该行退化成一个弱化的「Add pin reason」入口；本体卡照旧完全不铺开原因。
	const taskPinboardPinReasonTextOrEmpty = card.taskPinboardPinReason?.trim() ?? "";
	const hasTaskPinboardPinReasonText = taskPinboardPinReasonTextOrEmpty !== "";
	const showsTaskPinboardPinReasonRowOnThisCopy =
		isTaskPinboardCopy && !isEditingTitle && (hasTaskPinboardPinReasonText || onEditTaskPinboardPinReason != null);
	const cancelAutomaticActionLabel =
		!isTrashCard && card.autoReviewEnabled ? getTaskAutoReviewCancelButtonLabel(card.autoReviewMode) : null;
	// 始终显示任务的 effective agent，按运行期同一套优先级解析：
	// 上次运行已锁定（sessionSummary.agentId）?? 任务级覆盖（card.agentId）?? 全局默认（defaultAgentId）
	// 与 src/trpc/runtime-api.ts 的解析顺序一致。
	const effectiveAgentId = sessionSummary?.agentId ?? card.agentId ?? defaultAgentId;
	const agentVisual = getAgentVisual(effectiveAgentId);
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
	const agentBadge = taskAgentSettingsLabel ? (
		<Tooltip content={taskAgentSettingsLabel}>
			<span
				data-agent-badge=""
				role="img"
				aria-label={taskAgentSettingsLabel}
				className="inline-flex shrink-0 items-center"
			>
				<agentVisual.Icon
					size={isCompactRowInFocusViewLeftColumn ? 13 : 12}
					className={cn("shrink-0", isTrashCard ? "text-text-tertiary" : agentVisual.className)}
				/>
			</span>
		</Tooltip>
	) : null;
	const elapsedTimePills = (
		<>
			<TaskActivityElapsedTimePills
				task={{
					...sessionSummary,
					createdAt: card.createdAt,
					turnOwner: sessionFacets?.turnOwner,
					isParkedAwaitingDispatchedBackgroundWork: isParkedAwaitingBackgroundWork,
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
	const submissionStatusNotices = (
		<>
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
	const pinnedMarkerOrTaskPinboardStageLabel = (
		<>
			{card.taskShelvingState?.isShelved ? (
				<span className="text-xs text-text-secondary">{columnId ? resolveBoardColumnTitle(columnId) : ""}</span>
			) : null}
			{!isTaskPinboardCopy && isPinnedToTaskPinboard ? (
				// 置顶板里每张都是置顶的，那边不重复这个标记，改为显示 stage 标签（见下）。
				<>
					<span className="text-text-tertiary">·</span>
					<Tooltip
						content={
							card.taskPinboardPinReason
								? `Pinned to pinboard · ${card.taskPinboardPinReason}`
								: "Pinned to pinboard"
						}
					>
						<span
							data-task-pinboard-pinned-marker=""
							className={cn(
								"inline-flex shrink-0 items-center",
								isTrashCard ? "text-text-tertiary" : "text-accent",
							)}
						>
							<Pin size={8} className="shrink-0" />
						</span>
					</Tooltip>
				</>
			) : null}
			{isTaskPinboardCopy && stageDisplayNameForTaskPinboardCopy ? (
				<>
					<span className="text-text-tertiary">·</span>
					<Tooltip content={`In ${stageDisplayNameForTaskPinboardCopy} · click to reveal the card in its stage`}>
						<button
							type="button"
							data-task-pinboard-stage-label=""
							aria-label={`Reveal this task in ${stageDisplayNameForTaskPinboardCopy}`}
							onMouseDown={stopEvent}
							onClick={(event) => {
								stopEvent(event);
								onNavigateToCanonicalCardInItsStage?.(card.id);
							}}
							className={cn(
								"inline-flex min-w-0 items-center gap-0.5 rounded-full text-[10px] leading-none hover:underline",
								isTrashCard ? "text-text-tertiary" : "text-text-secondary",
							)}
						>
							{columnId ? <ColumnIndicator columnId={columnId} size={8} /> : null}
							<span className="truncate">{stageDisplayNameForTaskPinboardCopy}</span>
						</button>
					</Tooltip>
				</>
			) : null}
		</>
	);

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
					<Hourglass size={machineWaitingBadgeIconSize} className="shrink-0" />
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
	const relatedTasksPreviewShortcut =
		!historicalContext && !isRelatedTaskPreviewCopy ? (
			<TaskRelatedTasksPreviewButton
				workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
				taskId={card.id}
				taskIncarnationCreatedAtEpochMs={card.createdAt}
			/>
		) : null;
	const postDeployVerificationEntryNavigationShortcut = !historicalContext ? (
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
				cardDragBindings?.innerRef(element);
			}}
			aria-owns={!historicalContext ? sideAttachmentsId : undefined}
			{...(cardDragBindings?.draggableProps ?? {})}
			{...(cardDragBindings?.dragHandleProps ?? {})}
			className={cn(
				"kb-board-card-shell group/task-card-shell relative min-w-0",
				isMobileDetailHeaderCopy && "[&_button]:min-h-[44px] [&_button]:min-w-[44px] [&_button_svg]:size-4",
				isRelatedTaskPreviewCopy && "max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11",
			)}
			// 副本一律不输出 data-task-id：保证全局唯一（CSS sticky/scrollIntoView/测试计数依赖此唯一性）。
			data-task-id={emitsCanonicalDomIdentity ? (canonicalDomIdentityTaskKey ?? card.id) : undefined}
			// Post-Deploy Verification 引导定位锚点：guidance.anchor 可指向此看板任务卡（副本不输出，保唯一）。
			data-verification-anchor={
				emitsCanonicalDomIdentity && canonicalDomIdentityTaskKey === undefined
					? boardTaskCardAnchorKey(card.id)
					: undefined
			}
			data-task-card-render-role={renderRole}
			data-task-card-compact-row-details-expanded={
				compactRowWithExpandableDetails ? isCompactTaskRowExpanded : undefined
			}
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
							if (
								!isDragging &&
								isBacklogBatchStartSelectable &&
								isBacklogTaskCardBatchStartSelectionModifierClick(event)
							) {
								event.preventDefault();
								toggleBacklogTaskCardBatchStartSelection(backlogBatchStartSelectionKey);
								return;
							}
							if (isDragging || !onClick) {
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
							setDraftTitle(card.title);
							setIsEditingTitle(true);
						}
			}
			style={{
				...(cardDragBindings?.draggableStyle ?? {}),
				// 紧凑卡片用内描边区分边界，保留现有行间距与测量几何。
				marginBottom: emitsCanonicalDomIdentity ? (isCompactRowInFocusViewLeftColumn ? 2 : 6) : 0,
				// 本体可拖 → grab；置顶板分身 / 跨项目展开行 / PDV 面板条目单击进详情 → pointer；sticky 只读镜像什么都不做 → default。
				cursor: emitsCanonicalDomIdentity
					? "grab"
					: isPassiveFocusedTaskCardCopy || isMobileDetailHeaderCopy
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
								compactRowWithExpandableDetails &&
									"[&_[data-task-card-primary-actions]_button]:min-h-11 [&_[data-task-card-primary-actions]_button]:min-w-11 [&_[data-task-card-primary-actions]_button_svg]:size-4",

								historicalSnapshot && "pr-14 sm:pr-10",
								isCardInteractive && "cursor-pointer hover:bg-surface-3",
								isDragging && "bg-surface-3 shadow-lg",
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
								isDragging && "shadow-lg",
								isHovered &&
									isCardInteractive &&
									(isOwnedByAnotherKanbanInstance ? "bg-surface-3" : "bg-surface-3 border-border-bright"),
							)
				}
				data-task-card-owning-kanban-instance={isOwnedByAnotherKanbanInstance ? "peer" : undefined}
			>
				{isCrossProjectTaskSwitcherRowCopy || historicalSnapshot ? null : (
					<TaskCardCornerStatusIndicatorsFromRuntimeState
						taskId={card.id}
						workspaceId={taskWorkspaceId ?? null}
						columnId={columnId}
						sessionSummary={sessionSummary}
					/>
				)}
				{compactRowWithExpandableDetails ? (
					<button
						type="button"
						data-task-card-compact-row-toggle=""
						aria-label={isCompactTaskRowExpanded ? "收起任务卡详情与操作" : "展开任务卡详情与操作"}
						aria-expanded={isCompactTaskRowExpanded}
						className="absolute right-0 top-0 z-10 inline-flex h-11 w-11 items-center justify-center rounded-md text-text-secondary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
						onMouseDown={stopEvent}
						onClick={(event) => {
							stopEvent(event);
							const nextExpanded = !isCompactTaskRowExpanded;
							setCompactTaskRowExpandedInSession(compactTaskRowIdentity, nextExpanded);
							refreshCompactTaskRowExpansion();
							setOpenedQuickActionMenu(null);
							setIsPromptViewerOpen(false);
						}}
					>
						{isCompactTaskRowExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
					</button>
				) : null}
				{crossProjectTaskSwitcherRowElements?.summaryMetadata ?? (
					<TaskCardSummaryMetadata
						className={compactRowWithExpandableDetails ? "pr-11" : undefined}
						workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
						projectName={
							isCrossProjectTaskSwitcherRowCopy
								? crossProjectTaskSwitcherRowElements?.projectName
								: workspacePath?.replace(/\/+$/, "").split("/").pop()
						}
						task={card}
						snapshot={reviewWorkspaceSnapshot}
						showGitMetadata={!historicalContext && showDirectoryRow}
						timePills={
							<>
								{crossProjectTaskSwitcherRowElements?.promptCacheWarmthPill}
								{elapsedTimePills}
								{resourceUsagePill}
								{pinnedMarkerOrTaskPinboardStageLabel}
							</>
						}
					/>
				)}
				<div
					className={cn(
						isCompactRowInFocusViewLeftColumn ? "flex items-start gap-1.5" : "flex items-start gap-2 pt-0.5",
						compactRowWithExpandableDetails && "pr-11",
					)}
					style={isCompactRowInFocusViewLeftColumn ? undefined : { minHeight: 24 }}
				>
					{isBacklogBatchStartSelectable ? (
						<BacklogTaskCardBatchStartSelectionCheckbox
							taskCardKey={backlogBatchStartSelectionKey}
							taskCardTitle={card.title}
							className={isCompactRowInFocusViewLeftColumn ? "mt-[3px]" : undefined}
						/>
					) : null}
					{!isCrossProjectTaskSwitcherRowCopy && statusMarker ? (
						<div className={cn("inline-flex items-center", isCompactRowInFocusViewLeftColumn && "mt-[3px]")}>
							{statusMarker}
						</div>
					) : null}
					{agentBadge ? <span className="mt-[3px] inline-flex shrink-0">{agentBadge}</span> : null}
					<div className={cn("relative min-w-0 flex-1", showTitleEditButton && "group/title")}>
						{isEditingTitle ? (
							// 标题语义上仍是单串；改 textarea 只为长标题视觉 wraparound + 随内容自增高
							// （原生 field-sizing:content，目标运行环境是现代 Chrome）。Enter 仍保存、Esc 仍取消。
							<textarea
								data-mobile-focus-view-idle-collapse-suspension=""
								ref={titleInputRef}
								value={draftTitle}
								rows={1}
								onChange={(event) => setDraftTitle(event.currentTarget.value)}
								onBlur={submitTitle}
								onKeyDown={handleTitleKeyDown}
								onMouseDown={(event) => {
									event.stopPropagation();
								}}
								className="w-full resize-none rounded-md border border-border-focus bg-surface-2 px-2 py-1 text-sm font-medium text-text-primary focus:outline-none [field-sizing:content]"
							/>
						) : (
							<>
								<p
									data-task-card-title=""
									role={isTitleKeyboardEntryOpeningTaskFromCrossProjectTaskSwitcherRow ? "button" : undefined}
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
											setDraftTitle(card.title);
											setIsEditingTitle(true);
										}}
									/>
								</Tooltip>
							</TaskCardTitleRowHoverActions>
						) : null}
					</div>
				</div>
				<TaskCardActionToolbar
					hidden={isCompactTaskRowCollapsed}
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
										setDraftTitle(card.title);
										setIsEditingTitle(true);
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
							onPrimaryAction={() => setIsPromptViewerOpen(true)}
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
					{columnId === "backlog" ||
					(columnId === "in_progress" &&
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
					{!card.taskShelvingState?.isShelved && (columnId === "review" || columnId === "validation") ? (
						<PrimaryActionButtonWithAdditionalActionMenu
							open={openedQuickActionMenu === "done"}
							onOpenChange={(open) =>
								setOpenedQuickActionMenu((current) => (open ? "done" : current === "done" ? null : current))
							}
							icon={isMoveToTrashLoading ? <Spinner size={12} /> : <Archive size={12} />}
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
					{columnId === "trash" && !card.taskShelvingState?.isShelved ? (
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
					{crossProjectTaskSwitcherRowElements?.agentStartupProgressStatusNotice}
					{submissionStatusNotices}
					{machineWaitingBadges.map(({ machineWaitingBadgeKey, machineWaitingBadgeElement }) => (
						<span key={machineWaitingBadgeKey} className="inline-flex min-w-0">
							{machineWaitingBadgeElement}
						</span>
					))}
					<AutomaticAgentFailureContinuationNotice
						summary={sessionSummary}
						workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
						executionForbidden={isTrashCard || !!card.taskShelvingState?.isShelved}
					/>
					<TaskCardPeerInstanceOwnershipTransferNotice
						card={card}
						workspaceId={taskWorkspaceId ?? taskCommentsWorkspaceId ?? null}
						readOnly={Boolean(historicalContext)}
					/>
				</div>
				<div
					data-task-card-expandable-details=""
					hidden={isCompactTaskRowCollapsed}
					className={isCompactTaskRowCollapsed ? undefined : "contents"}
				>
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
					{card.taskDescription ? (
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
										? "Agent process exited — still awaiting your review"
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
											: sessionActivity.dotColor,
									border:
										!isTrashCard && isExitedAwaiting ? `1.5px solid ${sessionActivity.dotColor}` : undefined,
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
					{showsTaskPinboardPinReasonRowOnThisCopy ? (
						// 置顶原因只在分身上铺开：本体卡上铺开会让每张卡凭空变高，那里原因走 pin 标记的 tooltip。
						<button
							type="button"
							data-task-pinboard-pin-reason=""
							data-task-pinboard-pin-reason-state={
								hasTaskPinboardPinReasonText ? "shows_user_written_reason" : "blank_invites_adding_reason"
							}
							onMouseDown={stopEvent}
							onClick={(event) => {
								stopEvent(event);
								onEditTaskPinboardPinReason?.(card.id);
							}}
							className={cn(
								"mt-1 flex w-full items-start gap-1 rounded-sm text-left text-[11px] leading-snug hover:text-text-primary",
								hasTaskPinboardPinReasonText ? "text-text-secondary" : "italic text-text-tertiary",
							)}
							title={hasTaskPinboardPinReasonText ? "Edit pin reason" : "Add pin reason"}
						>
							<Pin size={10} className="mt-[2px] shrink-0" />
							<span className="line-clamp-2">
								{hasTaskPinboardPinReasonText ? taskPinboardPinReasonTextOrEmpty : "Add pin reason"}
							</span>
						</button>
					) : null}
					{cancelAutomaticActionLabel && onCancelAutomaticAction ? (
						<Button
							size="sm"
							className="mt-2 self-start text-accent"
							onMouseDown={stopEvent}
							onClick={(event) => {
								stopEvent(event);
								onCancelAutomaticAction(card.id);
							}}
						>
							{cancelAutomaticActionLabel}
						</Button>
					) : null}
				</div>
			</div>
			{!historicalContext && !isCompactTaskRowCollapsed ? (
				<TaskCardSideAttachments
					id={sideAttachmentsId}
					cardElementRef={taskStickers.cardElementRef}
					isCardActive={isHoverPresentationShown || isPromptViewerOpen}
				>
					{postDeployVerificationEntryNavigationShortcut}
					{relatedTasksPreviewShortcut}
				</TaskCardSideAttachments>
			) : null}
			<TaskCardStickers controller={taskStickers} />
		</div>
	);

	// 拖拽中把卡壳 portal 到 document.body，避免被祖先 overflow 裁切（@hello-pangea/dnd 惯用法）。
	// 关键：portal 只切换无状态的卡壳 DOM，TaskCardBody 组件本身始终挂载在原位，
	// 故 isHovered/isEditingTitle/最近活动记忆等 hooks 状态在拖拽前后不被重置（与拆分前一致）。
	// 原生 touch 绑定按下时的 DOM；手机首页保留原节点，避免切到 Portal 后丢失移动和抬手。
	if (cardDragBindings?.isDragging && !compactRowWithExpandableDetails && typeof document !== "undefined") {
		return createPortal(cardShell, document.body);
	}
	return cardShell;
});
