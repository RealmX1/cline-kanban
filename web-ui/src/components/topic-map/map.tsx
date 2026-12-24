import type { TaskTopicMembership, TopicEdge } from "@runtime-task-topics";
import type { ViewingSystemSectionEntry as Row } from "@runtime-viewing-system-task-section-grouping";
import {
	Background,
	Controls,
	type Node,
	type NodeProps,
	ReactFlow,
	type ReactFlowInstance,
	useNodesState,
	ViewportPortal,
} from "@xyflow/react";
import {
	ArrowLeft,
	ArrowLeftRight,
	ArrowRight,
	CheckCircle2,
	CircleDashed,
	CirclePause,
	Clock3,
	Map as MapIcon,
	MoreHorizontal,
	Pencil,
	Settings2,
	X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CrossProjectRecentlyActiveTaskSwitcherHostContextValue as Host } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { cn } from "@/components/ui/cn";
import { address, type TopicMapModel } from "@/hooks/use-topic-map";
import { RELATION_GRAPH_LABELS } from "@/hooks/work-unit-relation-kind-display-labels";
import {
	doesViewingSystemRowOpenBacklogTaskEditor,
	openViewingSystemRowAsFocusedTask,
} from "@/state/viewing-system-visible-section-rows";
import { MembershipEditor, RenameTopic, TopicSettings } from "./controls";
import type { LayoutInput, Point, TopicLayout } from "./layout";
import { statusOf, topicColor } from "./status";
import "@xyflow/react/dist/style.css";

type Datum = { row: Row; member?: TaskTopicMembership; primary: string; secondary: string[]; key: string };
type MapNode = Node<
	{
		label: string;
		status: ReturnType<typeof statusOf>;
		primary: string;
		secondary: string[];
		active: boolean;
		inspect: () => void;
		open: () => void;
	},
	"task"
>;
const icons = { 运行中: CircleDashed, 已中断: CirclePause, 已完成: CheckCircle2, 待处理: Clock3, 待推进: Clock3 };
function TaskNode({ data }: NodeProps<MapNode>) {
	const Icon = icons[data.status];
	return (
		<div
			className={cn(
				"group flex h-14 w-40 items-center gap-1.5 rounded-xl px-2 text-text-primary transition-colors",
				data.active && "border bg-surface-0 shadow-lg",
				!data.active && "hover:bg-surface-1",
				data.secondary.length > 0 && "border",
			)}
			style={{
				borderColor: topicColor(data.primary),
				...(data.secondary[0]
					? {
							borderColor: "transparent",
							background: `linear-gradient(var(--color-surface-0),var(--color-surface-0)) padding-box,linear-gradient(120deg,${[data.primary, ...data.secondary].map(topicColor).join(",")}) border-box`,
						}
					: {}),
			}}
		>
			<Icon size={19} strokeWidth={2.5} color={topicColor(data.primary)} className="shrink-0" />
			{data.secondary.map((id) => (
				<span key={id} className="size-2 shrink-0 rounded-full" style={{ background: topicColor(id) }} />
			))}
			<button
				type="button"
				onClick={data.open}
				title={`${data.label} · ${data.status}`}
				className="min-w-0 flex-1 cursor-pointer text-left text-[13px] font-medium"
			>
				<span className="block truncate">{data.label}</span>
				{data.active && <span className="block text-[11px] font-normal text-text-secondary">{data.status}</span>}
			</button>
			<button
				type="button"
				aria-label={`查看归属 ${data.label}`}
				onClick={data.inspect}
				className={cn("rounded p-1 hover:bg-surface-3", !data.active && "opacity-70 group-hover:opacity-100")}
			>
				<MoreHorizontal size={14} />
			</button>
		</div>
	);
}
const nodeTypes = { task: TaskNode };
const control = "rounded-md p-1.5 text-xs text-text-secondary hover:bg-surface-2 hover:text-text-primary";
function Relation({
	a,
	b,
	edge,
	strong,
	count,
}: {
	a: Point;
	b: Point;
	edge: TopicEdge;
	strong: boolean;
	count?: number;
}) {
	const dx = b.x - a.x,
		dy = b.y - a.y;
	const ratio = Math.min(0.45, 82 / Math.abs(dx), 31 / Math.abs(dy));
	const x = (a.x + b.x) / 2,
		y = (a.y + b.y) / 2;
	return (
		<g opacity={strong ? 1 : 0.42}>
			<path
				d={
					"M" +
					(a.x + ratio * dx) +
					"," +
					(a.y + ratio * dy) +
					" L" +
					(b.x - ratio * dx) +
					"," +
					(b.y - ratio * dy)
				}
				fill="none"
				stroke={strong ? "#e7f2ff" : "#a5b2c6"}
				strokeWidth={strong ? 2 : 1.4}
				markerEnd={edge.symmetric ? undefined : "url(#topic-arrow)"}
			>
				<title>{RELATION_GRAPH_LABELS[edge.kind]}</title>
			</path>
			{(count || (strong && Math.hypot(dx, dy) > 230)) && (
				<text
					x={x}
					y={y - 5}
					textAnchor="middle"
					fontSize={count ? 20 : 10}
					fill="#dce8f8"
					stroke="#161e25"
					strokeWidth={4}
					paintOrder="stroke"
				>
					{count ?? RELATION_GRAPH_LABELS[edge.kind]}
				</text>
			)}
		</g>
	);
}

