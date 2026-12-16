import type {
	ClaudeAccountUsageReading,
	ClaudeAccountUsageSampleRecord,
	ClaudeSessionWeeklyShare,
} from "../core/claude-account-usage-monitor-contract";
import {
	compareUsageAccounts,
	parseIsoEpochMs,
	RESET_TIMESTAMP_JITTER_TOLERANCE_MS,
	SEVEN_DAYS_MS,
} from "./usage-delta-anomaly-evaluator";

const FIVE_HOURS_MS = 5 * 60 * 60 * 1_000;

/** 两个窗口的分母不同。仅用 5h 重置时刻定界，所有差值均来自全模型周读数。 */
export function calculateSessionWeeklyShare(
	latest: ClaudeAccountUsageReading,
	listSamplesSinceWithPredecessor: (startEpochMs: number) => ClaudeAccountUsageSampleRecord[],
): ClaudeSessionWeeklyShare {
	const sessionReset = parseIsoEpochMs(latest.fiveHour?.resetsAtIso ?? null);
	const week = latest.sevenDay;
	const weekReset = parseIsoEpochMs(week?.resetsAtIso ?? null);
	if (!week || sessionReset === null || weekReset === null) {
		return { kind: "unavailable", reason: "unknown_window" };
	}
	const weekStart = weekReset - SEVEN_DAYS_MS;
	const start = Math.max(sessionReset - FIVE_HOURS_MS, weekStart);
	if (start < 0 || start > latest.fetchedAtEpochMs || latest.fetchedAtEpochMs >= Math.min(sessionReset, weekReset)) {
		return { kind: "unavailable", reason: "unknown_window" };
	}
	if (!latest.accountUuid && !latest.emailAddress?.trim()) return { kind: "unavailable", reason: "unknown_account" };

	const used = week.utilizationPercent;
	let account = latest;
	let after = { metric: week, at: latest.fetchedAtEpochMs };
	let preciseAfter = after;
	let before = null;
	let lowestObserved = used;
	// 采样落盘可能晚于缓存读数。倒序按真实读数时刻找起点两侧，且不跨越重新登录的基线。
	for (const { reading, classification } of listSamplesSinceWithPredecessor(start)) {
		const at = reading.fetchedAtEpochMs;
		if (at < weekStart) break;
		if (at > latest.fetchedAtEpochMs) continue;
		const metric = reading.sevenDay;
		const reset = parseIsoEpochMs(metric?.resetsAtIso ?? null);
		// 重置时间有秒级抖动，旧周末条样本可能稍晚于推算出的新周起点。
		if (
			reset !== null &&
			Math.abs(reset - weekStart) <= RESET_TIMESTAMP_JITTER_TOLERANCE_MS &&
			at <= weekStart + RESET_TIMESTAMP_JITTER_TOLERANCE_MS
		) {
			break;
		}
		const identity = compareUsageAccounts(account, reading);
		if (identity === "different" || (at >= start && classification === "account_switched")) {
			return { kind: "unavailable", reason: "account_changed" };
		}
		if (identity === "unknown") break;
		if (!account.accountUuid && reading.accountUuid) account = reading;
		// PTY 兜底可能只有人类可读的时间。这类历史点不作为端点，也不跨越登录基线。
		if (!metric || reset === null) {
			if (classification === "initial_baseline" || at < start) break;
			continue;
		}
		if (Math.abs(reset - weekReset) > RESET_TIMESTAMP_JITTER_TOLERANCE_MS) {
			if (at < start) break;
			return { kind: "unavailable", reason: "unknown_window" };
		}
		// 当前读数是两个占比的依据。较早的精确用量若已高于它，当前读数无法给出可信上界。
		if (
			metric.utilizationPercent - lowestObserved >= 1 ||
			(metric.isPrecise && metric.utilizationPercent > preciseAfter.metric.utilizationPercent)
		) {
			return { kind: "unavailable", reason: "usage_decreased" };
		}
		lowestObserved = Math.min(lowestObserved, metric.utilizationPercent);
		// 取整倒挂时舍弃粗读数。若它在起点之后，退到最近的精确后界（至少有最新读数）。
		if (metric.utilizationPercent > after.metric.utilizationPercent) {
			if (!metric.isPrecise) {
				if (at <= start || classification === "initial_baseline") break;
				continue;
			}
			after = preciseAfter;
		}
		if (at >= start) {
			after = { metric, at };
			if (metric.isPrecise) preciseAfter = after;
		}
		if (at <= start) before = metric;
		if (before || classification === "initial_baseline") break;
	}

	// 新周在此 Session 内开始时，本周全部用量都落在交集内。
	const fromZero = start === weekStart || used === 0;
	if (!fromZero && !before && after.at === latest.fetchedAtEpochMs) {
		return { kind: "unavailable", reason: "missing_history" };
	}
	const min = fromZero ? used : used - after.metric.utilizationPercent;
	const max = fromZero ? used : before ? used - before.utilizationPercent : null;
	return {
		kind: max === null ? "lower_bound" : min === max ? "point" : "range",
		startEpochMs: fromZero || before ? start : after.at,
		isPrecise: week.isPrecise && (fromZero || (after.metric.isPrecise && (before?.isPrecise ?? true))),
		ofLimitPercent: { min, max },
		ofUsedPercent: used === 0 ? null : { min: (min / used) * 100, max: max === null ? null : (max / used) * 100 },
	};
}
