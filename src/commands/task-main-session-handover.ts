import { readFile } from "node:fs/promises";
import type { TRPCClient } from "@trpc/client";
import type { Command } from "commander";
import { z } from "zod";
import {
	isTaskMainSessionHandoverAgentSupported,
	TASK_MAIN_SESSION_HANDOVER_MODEL_OVERRIDE_SUPPORTED_AGENT_IDS,
	validateTaskMainSessionHandoverModelOverride,
} from "../core/task-main-session-handover-agent-capabilities";
import {
	type TaskMainSessionHandoverContextInheritanceMode,
	type TaskMainSessionHandoverDestination,
	type TaskMainSessionHandoverRequest,
	taskMainSessionHandoverAgentIdSchema,
	taskMainSessionHandoverContextInheritanceModeSchema,
	taskMainSessionHandoverExistingPeerAgentIdSchema,
	taskMainSessionHandoverRequestSchema,
} from "../core/task-main-session-handover-contract";
import type { RuntimeAppRouter } from "../trpc/app-router";
import { expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget } from "./peer-instance-task-target";

interface TaskMainSessionHandoverCommandDependencies {
	resolveWorkspace(projectPath: string | undefined): Promise<string>;
	createClient(workspaceId: string): TRPCClient<RuntimeAppRouter>;
	run(handler: () => Promise<Record<string, unknown>>): Promise<void>;
}

interface TaskMainSessionHandoverScopedOptions {
	taskId?: string;
	projectPath?: string;
}

interface TaskMainSessionHandoverExpectedHandoverOptions extends TaskMainSessionHandoverScopedOptions {
	expectedHandoverId?: string;
}

interface TaskMainSessionHandoverRequestCommandOptions extends TaskMainSessionHandoverScopedOptions {
	expectedMainSessionId?: string;
	requestId?: string;
	agentId?: string;
	startInPlanMode?: string;
	model?: string;
	existingSessionId?: string;
	contextInheritanceMode?: string;
	userContextNotes?: string;
	userContextNotesFile?: string;
	planReferencePath?: string[];
	taskIncarnation?: string;
}

const uuidSchema = z.string().uuid();

function requireNonEmptyOption(value: string | undefined, flagName: string, detail?: string): string {
	const trimmed = value?.trim();
	if (!trimmed) {
		throw new Error(detail ? `必须显式提供 ${flagName}（${detail}）。` : `必须显式提供 ${flagName}。`);
	}
	return trimmed;
}

function parseExplicitStartInPlanMode(value: string | undefined): boolean {
	if (value === "true") return true;
	if (value === "false") return false;
	throw new Error("必须显式提供 --start-in-plan-mode true 或 false；CLI 不读取界面 Plan 偏好，遗漏或非法值将被拒绝。");
}

function parseOptionalTaskIncarnation(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	const parsed = trimmed ? Number(trimmed) : Number.NaN;
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new Error("--task-incarnation 必须是正安全整数（见 task get 输出的 createdAt）。");
	}
	return parsed;
}

async function readUserContextNotes(options: TaskMainSessionHandoverRequestCommandOptions): Promise<string> {
	if (options.userContextNotes !== undefined && options.userContextNotesFile !== undefined) {
		throw new Error("--user-context-notes 与 --user-context-notes-file 不能同时使用。");
	}
	if (options.userContextNotesFile !== undefined) {
		return await readFile(options.userContextNotesFile, "utf8");
	}
	return options.userContextNotes ?? "";
}

