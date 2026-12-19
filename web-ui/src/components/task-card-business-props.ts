import {
	isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation,
	isTaskCardMainSessionNeverSuccessfullyLaunched,
	resolveMainTaskConversationSessionSummary,
} from "@runtime-session-activity";
import type { TaskCardBusinessProps } from "@/components/task-card-body";
import { collectStableTaskConversationSessionActivityPresentationObservations } from "@/components/task-conversation-session-activity-presentation-observation-cache";
import type { RuntimeAgentId, RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardCard, BoardColumnId } from "@/types";
import type { TaskCardMoveIntoDoneRequestHandler } from "@/types/task-card-move-into-done-request";
import {
	isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer,
	isTaskCardFencedByPeerInstanceOwnershipTransfer,
} from "@/utils/peer-task-claim-card-presentation";

const conversationSessionsGroupedByOwningTask = new WeakMap<
	Record<string, RuntimeTaskSessionSummary>,
	Map<string, RuntimeTaskSessionSummary[]>
>();

function getConversationSessionsOwnedByTask(
	taskSessions: Record<string, RuntimeTaskSessionSummary>,
	taskId: string,
): RuntimeTaskSessionSummary[] {
	let grouped = conversationSessionsGroupedByOwningTask.get(taskSessions);
	if (!grouped) {
		grouped = new Map();
		for (const summary of Object.values(taskSessions)) {
			const owner = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
			const ownedSessions = grouped.get(owner) ?? [];
			ownedSessions.push(summary);
			grouped.set(owner, ownedSessions);
		}
		conversationSessionsGroupedByOwningTask.set(taskSessions, grouped);
	}
	return grouped.get(taskId) ?? [];
}

/**
 * 「一张任务卡在某个 stage 里有哪些动作可用」的**唯一判定点**。
 *
 * 这条规则原本在 `kanban-board.tsx` 与 `column-context-panel.tsx` 各写了一份；Task Pinboard
 * 又要在两个置顶板容器里渲染同样的卡，四份重复必然漂移——而「分身和原卡完全相同」正是置顶板的核心承诺。
 * 所以把 stage 门控收敛到这里，四个渲染点共用，一致性靠机制而不靠各处自觉抄对。
 *
 * 门控是**幂等**的：调用方传进来的 handler 即使已经按列筛过一遍（`BoardColumn` 收到的就是这种），
 * 再筛一次结果不变，因此接入现有渲染点不需要先改它们的 props 形态。
 */

/** 未按 stage 筛过的完整动作集合（含各动作的 in-flight 表）。 */
export interface TaskCardActionHandlerBundle {
	onStartTask?: (taskId: string) => void;
	onMoveToTrashTask?: TaskCardMoveIntoDoneRequestHandler;
	onMoveToValidationTask?: (taskId: string) => void;
	onMoveToReviewTask?: (taskId: string) => void;
	onRestoreFromTrashTask?: (taskId: string) => void;
	onDeleteTask?: (taskId: string) => void;
	onCancelAutomaticTaskAction?: (taskId: string) => void;
	onSaveTitle?: (taskId: string, title: string) => void;
	/** 打开任务编辑弹窗（仅 backlog 卡有此入口，单击也走它）。 */
	onEditTask?: (card: BoardCard) => void;
	onRequestPinToTaskPinboard?: (taskId: string) => void;
	onUnpinFromTaskPinboard?: (taskId: string) => void;
	initiatives?: TaskCardBusinessProps["initiatives"];
	onSetTaskInitiative?: TaskCardBusinessProps["onSetTaskInitiative"];
	onSetTaskShelvingState?: (taskId: string, isShelved: boolean) => void;
	resolveTaskWorkspaceAbsoluteDirectoryPath?: TaskCardBusinessProps["resolveTaskWorkspaceAbsoluteDirectoryPath"];
	moveToTrashLoadingById?: Record<string, boolean>;
	moveToValidationLoadingById?: Record<string, boolean>;
	moveToReviewLoadingById?: Record<string, boolean>;
}

export interface BuildTaskCardBusinessPropsInput {
	card: BoardCard;
	columnId: BoardColumnId;
	sessionSummary?: RuntimeTaskSessionSummary;
	taskSessions?: Record<string, RuntimeTaskSessionSummary>;
	taskConversationSessionActivityObservations?: TaskCardBusinessProps["taskConversationSessionActivityObservations"];
	selected?: boolean;
	handlers: TaskCardActionHandlerBundle;
	/** 非 backlog 卡的单击行为（打开详情）。backlog 卡的单击固定走 `onEditTask`。 */
	onActivateCard?: (card: BoardCard) => void;
	workspacePath?: string | null;
	defaultAgentId?: RuntimeAgentId | null;
}

