import { describe, expect, it, vi } from "vitest";
import type { AgentConversationCurrentContextSnapshot } from "../../../src/agent-session-history/agent-conversation-current-context-tokens-reader";
import {
	createDefaultIdleCompactionReadinessJudge,
	looksLikeAwaitingUserReplyDeterministically,
	redactSensitiveTextForAuxiliaryClassifier,
} from "../../../src/server/agent-idle-compaction-readiness-judge";

function makeSnapshot(
	overrides: Partial<AgentConversationCurrentContextSnapshot> = {},
): AgentConversationCurrentContextSnapshot {
	return {
		agentId: "antigravity",
		transcriptPath: "/tmp/transcript_full.jsonl",
		currentContextTokens: 320_000,
		contextWindowSizeTokens: 1_000_000,
		recentlyCompactedWithoutNewTurn: false,
		planModeStillOpen: false,
		lastAssistantMessageTailExcerpt: "已全部修复并通过测试，详见改动列表。",
		latestCheckpointStepIndex: null,
		latestCompactionObservedCount: 0,
		...overrides,
	};
}

describe("agent-idle-compaction-readiness-judge", () => {
	it("deterministically blocks when Plan Mode is still open without invoking classifier", async () => {
		const classify = vi.fn();
		const judge = createDefaultIdleCompactionReadinessJudge({ classifyAssistantReplyExcerpt: classify });
		const verdict = await judge.judge({
			taskId: "task-plan",
			taskTitle: "Design feature",
			guardMode: "deterministic_and_lightweight_classifier",
			contextSnapshot: makeSnapshot({ planModeStillOpen: true }),
		});
		expect(verdict).toMatchObject({ decision: "skip", reason: "plan_mode_still_open" });
		expect(classify).not.toHaveBeenCalled();
	});

	it("blocks awaiting_user_reply and fails closed on uncertain or unavailable classifier", async () => {
		const awaitingJudge = createDefaultIdleCompactionReadinessJudge({
			classifyAssistantReplyExcerpt: async () => ({
				status: "succeeded",
				data: { classification: "awaiting_user_reply", reason: "Asked user to choose Q1-A or Q1-B." },
			}),
		});
		expect(
			await awaitingJudge.judge({
				taskId: "t1",
				taskTitle: "Task",
				guardMode: "deterministic_and_lightweight_classifier",
				contextSnapshot: makeSnapshot({ lastAssistantMessageTailExcerpt: "请拍板 Q1 与 Q2。" }),
			}),
		).toMatchObject({ decision: "skip", reason: "awaiting_user_reply" });

		const unavailableJudge = createDefaultIdleCompactionReadinessJudge({
			classifyAssistantReplyExcerpt: async () => ({ status: "unavailable", detail: "No API key" }),
		});
		expect(
			await unavailableJudge.judge({
				taskId: "t2",
				taskTitle: "Task",
				guardMode: "deterministic_and_lightweight_classifier",
				contextSnapshot: makeSnapshot(),
			}),
		).toMatchObject({ decision: "skip", reason: "readiness_classifier_unavailable_fail_closed" });

		const uncertainJudge = createDefaultIdleCompactionReadinessJudge({
			classifyAssistantReplyExcerpt: async () => ({
				status: "succeeded",
				data: { classification: "uncertain", reason: "Ambiguous ending." },
			}),
		});
		expect(
			await uncertainJudge.judge({
				taskId: "t3",
				taskTitle: "Task",
				guardMode: "deterministic_and_lightweight_classifier",
				contextSnapshot: makeSnapshot(),
			}),
		).toMatchObject({ decision: "skip", reason: "readiness_classifier_unavailable_fail_closed" });
	});

	it("allows compaction only when lightweight classifier returns safe_idle_milestone", async () => {
		const allowJudge = createDefaultIdleCompactionReadinessJudge({
			classifyAssistantReplyExcerpt: async () => ({
				status: "succeeded",
				data: { classification: "safe_idle_milestone", reason: "Finished fix and reported test results." },
			}),
		});
		expect(
			await allowJudge.judge({
				taskId: "t4",
				taskTitle: "Fix bug",
				guardMode: "deterministic_and_lightweight_classifier",
				contextSnapshot: makeSnapshot(),
			}),
		).toMatchObject({ decision: "allow" });
	});

	it("supports deterministic_only guard mode ignoring questions inside fenced code blocks", async () => {
		expect(looksLikeAwaitingUserReplyDeterministically("请确认是否继续实施？")).toBe(true);
		expect(looksLikeAwaitingUserReplyDeterministically("Would you like me to commit these changes?")).toBe(true);
		expect(
			looksLikeAwaitingUserReplyDeterministically(
				"已修复条件判断：\n```ts\nconst ok = ready ? true : false;\n```\n全部测试已通过。",
			),
		).toBe(false);

		const judge = createDefaultIdleCompactionReadinessJudge();
		expect(
			await judge.judge({
				taskId: "t5",
				taskTitle: "Task",
				guardMode: "deterministic_only",
				contextSnapshot: makeSnapshot({ lastAssistantMessageTailExcerpt: "请拍板方案 A 或 B。" }),
			}),
		).toMatchObject({ decision: "skip", reason: "awaiting_user_reply" });

		expect(
			await judge.judge({
				taskId: "t6",
				taskTitle: "Task",
				guardMode: "deterministic_only",
				contextSnapshot: makeSnapshot({ lastAssistantMessageTailExcerpt: "已完成修复并验证通过。" }),
			}),
		).toMatchObject({ decision: "allow" });
	});

	it("redacts tokens, credentials, and private keys before passing excerpt to auxiliary classifier", async () => {
		const raw = [
			"Header: Bearer abcdef1234567890xyz",
			"Key: sk-1234567890abcdef123456",
			"URL: https://admin:supersecret@internal.example.com/api",
			'JSON: {"password":"DummyOnly123!","api_key":"tok_secret999"}',
			"password=mySuperSecretPassword123",
			"-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
			"TRUNCATEDKEYLINE1234567890ABCDEF\nTRUNCATEDKEYLINE9876543210FEDCBA\n-----END PRIVATE KEY-----",
		].join("\n");
		const redacted = redactSensitiveTextForAuxiliaryClassifier(raw);
		expect(redacted).not.toContain("abcdef1234567890xyz");
		expect(redacted).not.toContain("sk-1234567890abcdef123456");
		expect(redacted).not.toContain("supersecret");
		expect(redacted).not.toContain("DummyOnly123!");
		expect(redacted).not.toContain("tok_secret999");
		expect(redacted).not.toContain("mySuperSecretPassword123");
		expect(redacted).not.toContain("MIIEowIBAAKCAQEA");
		expect(redacted).not.toContain("TRUNCATEDKEYLINE1234567890ABCDEF");

		const seenInputs: Array<Record<string, unknown>> = [];
		const judge = createDefaultIdleCompactionReadinessJudge({
			classifyAssistantReplyExcerpt: async (payload) => {
				seenInputs.push(payload as unknown as Record<string, unknown>);
				return { status: "succeeded", data: { classification: "safe_idle_milestone", reason: "done" } };
			},
		});
		await judge.judge({
			taskId: "t7",
			taskTitle: "Secret project title",
			guardMode: "deterministic_and_lightweight_classifier",
			contextSnapshot: makeSnapshot({ lastAssistantMessageTailExcerpt: raw }),
		});
		expect(seenInputs).toHaveLength(1);
		expect(Object.hasOwn(seenInputs[0] ?? {}, "taskTitle")).toBe(false);
		expect(String(seenInputs[0]?.assistantReplyTailExcerpt)).not.toContain("sk-1234567890abcdef123456");
	});
});
