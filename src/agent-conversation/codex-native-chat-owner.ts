import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import type { AcpTaskConnectionStartInput } from "../acp-client-session/acp-client-connection-runtime";
import {
	buildCodexConversationStorageEnvironment,
	prepareManagedCodexConversationStorageHome,
	resolveCanonicalUserCodexHomeForManagedStorage,
	resolveManagedCodexNativeConfigurationArguments,
	resolveUserCodexHomeDirectoryPath,
} from "../codex-conversation-storage/codex-conversation-storage-home";
import { resolveNativeChatBinary } from "../codex-conversation-storage/resolve-preferred-codex-binary";
import type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/runtime-home-path";

const routeKeys =
	/^(?:(?:OPENAI|AZURE_OPENAI|CODEX)_(?:API_KEY|API_BASE|BASE_URL|API_BASE_URL|ACCESS_TOKEN|AUTH_TOKEN|PROVIDER|MODEL_PROVIDER|CHATGPT_BASE_URL|ENDPOINT)|CHATGPT_BASE_URL|(?:ALL|HTTP|HTTPS)_PROXY)$/i;
const invalidLogin = "未确认本机 ChatGPT 订阅身份，请在运行设备重新登录 Codex。";
const invalidRoute = "存在 API Key、自定义模型路由或代理，已暂停 Codex 对话。";
const digest = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const accountSchema = z.object({
	account: z.object({ type: z.literal("chatgpt"), planType: z.string().min(1) }),
	userId: z.string().min(1),
	workspaceRouting: z.object({ backendOrigin: z.string(), chatgptAccountId: z.string().min(1) }),
});
const configSchema = z.object({
	config: z.object({
		model_provider: z.literal("openai").nullish(),
		openai_base_url: z.nullish(z.never()),
		chatgpt_base_url: z.literal("https://chatgpt.com/backend-api/"),
		model_providers: z
			.record(z.string(), z.unknown())
			.refine((v) => Object.keys(v).length === 0)
			.nullish(),
		shell_environment_policy: z.object({ set: z.record(z.string(), z.unknown()).nullish() }).nullish(),
	}),
});

function checkEnvironment(environment: NodeJS.ProcessEnv) {
	if (Object.entries(environment).some(([k, v]) => v && routeKeys.test(k))) throw new Error(invalidRoute);
}

// 独立探测不创建进程外会话、读取账号或更改用户配置。真正启动及每次写入仍须核验。
export async function getCodexNativeChatAvailability(cwd: string) {
	try {
		checkEnvironment(process.env);
	} catch {
		return invalidRoute;
	}
	try {
		await resolveNativeChatBinary(process.env, cwd);
		return null;
	} catch {
		return "请在本机安装 Codex CLI 0.172 或更高正式版本，也可选择终端。";
	}
}
// 只把身份指纹留在本机。登录状态和模型供应商必须同时吻合，禁止把账号、用量或凭据送进消息流。
export async function verifyCodexChatSubscription(
	port: CodexAppServerRequestPort,
	cwd: string,
	environment: NodeJS.ProcessEnv,
) {
	checkEnvironment(environment);
	const effective = configSchema.safeParse(await port.request("config/read", { cwd }));
	if (
		!effective.success ||
		Object.keys(effective.data.config.shell_environment_policy?.set ?? {}).some((k) => routeKeys.test(k))
	)
		throw new Error(invalidRoute);
	const result = accountSchema.safeParse(await port.request("account/read", { refreshToken: false }));
	if (!result.success) throw new Error(invalidLogin);
	const { account, userId, workspaceRouting } = result.data;
	if (
		!/^https:\/\/chatgpt\.com(?:\/|$)/.test(workspaceRouting.backendOrigin) ||
		!["plus", "pro", "prolite", "promax", "go", "team", "business", "enterprise", "edu"].includes(account.planType)
	)
		throw new Error(invalidLogin);
	return digest([userId, workspaceRouting.chatgptAccountId]);
}

const stateSchema = z.object({
	ownerPid: z.number().nullable(),
	childPid: z.number().nullable(),
	generation: z.string(),
	account: z.string().optional(),
	thread: z.string().optional(),
	cwd: z.string(),
	mode: z.enum(["plan", "default"]),
	// 旧 proposedPlan 只有 item 或 turn ID，没有正文版本，绝不能用于审批。
	proposal: z
		.object({ thread: z.string(), turn: z.string(), item: z.string(), version: z.string(), approved: z.boolean() })
		.optional(),
	awaitingHumanExecution: z.boolean().optional(),
	executionConfirmedAt: z.number().optional(),
	abandoned: z.array(z.object({ event: z.string(), clientId: z.string(), turn: z.string().optional() })).optional(),
	model: z.string().optional(),
	effort: z.string().nullish(),
	permission: z.string(),
	input: z
		.object({
			event: z.string(),
			clientId: z.string(),
			turn: z.string().optional(),
			approvedPlanVersion: z.string().optional(),
		})
		.optional(),
	lastConfirmedTurnId: z.string().optional(),
	lastIntent: z.string().optional(),
	decisions: z.record(z.string(), z.enum(["claimed", "writing", "written", "resolved"])).optional(),
});
type NativeBinding = z.infer<typeof stateSchema>;