export function TopicMap({ map, host, back }: { map: TopicMapModel; host: Host; back?: string }) {
	const model = host.viewingSystemModel;
	const { snapshot, selected, inspected } = map;
	const [layout, setLayout] = useState(map.layout.current);
	const [flow, setFlow] = useState<ReactFlowInstance<MapNode>>();
	const [zoom, setZoom] = useState(map.viewport.current?.zoom ?? 1);
	const { fixed, setFixed } = map;
	const [panel, setPanel] = useState<"settings" | "rename" | null>(null);
	const [interactions, setInteractions] = useState(false);
	const [failed, setFailed] = useState(false);
	const [nodes, setNodes, onNodesChange] = useNodesState<MapNode>([]);
	const root = useRef<HTMLDivElement>(null);
	const queryId = map.layoutKey;
	const [search, setSearch] = useState("");
	const rows = useMemo(() => {
		const visible = new Map<string, Datum>();
		for (const group of model?.sections.find((s) => s.id === "topics")?.entryGroups ?? [])
			for (const row of group.entries) {
				const member = map.member(row);
				const key = member?.key ?? address(row);
				visible.set(key, {
					row,
					key,
					member,
					primary: member?.primary ?? "unassigned",
					secondary: member?.secondary ?? [],
				});
			}
		return visible;
	}, [model?.sections, map.member]);
	// 先用全库坐标，再按当前窗口投影。仅材料集改变或拖动时启动 Worker。
	const ready = Boolean(snapshot && (!snapshot.busy || snapshot.members.length));
	const visibleKey = useMemo(() => JSON.stringify([...rows.keys()].sort()), [rows]);
	const inputKey = useMemo(
		() =>
			JSON.stringify({
				nodes: [
					...(snapshot?.members ?? []).map((m) => ({
						key: m.key,
						primary: m.primary ?? "unassigned",
						secondary: m.secondary,
					})),
					...[...rows.values()]
						.filter((r) => !r.member)
						.map(({ key, primary, secondary }) => ({ key, primary, secondary })),
				].sort((a, b) => a.key.localeCompare(b.key)),
				links: (snapshot?.edges ?? [])
					.filter((e) => !e.kind.startsWith("interaction_"))
					.map(({ source, target }) => ({ source, target })),
			}),
		[snapshot, rows],
	);
	const cache = map.layout;
	useEffect(() => {
		const input: LayoutInput = JSON.parse(inputKey);
		if (!input.nodes.length || !ready) return;
		const key = JSON.stringify([inputKey, fixed]);
		const filterOnly = queryId.current?.key === key;
		if (cache.current && filterOnly && queryId.current?.visible === visibleKey) return;
		const worker = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
		worker.onmessage = (event: MessageEvent<TopicLayout>) => {
			queryId.current = { key, visible: visibleKey };
			cache.current = event.data;
			setLayout(event.data);
			setFailed(false);
		};
		worker.onerror = () => setFailed(true);
		worker.postMessage({ ...input, previous: cache.current, fixed, filterOnly, visible: JSON.parse(visibleKey) });
		return () => worker.terminate();
	}, [inputKey, cache, fixed, ready, queryId, visibleKey]);
	const byGroup = new Map<string, Datum[]>();
	for (const row of rows.values())
		for (const id of [row.primary, ...row.secondary]) {
			const list = byGroup.get(id) ?? [];
			list.push(row);
			byGroup.set(id, list);
		}
	const focus = selected && byGroup.has(selected) ? selected : null;
	const group = focus ? byGroup.get(focus) : undefined;
	const members = new Set(group?.map((d) => d.key));
	const neighbors = new Set<string>();
	const links = (snapshot?.edges ?? []).filter(
		(e) => rows.has(e.source) && rows.has(e.target) && (interactions || !e.kind.startsWith("interaction_")),
	);
	for (const e of links) {
		if (members.has(e.source)) neighbors.add(e.target);
		if (members.has(e.target)) neighbors.add(e.source);
	}
	const overview = (zoom < 0.46 || (!layout && rows.size > 300)) && !focus;
	const representatives = new Map<string, string>();
	const shown = new Set<string>();
	const now = model?.nowMs ?? Date.now();
	for (const [id, list] of byGroup) {
		if (overview) {
			const candidates = list.filter((d) => d.primary === id);
			const key = candidates.find((d) => statusOf(d.row, now) === "待处理") ?? candidates[0] ?? list[0];
			if (key) {
				shown.add(key.key);
				representatives.set(id, key.key);
			}
			if (zoom > 0.25) for (const d of candidates.slice(0, 4)) shown.add(d.key);
		} else
			for (const d of list)
				if (!focus || rows.size < 500 || members.has(d.key) || neighbors.has(d.key)) shown.add(d.key);
	}
	const lastRequest = useRef(map.focusRequest);
	const lastFocus = useRef<string | null | undefined>(map.viewport.current ? selected : undefined);
	const frameTopic = (id: string | null) => {
		const el = root.current;
		if (!flow || !el || !layout) return;
		const targetRows = id ? (byGroup.get(id) ?? []) : [...rows.values()];
		const adjacent = new Set<string>();
		if (id) {
			const chosen = new Set(targetRows.map((d) => d.key));
			for (const e of links) {
				if (chosen.has(e.source)) adjacent.add(e.target);
				if (chosen.has(e.target)) adjacent.add(e.source);
			}
		}
		const points = targetRows.map((d) => layout.points[d.key]).filter((p) => p !== undefined);
		if (!points.length) return;
		const targets = [...points];
		for (const key of adjacent) {
			const point = layout.points[key];
			if (point && targets.some((p) => Math.hypot(p.x - point.x, (p.y - point.y) / 0.55) < 550)) points.push(point);
		}
		const xs = points.map((p) => p.x),
			ys = points.map((p) => p.y);
		const x0 = Math.min(...xs),
			y0 = Math.min(...ys),
			x1 = Math.max(...xs),
			y1 = Math.max(...ys);
		const z = Math.max(
			0.03,
			Math.min(id ? 1.7 : 1.1, (el.clientWidth - 32) / (x1 - x0 + 268), (el.clientHeight - 24) / (y1 - y0 + 184)),
		);
		void flow.setViewport(
			{ x: el.clientWidth / 2 - ((x0 + x1) * z) / 2, y: el.clientHeight / 2 - ((y0 + y1) * z) / 2, zoom: z },
			{ duration: lastFocus.current === undefined ? 0 : 450 },
		);
		lastFocus.current = id;
		lastRequest.current = map.focusRequest;
	};
	useEffect(() => {
		if (flow && layout && (lastFocus.current !== focus || lastRequest.current !== map.focusRequest))
			frameTopic(focus);
	});
	function open(d: Datum) {
		if (doesViewingSystemRowOpenBacklogTaskEditor(d.row, "topics") && host.onOpenBacklogTaskEditorInProject) {
			host.onOpenBacklogTaskEditorInProject(d.row.workspaceId, d.row.entry.taskId, d.row.entry.createdAt);
			return;
		}
		map.hide();
		openViewingSystemRowAsFocusedTask(host.onOpenTaskInProject, d.row, "topics");
	}
	const actions = useRef({
		open,
		inspect: (key: string) => {
			setPanel(null);
			map.setInspected(key);
		},
	});
	actions.current.open = open;
	const display = JSON.stringify(
		[...rows.values()]
			.filter((d) => shown.has(d.key) && layout?.points[d.key])
			.map((d) => ({
				key: d.key,
				label: d.row.entry.title.replace(/^(?:[[【][^\]】]+[\]】]\s*)+/u, "") || d.row.entry.title,
				primary: d.primary,
				secondary: d.secondary,
				status: statusOf(d.row, now),
				active: members.has(d.key),
				muted: Boolean(focus && !members.has(d.key) && !neighbors.has(d.key)),
			})),
	);
	const rowsRef = useRef(rows);
	rowsRef.current = rows;
	useEffect(() => {
		if (!layout) return;
		const entries: Array<Omit<MapNode["data"], "open" | "inspect"> & { key: string; muted: boolean }> =
			JSON.parse(display);
		setNodes(
			entries.map(({ key, muted, ...data }) => ({
				id: key,
				type: "task",
				position: layout.points[key] ?? { x: 0, y: 0 },
				style: { opacity: muted ? 0.2 : 1 },
				data: {
					...data,
					inspect: () => actions.current.inspect(key),
					open: () => {
						const datum = rowsRef.current.get(key);
						if (datum) actions.current.open(datum);
					},
				},
			})),
		);
	}, [display, layout, setNodes]);
	const current = inspected ? rows.get(inspected) : undefined;
	const title = (id: string) => map.topics.get(id)?.name ?? "未归组";
	const edgeGroups = new Map<string, { edge: TopicEdge; count: number }>();
	if (overview)
		for (const e of links) {
			const a = rows.get(e.source)?.primary,
				b = rows.get(e.target)?.primary;
			if (!a || !b || a === b) continue;
			const key = [a, b].sort().join("/");
			const previous = edgeGroups.get(key);
			edgeGroups.set(key, {
				edge: {
					...e,
					source: a,
					target: b,
					symmetric: e.symmetric || Boolean(previous && (previous.edge.symmetric || previous.edge.source !== a)),
				},
				count: 1 + (previous?.count ?? 0),
			});
		}

	const warning = map.error || snapshot?.warning;
	return (
		<div
			className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface-0 text-text-primary"
			data-testid="topic-map"
		>
			<div className="flex min-h-11 flex-wrap items-center gap-1 border-b border-white/10 px-2">
				{back && (
					<button type="button" className={control} onClick={map.hide}>
						<ArrowLeft size={14} className="mr-1 inline" />
						{back}
					</button>
				)}
				<button
					type="button"
					className="inline-flex items-center gap-2 rounded px-2 py-1 text-sm font-semibold hover:bg-white/10"
					onClick={() => {
						map.show(null);

						setPanel(null);
					}}
				>
					<MapIcon size={16} />
					话题地图
				</button>
				{focus && (
					<>
						<span className="text-xs text-text-secondary">/</span>
						<span className="max-w-48 truncate text-sm" style={{ color: topicColor(focus) }}>
							{title(focus)}
						</span>
						{map.topics.has(focus) && (
							<button
								className={control}
								type="button"
								aria-label="修改话题名"
								onClick={() => setPanel("rename")}
							>
								<Pencil size={14} />
							</button>
						)}
						<button
							type="button"
							className={control}
							onClick={() => {
								map.show(null);
								setPanel(null);
							}}
						>
							返回全图
						</button>
					</>
				)}
				<div className="relative ml-auto">
					<input
						aria-label="查找话题"
						className="w-24 rounded border border-border-bright bg-surface-1 px-2 py-1 text-xs"
						placeholder="查找话题"
						value={search}
						onChange={(e) => setSearch(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") setSearch("");
						}}
					/>
					{search && (
						<div className="absolute right-0 z-30 flex max-h-52 w-48 flex-col overflow-auto rounded-lg border border-border bg-surface-1 p-1 shadow-lg">
							{[...byGroup.keys()]
								.filter((id) => title(id).toLowerCase().includes(search.toLowerCase()))
								.map((id) => (
									<button
										className={control}
										type="button"
										key={id}
										onClick={() => {
											map.show(id);
											setSearch("");
											setPanel(null);
										}}
									>
										{title(id)}
									</button>
								))}
						</div>
					)}
				</div>
				{Object.keys(fixed).length > 0 && (
					<button
						type="button"
						className={control}
						onClick={() => {
							cache.current = undefined;
							queryId.current = undefined;
							setFixed({});
							lastFocus.current = undefined;
						}}
					>
						重置布局
					</button>
				)}
				<label className="text-xs text-text-secondary">
					<input type="checkbox" checked={interactions} onChange={(e) => setInteractions(e.target.checked)} />{" "}
					操作关系
				</label>
				<button
					type="button"
					className={control}
					onClick={() => setPanel(panel === "settings" ? null : "settings")}
				>
					<Settings2 size={15} className="mr-1 inline" />
					归组设置
				</button>
			</div>
			{(warning || snapshot?.offline) && (
				<div role="status" className="bg-surface-2 px-3 py-1 text-xs text-status-orange">
					{warning || "主机离线，纠正与分析暂停"}{" "}
					{snapshot?.offline &&
						snapshot.updatedAt > 0 &&
						` · 快照 ${new Date(snapshot.updatedAt).toLocaleString()}`}
				</div>
			)}
			<div className="relative min-h-0 flex-1" ref={root}>
				<ReactFlow<MapNode>
					nodes={nodes}
					onNodesChange={onNodesChange}
					nodeTypes={nodeTypes}
					nodeOrigin={[0.5, 0.5]}
					defaultViewport={map.viewport.current}
					minZoom={0.03}
					maxZoom={2.5}
					onInit={setFlow}
					onMoveEnd={(_, v) => {
						map.viewport.current = v;
						setZoom(v.zoom);
					}}
					onNodeDragStop={(_, node) => setFixed((old) => ({ ...old, [node.id]: node.position }))}
					nodesConnectable={false}
					deleteKeyCode={null}
					onlyRenderVisibleElements
					style={{ background: "var(--color-surface-0)" }}
					colorMode="dark"
					proOptions={{ hideAttribution: true }}
				>
					<Background color="#394854" gap={22} size={1.15} />
					<ViewportPortal>
						<svg
							className="pointer-events-none absolute left-0 top-0 overflow-visible"
							style={{ zIndex: -1 }}
							width={1}
							height={1}
							aria-hidden="true"
						>
							<defs>
								<marker id="topic-arrow" markerWidth={7} markerHeight={7} refX={6} refY={3} orient="auto">
									<path d="M0,0 L6,3 L0,6 Z" fill="#c8d8e7" />
								</marker>
							</defs>
							{layout &&
								[...byGroup.keys()].map((id) => {
									const zone = layout.zones[id];
									return zone ? (
										<path
											key={id}
											d={zone.path}
											stroke={topicColor(id)}
											strokeWidth={1.2}
											fill={topicColor(id)}
											fillRule="evenodd"
											fillOpacity={0.13}
											opacity={focus && focus !== id ? 0.27 : 0.85}
										/>
									) : null;
								})}
							{layout &&
								(overview
									? [...edgeGroups.entries()].map(([key, { edge, count }]) => {
											const a = layout.points[representatives.get(edge.source) ?? ""],
												b = layout.points[representatives.get(edge.target) ?? ""];
											return a && b ? (
												<Relation key={key} edge={edge} count={count} a={a} b={b} strong={false} />
											) : null;
										})
									: links.map((e) => {
											const a = layout.points[e.source],
												b = layout.points[e.target];
											const strong =
												members.has(e.source) ||
												members.has(e.target) ||
												inspected === e.source ||
												inspected === e.target;
											return a && b && shown.has(e.source) && shown.has(e.target) && (!focus || strong) ? (
												<Relation key={e.id} edge={e} a={a} b={b} strong={strong} />
											) : null;
										}))}
						</svg>
						{layout &&
							[...byGroup].map(([id, list]) => {
								const zone = layout.zones[id];
								if (!zone) return null;
								return (
									<button
										type="button"
										key={id}
										className="nodrag nopan pointer-events-auto absolute max-w-60 truncate rounded-lg bg-surface-0/80 px-2 py-1 text-lg font-semibold hover:underline"
										style={{
											color: topicColor(id),
											left: zone.x,
											top: zone.y,
											transform: `translate(-50%,-50%) scale(${overview ? Math.min(6, 0.74 / zoom) : 1})`,
											opacity: focus && focus !== id ? 0.5 : 1,
										}}
										onClick={() => {
											map.show(id);
											setPanel(null);
										}}
									>
										{title(id)} · {list.length}
									</button>
								);
							})}
					</ViewportPortal>
					<Controls position="bottom-right" showInteractive={false} onFitView={() => frameTopic(focus)} />
				</ReactFlow>
				{(!rows.size || !layout || failed) && (
					<div className="pointer-events-none absolute inset-0 grid place-items-center text-sm text-text-secondary">
						{failed
							? "布局计算失败"
							: map.error
								? map.error
								: !snapshot || rows.size
									? "正在计算地图…"
									: "当前筛选下没有任务"}
					</div>
				)}
				<div className="pointer-events-none absolute bottom-3 left-3 max-w-[80%] rounded-lg bg-[#121920]/90 px-2.5 py-1.5 text-xs text-text-secondary">
					{byGroup.size} 组 · {rows.size} 项 · {links.length} 条关系　
					{snapshot?.busy
						? "更新中"
						: snapshot?.enabled
							? snapshot.paused
								? "分析已暂停"
								: "AI 自动归组"
							: "本地建议"}{" "}
					{snapshot?.enabled && snapshot.pending > 0 ? ` · 待分析 ${snapshot.pending}` : ""}
				</div>
			</div>
			{(panel || current) && (
				<aside className="absolute right-2 top-12 z-20 flex max-h-[calc(100%-4rem)] w-[min(19rem,94%)] flex-col gap-3 overflow-auto rounded-xl border border-border bg-surface-1 p-4 text-xs shadow-2xl">
					<button
						type="button"
						className={`${control} self-end`}
						aria-label="关闭"
						onClick={() => {
							setPanel(null);
							map.setInspected(null);
						}}
					>
						<X size={15} />
					</button>
					{panel === "settings" ? (
						<TopicSettings key={JSON.stringify([snapshot?.settings, snapshot?.available])} map={map} />
					) : panel === "rename" && focus ? (
						<RenameTopic key={JSON.stringify([focus, title(focus)])} map={map} id={focus} />
					) : (
						current && (
							<>
								<button
									type="button"
									className="text-left text-sm font-semibold hover:text-accent"
									onClick={() => open(current)}
								>
									{current.row.entry.title}
								</button>
								<p className="text-text-secondary">
									{current.row.projectName} · {statusOf(current.row, now)}
								</p>
								{current.member ? (
									<MembershipEditor
										key={JSON.stringify([
											current.key,
											current.primary,
											current.secondary,
											current.member.source,
										])}
										member={current.member}
										map={map}
									/>
								) : (
									<p>当前话题库尚未收录此任务。跨设备共享仅展示本机与已授权主机之间的归属。</p>
								)}
								{links
									.filter((e) => e.source === current.key || e.target === current.key)
									.map((e) => {
										const other = rows.get(e.source === current.key ? e.target : e.source);
										return other ? (
											<button
												type="button"
												key={e.id}
												onClick={() => map.setInspected(other.key)}
												className="inline-flex items-start gap-1 text-left leading-5 hover:text-accent"
											>
												{e.symmetric ? (
													<>
														<ArrowLeftRight size={11} className="mt-1 shrink-0" aria-hidden="true" />
														<span className="sr-only">双向关联 </span>
													</>
												) : e.source === current.key ? (
													<>
														<ArrowRight size={11} className="mt-1 shrink-0" aria-hidden="true" />
														<span className="sr-only">指向 </span>
													</>
												) : (
													<>
														<ArrowLeft size={11} className="mt-1 shrink-0" aria-hidden="true" />
														<span className="sr-only">来自 </span>
													</>
												)}
												<span>
													{RELATION_GRAPH_LABELS[e.kind]} · {other.row.entry.title}
												</span>
											</button>
										) : null;
									})}
							</>
						)
					)}
				</aside>
			)}
		</div>
	);
}
