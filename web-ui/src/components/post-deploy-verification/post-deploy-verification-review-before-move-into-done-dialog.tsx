import { ClipboardCheck } from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { useFloatingFormSubmissionProgress } from "@/components/floating-form-submission-progress";
import { hostNonModalFloatingForm } from "@/components/host-non-modal-floating-form";
import { useNonModalFloatingFormWindowHost } from "@/components/non-modal-floating-form-window-host-provider";
import {
	PostDeployVerificationTaskEntryWrappingRealTaskCard,
	type RealTaskCardRenderingInputsForPostDeployVerificationPanelEntries,
} from "@/components/post-deploy-verification/post-deploy-verification-task-entry-wrapping-real-task-card";
import { PostDeployVerificationUncheckedItemsClosureReasonDialog } from "@/components/post-deploy-verification/post-deploy-verification-unchecked-items-closure-reason-dialog";
import { VerificationGuidanceOverlay } from "@/components/post-deploy-verification/verification-guidance-overlay";
import { RetainedPostDeployVerificationReviewSession } from "@/components/retained-post-deploy-verification-review-session";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NonModalFormDialog as Dialog } from "@/components/ui/non-modal-form-dialog";
import { type UsePostDeployVerificationResult, usePostDeployVerification } from "@/hooks/use-post-deploy-verification";
import { usePostDeployVerificationReviewBeforeMoveIntoDone } from "@/hooks/use-post-deploy-verification-review-before-move-into-done";
import { useTaskClosureSubmissionProgress } from "@/hooks/use-task-closure-submission-progress";
import type {
	RuntimePostDeployVerificationChecklistItem,
	RuntimePostDeployVerificationDoneEntryClosureRequest,
} from "@/runtime/types";
import { findCardSelection, getTaskColumnId } from "@/state/board-state";
import type { BoardData } from "@/types";
import type {
	TaskCardMoveIntoDoneRequestHandler,
	TaskCommentToAppendWhenMovingIntoDone,
} from "@/types/task-card-move-into-done-request";
import {
	isRemotePeerPostDeployVerificationReadUnsupportedError,
	isRemotePeerPostDeployVerificationWorkspace,
	REMOTE_PEER_POST_DEPLOY_VERIFICATION_GATE_REQUIRES_UPGRADE_OR_OWNING_DEVICE_MESSAGE,
	REMOTE_PEER_POST_DEPLOY_VERIFICATION_READ_ONLY_NOTICE,
} from "@/utils/remote-peer-post-deploy-verification";

export interface PostDeployVerificationReviewBeforeMoveIntoDoneDialogProps {
	openingRequestIdentity?: unknown;
	postDeployVerificationCompletionDeploymentId?: string;
	taskCommentToAppendWhenMovingIntoDone?: TaskCommentToAppendWhenMovingIntoDone;
	onOpenTaskInProject?: (workspaceId: string, taskId: string) => void;
	onNavigateToProjectBoard?: (workspaceId: string) => void | Promise<void>;
	workspaceId: string;
	taskId: string;
	board: BoardData;
	refreshAndReadBoardBeforeCompletion?: () => Promise<BoardData>;
	verification: UsePostDeployVerificationResult;
	realTaskCardRenderingInputs: RealTaskCardRenderingInputsForPostDeployVerificationPanelEntries | null;
	submittedClosureId?: string;
	isSubmittingClosure: boolean;
	isRequestingTaskComment?: boolean;
	submissionErrorMessage?: string | null;
	runtimeRejectionRevision?: number;
	onCancel: () => void;
	onConfirmClosureRequestsBySelectedTaskId: (
		requests: Record<string, RuntimePostDeployVerificationDoneEntryClosureRequest>,
	) => void;
	onSelectTask?: () => void;
	onNavigateToBoard?: () => void | Promise<void>;
	onRequestTaskCommentBeforeMovingIntoDone?: () => void;
	continueConfirmationAfterMove?: boolean;
	onBeforeHostedClose?: (outcome: "completed" | "dismissed") => void;
}

function PostDeployVerificationReviewBeforeMoveIntoDoneForWorkspaceForm(
	props: Omit<PostDeployVerificationReviewBeforeMoveIntoDoneDialogProps, "verification"> & {
		verification?: UsePostDeployVerificationResult;
	},
): ReactElement {
	return props.verification ? (
		<PostDeployVerificationReviewBeforeMoveIntoDoneDialog {...props} verification={props.verification} />
	) : (
		<PostDeployVerificationReviewBeforeMoveIntoDoneWithWorkspaceReadModel {...props} />
	);
}

