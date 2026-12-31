import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());

vi.mock(
	"../../../src/agent-session-history/codex-native-conversation-transcript-location-for-resume",
	async (importOriginal) => ({
		...(await importOriginal()),
		inspectCodexNativeConversationTranscriptBeforeResume: vi.fn(async () => ({
			persistedTranscriptPath: "/isolated-codex-session/recorded-native-session.jsonl",
		})),
	}),
);

vi.mock("../../../src/terminal/agent-session-adapters.js", () => ({
	prepareAgentLaunch: prepareAgentLaunchMock,
}));

vi.mock("../../../src/terminal/pty-session.js", () => ({
	PtySession: {
		spawn: ptySessionSpawnMock,
	},
}));

import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK } from "../../../src/terminal/task-session-auto-restart-policy";

interface MockSpawnRequest {
	onData?: (chunk: Buffer) => void;
	onExit?: (event: { exitCode: number | null; signal?: number }) => void;
}

function createMockPtySession(pid: number, request: MockSpawnRequest) {
	return {
		pid,
		write: vi.fn(),
		resize: vi.fn(),
		pause: vi.fn(),
		resume: vi.fn(),
		stop: vi.fn(),
		hasExited: vi.fn(() => false),
		wasInterrupted: vi.fn(() => false),
		triggerData: (chunk: string | Buffer) => {
			request.onData?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
		},
		triggerExit: (exitCode: number | null) => {
			request.onExit?.({ exitCode });
		},
	};
}

function startTaskSessionRequest() {
	return {
		taskId: "task-1",
		agentId: "claude" as const,
		binary: "claude",
		args: [],
		cwd: "/tmp/task-1",
		prompt: "Fix the bug",
	};
}

