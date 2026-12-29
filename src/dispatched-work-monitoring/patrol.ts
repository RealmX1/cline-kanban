import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { readMonitorState, safeForMonitoring, saveMonitorState } from "./monitoring-store";
import type { MonitoringObservation, PatrolCard } from "./observation";
import { patrolOptions, type RunPatrol, runPatrolProcess } from "./patrol-process";
import { patrolConclusion, patrolFailure, patrolPrompt, validateReport } from "./patrol-report";
import type { PendingItem } from "./pending-item";
import type { RuleFinding } from "./rules";

const hour = 3600000;
const file = "patrol.json";
const capacity = 256;
const windowEntry = z.object({
	card: z.string(),
	evidenceKey: z.string(),
	workspaceId: z.string(),
	taskId: z.string(),
	createdAt: z.number(),
	sessionId: z.string(),
	conclusion: patrolConclusion,
	at: z.number(),
	runId: z.string().uuid(),
});
const schema = z.object({
	at: z.number().nullable(),
	running: z.string().uuid().nullable(),
	attempts: z.number(),
	failures: z.number(),
	streak: z.number(),
	timeouts: z.number(),
	lastFailure: patrolFailure.optional(),
	since: z.number().nullable(),
	window: z.array(windowEntry).max(capacity),
	gaps: z.array(z.object({ id: z.string(), since: z.number() })).max(64),
	cursor: z.number(),
	full: z.number().nullable(),
});
type State = z.infer<typeof schema>;
const initial = (): State => ({
	at: null,
	running: null,
	attempts: 0,
	failures: 0,
	streak: 0,
	timeouts: 0,
	since: null,
	window: [],
	gaps: [],
	cursor: 0,
	full: null,
});
const headlines = {
	watch_lost: "承诺继续盯进展，但会话停下且未见后台承接",
	done: "发言提到已完成，卡片进展尚未体现",
	blocked: "发言提到卡住，卡片进展尚未体现",
};
const ref = (c: PatrolCard) => ({
	workspaceId: c.workspaceId,
	taskId: c.taskId,
	createdAt: c.createdAt,
	sessionId: c.sessionId,
});
export function patrolCardKey(c: PatrolCard) {
	return createHash("sha256")
		.update(JSON.stringify(ref(c)))
		.digest("hex")
		.slice(0, 16);
}
export function patrolMaterial(c: PatrolCard) {
	const structured = {
		card: patrolCardKey(c),
		turnOwner: c.turnOwner,
		liveness: c.liveness,
		column: c.column,
		background: c.background,
		gitAhead: c.gitAhead,
	};
	if (c.redacted || !safeForMonitoring(JSON.stringify(c))) return structured;
	return {
		...structured,
		taskId: c.taskId,
		progress: c.progress?.slice(-240),
		assistant: c.assistant?.slice(-600),
		claims: c.claims,
	};
}

function findings(state: State, directory: string, o: MonitoringObservation) {
	const make = (key: string, at: number, headline: string): RuleFinding => ({
		ruleId: "patrol_failure",
		mergeKey: `patrol:${key}`,
		occurrenceKey: String(at),
		reportOnlyOncePerMergeKey: false,
		workspaceId: null,
		taskId: null,
		taskCreatedAt: null,
		conversationSessionId: null,
		headline,
		category: "inform",
		confidence: "certain",
		earliestSignAt: at,
		evidence: [{ kind: "file", locator: join(directory, file), note: "最近巡查状态" }],
		suggestedNextStep: "请检查巡查记录与运行环境。",
		suggestsNewTask: false,
		waitingOn: null,
		decision: null,
		facts: { variant: key },
	});
	const result: RuleFinding[] = [];
	if (state.streak >= 2 && state.since !== null)
		result.push({
			...make("failure", state.since, "巡查连续失败，规则监控仍独立运行"),
			facts: {
				streak: state.streak,
				timeouts: state.timeouts,
				...(state.lastFailure ? { lastFailure: state.lastFailure } : {}),
			},
		});
	if (state.full !== null) result.push(make("full", state.full, "巡查观察窗已满，仍未解决的承诺均已保留"));
	for (const gap of state.gaps)
		result.push(make(`peer-${gap.id}`, gap.since, `无法完整读取对端 ${gap.id} 的巡查材料`));
	for (const e of state.window) {
		if (e.conclusion === "waiting" || e.conclusion === "resolved" || e.conclusion === "unknown") continue;
		if (
			!e.workspaceId.includes("~") &&
			!o.tasks.some(
				(t) =>
					t.workspaceId === e.workspaceId &&
					t.taskId === e.taskId &&
					t.taskCreatedAt === e.createdAt &&
					t.session?.conversationSessionId === e.sessionId &&
					t.session.explicitlyStopped === false &&
					!(t.session.turnOwner === "agent" && t.session.liveness === "live") &&
					t.ownershipTransfer === "none",
			)
		)
			continue;
		result.push({
			...make(e.card, e.at, headlines[e.conclusion]),
			ruleId: "patrol",
			workspaceId: e.workspaceId,
			taskId: e.taskId,
			taskCreatedAt: e.createdAt,
			conversationSessionId: e.sessionId,
			confidence: "likely",
			suggestedNextStep: "请创建方核实最后一次发言和实际进展，再决定是否提醒或接续。",
			facts: { variant: e.conclusion, patrolRunId: e.runId },
		});
	}
	return result;
}

