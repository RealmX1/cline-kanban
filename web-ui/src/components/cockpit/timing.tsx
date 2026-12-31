import type { CockpitRow } from "@runtime-contract";

const absolute = new Intl.DateTimeFormat("zh-CN", {
	dateStyle: "short",
	timeStyle: "medium",
	hour12: false,
});
export const reasons = { due: "暂缓到期", resume: "手动恢复", reopen: "重新打开" };
export const purposes = { preference: "偏好", decision: "一般决定", authorization: "需授权" };

export function Purpose({ row }: { row: CockpitRow }) {
	if (row.source !== "ask" || !row.questionPurpose) return null;
	return (
		<span className={row.questionPurpose === "authorization" ? "font-medium text-status-orange" : undefined}>
			{purposes[row.questionPurpose]} ·{" "}
		</span>
	);
}

function relative(delta: number) {
	const minutes = Math.floor(delta / 60000);
	if (minutes < 1) return "刚刚";
	if (minutes < 60) return `${minutes} 分钟前`;
	if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
	return `${Math.floor(minutes / 1440)} 天前`;
}

export function Moment({ at, now }: { at?: number | null; now?: number }) {
	if (at == null || !Number.isFinite(new Date(at).getTime())) return <>未知</>;
	const text = absolute.format(at);
	return (
		<time dateTime={new Date(at).toISOString()} title={`${text} ${absolute.resolvedOptions().timeZone}`}>
			{now == null || at > now ? text : relative(now - at)}
		</time>
	);
}

export function PendingTime({ row, now }: { row: CockpitRow; now?: number }) {
	const back = row.pendingReturn;
	const at = row.askedAt ?? row.detectedAt ?? row.eventAt;
	const label =
		row.askedAt != null ? "提问" : row.detectedAt != null ? "本次发现" : row.eventAt != null ? "事件" : "时间";
	return (
		<span className="flex flex-wrap gap-x-2 text-xs text-text-secondary tabular-nums">
			<span>
				{label} <Moment at={at} now={now} />
			</span>
			{back && (
				<span>
					{reasons[back.reason]} <Moment at={back.at} now={now} />
				</span>
			)}
		</span>
	);
}
