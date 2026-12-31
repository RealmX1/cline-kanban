import {
	assignCrossProjectTaskSwitcherSections,
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
	resolveMostRecentlyTouchedAtForCrossProjectTaskSwitcherEntry,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { ChevronDown, ExternalLink } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	DeviceActivity,
	DeviceActivityResult,
	RuntimeProjectSummary,
	RuntimeProjectUnavailableReason,
	TrainActivity,
	TrainNode,
} from "@/runtime/types";

export type ActivityDevice = {
	id: string;
	name: string;
	grantId?: string;
	streamGrantId?: string | null;
	pending?: boolean;
	offline?: boolean;
	denied?: boolean;
	blocked?: boolean;
	refreshAt?: number | null;
};
const local: ActivityDevice = { id: "", name: "本机" };
const day = 86400000;
const stageNames: Record<TrainNode | "packaged", string> = {
	checkout: "检出",
	typecheck: "类型检查",
	"web:typecheck": "Web 类型检查",
	lint: "静态检查",
	"web:test": "Web 测试",
	"root-tests": "根测试",
	"precommit-safe": "根测试 · 提交前",
	"runtime-integration-parallel": "根测试 · 并行集成",
	"runtime-integration-serial": "根测试 · 串行集成",
	"packaged-browser-acceptance": "浏览器验收",
	packaged: "打包测试",
	concluding: "收尾",
	triage: "失败归因",
	publication: "发布",
};
const states = {
	pending: "待执行",
	waiting: "排队",
	running: "进行中",
	passed: "通过",
	failed: "失败",
	skipped: "跳过",
	reused: "复用",
	aborted: "中断",
	unknown: "未记录",
	already_green: "已验证",
	stalled: "可能停滞",
};
function tone(state: keyof typeof states) {
	if (state === "failed" || state === "aborted") return "text-status-red";
	if (state === "waiting" || state === "stalled") return "text-status-orange";
	if (state === "running") return "text-status-blue";
	if (state === "passed" || state === "already_green" || state === "reused") return "text-status-green";
	return "text-text-tertiary";
}
function duration(ms: number) {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return seconds + " 秒";
	const minutes = Math.floor(seconds / 60);
	return minutes < 60
		? minutes + " 分 " + (seconds % 60) + " 秒"
		: Math.floor(minutes / 60) + " 小时 " + (minutes % 60) + " 分";
}

type TaskCounts = { running: number; warm: number; day: number; week: number; partial: boolean };
export function deviceTaskCounts(
	projects: RuntimeProjectSummary[],
	nowMs: number,
	localPersistentKanbanInstanceId?: string,
) {
	const entries = new Map<string, CrossProjectTaskSwitcherEntryInProject>();
	const counts = new Map<string, TaskCounts>();
	const devices = new Map<string, string>();
	for (const project of projects) {
		const owner = project.owningPeerKanbanInstance;
		const id = owner?.persistentKanbanInstanceId ?? "";
		devices.set(project.id, id);
		const stats = counts.get(id) ?? { running: 0, warm: 0, day: 0, week: 0, partial: false };
		counts.set(id, stats);
		if (
			(owner && owner.reachabilityStatus !== "reachable") ||
			project.availability?.status === "unavailable" ||
			!project.crossProjectTaskSwitcherEntries
		) {
			stats.partial = true;
			continue;
		}
		if (!project.crossProjectTaskSwitcherEntries.length && project.taskCounts?.in_progress) stats.partial = true;
		for (const entry of project.crossProjectTaskSwitcherEntries)
			entries.set(buildCrossProjectTaskSwitcherEntryKey(project.id, entry.taskId), {
				workspaceId: project.id,
				projectName: project.name,
				entry,
			});
	}
	const sections = assignCrossProjectTaskSwitcherSections({
		entriesInProjects: Array.from(entries.values()),
		nowMs,
		remainingSectionOrderingMode: "most_recently_touched_by_conversation_progress_or_user_open_or_description_edit",
		remainingSectionActivityHorizonMs: 7 * day,
		localPersistentKanbanInstanceId,
	});
	const add = (rows: CrossProjectTaskSwitcherEntryInProject[], kind: "running" | "warm" | "recent") => {
		for (const { workspaceId, entry } of rows) {
			const stats = counts.get(devices.get(workspaceId) ?? "");
			if (!stats) continue;
			if (kind !== "recent") {
				stats[kind]++;
				continue;
			}
			const elapsed = nowMs - resolveMostRecentlyTouchedAtForCrossProjectTaskSwitcherEntry(entry);
			if (elapsed <= day) stats.day++;
			if (elapsed <= day * 7) stats.week++;
		}
	};
	add(sections.runningEntries, "running");
	add(sections.promptCacheWarmAwaitingUserEntries, "warm");
	add(
		[
			...sections.automaticRecoveryWaitingEntries,
			...sections.ownedBackgroundWorkWaitingEntries,
			...sections.interruptedEntries,
			...sections.remainingSection.entries,
		],
		"recent",
	);
	return counts;
}