async function buildTaskMainSessionHandoverRequest(
	options: TaskMainSessionHandoverRequestCommandOptions,
): Promise<TaskMainSessionHandoverRequest> {
	const taskId = requireNonEmptyOption(options.taskId, "--task-id");
	const expectedMainTaskConversationSessionId = requireNonEmptyOption(
		options.expectedMainSessionId,
		"--expected-main-session-id",
		"取自 main-session-handover prepare 返回的 mainTaskConversationSessionId",
	);
	const requestId = requireNonEmptyOption(options.requestId, "--request-id", "幂等 UUID");
	if (!uuidSchema.safeParse(requestId).success) {
		throw new Error("--request-id 必须是有效的 UUID。");
	}
	const rawAgentId = requireNonEmptyOption(options.agentId, "--agent-id");
	const startInPlanMode = parseExplicitStartInPlanMode(options.startInPlanMode);
	const existingSessionId = options.existingSessionId?.trim();
	if (options.existingSessionId !== undefined && !existingSessionId) {
		throw new Error("--existing-session-id 不能为空。");
	}

	let destination: TaskMainSessionHandoverDestination;
	if (existingSessionId) {
		if (options.model !== undefined) {
			throw new Error("交接给已有会话（--existing-session-id）时不能同时指定 --model。");
		}
		if (options.contextInheritanceMode !== undefined) {
			throw new Error("交接给已有会话（--existing-session-id）时不能同时指定 --context-inheritance-mode。");
		}
		const existingAgent = taskMainSessionHandoverExistingPeerAgentIdSchema.safeParse(rawAgentId);
		if (!existingAgent.success) {
			throw new Error(
				`交接给已有会话时 --agent-id 无效：${rawAgentId}（允许：${taskMainSessionHandoverExistingPeerAgentIdSchema.options.join("、")}）。`,
			);
		}
		destination = {
			kind: "existing_agent_session",
			agentId: existingAgent.data,
			taskConversationSessionId: existingSessionId,
		};
	} else {
		const targetAgent = taskMainSessionHandoverAgentIdSchema.safeParse(rawAgentId);
		if (!targetAgent.success || !isTaskMainSessionHandoverAgentSupported(targetAgent.data)) {
			throw new Error(
				`不支持的目标 --agent-id：${rawAgentId}（允许：${taskMainSessionHandoverAgentIdSchema.options.filter(isTaskMainSessionHandoverAgentSupported).join("、")}）。`,
			);
		}
		let contextInheritanceMode: TaskMainSessionHandoverContextInheritanceMode =
			"fresh_context_with_handover_material";
		if (options.contextInheritanceMode !== undefined) {
			const parsedMode = taskMainSessionHandoverContextInheritanceModeSchema.safeParse(
				options.contextInheritanceMode.trim(),
			);
			if (!parsedMode.success || parsedMode.data === "fresh_context_with_initial_prompt") {
				throw new Error(
					`--context-inheritance-mode 无效：${options.contextInheritanceMode}（允许：${taskMainSessionHandoverContextInheritanceModeSchema.options.filter((mode) => mode !== "fresh_context_with_initial_prompt").join("、")}）。`,
				);
			}
			contextInheritanceMode = parsedMode.data;
		}
		destination = {
			kind: "new_agent_session",
			agentId: targetAgent.data,
			contextInheritanceMode,
		};
	}

	const modelValidation = validateTaskMainSessionHandoverModelOverride(destination, options.model);
	if (!modelValidation.ok) {
		throw new Error(modelValidation.error);
	}

	const localTaskIncarnation = parseOptionalTaskIncarnation(options.taskIncarnation);
	const peerExpectedTaskIncarnation =
		expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget().expectedTaskIncarnationCreatedAtEpochMs;
	if (
		localTaskIncarnation !== undefined &&
		peerExpectedTaskIncarnation !== undefined &&
		localTaskIncarnation !== peerExpectedTaskIncarnation
	) {
		throw new Error("--task-incarnation 与 --expect-task-incarnation 数值不一致。");
	}
	const expectedTaskIncarnationCreatedAtEpochMs = localTaskIncarnation ?? peerExpectedTaskIncarnation;

	const userContextNotes = await readUserContextNotes(options);
	const additionalPlanReferencePaths = (options.planReferencePath ?? [])
		.map((path) => path.trim())
		.filter((path) => path.length > 0);
	if ((options.planReferencePath ?? []).length !== additionalPlanReferencePaths.length) {
		throw new Error("--plan-reference-path 不能为空。");
	}

	const isCodexTarget = destination.agentId === "codex";
	return taskMainSessionHandoverRequestSchema.parse({
		taskId,
		...(expectedTaskIncarnationCreatedAtEpochMs !== undefined ? { expectedTaskIncarnationCreatedAtEpochMs } : {}),
		expectedMainTaskConversationSessionId,
		requestId,
		destination,
		// CLI 安全护栏：固定等待就绪，不隐式强杀运行中或等待用户决策的活跃会话；
		// 始终保留默认只读交接汇报提示词，不暴露无提示词切换或自定义覆盖提示词。
		busySessionHandoverStrategy: "wait_until_ready",
		...(destination.kind === "new_agent_session" ? { startNewTargetInPlanMode: startInPlanMode } : {}),
		...(isCodexTarget ? { includeCodexPlanPrefix: startInPlanMode } : {}),
		...(modelValidation.override ? { modelId: modelValidation.override.modelId } : {}),
		userContextNotes,
		additionalPlanReferencePaths,
	});
}

