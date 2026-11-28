import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate, setTimeout as waitBeforeRetry } from "node:timers/promises";
import Database from "better-sqlite3";

// 今日进展的 token 用量是可从原生转录重建的派生数据，独立存进 SQLite：
//   - 逐请求的去重键让多个运行时、重启与 fork 复制的记录都只计一次；
//   - 聚合表按 UTC 15 分钟分桶。时区偏移与日界线都是 15 分钟的整数倍，任何一桶都不会跨工作日；
//   - 文件名带版本号。升 schema 时换新文件从头回填，新旧运行时不争抢同一次迁移。
// 写事务照搬 locked-file-system：timeout 0 + BEGIN IMMEDIATE，忙时异步退避，绝不在主线程同步等待锁。

export const DAILY_WORK_PROGRESS_TOKEN_USAGE_DATABASE_FILE_NAME = "token-usage-v1.sqlite3";
/** 去重键与聚合保留期，比读取窗口多留两天，避免边界上的记录被裁剪后重新计入。 */
export const DAILY_WORK_PROGRESS_TOKEN_USAGE_RETENTION_DAYS = 402;
const MINUTE_BUCKET_RETENTION_MINUTES = 48 * 60;
const QUARTER_HOUR_MINUTES = 15;
const MAXIMUM_BUSY_RETRIES = 12;

export type DailyWorkProgressTokenUsagePromptSizeClass = "up_to_100k" | "up_to_272k" | "over_272k";

/** 单次模型请求的用量；output 已含 reasoning，reasoning 只是其中的拆分。 */
export interface DailyWorkProgressTokenUsageRequest {
	dedupeKey: string;
	occurredAtEpochMs: number;
	providerId: string;
	planLabel: string;
	modelId: string;
	speed: string;
	inferenceGeo: string;
	uncachedInputTokens: number;
	cacheWrite5mInputTokens: number;
	cacheWrite1hInputTokens: number;
	cacheWriteUnspecifiedInputTokens: number;
	cacheReadInputTokens: number;
	outputTokens: number;
	reasoningOutputTokens: number;
}

export interface DailyWorkProgressTokenUsageAggregateRow {
	bucketStartEpochMs: number;
	workspaceId: string;
	providerId: string;
	planLabel: string;
	modelId: string;
	speed: string;
	inferenceGeo: string;
	promptSizeClass: DailyWorkProgressTokenUsagePromptSizeClass;
	uncachedInputTokens: number;
	cacheWrite5mInputTokens: number;
	cacheWrite1hInputTokens: number;
	cacheWriteUnspecifiedInputTokens: number;
	cacheReadInputTokens: number;
	outputTokens: number;
	reasoningOutputTokens: number;
	requestCount: number;
}

export interface DailyWorkProgressTokenUsageFileIncrementCommit {
	sourceFilePath: string;
	/** 读取开始时库里的 cursor 原文；别的运行时已推进时不覆盖它，插入仍按去重键幂等。 */
	expectedCursorJson: string | null;
	nextCursorJson: string;
	workspaceId: string;
	requests: readonly DailyWorkProgressTokenUsageRequest[];
	nowEpochMs: number;
}

export interface DailyWorkProgressTokenUsageQueryRange {
	workspaceIds: readonly string[];
	fromEpochMs: number;
	/** 不含；省略表示到最新。 */
	toEpochMs?: number;
}

export interface DailyWorkProgressTokenUsageDatabase {
	readCursorJson(sourceFilePath: string): string | null;
	commitFileIncrement(commit: DailyWorkProgressTokenUsageFileIncrementCommit): Promise<{
		insertedRequestCount: number;
		duplicateRequestCount: number;
		cursorAdvanced: boolean;
		/** 本次新插入请求里最早的发生时刻；用于判断历史聚合缓存是否失效。 */
		earliestInsertedOccurredAtEpochMs: number | null;
	}>;
	/** 其他连接提交后变化；本连接自己的提交不改变它。 */
	readDataVersion(): number;
	/** 在 SQL 里先按项目范围过滤并合并各项目，返回的 workspaceId 为空串。 */
	queryQuarterHourAggregates(range: DailyWorkProgressTokenUsageQueryRange): DailyWorkProgressTokenUsageAggregateRow[];
	queryMinuteAggregates(range: DailyWorkProgressTokenUsageQueryRange): DailyWorkProgressTokenUsageAggregateRow[];
	readEarliestBucketStartEpochMs(workspaceIds: readonly string[]): number | null;
	prune(nowEpochMs: number): Promise<void>;
	close(): void;
}

