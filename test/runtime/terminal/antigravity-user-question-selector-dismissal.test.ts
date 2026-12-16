import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPriorAgentConversationResumption } from "../../../src/core/prior-agent-conversation-resumption";
import { resolveSessionFacets } from "../../../src/core/session-activity";
import type * as TaskSessionStartDiagnosticsModule from "../../../src/diagnostics/task-session-start-diagnostics-logger";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import type {
	HostedTerminalPtyProcessSpawnRequest,
	TerminalPtyProcessHandle,
} from "../../../src/terminal/terminal-pty-process-handle";
import { waitForConditionWithinLoadSensitiveTwoTierDeadline } from "../../utilities/load-sensitive-wall-clock-two-tier-deadline";

vi.mock("../../../src/diagnostics/task-session-start-diagnostics-logger", async (importOriginal) => ({
	...(await importOriginal<typeof TaskSessionStartDiagnosticsModule>()),
	recordTaskSessionStartDiagnostic: vi.fn(async () => {}),
	measureTaskSessionStartupPhase: vi.fn(async <T>(_context: unknown, run: () => Promise<T>) => await run()),
}));

const NATIVE_SESSION_ID = "11111111-2222-4333-8444-555555555555";
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalLedgerRoot = process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT;
const managersToDispose: TerminalSessionManager[] = [];
const tempDirs: string[] = [];

function createIsolatedEnvironmentDir(prefix: string): { homeDir: string; cwd: string } {
	const rootDir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(rootDir);
	const homeDir = join(rootDir, "home");
	const cwd = join(rootDir, "repo");
	const ledgerDir = join(rootDir, "ledger");
	process.env.HOME = homeDir;
	process.env.USERPROFILE = homeDir;
	process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = ledgerDir;
	return { homeDir, cwd };
}

function createFakePtyEnvironment() {
	const spawned: Array<{
		request: HostedTerminalPtyProcessSpawnRequest;
		writes: string[];
		emitOutput: (text: string) => void;
		emitExit: (code?: number) => void;
		onWrite?: (chunk: string) => void;
	}> = [];
	const spawner = {
		spawnHostedTerminalPtyProcess: async (request: HostedTerminalPtyProcessSpawnRequest) => {
			await request.beforeAgentProcessLaunch?.();
			let exited = false;
			const record = {
				request,
				writes: [] as string[],
				onWrite: undefined as ((chunk: string) => void) | undefined,
				emitOutput: (text: string) => {
					request.onData(Buffer.from(text, "utf8"));
				},
				emitExit: (code = 0) => {
					if (exited) return;
					exited = true;
					request.onExit({ exitCode: code });
				},
			};
			spawned.push(record);
			const handle: TerminalPtyProcessHandle = {
				pid: 6100 + spawned.length,
				hasExited: () => exited,
				wasInterrupted: () => false,
				write: (data) => {
					const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
					record.writes.push(text);
					record.onWrite?.(text);
				},
				resize: () => {},
				pause: () => {},
				resume: () => {},
				stop: () => {
					record.emitExit(0);
				},
			};
			return handle;
		},
	};
	return { spawned, spawner };
}

function buildOscStatusTitle(
	incarnationId: string,
	state: "idle" | "tool_use" | "working" | "permission",
	backgroundWork = "0,0,0",
): string {
	return `\u001b]2;kanban-agy ${incarnationId} ${state} ${NATIVE_SESSION_ID} bg=${backgroundWork}\u0007`;
}

function renderBorderedComposerFrame(): string {
	const border = "─".repeat(80);
	return `\u001b[2J\u001b[1;1H${border}\r\n> ${" ".repeat(76)}\r\n${border}\r\nGemini | idle\u001b[2;3H`;
}

function renderSelectorModalFrame(): string {
	const border = "─".repeat(80);
	return `\u001b[2J\u001b[1;1H${border}\r\n> 1. 选项 A\r\n  2. 选项 B\r\n${border}\u001b[2;3H`;
}

