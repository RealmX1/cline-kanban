import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeHookIngestResponse, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { HOME_AGENT_RETIRED_EXECUTION_ERROR } from "../../../src/core/home-agent-session";
import * as agentSessionRetentionLogger from "../../../src/diagnostics/agent-session-retention-logger";
import {
	DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR,
	getDiagnosticEventJournalActiveFilePath,
	waitForPendingDiagnosticEventJournalWrites,
} from "../../../src/diagnostics/rotating-jsonl-diagnostic-event-journal";
import { getNotificationLifecycleArchive } from "../../../src/notifications/notification-lifecycle-archive";
import { captureNotificationSignal } from "../../../src/notifications/notification-signal-capture";
import { createHooksApi } from "../../../src/trpc/hooks-api";
import { confirmTestNativeUserInputAcceptance } from "../../utilities/confirm-test-native-user-input-acceptance";
import { createTempDir } from "../../utilities/temp-dir";

// 文件末尾的跨层回归用例要驱动**真实** TerminalSessionManager——两档恢复守卫的状态机住在它里面，
// 用桩 manager 复述一遍就只是在测桩本身。真实 manager 会 spawn PTY 并做 agent 启动准备，故把这两条
// 外部边界桩掉。本文件其余用例仍用「按需实现方法的类型级 manager 桩」，完全不受这两个 mock 影响。
const readNativePhaseGoalMock = vi.hoisted(() =>
	vi.fn(async () => null as { goalText: string; updatedAt: number } | null),
);
vi.mock("../../../src/terminal/claude-native-task-list-current-work-phase-goal-projection.js", () => ({
	readClaudeNativeTaskListCurrentWorkPhaseGoal: readNativePhaseGoalMock,
}));

const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/terminal/agent-session-adapters.js", () => ({
	BRACKETED_PASTE_TRAILING_SUBMIT_CARRIAGE_RETURN: "\r",
	prepareAgentLaunch: prepareAgentLaunchMock,
	toBracketedPasteFramingWithoutTrailingSubmit: (text: string) => `SUBMIT[${text}]`,
}));

vi.mock("../../../src/terminal/pty-session.js", () => ({
	PtySession: {
		spawn: ptySessionSpawnMock,
	},
}));

import { TerminalSessionManager } from "../../../src/terminal/session-manager";

function createSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "running",
		agentId: "claude",
		workspacePath: "/tmp/worktree",
		pid: 1234,
		startedAt: Date.now(),
		updatedAt: Date.now(),
		lastOutputAt: Date.now(),
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...overrides,
	};
}

// 【该拦】上一个会话活体遗留的孤儿通知：无 tool-use-id、status 非 completed。判据与真实样本见
// test/runtime/core/harness-generated-restoration-prompt.test.ts。
const ORPHAN_TASK_NOTIFICATION_FROM_PREVIOUS_AGENT_SESSION_INCARNATION = [
	"<task-notification>",
	"<task-id>background-1</task-id>",
	"<task-id>background-2</task-id>",
	"<status>stopped</status>",
	"<summary>No completion record was found for 2 background agents from the previous session.</summary>",
	"</task-notification>",
].join("\n");

// 【该放】本活体自己 dispatch 的后台工作完成通知：带 tool-use-id 且 status=completed。恢复守卫武装
// 期间也必须放行——它是 agent 明确在等的唤醒信号，拦下来就是把它自己派出去的活儿掐死在半路。
const LIVE_INCARNATION_BACKGROUND_WORK_COMPLETION_NOTIFICATION = [
	"<task-notification>",
	"<task-id>background-1</task-id>",
	"<tool-use-id>tool-use-1</tool-use-id>",
	"<output-file>/tmp/background-1.output</output-file>",
	"<status>completed</status>",
	'<summary>Background command "wait for attempts" completed (exit code 0)</summary>',
	"</task-notification>",
].join("\n");

