import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
	type CockpitEvidence,
	type CockpitReceipt,
	cockpitEvidenceSchema,
	cockpitReceiptSchema,
	questionOwnerSchema,
} from "../core/cockpit-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/runtime-home-path";

export function identity(...values: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 32);
}
export function handlingDirectory() {
	return join(getRuntimeHomePath(), "cockpit");
}
const file = () => join(handlingDirectory(), "handling.sqlite");

// 所有读操作以只读连接打开，不能在查看收件箱时创建或修复存储。
// 首次升级只给已经确认的历史记录按原存储顺序编号。预登记迟到时在真正确认的事务内取下一个号。
// 触发器也覆盖旧版写端和中断恢复。回执刷新不能重复取号。
function installConfirmationIndex(db: Database.Database) {
	db.transaction(() => {
		if (db.pragma("user_version", { simple: true }) !== 0) return;
		db.exec(`CREATE TABLE confirmations (number INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL UNIQUE);
 INSERT INTO confirmations(record_id) SELECT record_id FROM records
 WHERE committed=1 AND kind!='cancelUnreceived' ORDER BY rowid;
 CREATE TRIGGER confirmed_insert AFTER INSERT ON records
 WHEN NEW.committed=1 AND NEW.kind!='cancelUnreceived'
 BEGIN INSERT INTO confirmations(record_id) VALUES(NEW.record_id); END;
 CREATE TRIGGER confirmed_update AFTER UPDATE OF committed ON records
 WHEN OLD.committed=0 AND NEW.committed=1 AND NEW.kind!='cancelUnreceived'
 AND NOT EXISTS(SELECT 1 FROM confirmations WHERE record_id=NEW.record_id)
 BEGIN INSERT INTO confirmations(record_id) VALUES(NEW.record_id); END;
 PRAGMA user_version=1;`);
	}).immediate();
}