// 请求结果绑定授权与视图。切换设备、撤权或关窗时丢弃在途响应，隐藏页面停止轮询。
function useActivity(
	{ id, grantId, streamGrantId, offline, denied, blocked, pending: probing, refreshAt }: ActivityDevice,
	view: "summary" | "detail" | "history",
	page = 0,
) {
	const key = JSON.stringify([id, grantId, streamGrantId, offline, denied, blocked, probing, view, page]);
	const [result, setResult] = useState<{ key: string; value: DeviceActivityResult }>();
	useEffect(() => {
		if (offline || denied || blocked || (id && !grantId)) {
			setResult(undefined);
			return;
		}
		let alive = true;
		let pending = false;
		const refresh = async () => {
			if (document.hidden || pending) return;
			pending = true;
			try {
				const value = await getRuntimeTrpcClient(null).deviceActivity.read.query(
					{ peer: id && grantId ? { instanceId: id, grantId } : undefined, view, page },
					{ signal: AbortSignal.timeout(12000), context: { sendAsIndependentHttpRequest: true } },
				);
				if (alive) setResult({ key, value });
			} catch {
				if (alive) setResult({ key, value: { status: "unavailable", data: null } });
			} finally {
				pending = false;
			}
		};
		void refresh();
		const timer = view === "history" || probing ? undefined : window.setInterval(refresh, 10000);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			alive = false;
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [key, id, grantId, offline, denied, blocked, probing, refreshAt, view, page]);
	if (denied) return { message: "权限已失效", data: null };
	if (blocked) return { message: "安全或协议阻断", data: null };
	if (offline) return { message: "设备离线", data: null };
	if (id && !grantId) return { message: "等待授权核对", data: null };
	if (probing && (result?.key !== key || result.value.status === "unavailable"))
		return { message: "待探测", data: null };
	if (result?.key !== key) return { message: "读取中…", data: null };
	return {
		data: result.value.data,
		message: { available: "", unsupported: "对端版本暂不支持", unavailable: "暂不可用", access_denied: "权限已失效" }[
			result.value.status
		],
	};
}

function progress(run: TrainActivity) {
	const completed = run.nodes.filter(
		(item) => !["pending", "running", "waiting", "unknown"].includes(item.state),
	).length;
	return run.nodes.length ? completed + "/" + run.nodes.length : "未记录";
}
// 各视图只汇总自身快照。摘要没有测试明细，列车列表则可能只有最近完结的一趟。
function workload(data: DeviceActivity) {
	const { trainGate, incomplete, trainIncomplete } = data;
	const flights = data.trains.filter((run) => run.ended === null);
	const matchedQueued = flights.filter((run) => run.gateState === "queued").length;
	const partial = incomplete ? "*" : "";
	return {
		stalled: flights.find((run) => run.status === "stalled"),
		unmatchedQueued: Math.max(0, (trainGate?.queued ?? 0) - matchedQueued),
		total: trainGate ? (incomplete ? "已识别 " : "") + (data.active + trainGate.active) + partial : "—",
		occupied: trainGate ? trainGate.active + partial : "—",
		inFlight: flights.length + (trainIncomplete ? "*" : ""),
		flights,
	};
}
function brief(data: DeviceActivity, { flights, stalled, unmatchedQueued }: ReturnType<typeof workload>) {
	if (stalled && (data.trainGate?.unmatchedActive || unmatchedQueued))
		return data.trainGate?.unmatchedActive ? "可能停滞 · 占槽未匹配" : "可能停滞 · 排队未匹配";
	if (data.trainGate?.unmatchedActive) return data.trainGate.unmatchedActive + " 趟占槽未匹配";
	if (unmatchedQueued) return unmatchedQueued + " 趟排队未匹配";
	const run = stalled ?? flights[0];
	const suffix = data.trainIncomplete ? "*" : "";
	if (run) return states[run.status] + " " + progress(run) + suffix;
	const latest = data.trains[0];
	if (!latest) return data.trainIncomplete ? "未知" : "暂无";
	return "最近" + states[latest.status] + " " + latest.target.slice(0, 7) + suffix;
}
const labels = [
	"CPU",
	"内存 · 含缓存",
	"磁盘可用",
	"Running",
	"Cache warm",
	"其余活跃 · 24h",
	"其余活跃 · 7d",
	"高负载并发",
	"全量 · 运行 / 排队",
	"列车 · 占槽 / 在途",
	"列车状态",
];
function gb(bytes: number) {
	return Number((bytes / 1024 ** 3).toFixed(1));
}
function DeviceRow({
	device,
	selected,
	stats,
	onSelect,
}: {
	device: ActivityDevice;
	selected: boolean;
	stats?: TaskCounts;
	onSelect: () => void;
}) {
	const { message, data } = useActivity(device, "summary");
	const r = data?.resources;
	const load = data && workload(data);
	const stale = r && data.sampledAt - r.sampledAtEpochMs > 15000;
	const count = (value?: number) =>
		(device.pending && data?.projectCount !== 0) ||
		device.offline ||
		device.blocked ||
		device.denied ||
		message === "权限已失效" ||
		(value === undefined && data?.projectCount !== 0)
			? "—"
			: (value ?? 0) + (stats?.partial ? "*" : "");
	const metrics = [
		r?.cpuUsagePercent == null ? "—" : Math.round(r.cpuUsagePercent) + "%",
		r?.memory ? gb(r.memory.usedBytes) + "/" + gb(r.memory.totalBytes) + " GB" : "—",
		r?.disk ? gb(r.disk.availableBytes) + " GB" : "—",
		count(stats?.running),
		count(stats?.warm),
		count(stats?.day),
		count(stats?.week),
		load?.total ?? "—",
		data ? data.active + " / " + data.queued + (data.incomplete ? "*" : "") : "—",
		load ? load.occupied + " / " + load.inFlight : "—",
		data && load ? brief(data, load) : "—",
	];
	return (
		<button
			type="button"
			aria-pressed={selected}
			aria-label={"查看" + device.name + "测试与列车"}
			aria-description={labels.map((label, i) => label + " " + metrics[i]).join("，")}
			onClick={onSelect}
			className={cn(
				"grid w-full min-w-0 cursor-pointer gap-2 rounded-md border p-2 text-left tabular-nums hover:bg-surface-3 @min-[46rem]:grid-cols-[1fr_1.5fr_1.3fr_1.7fr]",
				selected ? "border-status-blue/60 bg-status-blue/5" : "border-border bg-surface-1",
			)}
		>
			<span className="flex min-w-0 flex-wrap content-start items-center gap-1 @min-[46rem]:flex-col @min-[46rem]:items-start">
				<strong className="max-w-full truncate" title={device.name}>
					{device.name}
				</strong>
				<span
					className={cn(
						"text-[11px]",
						message || stale || data?.incomplete || data?.trainIncomplete || stats?.partial || load?.stalled
							? "text-status-orange"
							: "text-status-green",
					)}
				>
					{message || (stale ? "已过期" : device.pending ? "待探测" : device.id ? "在线" : "本机")}
					{load?.stalled && " · 可能停滞"}
					{!message && (data?.incomplete || data?.trainIncomplete || stats?.partial) && " · 数据不完整"}
				</span>
			</span>
			{(
				[
					["系统资源", 0, 3],
					["活跃工作", 3, 7],
					["高负载工作", 7, 11],
				] as const
			).map(([group, first, end]) => (
				<span
					key={group}
					className="grid min-w-0 content-start gap-1 border-t border-border/60 pt-1 @min-[46rem]:border-t-0 @min-[46rem]:border-l @min-[46rem]:pt-0 @min-[46rem]:pl-2"
				>
					<span className="text-[11px] font-medium text-text-secondary">{group}</span>
					{metrics.slice(first, end).map((value, index) => {
						const i = index + first;
						return (
							<span key={labels[i]} className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-1">
								<span className="text-[11px] text-text-tertiary">{labels[i]}</span>
								<span
									className={cn(
										"font-medium",
										i === 7 && "text-status-blue",
										i === 3 && Boolean(stats?.running) && "text-status-blue",
										i === 4 && Boolean(stats?.warm) && "text-status-green",
										((stale && i < 3) ||
											(i === 10 &&
												Boolean(
													load?.stalled ||
														data?.trainGate?.unmatchedActive ||
														load?.unmatchedQueued ||
														data?.trainIncomplete,
												))) &&
											"text-status-orange",
									)}
								>
									{value}
								</span>
							</span>
						);
					})}
				</span>
			))}
		</button>
	);
}
export function DeviceComparison({
	devices,
	selected,
	onSelect,
	localId,
}: {
	devices: ActivityDevice[];
	selected: string;
	onSelect: (id: string) => void;
	localId?: string;
}) {
	const projects = useCrossProjectRecentlyActiveTaskSwitcherHostContext()?.projects;
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => {
			if (!document.hidden) setNow(Date.now());
		}, 15000);
		return () => clearInterval(timer);
	}, []);
	const counts = useMemo(() => deviceTaskCounts(projects ?? [], now, localId), [projects, now, localId]);
	return (
		<div className="@container space-y-2">
			<h3 className="py-2 text-sm font-semibold">设备负载与高负载工作</h3>
			<div className="grid min-w-0 gap-2">
				{devices.map((device) => (
					<DeviceRow
						key={device.id}
						device={device}
						selected={selected === device.id}
						stats={counts.get(device.id)}
						onSelect={() => onSelect(device.id)}
					/>
				))}
			</div>
			<p className="text-[10px] text-text-tertiary">
				高负载并发按占槽的全量测试和列车计数。在途按监督登记，含等待和可能停滞的列车。 其余活跃含等待与中断，7
				天包含近 24 小时。* 表示数据不完整，— 表示未知。
			</p>
		</div>
	);
}

