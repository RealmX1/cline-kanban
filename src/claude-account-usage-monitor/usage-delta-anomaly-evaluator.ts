import type {
	ClaudeAccountUsageBreakdownDelta,
	ClaudeAccountUsageDimensionDelta,
	ClaudeAccountUsageReading,
	ClaudeAccountUsageSampleClassification,
	ClaudeAccountUsageWindowMetric,
	LocalClaudeActivityEvidence,
} from "../core/claude-account-usage-monitor-contract";

import type { PeerClaudeActivityRequest, PeerClaudeActivityResult } from "../core/device-account-usage-contract";
import { claudeAccountFingerprint } from "./peer-activity";
export interface EvaluateClaudeUsageDeltaInput {
	previousReading: ClaudeAccountUsageReading | null;
	currentReading: ClaudeAccountUsageReading;
	localActivity: LocalClaudeActivityEvidence | null;
	minimumAlertDeltaPercent: number;
	lastLocalClaudeActivityAtEpochMs: number | null;
}

export interface EvaluateClaudeUsageDeltaResult {
	resetStarts?: Map<string, number>;
	classification: ClaudeAccountUsageSampleClassification;
	dimensionDeltas: ClaudeAccountUsageDimensionDelta[];
	significantPositiveDeltas: ClaudeAccountUsageDimensionDelta[];
	breakdownDeltas: ClaudeAccountUsageBreakdownDelta[];
	anyMetricDecreased: boolean;
	hasNewlyAppearedMetric: boolean;
	summaryText: string;
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;
// 服务端 resets_at 在相邻刷新间可能有数秒抖动；超过 5 分钟才视为进入新窗口。
const RESET_TIMESTAMP_JITTER_TOLERANCE_MS = 5 * 60 * 1_000;

function roundToTenth(value: number): number {
	return Math.round(value * 10) / 10;
}

function parseIsoEpochMs(iso: string | null): number | null {
	if (!iso) {
		return null;
	}
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u.test(iso.trim())) {
		return null;
	}
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : null;
}

function didWindowReset(previousResetIso: string | null, currentResetIso: string | null): boolean {
	const previousMs = parseIsoEpochMs(previousResetIso);
	const currentMs = parseIsoEpochMs(currentResetIso);
	if (previousMs === null || currentMs === null) {
		return false;
	}
	return Math.abs(currentMs - previousMs) > RESET_TIMESTAMP_JITTER_TOLERANCE_MS;
}

function formatPercent(value: number): string {
	return `${roundToTenth(value).toFixed(1)}%`;
}

function formatCurrencyMinor(
	amountMinor: number,
	currency: string | null | undefined,
	exponent: number | null | undefined,
): string {
	const exp = exponent ?? 2;
	const major = amountMinor / 10 ** exp;
	const prefix = currency === "USD" || !currency ? "$" : `${currency} `;
	return `${prefix}${major.toFixed(exp)}`;
}

function formatDimensionDeltaText(delta: ClaudeAccountUsageDimensionDelta): string {
	if (delta.unit === "currency_minor") {
		const before = formatCurrencyMinor(delta.beforeValue, delta.currency, delta.exponent);
		const after = formatCurrencyMinor(delta.afterValue, delta.currency, delta.exponent);
		const diff = formatCurrencyMinor(Math.abs(delta.deltaValue), delta.currency, delta.exponent);
		const sign = delta.deltaValue >= 0 ? "+" : "-";
		return `${delta.dimensionLabel}: ${before} → ${after} (${sign}${diff})`;
	}
	const sign = delta.deltaValue >= 0 ? "+" : "";
	const resetSuffix = delta.windowResetDetected ? " [新周期]" : "";
	return `${delta.dimensionLabel}: ${formatPercent(delta.beforeValue)} → ${formatPercent(delta.afterValue)} (${sign}${formatPercent(delta.deltaValue)})${resetSuffix}`;
}

