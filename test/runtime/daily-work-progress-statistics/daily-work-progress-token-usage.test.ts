import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DailyWorkProgressNativeSource } from "../../../src/daily-work-progress-statistics/daily-work-progress-statistics-store";
import { createDailyWorkProgressTokenUsageCollector } from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-collector";
import {
	type DailyWorkProgressTokenUsageDatabase,
	type DailyWorkProgressTokenUsageRequest,
	openDailyWorkProgressTokenUsageDatabase,
} from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-database";
import {
	estimateDailyWorkProgressTokenUsageCostUsd,
	readDailyWorkProgressTokenUsageProviderDisplayName,
} from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-pricing";
import { buildDailyWorkProgressTokenUsageSummary } from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-projection";
import { createDailyWorkProgressTokenUsageTracker } from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-tracker";
import {
	createEmptyDailyWorkProgressTokenUsageFileCursor,
	dailyWorkProgressTokenUsageFileCursorSchema,
	readDailyWorkProgressTokenUsageTranscriptFileIncrement,
} from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-transcript-reader";

const directories: string[] = [];
const databases: DailyWorkProgressTokenUsageDatabase[] = [];
afterEach(async () => {
	for (const database of databases.splice(0)) database.close();
	await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function createDirectory(prefix: string) {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	directories.push(directory);
	return directory;
}
function openDatabase(directory: string) {
	const database = openDailyWorkProgressTokenUsageDatabase(join(directory, "token-usage.sqlite3"));
	databases.push(database);
	return database;
}
const now = Date.parse("2026-10-23T12:00:00Z");
const iso = (epochMs: number) => new Date(epochMs).toISOString();
const jsonl = (...records: unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join("");
function claudeAssistantLine(
	messageId: string,
	timestamp: number,
	usage: Record<string, unknown>,
	model = "claude-opus-5-5",
	extra: Record<string, unknown> = {},
) {
	return {
		type: "assistant",
		timestamp: iso(timestamp),
		...extra,
		message: { id: messageId, model, role: "assistant", content: [{ type: "text", text: "…" }], usage },
	};
}
const claudeUsage = (
	input: number,
	write1h: number,
	read: number,
	output: number,
	extra: Record<string, unknown> = {},
) => ({
	input_tokens: input,
	cache_creation_input_tokens: write1h,
	cache_read_input_tokens: read,
	output_tokens: output,
	cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: write1h },
	service_tier: "standard",
	inference_geo: "global",
	speed: "standard",
	...extra,
});
function source(overrides: Partial<DailyWorkProgressNativeSource>): DailyWorkProgressNativeSource {
	return {
		workspaceId: "project",
		taskId: "task",
		taskIncarnationCreatedAtEpochMs: now - 86_400_000,
		taskTitle: "任务",
		sourceAgentId: "claude",
		nativeSessionId: "native",
		transcriptPath: "/nonexistent.jsonl",
		...overrides,
	};
}

describe("token 转录读取", () => {
	it("Claude：同一 message 的多行只产生同一去重键，跳过 synthetic 与早于建卡的记录；长过读取窗口的带用量行照常计入", async () => {
		const directory = await createDirectory("token-usage-claude-reader-");
		const path = join(directory, "session.jsonl");
		const usage = claudeUsage(2, 1000, 5000, 300, { output_tokens_details: { thinking_tokens: 120 } });
		await writeFile(
			path,
			jsonl(
				claudeAssistantLine("msg_old", now - 3 * 86_400_000, usage),
				claudeAssistantLine("msg_a", now, usage),
				claudeAssistantLine("msg_a", now, usage),
				{ type: "user", timestamp: iso(now), message: { content: "x".repeat(100 * 1024) } },
				claudeAssistantLine("msg_big", now, { ...usage, padding: "y".repeat(100 * 1024) }),
				claudeAssistantLine("msg_synthetic", now, claudeUsage(0, 0, 0, 0), "<synthetic>"),
				claudeAssistantLine(
					"msg_b",
					now + 1000,
					claudeUsage(10, 0, 0, 5, { cache_creation: undefined, cache_creation_input_tokens: 7 }),
				),
			),
		);
		let cursor = createEmptyDailyWorkProgressTokenUsageFileCursor();
		const requests: DailyWorkProgressTokenUsageRequest[] = [];
		for (let round = 0; round < 10; round++) {
			const read = await readDailyWorkProgressTokenUsageTranscriptFileIncrement({
				sourceAgentId: "claude",
				filePath: path,
				nativeSessionId: "native",
				cursor,
				// 窗口与预算都远小于 100 KiB 的行：一行算不算超长不能取决于剩余预算。
				maximumBytes: 8 * 1024,
				readWindowBytes: 4 * 1024,
				notBeforeEpochMs: now - 86_400_000,
			});
			// 每轮都经过持久化往返，与采集器从 SQLite 恢复 cursor 一致。
			cursor = dailyWorkProgressTokenUsageFileCursorSchema.parse(JSON.parse(JSON.stringify(read.cursor)));
			requests.push(...read.requests);
			if (read.reachedEndOfFile) break;
		}
		expect(requests.map((request) => request.dedupeKey)).toEqual([
			"claude:msg_a",
			"claude:msg_a",
			"claude:msg_big",
			"claude:msg_b",
		]);
		expect(requests[0]).toMatchObject({
			providerId: "anthropic",
			modelId: "claude-opus-5-5",
			uncachedInputTokens: 2,
			cacheWrite1hInputTokens: 1000,
			cacheReadInputTokens: 5000,
			outputTokens: 300,
			reasoningOutputTokens: 120,
		});
		// 缺少 cache_creation 细分的旧记录：写入差额单列。
		expect(requests[3]).toMatchObject({ cacheWriteUnspecifiedInputTokens: 7, cacheWrite1hInputTokens: 0 });
		expect(cursor.oversizedLinesSkipped).toBe(0);
		const unchanged = await readDailyWorkProgressTokenUsageTranscriptFileIncrement({
			sourceAgentId: "claude",
			filePath: path,
			nativeSessionId: "native",
			cursor,
			maximumBytes: 8 * 1024,
			notBeforeEpochMs: 0,
		});
		expect(unchanged.requests).toEqual([]);
		expect(unchanged.consumedBytes).toBe(0);
	});
	it("Codex：用 last_token_usage 计单次请求，重复推送同一去重键，模型、套餐与快速档取自同一分段", async () => {
		const directory = await createDirectory("token-usage-codex-reader-");
		const sessionId = "01a21e17-b509-7bf3-af00-92629293421c";
		const path = join(directory, "sessions", "2026", "10", "23", `rollout-2026-10-23T10-00-00-${sessionId}.jsonl`);
		await mkdir(join(directory, "sessions", "2026", "10", "23"), { recursive: true });
		const tokenCount = (total: number, last: number, timestamp: number) => ({
			type: "event_msg",
			timestamp: iso(timestamp),
			payload: {
				type: "token_count",
				info: {
					total_token_usage: {
						input_tokens: total,
						cached_input_tokens: total - 100,
						output_tokens: 50,
						reasoning_output_tokens: 20,
					},
					last_token_usage: {
						input_tokens: last,
						cached_input_tokens: last - 100,
						output_tokens: 50,
						reasoning_output_tokens: 20,
					},
				},
				rate_limits: { plan_type: "pro" },
			},
		});
		await writeFile(
			path,
			jsonl(
				{
					type: "session_meta",
					timestamp: iso(now),
					payload: { id: sessionId, base_instructions: { text: "指令" } },
				},
				{ type: "turn_context", timestamp: iso(now), payload: { model: "gpt-6.2-sol" } },
				{ type: "event_msg", timestamp: iso(now), payload: { type: "token_count", info: null, rate_limits: {} } },
				tokenCount(1000, 1000, now),
				tokenCount(1000, 1000, now + 10),
				{
					type: "event_msg",
					timestamp: iso(now),
					payload: {
						type: "thread_settings_applied",
						thread_settings: { model: "gpt-6.2-astra", service_tier: "fast" },
					},
				},
				tokenCount(3000, 2000, now + 20),
			),
		);
		const read = await readDailyWorkProgressTokenUsageTranscriptFileIncrement({
			sourceAgentId: "codex",
			filePath: path,
			nativeSessionId: sessionId,
			cursor: createEmptyDailyWorkProgressTokenUsageFileCursor(),
			maximumBytes: 1024 * 1024,
			notBeforeEpochMs: 0,
		});
		expect(read.requests).toHaveLength(3);
		expect(read.requests[0]?.dedupeKey).toBe(read.requests[1]?.dedupeKey);
		expect(read.requests[0]).toMatchObject({
			providerId: "openai",
			planLabel: "pro",
			modelId: "gpt-6.2-sol",
			speed: "standard",
			uncachedInputTokens: 100,
			cacheReadInputTokens: 900,
			outputTokens: 50,
			reasoningOutputTokens: 20,
		});
		expect(read.requests[2]).toMatchObject({ modelId: "gpt-6.2-astra", speed: "fast", uncachedInputTokens: 100 });
		const otherSession = await readDailyWorkProgressTokenUsageTranscriptFileIncrement({
			sourceAgentId: "codex",
			filePath: path,
			nativeSessionId: "another-session",
			cursor: createEmptyDailyWorkProgressTokenUsageFileCursor(),
			maximumBytes: 1024 * 1024,
			notBeforeEpochMs: 0,
		});
		expect(otherSession.requests).toEqual([]);
		expect(otherSession.cursor.identityRejected).toBe(true);
	});
	it("Antigravity：读取 PLANNER_RESPONSE（DONE/CANCELED/ERROR）与 CHECKPOINT（继承最近模型），保留 rewind 复用 step_index 并提取子代理 ID", async () => {
		const directory = await createDirectory("token-usage-antigravity-reader-");
		const path = join(directory, "transcript_full.jsonl");
		const subagentId = "23bd880e-e7eb-4c47-840e-a5a417e0849a";
		await writeFile(
			path,
			jsonl(
				// 尚未观察到模型时的 CHECKPOINT：仍计 token，modelId 留空。
				{
					step_index: 0,
					source: "SYSTEM",
					type: "CHECKPOINT",
					status: "DONE",
					created_at: iso(now),
					input_tokens: 100,
					cache_read_tokens: 500,
					output_tokens: 20,
				},
				{
					step_index: 1,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: iso(now + 1_000),
					model: "gemini-4-neon-xhigh",
					input_tokens: 1_000,
					cache_read_tokens: 4_000,
					output_tokens: 200,
				},
				// rewind 复用 step_index=1 但时间不同：生成不同去重键，不丢请求。
				{
					step_index: 1,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "CANCELED",
					created_at: iso(now + 2_000),
					model: "gemini-4-neon-xhigh",
					input_tokens: 1_000,
					cache_read_tokens: 4_000,
					output_tokens: 50,
				},
				{
					step_index: 2,
					source: "MODEL",
					type: "GENERIC",
					status: "DONE",
					created_at: iso(now + 3_000),
					content: `Created At: 2026-12-09T11:17:53+08:00\nCreated the following subagent:\n{\n  "conversationId":  "${subagentId}"\n}`,
				},
				// CHECKPOINT 继承游标中最近一次 PLANNER_RESPONSE 的模型。
				{
					step_index: 3,
					source: "SYSTEM",
					type: "CHECKPOINT",
					status: "DONE",
					created_at: iso(now + 4_000),
					input_tokens: 300,
					cache_read_tokens: 5_000,
					output_tokens: 80,
				},
				// 跳过 PENDING / 零 token / synthetic。
				{
					step_index: 4,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "PENDING",
					created_at: iso(now + 5_000),
					model: "gemini-4-neon-xhigh",
					input_tokens: 10,
					output_tokens: 10,
				},
				{
					step_index: 5,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "ERROR",
					created_at: iso(now + 6_000),
					model: "claude-opus-5-5-high",
					input_tokens: 400,
					cache_read_tokens: 0,
					output_tokens: 10,
				},
				// 普通 read_file / run_command 输出里恰好含子代理字样：不得误当成子代理。
				{
					step_index: 6,
					source: "MODEL",
					type: "GENERIC",
					status: "DONE",
					created_at: iso(now + 7_000),
					content:
						'Created At: 2026-12-09T11:18:00+08:00\nShowing lines 1-10\nCreated the following subagent:\n{\n  "conversationId": "99999999-9999-4999-8999-999999999999"\n}',
				},
				// 无用量但带 model 的取消响应 + 仅 cache_read_tokens 的 CHECKPOINT：更新游标模型且不漏计缓存读。
				{
					step_index: 7,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "CANCELED",
					created_at: iso(now + 8_000),
					model: "gemini-4-carbon-low",
				},
				{
					step_index: 8,
					source: "SYSTEM",
					type: "CHECKPOINT",
					status: "DONE",
					created_at: iso(now + 9_000),
					cache_read_tokens: 1_234,
				},
			),
		);
		const read = await readDailyWorkProgressTokenUsageTranscriptFileIncrement({
			sourceAgentId: "antigravity",
			filePath: path,
			nativeSessionId: "11111111-1111-4111-8111-111111111111",
			cursor: createEmptyDailyWorkProgressTokenUsageFileCursor(),
			maximumBytes: 1024 * 1024,
			notBeforeEpochMs: now,
		});
		expect(read.requests).toHaveLength(6);
		expect(read.requests[0]).toMatchObject({ providerId: "antigravity", modelId: "", uncachedInputTokens: 100 });
		expect(read.requests[1]).toMatchObject({
			providerId: "antigravity",
			modelId: "gemini-4-neon-xhigh",
			uncachedInputTokens: 1_000,
			cacheReadInputTokens: 4_000,
			outputTokens: 200,
		});
		expect(read.requests[1]?.dedupeKey).not.toBe(read.requests[2]?.dedupeKey);
		expect(read.requests[3]).toMatchObject({
			providerId: "antigravity",
			modelId: "gemini-4-neon-xhigh",
			uncachedInputTokens: 300,
			cacheReadInputTokens: 5_000,
			outputTokens: 80,
		});
		expect(read.requests[4]).toMatchObject({ providerId: "antigravity", modelId: "claude-opus-5-5-high" });
		expect(read.requests[5]).toMatchObject({
			providerId: "antigravity",
			modelId: "gemini-4-carbon-low",
			cacheReadInputTokens: 1_234,
		});
		expect(read.cursor.antigravityModelId).toBe("gemini-4-carbon-low");
		expect(read.cursor.discoveredAntigravitySubagentIds).toEqual([subagentId]);
	});
	it("Kimi：读取 turn/session 作用域的 usage.record，区分具名高速档、浮动别名与自定义 provider", async () => {
		const directory = await createDirectory("token-usage-kimi-reader-");
		const path = join(directory, "wire.jsonl");
		await writeFile(
			path,
			jsonl(
				{ type: "metadata", protocol_version: "1.5" },
				{
					type: "usage.record",
					agentId: "main",
					usageScope: "turn",
					model: "kimi-code/k3.1-pro",
					time: now,
					usage: { inputOther: 500, inputCacheRead: 2_000, inputCacheCreation: 100, output: 80 },
				},
				{
					type: "usage.record",
					agentId: "main",
					usageScope: "session",
					model: "kimi-code/k3.1-pro-highspeed",
					time: now + 1_000,
					usage: { inputOther: 400, inputCacheRead: 1_000, inputCacheCreation: 0, output: 60 },
				},
				{
					type: "usage.record",
					agentId: "main",
					usageScope: "turn",
					model: "kimi-code/kimi-for-coding-highspeed",
					time: now + 2_000,
					usage: { inputOther: 300, inputCacheRead: 0, inputCacheCreation: 0, output: 40 },
				},
				{
					type: "usage.record",
					agentId: "main",
					usageScope: "turn",
					model: "openrouter/deepseek-v3",
					time: now + 3_000,
					usage: { inputOther: 200, inputCacheRead: 0, inputCacheCreation: 0, output: 30 },
				},
				{
					type: "usage.record",
					agentId: "main",
					usageScope: "turn",
					model: "moonshot/kimi-k3.1-pro",
					time: now + 3_500,
					usage: { inputOther: 150, inputCacheRead: 0, inputCacheCreation: 0, output: 20 },
				},
				{
					type: "usage.record",
					agentId: "main",
					usageScope: "turn",
					model: "local-custom-model",
					time: now + 3_800,
					usage: { inputOther: 120, inputCacheRead: 0, inputCacheCreation: 0, output: 15 },
				},
				{
					type: "usage.record",
					agentId: "main",
					usageScope: "unknown_scope",
					model: "kimi-code/k3.1-pro",
					time: now + 4_000,
					usage: { inputOther: 100, inputCacheRead: 0, inputCacheCreation: 0, output: 10 },
				},
			),
		);
		const read = await readDailyWorkProgressTokenUsageTranscriptFileIncrement({
			sourceAgentId: "kimi",
			filePath: path,
			nativeSessionId: "kimi-native",
			cursor: createEmptyDailyWorkProgressTokenUsageFileCursor(),
			maximumBytes: 1024 * 1024,
			notBeforeEpochMs: now,
		});
		expect(read.requests).toHaveLength(6);
		expect(read.requests[0]).toMatchObject({
			providerId: "kimi-code",
			modelId: "k3.1-pro",
			speed: "standard",
			uncachedInputTokens: 500,
			cacheWriteUnspecifiedInputTokens: 100,
			cacheReadInputTokens: 2_000,
			outputTokens: 80,
		});
		expect(read.requests[1]).toMatchObject({
			providerId: "kimi-code",
			modelId: "k3.1-pro",
			speed: "fast",
		});
		expect(read.requests[2]).toMatchObject({
			providerId: "kimi-code",
			modelId: "kimi-for-coding-highspeed",
			speed: "standard",
		});
		expect(read.requests[3]).toMatchObject({
			providerId: "kimi-custom:openrouter",
			modelId: "deepseek-v3",
			speed: "standard",
		});
		expect(read.requests[4]).toMatchObject({
			providerId: "kimi-custom:moonshot",
			modelId: "kimi-k3.1-pro",
			speed: "standard",
		});
		expect(read.requests[5]).toMatchObject({
			providerId: "kimi-custom",
			modelId: "local-custom-model",
			speed: "standard",
		});
	});
	it("OMP（PTY JSONL）：读取 reasoningTokens、避免会话内短 ID 跨会话撞号并按 omp:<provider> 独立分组", async () => {
		const directory = await createDirectory("token-usage-omp-reader-");
		const pathA = join(directory, "omp-session-a.jsonl");
		const pathB = join(directory, "omp-session-b.jsonl");
		await writeFile(
			pathA,
			jsonl(
				{
					type: "message",
					id: "a1b2c3d4",
					timestamp: iso(now),
					message: {
						role: "assistant",
						provider: "openai-codex",
						model: "gpt-6.2-sol",
						usage: {
							input: 120,
							output: 80,
							cacheRead: 1_000,
							cacheWrite: 50,
							reasoningTokens: 30,
							totalTokens: 1_250,
						},
					},
				},
				{
					type: "message",
					id: "e5f60718",
					timestamp: iso(now + 1_000),
					message: {
						role: "assistant",
						model: "custom-model",
						usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 },
					},
				},
			),
		);
		// 另一独立会话碰巧生成相同 8 位短 id，时间与用量不同：不得撞号丢请求。
		await writeFile(
			pathB,
			jsonl({
				type: "message",
				id: "a1b2c3d4",
				timestamp: iso(now + 5_000),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-sonnet-5-5",
					usage: { input: 200, output: 90, cacheRead: 0, cacheWrite: 0, reasoningTokens: 40 },
				},
			}),
		);
		const readA = await readDailyWorkProgressTokenUsageTranscriptFileIncrement({
			sourceAgentId: "omp",
			filePath: pathA,
			nativeSessionId: "omp-native-a",
			cursor: createEmptyDailyWorkProgressTokenUsageFileCursor(),
			maximumBytes: 1024 * 1024,
			notBeforeEpochMs: now,
		});
		const readB = await readDailyWorkProgressTokenUsageTranscriptFileIncrement({
			sourceAgentId: "omp",
			filePath: pathB,
			nativeSessionId: "omp-native-b",
			cursor: createEmptyDailyWorkProgressTokenUsageFileCursor(),
			maximumBytes: 1024 * 1024,
			notBeforeEpochMs: now,
		});
		expect(readA.requests).toHaveLength(2);
		expect(readA.requests[0]).toMatchObject({
			providerId: "omp:openai",
			modelId: "gpt-6.2-sol",
			uncachedInputTokens: 120,
			cacheWriteUnspecifiedInputTokens: 50,
			cacheReadInputTokens: 1_000,
			outputTokens: 80,
			reasoningOutputTokens: 30,
		});
		expect(readA.requests[1]).toMatchObject({
			providerId: "omp",
			modelId: "custom-model",
		});
		expect(readB.requests).toHaveLength(1);
		expect(readB.requests[0]?.dedupeKey).not.toBe(readA.requests[0]?.dedupeKey);
		expect(readB.requests[0]?.reasoningOutputTokens).toBe(40);
	});
});

