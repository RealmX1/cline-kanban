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

export function AntigravityUsageDetails({ account }: { account: DeviceAccountUsage }) {
	return <span>{statuses[account.antigravityStatus ?? "unknown"]}</span>;
}
