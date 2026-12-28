import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAcpTaskSessionEntry, updateAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import { applyAcpSessionUpdate } from "../../../src/acp-client-session/acp-session-update-adapter";
import {
	createAntigravityTranscriptTailStepTracker,
	readAntigravityPromptCacheRecordFromRange,
} from "../../../src/agent-session-history/antigravity-native-transcript";
import { isHookEventCoalescibleInAgentSessionPtyHostSpool } from "../../../src/commands/hooks";
import type { RuntimeCrossProjectTaskSwitcherEntry, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	assignCrossProjectTaskSwitcherSections,
	isCrossProjectTaskSwitcherEntryWaitingOnLegalBackgroundWork,
	RUNNING_ENTRY_QUIET_THRESHOLD_MS,
	resolveRunningTaskEntryQuietState,
} from "../../../src/core/cross-project-recently-active-task-switcher-section-assignment";
import {
	hasActiveBackgroundWorkEvidence,
	isSessionInterruptedMidWork,
	isSessionReadyForUserOrOrchestratorReview,
	mergeSummaryWithFacets,
	resolveSessionFacets,
	resolveTaskSessionExecutionDisposition,
} from "../../../src/core/session-activity";
import { classifyCodexNativeTurnRetryableFailureReason } from "../../../src/terminal/automatic-agent-failure-continuation-native-delivery";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import type {
	HostedTerminalPtyProcessSpawnRequest,
	TerminalPtyProcessHandle,
} from "../../../src/terminal/terminal-pty-process-handle";
import { canTransitionTaskForHookEvent } from "../../../src/trpc/hook-event-task-transition-gate";

const managersToDispose: TerminalSessionManager[] = [];

function requireSummary(manager: TerminalSessionManager, taskId: string): RuntimeTaskSessionSummary {
	const summary = manager.getSummary(taskId);
	if (!summary) throw new Error(`缺少测试会话 ${taskId}`);
	return summary;
}

function createFakePtySpawner() {
	const spawned: Array<{
		request: HostedTerminalPtyProcessSpawnRequest;
		pid: number;
		emitOutput: (text: string) => void;
		emitExit: (code: number, interrupted?: boolean) => void;
		stopCalls: Array<{ interrupted?: boolean } | undefined>;
	}> = [];
	const spawner = {
		spawnHostedTerminalPtyProcess: async (request: HostedTerminalPtyProcessSpawnRequest) => {
			let exited = false;
			let markedInterrupted = false;
			const pid = 7100 + spawned.length + 1;
			const record = {
				request,
				pid,
				stopCalls: [] as Array<{ interrupted?: boolean } | undefined>,
				emitOutput: (text: string) => request.onData(Buffer.from(text, "utf8")),
				emitExit: (code: number, interrupted?: boolean) => {
					if (exited) return;
					exited = true;
					if (interrupted !== undefined) markedInterrupted = interrupted;
					request.onExit({ exitCode: code });
				},
			};
			spawned.push(record);
			const handle: TerminalPtyProcessHandle = {
				pid,
				hasExited: () => exited,
				wasInterrupted: () => markedInterrupted,
				write: () => {},
				resize: () => {},
				pause: () => {},
				resume: () => {},
				stop: (options) => {
					record.stopCalls.push(options);
					if (options?.interrupted) markedInterrupted = true;
					record.emitExit(143);
				},
			};
			return handle;
		},
	};
	return { spawned, spawner };
}

function makeSwitcherEntry(
	taskId: string,
	overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {},
): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: taskId,
		agentId: "claude",
		createdAt: 0,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		columnId: "in_progress",
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: 0,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
		agentProcessStartedAt: null,
		...overrides,
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const manager of managersToDispose.splice(0)) {
		manager.markInterruptedAndStopAll();
		manager.dispose();
	}
});

