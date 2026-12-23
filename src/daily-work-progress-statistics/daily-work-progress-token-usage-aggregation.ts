import type {
	RuntimeDailyWorkProgressTokenUsageBreakdown,
	RuntimeDailyWorkProgressTokenUsagePeerEntry,
	RuntimeDailyWorkProgressTokenUsagePeerStatus,
	RuntimeDailyWorkProgressTokenUsageProviderBreakdown,
	RuntimeDailyWorkProgressTokenUsageSummary,
} from "../core/api-contract";
import { shiftDailyWorkProgressCalendarDate } from "../core/daily-work-progress-work-day";
import { readDailyWorkProgressTokenUsageFirstSeriesDate } from "./daily-work-progress-token-usage-projection";

// 跨机 token 用量聚合纯函数：
// - 只累加原始桶（today / todayByProvider / recentMinuteBuckets / dailySeries）；
// - 派生指标（coverageStartDateKey / sevenDayAverage / unpricedModelIds / coverage）一律在合并结果上重算；
// - 严禁夹带任何订阅剩余配额、刷新倒计时或账号标识（遵循 Quota-Blind 隔离）。

const UNPRICED_MODEL_WARNING_PREFIX = "部分模型或档位不在价目快照中，未计入等效费用：";
const BACKFILL_WARNING_TEXT = "正在回填历史 token 用量，近期数值可能还会增加";
const ROLLING_WINDOW_DURATION_MS = 24 * 3_600_000;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

export interface DailyWorkProgressTokenUsagePeerContribution {
	persistentKanbanInstanceId: string;
	displayName: string;
	status: RuntimeDailyWorkProgressTokenUsagePeerStatus;
	capturedAtEpochMs: number | null;
	reason: string | null;
	/** 参与累加的摘要（live 或 cached_offline 时存在；unavailable / unsupported / disabled 为 null）。 */
	summary: RuntimeDailyWorkProgressTokenUsageSummary | null;
	/**
	 * cached_offline 跨工作日时的保护开关：
	 * 快照来自更早的工作日（dateKey < 聚合请求 dateKey）时置 false，仅并入历史 dailySeries 与 24h 滚动窗口，
	 * 不把昨日的 today 错当成今日用量。
	 */
	includeTodayBreakdown?: boolean;
}

export interface AggregateDailyWorkProgressTokenUsageInput {
	localSummary: RuntimeDailyWorkProgressTokenUsageSummary;
	localInstanceDisplayName: string;
	scope: "all_devices" | "local_only";
	peerContributions: readonly DailyWorkProgressTokenUsagePeerContribution[];
	nowEpochMs: number;
}

function createEmptyBreakdown(): RuntimeDailyWorkProgressTokenUsageBreakdown {
	return {
		inputTokens: 0,
		cacheWriteInputTokens: 0,
		cacheReadInputTokens: 0,
		outputTokens: 0,
		reasoningOutputTokens: 0,
		totalTokens: 0,
		requestCount: 0,
		estimatedCostUsd: 0,
		unpricedTokens: 0,
	};
}

function addBreakdown(
	target: RuntimeDailyWorkProgressTokenUsageBreakdown,
	source: RuntimeDailyWorkProgressTokenUsageBreakdown,
): void {
	target.inputTokens += source.inputTokens;
	target.cacheWriteInputTokens += source.cacheWriteInputTokens;
	target.cacheReadInputTokens += source.cacheReadInputTokens;
	target.outputTokens += source.outputTokens;
	target.reasoningOutputTokens += source.reasoningOutputTokens;
	target.totalTokens += source.totalTokens;
	target.requestCount += source.requestCount;
	target.estimatedCostUsd += source.estimatedCostUsd;
	target.unpricedTokens += source.unpricedTokens;
}

