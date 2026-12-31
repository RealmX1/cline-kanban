import { type ComponentProps, useRef, useState } from "react";
import {
	hasPendingPostDeployVerificationItems,
	isPostDeployVerificationTaskAwaitingVerification,
} from "@/components/post-deploy-verification/post-deploy-verification-active-deployment-group-tasks-grouped-by-deployment-attribution-zone";
import { buildPostDeployVerificationDoneEntryClosureDialogTaskEntriesFromReadModelAndBoard } from "@/components/post-deploy-verification/post-deploy-verification-done-entry-closure-dialog-task-entries-from-read-model-and-board";
import {
	describePostDeployVerificationDoneEntryGateRejectionForHumans,
	doesPostDeployVerificationDoneEntryGateRequireClosureReasonsForTask,
	isMoveIntoDoneFailureMessageRejectedByPostDeployVerificationDoneEntryGate,
} from "@/components/post-deploy-verification/post-deploy-verification-done-entry-gate-precheck";
import { PostDeployVerificationReviewBeforeMoveIntoDoneDialog } from "@/components/post-deploy-verification/post-deploy-verification-review-before-move-into-done-dialog";
import { PostDeployVerificationUncheckedItemsClosureReasonDialog } from "@/components/post-deploy-verification/post-deploy-verification-unchecked-items-closure-reason-dialog";
import { TaskCommentBeforeMoveIntoDoneDialogForm } from "@/components/task-comment-before-move-into-done-dialog";
import { usePostDeployVerification } from "@/hooks/use-post-deploy-verification";
import { readTaskCardWithBoardColumnInWorkspace } from "@/runtime/task-card-action-query";
import type { RuntimePostDeployVerificationDoneEntryClosureRequest } from "@/runtime/types";
import {
	type BoundFloatingFormTaskClosureCompletionReceipt,
	completeTaskClosureFromBoundFloatingForm,
} from "@/state/complete-task-closure-from-bound-floating-form";
import type { BoardData } from "@/types";
import type { TaskCommentToAppendWhenMovingIntoDone } from "@/types/task-card-move-into-done-request";
import {
	isRemotePeerPostDeployVerificationReadUnsupportedError,
	isRemotePeerPostDeployVerificationWorkspace,
	REMOTE_PEER_POST_DEPLOY_VERIFICATION_GATE_REQUIRES_UPGRADE_OR_OWNING_DEVICE_MESSAGE,
	REMOTE_PEER_POST_DEPLOY_VERIFICATION_STATE_UNAVAILABLE_NOTICE,
} from "@/utils/remote-peer-post-deploy-verification";

