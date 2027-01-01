import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
	buildAntigravityNativeTranscriptPath,
	getAntigravityUserHomeDirectoryPath,
} from "../agent-session-history/antigravity-native-transcript";
import { isPriorAgentConversationResumptionRequested } from "../core/prior-agent-conversation-resumption";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { isAntigravityConversationId } from "../terminal/antigravity-terminal-status";
import type {
	AcpConnectionRuntimeHandlers,
	AcpTaskConnection,
	AcpTaskConnectionStartInput,
} from "./acp-client-connection-runtime";
import {
	ACP_AGENT_METHODS,
	type AcpClientConnection,
	type AcpNewSessionResponse,
	type AcpRequestPermissionRequest,
	type AcpRequestPermissionResponse,
	type AcpSessionNotification,
} from "./acp-protocol-boundary";
import {
	AntigravityAcpError,
	createAntigravityCliDirectory,
	verifyAntigravityCli,
	verifyAntigravityTier,
} from "./antigravity-acp-identity";

// 建卡时仅探测本地程序和路由。账号与订阅须在实际启动时交叉核验。
export async function getAntigravityNativeChatAvailability(cwd: string) {
	try {
		await verifyAntigravityCli(cwd, process.env);
		return null;
	} catch (error) {
		return error instanceof AntigravityAcpError ? error.message : "暂时无法核验 Antigravity 安装。";
	}
}

const bindingSchema = z.object({
	account: z.string(),
	cwd: z.string(),
	generation: z.string(),
	childPid: z.number().int().positive(),
	sessionId: z.string().refine(isAntigravityConversationId).optional(),
	permission: z.string(),
	mode: z.enum(["default", "plan"]),
	model: z.string().optional(),
	effort: z.string().optional(),
	pending: z.string().optional(),
	executionConfirmedAt: z.number().optional(),
	awaitingHumanExecution: z.boolean().optional(),
	hasSubmitted: z.boolean().optional(),
});
type Binding = z.infer<typeof bindingSchema>;