function addProviderBreakdown(
	providers: Map<string, RuntimeDailyWorkProgressTokenUsageProviderBreakdown>,
	source: RuntimeDailyWorkProgressTokenUsageProviderBreakdown,
): void {
	const key = JSON.stringify([source.providerId, source.planLabel]);
	let target = providers.get(key);
	if (!target) {
		target = {
			...createEmptyBreakdown(),
			providerId: source.providerId,
			providerDisplayName: source.providerDisplayName,
			planLabel: source.planLabel,
		};
		providers.set(key, target);
	} else if (target.providerDisplayName === target.providerId && source.providerDisplayName !== source.providerId) {
		target.providerDisplayName = source.providerDisplayName;
	}
	addBreakdown(target, source);
}

function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

export function aggregateDailyWorkProgressTokenUsageSummaries(
	input: AggregateDailyWorkProgressTokenUsageInput,
): RuntimeDailyWorkProgressTokenUsageSummary {
	const { localSummary, localInstanceDisplayName, scope, peerContributions, nowEpochMs } = input;
	const peerEntries: RuntimeDailyWorkProgressTokenUsagePeerEntry[] = peerContributions.map((contribution) => ({
		persistentKanbanInstanceId: contribution.persistentKanbanInstanceId,
		displayName: contribution.displayName,
		status: contribution.status,
		capturedAtEpochMs: contribution.capturedAtEpochMs,
		priceSnapshotAsOfDate: contribution.summary?.priceSnapshot.asOfDate ?? null,
		reason: contribution.reason,
	}));

	if (scope === "local_only") {
		return {
			...localSummary,
			generatedAtEpochMs: nowEpochMs,
			peerAggregation: {
				scope: "local_only",
				localInstanceDisplayName,
				localStatus: localSummary.status,
				peers: peerEntries,
			},
		};
	}

	const contributingPeers = peerContributions.filter(
		(
			contribution,
		): contribution is DailyWorkProgressTokenUsagePeerContribution & {
			summary: RuntimeDailyWorkProgressTokenUsageSummary;
		} => contribution.summary !== null && contribution.summary.status === "ready",
	);

	const localReady = localSummary.status === "ready";
	if (!localReady && contributingPeers.length === 0) {
		return {
			...localSummary,
			generatedAtEpochMs: nowEpochMs,
			peerAggregation: {
				scope: "all_devices",
				localInstanceDisplayName,
				localStatus: localSummary.status,
				peers: peerEntries,
			},
		};
	}

	const dateKey = localSummary.dateKey;
	const firstSeriesDate = readDailyWorkProgressTokenUsageFirstSeriesDate(dateKey);
	const today = createEmptyBreakdown();
	const todayByProvider = new Map<string, RuntimeDailyWorkProgressTokenUsageProviderBreakdown>();
	const minuteBuckets = new Map<string, RuntimeDailyWorkProgressTokenUsageSummary["recentMinuteBuckets"][number]>();
	const days = new Map<
		string,
		{ totalTokens: number; inputOutputTokens: number; estimatedCostUsd: number; unpricedTokens: number }
	>();
	const unpricedModelIds = new Set<string>();
	const priceSourcesByProviderId = new Map<string, { providerId: string; displayName: string; sourceUrl: string }>();
	for (const source of localSummary.priceSnapshot.sources) {
		priceSourcesByProviderId.set(source.providerId, source);
	}

	const windowStartEpochMs = nowEpochMs - ROLLING_WINDOW_DURATION_MS - CLOCK_SKEW_TOLERANCE_MS;
	const windowEndEpochMs = nowEpochMs + CLOCK_SKEW_TOLERANCE_MS;
	const coverageStartDates: string[] = [];

	const mergeSourceSummary = (summary: RuntimeDailyWorkProgressTokenUsageSummary, includeToday: boolean) => {
		if (includeToday) {
			addBreakdown(today, summary.today);
			for (const provider of summary.todayByProvider) {
				addProviderBreakdown(todayByProvider, provider);
			}
		}
		for (const bucket of summary.recentMinuteBuckets) {
			if (bucket.minuteStartEpochMs < windowStartEpochMs || bucket.minuteStartEpochMs > windowEndEpochMs) continue;
			const key = JSON.stringify([bucket.minuteStartEpochMs, bucket.providerId, bucket.planLabel]);
			let target = minuteBuckets.get(key);
			if (!target) {
				target = {
					...createEmptyBreakdown(),
					minuteStartEpochMs: bucket.minuteStartEpochMs,
					providerId: bucket.providerId,
					planLabel: bucket.planLabel,
				};
				minuteBuckets.set(key, target);
			}
			addBreakdown(target, bucket);
		}
		for (const day of summary.dailySeries) {
			if (day.dateKey < firstSeriesDate || day.dateKey > dateKey) continue;
			if (!includeToday && day.dateKey === dateKey) continue;
			const target = days.get(day.dateKey) ?? {
				totalTokens: 0,
				inputOutputTokens: 0,
				estimatedCostUsd: 0,
				unpricedTokens: 0,
			};
			target.totalTokens += day.totalTokens;
			target.inputOutputTokens += day.inputOutputTokens;
			target.estimatedCostUsd += day.estimatedCostUsd;
			target.unpricedTokens += day.unpricedTokens;
			days.set(day.dateKey, target);
		}
		for (const modelId of summary.unpricedModelIds) {
			unpricedModelIds.add(modelId);
		}
		for (const source of summary.priceSnapshot.sources) {
			if (!priceSourcesByProviderId.has(source.providerId)) {
				priceSourcesByProviderId.set(source.providerId, source);
			}
		}
		if (summary.coverageStartDateKey !== null) {
			coverageStartDates.push(summary.coverageStartDateKey);
		}
	};

	if (localReady) {
		mergeSourceSummary(localSummary, true);
	}
	for (const peer of contributingPeers) {
		mergeSourceSummary(peer.summary, peer.includeTodayBreakdown !== false);
	}

	const coverageStartDateKey: string | null =
		coverageStartDates.length > 0
			? coverageStartDates.reduce((earliest, current) => (current < earliest ? current : earliest))
			: null;

	const sevenDayAverage =
		coverageStartDateKey !== null && coverageStartDateKey < shiftDailyWorkProgressCalendarDate(dateKey, -7)
			? Array.from({ length: 7 }, (_, index) => days.get(shiftDailyWorkProgressCalendarDate(dateKey, -index - 1)))
					.map((day) => day ?? { totalTokens: 0, estimatedCostUsd: 0 })
					.reduce(
						(sum, day) => ({
							totalTokens: sum.totalTokens + day.totalTokens / 7,
							estimatedCostUsd: sum.estimatedCostUsd + day.estimatedCostUsd / 7,
						}),
						{ totalTokens: 0, estimatedCostUsd: 0 },
					)
			: null;

	const warnings: string[] = [];
	const pushWarning = (warning: string) => {
		if (!warning || warnings.includes(warning)) return;
		warnings.push(warning);
	};

	if (!localReady && localSummary.unavailableReason) {
		pushWarning(`本机（${localInstanceDisplayName}）：${localSummary.unavailableReason}`);
	}
	let anyPeerBackfilling = false;
	for (const warning of localSummary.coverage.warnings) {
		if (warning.startsWith(UNPRICED_MODEL_WARNING_PREFIX)) continue;
		if (warning === BACKFILL_WARNING_TEXT) {
			pushWarning(warning);
			continue;
		}
		pushWarning(warning);
	}

	const mismatchedPriceDatePeers: string[] = [];
	for (const peer of peerContributions) {
		if (peer.status === "live" && peer.summary) {
			for (const warning of peer.summary.coverage.warnings) {
				if (warning.startsWith(UNPRICED_MODEL_WARNING_PREFIX)) continue;
				if (warning === BACKFILL_WARNING_TEXT) {
					anyPeerBackfilling = true;
					continue;
				}
				pushWarning(`${peer.displayName}：${warning}`);
			}
		} else if (peer.status === "cached_offline") {
			pushWarning(`设备「${peer.displayName}」当前离线，已沿用上次同步快照`);
		} else if (peer.status === "unavailable") {
			pushWarning(`设备「${peer.displayName}」当前不可达，本次未计入其用量`);
		} else if (peer.status === "unsupported") {
			pushWarning(`设备「${peer.displayName}」版本过旧，暂不支持跨机 token 汇总`);
		} else if (peer.status === "disabled") {
			pushWarning(`设备「${peer.displayName}」已关闭 token 用量统计`);
		}
		if (
			peer.summary &&
			peer.summary.status === "ready" &&
			peer.summary.priceSnapshot.asOfDate !== localSummary.priceSnapshot.asOfDate
		) {
			mismatchedPriceDatePeers.push(`${peer.displayName}（${peer.summary.priceSnapshot.asOfDate}）`);
		}
	}
	if (anyPeerBackfilling && !warnings.includes(BACKFILL_WARNING_TEXT)) {
		pushWarning("部分设备仍在回填历史 token 用量，近期数值可能还会增加");
	}
	if (mismatchedPriceDatePeers.length > 0) {
		pushWarning(`部分设备价目快照版本不同：${mismatchedPriceDatePeers.join("、")}，等效费用可能存在细微差异`);
	}
	const sortedUnpricedModelIds = [...unpricedModelIds].sort(compareStrings);
	if (sortedUnpricedModelIds.length > 0) {
		pushWarning(`${UNPRICED_MODEL_WARNING_PREFIX}${sortedUnpricedModelIds.join("、")}`);
	}

	const anyLoading =
		(localReady && localSummary.coverage.status === "loading") ||
		contributingPeers.some((peer) => peer.status === "live" && peer.summary.coverage.status === "loading");
	const anyPartial =
		!localReady ||
		localSummary.coverage.status === "partial" ||
		contributingPeers.some((peer) => peer.summary.coverage.status === "partial");
	const coverageStatus: RuntimeDailyWorkProgressTokenUsageSummary["coverage"]["status"] =
		coverageStartDateKey === null && anyLoading
			? "loading"
			: warnings.length > 0 || anyPartial
				? "partial"
				: "complete";

	return {
		status: "ready",
		unavailableReason: null,
		generatedAtEpochMs: nowEpochMs,
		dateKey: localSummary.dateKey,
		timeZone: localSummary.timeZone,
		workDayStartMinuteOfDay: localSummary.workDayStartMinuteOfDay,
		workspaceId: localSummary.workspaceId,
		today,
		todayByProvider: [...todayByProvider.values()].sort(
			(left, right) => right.estimatedCostUsd - left.estimatedCostUsd || right.totalTokens - left.totalTokens,
		),
		sevenDayAverage,
		recentMinuteBuckets: [...minuteBuckets.values()].sort(
			(left, right) =>
				left.minuteStartEpochMs - right.minuteStartEpochMs ||
				compareStrings(left.providerId, right.providerId) ||
				compareStrings(left.planLabel, right.planLabel),
		),
		dailySeries: [...days.entries()]
			.sort(([left], [right]) => compareStrings(left, right))
			.map(([entryDateKey, day]) => ({ dateKey: entryDateKey, ...day })),
		coverageStartDateKey,
		priceSnapshot: {
			asOfDate: localSummary.priceSnapshot.asOfDate,
			sources: [...priceSourcesByProviderId.values()],
		},
		unpricedModelIds: sortedUnpricedModelIds,
		coverage: {
			status: coverageStatus,
			warnings,
		},
		peerAggregation: {
			scope: "all_devices",
			localInstanceDisplayName,
			localStatus: localSummary.status,
			peers: peerEntries,
		},
	};
}
