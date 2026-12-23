import type { CockpitItem, CockpitList, CockpitRead, CockpitRow, CockpitTarget } from "@runtime-contract";
import { useEffect, useMemo, useRef, useState } from "react";
import { devices, PeerError } from "./entry";
import { accessLost, type OnChange, readCockpit } from "./request";

export type Located<T> = T & { owner?: string };
export type Target = Located<CockpitTarget> & { conflictId?: string };
export type DetailItem = Located<CockpitItem>;
type Directory = Awaited<ReturnType<typeof devices>>;
type Source = { key?: string; page?: CockpitList; error?: string };
type Slice = { id: string; label: string } & Source;
type Inbox = Omit<CockpitList, "rows"> & { rows: Located<CockpitRow>[] };
const empty: Directory = { local: "本机", peers: [] };
const pageSize = 50;
class SnapshotChanged extends Error {}
const reasons: Record<string, string> = {
	denied: "权限不足或配对已失效",
	old: "版本过旧，请升级",
	incompatible: "协议版本不同，请核对两端版本",
	invalid: "返回格式不兼容",
};
export function peerProblem(error: unknown) {
	return (error instanceof PeerError && reasons[error.reason]) || "连接中断";
}

function timestamp(row: CockpitRow) {
	return row.revisitAt ?? row.askedAt ?? row.detectedAt ?? row.eventAt ?? Infinity;
}
function compare(a: Located<CockpitRow>, b: Located<CockpitRow>) {
	return (
		timestamp(a) - timestamp(b) || a.itemId.localeCompare(b.itemId) || (a.owner ?? "").localeCompare(b.owner ?? "")
	);
}

export function mergeInbox(slices: Slice[], request: CockpitRead, target: Target | null): Inbox | null {
	const base = slices.find((s) => s.page)?.page;
	if (!base) return null;
	if (slices.length === 1 && !request.workspaceId?.includes("~")) return base;
	const project = request.workspaceId?.split("~");
	const scope = project?.length === 2 ? project[0] : "";
	const selected = slices.find((s) => s.id === (target?.owner ?? ""))?.page;
	const section = selected?.section ?? base.section;
	const counts = { ...base.counts };
	for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] = 0;
	const filterCounts = { delivery: 0, handback: 0 };
	const rows: Located<CockpitRow>[] = [];
	const sources: CockpitList["sources"] = [];
	const projects: string[] = [];
	let complete = !scope || slices.some((s) => s.id === scope),
		more = false,
		unacknowledgedConflicts = 0;
	for (const { id, page } of slices) {
		const qualify = (p: string) => (id ? `${id}~${p}` : p);
		if (page) projects.push(...page.projects.map(qualify));
		if (project && id !== scope) continue;
		if (!page) {
			complete = false;
			sources.push({ workspaceId: null, source: "项目目录", status: "unavailable", observedAt: null });
			continue;
		}
		complete &&= page.complete;
		unacknowledgedConflicts += page.unacknowledgedConflicts ?? 0;
		sources.push(...page.sources.map((s) => ({ ...s, workspaceId: s.workspaceId ? qualify(s.workspaceId) : null })));
		for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] += page.counts[key];
		filterCounts.delivery += page.filterCounts?.delivery ?? 0;
		filterCounts.handback += page.filterCounts?.handback ?? 0;
		if (page.section !== section) continue;
		rows.push(...page.rows.map((r) => ({ ...r, owner: id || undefined })));
		more ||= page.nextOffset !== null;
	}
	rows.sort(compare);
	const index = rows.findIndex((r) => target && r.itemId === target.itemId && r.owner === target.owner);
	const offset =
		index >= 0
			? Math.floor(index / pageSize) * pageSize
			: Math.min(request.offset ?? 0, Math.max(0, Math.floor((rows.length - 1) / pageSize) * pageSize));
	return {
		...base,
		counts,
		complete,
		projects,
		filterCounts,
		unacknowledgedConflicts,
		sources,
		section,
		offset,
		rows: rows.slice(offset, offset + pageSize),
		nextOffset: more || offset + pageSize < rows.length ? offset + pageSize : null,
	};
}

