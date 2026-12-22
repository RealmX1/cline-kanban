import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
	type CockpitEvidence,
	type CockpitReceipt,
	cockpitEvidenceSchema,
	cockpitReceiptSchema,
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
function useDatabase<T>(write: boolean, missing: T, work: (db: Database.Database) => T): T {
	const path = file();
	if (!write && !existsSync(path)) return missing;
	if (write) mkdirSync(handlingDirectory(), { recursive: true, mode: 0o700 });
	const db = new Database(path, { readonly: !write, fileMustExist: !write, timeout: 1000 });
	try {
		if (write) {
			chmodSync(path, 0o600);
			db.exec(`CREATE TABLE IF NOT EXISTS records (
  request_id TEXT PRIMARY KEY,record_id TEXT NOT NULL UNIQUE,item_id TEXT NOT NULL,kind TEXT NOT NULL,
  evidence TEXT NOT NULL,workspace TEXT,committed INTEGER NOT NULL
 );
 CREATE INDEX IF NOT EXISTS records_item ON records(item_id,kind);`);
		}
		return work(db);
	} finally {
		db.close();
	}
}
export function withRecordLock<T>(run: () => Promise<T>) {
	mkdirSync(handlingDirectory(), { recursive: true, mode: 0o700 });
	return lockedFileSystem.withLock({ path: file() }, run);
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
	return useDatabase(false, [], (db) =>
		db
			.prepare<[], { receipt: string; instanceId: string | null }>(
				"SELECT json_extract(evidence,'$.receipt') AS receipt, json_extract(evidence,'$.actor.instanceId') AS instanceId FROM records WHERE committed=1 ORDER BY rowid DESC LIMIT 50",
			)
			.all()
			.map((row) => displayReceipt(cockpitReceiptSchema.parse(JSON.parse(row.receipt)), row.instanceId)),
	);
}
// 清单不加载答案正文和历史操作全文。保留每次发生的最新留中操作，证据可按记录号追溯。
export function readHandlingRecords() {
	return useDatabase(false, [], (db) =>
		db
			.prepare<[], Stored>(`SELECT evidence FROM records WHERE committed=1 AND
 (kind='comment' OR rowid IN (SELECT MAX(rowid) FROM records WHERE committed=1 AND kind IN ('hold','reschedule','resume')
 GROUP BY item_id,json_extract(evidence,'$.receipt.occurrenceId'),json_extract(evidence,'$.receipt.revision'))) ORDER BY rowid`)
			.all()
			.map(parse),
	);
}

export function storeEvidence(evidence: CockpitEvidence, workspace: string | null = null) {
	const r = evidence.receipt;
	useDatabase(true, undefined, (db) => {
		db.prepare("INSERT INTO records VALUES (?,?,?,?,?,?,?)").run(
			r.requestId,
			r.recordId,
			r.itemId,
			r.kind,
			JSON.stringify(evidence),
			workspace,
			workspace ? 0 : 1,
		);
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
