import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
	binding,
	CHIEF_HOSTING_SCHEMA_VERSION,
	credential,
	digest,
	localBoard,
	localDirectory,
	openDatabase,
	privateDirectory,
	RoleAuthority,
} from "./board-port";

export { CHIEF_HOSTING_SCHEMA_VERSION, openDatabase, privateDirectory, RoleAuthority } from "./board-port";
export function lockHost(root: string): () => void {
	const db = openDatabase(join(privateDirectory(root), "instance.sqlite"), true);
	try {
		db.exec("BEGIN IMMEDIATE");
		return () => db.close();
	} catch {
		db.close();
		throw new Error("本实例已经有主持进程或无法取得独占锁");
	}
}

const roster = z
	.object({
		v: z.literal(CHIEF_HOSTING_SCHEMA_VERSION),
		revision: z.number().int().nonnegative(),
		host: z.string().min(1),
		change: z.string().uuid(),
		targets: z.array(
			z
				.object({
					board: z.string(),
					previous: z.string().uuid().nullable(),
					proof: binding.optional(),
					ack: z.boolean(),
				})
				.strict(),
		),
	})
	.strict();
type Roster = z.infer<typeof roster>;
export class Hosting {
	private readonly file: string;
	private readonly boards: Map<string, RoleAuthority>;
	constructor(
		privateRoot: string,
		targets: RoleAuthority[],
		initialHost: string,
		private readonly admin: symbol,
		private readonly vault: string,
	) {
		this.boards = new Map(targets.map((t) => [t.board, t]));
		if (!targets.length || this.boards.size !== targets.length) throw new Error("主持清单为空或有重名");
		this.file = join(privateDirectory(privateRoot), "hosting.sqlite");
		const db = openDatabase(this.file, true);
		try {
			db.exec("CREATE TABLE IF NOT EXISTS roster(id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
			const first = roster.parse({
				v: CHIEF_HOSTING_SCHEMA_VERSION,
				revision: 0,
				host: initialHost,
				change: randomUUID(),
				targets: targets.map((t) => ({ board: t.board, previous: null, ack: false })),
			});
			if (db.prepare("INSERT OR IGNORE INTO roster VALUES(1,?)").run(JSON.stringify(first)).changes)
				this.retry(first.change);
		} finally {
			db.close();
		}
	}

	private read() {
		const db = openDatabase(this.file);
		try {
			const data = roster.parse(JSON.parse(String(db.prepare("SELECT data FROM roster WHERE id=1").pluck().get())));
			if (
				data.targets.length !== this.boards.size ||
				new Set(data.targets.map((t) => t.board)).size !== this.boards.size ||
				data.targets.some(
					(t) =>
						!this.boards.has(t.board) ||
						(t.proof &&
							(t.proof.board !== t.board ||
								t.proof.host !== data.host ||
								t.proof.change !== data.change ||
								t.proof.previous !== t.previous)),
				)
			)
				throw new Error("换任清单与登记不符");
			return data;
		} finally {
			db.close();
		}
	}

	private save(data: Roster, expected: string) {
		const db = openDatabase(this.file);
		try {
			const updated = roster.parse({ ...data, revision: data.revision + 1 });
			const saved = db
				.prepare(
					"UPDATE roster SET data=? WHERE id=1 AND json_extract(data,'$.change')=? AND json_extract(data,'$.revision')=?",
				)
				.run(JSON.stringify(updated), expected, data.revision);
			if (!saved.changes) throw new Error("任期已变更");
			data.revision = updated.revision;
		} finally {
			db.close();
		}
	}

	private key(host: string, grant: string) {
		return join(privateDirectory(join(privateDirectory(this.vault), digest(host).toString("hex"))), grant);
	}
	private load(proof: z.infer<typeof binding>) {
		const file = this.key(proof.host, proof.grant);
		const info = lstatSync(file);
		if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
			throw new Error("凭证文件不可用");
		return credential.parse({ ...proof, secret: readFileSync(file, "utf8") });
	}
	status() {
		const { host, change, targets } = this.read();
		return {
			host,
			change,
			targets: targets.map(({ board, proof, previous, ack }) => {
				const authority = this.boards.get(board);
				if (ack && proof && authority) {
					try {
						authority.confirm(this.load(proof));
						return { board, ready: true };
					} catch (error) {
						if ((error as { code?: string }).code === "SQLITE_BUSY") return { board, ready: false };
					}
				}
				try {
					const active = authority?.current(this.admin);
					if (
						active !== undefined &&
						(ack ||
							(active !== previous && active !== proof?.grant) ||
							(active && active === proof?.grant && !this.hasKey(proof)))
					)
						return {
							board,
							ready: false,
							recovery: digest(JSON.stringify([board, change, active])).toString("hex"),
						};
				} catch {
					/* 离线不允许重签 */
				}
				return { board, ready: false };
			}),
		};
	}
	private hasKey(proof: z.infer<typeof binding>) {
		try {
			this.load(proof);
			return true;
		} catch {
			return false;
		}
	}

	switchHost(expected: string, host: string) {
		const data = this.read();
		if (data.change !== expected || data.host === host || this.status().targets.some((t) => !t.ready))
			throw new Error("请核对当前换任");
		data.host = host;
		data.change = randomUUID();
		data.targets = data.targets.map((t) => ({ board: t.board, previous: t.proof?.grant ?? null, ack: false }));
		this.save(data, expected);
		return this.retry(data.change);
	}

	// 所属端被重置或外部换任后，须由本人明确选择重新接管该台。不能靠自动重试撤销第三方。
	reclaim(expected: string, board: string, recovery: string) {
		const data = this.read();
		const t = data.targets.find((item) => item.board === board);
		const active = this.boards.get(board)?.current(this.admin);
		if (
			!t ||
			active === undefined ||
			data.change !== expected ||
			this.status().targets.find((item) => item.board === board)?.recovery !== recovery ||
			digest(JSON.stringify([board, expected, active])).toString("hex") !== recovery
		)
			throw new Error("看板的主持权已变更");
		t.previous = active;
		t.ack = false;
		t.proof = undefined;
		this.save(data, expected);
		return this.retry(expected);
	}

	retry(expected: string) {
		const data = this.read();
		if (data.change !== expected) throw new Error("旧换任请求");
		for (const t of data.targets) {
			const target = this.boards.get(t.board);
			if (!target) continue;
			try {
				if (t.ack && t.proof) {
					target.confirm(this.load(t.proof));
					continue;
				}
				if (t.ack) continue;
				if (!t.proof || target.current(this.admin) !== t.proof.grant) {
					target.replace(this.admin, data.host, data.change, t.previous, ({ secret, ...proof }) => {
						writeFileSync(this.key(data.host, proof.grant), secret, { mode: 0o600, flag: "wx", flush: true });
						const prior = t.proof;
						t.proof = proof;
						try {
							this.save(data, expected);
						} catch (error) {
							t.proof = prior;
							unlinkSync(this.key(data.host, proof.grant));
							throw error;
						}
					});
				}
				if (!t.proof) continue;
				target.accept(this.load(t.proof));
				t.ack = true;
				try {
					this.save(data, expected);
				} catch (error) {
					t.ack = false;
					throw error;
				}
			} catch {
				/* 保持暂停，下一次按原换任号核对 */
			}
		}
		return this.status();
	}

	private access(host: string, change: string, board: string) {
		const data = this.read();
		const authority = this.boards.get(board);
		const target = data.targets.find((t) => t.board === board);
		if (host !== data.host || change !== data.change || !authority || !target?.ack || !target.proof)
			throw new Error("未确认主持权，暂停写入");
		return { authority, proof: this.load(target.proof) };
	}
	// 管理器留在浏览器控制面。宿主只取得固定身份、固定任期的写入口。
	writer(host: string, change: string) {
		return <T>(board: string, operation: () => T extends PromiseLike<unknown> ? never : T): T => {
			const { authority, proof } = this.access(host, change, board);
			return authority.withGrant<T>(proof, operation);
		};
	}
	registrar(host: string, change: string) {
		return <T>(board: string, save: () => Promise<T>) => {
			const { authority, proof } = this.access(host, change, board);
			return authority.register(proof, save);
		};
	}
}

export function previewHosting(root: string) {
	const id = createHash("sha256").update(root).digest("hex");
	const admin = Symbol();
	return new Hosting(
		join(root, "admin"),
		[
			new RoleAuthority(localDirectory(root), localBoard, admin),
			new RoleAuthority(join(root, "targets", "1"), "备用看板", admin),
		],
		"本机",
		admin,
		join(resolve(process.env.CHIEF_PREVIEW_VAULT_ROOT || tmpdir()), `chief-vault-${id}`),
	);
}
