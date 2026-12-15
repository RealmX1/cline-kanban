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

export const DAILY_WORK_PROGRESS_TOKEN_USAGE_DATABASE_FILE_NAME = "token-usage-v2.sqlite3";
/** 去重键与聚合保留期，比读取窗口多留两天，避免边界上的记录被裁剪后重新计入。 */
export const DAILY_WORK_PROGRESS_TOKEN_USAGE_RETENTION_DAYS = 402;
const MINUTE_BUCKET_RETENTION_MINUTES = 48 * 60;
const QUARTER_HOUR_MINUTES = 15;
const MAXIMUM_BUSY_RETRIES = 12;

export type DailyWorkProgressTokenUsagePromptSizeClass = "up_to_100k" | "up_to_272k" | "over_272k";
export type DailyWorkProgressTokenUsageAttributionScope = "direct_managed_session" | "agent_spawned_subagent";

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
	/** 单条记录若明确来自 sidechain 或非 main 子代理，标记为 true 以便与直接管理会话分桶隔离。 */
	isSubagentRequest?: boolean;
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

export interface DailyWorkProgressTokenUsageTaskSessionLifetimeRow {
	workspaceId: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
	conversationSessionId: string;
	attributionScope: DailyWorkProgressTokenUsageAttributionScope;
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
	lastOccurredAtEpochMs: number;
}

export interface DailyWorkProgressTokenUsageTaskSessionMinuteRow
	extends DailyWorkProgressTokenUsageTaskSessionLifetimeRow {
	bucketStartEpochMs: number;
}

export interface DailyWorkProgressTokenUsageFileIncrementCommit {
	sourceFilePath: string;
	/** 读取开始时库里的 cursor 原文；别的运行时已推进时不覆盖它，插入仍按去重键幂等。 */
	expectedCursorJson: string | null;
	nextCursorJson: string;
	workspaceId: string;
	taskId?: string;
	taskIncarnationCreatedAtEpochMs?: number;
	conversationSessionId?: string;
	attributionScope?: DailyWorkProgressTokenUsageAttributionScope;
	requests: readonly DailyWorkProgressTokenUsageRequest[];
	nowEpochMs: number;
}

export interface DailyWorkProgressTokenUsageQueryRange {
	workspaceIds: readonly string[];
	fromEpochMs: number;
	/** 不含；省略表示到最新。 */
	toEpochMs?: number;
}

export interface DailyWorkProgressTokenUsageTaskSessionQuery {
	workspaceIds: readonly string[];
	taskId?: string;
	taskIncarnationCreatedAtEpochMs?: number;
	attributionScope?: DailyWorkProgressTokenUsageAttributionScope;
}

export interface DailyWorkProgressTokenUsageTaskSessionMinuteQuery extends DailyWorkProgressTokenUsageTaskSessionQuery {
	fromEpochMs: number;
	/** 不含；省略表示到最新。 */
	toEpochMs?: number;
}