// 按需工作区读模型只在弹窗存活期间存在，不开启第二份常驻轮询或改变顶栏 PDV 项目绑定。
export function PostDeployVerificationReviewBeforeMoveIntoDoneWithWorkspaceReadModel(
	props: Omit<PostDeployVerificationReviewBeforeMoveIntoDoneDialogProps, "verification">,
): ReactElement {
	const verification = usePostDeployVerification(props.workspaceId, {
		pollingEnabled: false,
		showDeploymentNotifications: false,
		alwaysLoadActiveGroupDetails: true,
	});
	return <PostDeployVerificationReviewBeforeMoveIntoDoneDialog {...props} verification={verification} />;
}

export function PostDeployVerificationReviewBeforeMoveIntoDoneDialog(
	props: PostDeployVerificationReviewBeforeMoveIntoDoneDialogProps,
): ReactElement {
	const {
		workspaceId,
		taskId,
		board,
		verification,
		realTaskCardRenderingInputs,
		onCancel,
		onSelectTask,
		onNavigateToBoard,
	} = props;
	const review = usePostDeployVerificationReviewBeforeMoveIntoDone(props);
	const isRemoteWorkspace = isRemotePeerPostDeployVerificationWorkspace(workspaceId);
	const [guidedManualItem, setGuidedManualItem] = useState<RuntimePostDeployVerificationChecklistItem | null>(null);
	const task =
		verification.activeGroup?.workspaceId === workspaceId
			? verification.activeGroup.tasks.find((entry) => entry.taskId === taskId)
			: null;
	const [guidanceNavigationError, setGuidanceNavigationError] = useState<string | null>(null);
	const [isGuidanceNavigationPending, setIsGuidanceNavigationPending] = useState(false);
	const deploymentId = verification.activeGroup?.deploymentId ?? verification.activeDeploymentId ?? undefined;
	useEffect(() => {
		setGuidedManualItem(null);
	}, [workspaceId, taskId, deploymentId]);
	const isVerificationScriptRunning = !!task?.checklist.some((item) => item.run?.status === "running");
	const isClosureSubmitting = props.isSubmittingClosure || review.isPreparingCompletion;
	const effectiveSubmissionErrorMessage = review.completionError ?? props.submissionErrorMessage ?? null;
	const rawVerificationLoadError =
		verification.loadError ??
		(deploymentId ? (verification.deploymentGroupDetailsErrors?.[deploymentId] ?? null) : null);
	const effectiveVerificationLoadError =
		rawVerificationLoadError &&
		isRemotePeerPostDeployVerificationReadUnsupportedError(workspaceId, rawVerificationLoadError)
			? REMOTE_PEER_POST_DEPLOY_VERIFICATION_GATE_REQUIRES_UPGRADE_OR_OWNING_DEVICE_MESSAGE
			: rawVerificationLoadError;
	const submissionProgress = useFloatingFormSubmissionProgress();
	const closureRequestId =
		props.submittedClosureId ?? props.taskCommentToAppendWhenMovingIntoDone?.closure?.closureRequestId;
	const createdAt = findCardSelection(board, taskId)?.card.createdAt;
	const closureProgressTarget =
		props.isSubmittingClosure && closureRequestId && createdAt !== undefined
			? { workspaceId, taskId, expectedTaskIncarnationCreatedAtEpochMs: createdAt, closureRequestId }
			: undefined;
	const closureProgress = useTaskClosureSubmissionProgress(submissionProgress.progress, closureProgressTarget);
	const wasClosureSubmittingRef = useRef(false);
	useEffect(() => {
		const isOpen = review.phase === "verification" && guidedManualItem === null;
		if (!isOpen) {
			wasClosureSubmittingRef.current = false;
			submissionProgress.clear();
			return;
		}
		if (isClosureSubmitting) {
			const stageId = props.isSubmittingClosure ? "moving_to_done" : "preparing_closure";
			const label = props.isSubmittingClosure ? "正在提交结案并移入 Done…" : "正在刷新并校验结案条件…";
			if (!wasClosureSubmittingRef.current) {
				wasClosureSubmittingRef.current = true;
				submissionProgress.begin({
					currentStageLabel: label,
					stages: [
						{ id: "preparing_closure", label: "校验核对项与任务状态" },
						{ id: "moving_to_done", label: "提交结案并移入 Done" },
					],
					activeStageId: stageId,
					diagnostics: { workspaceId, taskId },
				});
			} else {
				submissionProgress.advanceStage(stageId, { currentStageLabel: label });
			}
			return;
		}
		if (wasClosureSubmittingRef.current) {
			wasClosureSubmittingRef.current = false;
			if (effectiveSubmissionErrorMessage) {
				submissionProgress.fail(effectiveSubmissionErrorMessage, { diagnostics: { workspaceId, taskId } });
			} else {
				submissionProgress.clear();
			}
		}
	}, [
		review.phase,
		guidedManualItem,
		isClosureSubmitting,
		props.isSubmittingClosure,
		effectiveSubmissionErrorMessage,
		workspaceId,
		taskId,
		submissionProgress.begin,
		submissionProgress.advanceStage,
		submissionProgress.fail,
		submissionProgress.clear,
	]);
	const isBusy =
		isGuidanceNavigationPending ||
		props.isSubmittingClosure ||
		Boolean(props.isRequestingTaskComment) ||
		review.isPreparingCompletion ||
		verification.isVerificationWriteInFlight ||
		isVerificationScriptRunning;
	const returnToTask = () => {
		onSelectTask?.();
	};
	const requestReviewedMoveIntoDone = (options?: Parameters<TaskCardMoveIntoDoneRequestHandler>[1]) => {
		if (isBusy) return;
		if (options?.requestTaskCommentBeforeMovingIntoDone) {
			props.onRequestTaskCommentBeforeMovingIntoDone?.();
			return;
		}
		review.continueAfterVerification();
	};
	// Done 只继续当前流程，不能再次调用主看板的入口，避免递归打开核对弹窗。
	const taskCardRenderingInputs =
		realTaskCardRenderingInputs?.realTaskCardRenderingInputsBoardSourceKind ===
		"current_project_board_hydrated_in_browser"
			? {
					...realTaskCardRenderingInputs,
					currentProjectTaskCardActionHandlers: {
						...realTaskCardRenderingInputs.currentProjectTaskCardActionHandlers,
						onMoveToTrashTask: (_taskId: string, options?: Parameters<TaskCardMoveIntoDoneRequestHandler>[1]) =>
							requestReviewedMoveIntoDone(options),
						moveToTrashLoadingById: { [taskId]: isBusy },
					},
				}
			: realTaskCardRenderingInputs;
	return (
		<>
			<Dialog
				open={review.phase === "verification" && guidedManualItem === null}
				collapseControlLabel="结案前核对"
				submissionProgress={closureProgress}
				onOpenChange={(open) => {
					if (!open && !isBusy) onCancel();
				}}
				contentClassName="!max-w-2xl"
			>
				<DialogHeader title="结案前核对" icon={<ClipboardCheck size={16} />} />
				<DialogBody className="space-y-3">
					{isRemoteWorkspace ? (
						<p
							role="note"
							data-remote-peer-post-deploy-verification-read-only-notice=""
							className="rounded-md border border-border bg-surface-2 px-3 py-2 text-xs text-text-secondary"
						>
							{REMOTE_PEER_POST_DEPLOY_VERIFICATION_READ_ONLY_NOTICE}
						</p>
					) : null}
					{task && deploymentId ? (
						<PostDeployVerificationTaskEntryWrappingRealTaskCard
							postDeployVerificationTask={task}
							board={board}
							realTaskCardRenderingInputs={taskCardRenderingInputs}
							retainedDeploymentGroupsByDeploymentId={
								new Map(verification.historyGroups.map((group) => [group.deploymentId, group]))
							}
							interactive
							checklistMutationsReadOnly={isRemoteWorkspace}
							checklistInitiallyExpanded
							isCompleting={isBusy}
							completionActionRendering="review_before_move_into_done"
							onToggleChecklistItem={(itemId, checked) => {
								if (isRemoteWorkspace) return;
								void verification.toggleChecklistItem(deploymentId, taskId, itemId, checked);
							}}
							onAddCustomChecklistItem={(label) => {
								if (isRemoteWorkspace) return;
								void verification.addCustomChecklistItem(deploymentId, taskId, label);
							}}
							onRemoveCustomChecklistItem={(itemId) => {
								if (isRemoteWorkspace) return;
								void verification.removeCustomChecklistItem(deploymentId, taskId, itemId);
							}}
							onRunVerificationItem={(itemId) => {
								if (isRemoteWorkspace) return;
								void verification.runVerificationItem(deploymentId, taskId, itemId);
							}}
							onRequestComplete={requestReviewedMoveIntoDone}
							onSelectTask={returnToTask}
							onNavigateToBoard={() => onNavigateToBoard?.()}
							onRequestGuidedManualVerification={
								isRemoteWorkspace
									? undefined
									: (item, locate) => {
											setGuidanceNavigationError(null);
											setIsGuidanceNavigationPending(true);
											void Promise.resolve()
												.then(locate)
												.then(() => setGuidedManualItem(item))
												.catch((error: unknown) => {
													setGuidanceNavigationError(
														error instanceof Error ? error.message : "导航到核对目标失败，请重试",
													);
												})
												.finally(() => setIsGuidanceNavigationPending(false));
										}
							}
						/>
					) : (
						<p role="status" className="text-sm text-text-secondary">
							{verification.hasLoadedOnce ? "尚未读到该任务的核对清单，请刷新后重试。" : "正在加载核对清单…"}
						</p>
					)}
					{getTaskColumnId(board, taskId) === "review" || getTaskColumnId(board, taskId) === "in_progress" ? (
						<p className="text-xs text-status-orange">
							该任务不在 Validation 列；结案将跳过 Validation 列，同时停止会话、清理 worktree。
						</p>
					) : null}
					{getTaskColumnId(board, taskId) === "in_progress" ? (
						<label className="flex items-start gap-2 text-xs text-text-primary">
							<input
								type="checkbox"
								checked={review.inProgressSessionStopAcknowledged}
								disabled={isBusy}
								onChange={(event) => review.setInProgressSessionStopAcknowledged(event.target.checked)}
							/>
							我已了解 In Progress 任务的会话可能仍在运行，结案会停止会话并清理 worktree。
						</label>
					) : null}
					{guidanceNavigationError || effectiveSubmissionErrorMessage || effectiveVerificationLoadError ? (
						<p role="alert" className="text-sm text-status-red">
							{guidanceNavigationError ?? effectiveSubmissionErrorMessage ?? effectiveVerificationLoadError}
						</p>
					) : null}
				</DialogBody>
				<DialogFooter>
					{!task || rawVerificationLoadError || isVerificationScriptRunning ? (
						<Button
							disabled={
								props.isSubmittingClosure ||
								review.isPreparingCompletion ||
								verification.isVerificationWriteInFlight
							}
							onClick={() => {
								void verification.refreshAndReadActiveGroup().catch(() => {});
							}}
						>
							刷新核对清单
						</Button>
					) : null}
					<Button disabled={props.isSubmittingClosure || review.isPreparingCompletion} onClick={onCancel}>
						取消
					</Button>
				</DialogFooter>
			</Dialog>
			{review.hasVisitedClosureReasons ? (
				<PostDeployVerificationUncheckedItemsClosureReasonDialog
					open={review.phase === "closure_reasons"}
					dialogTitle="带原因结案"
					closureProgressTarget={closureProgressTarget}
					submissionErrorMessage={props.submissionErrorMessage}
					taskEntries={review.taskEntries}
					taskEntrySelectionMode="single_task_entry_always_included"
					isSubmittingClosure={props.isSubmittingClosure}
					onReturnToVerification={review.returnToVerification}
					onCancel={onCancel}
					onConfirmClosureRequestsBySelectedTaskId={review.confirmClosureRequests}
				/>
			) : null}
			{guidedManualItem?.guidance ? (
				<VerificationGuidanceOverlay
					label={guidedManualItem.label}
					guidance={guidedManualItem.guidance}
					onConfirmObserved={() => {
						if (deploymentId)
							void verification.toggleChecklistItem(deploymentId, taskId, guidedManualItem.id, true);
						setGuidedManualItem(null);
					}}
					onReportFailed={() => setGuidedManualItem(null)}
					onClose={() => setGuidedManualItem(null)}
				/>
			) : null}
		</>
	);
}

const HostedVerificationReviewEntry = hostNonModalFloatingForm(RetainedPostDeployVerificationReviewSession, {
	formKind: "verification-review",
	openingRequestIdentity: (props) => props.openingRequestIdentity,
	isOpen: () => true,
	instanceIdentity: (props) =>
		JSON.stringify([props.workspaceId, props.taskId, findCardSelection(props.board, props.taskId)?.card.createdAt]),
	ownership: (props) => ({
		workspaceId: props.workspaceId,
		taskId: props.taskId,
		taskIncarnationCreatedAtEpochMs: findCardSelection(props.board, props.taskId)?.card.createdAt,
	}),
	withClose: (props, close) => ({ ...props, onCancel: close }),
	onClosed: (props) => props.onCancel(),
});
export function PostDeployVerificationReviewBeforeMoveIntoDoneForWorkspace(
	props: React.ComponentProps<typeof PostDeployVerificationReviewBeforeMoveIntoDoneForWorkspaceForm>,
) {
	const host = useNonModalFloatingFormWindowHost();
	return host ? (
		<HostedVerificationReviewEntry {...props} />
	) : (
		<PostDeployVerificationReviewBeforeMoveIntoDoneForWorkspaceForm {...props} />
	);
}
