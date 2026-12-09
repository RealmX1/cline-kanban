import { describe, expect, it } from "vitest";
import {
	collectTaskConversationSessionActivityObservations,
	mergeLastEffectiveAgentConversationActivityObservation,
	resolveAggregatedTaskConversationActivityObservation,
	resolveLastAgentConversationUserHandoffObservation,
	resolveLastEffectiveAgentConversationActivityObservation,
} from "../../../src/core/agent-conversation-activity-observation";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";

const NOW = 1_700_000_000_000;

describe("有效会话活动的兼容读取与单调归并", () => {
	it("旧停止时间可能来自进程恢复，不能直接升级为历史交棒", () => {
		expect(
			resolveLastAgentConversationUserHandoffObservation({
				agentResponseGenerationStopped: {
					stoppedAt: NOW,
					signalConfidence: "harness_turn_complete",
					turnSequence: 7,
				},
			}),
		).toBeNull();
	});
	it("历史 TUI 和实质输出不能升级为可信活动", () => {
		expect(
			resolveLastEffectiveAgentConversationActivityObservation({
				lastSubstantiveOutputAt: NOW,
				lastConversationProgressObservation: {
					observedAtMs: NOW,
					evidenceKind: "terminal_output_heuristic_classification",
				},
			}),
		).toBeNull();
	});

	it("旧可信转录保留发生时间，不能被更新的实质输出盖过", () => {
		expect(
			resolveLastEffectiveAgentConversationActivityObservation({
				lastSubstantiveOutputAt: NOW,
				lastConversationProgressObservation: {
					observedAtMs: NOW - 5_000,
					evidenceKind: "persisted_agent_transcript",
				},
			}),
		).toEqual({
			observedAtMs: NOW - 5_000,
			evidenceKind: "persisted_agent_transcript",
			activityKind: "agent_output",
		});
	});

	it("旧前置提交 hook 不等于可靠接受，不能生成已接受输入", () => {
		expect(
			resolveLastEffectiveAgentConversationActivityObservation({
				lastMainAgentConversationModelRequestDispatchObservation: {
					observedAtMs: NOW,
					evidenceKind: "user_prompt_submit_hook_event_accepted",
				},
			}),
		).toBeNull();
	});

	it("新可信输入在 incarnation 边界也不能被旧转录回拉", () => {
		const accepted = {
			observedAtMs: NOW - 100,
			evidenceKind: "native_user_prompt_acceptance" as const,
			activityKind: "accepted_user_input" as const,
			eventId: "native-turn-2:user-message-1",
		};
		expect(
			mergeLastEffectiveAgentConversationActivityObservation(
				accepted,
				{ observedAtMs: NOW - 10_000, evidenceKind: "persisted_agent_transcript", activityKind: "agent_output" },
				{ nowMs: NOW, allowCorrectionOfPreviousTerminalHeuristic: true },
			),
		).toBe(accepted);
	});

	it("重复事件在晚到后不改写发生时间", () => {
		const previous = {
			observedAtMs: NOW - 5_000,
			evidenceKind: "native_user_prompt_acceptance" as const,
			activityKind: "accepted_user_input" as const,
			eventId: "native-turn-2:user-message-1",
		};
		expect(
			mergeLastEffectiveAgentConversationActivityObservation(
				previous,
				{ ...previous, observedAtMs: NOW },
				{ nowMs: NOW },
			),
		).toBe(previous);
	});

	it("非法、未来和 TUI 传入观测不污染已有可信值", () => {
		const previous = {
			observedAtMs: NOW - 100,
			evidenceKind: "native_user_prompt_acceptance" as const,
			activityKind: "accepted_user_input" as const,
		};
		for (const incoming of [
			{ ...previous, observedAtMs: Number.NaN },
			{ ...previous, observedAtMs: NOW + 3_600_000 },
			{ ...previous, observedAtMs: NOW, evidenceKind: "terminal_output_heuristic_classification" as const },
		])
			expect(mergeLastEffectiveAgentConversationActivityObservation(previous, incoming, { nowMs: NOW })).toBe(
				previous,
			);
	});

	it("新字段存在时不再回读旧来源取最大值", () => {
		const current = {
			observedAtMs: NOW - 1_000,
			evidenceKind: "structured_agent_session_event" as const,
			activityKind: "tool_activity" as const,
		};
		const summary: Pick<
			RuntimeTaskSessionSummary,
			"lastEffectiveAgentConversationActivityObservation" | "lastConversationProgressObservation"
		> = {
			lastEffectiveAgentConversationActivityObservation: current,
			lastConversationProgressObservation: { observedAtMs: NOW, evidenceKind: "agent_lifecycle_hook_event" },
		};
		expect(resolveLastEffectiveAgentConversationActivityObservation(summary)).toBe(current);
	});
});

