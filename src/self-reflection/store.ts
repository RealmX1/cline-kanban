import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import {
	type ReflectionConfig,
	type ReflectionPage,
	type ReflectionReport,
	type ReflectionSource,
	type ReflectionStatus,
	type ReflectionTrigger,
	reflectionConfigSchema,
	reflectionPageRequestSchema,
	reflectionReportSchema,
	SELF_REFLECTION_SCHEMA_VERSION,
} from "../core/self-reflection-contract";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { getWorkspaceDirectoryPath, getWorkspacesRootPath } from "../state/workspace-state";
import {
	type Arm,
	boundaryKey,
	digest,
	groupDisclosure,
	identity,
	instructionVersion,
	ownerKey,
	type Phase,
} from "./analysis";

export interface Policy {
	config: ReflectionConfig;
	revision: number;
	changedAt: number;
}
export interface Observation {
	source: ReflectionSource;
	triggers: ReflectionTrigger[];
	revision: number;
}
export interface Reservation {
	requests: number;
	coldTokens: number;
}
export interface Admission extends Observation {
	lease: string;
	evidence: string;
	harnessVersion: string;
	model: string;
	profile: string;
	standard: string;
	pairEligible: boolean;
	pair: boolean;
	supplement: boolean;
}
export type Operation = { arm: Arm; phase: Phase };

const disabled = (): Policy => ({
	revision: 0,
	changedAt: 0,
	config: { mode: "off", maxCalls: 0, maxColdInputTokens: 0, allowSupplement: false },
});
const schema = `
CREATE TABLE policy(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, changed INTEGER NOT NULL, settings TEXT NOT NULL);
CREATE TABLE sampling(seed TEXT NOT NULL);
INSERT INTO sampling VALUES(lower(hex(randomblob(32))));
CREATE TABLE events(
 id TEXT PRIMARY KEY, owner TEXT NOT NULL, task TEXT NOT NULL, handback TEXT,
 revision INTEGER NOT NULL, at INTEGER NOT NULL, triggers TEXT NOT NULL, source TEXT NOT NULL,
 state TEXT NOT NULL, reason TEXT, profile TEXT, instructions TEXT, instruction_version INTEGER,
 eligible INTEGER NOT NULL DEFAULT 0, sampled INTEGER NOT NULL DEFAULT 0, paired INTEGER NOT NULL DEFAULT 0,
 supplement INTEGER NOT NULL DEFAULT 0, lease TEXT, expires INTEGER,
 minimum_calls INTEGER, minimum_cold INTEGER
);
CREATE INDEX events_recent ON events(at DESC);
CREATE INDEX events_handback ON events(handback);
CREATE UNIQUE INDEX active_owner ON events(owner) WHERE state='active';
CREATE TABLE requests(
 event TEXT NOT NULL, arm TEXT NOT NULL, phase TEXT NOT NULL, child TEXT NOT NULL,
 calls INTEGER NOT NULL, cold INTEGER NOT NULL, status TEXT NOT NULL, receipt TEXT,
 measured_calls INTEGER, measured_cold INTEGER,
 PRIMARY KEY(event,arm,phase)
);
CREATE TABLE reports(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, report_id TEXT UNIQUE NOT NULL, event TEXT NOT NULL,
 arm TEXT NOT NULL, phase TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(event,arm,phase)
);
CREATE TABLE paused(profile TEXT PRIMARY KEY, reason TEXT NOT NULL, paused_at INTEGER NOT NULL);
PRAGMA user_version=${SELF_REFLECTION_SCHEMA_VERSION};`;

function readPolicy(db: Database.Database): Policy {
	const r = db
		.prepare<[], { revision: number; changed: number; settings: string }>("SELECT * FROM policy WHERE id=1")
		.get();
	return r
		? { revision: r.revision, changedAt: r.changed, config: reflectionConfigSchema.parse(JSON.parse(r.settings)) }
		: disabled();
}

const afterExpiry = `CASE WHEN EXISTS(SELECT 1 FROM requests WHERE event=events.id AND status<>'held')
				THEN 'unknown' ELSE 'observed' END`;