describe("核心语义分离：Interrupted Mid-Work vs Ready for Review vs Active Background Work", () => {
	it("准确区分半途打断、待审/待答与活跃执行，并在离开活跃 agent 回合时清空 activeBackgroundWork", () => {
		const interruptedFacets = { turnOwner: "user", liveness: "interrupted", userTurnKind: "interrupted" } as const;
		const failedFacets = { turnOwner: "user", liveness: "failed", userTurnKind: "error" } as const;
		const exitedErrorFacets = { turnOwner: "user", liveness: "exited", userTurnKind: "error" } as const;
		const reviewFacets = { turnOwner: "user", liveness: "exited", userTurnKind: "review" } as const;
		const questionFacets = { turnOwner: "user", liveness: "live", userTurnKind: "question" } as const;

		expect(isSessionInterruptedMidWork(interruptedFacets)).toBe(true);
		expect(isSessionInterruptedMidWork(failedFacets)).toBe(true);
		expect(isSessionInterruptedMidWork(exitedErrorFacets)).toBe(true);
		expect(isSessionReadyForUserOrOrchestratorReview(interruptedFacets)).toBe(false);
		expect(isSessionReadyForUserOrOrchestratorReview(failedFacets)).toBe(false);
		expect(isSessionReadyForUserOrOrchestratorReview(exitedErrorFacets)).toBe(false);

		expect(isSessionInterruptedMidWork(reviewFacets)).toBe(false);
		expect(isSessionReadyForUserOrOrchestratorReview(reviewFacets)).toBe(true);
		expect(isSessionReadyForUserOrOrchestratorReview(questionFacets)).toBe(true);

		expect(
			hasActiveBackgroundWorkEvidence({
				runningTaskCount: 0,
				runningSubagentCount: 1,
				pendingInputCount: 0,
				inFlightToolCallCount: 0,
				hasLiveShellToolProcess: false,
			}),
		).toBe(true);
		expect(
			hasActiveBackgroundWorkEvidence({
				runningTaskCount: 0,
				runningSubagentCount: 0,
				pendingInputCount: 0,
				inFlightToolCallCount: 0,
				hasLiveShellToolProcess: false,
			}),
		).toBe(false);

		const runningWithBg: RuntimeTaskSessionSummary = {
			taskId: "task-bg",
			state: "running",
			turnOwner: "agent",
			liveness: "live",
			userTurnKind: null,
			agentId: "claude",
			workspacePath: "/tmp/task-bg",
			pid: 123,
			startedAt: 1,
			updatedAt: 2,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			activeBackgroundWork: {
				runningTaskCount: 1,
				runningSubagentCount: 0,
				pendingInputCount: 0,
				inFlightToolCallCount: 0,
				hasLiveShellToolProcess: false,
			},
		};
		expect(resolveTaskSessionExecutionDisposition(runningWithBg)).toBe("running");
		const transitionedToReview = mergeSummaryWithFacets(runningWithBg, {
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
		});
		expect(transitionedToReview.activeBackgroundWork).toBeNull();
		expect(resolveTaskSessionExecutionDisposition(transitionedToReview)).toBe("ready_for_review");

		const transitionedToInterrupted = mergeSummaryWithFacets(runningWithBg, interruptedFacets);
		expect(transitionedToInterrupted.activeBackgroundWork).toBeNull();
		expect(resolveTaskSessionExecutionDisposition(transitionedToInterrupted)).toBe("interrupted");
	});
});

