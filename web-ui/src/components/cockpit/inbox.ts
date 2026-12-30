import type { CockpitItem, CockpitList, CockpitRead, CockpitRow, CockpitTarget } from "@runtime-contract";
import { useEffect, useMemo, useRef, useState } from "react";
import { usePageActive } from "@/hooks/use-page-activity";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { devices, PeerError, setDevice } from "./entry";
import { accessLost, confirmAccess, type OnChange, readCockpit } from "./request";

export type Located<T> = T & { owner?: string };
export type Target = Located<CockpitTarget> & { conflictId?: string };
export type DetailItem = Located<CockpitItem>;
type Directory = Awaited<ReturnType<typeof devices>>;
type SourcePage = CockpitList & {
	cockpitHost?: { configured: boolean; browserOrigin?: string; supportsConversation?: boolean };
};
type Source = { host?: SourcePage["cockpitHost"]; key?: string; page?: SourcePage; error?: string };
type Slice = { id: string; label: string; disabled?: boolean } & Source;
type Inbox = Omit<CockpitList, "rows"> & { rows: Located<CockpitRow>[] };
const empty: Directory = { local: "本机", peers: [], revision: 0 };
const pageSize = 50;
class SnapshotChanged extends Error {}
const reasons: Record<string, string> = {
	disabled: "已停用",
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

// 清单各自先到先显示。已就绪的来源共用一个等待请求，仍用各自的世代号续订。
export function sourceWaiter(
	directory: Directory,
	signal: AbortSignal,
	refreshDevices: (next: Directory) => void,
	connection: (lost: boolean) => void,
) {
	type Waiting = { generation: string; resolve: (generation: string) => void; reject: (e: unknown) => void };
	const waiting = new Map<string, Waiting>();
	let active: AbortController | undefined;
	let retry = 1000;
	let timer: number | undefined;
	signal.addEventListener(
		"abort",
		() => {
			clearTimeout(timer);
			active?.abort();
			waiting.clear();
		},
		{ once: true },
	);
	function schedule(delay = 50) {
		clearTimeout(timer);
		if (waiting.size && !signal.aborted) timer = window.setTimeout(listen, delay);
	}
	async function listen() {
		const controller = new AbortController();
		active?.abort();
		active = controller;
		const options = { signal: controller.signal, context: { sendAsIndependentHttpRequest: true } };
		const sources = Array.from(waiting, ([owner, { generation }]) => ({ owner, generation }));
		const first = sources[0];
		if (!first) return;
		try {
			const api = getRuntimeTrpcClient(null).cockpit;
			// 重新连通后，不等下一次失效通知或空闲超时才解除只读。
			if (retry > 1000) {
				const next = await readCockpit(() => api.devices.mutate(undefined, options));
				if (controller.signal.aborted) return;
				connection(false);
				if (JSON.stringify(next) !== JSON.stringify(directory)) {
					refreshDevices(next);
					return;
				}
			}
			const event = directory.peers.length
				? await readCockpit(() => api.waitForSources.mutate({ revision: directory.revision, sources }, options))
				: {
						kind: "source" as const,
						owner: "",
						generation: await readCockpit(() =>
							api.waitForChange.mutate({ generation: first.generation }, options),
						),
					};
			if (controller.signal.aborted) return;
			retry = 1000;
			connection(false);
			if (event.kind === "devices") {
				refreshDevices(event.directory);
				return;
			}
			const entry = waiting.get(event.owner);
			if (!entry) return;
			if (event.kind === "source" && event.generation === entry.generation) {
				// 同世代超时，其他来源也从上一次读到的世代续等。
				for (const other of waiting.values()) other.resolve(other.generation);
				waiting.clear();
				return;
			}
			waiting.delete(event.owner);
			if (event.kind === "error") entry.reject(new PeerError(event.reason));
			else entry.resolve(event.generation);
			// 给变化端的 180ms 合并和重读留时间，不阻塞其他端的长期等待。
			schedule(event.kind === "source" ? 400 : 50);
		} catch (e) {
			if (controller.signal.aborted) return;
			if (directory.peers.length && !accessLost(e)) {
				// 整个同源请求失败无法归因给某个对端。保留各端内容和世代，仅重试合并等待。
				connection(true);
				schedule(retry);
				retry = Math.min(20000, retry * 2);
				return;
			}
			for (const entry of waiting.values()) entry.reject(e);
			waiting.clear();
		}
	}
	return (owner: string, generation: string) =>
		new Promise<string>((resolve, reject) => {
			waiting.set(owner, { generation, resolve, reject });
			schedule();
		});
}

export function useInbox(
	request: CockpitRead,
	target: Target | null,
	refresh: number,
	change: number,
	denied: boolean,
	changed: OnChange,
) {
	const pageActive = usePageActive();
	const [directory, setDirectory] = useState(empty);
	const [lookupFailed, setLookupFailed] = useState(false);
	const [connectionLost, connection] = useState(false);
	const [directoryReady, ready] = useState(false);
	const refreshed = useRef({ refresh: 0, change: 0 });
	const [data, setData] = useState<Record<string, Source>>({});
	const [wake, setWake] = useState(0);
	const [saving, setSaving] = useState<string>();
	const [deviceError, setDeviceError] = useState("");
	const directoryRead = useRef(0);
	const applyDirectory = (d: Directory) => {
		directoryRead.current++;
		// 等待通知和设置回包可能同时到达，旧请求不能回退已更新的目录。
		setDirectory((prev) =>
			(prev !== directory && prev.revision > d.revision) || JSON.stringify(prev) === JSON.stringify(d) ? prev : d,
		);
		setLookupFailed(false);
		ready(true);
	};
	useEffect(() => {
		const visible = new Set(["", ...directory.peers.filter((p) => !p.disabled).map((p) => p.id)]);
		setData((prev) =>
			Object.keys(prev).every((id) => visible.has(id))
				? prev
				: Object.fromEntries(Object.entries(prev).filter(([id]) => visible.has(id))),
		);
	}, [directory]);
	async function toggleDevice(owner: string, disabled: boolean) {
		if (saving) return;
		setDeviceError("");
		setSaving(owner);
		try {
			const updated = await setDevice(owner, disabled);
			applyDirectory(updated);
		} catch (e) {
			if (accessLost(e)) await confirmAccess(e, changed);
			setDeviceError("暂时无法确认设备设置，请刷新核对。");
		} finally {
			setSaving(undefined);
		}
	}
	useEffect(() => {
		if (!pageActive || denied) return;
		let active = true;
		const read = () => {
			const id = ++directoryRead.current;
			void devices()
				.then((d) => {
					if (!active || directoryRead.current !== id) return;
					applyDirectory(d);
					setDeviceError("");
				})
				.catch((e) => {
					if (!active || directoryRead.current !== id) return;
					if (accessLost(e)) changed("accessLost");
					else {
						ready(true);
						setLookupFailed(true);
					}
				});
		};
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
	}, [pageActive, denied, changed, refresh, wake]);
	const key = JSON.stringify([request, target?.owner, target?.itemId, target?.conflictId]);
	const enabled = useMemo(() => directory.peers.filter((p) => !p.disabled), [directory]);
	const [loaded, setLoaded] = useState("");
	const anchored = data[target?.owner ?? ""];
	const pivot =
		target?.itemId && anchored?.key === key ? anchored.page?.rows.find((r) => r.itemId === target.itemId) : undefined;
	// 只有可能跨页的定位才需要补齐其余设备的前缀。同一次定位保留界限，避免因单端缺失触发反复重启。
	const [limit, setLimit] = useState<{ key: string; time: number }>();
	const through = limit?.key === key ? limit.time : undefined;
	useEffect(() => {
		if (!pivot || !enabled.length || through === timestamp(pivot)) return;
		if (Object.values(data).some((s) => s.key === key && s.page && s.page.nextOffset !== null))
			setLimit({ key, time: timestamp(pivot) });
	}, [key, through, pivot, data, enabled]);
	useEffect(() => {
		if (denied) {
			setData({});
			return;
		}
		if (!pageActive || document.hidden) return;
		const manual = refresh !== refreshed.current.refresh || change !== refreshed.current.change;
		refreshed.current = { refresh, change };
		const controller = new AbortController();
		const { signal } = controller;
		const timers = new Set<number>();
		const wait = sourceWaiter(directory, signal, applyDirectory, connection);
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
							!!enabled.length,
							signal,
							through,
						));
					if (signal.aborted) return;
					if (!existing) {
						if (!id) connection(false);
						if (id)
							try {
								localStorage.setItem(`cockpit.lastRead.${id}`, String(Date.now()));
							} catch {
								/* 浏览器可能禁用持久存储。 */
							}
						setData((previous) => ({ ...previous, [id]: { key, page, host: (page as SourcePage).cockpitHost } }));
						setLoaded(key);
					}
					retry = 2000;
					if (document.hidden || !page.generation) return;
					const generation = await wait(id, page.generation);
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
							host: !(error instanceof PeerError) || error.reason === "offline" ? previous[id]?.host : undefined,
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
		for (const p of enabled) watch(p.id);
		return () => {
			controller.abort();
			for (const timer of timers) clearTimeout(timer);
		};
	}, [pageActive, directory, enabled, request, target, refresh, change, denied, changed, wake, key, through]);
	const slices = useMemo(() => {
		const source = (id: string) => (data[id]?.key === key ? data[id] : undefined);
		return [
			{ id: "", label: directory.local, disabled: false, ...source("") },
			...directory.peers.map((p) => ({ ...p, ...(!p.disabled ? source(p.id) : {}) })),
		];
	}, [data, directory, key]);
	const page = useMemo(
		() =>
			loaded !== key
				? null
				: mergeInbox(
						slices.filter((s) => !s.disabled),
						request,
						target,
					),
		[loaded, key, slices, request, target],
	);
	return {
		page,
		...conversationHost(directory.peers, data, directoryReady, lookupFailed),
		slices,
		directoryReady,
		toggleDevice,
		saving,
		deviceError,
		offline: !!data[""]?.error || connectionLost,
		lookupFailed,
		waiting: loaded !== key,
	};
}