function charged(db: Database.Database) {
	const totals = db
		.prepare<
			[number],
			{
				chargedCalls: number;
				chargedColdInputTokens: number;
				measuredCalls: number;
				measuredColdInputTokens: number;
			}
		>(`SELECT coalesce(sum(calls),0) chargedCalls,coalesce(sum(measured_calls),0) measuredCalls,
	coalesce(sum(measured_cold),0) measuredColdInputTokens,
	coalesce(sum(cold),0) chargedColdInputTokens FROM requests WHERE status<>'held' OR event IN (SELECT id FROM events WHERE state='active' AND expires>?)`)
		.get(Date.now());
	if (!totals) throw new Error("反思预算读取失败");
	return totals;
}

function reportFromRow(row: { payload: string }) {
	const report = reflectionReportSchema.parse(JSON.parse(row.payload));
	if (digest(report.text) !== report.sha256) throw new Error("反思原文摘要不符");
	return report;
}

export function isReflectionEnabled(workspaceId: string): boolean {
	try {
		return new ReflectionStore(workspaceId).policy().config.mode !== "off";
	} catch {
		return false;
	}
}

// 项目永久删除后同名 ID 可被重新分配，不能让新的工作区继承旧试点或原文。
// 保留按工作区状态目录实体绑定的私库，不把内容放入会随工作区迁移的文件集合。
function workspaceStorageKey(workspaceId: string) {
	const directory = resolve(getWorkspaceDirectoryPath(workspaceId));
	if (
		dirname(directory) !== resolve(getWorkspacesRootPath()) ||
		directory !== join(getWorkspacesRootPath(), workspaceId) ||
		workspaceId.includes("/")
	)
		throw new Error("反思工作区标识无效");
	const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
	if (!stat) return null;
	if (!stat.isDirectory()) throw new Error("反思工作区目录异常");
	return identity(workspaceId, String(stat.ino), String(stat.birthtimeNs));
}

// 私库按项目隔开。只读查询不创建目录，不把操作详情、分组或报告放入普通看板投影。
export class ReflectionStore {
	private readonly path: string;
	private readonly generation: string | null;
	constructor(
		readonly workspaceId: string,
		private readonly root = join(getRuntimeHomePath(), "self-reflection"),
	) {
		this.generation = workspaceStorageKey(workspaceId);
		this.path = join(root, `${this.generation}.sqlite`);
	}

	private access<T>(write: boolean, missing: T, run: (db: Database.Database) => T): T {
		if (!this.generation && !write) return missing;
		if (!this.generation || workspaceStorageKey(this.workspaceId) !== this.generation)
			throw new Error("反思工作区已更换或删除");
		const stat = lstatSync(this.path, { throwIfNoEntry: false });
		if (!write && !stat) return missing;
		if (write) mkdirSync(this.root, { mode: 0o700, recursive: true });
		if (!lstatSync(this.root).isDirectory() || (stat && (!stat.isFile() || stat.nlink !== 1)))
			throw new Error("反思存储位置异常");
		const db = new Database(this.path, { readonly: !write, fileMustExist: !write, timeout: 15 });
		try {
			if (write) {
				if (!stat || (stat.mode & 0o777) !== 0o600) chmodSync(this.path, 0o600);
				if (db.pragma("journal_mode", { simple: true }) !== "wal") db.pragma("journal_mode = WAL");
			}
			return db
				.transaction(() => {
					const version = db.pragma("user_version", { simple: true });
					if (write && version === 0) db.exec(schema);
					else if (version !== SELF_REFLECTION_SCHEMA_VERSION) throw new Error("反思存储版本不支持");
					return run(db);
				})
				[write ? "immediate" : "deferred"]();
		} finally {
			db.close();
		}
	}

	policy(): Policy {
		return this.access(false, disabled(), readPolicy);
	}

