import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());
const ensureInstructionsFileMock = vi.hoisted(() => vi.fn(async () => "/tmp/network-interruption-resume.md"));
// 捕获 [tui-freeze] 日志以断言投递的 via= 通道（prompt-ready / output-quiet / deadline-fallback）
// 与写后确认链（submit-confirmed / submit-resend-cr）；error 级捕获 submit-unconfirmed 收尾日志。
const tuiFreezeWarnings = vi.hoisted(() => [] as string[]);
const tuiFreezeErrors = vi.hoisted(() => [] as string[]);

vi.mock("../../../src/diagnostics/tui-freeze-logger.js", () => ({
	logTuiFreezeWarning: (message: string) => {
		tuiFreezeWarnings.push(message);
	},
	logTuiFreezeError: (message: string) => {
		tuiFreezeErrors.push(message);
	},
}));

// paste 框架用哨兵替身：本套件验证 submitTaskChatInputWhenReady 的「就绪门控 + 争用让路 +
// 以原始文本委托编码 + 分离写 + Codex 置位」契约；bracketed-paste 的真实编码由
// agent-session-adapters 自身单测与 session-manager-connection-drop 集成测试覆盖。
vi.mock("../../../src/terminal/agent-session-adapters.js", () => ({
	prepareAgentLaunch: prepareAgentLaunchMock,
	// 形态 2 之后，投递路径写的是「paste 框架」+「单独的提交 CR」两次。哨兵只替身框架那一半，
	// CR 用真实字节，于是「分两次写、第二次才是 CR」这条契约在断言里看得见。
	toBracketedPasteFramingWithoutTrailingSubmit: (command: string) => `SUBMIT[${command}]`,
	BRACKETED_PASTE_TRAILING_SUBMIT_CARRIAGE_RETURN: "\u000d",
}));

vi.mock("../../../src/terminal/pty-session.js", () => ({
	PtySession: {
		spawn: ptySessionSpawnMock,
	},
}));

// 避免向真实 home 目录写续跑指令文件（startTaskSession 挂载输出反应引擎时会幂等落盘）。
vi.mock("../../../src/terminal/output-reactions/network-interruption-continuation-instructions.js", () => ({
	ensureNetworkInterruptionResumeInstructionsFile: ensureInstructionsFileMock,
	getNetworkInterruptionResumeInstructionsPath: () => "/tmp/network-interruption-resume.md",
	buildNetworkInterruptionContinuationLine: (path: string) => `继续：请先按 ${path} 自查并恢复，再继续。`,
}));

import type {
	NativeAgentConversationActivityReadResult,
	ReadNativeAgentConversationActivityInput,
} from "../../../src/agent-session-history/native-agent-conversation-activity-reader";
import * as nativeActivity from "../../../src/agent-session-history/native-agent-conversation-activity-reader";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { resolveQueuedPromptDispatchBlockReason } from "../../../src/core/queued-task-prompt-delivery-dispatch-eligibility";
import { applySessionFacets, isNotifiableUserTurn, resolveSessionFacets } from "../../../src/core/session-activity";
import { createNativeAgentConversationActivityObserver } from "../../../src/server/native-agent-conversation-activity-observer";
import {
	TASK_CHAT_INPUT_DELIVERY_WORST_CASE_SETTLEMENT_BUDGET_MS,
	TerminalSessionManager,
} from "../../../src/terminal/session-manager";
import {
	createTerminalInputBoxOccupancyTrackerState,
	recordTerminalInputBytesIntoOccupancyTracker,
	resetTerminalInputBoxOccupancyTrackerComposition,
	type TerminalInputBoxOccupancyTrackerState,
} from "../../../src/terminal/terminal-input-box-occupancy";
import type {
	ActiveProcessState,
	PendingProgrammaticDeliveryReceipt,
} from "../../../src/terminal/terminal-session-active-process-state";

interface MockSpawnRequest {
	env?: Record<string, string | undefined>;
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

// 结构判定和占用判断必须读到同一个当前输入框。
const CLAUDE_READY_PROMPT = ["─".repeat(80), "❯\u00a0", "─".repeat(80)].join("\n");

const CLAUDE_READY_SCREEN = `${CLAUDE_READY_PROMPT.replaceAll("\n", "\r\n")}\u001b[2;3H`;

function toScreenSnapshot(viewportText: string, columnCount = 80) {
	const lines = viewportText.split("\n").map((text) => ({
		text,
		isWrapped: false,
		dimmedTextColumnRanges: [] as [number, number][],
	}));
	let cursorRow = -1;
	for (let index = 0; index < lines.length; index += 1) {
		if (/^›\s*$/u.test(lines[index]?.text ?? "")) cursorRow = index;
	}
	if (cursorRow >= 0) {
		// 旧用例的裸提示符补成当前 Codex 的空框证据：dim 占位文案及位于内容起点的光标。
		lines[cursorRow] = {
			text: "› Ask Codex to do anything",
			isWrapped: false,
			dimmedTextColumnRanges: [[2, 26]],
		};
	}
	return {
		lines,
		columnCount,
		cursorRow: cursorRow >= 0 ? cursorRow : lines.findIndex((line) => line.text.startsWith("❯")),
		cursorColumn: 2,
	};
}

// submitTaskChatInputWhenReady 的就绪门控时序常量（须与 session-manager.ts 同步）：
//   TASK_CHAT_INPUT_DELIVERY_SETTLE_MS=1000 / _RECHECK_MS=1500 / _DEADLINE_MS=60000。
const SETTLE_MS = 1_000;
const RECHECK_MS = 1_500;
const PAST_DEADLINE_MS = 65_000;
// 须与 session-manager.ts 同步：用户手敲抑制窗 8s、deadline(60s) 后让路防饿死硬上限 15s。
const USER_INPUT_SUPPRESS_MS = 8_000;
// Fix B 让位的饿死上限（TASK_CHAT_INPUT_DELIVERY_MAX_USER_TURN_YIELD_MS）。
const MAX_USER_TURN_YIELD_MS = 120_000;
const DEADLINE_PLUS_MAX_YIELD_MS = 60_000 + 15_000;
// 分离写的摄入证据等待预算（PASTE_INGESTION_EVIDENCE_MAX_WAIT_BEFORE_SUBMIT_MS）。本套件的 fake PTY
// 不回流输出 ⇒ 证据永不出现 ⇒ 每次都等满预算才单独发出提交 CR，确认链自那一刻才起跑。
const PASTE_INGESTION_MAX_WAIT_MS = 1_500;
// 摄入证据的轮询间隔（PASTE_INGESTION_EVIDENCE_POLL_BEFORE_SUBMIT_MS）。
const PASTE_INGESTION_EVIDENCE_POLL_MS = 60;
// 「人此刻在不在这个终端跟前」的判据窗（HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS）。
const HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS = 5 * 60_000;
// 写后确认闭环常量（须与 session-manager.ts 同步）：确认延时 2.5s、最多补发 3 次裸回车。
const SUBMIT_CONFIRM_DELAY_MS = 2_500;
const SUBMIT_CONFIRM_MAX_RESENDS = 3;
// 整条确认链（含「用户正在手敲」让位重排）的绝对收敛上界 SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS。
const SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS = 15_000;

// 构造一个用 fake mirror 的最小 claude 会话 entry（fake-timer 下确定性，避免 await 真实 headless xterm）。
// 返回 write spy 与 entry，便于测试在推进过程中改写 active.lastUserInputAt 模拟用户打字。
function installFakeClaudeEntry(
	manager: TerminalSessionManager,
	taskId: string,
	options: {
		mirrorSnapshot: string;
		state: string;
		reviewReason?: string | null;
		lastOutputAt?: number | null;
		lastUserInputAt?: number | null;
		// 直接给三元 facet 时走 facet 权威路径（resolveSessionFacets 要求三者同时非 undefined），
		// 用于构造 legacy reviewReason 投影不出来的模态待答态（question / plan_review / permission）。
		facets?: { turnOwner: string | null; liveness: string; userTurnKind: string | null };
		// 让用例直接给一份「人类已经打了字、尚未提交」的输入侧账本，用于争用分层。
		inputBoxOccupancyTracker?: TerminalInputBoxOccupancyTrackerState;
	},
) {
	const write = vi.fn();
	const summary = applySessionFacets({
		taskId,
		agentId: "claude",
		workspacePath: "/isolated",
		pid: 12,
		startedAt: Date.now() - 60_000,
		updatedAt: Date.now(),
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		runtimeSessionIncarnationId: `${taskId}-incarnation`,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "claude",
			nativeSessionId: `${taskId}-native`,
			transcriptPath: null,
			observedAt: Date.now() - 60_000,
		},
		state: options.state,
		reviewReason: options.reviewReason ?? null,
		lastOutputAt: options.lastOutputAt ?? null,
		...(options.facets ?? {}),
	} as unknown as RuntimeTaskSessionSummary);
	// applySessionFacets 会按 legacy reviewReason 推导 review；显式模态三元组必须最后覆盖完整 fixture。
	if (options.facets) Object.assign(summary, options.facets);
	const entry = {
		summary,
		active: {
			session: { write },
			outputReactionEngine: null,
			outputReactionScanBuffer: null,
			deferredStartupPromptText: null,
			lastUserInputAt: options.lastUserInputAt ?? null,
			taskChatInputDeliveryTimer: null,
			taskChatInputDeliveryGeneration: 0,
			submitConfirmTimer: null,
			submitConfirmGeneration: 0,
			programmaticDeliveryReceipt: null as PendingProgrammaticDeliveryReceipt | null,
			awaitingCodexPromptAfterEnter: false,
			// 争用判据（框空即放行）读它；默认空账本 = 输入侧说「框里没有未提交内容」。
			inputBoxOccupancyTracker: options.inputBoxOccupancyTracker ?? createTerminalInputBoxOccupancyTrackerState(),
			// paste 摄入证据的计数器；fake PTY 不产生输出，故恒为 0，摄入门控每次都走到预算上限再发 CR。
			ptyOutputChunkArrivalSequenceNumber: 0,
			terminalSessionIncarnationToken: `${taskId}-incarnation`,
		},
		// 就绪判定读 getViewportSnapshot（活动屏，scrollback:0）；fake 的 mirrorSnapshot 即视口内容。
		terminalStateMirror: {
			getSnapshot: async () => ({ snapshot: options.mirrorSnapshot, cols: 80, rows: 24 }),
			getViewportSnapshot: async () => ({ snapshot: options.mirrorSnapshot, cols: 80, rows: 24 }),
			getScreenSnapshot: async () => toScreenSnapshot(options.mirrorSnapshot),
		},
		listenerIdCounter: 1,
		listeners: new Map(),
	};
	(manager as unknown as { entries: Map<string, typeof entry> }).entries.set(taskId, entry);
	return { write, entry };
}

function confirmCorrespondingNativeInput(
	manager: TerminalSessionManager,
	taskId: string,
	text = "继续 RVF",
	eventId = "new-native-message",
	observedAtMs = Date.now(),
	acceptedNativeAgentTurnIsInProgress?: boolean,
): void {
	const entry = (
		manager as unknown as {
			entries: Map<
				string,
				{
					summary: RuntimeTaskSessionSummary;
					active: { programmaticDeliveryReceipt: PendingProgrammaticDeliveryReceipt | null };
				}
			>;
		}
	).entries.get(taskId);
	if (!entry?.summary.runtimeSessionIncarnationId || !entry.summary.agentNativeConversationSessionIdentity)
		throw new Error("测试缺少确切原生身份");
	const receipt = entry.active.programmaticDeliveryReceipt;
	if (receipt)
		receipt.nativeConversationActivityCursorImmediatelyBeforeSubmit = {
			transport: "codex_control",
			predecessorTurnId: "before",
			seenEventIds: ["previous-native-message"],
		};
	manager.confirmAcceptedAgentConversationInput(taskId, {
		observedAtMs,
		eventId,
		nativeSessionId: entry.summary.agentNativeConversationSessionIdentity.nativeSessionId,
		runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId,
		submittedPromptText: text,
		acceptedNativeAgentTurnIsInProgress,
	});
}

function spawnManagerWithSession(pid: number) {
	let spawnedSession: ReturnType<typeof createMockPtySession> | null = null;
	prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
		binary: input.binary,
		args: [...input.args],
		env: {},
	}));
	ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
		spawnedSession = createMockPtySession(pid, request);
		return spawnedSession;
	});
	return () => spawnedSession;
}

async function startSession(
	manager: TerminalSessionManager,
	taskId: string,
	options: { agentId?: "claude" | "codex" | "droid"; autoContinue?: boolean } = {},
) {
	await manager.startTaskSession({
		taskId,
		agentId: options.agentId ?? "claude",
		binary: options.agentId ?? "claude",
		args: [],
		cwd: `/tmp/${taskId}`,
		prompt: "Do the task",
		autoContinueOnConnectionDropEnabled: options.autoContinue ?? true,
	});
}