afterEach(() => {
	for (const manager of managersToDispose.splice(0)) {
		manager.markInterruptedAndStopAll();
	}
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	if (originalUserProfile === undefined) delete process.env.USERPROFILE;
	else process.env.USERPROFILE = originalUserProfile;
	if (originalLedgerRoot === undefined) delete process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT;
	else process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = originalLedgerRoot;
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("Antigravity 活体提问选择器的 Esc 双信号退出、权限保护与跨恢复护栏", () => {
	it("停在 ask_question 选择器时绝不把 > 选项行误判为空框；发 Esc 后须同时满足 idle 与光标在边框输入框内才放行（含 bg > 0 场景）", async () => {
		const { cwd } = createIsolatedEnvironmentDir("agy-selector-dismiss-");
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		const summary = await manager.startTaskSession({
			taskId: "task-agy-selector",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "",
		});
		const pty = spawned[0];
		if (!pty) throw new Error("expected spawned pty");

		const incarnationId = summary.runtimeSessionIncarnationId;
		if (!incarnationId) throw new Error("expected incarnationId");
		pty.emitOutput(buildOscStatusTitle(incarnationId, "tool_use", "1,0,0"));
		pty.emitOutput(renderSelectorModalFrame());
		const reconciled = manager.reconcileAntigravityTranscriptTailStep("task-agy-selector", {
			runtimeSessionIncarnationId: incarnationId,
			nativeSessionId: NATIVE_SESSION_ID,
			tailStep: {
				highestStepIndex: 10,
				highestTurnProgressionStepIndex: 10,
				observedStepIndices: [10],
				pendingAskQuestion: {
					stepIndex: 10,
					toolCallIndex: 0,
					expectedAnswerStepIndex: 11,
					lastToolStepIndex: 11,
					observedAtMs: Date.now(),
				},
				observedAskQuestionLifecycleActivity: true,
			},
		});
		if (!reconciled) throw new Error("expected reconciled summary");
		expect(resolveSessionFacets(reconciled).userTurnKind).toBe("question");

		// 即使存在活跃后台任务 bg=1,0,0，收到 Esc 后标题回到 idle 且光标回到边框输入框内部也应清锚放行。
		pty.onWrite = (chunk) => {
			if (chunk === "\u001b") {
				setTimeout(() => {
					pty.emitOutput(buildOscStatusTitle(incarnationId, "idle", "1,0,0"));
					pty.emitOutput(renderBorderedComposerFrame());
				}, 20);
			}
		};

		const outcome =
			await manager.dismissAgentUserQuestionSelectorBeforeProgrammaticAnswerDelivery("task-agy-selector");
		expect(outcome).toBe("terminal_input_box_visible_after_escape_key");
		expect(pty.writes).toEqual(["\u001b"]);
		const summaryAfterDismiss = manager.getSummary("task-agy-selector");
		if (!summaryAfterDismiss) throw new Error("expected summary after dismiss");
		expect(resolveSessionFacets(summaryAfterDismiss).userTurnKind).not.toBe("question");
	});

	it("会话切入 permission 模态时，dismiss 立即中止且绝不误发 Esc", async () => {
		const { cwd } = createIsolatedEnvironmentDir("agy-selector-permission-");
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		const summary = await manager.startTaskSession({
			taskId: "task-agy-perm",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "",
		});
		const pty = spawned[0];
		if (!pty) throw new Error("expected spawned pty");
		const incarnationId = summary.runtimeSessionIncarnationId;
		if (!incarnationId) throw new Error("expected incarnationId");

		pty.emitOutput(buildOscStatusTitle(incarnationId, "permission"));
		const outcome = await manager.dismissAgentUserQuestionSelectorBeforeProgrammaticAnswerDelivery("task-agy-perm");
		expect(outcome).toBe("no_active_agent_terminal_session");
		expect(pty.writes).toEqual([]);
	});

	it("ask_question 锚点在场时，普通程序化提交不把 tool_use 视为就绪，直到退出选择器回到 idle 才写入", async (context) => {
		const { cwd } = createIsolatedEnvironmentDir("agy-anchor-guard-");
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		const summary = await manager.startTaskSession({
			taskId: "task-agy-guard",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "",
		});
		const pty = spawned[0];
		if (!pty) throw new Error("expected spawned pty");

		const incarnationId = summary.runtimeSessionIncarnationId;
		if (!incarnationId) throw new Error("expected incarnationId");
		pty.emitOutput(buildOscStatusTitle(incarnationId, "tool_use"));
		pty.emitOutput(renderSelectorModalFrame());
		manager.reconcileAntigravityTranscriptTailStep("task-agy-guard", {
			runtimeSessionIncarnationId: incarnationId,
			nativeSessionId: NATIVE_SESSION_ID,
			tailStep: {
				highestStepIndex: 10,
				highestTurnProgressionStepIndex: 10,
				observedStepIndices: [10],
				pendingAskQuestion: {
					stepIndex: 10,
					toolCallIndex: 0,
					expectedAnswerStepIndex: 11,
					lastToolStepIndex: 11,
					observedAtMs: Date.now(),
				},
				observedAskQuestionLifecycleActivity: true,
			},
		});

		const accepted = manager.submitTaskChatInputWhenReady("task-agy-guard", "普通排队消息");
		expect(accepted).not.toBeNull();
		// 锚点仍在场时，不应把文本灌进选择器。
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(pty.writes).toEqual([]);

		// 退出选择器并回到 idle + 空边框输入框后才允许送达。
		pty.emitOutput(buildOscStatusTitle(incarnationId, "idle"));
		pty.emitOutput(renderBorderedComposerFrame());
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待 Antigravity 退出选择器后程序化消息送达",
				softDeadlineMsExpectedOnUncontendedHost: 2_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 8_000,
			},
			() => pty.writes.some((chunk) => chunk.includes("普通排队消息")),
		);
		expect(pty.writes.some((chunk) => chunk.includes("普通排队消息"))).toBe(true);
	});

	it("停在 ask_question 时退出并恢复启动新活体，不继承已消失的 question 选择器态；且 rewind 后较小步号新题可正常立锚", async () => {
		const { cwd } = createIsolatedEnvironmentDir("agy-restore-and-rewind-");
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		const firstSummary = await manager.startTaskSession({
			taskId: "task-agy-restore",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "",
		});
		const firstPty = spawned[0];
		if (!firstPty) throw new Error("expected first pty");
		const firstIncarnation = firstSummary.runtimeSessionIncarnationId;
		if (!firstIncarnation) throw new Error("expected first incarnation");

		firstPty.emitOutput(buildOscStatusTitle(firstIncarnation, "tool_use"));
		manager.reconcileAntigravityTranscriptTailStep("task-agy-restore", {
			runtimeSessionIncarnationId: firstIncarnation,
			nativeSessionId: NATIVE_SESSION_ID,
			tailStep: {
				highestStepIndex: 12,
				highestTurnProgressionStepIndex: 12,
				observedStepIndices: [10, 11, 12],
				pendingAskQuestion: {
					stepIndex: 12,
					toolCallIndex: 0,
					expectedAnswerStepIndex: 13,
					lastToolStepIndex: 13,
					observedAtMs: Date.now(),
				},
				observedAskQuestionLifecycleActivity: true,
			},
		});
		const beforeRewindSummary = manager.getSummary("task-agy-restore");
		if (!beforeRewindSummary) throw new Error("expected summary before rewind");
		expect(resolveSessionFacets(beforeRewindSummary).userTurnKind).toBe("question");

		// 模拟 rewind 回到 step 4 发起新提问：旧最高步号 12 不得阻断新提问立锚。
		firstPty.emitOutput(buildOscStatusTitle(firstIncarnation, "idle"));
		firstPty.emitOutput(buildOscStatusTitle(firstIncarnation, "tool_use"));
		const rewoundSummary = manager.reconcileAntigravityTranscriptTailStep("task-agy-restore", {
			runtimeSessionIncarnationId: firstIncarnation,
			nativeSessionId: NATIVE_SESSION_ID,
			tailStep: {
				highestStepIndex: 4,
				highestTurnProgressionStepIndex: 4,
				observedStepIndices: [4],
				pendingAskQuestion: {
					stepIndex: 4,
					toolCallIndex: 0,
					expectedAnswerStepIndex: 5,
					lastToolStepIndex: 5,
					observedAtMs: Date.now(),
				},
				observedAskQuestionLifecycleActivity: true,
				observedStepIndexRewind: true,
			},
		});
		if (!rewoundSummary) throw new Error("expected rewound summary");
		expect(resolveSessionFacets(rewoundSummary).userTurnKind).toBe("question");

		// 原进程停止（stopTaskSession 退出时 preserveExistingUserTurn 会保留退出前的 question）。
		manager.stopTaskSession("task-agy-restore");
		const stoppedSummary = manager.getSummary("task-agy-restore");
		if (!stoppedSummary) throw new Error("expected stopped summary");
		expect(resolveSessionFacets(stoppedSummary).liveness).not.toBe("live");

		// 恢复启动新活体时，Antigravity 不应继承旧进程的 question，而是降级为 needs_input，避免首轮投递误判仍在选择器上。
		const resumedSummary = await manager.startTaskSession({
			taskId: "task-agy-restore",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "",
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"pending_user_decision_answer_delivery_wake",
			),
		});
		const resumedFacets = resolveSessionFacets(resumedSummary);
		expect(resumedFacets.liveness).toBe("live");
		expect(resumedFacets.userTurnKind).toBe("needs_input");
	});
});