function bindingPath(workspaceId: string, taskId: string, taskCreatedAt: number) {
	const key = createHash("sha256")
		.update(JSON.stringify([workspaceId, taskId, taskCreatedAt]))
		.digest("hex");
	return join(getRuntimeHomePath(), "antigravity-native-chat", key, "binding.json");
}
async function readBinding(path: string) {
	try {
		return bindingSchema.parse(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new AntigravityAcpError("Antigravity 绑定不可读，未启动。");
	}
}

export async function readBoundAntigravityThreadForRecovery(
	workspaceId: string,
	taskId: string,
	taskCreatedAt: number,
) {
	const bound = await readBinding(bindingPath(workspaceId, taskId, taskCreatedAt));
	return bound?.hasSubmitted ? (bound.sessionId ?? null) : null;
}

function processMayBeAlive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

const invalidMode = "Antigravity 未确认所选模型、思考强度或模式，已暂停投递。";
const invalidBinding = "Antigravity 原生身份、账户、权限或会话归属不符，未继续执行。";
const uncertain = "上一条 Antigravity 输入的处理结果尚未确认，请核对原会话记录。";
type Config = NonNullable<AcpNewSessionResponse["configOptions"]>;

function current(options: Config, key: string) {
	const option = options.find((item) => item.id === key);
	return option?.type === "select" ? option.currentValue : undefined;
}

// agy 1.6.7 的 model 与 thought_level 分开选择。session/load 后 mode 可能回到 default，
// 每个请求必须用响应中完整配置复核，不能根据 set_mode 的空回包推定 Plan 已恢复。
export async function configureAntigravitySession(
	options: Config,
	requested: Pick<Binding, "mode" | "model" | "effort">,
	setOption: (id: string, value: string) => Promise<Config>,
) {
	const model = requested.model === "default" ? undefined : requested.model;
	const exact = options.find((item) => item.id === "model");
	const offered =
		exact?.type === "select"
			? exact.options.flatMap((item) => ("value" in item ? [item.value] : item.options.map((o) => o.value)))
			: [];
	const base =
		model && !offered.includes(model)
			? offered.filter((id) => model.startsWith(`${id}-`)).sort((a, b) => b.length - a.length)[0]
			: undefined;
	const suffix = base ? model?.slice(base.length + 1) : undefined;
	if (suffix && requested.effort && suffix !== requested.effort) throw new AntigravityAcpError(invalidMode);
	const values: [string, string | undefined][] = [
		["model", base ?? model],
		["thought_level", requested.effort ?? suffix],
		["mode", requested.mode],
	];
	let effective = options;
	for (const [id, value] of values) {
		if (!value || current(effective, id) === value) continue;
		const item = effective.find((option) => option.id === id);
		if (
			item?.type !== "select" ||
			!item.options.some((choice) =>
				"value" in choice ? choice.value === value : choice.options.some((option) => option.value === value),
			)
		)
			throw new AntigravityAcpError(invalidMode);
		effective = await setOption(id, value);
	}
	if (values.some(([id, value]) => value && value !== current(effective, id)) || !current(effective, "model"))
		throw new AntigravityAcpError(invalidMode);
	return effective;
}

export async function prepareAntigravitySession(
	input: AcpTaskConnectionStartInput,
	workspaceId: string | undefined,
	environment: NodeJS.ProcessEnv,
	handlers: AcpConnectionRuntimeHandlers,
) {
	const resuming = isPriorAgentConversationResumptionRequested(input);
	if (
		!workspaceId ||
		!input.taskCreatedAt ||
		!input.runtimeSessionIncarnationId ||
		input.systemPromptArguments?.length ||
		input.taskConversationSessionContextForkSourceNativeSessionId ||
		input.transportSwitchSource ||
		(resuming
			? !isAntigravityConversationId(input.observedAgentNativeSessionId ?? "")
			: !!input.observedAgentNativeSessionId)
	)
		throw new AntigravityAcpError(invalidBinding);
	const cwd = await realpath(input.cwd);
	const cli = await verifyAntigravityCli(cwd, environment);
	const account = await cli.checkLogin();
	const path = bindingPath(workspaceId, input.taskId, input.taskCreatedAt);
	const directory = dirname(path);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const lock = { path: directory, type: "directory" as const, lockfilePath: `${directory}.lock`, retries: 0 };
	const generation = input.runtimeSessionIncarnationId;
	let binding: Binding;
	let closed = false;
	let active = false;
	let cancelled = false;
	let localDecision: string | null = null;

	let configuring = false;
	let terminate: () => void;
	const permissions = new Set<string>();
	function expirePermissions() {
		for (const id of permissions) handlers.onNativeRequestExpired?.(input.taskId, id);
		permissions.clear();
	}
	function close() {
		if (closed) return;
		closed = true;
		expirePermissions();
		if (localDecision) handlers.onNativeRequestExpired?.(input.taskId, localDecision);
		localDecision = null;
	}
	let settings: Awaited<ReturnType<typeof createAntigravityCliDirectory>> | undefined;
	function assertCurrent() {
		if (closed || input.isRuntimeSessionIncarnationCurrent?.() === false)
			throw new AntigravityAcpError(invalidBinding);
		input.assertWriteAllowed?.();
	}
	async function verify() {
		assertCurrent();
		if ((await cli.checkLogin()) !== account) throw new AntigravityAcpError(invalidBinding);
		await settings?.check();
		assertCurrent();
	}
	async function save(update: Partial<Binding>) {
		await lockedFileSystem.withLock(lock, async () => {
			const prior = await readBinding(path);
			assertCurrent();
			if (prior?.generation !== generation) throw new AntigravityAcpError(invalidBinding);
			const next = { ...binding, ...update };
			await lockedFileSystem.writeJsonFileAtomic(path, next, { fileMode: 0o600 });
			binding = next;
		});
	}
	async function acquire(childPid: number | undefined, stopProcess: () => void) {
		if (!childPid) throw new AntigravityAcpError(invalidBinding);
		terminate = stopProcess;
		await lockedFileSystem.withLock(lock, async () => {
			const prior = await readBinding(path);
			assertCurrent();
			if (prior && processMayBeAlive(prior.childPid))
				throw new AntigravityAcpError("旧 Antigravity 进程尚未确认退出。");
			if (
				resuming
					? !prior ||
						prior.cwd !== cwd ||
						prior.account !== account ||
						prior.sessionId !== input.observedAgentNativeSessionId ||
						(prior.permission !== input.permissionMode && input.permissionMode !== "ask_for_every_tool_use")
					: prior?.hasSubmitted
			)
				throw new AntigravityAcpError(invalidBinding);
			binding = {
				...(resuming ? prior : {}),
				account,
				cwd,
				generation,
				childPid,
				permission: input.permissionMode,
				mode: resuming && prior ? prior.mode : input.startInPlanMode ? "plan" : "default",
				model: resuming ? prior?.model : input.modelId,
				effort: resuming ? prior?.effort : input.reasoningEffort,
			};
			await lockedFileSystem.writeJsonFileAtomic(path, binding, { fileMode: 0o600 });
		});
	}
	function offerDecision() {
		if (closed || active || localDecision || !handlers.onNativeDecision || !binding.sessionId) return;
		const event = binding.pending;
		if (!event) return;
		const requestId = randomUUID();
		localDecision = requestId;
		void handlers
			.onNativeDecision(input.taskId, {
				local: true,
				requestId,
				kind: "elicitation_form",
				promptMarkdown: `${uncertain}取消后仍可能入史。解除等待不会重发原消息。`,
				options: [{ optionId: "abandon", kind: "reject_once", label: "已核对记录，解除等待" }],
				claim: async (resolution) => {
					await verify();
					if (localDecision !== requestId || active || event !== binding.pending)
						throw new AntigravityAcpError(invalidBinding);
					if (event && resolution.optionId === "abandon") {
						await save({ pending: undefined });
						handlers.onNativeReceiptAbandoned?.(input.taskId, event, binding.sessionId ?? "");
					}
				},
			})
			.finally(() => {
				if (localDecision === requestId) localDecision = null;
			});
	}
	async function permission(request: AcpRequestPermissionRequest): Promise<AcpRequestPermissionResponse> {
		const refused: AcpRequestPermissionResponse = { outcome: { outcome: "cancelled" } };
		const event = binding?.pending;
		const options = request.options.filter((option) => option.kind === "allow_once" || option.kind === "reject_once");
		if (!active || cancelled || closed || !event || !handlers.onNativeDecision || !options.length) return refused;
		const requestId = randomUUID();
		permissions.add(requestId);
		const answer = await handlers
			.onNativeDecision(input.taskId, {
				requestId,
				kind: "tool_permission",
				promptMarkdown: request.toolCall.title ?? request.toolCall.toolCallId,
				options: options.map((option) => ({ optionId: option.optionId, kind: option.kind, label: option.name })),
				claim: async () => {
					await verify();
					if (!active || cancelled || event !== binding.pending || !permissions.has(requestId))
						throw new AntigravityAcpError(invalidBinding);
				},
			})
			.finally(() => permissions.delete(requestId));
		if (
			!active ||
			cancelled ||
			closed ||
			input.isRuntimeSessionIncarnationCurrent?.() === false ||
			event !== binding.pending ||
			answer.outcome !== "selected" ||
			!answer.optionId ||
			!options.some((option) => option.optionId === answer.optionId)
		)
			return refused;
		return { outcome: { outcome: "selected", optionId: answer.optionId } };
	}
	async function bind(connection: AcpClientConnection, session: AcpNewSessionResponse) {
		const sessionId = session.sessionId;
		if (!isAntigravityConversationId(sessionId) || (resuming && sessionId !== binding.sessionId))
			throw new AntigravityAcpError(invalidBinding);
		verifyAntigravityTier(session);
		let config = session.configOptions ?? [];
		const configure = async (mode: Binding["mode"], manual = false) => {
			configuring = true;
			try {
				config = await configureAntigravitySession(config, { ...binding, mode }, async (configId, value) => {
					assertCurrent();
					const reply = await connection.agent.request(ACP_AGENT_METHODS.session_set_config_option, {
						sessionId,
						configId,
						value,
					});
					return reply.configOptions;
				});
				await save({
					sessionId,
					mode,
					...(manual
						? {
								executionConfirmedAt: mode === "default" ? Date.now() : undefined,
								awaitingHumanExecution: mode === "default",
							}
						: {}),
					model: current(config, "model"),
					effort: current(config, "thought_level"),
				});
				handlers.onNativeMode?.(input.taskId, mode);
			} finally {
				configuring = false;
			}
		};
		await verify();
		await configure(binding.mode);
		const assertCanSubmit = async (_version?: string, humanQueuedAt?: number, programmatic = false) => {
			if (programmatic && binding.awaitingHumanExecution)
				throw new AntigravityAcpError("请先主动发送一条新指令，程序消息不能开启执行。");
			if (
				binding.mode === "default" &&
				binding.executionConfirmedAt !== undefined &&
				humanQueuedAt !== undefined &&
				humanQueuedAt <= binding.executionConfirmedAt
			)
				throw new AntigravityAcpError("该消息在规划模式下排队，请先切回 Plan 再提交。");
			assertCurrent();
			if (active) throw new AntigravityAcpError("Antigravity 正在处理上一条输入，请排队发送。");
			if (binding.pending) throw new AntigravityAcpError(uncertain);
		};
		const prompt: AcpTaskConnection["prompt"] = async (blocks, evidence) => {
			await assertCanSubmit(
				undefined,
				evidence?.humanQueuedAt,
				evidence?.queued && evidence.humanQueuedAt === undefined,
			);
			if (active || !evidence) throw new AntigravityAcpError(invalidBinding);
			active = true;
			cancelled = false;
			try {
				evidence.assertCurrent();
				await verify();
				evidence.assertCurrent();
				if (localDecision) handlers.onNativeRequestExpired?.(input.taskId, localDecision);

				evidence.assertCurrent();
				await save({ pending: evidence.eventId, hasSubmitted: true });
				evidence.assertCurrent();
				assertCurrent();
				const response = await connection.agent.request(ACP_AGENT_METHODS.session_prompt, {
					sessionId,
					prompt: blocks,
				});
				if (!cancelled && response.stopReason !== "cancelled") {
					evidence.assertCurrent();
					await save({ pending: undefined, awaitingHumanExecution: false });
					evidence.accepted();
				}
				return response;
			} catch (error) {
				throw error instanceof AntigravityAcpError
					? error
					: new AntigravityAcpError(binding.pending ? uncertain : invalidBinding);
			} finally {
				active = false;
				expirePermissions();
				if (cancelled && !closed) offerDecision();
			}
		};
		return {
			prompt,
			assertCanSubmit,
			notifyReadyForInput: offerDecision,
			transcriptPath: buildAntigravityNativeTranscriptPath(getAntigravityUserHomeDirectoryPath(), sessionId),
			async cancel() {
				cancelled = true;
				expirePermissions();
				await connection.agent.notify(ACP_AGENT_METHODS.session_cancel, { sessionId });
			},
			async setSessionMode(mode: string) {
				if (mode !== "plan" && mode !== "default") throw new AntigravityAcpError(invalidMode);
				await assertCanSubmit();
				await verify();
				try {
					await configure(mode, true);
				} catch (error) {
					// 远端可能已切换，配置无法回读时关闭旧连接，禁止按旧设置继续发送。
					terminate?.();
					throw error;
				}
			},
		};
	}
	return {
		...cli,
		async prepareSpawn() {
			settings = await createAntigravityCliDirectory(input.permissionMode === "bypass_all_permission_prompts");
			return ["--cli_dir_name", settings.name];
		},
		disposeSettings: async () => {
			await settings?.dispose();
		},
		acquire,
		bind,
		permission,
		close,
		acceptUpdate(notification: AcpSessionNotification) {
			if (closed || configuring || !binding?.sessionId || binding.sessionId !== notification.sessionId) return false;
			const update = notification.update;
			// 在途和空闲时都必须拦截未授权的模式或型号变化。只丢弃通知会让工具在未知权限下继续执行。
			if (
				(update.sessionUpdate === "current_mode_update" && update.currentModeId !== binding.mode) ||
				(update.sessionUpdate === "config_option_update" &&
					(current(update.configOptions, "mode") !== binding.mode ||
						current(update.configOptions, "model") !== binding.model ||
						current(update.configOptions, "thought_level") !== binding.effort))
			) {
				close();
				terminate();
				return false;
			}
			return active && !cancelled && Boolean(binding.pending);
		},
	};
}