export function useDatabase<T>(write: boolean, missing: T, work: (db: Database.Database) => T): T {
	const path = file();
	if (!write && !statSync(path, { throwIfNoEntry: false })) return missing;
	if (write) mkdirSync(handlingDirectory(), { recursive: true, mode: 0o700 });
	const db = new Database(path, { readonly: !write, fileMustExist: !write, timeout: 1000 });
	try {
		if (write) {
			chmodSync(path, 0o600);
			db.exec(`CREATE TABLE IF NOT EXISTS records (
  request_id TEXT PRIMARY KEY,record_id TEXT NOT NULL UNIQUE,item_id TEXT NOT NULL,kind TEXT NOT NULL,
  evidence TEXT NOT NULL,workspace TEXT,committed INTEGER NOT NULL
 );
 CREATE INDEX IF NOT EXISTS records_item ON records(item_id,kind);
 CREATE TABLE IF NOT EXISTS questions(item_id TEXT PRIMARY KEY, workspace TEXT NOT NULL, body TEXT NOT NULL, draft TEXT);
 CREATE INDEX IF NOT EXISTS questions_workspace ON questions(workspace);
 CREATE TABLE IF NOT EXISTS question_withdrawals (
  item_id TEXT PRIMARY KEY, withdrawal TEXT NOT NULL, reopened INTEGER NOT NULL DEFAULT 0
 );`);
			if (db.pragma("user_version", { simple: true }) === 0) installConfirmationIndex(db);
			// 原生与 CLI 问题的新处理类型不可交由旧版写端覆盖，升级保留原确认序号。
			if (db.pragma("user_version", { simple: true }) === 1) db.pragma("user_version=2");
			if (db.pragma("user_version", { simple: true }) !== 2) throw new Error("处理记录格式不支持");
		}
		return work(db);
	} finally {
		db.close();
	}
}
export function withRecordLock<T>(run: () => Promise<T>, retries?: number) {
	mkdirSync(handlingDirectory(), { recursive: true, mode: 0o700 });
	return lockedFileSystem.withLock({ path: file(), retries }, run);
}
type Stored = { evidence: string; workspace: string | null; committed: number };
function parse(record: Stored) {
	return cockpitEvidenceSchema.parse(JSON.parse(record.evidence));
}
export function lastExclusiveRequest(itemId: string) {
	return useDatabase(
		false,
		undefined,
		(db) =>
			db
				.prepare<[string], { request_id: string }>(
					"SELECT request_id FROM records WHERE item_id=? AND kind NOT IN ('comment','cancelUnreceived') ORDER BY rowid DESC LIMIT 1",
				)
				.get(itemId)?.request_id,
	);
}
export function getRequest(requestId: string) {
	return useDatabase(false, undefined, (db) => {
		const record = db
			.prepare<[string], Stored>("SELECT evidence, workspace, committed FROM records WHERE request_id=?")
			.get(requestId);
		return record
			? { evidence: parse(record), workspace: record.workspace, committed: !!record.committed }
			: undefined;
	});
}
// 原话收录只从本机私有入口按号读取；无认证操作来源的取消标记不作为原话。
export function readCockpitEvidenceByRecordId(recordId: string) {
	return useDatabase(false, null, (db) => {
		const record = db
			.prepare<[string], Stored>(
				"SELECT evidence FROM records WHERE record_id=? AND committed=1 AND kind!='cancelUnreceived'",
			)
			.get(recordId);
		return record ? parse(record) : null;
	});
}
// 旧回执没有提示字段。仅依据提交当时的证据派生，读取不能改动历史。
export function displayReceipt(receipt: CockpitReceipt, actorInstanceId: string | null): CockpitReceipt {
	const { missingInstanceId: _ignored, ...original } = receipt;
	if (
		actorInstanceId === null &&
		receipt.result !== "cancelled" &&
		(receipt.kind === "answer" || receipt.kind === "comment")
	) {
		return { ...original, missingInstanceId: true };
	}
	return original;
}
export function recentReceipts() {
	return recentReceiptEntries().map((e) => e.receipt);
}
export function recentReceiptEntries() {
	return useDatabase(false, [], (db) =>
		db
			.prepare<[], { receipt: string; instanceId: string | null; owner: string | null }>(
				"SELECT json_extract(evidence,'$.receipt') AS receipt, json_extract(evidence,'$.actor.instanceId') AS instanceId,json_extract(evidence,'$.returnTo') AS owner FROM records WHERE committed=1 ORDER BY rowid DESC LIMIT 50",
			)
			.all()
			.map((row) => ({
				receipt: displayReceipt(cockpitReceiptSchema.parse(JSON.parse(row.receipt)), row.instanceId),
				returnTo: row.owner ? questionOwnerSchema.parse(JSON.parse(row.owner)) : undefined,
			})),
	);
}
// 清单不加载答案正文和历史操作全文。保留每次发生的最新留中操作，证据可按记录号追溯。
export function readHandlingRecords() {
	return useDatabase(false, [], (db) =>
		db
			.prepare<[], Stored>(`SELECT evidence FROM records WHERE committed=1 AND
 (kind IN ('comment','acceptAsIs','returnQuestion','noOpinion') OR (kind='answer' AND json_type(evidence,'$.returnTo')='object') OR rowid IN (SELECT MAX(rowid) FROM records WHERE committed=1 AND kind IN ('hold','reschedule','resume')
 GROUP BY item_id,json_extract(evidence,'$.receipt.occurrenceId'),json_extract(evidence,'$.receipt.revision'))) ORDER BY rowid`)
			.all()
			.map(parse),
	);
}

export function storeEvidence(evidence: CockpitEvidence, workspace: string | null = null) {
	const r = evidence.receipt;
	useDatabase(true, undefined, (db) => {
		db.transaction(() => {
			// 复用本人 resume 回执，重开与回执同提交。保留撤下记录，迟到的撤下重试不能覆盖本人意见。
			if (evidence.action.kind === "resume")
				db.prepare(`UPDATE question_withdrawals SET reopened=1
					WHERE item_id=? AND json_extract(withdrawal,'$.version')=?`).run(
					r.itemId,
					evidence.action.expectedHandlingVersion,
				);
			db.prepare("INSERT INTO records VALUES (?,?,?,?,?,?,?)").run(
				r.requestId,
				r.recordId,
				r.itemId,
				r.kind,
				JSON.stringify(evidence),
				workspace,
				workspace ? 0 : 1,
			);
		})();
	});
}
export function confirmAnswer(requestId: string) {
	useDatabase(true, undefined, (db) => {
		db.prepare("UPDATE records SET committed=1 WHERE request_id=?").run(requestId);
	});
}
export function archivedAnswers(ids: string[]) {
	const archived = new Set<string>();
	if (!ids.length) return archived;
	try {
		useDatabase(false, undefined, (db) => {
			const rows = db
				.prepare<[string], { record_id: string }>(
					"SELECT record_id FROM records WHERE committed=1 AND record_id IN (SELECT value FROM json_each(?))",
				)
				.all(JSON.stringify(ids));
			for (const row of rows) archived.add(row.record_id);
		});
	} catch {
		/* 读不到归档时保留原账本，不能影响原生采集。 */
	}
	return archived;
}
export function pendingAnswerWrites() {
	return useDatabase(false, [], (db) =>
		db
			.prepare<[], { workspace: string; request_id: string; item_id: string }>(
				"SELECT workspace, request_id, item_id FROM records WHERE committed=0",
			)
			.all(),
	);
}
export function updateReceipt(receipt: CockpitEvidence["receipt"]) {
	useDatabase(true, undefined, (db) => {
		db.prepare(
			"UPDATE records SET committed=1,kind=?,evidence=json_set(evidence,'$.receipt',json(?)) WHERE request_id=?",
		).run(receipt.kind, JSON.stringify(receipt), receipt.requestId);
	});
}