describe("token 去重存储与采集", () => {
	it("主转录、subagent 与 fork 复制里的同一 message 只计一次；两个运行时并发读同一份转录也只计一次", async () => {
		const directory = await createDirectory("token-usage-collector-");
		const transcriptPath = join(directory, "session.jsonl");
		const forkPath = join(directory, "fork.jsonl");
		const usage = claudeUsage(10, 100, 1000, 50);
		await writeFile(transcriptPath, jsonl(claudeAssistantLine("msg_main", now, usage)));
		await mkdir(join(directory, "session", "subagents"), { recursive: true });
		await writeFile(
			join(directory, "session", "subagents", "agent-a1.jsonl"),
			jsonl(claudeAssistantLine("msg_sub", now, usage, "claude-haiku-5-5", { isSidechain: true })),
		);
		// fork 复制了父会话的记录，另有自己的新请求。
		await writeFile(
			forkPath,
			jsonl(claudeAssistantLine("msg_main", now, usage), claudeAssistantLine("msg_fork", now, usage)),
		);
		const inventory = {
			sourcesByIdentityKey: {
				main: source({ transcriptPath }),
				fork: source({ transcriptPath: forkPath, taskId: "fork-task", nativeSessionId: "fork" }),
				cursor: source({ sourceAgentId: "cursor", transcriptPath: join(directory, "cursor.jsonl") }),
			},
			activeIdentityKeys: ["main"],
		};
		const first = openDatabase(directory);
		const second = openDatabase(directory);
		const [resultA, resultB] = await Promise.all([
			createDailyWorkProgressTokenUsageCollector({ database: first, now: () => now })(inventory),
			createDailyWorkProgressTokenUsageCollector({ database: second, now: () => now })(inventory),
		]);
		expect(resultA.insertedRequestCount + resultB.insertedRequestCount).toBe(3);
		expect([...(resultA.unsupportedAgentIdsByWorkspaceId.get("project") ?? [])]).toEqual(["cursor"]);
		const rows = first.queryQuarterHourAggregates({ workspaceIds: ["project"], fromEpochMs: now - 86_400_000 });
		expect(rows.reduce((sum, row) => sum + row.requestCount, 0)).toBe(3);
		expect(rows.reduce((sum, row) => sum + row.cacheReadInputTokens, 0)).toBe(3000);
		// 重启后从持久 cursor 继续，不重复计数；新追加的请求照常计入。
		await appendFile(transcriptPath, jsonl(claudeAssistantLine("msg_next", now + 60_000, usage)));
		const restarted = await createDailyWorkProgressTokenUsageCollector({
			database: openDatabase(directory),
			now: () => now,
		})(inventory);
		expect(restarted.insertedRequestCount).toBe(1);
		expect(
			first
				.queryMinuteAggregates({ workspaceIds: ["project"], fromEpochMs: now - 3_600_000 })
				.reduce((sum, row) => sum + row.requestCount, 0),
		).toBe(4);
	});
	it("Antigravity 子代理增量发现（含嵌套防环、fork 去重、秒级建卡对齐）与 Kimi 子代理目录采集", async () => {
		const directory = await createDirectory("token-usage-ag-kimi-collector-");
		const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const forkId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		const agPath = (id: string) =>
			join(
				directory,
				".gemini",
				"antigravity-cli",
				"brain",
				id,
				".system_generated",
				"logs",
				"transcript_full.jsonl",
			);
		for (const id of [parentId, childId, forkId]) {
			await mkdir(join(directory, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs"), {
				recursive: true,
			});
		}
		// 建卡时间在毫秒 .789，而 agy 的 created_at 精确到整秒 .000：同秒请求必须被纳入。
		const cardCreatedAtMs = now + 789;
		const sharedPlannerRecord = {
			step_index: 1,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: iso(now),
			model: "gemini-4-neon-high",
			input_tokens: 1_000,
			cache_read_tokens: 2_000,
			output_tokens: 100,
		};
		await writeFile(
			agPath(parentId),
			jsonl(sharedPlannerRecord, {
				step_index: 2,
				source: "MODEL",
				type: "GENERIC",
				status: "DONE",
				created_at: iso(now + 1_000),
				content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}`,
			}),
		);
		// 子代理反指父 ID 验证防环，并贡献自身请求。
		await writeFile(
			agPath(childId),
			jsonl(
				{
					step_index: 0,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: iso(now + 2_000),
					model: "gemini-4-hydrogen-low",
					input_tokens: 500,
					cache_read_tokens: 0,
					output_tokens: 50,
				},
				{
					step_index: 1,
					source: "MODEL",
					type: "GENERIC",
					status: "DONE",
					created_at: iso(now + 3_000),
					content: `Created the following subagent:\n{\n  "conversationId": "${parentId}"\n}`,
				},
			),
		);
		// fork 副本携带与 parent 完全一致的 sharedPlannerRecord：全局去重不双计。
		await writeFile(agPath(forkId), jsonl(sharedPlannerRecord));

		// Kimi 主会话 + 同级子代理 agents/sub-1/wire.jsonl。
		const kimiMainDir = join(directory, "kimi-session", "agents", "main");
		const kimiSubDir = join(directory, "kimi-session", "agents", "sub-1");
		await mkdir(kimiMainDir, { recursive: true });
		await mkdir(kimiSubDir, { recursive: true });
		const kimiMainPath = join(kimiMainDir, "wire.jsonl");
		await writeFile(
			kimiMainPath,
			jsonl(
				{ type: "metadata", protocol_version: "1.5" },
				{
					type: "usage.record",
					agentId: "main",
					usageScope: "turn",
					model: "kimi-code/k3.1-pro",
					time: now + 5_000,
					usage: { inputOther: 600, inputCacheRead: 400, inputCacheCreation: 0, output: 100 },
				},
			),
		);
		await writeFile(
			join(kimiSubDir, "wire.jsonl"),
			jsonl(
				{ type: "metadata", protocol_version: "1.5" },
				{
					type: "usage.record",
					agentId: "sub-1",
					usageScope: "turn",
					model: "kimi-code/k3.1-pro-highspeed",
					time: now + 6_000,
					usage: { inputOther: 200, inputCacheRead: 0, inputCacheCreation: 0, output: 50 },
				},
			),
		);

		const database = openDatabase(directory);
		const collect = createDailyWorkProgressTokenUsageCollector({ database, now: () => now + 10_000 });
		const result = await collect({
			sourcesByIdentityKey: {
				agMain: source({
					sourceAgentId: "antigravity",
					nativeSessionId: parentId,
					transcriptPath: agPath(parentId),
					taskIncarnationCreatedAtEpochMs: cardCreatedAtMs,
				}),
				agFork: source({
					sourceAgentId: "antigravity",
					taskId: "fork-task",
					nativeSessionId: forkId,
					transcriptPath: agPath(forkId),
					taskIncarnationCreatedAtEpochMs: cardCreatedAtMs,
				}),
				kimiMain: source({
					sourceAgentId: "kimi",
					taskId: "kimi-task",
					nativeSessionId: "kimi-1",
					transcriptPath: kimiMainPath,
					taskIncarnationCreatedAtEpochMs: now,
				}),
			},
			activeIdentityKeys: ["agMain", "kimiMain"],
		});
		expect(result.hasPendingBackfill).toBe(false);
		// Antigravity 主(1) + 子(1) + Kimi 主(1) + 子(1) = 4（fork 重复记录去重）。
		expect(result.insertedRequestCount).toBe(4);
		const rows = database.queryQuarterHourAggregates({ workspaceIds: ["project"], fromEpochMs: now - 86_400_000 });
		expect(rows.reduce((sum, row) => sum + row.requestCount, 0)).toBe(4);
		expect(new Set(rows.map((row) => row.providerId))).toEqual(new Set(["antigravity", "kimi-code"]));
	});
	it("Antigravity fork 先于父任务采集时，不得提前把父级共享子代理游标推至 EOF 导致父任务丢量", async () => {
		const directory = await createDirectory("token-usage-ag-fork-subagent-");
		const parentId = "11111111-2222-4333-8444-555555555555";
		const subagentId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
		const forkId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
		const agPath = (id: string) =>
			join(
				directory,
				".gemini",
				"antigravity-cli",
				"brain",
				id,
				".system_generated",
				"logs",
				"transcript_full.jsonl",
			);
		for (const id of [parentId, subagentId, forkId]) {
			await mkdir(join(directory, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs"), {
				recursive: true,
			});
		}
		const t0 = now;
		const t1 = now + 2_000;
		const t2 = now + 10_000;
		const subagentSpawnRecord = {
			step_index: 1,
			source: "MODEL",
			type: "GENERIC",
			status: "DONE",
			created_at: iso(t1),
			content: `Created the following subagent:\n{\n  "conversationId": "${subagentId}"\n}`,
		};
		await writeFile(agPath(parentId), jsonl(subagentSpawnRecord));
		await writeFile(
			agPath(subagentId),
			jsonl({
				step_index: 0,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: iso(t1),
				model: "gemini-4-neon-high",
				input_tokens: 800,
				cache_read_tokens: 0,
				output_tokens: 100,
			}),
		);
		// Fork 继承了 t1 的子代理创建记录，但 fork 卡建于 t2 > t1。
		await writeFile(agPath(forkId), jsonl(subagentSpawnRecord));

		const database = openDatabase(directory);
		const collect = createDailyWorkProgressTokenUsageCollector({ database, now: () => t2 + 1_000 });
		// 先采集建卡更晚的 fork（活跃会话）。
		const forkOnly = await collect({
			sourcesByIdentityKey: {
				agFork: source({
					sourceAgentId: "antigravity",
					taskId: "fork-task",
					nativeSessionId: forkId,
					transcriptPath: agPath(forkId),
					taskIncarnationCreatedAtEpochMs: t2,
				}),
			},
			activeIdentityKeys: ["agFork"],
		});
		expect(forkOnly.insertedRequestCount).toBe(0);
		// 再采集原父任务（建卡于 t0）：父级子代理用量仍完整入库。
		const withParent = await collect({
			sourcesByIdentityKey: {
				agParent: source({
					sourceAgentId: "antigravity",
					taskId: "parent-task",
					nativeSessionId: parentId,
					transcriptPath: agPath(parentId),
					taskIncarnationCreatedAtEpochMs: t0,
				}),
				agFork: source({
					sourceAgentId: "antigravity",
					taskId: "fork-task",
					nativeSessionId: forkId,
					transcriptPath: agPath(forkId),
					taskIncarnationCreatedAtEpochMs: t2,
				}),
			},
			activeIdentityKeys: ["agParent"],
		});
		expect(withParent.insertedRequestCount).toBe(1);
		const rows = database.queryQuarterHourAggregates({ workspaceIds: ["project"], fromEpochMs: t0 - 60_000 });
		expect(rows.reduce((sum, row) => sum + row.uncachedInputTokens, 0)).toBe(800);
	});
	it("Antigravity 子代理创建于 400 天保留期边界之前、但请求落在保留期内时，仍被发现并计入", async () => {
		const directory = await createDirectory("token-usage-ag-retention-subagent-");
		const parentId = "12121212-3434-4565-8787-909090909090";
		const subagentId = "34343434-5656-4787-8909-121212121212";
		const agPath = (id: string) =>
			join(
				directory,
				".gemini",
				"antigravity-cli",
				"brain",
				id,
				".system_generated",
				"logs",
				"transcript_full.jsonl",
			);
		for (const id of [parentId, subagentId]) {
			await mkdir(join(directory, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs"), {
				recursive: true,
			});
		}
		const retentionBoundary = now - 400 * 86_400_000;
		const cardCreatedAt = retentionBoundary - 60_000;
		const subagentSpawnedAt = retentionBoundary - 1_000;
		const requestAt = retentionBoundary + 60_000;
		await writeFile(
			agPath(parentId),
			jsonl({
				step_index: 1,
				source: "MODEL",
				type: "GENERIC",
				status: "DONE",
				created_at: iso(subagentSpawnedAt),
				content: `Created the following subagent:\n{\n  "conversationId": "${subagentId}"\n}`,
			}),
		);
		await writeFile(
			agPath(subagentId),
			jsonl({
				step_index: 0,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: iso(requestAt),
				model: "gemini-4-neon-high",
				input_tokens: 450,
				cache_read_tokens: 0,
				output_tokens: 50,
			}),
		);
		const database = openDatabase(directory);
		const collect = createDailyWorkProgressTokenUsageCollector({ database, now: () => now });
		const result = await collect({
			sourcesByIdentityKey: {
				agLongRunning: source({
					sourceAgentId: "antigravity",
					nativeSessionId: parentId,
					transcriptPath: agPath(parentId),
					taskIncarnationCreatedAtEpochMs: cardCreatedAt,
				}),
			},
			activeIdentityKeys: ["agLongRunning"],
		});
		expect(result.insertedRequestCount).toBe(1);
	});
	it("别的运行时已推进 cursor 时不倒退它，插入仍按去重键幂等；保留期外的数据被裁剪", async () => {
		const directory = await createDirectory("token-usage-database-");
		const database = openDatabase(directory);
		const request: DailyWorkProgressTokenUsageRequest = {
			dedupeKey: "claude:msg",
			occurredAtEpochMs: now,
			providerId: "anthropic",
			planLabel: "",
			modelId: "claude-opus-5-5",
			speed: "standard",
			inferenceGeo: "global",
			uncachedInputTokens: 1,
			cacheWrite5mInputTokens: 0,
			cacheWrite1hInputTokens: 0,
			cacheWriteUnspecifiedInputTokens: 0,
			cacheReadInputTokens: 0,
			outputTokens: 1,
			reasoningOutputTokens: 0,
		};
		const commit = { sourceFilePath: "/a.jsonl", workspaceId: "project", requests: [request], nowEpochMs: now };
		expect(
			await database.commitFileIncrement({ ...commit, expectedCursorJson: null, nextCursorJson: "B" }),
		).toMatchObject({
			insertedRequestCount: 1,
			duplicateRequestCount: 0,
			cursorAdvanced: true,
		});
		expect(
			await database.commitFileIncrement({ ...commit, expectedCursorJson: null, nextCursorJson: "stale" }),
		).toEqual({
			insertedRequestCount: 0,
			duplicateRequestCount: 1,
			cursorAdvanced: false,
			earliestInsertedOccurredAtEpochMs: null,
		});
		expect(database.readCursorJson("/a.jsonl")).toBe("B");
		await database.prune(now + 403 * 86_400_000);
		expect(database.queryQuarterHourAggregates({ workspaceIds: ["project"], fromEpochMs: 0 })).toEqual([]);
		expect(
			(await database.commitFileIncrement({ ...commit, expectedCursorJson: "B", nextCursorJson: "C" }))
				.insertedRequestCount,
		).toBe(1);
	});
});

describe("等效 API 价格", () => {
	const quantity = {
		providerId: "anthropic",
		modelId: "claude-opus-5-5",
		speed: "standard",
		inferenceGeo: "global",
		promptSizeClass: "up_to_100k" as const,
		uncachedInputTokens: 0,
		cacheWrite5mInputTokens: 0,
		cacheWrite1hInputTokens: 0,
		cacheWriteUnspecifiedInputTokens: 0,
		cacheReadInputTokens: 0,
		outputTokens: 0,
	};
	const million = 1_000_000;
	it("按具体型号与 token 类别计价", () => {
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-opus-5-6",
				uncachedInputTokens: million,
				cacheWrite5mInputTokens: million,
				cacheWrite1hInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(4 + 5 + 8 + 0.2 + 20);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-opus-5-6",
				speed: "fast",
				uncachedInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(8 + 0.4 + 40);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-opus-5-6",
				inferenceGeo: "us",
				uncachedInputTokens: million,
			}),
		).toBeCloseTo(4.4);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "antigravity",
				modelId: "claude-opus-5-6-high",
				outputTokens: million,
			}),
		).toBeCloseTo(20);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-sonnet-5-6",
				uncachedInputTokens: million,
				cacheWrite5mInputTokens: million,
				cacheWrite1hInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(2 + 2.5 + 4 + 0.1 + 10);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-sonnet-5-6",
				speed: "fast",
				outputTokens: million,
			}),
		).toBeNull();
		expect(estimateDailyWorkProgressTokenUsageCostUsd({ ...quantity, cacheWrite1hInputTokens: million })).toBeCloseTo(
			8,
		);
		expect(estimateDailyWorkProgressTokenUsageCostUsd({ ...quantity, cacheReadInputTokens: million })).toBeCloseTo(
			0.2,
		);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-fable-5-2",
				speed: "fast",
				outputTokens: million,
			}),
		).toBeCloseTo(80);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-haiku-5-5",
				promptSizeClass: "up_to_272k",
				uncachedInputTokens: million,
			}),
		).toBeCloseTo(0.5);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({ ...quantity, inferenceGeo: "us", uncachedInputTokens: million }),
		).toBeCloseTo(4.4);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-haiku-4-5-20251001",
				outputTokens: million,
			}),
		).toBeCloseTo(5);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.2-sol",
				promptSizeClass: "over_272k",
				outputTokens: million,
			}),
		).toBeCloseTo(15);
		// OpenAI gpt-6.3-astra：标准档、>272K 长上下文、fast 档与 fast 长上下文四档计价。
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.3-astra",
				promptSizeClass: "up_to_272k",
				uncachedInputTokens: million,
				cacheWriteUnspecifiedInputTokens: million,
				cacheWrite1hInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(8 + 10 + 20 + 0.4 + 40);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.3-astra",
				promptSizeClass: "over_272k",
				uncachedInputTokens: million,
				cacheWriteUnspecifiedInputTokens: million,
				cacheWrite1hInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(16 + 20 + 40 + 0.8 + 60);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.3-astra",
				speed: "fast",
				promptSizeClass: "up_to_272k",
				uncachedInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(16 + 0.8 + 80);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.3-astra",
				speed: "fast",
				promptSizeClass: "over_272k",
				uncachedInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(32 + 1.6 + 120);
		// OpenAI gpt-6.2-sol / gpt-6.2-astra Ultrafast 档（当前 3× 标准档，2027-03 起待核对调至 6×）。
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.2-sol",
				speed: "ultrafast",
				promptSizeClass: "up_to_272k",
				uncachedInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo((2 + 0.1 + 10) * 3);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.2-sol",
				speed: "ultrafast",
				promptSizeClass: "over_272k",
				uncachedInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo((4 + 0.2 + 15) * 3);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.2-astra",
				speed: "ultrafast",
				promptSizeClass: "up_to_272k",
				uncachedInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo((8 + 40) * 3);
		// Antigravity 下 Gemini 4（剥离推理档后缀）与 Claude 模型各自路由到对应官方价目。
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "antigravity",
				modelId: "gemini-4-neon-xhigh",
				uncachedInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(3 + 0.15 + 15);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "antigravity",
				modelId: "gemini-4-hydrogen-tiered-high",
				uncachedInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(1.5 + 7.5);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "antigravity",
				modelId: "claude-opus-5-5-high",
				uncachedInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(4 + 20);
		// Moonshot / Kimi Code 标准档与高速 2x 档。
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "kimi-code",
				modelId: "k3.1-pro",
				uncachedInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(2 + 0.2 + 10);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "kimi-code",
				modelId: "k3.1-pro",
				speed: "fast",
				uncachedInputTokens: million,
				cacheReadInputTokens: million,
				outputTokens: million,
			}),
		).toBeCloseTo(4 + 0.2 + 20);
		// OMP（PTY JSONL）剥离 omp: 前缀查对应官方价目。
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "omp:openai",
				modelId: "gpt-6.2-sol",
				uncachedInputTokens: million,
			}),
		).toBeCloseTo(2);
		expect(readDailyWorkProgressTokenUsageProviderDisplayName("antigravity")).toBe("Google");
		expect(readDailyWorkProgressTokenUsageProviderDisplayName("kimi-code")).toBe("Moonshot");
		expect(readDailyWorkProgressTokenUsageProviderDisplayName("kimi-custom:openrouter")).toBe("openrouter");
		expect(readDailyWorkProgressTokenUsageProviderDisplayName("kimi-custom")).toBe("Kimi 自定义");
		expect(readDailyWorkProgressTokenUsageProviderDisplayName("omp:openai")).toBe("OpenAI");
		expect(readDailyWorkProgressTokenUsageProviderDisplayName("omp")).toBe("oh-my-pi");
	});
	it("不在价目快照中的型号与别名返回未定价", () => {
		expect(estimateDailyWorkProgressTokenUsageCostUsd({ ...quantity, modelId: "opus", outputTokens: 1 })).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({ ...quantity, providerId: "moonshot", outputTokens: 1 }),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "kimi-custom:moonshot",
				modelId: "kimi-k3.1-pro",
				outputTokens: 1,
			}),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "kimi-custom:openai",
				modelId: "gpt-6.2-sol",
				outputTokens: 1,
			}),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "kimi-code",
				modelId: "kimi-for-coding",
				outputTokens: 1,
			}),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "kimi-code",
				modelId: "kimi-for-coding-highspeed",
				outputTokens: 1,
			}),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "antigravity",
				modelId: "gemini-pro-orchestrator-v1",
				outputTokens: 1,
			}),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-sonnet-5-5",
				speed: "fast",
				outputTokens: 1,
			}),
		).toBeNull();
		// gpt-6.3-astra 官方不提供 ultrafast 档，且 flex 等未收录档位仍标未定价。
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.3-astra",
				speed: "ultrafast",
				outputTokens: 1,
			}),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.2-sol",
				speed: "flex",
				outputTokens: 1,
			}),
		).toBeNull();
		// RVF F10：显式传入未收录速度档或与模型加速后缀冲突时，不被后缀覆写，一律返回未定价。
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.2-sol-fast",
				speed: "flex",
				outputTokens: 1,
			}),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "openai",
				modelId: "gpt-6.2-sol-ultrafast",
				speed: "fast",
				outputTokens: 1,
			}),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				providerId: "kimi-code",
				modelId: "k3.1-pro-highspeed",
				speed: "flex",
				outputTokens: 1,
			}),
		).toBeNull();
	});
});

describe("token 用量投影", () => {
	const row = (bucketStartEpochMs: number, overrides: Record<string, unknown> = {}) => ({
		bucketStartEpochMs,
		workspaceId: "project",
		providerId: "anthropic",
		planLabel: "",
		modelId: "claude-opus-5-5",
		speed: "standard",
		inferenceGeo: "global",
		promptSizeClass: "up_to_100k" as const,
		uncachedInputTokens: 1_000_000,
		cacheWrite5mInputTokens: 0,
		cacheWrite1hInputTokens: 0,
		cacheWriteUnspecifiedInputTokens: 0,
		cacheReadInputTokens: 2_000_000,
		outputTokens: 0,
		reasoningOutputTokens: 0,
		requestCount: 1,
		...overrides,
	});
	it("按日界线归日、按 provider 与套餐拆分，未定价的型号单列且不计费用", () => {
		const summary = buildDailyWorkProgressTokenUsageSummary({
			request: { workspaceId: null, dateKey: "2026-10-23", timeZone: "UTC" },
			workDayStartMinuteOfDay: 240,
			nowEpochMs: now,
			quarterHourRows: [
				// 凌晨 03:45 仍属前一工作日。
				row(Date.parse("2026-10-23T03:45:00Z")),
				row(Date.parse("2026-10-23T04:00:00Z")),
				row(Date.parse("2026-10-23T05:00:00Z"), {
					providerId: "openai",
					planLabel: "pro",
					modelId: "gpt-9-unknown",
				}),
			],
			minuteRows: [row(now - 120_000), row(now - 25 * 3_600_000)],
			earliestBucketStartEpochMs: Date.parse("2026-10-23T03:45:00Z"),
			coverageWarnings: [],
			backfillPending: false,
		});
		expect(summary.today.totalTokens).toBe(6_000_000);
		expect(summary.today.inputTokens).toBe(2_000_000);
		expect(summary.today.unpricedTokens).toBe(3_000_000);
		expect(summary.today.estimatedCostUsd).toBeCloseTo(4 + 0.4);
		expect(summary.todayByProvider.map((provider) => [provider.providerId, provider.planLabel])).toEqual([
			["anthropic", ""],
			["openai", "pro"],
		]);
		expect(summary.dailySeries.map((day) => day.dateKey)).toEqual(["2026-10-22", "2026-10-23"]);
		expect(summary.dailySeries[1]?.inputOutputTokens).toBe(2_000_000);
		expect(summary.unpricedModelIds).toEqual(["gpt-9-unknown"]);
		expect(summary.coverage.warnings.some((warning) => warning.includes("gpt-9-unknown"))).toBe(true);
		expect(summary.sevenDayAverage).toBeNull();
		expect(summary.recentMinuteBuckets).toHaveLength(1);
	});
});

describe("回填、来源与范围的边界", () => {
	it("超过单轮预算的转录经多轮持久化 cursor 读完，不会反复回到开头", async () => {
		const directory = await createDirectory("token-usage-multi-round-");
		const transcriptPath = join(directory, "long.jsonl");
		await writeFile(
			transcriptPath,
			jsonl(
				...Array.from({ length: 60 }, (_, index) =>
					claudeAssistantLine(`msg_${index}`, now, claudeUsage(1, 0, 0, 1)),
				),
			),
		);
		const database = openDatabase(directory);
		const collect = createDailyWorkProgressTokenUsageCollector({
			database,
			now: () => now,
			maximumBytesPerRound: 4 * 1024,
			readWindowBytes: 2 * 1024,
		});
		const inventory = { sourcesByIdentityKey: { main: source({ transcriptPath }) }, activeIdentityKeys: ["main"] };
		let inserted = 0;
		let rounds = 0;
		for (; rounds < 50; rounds++) {
			const result = await collect(inventory);
			inserted += result.insertedRequestCount;
			if (!result.hasPendingBackfill) break;
		}
		expect(rounds).toBeGreaterThan(1);
		expect(inserted).toBe(60);
	});
	it("Codex：后台会话不计入；自定义 provider 单独成组；未设置档位回到标准档，其他档位原样保留", async () => {
		const directory = await createDirectory("token-usage-codex-boundaries-");
		await mkdir(join(directory, "sessions"), { recursive: true });
		const sessionId = "01a21e17-b509-7bf3-af00-92629293421d";
		const tokenCount = (input: number, timestamp: number) => ({
			type: "event_msg",
			timestamp: iso(timestamp),
			payload: {
				type: "token_count",
				info: {
					total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1 },
					last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1 },
				},
			},
		});
		const settings = (threadSettings: Record<string, unknown>) => ({
			type: "event_msg",
			timestamp: iso(now),
			payload: { type: "thread_settings_applied", thread_settings: threadSettings },
		});
		const backgroundPath = join(directory, "sessions", `rollout-background-${sessionId}.jsonl`);
		await writeFile(
			backgroundPath,
			jsonl(
				{ type: "session_meta", payload: { id: sessionId, source: "memory_consolidation" } },
				tokenCount(10, now),
			),
		);
		const read = (filePath: string) =>
			readDailyWorkProgressTokenUsageTranscriptFileIncrement({
				sourceAgentId: "codex",
				filePath,
				nativeSessionId: sessionId,
				cursor: createEmptyDailyWorkProgressTokenUsageFileCursor(),
				maximumBytes: 1024 * 1024,
				notBeforeEpochMs: 0,
			});
		const background = await read(backgroundPath);
		expect(background.cursor.identityRejected).toBe(true);
		expect(background.requests).toEqual([]);
		const customPath = join(directory, "sessions", `rollout-custom-${sessionId}.jsonl`);
		await writeFile(
			customPath,
			jsonl(
				{ type: "session_meta", payload: { id: sessionId, source: "cli", thread_source: "user" } },
				settings({ model: "gpt-6.2-sol", model_provider_id: "azure", service_tier: "ultrafast" }),
				tokenCount(10, now),
				settings({ model: "gpt-6.2-sol", model_provider_id: "openai" }),
				tokenCount(20, now + 1),
			),
		);
		const custom = await read(customPath);
		expect(custom.requests.map((request) => [request.providerId, request.speed])).toEqual([
			["azure", "ultrafast"],
			["openai", "standard"],
		]);
		// gpt-6.2-sol 的 ultrafast 档按当前 3× 标准档促销价估算；未收录档位（如 flex）与自定义 provider 仍返回未定价。
		const ultrafastRequest = custom.requests[0] as DailyWorkProgressTokenUsageRequest;
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...ultrafastRequest,
				providerId: "openai",
				promptSizeClass: "up_to_100k",
			}),
		).toBeCloseTo((ultrafastRequest.uncachedInputTokens * 6 + ultrafastRequest.outputTokens * 30) / 1_000_000);
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...ultrafastRequest,
				providerId: "openai",
				speed: "flex",
				promptSizeClass: "up_to_100k",
			}),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...ultrafastRequest,
				promptSizeClass: "up_to_100k",
			}),
		).toBeNull();
	});
	it("转录缺失或不可读时只给覆盖提示，不算待回填，也不占回填优先名额", async () => {
		const directory = await createDirectory("token-usage-problem-sources-");
		const unreadablePath = join(directory, "a-directory.jsonl");
		await mkdir(unreadablePath);
		const collect = createDailyWorkProgressTokenUsageCollector({ database: openDatabase(directory), now: () => now });
		const result = await collect({
			sourcesByIdentityKey: {
				missing: source({ transcriptPath: join(directory, "gone.jsonl") }),
				unreadable: source({ transcriptPath: unreadablePath, nativeSessionId: "unreadable" }),
			},
			activeIdentityKeys: [],
		});
		expect(result.hasPendingBackfill).toBe(false);
		expect(result.missingSourceCountByWorkspaceId.get("project")).toBe(1);
		expect(result.unreadableSourceCountByWorkspaceId.get("project")).toBe(1);
	});
	it("Claude：递归发现 subagents/workflows 嵌套子代理、忽略 journal.jsonl 并在子目录新增文件后失效重扫", async () => {
		const directory = await createDirectory("token-usage-claude-nested-subagents-");
		const mainPath = join(directory, "session-nested.jsonl");
		const workflowDir = join(directory, "session-nested", "subagents", "workflows", "wf_42");
		await mkdir(workflowDir, { recursive: true });
		await writeFile(
			mainPath,
			jsonl(claudeAssistantLine("msg_main", now, claudeUsage(100, 0, 0, 50), "claude-opus-5-6")),
		);
		await writeFile(
			join(workflowDir, "agent-sub1.jsonl"),
			jsonl(
				// 与主转录同 message.id 的重复记录不重复计数，新增子代理消息正常入库。
				claudeAssistantLine("msg_main", now, claudeUsage(100, 0, 0, 50), "claude-opus-5-6"),
				claudeAssistantLine("msg_wf1", now + 1_000, claudeUsage(200, 0, 0, 80), "claude-sonnet-5-6"),
			),
		);
		await writeFile(
			join(workflowDir, "journal.jsonl"),
			jsonl(claudeAssistantLine("msg_journal", now + 2_000, claudeUsage(9_999, 0, 0, 9_999), "claude-opus-5-6")),
		);
		const database = openDatabase(directory);
		const collect = createDailyWorkProgressTokenUsageCollector({ database, now: () => now });
		const inventory = {
			sourcesByIdentityKey: {
				claudeNested: source({ transcriptPath: mainPath, nativeSessionId: "session-nested" }),
			},
			activeIdentityKeys: ["claudeNested"],
		};
		const first = await collect(inventory);
		expect(first.insertedRequestCount).toBe(2);

		// 仅在嵌套目录 wf_42 内新增第二个子代理文件，不改动父目录 subagents/。
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
		await writeFile(
			join(workflowDir, "agent-sub2.jsonl"),
			jsonl(claudeAssistantLine("msg_wf2", now + 3_000, claudeUsage(300, 0, 0, 100), "claude-opus-5-6")),
		);
		const second = await collect(inventory);
		expect(second.insertedRequestCount).toBe(1);

		const summary = buildDailyWorkProgressTokenUsageSummary({
			request: { workspaceId: "project", dateKey: "2026-10-23", timeZone: "UTC" },
			workDayStartMinuteOfDay: 240,
			nowEpochMs: now + 5_000,
			quarterHourRows: database.queryQuarterHourAggregates({ workspaceIds: ["project"], fromEpochMs: 0 }),
			minuteRows: database.queryMinuteAggregates({ workspaceIds: ["project"], fromEpochMs: 0 }),
			earliestBucketStartEpochMs: database.readEarliestBucketStartEpochMs(["project"]),
			coverageWarnings: [],
			backfillPending: false,
		});
		expect(summary.today.requestCount).toBe(3);
		expect(summary.today.totalTokens).toBe(150 + 280 + 400);
		expect(summary.today.unpricedTokens).toBe(0);
		expect(summary.today.estimatedCostUsd).toBeGreaterThan(0);
	});
	it("Claude：单个不可读嵌套子目录不阻断主转录与其余子代理，权限恢复后立即补采并清除覆盖告警", async () => {
		const directory = await createDirectory("token-usage-claude-unreadable-subdir-");
		const mainPath = join(directory, "session-perm.jsonl");
		const okDir = join(directory, "session-perm", "subagents", "workflows", "wf_ok");
		const blockedDir = join(directory, "session-perm", "subagents", "workflows", "wf_blocked");
		await mkdir(okDir, { recursive: true });
		await mkdir(blockedDir, { recursive: true });
		await writeFile(
			mainPath,
			jsonl(claudeAssistantLine("msg_main_p", now, claudeUsage(100, 0, 0, 50), "claude-opus-5-6")),
		);
		await writeFile(
			join(okDir, "agent-ok.jsonl"),
			jsonl(claudeAssistantLine("msg_ok_p", now + 1_000, claudeUsage(200, 0, 0, 50), "claude-sonnet-5-6")),
		);
		await writeFile(
			join(blockedDir, "agent-blocked.jsonl"),
			jsonl(claudeAssistantLine("msg_blocked_p", now + 2_000, claudeUsage(300, 0, 0, 50), "claude-opus-5-6")),
		);
		const database = openDatabase(directory);
		const collect = createDailyWorkProgressTokenUsageCollector({ database, now: () => now });
		const inventory = {
			sourcesByIdentityKey: {
				claudePerm: source({ transcriptPath: mainPath, nativeSessionId: "session-perm" }),
			},
			activeIdentityKeys: ["claudePerm"],
		};
		await chmod(blockedDir, 0o000);
		try {
			const first = await collect(inventory);
			expect(first.insertedRequestCount).toBe(2);
			expect(first.unreadableSourceCountByWorkspaceId.get("project") ?? 0).toBe(0);
			expect(first.unreadableSubagentDirectoryCountByWorkspaceId?.get("project")).toBe(1);
			expect(first.unreadableSourceCountByTaskKey?.get("project\0task")).toBe(1);
		} finally {
			await chmod(blockedDir, 0o755);
		}
		const recovered = await collect(inventory);
		expect(recovered.insertedRequestCount).toBe(1);
		expect(recovered.unreadableSubagentDirectoryCountByWorkspaceId?.get("project") ?? 0).toBe(0);
		expect(recovered.unreadableSourceCountByTaskKey?.get("project\0task") ?? 0).toBe(0);
	});
});

describe("token 汇总的范围、存储打开与节奏", () => {
	const request = (
		overrides: Partial<DailyWorkProgressTokenUsageRequest> = {},
	): DailyWorkProgressTokenUsageRequest => ({
		dedupeKey: `claude:${Math.random()}`,
		occurredAtEpochMs: now,
		providerId: "anthropic",
		planLabel: "",
		modelId: "claude-opus-5-5",
		speed: "standard",
		inferenceGeo: "global",
		uncachedInputTokens: 100,
		cacheWrite5mInputTokens: 0,
		cacheWrite1hInputTokens: 0,
		cacheWriteUnspecifiedInputTokens: 0,
		cacheReadInputTokens: 0,
		outputTokens: 0,
		reasoningOutputTokens: 0,
		...overrides,
	});
	const commit = (
		database: DailyWorkProgressTokenUsageDatabase,
		workspaceId: string,
		requests: DailyWorkProgressTokenUsageRequest[],
	) =>
		database.commitFileIncrement({
			sourceFilePath: `/${workspaceId}/${Math.random()}.jsonl`,
			expectedCursorJson: null,
			nextCursorJson: "{}",
			workspaceId,
			requests,
			nowEpochMs: now,
		});
	const summaryRequest = { workspaceId: null, dateKey: "2026-10-23", timeZone: "UTC" };
	function createTracker(
		directory: string,
		overrides: Partial<Parameters<typeof createDailyWorkProgressTokenUsageTracker>[0]> = {},
	) {
		return createDailyWorkProgressTokenUsageTracker({
			databasePath: join(directory, "token-usage.sqlite3"),
			disabled: false,
			now: () => now,
			runMeasured: (operation) => operation(),
			...overrides,
		});
	}
	it("全部项目只汇总已登记项目；单项目的覆盖起点与 7 日均只看该项目自己的记录", async () => {
		const directory = await createDirectory("token-usage-scope-");
		const database = openDatabase(directory);
		await commit(database, "a", [request({ occurredAtEpochMs: now - 20 * 86_400_000 }), request()]);
		await commit(database, "b", [request({ uncachedInputTokens: 7 })]);
		await commit(database, "unregistered", [request({ uncachedInputTokens: 1_000 })]);
		const tracker = createTracker(directory);
		try {
			const all = tracker.getSummary(summaryRequest, 240, ["a", "b"]);
			expect(all.today.totalTokens).toBe(107);
			expect(all.sevenDayAverage).not.toBeNull();
			const onlyB = tracker.getSummary({ ...summaryRequest, workspaceId: "b" }, 240, ["a", "b"]);
			expect(onlyB.today.totalTokens).toBe(7);
			expect(onlyB.coverageStartDateKey).toBe("2026-10-23");
			expect(onlyB.sevenDayAverage).toBeNull();
		} finally {
			tracker.close();
		}
	});
	it("建库时短暂忙下一轮重试；关闭后不再重新打开存储", async () => {
		const directory = await createDirectory("token-usage-open-");
		let attempts = 0;
		const tracker = createTracker(directory, {
			openDatabase: (path) => {
				attempts += 1;
				if (attempts === 1) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
				return openDailyWorkProgressTokenUsageDatabase(path);
			},
		});
		expect(tracker.getSummary(summaryRequest, 240, []).status).toBe("unavailable");
		expect(tracker.getSummary(summaryRequest, 240, []).status).toBe("ready");
		tracker.close();
		expect(tracker.getSummary(summaryRequest, 240, []).status).toBe("unavailable");
		expect(attempts).toBe(2);
	});
	it("两次采集之间至少间隔最短时长；实时写入不让历史部分重算，回填更早的数据才重算", async () => {
		const directory = await createDirectory("token-usage-cadence-");
		let collections = 0;
		let historyQueries = 0;
		let nextResult = { inserted: 0, earliest: null as number | null };
		const tracker = createTracker(directory, {
			minimumRefreshIntervalMs: 60_000,
			openDatabase: (path) => {
				const opened = openDailyWorkProgressTokenUsageDatabase(path);
				databases.push(opened);
				return {
					...opened,
					queryQuarterHourAggregates: (range) => {
						if (range.toEpochMs !== undefined) historyQueries += 1;
						return opened.queryQuarterHourAggregates(range);
					},
				};
			},
			createCollector: () => async () => {
				collections += 1;
				return {
					insertedRequestCount: nextResult.inserted,
					earliestInsertedOccurredAtEpochMs: nextResult.earliest,
					hasPendingBackfill: false,
					unsupportedAgentIdsByWorkspaceId: new Map(),
					oversizedLinesSkippedByWorkspaceId: new Map(),
					unreadableSourceCountByWorkspaceId: new Map(),
					missingSourceCountByWorkspaceId: new Map(),
				};
			},
		});
		const inventory = { sourcesByIdentityKey: {}, activeIdentityKeys: [] };
		try {
			await tracker.refresh(inventory);
			await tracker.refresh(inventory);
			expect(collections).toBe(1);
			tracker.getSummary(summaryRequest, 240, ["a"]);
			expect(historyQueries).toBe(1);
			const cadenceFree = createTracker(directory, {
				minimumRefreshIntervalMs: 0,
				openDatabase: (path) => {
					const opened = openDailyWorkProgressTokenUsageDatabase(path);
					databases.push(opened);
					return {
						...opened,
						queryQuarterHourAggregates: (range) => {
							if (range.toEpochMs !== undefined) historyQueries += 1;
							return opened.queryQuarterHourAggregates(range);
						},
					};
				},
				createCollector: () => async () => ({
					insertedRequestCount: nextResult.inserted,
					earliestInsertedOccurredAtEpochMs: nextResult.earliest,
					hasPendingBackfill: false,
					unsupportedAgentIdsByWorkspaceId: new Map(),
					oversizedLinesSkippedByWorkspaceId: new Map(),
					unreadableSourceCountByWorkspaceId: new Map(),
					missingSourceCountByWorkspaceId: new Map(),
				}),
			});
			historyQueries = 0;
			await cadenceFree.refresh(inventory);
			cadenceFree.getSummary(summaryRequest, 240, ["a"]);
			nextResult = { inserted: 1, earliest: now - 60_000 };
			await cadenceFree.refresh(inventory);
			cadenceFree.getSummary(summaryRequest, 240, ["a"]);
			expect(historyQueries).toBe(1);
			nextResult = { inserted: 1, earliest: now - 30 * 86_400_000 };
			await cadenceFree.refresh(inventory);
			cadenceFree.getSummary(summaryRequest, 240, ["a"]);
			expect(historyQueries).toBe(2);
			cadenceFree.close();
		} finally {
			tracker.close();
		}
	});
});
