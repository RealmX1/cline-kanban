import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpPendingUserDecisionBroker } from "../../../src/acp-client-session/acp-pending-user-decision-broker";
import { createAcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";
import { bindingDirectory } from "../../../src/agent-conversation/codex-native-chat-owner";
import { CodexNativeConversationConnectionRuntime } from "../../../src/agent-conversation/codex-native-conversation-connection-runtime";
import {
	buildCodexQuestionHistoryEntries,
	readCodexQuestionHistory,
	saveCodexQuestionHistory,
} from "../../../src/agent-conversation/codex-native-question-history";
import type { RuntimeTaskAgentUserDecision } from "../../../src/core/api-contract";
import { createPriorAgentConversationResumption } from "../../../src/core/prior-agent-conversation-resumption";
import { createRuntimeApi } from "../../../src/trpc/runtime-api";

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
	const onNativeReceipt = vi.fn();
	const updates: string[] = [];
	const prompts: string[] = [];
	const thoughts: string[] = [];
	const tools: string[] = [];
	const decisions: RuntimeTaskAgentUserDecision[] = [];
	const broker = new AcpPendingUserDecisionBroker({
		presentDecision: ({ decision, promptMarkdown }) => {
			decisions.push(decision);
			prompts.push(promptMarkdown);
		},
		settleDecision: vi.fn(),
	});
	const requests: string[] = [];
	const modes: unknown[] = [];
	const runtime = new CodexNativeConversationConnectionRuntime(
		{
			onSessionUpdate(_id, notification) {
				const u = notification.update;
				if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") updates.push(u.content.text);
				if (u.sessionUpdate === "agent_thought_chunk" && u.content.type === "text") thoughts.push(u.content.text);
				if (u.sessionUpdate === "tool_call") tools.push(u.title);
			},
			onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }),
			onElicitationRequest: async () => ({ action: "cancel" }),
			onNativeDecision: (taskId, request) => broker.requestNative(taskId, request),
			onNativeReceipt,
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
	return { runtime, updates, requests, broker, decisions, modes, prompts, thoughts, tools, onNativeReceipt };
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
	it("GUI 问卷经运行时送到 Codex，只有完整提交才结算并回显答案", async () => {
		vi.stubEnv("CODEX_HOME", join(cwd, ".codex"));
		vi.stubEnv("KANBAN_COMPARISON_TEST_WS_MODULE_PATH", require.resolve("ws"));
		for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"])
			vi.stubEnv(k, undefined);
		const scope = { workspaceId: "native-test", workspacePath: cwd };
		const service = createAcpTaskSessionService({ workspaceId: scope.workspaceId, workspaceRepositoryPath: cwd });
		const api = createRuntimeApi({
			getActiveWorkspaceId: () => scope.workspaceId,
			getScopedAcpTaskSessionService: async () => service,
			getScopedTerminalManager: vi.fn(),
			loadScopedRuntimeConfig: vi.fn(),
			setActiveRuntimeConfig: vi.fn(),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			getUpdateStatus: vi.fn(),
			runUpdateNow: vi.fn(),
		});
		const taskId = "task1";
		const decision = () => service.listMessages(taskId).find((m) => m.meta?.userDecision)?.meta?.userDecision;
		try {
			await service.startTaskSession({
				...launch(),
				taskCreatedAt: 42,
				prompt: "",
				workspaceTaskId: taskId,
				beforeAgentProcessLaunch: async () => {},
			});
			await service.sendTaskSessionInput(taskId, "native_questions", undefined, vi.fn(), "native_questions");
			await vi.waitFor(() => expect(decision()?.questions).toHaveLength(2), { timeout: 5000 });
			const decisionId = decision()?.decisionId;
			if (!decisionId) throw new Error("缺少问卷");
			const request = { taskId, decisionId, outcome: "selected" } as const;
			const answers = { target: ["测试项目"], actions: ["编译", "测试"] };
			const submit = api.resolveTaskAgentUserDecision;
			expect((await submit(scope, { ...request, outcome: "cancelled" })).ok).toBe(false);
			expect((await submit(scope, { ...request, answers: { target: ["测试项目"] } })).ok).toBe(false);
			expect(decision()?.resolvedOutcome).toBeNull();
			expect(buildCodexQuestionHistoryEntries(taskId, service.listMessages(taskId))).toEqual([]);
			await expect(submit(scope, { ...request, answers })).resolves.toEqual({ ok: true });
			expect(decision()).toMatchObject({
				resolvedOutcome: "selected",
				resolvedOptionId: null,
				resolvedAnswers: answers,
			});
			await vi.waitFor(
				() => expect(service.listMessages(taskId).some((m) => m.content.includes("答案匹配"))).toBe(true),
				{
					timeout: 5000,
				},
			);
			expect((await submit(scope, { ...request, answers })).ok).toBe(false);
			const stopped = await service.stopTaskSession(taskId);
			if (!stopped) throw new Error("未保留原生会话");
			const restored = await readCodexQuestionHistory(scope.workspaceId, 42, stopped);
			expect(restored).toHaveLength(1);
			expect(buildCodexQuestionHistoryEntries(taskId, restored)).toMatchObject([
				{
					resolution: "answered_in_native_session",
					answerDeliveryState: null,
					questionAnswers: [
						{ decisionQuestionId: "target", freeformAnswerText: "测试项目" },
						{ decisionQuestionId: "actions", selectedOptionLabels: ["编译", "测试"] },
					],
				},
			]);
			expect(await readCodexQuestionHistory("other", 42, stopped)).toEqual([]);
			expect(await readCodexQuestionHistory(scope.workspaceId, 43, stopped)).toEqual([]);
			expect(await readCodexQuestionHistory(scope.workspaceId, 42, { ...stopped, taskId: "other" })).toEqual([]);
		} finally {
			await service.stopTaskSession(taskId);
		}
	});
	it("原生问卷回收后保留只读题面，连续重启不重问、不重复记录、不接受旧答复", async () => {
		vi.stubEnv("CODEX_HOME", join(cwd, ".codex"));
		vi.stubEnv("KANBAN_COMPARISON_TEST_WS_MODULE_PATH", require.resolve("ws"));
		for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"])
			vi.stubEnv(k, undefined);
		const workspaceId = "native-test";
		const taskId = "task1";
		const create = () => createAcpTaskSessionService({ workspaceId, workspaceRepositoryPath: cwd });
		const start = {
			...launch(),
			taskCreatedAt: 42,
			prompt: "",
			workspaceTaskId: taskId,
			beforeAgentProcessLaunch: async () => {},
		};
		let service = create();
		const questions = () =>
			service.listMessages(taskId).flatMap((m) => (m.meta?.userDecision?.questions ? [m.meta.userDecision] : []));
		try {
			await service.startTaskSession(start);
			await service.sendTaskSessionInput(taskId, "native_questions", undefined, vi.fn(), "native_questions");
			await vi.waitFor(() => expect(questions()).toHaveLength(1), { timeout: 5000 });
			const original = questions()[0];
			if (!original) throw new Error("缺少问卷");
			expect(original.resolvedOutcome).toBeNull();
			expect(service.getSummary(taskId)?.userTurnKind).toBe("question");
			expect(service.listPendingCodexQuestions(taskId)).toHaveLength(1);
			await service.stopTaskSessionForReclamation(taskId);
			expect(service.listPendingCodexQuestions(taskId)).toEqual([]);
			expect(service.getSummary(taskId)?.userTurnKind).not.toBe("question");
			expect(questions()[0]?.resolvedOutcome).toBe("cancelled");
			const ledger = JSON.parse(
				await readFile(join(bindingDirectory(workspaceId, taskId, 42), "binding.json"), "utf8"),
			);
			vi.stubEnv("KANBAN_COMPARISON_TEST_RECEIPT", ledger.input.clientId);
			vi.stubEnv("KANBAN_COMPARISON_TEST_QUESTION_PREFIX", "1");
			// 模拟仅拿到部分记录的宿主保存另一题。两个回合同文，必须按真实请求分别保留。
			await saveCodexQuestionHistory(workspaceId, taskId, 42, ledger.thread, [
				{
					id: "first",
					role: "status",
					createdAt: 100,
					content: "Codex",
					meta: {
						source: "codex_app_server",
						userDecision: {
							...original,
							decisionId: "first",
							nativeTurnId: "first-turn",
							resolvedOutcome: "selected",
							resolvedAnswers: { target: ["旧项目"], actions: ["编译"] },
						},
					},
				},
			]);
			for (let i = 0; i < 2; i++) {
				service = create();
				await service.startTaskSession(start);
				const replay = service.listMessages(taskId);
				expect(replay.findIndex((m) => m.meta?.userDecision?.decisionId === "first")).toBeLessThan(
					replay.findIndex((m) => m.content.includes("历史输入")),
				);
				expect(questions()).toEqual([
					expect.objectContaining({ decisionId: "first", resolvedOutcome: "selected" }),
					expect.objectContaining({
						decisionId: original.decisionId,
						questions: original.questions,
						resolvedOutcome: "cancelled",
					}),
				]);
				expect(buildCodexQuestionHistoryEntries(taskId, service.listMessages(taskId))).toMatchObject([
					{ resolution: "answered_in_native_session" },
					{
						resolution: "native_question_without_confirmed_answer",
						questionAnswers: [],
					},
				]);
				expect(
					await service.answerUserDecision(taskId, original.decisionId, {
						outcome: "selected",
						optionId: null,
						answers: { target: ["测试项目"], actions: ["编译"] },
					}),
				).toBe(false);
				await service.stopTaskSession(taskId);
			}
			service = create();
			vi.stubEnv("OPENAI_API_KEY", "test-only");
			const failed = await service.startTaskSession(start);
			expect(failed.userTurnKind).toBe("error");
			expect(questions().map((q) => q.resolvedOutcome)).toEqual(["selected", "cancelled"]);
			expect(
				service
					.listMessages(taskId)
					.every((m) => m.projection?.generation === (failed.runtimeSessionIncarnationId ?? "cold")),
			).toBe(true);
			expect(service.listPendingCodexQuestions(taskId)).toEqual([]);
		} finally {
			await service.stopTaskSession(taskId);
		}
	}, 30000);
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
	it("认领后写出前认证失效，明确中止本代宿主，原生请求不再挂起", async () => {
		const { runtime, broker, decisions, updates } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		const done = connection.prompt([{ type: "text", text: "permission" }]);
		await vi.waitFor(() => expect(decisions).toHaveLength(1), { timeout: 5000 });
		const id = decisions[0].decisionId;
		const answer = { outcome: "selected" as const, optionId: "accept" };
		expect(await broker.claimNative("task1", id, answer)).toBe(true);
		environment.OPENAI_API_KEY = "injected";
		broker.resolvePendingDecision("task1", id, answer);
		await expect(done).rejects.toThrow(/答复写入未确认/);
		await vi.waitFor(() => expect(runtime.getConnection("task1")).toBeNull(), { timeout: 5000 });
		expect(updates).toEqual([]);
	});
	it.each(["native_files", "unknown_files"])("按 itemId 核对文件修改并去重推理摘要 · %s", async (text) => {
		const { runtime, broker, decisions, prompts, thoughts, tools } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		const done = connection.prompt([{ type: "text", text }]);
		await vi.waitFor(() => expect(decisions).toHaveLength(1), { timeout: 5000 });
		expect(tools[0]).toContain("src/example.ts");
		expect(thoughts).toEqual(["完整摘要", "流式摘要"]);
		const id = decisions[0].decisionId;
		if (text === "native_files") {
			expect(prompts[0]).toContain("src/example.ts");
			expect(prompts[0]).toContain("+new");
		} else {
			expect(prompts[0]).toContain("只能拒绝");
			expect(await broker.claimNative("task1", id, { outcome: "selected", optionId: "accept" })).toBe(false);
		}
		const answer = { outcome: "selected" as const, optionId: "decline" };
		expect(await broker.claimNative("task1", id, answer)).toBe(true);
		broker.resolvePendingDecision("task1", id, answer);
		await expect(done).resolves.toEqual({ stopReason: "end_turn" });
	});
	it.each(["native_unsupported", "ambiguous_labels"])("敏感或歧义问题只中断本轮，原宿主仍可用 · %s", async (text) => {
		const { runtime, decisions, requests } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		await expect(connection.prompt([{ type: "text", text }])).rejects.toThrow(/敏感或格式不明/);
		expect(decisions).toEqual([]);
		expect(requests).toContain("turn/interrupt");
		expect(runtime.getConnection("task1")).toBe(connection);
		await expect(connection.prompt([{ type: "text", text: "继续" }])).resolves.toEqual({ stopReason: "end_turn" });
	});
	it.each(["permission_failure", "permission_success"])("生产审批只在原生答复写出后结算 · %s", async (text) => {
		vi.stubEnv("CODEX_HOME", join(cwd, ".codex"));
		vi.stubEnv("KANBAN_COMPARISON_TEST_WS_MODULE_PATH", require.resolve("ws"));
		for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"])
			vi.stubEnv(k, undefined);
		const service = createAcpTaskSessionService({ workspaceId: "native-test", workspaceRepositoryPath: cwd });
		const outcomes: unknown[] = [];
		service.onMessage((_taskId, message) => {
			if (message.meta?.userDecision) outcomes.push(message.meta.userDecision.resolvedOutcome);
		});
		try {
			await service.startTaskSession({
				...launch(),
				startInPlanMode: false,
				prompt: "",
				workspaceTaskId: "task1",
				beforeAgentProcessLaunch: async () => {},
			});
			await service.sendTaskSessionInput("task1", text, undefined, vi.fn(), text);
			const approval = () => service.listMessages("task1").find((m) => m.meta?.userDecision)?.meta?.userDecision;
			await vi.waitFor(() => expect(approval()).toBeTruthy(), { timeout: 5000 });
			const id = approval()?.decisionId;
			if (!id) throw new Error("没有审批卡");
			const answer = service.answerUserDecision("task1", id, { outcome: "selected", optionId: "accept" });
			if (text === "permission_failure") {
				await expect(answer).rejects.toThrow(/答复写入未确认/);
				expect(approval()).toMatchObject({ resolvedOutcome: "cancelled", resolvedOptionId: null });
				expect(outcomes).not.toContain("selected");
			} else {
				await expect(answer).resolves.toBe(true);
				expect(approval()).toMatchObject({ resolvedOutcome: "selected", resolvedOptionId: "accept" });
			}
		} finally {
			await service.stopTaskSession("task1");
		}
	});
	it.each([false, true])("恢复先核验末回合，拒绝外部推进且不写回候选回执 · 存在待确认消息 %s", async (pending) => {
		const { runtime, onNativeReceipt } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		if (pending)
			await expect(connection.prompt([{ type: "text", text: "invalid_turn_start_response" }])).rejects.toThrow();
		await runtime.stopTaskConnectionAndConfirmExit("task1");
		const base = join(cwd, ".cline", "kanban", "codex-native-chat");
		const [folder] = await readdir(base);
		const path = join(base, folder, "binding.json");
		const prior = JSON.parse(await readFile(path, "utf8"));
		if (pending) environment.KANBAN_COMPARISON_TEST_RECEIPT = prior.input.clientId;
		environment.KANBAN_COMPARISON_TEST_FOREIGN_TURN = "1";
		await expect(
			runtime.startTaskConnection({
				...launch(),
				observedAgentNativeSessionId: connection.sessionId,
				priorAgentConversationResumption: createPriorAgentConversationResumption(
					"durable_task_conversation_session_resume",
				),
			}),
		).rejects.toThrow(/回合边界已变化/);
		await runtime.stopTaskConnectionAndConfirmExit("task1");
		expect(onNativeReceipt).not.toHaveBeenCalled();
		const final = JSON.parse(await readFile(path, "utf8"));
		expect(final.input).toEqual(prior.input);
		expect(final.lastConfirmedTurnId).toBeUndefined();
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
	it("只认领当前计划一次，其他消息和错误版本不能借用批准", async () => {
		const { runtime, broker, decisions, modes, updates } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		await connection.prompt([{ type: "text", text: "plan" }]);
		connection.notifyReadyForInput?.();
		const { decisionId, nativePlan } = decisions[0];
		expect(updates).not.toContain("先检查");
		expect(nativePlan?.version).toHaveLength(64);
		const choice = { outcome: "selected" as const, optionId: "act" };
		const first = broker.claimNative("task1", decisionId, choice);
		expect(await broker.claimNative("task1", decisionId, choice)).toBe(false);
		expect(await first).toBe(true);
		broker.resolvePendingDecision("task1", decisionId, choice);
		await expect(connection.assertCanSubmit?.()).rejects.toThrow(/计划/);
		await expect(connection.assertCanSubmit?.("stale")).rejects.toThrow(/计划/);
		const evidence = {
			approvedPlanVersion: nativePlan?.version,
			queued: true,
			eventId: "execute",
			assertCurrent: vi.fn(),
			accepted: vi.fn(),
		};
		await connection.prompt([{ type: "text", text: "execute" }], evidence);
		await expect(connection.prompt([{ type: "text", text: "again" }], evidence)).rejects.toThrow(/计划/);
		expect(modes).toEqual(["plan", "default"]);
	});
	it("纯文本规划不弹审批，手动切换不启动回合，旧排队指令仍按 Plan 处理", async () => {
		const { runtime, decisions, modes } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		await connection.prompt([{ type: "text", text: "请分析" }]);
		connection.notifyReadyForInput?.();
		expect(decisions).toHaveLength(0);
		await connection.setSessionMode("default");
		expect(modes).toEqual(["plan"]);
		for (const humanQueuedAt of [undefined, Date.now() + 1, 1]) {
			await connection.prompt([{ type: "text", text: "queued" }], {
				queued: true,
				humanQueuedAt,
				eventId: `queued-${humanQueuedAt}`,
				assertCurrent: vi.fn(),
				accepted: vi.fn(),
			});
		}
		expect(modes).toEqual(["plan", "plan", "default", "plan"]);
	});
	it.each(["先检查", "计划已变"])("重新加载必须与原计划正文一致 · %s", async (text) => {
		const { runtime, decisions, updates } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		await connection.prompt([{ type: "text", text: "plan" }]);
		await runtime.stopTaskConnectionAndConfirmExit("task1");
		environment.KANBAN_TEST_PLAN_HISTORY = text;
		const resumed = await runtime.startTaskConnection({
			...launch(),
			observedAgentNativeSessionId: connection.sessionId,
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"durable_task_conversation_session_resume",
			),
		});
		resumed.notifyReadyForInput?.();
		resumed.notifyReadyForInput?.();
		expect(decisions).toHaveLength(text === "先检查" ? 1 : 0);
		expect(updates.includes(text)).toBe(text !== "先检查");
	});
	it("原生明确拒收可重试同一计划，送达未明只能查证", async () => {
		const { runtime, broker, decisions } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		await connection.prompt([{ type: "text", text: "foreign_plan" }]);
		connection.notifyReadyForInput?.();
		expect(decisions).toHaveLength(0);
		await connection.prompt([{ type: "text", text: "plan" }]);
		for (const text of ["refuse", "invalid_turn_start_response"]) {
			connection.notifyReadyForInput?.();
			const decision = decisions.at(-1);
			expect(decision?.nativePlan?.approved).toBe(text === "invalid_turn_start_response");
			const choice = { outcome: "selected" as const, optionId: "act" };
			const id = decision?.decisionId ?? "";
			expect(await broker.claimNative("task1", id, choice)).toBe(true);
			broker.resolvePendingDecision("task1", id, choice);
			await expect(
				connection.prompt([{ type: "text", text }], {
					approvedPlanVersion: decision?.nativePlan?.version,
					queued: true,
					eventId: id,
					assertCurrent: vi.fn(),
					accepted: vi.fn(),
				}),
			).rejects.toThrow();
		}
		connection.notifyReadyForInput?.();
		expect(decisions.at(-1)?.nativePlan).toBeUndefined();
		expect(decisions.at(-1)?.options.map((o) => o.optionId)).toEqual(["check"]);
		await runtime.stopTaskConnectionAndConfirmExit("task1");
		environment.KANBAN_TEST_PLAN_HISTORY = "先检查";
		const resumed = await runtime.startTaskConnection({
			...launch(),
			observedAgentNativeSessionId: connection.sessionId,
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"durable_task_conversation_session_resume",
			),
		});
		resumed.notifyReadyForInput?.();
		expect(decisions.at(-1)?.nativePlan?.approved).toBe(true);
	});
	it("原生拒绝回读模式时不持久化 Act，不会启动回合", async () => {
		environment.KANBAN_TEST_MODE_MISMATCH = "1";
		const { runtime, modes } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		await expect(connection.setSessionMode("default")).rejects.toThrow(/未确认/);
		expect(modes).toEqual([]);
		await expect(connection.prompt([{ type: "text", text: "check" }])).rejects.toThrow();
		expect(modes).toEqual([]);
	});
	it("放弃未知回执后重启仍检查最后确认的回合", async () => {
		const { runtime, broker, decisions } = fixture();
		const connection = await runtime.startTaskConnection(launch());
		await connection.prompt([{ type: "text", text: "early" }]);
		await expect(connection.prompt([{ type: "text", text: "invalid_turn_start_response" }])).rejects.toThrow();
		connection.notifyReadyForInput?.();
		const id = decisions[0].decisionId;
		const choice = { outcome: "selected" as const, optionId: "abandon" };
		expect(await broker.claimNative("task1", id, choice)).toBe(true);
		broker.resolvePendingDecision("task1", id, choice);
		await runtime.stopTaskConnectionAndConfirmExit("task1");
		await expect(
			runtime.startTaskConnection({
				...launch(),
				observedAgentNativeSessionId: connection.sessionId,
				priorAgentConversationResumption: createPriorAgentConversationResumption(
					"durable_task_conversation_session_resume",
				),
			}),
		).rejects.toThrow(/回合边界已变化/);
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
	it("生产服务只允许本代空闲切模式，批准一次立即执行，保留真人消息归属", async () => {
		vi.stubEnv("CODEX_HOME", join(cwd, ".codex"));
		vi.stubEnv("KANBAN_COMPARISON_TEST_WS_MODULE_PATH", require.resolve("ws"));
		for (const key of [
			"HTTP_PROXY",
			"HTTPS_PROXY",
			"ALL_PROXY",
			"OPENAI_API_KEY",
			"OPENAI_BASE_URL",
			"CODEX_API_KEY",
		])
			vi.stubEnv(key, undefined);
		const taskId = "task1";
		const service = createAcpTaskSessionService({ workspaceId: "native-test", workspaceRepositoryPath: cwd });
		const summary = () => service.getSummary(taskId);
		const idle = async () =>
			vi.waitFor(() => expect(service.getTaskSessionInputSubmissionReadiness(taskId).isBusy).toBe(false), {
				timeout: 8000,
			});
		try {
			const ready = await service.startTaskSession({
				...launch(),
				taskCreatedAt: 42,
				prompt: "",
				workspaceTaskId: taskId,
				beforeAgentProcessLaunch: async () => {},
			});
			const input = {
				taskId,
				nativeSessionId: ready.agentNativeConversationSessionIdentity?.nativeSessionId ?? "",
				runtimeSessionIncarnationId: ready.runtimeSessionIncarnationId ?? "",
				currentMode: "plan" as const,
				mode: "act" as const,
			};
			await service.sendTaskSessionInput(taskId, "research", undefined, vi.fn(), "research");
			await idle();
			expect(summary()).toMatchObject({ userTurnKind: "review", mode: "plan" });
			await expect(service.setNativeChatMode({ ...input, runtimeSessionIncarnationId: "stale" })).rejects.toThrow();
			await expect(service.setNativeChatMode(input)).resolves.toMatchObject({ mode: "act" });
			expect(summary()?.agentConversationPromptSubmissionAcceptance?.eventId).toBe("research");
			await service.setNativeChatMode({ ...input, currentMode: "act", mode: "plan" });
			const propose = async (id: string) => {
				await service.sendTaskSessionInput(taskId, "plan", undefined, vi.fn(), id);
				await idle();
				expect(summary()).toMatchObject({ userTurnKind: "plan_review", mode: "plan" });
				return summary()?.nativePlanDecisionId ?? "";
			};
			await service.sendTaskSessionInput(taskId, "multi_plan", undefined, vi.fn(), "multi");
			await idle();
			const chunks = service
				.listMessages(taskId)
				.filter((m) => m.role === "assistant")
				.map((m) => m.content);
			expect(chunks.filter((text) => text.startsWith("第"))).toEqual(["第一段", "第二段"]);
			expect(summary()?.userTurnKind).toBe("review");
			const first = await propose("one");
			expect(
				service
					.listMessages(taskId)
					.filter((m) => m.content === "先检查")
					.map((m) => m.role),
			).toEqual(["status"]);
			await expect(service.setNativeChatMode(input)).rejects.toThrow();
			expect(await service.answerUserDecision(taskId, first, { outcome: "selected", optionId: "plan" })).toBe(true);
			expect(summary()).toMatchObject({ userTurnKind: "review", mode: "plan" });
			const latest = await propose("two");
			const approve = (decisionId: string) =>
				service.answerUserDecision(taskId, decisionId, { outcome: "selected", optionId: "act" });
			expect(await approve(first)).toBe(false);
			expect(await Promise.all([approve(latest), approve(latest)])).toEqual([true, false]);
			await idle();
			expect(summary()).toMatchObject({
				userTurnKind: "review",
				mode: "act",
				agentConversationPromptSubmissionAcceptance: { status: "accepted", eventId: `plan-execution-${latest}` },
			});
			expect(service.listMessages(taskId).filter((m) => m.role === "user")).toHaveLength(4);
		} finally {
			await service.stopTaskSession(taskId);
		}
	}, 30000);
	it("生产服务中断、原生回合失败后仍保留 PID 和输入权，冷恢复按同一 clientId 补证", async () => {
		vi.stubEnv("CODEX_HOME", join(cwd, ".codex"));
		vi.stubEnv("KANBAN_COMPARISON_TEST_WS_MODULE_PATH", require.resolve("ws"));
		for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"])
			vi.stubEnv(k, undefined);
		const create = () => createAcpTaskSessionService({ workspaceId: "native-test", workspaceRepositoryPath: cwd });
		const start = {
			...launch(),
			taskCreatedAt: 42,
			prompt: "",
			workspaceTaskId: "task1",
			beforeAgentProcessLaunch: async () => {},
		};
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
			await submit("invalid_turn_start_response");
			await waitIdle();
			const recovery = service.listMessages("task1").at(-1)?.meta?.userDecision;
			if (!recovery) throw new Error("缺少回执恢复入口");
			// 未确认送达需要人工核对，不会触发执行计划。
			expect(service.getSummary("task1")?.userTurnKind).toBe("needs_input");
			expect(recovery.options.map((option) => option.optionId)).toEqual(["check", "abandon"]);
			expect(
				await service.answerUserDecision("task1", recovery.decisionId, { outcome: "declined", optionId: null }),
			).toBe(false);
			expect(
				await service.answerUserDecision("task1", recovery.decisionId, {
					outcome: "selected",
					optionId: "abandon",
				}),
			).toBe(true);
			expect(service.getSummary("task1")?.agentConversationPromptSubmissionAcceptance).toBeNull();
			await submit("same-message");
			await waitIdle();
			expect(service.getSummary("task1")?.userTurnKind).toBe("review");
			const snapshot = service.listMessages("task1").map((m) => m.id);
			const stopped = await service.stopTaskSession("task1");
			expect(stopped?.runtimeSessionIncarnationId).toBeNull();
			expect(service.getChatProjection("task1")?.generation).toBe("cold");
			expect(service.listMessages("task1").map((m) => m.id)).toEqual(snapshot);
			expect(service.listMessages("task1").every((m) => m.projection?.generation === "cold")).toBe(true);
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
			await service.stopTaskSession("task1");
			service = create();
			// 工作区未写入原生身份就中断。仅凭同代本机绑定恢复原线程，不重发请求里的原题。
			const recovered = await service.startTaskSession({ ...start, prompt: "禁止重复的原题" });
			expect(recovered.liveness).toBe("live");
			expect(recovered.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(ledger.thread);
			expect(service.listMessages("task1").some((m) => m.content.includes("禁止重复的原题"))).toBe(false);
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
