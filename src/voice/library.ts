import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { getRuntimeHomePath } from "../state/runtime-home-path";

// 与消息投递和用量分开。target 是浏览器的完整草稿键，只做等值查询，绝不用于拼接路径。
export const targetSchema = z.string().min(1).max(2048);
export const selectionSchema = z.strictObject({ target: targetSchema, id: z.uuid() });
export const revisionSchema = selectionSchema.extend({
	revision: z.string().trim().max(500000),
	term: z
		.string()
		.trim()
		.max(64)
		.regex(/^[\p{L}\p{M}\p{N} .+#_-]*$/u),
});
export const historySchema = z.strictObject({
	target: targetSchema,
	search: z.string().trim().max(128),
	before: z.number().int().positive().optional(),
});
type Selection = z.infer<typeof selectionSchema>;
type Entry = {
	id: string;
	at: number;
	provider: string;
	model: string;
	original: string;
	revision: string;
	term: string;
	inserted: number;
	position: number;
};

export function withLibrary<T>(use: (instance: ReturnType<typeof library>) => T, root = getRuntimeHomePath()) {
	const folder = join(root, "voice");
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const file = join(folder, "history.sqlite");
	closeSync(openSync(file, "a", 0o600));
	const db = new Database(file, { timeout: 0 });
	try {
		db.pragma("foreign_keys = ON");
		db.pragma("auto_vacuum = FULL");
		db.exec(`CREATE TABLE IF NOT EXISTS recordings (
			position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, target TEXT NOT NULL,
			at INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, revised INTEGER NOT NULL DEFAULT 0,
			original TEXT NOT NULL, inserted INTEGER NOT NULL DEFAULT 0,
			revision TEXT NOT NULL DEFAULT '', term TEXT NOT NULL DEFAULT ''
		);
		CREATE TABLE IF NOT EXISTS waves (
			id TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE, audio BLOB NOT NULL
		);
		CREATE INDEX IF NOT EXISTS by_target ON recordings(target,position);
		CREATE INDEX IF NOT EXISTS learned ON recordings(term) WHERE term <> '';`);
		return use(library(db));
	} finally {
		db.close();
	}
}

function library(db: Database.Database) {
	return {
		save(target: string, audio: Buffer, provider: string, model: string, original: string) {
			const id = randomUUID();
			db.transaction(() => {
				db.prepare("INSERT INTO recordings (id,target,at,provider,model,original) VALUES (?,?,?,?,?,?)").run(
					id,
					target,
					Date.now(),
					provider,
					model,
					original,
				);
				db.prepare("INSERT INTO waves(id,audio) VALUES (?,?)").run(id, audio);
			})();
			return id;
		},
		list({ target, search, before }: z.infer<typeof historySchema>) {
			return db
				.prepare<
					[string, number, string, string],
					Entry
				>(`SELECT position,id,at,provider,model,original,revision,term,inserted
				FROM recordings WHERE target=? AND position<? AND
				(instr(lower(original),lower(?)) OR instr(lower(revision),lower(?))) ORDER BY position DESC LIMIT 20`)
				.all(target, before ?? Number.MAX_SAFE_INTEGER, search, search);
		},
		audio({ target, id }: Selection) {
			const row = db
				.prepare<[string, string], { audio: Buffer }>(
					"SELECT audio FROM recordings JOIN waves USING(id) WHERE target=? AND id=?",
				)
				.get(target, id);
			return row?.audio.toString("base64") ?? null;
		},
		markInserted({ target, id }: Selection) {
			return db.prepare("UPDATE recordings SET inserted=1 WHERE target=? AND id=?").run(target, id).changes > 0;
		},
		revise({ target, id, revision, term }: z.infer<typeof revisionSchema>) {
			if (term && !revision.includes(term)) return false;
			return (
				db
					.prepare(
						"UPDATE recordings SET revision=?,term=?,revised=(SELECT IFNULL(max(revised),0)+1 FROM recordings) WHERE target=? AND id=?",
					)
					.run(revision, term, target, id).changes > 0
			);
		},
		terms() {
			return db
				.prepare<[], { term: string }>(
					"SELECT term FROM recordings WHERE term <> '' GROUP BY term ORDER BY max(revised) DESC LIMIT 24",
				)
				.all()
				.map((row) => row.term);
		},
		remove(target: string, ids: string[]) {
			const stmt = db.prepare("DELETE FROM recordings WHERE target=? AND id=?");
			return db.transaction(() => ids.reduce((count, id) => count + stmt.run(target, id).changes, 0))();
		},
	};
}