describe("Antigravity 转录未闭合 ask_question 识别、回弹守卫与后台计数投影", () => {
	it("尾部 tracker 正确处理单发与并行 tool_calls 中的 ask_question，并仅在对应回答步骤落地后闭合", () => {
		const tracker = createAntigravityTranscriptTailStepTracker();
		// 并行调用：['run_command', 'ask_question'] 位于 step 422 → run_command 结果在 423，ask_question 回答在 424。
		tracker.observe({
			type: "PLANNER_RESPONSE",
			source: "MODEL",
			status: "DONE",
			step_index: 422,
			timestamp: "2026-12-14T10:00:00.000Z",
			tool_calls: [{ name: "run_command" }, { name: "ask_question" }],
		});
		expect(tracker.finalize()?.pendingAskQuestion).toMatchObject({
			stepIndex: 422,
			expectedAnswerStepIndex: 424,
			lastToolStepIndex: 424,
		});

		// 并行工具 run_command 的结果先于 ask_question 到达（step 423）：ask_question 依然未闭合。
		tracker.observe({
			type: "RUN_COMMAND",
			source: "SYSTEM",
			status: "DONE",
			step_index: 423,
			timestamp: "2026-12-14T10:00:01.000Z",
		});
		expect(tracker.finalize()?.pendingAskQuestion).toMatchObject({
			stepIndex: 422,
			expectedAnswerStepIndex: 424,
		});

		// 用户作答后写出 step 424 → ask_question 正式闭合。
		tracker.observe({
			type: "ASK_QUESTION",
			source: "USER",
			status: "DONE",
			step_index: 424,
			timestamp: "2026-12-14T10:00:05.000Z",
		});
		expect(tracker.finalize()?.pendingAskQuestion).toBeNull();
	});

	it("未闭合 ask_question 将滞留 Running 的 Antigravity 会话翻入 user/live/question，抵挡 tool_use 回弹，作答后恢复 Running", async () => {
		const { spawned, spawner } = createFakePtySpawner();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "agy-ask-q",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: "/tmp/agy-ask-q",
			prompt: "帮我设计方案",
		});
		const incarnation = requireSummary(manager, "agy-ask-q").runtimeSessionIncarnationId ?? "";
		const nativeId = "11111111-2222-4333-8444-555555555555";
		const pty = spawned[0];
		// agy 标题处于 tool_use 且无后台任务，同时绑定 nativeSessionId。
		pty.emitOutput(`\u001b]0;kanban-agy ${incarnation} tool_use ${nativeId} bg=0,0,0\u0007`);
		expect(resolveSessionFacets(requireSummary(manager, "agy-ask-q"))).toEqual({
			turnOwner: "agent",
			liveness: "live",
			userTurnKind: null,
		});

		// 原生转录观察到末尾停在未闭合 ask_question → 立即翻入 user/live/question。
		manager.reconcileAntigravityTranscriptTailStep("agy-ask-q", {
			runtimeSessionIncarnationId: incarnation,
			nativeSessionId: nativeId,
			tailStep: {
				highestStepIndex: 10,
				highestTurnProgressionStepIndex: 10,
				observedStepIndices: [10],
				pendingAskQuestion: {
					stepIndex: 10,
					expectedAnswerStepIndex: 11,
					lastToolStepIndex: 11,
					observedAtMs: Date.now(),
				},
			},
		});
		expect(resolveSessionFacets(requireSummary(manager, "agy-ask-q"))).toEqual({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "question",
		});

		// agy 标题再次重绘 tool_use / working 不得把等待作答的会话弹回 Running。
		pty.emitOutput(`\u001b]0;kanban-agy ${incarnation} tool_use ${nativeId} bg=0,0,0\u0007`);
		pty.emitOutput(`\u001b]0;kanban-agy ${incarnation} working ${nativeId} bg=0,0,0\u0007`);
		expect(resolveSessionFacets(requireSummary(manager, "agy-ask-q"))).toEqual({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "question",
		});

		// 用户作答后转录闭合（pendingAskQuestion=null 且 observedStepIndices 含 11）→ 恢复 agent/live。
		manager.reconcileAntigravityTranscriptTailStep("agy-ask-q", {
			runtimeSessionIncarnationId: incarnation,
			nativeSessionId: nativeId,
			tailStep: {
				highestStepIndex: 11,
				highestTurnProgressionStepIndex: 10,
				observedStepIndices: [10, 11],
				pendingAskQuestion: null,
			},
		});
		expect(resolveSessionFacets(requireSummary(manager, "agy-ask-q"))).toEqual({
			turnOwner: "agent",
			liveness: "live",
			userTurnKind: null,
		});

		// 后台工作计数 bg=2,1,0 实时投影到 summary.activeBackgroundWork。
		pty.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${nativeId} bg=2,1,0\u0007`);
		expect(requireSummary(manager, "agy-ask-q").activeBackgroundWork).toMatchObject({
			runningTaskCount: 2,
			runningSubagentCount: 1,
			pendingInputCount: 0,
		});
	});

	it("Antigravity 已 park 等待所属后台执行时，收到 idle + bg=0,0,0 记录 parkedMainAgentTurnCompletion", async () => {
		const { spawned, spawner } = createFakePtySpawner();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "agy-parked-idle",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: "/tmp/agy-parked-idle",
			prompt: "触发后台部署",
		});
		const incarnation = requireSummary(manager, "agy-parked-idle").runtimeSessionIncarnationId ?? "";
		const nativeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
		manager.parkTaskSessionAwaitingDispatchedBackgroundWork("agy-parked-idle", {
			owningCommandExecutionId: "cmd-exec-1",
		});
		spawned[0].emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${nativeId} bg=0,0,0\u0007`);
		expect(requireSummary(manager, "agy-parked-idle").parkedMainAgentTurnCompletion).toMatchObject({
			runtimeSessionIncarnationId: incarnation,
		});
	});
});

