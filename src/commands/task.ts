import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createTRPCProxyClient, httpBatchLink, splitLink, type TRPCClient } from "@trpc/client";
import { type Command, InvalidArgumentError, Option } from "commander";
import packageJson from "../../package.json" with { type: "json" };
import { loadRuntimeConfig } from "../config/runtime-config";
import { assertRuntimeAgentIsNotRetired } from "../core/agent-catalog";
import {
	AGENT_WORK_DELEGATION_SELECTION_CAVEAT,
	INDEPENDENT_TASK_CREATION_GUIDANCE,
} from "../core/agent-work-delegation-selection-guidance";
import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeKanbanCliTaskBoardMutationKind,
	RuntimeKanbanCliTaskBoardMutationRequest,
	RuntimeKanbanCliTaskBoardMutationResponse,
	RuntimePostDeployVerificationDoneEntryClosureRequest,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskAgentSessionInitializationReuseMode,
	RuntimeTaskCardActionMoveIntoDoneResponse,
	RuntimeTaskChatSendResponse,
	RuntimeTaskSessionSummary,
	RuntimeTaskWorkspaceGitStatus,
	RuntimeTaskWorktreeMode,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import {
	POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX,
	runtimeAgentIdSchema,
	runtimeTaskAgentPermissionModeSchema,
	runtimeTaskSubtitleSchema,
	runtimeTaskWorktreeModeSchema,
	taskAskFileSchema,
	taskAskRequestSchema,
} from "../core/api-contract";
import {
	mergeAbortSignals,
	resolveCliHardTimeoutMs,
	resolveCliTrpcTimeoutMs,
	safeStringify,
} from "../core/cli-process-guards";
import { assertCreationPlanModeWasExplicitlySelected } from "../core/creation-startup-settings";
import {
	type OwnedBackgroundWorkWaitingProjectionExecution,
	resolveOwnedBackgroundWorkWaitingStatus,
} from "../core/cross-project-task-switcher-entry-projection";
import { extractTaskSessionFactsForCrossProjectTaskViews } from "../core/in-progress-task-detail-projection";
import {
	collectKanbanCliInvocationEnvironmentActorClaims,
	encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME,
} from "../core/kanban-cli-invocation-environment-actor-claims";
import { OUTBOUND_MESSAGE_ID_HEADER, OUTBOUND_MESSAGE_WARNING_HEADER } from "../core/outbound-task-message-headers";
import { isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId } from "../core/peer-kanban-instance-ingress-procedure-classification";
import {
	buildPeerKanbanInstanceQualifiedWorkspaceId,
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { joinTaskMessageDeliveryFailureDetail } from "../core/programmatic-message-session-wake-failure-description";
import { buildKanbanRuntimeUrl, getKanbanRuntimeOrigin, getRuntimeFetch } from "../core/runtime-endpoint";
import { resolveSessionFacets, resolveTaskSessionExecutionDisposition } from "../core/session-activity";
import { DEFAULT_TASK_AGENT_PERMISSION_MODE } from "../core/task-agent-permission-mode";
import { doesTaskCardAllowEmptyPrompt, resolveTaskDescriptionLastUpdatedAt } from "../core/task-board-mutations";
import {
	buildTaskAgentSessionInitialization,
	formatMissingAgentSessionInitializationModeError,
	parseAgentSessionInitializationIdCliOption,
	parseAgentSessionInitializationModeCliOption,
} from "../core/task-card-field-patch-resolution";
import {
	resolveTaskClosureOutcomeForBoardColumn,
	TASK_CLOSURE_OUTCOME_LABELS,
	type TaskClosureOutcome,
	type TaskClosureRequest,
	taskClosureRequestSchema,
} from "../core/task-closure-contract";
import {
	taskCommandExecutionAdoptExistingSupervisorRequestSchema,
	taskCommandExecutionRecoveryObservationRegistrationRequestSchema,
	taskCommandExecutionSpecificationSchema,
} from "../core/task-command-execution-contract";
import { buildUnavailableTaskCreationOrigin } from "../core/task-creation-origin-contract";
import { readTaskInitialPromptStructure } from "../core/task-initial-prompt-structure";
import { taskLookupOnceOutputSchema } from "../core/task-lookup-conversation-contract";
import {
	resolveMainTaskConversationSessionId,
	resolveMainTaskConversationSessionSummary,
	resolveTaskChatMessageTargetConversationSessionSummary,
} from "../core/task-main-conversation-session-binding";
import type {
	TaskMessageInjectionRecord,
	TaskMessageTerminalDeliveryFailureReason,
	TaskMessageTerminalDeliveryStatus,
} from "../core/task-message-injection-ledger";
import {
	createPendingTaskMessageInjectionRecord,
	doesTaskMessageInjectionRecordMatchRequestedConversationSession,
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	isTaskMessageInjectionRecordLateConfirmable,
	isTaskMessageInjectionRecordPossiblyDelivered,
	isTaskMessageTerminalDeliveryStatusSettled,
	readTaskMessageInjectionLedger,
	recordTaskMessageTerminalDeliveryOutcome,
	resolveTaskMessageNativeAcceptance,
	withTaskMessageInjectionLedgerLock,
} from "../core/task-message-injection-ledger";
import { resolveProjectInputPath } from "../projects/project-path";
import { resolveRegisteredWorkspaceInvocationContext } from "../state/registered-workspace-invocation-context";
import {
	detectGitRepositoryInfo,
	getTaskWorktreesHomePath,
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	resolveWorkspacePath,
} from "../state/workspace-state";
import { KANBAN_HOOK_TASK_ID_ENV, KANBAN_HOOK_WORKSPACE_ID_ENV } from "../terminal/hook-runtime-context";
import { MAX_WAIT_FOR_AGENT_IDLE_UPPER_BOUND_MS } from "../trpc/agent-idle-gated-programmatic-task-chat-message-enqueue";
import type { RuntimeAppRouter } from "../trpc/app-router";
import {
	projectCompactProgressMutationOutput,
	projectCompactTaskCreateOutput,
	projectCompactTaskGetOutput,
	projectCompactTaskListOutput,
} from "./cli-compact-output-projection";
import { retryCliRuntimeRequestWhileKanbanRuntimeRestarts } from "./cli-runtime-request-retry-while-kanban-runtime-restarts";
import {
	type ActivePeerInstanceTaskTarget,
	activatePeerInstanceTaskTargetFromCommandOptions,
	assertNoActivePeerInstanceTaskTarget,
	expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget,
	getActivePeerInstanceTaskTarget,
	PeerInstanceTaskTargetRejectedAndReportedError,
} from "./peer-instance-task-target";
import { registerAllProjectsTaskGroupQueryCommands } from "./task-all-projects-group-query";
import { registerTaskNativeHistoryAuditCommand } from "./task-audit-native-history";
import { registerTaskConversationSessionCommands } from "./task-conversation-session";
import {
	resolveTaskCreateEffectiveSettings,
	type TaskCreateRequestedSettings,
} from "./task-create-effective-settings-resolution";
import { createDeploymentLookup, type DeploymentOptions } from "./task-deployment";
import {
	addTaskEstimatedCostCliOptions,
	type ResolvedTaskEstimatedCostCliRequest,
	resolveTaskEstimatedCostCliRequest,
	type TaskEstimatedCostCliFlagOptions,
} from "./task-estimated-cost-cli-options";
import { registerTaskExternalWorkflowCommands } from "./task-external-workflow";
import { registerTaskFileCommands } from "./task-file";
import { registerTaskIncidentHistoryCommand } from "./task-incident-history";
import { compactTaskLookupResult, taskLookupFailureMessage } from "./task-lookup-result";
import { registerTaskMainSessionHandoverCommands } from "./task-main-session-handover";
import { registerTaskPeerClaimCommands } from "./task-peer-claim";
import { registerTaskRvfHistoryCommand } from "./task-rvf-history";
import { registerTaskVisualizationCommand } from "./task-visualization";

const KANBAN_CLI_PACKAGE_VERSION_FOR_ACTOR_CLAIMS =
	typeof packageJson.version === "string" ? packageJson.version : "0.0.0";

const LIST_TASK_COLUMNS = ["backlog", "in_progress", "review", "validation", "trash"] as const;
type ListTaskColumn = (typeof LIST_TASK_COLUMNS)[number];
type TaskCommandTarget = { taskId?: string; column?: ListTaskColumn };

type ResolvedTaskCommandTarget =
	| {
			kind: "task";
			taskId: string;
	  }
	| {
			kind: "column";
			column: ListTaskColumn;
	  };

import {
	addPostDeployVerificationUncheckedChecklistItemClosureReasonCliOptions,
	type PostDeployVerificationUncheckedChecklistItemClosureReasonCliOptions,
	parsePostDeployVerificationDoneEntryClosureFromCliOptions,
} from "./post-deploy-verification-unchecked-item-closure-reason-cli-options";

type JsonRecord = Record<string, unknown>;

function toErrorMessage(error: unknown): string {
	if (error instanceof Error && error.message.trim().length > 0) {
		return error.message;
	}
	return String(error);
}

export function printJson(payload: unknown): void {
	process.stdout.write(`${safeStringify(payload, 2)}\n`);
}

function parseListColumn(value: string | undefined): ListTaskColumn | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === "done") {
		return "trash";
	}
	if (
		value === "backlog" ||
		value === "in_progress" ||
		value === "review" ||
		value === "validation" ||
		value === "trash"
	) {
		return value;
	}
	throw new Error(`Invalid column "${value}". Expected one of: ${LIST_TASK_COLUMNS.join(", ")}, done.`);
}

function retiredGitAutomationOption(flags: string) {
	return new Option(flags)
		.hideHelp()
		.preset("true")
		.argParser(() => {
			throw new InvalidArgumentError(
				"Auto Review 已退役。若上次跨实例建卡结果未确认，请先到所属实例核对，直接删参重试可能重复建卡。新请求请移除此参数。",
			);
		});
}

const VALID_WORKTREE_MODES = runtimeTaskWorktreeModeSchema.options;
const VALID_TASK_AGENT_PERMISSION_MODES = runtimeTaskAgentPermissionModeSchema.options;

function parseWorktreeMode(value: string | undefined): RuntimeTaskWorktreeMode | undefined {
	if (value === undefined) {
		return undefined;
	}
	const result = runtimeTaskWorktreeModeSchema.safeParse(value);
	if (result.success) {
		return result.data;
	}
	throw new Error(`Invalid worktree mode "${value}". Expected one of: ${VALID_WORKTREE_MODES.join(", ")}.`);
}

function parseTaskAgentPermissionMode(value: string | undefined): RuntimeTaskAgentPermissionMode | undefined {
	if (value === undefined) {
		return undefined;
	}
	const result = runtimeTaskAgentPermissionModeSchema.safeParse(value);
	if (result.success) {
		return result.data;
	}
	throw new Error(
		`Invalid task agent permission mode "${value}". Expected one of: ${VALID_TASK_AGENT_PERMISSION_MODES.join(", ")}.`,
	);
}

function parseOptionalWorktreeModeOrInherit(value: string | undefined): RuntimeTaskWorktreeMode | null | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === "inherit") {
		return null;
	}
	return parseWorktreeMode(value);
}

function parseOptionalStringOrInherit(value: string | undefined): string | null | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === "inherit") {
		return null;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

const VALID_AGENT_IDS = runtimeAgentIdSchema.options;

function parseAgentId(value: string | undefined): RuntimeAgentId | null | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === "default") {
		return null;
	}
	const result = runtimeAgentIdSchema.safeParse(value);
	if (result.success) {
		assertRuntimeAgentIsNotRetired(result.data);
		return result.data;
	}
	throw new Error(`Invalid agent ID "${value}". Expected one of: ${VALID_AGENT_IDS.join(", ")}, default.`);
}

function resolveTaskCommandTarget(input: TaskCommandTarget, commandName: string): ResolvedTaskCommandTarget {
	const taskId = input.taskId?.trim();
	const column = input.column;
	if (taskId && column) {
		throw new Error(`${commandName} accepts exactly one of --task-id or --column.`);
	}
	if (taskId) {
		return {
			kind: "task",
			taskId,
		};
	}
	if (column) {
		return {
			kind: "column",
			column,
		};
	}
	throw new Error(`${commandName} requires either --task-id or --column.`);
}

interface OutboundRequest {
	id?: string;
	warning?: string;
}
function outboxWarning(code: string | null) {
	if (code === "timeout") return "本机记账超时，尚未确认记录完整，请按原键核对。";
	return code === "recovered"
		? "本机发送记录文件损坏，已保留原件并新建，历史可能有缺口。"
		: code
			? "本次发送记录未能完整写入本机账本，请按原键核对。"
			: undefined;
}
export function createRuntimeTrpcClient(
	workspaceId: string | null,
	clientOptions: {
		retryWhileKanbanRuntimeRestarts?: boolean;
		requestTimeoutMs?: number;
		outbound?: OutboundRequest;
	} = {},
): TRPCClient<RuntimeAppRouter> {
	const trpcTimeoutMs = clientOptions.requestTimeoutMs ?? resolveCliTrpcTimeoutMs();
	const createLink = (workspaceIdHeaderValue: string | null) =>
		httpBatchLink({
			url: buildKanbanRuntimeUrl("/api/trpc"),
			headers: () => ({
				...(workspaceIdHeaderValue ? { "x-kanban-workspace-id": workspaceIdHeaderValue } : {}),
				...(clientOptions.outbound?.id ? { [OUTBOUND_MESSAGE_ID_HEADER]: clientOptions.outbound.id } : {}),
				// dd2db 1a：每个 CLI 请求都带调用环境行动者声明，由 runtime 解析出是哪个工作单元发起的。
				[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]:
					encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
						collectKanbanCliInvocationEnvironmentActorClaims({
							environment: process.env,
							invokingKanbanCliCodeVersion: KANBAN_CLI_PACKAGE_VERSION_FOR_ACTOR_CLAIMS,
							invokingProcessWorkingDirectory: process.cwd(),
						}),
					),
			}),
			// runtime 热重启的几秒里，确定没发出的请求等它回来再发（只在有重启证据时；见该函数）。
			fetch: (url, options) => {
				const send = async () => {
					const runtimeFetch = await getRuntimeFetch();
					const signal = mergeAbortSignals(options?.signal, AbortSignal.timeout(trpcTimeoutMs));
					const response = await runtimeFetch(url, { ...options, signal });
					const outbound = clientOptions.outbound;
					if (outbound) {
						outbound.id = response.headers.get(OUTBOUND_MESSAGE_ID_HEADER) ?? outbound.id;
						outbound.warning ??= outboxWarning(response.headers.get(OUTBOUND_MESSAGE_WARNING_HEADER));
					}
					return response;
				};
				return clientOptions.retryWhileKanbanRuntimeRestarts === false
					? send()
					: retryCliRuntimeRequestWhileKanbanRuntimeRestarts(send);
			},
		});
	return createTRPCProxyClient<RuntimeAppRouter>({
		links:
			workspaceId && looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)
				? [
						// 另一个实例上的项目：能转发的 procedure 带限定项目 ID 发给本机 runtime 代转；其余一律不带项目 scope，
						// 由本机按「缺少项目」明确拒绝，而不是混在同一个 batch 里让整批请求被拒。
						splitLink({
							condition: (operation) =>
								isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(operation.path),
							true: createLink(workspaceId),
							false: createLink(null),
						}),
					]
				: [createLink(workspaceId)],
	});
}

export async function resolveRuntimeWorkspace(
	projectPath: string | undefined,
	cwd: string,
	options: { autoCreateIfMissing?: boolean } = {},
) {
	void options;
	// 这条路径之后会在 CLI 进程里读写本机项目状态；带着跨实例目标走到这里必须失败。
	assertNoActivePeerInstanceTaskTarget();
	return resolveRegisteredWorkspaceInvocationContext(projectPath, cwd);
}

// 只需要「发请求用的项目 ID + 输出用的标签」的命令走这里：本机项目照旧解析，跨实例目标给出限定项目 ID。
export async function resolveRuntimeWorkspaceRequestTarget(
	projectPath: string | undefined,
	cwd: string,
): Promise<{ workspaceId: string; repoPath: string; peerInstanceTarget: ActivePeerInstanceTaskTarget | null }> {
	const peerInstanceTarget = getActivePeerInstanceTaskTarget();
	if (peerInstanceTarget) {
		if (projectPath?.trim()) throw new Error("--project-path 指本机项目，不能与 --instance 一起使用。");
		return {
			workspaceId: peerInstanceTarget.qualifiedWorkspaceId,
			repoPath: peerInstanceTarget.workspaceLabel,
			peerInstanceTarget,
		};
	}
	const workspace = await resolveRuntimeWorkspace(projectPath, cwd, { autoCreateIfMissing: false });
	return { workspaceId: workspace.workspaceId, repoPath: workspace.repoPath, peerInstanceTarget: null };
}

function describePeerInstanceTargetForOutput(peerInstanceTarget: ActivePeerInstanceTaskTarget | null): JsonRecord {
	return peerInstanceTarget
		? {
				owningInstance: peerInstanceTarget.owningInstance,
				workspaceIdOnOwningInstance: peerInstanceTarget.workspaceIdOnOwningInstance,
				qualifiedWorkspaceId: peerInstanceTarget.qualifiedWorkspaceId,
			}
		: {};
}

async function resolveWorkspaceRepoPath(
	projectPath: string | undefined,
	cwd: string,
	options: { autoCreateIfMissing?: boolean } = {},
): Promise<string> {
	const workspace = await resolveRuntimeWorkspace(projectPath, cwd, options);
	return workspace.repoPath;
}

async function resolveRegisteredRuntimeWorkspaceId(workspaceRepoPath: string): Promise<string> {
	return (await loadWorkspaceContext(workspaceRepoPath, { autoCreateIfMissing: false })).workspaceId;
}

type RuntimeKanbanCliTaskBoardMutationResponseOfKind<
	TKanbanCliTaskBoardMutationKind extends RuntimeKanbanCliTaskBoardMutationKind,
> = Extract<
	RuntimeKanbanCliTaskBoardMutationResponse,
	{ kanbanCliTaskBoardMutationKind: TKanbanCliTaskBoardMutationKind }
>;

// dd2db 1a.2b：create 只经 runtime procedure 落盘，由 runtime 按本进程随请求发出的行动者声明头解析行动者、写进
// 关系账本；广播也由 runtime 在写成后自己做。update / start / done / delete 走 taskCardAction.*（连同停会话、删
// worktree、清草稿与 checkpoint ref 的整条收尾链都在 runtime 里执行，CLI 只做参数解析与输出格式化）。
// runtime 不可达时 tRPC 调用直接抛错、命令以 exit 1 失败（fail closed）——这里刻意没有「回退到直接写盘」的分支。
async function applyKanbanCliTaskBoardMutationThroughRuntime<
	TKanbanCliTaskBoardMutationKind extends RuntimeKanbanCliTaskBoardMutationKind,
>(
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>,
	request: Extract<
		RuntimeKanbanCliTaskBoardMutationRequest,
		{ kanbanCliTaskBoardMutationKind: TKanbanCliTaskBoardMutationKind }
	>,
): Promise<RuntimeKanbanCliTaskBoardMutationResponseOfKind<TKanbanCliTaskBoardMutationKind>> {
	const response = await runtimeClient.workspace.applyKanbanCliTaskBoardMutation.mutate(request);
	if (response.kanbanCliTaskBoardMutationKind !== request.kanbanCliTaskBoardMutationKind) {
		throw new Error(
			`Kanban runtime answered a "${request.kanbanCliTaskBoardMutationKind}" board mutation with a "${response.kanbanCliTaskBoardMutationKind}" response.`,
		);
	}
	return response as RuntimeKanbanCliTaskBoardMutationResponseOfKind<TKanbanCliTaskBoardMutationKind>;
}

function findTaskRecord(
	state: RuntimeWorkspaceStateResponse,
	taskId: string,
): { task: RuntimeBoardCard; columnId: RuntimeBoardColumnId } | null {
	for (const column of state.board.columns) {
		const task = column.cards.find((candidate) => candidate.id === taskId);
		if (task) {
			return {
				task,
				columnId: column.id,
			};
		}
	}
	return null;
}

async function resolveTaskHasOwnedBackgroundWorkWaitingForCli(input: {
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>;
	task: RuntimeBoardCard;
	columnId: RuntimeBoardColumnId;
	session: RuntimeTaskSessionSummary | null;
	skipRemoteLookup?: boolean;
	sharedExecutionCache?: Map<string, Promise<OwnedBackgroundWorkWaitingProjectionExecution | null>>;
}): Promise<boolean> {
	if (input.skipRemoteLookup || input.columnId === "trash" || !input.session || !resolveSessionFacets(input.session)) {
		return false;
	}
	const facts = extractTaskSessionFactsForCrossProjectTaskViews(input.session);
	const executionIds = facts.stoppedMainTurnOwnedCommandExecutionIds ?? [];
	if (executionIds.length === 0) return false;
	const executionsById = new Map<string, OwnedBackgroundWorkWaitingProjectionExecution>();
	const inspected = await Promise.all(
		executionIds.map(async (executionId) => {
			const cacheKey = `${input.task.id}:${executionId}`;
			let request = input.sharedExecutionCache?.get(cacheKey);
			if (!request) {
				request = input.runtimeClient.taskCommandExecution.inspect
					.query({ taskId: input.task.id, executionId })
					.then((response) => response.execution)
					.catch(() => null);
				input.sharedExecutionCache?.set(cacheKey, request);
			}
			return [executionId, await request] as const;
		}),
	);
	for (const [executionId, execution] of inspected) {
		if (execution) executionsById.set(executionId, execution);
	}
	return (
		resolveOwnedBackgroundWorkWaitingStatus(input.task, input.session.taskId, facts, executionsById) !== undefined
	);
}

function formatTaskRecord(
	state: RuntimeWorkspaceStateResponse,
	task: RuntimeBoardCard,
	columnId: RuntimeBoardColumnId,
	workspaceGitStatus: RuntimeTaskWorkspaceGitStatus | null = null,
	hasOwnedBackgroundWorkWaiting = false,
): JsonRecord {
	return formatTaskRecordWithSessionSummary(
		task,
		columnId,
		resolveMainTaskConversationSessionSummary(task, state.sessions),
		workspaceGitStatus,
		hasOwnedBackgroundWorkWaiting,
	);
}

const reviewNotice = "复核摘要与建议仅供核验，不能作为用户原话、授权或限制的依据。";

// 写动词迁到 runtime procedure 之后，CLI 手里没有整份 state，只有 runtime 回传的卡片、列与盘上会话摘要。
function formatTaskRecordWithSessionSummary(
	task: RuntimeBoardCard,
	columnId: RuntimeBoardColumnId,
	session: RuntimeTaskSessionSummary | null,
	workspaceGitStatus: RuntimeTaskWorkspaceGitStatus | null = null,
	hasOwnedBackgroundWorkWaiting = false,
): JsonRecord {
	const sessionFacets = session ? resolveSessionFacets(session) : null;
	return {
		id: task.id,
		// 卡片 schema 的 transform 已把 title 归一成「卡片上实际显示的标题」（缺省时由 prompt 派生），
		// 这里直接透出，让 CLI 消费方看到的标题与看板一致。
		title: task.title,
		taskSubtitle: task.taskSubtitle,
		taskDescription: task.taskDescription,
		backlogTaskStartReadinessConditionsText: task.backlogTaskStartReadinessConditionsText,
		backlogTaskCreationRepositoryBaseline: task.backlogTaskCreationRepositoryBaseline,
		backlogTaskStartReadinessReview: task.backlogTaskStartReadinessReview,
		...(task.backlogTaskStartReadinessReview ? { reviewNotice } : {}),
		externalWorkflowRunBinding: task.externalWorkflowRunBinding,
		prompt: task.prompt,
		column: columnId,
		taskShelvingState: task.taskShelvingState ?? null,
		taskInitiativeId: task.taskInitiativeId ?? null,
		taskPinboardPinRevisitWithinMs: task.taskPinboardPinRevisitWithinMs ?? null,
		taskClosureSummary: task.taskClosureSummary ?? null,
		taskClosureOperationProgress: task.taskClosureOperationProgress ?? null,
		closureOutcome: resolveTaskClosureOutcomeForBoardColumn(columnId, task.taskClosureSummary),
		baseRef: task.baseRef,
		startInPlanMode: task.startInPlanMode,
		taskAgentPermissionMode: task.taskAgentPermissionMode ?? DEFAULT_TASK_AGENT_PERMISSION_MODE,
		taskCommentEntries: task.taskCommentEntries ?? [],
		...(task.agentId ? { agentId: task.agentId } : {}),
		...(task.clineSettings ? { clineSettings: task.clineSettings } : {}),
		createdAt: task.createdAt,
		updatedAt: task.updatedAt,
		// Backlog 的排序键（只在 Description 内容变化时推进）；老卡片缺字段时按同一回落规则解析后透出。
		taskDescriptionLastUpdatedAt: resolveTaskDescriptionLastUpdatedAt(task),
		workspaceGitStatus,
		session:
			session && sessionFacets
				? {
						// Stage 4：`state` 是 projectLegacyState(facets) 派生投影（向后兼容保留）；additively 补三 facet
						// （双轴真相源，经 resolveSessionFacets 解析，旧盘无 facet 时即时派生，恒自洽）。
						state: session.state,
						executionDisposition: resolveTaskSessionExecutionDisposition(session, {
							hasOwnedBackgroundWorkWaiting,
						}),
						turnOwner: sessionFacets.turnOwner,
						liveness: sessionFacets.liveness,
						userTurnKind: sessionFacets.userTurnKind,
						startupBlocker: session.startupBlocker,
						agentId: session.agentId,
						conversationSessionId: session.taskId,
						runtimeSessionIncarnationId: session.runtimeSessionIncarnationId,
						agentNativeConversationSessionIdentity: session.agentNativeConversationSessionIdentity,
						agentWorkProgressEntries: session.agentWorkProgressEntries ?? [],
						agentCurrentWorkPhaseGoal: session.agentCurrentWorkPhaseGoal ?? null,
						codexNativeSessionControlEndpoint: session.codexNativeSessionControlEndpoint,
						pid: session.pid,
						startedAt: session.startedAt,
						updatedAt: session.updatedAt,
						lastOutputAt: session.lastOutputAt,
						reviewReason: session.reviewReason,
						exitCode: session.exitCode,
					}
				: null,
	};
}

// 所属实例读不到时，只读命令（task list / task get）回落到本机缓存的「上次读到的看板」，输出里标明读取时间与原因。
// 只认「对端读不到」这一类失败：所属实例不可达、没有按时应答、应答坏了、协议版本不一致。撤权（UNAUTHORIZED）不回落——
// 本机在看到撤权时已经删掉这个实例的缓存。写命令一律不回落。
const PEER_INSTANCE_UNREADABLE_TRPC_ERROR_CODES: ReadonlySet<string> = new Set([
	"SERVICE_UNAVAILABLE",
	"GATEWAY_TIMEOUT",
	"BAD_GATEWAY",
	"PRECONDITION_FAILED",
]);

