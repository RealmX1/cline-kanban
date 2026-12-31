import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
	type AccountInfo,
	getSessionInfo,
	getSessionMessages,
	type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AcpTaskConnectionStartInput } from "../acp-client-session/acp-client-connection-runtime";
import { encodeClaudeProjectDirectoryName } from "../agent-session-history/bounded-agent-transcript-reader";
import { readClaudeCodeTranscriptTailConversationRecordSummary } from "../agent-session-history/claude-code-transcript-continued-in-chain";
import { probeClaudeConversationPlanModeStateBeforeResume } from "../agent-session-history/persisted-agent-transcript-plan-mode-still-open-probe";
import { isPriorAgentConversationResumptionRequested } from "../core/prior-agent-conversation-resumption";
import { scrubQuotaControlPlaneEnvironmentVariables } from "../core/quota-blind-environment-scrubbing";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { createClaudeCodeBackgroundSessionDaemonCliClient } from "../terminal/claude-code-background-session-ownership-preflight-before-resume";
import { resolveClaudeNativeCli } from "./claude-native-chat-cli";

const run = promisify(execFile);
const digest = (...fields: unknown[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const route =
	/^(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS|.*PROXY.*)|CLAUDE_CODE_(?:OAUTH_TOKEN.*|USE_.*|.*PROXY.*|API_KEY_HELPER.*)|(?:ALL|HTTPS?)_PROXY)$/i;
const loginRequired = "请在本机使用 Claude Code 官方登录并确认订阅后再试，或选择终端。";
const blockedRoute = "Claude Code 存在自定义认证、云端路由或代理，已暂停对话。";
const plans = new Set(["pro", "max", "team", "enterprise"]);
// 这里只排除 API Key，正向登录凭据仍须由首方账号、套餐、组织和 SDK 的 OAuth 来源共同确认。
const noApiKey = z.enum(["oauth", "none"]).nullish();
const statusSchema = z.object({
	loggedIn: z.literal(true),
	authMethod: z.literal("claude.ai"),
	apiProvider: z.literal("firstParty"),
	email: z.string().min(1),
	orgId: z.string().min(1),
	subscriptionType: z
		.string()
		.toLowerCase()
		.refine((v) => plans.has(v)),
	apiKeySource: noApiKey,
});

function checkEnvironment(env: Record<string, unknown>) {
	if (Object.entries(env).some(([key, value]) => value && route.test(key))) throw new Error(blockedRoute);
}

// 在启动官方程序前拒绝设置中的凭据代理。项目设置可以来自工作目录的上级。
async function checkSettings(cwd: string, env: NodeJS.ProcessEnv) {
	checkEnvironment(env);
	const files = [
		join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"),
		"/Library/Application Support/ClaudeCode/managed-settings.json",
	];
	for (let dir = cwd; ; dir = dirname(dir)) {
		files.push(join(dir, ".claude", "settings.json"), join(dir, ".claude", "settings.local.json"));
		if (dir === dirname(dir)) break;
	}
	await Promise.all(
		files.map(async (file) => {
			try {
				const settings = z
					.object({ env: z.record(z.string(), z.unknown()).optional(), apiKeyHelper: z.unknown().optional() })
					.parse(JSON.parse(await readFile(file, "utf8")));
				if (settings.apiKeyHelper || settings.env?.CLAUDE_CONFIG_DIR || settings.env?.HOME)
					throw new Error(blockedRoute);
				checkEnvironment(settings.env ?? {});
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(blockedRoute);
			}
		}),
	);
}

// SDK 的 accountInfo() 是启动快照。每次投递和审批前另外查 CLI 当前登录，绝不落盘账号原文或令牌。
async function userIdentity(binary: string, cwd: string, env: NodeJS.ProcessEnv) {
	try {
		const { stdout } = await run(binary, ["auth", "status", "--json"], { cwd, env, timeout: 8000, maxBuffer: 65536 });
		const account = statusSchema.parse(JSON.parse(stdout));
		return {
			key: digest(account.email, account.orgId),
			email: digest(account.email),
			plan: account.subscriptionType,
		};
	} catch {
		throw new Error(loginRequired);
	}
}

export async function getClaudeNativeChatAvailability(cwd: string) {
	try {
		const env = scrubQuotaControlPlaneEnvironmentVariables(process.env);
		await checkSettings(await realpath(cwd), env);
		const { binary } = await resolveClaudeNativeCli(env);
		await userIdentity(binary, cwd, env);
		return null;
	} catch (error) {
		return error instanceof Error && !("code" in error) ? error.message : loginRequired;
	}
}

const bindingSchema = z.object({
	session: z.uuid(),
	cwd: z.string(),
	account: z.string(),
	config: z.string(),
	permission: z.string(),
	ownerPid: z.number().nullable(),
	childPid: z.number().nullable(),
	model: z.string().optional(),
	mode: z.enum(["plan", "default"]),
	input: z
		.object({ event: z.string(), uuid: z.uuid(), confirmed: z.boolean(), abandoned: z.boolean().optional() })
		.optional(),
});

function directory(workspace: string, task: string, createdAt?: number) {
	return join(getRuntimeHomePath(), "claude-native-chat", digest(workspace, task, createdAt));
}

async function readBinding(dir: string) {
	try {
		return bindingSchema.parse(JSON.parse(await readFile(join(dir, "binding.json"), "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new Error("Claude 会话绑定不可读，未重新启动。");
	}
}

export async function readBoundClaudeSessionForRecovery(workspaceId: string, taskId: string, taskCreatedAt: number) {
	const prior = await readBinding(directory(workspaceId, taskId, taskCreatedAt));
	return prior?.input ? prior.session : null;
}

function alive(pid: number | null) {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

async function historyForResume(binary: string, session: string, cwd: string, transcriptPath: string) {
	const listing =
		await createClaudeCodeBackgroundSessionDaemonCliClient().listLiveSessionsStartedUnderWorkingDirectory({
			claudeBinary: binary,
			workingDirectoryPath: cwd,
		});
	if (!listing.ok || listing.liveSessions.some((s) => s.nativeSessionId === session && s.processId))
		throw new Error("无法确认 Claude 原会话已经释放，请先在终端核对。");
	const tail = await readClaudeCodeTranscriptTailConversationRecordSummary(transcriptPath);
	if (!tail || tail.continuedInSessionId || tail.lastConversationRecordType === "continued-in")
		throw new Error("原转录缺失或已迁往 Claude 后台，请先核对原会话。");
	const info = await getSessionInfo(session, { dir: cwd });
	if (!info?.cwd || info.sessionId !== session || (await realpath(info.cwd)) !== cwd)
		throw new Error("Claude 原生会话与当前工作目录不匹配。");
	const history = await getSessionMessages(session, { dir: cwd });
	if (!history.length || history.some((m) => m.session_id !== session)) throw new Error("Claude 历史缺失或归属不明。");
	return history;
}

// 工具返回也是 user 消息。只有同一用户输入 UUID 的唯一记录才能给 Queue 补证。
function findReceipt(history: SessionMessage[], session: string, uuid: string) {
	const matches = history.filter(
		(message) => message.type === "user" && message.session_id === session && message.uuid === uuid,
	);
	if (matches.length > 1) throw new Error("Claude 原生输入回执不唯一，请核对转录。");
	return matches.length === 1;
}

export async function acquireClaudeChatOwner(workspace: string, input: AcpTaskConnectionStartInput) {
	const cwd = await realpath(input.cwd);
	const env = scrubQuotaControlPlaneEnvironmentVariables({
		...process.env,
		...input.env,
		KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID: input.runtimeSessionIncarnationId,
	});
	if (env.CLAUDE_CONFIG_DIR !== process.env.CLAUDE_CONFIG_DIR || env.HOME !== process.env.HOME)
		throw new Error(blockedRoute);
	checkEnvironment(process.env);
	await checkSettings(cwd, env);
	const { binary, version } = await resolveClaudeNativeCli(env);
	const executable = await stat(binary);
	const identity = await userIdentity(binary, cwd, env);
	const resume = isPriorAgentConversationResumptionRequested(input);
	const switching =
		input.priorAgentConversationResumption?.resumptionCause === "agent_session_transport_channel_switch";
	if (resume !== !!input.observedAgentNativeSessionId || input.taskConversationSessionContextForkSourceNativeSessionId)
		throw new Error("Claude 对话仅支持按原生 ID 续接。");
	const session = resume ? z.uuid().parse(input.observedAgentNativeSessionId) : randomUUID();
	const config = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
	const transcriptPath = join(config, "projects", encodeClaudeProjectDirectoryName(cwd), `${session}.jsonl`);
	const dir = directory(workspace, input.taskId, input.taskCreatedAt);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const unlock = await lockedFileSystem.acquireLock({
		type: "directory",
		path: dir,
		lockfilePath: `${dir}.lock`,
		retries: 0,
	});
	try {
		const prior = await readBinding(dir);
		if (prior && (alive(prior.ownerPid) || alive(prior.childPid)))
			throw new Error("上一个 Claude 会话进程尚未释放。");
		if (
			(!resume && prior?.input) ||
			(resume && !prior && !switching) ||
			(resume &&
				prior &&
				(prior.session !== session ||
					prior.cwd !== cwd ||
					prior.account !== identity.key ||
					prior.config !== config ||
					(prior.permission !== input.permissionMode && input.permissionMode !== "ask_for_every_tool_use")))
		)
			throw new Error("Claude 会话、目录、账号或权限不匹配，未重新投递。");
		const history: SessionMessage[] = resume ? await historyForResume(binary, session, cwd, transcriptPath) : [];
		const state: z.infer<typeof bindingSchema> = {
			session,
			cwd,
			account: identity.key,
			config,
			permission: input.permissionMode,
			ownerPid: process.pid,
			childPid: null,
			mode: resume && prior ? prior.mode : input.startInPlanMode ? "plan" : "default",
			model: resume && prior ? prior.model : input.modelId === "default" ? undefined : input.modelId,
			input: resume ? prior?.input : undefined,
		};
		if (switching) {
			const plan = await probeClaudeConversationPlanModeStateBeforeResume({
				agentId: "claude",
				workspacePath: cwd,
				agentNativeConversationSessionId: session,
			});
			if (plan) state.mode = plan === "plan_mode_still_open" ? "plan" : "default";
		}
		const receipt = state.input;
		if (receipt && !receipt.abandoned) {
			const found = findReceipt(history, session, receipt.uuid);
			if (receipt.confirmed && !found) throw new Error("Claude 已确认回合在原生历史中缺失，未继续执行。");
			receipt.confirmed = found;
		}
		let writes = Promise.resolve();
		let closed = false;
		function save() {
			if (closed) throw new Error("Claude 会话已停止，不能再更新绑定。");
			const snapshot = structuredClone(state);
			// 每个调用方仍收到自己的写入错误。后续恢复及释放 PID 不能被上一次拒绝的 Promise 阻塞。
			writes = writes
				.catch(() => undefined)
				.then(() => lockedFileSystem.writeJsonFileAtomic(join(dir, "binding.json"), snapshot, { fileMode: 0o600 }));
			return writes;
		}
		let invalid = false;
		function assertCurrent() {
			if (invalid || input.isRuntimeSessionIncarnationCurrent?.() === false)
				throw new Error("Claude 会话已失效，请重新核验。");
			input.assertWriteAllowed?.();
		}
		assertCurrent();
		await save();
		return {
			env,
			binary,
			version,
			state,
			transcriptPath,
			history,
			save,
			assertCurrent,
			async resolveReceipt(uuid: string, abandon: boolean) {
				const previous = state.input;
				if (!previous || previous.uuid !== uuid || previous.confirmed || previous.abandoned)
					throw new Error("该 Claude 回执已失效。");
				if (!abandon && !findReceipt(await getSessionMessages(session, { dir: cwd }), session, uuid))
					throw new Error("尚未查到原生输入回执，请稍后再查或放弃等待。");
				assertCurrent();
				if (state.input !== previous) throw new Error("Claude 输入已变化。");
				state.input = { ...previous, confirmed: !abandon, abandoned: abandon };
				try {
					await save();
				} catch (error) {
					state.input = previous;
					throw error;
				}
				assertCurrent();
			},
			assertSdkAccount(account: AccountInfo) {
				if (
					account.apiProvider !== "firstParty" ||
					!account.email ||
					digest(account.email) !== identity.email ||
					account.subscriptionType?.toLowerCase() !== identity.plan ||
					!account.tokenSource ||
					!["claude.ai", "oauth", "claudeAiOauth"].includes(account.tokenSource) ||
					!noApiKey.safeParse(account.apiKeySource).success
				)
					throw new Error(loginRequired);
			},
			assertNoApiKey(source: unknown) {
				if (!noApiKey.safeParse(source).success) throw new Error(blockedRoute);
			},
			async verify() {
				assertCurrent();
				checkEnvironment(process.env);
				await checkSettings(cwd, env);
				const current = await stat(binary);
				if (
					current.ino !== executable.ino ||
					current.mtimeMs !== executable.mtimeMs ||
					(await userIdentity(binary, cwd, env)).key !== identity.key
				) {
					invalid = true;
					throw new Error("Claude 程序或登录账号已变更，请停下会话后重新核验。");
				}
				assertCurrent();
			},
			async close() {
				invalid = true;
				state.ownerPid = null;
				state.childPid = null;
				try {
					const finalWrite = save();
					closed = true;
					await finalWrite;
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
export type ClaudeChatOwner = Awaited<ReturnType<typeof acquireClaudeChatOwner>>;