export function buildTaskCardBusinessProps({
	card,
	columnId,
	sessionSummary,
	taskSessions,
	taskConversationSessionActivityObservations,
	selected = false,
	handlers,
	onActivateCard,
	workspacePath,
	defaultAgentId = null,
}: BuildTaskCardBusinessPropsInput): TaskCardBusinessProps {
	// 迁移进行中（两侧都被围栏）与已迁出的卡：不给启动、移列、编辑与搁置（运行时同样会拒绝，这里提前不显示）。
	const isWithheldByPeerTransfer = isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(card);
	const isShelved = card.taskShelvingState?.isShelved === true || isWithheldByPeerTransfer;
	const isBacklog = columnId === "backlog";
	const mainSummary = taskSessions
		? (resolveMainTaskConversationSessionSummary(card, taskSessions) ?? undefined)
		: sessionSummary;
	const canStartBacklog =
		isBacklog && !isWithheldByPeerTransfer && isTaskCardMainSessionNeverSuccessfullyLaunched(card, mainSummary);
	const canEditBacklog = canStartBacklog && !isShelved;
	const isInProgress = columnId === "in_progress";
	const isReview = columnId === "review";
	const isValidation = columnId === "validation";
	const isTrash = columnId === "trash";
	// review / validation 两列都能直接归档进 Done。
	const isArchivableIntoDone = isReview || isValidation;

	return {
		card,
		columnId,
		sessionSummary: mainSummary,
		taskConversationSessionActivityObservations:
			taskConversationSessionActivityObservations ??
			collectStableTaskConversationSessionActivityPresentationObservations(
				card,
				taskSessions
					? getConversationSessionsOwnedByTask(taskSessions, card.id)
					: sessionSummary
						? [sessionSummary]
						: [],
			),
		selected,
		// backlog 与 in_progress 两列可启动；跨实例认领且主会话降级为 fresh_session/no_session 停在 review/validation 时
		// 也允许就地启动带交接材料的新主会话；「已有活会话时不显示启动按钮」由卡体自己再判一层。
		onStart:
			!isWithheldByPeerTransfer &&
			(canStartBacklog ||
				(isInProgress && !isShelved) ||
				((isReview || isValidation) &&
					!isShelved &&
					isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation(card)))
				? handlers.onStartTask
				: undefined,
		onMoveToTrash: !isShelved && isArchivableIntoDone ? handlers.onMoveToTrashTask : undefined,
		onMoveToValidation: !isShelved && isReview ? handlers.onMoveToValidationTask : undefined,
		// 把卡放进 Review：In Progress 卡是交还回合（卡死/空闲会话的兜底入口），Validation 卡是撤回验证这一步。
		// 由 handler 按来源列分派到对应的服务端动作；拖放退役后 Validation → Review 只剩这个入口。
		onMoveToReview: !isShelved && (isInProgress || isValidation) ? handlers.onMoveToReviewTask : undefined,
		onRestoreFromTrash: !isShelved && isTrash ? handlers.onRestoreFromTrashTask : undefined,
		// 迁移进行中的卡不能删（删了迁移就没有了来源或落点）；已迁出的墓碑卡可以删。
		onDeleteTask: isTaskCardFencedByPeerInstanceOwnershipTransfer(card) ? undefined : handlers.onDeleteTask,
		onCancelAutomaticAction: handlers.onCancelAutomaticTaskAction,
		// 迁移进行中与已迁出的卡运行时拒绝改字段、置顶也会被整板保存改回：不给入口。
		onSaveTitle: isWithheldByPeerTransfer ? undefined : handlers.onSaveTitle,
		onOpenTaskEditor: canEditBacklog ? handlers.onEditTask : undefined,
		onRequestPinToTaskPinboard: isWithheldByPeerTransfer ? undefined : handlers.onRequestPinToTaskPinboard,
		onUnpinFromTaskPinboard: isWithheldByPeerTransfer ? undefined : handlers.onUnpinFromTaskPinboard,
		initiatives: handlers.initiatives,
		onSetTaskInitiative: isWithheldByPeerTransfer ? undefined : handlers.onSetTaskInitiative,
		onSetTaskShelvingState: isWithheldByPeerTransfer ? undefined : handlers.onSetTaskShelvingState,
		isMoveToTrashLoading: isArchivableIntoDone ? (handlers.moveToTrashLoadingById?.[card.id] ?? false) : false,
		isMoveToValidationLoading: isReview ? (handlers.moveToValidationLoadingById?.[card.id] ?? false) : false,
		isMoveToReviewLoading:
			isInProgress || isValidation ? (handlers.moveToReviewLoadingById?.[card.id] ?? false) : false,
		workspacePath,
		resolveTaskWorkspaceAbsoluteDirectoryPath: handlers.resolveTaskWorkspaceAbsoluteDirectoryPath,
		defaultAgentId,
		onClick: canEditBacklog ? handlers.onEditTask : onActivateCard,
	};
}