export function evaluateClaudeUsageDelta(input: EvaluateClaudeUsageDeltaInput): EvaluateClaudeUsageDeltaResult {
	const {
		previousReading,
		currentReading,
		localActivity,
		minimumAlertDeltaPercent,
		lastLocalClaudeActivityAtEpochMs,
	} = input;

	if (!previousReading) {
		return {
			classification: "initial_baseline",
			dimensionDeltas: [],
			significantPositiveDeltas: [],
			breakdownDeltas: [],
			anyMetricDecreased: false,
			hasNewlyAppearedMetric: false,
			summaryText: "已建立初始用量基线",
		};
	}

	if (
		previousReading.accountUuid &&
		currentReading.accountUuid &&
		previousReading.accountUuid !== currentReading.accountUuid
	) {
		return {
			classification: "account_switched",
			dimensionDeltas: [],
			significantPositiveDeltas: [],
			breakdownDeltas: [],
			anyMetricDecreased: false,
			hasNewlyAppearedMetric: false,
			summaryText: "检测到登录账号切换，已重置基线",
		};
	}

	const dimensionDeltas: ClaudeAccountUsageDimensionDelta[] = [];
	const significantPositiveDeltas: ClaudeAccountUsageDimensionDelta[] = [];
	const resetStarts = new Map<string, number>();
	const unexplainedPostResetDeltas: ClaudeAccountUsageDimensionDelta[] = [];
	let anyWindowReset = false;
	let anyMetricDecreased = false;
	let hasNewlyAppearedMetric = false;

	const evaluateWindowDimension = (
		dimensionKey: string,
		dimensionLabel: string,
		previousMetric: ClaudeAccountUsageWindowMetric | null,
		currentMetric: ClaudeAccountUsageWindowMetric | null,
		windowDurationMs: number,
	): void => {
		if (!currentMetric) {
			return;
		}
		const bothPrecise = currentMetric.isPrecise && (previousMetric?.isPrecise ?? true);
		const effectiveThreshold = bothPrecise ? minimumAlertDeltaPercent : Math.max(1, minimumAlertDeltaPercent);

		if (previousMetric && didWindowReset(previousMetric.resetsAtIso, currentMetric.resetsAtIso)) {
			anyWindowReset = true;
			const currentResetMs = parseIsoEpochMs(currentMetric.resetsAtIso);
			const estimatedNewWindowStartMs = currentResetMs !== null ? currentResetMs - windowDurationMs : null;
			if (estimatedNewWindowStartMs !== null) resetStarts.set(dimensionKey, estimatedNewWindowStartMs);
			const newCycleDelta = roundToTenth(currentMetric.utilizationPercent);
			const record: ClaudeAccountUsageDimensionDelta = {
				dimensionKey,
				dimensionLabel,
				unit: "percent",
				beforeValue: 0,
				afterValue: currentMetric.utilizationPercent,
				deltaValue: newCycleDelta,
				windowResetDetected: true,
			};
			if (newCycleDelta > 0) {
				dimensionDeltas.push(record);
				if (newCycleDelta >= effectiveThreshold) {
					const noLocalActivitySinceNewWindow =
						estimatedNewWindowStartMs !== null &&
						(lastLocalClaudeActivityAtEpochMs === null ||
							lastLocalClaudeActivityAtEpochMs < estimatedNewWindowStartMs ||
							lastLocalClaudeActivityAtEpochMs > currentReading.fetchedAtEpochMs ||
							(localActivity !== null && lastLocalClaudeActivityAtEpochMs > localActivity.windowEndEpochMs));
					if (noLocalActivitySinceNewWindow) {
						significantPositiveDeltas.push(record);
						unexplainedPostResetDeltas.push(record);
					} else if (!localActivity?.hasLocalClaudeActivity) {
						significantPositiveDeltas.push(record);
					}
				}
			}
			return;
		}

		if (!previousMetric) {
			hasNewlyAppearedMetric = true;
			return;
		}

		const deltaValue = roundToTenth(currentMetric.utilizationPercent - previousMetric.utilizationPercent);
		if (deltaValue === 0) {
			return;
		}
		if (deltaValue < 0) {
			anyMetricDecreased = true;
		}
		const record: ClaudeAccountUsageDimensionDelta = {
			dimensionKey,
			dimensionLabel,
			unit: "percent",
			beforeValue: previousMetric.utilizationPercent,
			afterValue: currentMetric.utilizationPercent,
			deltaValue,
			windowResetDetected: false,
		};
		dimensionDeltas.push(record);
		if (deltaValue >= effectiveThreshold) {
			significantPositiveDeltas.push(record);
		}
	};

	evaluateWindowDimension("five_hour", "5h 窗口", previousReading.fiveHour, currentReading.fiveHour, FIVE_HOURS_MS);
	evaluateWindowDimension("seven_day", "7d 窗口", previousReading.sevenDay, currentReading.sevenDay, SEVEN_DAYS_MS);

	const previousScopedByKey = new Map(previousReading.scopedWeeklyLimits.map((item) => [item.scopeKey, item]));
	for (const currentScoped of currentReading.scopedWeeklyLimits) {
		const previousScoped = previousScopedByKey.get(currentScoped.scopeKey) ?? null;
		evaluateWindowDimension(
			`scoped:${currentScoped.scopeKey}`,
			`7d (${currentScoped.scopeLabel})`,
			previousScoped
				? {
						utilizationPercent: previousScoped.utilizationPercent,
						isPrecise: previousScoped.isPrecise,
						resetsAtIso: previousScoped.resetsAtIso,
					}
				: null,
			{
				utilizationPercent: currentScoped.utilizationPercent,
				isPrecise: currentScoped.isPrecise,
				resetsAtIso: currentScoped.resetsAtIso,
			},
			SEVEN_DAYS_MS,
		);
	}

	if (currentReading.extraUsageSpend?.enabled) {
		if (previousReading.extraUsageSpend === null) {
			// 上一条样本缺失 Extra Usage 字段（例如屏幕兜底未读到）时，不把历史累计账单当成新增扣费，只建立基线。
			hasNewlyAppearedMetric = true;
		} else {
			const previousSpendMinor = previousReading.extraUsageSpend.enabled
				? previousReading.extraUsageSpend.usedAmountMinor
				: 0;
			const spendDelta = currentReading.extraUsageSpend.usedAmountMinor - previousSpendMinor;
			if (spendDelta !== 0) {
				if (spendDelta < 0) {
					anyMetricDecreased = true;
				}
				const record: ClaudeAccountUsageDimensionDelta = {
					dimensionKey: "extra_usage_spend",
					dimensionLabel: "Extra Usage",
					unit: "currency_minor",
					beforeValue: previousSpendMinor,
					afterValue: currentReading.extraUsageSpend.usedAmountMinor,
					deltaValue: spendDelta,
					windowResetDetected: spendDelta < 0,
					currency: currentReading.extraUsageSpend.currency,
					exponent: currentReading.extraUsageSpend.exponent,
				};
				dimensionDeltas.push(record);
				if (spendDelta > 0) {
					significantPositiveDeltas.push(record);
				}
			}
		}
	}

	const previousBreakdownByKey = new Map(previousReading.sevenDayBreakdown.map((row) => [row.key, row]));
	const breakdownDeltas: ClaudeAccountUsageBreakdownDelta[] = [];
	for (const row of currentReading.sevenDayBreakdown) {
		const prevRow = previousBreakdownByKey.get(row.key);
		const beforePercentOfLimit = prevRow?.percentOfLimit ?? 0;
		const deltaPercentOfLimit = roundToTenth(row.percentOfLimit - beforePercentOfLimit);
		if (deltaPercentOfLimit !== 0) {
			breakdownDeltas.push({
				key: row.key,
				displayName: row.displayName,
				beforePercentOfLimit,
				afterPercentOfLimit: row.percentOfLimit,
				deltaPercentOfLimit,
			});
		}
	}

	// 新周期开启后若本机从未有 Claude 活动，上一周期宽限期内的旧活动不得掩盖新周期的非预期增长；
	// 若全窗口本来就无本机活动，则一并保留本轮所有显著增长维度（避免丢失 7d / Extra Usage 证据）。
	if (unexplainedPostResetDeltas.length > 0) {
		const reportedDeltas = localActivity?.hasLocalClaudeActivity
			? unexplainedPostResetDeltas
			: significantPositiveDeltas;
		const deltaSummary = reportedDeltas.map(formatDimensionDeltaText).join("；");
		return {
			classification: "unexplained_increase",
			dimensionDeltas,
			significantPositiveDeltas: reportedDeltas,
			resetStarts,
			breakdownDeltas,
			anyMetricDecreased,
			hasNewlyAppearedMetric,
			summaryText: `无本机 Claude 任务但用量增长：${deltaSummary}`,
		};
	}

	if (significantPositiveDeltas.length > 0) {
		const deltaSummary = significantPositiveDeltas.map(formatDimensionDeltaText).join("；");
		if (localActivity?.hasLocalClaudeActivity) {
			return {
				classification: "explained_local_activity",
				dimensionDeltas,
				significantPositiveDeltas,
				breakdownDeltas,
				anyMetricDecreased,
				hasNewlyAppearedMetric,
				summaryText: `本机 Claude 活动已解释增长：${deltaSummary}`,
			};
		}
		return {
			classification: "unexplained_increase",
			dimensionDeltas,
			resetStarts,
			significantPositiveDeltas,
			breakdownDeltas,
			anyMetricDecreased,
			hasNewlyAppearedMetric,
			summaryText: `无本机 Claude 任务但用量增长：${deltaSummary}`,
		};
	}

	if (anyWindowReset) {
		return {
			classification: "window_reset",
			dimensionDeltas,
			significantPositiveDeltas: [],
			breakdownDeltas,
			anyMetricDecreased,
			hasNewlyAppearedMetric,
			summaryText: "配额统计周期已重置",
		};
	}

	return {
		classification: "no_increase",
		dimensionDeltas,
		significantPositiveDeltas: [],
		breakdownDeltas,
		anyMetricDecreased,
		hasNewlyAppearedMetric,
		summaryText: "用量无显著增长",
	};
}

