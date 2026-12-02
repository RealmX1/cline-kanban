import { type ReactElement, useCallback, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { DeleteTaskDialog } from "@/components/delete-task-dialog";
import {
	doesPostDeployVerificationDoneEntryGateRequireClosureReasonsForTask,
	isMoveIntoDoneFailureMessageRejectedByPostDeployVerificationDoneEntryGate,
} from "@/components/post-deploy-verification/post-deploy-verification-done-entry-gate-precheck";
import { PostDeployVerificationReviewBeforeMoveIntoDoneForWorkspace } from "@/components/post-deploy-verification/post-deploy-verification-review-before-move-into-done-dialog";
import { SkipValidationConfirmDialog } from "@/components/skip-validation-confirm-dialog";
import type { TaskCardActionHandlerBundle } from "@/components/task-card-business-props";
import { TaskCommentBeforeMoveIntoDoneDialog } from "@/components/task-comment-before-move-into-done-dialog";
import { TaskPinboardPinReasonDialog } from "@/components/task-pinboard-pin-reason-dialog";
import { useTaskCommentBeforeMoveIntoDone } from "@/hooks/use-task-comment-before-move-into-done";
import { readTaskCardWithBoardColumnInWorkspace } from "@/runtime/task-card-action-query";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimePostDeployVerificationDoneEntryClosureRequest,
	RuntimeWorkspaceStateResponse,
} from "@/runtime/types";
import { fetchTaskWorkspaceInfoForWorkspace, fetchWorkspaceState } from "@/runtime/workspace-state-query";
import { findCardSelection, normalizeBoardData } from "@/state/board-state";
import type { TaskCardActionCommandExecutionResult } from "@/state/task-card-action-command-execution";
import {
	moveTaskCardBetweenNonTrashColumnsThroughRuntime,
	moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktreeThroughRuntime,
	moveTaskCardIntoReviewByHandingTurnToUserThroughRuntime,
	permanentlyDeleteTaskCardsWithFullResourceCleanupThroughRuntime,
	restoreTaskCardFromDoneIntoReviewResumingAgentSessionThroughRuntime,
	setTaskCardShelvingStateThroughRuntime,
	setTaskPinboardPinStateOfTaskCardThroughRuntime,
	startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime,
	updateTaskCardFieldValuesThroughRuntime,
} from "@/state/task-card-action-commands-for-any-workspace";
import type { TaskCardActionCommandKind } from "@/stores/task-card-action-commands-in-flight-store";
import { resolveAgentTerminalGeometryForTaskSessionSpawn } from "@/terminal/agent-terminal-geometry-for-task-session-spawn";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";
import type { TaskCommentToAppendWhenMovingIntoDone } from "@/types/task-card-move-into-done-request";

/**
 * All projects 面板里**其他项目**的卡片动作。与当前项目（use-board-interactions）调的是同一组 `taskCardAction.*`
 * 命令、同样的确认框，差别只有两处：
 *   - 不带 overlay：那个项目的 board 不在浏览器里，结果随 projects_updated 广播与展开行重读回来，期间显示在途 spinner；
 *   - 没有只属于当前项目的手势副作用（选中下一张卡、程序化移列动画、清本地会话摘要）。
 * 失败一律 toast，不切项目。
 */

function reportTaskCardActionCommandFailure(
	failedActionDescription: string,
	result: TaskCardActionCommandExecutionResult<unknown>,
): void {
	if (result.taskCardActionCommandExecutionOutcome === "command_failed") {
		notifyError(`Could not ${failedActionDescription}: ${result.commandFailureMessage}`);
	}
}

interface OtherProjectMoveIntoDoneFlowIdentity {
	workspaceId: string;
	taskId: string;
	flowGeneration: number;
	expectedTaskIncarnationCreatedAtEpochMs: number;
	// 拖进 Done 时的落点（同源合成看板上拖兄弟卡）；按钮触发时不带。
	insertAtIndexWithinDoneBoardColumn?: number;
}

