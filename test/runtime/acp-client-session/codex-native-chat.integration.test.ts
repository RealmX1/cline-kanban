import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpPendingUserDecisionBroker } from "../../../src/acp-client-session/acp-pending-user-decision-broker";
import { createAcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";
import { CodexNativeConversationConnectionRuntime } from "../../../src/agent-conversation/codex-native-conversation-connection-runtime";
import type { RuntimeTaskAgentUserDecision } from "../../../src/core/api-contract";
import { createPriorAgentConversationResumption } from "../../../src/core/prior-agent-conversation-resumption";

vi.mock("../../../src/codex-conversation-storage/resolve-preferred-codex-binary", () => ({
	resolveNativeChatBinary: async () =>
		resolve("test/integration/fixtures/codex-protocol-comparison-fake-app-server.cjs"),
}));

const require = createRequire(import.meta.url);
let cwd: string;
let environment: NodeJS.ProcessEnv;
const sessions: CodexNativeConversationConnectionRuntime[] = [];
beforeEach(async () => {
	cwd = await mkdtemp("/tmp/kanban-native-local-");
	vi.stubEnv("HOME", cwd);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(cwd, "ledger"));
	environment = {
		HOME: cwd,
		CODEX_HOME: join(cwd, ".codex"),
		PATH: process.env.PATH,
		KANBAN_COMPARISON_TEST_WS_MODULE_PATH: require.resolve("ws"),
	};
});
afterEach(async () => {
	try {
		await Promise.all(sessions.splice(0).map((runtime) => runtime.stopTaskConnectionAndConfirmExit("task1")));
	} finally {
		vi.unstubAllEnvs();
		await rm(cwd, { recursive: true, force: true });
	}
});
const launch = () => ({
	taskId: "task1",
	agentId: "codex" as const,
	cwd,
	permissionMode: "ask_for_every_tool_use" as const,
	startInPlanMode: true,
});
function fixture() {
	const updates: string[] = [];
	const decisions: RuntimeTaskAgentUserDecision[] = [];
	const broker = new AcpPendingUserDecisionBroker({
		presentDecision: ({ decision }) => decisions.push(decision),
		settleDecision: vi.fn(),
	});
	const requests: string[] = [];
	const modes: unknown[] = [];
	const runtime = new CodexNativeConversationConnectionRuntime(
		{
			onSessionUpdate(_id, notification) {
				const u = notification.update;
				if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") updates.push(u.content.text);
			},
			onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }),
			onElicitationRequest: async () => ({ action: "cancel" }),
			onNativeDecision: (taskId, request) => broker.requestNative(taskId, request),
			onNativeRequestExpired: (taskId, id) => broker.expireNative(taskId, id),
			onConnectionClosed: () => broker.cancelPendingDecisions("task1"),
		},
		{
			workspaceId: "local",
			environment,
			binary: "codex",
			onProtocolEvent: (event) => {
				if (event.direction === "request") requests.push(event.method);
				if (event.method === "turn/start")
					modes.push((event.parameters.collaborationMode as { mode?: string })?.mode);
			},
		},
	);
	sessions.push(runtime);
	return { runtime, updates, requests, broker, decisions, modes };
}