// 每端只在自己的快照里翻页。合并第 n 页需要每端至多前 n 页，不能把一台的版本或游标交给另一台。
async function readPage(
	id: string,
	request: CockpitRead,
	target: Target | null,
	combined: boolean,
	signal: AbortSignal,
	through?: number,
) {
	const owner = id || undefined;
	const project = request.workspaceId?.split("~");
	const workspaceId = project && (project.length === 2 ? project[0] === id : !id) ? project.at(-1) : undefined;
	const around = target?.owner === owner && target?.itemId && target.itemId.length <= 160 ? target.itemId : undefined;
	const query = (input: CockpitRead) => readCockpit((c) => c.listItems.mutate(input, { signal }), false, owner);
	const input = {
		...request,
		workspaceId,
		around,
		section: target?.conflictId ? ("conflicts" as const) : request.section,
	};
	if (!combined) return query(input);
	const first = await query({ ...input, offset: 0, version: undefined });
	let limit = Math.max(first.offset, request.offset ?? 0) + pageSize;
	const rows: CockpitRow[] = [];
	let page = first;
	for (let offset = 0; offset < limit; offset += pageSize) {
		page =
			offset === first.offset
				? first
				: await query({
						...input,
						section: first.section,
						around: undefined,
						version: first.version,
						refresh: false,
						offset,
					});
		if (page.version !== first.version || page.offset !== offset) throw new SnapshotChanged();
		rows.push(...page.rows);
		if (page.nextOffset === null) break;
		// 深链的全局位置取决于其他端有多少行排在它之前。多保留一页用于补足锚点后的行。
		if (through !== undefined) {
			const boundary = through;
			const past = page.rows.findIndex(
				(row) =>
					timestamp(row) > boundary ||
					(timestamp(row) === boundary && target && row.itemId.localeCompare(target.itemId) > 0),
			);
			limit = Math.max(limit, (past < 0 ? rows.length : offset + past) + pageSize);
			if (past >= 0) through = undefined;
		}
	}
	return { ...first, rows, offset: 0, nextOffset: page.nextOffset };
}