interface PatrolDeps {
	directory: string;
	collect: (
		o: MonitoringObservation,
		signal: AbortSignal,
	) => Promise<{ cards: PatrolCard[]; gaps: string[]; active?: string[] }>;
	run?: RunPatrol;
	hasPeers?: () => Promise<boolean>;
	owns: () => Promise<boolean>;
	warn: (message: string) => void;
}

// 结案、换代或确实恢复工作后，清除旧结论。读不到和已经解决严格区分。
function retainEntry(
	e: State["window"][number],
	o: MonitoringObservation,
	cards: Map<string, PatrolCard>,
	gaps: string[],
	active: ReadonlySet<string>,
) {
	if (cards.has(e.card)) return true;
	const peer = e.workspaceId.split("~");
	if (peer.length > 1)
		return (
			(e.conclusion === "waiting" &&
				active.has(JSON.stringify([e.workspaceId, e.taskId, e.createdAt, e.sessionId]))) ||
			gaps.includes(peer[0] ?? "") ||
			gaps.includes("unknown")
		);
	if (o.gaps.some((g) => g.workspaceId === e.workspaceId && g.scope === "tasks")) return true;
	const t = o.tasks.find(
		(t) => t.workspaceId === e.workspaceId && t.taskId === e.taskId && t.taskCreatedAt === e.createdAt,
	);
	if (!t) return false;
	if (!t.session || t.session.explicitlyStopped === "unknown" || t.ownershipTransfer === "unknown") return true;
	return (
		t.session.conversationSessionId === e.sessionId &&
		!t.session.explicitlyStopped &&
		t.ownershipTransfer === "none" &&
		(e.conclusion === "waiting" || t.session.turnOwner !== "agent" || t.session.liveness !== "live")
	);
}

// 每轮只启动一次。卡多时先缩短文本，再轮换超过观察窗容量的部分并报告覆盖缺口。
function buildPrompt(runId: string, cards: PatrolCard[], state: State, items: readonly PendingItem[]) {
	const open = items
		.flatMap((i) =>
			i.status === "open" && i.source.kind === "rule" && safeForMonitoring(i.subject.taskId ?? "")
				? [{ taskId: i.subject.taskId, rule: i.source.ruleId }]
				: [],
		)
		.slice(0, 60);
	const rows = cards.map(patrolMaterial);
	// 只把轮内序号交给模型。裁剪只从末尾删，序号始终对应原列表的前缀。
	const keys = rows.map((row) => row.card);
	const numbers = new Map(keys.map((key, index) => [key, String(index + 1)]));
	const window = state.window.flatMap(({ card, conclusion, at }) => {
		const number = numbers.get(card);
		return number ? [{ card: number, conclusion, at }] : [];
	});
	const claims = [
		...new Set(rows.flatMap((r) => ("claims" in r ? (r.claims ?? []).map((c) => `${c.sha} ${c.status}`) : []))),
	].slice(0, 16);
	const material = {
		cards: rows.map((r, index) => ({ ...r, card: String(index + 1), claims: undefined })),
		window,
		claims,
		open,
	};
	for (
		let limit = 300;
		limit >= 75 && Buffer.byteLength(JSON.stringify(material)) > 92 * 1024;
		limit = Math.floor(limit / 2)
	) {
		for (const row of material.cards) {
			if ("assistant" in row && typeof row.assistant === "string") row.assistant = row.assistant.slice(-limit);
			if ("progress" in row && typeof row.progress === "string")
				row.progress = row.progress.slice(-Math.ceil(limit / 2));
		}
	}
	// 仍超预算时缩小这次的样本，下一轮从尚未读过的卡继续。
	while (material.cards.length > 1 && Buffer.byteLength(JSON.stringify(material)) > 92 * 1024) {
		material.cards.splice(Math.floor(material.cards.length * 0.85));
		const kept = new Set(material.cards.map((c) => c.card));
		material.window = material.window.filter((e) => kept.has(e.card));
	}
	return { prompt: patrolPrompt(runId, material), keys: keys.slice(0, material.cards.length) };
}