function Train({
	run,
	now,
	project,
	gateKnown,
}: {
	run: TrainActivity;
	now: number;

	project?: string;
	gateKnown?: boolean;
}) {
	const [open, setOpen] = useState(false);
	return (
		<details
			open={open}
			onToggle={(event) => setOpen(event.currentTarget.open)}
			className="min-w-0 rounded-md border border-border bg-surface-1"
		>
			<summary className="flex cursor-pointer flex-wrap items-center gap-2 px-2 py-2">
				<ChevronDown size={13} className={open ? "" : "-rotate-90"} />
				<strong className={tone(run.status)}>{states[run.status]}</strong>
				{run.ended === null && (
					<span className="text-text-secondary">
						{run.gateState === "active"
							? "占槽中"
							: run.gateState === "queued"
								? "等待资源"
								: gateKnown
									? "未观察到占槽"
									: "占槽未知"}
					</span>
				)}
				<span className="max-w-40 truncate">{project}</span>
				<code>{run.target.slice(0, 8)}</code>
				<span>{progress(run)} 节点</span>
				{run.failures > 0 && <span className="text-status-red">{run.failures} 个测试文件失败</span>}
				<span className="ml-auto text-text-secondary">{duration((run.ended ?? now) - run.started)}</span>
			</summary>
			<div className="space-y-2 border-t border-border px-3 py-2">
				<div className="flex flex-wrap justify-between gap-1 text-[11px] text-text-secondary">
					<span>
						{new Date(run.started).toLocaleString("zh-CN")} · {run.runId}
					</span>
					<code className="break-all">{run.target}</code>
				</div>

				{run.nodes.length === 0 ? (
					<p className="text-text-tertiary">阶段未记录</p>
				) : (
					<ol className="grid gap-x-4 gap-y-1 @2xl:grid-cols-2">
						{run.nodes.map((item, i) => (
							<li key={item.node + "-" + i} className="flex items-center gap-2">
								<span
									className={cn(
										"size-2 rounded-full border border-current",
										tone(item.state),
										item.state !== "pending" && "bg-current",
									)}
								/>
								<span className="flex-1">{stageNames[item.node]}</span>
								<span className={tone(item.state)}>{states[item.state]}</span>
								<span className="min-w-14 text-right text-text-tertiary">
									{item.durationMs === null ? "—" : duration(item.durationMs)}
								</span>
							</li>
						))}
					</ol>
				)}
				<details>
					<summary className="cursor-pointer text-text-secondary">
						进度历史 · {run.events.length || "未记录"}
					</summary>
					<ol className="mt-1 space-y-1 text-[11px]">
						{run.events.map((event, i) => (
							<li className="flex gap-2" key={event.at + "-" + i}>
								<time className="text-text-tertiary">{new Date(event.at).toLocaleTimeString("zh-CN")}</time>
								<span>{stageNames[event.node]}</span>
								<span className={tone(event.state)}>{states[event.state]}</span>
							</li>
						))}
					</ol>
				</details>
			</div>
		</details>
	);
}

