import { TRPCError } from "@trpc/server";
import type { PeerKanbanInstanceAccessorPrincipal } from "../core/peer-kanban-instance-access-contract";
import {
	type TaskTopicSnapshot,
	type TopicCommand,
	type TopicCorrection,
	type TopicSource,
	type TopicView,
	taskTopicSnapshotSchema,
	topicSourceSchema,
} from "../core/task-topics-contract";
import { readOrCreatePersistentKanbanInstanceIdentity } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { type Advice, prepareClassification, requestTopicBatch } from "./classification";
import {
	applyCorrection,
	commitSnapshot,
	emptyLibrary,
	memberAdvice,
	store,
	topicIndex,
	visibleSnapshot,
} from "./library";
import { digest, keyOf, normalizeSources, readLocalTopics } from "./material";
import { availableLabels, configure, denied, grantIsCurrent, pairs, requirePeer, visit } from "./peers";

async function localId() {
	return (await readOrCreatePersistentKanbanInstanceIdentity()).persistentKanbanInstanceId;
}
type Principal = PeerKanbanInstanceAccessorPrincipal | null | undefined;
export async function shareLocal(principal: Principal): Promise<TopicSource> {
	const doc = await store.read();
	const id = requirePeer(doc, principal, "host");
	if (!(await grantIsCurrent(doc, id, await pairs()))) throw denied();
	const data = await readLocalTopics(await localId());
	requirePeer(await store.read(), principal, "host");
	return data;
}
export async function shareSnapshot(principal: Principal): Promise<TaskTopicSnapshot> {
	const doc = await store.read(),
		id = requirePeer(doc, principal, "participant");
	if (Date.now() - lastRead > 15000) void schedule();
	if (!(await grantIsCurrent(doc, id, await pairs()))) throw denied();
	const subset = visibleSnapshot(doc.snapshot, new Set([id, await localId()]));
	// 第三端的材料、归组说明和摘要不出主机。
	return {
		...subset,
		warning: null,
		topics: subset.topics.map((t) => ({ ...t, goal: "" })),
		members: subset.members.map((m) => ({ ...m, reason: "来自话题主机" })),
	};
}
export async function correctShared(principal: Principal, input: TopicCorrection): Promise<void> {
	const local = await localId();
	const current = await store.read();
	if (!(await grantIsCurrent(current, requirePeer(current, principal, "participant"), await pairs()))) throw denied();
	await store.mutate((doc) => {
		const id = requirePeer(doc, principal, "participant");
		applyCorrection(doc, input, principal?.grantId ?? "", new Set([local, id]));
		return { document: doc, result: undefined };
	});
	if (input.change.kind === "restore") resumeClassification();
}
function resumeClassification() {
	if (refreshing) void refreshing.then(() => schedule());
	else void schedule();
}
let active: AbortController | undefined;
let refreshing: Promise<void> | undefined;
let failure: string | null = null;
let retryAt = 0;
async function refresh(signal: AbortSignal) {
	let before = await store.read();
	if (before.settings.host) return;
	const id = await localId();
	const local = await readLocalTopics(id);
	const sources = [local];
	const offline = new Set<string>();
	const excluded = new Map<string, Set<string>>([[id, new Set(local.unavailableWorkspaces)]]);
	const available = await pairs();
	let warning: string | null = local.unavailableWorkspaces?.length ? "部分项目读取失败，沿用上次归组" : null;
	for (const peer of before.settings.participants) {
		if (!(await grantIsCurrent(before, peer, available))) {
			warning = "参与设备授权已变化，请重新设置";
			before = await store.read();
			if (before.settings.host || signal.aborted) return;
			continue;
		}
		const data = await visit(before, peer, (client) => client.readLocal.query()).catch(() => undefined);
		if (signal.aborted || (await store.read()).generation !== before.generation) return;
		if (data === null) {
			offline.add(peer);
			warning = "部分参与设备离线，沿用其上次归组";
			continue;
		}
		if (!data) {
			// 握手异常、配置变动和迟到请求均不证明授权撤销。只有确证撤权才清库。
			failure = "参与设备不兼容、连接校验失败或话题授权已变化，暂停刷新";
			return;
		}
		const validated = topicSourceSchema.parse(data);
		if (validated.unavailableWorkspaces?.length) {
			excluded.set(peer, new Set(validated.unavailableWorkspaces));
			warning = "部分项目读取失败，沿用上次归组";
		}
		const own = validated.cards.filter((c) => c.instanceId === peer);
		const keys = new Set(
			own.flatMap((card) => [
				keyOf(card),
				keyOf({ ...card, workspaceId: card.originalWorkspaceId }),
				...(card.aliases ?? []).map((workspaceId) => keyOf({ ...card, workspaceId })),
			]),
		);
		sources.push({
			cards: own,
			edges: validated.edges
				.filter((e) => keys.has(e.source) || keys.has(e.target))
				.map((e) => ({ ...e, id: digest([peer, e.id]) })),
		});
	}
	if (signal.aborted) return;
	const { cards, edges, verifiedClaims } = normalizeSources(sources, before.verifiedClaims);
	// 认领端离线时不以来源墓碑覆盖之前已确认的活跃成员。
	for (const member of before.snapshot.members) {
		const card = cards.get(member.key);
		if (
			card?.claim?.side === "released" &&
			(offline.has(member.instanceId) || excluded.get(member.instanceId)?.has(member.workspaceId))
		)
			cards.delete(member.key);
	}
	const topics = topicIndex(structuredClone(before.snapshot));
	const { suggestions, links, fingerprints } = prepareClassification(cards, edges, topics);
	const advice = new Map<string, Advice>();
	const pending: string[] = [];
	for (const [key, suggestion] of suggestions) {
		const previous = before.automatic[key];
		advice.set(key, previous?.source === "ai" ? previous : suggestion);
		if (before.analyzed[key] !== fingerprints.get(key) && !before.overrides[key]) pending.push(key);
	}
	pending.sort((a, b) => (suggestions.get(a)?.primary ?? "").localeCompare(suggestions.get(b)?.primary ?? ""));
	const missing = before.snapshot.members.filter(
		(m) => !cards.has(m.key) && (offline.has(m.instanceId) || excluded.get(m.instanceId)?.has(m.workspaceId)),
	);
	const preserved = new Set(missing.map((m) => m.key));
	const live = new Set([...cards.keys(), ...preserved]);
	for (const [stamp, key] of Object.entries(before.verifiedClaims))
		if (preserved.has(key)) verifiedClaims[stamp] = key;
	for (const key of preserved) {
		const adviceBefore = before.automatic[key];
		if (adviceBefore) advice.set(key, adviceBefore);
	}
	for (const edge of before.snapshot.edges)
		if ((preserved.has(edge.source) || preserved.has(edge.target)) && live.has(edge.source) && live.has(edge.target))
			edges.push(edge);
	const analyzed = Object.fromEntries(Object.entries(before.analyzed).filter(([key]) => live.has(key)));
	const save = async () => {
		if (signal.aborted) return false;
		return store.mutate((current) => {
			if (signal.aborted || current.generation !== before.generation) return { document: null, result: false };
			const members = Array.from(cards, ([key, { instanceId, workspaceId, taskId, createdAt }]) => ({
				instanceId,
				workspaceId,
				taskId,
				createdAt,
				key,
				...memberAdvice(
					current,
					key,
					advice.get(key) ?? { primary: null, secondary: [], source: "local", reason: "未归组" },
				),
			}));
			members.push(...current.snapshot.members.filter((m) => preserved.has(m.key)));
			for (const key of Object.keys(current.overrides)) if (!live.has(key)) delete current.overrides[key];
			const keep = new Set<string>();
			for (const a of [...advice.values(), ...Object.values(current.overrides)])
				for (const k of [a.primary, ...a.secondary]) if (k) keep.add(k);
			for (const topic of current.snapshot.topics)
				if (topic.renamed || !topics.has(topic.id)) topics.set(topic.id, topic);
			const next = {
				...current.snapshot,
				topics: [...topics.values()].filter((t) => t.renamed || keep.has(t.id)),
				members,
				edges,
				pending: pending.length,
				warning,
			};
			const changed =
				commitSnapshot(current, next) ||
				digest(current.analyzed) !== digest(analyzed) ||
				digest(current.verifiedClaims) !== digest(verifiedClaims);
			current.verifiedClaims = verifiedClaims;
			current.automatic = Object.fromEntries(advice);
			current.analyzed = analyzed;
			return { document: changed ? current : null, result: true };
		});
	};
	failure = null;
	if (!(await save()) || !before.snapshot.enabled || before.snapshot.paused || signal.aborted) return;
	while (pending.length && !signal.aborted) {
		if (Date.now() < retryAt) {
			failure = "AI 暂不可用，已保留原分组及本地建议";
			return;
		}
		const latest = await store.read();
		if (latest.generation !== before.generation || signal.aborted) return;
		const keys = pending.slice(0, 30).filter((k) => !latest.overrides[k]);
		if (!keys.length) {
			pending.splice(0, 30);
			await save();
			continue;
		}
		const results = await requestTopicBatch(keys, cards, links, topics, advice, signal).catch(() => null);
		if (signal.aborted) return;
		if (!results) {
			retryAt = Date.now() + 300000;
			failure = "AI 暂不可用，已保留原分组及本地建议";
			return;
		}
		for (const [key, item] of results) {
			advice.set(key, item);
			analyzed[key] = fingerprints.get(key) ?? "";
		}
		pending.splice(0, 30);
		if (!(await save())) return;
	}
}
let lastRead = 0;
function schedule() {
	if (refreshing) return refreshing;
	const controller = new AbortController();
	active = controller;
	refreshing = refresh(controller.signal)
		.catch(() => {
			failure = "材料或关系暂不可用，保留上次快照";
		})
		.finally(() => {
			refreshing = undefined;
			active = undefined;
			lastRead = Date.now();
		});
	return refreshing;
}
export function startTopicUpdates() {
	const update = async () => {
		const { snapshot, settings } = await store.read();
		if (!settings.host && snapshot.enabled && !snapshot.paused) await schedule();
	};
	const timer = setInterval(() => void update().catch(() => undefined), 60000);
	timer.unref();
	return () => {
		clearInterval(timer);
		active?.abort();
		return Promise.resolve(refreshing).finally(() => {
			lastRead = 0;
			retryAt = 0;
			failure = null;
		});
	};
}
export async function topicView(): Promise<TopicView> {
	const [id, doc, peers] = await Promise.all([localId(), store.read(), pairs()]);
	const settings = doc.settings,
		host = settings.host;
	const base = { localId: id, settings, available: availableLabels(peers) };
	if (host) {
		let snapshot = doc.cache;
		let writable = false;
		try {
			if (!(await grantIsCurrent(doc, host, peers))) throw denied();
			const data = await visit(doc, host, async (client, canWrite) => ({
				snapshot: taskTopicSnapshotSchema.parse(await client.readSnapshot.query()),
				canWrite,
			}));
			if (data) {
				snapshot = visibleSnapshot(data.snapshot, new Set([id, host]));
				writable = data.canWrite;
				await store.mutate((current) => {
					if (current.generation !== doc.generation) throw denied();
					if ((current.cache?.revision ?? -1) >= data.snapshot.revision)
						return { document: null, result: undefined };
					current.cache = snapshot;
					return { document: current, result: undefined };
				});
			}
			return { ...base, ...(snapshot ?? emptyLibrary().snapshot), busy: false, offline: !data, writable };
		} catch {
			await store.mutate((current) => {
				if (current.generation !== doc.generation) return { document: null, result: undefined };
				current.cache = null;
				return { document: current, result: undefined };
			});
			return {
				...base,
				...emptyLibrary().snapshot,
				busy: false,
				offline: true,
				writable: false,
				warning: "话题主机不兼容或授权已变化，请检查配置",
			};
		}
	}
	if (Date.now() - lastRead > 15000) void schedule();
	const allowed = new Set([id]);
	for (const peer of settings.participants) if (await grantIsCurrent(doc, peer, peers)) allowed.add(peer);
	const latest = await store.read();
	if (latest.generation !== doc.generation)
		return {
			...base,
			...emptyLibrary().snapshot,
			warning: "设备授权已变化，正在刷新",
			busy: true,
			offline: false,
			writable: false,
		};
	const snapshot = visibleSnapshot(latest.snapshot, allowed, true);
	return {
		...base,
		...snapshot,
		busy: Boolean(refreshing),
		offline: false,
		writable: true,
		warning: failure ?? snapshot.warning,
	};
}
export async function command(input: TopicCommand): Promise<void> {
	if (input.kind === "correct") {
		const doc = await store.read(),
			host = doc.settings.host;
		if (host) {
			if (!(await grantIsCurrent(doc, host, await pairs()))) throw denied();
			const done = await visit(doc, host, async (client, writable) => {
				if (!writable) throw denied();
				await client.correct.mutate(input.correction);
				return true;
			});
			if (!done) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "话题主机离线" });
		} else
			await store.mutate((current) => {
				if (current.settings.host || doc.generation !== current.generation) throw denied();
				applyCorrection(current, input.correction, "local");
				return { document: current, result: undefined };
			});
		if (!host && input.correction.change.kind === "restore") resumeClassification();
		return;
	}
	if (input.kind === "configure") await configure(input.settings);
	else
		await store.mutate((doc) => {
			if (doc.settings.host) throw denied();
			const snap = doc.snapshot;
			if (!snap.enabled && input.kind !== "enable")
				throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请先开启 AI 自动归组" });
			if (input.kind === "recompute") doc.analyzed = {};
			snap.enabled = true;
			snap.paused = input.kind === "pause";
			snap.revision++;
			doc.generation++;
			return { document: doc, result: undefined };
		});
	active?.abort();
	retryAt = 0;
	await refreshing;
	lastRead = 0;
	if (input.kind !== "pause") void schedule();
}