function isOwningPeerInstanceTemporarilyUnreadable(error: unknown): boolean {
	const code =
		typeof error === "object" && error !== null
			? (error as { data?: { code?: unknown } | null }).data?.code
			: undefined;
	return typeof code === "string" && PEER_INSTANCE_UNREADABLE_TRPC_ERROR_CODES.has(code);
}

interface LastReadBoardFallbackDescription extends JsonRecord {
	capturedAtEpochMs: number;
	capturedAt: string;
	owningInstanceUnreadableReason: string;
	notice: string;
}

async function readWorkspaceStateForTaskReadCommand(workspace: {
	workspaceId: string;
	peerInstanceTarget?: ActivePeerInstanceTaskTarget | null;
}): Promise<{ state: RuntimeWorkspaceStateResponse; lastReadBoardFallback: LastReadBoardFallbackDescription | null }> {
	try {
		return {
			state: await createRuntimeTrpcClient(workspace.workspaceId).workspace.getState.query(),
			lastReadBoardFallback: null,
		};
	} catch (error) {
		if (!workspace.peerInstanceTarget || !isOwningPeerInstanceTemporarilyUnreadable(error)) throw error;
		const lastReadBoard = await createRuntimeTrpcClient(null)
			.peerInstanceAccess.readLastReadPeerWorkspaceBoard.query({ qualifiedWorkspaceId: workspace.workspaceId })
			.then(
				(response) => response.lastReadBoard,
				(cacheReadError: unknown) => {
					throw new Error(
						`${toErrorMessage(error)} 本机缓存的旧看板也读不出来，无法回落：${toErrorMessage(cacheReadError)}`,
					);
				},
			);
		if (!lastReadBoard) {
			throw new Error(
				`${toErrorMessage(error)} 本机没有这个项目的看板缓存（没有读到过，或因撤权、移除配对已删除），无法回落到旧数据。`,
			);
		}
		return {
			state: lastReadBoard.workspaceState,
			lastReadBoardFallback: {
				capturedAtEpochMs: lastReadBoard.capturedAtEpochMs,
				capturedAt: new Date(lastReadBoard.capturedAtEpochMs).toISOString(),
				owningInstanceUnreadableReason: toErrorMessage(error),
				notice:
					"所属实例当前读不到；以下是本机上次读到的看板（只读旧数据）。会话状态停在读取那一刻，任何写操作仍须所属实例在线。",
			},
		};
	}
}

function findTasksInColumn(
	state: RuntimeWorkspaceStateResponse,
	columnId: ListTaskColumn,
): Array<{ task: RuntimeBoardCard; columnId: RuntimeBoardColumnId }> {
	const column = state.board.columns.find((candidate) => candidate.id === columnId);
	if (!column) {
		return [];
	}
	return column.cards.map((task) => ({
		task,
		columnId: column.id,
	}));
}

const lookupDeployment = createDeploymentLookup((input, signal) =>
	createRuntimeTrpcClient(null, { retryWhileKanbanRuntimeRestarts: false }).support.taskDeployment.mutate(input, {
		signal,
	}),
);

async function listTasks(input: {
	cwd: string;
	projectPath?: string;
	column?: ListTaskColumn;
	closureOutcome?: TaskClosureOutcome;
	includeDeployment?: boolean;
	targetInstance?: string;
	includeMovedOut?: boolean;
	summary?: boolean;
	verbose?: boolean;
	includeEstimatedCost?: boolean;
	estimatedCostWindowMinutes?: number;
}): Promise<JsonRecord> {
	const workspace = await resolveRuntimeWorkspaceRequestTarget(input.projectPath, input.cwd);
	const runtimeClient = createRuntimeTrpcClient(workspace.workspaceId);
	const { state, lastReadBoardFallback } = await readWorkspaceStateForTaskReadCommand(workspace);

	const selectedTasks = state.board.columns.flatMap((boardColumn) => {
		if (!input.column && !input.closureOutcome && boardColumn.id === "trash") {
			return [];
		}
		if (input.column && boardColumn.id !== input.column) {
			return [];
		}
		return boardColumn.cards
			.filter(
				(task) =>
					(input.includeMovedOut === true || !isTaskCardMovedOutToPeerInstance(task)) &&
					(!input.closureOutcome ||
						(boardColumn.id === "trash" &&
							resolveTaskClosureOutcomeForBoardColumn(boardColumn.id, task.taskClosureSummary) ===
								input.closureOutcome)),
			)
			.map((task) => ({ task, columnId: boardColumn.id }));
	});
	// 旧数据没有工作树状态：那要问所属实例。看板已经读到、只是工作树状态没读到时照常列出任务，状态标成未知并说明原因。
	let taskWorkspaceGitStatusesUnavailableReason: string | null = null;
	const taskWorkspaceGitStatusesResponse = lastReadBoardFallback
		? { taskWorkspaceGitStatuses: {} as Record<string, never> }
		: await runtimeClient.workspace.getTaskWorkspaceGitStatuses
				.query({ taskIds: selectedTasks.map(({ task }) => task.id) })
				.catch((error: unknown) => {
					taskWorkspaceGitStatusesUnavailableReason = toErrorMessage(error);
					return { taskWorkspaceGitStatuses: {} as Record<string, never> };
				});
	const ownedBackgroundWorkWaitingByTaskId = new Map<string, boolean>();
	const sharedExecutionCache = new Map<string, Promise<OwnedBackgroundWorkWaitingProjectionExecution | null>>();
	await Promise.all(
		selectedTasks.map(async ({ task, columnId }) => {
			const hasOwnedWaiting = await resolveTaskHasOwnedBackgroundWorkWaitingForCli({
				runtimeClient,
				task,
				columnId,
				session: resolveMainTaskConversationSessionSummary(task, state.sessions),
				// taskCommandExecution.inspect 不在跨实例来访白名单内，对端目标跳过以免误打本机工作区。
				skipRemoteLookup: Boolean(lastReadBoardFallback || workspace.peerInstanceTarget),
				sharedExecutionCache,
			});
			if (hasOwnedWaiting) ownedBackgroundWorkWaitingByTaskId.set(task.id, true);
		}),
	);
	let estimatedCostByTaskId: Map<string, unknown> | null = null;
	let estimatedCostMetadata: Record<string, unknown> | null = null;
	if (input.includeEstimatedCost) {
		estimatedCostByTaskId = new Map();
		if (lastReadBoardFallback) {
			estimatedCostMetadata = {
				status: "unavailable",
				unavailableReason: "跨实例离线缓存视图暂不支持估算成本查询",
			};
		} else {
			try {
				const costBatch = await createRuntimeTrpcClient(
					null,
				).dailyWorkProgressStatistics.getTaskEstimatedCostBatch.query({
					workspaceIds: [workspace.workspaceId],
					...(input.estimatedCostWindowMinutes !== undefined
						? { recentWindowMinutes: input.estimatedCostWindowMinutes }
						: {}),
				});
				estimatedCostMetadata = {
					status: costBatch.status,
					unavailableReason: costBatch.unavailableReason,
					generatedAtEpochMs: costBatch.generatedAtEpochMs,
					recentWindowMinutes: costBatch.recentWindowMinutes,
					pricingSnapshotAsOfDate: costBatch.pricingSnapshotAsOfDate,
				};
				for (const item of costBatch.items) {
					if (item.workspaceId === workspace.workspaceId) {
						estimatedCostByTaskId.set(`${item.taskId}\0${item.taskIncarnationCreatedAtEpochMs}`, item);
					}
				}
			} catch (error) {
				estimatedCostMetadata = {
					status: "unavailable",
					unavailableReason: toErrorMessage(error),
				};
			}
		}
	}
	const ref = (task: RuntimeBoardCard) => ({
		workspaceId: workspace.workspaceId,
		taskId: task.id,
		createdAt: task.createdAt,
	});
	const deployment =
		input.includeDeployment || input.targetInstance !== undefined
			? await lookupDeployment(
					selectedTasks.map(({ task }) => ref(task)),
					{ targetInstance: input.targetInstance, list: true, offline: Boolean(lastReadBoardFallback) },
				)
			: null;
	const tasks = selectedTasks.map(({ task, columnId }) => ({
		...formatTaskRecord(
			state,
			task,
			columnId,
			taskWorkspaceGitStatusesResponse.taskWorkspaceGitStatuses[task.id] ?? null,
			ownedBackgroundWorkWaitingByTaskId.get(task.id) ?? false,
		),
		...(deployment ? { deployment: deployment(ref(task)) } : {}),
		...(estimatedCostByTaskId
			? { estimatedCost: estimatedCostByTaskId.get(`${task.id}\0${task.createdAt}`) ?? null }
			: {}),
	}));

	return projectCompactTaskListOutput(
		{
			ok: true,
			workspacePath: workspace.repoPath,
			...describePeerInstanceTargetForOutput(workspace.peerInstanceTarget),
			...(lastReadBoardFallback ? { lastReadBoardFallback } : {}),
			...(taskWorkspaceGitStatusesUnavailableReason ? { taskWorkspaceGitStatusesUnavailableReason } : {}),
			...(estimatedCostMetadata ? { estimatedCostMetadata } : {}),
			column: input.column ?? null,
			tasks,
			count: tasks.length,
		},
		{
			verbose: input.verbose,
			summary: input.summary,
		},
	);
}

// 「task get」：按 task ID 取回单条任务的只读快照。存在的意义是补上「别的 agent 拿到一个 task ID
// （或一条 worktree 路径）之后该怎么找回这个任务」这一段——task list 要求调用方自己在整块 JSON 里筛，
// 而任务标题既不唯一也会随 prompt 编辑而变，ID 才是唯一可靠的引用键。
// dd2db 1b：当前（或推断的）project 里没有这张卡时，经 runtime 的全局 task 身份登记簿跨 project 解析。
// 显式传了 --project-path 就不替调用方换 project，只在报错里指出它实际在哪。
async function getTask(input: {
	cwd: string;
	taskId: string;
	projectPath?: string;
	deployment?: DeploymentOptions;
	estimatedCostRequest?: ResolvedTaskEstimatedCostCliRequest;
}): Promise<JsonRecord> {
	const explicitProjectPath = input.projectPath?.trim() || undefined;
	if (getActivePeerInstanceTaskTarget()) {
		// 另一个实例上的任务：只在指定的实例与项目里找，不做本机的跨项目兜底——同号任务在本机另有其卡。
		const target = await resolveRuntimeWorkspaceRequestTarget(explicitProjectPath, input.cwd);
		const taskOnOwningInstance = await getTaskFromRuntimeWorkspace(
			target,
			input.taskId,
			undefined,
			false,
			input.estimatedCostRequest,
			input.deployment,
		);
		if (!taskOnOwningInstance) throw new Error(`Task "${input.taskId}" was not found in ${target.repoPath}`);
		return taskOnOwningInstance;
	}
	let workspace: Awaited<ReturnType<typeof resolveRuntimeWorkspace>> | null = null;
	let workspaceResolutionFailureMessage: string | null = null;
	try {
		workspace = await resolveRuntimeWorkspace(explicitProjectPath, input.cwd, { autoCreateIfMissing: false });
	} catch (error) {
		if (explicitProjectPath) {
			throw error;
		}
		workspaceResolutionFailureMessage = toErrorMessage(error);
	}
	if (workspace) {
		const taskInWorkspace = await getTaskFromRuntimeWorkspace(
			workspace,
			input.taskId,
			undefined,
			false,
			input.estimatedCostRequest,
			input.deployment,
		);
		if (taskInWorkspace) {
			return taskInWorkspace;
		}
	}
	const notFoundMessage = workspace
		? `Task "${input.taskId}" was not found in workspace ${workspace.repoPath}`
		: `Task "${input.taskId}" could not be looked up in the current directory (${workspaceResolutionFailureMessage})`;
	const kanbanBoardCardIdentityCandidates = await createRuntimeTrpcClient(null)
		.workUnit.resolveKanbanBoardCardIdentityByBareTaskId.query({ bareTaskId: input.taskId })
		.then((response) => response.kanbanBoardCardIdentityCandidates)
		.catch(() => null);
	if (!kanbanBoardCardIdentityCandidates || kanbanBoardCardIdentityCandidates.length === 0) {
		throw new Error(
			kanbanBoardCardIdentityCandidates === null
				? `${notFoundMessage}, and the cross-project lookup through the Kanban runtime is unavailable.`
				: `${notFoundMessage}, and no other project knows this task id.`,
		);
	}
	const describeCandidateLocations = () =>
		kanbanBoardCardIdentityCandidates
			.map(
				(candidate) =>
					`${candidate.workspaceRepositoryPath ?? candidate.kanbanBoardCard.workspaceId}${candidate.permanentlyRemovedFromBoardAt !== null ? " (permanently removed)" : ""}`,
			)
			.join(", ");
	if (explicitProjectPath) {
		throw new Error(
			`${notFoundMessage}; it is known in: ${describeCandidateLocations()}. Omit --project-path to resolve it across projects.`,
		);
	}
	const liveCandidates = kanbanBoardCardIdentityCandidates.filter(
		(candidate) => candidate.permanentlyRemovedFromBoardAt === null,
	);
	if (liveCandidates.length === 0) {
		if (input.deployment?.detail) throw new Error("任务已永久删除，无法查询当前部署覆盖。");
		// 墓碑：卡已永久删除，id 仍能解析出它是什么、在哪、何时删的。
		return {
			ok: true,
			taskPermanentlyRemovedFromBoard: true,
			permanentlyRemovedTaskIdentityTombstones: kanbanBoardCardIdentityCandidates,
		};
	}
	const [onlyLiveCandidate, ...otherLiveCandidates] = liveCandidates;
	if (!onlyLiveCandidate || otherLiveCandidates.length > 0) {
		throw new Error(
			`Task id "${input.taskId}" matches more than one Kanban task card (${describeCandidateLocations()}); pass --project-path to choose one.`,
		);
	}
	// 以下只有唯一一个活卡候选：定位或读取不到它时如实报「在哪、为何读不到」，绝不误报「匹配多张卡」。
	const onlyLiveCandidateRepositoryPath = onlyLiveCandidate.workspaceRepositoryPath;
	if (!onlyLiveCandidateRepositoryPath) {
		throw new Error(
			`${notFoundMessage}; the global task identity registry places it in workspace ${onlyLiveCandidate.kanbanBoardCard.workspaceId}, which is not a project the Kanban runtime currently knows (no repository path is recorded for it), so it cannot be read across projects. Add that project to Kanban and pass --project-path <that project's path> to read it.`,
		);
	}
	const describeCrossProjectReadFailure = (failureReason: string) =>
		`${notFoundMessage}; the cross-project lookup through the global task identity registry places it in ${onlyLiveCandidateRepositoryPath}, but reading it there failed: ${failureReason}`;
	let taskInOwningWorkspace: JsonRecord | null;
	try {
		const owningWorkspace = await resolveRuntimeWorkspace(onlyLiveCandidateRepositoryPath, input.cwd, {
			autoCreateIfMissing: false,
		});
		taskInOwningWorkspace = await getTaskFromRuntimeWorkspace(
			owningWorkspace,
			input.taskId,
			undefined,
			false,
			input.estimatedCostRequest,
			input.deployment,
		);
	} catch (error) {
		throw new Error(describeCrossProjectReadFailure(toErrorMessage(error)));
	}
	if (!taskInOwningWorkspace) {
		throw new Error(
			describeCrossProjectReadFailure(
				"that project's board has no task with this id (the card may have been moved away, or the registry may lag behind the board).",
			),
		);
	}
	return { ...taskInOwningWorkspace, resolvedAcrossProjectsThroughGlobalTaskIdentityRegistry: true };
}

async function getTaskFromRuntimeWorkspace(
	workspace: { workspaceId: string; repoPath: string; peerInstanceTarget?: ActivePeerInstanceTaskTarget | null },
	taskId: string,
	currentTaskConversationSessionId?: string,
	includeSourceRequest = false,
	estimatedCostRequest?: ResolvedTaskEstimatedCostCliRequest,
	deploymentOptions?: DeploymentOptions,
): Promise<JsonRecord | null> {
	const runtimeClient = createRuntimeTrpcClient(workspace.workspaceId);
	const { state, lastReadBoardFallback } = await readWorkspaceStateForTaskReadCommand(workspace);

	const found = findTaskRecord(state, taskId);
	if (!found) {
		// 旧看板里没有不等于不存在：它可能是上次读取之后才建的。
		if (lastReadBoardFallback) {
			throw new Error(
				`Task "${taskId}" 不在本机 ${lastReadBoardFallback.capturedAt} 读到的旧看板里；所属实例当前读不到（${lastReadBoardFallback.owningInstanceUnreadableReason}），无法确认这张卡是否存在。`,
			);
		}
		return null;
	}
	if (
		currentTaskConversationSessionId &&
		!resolveTaskChatMessageTargetConversationSessionSummary(
			found.task,
			state.sessions,
			currentTaskConversationSessionId,
		)
	) {
		throw new Error(
			"当前会话身份缺失或不属于当前 Task；请用 task get --task-id <id> --project-path <主仓库路径> 显式查询。",
		);
	}

	const ref = { workspaceId: workspace.workspaceId, taskId, createdAt: found.task.createdAt };
	const deploymentRead = lookupDeployment([ref], { ...deploymentOptions, offline: Boolean(lastReadBoardFallback) });
	if (deploymentOptions?.detail) return { ok: true, ...ref, deployment: (await deploymentRead)(ref) };
	// worktree 路径与 HEAD 状态由运行时给出而非本地拼接：调用方通常正是为了「进到那个目录去」才来查的，
	// 顺带还能知道 worktree 是否仍然存在。取不到时不让整条命令失败——任务本身的信息仍然有用。
	const taskWorkspaceInfo = lastReadBoardFallback
		? null
		: await runtimeClient.workspace.getTaskContext
				.query({
					taskId: found.task.id,
					baseRef: found.task.baseRef,
					...(found.task.worktreeMode ? { worktreeMode: found.task.worktreeMode } : {}),
				})
				.catch(() => null);

	// C5（dd2db 1b 起）：只输出记录型邻域；门段落在阶段 3 加入。关系读不到不让整条命令失败，如实给出原因。
	const workUnitRelationNeighborhoodRead = workspace.peerInstanceTarget
		? Promise.resolve({ neighborhoodUnavailableReason: "关系邻域记在所属实例的账本里，请在所属实例上查询。" })
		: runtimeClient.workUnit.getRelationNeighborhoodSummary
				.query({
					workUnit: {
						workUnitSelectorKind: "kanban_board_card_by_bare_task_id",
						bareTaskId: found.task.id,
						workspaceId: workspace.workspaceId,
					},
				})
				.then((response) => ({
					recordedRelationCount: response.recordedRelations.length,
					renderedNeighborhoodSummaryText: response.renderedNeighborhoodSummaryText,
				}))
				.catch((error: unknown) => ({ neighborhoodUnavailableReason: toErrorMessage(error) }));
	// 10d58：任务创始来源（创建者、所在实例、派生来源、来源会话、迁移来历）。跨实例目标经本机 runtime 转发给所属实例读，
	// 指向本机的引用由转发层还原成本机引用。读不到不让整条命令失败（旧 runtime 没有这个 procedure 时同样如此）。
	// 所属实例当前读不到（回落到本机上次读到的旧看板）时不再去碰它，免得这条只读命令再多等一次转发超时。
	const taskCreationOriginRead = lastReadBoardFallback
		? Promise.resolve({
				taskCreationOrigin: buildUnavailableTaskCreationOrigin(
					`owning Kanban instance unreadable: ${lastReadBoardFallback.owningInstanceUnreadableReason}`,
				),
				owningKanbanInstance: null,
				readerPersistentKanbanInstanceId: null,
			})
		: (async () =>
				await runtimeClient.workUnit.getTaskCreationOrigin.query({
					taskId: found.task.id,
					...(includeSourceRequest ? { includeSourceRequest: true } : {}),
					...(typeof found.task.createdAt === "number"
						? { taskIncarnationCreatedAtEpochMs: found.task.createdAt }
						: {}),
				}))().catch((error: unknown) => ({
				taskCreationOrigin: buildUnavailableTaskCreationOrigin(toErrorMessage(error)),
				owningKanbanInstance: null,
				readerPersistentKanbanInstanceId: null,
			}));
	const estimatedCostRead = estimatedCostRequest?.includeEstimatedCost
		? lastReadBoardFallback
			? Promise.resolve({
					estimatedCost: null as unknown,
					estimatedCostUnavailableReason: "跨实例离线缓存视图暂不支持估算成本查询",
				})
			: createRuntimeTrpcClient(null)
					.dailyWorkProgressStatistics.getTaskEstimatedCostDetail.query({
						workspaceId: workspace.workspaceId,
						taskId: found.task.id,
						...(typeof found.task.createdAt === "number"
							? { taskIncarnationCreatedAtEpochMs: found.task.createdAt }
							: {}),
						recentWindowMinutes: estimatedCostRequest.recentWindowMinutes,
					})
					.then((response) => ({
						estimatedCost: response.summary as unknown,
						...(response.status !== "ready" && response.unavailableReason
							? { estimatedCostUnavailableReason: response.unavailableReason }
							: {}),
					}))
					.catch((error: unknown) => ({
						estimatedCost: null as unknown,
						estimatedCostUnavailableReason: toErrorMessage(error),
					}))
		: Promise.resolve(null);
	const [
		workUnitRelationNeighborhood,
		taskCreationOriginResponse,
		hasOwnedBackgroundWorkWaiting,
		estimatedCostPayload,
	] = await Promise.all([
		workUnitRelationNeighborhoodRead,
		taskCreationOriginRead,
		resolveTaskHasOwnedBackgroundWorkWaitingForCli({
			runtimeClient,
			task: found.task,
			columnId: found.columnId,
			session: resolveMainTaskConversationSessionSummary(found.task, state.sessions),
			skipRemoteLookup: Boolean(lastReadBoardFallback || workspace.peerInstanceTarget),
		}),
		estimatedCostRead,
	]);

	return {
		ok: true,
		workspacePath: workspace.repoPath,
		...describePeerInstanceTargetForOutput(workspace.peerInstanceTarget ?? null),
		...(lastReadBoardFallback ? { lastReadBoardFallback } : {}),
		task: {
			...formatTaskRecord(state, found.task, found.columnId, null, hasOwnedBackgroundWorkWaiting),
			deployment: (await deploymentRead)(ref),
		},
		taskWorkspace: taskWorkspaceInfo,
		initialPromptStructure: readTaskInitialPromptStructure(found.task.prompt),
		...(found.task.independentTaskCreationProvenance
			? { independentTaskCreationProvenance: found.task.independentTaskCreationProvenance }
			: {}),
		...(includeSourceRequest
			? {
					sourceRequest:
						"sourceRequest" in taskCreationOriginResponse
							? (taskCreationOriginResponse.sourceRequest ?? null)
							: null,
				}
			: {}),
		...(estimatedCostPayload ? estimatedCostPayload : {}),
		taskCreationOrigin: {
			...taskCreationOriginResponse.taskCreationOrigin,
			owningKanbanInstance: taskCreationOriginResponse.owningKanbanInstance,
			readerPersistentKanbanInstanceId: taskCreationOriginResponse.readerPersistentKanbanInstanceId,
		},
		workUnitRelationNeighborhood,
	};
}

interface TaskCreateCommandInput {
	modelId?: string;
	cwd: string;
	title?: string;
	taskSubtitle?: string;
	taskDescription?: string;
	backlogTaskStartReadinessConditionsText?: string;
	prompt: string;
	projectPath?: string;
	baseRef?: string;
	startInPlanMode?: boolean;
	taskAgentPermissionMode?: RuntimeTaskAgentPermissionMode;
	agentId?: RuntimeAgentId;
	taskAgentSessionInitialization?: RuntimeTaskAgentSessionInitialization;
	parentSessionId?: string;
	worktreeMode?: RuntimeTaskWorktreeMode;
	prepFilePath?: string;
	/** 见 `--expect-resolved-settings-fingerprint`：不匹配就不建卡。 */
	expectResolvedSettingsFingerprint?: string;
}