describe("createHooksApi", () => {
	it("旧侧栏迟到的 hook、host spool 和已受理事件回放均在归档和应用前拒绝", async () => {
		const drain = vi.fn();
		const lookup = vi.fn();
		const broadcast = vi.fn();
		const confirmApplication = vi.fn();
		const deps = {
			getWorkspacePathById: lookup,
			ensureTerminalManagerForWorkspace: vi.fn(),
			broadcastRuntimeWorkspaceStateUpdated: broadcast,
			broadcastTaskReadyForReview: broadcast,
		};
		const direct = createHooksApi({ ...deps, drainPendingHookSpoolEntriesBeforeDirectHookIngest: drain });
		const spool = createHooksApi({ ...deps, ingestsHookEventsReplayedFromAgentSessionPtyHostSpool: true });
		const hook = {
			workspaceId: "project",
			taskId: "__home_agent__:project:claude",
			event: "to_review" as const,
			metadata: { source: "claude", hookEventName: "Stop" },
			hookEventDeliveryIdempotencyKey: "late-stop",
		};
		const rejection = {
			ok: false,
			failureKind: "permanent_business_rejection",
			error: HOME_AGENT_RETIRED_EXECUTION_ERROR,
		};
		expect(await direct.ingest(hook)).toEqual(rejection);
		expect(await spool.ingest(hook)).toEqual(rejection);
		expect(
			await spool.ingestRecoverableLifecycleEvent(hook, {
				isRecovery: true,
				canRecordHistoricalAgentTurnCompletion: false,
				confirmApplication,
			}),
		).toEqual(rejection);
		expect(drain).not.toHaveBeenCalled();
		expect(lookup).not.toHaveBeenCalled();
		expect(broadcast).not.toHaveBeenCalled();
		expect(confirmApplication).not.toHaveBeenCalled();
	});

	it("Claude 清单慢读取不阻塞 hook 响应与 activity，幂等重投只投影一次", async () => {
		const current = createSummary({
			runtimeSessionIncarnationId: "incarnation-1",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: "native-1",
				transcriptPath: null,
				observedAt: 1,
			},
		});
		const applyCurrentWorkPhaseGoal = vi.fn();
		const applyHookActivity = vi.fn();
		const recordAgentLifecycleHookConversationProgress = vi.fn();
		const appliedDeliveryKeys = new Set<string>();
		const manager = {
			getSummary: () => current,
			applyCurrentWorkPhaseGoal,
			applyHookActivity,
			recordAgentLifecycleHookConversationProgress,
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			hasAppliedHookEventDeliveryIdempotencyKey: (_taskId: string, key: string) => appliedDeliveryKeys.has(key),
			rememberAppliedHookEventDeliveryIdempotencyKey: (_taskId: string, key: string) => appliedDeliveryKeys.add(key),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: () => "/tmp/repo",
			ensureTerminalManagerForWorkspace: async () => manager,
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});
		let finishRead: (projection: { goalText: string; updatedAt: number }) => void = () => {
			throw new Error("读取尚未开始");
		};
		readNativePhaseGoalMock.mockReset();
		readNativePhaseGoalMock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishRead = resolve;
				}),
		);
		const hook = {
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity" as const,
			hookEventDeliveryIdempotencyKey: "native-projection-delivery-1",
			claudeNativeTaskListIdForPhaseGoalProjection: "native-1",
			metadata: { source: "claude", hookEventName: "PostToolUse", toolName: "TaskUpdate" },
		};
		let response: RuntimeHookIngestResponse | undefined;
		const ingestion = api.ingest(hook).then((result) => {
			response = result;
		});
		try {
			await vi.waitFor(() => expect(readNativePhaseGoalMock).toHaveBeenCalledTimes(1), { timeout: 10_000 });
			await vi.waitFor(() => expect(response).toEqual({ ok: true }), { timeout: 10_000 });
			expect(applyHookActivity).toHaveBeenCalledWith("task-1", hook.metadata);
			expect(recordAgentLifecycleHookConversationProgress).toHaveBeenCalledTimes(1);
			expect(applyCurrentWorkPhaseGoal).not.toHaveBeenCalled();
			expect(await api.ingest(hook)).toEqual({ ok: true });
			expect(readNativePhaseGoalMock).toHaveBeenCalledTimes(1);
			expect(applyHookActivity).toHaveBeenCalledTimes(1);
		} finally {
			finishRead({ goalText: "当前阶段目标", updatedAt: Date.now() });
			await ingestion;
		}
		await vi.waitFor(() => expect(applyCurrentWorkPhaseGoal).toHaveBeenCalledTimes(1), { timeout: 10_000 });
	});

	it.each([
		"user_prompt_delivered",
		"new_incarnation",
		"newer_projection",
		"new_native_identity",
		"user_turn",
	] as const)("Claude 清单读取过程中发生 %s 时，旧异步结果不得覆盖当前会话", async (interruption) => {
		let current = createSummary({
			runtimeSessionIncarnationId: "incarnation-1",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: "native-1",
				transcriptPath: null,
				observedAt: 1,
			},
		});
		const applyCurrentWorkPhaseGoal = vi.fn();
		const applyHookActivity = vi.fn();
		let firstReadReleased = false;
		let finishProjectionCheck: () => void = () => {};
		const projectionCheckCompleted = new Promise<void>((resolve) => {
			finishProjectionCheck = resolve;
		});
		const manager = {
			getSummary: () => {
				if (firstReadReleased) finishProjectionCheck();
				return current;
			},
			applyCurrentWorkPhaseGoal,
			applyHookActivity,
			transitionToRunning: vi.fn(),
			transitionToReview: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: () => "/tmp/repo",
			ensureTerminalManagerForWorkspace: async () => manager,
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});
		let finishRead: (projection: { goalText: string; updatedAt: number }) => void = () => {
			throw new Error("读取尚未开始");
		};
		readNativePhaseGoalMock.mockReset();
		readNativePhaseGoalMock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishRead = resolve;
				}),
		);
		const hook = {
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity" as const,
			claudeNativeTaskListIdForPhaseGoalProjection: "native-1",
			metadata: { source: "claude", hookEventName: "PostToolUse", toolName: "TaskUpdate" },
		};
		const inFlight = api.ingest(hook);
		await vi.waitFor(() => expect(readNativePhaseGoalMock).toHaveBeenCalledTimes(1));
		if (interruption === "user_prompt_delivered")
			current = { ...current, agentCurrentWorkPhaseGoalInvalidatedAt: Date.now() };
		else if (interruption === "new_incarnation")
			current = { ...current, runtimeSessionIncarnationId: "incarnation-2" };
		else if (interruption === "new_native_identity")
			current = {
				...current,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId: "native-2",
					transcriptPath: null,
					observedAt: 2,
				},
			};
		else if (interruption === "user_turn")
			current = { ...current, turnOwner: "user", liveness: "live", userTurnKind: "review" };
		else {
			readNativePhaseGoalMock.mockResolvedValueOnce(null);
			expect(await api.ingest(hook)).toEqual({ ok: true });
		}
		firstReadReleased = true;
		finishRead({ goalText: "已经过期的阶段目标", updatedAt: Date.now() });
		await projectionCheckCompleted;
		expect(await inFlight).toEqual({ ok: true });
		expect(applyCurrentWorkPhaseGoal).toHaveBeenCalledTimes(interruption === "newer_projection" ? 1 : 0);
		expect(applyHookActivity).toHaveBeenCalledTimes(interruption === "newer_projection" ? 2 : 1);
	});

	it.each(["read_failure", "apply_failure"] as const)(
		"Claude 后台投影 %s 被捕获，不影响 hook 响应与 activity",
		async (failure) => {
			const current = createSummary({
				runtimeSessionIncarnationId: "incarnation-1",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId: "native-1",
					transcriptPath: null,
					observedAt: 1,
				},
			});
			const applyCurrentWorkPhaseGoal = vi.fn(() => {
				throw new Error("模拟投影写入失败");
			});
			const applyHookActivity = vi.fn();
			const manager = {
				getSummary: () => current,
				applyCurrentWorkPhaseGoal,
				applyHookActivity,
				recordAgentLifecycleHookConversationProgress: vi.fn(),
				recordMainAgentConversationModelRequestDispatch: vi.fn(),
			} as unknown as TerminalSessionManager;
			const api = createHooksApi({
				getWorkspacePathById: () => "/tmp/repo",
				ensureTerminalManagerForWorkspace: async () => manager,
				broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
				broadcastTaskReadyForReview: vi.fn(),
			});
			let releaseRead: () => void = () => {
				throw new Error("读取尚未开始");
			};
			readNativePhaseGoalMock.mockReset();
			readNativePhaseGoalMock.mockImplementationOnce(
				() =>
					new Promise((resolve, reject) => {
						releaseRead = () =>
							failure === "read_failure"
								? reject(new Error("模拟清单读取失败"))
								: resolve({ goalText: "当前阶段目标", updatedAt: Date.now() });
					}),
			);
			let finishFailureHandling: () => void = () => {};
			const failureHandled = new Promise<void>((resolve) => {
				finishFailureHandling = resolve;
			});
			const warning = vi
				.spyOn(agentSessionRetentionLogger, "logAgentSessionRetentionWarning")
				.mockImplementation(finishFailureHandling);
			try {
				expect(
					await api.ingest({
						taskId: "task-1",
						workspaceId: "workspace-1",
						event: "activity",
						claudeNativeTaskListIdForPhaseGoalProjection: "native-1",
						metadata: { source: "claude", hookEventName: "PostToolUse", toolName: "TaskUpdate" },
					}),
				).toEqual({ ok: true });
				expect(applyHookActivity).toHaveBeenCalledTimes(1);
				releaseRead();
				await failureHandled;
				expect(warning).toHaveBeenCalledWith(
					expect.stringContaining("claude-native-task-list-current-work-phase-goal-projection-failed"),
				);
				expect(applyCurrentWorkPhaseGoal).toHaveBeenCalledTimes(failure === "apply_failure" ? 1 : 0);
			} finally {
				warning.mockRestore();
			}
		},
	);

	it("恢复旧 Claude 会话时阻止并持久暂存 harness 自动 task-notification", async () => {
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({
					state: "awaiting_review",
					reviewReason: "attention",
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
				}),
			),
			isRestorationContinuationGuardArmed: vi.fn(() => true),
			transitionToRunning: vi.fn(),
			transitionToReview: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
		} as unknown as TerminalSessionManager;
		const deferHarnessGeneratedPrompt = vi.fn(async () => undefined);
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			deferHarnessGeneratedPromptDuringAgentSessionRestoration: deferHarnessGeneratedPrompt,
			consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: vi.fn(async () => []),
		});
		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
			submittedPromptText: ORPHAN_TASK_NOTIFICATION_FROM_PREVIOUS_AGENT_SESSION_INCARNATION,
		});

		expect(response).toEqual({
			ok: true,
			harnessUserPromptProcessingDirective: {
				processingDecision: "block_and_defer_until_explicit_user_input",
				userVisibleReason: "Kanban 正在恢复旧会话；这条系统任务通知已暂存，不会自动启动新的 agent 回合。",
			},
		});
		expect(deferHarnessGeneratedPrompt).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "task-1",
				promptText: ORPHAN_TASK_NOTIFICATION_FROM_PREVIOUS_AGENT_SESSION_INCARNATION,
			}),
		);
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
	});

	it("恢复期通知暂存失败时仍 fail-safe 返回 Claude block，而不是 ok:false 触发 CLI fail-open", async () => {
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({
					state: "awaiting_review",
					reviewReason: "attention",
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
				}),
			),
			isRestorationHarnessGeneratedTaskNotificationInterceptionActive: vi.fn(() => true),
			transitionToRunning: vi.fn(),
			transitionToReview: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			deferHarnessGeneratedPromptDuringAgentSessionRestoration: vi.fn(async () => {
				throw new Error("disk unavailable");
			}),
			consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: vi.fn(async () => []),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
			submittedPromptText: ORPHAN_TASK_NOTIFICATION_FROM_PREVIOUS_AGENT_SESSION_INCARNATION,
		});

		expect(response).toEqual({
			ok: true,
			harnessUserPromptProcessingDirective: {
				processingDecision: "block_and_defer_until_explicit_user_input",
				userVisibleReason: "Kanban 正在恢复旧会话；系统任务通知暂存失败，已安全拦截，未启动新的 agent 回合。",
			},
		});
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
	});

	it("真人恢复提交已解除主守卫后，首轮 Stop 前迟到的 task-notification 仍被暂存并拦截", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running", restorationContinuationGuardState: "inactive" })),
			isRestorationContinuationGuardArmed: vi.fn(() => false),
			isRestorationHarnessGeneratedTaskNotificationInterceptionActive: vi.fn(() => true),
			transitionToRunning: vi.fn(),
			transitionToReview: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
		} as unknown as TerminalSessionManager;
		const deferHarnessGeneratedPrompt = vi.fn(async () => undefined);
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			deferHarnessGeneratedPromptDuringAgentSessionRestoration: deferHarnessGeneratedPrompt,
			consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: vi.fn(async () => []),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
			submittedPromptText: ORPHAN_TASK_NOTIFICATION_FROM_PREVIOUS_AGENT_SESSION_INCARNATION,
		});

		expect(response.harnessUserPromptProcessingDirective?.processingDecision).toBe(
			"block_and_defer_until_explicit_user_input",
		);
		expect(deferHarnessGeneratedPrompt).toHaveBeenCalledOnce();
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
	});

	it("恢复拦截期缺失 prompt 字段的畸形 UserPromptSubmit 被拦截并保留守卫", async () => {
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({
					state: "awaiting_review",
					reviewReason: "attention",
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
				}),
			),
			isRestorationHarnessGeneratedTaskNotificationInterceptionActive: vi.fn(() => true),
			transitionToRunning: vi.fn(),
			transitionToReview: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			deferHarnessGeneratedPromptDuringAgentSessionRestoration: vi.fn(async () => undefined),
			consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: vi.fn(async () => []),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
		});

		expect(response.harnessUserPromptProcessingDirective?.processingDecision).toBe(
			"block_and_defer_until_explicit_user_input",
		);
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
	});

	it("恢复守卫下的真人 UserPromptSubmit 被允许，并携带此前暂存的系统通知上下文", async () => {
		const transitionedSummary = createSummary({ state: "running" });
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({
					state: "awaiting_review",
					reviewReason: "attention",
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
				}),
			),
			isRestorationContinuationGuardArmed: vi.fn(() => true),
			disarmRestorationContinuationGuard: vi.fn(),
			transitionToRunning: vi.fn(() => transitionedSummary),
			transitionToReview: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			deferHarnessGeneratedPromptDuringAgentSessionRestoration: vi.fn(async () => undefined),
			consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: vi.fn(async () => [
				{
					taskId: "task-1",
					sourceHarness: "claude:UserPromptSubmit:task-notification",
					promptText: "<task-notification>历史通知</task-notification>",
					receivedAt: 100,
				},
			]),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
			submittedPromptText: "我选择方案 A",
		});

		expect(response.ok).toBe(true);
		expect(response.harnessUserPromptProcessingDirective).toMatchObject({
			processingDecision: "allow",
			additionalContextMarkdown: expect.stringContaining("历史通知"),
		});
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
	});

	it("读取暂存通知失败时仍放行非空真人 UserPromptSubmit，并保留账本供下次重试", async () => {
		const transitionedSummary = createSummary({ state: "running" });
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({
					state: "awaiting_review",
					reviewReason: "attention",
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
				}),
			),
			isRestorationHarnessGeneratedTaskNotificationInterceptionActive: vi.fn(() => true),
			transitionToRunning: vi.fn(() => transitionedSummary),
			transitionToReview: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			deferHarnessGeneratedPromptDuringAgentSessionRestoration: vi.fn(async () => undefined),
			consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: vi.fn(async () => {
				throw new Error("disk unavailable");
			}),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
			submittedPromptText: "我选择方案 A",
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
	});

	it("treats ineligible hook transitions as successful no-ops", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		expect(manager.transitionToReview).not.toHaveBeenCalled();
	});

	it("stores activity metadata without changing session state", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			metadata: {
				source: "claude",
				activityText: "Using Read",
			},
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		expect(manager.transitionToReview).not.toHaveBeenCalled();
		expect(manager.applyHookActivity).toHaveBeenCalledWith("task-1", {
			source: "claude",
			activityText: "Using Read",
		});
	});

	it("journals the tool call outcome and hook CLI overhead without letting them into the session summary", async () => {
		const journalRootDir = createTempDir("kanban-hooks-api-resource-usage-journal-");
		const originalJournalRootDir = process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR];
		process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR] = journalRootDir.path;
		try {
			const manager = {
				getSummary: vi.fn(() => createSummary({ state: "running" })),
				transitionToReview: vi.fn(),
				transitionToRunning: vi.fn(),
				applyHookActivity: vi.fn(),
				recordAgentLifecycleHookConversationProgress: vi.fn(),
				recordMainAgentConversationModelRequestDispatch: vi.fn(),
				applyTurnCheckpoint: vi.fn(),
			} as unknown as TerminalSessionManager;
			const api = createHooksApi({
				getWorkspacePathById: vi.fn(() => "/tmp/repo"),
				ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
				broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
				broadcastTaskReadyForReview: vi.fn(),
			});

			await api.ingest({
				taskId: "task-1",
				workspaceId: "workspace-1",
				event: "activity",
				metadata: {
					source: "claude",
					hookEventName: "PostToolUse",
					toolName: "Bash",
					activityText: "Completed Bash",
				},
				agentToolCallExecutionOutcome: {
					toolCallLifecyclePhase: "tool_call_succeeded",
					toolName: "Bash",
					toolUseId: "toolu_01",
					toolExecutionDurationMs: 4_200,
					toolCallWasInterrupted: null,
					commandLineTextForJournal: "npm test",
					originalCommandLineCharacterCount: 8,
					commandLineTextWasTruncated: false,
					mcpServerName: null,
					mcpToolName: null,
				},
				hookCliProcessResourceUsage: {
					lifetimeMaximumResidentSetSizeKibibytes: 290_000,
					cumulativeUserCpuTimeSeconds: 0.4,
					cumulativeSystemCpuTimeSeconds: 0.1,
					hookCliProcessUptimeMs: 610,
					hookIngestDeliveryAttempt: 1,
				},
			});
			await waitForPendingDiagnosticEventJournalWrites();

			const toolCallRecords = readFileSync(
				getDiagnosticEventJournalActiveFilePath("agent-tool-call-execution-outcome"),
				"utf8",
			)
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(toolCallRecords).toEqual([
				expect.objectContaining({
					attributedTaskCardId: "task-1",
					toolUseId: "toolu_01",
					toolExecutionDurationMs: 4_200,
				}),
			]);
			expect(existsSync(getDiagnosticEventJournalActiveFilePath("kanban-hook-cli-invocation-resource-usage"))).toBe(
				true,
			);
			// summary 只收 metadata：逐调用的执行记录绝不能挤进「最新一条活动」。
			expect(manager.applyHookActivity).toHaveBeenCalledWith("task-1", {
				source: "claude",
				hookEventName: "PostToolUse",
				toolName: "Bash",
				activityText: "Completed Bash",
			});
		} finally {
			await waitForPendingDiagnosticEventJournalWrites();
			if (originalJournalRootDir === undefined) {
				delete process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR];
			} else {
				process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR] = originalJournalRootDir;
			}
			journalRootDir.cleanup();
		}
	});

	it("B3: classifies Claude PermissionRequest into userTurnKind=permission and broadcasts it", async () => {
		const transitionedSummary = createSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "permission",
		});
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const broadcastTaskReadyForReview = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview,
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "PermissionRequest" },
		});

		expect(response).toEqual({ ok: true });
		// override 经 hook.to_review 下发给 reducer（第三形参）。
		expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "hook", "permission");
		// ready 事件 payload 内联 permission 人轴（前端通知标题据此措辞）。
		expect(broadcastTaskReadyForReview).toHaveBeenCalledWith(
			"workspace-1",
			"task-1",
			"permission",
			expect.objectContaining({ candidateId: expect.any(String), summary: expect.any(Object) }),
		);
	});

	it("B3: leaves non-Claude / non-permission to_review without an override", async () => {
		const transitionedSummary = createSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
		});
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			completeRestorationHarnessGeneratedTaskNotificationInterceptionAfterExplicitUserTurn: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "Stop" },
		});

		expect(response).toEqual({ ok: true });
		// Stop（自然完成）不是 permission → 不覆写人轴（第三形参 undefined）。
		expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "hook", undefined);
		expect(
			manager.completeRestorationHarnessGeneratedTaskNotificationInterceptionAfterExplicitUserTurn,
		).toHaveBeenCalledWith("task-1");
	});

	it("S5: classifies Claude ExitPlanMode PreToolUse into userTurnKind=plan_review and broadcasts it", async () => {
		const transitionedSummary = createSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "plan_review",
		});
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const broadcastTaskReadyForReview = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview,
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "PreToolUse", toolName: "ExitPlanMode" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "hook", "plan_review");
		expect(broadcastTaskReadyForReview).toHaveBeenCalledWith(
			"workspace-1",
			"task-1",
			"plan_review",
			expect.objectContaining({ candidateId: expect.any(String), summary: expect.any(Object) }),
		);
	});

	it("S5: classifies Claude AskUserQuestion PreToolUse into userTurnKind=question and broadcasts it", async () => {
		const transitionedSummary = createSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "question",
		});
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const broadcastTaskReadyForReview = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview,
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "PreToolUse", toolName: "AskUserQuestion" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "hook", "question");
		expect(broadcastTaskReadyForReview).toHaveBeenCalledWith(
			"workspace-1",
			"task-1",
			"question",
			expect.objectContaining({ candidateId: expect.any(String), summary: expect.any(Object) }),
		);
	});

	it("S5: ExitPlanMode arriving via PermissionRequest is labeled plan_review (race-proof, not permission)", async () => {
		// ExitPlanMode 同时 fire PreToolUse 与 PermissionRequest；本仓库 adapter 的 PermissionRequest "*"→to_review
		// 可能先到。classifier 按 toolName 优先于通用 permission，故无论哪条 hook 先赢 to_review 闸，都落 plan_review。
		const transitionedSummary = createSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "plan_review",
		});
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const broadcastTaskReadyForReview = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview,
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "PermissionRequest", toolName: "ExitPlanMode" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "hook", "plan_review");
		expect(broadcastTaskReadyForReview).toHaveBeenCalledWith(
			"workspace-1",
			"task-1",
			"plan_review",
			expect.objectContaining({ candidateId: expect.any(String), summary: expect.any(Object) }),
		);
	});

	it("S5: double-fire — the matcher `*`→activity for the same tool is a benign no-op (no transition)", async () => {
		// 同一个 ExitPlanMode/AskUserQuestion 工具同时命中专用 matcher（to_review）与 *（activity）。后者
		// 经 activity 路径：canTransitionTaskForHookEvent → false → 仅 applyHookActivity（metadata-only 漏斗
		// 分支 preserve 已采集的 userTurnKind），不触发任何 state 转换。此处在 hooks-api 层钉住「activity 不
		// 转换」的不变量（已采集人轴的 preserve 由 mergeSummaryWithFacets 单测覆盖）。
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({ state: "awaiting_review", turnOwner: "user", userTurnKind: "plan_review" }),
			),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			metadata: { source: "claude", hookEventName: "PreToolUse", toolName: "ExitPlanMode" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToReview).not.toHaveBeenCalled();
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		expect(manager.applyHookActivity).toHaveBeenCalledWith("task-1", {
			source: "claude",
			hookEventName: "PreToolUse",
			toolName: "ExitPlanMode",
		});
	});

	it("parked（已派发后台工作）的裸 Stop：to_review 被闸抑制，绝不广播 ready-for-review", async () => {
		// 主 agent 非 native dispatch 后 park、结束本轮发裸 Stop。真实 gate 读 getSummary 返回的 parked summary →
		// to_review 返回 false → 走 no-transition 路径（仅 applyHookActivity）→ broadcastTaskReadyForReview 不可达。
		const broadcastTaskReadyForReview = vi.fn();
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({ state: "running", awaitingDispatchedBackgroundWork: { sinceMs: 1_000, label: "child-x" } }),
			),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			unparkTaskSession: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview,
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "Stop" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToReview).not.toHaveBeenCalled();
		expect(broadcastTaskReadyForReview).not.toHaveBeenCalled();
		// 活动元数据仍被记录（no-transition 路径）。
		expect(manager.applyHookActivity).toHaveBeenCalledWith("task-1", { source: "claude", hookEventName: "Stop" });
	});

	it("用户在终端答完（PostToolUse → to_in_progress）：即使带着同一问题 payload 也绝不再落待答记录，只了结账本", async () => {
		const awaitingQuestionSummary = createSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "question",
		});
		const manager = {
			getSummary: vi.fn(() => awaitingQuestionSummary),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(() => createSummary({ state: "running" })),
			unparkTaskSession: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;
		const recordPendingUserDecision = vi.fn(async () => ({}) as never);
		const resolveFromAgentTerminal = vi.fn(async () => null);
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			recordAgentRaisedPendingUserDecision: recordPendingUserDecision,
			resolveAgentRaisedUserQuestionFromAgentTerminal: resolveFromAgentTerminal,
		});
		const resolution = {
			decisionSourceId: "toolu_question",
			resolutionKind: "answered_in_agent_terminal" as const,
			answersForQuestions: [{ questionText: "请你拍板", answerText: "同意", notesText: "附带说明" }],
		};

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "PostToolUse", toolName: "AskUserQuestion" },
			// 旧版 CLI 仍可能为 PostToolUse 附上提问 payload：服务端必须按事件类型拒绝把它落成待答记录。
			agentRaisedUserQuestion: {
				decisionSourceId: "ask-user-question:请你拍板",
				questionMarkdown: "请你拍板",
				options: [],
				allowsFreeformAnswer: true,
				multiSelect: false,
				orderedQuestions: [],
			},
			agentRaisedUserQuestionResolvedInAgentTerminal: resolution,
		});

		expect(response.ok).toBe(true);
		expect(recordPendingUserDecision).not.toHaveBeenCalled();
		expect(resolveFromAgentTerminal).toHaveBeenCalledWith("workspace-1", {
			taskId: "task-1",
			resolution,
			resolvedAt: expect.any(Number),
		});
	});

	it("parked + AskUserQuestion：先持久化决策、解除 park，再进入 question 人轴", async () => {
		const parkedSummary = createSummary({
			state: "running",
			awaitingDispatchedBackgroundWork: { sinceMs: 1_000, label: "child-x" },
		});
		const transitionedSummary = createSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "question",
			awaitingDispatchedBackgroundWork: null,
		});
		const manager = {
			getSummary: vi.fn(() => parkedSummary),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			unparkTaskSession: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;
		const recordPendingUserDecision = vi.fn(async () => ({}) as never);
		const broadcastTaskReadyForReview = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview,
			recordAgentRaisedPendingUserDecision: recordPendingUserDecision,
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "PreToolUse", toolName: "AskUserQuestion" },
			agentRaisedUserQuestion: {
				decisionSourceId: "toolu_question",
				questionMarkdown: "请你拍板",
				options: [{ optionId: "option-0", label: "同意" }],
				allowsFreeformAnswer: true,
				multiSelect: false,
				orderedQuestions: [
					{
						decisionQuestionId: "question-0",
						headerMarkdown: null,
						questionMarkdown: "请你拍板",
						selectionMode: "single",
						options: [{ optionId: "question-0-option-0", label: "同意" }],
						allowsFreeformAnswer: true,
					},
				],
			},
		});

		expect(response).toEqual({ ok: true });
		expect(recordPendingUserDecision).toHaveBeenCalledTimes(1);
		expect(manager.unparkTaskSession).toHaveBeenCalledWith("task-1");
		expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "hook", "question");
		expect(broadcastTaskReadyForReview).toHaveBeenCalledWith(
			"workspace-1",
			"task-1",
			"question",
			expect.objectContaining({ candidateId: expect.any(String), summary: expect.any(Object) }),
		);
		expect(recordPendingUserDecision.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(manager.unparkTaskSession).mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
		);
	});

	it("parked + UserPromptSubmit（to_in_progress）：清 park（unparkTaskSession 被调用）", async () => {
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({ state: "running", awaitingDispatchedBackgroundWork: { sinceMs: 1_000 } }),
			),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			unparkTaskSession: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.unparkTaskSession).not.toHaveBeenCalled();
	});

	it("parked + PostToolUse（to_in_progress 的中途活动）：**不**清 park（避免结束本轮前误清）", async () => {
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({ state: "running", awaitingDispatchedBackgroundWork: { sinceMs: 1_000 } }),
			),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			unparkTaskSession: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "PostToolUse", toolName: "Read" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.unparkTaskSession).not.toHaveBeenCalled();
	});

	it("to_in_progress + Gemini BeforeAgent：userInitiatedResume=true（Gemini 的用户提交等价信号，解除 resume guard）", async () => {
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({ agentId: "gemini", state: "awaiting_review", reviewReason: "attention" }),
			),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(() => createSummary({ agentId: "gemini", state: "running" })),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "gemini", hookEventName: "BeforeAgent" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
	});

	it("to_in_progress + UserPromptSubmit：userInitiatedResume=true（Claude/Codex/Droid 用户提交）", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "awaiting_review", reviewReason: "attention" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(() => createSummary({ state: "running" })),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		expect(manager.recordMainAgentConversationModelRequestDispatch).not.toHaveBeenCalled();
	});

	it("to_in_progress + PostToolUse：userInitiatedResume=false（自动续跑中途活动，不解除 guard）", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "awaiting_review", reviewReason: "attention" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(() => createSummary({ state: "running" })),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "PostToolUse", toolName: "Read" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).toHaveBeenCalledWith("task-1", { userInitiatedResume: false });
		// 球在用户手上（attention ⇒ needs_input）时到来的工具事件来自后台子代理，不刷新主对话的缓存起点。
		expect(manager.recordMainAgentConversationModelRequestDispatch).not.toHaveBeenCalled();
	});

	it("Cache warm 起点：agent 回合里的主对话 PostToolUse 记一次发请求，子代理内的不记", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(() => createSummary({ state: "running" })),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "PostToolUse", toolName: "Read" },
			hookEventFiredInsideSubagentContext: true,
		});
		expect(manager.recordMainAgentConversationModelRequestDispatch).not.toHaveBeenCalled();

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "PostToolUse", toolName: "Read" },
		});
		expect(manager.recordMainAgentConversationModelRequestDispatch).toHaveBeenCalledWith(
			"task-1",
			"post_tool_use_hook_event",
		);
	});

	it("PreCompact 不接续专属流程，不写身份、不产生接受或 Stop；重复 hook 幂等", async () => {
		const identity = {
			sourceAgentId: "codex" as const,
			nativeSessionId: "native-1",
			transcriptPath: "/isolated/native.jsonl",
			observedAt: 1,
		};
		const current = createSummary({ agentId: "codex", agentNativeConversationSessionIdentity: identity });
		const applied = new Set<string>();
		const persist = vi.fn();
		const transition = vi.fn();
		const manager = {
			getSummary: () => current,
			applyAgentNativeConversationSessionIdentity: persist,
			transitionToRunning: transition,
			transitionToReview: transition,
			hasAppliedHookEventDeliveryIdempotencyKey: (_task: string, key: string) => applied.has(key),
			rememberAppliedHookEventDeliveryIdempotencyKey: (_task: string, key: string) => applied.add(key),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: () => "/isolated/repo",
			ensureTerminalManagerForWorkspace: async () => manager,
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});
		const input = {
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "main_agent_conversation_context_compaction_started" as const,
			metadata: { source: "codex", hookEventName: "PreCompact" },
			agentNativeConversationSessionIdentity: identity,
			mainAgentConversationContextCompactionTriggerReportedByHarness: "automatic_context_window_compaction" as const,
			mainAgentConversationContextCompactionNativeTurnId: "turn-1",
			hookRuntimeSessionIncarnationId: "e96aa879-02a4-480e-bbd6-97b7e5e83843",
			hookEventCapturedAtEpochMs: 1000,
			hookEventDeliveryIdempotencyKey: "unique-precompact",
		};
		expect(await api.ingest(input)).toEqual({ ok: true });
		expect(await api.ingest(input)).toEqual({ ok: true });
		expect(applied.has("unique-precompact")).toBe(true);
		expect(persist).not.toHaveBeenCalled();
		expect(transition).not.toHaveBeenCalled();
		await api.ingest({
			...input,
			hookEventDeliveryIdempotencyKey: "old-identity",
			agentNativeConversationSessionIdentity: { ...identity, transcriptPath: "/old/other.jsonl" },
		});
		await api.ingest({
			...input,
			hookEventDeliveryIdempotencyKey: "subagent",
			hookEventFiredInsideSubagentContext: true,
		});
		await api.ingest({
			...input,
			hookEventDeliveryIdempotencyKey: "manual",
			mainAgentConversationContextCompactionTriggerReportedByHarness: "manual_compact_command",
		});
		expect(persist).not.toHaveBeenCalled();
		expect(transition).not.toHaveBeenCalled();
	});

	// 压缩完成（PostCompact）只推进 Cache warm 起点：不推进对话推进、不刷新活动行、不转移回合、不产生通知。
	it("Cache warm 起点：用户回合里的手动压缩记一次替换类观测（带 harness 报的上下文大小），其余一概不碰", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "awaiting_review", reviewReason: "hook" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;
		const broadcastTaskReadyForReview = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview,
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "main_agent_conversation_context_compaction_completed",
			metadata: { source: "kimi", hookEventName: "PostCompact" },
			mainAgentConversationContextCompactionTriggerReportedByHarness: "manual_compact_command",
			mainAgentConversationContextTokenCountAfterCompactionReportedByHarness: 42_000,
		});

		expect(response).toEqual({ ok: true });
		expect(manager.recordMainAgentConversationModelRequestDispatch).toHaveBeenCalledWith(
			"task-1",
			"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
			42_000,
		);
		expect(manager.recordAgentLifecycleHookConversationProgress).not.toHaveBeenCalled();
		expect(manager.applyHookActivity).not.toHaveBeenCalled();
		expect(manager.transitionToReview).not.toHaveBeenCalled();
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		expect(broadcastTaskReadyForReview).not.toHaveBeenCalled();
	});

	it("Cache warm 起点：agent 回合里的自动压缩记续写类（不带上下文大小）；子代理内的压缩不记", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "main_agent_conversation_context_compaction_completed",
			metadata: { source: "claude", hookEventName: "PostCompact" },
			mainAgentConversationContextCompactionTriggerReportedByHarness: "automatic_context_window_compaction",
			hookEventFiredInsideSubagentContext: true,
		});
		expect(manager.recordMainAgentConversationModelRequestDispatch).not.toHaveBeenCalled();

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "main_agent_conversation_context_compaction_completed",
			metadata: { source: "claude", hookEventName: "PostCompact" },
			mainAgentConversationContextCompactionTriggerReportedByHarness: "automatic_context_window_compaction",
			mainAgentConversationContextTokenCountAfterCompactionReportedByHarness: 42_000,
		});
		expect(manager.recordMainAgentConversationModelRequestDispatch).toHaveBeenCalledWith(
			"task-1",
			"automatic_context_compaction_completed_continuation_model_request_follows_immediately",
			undefined,
		);
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
	});

	it("captures a turn checkpoint when transitioning to review", async () => {
		const transitionedSummary = createSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			latestTurnCheckpoint: {
				turn: 2,
				ref: "refs/kanban/checkpoints/task-1/turn/2",
				commit: "2222222",
				createdAt: 1,
			},
			previousTurnCheckpoint: {
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			},
		});

		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const captureTaskTurnCheckpoint = vi.fn(async () => ({
			turn: 3,
			ref: "refs/kanban/checkpoints/task-1/turn/3",
			commit: "3333333",
			createdAt: Date.now(),
		}));

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			captureTaskTurnCheckpoint,
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
		});

		expect(response).toEqual({ ok: true });
		// F1：checkpoint 已移出响应关键路径，作为不 await 的后台任务在 ingest 返回后才落定。
		// 故 capture/applyTurnCheckpoint 这些副作用要 waitFor，而非在 ingest 返回那刻断言。
		await vi.waitFor(() => {
			expect(captureTaskTurnCheckpoint).toHaveBeenCalledWith({
				cwd: "/tmp/worktree",
				taskId: "task-1",
				turn: 3,
			});
		});
		// 保留策略翻转（姊妹蓝图 §1.4）：hook 路径只捕获新 checkpoint，不再轮换删除 previous ref——
		// 批删挂在任务删除 / trash 清空路径（deleteAllTaskTurnCheckpointRefs）。
		expect(manager.applyTurnCheckpoint).toHaveBeenCalledTimes(1);
	});

	it("B.2：Claude 自然 Stop 才把 Stop 边沿交给 exploration thread graph 维护", async () => {
		const transitionedSummary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			completeRestorationHarnessGeneratedTaskNotificationInterceptionAfterExplicitUserTurn: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const notifyExplorationThreadGraphAgentTurnStopped = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			notifyExplorationThreadGraphAgentTurnStopped,
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "Stop" },
		});

		expect(response).toEqual({ ok: true });
		expect(notifyExplorationThreadGraphAgentTurnStopped).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			explorationId: "task-1",
		});
	});

	it("B.2：中途人轴的 to_review（PermissionRequest / AskUserQuestion）绝不触发维护——那一轮还没结束", async () => {
		// 这两类事件与自然 Stop 共用 to_review。只判 event 的话，用户在权限框/提问框上想得比防抖窗口
		// （45s）久，就会用 treatFinalTurnAsCompleted:true 的 turn 源 fork 一次分身：白烧钱，还把半截
		// turn 当已完成轮次归位进图。
		const transitionedSummary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const notifyExplorationThreadGraphAgentTurnStopped = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			notifyExplorationThreadGraphAgentTurnStopped,
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
		});

		const permissionResponse = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "PermissionRequest" },
		});
		const questionResponse = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "claude", hookEventName: "PreToolUse", toolName: "AskUserQuestion" },
		});

		expect(permissionResponse).toEqual({ ok: true });
		expect(questionResponse).toEqual({ ok: true });
		expect(notifyExplorationThreadGraphAgentTurnStopped).not.toHaveBeenCalled();
	});

	it.each(["by_the_way", "task_collaborator"] as const)(
		"%s 的 Stop 不发主卡转审通知，但仍触发图维护",
		async (role) => {
			// 图挂在卡片上、不挂在单条会话上；这一块必须留在 by_the_way 守卫**之外**（那道守卫管的是
			// 转审通知 + checkpoint，与图无关）。
			const transitionedSummary = createSummary({
				taskId: "task-1-btw",
				state: "awaiting_review",
				reviewReason: "hook",
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-1",
					taskConversationSessionRole: role,
					taskConversationSessionContextSource: "started_from_scratch",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			});
			const manager = {
				getSummary: vi.fn(() => createSummary({ taskId: "task-1-btw", state: "running" })),
				transitionToReview: vi.fn(() => transitionedSummary),
				transitionToRunning: vi.fn(),
				applyHookActivity: vi.fn(),
				recordAgentLifecycleHookConversationProgress: vi.fn(),
				recordMainAgentConversationModelRequestDispatch: vi.fn(),
				completeRestorationHarnessGeneratedTaskNotificationInterceptionAfterExplicitUserTurn: vi.fn(),
				applyTurnCheckpoint: vi.fn(),
			} as unknown as TerminalSessionManager;

			const notifyExplorationThreadGraphAgentTurnStopped = vi.fn();
			const broadcastTaskReadyForReview = vi.fn();
			const api = createHooksApi({
				getWorkspacePathById: vi.fn(() => "/tmp/repo"),
				ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
				broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
				broadcastTaskReadyForReview,
				notifyExplorationThreadGraphAgentTurnStopped,
			});

			const response = await api.ingest({
				taskId: "task-1-btw",
				workspaceId: "workspace-1",
				event: "to_review",
				metadata: { source: "claude", hookEventName: "Stop" },
			});

			expect(response).toEqual({ ok: true });
			expect(notifyExplorationThreadGraphAgentTurnStopped).toHaveBeenCalledWith({
				workspaceId: "workspace-1",
				explorationId: "task-1",
			});
			// by_the_way 守卫仍然照常抑制转审通知——两件事互不牵连。
			expect(broadcastTaskReadyForReview).not.toHaveBeenCalled();
		},
	);
	it("恢复守卫武装期间放行本活体自己 dispatch 的后台工作完成通知——那是 agent 在等的唤醒信号", async () => {
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({
					state: "running",
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
				}),
			),
			isRestorationContinuationGuardArmed: vi.fn(() => true),
			isRestorationHarnessGeneratedTaskNotificationInterceptionActive: vi.fn(() => true),
			transitionToRunning: vi.fn(() => createSummary()),
			transitionToReview: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			disarmRestorationContinuationGuard: vi.fn(),
		} as unknown as TerminalSessionManager;
		const deferHarnessGeneratedPrompt = vi.fn(async () => undefined);
		const consumeDeferredHarnessGeneratedPrompts = vi.fn(async () => []);
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			deferHarnessGeneratedPromptDuringAgentSessionRestoration: deferHarnessGeneratedPrompt,
			consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: consumeDeferredHarnessGeneratedPrompts,
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
			submittedPromptText: LIVE_INCARNATION_BACKGROUND_WORK_COMPLETION_NOTIFICATION,
		});

		expect(response.ok).toBe(true);
		expect(response.harnessUserPromptProcessingDirective?.processingDecision).not.toBe(
			"block_and_defer_until_explicit_user_input",
		);
		expect(deferHarnessGeneratedPrompt).not.toHaveBeenCalled();
		// 放行不等于「当成真人提交」：harness 通知既不得解除恢复守卫，也不得消费暂存账本。
		expect(manager.disarmRestorationContinuationGuard).not.toHaveBeenCalled();
		expect(consumeDeferredHarnessGeneratedPrompts).not.toHaveBeenCalled();
	});

	it("会话已 running 时真人 prompt 仍解除恢复守卫——解除必须先于转移闸，否则守卫永久武装", async () => {
		// 回归 2026-08 的死锁：守卫解除原先只挂在闸后的 transitionToRunning 上，而 running 态的
		// to_in_progress 过不了 canTransitionTaskForHookEvent（它要 awaiting_review），于是守卫再也解除不掉。
		const manager = {
			getSummary: vi.fn(() =>
				createSummary({
					state: "running",
					reviewReason: null,
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
				}),
			),
			isRestorationContinuationGuardArmed: vi.fn(() => true),
			isRestorationHarnessGeneratedTaskNotificationInterceptionActive: vi.fn(() => true),
			transitionToRunning: vi.fn(() => createSummary()),
			transitionToReview: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			disarmRestorationContinuationGuard: vi.fn(),
		} as unknown as TerminalSessionManager;
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			deferHarnessGeneratedPromptDuringAgentSessionRestoration: vi.fn(async () => undefined),
			consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: vi.fn(async () => []),
		});

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
			submittedPromptText: "接着把 handoff 补完",
		});

		expect(manager.disarmRestorationContinuationGuard).not.toHaveBeenCalled();
	});
});

