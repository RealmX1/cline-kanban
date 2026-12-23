const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;
const units = [
	[MINUTE_MS, "m"],
	[HOUR_MS, "h"],
	[DAY_MS, "d"],
	[WEEK_MS, "w"],
	[YEAR_MS, "y"],
] as const;

/**
 * 把「自某个 epoch 毫秒时间点到 now 经过的时长」格式化成最紧凑的单字符单位读数，
 * 用于任务卡片头部的微型时长药丸（空间极小，容不下 Intl.RelativeTimeFormat 的「5 minutes ago」）。
 *
 * 返回："now"（<1 分钟）/ "5m" / "3h" / "2d" / "4w" / "1y"。
 * 未来时间戳（now 早于 from，可能因时钟漂移）夹到 0，按 "now" 处理。
 */
export function formatCompactElapsedSince(fromEpochMs: number, nowEpochMs: number, fractionDigits: 0 | 1 = 0): string {
	const elapsedMs = Math.max(0, nowEpochMs - fromEpochMs);
	if (elapsedMs < MINUTE_MS) {
		return "now";
	}
	for (const [index, [unit, suffix]] of units.entries()) {
		const nextUnit = units[index + 1]?.[0];
		if (nextUnit && elapsedMs >= nextUnit) continue;
		if (!fractionDigits) return `${Math.floor(elapsedMs / unit)}${suffix}`;
		const tenths = Math.round((elapsedMs * 10) / unit);
		if (nextUnit && tenths * unit >= nextUnit * 10) continue;
		return `${(tenths / 10).toFixed(1)}${suffix}`;
	}
	return "now";
}