export function classifyDailyWorkProgressTokenUsagePromptSize(
	request: Pick<
		DailyWorkProgressTokenUsageRequest,
		| "uncachedInputTokens"
		| "cacheWrite5mInputTokens"
		| "cacheWrite1hInputTokens"
		| "cacheWriteUnspecifiedInputTokens"
		| "cacheReadInputTokens"
	>,
): DailyWorkProgressTokenUsagePromptSizeClass {
	const promptTokens =
		request.uncachedInputTokens +
		request.cacheWrite5mInputTokens +
		request.cacheWrite1hInputTokens +
		request.cacheWriteUnspecifiedInputTokens +
		request.cacheReadInputTokens;
	return promptTokens > 272_000 ? "over_272k" : promptTokens > 100_000 ? "up_to_272k" : "up_to_100k";
}

/** 64 位去重键；百万级请求下碰撞概率可忽略。 */
function hashDedupeKey(dedupeKey: string): bigint {
	return createHash("sha256").update(dedupeKey).digest().readBigInt64BE(0);
}

const DIMENSION_COLUMNS =
	"workspace_id, provider_id, plan_label, model_id, speed, inference_geo, prompt_size_class" as const;
const MEASURE_COLUMNS = [
	"uncached_input_tokens",
	"cache_write_5m_input_tokens",
	"cache_write_1h_input_tokens",
	"cache_write_unspecified_input_tokens",
	"cache_read_input_tokens",
	"output_tokens",
	"reasoning_output_tokens",
	"request_count",
] as const;

function createAggregateTableStatement(table: string): string {
	return `CREATE TABLE IF NOT EXISTS ${table} (
		bucket_start_minute INTEGER NOT NULL,
		workspace_id TEXT NOT NULL,
		provider_id TEXT NOT NULL,
		plan_label TEXT NOT NULL,
		model_id TEXT NOT NULL,
		speed TEXT NOT NULL,
		inference_geo TEXT NOT NULL,
		prompt_size_class TEXT NOT NULL,
		${MEASURE_COLUMNS.map((column) => `${column} INTEGER NOT NULL DEFAULT 0`).join(",\n\t\t")},
		PRIMARY KEY (bucket_start_minute, ${DIMENSION_COLUMNS})
	) WITHOUT ROWID`;
}
/** 按项目范围过滤后合并各项目；时间范围为 [from, to)，单位分钟。 */
function createScopedAggregateQuery(table: string): string {
	return `SELECT bucket_start_minute, '' AS workspace_id, provider_id, plan_label, model_id, speed, inference_geo,
			prompt_size_class, ${MEASURE_COLUMNS.map((column) => `SUM(${column}) AS ${column}`).join(", ")}
		FROM ${table}
		WHERE bucket_start_minute >= ? AND bucket_start_minute < ? AND workspace_id IN (SELECT value FROM json_each(?))
		GROUP BY bucket_start_minute, provider_id, plan_label, model_id, speed, inference_geo, prompt_size_class`;
}
function createAggregateUpsertStatement(table: string): string {
	return `INSERT INTO ${table} (bucket_start_minute, ${DIMENSION_COLUMNS}, ${MEASURE_COLUMNS.join(", ")})
		VALUES (@bucketStartMinute, @workspaceId, @providerId, @planLabel, @modelId, @speed, @inferenceGeo, @promptSizeClass,
			@uncachedInputTokens, @cacheWrite5mInputTokens, @cacheWrite1hInputTokens, @cacheWriteUnspecifiedInputTokens,
			@cacheReadInputTokens, @outputTokens, @reasoningOutputTokens, 1)
		ON CONFLICT (bucket_start_minute, ${DIMENSION_COLUMNS}) DO UPDATE SET
		${MEASURE_COLUMNS.map((column) => `${column} = ${column} + excluded.${column}`).join(",\n\t\t")}`;
}