// 回收路径与 spawn 路径都要求 PTY 桩把 pid / write / stop / hasExited 做全，否则 manager 装载
// entry.active 时就会因缺方法炸掉——这里只需要「能起得来、能停得掉」。
interface MockPtySpawnRequest {
	onData?: (chunk: Buffer) => void;
	onExit?: (event: { exitCode: number | null; signal?: number }) => void;
}

function createMockPtySessionForRestorationGuardRegression(pid: number, request: MockPtySpawnRequest) {
	let exited = false;
	return {
		pid,
		write: vi.fn(),
		resize: vi.fn(),
		pause: vi.fn(),
		resume: vi.fn(),
		stop: vi.fn(() => {
			if (exited) {
				return;
			}
			exited = true;
			request.onExit?.({ exitCode: 0 });
		}),
		hasExited: () => exited,
		wasInterrupted: vi.fn(() => false),
	};
}

const RESTORATION_GUARD_REGRESSION_WORKSPACE_PATH = "/tmp/restoration-continuation-guard-regression";

// 两档恢复守卫（A=持久化的 restorationContinuationGuardState，B=挂在 entry.active 上的窄通知拦截）
// 的解除时序只有把 hook 摄入与真实 session manager 串起来才验得出来：任何一侧单独看都是自洽的，
// 缺口恰恰长在两者之间。
describe("恢复守卫两档解除时序（hook 摄入 × 真实 TerminalSessionManager）", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args],
			env: {},
		}));
		ptySessionSpawnMock.mockImplementation((request: MockPtySpawnRequest) =>
			createMockPtySessionForRestorationGuardRegression(300 + ptySessionSpawnMock.mock.calls.length, request),
		);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("恢复过程自身的 Stop 不解除窄通知拦截：A 已由真人 prompt 解除、真人首轮尚未 Stop 时的迟到孤儿仍被暂存", async () => {
		const taskId = "task-restored-claude";
		const manager = new TerminalSessionManager();
		try {
			await manager.startTaskSession({
				taskId,
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: RESTORATION_GUARD_REGRESSION_WORKSPACE_PATH,
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			});

			const deferHarnessGeneratedPrompt = vi.fn(async () => undefined);
			const api = createHooksApi({
				getWorkspacePathById: vi.fn(() => RESTORATION_GUARD_REGRESSION_WORKSPACE_PATH),
				ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
				broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
				broadcastTaskReadyForReview: vi.fn(),
				// checkpoint 捕获会对 cwd 跑真实 git；这里的 cwd 是个不存在的临时路径，必须桩掉。
				captureTaskTurnCheckpoint: vi.fn(async () => ({
					turn: 1,
					ref: `refs/kanban/checkpoints/${taskId}/turn/1`,
					commit: "1111111",
					createdAt: 1,
				})),
				deferHarnessGeneratedPromptDuringAgentSessionRestoration: deferHarnessGeneratedPrompt,
				consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: vi.fn(async () => []),
			});

			// resumeFromTrash 的 Claude 会话：A、B 两档同时武装。
			expect(manager.isRestorationContinuationGuardArmed(taskId)).toBe(true);
			expect(manager.isRestorationHarnessGeneratedTaskNotificationInterceptionActive(taskId)).toBe(true);

			// ① 恢复后 Claude 以 --continue 自己跑完一轮就 Stop——真人尚未发言。这条 Stop 不是「首个显式
			//    用户回合结束」，不得解除 B。
			await api.ingest({
				taskId,
				workspaceId: "workspace-1",
				event: "to_review",
				metadata: { source: "claude", hookEventName: "Stop" },
			});
			expect(manager.isRestorationContinuationGuardArmed(taskId)).toBe(true);
			expect(manager.isRestorationHarnessGeneratedTaskNotificationInterceptionActive(taskId)).toBe(true);

			// ② 真人 prompt：A 档在转移闸之前解除（死锁修复），此后只剩 B 兜着迟到窗口。
			await api.ingest({
				taskId,
				workspaceId: "workspace-1",
				event: "to_in_progress",
				metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
				submittedPromptText: "接着把 handoff 补完",
			});
			confirmTestNativeUserInputAcceptance({ manager, taskId, promptText: "接着把 handoff 补完" });
			expect(manager.isRestorationContinuationGuardArmed(taskId)).toBe(false);
			expect(manager.isRestorationHarnessGeneratedTaskNotificationInterceptionActive(taskId)).toBe(true);

			// ③ 真人首轮进行中、尚未 Stop 时到达的迟到孤儿通知：必须仍被拦截并暂存，绝不能穿透给 agent。
			const lateOrphanResponse = await api.ingest({
				taskId,
				workspaceId: "workspace-1",
				event: "to_in_progress",
				metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
				submittedPromptText: ORPHAN_TASK_NOTIFICATION_FROM_PREVIOUS_AGENT_SESSION_INCARNATION,
			});
			expect(lateOrphanResponse.harnessUserPromptProcessingDirective?.processingDecision).toBe(
				"block_and_defer_until_explicit_user_input",
			);
			expect(deferHarnessGeneratedPrompt).toHaveBeenCalledOnce();

			// ④ 契约的另一半：真人首轮的自然 Stop 到达时 B 必须真的放开，不能变成「永不解除」。
			await api.ingest({
				taskId,
				workspaceId: "workspace-1",
				event: "to_review",
				metadata: { source: "claude", hookEventName: "Stop" },
			});
			expect(manager.isRestorationHarnessGeneratedTaskNotificationInterceptionActive(taskId)).toBe(false);
		} finally {
			manager.dispose();
		}
	});

	it("N0a：hook 带原生会话身份时先于一切早退写 sidecar；不带时不调用", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToRunning: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(),
			applyHookActivity: vi.fn(),
			applyAgentNativeConversationSessionIdentity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
		} as unknown as TerminalSessionManager;
		const persistIdentity = vi.fn(
			async () => "persisted_new_identity_and_invalidated_stale_snapshot_revision" as const,
		);
		const api = createHooksApi({
			persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId: persistIdentity,
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});
		const identity = {
			sourceAgentId: "claude",
			nativeSessionId: "sess-1",
			transcriptPath: "/tmp/sess-1.jsonl",
			observedAt: 1,
		};
		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			metadata: { source: "claude", hookEventName: "PostToolUse" },
			agentNativeConversationSessionIdentity: identity,
		});
		expect(response).toEqual({ ok: true });
		expect(manager.applyAgentNativeConversationSessionIdentity).toHaveBeenCalledWith("task-1", identity);

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			metadata: { source: "claude", hookEventName: "PostToolUse" },
		});
		expect(manager.applyAgentNativeConversationSessionIdentity).toHaveBeenCalledTimes(1);
		expect(persistIdentity).toHaveBeenCalledTimes(1);
		expect(persistIdentity).toHaveBeenCalledWith("workspace-1", "task-1", expect.any(Function));
	});
});

