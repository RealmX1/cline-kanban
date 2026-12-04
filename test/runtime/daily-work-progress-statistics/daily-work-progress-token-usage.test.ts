import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { estimateDailyWorkProgressTokenUsageCostUsd } from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-pricing";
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
				kimi: source({ sourceAgentId: "kimi", transcriptPath: join(directory, "kimi.jsonl") }),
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
		expect([...(resultA.unsupportedAgentIdsByWorkspaceId.get("project") ?? [])]).toEqual(["kimi"]);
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
	});
	it("不在价目快照中的型号与别名返回未定价", () => {
		expect(estimateDailyWorkProgressTokenUsageCostUsd({ ...quantity, modelId: "opus", outputTokens: 1 })).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({ ...quantity, providerId: "moonshot", outputTokens: 1 }),
		).toBeNull();
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...quantity,
				modelId: "claude-sonnet-5-5",
				speed: "fast",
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
		expect(
			estimateDailyWorkProgressTokenUsageCostUsd({
				...(custom.requests[0] as DailyWorkProgressTokenUsageRequest),
				providerId: "openai",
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