describe("退出、闲置回收与重启对账写点语义", () => {
	it("闲置回收 SIGTERM(143) 停掉已处于 user/live/review 的会话时保留用户回合，降级为 exited 而非 error", async () => {
		const { spawned, spawner } = createFakePtySpawner();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "reclaim-review",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/reclaim-review",
			prompt: "完成审查",
		});
		manager.transitionToReview("reclaim-review", "hook");
		expect(resolveSessionFacets(requireSummary(manager, "reclaim-review"))).toEqual({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
		});
		// stopTaskSession 对 user 回合不传 interrupted，SIGTERM 退出码 143 必须保留 review。
		manager.stopTaskSession("reclaim-review");
		expect(spawned[0].stopCalls).toEqual([undefined]);
		expect(resolveSessionFacets(requireSummary(manager, "reclaim-review"))).toEqual({
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
		});
		expect(requireSummary(manager, "reclaim-review").reviewReason).toBe("hook");
		expect(requireSummary(manager, "reclaim-review").interruptionEvidence).toBeUndefined();

		// 正在工作中的 agent 回合被 stopTaskSession 停止 → 显式标为 interrupted。
		await manager.startTaskSession({
			taskId: "stop-mid-work",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/stop-mid-work",
			prompt: "还在写代码",
		});
		manager.stopTaskSession("stop-mid-work");
		expect(spawned[1].stopCalls).toEqual([{ interrupted: true }]);
		expect(resolveSessionFacets(requireSummary(manager, "stop-mid-work"))).toEqual({
			turnOwner: "user",
			liveness: "interrupted",
			userTurnKind: "interrupted",
		});
		expect(requireSummary(manager, "stop-mid-work").reviewReason).toBe("interrupted");
		expect(requireSummary(manager, "stop-mid-work").interruptionEvidence?.kind).toBe("interrupted");

		await manager.startTaskSession({
			taskId: "runtime-shutdown",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/runtime-shutdown",
			prompt: "执行工作",
		});
		manager.markInterruptedAndStopAll();
		expect(requireSummary(manager, "runtime-shutdown").interruptionEvidence?.kind).toBe("system_stopped");
	});

	it("冷重启丢进程后 agent 回合记为 interrupted，但重启前落盘的真实 Stop hook 仍可将其恢复为 exited/review", () => {
		const manager = new TerminalSessionManager();
		managersToDispose.push(manager);
		const startedAt = 1_700_000_000_000;
		manager.hydrateFromRecord({
			"lost-agent": {
				taskId: "lost-agent",
				state: "running",
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
				agentId: "claude",
				workspacePath: "/tmp/lost-agent",
				pid: 99_999,
				startedAt,
				updatedAt: startedAt + 1_000,
				lastOutputAt: startedAt + 1_000,
				reviewReason: null,
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
				runtimeSessionIncarnationId: "inc-before-restart",
				agentResponseGenerationTurnSequence: 1,
			},
		});
		expect(resolveSessionFacets(requireSummary(manager, "lost-agent"))).toEqual({
			turnOwner: "user",
			liveness: "interrupted",
			userTurnKind: "interrupted",
		});

		expect(requireSummary(manager, "lost-agent").interruptionEvidence?.kind).toBe("runtime_lost");
		const recovered = manager.recordRecoveredHistoricalHookReviewLifecycleEvent("lost-agent", {
			runtimeSessionIncarnationId: "inc-before-restart",
			agentTurnSequence: 1,
			capturedAtEpochMs: startedAt + 5_000,
			deliveryIdempotencyKey: "hook-stop-before-restart",
		});
		expect(recovered).not.toBeNull();
		if (!recovered) throw new Error("预期历史 Stop hook 恢复成功");
		expect(recovered.interruptionEvidence).toBeNull();
		expect(resolveSessionFacets(recovered)).toEqual({
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
		});
	});
});

describe("Claude hook 与 ACP 后台工作信号投影", () => {
	it("Claude SubagentStart/SubagentStop 与 PreToolUse/PostToolUse 投影到 activeBackgroundWork（排除提问/计划审批工具）", async () => {
		const { spawner } = createFakePtySpawner();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "claude-bg",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/claude-bg",
			prompt: "跑测试并派子代理",
		});

		manager.recordHookSubagentLifecycle("claude-bg", "started");
		expect(requireSummary(manager, "claude-bg").activeBackgroundWork).toMatchObject({
			runningSubagentCount: 1,
			inFlightToolCallCount: 0,
		});

		manager.applyHookActivity("claude-bg", {
			hookEventName: "PreToolUse",
			toolName: "Bash",
			activityText: "Running Bash",
		});
		expect(requireSummary(manager, "claude-bg").activeBackgroundWork).toMatchObject({
			runningSubagentCount: 1,
			inFlightToolCallCount: 1,
		});

		// AskUserQuestion / ExitPlanMode 是等待人答复，不得算作后台工具执行。
		manager.applyHookActivity("claude-bg", {
			hookEventName: "PreToolUse",
			toolName: "AskUserQuestion",
			activityText: "Asking question",
		});
		expect(requireSummary(manager, "claude-bg").activeBackgroundWork?.inFlightToolCallCount).toBe(1);

		manager.applyHookActivity("claude-bg", {
			hookEventName: "PostToolUse",
			toolName: "Bash",
			activityText: "Completed Bash",
		});
		manager.recordHookSubagentLifecycle("claude-bg", "stopped");
		expect(requireSummary(manager, "claude-bg").activeBackgroundWork).toBeNull();
	});

	it("ACP tool_call 与 tool_call_update(completed) 投影到 summary.activeBackgroundWork.inFlightToolCallCount", () => {
		const emitted: RuntimeTaskSessionSummary[] = [];
		const entry = createAcpTaskSessionEntry("acp-bg", "omp");
		updateAcpSummary(entry, {
			turnOwner: "agent",
			liveness: "live",
			userTurnKind: null,
			pid: 4321,
			workspacePath: "/tmp/acp-bg",
		});
		const context = {
			taskId: "acp-bg",
			agentId: "omp" as const,
			pid: 4321,
			entry,
			isReplayingPersistedConversationHistory: false,
			emitSummary: (summary: RuntimeTaskSessionSummary) => emitted.push(summary),
			emitMessage: () => {},
		};
		applyAcpSessionUpdate(context, {
			sessionId: "acp-session-1",
			update: {
				sessionUpdate: "tool_call",
				toolCallId: "tc-1",
				title: "run_shell",
				kind: "execute",
				status: "in_progress",
			},
		});
		expect(entry.summary.activeBackgroundWork).toMatchObject({ inFlightToolCallCount: 1 });

		applyAcpSessionUpdate(context, {
			sessionId: "acp-session-1",
			update: {
				sessionUpdate: "tool_call_update",
				toolCallId: "tc-1",
				status: "completed",
			},
		});
		expect(entry.summary.activeBackgroundWork).toBeNull();
		expect(emitted.length).toBeGreaterThanOrEqual(2);
	});
});