describe("原生身份落盘与 hook 确认", () => {
	// cf427：Codex/Claude 每个带 session id 的 hook 都会再确认一次同一身份；若每次都广播整份快照，
	// 所有客户端都会整板重水合，抹掉浏览器里尚未落盘的新卡。
	it.each([
		["persisted_new_identity_and_invalidated_stale_snapshot_revision" as const, 1],
		["persisted_reconfirmed_identity_observation_time_without_revision_change" as const, 0],
		["already_persisted_without_write" as const, 0],
	])(
		"身份落盘结果为 %s 时广播整份 workspace 快照 %i 次",
		async (identityPersistenceOutcome, expectedBroadcastCount) => {
			const manager = {
				getSummary: vi.fn(() => createSummary({ state: "running" })),
				applyAgentNativeConversationSessionIdentity: vi.fn(),
				applyHookActivity: vi.fn(),
				recordAgentLifecycleHookConversationProgress: vi.fn(),
			} as unknown as TerminalSessionManager;
			const broadcastRuntimeWorkspaceStateUpdated = vi.fn();
			const api = createHooksApi({
				persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId: vi.fn(
					async () => identityPersistenceOutcome,
				),
				getWorkspacePathById: () => "/tmp/repo",
				ensureTerminalManagerForWorkspace: async () => manager,
				broadcastRuntimeWorkspaceStateUpdated,
				broadcastTaskReadyForReview: vi.fn(),
			});
			expect(
				await api.ingest({
					taskId: "task-1",
					workspaceId: "workspace-1",
					event: "agent_conversation_session_identity_observed",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "claude",
						nativeSessionId: "session-1",
						transcriptPath: null,
						observedAt: 2,
					},
				}),
			).toEqual({ ok: true });
			expect(broadcastRuntimeWorkspaceStateUpdated).toHaveBeenCalledTimes(expectedBroadcastCount);
		},
	);

	it.each([false, true])("保存失败可重试，恢复拦截=%s 时仍保留 block", async (restorationBlocked) => {
		const manager = {
			getSummary: vi.fn(() => createSummary()),
			applyAgentNativeConversationSessionIdentity: vi.fn(),
			applyHookActivity: vi.fn(),
			recordAgentLifecycleHookConversationProgress: vi.fn(),
			recordMainAgentConversationModelRequestDispatch: vi.fn(),
			isRestorationHarnessGeneratedTaskNotificationInterceptionActive: vi.fn(() => restorationBlocked),
		} as unknown as TerminalSessionManager;
		let releasePersistence: () => void = () => {};
		const pendingPersistence = new Promise<void>((resolve) => {
			releasePersistence = resolve;
		});
		const persistIdentity = vi
			.fn()
			.mockImplementationOnce(async () => {
				await pendingPersistence;
				throw new Error("disk unavailable");
			})
			.mockResolvedValueOnce("persisted_new_identity_and_invalidated_stale_snapshot_revision" as const);
		const broadcast = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: () => "/tmp/repo",
			ensureTerminalManagerForWorkspace: async () => manager,
			broadcastRuntimeWorkspaceStateUpdated: broadcast,
			broadcastTaskReadyForReview: vi.fn(),
			persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId: persistIdentity,
			deferHarnessGeneratedPromptDuringAgentSessionRestoration: vi.fn(async () => undefined),
		});
		const input = {
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: restorationBlocked ? ("to_in_progress" as const) : ("activity" as const),
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
			submittedPromptText: ORPHAN_TASK_NOTIFICATION_FROM_PREVIOUS_AGENT_SESSION_INCARNATION,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: "session-1",
				transcriptPath: null,
				observedAt: 1,
			},
		};
		let completed = false;
		const responsePromise = api.ingest(input).then((result) => {
			completed = true;
			return result;
		});
		await vi.waitFor(() => expect(persistIdentity).toHaveBeenCalledOnce());
		expect(completed).toBe(false);
		releasePersistence();
		const failed = await responsePromise;
		expect(failed).toMatchObject({ ok: false, error: "disk unavailable" });
		expect(broadcast).not.toHaveBeenCalled();
		if (restorationBlocked) {
			expect(failed.harnessUserPromptProcessingDirective?.processingDecision).toBe(
				"block_and_defer_until_explicit_user_input",
			);
		}
		expect((await api.ingest(input)).ok).toBe(true);
		expect(persistIdentity).toHaveBeenCalledTimes(2);
		expect(broadcast).toHaveBeenCalledOnce();
	});
});

