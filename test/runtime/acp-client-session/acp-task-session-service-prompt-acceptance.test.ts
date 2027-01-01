import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	AcpConnectionRuntimeHandlers,
	AcpTaskConnection,
	AcpTaskConnectionStartInput,
} from "../../../src/acp-client-session/acp-client-connection-runtime";
import type { AcpPromptResponse, AcpSessionNotification } from "../../../src/acp-client-session/acp-protocol-boundary";
import { submittedPromptSha256 } from "../../../src/agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { saveSystemPromptSetting } from "../../../src/prompts/agent-system-prompt-settings";
import * as managedTaskPromptDeliveryCoordinator from "../../../src/state/managed-task-prompt-delivery-coordinator";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../../../src/state/queued-task-prompt-delivery-store";
import { persistHandedToHarnessSystemPromptSnapshot } from "../../../src/state/workspace-state";
import { sendTaskChatMessageAcrossSessionTransports } from "../../../src/trpc/task-chat-message-send-across-session-transports";

const isolatedManagedDeliveryRuntimeHome = vi.hoisted(() => ({
	path: "",
	sessions: {} as Record<string, RuntimeTaskSessionSummary>,
}));
vi.mock("../../../src/state/workspace-state", () => ({
	getRuntimeHomePath: () => isolatedManagedDeliveryRuntimeHome.path,
	getWorkspaceDirectoryPath: (workspaceId: string) =>
		join(isolatedManagedDeliveryRuntimeHome.path, "workspaces", workspaceId),
	getWorkspacesRootPath: () => join(isolatedManagedDeliveryRuntimeHome.path, "workspaces"),
	loadPersistedWorkspaceStateById: async () => ({
		sessions: isolatedManagedDeliveryRuntimeHome.sessions,
		board: { columns: [] },
	}),
	persistHandedToHarnessSystemPromptSnapshot: vi.fn(async () => {}),
}));

const runtime = vi.hoisted(() => {
	const state = {
		handlers: null as AcpConnectionRuntimeHandlers | null,
		connection: null as AcpTaskConnection | null,
		connectionForStart: null as AcpTaskConnection | null,
		startError: null as Error | null,
		replaying: false,
		startInput: null as AcpTaskConnectionStartInput | null,
	};
	class FakeRuntime {
		constructor(handlers: AcpConnectionRuntimeHandlers) {
			state.handlers = handlers;
		}
		getConnection() {
			return state.connection;
		}
		isReplayingPersistedConversationHistory() {
			return state.replaying;
		}
		async startTaskConnection(input: AcpTaskConnectionStartInput) {
			state.startInput = input;
			if (state.startError) throw state.startError;
			state.connection = state.connectionForStart;
			return state.connection;
		}
		disposeTaskConnection() {
			state.connection = null;
		}
		disposeAllTaskConnections() {
			state.connection = null;
		}
	}
	return { state, FakeRuntime };
});
vi.mock("../../../src/acp-client-session/acp-client-connection-runtime", () => ({
	AcpClientConnectionRuntime: runtime.FakeRuntime,
}));

import { AcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";

const TASK_ID = "task-acceptance";
const MANAGED_DELIVERY_WORKSPACE_ID = "workspace-prompt-acceptance";
function deferredPrompt() {
	let resolve!: (value: AcpPromptResponse) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<AcpPromptResponse>((accept, decline) => {
		resolve = accept;
		reject = decline;
	});
	return { promise, resolve, reject };
}
async function startAwaitingUserSession(
	options: { managedDeliveryWorkspaceId?: string; initialPromptText?: string } = {},
) {
	const turn = deferredPrompt();
	const connection: AcpTaskConnection = {
		taskId: TASK_ID,
		agentId: "omp",
		sessionId: "native-session",
		pid: 42,
		initializeResponse: { protocolVersion: 1, agentCapabilities: {} },
		prompt: vi.fn(() => turn.promise),
		cancel: vi.fn(async () => {}),
		setSessionMode: vi.fn(async () => {}),
		close: vi.fn(),
	};
	// 启动前 getConnection 必须为空；startTaskConnection 才正式注册连接。
	runtime.state.connection = null;
	runtime.state.connectionForStart = connection;
	const service = new AcpTaskSessionService(
		options.managedDeliveryWorkspaceId
			? { workspaceId: options.managedDeliveryWorkspaceId, workspaceRepositoryPath: "/workspace/task" }
			: null,
	);
	const start = service.startTaskSession({
		taskId: TASK_ID,
		agentId: "omp",
		cwd: "/workspace/task",
		prompt: options.initialPromptText ?? "",
		permissionMode: "ask_for_every_tool_use",
		...(options.initialPromptText === undefined
			? { priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const } }
			: {}),
	});
	await start;
	const listener = vi.fn();
	service.setUserPromptSubmittedListener(listener);
	return { service, connection, listener, turn };
}
function notify(update: AcpSessionNotification["update"]) {
	runtime.state.handlers?.onSessionUpdate(TASK_ID, { sessionId: "native-session", update });
}

function pauseManagedInitialPromptRegistration() {
	let releaseRegistration!: () => void;
	let confirmRegistrationPaused!: () => void;
	const registrationReleased = new Promise<void>((resolve) => {
		releaseRegistration = resolve;
	});
	const registrationPaused = new Promise<void>((resolve) => {
		confirmRegistrationPaused = resolve;
	});
	const stopObserving = managedTaskPromptDeliveryCoordinator.observeManagedTaskPromptDeliveryChanges(async () => {
		confirmRegistrationPaused();
		await registrationReleased;
	});
	return { registrationPaused, releaseRegistration, stopObserving };
}

async function readManagedInitialPromptEntry() {
	return (await readWorkspaceQueuedTaskPromptDeliverySnapshot(MANAGED_DELIVERY_WORKSPACE_ID)).entriesByTaskId[
		TASK_ID
	]?.[0];
}