describe("Running 活跃/静默分层与合法后台等待豁免", () => {
	const NOW_MS = 10_000_000_000;
	const MINUTE_MS = 60_000;

	it("超过 15 分钟无有效对话推进（即便有刚刷新的 PTY lastOutputAt）标为 quiet 并排在活跃运行之后", () => {
		const active = makeSwitcherEntry("active-task", {
			agentProcessStartedAt: NOW_MS - 30 * MINUTE_MS,
			lastConversationProgressObservation: {
				observedAtMs: NOW_MS - 2 * MINUTE_MS,
				evidenceKind: "agent_lifecycle_hook_event",
			},
		});
		const quiet = makeSwitcherEntry("quiet-task", {
			agentProcessStartedAt: NOW_MS - 40 * MINUTE_MS,
			lastOutputAt: NOW_MS - 1_000, // PTY 重绘不构成有效对话推进。
			lastConversationProgressObservation: {
				observedAtMs: NOW_MS - (RUNNING_ENTRY_QUIET_THRESHOLD_MS + MINUTE_MS),
				evidenceKind: "agent_lifecycle_hook_event",
			},
		});
		expect(resolveRunningTaskEntryQuietState(active, NOW_MS)).toEqual({
			isQuiet: false,
			quietForMs: null,
			waitingOnLegalBackgroundWork: false,
		});
		expect(resolveRunningTaskEntryQuietState(quiet, NOW_MS)).toMatchObject({
			isQuiet: true,
			waitingOnLegalBackgroundWork: false,
		});

		const assigned = assignCrossProjectTaskSwitcherSections({
			entriesInProjects: [
				{ workspaceId: "ws-a", projectName: "ws-a", entry: quiet },
				{ workspaceId: "ws-a", projectName: "ws-a", entry: active },
			],
			nowMs: NOW_MS,
			remainingSectionOrderingMode: "most_recent_conversation_progress_only",
			remainingSectionActivityHorizonMs: 7 * 24 * 60 * MINUTE_MS,
		});
		expect(assigned.runningEntries.map(({ entry }) => entry.taskId)).toEqual(["active-task", "quiet-task"]);
	});

	it("等待脚本、子代理、外部代理回复或同卡侧会话有新推进的任务严格豁免静默与打断，维持正常活跃 Running", () => {
		const staleProgress = {
			agentProcessStartedAt: NOW_MS - 45 * MINUTE_MS,
			lastConversationProgressObservation: {
				observedAtMs: NOW_MS - 40 * MINUTE_MS,
				evidenceKind: "agent_lifecycle_hook_event" as const,
			},
		};
		const parkedWaitingExternal = makeSwitcherEntry("parked-external", {
			...staleProgress,
			isParkedAwaitingDispatchedBackgroundWork: true,
		});
		const waitingSubagent = makeSwitcherEntry("waiting-subagent", {
			...staleProgress,
			activeBackgroundWork: {
				runningTaskCount: 0,
				runningSubagentCount: 1,
				pendingInputCount: 0,
				inFlightToolCallCount: 0,
				hasLiveShellToolProcess: false,
			},
		});
		const waitingShellScript = makeSwitcherEntry("waiting-shell", {
			...staleProgress,
			activeBackgroundWork: {
				runningTaskCount: 0,
				runningSubagentCount: 0,
				pendingInputCount: 0,
				inFlightToolCallCount: 0,
				hasLiveShellToolProcess: true,
			},
		});
		const activePeerSession = makeSwitcherEntry("active-peer", {
			...staleProgress,
			taskConversationSessionActivityObservations: [
				{
					sessionId: "peer-1",
					role: "task_collaborator",
					agentId: "claude",
					lastEffectiveAgentConversationActivityObservation: {
						observedAtMs: NOW_MS - 3 * MINUTE_MS,
						evidenceKind: "agent_lifecycle_hook_event",
						activityKind: "tool_activity",
					},
					lastAgentConversationUserHandoffObservation: null,
				},
			],
		});

		for (const bgEntry of [parkedWaitingExternal, waitingSubagent, waitingShellScript]) {
			expect(isCrossProjectTaskSwitcherEntryWaitingOnLegalBackgroundWork(bgEntry)).toBe(true);
			expect(resolveRunningTaskEntryQuietState(bgEntry, NOW_MS)).toEqual({
				isQuiet: false,
				quietForMs: null,
				waitingOnLegalBackgroundWork: true,
			});
		}
		// 同卡侧会话有 3 分钟前有效推进 → 聚合推进时间刷新，不算 quiet。
		expect(resolveRunningTaskEntryQuietState(activePeerSession, NOW_MS).isQuiet).toBe(false);

		const assigned = assignCrossProjectTaskSwitcherSections({
			entriesInProjects: [parkedWaitingExternal, waitingSubagent, waitingShellScript, activePeerSession].map(
				(entry) => ({ workspaceId: "ws-a", projectName: "ws-a", entry }),
			),
			nowMs: NOW_MS,
			remainingSectionOrderingMode: "most_recent_conversation_progress_only",
			remainingSectionActivityHorizonMs: 7 * 24 * 60 * MINUTE_MS,
		});
		expect(assigned.runningEntries).toHaveLength(4);
		expect(assigned.interruptedEntries).toHaveLength(0);
	});
});