describe("session-manager · 原生提交接受与前置 hook 的时序", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});
	it("原文摘要超过十五秒后仍由同正文原生接受清除提示，不能匹配仅空白不同的消息", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "preserved-prompt-whitespace";
		const { entry, write } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		manager.markAgentConversationPromptSubmissionPending(taskId, Date.now(), {
			source: "harness_submit_hook",
			submittedPromptText: "执行\r\n\t保留  正文",
			submittedPromptTextNormalization: "preserve_internal_whitespace",
		});
		await vi.advanceTimersByTimeAsync(15_001);
		manager.confirmAcceptedAgentConversationInput(taskId, {
			eventId: "missing-body",
			observedAtMs: Date.now(),
			nativeSessionId: `${taskId}-native`,
			runtimeSessionIncarnationId: `${taskId}-incarnation`,
		});
		expect(entry.summary.agentConversationPromptSubmissionAcceptance?.status).toBe("unconfirmed");
		confirmCorrespondingNativeInput(manager, taskId, "执行 保留 正文", "different-whitespace");
		expect(entry.summary.agentConversationPromptSubmissionAcceptance?.status).toBe("unconfirmed");
		confirmCorrespondingNativeInput(manager, taskId, "执行\n\t保留  正文", "exact-whitespace");
		expect(entry.summary.agentConversationPromptSubmissionAcceptance).toMatchObject({
			status: "accepted",
			eventId: "exact-whitespace",
			submittedPromptTextNormalization: "preserve_internal_whitespace",
		});
		expect(write).not.toHaveBeenCalled();
	});
	it("人工补投去重只看入队之后、未被 Kanban 回执认领的原生输入，并按近似 / 子串匹配", () => {
		const manager = new TerminalSessionManager();
		const taskId = "human-delivery-dedupe";
		installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		const programmaticText =
			"请吸收本机 main 的最新提交，然后按简化 RVF 的流程并行派两位审核者独立审核，整合发现后逐条核实并修复，最后归档审核结论并报告结果，遇到冲突先停下说明。";
		const enqueuedAt = Date.now();
		confirmCorrespondingNativeInput(manager, taskId, programmaticText, "before-enqueue", enqueuedAt - 1);
		const find = () =>
			manager.findHumanNativeInputAlreadyDeliveringQueuedProgrammaticPrompt(taskId, {
				text: programmaticText,
				acceptedNotBeforeMs: enqueuedAt,
				runtimeSessionIncarnationId: `${taskId}-incarnation`,
			});
		expect(find()).toBeNull();
		confirmCorrespondingNativeInput(
			manager,
			taskId,
			`先看这条：\n${programmaticText}`,
			"human-paste",
			enqueuedAt + 10,
		);
		expect(find()).toMatchObject({ eventId: "human-paste", matchKind: "exact_substring" });
		manager.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, "human-paste");
		expect(find()).toBeNull();
		confirmCorrespondingNativeInput(
			manager,
			taskId,
			programmaticText.replace("最新提交", "最新的提交"),
			"human-edited-paste",
			enqueuedAt + 20,
		);
		expect(find()).toMatchObject({ eventId: "human-edited-paste", matchKind: "approximate_substring" });
		expect(
			manager.findHumanNativeInputAlreadyDeliveringQueuedProgrammaticPrompt(taskId, {
				text: programmaticText,
				acceptedNotBeforeMs: enqueuedAt,
				runtimeSessionIncarnationId: "another-incarnation",
			}),
		).toBeNull();
	});
	it("旧 Codex hook 的有损摘要即使匹配实时单行消息，也等待历史唯一性核验", () => {
		const manager = new TerminalSessionManager();
		const taskId = "legacy-codex-prompt-digest";
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		entry.summary.agentId = "codex";
		manager.markAgentConversationPromptSubmissionPending(taskId, Date.now(), {
			source: "harness_submit_hook",
			submittedPromptText: "执行 步骤",
		});
		const candidate = entry.summary.agentConversationPromptSubmissionAcceptance;
		confirmCorrespondingNativeInput(manager, taskId, "执行 步骤", "could-be-collision");
		expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(candidate);
	});
	it.each(["preserve_internal_whitespace", "collapse_all_whitespace"] as const)(
		"程序化投递与 %s hook 重叠时保留原候选和原回执",
		async (submittedPromptTextNormalization) => {
			const manager = new TerminalSessionManager();
			const taskId = "programmatic-prompt-hook-normalization-overlap";
			const { entry } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: "model: test\n› ",
				state: "awaiting_review",
				reviewReason: "hook",
			});
			entry.summary.agentId = "codex";
			if (entry.summary.agentNativeConversationSessionIdentity)
				entry.summary.agentNativeConversationSessionIdentity.sourceAgentId = "codex";
			const prompt = "执行\n\t保留  正文";
			manager.submitTaskChatInputWhenReady(taskId, prompt, { onDeliveryOutcome: vi.fn() });
			await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
			const candidate = entry.summary.agentConversationPromptSubmissionAcceptance;
			const receipt = entry.active.programmaticDeliveryReceipt;
			expect(receipt?.phase).toBe("awaiting_submit_confirmation");
			expect(candidate?.submissionSource).toBe("programmatic_submission");
			manager.markAgentConversationPromptSubmissionPending(taskId, Date.now() + 1, {
				source: "harness_submit_hook",
				submittedPromptText:
					submittedPromptTextNormalization === "collapse_all_whitespace" ? prompt.replace(/\s+/g, " ") : prompt,
				submittedPromptTextNormalization,
			});
			expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(candidate);
			expect(entry.active.programmaticDeliveryReceipt).toBe(receipt);
		},
	);
	it.each([
		{
			sample: "38fd3 预算内确认",
			messageAfterCrMs: 1964,
			observationDelayMs: 1091,
			startupDelayMs: 0,
			confirmed: true,
		},
		{
			sample: "c4c82 压缩后正文",
			messageAfterCrMs: 119_074,
			observationDelayMs: 0,
			startupDelayMs: 0,
			confirmed: false,
		},
		{
			sample: "1c6e4 压缩后正文",
			messageAfterCrMs: 132_869,
			observationDelayMs: 0,
			startupDelayMs: 0,
			confirmed: false,
		},
		{
			sample: "46d51 压缩后正文",
			messageAfterCrMs: 123_755,
			observationDelayMs: 0,
			startupDelayMs: 0,
			confirmed: false,
		},
		{
			sample: "同正文及接受时间，观察被延迟",
			messageAfterCrMs: 1964,
			observationDelayMs: 20_000,
			startupDelayMs: 0,
			confirmed: false,
		},
		{
			sample: "启动就绪较晚，确认预算仍从 CR 算起",
			messageAfterCrMs: 1964,
			observationDelayMs: 1091,
			startupDelayMs: 8000,
			confirmed: true,
		},
	])("收尾确认时序对照：$sample", async (scenario) => {
		const manager = new TerminalSessionManager();
		const taskId = "rvf-native-confirmation-timing-control";
		const screen = {
			mirrorSnapshot: scenario.startupDelayMs ? "Connecting to model..." : "model: test\n› ",
			state: scenario.startupDelayMs ? "running" : "awaiting_review",
			reviewReason: null,
		};
		const { entry, write } = installFakeClaudeEntry(manager, taskId, screen);
		entry.summary.agentId = "codex";
		if (entry.summary.agentNativeConversationSessionIdentity)
			entry.summary.agentNativeConversationSessionIdentity.sourceAgentId = "codex";
		const outcomes: { status: string; reason: string | null }[] = [];
		manager.submitTaskChatInputWhenReady(taskId, "精确的 RVF 收尾正文", {
			onDeliveryOutcome: (outcome) => {
				outcomes.push({ status: outcome.status, reason: outcome.reason });
			},
		});
		if (scenario.startupDelayMs) {
			await vi.advanceTimersByTimeAsync(scenario.startupDelayMs);
			expect(write.mock.calls.some(([bytes]) => bytes === "\r")).toBe(false);
			screen.mirrorSnapshot = "model: test\n› ";
			Object.assign(
				entry.summary,
				applySessionFacets({ ...entry.summary, turnOwner: "user", liveness: "live", userTurnKind: "review" }),
			);
		}
		await vi.advanceTimersByTimeAsync(SETTLE_MS + RECHECK_MS + PASTE_INGESTION_MAX_WAIT_MS);
		const receipt = entry.active.programmaticDeliveryReceipt;
		if (!receipt?.firstSubmitCarriageReturnAtEpochMs) throw new Error("缺少真实 CR 时点");
		const nativeRecordedAt = receipt.firstSubmitCarriageReturnAtEpochMs + scenario.messageAfterCrMs;
		// task_started、压缩进度或 PTY 重绘均不替代精确 UserMessage 的观察。
		await vi.advanceTimersByTimeAsync(Math.max(0, nativeRecordedAt + scenario.observationDelayMs - Date.now()));
		confirmCorrespondingNativeInput(
			manager,
			taskId,
			"精确的 RVF 收尾正文",
			"rvf-closeout-exact-native-message",
			nativeRecordedAt,
		);
		expect(outcomes).toEqual([
			{
				status: scenario.confirmed
					? scenario.startupDelayMs
						? "delivered_queued_behind_active_agent_turn"
						: "delivered_and_submit_confirmed"
					: "delivery_failed",
				reason: scenario.confirmed ? null : "submit_confirmation_budget_exhausted",
			},
		]);
		const writesAfterSettlement = write.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(outcomes).toHaveLength(1);
		expect(write).toHaveBeenCalledTimes(writesAfterSettlement);
	});

	it.each([
		"processed",
		"accepted_then_response",
		"unrelated_response",
		"queued",
		"different_prompt",
		"different_native_identity",
		"different_incarnation",
		"missing_predecessor",
		"expired_receipt",
		"pending_only",
		"replayed_input",
		"superseded_submission",
	] as const)("Codex 首次读取已完成回合：%s 仅有确切匹配及真实响应才用原提交时间估计缓存", async (scenario) => {
		const manager = new TerminalSessionManager();
		const taskId = "completed-native-turn-cache-reference";
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: "model: test\n› ",
			state: "awaiting_review",
			reviewReason: "hook",
		});
		entry.summary.agentId = "codex";
		const identity = entry.summary.agentNativeConversationSessionIdentity;
		if (!identity || !entry.summary.runtimeSessionIncarnationId) throw new Error("测试缺少原生身份");
		identity.sourceAgentId = "codex";
		manager.submitTaskChatInputWhenReady(taskId, "确切的新输入", { onDeliveryOutcome: vi.fn() });
		await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
		const receipt = entry.active.programmaticDeliveryReceipt;
		if (!receipt?.firstSubmitCarriageReturnAtEpochMs) throw new Error("测试缺少首次 CR");
		const attemptedAtMs = receipt.firstSubmitCarriageReturnAtEpochMs;
		if (scenario !== "missing_predecessor")
			receipt.nativeConversationActivityCursorImmediatelyBeforeSubmit = {
				transport: "codex_control",
				predecessorTurnId: "before",
				seenEventIds:
					scenario === "replayed_input" ? ["codex:native:new-turn:new-input"] : ["previous-native-message"],
			};
		if (scenario === "pending_only") entry.active.programmaticDeliveryReceipt = null;
		if (scenario === "superseded_submission") manager.submitTaskChatInputWhenReady(taskId, "后续提交");
		expect(entry.summary.lastAgentConversationPromptCacheReferenceObservation).toBeUndefined();
		await vi.advanceTimersByTimeAsync(scenario === "expired_receipt" ? 60_000 : 5_000);
		manager.confirmAcceptedAgentConversationInput(taskId, {
			observedAtMs: Date.now(),
			eventId: "codex:native:new-turn:new-input",
			nativeSessionId: scenario === "different_native_identity" ? "wrong-native" : identity.nativeSessionId,
			runtimeSessionIncarnationId:
				scenario === "different_incarnation" ? "wrong-incarnation" : entry.summary.runtimeSessionIncarnationId,
			submittedPromptText: scenario === "different_prompt" ? "另一个输入" : "确切的新输入",
			acceptedNativeAgentTurnIsInProgress: false,
			acceptedNativeAgentTurnHasModelResponse: !["queued", "accepted_then_response", "unrelated_response"].includes(
				scenario,
			),
		});
		if (scenario === "accepted_then_response" || scenario === "unrelated_response") {
			expect(entry.summary.lastAgentConversationPromptCacheReferenceObservation).toBeUndefined();
			manager.recordEffectiveAgentConversationActivity(
				taskId,
				{
					observedAtMs: Date.now(),
					activityKind: "agent_output",
					evidenceKind: "structured_agent_session_event",
					eventId: "codex:native:new-turn:response",
					nativeSessionId: identity.nativeSessionId,
				},
				{
					nativeAgentResponseAcceptedUserInputEventId:
						scenario === "accepted_then_response" ? "codex:native:new-turn:new-input" : "unrelated-native-input",
				},
			);
		}
		if (scenario === "processed" || scenario === "accepted_then_response")
			expect(entry.summary.lastAgentConversationPromptCacheReferenceObservation).toEqual({
				observedAtMs: attemptedAtMs,
				evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
			});
		else expect(entry.summary.lastAgentConversationPromptCacheReferenceObservation).toBeUndefined();
		const requestReference = entry.summary.lastAgentConversationPromptCacheReferenceObservation;
		manager.transitionToReview(taskId, "hook");
		manager.recordEffectiveAgentConversationActivity(taskId, {
			observedAtMs: Date.now() + 1,
			activityKind: "tool_activity",
			evidenceKind: "agent_lifecycle_hook_event",
		});
		expect(entry.summary.lastAgentConversationPromptCacheReferenceObservation).toBe(requestReference);
	});

	it.each(["same_attempt", "older_attempt", "between_attempt_and_acceptance", "at_acceptance"] as const)(
		"已接受后迟到的 %s 前置 hook 不降级为 pending，也不重新启动确认计时",
		async (delayedAttempt) => {
			const manager = new TerminalSessionManager();
			const taskId = "accepted-input-delayed-pre-submit-hook";
			const { entry } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: CLAUDE_READY_PROMPT,
				state: "awaiting_review",
				reviewReason: "hook",
			});
			const attemptedAtMs = Date.now();
			manager.markAgentConversationPromptSubmissionPending(taskId, attemptedAtMs);
			await vi.advanceTimersByTimeAsync(10);
			confirmCorrespondingNativeInput(manager, taskId);
			const accepted = entry.summary.agentConversationPromptSubmissionAcceptance;
			const onSummary = vi.fn();
			manager.onSummary(onSummary);
			const delayedAttemptedAtMs =
				delayedAttempt === "same_attempt"
					? attemptedAtMs
					: delayedAttempt === "older_attempt"
						? attemptedAtMs - 1
						: delayedAttempt === "at_acceptance"
							? Date.now()
							: attemptedAtMs + 5;
			manager.markAgentConversationPromptSubmissionPending(taskId, delayedAttemptedAtMs);
			expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(accepted);
			expect(onSummary).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(15_001);
			expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(accepted);
			expect(onSummary).not.toHaveBeenCalled();
		},
	);

	it.each(["pending", "unconfirmed"] as const)(
		"当前 %s 尝试不会被旧尝试覆盖，同一尝试重复到达也不重开计时",
		async (status) => {
			const manager = new TerminalSessionManager();
			const taskId = "pending-input-attempt-order";
			const { entry } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: CLAUDE_READY_PROMPT,
				state: "awaiting_review",
				reviewReason: "hook",
			});
			const oldAttemptedAtMs = Date.now();
			manager.markAgentConversationPromptSubmissionPending(taskId, oldAttemptedAtMs);
			await vi.advanceTimersByTimeAsync(10);
			const currentAttemptedAtMs = Date.now();
			manager.markAgentConversationPromptSubmissionPending(taskId, currentAttemptedAtMs);
			if (status === "unconfirmed") await vi.advanceTimersByTimeAsync(15_000);
			const current = entry.summary.agentConversationPromptSubmissionAcceptance;
			const timerCount = vi.getTimerCount();
			const onSummary = vi.fn();
			manager.onSummary(onSummary);
			manager.markAgentConversationPromptSubmissionPending(taskId, oldAttemptedAtMs);
			manager.markAgentConversationPromptSubmissionPending(taskId, currentAttemptedAtMs);
			expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(current);
			expect(current?.status).toBe(status);
			expect(vi.getTimerCount()).toBe(timerCount);
			expect(onSummary).not.toHaveBeenCalled();
		},
	);

	it.each(["\r", "\n", "1\r", "\u001b[200~粘贴\n正文\r内容\u001b[201~"])(
		"接受后原始按键 %j 不产生可见候选，只有提交 hook 开启新计时",
		async (bytes) => {
			const manager = new TerminalSessionManager();
			const taskId = "accepted-input-following-enter";
			const { entry, write } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: CLAUDE_READY_PROMPT,
				state: "awaiting_review",
				reviewReason: "hook",
			});
			manager.markAgentConversationPromptSubmissionPending(taskId);
			await vi.advanceTimersByTimeAsync(10);
			confirmCorrespondingNativeInput(manager, taskId);
			const accepted = entry.summary.agentConversationPromptSubmissionAcceptance;
			await vi.advanceTimersByTimeAsync(1);
			manager.writeInput(taskId, Buffer.from(bytes));
			expect(write).toHaveBeenCalledExactlyOnceWith(Buffer.from(bytes));
			expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(accepted);
			manager.markAgentConversationPromptSubmissionPending(taskId);
			expect(entry.summary.agentConversationPromptSubmissionAcceptance).toMatchObject({
				status: "pending",
				submissionSource: "harness_submit_hook",
			});
			await vi.advanceTimersByTimeAsync(15_000);
			expect(entry.summary.agentConversationPromptSubmissionAcceptance?.status).toBe("unconfirmed");
			expect(write).toHaveBeenCalledTimes(1);
		},
	);

	it("历史接受补证只撤销对应警告，不动回合、缓存、活动或投递回执", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "historical-acceptance-facts-only";
		const { entry, write } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		manager.markAgentConversationPromptSubmissionPending(taskId);
		await vi.advanceTimersByTimeAsync(15_000);
		const before = manager.getSummary(taskId);
		const candidate = before?.agentConversationPromptSubmissionAcceptance;
		if (!before || !candidate || !before.agentNativeConversationSessionIdentity) throw new Error("缺少候选身份");
		const receipt = entry.active.programmaticDeliveryReceipt;
		manager.reconcileAgentConversationPromptSubmissionAcceptance(taskId, {
			attemptedAtMs: candidate.attemptedAtMs,
			submissionId: candidate.submissionId,
			nativeSessionId: before.agentNativeConversationSessionIdentity.nativeSessionId,
			runtimeSessionIncarnationId: candidate.runtimeSessionIncarnationId,
			verification: {
				checkedAtMs: Date.now(),
				nextCheckAtMs: null,
				consecutiveUnchangedCheckCount: 0,
				reason: "native_acceptance_verified",
			},
			accepted: { eventId: "historical-native-input", acceptedAtMs: candidate.attemptedAtMs + 100 },
		});
		const after = manager.getSummary(taskId);
		expect(after?.agentConversationPromptSubmissionAcceptance).toMatchObject({
			status: "accepted",
			confirmedAtMs: candidate.attemptedAtMs + 100,
			acceptedByHistoricalReconciliation: true,
		});
		expect(after?.turnOwner).toBe(before.turnOwner);
		expect(after?.lastEffectiveAgentConversationActivityObservation).toEqual(
			before.lastEffectiveAgentConversationActivityObservation,
		);
		expect(after?.lastAgentConversationPromptCacheReferenceObservation).toEqual(
			before.lastAgentConversationPromptCacheReferenceObservation,
		);
		expect(after?.lastAgentConversationUserHandoffObservation).toEqual(
			before.lastAgentConversationUserHandoffObservation,
		);
		expect(after?.agentCurrentWorkPhaseGoal).toEqual(before.agentCurrentWorkPhaseGoal);
		expect(entry.active.programmaticDeliveryReceipt).toBe(receipt);
		expect(write).not.toHaveBeenCalled();
	});
	it("候选已被替换时，旧历史结果及旧在途接受结果都不能清除新候选", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "replaced-prompt-submission";
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		manager.markAgentConversationPromptSubmissionPending(taskId);
		const previous = entry.summary.agentConversationPromptSubmissionAcceptance;
		if (!previous) throw new Error("缺少旧候选");
		await vi.advanceTimersByTimeAsync(10);
		manager.markAgentConversationPromptSubmissionPending(taskId);
		const current = entry.summary.agentConversationPromptSubmissionAcceptance;
		const identity = {
			runtimeSessionIncarnationId: previous.runtimeSessionIncarnationId,
			nativeSessionId: `${taskId}-native`,
		};
		expect(
			manager.reconcileAgentConversationPromptSubmissionAcceptance(taskId, {
				...identity,
				attemptedAtMs: previous.attemptedAtMs,
				submissionId: previous.submissionId,
				verification: {
					checkedAtMs: Date.now(),
					nextCheckAtMs: null,
					consecutiveUnchangedCheckCount: 0,
					reason: "no_matching_native_message",
				},
				accepted: { eventId: "old", acceptedAtMs: previous.attemptedAtMs + 1 },
			}),
		).toBeNull();
		expect(
			manager.confirmAcceptedAgentConversationInput(taskId, {
				...identity,
				eventId: "old",
				observedAtMs: Date.now(),
				observedSubmissionId: previous.submissionId,
				observedSubmissionAttemptedAtMs: previous.attemptedAtMs,
			}),
		).toBeNull();
		expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(current);
	});

	it("重放已接受的 A 不覆盖新 pending B，B 仍按原十五秒预算提示未确认", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "accepted-event-replay-preserves-next-pending-input";
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		const acceptedAAtMs = Date.now();
		confirmCorrespondingNativeInput(manager, taskId, "相同正文", "accepted-event-A", acceptedAAtMs);
		await vi.advanceTimersByTimeAsync(10);
		manager.markAgentConversationPromptSubmissionPending(taskId);
		const pendingB = entry.summary.agentConversationPromptSubmissionAcceptance;
		const onSummary = vi.fn();
		manager.onSummary(onSummary);
		await vi.advanceTimersByTimeAsync(7_500);
		confirmCorrespondingNativeInput(manager, taskId, "相同正文", "accepted-event-A", acceptedAAtMs);
		expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(pendingB);
		expect(onSummary).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(7_499);
		expect(entry.summary.agentConversationPromptSubmissionAcceptance?.status).toBe("pending");
		await vi.advanceTimersByTimeAsync(1);
		expect(entry.summary.agentConversationPromptSubmissionAcceptance).toEqual({ ...pendingB, status: "unconfirmed" });
		const unconfirmedB = entry.summary.agentConversationPromptSubmissionAcceptance;
		onSummary.mockClear();
		confirmCorrespondingNativeInput(manager, taskId, "相同正文", "accepted-event-A", acceptedAAtMs);
		expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(unconfirmedB);
		expect(onSummary).not.toHaveBeenCalled();
	});

	it("相同正文的新原生 eventId 仍可确认，原生记录早于迟到前置 hook 也不被拒绝", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "distinct-native-input-event-before-late-pending-hook";
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		confirmCorrespondingNativeInput(manager, taskId, "相同正文", "accepted-event-A");
		await vi.advanceTimersByTimeAsync(10);
		const acceptedBAtMs = Date.now();
		await vi.advanceTimersByTimeAsync(10);
		manager.markAgentConversationPromptSubmissionPending(taskId);
		const attemptedBAtMs = Date.now();
		confirmCorrespondingNativeInput(manager, taskId, "相同正文", "accepted-event-B", acceptedBAtMs);
		expect(entry.summary.agentConversationPromptSubmissionAcceptance).toMatchObject({
			status: "accepted",
			eventId: "accepted-event-B",
			attemptedAtMs: attemptedBAtMs,
			confirmedAtMs: acceptedBAtMs,
		});
	});

	it("接管已有 accepted marker 后开启新 pending，仍记住被替换的原生接受事件", () => {
		const manager = new TerminalSessionManager();
		const taskId = "restored-accepted-event-preserved-before-next-pending-input";
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		entry.summary = {
			...entry.summary,
			agentConversationPromptSubmissionAcceptance: {
				status: "accepted",
				attemptedAtMs: Date.now() - 20,
				confirmedAtMs: Date.now() - 10,
				eventId: "accepted-before-adoption",
				nativeSessionId: `${taskId}-native`,
				runtimeSessionIncarnationId: `${taskId}-incarnation`,
			},
		};
		manager.markAgentConversationPromptSubmissionPending(taskId);
		const pending = entry.summary.agentConversationPromptSubmissionAcceptance;
		confirmCorrespondingNativeInput(manager, taskId, "旧输入", "accepted-before-adoption", Date.now() - 10);
		expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(pending);
	});

	it("活体接受事件记忆有界，超过容量后近期非最新事件重放仍不覆盖新 pending", () => {
		const manager = new TerminalSessionManager();
		const taskId = "bounded-recent-accepted-input-event-identities";
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		const acceptedAtMs = Date.now();
		for (let eventIndex = 0; eventIndex < 512; eventIndex += 1) {
			confirmCorrespondingNativeInput(manager, taskId, "相同正文", `accepted-event-${eventIndex}`, acceptedAtMs);
		}
		const acceptedEventIdentities = (
			manager as unknown as {
				recentlyAcceptedAgentConversationInputEventIdentitiesByActiveProcess: WeakMap<object, Set<string>>;
			}
		).recentlyAcceptedAgentConversationInputEventIdentitiesByActiveProcess.get(entry.active);
		expect(acceptedEventIdentities?.size).toBe(128);
		manager.markAgentConversationPromptSubmissionPending(taskId, acceptedAtMs + 1);
		const pending = entry.summary.agentConversationPromptSubmissionAcceptance;
		confirmCorrespondingNativeInput(manager, taskId, "相同正文", "accepted-event-510", acceptedAtMs);
		expect(entry.summary.agentConversationPromptSubmissionAcceptance).toBe(pending);
	});

	it.each(["native_session", "runtime_incarnation"] as const)(
		"相同 eventId 在不同 %s 下不共享接受事件去重，旧身份仍被拒绝",
		async (changedIdentityPart) => {
			const manager = new TerminalSessionManager();
			const taskId = "accepted-event-deduplication-identity-boundary";
			const { entry } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: CLAUDE_READY_PROMPT,
				state: "awaiting_review",
				reviewReason: "hook",
			});
			confirmCorrespondingNativeInput(manager, taskId, "旧身份输入", "same-event-id");
			const previousIdentity = entry.summary.agentNativeConversationSessionIdentity;
			if (!previousIdentity) throw new Error("测试缺少原生身份");
			const previousIncarnation = entry.summary.runtimeSessionIncarnationId;
			entry.summary = {
				...entry.summary,
				...(changedIdentityPart === "native_session"
					? {
							agentNativeConversationSessionIdentity: {
								...previousIdentity,
								nativeSessionId: "next-native-session",
							},
						}
					: { runtimeSessionIncarnationId: "next-runtime-incarnation" }),
			};
			await vi.advanceTimersByTimeAsync(10);
			const beforeOldIdentityReplay = entry.summary;
			expect(
				manager.confirmAcceptedAgentConversationInput(taskId, {
					observedAtMs: Date.now(),
					eventId: "same-event-id",
					nativeSessionId: previousIdentity.nativeSessionId,
					runtimeSessionIncarnationId: previousIncarnation ?? "",
				}),
			).toBeNull();
			expect(entry.summary).toBe(beforeOldIdentityReplay);
			confirmCorrespondingNativeInput(manager, taskId, "新身份输入", "same-event-id");
			expect(entry.summary.agentConversationPromptSubmissionAcceptance).toMatchObject({
				status: "accepted",
				confirmedAtMs: Date.now(),
				nativeSessionId: entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId,
				runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId,
			});
		},
	);

	it("本轮 Stop 后才读到先前原生接受时，确认对应回执但保留已交回用户的回合", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "native-acceptance-observed-after-turn-stop";
		const { entry, write } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		const outcomes: Array<{ status: string; reason: string | null }> = [];
		manager.submitTaskChatInputWhenReady(taskId, "本轮输入", {
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
		const nativeAcceptedAtMs = Date.now();
		await vi.advanceTimersByTimeAsync(10);
		// 原生记录可先落盘，前置 hook 随后才捕获；接受不能仅因时间早于 attemptedAtMs 被拒绝。
		manager.markAgentConversationPromptSubmissionPending(taskId);
		manager.transitionToRunning(taskId);
		await vi.advanceTimersByTimeAsync(10);
		manager.transitionToReview(taskId, "hook", undefined, { domainEventObservedAtEpochMs: Date.now() });
		const stopped = entry.summary;
		expect(stopped.lastAgentConversationUserHandoffObservation?.observedAtMs).toBe(Date.now());
		confirmCorrespondingNativeInput(manager, taskId, "本轮输入", "accepted-before-stop", nativeAcceptedAtMs);
		expect(entry.summary.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted");
		expect(entry.summary.turnOwner).toBe("user");
		expect(entry.summary.liveness).toBe(stopped.liveness);
		expect(entry.summary.userTurnKind).toBe(stopped.userTurnKind);
		expect(entry.summary.reviewReason).toBe(stopped.reviewReason);
		expect(entry.summary.awaitingDispatchedBackgroundWork).toBe(stopped.awaitingDispatchedBackgroundWork);
		expect(entry.summary.agentResponseGenerationTurnSequence).toBe(stopped.agentResponseGenerationTurnSequence);
		expect(entry.summary.lastAgentConversationUserHandoffObservation).toBe(
			stopped.lastAgentConversationUserHandoffObservation,
		);
		expect(entry.summary.currentAgentProcessUserTurnIdleRetentionStarted).toBe(
			stopped.currentAgentProcessUserTurnIdleRetentionStarted,
		);
		expect(outcomes).toEqual([
			{
				status: "delivered_and_submit_confirmed",
				reason: null,
				nativeInputAcceptance: { nativeSessionId: `${taskId}-native`, eventId: "accepted-before-stop" },
			},
		]);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(entry.summary.turnOwner).toBe("user");
		expect(write.mock.calls.filter(([bytes]) => bytes === "\r")).toHaveLength(1);
		expect(outcomes).toHaveLength(1);
	});

	it.each(["pending", "unconfirmed"] as const)(
		"无工具 follow-up 在 %s 时先完成，再确认原生接受，仍保留本轮交棒且只广播用户态",
		async (acceptanceStatus) => {
			const manager = new TerminalSessionManager();
			const taskId = "pending-follow-up-stopped-before-native-acceptance";
			const { entry } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: CLAUDE_READY_PROMPT,
				state: "awaiting_review",
				reviewReason: "hook",
			});
			manager.transitionToRunning(taskId);
			await vi.advanceTimersByTimeAsync(10);
			manager.transitionToReview(taskId, "hook");
			const previousTurn = entry.summary;
			await vi.advanceTimersByTimeAsync(10);
			manager.markAgentConversationPromptSubmissionPending(taskId);
			const nativeAcceptedAtMs = Date.now();
			expect(entry.summary.turnOwner).toBe("user");
			expect(entry.summary.lastAgentConversationUserHandoffObservation).toBe(
				previousTurn.lastAgentConversationUserHandoffObservation,
			);
			await vi.advanceTimersByTimeAsync(acceptanceStatus === "unconfirmed" ? 15_000 : 10);
			const completedAtMs = Date.now();
			const beforeDelayedOldStop = entry.summary;
			manager.transitionToReview(taskId, "hook", undefined, {
				domainEventObservedAtEpochMs: nativeAcceptedAtMs - 1,
			});
			expect(entry.summary).toBe(beforeDelayedOldStop);
			await vi.advanceTimersByTimeAsync(10);
			const onSummary = vi.fn();
			manager.onSummary(onSummary);
			manager.transitionToReview(taskId, "hook", undefined, { domainEventObservedAtEpochMs: completedAtMs });
			const completedTurn = entry.summary;
			expect(completedTurn.agentConversationPromptSubmissionAcceptance?.status).toBe(acceptanceStatus);
			expect(completedTurn.lastAgentConversationUserHandoffObservation).toEqual({
				observedAtMs: completedAtMs,
				signalConfidence: "harness_turn_complete",
				turnSequence: (previousTurn.agentResponseGenerationTurnSequence ?? 0) + 1,
			});
			expect(completedTurn.currentAgentProcessUserTurnIdleRetentionStarted).toEqual({
				stoppedAt: completedAtMs,
				signalConfidence: "harness_turn_complete",
				turnSequence: completedTurn.agentResponseGenerationTurnSequence,
			});
			expect(onSummary).toHaveBeenCalledTimes(1);
			expect(onSummary.mock.calls.every(([summary]) => summary.turnOwner === "user")).toBe(true);
			manager.transitionToReview(taskId, "hook");
			expect(entry.summary).toBe(completedTurn);
			confirmCorrespondingNativeInput(
				manager,
				taskId,
				"本轮输入",
				"accepted-before-follow-up-stop",
				nativeAcceptedAtMs,
			);
			expect(entry.summary.turnOwner).toBe("user");
			expect(entry.summary.agentResponseGenerationTurnSequence).toBe(
				completedTurn.agentResponseGenerationTurnSequence,
			);
			expect(entry.summary.lastAgentConversationUserHandoffObservation).toBe(
				completedTurn.lastAgentConversationUserHandoffObservation,
			);
			expect(entry.summary.currentAgentProcessUserTurnIdleRetentionStarted).toBe(
				completedTurn.currentAgentProcessUserTurnIdleRetentionStarted,
			);
			manager.transitionToReview(taskId, "hook");
			expect(entry.summary.lastAgentConversationUserHandoffObservation).toBe(
				completedTurn.lastAgentConversationUserHandoffObservation,
			);
			await vi.advanceTimersByTimeAsync(10);
			manager.markAgentConversationPromptSubmissionPending(taskId);
			confirmCorrespondingNativeInput(manager, taskId, "真正后续输入", "accepted-after-follow-up-stop");
			expect(entry.summary.turnOwner).toBe("agent");
			expect(entry.summary.agentResponseGenerationTurnSequence).toBe(
				(completedTurn.agentResponseGenerationTurnSequence ?? 0) + 1,
			);
			expect(entry.summary.currentAgentProcessUserTurnIdleRetentionStarted).toBeNull();
		},
	);

	it.each([
		{ currentTurn: "stopped", acceptedNativeAgentTurnIsInProgress: false },
		{ currentTurn: "stopped", acceptedNativeAgentTurnIsInProgress: true },
		{ currentTurn: "parked", acceptedNativeAgentTurnIsInProgress: false },
		{ currentTurn: "parked", acceptedNativeAgentTurnIsInProgress: true },
	] as const)(
		"Codex 读取晚于 $currentTurn，原生回合状态=$acceptedNativeAgentTurnIsInProgress 时按当前状态核验",
		async ({ currentTurn, acceptedNativeAgentTurnIsInProgress }) => {
			const manager = new TerminalSessionManager();
			const taskId = "codex-native-turn-state-after-current-turn-change";
			const { entry, write } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: "model: test\n› ",
				state: "awaiting_review",
				reviewReason: "hook",
			});
			entry.summary.agentId = "codex";
			entry.summary.agentNativeConversationSessionIdentity = {
				sourceAgentId: "codex",
				nativeSessionId: `${taskId}-native`,
				transcriptPath: null,
				observedAt: Date.now(),
			};
			const outcomes: Array<{ status: string; reason: string | null }> = [];
			manager.submitTaskChatInputWhenReady(taskId, "先前已经接受的输入", {
				onDeliveryOutcome: (outcome) => outcomes.push(outcome),
			});
			await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
			expect(write).toHaveBeenCalledWith("SUBMIT[先前已经接受的输入]");
			expect(write.mock.calls.filter(([bytes]) => bytes === "\r")).toHaveLength(1);
			expect(entry.active.programmaticDeliveryReceipt?.phase).toBe("awaiting_submit_confirmation");
			const firstSubmitCarriageReturnAtEpochMs =
				entry.active.programmaticDeliveryReceipt?.firstSubmitCarriageReturnAtEpochMs;
			expect(firstSubmitCarriageReturnAtEpochMs).toBeTypeOf("number");
			manager.transitionToRunning(taskId);
			await vi.advanceTimersByTimeAsync(10);
			if (currentTurn === "stopped") manager.transitionToReview(taskId, "hook");
			else
				expect(
					manager.parkTaskSessionAwaitingDispatchedBackgroundWork(taskId, { label: "较新的后台工作" }).ok,
				).toBe(true);
			entry.summary.agentCurrentWorkPhaseGoalInvalidatedAt = Date.now();
			const beforeRead = entry.summary;
			await vi.advanceTimersByTimeAsync(10);
			const invalidation = vi.spyOn(manager, "invalidateCurrentWorkPhaseGoalAfterDeliveredUserPrompt");
			const disarmRestoration = vi.spyOn(manager, "disarmRestorationContinuationGuard");
			confirmCorrespondingNativeInput(
				manager,
				taskId,
				"先前已经接受的输入",
				"codex-late-native-acceptance",
				Date.now(),
				acceptedNativeAgentTurnIsInProgress,
			);
			expect(entry.summary.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted");
			expect(outcomes).toEqual([
				{
					status: "delivered_and_submit_confirmed",
					reason: null,
					nativeInputAcceptance: { nativeSessionId: `${taskId}-native`, eventId: "codex-late-native-acceptance" },
				},
			]);
			expect(entry.summary.agentConversationPromptSubmissionAcceptance).not.toHaveProperty(
				"acceptedNativeAgentTurnIsInProgress",
			);
			expect(entry.summary.lastEffectiveAgentConversationActivityObservation).not.toHaveProperty(
				"acceptedNativeAgentTurnIsInProgress",
			);
			if (!acceptedNativeAgentTurnIsInProgress) {
				expect(entry.summary.turnOwner).toBe(beforeRead.turnOwner);
				expect(entry.summary.liveness).toBe(beforeRead.liveness);
				expect(entry.summary.userTurnKind).toBe(beforeRead.userTurnKind);
				expect(entry.summary.reviewReason).toBe(beforeRead.reviewReason);
				expect(entry.summary.awaitingDispatchedBackgroundWork).toBe(beforeRead.awaitingDispatchedBackgroundWork);
				expect(entry.summary.currentAgentProcessUserTurnIdleRetentionStarted).toBe(
					beforeRead.currentAgentProcessUserTurnIdleRetentionStarted,
				);
				expect(entry.summary.agentResponseGenerationTurnSequence).toBe(
					beforeRead.agentResponseGenerationTurnSequence,
				);
				expect(entry.summary.agentCurrentWorkPhaseGoalInvalidatedAt).toBe(
					beforeRead.agentCurrentWorkPhaseGoalInvalidatedAt,
				);
				expect(invalidation).toHaveBeenCalledExactlyOnceWith(taskId, firstSubmitCarriageReturnAtEpochMs);
				expect(invalidation).not.toHaveBeenCalledWith(taskId, Date.now());
				expect(disarmRestoration).not.toHaveBeenCalled();
			} else {
				expect(entry.summary.turnOwner).toBe("agent");
				expect(entry.summary.userTurnKind).toBeNull();
				expect(entry.summary.reviewReason).toBeNull();
				expect(entry.summary.awaitingDispatchedBackgroundWork).toBeNull();
				expect(entry.summary.agentCurrentWorkPhaseGoalInvalidatedAt).toBe(Date.now());
			}
			invalidation.mockRestore();
			disarmRestoration.mockRestore();
		},
	);

	it("原生接受发生在真实交棒之后时仍开启新的 Agent 回合", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "native-acceptance-after-prior-turn-handoff";
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		manager.transitionToRunning(taskId);
		await vi.advanceTimersByTimeAsync(10);
		manager.transitionToReview(taskId, "hook");
		const stopped = entry.summary;
		await vi.advanceTimersByTimeAsync(10);
		confirmCorrespondingNativeInput(manager, taskId, "新回合输入", "accepted-after-handoff");
		expect(entry.summary.turnOwner).toBe("agent");
		expect(entry.summary.userTurnKind).toBeNull();
		expect(entry.summary.reviewReason).toBeNull();
		expect(entry.summary.agentResponseGenerationTurnSequence).toBe(
			(stopped.agentResponseGenerationTurnSequence ?? 0) + 1,
		);
		expect(entry.summary.lastAgentConversationUserHandoffObservation).toBe(
			stopped.lastAgentConversationUserHandoffObservation,
		);
	});
});