function History({ device, projectName }: { device: ActivityDevice; projectName: (id: string) => string | undefined }) {
	const [page, setPage] = useState(0);
	const { message, data } = useActivity(device, "history", page);
	return (
		<div className="space-y-2">
			{message || (!data?.trains.length ? "暂无历史列车" : null)}
			{data?.trains.map((run) => (
				<Train
					key={run.workspaceId + run.runId}
					run={run}
					now={data.sampledAt}
					project={projectName(run.workspaceId)}
				/>
			))}
			<div className="flex items-center justify-end gap-2">
				<Button size="xs" variant="ghost" disabled={!page} onClick={() => setPage(page - 1)}>
					上一页
				</Button>
				第 {page + 1} 页
				<Button size="xs" variant="ghost" disabled={!data?.more} onClick={() => setPage(page + 1)}>
					下一页
				</Button>
			</div>
		</div>
	);
}

const unavailableReasons: Record<RuntimeProjectUnavailableReason, string> = {
	project_path_missing: "项目目录不存在",
	project_path_not_directory: "项目路径不是目录",
	project_path_access_could_not_be_verified: "无法访问项目目录",
	git_work_tree_unavailable: "工作树不可用",
	owning_peer_kanban_instance_unreachable: "设备离线",
	owning_peer_kanban_instance_access_denied: "权限已失效",
	owning_peer_kanban_instance_reported_error: "设备读取失败",
};

