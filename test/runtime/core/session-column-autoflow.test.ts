import { describe, expect, it } from "vitest";
import type { RuntimeBoardCard, RuntimeBoardColumnId, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { sessionColumnPlacement, sessionColumnTarget } from "../../../src/core/session-column-autoflow";

const card: RuntimeBoardCard = {
	id: "card",
	title: "Example",
	prompt: "test",
	startInPlanMode: false,
	baseRef: "main",
	createdAt: 100,
	updatedAt: 500,
};
const now = 610000;
const ready: RuntimeTaskSessionSummary = {
	taskId: card.id,
	state: "awaiting_review",
	turnOwner: "user",
	liveness: "exited",
	userTurnKind: "review",
	agentId: "codex",
	workspacePath: null,
	pid: null,
	startedAt: 200,
	updatedAt: 350,
	lastOutputAt: null,
	lastHookAt: null,
	latestHookActivity: null,
	reviewReason: null,
	exitCode: 143,
};
const working: RuntimeTaskSessionSummary = {
	...ready,
	state: "running",
	turnOwner: "agent",
	liveness: "live",
	userTurnKind: null,
	pid: 42,
	exitCode: null,
	lastEffectiveAgentConversationActivityObservation: {
		observedAtMs: now - 1,
		activityKind: "agent_output",
		evidenceKind: "persisted_agent_transcript",
	},
};
function target(
	column: RuntimeBoardColumnId,
	summary: RuntimeTaskSessionSummary | undefined,
	changes: Partial<RuntimeBoardCard> = {},
) {
	return sessionColumnTarget(sessionColumnPlacement({ ...card, ...changes }, column), summary, now);
}

describe("主会话驱动的普通移列", () => {
	it.each(["live", "exited"] as const)("交棒按 %s 三轴落位，旧时间、标题编辑和旧 state 不影响", (liveness) => {
		for (const userTurnKind of ["review", "question", "permission", "plan_review", "needs_input"] as const) {
			const s = { ...ready, state: "running" as const, liveness, userTurnKind };
			expect(target("in_progress", s, { updatedAt: now })).toBe("review");
			expect(target("backlog", s)).toBe("review");
			// 旧档或时钟回拨不能改变主绑定的移列语义。
			expect(target("in_progress", s, { createdAt: 300 })).toBe("review");
			expect(target("review", s)).toBeNull();
			expect(target("validation", s)).toBeNull();
		}
	});
	it("只纠正已启动的 Backlog，不会向 Done 移动", () => {
		expect(target("backlog", working)).toBe("in_progress");
		expect(target("backlog", { ...ready, startedAt: null })).toBeNull();
		expect(target("backlog", undefined)).toBeNull();
		expect(target("trash", ready)).toBeNull();
		expect(target("trash", working)).toBeNull();
		expect(target("in_progress", { ...ready, turnOwner: null, liveness: "none", userTurnKind: null })).toBeNull();
	});
	it.each(["backlog", "in_progress", "validation", "review"] as const)("%s 排除中断、错误、等待及搁置", (column) => {
		for (const s of [
			{ ...ready, userTurnKind: "error" as const },
			{ ...ready, userTurnKind: "interrupted" as const },
			{ ...ready, liveness: "interrupted" as const },
			{ ...ready, liveness: "failed" as const },
			...[working, ready].map((s) => ({ ...s, awaitingDispatchedBackgroundWork: { sinceMs: 1, label: "wait" } })),
		])
			expect(target(column, s)).toBeNull();
		for (const s of [working, ready]) {
			expect(target(column, s, { taskShelvingState: { isShelved: true, lastChangedAt: 123 } })).toBeNull();
		}
	});
	it("只认当前主绑定，过渡期不抢先落位", () => {
		const main = { mainTaskConversationSessionId: "replacement" };
		const meta = {
			workspaceTaskId: card.id,
			taskConversationSessionRole: "main" as const,
			taskConversationSessionContextSource: "started_from_scratch" as const,
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
		};
		const s = { ...ready, taskId: "replacement", taskConversationSessionMetadata: meta };
		expect(target("in_progress", ready, main)).toBeNull();
		expect(target("in_progress", s)).toBeNull();
		expect(target("in_progress", s, main)).toBe("review");
		expect(
			target("in_progress", { ...s, taskConversationSessionMetadata: { ...meta, workspaceTaskId: "other" } }, main),
		).toBeNull();
		expect(
			target(
				"in_progress",
				{ ...s, taskConversationSessionMetadata: { ...meta, taskAutomationSuspendedForMainSessionHandover: true } },
				main,
			),
		).toBeNull();
	});
	it("解搁后需要较新的交棒或活动", () => {
		const changes = { taskShelvingState: { isShelved: false, lastChangedAt: 400 } };
		const observation = { signalConfidence: "harness_turn_complete" as const, turnSequence: 1, observedAtMs: 400 };
		expect(target("in_progress", ready, changes)).toBeNull();
		expect(
			target("in_progress", { ...ready, lastAgentConversationUserHandoffObservation: observation }, changes),
		).toBeNull();
		expect(
			target(
				"in_progress",
				{ ...ready, lastAgentConversationUserHandoffObservation: { ...observation, observedAtMs: 401 } },
				changes,
			),
		).toBe("review");
		expect(target("validation", working, changes)).toBe("in_progress");
	});
	it.each(["review", "validation"] as const)("%s 仅持续有效活动回到进行中，尊重较晚人工落点", (column) => {
		const activity = working.lastEffectiveAgentConversationActivityObservation;
		if (!activity) throw Error("missing activity");
		expect(target(column, working)).toBe("in_progress");
		expect(target(column, working, { updatedAt: now })).toBeNull();
		expect(target(column, working, { updatedAt: now - 1 })).toBe("in_progress");
		expect(
			target(column, {
				...working,
				lastEffectiveAgentConversationActivityObservation: { ...activity, observedAtMs: now - 5000 },
			}),
		).toBeNull();
		expect(
			target(column, {
				...working,
				lastEffectiveAgentConversationActivityObservation: { ...activity, observedAtMs: now - 4999 },
			}),
		).toBe("in_progress");
		expect(
			target(column, {
				...working,
				lastEffectiveAgentConversationActivityObservation: { ...activity, activityKind: "accepted_user_input" },
			}),
		).toBeNull();
		expect(
			target(column, {
				...working,
				lastEffectiveAgentConversationActivityObservation: null,
				lastOutputAt: now,
				lastSubstantiveOutputAt: now,
			}),
		).toBeNull();
	});
});
