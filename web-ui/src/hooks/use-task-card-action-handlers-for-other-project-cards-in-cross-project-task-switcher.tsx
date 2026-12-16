import { type ReactElement, useCallback, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { DeleteTaskDialog } from "@/components/delete-task-dialog";
import type { CrossProjectRecentlyActiveTaskSwitcherHostContextValue } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import {
	doesPostDeployVerificationDoneEntryGateRequireClosureReasonsForTask,
	isMoveIntoDoneFailureMessageRejectedByPostDeployVerificationDoneEntryGate,
} from "@/components/post-deploy-verification/post-deploy-verification-done-entry-gate-precheck";
import { PostDeployVerificationReviewBeforeMoveIntoDoneForWorkspace } from "@/components/post-deploy-verification/post-deploy-verification-review-before-move-into-done-dialog";
import { SkipValidationConfirmDialog } from "@/components/skip-validation-confirm-dialog";
import type { TaskCardActionHandlerBundle } from "@/components/task-card-business-props";
import { TaskCommentBeforeMoveIntoDoneDialog } from "@/components/task-comment-before-move-into-done-dialog";
import { TaskPinboardPinReasonDialog } from "@/components/task-pinboard-pin-reason-dialog";
import { type UseInitiativesOptions, useInitiatives } from "@/hooks/use-initiatives";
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
	setTaskInitiativeMembershipOfTaskCardThroughRuntime,
	setTaskPinboardPinStateOfTaskCardThroughRuntime,
	startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime,
	updateTaskCardFieldValuesThroughRuntime,
} from "@/state/task-card-action-commands-for-any-workspace";
import type { TaskCardActionCommandKind } from "@/stores/task-card-action-commands-in-flight-store";
import { resolveAgentTerminalGeometryForTaskSessionSpawn } from "@/terminal/agent-terminal-geometry-for-task-session-spawn";
import type { BoardCard, BoardColumnId } from "@/types";
import type { TaskCommentToAppendWhenMovingIntoDone } from "@/types/task-card-move-into-done-request";
import { parseRemoteProjectId } from "@/utils/peer-task-claim-card-presentation";
import {
	isRemotePeerPostDeployVerificationReadUnsupportedError,
	REMOTE_PEER_POST_DEPLOY_VERIFICATION_GATE_REQUIRES_UPGRADE_OR_OWNING_DEVICE_MESSAGE,
} from "@/utils/remote-peer-post-deploy-verification";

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
	}) => TaskCardActionHandlerBundle;
	otherProjectTaskCardActionConfirmationDialogs: ReactElement;
}