	// 对外报告中的 sourceId 不能让首评方直接重算分组。调整预算、开关与重启均不换种子。
	samplingSeed(): string {
		const seed = this.access<string | undefined>(
			false,
			undefined,
			(db) => db.prepare<[], { seed: string }>("SELECT seed FROM sampling").get()?.seed,
		);
		if (!seed) throw new Error("分组种子不可用");
		return seed;
	}

	configure(expectedRevision: number, config: ReflectionConfig, now = Date.now()): Policy {
		const validated = reflectionConfigSchema.parse(config);
		return this.access(true, disabled(), (db) => {
			const before = readPolicy(db);
			if (before.revision !== expectedRevision) throw new Error("反思设置已更新，请重新读取。");
			const revision = before.revision + 1;
			// 同模式修改预算仍可接收迟到的本轮交回。切换到试点不能追溯启用前的交回。
			const changedAt = before.revision && before.config.mode === validated.mode ? before.changedAt : now;
			db.prepare("INSERT OR REPLACE INTO policy VALUES(1,?,?,?)").run(
				revision,
				changedAt,
				JSON.stringify(validated),
			);
			db.prepare("UPDATE events SET state='cancelled',reason='config_changed' WHERE state='active'").run();
			return { revision, changedAt, config: validated };
		});
	}

	status(): ReflectionStatus {
		return this.access<ReflectionStatus>(
			false,
			{
				...disabled(),
				chargedCalls: 0,
				chargedColdInputTokens: 0,
				measuredCalls: 0,
				measuredColdInputTokens: 0,
				observations: 0,
				reports: 0,
				eligiblePairs: 0,
				sampledPairs: 0,
				measuredPairs: 0,
				frozenPairs: 0,
				completePairs: 0,
				recent: [],
				paused: [],
			},
			(db) => {
				const counts = db
					.prepare<
						[],
						Pick<
							ReflectionStatus,
							| "reports"
							| "observations"
							| "eligiblePairs"
							| "sampledPairs"
							| "measuredPairs"
							| "frozenPairs"
							| "completePairs"
						>
					>(`
				SELECT count(*) observations, coalesce(sum(eligible),0) eligiblePairs, coalesce(sum(sampled),0) sampledPairs,
				(SELECT count(*) FROM (SELECT event FROM requests WHERE phase='first' AND measured_calls>0 GROUP BY event HAVING count(*)=2)) measuredPairs,
				(SELECT count(*) FROM (SELECT event FROM reports WHERE phase='first' GROUP BY event HAVING count(*)=2)) frozenPairs,
				coalesce(sum(paired),0) completePairs, (SELECT count(*) FROM reports WHERE phase='first') reports FROM events`)
					.get();
				if (!counts) throw new Error("反思计数读取失败");
				const recent = db
					.prepare<[number, number], Omit<ReflectionStatus["recent"][number], "triggers"> & { triggers: string }>(`
				SELECT id,task taskId, at, triggers,minimum_calls minimumCalls,minimum_cold minimumColdInputTokens,
					CASE WHEN state='active' AND expires<=? THEN ${afterExpiry} ELSE state END status,
					CASE WHEN state='active' AND expires<=? THEN 'lease_expired' ELSE reason END reason
					FROM events ORDER BY at DESC, rowid DESC LIMIT 20`)
					.all(Date.now(), Date.now());
				return {
					...readPolicy(db),
					...charged(db),
					...counts,
					paused: db
						.prepare<[], ReflectionStatus["paused"][number]>(
							"SELECT profile,reason,paused_at at FROM paused ORDER BY paused_at DESC",
						)
						.all(),
					recent: recent.map((r) => ({ ...r, triggers: JSON.parse(r.triggers) })),
				};
			},
		);
	}

	resumeProfile(profile: string, at: number) {
		return this.access(
			true,
			false,
			(db) => db.prepare("DELETE FROM paused WHERE profile=? AND paused_at=?").run(profile, at).changes === 1,
		);
	}

	// 未派发的观察可在模式变更或新触发时重新核实。已经交给原生端的请求永不因重试重新抽样或扣费。
	observe(input: Observation, reason: string, now = Date.now()): void {
		this.access(true, undefined, (db) => {
			this.record(db, input, reason, now);
		});
	}

