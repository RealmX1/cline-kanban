import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";

import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { z } from "zod";

export const CHIEF_HOSTING_SCHEMA_VERSION = 1;
const role = "chief_of_staff";
export const binding = z
	.object({
		v: z.literal(CHIEF_HOSTING_SCHEMA_VERSION),
		role: z.literal(role),
		board: z.string().min(1),
		host: z.string().min(1),
		grant: z.string().uuid(),
		previous: z.string().uuid().nullable(),
		change: z.string().uuid(),
	})
	.strict();
export const credential = binding.extend({ secret: z.string().regex(/^[0-9a-f]{64}$/u) });
export type Credential = z.infer<typeof credential>;
export const digest = (secret: string) => createHash("sha256").update(secret).digest();

export function privateDirectory(dir: string) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const info = lstatSync(dir);
	if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
		throw new Error("主持目录必须仅本人可读写");
	return dir;
}

export function openDatabase(file: string, create = false): Database.Database {
	const info = lstatSync(file, { throwIfNoEntry: false });
	if (info && (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
		throw new Error("主持文件权限不正确");
	const db = new Database(file, { timeout: 0, fileMustExist: !create });
	try {
		if (!info) chmodSync(file, 0o600);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

/** 目标端持有的管理面。普通任务写接口只能拿到 withGrant，不能签发和轮换。 */
export class RoleAuthority {
	private readonly file: string;
	constructor(
		root: string,
		readonly board: string,
		private readonly admin: symbol,
	) {
		this.file = join(privateDirectory(root), "roles.sqlite");
		const db = openDatabase(this.file, true);
		try {
			db.exec(
				"CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY, binding TEXT NOT NULL, hash BLOB NOT NULL, active INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS accepted(grant_id TEXT PRIMARY KEY,confirmed_at INTEGER); CREATE UNIQUE INDEX IF NOT EXISTS one_chief ON grants(active) WHERE active=1",
			);
		} finally {
			db.close();
		}
	}

	private verify(db: Database.Database, candidate: unknown, accepting = false) {
		const input = credential.safeParse(candidate);
		if (!input.success) throw new Error("需要专属主持凭证");
		const { secret, ...proof } = input.data;
		const row = db.prepare("SELECT binding,hash FROM grants WHERE active=1 AND id=?").get(proof.grant) as
			| { binding: string; hash: Buffer }
			| undefined;
		if (
			!row ||
			proof.board !== this.board ||
			!isDeepStrictEqual(binding.parse(JSON.parse(row.binding)), proof) ||
			!timingSafeEqual(digest(secret), row.hash)
		)
			throw new Error("主持凭证无效或已吊销");
		if (!accepting && !db.prepare("SELECT 1 FROM accepted WHERE grant_id=?").get(proof.grant))
			throw new Error("未确认接管");
	}

	// 保存凭证后才提交。若回执丢失，只能凭同一笔换任重新核验，不能覆盖后来的任期。
	replace(
		admin: symbol,
		host: string,
		change: string,
		previous: string | null,
		save: (value: Credential) => void,
		acceptNow = false,
	) {
		if (admin !== this.admin) throw new Error("需要看板管理权限");
		const db = openDatabase(this.file);
		try {
			db.exec("BEGIN IMMEDIATE");
			const current = db.prepare("SELECT id FROM grants WHERE active=1").pluck().get() ?? null;
			if (current !== previous) throw new Error("看板当前任期不匹配");
			const { secret, ...details } = credential.parse({
				v: CHIEF_HOSTING_SCHEMA_VERSION,
				role,
				board: this.board,
				host,
				change,
				previous,
				grant: randomUUID(),
				secret: randomBytes(32).toString("hex"),
			});
			db.prepare("UPDATE grants SET active=0 WHERE active=1").run();
			db.prepare("INSERT INTO grants VALUES(?,?,?,1)").run(details.grant, JSON.stringify(details), digest(secret));
			save({ ...details, secret });
			if (acceptNow) db.prepare("INSERT INTO accepted VALUES(?,?)").run(details.grant, Date.now());
			db.exec("COMMIT");
		} finally {
			db.close();
		}
	}

	// 只由所属运行时按已经受理的投递记录调用。等待输入框就绪期间不持锁。
	beginDelivery(admin: symbol, grant: string) {
		if (admin !== this.admin) throw new Error("需要看板管理权限");
		const db = openDatabase(this.file);
		try {
			// 使用回滚日志的读事务，允许其余投递并行读；撤权写事务在读者释放前不能提交。
			db.exec("BEGIN");
			if (!db.prepare("SELECT 1 FROM grants JOIN accepted ON grant_id=id WHERE id=? AND active=1").get(grant))
				throw new Error("主持写授权已失效");
			return () => {
				db.close();
			};
		} catch (error) {
			db.close();
			throw error;
		}
	}
	confirm(proof: unknown) {
		const db = openDatabase(this.file);
		try {
			this.verify(db, proof);
		} finally {
			db.close();
		}
	}

	current(admin: symbol) {
		if (admin !== this.admin) throw new Error("需要看板管理权限");
		const db = openDatabase(this.file);
		try {
			return z
				.string()
				.uuid()
				.nullable()
				.parse(db.prepare("SELECT id FROM grants WHERE active=1").pluck().get() ?? null);
		} finally {
			db.close();
		}
	}
	revoke(admin: symbol, expected: string) {
		if (admin !== this.admin) throw new Error("需要看板管理权限");
		const db = openDatabase(this.file);
		try {
			if (!db.prepare("UPDATE grants SET active=0 WHERE active=1 AND id=?").run(expected).changes)
				throw new Error("已换任");
		} finally {
			db.close();
		}
	}
	// 目标端只接受同步的最终落盘，不在临界区执行模型、网络或长任务。
	private locked<T>(
		proof: unknown,
		write: (db: Database.Database) => T extends PromiseLike<unknown> ? never : T,
		accepting = false,
	): T {
		const db = openDatabase(this.file);
		try {
			db.exec("BEGIN IMMEDIATE");
			this.verify(db, proof, accepting);
			const result = write(db);
			db.exec("COMMIT");
			return result;
		} catch (error) {
			if ((error as { code?: string }).code === "SQLITE_BUSY") throw new Error("看板正在写入，请稍后重试");
			throw error;
		} finally {
			db.close();
		}
	}
	withGrant<T>(proof: unknown, write: () => T extends PromiseLike<unknown> ? never : T): T {
		return this.locked<T>(proof, () => write());
	}
	// 受管操作与原话、草稿存储共用此锁。等待持久写完成才能确认吊销。
	async register<T>(proof: unknown, save: () => Promise<T>) {
		const db = openDatabase(this.file);
		try {
			db.exec("BEGIN IMMEDIATE");
			this.verify(db, proof);
			const result = await save();
			db.exec("COMMIT");
			return result;
		} catch (error) {
			if ((error as { code?: string }).code === "SQLITE_BUSY") throw new Error("看板正在写入，请稍后重试");
			throw error;
		} finally {
			db.close();
		}
	}
	accept(proof: Credential) {
		this.locked(
			proof,
			(db) => {
				db.prepare("INSERT OR IGNORE INTO accepted VALUES(?,?)").run(proof.grant, Date.now());
			},
			true,
		);
	}
}
