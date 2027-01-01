import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { TRPCClient } from "@trpc/client";
import type { Command } from "commander";
import { z } from "zod";
import { buildProgressiveHistoryInspectIndex } from "../agent-session-history/session-progressive-context-bundle";
import {
	AGENT_WORK_DELEGATION_SELECTION_CAVEAT,
	SAME_TASK_COLLABORATION_SESSION_CREATION_GUIDANCE,
} from "../core/agent-work-delegation-selection-guidance";
import {
	independentTaskContextInheritanceSchema,
	independentTaskWorktreeSourceSchema,
	type RuntimeAgentId,
	type RuntimeTaskAgentPermissionMode,
	type RuntimeTaskChatMessage,
	type RuntimeTaskConversationSessionGetResponse,
	type RuntimeTaskTerminalAgentModelOverrideSettings,
	type RuntimeWorkspaceStateResponse,
	runtimeAgentIdSchema,
	runtimeTaskAgentPermissionModeSchema,
	runtimeTaskConversationSessionCreateRequestSchema,
	runtimeTaskConversationSessionRenameRequestSchema,
	runtimeTaskConversationSessionReportRequestSchema,
	runtimeTerminalAgentModelSelectionAgentIdSchema,
} from "../core/api-contract";
import { assertCreationPlanModeWasExplicitlySelected } from "../core/creation-startup-settings";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { resolveRegisteredWorkspaceScopeByIdWithoutGitProbe } from "../state/workspace-state";
import { safeText } from "../task-indexing-support/safe-evidence-text";
import type { RuntimeAppRouter } from "../trpc/app-router";
import {
	addTaskEstimatedCostCliOptions,
	resolveTaskEstimatedCostCliRequest,
	type TaskEstimatedCostCliFlagOptions,
} from "./task-estimated-cost-cli-options";

interface TaskConversationSessionCommandDependencies {
	resolveWorkspace(projectPath: string | undefined): Promise<string>;
	createClient(workspaceId: string | null, options?: { requestTimeoutMs?: number }): TRPCClient<RuntimeAppRouter>;
	run(handler: () => Promise<Record<string, unknown>>): Promise<void>;
}

interface TaskConversationSessionCommandOptions extends TaskEstimatedCostCliFlagOptions {
	workspaceId?: string;
	taskId?: string;
	projectPath?: string;
	sessionId?: string;
	idempotencyKey?: string;
	role?: string;
	contextSource?: string;
	agent?: string;
	message?: string;
	messageFile?: string;
	requestFile?: string;
	reason?: string;
	targetSession?: string;
	cursor?: string;
	startInPlanMode?: boolean | string;
	taskAgentPermissionMode?: string;
	model?: string;
	transport?: string;
	executionInstance?: string;
	name?: string;
	preview?: boolean;
	taskIncarnation?: string;
	creatorSessionId?: string;
	expectedNativeSessionId?: string;
	nameVersion?: string;
	requestId?: string;
	contextInheritance?: string;
	worktreeSource?: string;
	description?: string;
	descriptionFile?: string;
	title?: string;
	prompt?: string;
	promptFile?: string;
	agentId?: string;
	codexReasoningEffort?: string;
	modelProviderId?: string;
	generationSource?: string;
	generateDraft?: boolean;
	level?: string;
	group?: string;
	item?: string;
	search?: string;
	allowIncompleteContext?: boolean;
	prepareOnly?: boolean;
}

/** 只出分析所需字段，不导出整份 meta、附件、隐藏推理或投递凭据。 */
export function exportConversationTrajectory(messages: readonly RuntimeTaskChatMessage[]) {
	return messages
		.filter((message) => message.role !== "reasoning")
		.map(({ id, role, createdAt, content, meta }) => {
			const body = safeText(content);
			const author = role === "assistant" ? "agent" : role === "user" ? "unknown" : "programmatic";
			const origin = meta?.provenance ?? {
				author,
				initiator: author,
				method: "native",
				evidence: author === "unknown" ? "missing" : "native",
			};
			return {
				id,
				role,
				createdAt,
				content: body,
				provenance: body === content ? origin : { ...origin, segments: undefined },
				...(body !== content ? { redacted: true } : {}),
				...(meta?.toolName ? { toolName: safeText(meta.toolName) } : {}),
				...(meta?.toolRole ? { toolRole: meta.toolRole } : {}),
				...(meta?.toolCallId ? { toolCallId: meta.toolCallId } : {}),
				...(meta?.assistantTier ? { assistantTier: meta.assistantTier } : {}),
			};
		});
}

function deriveDeterministicRequestUuidFromIdempotencyKey(
	workspaceId: string,
	taskId: string,
	sessionId: string,
	idempotencyKey: string,
): string {
	const hashHex = createHash("sha256")
		.update(JSON.stringify(["split_to_independent_task", workspaceId, taskId, sessionId, idempotencyKey]))
		.digest("hex");
	const variantNibble = (8 + (Number.parseInt(hashHex.slice(16, 17), 16) % 4)).toString(16);
	return `${hashHex.slice(0, 8)}-${hashHex.slice(8, 12)}-4${hashHex.slice(13, 16)}-${variantNibble}${hashHex.slice(17, 20)}-${hashHex.slice(20, 32)}`;
}

async function readOptionalTextOrFileOption(input: {
	inlineValue?: string;
	filePath?: string;
	inlineFlagName: string;
	fileFlagName: string;
}): Promise<string | undefined> {
	if (input.inlineValue !== undefined && input.filePath !== undefined) {
		throw new Error(`${input.inlineFlagName} 与 ${input.fileFlagName} 不能同时使用。`);
	}
	if (input.filePath !== undefined) {
		return await readFile(input.filePath, "utf8");
	}
	return input.inlineValue;
}

function parseOptionalSplitPlanMode(planMode: boolean | string | undefined): boolean | undefined {
	if (planMode === undefined) return undefined;
	if (![true, "true", "false"].includes(planMode)) {
		throw new Error("--start-in-plan-mode 只接受 true 或 false。");
	}
	return planMode !== "false";
}