describe("本机 Codex 对话", () => {
	it("校验本人订阅和权限，互斥启动，执行后切换认证来源时拒绝后续写入", async () => {
		const { runtime, updates, requests } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		expect(requests.slice(0, 3)).toEqual(["config/read", "account/read", "thread/start"]);
		await expect(fixture().runtime.startTaskConnection(launch())).rejects.toThrow();
		await expect(connection.prompt([{ type: "text", text: "测试" }])).resolves.toEqual({ stopReason: "end_turn" });
		expect(updates).toContain("中文完整输出");
		environment.OPENAI_API_KEY = "injected-test-value";
		await expect(connection.prompt([{ type: "text", text: "不可发送" }])).rejects.toThrow(/API Key/);
		expect(requests.filter((x) => x === "turn/start")).toHaveLength(1);
		expect((await runtime.stopTaskConnectionAndConfirmExit("task1")).rootProcessExitConfirmed).toBe(true);
		delete environment.OPENAI_API_KEY;
		await expect(
			runtime.startTaskConnection({
				...launch(),
				observedAgentNativeSessionId: "other-thread",
				priorAgentConversationResumption: createPriorAgentConversationResumption(
					"durable_task_conversation_session_resume",
				),
			}),
		).rejects.toThrow(/绑定/);
	});
	it("自由文本与选项按题目 ID 校验，两个浏览器只认领一次", async () => {
		const { runtime, broker, decisions, updates } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		const done = connection.prompt([{ type: "text", text: "native_questions" }]);
		await vi.waitFor(() => expect(decisions).toHaveLength(1), { timeout: 5000 });
		const id = decisions[0].decisionId;
		const response = {
			outcome: "selected" as const,
			optionId: null,
			answers: { target: ["测试项目"], actions: ["编译", "测试"] },
		};
		expect(await broker.claimNative("task1", id, { ...response, answers: { target: ["x"] } })).toBe(false);
		expect(
			await broker.claimNative("task1", id, { ...response, answers: { target: ["x"], actions: ["越界"] } }),
		).toBe(false);
		const results = await Promise.all([
			broker.claimNative("task1", id, response),
			broker.claimNative("task1", id, response),
		]);
		expect(results).toEqual([true, false]);
		expect(broker.resolvePendingDecision("task1", id, response)).toBe(true);
		expect(broker.resolvePendingDecision("task1", id, response)).toBe(false);
		await expect(done).resolves.toMatchObject({ stopReason: "end_turn" });
		expect(updates).toEqual(["答案匹配"]);
	});
	it("认证失效时不向原生宿主回写拒绝，恢复后仅允许一次明确答复", async () => {
		const { runtime, broker, decisions, updates } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		const done = connection.prompt([{ type: "text", text: "permission" }]);
		await vi.waitFor(() => expect(decisions).toHaveLength(1), { timeout: 5000 });
		const id = decisions[0].decisionId;
		environment.OPENAI_API_KEY = "injected";
		const answer = { outcome: "selected" as const, optionId: "decline" };
		await expect(broker.claimNative("task1", id, answer)).rejects.toThrow(/API Key/);
		expect(broker.hasPending("task1")).toBe(true);
		expect(updates).toEqual([]);
		delete environment.OPENAI_API_KEY;
		expect(await broker.claimNative("task1", id, answer)).toBe(true);
		broker.resolvePendingDecision("task1", id, answer);
		await done;
		expect(updates).toEqual(["decline"]);
	});
	it("明确拒收可继续，回执未明需人工放弃，旧回合迟到不结束当前回合", async () => {
		const { runtime, broker, decisions } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		const send = (text: string) => connection.prompt([{ type: "text", text }]);
		await expect(send("refuse")).rejects.toThrow();
		await expect(send("early")).resolves.toMatchObject({ stopReason: "end_turn" });
		await expect(send("invalid_turn_start_response")).rejects.toThrow();
		await expect(connection.assertCanSubmit?.()).rejects.toThrow(/未确认/);
		const id = decisions[0].decisionId;
		await expect(broker.claimNative("task1", id, { outcome: "selected", optionId: "check" })).rejects.toThrow(/证据/);
		const choice = { outcome: "selected" as const, optionId: "abandon" };
		expect(await broker.claimNative("task1", id, choice)).toBe(true);
		broker.resolvePendingDecision("task1", id, choice);
		await expect(send("explicit-resend")).resolves.toMatchObject({ stopReason: "end_turn" });
	});
	it("在原生回合之外确认计划，先前排队的输入仍按 Plan 执行", async () => {
		const { runtime, broker, decisions, modes } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		await connection.prompt([{ type: "text", text: "plan" }]);
		connection.notifyReadyForInput?.();
		const id = decisions[0].decisionId;
		const choice = { outcome: "selected" as const, optionId: "act" };
		expect(await broker.claimNative("task1", id, choice)).toBe(true);
		broker.resolvePendingDecision("task1", id, choice);
		await connection.prompt([{ type: "text", text: "queued" }], {
			queued: true,
			eventId: "queued",
			assertCurrent: vi.fn(),
			accepted: vi.fn(),
		});
		await connection.prompt([{ type: "text", text: "start work" }]);
		expect(modes).toEqual(["plan", "plan", "default"]);
	});
	it("写前取消不留下无法解除的 receipt", async () => {
		const { runtime, requests } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		let checks = 0;
		await expect(
			connection.prompt([{ type: "text", text: "cancel-before-request" }], {
				eventId: "cancelled",
				accepted: vi.fn(),
				assertCurrent() {
					if (++checks > 1) throw new Error("cancelled");
				},
			}),
		).rejects.toThrow("cancelled");
		expect(requests).not.toContain("turn/start");
		await expect(connection.prompt([{ type: "text", text: "again" }])).resolves.toEqual({ stopReason: "end_turn" });
	});
	it("生产服务中断、原生回合失败后仍保留 PID 和输入权，冷恢复按同一 clientId 补证", async () => {
		vi.stubEnv("CODEX_HOME", join(cwd, ".codex"));
		vi.stubEnv("KANBAN_COMPARISON_TEST_WS_MODULE_PATH", require.resolve("ws"));
		for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"])
			vi.stubEnv(k, undefined);
		const create = () => createAcpTaskSessionService({ workspaceId: "native-test", workspaceRepositoryPath: cwd });
		const start = { ...launch(), prompt: "", workspaceTaskId: "task1", beforeAgentProcessLaunch: async () => {} };
		let service = create();
		try {
			const ready = await service.startTaskSession(start);
			expect(ready).toMatchObject({
				liveness: "live",
				mode: "plan",
				sessionTransport: "codex_app_server_subprocess",
			});
			const submit = async (text: string) => service.sendTaskSessionInput("task1", text, undefined, vi.fn(), text);
			const waitIdle = async () =>
				vi.waitFor(() => expect(service.getTaskSessionInputSubmissionReadiness("task1").isBusy).toBe(false), {
					timeout: 5000,
				});
			await submit("native_interrupt_test");
			await vi.waitFor(() => expect(service.getSummary("task1")?.turnOwner).toBe("agent"), { timeout: 5000 });
			await service.cancelTaskTurn("task1");
			await waitIdle();
			expect(service.getSummary("task1")).toMatchObject({ turnOwner: "user", liveness: "live", pid: ready.pid });
			await submit("native_failed_test");
			await waitIdle();
			expect(service.getSummary("task1")).toMatchObject({
				turnOwner: "user",
				liveness: "live",
				pid: ready.pid,
				userTurnKind: "error",
			});
			await submit("same-message");
			await waitIdle();
			const stopped = await service.stopTaskSession("task1");
			if (!stopped?.agentConversationPromptSubmissionAcceptance) throw new Error("缺少接受证据");
			stopped.agentConversationPromptSubmissionAcceptance.status = "unconfirmed";
			const base = join(cwd, ".cline", "kanban", "codex-native-chat");
			const [folder] = await readdir(base);
			const ledger = JSON.parse(await readFile(join(base, folder, "binding.json"), "utf8"));
			vi.stubEnv("KANBAN_COMPARISON_TEST_RECEIPT", ledger.input.clientId);
			service = create();
			const resumed = await service.startTaskSession({
				...start,
				observedAgentNativeConversationSessionIdentity: stopped.agentNativeConversationSessionIdentity,
				persistedTaskSessionSummaryForProgressRestoration: stopped,
				priorAgentConversationResumption: createPriorAgentConversationResumption(
					"durable_task_conversation_session_resume",
				),
			});
			expect(resumed).toMatchObject({
				mode: "plan",
				liveness: "live",
				agentConversationPromptSubmissionAcceptance: {
					eventId: "same-message",
					status: "accepted",
					acceptedByHistoricalReconciliation: true,
				},
			});
			expect(service.listMessages("task1").filter((m) => m.role === "user")).toHaveLength(1);
		} finally {
			await service.stopTaskSession("task1");
		}
	}, 30000);
	it("权限回读失败不得启动回合", async () => {
		environment.KANBAN_COMPARISON_TEST_BAD_SANDBOX = "1";
		const { runtime, requests } = fixture();
		await expect(runtime.startTaskConnection(launch())).rejects.toThrow(/沙箱/);
		expect(requests).not.toContain("turn/start");
	});
});
