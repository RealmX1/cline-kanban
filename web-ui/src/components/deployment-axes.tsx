import { Check, Copy, GitFork } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { LocalDeploymentComparisonTasks, LocalDeploymentStatusSnapshot as Snapshot } from "@/runtime/types";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

type Pair = NonNullable<Snapshot["comparisons"]>[number];
const roles = {
	deployment: { label: "运行中的部署", short: "部署", verb: "部署", color: "text-status-purple" },
	green: { label: "main 绿水位", short: "绿水位", verb: "验证", color: "text-status-green" },
	originMain: { label: "origin/main", short: "远端", verb: "观测", color: "text-status-blue" },
};
const endpoints = {
	deploymentGreen: ["deployment", "green"],
	greenOrigin: ["green", "originMain"],
	deploymentOrigin: ["deployment", "originMain"],
} as const;
function span(ms: number, precise = false) {
	const s = Math.floor(Math.abs(ms) / 1000);
	const parts = [
		[Math.floor(s / 86400), "天"],
		[Math.floor(s / 3600) % 24, "时"],
		[Math.floor(s / 60) % 60, "分"],
		[s % 60, "秒"],
	] as const;
	return (
		parts
			.filter(([n]) => n)
			.slice(0, precise ? 4 : 1)
			.map(([n, u]) => n + u)
			.join("") || "0秒"
	);
}
function relative(time: number, now: number) {
	return Number.isFinite(time) ? span(time - now) + (time <= now ? "前" : "后") : "未知";
}
function date(time: number, now: number) {
	return Number.isFinite(time) ? new Date(time).toLocaleString("zh-CN") + " · " + relative(time, now) : "未知";
}
function difference(left: number, right: number) {
	return Number.isFinite(left) && Number.isFinite(right) ? span(left - right, true) : "未知";
}
export function deploymentAxes(status: Snapshot) {
	const pairs = status.comparisons ?? [];
	const points = (["originMain", "green", "deployment"] as const).map((id) => {
		const sha = status[id]?.commit;
		const event = Date.parse(
			(id === "originMain"
				? status.originMain?.observedAtIso
				: id === "green"
					? status.green?.verifiedAtIso
					: status.deployment?.deployedAtIso) ?? "",
		);
		const time = Date.parse(sha ? (status.commitTimes?.[sha] ?? "") : "");
		return { id, ...roles[id], sha, event, time };
	});
	const times = points.flatMap((p) => [p.time, p.event]).filter(Number.isFinite);
	const position = (values: number[], v: number) => {
		const min = Math.min(...values),
			max = Math.max(...values);
		return max === min ? 50 : (100 * (v - min)) / (max - min);
	};
	const fork = pairs.find((p) => p.relation === "diverged");
	const known = pairs.filter((p) => p.effective);
	const positions = new Map<string, number>();
	// 在祖先链中，每个点距最早版本的距离等于它相对其余各点的最大领先量。
	// 缺失一端时仍保留可证的比较。只有两对已知也不能推断第三对拓扑。
	if (!fork && known.length !== 2)
		for (const p of known) {
			const [l, r] = endpoints[p.pair];
			positions.set(l, Math.max(positions.get(l) ?? 0, p.effective?.ahead ?? 0));
			positions.set(r, Math.max(positions.get(r) ?? 0, p.effective?.behind ?? 0));
		}
	const commits = points.filter((p) => Number.isFinite(p.time)).sort((a, b) => a.time - b.time);
	const intervals = commits.slice(1).flatMap((p, i) => {
		const prev = commits[i]!;
		const pair = pairs.find((c) => endpoints[c.pair].every((id) => id === prev.id || id === p.id));
		return pair && prev.time !== p.time
			? [{ pair, start: position(times, prev.time), width: position(times, p.time) - position(times, prev.time) }]
			: [];
	});
	const ordered = points
		.filter((p) => positions.has(p.id))
		.sort((a, b) => positions.get(a.id)! - positions.get(b.id)!);
	const segments = ordered.slice(1).flatMap((p, i) => {
		const prev = ordered[i]!;
		const start = positions.get(prev.id)!,
			end = positions.get(p.id)!;
		const pair = pairs.find((c) => endpoints[c.pair].every((id) => id === prev.id || id === p.id));
		return pair && start !== end
			? [
					{
						pair,
						count: end - start,
						x: position([...positions.values()], (start + end) / 2),
						width: position([...positions.values()], end) - position([...positions.values()], start),
					},
				]
			: [];
	});
	return {
		points,
		partial: known.length === 2 ? known : [],
		missing: points.filter((p) => !positions.has(p.id)).map((p) => p.short),
		intervals,
		pairs,
		fork,
		segments,
		positions,
		timeX: (v: number) => position(times, v),
		progressX: (v: number) => position([...positions.values()], v),
	};
}
type Axes = ReturnType<typeof deploymentAxes>;
type Point = Axes["points"][number];
export function describePair(pair: Pair) {
	const delta = pair.effective;
	if (!delta) return "历史不足";
	if (pair.relation === "diverged") return "分叉 · 各有 " + delta.ahead + " / " + delta.behind;
	if (pair.relation === "same") return "同一版本";
	if (!delta.ahead && !delta.behind) return "仅历史不同 · 0 次";
	return (pair.relation === "ahead" ? "领先 " : "落后 ") + (delta.ahead || delta.behind) + " 次";
}
function compareTime(pair: Pair, points: Point[], now: number) {
	const [a, b] = endpoints[pair.pair].map((id) => points.find((p) => p.id === id)!);
	if (!a || !b) return "";
	return [
		a.short + " " + date(a.time, now),
		b.short + " " + date(b.time, now),
		"提交相差 " + difference(a.time, b.time),
		a.verb + " " + date(a.event, now),
		b.verb + " " + date(b.event, now),
		"事件相差 " + difference(a.event, b.event),
	].join("\n");
}
function CopyCommit({ point }: { point: Point }) {
	const [result, setResult] = useState("");
	useEffect(() => {
		if (!result) return;
		const timer = window.setTimeout(() => setResult(""), 1600);
		return () => window.clearTimeout(timer);
	}, [result]);
	const sha = point.sha;
	if (!sha) return null;
	return (
		<Tooltip delayDuration={0} content={<code className="block max-w-[75vw] break-all">{sha}</code>}>
			<button
				type="button"
				aria-label={"复制" + point.label + " SHA"}
				className="flex min-h-7 min-w-7 items-center justify-center gap-1 rounded hover:bg-surface-3 max-sm:min-h-11 max-sm:min-w-11"
				onClick={() =>
					void writeTextToSystemClipboardWithInsecureContextFallback(sha).then(
						() => setResult("已复制"),
						() => setResult("复制失败"),
					)
				}
			>
				{result ? <span role="status">{result}</span> : <Copy size={14} />}
			</button>
		</Tooltip>
	);
}
function Tasks({ workspace, pair }: { workspace: string; pair: Pair }) {
	const [value, setValue] = useState<LocalDeploymentComparisonTasks>();
	const { left, right, pair: id } = pair;
	const empty = !pair.effective?.ahead && !pair.effective?.behind;
	useEffect(() => {
		if (empty) return;
		let active = true;
		const timer = window.setTimeout(() => {
			void getRuntimeTrpcClient(workspace)
				.runtime.getLocalDeploymentComparisonTasks.query({ left, right, pair: id })
				.then(
					(data) => {
						if (active) setValue(data);
					},
					() => {
						if (active) setValue(null);
					},
				);
		}, 130);
		return () => {
			active = false;
			window.clearTimeout(timer);
		};
	}, [workspace, left, right, id, empty]);
	if (empty && pair.relation !== "diverged") return <p>无有效提交</p>;
	if (empty) return <p>双方独有的有效提交均为 0 次</p>;
	if (!value) return <p>{value === undefined ? "读取合入任务…" : "区间已变化或任务暂不可用"}</p>;
	return (
		<div className="space-y-2">
			{(["left", "right"] as const).map((side, index) => {
				const data = value[side];
				const name = roles[endpoints[id][index]!].short;
				if (!data.tasks.length && !data.unconfirmed && pair.relation !== "diverged") return null;
				return (
					<div key={side}>
						<strong>{name}独有</strong>
						{data.tasks.map((t) => (
							<div
								key={JSON.stringify([t.instanceId, t.workspaceId, t.taskId])}
								className="flex justify-between gap-2 py-1"
							>
								<span className="min-w-0 [overflow-wrap:anywhere]">
									{t.title}{" "}
									<span className="text-text-tertiary">
										#{t.taskId.slice(0, 8)} · {t.device}
									</span>
								</span>
								<span className="shrink-0">{t.count} 次</span>
							</div>
						))}
						{data.unconfirmed > 0 && <div>归属未确认 · {data.unconfirmed} 次</div>}
						{!data.tasks.length && !data.unconfirmed && " · 0 次"}
					</div>
				);
			})}
		</div>
	);
}
type Selection = { pair: Pair; kind: "time" | "tasks" };
export function DeploymentAxes({
	axes,
	now,
	select,
	pinned,
}: {
	axes: Axes;
	pinned?: Selection;
	now: number;
	select?: (value: Selection, pin: boolean) => void;
}) {
	const { points, positions, segments, fork, timeX, progressX } = axes;
	const compact = !select;
	function marker(p: Point, x: number, kind: "event" | "time" | "progress", index: number) {
		const event = kind === "event";
		const text =
			p.label +
			" · " +
			(event ? p.verb : "提交") +
			" " +
			date(event ? p.event : p.time, now) +
			"\n提交至" +
			p.verb +
			"相差 " +
			difference(p.time, p.event);
		const coincides = points.some((other) => {
			if (other === p) return false;
			const value = kind === "progress" ? positions.get(other.id) : event ? other.event : other.time;
			return (
				value != null &&
				Number.isFinite(value) &&
				Math.abs((kind === "progress" ? progressX(value) : timeX(value)) - x) < (compact ? 6 : 4)
			);
		});
		const top = !coincides
			? kind === "progress"
				? "50%"
				: event
					? "29%"
					: "66%"
			: compact
				? kind === "progress"
					? 3 + 4 * index
					: (event ? 2 : 11) + index * 3
				: kind === "progress"
					? 15 + 12 * index
					: (event ? 4 : 38) + index * 10;
		const style = { left: x + "%", top };
		const shape = cn(
			"absolute z-10 block -translate-x-1/2 -translate-y-1/2 bg-current",
			p.color,
			compact ? "size-1.5" : "size-2.5",
			event ? "rotate-45 border border-white" : "rounded-full ring-1 ring-surface-1",
		);
		return compact ? (
			<span key={kind + p.id} title={text} style={style} className={shape} />
		) : (
			<Tooltip key={kind + p.id} content={<span className="whitespace-pre-line">{text}</span>} delayDuration={0}>
				<button
					type="button"
					aria-label={text}
					style={style}
					className={shape}
					onClick={(e) => e.currentTarget.focus()}
				/>
			</Tooltip>
		);
	}
	const forkRoles = fork && endpoints[fork.pair];
	return (
		<span
			className={cn(
				"grid items-center gap-x-2 tabular-nums",
				compact ? "w-48 grid-cols-[22px_1fr] text-[10px]" : "grid-cols-[48px_1fr] gap-y-1 pr-2 text-xs",
			)}
		>
			<span className="text-text-secondary">时间</span>
			<span className={cn("relative block", compact ? "h-[19px]" : "h-16")} data-deployment-axis="time">
				<span className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-surface-3 ring-1 ring-border" />
				{axes.intervals.map(({ pair, start, width }) => {
					const style = { left: start + "%", width: width + "%" };
					const text = compareTime(pair, points, now);
					const className = "absolute top-1/2 h-2 -translate-y-1/2 bg-accent/20 hover:bg-accent/60";
					return select ? (
						<button
							key={pair.pair}
							className={className}
							type="button"
							style={style}
							aria-label={text}
							onMouseEnter={() => select({ pair, kind: "time" }, false)}
							onFocus={() => select({ pair, kind: "time" }, false)}
							onClick={() => select({ pair, kind: "time" }, true)}
						/>
					) : (
						<span key={pair.pair} className={className} style={style} title={text} />
					);
				})}
				{points.map((p, i) => Number.isFinite(p.event) && marker(p, timeX(p.event), "event", i))}
				{points.map((p, i) => Number.isFinite(p.time) && marker(p, timeX(p.time), "time", i))}
			</span>
			<span className="text-text-secondary">提交</span>
			<span
				className={cn(
					"relative flex items-center justify-center",
					compact ? "h-4" : fork ? "flex-wrap gap-1" : "h-14",
				)}
				data-deployment-axis="progress"
			>
				{axes.partial.length ? (
					<span className="text-status-orange" title="部分区间历史不足">
						{axes.partial
							.map(
								(p) =>
									endpoints[p.pair].map((r) => roles[r].short[0]).join("/") +
									" " +
									(p.relation === "ahead" ? "↑" : "↓") +
									((p.effective?.ahead || p.effective?.behind) ?? 0),
							)
							.join(" · ")}{" "}
						· ?
					</span>
				) : fork && forkRoles ? (
					select ? (
						axes.pairs.map((pair) => {
							const [a, b] = endpoints[pair.pair];
							return (
								<button
									key={pair.pair}
									aria-pressed={pinned?.kind === "tasks" && pinned.pair.pair === pair.pair}
									className="aria-pressed:text-accent flex min-h-8 flex-wrap items-center gap-1 rounded bg-surface-1 px-2 hover:bg-surface-3 max-sm:min-h-11"
									type="button"
									disabled={!pair.effective}
									onMouseEnter={() => select({ pair, kind: "tasks" }, false)}
									onFocus={() => select({ pair, kind: "tasks" }, false)}
									onClick={() => select({ pair, kind: "tasks" }, true)}
								>
									{pair.relation === "diverged" && <GitFork size={12} className="text-status-orange" />}
									<span className={roles[a].color}>{roles[a].short}</span>/
									<span className={roles[b].color}>{roles[b].short}</span>
									{describePair(pair)}
								</button>
							);
						})
					) : (
						<span
							className="flex items-center gap-1 text-status-orange"
							title={axes.pairs
								.map((p) => endpoints[p.pair].map((r) => roles[r].short).join("/") + " " + describePair(p))
								.join("\n")}
						>
							<GitFork size={12} />
							分叉{" "}
							{forkRoles.map((r, i) => (
								<span key={r} className={roles[r].color}>
									{roles[r].short} {i ? fork.effective?.behind : fork.effective?.ahead}
								</span>
							))}
							{axes.pairs.length > 1 && " …"}
						</span>
					)
				) : positions.size ? (
					<>
						<span className="absolute inset-x-0 h-2 rounded-full bg-accent/20 ring-1 ring-border" />
						{points.map(
							(p, i) => positions.has(p.id) && marker(p, progressX(positions.get(p.id)!), "progress", i),
						)}
						{!segments.length && (
							<span className="absolute left-1 text-text-secondary">
								{axes.missing.length ? "局部差 0" : "差 0"}
							</span>
						)}
						{segments.map(({ pair, count, x, width }) => {
							const text =
								endpoints[pair.pair].map((r) => roles[r].short).join("/") +
								" · " +
								describePair(pair) +
								(compact ? " · 点击展开详情" : " · 查看合入任务");
							const style = {
								left: (compact && width <= 10 ? (x > 50 ? 85 : 15) : x) + "%",
								width: width + "%",
								minWidth: compact ? "14px" : "24px",
								top: compact || width > 10 ? "50%" : "90%",
							};
							const label = cn(
								"absolute -translate-x-1/2 -translate-y-1/2 rounded text-center font-medium text-text-primary hover:bg-accent/20",
								!compact && "hover:text-accent",
								!compact && width <= 10 && "z-20 bg-surface-2",
								"aria-pressed:text-accent",
							);
							return select ? (
								<button
									type="button"
									key={pair.pair}
									className={label}
									style={style}
									aria-label={text}
									aria-pressed={pinned?.kind === "tasks" && pinned.pair.pair === pair.pair}
									onMouseEnter={() => select({ pair, kind: "tasks" }, false)}
									onFocus={() => select({ pair, kind: "tasks" }, false)}
									onClick={() => select({ pair, kind: "tasks" }, true)}
								>
									{count}
								</button>
							) : (
								<span key={pair.pair} title={text} style={style} className={label}>
									{count}
								</span>
							);
						})}
					</>
				) : (
					<span className="text-text-tertiary">历史不足</span>
				)}
			</span>
		</span>
	);
}
export function DeploymentDetails({ status, workspace, now }: { status: Snapshot; workspace: string; now: number }) {
	const axes = deploymentAxes(status);
	const [preview, setPreview] = useState<Selection>();
	const [pinned, setPinned] = useState<Selection>();
	const active = pinned ?? preview;
	const select = (v: Selection, pin: boolean) => {
		setPreview(v);
		if (pin) setPinned(pinned?.pair.pair === v.pair.pair && pinned.kind === v.kind ? undefined : v);
	};
	return (
		<>
			<div className="flex justify-between text-text-secondary">
				<strong>版本比较</strong>
				<span>● 提交时间　◇ 观测 / 验证 / 部署</span>
			</div>
			<DeploymentAxes axes={axes} now={now} select={select} pinned={pinned} />
			{axes.positions.size > 0 && axes.missing.length > 0 && (
				<p className="text-status-orange">{axes.missing.join("、")}差距未知，进度轴仅显示已知区间。</p>
			)}
			<div className="divide-y divide-border">
				{axes.points.map((p) => (
					<div key={p.id} className="flex items-center justify-between gap-2 py-1.5">
						<span className={cn("w-20 shrink-0 font-medium", p.color)}>{p.label}</span>
						<span className="min-w-0 flex-1 text-text-secondary">
							提交 {date(p.time, now)}
							<br />
							{p.verb} {date(p.event, now)}
						</span>
						<CopyCommit point={p} key={p.sha} />
					</div>
				))}
			</div>
			{axes.pairs.length > 0 && (
				<div className="space-y-1">
					<div className="flex justify-between text-text-tertiary">
						<span>提交时差 · 有效提交</span>
						{pinned ? (
							<button
								className="text-accent"
								type="button"
								onClick={() => {
									setPinned(undefined);
									setPreview(undefined);
								}}
							>
								取消固定
							</button>
						) : (
							"悬停预览 · 点击固定"
						)}
					</div>
					{axes.pairs.map((pair) => {
						const [a, b] = endpoints[pair.pair];
						return (
							<div
								key={pair.pair}
								className="grid grid-cols-[1fr_0.9fr_1.1fr] items-center gap-1 rounded bg-surface-1 p-1"
							>
								<span>
									<span className={roles[a].color}>{roles[a].short}</span> /{" "}
									<span className={roles[b].color}>{roles[b].short}</span>
								</span>
								{(["time", "tasks"] as const).map((kind) => (
									<button
										key={kind}
										type="button"
										disabled={kind === "tasks" && !pair.effective}
										aria-pressed={pinned?.pair.pair === pair.pair && pinned.kind === kind}
										className={cn(
											"min-h-7 rounded text-left hover:bg-surface-3 max-sm:min-h-11",
											active?.pair.pair === pair.pair && active.kind === kind && "text-accent",
										)}
										onMouseEnter={() => select({ pair, kind }, false)}
										onFocus={() => select({ pair, kind }, false)}
										onClick={() => select({ pair, kind }, true)}
									>
										{kind === "time"
											? difference(
													Date.parse(status.commitTimes?.[pair.left] ?? ""),
													Date.parse(status.commitTimes?.[pair.right] ?? ""),
												)
											: describePair(pair)}
									</button>
								))}
							</div>
						);
					})}
				</div>
			)}
			{active && (
				<div className="space-y-2 rounded bg-surface-3 p-2" aria-live="polite">
					{pinned && (
						<span className="flex items-center gap-1">
							<Check size={12} />
							已固定
						</span>
					)}
					<p className="whitespace-pre-line text-text-secondary">{compareTime(active.pair, axes.points, now)}</p>
					{active.kind === "tasks" && active.pair.effective && (
						<Tasks workspace={workspace} pair={active.pair} key={active.pair.pair} />
					)}
				</div>
			)}
		</>
	);
}
export function CompactDeployment({ status, now }: { status: Snapshot; now: number }) {
	const axes = deploymentAxes(status);
	return (
		<span className="hidden items-center gap-3 @min-[64rem]/topbar:flex">
			<DeploymentAxes axes={axes} now={now} />
			<span className="grid text-left text-[10px] leading-3">
				{axes.points.map((p) => (
					<span key={p.id} className={cn("flex justify-between gap-1", p.color)}>
						{p.short}
						{axes.positions.size > 0 && axes.missing.includes(p.short) && "差距未知"}{" "}
						<span>{relative(p.event, now)}</span>
					</span>
				))}
			</span>
		</span>
	);
}