	gap(
		task: string,
		revision: number,
		boundary: string,
		trigger: ReflectionTrigger,
		reason: string,
		{ handback, handoff }: { handback?: string; handoff?: string } = {},
	) {
		this.access(true, undefined, (db) => {
			const policy = readPolicy(db);
			if (policy.revision !== revision || policy.config.mode === "off") return;
			if (handback && db.prepare("SELECT 1 FROM events WHERE handback=?").get(handback)) {
				if (reason === "handback_not_visible")
					db.prepare(
						"UPDATE events SET reason=? WHERE handback=? AND state='skipped' AND reason='handback_boundary_missing'",
					).run(reason, handback);
				return;
			}
			// 未能读取原生边界时，只在同一交棒且交回候选唯一时合并触发原因。晚到的原件可补上关联。
			const separate = identity("gap", task, revision, boundary, trigger, reason);
			let key = separate;
			if (handoff) {
				key = identity("handoff-gap", task, revision, handoff, reason);
				const prior = db
					.prepare<[string], { triggers: string; handback: string | null }>(
						"SELECT triggers, handback FROM events WHERE id=? AND state='skipped'",
					)
					.get(key);
				if (handback && prior?.handback && handback !== prior.handback) key = separate;
				else if (prior) {
					const triggers = new Set<ReflectionTrigger>(JSON.parse(prior.triggers));
					if (!triggers.has(trigger))
						db.prepare("UPDATE events SET triggers=?,handback=coalesce(handback,?) WHERE id=?").run(
							JSON.stringify([...triggers, trigger]),
							handback ?? null,
							key,
						);
					return;
				}
			}
			db.prepare(`INSERT OR IGNORE INTO events(id,owner,task,revision,at,triggers,source,state,reason,handback)
			VALUES(?,?,?,?,?,?,'{}','skipped',?,?)`).run(
				key,
				identity(task),
				task,
				revision,
				Date.now(),
				JSON.stringify([trigger]),
				reason,
				handback ?? null,
			);
		});
	}

	private record(db: Database.Database, input: Observation, reason: string, now: number) {
		const { source: s, revision } = input;
		const policy = readPolicy(db);
		if (s.workspaceId !== this.workspaceId || policy.revision !== revision || policy.config.mode === "off")
			return null;
		const key = boundaryKey(s);
		const handback = s.handback
			? identity(s.workspaceId, s.taskId, s.taskCreatedAt, s.handback.base, s.handback.candidate)
			: null;
		// 转录与原件先后落盘时，以后到的同一候选完整证据替换占位缺口，绝不影响已有发布。
		if (handback) db.prepare("DELETE FROM events WHERE handback=? AND state='skipped'").run(handback);
		const row = db
			.prepare<[string], { triggers: string; state: string }>("SELECT triggers,state FROM events WHERE id=?")
			.get(key);
		const triggers = JSON.stringify([...new Set([...(row ? JSON.parse(row.triggers) : []), ...input.triggers])]);
		if (row && row.state !== "observed") {
			if (triggers !== row.triggers) db.prepare("UPDATE events SET triggers=? WHERE id=?").run(triggers, key);
			return null;
		}
		if (
			handback &&
			db
				.prepare(
					"SELECT 1 FROM events WHERE handback=? AND id<>? AND (state<>'observed' OR (reason='observe_only' AND revision=?))",
				)
				.get(handback, key, revision)
		)
			return null;
		db.prepare(`INSERT INTO events(id,owner,task,handback,revision,at,triggers,source,state,reason)
		VALUES(?,?,?,?,?,?,?,?,'observed',?)
		ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,triggers=excluded.triggers,handback=coalesce(excluded.handback,handback),
			reason=excluded.reason,source=excluded.source,at=excluded.at,minimum_calls=NULL,minimum_cold=NULL`).run(
			key,
			ownerKey(s),
			s.taskId,
			handback,
			revision,
			now,
			triggers,
			JSON.stringify(s),
			reason,
		);
		return { key, policy };
	}