/** 结案 controller 与窗口绑定，背景看板的重置不能改变提交目标或吞掉表单。 */
export function RetainedTaskClosureFormSession(props: ComponentProps<typeof TaskCommentBeforeMoveIntoDoneDialogForm>) {
	const request = props.controller.request;
	const verification = usePostDeployVerification(request?.workspaceId ?? null, {
		pollingEnabled: false,
		showDeploymentNotifications: false,
		alwaysLoadActiveGroupDetails: true,
	});
	const [review, setReview] = useState<{
		board: BoardData;
		comment: TaskCommentToAppendWhenMovingIntoDone;
		hasVerification: boolean;
		confirmationGroup?: typeof verification.activeGroup;
		peerPdvReadUnsupported: boolean;
	} | null>(null);
	const completionReceipt = useRef<BoundFloatingFormTaskClosureCompletionReceipt>({ moveCompleted: false });
	const peerPdvReadUnsupportedRef = useRef(false);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	if (!request) return null;
	const readBoundTaskBoard = async (): Promise<BoardData> => {
		const found = await readTaskCardWithBoardColumnInWorkspace(
			request.workspaceId,
			request.taskId,
			request.expectedTaskIncarnationCreatedAtEpochMs,
		);
		if (
			found.taskCardLookupOutcome !== "task_card_found_on_workspace_board" ||
			found.taskCardSnapshot.taskCard.createdAt !== request.expectedTaskIncarnationCreatedAtEpochMs
		)
			throw new Error("原任务身份已失效，填写内容已保留，未提交结案。");
		return {
			columns: [
				{
					id: found.taskCardSnapshot.boardColumnIdContainingTaskCard,
					title: "任务",
					cards: [found.taskCardSnapshot.taskCard],
				},
			],
		};
	};
	const complete = async (
		comment: TaskCommentToAppendWhenMovingIntoDone,
		closure?: RuntimePostDeployVerificationDoneEntryClosureRequest,
		boardForFallbackReview?: BoardData,
	) => {
		setSubmitting(true);
		setError(null);
		try {
			await completeTaskClosureFromBoundFloatingForm({
				workspaceId: request.workspaceId,
				taskId: request.taskId,
				expectedTaskIncarnationCreatedAtEpochMs: request.expectedTaskIncarnationCreatedAtEpochMs,
				taskCommentToAppendWhenMovingIntoDone: comment,
				postDeployVerificationDoneEntryClosure: closure,
				verification,
				completionDeploymentId: props.postDeployVerificationCompletionDeploymentId,
				receipt: completionReceipt.current,
			});
			props.controller.cancel();
		} catch (failure) {
			const rawMessage = failure instanceof Error ? failure.message : String(failure);
			const isPdvGateRejection =
				isMoveIntoDoneFailureMessageRejectedByPostDeployVerificationDoneEntryGate(rawMessage);
			if (isPdvGateRejection && !peerPdvReadUnsupportedRef.current) {
				const humanMessage = describePostDeployVerificationDoneEntryGateRejectionForHumans(rawMessage);
				setError(humanMessage);
				const refreshedBoard = boardForFallbackReview ?? review?.board ?? null;
				if (refreshedBoard) {
					void verification.refreshAndReadActiveGroup().catch(() => {});
					setReview({
						board: refreshedBoard,
						comment,
						hasVerification: true,
						peerPdvReadUnsupported: false,
					});
				}
				return;
			}
			const displayMessage =
				isPdvGateRejection && peerPdvReadUnsupportedRef.current
					? REMOTE_PEER_POST_DEPLOY_VERIFICATION_GATE_REQUIRES_UPGRADE_OR_OWNING_DEVICE_MESSAGE
					: rawMessage;
			setError(displayMessage);
			throw displayMessage === rawMessage ? failure : new Error(displayMessage);
		} finally {
			setSubmitting(false);
		}
	};
	const confirmReview = (requests: Record<string, RuntimePostDeployVerificationDoneEntryClosureRequest>) => {
		if (!review || submitting) return;
		void complete(review.comment, requests[request.taskId], review.board).catch(() => {});
	};
	return (
		<>
			<TaskCommentBeforeMoveIntoDoneDialogForm
				{...props}
				controller={{
					...props.controller,
					request: { ...request, phase: review ? "awaiting_confirmation" : "editing" },
				}}
				onSubmit={async (commentText, closure) => {
					if (props.prepareClosurePayloadOnly) {
						await props.onSubmit(commentText, closure);
						props.controller.cancel();
						return;
					}
					setError(null);
					const board = await readBoundTaskBoard();
					peerPdvReadUnsupportedRef.current = false;
					let group: Awaited<ReturnType<typeof verification.refreshAndReadActiveGroup>> = null;
					try {
						group = await verification.refreshAndReadActiveGroup();
					} catch (precheckError) {
						if (!isRemotePeerPostDeployVerificationReadUnsupportedError(request.workspaceId, precheckError)) {
							throw precheckError;
						}
						peerPdvReadUnsupportedRef.current = true;
					}
					const comment = {
						taskCommentEntryId: request.taskCommentEntryId,
						commentText: commentText.trim() || closure?.details.reason || "记录任务结案结果",
						closure,
					};
					const verificationTask = group?.tasks.find((entry) => entry.taskId === request.taskId) ?? null;
					// 远端任务核对弹窗仅只读，只在仍受未勾项门禁约束时打开；本机任务仅对仍待核对条目打开，
					// 避免已移出核对或从 Done 重开的任务进入没有确认按钮的死胡同。
					const hasVerification = isRemotePeerPostDeployVerificationWorkspace(request.workspaceId)
						? doesPostDeployVerificationDoneEntryGateRequireClosureReasonsForTask(group, request.taskId)
						: verificationTask !== null && hasPendingPostDeployVerificationItems(verificationTask);
					if (hasVerification || board.columns[0]?.id !== "validation")
						setReview({
							board,
							comment,
							hasVerification,
							confirmationGroup:
								verificationTask &&
								!verificationTask.doneEntryClosureAuthorizationInFlight &&
								isPostDeployVerificationTaskAwaitingVerification(verificationTask)
									? group
									: null,
							peerPdvReadUnsupported: peerPdvReadUnsupportedRef.current,
						});
					else await complete(comment, undefined, board);
				}}
			/>
			{review &&
				(review.hasVerification ? (
					<PostDeployVerificationReviewBeforeMoveIntoDoneDialog
						workspaceId={request.workspaceId}
						taskId={request.taskId}
						board={review.board}
						taskCommentToAppendWhenMovingIntoDone={review.comment}
						verification={verification}
						refreshAndReadBoardBeforeCompletion={readBoundTaskBoard}
						continueConfirmationAfterMove={
							completionReceipt.current.moveCompleted ||
							completionReceipt.current.moveSubmissionAttempted === true
						}
						realTaskCardRenderingInputs={null}
						isSubmittingClosure={submitting}
						submissionErrorMessage={error}
						onCancel={() => setReview(null)}
						onConfirmClosureRequestsBySelectedTaskId={confirmReview}
					/>
				) : (
					<PostDeployVerificationUncheckedItemsClosureReasonDialog
						dialogTitle="确认任务结案"
						closureProgressTarget={request}
						submissionErrorMessage={error}
						verificationStateUnavailableNotice={
							review.peerPdvReadUnsupported
								? REMOTE_PEER_POST_DEPLOY_VERIFICATION_STATE_UNAVAILABLE_NOTICE
								: null
						}
						taskEntries={buildPostDeployVerificationDoneEntryClosureDialogTaskEntriesFromReadModelAndBoard({
							taskIds: [request.taskId],
							board: review.board,
							deploymentGroupContainingTasks: review.confirmationGroup ?? null,
						})}
						taskEntrySelectionMode="single_task_entry_always_included"
						isSubmittingClosure={submitting}
						onCancel={() => setReview(null)}
						onConfirmClosureRequestsBySelectedTaskId={confirmReview}
					/>
				))}
		</>
	);
}