describe("主绑定与旁支活动分别投影", () => {
	it("换主后保留旧主和 peer 的独立时间，不取最新旁支覆盖主时间", () => {
		const activity = (observedAtMs: number) => ({
			observedAtMs,
			evidenceKind: "persisted_agent_transcript" as const,
			activityKind: "agent_output" as const,
		});
		const metadata = (role: "main" | "task_collaborator" | "by_the_way") => ({
			workspaceTaskId: "task",
			taskConversationSessionRole: role,
			taskConversationSessionContextSource: "main" as const,
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
		});
		const result = collectTaskConversationSessionActivityObservations(
			{ id: "task", mainTaskConversationSessionId: "new-main" },
			[
				{
					taskId: "task",
					agentId: "codex",
					lastEffectiveAgentConversationActivityObservation: activity(NOW - 10_000),
				},
				{
					taskId: "new-main",
					agentId: "codex",
					taskConversationSessionMetadata: metadata("task_collaborator"),
					lastEffectiveAgentConversationActivityObservation: activity(NOW - 5_000),
				},
				{
					taskId: "peer",
					agentId: "claude",
					taskConversationSessionMetadata: metadata("task_collaborator"),
					lastEffectiveAgentConversationActivityObservation: activity(NOW),
				},
				{
					taskId: "side",
					agentId: "codex",
					taskConversationSessionMetadata: metadata("by_the_way"),
					lastEffectiveAgentConversationActivityObservation: activity(NOW - 1_000),
				},
				{
					taskId: "foreign",
					agentId: "codex",
					taskConversationSessionMetadata: { ...metadata("task_collaborator"), workspaceTaskId: "other-task" },
					lastEffectiveAgentConversationActivityObservation: activity(NOW),
				},
			],
		);
		expect(result[0]).toMatchObject({
			sessionId: "new-main",
			role: "main",
			lastEffectiveAgentConversationActivityObservation: { observedAtMs: NOW - 5_000 },
		});
		expect(result.map((item) => [item.sessionId, item.role])).toEqual([
			["new-main", "main"],
			["peer", "task_collaborator"],
			["side", "by_the_way"],
			["task", "former_main"],
		]);
	});

	it("当前主摘要缺失时留下未知入口，不把 peer 提升为主", () => {
		expect(
			collectTaskConversationSessionActivityObservations(
				{ id: "task", mainTaskConversationSessionId: "missing-main" },
				[],
			),
		).toEqual([
			{
				sessionId: "missing-main",
				role: "main",
				agentId: null,
				lastEffectiveAgentConversationActivityObservation: null,
				lastAgentConversationUserHandoffObservation: null,
			},
		]);
	});
	it("显式主会话没有宿主归属时，不把它的活动当作主对话", () => {
		expect(
			collectTaskConversationSessionActivityObservations(
				{ id: "task", mainTaskConversationSessionId: "missing-owner-main" },
				[
					{
						taskId: "missing-owner-main",
						agentId: "codex",
						lastEffectiveAgentConversationActivityObservation: {
							observedAtMs: NOW,
							evidenceKind: "persisted_agent_transcript",
							activityKind: "agent_output",
						},
					},
				],
			),
		).toEqual([
			{
				sessionId: "missing-owner-main",
				role: "main",
				agentId: null,
				lastEffectiveAgentConversationActivityObservation: null,
				lastAgentConversationUserHandoffObservation: null,
			},
		]);
	});

	it("多次交接中曾担任主会话的 task_collaborator 识别为 former_main，且每条会话保留独立交棒时间", () => {
		const activity = (observedAtMs: number) => ({
			observedAtMs,
			evidenceKind: "persisted_agent_transcript" as const,
			activityKind: "agent_output" as const,
		});
		const handoff = (observedAtMs: number) => ({
			observedAtMs,
			signalConfidence: "harness_turn_complete" as const,
			turnSequence: 1,
		});
		const metadata = (
			role: "main" | "task_collaborator" | "by_the_way",
			extras: { taskConversationSessionHasHeldMainResponsibility?: boolean } = {},
		) => ({
			workspaceTaskId: "task",
			taskConversationSessionRole: role,
			taskConversationSessionContextSource: "started_from_scratch" as const,
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
			...extras,
		});
		const result = collectTaskConversationSessionActivityObservations(
			{ id: "task", mainTaskConversationSessionId: "main-c" },
			[
				{
					taskId: "main-c",
					agentId: "codex",
					taskConversationSessionMetadata: metadata("main"),
					lastEffectiveAgentConversationActivityObservation: activity(NOW - 5_000),
					lastAgentConversationUserHandoffObservation: handoff(NOW - 5_000),
				},
				{
					taskId: "former-b",
					agentId: "claude",
					taskConversationSessionMetadata: metadata("task_collaborator", {
						taskConversationSessionHasHeldMainResponsibility: true,
					}),
					lastEffectiveAgentConversationActivityObservation: activity(NOW - 2_000),
					lastAgentConversationUserHandoffObservation: handoff(NOW - 2_500),
				},
				{
					taskId: "side-btw",
					agentId: "claude",
					taskConversationSessionMetadata: metadata("by_the_way"),
					lastEffectiveAgentConversationActivityObservation: activity(NOW - 1_000),
					lastAgentConversationUserHandoffObservation: handoff(NOW - 1_200),
				},
			],
		);
		expect(
			result.map((item) => [
				item.sessionId,
				item.role,
				item.lastAgentConversationUserHandoffObservation?.observedAtMs,
			]),
		).toEqual([
			["main-c", "main", NOW - 5_000],
			["former-b", "former_main", NOW - 2_500],
			["side-btw", "by_the_way", NOW - 1_200],
		]);
	});
});