	claim(input: Admission, limit: Reservation, expires: number, now = Date.now()): Admission | "busy" | null {
		return this.access<Admission | "busy" | null>(true, null, (db) => {
			// 未提交的快照在原租期结束后可重新核验。任一请求已登记时无法排除实际发送，保留未知。
			db.prepare(
				`UPDATE events SET state=${afterExpiry}, reason='lease_expired' WHERE state='active' AND expires<=?`,
			).run(now);
			const recorded = this.record(db, input, "not_admitted", now);
			if (!recorded || recorded.policy.config.mode !== "pilot" || expires <= now) return null;
			const { key } = recorded;
			const busy = db.prepare("SELECT 1 FROM events WHERE owner=? AND state='active'").get(ownerKey(input.source));
			const paused = db.prepare("SELECT 1 FROM paused WHERE profile=?").get(input.profile);
			if (busy || paused) {
				db.prepare("UPDATE events SET reason=? WHERE id=?").run(busy ? "busy" : "path_paused", key);
				return busy ? "busy" : null;
			}
			// 同一事务优先留出标准首报，再决定是否有能力做完整配对和补证。
			const spent = charged(db),
				config = recorded.policy.config;
			const slots = Math.floor(
				Math.min(
					(config.maxCalls - spent.chargedCalls) / limit.requests,
					(config.maxColdInputTokens - spent.chargedColdInputTokens) / limit.coldTokens,
				),
			);
			if (![limit.requests, limit.coldTokens, slots].every((n) => Number.isSafeInteger(n) && n > 0)) {
				db.prepare(
					"UPDATE events SET reason='budget_or_path_unavailable',minimum_calls=?,minimum_cold=? WHERE id=?",
				).run(limit.requests, limit.coldTokens, key);
				return null;
			}
			const pair = input.pair && slots >= 3;
			const job = {
				...input,
				pairEligible: input.pairEligible && slots >= 3,
				pair,
				supplement: input.supplement && slots >= (pair ? 5 : 2),
			};
			db.prepare("DELETE FROM requests WHERE event=? AND status='held'").run(key);
			const hold = db.prepare(
				"INSERT INTO requests(event,arm,phase,child,calls,cold,status) VALUES(?,?,?,'',?,?,'held')",
			);
			const retain = (arm: Arm, phase: Phase) => hold.run(key, arm, phase, limit.requests, limit.coldTokens);
			retain("standard", "first");
			if (job.supplement) retain("standard", "supplement");
			if (job.pair) {
				retain("open", "first");
				if (job.supplement) retain("open", "supplement");
				retain("open", "unblind");
			}
			db.prepare(`UPDATE events SET state='active',reason=NULL,profile=?,eligible=?,sampled=?,supplement=?,
				instructions=?,instruction_version=?,lease=?,expires=? WHERE id=?`).run(
				input.profile,
				+job.pairEligible,
				+job.pair,
				+job.supplement,
				input.standard,
				instructionVersion,
				input.lease,
				expires,
				key,
			);
			return job;
		});
	}

	private active(db: Database.Database, input: Admission) {
		const policy = readPolicy(db);
		if (
			policy.config.mode !== "pilot" ||
			policy.revision !== input.revision ||
			!db
				.prepare("SELECT 1 FROM events WHERE id=? AND state='active' AND revision=? AND lease=? AND expires>?")
				.get(boundaryKey(input.source), input.revision, input.lease, Date.now())
		)
			throw new Error("反思作业已失效");
	}

	// 按每次派发的保守上界计费。中断、计量缺失、跨重启都不退还可能已经使用的额度。
	reserve(input: Admission, op: Operation, childId: string): boolean {
		return this.access(true, false, (db) => {
			this.active(db, input);
			if (db.prepare("SELECT 1 FROM paused WHERE profile=?").get(input.profile)) return false;
			return (
				db
					.prepare(
						"UPDATE requests SET status='intent',child=? WHERE event=? AND arm=? AND phase=? AND status='held'",
					)
					.run(childId, boundaryKey(input.source), op.arm, op.phase).changes === 1
			);
		});
	}

