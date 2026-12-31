import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { setTimeout as waitForProcessExit } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";
import { submittedPromptSha256 } from "../agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import { fingerprintBacklogTaskStartReadinessInput } from "../backlog-task-start-readiness/backlog-task-start-readiness-evidence";
import {
	type BacklogTaskStartReadinessOperation,
	readBacklogTaskStartReadinessOperation,
	writeBacklogTaskStartReadinessOperation,
} from "../backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import {
	assertBacklogTaskReadinessReportStillCurrent,
	assertBacklogTaskStartInputStillCurrent,
	assertBacklogTaskStartNotStoppedAtLaunchBoundary,
	BacklogTaskStartReadinessRuntimeClosingError,
	observeBacklogTaskInitialLaunchReceipt,
	prepareBacklogTaskStartReadiness,
} from "../backlog-task-start-readiness/backlog-task-start-readiness-service";
import { resolveInitialPromptRecovery } from "../backlog-task-start-readiness/initial-prompt-recovery";
import {
	collectTaskConversationSessionActivityObservations,
	resolveCurrentAgentProcessUserTurnIdleRetentionStarted,
} from "../core/agent-conversation-activity-observation";
import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeInitiative,
	RuntimeTaskCardActionMoveIntoDoneRequest,
	RuntimeTaskCardActionMoveIntoDoneResponse,
	RuntimeTaskCardActionPermanentlyDeleteResponse,
	RuntimeTaskCardActionRestoreFromDoneResponse,
	RuntimeTaskCardActionResumeMainAgentSessionResponse,
	RuntimeTaskCardActionStartAgentSessionResponse,
	RuntimeTaskCardMainAgentSessionResumeOutcome,
	RuntimeTaskCardRestoreFromDoneOutcome,
	RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries,
	RuntimeTaskSessionSummary,
	RuntimeTaskWorktreeDeletionResultOfTaskCardAction,
	RuntimeTaskWorktreeMode,
	WorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../core/api-contract";
import {
	runtimeTaskCardActionMoveIntoDoneRequestSchema,
	runtimeTaskCardActionRestoreFromDoneRequestSchema,
} from "../core/api-contract";
import type { BacklogTaskStartReadinessReview } from "../core/backlog-task-start-readiness-contract";
import {
	type CodexNativeAgentTurnExecutionObservation,
	canCorrectCodexReviewMisclassificationForSameNativeTurn,
	isCurrentCodexNativeAgentTurnExecutionObservation,
} from "../core/codex-native-agent-turn-execution-observation";
import type { WebUiBoardMutationInitiator } from "../core/kanban-web-ui-page-load-request-origin-nonce";
import { resolveTaskCardMainSessionNativeConversationDivergence } from "../core/peer-task-claim-contract";
import { POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX } from "../core/post-deploy-verification-done-entry-closure-contract";
import { createPriorAgentConversationResumption } from "../core/prior-agent-conversation-resumption";
import { isRetiredAutoReviewCompletion, RETIRED_AUTO_REVIEW_DONE_MESSAGE } from "../core/retired-auto-review";
import {
	isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation,
	isTaskCardMainSessionNeverSuccessfullyLaunched,
	resolvePreferredTaskSessionSummary,
	resolveSessionFacets,
} from "../core/session-activity";
import { projectTaskBoardAfterAcceptedMainConversationInput } from "../core/task-board-accepted-agent-conversation-input";
import {
	deleteTasksFromBoard,
	incompatibleTaskStartupSettings,
	moveTaskToColumn,
	reorderTaskWithinBoardColumn,
	updateTask,
} from "../core/task-board-mutations";
import {
	canTaskCardInBoardColumnHostLiveTaskAgentSession,
	isTaskCardBoardPlacementChangeAllowedWithoutSessionSideEffects,
} from "../core/task-card-action-board-column-transitions";
import {
	buildRuntimeUpdateTaskInputFromThreeStateTaskCardFieldValuePatch,
	resolveRuntimeUpdateTaskInputFromTaskCardFieldUpdateAgainstLatestTaskCard,
} from "../core/task-card-field-patch-resolution";
import {
	isTaskClosureOperationProgressActive,
	isTaskClosureOrReopeningOperationActive,
	isTaskReopeningOperationActive,
	type TaskClosureRecord,
	taskClosureDetailsSchema,
	taskClosureRequestSchema,
} from "../core/task-closure-contract";
import { validateExternalWorkflowRunBindingUpdate } from "../core/task-external-workflow-run-binding";
import { TaskIncarnationIdentityConflictError } from "../core/task-incarnation-identity-conflict-error";
import { setTaskInitiativeMembership } from "../core/task-initiative-membership";
import {
	doesConversationSessionBelongToTask,
	resolveMainTaskConversationSessionId,
	resolveMainTaskConversationSessionSummaryForTaskId,
} from "../core/task-main-conversation-session-binding";
import { isTaskMainSessionHandoverSuspendingAutomaticActions } from "../core/task-main-session-handover-contract";
import { resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock } from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { pinTaskToTaskPinboard, unpinTaskFromTaskPinboard } from "../core/task-pinboard-pinning";
import {
	BACKLOG_REMAINING_WORK_NOTICE,
	buildTaskSessionStartRequestFromBoardCard,
} from "../core/task-session-start-request-from-board-card";
import { isTaskCardShelved, setTaskCardShelvingState } from "../core/task-shelving-state";
import { applyTaskStickerEntryMutationToTaskCard } from "../core/task-sticker-entry-mutation";
import { buildTaskCardDetailUserShellTerminalSessionTaskId } from "../core/user-shell-terminal-session-task-id";
import { publicMainRef } from "../cross-device-sync/public-first";
import { assertNoPendingPublication } from "../cross-device-sync/task-sync";
import type {
	authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone,
	finalizePostDeployVerificationClosureAfterTaskCardMovedIntoDone,
	revokePostDeployVerificationDoneEntryAuthorizationAfterMoveIntoDoneFailed,
} from "../deployment/post-deploy-verification-done-entry-gate";
import { removeTaskFileExchangeDirectories } from "../file-exchange/file-exchange-storage-paths";
import { assertSourceGitWorkingStateMatchesSnapshot } from "../independent-task-creation/git-working-state-snapshot";
import { assertIndependentTaskSourceLandedBeforeInitialStart } from "../independent-task-creation/source-task-landing-gate";
import type {
	KanbanActorResolutionLookups,
	KanbanRequestOriginActorEvidence,
} from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-lookups-backed-by-workspace-state-files";
import { discardAntigravityForkPromptsForDeletedTasks } from "../state/antigravity-pending-fork-prompt";
import {
	recoverPendingBacklogTaskProjectTransfers,
	transferNeverStartedBacklogTaskToProject,
} from "../state/backlog-task-project-transfer";
import { discardTaskEditDraftsForDeletedTasks } from "../state/discard-task-edit-drafts-for-tasks-removed-from-board";
import { readQueuedTaskPromptDeliveryHistoryPage } from "../state/queued-task-prompt-delivery-history-archive";
import {
	discardQueuedTaskPromptDeliveriesForTasks,
	getTaskEntries,
	readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus,
} from "../state/queued-task-prompt-delivery-store";
import type { TaskMutationIntentWithResolvedActor } from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	buildTaskMutationIntentForKanbanRuntimeSystemComponent,
	getRegisteredWorkspaceBoardPersistenceFunnelTaskMutationEventCapture,
} from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	loadPersistedWorkspaceStateById,
	loadWorkspaceBoardById,
	loadWorkspaceContextById,
	mutateWorkspaceState,
} from "../state/workspace-state";
import {
	captureAndVerifyTaskClosureArchive,
	reconcileTaskClosureVerifiedArchivePublication,
	restoreVerifiedTaskClosureArchive,
} from "../task-closure/task-closure-archive";
import {
	beginTaskClosureAutomaticSideEffect,
	completeTaskClosureAutomaticSideEffect,
	getTaskClosureAutomaticRecoveryState,
	recordTaskClosureAutomaticFailure,
	TaskClosureRecoveryPrerequisiteError,
} from "../task-closure/task-closure-automatic-recovery-policy";
import { readTaskClosureOwnedProcessExitEvidence } from "../task-closure/task-closure-failure-recovery-evidence";
import { persistTaskClosureProgressAndProjectOntoCurrentCard } from "../task-closure/task-closure-operation-progress-projection";
import {
	assertTaskClosureLifecycleNotCancelled,
	isTaskClosureLifecycleCancellationRequested,
	listTaskClosureOperations,
	readTaskClosureHistory,
	readTaskClosureOperation,
	requestTaskClosureLifecycleCancellation,
	type TaskClosureOperation,
	withTaskClosureLifecycleCancellationGuards,
	withTaskClosureLifecycleLocks,
	writeTaskClosureHistoryRecord,
	writeTaskClosureOperation,
} from "../task-closure/task-closure-operation-store";
import {
	readProcessIdentity,
	readSystemBootIdentity,
} from "../task-command-execution/task-command-execution-supervisor";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import { removeTaskScratchDirectory } from "../workspace/task-scratch-directory";
import { getTaskWorkspacePathInfo } from "../workspace/task-worktree";
import { deleteAllTaskTurnCheckpointRefs } from "../workspace/turn-checkpoints";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "./app-router";
import type { TaskCardActionPerTaskCommandSerializer } from "./task-card-action-per-task-command-serializer";
import {
	resolveTaskMutationIntentWithResolvedActorForTaskCardAction,
	type TaskCardActionTaskMutationIntentSubject,
} from "./task-card-action-task-mutation-intent-resolution";

// `taskCardAction.*`：看板卡片 per-card 动作的**唯一**服务端实现。主看板、Focus View、跨项目切换面板与 kanban CLI
// 都调这里；契约（输入 / 输出 / 错误语义）见 src/core/api-contract.ts 的 taskCardAction 一节。
//
// 动作按卡串行并持有跨进程生命周期锁；结案与永久删除先停止会话、验证归档，再进入 board 变更漏斗。
// 其他动作沿用锁外解析行动者 → board 锁内对最新 board 做纯变更（漏斗记账）→
// 写成就广播 → 锁外执行会话 / worktree 副作用（复用 runtimeApi / workspaceApi 的现成实现，不复制它们的逻辑）。
// 会话与 worktree 的执行期失败不抛错，回传在响应里；只有「请求本身不成立」（卡不存在、所在列不允许）才抛 TRPCError。

export interface CreateTaskCardActionApiDependencies {
	loadScopedRuntimeConfig?: (
		scope: RuntimeTrpcWorkspaceScope,
	) => Promise<{ selectedAgentId: RuntimeBoardCard["agentId"] }>;
	// 与同一请求上下文里交给路由的是同一个实例（runtime-server.ts 的 createTrpcContext 里提成局部变量后注入）。
	runtimeApi: Pick<
		RuntimeTrpcContext["runtimeApi"],
		"startTaskSession" | "stopTaskSession" | "transitionTaskToReview"
	>;
	workspaceApi: Pick<RuntimeTrpcContext["workspaceApi"], "ensureWorktree" | "deleteWorktree">;
	broadcastRuntimeWorkspaceStateUpdated: (workspaceId: string, workspacePath: string) => Promise<void> | void;
	broadcastRuntimeProjectsUpdated: (preferredCurrentProjectId: string | null) => Promise<void> | void;
	findInitiativeById?: (initiativeId: string) => Promise<RuntimeInitiative | null>;
	// runtime 内存里三种 transport 合并后的当前会话摘要；该项目从未加载过会话时为 null。
	findTaskSessionSummaryLiveInRuntimeProcessMemory: (
		workspaceId: string,
		taskId: string,
	) => RuntimeTaskSessionSummary | null;
	listTaskSessionSummariesLiveInRuntimeProcessMemory?: (workspaceId: string) => RuntimeTaskSessionSummary[];
	// runtime 级单例（不能每个请求新建，否则串不住）。
	taskCardActionPerTaskCommandSerializer: TaskCardActionPerTaskCommandSerializer;
	assertTrialStart?: (
		workspaceId: string,
		taskId: string,
		operationId?: string,
		card?: RuntimeBoardCard,
	) => { previousStart?: string; prompt: string; checkHanded: (actual: string) => void } | undefined;
	// 永久删除丢弃排队 prompt 之后，让出队引擎刷新缓存并重发投影。
	onQueuedTaskPromptDeliveriesDiscardedForPermanentlyDeletedTaskCards?: (
		workspaceId: string,
		snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot,
	) => void;
	// 测试注入用；缺省为读 workspace 索引与 board.json 的生产实现。
	kanbanActorResolutionLookups?: KanbanActorResolutionLookups;
	// 移入 Done 的 Post-Deploy Verification 门禁（src/deployment/post-deploy-verification-done-entry-gate.ts）。runtime 注入；
	// 缺省 = 不设门禁（单元测试默认不读 runtime home 下的 PDV 状态）。
	postDeployVerificationDoneEntryGate?: TaskCardActionPostDeployVerificationDoneEntryGate;
	// B 上跨实例认领而来的卡进入 Done 或被永久删除后，异步触发 B→A 墓碑终态同步（D3 推荐方案）。
	onClaimedTaskCardReachedTerminalState?: (input: {
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs: number;
		terminalKind: "done" | "permanently_deleted";
		closureOutcome?: TaskClosureRecord["details"]["outcome"] | null;
		closureReason?: string | null;
		closedAtEpochMs?: number | null;
	}) => void | Promise<void>;
}

export interface TaskCardActionPostDeployVerificationDoneEntryGate {
	authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone: typeof authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone;
	finalizePostDeployVerificationClosureAfterTaskCardMovedIntoDone: typeof finalizePostDeployVerificationClosureAfterTaskCardMovedIntoDone;
	revokePostDeployVerificationDoneEntryAuthorizationAfterMoveIntoDoneFailed: typeof revokePostDeployVerificationDoneEntryAuthorizationAfterMoveIntoDoneFailed;
}

function assertTaskCardUnshelvedBeforeStageAction(card: RuntimeBoardCard): void {
	if (isTaskCardShelved(card))
		throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请先取消搁置，再移动任务 Stage。" });
	assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(card);
}

// 跨实例认领围栏中的卡（迁出中、已迁出、等待来源确认）不移 Stage、不改字段、不搁置：迁出方 B 拿到的是冻结那一刻的
// 卡片快照，之后在这里的改动不会被带走；认领方的卡在激活前由认领作业独占。
function assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(card: RuntimeBoardCard): void {
	const block = resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card);
	if (block) throw new TRPCError({ code: "PRECONDITION_FAILED", message: block.message });
}

// 永久删除：迁出中与等待来源确认的卡不能删（迁移还没结束，删掉会让两边都没有可执行的卡）；已迁出的墓碑卡可以删，
// 它的工作树、refs 随之清理（I4）。
function isTaskCardDeletableUnderPeerInstanceOwnershipTransfer(card: RuntimeBoardCard): boolean {
	const block = resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card);
	return block === null || block.reasonCode === "task_moved_out_to_peer_instance";
}

function assertTaskCardDeletableUnderPeerInstanceOwnershipTransfer(card: RuntimeBoardCard): void {
	const block = resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card);
	if (block && block.reasonCode !== "task_moved_out_to_peer_instance")
		throw new TRPCError({ code: "PRECONDITION_FAILED", message: `${block.message}迁移结束之前不能删除。` });
}

interface TaskCardFoundWithBoardColumn {
	taskCard: RuntimeBoardCard;
	boardColumnId: RuntimeBoardColumnId;
}

// 原生输入接受后的自动移列仍走同一 board 持久化漏斗，不触发重复启动或发送。
export async function moveTaskCardIntoInProgressAfterAcceptedMainConversationInput(input: {
	workspaceId: string;
	summary: RuntimeTaskSessionSummary;
	getCurrentSummary: () => RuntimeTaskSessionSummary | null;
}): Promise<{ saved: boolean; workspacePath: string | null }> {
	const context = await loadWorkspaceContextById(input.workspaceId);
	if (!context) return { saved: false, workspacePath: null };
	const eventId = input.summary.agentConversationPromptSubmissionAcceptance?.eventId;
	const result = await mutateWorkspaceState(
		context.repoPath,
		buildTaskMutationIntentForKanbanRuntimeSystemComponent(
			"accepted_main_conversation_input_moves_task_into_in_progress",
			"agent-conversation-input-acceptance",
		),
		(state) => {
			const current = input.getCurrentSummary();
			if (
				!current ||
				current.runtimeSessionIncarnationId !== input.summary.runtimeSessionIncarnationId ||
				current.agentConversationPromptSubmissionAcceptance?.eventId !== eventId
			)
				return { board: state.board, value: false, save: false };
			const projected = projectTaskBoardAfterAcceptedMainConversationInput(state.board, current);
			return { board: projected.board, value: projected.moved, save: projected.moved };
		},
	);
	return { saved: result.saved, workspacePath: context.repoPath };
}

// 先持久移列再撤销会话误判；写盘失败时保留原纠偏锚点，后续原生观察可自动重试。
export async function moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(input: {
	workspaceId: string;
	summaryBeforeRead: RuntimeTaskSessionSummary;
	observation: CodexNativeAgentTurnExecutionObservation;
	getCurrentSummary: () => RuntimeTaskSessionSummary | null;
}): Promise<{ saved: boolean; workspacePath: string; sessionCorrectionAllowed: boolean }> {
	const context = await loadWorkspaceContextById(input.workspaceId);
	if (!context) throw new Error("原生回合纠偏暂时无法定位任务工作区，等待自动重试");
	const result = await mutateWorkspaceState(
		context.repoPath,
		buildTaskMutationIntentForKanbanRuntimeSystemComponent(
			"codex_native_review_misclassification_restores_task_into_in_progress",
			"codex-native-turn-execution-reconciliation",
		),
		async (state) => {
			const current = input.getCurrentSummary();
			if (
				!current ||
				input.workspaceId !== input.observation.workspaceId ||
				!isCurrentCodexNativeAgentTurnExecutionObservation(input.summaryBeforeRead, current, input.observation) ||
				!canCorrectCodexReviewMisclassificationForSameNativeTurn(current, input.observation) ||
				current.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover
			)
				return { board: state.board, value: false, save: false };
			const taskId = current.taskConversationSessionMetadata?.workspaceTaskId ?? current.taskId;
			const found = findTaskCardWithBoardColumn(state.board, taskId);
			const retention = resolveCurrentAgentProcessUserTurnIdleRetentionStarted(current);
			const stoppedAt = retention?.initialStoppedAt ?? retention?.stoppedAt ?? 0;
			const latestEvidenceAt =
				current.reviewReason === "hook" || retention?.latestCodexStopHookBoundary
					? (input.observation.latestSameNativeTurnPersistedToolActivityObservation?.observedAtMs ??
						current.lastEffectiveAgentConversationActivityObservation?.observedAtMs ??
						0)
					: input.observation.observedAtMs;
			if (
				!found ||
				!["review", "in_progress"].includes(found.boardColumnId) ||
				isTaskCardShelved(found.taskCard) ||
				(found.taskCard.taskShelvingState?.lastChangedAt ?? 0) >= stoppedAt ||
				found.taskCard.createdAt > (current.startedAt ?? 0) ||
				resolveMainTaskConversationSessionId(found.taskCard) !== current.taskId
			)
				return { board: state.board, value: false, save: false };
			if (found.boardColumnId === "in_progress") return { board: state.board, value: true, save: false };
			if (found.taskCard.updatedAt > latestEvidenceAt) {
				const isAutomaticReviewPlacement =
					await getRegisteredWorkspaceBoardPersistenceFunnelTaskMutationEventCapture()?.readLatestTaskCardMutationIsSessionFacetDrivenAutomaticReviewPlacement?.(
						{
							workspaceId: input.workspaceId,
							taskId,
							taskIncarnationCreatedAtEpochMs: found.taskCard.createdAt,
							taskCardUpdatedAtMs: found.taskCard.updatedAt,
							stoppedAtMs: stoppedAt,
						},
					);
				if (isAutomaticReviewPlacement !== true) return { board: state.board, value: false, save: false };
			}
			// 账本查询也会让出执行权；持有 board 锁不等于会话身份或 Stop 边界没有变化。
			const afterRead = input.getCurrentSummary();
			if (
				!afterRead ||
				!isCurrentCodexNativeAgentTurnExecutionObservation(input.summaryBeforeRead, afterRead, input.observation) ||
				!canCorrectCodexReviewMisclassificationForSameNativeTurn(afterRead, input.observation)
			)
				return { board: state.board, value: false, save: false };
			const moved = moveTaskToColumn(state.board, taskId, "in_progress");
			return { board: moved.board, value: moved.moved, save: moved.moved };
		},
	);
	return { saved: result.saved, workspacePath: context.repoPath, sessionCorrectionAllowed: result.value };
}

function findTaskCardWithBoardColumn(board: RuntimeBoardData, taskId: string): TaskCardFoundWithBoardColumn | null {
	for (const column of board.columns) {
		const taskCard = column.cards.find((candidate) => candidate.id === taskId);
		if (taskCard) {
			return { taskCard, boardColumnId: column.id };
		}
	}
	return null;
}

function createTaskCardNotFoundOnWorkspaceBoardError(taskId: string, workspacePath: string): TRPCError {
	// 文案与迁移前 CLI 本地报错逐字一致：调用方脚本可能在匹配它。
	return new TRPCError({
		code: "NOT_FOUND",
		message: `Task "${taskId}" was not found in workspace ${workspacePath}.`,
	});
}

function assertTaskCardIncarnationMatchesExpected(
	taskCard: RuntimeBoardCard,
	expectedCreatedAt: number | undefined,
): void {
	if (expectedCreatedAt !== undefined && taskCard.createdAt !== expectedCreatedAt) {
		throw new TaskIncarnationIdentityConflictError(
			"这张任务卡已被删除并重建；原关联引用不能操作新的同 ID 任务，请刷新后重试。",
		);
	}
}

function clearUnspawnedBacklogStartLaunchEvidence(operation: BacklogTaskStartReadinessOperation): void {
	operation.agentProcessLaunchMayHaveBegunAtEpochMs = null;
	operation.agentProcessLaunchConfirmedAtEpochMs = undefined;
	operation.launchingSessionSnapshot = null;
	operation.launchedWithoutInitialPrompt = undefined;
	operation.initialPromptSha256 = null;
	operation.handedInitialPromptSha256 = null;
}

