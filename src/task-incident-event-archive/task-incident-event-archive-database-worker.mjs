// 任务告警与失败档案的 SQLite worker。此文件原样随运行时发布（scripts/build.mjs 复制到产物根目录）：
// 同步 SQLite 只在 worker 中执行，不阻塞会话事件循环。结构照抄通知档案 worker（user_version 门禁、WAL、
// busy_timeout），但库与表完全独立——通知档案有 LLM 评估、面板可见性与投递认领语义，告警混进去会污染它的
// 列表与预算。
//
// 留存：默认不按时间删除、不设总量上限（用户决定先观察积累速度）。`retention-policy.json` 里给出
// `maxTotalContentBytes` 时，按事件内容的 UTF-8 字节数（message + details）从最旧的删起，并做增量 vacuum。
//
// 只读模式（`workerData.readOnly`）：供 `kanban diagnostics retention` 与 CLI 离线回落使用。库不存在时打开失败
// （绝不新建），不建表、不改 pragma、不执行上限清理，写命令一律拒绝——只读查询不能有任何副作用。
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

const SCHEMA_VERSION = 1;
const CAP_ENFORCEMENT_EVERY_APPENDED_EVENTS = 500;
const READ_ONLY = workerData.readOnly === true;
const WRITE_COMMANDS = new Set(["append", "migrateWorkspace", "enforceCap"]);
// SQLite 的 length(TEXT) 数的是字符；中文告警按字符计会把体积低估到约三分之一。
const CONTENT_BYTES_SQL = "length(CAST(message AS BLOB)) + length(CAST(details_json AS BLOB))";

const databasePath = join(workerData.directory, "task-incident-events.sqlite");
let database;
if (READ_ONLY) {
	database = new Database(databasePath, { readonly: true, fileMustExist: true });
} else {
	mkdirSync(workerData.directory, { recursive: true, mode: 0o700 });
	database = new Database(databasePath);
	chmodSync(databasePath, 0o600);
}
if (database.pragma("user_version", { simple: true }) > SCHEMA_VERSION) {
	throw new Error("Task incident event archive schema is newer than this runtime");
}
database.pragma("busy_timeout = 5000");
if (!READ_ONLY) {
	// 只对新建的库生效；设上限后删除旧事件时才能把空间还给文件系统。
	database.pragma("auto_vacuum = INCREMENTAL");
	database.pragma("journal_mode = WAL");
	// 证据档案不需要 FULL：最坏丢掉崩溃前最后几条，换来不拖慢高频写入。
	database.pragma("synchronous = NORMAL");
	database.exec(`
 CREATE TABLE IF NOT EXISTS task_incident_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  occurred_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  conversation_session_id TEXT,
  runtime_session_incarnation_id TEXT,
  agent_id TEXT,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  code TEXT,
  message TEXT NOT NULL,
  details_json TEXT NOT NULL,
  recorder_runtime_process_instance_id TEXT,
  recorder_runtime_port INTEGER
 );
 CREATE INDEX IF NOT EXISTS task_incident_events_task ON task_incident_events(workspace_id, task_id, sequence);
 CREATE INDEX IF NOT EXISTS task_incident_events_severity ON task_incident_events(severity, sequence);
 CREATE INDEX IF NOT EXISTS task_incident_events_occurred_at ON task_incident_events(occurred_at);
 PRAGMA user_version = ${SCHEMA_VERSION};
`);
}

function readRetentionPolicy() {
	try {
		const parsed = JSON.parse(readFileSync(join(workerData.directory, "retention-policy.json"), "utf8"));
		const maxTotalContentBytes = parsed?.maxTotalContentBytes;
		return {
			maxTotalContentBytes:
				typeof maxTotalContentBytes === "number" && Number.isFinite(maxTotalContentBytes) && maxTotalContentBytes > 0
					? Math.floor(maxTotalContentBytes)
					: null,
		};
	} catch {
		return { maxTotalContentBytes: null };
	}
}