export function useTaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher({
	onRequestPinTaskCardInOtherProjectToTaskPinboard,
	onUnpinTaskCardInOtherProjectFromTaskPinboard,
	projects,
	initiativeSnapshot,
	initiativeSnapshotIsAuthoritative,
	onRequestEditBacklogTaskCardInOtherProject,
	onOpenTaskInProject,
	onNavigateToProjectBoard,
}: {
	onRequestPinTaskCardInOtherProjectToTaskPinboard?: (workspaceId: string, taskCard: BoardCard) => void;
	onUnpinTaskCardInOtherProjectFromTaskPinboard?: (workspaceId: string, taskId: string) => void;
	projects?: CrossProjectRecentlyActiveTaskSwitcherHostContextValue["projects"];
	initiativeSnapshot?: UseInitiativesOptions["initiativeSnapshot"];
	initiativeSnapshotIsAuthoritative?: UseInitiativesOptions["initiativeSnapshotIsAuthoritative"];
	onRequestEditBacklogTaskCardInOtherProject?: (workspaceId: string, taskCard: BoardCard) => void;
	onOpenTaskInProject?: (
		workspaceId: string,
		taskId: string,
		expectedTaskIncarnationCreatedAtEpochMs?: number,
	) => void;
	onNavigateToProjectBoard?: (workspaceId: string) => Promise<void>;
}): TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher {
	const [pendingPinReason, setPendingPinReason] = useState<{ workspaceId: string; taskCard: BoardCard } | null>(null);
	const { initiatives } = useInitiatives({ projects, initiativeSnapshot, initiativeSnapshotIsAuthoritative });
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
	const peerPdvReadUnsupportedFlowGenerationRef = useRef<number | null>(null);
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
			})
				.then(async (result) => {
					if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
					if (
						result.taskCardActionCommandExecutionOutcome === "command_failed" &&
						isMoveIntoDoneFailureMessageRejectedByPostDeployVerificationDoneEntryGate(
							result.commandFailureMessage,
						)
					) {
						if (peerPdvReadUnsupportedFlowGenerationRef.current === doneEntryFlowIdentity.flowGeneration) {
							showAppToast({
								intent: "danger",
								message: REMOTE_PEER_POST_DEPLOY_VERIFICATION_GATE_REQUIRES_UPGRADE_OR_OWNING_DEVICE_MESSAGE,
							});
							if (taskCommentToAppendWhenMovingIntoDone)
								returnToEditingTaskComment(
									taskId,
									REMOTE_PEER_POST_DEPLOY_VERIFICATION_GATE_REQUIRES_UPGRADE_OR_OWNING_DEVICE_MESSAGE,
									taskCommentToAppendWhenMovingIntoDone.taskCommentEntryId,
								);
							return;
						}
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
		) => {
			if (reviewPrecheckInFlightRef.current) return;
			reviewPrecheckInFlightRef.current = true;
			const doneEntryFlowIdentity: OtherProjectMoveIntoDoneFlowIdentity = {
				workspaceId,
				taskId: taskCard.id,
				expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
				flowGeneration: ++doneEntryFlowGenerationRef.current,
			};
			activeDoneEntryFlowIdentityRef.current = doneEntryFlowIdentity;
			setPendingVerificationReview(null);
			setIsVerificationClosureSubmitting(false);
			try {
				let activeGroup = null;
				try {
					const state = await getRuntimeTrpcClient(workspaceId).deployment.getPostDeployVerificationState.query(
						{},
					);
					if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
					activeGroup =
						state.deploymentGroups.find(
							(group) => group.workspaceId === workspaceId && group.deploymentId === state.activeDeploymentId,
						) ?? null;
				} catch (precheckError) {
					if (activeDoneEntryFlowIdentityRef.current !== doneEntryFlowIdentity) return;
					if (!isRemotePeerPostDeployVerificationReadUnsupportedError(workspaceId, precheckError)) {
						throw precheckError;
					}
					peerPdvReadUnsupportedFlowGenerationRef.current = doneEntryFlowIdentity.flowGeneration;
				}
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
			boardColumnIdContainingTaskCard,
			taskCardActionCommandKindInFlight,
		}: {
			workspaceId: string;
			taskCard: BoardCard;
			boardColumnIdContainingTaskCard: BoardColumnId;
			taskCardActionCommandKindInFlight: TaskCardActionCommandKind | null;
		}): TaskCardActionHandlerBundle => {
			const isRemoteWorkspace = Boolean(parseRemoteProjectId(workspaceId));
			const projectForWorkspace = projects?.find((project) => project.id === workspaceId);
			const owningPeer = projectForWorkspace?.owningPeerKanbanInstance;
			const isPeerProjectWriteDisabled =
				isRemoteWorkspace &&
				(!owningPeer ||
					owningPeer.reachabilityStatus !== "reachable" ||
					owningPeer.grantedPermissionLevel === "read" ||
					owningPeer.grantedPermissionLevel == null ||
					owningPeer.peerProtocolVersionCompatible === false);
			return {
				resolveTaskWorkspaceAbsoluteDirectoryPath: async (card) =>
					(
						await fetchTaskWorkspaceInfoForWorkspace(workspaceId, {
							taskId: card.id,
							baseRef: card.baseRef,
							worktreeMode: card.worktreeMode,
						})
					).path,
				onStartTask: isPeerProjectWriteDisabled
					? undefined
					: (taskId) => {
							void startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime({
								workspaceId,
								taskId,
								expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
								agentTerminalGeometryForTaskSessionSpawn:
									resolveAgentTerminalGeometryForTaskSessionSpawn(taskId),
							}).then((result) => {
								reportTaskCardActionCommandFailure("start the task", result);
								// 与当前项目的启动同口径：runtime 受理了但没起成会话（含「已有对话，拒绝全新开局」）时把原因报出来。
								if (
									result.taskCardActionCommandExecutionOutcome === "command_completed_by_runtime" &&
									(result.response.agentSessionStartOutcome === "task_worktree_ensure_failed" ||
										result.response.agentSessionStartOutcome === "agent_session_start_failed" ||
										result.response.agentSessionStartOutcome ===
											"agent_session_has_prior_conversation_so_fresh_start_was_refused")
								)
									notifyError(
										result.response.agentSessionStartFailureMessage ?? "Could not start task session.",
									);
							});
						},
				onMoveToTrashTask: isPeerProjectWriteDisabled ? undefined : () => openTaskComment(workspaceId, taskCard),
				onMoveToValidationTask: isPeerProjectWriteDisabled
					? undefined
					: (taskId) => {
							void moveTaskCardBetweenNonTrashColumnsThroughRuntime({
								workspaceId,
								taskId,
								expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
								targetBoardColumnId: "validation",
							}).then((result) => reportTaskCardActionCommandFailure("move the task to Validation", result));
						},
				onMoveToReviewTask: isPeerProjectWriteDisabled
					? undefined
					: (taskId) => {
							// Validation → Review 是撤回验证这一步（纯看板重新归类）；In Progress → Review 是交还回合。
							if (boardColumnIdContainingTaskCard === "validation") {
								void moveTaskCardBetweenNonTrashColumnsThroughRuntime({
									workspaceId,
									taskId,
									expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
									targetBoardColumnId: "review",
								}).then((result) => reportTaskCardActionCommandFailure("move the task back to Review", result));
								return;
							}
							void moveTaskCardIntoReviewByHandingTurnToUserThroughRuntime({
								workspaceId,
								taskId,
								expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
							}).then((result) => reportTaskCardActionCommandFailure("move the task to Review", result));
						},
				onRestoreFromTrashTask: isPeerProjectWriteDisabled
					? undefined
					: (taskId) => {
							void restoreTaskCardFromDoneIntoReviewResumingAgentSessionThroughRuntime({
								workspaceId,
								taskId,
								expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
								agentTerminalGeometryForTaskSessionSpawn:
									resolveAgentTerminalGeometryForTaskSessionSpawn(taskId),
							}).then((result) => reportTaskCardActionCommandFailure("重新打开已结案任务", result));
						},
				onDeleteTask: isPeerProjectWriteDisabled
					? undefined
					: () => setPendingDeleteConfirmation({ workspaceId, taskCard }),
				onCancelAutomaticTaskAction: isPeerProjectWriteDisabled
					? undefined
					: (taskId) => {
							void updateTaskCardFieldValuesThroughRuntime({
								workspaceId,
								taskId,
								expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
								taskCardFieldValuePatch: { autoReviewEnabled: false },
							}).then((result) => reportTaskCardActionCommandFailure("cancel the automatic action", result));
						},
				onSaveTitle: isPeerProjectWriteDisabled
					? undefined
					: (taskId, title) => {
							void updateTaskCardFieldValuesThroughRuntime({
								workspaceId,
								taskId,
								expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
								taskCardFieldValuePatch: { title: title.trim() === "" ? null : title },
							}).then((result) => reportTaskCardActionCommandFailure("rename the task", result));
						},
				onEditTask:
					isPeerProjectWriteDisabled || !onRequestEditBacklogTaskCardInOtherProject
						? undefined
						: (card) => onRequestEditBacklogTaskCardInOtherProject(workspaceId, card),
				onRequestPinToTaskPinboard: isPeerProjectWriteDisabled
					? undefined
					: () =>
							onRequestPinTaskCardInOtherProjectToTaskPinboard
								? onRequestPinTaskCardInOtherProjectToTaskPinboard(workspaceId, taskCard)
								: setPendingPinReason({ workspaceId, taskCard }),
				initiatives,
				onSetTaskInitiative: isRemoteWorkspace
					? undefined
					: (taskId, initiativeId) => {
							void setTaskInitiativeMembershipOfTaskCardThroughRuntime({
								workspaceId,
								taskId,
								initiativeId,
								expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
							}).then((result) => reportTaskCardActionCommandFailure("更新 Initiative", result));
						},
				onSetTaskShelvingState: isPeerProjectWriteDisabled
					? undefined
					: (taskId, isShelved) => {
							void setTaskCardShelvingStateThroughRuntime({
								workspaceId,
								taskId,
								isShelved,
								expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
							}).then((result) => reportTaskCardActionCommandFailure("更新搁置状态", result));
						},
				onUnpinFromTaskPinboard: isPeerProjectWriteDisabled
					? undefined
					: (taskId) =>
							onUnpinTaskCardInOtherProjectFromTaskPinboard
								? onUnpinTaskCardInOtherProjectFromTaskPinboard(workspaceId, taskId)
								: void setTaskPinboardPinStateOfTaskCardThroughRuntime({
										workspaceId,
										taskId,
										expectedTaskIncarnationCreatedAtEpochMs: taskCard.createdAt,
										taskPinboardPinChange: { taskPinboardPinAction: "unpin_task_card" },
									}).then((result) => reportTaskCardActionCommandFailure("更新置顶状态", result)),
				moveToTrashLoadingById: {
					[taskCard.id]:
						taskCardActionCommandKindInFlight ===
						"move_task_card_into_done_stopping_sessions_and_deleting_worktree",
				},
				moveToValidationLoadingById: {
					[taskCard.id]:
						taskCardActionCommandKindInFlight ===
						"move_task_card_between_non_trash_columns_without_session_side_effects",
				},
				// In Progress 卡交还回合、Validation 卡撤回验证（无会话副作用的移列）都由「移到 Review」按钮发起；
				// 卡体按所在列只取其一，这里两种在途都算。
				moveToReviewLoadingById: {
					[taskCard.id]:
						taskCardActionCommandKindInFlight === "move_task_card_into_review_by_handing_turn_to_user" ||
						taskCardActionCommandKindInFlight ===
							"move_task_card_between_non_trash_columns_without_session_side_effects",
				},
			};
		},
		[
			openTaskComment,
			moveTaskCardInOtherProjectIntoDone,
			requestOtherProjectDoneWithVerificationPrecheck,
			onRequestEditBacklogTaskCardInOtherProject,
			onRequestPinTaskCardInOtherProjectToTaskPinboard,
			onUnpinTaskCardInOtherProjectFromTaskPinboard,
			initiatives,
			projects,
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
				owningPeerInstanceDisplayName={
					pendingDeleteConfirmation
						? (projects?.find((project) => project.id === pendingDeleteConfirmation.workspaceId)
								?.owningPeerKanbanInstance?.displayName ?? null)
						: null
				}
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
					}).then((result) => {
						reportTaskCardActionCommandFailure("delete the task", result);
						if (result.taskCardActionCommandExecutionOutcome === "command_completed_by_runtime") {
							for (const deleted of result.response.permanentlyDeletedTaskCards) {
								const worktreeError = deleted.taskWorktreeDeletionResult.taskWorktreeDeletionErrorMessage;
								if (worktreeError) {
									showAppToast({
										intent: "warning",
										message: `任务已从看板删除，但工作树清理失败：${worktreeError}`,
									});
								}
							}
						}
					});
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
								initialRevisitWithinMs:
									pendingPinReason.taskCard.taskPinboardPinRevisitWithinMs ??
									(pendingPinReason.taskCard.pinnedToTaskPinboardAt != null ? null : 259_200_000),
								isEditingExistingPin: pendingPinReason.taskCard.pinnedToTaskPinboardAt != null,
							}
						: null
				}
				onCancel={() => setPendingPinReason(null)}
				onConfirm={(_taskId, reason, revisitWithinMs) => {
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
							taskPinboardPinRevisitWithinMs: revisitWithinMs,
						},
					}).then((result) => reportTaskCardActionCommandFailure("更新置顶状态", result));
				}}
			/>
		</>
	);

	return { buildTaskCardActionHandlerBundleForOtherProjectTaskCard, otherProjectTaskCardActionConfirmationDialogs };
}