interface PendingOtherProjectTaskCardConfirmation {
	doneEntryFlowIdentity?: OtherProjectMoveIntoDoneFlowIdentity;
	taskCommentToAppendWhenMovingIntoDone?: TaskCommentToAppendWhenMovingIntoDone;
	workspaceId: string;
	taskCard: BoardCard;
}

export interface TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher {
	buildTaskCardActionHandlerBundleForOtherProjectTaskCard: (input: {
		workspaceId: string;
		taskCard: BoardCard;
		boardColumnIdContainingTaskCard: BoardColumnId;
		taskCardActionCommandKindInFlight: TaskCardActionCommandKind | null;
		// 那个项目的看板在浏览器里有一份快照时（同源项目合成看板的兄弟成员）：命令在途期间按它叠 overlay，卡立即移到位。
		boardForOptimisticOverlay?: BoardData;
		// 拖拽手势在目标列里的落点（换算到所属项目看板后的下标）：开始、进 Done、从 Done 恢复都按它插入，与当前项目的
		// 拖放一致。按钮触发时不带，所属实例按默认位置插入。
		insertAtIndexWithinTargetBoardColumnForDragGesture?: number;
	}) => TaskCardActionHandlerBundle;
	otherProjectTaskCardActionConfirmationDialogs: ReactElement;
}

