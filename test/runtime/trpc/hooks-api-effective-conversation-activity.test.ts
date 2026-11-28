import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { createHooksApi } from "../../../src/trpc/hooks-api";

function setup(overrides: Partial<RuntimeTaskSessionSummary> = {}) {
	const summary: RuntimeTaskSessionSummary = {
		taskId: "main-session",
		agentId: "claude",
		state: "awaiting_review",
		workspacePath: "/unavailable/activity-test",
		pid: 123,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: null,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		runtimeSessionIncarnationId: "incarnation-1",
		...overrides,
	};
	const manager = {
		getSummary: () => summary,
		transitionToRunning: vi.fn(() => summary),
		transitionToReview: vi.fn(() => summary),
		applyHookActivity: vi.fn(),
		recordAgentLifecycleHookConversationProgress: vi.fn(),
		recordMainAgentConversationModelRequestDispatch: vi.fn(),
		markAgentConversationPromptSubmissionPending: vi.fn(),
	} as unknown as TerminalSessionManager;
	const api = createHooksApi({
		getWorkspacePathById: () => "/unavailable/activity-test",
		ensureTerminalManagerForWorkspace: async () => manager,
		broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		broadcastTaskReadyForReview: vi.fn(),
	});
	return { api, manager };
}

describe("hook 有效会话活动的证据边界", () => {
	it.each(["preserve_internal_whitespace", "collapse_all_whitespace", undefined] as const)(
		"新旧 hook 请求及旧 spool 的正文归一化来源 %s 完整传给候选入口",
		async (submittedPromptTextNormalization) => {
			const { api, manager } = setup({ agentId: "codex" });
			const submittedPromptText = "执行\n\t保留  正文";
			expect(
				await api.ingest({
					workspaceId: "isolated",
					taskId: "main-session",
					event: "to_in_progress",
					metadata: { source: "codex", hookEventName: "UserPromptSubmit" },
					submittedPromptText,
					submittedPromptTextNormalization,
				}),
			).toMatchObject({ ok: true });
			expect(manager.markAgentConversationPromptSubmissionPending).toHaveBeenCalledWith(
				"main-session",
				expect.any(Number),
				{
					source: "harness_submit_hook",
					submittedPromptText,
					submittedPromptTextNormalization: submittedPromptTextNormalization ?? "collapse_all_whitespace",
				},
			);
		},
	);
	it.each(["user", "agent"] as const)(
		"%s 回合收到 rewind 信号只唤醒核验，不刷新活动或宣称提交接受",
		async (turnOwner) => {
			const { api, manager } = setup({
				agentId: "codex",
				turnOwner,
				userTurnKind: turnOwner === "user" ? "needs_input" : null,
			});
			const result = await api.ingest({
				workspaceId: "isolated",
				taskId: "main-session",
				event: "activity",
				metadata: { source: "codex", hookEventName: "thread_rolled_back" },
			});
			expect(result.ok).toBe(true);
			expect(manager.applyHookActivity).toHaveBeenCalledOnce();
			expect(manager.transitionToRunning).not.toHaveBeenCalled();
			expect(manager.transitionToReview).not.toHaveBeenCalled();
			expect(manager.recordAgentLifecycleHookConversationProgress).not.toHaveBeenCalled();
			expect(manager.recordMainAgentConversationModelRequestDispatch).not.toHaveBeenCalled();
			expect(manager.markAgentConversationPromptSubmissionPending).not.toHaveBeenCalled();
		},
	);
	it("前置提交 hook 只登记待确认，不把放行当作 harness 接受", async () => {
		const { api, manager } = setup();
		const result = await api.ingest({
			workspaceId: "isolated",
			taskId: "main-session",
			event: "to_in_progress",
			submittedPromptText: "请继续",
			metadata: { source: "claude", hookEventName: "UserPromptSubmit" },
		});
		expect(result.ok).toBe(true);
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		expect(manager.recordMainAgentConversationModelRequestDispatch).not.toHaveBeenCalled();
		expect(manager.markAgentConversationPromptSubmissionPending).toHaveBeenCalled();
	});

	it.each([
		{ source: "claude", expected: "Kanban 投递\n正文" },
		{ source: "codex", expected: '\n\n<pasted_content id="1b10">\nKanban 投递\n正文\n</pasted_content id="1b10">\n' },
	] as const)("$source 的前置提交 hook 正文按来源处理 pasted_content 包装", async ({ source, expected }) => {
		const { api, manager } = setup({ agentId: source });
		await api.ingest({
			workspaceId: "isolated",
			taskId: "main-session",
			event: "to_in_progress",
			submittedPromptText: '\n\n<pasted_content id="1b10">\nKanban 投递\n正文\n</pasted_content id="1b10">\n',
			submittedPromptTextNormalization: "preserve_internal_whitespace",
			metadata: { source, hookEventName: "UserPromptSubmit" },
		});
		expect(manager.markAgentConversationPromptSubmissionPending).toHaveBeenCalledWith(
			"main-session",
			expect.any(Number),
			expect.objectContaining({ source: "harness_submit_hook", submittedPromptText: expected }),
		);
	});

	it("内部 subagent 的结束不推进或交回主会话", async () => {
		const { api, manager } = setup();
		const result = await api.ingest({
			workspaceId: "isolated",
			taskId: "main-session",
			event: "to_review",
			hookEventFiredInsideSubagentContext: true,
			metadata: { source: "claude", hookEventName: "SubagentStop" },
		});
		expect(result.ok).toBe(true);
		expect(manager.recordAgentLifecycleHookConversationProgress).not.toHaveBeenCalled();
		expect(manager.transitionToReview).not.toHaveBeenCalled();
	});

	it.each(["Stop", "AfterAgent", "agent-turn-complete"])(
		"本代待确认输入之后的真实 %s 仍交给回合漏斗，不能被 user→user 门控丢弃",
		async (hookEventName) => {
			const { api, manager } = setup({
				agentConversationPromptSubmissionAcceptance: {
					status: "pending",
					attemptedAtMs: Date.now() - 10,
					runtimeSessionIncarnationId: "incarnation-1",
				},
			});
			const result = await api.ingest({
				workspaceId: "isolated",
				taskId: "main-session",
				event: "to_review",
				metadata: { source: "claude", hookEventName },
			});
			expect(result.ok).toBe(true);
			expect(manager.transitionToReview).toHaveBeenCalledOnce();
			expect(manager.recordAgentLifecycleHookConversationProgress).toHaveBeenCalledOnce();
			expect(manager.transitionToRunning).not.toHaveBeenCalled();
		},
	);

	it.each(
		["Stop", "AfterAgent", "agent-turn-complete"].flatMap((hookEventName) =>
			["original", "replacement", "unknown"].map((submissionIdentity) => ({ hookEventName, submissionIdentity })),
		),
	)(
		"持久 $hookEventName 入口只允许受理前同毫秒原提交（身份=$submissionIdentity）",
		async ({ hookEventName, submissionIdentity }) => {
			const incarnation = randomUUID();
			const { api, manager } = setup({
				runtimeSessionIncarnationId: incarnation,
				agentConversationPromptSubmissionAcceptance: {
					status: "pending",
					attemptedAtMs: 2_000,
					submissionId: submissionIdentity === "replacement" ? "new-submission" : "original-submission",
					runtimeSessionIncarnationId: incarnation,
				},
			});
			const confirmApplication = vi.fn().mockResolvedValue(undefined);
			const result = await api.ingestRecoverableLifecycleEvent(
				{
					workspaceId: "isolated",
					taskId: "main-session",
					event: "to_review",
					metadata: { source: "claude", hookEventName },
					hookRuntimeSessionIncarnationId: incarnation,
					hookEventDeliveryIdempotencyKey: randomUUID(),
					hookEventCapturedAtEpochMs: 2_000,
				},
				{
					isRecovery: false,
					canRecordHistoricalAgentTurnCompletion: false,
					unacceptedPromptSubmissionIdObservedBeforeAdmission:
						submissionIdentity === "unknown" ? undefined : "original-submission",
					confirmApplication,
				},
			);
			const shouldApply = submissionIdentity === "original";
			expect(result.ok).toBe(shouldApply);
			expect(manager.transitionToReview).toHaveBeenCalledTimes(shouldApply ? 1 : 0);
			expect(manager.recordAgentLifecycleHookConversationProgress).toHaveBeenCalledTimes(shouldApply ? 1 : 0);
			expect(confirmApplication).toHaveBeenCalledTimes(shouldApply ? 1 : 0);
		},
	);

	it.each(["", "PermissionRequest", "PreToolUse"])(
		"待确认输入不会把非完成信号 %s 当作已完成回合",
		async (hookEventName) => {
			const { api, manager } = setup({
				agentConversationPromptSubmissionAcceptance: {
					status: "pending",
					attemptedAtMs: Date.now() - 10,
					runtimeSessionIncarnationId: "incarnation-1",
				},
			});
			const result = await api.ingest({
				workspaceId: "isolated",
				taskId: "main-session",
				event: "to_review",
				metadata: {
					source: "claude",
					hookEventName,
					...(hookEventName === "PreToolUse" ? { toolName: "AskUserQuestion" } : {}),
				},
			});
			expect(result.ok).toBe(true);
			expect(manager.transitionToReview).not.toHaveBeenCalled();
			expect(manager.recordAgentLifecycleHookConversationProgress).not.toHaveBeenCalled();
		},
	);

	it.each(["older_stop", "prior_incarnation", "duplicate_stop", "modal_turn", "subagent_stop"] as const)(
		"待确认输入不能由 %s 完成信号制造新回合",
		async (scenario) => {
			const attemptedAtMs = Date.now() - 10;
			const { api, manager } = setup({
				agentConversationPromptSubmissionAcceptance: {
					status: "pending",
					attemptedAtMs,
					runtimeSessionIncarnationId: scenario === "prior_incarnation" ? "incarnation-previous" : "incarnation-1",
				},
				...(scenario === "duplicate_stop"
					? {
							lastAgentConversationUserHandoffObservation: {
								observedAtMs: attemptedAtMs + 1,
								signalConfidence: "harness_turn_complete" as const,
								turnSequence: 1,
							},
						}
					: {}),
				...(scenario === "modal_turn" ? { userTurnKind: "question" as const } : {}),
			});
			const result = await api.ingest({
				workspaceId: "isolated",
				taskId: "main-session",
				event: "to_review",
				...(scenario === "older_stop" ? { hookEventCapturedAtEpochMs: attemptedAtMs - 1 } : {}),
				hookEventFiredInsideSubagentContext: scenario === "subagent_stop",
				metadata: { source: "claude", hookEventName: "Stop" },
			});
			expect(result.ok).toBe(true);
			expect(manager.transitionToReview).not.toHaveBeenCalled();
			expect(manager.recordAgentLifecycleHookConversationProgress).not.toHaveBeenCalled();
		},
	);
});