describe("session-manager · submitTaskChatInputWhenReady（RVF followup 就绪门控投递）", () => {
	beforeEach(() => {
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		ensureInstructionsFileMock.mockClear();
		tuiFreezeWarnings.length = 0;
		tuiFreezeErrors.length = 0;
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("records deferred Kimi guidance only after the matching native input is accepted", async () => {
		const getSession = spawnManagerWithSession(2030);
		const manager = new TerminalSessionManager();
		const taskId = "kimi-deferred-guidance";
		const nativeSessionId = "session_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
		const guidance = "Kanban guidance with asserted relations";
		const deferredPrompt = `${guidance}\n\n# Task\nDo the task`;
		const commitRelationReceipt = vi.fn();
		prepareAgentLaunchMock.mockResolvedValueOnce({
			args: [],
			env: {},
			deferredStartupPromptText: deferredPrompt,
			commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded: commitRelationReceipt,
			sessionSystemPromptSnapshot: {
				harness: "kimi",
				kanbanGuidance: guidance,
				guidanceTemplate: guidance,
				usesCustomGuidance: false,
				extraAppend: null,
				generatedGuidance: [],
				base: { status: "unrecorded", source: null, text: null },
				append: { status: "awaiting_user_prompt", source: "启动用户消息", text: guidance },
				replayNativeBase: null,
			},
		});
		const summary = await manager.startTaskSession({
			taskId,
			agentId: "kimi",
			binary: "kimi",
			args: [],
			cwd: "/tmp",
			prompt: "Do the task",
		});
		manager.applyAgentNativeConversationSessionIdentity(taskId, {
			sourceAgentId: "kimi",
			nativeSessionId,
			transcriptPath: null,
			observedAt: Date.now(),
		});
		const session = getSession();
		if (!session || !summary.runtimeSessionIncarnationId) throw new Error("Missing started Kimi session");
		try {
			session.triggerData("Welcome to Kimi Code\r\n│ > ");
			await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
			expect(session.write).toHaveBeenCalledWith(`SUBMIT[${deferredPrompt}]`);
			expect(session.write).toHaveBeenCalledWith("\r");
			expect(manager.getSummary(taskId)?.sessionSystemPromptSnapshot?.append.status).toBe("awaiting_user_prompt");
			expect(commitRelationReceipt).not.toHaveBeenCalled();
			confirmCorrespondingNativeInput(manager, taskId, "Another input", "different-input");
			expect(commitRelationReceipt).not.toHaveBeenCalled();
			confirmCorrespondingNativeInput(manager, taskId, deferredPrompt, "startup-input");
			expect(manager.getSummary(taskId)?.sessionSystemPromptSnapshot?.append.status).toBe("handed_to_harness");
			confirmCorrespondingNativeInput(manager, taskId, deferredPrompt, "startup-input");
			expect(commitRelationReceipt).toHaveBeenCalledTimes(1);
		} finally {
			manager.stopTaskSession(taskId);
			manager.dispose();
		}
	});

	it.each(["OpenAI Codex\nmodel: loading\n› ", "Do you trust the contents of this directory?\n› 1. Yes"])(
		"交接首发只读当前启动视口，历史提示符不能越过加载门控：%s",
		async (loadingViewport) => {
			const manager = new TerminalSessionManager();
			const screen = { mirrorSnapshot: loadingViewport, state: "running" };
			const { write, entry } = installFakeClaudeEntry(manager, "codex-handover-startup", screen);
			entry.summary.agentId = "codex";
			Object.assign(entry.active, { outputReactionScanBuffer: "已结束的历史\n› " });
			manager.submitTaskChatInputWhenReady("codex-handover-startup", "/plan 读取交接材料", {
				requiresCodexStartupPromptReady: true,
			});
			await vi.advanceTimersByTimeAsync(20_000);
			expect(write).not.toHaveBeenCalled();
			screen.mirrorSnapshot = "model: gpt-test\n› ";
			await vi.advanceTimersByTimeAsync(RECHECK_MS);
			expect(write.mock.calls.filter(([text]) => text.includes("读取交接材料"))).toHaveLength(1);
			(manager as unknown as { entries: Map<string, unknown> }).entries.clear();
			manager.dispose();
		},
	);

	it("交接初始化始终未就绪时零写入，并返回确定未投递的超时", async () => {
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "codex-handover-unready", {
			mirrorSnapshot: "model: loading\n› ",
			state: "awaiting_review",
		});
		entry.summary.agentId = "codex";
		const outcomes: { status: string; reason: string | null }[] = [];
		manager.submitTaskChatInputWhenReady("codex-handover-unready", "/plan 读取交接材料", {
			requiresCodexStartupPromptReady: true,
			idempotencyKey: "handover-unready",
			onDeliveryOutcome: (outcome) => outcomes.push({ status: outcome.status, reason: outcome.reason }),
		});
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
		expect(write).not.toHaveBeenCalled();
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "terminal_prompt_readiness_timeout" }]);
		(manager as unknown as { entries: Map<string, unknown> }).entries.clear();
		manager.dispose();
	});

	it("提示符就绪时：经沉降延时后向 PTY 投递一次（以原始文本委托编码）", async () => {
		const getSession = spawnManagerWithSession(2001);
		const manager = new TerminalSessionManager();
		await startSession(manager, "task-deliver-ready");
		const session = getSession();
		const write = (session as NonNullable<typeof session>).write;

		(session as NonNullable<typeof session>).triggerData(CLAUDE_READY_SCREEN);
		const accepted = manager.submitTaskChatInputWhenReady("task-deliver-ready", "继续 RVF");
		expect(accepted).not.toBeNull();
		// 沉降期内不立即写（这正是修复点：避免 Stop 后 TUI 重绘态下立即写导致 CR 被吞）。
		expect(write).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");

		manager.stopTaskSession("task-deliver-ready");
	});

	it("Claude 2.1.353 新终端首屏只有淡色提示，首次交接不需按键即可提交", async () => {
		const getSession = spawnManagerWithSession(2101);
		const manager = new TerminalSessionManager();
		const taskId = "fresh-claude";
		await startSession(manager, taskId);
		const session = getSession();
		if (!session) throw new Error("缺少测试终端");
		// 实屏输入区域的 ANSI 回放，提示符不带 dim，光标回到首个正文单元格。
		const rule = "─".repeat(80);
		session.triggerData(`${rule}\r\n❯\u00a0\u001b[2mTry "how do I log an error?"\u001b[22m\r\n${rule}\u001b[2;3H`);
		const text = "KANBAN_MAIN_SESSION_HANDOVER_REPORT:test:report:0\n请读取 HANDOVER.md";
		manager.submitTaskChatInputWhenReady(taskId, text, { validateBeforeTerminalWrite: async () => {} });
		await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
		expect(session.write.mock.calls).toEqual([[`SUBMIT[${text}]`], ["\r"]]);
		manager.stopTaskSession(taskId);
	});

	it.each([
		"baseline",
		"live",
		"read_error",
		"open_missing",
		"other_path",
		"resume",
		"initial",
		"partial",
		"duplicate",
		"old",
		"different",
		"attributed",
	])("Claude 首次 CR 前转录不存在时仍须确证本代唯一新输入（%s）", async (scenario) => {
		const getSession = spawnManagerWithSession(2102);
		const manager = new TerminalSessionManager();
		const taskId = "claude-before-transcript";
		const transcriptPath = "/isolated/first.jsonl";
		const nativeSessionId = "first";
		if (scenario === "resume")
			prepareAgentLaunchMock.mockResolvedValueOnce({
				binary: "claude",
				args: [],
				env: {},
				resumesPriorAgentConversation: true,
			});
		const read = vi.spyOn(nativeActivity, "readNativeAgentConversationActivity").mockRejectedValue(
			Object.assign(new Error("stat"), {
				code: scenario === "read_error" ? "EACCES" : "ENOENT",
				syscall: scenario === "open_missing" ? "open" : "stat",
				path: scenario === "other_path" ? "/other" : transcriptPath,
			}),
		);
		try {
			await manager.startTaskSession({
				taskId,
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/isolated",
				prompt: scenario === "initial" ? "initial" : "",
			});
			const summary = manager.applyAgentNativeConversationSessionIdentity(taskId, {
				nativeSessionId,
				sourceAgentId: "claude",
				transcriptPath,
				observedAt: Date.now(),
			});
			const runtimeSessionIncarnationId = summary?.runtimeSessionIncarnationId;
			if (!runtimeSessionIncarnationId) throw new Error("缺少会话代际");
			getSession()?.triggerData(CLAUDE_READY_SCREEN);
			const onDeliveryOutcome = vi.fn();
			manager.submitTaskChatInputWhenReady(taskId, "交接材料", { onDeliveryOutcome });
			await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
			expect(getSession()?.write).toHaveBeenLastCalledWith("\r");
			expect(read).toHaveBeenCalled();
			const event = {
				eventId: "claude:first:new",
				observedAtMs: Date.now() - (scenario === "old" ? 2000 : 0),
				submittedPromptText: scenario === "different" ? "别的内容" : "交接材料",
			};
			if (scenario === "attributed")
				manager.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, event.eventId);
			if (scenario === "live")
				manager.confirmAcceptedAgentConversationInput(taskId, {
					runtimeSessionIncarnationId,
					nativeSessionId,
					...event,
				});
			else
				manager.reconcileAcceptedAgentConversationInputsAlreadyPresentWhenActivityBaselineWasEstablished(taskId, {
					runtimeSessionIncarnationId,
					nativeSessionId,
					baselineCoversWholeIncarnation: scenario !== "partial",
					acceptedUserInputs: scenario === "duplicate" ? [event, { ...event, eventId: "another" }] : [event],
				});
			if (scenario === "different" || scenario === "partial" || scenario === "duplicate")
				manager.confirmAcceptedAgentConversationInput(taskId, {
					runtimeSessionIncarnationId,
					nativeSessionId,
					eventId: "claude:first:later",
					observedAtMs: Date.now(),
					submittedPromptText: "交接材料",
				});
			if (scenario === "baseline" || scenario === "live")
				expect(onDeliveryOutcome).toHaveBeenCalledExactlyOnceWith({
					status: "delivered_and_submit_confirmed",
					reason: null,
					nativeInputAcceptance: { nativeSessionId, eventId: event.eventId },
				});
			else expect(onDeliveryOutcome).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
			manager.stopTaskSession(taskId);
		}
	});

	it("起初未就绪、之后变就绪：仅在变就绪后的轮询写入", async () => {
		const getSession = spawnManagerWithSession(2002);
		const manager = new TerminalSessionManager();
		await startSession(manager, "task-deliver-later");
		const session = getSession();
		const write = (session as NonNullable<typeof session>).write;

		// 未触发任何提示符输出 → 扫描缓冲与镜像皆无就绪信号。
		manager.submitTaskChatInputWhenReady("task-deliver-later", "继续 RVF");

		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(RECHECK_MS);
		expect(write).not.toHaveBeenCalled();

		// 现在渲染出输入框 → 下一次轮询命中就绪。
		(session as NonNullable<typeof session>).triggerData(CLAUDE_READY_SCREEN);
		await vi.advanceTimersByTimeAsync(RECHECK_MS);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");

		manager.stopTaskSession("task-deliver-later");
	});

	it("始终未就绪：deadline 到点不再无条件强写，转终态 delivery_failed{terminal_prompt_readiness_timeout}", async () => {
		// 形态 3 的行为反转。旧实现在这里 best-effort 强写，于是「TUI 从没就绪过」永远不会成为失败，
		// 调用方拿到的回执与真实情况脱节；文本还被泼进一个未知形态的界面。
		const getSession = spawnManagerWithSession(2003);
		const manager = new TerminalSessionManager();
		await startSession(manager, "task-deliver-deadline");
		const session = getSession();
		const write = (session as NonNullable<typeof session>).write;

		const outcomes: { status: string; reason: string | null }[] = [];
		manager.submitTaskChatInputWhenReady("task-deliver-deadline", "继续 RVF", {
			idempotencyKey: "key-readiness-timeout",
			onDeliveryOutcome: (outcome) => {
				outcomes.push({ status: outcome.status, reason: outcome.reason });
			},
		});
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);

		const pasteSubmissions = write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["));
		expect(pasteSubmissions).toHaveLength(0);
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "terminal_prompt_readiness_timeout" }]);
		expect(tuiFreezeErrors.some((line) => line.includes("reason=terminal_prompt_readiness_timeout"))).toBe(true);

		manager.stopTaskSession("task-deliver-deadline");
	});

	it("投递窗口内 session 结束（stopTaskSession 清定时器）：不再写入", async () => {
		const getSession = spawnManagerWithSession(2004);
		const manager = new TerminalSessionManager();
		await startSession(manager, "task-deliver-stopped");
		const session = getSession();
		const write = (session as NonNullable<typeof session>).write;

		manager.submitTaskChatInputWhenReady("task-deliver-stopped", "继续 RVF");
		// stopTaskSession 的 teardown 会清掉 taskChatInputDeliveryTimer（本次修复新增的清理点之一）。
		manager.stopTaskSession("task-deliver-stopped");
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
		expect(write).not.toHaveBeenCalled();
	});

	// 通道切换会停掉当前 PTY 会话再用另一条通道重开。停会话的那一刻，任何在途的程序化投递
	// 都必须当场落定——否则它的等待者（RVF / `kanban task message --wait-for-terminal-status`）
	// 会一直挂到下次 runtime 启动清扫，违反投递账本「唯一非终态必然有界收敛」的不变量。
	// 这条走的是 stopTaskSession 这条通用出口，故对「用户手动 Stop」「回收」「通道切换」一体生效。
	it("停会话时把在途程序化投递当场落定为 delivery_failed{session_ended_before_delivery}", async () => {
		spawnManagerWithSession(2050);
		const manager = new TerminalSessionManager();
		await startSession(manager, "task-deliver-stopped-receipt");

		const outcomes: { status: string; reason: string | null }[] = [];
		const onDeliveryOutcome = (outcome: { status: string; reason: string | null }): void => {
			outcomes.push(outcome);
		};
		manager.submitTaskChatInputWhenReady("task-deliver-stopped-receipt", "继续 RVF", {
			idempotencyKey: "key-stopped-receipt",
			onDeliveryOutcome,
		});
		expect(outcomes).toEqual([]);

		manager.stopTaskSession("task-deliver-stopped-receipt");
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "session_ended_before_delivery" }]);

		// 落定是一次性的：后续推进时间不会再补发第二条结论。
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
		expect(outcomes).toHaveLength(1);
	});

	// enter 守卫（awaitingCodexPromptAfterEnter）的语义是「刚刚发过回车、下一个 prompt-ready 该被消费」，
	// 所以它必须跟着**提交 CR** 置位，而不是跟着 paste 框架。分离写之后这两件事相差最多一个摄入等待窗
	// （1.5s）：窗内 codex 的 paste 回显会重画行首 `›`、触发 prompt-ready，若守卫已提前武装，那一帧就会被
	// 当成「回车已发」，把 awaiting_review 误翻成 running——而消息其实一个字节都还没提交。
	it("Codex：awaitingCodexPromptAfterEnter 跟着提交 CR 置位，摄入等待窗内不武装", async () => {
		const getSession = spawnManagerWithSession(2005);
		const manager = new TerminalSessionManager();
		await startSession(manager, "task-deliver-codex", { agentId: "codex" });
		const session = getSession();
		const write = (session as NonNullable<typeof session>).write;
		const readAwaitingFlag = (): boolean | undefined =>
			(
				manager as unknown as {
					entries: Map<string, { active: { awaitingCodexPromptAfterEnter: boolean } | null }>;
				}
			).entries.get("task-deliver-codex")?.active?.awaitingCodexPromptAfterEnter;

		// 当前空框须含 dim 占位文案，光标停在用户内容起点。
		(session as NonNullable<typeof session>).triggerData(
			"OpenAI Codex (v1.0.0)\r\n› \u001b[2mAsk Codex to do anything\u001b[0m\r\u001b[2C",
		);
		manager.submitTaskChatInputWhenReady("task-deliver-codex", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["))).toHaveLength(1);
		// 摄入等待窗内：CR 尚未写出 ⇒ enter 守卫必须仍未武装。
		expect(write.mock.calls.some((call) => String(call[0]) === "\r")).toBe(false);
		expect(readAwaitingFlag()).toBe(false);

		// 摄入预算耗尽 ⇒ 提交 CR 单独写出 ⇒ 此刻才置位。
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);
		expect(write.mock.calls.some((call) => String(call[0]) === "\r")).toBe(true);
		expect(readAwaitingFlag()).toBe(true);

		manager.stopTaskSession("task-deliver-codex");
	});

	it("无活跃 session：返回 null 且不写入", async () => {
		const manager = new TerminalSessionManager();
		const result = manager.submitTaskChatInputWhenReady("nonexistent", "继续 RVF");
		expect(result).toBeNull();
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
	});

	it("反应引擎关闭时：经永远在线的镜像快照判定就绪并投递", async () => {
		// autoContinue=false → outputReactionScanBuffer 为 null，就绪判定回退到 terminalStateMirror 快照。
		// 用受控的 fake mirror 保证 fake-timer 下确定性（避免 await 真实 headless xterm 写回调）。
		const manager = new TerminalSessionManager();
		const write = vi.fn();
		// state:"running" → resolveSessionFacets 解析出 turnOwner:"agent"，使 A2 idle 兜底门控关闭，
		// 本例就绪走镜像快照命中（"prompt"），不被 quiet 兜底抢跑。
		const summary = {
			taskId: "task-deliver-mirror",
			agentId: "claude",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary;
		const entry = {
			summary,
			active: {
				session: { write },
				outputReactionScanBuffer: null,
				deferredStartupPromptText: null,
				lastUserInputAt: null,
				taskChatInputDeliveryTimer: null,
				taskChatInputDeliveryGeneration: 0,
				inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
				ptyOutputChunkArrivalSequenceNumber: 0,
				awaitingCodexPromptAfterEnter: false,
			},
			terminalStateMirror: {
				getSnapshot: async () => ({ snapshot: CLAUDE_READY_PROMPT, cols: 80, rows: 24 }),
				getViewportSnapshot: async () => ({ snapshot: CLAUDE_READY_PROMPT, cols: 80, rows: 24 }),
				getScreenSnapshot: async () => toScreenSnapshot(CLAUDE_READY_PROMPT),
			},
			listenerIdCounter: 1,
			listeners: new Map(),
		};
		(manager as unknown as { entries: Map<string, typeof entry> }).entries.set("task-deliver-mirror", entry);

		const accepted = manager.submitTaskChatInputWhenReady("task-deliver-mirror", "继续 RVF");
		expect(accepted).not.toBeNull();
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");
	});

	// 形态 1 回归守卫（2026-08-08 事故）：Claude v2.1.226+ 把输入框改成「整行 U+2500 横线 + `❯`」，
	// 旧的提示符正则对它恒不命中，于是 readiness 的 "prompt" 通道对当前 Claude 永久失效。
	// 结构判定（读镜像 buffer 行、判「有被边界线夹住且首行以提示符开头的区域」）必须在此命中并投递，
	// 而不是拖满 60s deadline——那正是「消息在输入框里躺了 49 分钟」的第一层成因。
	it("形态 1：当前版 Claude 渲染（❯ + 长横线）经结构判定就绪并投递，不拖到 deadline", async () => {
		const manager = new TerminalSessionManager();
		const write = vi.fn();
		// state:"running" → turnOwner:"agent"，关掉 A2 quiet 兜底，确保本例只能靠 "prompt" 通道命中。
		const summary = {
			taskId: "task-deliver-current-rendering",
			agentId: "claude",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary;
		// 真机形态：横线宽度 == cols，提示符是 `❯` + U+00A0，框下面还有状态行。
		const boundary = "─".repeat(80);
		const currentRenderingViewport = ["  ⏺ 上一轮 agent 输出", boundary, "❯ ", boundary, "  ⏸ manual mode on"].join(
			"\n",
		);
		const entry = {
			summary,
			active: {
				session: { write },
				outputReactionScanBuffer: null,
				deferredStartupPromptText: null,
				lastUserInputAt: null,
				taskChatInputDeliveryTimer: null,
				taskChatInputDeliveryGeneration: 0,
				inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
				ptyOutputChunkArrivalSequenceNumber: 0,
				awaitingCodexPromptAfterEnter: false,
			},
			terminalStateMirror: {
				getSnapshot: async () => ({ snapshot: currentRenderingViewport, cols: 80, rows: 24 }),
				getViewportSnapshot: async () => ({ snapshot: currentRenderingViewport, cols: 80, rows: 24 }),
				getScreenSnapshot: async () => toScreenSnapshot(currentRenderingViewport),
			},
			listenerIdCounter: 1,
			listeners: new Map(),
		};
		(manager as unknown as { entries: Map<string, typeof entry> }).entries.set(
			"task-deliver-current-rendering",
			entry,
		);

		const accepted = manager.submitTaskChatInputWhenReady("task-deliver-current-rendering", "继续 RVF");
		expect(accepted).not.toBeNull();
		await vi.advanceTimersByTimeAsync(SETTLE_MS);

		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");
	});

	// 结构判定不得把 agent 输出里的装饰性横线当成输入框——那会把投递写进正在出输出的非就绪窗口，
	// 正是「粘贴了但 CR 被吞、不发送」那个竞态。没有提示符行就不算框。
	it("形态 1 反向：只有装饰性横线、没有提示符行 → 结构判定不命中，不提前投递", async () => {
		const manager = new TerminalSessionManager();
		const write = vi.fn();
		const summary = {
			taskId: "task-decorative-rules",
			agentId: "claude",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary;
		const boundary = "─".repeat(80);
		const decorativeOnlyViewport = [boundary, "  agent 正在打印一张表格", boundary, "  还在出输出"].join("\n");
		const entry = {
			summary,
			active: {
				session: { write },
				outputReactionScanBuffer: null,
				deferredStartupPromptText: null,
				lastUserInputAt: null,
				taskChatInputDeliveryTimer: null,
				taskChatInputDeliveryGeneration: 0,
				inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
				ptyOutputChunkArrivalSequenceNumber: 0,
				awaitingCodexPromptAfterEnter: false,
			},
			terminalStateMirror: {
				getSnapshot: async () => ({ snapshot: decorativeOnlyViewport, cols: 80, rows: 24 }),
				getViewportSnapshot: async () => ({ snapshot: decorativeOnlyViewport, cols: 80, rows: 24 }),
				getScreenSnapshot: async () => toScreenSnapshot(decorativeOnlyViewport),
			},
			listenerIdCounter: 1,
			listeners: new Map(),
		};
		(manager as unknown as { entries: Map<string, typeof entry> }).entries.set("task-decorative-rules", entry);

		manager.submitTaskChatInputWhenReady("task-decorative-rules", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).not.toHaveBeenCalled();

		// 到 deadline 也不写：装饰性横线不是输入框，硬写就是把 paste 泼进正在出输出的屏幕。
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
		expect(write).not.toHaveBeenCalled();
	});

	it("镜像就绪只看当前视口：提示符仅存在于 scrollback 历史时不判就绪（仅 deadline 兜底）", async () => {
		// Issue 1 回归守卫：getSnapshot() 含完整 scrollback，历史里早先出现过的提示符框不能让「当前屏」误判就绪。
		// 构造 rows=5 的快照：开头 3 行是就绪提示符框（位于 scrollback 历史），最后 5 行（= 当前视口）是
		// 正在出输出、无提示符。若就绪判定看完整快照会误判 true（旧 bug）；只看最后 rows 行则判 false。
		const manager = new TerminalSessionManager();
		const write = vi.fn();
		// state:"running" → turnOwner:"agent" 关闭 A2 idle 兜底，使本例保持「视口无提示符 → 仅 deadline 兜底」
		// 的原始意图（否则 quiet 兜底会在 SETTLE 即判就绪、抢在 deadline 之前写入）。
		const summary = {
			taskId: "task-deliver-viewport",
			agentId: "claude",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary;
		const midOutputViewport = [
			"正在执行第 1 步…",
			"正在执行第 2 步…",
			"正在执行第 3 步…",
			"正在执行第 4 步…",
			"正在执行第 5 步…",
		].join("\n");
		const snapshotWithPromptOnlyInScrollback = `${CLAUDE_READY_PROMPT}\n${midOutputViewport}`;
		const entry = {
			summary,
			active: {
				session: { write },
				outputReactionScanBuffer: null,
				deferredStartupPromptText: null,
				lastUserInputAt: null,
				taskChatInputDeliveryTimer: null,
				taskChatInputDeliveryGeneration: 0,
				inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
				ptyOutputChunkArrivalSequenceNumber: 0,
				awaitingCodexPromptAfterEnter: false,
			},
			// 真实 mirror 的 getViewportSnapshot 只序列化活动屏（scrollback:0）——提示符框只存在于
			// scrollback 时视口里没有它。fake 按同一契约分别给出「全量」与「视口」两份内容；就绪判定
			// 若（回归地）改回读全量 getSnapshot 会误判就绪、在 deadline 之前写入，本测试即失败。
			terminalStateMirror: {
				getSnapshot: async () => ({ snapshot: snapshotWithPromptOnlyInScrollback, cols: 80, rows: 5 }),
				getViewportSnapshot: async () => ({ snapshot: midOutputViewport, cols: 80, rows: 5 }),
				// 结构判定同样只看活动屏：提示符只在 scrollback 里时，行快照里也不该有它。
				getScreenSnapshot: async () => toScreenSnapshot(midOutputViewport),
			},
			listenerIdCounter: 1,
			listeners: new Map(),
		};
		(manager as unknown as { entries: Map<string, typeof entry> }).entries.set("task-deliver-viewport", entry);

		manager.submitTaskChatInputWhenReady("task-deliver-viewport", "继续 RVF");
		// 视口（最后 5 行）无提示符 → 不就绪 → 沉降后及随后的轮询都不写。
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(RECHECK_MS);
		expect(write).not.toHaveBeenCalled();
		// 始终非就绪 → 一个字节都不写，最终以 terminal_prompt_readiness_timeout 收尾。
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
		expect(write).not.toHaveBeenCalled();
		expect(tuiFreezeErrors.some((line) => line.includes("reason=terminal_prompt_readiness_timeout"))).toBe(true);
	});

	it("扫描缓冲里的陈旧提示符不判就绪：Claude 正在出输出时不提前投递（仅 deadline 兜底）", async () => {
		// 回归守卫：outputReactionScanBuffer 是 16K 滚动窗口，只追加、只从左截断、**从不按回合清空**，
		// 因此是 scrollback 形状的证据而非「当前屏」。生产中（autoContinue 默认开）它对 claude 恒非 null，
		// 一次真实 idle 提示符进窗口后会让就绪判定在 agent 正在重绘期间仍判 "prompt"，投递写进重绘中的
		// TUI —— 就是「粘贴了但 CR 被吞、不发送」的竞态。就绪必须只由当前活动屏（结构判定 / 视口正则）决定。
		const manager = new TerminalSessionManager();
		const write = vi.fn();
		// state:"running" → turnOwner:"agent"，关掉 A2 quiet 兜底，使本例只可能经 "prompt" 通道提前写。
		const summary = {
			taskId: "task-stale-scan-buffer",
			agentId: "claude",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary;
		const boundary = "─".repeat(80);
		// 缓冲里先有一帧真实 idle 输入框（当前版渲染），随后 agent 又开始出输出——但框还没被挤出窗口。
		const scanBufferWithStalePrompt = [
			"  ⏺ 上一轮结束",
			boundary,
			"❯ ",
			boundary,
			"  ⏸ manual mode on",
			"  ⏺ 新一轮开始：正在执行第 1 步…",
			"  ⏺ 正在执行第 2 步…",
		].join("\n");
		// 当前活动屏正在出输出：既无输入框结构、也无提示符字符。
		const midOutputViewport = ["  ⏺ 正在执行第 3 步…", "  ⏺ 正在执行第 4 步…", "  ⏺ 正在执行第 5 步…"].join("\n");
		const entry = {
			summary,
			active: {
				session: { write },
				// 关键：非 null 且含陈旧提示符——生产中启用 output-reaction 时的真实形态。
				outputReactionScanBuffer: scanBufferWithStalePrompt,
				outputReactionEngine: null,
				outputReactionSession: null,
				deferredStartupPromptText: null,
				lastUserInputAt: null,
				taskChatInputDeliveryTimer: null,
				taskChatInputDeliveryGeneration: 0,
				inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
				ptyOutputChunkArrivalSequenceNumber: 0,
				awaitingCodexPromptAfterEnter: false,
			},
			terminalStateMirror: {
				getSnapshot: async () => ({ snapshot: midOutputViewport, cols: 80, rows: 3 }),
				getViewportSnapshot: async () => ({ snapshot: midOutputViewport, cols: 80, rows: 3 }),
				getScreenSnapshot: async () => toScreenSnapshot(midOutputViewport),
			},
			listenerIdCounter: 1,
			listeners: new Map(),
		};
		(manager as unknown as { entries: Map<string, typeof entry> }).entries.set("task-stale-scan-buffer", entry);

		manager.submitTaskChatInputWhenReady("task-stale-scan-buffer", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(RECHECK_MS);
		expect(write).not.toHaveBeenCalled();

		// 始终非就绪 → 一个字节都不写（旧实现在这里 deadline 强写，via=deadline-fallback）。
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
		expect(write).not.toHaveBeenCalled();
		expect(tuiFreezeWarnings.some((line) => line.includes("task-chat-input-delivered"))).toBe(false);
		expect(tuiFreezeErrors.some((line) => line.includes("reason=terminal_prompt_readiness_timeout"))).toBe(true);
	});

	it("Codex：历史扫描提示符不能证明当前输入框为空，原生不可用时不写 PTY", async () => {
		const manager = new TerminalSessionManager();
		const write = vi.fn();
		const summary = {
			taskId: "task-codex-scan-fast-path",
			agentId: "codex",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary;
		const entry = {
			summary,
			active: {
				session: { write },
				outputReactionScanBuffer: "OpenAI Codex (v1.0.0)\n› ",
				outputReactionEngine: null,
				outputReactionSession: null,
				deferredStartupPromptText: null,
				lastUserInputAt: null,
				taskChatInputDeliveryTimer: null,
				taskChatInputDeliveryGeneration: 0,
				inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
				ptyOutputChunkArrivalSequenceNumber: 0,
				awaitingCodexPromptAfterEnter: false,
			},
			// 当前视口没有活动输入框；扫描缓冲中的旧提示符不能作为判空依据。
			terminalStateMirror: {
				getSnapshot: async () => ({ snapshot: "正在执行…", cols: 80, rows: 3 }),
				getViewportSnapshot: async () => ({ snapshot: "正在执行…", cols: 80, rows: 3 }),
				getScreenSnapshot: async () => toScreenSnapshot("正在执行…"),
			},
			listenerIdCounter: 1,
			listeners: new Map(),
		};
		(manager as unknown as { entries: Map<string, typeof entry> }).entries.set("task-codex-scan-fast-path", entry);

		manager.submitTaskChatInputWhenReady("task-codex-scan-fast-path", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).not.toHaveBeenCalled();
		expect(entry.summary).toMatchObject({
			terminalDeliveryContention: { waitingForHumanBecauseAutomaticPreemptionIsUnavailable: true },
		});
	});

	it("无 TUI 就绪预测的终端 agent（droid）：经沉降后立即投递，不拖到 deadline", async () => {
		// Issue 3 回归守卫：droid / kiro 等没有提示符就绪信号的终端 agent，就绪判定应返回 true（立即投递），
		// 而非一律落到 60s deadline——后者相对就绪门控前的即时写是回归。
		const getSession = spawnManagerWithSession(2006);
		const manager = new TerminalSessionManager();
		await startSession(manager, "task-deliver-droid", { agentId: "droid" });
		const session = getSession();
		const write = (session as NonNullable<typeof session>).write;

		// 不渲染任何提示符框（droid 本就没有可探测的就绪信号）。
		manager.submitTaskChatInputWhenReady("task-deliver-droid", "继续 RVF");
		expect(write).not.toHaveBeenCalled();
		// 沉降后即就绪（无预测 → true）→ 立即写入，无需等 deadline。
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");

		manager.stopTaskSession("task-deliver-droid");
	});

	it("跨 await 的 last-write-wins：在途旧投递被新投递取代后不写旧文本，只写最新一次", async () => {
		// Issue 2 回归守卫：旧 attempt 已过定时器、正 await resolveInteractivePromptReadiness 时，
		// 新的 submitTaskChatInputWhenReady 自增代际令旧 attempt 在 await 返回后放弃；最终只投递最新文本一次。
		const manager = new TerminalSessionManager();
		const write = vi.fn();
		// state:"running" → turnOwner:"agent"（本例就绪走镜像快照命中，与 A2 兜底无关，仅保真）。
		const summary = {
			taskId: "task-deliver-lww",
			agentId: "claude",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary;
		// 受控 mirror：getScreenSnapshot（就绪判定实际 await 的方法）返回一个直到我们放行才 resolve
		// 的 promise，模拟「旧 attempt 卡在 await 中」。
		let releaseFirstSnapshot: (() => void) | null = null;
		let snapshotCalls = 0;
		const entry = {
			summary,
			active: {
				session: { write },
				outputReactionScanBuffer: null,
				deferredStartupPromptText: null,
				lastUserInputAt: null,
				taskChatInputDeliveryTimer: null,
				taskChatInputDeliveryGeneration: 0,
				inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
				ptyOutputChunkArrivalSequenceNumber: 0,
				awaitingCodexPromptAfterEnter: false,
			},
			terminalStateMirror: {
				getSnapshot: async () => ({ snapshot: CLAUDE_READY_PROMPT, cols: 80, rows: 24 }),
				getViewportSnapshot: async () => ({ snapshot: CLAUDE_READY_PROMPT, cols: 80, rows: 24 }),
				getScreenSnapshot: async () => {
					snapshotCalls += 1;
					if (snapshotCalls === 1) {
						// 第一次（旧投递的 attempt）：挂起，直到测试放行——期间安排第二次投递取代它。
						await new Promise<void>((resolve) => {
							releaseFirstSnapshot = resolve;
						});
					}
					return toScreenSnapshot(CLAUDE_READY_PROMPT);
				},
			},
			listenerIdCounter: 1,
			listeners: new Map(),
		};
		(manager as unknown as { entries: Map<string, typeof entry> }).entries.set("task-deliver-lww", entry);

		// 旧投递：沉降后其 attempt 进入 getSnapshot await 并挂起。
		manager.submitTaskChatInputWhenReady("task-deliver-lww", "旧消息");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).not.toHaveBeenCalled();
		expect(snapshotCalls).toBe(1);
		expect(releaseFirstSnapshot).not.toBeNull();

		// 新投递：自增代际，作废在途旧 attempt。
		manager.submitTaskChatInputWhenReady("task-deliver-lww", "新消息");

		// 放行旧 attempt 的 await：它复查代际不再相等 → 放弃，不写「旧消息」、不重排。
		(releaseFirstSnapshot as unknown as () => void)();
		await Promise.resolve();
		await Promise.resolve();
		expect(write).not.toHaveBeenCalled();

		// 新投递沉降后命中就绪 → 只写「新消息」一次。
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[新消息]");
	});

	it("终端静默与 user 回合不能替代输入就绪证明，无匹配提示符时不投递", async () => {
		// 真实 RVF 现场的稳健兜底：镜像视口未呈现可匹配的 idle 框（scanBuffer 也为 null）→ predicate 整窗不命中。
		// state:"awaiting_review" → turnOwner:"user"（agent 已让出回合）；lastOutputAt:null → 视为已字节静默。
		// 两者只说明进程待命，不能替代输入框或原生就绪证明。
		const manager = new TerminalSessionManager();
		const { write } = installFakeClaudeEntry(manager, "task-deliver-quiet", {
			mirrorSnapshot: "正在收尾，本视口没有可匹配的输入框…",
			state: "awaiting_review",
			reviewReason: "exit",
			lastOutputAt: null,
		});

		manager.submitTaskChatInputWhenReady("task-deliver-quiet", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
		expect(write).not.toHaveBeenCalled();
		expect(tuiFreezeWarnings.some((message) => message.includes("via=output-quiet"))).toBe(false);
	});

	// 形态 3：让路判据从「距上次击键不足 8s」换成读框。旧判据分不出「刚敲完回车提交了」（框已空，
	// 正该投）与「打了一半停下来想」（框非空，一个字节都不能写），于是前者白等 8s、后者被强写插字。
	it("框空即放行：用户刚敲过但内容已提交（输入侧账本为空）→ 不再白等 8s 抑制窗，沉降后即投递", async () => {
		const manager = new TerminalSessionManager();
		const { write } = installFakeClaudeEntry(manager, "task-deliver-clear-box", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			// 刚刚才敲过（旧判据下必让路），但账本里没有未提交内容 —— 因为那一敲是回车、消息已提交。
			lastUserInputAt: Date.now(),
		});

		manager.submitTaskChatInputWhenReady("task-deliver-clear-box", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");
		expect(tuiFreezeWarnings.some((m) => m.includes("via=prompt-ready"))).toBe(true);
	});

	it("争用挂起：框非空且人在场 → 一个字节都不写、不抢占，预算耗尽转 delivery_failed{human_terminal_contention_timeout}", async () => {
		const manager = new TerminalSessionManager();
		const trackerWithHalfTypedSentence = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerWithHalfTypedSentence,
			Buffer.from("我正在打一半", "utf8"),
			Date.now(),
		);
		const { write, entry } = installFakeClaudeEntry(manager, "task-contention-hold", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastUserInputAt: Date.now(),
			inputBoxOccupancyTracker: trackerWithHalfTypedSentence,
		});
		let preemptiveStashCalls = 0;
		const outcomes: { status: string; reason: string | null }[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-hold", "继续 RVF", {
			idempotencyKey: "key-contention-hold",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
			mayAutoStashAbsentHumanInputBox: true,
			preemptivelyStashHumanInputBox: async () => {
				preemptiveStashCalls += 1;
				return "stashed_into_prompt_library" as const;
			},
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).not.toHaveBeenCalled();
		// 挂起必须看得见：派生 sidecar 上了会话广播，且明说「不会自动放行、等你处理」。
		expect(entry.summary.terminalDeliveryContention).toEqual({
			pendingProgrammaticDeliveryCount: 1,
			inputBoxHasUncommittedText: true,
			waitingForHumanBecauseAutomaticPreemptionIsUnavailable: true,
		});

		// 人一直在场（每拍刷新 lastUserInputAt）→ 恒不抢占，一直挂到预算耗尽。
		for (
			let elapsed = SETTLE_MS;
			elapsed < DEADLINE_PLUS_MAX_YIELD_MS + RECHECK_MS && outcomes.length === 0;
			elapsed += RECHECK_MS
		) {
			entry.active.lastUserInputAt = Date.now();
			await vi.advanceTimersByTimeAsync(RECHECK_MS);
		}
		expect(preemptiveStashCalls).toBe(0);
		expect(write).not.toHaveBeenCalled();
		expect(outcomes).toEqual([
			{
				status: "delivery_failed",
				reason: "human_terminal_contention_timeout",
				failureNote: expect.stringContaining("尚未提交的输入"),
			},
		]);
		// 收尾后不再有人在等这个框，挂起可见性必须随之消失。
		expect(entry.summary.terminalDeliveryContention ?? null).toBeNull();
	});

	it("自动暂存抢占：框非空但人不在场 → 先把人类输入无损存进 Prompt Library，清框后的下一拍才投递", async () => {
		const manager = new TerminalSessionManager();
		const trackerWithAbandonedSentence = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerWithAbandonedSentence,
			Buffer.from("走开前留下的半句", "utf8"),
			Date.now(),
		);
		const { write, entry } = installFakeClaudeEntry(manager, "task-contention-preempt", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			// 很久没敲过 = 人不在场（判据窗是分钟量级）。
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerWithAbandonedSentence,
		});
		let preemptiveStashCalls = 0;

		manager.submitTaskChatInputWhenReady("task-contention-preempt", "继续 RVF", {
			mayAutoStashAbsentHumanInputBox: true,
			preemptivelyStashHumanInputBox: async () => {
				preemptiveStashCalls += 1;
				// 真实执行者写库成功后会转发 Ctrl+S 清框；账本随之作废，这里等价模拟。
				resetTerminalInputBoxOccupancyTrackerComposition(trackerWithAbandonedSentence);
				return "stashed_into_prompt_library" as const;
			},
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		// 抢占这一拍只暂存、不写：清框后要重新走完整判定（就绪 + 读框）再投。
		expect(preemptiveStashCalls).toBe(1);
		expect(write).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(RECHECK_MS);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");
		expect(preemptiveStashCalls).toBe(1);
		expect(entry.summary.terminalDeliveryContention ?? null).toBeNull();
	});

	// 抢占的授权前提是「人不在场」，但那是**进入抢占前**的读数：抢占执行者要跨读框沉降、prompt library
	// 文件锁与落盘，回来时框已经被清了。人在这段窗口里回到终端开始打字，就成了「人在场时机器动了框」——
	// 本轮的核心不变量被破坏。守卫下沉到链路上最后一个由 manager 说了算的点（转发清框键那一刻）。
	it("抢占在途人回到终端打字 → 转发清框被前提闩拒掉，投递退回挂起而不是照写", async () => {
		const manager = new TerminalSessionManager();
		const trackerWithAbandonedSentence = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerWithAbandonedSentence,
			Buffer.from("走开前留下的半句", "utf8"),
			Date.now(),
		);
		const { write, entry } = installFakeClaudeEntry(manager, "task-contention-human-returned", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerWithAbandonedSentence,
		});
		const forwardResults: boolean[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-human-returned", "继续 RVF", {
			mayAutoStashAbsentHumanInputBox: true,
			// 真实执行者的形状：写库成功后经 manager 转发清框，并把转发结果当作自己的返回值
			// （「入库且框已清」才算放行）。这里在转发之前让人回到终端敲一下字。
			preemptivelyStashHumanInputBox: async (taskId) => {
				entry.active.lastUserInputAt = Date.now();
				const cleared = manager.forwardStashKeyToClearTaskTerminalInputBox(
					taskId,
					entry.active.terminalSessionIncarnationToken,
				);
				forwardResults.push(cleared);
				// 真实执行者的映射：入库了但清框被拒 ⇒ stashed_..._but_input_box_not_cleared（非成功）。
				return cleared
					? ("stashed_into_prompt_library" as const)
					: ("stashed_into_prompt_library_but_input_box_not_cleared" as const);
			},
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);

		// 转发被拒 ⇒ 框里内容一个字没少（清框键都没写出去），投递这一拍不写。
		expect(forwardResults).toEqual([false]);
		expect(write).not.toHaveBeenCalled();
		// 下一拍重探时人已在场、框仍非空 ⇒ 恒不抢占，继续挂起等人处理。
		await vi.advanceTimersByTimeAsync(RECHECK_MS);
		expect(write).not.toHaveBeenCalled();
		expect(entry.summary.terminalDeliveryContention).toEqual({
			pendingProgrammaticDeliveryCount: 1,
			inputBoxHasUncommittedText: true,
			waitingForHumanBecauseAutomaticPreemptionIsUnavailable: true,
		});
	});

	// 对照：W2 用户自己按 Ctrl+S 那条路径从不武装前提闩，所以「刚敲完字就按 Ctrl+S」必须照常清框——
	// 那正是这个键的用途。守卫只对机器发起的抢占生效。
	// 抢占在途期间这条投递被取消 / 被更晚的投递取代 ⇒ 授权它清框的那份前提已经作废。清框发生在
	// 抢占执行者内部（manager 的代际复查在 await 之后才跑），所以拦截点只能在转发那一刻。
	it("抢占在途被取消 → 转发清框必须拒掉，作废的投递不许再动人类的框", async () => {
		const manager = new TerminalSessionManager();
		const trackerWithAbandonedSentence = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerWithAbandonedSentence,
			Buffer.from("走开前留下的半句", "utf8"),
			Date.now(),
		);
		const { write, entry } = installFakeClaudeEntry(manager, "task-contention-cancelled-midflight", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerWithAbandonedSentence,
		});
		const forwardResults: boolean[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-cancelled-midflight", "继续 RVF", {
			idempotencyKey: "key-cancelled-midflight",
			onDeliveryOutcome: () => {},
			mayAutoStashAbsentHumanInputBox: true,
			preemptivelyStashHumanInputBox: async (taskId) => {
				// 抢占已经在途（库都写完了），此刻这条投递被取消。
				manager.cancelTaskChatInputDelivery(taskId, "key-cancelled-midflight");
				const cleared = manager.forwardStashKeyToClearTaskTerminalInputBox(
					taskId,
					entry.active.terminalSessionIncarnationToken,
				);
				forwardResults.push(cleared);
				// 真实执行者的映射：入库了但清框被拒 ⇒ stashed_..._but_input_box_not_cleared（非成功）。
				return cleared
					? ("stashed_into_prompt_library" as const)
					: ("stashed_into_prompt_library_but_input_box_not_cleared" as const);
			},
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);

		expect(forwardResults).toEqual([false]);
		expect(write).not.toHaveBeenCalled();
	});

	it("抢占在途被更晚的投递取代 → 转发清框同样必须拒掉", async () => {
		const manager = new TerminalSessionManager();
		const trackerWithAbandonedSentence = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerWithAbandonedSentence,
			Buffer.from("走开前留下的半句", "utf8"),
			Date.now(),
		);
		const { entry } = installFakeClaudeEntry(manager, "task-contention-superseded-midflight", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerWithAbandonedSentence,
		});
		const forwardResults: boolean[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-superseded-midflight", "旧的一条", {
			mayAutoStashAbsentHumanInputBox: true,
			preemptivelyStashHumanInputBox: async (taskId) => {
				// 抢占在途时来了更晚的一条投递：代际自增，旧的这条就此作废。
				manager.submitTaskChatInputWhenReady(taskId, "更晚的一条");
				const cleared = manager.forwardStashKeyToClearTaskTerminalInputBox(
					taskId,
					entry.active.terminalSessionIncarnationToken,
				);
				forwardResults.push(cleared);
				// 真实执行者的映射：入库了但清框被拒 ⇒ stashed_..._but_input_box_not_cleared（非成功）。
				return cleared
					? ("stashed_into_prompt_library" as const)
					: ("stashed_into_prompt_library_but_input_box_not_cleared" as const);
			},
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);

		expect(forwardResults).toEqual([false]);
	});

	it("用户手按 Ctrl+S：即便此刻刚敲过字，转发清框也必须放行（守卫只拦机器发起的抢占）", async () => {
		const manager = new TerminalSessionManager();
		const { entry } = installFakeClaudeEntry(manager, "task-manual-stash-after-typing", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastUserInputAt: Date.now(),
		});

		expect(
			manager.forwardStashKeyToClearTaskTerminalInputBox(
				"task-manual-stash-after-typing",
				entry.active.terminalSessionIncarnationToken,
			),
		).toBe(true);
	});

	it("never_preempt（关掉自动抢占）：人不在场也绝不动框，恒定挂起到预算耗尽", async () => {
		const manager = new TerminalSessionManager();
		const trackerWithAbandonedSentence = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerWithAbandonedSentence,
			Buffer.from("走开前留下的半句", "utf8"),
			Date.now(),
		);
		const { write } = installFakeClaudeEntry(manager, "task-contention-never-preempt", {
			mirrorSnapshot: CLAUDE_READY_PROMPT.replace("❯\u00a0", "❯ 未发的草稿"),
			state: "running",
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerWithAbandonedSentence,
		});
		let preemptiveStashCalls = 0;
		const outcomes: { status: string; reason: string | null }[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-never-preempt", "继续 RVF", {
			idempotencyKey: "key-never-preempt",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
			mayAutoStashAbsentHumanInputBox: false,
			preemptivelyStashHumanInputBox: async () => {
				preemptiveStashCalls += 1;
				return "stashed_into_prompt_library" as const;
			},
		});
		await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS + RECHECK_MS);
		expect(preemptiveStashCalls).toBe(0);
		expect(write).not.toHaveBeenCalled();
		expect(outcomes).toEqual([
			// 人不在场 ⇒ 原因码不是 human_terminal_contention_timeout（那一条的语义是「人正在这个终端上
			// 干活，本轮别重投」）。这里没有任何人在等，是机器这侧拿不下这个框，故可择机重投。
			{
				status: "delivery_failed",
				reason: "terminal_input_box_contended_but_unstashable",
				failureNote: expect.stringContaining("尚未提交的输入"),
			},
		]);
	});

	// 2026-08-20 事故的**第一条**根因：退格删光了但退格按设计不复位输入侧闩，于是「输入侧咬定非空、
	// 读屏看到空框」的分歧永久存在，这条 PTY 余生所有程序化投递都判成人类争用。对账自愈把「永久」
	// 变成「连续 3 拍读屏确证空框（≈4.5s）后复位」。
	it("输入侧闩咬死而读屏确证空框 → 3 拍后自愈并照常投递，不再挂到预算耗尽", async () => {
		const manager = new TerminalSessionManager();
		const trackerLatchedByBackspace = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerLatchedByBackspace,
			Buffer.from("半句话", "utf8"),
			Date.now(),
		);
		// 退格删光：框在屏上已经空了，但闩按设计不复位（「删到空了没有」无法从字节流单独判定）。
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerLatchedByBackspace,
			Buffer.from("\u007f\u007f\u007f"),
			Date.now(),
		);
		expect(trackerLatchedByBackspace.hasUncommittedInputFromInputSideByteTracking).toBe(true);
		const boundary = "─".repeat(80);
		// 读屏能定位到框、且框里是空的——这正是对账要求的那种「确证」，与「读不到框」严格不同。
		const viewportWithLocatableEmptyInputBox = [
			"  ⏺ 上一轮 agent 输出",
			boundary,
			"❯ ",
			boundary,
			"  ⏸ manual mode on",
		].join("\n");
		const { write } = installFakeClaudeEntry(manager, "task-latched-but-screen-says-empty", {
			mirrorSnapshot: viewportWithLocatableEmptyInputBox,
			state: "running",
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerLatchedByBackspace,
		});

		manager.submitTaskChatInputWhenReady("task-latched-but-screen-says-empty", "继续 RVF");

		// 前两拍仍判争用：对账要连续 3 拍一致才敢复位（跨过 TUI 重绘这类瞬态）。
		await vi.advanceTimersByTimeAsync(SETTLE_MS + RECHECK_MS);
		expect(write).not.toHaveBeenCalled();
		expect(trackerLatchedByBackspace.hasUncommittedInputFromInputSideByteTracking).toBe(true);

		// 第 3 拍复位，同一拍里判据即翻成「框空可写」，投递照常发生。
		await vi.advanceTimersByTimeAsync(RECHECK_MS);
		expect(trackerLatchedByBackspace.hasUncommittedInputFromInputSideByteTracking).toBe(false);
		expect(write).toHaveBeenCalled();
	});

	// 2026-12-30，5194b：人删空输入框后仍停在终端前，旧判据要等 5 分钟才肯对账，而一条投递约 75 秒就到期，
	// 于是空框被报成「有尚未提交的输入」。按键走真实 writeInput，重绘按输出块数推进。
	describe("人仍在终端前时的空框对账", () => {
		const taskId = "task-human-present-after-erasing";
		function setUp() {
			const manager = new TerminalSessionManager();
			const { write, entry } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: CLAUDE_READY_PROMPT,
				state: "awaiting_review",
				reviewReason: "hook",
			});
			const screen = toScreenSnapshot(CLAUDE_READY_PROMPT);
			entry.terminalStateMirror.getScreenSnapshot = async () => screen;
			const outcomes: { status: string; reason: string | null; failureNote?: string }[] = [];
			const validateBeforeTerminalWrite = vi.fn(async () => {});
			return {
				screen,
				outcomes,
				validateBeforeTerminalWrite,
				type: (text: string) => manager.writeInput(taskId, Buffer.from(text, "utf8")),
				repaint: () => {
					entry.active.ptyOutputChunkArrivalSequenceNumber += 1;
				},
				submit: () =>
					manager.submitTaskChatInputWhenReady(taskId, "反馈", {
						deferWhileUserTurn: true,
						validateBeforeTerminalWrite,
						onDeliveryOutcome: (outcome) => outcomes.push(outcome),
					}),
				confirmNativeInput: () => confirmCorrespondingNativeInput(manager, taskId, "反馈"),
				programmaticPastes: () => write.mock.calls.filter(([data]) => String(data).includes("SUBMIT[")).length,
			};
		}

		// 重绘与按键在同一毫秒内完成（模拟时钟没有推进），且之后多按了两次退格、不再有任何输出。
		it.each(["empty", "placeholder"])("删空后又多按退格（%s）→ 约 10 秒内只投递一次并确认送达", async (shown) => {
			const subject = setUp();
			// 切回页面先点一下终端：框还是空的，光标无处可移。
			subject.type("\u001b[<0;3;28M\u001b[<0;3;28m");
			subject.type("半句话");
			subject.repaint();
			subject.type("\u007f\u007f\u007f");
			subject.repaint();
			subject.type("\u007f\u007f");
			// 鼠标划过与滚轮不是按键，也不移动光标。
			subject.type("\u001b[<35;10;5M\u001b[<64;10;5M");
			if (shown === "placeholder") {
				subject.screen.lines[1].text = `❯\u00a0建议 ABC${" ".repeat(70)}`;
				subject.screen.lines[1].dimmedTextColumnRanges = [[2, 10]];
			}
			subject.submit();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(subject.programmaticPastes()).toBe(1);
			expect(subject.validateBeforeTerminalWrite).toHaveBeenCalled();
			subject.confirmNativeInput();
			await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS);
			expect(subject.programmaticPastes()).toBe(1);
			expect(subject.outcomes).toEqual([
				{
					status: "delivered_and_submit_confirmed",
					reason: null,
					nativeInputAcceptance: { nativeSessionId: `${taskId}-native`, eventId: "new-native-message" },
				},
			]);
		});

		it.each<[string, (subject: ReturnType<typeof setUp>) => void | Promise<void>]>([
			[
				"真草稿仍在框里",
				(subject) => {
					subject.type("半句话");
					subject.screen.lines[1].text = "❯\u00a0半句话".padEnd(80);
					subject.repaint();
				},
			],
			["按键后没有任何输出", (subject) => subject.type("半句话")],
			[
				"粘贴没收完，期间有无关输出",
				(subject) => {
					subject.type("\u001b[200~粘了一半");
					subject.repaint();
				},
			],
			[
				"粘贴没收完、超时封账后又按了退格",
				async (subject) => {
					subject.type("\u001b[200~粘了一半");
					await vi.advanceTimersByTimeAsync(11_000);
					subject.type("\u007f");
					subject.repaint();
				},
			],
			[
				"删掉字后空格仍在，光标移到行首",
				(subject) => {
					subject.type("  x");
					subject.type("\u007f");
					subject.type("\u0001");
					subject.repaint();
				},
			],
			[
				"删掉字后空格仍在，鼠标点到行首",
				(subject) => {
					subject.type("  x");
					subject.type("\u007f");
					subject.type("\u001b[<0;3;28M\u001b[<0;3;28m");
					subject.repaint();
				},
			],
			[
				"只有空格",
				(subject) => {
					subject.type("  ");
					subject.screen.cursorColumn = 4;
					subject.repaint();
				},
			],
		])("%s → 不写入，按未写入失败", async (_label, arrange) => {
			const subject = setUp();
			await arrange(subject);
			subject.submit();
			await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS + RECHECK_MS * 2);
			expect(subject.programmaticPastes()).toBe(0);
			expect(subject.outcomes).toEqual([
				expect.objectContaining({
					status: "delivery_failed",
					reason: "human_terminal_contention_timeout",
					failureNote: expect.stringContaining("尚未提交的输入"),
				}),
			]);
		});

		it("人持续按键 → 一直让路，不写入", async () => {
			const subject = setUp();
			subject.submit();
			for (let elapsed = 0; elapsed < DEADLINE_PLUS_MAX_YIELD_MS + RECHECK_MS * 2; elapsed += 1_000) {
				subject.type("字\u007f");
				subject.repaint();
				await vi.advanceTimersByTimeAsync(1_000);
			}
			expect(subject.programmaticPastes()).toBe(0);
			expect(subject.outcomes).toEqual([
				expect.objectContaining({ status: "delivery_failed", reason: "human_terminal_contention_timeout" }),
			]);
		});
	});

	// 反面钉子：读屏归一化后 trim 为空 ≠ 框里没内容。用户只敲了几个空格（或只按了几下 Shift+Enter）
	// 时输入侧闩说的是**对的**——框里确实有他未提交的组合。此时若按 trim 判空复位，程序化投递会把
	// paste 接在那段空白后面一并提交，等于替他发出了一条他没写完的消息。
	it("框里只有空白 → 读屏读回非空串，绝不复位闩，投递继续让路", async () => {
		const manager = new TerminalSessionManager();
		const trackerWithWhitespaceOnlyComposition = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerWithWhitespaceOnlyComposition,
			Buffer.from("   ", "utf8"),
			Date.now(),
		);
		const boundary = "─".repeat(80);
		// 框里渲染出来的就是那几个空格：reader 剥掉行尾空白后仍是空串以外的东西 —— 关键在于
		// 我们判空用的是原始 text.length，而不是 trim 之后的长度。
		const viewportWithWhitespaceOnlyInputBox = [
			"  ⏺ 上一轮 agent 输出",
			boundary,
			"❯    ",
			boundary,
			"  ⏸ manual mode on",
		].join("\n");
		const { write } = installFakeClaudeEntry(manager, "task-whitespace-only-composition", {
			mirrorSnapshot: viewportWithWhitespaceOnlyInputBox,
			state: "running",
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerWithWhitespaceOnlyComposition,
		});

		manager.submitTaskChatInputWhenReady("task-whitespace-only-composition", "继续 RVF");

		// 远超自愈所需的 3 拍：闩必须一直咬着，一个字节都不许写进去。
		await vi.advanceTimersByTimeAsync(SETTLE_MS + RECHECK_MS * 8);
		expect(trackerWithWhitespaceOnlyComposition.hasUncommittedInputFromInputSideByteTracking).toBe(true);
		expect(write).not.toHaveBeenCalled();
	});

	// 2026-08-20 事故的第二条根因：抢占被一个**确定性** outcome 反复拒绝时，旧实现照样每 1.5s 重试
	// 一次，把整整 75s 让路预算烧完才收尾——而调用方（RVF Stop hook）早在第一秒就退出了。
	it("确定性拒绝：连续 6 次同一 outcome → ~9s 内落终态 terminal_input_box_contended_but_unstashable，不烧满 75s", async () => {
		const manager = new TerminalSessionManager();
		const trackerLatchedNonEmpty = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerLatchedNonEmpty,
			Buffer.from("闩住的半句", "utf8"),
			Date.now(),
		);
		const { write } = installFakeClaudeEntry(manager, "task-contention-deterministic-decline", {
			mirrorSnapshot: CLAUDE_READY_PROMPT.replace("❯\u00a0", "❯ 未发的草稿"),
			state: "running",
			// 人不在场 ⇒ 允许抢占，于是每一拍都会真的调一次执行者。
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerLatchedNonEmpty,
		});
		let preemptiveStashCalls = 0;
		const outcomes: { status: string; reason: string | null }[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-deterministic-decline", "继续 RVF", {
			idempotencyKey: "key-deterministic-decline",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
			mayAutoStashAbsentHumanInputBox: true,
			// 输入侧确知框里有未提交内容、读屏却拿不到正文：等多久都是同一句话。
			preemptivelyStashHumanInputBox: async () => {
				preemptiveStashCalls += 1;
				return "input_box_content_unreadable_and_left_untouched" as const;
			},
		});

		await vi.advanceTimersByTimeAsync(SETTLE_MS + RECHECK_MS * 5);
		expect(preemptiveStashCalls).toBe(6);
		expect(write).not.toHaveBeenCalled();
		expect(outcomes).toEqual([
			{
				status: "delivery_failed",
				reason: "terminal_input_box_contended_but_unstashable",
				failureNote: expect.stringContaining("尚未提交的输入"),
			},
		]);

		// 收尾之后不再重探：定时器真的停了，而不是继续空转到预算耗尽。
		await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS);
		expect(preemptiveStashCalls).toBe(6);
		expect(outcomes).toHaveLength(1);
	});

	// 「没轮到执行」不是「够不到框」：另一次暂存拿着 per-task 独占闸门时，抢占执行者回的是
	// already_in_flight。它对「框拿没拿下来」一个字都没回答，因此绝不能推进连续拒绝计数——否则那次
	// 暂存只要跨文件锁与落盘超过 6 拍（≈9s），本条投递就被永久判死，即便它随后成功清了框。
	it("抢占没轮到执行（另一次暂存在跑）→ 不推进连续拒绝计数，让路预算照常走完", async () => {
		const manager = new TerminalSessionManager();
		const trackerLatchedNonEmpty = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerLatchedNonEmpty,
			Buffer.from("闩住的半句", "utf8"),
			Date.now(),
		);
		installFakeClaudeEntry(manager, "task-contention-stash-already-in-flight", {
			mirrorSnapshot: CLAUDE_READY_PROMPT.replace("❯\u00a0", "❯ 未发的草稿"),
			state: "running",
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerLatchedNonEmpty,
		});
		let preemptiveStashCalls = 0;
		const outcomes: { status: string; reason: string | null }[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-stash-already-in-flight", "继续 RVF", {
			idempotencyKey: "key-stash-already-in-flight",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
			mayAutoStashAbsentHumanInputBox: true,
			preemptivelyStashHumanInputBox: async () => {
				preemptiveStashCalls += 1;
				return "another_terminal_input_box_stash_attempt_already_in_flight_for_this_task" as const;
			},
		});

		// 远超快速收尾阈值：仍然一条终态都不该落。
		await vi.advanceTimersByTimeAsync(SETTLE_MS + RECHECK_MS * 10);
		expect(preemptiveStashCalls).toBeGreaterThan(6);
		expect(outcomes).toEqual([]);

		// 预算真的耗尽时才诚实收尾。
		await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS);
		expect(outcomes).toEqual([
			{
				status: "delivery_failed",
				reason: "terminal_input_box_contended_but_unstashable",
				failureNote: expect.stringContaining("尚未提交的输入"),
			},
		]);
	});

	// 反面：outcome 在变说明撞的不是同一堵墙（库锁竞争、换代这类真瞬态），此时快速收尾是错的——
	// 必须把让路预算走满，给瞬态留出恢复的机会。
	it("outcome 交替出现 → 不快速收尾，照旧走满让路预算", async () => {
		const manager = new TerminalSessionManager();
		const trackerLatchedNonEmpty = createTerminalInputBoxOccupancyTrackerState();
		recordTerminalInputBytesIntoOccupancyTracker(
			trackerLatchedNonEmpty,
			Buffer.from("闩住的半句", "utf8"),
			Date.now(),
		);
		installFakeClaudeEntry(manager, "task-contention-alternating-decline", {
			mirrorSnapshot: CLAUDE_READY_PROMPT.replace("❯\u00a0", "❯ 未发的草稿"),
			state: "running",
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerLatchedNonEmpty,
		});
		let preemptiveStashCalls = 0;
		const outcomes: { status: string; reason: string | null }[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-alternating-decline", "继续 RVF", {
			idempotencyKey: "key-alternating-decline",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
			mayAutoStashAbsentHumanInputBox: true,
			preemptivelyStashHumanInputBox: async () => {
				preemptiveStashCalls += 1;
				return preemptiveStashCalls % 2 === 1
					? ("prompt_library_write_failed" as const)
					: ("another_terminal_input_box_stash_attempt_already_in_flight_for_this_task" as const);
			},
		});

		await vi.advanceTimersByTimeAsync(SETTLE_MS + RECHECK_MS * 8);
		expect(preemptiveStashCalls).toBeGreaterThan(6);
		expect(outcomes).toEqual([]);

		await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS);
		expect(outcomes).toEqual([
			{
				status: "delivery_failed",
				reason: "terminal_input_box_contended_but_unstashable",
				failureNote: expect.stringContaining("尚未提交的输入"),
			},
		]);
	});

	it("有还原不了的粘贴时降级为挂起：绝不为投递成功率去赌一段还原不了的人类输入", async () => {
		const manager = new TerminalSessionManager();
		// 同一次组合里粘贴超过账本条目上限（32）→ 溢出的那些只记数、不留正文，unrecoverablePasteCount > 0。
		const trackerWithUnrecoverablePaste = createTerminalInputBoxOccupancyTrackerState();
		for (let index = 0; index < 33; index += 1) {
			recordTerminalInputBytesIntoOccupancyTracker(
				trackerWithUnrecoverablePaste,
				Buffer.from(`\u001b[200~片段${index}\u001b[201~`, "utf8"),
				Date.now(),
			);
		}
		expect(trackerWithUnrecoverablePaste.unrecoverablePasteCount).toBeGreaterThan(0);
		const { write } = installFakeClaudeEntry(manager, "task-contention-unrecoverable", {
			mirrorSnapshot: CLAUDE_READY_PROMPT.replace("❯\u00a0", "❯ 未发的草稿"),
			state: "running",
			lastUserInputAt: Date.now() - HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS - 1_000,
			inputBoxOccupancyTracker: trackerWithUnrecoverablePaste,
		});
		let preemptiveStashCalls = 0;
		const outcomes: { status: string; reason: string | null }[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-unrecoverable", "继续 RVF", {
			idempotencyKey: "key-unrecoverable",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
			mayAutoStashAbsentHumanInputBox: true,
			preemptivelyStashHumanInputBox: async () => {
				preemptiveStashCalls += 1;
				return "stashed_into_prompt_library" as const;
			},
		});
		await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS + RECHECK_MS);
		expect(preemptiveStashCalls).toBe(0);
		expect(write).not.toHaveBeenCalled();
		expect(outcomes).toEqual([
			// 人不在场 ⇒ 原因码不是 human_terminal_contention_timeout（那一条的语义是「人正在这个终端上
			// 干活，本轮别重投」）。这里没有任何人在等，是机器这侧拿不下这个框，故可择机重投。
			{
				status: "delivery_failed",
				reason: "terminal_input_box_contended_but_unstashable",
				failureNote: expect.stringContaining("尚未提交的输入"),
			},
		]);
	});

	it("屏上有字但输入侧从未见过这条 PTY 的人类字节 → 既不写也不抢占，挂到预算耗尽", async () => {
		// 用户只经 tmux / 原生终端直连同一 PTY 时，输入侧这只眼睛是瞎的，必须采信读屏。
		const manager = new TerminalSessionManager();
		const boundary = "─".repeat(80);
		const viewportWithTypedText = [
			"  ⏺ 上一轮 agent 输出",
			boundary,
			"❯ 有人从 tmux 里打了半句",
			boundary,
			"  ⏸ manual mode on",
		].join("\n");
		const { write } = installFakeClaudeEntry(manager, "task-contention-uncorroborated", {
			mirrorSnapshot: viewportWithTypedText,
			state: "running",
			lastUserInputAt: null,
		});
		let preemptiveStashCalls = 0;
		const outcomes: { status: string; reason: string | null }[] = [];

		manager.submitTaskChatInputWhenReady("task-contention-uncorroborated", "继续 RVF", {
			idempotencyKey: "key-uncorroborated",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
			mayAutoStashAbsentHumanInputBox: true,
			preemptivelyStashHumanInputBox: async () => {
				preemptiveStashCalls += 1;
				return "stashed_into_prompt_library" as const;
			},
		});
		await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS + RECHECK_MS);
		// 不抢占：抢占要入库，而这段文本可能是 agent 自绘的 UI 文案，存进库就是把它冒充成用户资产。
		expect(preemptiveStashCalls).toBe(0);
		expect(write).not.toHaveBeenCalled();
		expect(outcomes).toEqual([
			// 人不在场 ⇒ 原因码不是 human_terminal_contention_timeout（那一条的语义是「人正在这个终端上
			// 干活，本轮别重投」）。这里没有任何人在等，是机器这侧拿不下这个框，故可择机重投。
			{
				status: "delivery_failed",
				reason: "terminal_input_box_contended_but_unstashable",
				failureNote: "无法区分终端界面提示和未发送的草稿，消息没有写入。",
			},
		]);
	});

	// 未见输入字节不等于空框。原生通道不可用时，Codex 的 PTY 后备必须有当前空框证据。
	it("Codex：读屏无结论且没有输入侧字节时，等待可信空框而不盲写", async () => {
		const manager = new TerminalSessionManager();
		const write = vi.fn();
		const summary = {
			taskId: "task-codex-no-box-grammar",
			agentId: "codex",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary;
		const entry = {
			summary,
			active: {
				session: { write },
				// 历史提示符只证明曾出现过输入框，不能证明当前内容。
				outputReactionScanBuffer: "OpenAI Codex (v1.0.0)\n› ",
				outputReactionEngine: null,
				outputReactionSession: null,
				deferredStartupPromptText: null,
				lastUserInputAt: null,
				taskChatInputDeliveryTimer: null,
				taskChatInputDeliveryGeneration: 0,
				submitConfirmTimer: null,
				submitConfirmGeneration: 0,
				programmaticDeliveryReceipt: null,
				awaitingCodexPromptAfterEnter: false,
				// 从未 writeInput，不能据此排除恢复前已有的草稿。
				inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
				ptyOutputChunkArrivalSequenceNumber: 0,
				terminalSessionIncarnationToken: "task-codex-no-box-grammar-incarnation",
			},
			terminalStateMirror: {
				getSnapshot: async () => ({ snapshot: "正在执行…", cols: 80, rows: 3 }),
				getViewportSnapshot: async () => ({ snapshot: "正在执行…", cols: 80, rows: 3 }),
				getScreenSnapshot: async () => toScreenSnapshot("正在执行…"),
			},
			listenerIdCounter: 1,
			listeners: new Map(),
		};
		(manager as unknown as { entries: Map<string, typeof entry> }).entries.set("task-codex-no-box-grammar", entry);

		const onDeliveryOutcome = vi.fn();
		manager.submitTaskChatInputWhenReady("task-codex-no-box-grammar", "继续 RVF", { onDeliveryOutcome });
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).not.toHaveBeenCalled();
		expect(entry.summary).toMatchObject({
			terminalDeliveryContention: { waitingForHumanBecauseAutomaticPreemptionIsUnavailable: true },
		});
		await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS + RECHECK_MS);
		expect(onDeliveryOutcome).toHaveBeenCalledWith(
			expect.objectContaining({
				reason: "terminal_input_box_contended_but_unstashable",
				failureNote: "无法可靠读取终端输入框，消息没有写入。",
			}),
		);
	});

	it.each([false, true])("全段淡色的动态建议允许首条消息投递，曾经输入过=%s", async (seenHuman) => {
		const manager = new TerminalSessionManager();
		const tracker = createTerminalInputBoxOccupancyTrackerState();
		if (seenHuman) recordTerminalInputBytesIntoOccupancyTracker(tracker, Buffer.from("已提交\r"), Date.now());
		const taskId = "task-contention-placeholder";
		const { write, entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			inputBoxOccupancyTracker: tracker,
		});
		const screen = toScreenSnapshot(CLAUDE_READY_PROMPT);
		screen.lines[0].text = `${"─".repeat(69)} my-agent ─`;
		screen.lines[1].text = `❯\u00a0建议 ABC${" ".repeat(70)}`;
		screen.lines[1].dimmedTextColumnRanges = [[2, 10]];
		entry.terminalStateMirror.getScreenSnapshot = async () => screen;
		const onDeliveryOutcome = vi.fn();
		manager.submitTaskChatInputWhenReady(taskId, "继续", { deferWhileUserTurn: true, onDeliveryOutcome });
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledExactlyOnceWith("SUBMIT[继续]");
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);
		expect(onDeliveryOutcome).not.toHaveBeenCalled();
		confirmCorrespondingNativeInput(manager, taskId, "继续");
		expect(onDeliveryOutcome).toHaveBeenCalledExactlyOnceWith({
			status: "delivered_and_submit_confirmed",
			reason: null,
			nativeInputAcceptance: { nativeSessionId: `${taskId}-native`, eventId: "new-native-message" },
		});
	});

	it("写前校验期间的人工输入尚未回显，也必须作废之前的空框读数", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "input-during-validation";
		const { write } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
		});
		const validate = vi.fn(async () => {
			manager.writeInput(taskId, Buffer.from("半行"));
		});
		const onDeliveryOutcome = vi.fn();
		manager.submitTaskChatInputWhenReady(taskId, "交接", {
			validateBeforeTerminalWrite: validate,
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS + RECHECK_MS);
		expect(validate).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledTimes(1);
		expect(String(write.mock.calls[0][0])).toBe("半行");
		manager.submitTaskChatInputWhenReady(taskId, "后续投递");
		expect(onDeliveryOutcome).toHaveBeenCalledExactlyOnceWith({
			status: "delivery_failed",
			reason: "superseded_by_later_delivery",
			submissionMayHaveStarted: false,
		});
	});

	it.each(["draft", "mixed", "unknown", "moved", "folded", "wrap", "tracked", "changed"])(
		"Claude 不能确证空框时保留草稿，不写入或暂存（%s）",
		async (scenario) => {
			const manager = new TerminalSessionManager();
			const taskId = "task-uncertain";
			const tracker = createTerminalInputBoxOccupancyTrackerState();
			recordTerminalInputBytesIntoOccupancyTracker(
				tracker,
				Buffer.from(scenario === "tracked" ? "写到一半" : "已提交\r"),
				Date.now(),
			);
			const { write, entry } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: CLAUDE_READY_PROMPT,
				state: "awaiting_review",
				inputBoxOccupancyTracker: tracker,
			});
			const screen = toScreenSnapshot(CLAUDE_READY_PROMPT);
			const text = scenario === "folded" ? "[Pasted text #1 +11 lines]" : 'Try "how do I log an error?"';
			screen.lines[1].text = `❯\u00a0${text}`.padEnd(80);
			screen.lines[1].dimmedTextColumnRanges =
				scenario === "draft" ? [] : scenario === "mixed" ? [[3, 30]] : [[2, 2 + text.length]];
			if (scenario === "unknown") Reflect.deleteProperty(screen.lines[1], "dimmedTextColumnRanges");
			if (scenario === "moved") screen.cursorColumn++;
			if (scenario === "wrap")
				screen.lines.splice(2, 0, { text: "  draft", isWrapped: false, dimmedTextColumnRanges: [] });
			entry.terminalStateMirror.getScreenSnapshot = async () => screen;
			const original = screen.lines[1].text;
			const validate = vi.fn(async () => {
				if (scenario === "changed") screen.lines[1].dimmedTextColumnRanges = [];
			});
			const stash = vi.fn(async () => "stashed_into_prompt_library" as const);
			manager.submitTaskChatInputWhenReady(taskId, "交接", {
				validateBeforeTerminalWrite: validate,
				mayAutoStashAbsentHumanInputBox: false,
				preemptivelyStashHumanInputBox: stash,
			});
			await vi.advanceTimersByTimeAsync(DEADLINE_PLUS_MAX_YIELD_MS + RECHECK_MS);
			expect(write).not.toHaveBeenCalled();
			expect(stash).not.toHaveBeenCalled();
			expect(validate).toHaveBeenCalledTimes(scenario === "changed" ? 1 : 0);
			expect(screen.lines[1].text).toBe(original);
		},
	);

	// 形态 2 的合成复现台：伪 PTY 按实测规则建模「CR 与 `ESC[201~` 同一次 write 到达即被吞」。
	// 修复前（框架与 CR 拼在同一次 write）本用例必红：submittedTexts 恒为空——粘贴进了框，但没提交。
	it("形态 2 合成复现：CR 与 paste 结束标记同 chunk 会被吞，分离写之后消息真的提交了", async () => {
		const submittedTexts: string[] = [];
		let textSittingInInputBox = "";
		// 伪 TUI：收到 paste 框架就把正文放进输入框；收到**单独一次**只有 CR 的写才算提交。
		// 同一次 write 里既有框架又有 CR 时，CR 连同结束标记一起被吞掉 —— 框里有字，但什么都没发生。
		const swallowingTerminalWrite = vi.fn((data: string) => {
			const carriesPasteFraming = data.includes("SUBMIT[");
			const endsWithCarriageReturn = data.endsWith("\r");
			if (carriesPasteFraming) {
				textSittingInInputBox = data.slice("SUBMIT[".length, data.indexOf("]"));
				return; // 末尾若还带着 CR，它就在这里被吞掉
			}
			if (endsWithCarriageReturn && textSittingInInputBox !== "") {
				submittedTexts.push(textSittingInInputBox);
				textSittingInInputBox = "";
			}
		});
		const manager = new TerminalSessionManager();
		const { entry } = installFakeClaudeEntry(manager, "task-swallowed-cr", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastOutputAt: null,
		});
		entry.active.session.write = swallowingTerminalWrite as unknown as typeof entry.active.session.write;

		manager.submitTaskChatInputWhenReady("task-swallowed-cr", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		// 第一次写只有框架：文本进了框，尚未提交。
		expect(textSittingInInputBox).toBe("继续 RVF");
		expect(submittedTexts).toEqual([]);

		// 提交 CR 单独发出 → 这一次不再被吞。
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);
		expect(submittedTexts).toEqual(["继续 RVF"]);
		expect(textSittingInInputBox).toBe("");
	});

	// 形态 2 的门本身：CR 不再与 `ESC[201~` 同一次 write 发出，而是等到「TUI 已摄入这段 paste」
	// （PTY 有新输出到达）才单独发。摄入证据一到就立刻发，不必等满预算。
	it("分离写 · 摄入证据一到就立刻发提交 CR，不等满预算", async () => {
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "task-paste-ingested", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastOutputAt: null,
		});

		manager.submitTaskChatInputWhenReady("task-paste-ingested", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");

		// TUI 回显这段 paste：输出 chunk 到达序号推进 = 摄入证据。
		entry.active.ptyOutputChunkArrivalSequenceNumber += 1;
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_EVIDENCE_POLL_MS);
		expect(write).toHaveBeenCalledTimes(2);
		expect(write.mock.calls[1]?.[0]).toBe("\r");
	});

	it("写后确认 · CR 被吞（投递后输出仍静默）→ 过确认延时补发裸回车 `\\r`，绝不重发 paste", async () => {
		// 报告症状的根因闭环：投递后若末尾 CR 被 TUI 重绘吞掉，框卡 idle、输出不再流动（lastOutputAt 恒旧）→
		// 判定未提交 → 补发裸回车（而非又一段 `SUBMIT[…]`）。
		const manager = new TerminalSessionManager();
		const { write } = installFakeClaudeEntry(manager, "task-confirm-swallow", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastOutputAt: null, // 始终静默：模拟 CR 被吞、框卡 idle、再无字节。
		});

		manager.submitTaskChatInputWhenReady("task-confirm-swallow", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		// 形态 2 的分离写：第一次只写 paste 框架，**不带**提交 CR。
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");

		// 摄入证据等满预算仍不出现（fake PTY 无回流）→ 照发提交 CR（write #2）。
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);
		expect(write).toHaveBeenCalledTimes(2);
		expect(write.mock.calls[1]?.[0]).toBe("\r");

		// 过确认延时（≥静默阈值）→ 判定 CR 被吞 → 补发一个裸回车（非又一段 paste）。
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS);
		expect(write).toHaveBeenCalledTimes(2);
		expect(tuiFreezeWarnings.some((m) => m.includes("submit-resend-cr"))).toBe(false);
	});

	it("写后确认 · 原始输出恢复流动仍不能确认对应正文已接受", async () => {
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "task-confirm-landed", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastOutputAt: null,
		});

		manager.submitTaskChatInputWhenReady("task-confirm-landed", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS); // 提交 CR（write #2）
		expect(write).toHaveBeenCalledTimes(2);

		// 推进到接近确认时刻后，模拟 prompt 真提交：agent 开始干活、输出恢复流动 → lastOutputAt 刷新到当刻（非静默）。
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS - 500);
		entry.summary.lastOutputAt = Date.now();
		await vi.advanceTimersByTimeAsync(500); // 触发确认 tick
		// 新 PTY 字节也可能只是重绘；不能把它升级成原生接受证明。
		expect(write).toHaveBeenCalledTimes(2);
		expect(tuiFreezeWarnings.some((m) => m.includes("submit-confirmed"))).toBe(false);
	});

	it("写后确认 · 真人编辑期间与停手后，缺少原生证明均不补发回车", async () => {
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "task-confirm-yield", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastOutputAt: null, // 静默
		});

		manager.submitTaskChatInputWhenReady("task-confirm-yield", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS); // 提交 CR（write #2）
		expect(write).toHaveBeenCalledTimes(2);

		// 确认 tick 触发前的瞬间用户手敲：lastUserInputAt 刷新到抑制窗内 → 让位、绝不替他提交。
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS - 200);
		entry.active.lastUserInputAt = Date.now();
		await vi.advanceTimersByTimeAsync(200); // 触发首个确认 tick
		expect(write).toHaveBeenCalledTimes(2); // 让位：无补发裸回车

		// 用户停手后仍缺确切接受/失败证明，也不能替用户追加回车。
		await vi.advanceTimersByTimeAsync(USER_INPUT_SUPPRESS_MS + SUBMIT_CONFIRM_DELAY_MS);
		expect(write).toHaveBeenCalledTimes(2);
	});

	it("写后确认 · 持续未知在十五秒预算内收敛，不盲目重投", async () => {
		const manager = new TerminalSessionManager();
		const { write } = installFakeClaudeEntry(manager, "task-confirm-exhaust", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastOutputAt: null, // 始终静默
		});

		manager.submitTaskChatInputWhenReady("task-confirm-exhaust", "继续 RVF");
		await vi.advanceTimersByTimeAsync(SETTLE_MS); // 投递 paste 框架（write #1）
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS); // 提交 CR（write #2）

		// 缺少可靠原生证据时只保留首次提交 CR；十五秒后诚实收敛为未确认。
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS + SUBMIT_CONFIRM_DELAY_MS);
		const crWrites = write.mock.calls.filter((call) => call[0] === "\r");
		expect(crWrites).toHaveLength(1);
		expect(tuiFreezeErrors.some((m) => m.includes("submit-unconfirmed"))).toBe(true);

		// 预算耗尽后也不能恢复自动补发。
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS * 2);
		const crWritesAfter = write.mock.calls.filter((call) => call[0] === "\r");
		expect(crWritesAfter).toHaveLength(1);
	});

	// 让位那一支曾是回执链路上唯一没有结论的出口。以下两例分别钉住它的两个破口：
	// ① 补发预算已耗尽时直接 return（既不再排 tick 也不 settle）→ receipt 永远停在 pending；
	// ② 预算未耗尽时的重排不消耗预算 → 用户持续打字即可无限重排，突破契约的有界收敛承诺。
	// 让位行为本身（绝不替用户按回车）在两例里都必须原样保留。
	it("写后确认 · 补发预算耗尽那一拍用户正在打字 → 仍不替他补发，但必须当场给出结论（旧实现直接 return、回执永远 pending）", async () => {
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "task-confirm-yield-exhausted", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastOutputAt: null, // 始终静默
		});
		const outcomes: { status: string; reason: string | null }[] = [];

		manager.submitTaskChatInputWhenReady("task-confirm-yield-exhausted", "继续 RVF", {
			idempotencyKey: "key-confirm-yield-exhausted",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS); // 提交 CR

		// 前几拍用户不在场 → 正常补发裸回车，直到预算耗尽（CR 总数含最前面那次提交 CR）。
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS * SUBMIT_CONFIRM_MAX_RESENDS);
		expect(write.mock.calls.filter((call) => call[0] === "\r")).toHaveLength(1);
		expect(outcomes).toEqual([]);

		// 收尾那一拍之前用户手敲 → 走让位分支（预算已为 0）。
		entry.active.lastUserInputAt = Date.now();
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS);
		expect(write.mock.calls.filter((call) => call[0] === "\r")).toHaveLength(1);
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" }]);
	});

	it("写后确认 · 用户一直不停手 → 让位有绝对收敛上界，到点转终态；期间一次裸回车都不替他发", async () => {
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "task-confirm-yield-forever", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastOutputAt: null, // 始终静默
		});
		const outcomes: { status: string; reason: string | null }[] = [];

		manager.submitTaskChatInputWhenReady("task-confirm-yield-forever", "继续 RVF", {
			idempotencyKey: "key-confirm-yield-forever",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["))).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS); // 提交 CR

		// 每一拍确认 tick 之前都刷新 lastUserInputAt = 用户持续打字，让位条件恒成立。
		for (
			let elapsed = 0;
			elapsed < SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS + SUBMIT_CONFIRM_DELAY_MS;
			elapsed += SUBMIT_CONFIRM_DELAY_MS
		) {
			entry.active.lastUserInputAt = Date.now();
			await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS);
		}
		// 让位语义原样保留：绝不**替他补发**回车。唯一那次 CR 是本条投递自己的提交 CR
		// （分离写的第二步，属于投递本身；不发它，我们粘进去的文本会永远躺在框里）。
		expect(write.mock.calls.filter((call) => call[0] === "\r")).toHaveLength(1);
		// 但让位不再是无底洞：到收敛上界诚实转终态（旧实现无限重排、回执永远 pending）。
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" }]);
	});
});

