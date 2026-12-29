import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import Database from "better-sqlite3";
import { z } from "zod";
import type {
	CockpitConflict,
	CockpitItem,
	CockpitMaterial,
	CockpitOriginal,
	CockpitOriginalRequest,
	CockpitRegistration,
	CockpitTarget,
} from "../core/api-contract";
import { cockpitConflictSchema, cockpitMaterialSchema } from "../core/cockpit-contract";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { listWorkspaceIndexEntries, readRegisteredWorkspaceBoardAndSessionsReadOnly } from "../state/workspace-state";
import { readCockpitDecisions } from "../user-intent-records/cockpit-projection";
import type { DecisionView } from "../user-intent-records/decision-ledger";
import type { Cards } from "./facts";
import { base, identity } from "./projection";
import { handlingDirectory, withRecordLock } from "./records";

type Input = CockpitMaterial | CockpitConflict;
type Delegation = CockpitConflict["delegations"][number];
type Original = NonNullable<CockpitMaterial["parts"][number]["original"]>;
type Task = Pick<Delegation, "workspaceId" | "taskId" | "taskCreatedAt">;

// 由生产方核实指定操作与回执的完整内容，返回的原件只限该修订。没有适配器时拒绝写入。
export interface CockpitProviders {
	material?: {
		verify: (m: CockpitMaterial, repoPath: string) => Promise<boolean>;
		original: (m: CockpitMaterial, ref: Original, repoPath: string) => Promise<Buffer | null>;
	};
	delegation?: (
		ref: Delegation,
		repoPath: string,
	) => Promise<
		| (Delegation & {
				initiator: "user" | "assistant" | "agent";
				occurredAt: number;
				basis: string;
				taskInstanceId: string;
		  })
		| null
	>;
}
// 该能力由受信连接适配器提供，不能从请求体构造。提交前同步复核对应角色 grant、操作与有效期。
export type CockpitWriteGrant = {
	role: "handback" | "deployment" | "chair";
	isCurrent: (input: Input) => boolean;
	commit?: (write: () => CockpitRegistration) => CockpitRegistration;
};
function deny(): never {
	throw new TRPCError({ code: "FORBIDDEN", message: "生产方、归属或依据无法核实" });
}
function changed(): never {
	throw new TRPCError({ code: "CONFLICT", message: "来源版本已更新，请重新核对" });
}
const schema = z.union([cockpitMaterialSchema, cockpitConflictSchema]);
export function registryPath() {
	return join(handlingDirectory(), "sources.sqlite");
}
function open(write: boolean) {
	const path = registryPath();
	if (!write && !statSync(path, { throwIfNoEntry: false })) return null;
	if (write) mkdirSync(handlingDirectory(), { recursive: true, mode: 0o700 });
	const db = new Database(path, { readonly: !write, fileMustExist: !write, timeout: 1000 });
	try {
		if (write) {
			chmodSync(path, 0o600);
			db.exec(`CREATE TABLE IF NOT EXISTS sources(
 number INTEGER PRIMARY KEY,operation TEXT NOT NULL UNIQUE,item TEXT NOT NULL,
 revision TEXT NOT NULL,source TEXT NOT NULL,body TEXT NOT NULL,recorded INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS source_versions ON sources(item,number);`);
		}
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}
type Row = { item: string; revision: string; source: string; body: string; recorded: number };
function description(input: Input) {
	const material = "producer" in input;
	const source: CockpitItem["source"] = material ? input.producer : "conflict";
	const sourceId = material
		? identity(
				input.instanceId,
				input.workspaceId,
				input.taskId,
				input.taskCreatedAt,
				input.deploymentId ?? input.candidate,
			)
		: identity(input.instanceId, input.conflictId);
	const item = base(source, input.instanceId, sourceId, sourceId, "", 0);
	return { source, sourceId, itemId: item.itemId, occurrenceId: item.occurrenceId };
}
function parse(row: Row) {
	const input = schema.parse(JSON.parse(row.body));
	const { source, itemId } = description(input);
	if (row.item !== itemId || row.source !== source || !safe(input)) throw new Error("来源记录不可核对");
	return input;
}
function safe(input: unknown) {
	return scanOutboundWorkingAgentPromptForQuotaLeakage(JSON.stringify(input)).allowed;
}
function cardKey(t: Task) {
	return identity(t.workspaceId, t.taskId);
}
async function currentCards(tasks: Task[]) {
	const projects = await listWorkspaceIndexEntries({ requireCompleteRead: true });
	const cards: Cards = new Map();
	for (const id of new Set(tasks.map((t) => t.workspaceId))) {
		const project = projects.find((p) => p.workspaceId === id) ?? deny();
		const view = await readRegisteredWorkspaceBoardAndSessionsReadOnly(getRuntimeHomePath(), id);
		for (const column of view?.board?.columns ?? [])
			for (const card of column.cards) {
				if (!isTaskCardMovedOutToPeerInstance(card))
					cards.set(identity(id, card.id), { taskCreatedAt: card.createdAt, repoPath: project.repoPath });
			}
	}
	return cards;
}
function repo(cards: Cards, t: Task) {
	const card = cards.get(cardKey(t));
	return card?.taskCreatedAt === t.taskCreatedAt ? card.repoPath : null;
}
async function materialOwner(input: CockpitMaterial, cards: Cards, providers: CockpitProviders) {
	const path = repo(cards, input);
	return path && (await providers.material?.verify(input, path)) ? path : null;
}

async function resolveConflict(
	c: CockpitConflict,
	providers: CockpitProviders,
	cards: Cards,
	decisions: DecisionView[],
) {
	const decision = decisions.find((d) => d.versions.at(-1)?.reference === c.decisionReference);
	const v = decision?.versions.at(-1);
	const quote = v?.quotes[c.quoteIndex];
	if (!quote?.verified || quote.hidden || !quote.quoteText || decision?.withdrawal || !providers.delegation)
		return null;
	const time = new Intl.DateTimeFormat("zh-CN", { timeZone: c.timeZone, dateStyle: "short", timeStyle: "medium" });
	const tasks = new Map<
		string,
		{ initiator: string; occurredAt: number; basis: string; workspaceId: string; taskId: string }
	>();
	const seen = new Map<string, string>();
	for (const ref of c.delegations) {
		const root = repo(cards, ref);
		if (!root) return null;
		const proof = await providers.delegation(ref, root);
		if (
			!proof ||
			proof.sourceId !== ref.sourceId ||
			proof.version !== ref.version ||
			cardKey(ref) !== cardKey(proof) ||
			proof.taskCreatedAt !== ref.taskCreatedAt ||
			!proof.taskInstanceId.trim() ||
			!proof.basis.trim() ||
			!Number.isSafeInteger(proof.occurredAt) ||
			proof.occurredAt < c.from ||
			proof.occurredAt >= c.to ||
			!safe(proof)
		)
			return null;
		const key = identity(cardKey(ref), ref.taskCreatedAt);
		if (seen.has(key) && seen.get(key) !== proof.taskInstanceId) return null;
		seen.set(key, proof.taskInstanceId);
		const old = tasks.get(proof.taskInstanceId);
		if (old && old.initiator !== proof.initiator) return null;
		if (!old || proof.occurredAt < old.occurredAt) tasks.set(proof.taskInstanceId, proof);
	}
	const entries = [...tasks.values()].sort((a, b) => a.occurredAt - b.occurredAt);
	const first = entries[0];
	if (!first) return null;
	const count = (who: string) => entries.filter((e) => e.initiator === who).length;
	const evidence = [
		{ partId: "quote", label: "当时原话", text: `${c.decisionReference} · ${v?.status} · ${quote.sourceQuote}` },
		{
			partId: "window",
			label: "统计范围",
			text: `${time.format(c.from)} 至 ${time.format(c.to)}（不含）· ${c.timeZone} · ${c.basis}`,
		},
		{
			partId: "count",
			label: "发起卡数",
			text: `按任务去重 ${tasks.size} 张 · 本人 ${count("user")} · 全局 Agent ${count("assistant")} · 任务 agent ${count("agent")}`,
		},
		{ partId: "start", label: "最早偏离", text: time.format(first.occurredAt) },
		{ partId: "reason", label: "判断依据", text: c.reason },
		...entries.map((e) => ({
			partId: identity("delegation", e.workspaceId, e.taskId),
			label: "委托依据",
			text: `${e.workspaceId} / ${e.taskId} · ${e.basis}`,
		})),
	];
	if (c.correction) evidence.push({ partId: "correction", label: "已纠正", text: c.correction });
	return safe(evidence) ? { evidence, first: first.occurredAt } : null;
}

// 校验耗时的原始资料后再进锁。用完整操作号去重，修订以当前版本作比较并交换。
export async function registerSource(
	input: Input,
	grant: CockpitWriteGrant,
	providers: CockpitProviders,
): Promise<CockpitRegistration> {
	const body = schema.parse(input);
	const material = "producer" in body;
	if (grant.role !== (material ? body.producer : "chair") || !safe(body) || !grant.isCurrent(body)) deny();
	if ((await readPersistentKanbanInstanceIdentityIfAlreadyCreated())?.persistentKanbanInstanceId !== body.instanceId)
		deny();
	// 原操作已确认时，只向同一受权主体返回原回执，不以当前任务或决定的新版本否定旧事实。
	const dbRead = open(false);
	try {
		const recorded = dbRead?.prepare<[string], Row>("SELECT * FROM sources WHERE operation=?").get(body.operationId);
		if (recorded) {
			if (recorded.body !== JSON.stringify(body)) changed();
			if (!grant.isCurrent(body)) deny();
			const { itemId, occurrenceId } = description(body);
			return {
				itemId,
				occurrenceId,
				revision: recorded.revision,
				...(material ? {} : { conflictId: body.conflictId }),
			};
		}
	} finally {
		dbRead?.close();
	}
	const cards = await currentCards(material ? [body] : body.delegations);
	if (material) {
		if (!(await materialOwner(body, cards, providers))) deny();
	} else if (!(await resolveConflict(body, providers, cards, (await readCockpitDecisions()) ?? []))) deny();
	const { source, itemId, occurrenceId } = description(body);
	const address = material ? { itemId, occurrenceId } : { itemId, occurrenceId, conflictId: body.conflictId };
	return withRecordLock(async () => {
		const commit = () => {
			const db = open(true) ?? deny();
			try {
				return db
					.transaction(() => {
						if (!grant.isCurrent(body)) deny();
						const existing = db
							.prepare<[string], Row>("SELECT * FROM sources WHERE operation=?")
							.get(body.operationId);
						if (existing) {
							if (existing.body !== JSON.stringify(body)) changed();
							return { ...address, revision: existing.revision };
						}
						const prior = db
							.prepare<[string], Row>("SELECT * FROM sources WHERE item=? ORDER BY number DESC LIMIT 1")
							.get(itemId);
						if ((prior?.revision ?? null) !== body.expectedRevision) changed();
						const { operationId, expectedRevision, ...content } = body;
						const previous = prior ? parse(prior) : null;
						const same =
							previous &&
							identity({ ...previous, operationId: undefined, expectedRevision: undefined }) ===
								identity(content);
						const revision = same && prior ? prior.revision : identity(itemId, expectedRevision, content);
						db.prepare(
							"INSERT INTO sources(operation,item,revision,source,body,recorded) VALUES(?,?,?,?,?,?)",
						).run(operationId, itemId, revision, source, JSON.stringify(body), Date.now());
						return { ...address, revision };
					})
					.immediate();
			} finally {
				db.close();
			}
		};
		return grant.commit ? grant.commit(commit) : commit();
	});
}

export function assertRegisteredRevision(item: CockpitItem) {
	if (item.source !== "handback" && item.source !== "deployment" && item.source !== "conflict") return;
	const db = open(false);
	try {
		const latest = db
			?.prepare<[string], Row>("SELECT * FROM sources WHERE item=? ORDER BY number DESC LIMIT 1")
			.get(item.itemId);
		if (latest?.revision !== (item.currentRevision ?? item.revision)) changed();
	} finally {
		db?.close();
	}
}

function readRows(conflict: boolean, target?: CockpitTarget) {
	const db = open(false);
	if (!db) return [];
	try {
		const rows = target
			? db
					.prepare<[string, number], Row>(
						"SELECT * FROM sources WHERE item=? AND (source='conflict')=? ORDER BY number DESC LIMIT 1",
					)
					.all(target.itemId, Number(conflict))
			: db
					.prepare<[number], Row>(
						`SELECT * FROM sources WHERE number IN (SELECT MAX(number) FROM sources WHERE (source='conflict')=? GROUP BY item)`,
					)
					.all(Number(conflict));
		const version = db.prepare<[string, string], Row>(
			"SELECT * FROM sources WHERE item=? AND revision=? ORDER BY number LIMIT 1",
		);
		return rows.map((latest) => {
			// 同一修订的重复登记只新增操作回执。取首次登记时的前驱，不能把本版当作自己的前一版。
			const selected = version.get(latest.item, target?.revision ?? latest.revision) ?? latest;
			const body = parse(selected);
			const prior = body.expectedRevision ? version.get(selected.item, body.expectedRevision) : undefined;
			return { latest, selected, body, prior };
		});
	} finally {
		db.close();
	}
}
function registrationItem(body: Input, row: Row, now: number) {
	const { source, sourceId } = description(body);
	const item = base(source, body.instanceId, sourceId, sourceId, row.revision, now);
	item.eventAt = "producer" in body ? body.eventAt : row.recorded;
	if ("conflictId" in body) {
		item.conflictId = body.conflictId;
		item.href = `/?view=cockpit&conflict=${encodeURIComponent(body.conflictId)}&rev=${row.revision}`;
	}
	return item;
}
export async function readRegistrations(
	conflict: boolean,
	providers: CockpitProviders,
	cards: Cards,
	instanceId: string | null,
	target: CockpitTarget | undefined,
	unreadable: Set<string> | null,
	excluded: Set<string>,
) {
	const rows = readRows(conflict, target);
	if (!rows.length && !(conflict ? providers.delegation : providers.material)) return null;
	const decisions = conflict && rows.length ? await readCockpitDecisions() : null;
	const items: CockpitItem[] = [];
	for (const { body, selected, prior, latest } of rows) {
		const tasks = "producer" in body ? [body] : body.delegations;
		if (!unreadable || tasks.some((t) => unreadable.has(t.workspaceId) || excluded.has(cardKey(t)))) continue;
		const item = registrationItem(body, selected, Date.now());
		item.historical = selected.revision !== latest.revision;
		if (item.historical) item.currentRevision = latest.revision;
		item.section = conflict ? "conflicts" : "materials";
		const local = instanceId === body.instanceId;
		const stale = () => {
			item.headline = conflict ? "矛盾依据已失效，判断暂停" : "材料归属或回执暂不可核对";
			item.sourceStatus = "待核对";
			item.historical = true;
			item.risk = "已暂停显示，待来源重新核验。";
		};
		if ("producer" in body) {
			item.workspaceId = body.workspaceId;
			item.taskId = body.taskId;
			item.taskCreatedAt = body.taskCreatedAt;
			if (!repo(cards, body)) {
				stale();
				item.workspaceId = null;
				item.taskId = null;
				item.taskCreatedAt = null;
				items.push(item);
				continue;
			}
			if (!local) {
				stale();
				items.push(item);
				continue;
			}
			const current = parse(latest);
			if (!("producer" in current) || current.state === "revoked" || body.state === "revoked") {
				item.headline = "生产方已撤销这份材料";
				item.sourceStatus = "已撤销";
				item.historical = true;
			} else if (!(await materialOwner(body, cards, providers))) stale();
			else {
				item.headline = body.conclusion;
				item.sourceRef.candidate = body.candidate;
				item.sourceRef.deploymentId = body.deploymentId;
				item.sourceStatus =
					body.state === "candidate"
						? "候选待核对"
						: body.producer === "handback"
							? "已交回 · 部署未由此确认"
							: "部署已有回执";
				item.nextStep = "如需批示，请在此留下意见。发布授权和部署核验仍在原入口进行。";
				item.risk = [...body.risks, ...body.untested.map((text) => `未测 · ${text}`)].join("；") || null;
				item.evidence = [
					{
						partId: "_receipt",
						label: "回执",
						text: `${item.sourceStatus} · ${body.receiptId} · ${new Date(body.eventAt).toISOString()}`,
					},
					{ partId: "_candidate", label: "提交", text: body.candidate },
					...(body.deploymentId ? [{ partId: "_deployment", label: "部署", text: body.deploymentId }] : []),
					...body.parts.map((p) => ({
						partId: identity("part", p.partId),
						label: p.label,
						text: p.text,
						originalKind: p.original?.kind,
					})),
				];
			}
		} else {
			const proof = local ? await resolveConflict(body, providers, cards, decisions ?? []) : null;
			if (!proof) stale();
			else {
				item.headline = body.judgment;
				item.sourceRef.decisionReferences = [body.decisionReference];
				item.sourceStatus = `全局 Agent 判断 · ${body.branch}`;
				item.confidence = body.confidence;
				item.evidence = proof.evidence;
				item.earliestSignAt = proof.first;
				item.nextStep = "「就这样」仅停止对这个版本的提醒，不会改变决定。";
				if (!item.historical) item.capabilities.push("acceptAsIs");
			}
		}
		const comparison = item.currentRevision ? latest : prior;
		if (comparison && item.evidence.length) {
			const old = parse(comparison);
			const allowed =
				"producer" in old
					? old.state !== "revoked" && (await materialOwner(old, cards, providers))
					: await resolveConflict(old, providers, cards, decisions ?? []);
			if (allowed) {
				const before = registrationItem(old, comparison, item.observedAt);
				const summary = (input: Input) =>
					"producer" in input
						? [
								input.conclusion,
								...input.risks,
								...input.untested.map((t) => `未测 · ${t}`),
								...input.parts.map((p) => `${p.label} · ${p.text}`),
							].join("\n")
						: [input.judgment, input.reason, input.basis].join("\n");
				item.comparison = {
					before: summary(item.currentRevision ? body : old),
					after: summary(item.currentRevision ? old : body),
					beforeRevision: item.currentRevision ? selected.revision : comparison.revision,
					afterRevision: item.currentRevision ? comparison.revision : selected.revision,
					previousHref: item.currentRevision ? undefined : before.href,
				};
			}
		}
		items.push(item);
	}
	return items;
}

export async function readOriginal(
	input: CockpitOriginalRequest,
	providers: CockpitProviders,
): Promise<CockpitOriginal> {
	const unavailable = (
		reason: "unconnected" | "missing" | "expired" | "forbidden" | "unavailable",
	): CockpitOriginal => ({
		kind: "unavailable",
		reason,
	});
	try {
		if (!providers.material) return unavailable("unconnected");
		const row = readRows(false, input).find(
			(r) => r.selected.item === input.itemId && r.selected.revision === input.revision,
		);
		if (!row || !("producer" in row.body) || description(row.body).occurrenceId !== input.occurrenceId)
			return unavailable("missing");
		const latest = parse(row.latest);
		const body = row.body;
		if (!("producer" in latest) || latest.state === "revoked" || body.state === "revoked")
			return unavailable("expired");
		const ref = body.parts.find((p) => identity("part", p.partId) === input.partId)?.original;
		if (!ref) return unavailable("missing");
		const current = async () => {
			if (
				(await readPersistentKanbanInstanceIdentityIfAlreadyCreated())?.persistentKanbanInstanceId !==
				body.instanceId
			)
				return null;
			return materialOwner(body, await currentCards([body]), providers);
		};
		const path = await current();
		if (!path) return unavailable("forbidden");
		const bytes = await providers.material.original(body, ref, path);
		if (!bytes) return unavailable("missing");
		if (bytes.length > 2 * 1024 * 1024 || createHash("sha256").update(bytes).digest("hex") !== ref.sha256)
			return unavailable("expired");
		if ((await current()) !== path) return unavailable("forbidden");
		assertRegisteredRevision(registrationItem(latest, row.latest, Date.now()));
		if (ref.kind === "text") {
			const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			if (!safe(text)) return unavailable("forbidden");
			return { kind: "text", text };
		}
		if (
			bytes.length < 33 ||
			bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
			bytes.toString("ascii", 12, 16) !== "IHDR" ||
			bytes.readUInt32BE(16) > 4096 ||
			bytes.readUInt32BE(20) > 4096
		)
			return unavailable("unavailable");
		return { kind: "png", base64: bytes.toString("base64") };
	} catch {
		return unavailable("unavailable");
	}
}