export function useInbox(
	request: CockpitRead,
	target: Target | null,
	refresh: number,
	change: number,
	denied: boolean,
	changed: OnChange,
) {
	const [directory, setDirectory] = useState(empty);
	const [lookupFailed, setLookupFailed] = useState(false);
	const [directoryReady, ready] = useState(false);
	const refreshed = useRef({ refresh: 0, change: 0 });
	const [data, setData] = useState<Record<string, Source>>({});
	const [wake, setWake] = useState(0);
	useEffect(() => {
		if (denied) return;
		let active = true;
		const read = () =>
			void devices()
				.then((d) => {
					if (!active) return;
					setDirectory((prev) => (JSON.stringify(prev) === JSON.stringify(d) ? prev : d));
					ready(true);
					setLookupFailed(false);
				})
				.catch((e) => {
					if (!active) return;
					if (accessLost(e)) changed("accessLost");
					else {
						ready(true);
						setLookupFailed(true);
					}
				});
		if (!document.hidden) read();
		const timer = window.setInterval(() => {
			if (!document.hidden) read();
		}, 45000);
		const resume = () => setWake((n) => n + 1);
		document.addEventListener("visibilitychange", resume);
		window.addEventListener("online", resume);
		return () => {
			active = false;
			clearInterval(timer);
			document.removeEventListener("visibilitychange", resume);
			window.removeEventListener("online", resume);
		};
	}, [denied, changed, refresh, wake]);
	const key = JSON.stringify([request, target?.owner, target?.itemId, target?.conflictId]);
	const [loaded, setLoaded] = useState("");
	const anchored = data[target?.owner ?? ""];
	const pivot =
		target?.itemId && anchored?.key === key ? anchored.page?.rows.find((r) => r.itemId === target.itemId) : undefined;
	// 只有可能跨页的定位才需要补齐其余设备的前缀。同一次定位保留界限，避免因单端缺失触发反复重启。
	const [limit, setLimit] = useState<{ key: string; time: number }>();
	const through = limit?.key === key ? limit.time : undefined;
	useEffect(() => {
		if (!pivot || !directory.peers.length || through === timestamp(pivot)) return;
		if (Object.values(data).some((s) => s.key === key && s.page && s.page.nextOffset !== null))
			setLimit({ key, time: timestamp(pivot) });
	}, [key, through, pivot, data, directory]);
	useEffect(() => {
		if (denied) {
			setData({});
			return;
		}
		if (document.hidden) return;
		const manual = refresh !== refreshed.current.refresh || change !== refreshed.current.change;
		refreshed.current = { refresh, change };
		const controller = new AbortController();
		const { signal } = controller;
		const timers = new Set<number>();
		function later(fn: () => void, ms: number) {
			const timer = window.setTimeout(() => {
				timers.delete(timer);
				if (!signal.aborted && !document.hidden) fn();
			}, ms);
			timers.add(timer);
		}
		function watch(id: string) {
			let retry = 2000;
			async function load(force = false, existing?: CockpitList) {
				try {
					const page =
						existing ??
						(await readPage(
							id,
							{ ...request, refresh: force || manual },
							target,
							!!directory.peers.length,
							signal,
							through,
						));
					if (signal.aborted) return;
					if (!existing) {
						if (id)
							try {
								localStorage.setItem(`cockpit.lastRead.${id}`, String(Date.now()));
							} catch {
								/* 浏览器可能禁用持久存储。 */
							}
						setData((previous) => ({ ...previous, [id]: { key, page } }));
						setLoaded(key);
					}
					retry = 2000;
					if (document.hidden || !page.generation) return;
					const generation = await readCockpit(
						(c) =>
							c.waitForChange.mutate(
								{ generation: page.generation },
								{ signal, context: { sendAsIndependentHttpRequest: true } },
							),
						false,
						id || undefined,
					);
					if (signal.aborted) return;
					// 同世代只续订，部分来源不可用时下次空闲再取。最后读取时间只记清单成功返回。
					if (generation === page.generation)
						later(() => void load(!page.complete, page.complete ? page : undefined), 1000);
					else if (typeof generation === "string") later(() => void load(true), 180);
				} catch (error) {
					if (signal.aborted) return;
					if (error instanceof SnapshotChanged) {
						later(() => void load(), 500);
						return;
					}
					if (accessLost(error)) {
						changed("accessLost");
						return;
					}
					setData((previous) => ({
						...previous,
						[id]: {
							key,
							page: !id && previous[id]?.key === key ? previous[id]?.page : undefined,
							error: peerProblem(error),
						},
					}));
					setLoaded(key);
					later(() => void load(true), retry);
					retry = Math.min(20000, retry * 2);
				}
			}
			void load();
		}
		watch("");
		for (const p of directory.peers) watch(p.id);
		return () => {
			controller.abort();
			for (const timer of timers) clearTimeout(timer);
		};
	}, [directory, request, target, refresh, change, denied, changed, wake, key, through]);
	const slices = useMemo(() => {
		const source = (id: string) => (data[id]?.key === key ? data[id] : undefined);
		return [
			{ id: "", label: directory.local, ...source("") },
			...directory.peers.map((p) => ({ ...p, ...source(p.id) })),
		];
	}, [data, directory, key]);
	const page = useMemo(
		() => (loaded !== key ? null : mergeInbox(slices, request, target)),
		[loaded, key, slices, request, target],
	);
	return { page, slices, directoryReady, offline: !!data[""]?.error, lookupFailed, waiting: loaded !== key };
}