// Fix B：后台自动注入（deferWhileUserTurn=true）遇非 agent 回合让位挂起、待 agent 回合恢复再投递；
// 用户发起的发送（deferWhileUserTurn=false）任何回合照常送达。
describe("session-manager · submitTaskChatInputWhenReady 后台注入让位（Fix B deferWhileUserTurn）", () => {
	beforeEach(() => {
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		ensureInstructionsFileMock.mockClear();
		tuiFreezeWarnings.length = 0;
		tuiFreezeErrors.length = 0;
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// 2026-08-08 事故形态 1 的第二条根因回归守卫。
	// 修复前：让位判据是 turnOwner !== "agent"，把 `review`（agent 自然完工、输入框空闲）也算成「等用户」，
	// 于是 RVF followup 的**目标态**恰好是永不投递的状态——本用例在修复前必红（0 次投递）。
	it("形态 1 回归：awaiting_review（agent 完工待审、userTurnKind=review）不是模态待答 → 后台注入照常投递，不让位", async () => {
		const manager = new TerminalSessionManager();
		const { write } = installFakeClaudeEntry(manager, "task-defer-review-turn", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});

		manager.submitTaskChatInputWhenReady("task-defer-review-turn", "再跑一轮 RVF", { deferWhileUserTurn: true });
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		const submits = write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["));
		expect(submits).toHaveLength(1);
		expect(submits[0]?.[0]).toBe("SUBMIT[再跑一轮 RVF]");
	});

	it("deferWhileUserTurn=true + 模态待答（permission）：越过 deadline 仍不写；模态解除后的下一轮 recheck 才投递一次", async () => {
		const manager = new TerminalSessionManager();
		// 真正该让位的形态：agent 正在等用户拍板（权限确认），此时注入会经 UserPromptSubmit 把会话翻回 agent 回合。
		const { write, entry } = installFakeClaudeEntry(manager, "task-defer-modal-turn", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
			facets: { turnOwner: "user", liveness: "live", userTurnKind: "permission" },
		});

		manager.submitTaskChatInputWhenReady("task-defer-modal-turn", "再跑一轮 RVF", { deferWhileUserTurn: true });
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
		expect(write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["))).toHaveLength(0);

		// 用户答完权限确认 → agent 回合恢复 → 挂起的注入在下一轮 recheck 放行、恰投递一次。
		(entry.summary as unknown as { turnOwner: string; userTurnKind: string | null }).turnOwner = "agent";
		(entry.summary as unknown as { turnOwner: string; userTurnKind: string | null }).userTurnKind = null;
		await vi.advanceTimersByTimeAsync(RECHECK_MS);
		const submitsAfterResume = write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["));
		expect(submitsAfterResume).toHaveLength(1);
		expect(submitsAfterResume[0]?.[0]).toBe("SUBMIT[再跑一轮 RVF]");
	});

	// 事故的第三条根因：让位分支无饿死上限 ⇒ 永远挂起、既不落地也不报错（那 49 分钟的直接形态）。
	// 修复前本用例必红：投递数恒 0 且回执永远拿不到。
	it("形态 1 回归：模态待答一直不解除 → 让位预算耗尽后转终态 delivery_failed{agent_awaiting_user_decision_timeout}，不再无限空探", async () => {
		const manager = new TerminalSessionManager();
		const { write } = installFakeClaudeEntry(manager, "task-defer-starve", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
			facets: { turnOwner: "user", liveness: "live", userTurnKind: "question" },
		});

		const outcomes: { status: string; reason: string | null }[] = [];
		manager.submitTaskChatInputWhenReady("task-defer-starve", "再跑一轮 RVF", {
			deferWhileUserTurn: true,
			idempotencyKey: "key-starve",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
		});

		// 推进越过 deadline + 让位预算硬上限。
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS + MAX_USER_TURN_YIELD_MS + RECHECK_MS);
		expect(write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["))).toHaveLength(0);
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "agent_awaiting_user_decision_timeout" }]);
	});

	it("deferWhileUserTurn=false（用户发起）+ user 回合：不让位，就绪即照常投递", async () => {
		const manager = new TerminalSessionManager();
		// 同为 user 回合，但人类聊天 / commit·openPR 按钮发送不带 source → 不让位：故意向 review 态会话发指令，应送达。
		const { write } = installFakeClaudeEntry(manager, "task-nodefer-user-turn", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});

		manager.submitTaskChatInputWhenReady("task-nodefer-user-turn", "用户手输的消息");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		const submits = write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["));
		expect(submits).toHaveLength(1);
		expect(submits[0]?.[0]).toBe("SUBMIT[用户手输的消息]");
	});
});

// 诚实回执（terminal_delivery_status 四态）与取消接口。
// 这一组守的是 2026-08-08 事故的核心教训：链路上**每一个出口**都必须给出结论，
// 「没有结论」不再是一种合法状态——旧实现只有「写进去了」这条路径有反馈，其余出口一律静默。
describe("session-manager · 程序化投递的诚实回执与取消", () => {
	beforeEach(() => {
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		ensureInstructionsFileMock.mockClear();
		tuiFreezeWarnings.length = 0;
		tuiFreezeErrors.length = 0;
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function collectOutcomes() {
		const outcomes: { status: string; reason: string | null }[] = [];
		return {
			outcomes,
			onDeliveryOutcome: (outcome: { status: string; reason: string | null }) => {
				outcomes.push(outcome);
			},
		};
	}
	it("CR 前启动的在途原生读取在候选创建后自动重验，正常切回 agent 并仅结算一次对应 Queue 回执", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "native-read-started-before-programmatic-submit";
		const { entry, write } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();
		const baselineCursor = { transport: "codex_control" as const, predecessorTurnId: "before", seenEventIds: [] };
		let releaseRead: ((result: NativeAgentConversationActivityReadResult) => void) | undefined;
		const readNativeActivity = vi.fn(async (input: ReadNativeAgentConversationActivityInput) => {
			if (!input.cursor) return { events: [], cursor: baselineCursor };
			if (readNativeActivity.mock.calls.length === 2)
				return new Promise<NativeAgentConversationActivityReadResult>((resolve) => {
					releaseRead = resolve;
				});
			return {
				events: input.cursor.seenEventIds.includes("accepted-programmatic-input")
					? []
					: [
							{
								observedAtMs: input.observedAtMs,
								eventId: "accepted-programmatic-input",
								nativeSessionId: `${taskId}-native`,
								activityKind: "accepted_user_input" as const,
								evidenceKind: "native_user_prompt_acceptance" as const,
								submittedPromptText: "对应的 Queue 正文",
							},
						],
				cursor: { ...baselineCursor, seenEventIds: ["accepted-programmatic-input"] },
			};
		});
		const observer = createNativeAgentConversationActivityObserver({
			readNativeActivity,
			cooldownMs: 0,
			onAccepted(observation) {
				return (
					manager.confirmAcceptedAgentConversationInput(taskId, {
						...observation,
						eventId: observation.eventId ?? "",
						runtimeSessionIncarnationId: observation.runtimeSessionIncarnationId ?? "",
					}) !== null
				);
			},
		});
		const observe = () => observer.observeTaskSessionSummary("workspace", entry.summary, () => entry.summary);
		const unsubscribe = manager.onSummary((summary) => {
			if (summary.agentConversationPromptSubmissionAcceptance?.status === "pending")
				observer.wakeForPotentialUserPromptSubmission("workspace", summary, () => entry.summary);
		});
		try {
			await observe();
			manager.submitTaskChatInputWhenReady(taskId, "对应的 Queue 正文", { onDeliveryOutcome });
			await vi.advanceTimersByTimeAsync(SETTLE_MS);
			const pending = observe();
			await vi.advanceTimersByTimeAsync(0);
			const readStartedAtMs = readNativeActivity.mock.calls[1]?.[0].observedAtMs;
			await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);
			const receipt = entry.active.programmaticDeliveryReceipt;
			if (!receipt || !releaseRead || readStartedAtMs === undefined) throw new Error("缺少在途读取或提交回执");
			receipt.nativeConversationActivityCursorImmediatelyBeforeSubmit = baselineCursor;
			expect(readStartedAtMs).toBeLessThan(receipt.firstSubmitCarriageReturnAtEpochMs ?? 0);
			releaseRead({
				events: [
					{
						observedAtMs: readStartedAtMs,
						eventId: "accepted-programmatic-input",
						nativeSessionId: `${taskId}-native`,
						activityKind: "accepted_user_input",
						evidenceKind: "native_user_prompt_acceptance",
						submittedPromptText: "对应的 Queue 正文",
					},
				],
				cursor: { ...baselineCursor, seenEventIds: ["accepted-programmatic-input"] },
			});
			await pending;
			expect(outcomes).toEqual([]);
			await vi.advanceTimersByTimeAsync(250);
			expect(entry.summary.turnOwner).toBe("agent");
			expect(entry.summary.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted");
			expect(outcomes).toEqual([
				{
					status: "delivered_and_submit_confirmed",
					reason: null,
					nativeInputAcceptance: { nativeSessionId: `${taskId}-native`, eventId: "accepted-programmatic-input" },
				},
			]);
			await observe();
			expect(outcomes).toHaveLength(1);
			expect(write.mock.calls).toEqual([["SUBMIT[对应的 Queue 正文]"], ["\r"]]);
		} finally {
			unsubscribe();
			observer.dispose();
		}
	});

	it.each(["human", "question"] as const)(
		"A 正文未接受而同会话接受 B 后，%s 接管不能借 B 确认 A",
		async (intervention) => {
			const manager = new TerminalSessionManager();
			const taskId = "receipt-mismatched-native-acceptance";
			const { entry, write } = installFakeClaudeEntry(manager, taskId, {
				mirrorSnapshot: CLAUDE_READY_PROMPT,
				state: "awaiting_review",
				reviewReason: "hook",
			});
			const { outcomes, onDeliveryOutcome } = collectOutcomes();
			manager.submitTaskChatInputWhenReady(taskId, "正文 A", { onDeliveryOutcome });
			await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
			confirmCorrespondingNativeInput(manager, taskId, "正文 B", "accepted-message-B");
			expect(entry.summary.agentConversationPromptSubmissionAcceptance?.status).toBe("pending");
			expect(outcomes).toEqual([]);
			if (intervention === "human") manager.writeInput(taskId, Buffer.from("真人编辑"));
			else manager.transitionToReview(taskId, "hook", "question");
			expect(outcomes).toEqual([{ status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" }]);
			await vi.advanceTimersByTimeAsync(20_000);
			expect(write.mock.calls.filter(([bytes]) => bytes === "\r")).toHaveLength(1);
			expect(outcomes).toHaveLength(1);
		},
	);

	it.each([
		{ intervention: "human", afterSubmit: false, outputProgress: true, confirmed: false },
		{ intervention: "human", afterSubmit: true, outputProgress: false, confirmed: false },
		{ intervention: "human", afterSubmit: true, outputProgress: true, confirmed: true },
		{ intervention: "permission", afterSubmit: false, outputProgress: true, confirmed: false },
		{ intervention: "permission", afterSubmit: true, outputProgress: false, confirmed: true },
		{ intervention: "question", afterSubmit: true, outputProgress: false, confirmed: true },
	] as const)("接管只用已写 CR 后的证据结算，且不再自动提交真人编辑：%j", async (scenario) => {
		const taskId = "task-interrupted-submission-receipt";
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();
		manager.submitTaskChatInputWhenReady(taskId, "继续 RVF", { idempotencyKey: "original", onDeliveryOutcome });
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write).toHaveBeenCalledWith("SUBMIT[继续 RVF]");
		if (scenario.afterSubmit) await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);
		if (scenario.outputProgress) {
			entry.active.ptyOutputChunkArrivalSequenceNumber += 1;
			entry.summary.lastOutputAt = Date.now();
		}
		if (scenario.confirmed) confirmCorrespondingNativeInput(manager, taskId);
		if (scenario.intervention === "human") manager.writeInput(taskId, Buffer.from("真人未提交编辑"));
		else {
			manager.transitionToRunning(taskId);
			manager.transitionToReview(taskId, "hook", scenario.intervention);
		}
		expect(outcomes).toEqual([
			{
				status: scenario.confirmed ? "delivered_and_submit_confirmed" : "delivery_failed",
				reason: scenario.confirmed ? null : "submit_confirmation_budget_exhausted",
				...(scenario.confirmed
					? { nativeInputAcceptance: { nativeSessionId: `${taskId}-native`, eventId: "new-native-message" } }
					: {}),
			},
		]);
		// 超过旧的 8 秒击键抑制窗和确认预算，也不能恢复补发、替人提交编辑或替模态选答案。
		await vi.advanceTimersByTimeAsync(70_000);
		expect(write.mock.calls.filter(([input]) => input === "\r")).toHaveLength(scenario.afterSubmit ? 1 : 0);
		expect(outcomes).toHaveLength(1);
	});

	it.each([true, false])("Codex 真人接管只读原输入框，原文仍在框内=%s", async (promptRemainsInComposer) => {
		const taskId = "task-codex-interrupted-submission";
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: "model: test\n› ",
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		entry.summary.agentId = "codex";
		const { outcomes, onDeliveryOutcome } = collectOutcomes();
		manager.submitTaskChatInputWhenReady(taskId, "继续 RVF", { idempotencyKey: "original", onDeliveryOutcome });
		await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
		entry.active.ptyOutputChunkArrivalSequenceNumber += 1;
		entry.summary.lastOutputAt = Date.now();
		entry.terminalStateMirror.getScreenSnapshot = async () =>
			toScreenSnapshot(promptRemainsInComposer ? "model: test\n› 继续 RVF" : "model: test\n› ");
		manager.writeInput(taskId, Buffer.from("真人未提交编辑"));
		await vi.advanceTimersByTimeAsync(70_000);
		expect(outcomes).toEqual([
			{
				status: "delivery_failed",
				reason: "submit_confirmation_budget_exhausted",
			},
		]);
		expect(write.mock.calls.filter(([input]) => input === "\r")).toHaveLength(1);
	});

	it.each(["later_delivery", "new_incarnation"] as const)("真人接管只读确认不影响 %s", async (replacement) => {
		const taskId = "task-interrupted-confirmation-isolation";
		const manager = new TerminalSessionManager();
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: "model: test\n› ",
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		entry.summary.agentId = "codex";
		const original = collectOutcomes();
		manager.submitTaskChatInputWhenReady(taskId, "继续 RVF", {
			idempotencyKey: "original",
			onDeliveryOutcome: original.onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
		entry.active.ptyOutputChunkArrivalSequenceNumber += 1;
		entry.summary.lastOutputAt = Date.now();
		const readScreenAfterHumanIntervention = vi.fn(async () => toScreenSnapshot("model: test\n› "));
		entry.terminalStateMirror.getScreenSnapshot = readScreenAfterHumanIntervention;
		manager.writeInput(taskId, Buffer.from("真人编辑"));
		const later = collectOutcomes();
		if (replacement === "new_incarnation") entry.active = { ...entry.active };
		manager.submitTaskChatInputWhenReady(taskId, "下一条投递", {
			idempotencyKey: "later",
			onDeliveryOutcome: later.onDeliveryOutcome,
		});
		expect(readScreenAfterHumanIntervention).not.toHaveBeenCalled();
		await Promise.resolve();
		expect(original.outcomes).toEqual([
			{
				status: "delivery_failed",
				reason: "submit_confirmation_budget_exhausted",
			},
		]);
		expect(later.outcomes).toEqual([]);
		expect(manager.cancelTaskChatInputDelivery(taskId, "later")).toBe("cancelled_before_delivery");
	});

	it("原生输入匹配投递后才用登记原文作预览，真人手写同形前缀原样保留", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "task-receipt-preview";
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		entry.summary.taskConversationSessionMetadata = {
			workspaceTaskId: "host-task",
			taskConversationSessionRole: "task_collaborator",
			taskConversationSessionContextSource: "started_from_scratch",
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: 1,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
		};
		const text = "[Programmatic]\n待检查";
		manager.submitTaskChatInputWhenReady(taskId, text, { displayText: "待检查", onDeliveryOutcome: vi.fn() });
		await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
		confirmCorrespondingNativeInput(manager, taskId, text, "managed");
		expect(entry.summary.taskConversationSessionMetadata?.latestUserMessagePreview).toBe("待检查");
		await vi.advanceTimersByTimeAsync(20);
		confirmCorrespondingNativeInput(manager, taskId, text, "manual");
		expect(entry.summary.taskConversationSessionMetadata?.latestUserMessagePreview).toBe(text);
	});

	it("写入后确认到提交 → delivered_and_submit_confirmed", async () => {
		const manager = new TerminalSessionManager();
		const { entry } = installFakeClaudeEntry(manager, "task-receipt-confirmed", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();
		entry.summary.agentCurrentWorkPhaseGoal = {
			goalText: "上一轮阶段目标",
			source: "agent_explicit_declaration",
			updatedAt: Date.now() - 1,
			owningKanbanTaskConversationSessionId: "task-receipt-confirmed",
			owningNativeConversationSessionId: null,
			owningRuntimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId ?? null,
		};

		manager.submitTaskChatInputWhenReady("task-receipt-confirmed", "继续 RVF", {
			idempotencyKey: "key-confirmed",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS); // 提交 CR
		// 写入完成、尚未确认：此刻不得有任何结论（pending 就是「还没有结论」的诚实表达）。
		expect(outcomes).toHaveLength(0);
		expect(manager.getSummary("task-receipt-confirmed")?.agentCurrentWorkPhaseGoalInvalidatedAt).toBeUndefined();

		// 对应正文的新原生消息位于已捕获前驱之后，才能结算本条回执。
		confirmCorrespondingNativeInput(manager, "task-receipt-confirmed");
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS);
		expect(outcomes).toEqual([
			{
				status: "delivered_and_submit_confirmed",
				reason: null,
				nativeInputAcceptance: { nativeSessionId: "task-receipt-confirmed-native", eventId: "new-native-message" },
			},
		]);
		expect(manager.getSummary("task-receipt-confirmed")?.agentCurrentWorkPhaseGoalInvalidatedAt).toBeGreaterThan(
			entry.summary.agentCurrentWorkPhaseGoal.updatedAt,
		);
	});

	it("写入时 agent 已在自己的回合中 → delivered_queued_behind_active_agent_turn（该标记在写入时捕获，不是确认时）", async () => {
		const manager = new TerminalSessionManager();
		installFakeClaudeEntry(manager, "task-receipt-queued", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			lastOutputAt: null,
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-receipt-queued", "继续 RVF", {
			idempotencyKey: "key-queued",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS); // 提交 CR
		confirmCorrespondingNativeInput(manager, "task-receipt-queued");
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS);
		expect(outcomes).toEqual([
			{
				status: "delivered_queued_behind_active_agent_turn",
				reason: null,
				nativeInputAcceptance: { nativeSessionId: "task-receipt-queued-native", eventId: "new-native-message" },
			},
		]);
	});

	it("补发预算耗尽仍确认不到提交 → delivery_failed{submit_confirmation_budget_exhausted}（旧实现只打日志、回执仍是成功）", async () => {
		const manager = new TerminalSessionManager();
		installFakeClaudeEntry(manager, "task-receipt-unconfirmed", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-receipt-unconfirmed", "继续 RVF", {
			idempotencyKey: "key-unconfirmed",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS); // 提交 CR
		// 始终没有可靠接受证明，等待统一确认预算耗尽。
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS + SUBMIT_CONFIRM_DELAY_MS);
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" }]);
	});

	it("被更晚的投递抢占单飞槽 → 旧投递立刻拿到 delivery_failed{superseded_by_later_delivery}，不会永远挂着", async () => {
		const manager = new TerminalSessionManager();
		installFakeClaudeEntry(manager, "task-receipt-superseded", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-receipt-superseded", "旧消息", {
			idempotencyKey: "key-old",
			onDeliveryOutcome,
		});
		manager.submitTaskChatInputWhenReady("task-receipt-superseded", "新消息", { idempotencyKey: "key-new" });
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "superseded_by_later_delivery" }]);
	});

	it("会话在 await 期间被替换 → delivery_failed{session_ended_before_delivery}", async () => {
		const manager = new TerminalSessionManager();
		// 受控 mirror：把 attempt 卡在就绪判定的 await 上，期间把 entry.active 换掉，
		// 精确复现「await 返回时会话已不是当初那份」这条出口。
		let releaseSnapshot: (() => void) | null = null;
		const { entry } = installFakeClaudeEntry(manager, "task-receipt-session-end", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		entry.terminalStateMirror.getScreenSnapshot = (async () => {
			await new Promise<void>((resolve) => {
				releaseSnapshot = resolve;
			});
			return toScreenSnapshot(CLAUDE_READY_PROMPT);
		}) as typeof entry.terminalStateMirror.getScreenSnapshot;

		const { outcomes, onDeliveryOutcome } = collectOutcomes();
		manager.submitTaskChatInputWhenReady("task-receipt-session-end", "继续 RVF", {
			idempotencyKey: "key-session-end",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(releaseSnapshot).not.toBeNull();

		// 会话被替换成另一份 active（新 active 不带任何回执登记）。
		entry.active = {
			session: { write: vi.fn() },
			outputReactionScanBuffer: null,
			deferredStartupPromptText: null,
			lastUserInputAt: null,
			taskChatInputDeliveryTimer: null,
			taskChatInputDeliveryGeneration: 0,
			submitConfirmTimer: null,
			submitConfirmGeneration: 0,
			programmaticDeliveryReceipt: null,
			awaitingCodexPromptAfterEnter: false,
			inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
			ptyOutputChunkArrivalSequenceNumber: 0,
		} as unknown as typeof entry.active;

		(releaseSnapshot as unknown as () => void)();
		// 就绪判定内部还有若干 await，单纯 flush 两个微任务不够；推进 0ms 让整条链跑完。
		await vi.advanceTimersByTimeAsync(0);
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "session_ended_before_delivery" }]);
	});

	it("取消（写入前）：拦下投递、PTY 一个字节都不写，回执为 delivery_failed{cancelled_before_delivery}", async () => {
		const manager = new TerminalSessionManager();
		const { write } = installFakeClaudeEntry(manager, "task-cancel-before", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-cancel-before", "继续 RVF", {
			idempotencyKey: "key-cancel",
			onDeliveryOutcome,
		});
		expect(manager.cancelTaskChatInputDelivery("task-cancel-before", "key-cancel")).toBe("cancelled_before_delivery");
		expect(outcomes).toEqual([{ status: "delivery_failed", reason: "cancelled_before_delivery" }]);

		// 取消后继续推进：在途 attempt 复查代际发现已过时 → 绝不补写。
		await vi.advanceTimersByTimeAsync(PAST_DEADLINE_MS);
		expect(write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["))).toHaveLength(0);
	});

	it("取消（写入后）：诚实返回 already_delivered，不伪造取消成功", async () => {
		const manager = new TerminalSessionManager();
		const { write } = installFakeClaudeEntry(manager, "task-cancel-late", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-cancel-late", "继续 RVF", {
			idempotencyKey: "key-cancel-late",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write.mock.calls.filter((call) => String(call[0]).startsWith("SUBMIT["))).toHaveLength(1);

		expect(manager.cancelTaskChatInputDelivery("task-cancel-late", "key-cancel-late")).toBe("already_delivered");
		// 晚到的取消不得篡改结论：此刻仍无终态（等确认链落定）。
		expect(outcomes).toHaveLength(0);
	});

	it("取消未知 key / 无在途投递 → no_pending_delivery（幂等，无副作用）", async () => {
		const manager = new TerminalSessionManager();
		installFakeClaudeEntry(manager, "task-cancel-unknown", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
			lastOutputAt: null,
		});
		expect(manager.cancelTaskChatInputDelivery("task-cancel-unknown", "never-submitted")).toBe("no_pending_delivery");
		expect(manager.cancelTaskChatInputDelivery("task-missing", "any-key")).toBe("no_pending_delivery");
	});

	// 独立续跑的底层确认链与在途投递的撞车。共用协调器会提前让位；这里直接测试 writer 的回执隔离，
	// 保留其他自动提示入口绕过调度时仍不能误结算消息的防线。
	// 共同的守卫：只有**已写进 PTY、正在等确认**的投递才归确认链管；仍停在 awaiting_readiness 的投递
	// 一个字节都没写，续跑那条链的成败与它无关，替它下任何结论都是撒谎。
	// 未就绪屏：没有输入框，正则通道与结构判定都不命中 → 投递稳定停在 awaiting_readiness。
	const CLAUDE_SCREEN_WITHOUT_INPUT_BOX = "正在思考…\n工具调用输出若干行";

	async function writeIndependentContinuationWithSubmissionConfirmation(
		manager: TerminalSessionManager,
		taskId: string,
	): Promise<void> {
		const writer = manager as unknown as {
			entries: Map<string, { active: ActiveProcessState }>;
			writePasteSubmissionWithConfirm: (
				taskId: string,
				active: ActiveProcessState,
				text: string,
			) => Promise<boolean>;
		};
		const active = writer.entries.get(taskId)?.active;
		if (!active) throw new Error("测试缺少独立续跑所需的当前进程");
		expect(await writer.writePasteSubmissionWithConfirm(taskId, active, "核对上一步结果，再继续原任务。")).toBe(true);
	}

	it("续跑注入撞上尚未写入的在途投递 → 不误判失败；投递照常送达并诚实落定", async () => {
		// 旧实现：writePasteSubmissionWithConfirm 不区分 phase，续跑注入一来就把这条投递判成
		// delivery_failed{submit_confirmation_budget_exhausted}，却既不清投递定时器也不自增投递代际——
		// 于是「回执说失败、文本随后照样写进终端」，调用方按契约换新 key 重投就把同一段文本送两次。
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "task-receipt-continuation-race", {
			mirrorSnapshot: CLAUDE_SCREEN_WITHOUT_INPUT_BOX,
			state: "running",
			lastOutputAt: null,
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-receipt-continuation-race", "继续 RVF", {
			idempotencyKey: "key-continuation-race",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(write.mock.calls.filter((call) => call[0] === "SUBMIT[继续 RVF]")).toHaveLength(0);

		// 连接中断自动续跑写自己的续跑指令、夺走确认通道；这条投递还没写入，不该被它连坐。
		await writeIndependentContinuationWithSubmissionConfirmation(manager, "task-receipt-continuation-race");
		expect(outcomes).toEqual([]);

		// 输入框出现 → 投递照常写入（证明它确实还活着，判它失败即撒谎）。
		entry.terminalStateMirror.getScreenSnapshot = async () => toScreenSnapshot(CLAUDE_READY_PROMPT);
		entry.terminalStateMirror.getViewportSnapshot = async () => ({
			snapshot: CLAUDE_READY_PROMPT,
			cols: 80,
			rows: 24,
		});
		await vi.advanceTimersByTimeAsync(RECHECK_MS);
		expect(write.mock.calls.filter((call) => call[0] === "SUBMIT[继续 RVF]")).toHaveLength(1);
		expect(outcomes).toEqual([]);

		// 它自己的确认链才有资格下结论（分离写：先等摄入预算发出提交 CR，确认链自那一刻起跑）。
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);
		confirmCorrespondingNativeInput(manager, "task-receipt-continuation-race");
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS);
		expect(outcomes).toEqual([
			{
				status: "delivered_queued_behind_active_agent_turn",
				reason: null,
				nativeInputAcceptance: {
					nativeSessionId: "task-receipt-continuation-race-native",
					eventId: "new-native-message",
				},
			},
		]);
	});

	it("续跑注入的确认链确认到提交 → 不得替尚未写入的投递判成功（最危险的反向谎）", async () => {
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "task-receipt-continuation-confirmed", {
			mirrorSnapshot: CLAUDE_SCREEN_WITHOUT_INPUT_BOX,
			state: "running",
			lastOutputAt: null,
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-receipt-continuation-confirmed", "继续 RVF", {
			idempotencyKey: "key-continuation-confirmed",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		await writeIndependentContinuationWithSubmissionConfirmation(manager, "task-receipt-continuation-confirmed");

		// 续跑那条链同样是分离写：等满摄入预算发出提交 CR 之后，它的确认链才起跑。
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);

		// agent 收下的是**续跑指令**，输出恢复流动 → 续跑那条确认链判定已提交。
		entry.summary.lastOutputAt = Date.now() + SUBMIT_CONFIRM_DELAY_MS;
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS);
		expect(tuiFreezeWarnings.some((m) => m.includes("submit-confirmed"))).toBe(false);
		// 这条投递的文本一个字节都没写过，绝不可因此被判成 delivered_*。
		expect(write.mock.calls.filter((call) => call[0] === "SUBMIT[继续 RVF]")).toHaveLength(0);
		expect(outcomes).toEqual([]);
	});

	it("续跑注入的补发预算耗尽 → 不得替尚未写入的投递判失败", async () => {
		const manager = new TerminalSessionManager();
		const { write } = installFakeClaudeEntry(manager, "task-receipt-continuation-exhausted", {
			mirrorSnapshot: CLAUDE_SCREEN_WITHOUT_INPUT_BOX,
			state: "running",
			lastOutputAt: null, // 始终静默：续跑那条确认链一路补发到预算耗尽。
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-receipt-continuation-exhausted", "继续 RVF", {
			idempotencyKey: "key-continuation-exhausted",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		await writeIndependentContinuationWithSubmissionConfirmation(manager, "task-receipt-continuation-exhausted");

		// 续跑那条链同样是分离写：等满摄入预算发出提交 CR 之后，它的确认链才起跑。
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);

		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS + SUBMIT_CONFIRM_DELAY_MS);
		expect(tuiFreezeErrors.some((m) => m.includes("submit-unconfirmed"))).toBe(true);
		expect(write.mock.calls.filter((call) => call[0] === "SUBMIT[继续 RVF]")).toHaveLength(0);
		expect(outcomes).toEqual([]);
	});

	// 确认链另外两个收尾出口（绝对收敛上界、让位时补发预算已耗尽）同样必须只认自己那条投递。
	// 它们只在「用户正在手敲」时才可达，所以上面那三例都碰不到——但一旦被续跑链走到，
	// 后果与其余出口一模一样：判一条尚未写入 PTY 的投递失败，而它随后照常写入并提交。
	it("续跑注入的确认链撞上绝对收敛上界 → 不得替尚未写入的投递判失败", async () => {
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "task-receipt-continuation-convergence", {
			mirrorSnapshot: CLAUDE_SCREEN_WITHOUT_INPUT_BOX,
			state: "running",
			lastOutputAt: null, // 始终静默
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-receipt-continuation-convergence", "继续 RVF", {
			idempotencyKey: "key-continuation-convergence",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		await writeIndependentContinuationWithSubmissionConfirmation(manager, "task-receipt-continuation-convergence");

		// 续跑那条链同样是分离写：等满摄入预算发出提交 CR 之后，它的确认链才起跑。
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);

		// 用户持续手敲 → 续跑那条链一路让位（不消耗补发预算），最终撞上绝对收敛上界那一支。
		for (
			let elapsed = 0;
			elapsed < SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS + SUBMIT_CONFIRM_DELAY_MS;
			elapsed += SUBMIT_CONFIRM_DELAY_MS
		) {
			entry.active.lastUserInputAt = Date.now();
			await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS);
		}
		expect(tuiFreezeErrors.some((m) => m.includes("reason=confirm-chain-convergence-deadline"))).toBe(true);
		expect(write.mock.calls.filter((call) => call[0] === "SUBMIT[继续 RVF]")).toHaveLength(0);
		expect(outcomes).toEqual([]);
	});

	it("续跑注入的确认链在补发预算耗尽后撞上用户手敲 → 不得替尚未写入的投递判失败", async () => {
		const manager = new TerminalSessionManager();
		const { write, entry } = installFakeClaudeEntry(manager, "task-receipt-continuation-yield-exhausted", {
			mirrorSnapshot: CLAUDE_SCREEN_WITHOUT_INPUT_BOX,
			state: "running",
			lastOutputAt: null, // 始终静默
		});
		const { outcomes, onDeliveryOutcome } = collectOutcomes();

		manager.submitTaskChatInputWhenReady("task-receipt-continuation-yield-exhausted", "继续 RVF", {
			idempotencyKey: "key-continuation-yield-exhausted",
			onDeliveryOutcome,
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		await writeIndependentContinuationWithSubmissionConfirmation(
			manager,
			"task-receipt-continuation-yield-exhausted",
		);

		// 续跑那条链同样是分离写：等满摄入预算发出提交 CR 之后，它的确认链才起跑。
		await vi.advanceTimersByTimeAsync(PASTE_INGESTION_MAX_WAIT_MS);

		// 用户不在场的前几拍：续跑链正常补发裸回车，直到预算耗尽。
		// CR 写入总数含续跑自己那次提交 CR（分离写的第二步），故补发次数要 +1 才对得上。
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS * SUBMIT_CONFIRM_MAX_RESENDS);
		expect(write.mock.calls.filter((call) => call[0] === "\r")).toHaveLength(1);
		expect(outcomes).toEqual([]);

		// 收尾那一拍之前用户手敲 → 走「让位 + 补发预算已耗尽」那一支。
		entry.active.lastUserInputAt = Date.now();
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS);
		expect(tuiFreezeErrors.some((m) => m.includes("reason=confirm-chain-convergence-deadline"))).toBe(true);
		expect(write.mock.calls.filter((call) => call[0] === "SUBMIT[继续 RVF]")).toHaveLength(0);
		expect(outcomes).toEqual([]);
	});

	// runtime 启动清扫拿这个预算判「这条 pending 还可能有人在正常投递吗」。它必须由本文件测的那几个
	// deadline / 收敛上界常量算出来：数字偏小，清扫就会把同机并存实例的在途投递判成 delivery_failed，
	// 而终态写一次即定 —— 那种假失败事后不可纠正。故这里两条都钉：不得低于契约公布的下限，
	// 且等于当前常量集下的真实最坏路径。
	it("投递最坏预算 = 就绪 deadline + 最长让路 + 确认链收敛上界，且不低于契约 § 时序保证 1 的 190s", () => {
		// 契约 § 时序保证 1 公布的 190s 是清扫阈值的**下限**：阈值只能往保守（更大）一侧偏。
		expect(TASK_CHAT_INPUT_DELIVERY_WORST_CASE_SETTLEMENT_BUDGET_MS).toBeGreaterThanOrEqual(190_000);
		// 当前常量集下的真实最坏路径：60s 就绪 + 120s 模态让位 + 1.5s 等 paste 摄入证据 +
		// 15s 确认链绝对收敛上界。确认链那一项取的是「补发预算 10s」与「绝对收敛上界 15s」的**大者**
		// ——后者正是为「让位重排不消耗补发预算」补的兜底，只按补发预算算会低估 5s。
		// 摄入证据那 1.5s 必须单独计入：分离写之后，确认链是从**提交 CR 写入**才起算的。
		expect(TASK_CHAT_INPUT_DELIVERY_WORST_CASE_SETTLEMENT_BUDGET_MS).toBe(196_500);
	});
});

