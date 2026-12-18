import type { DeviceAccountUsage } from "@/runtime/types";

const statuses = {
	sampling: "正在采样",
	signed_in: "已登录",
	signed_out: "未登录",
	unknown: "登录状态未知",
	cli_unavailable: "未找到 agy",
	rate_limited: "采集限流",
	unavailable: "读取失败",
};

function timestamp(value: number | string | null | undefined) {
	if (value == null) return null;
	const date = new Date(value);
	if (!Number.isFinite(date.getTime())) return null;
	return (
		<time dateTime={date.toISOString()} title={date.toLocaleString()}>
			{date.toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
		</time>
	);
}

export function AntigravityUsageDetails({ account }: { account: DeviceAccountUsage }) {
	const sampled = timestamp(account.sampledAtEpochMs);
	const shortReset = timestamp(account.fiveHour?.resetsAtIso);
	const weekReset = timestamp(account.sevenDay?.resetsAtIso);
	return (
		<>
			<span>{statuses[account.antigravityStatus ?? "unknown"]}</span>
			{sampled && <span>采样 {sampled}</span>}
			{(shortReset || weekReset) && (
				<div className="flex w-full flex-wrap gap-x-2 tabular-nums">
					{shortReset && <span>5h 重置 {shortReset}</span>}
					{weekReset && <span>周重置 {weekReset}</span>}
				</div>
			)}
		</>
	);
}