it("通知已处理的重复 hook 仍补存身份，但不再次转换状态", async () => {
	const candidateId = await captureNotificationSignal({
		workspaceId: "workspace-dedup",
		taskId: "task-1",
		sourceKind: "hook_runtime_received",
		rawPayload: {},
	});
	if (!candidateId) throw new Error("Expected notification candidate");
	await getNotificationLifecycleArchive().update(
		candidateId,
		{ notificationProcessingStatus: "published" },
		"test-published",
		{},
	);
	const manager = {
		getSummary: vi.fn(() => createSummary()),
		applyAgentNativeConversationSessionIdentity: vi.fn(),
		transitionToReview: vi.fn(),
	} as unknown as TerminalSessionManager;
	const persistIdentity = vi.fn(async () => "persisted_new_identity_and_invalidated_stale_snapshot_revision" as const);
	const api = createHooksApi({
		getWorkspacePathById: () => "/tmp/repo",
		ensureTerminalManagerForWorkspace: async () => manager,
		broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		broadcastTaskReadyForReview: vi.fn(),
		persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId: persistIdentity,
	});
	expect(
		await api.ingest({
			workspaceId: "workspace-dedup",
			taskId: "task-1",
			notificationCandidateId: candidateId,
			event: "to_review",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: "session-1",
				transcriptPath: null,
				observedAt: 1,
			},
		}),
	).toEqual({ ok: true });
	expect(persistIdentity).toHaveBeenCalledOnce();
	expect(manager.transitionToReview).not.toHaveBeenCalled();
});