describe("session-manager · Claude 中断标记交还用户回合", () => {
	const queuedHead = {
		queueEntryId: "queued-after-interrupt",
		taskId: "interrupt",
		text: "排队等 agent 空闲的消息",
		deliverTogetherWithNextQueuedEntry: false,
		sourcePromptLibraryEntryId: null,
		sourcePromptLibraryEntryTextSha256: null,
		deliveryState: "queued" as const,
		deliveryAttemptCount: 0,
		lastAttemptedAt: null,
		settledAt: null,
		dispatchIdempotencyKey: null,
		claimedForSessionIncarnationId: null,
		claimedAtTurnSequence: null,
		enqueuedAt: Date.now() - 1_000,
		expiresAt: Date.now() + 3_600_000,
		lastDeliveryFailureNote: null,
		survivedRuntimeRestartAtEpochMs: null,
		humanReconfirmedAfterRuntimeRestartAtEpochMs: null,
	};
	const blockReasonFor = (summary: RuntimeTaskSessionSummary | null) =>
		resolveQueuedPromptDispatchBlockReason({
			headEntry: { ...queuedHead, taskId: summary?.taskId ?? "interrupt" },
			sessionSummary: summary,
			hasPendingProgrammaticTaskChatInputDelivery: false,
			nowEpochMs: Date.now(),
		});

	it.each([
		{ label: "agent 回合", facets: { turnOwner: "agent", liveness: "live", userTurnKind: null }, state: "running" },
		{
			label: "计划评审模态",
			facets: { turnOwner: "user", liveness: "live", userTurnKind: "plan_review" },
			state: "awaiting_review",
		},
	])("$label 中按 Esc：交还用户回合（interrupted），不触发完成通知，Queue 门控放行", ({ facets, state }) => {
		const manager = new TerminalSessionManager();
		const taskId = `interrupt-${state}`;
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state,
			reviewReason: state === "running" ? null : "hook",
			facets,
		});
		expect(blockReasonFor(entry.summary)).not.toBeNull();
		const result = manager.returnTurnToUserAfterClaudeCodeUserInterruption(taskId, {
			runtimeSessionIncarnationId: `${taskId}-incarnation`,
			nativeSessionId: `${taskId}-native`,
			interruptedAtMs: Date.now(),
		});
		const after = resolveSessionFacets(entry.summary);
		expect(result).not.toBeNull();
		expect(after).toEqual({ turnOwner: "user", liveness: "live", userTurnKind: "interrupted" });
		expect(entry.summary.reviewReason).toBe("hook");
		expect(isNotifiableUserTurn(after)).toBe(false);
		expect(blockReasonFor(entry.summary)).toBeNull();
	});

	it("中断之后已有新的 hook 时标记过时，不改回合；非 Claude 会话不处理", () => {
		const manager = new TerminalSessionManager();
		const taskId = "interrupt-stale";
		const interruptedAtMs = Date.now() - 5_000;
		const { entry } = installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			facets: { turnOwner: "agent", liveness: "live", userTurnKind: null },
		});
		entry.summary.lastHookAt = Date.now();
		const reclaim = () =>
			manager.returnTurnToUserAfterClaudeCodeUserInterruption(taskId, {
				runtimeSessionIncarnationId: `${taskId}-incarnation`,
				nativeSessionId: `${taskId}-native`,
				interruptedAtMs,
			});
		expect(reclaim()).toBeNull();
		expect(resolveSessionFacets(entry.summary).turnOwner).toBe("agent");
		entry.summary.lastHookAt = null;
		entry.summary.agentId = "codex";
		expect(reclaim()).toBeNull();
		expect(resolveSessionFacets(entry.summary).turnOwner).toBe("agent");
	});
});