describe("resolveAggregatedTaskConversationActivityObservation 跨会话综合推进时间", () => {
	const obs = (
		observedAtMs: number,
		evidenceKind:
			| "persisted_agent_transcript"
			| "agent_lifecycle_hook_event"
			| "native_user_prompt_acceptance"
			| "terminal_output_heuristic_classification" = "persisted_agent_transcript",
	) => ({
		observedAtMs,
		evidenceKind,
		activityKind: "agent_output" as const,
	});

	it("peer / By the way / former_main 推进更新于主会话时胜出，且不改动单条主会话字段", () => {
		const mainObs = obs(NOW - 10_000);
		const peerObs = obs(NOW - 2_000);
		const btwObs = obs(NOW - 1_000);
		const aggregated = resolveAggregatedTaskConversationActivityObservation({
			lastEffectiveAgentConversationActivityObservation: mainObs,
			taskConversationSessionActivityObservations: [
				{
					sessionId: "main",
					role: "main",
					agentId: "codex",
					lastEffectiveAgentConversationActivityObservation: mainObs,
				},
				{
					sessionId: "peer-1",
					role: "task_collaborator",
					agentId: "claude",
					lastEffectiveAgentConversationActivityObservation: peerObs,
				},
				{
					sessionId: "btw-1",
					role: "by_the_way",
					agentId: "claude",
					lastEffectiveAgentConversationActivityObservation: btwObs,
				},
			],
		});
		expect(aggregated).toEqual({
			observation: btwObs,
			sourceSessionId: "btw-1",
			sourceRole: "by_the_way",
			sourceAgentId: "claude",
		});
	});

	it("主会话活动未知但 former_main 或侧会话有可信活动时返回综合推进时间", () => {
		const formerObs = obs(NOW - 3_000);
		const aggregated = resolveAggregatedTaskConversationActivityObservation({
			lastEffectiveAgentConversationActivityObservation: null,
			taskConversationSessionActivityObservations: [
				{
					sessionId: "new-main",
					role: "main",
					agentId: "codex",
					lastEffectiveAgentConversationActivityObservation: null,
				},
				{
					sessionId: "old-main",
					role: "former_main",
					agentId: "claude",
					lastEffectiveAgentConversationActivityObservation: formerObs,
				},
			],
		});
		expect(aggregated).toEqual({
			observation: formerObs,
			sourceSessionId: "old-main",
			sourceRole: "former_main",
			sourceAgentId: "claude",
		});
	});

	it("同刻按证据置信度优先，仍并列时主会话优先，忽略非可信 TUI 猜测", () => {
		const hookObs = obs(NOW - 1_000, "agent_lifecycle_hook_event");
		const acceptanceObs = obs(NOW - 1_000, "native_user_prompt_acceptance");
		const heuristicObs = obs(NOW, "terminal_output_heuristic_classification");
		expect(
			resolveAggregatedTaskConversationActivityObservation({
				taskConversationSessionActivityObservations: [
					{
						sessionId: "main",
						role: "main",
						agentId: "codex",
						lastEffectiveAgentConversationActivityObservation: hookObs,
					},
					{
						sessionId: "peer",
						role: "task_collaborator",
						agentId: "claude",
						lastEffectiveAgentConversationActivityObservation: acceptanceObs,
					},
					{
						sessionId: "noisy",
						role: "by_the_way",
						agentId: "codex",
						lastEffectiveAgentConversationActivityObservation: heuristicObs,
					},
				],
			}),
		).toMatchObject({ sourceSessionId: "peer", sourceRole: "task_collaborator", observation: acceptanceObs });

		expect(
			resolveAggregatedTaskConversationActivityObservation({
				taskConversationSessionActivityObservations: [
					{
						sessionId: "aaa-peer",
						role: "task_collaborator",
						agentId: "claude",
						lastEffectiveAgentConversationActivityObservation: acceptanceObs,
					},
					{
						sessionId: "zzz-main",
						role: "main",
						agentId: "codex",
						lastEffectiveAgentConversationActivityObservation: acceptanceObs,
					},
				],
			}),
		).toMatchObject({ sourceSessionId: "zzz-main", sourceRole: "main" });
	});

	it("未提供会话列表时兼容回退主会话观测，全部未知返回 null", () => {
		const mainObs = obs(NOW - 5_000);
		expect(
			resolveAggregatedTaskConversationActivityObservation({
				lastEffectiveAgentConversationActivityObservation: mainObs,
			}),
		).toEqual({
			observation: mainObs,
			sourceSessionId: null,
			sourceRole: "main",
			sourceAgentId: null,
		});
		expect(
			resolveAggregatedTaskConversationActivityObservation({
				taskConversationSessionActivityObservations: [
					{
						sessionId: "main",
						role: "main",
						agentId: null,
						lastEffectiveAgentConversationActivityObservation: null,
					},
				],
			}),
		).toBeNull();
	});
});