function FullTests({
	data,
	project,
	onNavigate,
}: {
	data: DeviceActivity;
	project: (id: string) => RuntimeProjectSummary | undefined;
	onNavigate: () => void;
}) {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const [open, setOpen] = useState(false);
	const counts = data.active + " 运行 · " + data.queued + " 排队" + (data.incomplete ? "*" : "");
	if (!data.tests.length)
		return (
			<p className="flex flex-wrap justify-between gap-1 text-text-secondary">
				<span>{data.incomplete ? "未识别到全量测试" : "暂无全量测试"}</span>
				<span>{counts}</span>
			</p>
		);
	return (
		<div className="space-y-1">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className="flex min-h-9 w-full cursor-pointer flex-wrap items-center gap-1 rounded-md border border-border px-2 text-left hover:bg-surface-3"
			>
				<ChevronDown size={13} className={open ? "" : "-rotate-90"} />
				<span className="font-medium">全量测试</span>
				<span className="ml-auto text-text-secondary">{counts}</span>
			</button>
			{open && (
				<>
					{[...data.tests]
						.sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
						.map((test) => {
							const task = test.task;
							const owner = task && project(task.workspaceId);
							const entry =
								task &&
								owner?.crossProjectTaskSwitcherEntries?.find(
									(e) => e.taskId === task.taskId && e.createdAt === task.createdAt,
								);
							return (
								<div key={test.runId} className="flex flex-wrap items-center gap-2 rounded bg-surface-1 p-2">
									<span className={test.position ? "text-status-orange" : "text-status-blue"}>
										{test.position ? "排队 #" + test.position : "运行中"}
									</span>
									{owner && task && owner.availability?.status !== "unavailable" ? (
										<button
											type="button"
											className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 truncate text-status-blue hover:underline"
											onClick={() => {
												onNavigate();
												host?.onOpenTaskInProject(owner.id, task.taskId, task.createdAt);
											}}
										>
											<span className="truncate">
												{owner.name} · {task.taskId} {entry?.title ?? task.title}
											</span>
											<ExternalLink size={11} className="shrink-0" />
										</button>
									) : task ? (
										<span className="min-w-0 break-words">
											{owner && owner.name + " · "}
											{task.taskId} {task.title} · 暂不可打开（
											{owner?.availability?.status === "unavailable"
												? unavailableReasons[owner.availability.reason]
												: "尚未匹配到项目"}
											）
										</span>
									) : (
										<span>未关联任务 · {test.runId.slice(0, 8)}</span>
									)}
									<span className="text-text-secondary">
										{test.pool} · {test.suite === "incremental" ? "断点续跑 · " : ""}
										{stageNames[test.stage]}
									</span>
									<span className="ml-auto">{duration(data.sampledAt - test.since)}</span>
								</div>
							);
						})}
					{data.queued > 0 && <p className="text-text-tertiary">序号包含同池其他工作，可能随优先级调整。</p>}
				</>
			)}
		</div>
	);
}

