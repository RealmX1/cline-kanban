import type {
	RuntimeDailyWorkProgressRequest,
	RuntimeDailyWorkProgressTokenUsageBreakdown,
	RuntimeDailyWorkProgressTokenUsageProviderBreakdown,
	RuntimeDailyWorkProgressTokenUsageSummary,
} from "../core/api-contract";
import {
	formatDailyWorkProgressWorkDate,
	shiftDailyWorkProgressCalendarDate,
} from "../core/daily-work-progress-work-day";
import type { DailyWorkProgressTokenUsageAggregateRow } from "./daily-work-progress-token-usage-database";
import {
	DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
	estimateDailyWorkProgressTokenUsageCostUsd,
	readDailyWorkProgressTokenUsagePriceSources,
	readDailyWorkProgressTokenUsageProviderDisplayName,
} from "./daily-work-progress-token-usage-pricing";

/** 格子图覆盖 53 周；多取几天，浏览器按周一对齐时不缺格。 */
export const DAILY_WORK_PROGRESS_TOKEN_USAGE_DAILY_SERIES_DAYS = 53 * 7 + 7;

export interface DailyWorkProgressTokenUsageDayAggregate {
	totalTokens: number;
	inputOutputTokens: number;
	estimatedCostUsd: number;
	unpricedTokens: number;
}
/** 按工作日合计的聚合。历史部分可整体缓存：实时写入只落在最近两天。 */
export interface DailyWorkProgressTokenUsageDayAggregates {
	days: Map<string, DailyWorkProgressTokenUsageDayAggregate>;
	unpricedModelLabels: Set<string>;
}
export type DailyWorkProgressTokenUsageWorkDateResolver = (bucketStartEpochMs: number) => string;