export function bindingDirectory(workspaceId: string, taskId: string, taskCreatedAt?: number) {
	return join(getRuntimeHomePath(), "codex-native-chat", digest([workspaceId, taskId, taskCreatedAt ?? null]));
}

async function readBinding(path: string) {
	try {
		return stateSchema.parse(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new Error("原生对话绑定不可读，未启动。");
	}
}

// 崩溃可能发生在写入原生输入凭据与工作区发布摘要之间。这个只读提示不授予写权限，
// 真正启动时仍须在锁内重新核对同一绑定、目录、权限、进程与登录。
export async function readBoundCodexThreadForRecovery(workspaceId: string, taskId: string, taskCreatedAt: number) {
	const prior = await readBinding(join(bindingDirectory(workspaceId, taskId, taskCreatedAt), "binding.json"));
	if (!prior?.thread || !(prior.input || prior.abandoned?.length || prior.lastConfirmedTurnId)) return null;
	if (!prior.account) throw new Error("原生对话缺少账号绑定，未重发原题。");
	return prior.thread;
}

export async function checkBoundCodexSwitchSource(
	workspaceId: string,
	taskId: string,
	taskCreatedAt: number,
	source: { nativeSessionId: string; account: string; cwd: string },
	fromGui: boolean,
) {
	const prior = await readBinding(join(bindingDirectory(workspaceId, taskId, taskCreatedAt), "binding.json"));
	if (!prior && !fromGui) return;
	if (
		!prior ||
		prior.thread !== source.nativeSessionId ||
		prior.cwd !== source.cwd ||
		prior.account !== source.account ||
		(prior.input && (!prior.input.turn || prior.input.turn !== prior.lastConfirmedTurnId)) ||
		prior.proposal ||
		Object.values(prior.decisions ?? {}).some((d) => d !== "resolved")
	)
		throw new Error("原会话身份、投递或审批尚未核实，无法切换。");
	return { lastTurnId: prior.lastConfirmedTurnId, mode: prior.mode, model: prior.model, effort: prior.effort ?? null };
}

function pidMayBeAlive(pid: number | null) {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

// 文件锁只负责串行更新。即使锁超时，被挂起的旧进程和孤儿 App Server 都不能被新实例接管。
export async function acquireCodexChatOwner(
	workspaceId: string,
	input: AcpTaskConnectionStartInput,
	environment: NodeJS.ProcessEnv,
) {
	checkEnvironment(environment);
	checkEnvironment(input.env ?? {});
	const cwd = await realpath(input.cwd);
	const binary = await resolveNativeChatBinary(environment, cwd);
	const binaryStat = await stat(binary);
	const originalHome = await resolveCanonicalUserCodexHomeForManagedStorage(
		resolveUserCodexHomeDirectoryPath(environment, cwd),
	);
	const home = await prepareManagedCodexConversationStorageHome(originalHome);
	const args = await resolveManagedCodexNativeConfigurationArguments(home, []);
	const childEnvironment: NodeJS.ProcessEnv = {
		...environment,
		KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID: input.runtimeSessionIncarnationId,
		...input.env,
		...buildCodexConversationStorageEnvironment(home),
	};
	for (const key of Object.keys(childEnvironment)) {
		if (
			/^(?:CODEX_THREAD_ID|CODEX_INTERNAL_.*|CODEX_APP_SERVER_.*|CODEX_EXECUTABLE|OPENAI_ORG_ID|OPENAI_PROJECT_ID)$/i.test(
				key,
			)
		)
			delete childEnvironment[key];
	}
	const dir = bindingDirectory(workspaceId, input.taskId, input.taskCreatedAt);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, "binding.json");
	const unlock = await lockedFileSystem.acquireLock({
		path: dir,
		type: "directory",
		lockfilePath: `${dir}.lock`,
		retries: 0,
	});
	try {
		const prior = await readBinding(path);
		const incoming = input.transportSwitchSource;
		if (
			incoming &&
			(input.priorAgentConversationResumption?.resumptionCause !== "agent_session_transport_channel_switch" ||
				!incoming.account ||
				!incoming.lastTurnId ||
				incoming.nativeSessionId !== input.observedAgentNativeSessionId ||
				!input.observedAgentNativeSessionId ||
				!(await realpath(incoming.transcriptPath)).startsWith((await realpath(home)) + sep) ||
				(prior &&
					((prior.input && (!prior.input.turn || prior.input.turn !== prior.lastConfirmedTurnId)) ||
						prior.account !== incoming.account)))
		)
			throw new Error("终端会话的原生归属或投递证据不一致。");
		if (prior && (pidMayBeAlive(prior.ownerPid) || pidMayBeAlive(prior.childPid)))
			throw new Error("上一个原生宿主尚未确认退出。");
		if (
			input.observedAgentNativeSessionId &&
			(!prior
				? !incoming
				: prior.thread !== input.observedAgentNativeSessionId ||
					prior.cwd !== cwd ||
					(prior.permission !== input.permissionMode && input.permissionMode !== "ask_for_every_tool_use"))
		)
			throw new Error("原生线程、目录或权限与保存的绑定不符。");
		if (
			!input.observedAgentNativeSessionId &&
			prior?.thread &&
			(prior.input || prior.abandoned?.length || prior.lastConfirmedTurnId)
		)
			throw new Error("此任务已有原生线程，请恢复原会话。");
		const state: NativeBinding = {
			...(prior?.thread && input.observedAgentNativeSessionId ? prior : {}),
			...(incoming ? { account: incoming.account, thread: incoming.nativeSessionId } : {}),
			generation: input.runtimeSessionIncarnationId ?? randomUUID(),
			ownerPid: process.pid,
			childPid: null,
			cwd,
			permission: input.permissionMode,
			mode:
				incoming?.mode ??
				(prior?.thread && input.observedAgentNativeSessionId
					? prior.mode
					: input.startInPlanMode
						? "plan"
						: "default"),
			model:
				incoming?.model ??
				(prior?.thread && input.observedAgentNativeSessionId
					? prior.model
					: input.modelId === "default"
						? undefined
						: input.modelId),
			effort: incoming
				? incoming.effort
				: prior?.thread && input.observedAgentNativeSessionId
					? prior.effort
					: (input.reasoningEffort ?? null),
		};
		let writes = Promise.resolve();
		function save() {
			const snapshot = structuredClone(state);
			writes = writes
				.catch(() => undefined)
				.then(() => lockedFileSystem.writeJsonFileAtomic(path, snapshot, { fileMode: 0o600 }));
			return writes;
		}
		await save();
		let invalid = false;
		function assertCurrent() {
			if (invalid || input.isRuntimeSessionIncarnationCurrent?.() === false)
				throw new Error("原生对话归属或登录已变化，请停止并重新核验。");
			input.assertWriteAllowed?.();
		}
		return {
			binary,
			environment: childEnvironment,
			args,
			state,
			save,
			assertCurrent,
			invalidate: () => {
				invalid = true;
			},
			async verify(port: CodexAppServerRequestPort) {
				assertCurrent();
				const identity = await verifyCodexChatSubscription(port, cwd, environment);
				const current = await stat(binary);
				if (
					current.ino !== binaryStat.ino ||
					current.mtimeMs !== binaryStat.mtimeMs ||
					(state.account && state.account !== identity)
				) {
					invalid = true;
					throw new Error("Codex 程序或登录账号已变化，未继续执行。");
				}
				if (!state.account) {
					state.account = identity;
					await save();
				}
				assertCurrent();
			},
			async bind(opened: {
				thread: { id: string; path?: string | null };
				model: string;
				modelProvider?: string;
				approvalPolicy?: unknown;
				sandbox?: { type: string };
				approvalsReviewer?: string;
				reasoningEffort?: string | null;
			}) {
				const bypass = input.permissionMode === "bypass_all_permission_prompts";
				if (
					opened.modelProvider !== "openai" ||
					(state.model && state.model !== "default" && opened.model !== state.model) ||
					(state.effort && opened.reasoningEffort !== state.effort) ||
					opened.approvalsReviewer !== "user" ||
					opened.approvalPolicy !== (bypass ? "never" : "on-request") ||
					opened.sandbox?.type !== (bypass ? "dangerFullAccess" : "readOnly") ||
					(incoming &&
						(!opened.thread.path ||
							(await realpath(opened.thread.path)) !== (await realpath(incoming.transcriptPath)))) ||
					(state.thread && opened.thread.id !== state.thread)
				)
					throw new Error("原生线程、模型、审批接收方或沙箱未按请求生效。");
				if (
					opened.thread.path &&
					!(await realpath(opened.thread.path).catch(() => resolve(opened.thread.path ?? ""))).startsWith(
						(await realpath(home)) + sep,
					)
				)
					throw new Error("原生历史不属于看板专用目录。");
				state.thread = opened.thread.id;
				state.model = opened.model;
				state.effort ??= opened.reasoningEffort ?? null;
				await save();
			},
			async close() {
				state.childPid = null;
				state.ownerPid = null;
				try {
					await save();
				} finally {
					await unlock();
				}
			},
		};
	} catch (error) {
		await unlock();
		throw error;
	}
}
export type CodexChatOwner = Awaited<ReturnType<typeof acquireCodexChatOwner>>;