export function registerTaskMainSessionHandoverCommands(
	task: Command,
	deps: TaskMainSessionHandoverCommandDependencies,
): void {
	const handover = task
		.command("main-session-handover")
		.description("预览、发起、查询、取消或重试任务主会话交接（带安全护栏，默认 wait_until_ready）。")
		.addHelpText(
			"after",
			`
标准闭环：
  1. prepare  读取目标任务当前 mainTaskConversationSessionId、忙碌会话与目标 Agent 能力
  2. request  显式携带 --expected-main-session-id、--request-id (UUID) 与 --start-in-plan-mode true|false 发起交接
  3. status   轮询交接状态，必要时执行 cancel 或 retry

安全护栏：
  - 所有子命令必须显式提供 --task-id（不默认取当前会话 KANBAN_TASK_ID）
  - CLI 固定 busySessionHandoverStrategy=wait_until_ready，绝不隐式强杀活跃或待答会话
  - 始终保留默认只读汇报交接提示词（不视为新一轮真人批准）
  - 支持可选 --model <id> 覆盖新建目标会话模型（支持：${TASK_MAIN_SESSION_HANDOVER_MODEL_OVERRIDE_SUPPORTED_AGENT_IDS.join("、")}）`,
		);

	handover
		.command("prepare")
		.description("只读预览主会话交接材料、当前主会话 ID、忙碌会话与目标 Agent 能力。")
		.option("--task-id <id>", "目标任务 ID（必填）。")
		.option("--project-path <path>", "项目主仓库路径。")
		.action((options: TaskMainSessionHandoverScopedOptions) =>
			deps.run(async () => {
				const taskId = requireNonEmptyOption(options.taskId, "--task-id");
				const client = deps.createClient(await deps.resolveWorkspace(options.projectPath));
				return {
					ok: true,
					...(await client.runtime.prepareTaskMainSessionHandover.query({ taskId })),
				};
			}),
		);

	handover
		.command("request")
		.description("发起受护栏保护的主会话交接请求（固定 wait_until_ready 与默认只读汇报边界）。")
		.option("--task-id <id>", "目标任务 ID（必填）。")
		.option(
			"--expected-main-session-id <id>",
			"必填；取自 main-session-handover prepare 返回的 mainTaskConversationSessionId，防止并发漂移。",
		)
		.option("--request-id <uuid>", "必填；本次交接请求的幂等 UUID。")
		.option("--agent-id <id>", "必填；目标 Agent ID（如 codex、claude、cursor、kimi、omp、antigravity）。")
		.option(
			"--start-in-plan-mode <true|false>",
			"必填；显式指定目标会话是否以 Plan Mode 启动（true 或 false；Codex 同步控制 /plan 前缀，既有非 Codex peer 会话沿用原启动设置）。",
		)
		.option(
			"--model <id>",
			`可选；覆盖新建目标会话的模型 ID（仅支持 ${TASK_MAIN_SESSION_HANDOVER_MODEL_OVERRIDE_SUPPORTED_AGENT_IDS.join("、")}，缺省沿用目标 Agent 默认模型）。`,
		)
		.option(
			"--existing-session-id <id>",
			"可选；交接给同任务既有 peer 会话 ID（不能与 --model 或 --context-inheritance-mode 同用）。",
		)
		.option(
			"--context-inheritance-mode <mode>",
			"可选；新建目标会话上下文模式：fresh_context_with_handover_material（默认）或 fork_complete_native_conversation。",
		)
		.option("--user-context-notes <text>", "可选；附带给接任会话的补充上下文备注。")
		.option(
			"--user-context-notes-file <path>",
			"可选；从 UTF-8 文件读取补充上下文备注（与 --user-context-notes 互斥）。",
		)
		.option(
			"--plan-reference-path <path>",
			"可选；附加计划文档路径，可重复传入。",
			(value: string, previous: string[]) => [...previous, value],
			[] as string[],
		)
		.option("--task-incarnation <epochMs>", "可选；目标任务 createdAt（毫秒时间戳），校验任务未换代。")
		.option("--project-path <path>", "项目主仓库路径。")
		.action((options: TaskMainSessionHandoverRequestCommandOptions) =>
			deps.run(async () => {
				const request = await buildTaskMainSessionHandoverRequest(options);
				const client = deps.createClient(await deps.resolveWorkspace(options.projectPath));
				return {
					ok: true,
					...(await client.runtime.requestTaskMainSessionHandover.mutate(request)),
				};
			}),
		);

	handover
		.command("status")
		.description("只读查询目标任务当前主会话交接状态与恢复可用性。")
		.option("--task-id <id>", "目标任务 ID（必填）。")
		.option("--project-path <path>", "项目主仓库路径。")
		.action((options: TaskMainSessionHandoverScopedOptions) =>
			deps.run(async () => {
				const taskId = requireNonEmptyOption(options.taskId, "--task-id");
				const client = deps.createClient(await deps.resolveWorkspace(options.projectPath));
				return {
					ok: true,
					...(await client.runtime.getTaskMainSessionHandoverStatus.query({ taskId })),
				};
			}),
		);

	handover
		.command("cancel")
		.description("取消尚未切主的待执行或失败主会话交接。")
		.option("--task-id <id>", "目标任务 ID（必填）。")
		.option("--expected-handover-id <id>", "可选；取自 status 返回的 handoverId，防止并发误取消另一笔交接。")
		.option("--project-path <path>", "项目主仓库路径。")
		.action((options: TaskMainSessionHandoverExpectedHandoverOptions) =>
			deps.run(async () => {
				const taskId = requireNonEmptyOption(options.taskId, "--task-id");
				const expectedHandoverId = options.expectedHandoverId?.trim();
				if (options.expectedHandoverId !== undefined && !expectedHandoverId) {
					throw new Error("--expected-handover-id 不能为空。");
				}
				const client = deps.createClient(await deps.resolveWorkspace(options.projectPath));
				return {
					ok: true,
					...(await client.runtime.cancelTaskMainSessionHandover.mutate({
						taskId,
						...(expectedHandoverId ? { expectedHandoverId } : {}),
					})),
				};
			}),
		);

	handover
		.command("retry")
		.description("重试已确认未投递的失败主会话交接（护栏禁止重试 interrupt_blocking_sessions 交接）。")
		.option("--task-id <id>", "目标任务 ID（必填）。")
		.option("--expected-handover-id <id>", "可选；取自 status 返回的 handoverId，防止并发误重试另一笔交接。")
		.option("--project-path <path>", "项目主仓库路径。")
		.action((options: TaskMainSessionHandoverExpectedHandoverOptions) =>
			deps.run(async () => {
				const taskId = requireNonEmptyOption(options.taskId, "--task-id");
				const expectedHandoverId = options.expectedHandoverId?.trim();
				if (options.expectedHandoverId !== undefined && !expectedHandoverId) {
					throw new Error("--expected-handover-id 不能为空。");
				}
				const client = deps.createClient(await deps.resolveWorkspace(options.projectPath));
				return {
					ok: true,
					...(await client.runtime.retryTaskMainSessionHandover.mutate({
						taskId,
						...(expectedHandoverId ? { expectedHandoverId } : {}),
						forbidInterruptBlockingSessions: true,
					})),
				};
			}),
		);
}
