import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	deriveAntigravityCurrentContextSnapshotFromLines,
	deriveClaudeContextUsage,
	deriveCodexCurrentContextSnapshotFromLines,
	IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS,
	readAgentConversationCurrentContextSnapshot,
} from "../../../src/agent-session-history/agent-conversation-current-context-tokens-reader";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";

describe("agent-conversation-current-context-tokens-reader", () => {
	it("Claude 只取主链单次输入并清除压缩前用量", () => {
		const record = {
			type: "assistant",
			sessionId: "main",
			version: "2.1.331",
			message: {
				usage: {
					input_tokens: 8000,
					cache_creation_input_tokens: 2000,
					cache_read_input_tokens: 250000,
					output_tokens: 135,
				},
			},
		};
		const lines = [
			record,
			record,
			{ ...record, isSidechain: true, message: { usage: { input_tokens: 1 } } },
			{ ...record, sessionId: "other", message: { usage: { input_tokens: 2 } } },
		].map((r) => JSON.stringify(r));
		expect(deriveClaudeContextUsage(lines, "main", 123)).toEqual({
			usedTokens: 260000,
			windowTokens: null,
			observedAtMs: 123,
			source: "last_input",
			recovery: "lossy",
		});
		lines.push(JSON.stringify({ type: "system", subtype: "compact_boundary", sessionId: "main" }));
		expect(deriveClaudeContextUsage(lines, "main", 124)).toBeNull();
		const tree = [
			{ ...record, uuid: "root", parentUuid: null },
			{ ...record, uuid: "dead", parentUuid: "root", message: { usage: { input_tokens: 99 } } },
			{ sessionId: "main", type: "user", uuid: "new", parentUuid: "root" },
		].map((x) => JSON.stringify(x));
		expect(deriveClaudeContextUsage(tree, "main", 125)?.usedTokens).toBe(260000);
		tree.push(JSON.stringify({ ...record, message: { isCompactSummary: true } }));
		expect(deriveClaudeContextUsage(tree, "main", 126)).toBeNull();
		expect(deriveClaudeContextUsage([], "main", 127)).toBeUndefined();
		const tail = ["progress", "attachment"].map((type) =>
			JSON.stringify({ type, sessionId: "main", uuid: type, parentUuid: "outside" }),
		);
		expect(deriveClaudeContextUsage(tail, "main", 128)).toBeUndefined();
		expect(deriveClaudeContextUsage(tree.slice(1, 3), "main", 129)).toBeNull();
		expect(deriveClaudeContextUsage([tree[0], ...tail], "main", 130)?.usedTokens).toBe(260000);
		const empty = JSON.stringify({
			...record,
			uuid: "empty",
			parentUuid: "root",
			message: { usage: { input_tokens: 0 } },
		});
		expect(deriveClaudeContextUsage([empty, tree[2]], "main", 131)).toBeUndefined();
	});
	it.each(["thread_rolled_back", "thread_reverted", "conversation_reverted"])(
		"Codex %s 清除旧分支，隔离压缩残留并接受回退后用量",
		(type) => {
			const event = (type: string) => JSON.stringify({ type: "event_msg", payload: { type } });
			const tokens = JSON.stringify({
				type: "event_msg",
				payload: { type: "token_count", info: { last_token_usage: { input_tokens: 3456 } } },
			});
			const lines = [tokens, event("context_compacted"), tokens];
			expect(deriveCodexCurrentContextSnapshotFromLines(lines, "fixture").currentContextTokens).toBeNull();
			lines.push(event(type));
			expect(deriveCodexCurrentContextSnapshotFromLines(lines, "fixture")).toMatchObject({
				currentContextTokens: null,
				recentlyCompactedWithoutNewTurn: false,
				contextInvalidated: true,
				planModeStillOpen: true,
			});
			lines.push(tokens);
			expect(deriveCodexCurrentContextSnapshotFromLines(lines, "fixture").currentContextTokens).toBe(3456);
		},
	);
	it("Antigravity 正序输入步号回退时不借用旧助手、用量或水位", () => {
		const records = [
			{
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				step_index: 12,
				status: "DONE",
				input_tokens: 300000,
				content: "已完成",
			},
			{ source: "SYSTEM", type: "CHECKPOINT", step_index: 13 },
			{ source: "USER_EXPLICIT", type: "USER_INPUT", step_index: 4, content: "重新开始" },
		];
		const pending = records.map((r) => JSON.stringify(r.step_index === 4 ? { ...r, content: "/compact" } : r));
		expect(deriveAntigravityCurrentContextSnapshotFromLines(pending, "fixture").planModeStillOpen).toBe(true);
		expect(
			deriveAntigravityCurrentContextSnapshotFromLines(
				records.map((x) => JSON.stringify(x)),
				"fixture",
			),
		).toMatchObject({
			contextInvalidated: true,
			currentContextTokens: null,
			latestCheckpointStepIndex: null,
			lastAssistantMessageTailExcerpt: null,
			recentlyCompactedWithoutNewTurn: false,
		});
	});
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