	recordFailure(
		input: Admission,
		op: Operation,
		childId: string,
		delivery: "unregistered" | "unknown" | "unconfirmed",
		turnId: string | null,
	) {
		this.access(true, undefined, (db) => {
			const update = db
				.prepare(`UPDATE requests SET status=?,receipt=?
				WHERE event=? AND arm=? AND phase=? AND child=? AND status='intent'
				AND EXISTS(SELECT 1 FROM events WHERE id=event AND lease=?)`)
				.run(
					delivery === "unregistered" ? "held" : "intent",
					JSON.stringify({ delivery, turnId }),
					boundaryKey(input.source),
					op.arm,
					op.phase,
					childId,
					input.lease,
				);
			if (update.changes !== 1) throw Error("缺少可核验的分身派发记录");
		});
	}

	measure(input: Admission, op: Operation, usage: Reservation, receipt: unknown) {
		this.access(true, undefined, (db) => {
			this.active(db, input);
			const result = db
				.prepare(`UPDATE requests SET status='returned',receipt=?,
				measured_calls=?,measured_cold=?,calls=?,cold=?
				WHERE event=? AND arm=? AND phase=? AND status='intent'`)
				.run(
					JSON.stringify(receipt),
					usage.requests,
					usage.coldTokens,
					usage.requests,
					usage.coldTokens,
					boundaryKey(input.source),
					op.arm,
					op.phase,
				);
			if (result.changes !== 1) throw new Error("计量与派发记录不匹配");
		});
	}

	freeze(input: Admission, op: Operation, text: string, warnings: ReflectionReport["warnings"] = []) {
		const event = boundaryKey(input.source);
		const report = reflectionReportSchema.parse({
			version: SELF_REFLECTION_SCHEMA_VERSION,
			reportId: randomUUID(),
			sourceId: event,
			source: input.source,
			triggers: input.triggers,
			harnessVersion: input.harnessVersion,
			model: input.model,
			evidence: input.evidence,
			frozenAt: Date.now(),
			warnings,
			text,
			sha256: digest(text),
		});
		this.access(true, undefined, (db) => {
			this.active(db, input);
			const r = db
				.prepare("UPDATE requests SET status='frozen' WHERE event=? AND arm=? AND phase=? AND status=?")
				.run(event, op.arm, op.phase, warnings.includes("missing_usage") ? "intent" : "returned");
			if (r.changes !== 1) throw new Error("缺少对应的唯一派发记录");
			db.prepare("INSERT INTO reports(report_id,event,arm,phase,payload) VALUES(?,?,?,?,?)").run(
				report.reportId,
				event,
				op.arm,
				op.phase,
				JSON.stringify(report),
			);
			// 配置变更或进程退出可能发生在冻结与清理之间，解盲完成标志须和无异常的附录一同提交。
			if (op.phase === "unblind" && op.arm === "open" && !warnings.length)
				db.prepare("UPDATE events SET paired=1 WHERE id=?").run(event);
		});
	}

	finish(input: Admission, reason: string | null, pause = false) {
		return this.access(true, false, (db) => {
			const event = boundaryKey(input.source);
			if (pause) db.prepare("INSERT OR IGNORE INTO paused VALUES(?,?,?)").run(input.profile, reason, Date.now());
			const submitted = !!db.prepare("SELECT 1 FROM requests WHERE event=? AND status<>'held'").get(event);
			const state = !submitted
				? "observed"
				: reason === null || reason === "pair_unavailable"
					? "complete"
					: "incomplete";
			db.prepare(`UPDATE events SET state=?,reason=? WHERE id=? AND state='active' AND lease=?`).run(
				state,
				!submitted && reason === "native_result_unknown" ? "capture_unavailable" : reason,
				event,
				input.lease,
			);
			return !submitted;
		});
	}