interface AggregateDatabaseRow {
	bucket_start_minute: number;
	workspace_id: string;
	provider_id: string;
	plan_label: string;
	model_id: string;
	speed: string;
	inference_geo: string;
	prompt_size_class: DailyWorkProgressTokenUsagePromptSizeClass;
	uncached_input_tokens: number;
	cache_write_5m_input_tokens: number;
	cache_write_1h_input_tokens: number;
	cache_write_unspecified_input_tokens: number;
	cache_read_input_tokens: number;
	output_tokens: number;
	reasoning_output_tokens: number;
	request_count: number;
}
function mapAggregateRow(row: AggregateDatabaseRow): DailyWorkProgressTokenUsageAggregateRow {
	return {
		bucketStartEpochMs: row.bucket_start_minute * 60_000,
		workspaceId: row.workspace_id,
		providerId: row.provider_id,
		planLabel: row.plan_label,
		modelId: row.model_id,
		speed: row.speed,
		inferenceGeo: row.inference_geo,
		promptSizeClass: row.prompt_size_class,
		uncachedInputTokens: row.uncached_input_tokens,
		cacheWrite5mInputTokens: row.cache_write_5m_input_tokens,
		cacheWrite1hInputTokens: row.cache_write_1h_input_tokens,
		cacheWriteUnspecifiedInputTokens: row.cache_write_unspecified_input_tokens,
		cacheReadInputTokens: row.cache_read_input_tokens,
		outputTokens: row.output_tokens,
		reasoningOutputTokens: row.reasoning_output_tokens,
		requestCount: row.request_count,
	};
}

function readRangeParameters(range: DailyWorkProgressTokenUsageQueryRange): [number, number, string] {
	return [
		Math.floor(range.fromEpochMs / 60_000),
		range.toEpochMs === undefined ? Number.MAX_SAFE_INTEGER : Math.ceil(range.toEpochMs / 60_000),
		JSON.stringify(range.workspaceIds),
	];
}