const insertStatement = READ_ONLY
	? null
	: database.prepare(`
 INSERT OR IGNORE INTO task_incident_events(
  event_id, occurred_at, recorded_at, workspace_id, task_id, conversation_session_id, runtime_session_incarnation_id,
  agent_id, source, kind, severity, code, message, details_json, recorder_runtime_process_instance_id, recorder_runtime_port
 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

function rowToEvent(row) {
	let details = {};
	try {
		details = JSON.parse(row.details_json);
	} catch {
		details = { detailsUnreadable: true };
	}
	return {
		sequence: row.sequence,
		eventId: row.event_id,
		occurredAt: row.occurred_at,
		recordedAt: row.recorded_at,
		workspaceId: row.workspace_id,
		taskId: row.task_id,
		conversationSessionId: row.conversation_session_id,
		runtimeSessionIncarnationId: row.runtime_session_incarnation_id,
		agentId: row.agent_id,
		source: row.source,
		kind: row.kind,
		severity: row.severity,
		code: row.code,
		message: row.message,
		details,
		recorderRuntimeProcessInstanceId: row.recorder_runtime_process_instance_id,
		recorderRuntimePort: row.recorder_runtime_port,
	};
}

let appendedEventsSinceCapEnforcement = 0;

function enforceCap() {
	const { maxTotalContentBytes } = readRetentionPolicy();
	if (maxTotalContentBytes === null) return { deletedEventCount: 0, maxTotalContentBytes: null };
	const total = database
		.prepare(`SELECT coalesce(sum(${CONTENT_BYTES_SQL}), 0) AS bytes FROM task_incident_events`)
		.get().bytes;
	if (total <= maxTotalContentBytes) return { deletedEventCount: 0, maxTotalContentBytes };
	let excess = total - maxTotalContentBytes;
	let deletedEventCount = 0;
	const oldest = database.prepare(
		`SELECT sequence, ${CONTENT_BYTES_SQL} AS bytes FROM task_incident_events ORDER BY sequence LIMIT 500`,
	);
	const remove = database.prepare("DELETE FROM task_incident_events WHERE sequence = ?");
	while (excess > 0) {
		const rows = oldest.all();
		if (rows.length === 0) break;
		for (const row of rows) {
			if (excess <= 0) break;
			remove.run(row.sequence);
			excess -= row.bytes;
			deletedEventCount += 1;
		}
	}
	return { deletedEventCount, maxTotalContentBytes };
}

function append(input) {
	let insertedEventCount = 0;
	for (const event of input.events) {
		const result = insertStatement.run(
			event.eventId,
			event.occurredAt,
			event.recordedAt,
			event.workspaceId,
			event.taskId,
			event.conversationSessionId,
			event.runtimeSessionIncarnationId,
			event.agentId,
			event.source,
			event.kind,
			event.severity,
			event.code,
			event.message,
			JSON.stringify(event.details ?? {}),
			event.recorderRuntimeProcessInstanceId,
			event.recorderRuntimePort,
		);
		insertedEventCount += result.changes;
	}
	appendedEventsSinceCapEnforcement += insertedEventCount;
	return insertedEventCount;
}

function list(input) {
	const conditions = [];
	const parameters = [];
	// workspaceIds：本项目加上已合并进来的来源项目（合并时迁移失败的历史仍挂在来源 ID 下）。
	const workspaceIds = input.workspaceIds?.length ? input.workspaceIds : input.workspaceId ? [input.workspaceId] : [];
	if (workspaceIds.length) {
		conditions.push(`workspace_id IN (${workspaceIds.map(() => "?").join(", ")})`);
		parameters.push(...workspaceIds);
	}
	if (input.taskId) {
		conditions.push("task_id = ?");
		parameters.push(input.taskId);
	}
	if (input.severities?.length) {
		conditions.push(`severity IN (${input.severities.map(() => "?").join(", ")})`);
		parameters.push(...input.severities);
	}
	if (input.occurredAtOrAfter !== undefined) {
		conditions.push("occurred_at >= ?");
		parameters.push(input.occurredAtOrAfter);
	}
	const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
	const totalCount = database.prepare(`SELECT count(*) AS count FROM task_incident_events ${where}`).get(...parameters)
		.count;
	if (input.beforeSequence) {
		conditions.push("sequence < ?");
		parameters.push(input.beforeSequence);
	}
	const pageWhere = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
	const limit = input.limit ?? 50;
	const rows = database
		.prepare(`SELECT * FROM task_incident_events ${pageWhere} ORDER BY sequence DESC LIMIT ?`)
		.all(...parameters, limit + 1);
	const entries = rows.slice(0, limit).map(rowToEvent);
	return { entries, totalCount, nextBeforeSequence: rows.length > limit ? (entries.at(-1)?.sequence ?? null) : null };
}

function stats(input) {
	const row = database
		.prepare(
			`SELECT count(*) AS eventCount, min(occurred_at) AS oldestOccurredAt, max(occurred_at) AS newestOccurredAt, coalesce(sum(${CONTENT_BYTES_SQL}), 0) AS contentBytes FROM task_incident_events`,
		)
		.get();
	const recent = database
		.prepare("SELECT count(*) AS count FROM task_incident_events WHERE occurred_at >= ?")
		.get(input.recentWindowStartedAt).count;
	const pageCount = database.pragma("page_count", { simple: true });
	const pageSize = database.pragma("page_size", { simple: true });
	return {
		...row,
		eventCountInRecentWindow: recent,
		databaseBytes: pageCount * pageSize,
		maxTotalContentBytes: readRetentionPolicy().maxTotalContentBytes,
	};
}

function migrateWorkspace(input) {
	return database
		.prepare("UPDATE task_incident_events SET workspace_id = ? WHERE workspace_id = ?")
		.run(input.toWorkspaceId, input.fromWorkspaceId).changes;
}

function execute(command, input) {
	if (READ_ONLY && WRITE_COMMANDS.has(command)) {
		throw new Error(`Task incident event archive is opened read-only; ${command} is refused`);
	}
	switch (command) {
		case "append":
			return append(input);
		case "list":
			return list(input);
		case "stats":
			return stats(input);
		case "migrateWorkspace":
			return migrateWorkspace(input);
		case "enforceCap":
			return enforceCap();
		case "close":
			database.close();
			return null;
		default:
			throw new Error("Unknown task incident event archive operation");
	}
}

parentPort.on("message", ({ requestId, command, input }) => {
	try {
		// 写命令拿写锁（immediate）；读命令用 deferred 读事务：两条查询看到同一快照，又不与运行时的写入互等。
		const result =
			command === "close"
				? execute(command, input)
				: WRITE_COMMANDS.has(command)
					? database.transaction(() => execute(command, input)).immediate()
					: database.transaction(() => execute(command, input)).deferred();
		parentPort.postMessage({ requestId, result });
		if (command === "close") {
			parentPort.close();
			return;
		}
		// 上限检查放在事务之外、按写入量节流：未设上限时只是读一次小 JSON 文件。
		if (command === "append" && appendedEventsSinceCapEnforcement >= CAP_ENFORCEMENT_EVERY_APPENDED_EVENTS) {
			appendedEventsSinceCapEnforcement = 0;
			const { deletedEventCount } = database.transaction(() => enforceCap()).immediate();
			if (deletedEventCount > 0) database.pragma("incremental_vacuum");
		}
	} catch (error) {
		parentPort.postMessage({ requestId, error: error.message });
	}
});

// 读写模式打开时执行一次上限检查（用户刚改了 retention-policy.json 时，重启即生效）。只读模式绝不执行。
if (!READ_ONLY) {
	try {
		const { deletedEventCount } = database.transaction(() => enforceCap()).immediate();
		if (deletedEventCount > 0) database.pragma("incremental_vacuum");
	} catch {
		// 上限检查失败不影响档案读写。
	}
}