beforeEach(async () => {
	isolatedManagedDeliveryRuntimeHome.path = await mkdtemp(join(tmpdir(), "acp-prompt-acceptance-runtime-home-"));
	isolatedManagedDeliveryRuntimeHome.sessions = {};
	vi.mocked(persistHandedToHarnessSystemPromptSnapshot).mockClear();
});

afterEach(async () => {
	runtime.state.connection = null;
	runtime.state.startError = null;
	runtime.state.replaying = false;
	vi.restoreAllMocks();
	vi.useRealTimers();
	await rm(isolatedManagedDeliveryRuntimeHome.path, { recursive: true, force: true });
});

describe("ACP 提交只在可靠协议活动后确认接受", () => {
	it("只在首条真实输入已被接受后持久化本代启动提示词证据", async () => {
		const workspaceId = MANAGED_DELIVERY_WORKSPACE_ID;
		const { service, connection, turn } = await startAwaitingUserSession({
			managedDeliveryWorkspaceId: workspaceId,
			initialPromptText: "",
		});
		const startSummary = service.getSummary(TASK_ID);
		expect(startSummary?.sessionSystemPromptSnapshot?.append.status).toBe("awaiting_user_prompt");
		try {
			await service.sendTaskSessionInput(TASK_ID, "首条用户输入", undefined, undefined, "first-user-input");
			expect(connection.prompt).toHaveBeenCalledOnce();
			notify({ sessionUpdate: "available_commands_update", availableCommands: [] });
			expect(persistHandedToHarnessSystemPromptSnapshot).not.toHaveBeenCalled();
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "实际处理" } });
			expect(persistHandedToHarnessSystemPromptSnapshot).toHaveBeenCalledExactlyOnceWith(
				workspaceId,
				expect.objectContaining({
					runtimeSessionIncarnationId: startSummary?.runtimeSessionIncarnationId,
					sessionSystemPromptSnapshot: expect.objectContaining({
						append: expect.objectContaining({ status: "handed_to_harness", source: "ACP 首条用户请求" }),
					}),
				}),
			);
		} finally {
			turn.resolve({ stopReason: "end_turn" });
			service.disposeAllTaskSessions();
		}
	});

	it("启动失败新代无旧快照，后续续接用实际选中的原生会话找回持久配置", async () => {
		await saveSystemPromptSetting({
			harness: "omp",
			layer: "nativeBase",
			expectedValue: null,
			value: "原生历史基础",
		});
		const workspaceId = MANAGED_DELIVERY_WORKSPACE_ID;
		const { service, connection } = await startAwaitingUserSession({
			managedDeliveryWorkspaceId: workspaceId,
			initialPromptText: "",
		});
		try {
			const original = service.getSummary(TASK_ID);
			if (!original) throw new Error("没有启动摘要。");
			isolatedManagedDeliveryRuntimeHome.sessions = { [TASK_ID]: original };
			service.disposeAllTaskSessions();
			const request = {
				taskId: TASK_ID,
				workspaceTaskId: "host-task",
				agentId: "omp",
				cwd: "/workspace/task",
				prompt: "",
				permissionMode: "ask_for_every_tool_use",
			} as const;
			runtime.state.startError = new Error("模拟握手失败\nCookie: sid=private\nPrompt: private");
			const failed = await service.startTaskSession(request);
			expect(failed.runtimeSessionIncarnationId).not.toBe(original.runtimeSessionIncarnationId);
			expect(failed.sessionSystemPromptSnapshot).toBeNull();
			expect(failed.warningMessage).toBe("ACP 启动失败");
			expect(JSON.stringify(failed)).not.toContain("sid=private");
			expect(JSON.stringify(service.listMessages(TASK_ID))).not.toContain("Prompt: private");
			runtime.state.startError = null;
			runtime.state.connectionForStart = connection;
			const resumed = await service.startTaskSession({
				...request,
				priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
			});
			expect(runtime.state.startInput?.observedAgentNativeSessionId).toBe("native-session");
			expect(resumed.sessionSystemPromptSnapshot?.replayNativeBase).toBe("原生历史基础");
		} finally {
			service.disposeAllTaskSessions();
		}
	});
	it("在首发登记期间收到协议更新仍等待请求写出后才确认接受", async () => {
		const registration = pauseManagedInitialPromptRegistration();
		const { service, connection, turn } = await startAwaitingUserSession({
			managedDeliveryWorkspaceId: MANAGED_DELIVERY_WORKSPACE_ID,
			initialPromptText: "等待登记的首发",
		});
		try {
			await registration.registrationPaused;
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "首发前的协议输出" } });
			expect(connection.prompt).not.toHaveBeenCalled();
			expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.status).toBe("pending");
			expect(persistHandedToHarnessSystemPromptSnapshot).not.toHaveBeenCalled();
			registration.releaseRegistration();
			await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
			notify({ sessionUpdate: "tool_call", toolCallId: "first-prompt", title: "处理当前首发" });
			expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted");
			expect(persistHandedToHarnessSystemPromptSnapshot).toHaveBeenCalledOnce();
			await vi.waitFor(async () =>
				expect(await readManagedInitialPromptEntry()).toMatchObject({ deliveryState: "settled_delivered" }),
			);
		} finally {
			registration.releaseRegistration();
			registration.stopObserving();
			turn.resolve({ stopReason: "end_turn" });
			service.disposeAllTaskSessions();
		}
	});
	it("park 保持相同 facet 时，协议请求完成仍提供真实可写状态变化", async () => {
		const { service, turn } = await startAwaitingUserSession();
		expect(service.getTaskSessionInputSubmissionReadiness(TASK_ID).isBusy).toBe(false);
		await service.sendTaskSessionInput(TASK_ID, "执行原始工作", undefined, undefined, "parked-original-prompt");
		notify({ sessionUpdate: "tool_call", toolCallId: "accepted-under-park", title: "开始处理" });
		service.parkTaskSessionAwaitingDispatchedBackgroundWork(TASK_ID, {
			owningCommandExecutionId: "3f2ee3e7-47b5-4a86-b55a-333f92c99cd9",
		});
		const busy = service.getTaskSessionInputSubmissionReadiness(TASK_ID);
		expect(busy.isBusy).toBe(true);
		turn.resolve({ stopReason: "end_turn" });
		await vi.waitFor(() => expect(service.getTaskSessionInputSubmissionReadiness(TASK_ID).isBusy).toBe(false));
		expect(service.getSummary(TASK_ID)).toMatchObject({ turnOwner: "agent", liveness: "live", userTurnKind: null });
		expect(service.getTaskSessionInputSubmissionReadiness(TASK_ID).observationSequenceNumber).toBeGreaterThan(
			busy.observationSequenceNumber,
		);
		service.disposeAllTaskSessions();
	});
	it("所属结果被 ACP 接受和完成时仍保留其他后台等待", async () => {
		const { service, connection, turn } = await startAwaitingUserSession({ initialPromptText: "派发后台工作" });
		notify({ sessionUpdate: "tool_call", toolCallId: "dispatch", title: "派发工作" });
		for (const owningCommandExecutionId of ["execution", "other-execution"])
			expect(service.parkTaskSessionAwaitingDispatchedBackgroundWork(TASK_ID, { owningCommandExecutionId }).ok).toBe(
				true,
			);
		turn.resolve({ stopReason: "end_turn" });
		await vi.waitFor(() => expect(service.getTaskSessionInputSubmissionReadiness(TASK_ID).isBusy).toBe(false));
		const continuationTurn = deferredPrompt();
		vi.mocked(connection.prompt).mockReturnValueOnce(continuationTurn.promise);
		await service.sendTaskSessionInput(
			TASK_ID,
			"所属执行结果",
			undefined,
			undefined,
			"owned-result",
			undefined,
			"execution",
		);
		notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "接续结果" } });
		expect(service.getSummary(TASK_ID)?.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds).toEqual([
			"other-execution",
		]);
		continuationTurn.resolve({ stopReason: "end_turn" });
		await vi.waitFor(() => expect(service.getTaskSessionInputSubmissionReadiness(TASK_ID).isBusy).toBe(false));
		expect(service.getSummary(TASK_ID)?.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds).toEqual([
			"other-execution",
		]);
		service.disposeAllTaskSessions();
	});
	it("没有执行身份的协议接受保留其他所属等待", async () => {
		const { service, turn } = await startAwaitingUserSession({ initialPromptText: "派发后台工作" });
		notify({ sessionUpdate: "tool_call", toolCallId: "dispatch", title: "派发工作" });
		for (const owningCommandExecutionId of ["execution", "other-execution"])
			expect(service.parkTaskSessionAwaitingDispatchedBackgroundWork(TASK_ID, { owningCommandExecutionId }).ok).toBe(
				true,
			);
		turn.resolve({ stopReason: "end_turn" });
		await vi.waitFor(() => expect(service.getTaskSessionInputSubmissionReadiness(TASK_ID).isBusy).toBe(false));
		const continuationTurn = deferredPrompt();
		const connection = runtime.state.connection;
		if (!connection) throw new Error("缺少 ACP 连接");
		vi.mocked(connection.prompt).mockReturnValueOnce(continuationTurn.promise);
		await service.sendTaskSessionInput(TASK_ID, "用户继续聊天");
		notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "收到" } });
		expect(service.getSummary(TASK_ID)?.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds).toEqual([
			"execution",
			"other-execution",
		]);
		continuationTurn.resolve({ stopReason: "end_turn" });
		await vi.waitFor(() => expect(service.getTaskSessionInputSubmissionReadiness(TASK_ID).isBusy).toBe(false));
		expect(service.getSummary(TASK_ID)?.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds).toEqual([
			"execution",
			"other-execution",
		]);
		service.disposeAllTaskSessions();
	});
	it("所属等待抽干后，没有执行身份的协议接受清掉无归属等待", async () => {
		const { service, turn } = await startAwaitingUserSession({ initialPromptText: "派发后台工作" });
		notify({ sessionUpdate: "tool_call", toolCallId: "dispatch", title: "派发工作" });
		const executionId = "9aacf74c-c9ee-4c2c-a70e-997879f182e1";
		expect(
			service.parkTaskSessionAwaitingDispatchedBackgroundWork(TASK_ID, { owningCommandExecutionId: executionId }).ok,
		).toBe(true);
		expect(service.parkTaskSessionAwaitingDispatchedBackgroundWork(TASK_ID, { label: "其他后台等待" }).ok).toBe(true);
		service.unparkTaskSession(TASK_ID, executionId);
		expect(service.getSummary(TASK_ID)?.awaitingDispatchedBackgroundWork).toMatchObject({
			hasUnownedBackgroundWorkWait: true,
			owningCommandExecutionIds: [],
		});
		turn.resolve({ stopReason: "end_turn" });
		await vi.waitFor(() => expect(service.getTaskSessionInputSubmissionReadiness(TASK_ID).isBusy).toBe(false));
		const continuationTurn = deferredPrompt();
		const connection = runtime.state.connection;
		if (!connection) throw new Error("缺少 ACP 连接");
		vi.mocked(connection.prompt).mockReturnValueOnce(continuationTurn.promise);
		await service.sendTaskSessionInput(TASK_ID, "新的用户输入");
		notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "收到" } });
		expect(service.getSummary(TASK_ID)?.awaitingDispatchedBackgroundWork ?? null).toBeNull();
		service.disposeAllTaskSessions();
	});
	it("忙碌拒绝在注册新 prompt 前提供明确未派发事实", async () => {
		const { service, connection } = await startAwaitingUserSession();
		await service.sendTaskSessionInput(TASK_ID, "第一条输入", undefined, undefined, "first-input");
		const notStarted = vi.fn();
		await expect(
			service.sendTaskSessionInput(TASK_ID, "第二条输入", undefined, undefined, "second-input", notStarted),
		).rejects.toThrow("正在处理");
		expect(notStarted).toHaveBeenCalledExactlyOnceWith("request_busy");
		expect(connection.prompt).toHaveBeenCalledTimes(1);
		expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.eventId).toBe("first-input");
		service.disposeAllTaskSessions();
	});
	it("F12: cancelTaskTurn 清空在途 ACP 工具 ID 与 activeBackgroundWork，不泄漏到下一回合", async () => {
		const { service, connection, turn } = await startAwaitingUserSession();
		await service.sendTaskSessionInput(TASK_ID, "执行长命令", undefined, undefined, "cancel-tool-input");
		notify({ sessionUpdate: "tool_call", toolCallId: "canceled-tool-1", title: "bash", status: "in_progress" });
		expect(service.getSummary(TASK_ID)?.activeBackgroundWork).toMatchObject({ inFlightToolCallCount: 1 });

		await service.cancelTaskTurn(TASK_ID);
		turn.reject(new Error("cancelled"));
		await vi.waitFor(() => expect(service.getTaskSessionInputSubmissionReadiness(TASK_ID).isBusy).toBe(false));
		expect(service.getSummary(TASK_ID)?.activeBackgroundWork).toBeNull();

		const nextTurn = deferredPrompt();
		vi.mocked(connection.prompt).mockReturnValueOnce(nextTurn.promise);
		await service.sendTaskSessionInput(TASK_ID, "下一轮消息", undefined, undefined, "next-turn-input");
		notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "新一轮回复" } });
		expect(service.getSummary(TASK_ID)?.activeBackgroundWork).toBeNull();
		nextTurn.resolve({ stopReason: "end_turn" });
		service.disposeAllTaskSessions();
	});
	it.each([
		[false, false],
		[true, false],
		[true, true],
		[false, true],
	] as const)(
		"空创建 Plan=%s 不发请求，随后首个真实请求包含指导且原文只显示一次，统一登记=%s",
		async (startInPlanMode, managed) => {
			const { service, connection, turn } = await startAwaitingUserSession({ initialPromptText: "" });
			service.disposeAllTaskSessions();
			runtime.state.connectionForStart = connection;
			await service.startTaskSession({
				taskId: TASK_ID,
				workspaceTaskId: "host-task",
				agentId: "omp",
				cwd: "/workspace/task",
				prompt: " \n\t ",
				startInPlanMode,
				permissionMode: "ask_for_every_tool_use",
				taskConversationSessionMetadata: {
					workspaceTaskId: "host-task",
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionContextSource: "started_from_scratch",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: 1,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			});
			expect(connection.prompt).not.toHaveBeenCalled();
			expect(service.listMessages(TASK_ID).filter((message) => message.role === "user")).toEqual([]);
			expect(service.getSummary(TASK_ID)).toMatchObject({
				turnOwner: "user",
				liveness: "live",
				agentNativeConversationSessionIdentity: { nativeSessionId: "native-session" },
			});
			expect(service.getSummary(TASK_ID)?.agentResponseGenerationTurnSequence ?? 0).toBe(0);
			expect(service.getSummary(TASK_ID)?.lastAgentConversationUserHandoffObservation ?? null).toBeNull();
			const firstText = managed ? "首条受管输入" : "  第一条真实输入  ";
			const fromAgent = managed && !startInPlanMode;
			const submitted = fromAgent ? `[Agent]\n${firstText}` : firstText;
			if (managed) {
				const result = await sendTaskChatMessageAcrossSessionTransports(
					{
						recordManagedTaskPromptDeliveries: true,
						getScopedAcpTaskSessionService: async () => service,
						getScopedTerminalManager: vi.fn(),
						loadScopedRuntimeConfig: vi.fn(),
						provenance: {
							author: fromAgent ? "agent" : "human",
							initiator: fromAgent ? "agent" : "human",
							method: "immediate",
							purpose: "human_message",
							evidence: fromAgent ? "resolved_agent" : "verified_browser",
						},
					},
					{ workspaceId: MANAGED_DELIVERY_WORKSPACE_ID, workspacePath: "/workspace/task" },
					{ taskId: TASK_ID, text: firstText },
				);
				expect(result.ok).toBe(true);
				expect(result.message?.content).toBe(firstText);
			} else service.sendTaskSessionInput(TASK_ID, firstText);
			expect(connection.prompt).toHaveBeenCalledExactlyOnceWith([
				{ type: "text", text: expect.stringContaining("协作会话的责任边界") },
			]);
			expect(vi.mocked(connection.prompt).mock.calls[0][0][0]).toMatchObject({
				text: expect.stringContaining(submitted),
			});
			expect(
				service
					.listMessages(TASK_ID)
					.filter((message) => message.role === "user")
					.map((message) => message.content),
			).toEqual([firstText]);
			turn.resolve({ stopReason: "end_turn" });
			await vi.waitFor(() =>
				expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted"),
			);
			if (managed) {
				expect(service.getSummary(TASK_ID)?.taskConversationSessionMetadata?.latestUserMessagePreview).toBe(
					firstText,
				);
				expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance).toMatchObject({
					submittedPromptSha256: submittedPromptSha256(submitted),
				});
				const sent = vi.mocked(connection.prompt).mock.calls[0][0][0];
				if (sent.type !== "text") throw Error("expected text");
				await vi.waitFor(async () =>
					expect(await readManagedInitialPromptEntry()).toMatchObject({
						text: firstText,
						startupWireSha256: submittedPromptSha256(sent.text),
						deliveryState: "settled_delivered",
						provenance: { author: fromAgent ? "agent" : "human", purpose: "human_message" },
					}),
				);
				expect(
					(await readWorkspaceQueuedTaskPromptDeliverySnapshot(MANAGED_DELIVERY_WORKSPACE_ID)).entriesByTaskId[
						TASK_ID
					],
				).toHaveLength(1);
			}
			service.sendTaskSessionInput(TASK_ID, "第二条真实输入");
			expect(connection.prompt).toHaveBeenLastCalledWith([{ type: "text", text: "第二条真实输入" }]);
			service.disposeAllTaskSessions();
		},
	);
	it.each([false, true])(
		"首请求协议接受=%s 后失败，后续真实输入只在指导尚未被接受时补带",
		async (firstPromptAccepted) => {
			const { service, connection, listener, turn } = await startAwaitingUserSession();
			service.applyTaskConversationSessionMetadata(TASK_ID, {
				workspaceTaskId: "host-task",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: 1,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			});
			try {
				const firstText = "  首条真实输入  ";
				const firstAcceptance = vi.fn();
				await service.sendTaskSessionInput(TASK_ID, firstText, undefined, firstAcceptance, "first-real-input");
				expect(connection.prompt).toHaveBeenCalledExactlyOnceWith([
					{ type: "text", text: expect.stringContaining("协作会话的责任边界") },
				]);
				if (firstPromptAccepted)
					notify({ sessionUpdate: "tool_call", toolCallId: "accepted-before-failure", title: "处理首条输入" });
				turn.reject(new Error("provider rejected prompt"));
				await vi.waitFor(() => expect(service.getSummary(TASK_ID)?.warningMessage).toBe("ACP 回合失败"));
				expect(firstAcceptance).toHaveBeenCalledExactlyOnceWith(firstPromptAccepted);
				const nextTurn = deferredPrompt();
				vi.mocked(connection.prompt).mockReturnValueOnce(nextTurn.promise);
				const nextText = "  下一条真实输入  ";
				await service.sendTaskSessionInput(TASK_ID, nextText, undefined, undefined, "next-real-input");
				const expectedNextText = firstPromptAccepted ? nextText : expect.stringContaining("协作会话的责任边界");
				expect(connection.prompt).toHaveBeenLastCalledWith([{ type: "text", text: expectedNextText }]);
				expect(vi.mocked(connection.prompt).mock.calls[1][0][0]).toMatchObject({
					text: expect.stringContaining(nextText),
				});
				await service.sendTaskSessionInput(TASK_ID, nextText, undefined, undefined, "next-real-input");
				expect(connection.prompt).toHaveBeenCalledTimes(2);
				expect(
					service
						.listMessages(TASK_ID)
						.filter((message) => message.role === "user")
						.map((message) => message.content),
				).toEqual([firstText, nextText]);
				notify({ sessionUpdate: "tool_call", toolCallId: "next-accepted-input", title: "处理下一条输入" });
				expect(listener).toHaveBeenLastCalledWith(TASK_ID, nextText);
				expect(service.getSummary(TASK_ID)?.taskConversationSessionMetadata?.latestUserMessagePreview).toBe(
					nextText.trim(),
				);
				nextTurn.resolve({ stopReason: "end_turn" });
			} finally {
				service.disposeAllTaskSessions();
			}
		},
	);
	it.each(["cancelTaskTurn", "abortTaskSession"] as const)(
		"首发登记等待期间 %s 后不发协议请求，且仅持久化一次明确取消",
		async (cancelMethod) => {
			const registration = pauseManagedInitialPromptRegistration();
			const settlement = vi.spyOn(
				managedTaskPromptDeliveryCoordinator,
				"settleManagedTaskPromptDeliveryWithoutBlocking",
			);
			const { service, connection } = await startAwaitingUserSession({
				managedDeliveryWorkspaceId: MANAGED_DELIVERY_WORKSPACE_ID,
				initialPromptText: "在登记返回前取消的首发",
			});
			try {
				await registration.registrationPaused;
				await service[cancelMethod](TASK_ID);
				registration.releaseRegistration();
				await vi.waitFor(() =>
					expect(settlement.mock.calls.length + vi.mocked(connection.prompt).mock.calls.length).toBeGreaterThan(0),
				);
				expect(connection.prompt).not.toHaveBeenCalled();
				expect(settlement).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
					status: "delivery_failed",
					reason: "cancelled_before_delivery",
				});
				await vi.waitFor(async () =>
					expect(await readManagedInitialPromptEntry()).toMatchObject({
						deliveryState: "cancelled",
						managedDelivery: { terminalDeliveryReceipt: { reason: "cancelled_before_delivery" } },
					}),
				);
			} finally {
				registration.releaseRegistration();
				registration.stopObserving();
				service.disposeAllTaskSessions();
			}
		},
	);

	it.each(["connection_replaced", "stopTaskSession"] as const)(
		"首发登记等待期间 %s 使回合失效，finally 不追加预算失败回执",
		async (invalidationMethod) => {
			const registration = pauseManagedInitialPromptRegistration();
			const settlement = vi.spyOn(
				managedTaskPromptDeliveryCoordinator,
				"settleManagedTaskPromptDeliveryWithoutBlocking",
			);
			const { service, connection } = await startAwaitingUserSession({
				managedDeliveryWorkspaceId: MANAGED_DELIVERY_WORKSPACE_ID,
				initialPromptText: "登记期间回合失效的首发",
			});
			try {
				await registration.registrationPaused;
				if (invalidationMethod === "connection_replaced") runtime.state.connection = { ...connection };
				else await service.stopTaskSession(TASK_ID);
				registration.releaseRegistration();
				await vi.waitFor(() => expect(settlement).toHaveBeenCalled());
				expect(connection.prompt).not.toHaveBeenCalled();
				expect(settlement).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
					status: "delivery_failed",
					reason: "cancelled_before_delivery",
				});
				await vi.waitFor(async () =>
					expect(await readManagedInitialPromptEntry()).toMatchObject({
						deliveryState: "cancelled",
						managedDelivery: { terminalDeliveryReceipt: { reason: "cancelled_before_delivery" } },
					}),
				);
			} finally {
				registration.releaseRegistration();
				registration.stopObserving();
				service.disposeAllTaskSessions();
			}
		},
	);

	it("正常首发只登记一条，可靠协议接受与 finally 仅结算一次成功", async () => {
		const settlement = vi.spyOn(
			managedTaskPromptDeliveryCoordinator,
			"settleManagedTaskPromptDeliveryWithoutBlocking",
		);
		const { service, connection, turn } = await startAwaitingUserSession({
			managedDeliveryWorkspaceId: MANAGED_DELIVERY_WORKSPACE_ID,
			initialPromptText: "正常首发",
		});
		try {
			await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
			expect(await readManagedInitialPromptEntry()).toMatchObject({ deliveryState: "handed_to_transport" });
			notify({ sessionUpdate: "tool_call", toolCallId: "managed-startup-tool", title: "处理首发" });
			turn.resolve({ stopReason: "end_turn" });
			await vi.waitFor(async () =>
				expect(await readManagedInitialPromptEntry()).toMatchObject({
					deliveryState: "settled_delivered",
					managedDelivery: { terminalDeliveryReceipt: { status: "delivered_and_submit_confirmed", reason: null } },
				}),
			);
			expect(settlement).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
				status: "delivered_and_submit_confirmed",
				reason: null,
			});
			expect(
				(await readWorkspaceQueuedTaskPromptDeliverySnapshot(MANAGED_DELIVERY_WORKSPACE_ID)).entriesByTaskId[
					TASK_ID
				],
			).toHaveLength(1);
		} finally {
			service.disposeAllTaskSessions();
		}
	});

	it.each(["external_observer", "programmatic_idempotency_key"] as const)(
		"已有 %s 的消息保留外部登记归属，不额外登记首发",
		async (externalRegistrationOwner) => {
			const { service, connection } = await startAwaitingUserSession({
				managedDeliveryWorkspaceId: MANAGED_DELIVERY_WORKSPACE_ID,
			});
			try {
				const onAcceptance = externalRegistrationOwner === "external_observer" ? vi.fn() : undefined;
				await service.sendTaskSessionInput(
					TASK_ID,
					"外部已登记的消息",
					undefined,
					onAcceptance,
					externalRegistrationOwner === "programmatic_idempotency_key" ? "external-registration-key" : undefined,
				);
				expect(connection.prompt).toHaveBeenCalledOnce();
				notify({ sessionUpdate: "tool_call", toolCallId: "external-registration-tool", title: "处理外部消息" });
				if (onAcceptance) expect(onAcceptance).toHaveBeenCalledExactlyOnceWith(true);
				expect(await readManagedInitialPromptEntry()).toBeUndefined();
			} finally {
				service.disposeAllTaskSessions();
			}
		},
	);

	it("持久交接 hold 解除后，活会话重发同一接受事实而不刷新活动时间", async () => {
		const { service } = await startAwaitingUserSession();
		const metadata = {
			workspaceTaskId: TASK_ID,
			taskConversationSessionRole: "main" as const,
			taskConversationSessionContextSource: "main" as const,
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
			taskAutomationSuspendedForMainSessionHandover: true,
		};
		service.applyTaskConversationSessionMetadata(TASK_ID, metadata);
		await service.sendTaskSessionInput(TASK_ID, "真正继续新主会话");
		notify({ sessionUpdate: "tool_call", toolCallId: "first-active-tool", title: "真实处理" });
		const accepted = service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance;
		const activity = service.getSummary(TASK_ID)?.lastEffectiveAgentConversationActivityObservation;
		const emitted = vi.fn();
		service.onSummary(emitted);
		service.applyTaskConversationSessionMetadata(TASK_ID, {
			...metadata,
			taskAutomationSuspendedForMainSessionHandover: false,
		});
		expect(emitted).toHaveBeenCalledOnce();
		expect(emitted.mock.calls[0][0]).toMatchObject({
			agentConversationPromptSubmissionAcceptance: accepted,
			taskConversationSessionMetadata: { taskAutomationSuspendedForMainSessionHandover: false },
		});
		expect(service.getSummary(TASK_ID)?.lastEffectiveAgentConversationActivityObservation).toEqual(activity);
	});
	it("取消旧请求的 await 空档继续拒绝新提交，防旧取消结果覆盖新回合", async () => {
		const { service, connection } = await startAwaitingUserSession();
		await service.sendTaskSessionInput(TASK_ID, "旧请求");
		let completeCancellation!: () => void;
		vi.mocked(connection.cancel).mockReturnValueOnce(
			new Promise<void>((resolve) => {
				completeCancellation = resolve;
			}),
		);
		const cancellation = service.cancelTaskTurn(TASK_ID);
		try {
			await expect(service.sendTaskSessionInput(TASK_ID, "取消中的新请求")).rejects.toThrow("正在处理");
		} finally {
			completeCancellation();
			await cancellation;
		}
	});
	it.each(["cancelTaskTurn", "abortTaskSession"] as const)(
		"%s 的通知返回后仍等旧 prompt 真正结算，并保留同 key 的取消结果",
		async (cancelMethod) => {
			vi.useFakeTimers();
			const { service, connection, listener, turn } = await startAwaitingUserSession();
			const oldAcceptanceOutcome = vi.fn();
			await service.sendTaskSessionInput(TASK_ID, "旧请求", undefined, oldAcceptanceOutcome, "old-request-key");
			await service[cancelMethod](TASK_ID);
			const repeatedCancelledOutcome = vi.fn();
			await service.sendTaskSessionInput(TASK_ID, "旧请求", undefined, repeatedCancelledOutcome, "old-request-key");
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "旧请求迟到的输出" } });
			expect(oldAcceptanceOutcome).toHaveBeenCalledExactlyOnceWith(false);
			expect(repeatedCancelledOutcome).toHaveBeenCalledExactlyOnceWith(false);
			expect(listener).not.toHaveBeenCalled();
			expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance).toMatchObject({
				status: "unconfirmed",
				eventId: "old-request-key",
			});
			await expect(service.sendTaskSessionInput(TASK_ID, "新请求")).rejects.toThrow("正在处理");
			await vi.advanceTimersByTimeAsync(60_000);
			await expect(service.sendTaskSessionInput(TASK_ID, "静默后仍不能重发")).rejects.toThrow("正在处理");
			expect(connection.prompt).toHaveBeenCalledTimes(1);

			turn.resolve({ stopReason: "end_turn" });
			await Promise.resolve();
			await Promise.resolve();
			expect(listener).not.toHaveBeenCalled();
			expect(service.getSummary(TASK_ID)?.lastAgentConversationUserHandoffObservation).toBeUndefined();
			await service.sendTaskSessionInput(TASK_ID, "旧请求", undefined, undefined, "old-request-key");
			expect(connection.prompt).toHaveBeenCalledTimes(1);

			const nextTurn = deferredPrompt();
			vi.mocked(connection.prompt).mockReturnValueOnce(nextTurn.promise);
			const newAcceptanceOutcome = vi.fn();
			await service.sendTaskSessionInput(TASK_ID, "新请求", undefined, newAcceptanceOutcome, "new-request-key");
			expect(connection.prompt).toHaveBeenCalledTimes(2);
			expect(newAcceptanceOutcome).not.toHaveBeenCalled();
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "新请求的输出" } });
			expect(newAcceptanceOutcome).toHaveBeenCalledExactlyOnceWith(true);
			expect(listener).toHaveBeenCalledExactlyOnceWith(TASK_ID, "新请求");
			service.disposeAllTaskSessions();
		},
	);
	it.each(["stop", "connection_closed"] as const)(
		"取消通知不返回时，%s 可释放旧连接归属且不阻塞新连接",
		async (closeMethod) => {
			const { service, connection, listener, turn } = await startAwaitingUserSession();
			await service.sendTaskSessionInput(TASK_ID, "旧请求");
			let completeCancellation!: () => void;
			vi.mocked(connection.cancel).mockReturnValueOnce(
				new Promise<void>((resolve) => {
					completeCancellation = resolve;
				}),
			);
			const cancellation = service.cancelTaskTurn(TASK_ID);
			try {
				turn.resolve({ stopReason: "cancelled" });
				await Promise.resolve();
				await Promise.resolve();
				await expect(service.sendTaskSessionInput(TASK_ID, "取消通知仍在途")).rejects.toThrow("正在处理");
				if (closeMethod === "stop") await service.stopTaskSession(TASK_ID);
				else {
					runtime.state.connection = null;
					runtime.state.handlers?.onConnectionClosed(TASK_ID, {
						exitCode: 1,
						terminationSignal: null,
						closeIntent: "exited_on_its_own",
						stderrDiagnostics: "",
					});
				}
				const nextTurn = deferredPrompt();
				const nextConnection: AcpTaskConnection = {
					...connection,
					prompt: vi.fn(() => nextTurn.promise),
					cancel: vi.fn(async () => {}),
				};
				runtime.state.connectionForStart = nextConnection;
				await service.startTaskSession({
					taskId: TASK_ID,
					agentId: "omp",
					cwd: "/workspace/task",
					prompt: "",
					permissionMode: "ask_for_every_tool_use",
					priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
				});
				await service.sendTaskSessionInput(TASK_ID, "新连接的输入");
				expect(nextConnection.prompt).toHaveBeenCalledOnce();
				expect(listener).not.toHaveBeenCalled();
				completeCancellation();
				await cancellation;
				notify({ sessionUpdate: "tool_call", toolCallId: "new-connection-tool", title: "新连接处理输入" });
				expect(listener).toHaveBeenCalledExactlyOnceWith(TASK_ID, "新连接的输入");
			} finally {
				completeCancellation();
				await cancellation;
				service.disposeAllTaskSessions();
			}
		},
	);
	it("仅发出 prompt 和元数据更新保持待确认及用户回合", async () => {
		const { service, listener } = await startAwaitingUserSession();
		await service.sendTaskSessionInput(TASK_ID, "真正的新输入");
		notify({ sessionUpdate: "current_mode_update", currentModeId: "code" });
		expect(listener).not.toHaveBeenCalled();
		expect(service.getSummary(TASK_ID)).toMatchObject({
			turnOwner: "user",
			agentConversationPromptSubmissionAcceptance: { status: "pending" },
		});
		expect(service.getSummary(TASK_ID)?.lastEffectiveAgentConversationActivityObservation).toBeUndefined();
	});

	it("首个真实工具更新确认一次接受，session/load 重播不能确认", async () => {
		const { service, listener } = await startAwaitingUserSession();
		const acceptanceOutcome = vi.fn();
		await service.sendTaskSessionInput(TASK_ID, "执行工具", undefined, acceptanceOutcome);
		runtime.state.replaying = true;
		notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "历史输出" } });
		expect(listener).not.toHaveBeenCalled();
		expect(acceptanceOutcome).not.toHaveBeenCalled();
		runtime.state.replaying = false;
		notify({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "读取文件" });
		notify({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
		expect(listener).toHaveBeenCalledExactlyOnceWith(TASK_ID, "执行工具");
		expect(acceptanceOutcome).toHaveBeenCalledExactlyOnceWith(true);
		expect(service.getSummary(TASK_ID)).toMatchObject({
			turnOwner: "agent",
			agentConversationPromptSubmissionAcceptance: { status: "accepted", nativeSessionId: "native-session" },
		});
	});

	it("没有流式输出的成功最终响应也可证明接受", async () => {
		const { service, listener, turn } = await startAwaitingUserSession();
		await service.sendTaskSessionInput(TASK_ID, "无输出回合");
		const attemptedAtMs = service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.attemptedAtMs;
		expect(service.getSummary(TASK_ID)?.lastAgentConversationPromptCacheReferenceObservation).toBeUndefined();
		turn.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();
		expect(listener).toHaveBeenCalledExactlyOnceWith(TASK_ID, "无输出回合");
		expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted");
		expect(service.getSummary(TASK_ID)?.lastAgentConversationUserHandoffObservation).toBeDefined();
		expect(service.getSummary(TASK_ID)?.lastAgentConversationPromptCacheReferenceObservation).toEqual({
			observedAtMs: attemptedAtMs,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		});
	});

	it("prompt 被拒绝不能宣称已接受，也不能制造 Agent 回合", async () => {
		const { service, listener, turn } = await startAwaitingUserSession();
		await service.sendTaskSessionInput(TASK_ID, "会被拒绝的输入");
		turn.reject(new Error("provider rejected prompt"));
		await Promise.resolve();
		await Promise.resolve();
		expect(listener).not.toHaveBeenCalled();
		expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.status).toBe("unconfirmed");
		expect(service.getSummary(TASK_ID)?.agentResponseGenerationTurnSequence ?? 0).toBe(0);
	});

	it("有一个未完成请求时拒绝第二条，避免更新归因不明", async () => {
		const { service, connection } = await startAwaitingUserSession();
		await service.sendTaskSessionInput(TASK_ID, "第一条");
		await expect(service.sendTaskSessionInput(TASK_ID, "第二条")).rejects.toThrow("正在处理");
		expect(connection.prompt).toHaveBeenCalledTimes(1);
	});

	it("15 秒未确认只显示未知，不重发 prompt", async () => {
		vi.useFakeTimers();
		const { service, connection } = await startAwaitingUserSession();
		const acceptanceOutcome = vi.fn();
		await service.sendTaskSessionInput(TASK_ID, "慢接受", undefined, acceptanceOutcome, "stable-delivery-key");
		await vi.advanceTimersByTimeAsync(15_000);
		expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.status).toBe("unconfirmed");
		expect(connection.prompt).toHaveBeenCalledTimes(1);
		expect(acceptanceOutcome).toHaveBeenCalledExactlyOnceWith(false);
		const repeatedUnknownOutcome = vi.fn();
		await service.sendTaskSessionInput(TASK_ID, "慢接受", undefined, repeatedUnknownOutcome, "stable-delivery-key");
		expect(repeatedUnknownOutcome).toHaveBeenCalledExactlyOnceWith(false);
		expect(connection.prompt).toHaveBeenCalledTimes(1);
		notify({ sessionUpdate: "tool_call", toolCallId: "late-tool", title: "迟到的可靠接受证明" });
		expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted");
		expect(acceptanceOutcome).toHaveBeenCalledTimes(1);
		const repeatedAcceptedOutcome = vi.fn();
		await service.sendTaskSessionInput(TASK_ID, "慢接受", undefined, repeatedAcceptedOutcome, "stable-delivery-key");
		expect(repeatedAcceptedOutcome).toHaveBeenCalledExactlyOnceWith(true);
		expect(connection.prompt).toHaveBeenCalledTimes(1);
		service.disposeAllTaskSessions();
	});

	it("停止之后才返回的旧成功响应不得确认新 incarnation", async () => {
		const { service, listener, turn } = await startAwaitingUserSession();
		await service.sendTaskSessionInput(TASK_ID, "旧请求");
		await service.stopTaskSession(TASK_ID);
		turn.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();
		expect(listener).not.toHaveBeenCalled();
		expect(service.getSummary(TASK_ID)?.turnOwner).toBe("user");
		expect(service.getSummary(TASK_ID)?.agentConversationPromptSubmissionAcceptance?.status).not.toBe("accepted");
	});
});