export function openDailyWorkProgressTokenUsageDatabase(databasePath: string): DailyWorkProgressTokenUsageDatabase {
	mkdirSync(dirname(databasePath), { recursive: true });
	const database = new Database(databasePath, { timeout: 0 });
	try {
		database.pragma("journal_mode = WAL");
		database.pragma("synchronous = NORMAL");
		database.exec(`
			CREATE TABLE IF NOT EXISTS request_dedupe_keys (
				key_hash INTEGER PRIMARY KEY,
				occurred_minute INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS request_dedupe_keys_by_occurred_minute ON request_dedupe_keys (occurred_minute);
			CREATE TABLE IF NOT EXISTS source_file_cursors (
				source_file_path TEXT PRIMARY KEY,
				cursor_json TEXT NOT NULL,
				updated_at_epoch_ms INTEGER NOT NULL
			) WITHOUT ROWID;
			${createAggregateTableStatement("minute_buckets")};
			${createAggregateTableStatement("quarter_hour_buckets")};
		`);
	} catch (error) {
		database.close();
		throw error;
	}
	const statements = {
		readCursor: database.prepare<[string], { cursor_json: string }>(
			"SELECT cursor_json FROM source_file_cursors WHERE source_file_path = ?",
		),
		writeCursor: database.prepare(
			`INSERT INTO source_file_cursors (source_file_path, cursor_json, updated_at_epoch_ms) VALUES (?, ?, ?)
			ON CONFLICT (source_file_path) DO UPDATE SET cursor_json = excluded.cursor_json, updated_at_epoch_ms = excluded.updated_at_epoch_ms`,
		),
		insertDedupeKey: database.prepare(
			"INSERT OR IGNORE INTO request_dedupe_keys (key_hash, occurred_minute) VALUES (?, ?)",
		),
		upsertMinute: database.prepare(createAggregateUpsertStatement("minute_buckets")),
		upsertQuarterHour: database.prepare(createAggregateUpsertStatement("quarter_hour_buckets")),
		queryMinutes: database.prepare<[number, number, string], AggregateDatabaseRow>(
			createScopedAggregateQuery("minute_buckets"),
		),
		queryQuarterHours: database.prepare<[number, number, string], AggregateDatabaseRow>(
			createScopedAggregateQuery("quarter_hour_buckets"),
		),
		earliestQuarterHour: database.prepare<[string], { earliest: number | null }>(
			"SELECT MIN(bucket_start_minute) AS earliest FROM quarter_hour_buckets WHERE workspace_id IN (SELECT value FROM json_each(?))",
		),
		pruneDedupeKeys: database.prepare("DELETE FROM request_dedupe_keys WHERE occurred_minute < ?"),
		pruneMinutes: database.prepare("DELETE FROM minute_buckets WHERE bucket_start_minute < ?"),
		pruneQuarterHours: database.prepare("DELETE FROM quarter_hour_buckets WHERE bucket_start_minute < ?"),
	};
	async function runImmediateTransaction<T>(operation: () => T): Promise<T> {
		for (let attempt = 0; ; attempt += 1) {
			try {
				database.exec("BEGIN IMMEDIATE");
				break;
			} catch (error) {
				const code = (error as { code?: string }).code;
				if ((code !== "SQLITE_BUSY" && code !== "SQLITE_LOCKED") || attempt >= MAXIMUM_BUSY_RETRIES) throw error;
				await waitBeforeRetry(Math.min(25 * 2 ** attempt, 2_000) * (1 + Math.random()));
			}
		}
		try {
			const result = operation();
			database.exec("COMMIT");
			return result;
		} catch (error) {
			if (database.inTransaction) database.exec("ROLLBACK");
			throw error;
		}
	}
	return {
		readCursorJson(sourceFilePath) {
			return statements.readCursor.get(sourceFilePath)?.cursor_json ?? null;
		},
		async commitFileIncrement(commit) {
			return runImmediateTransaction(() => {
				let insertedRequestCount = 0;
				let earliestInsertedOccurredAtEpochMs: number | null = null;
				const minuteCutoff = Math.floor(commit.nowEpochMs / 60_000) - MINUTE_BUCKET_RETENTION_MINUTES;
				for (const request of commit.requests) {
					const occurredMinute = Math.floor(request.occurredAtEpochMs / 60_000);
					if (statements.insertDedupeKey.run(hashDedupeKey(request.dedupeKey), occurredMinute).changes === 0)
						continue;
					insertedRequestCount += 1;
					earliestInsertedOccurredAtEpochMs = Math.min(
						earliestInsertedOccurredAtEpochMs ?? request.occurredAtEpochMs,
						request.occurredAtEpochMs,
					);
					const parameters = {
						workspaceId: commit.workspaceId,
						providerId: request.providerId,
						planLabel: request.planLabel,
						modelId: request.modelId,
						speed: request.speed,
						inferenceGeo: request.inferenceGeo,
						promptSizeClass: classifyDailyWorkProgressTokenUsagePromptSize(request),
						uncachedInputTokens: request.uncachedInputTokens,
						cacheWrite5mInputTokens: request.cacheWrite5mInputTokens,
						cacheWrite1hInputTokens: request.cacheWrite1hInputTokens,
						cacheWriteUnspecifiedInputTokens: request.cacheWriteUnspecifiedInputTokens,
						cacheReadInputTokens: request.cacheReadInputTokens,
						outputTokens: request.outputTokens,
						reasoningOutputTokens: request.reasoningOutputTokens,
					};
					statements.upsertQuarterHour.run({
						...parameters,
						bucketStartMinute: occurredMinute - (occurredMinute % QUARTER_HOUR_MINUTES),
					});
					if (occurredMinute >= minuteCutoff)
						statements.upsertMinute.run({ ...parameters, bucketStartMinute: occurredMinute });
				}
				const storedCursorJson = statements.readCursor.get(commit.sourceFilePath)?.cursor_json ?? null;
				const cursorAdvanced = storedCursorJson === commit.expectedCursorJson;
				if (cursorAdvanced)
					statements.writeCursor.run(commit.sourceFilePath, commit.nextCursorJson, commit.nowEpochMs);
				return {
					insertedRequestCount,
					duplicateRequestCount: commit.requests.length - insertedRequestCount,
					cursorAdvanced,
					earliestInsertedOccurredAtEpochMs,
				};
			});
		},
		readDataVersion() {
			return database.pragma("data_version", { simple: true }) as number;
		},
		queryQuarterHourAggregates(range) {
			return statements.queryQuarterHours.all(...readRangeParameters(range)).map(mapAggregateRow);
		},
		queryMinuteAggregates(range) {
			return statements.queryMinutes.all(...readRangeParameters(range)).map(mapAggregateRow);
		},
		readEarliestBucketStartEpochMs(workspaceIds) {
			const earliest = statements.earliestQuarterHour.get(JSON.stringify(workspaceIds))?.earliest ?? null;
			return earliest === null ? null : earliest * 60_000;
		},
		async prune(nowEpochMs) {
			const nowMinute = Math.floor(nowEpochMs / 60_000);
			const retentionCutoff = nowMinute - DAILY_WORK_PROGRESS_TOKEN_USAGE_RETENTION_DAYS * 24 * 60;
			await runImmediateTransaction(() => {
				statements.pruneDedupeKeys.run(retentionCutoff);
				statements.pruneQuarterHours.run(retentionCutoff);
				statements.pruneMinutes.run(nowMinute - MINUTE_BUCKET_RETENTION_MINUTES);
			});
			await setImmediate();
		},
		close() {
			database.close();
		},
	};
}
