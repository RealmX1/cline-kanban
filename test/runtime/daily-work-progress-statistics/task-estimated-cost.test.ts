import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { applyCommittedLedgerEventToDailyWorkProgressStatistics } from "../../../src/daily-work-progress-statistics/daily-work-progress-statistics-collector";
import { createEmptyDailyWorkProgressStatisticsStore } from "../../../src/daily-work-progress-statistics/daily-work-progress-statistics-store";
import {
	createDailyWorkProgressTokenUsageCollector,
	formatTokenUsageTaskKey,
} from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-collector";
import {
	type DailyWorkProgressTokenUsageDatabase,
	type DailyWorkProgressTokenUsageTaskSessionLifetimeRow,
	openDailyWorkProgressTokenUsageDatabase,
} from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-database";
import { createDailyWorkProgressTokenUsageTracker } from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-tracker";
import { buildTaskEstimatedCostSummaries } from "../../../src/daily-work-progress-statistics/task-estimated-cost-projection";

const createdDirectories: string[] = [];
const openedDatabases: DailyWorkProgressTokenUsageDatabase[] = [];

function createTempDirectory(): string {
	const dir = mkdtempSync(join(tmpdir(), "kanban-task-estimated-cost-"));
	createdDirectories.push(dir);
	return dir;
}