export interface DailyWorkProgressTokenUsageDatabase {
	readCursorJson(sourceFilePath: string): string | null;
	/** 持久化并合并读取由账本/摘要发现的侧会话不可变诞生时间，重启后不丢失 fork 边界。 */
	syncSideSessionOriginBounds(
		knownBoundsByIdentityKey: Readonly<Record<string, number>>,
	): Promise<Record<string, number>>;
	/** 合并重复项目导致任务迁入新 workspaceId 时，将同文件此前归属旧项目的任务桶迁移至新项目。 */
	rebindSourceFileWorkspaceIfMoved(input: {
		sourceFilePath: string;
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs: number;
		nowEpochMs: number;
		isOldWorkspaceStillOwningTask?: (oldWorkspaceId: string, taskId: string, incarnation: number) => boolean;
	}): Promise<boolean>;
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
	queryTaskSessionLifetimeAggregates(
		query: DailyWorkProgressTokenUsageTaskSessionQuery,
	): DailyWorkProgressTokenUsageTaskSessionLifetimeRow[];
	queryTaskSessionMinuteAggregates(
		query: DailyWorkProgressTokenUsageTaskSessionMinuteQuery,
	): DailyWorkProgressTokenUsageTaskSessionMinuteRow[];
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

const TASK_SESSION_DIMENSION_COLUMNS =
	"workspace_id, task_id, task_incarnation_created_at_epoch_ms, conversation_session_id, attribution_scope, provider_id, plan_label, model_id, speed, inference_geo, prompt_size_class" as const;

function createTaskSessionLifetimeTableStatement(): string {
	return `CREATE TABLE IF NOT EXISTS task_session_lifetime_buckets (
		workspace_id TEXT NOT NULL,
		task_id TEXT NOT NULL,
		task_incarnation_created_at_epoch_ms INTEGER NOT NULL,
		conversation_session_id TEXT NOT NULL,
		attribution_scope TEXT NOT NULL,
		provider_id TEXT NOT NULL,
		plan_label TEXT NOT NULL,
		model_id TEXT NOT NULL,
		speed TEXT NOT NULL,
		inference_geo TEXT NOT NULL,
		prompt_size_class TEXT NOT NULL,
		${MEASURE_COLUMNS.map((column) => `${column} INTEGER NOT NULL DEFAULT 0`).join(",\n\t\t")},
		last_occurred_at_epoch_ms INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (${TASK_SESSION_DIMENSION_COLUMNS})
	) WITHOUT ROWID`;
}

function createTaskSessionMinuteTableStatement(): string {
	return `CREATE TABLE IF NOT EXISTS task_session_minute_buckets (
		workspace_id TEXT NOT NULL,
		task_id TEXT NOT NULL,
		task_incarnation_created_at_epoch_ms INTEGER NOT NULL,
		bucket_start_minute INTEGER NOT NULL,
		conversation_session_id TEXT NOT NULL,
		attribution_scope TEXT NOT NULL,
		provider_id TEXT NOT NULL,
		plan_label TEXT NOT NULL,
		model_id TEXT NOT NULL,
		speed TEXT NOT NULL,
		inference_geo TEXT NOT NULL,
		prompt_size_class TEXT NOT NULL,
		${MEASURE_COLUMNS.map((column) => `${column} INTEGER NOT NULL DEFAULT 0`).join(",\n\t\t")},
		last_occurred_at_epoch_ms INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (
			workspace_id, task_id, task_incarnation_created_at_epoch_ms, bucket_start_minute,
			conversation_session_id, attribution_scope, provider_id, plan_label, model_id, speed, inference_geo, prompt_size_class
		)
	) WITHOUT ROWID`;
}

function createTaskSessionLifetimeUpsertStatement(): string {
	return `INSERT INTO task_session_lifetime_buckets (${TASK_SESSION_DIMENSION_COLUMNS}, ${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms)
		VALUES (@workspaceId, @taskId, @taskIncarnationCreatedAtEpochMs, @conversationSessionId, @attributionScope,
			@providerId, @planLabel, @modelId, @speed, @inferenceGeo, @promptSizeClass,
			@uncachedInputTokens, @cacheWrite5mInputTokens, @cacheWrite1hInputTokens, @cacheWriteUnspecifiedInputTokens,
			@cacheReadInputTokens, @outputTokens, @reasoningOutputTokens, 1, @occurredAtEpochMs)
		ON CONFLICT (${TASK_SESSION_DIMENSION_COLUMNS}) DO UPDATE SET
		${MEASURE_COLUMNS.map((column) => `${column} = ${column} + excluded.${column}`).join(",\n\t\t")},
		last_occurred_at_epoch_ms = MAX(last_occurred_at_epoch_ms, excluded.last_occurred_at_epoch_ms)`;
}

function createTaskSessionMinuteUpsertStatement(): string {
	return `INSERT INTO task_session_minute_buckets (bucket_start_minute, ${TASK_SESSION_DIMENSION_COLUMNS}, ${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms)
		VALUES (@bucketStartMinute, @workspaceId, @taskId, @taskIncarnationCreatedAtEpochMs, @conversationSessionId, @attributionScope,
			@providerId, @planLabel, @modelId, @speed, @inferenceGeo, @promptSizeClass,
			@uncachedInputTokens, @cacheWrite5mInputTokens, @cacheWrite1hInputTokens, @cacheWriteUnspecifiedInputTokens,
			@cacheReadInputTokens, @outputTokens, @reasoningOutputTokens, 1, @occurredAtEpochMs)
		ON CONFLICT (
			workspace_id, task_id, task_incarnation_created_at_epoch_ms, bucket_start_minute,
			conversation_session_id, attribution_scope, provider_id, plan_label, model_id, speed, inference_geo, prompt_size_class
		) DO UPDATE SET
		${MEASURE_COLUMNS.map((column) => `${column} = ${column} + excluded.${column}`).join(",\n\t\t")},
		last_occurred_at_epoch_ms = MAX(last_occurred_at_epoch_ms, excluded.last_occurred_at_epoch_ms)`;
}

interface TaskSessionLifetimeDatabaseRow {
	workspace_id: string;
	task_id: string;
	task_incarnation_created_at_epoch_ms: number;
	conversation_session_id: string;
	attribution_scope: DailyWorkProgressTokenUsageAttributionScope;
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
	last_occurred_at_epoch_ms: number;
}

interface TaskSessionMinuteDatabaseRow extends TaskSessionLifetimeDatabaseRow {
	bucket_start_minute: number;
}

function mapTaskSessionLifetimeRow(
	row: TaskSessionLifetimeDatabaseRow,
): DailyWorkProgressTokenUsageTaskSessionLifetimeRow {
	return {
		workspaceId: row.workspace_id,
		taskId: row.task_id,
		taskIncarnationCreatedAtEpochMs: row.task_incarnation_created_at_epoch_ms,
		conversationSessionId: row.conversation_session_id,
		attributionScope: row.attribution_scope,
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
		lastOccurredAtEpochMs: row.last_occurred_at_epoch_ms,
	};
}

function mapTaskSessionMinuteRow(row: TaskSessionMinuteDatabaseRow): DailyWorkProgressTokenUsageTaskSessionMinuteRow {
	return {
		...mapTaskSessionLifetimeRow(row),
		bucketStartEpochMs: row.bucket_start_minute * 60_000,
	};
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
			CREATE TABLE IF NOT EXISTS task_lifetime_dedupe_keys (
				key_hash INTEGER PRIMARY KEY
			) WITHOUT ROWID;
			CREATE TABLE IF NOT EXISTS side_session_origin_bounds (
				identity_key TEXT PRIMARY KEY,
				side_session_created_at_epoch_ms INTEGER NOT NULL
			) WITHOUT ROWID;
			CREATE TABLE IF NOT EXISTS source_file_cursors (
				source_file_path TEXT PRIMARY KEY,
				cursor_json TEXT NOT NULL,
				updated_at_epoch_ms INTEGER NOT NULL,
				last_workspace_id TEXT NOT NULL DEFAULT '',
				last_task_id TEXT NOT NULL DEFAULT '',
				last_task_incarnation_created_at_epoch_ms INTEGER NOT NULL DEFAULT 0
			) WITHOUT ROWID;
			${createAggregateTableStatement("minute_buckets")};
			${createAggregateTableStatement("quarter_hour_buckets")};
			${createTaskSessionLifetimeTableStatement()};
			${createTaskSessionMinuteTableStatement()};
			CREATE INDEX IF NOT EXISTS task_session_minute_buckets_by_minute ON task_session_minute_buckets (bucket_start_minute);
			CREATE INDEX IF NOT EXISTS task_session_minute_buckets_by_workspace_minute ON task_session_minute_buckets (workspace_id, bucket_start_minute);
		`);
		// 幂等补列：兼容早期 v2 库缺少 cursor 归属列的情况，避免打开失败导致整套统计停用。
		const cursorColumns = new Set(
			(database.pragma("table_info(source_file_cursors)") as Array<{ name: string }>).map((column) => column.name),
		);
		if (!cursorColumns.has("last_workspace_id")) {
			database.exec("ALTER TABLE source_file_cursors ADD COLUMN last_workspace_id TEXT NOT NULL DEFAULT ''");
		}
		if (!cursorColumns.has("last_task_id")) {
			database.exec("ALTER TABLE source_file_cursors ADD COLUMN last_task_id TEXT NOT NULL DEFAULT ''");
		}
		if (!cursorColumns.has("last_task_incarnation_created_at_epoch_ms")) {
			database.exec(
				"ALTER TABLE source_file_cursors ADD COLUMN last_task_incarnation_created_at_epoch_ms INTEGER NOT NULL DEFAULT 0",
			);
		}
	} catch (error) {
		database.close();
		throw error;
	}
	const statements = {
		readCursor: database.prepare<
			[string],
			{
				cursor_json: string;
				last_workspace_id: string;
				last_task_id: string;
				last_task_incarnation_created_at_epoch_ms: number;
			}
		>(
			"SELECT cursor_json, last_workspace_id, last_task_id, last_task_incarnation_created_at_epoch_ms FROM source_file_cursors WHERE source_file_path = ?",
		),
		writeCursor: database.prepare(
			`INSERT INTO source_file_cursors (
				source_file_path, cursor_json, updated_at_epoch_ms,
				last_workspace_id, last_task_id, last_task_incarnation_created_at_epoch_ms
			) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (source_file_path) DO UPDATE SET
				cursor_json = excluded.cursor_json,
				updated_at_epoch_ms = excluded.updated_at_epoch_ms,
				last_workspace_id = CASE WHEN excluded.last_workspace_id <> '' THEN excluded.last_workspace_id ELSE source_file_cursors.last_workspace_id END,
				last_task_id = CASE WHEN excluded.last_task_id <> '' THEN excluded.last_task_id ELSE source_file_cursors.last_task_id END,
				last_task_incarnation_created_at_epoch_ms = CASE WHEN excluded.last_task_id <> '' THEN excluded.last_task_incarnation_created_at_epoch_ms ELSE source_file_cursors.last_task_incarnation_created_at_epoch_ms END`,
		),
		updateCursorWorkspace: database.prepare(
			`UPDATE source_file_cursors
			SET last_workspace_id = ?, last_task_id = ?, last_task_incarnation_created_at_epoch_ms = ?, updated_at_epoch_ms = ?
			WHERE source_file_path = ?`,
		),
		readAllSideSessionOriginBounds: database.prepare<
			[],
			{ identity_key: string; side_session_created_at_epoch_ms: number }
		>("SELECT identity_key, side_session_created_at_epoch_ms FROM side_session_origin_bounds"),
		upsertSideSessionOriginBound: database.prepare(
			`INSERT INTO side_session_origin_bounds (identity_key, side_session_created_at_epoch_ms) VALUES (?, ?)
			ON CONFLICT (identity_key) DO UPDATE SET side_session_created_at_epoch_ms = MIN(side_session_created_at_epoch_ms, excluded.side_session_created_at_epoch_ms)`,
		),
		insertDedupeKey: database.prepare(
			"INSERT OR IGNORE INTO request_dedupe_keys (key_hash, occurred_minute) VALUES (?, ?)",
		),
		insertTaskLifetimeDedupeKey: database.prepare(
			"INSERT OR IGNORE INTO task_lifetime_dedupe_keys (key_hash) VALUES (?)",
		),
		migrateTaskLifetimeWorkspace: database.prepare(
			`INSERT INTO task_session_lifetime_buckets (${TASK_SESSION_DIMENSION_COLUMNS}, ${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms)
			SELECT @newWorkspaceId, task_id, task_incarnation_created_at_epoch_ms, conversation_session_id, attribution_scope,
				provider_id, plan_label, model_id, speed, inference_geo, prompt_size_class,
				${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms
			FROM task_session_lifetime_buckets
			WHERE workspace_id = @oldWorkspaceId AND task_id = @taskId AND task_incarnation_created_at_epoch_ms = @incarnation
			ON CONFLICT (${TASK_SESSION_DIMENSION_COLUMNS}) DO UPDATE SET
				${MEASURE_COLUMNS.map((column) => `${column} = ${column} + excluded.${column}`).join(",\n\t\t\t\t")},
				last_occurred_at_epoch_ms = MAX(last_occurred_at_epoch_ms, excluded.last_occurred_at_epoch_ms)`,
		),
		deleteOldTaskLifetimeWorkspace: database.prepare(
			"DELETE FROM task_session_lifetime_buckets WHERE workspace_id = @oldWorkspaceId AND task_id = @taskId AND task_incarnation_created_at_epoch_ms = @incarnation",
		),
		migrateTaskMinuteWorkspace: database.prepare(
			`INSERT INTO task_session_minute_buckets (bucket_start_minute, ${TASK_SESSION_DIMENSION_COLUMNS}, ${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms)
			SELECT bucket_start_minute, @newWorkspaceId, task_id, task_incarnation_created_at_epoch_ms, conversation_session_id, attribution_scope,
				provider_id, plan_label, model_id, speed, inference_geo, prompt_size_class,
				${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms
			FROM task_session_minute_buckets
			WHERE workspace_id = @oldWorkspaceId AND task_id = @taskId AND task_incarnation_created_at_epoch_ms = @incarnation
			ON CONFLICT (
				workspace_id, task_id, task_incarnation_created_at_epoch_ms, bucket_start_minute,
				conversation_session_id, attribution_scope, provider_id, plan_label, model_id, speed, inference_geo, prompt_size_class
			) DO UPDATE SET
				${MEASURE_COLUMNS.map((column) => `${column} = ${column} + excluded.${column}`).join(",\n\t\t\t\t")},
				last_occurred_at_epoch_ms = MAX(last_occurred_at_epoch_ms, excluded.last_occurred_at_epoch_ms)`,
		),
		deleteOldTaskMinuteWorkspace: database.prepare(
			"DELETE FROM task_session_minute_buckets WHERE workspace_id = @oldWorkspaceId AND task_id = @taskId AND task_incarnation_created_at_epoch_ms = @incarnation",
		),
		upsertMinute: database.prepare(createAggregateUpsertStatement("minute_buckets")),
		upsertQuarterHour: database.prepare(createAggregateUpsertStatement("quarter_hour_buckets")),
		upsertTaskSessionLifetime: database.prepare(createTaskSessionLifetimeUpsertStatement()),
		upsertTaskSessionMinute: database.prepare(createTaskSessionMinuteUpsertStatement()),
		queryMinutes: database.prepare<[number, number, string], AggregateDatabaseRow>(
			createScopedAggregateQuery("minute_buckets"),
		),
		queryQuarterHours: database.prepare<[number, number, string], AggregateDatabaseRow>(
			createScopedAggregateQuery("quarter_hour_buckets"),
		),
		queryTaskSessionLifetimeByWorkspaces: database.prepare<
			[string, string | null, string | null],
			TaskSessionLifetimeDatabaseRow
		>(
			`SELECT ${TASK_SESSION_DIMENSION_COLUMNS}, ${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms
			FROM task_session_lifetime_buckets
			WHERE workspace_id IN (SELECT value FROM json_each(?))
				AND (? IS NULL OR attribution_scope = ?)`,
		),
		queryTaskSessionLifetimeByTask: database.prepare<
			[string, string, number | null, number | null, string | null, string | null],
			TaskSessionLifetimeDatabaseRow
		>(
			`SELECT ${TASK_SESSION_DIMENSION_COLUMNS}, ${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms
			FROM task_session_lifetime_buckets
			WHERE workspace_id IN (SELECT value FROM json_each(?))
				AND task_id = ?
				AND (? IS NULL OR task_incarnation_created_at_epoch_ms = ?)
				AND (? IS NULL OR attribution_scope = ?)`,
		),
		queryTaskSessionMinutesByWorkspaces: database.prepare<
			[string, number, number, string | null, string | null],
			TaskSessionMinuteDatabaseRow
		>(
			`SELECT bucket_start_minute, ${TASK_SESSION_DIMENSION_COLUMNS}, ${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms
			FROM task_session_minute_buckets
			WHERE workspace_id IN (SELECT value FROM json_each(?))
				AND bucket_start_minute >= ? AND bucket_start_minute < ?
				AND (? IS NULL OR attribution_scope = ?)`,
		),
		queryTaskSessionMinutesByTask: database.prepare<
			[string, string, number | null, number | null, number, number, string | null, string | null],
			TaskSessionMinuteDatabaseRow
		>(
			`SELECT bucket_start_minute, ${TASK_SESSION_DIMENSION_COLUMNS}, ${MEASURE_COLUMNS.join(", ")}, last_occurred_at_epoch_ms
			FROM task_session_minute_buckets
			WHERE workspace_id IN (SELECT value FROM json_each(?))
				AND task_id = ?
				AND (? IS NULL OR task_incarnation_created_at_epoch_ms = ?)
				AND bucket_start_minute >= ? AND bucket_start_minute < ?
				AND (? IS NULL OR attribution_scope = ?)`,
		),
		earliestQuarterHour: database.prepare<[string], { earliest: number | null }>(
			"SELECT MIN(bucket_start_minute) AS earliest FROM quarter_hour_buckets WHERE workspace_id IN (SELECT value FROM json_each(?))",
		),
		pruneDedupeKeys: database.prepare("DELETE FROM request_dedupe_keys WHERE occurred_minute < ?"),
		pruneMinutes: database.prepare("DELETE FROM minute_buckets WHERE bucket_start_minute < ?"),
		pruneTaskSessionMinutes: database.prepare(
			"DELETE FROM task_session_minute_buckets WHERE bucket_start_minute < ?",
		),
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
		async syncSideSessionOriginBounds(knownBoundsByIdentityKey) {
			const entries = Object.entries(knownBoundsByIdentityKey).filter(
				([, value]) => typeof value === "number" && Number.isFinite(value),
			);
			const existingRows = statements.readAllSideSessionOriginBounds.all();
			const existingMap = new Map(
				existingRows.map((row) => [row.identity_key, row.side_session_created_at_epoch_ms]),
			);
			const toWrite = entries.filter(([key, value]) => {
				const previous = existingMap.get(key);
				return previous === undefined || value < previous;
			});
			if (toWrite.length > 0) {
				await runImmediateTransaction(() => {
					for (const [key, value] of toWrite) {
						statements.upsertSideSessionOriginBound.run(key, value);
						existingMap.set(key, value);
					}
				});
			}
			const merged: Record<string, number> = {};
			for (const [key, value] of existingMap) merged[key] = value;
			return merged;
		},
		async rebindSourceFileWorkspaceIfMoved(input) {
			const stored = statements.readCursor.get(input.sourceFilePath);
			if (
				!stored ||
				!stored.last_workspace_id ||
				stored.last_workspace_id === input.workspaceId ||
				stored.last_task_id !== input.taskId ||
				stored.last_task_incarnation_created_at_epoch_ms !== input.taskIncarnationCreatedAtEpochMs ||
				input.isOldWorkspaceStillOwningTask?.(
					stored.last_workspace_id,
					stored.last_task_id,
					stored.last_task_incarnation_created_at_epoch_ms,
				)
			) {
				return false;
			}
			return runImmediateTransaction(() => {
				const current = statements.readCursor.get(input.sourceFilePath);
				if (
					!current ||
					!current.last_workspace_id ||
					current.last_workspace_id === input.workspaceId ||
					current.last_task_id !== input.taskId ||
					current.last_task_incarnation_created_at_epoch_ms !== input.taskIncarnationCreatedAtEpochMs ||
					input.isOldWorkspaceStillOwningTask?.(
						current.last_workspace_id,
						current.last_task_id,
						current.last_task_incarnation_created_at_epoch_ms,
					)
				) {
					return false;
				}
				const migrationParams = {
					oldWorkspaceId: current.last_workspace_id,
					newWorkspaceId: input.workspaceId,
					taskId: input.taskId,
					incarnation: input.taskIncarnationCreatedAtEpochMs,
				};
				statements.migrateTaskLifetimeWorkspace.run(migrationParams);
				statements.deleteOldTaskLifetimeWorkspace.run(migrationParams);
				statements.migrateTaskMinuteWorkspace.run(migrationParams);
				statements.deleteOldTaskMinuteWorkspace.run(migrationParams);
				statements.updateCursorWorkspace.run(
					input.workspaceId,
					input.taskId,
					input.taskIncarnationCreatedAtEpochMs,
					input.nowEpochMs,
					input.sourceFilePath,
				);
				return true;
			});
		},
		async commitFileIncrement(commit) {
			return runImmediateTransaction(() => {
				let insertedRequestCount = 0;
				let earliestInsertedOccurredAtEpochMs: number | null = null;
				const nowMinute = Math.floor(commit.nowEpochMs / 60_000);
				const minuteCutoff = nowMinute - MINUTE_BUCKET_RETENTION_MINUTES;
				const retentionCutoff = nowMinute - (DAILY_WORK_PROGRESS_TOKEN_USAGE_RETENTION_DAYS - 2) * 24 * 60;
				const futureSkewCutoffEpochMs = commit.nowEpochMs + 60_000;
				for (const request of commit.requests) {
					const occurredMinute = Math.floor(request.occurredAtEpochMs / 60_000);
					const dedupeHash = hashDedupeKey(request.dedupeKey);
					const isWithinGlobalRetention = occurredMinute >= retentionCutoff;
					const insertedIntoGlobal =
						isWithinGlobalRetention && statements.insertDedupeKey.run(dedupeHash, occurredMinute).changes > 0;
					// 任务生命周期使用独立且永不裁切的去重表：跨过 400 天边界或从 fork 副本重放绝不双计。
					const insertedIntoTaskLifetime =
						Boolean(commit.taskId) && statements.insertTaskLifetimeDedupeKey.run(dedupeHash).changes > 0;
					if (!insertedIntoGlobal && !insertedIntoTaskLifetime) continue;
					insertedRequestCount += 1;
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
					if (insertedIntoGlobal) {
						earliestInsertedOccurredAtEpochMs = Math.min(
							earliestInsertedOccurredAtEpochMs ?? request.occurredAtEpochMs,
							request.occurredAtEpochMs,
						);
						statements.upsertQuarterHour.run({
							...parameters,
							bucketStartMinute: occurredMinute - (occurredMinute % QUARTER_HOUR_MINUTES),
						});
						if (occurredMinute >= minuteCutoff)
							statements.upsertMinute.run({ ...parameters, bucketStartMinute: occurredMinute });
					}
					if (insertedIntoTaskLifetime && commit.taskId) {
						const effectiveAttributionScope: DailyWorkProgressTokenUsageAttributionScope =
							commit.attributionScope === "agent_spawned_subagent" || request.isSubagentRequest === true
								? "agent_spawned_subagent"
								: "direct_managed_session";
						const taskSessionParameters = {
							...parameters,
							taskId: commit.taskId,
							taskIncarnationCreatedAtEpochMs: commit.taskIncarnationCreatedAtEpochMs ?? 0,
							conversationSessionId: commit.conversationSessionId || commit.taskId,
							attributionScope: effectiveAttributionScope,
							occurredAtEpochMs: request.occurredAtEpochMs,
						};
						statements.upsertTaskSessionLifetime.run(taskSessionParameters);
						// 明显未来的异常时间戳只记生命周期总计，不污染近期分钟滚动桶。
						if (occurredMinute >= minuteCutoff && request.occurredAtEpochMs <= futureSkewCutoffEpochMs) {
							statements.upsertTaskSessionMinute.run({
								...taskSessionParameters,
								bucketStartMinute: occurredMinute,
							});
						}
					}
				}
				const storedCursorJson = statements.readCursor.get(commit.sourceFilePath)?.cursor_json ?? null;
				const cursorAdvanced = storedCursorJson === commit.expectedCursorJson;
				if (cursorAdvanced)
					statements.writeCursor.run(
						commit.sourceFilePath,
						commit.nextCursorJson,
						commit.nowEpochMs,
						commit.workspaceId,
						commit.taskId ?? "",
						commit.taskIncarnationCreatedAtEpochMs ?? 0,
					);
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
		queryTaskSessionLifetimeAggregates(query) {
			if (query.workspaceIds.length === 0) return [];
			const workspaceIdsJson = JSON.stringify(query.workspaceIds);
			const scope = query.attributionScope ?? null;
			if (query.taskId !== undefined) {
				const incarnation = query.taskIncarnationCreatedAtEpochMs ?? null;
				return statements.queryTaskSessionLifetimeByTask
					.all(workspaceIdsJson, query.taskId, incarnation, incarnation, scope, scope)
					.map(mapTaskSessionLifetimeRow);
			}
			return statements.queryTaskSessionLifetimeByWorkspaces
				.all(workspaceIdsJson, scope, scope)
				.map(mapTaskSessionLifetimeRow);
		},
		queryTaskSessionMinuteAggregates(query) {
			if (query.workspaceIds.length === 0) return [];
			const workspaceIdsJson = JSON.stringify(query.workspaceIds);
			const fromMinute = Math.floor(query.fromEpochMs / 60_000);
			const toMinute = query.toEpochMs === undefined ? Number.MAX_SAFE_INTEGER : Math.ceil(query.toEpochMs / 60_000);
			const scope = query.attributionScope ?? null;
			if (query.taskId !== undefined) {
				const incarnation = query.taskIncarnationCreatedAtEpochMs ?? null;
				return statements.queryTaskSessionMinutesByTask
					.all(workspaceIdsJson, query.taskId, incarnation, incarnation, fromMinute, toMinute, scope, scope)
					.map(mapTaskSessionMinuteRow);
			}
			return statements.queryTaskSessionMinutesByWorkspaces
				.all(workspaceIdsJson, fromMinute, toMinute, scope, scope)
				.map(mapTaskSessionMinuteRow);
		},
		readEarliestBucketStartEpochMs(workspaceIds) {
			const earliest = statements.earliestQuarterHour.get(JSON.stringify(workspaceIds))?.earliest ?? null;
			return earliest === null ? null : earliest * 60_000;
		},
		async prune(nowEpochMs) {
			const nowMinute = Math.floor(nowEpochMs / 60_000);
			const retentionCutoff = nowMinute - DAILY_WORK_PROGRESS_TOKEN_USAGE_RETENTION_DAYS * 24 * 60;
			const minuteRetentionCutoff = nowMinute - MINUTE_BUCKET_RETENTION_MINUTES;
			await runImmediateTransaction(() => {
				statements.pruneDedupeKeys.run(retentionCutoff);
				statements.pruneQuarterHours.run(retentionCutoff);
				statements.pruneMinutes.run(minuteRetentionCutoff);
				statements.pruneTaskSessionMinutes.run(minuteRetentionCutoff);
			});
			await setImmediate();
		},
		close() {
			database.close();
		},
	};
}