// 在另一个实例的项目里建卡：有效设置由所属实例按它自己的仓库与配置解析，CLI 只把意图转过去。
// 指向本机文件或本机会话的选项在那台机器上没有意义，直接拒绝而不是悄悄丢掉。
async function createTaskOnPeerInstance(
	peerInstanceTarget: ActivePeerInstanceTaskTarget,
	input: TaskCreateCommandInput,
	options: { idempotencyKey?: string; preview: boolean },
): Promise<JsonRecord> {
	assertCreationPlanModeWasExplicitlySelected(input.startInPlanMode);
	if (input.startInPlanMode === undefined) throw new Error("--start-in-plan-mode 必须显式选择 true 或 false。");
	const optionsOnlyMeaningfulOnThisMachine = [
		[options.preview, "--preview"],
		[input.expectResolvedSettingsFingerprint, "--expect-resolved-settings-fingerprint"],
		[input.prepFilePath, "--prep-file-path"],
		[input.taskAgentSessionInitialization, "--agent-session-initialization-id"],
		[input.parentSessionId, "--parent-session-id"],
		[input.projectPath?.trim(), "--project-path"],
	]
		.filter(([value]) => Boolean(value))
		.map(([, optionName]) => optionName);
	if (optionsOnlyMeaningfulOnThisMachine.length > 0) {
		throw new Error(
			`这些选项指向本机的文件、会话或项目，不能用于在其他实例建卡：${optionsOnlyMeaningfulOnThisMachine.join("、")}。`,
		);
	}
	const client = createRuntimeTrpcClient(peerInstanceTarget.qualifiedWorkspaceId);
	const requested = {
		title: input.title,
		taskSubtitle: runtimeTaskSubtitleSchema.optional().parse(input.taskSubtitle) || undefined,
		taskDescription: input.taskDescription,
		backlogTaskStartReadinessConditionsText: input.backlogTaskStartReadinessConditionsText,
		prompt: input.prompt,
		baseRef: input.baseRef,
		startInPlanMode: input.startInPlanMode,
		taskAgentPermissionMode: input.taskAgentPermissionMode,
		agentId: input.agentId,
		worktreeMode: input.worktreeMode,
		modelId: input.modelId,
	};
	// 没给 --idempotency-key 时由 CLI 按「发起会话 + 目标项目 + 建卡内容」算一个：原样重跑同一条命令得到同一个键，
	// 回执丢失后重试不会建出两张卡，调用方不必自己保管键。要刻意建两张内容相同的卡时显式给不同的键。
	const explicitIdempotencyKey = options.idempotencyKey?.trim() || null;
	const idempotencyKey =
		explicitIdempotencyKey ??
		`cli-derived-${createHash("sha256")
			.update(
				JSON.stringify({
					callingKanbanTaskConversationSessionId: process.env[KANBAN_HOOK_TASK_ID_ENV] ?? null,
					callingWorkspaceId: process.env[KANBAN_HOOK_WORKSPACE_ID_ENV] ?? null,
					qualifiedWorkspaceId: peerInstanceTarget.qualifiedWorkspaceId,
					requested,
				}),
			)
			.digest("hex")
			.slice(0, 40)}`;
	const request = { idempotencyKey, requested };
	const deadline = createPeerInstanceCommandDeadline();
	const resultUnconfirmed = (detail: string) =>
		new Error(
			`这次建卡的结果未确认（${detail}）：所属实例「${peerInstanceTarget.owningInstance.displayName}」可能已经建好。` +
				(explicitIdempotencyKey
					? `用同一个 --idempotency-key ${idempotencyKey} 重试只会得到同一张卡。`
					: "原样重跑这条命令只会得到同一张卡。"),
		);
	const create = async (signal: AbortSignal | null) => {
		if (!signal) throw resultUnconfirmed("CLI 剩余时间不够再发一次请求");
		return await client.workspace.createBacklogTaskCardForPeerInstance.mutate(request, { signal });
	};
	// 所属实例按「grant + 幂等键」去重。结果不明时先按原键查（只读档即可：建卡后被降档也能对账），
	// 查到就是那张卡；确认没有才用同一个请求再发一次。确定性的失败（参数、权限、开关）直接报出，不重发。
	const findEarlierCreationWithSameKey = async () => {
		const statusSignal = deadline.signal();
		const status = statusSignal
			? await client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus
					.query({ idempotencyKey }, { signal: statusSignal })
					.catch(() => null)
			: null;
		if (!status) return null;
		return status.found
			? {
					found: true as const,
					response: {
						ok: true,
						createdByEarlierRequestWithSameIdempotencyKey: true,
						createdBacklogTaskCard: status.createdBacklogTaskCard,
						taskId: status.taskId,
						...(status.taskIncarnationCreatedAtEpochMs === null
							? {}
							: { taskIncarnationCreatedAtEpochMs: status.taskIncarnationCreatedAtEpochMs }),
					},
				}
			: { found: false as const };
	};
	let response: Awaited<ReturnType<typeof create>>;
	try {
		response = await create(deadline.signal());
	} catch (creationError) {
		// 被拒（例如上次回执丢失之后授权降成了只读）：只读档仍能按原键查，查到就是上次建好的那张卡。
		const refused = (creationError as { data?: { code?: unknown } | null } | null)?.data?.code === "FORBIDDEN";
		if (!refused && !isPeerInstanceWriteOutcomeUnconfirmed(creationError)) throw creationError;
		const earlier = await findEarlierCreationWithSameKey();
		if (earlier?.found) {
			response = earlier.response;
		} else if (refused) {
			throw creationError;
		} else if (earlier === null) {
			throw resultUnconfirmed(toErrorMessage(creationError));
		} else {
			try {
				response = await create(deadline.signal());
			} catch (resendError) {
				if (!isPeerInstanceWriteOutcomeUnconfirmed(resendError)) throw resendError;
				throw resultUnconfirmed(toErrorMessage(resendError));
			}
		}
	}
	if (!response.ok) {
		process.exitCode = 1;
		return {
			ok: false,
			taskCreated: false,
			error: response.error ?? "所属实例未受理这次建卡。",
			...(response.owningInstanceDoesNotAcceptNewTasks ? { owningInstanceDoesNotAcceptNewTasks: true } : {}),
			...(response.idempotencyConflict ? { idempotencyConflict: true } : {}),
			...describePeerInstanceTargetForOutput(peerInstanceTarget),
		};
	}
	const created = response.createdBacklogTaskCard ?? null;
	// 旧属主仍返回退役的默认值。只过滤展示字段，保留属主签发的原指纹。
	const settings = response.resolvedSettings;
	const resolvedSettings =
		settings && typeof settings === "object" && !Array.isArray(settings)
			? Object.fromEntries(
					Object.entries(settings).filter(([key]) => key !== "autoReviewEnabled" && key !== "autoReviewMode"),
				)
			: settings;
	return {
		ok: true,
		// 这个键此前已建过卡时，本次没有新建：taskCreated 如实为 false，返回的是当时那张卡。
		taskCreated: response.createdByEarlierRequestWithSameIdempotencyKey !== true,
		createdByEarlierRequestWithSameIdempotencyKey: response.createdByEarlierRequestWithSameIdempotencyKey === true,
		idempotencyKey,
		idempotencyKeyDerivedByCli: explicitIdempotencyKey === null,
		...describePeerInstanceTargetForOutput(peerInstanceTarget),
		...(resolvedSettings === undefined ? {} : { resolvedSettings }),
		...(response.resolvedSettingsFingerprint
			? { resolvedSettingsFingerprint: response.resolvedSettingsFingerprint }
			: {}),
		...(response.warnings ? { warnings: response.warnings, needsAttention: response.needsAttention === true } : {}),
		task: {
			id: response.taskId ?? created?.id ?? null,
			taskIncarnationCreatedAtEpochMs: response.taskIncarnationCreatedAtEpochMs ?? created?.createdAt ?? null,
			column: "backlog",
			stillExistsOnOwningInstanceBoard: created !== null,
			...(created
				? {
						title: created.title,
						taskSubtitle: created.taskSubtitle,
						prompt: created.prompt,
						baseRef: created.baseRef,
						startInPlanMode: created.startInPlanMode,
						taskAgentPermissionMode: created.taskAgentPermissionMode ?? DEFAULT_TASK_AGENT_PERMISSION_MODE,
						...(created.agentId ? { agentId: created.agentId } : {}),
						worktreeMode: created.worktreeMode ?? "branch",
					}
				: {}),
		},
	};
}

function toTaskCreateRequestedSettings(input: TaskCreateCommandInput): TaskCreateRequestedSettings {
	return {
		modelId: input.modelId,
		title: input.title,
		taskSubtitle: input.taskSubtitle,
		taskDescription: input.taskDescription,
		prompt: input.prompt,
		baseRef: input.baseRef,
		startInPlanMode: input.startInPlanMode,
		taskAgentPermissionMode: input.taskAgentPermissionMode,
		agentId: input.agentId,
		taskAgentSessionInitialization: input.taskAgentSessionInitialization,
		parentSessionId: input.parentSessionId,
		worktreeMode: input.worktreeMode,
		prepFilePath: input.prepFilePath,
	};
}

function assertTaskCreatePromptAllowedForResolvedSettings(
	input: TaskCreateCommandInput,
	effectiveAgentId: RuntimeAgentId,
): void {
	if (input.prompt.trim()) return;
	if (
		!doesTaskCardAllowEmptyPrompt({
			agentId: effectiveAgentId,
			taskAgentSessionInitialization: input.taskAgentSessionInitialization,
			parentSessionId: input.parentSessionId,
		})
	) {
		throw new Error(
			"task create requires --prompt unless --agent-session-initialization-id (or a valid Codex --parent-session-id UUID) is provided.",
		);
	}
}

/**
 * `--preview`：把「这条命令真跑起来会建出什么」算出来，**不建卡、不注册项目**。
 *
 * 预览只解析已有归属，不调用项目新增入口，也不走
 * `loadWorkspaceContext` 的 autoCreateIfMissing 路径（它会写工作区索引）。项目还没注册进 Kanban 时
 * 不报错，改成一条告警继续预览——那恰恰是最需要先看一眼的场景。它也不需要运行时服务器在跑。
 *
 * 唯一可能落盘的东西：`loadRuntimeConfig` 在**首次**运行时会 bootstrap 全局 `~/.cline/kanban/config.json`
 * （探测默认 agent 并写下）。那是任何一条 `kanban` 命令都会做的全局初始化，与本次预览要预览的东西
 * （看板、项目注册表、任务 worktree）无关，且幂等；不为它单造一条只读配置加载路径。
 */
async function previewTaskCreate(input: TaskCreateCommandInput): Promise<JsonRecord> {
	assertCreationPlanModeWasExplicitlySelected(input.startInPlanMode);
	const registeredWorkspace = await resolveRuntimeWorkspace(input.projectPath, input.cwd, {
		autoCreateIfMissing: false,
	}).catch(() => null);

	const workspaceRepoPath =
		registeredWorkspace?.repoPath ??
		(await resolveWorkspacePath(
			(input.projectPath ?? "").trim() ? resolveProjectInputPath(input.projectPath ?? "", input.cwd) : input.cwd,
		));
	// 未注册的项目没有看板可读，现有任务视为空——这正确：它一张卡都还没有。
	// 读看板而不是整份 state：后者会重跑一遍 detectGitRepositoryInfo，而 git 现状上面已经拿到了。
	const existingBoardColumns = registeredWorkspace
		? (await loadWorkspaceBoardById(registeredWorkspace.workspaceId)).columns
		: [];

	const effectiveSettings = await resolveTaskCreateEffectiveSettings({
		workspaceRepoPath,
		workspaceId: registeredWorkspace?.workspaceId ?? null,
		isProjectRegisteredInKanban: registeredWorkspace !== null,
		wasProjectPathExplicitlyRequested: (input.projectPath ?? "").trim().length > 0,
		repositoryGitInfo: registeredWorkspace?.git ?? (await detectGitRepositoryInfo(workspaceRepoPath)),
		existingBoardColumns,
		runtimeConfig: await loadRuntimeConfig(workspaceRepoPath),
		requested: toTaskCreateRequestedSettings(input),
	});
	assertTaskCreatePromptAllowedForResolvedSettings(input, effectiveSettings.resolvedSettings.effectiveAgentId.value);

	return {
		ok: true,
		preview: true,
		taskCreated: false,
		resolvedSettings: effectiveSettings.resolvedSettings,
		// resolvedSettings.baseRef.source 只分到「显式 / 记忆 / 从 git 状态推出」三档；具体是默认分支、
		// 当前分支还是分支列表第一条，差别足以改变调用方要不要干预，所以细分保留在这里。
		baseRefProvenance: effectiveSettings.baseRefResolution.provenance,
		resolvedSettingsFingerprint: effectiveSettings.resolvedSettingsFingerprint,
		warnings: effectiveSettings.warnings,
		needsAttention: effectiveSettings.needsAttention,
		// 预览拿不到 taskId，所以给不出确切的 worktree 路径；给出父目录 + 模式，足以判断「会不会动主 checkout」。
		taskWorkspaceParentDirectory: getTaskWorktreesHomePath(),
		notes: [
			"Nothing was created. Re-run without --preview to create the task.",
			"Pass --expect-resolved-settings-fingerprint <resolvedSettingsFingerprint> on the real create to fail closed if anything drifted in between.",
			"--base-ref is a one-shot override; it never changes the base ref remembered for this project.",
		],
	};
}

async function createTask(input: TaskCreateCommandInput): Promise<JsonRecord> {
	assertCreationPlanModeWasExplicitlySelected(input.startInPlanMode);
	// 复用这一次已经解析出来的 workspace context，而不是再走一趟 loadWorkspaceState：后者内部会重跑
	// detectGitRepositoryInfo（4 个以上同步 git 子进程），在建卡这条本就要跑一遍的路径上等于把 git
	// 探测的开销翻倍——机器一忙就是好几秒。看板另外单独读一次（纯文件读，不碰 git）。
	const workspace = await resolveRuntimeWorkspace(input.projectPath, input.cwd);
	const workspaceRepoPath = workspace.repoPath;
	const [runtimeConfig, boardBeforeCreate] = await Promise.all([
		loadRuntimeConfig(workspaceRepoPath),
		loadWorkspaceBoardById(workspace.workspaceId),
	]);
	const effectiveSettings = await resolveTaskCreateEffectiveSettings({
		workspaceRepoPath,
		workspaceId: workspace.workspaceId,
		isProjectRegisteredInKanban: true,
		wasProjectPathExplicitlyRequested: (input.projectPath ?? "").trim().length > 0,
		repositoryGitInfo: workspace.git,
		existingBoardColumns: boardBeforeCreate.columns,
		runtimeConfig,
		requested: toTaskCreateRequestedSettings(input),
	});
	assertTaskCreatePromptAllowedForResolvedSettings(input, effectiveSettings.resolvedSettings.effectiveAgentId.value);

	// 指纹校验排在运行时建卡调用之前，失败时不产生业务写入。
	const expectedFingerprint = (input.expectResolvedSettingsFingerprint ?? "").trim();
	if (expectedFingerprint && expectedFingerprint !== effectiveSettings.resolvedSettingsFingerprint) {
		// fail closed 必须同时体现在 JSON 与退出码上：调用方通常先看退出码再解析输出，只返回
		// `ok:false` 会让一次「没建成」在 shell 层面看起来和成功一模一样。
		process.exitCode = 1;
		return {
			ok: false,
			taskCreated: false,
			error:
				"Resolved task settings changed since the preview: expected fingerprint " +
				`${expectedFingerprint}, got ${effectiveSettings.resolvedSettingsFingerprint}. Nothing was created.`,
			resolvedSettings: effectiveSettings.resolvedSettings,
			baseRefProvenance: effectiveSettings.baseRefResolution.provenance,
			resolvedSettingsFingerprint: effectiveSettings.resolvedSettingsFingerprint,
			warnings: effectiveSettings.warnings,
			needsAttention: effectiveSettings.needsAttention,
		};
	}

	const workspaceId = await resolveRegisteredRuntimeWorkspaceId(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);

	const resolvedBaseRef = effectiveSettings.resolvedSettings.baseRef.value;
	if (!resolvedBaseRef) {
		throw new Error("Could not determine task base branch for this workspace.");
	}
	// effective settings 已在本进程解析完（指纹校验也已通过），runtime 只负责分配 task id 并落盘。
	const createMutation = await applyKanbanCliTaskBoardMutationThroughRuntime(runtimeClient, {
		kanbanCliTaskBoardMutationKind: "create_backlog_task_card",
		backlogTaskCardFieldValuesResolvedByKanbanCli: {
			resolvedStartupSettings: effectiveSettings.resolvedSettings,
			title: input.title,
			taskSubtitle: input.taskSubtitle,
			taskDescription: input.taskDescription,
			backlogTaskStartReadinessConditionsText: input.backlogTaskStartReadinessConditionsText,
			prompt: input.prompt,
			startInPlanMode: effectiveSettings.resolvedSettings.startInPlanMode.value,
			ompAgentSessionTransportForNewTasks: runtimeConfig.ompAgentSessionTransportForNewTasks,
			// --agent-id 省略时这张卡实际会跑工作区默认 agent；固化判据要看后者，否则
			// 「工作区默认是 omp」的新卡不落通道，之后改全局默认会反向改掉它。
			workspaceDefaultAgentIdForNewTasks: runtimeConfig.selectedAgentId,
			taskAgentPermissionMode: effectiveSettings.resolvedSettings.requestedTaskAgentPermissionMode.value,
			terminalAgentModelOverrideSettings:
				effectiveSettings.resolvedSettings.modelId.value &&
				["claude", "codex", "cursor", "kimi", "omp"].includes(
					effectiveSettings.resolvedSettings.effectiveAgentId.value,
				)
					? {
							agentId: effectiveSettings.resolvedSettings.effectiveAgentId.value as
								| "claude"
								| "codex"
								| "cursor"
								| "kimi"
								| "omp",
							modelId: effectiveSettings.resolvedSettings.modelId.value,
						}
					: undefined,
			agentId: input.agentId,
			taskAgentSessionInitialization: input.taskAgentSessionInitialization,
			baseRef: resolvedBaseRef,
			parentSessionId: input.parentSessionId,
			worktreeMode: input.worktreeMode,
			prepFilePath: input.prepFilePath,
		},
	});
	const created = createMutation.createdBacklogTaskCard;

	return {
		ok: true,
		taskCreated: true,
		// 「从不拦」的代价是偏差只能事后揭示，所以真实建卡的响应也带上这三样：调用方不必先跑一次
		// --preview 才能发现权限档是全放行、或 base ref 用的是这个项目记住的那条分支。
		resolvedSettings: effectiveSettings.resolvedSettings,
		baseRefProvenance: effectiveSettings.baseRefResolution.provenance,
		resolvedSettingsFingerprint: effectiveSettings.resolvedSettingsFingerprint,
		warnings: effectiveSettings.warnings,
		needsAttention: effectiveSettings.needsAttention,
		task: {
			id: created.id,
			column: "backlog",
			workspacePath: workspaceRepoPath,
			title: created.title,
			taskSubtitle: created.taskSubtitle,
			prompt: created.prompt,
			baseRef: created.baseRef,
			startInPlanMode: created.startInPlanMode,
			taskAgentPermissionMode: created.taskAgentPermissionMode ?? DEFAULT_TASK_AGENT_PERMISSION_MODE,
			...(created.agentId ? { agentId: created.agentId } : {}),
			...(created.taskAgentSessionInitialization
				? { taskAgentSessionInitialization: created.taskAgentSessionInitialization }
				: {}),
			...(created.parentSessionId ? { parentSessionId: created.parentSessionId } : {}),
			worktreeMode: created.worktreeMode ?? "branch",
			...(created.prepFilePath ? { prepFilePath: created.prepFilePath } : {}),
		},
	};
}

async function updateTaskCommand(input: {
	cwd: string;
	taskId: string;
	title?: string;
	taskSubtitle?: string;
	taskDescription?: string;
	backlogTaskStartReadinessConditionsText?: string;
	projectPath?: string;
	prompt?: string;
	baseRef?: string;
	startInPlanMode?: boolean;
	taskAgentPermissionMode?: RuntimeTaskAgentPermissionMode;
	agentId?: RuntimeAgentId | null;
	taskAgentSessionInitializationId?: string | null;
	taskAgentSessionInitializationMode?: RuntimeTaskAgentSessionInitializationReuseMode;
	parentSessionId?: string | null;
	worktreeMode?: RuntimeTaskWorktreeMode | null;
	prepFilePath?: string | null;
}): Promise<JsonRecord> {
	if (
		input.title === undefined &&
		input.taskSubtitle === undefined &&
		input.taskDescription === undefined &&
		input.backlogTaskStartReadinessConditionsText === undefined &&
		input.prompt === undefined &&
		input.baseRef === undefined &&
		input.startInPlanMode === undefined &&
		input.taskAgentPermissionMode === undefined &&
		input.agentId === undefined &&
		input.taskAgentSessionInitializationId === undefined &&
		input.taskAgentSessionInitializationMode === undefined &&
		input.parentSessionId === undefined &&
		input.worktreeMode === undefined &&
		input.prepFilePath === undefined
	) {
		throw new Error("task update requires at least one field to change.");
	}
	if (
		typeof input.taskAgentSessionInitializationId === "string" &&
		input.taskAgentSessionInitializationMode === undefined
	) {
		throw new Error(formatMissingAgentSessionInitializationModeError(input.agentId));
	}

	const {
		workspaceId,
		repoPath: workspaceRepoPath,
		peerInstanceTarget,
	} = await resolveRuntimeWorkspaceRequestTarget(input.projectPath, input.cwd);
	if (peerInstanceTarget) {
		// 这些值指向本机的文件或本机 agent 的原生会话，在所属实例上没有意义；清除（inherit）照常允许。
		const localOnlyValues = [
			[input.prepFilePath, "--prep-file-path"],
			[input.parentSessionId, "--parent-session-id"],
			[input.taskAgentSessionInitializationId, "--agent-session-initialization-id"],
		]
			.filter(([value]) => typeof value === "string")
			.map(([, optionName]) => optionName);
		if (localOnlyValues.length > 0) {
			throw new Error(
				`这些选项指向本机的文件或会话，不能用于其他实例上的任务：${localOnlyValues.join("、")}（清除用 inherit 仍可以）。`,
			);
		}
	}
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	// 只传原始输入：与卡片现值的合并在 runtime 的 board 锁内对最新卡片进行，CLI 这边不做读-改-写，
	// 否则两次读写之间别人的更新会被这次整卡回写抹掉。
	const updated = await runtimeClient.taskCardAction.updateTaskCardFieldValues.mutate({
		taskId: input.taskId,
		...expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget(),
		taskCardFieldUpdate: {
			taskCardFieldUpdateInputKind: "kanban_cli_task_update_command_raw_arguments",
			kanbanCliTaskCardFieldUpdateRawInput: {
				title: input.title,
				taskSubtitle: input.taskSubtitle,
				taskDescription: input.taskDescription,
				backlogTaskStartReadinessConditionsText: input.backlogTaskStartReadinessConditionsText,
				prompt: input.prompt,
				baseRef: input.baseRef,
				startInPlanMode: input.startInPlanMode,
				taskAgentPermissionMode: input.taskAgentPermissionMode,
				agentId: input.agentId,
				taskAgentSessionInitializationId: input.taskAgentSessionInitializationId,
				taskAgentSessionInitializationMode: input.taskAgentSessionInitializationMode,
				parentSessionId: input.parentSessionId,
				worktreeMode: input.worktreeMode,
				prepFilePath: input.prepFilePath,
			},
		},
	});
	const updatedTaskCardSnapshot = updated.taskCardSnapshotAfterAction;

	return {
		ok: true,
		task: formatTaskRecordWithSessionSummary(
			updatedTaskCardSnapshot.taskCard,
			updatedTaskCardSnapshot.boardColumnIdContainingTaskCard,
			updatedTaskCardSnapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile,
		),
		workspacePath: workspaceRepoPath,
	};
}

async function startTask(input: {
	cwd: string;
	taskId: string;
	projectPath?: string;
	overrideUnmetBacklogStartConditionsOperationId?: string;
	overrideUnmetBacklogStartConditionsReason?: string;
	discardPriorConversation?: boolean;
}): Promise<JsonRecord> {
	const { workspaceId, repoPath: workspaceRepoPath } = await resolveRuntimeWorkspaceRequestTarget(
		input.projectPath,
		input.cwd,
	);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	// runtime 一次做完：只收 backlog / in_progress 的卡 → 先移列到 in_progress → ensure worktree → 起会话
	// （会话已在 agent 回合就不重复起）。卡不存在 / 所在列不允许时 runtime 抛错，原文案与迁移前 CLI 本地报错一致。
	if (
		Boolean(input.overrideUnmetBacklogStartConditionsOperationId) !==
		Boolean(input.overrideUnmetBacklogStartConditionsReason?.trim())
	)
		throw new Error("覆盖条件须同时提供当前复核操作 ID 与原因。");
	const started = await runtimeClient.taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress.mutate({
		taskId: input.taskId,
		...expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget(),
		// 只在显式要求时才发：较旧的所属实例不认识这个字段。
		...(input.discardPriorConversation ? { discardPriorAgentConversationAndStartFresh: true as const } : {}),
		overrideUnmetBacklogTaskStartConditions: input.overrideUnmetBacklogStartConditionsOperationId
			? {
					operationId: input.overrideUnmetBacklogStartConditionsOperationId,
					reason: input.overrideUnmetBacklogStartConditionsReason ?? "",
				}
			: undefined,
	});
	if (started.agentSessionStartOutcome === "backlog_task_start_readiness_review_pending") {
		const snapshot = started.taskCardSnapshotAfterAction;
		const liveMainSession = snapshot.taskSessionSummaryLiveInRuntimeProcessMemory;
		const isLiveOrStarting = Boolean(
			liveMainSession && ["live", "starting", "retrying"].includes(resolveSessionFacets(liveMainSession).liveness),
		);
		const readinessReview = snapshot.taskCard.backlogTaskStartReadinessReview;
		const message = started.agentSessionStartFailureMessage ?? readinessReview?.summary ?? "启动前复核尚未通过。";
		const isStaleWaitingForEvidenceWithoutLiveLaunch =
			snapshot.boardColumnIdContainingTaskCard !== "backlog" &&
			!snapshot.taskCard.taskShelvingState?.isShelved &&
			!isLiveOrStarting &&
			!snapshot.taskCard.mainTaskConversationSessionId &&
			(readinessReview === undefined || readinessReview.phase === "waiting_for_evidence");
		const nextAction = isStaleWaitingForEvidenceWithoutLiveLaunch
			? `若已确认原启动未实际执行且无原生会话可续接，可用 \`${describeTaskCliCommandForSameTarget("start", input.taskId, input.projectPath)} --discard-prior-conversation\` 以 Initial Prompt 全新开局${
					snapshot.boardColumnIdContainingTaskCard === "in_progress"
						? ""
						: "（start 只在 In Progress 列执行，请先在界面把任务移回 In Progress，再执行该命令或在终端提示条点「用原 prompt 全新开局」）"
				}。`
			: undefined;
		return {
			ok: true,
			started: false,
			startRequested: true,
			reason: "backlog_task_start_readiness_review_pending",
			reviewNotice,
			message,
			...(nextAction ? { next_action: nextAction } : {}),
			task: formatTaskRecordWithSessionSummary(
				snapshot.taskCard,
				snapshot.boardColumnIdContainingTaskCard,
				snapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile,
			),
			readinessReview,
		};
	}
	// in_progress 卡已有既往对话：runtime 拒绝以 Initial Prompt 全新开局。以失败退出，带上续接命令。
	if (started.agentSessionStartOutcome === "agent_session_has_prior_conversation_so_fresh_start_was_refused")
		return {
			ok: false,
			started: false,
			reason: "agent_session_has_prior_conversation",
			error: started.agentSessionStartFailureMessage,
			next_action: describeTaskCliCommandForSameTarget("resume", input.taskId, input.projectPath),
			task: formatTaskRecordWithSessionSummary(
				started.taskCardSnapshotAfterAction.taskCard,
				started.taskCardSnapshotAfterAction.boardColumnIdContainingTaskCard,
				started.taskCardSnapshotAfterAction.taskSessionSummaryPersistedInWorkspaceSessionsFile,
			),
		};
	// 执行期失败时卡已留在 in_progress（backlog 单向）；命令照旧以失败退出，带回 runtime 给的原因。
	if (
		started.agentSessionStartOutcome === "task_worktree_ensure_failed" ||
		started.agentSessionStartOutcome === "agent_session_start_failed"
	) {
		throw new Error(
			started.agentSessionStartFailureMessage ??
				(started.agentSessionStartOutcome === "task_worktree_ensure_failed"
					? "Could not ensure task worktree."
					: "Could not start task session."),
		);
	}
	const startedTaskCard = started.taskCardSnapshotAfterAction.taskCard;
	const startedTaskColumn = started.taskCardSnapshotAfterAction.boardColumnIdContainingTaskCard;
	const startedTaskRecord = {
		id: startedTaskCard.id,
		prompt: startedTaskCard.prompt,
		column: startedTaskColumn,
		workspacePath: workspaceRepoPath,
	};

	if (!started.taskCardWasMovedIntoInProgressColumnByThisAction) {
		// 「已跳过」也用于开启复核核对到原启动已发生、而会话此刻不在跑的情形（例如 runtime 重启后）：
		// 按快照里的内存摘要如实说，并指向续接，不说「正在工作」。
		const liveMainSession = started.taskCardSnapshotAfterAction.taskSessionSummaryLiveInRuntimeProcessMemory;
		const skippedWhileAgentNotWorking =
			started.agentSessionStartOutcome === "agent_session_already_in_agent_turn_so_start_was_skipped" &&
			!(liveMainSession && resolveSessionFacets(liveMainSession).turnOwner === "agent");
		if (skippedWhileAgentNotWorking)
			return {
				ok: true,
				message: `Task "${input.taskId}" was already started (its original start is confirmed) and its agent is not working now; nothing was started.`,
				next_action: describeTaskCliCommandForSameTarget("resume", input.taskId, input.projectPath),
				task: startedTaskRecord,
			};
		const columnStatusLabel =
			startedTaskColumn === "in_progress" ? "already in progress" : `in "${startedTaskColumn}"`;
		return {
			ok: true,
			message:
				started.agentSessionStartOutcome === "agent_session_already_in_agent_turn_so_start_was_skipped"
					? `Task "${input.taskId}" is ${columnStatusLabel} and its agent is working; nothing was started.`
					: input.discardPriorConversation
						? `Task "${input.taskId}" was ${columnStatusLabel}; a fresh session was started with its Initial Prompt (any prior conversation was not resumed).`
						: `Task "${input.taskId}" was ${columnStatusLabel}; its never-launched session was started.`,
			task: startedTaskRecord,
		};
	}

	return {
		ok: true,
		task: startedTaskRecord,
	};
}

