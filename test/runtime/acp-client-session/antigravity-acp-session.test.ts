import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireAcpAgentLaunchDefinition } from "../../../src/acp-client-session/acp-agent-launch-catalog";
import type {
	AcpConnectionRuntimeHandlers,
	AcpTaskConnectionStartInput,
} from "../../../src/acp-client-session/acp-client-connection-runtime";
import type { NativeDecision } from "../../../src/acp-client-session/acp-pending-user-decision-broker";
import type { AcpClientConnection, AcpNewSessionResponse } from "../../../src/acp-client-session/acp-protocol-boundary";
import * as identity from "../../../src/acp-client-session/antigravity-acp-identity";
import {
	configureAntigravitySession,
	prepareAntigravitySession,
	readBoundAntigravityThreadForRecovery,
} from "../../../src/acp-client-session/antigravity-acp-session";

const sessionId = "aa1020ef-afff-45a3-a506-55ef73a242e4";
const mockCredential = `invalid-${sessionId}`;
const tier = { id: "g1-pro-tier", name: "Google AI Pro" };
const baseModel = "gemini-4-neon";
const select = (id: string, value: string, values: string[]) => ({
	type: "select" as const,
	id,
	name: id,
	currentValue: value,
	options: values.map((value) => ({ name: value, value })),
});
function config(mode = "default", effort = "high") {
	return [
		select("model", baseModel, [baseModel]),
		select("thought_level", effort, ["high", "xhigh"]),
		select("mode", mode, ["default", "plan"]),
	];
}
const response = (): AcpNewSessionResponse => ({
	sessionId,
	_meta: { antigravity: { tier } },
	configOptions: config(),
});
let home: string;
let storage: string;
beforeEach(async () => {
	home = await mkdtemp("/tmp/kanban-agy-chat-");
	storage = join(home, ".gemini", "antigravity-cli");
	await mkdir(storage, { recursive: true });
	vi.stubEnv("HOME", home);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "ledger"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});
const start = (): AcpTaskConnectionStartInput => ({
	taskId: "card",
	agentId: "antigravity",
	taskCreatedAt: 12,
	runtimeSessionIncarnationId: "start",
	cwd: home,
	permissionMode: "ask_for_every_tool_use",
	startInPlanMode: true,
	modelId: "gemini-4-neon-xhigh",
});
function fixture() {
	const checkLogin = vi.fn(async () => "account-fingerprint");
	vi.spyOn(identity, "verifyAntigravityCli").mockResolvedValue({ binary: "agy", version: "1.6.7", checkLogin });
	const decisions: NativeDecision[] = [];
	const handlers: AcpConnectionRuntimeHandlers = {
		onNativeDecision: async (_task, request) => {
			decisions.push(request);
			return { outcome: "selected", optionId: request.options[0]?.optionId ?? null };
		},
		onSessionUpdate: vi.fn(),
		onConnectionClosed: vi.fn(),
		onPermissionRequest: vi.fn(),
		onElicitationRequest: vi.fn(),
		onNativeReceiptAbandoned: vi.fn(),
		onNativeRequestExpired: vi.fn(),
		onNativeMode: vi.fn(),
	};
	let options = config();
	const submit = vi.fn(async () => ({ stopReason: "end_turn" }));
	const request = vi.fn(async (method: string, args: { configId?: string; value?: string }) => {
		if (method === "session/set_config_option") {
			options = options.map((item) =>
				item.id === args.configId ? { ...item, currentValue: args.value ?? "" } : item,
			);
			return { configOptions: options };
		}
		if (method === "session/prompt") return submit();
		throw new Error("unexpected ACP call");
	});
	const notify = vi.fn();
	const connection = { agent: { request, notify } } as unknown as AcpClientConnection;
	const open = async (input = start()) => {
		const agy = await prepareAntigravitySession(input, "workspace", {}, handlers);
		await agy.prepareSpawn();
		const terminate = vi.fn();
		await agy.acquire(2147483646, terminate);
		options = config();
		const session = await agy.bind(connection, response());
		return { agy, session, terminate };
	};
	return { open, checkLogin, handlers, decisions, submit, request, notify };
}
const evidence = () => ({ eventId: "receipt-1", accepted: vi.fn(), assertCurrent: vi.fn() });