describe("RVF 回归锁：空闲扫描后台豁免、Antigravity 长响应/乱序/在途投递、Codex 429/中断与 Hook 幂等/合并", () => {
	it("F1: Claude 存在活跃子代理或在途工具调用时，超过 5 分钟静默且输入框就绪也不得被 idle_stall 自动交棒 Review", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_795_000_000_000);
		const { spawned, spawner } = createFakePtySpawner();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "claude-idle-exempt",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/claude-idle-exempt",
			prompt: "派子代理跑长任务",
		});
		manager.recordHookSubagentLifecycle("claude-idle-exempt", "started");
		manager.applyHookActivity("claude-idle-exempt", {
			hookEventName: "PreToolUse",
			toolName: "Bash",
			activityText: "Running long script",
		});
		// 模拟 Claude 空闲提示符框已绘制。
		spawned[0].emitOutput("╭──────────────────────╮\n│ > │\n╰──────────────────────╯\n");
		await vi.advanceTimersByTimeAsync(7 * 60_000);
		expect(resolveSessionFacets(requireSummary(manager, "claude-idle-exempt"))).toEqual({
			turnOwner: "agent",
			liveness: "live",
			userTurnKind: null,
		});
		expect(requireSummary(manager, "claude-idle-exempt").activeBackgroundWork).toMatchObject({
			runningSubagentCount: 1,
			inFlightToolCallCount: 1,
		});
	});

	it("F2/F6/F7: 350KB 跨块长响应保留 tool_calls 识别 ask_question；跨批乱序不重开已答问题；在途投递结束后自动补判提问", async () => {
		// F6: 350 KB 跨块 PLANNER_RESPONSE(DONE) 仍能精准提取 tool_calls 并识别 ask_question。
		const tempDir = mkdtempSync(join(tmpdir(), "kanban-rvf-agy-big-"));
		try {
			const bigLine = JSON.stringify({
				type: "PLANNER_RESPONSE",
				source: "MODEL",
				status: "DONE",
				step_index: 422,
				timestamp: "2026-12-14T10:00:00.000Z",
				content: "x".repeat(350_000),
				tool_calls: [
					{ name: "run_command", args: { command: "echo hi" } },
					{ name: "ask_question", args: { questions: [{ question: "确认方案？" }] } },
				],
			});
			const filePath = join(tempDir, "transcript_full.jsonl");
			writeFileSync(filePath, `${bigLine}\n`, "utf8");
			const extracted = await readAntigravityPromptCacheRecordFromRange(filePath, {
				startByteOffset: 0,
				endByteOffsetExclusive: Buffer.byteLength(bigLine, "utf8"),
			});
			expect(extracted).not.toBeNull();
			const tracker = createAntigravityTranscriptTailStepTracker();
			if (extracted) tracker.observe(extracted);
			expect(tracker.finalize()?.pendingAskQuestion).toMatchObject({
				stepIndex: 422,
				expectedAnswerStepIndex: 424,
				lastToolStepIndex: 424,
			});
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}

		// F7: 增量 tracker 继承上一批状态，迟到/重复的 step 10 不得重开已作答的 ask_question。
		const batch1 = createAntigravityTranscriptTailStepTracker();
		batch1.observe({
			type: "ASK_QUESTION",
			source: "USER",
			status: "DONE",
			step_index: 11,
			timestamp: "2026-12-14T10:00:05.000Z",
		});
		const snap1 = batch1.finalize();
		const batch2 = createAntigravityTranscriptTailStepTracker(snap1);
		batch2.observe({
			type: "PLANNER_RESPONSE",
			source: "MODEL",
			status: "DONE",
			step_index: 10,
			timestamp: "2026-12-14T10:00:00.000Z",
			tool_calls: [{ name: "ask_question" }],
		});
		expect(batch2.finalize()?.pendingAskQuestion).toBeNull();

		// F2: 程序化消息投递在途时观察到未闭合 ask_question，投递取消后立即补判进入 user/live/question。
		const { spawned, spawner } = createFakePtySpawner();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "agy-deferred-ask",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: "/tmp/agy-deferred-ask",
			prompt: "开始设计",
		});
		const incarnation = requireSummary(manager, "agy-deferred-ask").runtimeSessionIncarnationId ?? "";
		const nativeId = "22222222-3333-4444-8555-666666666666";
		spawned[0].emitOutput(`\u001b]0;kanban-agy ${incarnation} tool_use ${nativeId} bg=0,0,0\u0007`);
		// 登记一条尚未送达的程序化消息。
		manager.submitTaskChatInputWhenReady("agy-deferred-ask", "后台排队消息", {
			idempotencyKey: "pending-msg-1",
			onDeliveryOutcome: () => {},
		});
		expect(manager.hasPendingProgrammaticTaskChatInputDelivery("agy-deferred-ask")).toBe(true);
		manager.reconcileAntigravityTranscriptTailStep("agy-deferred-ask", {
			runtimeSessionIncarnationId: incarnation,
			nativeSessionId: nativeId,
			tailStep: {
				highestStepIndex: 20,
				highestTurnProgressionStepIndex: 20,
				observedStepIndices: [20],
				pendingAskQuestion: {
					stepIndex: 20,
					expectedAnswerStepIndex: 21,
					lastToolStepIndex: 21,
					observedAtMs: Date.now(),
				},
			},
		});
		// 投递仍在途期间先暂存、不立刻翻转。
		expect(resolveSessionFacets(requireSummary(manager, "agy-deferred-ask")).turnOwner).toBe("agent");
		// 取消在途投递后，无需新转录行即可立即补判进入 user/live/question。
		manager.cancelTaskChatInputDelivery("agy-deferred-ask", "pending-msg-1");
		expect(resolveSessionFacets(requireSummary(manager, "agy-deferred-ask"))).toEqual({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "question",
		});
	});

	it("F9/F10/F16: Codex 429 多措辞、Subagent 代次与 spool 不合并、以及 Codex 原生 interrupted 不被当作正常 Review", async () => {
		// F9: 常见 429 瞬时限流均判为可重试 connection，配额耗尽保持不可重试 null。
		expect(classifyCodexNativeTurnRetryableFailureReason("unexpected status 429 Too Many Requests")).toBe(
			"connection",
		);
		expect(classifyCodexNativeTurnRetryableFailureReason("HTTP 429 Too Many Requests")).toBe("connection");
		expect(classifyCodexNativeTurnRetryableFailureReason("rate_limit_exceeded")).toBe("connection");
		expect(classifyCodexNativeTurnRetryableFailureReason("HTTP 429: insufficient_quota")).toBeNull();
		expect(classifyCodexNativeTurnRetryableFailureReason("unexpected status 429: usage limit reached")).toBeNull();

		// F10: spool 不得合并 SubagentStart / SubagentStop；recordHookSubagentLifecycle 校验代次。
		expect(
			isHookEventCoalescibleInAgentSessionPtyHostSpool({
				taskId: "t1",
				workspaceId: "ws1",
				event: "activity",
				metadata: { hookEventName: "SubagentStart" },
			}),
		).toBe(false);
		expect(
			isHookEventCoalescibleInAgentSessionPtyHostSpool({
				taskId: "t1",
				workspaceId: "ws1",
				event: "activity",
				metadata: { hookEventName: "SubagentStop" },
			}),
		).toBe(false);

		const { spawner } = createFakePtySpawner();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			prepareCodexNativeSessionControlHostLaunch: async (request) => ({
				binary: request.binary ?? "codex",
				args: [...request.arguments],
				env: request.environment,
				endpoint: {
					socketPath: "/isolated/codex-int/control.sock",
					workspaceId: request.workspaceId,
					conversationSessionId: request.conversationSessionId,
					runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
				},
				cleanup: async () => {},
			}),
		});
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "codex-native-int",
			workspaceId: "isolated",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/codex-native-int",
			prompt: "执行编码",
		});
		const incarnation = requireSummary(manager, "codex-native-int").runtimeSessionIncarnationId ?? "";
		// 错代次 SubagentStart 被拒绝。
		manager.recordHookSubagentLifecycle("codex-native-int", "started", "wrong-incarnation");
		expect(requireSummary(manager, "codex-native-int").activeBackgroundWork ?? null).toBeNull();

		// F16: Codex 原生 interrupted 必须进入 user/live/interrupted（半途打断），绝不留到 idle_stall 误翻成 Review。
		manager.applyAgentNativeConversationSessionIdentity("codex-native-int", {
			sourceAgentId: "codex",
			nativeSessionId: "native-codex-int",
			transcriptPath: "/tmp/native-codex-int.jsonl",
			observedAt: Date.now(),
		});
		const before = requireSummary(manager, "codex-native-int");
		await manager.reconcileCodexNativeTurnTerminalOutcome("codex-native-int", before, {
			workspaceId: "isolated",
			conversationSessionId: "codex-native-int",
			runtimeSessionIncarnationId: incarnation,
			nativeSessionId: "native-codex-int",
			nativeTurnId: "turn-int-1",
			nativeTurnStartedAtMs: Date.now(),
			observedAtMs: Date.now(),
			threadStatus: "idle",
			nativeTurnStatus: "interrupted",
			activeFlags: [],
			canAcceptDirectInput: true,
			executionStatus: "finished",
		});
		const after = requireSummary(manager, "codex-native-int");
		expect(after.interruptionEvidence).toMatchObject({
			kind: "interrupted",
			runtimeSessionIncarnationId: incarnation,
		});
		expect(resolveSessionFacets(after)).toEqual({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "interrupted",
		});
		expect(isSessionInterruptedMidWork(resolveSessionFacets(after))).toBe(true);
		expect(isSessionReadyForUserOrOrchestratorReview(resolveSessionFacets(after))).toBe(false);
		// FR2: user/live/interrupted 在 hook 入口闸门必须允许 UserPromptSubmit 翻回 running，与状态机同步。
		expect(canTransitionTaskForHookEvent(after, "to_in_progress", null, { hookEventName: "UserPromptSubmit" })).toBe(
			true,
		);
	});

	it("FR1/FR6: Antigravity 切换新原生对话后清空旧步骤水位；PreToolUse/PostToolUse 不在 spool 中合并", async () => {
		const { spawned, spawner } = createFakePtySpawner();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "agy-switch-conv",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: "/tmp/agy-switch-conv",
			prompt: "第一个对话",
		});
		const incarnation = requireSummary(manager, "agy-switch-conv").runtimeSessionIncarnationId ?? "";
		const conv1 = "11111111-1111-4111-8111-111111111111";
		const conv2 = "22222222-2222-4222-8222-222222222222";
		spawned[0].emitOutput(`\u001b]0;kanban-agy ${incarnation} tool_use ${conv1} bg=0,0,0\u0007`);
		manager.reconcileAntigravityTranscriptTailStep("agy-switch-conv", {
			runtimeSessionIncarnationId: incarnation,
			nativeSessionId: conv1,
			tailStep: {
				highestStepIndex: 50,
				highestTurnProgressionStepIndex: 50,
				observedStepIndices: [48, 49, 50],
				pendingAskQuestion: null,
			},
		});
		// 切换到新对话 conv2，第 2 步发起 ask_question，不能被旧对话第 50 步误判为已闭合。
		spawned[0].emitOutput(`\u001b]0;kanban-agy ${incarnation} tool_use ${conv2} bg=0,0,0\u0007`);
		manager.reconcileAntigravityTranscriptTailStep("agy-switch-conv", {
			runtimeSessionIncarnationId: incarnation,
			nativeSessionId: conv2,
			tailStep: {
				highestStepIndex: 2,
				highestTurnProgressionStepIndex: 2,
				observedStepIndices: [2],
				pendingAskQuestion: {
					stepIndex: 2,
					expectedAnswerStepIndex: 3,
					lastToolStepIndex: 3,
					observedAtMs: Date.now(),
				},
			},
		});
		expect(resolveSessionFacets(requireSummary(manager, "agy-switch-conv"))).toEqual({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "question",
		});

		// FR6: PreToolUse / PostToolUse 不得在 host spool 中合并，避免并行工具丢失计数。
		for (const hookEventName of ["PreToolUse", "PostToolUse", "PostToolUseFailure"]) {
			expect(
				isHookEventCoalescibleInAgentSessionPtyHostSpool({
					taskId: "t1",
					workspaceId: "ws1",
					event: "activity",
					metadata: { hookEventName },
				}),
			).toBe(false);
		}
	});
});
