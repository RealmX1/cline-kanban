import { realpathSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecordData, Request } from "../../../src/external-delegation/engine";
import { externalSessions } from "../../../src/task-conversation-sessions/external-sessions";
import { createTempDir } from "../../utilities/temp-dir";

const fake = vi.hoisted(() => ({
	entries: [] as RecordData[],
	stops: [] as string[],
	resume: vi.fn(),
	ensure: vi.fn(),
	cancel: vi.fn(),
	release: vi.fn(),
	launch: vi.fn(),
}));
vi.mock("../../../src/task-conversation-sessions/task-conversation-session-operation-store", () => ({
	createTaskConversationSessionOperationStore: () => ({
		read: async () => ({ explicitlyStoppedSessionIds: fake.stops }),
	}),
}));
vi.mock("../../../src/external-delegation/managed", () => ({ resumeManaged: fake.resume, ensureManaged: fake.ensure }));
vi.mock("../../../src/external-delegation/engine", () => ({
	list: (taskId: string, cwd?: string) => fake.entries.filter((r) => r.taskId === taskId && (!cwd || r.cwd === cwd)),
	cancel: fake.cancel,
	release: fake.release,
	preview: async (request: Request) => request,
	prepare: async (request: Request) => {
		const entry = { ...request, status: "running" as const, id: "run", history: [{ prompt: request.prompt }] };
		fake.entries.push(entry);
		return entry;
	},
	delegationId: () => "run",
	isPrepared: () => fake.entries[0]?.status === "running",
	executePrepared: async (
		_id: string,
		guard: () => Promise<void>,
		_prompt: string | undefined,
		started: () => void,
	) => {
		await guard();
		fake.launch();
		started();
		return fake.entries[0];
	},
}));
const directories: ReturnType<typeof createTempDir>[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) directory.cleanup();
	fake.entries.length = 0;
	fake.stops.length = 0;
	vi.clearAllMocks();
});
const request = {
	action: "create",
	key: "claim",
	taskId: "task",
	incarnation: 1,
	executionInstance: "ws-a",
	agent: "claude",
	prompt: "讨论",
	role: "by_the_way",
	context: "fresh",
	plan: false,
} as const;
function fixture() {
	const directory = createTempDir("external-session-owner-");
	directories.push(directory);
	const workspacePath = realpathSync(directory.path);
	const card = { id: "task", createdAt: 1, worktreeMode: "inplace", mainTaskConversationSessionId: "main" };
	const column = { id: "review", cards: [card] };
	const sessions: Record<string, unknown> = {};
	const context = {
		workspaceScope: { workspacePath, workspaceId: "project" },
		workspaceApi: { loadState: async () => ({ board: { columns: [column] }, sessions }) },
		taskCommandExecutionApi: { start: vi.fn() },
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
		},
	} as unknown as Parameters<typeof externalSessions>[0];
	const call = (input: Parameters<typeof externalSessions>[1]) => externalSessions(context, input, true, vi.fn());
	return { call, workspacePath, column, sessions, directory, context };
}
describe("远端原卡绑定", () => {
	it("inplace 的 fresh 无需主会话记录；Done 工作目录已回收仍可查历史，不可执行", async () => {
		const { call, workspacePath, column, directory } = fixture();
		await call(request);
		expect(fake.entries[0]?.cwd).toBe(workspacePath);
		expect(fake.launch).toHaveBeenCalledOnce();
		await call(request);
		expect(fake.launch).toHaveBeenCalledTimes(2);
		column.id = "trash";
		if (fake.entries[0]) fake.entries[0].cwd = "/old/canonical/path";
		directory.cleanup();
		directories.pop();
		await expect(call({ action: "list", taskId: "task", incarnation: 1 })).resolves.toMatchObject({
			records: [{ id: "run" }],
		});
		await expect(call(request)).rejects.toThrow("已结案");
		await expect(call({ action: "list", taskId: "task", incarnation: 2 })).rejects.toThrow("换代");
	});
	it("不相关主会话 Stop 不误杀独立只读讨论，全卡 Stop 仍禁止执行", async () => {
		const { call, sessions } = fixture();
		sessions.side = {
			taskConversationSessionMetadata: { workspaceTaskId: "task", taskConversationSessionRole: "by_the_way" },
		};
		fake.stops.push("main");
		const input = { ...request, creator: "side", role: "task_collaborator" as const };
		await call(input);
		expect(fake.entries[0]?.access).toBe("discussion");
		fake.stops.push("task");
		await expect(call(input)).rejects.toThrow("已停止");
	});
	it("按次续接交回任务托管", async () => {
		const { call } = fixture();
		await call(request);
		const entry = fake.entries[0];
		if (!entry) throw Error("缺少记录");
		Object.assign(entry, { access: "read", nativeId: "original", status: "completed" });
		await call({ action: "continue", taskId: "task", id: "run", prompt: "复查" });
		expect(fake.resume).toHaveBeenCalledWith(entry, "复查", expect.any(Function), expect.any(Function));
	});
});
it("只读调用者不可取消可写执行或释放快照，原设备本人可释放按次终态记录", async () => {
	const { call, context, sessions } = fixture();
	await call(request);
	const entry = fake.entries[0];
	if (!entry) throw Error("缺少记录");
	Object.assign(entry, { access: "isolated-write", nativeId: "original" });
	sessions.reader = {
		taskId: "reader",
		agentId: "codex",
		taskConversationSessionMetadata: { workspaceTaskId: "task", taskConversationSessionRole: "by_the_way" },
	};
	const reader = {
		...context,
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: {
				cliActorClaimsRequestHeaderStatus: "present",
				claims: {
					claimedEnvironmentVariableValuesByName: {
						KANBAN_TASK_ID: "task",
						KANBAN_TASK_CONVERSATION_SESSION_ID: "reader",
					},
				},
			},
		},
	} as unknown as typeof context;
	const selected = { taskId: "task", id: "run" };
	await expect(externalSessions(reader, { action: "cancel", ...selected }, false, vi.fn())).rejects.toThrow("只读");
	await expect(call({ action: "release", ...selected })).rejects.toThrow("已结束");
	entry.status = "completed";
	await expect(externalSessions(reader, { action: "release", ...selected }, false, vi.fn())).rejects.toThrow("只读");
	await expect(externalSessions(context, { action: "release", ...selected }, false, vi.fn())).rejects.toThrow(
		"需要本人",
	);
	expect(fake.cancel).not.toHaveBeenCalled();
	expect(fake.release).not.toHaveBeenCalled();
	await call({ action: "release", ...selected });
	expect(fake.release).toHaveBeenCalledWith("run");
});
it("托管续接仅重试同一待接管回合，不重复追加消息", async () => {
	const { call } = fixture();
	await call(request);
	const entry = fake.entries[0];
	if (!entry) throw Error("缺少记录");
	Object.assign(entry, { access: "read", nativeId: "original" });
	entry.history.push({ prompt: "复查" });
	await expect(call({ action: "continue", taskId: "task", id: "run", prompt: "其他" })).rejects.toThrow("待接管");
	await call({ action: "continue", taskId: "task", id: "run", prompt: "复查" });
	expect(fake.resume).not.toHaveBeenCalled();
	expect(fake.ensure).toHaveBeenCalledWith(entry, expect.any(Function));
});