// 场景：首投在服务端已完整处理（finally 已记账），但客户端超时没收到响应，CLI 随后带同一个
// candidate 重试。终端 agent 每个 hook 都带原生身份，重试会越过「无身份」去重出口，从身份补存
// 之后的出口离开——无论是去重出口还是身份落盘失败的异常出口，都绝不能再记第二条。
it.each([
	{ retryIdentityPersistenceFails: false, expectedRetryResponse: { ok: true } },
	{
		retryIdentityPersistenceFails: true,
		expectedRetryResponse: {
			ok: false,
			error: "identity storage unavailable",
			failureKind: "runtime_dependency_unavailable",
		},
	},
])(
	"带原生身份的已处理重试不重复写资源 journal，首投那条保留（重试身份落盘失败=$retryIdentityPersistenceFails）",
	async ({ retryIdentityPersistenceFails, expectedRetryResponse }) => {
		const journalRootDir = createTempDir("kanban-hooks-api-retry-dedup-resource-usage-journal-");
		const originalJournalRootDir = process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR];
		process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR] = journalRootDir.path;
		try {
			const candidateId = await captureNotificationSignal({
				workspaceId: "workspace-retry-journal",
				taskId: "task-1",
				sourceKind: "hook_cli_raw",
				rawPayload: {},
			});
			if (!candidateId) throw new Error("Expected notification candidate");
			const manager = {
				getSummary: vi.fn(() => createSummary({ state: "running" })),
				applyAgentNativeConversationSessionIdentity: vi.fn(),
				transitionToReview: vi.fn(() =>
					createSummary({ state: "awaiting_review", reviewReason: "hook", userTurnKind: "question" }),
				),
				transitionToRunning: vi.fn(),
				applyHookActivity: vi.fn(),
				recordAgentLifecycleHookConversationProgress: vi.fn(),
				recordMainAgentConversationModelRequestDispatch: vi.fn(),
				applyTurnCheckpoint: vi.fn(),
			} as unknown as TerminalSessionManager;
			const persistIdentity = vi
				.fn()
				.mockResolvedValueOnce("persisted_new_identity_and_invalidated_stale_snapshot_revision" as const);
			if (retryIdentityPersistenceFails) {
				persistIdentity.mockRejectedValueOnce(new Error("identity storage unavailable"));
			} else {
				persistIdentity.mockResolvedValueOnce("already_persisted_without_write" as const);
			}
			const api = createHooksApi({
				getWorkspacePathById: () => "/tmp/repo",
				ensureTerminalManagerForWorkspace: async () => manager,
				broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
				broadcastTaskReadyForReview: vi.fn(),
				persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId: persistIdentity,
				captureTaskTurnCheckpoint: vi.fn(async () => ({
					turn: 1,
					ref: "refs/kanban/checkpoints/task-1/turn/1",
					commit: "1111111",
					createdAt: 1,
				})),
			});
			const buildAskUserQuestionHookDelivery = (hookIngestDeliveryAttempt: number) => ({
				workspaceId: "workspace-retry-journal",
				taskId: "task-1",
				notificationCandidateId: candidateId,
				event: "to_review" as const,
				metadata: { source: "claude", hookEventName: "PreToolUse", toolName: "AskUserQuestion" },
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId: "session-1",
					transcriptPath: null,
					observedAt: 1,
				},
				agentToolCallExecutionOutcome: {
					toolCallLifecyclePhase: "tool_call_started" as const,
					toolName: "AskUserQuestion",
					toolUseId: "toolu_ask_01",
					toolExecutionDurationMs: null,
					toolCallWasInterrupted: null,
					commandLineTextForJournal: null,
					originalCommandLineCharacterCount: null,
					commandLineTextWasTruncated: false,
					mcpServerName: null,
					mcpToolName: null,
				},
				hookCliProcessResourceUsage: {
					lifetimeMaximumResidentSetSizeKibibytes: 290_000,
					cumulativeUserCpuTimeSeconds: 0.4,
					cumulativeSystemCpuTimeSeconds: 0.1,
					hookCliProcessUptimeMs: 610 + hookIngestDeliveryAttempt * 3_750,
					hookIngestDeliveryAttempt,
				},
			});

			// 首投：服务端完整处理并记账；客户端此时已超时，没收到这个响应。
			expect(await api.ingest(buildAskUserQuestionHookDelivery(1))).toEqual({ ok: true });
			// 通知管线随后把候选推进到已处理（生产里由 broadcastTaskReadyForReview 之后的评估完成）。
			await getNotificationLifecycleArchive().update(
				candidateId,
				{ notificationProcessingStatus: "published" },
				"test-published",
				{},
			);
			// 客户端超时后的重试：同一个 candidate，第 2 次尝试。
			expect(await api.ingest(buildAskUserQuestionHookDelivery(2))).toEqual(expectedRetryResponse);
			expect(persistIdentity).toHaveBeenCalledTimes(2);
			expect(manager.transitionToReview).toHaveBeenCalledOnce();
			await waitForPendingDiagnosticEventJournalWrites();

			const readJournalRecords = (
				channel: "agent-tool-call-execution-outcome" | "kanban-hook-cli-invocation-resource-usage",
			) =>
				readFileSync(getDiagnosticEventJournalActiveFilePath(channel), "utf8")
					.trimEnd()
					.split("\n")
					.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(readJournalRecords("agent-tool-call-execution-outcome")).toEqual([
				expect.objectContaining({ toolUseId: "toolu_ask_01", toolCallLifecyclePhase: "tool_call_started" }),
			]);
			expect(readJournalRecords("kanban-hook-cli-invocation-resource-usage")).toEqual([
				expect.objectContaining({ hookIngestDeliveryAttempt: 1 }),
			]);
		} finally {
			await waitForPendingDiagnosticEventJournalWrites();
			if (originalJournalRootDir === undefined) {
				delete process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR];
			} else {
				process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR] = originalJournalRootDir;
			}
			journalRootDir.cleanup();
		}
	},
);

