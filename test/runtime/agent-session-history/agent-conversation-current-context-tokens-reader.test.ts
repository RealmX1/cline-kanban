import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	deriveAntigravityCurrentContextSnapshotFromLines,
	deriveCodexCurrentContextSnapshotFromLines,
	IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS,
	readAgentConversationCurrentContextSnapshot,
} from "../../../src/agent-session-history/agent-conversation-current-context-tokens-reader";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";

describe("agent-conversation-current-context-tokens-reader", () => {
	it("extracts Antigravity current tokens, /plan state, checkpoint status, and bounded assistant excerpt", () => {
		const lines = [
			JSON.stringify({
				step_index: 1,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n/plan 请帮我设计方案\n</USER_REQUEST>",
			}),
			JSON.stringify({
				step_index: 2,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				input_tokens: 3_096,
				cache_read_tokens: 576_541,
				output_tokens: 5_357,
				content: "这是方案草稿，请确认是否开始实施？",
			}),
		];

		const planSnap = deriveAntigravityCurrentContextSnapshotFromLines(lines, "/tmp/transcript_full.jsonl");
		expect(planSnap.currentContextTokens).toBe(579_637);
		expect(planSnap.planModeStillOpen).toBe(true);
		expect(planSnap.recentlyCompactedWithoutNewTurn).toBe(false);
		expect(planSnap.lastAssistantMessageTailExcerpt).toBe("这是方案草稿，请确认是否开始实施？");

		// After user approves and a checkpoint is written, plan mode exits & compaction flag becomes true
		const afterCompact = deriveAntigravityCurrentContextSnapshotFromLines(
			[
				...lines,
				JSON.stringify({
					step_index: 3,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					content: "<USER_REQUEST>\ntake your suggestions. start\n</USER_REQUEST>",
				}),
				JSON.stringify({
					step_index: 4,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					input_tokens: 2_000,
					cache_read_tokens: 300_000,
					content: "A".repeat(IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS + 500),
				}),
				JSON.stringify({
					step_index: 5,
					source: "SYSTEM",
					type: "CHECKPOINT",
					content: "summary",
				}),
			],
			"/tmp/transcript_full.jsonl",
		);
		expect(afterCompact.planModeStillOpen).toBe(false);
		expect(afterCompact.recentlyCompactedWithoutNewTurn).toBe(true);
		expect(afterCompact.latestCheckpointStepIndex).toBe(5);
		expect(afterCompact.latestCompactionObservedCount).toBe(1);
		expect(afterCompact.lastAssistantMessageTailExcerpt?.length).toBe(IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS);
	});

	it("extracts Codex last_token_usage, collaboration_mode plan state, context_compacted, and assistant message", () => {
		const lines = [
			JSON.stringify({
				type: "turn_context",
				payload: { collaboration_mode: { mode: "plan" }, model: "gpt-6.1-sol" },
			}),
			JSON.stringify({
				type: "event_msg",
				payload: {
					type: "token_count",
					info: {
						model_context_window: 400_000,
						last_token_usage: { input_tokens: 275_000, cached_input_tokens: 260_000, output_tokens: 900 },
					},
				},
			}),
			JSON.stringify({
				type: "response_item",
				payload: {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Plan is ready. Should I proceed?" }],
				},
			}),
		];

		const snap = deriveCodexCurrentContextSnapshotFromLines(lines, "/tmp/rollout.jsonl");
		expect(snap.currentContextTokens).toBe(275_000);
		expect(snap.contextWindowSizeTokens).toBe(400_000);
		expect(snap.planModeStillOpen).toBe(true);
		expect(snap.recentlyCompactedWithoutNewTurn).toBe(false);
		expect(snap.lastAssistantMessageTailExcerpt).toBe("Plan is ready. Should I proceed?");

		const afterExitAndCompact = deriveCodexCurrentContextSnapshotFromLines(
			[
				...lines,
				JSON.stringify({
					type: "turn_context",
					payload: { collaboration_mode: "default" },
				}),
				JSON.stringify({
					type: "event_msg",
					payload: { type: "context_compacted" },
				}),
			],
			"/tmp/rollout.jsonl",
		);
		expect(afterExitAndCompact.planModeStillOpen).toBe(false);
		expect(afterExitAndCompact.recentlyCompactedWithoutNewTurn).toBe(true);
		expect(afterExitAndCompact.latestCompactionObservedCount).toBe(1);
	});

	it("fails closed on planModeStillOpen when tail is truncated and lacks a definitive mode signal", () => {
		const agyTruncated = deriveAntigravityCurrentContextSnapshotFromLines(
			[
				JSON.stringify({
					step_index: 99,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					input_tokens: 5_000,
					cache_read_tokens: 300_000,
					content: "工具输出汇总完成。",
				}),
			],
			"/tmp/transcript_full.jsonl",
			{ transcriptWasTruncated: true },
		);
		expect(agyTruncated.currentContextTokens).toBe(305_000);
		expect(agyTruncated.planModeStillOpen).toBe(true);

		const codexTruncated = deriveCodexCurrentContextSnapshotFromLines(
			[
				JSON.stringify({
					type: "event_msg",
					payload: {
						type: "token_count",
						info: { model_context_window: 400_000, last_token_usage: { input_tokens: 310_000 } },
					},
				}),
			],
			"/tmp/rollout.jsonl",
			{ transcriptWasTruncated: true },
		);
		expect(codexTruncated.currentContextTokens).toBe(310_000);
		expect(codexTruncated.planModeStillOpen).toBe(true);
	});

	it("prefers codexConversationStorageHomeDirectoryPath over global ~/.codex when transcriptPath is omitted", async () => {
		const root = await mkdtemp(join(tmpdir(), "kanban-codex-isolated-storage-"));
		try {
			const globalHome = join(root, "global-home");
			const isolatedCodexHome = join(root, "isolated-codex-home");
			const sessionId = "01999999-aaaa-7bbb-8ccc-dddddddddddd";
			const globalDir = join(globalHome, ".codex", "sessions", "2026", "12", "14");
			const isolatedDir = join(isolatedCodexHome, "sessions", "2026", "12", "14");
			await mkdir(globalDir, { recursive: true });
			await mkdir(isolatedDir, { recursive: true });
			await writeFile(
				join(globalDir, `rollout-2026-12-14T00-00-00-${sessionId}.jsonl`),
				`${JSON.stringify({
					type: "turn_context",
					payload: { collaboration_mode: "default" },
				})}\n${JSON.stringify({
					type: "event_msg",
					payload: { type: "token_count", info: { last_token_usage: { input_tokens: 310_000 } } },
				})}\n`,
				"utf8",
			);
			await writeFile(
				join(isolatedDir, `rollout-2026-12-14T00-00-00-${sessionId}.jsonl`),
				`${JSON.stringify({
					type: "turn_context",
					payload: { collaboration_mode: { mode: "plan" } },
				})}\n${JSON.stringify({
					type: "event_msg",
					payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100_000 } } },
				})}\n`,
				"utf8",
			);
			const summary = {
				taskId: "t-codex",
				state: "awaiting_review",
				agentId: "codex",
				workspacePath: root,
				codexConversationStorageHomeDirectoryPath: isolatedCodexHome,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "codex",
					nativeSessionId: sessionId,
					transcriptPath: null,
					observedAt: Date.now(),
				},
			} as unknown as RuntimeTaskSessionSummary;

			const snap = await readAgentConversationCurrentContextSnapshot({
				summary,
				homeDirectoryPath: globalHome,
			});
			expect(snap?.currentContextTokens).toBe(100_000);
			expect(snap?.planModeStillOpen).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