afterEach(() => {
	while (openedDatabases.length > 0) openedDatabases.pop()?.close();
	while (createdDirectories.length > 0) {
		const dir = createdDirectories.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("task session estimated cost (token-usage-v2)", () => {
	it("separates direct managed sessions from agent-spawned subagents across Claude, Codex, Antigravity and Kimi", async () => {
		const root = createTempDirectory();
		const now = Date.UTC(2026, 11, 15, 12, 0, 0);
		const taskCreatedAt = now - 5 * 3_600_000;

		// 1. Claude 主会话、内联分支、直属及 Workflow 目录下的子代理。
		const claudeMainPath = join(root, "claude-session.jsonl");
		const claudeSubagentDir = join(root, "claude-session", "subagents");
		mkdirSync(claudeSubagentDir, { recursive: true });
		writeFileSync(
			claudeMainPath,
			`${[
				// 2h ago: direct managed request (1M input @ $4 + 1M output @ $20 = $24)
				JSON.stringify({
					type: "assistant",
					timestamp: new Date(now - 2 * 3_600_000).toISOString(),
					message: {
						id: "msg-main-old",
						model: "claude-opus-5-5",
						usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
					},
				}),
				// 20m ago: direct managed request (500k input @ $4 + 250k output @ $20 = $7)
				JSON.stringify({
					type: "assistant",
					timestamp: new Date(now - 20 * 60_000).toISOString(),
					message: {
						id: "msg-main-recent",
						model: "claude-opus-5-5",
						usage: { input_tokens: 500_000, output_tokens: 250_000 },
					},
				}),
				// inline sidechain record must NOT leak into direct_managed_session
				JSON.stringify({
					type: "assistant",
					isSidechain: true,
					timestamp: new Date(now - 10 * 60_000).toISOString(),
					message: {
						id: "msg-inline-sidechain",
						model: "claude-opus-5-5",
						usage: { input_tokens: 2_000_000, output_tokens: 2_000_000 },
					},
				}),
			].join("\n")}\n`,
		);
		writeFileSync(
			join(claudeSubagentDir, "agent-helper.jsonl"),
			`${JSON.stringify({
				type: "assistant",
				timestamp: new Date(now - 15 * 60_000).toISOString(),
				message: {
					id: "msg-subagent-file",
					model: "claude-opus-5-6",
					usage: { input_tokens: 3_000_000, output_tokens: 3_000_000 },
				},
			})}\n`,
		);

		const workflowDir = join(claudeSubagentDir, "workflows", "wf_42");
		mkdirSync(workflowDir, { recursive: true });
		writeFileSync(
			join(workflowDir, "agent-nested.jsonl"),
			`${JSON.stringify({
				type: "assistant",
				timestamp: new Date(now - 35 * 60_000).toISOString(),
				message: {
					id: "msg-workflow",
					model: "claude-sonnet-5-6",
					usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
				},
			})}\n`,
		);
		// 2. Kimi collaborator side session on the SAME task (agents/main/wire.jsonl + agents/sub1/wire.jsonl)
		const kimiAgentsDir = join(root, "kimi-session", "agents");
		mkdirSync(join(kimiAgentsDir, "main"), { recursive: true });
		mkdirSync(join(kimiAgentsDir, "sub1"), { recursive: true });
		const kimiMainWirePath = join(kimiAgentsDir, "main", "wire.jsonl");
		writeFileSync(
			kimiMainWirePath,
			`${[
				// 30m ago: kimi-k3.1-pro ($2/MTok input + $10/MTok output) -> 1M input + 0.5M output = $7
				JSON.stringify({
					type: "usage.record",
					usageScope: "turn",
					time: now - 30 * 60_000,
					agentId: "main",
					model: "kimi-code/kimi-k3.1-pro",
					usage: { inputOther: 1_000_000, inputCacheCreation: 0, inputCacheRead: 0, output: 500_000 },
				}),
				// non-main agentId record inside main wire must be excluded from direct_managed_session
				JSON.stringify({
					type: "usage.record",
					usageScope: "turn",
					time: now - 25 * 60_000,
					agentId: "worker-x",
					model: "kimi-code/kimi-k3.1-pro",
					usage: { inputOther: 5_000_000, inputCacheCreation: 0, inputCacheRead: 0, output: 1_000_000 },
				}),
			].join("\n")}\n`,
		);
		writeFileSync(
			join(kimiAgentsDir, "sub1", "wire.jsonl"),
			`${JSON.stringify({
				type: "usage.record",
				usageScope: "turn",
				time: now - 15 * 60_000,
				agentId: "sub1",
				model: "kimi-code/kimi-k3.1-pro",
				usage: { inputOther: 4_000_000, inputCacheCreation: 0, inputCacheRead: 0, output: 1_000_000 },
			})}\n`,
		);

		// 3. Codex subscription rollout on a second task (gpt-6.1-sol: $2/MTok input, $0.1/MTok cacheRead, $10/MTok output)
		const codexRolloutPath = join(root, "codex-rollout.jsonl");
		writeFileSync(
			codexRolloutPath,
			`${[
				JSON.stringify({
					type: "session_meta",
					payload: { id: "codex-native-1", source: "cli" },
				}),
				JSON.stringify({
					type: "turn_context",
					payload: { model: "gpt-6.1-sol" },
				}),
				JSON.stringify({
					type: "event_msg",
					timestamp: new Date(now - 90 * 60_000).toISOString(),
					payload: {
						type: "token_count",
						rate_limits: { plan_type: "pro" },
						info: {
							total_token_usage: {
								input_tokens: 1_000_000,
								cached_input_tokens: 500_000,
								output_tokens: 100_000,
								reasoning_output_tokens: 0,
							},
							last_token_usage: {
								input_tokens: 1_000_000,
								cached_input_tokens: 500_000,
								output_tokens: 100_000,
								reasoning_output_tokens: 0,
							},
						},
					},
				}),
			].join("\n")}\n`,
		);

		const tracker = createDailyWorkProgressTokenUsageTracker({
			databasePath: join(root, "token-usage-v2.sqlite3"),
			disabled: false,
			now: () => now,
			runMeasured: (op) => op(),
			minimumRefreshIntervalMs: 0,
		});
		try {
			await tracker.refresh({
				sourcesByIdentityKey: {
					"ws1|claude|c1": {
						workspaceId: "ws1",
						taskId: "t1",
						taskIncarnationCreatedAtEpochMs: taskCreatedAt,
						taskTitle: "Task 1",
						kanbanConversationSessionId: "t1",
						sourceAgentId: "claude",
						nativeSessionId: "c1",
						transcriptPath: claudeMainPath,
					},
					"ws1|kimi|k1": {
						workspaceId: "ws1",
						taskId: "t1",
						taskIncarnationCreatedAtEpochMs: taskCreatedAt,
						taskTitle: "Task 1",
						kanbanConversationSessionId: "side-kimi-1",
						sourceAgentId: "kimi",
						nativeSessionId: "k1",
						transcriptPath: kimiMainWirePath,
					},
					"ws1|codex|x1": {
						workspaceId: "ws1",
						taskId: "t2",
						taskIncarnationCreatedAtEpochMs: taskCreatedAt,
						taskTitle: "Task 2",
						kanbanConversationSessionId: "t2",
						sourceAgentId: "codex",
						nativeSessionId: "codex-native-1",
						transcriptPath: codexRolloutPath,
					},
				},
				activeIdentityKeys: ["ws1|claude|c1"],
				nonDoneTaskIdentityKeys: ["ws1|claude|c1", "ws1|kimi|k1", "ws1|codex|x1"],
			});

			const context = {
				directManagedSessionsByTaskKey: {
					[formatTokenUsageTaskKey("ws1", "t1")]: [
						{
							conversationSessionId: "t1",
							role: "main" as const,
							agentId: "claude",
							hasVerifiedTranscript: true,
						},
						{
							conversationSessionId: "side-kimi-1",
							role: "task_collaborator" as const,
							agentId: "kimi",
							hasVerifiedTranscript: true,
						},
					],
					[formatTokenUsageTaskKey("ws1", "t2")]: [
						{ conversationSessionId: "t2", role: "main" as const, agentId: "codex", hasVerifiedTranscript: true },
					],
				},
				taskIncarnationCreatedAtByTaskKey: {
					[formatTokenUsageTaskKey("ws1", "t1")]: taskCreatedAt,
					[formatTokenUsageTaskKey("ws1", "t2")]: taskCreatedAt,
				},
			};

			// Detail for t1 (60m window):
			// Claude direct: $24 (2h ago) + $7 (20m ago) = $31 total, $7 recent
			// Kimi direct: $7 (30m ago) = $7 total, $7 recent
			// Combined t1 direct: $38 total, $14 recent (subagents & sidechains are reported separately, never mixed in)
			const t1Detail = tracker.getTaskEstimatedCostDetail(
				{ workspaceId: "ws1", taskId: "t1", recentWindowMinutes: 60 },
				context,
			);
			expect(t1Detail.status).toBe("ready");
			expect(t1Detail.summary?.totalEstimatedCostUsd).toBeCloseTo(38, 6);
			expect(t1Detail.summary?.recentWindowEstimatedCostUsd).toBeCloseTo(14, 6);
			expect(t1Detail.summary?.totalRequestCount).toBe(3);
			expect(t1Detail.summary?.recentWindowRequestCount).toBe(2);
			expect(t1Detail.summary?.costBoundKind).toBe("exact_catalog_estimate");
			expect(t1Detail.summary?.coverage.directManagedSessionCount).toBe(2);
			expect(t1Detail.summary?.coverage.coveredSessionCount).toBe(2);
			expect(t1Detail.summary?.sessions).toHaveLength(2);
			expect(t1Detail.summary?.sessions?.[0]?.role).toBe("main");
			expect(t1Detail.summary?.sessions?.[0]?.totalEstimatedCostUsd).toBeCloseTo(31, 6);
			expect(t1Detail.summary?.sessions?.[1]?.role).toBe("task_collaborator");
			expect(t1Detail.summary?.sessions?.[1]?.totalEstimatedCostUsd).toBeCloseTo(7, 6);

			// Agent-spawned subagents (all within 60m):
			// Claude: inline sidechain 2M+2M = $48, agent-helper 3M+3M = $72, nested Workflow 1M+1M = $12 -> $132, 3 requests
			// Kimi: worker-x 5M+1M = $20, sub1 4M+1M = $18 -> $38, 2 requests
			const t1Subagents = t1Detail.summary?.agentSpawnedSubagentUsage;
			expect(t1Subagents?.totalEstimatedCostUsd).toBeCloseTo(170, 6);
			expect(t1Subagents?.recentWindowEstimatedCostUsd).toBeCloseTo(170, 6);
			expect(t1Subagents?.totalRequestCount).toBe(5);
			expect(t1Subagents?.totalTokens).toBe(23_000_000);
			expect(t1Subagents?.unpricedTokens).toBe(0);
			expect(t1Subagents?.lastUsageObservedAtEpochMs).toBe(now - 10 * 60_000);
			expect(t1Detail.summary?.sessions?.[0]?.agentSpawnedSubagentUsage?.totalEstimatedCostUsd).toBeCloseTo(132, 6);
			expect(t1Detail.summary?.sessions?.[1]?.agentSpawnedSubagentUsage?.totalEstimatedCostUsd).toBeCloseTo(38, 6);

			// 卡片批量接口与详情口径一致
			const batchT1 = tracker
				.getTaskEstimatedCostBatch({ recentWindowMinutes: 60 }, ["ws1"], context)
				.items.find((item) => item.taskId === "t1");
			expect(batchT1?.totalEstimatedCostUsd).toBeCloseTo(38, 6);
			expect(batchT1?.agentSpawnedSubagentUsage).toEqual(t1Subagents);

			// Narrower 25m window for t1: excludes Kimi (30m ago), includes only Claude (20m ago = $7)
			const t1ShortWindow = tracker.getTaskEstimatedCostDetail(
				{ workspaceId: "ws1", taskId: "t1", recentWindowMinutes: 25 },
				context,
			);
			expect(t1ShortWindow.summary?.recentWindowEstimatedCostUsd).toBeCloseTo(7, 6);
			expect(t1ShortWindow.summary?.recentWindowRequestCount).toBe(1);
			// 12m window: only the inline sidechain (10m ago = $48) is recent on the subagent side
			const t1SubagentOnlyWindow = tracker.getTaskEstimatedCostDetail(
				{ workspaceId: "ws1", taskId: "t1", recentWindowMinutes: 12 },
				context,
			);
			expect(t1SubagentOnlyWindow.summary?.recentWindowEstimatedCostUsd).toBe(0);
			expect(t1SubagentOnlyWindow.summary?.agentSpawnedSubagentUsage?.recentWindowEstimatedCostUsd).toBeCloseTo(
				48,
				6,
			);

			// Codex task t2 (90m ago): 500k uncached input ($1 @ standard; wait: total prompt=1M > 272k -> longPrompt $4/MTok!)
			// Long prompt (>272k) for gpt-6.1-sol: 500k uncached * $4 = $2.00 + 500k cached * $0.20 = $0.10 + 100k output * $15 = $1.50 -> $3.60
			// Within 60m window: 0 requests -> recentWindowEstimatedCostUsd = 0 (not null!)
			const t2Detail = tracker.getTaskEstimatedCostDetail(
				{ workspaceId: "ws1", taskId: "t2", recentWindowMinutes: 60 },
				context,
			);
			expect(t2Detail.summary?.totalEstimatedCostUsd).toBeCloseTo(3.6, 6);
			expect(t2Detail.summary?.recentWindowEstimatedCostUsd).toBe(0);
			expect(t2Detail.summary?.recentWindowRequestCount).toBe(0);
			// 没有子代理时小计仍在场且为零值；缺失只留给旧版对端
			expect(t2Detail.summary?.agentSpawnedSubagentUsage).toEqual({
				totalEstimatedCostUsd: 0,
				recentWindowEstimatedCostUsd: 0,
				totalTokens: 0,
				recentWindowTokens: 0,
				unpricedTokens: 0,
				recentWindowUnpricedTokens: 0,
				totalRequestCount: 0,
				recentWindowRequestCount: 0,
				lastUsageObservedAtEpochMs: null,
				unpricedModelIds: [],
			});

			// Today's global daily-work-progress summary STILL counts the subagents (no regression to existing semantics)
			const dailySummary = tracker.getSummary({ workspaceId: "ws1", dateKey: "2026-12-15", timeZone: "UTC" }, 240, [
				"ws1",
			]);
			expect(dailySummary.today.estimatedCostUsd).toBeGreaterThan(38 + 3.6);
		} finally {
			tracker.close();
		}
	});

	it("prioritizes active and non-done tasks during bounded backfill and preserves lifetime totals across prune", async () => {
		const root = createTempDirectory();
		const now = Date.UTC(2026, 11, 15, 12, 0, 0);
		const db = openDailyWorkProgressTokenUsageDatabase(join(root, "token-usage-v2.sqlite3"));
		openedDatabases.push(db);

		// Commit an old request (500 days ago) directly and prune -> lifetime table must retain it!
		const ancientTime = now - 500 * 86_400_000;
		await db.commitFileIncrement({
			sourceFilePath: "/tmp/ancient.jsonl",
			expectedCursorJson: null,
			nextCursorJson: "{}",
			workspaceId: "ws1",
			taskId: "ancient-task",
			taskIncarnationCreatedAtEpochMs: ancientTime - 1_000,
			conversationSessionId: "ancient-task",
			attributionScope: "direct_managed_session",
			nowEpochMs: now,
			requests: [
				{
					dedupeKey: "claude:ancient-1",
					occurredAtEpochMs: ancientTime,
					providerId: "anthropic",
					planLabel: "",
					modelId: "claude-opus-5-5",
					speed: "standard",
					inferenceGeo: "",
					uncachedInputTokens: 1_000_000,
					cacheWrite5mInputTokens: 0,
					cacheWrite1hInputTokens: 0,
					cacheWriteUnspecifiedInputTokens: 0,
					cacheReadInputTokens: 0,
					outputTokens: 0,
					reasoningOutputTokens: 0,
				},
			],
		});
		await db.prune(now);
		const retainedLifetime = db.queryTaskSessionLifetimeAggregates({
			workspaceIds: ["ws1"],
			taskId: "ancient-task",
			attributionScope: "direct_managed_session",
		});
		expect(retainedLifetime).toHaveLength(1);
		expect(retainedLifetime[0]?.uncachedInputTokens).toBe(1_000_000);

		// Verify prioritized backfill: non-done task gets read before done task under tight byte budget
		const donePath = join(root, "a-done.jsonl");
		const nonDonePath = join(root, "z-nondone.jsonl");
		const line = JSON.stringify({
			type: "assistant",
			timestamp: new Date(now - 5 * 60_000).toISOString(),
			message: {
				id: "msg-1",
				model: "claude-opus-5-5",
				usage: { input_tokens: 1000, output_tokens: 500 },
			},
		});
		writeFileSync(donePath, `${line}\n`);
		writeFileSync(nonDonePath, `${line.replace("msg-1", "msg-2")}\n`);

		const collector = createDailyWorkProgressTokenUsageCollector({
			database: db,
			now: () => now,
			// Tight budget: exactly 1 line so the first prioritized file exhausts the round budget.
			maximumBytesPerRound: Buffer.byteLength(line),
		});
		const round1 = await collector({
			sourcesByIdentityKey: {
				"a-done": {
					workspaceId: "ws1",
					taskId: "done-card",
					taskIncarnationCreatedAtEpochMs: now - 3_600_000,
					taskTitle: "Done Card",
					kanbanConversationSessionId: "done-card",
					sourceAgentId: "claude",
					nativeSessionId: "done-s",
					transcriptPath: donePath,
				},
				"z-nondone": {
					workspaceId: "ws1",
					taskId: "active-card",
					taskIncarnationCreatedAtEpochMs: now - 3_600_000,
					taskTitle: "Active Card",
					kanbanConversationSessionId: "active-card",
					sourceAgentId: "claude",
					nativeSessionId: "nondone-s",
					transcriptPath: nonDonePath,
				},
			},
			activeIdentityKeys: [],
			nonDoneTaskIdentityKeys: ["z-nondone"],
		});
		// Non-done card should already be complete while done card remains pending backfill!
		expect(round1.pendingBackfillTaskKeys?.has(formatTokenUsageTaskKey("ws1", "active-card"))).toBe(false);
		expect(round1.pendingBackfillTaskKeys?.has(formatTokenUsageTaskKey("ws1", "done-card"))).toBe(true);
	});

	it("marks unpriced aliases as lower_bound_with_unpriced_usage or unavailable", async () => {
		const root = createTempDirectory();
		const now = Date.UTC(2026, 11, 15, 12, 0, 0);
		const kimiWire = join(root, "agents", "main", "wire.jsonl");
		mkdirSync(join(root, "agents", "main"), { recursive: true });
		writeFileSync(
			kimiWire,
			`${[
				JSON.stringify({
					type: "usage.record",
					usageScope: "turn",
					time: now - 10 * 60_000,
					agentId: "main",
					model: "kimi-code/kimi-for-coding",
					usage: { inputOther: 500_000, inputCacheCreation: 0, inputCacheRead: 0, output: 100_000 },
				}),
				JSON.stringify({
					type: "usage.record",
					usageScope: "turn",
					time: now - 5 * 60_000,
					agentId: "main",
					model: "kimi-code/kimi-k3.1-pro",
					usage: { inputOther: 500_000, inputCacheCreation: 0, inputCacheRead: 0, output: 0 },
				}),
				JSON.stringify({
					type: "usage.record",
					usageScope: "turn",
					time: now - 5 * 60_000,
					agentId: "worker-unpriced",
					model: "kimi-code/kimi-for-coding",
					usage: { inputOther: 40_000, inputCacheCreation: 0, inputCacheRead: 0, output: 2_000 },
				}),
			].join("\n")}\n`,
		);

		const tracker = createDailyWorkProgressTokenUsageTracker({
			databasePath: join(root, "token-usage-v2.sqlite3"),
			disabled: false,
			now: () => now,
			runMeasured: (op) => op(),
			minimumRefreshIntervalMs: 0,
		});
		try {
			await tracker.refresh({
				sourcesByIdentityKey: {
					"ws1|kimi|k-mixed": {
						workspaceId: "ws1",
						taskId: "t-mixed",
						taskIncarnationCreatedAtEpochMs: now - 3_600_000,
						taskTitle: "Mixed",
						kanbanConversationSessionId: "t-mixed",
						sourceAgentId: "kimi",
						nativeSessionId: "k-mixed",
						transcriptPath: kimiWire,
					},
				},
				activeIdentityKeys: ["ws1|kimi|k-mixed"],
			});
			const detail = tracker.getTaskEstimatedCostDetail(
				{ workspaceId: "ws1", taskId: "t-mixed", recentWindowMinutes: 60 },
				{ directManagedSessionsByTaskKey: {}, taskIncarnationCreatedAtByTaskKey: {} },
			);
			expect(detail.summary?.costBoundKind).toBe("lower_bound_with_unpriced_usage");
			expect(detail.summary?.totalEstimatedCostUsd).toBeCloseTo(1.0, 6);
			expect(detail.summary?.coverage.unpricedTokens).toBe(600_000);
			expect(detail.summary?.coverage.unpricedModelIds).toEqual(["kimi-for-coding"]);
			// 子代理全部未定价：费用为 null 而不是 0，未定价 token 不混入直接会话
			expect(detail.summary?.agentSpawnedSubagentUsage).toMatchObject({
				totalEstimatedCostUsd: null,
				recentWindowEstimatedCostUsd: null,
				unpricedTokens: 42_000,
				recentWindowUnpricedTokens: 42_000,
				totalRequestCount: 1,
				unpricedModelIds: ["kimi-for-coding"],
			});
		} finally {
			tracker.close();
		}
	});

	it("RVF regressions: captures >400d lifetime usage via collector, preserves ledger sideSessionCreatedAt, enforces Kimi main agentId, guards recent window bounds, rebinds moved workspaces, and reports accurate missing coverage", async () => {
		const root = createTempDirectory();
		const now = Date.UTC(2026, 11, 15, 12, 0, 0);
		const ancientTaskCreatedAt = now - 520 * 86_400_000;

		// F1: 500d ago ($24) + 10m ago ($24) collected via real collector -> $48 total, $24 recent
		const longLivedPath = join(root, "long-lived-claude.jsonl");
		writeFileSync(
			longLivedPath,
			`${[
				JSON.stringify({
					type: "assistant",
					timestamp: new Date(now - 500 * 86_400_000).toISOString(),
					message: {
						id: "msg-500d",
						model: "claude-opus-5-5",
						usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
					},
				}),
				// F7: 60m30s ago (outside 60m) + 1 day in the future (clock skew) must both be excluded from 60m recent window
				JSON.stringify({
					type: "assistant",
					timestamp: new Date(now - 60 * 60_000 - 30_000).toISOString(),
					message: {
						id: "msg-just-outside-60m",
						model: "claude-opus-5-5",
						usage: { input_tokens: 1_000_000, output_tokens: 0 },
					},
				}),
				JSON.stringify({
					type: "assistant",
					timestamp: new Date(now + 86_400_000).toISOString(),
					message: {
						id: "msg-future-skew",
						model: "claude-opus-5-5",
						usage: { input_tokens: 1_000_000, output_tokens: 0 },
					},
				}),
				JSON.stringify({
					type: "assistant",
					timestamp: new Date(now - 10 * 60_000).toISOString(),
					message: {
						id: "msg-10m",
						model: "claude-opus-5-5",
						usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
					},
				}),
			].join("\n")}\n`,
		);

		// F8: Kimi wire record missing agentId must be excluded from direct_managed_session
		const kimiWirePath = join(root, "kimi-missing-agent", "agents", "main", "wire.jsonl");
		mkdirSync(join(root, "kimi-missing-agent", "agents", "main"), { recursive: true });
		writeFileSync(
			kimiWirePath,
			`${JSON.stringify({
				type: "usage.record",
				usageScope: "turn",
				time: now - 5 * 60_000,
				model: "kimi-code/kimi-k3.1-pro",
				usage: { inputOther: 1_000_000, inputCacheCreation: 0, inputCacheRead: 0, output: 500_000 },
			})}\n`,
		);

		const tracker = createDailyWorkProgressTokenUsageTracker({
			databasePath: join(root, "token-usage-v2.sqlite3"),
			disabled: false,
			now: () => now,
			runMeasured: (op) => op(),
			minimumRefreshIntervalMs: 0,
		});
		try {
			const missingSidePath = join(root, "missing-side.jsonl");
			await tracker.refresh({
				sourcesByIdentityKey: {
					"ws-old|claude|long": {
						workspaceId: "ws-old",
						taskId: "t-long",
						taskIncarnationCreatedAtEpochMs: ancientTaskCreatedAt,
						taskTitle: "Long Task",
						kanbanConversationSessionId: "t-long",
						sourceAgentId: "claude",
						nativeSessionId: "long",
						transcriptPath: longLivedPath,
					},
					"ws-old|claude|missing-side": {
						workspaceId: "ws-old",
						taskId: "t-long",
						taskIncarnationCreatedAtEpochMs: ancientTaskCreatedAt,
						taskTitle: "Long Task",
						kanbanConversationSessionId: "side-missing",
						sourceAgentId: "claude",
						nativeSessionId: "missing-side",
						transcriptPath: missingSidePath,
					},
					"ws-old|kimi|missing-agent-id": {
						workspaceId: "ws-old",
						taskId: "t-kimi",
						taskIncarnationCreatedAtEpochMs: now - 3_600_000,
						taskTitle: "Kimi Task",
						kanbanConversationSessionId: "t-kimi",
						sourceAgentId: "kimi",
						nativeSessionId: "missing-agent-id",
						transcriptPath: kimiWirePath,
					},
				},
				activeIdentityKeys: ["ws-old|claude|long", "ws-old|claude|missing-side", "ws-old|kimi|missing-agent-id"],
			});

			const oldContext = {
				directManagedSessionsByTaskKey: {
					[formatTokenUsageTaskKey("ws-old", "t-long")]: [
						{
							conversationSessionId: "t-long",
							role: "main" as const,
							agentId: "claude",
							hasVerifiedTranscript: true,
						},
						{
							conversationSessionId: "side-missing",
							role: "task_collaborator" as const,
							agentId: "claude",
							hasVerifiedTranscript: true,
						},
					],
				},
				taskIncarnationCreatedAtByTaskKey: {
					[formatTokenUsageTaskKey("ws-old", "t-long")]: ancientTaskCreatedAt,
					[formatTokenUsageTaskKey("ws-old", "t-kimi")]: now - 3_600_000,
				},
			};

			const detail = tracker.getTaskEstimatedCostDetail(
				{ workspaceId: "ws-old", taskId: "t-long", recentWindowMinutes: 60 },
				oldContext,
			);
			// F1: 500d ($24) + 60m30s ($4) + future ($4) + 10m ($24) = $56 lifetime!
			expect(detail.summary?.totalEstimatedCostUsd).toBeCloseTo(56, 6);
			// F7: Only 10m ($24) inside recent 60m window (60m30s & future excluded!)
			expect(detail.summary?.recentWindowEstimatedCostUsd).toBeCloseTo(24, 6);
			expect(detail.summary?.recentWindowRequestCount).toBe(1);
			// F4: Missing side transcript must NOT be counted as covered
			expect(detail.summary?.coverage.directManagedSessionCount).toBe(2);
			expect(detail.summary?.coverage.coveredSessionCount).toBe(1);
			expect(detail.summary?.coverage.missingTranscriptSessionCount).toBe(1);

			// F8: Kimi missing agentId record excluded from direct managed task cost
			const kimiDetail = tracker.getTaskEstimatedCostDetail(
				{ workspaceId: "ws-old", taskId: "t-kimi", recentWindowMinutes: 60 },
				oldContext,
			);
			expect(kimiDetail.summary?.totalRequestCount).toBe(0);
			expect(kimiDetail.summary?.totalEstimatedCostUsd).toBeNull();
			// 该记录归入子代理小计，且只有子代理用量的会话不抬高会话数与覆盖数
			expect(kimiDetail.summary?.agentSpawnedSubagentUsage?.totalEstimatedCostUsd).toBeCloseTo(7, 6);
			expect(kimiDetail.summary?.coverage.directManagedSessionCount).toBe(0);
			expect(kimiDetail.summary?.coverage.coveredSessionCount).toBe(0);

			// F11: Duplicate project consolidation moves task to ws-new with same physical transcript file
			await tracker.refresh({
				sourcesByIdentityKey: {
					"ws-new|claude|long": {
						workspaceId: "ws-new",
						taskId: "t-long",
						taskIncarnationCreatedAtEpochMs: ancientTaskCreatedAt,
						taskTitle: "Long Task",
						kanbanConversationSessionId: "t-long",
						sourceAgentId: "claude",
						nativeSessionId: "long",
						transcriptPath: longLivedPath,
					},
				},
				activeIdentityKeys: ["ws-new|claude|long"],
			});
			const movedDetail = tracker.getTaskEstimatedCostDetail(
				{ workspaceId: "ws-new", taskId: "t-long", recentWindowMinutes: 60 },
				{
					directManagedSessionsByTaskKey: {},
					taskIncarnationCreatedAtByTaskKey: {
						[formatTokenUsageTaskKey("ws-new", "t-long")]: ancientTaskCreatedAt,
					},
				},
			);
			expect(movedDetail.summary?.totalEstimatedCostUsd).toBeCloseTo(56, 6);
		} finally {
			tracker.close();
		}

		// F2: Ledger event recovery extracts sideSessionCreatedAt for fork side sessions
		const storeState = createEmptyDailyWorkProgressStatisticsStore(now);
		const ledgerSideCreatedAt: Record<string, number> = {};
		storeState.tasksByWorkspaceAndTaskKey[JSON.stringify(["ws1", "t-fork"])] = {
			workspaceId: "ws1",
			taskId: "t-fork",
			taskIncarnationCreatedAtEpochMs: now - 3_600_000,
			taskTitle: "Forked",
		};
		applyCommittedLedgerEventToDailyWorkProgressStatistics(
			storeState,
			{
				globalCommittedEventSequence: 1,
				eventId: "ev-1",
				eventFamily: "agent_conversation_session_identity_event",
				eventKind: "agent_conversation_session_identity_recorded",
				occurredAt: now - 1_800_000,
				subjectWorkspaceId: "ws1",
				subjectTaskId: "side-fork-1",
				eventPayload: {
					conversationSessionIdentityKey: {
						conversationSessionHostKanbanAgentId: "claude",
						nativeConversationSessionId: "native-side-1",
					},
					taskConversationSessionMetadata: {
						workspaceTaskId: "t-fork",
						sideSessionCreatedAt: now - 1_800_000,
					},
					agentNativeConversationSessionTranscriptPath: "/tmp/side-fork.jsonl",
				},
			} as never,
			ledgerSideCreatedAt,
		);
		expect(ledgerSideCreatedAt[JSON.stringify(["ws1", "claude", "native-side-1"])]).toBe(now - 1_800_000);
	});

	it("fix-review regressions: upgrades legacy v2 cursor table, keeps rotation fair past 8th source, blocks reverse workspace rebind, deduplicates across 400d boundary, and persists sideSessionCreatedAt across restarts", async () => {
		const root = createTempDirectory();
		const now = Date.UTC(2026, 11, 15, 12, 0, 0);

		// R1: Pre-existing v2 database without last_workspace_id / last_task_id columns upgrades cleanly on open
		const legacyDbPath = join(root, "legacy-v2.sqlite3");
		const seedDb = new Database(legacyDbPath);
		seedDb.exec(`
			CREATE TABLE source_file_cursors (
				source_file_path TEXT PRIMARY KEY,
				cursor_json TEXT NOT NULL,
				updated_at_epoch_ms INTEGER NOT NULL
			) WITHOUT ROWID;
		`);
		seedDb.close();
		const upgradedDb = openDailyWorkProgressTokenUsageDatabase(legacyDbPath);
		openedDatabases.push(upgradedDb);
		expect(upgradedDb.readCursorJson("/non-existent")).toBeNull();

		// R5: Same request replayed past 400-day boundary must not double-count into task_session_lifetime_buckets
		const request = {
			dedupeKey: "claude:boundary-msg-1",
			occurredAtEpochMs: now - 399 * 86_400_000,
			providerId: "anthropic",
			planLabel: "",
			modelId: "claude-opus-5-5",
			speed: "standard",
			inferenceGeo: "",
			uncachedInputTokens: 1_000_000,
			cacheWrite5mInputTokens: 0,
			cacheWrite1hInputTokens: 0,
			cacheWriteUnspecifiedInputTokens: 0,
			cacheReadInputTokens: 0,
			outputTokens: 0,
			reasoningOutputTokens: 0,
		};
		await upgradedDb.commitFileIncrement({
			sourceFilePath: "/tmp/file-a.jsonl",
			expectedCursorJson: null,
			nextCursorJson: "{}",
			workspaceId: "ws1",
			taskId: "t-boundary",
			taskIncarnationCreatedAtEpochMs: now - 450 * 86_400_000,
			conversationSessionId: "t-boundary",
			attributionScope: "direct_managed_session",
			requests: [request],
			nowEpochMs: now,
		});
		// 5 days later (now request is >400 days old) replayed from a forked copy -> must NOT increment lifetime count!
		await upgradedDb.commitFileIncrement({
			sourceFilePath: "/tmp/file-b.jsonl",
			expectedCursorJson: null,
			nextCursorJson: "{}",
			workspaceId: "ws1",
			taskId: "t-boundary",
			taskIncarnationCreatedAtEpochMs: now - 450 * 86_400_000,
			conversationSessionId: "t-boundary",
			attributionScope: "direct_managed_session",
			requests: [request],
			nowEpochMs: now + 5 * 86_400_000,
		});
		const lifetimeRows = upgradedDb.queryTaskSessionLifetimeAggregates({
			workspaceIds: ["ws1"],
			taskId: "t-boundary",
			attributionScope: "direct_managed_session",
		});
		expect(lifetimeRows).toHaveLength(1);
		expect(lifetimeRows[0]?.requestCount).toBe(1);

		// R6: Side session origin bounds persist across restarts in SQLite
		await upgradedDb.syncSideSessionOriginBounds({ "ws1|claude|s-fork": now - 10_000 });
		const persistedBounds = await upgradedDb.syncSideSessionOriginBounds({});
		expect(persistedBounds["ws1|claude|s-fork"]).toBe(now - 10_000);

		// R2: Rotation reaches the 9th source after it recovers from missing state
		const rotationDb = openDailyWorkProgressTokenUsageDatabase(join(root, "rotation.sqlite3"));
		openedDatabases.push(rotationDb);
		const sources: Record<
			string,
			Parameters<ReturnType<typeof createDailyWorkProgressTokenUsageCollector>>[0]["sourcesByIdentityKey"][string]
		> = {};
		const ninthPath = join(root, "s-09.jsonl");
		for (let i = 1; i <= 9; i++) {
			const filePath = i === 9 ? ninthPath : join(root, `s-0${i}.jsonl`);
			if (i < 9) writeFileSync(filePath, "");
			sources[`key-0${i}`] = {
				workspaceId: "ws1",
				taskId: `t-${i}`,
				taskIncarnationCreatedAtEpochMs: now - 3_600_000,
				taskTitle: `T${i}`,
				kanbanConversationSessionId: `t-${i}`,
				sourceAgentId: "claude",
				nativeSessionId: `n-${i}`,
				transcriptPath: filePath,
			};
		}
		const collector = createDailyWorkProgressTokenUsageCollector({ database: rotationDb, now: () => now });
		await collector({ sourcesByIdentityKey: sources, activeIdentityKeys: [] });
		// Now the 9th missing file appears with a real request
		writeFileSync(
			ninthPath,
			`${JSON.stringify({
				type: "assistant",
				timestamp: new Date(now - 60_000).toISOString(),
				message: {
					id: "msg-9th-recovered",
					model: "claude-opus-5-5",
					usage: { input_tokens: 1_000_000, output_tokens: 0 },
				},
			})}\n`,
		);
		let recovered = false;
		for (let round = 0; round < 5; round++) {
			const res = await collector({ sourcesByIdentityKey: sources, activeIdentityKeys: [] });
			if (res.insertedRequestCount > 0) {
				recovered = true;
				break;
			}
		}
		expect(recovered).toBe(true);

		// R3: Old workspace source cannot reverse-rebind a consolidated task back from ws-new to ws-old
		const movedFilePath = join(root, "moved-task.jsonl");
		writeFileSync(
			movedFilePath,
			`${JSON.stringify({
				type: "assistant",
				timestamp: new Date(now - 60_000).toISOString(),
				message: {
					id: "msg-moved-1",
					model: "claude-opus-5-5",
					usage: { input_tokens: 1_000_000, output_tokens: 0 },
				},
			})}\n`,
		);
		const moveDb = openDailyWorkProgressTokenUsageDatabase(join(root, "move.sqlite3"));
		openedDatabases.push(moveDb);
		const moveCollector = createDailyWorkProgressTokenUsageCollector({ database: moveDb, now: () => now });
		const taskCreated = now - 3_600_000;
		// First observed under ws-old
		await moveCollector({
			sourcesByIdentityKey: {
				"a-old": {
					workspaceId: "ws-old",
					taskId: "t-move",
					taskIncarnationCreatedAtEpochMs: taskCreated,
					taskTitle: "Moved",
					kanbanConversationSessionId: "t-move",
					sourceAgentId: "claude",
					nativeSessionId: "n-move",
					transcriptPath: movedFilePath,
				},
			},
			activeIdentityKeys: ["a-old"],
			currentBoardTaskIncarnationCreatedAtByTaskKey: {
				[formatTokenUsageTaskKey("ws-old", "t-move")]: taskCreated,
			},
		});
		// Consolidated to ws-new, while stale ws-old source still lingers in inventory
		await moveCollector({
			sourcesByIdentityKey: {
				"a-new": {
					workspaceId: "ws-new",
					taskId: "t-move",
					taskIncarnationCreatedAtEpochMs: taskCreated,
					taskTitle: "Moved",
					kanbanConversationSessionId: "t-move",
					sourceAgentId: "claude",
					nativeSessionId: "n-move",
					transcriptPath: movedFilePath,
				},
				"z-stale-old": {
					workspaceId: "ws-old",
					taskId: "t-move",
					taskIncarnationCreatedAtEpochMs: taskCreated,
					taskTitle: "Moved",
					kanbanConversationSessionId: "t-move",
					sourceAgentId: "claude",
					nativeSessionId: "n-move",
					transcriptPath: movedFilePath,
				},
			},
			activeIdentityKeys: ["a-new", "z-stale-old"],
			currentBoardTaskIncarnationCreatedAtByTaskKey: {
				[formatTokenUsageTaskKey("ws-new", "t-move")]: taskCreated,
			},
		});
		expect(
			moveDb.queryTaskSessionLifetimeAggregates({
				workspaceIds: ["ws-new"],
				taskId: "t-move",
				attributionScope: "direct_managed_session",
			}),
		).toHaveLength(1);
		expect(
			moveDb.queryTaskSessionLifetimeAggregates({
				workspaceIds: ["ws-old"],
				taskId: "t-move",
				attributionScope: "direct_managed_session",
			}),
		).toHaveLength(0);
	});

	it("Codex gpt-6.3-astra 与 gpt-6.2-sol ultrafast 历史用量在投影读取时正确计价（非未定价）", () => {
		const summaries = buildTaskEstimatedCostSummaries({
			lifetimeRows: [
				{
					workspaceId: "ws-codex",
					taskId: "8920a",
					taskIncarnationCreatedAtEpochMs: 100_000,
					conversationSessionId: "8920a",
					attributionScope: "direct_managed_session",
					providerId: "openai",
					planLabel: "pro",
					modelId: "gpt-6.3-astra",
					speed: "standard",
					inferenceGeo: "",
					promptSizeClass: "up_to_272k",
					uncachedInputTokens: 1_000_000,
					cacheWrite5mInputTokens: 0,
					cacheWrite1hInputTokens: 0,
					cacheWriteUnspecifiedInputTokens: 0,
					cacheReadInputTokens: 1_000_000,
					outputTokens: 1_000_000,
					reasoningOutputTokens: 0,
					requestCount: 10,
					lastOccurredAtEpochMs: 200_000,
				},
				{
					workspaceId: "ws-codex",
					taskId: "8920a",
					taskIncarnationCreatedAtEpochMs: 100_000,
					conversationSessionId: "8920a",
					attributionScope: "direct_managed_session",
					providerId: "openai",
					planLabel: "pro",
					modelId: "gpt-6.2-sol",
					speed: "ultrafast",
					inferenceGeo: "",
					promptSizeClass: "up_to_272k",
					uncachedInputTokens: 1_000_000,
					cacheWrite5mInputTokens: 0,
					cacheWrite1hInputTokens: 0,
					cacheWriteUnspecifiedInputTokens: 0,
					cacheReadInputTokens: 0,
					outputTokens: 1_000_000,
					reasoningOutputTokens: 0,
					requestCount: 2,
					lastOccurredAtEpochMs: 205_000,
				},
			],
			recentMinuteRows: [],
			nowEpochMs: 210_000,
			recentWindowMinutes: 60,
			directManagedSessionsByTaskKey: {
				[formatTokenUsageTaskKey("ws-codex", "8920a")]: [
					{ conversationSessionId: "8920a", role: "main", agentId: "codex", hasVerifiedTranscript: true },
				],
			},
			taskIncarnationCreatedAtByTaskKey: { [formatTokenUsageTaskKey("ws-codex", "8920a")]: 100_000 },
			coverageSignalByTaskKey: () => ({
				unsupportedAgentIds: [],
				missingTranscriptSessionCount: 0,
				unreadableTranscriptSessionCount: 0,
				oversizedLinesSkipped: 0,
				isBackfillPending: false,
			}),
			includeSessionBreakdown: true,
		});
		expect(summaries).toHaveLength(1);
		expect(summaries[0]?.costBoundKind).toBe("exact_catalog_estimate");
		expect(summaries[0]?.coverage.unpricedModelIds).toEqual([]);
		expect(summaries[0]?.coverage.unpricedTokens).toBe(0);
		// gpt-6.3-astra (8 + 0.4 + 40) + gpt-6.2-sol ultrafast 3x ((2 + 10) * 3) = 48.4 + 36 = 84.4
		expect(summaries[0]?.totalEstimatedCostUsd).toBeCloseTo(84.4);
	});

	it("orders session breakdowns by the combined cost and skips rows whose attribution scope is unknown", () => {
		const row: DailyWorkProgressTokenUsageTaskSessionLifetimeRow = {
			workspaceId: "ws1",
			taskId: "t1",
			taskIncarnationCreatedAtEpochMs: 100_000,
			conversationSessionId: "side-direct",
			attributionScope: "direct_managed_session",
			providerId: "anthropic",
			planLabel: "",
			modelId: "claude-opus-5-5",
			speed: "standard",
			inferenceGeo: "",
			promptSizeClass: "up_to_272k",
			uncachedInputTokens: 1_000_000,
			cacheWrite5mInputTokens: 0,
			cacheWrite1hInputTokens: 0,
			cacheWriteUnspecifiedInputTokens: 0,
			cacheReadInputTokens: 0,
			outputTokens: 0,
			reasoningOutputTokens: 0,
			requestCount: 1,
			lastOccurredAtEpochMs: 200_000,
		};
		const [summary] = buildTaskEstimatedCostSummaries({
			lifetimeRows: [
				{ ...row, uncachedInputTokens: 2_000_000 },
				{ ...row, conversationSessionId: "side-subagents" },
				{
					...row,
					conversationSessionId: "side-subagents",
					attributionScope: "agent_spawned_subagent",
					outputTokens: 1_000_000,
				},
				// 较新版本的运行时写入了本版本不认识的归属
				{
					...row,
					conversationSessionId: "side-future",
					attributionScope: "future_scope" as "direct_managed_session",
				},
			],
			recentMinuteRows: [
				{ ...row, bucketStartEpochMs: 180_000, attributionScope: "future_scope" as "direct_managed_session" },
			],
			nowEpochMs: 210_000,
			recentWindowMinutes: 60,
			directManagedSessionsByTaskKey: {},
			taskIncarnationCreatedAtByTaskKey: {},
			coverageSignalByTaskKey: () => ({
				unsupportedAgentIds: [],
				missingTranscriptSessionCount: 0,
				unreadableTranscriptSessionCount: 0,
				oversizedLinesSkipped: 0,
				isBackfillPending: false,
			}),
			includeSessionBreakdown: true,
		});
		// side-direct 直接 $8；side-subagents 直接 $4 + 子代理 $24 = $28，应排在前面
		expect(summary?.sessions?.map((session) => session.conversationSessionId)).toEqual([
			"side-subagents",
			"side-direct",
		]);
		expect(summary?.totalEstimatedCostUsd).toBeCloseTo(12, 6);
		expect(summary?.agentSpawnedSubagentUsage?.totalEstimatedCostUsd).toBeCloseTo(24, 6);
		expect(summary?.coverage.directManagedSessionCount).toBe(2);
		expect(summary?.recentWindowRequestCount).toBe(0);
		expect(summary?.agentSpawnedSubagentUsage?.recentWindowEstimatedCostUsd).toBe(0);
	});

	it("treats recent subagent cost as unknown when its whole history is unpriced, like direct sessions", () => {
		const unpricedRow: DailyWorkProgressTokenUsageTaskSessionLifetimeRow = {
			workspaceId: "ws1",
			taskId: "t1",
			taskIncarnationCreatedAtEpochMs: 100_000,
			conversationSessionId: "t1",
			attributionScope: "direct_managed_session",
			providerId: "kimi-code",
			planLabel: "",
			modelId: "kimi-for-coding",
			speed: "standard",
			inferenceGeo: "",
			promptSizeClass: "up_to_272k",
			uncachedInputTokens: 1_000,
			cacheWrite5mInputTokens: 0,
			cacheWrite1hInputTokens: 0,
			cacheWriteUnspecifiedInputTokens: 0,
			cacheReadInputTokens: 0,
			outputTokens: 0,
			reasoningOutputTokens: 0,
			requestCount: 1,
			lastOccurredAtEpochMs: 200_000,
		};
		const [summary] = buildTaskEstimatedCostSummaries({
			lifetimeRows: [unpricedRow, { ...unpricedRow, attributionScope: "agent_spawned_subagent" }],
			recentMinuteRows: [],
			nowEpochMs: 210_000,
			recentWindowMinutes: 60,
			directManagedSessionsByTaskKey: {},
			taskIncarnationCreatedAtByTaskKey: {},
			coverageSignalByTaskKey: () => ({
				unsupportedAgentIds: [],
				missingTranscriptSessionCount: 0,
				unreadableTranscriptSessionCount: 0,
				oversizedLinesSkipped: 0,
				isBackfillPending: false,
			}),
			includeSessionBreakdown: false,
		});
		expect(summary?.recentWindowEstimatedCostUsd).toBeNull();
		expect(summary?.agentSpawnedSubagentUsage?.totalEstimatedCostUsd).toBeNull();
		expect(summary?.agentSpawnedSubagentUsage?.recentWindowEstimatedCostUsd).toBeNull();
	});
});
