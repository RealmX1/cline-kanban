import { Clock3 } from "lucide-react";
import { useState } from "react";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { DeviceAccountUsage } from "@/runtime/types";

function duration(ms: number) {
	const minutes = Math.ceil(ms / 60000);
	if (minutes < 60) return `${minutes}m`;
	if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d${Math.floor((minutes % 1440) / 60)}h`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function windowReading(sample: DeviceAccountUsage, week: boolean, now: number) {
	const metric = week ? sample.sevenDay : sample.fiveHour;
	const minutes = week ? 10080 : sample.providerId === "codex" ? sample.codex?.shortWindowMinutes : 300;
	const reset = Date.parse(metric?.resetsAtIso ?? "");
	const left = reset - now;
	const expired = left <= 0;
	const stale =
		expired ||
		!sample.sampledAtEpochMs ||
		now - sample.sampledAtEpochMs > 1800000 ||
		sample.codex?.previousSample ||
		(sample.monitor && sample.monitor.status !== "healthy");
	const time =
		minutes && left > 0 && left <= minutes * 60000 + 300000 ? Math.min(100, (100 * left) / (minutes * 60000)) : null;
	const pace = stale || time == null ? undefined : week ? sample.weeklyPace : sample.shortPace;
	const used = metric?.utilizationPercent ?? null;
	const remaining = used === null ? "—" : `${Math.round(100 - used)}%`;
	const remainingTime = time == null ? "—" : `${Math.round(time)}%`;
	const countdown = expired ? "待采样" : left > 0 ? duration(left) : "—";
	const forecast = pace ? `预计期末已用 ${Math.round(pace.expectedUsedPercent)}%` : "";
	const warning =
		!stale && used === 100
			? "额度已耗尽"
			: pace?.exhaustsAtEpochMs != null
				? pace.exhaustsAtEpochMs <= now
					? "预计已耗尽"
					: `预计 ${duration(pace.exhaustsAtEpochMs - now)} 后耗尽`
				: null;
	return { used, remaining, remainingTime, countdown, time, pace, forecast, warning, stale, expired, metric };
}

export function PaceBar({
	reading,
	compact = false,
}: {
	reading: ReturnType<typeof windowReading>;
	compact?: boolean;
}) {
	const { used, time, pace, stale, warning } = reading;
	return (
		<span
			aria-hidden="true"
			className={cn("relative block w-full rounded-full bg-surface-3", compact ? "h-1" : "my-2 h-2")}
		>
			<span
				className={cn(
					"block h-full rounded-full",
					stale ? "bg-text-tertiary" : warning || (used ?? 0) >= 90 ? "bg-status-orange" : "bg-accent",
				)}
				style={{ width: `${used ?? 0}%` }}
			/>
			{time != null && (
				<span
					data-pace-time=""
					className="absolute z-[1] -inset-y-0.5 w-[2px] -translate-x-1/2 bg-white shadow-[0_0_2px_black]"
					style={{ left: `${100 - time}%` }}
				/>
			)}
			{pace && (
				<span
					data-pace-forecast=""
					className={cn(
						"absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rotate-45 border border-surface-1 bg-amber-300",
						compact ? "size-1.5" : "size-2.5",
					)}
					style={{
						left: `${pace.expectedUsedPercent}%`,
					}}
				/>
			)}
		</span>
	);
}

export function UsageWindow({
	sample,
	label,
	week = false,
	now,
	unknown = "—",
}: {
	sample: DeviceAccountUsage;
	label: string;
	week?: boolean;
	now: number;
	unknown?: string;
}) {
	const reading = windowReading(sample, week, now);
	const { metric, used, remaining, remainingTime, countdown, pace, forecast, warning, stale, expired } = reading;
	const [expanded, setExpanded] = useState(false);
	const reset = Date.parse(metric?.resetsAtIso ?? "");
	const details = (
		<div className="space-y-1 text-left text-xs tabular-nums">
			<strong>
				{label} · 额度余 {remaining} · 时间余 {remainingTime}
			</strong>
			{Number.isFinite(reset) && (
				<div>
					{label} 重置 <time dateTime={new Date(reset).toISOString()}>{new Date(reset).toLocaleString()}</time>
				</div>
			)}
			{sample.sampledAtEpochMs != null && Number.isFinite(new Date(sample.sampledAtEpochMs).getTime()) && (
				<div>
					采样{" "}
					<time dateTime={new Date(sample.sampledAtEpochMs).toISOString()}>
						{new Date(sample.sampledAtEpochMs).toLocaleString()}
					</time>
				</div>
			)}
			{pace ? (
				<>
					<div>近期速率 {pace.percentPerHour.toFixed(2)} 个百分点/小时</div>
					<div className="text-amber-200">{forecast}</div>
					<div>{warning ?? "预计可用至重置"}</div>
				</>
			) : (
				<div>
					{stale
						? "旧读数，等待刷新"
						: reading.time == null || !sample.accountFingerprint
							? "暂无预测"
							: "等待有效样本"}
				</div>
			)}
		</div>
	);
	const summary = (
		<>
			<span className="flex flex-wrap items-baseline justify-between gap-x-1">
				<span className="font-medium text-text-primary">
					{label} {used === null ? unknown : `${metric?.isPrecise ? used.toFixed(1) : Math.round(used)}%`}
					{used !== null && " 已用"}
				</span>
				{metric && (
					<span
						className={cn(
							"inline-flex items-center gap-1",
							warning ? "text-status-orange" : "text-text-secondary",
						)}
					>
						<Clock3 size={11} />
						{expired ? "已重置 · 待采样" : `距重置 ${countdown}`}
					</span>
				)}
			</span>
			<PaceBar reading={reading} />
		</>
	);
	return (
		<div className="min-w-0 text-xs tabular-nums" data-window={week ? "week" : "short"}>
			{metric ? (
				<Tooltip content={details} contentClassName={expanded ? "hidden" : undefined}>
					<button
						type="button"
						className="block min-h-11 w-full rounded px-2 text-left hover:bg-surface-3/30 focus-visible:outline-accent"
						aria-expanded={expanded}
						onClick={() => setExpanded(!expanded)}
						onKeyDown={(e) => {
							if (e.key === "Escape" && expanded) {
								e.stopPropagation();
								setExpanded(false);
							}
						}}
					>
						{summary}
					</button>
				</Tooltip>
			) : (
				<div className="px-2 pt-1.5 text-text-tertiary">{summary}</div>
			)}
			{expanded && metric && <div className="rounded bg-surface-3 p-2 text-text-secondary">{details}</div>}
		</div>
	);
}
