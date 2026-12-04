import { observeCodexTaskCreationSource } from "../agent-session-history/observe-codex-task-creation-source-request";
import type {
	RuntimeKanbanCliTaskBoardMutationKind,
	RuntimeKanbanCliTaskBoardMutationRequest,
	RuntimeKanbanCliTaskBoardMutationResponse,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { createHomeAgentSessionId } from "../core/home-agent-session";
import { addTaskToColumn } from "../core/task-board-mutations";
import { doesConversationSessionBelongToTask } from "../core/task-main-conversation-session-binding";
import { reportSuppressedFailure } from "../diagnostics/suppressed-failure-reporter";
import type {
	KanbanActorResolutionLookups,
	KanbanRequestOriginActorEvidence,
} from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-lookups-backed-by-workspace-state-files";
import {
	allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable,
	type TaskMutationIntentWithResolvedActor,
} from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { mutateWorkspaceState } from "../state/workspace-state";
import { requestAutomaticTaskNameBackfill } from "../task-name-suggestion/automatic-task-name-backfill";
import type { RuntimeTrpcWorkspaceScope } from "./app-router";
import { runPureTaskBoardMutationRejectingInvalidInputAsBadRequest } from "./task-card-action-api";

// `workspace.applyKanbanCliTaskBoardMutation` 的 runtime 侧实现（dd2db 1a.2b），现在只剩 `kanban task create` 一种：
// 先按请求头上的 CLI 行动者声明解析行动者，再在 board 锁内对**最新** board 建卡，写成后像其他 runtime 写入一样广播。
// update / start / done / delete 已收编进 `taskCardAction.*`（src/trpc/task-card-action-api.ts），连同它们的
// 会话 / worktree / 草稿 / checkpoint ref 收尾一起由 runtime 执行。

export interface KanbanCliTaskBoardMutationApiDependencies {
	broadcastRuntimeWorkspaceStateUpdated: (workspaceId: string, workspacePath: string) => Promise<void> | void;
	broadcastRuntimeProjectsUpdated: (preferredCurrentProjectId: string | null) => Promise<void> | void;
	// 测试注入用；缺省为读 workspace 索引与 board.json 的生产实现。
	kanbanActorResolutionLookups?: KanbanActorResolutionLookups;
	findSession?: (workspaceId: string, sessionId: string) => RuntimeTaskSessionSummary | null;
}

async function captureCodexSource(
	intent: TaskMutationIntentWithResolvedActor,
	evidence: KanbanRequestOriginActorEvidence,
	targetWorkspaceId: string,
	findSession: NonNullable<KanbanCliTaskBoardMutationApiDependencies["findSession"]>,
) {
	const actor = intent.resolvedKanbanActor;
	const sessionId = intent.actorKanbanTaskConversationSessionId;
	const claimedIdentity = intent.actorNativeConversationSessionIdentity;
	const decoded = evidence.decodedCliActorClaimsRequestHeader;
	if (
		!sessionId ||
		claimedIdentity?.conversationSessionHostKanbanAgentId !== "codex" ||
		decoded.cliActorClaimsRequestHeaderStatus !== "present" ||
		evidence.peerKanbanInstanceRequestOrigin
	)
		return undefined;
	const claims = decoded.claims.claimedEnvironmentVariableValuesByName;
	const toolCallId = claims.CODEX_TOOL_CALL_ID;
	if (!toolCallId) return undefined;

	let workspaceId: string;
	if (actor.kanbanActorKind === "kanban_board_card_work_unit") {
		workspaceId = actor.actingKanbanBoardCardWorkUnit.workspaceId;
	} else if (actor.kanbanActorKind === "kanban_home_sidebar_agent_session_not_a_work_unit") {
		workspaceId = claims.KANBAN_HOOK_WORKSPACE_ID ?? targetWorkspaceId;
		if (sessionId !== actor.homeSidebarAgentSessionId || sessionId !== createHomeAgentSessionId(workspaceId, "codex"))
			return undefined;
	} else {
		return undefined;
	}

	const summary = findSession(workspaceId, sessionId);
	if (
		!summary ||
		summary.taskId !== sessionId ||
		summary.agentNativeConversationSessionIdentity?.nativeSessionId !== claimedIdentity.nativeConversationSessionId ||
		(actor.kanbanActorKind === "kanban_board_card_work_unit" &&
			!doesConversationSessionBelongToTask(summary, actor.actingKanbanBoardCardWorkUnit.taskId))
	)
		return undefined;
	return await observeCodexTaskCreationSource(summary, toolCallId).catch((error: unknown) => {
		reportSuppressedFailure("task-creation-origin.observe-codex-source", error, { workspaceId, sessionId });
		return undefined;
	});
}

// 意图种类沿用迁移前 CLI 直接写盘时的命名，账本读侧据此把迁移前后的同一动词对齐。
const TASK_MUTATION_INTENT_KIND_BY_KANBAN_CLI_TASK_BOARD_MUTATION_KIND = {
	create_backlog_task_card: "kanban_cli_task_create",
} as const satisfies Record<RuntimeKanbanCliTaskBoardMutationKind, string>;

export async function applyKanbanCliTaskBoardMutation(
	deps: KanbanCliTaskBoardMutationApiDependencies,
	workspaceScope: RuntimeTrpcWorkspaceScope,
	request: RuntimeKanbanCliTaskBoardMutationRequest,
	kanbanRequestOriginActorEvidence: KanbanRequestOriginActorEvidence,
	// 只供 runtime 进程内的调用方使用，不在 tRPC 契约上：调用方已经从全局登记簿取好了任务 ID
	// （跨实例建卡在受理记录里预留 ID，中断后凭它认领）。任何来自请求的值都不能流到这里。
	serverInternalOptions: { taskIdAlreadyAllocatedFromGlobalTaskIdentityRegistry?: string } = {},
): Promise<RuntimeKanbanCliTaskBoardMutationResponse> {
	const taskMutationIntentWithResolvedActor = await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
		taskMutationIntentKind:
			TASK_MUTATION_INTENT_KIND_BY_KANBAN_CLI_TASK_BOARD_MUTATION_KIND[request.kanbanCliTaskBoardMutationKind],
		kanbanRequestOriginActorEvidence,
		kanbanActorResolutionLookups: deps.kanbanActorResolutionLookups,
	});

	const fieldValues = request.backlogTaskCardFieldValuesResolvedByKanbanCli;
	const codexSource = deps.findSession
		? await captureCodexSource(
				taskMutationIntentWithResolvedActor,
				kanbanRequestOriginActorEvidence,
				workspaceScope.workspaceId,
				deps.findSession,
			)
		: undefined;
	if (codexSource || fieldValues.resolvedStartupSettings)
		taskMutationIntentWithResolvedActor.taskCreationRecord = {
			codexSource,
			resolvedStartupSettings: fieldValues.resolvedStartupSettings,
		};
	// Y-EVENT-12：id 由 runtime 对全局 task 身份登记簿分配；漏斗在锁内再校验一次。
	const allocatedTaskIdForNewBacklogTaskCard =
		serverInternalOptions.taskIdAlreadyAllocatedFromGlobalTaskIdentityRegistry ??
		(await allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable({
			requestingWorkspaceId: workspaceScope.workspaceId,
		}));
	const mutation = await mutateWorkspaceState(
		workspaceScope.workspacePath,
		taskMutationIntentWithResolvedActor,
		(state) => {
			const created = runPureTaskBoardMutationRejectingInvalidInputAsBadRequest(() =>
				addTaskToColumn(
					state.board,
					"backlog",
					{
						title: fieldValues.title,
						taskDescription: fieldValues.taskDescription,
						backlogTaskStartReadinessConditionsText: fieldValues.backlogTaskStartReadinessConditionsText,
						terminalAgentModelOverrideSettings: fieldValues.terminalAgentModelOverrideSettings,
						prompt: fieldValues.prompt,
						startInPlanMode: fieldValues.startInPlanMode,
						ompAgentSessionTransportForNewTasks: fieldValues.ompAgentSessionTransportForNewTasks,
						workspaceDefaultAgentIdForNewTasks: fieldValues.workspaceDefaultAgentIdForNewTasks,
						taskAgentPermissionMode: fieldValues.taskAgentPermissionMode,
						autoReviewEnabled: fieldValues.autoReviewEnabled,
						autoReviewMode: fieldValues.autoReviewMode,
						agentId: fieldValues.agentId,
						taskAgentSessionInitialization: fieldValues.taskAgentSessionInitialization,
						baseRef: fieldValues.baseRef,
						parentSessionId: fieldValues.parentSessionId,
						worktreeMode: fieldValues.worktreeMode,
						prepFilePath: fieldValues.prepFilePath,
						...(allocatedTaskIdForNewBacklogTaskCard !== null
							? { taskId: allocatedTaskIdForNewBacklogTaskCard }
							: {}),
					},
					() => globalThis.crypto.randomUUID(),
				),
			);
			return { board: created.board, value: created.task };
		},
	);
	if (mutation.saved) {
		// 命名失败不能撤回已经保存的卡片，也不能使调用方误判为创建失败。
		if (!fieldValues.title?.trim())
			await requestAutomaticTaskNameBackfill(workspaceScope, mutation.value).catch(() => undefined);
		void deps.broadcastRuntimeWorkspaceStateUpdated(workspaceScope.workspaceId, workspaceScope.workspacePath);
		void deps.broadcastRuntimeProjectsUpdated(workspaceScope.workspaceId);
	}
	return { kanbanCliTaskBoardMutationKind: "create_backlog_task_card", createdBacklogTaskCard: mutation.value };
}