export function useTaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher({
	onRequestPinTaskCardInOtherProjectToTaskPinboard,
	onUnpinTaskCardInOtherProjectFromTaskPinboard,
	onRequestEditBacklogTaskCardInOtherProject,
	onOpenTaskInProject,
	onNavigateToProjectBoard,
}: {
	onRequestPinTaskCardInOtherProjectToTaskPinboard?: (workspaceId: string, taskCard: BoardCard) => void;
	onUnpinTaskCardInOtherProjectFromTaskPinboard?: (workspaceId: string, taskId: string) => void;
	onRequestEditBacklogTaskCardInOtherProject?: (workspaceId: string, taskCard: BoardCard) => void;
	onOpenTaskInProject?: (
		workspaceId: string,
		taskId: string,
		expectedTaskIncarnationCreatedAtEpochMs?: number,
	) => void;
	onNavigateToProjectBoard?: (workspaceId: string) => Promise<void>;
}): TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher {
	const [pendingPinReason, setPendingPinReason] = useState<{ workspaceId: string; taskCard: BoardCard } | null>(null);
	const taskCommentBeforeMoveIntoDone = useTaskCommentBeforeMoveIntoDone();
	const {
		open: openTaskComment,
		complete: completeTaskComment,
		returnToEditing: returnToEditingTaskComment,
		suspendForConfirmation: suspendTaskComment,
		prepareSubmission: prepareTaskComment,
	} = taskCommentBeforeMoveIntoDone;
	const [pendingDeleteConfirmation, setPendingDeleteConfirmation] =
		useState<PendingOtherProjectTaskCardConfirmation | null>(null);
	// 从 Review / In Progress 直接进 Done 会跳过人工 Validation，与当前项目一样先确认。
	const [pendingSkipValidationConfirmation, setPendingSkipValidationConfirmation] =
		useState<PendingOtherProjectTaskCardConfirmation | null>(null);

	const doneEntryFlowGenerationRef = useRef(0);
	const activeDoneEntryFlowIdentityRef = useRef<OtherProjectMoveIntoDoneFlowIdentity | null>(null);
	const [pendingVerificationReview, setPendingVerificationReview] = useState<{
		doneEntryFlowIdentity: OtherProjectMoveIntoDoneFlowIdentity;
		workspaceId: string;
		taskId: string;
		workspaceState: RuntimeWorkspaceStateResponse;
		taskCommentToAppendWhenMovingIntoDone?: TaskCommentToAppendWhenMovingIntoDone;
		runtimeRejectionRevision: number;
	} | null>(null);
	const [isVerificationClosureSubmitting, setIsVerificationClosureSubmitting] = useState(false);
	const reviewPrecheckInFlightRef = useRef(false);
	const openVerificationReview = useCallback(
		async (
			doneEntryFlowIdentity: OtherProjectMoveIntoDoneFlowIdentity,
			comment?: TaskCommentToAppendWhenMovingIntoDone,
		) => {
			const { workspaceId, taskId } = doneEntryFlowIdentity;
			if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
			const workspaceState = await fetchWorkspaceState(workspaceId);
			if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
			const board = normalizeBoardData(workspaceState.board);
			const selection = board ? findCardSelection(board, taskId) : null;
			if (
				!selection ||
				selection.card.createdAt !== doneEntryFlowIdentity.expectedTaskIncarnationCreatedAtEpochMs ||
				selection.column.id === "trash"
			)
				throw new Error("任务已不在待结案的看板列，请刷新后重试");
			if (comment) suspendTaskComment(taskId, comment.taskCommentEntryId);
			setPendingVerificationReview((previous) => ({
				doneEntryFlowIdentity,
				workspaceId,
				taskId,
				workspaceState,
				taskCommentToAppendWhenMovingIntoDone: comment,
				runtimeRejectionRevision:
					(previous?.workspaceId === workspaceId && previous.taskId === taskId
						? previous.runtimeRejectionRevision
						: 0) + 1,
			}));
		},
		[suspendTaskComment],
	);

	const moveTaskCardInOtherProjectIntoDone = useCallback(
		(
			doneEntryFlowIdentity: OtherProjectMoveIntoDoneFlowIdentity,
			taskCommentToAppendWhenMovingIntoDone?: TaskCommentToAppendWhenMovingIntoDone,
			postDeployVerificationDoneEntryClosure?: RuntimePostDeployVerificationDoneEntryClosureRequest,
		) => {
			const { workspaceId, taskId } = doneEntryFlowIdentity;
			if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
			void moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktreeThroughRuntime({
				workspaceId,
				taskId,
				expectedTaskIncarnationCreatedAtEpochMs: doneEntryFlowIdentity.expectedTaskIncarnationCreatedAtEpochMs,
				taskCommentToAppendWhenMovingIntoDone,
				postDeployVerificationDoneEntryClosure,
				insertAtIndexWithinDoneBoardColumn: doneEntryFlowIdentity.insertAtIndexWithinDoneBoardColumn,
			})
				.then(async (result) => {
					if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
					if (
						result.taskCardActionCommandExecutionOutcome === "command_failed" &&
						isMoveIntoDoneFailureMessageRejectedByPostDeployVerificationDoneEntryGate(
							result.commandFailureMessage,
						)
					) {
						await openVerificationReview(doneEntryFlowIdentity, taskCommentToAppendWhenMovingIntoDone);
						return;
					}
					reportTaskCardActionCommandFailure("结案任务", result);
					if (result.taskCardActionCommandExecutionOutcome !== "command_completed_by_runtime") {
						if (taskCommentToAppendWhenMovingIntoDone)
							setPendingVerificationReview((current) =>
								current?.doneEntryFlowIdentity === doneEntryFlowIdentity ? null : current,
							);
						if (taskCommentToAppendWhenMovingIntoDone)
							returnToEditingTaskComment(
								taskId,
								result.taskCardActionCommandExecutionOutcome === "command_failed"
									? result.commandFailureMessage
									: "任务另有操作正在进行，请稍后重试。",
							);
						return;
					}
					if (taskCommentToAppendWhenMovingIntoDone)
						completeTaskComment(taskId, taskCommentToAppendWhenMovingIntoDone.taskCommentEntryId);
					setPendingVerificationReview((current) =>
						current?.doneEntryFlowIdentity === doneEntryFlowIdentity ? null : current,
					);
					const worktreeDeletionErrorMessage =
						result.response.taskWorktreeDeletionResult?.taskWorktreeDeletionErrorMessage ?? null;
					if (worktreeDeletionErrorMessage) {
						showAppToast({
							intent: "warning",
							icon: "warning-sign",
							message: `Moved to Done, but the task worktree could not be removed: ${worktreeDeletionErrorMessage}`,
							timeout: 7000,
						});
					}
				})
				.catch((error: unknown) => {
					if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
					const message = error instanceof Error ? error.message : String(error);
					showAppToast({ intent: "danger", message });
					if (taskCommentToAppendWhenMovingIntoDone)
						setPendingVerificationReview((current) =>
							current?.doneEntryFlowIdentity === doneEntryFlowIdentity ? null : current,
						);
					if (taskCommentToAppendWhenMovingIntoDone)
						returnToEditingTaskComment(taskId, message, taskCommentToAppendWhenMovingIntoDone.taskCommentEntryId);
				})
				.finally(() => {
					if (activeDoneEntryFlowIdentityRef.current === doneEntryFlowIdentity)
						setIsVerificationClosureSubmitting(false);
				});
		},
		[completeTaskComment, returnToEditingTaskComment, openVerificationReview],
	);

	const requestOtherProjectDoneWithVerificationPrecheck = useCallback(
		async (
			workspaceId: string,
			taskCard: BoardCard,
			columnId: BoardColumnId,
			comment?: TaskCommentToAppendWhenMovingIntoDone,
			insertAtIndexWithinDoneBoardColumn?: number,
		) => {
			if (reviewPrecheckInFlightRef.current) return;
			reviewPrecheckInFlightRef.current = true;
			const doneEntryFlowIdentity: OtherProjectMoveIntoDoneFlowIdentity = {
				workspaceId,
				taskId: taskCard.id,
				expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
				flowGeneration: ++doneEntryFlowGenerationRef.current,
				...(insertAtIndexWithinDoneBoardColumn === undefined ? {} : { insertAtIndexWithinDoneBoardColumn }),
			};
			activeDoneEntryFlowIdentityRef.current = doneEntryFlowIdentity;
			setPendingVerificationReview(null);
			setIsVerificationClosureSubmitting(false);
			try {
				const state = await getRuntimeTrpcClient(workspaceId).deployment.getPostDeployVerificationState.query({});
				if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
				const activeGroup =
					state.deploymentGroups.find(
						(group) => group.workspaceId === workspaceId && group.deploymentId === state.activeDeploymentId,
					) ?? null;
				if (doesPostDeployVerificationDoneEntryGateRequireClosureReasonsForTask(activeGroup, taskCard.id)) {
					await openVerificationReview(doneEntryFlowIdentity, comment);
				} else if (columnId === "review" || columnId === "in_progress") {
					if (comment) suspendTaskComment(taskCard.id, comment.taskCommentEntryId);
					setPendingSkipValidationConfirmation({
						doneEntryFlowIdentity,
						workspaceId,
						taskCard,
						taskCommentToAppendWhenMovingIntoDone: comment,
					});
				} else {
					moveTaskCardInOtherProjectIntoDone(doneEntryFlowIdentity, comment);
				}
			} catch (error) {
				if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
				const message = error instanceof Error ? error.message : "加载核对状态失败，请重试";
				showAppToast({ intent: "danger", message });
				if (comment) returnToEditingTaskComment(taskCard.id, message, comment.taskCommentEntryId);
			} finally {
				reviewPrecheckInFlightRef.current = false;
			}
		},
		[moveTaskCardInOtherProjectIntoDone, openVerificationReview, returnToEditingTaskComment, suspendTaskComment],
	);

	const buildTaskCardActionHandlerBundleForOtherProjectTaskCard = useCallback(
		({
			workspaceId,
			taskCard,
			taskCardActionCommandKindInFlight,
			boardForOptimisticOverlay,
			insertAtIndexWithinTargetBoardColumnForDragGesture,
		}: {
			workspaceId: string;
			taskCard: BoardCard;
			boardColumnIdContainingTaskCard: BoardColumnId;
			taskCardActionCommandKindInFlight: TaskCardActionCommandKind | null;
			boardForOptimisticOverlay?: BoardData;
			insertAtIndexWithinTargetBoardColumnForDragGesture?: number;
		}): TaskCardActionHandlerBundle => ({
			resolveTaskWorkspaceAbsoluteDirectoryPath: async (card) =>
				(
					await fetchTaskWorkspaceInfoForWorkspace(workspaceId, {
						taskId: card.id,
						baseRef: card.baseRef,
						worktreeMode: card.worktreeMode,
					})
				).path,
			onStartTask: (taskId) => {
				void startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime({
					workspaceId,
					taskId,
					expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
					currentProjectBoardForOptimisticOverlay: boardForOptimisticOverlay,
					agentTerminalGeometryForTaskSessionSpawn: resolveAgentTerminalGeometryForTaskSessionSpawn(taskId),
					insertAtIndexWithinInProgressBoardColumn: insertAtIndexWithinTargetBoardColumnForDragGesture,
				}).then((result) => {
					reportTaskCardActionCommandFailure("start the task", result);
					// 与主看板同口径：runtime 受理了但没起成会话（含「已有对话，拒绝全新开局」）时把原因报出来。
					if (
						result.taskCardActionCommandExecutionOutcome === "command_completed_by_runtime" &&
						(result.response.agentSessionStartOutcome === "task_worktree_ensure_failed" ||
							result.response.agentSessionStartOutcome === "agent_session_start_failed" ||
							result.response.agentSessionStartOutcome ===
								"agent_session_has_prior_conversation_so_fresh_start_was_refused")
					)
						notifyError(result.response.agentSessionStartFailureMessage ?? "Could not start task session.");
				});
			},
			onMoveToTrashTask: () =>
				openTaskComment(workspaceId, taskCard, insertAtIndexWithinTargetBoardColumnForDragGesture),
			onMoveToValidationTask: (taskId) => {
				void moveTaskCardBetweenNonTrashColumnsThroughRuntime({
					workspaceId,
					taskId,
					expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
					currentProjectBoardForOptimisticOverlay: boardForOptimisticOverlay,
					targetBoardColumnId: "validation",
				}).then((result) => reportTaskCardActionCommandFailure("move the task to Validation", result));
			},
			onMoveToReviewTask: (taskId) => {
				void moveTaskCardIntoReviewByHandingTurnToUserThroughRuntime({
					workspaceId,
					taskId,
					expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
					currentProjectBoardForOptimisticOverlay: boardForOptimisticOverlay,
				}).then((result) => reportTaskCardActionCommandFailure("move the task to Review", result));
			},
			onRestoreFromTrashTask: (taskId) => {
				void restoreTaskCardFromDoneIntoReviewResumingAgentSessionThroughRuntime({
					workspaceId,
					taskId,
					expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
					currentProjectBoardForOptimisticOverlay: boardForOptimisticOverlay,
					agentTerminalGeometryForTaskSessionSpawn: resolveAgentTerminalGeometryForTaskSessionSpawn(taskId),
					insertAtIndexWithinReviewBoardColumn: insertAtIndexWithinTargetBoardColumnForDragGesture,
				}).then((result) => reportTaskCardActionCommandFailure("重新打开已结案任务", result));
			},
			onDeleteTask: () => setPendingDeleteConfirmation({ workspaceId, taskCard }),
			onCancelAutomaticTaskAction: (taskId) => {
				void updateTaskCardFieldValuesThroughRuntime({
					workspaceId,
					taskId,
					expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
					currentProjectBoardForOptimisticOverlay: boardForOptimisticOverlay,
					taskCardFieldValuePatch: { autoReviewEnabled: false },
				}).then((result) => reportTaskCardActionCommandFailure("cancel the automatic action", result));
			},
			onSaveTitle: (taskId, title) => {
				void updateTaskCardFieldValuesThroughRuntime({
					workspaceId,
					taskId,
					expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
					currentProjectBoardForOptimisticOverlay: boardForOptimisticOverlay,
					taskCardFieldValuePatch: { title: title.trim() === "" ? null : title },
				}).then((result) => reportTaskCardActionCommandFailure("rename the task", result));
			},
			onEditTask: onRequestEditBacklogTaskCardInOtherProject
				? (card) => onRequestEditBacklogTaskCardInOtherProject(workspaceId, card)
				: undefined,
			onRequestPinToTaskPinboard: () =>
				onRequestPinTaskCardInOtherProjectToTaskPinboard
					? onRequestPinTaskCardInOtherProjectToTaskPinboard(workspaceId, taskCard)
					: setPendingPinReason({ workspaceId, taskCard }),
			onSetTaskShelvingState: (taskId, isShelved) => {
				void setTaskCardShelvingStateThroughRuntime({
					workspaceId,
					taskId,
					isShelved,
					expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
					currentProjectBoardForOptimisticOverlay: boardForOptimisticOverlay,
				}).then((result) => reportTaskCardActionCommandFailure("更新搁置状态", result));
			},
			onUnpinFromTaskPinboard: (taskId) =>
				onUnpinTaskCardInOtherProjectFromTaskPinboard
					? onUnpinTaskCardInOtherProjectFromTaskPinboard(workspaceId, taskId)
					: void setTaskPinboardPinStateOfTaskCardThroughRuntime({
							workspaceId,
							taskId,
							expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
							currentProjectBoardForOptimisticOverlay: boardForOptimisticOverlay,
							taskPinboardPinChange: { taskPinboardPinAction: "unpin_task_card" },
						}).then((result) => reportTaskCardActionCommandFailure("更新置顶状态", result)),
			moveToTrashLoadingById: {
				[taskCard.id]:
					taskCardActionCommandKindInFlight === "move_task_card_into_done_stopping_sessions_and_deleting_worktree",
			},
			moveToValidationLoadingById: {
				[taskCard.id]:
					taskCardActionCommandKindInFlight ===
					"move_task_card_between_non_trash_columns_without_session_side_effects",
			},
			moveToReviewLoadingById: {
				[taskCard.id]: taskCardActionCommandKindInFlight === "move_task_card_into_review_by_handing_turn_to_user",
			},
		}),
		[
			openTaskComment,
			moveTaskCardInOtherProjectIntoDone,
			requestOtherProjectDoneWithVerificationPrecheck,
			onRequestEditBacklogTaskCardInOtherProject,
			onRequestPinTaskCardInOtherProjectToTaskPinboard,
			onUnpinTaskCardInOtherProjectFromTaskPinboard,
		],
	);

	const otherProjectTaskCardActionConfirmationDialogs = (
		<>
			<TaskCommentBeforeMoveIntoDoneDialog
				controller={taskCommentBeforeMoveIntoDone}
				onSubmit={(text, closure) => {
					const request = taskCommentBeforeMoveIntoDone.request;
					if (!request) return;
					const comment = prepareTaskComment(text, closure);
					if (!comment) return;
					void readTaskCardWithBoardColumnInWorkspace(
						request.workspaceId,
						request.taskId,
						request.expectedTaskIncarnationCreatedAtEpochMs,
					)
						.then((snapshot) => {
							if (snapshot.taskCardLookupOutcome !== "task_card_found_on_workspace_board") {
								returnToEditingTaskComment(request.taskId, "任务已移动或已删除，未提交评论。");
								return;
							}
							if (snapshot.taskCardSnapshot.boardColumnIdContainingTaskCard === "trash") {
								// 读回已保存的同一条评论后结算，避免响应丢失时重跑 Done 或补加新评论。
								if (
									snapshot.taskCardSnapshot.taskCard.taskCommentEntries?.some(
										(entry) =>
											entry.taskCommentEntryId === comment.taskCommentEntryId &&
											entry.commentText === comment.commentText,
									)
								)
									completeTaskComment(request.taskId, comment.taskCommentEntryId);
								else
									returnToEditingTaskComment(
										request.taskId,
										"任务已移动或评论已变化，未提交评论。",
										comment.taskCommentEntryId,
									);
								return;
							}
							void requestOtherProjectDoneWithVerificationPrecheck(
								request.workspaceId,
								snapshot.taskCardSnapshot.taskCard,
								snapshot.taskCardSnapshot.boardColumnIdContainingTaskCard,
								comment,
								request.insertAtIndexWithinDoneBoardColumn,
							);
						})
						.catch((error: unknown) =>
							returnToEditingTaskComment(request.taskId, error instanceof Error ? error.message : String(error)),
						);
				}}
			/>
			{pendingVerificationReview && normalizeBoardData(pendingVerificationReview.workspaceState.board) ? (
				<PostDeployVerificationReviewBeforeMoveIntoDoneForWorkspace
					key={`${pendingVerificationReview.workspaceId}:${pendingVerificationReview.taskId}:${pendingVerificationReview.doneEntryFlowIdentity.flowGeneration}`}
					workspaceId={pendingVerificationReview.workspaceId}
					onOpenTaskInProject={onOpenTaskInProject}
					taskCommentToAppendWhenMovingIntoDone={pendingVerificationReview.taskCommentToAppendWhenMovingIntoDone}
					onNavigateToProjectBoard={onNavigateToProjectBoard}
					taskId={pendingVerificationReview.taskId}
					board={normalizeBoardData(pendingVerificationReview.workspaceState.board)!}
					runtimeRejectionRevision={pendingVerificationReview.runtimeRejectionRevision}
					refreshAndReadBoardBeforeCompletion={async () => {
						const workspaceState = await fetchWorkspaceState(pendingVerificationReview.workspaceId);
						const board = normalizeBoardData(workspaceState.board);
						if (!board) throw new Error("读取所属项目看板失败，请重新核对");
						setPendingVerificationReview((current) =>
							current === pendingVerificationReview ? { ...current, workspaceState } : current,
						);
						return board;
					}}
					realTaskCardRenderingInputs={{
						realTaskCardRenderingInputsBoardSourceKind:
							"runtime_board_snapshot_of_workspace_not_hydrated_in_browser",
						workspaceIdOwningRuntimeBoardSnapshot: pendingVerificationReview.workspaceId,
						taskSessionsFromRuntimeBoardSnapshot: pendingVerificationReview.workspaceState.sessions,
						workspacePathOwningRuntimeBoardSnapshot: pendingVerificationReview.workspaceState.repoPath,
						onActivateTaskCardOpeningTaskInItsProject: (card) =>
							onOpenTaskInProject?.(pendingVerificationReview.workspaceId, card.id),
						defaultAgentId: null,
					}}
					isSubmittingClosure={isVerificationClosureSubmitting}
					onCancel={() => {
						if (activeDoneEntryFlowIdentityRef.current === pendingVerificationReview.doneEntryFlowIdentity)
							activeDoneEntryFlowIdentityRef.current = null;
						if (pendingVerificationReview.taskCommentToAppendWhenMovingIntoDone)
							returnToEditingTaskComment(pendingVerificationReview.taskId);
						setPendingVerificationReview(null);
					}}
					onConfirmClosureRequestsBySelectedTaskId={(requests) => {
						const closure = requests[pendingVerificationReview.taskId];
						if (!closure || isVerificationClosureSubmitting) return;
						setIsVerificationClosureSubmitting(true);
						moveTaskCardInOtherProjectIntoDone(
							pendingVerificationReview.doneEntryFlowIdentity,
							pendingVerificationReview.taskCommentToAppendWhenMovingIntoDone,
							closure,
						);
					}}
					onRequestTaskCommentBeforeMovingIntoDone={() => {
						if (activeDoneEntryFlowIdentityRef.current === pendingVerificationReview.doneEntryFlowIdentity)
							activeDoneEntryFlowIdentityRef.current = null;
						const selection = findCardSelection(
							normalizeBoardData(pendingVerificationReview.workspaceState.board)!,
							pendingVerificationReview.taskId,
						);
						const comment = pendingVerificationReview.taskCommentToAppendWhenMovingIntoDone;
						if (
							comment &&
							taskCommentBeforeMoveIntoDone.request?.workspaceId === pendingVerificationReview.workspaceId
						)
							returnToEditingTaskComment(pendingVerificationReview.taskId, null, comment.taskCommentEntryId);
						else if (selection) openTaskComment(pendingVerificationReview.workspaceId, selection.card);
						setPendingVerificationReview(null);
					}}
					onNavigateToBoard={async () => {
						if (!onNavigateToProjectBoard) throw new Error("当前宿主无法导航到所属项目看板，请从项目看板重试");
						await onNavigateToProjectBoard(pendingVerificationReview.workspaceId);
					}}
					onSelectTask={() =>
						onOpenTaskInProject?.(
							pendingVerificationReview.workspaceId,
							pendingVerificationReview.taskId,
							pendingVerificationReview.doneEntryFlowIdentity.expectedTaskIncarnationCreatedAtEpochMs,
						)
					}
				/>
			) : null}

			<DeleteTaskDialog
				task={pendingDeleteConfirmation?.taskCard ?? null}
				onCancel={() => setPendingDeleteConfirmation(null)}
				onConfirm={() => {
					const confirmation = pendingDeleteConfirmation;
					setPendingDeleteConfirmation(null);
					if (!confirmation) {
						return;
					}
					void permanentlyDeleteTaskCardsWithFullResourceCleanupThroughRuntime({
						workspaceId: confirmation.workspaceId,
						expectedTaskIncarnationCreatedAtEpochMsByTaskId: {
							[confirmation.taskCard.id]: confirmation.taskCard.createdAt,
						},
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: [confirmation.taskCard.id],
						},
						taskIdsExpectedToBeDeleted: [confirmation.taskCard.id],
					}).then((result) => reportTaskCardActionCommandFailure("delete the task", result));
				}}
			/>
			<SkipValidationConfirmDialog
				open={pendingSkipValidationConfirmation !== null}
				onCancel={() => {
					if (pendingSkipValidationConfirmation?.taskCommentToAppendWhenMovingIntoDone)
						returnToEditingTaskComment(pendingSkipValidationConfirmation.taskCard.id);
					setPendingSkipValidationConfirmation(null);
				}}
				onConfirm={() => {
					const confirmation = pendingSkipValidationConfirmation;
					setPendingSkipValidationConfirmation(null);
					if (confirmation?.doneEntryFlowIdentity) {
						moveTaskCardInOtherProjectIntoDone(
							confirmation.doneEntryFlowIdentity,
							confirmation.taskCommentToAppendWhenMovingIntoDone,
						);
					}
				}}
			/>
			<TaskPinboardPinReasonDialog
				request={
					pendingPinReason
						? {
								workspaceId: pendingPinReason.workspaceId,
								taskIncarnationCreatedAtEpochMs: pendingPinReason.taskCard.createdAt,
								taskId: pendingPinReason.taskCard.id,
								taskTitle: pendingPinReason.taskCard.title,
								initialPinReason: pendingPinReason.taskCard.taskPinboardPinReason ?? "",
								isEditingExistingPin: pendingPinReason.taskCard.pinnedToTaskPinboardAt != null,
							}
						: null
				}
				onCancel={() => setPendingPinReason(null)}
				onConfirm={(_taskId, reason) => {
					if (!pendingPinReason) return;
					const { workspaceId, taskCard } = pendingPinReason;
					setPendingPinReason(null);
					void setTaskPinboardPinStateOfTaskCardThroughRuntime({
						workspaceId,
						taskId: taskCard.id,
						expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
						taskPinboardPinChange: {
							taskPinboardPinAction: "pin_task_card_or_update_pin_reason",
							taskPinboardPinReason: reason || null,
						},
					}).then((result) => reportTaskCardActionCommandFailure("更新置顶状态", result));
				}}
			/>
		</>
	);

	return { buildTaskCardActionHandlerBundleForOtherProjectTaskCard, otherProjectTaskCardActionConfirmationDialogs };
}