// next_action 里给出的同目标命令：保留调用方给的项目路径；跨实例目标改用全局 --instance / --project（实例用 ID，
// 名称可能重名），照抄不会落到本机的同号卡上。
export function describeTaskCliCommandForSameTarget(
	subcommand: "start" | "resume",
	taskId: string,
	projectPath: string | undefined,
): string {
	const peerTarget = getActivePeerInstanceTaskTarget();
	if (peerTarget)
		return `kanban task --instance ${peerTarget.owningInstance.persistentKanbanInstanceId} --project ${JSON.stringify(peerTarget.workspaceIdOnOwningInstance)}${
			peerTarget.expectedTaskIncarnationCreatedAtEpochMs != null
				? ` --expect-task-incarnation ${peerTarget.expectedTaskIncarnationCreatedAtEpochMs}`
				: ""
		} ${subcommand} --task-id ${taskId}`;
	return `kanban task ${subcommand} --task-id ${taskId}${projectPath ? ` --project-path ${JSON.stringify(projectPath)}` : ""}`;
}

// 与界面 Restart this agent session 相同：按记录的原生会话续接主会话，不重投 Initial Prompt、不移列。
async function resumeTask(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const { workspaceId } = await resolveRuntimeWorkspaceRequestTarget(input.projectPath, input.cwd);
	const resumed = await createRuntimeTrpcClient(
		workspaceId,
	).taskCardAction.resumeTaskCardMainAgentSessionWithoutResendingPrompt.mutate({
		taskId: input.taskId,
		...expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget(),
	});
	const snapshot = resumed.taskCardSnapshotAfterAction;
	const task = formatTaskRecordWithSessionSummary(
		snapshot.taskCard,
		snapshot.boardColumnIdContainingTaskCard,
		resumed.resumedAgentSessionSummary ??
			snapshot.taskSessionSummaryLiveInRuntimeProcessMemory ??
			snapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile,
	);
	const common = {
		outcome: resumed.mainAgentSessionResumeOutcome,
		resumed_native_session_id: resumed.resumedNativeConversationSessionId,
		...(resumed.ensuredTaskWorktreeWarningMessage
			? { worktree_warning: resumed.ensuredTaskWorktreeWarningMessage }
			: {}),
		task,
	};
	switch (resumed.mainAgentSessionResumeOutcome) {
		case "agent_session_resumed":
			return { ok: true, resumed: true, ...common };
		case "agent_session_already_running":
			return {
				ok: true,
				resumed: false,
				message: `Task "${input.taskId}" main agent session is already running; nothing was restarted.`,
				...common,
			};
		case "no_prior_agent_conversation_to_resume":
			return {
				ok: false,
				resumed: false,
				error: resumed.mainAgentSessionResumeFailureMessage,
				next_action: describeTaskCliCommandForSameTarget("start", input.taskId, input.projectPath),
				...common,
			};
		case "agent_session_explicitly_stopped_by_user":
			return {
				ok: false,
				resumed: false,
				error: resumed.mainAgentSessionResumeFailureMessage,
				next_action: "请用户在界面打开该任务并重新启动会话；程序化续接不越过显式 Stop。",
				...common,
			};
		case "task_worktree_ensure_failed":
			return { ok: false, resumed: false, error: resumed.mainAgentSessionResumeFailureMessage, ...common };
		case "agent_session_resume_failed":
			return {
				ok: false,
				resumed: false,
				error: resumed.mainAgentSessionResumeFailureMessage,
				next_action: snapshot.taskCard.mainTaskConversationSessionId
					? `先按 error 排查（例如转录是否还在、终端里的报错）。这张卡交接过主会话（当前主会话 ${snapshot.taskCard.mainTaskConversationSessionId}），--discard-prior-conversation 不能替换它；确认旧对话无法续接时，请用户在界面处理该会话。`
					: `先按 error 排查（例如转录是否还在、终端里的报错）。确认旧对话无法续接、且用户同意放弃它时，才用 \`${describeTaskCliCommandForSameTarget("start", input.taskId, input.projectPath)} --discard-prior-conversation\` 以 Initial Prompt 全新开局（旧对话的上下文不会带过去）${
							snapshot.boardColumnIdContainingTaskCard === "in_progress"
								? ""
								: "；start 只在 In Progress 列执行，卡现在不在那里，需要用户先在界面把它移回 In Progress"
						}。`,
				...common,
			};
	}
}

// 「park」：标记一个已 dispatch 后台工作、正等其完成的 in-progress 终端 agent 任务，使它结束本轮发出的裸 Stop
// 不再被误判为「等用户审查」而误发通知。供外部编排（RVF / 自研 Kanban）在让 agent 结束这一轮**之前** await。
async function parkTask(input: {
	cwd: string;
	taskId: string;
	label?: string;
	projectPath?: string;
}): Promise<JsonRecord> {
	const workspace = await resolveRuntimeWorkspace(input.projectPath, input.cwd, {
		autoCreateIfMissing: false,
	});
	const runtimeClient = createRuntimeTrpcClient(workspace.workspaceId);
	const label = input.label?.trim() || undefined;
	const response = await runtimeClient.runtime.parkTaskAwaitingDispatchedBackgroundWork.mutate({
		taskId: input.taskId,
		...(label ? { label } : {}),
	});
	if (!response.ok) {
		throw new Error(response.error ?? `Could not park task "${input.taskId}".`);
	}
	return {
		ok: true,
		workspacePath: workspace.repoPath,
		taskId: input.taskId,
		parked: true,
		...(label ? { label } : {}),
	};
}

// 「unpark」：显式清 park（兜底，供不走 followup 的恢复路径）。幂等——未 parked 也成功返回。
async function unparkTask(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const workspace = await resolveRuntimeWorkspace(input.projectPath, input.cwd, {
		autoCreateIfMissing: false,
	});
	const runtimeClient = createRuntimeTrpcClient(workspace.workspaceId);
	const response = await runtimeClient.runtime.unparkTaskAwaitingDispatchedBackgroundWork.mutate({
		taskId: input.taskId,
	});
	if (!response.ok) {
		throw new Error(response.error ?? `Could not unpark task "${input.taskId}".`);
	}
	return {
		ok: true,
		workspacePath: workspace.repoPath,
		taskId: input.taskId,
		parked: false,
	};
}

// 「is-parked」：查询某任务当前是否 parked（源自运行时内存 getSummary 的 sidecar）。RVF stop-hook 先查 Kanban、
// 查询出错才回落旧文件启发式，Kanban 在分歧时权威。
async function isTaskParkedCommand(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const workspace = await resolveRuntimeWorkspace(input.projectPath, input.cwd, {
		autoCreateIfMissing: false,
	});
	const runtimeClient = createRuntimeTrpcClient(workspace.workspaceId);
	const response = await runtimeClient.runtime.isTaskParkedAwaitingDispatchedBackgroundWork.query({
		taskId: input.taskId,
	});
	if (!response.ok) {
		throw new Error(response.error ?? `Could not query park state for task "${input.taskId}".`);
	}
	return {
		ok: true,
		workspacePath: workspace.repoPath,
		taskId: input.taskId,
		parked: response.parked,
		label: response.label,
		sinceMs: response.sinceMs,
	};
}

interface TaskClosureCliOptions {
	outcome?: string;
	reason?: string;
	authorizationSource?: string;
	successorWorkspaceId?: string;
	successorTaskId?: string;
	evidence?: string[];
	acceptedDeliverablesFile?: string;
	preservePath?: string[];
	requestId?: string;
	correctExisting?: boolean;
}
export function resolveClosureSuccessorWorkspaceIdForTarget(
	rawSuccessorWorkspaceId: string | undefined,
	targetWorkspaceId: string,
	peerInstanceTarget: ActivePeerInstanceTaskTarget | null,
): string {
	const trimmed = rawSuccessorWorkspaceId?.trim();
	if (!trimmed) return targetWorkspaceId;
	if (!peerInstanceTarget) {
		if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(trimmed)) {
			throw new Error("本机任务结案的 --successor-workspace-id 不能指向其他设备上的项目。");
		}
		return trimmed;
	}
	const owningInstanceId = peerInstanceTarget.owningInstance.persistentKanbanInstanceId;
	if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(trimmed)) {
		const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(trimmed);
		if (!parsed || parsed.persistentKanbanInstanceId !== owningInstanceId) {
			throw new Error(
				`跨实例结案时，--successor-workspace-id 必须属于同一个所属实例「${peerInstanceTarget.owningInstance.displayName}」。`,
			);
		}
		return trimmed;
	}
	return buildPeerKanbanInstanceQualifiedWorkspaceId({
		persistentKanbanInstanceId: owningInstanceId,
		workspaceId: trimmed,
	});
}

async function resolveTaskClosureCliRequest(
	options: TaskClosureCliOptions | undefined,
	workspaceId: string,
	peerInstanceTarget: ActivePeerInstanceTaskTarget | null,
): Promise<TaskClosureRequest | undefined> {
	if (
		!options ||
		![
			options.outcome,
			options.reason,
			options.authorizationSource,
			options.successorWorkspaceId,
			options.successorTaskId,
			options.evidence?.length,
			options.acceptedDeliverablesFile,
			options.preservePath?.length,
			options.requestId,
			options.correctExisting,
		].some(Boolean)
	)
		return undefined;
	if (peerInstanceTarget && options.preservePath?.length) {
		throw new Error(
			"跨实例 kanban task trash 不支持 --preserve-path（任务目录内相对路径仅能在所属实例上核实与保全）；如需额外保全 ignored 文件请在所属实例上执行。",
		);
	}
	if (options.successorWorkspaceId && !options.successorTaskId)
		throw new Error("指定承接工作区时必须同时提供 --successor-task-id。");
	let successorTask: TaskClosureRequest["details"]["successorTask"];
	if (options.successorTaskId) {
		const targetWorkspaceId = resolveClosureSuccessorWorkspaceIdForTarget(
			options.successorWorkspaceId,
			workspaceId,
			peerInstanceTarget,
		);
		const target = await createRuntimeTrpcClient(targetWorkspaceId).taskCardAction.readTaskCardWithBoardColumn.query({
			taskId: options.successorTaskId,
		});
		if (target.taskCardLookupOutcome !== "task_card_found_on_workspace_board") throw new Error("承接任务不存在。");
		successorTask = {
			workspaceId: targetWorkspaceId,
			taskId: target.taskCardSnapshot.taskCard.id,
			taskIncarnationCreatedAtEpochMs: target.taskCardSnapshot.taskCard.createdAt,
		};
	}
	return taskClosureRequestSchema.parse({
		closureRequestId: options.requestId ?? randomUUID(),
		details: {
			outcome: options.outcome ?? "closure_outcome_unspecified",
			reason: options.reason,
			authorizationSource: options.authorizationSource,
			successorTask,
			evidence: options.evidence ?? [],
			acceptedDeliverables: options.acceptedDeliverablesFile
				? JSON.parse(await readFile(options.acceptedDeliverablesFile, "utf8"))
				: [],
		},
		selectedArtifactRelativePaths: options.preservePath ?? [],
	});
}

interface TrashTaskExecutionResult {
	task: JsonRecord;
	taskId: string;
	previousColumnId: ListTaskColumn;
	worktreeDeleted: boolean;
	worktreeDeleteError?: string;
	alreadyInTrash: boolean;
}

function toTrashTaskExecutionResult(
	taskId: string,
	movedIntoDone: RuntimeTaskCardActionMoveIntoDoneResponse,
): TrashTaskExecutionResult {
	const movedTaskCardSnapshot = movedIntoDone.taskCardSnapshotAfterAction;
	return {
		task: formatTaskRecordWithSessionSummary(
			movedTaskCardSnapshot.taskCard,
			"trash",
			movedTaskCardSnapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile,
		),
		taskId,
		previousColumnId: movedIntoDone.boardColumnIdOfTaskCardBeforeAction,
		worktreeDeleted: movedIntoDone.taskWorktreeDeletionResult?.taskWorktreeWasRemoved ?? false,
		worktreeDeleteError: movedIntoDone.taskWorktreeDeletionResult?.taskWorktreeDeletionErrorMessage ?? undefined,
		alreadyInTrash: movedIntoDone.taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan,
	};
}

// 移入 Done 的整条副作用链（Post-Deploy Verification 门禁 → 移列 → 停 agent 会话与详情 shell 终端 → 删 worktree）都在 runtime 的
// taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree 里执行；CLI 只把响应摊成旧 JSON 字段。
// 受门禁的任务有未勾核对项而没给原因时 runtime 拒绝（PRECONDITION_FAILED + 机读前缀），这里转成可读的拒绝而不是整条命令失败。
type TrashTaskByIdOutcome =
	| { trashTaskByIdOutcomeKind: "moved_into_done_or_already_done"; trashed: TrashTaskExecutionResult }
	| {
			trashTaskByIdOutcomeKind: "rejected_by_post_deploy_verification_done_entry_gate";
			taskId: string;
			postDeployVerificationDoneEntryGateRejectionMessage: string;
	  };