async function splitConversationSessionToIndependentTask(
	options: TaskConversationSessionCommandOptions,
	deps: TaskConversationSessionCommandDependencies,
): Promise<Record<string, unknown>> {
	const taskId = options.taskId?.trim();
	const sessionId = options.sessionId?.trim();
	if (!taskId || !sessionId) throw new Error("需要 --task-id（或 KANBAN_TASK_ID）与 --session-id。");
	if (options.requestId !== undefined && options.idempotencyKey !== undefined) {
		throw new Error("--request-id 与 --idempotency-key 不能同时使用。");
	}
	const startInPlanMode = parseOptionalSplitPlanMode(options.startInPlanMode);
	if (!options.prepareOnly) {
		assertCreationPlanModeWasExplicitlySelected(startInPlanMode);
	}
	const explicitDescription = await readOptionalTextOrFileOption({
		inlineValue: options.description,
		filePath: options.descriptionFile,
		inlineFlagName: "--description",
		fileFlagName: "--description-file",
	});
	const explicitPrompt = await readOptionalTextOrFileOption({
		inlineValue: options.prompt,
		filePath: options.promptFile,
		inlineFlagName: "--prompt",
		fileFlagName: "--prompt-file",
	});
	const explicitContextInheritance =
		options.contextInheritance !== undefined
			? independentTaskContextInheritanceSchema.parse(options.contextInheritance)
			: undefined;
	const explicitWorktreeSource =
		options.worktreeSource !== undefined
			? independentTaskWorktreeSourceSchema.parse(options.worktreeSource)
			: undefined;
	const explicitAgentId: RuntimeAgentId | undefined =
		options.agentId !== undefined ? runtimeAgentIdSchema.parse(options.agentId) : undefined;
	const explicitPermissionMode: RuntimeTaskAgentPermissionMode | undefined =
		options.taskAgentPermissionMode !== undefined
			? runtimeTaskAgentPermissionModeSchema.parse(options.taskAgentPermissionMode)
			: undefined;
	const explicitGenerationSource =
		options.generationSource !== undefined
			? z.enum(["kanban_model_provider", "source_agent_fork"]).parse(options.generationSource)
			: undefined;
	if (options.title !== undefined && options.title.length > 80) {
		throw new Error("--title 长度不能超过 80 个字符。");
	}
	const workspaceId = await deps.resolveWorkspace(options.projectPath);
	const requestId = options.requestId
		? z.string().uuid().parse(options.requestId.trim())
		: options.idempotencyKey?.trim()
			? deriveDeterministicRequestUuidFromIdempotencyKey(
					workspaceId,
					taskId,
					sessionId,
					options.idempotencyKey.trim(),
				)
			: randomUUID();
	const client = deps.createClient(workspaceId);
	let draft = await client.independentTaskCreation.prepare.mutate({
		requestId,
		sourceTaskId: taskId,
		sourceTaskConversationSessionId: sessionId,
	});
	const formatCreatedSplitResult = (createdDraft: typeof draft, alreadyCreated = false): Record<string, unknown> => {
		const expectsImmediateStart = createdDraft.worktreeSource !== "local_main_after_source_task_landed";
		const startError = createdDraft.errorMessage || null;
		const sessionStarted = expectsImmediateStart ? startError === null : false;
		if (startError) {
			process.exitCode = 1;
			return {
				ok: false,
				status: "created_with_start_failure",
				requestId: createdDraft.requestId,
				taskCreated: true,
				...(alreadyCreated ? { alreadyCreated: true } : {}),
				sessionStarted: false,
				createdTaskId: createdDraft.createdTaskId,
				title: createdDraft.title,
				contextInheritance: createdDraft.contextInheritance,
				worktreeSource: createdDraft.worktreeSource,
				error: startError,
				startError,
				next_action: `独立任务卡 ${createdDraft.createdTaskId} 已创建并保留，但首次启动失败：${startError}。请排查后使用 task start --task-id ${createdDraft.createdTaskId} 启动，不要更换幂等键重复创建。`,
				draft: createdDraft,
			};
		}
		return {
			ok: true,
			status: createdDraft.status,
			requestId: createdDraft.requestId,
			taskCreated: Boolean(createdDraft.createdTaskId),
			...(alreadyCreated ? { alreadyCreated: true } : {}),
			sessionStarted,
			startError: null,
			createdTaskId: createdDraft.createdTaskId,
			title: createdDraft.title,
			contextInheritance: createdDraft.contextInheritance,
			worktreeSource: createdDraft.worktreeSource,
			draft: createdDraft,
		};
	};
	if (draft.status === "created") {
		return formatCreatedSplitResult(draft, true);
	}
	if (draft.status === "generating") {
		process.exitCode = 1;
		return {
			ok: false,
			status: draft.status,
			requestId: draft.requestId,
			taskCreated: false,
			createdTaskId: null,
			error: "同一草稿正在由另一请求生成中，未修改或创建任务；请稍后使用同一 --request-id 或 --idempotency-key 重试。",
			next_action: "等待当前草稿生成完成后，使用同一 --request-id 或 --idempotency-key 重试。",
			draft,
		};
	}
	const nextContextInheritance = explicitContextInheritance ?? draft.contextInheritance;
	const switchingToForkWithoutExplicitAgent =
		nextContextInheritance === "fork_source_conversation" &&
		explicitAgentId === undefined &&
		draft.agentId !== undefined;
	const nextAgentId =
		explicitAgentId !== undefined ? explicitAgentId : switchingToForkWithoutExplicitAgent ? undefined : draft.agentId;
	let terminalAgentModelOverrideSettings: RuntimeTaskTerminalAgentModelOverrideSettings | null | undefined =
		switchingToForkWithoutExplicitAgent ? undefined : draft.terminalAgentModelOverrideSettings;
	if (options.model !== undefined) {
		const trimmedModelId = options.model.trim();
		if (!trimmedModelId) {
			terminalAgentModelOverrideSettings = null;
		} else {
			let modelAgentId: RuntimeAgentId | undefined = nextAgentId;
			if (!modelAgentId) {
				const detail = await client.runtime.getTaskConversationSession.query({
					taskId,
					taskConversationSessionId: sessionId,
				});
				modelAgentId = detail.summary?.agentId ?? undefined;
			}
			const parsedModelAgent = runtimeTerminalAgentModelSelectionAgentIdSchema.safeParse(modelAgentId);
			if (!parsedModelAgent.success) {
				throw new Error(
					`所选 Agent（${modelAgentId ?? "未知"}）不支持 --model 覆盖；支持模型选择的 Agent 为 claude、codex、cursor、kimi、omp。`,
				);
			}
			terminalAgentModelOverrideSettings = {
				agentId: parsedModelAgent.data,
				modelId: trimmedModelId,
			};
		}
	}
	const nextWorktreeSource = explicitWorktreeSource ?? draft.worktreeSource;
	const nextDescription = explicitDescription ?? draft.userTaskDescription;
	const nextTitle = options.title ?? draft.title;
	const nextPrompt = explicitPrompt ?? draft.initialPrompt;
	const nextStartInPlanMode = startInPlanMode ?? draft.startInPlanMode;
	const nextPermissionMode = explicitPermissionMode ?? draft.taskAgentPermissionMode;
	const nextCodexReasoningEffort =
		options.codexReasoningEffort !== undefined
			? options.codexReasoningEffort.trim() || null
			: switchingToForkWithoutExplicitAgent
				? undefined
				: draft.codexReasoningEffortOverride;
	const nextModelProviderId =
		options.modelProviderId !== undefined ? options.modelProviderId.trim() || undefined : draft.modelProviderId;
	const nextGenerationSource = explicitGenerationSource ?? draft.generationSource;
	const hasAnyEdit =
		explicitDescription !== undefined ||
		options.title !== undefined ||
		explicitPrompt !== undefined ||
		explicitContextInheritance !== undefined ||
		switchingToForkWithoutExplicitAgent ||
		explicitWorktreeSource !== undefined ||
		explicitAgentId !== undefined ||
		options.model !== undefined ||
		options.codexReasoningEffort !== undefined ||
		startInPlanMode !== undefined ||
		explicitPermissionMode !== undefined ||
		options.modelProviderId !== undefined ||
		explicitGenerationSource !== undefined;
	if (hasAnyEdit) {
		draft = await client.independentTaskCreation.saveDraft.mutate({
			requestId: draft.requestId,
			expectedRevision: draft.revision,
			userTaskDescription: nextDescription,
			title: nextTitle,
			initialPrompt: nextPrompt,
			titleWasEditedByUser: options.title !== undefined ? nextTitle.trim().length > 0 : draft.titleWasEditedByUser,
			initialPromptWasEditedByUser:
				explicitPrompt !== undefined ? nextPrompt.trim().length > 0 : draft.initialPromptWasEditedByUser,
			contextInheritance: nextContextInheritance,
			worktreeSource: nextWorktreeSource,
			modelProviderId: nextModelProviderId,
			generationSource: nextGenerationSource,
			agentId: nextAgentId,
			terminalAgentModelOverrideSettings,
			codexReasoningEffortOverride: nextCodexReasoningEffort,
			startInPlanMode: nextStartInPlanMode,
			taskAgentPermissionMode: nextPermissionMode,
		});
	}
	if (draft.status === "waiting_for_source_turn") {
		return {
			ok: true,
			status: draft.status,
			requestId: draft.requestId,
			taskCreated: false,
			createdTaskId: null,
			draft,
			next_action:
				"来源会话仍在回答中；已保存本次传入的草稿参数且未中断该会话。待其回合结束后，使用同一 --request-id 或 --idempotency-key 重试。",
		};
	}
	if (options.generateDraft) {
		draft = await client.independentTaskCreation.generate.mutate({
			requestId: draft.requestId,
			allowIncompleteContext: Boolean(options.allowIncompleteContext),
		});
		if (draft.status === "generating") {
			process.exitCode = 1;
			return {
				ok: false,
				status: draft.status,
				requestId: draft.requestId,
				taskCreated: false,
				createdTaskId: null,
				error: "同一草稿正在由另一请求生成中，未创建任务；请稍后使用同一 --request-id 或 --idempotency-key 重试。",
				next_action: "等待当前草稿生成完成后，使用同一 --request-id 或 --idempotency-key 重试。",
				draft,
			};
		}
		if (draft.errorMessage) {
			process.exitCode = 1;
			return {
				ok: false,
				status: draft.status,
				requestId: draft.requestId,
				taskCreated: false,
				createdTaskId: null,
				error: draft.errorMessage,
				draft,
			};
		}
	}
	if (options.prepareOnly) {
		return {
			ok: true,
			status: draft.status,
			requestId: draft.requestId,
			preparedOnly: true,
			taskCreated: false,
			createdTaskId: null,
			draft,
		};
	}
	draft = await client.independentTaskCreation.create.mutate({
		requestId: draft.requestId,
	});
	return formatCreatedSplitResult(draft, false);
}