it("SessionStart 身份事件不解除恢复守卫、不推进时间戳或通知", async () => {
	const manager = {
		getSummary: vi.fn(() => createSummary()),
		applyAgentNativeConversationSessionIdentity: vi.fn(),
		applyHookActivity: vi.fn(),
		transitionToRunning: vi.fn(),
		recordAgentLifecycleHookConversationProgress: vi.fn(),
		recordMainAgentConversationModelRequestDispatch: vi.fn(),
		markRestoredAgentConversationContinued: vi.fn(),
	} as unknown as TerminalSessionManager;
	const notify = vi.fn();
	const api = createHooksApi({
		persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId: vi.fn(
			async () => "already_persisted_without_write" as const,
		),
		getWorkspacePathById: () => "/tmp/repo",
		ensureTerminalManagerForWorkspace: async () => manager,
		broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		broadcastTaskReadyForReview: notify,
	});
	expect(
		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "agent_conversation_session_identity_observed",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: "session-new",
				transcriptPath: null,
				observedAt: 1,
			},
		}),
	).toEqual({ ok: true });
	expect(manager.applyAgentNativeConversationSessionIdentity).toHaveBeenCalledOnce();
	expect(manager.applyHookActivity).not.toHaveBeenCalled();
	expect(manager.transitionToRunning).not.toHaveBeenCalled();
	expect(manager.recordAgentLifecycleHookConversationProgress).not.toHaveBeenCalled();
	// ca0af 回归（2026-10-04）：续跑 / 终端重启只带来 SessionStart，绝不能推进 Cache warm 起点——否则
	// 「只是打开过」的任务会被当成刚发过请求，进 Cache warm 区。
	expect(manager.recordMainAgentConversationModelRequestDispatch).not.toHaveBeenCalled();
	expect(notify).not.toHaveBeenCalled();
});

