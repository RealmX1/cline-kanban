import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	AcpClientConnectionRuntime,
	type AcpConnectionRuntimeHandlers,
} from "../../../src/acp-client-session/acp-client-connection-runtime";
import type { AcpClientHandlers, AcpSessionNotification } from "../../../src/acp-client-session/acp-protocol-boundary";

const connectionMocks = vi.hoisted(() => ({ spawn: vi.fn(), connect: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: connectionMocks.spawn }));
vi.mock("../../../src/terminal/command-discovery", () => ({ isBinaryAvailableOnPath: () => true }));
vi.mock("../../../src/acp-client-session/acp-protocol-boundary", async (importOriginal) => ({
	...(await importOriginal()),
	connectKanbanAcpClient: connectionMocks.connect,
	createAcpNdJsonStreamOverChildProcessStdio: vi.fn(),
}));

function deferredResponse() {
	let resolve!: (value: object) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<object>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

function prepareConnection(spawnError?: Error) {
	const loadResponse = deferredResponse();
	const loadStarted = deferredResponse();
	const child = Object.assign(new EventEmitter(), {
		stderr: new PassThrough(),
		kill: vi.fn(),
		pid: spawnError ? undefined : 0,
	});
	const connection = {
		close: vi.fn(),
		agent: {
			request: vi.fn(async (method: string) => {
				if (method === "session/load") {
					loadStarted.resolve({});
					return loadResponse.promise;
				}
				if (method === "session/set_mode") throw new Error("plan mode rejected");
				return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			}),
		},
	};
	let handlers!: AcpClientHandlers;
	connectionMocks.spawn.mockImplementationOnce(() => {
		queueMicrotask(() => (spawnError ? child.emit("error", spawnError) : child.emit("spawn")));
		return child;
	});
	connectionMocks.connect.mockImplementationOnce((_stream: unknown, callbacks: AcpClientHandlers) => {
		handlers = callbacks;
		return connection;
	});
	return { loadResponse, loadStarted, child, connection, handlers: () => handlers };
}

function createRuntime() {
	const onSessionUpdate = vi.fn();
	const onConnectionClosed = vi.fn();
	const onPermissionRequest = vi.fn<AcpConnectionRuntimeHandlers["onPermissionRequest"]>(async () => ({
		outcome: { outcome: "cancelled" as const },
	}));
	const onElicitationRequest = vi.fn<AcpConnectionRuntimeHandlers["onElicitationRequest"]>(async () => ({
		action: "cancel" as const,
	}));
	const runtime = new AcpClientConnectionRuntime({
		onSessionUpdate,
		onPermissionRequest,
		onElicitationRequest,
		onConnectionClosed,
	});
	return { runtime, onSessionUpdate, onPermissionRequest, onElicitationRequest, onConnectionClosed };
}

const resumeInput = {
	agentId: "omp" as const,
	cwd: "/acp-test-workspace",
	permissionMode: "ask_for_every_tool_use" as const,
	priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
	observedAgentNativeSessionId: "shared-native-session",
	isRuntimeSessionIncarnationCurrent: () => true,
};
const notification: AcpSessionNotification = {
	sessionId: resumeInput.observedAgentNativeSessionId,
	update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
};

beforeEach(() => vi.clearAllMocks());

describe("ACP 原生会话映射的连接所有权", () => {
	it("预检后启动失败时保留系统错误，不发握手并清理连接", async () => {
		const { runtime } = createRuntime();
		const failed = prepareConnection(new Error("spawn omp ENOENT"));
		await expect(runtime.startTaskConnection({ ...resumeInput, taskId: "missing" })).rejects.toThrow(
			"spawn omp ENOENT",
		);
		expect(failed.connection.agent.request).not.toHaveBeenCalled();
		expect(failed.connection.close).toHaveBeenCalledOnce();
		expect(runtime.getConnection("missing")).toBeNull();
	});

	it("启动后进程错误进入诊断，实际退出时才删除连接", async () => {
		const { runtime, onConnectionClosed } = createRuntime();
		const pending = prepareConnection();
		pending.loadResponse.resolve({});
		const connection = await runtime.startTaskConnection({ ...resumeInput, taskId: "live" });
		pending.child.emit("error", new Error("kill EPERM"));
		expect(runtime.getConnection("live")).toBe(connection);
		expect(onConnectionClosed).not.toHaveBeenCalled();
		pending.child.emit("exit", 1, null);
		expect(onConnectionClosed).toHaveBeenCalledWith(
			"live",
			expect.objectContaining({
				stderrDiagnostics: expect.stringContaining("kill EPERM"),
			}),
		);
		expect(runtime.getConnection("live")).toBeNull();
	});

	it("相同原生 ID 的重播各归本任务；旧 load 失败不移除新连接的映射", async () => {
		const { runtime, onSessionUpdate, onPermissionRequest, onElicitationRequest } = createRuntime();
		const older = prepareConnection();
		const olderStart = runtime.startTaskConnection({ ...resumeInput, taskId: "older-task" });
		const olderFailure = expect(olderStart).rejects.toThrow("load failed");
		await older.loadStarted.promise;
		const newer = prepareConnection();
		const newerStart = runtime.startTaskConnection({ ...resumeInput, taskId: "newer-task" });
		await newer.loadStarted.promise;
		newer.loadResponse.resolve({});
		await newerStart;
		older.handlers().handleSessionUpdate(notification);
		older.loadResponse.reject(new Error("load failed"));
		await olderFailure;
		expect(onSessionUpdate).toHaveBeenLastCalledWith("older-task", notification);
		newer.handlers().handleSessionUpdate(notification);
		expect(onSessionUpdate).toHaveBeenLastCalledWith("newer-task", notification);
		await newer.handlers().handlePermissionRequest({
			sessionId: notification.sessionId,
			options: [],
			toolCall: { toolCallId: "tool" },
		});
		expect(onPermissionRequest.mock.lastCall?.[0]).toBe("newer-task");
		await newer.handlers().handleElicitationRequest({
			sessionId: notification.sessionId,
			mode: "form",
			message: "批准计划",
			requestedSchema: { type: "object", properties: {} },
		});
		expect(onElicitationRequest.mock.lastCall?.[0]).toBe("newer-task");
	});

	it("load 成功后 plan mode 失败会撤销路由，迟到更新不会写回失败任务", async () => {
		const { runtime, onSessionUpdate } = createRuntime();
		const pending = prepareConnection();
		const startup = runtime.startTaskConnection({ ...resumeInput, taskId: "failed-task", startInPlanMode: true });
		const failure = expect(startup).rejects.toThrow("plan mode rejected");
		await pending.loadStarted.promise;
		pending.loadResponse.resolve({});
		await failure;
		pending.handlers().handleSessionUpdate(notification);
		expect(onSessionUpdate).not.toHaveBeenCalled();
		expect(runtime.getConnection("failed-task")).toBeNull();
		expect(pending.connection.close).toHaveBeenCalledOnce();
	});

	it("关闭共享原生 ID 的旧任务后，新任务仍能收到通知", async () => {
		const { runtime, onSessionUpdate } = createRuntime();
		const older = prepareConnection();
		const olderStart = runtime.startTaskConnection({ ...resumeInput, taskId: "older-task" });
		await older.loadStarted.promise;
		older.loadResponse.resolve({});
		const olderConnection = await olderStart;
		const newer = prepareConnection();
		const newerStart = runtime.startTaskConnection({ ...resumeInput, taskId: "newer-task" });
		await newer.loadStarted.promise;
		newer.loadResponse.resolve({});
		await newerStart;
		olderConnection.close();
		older.child.emit("exit", 0, null);
		newer.handlers().handleSessionUpdate(notification);
		expect(onSessionUpdate).toHaveBeenLastCalledWith("newer-task", notification);
	});

	it("启动取消与旧连接迟到关闭均不会移除同任务的新连接", async () => {
		const { runtime, onSessionUpdate } = createRuntime();
		let olderIncarnationCurrent = true;
		const older = prepareConnection();
		const olderStart = runtime.startTaskConnection({
			...resumeInput,
			taskId: "task",
			isRuntimeSessionIncarnationCurrent: () => olderIncarnationCurrent,
		});
		const olderFailure = expect(olderStart).rejects.toThrow("stopped or superseded");
		await older.loadStarted.promise;
		olderIncarnationCurrent = false;
		const newer = prepareConnection();
		const newerStart = runtime.startTaskConnection({ ...resumeInput, taskId: "task" });
		await newer.loadStarted.promise;
		newer.loadResponse.resolve({});
		const newerConnection = await newerStart;
		older.loadResponse.resolve({});
		await olderFailure;
		older.child.emit("exit", 0, null);
		older.handlers().handleSessionUpdate(notification);
		newer.handlers().handleSessionUpdate(notification);
		expect(onSessionUpdate).toHaveBeenCalledExactlyOnceWith("task", notification);
		expect(runtime.getConnection("task")).toBe(newerConnection);
	});
	it("旧连接的重复 close 和迟到 exit 不影响同任务重新登记的连接", async () => {
		const { runtime, onSessionUpdate } = createRuntime();
		const older = prepareConnection();
		const olderStart = runtime.startTaskConnection({ ...resumeInput, taskId: "task" });
		await older.loadStarted.promise;
		older.loadResponse.resolve({});
		const olderConnection = await olderStart;
		olderConnection.close();
		const newer = prepareConnection();
		const newerStart = runtime.startTaskConnection({ ...resumeInput, taskId: "task" });
		await newer.loadStarted.promise;
		newer.loadResponse.resolve({});
		const newerConnection = await newerStart;
		olderConnection.close();
		older.child.emit("exit", 0, null);
		newer.handlers().handleSessionUpdate(notification);
		expect(onSessionUpdate).toHaveBeenCalledExactlyOnceWith("task", notification);
		expect(runtime.getConnection("task")).toBe(newerConnection);
		expect(newer.connection.close).not.toHaveBeenCalled();
	});
});

describe("ACP 协作 fork", () => {
	it.each(["exact-main", "", "--unsafe-child-id"])("拒绝无独立安全子身份的 fork 回执 %s", async (returnedId) => {
		const { runtime } = createRuntime();
		const fixture = prepareConnection();
		fixture.connection.agent.request.mockImplementation(async (method: string) =>
			method === "initialize"
				? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } }
				: { sessionId: returnedId },
		);
		await expect(
			runtime.startTaskConnection({
				...resumeInput,
				taskId: "fork-child",
				priorAgentConversationResumption: undefined,
				taskConversationSessionContextForkSourceNativeSessionId: "exact-main",
			}),
		).rejects.toThrow("独立的新会话 ID");
		expect(fixture.connection.agent.request.mock.calls.map(([method]) => method)).toEqual([
			"initialize",
			"session/fork",
		]);
		expect(runtime.getConnection("fork-child")).toBeNull();
	});

	it("握手后源身份已经变化时拒绝请求 fork，不创建空白替代会话", async () => {
		const { runtime } = createRuntime();
		const fixture = prepareConnection();
		fixture.connection.agent.request.mockResolvedValue({
			protocolVersion: 1,
			agentCapabilities: { sessionCapabilities: { fork: {} } },
		});
		await expect(
			runtime.startTaskConnection({
				...resumeInput,
				taskId: "fork-child",
				priorAgentConversationResumption: undefined,
				taskConversationSessionContextForkSourceNativeSessionId: "exact-main",
				revalidateTaskConversationSessionMainContextForkSource: async () => {
					throw new Error("源身份已变化");
				},
			}),
		).rejects.toThrow("源身份已变化");
		expect(fixture.connection.agent.request.mock.calls.map(([method]) => method)).toEqual(["initialize"]);
	});

	it.each([true, false])("按精确源身份 fork，能力声明=%s", async (supported) => {
		const { runtime } = createRuntime();
		const fixture = prepareConnection();
		fixture.connection.agent.request.mockImplementation(async (method: string) => {
			if (method === "initialize")
				return {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true, sessionCapabilities: supported ? { fork: {} } : {} },
				};
			if (method === "session/fork") return { sessionId: "forked-child" };
			return {};
		});
		const promise = runtime.startTaskConnection({
			...resumeInput,
			taskId: "fork-child",
			priorAgentConversationResumption: undefined,
			taskConversationSessionContextForkSourceNativeSessionId: "exact-main",
		});
		if (!supported) {
			await expect(promise).rejects.toThrow("fork");
			expect(fixture.connection.agent.request.mock.calls.map(([method]) => method)).toEqual(["initialize"]);
		} else {
			const connection = await promise;
			expect(connection.sessionId).toBe("forked-child");
			expect(fixture.connection.agent.request).toHaveBeenCalledWith("session/fork", {
				sessionId: "exact-main",
				cwd: resumeInput.cwd,
				mcpServers: [],
			});
			expect(fixture.connection.agent.request).toHaveBeenCalledWith("session/load", {
				sessionId: "forked-child",
				cwd: resumeInput.cwd,
				mcpServers: [],
			});
			expect(fixture.connection.agent.request.mock.calls.some(([method]) => method === "session/new")).toBe(false);
			connection.close();
		}
	});
	it("ACP 完成异步启动准备后才核验创建资格，Stop 时不 spawn", async () => {
		const { runtime } = createRuntime();
		let finishPreparation!: () => void;
		const preparation = new Promise<void>((resolve) => {
			finishPreparation = resolve;
		});
		let stopped = false;
		const beforeAgentProcessLaunch = vi.fn(async () => {
			if (stopped) throw new Error("用户已经 Stop");
		});
		const starting = runtime.startTaskConnection({
			...resumeInput,
			taskId: "guarded-task",
			revalidateExistingMainSessionHandoverTargetBeforeLaunch: () => preparation,
			beforeAgentProcessLaunch,
		});
		const rejected = expect(starting).rejects.toThrow("用户已经 Stop");
		expect(beforeAgentProcessLaunch).not.toHaveBeenCalled();
		stopped = true;
		finishPreparation();
		await rejected;
		expect(beforeAgentProcessLaunch).toHaveBeenCalledOnce();
		expect(connectionMocks.spawn).not.toHaveBeenCalled();
	});

	it("ACP 在 spawn 前准备失败时不持久化可能已启动标记", async () => {
		const { runtime } = createRuntime();
		const beforeAgentProcessLaunch = vi.fn(async () => undefined);
		await expect(
			runtime.startTaskConnection({
				...resumeInput,
				taskId: "preparation-failed",
				beforeAgentProcessLaunch,
				revalidateExistingMainSessionHandoverTargetBeforeLaunch: async () => {
					throw new Error("准备失败");
				},
			}),
		).rejects.toThrow("准备失败");
		expect(beforeAgentProcessLaunch).not.toHaveBeenCalled();
		expect(connectionMocks.spawn).not.toHaveBeenCalled();
	});
});