function findTaskCardWithBoardColumnOrThrowNotFound(
	board: RuntimeBoardData,
	taskId: string,
	workspacePath: string,
	expectedCreatedAt?: number,
): TaskCardFoundWithBoardColumn {
	const found = findTaskCardWithBoardColumn(board, taskId);
	if (!found) {
		throw createTaskCardNotFoundOnWorkspaceBoardError(taskId, workspacePath);
	}
	assertTaskCardIncarnationMatchesExpected(found.taskCard, expectedCreatedAt);
	return found;
}

function createTaskCardInBoardColumnNotAllowingActionError(message: string): TRPCError {
	return new TRPCError({ code: "PRECONDITION_FAILED", message });
}

// 纯变更函数对非法输入抛普通 Error（空 prompt、切 agent 缺会话 id 等）。转成 BAD_REQUEST，让调用方拿到原文案；
// TRPCError 原样放行。
export function runPureTaskBoardMutationRejectingInvalidInputAsBadRequest<T>(pureTaskBoardMutation: () => T): T {
	try {
		return pureTaskBoardMutation();
	} catch (error) {
		if (error instanceof TRPCError) {
			throw error;
		}
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: error instanceof Error ? error.message : String(error),
			cause: error,
		});
	}
}

// task resume 的显式 Stop 判定：启动前与拉起进程前各核一次，后一次以抛错中止启动漏斗。
class TaskMainAgentSessionExplicitlyStoppedError extends Error {
	constructor() {
		super("主会话已被用户显式 Stop；程序化续接不越过 Stop，请由用户在界面重新启动该会话。");
	}
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function createTaskCardActionApi(
	deps: CreateTaskCardActionApiDependencies,
): RuntimeTrpcContext["taskCardActionApi"] {
	const lifecycleSessionOperations = createTaskConversationSessionOperationStore();
	const resolveIntent = async (
		taskCardActionTaskMutationIntentSubject: TaskCardActionTaskMutationIntentSubject,
		kanbanRequestOriginActorEvidence: KanbanRequestOriginActorEvidence,
		boardMutationInitiatorDeclaredByWebUi: WebUiBoardMutationInitiator | undefined,
		subjectTaskIdsOfTaskCardAction: readonly string[],
	) =>
		await resolveTaskMutationIntentWithResolvedActorForTaskCardAction({
			taskCardActionTaskMutationIntentSubject,
			kanbanRequestOriginActorEvidence,
			boardMutationInitiatorDeclaredByWebUi,
			subjectTaskIdsOfTaskCardAction,
			kanbanActorResolutionLookups: deps.kanbanActorResolutionLookups,
		});

	const broadcastWorkspaceStateUpdatedWhenBoardWasSaved = (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		boardWasSaved: boolean,
	): void => {
		if (!boardWasSaved) {
			return;
		}
		void deps.broadcastRuntimeWorkspaceStateUpdated(workspaceScope.workspaceId, workspaceScope.workspacePath);
		void deps.broadcastRuntimeProjectsUpdated(workspaceScope.workspaceId);
	};

	const buildTaskCardSnapshot = (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		found: TaskCardFoundWithBoardColumn,
		taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null,
		persistedWorkspaceSessions?: Readonly<Record<string, RuntimeTaskSessionSummary>>,
	): RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries => {
		const rawLiveMainSessionSummary = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
			workspaceScope.workspaceId,
			resolveMainTaskConversationSessionId(found.taskCard),
		);
		const liveMainSessionSummary =
			rawLiveMainSessionSummary && doesConversationSessionBelongToTask(rawLiveMainSessionSummary, found.taskCard.id)
				? rawLiveMainSessionSummary
				: null;
		let taskConversationSessionActivityObservations:
			| RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries["taskConversationSessionActivityObservations"]
			| undefined;
		if (persistedWorkspaceSessions) {
			const mergedSummaries = new Map<string, RuntimeTaskSessionSummary>(Object.entries(persistedWorkspaceSessions));
			for (const liveSummary of deps.listTaskSessionSummariesLiveInRuntimeProcessMemory?.(
				workspaceScope.workspaceId,
			) ?? []) {
				const preferred = resolvePreferredTaskSessionSummary(liveSummary, mergedSummaries.get(liveSummary.taskId));
				if (preferred) mergedSummaries.set(liveSummary.taskId, preferred);
			}
			if (liveMainSessionSummary) {
				const preferredMain = resolvePreferredTaskSessionSummary(
					liveMainSessionSummary,
					mergedSummaries.get(liveMainSessionSummary.taskId),
				);
				if (preferredMain) mergedSummaries.set(liveMainSessionSummary.taskId, preferredMain);
			}
			taskConversationSessionActivityObservations = collectTaskConversationSessionActivityObservations(
				found.taskCard,
				mergedSummaries.values(),
			);
		}
		return {
			taskCard: found.taskCard,
			boardColumnIdContainingTaskCard: found.boardColumnId,
			taskSessionSummaryLiveInRuntimeProcessMemory: liveMainSessionSummary,
			taskSessionSummaryPersistedInWorkspaceSessionsFile,
			...(taskConversationSessionActivityObservations ? { taskConversationSessionActivityObservations } : {}),
		};
	};
	const publishBacklogTaskStartReadinessReview = async (
		scope: RuntimeTrpcWorkspaceScope,
		card: RuntimeBoardCard,
		review: BacklogTaskStartReadinessReview | undefined,
	) => {
		if (!review && !card.backlogTaskStartReadinessReview) return;
		const mutation = await mutateWorkspaceState(
			scope.workspacePath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent(
				"backlog_task_start_readiness_review_updated",
				"backlog-task-start-readiness",
			),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((candidate) =>
							candidate.id === card.id && candidate.createdAt === card.createdAt
								? { ...candidate, backlogTaskStartReadinessReview: review ? { ...review } : undefined }
								: candidate,
						),
					})),
				},
				value: null,
			}),
		);
		broadcastWorkspaceStateUpdatedWhenBoardWasSaved(scope, mutation.saved);
	};

	// 会话启动成功时 runtime 会往卡片上回写 mostRecentlyLaunchedAgentSessionAgentId，所以副作用之后重读一次卡片；
	// 读不到（被并发删掉）就用锁内那份。
	const rereadTaskCardSnapshotAfterSessionSideEffects = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		foundWithinBoardLock: TaskCardFoundWithBoardColumn,
		taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null,
	): Promise<RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries> => {
		const persistedWorkspaceStateAfterSideEffects = await loadPersistedWorkspaceStateById(
			workspaceScope.workspaceId,
		).catch(() => null);
		const foundAfterSessionSideEffects = persistedWorkspaceStateAfterSideEffects
			? findTaskCardWithBoardColumn(persistedWorkspaceStateAfterSideEffects.board, foundWithinBoardLock.taskCard.id)
			: null;
		return buildTaskCardSnapshot(
			workspaceScope,
			foundAfterSessionSideEffects ?? foundWithinBoardLock,
			taskSessionSummaryPersistedInWorkspaceSessionsFile,
			persistedWorkspaceStateAfterSideEffects?.sessions,
		);
	};

	// 锁外只读：给「先做会话副作用、再移列」的动作做准入预检用。
	const readTaskCardWithPersistedSessionSummaryOutsideBoardLock = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		expectedCreatedAt?: number,
	): Promise<
		TaskCardFoundWithBoardColumn & {
			taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null;
			persistedWorkspaceSessions: Readonly<Record<string, RuntimeTaskSessionSummary>>;
		}
	> => {
		const persistedWorkspaceState = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
		const found = findTaskCardWithBoardColumnOrThrowNotFound(
			persistedWorkspaceState.board,
			taskId,
			workspaceScope.workspacePath,
			expectedCreatedAt,
		);
		return {
			...found,
			taskSessionSummaryPersistedInWorkspaceSessionsFile: resolveMainTaskConversationSessionSummaryForTaskId(
				persistedWorkspaceState.board,
				persistedWorkspaceState.sessions,
				taskId,
			),
			persistedWorkspaceSessions: persistedWorkspaceState.sessions,
		};
	};

	const readInitialPromptRecovery = async (
		scope: RuntimeTrpcWorkspaceScope,
		found: TaskCardFoundWithBoardColumn,
		persisted: RuntimeTaskSessionSummary | undefined,
		record: BacklogTaskStartReadinessOperation | null,
	) => {
		if (!record?.launchingSessionSnapshot?.runtimeSessionIncarnationId || found.boardColumnId !== "in_progress")
			return;
		const [queue, archive, operations] = await Promise.all([
			readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus(scope.workspaceId),
			readQueuedTaskPromptDeliveryHistoryPage({
				workspaceId: scope.workspaceId,
				taskId: found.taskCard.id,
				targetRuntimeSessionIncarnationId: record.launchingSessionSnapshot.runtimeSessionIncarnationId,
				limit: 100,
			}),
			lifecycleSessionOperations.read(scope),
		]);
		if (
			queue.filePresentButUnreadable ||
			archive.nextCursor ||
			operations.explicitlyStoppedSessionIds.includes(found.taskCard.id)
		)
			return;
		try {
			assertBacklogTaskStartNotStoppedAtLaunchBoundary(record);
		} catch (error) {
			if (error instanceof TRPCError && error.code === "PRECONDITION_FAILED") return;
			throw error;
		}
		return resolveInitialPromptRecovery(
			record,
			found.taskCard,
			deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(scope.workspaceId, found.taskCard.id),
			persisted,
			[...getTaskEntries(queue.snapshot, found.taskCard.id), ...archive.records.map((record) => record.entry)],
		);
	};

	const ensureTaskWorktreeReportingFailure = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskCard: RuntimeBoardCard,
	): Promise<{ ok: true; path: string; warningMessage: string | null } | { ok: false; failureMessage: string }> => {
		try {
			const ensured = await deps.workspaceApi.ensureWorktree(workspaceScope, {
				taskId: taskCard.id,
				baseRef: taskCard.baseRef,
				...(taskCard.worktreeMode ? { worktreeMode: taskCard.worktreeMode } : {}),
			});
			if (!ensured.ok || !ensured.path) {
				return { ok: false, failureMessage: ensured.error ?? "Could not ensure task worktree." };
			}
			return { ok: true, path: ensured.path, warningMessage: ensured.warning ?? null };
		} catch (error) {
			return { ok: false, failureMessage: toErrorMessage(error) };
		}
	};

	const startTaskSessionReportingFailure = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskCard: RuntimeBoardCard,
		hints: Parameters<typeof buildTaskSessionStartRequestFromBoardCard>[1],
		failureMessageFallback: string,
		beforeAgentProcessLaunch?: (
			launchingSummary: RuntimeTaskSessionSummary,
			launchContext?: { startupPromptTextAsHandedToAgent?: string; beforeNativeForkPreparation?: boolean },
		) => Promise<void>,
		backlogTaskStartReadinessOperationId?: string,
		startAuthorization?: Parameters<RuntimeTrpcContext["runtimeApi"]["startTaskSession"]>[4],
	): Promise<
		| { ok: true; startedSummary: RuntimeTaskSessionSummary }
		| { ok: false; failureMessage: string; agentProcessConfirmedNotSpawned?: boolean }
	> => {
		try {
			const request = buildTaskSessionStartRequestFromBoardCard(taskCard, hints);
			const started =
				beforeAgentProcessLaunch || backlogTaskStartReadinessOperationId || startAuthorization
					? await deps.runtimeApi.startTaskSession(
							workspaceScope,
							request,
							beforeAgentProcessLaunch,
							backlogTaskStartReadinessOperationId,
							startAuthorization,
						)
					: await deps.runtimeApi.startTaskSession(workspaceScope, request);
			if (!started.ok || !started.summary) {
				return {
					ok: false,
					failureMessage: started.error ?? failureMessageFallback,
					agentProcessConfirmedNotSpawned: started.agentProcessConfirmedNotSpawned,
				};
			}
			return { ok: true, startedSummary: started.summary };
		} catch (error) {
			return { ok: false, failureMessage: toErrorMessage(error) };
		}
	};

	const deleteTaskWorktreeReportingFailure = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		worktreeMode: RuntimeTaskWorktreeMode | undefined,
		operation?: TaskClosureOperation,
	): Promise<RuntimeTaskWorktreeDeletionResultOfTaskCardAction> => {
		try {
			// 删 worktree 不删 task commit provenance：落地数据保全（dd2db Y-PHASE-3），1c 的共享落地判据要读它。
			const deleted = await deps.workspaceApi.deleteWorktree(workspaceScope, {
				taskId,
				...(operation
					? {
							taskClosureArchiveCleanupCredential: {
								closureRequestId: operation.progress.closureRequestId,
								taskIncarnationCreatedAtEpochMs: operation.taskIdentity.taskIncarnationCreatedAtEpochMs,
							},
						}
					: {}),
				...(worktreeMode ? { worktreeMode } : {}),
			});
			if (operation) {
				const current = await readTaskClosureOperation(operation.taskIdentity, operation.progress.closureRequestId);
				if (current) Object.assign(operation, current);
				if (!deleted.ok)
					await recordTaskClosureAutomaticFailure(operation, new Error(deleted.error ?? "清理工作树失败"));
				else await completeTaskClosureAutomaticSideEffect(operation);
				await writeTaskClosureOperation(operation);
			}
			return {
				taskWorktreeWasRemoved: deleted.removed,
				taskWorktreeDeletionErrorMessage: deleted.ok ? null : (deleted.error ?? null),
			};
		} catch (error) {
			if (operation) {
				const current = await readTaskClosureOperation(operation.taskIdentity, operation.progress.closureRequestId);
				if (current) Object.assign(operation, current);
				await recordTaskClosureAutomaticFailure(operation, error);
				await writeTaskClosureOperation(operation);
			}
			return { taskWorktreeWasRemoved: false, taskWorktreeDeletionErrorMessage: toErrorMessage(error) };
		}
	};

	const runSeriallyForTaskCards = async <TResult>(
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskIds: readonly string[],
		taskCardActionCommand: () => Promise<TResult>,
	): Promise<TResult> => {
		await recoverPendingBacklogTaskProjectTransfers(workspaceScope.workspaceId);
		return deps.taskCardActionPerTaskCommandSerializer.runTaskCardActionCommandSeriallyForTaskCards(
			workspaceScope.workspaceId,
			taskIds,
			() =>
				withTaskClosureLifecycleLocks(workspaceScope.workspaceId, taskIds, async () => {
					// 摘要已落盘而历史镜像中断时，先补齐再允许后续动作替换或删除摘要。
					const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
					for (const taskId of taskIds) {
						const summary = findTaskCardWithBoardColumn(board, taskId)?.taskCard.taskClosureSummary;
						if (summary) await writeTaskClosureHistoryRecord(summary);
					}
					return await taskCardActionCommand();
				}),
		);
	};

	// 恢复失败的回滚：卡片仍在 review（没被别处挪走）才移回 Done，并发挪走的尊重对方。
	const moveTaskCardBackIntoDoneAfterFailedRestore = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		kanbanRequestOriginActorEvidence: KanbanRequestOriginActorEvidence,
		boardMutationInitiator: WebUiBoardMutationInitiator | undefined,
		foundWithinRestoreBoardLock: TaskCardFoundWithBoardColumn,
		taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null,
	): Promise<RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries> => {
		const rollback = await mutateWorkspaceState<TaskCardFoundWithBoardColumn | null>(
			workspaceScope.workspacePath,
			await resolveIntent(
				"move_task_card_back_into_done_after_failed_restore",
				kanbanRequestOriginActorEvidence,
				boardMutationInitiator,
				[taskId],
			),
			(state) => {
				const found = findTaskCardWithBoardColumn(state.board, taskId);
				if (!found || found.boardColumnId !== "review") {
					return { board: state.board, value: found, save: false };
				}
				const movedBack = moveTaskToColumn(state.board, taskId, "trash");
				if (!movedBack.moved || !movedBack.task) {
					return { board: state.board, value: found, save: false };
				}
				return {
					board: movedBack.board,
					value: { taskCard: movedBack.task, boardColumnId: "trash" as const },
				};
			},
		);
		broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, rollback.saved);
		return buildTaskCardSnapshot(
			workspaceScope,
			rollback.value ?? foundWithinRestoreBoardLock,
			taskSessionSummaryPersistedInWorkspaceSessionsFile,
			rollback.state.sessions,
		);
	};

	// 移入 Done 的门禁授权：返回是否写下了在途授权（之后移列失败要撤销、成功要结案）；拒绝时抛 PRECONDITION_FAILED。
	// 卡已在 Done、或不受门禁（不在该 workspace 活跃部署组里等核对）时直接放行、不写盘。
	const authorizePostDeployVerificationDoneEntryOrThrowPreconditionFailed = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		input: RuntimeTaskCardActionMoveIntoDoneRequest,
	): Promise<boolean> => {
		const gate = deps.postDeployVerificationDoneEntryGate;
		if (!gate) {
			return false;
		}
		const persistedBoard = (await loadPersistedWorkspaceStateById(workspaceScope.workspaceId)).board;
		const foundBeforeAuthorization = findTaskCardWithBoardColumn(persistedBoard, input.taskId);
		if (foundBeforeAuthorization)
			assertTaskCardIncarnationMatchesExpected(
				foundBeforeAuthorization.taskCard,
				input.expectedTaskIncarnationCreatedAtEpochMs,
			);
		const boardColumnIdBeforeMove = foundBeforeAuthorization?.boardColumnId;
		if (boardColumnIdBeforeMove === undefined) {
			// 卡不在看板：交给移列本身报 NOT_FOUND。
			return false;
		}
		const authorization = await gate.authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone({
			workspaceId: workspaceScope.workspaceId,
			taskId: input.taskId,
			boardColumnIdOfTaskCardBeforeMove: boardColumnIdBeforeMove,
			taskIncarnationCreatedAtEpochMs: foundBeforeAuthorization?.taskCard.createdAt,
			postDeployVerificationDoneEntryClosure: input.postDeployVerificationDoneEntryClosure,
			postDeployVerificationCompletionPath:
				"kanban_runtime_task_card_action_move_into_done_through_post_deploy_verification_done_entry_gate",
			nowIso: new Date().toISOString(),
		});
		if (
			authorization.postDeployVerificationDoneEntryGateDecision ===
			"move_into_done_rejected_because_unchecked_items_lack_closure_reasons"
		) {
			throw new TRPCError({
				code: "PRECONDITION_FAILED",
				message: `${POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX} Task "${input.taskId}" has unchecked Post-Deploy Verification items; give a closure reason for each before moving it to Done: ${authorization.uncheckedChecklistItemsMissingClosureReason
					.map((item) => `${item.checklistItemId} (${item.checklistItemLabel})`)
					.join("; ")}`,
			});
		}
		return (
			authorization.postDeployVerificationDoneEntryGateDecision ===
			"move_into_done_authorized_with_closure_authorization_in_flight"
		);
	};

	const revokePostDeployVerificationDoneEntryAuthorization = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	): Promise<void> => {
		await deps.postDeployVerificationDoneEntryGate
			?.revokePostDeployVerificationDoneEntryAuthorizationAfterMoveIntoDoneFailed({
				workspaceId: workspaceScope.workspaceId,
				taskId,
				nowIso: new Date().toISOString(),
			})
			.catch(() => undefined);
	};

	const moveTaskCardIntoTrashColumnWithinBoardLock = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		input: RuntimeTaskCardActionMoveIntoDoneRequest,
		kanbanRequestOriginActorEvidence: KanbanRequestOriginActorEvidence,
		operation?: TaskClosureOperation,
	) =>
		await mutateWorkspaceState<{
			foundAfterMovement: TaskCardFoundWithBoardColumn;
			boardColumnIdOfTaskCardBeforeAction: RuntimeBoardColumnId;
			taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null;
		}>(
			workspaceScope.workspacePath,
			operation?.intent ??
				(await resolveIntent(
					"move_task_card_into_done",
					kanbanRequestOriginActorEvidence,
					input.boardMutationInitiator,
					[input.taskId],
				)),
			(state) => {
				const found = findTaskCardWithBoardColumnOrThrowNotFound(
					state.board,
					input.taskId,
					workspaceScope.workspacePath,
					input.expectedTaskIncarnationCreatedAtEpochMs,
				);
				const taskSessionSummaryPersistedInWorkspaceSessionsFile =
					resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, input.taskId);
				assertTaskCardUnshelvedBeforeStageAction(found.taskCard);
				const completionComment = input.taskCommentToAppendWhenMovingIntoDone;
				const existingCompletionComment = completionComment
					? found.taskCard.taskCommentEntries?.find(
							(entry) => entry.taskCommentEntryId === completionComment.taskCommentEntryId,
						)
					: undefined;
				if (
					completionComment &&
					((existingCompletionComment &&
						existingCompletionComment.commentText !== completionComment.commentText) ||
						(found.boardColumnId === "trash" && !existingCompletionComment))
				) {
					throw new TRPCError({ code: "CONFLICT", message: "任务或评论已被其他操作更新，未提交本次评论。" });
				}
				if (found.boardColumnId === "trash") {
					return {
						board: state.board,
						value: {
							foundAfterMovement: found,
							boardColumnIdOfTaskCardBeforeAction: found.boardColumnId,
							taskSessionSummaryPersistedInWorkspaceSessionsFile,
						},
						save: false,
					};
				}
				const timestamp = Date.now();
				const boardWithCompletionComment =
					completionComment && !existingCompletionComment
						? updateTask(
								state.board,
								input.taskId,
								buildRuntimeUpdateTaskInputFromThreeStateTaskCardFieldValuePatch(found.taskCard, {
									taskCommentEntries: [
										...(found.taskCard.taskCommentEntries ?? []),
										{ ...completionComment, createdAt: timestamp, updatedAt: timestamp },
									],
								}),
							).board
						: state.board;
				if (
					operation &&
					(found.taskCard.updatedAt !== operation.sourceTaskUpdatedAtEpochMs ||
						found.boardColumnId !== operation.sourceBoardColumnId)
				)
					throw new TRPCError({ code: "CONFLICT", message: "保全期间任务已改变，未移列或清理。" });
				const boardWithClosure = operation
					? {
							...boardWithCompletionComment,
							columns: boardWithCompletionComment.columns.map((column) => ({
								...column,
								cards: column.cards.map((card) =>
									card.id === input.taskId
										? {
												...card,
												taskClosureSummary: operation.closureRecord ?? undefined,
												taskClosureOperationProgress: operation.progress,
											}
										: card,
								),
							})),
						}
					: boardWithCompletionComment;
				const trashed = moveTaskToColumn(boardWithClosure, input.taskId, "trash", undefined, {
					insertAtIndex: input.insertAtIndexWithinDoneBoardColumn,
				});
				if (!trashed.moved || !trashed.task) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message: `Task "${input.taskId}" could not be moved to done.`,
					});
				}
				return {
					board: trashed.board,
					value: {
						foundAfterMovement: { taskCard: trashed.task, boardColumnId: "trash" as const },
						boardColumnIdOfTaskCardBeforeAction: found.boardColumnId,
						taskSessionSummaryPersistedInWorkspaceSessionsFile,
					},
				};
			},
		);

	const writeClosureProgress = async (scope: RuntimeTrpcWorkspaceScope, operation: TaskClosureOperation) => {
		const saved = await persistTaskClosureProgressAndProjectOntoCurrentCard(scope, operation);
		broadcastWorkspaceStateUpdatedWhenBoardWasSaved(scope, saved);
	};

	const stopTaskSessionsAndConfirmExitBeforePreservation = async (
		scope: RuntimeTrpcWorkspaceScope,
		card: RuntimeBoardCard,
		operation: TaskClosureOperation,
	) => {
		const sessionIds = new Set([
			card.id,
			resolveMainTaskConversationSessionId(card),
			buildTaskCardDetailUserShellTerminalSessionTaskId(card.id),
		]);
		const persisted = await loadPersistedWorkspaceStateById(scope.workspaceId);
		for (const summary of [
			...Object.values(persisted.sessions),
			...(deps.listTaskSessionSummariesLiveInRuntimeProcessMemory?.(scope.workspaceId) ?? []),
		]) {
			if (summary.taskConversationSessionMetadata?.workspaceTaskId === card.id) sessionIds.add(summary.taskId);
		}
		const currentOwnedProcessIds = new Set<number>();
		// 主会话的停止会连带停止侧会话，须在停止任何会话前保存所有活体 PID。
		for (const taskId of sessionIds) {
			const before = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(scope.workspaceId, taskId);
			if (before?.pid && before.pid !== process.pid) currentOwnedProcessIds.add(before.pid);
		}
		const currentSystemBootIdentity =
			currentOwnedProcessIds.size || operation.processIdsAwaitingExit?.length
				? await readSystemBootIdentity()
				: null;
		if (
			currentSystemBootIdentity &&
			operation.systemBootIdentityAtProcessCapture &&
			currentSystemBootIdentity !== operation.systemBootIdentityAtProcessCapture
		) {
			operation.processIdsAwaitingExit = [];
			operation.ownedProcessIdentitiesAwaitingExit = [];
		}
		operation.systemBootIdentityAtProcessCapture = currentSystemBootIdentity;
		const processIds = new Set<number>(operation.processIdsAwaitingExit ?? []);
		for (const pid of currentOwnedProcessIds) {
			processIds.add(pid);
			operation.ownedProcessIdentitiesAwaitingExit = (operation.ownedProcessIdentitiesAwaitingExit ?? []).filter(
				(identity) => identity.pid !== pid,
			);
		}
		operation.processIdsAwaitingExit = [...processIds];
		operation.ownedProcessIdentitiesAwaitingExit ??= [];
		for (const pid of processIds) {
			if (!operation.ownedProcessIdentitiesAwaitingExit.some((identity) => identity.pid === pid)) {
				const identity = await readProcessIdentity(pid);
				if (identity) operation.ownedProcessIdentitiesAwaitingExit.push(identity);
			}
		}
		await writeTaskClosureOperation(operation);
		for (const taskId of sessionIds) {
			const stopped = await deps.runtimeApi.stopTaskSession(scope, { taskId });
			if (stopped.summary?.pid && stopped.summary.pid !== process.pid) processIds.add(stopped.summary.pid);
			operation.processIdsAwaitingExit = [...processIds];
			await writeTaskClosureOperation(operation);
			if (stopped.error) throw new Error(`停止所属会话失败：${stopped.error}`);
		}
		operation.processIdsAwaitingExit = [...processIds];
		await writeTaskClosureOperation(operation);
		for (let attempt = 0; attempt < 50; attempt += 1) {
			await assertTaskClosureLifecycleNotCancelled(operation);
			if ((await readTaskClosureOwnedProcessExitEvidence(operation)).every((value) => value === "exited")) {
				operation.processIdsAwaitingExit = [];
				operation.ownedProcessIdentitiesAwaitingExit = [];
				operation.systemBootIdentityAtProcessCapture = null;
				await writeTaskClosureOperation(operation);
				return;
			}
			await waitForProcessExit(100);
		}
		throw new Error("所属 Agent 或详情终端尚未确认停止，保留工作树等待退出。");
	};

	const assertClosureSuccessorTaskIdentity = async (
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		details: TaskClosureRecord["details"],
	) => {
		const successor = details.successorTask;
		if (!successor) return;
		const successorBoard = await loadWorkspaceBoardById(successor.workspaceId);
		const found = findTaskCardWithBoardColumn(successorBoard, successor.taskId);
		if (
			!found ||
			found.taskCard.createdAt !== successor.taskIncarnationCreatedAtEpochMs ||
			(successor.workspaceId === scope.workspaceId && successor.taskId === taskId)
		)
			throw new TRPCError({ code: "CONFLICT", message: "承接任务不存在、身份已变化或指向任务自身。" });
	};

	const prepareVerifiedClosureOperation = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimeTaskCardActionMoveIntoDoneRequest,
		evidence: KanbanRequestOriginActorEvidence,
		preservationPurpose: "close_task" | "permanently_delete_task" = "close_task",
	) => {
		const initial = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
			scope,
			input.taskId,
			input.expectedTaskIncarnationCreatedAtEpochMs,
		);
		if (preservationPurpose === "close_task") assertTaskCardUnshelvedBeforeStageAction(initial.taskCard);
		const closure = taskClosureRequestSchema.parse(
			input.closure ?? { closureRequestId: randomUUID(), details: { outcome: "closure_outcome_unspecified" } },
		);
		const identity = {
			workspaceId: scope.workspaceId,
			taskId: input.taskId,
			taskIncarnationCreatedAtEpochMs: initial.taskCard.createdAt,
		};
		let operation = await readTaskClosureOperation(identity, closure.closureRequestId);
		const request = runtimeTaskCardActionMoveIntoDoneRequestSchema.parse({
			...input,
			expectedTaskIncarnationCreatedAtEpochMs: initial.taskCard.createdAt,
			closure,
		});
		if (
			operation &&
			JSON.stringify(runtimeTaskCardActionMoveIntoDoneRequestSchema.parse(operation.request)) !==
				JSON.stringify(request)
		)
			throw new TRPCError({ code: "CONFLICT", message: "同一结案请求 ID 已绑定其他内容。" });
		if (operation?.progress.phase === "completed" && initial.boardColumnId !== "trash")
			throw new TRPCError({ code: "CONFLICT", message: "任务已经重开，旧结案请求失效。" });
		if (operation?.progress.phase === "cancelled")
			throw new TRPCError({ code: "CONFLICT", message: "结案操作已取消或任务已重开，旧请求不能继续清理。" });
		if (!operation) {
			for (const old of await listTaskClosureOperations(identity)) {
				if (old.reopening && isTaskReopeningOperationActive(old.reopening)) {
					old.reopening.phase = "cancelled";
					await writeTaskClosureOperation(old);
				}
			}
			if (
				closure.expectedTaskUpdatedAtEpochMs !== undefined &&
				closure.expectedTaskUpdatedAtEpochMs !== initial.taskCard.updatedAt
			)
				throw new TRPCError({ code: "CONFLICT", message: "任务已被修改，请核对最新任务再结案。" });
			const pending = (await listTaskClosureOperations(identity)).find((candidate) =>
				isTaskClosureOperationProgressActive(candidate.progress),
			);
			if (pending)
				throw new TRPCError({
					code: "CONFLICT",
					message: `任务已有待恢复的结案操作：${pending.progress.closureRequestId}`,
				});
			await assertClosureSuccessorTaskIdentity(scope, input.taskId, closure.details);
			const path = await getTaskWorkspacePathInfo({
				cwd: scope.workspacePath,
				taskId: input.taskId,
				baseRef: initial.taskCard.baseRef,
				worktreeMode: initial.taskCard.worktreeMode,
			});
			operation = {
				schemaVersion: 1,
				preservationPurpose,
				taskIdentity: identity,
				workspacePath: scope.workspacePath,
				sourceWorktreePath: path.exists ? path.path : null,
				sourceBoardColumnId: initial.boardColumnId,
				sourceTaskUpdatedAtEpochMs: initial.taskCard.updatedAt,
				request,
				intent: await resolveIntent(
					preservationPurpose === "close_task" ? "move_task_card_into_done" : "permanently_delete_task_cards",
					evidence,
					input.boardMutationInitiator,
					[input.taskId],
				),
				progress: {
					closureRequestId: closure.closureRequestId,
					phase: "preserving",
					attemptCount: 0,
					lastError: null,
					recoveryCondition: null,
					nextRetryAtEpochMs: null,
				},
				archiveManifest: null,
				closureRecord: null,
				lastAttemptRuntimeInstanceId: null,
				lastRecoveryProbeFingerprint: null,
			};
			await writeClosureProgress(scope, operation);
		}
		if (
			initial.boardColumnId !== "trash" &&
			(initial.taskCard.updatedAt !== operation.sourceTaskUpdatedAtEpochMs ||
				initial.boardColumnId !== operation.sourceBoardColumnId)
		)
			throw new TRPCError({ code: "CONFLICT", message: "任务已被修改，旧结案请求已失效。" });
		const refreshedSource = await getTaskWorkspacePathInfo({
			cwd: scope.workspacePath,
			taskId: input.taskId,
			baseRef: initial.taskCard.baseRef,
			worktreeMode: initial.taskCard.worktreeMode,
		});
		if (!operation.archiveManifest)
			operation.sourceWorktreePath = refreshedSource.exists ? refreshedSource.path : null;
		try {
			await reconcileTaskClosureVerifiedArchivePublication(operation);
			if (operation.archiveManifest) {
				await assertTaskClosureLifecycleNotCancelled(operation);
				if (initial.boardColumnId !== "trash")
					await stopTaskSessionsAndConfirmExitBeforePreservation(scope, initial.taskCard, operation);
				return operation;
			}
			await beginTaskClosureAutomaticSideEffect(operation, "preserve_archive");
			await stopTaskSessionsAndConfirmExitBeforePreservation(scope, initial.taskCard, operation);
			operation.progress.attemptCount += 1;
			operation.progress.phase = "preserving";
			await writeClosureProgress(scope, operation);
			operation.archiveManifest = await captureAndVerifyTaskClosureArchive(operation);
			await assertTaskClosureLifecycleNotCancelled(operation);
			await completeTaskClosureAutomaticSideEffect(operation);
			operation.progress = {
				...operation.progress,
				phase: "archive_verified",
				lastError: null,
				recoveryCondition: null,
			};
			await writeClosureProgress(scope, operation);
			return operation;
		} catch (error) {
			await recordTaskClosureAutomaticFailure(operation, error);
			operation.progress = {
				...operation.progress,
				phase: (await isTaskClosureLifecycleCancellationRequested(operation))
					? "cancelled"
					: "preservation_waiting_for_recovery",
				lastError: toErrorMessage(error),
				nextRetryAtEpochMs: null,
			};
			if (operation.progress.phase === "cancelled" && operation.schemaVersion === 2)
				operation.progress.unverifiedCandidateReclamation ??= {
					phase: "pending",
					automaticAttemptCount: 0,
					lastError: null,
				};
			await writeClosureProgress(scope, operation);
			throw new TRPCError({
				code: "PRECONDITION_FAILED",
				message: `成果保全失败，原列和工作树已保留：${toErrorMessage(error)}`,
			});
		}
	};

	const makeClosureRecord = (operation: TaskClosureOperation, previous?: TaskClosureRecord): TaskClosureRecord => ({
		closureRequestId: operation.progress.closureRequestId,
		taskIdentity: operation.taskIdentity,
		details: taskClosureDetailsSchema.parse(
			operation.request.closure?.details ?? { outcome: "closure_outcome_unspecified" },
		),
		recordedAtEpochMs: Math.max(Date.now(), (previous?.recordedAtEpochMs ?? 0) + 1),
		actor: { ...operation.intent.resolvedKanbanActor },
		eventKind: "closed",
		previousClosureRequestId: previous?.closureRequestId ?? null,
		isCurrentlyClosed: true,
		archiveManifest: operation.archiveManifest as NonNullable<TaskClosureOperation["archiveManifest"]>,
	});

	const persistClosureRecord = async (
		scope: RuntimeTrpcWorkspaceScope,
		record: TaskClosureRecord,
		evidence: KanbanRequestOriginActorEvidence,
		resolvedIntent?: TaskMutationIntentWithResolvedActor,
	) => {
		const result = await mutateWorkspaceState(
			scope.workspacePath,
			resolvedIntent ??
				(await resolveIntent("move_task_card_into_done", evidence, undefined, [record.taskIdentity.taskId])),
			(state) => {
				const found = findTaskCardWithBoardColumnOrThrowNotFound(
					state.board,
					record.taskIdentity.taskId,
					scope.workspacePath,
					record.taskIdentity.taskIncarnationCreatedAtEpochMs,
				);
				return {
					board: {
						...state.board,
						columns: state.board.columns.map((column) => ({
							...column,
							cards: column.cards.map((card) =>
								card === found.taskCard ? { ...card, taskClosureSummary: record } : card,
							),
						})),
					},
					value: null,
				};
			},
		);
		await writeTaskClosureHistoryRecord(record);
		broadcastWorkspaceStateUpdatedWhenBoardWasSaved(scope, result.saved);
	};

	const cancelPendingClosureOperations = async (
		scope: RuntimeTrpcWorkspaceScope,
		card: RuntimeBoardCard,
		cancelReopening = true,
	) => {
		for (const operation of await listTaskClosureOperations({
			workspaceId: scope.workspaceId,
			taskId: card.id,
			taskIncarnationCreatedAtEpochMs: card.createdAt,
		})) {
			const cancelActiveReopening = cancelReopening && isTaskReopeningOperationActive(operation.reopening);
			if (!isTaskClosureOperationProgressActive(operation.progress) && !cancelActiveReopening) continue;
			if (cancelActiveReopening && operation.reopening) operation.reopening.phase = "cancelled";
			operation.progress.phase = "cancelled";
			if (operation.schemaVersion === 2)
				operation.progress.unverifiedCandidateReclamation ??= {
					phase: "pending",
					automaticAttemptCount: 0,
					lastError: null,
				};
			operation.progress.recoveryCondition = null;
			await writeClosureProgress(scope, operation);
		}
	};

	return {
		readTaskClosureHistory: async (scope, input) => {
			const found = findTaskCardWithBoardColumn(await loadWorkspaceBoardById(scope.workspaceId), input.taskId);
			const current =
				found?.taskCard.createdAt === input.expectedTaskIncarnationCreatedAtEpochMs
					? found.taskCard.taskClosureSummary
					: null;
			if (current) await writeTaskClosureHistoryRecord(current);
			return await readTaskClosureHistory({
				workspaceId: scope.workspaceId,
				taskId: input.taskId,
				taskIncarnationCreatedAtEpochMs: input.expectedTaskIncarnationCreatedAtEpochMs,
			});
		},
		correctTaskClosureOutcome: async (scope, input, evidence) =>
			await runSeriallyForTaskCards(scope, [input.taskId], async () => {
				const found = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
					scope,
					input.taskId,
					input.expectedTaskIncarnationCreatedAtEpochMs,
				);
				assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(found.taskCard);
				const history = await readTaskClosureHistory({
					workspaceId: scope.workspaceId,
					taskId: input.taskId,
					taskIncarnationCreatedAtEpochMs: found.taskCard.createdAt,
				});
				const existing =
					history.records.find((record) => record.closureRequestId === input.closure.closureRequestId) ??
					(found.taskCard.taskClosureSummary?.closureRequestId === input.closure.closureRequestId
						? found.taskCard.taskClosureSummary
						: undefined);
				if (existing) {
					if (JSON.stringify(existing.details) !== JSON.stringify(input.closure.details))
						throw new TRPCError({ code: "CONFLICT", message: "此请求 ID 已绑定另一项更正。" });
					await writeTaskClosureHistoryRecord(existing);
					return existing;
				}
				if (
					found.boardColumnId !== "trash" ||
					(found.taskCard.taskClosureSummary?.closureRequestId ?? null) !== input.expectedPreviousClosureRequestId
				)
					throw new TRPCError({ code: "CONFLICT", message: "任务已重开或结案记录已更正，请刷新。" });
				await assertClosureSuccessorTaskIdentity(scope, input.taskId, input.closure.details);
				const record: TaskClosureRecord = {
					closureRequestId: input.closure.closureRequestId,
					taskIdentity: {
						workspaceId: scope.workspaceId,
						taskId: input.taskId,
						taskIncarnationCreatedAtEpochMs: found.taskCard.createdAt,
					},
					details: input.closure.details,
					eventKind: "outcome_corrected",
					isCurrentlyClosed: true,
					previousClosureRequestId: input.expectedPreviousClosureRequestId,
					recordedAtEpochMs: Math.max(Date.now(), (found.taskCard.taskClosureSummary?.recordedAtEpochMs ?? 0) + 1),
					actor: {
						...(await resolveIntent("move_task_card_into_done", evidence, undefined, [input.taskId]))
							.resolvedKanbanActor,
					},
					archiveManifest: found.taskCard.taskClosureSummary?.archiveManifest ?? {
						archiveDirectory: "",
						headCommit: null,
						persistentHeadReference: null,
						verifiedAtEpochMs: null,
						availability: "historical_artifacts_unavailable",
						preservedFileCount: 0,
						selectedArtifactRelativePaths: [],
					},
				};
				await persistClosureRecord(scope, record, evidence);
				return record;
			}),
		cancelTaskClosureOperation: async (scope, input, _evidence) => {
			const current = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
				scope,
				input.taskId,
				input.expectedTaskIncarnationCreatedAtEpochMs,
			);
			assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(current.taskCard);
			for (const operation of await listTaskClosureOperations({
				workspaceId: scope.workspaceId,
				taskId: input.taskId,
				taskIncarnationCreatedAtEpochMs: current.taskCard.createdAt,
			})) {
				if (isTaskClosureOrReopeningOperationActive(operation))
					await requestTaskClosureLifecycleCancellation(operation);
			}
			return await runSeriallyForTaskCards(scope, [input.taskId], async () => {
				const found = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
					scope,
					input.taskId,
					input.expectedTaskIncarnationCreatedAtEpochMs,
				);
				assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(found.taskCard);
				await cancelPendingClosureOperations(scope, found.taskCard);
				return await readTaskClosureHistory({
					workspaceId: scope.workspaceId,
					taskId: input.taskId,
					taskIncarnationCreatedAtEpochMs: found.taskCard.createdAt,
				});
			});
		},
		transferNeverStartedBacklogTaskToProject: async (scope, input, evidence) => {
			const live = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(scope.workspaceId, input.taskId);
			if (live?.startedAt != null)
				throw new TRPCError({ code: "PRECONDITION_FAILED", message: "任务已有启动会话，不能迁移项目。" });
			const intent = await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
				taskMutationIntentKind: "backlog_task_project_transferred",
				kanbanRequestOriginActorEvidence: evidence,
				kanbanActorResolutionLookups: deps.kanbanActorResolutionLookups,
			});
			const result = await transferNeverStartedBacklogTaskToProject(scope.workspaceId, input, intent);
			const target = await loadWorkspaceContextById(result.workspaceId);
			await deps.broadcastRuntimeWorkspaceStateUpdated(scope.workspaceId, scope.workspacePath);
			if (target) await deps.broadcastRuntimeWorkspaceStateUpdated(target.workspaceId, target.repoPath);
			await deps.broadcastRuntimeProjectsUpdated(null);
			return result;
		},
		readTaskCardWithBoardColumn: async (workspaceScope, input) => {
			const persistedWorkspaceState = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
			const found = findTaskCardWithBoardColumn(persistedWorkspaceState.board, input.taskId);
			if (!found) {
				return { taskCardLookupOutcome: "task_card_not_found_on_workspace_board", lookedUpTaskId: input.taskId };
			}
			assertTaskCardIncarnationMatchesExpected(found.taskCard, input.expectedTaskIncarnationCreatedAtEpochMs);
			return {
				taskCardLookupOutcome: "task_card_found_on_workspace_board",
				...(input.includeInitialPromptRecovery
					? {
							initialPromptRecovery: await readInitialPromptRecovery(
								workspaceScope,
								found,
								persistedWorkspaceState.sessions[input.taskId],
								await readBacklogTaskStartReadinessOperation(
									workspaceScope.workspaceId,
									input.taskId,
									found.taskCard.createdAt,
								),
							),
						}
					: {}),
				taskCardSnapshot: buildTaskCardSnapshot(
					workspaceScope,
					found,
					resolveMainTaskConversationSessionSummaryForTaskId(
						persistedWorkspaceState.board,
						persistedWorkspaceState.sessions,
						input.taskId,
					),
					persistedWorkspaceState.sessions,
				),
			};
		},

		readBacklogTaskStartReadinessReport: async (scope, input) => {
			const found = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
				scope,
				input.taskId,
				input.expectedTaskIncarnationCreatedAtEpochMs,
			);
			const record = await readBacklogTaskStartReadinessOperation(
				scope.workspaceId,
				input.taskId,
				found.taskCard.createdAt,
			);
			if (!record || (record.unconditionedStartWithoutReadinessReviewTaskFingerprint && !record.reports.length))
				throw new TRPCError({ code: "NOT_FOUND", message: "该任务尚未进行开启复核。" });
			const phase = record.review.phase;
			const report =
				phase === "human_decision_required" || phase === "no_remaining_work"
					? record.reports.filter((entry) => entry.decision.conclusion === phase).at(-1)
					: record.reports.at(-1);
			return { review: record.review, report: report ?? null };
		},
		assessBacklogTaskStartReadiness: async (scope, input, evidence) =>
			await runSeriallyForTaskCards(scope, [input.taskId], async () => {
				const state = await loadPersistedWorkspaceStateById(scope.workspaceId);
				const found = findTaskCardWithBoardColumnOrThrowNotFound(
					state.board,
					input.taskId,
					scope.workspacePath,
					input.expectedTaskIncarnationCreatedAtEpochMs,
				);
				if (found.boardColumnId !== "backlog")
					throw new TRPCError({ code: "PRECONDITION_FAILED", message: "仅 Backlog 任务可进行独立开启复核。" });
				const result = await prepareBacklogTaskStartReadiness({
					scope,
					card: found.taskCard,
					board: state.board,
					request: input,
					evidence,
					startRequested: false,
					publishReview: (review) => publishBacklogTaskStartReadinessReview(scope, found.taskCard, review),
				});
				return { review: result.record.review, report: result.report };
			}),
		startTaskCardAgentSessionMovingItIntoInProgress: async (
			workspaceScope,
			input,
			kanbanRequestOriginActorEvidence,
			beforeAgentProcessLaunch,
			taskEditorCreationStartAcceptedAtEpochMs,
		) =>
			await runSeriallyForTaskCards(workspaceScope, [input.taskId], async () => {
				const initialState = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
				const initialCard = initialState.board.columns
					.flatMap((column) => column.cards)
					.find((card) => card.id === input.taskId);
				// 同一把按卡锁覆盖普通开始、后台恢复和绑定。不得沿用进锁前的受管状态。
				const assertTrial = (card: RuntimeBoardCard | undefined) =>
					deps.assertTrialStart?.(
						workspaceScope.workspaceId,
						input.taskId,
						kanbanRequestOriginActorEvidence?.verifiedChairOperation,
						card,
					);
				const trialStart = assertTrial(initialCard);
				const chairOperation = trialStart ? kanbanRequestOriginActorEvidence?.verifiedChairOperation : undefined;
				if (chairOperation && (!beforeAgentProcessLaunch || input.resumeBacklogTaskStartReadinessOperationId))
					throw new TRPCError({ code: "FORBIDDEN", message: "首启需要当任主持者重新核实。" });
				if (
					initialCard?.independentTaskCreationProvenance &&
					!initialState.sessions[resolveMainTaskConversationSessionId(initialCard)]?.startedAt
				) {
					await assertIndependentTaskSourceLandedBeforeInitialStart({
						workspaceId: workspaceScope.workspaceId,
						repoPath: workspaceScope.workspacePath,
						card: initialCard,
					});
				}
				const taskMutationIntent = await resolveIntent(
					"start_agent_session_moving_task_card_into_in_progress",
					kanbanRequestOriginActorEvidence,
					input.boardMutationInitiator,
					[input.taskId],
				);
				let readinessOperation: BacklogTaskStartReadinessOperation | null = initialCard
					? await readBacklogTaskStartReadinessOperation(
							workspaceScope.workspaceId,
							initialCard.id,
							initialCard.createdAt,
						)
					: null;
				const initialFound = findTaskCardWithBoardColumnOrThrowNotFound(
					initialState.board,
					input.taskId,
					workspaceScope.workspacePath,
					input.expectedTaskIncarnationCreatedAtEpochMs,
				);
				const confirmation = input.confirmInitialPromptRecovery;
				const staleConfirmation = () =>
					new TRPCError({
						code: "PRECONDITION_FAILED",
						message: "首发恢复条件已变化，请重新核对当前会话、投递情况和原始需求。",
					});
				const assertRecoveryCurrent = async (original?: BacklogTaskStartReadinessOperation) => {
					if (!confirmation) return;
					const latest = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
						workspaceScope,
						input.taskId,
						initialFound.taskCard.createdAt,
					);
					const record =
						original ??
						(await readBacklogTaskStartReadinessOperation(
							workspaceScope.workspaceId,
							input.taskId,
							initialFound.taskCard.createdAt,
						));
					const current = await readInitialPromptRecovery(
						workspaceScope,
						latest,
						latest.persistedWorkspaceSessions[input.taskId],
						record,
					);
					if (!isDeepStrictEqual(confirmation, current)) throw staleConfirmation();
				};
				if (confirmation) {
					if (
						input.discardPriorAgentConversationAndStartFresh ||
						input.resumeBacklogTaskStartReadinessOperationId ||
						input.overrideUnmetBacklogTaskStartConditions ||
						beforeAgentProcessLaunch ||
						trialStart ||
						input.expectedTaskIncarnationCreatedAtEpochMs !== initialFound.taskCard.createdAt ||
						!isDeepStrictEqual(
							confirmation,
							await readInitialPromptRecovery(
								workspaceScope,
								initialFound,
								initialState.sessions[input.taskId],
								readinessOperation,
							),
						)
					)
						throw staleConfirmation();
				}
				const freshStart = input.discardPriorAgentConversationAndStartFresh || confirmation;
				const retryTrialStart = !!(
					trialStart?.previousStart &&
					readinessOperation &&
					readinessOperation.acceptedRequestOriginEvidence.verifiedChairOperation === trialStart.previousStart &&
					readinessOperation.agentProcessLaunchMayHaveBegunAtEpochMs === null &&
					!readinessOperation.agentProcessLaunchConfirmedAtEpochMs &&
					!readinessOperation.launchingSessionSnapshot &&
					!["stopped", "started", "launching"].includes(readinessOperation.review.phase) &&
					["backlog", "in_progress"].includes(initialFound.boardColumnId)
				);
				if (
					chairOperation &&
					!retryTrialStart &&
					(initialFound.boardColumnId !== "backlog" || readinessOperation?.startRequested)
				)
					throw new TRPCError({ code: "CONFLICT", message: "原卡已离开待办或曾请求启动，需核实。" });
				const publishStartOperationReview = (
					card: RuntimeBoardCard,
					operation: BacklogTaskStartReadinessOperation,
				) =>
					publishBacklogTaskStartReadinessReview(
						workspaceScope,
						card,
						operation.unconditionedStartWithoutReadinessReviewTaskFingerprint ? undefined : operation.review,
					);
				const respondWithoutStarting = async (): Promise<RuntimeTaskCardActionStartAgentSessionResponse> => ({
					boardColumnIdOfTaskCardBeforeAction: initialFound.boardColumnId,
					taskCardWasMovedIntoInProgressColumnByThisAction: false,
					agentSessionStartOutcome: "backlog_task_start_readiness_review_pending",
					agentSessionStartFailureMessage: readinessOperation?.review.summary ?? "启动前复核尚未通过。",
					ensuredTaskWorktreeWarningMessage: null,
					startedAgentSessionSummary: null,
					taskCardSnapshotAfterAction: await rereadTaskCardSnapshotAfterSessionSideEffects(
						workspaceScope,
						initialFound,
						initialState.sessions[resolveMainTaskConversationSessionId(initialFound.taskCard)] ?? null,
					),
				});
				if (
					input.resumeBacklogTaskStartReadinessOperationId &&
					(readinessOperation?.acceptedRequestOriginEvidence.verifiedChairOperation ||
						!readinessOperation?.startRequested ||
						readinessOperation.review.operationId !== input.resumeBacklogTaskStartReadinessOperationId)
				)
					return await respondWithoutStarting();
				const mainSessionIdAtStart = resolveMainTaskConversationSessionId(initialFound.taskCard);
				const respondRefusingFreshStartOverPriorConversation = async (
					mainSessionSummary: RuntimeTaskSessionSummary | null | undefined,
				): Promise<RuntimeTaskCardActionStartAgentSessionResponse> => {
					const nativeSessionId =
						mainSessionSummary?.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
					return {
						...(await respondWithoutStarting()),
						agentSessionStartOutcome: "agent_session_has_prior_conversation_so_fresh_start_was_refused",
						agentSessionStartFailureMessage: `任务 ${input.taskId} 的主会话已有既往对话${
							nativeSessionId ? `（原生会话 ${nativeSessionId}）` : ""
						}；start 只启动从没成功启动过的任务，不会用 Initial Prompt 全新开局覆盖它。续接请用 \`kanban task resume --task-id ${input.taskId}\`，或在界面点 Restart this agent session。`,
					};
				};
				// 原启动已核对完成（phase started）后，显式放弃旧对话的 start 是一次新的显式开局，不再受原复核记录约束：
				// 原记录的受理时间早于用户为放弃旧对话而做的 Stop，沿用它会被判成「原启动意图已撤销」。
				// 若原启动停留在核验中（如 Antigravity 登录卡住后退出、始终未留下原生会话 ID 与回执），只要原会话进程
				// 已不在运行且未交接过主会话，显式 --discard-prior-conversation 也必须能打破「resume 拒绝 + start 永等核验」的死结；
				// 但不提前把磁盘记录改写成 started，而是推迟到真实 spawn 边界才接管并继续走回执确认，防止前置/worktree/spawn 失败污染状态。
				let staleUnconfirmedReadinessToReplace: BacklogTaskStartReadinessOperation | null = null;
				let originalStaleReadinessSnapshotBeforeReplacement: BacklogTaskStartReadinessOperation | null = null;
				if (readinessOperation?.agentProcessLaunchMayHaveBegunAtEpochMs) {
					const launchSessionId = readinessOperation.launchingSessionSnapshot?.taskId ?? input.taskId;
					const session = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
						workspaceScope.workspaceId,
						launchSessionId,
					);
					const isLaunchSessionLiveOrStarting = Boolean(
						session && ["live", "starting", "retrying"].includes(resolveSessionFacets(session).liveness),
					);
					if (freshStart) {
						if (initialFound.taskCard.mainTaskConversationSessionId)
							throw new TRPCError({
								code: "PRECONDITION_FAILED",
								message: `任务 ${input.taskId} 交接过主会话（当前主会话 ${initialFound.taskCard.mainTaskConversationSessionId}），--discard-prior-conversation 不能用 Initial Prompt 替换它；请在界面处理该会话。`,
							});
						if (isLaunchSessionLiveOrStarting)
							throw new TRPCError({
								code: "PRECONDITION_FAILED",
								message: `任务 ${input.taskId} 的主会话仍在运行或启动中；要放弃它的对话，先在界面停止该会话，再用 --discard-prior-conversation 全新开局。`,
							});
						if (readinessOperation.review.phase !== "started") {
							staleUnconfirmedReadinessToReplace = readinessOperation;
						}
						readinessOperation = null;
					} else if (
						readinessOperation.review.phase === "started" ||
						(await observeBacklogTaskInitialLaunchReceipt(readinessOperation, session, [
							initialState.sessions[launchSessionId],
						]))
					) {
						readinessOperation.review.phase = "started";
						readinessOperation.startRequested = false;
						readinessOperation.review.summary = "已核对原启动事实，未重复发送 Initial Prompt。";
						await writeBacklogTaskStartReadinessOperation(readinessOperation);
						await publishStartOperationReview(initialFound.taskCard, readinessOperation);
						// 结果码沿用「已跳过」：新建并启动的恢复流程靠它判定「原启动已完成」。会话此刻是否还在跑，
						// 由调用方按快照里的内存摘要另说（CLI 不在跑时指向 task resume）。
						return {
							...(await respondWithoutStarting()),
							agentSessionStartOutcome: "agent_session_already_in_agent_turn_so_start_was_skipped",
						};
					} else {
						readinessOperation.review.phase = "waiting_for_evidence";
						readinessOperation.review.summary = isLaunchSessionLiveOrStarting
							? "原启动可能已执行，正在核验原会话与持久启动事实，避免重复发送 Initial Prompt。"
							: "原启动已尝试过，但会话已结束且未留下原生会话 ID 或首发回执；为避免重复发送 Initial Prompt，普通 start 已拦下。请先确认原启动未实际执行。若终端显示「用原 prompt 全新开局」，可在预览后确认。已 Stop 的任务不会提供自动恢复，可核对后显式使用 --discard-prior-conversation。";
						await writeBacklogTaskStartReadinessOperation(readinessOperation);
						await publishStartOperationReview(initialFound.taskCard, readinessOperation);
						return await respondWithoutStarting();
					}
				}
				// start 只启动从没成功启动过的任务（判据与浏览器 handleStartTask 共用）。in_progress 卡的主会话已有既往
				// 对话（认领导入、崩溃 / 退出、runtime 重启后）时拒绝，绝不以 Initial Prompt 全新开局：新进程的 SessionStart
				// hook 会覆盖记录的原生身份，此后连 Restart 续接的都是新对话（731ea / e3357 事故）。续接走 task resume。
				// 正在 agent 回合的会话仍按下面的「已在 agent 回合」跳过，保持双击 / 重复 start 的幂等结果不变。
				const isNonBacklogStartCandidateColumn =
					initialFound.boardColumnId === "in_progress" ||
					initialFound.boardColumnId === "review" ||
					initialFound.boardColumnId === "validation";
				if (isNonBacklogStartCandidateColumn && !freshStart) {
					const liveMainSessionSummary = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
						workspaceScope.workspaceId,
						mainSessionIdAtStart,
					);
					const mainSessionSummary = liveMainSessionSummary ?? initialState.sessions[mainSessionIdAtStart] ?? null;
					if (
						!(liveMainSessionSummary && resolveSessionFacets(liveMainSessionSummary).turnOwner === "agent") &&
						!isTaskCardMainSessionNeverSuccessfullyLaunched(initialFound.taskCard, mainSessionSummary)
					)
						return await respondRefusingFreshStartOverPriorConversation(mainSessionSummary);
				}
				// 显式放弃旧对话：只在主会话确实不在跑、且卡没交接过主会话时才全新开局。
				// - 还活着（等审查等非 agent 回合）：session-manager 对活会话不会重启，只会把这次带 Initial Prompt 的请求记成
				//   它的重启请求，日后崩溃自动重启时才悄悄全新开局。先停掉它再来。
				// - 交接过主会话：启动会被改道去续接当前主会话（runtime-api 的交接重定向），放弃不了。
				if (isNonBacklogStartCandidateColumn && freshStart) {
					if (initialFound.taskCard.mainTaskConversationSessionId)
						throw new TRPCError({
							code: "PRECONDITION_FAILED",
							message: `任务 ${input.taskId} 交接过主会话（当前主会话 ${initialFound.taskCard.mainTaskConversationSessionId}），--discard-prior-conversation 不能用 Initial Prompt 替换它；请在界面处理该会话。`,
						});
					const liveMainSessionSummary = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
						workspaceScope.workspaceId,
						mainSessionIdAtStart,
					);
					if (
						liveMainSessionSummary &&
						["live", "starting", "retrying"].includes(resolveSessionFacets(liveMainSessionSummary).liveness) &&
						resolveSessionFacets(liveMainSessionSummary).turnOwner !== "agent"
					)
						throw new TRPCError({
							code: "PRECONDITION_FAILED",
							message: `任务 ${input.taskId} 的主会话还在运行；要放弃它的对话，先在界面停止该会话，再用 --discard-prior-conversation 全新开局。`,
						});
				}
				if (
					initialFound.boardColumnId === "backlog" ||
					(initialFound.boardColumnId === "in_progress" &&
						readinessOperation &&
						readinessOperation.review.phase !== "started")
				) {
					const prepared = await prepareBacklogTaskStartReadiness({
						scope: workspaceScope,
						card: initialFound.taskCard,
						board: initialState.board,
						request: input,
						evidence:
							!trialStart && kanbanRequestOriginActorEvidence?.verifiedChairOperation
								? { ...kanbanRequestOriginActorEvidence, verifiedChairOperation: undefined }
								: kanbanRequestOriginActorEvidence,
						retryTrialStart,
						startRequested: true,
						taskEditorCreationStartAcceptedAtEpochMs,
						authorizeUnshelvingForExplicitBacklogStart:
							initialFound.boardColumnId === "backlog" &&
							!input.resumeBacklogTaskStartReadinessOperationId &&
							!beforeAgentProcessLaunch,
						publishReview: (review) =>
							publishBacklogTaskStartReadinessReview(workspaceScope, initialFound.taskCard, review),
					});
					readinessOperation = prepared.record;
					assertTrial(initialFound.taskCard);
					if (!prepared.canStart) return await respondWithoutStarting();
				}
				const revalidateReadiness = async (
					card: RuntimeBoardCard,
					columnId: string,
					launchingWorkspacePath?: string,
				) => {
					if (!readinessOperation) return;
					try {
						await assertBacklogTaskReadinessReportStillCurrent(
							readinessOperation,
							card,
							columnId,
							launchingWorkspacePath,
						);
					} catch (error) {
						if (readinessOperation.review.phase !== "stopped") readinessOperation.review.phase = "invalidated";
						readinessOperation.review.summary = toErrorMessage(error);
						await writeBacklogTaskStartReadinessOperation(readinessOperation);
						await publishStartOperationReview(card, readinessOperation);
						throw error;
					}
				};
				await revalidateReadiness(initialFound.taskCard, initialFound.boardColumnId);
				const readinessWorktree = readinessOperation
					? await ensureTaskWorktreeReportingFailure(workspaceScope, initialFound.taskCard)
					: null;
				if (readinessWorktree?.ok)
					await revalidateReadiness(initialFound.taskCard, initialFound.boardColumnId, readinessWorktree.path);
				if (trialStart) {
					if (!readinessOperation) throw new TRPCError({ code: "CONFLICT", message: "无法核实首启记录。" });
					// 准备工作树可能耗时。只对试用原卡在移列前再核一次当任授权和当前决定。
					await beforeAgentProcessLaunch?.();
				}
				// 先移列、再起会话：与浏览器一致，也守住「backlog 单向」——启动失败后卡留在 in_progress，
				// 会话状态与错误保持可见，而不是悄悄回到 backlog 像从没点过。
				const movement = await mutateWorkspaceState<{
					foundAfterMovement: TaskCardFoundWithBoardColumn;
					boardColumnIdOfTaskCardBeforeAction: RuntimeBoardColumnId;
					taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null;
				}>(workspaceScope.workspacePath, taskMutationIntent, async (state) => {
					let found = findTaskCardWithBoardColumnOrThrowNotFound(
						state.board,
						input.taskId,
						workspaceScope.workspacePath,
						input.expectedTaskIncarnationCreatedAtEpochMs,
					);
					if (
						confirmation &&
						(found.boardColumnId !== "in_progress" ||
							found.taskCard.mainTaskConversationSessionId ||
							fingerprintBacklogTaskStartReadinessInput(found.taskCard) !==
								fingerprintBacklogTaskStartReadinessInput(initialFound.taskCard))
					)
						throw staleConfirmation();
					let boardBeforeMovement = state.board;
					const report = readinessOperation
						? await assertBacklogTaskReadinessReportStillCurrent(
								readinessOperation,
								found.taskCard,
								found.boardColumnId,
								readinessWorktree?.ok ? readinessWorktree.path : undefined,
							)
						: null;
					assertTrial(found.taskCard);
					if (
						chairOperation &&
						((found.boardColumnId !== "backlog" &&
							!(retryTrialStart && found.boardColumnId === initialFound.boardColumnId)) ||
							report?.decision.remainingWorkRevision ||
							found.taskCard.backlogTaskStartReadinessExecutionRevision)
					)
						throw new TRPCError({ code: "CONFLICT", message: "试用卡需复核或修订，原题未更改。" });
					if (readinessOperation && readinessWorktree?.ok) {
						// 模型建议仅留在报告中，卡片只投影程序提示。兼容旧客户端读取必填字段。
						const revision = report?.decision.remainingWorkRevision
							? {
									operationId: report.operationId,
									assessedAtEpochMs: report.assessedAtEpochMs,
									currentExecutionInstructions: BACKLOG_REMAINING_WORK_NOTICE,
									revisedTaskFingerprint: fingerprintBacklogTaskStartReadinessInput(found.taskCard),
								}
							: undefined;
						if (!isDeepStrictEqual(revision, found.taskCard.backlogTaskStartReadinessExecutionRevision)) {
							const revised = { ...found.taskCard, backlogTaskStartReadinessExecutionRevision: revision };
							boardBeforeMovement = {
								...state.board,
								columns: state.board.columns.map((column) =>
									column.id === found.boardColumnId
										? {
												...column,
												cards: column.cards.map((card) => (card.id === revised.id ? revised : card)),
											}
										: column,
								),
							};
							found = { ...found, taskCard: revised };
						}
					}
					if (beforeAgentProcessLaunch && !readinessOperation)
						assertTaskCardUnshelvedBeforeStageAction(found.taskCard);
					const allowsInPlaceClaimedFreshMainStart =
						(found.boardColumnId === "review" || found.boardColumnId === "validation") &&
						isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation(found.taskCard);
					if (
						found.boardColumnId !== "backlog" &&
						found.boardColumnId !== "in_progress" &&
						!allowsInPlaceClaimedFreshMainStart
					) {
						throw createTaskCardInBoardColumnNotAllowingActionError(
							`Task "${input.taskId}" is in "${found.boardColumnId}" and can only be started from backlog or in_progress.`,
						);
					}
					const taskSessionSummaryPersistedInWorkspaceSessionsFile =
						resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, input.taskId);
					if (found.boardColumnId === "in_progress" || allowsInPlaceClaimedFreshMainStart) {
						assertTaskCardUnshelvedBeforeStageAction(found.taskCard);
						// 本来就在 in_progress（或跨实例认领降级为 fresh_session 停在 review/validation 就地启动新主会话）：
						// 保留原列，仅在尚未启动的原操作需要重新修订时保存。
						return {
							board: boardBeforeMovement,
							value: {
								foundAfterMovement: found,
								boardColumnIdOfTaskCardBeforeAction: found.boardColumnId,
								taskSessionSummaryPersistedInWorkspaceSessionsFile,
							},
							save: boardBeforeMovement !== state.board,
						};
					}
					const boardAfterUnshelvingBacklog = setTaskCardShelvingState(
						boardBeforeMovement,
						input.taskId,
						false,
					).board;
					const moved = moveTaskToColumn(boardAfterUnshelvingBacklog, input.taskId, "in_progress", undefined, {
						insertAtIndex: input.insertAtIndexWithinInProgressBoardColumn,
					});
					if (!moved.moved || !moved.task) {
						throw new TRPCError({
							code: "INTERNAL_SERVER_ERROR",
							message: `Task "${input.taskId}" could not be moved to in_progress.`,
						});
					}
					return {
						board: moved.board,
						value: {
							foundAfterMovement: { taskCard: moved.task, boardColumnId: "in_progress" },
							boardColumnIdOfTaskCardBeforeAction: found.boardColumnId,
							taskSessionSummaryPersistedInWorkspaceSessionsFile,
						},
					};
				});
				broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, movement.saved);
				const { foundAfterMovement, boardColumnIdOfTaskCardBeforeAction } = movement.value;
				const taskSessionSummaryPersistedInWorkspaceSessionsFile =
					movement.value.taskSessionSummaryPersistedInWorkspaceSessionsFile;
				const buildResponse = async (
					outcome: Pick<
						RuntimeTaskCardActionStartAgentSessionResponse,
						| "agentSessionStartOutcome"
						| "agentSessionStartFailureMessage"
						| "ensuredTaskWorktreeWarningMessage"
						| "startedAgentSessionSummary"
					>,
				): Promise<RuntimeTaskCardActionStartAgentSessionResponse> => {
					if (readinessOperation) {
						const agentProcessLaunched = [
							"agent_session_started",
							"agent_session_already_in_agent_turn_so_start_was_skipped",
						].includes(outcome.agentSessionStartOutcome);
						const launched = outcome.startedAgentSessionSummary;
						const prepared = readinessOperation.launchingSessionSnapshot;
						if (
							outcome.agentSessionStartOutcome === "agent_session_started" &&
							readinessOperation.agentProcessLaunchMayHaveBegunAtEpochMs !== null &&
							launched?.startedAt != null &&
							launched.pid !== null &&
							prepared?.runtimeSessionIncarnationId &&
							launched.taskId === prepared.taskId &&
							launched.agentId === prepared.agentId &&
							launched.runtimeSessionIncarnationId === prepared.runtimeSessionIncarnationId
						)
							readinessOperation.agentProcessLaunchConfirmedAtEpochMs = Date.now();
						const acceptedInitialPrompt =
							agentProcessLaunched &&
							(await observeBacklogTaskInitialLaunchReceipt(
								readinessOperation,
								outcome.startedAgentSessionSummary,
							));
						readinessOperation.review.phase = acceptedInitialPrompt
							? "started"
							: ["stopped", "invalidated", "waiting_for_evidence"].includes(readinessOperation.review.phase)
								? readinessOperation.review.phase
								: agentProcessLaunched || readinessOperation.agentProcessLaunchMayHaveBegunAtEpochMs
									? "waiting_for_evidence"
									: "start_failed";
						if (acceptedInitialPrompt) readinessOperation.startRequested = false;
						readinessOperation.review.summary = acceptedInitialPrompt
							? readinessOperation.launchedWithoutInitialPrompt
								? "已核对原会话启动事实（无 Initial Prompt）。"
								: "已核对原启动和 Initial Prompt 接受事实。"
							: (outcome.agentSessionStartFailureMessage ??
								(readinessOperation.launchedWithoutInitialPrompt
									? "等待核验原会话启动事实。"
									: "等待核验原会话是否已接受 Initial Prompt。"));
						await writeBacklogTaskStartReadinessOperation(readinessOperation);
						await publishStartOperationReview(foundAfterMovement.taskCard, readinessOperation);
					}
					return {
						boardColumnIdOfTaskCardBeforeAction,
						taskCardWasMovedIntoInProgressColumnByThisAction:
							movement.saved && boardColumnIdOfTaskCardBeforeAction === "backlog",
						...outcome,
						taskCardSnapshotAfterAction: await rereadTaskCardSnapshotAfterSessionSideEffects(
							workspaceScope,
							foundAfterMovement,
							taskSessionSummaryPersistedInWorkspaceSessionsFile,
						),
					};
				};

				// 已在 agent 回合（旧 state==="running" ⟺ facet turnOwner==="agent"）就不重复启动：双击「开始」、
				// 或 CLI 对一张正在跑的卡再 start 一次，都不该以原 prompt 再起一段新对话。
				// 有既往对话、但不在 agent 回合的 in_progress 卡已在前面拒绝（731ea），走到这里的只剩从没启动过的卡与显式放弃旧对话。
				//
				// 判据只采信 runtime 内存里的摘要，**绝不**退回 sessions.json 的持久化摘要：盘上那条是写入那一刻的快照，
				// runtime 重启后仍可能声称 agent 回合 / live，而进程早已随旧 runtime 消失。加载过的项目，内存摘要已经过
				// hydrate 时的「不可恢复进程归零」对账；没加载的项目在本 runtime 里不可能有活会话（内存查询为 null），
				// 放行即可——startTaskSession 会自己加载该项目的会话管理器（同一条 hydrate 对账），不会与盘上状态冲突。
				// 采信持久化摘要会让重启后对未加载项目的卡 start 被静默跳过：卡留在 in_progress、却没有会话。
				const existingTaskSessionSummaryLiveInRuntimeProcessMemory =
					deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
						workspaceScope.workspaceId,
						resolveMainTaskConversationSessionId(foundAfterMovement.taskCard),
					);
				if (
					existingTaskSessionSummaryLiveInRuntimeProcessMemory &&
					resolveSessionFacets(existingTaskSessionSummaryLiveInRuntimeProcessMemory).turnOwner === "agent"
				) {
					return await buildResponse({
						agentSessionStartOutcome: "agent_session_already_in_agent_turn_so_start_was_skipped",
						agentSessionStartFailureMessage: null,
						ensuredTaskWorktreeWarningMessage: null,
						startedAgentSessionSummary: null,
					});
				}

				// startTaskSession 自己也会在 worktree 缺失时建它（resolveExistingTaskCwdOrEnsure），但对**已存在**的
				// worktree 不同步 ignored path / 项目本地 agent 配置、不回传 warning、失败时也不记启动诊断——
				// 所以仍先显式 ensure（与浏览器、迁移前 CLI 一致）。
				const ensured =
					readinessWorktree ??
					(await ensureTaskWorktreeReportingFailure(workspaceScope, foundAfterMovement.taskCard));
				if (!ensured.ok) {
					return await buildResponse({
						agentSessionStartOutcome: "task_worktree_ensure_failed",
						agentSessionStartFailureMessage: ensured.failureMessage,
						ensuredTaskWorktreeWarningMessage: null,
						startedAgentSessionSummary: null,
					});
				}
				// 试用首轮只影响本次启动参数及其确认依据。原题面、附件、启动复核指纹与后续续接均不改写。
				const launchCard = trialStart
					? { ...foundAfterMovement.taskCard, prompt: trialStart.prompt }
					: foundAfterMovement.taskCard;
				const launchHints = {
					agentTerminalGeometryForTaskSessionSpawn: input.agentTerminalGeometryForTaskSessionSpawn,
					currentReadinessOperationId:
						readinessOperation?.review.operationId ??
						(confirmation?.appendedReadinessNotice
							? staleUnconfirmedReadinessToReplace?.review.operationId
							: undefined),
				};
				const started = await startTaskSessionReportingFailure(
					workspaceScope,
					launchCard,
					launchHints,
					"Could not start task session.",
					readinessOperation
						? async (launchingSummary, launchContext) => {
								const latest = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
									workspaceScope,
									input.taskId,
									initialFound.taskCard.createdAt,
								);
								if (launchingSummary.workspacePath !== ensured.path)
									throw new Error("实际启动目录已变化，原复核不再授权启动。");
								await revalidateReadiness(latest.taskCard, latest.boardColumnId, ensured.path);
								if (!readinessOperation) throw new Error("启动操作不存在。");
								if (launchContext?.beforeNativeForkPreparation) {
									// Antigravity 原生 session/fork 前仅做只读资格与 Stop 复核，
									// 绝不提前写入 launching 或 agentProcessLaunchMayHaveBegunAtEpochMs，
									// 防止 fork 期间取消/崩溃使卡片卡死在 waiting_for_evidence。
									try {
										const latestCardBeforeFork =
											await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
												workspaceScope,
												input.taskId,
												initialFound.taskCard.createdAt,
											);
										assertBacklogTaskStartInputStillCurrent(
											readinessOperation,
											latestCardBeforeFork.taskCard,
											latestCardBeforeFork.boardColumnId,
										);
										assertBacklogTaskStartNotStoppedAtLaunchBoundary(readinessOperation);
									} catch (error) {
										try {
											const afterForkPreCheckFailure =
												await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
													workspaceScope,
													input.taskId,
													initialFound.taskCard.createdAt,
												);
											await revalidateReadiness(
												afterForkPreCheckFailure.taskCard,
												afterForkPreCheckFailure.boardColumnId,
											);
										} catch {
											/* 补证保留具体的 Stop 或失效状态。 */
										}
										await writeBacklogTaskStartReadinessOperation(readinessOperation);
										throw error;
									}
									return;
								}
								readinessOperation.review.phase = "launching";
								readinessOperation.launchingSessionSnapshot = launchingSummary;
								const rawInitialPromptText = (
									buildTaskSessionStartRequestFromBoardCard(launchCard, launchHints).prompt ?? ""
								).trim();
								const handedStartupPromptText = launchContext?.startupPromptTextAsHandedToAgent?.trim() ?? "";
								readinessOperation.launchedWithoutInitialPrompt =
									!rawInitialPromptText && !handedStartupPromptText;
								readinessOperation.initialPromptSha256 = rawInitialPromptText
									? submittedPromptSha256(rawInitialPromptText)
									: null;
								readinessOperation.handedInitialPromptSha256 = handedStartupPromptText
									? submittedPromptSha256(handedStartupPromptText)
									: null;
								readinessOperation.agentProcessLaunchMayHaveBegunAtEpochMs = Date.now();
								readinessOperation.agentProcessLaunchConfirmedAtEpochMs = undefined;
								try {
									trialStart?.checkHanded(handedStartupPromptText);
									await writeBacklogTaskStartReadinessOperation(readinessOperation);
									await beforeAgentProcessLaunch?.();
									const immediatelyBeforeLaunch =
										await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
											workspaceScope,
											input.taskId,
											initialFound.taskCard.createdAt,
										);
									await revalidateReadiness(
										immediatelyBeforeLaunch.taskCard,
										immediatelyBeforeLaunch.boardColumnId,
										ensured.path,
									);
									const latestCardBeforeSpawn = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
										workspaceScope,
										input.taskId,
										initialFound.taskCard.createdAt,
									);
									assertBacklogTaskStartInputStillCurrent(
										readinessOperation,
										latestCardBeforeSpawn.taskCard,
										latestCardBeforeSpawn.boardColumnId,
									);
									assertBacklogTaskStartNotStoppedAtLaunchBoundary(readinessOperation);
									assertTrial(latestCardBeforeSpawn.taskCard);
								} catch (error) {
									clearUnspawnedBacklogStartLaunchEvidence(readinessOperation);
									try {
										const afterGateFailure = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
											workspaceScope,
											input.taskId,
											initialFound.taskCard.createdAt,
										);
										await revalidateReadiness(afterGateFailure.taskCard, afterGateFailure.boardColumnId);
									} catch {
										/* 补证保留具体的 Stop 或失效状态。 */
									}
									if (
										error instanceof BacklogTaskStartReadinessRuntimeClosingError &&
										!["stopped"].includes(readinessOperation.review.phase)
									)
										readinessOperation.review.phase = "waiting_for_evidence";
									await writeBacklogTaskStartReadinessOperation(readinessOperation);
									throw error;
								}
							}
						: staleUnconfirmedReadinessToReplace
							? async (launchingSummary, launchContext) => {
									if (launchContext?.beforeNativeForkPreparation) return;
									if (confirmation) {
										if (
											launchingSummary.agentId !== "codex" ||
											launchingSummary.taskId !== input.taskId ||
											!launchingSummary.runtimeSessionIncarnationId ||
											launchingSummary.runtimeSessionIncarnationId ===
												confirmation.runtimeSessionIncarnationId
										)
											throw staleConfirmation();
										await assertRecoveryCurrent();
									}
									originalStaleReadinessSnapshotBeforeReplacement = structuredClone(
										staleUnconfirmedReadinessToReplace,
									);
									staleUnconfirmedReadinessToReplace.review.phase = "launching";
									staleUnconfirmedReadinessToReplace.review.summary =
										"已按显式要求放弃原未确认启动，正在以 Initial Prompt 重新开局。";
									staleUnconfirmedReadinessToReplace.review.updatedAtEpochMs = Date.now();
									staleUnconfirmedReadinessToReplace.startRequested = true;
									staleUnconfirmedReadinessToReplace.acceptedAtEpochMs = Date.now();
									staleUnconfirmedReadinessToReplace.acceptedStartRequest = {
										...input,
										confirmInitialPromptRecovery: undefined,
										discardPriorAgentConversationAndStartFresh: undefined,
									};
									staleUnconfirmedReadinessToReplace.laterGenerationWithoutStartObserved = undefined;
									staleUnconfirmedReadinessToReplace.launchingSessionSnapshot = launchingSummary;
									const rawInitialPromptText = (
										buildTaskSessionStartRequestFromBoardCard(foundAfterMovement.taskCard, launchHints)
											.prompt ?? ""
									).trim();
									const handedStartupPromptText =
										launchContext?.startupPromptTextAsHandedToAgent?.trim() ?? "";
									staleUnconfirmedReadinessToReplace.launchedWithoutInitialPrompt =
										!rawInitialPromptText && !handedStartupPromptText;
									staleUnconfirmedReadinessToReplace.initialPromptSha256 = rawInitialPromptText
										? submittedPromptSha256(rawInitialPromptText)
										: null;
									staleUnconfirmedReadinessToReplace.handedInitialPromptSha256 = handedStartupPromptText
										? submittedPromptSha256(handedStartupPromptText)
										: null;
									staleUnconfirmedReadinessToReplace.agentProcessLaunchMayHaveBegunAtEpochMs = Date.now();
									staleUnconfirmedReadinessToReplace.agentProcessLaunchConfirmedAtEpochMs = undefined;
									try {
										await writeBacklogTaskStartReadinessOperation(staleUnconfirmedReadinessToReplace);
										await beforeAgentProcessLaunch?.();
										// 落盘期间仍可能收到原代身份、Stop 或接受回执。以被替换的旧代为准复核。
										if (confirmation)
											await assertRecoveryCurrent(originalStaleReadinessSnapshotBeforeReplacement);
										readinessOperation = staleUnconfirmedReadinessToReplace;
									} catch (error) {
										if (originalStaleReadinessSnapshotBeforeReplacement) {
											await writeBacklogTaskStartReadinessOperation(
												originalStaleReadinessSnapshotBeforeReplacement,
											);
										}
										throw error;
									}
								}
							: beforeAgentProcessLaunch
								? async (_launchingSummary, launchContext) => {
										if (launchContext?.beforeNativeForkPreparation) return;
										await beforeAgentProcessLaunch();
									}
								: undefined,
					readinessOperation?.review.operationId ?? staleUnconfirmedReadinessToReplace?.review.operationId,
				);
				if (!started.ok) {
					if (
						staleUnconfirmedReadinessToReplace &&
						originalStaleReadinessSnapshotBeforeReplacement &&
						started.agentProcessConfirmedNotSpawned
					) {
						// 本次显式重开在 spawn 前就失败：恢复原未确认启动快照，既不擦除防重投护栏，也不置为 invalidated 触发后台重跑。
						await writeBacklogTaskStartReadinessOperation(originalStaleReadinessSnapshotBeforeReplacement);
						await publishStartOperationReview(
							foundAfterMovement.taskCard,
							originalStaleReadinessSnapshotBeforeReplacement,
						);
						readinessOperation = null;
					} else {
						if (readinessOperation && started.agentProcessConfirmedNotSpawned) {
							clearUnspawnedBacklogStartLaunchEvidence(readinessOperation);
						}
						if (
							readinessOperation &&
							!["stopped", "invalidated"].includes(readinessOperation.review.phase) &&
							readinessOperation.agentProcessLaunchMayHaveBegunAtEpochMs === null
						) {
							try {
								const afterStartFailure = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
									workspaceScope,
									input.taskId,
									initialFound.taskCard.createdAt,
								);
								await revalidateReadiness(afterStartFailure.taskCard, afterStartFailure.boardColumnId);
							} catch {
								/* 补证保留具体的 Stop 或失效状态。 */
							}
						}
					}
					return await buildResponse({
						agentSessionStartOutcome: "agent_session_start_failed",
						agentSessionStartFailureMessage: started.failureMessage,
						ensuredTaskWorktreeWarningMessage: ensured.warningMessage,
						startedAgentSessionSummary: null,
					});
				}
				return await buildResponse({
					agentSessionStartOutcome: "agent_session_started",
					agentSessionStartFailureMessage: null,
					ensuredTaskWorktreeWarningMessage: ensured.warningMessage,
					startedAgentSessionSummary: started.startedSummary,
				});
			}),

		// CLI `task resume`：与界面 Restart 同义，按记录的原生身份续接主会话（不重投 Initial Prompt、不带 Plan 起步、
		// 不移列）。续跑请求走与 Done 重开相同的「卡片 → 启动请求」路径，agent / 模型按策略表取上一次实际运行的值。
		// 程序化入口：不清除显式 Stop，Stop 仍有效时拒绝并说明。
		resumeTaskCardMainAgentSessionWithoutResendingPrompt: async (workspaceScope, input) =>
			await runSeriallyForTaskCards(workspaceScope, [input.taskId], async () => {
				const found = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
					workspaceScope,
					input.taskId,
					input.expectedTaskIncarnationCreatedAtEpochMs,
				);
				if (found.boardColumnId === "trash") {
					throw createTaskCardInBoardColumnNotAllowingActionError(
						`Task "${input.taskId}" is in Done; reopen it from Done instead of resuming its agent session.`,
					);
				}
				// Backlog 卡不在执行阶段（runtime 也拒绝在 Backlog 起会话）；开局用 start。
				if (found.boardColumnId === "backlog") {
					throw createTaskCardInBoardColumnNotAllowingActionError(
						`Task "${input.taskId}" is in Backlog; start it with \`kanban task start --task-id ${input.taskId}\`.`,
					);
				}
				assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(found.taskCard);
				// 与 start、程序化唤醒同口径：搁置中的卡不起 agent；主会话交接暂停期间等人处理，不续接。
				if (isTaskCardShelved(found.taskCard))
					throw new TRPCError({ code: "PRECONDITION_FAILED", message: "任务已搁置；先取消搁置，再续接会话。" });
				if (isTaskMainSessionHandoverSuspendingAutomaticActions(found.taskCard))
					throw new TRPCError({
						code: "PRECONDITION_FAILED",
						message: "任务正在交接主会话，暂停自动动作；请在界面处理交接后再续接。",
					});
				const mainSessionId = resolveMainTaskConversationSessionId(found.taskCard);
				const liveMainSessionSummary = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
					workspaceScope.workspaceId,
					mainSessionId,
				);
				const mainSessionSummary =
					liveMainSessionSummary ?? found.taskSessionSummaryPersistedInWorkspaceSessionsFile ?? null;
				const respond = async (
					outcome: RuntimeTaskCardMainAgentSessionResumeOutcome,
					failureMessage: string | null,
					extra: { ensuredTaskWorktreeWarningMessage?: string | null; resumed?: RuntimeTaskSessionSummary } = {},
				): Promise<RuntimeTaskCardActionResumeMainAgentSessionResponse> => {
					const snapshot = await rereadTaskCardSnapshotAfterSessionSideEffects(
						workspaceScope,
						found,
						found.taskSessionSummaryPersistedInWorkspaceSessionsFile,
					);
					return {
						boardColumnIdContainingTaskCard: snapshot.boardColumnIdContainingTaskCard,
						mainAgentSessionResumeOutcome: outcome,
						mainAgentSessionResumeFailureMessage: failureMessage,
						// 取续接后的摘要：Claude 预检可能沿 continued-in 链改钉身份。没续接成的结果不报 id。
						resumedNativeConversationSessionId:
							extra.resumed?.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
						ensuredTaskWorktreeWarningMessage: extra.ensuredTaskWorktreeWarningMessage ?? null,
						resumedAgentSessionSummary: extra.resumed ?? null,
						taskCardSnapshotAfterAction: snapshot,
					};
				};
				if (liveMainSessionSummary && resolveSessionFacets(liveMainSessionSummary).liveness === "live")
					return await respond("agent_session_already_running", null, { resumed: liveMainSessionSummary });
				const mainSessionDivergence = resolveTaskCardMainSessionNativeConversationDivergence(found.taskCard);
				if (mainSessionDivergence)
					return await respond(
						"agent_session_resume_failed",
						`任务 ${input.taskId} 的主会话原生对话（${mainSessionDivergence.agentId}:${mainSessionDivergence.nativeSessionId}）与本机同 UUID 副本存在真实分叉，已保留现场并禁止自动续接：${mainSessionDivergence.summaryMessage}`,
					);
				if (isTaskCardMainSessionNeverSuccessfullyLaunched(found.taskCard, mainSessionSummary))
					return await respond(
						"no_prior_agent_conversation_to_resume",
						`任务 ${input.taskId} 的主会话从没成功启动过，没有可续接的对话；开局请用 \`kanban task start --task-id ${input.taskId}\`。`,
					);
				const assertMainSessionNotExplicitlyStopped = async () => {
					const stopped = (await lifecycleSessionOperations.read(workspaceScope)).explicitlyStoppedSessionIds;
					if ([input.taskId, mainSessionId].some((id) => stopped.includes(id)))
						throw new TaskMainAgentSessionExplicitlyStoppedError();
				};
				try {
					await assertMainSessionNotExplicitlyStopped();
				} catch (error) {
					if (!(error instanceof TaskMainAgentSessionExplicitlyStoppedError)) throw error;
					return await respond("agent_session_explicitly_stopped_by_user", error.message);
				}
				const ensured = await ensureTaskWorktreeReportingFailure(workspaceScope, found.taskCard);
				if (!ensured.ok) return await respond("task_worktree_ensure_failed", ensured.failureMessage);
				// agent 与界面 Restart（refreshTaskTerminal）同一兜底链：上一次实际运行的 agent 优先，卡片上的 agent 只是
				// 「下次想用谁」的意图。runtime 只读会话管理器里的摘要，摘要退化成占位时会落到项目默认 agent。
				const resumingAgentId =
					mainSessionSummary?.agentId ??
					(mainSessionSummary?.agentNativeConversationSessionIdentity?.sourceAgentId as
						| RuntimeBoardCard["agentId"]
						| undefined) ??
					found.taskCard.mostRecentlyLaunchedAgentSessionAgentId ??
					found.taskCard.agentId;
				const resumed = await startTaskSessionReportingFailure(
					workspaceScope,
					resumingAgentId ? { ...found.taskCard, agentId: resumingAgentId } : found.taskCard,
					{
						priorAgentConversationResumption: createPriorAgentConversationResumption(
							"explicit_task_main_agent_session_resume",
						),
						agentTerminalGeometryForTaskSessionSpawn: input.agentTerminalGeometryForTaskSessionSpawn,
					},
					"Could not resume task session.",
					// 启动前（锁外、进程拉起之前）再核一次：等待期间用户可能刚点了 Stop。
					assertMainSessionNotExplicitlyStopped,
					undefined,
					{ kind: "existing_session_resume", reason: "task_card_main_session_resume" },
				);
				if (!resumed.ok) {
					const stoppedWhileLaunching = await assertMainSessionNotExplicitlyStopped().then(
						() => false,
						(error: unknown) => error instanceof TaskMainAgentSessionExplicitlyStoppedError,
					);
					return await respond(
						stoppedWhileLaunching ? "agent_session_explicitly_stopped_by_user" : "agent_session_resume_failed",
						resumed.failureMessage,
						{ ensuredTaskWorktreeWarningMessage: ensured.warningMessage },
					);
				}
				return await respond("agent_session_resumed", null, {
					ensuredTaskWorktreeWarningMessage: ensured.warningMessage,
					resumed: resumed.startedSummary,
				});
			}),

		moveTaskCardIntoReviewByHandingTurnToUser: async (workspaceScope, input, kanbanRequestOriginActorEvidence) =>
			await runSeriallyForTaskCards(workspaceScope, [input.taskId], async () => {
				// 锁外预检：翻了回合却移不了列，会留下「用户回合却挂在 in_progress」的卡（浏览器的 review-bounce 不会
				// 再把它拉回，因为要求 turnOwner=agent）。所以只有 in_progress 的卡才去翻回合。
				const foundBeforeHandoff = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
					workspaceScope,
					input.taskId,
					input.expectedTaskIncarnationCreatedAtEpochMs,
				);
				assertTaskCardUnshelvedBeforeStageAction(foundBeforeHandoff.taskCard);
				if (foundBeforeHandoff.boardColumnId !== "in_progress") {
					throw createTaskCardInBoardColumnNotAllowingActionError(
						`Task "${input.taskId}" is in "${foundBeforeHandoff.boardColumnId}" and can only be moved to review from in_progress.`,
					);
				}
				const handoff = await deps.runtimeApi
					.transitionTaskToReview(workspaceScope, {
						taskId: resolveMainTaskConversationSessionId(foundBeforeHandoff.taskCard),
					})
					.catch((error: unknown) => ({ ok: false, summary: null, error: toErrorMessage(error) }));
				if (!handoff.ok) {
					return {
						agentTurnHandoffToUserOutcome: "agent_turn_handoff_to_user_failed",
						agentTurnHandoffToUserFailureMessage: handoff.error ?? "Could not hand the agent turn to the user.",
						taskCardWasMovedIntoReviewColumnByThisAction: false,
						taskCardSnapshotAfterAction: buildTaskCardSnapshot(
							workspaceScope,
							foundBeforeHandoff,
							foundBeforeHandoff.taskSessionSummaryPersistedInWorkspaceSessionsFile,
							foundBeforeHandoff.persistedWorkspaceSessions,
						),
					};
				}
				// 人工动作持有同一按卡队列，交还回合后由本命令显式移列，保留发起方。
				const movement = await mutateWorkspaceState<{
					foundAfterMovement: TaskCardFoundWithBoardColumn;
					taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null;
				}>(
					workspaceScope.workspacePath,
					await resolveIntent(
						"move_task_card_into_review_handing_agent_turn_to_user",
						kanbanRequestOriginActorEvidence,
						input.boardMutationInitiator,
						[input.taskId],
					),
					(state) => {
						const found = findTaskCardWithBoardColumnOrThrowNotFound(
							state.board,
							input.taskId,
							workspaceScope.workspacePath,
							input.expectedTaskIncarnationCreatedAtEpochMs,
						);
						const taskSessionSummaryPersistedInWorkspaceSessionsFile =
							resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, input.taskId);
						// 已在 review 或已被挪到别处时，尊重最新位置。
						if (found.boardColumnId !== "in_progress") {
							return {
								board: state.board,
								value: { foundAfterMovement: found, taskSessionSummaryPersistedInWorkspaceSessionsFile },
								save: false,
							};
						}
						const moved = moveTaskToColumn(state.board, input.taskId, "review");
						if (!moved.moved || !moved.task) {
							return {
								board: state.board,
								value: { foundAfterMovement: found, taskSessionSummaryPersistedInWorkspaceSessionsFile },
								save: false,
							};
						}
						return {
							board: moved.board,
							value: {
								foundAfterMovement: { taskCard: moved.task, boardColumnId: "review" },
								taskSessionSummaryPersistedInWorkspaceSessionsFile,
							},
						};
					},
				);
				broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, movement.saved);
				return {
					agentTurnHandoffToUserOutcome: "agent_turn_handed_to_user",
					agentTurnHandoffToUserFailureMessage: null,
					taskCardWasMovedIntoReviewColumnByThisAction: movement.saved,
					taskCardSnapshotAfterAction: buildTaskCardSnapshot(
						workspaceScope,
						movement.value.foundAfterMovement,
						movement.value.taskSessionSummaryPersistedInWorkspaceSessionsFile,
						movement.state.sessions,
					),
				};
			}),

		moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects: async (
			workspaceScope,
			input,
			kanbanRequestOriginActorEvidence,
		) =>
			await runSeriallyForTaskCards(workspaceScope, [input.taskId], async () => {
				const movement = await mutateWorkspaceState<{
					foundAfterMovement: TaskCardFoundWithBoardColumn;
					boardColumnIdOfTaskCardBeforeAction: RuntimeBoardColumnId;
					taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null;
				}>(
					workspaceScope.workspacePath,
					await resolveIntent(
						"move_task_card_between_non_trash_columns_without_session_side_effects",
						kanbanRequestOriginActorEvidence,
						input.boardMutationInitiator,
						[input.taskId],
					),
					(state) => {
						const found = findTaskCardWithBoardColumnOrThrowNotFound(
							state.board,
							input.taskId,
							workspaceScope.workspacePath,
							input.expectedTaskIncarnationCreatedAtEpochMs,
						);
						assertTaskCardUnshelvedBeforeStageAction(found.taskCard);
						if (
							!isTaskCardBoardPlacementChangeAllowedWithoutSessionSideEffects(
								found.boardColumnId,
								input.targetBoardColumnId,
							)
						) {
							throw createTaskCardInBoardColumnNotAllowingActionError(
								`Task "${input.taskId}" cannot be moved from "${found.boardColumnId}" to "${input.targetBoardColumnId}" without session side effects.`,
							);
						}
						const unchanged = {
							board: state.board,
							value: {
								foundAfterMovement: found,
								boardColumnIdOfTaskCardBeforeAction: found.boardColumnId,
								taskSessionSummaryPersistedInWorkspaceSessionsFile:
									resolveMainTaskConversationSessionSummaryForTaskId(
										state.board,
										state.sessions,
										input.taskId,
									),
							},
							save: false,
						};
						if (found.boardColumnId === input.targetBoardColumnId) {
							if (input.insertAtIndexWithinTargetBoardColumn === undefined) {
								return unchanged;
							}
							const reordered = reorderTaskWithinBoardColumn(
								state.board,
								input.taskId,
								input.insertAtIndexWithinTargetBoardColumn,
							);
							return reordered.reordered ? { ...unchanged, board: reordered.board, save: true } : unchanged;
						}
						const moved = moveTaskToColumn(state.board, input.taskId, input.targetBoardColumnId, undefined, {
							insertAtIndex: input.insertAtIndexWithinTargetBoardColumn,
						});
						if (!moved.moved || !moved.task) {
							throw new TRPCError({
								code: "INTERNAL_SERVER_ERROR",
								message: `Task "${input.taskId}" could not be moved to ${input.targetBoardColumnId}.`,
							});
						}
						return {
							board: moved.board,
							value: {
								...unchanged.value,
								foundAfterMovement: { taskCard: moved.task, boardColumnId: input.targetBoardColumnId },
							},
						};
					},
				);
				broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, movement.saved);
				return {
					boardColumnIdOfTaskCardBeforeAction: movement.value.boardColumnIdOfTaskCardBeforeAction,
					taskCardPlacementWasChangedByThisAction: movement.saved,
					taskCardSnapshotAfterAction: buildTaskCardSnapshot(
						workspaceScope,
						movement.value.foundAfterMovement,
						movement.value.taskSessionSummaryPersistedInWorkspaceSessionsFile,
						movement.state.sessions,
					),
				};
			}),

		moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree: async (
			workspaceScope,
			input,
			kanbanRequestOriginActorEvidence,
		) =>
			await runSeriallyForTaskCards(
				workspaceScope,
				[input.taskId],
				async (): Promise<RuntimeTaskCardActionMoveIntoDoneResponse> => {
					if (isRetiredAutoReviewCompletion(input.boardMutationInitiator))
						throw new TRPCError({ code: "PRECONDITION_FAILED", message: RETIRED_AUTO_REVIEW_DONE_MESSAGE });
					const before = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
						workspaceScope,
						input.taskId,
						input.expectedTaskIncarnationCreatedAtEpochMs,
					);
					if (
						before.boardColumnId === "trash" &&
						input.taskCommentToAppendWhenMovingIntoDone &&
						!before.taskCard.taskCommentEntries?.some(
							(entry) =>
								entry.taskCommentEntryId === input.taskCommentToAppendWhenMovingIntoDone?.taskCommentEntryId &&
								entry.commentText === input.taskCommentToAppendWhenMovingIntoDone.commentText,
						)
					)
						throw new TRPCError({ code: "CONFLICT", message: "任务或评论已被其他操作更新，未提交本次评论。" });
					if (before.boardColumnId === "trash" && !input.closure)
						return {
							boardColumnIdOfTaskCardBeforeAction: "trash",
							taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan: true,
							taskAgentSessionStopWasRequested: false,
							taskWorktreeDeletionResult: null,
							postDeployVerificationClosureOutcome: null,
							closureRecord: before.taskCard.taskClosureSummary ?? null,
							taskCardSnapshotAfterAction: buildTaskCardSnapshot(
								workspaceScope,
								before,
								before.taskSessionSummaryPersistedInWorkspaceSessionsFile,
								before.persistedWorkspaceSessions,
							),
						};
					if (
						before.boardColumnId === "trash" &&
						input.closure &&
						!(await readTaskClosureOperation(
							{
								workspaceId: workspaceScope.workspaceId,
								taskId: input.taskId,
								taskIncarnationCreatedAtEpochMs: before.taskCard.createdAt,
							},
							input.closure.closureRequestId,
						))
					)
						throw new TRPCError({ code: "CONFLICT", message: "历史结案请使用更正入口，未重复执行清理。" });
					// 在归档和移列前拦下未决交回，避免工作树清理失败时卡片已在 Done。
					const { baseRef, worktreeMode } = before.taskCard;
					try {
						const ref = await publicMainRef(workspaceScope.workspacePath);
						if (ref && worktreeMode !== "inplace") {
							const source = await getTaskWorkspacePathInfo({
								cwd: workspaceScope.workspacePath,
								taskId: input.taskId,
								baseRef,
								worktreeMode,
							});
							if (source.exists && source.path) await assertNoPendingPublication(source.path, ref);
						}
					} catch (error) {
						throw new TRPCError({
							code: "PRECONDITION_FAILED",
							message: error instanceof Error ? error.message : "无法核实远端交回状态，已暂停结案。",
							cause: error,
						});
					}
					const pdvAuthorized = await authorizePostDeployVerificationDoneEntryOrThrowPreconditionFailed(
						workspaceScope,
						input,
					);
					let operation: TaskClosureOperation;
					let preparedOperationForFailureRecovery: TaskClosureOperation | null = null;
					let movement: Awaited<ReturnType<typeof moveTaskCardIntoTrashColumnWithinBoardLock>>;
					try {
						operation = await prepareVerifiedClosureOperation(
							workspaceScope,
							input,
							kanbanRequestOriginActorEvidence,
						);
						preparedOperationForFailureRecovery = operation;
						if (operation.progress.phase === "completed")
							return {
								boardColumnIdOfTaskCardBeforeAction: operation.sourceBoardColumnId,
								taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan: true,
								taskAgentSessionStopWasRequested: false,
								taskWorktreeDeletionResult: null,
								closureRecord: operation.closureRecord,
								closureOperationProgress: operation.progress,
								taskCardSnapshotAfterAction: buildTaskCardSnapshot(
									workspaceScope,
									before,
									before.taskSessionSummaryPersistedInWorkspaceSessionsFile,
									before.persistedWorkspaceSessions,
								),
							};
						if (
							before.boardColumnId === "trash" &&
							before.taskCard.taskClosureSummary?.archiveManifest.archiveDirectory !==
								operation.archiveManifest?.archiveDirectory
						)
							throw new TRPCError({ code: "CONFLICT", message: "历史结案请使用更正入口，未重复执行清理。" });
						if (
							operation.sourceWorktreePath &&
							operation.archiveManifest?.availability === "verified_recoverable"
						) {
							try {
								await lstat(operation.sourceWorktreePath);
								await assertSourceGitWorkingStateMatchesSnapshot(
									operation.sourceWorktreePath,
									operation.archiveManifest.archiveDirectory,
								);
							} catch (error) {
								if (preparedOperationForFailureRecovery && before.boardColumnId !== "trash") {
									const failed = preparedOperationForFailureRecovery;
									failed.progress.phase =
										error instanceof TRPCError && error.code === "CONFLICT"
											? "cancelled"
											: "preservation_waiting_for_recovery";
									failed.progress.lastError = toErrorMessage(error);
									failed.progress.recoveryCondition =
										failed.progress.phase === "cancelled" ? null : "来源稳定后重新捕获并验证归档";
									if (failed.progress.phase !== "cancelled") {
										failed.archiveManifest = null;
										failed.closureRecord = null;
									}
									await writeClosureProgress(workspaceScope, failed);
								}
								if ((error as NodeJS.ErrnoException).code !== "ENOENT" || before.boardColumnId !== "trash")
									throw error;
							}
						}
						operation.closureRecord ??= makeClosureRecord(operation, before.taskCard.taskClosureSummary);
						operation.progress.phase = "closed_cleanup_pending";
						await writeTaskClosureOperation(operation);
						movement = await withTaskClosureLifecycleCancellationGuards([operation], () =>
							moveTaskCardIntoTrashColumnWithinBoardLock(
								workspaceScope,
								operation.request,
								kanbanRequestOriginActorEvidence,
								operation,
							),
						);
					} catch (error) {
						if (pdvAuthorized)
							await revokePostDeployVerificationDoneEntryAuthorization(workspaceScope, input.taskId);
						throw error;
					}
					broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, movement.saved);
					if (operation.closureRecord) await writeTaskClosureHistoryRecord(operation.closureRecord);
					const postDeployVerificationClosureOutcome =
						pdvAuthorized && deps.postDeployVerificationDoneEntryGate
							? await deps.postDeployVerificationDoneEntryGate
									.finalizePostDeployVerificationClosureAfterTaskCardMovedIntoDone({
										workspaceId: workspaceScope.workspaceId,
										taskId: input.taskId,
										nowIso: new Date().toISOString(),
									})
									.catch(() => null)
							: null;
					const cleanup = await deleteTaskWorktreeReportingFailure(
						workspaceScope,
						input.taskId,
						movement.value.foundAfterMovement.taskCard.worktreeMode,
						operation,
					);
					operation.progress = {
						...operation.progress,
						phase: cleanup?.taskWorktreeDeletionErrorMessage ? "closed_cleanup_pending" : "completed",
						lastError: cleanup?.taskWorktreeDeletionErrorMessage ?? null,
						recoveryCondition: cleanup?.taskWorktreeDeletionErrorMessage
							? "原工作树恢复可读且仍匹配已验证归档后，重试本操作清理"
							: null,
						nextRetryAtEpochMs: null,
					};
					await writeClosureProgress(workspaceScope, operation);
					if (movement.saved) {
						const movedCard = movement.value.foundAfterMovement.taskCard;
						if (movedCard.taskPeerInstanceOwnershipTransfer?.role === "claimed_from_peer_instance") {
							void Promise.resolve(
								deps.onClaimedTaskCardReachedTerminalState?.({
									workspaceId: workspaceScope.workspaceId,
									taskId: movedCard.id,
									taskIncarnationCreatedAtEpochMs: movedCard.createdAt,
									terminalKind: "done",
									closureOutcome: operation.closureRecord?.details.outcome ?? null,
									closureReason: operation.closureRecord?.details.reason ?? null,
									closedAtEpochMs: operation.closureRecord?.recordedAtEpochMs ?? Date.now(),
								}),
							).catch(() => undefined);
						}
					}
					return {
						boardColumnIdOfTaskCardBeforeAction: operation.sourceBoardColumnId,
						taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan: !movement.saved,
						taskAgentSessionStopWasRequested: canTaskCardInBoardColumnHostLiveTaskAgentSession(
							operation.sourceBoardColumnId,
						),
						taskWorktreeDeletionResult: cleanup,
						postDeployVerificationClosureOutcome,
						closureRecord: operation.closureRecord,
						closureOperationProgress: operation.progress,
						taskCardSnapshotAfterAction: await rereadTaskCardSnapshotAfterSessionSideEffects(
							workspaceScope,
							movement.value.foundAfterMovement,
							movement.value.taskSessionSummaryPersistedInWorkspaceSessionsFile,
						),
					};
				},
			),

		restoreTaskCardFromDoneIntoReviewResumingAgentSession: async (
			workspaceScope,
			input,
			kanbanRequestOriginActorEvidence,
		) =>
			await runSeriallyForTaskCards(
				workspaceScope,
				[input.taskId],
				async (): Promise<RuntimeTaskCardActionRestoreFromDoneResponse> => {
					const reopeningCard = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
						workspaceScope,
						input.taskId,
						input.expectedTaskIncarnationCreatedAtEpochMs,
					);
					assertTaskCardUnshelvedBeforeStageAction(reopeningCard.taskCard);
					const identity = {
						workspaceId: workspaceScope.workspaceId,
						taskId: input.taskId,
						taskIncarnationCreatedAtEpochMs: reopeningCard.taskCard.createdAt,
					};
					const existingOperations = await listTaskClosureOperations(identity);
					const pendingReopening = existingOperations.find((entry) =>
						isTaskReopeningOperationActive(entry.reopening),
					);
					const normalizeReopeningRequest = (request: typeof input, requestId: string | undefined) =>
						JSON.stringify(
							runtimeTaskCardActionRestoreFromDoneRequestSchema.parse({
								...request,
								reopeningRequestId: requestId,
								expectedTaskIncarnationCreatedAtEpochMs: identity.taskIncarnationCreatedAtEpochMs,
							}),
						);
					if (input.reopeningRequestId) {
						const bound = existingOperations.find(
							(entry) => entry.reopening?.reopeningRequestId === input.reopeningRequestId,
						);
						if (bound?.reopening?.phase === "cancelled")
							throw new TRPCError({ code: "CONFLICT", message: "原重开请求已取消，不能重放。" });
						if (
							bound?.reopening &&
							normalizeReopeningRequest(input, input.reopeningRequestId) !==
								normalizeReopeningRequest(bound.reopening.request, input.reopeningRequestId)
						)
							throw new TRPCError({ code: "CONFLICT", message: "同一重开请求已绑定其他参数。" });
						if (
							bound?.reopening?.phase === "completed" &&
							(reopeningCard.boardColumnId !== "review" ||
								reopeningCard.taskCard.taskClosureSummary?.closureRequestId !== input.reopeningRequestId)
						)
							throw new TRPCError({ code: "CONFLICT", message: "任务已再次变化，旧重开请求不能重放。" });
						if (
							pendingReopening?.reopening?.reopeningRequestId &&
							pendingReopening.reopening.reopeningRequestId !== input.reopeningRequestId
						)
							throw new TRPCError({ code: "CONFLICT", message: "任务已有其他待恢复的重开请求。" });
					}
					if (pendingReopening?.reopening) {
						if (
							normalizeReopeningRequest(input, pendingReopening.reopening.reopeningRequestId) !==
							normalizeReopeningRequest(
								pendingReopening.reopening.request,
								pendingReopening.reopening.reopeningRequestId,
							)
						)
							throw new TRPCError({ code: "CONFLICT", message: "同一重开请求已绑定其他参数。" });
					}
					const previousClosure = reopeningCard.taskCard.taskClosureSummary;
					if (
						!pendingReopening &&
						reopeningCard.boardColumnId === "review" &&
						previousClosure?.eventKind === "reopened"
					)
						return {
							taskCardRestoreFromDoneOutcome: "agent_session_resumed_and_task_card_kept_in_review",
							taskCardRestoreFromDoneFailureMessage: null,
							ensuredTaskWorktreeWarningMessage: null,
							resumedAgentSessionSummary: deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
								workspaceScope.workspaceId,
								resolveMainTaskConversationSessionId(reopeningCard.taskCard),
							),
							taskCardSnapshotAfterAction: buildTaskCardSnapshot(
								workspaceScope,
								reopeningCard,
								reopeningCard.taskSessionSummaryPersistedInWorkspaceSessionsFile,
								reopeningCard.persistedWorkspaceSessions,
							),
						};

					const archiveOperation = existingOperations.find(
						(entry) =>
							previousClosure &&
							entry.archiveManifest?.archiveDirectory === previousClosure.archiveManifest.archiveDirectory,
					);
					let reopeningOperation = pendingReopening;
					if (
						reopeningCard.boardColumnId !== "trash" &&
						!(
							pendingReopening &&
							reopeningCard.boardColumnId === "review" &&
							reopeningCard.taskCard.updatedAt === pendingReopening.reopening?.startedAtEpochMs
						)
					)
						throw new TRPCError({
							code: "PRECONDITION_FAILED",
							message: "只能重新打开已结案任务；已修改的恢复请求不能重放。",
						});
					if (!reopeningOperation) {
						const requestId = input.reopeningRequestId ?? randomUUID();
						if (existingOperations.some((entry) => entry.progress.closureRequestId === requestId))
							throw new TRPCError({ code: "CONFLICT", message: "重开请求 ID 已由其他生命周期操作占用。" });
						reopeningOperation = {
							schemaVersion: 1,
							taskIdentity: identity,
							workspacePath: workspaceScope.workspacePath,
							sourceWorktreePath: null,
							sourceBoardColumnId: "trash",
							sourceTaskUpdatedAtEpochMs: reopeningCard.taskCard.updatedAt,
							request: { taskId: input.taskId },
							intent: await resolveIntent(
								"restore_task_card_from_done_into_review",
								kanbanRequestOriginActorEvidence,
								input.boardMutationInitiator,
								[input.taskId],
							),
							progress: {
								closureRequestId: requestId,
								phase: "cancelled",
								attemptCount: 0,
								lastError: null,
								recoveryCondition: null,
								nextRetryAtEpochMs: null,
							},
							archiveManifest: previousClosure?.archiveManifest ?? null,
							archiveRepairManifest: archiveOperation?.archiveRepairManifest,
							closureRecord: previousClosure ?? null,
							lastAttemptRuntimeInstanceId: null,
							lastRecoveryProbeFingerprint: null,
						};
					}
					if (!pendingReopening)
						reopeningOperation.reopening = {
							reopeningRequestId: reopeningOperation.progress.closureRequestId,
							request: {
								...input,
								reopeningRequestId: reopeningOperation.progress.closureRequestId,
								expectedTaskIncarnationCreatedAtEpochMs: identity.taskIncarnationCreatedAtEpochMs,
							},
							intent: await resolveIntent(
								"restore_task_card_from_done_into_review",
								kanbanRequestOriginActorEvidence,
								input.boardMutationInitiator,
								[input.taskId],
							),
							phase: "restoring_archive",
							explicitStopMarkerObservationAtRequest:
								await lifecycleSessionOperations.observeExplicitStopMarkerVersion(workspaceScope),
							sessionResumeAuthorizationApplied: false,
							startedAtEpochMs: Date.now(),
							sourceTaskUpdatedAtEpochMs: reopeningCard.taskCard.updatedAt,
							lastError: null,
						};
					if (
						pendingReopening?.reopening?.phase === "waiting_for_recovery" &&
						reopeningCard.boardColumnId === "trash" &&
						reopeningOperation.reopening
					)
						reopeningOperation.reopening.startedAtEpochMs = Date.now();
					if (reopeningOperation.progress.phase !== "completed") reopeningOperation.progress.phase = "cancelled";
					await writeClosureProgress(workspaceScope, reopeningOperation);
					if (
						reopeningOperation.reopening?.explicitStopMarkerObservationAtRequest &&
						!reopeningOperation.reopening.sessionResumeAuthorizationApplied
					) {
						await assertTaskClosureLifecycleNotCancelled(reopeningOperation);
						const applied = await lifecycleSessionOperations.clearExplicitStopMarkersIfObservationUnchanged(
							workspaceScope,
							[input.taskId, resolveMainTaskConversationSessionId(reopeningCard.taskCard)],
							reopeningOperation.reopening.explicitStopMarkerObservationAtRequest,
						);
						if (!applied) {
							const error = new TaskClosureRecoveryPrerequisiteError(
								"explicit_execution_stop_still_effective",
								"Stop 记录在复开授权后变化，尚不能确认本请求仍可撤销停止。",
							);
							await recordTaskClosureAutomaticFailure(reopeningOperation, error);
							reopeningOperation.reopening.phase = (await isTaskClosureLifecycleCancellationRequested(
								reopeningOperation,
							))
								? "cancelled"
								: "waiting_for_recovery";
							if (reopeningOperation.reopening.phase === "cancelled")
								reopeningOperation.progress.unverifiedCandidateReclamation ??= {
									phase: "pending",
									automaticAttemptCount: 0,
									lastError: null,
								};
							reopeningOperation.reopening.lastError = error.message;
							await writeTaskClosureOperation(reopeningOperation);
							throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
						}
						reopeningOperation.reopening.sessionResumeAuthorizationApplied = true;
						await writeTaskClosureOperation(reopeningOperation);
					}
					await cancelPendingClosureOperations(workspaceScope, reopeningCard.taskCard, false);
					const makeReopenedRecord = (): TaskClosureRecord => ({
						closureRequestId: reopeningOperation.reopening?.reopeningRequestId ?? randomUUID(),
						taskIdentity: identity,
						details:
							previousClosure?.details ??
							taskClosureDetailsSchema.parse({ outcome: "closure_outcome_unspecified" }),
						eventKind: "reopened",
						isCurrentlyClosed: false,
						previousClosureRequestId: previousClosure?.closureRequestId ?? null,
						recordedAtEpochMs: Math.max(Date.now(), (previousClosure?.recordedAtEpochMs ?? 0) + 1),
						actor: { ...(reopeningOperation.reopening?.intent ?? reopeningOperation.intent).resolvedKanbanActor },
						archiveManifest: previousClosure?.archiveManifest ?? {
							archiveDirectory: "",
							headCommit: null,
							persistentHeadReference: null,
							verifiedAtEpochMs: null,
							availability: "historical_artifacts_unavailable",
							preservedFileCount: 0,
							selectedArtifactRelativePaths: [],
						},
					});
					const alreadyResumed = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
						workspaceScope.workspaceId,
						resolveMainTaskConversationSessionId(reopeningCard.taskCard),
					);
					if (
						pendingReopening?.reopening &&
						reopeningCard.boardColumnId === "review" &&
						alreadyResumed &&
						resolveSessionFacets(alreadyResumed).liveness === "live" &&
						(alreadyResumed.startedAt ?? 0) >= pendingReopening.reopening.startedAtEpochMs
					) {
						if (previousClosure?.eventKind !== "reopened") {
							const reopened = makeReopenedRecord();
							await persistClosureRecord(
								workspaceScope,
								reopened,
								kanbanRequestOriginActorEvidence,
								reopeningOperation.reopening?.intent,
							);
						}
						await completeTaskClosureAutomaticSideEffect(reopeningOperation);
						if (reopeningOperation.reopening) reopeningOperation.reopening.phase = "completed";
						await writeTaskClosureOperation(reopeningOperation);
						return {
							taskCardRestoreFromDoneOutcome: "agent_session_resumed_and_task_card_kept_in_review",
							taskCardRestoreFromDoneFailureMessage: null,
							ensuredTaskWorktreeWarningMessage: null,
							resumedAgentSessionSummary: alreadyResumed,
							taskCardSnapshotAfterAction: await rereadTaskCardSnapshotAfterSessionSideEffects(
								workspaceScope,
								reopeningCard,
								reopeningCard.taskSessionSummaryPersistedInWorkspaceSessionsFile,
							),
						};
					}
					// 撤销清理后才恢复归档，重启通过同一操作继续；归档记录和校验清单不删除。
					try {
						await assertTaskClosureLifecycleNotCancelled(reopeningOperation);
						if (reopeningOperation.archiveManifest?.availability === "verified_recoverable") {
							const target = await getTaskWorkspacePathInfo({
								cwd: workspaceScope.workspacePath,
								taskId: input.taskId,
								baseRef: reopeningCard.taskCard.baseRef,
								worktreeMode: reopeningCard.taskCard.worktreeMode,
							});
							await restoreVerifiedTaskClosureArchive(reopeningOperation, target.path);
							if (
								getTaskClosureAutomaticRecoveryState(reopeningOperation).pendingSideEffect === "restore_archive"
							)
								await completeTaskClosureAutomaticSideEffect(reopeningOperation);
							await writeTaskClosureOperation(reopeningOperation);
						}
					} catch (error) {
						await recordTaskClosureAutomaticFailure(reopeningOperation, error);
						if (reopeningOperation.reopening) {
							reopeningOperation.reopening.phase = (await isTaskClosureLifecycleCancellationRequested(
								reopeningOperation,
							))
								? "cancelled"
								: "waiting_for_recovery";
							reopeningOperation.reopening.lastError = toErrorMessage(error);
							if (reopeningOperation.reopening.phase === "cancelled")
								reopeningOperation.progress.unverifiedCandidateReclamation ??= {
									phase: "pending",
									automaticAttemptCount: 0,
									lastError: null,
								};
						}
						await writeTaskClosureOperation(reopeningOperation);
						throw new TRPCError({
							code: "PRECONDITION_FAILED",
							message: `归档恢复失败，保留原列与工作树：${toErrorMessage(error)}`,
						});
					}

					const restoration = await mutateWorkspaceState<{
						foundAfterMovement: TaskCardFoundWithBoardColumn;
						taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null;
					}>(
						workspaceScope.workspacePath,
						await resolveIntent(
							"restore_task_card_from_done_into_review",
							kanbanRequestOriginActorEvidence,
							input.boardMutationInitiator,
							[input.taskId],
						),
						(state) => {
							const found = findTaskCardWithBoardColumnOrThrowNotFound(
								state.board,
								input.taskId,
								workspaceScope.workspacePath,
								input.expectedTaskIncarnationCreatedAtEpochMs,
							);
							assertTaskCardUnshelvedBeforeStageAction(found.taskCard);
							if (
								found.boardColumnId === "review" &&
								pendingReopening &&
								found.taskCard.updatedAt === pendingReopening.reopening?.startedAtEpochMs
							)
								return {
									board: state.board,
									value: {
										foundAfterMovement: found,
										taskSessionSummaryPersistedInWorkspaceSessionsFile:
											resolveMainTaskConversationSessionSummaryForTaskId(
												state.board,
												state.sessions,
												input.taskId,
											),
									},
									save: false,
								};
							if (
								found.boardColumnId !== "trash" ||
								found.taskCard.updatedAt !== reopeningOperation?.reopening?.sourceTaskUpdatedAtEpochMs
							)
								throw new TRPCError({ code: "CONFLICT", message: "恢复期间任务已被修改，旧重开操作失效。" });
							const restored = moveTaskToColumn(
								state.board,
								input.taskId,
								"review",
								reopeningOperation?.reopening?.startedAtEpochMs,
								{
									insertAtIndex: input.insertAtIndexWithinReviewBoardColumn,
								},
							);
							if (!restored.moved || !restored.task) {
								throw new TRPCError({
									code: "INTERNAL_SERVER_ERROR",
									message: `Task "${input.taskId}" could not be moved from done to review.`,
								});
							}
							const taskSessionSummaryPersistedInWorkspaceSessionsFile =
								resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, input.taskId);
							return {
								board: restored.board,
								value: {
									foundAfterMovement: { taskCard: restored.task, boardColumnId: "review" as const },
									taskSessionSummaryPersistedInWorkspaceSessionsFile,
								},
							};
						},
					);
					broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, restoration.saved);
					const { foundAfterMovement, taskSessionSummaryPersistedInWorkspaceSessionsFile } = restoration.value;
					const respondWithRestoreFailureAfterMovingBackIntoDone = async (
						taskCardRestoreFromDoneOutcome: Exclude<
							RuntimeTaskCardRestoreFromDoneOutcome,
							"agent_session_resumed_and_task_card_kept_in_review"
						>,
						taskCardRestoreFromDoneFailureMessage: string,
						ensuredTaskWorktreeWarningMessage: string | null,
					): Promise<RuntimeTaskCardActionRestoreFromDoneResponse> => {
						const snapshot = await moveTaskCardBackIntoDoneAfterFailedRestore(
							workspaceScope,
							input.taskId,
							kanbanRequestOriginActorEvidence,
							input.boardMutationInitiator,
							foundAfterMovement,
							taskSessionSummaryPersistedInWorkspaceSessionsFile,
						);
						if (reopeningOperation.reopening) {
							await recordTaskClosureAutomaticFailure(
								reopeningOperation,
								new Error(taskCardRestoreFromDoneFailureMessage),
							);
							reopeningOperation.reopening.phase =
								reopeningOperation.reopening.phase === "cancelled" ||
								(await isTaskClosureLifecycleCancellationRequested(reopeningOperation))
									? "cancelled"
									: "waiting_for_recovery";
							if (reopeningOperation.reopening.phase === "cancelled")
								reopeningOperation.progress.unverifiedCandidateReclamation ??= {
									phase: "pending",
									automaticAttemptCount: 0,
									lastError: null,
								};
							reopeningOperation.reopening.lastError = taskCardRestoreFromDoneFailureMessage;
							reopeningOperation.reopening.sourceTaskUpdatedAtEpochMs = snapshot.taskCard.updatedAt;
						}
						await writeTaskClosureOperation(reopeningOperation);
						return {
							taskCardRestoreFromDoneOutcome,
							taskCardRestoreFromDoneFailureMessage,
							ensuredTaskWorktreeWarningMessage,
							resumedAgentSessionSummary: null,
							taskCardSnapshotAfterAction: snapshot,
						};
					};

					const ensured = await ensureTaskWorktreeReportingFailure(workspaceScope, foundAfterMovement.taskCard);
					if (!ensured.ok) {
						return await respondWithRestoreFailureAfterMovingBackIntoDone(
							"task_worktree_ensure_failed_so_task_card_was_moved_back_into_done",
							ensured.failureMessage,
							null,
						);
					}
					if (reopeningOperation.reopening) reopeningOperation.reopening.phase = "resuming_session";
					await writeTaskClosureOperation(reopeningOperation);
					const assertReopeningSessionLaunchAllowed = async () => {
						await assertTaskClosureLifecycleNotCancelled(reopeningOperation);
						const stopped = (await lifecycleSessionOperations.read(workspaceScope)).explicitlyStoppedSessionIds;
						if (
							[input.taskId, resolveMainTaskConversationSessionId(reopeningCard.taskCard)].some((id) =>
								stopped.includes(id),
							)
						)
							throw new TaskClosureRecoveryPrerequisiteError(
								"explicit_execution_stop_still_effective",
								"显式 Stop 仍禁止接续原重开请求。",
							);
					};
					try {
						await beginTaskClosureAutomaticSideEffect(reopeningOperation, "resume_session", true);
						await assertReopeningSessionLaunchAllowed();
					} catch (error) {
						await recordTaskClosureAutomaticFailure(reopeningOperation, error);
						return respondWithRestoreFailureAfterMovingBackIntoDone(
							"agent_session_resume_failed_so_task_card_was_moved_back_into_done",
							toErrorMessage(error),
							ensured.warningMessage,
						);
					}
					const resumed = await startTaskSessionReportingFailure(
						workspaceScope,
						foundAfterMovement.taskCard,
						{
							priorAgentConversationResumption: { resumptionCause: "reopen_task_from_done" },
							agentTerminalGeometryForTaskSessionSpawn: input.agentTerminalGeometryForTaskSessionSpawn,
						},
						"Could not resume task session.",
						assertReopeningSessionLaunchAllowed,
						undefined,
						{ kind: "reopen_from_done", closureOperationId: reopeningOperation.progress.closureRequestId },
					);
					if (!resumed.ok) {
						return await respondWithRestoreFailureAfterMovingBackIntoDone(
							"agent_session_resume_failed_so_task_card_was_moved_back_into_done",
							resumed.failureMessage,
							ensured.warningMessage,
						);
					}

					{
						try {
							await assertReopeningSessionLaunchAllowed();
						} catch (error) {
							const current = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
								workspaceScope.workspaceId,
								resolveMainTaskConversationSessionId(reopeningCard.taskCard),
							);
							if (
								current?.runtimeSessionIncarnationId &&
								current.runtimeSessionIncarnationId === resumed.startedSummary.runtimeSessionIncarnationId
							)
								await deps.runtimeApi.stopTaskSession(workspaceScope, { taskId: current.taskId });
							await recordTaskClosureAutomaticFailure(reopeningOperation, error);
							if (reopeningOperation.reopening) reopeningOperation.reopening.phase = "cancelled";
							await writeTaskClosureOperation(reopeningOperation);
							return respondWithRestoreFailureAfterMovingBackIntoDone(
								"agent_session_resume_failed_so_task_card_was_moved_back_into_done",
								toErrorMessage(error),
								ensured.warningMessage,
							);
						}
						const reopened = makeReopenedRecord();
						await persistClosureRecord(
							workspaceScope,
							reopened,
							kanbanRequestOriginActorEvidence,
							reopeningOperation.reopening?.intent,
						);
					}
					if (reopeningOperation.reopening) {
						await completeTaskClosureAutomaticSideEffect(reopeningOperation);
						reopeningOperation.reopening.phase = "completed";
						reopeningOperation.reopening.lastError = null;
					}
					await writeTaskClosureOperation(reopeningOperation);
					return {
						taskCardRestoreFromDoneOutcome: "agent_session_resumed_and_task_card_kept_in_review",
						taskCardRestoreFromDoneFailureMessage: null,
						ensuredTaskWorktreeWarningMessage: ensured.warningMessage,
						resumedAgentSessionSummary: resumed.startedSummary,
						taskCardSnapshotAfterAction: await rereadTaskCardSnapshotAfterSessionSideEffects(
							workspaceScope,
							foundAfterMovement,
							taskSessionSummaryPersistedInWorkspaceSessionsFile,
						),
					};
				},
			),

		permanentlyDeleteTaskCardsWithFullResourceCleanup: async (
			workspaceScope,
			input,
			kanbanRequestOriginActorEvidence,
		) => {
			const selection = input.permanentlyDeletedTaskCardSelection;
			// 串行键 = 会被删的卡。按 id 选中时就是那些 id；整列时锁外预读那一列，选择语义是「发起删除那一刻该列里的卡」：
			// 锁内只删「执行时仍在该列、且在预读集合里」的卡。预读之后才进列的卡没有取得串行权——它自己的生命周期命令
			// （例如 start）可能正挂在锁外 ensure worktree / 起会话；连它一起删，那条命令放行后照样会为已删除的任务建出
			// worktree、起出看板上管不到的 agent 进程。所以这次不删它：它仍在看板上可见，用户可以再清一次。
			const subjectTaskIdsOfTaskCardAction =
				selection.permanentlyDeletedTaskCardSelectionKind === "task_cards_selected_by_task_id"
					? [...new Set(selection.selectedTaskIds)]
					: ((await loadWorkspaceBoardById(workspaceScope.workspaceId)).columns
							.find((column) => column.id === selection.selectedBoardColumnId)
							?.cards.filter(
								(taskCard) =>
									!isTaskCardShelved(taskCard) &&
									isTaskCardDeletableUnderPeerInstanceOwnershipTransfer(taskCard),
							)
							.map((taskCard) => taskCard.id) ?? []);
			const subjectTaskIdSetHoldingPerTaskCommandSerialization = new Set(subjectTaskIdsOfTaskCardAction);
			return await runSeriallyForTaskCards(
				workspaceScope,
				subjectTaskIdsOfTaskCardAction,
				async (): Promise<RuntimeTaskCardActionPermanentlyDeleteResponse> => {
					const preservationByTaskId = new Map<string, TaskClosureOperation>();
					for (const taskId of subjectTaskIdsOfTaskCardAction) {
						const found = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
							workspaceScope,
							taskId,
							input.expectedTaskIncarnationCreatedAtEpochMsByTaskId?.[taskId],
						);
						assertTaskCardDeletableUnderPeerInstanceOwnershipTransfer(found.taskCard);
					}
					for (const taskId of subjectTaskIdsOfTaskCardAction) {
						const found = await readTaskCardWithPersistedSessionSummaryOutsideBoardLock(
							workspaceScope,
							taskId,
							input.expectedTaskIncarnationCreatedAtEpochMsByTaskId?.[taskId],
						);
						const existing = (
							await listTaskClosureOperations({
								workspaceId: workspaceScope.workspaceId,
								taskId,
								taskIncarnationCreatedAtEpochMs: found.taskCard.createdAt,
							})
						).find(
							(operation) =>
								operation.preservationPurpose === "permanently_delete_task" &&
								isTaskClosureOperationProgressActive(operation.progress),
						);
						if (!existing) await cancelPendingClosureOperations(workspaceScope, found.taskCard);
						const operation = await prepareVerifiedClosureOperation(
							workspaceScope,
							existing?.request ?? { taskId, expectedTaskIncarnationCreatedAtEpochMs: found.taskCard.createdAt },
							kanbanRequestOriginActorEvidence,
							"permanently_delete_task",
						);
						preservationByTaskId.set(taskId, operation);
					}
					for (const preserved of preservationByTaskId.values()) {
						preserved.progress.phase = "closed_cleanup_pending";
						await writeTaskClosureOperation(preserved);
					}
					const deletion = await withTaskClosureLifecycleCancellationGuards(
						[...preservationByTaskId.values()],
						async () =>
							mutateWorkspaceState<
								Array<
									TaskCardFoundWithBoardColumn & {
										taskSessionSummaryPersistedInWorkspaceSessionsFile: RuntimeTaskSessionSummary | null;
									}
								>
							>(
								workspaceScope.workspacePath,
								await resolveIntent(
									"permanently_delete_task_cards",
									kanbanRequestOriginActorEvidence,
									input.boardMutationInitiator,
									subjectTaskIdsOfTaskCardAction,
								),
								(state) => {
									const selectedTaskCards: TaskCardFoundWithBoardColumn[] =
										selection.permanentlyDeletedTaskCardSelectionKind === "task_cards_selected_by_task_id"
											? [...new Set(selection.selectedTaskIds)].map((taskId) =>
													findTaskCardWithBoardColumnOrThrowNotFound(
														state.board,
														taskId,
														workspaceScope.workspacePath,
														input.expectedTaskIncarnationCreatedAtEpochMsByTaskId?.[taskId],
													),
												)
											: (
													state.board.columns.find(
														(column) => column.id === selection.selectedBoardColumnId,
													)?.cards ?? []
												)
													.filter(
														(taskCard) =>
															subjectTaskIdSetHoldingPerTaskCommandSerialization.has(taskCard.id) &&
															!isTaskCardShelved(taskCard),
													)
													.map((taskCard) => ({
														taskCard,
														boardColumnId: selection.selectedBoardColumnId,
													}));
									for (const selected of selectedTaskCards) {
										const preserved = preservationByTaskId.get(selected.taskCard.id);
										if (
											!preserved ||
											preserved.taskIdentity.taskIncarnationCreatedAtEpochMs !==
												selected.taskCard.createdAt ||
											preserved.sourceTaskUpdatedAtEpochMs !== selected.taskCard.updatedAt
										)
											throw new TRPCError({
												code: "CONFLICT",
												message: "归档期间任务已改变，未执行永久删除。",
											});
									}
									const deleted = deleteTasksFromBoard(
										state.board,
										selectedTaskCards.map(({ taskCard }) => taskCard.id),
									);
									if (!deleted.deleted) {
										return { board: state.board, value: [], save: false };
									}
									const deletedTaskIds = new Set(deleted.deletedTaskIds);
									return {
										board: deleted.board,
										value: selectedTaskCards
											.filter(({ taskCard }) => deletedTaskIds.has(taskCard.id))
											.map((found) => ({
												...found,
												taskSessionSummaryPersistedInWorkspaceSessionsFile:
													resolveMainTaskConversationSessionSummaryForTaskId(
														state.board,
														state.sessions,
														found.taskCard.id,
													),
											})),
									};
								},
							),
					);
					broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, deletion.saved);
					const permanentlyDeletedTaskCards = deletion.value;
					const deletedTaskIds = permanentlyDeletedTaskCards.map(({ taskCard }) => taskCard.id);
					if (deletedTaskIds.length === 0) {
						return { permanentlyDeletedTaskCards: [] };
					}

					// 任务本体没了之后，它的编辑草稿与落败副本再也没有可以认领的地方——界面上连打开它的入口都不存在了。
					await discardTaskEditDraftsForDeletedTasks(workspaceScope.workspaceId, deletedTaskIds);
					await discardAntigravityForkPromptsForDeletedTasks(workspaceScope.workspaceId, deletedTaskIds);
					// 排队 prompt 同理，而且更要紧：它们是待执行的机器动作，不是资产。留着只会在同 id 的任务被恢复时突然发射。
					// 丢完立刻通知 runtime 里的出队引擎重读并重发投影，不等下一次兜底 sweep。失败只记不抛：条目 24h 后自然过期。
					try {
						const queuedTaskPromptDeliverySnapshotAfterDiscard = await discardQueuedTaskPromptDeliveriesForTasks({
							workspaceId: workspaceScope.workspaceId,
							taskIds: deletedTaskIds,
						});
						deps.onQueuedTaskPromptDeliveriesDiscardedForPermanentlyDeletedTaskCards?.(
							workspaceScope.workspaceId,
							queuedTaskPromptDeliverySnapshotAfterDiscard,
						);
					} catch {
						// 见上。
					}

					const taskWorktreeDeletionResults = await Promise.all(
						permanentlyDeletedTaskCards.map(
							async ({ taskCard }) =>
								await deleteTaskWorktreeReportingFailure(
									workspaceScope,
									taskCard.id,
									taskCard.worktreeMode,
									preservationByTaskId.get(taskCard.id),
								),
						),
					);

					for (let index = 0; index < permanentlyDeletedTaskCards.length; index += 1) {
						const taskId = permanentlyDeletedTaskCards[index]?.taskCard.id;
						const operation = taskId ? preservationByTaskId.get(taskId) : null;
						if (operation) {
							operation.progress.phase = taskWorktreeDeletionResults[index]?.taskWorktreeDeletionErrorMessage
								? "closed_cleanup_pending"
								: "completed";
							operation.progress.lastError =
								taskWorktreeDeletionResults[index]?.taskWorktreeDeletionErrorMessage ?? null;
							await writeTaskClosureOperation(operation);
						}
					}

					// 批删全部 turn checkpoint ref（姊妹蓝图 §1.4：存续期全量保留，永久删除时按前缀批删）。
					// 顺序铁律：必须排在会话停止与 worktree 清理**之后**。hooks-api 的 to_review checkpoint 捕获是
					// runtime 侧不 await 的后台任务（hooks-api.ts F1），若先批删，枚举完成后在途捕获仍可能
					// update-ref，给已删除任务留下再无清理方的孤儿 ref。会话停止切断新 hook 来源（任务已从看板
					// 移除，transition 失败也不会再派生新捕获），批删放到最后给在途捕获最大收敛窗口。
					// 残余窗口：这里无法 await runtime 侧已派生的在途捕获，理论上仍可能有批删后才落定的孤儿 ref——
					// 与草稿清理同一套失败语义：这是删除已成之后的收尾，失败只吞不抛，残留几个无人认领的 ref，
					// 不该让已经删成的任务被报成失败。
					const checkpointOwnerSessionIds = new Set(
						permanentlyDeletedTaskCards.flatMap(({ taskCard }) => [
							taskCard.id,
							resolveMainTaskConversationSessionId(taskCard),
						]),
					);
					for (const taskId of checkpointOwnerSessionIds) {
						try {
							await deleteAllTaskTurnCheckpointRefs({ cwd: workspaceScope.workspacePath, taskId });
						} catch {
							// 收尾清理，best-effort。
						}
					}
					// 受管暂存区在移入 Done 时保留供只读查阅与胶囊导出，仅在永久删卡后做 best-effort 清理。
					for (const taskId of deletedTaskIds) {
						try {
							await removeTaskScratchDirectory({ workspaceId: workspaceScope.workspaceId, taskId });
						} catch {
							// 收尾清理，best-effort。
						}
						try {
							await removeTaskFileExchangeDirectories({ workspaceId: workspaceScope.workspaceId, taskId });
						} catch {
							// 收尾清理，best-effort。
						}
					}
					// 若被永久删除的是跨实例认领而来的卡，异步通知来源实例 A 同步墓碑终态（D3）。
					for (const deleted of permanentlyDeletedTaskCards) {
						if (deleted.taskCard.taskPeerInstanceOwnershipTransfer?.role === "claimed_from_peer_instance") {
							void Promise.resolve(
								deps.onClaimedTaskCardReachedTerminalState?.({
									workspaceId: workspaceScope.workspaceId,
									taskId: deleted.taskCard.id,
									taskIncarnationCreatedAtEpochMs: deleted.taskCard.createdAt,
									terminalKind: "permanently_deleted",
								}),
							).catch(() => undefined);
						}
					}

					return {
						permanentlyDeletedTaskCards: permanentlyDeletedTaskCards.map((deleted, index) => ({
							deletedTaskCard: deleted.taskCard,
							boardColumnIdOfDeletedTaskCardBeforeDeletion: deleted.boardColumnId,
							taskSessionSummaryPersistedInWorkspaceSessionsFileBeforeDeletion:
								deleted.taskSessionSummaryPersistedInWorkspaceSessionsFile,
							taskWorktreeDeletionResult: taskWorktreeDeletionResults[index] ?? {
								taskWorktreeWasRemoved: false,
								taskWorktreeDeletionErrorMessage: null,
							},
						})),
					};
				},
			);
		},

		renameCurrentTask: async (workspaceScope, input, evidence) => {
			const intent = await resolveIntent("update_task_card_field_values", evidence, undefined, []);
			const actor = intent.resolvedKanbanActor;
			if (
				actor.kanbanActorKind !== "kanban_board_card_work_unit" ||
				actor.actingKanbanBoardCardWorkUnit.workspaceId !== workspaceScope.workspaceId
			) {
				throw new TRPCError({ code: "FORBIDDEN", message: "当前调用环境没有可解析的 Kanban Task 身份。" });
			}
			const identity = actor.actingKanbanBoardCardWorkUnit;
			const renamed = await mutateWorkspaceState<RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries>(
				workspaceScope.workspacePath,
				intent,
				(state) => {
					const found = findTaskCardWithBoardColumnOrThrowNotFound(
						state.board,
						identity.taskId,
						workspaceScope.workspacePath,
					);
					if (found.taskCard.createdAt !== identity.taskIncarnationCreatedAtEpochMs) {
						throw new TRPCError({ code: "FORBIDDEN", message: "当前 Task 身份已失效。" });
					}
					assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(found.taskCard);
					const snapshot = () =>
						buildTaskCardSnapshot(
							workspaceScope,
							found,
							resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, identity.taskId),
							state.sessions,
						);
					const nextTitle = input.title ?? found.taskCard.title;
					const nextSubtitle =
						input.taskSubtitle === undefined ? found.taskCard.taskSubtitle : input.taskSubtitle || undefined;
					if (found.taskCard.title === nextTitle && nextSubtitle === found.taskCard.taskSubtitle)
						return { board: state.board, value: snapshot(), save: false };
					const timestamp = Date.now();
					const updated = updateTask(
						state.board,
						identity.taskId,
						buildRuntimeUpdateTaskInputFromThreeStateTaskCardFieldValuePatch(found.taskCard, {
							title: input.title,
							taskSubtitle: input.taskSubtitle,
							taskCommentEntries: [
								...(found.taskCard.taskCommentEntries ?? []),
								{
									taskCommentEntryId: randomUUID(),
									commentText: [
										found.taskCard.title === nextTitle
											? ""
											: `Agent 自行改名：${found.taskCard.title} → ${nextTitle}`,
										nextSubtitle !== found.taskCard.taskSubtitle
											? `副标题：${found.taskCard.taskSubtitle ?? "（空）"} → ${nextSubtitle ?? "（空）"}`
											: "",
										`原因：${input.reason}`,
										`时间：${new Date(timestamp).toISOString()}`,
									]
										.filter(Boolean)
										.join("\n"),
									createdAt: timestamp,
									updatedAt: timestamp,
								},
							],
						}),
					);
					return {
						board: updated.board,
						value: buildTaskCardSnapshot(
							workspaceScope,
							{ ...found, taskCard: updated.task ?? found.taskCard },
							resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, identity.taskId),
							state.sessions,
						),
					};
				},
			);
			broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, renamed.saved);
			return { taskCardSnapshotAfterAction: renamed.value };
		},

		// 只让编辑器切换 Agent 与启动共用按卡串行器，普通字段编辑和 CLI 仍只取 board 锁。
		updateTaskCardFieldValues: async (workspaceScope, input, kanbanRequestOriginActorEvidence) => {
			const changingStartupAgent =
				input.taskCardFieldUpdate.taskCardFieldUpdateInputKind === "three_state_task_card_field_value_patch" &&
				input.taskCardFieldUpdate.taskCardFieldValuePatch.agentId !== undefined;
			const applyUpdate = async () => {
				const defaultAgentId =
					input.taskCardFieldUpdate.taskCardFieldUpdateInputKind === "three_state_task_card_field_value_patch" &&
					input.taskCardFieldUpdate.taskCardFieldValuePatch.agentId === null
						? (await deps.loadScopedRuntimeConfig?.(workspaceScope))?.selectedAgentId
						: undefined;
				const update = await mutateWorkspaceState<RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries>(
					workspaceScope.workspacePath,
					await resolveIntent(
						"update_task_card_field_values",
						kanbanRequestOriginActorEvidence,
						input.boardMutationInitiator,
						[input.taskId],
					),
					(state) => {
						const found = findTaskCardWithBoardColumnOrThrowNotFound(
							state.board,
							input.taskId,
							workspaceScope.workspacePath,
							input.expectedTaskIncarnationCreatedAtEpochMs,
						);
						if (
							input.expectedTaskIncarnationCreatedAtEpochMs !== undefined &&
							found.taskCard.createdAt !== input.expectedTaskIncarnationCreatedAtEpochMs
						)
							throw new TRPCError({ code: "CONFLICT", message: "任务身份已变化，未写入编辑内容。" });
						assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(found.taskCard);
						if (
							input.taskCardFieldUpdate.taskCardFieldUpdateInputKind ===
							"three_state_task_card_field_value_patch"
						) {
							const patch = input.taskCardFieldUpdate.taskCardFieldValuePatch;
							for (const key of [
								"taskAgentSessionInitialization",
								"terminalAgentModelOverrideSettings",
								"codexReasoningEffortOverride",
							] as const) {
								const expected = input.expectedStartupFields?.[key];
								if (
									patch[key] === null &&
									expected !== undefined &&
									!isDeepStrictEqual(found.taskCard[key] ?? null, expected)
								)
									throw new TRPCError({
										code: "CONFLICT",
										message: "要清除的模型、推理档或会话绑定已变化，请重新打开卡片核对。",
									});
							}
							if (changingStartupAgent) {
								const mainSessionId = resolveMainTaskConversationSessionId(found.taskCard);
								const summary = deps.findTaskSessionSummaryLiveInRuntimeProcessMemory(
									workspaceScope.workspaceId,
									mainSessionId,
								);
								if (
									input.expectedTaskIncarnationCreatedAtEpochMs === undefined ||
									found.boardColumnId !== "backlog" ||
									!isTaskCardMainSessionNeverSuccessfullyLaunched(
										found.taskCard,
										state.sessions[mainSessionId],
									) ||
									!isTaskCardMainSessionNeverSuccessfullyLaunched(found.taskCard, summary)
								) {
									throw new TRPCError({
										code: "PRECONDITION_FAILED",
										message: "只能为确认身份且从未成功启动的 Backlog 任务切换启动 Agent。请刷新后重试。",
									});
								}
							}
							const binding = input.taskCardFieldUpdate.taskCardFieldValuePatch.externalWorkflowRunBinding;
							if (binding)
								runPureTaskBoardMutationRejectingInvalidInputAsBadRequest(() =>
									validateExternalWorkflowRunBindingUpdate(
										found.taskCard,
										binding,
										workspaceScope.workspaceId,
										input.expectedTaskIncarnationCreatedAtEpochMs,
									),
								);
						}
						const change = input.taskCardFieldUpdate;
						const fields =
							change.taskCardFieldUpdateInputKind === "three_state_task_card_field_value_patch"
								? change.taskCardFieldValuePatch
								: change.kanbanCliTaskCardFieldUpdateRawInput;
						// 旧客户端可能只发退役字段。解析后为空时不写盘，避免干扰人工结案的版本校验。
						const expected = input.expectedTaskTitleAndPromptForAiNameBackfill;
						if (
							Object.keys(fields).length === 0 ||
							(expected &&
								(found.taskCard.title !== expected.title || found.taskCard.prompt !== expected.prompt))
						) {
							return {
								board: state.board,
								value: buildTaskCardSnapshot(
									workspaceScope,
									found,
									resolveMainTaskConversationSessionSummaryForTaskId(
										state.board,
										state.sessions,
										input.taskId,
									),
									state.sessions,
								),
								save: false,
							};
						}
						// 与卡片**最新**现值合并：updateTask 里非三态的字段漏传会被复位，所以必须在同一把锁内回填。
						const updated = runPureTaskBoardMutationRejectingInvalidInputAsBadRequest(() =>
							updateTask(
								state.board,
								input.taskId,
								resolveRuntimeUpdateTaskInputFromTaskCardFieldUpdateAgainstLatestTaskCard(
									found.taskCard,
									input.taskCardFieldUpdate,
								),
							),
						);
						if (!updated.updated || !updated.task) {
							throw new TRPCError({
								code: "BAD_REQUEST",
								message: `Task "${input.taskId}" could not be updated.`,
							});
						}
						if (
							changingStartupAgent &&
							incompatibleTaskStartupSettings(updated.task.agentId ?? defaultAgentId, updated.task).hasConflict
						)
							throw new TRPCError({
								code: "CONFLICT",
								message: "启动 Agent 和最新模型、推理档或会话绑定不兼容，请重新打开卡片核对。",
							});
						if (
							input.taskCardFieldUpdate.taskCardFieldUpdateInputKind ===
								"three_state_task_card_field_value_patch" &&
							found.boardColumnId === "backlog" &&
							!updated.task.prompt.trim() &&
							!updated.task.taskAgentSessionInitialization &&
							!updated.task.parentSessionId &&
							(input.taskCardFieldUpdate.taskCardFieldValuePatch.prompt !== undefined ||
								input.taskCardFieldUpdate.taskCardFieldValuePatch.taskAgentSessionInitialization === null)
						)
							throw new TRPCError({ code: "BAD_REQUEST", message: "解除会话绑定后请填写任务正文。" });
						return {
							board: updated.board,
							value: buildTaskCardSnapshot(
								workspaceScope,
								{ taskCard: updated.task, boardColumnId: found.boardColumnId },
								resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, input.taskId),
								state.sessions,
							),
						};
					},
				);
				broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, update.saved);
				return { taskCardSnapshotAfterAction: update.value };
			};
			if (changingStartupAgent) return await runSeriallyForTaskCards(workspaceScope, [input.taskId], applyUpdate);
			await recoverPendingBacklogTaskProjectTransfers(workspaceScope.workspaceId);
			return await applyUpdate();
		},

		applyTaskStickerEntryMutation: async (workspaceScope, input, evidence) =>
			await runSeriallyForTaskCards(workspaceScope, [input.taskId], async () => {
				const mutation = await mutateWorkspaceState(
					workspaceScope.workspacePath,
					await resolveIntent("apply_task_sticker_entry_mutation", evidence, input.boardMutationInitiator, [
						input.taskId,
					]),
					(state) => {
						const found = findTaskCardWithBoardColumnOrThrowNotFound(
							state.board,
							input.taskId,
							workspaceScope.workspacePath,
							input.expectedTaskIncarnationCreatedAtEpochMs,
						);
						assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(found.taskCard);
						const taskCard = applyTaskStickerEntryMutationToTaskCard(found.taskCard, input.mutation, Date.now());
						const updated = taskCard !== found.taskCard;
						return {
							board: updated
								? {
										...state.board,
										columns: state.board.columns.map((column) => ({
											...column,
											cards: column.cards.map((card) => (card === found.taskCard ? taskCard : card)),
										})),
									}
								: state.board,
							save: updated,
							value: buildTaskCardSnapshot(
								workspaceScope,
								{ ...found, taskCard },
								resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, input.taskId),
								state.sessions,
							),
						};
					},
				);
				broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, mutation.saved);
				return { boardWasSaved: mutation.saved, taskCardSnapshotAfterAction: mutation.value };
			}),

		setTaskCardShelvingStateWithoutSessionSideEffects: async (
			workspaceScope,
			input,
			kanbanRequestOriginActorEvidence,
		) =>
			await runSeriallyForTaskCards(workspaceScope, [input.taskId], async () => {
				const shelving = await mutateWorkspaceState(
					workspaceScope.workspacePath,
					await resolveIntent(
						"set_task_card_shelving_state",
						kanbanRequestOriginActorEvidence,
						input.boardMutationInitiator,
						[input.taskId],
					),
					(state) => {
						const found = findTaskCardWithBoardColumnOrThrowNotFound(
							state.board,
							input.taskId,
							workspaceScope.workspacePath,
							input.expectedTaskIncarnationCreatedAtEpochMs,
						);
						assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(found.taskCard);
						const mutation = setTaskCardShelvingState(state.board, input.taskId, input.isShelved);
						const updatedFound = findTaskCardWithBoardColumn(mutation.board, input.taskId) ?? found;
						return {
							board: mutation.board,
							save: mutation.updated,
							value: buildTaskCardSnapshot(
								workspaceScope,
								updatedFound,
								resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, input.taskId),
								state.sessions,
							),
						};
					},
				);
				broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, shelving.saved);
				return { boardWasSaved: shelving.saved, taskCardSnapshotAfterAction: shelving.value };
			}),

		// 同 updateTaskCardFieldValues，不进按卡串行器。与浏览器 setBoard 用同一组纯函数（src/core/task-pinboard-pinning.ts）。
		setTaskPinboardPinStateOfTaskCard: async (workspaceScope, input, kanbanRequestOriginActorEvidence) => {
			const pinning = await mutateWorkspaceState<RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries>(
				workspaceScope.workspacePath,
				await resolveIntent(
					input.taskPinboardPinAction === "unpin_task_card"
						? "unpin_task_card_from_task_pinboard"
						: "pin_task_card_to_task_pinboard_or_update_pin_reason",
					kanbanRequestOriginActorEvidence,
					input.boardMutationInitiator,
					[input.taskId],
				),
				(state) => {
					const found = findTaskCardWithBoardColumnOrThrowNotFound(
						state.board,
						input.taskId,
						workspaceScope.workspacePath,
						input.expectedTaskIncarnationCreatedAtEpochMs,
					);
					const taskSessionSummaryPersistedInWorkspaceSessionsFile =
						resolveMainTaskConversationSessionSummaryForTaskId(state.board, state.sessions, input.taskId);
					const mutation =
						input.taskPinboardPinAction === "unpin_task_card"
							? unpinTaskFromTaskPinboard(state.board, input.taskId)
							: pinTaskToTaskPinboard(state.board, input.taskId, {
									pinReason: input.taskPinboardPinReason,
									revisitWithinMs: input.taskPinboardPinRevisitWithinMs,
								});
					const foundAfterPinning = mutation.updated
						? findTaskCardWithBoardColumn(mutation.board, input.taskId)
						: null;
					if (!foundAfterPinning) {
						return {
							board: state.board,
							value: buildTaskCardSnapshot(
								workspaceScope,
								found,
								taskSessionSummaryPersistedInWorkspaceSessionsFile,
								state.sessions,
							),
							save: false,
						};
					}
					return {
						board: mutation.board,
						value: buildTaskCardSnapshot(
							workspaceScope,
							foundAfterPinning,
							taskSessionSummaryPersistedInWorkspaceSessionsFile,
							state.sessions,
						),
					};
				},
			);
			broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, pinning.saved);
			return { boardWasSaved: pinning.saved, taskCardSnapshotAfterAction: pinning.value };
		},
		setTaskInitiativeMembershipOfTaskCard: async (workspaceScope, input, kanbanRequestOriginActorEvidence) =>
			await runSeriallyForTaskCards(workspaceScope, [input.taskId], async () => {
				const membership =
					await mutateWorkspaceState<RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries>(
						workspaceScope.workspacePath,
						await resolveIntent(
							"set_task_initiative_membership",
							kanbanRequestOriginActorEvidence,
							input.boardMutationInitiator,
							[input.taskId],
						),
						async (state) => {
							const found = findTaskCardWithBoardColumnOrThrowNotFound(
								state.board,
								input.taskId,
								workspaceScope.workspacePath,
								input.expectedTaskIncarnationCreatedAtEpochMs,
							);
							assertTaskCardNotFencedByPeerInstanceOwnershipTransfer(found.taskCard);
							const mutation = setTaskInitiativeMembership(state.board, input.taskId, input.initiativeId);
							if (!mutation.updated) {
								return {
									board: state.board,
									save: false,
									value: buildTaskCardSnapshot(
										workspaceScope,
										found,
										resolveMainTaskConversationSessionSummaryForTaskId(
											state.board,
											state.sessions,
											input.taskId,
										),
										state.sessions,
									),
								};
							}
							if (input.initiativeId !== null) {
								const initiative = deps.findInitiativeById
									? await deps.findInitiativeById(input.initiativeId)
									: null;
								if (!initiative) throw new TRPCError({ code: "NOT_FOUND", message: "Initiative 不存在" });
								if (initiative.archivedAt !== null)
									throw new TRPCError({
										code: "PRECONDITION_FAILED",
										message: "请先恢复 Initiative，再分配任务",
									});
							}
							const updatedFound = findTaskCardWithBoardColumn(mutation.board, input.taskId) ?? found;
							return {
								board: mutation.board,
								save: mutation.updated,
								value: buildTaskCardSnapshot(
									workspaceScope,
									updatedFound,
									resolveMainTaskConversationSessionSummaryForTaskId(
										state.board,
										state.sessions,
										input.taskId,
									),
									state.sessions,
								),
							};
						},
					);
				broadcastWorkspaceStateUpdatedWhenBoardWasSaved(workspaceScope, membership.saved);
				return { boardWasSaved: membership.saved, taskCardSnapshotAfterAction: membership.value };
			}),
	};
}