export function TestAndTrainDetails({
	device = local,
	onNavigate,
}: {
	device?: ActivityDevice;
	onNavigate: () => void;
}) {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const { message, data } = useActivity(device, "detail");
	const load = data && workload(data);
	const [history, setHistory] = useState(false);
	const project = (id: string) =>
		host?.projects.find(
			(p) =>
				p.id === (device.id ? device.id + "~" + id : id) &&
				(!device.id ||
					(p.owningPeerKanbanInstance?.grantId === device.grantId &&
						p.owningPeerKanbanInstance?.reachabilityStatus === "reachable")),
		);
	return (
		<section
			className="@container min-w-0 space-y-2 text-xs tabular-nums"
			aria-label={device.name + "全量测试与列车"}
		>
			<h3 className="flex flex-wrap items-center justify-between gap-1 font-medium">
				<span className="min-w-0 truncate">{device.name} · 高负载并发</span>
				{load ? <strong className="text-base text-status-blue">{load.total}</strong> : <span>{message}</span>}
			</h3>
			{data && load && (
				<>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-text-secondary">
						<span>列车占槽 {load.occupied}</span>
						<span>
							全量运行 {data.active}
							{data.incomplete && "*"}
						</span>
						<span className="ml-auto text-[10px] text-text-tertiary">
							采样于 {new Date(data.sampledAt).toLocaleTimeString("zh-CN")}
						</span>
					</div>
					<p className="text-[10px] text-text-tertiary">
						仅计占用测试资源的列车和独立全量测试，排队不计。可见时每 10 秒更新。
					</p>
					{!data.trainGate && <p className="text-text-secondary">此版本未提供列车占槽数据，并发总数未知。</p>}
					{data.incomplete && <p className="text-status-orange">部分资源记录不可用，* 仅列出已识别的工作。</p>}
					<FullTests data={data} project={project} onNavigate={onNavigate} />
					{data.trainGate && data.trainGate.queued > 0 && (
						<p className="text-status-orange">
							{data.trainGate.queued} 趟列车等待资源
							{load.unmatchedQueued > 0 && "，其中 " + load.unmatchedQueued + " 趟未匹配到在途记录"}
						</p>
					)}
					{data.trainGate && data.trainGate.unmatchedActive > 0 && (
						<p className="text-status-orange">
							{data.trainGate.unmatchedActive} 趟列车仍占槽，未匹配到在途记录，已计入并发。
						</p>
					)}
					<h3 className="flex flex-wrap items-center justify-between gap-1 font-medium">
						<span>
							{load.flights.length
								? "在途列车 " + load.inFlight + " 趟"
								: data.trains.length
									? "最近完结列车"
									: "列车"}
						</span>
					</h3>
					{data.trainIncomplete && <p className="text-status-orange">部分列车记录不可用</p>}
					{!data.trains.length && !data.trainIncomplete && <p className="text-text-tertiary">暂无列车记录</p>}
					{data.trains.map((run) => (
						<Train
							run={run}
							gateKnown={Boolean(data.trainGate) && !data.incomplete}
							key={run.workspaceId + run.runId}
							now={data.sampledAt}
							project={project(run.workspaceId)?.name}
						/>
					))}
					<button
						type="button"
						aria-expanded={history}
						onClick={() => setHistory(!history)}
						className="inline-flex cursor-pointer items-center gap-1 py-1 text-text-secondary hover:text-text-primary"
					>
						<ChevronDown size={12} className={history ? "" : "-rotate-90"} />
						历史列车
					</button>
					{history && <History device={device} projectName={(id) => project(id)?.name} />}
				</>
			)}
		</section>
	);
}