async function readMessage(options: TaskConversationSessionCommandOptions): Promise<string> {
	if (options.message !== undefined && options.messageFile !== undefined)
		throw new Error("--message 与 --message-file 不能同时使用。");
	return options.messageFile ? readFile(options.messageFile, "utf8") : (options.message ?? "");
}

function parseTaskIncarnation(value: string | undefined): number {
	const incarnation = value === undefined || !value.trim() ? Number.NaN : Number(value);
	if (!Number.isSafeInteger(incarnation) || incarnation < 0)
		throw new Error("--task-incarnation 必须是非负安全整数。");
	return incarnation;
}

async function readCreationRequest(
	options: TaskConversationSessionCommandOptions,
	taskIdWasExplicitlySelected: boolean,
) {
	if (options.requestFile) {
		const creationOptionNames = [
			"role",
			"contextSource",
			"agent",
			"message",
			"messageFile",
			"reason",
			"idempotencyKey",
			"startInPlanMode",
			"taskAgentPermissionMode",
			"model",
			"transport",
			"name",
			"taskIncarnation",
			"creatorSessionId",
		] as const;
		if (creationOptionNames.some((name) => options[name] !== undefined))
			throw new Error("--request-file 不能与另一份创建正文或启动设置混用。");
		const raw = z
			.object({ executionInstance: z.string().trim().min(1).optional(), contextSource: z.string().optional() })
			.passthrough()
			.parse(JSON.parse(await readFile(options.requestFile, "utf8")));
		if (raw.executionInstance && options.executionInstance && raw.executionInstance !== options.executionInstance)
			throw new Error("执行设备与冻结请求不一致。");
		options.executionInstance = raw.executionInstance ?? options.executionInstance;
		options.contextSource = raw.contextSource;
		const { executionInstance: _execution, ...local } = raw;
		const request = runtimeTaskConversationSessionCreateRequestSchema.strict().parse(local);
		if (taskIdWasExplicitlySelected && options.taskId && options.taskId !== request.taskId)
			throw new Error("请求文件与 --task-id 的宿主任务不一致。");
		assertCreationPlanModeWasExplicitlySelected(request.startInPlanMode);
		return request;
	}
	const planMode = options.startInPlanMode;
	if (planMode !== undefined && ![true, "true", "false"].includes(planMode))
		throw new Error("--start-in-plan-mode 只接受 true 或 false。");
	const startInPlanMode = planMode === undefined ? undefined : planMode !== "false";
	assertCreationPlanModeWasExplicitlySelected(startInPlanMode);
	return runtimeTaskConversationSessionCreateRequestSchema.parse({
		taskId: options.taskId,
		expectedTaskIncarnationCreatedAtEpochMs:
			options.taskIncarnation === undefined ? undefined : parseTaskIncarnation(options.taskIncarnation),
		creatorTaskConversationSessionId: options.creatorSessionId,
		sessionRole: options.role,
		contextSource:
			options.contextSource ??
			(options.executionInstance && options.executionInstance !== "local" ? "fresh" : "creator"),
		agentId: options.agent,
		startInPlanMode,
		taskAgentPermissionMode: options.taskAgentPermissionMode,
		modelId: options.model,
		requestedAgentSessionTransport: options.transport,
		conversationSessionName: options.name,
		initialMessage: await readMessage(options),
		creationReason: options.reason,
		idempotencyKey: options.idempotencyKey,
	});
}

function validateLifecycleSessionIdentity(
	state: RuntimeWorkspaceStateResponse,
	detail: RuntimeTaskConversationSessionGetResponse,
	taskId: string,
	taskIncarnation: number,
	sessionId: string,
	expectedNativeSessionId?: string,
	allowsReservedSessionWithoutSummary = false,
): { status: "identity_unknown" | "identity_mismatch" | "unsupported"; error: string } | null {
	const card = state.board.columns.flatMap((column) => column.cards).find((candidate) => candidate.id === taskId);
	if (!card || card.createdAt !== taskIncarnation)
		return { status: "identity_mismatch", error: "宿主任务不存在或已换代。" };
	if (sessionId === taskId || (card.mainTaskConversationSessionId ?? taskId) === sessionId)
		return { status: "unsupported", error: "本入口只处理独立侧会话，不能停止或接续宿主主会话。" };
	const creation = detail.creation;
	if (!creation) return { status: "identity_unknown", error: "缺少原会话创建记录，不能证明执行归属。" };
	if (
		creation.taskId !== taskId ||
		creation.taskIncarnationCreatedAt !== taskIncarnation ||
		creation.taskConversationSessionId !== sessionId
	)
		return { status: "identity_mismatch", error: "原创建记录与宿主代次或会话不匹配。" };
	const summary = state.sessions[sessionId];
	if (!summary || (!detail.summary && !allowsReservedSessionWithoutSummary))
		return allowsReservedSessionWithoutSummary && !summary && !detail.summary && !expectedNativeSessionId
			? null
			: { status: "identity_unknown", error: "缺少精确会话摘要，等待原创建补证。" };
	if (summary.taskId !== sessionId || summary.taskConversationSessionMetadata?.workspaceTaskId !== taskId)
		return { status: "identity_mismatch", error: "会话摘要与宿主归属不匹配。" };
	if (
		expectedNativeSessionId &&
		summary.agentNativeConversationSessionIdentity?.nativeSessionId !== expectedNativeSessionId
	)
		return summary.agentNativeConversationSessionIdentity
			? { status: "identity_mismatch", error: "原生会话身份已变化，不能接续或停止另一个执行。" }
			: { status: "identity_unknown", error: "原生会话身份尚未证明。" };
	return null;
}