function deferred<T>() {
	let resolve!: (result: T) => void;
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

describe("Antigravity 个人订阅与隔离目录", () => {
	it("只接受官方 Google OAuth 文本和已确认的个人订阅，不向外暴露原始账户", () => {
		const status = identity.parseAntigravityOAuthStatus("Signed in as person@example.invalid (Google OAuth).");
		expect(status).toHaveLength(64);
		expect(status).not.toContain("person");
		expect(() => identity.parseAntigravityOAuthStatus("Signed in as person@example.invalid (API key).")).toThrow(
			"个人订阅",
		);
		expect(() => identity.verifyAntigravityTier(response())).not.toThrow();
		for (const sample of [undefined, { antigravity: { tier: { id: "enterprise", name: "Google AI Pro" } } }])
			expect(() => identity.verifyAntigravityTier({ sessionId, _meta: sample })).toThrow("个人订阅");
	});
	it("拒绝工作区路由覆盖和外部传入的代理、密钥、服务账号", async () => {
		for (const key of [
			"AGY_ADC_AUTH",
			"GEMINI_API_KEY",
			"GOOGLE_APPLICATION_CREDENTIALS",
			"HTTP_PROXY",
			"AGY_LLM_GATEWAY_URL",
		])
			await expect(identity.verifyAntigravityCli(home, { [key]: "configured" })).rejects.toThrow("自定义路由");
		await writeFile(join(storage, "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
		await expect(identity.verifyAntigravityCli(home, {})).rejects.toThrow("自定义路由");
	});
	it("工具权限和 MCP 服务器不作为模型路由，仍拒绝嵌套模型网关及密钥", async () => {
		const permissions = { deny: ["Bash(rm *)"], ask: ["Write(文档)"], allow: ["Read(*)"] };
		const settings = {
			permissions,
			mcpServers: {
				custom: {
					baseUrl: "https://example.invalid",
					endpoint: "mcp",
					autoApprove: ["test"],
					apiKey: mockCredential,
				},
			},
		};
		expect(() => identity.checkAntigravitySettings(settings)).not.toThrow();
		expect(() => identity.checkAntigravitySettings({ model: { baseUrl: "https://example.invalid" } })).toThrow(
			"自定义路由",
		);
		expect(() => identity.checkAntigravitySettings({ env: { GEMINI_API_KEY: "configured" } })).toThrow("自定义路由");
		await writeFile(join(storage, "settings.json"), JSON.stringify(settings));
		const dir = await identity.createAntigravityCliDirectory();
		await dir.check();
		const isolated = JSON.parse(await readFile(join(storage, dir.name, "settings.json"), "utf8"));
		expect(isolated).toEqual({ useG1Credits: false, permissions: { ask: permissions.ask, deny: permissions.deny } });
		await writeFile(join(storage, "settings.json"), "{}");
		await expect(dir.check()).rejects.toThrow("权限规则");
		await dir.dispose();
	});
	it("每个进程明确禁用额外用量且不改全局配置，配置改变后暂停", async () => {
		const userFile = join(storage, "settings.json");
		await writeFile(userFile, "{}");
		const dir = await identity.createAntigravityCliDirectory();
		const file = join(storage, dir.name, "settings.json");
		expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ useG1Credits: false });
		await dir.check();
		await writeFile(file, "{}");
		await expect(dir.check()).rejects.toThrow("额外用量");
		await dir.dispose();
		await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(userFile, "utf8")).toBe("{}");
	});
	it.each([
		{ tools: { autoApprove: true } },
		{ general: { http: { proxy: "configured" } } },
		{ api: { account: { apiKey: mockCredential } } },
		{ cli: { antigravity: { authMethod: "other" } } },
		{ permissions: { dangerouslySkipPermissions: true } },
		{ profiles: [{ routing: { baseUrl: "custom" } }] },
	])("拒绝嵌套自定义路由和自动放权 %j", (settings) => {
		expect(() => identity.checkAntigravitySettings(settings)).toThrow("自定义路由");
	});
	it("隔离设置拒绝未经识别的权限字段，保留可验证的工具策略", async () => {
		const path = join(storage, "settings.json");
		await writeFile(path, JSON.stringify({ permissions: { deny: ["Write(*)"], restrictedPaths: ["test"] } }));
		await expect(identity.createAntigravityCliDirectory()).rejects.toThrow("权限配置");
		await writeFile(path, JSON.stringify({ toolPermission: "custom-policy" }));
		await expect(identity.createAntigravityCliDirectory()).rejects.toThrow("权限配置");
		await writeFile(path, JSON.stringify({ toolPermission: "strict" }));
		const dir = await identity.createAntigravityCliDirectory();
		expect(JSON.parse(await readFile(join(storage, dir.name, "settings.json"), "utf8"))).toEqual({
			toolPermission: "strict",
			useG1Credits: false,
		});
		await dir.dispose();
	});
	it("隔离目录无法确保执行管理策略时，启动及运行时检测都拒绝", async () => {
		const dir = await identity.createAntigravityCliDirectory();
		await writeFile(join(storage, "admin_settings.json"), JSON.stringify({ permissions: { deny: ["Bash(*)"] } }));
		await expect(dir.check()).rejects.toThrow("权限配置");
		await dir.dispose();
		await expect(identity.createAntigravityCliDirectory()).rejects.toThrow("权限配置");
		await expect(identity.verifyAntigravityCli(home, {})).rejects.toThrow("权限配置");
	});
	it("仅明确完全放权传跳过权限旗标，OMP 沿用原参数", () => {
		const build = requireAcpAgentLaunchDefinition("antigravity").buildSpawnCommand;
		expect(build({ permissionMode: "ask_for_every_tool_use" }).args).toContain("--stdio");
		expect(build({ permissionMode: "auto_approve_file_edits_only" }).args).not.toContain(
			"--dangerously-skip-permissions",
		);
		expect(build({ permissionMode: "bypass_all_permission_prompts" }).args).toContain(
			"--dangerously-skip-permissions",
		);
		expect(
			requireAcpAgentLaunchDefinition("omp").buildSpawnCommand({ permissionMode: "ask_for_every_tool_use" }).args,
		).toContain("--approval-mode");
	});
});
describe("Antigravity 续接、投递与模式", () => {
	it("型号名称重叠时优先精确匹配，其次选择最长前缀", async () => {
		const options = config();
		options[0] = select("model", baseModel, ["gemini-4", baseModel]);
		const set = vi.fn(async () => config("default", "xhigh"));
		await configureAntigravitySession(options, { model: `${baseModel}-xhigh`, mode: "default" }, set);
		expect(set).toHaveBeenCalledExactlyOnceWith("thought_level", "xhigh");
		options[0] = select("model", "gemini-4-neon-xhigh", ["gemini-4", baseModel, "gemini-4-neon-xhigh"]);
		await configureAntigravitySession(options, { model: "gemini-4-neon-xhigh", mode: "default" }, set);
		expect(set).toHaveBeenCalledTimes(1);
	});
	it("回读不符或模型不支持强度时拒绝，避免把计划当成执行", async () => {
		await expect(configureAntigravitySession(config(), { mode: "plan" }, async () => config())).rejects.toThrow(
			"未确认",
		);
		await expect(
			configureAntigravitySession(config(), { mode: "plan", effort: "other" }, async () => config()),
		).rejects.toThrow("未确认");
	});
	it("按确切原生 ID 恢复，重设丢失的 Plan 与强度，拒绝接管其他线程或自动重发", async () => {
		const { open, request, submit } = fixture();
		const first = await open();
		const proof = evidence();
		await first.session.prompt([], proof);
		expect(proof.accepted).toHaveBeenCalledOnce();
		expect(await readBoundAntigravityThreadForRecovery("workspace", "card", 12)).toBe(sessionId);
		expect(await readBoundAntigravityThreadForRecovery("workspace", "card", 13)).toBeNull();
		await expect(open()).rejects.toThrow("归属");
		const resume = {
			...start(),
			runtimeSessionIncarnationId: "resume",
			startInPlanMode: false,
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		};
		await expect(open(resume)).rejects.toThrow("归属");
		await expect(
			open({ ...resume, observedAgentNativeSessionId: sessionId.replace("aa10", "bb10") }),
		).rejects.toThrow("归属");
		request.mockClear();
		await open({ ...resume, observedAgentNativeSessionId: sessionId });
		expect(request.mock.calls.map(([, params]) => params.value)).toEqual(["xhigh", "plan"]);
		expect(submit).toHaveBeenCalledOnce();
	});
	it("切换到执行前的排队消息写前拒绝，新消息仍可发送", async () => {
		const { open, submit } = fixture();
		const { session } = await open();
		await session.setSessionMode("default");
		await expect(session.assertCanSubmit(undefined, 1)).rejects.toThrow("排队");
		expect(submit).not.toHaveBeenCalled();
		await expect(session.assertCanSubmit(undefined, undefined, true)).rejects.toThrow("程序消息");
		await session.prompt([], evidence());
		await session.prompt([], { ...evidence(), queued: true });
		expect(submit).toHaveBeenCalledTimes(2);
	});
	it("换号后拒绝投递，无新写入意图", async () => {
		const { open, checkLogin, submit } = fixture();
		const { session } = await open();
		checkLogin.mockResolvedValue("other-account");
		await expect(session.prompt([], evidence())).rejects.toThrow("账户");
		expect(submit).not.toHaveBeenCalled();
		expect(await readBoundAntigravityThreadForRecovery("workspace", "card", 12)).toBeNull();
	});
	it.each(["mode", "model", "thought_level"])("空闲 %s 漂移即停止旧进程，迟到通知不重复停止", async (key) => {
		const { open } = fixture();
		const { agy, session, terminate } = await open();
		const options = config("plan", "xhigh");
		agy.acceptUpdate({ sessionId, update: { sessionUpdate: "config_option_update", configOptions: options } });
		expect(terminate).not.toHaveBeenCalled();
		const changed = options.map((o) => (o.id === key ? { ...o, currentValue: "changed" } : o));
		agy.acceptUpdate({ sessionId, update: { sessionUpdate: "config_option_update", configOptions: changed } });
		agy.acceptUpdate({ sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "default" } });
		expect(terminate).toHaveBeenCalledOnce();
		await expect(session.assertCanSubmit()).rejects.toThrow("归属");
	});
	it.each(["stop", "drift", "cancel"])("工具待答遇 %s 即失效，迟到的允许不送达", async (reason) => {
		const { open, submit, handlers } = fixture();
		const { agy, session, terminate } = await open();
		const started = deferred<void>();
		const done = deferred<{ stopReason: string }>();
		submit.mockImplementationOnce(async () => {
			started.resolve();
			return done.promise;
		});
		const pending = deferred<NativeDecision>();
		const answer = deferred<{ outcome: "selected"; optionId: string }>();
		handlers.onNativeDecision = async (_task, decision) => {
			pending.resolve(decision);
			return answer.promise;
		};
		const proof = evidence();
		const running = session.prompt([], proof);
		await started.promise;
		const permission = agy.permission({
			sessionId,
			toolCall: { toolCallId: "tool" },
			options: [{ optionId: "allow", name: "允许一次", kind: "allow_once" }],
		});
		const decision = await pending.promise;
		if (reason === "stop") agy.close();
		else if (reason === "cancel") await session.cancel();
		else agy.acceptUpdate({ sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "default" } });
		expect(terminate).toHaveBeenCalledTimes(reason === "drift" ? 1 : 0);
		expect(handlers.onNativeRequestExpired).toHaveBeenCalledWith("card", decision.requestId);
		const allowed = { outcome: "selected" as const, optionId: "allow" };
		await expect(decision.claim(allowed)).rejects.toThrow("归属");
		answer.resolve(allowed);
		await expect(permission).resolves.toEqual({ outcome: { outcome: "cancelled" } });
		done.resolve({ stopReason: "end_turn" });
		if (reason === "cancel") await running;
		else await expect(running).rejects.toThrow("归属");
		expect(proof.accepted).not.toHaveBeenCalled();
	});
	it("在途禁止并发，取消后的迟到回执不解除等待，须先人工核对", async () => {
		const { open, submit, decisions, notify, handlers } = fixture();
		const { agy, session } = await open();
		const started = deferred<void>();
		const finished = deferred<{ stopReason: string }>();
		submit.mockImplementationOnce(async () => {
			started.resolve();
			return finished.promise;
		});
		const proof = evidence();
		const running = session.prompt([], proof);
		await started.promise;
		await expect(session.prompt([], evidence())).rejects.toThrow("排队");
		await session.cancel();
		expect(notify).toHaveBeenCalledWith("session/cancel", { sessionId });
		finished.resolve({ stopReason: "end_turn" });
		await running;
		expect(proof.accepted).not.toHaveBeenCalled();
		expect(
			agy.acceptUpdate({
				sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } },
			}),
		).toBe(false);
		await expect(session.assertCanSubmit()).rejects.toThrow("未确认");
		expect(decisions.at(-1)?.options[0]?.optionId).toBe("abandon");
		expect(handlers.onNativeReceiptAbandoned).not.toHaveBeenCalled();
	});
});