describe("session-manager · Claude 中断后唤醒转录读取与回合中途送达", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it("Claude 的 agent 回合中有人按键后分两拍请求转录读取；Codex 与空闲回合不请求", async () => {
		const manager = new TerminalSessionManager();
		const probes: string[] = [];
		manager.onClaudeCodeUserInterruptionProbeRequested((summary) => probes.push(summary.taskId));
		installFakeClaudeEntry(manager, "probe-claude", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			facets: { turnOwner: "agent", liveness: "live", userTurnKind: null },
		});
		const { entry: codexEntry } = installFakeClaudeEntry(manager, "probe-codex", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "running",
			facets: { turnOwner: "agent", liveness: "live", userTurnKind: null },
		});
		codexEntry.summary.agentId = "codex";
		installFakeClaudeEntry(manager, "probe-idle", {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		for (const taskId of ["probe-claude", "probe-codex", "probe-idle"])
			manager.writeInput(taskId, Buffer.from("\u001b"));
		await vi.advanceTimersByTimeAsync(1_500);
		expect(probes).toEqual(["probe-claude"]);
		await vi.advanceTimersByTimeAsync(4_500);
		expect(probes).toEqual(["probe-claude", "probe-claude"]);
	});

	it("Claude 的 queued_command 证明接收时 agent 正在回合中：实时回执结算为排在当前回合之后送达", async () => {
		const manager = new TerminalSessionManager();
		const taskId = "queued-command-live-receipt";
		installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		const outcomes: { status: string; reason: string | null }[] = [];
		manager.submitTaskChatInputWhenReady(taskId, "回合中途投递", {
			idempotencyKey: "queued-command",
			onDeliveryOutcome: (outcome) => outcomes.push(outcome),
		});
		await vi.advanceTimersByTimeAsync(SETTLE_MS + PASTE_INGESTION_MAX_WAIT_MS);
		confirmCorrespondingNativeInput(manager, taskId, "回合中途投递", "queued-command-event", Date.now(), true);
		await vi.advanceTimersByTimeAsync(SUBMIT_CONFIRM_DELAY_MS);
		expect(outcomes).toEqual([
			{
				status: "delivered_queued_behind_active_agent_turn",
				reason: null,
				nativeInputAcceptance: { nativeSessionId: `${taskId}-native`, eventId: "queued-command-event" },
			},
		]);
	});

	it("人工补投去重排除与其他 Kanban 投递全文相同的原生输入", () => {
		const manager = new TerminalSessionManager();
		const taskId = "dedupe-excludes-kanban-text";
		installFakeClaudeEntry(manager, taskId, {
			mirrorSnapshot: CLAUDE_READY_PROMPT,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		const text =
			"协作通知：请按简化 RVF 的流程并行派两位审核者独立审核，整合发现后逐条核实并修复，最后归档审核结论并报告结果。轮次一。";
		const enqueuedAt = Date.now();
		confirmCorrespondingNativeInput(manager, taskId, text.replace("轮次一", "轮次二"), "kanban-b", enqueuedAt + 5);
		const find = (otherKanbanDeliveryTexts: string[]) =>
			manager.findHumanNativeInputAlreadyDeliveringQueuedProgrammaticPrompt(taskId, {
				text,
				acceptedNotBeforeMs: enqueuedAt,
				runtimeSessionIncarnationId: `${taskId}-incarnation`,
				otherKanbanDeliveryTexts,
			});
		expect(find([])).not.toBeNull();
		expect(find([text.replace("轮次一", "轮次二")])).toBeNull();
	});
});