	read(request: { after?: string; limit?: number }): ReflectionPage {
		const { after, limit } = reflectionPageRequestSchema.parse(request);
		// 游标为已交付首报的不可变身份，查询在同一项目内解引用，未知游标不静默回到开头。
		const page = this.access<ReflectionPage | null>(false, null, (db) => {
			const from = after
				? db
						.prepare<[string], { seq: number }>("SELECT seq FROM reports WHERE report_id=? AND phase='first'")
						.get(after)?.seq
				: 0;
			if (from === undefined) throw new Error("反思游标不属于当前项目");
			const rows = db
				.prepare<[number, number], { payload: string }>(
					"SELECT payload FROM reports WHERE seq>? AND phase='first' ORDER BY seq LIMIT ?",
				)
				.all(from, limit + 1);
			const items = rows.slice(0, limit).map(reportFromRow);
			return {
				version: SELF_REFLECTION_SCHEMA_VERSION,
				items,
				cursor: items.at(-1)?.reportId ?? after ?? null,
				more: rows.length > limit,
			};
		});
		if (!page && after) throw new Error("反思游标不存在");
		return page ?? { version: SELF_REFLECTION_SCHEMA_VERSION, items: [], cursor: null, more: false };
	}

	/** 仅供本实例的可信消费方读取。封存判定由评价系统注入，不能由 HTTP 入参或分析者声明。 */
	async reviewed(reportId: string, isLocked: (id: string, sha256: string) => Promise<boolean>) {
		const first = this.access(false, [], (db) =>
			db
				.prepare<
					[number, string],
					{
						id: string;
						event: string;
						payload: string;
						arm: Arm;
						instructionVersion: number;
						sampled: number;
						paired: number;
					}
				>(`
			SELECT f.report_id id, f.event, f.payload, f.arm, e.instruction_version instructionVersion, e.sampled, e.paired
			FROM reports f JOIN events e ON e.id=f.event
			WHERE (e.state NOT IN ('active','observed') OR (e.state='active' AND e.expires<=?)) AND f.phase='first'
				AND f.event=(SELECT event FROM reports WHERE report_id=? AND phase='first')`)
				.all(Date.now(), reportId)
				.map((row) => {
					const report = reportFromRow(row);
					if (report.reportId !== row.id || report.sourceId !== row.event) throw new Error("反思首报归属不符");
					return { report, row };
				}),
		);
		const target = first.find(({ report }) => report.reportId === reportId);
		if (!target) return null;
		const locks = await Promise.all(first.map(({ report }) => isLocked(report.reportId, report.sha256)));
		if (!locks.every((locked) => locked === true)) return null;
		const { report: original, row } = target;
		const appendices = this.access(false, [], (db) =>
			db
				.prepare<[string, Arm], { phase: "unblind" | "supplement"; payload: string }>(`
			SELECT phase,payload FROM reports WHERE event=? AND arm=? AND phase<>'first' ORDER BY seq`)
				.all(original.sourceId, row.arm)
				.map((item) => ({ parentReportId: reportId, phase: item.phase, report: reportFromRow(item) })),
		);
		// 从持久化的实际分组取证。解盲失败、只有一份首报或两份正文相同时也不能靠顺序推断。
		return {
			original,
			appendices,
			experiment: {
				arm: row.arm,
				instructionVersion: row.instructionVersion,
				pairSampled: row.sampled === 1,
				pairCompleted: row.paired === 1,
				groupDisclosure: groupDisclosure(original.text),
			},
		};
	}
}

// 下游可在本机进程中挂接。盲评材料不包含任何可按任务、时间、轮次或采样 ID 串联的管理字段。
// 正文是冻结原文，本身可能带工作背景，不承诺语义匿名。
export function createReflectionSignalReader(
	workspaceId: string,
	isLocked: (reportId: string, sha256: string) => Promise<boolean>,
) {
	const store = new ReflectionStore(workspaceId);
	return {
		read(input: { after?: string; limit?: number }) {
			const page = store.read(input);
			return { ...page, items: page.items.map(({ reportId, text, sha256 }) => ({ reportId, text, sha256 })) };
		},
		reviewed: (id: string) => store.reviewed(id, isLocked),
	};
}