// 切换分区保留上次握手信息。只有唯一主持端可以成为对话目标，能力仍由转发端逐次核实。
export function conversationHost(
	peers: Directory["peers"],
	data: Record<string, Source>,
	ready = true,
	lookupFailed = false,
) {
	const hosts = peers.filter((p) => !p.disabled && data[p.id]?.host?.configured);
	const problem = (
		label: "连接中" | "请核对" | "连不上" | "权限不足" | "需要更新" | "已停用" | "连接异常",
		message: string,
	) => ({ host: undefined, hostProblem: { label, message } });
	if (hosts.length > 1) return problem("请核对", "多台设备配置了全局 Agent，请到对应设备打开。");
	const host = hosts[0];
	if (host)
		return {
			hostProblem: undefined,
			host: { ...data[host.id]?.host, id: host.id, label: host.label },
		};
	if (lookupFailed) return problem("连接异常", "无法读取设备清单，请检查本机看板连接后刷新。");
	if (!ready || peers.some((p) => !p.disabled && !data[p.id]))
		return problem("连接中", "正在核对全局 Agent 所在设备…");
	const failures = peers.flatMap((p) => {
		if (p.disabled) return [problem("已停用", `${p.label} 已停用，请在数据来源中恢复。`)];
		const error = data[p.id]?.error;
		if (!error) return [];
		if (error === "连接中断") return [problem("连不上", `连不上 ${p.label}，请检查网络和对方看板。`)];
		if (error === reasons.denied) return [problem("权限不足", `${p.label} ${error}，请核对配对权限。`)];
		if (error === reasons.incompatible) return [problem("请核对", `与 ${p.label} 的协议版本不同，请核对两端版本。`)];
		if (error === reasons.old) return [problem("需要更新", `${p.label} 需要更新，请核对两端版本。`)];
		return [problem("连接异常", `${p.label} ${error}。请核对数据来源。`)];
	});
	if (failures.length)
		return problem(
			failures.length === 1 ? (failures[0]?.hostProblem.label ?? "请核对") : "请核对",
			failures.map((p) => p.hostProblem.message).join(" "),
		);

	return { host: undefined, hostProblem: undefined };
}