async function trashTaskById(input: {
	taskId: string;
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>;
	postDeployVerificationDoneEntryClosure: RuntimePostDeployVerificationDoneEntryClosureRequest | undefined;
	closure?: TaskClosureRequest;
	expectedTaskIncarnationCreatedAtEpochMs?: number;
}): Promise<TrashTaskByIdOutcome> {
	try {
		const movedIntoDone =
			await input.runtimeClient.taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree.mutate({
				taskId: input.taskId,
				closure: input.closure,
				...(input.expectedTaskIncarnationCreatedAtEpochMs !== undefined
					? { expectedTaskIncarnationCreatedAtEpochMs: input.expectedTaskIncarnationCreatedAtEpochMs }
					: {}),
				...(input.postDeployVerificationDoneEntryClosure
					? { postDeployVerificationDoneEntryClosure: input.postDeployVerificationDoneEntryClosure }
					: {}),
			});
		return {
			trashTaskByIdOutcomeKind: "moved_into_done_or_already_done",
			trashed: toTrashTaskExecutionResult(input.taskId, movedIntoDone),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (
			!message.includes(
				POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX,
			)
		) {
			throw error;
		}
		return {
			trashTaskByIdOutcomeKind: "rejected_by_post_deploy_verification_done_entry_gate",
			taskId: input.taskId,
			postDeployVerificationDoneEntryGateRejectionMessage: `${message
				.slice(
					message.indexOf(
						POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX,
					) +
						POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX.length,
				)
				.trim()} Re-run with --closure-reason-for-all-unchecked-items <code> [--closure-reason-text <text>] or --closure-reasons-file <path>.`,
		};
	}
}

async function trashTask(input: {
	cwd: string;
	taskId?: string;
	column?: ListTaskColumn;
	projectPath?: string;
	postDeployVerificationDoneEntryClosure: RuntimePostDeployVerificationDoneEntryClosureRequest | undefined;
	closureOptions?: TaskClosureCliOptions;
}): Promise<JsonRecord> {
	const target = resolveTaskCommandTarget(input, "task done");
	const peerInstanceTarget = getActivePeerInstanceTaskTarget();
	let workspaceRepoPath: string;
	let workspaceId: string;
	if (peerInstanceTarget) {
		if (input.projectPath?.trim()) {
			throw new Error("--project-path 指本机项目，不能与 --instance 一起使用。");
		}
		if (target.kind !== "task") {
			throw new Error(
				"跨实例 kanban task trash / done / close 只支持按 --task-id 结案单张卡，不支持 --column 整列结案。",
			);
		}
		if (input.closureOptions?.correctExisting) {
			throw new Error("跨实例 kanban task trash / done / close 暂不支持 --correct-existing；请在所属实例上执行。");
		}
		workspaceId = peerInstanceTarget.qualifiedWorkspaceId;
		workspaceRepoPath = peerInstanceTarget.workspaceLabel;
	} else {
		workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
		workspaceId = await resolveRegisteredRuntimeWorkspaceId(workspaceRepoPath);
	}
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	const closure = await resolveTaskClosureCliRequest(input.closureOptions, workspaceId, peerInstanceTarget);
	if (input.closureOptions?.correctExisting) {
		if (target.kind !== "task" || !closure) throw new Error("补记或更正结果必须指定单个 --task-id。");
		const current = await runtimeClient.taskCardAction.readTaskCardWithBoardColumn.query({ taskId: target.taskId });
		if (current.taskCardLookupOutcome !== "task_card_found_on_workspace_board") throw new Error("任务不存在。");
		const card = current.taskCardSnapshot.taskCard;
		const record = await runtimeClient.taskCardAction.correctTaskClosureOutcome.mutate({
			taskId: target.taskId,
			expectedTaskIncarnationCreatedAtEpochMs: card.createdAt,
			expectedPreviousClosureRequestId: card.taskClosureSummary?.closureRequestId ?? null,
			closure,
		});
		return { ok: true, closureRecord: record, workspacePath: workspaceRepoPath };
	}

	if (target.kind === "task") {
		const outcome = await trashTaskById({
			taskId: target.taskId,
			runtimeClient,
			postDeployVerificationDoneEntryClosure: input.postDeployVerificationDoneEntryClosure,
			closure,
			...expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget(),
		});
		if (outcome.trashTaskByIdOutcomeKind === "rejected_by_post_deploy_verification_done_entry_gate") {
			return {
				ok: false,
				error: outcome.postDeployVerificationDoneEntryGateRejectionMessage,
				rejectedByPostDeployVerificationDoneEntryGate: true,
				workspacePath: workspaceRepoPath,
				...describePeerInstanceTargetForOutput(peerInstanceTarget),
			};
		}
		const trashed = outcome.trashed;
		if (trashed.alreadyInTrash) {
			return {
				ok: true,
				message: `Task "${target.taskId}" is already done.`,
				task: trashed.task,
				workspacePath: workspaceRepoPath,
				...describePeerInstanceTargetForOutput(peerInstanceTarget),
			};
		}
		return {
			ok: true,
			task: trashed.task,
			workspacePath: workspaceRepoPath,
			worktreeDeleted: trashed.worktreeDeleted,
			worktreeDeleteError: trashed.worktreeDeleteError,
			...describePeerInstanceTargetForOutput(peerInstanceTarget),
		};
	}

	const initialState = await runtimeClient.workspace.getState.query();
	const targetTasks = findTasksInColumn(initialState, target.column);
	if (targetTasks.length === 0) {
		return {
			ok: true,
			column: target.column,
			workspacePath: workspaceRepoPath,
			trashedTasks: [],
			alreadyTrashedTasks: [],
			worktreeCleanup: [],
			rejectedByPostDeployVerificationDoneEntryGate: [],
			count: 0,
		};
	}

	const results: TrashTaskExecutionResult[] = [];
	const rejectedByPostDeployVerificationDoneEntryGate: Array<{ taskId: string; error: string }> = [];
	for (const { task } of targetTasks) {
		const outcome = await trashTaskById({
			taskId: task.id,
			runtimeClient,
			postDeployVerificationDoneEntryClosure: input.postDeployVerificationDoneEntryClosure,
			closure,
		});
		if (outcome.trashTaskByIdOutcomeKind === "rejected_by_post_deploy_verification_done_entry_gate") {
			rejectedByPostDeployVerificationDoneEntryGate.push({
				taskId: outcome.taskId,
				error: outcome.postDeployVerificationDoneEntryGateRejectionMessage,
			});
			continue;
		}
		results.push(outcome.trashed);
	}

	const trashedTasks = results.filter((result) => !result.alreadyInTrash);
	const alreadyTrashedTasks = results.filter((result) => result.alreadyInTrash);

	return {
		ok: rejectedByPostDeployVerificationDoneEntryGate.length === 0,
		column: target.column,
		workspacePath: workspaceRepoPath,
		trashedTasks: trashedTasks.map((result) => result.task),
		alreadyTrashedTasks: alreadyTrashedTasks.map((result) => result.task),
		worktreeCleanup: trashedTasks.map((result) => ({
			taskId: result.taskId,
			removed: result.worktreeDeleted,
			error: result.worktreeDeleteError,
		})),
		rejectedByPostDeployVerificationDoneEntryGate,
		count: trashedTasks.length,
	};
}

export function maybeFormatPeerInstanceDeleteUnsupportedError(
	error: unknown,
	owningInstanceDisplayName: string,
): Error | null {
	const code = (error as { data?: { code?: unknown } | null } | null)?.data?.code;
	const rawMessage = (error as { message?: unknown } | null)?.message;
	const message = typeof rawMessage === "string" && rawMessage.trim().length > 0 ? rawMessage : toErrorMessage(error);
	if (code === "FORBIDDEN" && message.includes("这个操作不对其他实例开放")) {
		return new Error(
			`所属实例「${owningInstanceDisplayName}」拒绝了跨实例永久删除（${message}）。该所属实例可能仍在运行不支持跨实例单卡删除的旧版本，请先升级所属实例后再试，或直接在所属实例上执行。`,
			{ cause: error },
		);
	}
	return null;
}

async function deleteTaskCommand(input: {
	cwd: string;
	taskId?: string;
	column?: ListTaskColumn;
	projectPath?: string;
}): Promise<JsonRecord> {
	const target = resolveTaskCommandTarget(input, "task delete");
	const peerInstanceTarget = getActivePeerInstanceTaskTarget();
	let workspaceRepoPath: string;
	let workspaceId: string;
	let expectedTaskIncarnationCreatedAtEpochMsByTaskId: Record<string, number> | undefined;
	if (peerInstanceTarget) {
		if (input.projectPath?.trim()) {
			throw new Error("--project-path 指本机项目，不能与 --instance 一起使用。");
		}
		if (target.kind !== "task") {
			throw new Error("跨实例 kanban task delete 只支持按 --task-id 删单张卡，不支持 --column 整列清空。");
		}
		if (peerInstanceTarget.expectedTaskIncarnationCreatedAtEpochMs === null) {
			throw new Error(
				"跨实例 kanban task delete 必须提供 --expect-task-incarnation <createdAt> 核对创建代次（见 kanban task get --instance … 输出的 task.createdAt）。",
			);
		}
		workspaceId = peerInstanceTarget.qualifiedWorkspaceId;
		workspaceRepoPath = peerInstanceTarget.workspaceLabel;
		expectedTaskIncarnationCreatedAtEpochMsByTaskId = {
			[target.taskId]: peerInstanceTarget.expectedTaskIncarnationCreatedAtEpochMs,
		};
	} else {
		workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
		workspaceId = await resolveRegisteredRuntimeWorkspaceId(workspaceRepoPath);
	}
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	// 整条收尾链（board 删卡 → 清编辑草稿 → 清排队 prompt → 停会话 → 删 worktree → 最后批删 turn checkpoint ref）
	// 都在 runtime 的 taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup 里按这个顺序执行。
	let deleted: Awaited<
		ReturnType<typeof runtimeClient.taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup.mutate>
	>;
	try {
		deleted = await runtimeClient.taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup.mutate({
			...(expectedTaskIncarnationCreatedAtEpochMsByTaskId
				? { expectedTaskIncarnationCreatedAtEpochMsByTaskId }
				: {}),
			permanentlyDeletedTaskCardSelection:
				target.kind === "task"
					? {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: [target.taskId],
						}
					: {
							permanentlyDeletedTaskCardSelectionKind: "every_task_card_in_board_column",
							selectedBoardColumnId: target.column,
						},
		});
	} catch (error) {
		if (peerInstanceTarget) {
			const upgradeHintError = maybeFormatPeerInstanceDeleteUnsupportedError(
				error,
				peerInstanceTarget.owningInstance.displayName,
			);
			if (upgradeHintError) throw upgradeHintError;
		}
		throw error;
	}
	const permanentlyDeletedTaskCards = deleted.permanentlyDeletedTaskCards;

	if (permanentlyDeletedTaskCards.length === 0) {
		return {
			ok: true,
			workspacePath: workspaceRepoPath,
			...describePeerInstanceTargetForOutput(peerInstanceTarget),
			column: target.kind === "column" ? target.column : null,
			deletedTasks: [],
			count: 0,
		};
	}

	return {
		ok: true,
		workspacePath: workspaceRepoPath,
		...describePeerInstanceTargetForOutput(peerInstanceTarget),
		column: target.kind === "column" ? target.column : null,
		deletedTasks: permanentlyDeletedTaskCards.map(
			({
				deletedTaskCard,
				boardColumnIdOfDeletedTaskCardBeforeDeletion,
				taskSessionSummaryPersistedInWorkspaceSessionsFileBeforeDeletion,
			}) =>
				formatTaskRecordWithSessionSummary(
					deletedTaskCard,
					boardColumnIdOfDeletedTaskCardBeforeDeletion,
					taskSessionSummaryPersistedInWorkspaceSessionsFileBeforeDeletion,
				),
		),
		count: permanentlyDeletedTaskCards.length,
		worktreeCleanup: permanentlyDeletedTaskCards.map(({ deletedTaskCard, taskWorktreeDeletionResult }) => ({
			taskId: deletedTaskCard.id,
			removed: taskWorktreeDeletionResult.taskWorktreeWasRemoved,
			error: taskWorktreeDeletionResult.taskWorktreeDeletionErrorMessage ?? undefined,
		})),
	};
}

// 注入账本的读写全部下沉到 src/core/task-message-injection-ledger.ts —— CLI 与 runtime 必须共用
// 同一份真相与同一把跨进程锁，否则 runtime 就无法在 CLI 退出后把 pending 改写成终态。

interface TaskMessageCommandResult extends JsonRecord {
	ok: true;
	task_id: string;
	idempotency_key: string;
	message_id: string;
	terminal_delivery_status: TaskMessageTerminalDeliveryStatus;
	terminal_delivery_failure_reason?: TaskMessageTerminalDeliveryFailureReason;
	terminal_delivery_failure_detail?: string;
	terminal_delivery_status_updated_at: string;
	claude_inbox_delivery?: TaskMessageInjectionRecord["claude_inbox_delivery"];
	native_acceptance?: { channel: "claude_inbox" | "codex_tool_output" | "codex_turn_start"; native_event_id: string };
	codex_native_prompt_delivery_evidence?: TaskMessageInjectionRecord["codex_native_prompt_delivery_evidence"];
	codex_native_prompt_delivery_operation?: TaskMessageInjectionRecord["codex_native_prompt_delivery_operation"];
	attempt_id?: string;
	turn_id?: string;
	checkpoint_id?: string;
	status?: string;
	// ↓ 仅 --deliver-when-agent-idle 的记录才有。pending 且 gate_passed_at 为 null ⇒ 还卡在 agent 空闲门；
	// 非 null ⇒ 已交给终端投递、卡在终端门。契约：terminal-delivery-interface-contract.md § agent 空闲门控的排队投递。
	agent_idle_wait_deadline_at?: string;
	agent_idle_gate_passed_at?: string | null;
	required_native_independent_user_turn_session_id?: string;
	required_native_independent_user_turn_session_incarnation_id?: string;
	// 已知未过空闲门的失败显式返回 false，可能已送达的失败返回 true。
	submission_may_have_started?: boolean;
	next_action?: string;
	late_delivery_confirmation?: TaskMessageInjectionRecord["late_delivery_confirmation"];
}

// 可能已送达时给调用方的下一步。只有可迟到改判的两种原因才承诺「复查会更新为送达」。
function describeTaskMessagePossiblyDeliveredNextAction(record: TaskMessageInjectionRecord): string {
	return isTaskMessageInjectionRecordLateConfirmable(record)
		? "可能已送达：不要换新 key 重发。先在目标会话里查看是否已出现；稍后用 message-status 按原 key 复查，迟到的接收证据会把它更新为送达。"
		: "可能已送达：不要换新 key 重发。先在目标会话里查看是否已出现，再决定是否需要补发。";
}

// 程序化消息因目标会话不在运行而投递失败时的下一步。只写当前产品里走得通的动作；原 key 已落定为失败，
// 重发要换新 key。
export function describeTaskMessageSessionWakeFailureNextAction(input: {
	sessionWake: RuntimeTaskChatSendResponse["programmaticMessageSessionWake"];
	taskId: string;
	projectPath: string | undefined;
	// 目标不是主会话时给出侧会话的精确续接命令所需的字段。
	sideSession: { sessionId: string; taskIncarnationCreatedAtEpochMs: number } | null;
}): string | undefined {
	const { sessionWake } = input;
	if (!sessionWake || sessionWake.outcome === "woken" || sessionWake.outcome === "already_live") return undefined;
	const resendHint = "会话恢复运行后，用新的 idempotency key 重发。";
	switch (sessionWake.reason) {
		case "explicitly_stopped":
			return "用户显式 Stop 了目标会话，程序化消息不会唤醒它；请用户在界面重新启动该会话。";
		case "awaiting_modal_user_decision":
			return "目标会话停在等待用户作答（提问 / 计划审阅 / 权限 / 输入）处，程序化消息不能替人作答；请用户先处理。";
		case "task_execution_prohibited":
			return "任务当前不可执行（已结案、跨实例迁移围栏等），消息不会送达。";
		case "project_consolidation_pending":
		case "main_session_handover_suspending_automatic_actions":
			return `任务正在合并项目或交接主会话，暂停自动动作；完成后${resendHint}`;
		default:
			return input.sideSession
				? `先用 \`kanban task conversation-session resume --task-id ${input.taskId} --task-incarnation ${input.sideSession.taskIncarnationCreatedAtEpochMs} --session-id ${input.sideSession.sessionId}${input.projectPath ? ` --project-path ${JSON.stringify(input.projectPath)}` : ""}\` 恢复目标会话，${resendHint}`
				: `先用 \`${describeTaskCliCommandForSameTarget("resume", input.taskId, input.projectPath)}\` 按记录的原生会话续接主会话（它会说明接不上的原因），${resendHint}`;
	}
}

function hashPrompt(prompt: string): string {
	return createHash("sha256").update(prompt, "utf8").digest("hex");
}

function describeFailedTaskMessageSubmission(record: TaskMessageInjectionRecord) {
	if (isTaskMessageInjectionRecordPossiblyDelivered(record))
		return { submission_may_have_started: true, next_action: describeTaskMessagePossiblyDeliveredNextAction(record) };
	if (
		record.terminal_delivery_status === "delivery_failed" &&
		record.agent_idle_wait_deadline_at &&
		(record.submission_may_have_started === false ||
			record.terminal_delivery_failure_reason === "agent_idle_gated_delivery_queue_capacity_exhausted" ||
			record.terminal_delivery_failure_reason === "agent_never_became_idle_before_queued_delivery_deadline")
	)
		return {
			submission_may_have_started: false,
			next_action: "没有写入会话。确认目标仍可接收且消息仍有效后，可以换新 key 重发。",
		};
	return {};
}

export function toTaskMessageCommandResult(record: TaskMessageInjectionRecord): TaskMessageCommandResult {
	const nativeAcceptance = resolveTaskMessageNativeAcceptance(record);
	return {
		...(nativeAcceptance ? { native_acceptance: nativeAcceptance } : {}),
		ok: true,
		task_id: record.task_id,
		idempotency_key: record.idempotency_key,
		message_id: record.message_id,
		terminal_delivery_status: record.terminal_delivery_status,
		...(record.claude_inbox_delivery ? { claude_inbox_delivery: record.claude_inbox_delivery } : {}),
		...(record.terminal_delivery_failure_detail
			? { terminal_delivery_failure_detail: record.terminal_delivery_failure_detail }
			: {}),
		...(record.terminal_delivery_failure_reason
			? { terminal_delivery_failure_reason: record.terminal_delivery_failure_reason }
			: {}),
		terminal_delivery_status_updated_at: record.terminal_delivery_status_updated_at,
		...(record.nativeCompactionAwareConfirmation
			? { nativeCompactionAwareConfirmation: record.nativeCompactionAwareConfirmation }
			: {}),
		...(record.codex_native_prompt_delivery_evidence
			? { codex_native_prompt_delivery_evidence: record.codex_native_prompt_delivery_evidence }
			: {}),
		...(record.codex_native_prompt_delivery_operation
			? { codex_native_prompt_delivery_operation: record.codex_native_prompt_delivery_operation }
			: {}),
		...(record.required_native_independent_user_turn_session_id
			? {
					required_native_independent_user_turn_session_id:
						record.required_native_independent_user_turn_session_id,
					required_native_independent_user_turn_session_incarnation_id:
						record.required_native_independent_user_turn_session_incarnation_id,
				}
			: {}),
		...(record.attempt_id ? { attempt_id: record.attempt_id } : {}),
		...(record.turn_id ? { turn_id: record.turn_id } : {}),
		...(record.checkpoint_id ? { checkpoint_id: record.checkpoint_id } : {}),
		...(record.status ? { status: record.status } : {}),
		...(record.agent_idle_wait_deadline_at
			? {
					agent_idle_wait_deadline_at: record.agent_idle_wait_deadline_at,
					agent_idle_gate_passed_at: record.agent_idle_gate_passed_at ?? null,
				}
			: {}),
		...(nativeAcceptance ? {} : describeFailedTaskMessageSubmission(record)),
		...(record.late_delivery_confirmation ? { late_delivery_confirmation: record.late_delivery_confirmation } : {}),
	};
}

// --deliver-when-agent-idle 与 --max-wait-for-agent-idle-ms 必须成对出现。等多久是调用方的策略，不给默认值：
// 一个看不见的默认上限，等于替调用方决定「晚问多久就不该再问了」。
export function resolveTaskMessageAgentIdleGateOptions(input: {
	deliverWhenAgentIdle: boolean;
	maxWaitForAgentIdleMs: number | undefined;
	maxWaitForAgentIdleUpperBoundMs: number;
}): { maxWaitForAgentIdleMs: number } | null {
	if (!input.deliverWhenAgentIdle) {
		if (input.maxWaitForAgentIdleMs !== undefined) {
			throw new Error("--max-wait-for-agent-idle-ms requires --deliver-when-agent-idle.");
		}
		return null;
	}
	if (input.maxWaitForAgentIdleMs === undefined) {
		throw new Error("--deliver-when-agent-idle requires --max-wait-for-agent-idle-ms.");
	}
	if (input.maxWaitForAgentIdleMs > input.maxWaitForAgentIdleUpperBoundMs) {
		throw new Error(
			`--max-wait-for-agent-idle-ms must not exceed ${input.maxWaitForAgentIdleUpperBoundMs} (24 hours).`,
		);
	}
	return { maxWaitForAgentIdleMs: input.maxWaitForAgentIdleMs };
}

function resolvePromptInput(input: { prompt?: string; promptFile?: string }): Promise<string> {
	const prompt = input.prompt?.trim();
	const promptFile = input.promptFile?.trim();
	if (prompt && promptFile) {
		throw new Error("task message accepts exactly one of --prompt-file or --prompt.");
	}
	if (promptFile) {
		return readFile(promptFile, "utf8");
	}
	if (prompt) {
		return Promise.resolve(prompt);
	}
	throw new Error("task message requires --prompt-file or --prompt.");
}

type UnpairedMessage = { instance: string; project: string; error: unknown; expectedCreatedAt?: number };
export async function sendTaskMessageCommand(input: {
	unpaired?: UnpairedMessage;
	cwd: string;
	taskId: string;
	projectPath?: string;
	promptFile?: string;
	prompt?: string;
	source: string;
	idempotencyKey: string;
	attemptId?: string;
	waitForTerminalStatus?: boolean;
	waitTimeoutMs?: number;
	deliverWhenAgentIdle?: boolean;
	maxWaitForAgentIdleMs?: number;
	requiredNativeIndependentUserTurnSessionId?: string;
}): Promise<TaskMessageCommandResult> {
	const agentIdleGate = resolveTaskMessageAgentIdleGateOptions({
		deliverWhenAgentIdle: input.deliverWhenAgentIdle ?? false,
		maxWaitForAgentIdleMs: input.maxWaitForAgentIdleMs,
		maxWaitForAgentIdleUpperBoundMs: MAX_WAIT_FOR_AGENT_IDLE_UPPER_BOUND_MS,
	});
	if (input.requiredNativeIndependentUserTurnSessionId && !agentIdleGate)
		throw new Error("--require-native-independent-user-turn-for-session 必须配合 --deliver-when-agent-idle 使用。");
	const taskId = input.taskId.trim();
	if (!taskId) {
		throw new Error("task message requires --task-id.");
	}
	const source = input.source.trim();
	if (!source) {
		throw new Error("task message requires --source.");
	}
	const idempotencyKey = input.idempotencyKey.trim();
	if (!idempotencyKey) {
		throw new Error("task message requires --idempotency-key.");
	}
	const attemptId = input.attemptId?.trim() || undefined;
	const prompt = await resolvePromptInput({ prompt: input.prompt, promptFile: input.promptFile });
	if (!prompt.trim()) {
		throw new Error("task message prompt cannot be empty.");
	}
	const promptSha256 = hashPrompt(prompt);
	if (input.requiredNativeIndependentUserTurnSessionId && (input.unpaired || getActivePeerInstanceTaskTarget()))
		throw new Error("--require-native-independent-user-turn-for-session 只能用于本机任务。");
	if (input.unpaired) {
		const { instance, project, error } = input.unpaired;
		const status = await createRuntimeTrpcClient(null)
			.peerInstanceAccess.recordUnpairedTaskMessage.mutate({
				instanceId: instance,
				workspaceId: project,
				expectedCreatedAt: input.unpaired.expectedCreatedAt,
				maxWaitForAgentIdleMs: agentIdleGate?.maxWaitForAgentIdleMs,
				taskId,
				idempotencyKey,
				attemptId,
				promptSha256,
				byteLength: Buffer.byteLength(prompt),
			})
			.catch(() => "unavailable");
		throw new Error(
			[toErrorMessage(error), status === "ok" ? null : outboxWarning(status)].filter(Boolean).join(" "),
		);
	}
	const peerInstanceTarget = getActivePeerInstanceTaskTarget();
	if (peerInstanceTarget) {
		const outbound: OutboundRequest = {};
		return (await sendTaskMessageToPeerInstanceTask({
			outbound,
			peerInstanceTarget,
			taskId,
			source,
			idempotencyKey,
			attemptId,
			prompt,
			promptSha256,
			agentIdleGate: agentIdleGate ? { maxWaitForAgentIdleMs: agentIdleGate.maxWaitForAgentIdleMs } : null,
			waitForTerminalStatus: input.waitForTerminalStatus ?? false,
			waitTimeoutMs: input.waitTimeoutMs,
		}).catch((error: unknown) => {
			if (outbound.warning) throw new Error(`${toErrorMessage(error)} ${outbound.warning}`);
			throw error;
		})) as TaskMessageCommandResult;
	}
	if (!input.projectPath?.trim()) throw new Error("task message requires --project-path.");
	const workspace = await resolveRuntimeWorkspace(input.projectPath, input.cwd, {
		autoCreateIfMissing: false,
	});
	const runtimeClient = createRuntimeTrpcClient(workspace.workspaceId);
	const state = await runtimeClient.workspace.getState.query();
	const taskRecord = findTaskRecord(state, taskId);
	if (!taskRecord) {
		throw new Error(`Task "${taskId}" was not found in workspace ${workspace.repoPath}.`);
	}

	const ledgerPath = getTaskMessageInjectionLedgerPath(workspace.statePath);

	// agent 空闲门控的排队投递：账本记录由 runtime 在同一次调用里建并入队（理由见
	// src/trpc/agent-idle-gated-programmatic-task-chat-message-enqueue.ts 文件头）。CLI 只负责把回执读出来。
	// runtime 够不到 / 版本还没有这个入口时直接报错（ok:false，退出码 1），**不留账本记录**——与立即投递不同，
	// 那边的记录是 CLI 自己先建的，所以得由 CLI 落失败。
	if (agentIdleGate !== null) {
		const enqueueResponse = await runtimeClient.runtime.enqueueAgentIdleGatedProgrammaticTaskChatMessage.mutate({
			taskId,
			text: prompt,
			source,
			idempotencyKey,
			promptSha256,
			...(attemptId ? { attemptId } : {}),
			maxWaitForAgentIdleMs: agentIdleGate.maxWaitForAgentIdleMs,
			requiredNativeIndependentUserTurnSessionId: input.requiredNativeIndependentUserTurnSessionId,
		});
		if (!enqueueResponse.ok) {
			throw new Error(enqueueResponse.error ?? "enqueueAgentIdleGatedProgrammaticTaskChatMessage failed.");
		}
		return await resolveTaskMessageResult({
			ledgerPath,
			taskId,
			idempotencyKey,
			fallbackRecord: null,
			waitForTerminalStatus: input.waitForTerminalStatus ?? false,
			waitTimeoutMs: input.waitTimeoutMs,
		});
	}

	// 第一段（锁内）：幂等判定 + 落一条 pending。
	// 与旧实现的差别：上一条仍 pending 时**不再报错**。pending 现在是合法的、会自行收敛的状态，
	// 报错反而逼得调用方要么盲等要么换 key 重投——后者恰恰会造成重复投递。
	const preflight = await withTaskMessageInjectionLedgerLock<
		| { kind: "existing"; record: TaskMessageInjectionRecord }
		| { kind: "created"; record: TaskMessageInjectionRecord; targetTaskConversationSessionId: string }
	>(ledgerPath, async (records) => {
		const existing = findTaskMessageInjectionRecord(records, taskId, idempotencyKey);
		if (existing) {
			if (
				existing.prompt_sha256 !== promptSha256 ||
				!doesTaskMessageInjectionRecordMatchRequestedConversationSession(existing, attemptId) ||
				existing.required_native_independent_user_turn_session_id !== undefined
			) {
				throw new Error(
					`Idempotency conflict for task "${taskId}" and key "${idempotencyKey}": prompt hash, target conversation session or required native session differs.`,
				);
			}
			return { result: { kind: "existing", record: existing } };
		}
		const target = resolveTaskChatMessageTargetConversationSessionSummary(taskRecord.task, state.sessions, attemptId);
		if (!target) throw new Error("目标会话不存在或不属于该任务。");
		const pendingRecord = createPendingTaskMessageInjectionRecord({
			taskId,
			attemptId: target.taskId,
			source,
			idempotencyKey,
			promptSha256,
			nowIso: new Date().toISOString(),
		});
		return {
			records: [...records, pendingRecord],
			result: { kind: "created", record: pendingRecord, targetTaskConversationSessionId: target.taskId },
		};
	});

	// 同 key 已存在：直接返回当前记录，不重新投递（idempotency 的定义）。想重投请换新 key。
	if (preflight.kind === "existing") {
		return await resolveTaskMessageResult({
			ledgerPath,
			taskId,
			idempotencyKey,
			fallbackRecord: preflight.record,
			waitForTerminalStatus: input.waitForTerminalStatus ?? false,
			waitTimeoutMs: input.waitTimeoutMs,
		});
	}

	// 第二段（锁外）：真正投递。锁外是必须的——投递要等 runtime 往返，占着账本锁会把 runtime
	// 自己的终态回写堵死（runtime settle 时要拿同一把锁），直接死锁。
	const settleFailure = async (reason: TaskMessageTerminalDeliveryFailureReason, failureDetail?: string) => {
		await recordTaskMessageTerminalDeliveryOutcome({
			ledgerPath,
			taskId,
			idempotencyKey,
			status: "delivery_failed",
			failureReason: reason,
			...(failureDetail ? { failureDetail } : {}),
			nowIso: new Date().toISOString(),
		});
	};

	const chatResponse = await runtimeClient.runtime.sendTaskChatMessage
		.mutate({
			taskId,
			targetTaskConversationSessionId: preflight.targetTaskConversationSessionId,
			text: prompt,
			mode: "act",
			source,
			idempotencyKey,
			promptSha256,
		})
		.catch(async (error: unknown) => {
			// 调用 runtime 本身失败（进程不可达 / 内部错）。此时投递必定没有发生，且终端会话都活在
			// runtime 进程里——runtime 够不到就等于没有活着的终端会话，故 no_active_terminal_session
			// 是准确的（不是权宜之计）。记录保留而非删除：RVF 因此能区分「失败了」与「从没请求过」。
			await settleFailure("no_active_terminal_session");
			throw error;
		});

	const messageId = chatResponse.message?.id ?? null;
	const summary = chatResponse.summary ?? null;
	if (!chatResponse.ok || !messageId || !summary) {
		const sessionWake = chatResponse.programmaticMessageSessionWake;
		await settleFailure(
			chatResponse.terminalDelivery?.reason ?? "no_active_terminal_session",
			joinTaskMessageDeliveryFailureDetail(
				chatResponse.terminalDelivery?.failureNote ?? chatResponse.error,
				sessionWake,
			),
		);
		const failureResult = await readTaskMessageRecordOrThrow(ledgerPath, taskId, idempotencyKey);
		const nextAction = describeTaskMessageSessionWakeFailureNextAction({
			sessionWake,
			taskId,
			projectPath: input.projectPath,
			sideSession:
				preflight.targetTaskConversationSessionId === resolveMainTaskConversationSessionId(taskRecord.task)
					? null
					: {
							sessionId: preflight.targetTaskConversationSessionId,
							taskIncarnationCreatedAtEpochMs: taskRecord.task.createdAt,
						},
		});
		return {
			...toTaskMessageCommandResult(failureResult),
			...(sessionWake ? { session_wake_outcome: sessionWake } : {}),
			...(nextAction ? { next_action: nextAction } : {}),
		};
	}

	// runtime 给了即时终态（Cline SDK 通道摄入即确认）就当场落定；给的是 pending 则原样保留，
	// 由 runtime 在确认链跑完后就地改写——这正是「CLI 已退出不再意味着状态不会变」的那一步。
	// summary 中最近的 checkpoint 可能属于前一轮。只有另有明确关联证据时才登记本条的回退点。
	const immediateStatus = chatResponse.terminalDelivery?.status ?? "accepted_pending_submit_confirmation";
	if (isTaskMessageTerminalDeliveryStatusSettled(immediateStatus)) {
		await recordTaskMessageTerminalDeliveryOutcome({
			ledgerPath,
			taskId,
			idempotencyKey,
			status: immediateStatus,
			...(chatResponse.terminalDelivery?.reason ? { failureReason: chatResponse.terminalDelivery.reason } : {}),
			...(chatResponse.terminalDelivery?.failureNote
				? { failureDetail: chatResponse.terminalDelivery.failureNote }
				: {}),
			...(chatResponse.terminalDelivery?.codexNativePromptDeliveryEvidence
				? { codexNativePromptDeliveryEvidence: chatResponse.terminalDelivery.codexNativePromptDeliveryEvidence }
				: {}),
			nowIso: new Date().toISOString(),
		});
	}

	return await resolveTaskMessageResult({
		ledgerPath,
		taskId,
		idempotencyKey,
		fallbackRecord: null,
		waitForTerminalStatus: input.waitForTerminalStatus ?? false,
		waitTimeoutMs: input.waitTimeoutMs,
	});
}

const TASK_MESSAGE_TERMINAL_STATUS_WAIT_DEFAULT_TIMEOUT_MS = 30_000;
const TASK_MESSAGE_TERMINAL_STATUS_POLL_INTERVAL_MS = 500;
// 等待收敛前要留给「读账本 + 打印 JSON + 遥测 flush + 退出」的余量，别卡着硬超时的最后一刻才收手。
const TASK_MESSAGE_TERMINAL_STATUS_WAIT_HARD_TIMEOUT_MARGIN_MS = 2_000;

// --wait-for-terminal-status 的等待必须留在 CLI 硬超时（KANBAN_CLI_HARD_TIMEOUT_MS，默认 35s）之内。
// `kanban task message` 是非 server-style 调用，cli.ts 会给它装硬超时，到点直接 exit(124) 且 **stdout 一个
// 字节都没有**——在最需要诚实回执的场景反而什么都不返回。而契约要求调用方按 190s 设超时，一旦真传
// `--wait-timeout-ms 190000` 就必然撞上这个杀进程。
// 所以宁可提前收敛：超时不代表失败，返回的仍是当时的真实状态（可能仍是 pending），调用方继续用
// message-status 轮询即可。真要在单次调用里等满 190s，请把 KANBAN_CLI_HARD_TIMEOUT_MS 一并调大——
// 这里读的就是同一个环境变量，调大即自动放开。
export function resolveTaskMessageTerminalStatusWaitBudgetMs(input: {
	requestedWaitTimeoutMs: number;
	cliHardTimeoutMs: number;
	elapsedSinceCliStartMs: number;
	marginMs?: number;
}): number {
	const remaining =
		input.cliHardTimeoutMs -
		input.elapsedSinceCliStartMs -
		(input.marginMs ?? TASK_MESSAGE_TERMINAL_STATUS_WAIT_HARD_TIMEOUT_MARGIN_MS);
	if (remaining <= 0) {
		// 预算已经耗尽：不再等待，直接把当前真实状态吐出去，好过被硬超时杀掉后毫无输出。
		return 0;
	}
	return Math.min(input.requestedWaitTimeoutMs, remaining);
}

async function readTaskMessageRecordOrThrow(
	ledgerPath: string,
	taskId: string,
	idempotencyKey: string,
): Promise<TaskMessageInjectionRecord> {
	const records = await readTaskMessageInjectionLedger(ledgerPath);
	const record = findTaskMessageInjectionRecord(records, taskId, idempotencyKey);
	if (!record) {
		throw new Error("unknown_idempotency_key");
	}
	return record;
}

// --wait-for-terminal-status：阻塞到终态或超时。**超时不代表失败**——返回的仍是当时的真实状态
// （可能仍是 pending），调用方继续用 message-status 轮询即可。轮询账本文件而不是订阅 runtime：
// 账本是唯一真相，且这样即便 runtime 中途重启，读到的也是启动清扫写下的诚实结论。
async function resolveTaskMessageResult(input: {
	ledgerPath: string;
	taskId: string;
	idempotencyKey: string;
	fallbackRecord: TaskMessageInjectionRecord | null;
	waitForTerminalStatus: boolean;
	waitTimeoutMs?: number;
}): Promise<TaskMessageCommandResult> {
	if (!input.waitForTerminalStatus) {
		const record =
			input.fallbackRecord ??
			(await readTaskMessageRecordOrThrow(input.ledgerPath, input.taskId, input.idempotencyKey));
		return toTaskMessageCommandResult(record);
	}
	// process.uptime() 是从进程启动算的，而硬超时的计时器装在 run() 开头（更晚一点点），
	// 故这里的 elapsed 只会略微高估——偏保守，正是我们要的方向。
	const timeoutMs = resolveTaskMessageTerminalStatusWaitBudgetMs({
		requestedWaitTimeoutMs: input.waitTimeoutMs ?? TASK_MESSAGE_TERMINAL_STATUS_WAIT_DEFAULT_TIMEOUT_MS,
		cliHardTimeoutMs: resolveCliHardTimeoutMs(),
		elapsedSinceCliStartMs: process.uptime() * 1000,
	});
	const deadlineAt = Date.now() + timeoutMs;
	let latest = await readTaskMessageRecordOrThrow(input.ledgerPath, input.taskId, input.idempotencyKey);
	while (!isTaskMessageTerminalDeliveryStatusSettled(latest.terminal_delivery_status) && Date.now() < deadlineAt) {
		await new Promise((resolve) => setTimeout(resolve, TASK_MESSAGE_TERMINAL_STATUS_POLL_INTERVAL_MS));
		latest = await readTaskMessageRecordOrThrow(input.ledgerPath, input.taskId, input.idempotencyKey);
	}
	return toTaskMessageCommandResult(latest);
}

// ── 另一个实例上的任务：投递记录在所属实例的账本里，CLI 经本机 runtime 转发去建、去查 ──────────────────

function toPeerInstanceTaskMessageCommandResult(
	peerInstanceTarget: ActivePeerInstanceTaskTarget,
	originalIdempotencyKey: string,
	response: { owningInstanceLedgerIdempotencyKey: string; record: Record<string, unknown> | null },
	extra: JsonRecord = {},
): JsonRecord {
	if (!response.record) throw new Error("unknown_idempotency_key");
	return {
		...toTaskMessageCommandResult(response.record as unknown as TaskMessageInjectionRecord),
		// 对调用方报它自己用的键；所属实例账本里带来源实例前缀的键另列，供到所属实例排查时对照。
		idempotency_key: originalIdempotencyKey,
		owningInstanceLedgerIdempotencyKey: response.owningInstanceLedgerIdempotencyKey,
		...describePeerInstanceTargetForOutput(peerInstanceTarget),
		...extra,
	};
}

async function readPeerInstanceTaskMessageStatus(
	peerInstanceTarget: ActivePeerInstanceTaskTarget,
	taskId: string,
	idempotencyKey: string,
	signal?: AbortSignal,
	outbound?: OutboundRequest,
) {
	return await createRuntimeTrpcClient(peerInstanceTarget.qualifiedWorkspaceId, {
		outbound,
	}).runtime.getPeerInstanceOriginatedTaskMessageStatus.query({ taskId, idempotencyKey }, signal ? { signal } : {});
}

// 跨实例命令的每一次网络往返都必须落在 CLI 硬超时之内：被硬超时杀掉时 stdout 一个字节都没有，
// 调用方连「结果未确认、请按原键查询」都拿不到。这里按 CLI 剩余时间给每次请求一个中止信号。
const PEER_INSTANCE_COMMAND_HARD_TIMEOUT_MARGIN_MS = 2_500;
const PEER_INSTANCE_COMMAND_MINIMUM_USEFUL_REQUEST_BUDGET_MS = 1_000;

function createPeerInstanceCommandDeadline() {
	// AbortSignal.timeout 只接受整数毫秒。
	const deadlineAtEpochMs = Math.floor(
		Date.now() + resolveCliHardTimeoutMs() - process.uptime() * 1000 - PEER_INSTANCE_COMMAND_HARD_TIMEOUT_MARGIN_MS,
	);
	return {
		remainingMs: () => deadlineAtEpochMs - Date.now(),
		// 剩余时间不够一次有意义的往返时返回 null：调用方据此直接给出结论，而不是发一个注定超时的请求。
		signal: (): AbortSignal | null => {
			const remaining = deadlineAtEpochMs - Date.now();
			return remaining < PEER_INSTANCE_COMMAND_MINIMUM_USEFUL_REQUEST_BUDGET_MS
				? null
				: AbortSignal.timeout(remaining);
		},
	};
}

// 写请求失败后，所属实例是否可能已经执行。权限、参数、对端明确拒绝、确定没发出去——这些不需要对账；
// 转发层报「结果未确认」、本机等不到应答、连接中断，才需要先按原键查结果。
function isPeerInstanceWriteOutcomeUnconfirmed(error: unknown): boolean {
	const code =
		typeof error === "object" && error !== null
			? (error as { data?: { code?: unknown } | null }).data?.code
			: undefined;
	if (typeof code !== "string") return true;
	return (
		code === "BAD_GATEWAY" || code === "GATEWAY_TIMEOUT" || code === "TIMEOUT" || code === "INTERNAL_SERVER_ERROR"
	);
}

async function sendTaskMessageToPeerInstanceTask(input: {
	outbound: OutboundRequest;
	peerInstanceTarget: ActivePeerInstanceTaskTarget;
	taskId: string;
	source: string;
	idempotencyKey: string;
	attemptId?: string;
	prompt: string;
	promptSha256: string;
	agentIdleGate: { maxWaitForAgentIdleMs: number } | null;
	waitForTerminalStatus: boolean;
	waitTimeoutMs?: number;
}): Promise<JsonRecord> {
	const deadline = createPeerInstanceCommandDeadline();
	const { outbound } = input;
	const client = createRuntimeTrpcClient(input.peerInstanceTarget.qualifiedWorkspaceId, { outbound });
	const request = {
		taskId: input.taskId,
		...expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget(),
		...(input.attemptId ? { targetTaskConversationSessionId: input.attemptId } : {}),
		text: input.prompt,
		source: input.source,
		idempotencyKey: input.idempotencyKey,
		promptSha256: input.promptSha256,
		...(input.agentIdleGate ? { agentIdleGate: input.agentIdleGate } : {}),
	};
	const resultUnconfirmed = (detail: string) =>
		new Error(
			`这条消息的投递结果未确认（${detail}）：所属实例「${input.peerInstanceTarget.owningInstance.displayName}」可能已经受理。` +
				`请用 kanban task --instance … message-status --task-id ${input.taskId} --idempotency-key ${input.idempotencyKey} 按原键查询；` +
				"请勿换键重发，重新配对后同键也不能保证去重。",
		);
	const deliver = async (signal: AbortSignal | null) => {
		if (!signal) throw resultUnconfirmed("CLI 剩余时间不够再发一次请求");
		return await client.runtime.deliverPeerInstanceOriginatedTaskMessage.mutate(request, { signal });
	};

	type DeliveryResponse = Awaited<ReturnType<typeof client.runtime.deliverPeerInstanceOriginatedTaskMessage.mutate>>;
	let response: DeliveryResponse | null = null;
	let reconciledAfterTransportFailure: Awaited<ReturnType<typeof readPeerInstanceTaskMessageStatus>> | null = null;
	try {
		response = await deliver(deadline.signal());
	} catch (deliveryError) {
		if (!isPeerInstanceWriteOutcomeUnconfirmed(deliveryError)) throw deliveryError;
		if (!outbound.id) throw resultUnconfirmed("无法核对首次实际使用的配对授权");
		// 请求发出后结果不明，所属实例可能已经受理：先按原请求身份查结果，再决定是否重发。
		// 查到记录就直接用它；确认没有记录才用同一个键重发一次（所属实例按键去重，重发不会变成第二条消息）。
		const statusSignal = deadline.signal();
		const afterFailure = statusSignal
			? await readPeerInstanceTaskMessageStatus(
					input.peerInstanceTarget,
					input.taskId,
					input.idempotencyKey,
					statusSignal,
					outbound,
				).catch(() => null)
			: null;
		if (afterFailure === null) throw resultUnconfirmed(toErrorMessage(deliveryError));
		if (afterFailure.found) {
			reconciledAfterTransportFailure = afterFailure;
		} else {
			try {
				response = await deliver(deadline.signal());
			} catch (resendError) {
				if (!isPeerInstanceWriteOutcomeUnconfirmed(resendError)) throw resendError;
				throw resultUnconfirmed(toErrorMessage(resendError));
			}
		}
	}
	if (response && !response.ok) throw new Error(response.error ?? "所属实例未受理这条消息。");
	let latest: { owningInstanceLedgerIdempotencyKey: string; record: Record<string, unknown> | null } =
		response ?? (reconciledAfterTransportFailure as NonNullable<typeof reconciledAfterTransportFailure>);
	if (input.waitForTerminalStatus) {
		const waitUntilEpochMs =
			Date.now() +
			Math.min(input.waitTimeoutMs ?? TASK_MESSAGE_TERMINAL_STATUS_WAIT_DEFAULT_TIMEOUT_MS, deadline.remainingMs());
		const isSettled = (record: Record<string, unknown> | null) =>
			record !== null &&
			isTaskMessageTerminalDeliveryStatusSettled(
				record.terminal_delivery_status as TaskMessageTerminalDeliveryStatus,
			);
		let polls = 0;
		while (
			polls++ < 60 &&
			!isSettled(latest.record) &&
			waitUntilEpochMs - Date.now() >
				TASK_MESSAGE_TERMINAL_STATUS_POLL_INTERVAL_MS + PEER_INSTANCE_COMMAND_MINIMUM_USEFUL_REQUEST_BUDGET_MS
		) {
			await new Promise((resolve) => setTimeout(resolve, TASK_MESSAGE_TERMINAL_STATUS_POLL_INTERVAL_MS));
			// 每次轮询都是一次跨机往返，同样不能越过等待截止；读不到（对端暂时不可达）不算失败，保留上一次读到的真实状态。
			latest =
				(await readPeerInstanceTaskMessageStatus(
					input.peerInstanceTarget,
					input.taskId,
					input.idempotencyKey,
					AbortSignal.timeout(Math.max(1, Math.floor(waitUntilEpochMs - Date.now()))),
					outbound,
				).catch((error: unknown) => {
					const code = (error as { data?: { code?: string } } | null)?.data?.code;
					if (code === "UNAUTHORIZED" || code === "FORBIDDEN" || code === "PRECONDITION_FAILED")
						throw resultUnconfirmed(toErrorMessage(error));
					return null;
				})) ?? latest;
		}
	}
	return toPeerInstanceTaskMessageCommandResult(input.peerInstanceTarget, input.idempotencyKey, latest, {
		...(outbound.warning ? { outboxWarning: outbound.warning } : {}),
		...(response
			? { deliveredMessageOriginLine: response.deliveredMessageOriginLine }
			: { reconciledByOriginalRequestIdentityAfterTransportFailure: true }),
	});
}

async function readTaskMessageStatusCommand(input: {
	cwd: string;
	taskId: string;
	projectPath?: string;
	idempotencyKey: string;
}): Promise<JsonRecord> {
	const peerInstanceTarget = getActivePeerInstanceTaskTarget();
	if (peerInstanceTarget) {
		return toPeerInstanceTaskMessageCommandResult(
			peerInstanceTarget,
			input.idempotencyKey.trim(),
			await readPeerInstanceTaskMessageStatus(peerInstanceTarget, input.taskId.trim(), input.idempotencyKey.trim()),
		);
	}
	if (!input.projectPath?.trim()) throw new Error("task message-status requires --project-path.");
	const workspace = await resolveRuntimeWorkspace(input.projectPath, input.cwd, { autoCreateIfMissing: false });
	const record = await readTaskMessageRecordOrThrow(
		getTaskMessageInjectionLedgerPath(workspace.statePath),
		input.taskId.trim(),
		input.idempotencyKey.trim(),
	);
	return toTaskMessageCommandResult(record);
}

interface TaskMessageCancelCommandResult extends JsonRecord {
	ok: true;
	task_id: string;
	idempotency_key: string;
	cancel_result: TaskMessageCancelResultValue;
	native_acceptance?: TaskMessageCommandResult["native_acceptance"];
	terminal_delivery_status: TaskMessageTerminalDeliveryStatus;
	terminal_delivery_failure_reason?: TaskMessageTerminalDeliveryFailureReason;
	submission_may_have_started?: boolean;
	next_action?: string;
}

// delivery_outcome_unconfirmed：取消时投递已落定为「可能已送达」的失败——既没拦下、也不能说已送达。
type TaskMessageCancelResultValue = "cancelled_before_delivery" | "already_delivered" | "delivery_outcome_unconfirmed";

// runtime 侧的权威取消结论（tRPC cancelTaskChatDelivery 的 cancelResult）。比对外契约多一个取值：
// no_pending_delivery —— runtime 内存里根本没有这条在途投递（从未到达、已落定、或已被取代）。
type RuntimeTaskChatDeliveryCancelResult = "cancelled_before_delivery" | "already_delivered" | "no_pending_delivery";

// 账本回写是 fire-and-forget 的：runtime 在投递登记 observer 里 void 掉那次「mkdir + 跨进程加锁 + 读 + 写 +
// rename」，所以 tRPC 响应完全可能先于那次写落盘返回。取消后必须给账本一点收敛时间再读，否则读到的仍是
// accepted_pending_submit_confirmation——明明拦下了却报成已送达，正是本轮要根除的撒谎形态。
// 上界同时覆盖「取消晚了」那条路径上确认链自己落定的预算（契约：2.5s × 4 = 10s）。
const TASK_MESSAGE_CANCEL_LEDGER_SETTLE_TIMEOUT_MS = 12_000;
const TASK_MESSAGE_CANCEL_LEDGER_SETTLE_POLL_INTERVAL_MS = 200;

// 取消是幂等的：对同一 key 重复调用返回相同结果、无副作用。
// 判据只看账本终态与 runtime 的在途登记，不新建取消状态机。
async function cancelTaskMessageCommand(input: {
	cwd: string;
	taskId: string;
	projectPath?: string;
	idempotencyKey: string;
}): Promise<TaskMessageCancelCommandResult> {
	const taskId = input.taskId.trim();
	const idempotencyKey = input.idempotencyKey.trim();
	const workspace = await resolveRuntimeWorkspace(input.projectPath, input.cwd, { autoCreateIfMissing: false });
	const ledgerPath = getTaskMessageInjectionLedgerPath(workspace.statePath);
	// 先确认这条记录存在（不存在 → unknown_idempotency_key，退出码 1）。
	const before = await readTaskMessageRecordOrThrow(ledgerPath, taskId, idempotencyKey);

	// 已经是终态：取消无事可做，如实回报当时的真实结果（此时不需要 runtime 的结论）。
	if (isTaskMessageTerminalDeliveryStatusSettled(before.terminal_delivery_status)) {
		return buildTaskMessageCancelResult({ record: before, runtimeCancelResult: null });
	}

	const runtimeClient = createRuntimeTrpcClient(workspace.workspaceId);
	const cancelResponse = await runtimeClient.runtime.cancelTaskChatDelivery.mutate({ taskId, idempotencyKey });
	if (!cancelResponse.ok) {
		// 取消调用本身失败：此时既不知道拦下没有、也不知道送到没有，只能如实报错（ok:false，退出码 1），
		// 绝不能拿一个编出来的 cancel_result 顶上。
		throw new Error(cancelResponse.error ?? "cancelTaskChatDelivery failed.");
	}
	return await resolveTaskMessageCancelResult({
		runtimeCancelResult: cancelResponse.cancelResult,
		readRecord: async () => await readTaskMessageRecordOrThrow(ledgerPath, taskId, idempotencyKey),
	});
}

// 等账本追上 runtime 已经做出的落定，再按最终记录出回执。等待有界；等不到也不编，照实报当时的状态。
export async function resolveTaskMessageCancelResult(input: {
	runtimeCancelResult: RuntimeTaskChatDeliveryCancelResult;
	readRecord: () => Promise<TaskMessageInjectionRecord>;
	settleTimeoutMs?: number;
	pollIntervalMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}): Promise<TaskMessageCancelCommandResult> {
	const now = input.now ?? (() => Date.now());
	const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const deadlineAt = now() + (input.settleTimeoutMs ?? TASK_MESSAGE_CANCEL_LEDGER_SETTLE_TIMEOUT_MS);
	const pollIntervalMs = input.pollIntervalMs ?? TASK_MESSAGE_CANCEL_LEDGER_SETTLE_POLL_INTERVAL_MS;
	let record = await input.readRecord();
	while (!isTaskMessageTerminalDeliveryStatusSettled(record.terminal_delivery_status) && now() < deadlineAt) {
		await sleep(pollIntervalMs);
		record = await input.readRecord();
	}
	return buildTaskMessageCancelResult({ record, runtimeCancelResult: input.runtimeCancelResult });
}

// cancel_result 是二值的，它回答的只有一件事：**这条消息是否已经确认进入 agent**。
// 谁造成的、有没有残留，由同一份回执里的 terminal_delivery_status / terminal_delivery_failure_reason 承载。
//
// 为什么不能把「已落定的其他失败」也叫 already_delivered（旧实现的做法）：调用方按契约会据此走「已送达」
// 分支，而消息其实要么根本没投出去（no_active_terminal_session 等），要么还躺在输入框里没确认提交
// （submit_confirmation_budget_exhausted）——那正是 2026-08-08 那 49 分钟事故的形态。
function resolveTaskMessageCancelResultValue(
	record: Pick<TaskMessageInjectionRecord, "terminal_delivery_status" | "terminal_delivery_failure_reason">,
	runtimeCancelResult: RuntimeTaskChatDeliveryCancelResult | null,
): TaskMessageCancelResultValue {
	const status = record.terminal_delivery_status;
	// 只有「已确认提交给 agent」的两个终态才算已送达。
	if (status === "delivered_and_submit_confirmed" || status === "delivered_queued_behind_active_agent_turn") {
		return "already_delivered";
	}
	// 「可能已送达」的失败（已交给 agent、未取得接收证据）：取消没有拦下任何东西，报成拦下会诱导重发。
	if (isTaskMessageInjectionRecordPossiblyDelivered(record)) return "delivery_outcome_unconfirmed";
	// 其余 delivery_failed：确定没进入 agent，报未送达。
	if (status === "delivery_failed") {
		return "cancelled_before_delivery";
	}
	// 账本收敛超时仍是 pending：退回 runtime 的权威结论。它是唯一知道「这次取消到底拦下了没有」的一方，
	// 而旧实现把它整个丢弃了。no_pending_delivery（runtime 手里没有在途投递）同样不是「已送达」。
	return runtimeCancelResult === "already_delivered" ? "already_delivered" : "cancelled_before_delivery";
}

export function buildTaskMessageCancelResult(input: {
	record: TaskMessageInjectionRecord;
	runtimeCancelResult: RuntimeTaskChatDeliveryCancelResult | null;
}): TaskMessageCancelCommandResult {
	const { record } = input;
	const nativeAcceptance = resolveTaskMessageNativeAcceptance(record);
	return {
		ok: true,
		task_id: record.task_id,
		idempotency_key: record.idempotency_key,
		cancel_result: nativeAcceptance
			? "already_delivered"
			: resolveTaskMessageCancelResultValue(record, input.runtimeCancelResult),
		...(nativeAcceptance ? { native_acceptance: nativeAcceptance } : {}),
		terminal_delivery_status: record.terminal_delivery_status,
		...(record.terminal_delivery_failure_reason
			? { terminal_delivery_failure_reason: record.terminal_delivery_failure_reason }
			: {}),
		...(nativeAcceptance ? {} : describeFailedTaskMessageSubmission(record)),
	};
}

function parsePositiveIntegerOption(value: string, flagName: string): number {
	const parsed = Number(value.trim());
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`Invalid value for ${flagName}: "${value}". Use a positive integer.`);
	}
	return parsed;
}