// 仅供运行时内部按号补读，不经浏览器接口。消费方应在收录或明确处置完一条之后保存其游标。
export function listConfirmedCockpitRecords({
	afterCursor = null,
	limit = 100,
}: {
	afterCursor?: string | null;
	limit?: number;
} = {}) {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError("每页应为 1 至 500 条");
	const match = afterCursor === null ? null : /^v1:([1-9]\d*):(.{1,160})$/u.exec(afterCursor);
	const after = Number(match?.[1] ?? 0);
	if (afterCursor !== null && (!match || !Number.isSafeInteger(after))) throw new Error("处理记录游标格式不正确");
	const missing = () => {
		throw new Error("处理记录不连续或游标与本机不符，不能跳过缺口");
	};
	// 旧库仅在首次内部补读或正常写入时安装确认索引。浏览器读取不迁移，不创建空库。
	const version = useDatabase<unknown>(false, null, (db) => db.pragma("user_version", { simple: true }));
	if (version === null) {
		if (afterCursor !== null) missing();
		return { records: [], nextCursor: null, hasMore: false };
	}
	if (version === 0) useDatabase(true, undefined, () => undefined);
	else if (version !== 1 && version !== 2) throw new Error("处理记录格式不支持");
	type Row = { recordNumber: number; recordId: string; evidence: string | null };
	type Confirmed = { recordNumber: number; recordId: string; cursor: string };
	const result = useDatabase<{ records: Confirmed[]; nextCursor: string | null; hasMore: boolean } | null>(
		false,
		null,
		(db) =>
			db.transaction(() => {
				if (after) {
					const previous = db
						.prepare<[number], { record_id: string }>(
							"SELECT c.record_id FROM confirmations c JOIN records r ON r.record_id=c.record_id WHERE number=? AND r.committed=1 AND r.kind!='cancelUnreceived'",
						)
						.get(after);
					if (!previous || previous.record_id !== match?.[2]) return missing();
				}
				const high =
					db.prepare<[], { seq: number }>("SELECT seq FROM sqlite_sequence WHERE name='confirmations'").get()
						?.seq ?? 0;
				const records: Confirmed[] = [];
				const rows = db
					.prepare<[number, number], Row>(`SELECT c.number AS recordNumber,c.record_id AS recordId,r.evidence
 FROM confirmations c LEFT JOIN records r ON r.record_id=c.record_id AND r.committed=1 AND r.kind!='cancelUnreceived'
 WHERE c.number>? ORDER BY c.number LIMIT ?`)
					.iterate(after, limit);
				for (const { recordNumber, recordId, evidence } of rows) {
					if (!evidence || recordNumber !== after + records.length + 1 || !Number.isSafeInteger(recordNumber))
						return missing();
					const { receipt, action } = cockpitEvidenceSchema.parse(JSON.parse(evidence));
					if (
						receipt.recordId !== recordId ||
						receipt.kind !== action.kind ||
						receipt.result === "cancelled" ||
						receipt.requestId !== action.requestId
					)
						return missing();
					records.push({ recordNumber, recordId, cursor: `v1:${recordNumber}:${recordId}` });
				}
				if (records.length !== Math.min(limit, high - after)) return missing();
				return {
					records,
					nextCursor: records.at(-1)?.cursor ?? afterCursor,
					hasMore: after + records.length < high,
				};
			})(),
	);
	return result ?? missing();
}