it("身份落盘失败如实返回错误且保留恢复拦截指令", async () => {
	const manager = {
		getSummary: vi.fn(() => createSummary()),
		applyAgentNativeConversationSessionIdentity: vi.fn(),
		isRestorationHarnessGeneratedTaskNotificationInterceptionActive: () => true,
		applyHookActivity: vi.fn(),
		disarmRestorationContinuationGuard: vi.fn(),
	} as unknown as TerminalSessionManager;
	const api = createHooksApi({
		persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId: async () => {
			throw new Error("identity storage unavailable");
		},
		getWorkspacePathById: () => "/tmp/repo",
		ensureTerminalManagerForWorkspace: async () => manager,
		broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		broadcastTaskReadyForReview: vi.fn(),
	});
	const response = await api.ingest({
		taskId: "task-1",
		workspaceId: "workspace-1",
		event: "to_in_progress",
		metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "claude",
			nativeSessionId: "new-session",
			transcriptPath: null,
			observedAt: 1,
		},
	});
	expect(response).toMatchObject({
		ok: false,
		error: "identity storage unavailable",
		harnessUserPromptProcessingDirective: { processingDecision: "block_and_defer_until_explicit_user_input" },
	});
	expect(manager.applyHookActivity).not.toHaveBeenCalled();
	expect(manager.disarmRestorationContinuationGuard).not.toHaveBeenCalled();
});