function parseOptionalBooleanOption(value: unknown, flagName: string): boolean | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === true || value === false) {
		return value;
	}
	if (typeof value !== "string") {
		throw new Error(`Invalid boolean value for ${flagName}. Use true or false.`);
	}
	const normalized = value.trim().toLowerCase();
	if (normalized === "true" || normalized === "1" || normalized === "yes") {
		return true;
	}
	if (normalized === "false" || normalized === "0" || normalized === "no") {
		return false;
	}
	throw new Error(`Invalid boolean value for ${flagName}: "${value}". Use true or false.`);
}

async function runTaskCommand(handler: () => Promise<JsonRecord>, compactOutput = false): Promise<void> {
	const output = compactOutput ? (value: JsonRecord) => process.stdout.write(`${safeStringify(value)}\n`) : printJson;
	try {
		const result = await handler();
		output(result);
		if (result.ok === false) process.exitCode = 1;
	} catch (error) {
		output({
			ok: false,
			error: `Task command failed at ${getKanbanRuntimeOrigin()}: ${toErrorMessage(error)}`,
		});
		process.exitCode = 1;
	}
}

export function registerTaskCommand(program: Command): void {
	let unpaired: UnpairedMessage | undefined;
	const task = program
		.command("task")
		.alias("tasks")
		.description(
			"管理看板任务。跨设备查讨论、决定或原话用 task search。用 task lookup --status 确认已启用热索引后，按意图找旧卡优先用 task lookup --hot。",
		);
	task
		.option("--instance <name|id>", "把命令指向另一个已配对实例（显示名或持久实例 ID）；须同时给出 --project。")
		.option("--project <workspaceId>", "所属实例上的项目 ID；只与 --instance 一起使用。")
		.option(
			"--expect-task-incarnation <createdAtEpochMs>",
			"仅与 --instance 一起使用：目标卡的创建时间（task get 输出的 createdAt）。写命令交给所属实例核对，同号任务被删除重建后不会写到新卡上。",
		)
		.hook("preAction", async (_taskCommand, actionCommand) => {
			unpaired = undefined;
			const subcommandNames: string[] = [];
			for (let command: Command | null = actionCommand; command && command !== task; command = command.parent) {
				subcommandNames.unshift(command.name());
			}
			try {
				const target = actionCommand.opts<{ targetInstance?: string }>().targetInstance;
				if (target !== undefined && !target.trim()) throw new Error("--target-instance 不能为空");
				await activatePeerInstanceTaskTargetFromCommandOptions({
					options: task.opts<{ instance?: string; project?: string; expectTaskIncarnation?: string }>(),
					taskSubcommandPath: subcommandNames.join(" "),
					onUnpairedMessage: (target) => {
						unpaired = target;
					},
					subcommandLocalProjectPath: actionCommand.opts<{ projectPath?: string }>().projectPath,
					subcommandTaskIdOptionValueSource: actionCommand.getOptionValueSource("taskId"),
					listPairedPeers: async () =>
						(await createRuntimeTrpcClient(null).peerInstanceAccess.listPairedPeers.query()).peers,
				});
			} catch (error) {
				// 任务命令约定 stdout 是一份 JSON：调用方（常是 agent）按它判断结果，不读 stderr。
				printJson({ ok: false, error: toErrorMessage(error) });
				throw new PeerInstanceTaskTargetRejectedAndReportedError(toErrorMessage(error));
			}
		});
	const resolveWorkspaceIdForInjectedTaskSubcommands = async (projectPath: string | undefined) =>
		getActivePeerInstanceTaskTarget()
			? (await resolveRuntimeWorkspaceRequestTarget(projectPath, process.cwd())).workspaceId
			: resolveRegisteredRuntimeWorkspaceId(await resolveWorkspaceRepoPath(projectPath, process.cwd()));
	task
		.command("lookup")
		.option("--target-instance <name|id>", "核对指定机器的部署覆盖，默认本机。")
		.description(
			"一次性查卡，不保留会话。默认调用常规模型，已启用热索引时优先加 --hot。原文用 conversation-session inspect-history 下探。",
		)
		.argument("[question]", "自然语言问题")
		.option("--status", "只检查本机运行时是否启用热索引，无需登记项目，不调用模型。")
		.option("--hot", "试用本机热索引单轮分身，未连接时回退常规查卡并说明。")
		.option("--project-path <path>", "已登记的上下文项目路径，默认取当前任务或所在项目。")
		.action(
			(
				question: string | undefined,
				options: { targetInstance?: string; status?: boolean; hot?: boolean; projectPath?: string },
			) =>
				runTaskCommand(async () => {
					if (!options.status && !question?.trim()) return { ok: false, error: "需要非空的查卡问题。" };
					if (options.status && (options.targetInstance !== undefined || options.hot || question !== undefined))
						return { ok: false, error: "请单独使用 --status 检查热索引。" };
					let contextWorkspaceId: string | null = null;
					if (!options.status) {
						try {
							contextWorkspaceId = (
								await resolveRuntimeWorkspace(
									options.projectPath ?? process.env.KANBAN_PROJECT_PATH,
									process.cwd(),
								)
							).workspaceId;
						} catch {
							return { ok: false, error: "项目未登记或无法定位，请用 --project-path 指定已登记项目。" };
						}
					}
					try {
						const client = createRuntimeTrpcClient(contextWorkspaceId, {
							retryWhileKanbanRuntimeRestarts: false,
						});
						if (contextWorkspaceId === null)
							return {
								ok: true,
								hotIndexEnabled: (await client.support.taskLookupStatus.query()).hotIndexEnabled,
							};
						const timeoutMs = Math.floor(
							Math.min(
								210000,
								resolveCliHardTimeoutMs() - process.uptime() * 1000 - 3000,
								resolveCliTrpcTimeoutMs() - 1000,
							),
						);
						if (timeoutMs < 1) return { ok: false, error: "查卡请求超时。" };
						const response = taskLookupOnceOutputSchema.parse(
							await client.support.lookupTaskOnce.mutate({
								contextWorkspaceId,
								questionText: question ?? "",
								timeoutMs,
								...(options.hot ? { hotIndex: true as const } : {}),
							}),
						);
						if (!response.ok) return response;
						const result = compactTaskLookupResult(response.conversationId, response.result);
						const deployment = await lookupDeployment(result.cards, { targetInstance: options.targetInstance });
						return { ...result, cards: result.cards.map((card) => ({ ...card, deployment: deployment(card) })) };
					} catch (error) {
						return { ok: false, error: taskLookupFailureMessage(error) };
					}
				}),
		);
	registerTaskVisualizationCommand(task);
	task
		.command("ask")
		.description(
			"从本卡当前会话向驾驶舱提问、查处理结果或撤下自己通过 task ask 登记的问题。原生权限弹窗和 Plan 确认不能通过此入口处理。",
		)
		.option("--file <path>", "结构化问题 JSON（requestId、question、options，可带 dimensions 与 recommendation）")
		.option("--result <requestId>", "只查本会话已登记原题的处理结果")
		.option("--withdraw <requestId>", "撤下本会话的未答题，许可题只能凭本人聊天原话撤下。撤下不代表用户选择或授权")
		.option("--reason <reason>", "answered_in_chat（须附 --utterance-id）或 obsolete（仅限非许可题，须附 --note）")
		.option("--utterance-id <id>", "提问后同会话的本人聊天原话编号")
		.option("--note <text>", "说明为何已无需提问")
		.action(
			async (options: {
				file?: string;
				result?: string;
				withdraw?: string;
				reason?: string;
				utteranceId?: string;
				note?: string;
			}) => {
				await runTaskCommand(async () => {
					const { file, result, withdraw, reason, utteranceId, note } = options;
					if ([file, result, withdraw].filter((v) => v !== undefined).length !== 1)
						throw new Error("task ask 只接受 --file、--result 或 --withdraw 其中之一");
					if (withdraw === undefined && (reason !== undefined || utteranceId !== undefined || note !== undefined))
						throw new Error("撤下原因只能与 --withdraw 一起使用");
					const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
					if (
						!projectPath ||
						!process.env.KANBAN_TASK_ID?.trim() ||
						!process.env.KANBAN_TASK_CONVERSATION_SESSION_ID?.trim()
					)
						throw new Error("请从已绑定的任务会话提问");
					const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
					const input =
						file !== undefined
							? { ask: taskAskFileSchema.parse(JSON.parse(await readFile(file, "utf8"))) }
							: taskAskRequestSchema.parse(
									result !== undefined
										? { result }
										: {
												withdraw,
												withdrawal: {
													reason,
													...(utteranceId !== undefined ? { utteranceId } : {}),
													...(note !== undefined ? { note } : {}),
												},
											},
								);
					return createRuntimeTrpcClient(workspaceId).cockpit.ask.mutate(input);
				});
			},
		);
	registerTaskExternalWorkflowCommands(task, {
		resolveWorkspace: async (projectPath) =>
			resolveRegisteredRuntimeWorkspaceId(await resolveWorkspaceRepoPath(projectPath, process.cwd())),
		createClient: createRuntimeTrpcClient,
		run: runTaskCommand,
	});
	registerTaskConversationSessionCommands(task, {
		resolveWorkspace: resolveWorkspaceIdForInjectedTaskSubcommands,
		createClient: createRuntimeTrpcClient,
		run: runTaskCommand,
	});
	registerTaskMainSessionHandoverCommands(task, {
		resolveWorkspace: resolveWorkspaceIdForInjectedTaskSubcommands,
		createClient: createRuntimeTrpcClient,
		run: runTaskCommand,
	});
	registerTaskFileCommands(task, {
		resolveWorkspace: async (projectPath) =>
			resolveRegisteredRuntimeWorkspaceId(await resolveWorkspaceRepoPath(projectPath, process.cwd())),
		createClient: (workspaceId, clientOptions) => createRuntimeTrpcClient(workspaceId, clientOptions),
		run: runTaskCommand,
	});
	registerTaskPeerClaimCommands(task, {
		resolveWorkspace: async (projectPath) =>
			resolveRegisteredRuntimeWorkspaceId(await resolveWorkspaceRepoPath(projectPath, process.cwd())),
		createClient: createRuntimeTrpcClient,
		run: runTaskCommand,
	});
	const commandExecution = task.command("command-execution").description("托管所属命令执行、查询或持久取消。");
	commandExecution
		.command("register-recovery-evidence-observation")
		.requiredOption("--registration-file <path>", "绑定精确执行及原材料摘要的只读观察器 JSON。")
		.option("--project-path <path>", "项目主仓库路径。")
		.action(async (options: { registrationFile: string; projectPath?: string }) => {
			await runTaskCommand(async () => {
				const workspaceId = await resolveRegisteredRuntimeWorkspaceId(
					await resolveWorkspaceRepoPath(options.projectPath, process.cwd()),
				);
				return createRuntimeTrpcClient(workspaceId).taskCommandExecution.registerRecoveryEvidenceObservation.mutate(
					taskCommandExecutionRecoveryObservationRegistrationRequestSchema.parse(
						JSON.parse(await readFile(options.registrationFile, "utf8")),
					),
				);
			});
		});
	commandExecution
		.command("adopt-existing-supervisor")
		.requiredOption("--adoption-file <path>", "绑定既有监督进程及原始归属的 JSON。")
		.option("--project-path <path>", "项目主仓库路径。")
		.action(async (options: { adoptionFile: string; projectPath?: string }) => {
			await runTaskCommand(async () => {
				const workspaceId = await resolveRegisteredRuntimeWorkspaceId(
					await resolveWorkspaceRepoPath(options.projectPath, process.cwd()),
				);
				return createRuntimeTrpcClient(workspaceId).taskCommandExecution.adoptExistingSupervisor.mutate(
					taskCommandExecutionAdoptExistingSupervisorRequestSchema.parse(
						JSON.parse(await readFile(options.adoptionFile, "utf8")),
					),
				);
			});
		});
	commandExecution
		.command("start")
		.requiredOption("--task-id <id>", "任务 ID。")
		.requiredOption("--idempotency-key <key>", "相同工作与材料的稳定幂等键。")
		.requiredOption("--spec-file <path>", "冻结命令、恢复动作与结果文件的 JSON。")
		.option("--project-path <path>", "项目主仓库路径。")
		.action(async (options: { taskId: string; idempotencyKey: string; specFile: string; projectPath?: string }) => {
			await runTaskCommand(async () => {
				const workspaceId = await resolveRegisteredRuntimeWorkspaceId(
					await resolveWorkspaceRepoPath(options.projectPath, process.cwd()),
				);
				return createRuntimeTrpcClient(workspaceId).taskCommandExecution.start.mutate({
					taskId: options.taskId,
					idempotencyKey: options.idempotencyKey,
					specification: taskCommandExecutionSpecificationSchema.parse(
						JSON.parse(await readFile(options.specFile, "utf8")),
					),
				});
			});
		});
	for (const action of ["inspect", "cancel"] as const) {
		commandExecution
			.command(action)
			.requiredOption("--task-id <id>", "任务 ID。")
			.requiredOption("--execution-id <id>", "精确执行 ID。")
			.option("--project-path <path>", "项目主仓库路径。")
			.action(async (options: { taskId: string; executionId: string; projectPath?: string }) => {
				await runTaskCommand(async () => {
					const workspaceId = await resolveRegisteredRuntimeWorkspaceId(
						await resolveWorkspaceRepoPath(options.projectPath, process.cwd()),
					);
					const client = createRuntimeTrpcClient(workspaceId).taskCommandExecution;
					const identity = { taskId: options.taskId, executionId: options.executionId };
					return action === "inspect" ? client.inspect.query(identity) : client.cancel.mutate(identity);
				});
			});
	}

	for (const commandName of ["closure-history", "cancel-closure"] as const) {
		task
			.command(commandName)
			.description(
				commandName === "closure-history"
					? "查询只追加的结案、更正、重开历史及保全状态。"
					: "取消待恢复的结案或清理，保留工作树与归档。",
			)
			.requiredOption("--task-id <id>", "任务 ID。")
			.option("--project-path <path>", "项目主仓库路径。")
			.option("--incarnation-created-at <milliseconds>", "已删卡的 incarnation 时间戳。", Number)
			.action(
				async (options: { taskId: string; projectPath?: string; incarnationCreatedAt?: number }) =>
					await runTaskCommand(async () => {
						const workspace = await resolveRuntimeWorkspace(options.projectPath, process.cwd(), {
							autoCreateIfMissing: false,
						});
						const client = createRuntimeTrpcClient(workspace.workspaceId);
						const current = await client.taskCardAction.readTaskCardWithBoardColumn.query({
							taskId: options.taskId,
						});
						const incarnation =
							options.incarnationCreatedAt ??
							(current.taskCardLookupOutcome === "task_card_found_on_workspace_board"
								? current.taskCardSnapshot.taskCard.createdAt
								: undefined);
						if (incarnation === undefined)
							throw new Error("卡片不存在，请用 --incarnation-created-at 指定原身份以查询持久归档。");
						const request = { taskId: options.taskId, expectedTaskIncarnationCreatedAtEpochMs: incarnation };
						const result =
							commandName === "closure-history"
								? await client.taskCardAction.readTaskClosureHistory.query(request)
								: await client.taskCardAction.cancelTaskClosureOperation.mutate(request);
						return { ok: true, ...result };
					}),
			);
	}

	registerAllProjectsTaskGroupQueryCommands(task, {
		querySnapshot: (input, signal) =>
			createRuntimeTrpcClient(null, {
				retryWhileKanbanRuntimeRestarts: false,
			}).projects.getAllProjectsTaskGroupQuerySnapshot.query(input, { signal }),
		queryEstimatedCostBatch: (input, signal) =>
			createRuntimeTrpcClient(null, {
				retryWhileKanbanRuntimeRestarts: false,
			}).dailyWorkProgressStatistics.getTaskEstimatedCostBatch.query(input, { signal }),
		lookupDeployment,
		listSingleProjectTasks: (options) => listTasks({ cwd: process.cwd(), ...options }),
		runTaskCommand,
	});

	for (const commandName of ["shelve", "unshelve"] as const) {
		task
			.command(commandName)
			.description(commandName === "shelve" ? "搁置任务，保留 Stage 和会话。" : "取消搁置，恢复原 Stage 展示。")
			.requiredOption("--task-id <id>", "任务 ID。")
			.option("--project-path <path>", "项目主仓库路径。")
			.action(async (options: { taskId: string; projectPath?: string }) => {
				await runTaskCommand(async () => {
					const { workspaceId, repoPath: workspaceRepoPath } = await resolveRuntimeWorkspaceRequestTarget(
						options.projectPath,
						process.cwd(),
					);
					const result = await createRuntimeTrpcClient(
						workspaceId,
					).taskCardAction.setTaskCardShelvingStateWithoutSessionSideEffects.mutate({
						taskId: options.taskId,
						...expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget(),
						isShelved: commandName === "shelve",
					});
					const snapshot = result.taskCardSnapshotAfterAction;
					return {
						ok: true,
						workspacePath: workspaceRepoPath,
						boardWasSaved: result.boardWasSaved,
						task: formatTaskRecordWithSessionSummary(
							snapshot.taskCard,
							snapshot.boardColumnIdContainingTaskCard,
							snapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile,
						),
					};
				});
			});
	}

	addTaskEstimatedCostCliOptions(
		task
			.command("get-current-task")
			.option("--target-instance <name|id>", "核对指定机器的部署覆盖，默认本机。")
			.description("按当前会话绑定查询宿主任务；不从 cwd 推测身份，返回结构与 task get 相同。")
			.option("--include-source-request", "显式读取建卡时记录的来源原文。无可核实记录时返回 null。")
			.option(
				"--include-prompt-structure",
				"包含按 Markdown 二级标题拆分的 initialPromptStructure（默认省略以减少重复）。",
			)
			.option("--verbose", "输出完整原始字段（不裁剪 null、基线与冗余扩展结构）。"),
	).action(
		async (
			options: {
				includeSourceRequest?: boolean;
				targetInstance?: string;
				includePromptStructure?: boolean;
				verbose?: boolean;
			} & TaskEstimatedCostCliFlagOptions,
		) => {
			await runTaskCommand(async () => {
				const estimatedCostRequest = resolveTaskEstimatedCostCliRequest(options);
				const taskId = process.env.KANBAN_TASK_ID?.trim();
				const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
				const conversationSessionId = process.env.KANBAN_TASK_CONVERSATION_SESSION_ID?.trim();
				if (!taskId || !projectPath || !conversationSessionId) {
					throw new Error(
						"当前调用环境缺少 KANBAN_TASK_ID、KANBAN_PROJECT_PATH 或 KANBAN_TASK_CONVERSATION_SESSION_ID；不会从 cwd 推测。请用 task get --task-id <id> --project-path <主仓库路径> 显式查询。",
					);
				}
				const workspace = await resolveRuntimeWorkspace(projectPath, process.cwd(), {
					autoCreateIfMissing: false,
				});
				const result = await getTaskFromRuntimeWorkspace(
					workspace,
					taskId,
					conversationSessionId,
					options.includeSourceRequest,
					estimatedCostRequest,
					{ targetInstance: options.targetInstance },
				);
				if (!result)
					throw new Error(`当前会话绑定的 Task "${taskId}" 不在 ${workspace.repoPath}，请显式查询任务。`);
				return projectCompactTaskGetOutput(result, {
					verbose: options.verbose,
					includePromptStructure: options.includePromptStructure,
				});
			});
		},
	);

	task
		.command("search <query>")
		.description("跨设备检索项目所有卡的会话证据，默认不调用模型。")
		.addHelpText(
			"after",
			'\n原句或完整标识符可单独搜。只记得大意时，将关键词用空格分隔，放在同一对引号里，如 task search "草稿 切换 保存"。词项匹配可能只含部分关键词，请核对 hits[].excerpt。',
		)
		.option("--project-path <path>", "选择已登记项目，默认当前项目及同源设备。")
		.option("--all-projects", "扩大至所有可读项目。")
		.option("--include-tool-output", "同时检索工具输出。")
		.option("--task-id <id>", "只搜索范围内的指定卡号，命中仍区分项目和设备。")
		.option("--exclude-task-id <id>", "排除范围内的指定卡号，与 --task-id 互斥。")
		.option("--summary", "紧凑 JSON，保留范围、缺口和 hits[].excerpt 出处，省略标题及排序分。")
		.option("--limit <count>", "最多返回 1 至 20 条证据。", Number, 5)
		.action(
			async (
				query: string,
				options: {
					projectPath?: string;
					allProjects?: boolean;
					includeToolOutput?: boolean;
					limit: number;
					taskId?: string;
					excludeTaskId?: string;
					summary?: boolean;
				},
			) => {
				await runTaskCommand(async () => {
					if (options.allProjects && (options.projectPath || getActivePeerInstanceTaskTarget()))
						throw new Error("--all-projects 与 --project-path 或 --instance 互斥");
					if (options.taskId !== undefined && options.excludeTaskId !== undefined)
						throw new Error("--task-id 与 --exclude-task-id 互斥");
					const id = options.taskId ?? options.excludeTaskId;
					if (id !== undefined && !id.trim()) throw new Error("卡号不能为空");
					const taskFilter =
						id === undefined
							? undefined
							: {
									taskId: id.trim(),
									mode: options.taskId !== undefined ? ("only" as const) : ("exclude" as const),
								};
					const workspaceId = options.allProjects
						? undefined
						: (await resolveRuntimeWorkspaceRequestTarget(options.projectPath, process.cwd())).workspaceId;
					const result = await createRuntimeTrpcClient(null, {
						requestTimeoutMs: 120000,
					}).support.searchTaskEvidence.mutate({
						workspaceId,
						query,
						allProjects: options.allProjects,
						includeToolOutput: options.includeToolOutput,
						limit: options.limit,
						taskFilter,
						verificationRun: Boolean(process.env.KANBAN_VERIFICATION_ID),
					});
					if (
						taskFilter &&
						(result.taskFilter?.taskId !== taskFilter.taskId || result.taskFilter.mode !== taskFilter.mode)
					)
						throw new Error("运行时未确认卡号筛选，请核对版本后重试");
					if (result.coverageStatus === "unavailable")
						return { ok: false, error: "未能检索任何项目，请检查范围、设备连接和访问权限后重试。", ...result };
					if (options.summary)
						return {
							ok: true,
							...result,
							hits: result.hits.map(({ title: _title, score: _score, ...hit }) => hit),
						};
					return { ok: true, ...result };
				}, options.summary);
			},
		);

	addTaskEstimatedCostCliOptions(
		task
			.command("get")
			.option("--target-instance <name|id>", "核对指定机器的部署覆盖，默认本机。")
			.description("Look up a single Kanban task by its task ID, including its task worktree path and state.")
			.requiredOption("--task-id <id>", "Task ID.")
			.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
			.option("--include-prompt-structure", "Include parsed initialPromptStructure sections (omitted by default).")
			.option("--verbose", "Print full unfiltered payload without compact projection."),
	).action(
		async (
			options: {
				taskId: string;
				projectPath?: string;
				targetInstance?: string;
				includePromptStructure?: boolean;
				verbose?: boolean;
			} & TaskEstimatedCostCliFlagOptions,
		) => {
			await runTaskCommand(async () => {
				const estimatedCostRequest = resolveTaskEstimatedCostCliRequest(options);
				return projectCompactTaskGetOutput(
					await getTask({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
						deployment: { targetInstance: options.targetInstance },
						estimatedCostRequest,
					}),
					{
						verbose: options.verbose,
						includePromptStructure: options.includePromptStructure,
					},
				);
			});
		},
	);

	task
		.command("deployment-status")
		.description("只读核对任务在目标机器当前登记部署中的提交覆盖和未匹配提交。")
		.requiredOption("--task-id <id>", "任务 ID")
		.option("--project-path <path>", "来源项目的主仓路径")
		.option("--target-instance <name|id>", "部署目标，默认本机。与来源 --instance 独立。")
		.action(async (options: { taskId: string; projectPath?: string; targetInstance?: string }) =>
			runTaskCommand(() =>
				getTask({
					cwd: process.cwd(),
					taskId: options.taskId,
					projectPath: options.projectPath,
					deployment: { detail: true, targetInstance: options.targetInstance },
				}),
			),
		);
	task
		.command("record-current-task-progress")
		.description("为当前会话增量记录进展，可同时核对更新任务名称与独立简介。")
		.requiredOption("--text <text>", "当前进展（最多 160 字）。")
		.option("--outcome <outcome>", "新条目结果：in_progress | completed | abandoned，默认 in_progress。")
		.option("--progress-entry-id <id>", "默认自动生成，原样重试复用。需要独立记录相同请求时显式指定新 ID。")
		.option("--previous-entry-id <id>", "当前进展身份，取上次回执的 currentProgressEntryId。")
		.option("--previous-outcome <outcome>", "上一条结果：completed | abandoned。")
		.option("--outcome-explanation <text>", "完成或放弃原因。")
		.option("--title <text>", "核对后的任务名称。")
		.option("--subtitle <text>", "可选的发现、方案或结果（最多 120 字），空字符串清除。")
		.option("--description <text>", "独立任务简介，不改 Initial Prompt。")
		.option(
			"--delivery-objective-mutations-json <json>",
			"可选：同步附带跨轮交付目标变更（JSON 数组，须同时传 --expected-task-updated-at）。",
		)
		.option("--implementation-started", "已获准开始实施，核对主标题并提供 description。省略 title 保留原名。")
		.option(
			"--expected-task-updated-at <epoch-ms>",
			"更新概况或交付目标时，照抄 task get-current-task 返回的 task.updatedAt（并发版本，毫秒）。",
			Number,
		)
		.option("--verbose", "输出完整原始 summary 对象（默认仅返回紧凑确认摘要）。")
		.action(
			async (options: {
				text: string;
				outcome?: "in_progress" | "completed" | "abandoned";
				progressEntryId?: string;
				previousEntryId?: string;
				previousOutcome?: string;
				outcomeExplanation?: string;
				title?: string;
				subtitle?: string;
				description?: string;
				deliveryObjectiveMutationsJson?: string;
				implementationStarted?: boolean;
				expectedTaskUpdatedAt?: number;
				verbose?: boolean;
			}) => {
				await runTaskCommand(async () => {
					const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
					const taskId = process.env.KANBAN_TASK_ID?.trim();
					const conversationSessionId = process.env.KANBAN_TASK_CONVERSATION_SESSION_ID?.trim();
					if (!projectPath || !taskId) throw new Error("当前调用环境缺少 Task 身份；不会从 cwd 推测。");
					const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
					const deliveryObjectiveMutations = options.deliveryObjectiveMutationsJson
						? (JSON.parse(options.deliveryObjectiveMutationsJson) as unknown[])
						: undefined;
					const response = await createRuntimeTrpcClient(workspaceId).runtime.recordCurrentTaskProgress.mutate({
						progressEntryId: options.progressEntryId,
						progressText: options.text,
						progressEntryOutcome: options.outcome,
						previousProgressEntryId: options.previousEntryId,
						previousProgressEntryOutcome:
							options.previousOutcome === undefined
								? undefined
								: options.previousOutcome === "completed" || options.previousOutcome === "abandoned"
									? options.previousOutcome
									: (() => {
											throw new Error("previous-outcome 只接受 completed 或 abandoned。");
										})(),
						outcomeExplanation: options.outcomeExplanation,
						taskTitle: options.title,
						taskSubtitle: options.subtitle,
						taskDescription: options.description,
						...(deliveryObjectiveMutations
							? { deliveryObjectiveMutations: deliveryObjectiveMutations as never }
							: {}),
						implementationStarted: options.implementationStarted,
						expectedTaskCardUpdatedAt: options.expectedTaskUpdatedAt,
					});
					return projectCompactProgressMutationOutput(response, {
						verbose: options.verbose,
						taskId,
						conversationSessionId,
					});
				});
			},
		);

	task
		.command("progress-snapshot")
		.description("只读查询任务的长程进度聚合快照（原生计划、回合进展、两级跨轮目标、后台执行、并行设备与实测证据）。")
		.option("--task-id <id>", "目标任务 ID；缺省读取当前会话绑定任务。")
		.option("--project-path <path>", "主仓库路径；缺省使用会话绑定主仓。")
		.action(async (options: { taskId?: string; projectPath?: string }) => {
			await runTaskCommand(async () => {
				const taskId = options.taskId?.trim() || process.env.KANBAN_TASK_ID?.trim();
				const projectPath = options.projectPath?.trim() || process.env.KANBAN_PROJECT_PATH?.trim();
				if (!taskId || !projectPath)
					throw new Error("请提供 --task-id 与 --project-path，或在绑定任务会话中运行。");
				const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
				return await createRuntimeTrpcClient(workspaceId).runtime.getTaskLongRunningProgressSnapshot.query({
					taskId,
				});
			});
		});

	const formatObjectiveMutationOutput = (
		result: {
			ok: true;
			taskId: string;
			taskUpdatedAt: number;
			phases: Array<{
				phaseId: string;
				title: string;
				status: string;
				objectives: Array<{ objectiveId: string; status: string }>;
			}>;
		},
		affectedPhaseId: string | undefined,
		verbose?: boolean,
	) => {
		if (verbose) return result;
		const activePhases = result.phases.filter((phase) => phase.status === "active");
		const archivedPhaseCount = result.phases.length - activePhases.length;
		const affectedPhase = affectedPhaseId
			? result.phases.find((phase) => phase.phaseId === affectedPhaseId)
			: activePhases.at(-1);
		return {
			ok: result.ok,
			taskId: result.taskId,
			taskUpdatedAt: result.taskUpdatedAt,
			activePhaseCount: activePhases.length,
			archivedPhaseCount,
			...(affectedPhase
				? {
						affectedPhase: {
							phaseId: affectedPhase.phaseId,
							title: affectedPhase.title,
							status: affectedPhase.status,
							objectiveCount: affectedPhase.objectives.length,
						},
					}
				: {}),
		};
	};

	const parseObjectiveWriterRole = (raw: string | undefined): "worker" | "orchestrator" => {
		if (raw === undefined || raw === "worker") return "worker";
		if (raw === "orchestrator") return "orchestrator";
		throw new Error(`--writer-role 只接受 worker 或 orchestrator，收到：${raw}`);
	};

	const objectiveCommand = task
		.command("objective")
		.description("低频维护本任务的跨轮两级交付目标（Phase → Objective）；不自动验收、不移列、不投递消息。");

	objectiveCommand
		.command("upsert")
		.description("新增或更新一条跨轮交付目标。")
		.requiredOption("--objective-id <id>", "目标稳定幂等 ID。")
		.requiredOption("--title <text>", "目标简述（≤160 字）。")
		.requiredOption("--status <status>", "状态：open | blocked | achieved | dropped | unknown。")
		.requiredOption("--expected-task-updated-at <epoch-ms>", "最近读取的 task.updatedAt 乐观锁。", Number)
		.option("--phase-id <id>", "所属 Phase ID（缺省为 default）。")
		.option("--phase-title <text>", "新建 Phase 时的标题。")
		.option("--explanation <text>", "状态说明或阻塞原因（≤300 字）。")
		.option("--device <label>", "关联的目标设备标签（如 M4 Mac Mini / WSA）。")
		.option("--clear-device", "清除目标已绑定的设备标签。")
		.option("--writer-role <role>", "写入角色：worker | orchestrator，默认 worker。")
		.option("--verbose", "输出完整阶段列表（默认仅返回紧凑受影响摘要）。")
		.action(
			async (options: {
				objectiveId: string;
				title: string;
				status: "open" | "blocked" | "achieved" | "dropped" | "unknown";
				expectedTaskUpdatedAt: number;
				phaseId?: string;
				phaseTitle?: string;
				explanation?: string;
				device?: string;
				clearDevice?: boolean;
				writerRole?: "worker" | "orchestrator";
				verbose?: boolean;
			}) => {
				await runTaskCommand(async () => {
					const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
					const taskId = process.env.KANBAN_TASK_ID?.trim();
					if (!projectPath || !taskId) throw new Error("当前调用环境缺少 Task 身份；不会从 cwd 推测。");
					const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
					const result = await createRuntimeTrpcClient(workspaceId).runtime.mutateTaskDeliveryObjectives.mutate({
						taskId,
						expectedTaskCardUpdatedAt: options.expectedTaskUpdatedAt,
						writerRole: parseObjectiveWriterRole(options.writerRole),
						mutations: [
							{
								action: "upsert_objective",
								phaseId: options.phaseId,
								phaseTitle: options.phaseTitle,
								objectiveId: options.objectiveId,
								title: options.title,
								status: options.status,
								statusExplanation: options.explanation,
								targetDeviceLabel: options.clearDevice ? null : options.device,
							},
						],
					});
					return formatObjectiveMutationOutput(result, options.phaseId ?? "default", options.verbose);
				});
			},
		);

	objectiveCommand
		.command("upsert-phase")
		.description("新建或更新一个交付阶段（Phase）标题与摘要。")
		.requiredOption("--phase-id <id>", "Phase ID。")
		.requiredOption("--title <text>", "Phase 标题（≤120 字）。")
		.requiredOption("--expected-task-updated-at <epoch-ms>", "最近读取的 task.updatedAt 乐观锁。", Number)
		.option("--summary <text>", "阶段说明（≤300 字）。")
		.option("--writer-role <role>", "写入角色：worker | orchestrator，默认 worker。")
		.option("--verbose", "输出完整阶段列表。")
		.action(
			async (options: {
				phaseId: string;
				title: string;
				expectedTaskUpdatedAt: number;
				summary?: string;
				writerRole?: "worker" | "orchestrator";
				verbose?: boolean;
			}) => {
				await runTaskCommand(async () => {
					const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
					const taskId = process.env.KANBAN_TASK_ID?.trim();
					if (!projectPath || !taskId) throw new Error("当前调用环境缺少 Task 身份；不会从 cwd 推测。");
					const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
					const result = await createRuntimeTrpcClient(workspaceId).runtime.mutateTaskDeliveryObjectives.mutate({
						taskId,
						expectedTaskCardUpdatedAt: options.expectedTaskUpdatedAt,
						writerRole: parseObjectiveWriterRole(options.writerRole),
						mutations: [
							{
								action: "upsert_phase",
								phaseId: options.phaseId,
								title: options.title,
								summary: options.summary,
							},
						],
					});
					return formatObjectiveMutationOutput(result, options.phaseId, options.verbose);
				});
			},
		);

	objectiveCommand
		.command("remove")
		.description("从指定阶段移除一条跨轮交付目标。")
		.requiredOption("--phase-id <id>", "所属 Phase ID。")
		.requiredOption("--objective-id <id>", "要移除的目标 ID。")
		.requiredOption("--expected-task-updated-at <epoch-ms>", "最近读取的 task.updatedAt 乐观锁。", Number)
		.option("--writer-role <role>", "写入角色：worker | orchestrator，默认 worker。")
		.option("--verbose", "输出完整阶段列表。")
		.action(
			async (options: {
				phaseId: string;
				objectiveId: string;
				expectedTaskUpdatedAt: number;
				writerRole?: "worker" | "orchestrator";
				verbose?: boolean;
			}) => {
				await runTaskCommand(async () => {
					const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
					const taskId = process.env.KANBAN_TASK_ID?.trim();
					if (!projectPath || !taskId) throw new Error("当前调用环境缺少 Task 身份；不会从 cwd 推测。");
					const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
					const result = await createRuntimeTrpcClient(workspaceId).runtime.mutateTaskDeliveryObjectives.mutate({
						taskId,
						expectedTaskCardUpdatedAt: options.expectedTaskUpdatedAt,
						writerRole: parseObjectiveWriterRole(options.writerRole),
						mutations: [
							{
								action: "remove_objective",
								phaseId: options.phaseId,
								objectiveId: options.objectiveId,
							},
						],
					});
					return formatObjectiveMutationOutput(result, options.phaseId, options.verbose);
				});
			},
		);

	objectiveCommand
		.command("archive-phase")
		.description("折叠归档一个已完成的交付阶段（释放活跃视口并保留可展开历史）。")
		.requiredOption("--phase-id <id>", "要归档的 Phase ID。")
		.requiredOption("--expected-task-updated-at <epoch-ms>", "最近读取的 task.updatedAt 乐观锁。", Number)
		.option("--summary <text>", "阶段归档收口说明（≤300 字）。")
		.option("--writer-role <role>", "写入角色：worker | orchestrator，默认 worker。")
		.option("--verbose", "输出完整阶段列表。")
		.action(
			async (options: {
				phaseId: string;
				expectedTaskUpdatedAt: number;
				summary?: string;
				writerRole?: "worker" | "orchestrator";
				verbose?: boolean;
			}) => {
				await runTaskCommand(async () => {
					const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
					const taskId = process.env.KANBAN_TASK_ID?.trim();
					if (!projectPath || !taskId) throw new Error("当前调用环境缺少 Task 身份；不会从 cwd 推测。");
					const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
					const result = await createRuntimeTrpcClient(workspaceId).runtime.mutateTaskDeliveryObjectives.mutate({
						taskId,
						expectedTaskCardUpdatedAt: options.expectedTaskUpdatedAt,
						writerRole: parseObjectiveWriterRole(options.writerRole),
						mutations: [
							{
								action: "archive_phase",
								phaseId: options.phaseId,
								summary: options.summary,
							},
						],
					});
					return formatObjectiveMutationOutput(result, options.phaseId, options.verbose);
				});
			},
		);

	objectiveCommand
		.command("reopen-phase")
		.description("重新展开已归档的交付阶段。")
		.requiredOption("--phase-id <id>", "要重开的 Phase ID。")
		.requiredOption("--expected-task-updated-at <epoch-ms>", "最近读取的 task.updatedAt 乐观锁。", Number)
		.option("--writer-role <role>", "写入角色：worker | orchestrator，默认 worker。")
		.option("--verbose", "输出完整阶段列表。")
		.action(
			async (options: {
				phaseId: string;
				expectedTaskUpdatedAt: number;
				writerRole?: "worker" | "orchestrator";
				verbose?: boolean;
			}) => {
				await runTaskCommand(async () => {
					const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
					const taskId = process.env.KANBAN_TASK_ID?.trim();
					if (!projectPath || !taskId) throw new Error("当前调用环境缺少 Task 身份；不会从 cwd 推测。");
					const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
					const result = await createRuntimeTrpcClient(workspaceId).runtime.mutateTaskDeliveryObjectives.mutate({
						taskId,
						expectedTaskCardUpdatedAt: options.expectedTaskUpdatedAt,
						writerRole: parseObjectiveWriterRole(options.writerRole),
						mutations: [{ action: "reopen_phase", phaseId: options.phaseId }],
					});
					return formatObjectiveMutationOutput(result, options.phaseId, options.verbose);
				});
			},
		);

	for (const commandName of ["set-current-work-phase-goal", "clear-current-work-phase-goal"] as const) {
		const command = task
			.command(commandName)
			.description("按调用环境身份更新当前对话的阶段目标。")
			.option("--verbose", "输出完整原始 summary 对象（默认仅返回紧凑确认摘要）。");
		if (commandName === "set-current-work-phase-goal")
			command.requiredOption("--goal <text>", "阶段目标（最多 160 字）。");
		command.action(async (options: { goal?: string; verbose?: boolean }) => {
			await runTaskCommand(async () => {
				const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
				const taskId = process.env.KANBAN_TASK_ID?.trim();
				const conversationSessionId = process.env.KANBAN_TASK_CONVERSATION_SESSION_ID?.trim();
				if (!projectPath || !taskId) throw new Error("当前调用环境缺少 Task 身份；不会从 cwd 推测。");
				const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
				const response = await createRuntimeTrpcClient(workspaceId).runtime.setCurrentWorkPhaseGoal.mutate({
					goal: commandName === "clear-current-work-phase-goal" ? null : (options.goal ?? ""),
				});
				return projectCompactProgressMutationOutput(response, {
					verbose: options.verbose,
					taskId,
					conversationSessionId,
				});
			});
		});
	}

	task
		.command("rename-current-task")
		.description("按调用环境身份给自己的 Task 改名，并记录原因。")
		.option("--title <text>", "新名称（最多 80 字），只改副标题时省略。")
		.option("--subtitle <text>", "副标题，留空字符串可清除。")
		.requiredOption("--reason <text>", "改名原因（最多 500 字）。")
		.action(async (options: { title?: string; subtitle?: string; reason: string }) => {
			await runTaskCommand(async () => {
				const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
				if (!projectPath || !process.env.KANBAN_TASK_ID?.trim()) {
					throw new Error("当前调用环境缺少 KANBAN_TASK_ID 或 KANBAN_PROJECT_PATH；不会从 cwd 推测。 ");
				}
				const workspaceId = await resolveRegisteredRuntimeWorkspaceId(projectPath);
				const renamed = await createRuntimeTrpcClient(workspaceId).taskCardAction.renameCurrentTask.mutate({
					title: options.title,
					reason: options.reason,
					taskSubtitle: options.subtitle,
				});
				return { ok: true, task: renamed.taskCardSnapshotAfterAction.taskCard };
			});
		});

	task
		.command("create")
		.description("在 Backlog 创建具有独立目标和生命周期的 Task。")
		.addHelpText(
			"after",
			`\n${INDEPENDENT_TASK_CREATION_GUIDANCE}
当前会话内部的分工可考虑 Subagent；同 Task 内与主线互补、适合共享工作目录且受益于用户独立参与的协作可考虑 task conversation-session create。
${AGENT_WORK_DELEGATION_SELECTION_CAVEAT}`,
		)
		.option("--title <text>", "Task title.")
		.option("--subtitle <text>", "可选的发现、方案或结果（最多 120 字），空字符串清除。")
		.option("--description <text>", "独立任务简介：问题、范围与当前方案。")
		.option("--backlog-task-start-readiness-conditions-text <text>", "适合开启的条件；自然语言声明，空字符串清除。")
		.option("--model <id>", "单次模型覆盖，缺省采用 Agent 当前默认配置。")
		.option(
			"--prompt <text>",
			"Task prompt text (optional when --agent-session-initialization-id or --parent-session-id is provided).",
		)
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.option("--base-ref <branch>", "Task base branch/ref.")
		.option("--start-in-plan-mode [value]", "创建必须显式选择 true 或 false；单独旗标表示 true。")
		.option(
			"--task-agent-permission-mode <mode>",
			`Agent permission tier: ${VALID_TASK_AGENT_PERMISSION_MODES.join(" | ")}.`,
		)
		.addOption(retiredGitAutomationOption("--auto-review-enabled [value]"))
		.addOption(retiredGitAutomationOption("--auto-review-mode <mode>"))
		.option("--agent-id <id>", "Agent override, for example claude, codex, antigravity, or default.")
		.option(
			"--agent-session-initialization-id <uuid>",
			"Existing Claude, Codex, Cursor, or Antigravity session UUID. Requires explicitly passing --agent-session-initialization-mode.",
		)
		.option(
			"--agent-session-initialization-mode <mode>",
			"Required when --agent-session-initialization-id is set: resume_existing_session (alias: resume, bring an external session into Kanban; writes source session on Claude/Codex/Antigravity, copies local chat store on new Cursor worktrees) | fork_existing_session (alias: fork, branch context into a new independent session leaving source untouched; unsupported on Cursor).",
		)
		.option("--parent-session-id <uuid>", "Codex parent session id; agent launcher will run `codex fork <uuid>`.")
		.option("--worktree-mode <mode>", `Worktree mode: ${VALID_WORKTREE_MODES.join(" | ")}. Defaults to branch.`)
		.option("--prep-file-path <path>", "Absolute path to a dispatch prep file persisted on the task.")
		.option(
			"--preview",
			"Resolve every effective setting and report warnings without creating anything. Read-only: it does not even register the project.",
		)
		.option(
			"--expect-resolved-settings-fingerprint <hash>",
			"Fail closed (create nothing, exit 1) unless the resolved settings still hash to this value from an earlier --preview.",
		)
		.option(
			"--idempotency-key <key>",
			"仅与 --instance 一起使用：这一次建卡意图的稳定键。省略时 CLI 按发起会话、目标项目与建卡内容自动生成，原样重跑同一条命令只会得到同一张卡；要刻意建两张内容相同的卡时给不同的键。",
		)
		.option("--verbose", "输出完整原始建卡响应（包含 baseRefProvenance 与全部 null 字段）。")
		.action(
			async (options: {
				idempotencyKey?: string;
				model?: string;
				title?: string;
				subtitle?: string;
				description?: string;
				backlogTaskStartReadinessConditionsText?: string;
				prompt?: string;
				projectPath?: string;
				baseRef?: string;
				startInPlanMode?: unknown;
				taskAgentPermissionMode?: string;
				agentId?: string;
				agentSessionInitializationId?: string;
				agentSessionInitializationMode?: string;
				parentSessionId?: string;
				worktreeMode?: string;
				prepFilePath?: string;
				preview?: boolean;
				expectResolvedSettingsFingerprint?: string;
				verbose?: boolean;
			}) => {
				await runTaskCommand(async () => {
					const taskAgentSessionInitialization =
						buildTaskAgentSessionInitialization({
							agentId: parseAgentId(options.agentId),
							sourceSessionId: parseAgentSessionInitializationIdCliOption(options.agentSessionInitializationId, {
								allowInherit: false,
							}),
							sourceSessionReuseMode: parseAgentSessionInitializationModeCliOption(
								options.agentSessionInitializationMode,
							),
						}) ?? undefined;
					const parentSessionId = options.parentSessionId?.trim() || undefined;
					const prompt = options.prompt ?? "";
					const parsedAgentId = parseAgentId(options.agentId) ?? undefined;
					if (
						!prompt.trim() &&
						!doesTaskCardAllowEmptyPrompt({
							agentId: parsedAgentId,
							taskAgentSessionInitialization,
							parentSessionId,
						})
					) {
						throw new Error(
							"task create requires --prompt unless --agent-session-initialization-id (or a valid Codex --parent-session-id UUID) is provided.",
						);
					}
					const taskCreateCommandInput: TaskCreateCommandInput = {
						modelId: options.model,
						cwd: process.cwd(),
						title: options.title,
						taskSubtitle: options.subtitle,
						taskDescription: options.description,
						backlogTaskStartReadinessConditionsText: options.backlogTaskStartReadinessConditionsText,
						prompt,
						projectPath: options.projectPath,
						baseRef: options.baseRef,
						startInPlanMode: parseOptionalBooleanOption(options.startInPlanMode, "--start-in-plan-mode"),
						taskAgentPermissionMode: parseTaskAgentPermissionMode(options.taskAgentPermissionMode),
						agentId: parseAgentId(options.agentId) ?? undefined,
						taskAgentSessionInitialization,
						parentSessionId,
						worktreeMode: parseWorktreeMode(options.worktreeMode),
						prepFilePath: options.prepFilePath?.trim() || undefined,
						expectResolvedSettingsFingerprint: options.expectResolvedSettingsFingerprint?.trim() || undefined,
					};
					const peerInstanceTarget = getActivePeerInstanceTaskTarget();
					if (peerInstanceTarget) {
						const result = await createTaskOnPeerInstance(peerInstanceTarget, taskCreateCommandInput, {
							idempotencyKey: options.idempotencyKey,
							preview: options.preview ?? false,
						});
						return projectCompactTaskCreateOutput(result, {
							verbose: options.verbose,
							isPreview: options.preview,
						});
					}
					if (options.idempotencyKey !== undefined) {
						throw new Error("--idempotency-key 只用于 --instance 指向其他实例的建卡。");
					}
					const result = options.preview
						? await previewTaskCreate(taskCreateCommandInput)
						: await createTask(taskCreateCommandInput);
					return projectCompactTaskCreateOutput(result, {
						verbose: options.verbose,
						isPreview: options.preview,
					});
				});
			},
		);

	task
		.command("update")
		.description("Update an existing task.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--title <text>", "Replacement task title.")
		.option("--subtitle <text>", "可选的发现、方案或结果（最多 120 字），空字符串清除。")
		.option("--description <text>", "独立任务简介；空字符串清除，不修改 Initial Prompt。")
		.option("--backlog-task-start-readiness-conditions-text <text>", "适合开启的条件；自然语言声明，空字符串清除。")
		.option("--prompt <text>", "Replacement task prompt.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.option("--base-ref <branch>", "Replacement base branch/ref.")
		.option("--start-in-plan-mode [value]", "Set plan mode (true|false). Flag-only implies true.")
		.option(
			"--task-agent-permission-mode <mode>",
			`Agent permission tier: ${VALID_TASK_AGENT_PERMISSION_MODES.join(" | ")}.`,
		)
		.addOption(retiredGitAutomationOption("--auto-review-enabled [value]"))
		.addOption(retiredGitAutomationOption("--auto-review-mode <mode>"))
		.option("--agent-id <id>", 'Agent override, for example claude, codex, or antigravity. Use "default" to clear.')
		.option(
			"--agent-session-initialization-id <uuid>",
			'Existing Claude, Codex, Cursor, or Antigravity session UUID (requires explicitly passing --agent-session-initialization-mode). Use "inherit" to clear.',
		)
		.option(
			"--agent-session-initialization-mode <mode>",
			"Required when --agent-session-initialization-id is set (or alone to switch existing mode): resume_existing_session (alias: resume, bring an external session into Kanban / continue source session; copies local chat store on new Cursor worktrees) | fork_existing_session (alias: fork, branch context into a new independent session leaving source untouched; unsupported on Cursor).",
		)
		.option(
			"--parent-session-id <uuid>",
			'Codex parent session id; agent launcher will run `codex fork <uuid>`. Use "inherit" to clear.',
		)
		.option("--worktree-mode <mode>", `Worktree mode: ${VALID_WORKTREE_MODES.join(" | ")}. Use "inherit" to clear.`)
		.option(
			"--prep-file-path <path>",
			'Absolute path to a dispatch prep file persisted on the task. Use "inherit" to clear.',
		)
		.action(
			async (options: {
				taskId: string;
				title?: string;
				subtitle?: string;
				description?: string;
				backlogTaskStartReadinessConditionsText?: string;
				prompt?: string;
				projectPath?: string;
				baseRef?: string;
				startInPlanMode?: unknown;
				taskAgentPermissionMode?: string;
				agentId?: string;
				agentSessionInitializationId?: string;
				agentSessionInitializationMode?: string;
				parentSessionId?: string;
				worktreeMode?: string;
				prepFilePath?: string;
			}) => {
				await runTaskCommand(
					async () =>
						await updateTaskCommand({
							cwd: process.cwd(),
							taskId: options.taskId,
							title: options.title,
							taskSubtitle: options.subtitle,
							taskDescription: options.description,
							backlogTaskStartReadinessConditionsText: options.backlogTaskStartReadinessConditionsText,
							projectPath: options.projectPath,
							prompt: options.prompt,
							baseRef: options.baseRef,
							startInPlanMode: parseOptionalBooleanOption(options.startInPlanMode, "--start-in-plan-mode"),
							taskAgentPermissionMode: parseTaskAgentPermissionMode(options.taskAgentPermissionMode),
							agentId: parseAgentId(options.agentId),
							taskAgentSessionInitializationId: parseAgentSessionInitializationIdCliOption(
								options.agentSessionInitializationId,
								{ allowInherit: true },
							),
							taskAgentSessionInitializationMode: parseAgentSessionInitializationModeCliOption(
								options.agentSessionInitializationMode,
							),
							parentSessionId: parseOptionalStringOrInherit(options.parentSessionId),
							worktreeMode: parseOptionalWorktreeModeOrInherit(options.worktreeMode),
							prepFilePath: parseOptionalStringOrInherit(options.prepFilePath),
						}),
				);
			},
		);

	addPostDeployVerificationUncheckedChecklistItemClosureReasonCliOptions(
		task
			.command("trash")
			.aliases(["done", "close"])
			.option("--outcome <value>", `结案结果：${Object.keys(TASK_CLOSURE_OUTCOME_LABELS).join(" | ")}`)
			.option("--reason <text>", "结案原因或判断依据。")
			.option("--authorization-source <text>", "用户取消的授权来源。")
			.option("--successor-workspace-id <id>", "承接任务所属项目 ID。")
			.option("--successor-task-id <id>", "承接或替代任务 ID。")
			.option(
				"--evidence <text>",
				"验收或判断证据，可重复。",
				(value: string, previous: string[]) => [...previous, value],
				[],
			)
			.option("--accepted-deliverables-file <path>", "已接受成果 JSON 数组，每项含 description 与 evidence。")
			.option(
				"--preserve-path <path>",
				"显式保全任务目录内路径，可含 ignored 文件，可重复。",
				(value: string, previous: string[]) => [...previous, value],
				[],
			)
			.option("--request-id <uuid>", "稳定请求 ID，网络重试时复用。")
			.option("--correct-existing", "仅补记或更正已结案结果，不执行工作树清理。Forbidden with --instance.")
			.description(
				"Move a task or an entire column to done and clean up task workspaces. Tasks awaiting Post-Deploy Verification with unchecked items need a closure reason for each. With --instance, only single-card closure (--task-id) is supported; --column, --project-path, --preserve-path, and --correct-existing are forbidden.",
			)
			.option("--task-id <id>", "Task ID (required with --instance).")
			.option(
				"--column <column>",
				"Column to move to done: backlog | in_progress | review | done. trash is also accepted. Forbidden with --instance.",
				parseListColumn,
			)
			.option(
				"--project-path <path>",
				"Workspace path. Defaults to current directory workspace. Forbidden with --instance (use --project instead).",
			),
	).action(
		async (
			options: {
				taskId?: string;
				column?: ListTaskColumn;
				projectPath?: string;
			} & PostDeployVerificationUncheckedChecklistItemClosureReasonCliOptions &
				TaskClosureCliOptions,
		) => {
			await runTaskCommand(
				async () =>
					await trashTask({
						cwd: process.cwd(),
						closureOptions: options,
						taskId: options.taskId,
						column: options.column,
						projectPath: options.projectPath,
						postDeployVerificationDoneEntryClosure:
							await parsePostDeployVerificationDoneEntryClosureFromCliOptions(options, process.cwd()),
					}),
			);
		},
	);

	task
		.command("delete")
		.description(
			"Permanently delete a task or every task in a column. With --instance, only single-card deletion is allowed: requires --task-id and --expect-task-incarnation <createdAt>; --column and --project-path are forbidden.",
		)
		.option("--task-id <id>", "Task ID to permanently delete (required with --instance).")
		.option(
			"--column <column>",
			"Column to bulk-delete: backlog | in_progress | review | done. trash is also accepted. Forbidden with --instance.",
			parseListColumn,
		)
		.option(
			"--project-path <path>",
			"Workspace path. Defaults to current directory workspace. Forbidden with --instance (use --project instead).",
		)
		.action(async (options: { taskId?: string; column?: ListTaskColumn; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await deleteTaskCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						column: options.column,
						projectPath: options.projectPath,
					}),
			);
		});
	registerTaskNativeHistoryAuditCommand(task, runTaskCommand);
	registerTaskIncidentHistoryCommand(task, {
		queryRuntime: (workspaceId, input, timeoutMs) =>
			createRuntimeTrpcClient(workspaceId, {
				requestTimeoutMs: timeoutMs,
				retryWhileKanbanRuntimeRestarts: false,
			}).runtime.getTaskIncidentHistory.query(input),
		runTaskCommand,
	});
	registerTaskRvfHistoryCommand(task, {
		queryRuntime: (workspaceId, input, timeoutMs) =>
			createRuntimeTrpcClient(workspaceId, {
				requestTimeoutMs: timeoutMs,
				retryWhileKanbanRuntimeRestarts: false,
			}).runtime.getTaskRvfHistory.query(input),
		runTaskCommand,
	});

	task
		.command("message")
		.description("Inject a follow-up user message into an active task agent session.")
		.option("--project-path <path>", "Workspace path for the Kanban project. Required unless --instance is used.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--prompt-file <path>", "UTF-8 file containing the complete follow-up message.")
		.option("--prompt <text>", "Follow-up message text.")
		.requiredOption("--source <source>", "Message source label.")
		.requiredOption("--idempotency-key <key>", "Task-scoped idempotency key.")
		.option("--attempt-id <id>", "目标任务所属的会话 ID；省略时选择当前主会话。")
		.option(
			"--wait-for-terminal-status",
			"Block until the delivery reaches a terminal status (or --wait-timeout-ms elapses). Timing out is not a failure: the reported status is still the true current one.",
		)
		.option(
			"--wait-timeout-ms <ms>",
			"Timeout for --wait-for-terminal-status. Defaults to 30000. Clamped to the CLI hard timeout (KANBAN_CLI_HARD_TIMEOUT_MS, default 35000) minus a small margin, so the command always prints its JSON receipt instead of being killed with exit code 124. Raise KANBAN_CLI_HARD_TIMEOUT_MS to actually wait longer.",
		)
		.option(
			"--deliver-when-agent-idle",
			"Queue the message in Kanban's durable prompt queue and hand it to the terminal only once the agent is idle (not generating, not parked awaiting background work, not waiting on a question/plan/permission). Requires --max-wait-for-agent-idle-ms. The receipt stays accepted_pending_submit_confirmation while queued.",
		)
		.option(
			"--require-native-independent-user-turn-for-session <session-id>",
			"仅在绑定的当前 Codex TUI 原生回合完成后投递；必须同时使用空闲投递参数。",
		)
		.option(
			"--max-wait-for-agent-idle-ms <ms>",
			"With --deliver-when-agent-idle: expire after this many milliseconds (at most 86400000) without dispatch. Check terminal_delivery_failure_detail for the observed blocker.",
		)
		.action(
			async (options: {
				projectPath: string;
				taskId: string;
				promptFile?: string;
				prompt?: string;
				source: string;
				idempotencyKey: string;
				attemptId?: string;
				waitForTerminalStatus?: boolean;
				waitTimeoutMs?: string;
				deliverWhenAgentIdle?: boolean;
				maxWaitForAgentIdleMs?: string;
				requireNativeIndependentUserTurnForSession?: string;
			}) => {
				await runTaskCommand(
					async () =>
						await sendTaskMessageCommand({
							unpaired,
							cwd: process.cwd(),
							projectPath: options.projectPath,
							taskId: options.taskId,
							promptFile: options.promptFile,
							prompt: options.prompt,
							source: options.source,
							idempotencyKey: options.idempotencyKey,
							attemptId: options.attemptId,
							waitForTerminalStatus: options.waitForTerminalStatus ?? false,
							...(options.waitTimeoutMs
								? { waitTimeoutMs: parsePositiveIntegerOption(options.waitTimeoutMs, "--wait-timeout-ms") }
								: {}),
							deliverWhenAgentIdle: options.deliverWhenAgentIdle ?? false,
							requiredNativeIndependentUserTurnSessionId: options.requireNativeIndependentUserTurnForSession,
							...(options.maxWaitForAgentIdleMs
								? {
										maxWaitForAgentIdleMs: parsePositiveIntegerOption(
											options.maxWaitForAgentIdleMs,
											"--max-wait-for-agent-idle-ms",
										),
									}
								: {}),
						}),
				);
			},
		);

	task
		.command("message-outbox")
		.description("列出本机发往其他实例的程序消息与最近回执，只读本机记录。")
		.option("--unresolved", "仅显示尚无送达证据的消息，含已受理、失败和未知。")
		.option("--limit <n>", "最多列出多少行，默认全部，最多 2000。")
		.action(async (options: { limit?: string; unresolved?: boolean }) => {
			await runTaskCommand(async () => ({
				ok: true,
				...(await createRuntimeTrpcClient(null).peerInstanceAccess.listOutboundTaskMessages.query({
					unresolved: options.unresolved,
					limit: options.limit ? parsePositiveIntegerOption(options.limit, "--limit") : undefined,
				})),
			}));
		});

	task
		.command("message-status")
		.description("Read the honest delivery status of a previously injected task message.")
		.option("--project-path <path>", "Workspace path for the Kanban project. Required unless --instance is used.")
		.requiredOption("--task-id <id>", "Task ID.")
		.requiredOption("--idempotency-key <key>", "Task-scoped idempotency key of the injected message.")
		.action(async (options: { projectPath: string; taskId: string; idempotencyKey: string }) => {
			await runTaskCommand(
				async () =>
					await readTaskMessageStatusCommand({
						cwd: process.cwd(),
						projectPath: options.projectPath,
						taskId: options.taskId,
						idempotencyKey: options.idempotencyKey,
					}),
			);
		});

	task
		.command("message-cancel")
		.description("Cancel an in-flight task message delivery that has not reached the terminal yet.")
		.requiredOption("--project-path <path>", "Workspace path for the Kanban project.")
		.requiredOption("--task-id <id>", "Task ID.")
		.requiredOption("--idempotency-key <key>", "Task-scoped idempotency key of the injected message.")
		.action(async (options: { projectPath: string; taskId: string; idempotencyKey: string }) => {
			await runTaskCommand(
				async () =>
					await cancelTaskMessageCommand({
						cwd: process.cwd(),
						projectPath: options.projectPath,
						taskId: options.taskId,
						idempotencyKey: options.idempotencyKey,
					}),
			);
		});

	task
		.command("start")
		.description(
			"Start a never-launched task session and move the task to in_progress. Tasks with a prior conversation are refused; use `task resume`.",
		)
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.option(
			"--override-unmet-backlog-start-conditions-operation-id <uuid>",
			"显式覆盖当前复核中未满足的条件，须同时提供原因。",
		)
		.option(
			"--override-unmet-backlog-start-conditions-reason <text>",
			"覆盖开启条件的原因；不覆盖权限、Stop 或缺证门禁。",
		)
		.option(
			"--discard-prior-conversation",
			"放弃主会话的既往对话，以 Initial Prompt 全新开局。只在 `task resume` 确认接不上、且用户同意放弃旧对话时使用。",
		)
		.action(
			async (options: {
				taskId: string;
				projectPath?: string;
				overrideUnmetBacklogStartConditionsOperationId?: string;
				overrideUnmetBacklogStartConditionsReason?: string;
				discardPriorConversation?: boolean;
			}) => {
				await runTaskCommand(
					async () =>
						await startTask({
							cwd: process.cwd(),
							taskId: options.taskId,
							projectPath: options.projectPath,
							overrideUnmetBacklogStartConditionsOperationId:
								options.overrideUnmetBacklogStartConditionsOperationId,
							overrideUnmetBacklogStartConditionsReason: options.overrideUnmetBacklogStartConditionsReason,
							discardPriorConversation: options.discardPriorConversation === true,
						}),
				);
			},
		);

	task
		.command("resume")
		.description(
			"按记录的原生会话续接任务的主 agent 会话（同界面 Restart this agent session）：不重投 Initial Prompt、不移列；Done 之外的列可用，显式 Stop 仍有效。",
		)
		.requiredOption("--task-id <id>", "任务 ID。")
		.option("--project-path <path>", "项目主仓库路径，默认取当前目录所属项目。")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await resumeTask({ cwd: process.cwd(), taskId: options.taskId, projectPath: options.projectPath }),
			);
		});

	for (const commandName of ["assess-backlog-start-readiness", "get-backlog-start-readiness-report"] as const) {
		task
			.command(commandName)
			.description(
				commandName === "assess-backlog-start-readiness"
					? "仅评估 Backlog 的开启条件与需求漂移，不启动 Agent。"
					: "查询持久保存的 Backlog 开启复核报告。复核建议仅供核验，不代表用户指令。",
			)
			.requiredOption("--task-id <id>", "任务 ID。")
			.option("--project-path <path>", "所属主仓库路径。")
			.action(async (options: { taskId: string; projectPath?: string }) => {
				await runTaskCommand(async () => {
					const repositoryPath = await resolveWorkspaceRepoPath(options.projectPath, process.cwd());
					const workspaceId = await resolveRegisteredRuntimeWorkspaceId(repositoryPath);
					const actions = createRuntimeTrpcClient(workspaceId).taskCardAction;
					const result =
						commandName === "assess-backlog-start-readiness"
							? await actions.assessBacklogTaskStartReadiness.mutate({ taskId: options.taskId })
							: await actions.readBacklogTaskStartReadinessReport.query({ taskId: options.taskId });
					return {
						ok: true,
						reviewNotice,
						...result,
					};
				});
			});
	}

	task
		.command("park")
		.description(
			"Mark a task as awaiting dispatched background work so its next bare Stop does not fire a ready-for-review notification. Await this OK before letting the agent end its turn.",
		)
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--label <text>", "Optional human-readable label (e.g. the dispatched child task id).")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; label?: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await parkTask({
						cwd: process.cwd(),
						taskId: options.taskId,
						label: options.label,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("unpark")
		.description("Explicitly clear a task's awaiting-dispatched-background-work park marker (idempotent).")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await unparkTask({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("is-parked")
		.description("Report whether a task is currently parked awaiting dispatched background work.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await isTaskParkedCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});
}
