import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/terminal/agent-session-adapters.js", () => ({
	prepareAgentLaunch: prepareAgentLaunchMock,
}));

vi.mock("../../../src/terminal/pty-session.js", () => ({
	PtySession: {
		spawn: ptySessionSpawnMock,
	},
}));

import { TerminalSessionManager } from "../../../src/terminal/session-manager";

function createMockPtySession(pid: number) {
	return {
		pid,
		write: vi.fn(),
		resize: vi.fn(),
		pause: vi.fn(),
		resume: vi.fn(),
		stop: vi.fn(),
		hasExited: vi.fn(() => false),
		wasInterrupted: vi.fn(() => false),
	};
}

function startTaskSessionRequestFor(taskId: string) {
	return {
		taskId,
		agentId: "claude" as const,
		binary: "claude",
		args: [],
		cwd: `/tmp/${taskId}`,
		prompt: "Rewrite the resume path",
	};
}

// dd2db 2.1 注入回执：prepareAgentLaunch 只交出「会话成功启动后再提交」的回调；提交点只能是 spawn 成功、
// 新会话装进槽位之后——spawn 失败时注入根本没发生，账本只追加、记下了就删不掉。
describe("asserted relation injection receipt is committed only after the task session was spawned and installed", () => {
	const commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded = vi.fn();
	afterEach(() => vi.restoreAllMocks());

	beforeEach(() => {
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded.mockReset();
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args, "--append-system-prompt", "# Kanban Relations Of This Task"],
			env: {},
			commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded,
		}));
	});

	it("does not commit the receipt when the PTY spawn fails", async () => {
		ptySessionSpawnMock.mockImplementationOnce(() => {
			throw new Error("spawn exploded");
		});
		const manager = new TerminalSessionManager();
		manager.attach("b0002", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });

		await expect(manager.startTaskSession(startTaskSessionRequestFor("b0002"))).rejects.toThrow();

		expect(manager.getClaudeTaskLaunch("b0002")).toBeNull();
		expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(1);
		expect(commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded).not.toHaveBeenCalled();
	});

	it("Claude 服务端的启动证据只属于真实安装且尚未退出的进程", async () => {
		const session = createMockPtySession(100);
		ptySessionSpawnMock.mockReturnValueOnce(session);
		prepareAgentLaunchMock.mockResolvedValueOnce({
			binary: process.execPath,
			args: ["--model", "default", "--permission-mode", "acceptEdits"],
			env: {},
		});
		const manager = new TerminalSessionManager();
		manager.attach("b0002", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		await manager.startTaskSession(startTaskSessionRequestFor("b0002"));
		const bound = manager.getClaudeTaskLaunch("b0002");
		expect(bound?.launch.requestedMode).toBe("acceptEdits");
		expect(bound?.launch.binary).toBe(process.execPath);
		expect(await bound?.launch.executable).toBeTruthy();
		expect(bound?.summary).toEqual(manager.getSummary("b0002"));
		expect(bound?.summary.pid).toBe(100);
		session.hasExited.mockReturnValue(true);
		expect(manager.getClaudeTaskLaunch("b0002")).toBeNull();
	});

	it("commits the receipt exactly once per successful spawn, after the spawn", async () => {
		ptySessionSpawnMock.mockImplementation(() => createMockPtySession(100));
		const manager = new TerminalSessionManager();
		manager.attach("b0002", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });

		await manager.startTaskSession(startTaskSessionRequestFor("b0002"));

		expect(commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded).toHaveBeenCalledTimes(1);
		expect(ptySessionSpawnMock.mock.invocationCallOrder[0]).toBeLessThan(
			commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded.mock.invocationCallOrder[0] ?? 0,
		);
		expect(manager.getSummary("b0002")?.pid).toBe(100);
	});
	it.each(["异步准备", "启动门禁"])("创建提交在%s期间 Stop，取消后不创建进程", async (blockedStage) => {
		let finishBlockedStage!: () => void;
		const blocked = new Promise<void>((resolve) => {
			finishBlockedStage = resolve;
		});
		const stopDuringPreparation = blockedStage === "异步准备";
		if (stopDuringPreparation) {
			prepareAgentLaunchMock.mockImplementationOnce(async () => {
				await blocked;
				return { args: [], env: {} };
			});
		}
		ptySessionSpawnMock.mockImplementation(() => createMockPtySession(100));
		const manager = new TerminalSessionManager();
		const beforeAgentProcessLaunch = vi.fn(async () => {
			if (!stopDuringPreparation) await blocked;
		});
		const running = manager.startTaskSession({ ...startTaskSessionRequestFor("stop1"), beforeAgentProcessLaunch });
		await vi.waitFor(() =>
			expect(stopDuringPreparation ? prepareAgentLaunchMock : beforeAgentProcessLaunch).toHaveBeenCalled(),
		);
		manager.stopTaskSession("stop1");
		finishBlockedStage();
		await expect(running).resolves.toMatchObject({ pid: null, startedAt: null });
		expect(beforeAgentProcessLaunch).toHaveBeenCalledTimes(stopDuringPreparation ? 0 : 1);
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
	});

	it("准备失败不会越过启动标记；依赖恢复后门禁紧邻 spawn", async () => {
		const beforeAgentProcessLaunch = vi.fn(async () => undefined);
		prepareAgentLaunchMock.mockRejectedValueOnce(new Error("准备依赖暂不可用"));
		const manager = new TerminalSessionManager();
		const request = { ...startTaskSessionRequestFor("prep1"), beforeAgentProcessLaunch };
		await expect(manager.startTaskSession(request)).rejects.toThrow("准备依赖暂不可用");
		expect(beforeAgentProcessLaunch).not.toHaveBeenCalled();
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
		ptySessionSpawnMock.mockImplementation(() => createMockPtySession(100));
		await manager.startTaskSession(request);
		expect(beforeAgentProcessLaunch).toHaveBeenCalledOnce();
		expect(beforeAgentProcessLaunch.mock.invocationCallOrder[0]).toBeLessThan(
			ptySessionSpawnMock.mock.invocationCallOrder[0] ?? 0,
		);
	});
});