async function performConversationSessionLifecycle(
	operation: "resume" | "stop",
	options: TaskConversationSessionCommandOptions,
	deps: TaskConversationSessionCommandDependencies,
): Promise<Record<string, unknown>> {
	if (!options.taskId || !options.sessionId) throw new Error("需要精确宿主任务与侧会话 ID。");
	const taskIncarnation = parseTaskIncarnation(options.taskIncarnation);
	const client = deps.createClient(await deps.resolveWorkspace(options.projectPath));
	const binding = {
		operation,
		taskId: options.taskId,
		taskIncarnationCreatedAtEpochMs: taskIncarnation,
		taskConversationSessionId: options.sessionId,
		serverSideAtomicIdentityCheck: false,
	};
	let executionMayHaveOccurred = false;
	try {
		const originalState = await client.workspace.getState.query();
		const detail = await client.runtime.getTaskConversationSession.query({
			taskId: options.taskId,
			taskConversationSessionId: options.sessionId,
		});
		const initialProblem = validateLifecycleSessionIdentity(
			originalState,
			detail,
			options.taskId,
			taskIncarnation,
			options.sessionId,
			options.expectedNativeSessionId,
			operation === "stop",
		);
		if (initialProblem) return { ...binding, ok: false, summary: detail.summary, ...initialProblem };
		const originalSummary = originalState.sessions[options.sessionId];
		const nativeSessionId = originalSummary?.agentNativeConversationSessionIdentity?.nativeSessionId;
		if (operation === "resume" && !nativeSessionId)
			return {
				...binding,
				ok: false,
				status: "identity_unknown",
				summary: originalSummary,
				error: "原生身份缺证，不能以新建执行冒充接续。",
			};
		const card = originalState.board.columns
			.flatMap((column) => column.cards)
			.find((candidate) => candidate.id === options.taskId);
		if (!card) throw new Error("宿主任务已变化。");
		if (operation === "resume") {
			const context = await client.workspace.getTaskContext.query({
				taskId: options.taskId,
				baseRef: card.baseRef,
				worktreeMode: card.worktreeMode,
			});
			if (!context.exists || !originalSummary.workspacePath || context.path !== originalSummary.workspacePath)
				return {
					...binding,
					ok: false,
					status: "identity_mismatch",
					summary: originalSummary,
					error: "原会话与宿主真实工作树不一致。",
				};
		}
		const beforeMutation = await client.workspace.getState.query();
		const beforeProblem = validateLifecycleSessionIdentity(
			beforeMutation,
			detail,
			options.taskId,
			taskIncarnation,
			options.sessionId,
			nativeSessionId,
			operation === "stop",
		);
		if (beforeProblem)
			return {
				...binding,
				ok: false,
				summary: beforeMutation.sessions[options.sessionId] ?? null,
				...beforeProblem,
			};
		// shortcut: 公共生命周期 RPC 尚无原子身份 CAS；前后核验保留未知，待 RPC 支持后把门禁移到服务端。
		executionMayHaveOccurred = true;
		const result =
			operation === "stop"
				? await client.runtime.stopTaskSession.mutate({ taskId: options.sessionId, confirmProcessExit: true })
				: await client.runtime.resumeTaskConversationSession.mutate({
						taskId: options.taskId,
						expectedTaskIncarnationCreatedAtEpochMs: taskIncarnation,
						taskConversationSessionId: options.sessionId,
						expectedNativeConversationSessionId: nativeSessionId ?? "",
					});
		const afterMutation = await client.workspace.getState.query();
		const afterDetail =
			operation === "stop"
				? await client.runtime.getTaskConversationSession.query({
						taskId: options.taskId,
						taskConversationSessionId: options.sessionId,
					})
				: detail;
		const afterProblem = validateLifecycleSessionIdentity(
			afterMutation,
			afterDetail,
			options.taskId,
			taskIncarnation,
			options.sessionId,
			nativeSessionId,
			operation === "stop",
		);
		if (afterProblem)
			return { ...binding, ok: false, summary: result.summary, executionMayHaveOccurred: true, ...afterProblem };
		if (operation === "stop") {
			if (
				originalSummary?.runtimeSessionIncarnationId &&
				afterMutation.sessions[options.sessionId]?.runtimeSessionIncarnationId !==
					originalSummary.runtimeSessionIncarnationId
			)
				return {
					...binding,
					ok: false,
					status: "identity_mismatch",
					summary: afterMutation.sessions[options.sessionId] ?? null,
					executionMayHaveOccurred: true,
					error: "停止期间运行代际已变化，不能把原代退出当作新代已停止。",
				};
			const explicitStopRecorded = "explicitStopRecorded" in result ? result.explicitStopRecorded : undefined;
			const processExitConfirmed = "processExitConfirmed" in result ? result.processExitConfirmed : undefined;
			const stopped =
				explicitStopRecorded === true &&
				afterDetail.taskConversationSessionExplicitlyStopped === true &&
				processExitConfirmed === true;
			return {
				...binding,
				...result,
				ok: stopped,
				status: stopped ? "stopped" : "awaiting_stop_evidence",
				explicitStopRecorded,
				processExitConfirmed,
			};
		}
		return {
			...binding,
			...result,
			status: "status" in result ? result.status : result.ok ? "stopped" : "execution_failed",
		};
	} catch (error) {
		return {
			...binding,
			ok: false,
			status: "identity_unknown",
			summary: null,
			executionMayHaveOccurred,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function registerTaskConversationSessionCommands(
	task: Command,
	deps: TaskConversationSessionCommandDependencies,
): void {
	const sessions = task.command("conversation-session").description("创建、查询同任务侧会话，或发送可选 Agent 回报。");
	const scoped = (command: Command) =>
		command
			.option("--task-id <id>", "宿主任务 ID，默认调用会话所属任务。", process.env.KANBAN_TASK_ID)
			.option("--project-path <path>", "项目主仓库路径。");
	for (const operation of ["create", "preview", "lookup"] as const) {
		scoped(
			sessions
				.command(operation)
				.description(
					operation === "create"
						? "后台创建同 Task 侧会话。"
						: operation === "preview"
							? "预览冻结会话创建请求，不启动 Agent。"
							: "只读查询同一冻结创建请求，不启动 Agent。",
				),
		)
			.addHelpText(
				"after",
				`\n${SAME_TASK_COLLABORATION_SESSION_CREATION_GUIDANCE}
当前会话内部由其调度并整合结果的分工通常用 Subagent；需要独立目标和生命周期的工作可用 task create。
共享工作目录没有文件写入隔离，创建前明确工作范围与文件责任。
${AGENT_WORK_DELEGATION_SELECTION_CAVEAT}`,
			)
			.option("--request-file <path>", "完整冻结创建请求 JSON；不能与正文或启动设置混用。")
			.option("--task-incarnation <number>", "宿主任务 createdAt，lookup 必须指定。")
			.option("--creator-session-id <id>", "冻结的创建者会话身份，由运行时核对真实调用环境。")
			.option("--role <role>", "by_the_way（只读）或 task_collaborator（可写）。")
			.option(
				"--context-source <source>",
				"creator、current_main、extracted_from_main、extracted_from_creator 或 fresh。",
			)
			.option(
				"--agent <id>",
				"默认沿用创建者 Agent；跨 Agent 可选 extracted_from_main/extracted_from_creator 或 fresh。",
			)
			.option("--start-in-plan-mode [value]", "必须显式选择 true 或 false；单独旗标表示 true。")
			.option("--task-agent-permission-mode <mode>", "单次权限档位，缺省全部允许。")
			.option("--model <id>", "单次模型选择；缺省使用所选 Agent 当前默认配置。")
			.option("--execution-instance <id>", "在已配对的目标设备执行 Claude，工作区留在原机。local 表示本机。")
			.option("--transport <transport>", "pty_terminal 或 acp_stdio_subprocess。")
			.option("--name <text>", "会话主题名，缺省异步命名。")
			.option("--preview", "只预览启动设置，不创建会话。")
			.option("--message <text>", "首条消息，远程执行时必填。")
			.option("--message-file <path>", "从 UTF-8 文件读取首条消息。")
			.option("--reason <text>", "分出话题或协作分工的原因。")
			.option("--idempotency-key <key>", "同一创建请求的稳定幂等键。")
			.action((options: TaskConversationSessionCommandOptions, command: Command) =>
				deps.run(async () => {
					const request = await readCreationRequest(options, command.getOptionValueSource("taskId") !== "default");
					if (operation === "lookup" && request.expectedTaskIncarnationCreatedAtEpochMs === undefined)
						throw new Error("lookup 必须绑定 --task-incarnation 或冻结请求中的宿主代次。");
					const workspaceId = await deps.resolveWorkspace(options.projectPath);
					const peerOwner = looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
					const client = deps.createClient(workspaceId, {
						requestTimeoutMs: 180000,
					});
					let executionInstance = options.executionInstance;
					if (executionInstance !== undefined && !executionInstance.trim()) throw new Error("执行设备不能为空。");
					if (!peerOwner && executionInstance === undefined && request.agentId === "claude") {
						const choice = await client.runtime.externalDelegation.query({
							action: "targets",
							taskId: request.taskId,
						});
						if (choice.action !== "targets") throw new Error("无法确认默认 Claude 执行设备。");
						executionInstance = choice.defaultTarget;
					}
					if (executionInstance && executionInstance !== "local") {
						if (peerOwner) throw new Error("跨设备委派须从原任务所属实例发起。");
						if (!request.initialMessage.trim()) throw new Error("远程会话需要首条消息。");
						if (!options.contextSource) request.contextSource = "fresh";
						if (request.agentId && request.agentId !== "claude") throw new Error("远程侧会话只支持 Claude。");
						if (
							request.requestedAgentSessionTransport ||
							request.images?.length ||
							request.contextSource === "creator" ||
							request.contextSource === "current_main"
						)
							throw new Error("远程会话仅支持结构化文本及全新或提取上下文。");
						const input = {
							taskId: request.taskId,
							incarnation: request.expectedTaskIncarnationCreatedAtEpochMs,
							executionInstance,
							name: request.conversationSessionName,
							agent: "claude" as const,
							role: request.sessionRole,
							model: request.modelId ?? request.terminalAgentModelOverrideSettings?.modelId,
							prompt: request.initialMessage,
							key: request.idempotencyKey,
							context: request.contextSource,
							creator: request.creatorTaskConversationSessionId,
							source: request.contextSourceTaskConversationSessionId,
							permission: request.taskAgentPermissionMode,
							plan: request.startInPlanMode ?? false,
						};
						return operation === "create" && !options.preview
							? { ...(await client.runtime.updateExternalDelegation.mutate({ ...input, action: "create" })) }
							: {
									...(await client.runtime.externalDelegation.query({
										...input,
										action: operation === "lookup" ? "lookup" : "preview",
									})),
								};
					}
					if (operation === "lookup") {
						const found = await client.runtime.lookupTaskConversationSessionCreation.query(request);
						return found ? { found: true, ...found } : { ok: true, found: false, creation: null, summary: null };
					}
					return {
						...(options.preview || operation === "preview"
							? await client.runtime.previewTaskConversationSession.query(request)
							: await client.runtime.createTaskConversationSession.mutate(request)),
					};
				}),
			);
	}
	scoped(sessions.command("external").description("查询外部会话，或按原设备原身份追问、停止、回报。"))
		.option("--session-id <id>", "外部会话 ID。")
		.option("--expected-native-session-id <id>", "核对原生身份。")
		.option("--task-incarnation <number>", "宿主任务 createdAt。")
		.option("--message <text>", "在原会话续接新一轮。")
		.option("--message-file <path>", "从文件读取续接消息。")
		.option("--stop", "停止该会话。")
		.option("--report", "向创建会话回报最近结果。")
		.action((options: TaskConversationSessionCommandOptions & { stop?: boolean; report?: boolean }) =>
			deps.run(async () => {
				if (!options.taskId) throw new Error("需要宿主任务 ID。");
				const runtime = deps.createClient(await deps.resolveWorkspace(options.projectPath), {
					requestTimeoutMs: 180000,
				}).runtime;
				const input = {
					taskId: options.taskId,
					incarnation:
						options.taskIncarnation === undefined ? undefined : parseTaskIncarnation(options.taskIncarnation),
				};
				const prompt = await readMessage(options);
				if ([options.stop, options.report, prompt].filter(Boolean).length > 1)
					throw new Error("一次只允许一种操作。");
				if (!options.stop && !options.report && !prompt)
					return { ...(await runtime.externalDelegation.query({ ...input, action: "list" })) };
				if (!options.sessionId) throw new Error("需要 --session-id。");
				const selected = { ...input, id: options.sessionId, nativeId: options.expectedNativeSessionId };
				return {
					...(await runtime.updateExternalDelegation.mutate(
						options.stop
							? { ...selected, action: "cancel" }
							: options.report
								? { ...selected, action: "report" }
								: { ...selected, action: "continue", prompt },
					)),
				};
			}),
		);
	for (const operation of ["resume", "stop"] as const) {
		scoped(
			sessions
				.command(operation)
				.description(
					operation === "resume"
						? "按原生身份接续精确侧会话，不重发首条消息。"
						: "停止精确侧会话，不停止宿主或兄弟会话。",
				),
		)
			.requiredOption("--task-incarnation <number>", "宿主任务 createdAt。")
			.requiredOption("--session-id <id>", "精确侧会话 ID。")
			.option("--expected-native-session-id <id>", "已知原生会话身份；缺证或不匹配时拒绝执行。")
			.option("--message <text>", "恢复远程会话时发送的新消息。")
			.action((options: TaskConversationSessionCommandOptions) =>
				deps.run(async () => {
					if (!options.sessionId?.match(/^[a-f0-9]{64}$/))
						return performConversationSessionLifecycle(operation, options, deps);
					if (!options.taskId) throw new Error("需要宿主任务 ID。");
					if (operation === "resume" && !options.message?.trim())
						throw new Error("远程续接需要 --message，不能重放首条消息。");
					const runtime = deps.createClient(await deps.resolveWorkspace(options.projectPath), {
						requestTimeoutMs: 180000,
					}).runtime;
					const selected = {
						taskId: options.taskId,
						incarnation: parseTaskIncarnation(options.taskIncarnation),
						id: options.sessionId,
						nativeId: options.expectedNativeSessionId,
					};
					return {
						...(await runtime.updateExternalDelegation.mutate(
							operation === "stop"
								? { ...selected, action: "cancel" }
								: { ...selected, action: "continue", prompt: options.message ?? "" },
						)),
					};
				}),
			);
	}
	addTaskEstimatedCostCliOptions(
		scoped(sessions.command("list").description("查询会话及持久创建进度，不启动 Agent。")),
	).action((options: TaskConversationSessionCommandOptions) =>
		deps.run(async () => {
			if (!options.taskId) throw new Error("需要 --task-id 或 KANBAN_TASK_ID。");
			const estimatedCostRequest = resolveTaskEstimatedCostCliRequest(options);
			const workspaceId = await deps.resolveWorkspace(options.projectPath);
			const client = deps.createClient(workspaceId);
			const localSessions = await client.runtime.listTaskConversationSessions.query({ taskId: options.taskId });
			const listResult: {
				externalSessions?: unknown;
				externalSessionsUnavailableReason?: string;
			} & typeof localSessions = { ...localSessions };
			if (!looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId))
				try {
					const external = await client.runtime.externalDelegation.query({
						action: "list",
						taskId: options.taskId,
					});
					if (external.action === "list" && external.records.length)
						listResult.externalSessions = external.records.map(
							({ id, executionInstance, name, status, agent, access, nativeId, approval }) => ({
								id,
								executionInstance,
								name,
								status,
								agent,
								access,
								nativeId,
								approval,
							}),
						);
				} catch (error) {
					listResult.externalSessionsUnavailableReason = error instanceof Error ? error.message : String(error);
				}
			if (!estimatedCostRequest.includeEstimatedCost) {
				return { ok: true, ...listResult };
			}
			const costResponse = await deps
				.createClient(null)
				.dailyWorkProgressStatistics.getTaskEstimatedCostDetail.query({
					workspaceId,
					taskId: options.taskId,
					recentWindowMinutes: estimatedCostRequest.recentWindowMinutes,
				})
				.catch((error: unknown) => ({
					status: "unavailable" as const,
					unavailableReason: error instanceof Error ? error.message : String(error),
					summary: null,
				}));
			return {
				ok: true,
				...listResult,
				estimatedCost: costResponse.summary,
				...(costResponse.status !== "ready" && costResponse.unavailableReason
					? { estimatedCostUnavailableReason: costResponse.unavailableReason }
					: {}),
			};
		}),
	);
	addTaskEstimatedCostCliOptions(
		scoped(sessions.command("get").description("查询精确会话状态、创建进度与一页历史。"))
			.requiredOption("--session-id <id>", "同一任务内的精确会话 ID。")
			.option("--cursor <cursor>", "上一页返回的 nextCursor。"),
	).action((options: TaskConversationSessionCommandOptions) =>
		deps.run(async () => {
			if (!options.taskId || !options.sessionId) throw new Error("需要任务与会话 ID。");
			const estimatedCostRequest = resolveTaskEstimatedCostCliRequest(options);
			const workspaceId = await deps.resolveWorkspace(options.projectPath);
			const client = deps.createClient(workspaceId);
			const sessionResult = await client.runtime.getTaskConversationSession.query({
				taskId: options.taskId,
				taskConversationSessionId: options.sessionId,
				cursor: options.cursor,
			});
			if (!estimatedCostRequest.includeEstimatedCost) {
				return { ok: true, ...sessionResult };
			}
			const costResponse = await deps
				.createClient(null)
				.dailyWorkProgressStatistics.getTaskEstimatedCostDetail.query({
					workspaceId,
					taskId: options.taskId,
					recentWindowMinutes: estimatedCostRequest.recentWindowMinutes,
				})
				.catch((error: unknown) => ({
					status: "unavailable" as const,
					unavailableReason: error instanceof Error ? error.message : String(error),
					summary: null,
				}));
			const matchingSessionCost =
				costResponse.summary?.sessions?.find((entry) => entry.conversationSessionId === options.sessionId) ?? null;
			return {
				ok: true,
				...sessionResult,
				sessionEstimatedCost: matchingSessionCost,
				estimatedCost: costResponse.summary,
				...(costResponse.status !== "ready" && costResponse.unavailableReason
					? { estimatedCostUnavailableReason: costResponse.unavailableReason }
					: {}),
			};
		}),
	);
	scoped(
		sessions
			.command("inspect-history")
			.description(
				"已启用热索引时可先用 task lookup --hot 找卡。只读下探会话历史（Level 0 缩略 / Level 1 过程组 / Level 2 单项原文 / 搜索）。",
			),
	)
		.requiredOption("--session-id <id>", "同一任务内的精确会话 ID。")
		.option("--workspace-id <id>", "task lookup 返回的本机项目 ID，与 --project-path 互斥。")
		.option("--level <level>", "condensed 缩略（默认）、full 全文或 trajectory 带来源的脱敏分析轨迹。", "condensed")
		.option("--group <groupId>", "展开指定过程组 Level 1（如 ag-001）。")
		.option("--item <itemId>", "按需 O(1) 读取指定单项 Level 2 原文（如 item-001）。")
		.option("--search <query>", "在会话历史中检索关键字（含延迟加载的 L2 正文）。")
		.action((options: TaskConversationSessionCommandOptions) =>
			deps.run(async () => {
				if (!options.taskId || !options.sessionId) throw new Error("需要任务与会话 ID。");
				const level = options.level ?? "condensed";
				if (level !== "condensed" && level !== "full" && level !== "trajectory") {
					throw new Error(`--level 仅支持 condensed、full 或 trajectory，收到无效值：${level}`);
				}
				if (level === "trajectory" && (options.group || options.item || options.search))
					throw new Error("轨迹导出不能与 --group、--item 或 --search 同时使用。");
				if (options.search !== undefined && !options.search.trim()) {
					throw new Error("--search 关键字不能为空。");
				}
				if (
					options.workspaceId !== undefined &&
					(options.projectPath !== undefined || !options.workspaceId.trim() || options.workspaceId.includes("~"))
				)
					throw new Error("下探请仅指定本机 --workspace-id 或 --project-path。");
				const target = options.workspaceId
					? await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(options.workspaceId)
					: null;
				if (options.workspaceId && target?.workspaceId !== options.workspaceId)
					throw new Error("项目未登记或已迁移，请重新查卡。");
				const client = deps.createClient(target?.workspaceId ?? (await deps.resolveWorkspace(options.projectPath)));
				const pages: Array<Awaited<ReturnType<typeof client.runtime.getTaskConversationHistoryPage.query>>> = [];
				let cursor: string | undefined;
				let snapshotHeadCursor: string | undefined;
				let truncated = false;
				const truncationReasons: string[] = [];
				const MAX_PAGES = 32;
				for (let pageNo = 0; pageNo < MAX_PAGES; pageNo += 1) {
					const page = await client.runtime.getTaskConversationHistoryPage.query({
						workspaceTaskId: options.taskId,
						taskConversationSessionId: options.sessionId,
						cursor,
						transcriptReadConsistency: "stable_snapshot",
						detailLevel:
							level !== "condensed" && !options.item && !options.group && !options.search ? "full" : "skeleton",
						primaryMessageLimit: 50,
					});
					if (pageNo === 0 && page.snapshotHeadCursor) {
						snapshotHeadCursor = page.snapshotHeadCursor;
					}
					if (page.availability === "unavailable") {
						return {
							ok: false,
							availability: page.availability,
							unavailabilityReason: page.unavailabilityReason ?? null,
							notice: page.notice,
							loadedPagesBeforeError: pageNo,
						};
					}
					if (page.availability === "partially_available") {
						truncated = true;
						if (page.notice && !truncationReasons.includes(page.notice)) {
							truncationReasons.push(page.notice);
						} else if (!page.notice) {
							truncationReasons.push("部分历史记录不可用或存在损坏，结果可能不完整。");
						}
					}
					pages.push(page);
					if (!page.nextCursor) {
						cursor = undefined;
						break;
					}
					cursor = page.nextCursor;
					if (pageNo === MAX_PAGES - 1) {
						truncated = true;
						truncationReasons.push(`已达到单次 ${MAX_PAGES} 页读取上限，更早历史未包含在内。`);
					}
				}
				const truncationReason = truncationReasons.length > 0 ? truncationReasons.join(" ") : null;
				const allMessages = pages.reverse().flatMap((page) => page.messages);
				if (level === "trajectory") {
					return {
						ok: true,
						mode: "trajectory",
						version: 1,
						taskId: options.taskId,
						sessionId: options.sessionId,
						truncated,
						truncationReason,
						messages: exportConversationTrajectory(allMessages),
					};
				}
				const index = buildProgressiveHistoryInspectIndex(allMessages);

				if (options.item) {
					const found = index.itemsById.get(options.item);
					if (!found) {
						return {
							ok: false,
							error: `未找到单项 ${options.item}（当前共 ${index.itemsById.size} 项）。`,
							...(truncated ? { truncated, truncationReason } : {}),
						};
					}
					let content = found.inlineText;
					if (found.deferredLocators.length > 0) {
						if (!snapshotHeadCursor) {
							return {
								ok: false,
								error: `单项 ${options.item} 需要按需加载 L2 正文，但历史快照游标缺失。`,
							};
						}
						const bodies = await client.runtime.getTaskConversationHistoryMessageBodies.mutate({
							workspaceTaskId: options.taskId,
							taskConversationSessionId: options.sessionId,
							snapshotHeadCursor,
							locators: found.deferredLocators,
						});
						const bodyErrors = bodies.bodies.filter((b) => Boolean(b.error));
						if (bodies.availability === "unavailable" || bodyErrors.length > 0) {
							return {
								ok: false,
								error:
									bodyErrors.map((b) => `${b.messageId}: ${b.error}`).join("；") ||
									bodies.notice ||
									`读取单项 ${options.item} 的 L2 正文失败。`,
								availability: bodies.availability,
							};
						}
						const bodyById = new Map(bodies.bodies.map((b) => [b.messageId, b.content]));
						const resolvedParts = found.messageIds
							.map((id) => bodyById.get(id) ?? allMessages.find((m) => m.id === id)?.content ?? "")
							.filter((part) => part.trim().length > 0);
						if (resolvedParts.length > 0) {
							content = resolvedParts.join("\n\n");
						}
					}
					return {
						ok: true,
						mode: "item",
						sessionId: options.sessionId,
						...(truncated ? { truncated, truncationReason } : {}),
						item: {
							itemId: found.itemId,
							groupId: found.groupId,
							kind: found.kind,
							title: found.title,
							byteLength: found.byteLength,
							hasError: found.hasError,
							content,
						},
					};
				}

				if (options.group) {
					const group = index.groupsById.get(options.group);
					if (!group) {
						return {
							ok: false,
							error: `未找到过程组 ${options.group}（当前共 ${index.groupsById.size} 组）。`,
							...(truncated ? { truncated, truncationReason } : {}),
						};
					}
					return {
						ok: true,
						mode: "group",
						sessionId: options.sessionId,
						...(truncated ? { truncated, truncationReason } : {}),
						group: {
							groupId: group.groupId,
							summaryText: group.summaryText,
							stepCount: group.stepCount,
							narrativeEntries: group.narrativeEntries.map((n) => ({
								itemId: n.itemId,
								tier: n.tier,
								text: n.text,
								overflowDeferred: n.deferredLocators.length > 0,
							})),
							skeletonItems: group.skeletonItems,
						},
					};
				}

				if (options.search) {
					const q = options.search.trim().toLowerCase();
					const matches: Array<{
						location: string;
						groupId: string | null;
						itemId: string | null;
						preview: string;
					}> = [];
					const matchedItemIds = new Set<string>();
					for (const entry of index.condensedEntries) {
						if (entry.entryKind === "primary_message") {
							const serialized = [
								entry.content,
								entry.structuredDecisionDisplay ? JSON.stringify(entry.structuredDecisionDisplay) : "",
								entry.planLifecycle ? JSON.stringify(entry.planLifecycle) : "",
								entry.toolRejection ? JSON.stringify(entry.toolRejection) : "",
							].join("\n");
							if (serialized.toLowerCase().includes(q)) {
								matches.push({
									location: `level0:${entry.messageId}`,
									groupId: null,
									itemId: null,
									preview: serialized.slice(0, 240),
								});
							}
						}
					}
					const deferredItemsToScan: Array<{
						item: NonNullable<ReturnType<typeof index.itemsById.get>>;
						locators: NonNullable<ReturnType<typeof index.itemsById.get>>["deferredLocators"];
					}> = [];
					for (const item of index.itemsById.values()) {
						const haystack = `${item.title}\n${item.inlineText}`;
						if (haystack.toLowerCase().includes(q)) {
							matchedItemIds.add(item.itemId);
							matches.push({
								location: `${item.groupId}/${item.itemId}`,
								groupId: item.groupId,
								itemId: item.itemId,
								preview: haystack.slice(0, 240),
							});
						} else if (item.deferredLocators.length > 0) {
							deferredItemsToScan.push({ item, locators: item.deferredLocators });
						}
					}
					let searchDeferredTruncated = false;
					const deferredBodyErrors: string[] = [];
					if (deferredItemsToScan.length > 0 && snapshotHeadCursor) {
						const MAX_DEFERRED_LOCATORS_FOR_SEARCH = 256;
						const BATCH_SIZE = 32;
						const locatorToItem = new Map<string, NonNullable<ReturnType<typeof index.itemsById.get>>>();
						const allLocators: NonNullable<ReturnType<typeof index.itemsById.get>>["deferredLocators"] = [];
						for (const entry of deferredItemsToScan) {
							for (const locator of entry.locators) {
								if (allLocators.length >= MAX_DEFERRED_LOCATORS_FOR_SEARCH) {
									searchDeferredTruncated = true;
									break;
								}
								locatorToItem.set(locator.messageId, entry.item);
								allLocators.push(locator);
							}
							if (searchDeferredTruncated) break;
						}
						for (let offset = 0; offset < allLocators.length; offset += BATCH_SIZE) {
							const batch = allLocators.slice(offset, offset + BATCH_SIZE);
							const bodies = await client.runtime.getTaskConversationHistoryMessageBodies.mutate({
								workspaceTaskId: options.taskId,
								taskConversationSessionId: options.sessionId,
								snapshotHeadCursor,
								locators: batch,
							});
							if (bodies.availability === "unavailable") {
								deferredBodyErrors.push(bodies.notice ?? "延迟正文批量读取不可用");
								break;
							}
							for (const body of bodies.bodies) {
								if (body.error) {
									deferredBodyErrors.push(`${body.messageId}: ${body.error}`);
									continue;
								}
								const lowerBody = body.content.toLowerCase();
								const idx = lowerBody.indexOf(q);
								if (idx >= 0) {
									const item = locatorToItem.get(body.messageId);
									if (item && !matchedItemIds.has(item.itemId)) {
										matchedItemIds.add(item.itemId);
										const snippetStart = Math.max(0, idx - 60);
										matches.push({
											location: `${item.groupId}/${item.itemId}`,
											groupId: item.groupId,
											itemId: item.itemId,
											preview: body.content.slice(snippetStart, snippetStart + 240),
										});
									}
								}
							}
						}
					} else if (deferredItemsToScan.length > 0 && !snapshotHeadCursor) {
						searchDeferredTruncated = true;
					}
					const effectiveTruncated = truncated || searchDeferredTruncated || deferredBodyErrors.length > 0;
					const effectiveReason = [
						truncationReason,
						searchDeferredTruncated ? "部分超量延迟加载 L2 正文未参与本次搜索。" : null,
						deferredBodyErrors.length > 0 ? `部分延迟正文读取失败（${deferredBodyErrors.length} 条）。` : null,
					]
						.filter(Boolean)
						.join(" ");
					return {
						ok: true,
						mode: "search",
						sessionId: options.sessionId,
						query: options.search,
						matchCount: matches.length,
						matches: matches.slice(0, 50),
						...(effectiveTruncated ? { truncated: true, truncationReason: effectiveReason } : {}),
					};
				}

				if (level === "full") {
					return {
						ok: true,
						mode: "full",
						sessionId: options.sessionId,
						loadedMessageCount: allMessages.length,
						groupCount: index.groupsById.size,
						itemCount: index.itemsById.size,
						...(truncated ? { truncated, truncationReason } : {}),
						messages: allMessages,
					};
				}

				return {
					ok: true,
					mode: "condensed",
					sessionId: options.sessionId,
					loadedMessageCount: allMessages.length,
					groupCount: index.groupsById.size,
					itemCount: index.itemsById.size,
					...(truncated ? { truncated, truncationReason } : {}),
					entries: index.condensedEntries,
				};
			}),
		);
	scoped(sessions.command("rename").description("按完整宿主身份和名称版本修改会话主题名。"))
		.requiredOption("--session-id <id>", "精确会话 ID。")
		.requiredOption("--task-incarnation <number>", "宿主任务 createdAt。")
		.requiredOption("--name-version <number>", "当前名称版本，未命名为 0。")
		.requiredOption("--name <text>", "新的会话主题名。")
		.action((options: TaskConversationSessionCommandOptions) =>
			deps.run(async () => ({
				...(await deps
					.createClient(await deps.resolveWorkspace(options.projectPath))
					.runtime.renameTaskConversationSession.mutate(
						runtimeTaskConversationSessionRenameRequestSchema.parse({
							taskId: options.taskId,
							taskConversationSessionId: options.sessionId,
							expectedTaskIncarnationCreatedAtEpochMs: Number(options.taskIncarnation),
							expectedNameVersion: Number(options.nameVersion),
							conversationSessionName: options.name,
						}),
					)),
			})),
		);
	scoped(sessions.command("report").description("自愿回报，默认发给创建者；程序化回报不构成真人批准。"))
		.option("--target-session <id>", "同 Task 的会话 ID；current_main 表示受理时的当前主会话。")
		.option("--message <text>", "回报正文。")
		.option("--message-file <path>", "从 UTF-8 文件读取回报正文。")
		.requiredOption("--idempotency-key <key>", "本条回报的稳定幂等键。")
		.action((options: TaskConversationSessionCommandOptions) =>
			deps.run(async () => ({
				...(await deps
					.createClient(await deps.resolveWorkspace(options.projectPath))
					.runtime.reportTaskConversationSession.mutate(
						runtimeTaskConversationSessionReportRequestSchema.parse({
							taskId: options.taskId,
							text: await readMessage(options),
							targetTaskConversationSessionId: options.targetSession,
							idempotencyKey: options.idempotencyKey,
						}),
					)),
			})),
		);
	scoped(
		sessions
			.command("split-to-independent-task")
			.description("从同任务 Peer / By the way 侧会话分出独立任务（默认完整继承来源会话）。"),
	)
		.requiredOption("--session-id <id>", "来源侧会话 ID（task_collaborator 或 by_the_way）。")
		.option("--request-id <uuid>", "已有分出草稿的 UUID；与 --idempotency-key 互斥。")
		.option("--idempotency-key <key>", "稳定幂等键（确定性派生草稿 UUID，重试不重复建卡）。")
		.option("--start-in-plan-mode [value]", "实际创建时必须显式选择 true 或 false；--prepare-only 时可省略。")
		.option(
			"--context-inheritance <mode>",
			"fork_source_conversation（默认，完整继承）或 fresh_conversation（全新上下文）。",
		)
		.option(
			"--worktree-source <mode>",
			"local_main_immediately（默认）| local_main_after_source_task_landed | copy_source_git_working_state_immediately。",
		)
		.option("--description <text>", "本次分出说明（可选；写入新任务简介并用于自动命名）。")
		.option("--description-file <path>", "从 UTF-8 文件读取本次分出说明。")
		.option("--title <text>", "任务标题（可选，最多 80 字；留空自动推导并异步 AI 回填）。")
		.option("--prompt <text>", "Initial Prompt（完整继承时可留空；全新上下文时必填，除非启用 --generate-draft）。")
		.option("--prompt-file <path>", "从 UTF-8 文件读取 Initial Prompt。")
		.option("--agent-id <id>", "仅全新上下文模式可覆盖 Agent。")
		.option("--model <id>", "单次模型覆盖（支持 claude / codex / cursor / kimi / omp）。")
		.option("--task-agent-permission-mode <mode>", "单次权限档位。")
		.option("--codex-reasoning-effort <effort>", "Codex 推理强度覆盖。")
		.option("--model-provider-id <id>", "AI 草稿整理的模型 Provider ID。")
		.option("--generation-source <source>", "kanban_model_provider（默认）或 source_agent_fork。")
		.option("--generate-draft", "显式按需调用模型整理草稿（默认不自动发起付费请求）。")
		.option("--allow-incomplete-context", "存在来源缺口提示时，允许根据现有材料生成草稿。")
		.option("--prepare-only", "仅固定来源材料与原生种子并返回草稿快照，不创建或启动任务。")
		.action((options: TaskConversationSessionCommandOptions) =>
			deps.run(() => splitConversationSessionToIndependentTask(options, deps)),
		);
	scoped(sessions.command("list-independent-tasks").description("查询从任务或指定侧会话已分出的独立任务列表。"))
		.option("--session-id <id>", "按来源侧会话 ID 过滤。")
		.action((options: TaskConversationSessionCommandOptions) =>
			deps.run(async () => {
				if (!options.taskId) throw new Error("需要 --task-id 或 KANBAN_TASK_ID。");
				return {
					ok: true,
					...(await deps
						.createClient(await deps.resolveWorkspace(options.projectPath))
						.independentTaskCreation.list.query({
							sourceTaskId: options.taskId,
							sourceTaskConversationSessionId: options.sessionId,
						})),
				};
			}),
		);
}