export function createDailyWorkProgressTokenUsageWorkDateResolver(
	timeZone: string,
	workDayStartMinuteOfDay: number,
	cache = new Map<number, string>(),
): DailyWorkProgressTokenUsageWorkDateResolver {
	// 15 分钟桶不会跨工作日；同一桶起点的日期只算一次。
	return (bucketStartEpochMs) => {
		let date = cache.get(bucketStartEpochMs);
		if (date === undefined) {
			date = formatDailyWorkProgressWorkDate(bucketStartEpochMs, timeZone, workDayStartMinuteOfDay);
			cache.set(bucketStartEpochMs, date);
		}
		return date;
	};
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

interface RowContribution {
	cacheWriteInputTokens: number;
	inputTokens: number;
	totalTokens: number;
	costUsd: number | null;
}
function readRowContribution(row: DailyWorkProgressTokenUsageAggregateRow): RowContribution {
	const cacheWriteInputTokens =
		row.cacheWrite5mInputTokens + row.cacheWrite1hInputTokens + row.cacheWriteUnspecifiedInputTokens;
	const inputTokens = row.uncachedInputTokens + cacheWriteInputTokens;
	return {
		cacheWriteInputTokens,
		inputTokens,
		totalTokens: inputTokens + row.cacheReadInputTokens + row.outputTokens,
		costUsd: estimateDailyWorkProgressTokenUsageCostUsd(row),
	};
}
function readUnpricedModelLabel(row: DailyWorkProgressTokenUsageAggregateRow): string {
	const model = row.modelId === "" ? `${row.providerId}:（未记录模型）` : row.modelId;
	return row.speed === "standard" ? model : `${model}（${row.speed}）`;
}
function addRow(
	target: RuntimeDailyWorkProgressTokenUsageBreakdown,
	row: DailyWorkProgressTokenUsageAggregateRow,
	contribution: RowContribution,
): void {
	target.inputTokens += contribution.inputTokens;
	target.cacheWriteInputTokens += contribution.cacheWriteInputTokens;
	target.cacheReadInputTokens += row.cacheReadInputTokens;
	target.outputTokens += row.outputTokens;
	target.reasoningOutputTokens += row.reasoningOutputTokens;
	target.totalTokens += contribution.totalTokens;
	target.requestCount += row.requestCount;
	if (contribution.costUsd === null) target.unpricedTokens += contribution.totalTokens;
	else target.estimatedCostUsd += contribution.costUsd;
}

/** 把 15 分钟桶按工作日合计；只保留 [firstDate, lastDate] 内的日子。 */
export function aggregateDailyWorkProgressTokenUsageDays(
	rows: readonly DailyWorkProgressTokenUsageAggregateRow[],
	resolveWorkDate: DailyWorkProgressTokenUsageWorkDateResolver,
	firstDate: string,
	lastDate: string,
): DailyWorkProgressTokenUsageDayAggregates {
	const aggregates: DailyWorkProgressTokenUsageDayAggregates = { days: new Map(), unpricedModelLabels: new Set() };
	for (const row of rows) {
		const date = resolveWorkDate(row.bucketStartEpochMs);
		if (date > lastDate || date < firstDate) continue;
		const contribution = readRowContribution(row);
		if (contribution.costUsd === null && contribution.totalTokens > 0)
			aggregates.unpricedModelLabels.add(readUnpricedModelLabel(row));
		const day = aggregates.days.get(date) ?? {
			totalTokens: 0,
			inputOutputTokens: 0,
			estimatedCostUsd: 0,
			unpricedTokens: 0,
		};
		day.totalTokens += contribution.totalTokens;
		day.inputOutputTokens += contribution.inputTokens + row.outputTokens;
		if (contribution.costUsd === null) day.unpricedTokens += contribution.totalTokens;
		else day.estimatedCostUsd += contribution.costUsd;
		aggregates.days.set(date, day);
	}
	return aggregates;
}

export function readDailyWorkProgressTokenUsageFirstSeriesDate(dateKey: string): string {
	return shiftDailyWorkProgressCalendarDate(dateKey, -(DAILY_WORK_PROGRESS_TOKEN_USAGE_DAILY_SERIES_DAYS - 1));
}

export interface DailyWorkProgressTokenUsageProjectionInput {
	request: RuntimeDailyWorkProgressRequest;
	workDayStartMinuteOfDay: number;
	nowEpochMs: number;
	/** 已按项目范围合并的历史部分（早于 recentQuarterHourRows 的起点）；今天必须完整落在近期部分。 */
	history?: DailyWorkProgressTokenUsageDayAggregates;
	/** 近期的 15 分钟桶，已按项目范围合并。 */
	quarterHourRows: readonly DailyWorkProgressTokenUsageAggregateRow[];
	minuteRows: readonly DailyWorkProgressTokenUsageAggregateRow[];
	/** 该项目范围内最早的桶。 */
	earliestBucketStartEpochMs: number | null;
	coverageWarnings: readonly string[];
	backfillPending: boolean;
	resolveWorkDate?: DailyWorkProgressTokenUsageWorkDateResolver;
}

export function buildDailyWorkProgressTokenUsageSummary(
	input: DailyWorkProgressTokenUsageProjectionInput,
): RuntimeDailyWorkProgressTokenUsageSummary {
	const { request, workDayStartMinuteOfDay } = input;
	const resolveWorkDate =
		input.resolveWorkDate ??
		createDailyWorkProgressTokenUsageWorkDateResolver(request.timeZone, workDayStartMinuteOfDay);
	const firstSeriesDate = readDailyWorkProgressTokenUsageFirstSeriesDate(request.dateKey);
	const recent = aggregateDailyWorkProgressTokenUsageDays(
		input.quarterHourRows,
		resolveWorkDate,
		firstSeriesDate,
		request.dateKey,
	);
	const days = new Map<string, DailyWorkProgressTokenUsageDayAggregate>();
	for (const source of [input.history?.days, recent.days])
		for (const [date, day] of source ?? []) {
			if (date > request.dateKey || date < firstSeriesDate) continue;
			const merged = days.get(date) ?? {
				totalTokens: 0,
				inputOutputTokens: 0,
				estimatedCostUsd: 0,
				unpricedTokens: 0,
			};
			merged.totalTokens += day.totalTokens;
			merged.inputOutputTokens += day.inputOutputTokens;
			merged.estimatedCostUsd += day.estimatedCostUsd;
			merged.unpricedTokens += day.unpricedTokens;
			days.set(date, merged);
		}
	const unpricedModelLabels = new Set([...(input.history?.unpricedModelLabels ?? []), ...recent.unpricedModelLabels]);
	const today = createEmptyBreakdown();
	const providers = new Map<string, RuntimeDailyWorkProgressTokenUsageProviderBreakdown>();
	for (const row of input.quarterHourRows) {
		if (resolveWorkDate(row.bucketStartEpochMs) !== request.dateKey) continue;
		const contribution = readRowContribution(row);
		addRow(today, row, contribution);
		const providerKey = JSON.stringify([row.providerId, row.planLabel]);
		let provider = providers.get(providerKey);
		if (!provider) {
			provider = {
				...createEmptyBreakdown(),
				providerId: row.providerId,
				providerDisplayName: readDailyWorkProgressTokenUsageProviderDisplayName(row.providerId),
				planLabel: row.planLabel,
			};
			providers.set(providerKey, provider);
		}
		addRow(provider, row, contribution);
	}
	const coverageStartDateKey =
		input.earliestBucketStartEpochMs === null ? null : resolveWorkDate(input.earliestBucketStartEpochMs);
	// 记录开始那天可能只有半天：从下一工作日起的 7 天都在记录内，才给日均。
	const sevenDayAverage =
		coverageStartDateKey !== null && coverageStartDateKey < shiftDailyWorkProgressCalendarDate(request.dateKey, -7)
			? Array.from({ length: 7 }, (_, index) =>
					days.get(shiftDailyWorkProgressCalendarDate(request.dateKey, -index - 1)),
				)
					.map((day) => day ?? { totalTokens: 0, estimatedCostUsd: 0 })
					.reduce(
						(sum, day) => ({
							totalTokens: sum.totalTokens + day.totalTokens / 7,
							estimatedCostUsd: sum.estimatedCostUsd + day.estimatedCostUsd / 7,
						}),
						{ totalTokens: 0, estimatedCostUsd: 0 },
					)
			: null;
	const minuteBuckets = new Map<string, RuntimeDailyWorkProgressTokenUsageSummary["recentMinuteBuckets"][number]>();
	const windowStartEpochMs = input.nowEpochMs - 24 * 3_600_000;
	for (const row of input.minuteRows) {
		if (row.bucketStartEpochMs < windowStartEpochMs - 60_000) continue;
		const key = JSON.stringify([row.bucketStartEpochMs, row.providerId, row.planLabel]);
		let bucket = minuteBuckets.get(key);
		if (!bucket) {
			bucket = {
				...createEmptyBreakdown(),
				minuteStartEpochMs: row.bucketStartEpochMs,
				providerId: row.providerId,
				planLabel: row.planLabel,
			};
			minuteBuckets.set(key, bucket);
		}
		addRow(bucket, row, readRowContribution(row));
	}
	const warnings = [...input.coverageWarnings];
	if (input.backfillPending) warnings.push("正在回填历史 token 用量，近期数值可能还会增加");
	if (unpricedModelLabels.size > 0)
		warnings.push(`部分模型或档位不在价目快照中，未计入等效费用：${[...unpricedModelLabels].sort().join("、")}`);
	return {
		status: "ready",
		unavailableReason: null,
		generatedAtEpochMs: input.nowEpochMs,
		dateKey: request.dateKey,
		timeZone: request.timeZone,
		workDayStartMinuteOfDay,
		workspaceId: request.workspaceId,
		today,
		todayByProvider: [...providers.values()].sort(
			(a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens,
		),
		sevenDayAverage,
		recentMinuteBuckets: [...minuteBuckets.values()].sort((a, b) => a.minuteStartEpochMs - b.minuteStartEpochMs),
		dailySeries: [...days.entries()]
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([dateKey, day]) => ({ dateKey, ...day })),
		coverageStartDateKey,
		priceSnapshot: {
			asOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
			sources: readDailyWorkProgressTokenUsagePriceSources(),
		},
		unpricedModelIds: [...unpricedModelLabels].sort(),
		coverage: {
			status:
				input.earliestBucketStartEpochMs === null && input.backfillPending
					? "loading"
					: warnings.length
						? "partial"
						: "complete",
			warnings,
		},
	};
}

export function buildUnavailableDailyWorkProgressTokenUsageSummary(input: {
	request: RuntimeDailyWorkProgressRequest;
	workDayStartMinuteOfDay: number;
	nowEpochMs: number;
	status: "disabled" | "unavailable";
	reason: string;
}): RuntimeDailyWorkProgressTokenUsageSummary {
	return {
		status: input.status,
		unavailableReason: input.reason,
		generatedAtEpochMs: input.nowEpochMs,
		dateKey: input.request.dateKey,
		timeZone: input.request.timeZone,
		workDayStartMinuteOfDay: input.workDayStartMinuteOfDay,
		workspaceId: input.request.workspaceId,
		today: createEmptyBreakdown(),
		todayByProvider: [],
		sevenDayAverage: null,
		recentMinuteBuckets: [],
		dailySeries: [],
		coverageStartDateKey: null,
		priceSnapshot: {
			asOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
			sources: readDailyWorkProgressTokenUsagePriceSources(),
		},
		unpricedModelIds: [],
		coverage: { status: "partial", warnings: [input.reason] },
	};
}
