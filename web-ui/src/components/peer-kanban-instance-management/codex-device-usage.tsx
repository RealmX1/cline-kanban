import type { DeviceAccountUsage } from "@/runtime/types";

const statuses = {
	disabled: "采集已暂停",
	no_credentials: "未检测到登录",
	unidentified: "账号未知",
	signed_in: "已登录",
};

function shortLabel(minutes: number | null | undefined) {
	if (!minutes) return "短时";
	return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes} 分钟`;
}

export function codexUsagePresentation(
	account: DeviceAccountUsage,
	shared: { name: string; account: DeviceAccountUsage }[],
) {
	// 只有主轮询设备一定有主动样本。只从本次授权清单的同号设备选一份完整读数，绝不补齐单个窗口。
	const source =
		account.codex?.status === "signed_in" && !account.fiveHour && !account.sevenDay
			? shared
					.filter(
						({ account: other }) =>
							other.codex?.status === "signed_in" &&
							other.sampledAtEpochMs != null &&
							(other.fiveHour || other.sevenDay),
					)
					.sort((a, b) => (b.account.sampledAtEpochMs ?? 0) - (a.account.sampledAtEpochMs ?? 0))[0]
			: undefined;
	const sample = source?.account ?? account;
	const label = shortLabel(sample.codex?.shortWindowMinutes);
	return {
		sourceName: source?.name,
		label,
		sample,
		details: (
			<>
				<span>{account.codex ? statuses[account.codex.status] : "账号未知"}</span>
				{source && <span className="break-all">读数来自{source.name}</span>}
			</>
		),
	};
}