it("ACP 实际发送正文只带一份任务角色与一份需求", async () => {
	const { service, connection, turn } = await startAwaitingUserSession({ initialPromptText: "ACP需求唯一哨兵" });
	try {
		await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
		const sent = JSON.stringify(vi.mocked(connection.prompt).mock.calls[0]);
		expect(sent.split("ACP需求唯一哨兵")).toHaveLength(2);
		expect(sent.split("# Kanban Task Workspace")).toHaveLength(2);
		expect(sent).not.toContain("rvf-land");
	} finally {
		turn.resolve({ stopReason: "end_turn" });
		service.disposeAllTaskSessions();
	}
});

it("passes both OMP system prompt flags before ACP starts and sends the user's startup text independently", async () => {
	await saveSystemPromptSetting({
		harness: "omp",
		layer: "nativeBase",
		expectedValue: null,
		value: "Native base override",
	});
	await saveSystemPromptSetting({
		harness: "omp",
		layer: "extraAppend",
		expectedValue: null,
		value: "Extra instructions",
	});
	const { connection, service, turn } = await startAwaitingUserSession({ initialPromptText: "User startup prompt" });
	try {
		const args = runtime.state.startInput?.systemPromptArguments ?? [];
		expect(args[0]).toBe("--system-prompt");
		expect(await readFile(args[1] ?? "", "utf8")).toBe("Native base override");
		expect(args[2]).toBe("--append-system-prompt");
		expect(await readFile(args[3] ?? "", "utf8")).toContain("Extra instructions");
		await vi.waitFor(() =>
			expect(connection.prompt).toHaveBeenCalledWith([{ type: "text", text: "User startup prompt" }]),
		);
		expect(service.getSummary(TASK_ID)?.sessionSystemPromptSnapshot?.base).toMatchObject({
			status: "handed_to_harness",
			source: "--system-prompt",
			text: "Native base override",
		});
	} finally {
		turn.resolve({ stopReason: "end_turn" });
		service.disposeAllTaskSessions();
	}
});