export async function reconcilePeerActivity(input: {
	evaluation: EvaluateClaudeUsageDeltaResult;
	previousReading: ClaudeAccountUsageReading | null;
	currentReading: ClaudeAccountUsageReading;
	localActivity: LocalClaudeActivityEvidence;
	check: (request: PeerClaudeActivityRequest) => Promise<PeerClaudeActivityResult>;
}): Promise<EvaluateClaudeUsageDeltaResult> {
	const { evaluation, previousReading, currentReading, localActivity } = input;
	if (evaluation.classification !== "unexplained_increase") return evaluation;
	const accountFingerprint = claudeAccountFingerprint(currentReading.accountUuid);
	const windowEnd = localActivity.windowEndEpochMs;
	const lowerBound = Math.max(
		0,
		windowEnd - 2 * 60 * 60_000,
		localActivity.windowStartEpochMs - localActivity.graceWindowMs,
	);
	const deltas = evaluation.significantPositiveDeltas;
	const starts = deltas.map((delta) =>
		delta.windowResetDetected
			? Math.max(lowerBound, evaluation.resetStarts?.get(delta.dimensionKey) ?? Number.POSITIVE_INFINITY)
			: lowerBound,
	);
	const windowStarts = [...new Set(starts.filter((start) => start <= windowEnd))];
	let results: PeerClaudeActivityResult = [];
	if (
		accountFingerprint &&
		accountFingerprint === claudeAccountFingerprint(previousReading?.accountUuid) &&
		windowStarts.length > 0 &&
		windowStarts.length <= 64
	) {
		results = await input.check({ accountFingerprint, windowEnd, windowStarts }).catch(() => []);
	}
	const evidence = starts.map((start) => results[windowStarts.indexOf(start)] ?? "unknown");
	if (evidence.every((value) => value === "idle")) return evaluation;
	const remaining = deltas.filter((_, i) => evidence[i] !== "active");
	const prefix = evidence.includes("unknown") ? "用量增长待核实" : "同账号设备未解释的增长";
	if (!remaining.length)
		return { ...evaluation, classification: "explained_peer_activity", summaryText: "同账号设备活动已解释增长" };
	return {
		...evaluation,
		significantPositiveDeltas: remaining,
		summaryText: `${prefix}：${remaining.map(formatDimensionDeltaText).join("；")}`,
	};
}