export function storageFinding(name: string, since: number): RuleFinding {
	return {
		ruleId: "monitor_storage",
		mergeKey: `monitor_storage:${name}`,
		occurrenceKey: String(since),
		reportOnlyOncePerMergeKey: false,
		workspaceId: null,
		taskId: null,
		taskCreatedAt: null,
		conversationSessionId: null,
		headline: `${name} 状态无法读写，相关监控动作暂停`,
		category: "inform",
		confidence: "certain",
		earliestSignAt: since,
		evidence: [{ kind: "command", locator: "kanban monitoring status", note: "从存储目录检查受影响的文件" }],
		suggestedNextStep: "请检查文件权限及内容，保留原件并恢复有效副本。",
		suggestsNewTask: false,
		waitingOn: null,
		decision: null,
		facts: { file: name },
	};
}

export function createPatrol(deps: PatrolDeps) {
	const { directory } = deps;
	let state: State | undefined;
	let unreadableSince: number | null = null;
	let flight: Promise<void> | undefined;
	let stopping = false;
	const controller = new AbortController();
	const load = () => readMonitorState(directory, file, schema, initial());
	async function save(next: State) {
		if (!(await deps.owns())) throw new Error("监控已让位");
		await saveMonitorState(directory, file, next);
		state = next;
		unreadableSince = null;
	}
	async function check(o: MonitoringObservation, items: readonly PendingItem[]) {
		const now = o.observedAt;
		const current = await load();
		state = current;
		if (current.at !== null && now - current.at < hour) return;
		const waiting = o.tasks.some(
			(t) =>
				t.session?.explicitlyStopped === false &&
				t.ownershipTransfer === "none" &&
				(t.session.turnOwner === "user" ||
					t.session.parkedOnExecutionIds !== null ||
					t.session.endedSinceAt !== null),
		);
		if (
			!current.window.length &&
			!current.gaps.length &&
			!current.streak &&
			!current.running &&
			!waiting &&
			!o.pendingPublications.length &&
			!(await deps.hasPeers?.())
		)
			return;
		const runId = randomUUID();
		const next = structuredClone(current);
		if (next.running) {
			next.failures++;
			next.lastFailure = "interrupted";
			next.streak++;
			next.since ??= next.at;
		}
		next.running = runId;
		next.at = now;
		next.attempts++;
		if (stopping) return;
		await save(next);
		const after = structuredClone(next);
		after.running = null;
		const slot = join(directory, "patrol-runs");
		const name = `${String(next.attempts % 24)}.json`;
		let raw = "";
		let failure: z.infer<typeof patrolFailure> = "collection";
		const deadline = AbortSignal.timeout(60000);
		try {
			const signal = AbortSignal.any([controller.signal, deadline]);
			signal.throwIfAborted();
			const {
				cards,
				gaps,
				active = [],
			} = await Promise.race([
				deps.collect(o, signal),
				new Promise<never>((_, reject) =>
					signal.addEventListener("abort", () => reject(new Error("巡查备料超时")), { once: true }),
				),
			]);
			after.gaps = gaps.slice(0, 64).map((id) => ({ id, since: next.gaps.find((g) => g.id === id)?.since ?? now }));
			failure = "configuration";
			const options = await readMonitorState(
				directory,
				"patrol-config.json",
				patrolOptions,
				patrolOptions.parse({}),
			);
			failure = "prompt";
			const byKey = new Map(
				cards
					.filter(
						(c) =>
							!c.stopped &&
							!(c.turnOwner === "agent" && c.liveness === "live") &&
							safeForMonitoring(JSON.stringify(ref(c))),
					)
					.map((c) => [patrolCardKey(c), c]),
			);
			const all = [...byKey.values()];
			const offset = next.cursor % Math.max(1, all.length);
			const selected = all.slice(offset).concat(all.slice(0, offset)).slice(0, capacity);
			const activeSet = new Set(active);
			const pending = new Map(
				next.window.filter((e) => retainEntry(e, o, byKey, gaps, activeSet)).map((e) => [e.card, e]),
			);
			after.full = all.length > capacity ? (next.full ?? now) : null;
			if (!selected.length) {
				if (!gaps.length && !o.gaps.some((g) => g.scope === "tasks")) {
					after.streak = 0;
					after.since = null;
					delete after.lastFailure;
				}
				after.window = [...pending.values()];
				failure = "storage";
				if (!stopping) await save(after);
				return;
			}
			const { prompt, keys } = buildPrompt(runId, selected, next, items);
			after.cursor = offset + keys.length;
			if (keys.length < selected.length) after.full = next.full ?? now;
			failure = "failed";
			const res = await (deps.run ?? ((p, s) => runPatrolProcess(options, p, s)))(prompt, controller.signal);
			if (res.status === "timeout") after.timeouts++;
			if (safeForMonitoring(res.raw) && Buffer.byteLength(res.raw) <= 65536) raw = res.raw;
			const result = res.status === "ok" ? validateReport(res.raw, runId, keys) : { failure: res.status };
			if ("failure" in result) {
				failure = result.failure;
				throw new Error("未得到有效报告");
			}
			const { report } = result;
			failure = "storage";
			for (const { card, conclusion } of report.results) {
				const c = byKey.get(card);
				if (!c || c.redacted || conclusion === "unknown" || !safeForMonitoring(JSON.stringify(c)) || !c.assistant)
					continue;
				if (conclusion === "resolved") {
					pending.delete(card);
					continue;
				}
				if (conclusion === "watch_lost" && c.background !== 0) continue;
				const last = pending.get(card);
				const evidenceKey = createHash("sha256")
					.update(JSON.stringify([c.assistantAt, c.assistant]))
					.digest("hex");
				if (last?.conclusion === conclusion && last.evidenceKey === evidenceKey) continue;
				if (!last && pending.size >= capacity) {
					after.full = next.full ?? now;
					continue;
				}
				pending.set(card, { card, ...ref(c), conclusion, evidenceKey, at: now, runId });
			}
			after.window = [...pending.values()];
			after.streak = 0;
			after.since = null;
			delete after.lastFailure;
			if (!safeForMonitoring(JSON.stringify(after))) {
				failure = "unsafe";
				throw new Error("观察窗未通过检查");
			}
			if (stopping || !(await deps.owns()) || (await load()).running !== runId) return;
			await saveMonitorState(slot, name, { runId, at: now, raw, report });
		} catch {
			if (stopping || !(await deps.owns()) || (await load()).running !== runId) return;
			if (failure === "collection" && deadline.aborted) failure = "collection_timeout";
			after.lastFailure = failure;
			after.window = next.window;
			after.streak = next.streak + 1;
			after.since = next.since ?? now;
			after.failures++;
			await saveMonitorState(slot, name, { runId, at: now, raw, report: null, failure }).catch(() =>
				deps.warn("巡查原件写入失败"),
			);
		} finally {
			if (stopping && (await deps.owns()) && (await load()).running === runId)
				await save({ ...next, running: null, at: current.at });
		}
		if (!stopping && (await load()).running === runId) await save(after);
	}
	return {
		tick(o: MonitoringObservation, items: readonly PendingItem[]) {
			if (!flight && !stopping)
				flight = check(o, items)
					.catch(() => {
						unreadableSince ??= o.observedAt;
						deps.warn("巡查状态不可用");
					})
					.finally(() => {
						flight = undefined;
					});
			return flight;
		},
		async read(o: MonitoringObservation) {
			try {
				const disk = await load();
				if (!flight) state = disk;
				if (unreadableSince !== null && !flight && (await deps.owns())) await save(disk);
				return { findings: findings(disk, directory, o), readable: true };
			} catch {
				unreadableSince ??= o.observedAt;
				return { findings: [storageFinding(file, unreadableSince)], readable: false };
			}
		},
		findings: (o: MonitoringObservation) => findings(state ?? initial(), directory, o),
		async stop() {
			stopping = true;
			controller.abort();
			if (flight) await Promise.race([flight, new Promise<void>((resolve) => setTimeout(resolve, 1500).unref())]);
		},
	};
}