describe("auto-restart circuit breaker", () => {
	let spawnedSessions: Array<ReturnType<typeof createMockPtySession>>;

	beforeEach(() => {
		vi.useFakeTimers();
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args],
			env: {},
		}));
		spawnedSessions = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(100 + spawnedSessions.length, request);
			spawnedSessions.push(session);
			return session;
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// 每一代都在装载后立刻因信号退出 ⇒ 存活时长恒为 0，全部记作 fast exit（验证 5 轮退避与熔断曲线；
	// 启动期非零应用错误码如 exit 1 会直接首轮熔断，由独立回归用例覆盖）。
	async function crashNewestIncarnationAndSettleBackoff(backoffMs: number, exitCode = 137): Promise<void> {
		spawnedSessions[spawnedSessions.length - 1]?.triggerExit(exitCode);
		await vi.advanceTimersByTimeAsync(backoffMs);
	}

	it("单次参数深拷贝后沿用有界自动重试，下次手动重启清除", async () => {
		const manager = new TerminalSessionManager();
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		const additionalArguments = ["--cd", "/explicit-restart"];
		try {
			await manager.refreshTaskTerminal({
				...startTaskSessionRequest(),
				agentId: "codex",
				binary: "codex",
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
				additionalAgentStartupArgumentsForThisRestart: additionalArguments,
			});
			manager.applyAgentNativeConversationSessionIdentity("task-1", {
				sourceAgentId: "codex",
				nativeSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				transcriptPath: "/isolated-codex-session/recorded-native-session.jsonl",
				observedAt: Date.now(),
			});
			additionalArguments[1] = "/mutated-by-caller";
			await crashNewestIncarnationAndSettleBackoff(0);
			await vi.waitFor(() => expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(2));
			expect(prepareAgentLaunchMock.mock.calls.at(-1)?.[0].additionalAgentStartupArgumentsForThisRestart).toEqual([
				"--cd",
				"/explicit-restart",
			]);
			spawnedSessions.at(-1)?.triggerExit(0);
			await manager.refreshTaskTerminal({
				...startTaskSessionRequest(),
				agentId: "codex",
				binary: "codex",
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			});
			expect(
				prepareAgentLaunchMock.mock.calls.at(-1)?.[0].additionalAgentStartupArgumentsForThisRestart,
			).toBeUndefined();
		} finally {
			manager.dispose();
		}
	});

	it("已知参数缺值在停止旧进程前报错", async () => {
		const manager = new TerminalSessionManager();
		try {
			await manager.startTaskSession(startTaskSessionRequest());
			await expect(
				manager.refreshTaskTerminal({
					...startTaskSessionRequest(),
					agentId: "codex",
					binary: "codex",
					additionalAgentStartupArgumentsForThisRestart: ["--cd"],
				}),
			).rejects.toThrow("缺少参数值");
			expect(spawnedSessions[0].stop).not.toHaveBeenCalled();
			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		} finally {
			manager.dispose();
		}
	});

	it("stretches each retry further apart and then stops on its own, leaving a visible reason", async () => {
		const manager = new TerminalSessionManager();
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		await manager.startTaskSession(startTaskSessionRequest());
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);

		// 旧限速器是「5 秒内最多 3 次」的滑动窗口：无退避、无总量上限，理论上能以 0.6 次/秒无限空转，
		// 而那个速率恰好覆盖当年那次故障的实测值。现在每一轮都被拉得更开，五轮之后彻底停手。
		for (const backoffMs of [0, 1_000, 2_000, 4_000, 8_000]) {
			await crashNewestIncarnationAndSettleBackoff(backoffMs);
		}
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(
			1 + MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK,
		);

		// 第 6 次连续秒退 ⇒ 熔断。再怎么等都不会有新的 spawn。
		await crashNewestIncarnationAndSettleBackoff(60_000);
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(
			1 + MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK,
		);
		// 熔断必须是用户看得见的终态，否则表现就是「任务莫名其妙不动了」。
		expect(manager.getSummary("task-1")?.warningMessage).toContain("已停止自动重启");
	});

	it("lets a human start clear the circuit break that no automatic path can clear", async () => {
		const manager = new TerminalSessionManager();
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		await manager.startTaskSession(startTaskSessionRequest());
		for (const backoffMs of [0, 1_000, 2_000, 4_000, 8_000, 60_000]) {
			await crashNewestIncarnationAndSettleBackoff(backoffMs);
		}
		const spawnCountWhileCircuitBroken = ptySessionSpawnMock.mock.calls.length;

		// 前端的自动续跑**不算**人干预：若它能清账，「反复自动续跑」这种成环形态就永远熔断不了。
		await manager.startTaskSession(startTaskSessionRequest(), "stale_session_client_auto_resume");
		await crashNewestIncarnationAndSettleBackoff(60_000);
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(spawnCountWhileCircuitBroken + 1);

		// 人点的刷新才清账：熔断态挂在内存里、entries 又从不回收，解不开就得重启整个进程。
		await manager.startTaskSession(startTaskSessionRequest(), "refresh_task_terminal");
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(spawnCountWhileCircuitBroken + 2);
		await crashNewestIncarnationAndSettleBackoff(0);
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(spawnCountWhileCircuitBroken + 3);
	});

	it("drops an auto-restart that is already in flight when the user stops the session", async () => {
		// 首次退避是 0ms，所以那一次自动重启**没有计时器**可掐：它已经在跑、正排队等启动闸门。
		// 而排队期间 entry.active 恰恰是 null，stopTaskSession 会在自己的空守卫处早退——
		// 只取消计时器的话，用户按了停止，会话照样被机器拉起来。
		const manager = new TerminalSessionManager();
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		await manager.startTaskSession(startTaskSessionRequest());
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);

		spawnedSessions[0]?.triggerExit(137);
		manager.stopTaskSession("task-1");
		await vi.advanceTimersByTimeAsync(60_000);

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
	});

	it.each([
		["Error: account/read failed: workspace routing discovery timed out", 1, "routing_timeout"],
		["Kanban 原生控制宿主失败：原生实时查询超时：thread/resume", 1, "resume_timeout"],
		["No conversation found with session ID: abc", 1, "session_missing"],
		["请解释 Error: workspace routing discovery timed out", 1, "startup_exit"],
		["Error: connection timed out\r\n新的输出", 1, "startup_exit"],
		["Error: connection timed out", 143, "process_exit"],
	] as const)("没有监听者的启动退出只采用本代末行，%s（退出码 %i）", async (line, code, kind) => {
		const manager = new TerminalSessionManager();
		try {
			const summary = await manager.startTaskSession(startTaskSessionRequest());
			spawnedSessions[0]?.triggerData(line.slice(0, 7));
			spawnedSessions[0]?.triggerData(`${line.slice(7)}\r\n`);
			const observedAtMs = Date.now();
			spawnedSessions[0]?.triggerExit(code);
			expect(manager.getSummary("task-1")?.interruptionEvidence).toEqual({
				kind,
				observedAtMs,
				runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId,
				turnSequence: summary.agentResponseGenerationTurnSequence ?? 0,
			});
		} finally {
			manager.dispose();
		}
	});

	it("没有启动缓冲的 PTY 在批处理清空后由本次退出屏幕补足具体原因", async () => {
		const manager = new TerminalSessionManager();
		try {
			await manager.startTaskSession({
				...startTaskSessionRequest(),
				agentId: "gemini",
				binary: "gemini",
				autoContinueOnConnectionDropEnabled: false,
			});
			spawnedSessions[0]?.triggerData("Error: connection timed out\r\n");
			await vi.advanceTimersByTimeAsync(1_000);
			const observedAtMs = Date.now();
			spawnedSessions[0]?.triggerExit(1);
			await vi.waitFor(() =>
				expect(manager.getSummary("task-1")?.interruptionEvidence).toMatchObject({
					kind: "connection_timeout",
					observedAtMs,
				}),
			);
		} finally {
			manager.dispose();
		}
	});

	it("同轮中断后收到非零退出仍保留最初的原因和时刻", async () => {
		const manager = new TerminalSessionManager();
		try {
			await manager.startTaskSession(startTaskSessionRequest());
			manager.transitionToReview("task-1", "hook", "interrupted");
			const before = manager.getSummary("task-1")?.interruptionEvidence;
			expect(before?.kind).toBe("user_interrupted");
			await vi.advanceTimersByTimeAsync(500);
			spawnedSessions[0]?.triggerExit(1);
			expect(manager.getSummary("task-1")?.interruptionEvidence).toEqual(before);
		} finally {
			manager.dispose();
		}
	});

	it("does not resurrect sessions after the runtime interrupts and stops every session", async () => {
		// markInterruptedAndStopAll 的两个调用方是 runtime 关停与 workspace 移除，之后 manager 就被丢弃。
		// 它此前既不设 suppress 闩也不作废在途重启，于是被它停掉的会话退出时会真的重启一条——
		// 一条挂在已被移除的 workspace 上、再没有任何人管的 PTY。
		const manager = new TerminalSessionManager();
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		await manager.startTaskSession(startTaskSessionRequest());

		manager.markInterruptedAndStopAll();
		spawnedSessions[0]?.triggerExit(1);
		await vi.advanceTimersByTimeAsync(60_000);

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
	});

	it("cancels a pending backoff when the user stops the session in the meantime", async () => {
		const manager = new TerminalSessionManager();
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		await manager.startTaskSession(startTaskSessionRequest());

		await crashNewestIncarnationAndSettleBackoff(0);
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(2);

		// 第二次秒退 ⇒ 退避 1 秒。退避在途时 entry.active 是 null（上一条已死、新的还没起），
		// 所以停止入口的取消动作必须排在它自己的「没有活会话就早退」之前，否则永远碰不到这个计时器。
		spawnedSessions[1]?.triggerExit(137);
		manager.stopTaskSession("task-1");
		await vi.advanceTimersByTimeAsync(60_000);

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(2);
	});

	it("cancels pending backoffs when the manager is disposed", async () => {
		const manager = new TerminalSessionManager();
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		await manager.startTaskSession(startTaskSessionRequest());
		await crashNewestIncarnationAndSettleBackoff(0);
		spawnedSessions[1]?.triggerExit(137);

		// manager 都要没了，几秒后再拉起一条会话只会留下一条没人管的 PTY。
		manager.dispose();
		await vi.advanceTimersByTimeAsync(60_000);

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(2);
	});

	it.each([
		[31_700, 19_900],
		[30_800, 11_300],
		[500, 31_000],
		[800, 60_000],
		[200, 32_000],
		[100, 0],
	])("路由错误 %i ms 后按原 ID 等十秒续接一次，再失败即停（第二代 %i ms，0 为手动停止）", async (first, second) => {
		const manager = new TerminalSessionManager();
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		try {
			manager.hydrateFromRecord({
				"task-1": {
					taskId: "task-1",
					state: "idle",
					agentId: "codex",
					workspacePath: "/tmp/task-1",
					pid: null,
					startedAt: Date.now() - 60_000,
					updatedAt: Date.now() - 60_000,
					lastOutputAt: null,
					reviewReason: null,
					exitCode: null,
					lastHookAt: null,
					latestHookActivity: null,
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
						transcriptPath: "/isolated-codex-session/recorded-native-session.jsonl",
						observedAt: Date.now() - 60_000,
					},
				},
			});
			await manager.startTaskSession({
				...startTaskSessionRequest(),
				agentId: "codex",
				binary: "codex",
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "explicit_task_main_agent_session_resume" },
			});
			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(first);
			spawnedSessions[0]?.triggerData(
				"Kanban 原生控制宿主失败：account/read failed: workspace routing discovery timed out (code -32603)\r\n",
			);
			spawnedSessions[0]?.triggerExit(1);
			expect(manager.getSummary("task-1")?.interruptionEvidence?.kind).toBe("routing_timeout");
			await vi.advanceTimersByTimeAsync(9999);
			expect(spawnedSessions).toHaveLength(1);
			if (!second) {
				manager.stopTaskSession("task-1");
				await vi.advanceTimersByTimeAsync(60000);
				expect(spawnedSessions).toHaveLength(1);
				return;
			}
			await vi.advanceTimersByTimeAsync(1);
			expect(spawnedSessions).toHaveLength(2);
			expect(prepareAgentLaunchMock.mock.calls[1]?.[0]).toMatchObject({
				prompt: "",
				images: undefined,
				startInPlanMode: undefined,
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				},
			});
			await vi.advanceTimersByTimeAsync(second);
			if (second === 32_000) {
				spawnedSessions[1]?.triggerData("Error: connection timed out\r\n");
				spawnedSessions[1]?.triggerExit(1);
				await vi.advanceTimersByTimeAsync(60_000);
				expect(spawnedSessions).toHaveLength(2);
				expect(manager.getSummary("task-1")?.interruptionEvidence?.kind).toBe("connection_timeout");
				expect(manager.getSummary("task-1")?.warningMessage).toContain("已停止自动重启");
				return;
			}
			if (second === 60_000) {
				spawnedSessions[1]?.triggerExit(137);
				await vi.advanceTimersByTimeAsync(1000);
				expect(manager.getSummary("task-1")?.warningMessage ?? "").not.toContain("路由");
				expect(manager.getSummary("task-1")?.interruptionEvidence?.kind).not.toBe("routing_failed");
				return;
			}
			const failure =
				"Error: account/read failed: account/read failed: workspace routing discovery failed (code -32603)";
			spawnedSessions[1]?.triggerData(`${failure}\r\n`);
			spawnedSessions[1]?.triggerExit(1);
			await vi.advanceTimersByTimeAsync(60000);
			expect(spawnedSessions).toHaveLength(2);
			expect(manager.getSummary("task-1")?.interruptionEvidence?.kind).toBe("routing_failed");
			expect(manager.getSummary("task-1")?.warningMessage).toContain(failure);
		} finally {
			manager.dispose();
		}
	});
	it("无原生 ID 的路由失败超过 30 秒仍不自动续接", async () => {
		const manager = new TerminalSessionManager();
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		try {
			await manager.startTaskSession({ ...startTaskSessionRequest(), agentId: "codex", binary: "codex" });
			await vi.advanceTimersByTimeAsync(31700);
			spawnedSessions[0]?.triggerData("Error: account/read failed: workspace routing discovery failed\r\n");
			spawnedSessions[0]?.triggerExit(1);
			await vi.advanceTimersByTimeAsync(60000);
			expect(spawnedSessions).toHaveLength(1);
			expect(manager.getSummary("task-1")?.warningMessage).toContain("已停止自动重启");
		} finally {
			manager.dispose();
		}
	});
	it("会话启动后立即以非零错误码退出时立即停止自动重启，保留终端报错不闪烁，仍允许人工刷新重试", async () => {
		const manager = new TerminalSessionManager();
		const outputs: string[] = [];
		manager.attach("task-1", {
			onState: vi.fn(),
			onOutput: (chunk) => outputs.push(chunk.toString("utf8")),
			onExit: vi.fn(),
		});
		try {
			// 先将原生会话 ID 记在旧一代摘要上（模拟 dbe09 续接已有对话时在启动期即崩溃，本代未产生新进展）。
			manager.hydrateFromRecord({
				"task-1": {
					taskId: "task-1",
					state: "idle",
					agentId: "codex",
					workspacePath: "/tmp/task-1",
					pid: null,
					startedAt: Date.now() - 60_000,
					updatedAt: Date.now() - 60_000,
					lastOutputAt: null,
					reviewReason: null,
					exitCode: null,
					lastHookAt: null,
					latestHookActivity: null,
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
						transcriptPath: "/isolated-codex-session/recorded-native-session.jsonl",
						observedAt: Date.now() - 60_000,
					},
				},
			});
			await manager.startTaskSession({
				...startTaskSessionRequest(),
				agentId: "codex",
				binary: "codex",
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "explicit_task_main_agent_session_resume" },
			});
			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);

			// 即使本代启动期 SessionStart hook 再次复述原有原生会话 ID，也不算本代已建立有效进展，
			// 随后的启动期应用错误退出仍必须立即熔断，不得以 0ms 退避重启闪烁。
			manager.applyAgentNativeConversationSessionIdentity("task-1", {
				sourceAgentId: "codex",
				nativeSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				transcriptPath: "/isolated-codex-session/recorded-native-session.jsonl",
				observedAt: Date.now() + 100,
			});

			const errorLine = "Error: account/read failed: invalid configuration";
			spawnedSessions[0]?.triggerData(`${errorLine}\r\n`);
			await vi.advanceTimersByTimeAsync(5_000);
			const exitAt = Date.now();
			spawnedSessions[0]?.triggerExit(1);
			await vi.advanceTimersByTimeAsync(60_000);

			// 启动即报错退出不得自动拉起第二代，也不会输出「终端会话已重新启动」覆盖现场。
			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
			expect(outputs.join("")).not.toContain("终端会话已重新启动");
			const warning = manager.getSummary("task-1")?.warningMessage ?? "";
			expect(warning).toContain("启动后立即异常退出（退出码 1）");
			expect(warning).toContain("已停止自动重启");
			expect(warning).toContain(errorLine);
			expect(manager.getSummary("task-1")?.interruptionEvidence).toMatchObject({
				kind: "startup_exit",
				observedAtMs: exitAt,
			});

			const restoreSnapshot = await manager.getRestoreSnapshot("task-1");
			expect(restoreSnapshot?.snapshot).toContain(errorLine);
			expect(restoreSnapshot?.snapshot).toContain("已停止自动重启");

			// 人工刷新终端仍可重新尝试启动。
			await manager.refreshTaskTerminal({
				...startTaskSessionRequest(),
				agentId: "codex",
				binary: "codex",
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			});
			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(2);
			expect(manager.getSummary("task-1")?.interruptionEvidence ?? null).toBeNull();
		} finally {
			manager.dispose();
		}
	});

	it("Antigravity 缺少原生会话 ID 被拒绝续接时：已退出会话写持久化观测并区分主/侧会话文案；活会话刷新不误写且拿到 ID 后自动清理", async () => {
		const manager = new TerminalSessionManager();
		try {
			await expect(
				manager.startTaskSession({
					taskId: "task-agy-no-id",
					agentId: "antigravity",
					binary: "agy",
					args: [],
					cwd: "/tmp/task-agy-no-id",
					prompt: "",
					priorAgentConversationResumption: { resumptionCause: "explicit_task_main_agent_session_resume" },
				}),
			).rejects.toThrow("无法续接 Antigravity");

			const primarySummary = manager.getSummary("task-agy-no-id");
			expect(primarySummary?.warningMessage).toContain("--discard-prior-conversation");
			expect(primarySummary?.warningMessage).toContain("用原 prompt 全新开局");
			expect(primarySummary?.warningMessage).not.toContain("从既有 Antigravity 对话迁入");
			expect(primarySummary?.agentNativeConversationPersistenceObservation).toMatchObject({
				persistenceStatus: "conversation_never_established_in_agent_native_store",
				nativeSessionId: null,
				workingDirectoryPath: "/tmp/task-agy-no-id",
			});

			// 后续拿到有效原生会话 ID 时必须自动清除残留的「对话从未建立」观测。
			manager.applyAgentNativeConversationSessionIdentity("task-agy-no-id", {
				sourceAgentId: "antigravity",
				nativeSessionId: "11111111-2222-4333-8444-555555555555",
				transcriptPath: "/tmp/transcript.jsonl",
				observedAt: Date.now(),
			});
			expect(manager.getSummary("task-agy-no-id")?.agentNativeConversationPersistenceObservation).toBeNull();

			// 侧会话 / 已交接主会话不提示 --discard-prior-conversation。
			await expect(
				manager.startTaskSession({
					taskId: "task-conversation-session-handed-over",
					workspaceTaskId: "task-77040",
					agentId: "antigravity",
					binary: "agy",
					args: [],
					cwd: "/tmp/task-77040",
					prompt: "",
					priorAgentConversationResumption: { resumptionCause: "explicit_task_main_agent_session_resume" },
				}),
			).rejects.toThrow("无法续接 Antigravity");

			const sideSummary = manager.getSummary("task-conversation-session-handed-over");
			expect(sideSummary?.warningMessage).not.toContain("--discard-prior-conversation");
			expect(sideSummary?.warningMessage).not.toContain("用原 prompt 全新开局");
			expect(sideSummary?.agentNativeConversationPersistenceObservation).toMatchObject({
				persistenceStatus: "conversation_never_established_in_agent_native_store",
				nativeSessionId: null,
			});

			// 仍在运行且尚未拿到原生 ID 的活会话被点刷新时，不误写 conversation_never_established 观测。
			await manager.startTaskSession({
				taskId: "task-agy-live",
				agentId: "antigravity",
				binary: "agy",
				args: [],
				cwd: "/tmp/task-agy-live",
				prompt: "initial prompt",
			});
			await expect(
				manager.refreshTaskTerminal({
					taskId: "task-agy-live",
					agentId: "antigravity",
					binary: "agy",
					args: [],
					cwd: "/tmp/task-agy-live",
					prompt: "",
					priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
				}),
			).rejects.toThrow("当前会话仍在运行");
			expect(manager.getSummary("task-agy-live")?.agentNativeConversationPersistenceObservation ?? null).toBeNull();
		} finally {
			manager.dispose();
		}
	});
});
