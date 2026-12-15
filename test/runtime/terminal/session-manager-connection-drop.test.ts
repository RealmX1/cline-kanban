import type * as AutomaticFailureContinuationNativeDeliveryModule from "../../../src/terminal/automatic-agent-failure-continuation-native-delivery";

const nativeFailureContinuationDeliveryMock = vi.hoisted(() =>
	vi.fn<
		typeof AutomaticFailureContinuationNativeDeliveryModule.deliverAutomaticAgentFailureContinuationNativePrompt
	>(),
);
vi.mock("../../../src/terminal/automatic-agent-failure-continuation-native-delivery", async (importOriginal) => {
	const actual = await importOriginal<typeof AutomaticFailureContinuationNativeDeliveryModule>();
	return {
		...actual,
		deliverAutomaticAgentFailureContinuationNativePrompt: nativeFailureContinuationDeliveryMock,
		buildAutomaticAgentFailureContinuationPrompt: () => "核对上一步执行结果，避免重复操作，并继续原任务。",
	};
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());
const ensureInstructionsFileMock = vi.hoisted(() => vi.fn(async () => "/tmp/network-interruption-resume.md"));
const inspectCodexNativeRetryReadinessMock = vi.hoisted(() => vi.fn());
vi.mock("../../../src/terminal/codex-native-connection-retry-continuation-readiness", () => ({
	inspectCodexNativeConnectionRetryContinuationReadiness: inspectCodexNativeRetryReadinessMock,
}));

vi.mock("../../../src/terminal/agent-session-adapters.js", () => ({
	prepareAgentLaunch: prepareAgentLaunchMock,
	toBracketedPasteFramingWithoutTrailingSubmit: (command: string) => `\u001b[200~${command}\u001b[201~`,
	BRACKETED_PASTE_TRAILING_SUBMIT_CARRIAGE_RETURN: "\u000d",
}));

vi.mock("../../../src/terminal/pty-session.js", () => ({
	PtySession: {
		spawn: ptySessionSpawnMock,
	},
}));

vi.mock("../../../src/terminal/output-reactions/network-interruption-continuation-instructions.js", () => ({
	ensureNetworkInterruptionResumeInstructionsFile: ensureInstructionsFileMock,
	getNetworkInterruptionResumeInstructionsPath: () => "/tmp/network-interruption-resume.md",
	buildNetworkInterruptionContinuationLine: (path: string) => `继续：请先按 ${path} 自查并恢复，再继续。`,
}));

import { resolveSessionFacets } from "../../../src/core/session-activity";
import { buildDefaultOutputReactions } from "../../../src/terminal/output-reactions";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";

function requireSummary(manager: TerminalSessionManager, taskId: string) {
	const summary = manager.getSummary(taskId);
	if (!summary) throw new Error("缺少测试会话");
	return summary;
}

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

const CLAUDE_ERROR_WITH_PROMPT =
	" [31m\r⏺ API Error: Connection closed mid-response. The response above may be incomplete. [0m\r\n" +
	"╭──────────────────────╮\n│ > │\n╰──────────────────────╯";

const OUTPUT_ANALYSIS_BATCH_WINDOW_MS = 50;
async function settleOutputAnalysisBatch(): Promise<void> {
	await vi.advanceTimersByTimeAsync(OUTPUT_ANALYSIS_BATCH_WINDOW_MS);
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

async function triggerCodexNativeConnectionFailure(
	manager: TerminalSessionManager,
	taskId: string,
	options: { nativeTurnId?: string; errorMessage?: string } = {},
): Promise<void> {
	const summary = requireSummary(manager, taskId);
	await manager.reconcileCodexNativeTurnTerminalOutcome(taskId, summary, {
		workspaceId: "isolated",
		conversationSessionId: taskId,
		runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? "",
		nativeSessionId: summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? "original",
		nativeTurnId: options.nativeTurnId ?? "failed-native-turn",
		nativeTurnStartedAtMs: Date.now(),
		observedAtMs: Date.now(),
		threadStatus: "idle",
		nativeTurnStatus: "failed",
		nativeTurnErrorMessage: options.errorMessage ?? "stream disconnected: connection reset",
		activeFlags: [],
		canAcceptDirectInput: true,
		executionStatus: "finished",
	});
}

describe("共用故障恢复的会话接线（原生触发 + 禁用 PTY 原始文本正则误报）", () => {
	beforeEach(() => {
		inspectCodexNativeRetryReadinessMock.mockReset();
		nativeFailureContinuationDeliveryMock.mockReset().mockResolvedValue({ outcome: "deferred" });
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		ensureInstructionsFileMock.mockClear();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	async function startCodexRecovery(taskId: string, pid = 1203) {
		const getSession = spawnManagerWithSession(pid);
		const manager = new TerminalSessionManager({
			prepareCodexNativeSessionControlHostLaunch: async (request) => ({
				binary: request.binary,
				args: [...request.arguments],
				env: request.environment,
				endpoint: {
					workspaceId: request.workspaceId,
					conversationSessionId: request.conversationSessionId,
					runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
					socketPath: "/isolated/native-control.sock",
				},
				cleanup: async () => {},
			}),
		});
		await manager.startTaskSession({
			taskId,
			workspaceId: "isolated",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: `/isolated/${taskId}`,
			prompt: "执行任务",
		});
		manager.applyAgentNativeConversationSessionIdentity(taskId, {
			sourceAgentId: "codex",
			nativeSessionId: "original",
			transcriptPath: "/isolated/native.jsonl",
			observedAt: Date.now(),
		});
		const session = getSession();
		if (!session) throw new Error("缺少测试终端");
		return { manager, session };
	}

	it("默认已摘掉 PTY 原始文本正则触发路径：buildDefaultOutputReactions 返回空且原始报错文本不触发自动续跑", async () => {
		expect(buildDefaultOutputReactions()).toEqual([]);

		// Claude 原始 PTY 报错文本（哪怕包含常见网络错误关键词与提示符）绝不触发自动续跑或注入。
		const getClaudeSession = spawnManagerWithSession(1001);
		const claudeManager = new TerminalSessionManager();
		await claudeManager.startTaskSession({
			taskId: "claude-no-regex-trigger",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/isolated/claude-no-regex",
			prompt: "执行任务",
		});
		const claudeSession = getClaudeSession();
		if (!claudeSession) throw new Error("缺少测试终端");
		claudeSession.triggerData(CLAUDE_ERROR_WITH_PROMPT);
		claudeSession.triggerData("Error: read ECONNRESET\nrate limit exceeded\n");
		await settleOutputAnalysisBatch();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(claudeManager.getSummary("claude-no-regex-trigger")?.automaticAgentFailureContinuation ?? null).toBeNull();
		expect(claudeManager.getSummary("claude-no-regex-trigger")?.connectionRetry ?? null).toBeNull();
		expect(claudeManager.getSummary("claude-no-regex-trigger")?.liveness).toBe("live");
		expect(claudeSession.write).not.toHaveBeenCalled();
		claudeManager.dispose();

		// Codex 原始 PTY 输出网络文本同样不触发（必须经结构化原生回合失败证据触发）。
		const { manager: codexManager, session: codexSession } = await startCodexRecovery("codex-no-regex-trigger", 1002);
		codexSession.triggerData("Error: read ECONNRESET\nstream disconnected before completion\n› ");
		await settleOutputAnalysisBatch();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(codexManager.getSummary("codex-no-regex-trigger")?.automaticAgentFailureContinuation ?? null).toBeNull();
		expect(codexManager.getSummary("codex-no-regex-trigger")?.liveness).toBe("live");
		expect(nativeFailureContinuationDeliveryMock).not.toHaveBeenCalled();
		codexManager.dispose();
	});

	it.each([
		"question",
		"plan_review",
		"permission",
		"needs_input",
		"park",
		"human_input",
		"new_chat_message",
		"native_identity",
		"session_ended",
	] as const)("原生发送核验在途时发生 %s，迟到结果不能恢复旧 episode 或写 PTY", async (intervention) => {
		const { manager, session } = await startCodexRecovery("native-recovery", 1201);
		let finish: (value: { outcome: "accepted_running" }) => void = () => {};
		nativeFailureContinuationDeliveryMock.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		await triggerCodexNativeConnectionFailure(manager, "native-recovery");
		await vi.advanceTimersByTimeAsync(4_000);
		expect(nativeFailureContinuationDeliveryMock).toHaveBeenCalledOnce();
		if (intervention === "human_input") manager.writeInput("native-recovery", Buffer.from("人工接管"));
		else if (intervention === "new_chat_message")
			manager.submitTaskChatInputWhenReady("native-recovery", "人工新目标");
		else if (intervention === "session_ended") manager.stopTaskSession("native-recovery");
		else if (intervention === "native_identity")
			manager.applyAgentNativeConversationSessionIdentity("native-recovery", {
				sourceAgentId: "codex",
				nativeSessionId: "replacement",
				transcriptPath: "/isolated/replacement.jsonl",
				observedAt: Date.now(),
			});
		else if (intervention === "park") manager.parkTaskSessionAwaitingDispatchedBackgroundWork("native-recovery");
		else manager.transitionToReview("native-recovery", "hook", intervention);
		finish({ outcome: "accepted_running" });
		await vi.advanceTimersByTimeAsync(0);
		const summary = manager.getSummary("native-recovery");
		if (!summary) throw new Error("缺少会话");
		const phase = summary.automaticAgentFailureContinuation?.phase;
		const modal =
			intervention === "question" ||
			intervention === "plan_review" ||
			intervention === "permission" ||
			intervention === "needs_input";
		expect(phase).not.toBe("executing");
		if (modal) {
			expect(phase).not.toBe("cancelled");
			expect(resolveSessionFacets(summary)).toEqual({
				turnOwner: "user",
				liveness: "live",
				userTurnKind: intervention,
			});
		} else if (intervention === "native_identity") expect(summary.automaticAgentFailureContinuation).toBeNull();
		else expect(phase).toBe("cancelled");
		const automaticWrites = session.write.mock.calls.filter(
			([text]) => String(text).includes("[200~") || text === "\r",
		);
		expect(automaticWrites).toEqual([]);
		manager.stopTaskSession("native-recovery");
		manager.dispose();
	});

	it.each([
		"before_delivery_registration",
		"after_delivery_registration",
		"delayed_old_stop",
		"accepted_result_without_callback",
	] as const)("%s 的旧故障 Stop 不得在新续跑工具活动时重放成 Review", async (stopTiming) => {
		const taskId = `stale-fault-stop-${stopTiming}`;
		const { manager } = await startCodexRecovery(taskId);
		let startSubmission = () => {};
		let finishDelivery = () => {};
		nativeFailureContinuationDeliveryMock.mockImplementation(
			(input) =>
				new Promise((resolve) => {
					startSubmission = () => input.onSubmissionStarted?.();
					finishDelivery = () => resolve({ outcome: "accepted_running", nativeTurnId: "retry-turn" });
				}),
		);
		try {
			await triggerCodexNativeConnectionFailure(manager, taskId);
			const failedTurnStopObservedAtMs = Date.now();
			if (stopTiming === "before_delivery_registration" || stopTiming === "accepted_result_without_callback")
				manager.transitionToReview(taskId, "hook");
			await vi.advanceTimersByTimeAsync(4_000);
			expect(nativeFailureContinuationDeliveryMock).toHaveBeenCalledOnce();
			if (stopTiming === "after_delivery_registration") {
				expect(manager.getSummary(taskId)?.automaticAgentFailureContinuation?.activeDeliveryId).toBeTruthy();
				manager.transitionToReview(taskId, "hook");
			}
			if (stopTiming !== "accepted_result_without_callback") startSubmission();
			finishDelivery();
			await vi.advanceTimersByTimeAsync(1);
			expect(manager.getSummary(taskId)?.automaticAgentFailureContinuation?.phase).toBe("executing");
			if (stopTiming === "delayed_old_stop")
				manager.transitionToReview(taskId, "hook", undefined, {
					domainEventObservedAtEpochMs: failedTurnStopObservedAtMs,
				});
			manager.recordEffectiveAgentConversationActivity(taskId, {
				observedAtMs: Date.now(),
				evidenceKind: "persisted_agent_transcript",
				activityKind: "tool_activity",
				eventId: "new-retry-turn-tool-activity",
				nativeSessionId: "original",
			});
			expect(manager.getSummary(taskId)).toMatchObject({
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
				automaticAgentFailureContinuation: { phase: "executing", acceptedCount: 1 },
			});
			const episode = requireSummary(manager, taskId).automaticAgentFailureContinuation;
			if (!episode?.activeDeliveryId || episode.nextCheckAtMs == null) throw new Error("缺少原投递和后续核验时间");
			expect(episode.pendingCompletionReview?.activeDeliveryId).not.toBe(episode.activeDeliveryId);
			nativeFailureContinuationDeliveryMock.mockResolvedValue({
				outcome: "accepted_finished",
				nativeTurnId: "retry-turn",
			});
			await vi.advanceTimersByTimeAsync(episode.nextCheckAtMs - Date.now());
			expect(nativeFailureContinuationDeliveryMock).toHaveBeenCalledTimes(2);
			expect(nativeFailureContinuationDeliveryMock.mock.lastCall?.[0].record.activeDeliveryId).toBe(
				episode.activeDeliveryId,
			);
			expect(manager.getSummary(taskId)).toMatchObject({
				turnOwner: "user",
				userTurnKind: "review",
				automaticAgentFailureContinuation: { phase: "recovered", acceptedCount: 1 },
			});
			expect(
				requireSummary(manager, taskId).automaticAgentFailureContinuation?.pendingCompletionReview,
			).toBeUndefined();
		} finally {
			manager.stopTaskSession(taskId);
			manager.dispose();
		}
	});

	it("暂时没有原生失败证据时保持同一 episode，随后继续尝试", async () => {
		const { manager } = await startCodexRecovery("readiness-gap");
		nativeFailureContinuationDeliveryMock
			.mockResolvedValueOnce({ outcome: "deferred", blockingReason: "waiting_for_failed_native_turn_evidence" })
			.mockResolvedValueOnce({ outcome: "accepted_running" });
		await triggerCodexNativeConnectionFailure(manager, "readiness-gap");
		await vi.advanceTimersByTimeAsync(4_000);
		const first = manager.getSummary("readiness-gap")?.automaticAgentFailureContinuation;
		expect(first?.phase).toBe("waiting_machine_evidence");
		expect(nativeFailureContinuationDeliveryMock).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(5_000);
		const second = manager.getSummary("readiness-gap")?.automaticAgentFailureContinuation;
		expect(nativeFailureContinuationDeliveryMock).toHaveBeenCalledTimes(2);
		expect(second).toMatchObject({ episodeId: first?.episodeId, phase: "executing" });
		manager.dispose();
	});

	it("执行中的自然 Stop 进入 Review，等待中的故障 Stop 与用户停止不会被当成成功", async () => {
		const waiting = await startCodexRecovery("stop-while-waiting");
		await triggerCodexNativeConnectionFailure(waiting.manager, "stop-while-waiting");
		waiting.manager.transitionToReview("stop-while-waiting", "hook");
		expect(waiting.manager.getSummary("stop-while-waiting")?.automaticAgentFailureContinuation?.phase).toBe(
			"waiting_backoff",
		);
		expect(resolveSessionFacets(requireSummary(waiting.manager, "stop-while-waiting")).turnOwner).toBe("agent");
		waiting.manager.stopTaskSession("stop-while-waiting");
		expect(waiting.manager.getSummary("stop-while-waiting")?.automaticAgentFailureContinuation?.phase).toBe(
			"cancelled",
		);
		waiting.manager.dispose();

		const running = await startCodexRecovery("stop-while-executing");
		nativeFailureContinuationDeliveryMock.mockResolvedValue({ outcome: "accepted_running" });
		await triggerCodexNativeConnectionFailure(running.manager, "stop-while-executing");
		await vi.advanceTimersByTimeAsync(4_000);
		expect(running.manager.getSummary("stop-while-executing")?.automaticAgentFailureContinuation?.phase).toBe(
			"executing",
		);
		running.manager.transitionToReview("stop-while-executing", "hook");
		expect(running.manager.getSummary("stop-while-executing")?.automaticAgentFailureContinuation?.phase).toBe(
			"executing",
		);
		nativeFailureContinuationDeliveryMock.mockResolvedValue({ outcome: "accepted_finished" });
		await vi.advanceTimersByTimeAsync(5_000);
		expect(running.manager.getSummary("stop-while-executing")?.automaticAgentFailureContinuation?.phase).toBe(
			"recovered",
		);
		expect(resolveSessionFacets(requireSummary(running.manager, "stop-while-executing"))).toEqual({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
		});
		running.manager.dispose();
	});

	it("取消后错误 episode 标识不匹配时拒绝操作；forceStopTaskSession 在无活跃 PTY 时也能取消重试", async () => {
		const { manager, session } = await startCodexRecovery("cancel-and-force-stop", 1202);
		await triggerCodexNativeConnectionFailure(manager, "cancel-and-force-stop");
		const recovery = manager.getSummary("cancel-and-force-stop")?.automaticAgentFailureContinuation;
		if (!recovery) throw new Error("缺少恢复意图");
		expect(await manager.actOnAutomaticFailureContinuation("cancel-and-force-stop", "stale-episode", "cancel")).toBe(
			false,
		);
		expect(
			await manager.actOnAutomaticFailureContinuation("cancel-and-force-stop", recovery.episodeId, "cancel"),
		).toBe(true);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(session.write).not.toHaveBeenCalled();
		expect(manager.getSummary("cancel-and-force-stop")?.automaticAgentFailureContinuation?.phase).toBe("cancelled");
		manager.dispose();

		// 即使进程已退（entry.active === null），forceStopTaskSession 仍先取消自动恢复协调器。
		const second = await startCodexRecovery("force-stop-without-active", 1208);
		await triggerCodexNativeConnectionFailure(second.manager, "force-stop-without-active");
		expect(second.manager.getSummary("force-stop-without-active")?.automaticAgentFailureContinuation?.phase).toBe(
			"waiting_backoff",
		);
		second.session.triggerExit(1);
		await second.manager.forceStopTaskSession("force-stop-without-active");
		expect(second.manager.getSummary("force-stop-without-active")?.automaticAgentFailureContinuation?.phase).toBe(
			"cancelled",
		);
		second.manager.dispose();
	});

	it("Codex 等待重试期间非权威活动不误清重试；原故障原生回合完成后清理重连状态并标记 recovered", async () => {
		const { manager, session } = await startCodexRecovery("semantic-recovery", 1101);
		await triggerCodexNativeConnectionFailure(manager, "semantic-recovery", {
			nativeTurnId: "fault-turn-1",
		});
		const errorAt = manager.getSummary("semantic-recovery")?.connectionRetry?.firstErrorAt;
		if (!errorAt) throw new Error("缺少重试 episode");
		manager.recordEffectiveAgentConversationActivity("semantic-recovery", {
			observedAtMs: errorAt + 1,
			evidenceKind: "native_user_prompt_acceptance",
			activityKind: "accepted_user_input",
		});
		expect(manager.getSummary("semantic-recovery")?.liveness).toBe("retrying");

		const summaryBefore = requireSummary(manager, "semantic-recovery");
		await manager.reconcileCodexNativeTurnTerminalOutcome("semantic-recovery", summaryBefore, {
			workspaceId: "isolated",
			conversationSessionId: "semantic-recovery",
			runtimeSessionIncarnationId: summaryBefore.runtimeSessionIncarnationId ?? "",
			nativeSessionId: "original",
			nativeTurnId: "fault-turn-1",
			nativeTurnStartedAtMs: errorAt,
			observedAtMs: errorAt + 500,
			threadStatus: "idle",
			nativeTurnStatus: "completed",
			activeFlags: [],
			canAcceptDirectInput: true,
			executionStatus: "finished",
		});
		expect(manager.getSummary("semantic-recovery")?.connectionRetry).toBeNull();
		expect(manager.getSummary("semantic-recovery")?.liveness).toBe("live");
		expect(manager.getSummary("semantic-recovery")?.automaticAgentFailureContinuation?.phase).toBe("recovered");
		await vi.advanceTimersByTimeAsync(30_000);
		expect(session.write).not.toHaveBeenCalled();
		manager.stopTaskSession("semantic-recovery");
		manager.dispose();
	});
});
