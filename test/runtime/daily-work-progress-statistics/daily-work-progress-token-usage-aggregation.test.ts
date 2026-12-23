import { describe, expect, it } from "vitest";
import type {
	RuntimeDailyWorkProgressTokenUsageBreakdown,
	RuntimeDailyWorkProgressTokenUsageSummary,
} from "../../../src/core/api-contract";
import {
	aggregateDailyWorkProgressTokenUsageSummaries,
	type DailyWorkProgressTokenUsagePeerContribution,
} from "../../../src/daily-work-progress-statistics/daily-work-progress-token-usage-aggregation";

const NOW = Date.parse("2026-12-23T12:00:00Z");

function breakdown(
	overrides: Partial<RuntimeDailyWorkProgressTokenUsageBreakdown> = {},
): RuntimeDailyWorkProgressTokenUsageBreakdown {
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
		...overrides,
	};
}

function makeSummary(
	overrides: Partial<RuntimeDailyWorkProgressTokenUsageSummary> = {},
): RuntimeDailyWorkProgressTokenUsageSummary {
	return {
		status: "ready",
		unavailableReason: null,
		generatedAtEpochMs: NOW,
		dateKey: "2026-12-23",
		timeZone: "UTC",
		workDayStartMinuteOfDay: 240,
		workspaceId: null,
		today: breakdown(),
		todayByProvider: [],
		sevenDayAverage: null,
		recentMinuteBuckets: [],
		dailySeries: [],
		coverageStartDateKey: null,
		priceSnapshot: {
			asOfDate: "2026-12-23",
			sources: [
				{ providerId: "anthropic", displayName: "Anthropic", sourceUrl: "https://example.invalid/a" },
				{ providerId: "openai", displayName: "OpenAI", sourceUrl: "https://example.invalid/o" },
			],
		},
		unpricedModelIds: [],
		coverage: { status: "complete", warnings: [] },
		...overrides,
	};
}

describe("daily-work-progress-token-usage-aggregation", () => {
	it("累加本机与多台对端的今日分项、Provider、分钟桶与历史序列，并在合并后重算 coverageStartDateKey 与 7 日均", () => {
		const localSummary = makeSummary({
			today: breakdown({
				inputTokens: 100,
				outputTokens: 50,
				totalTokens: 150,
				requestCount: 1,
				estimatedCostUsd: 1,
			}),
			todayByProvider: [
				{
					...breakdown({
						inputTokens: 100,
						outputTokens: 50,
						totalTokens: 150,
						requestCount: 1,
						estimatedCostUsd: 1,
					}),
					providerId: "anthropic",
					providerDisplayName: "Anthropic",
					planLabel: "",
				},
			],
			recentMinuteBuckets: [
				{
					...breakdown({
						inputTokens: 100,
						outputTokens: 50,
						totalTokens: 150,
						requestCount: 1,
						estimatedCostUsd: 1,
					}),
					minuteStartEpochMs: NOW - 10 * 60_000,
					providerId: "anthropic",
					planLabel: "",
				},
			],
			dailySeries: [
				{ dateKey: "2026-12-21", totalTokens: 700, inputOutputTokens: 300, estimatedCostUsd: 7, unpricedTokens: 0 },
				{ dateKey: "2026-12-23", totalTokens: 150, inputOutputTokens: 150, estimatedCostUsd: 1, unpricedTokens: 0 },
			],
			// 本机仅记录 3 天，单独算不出 7 日均。
			coverageStartDateKey: "2026-12-21",
			sevenDayAverage: null,
		});

		const peerSummary = makeSummary({
			today: breakdown({
				inputTokens: 200,
				cacheReadInputTokens: 500,
				outputTokens: 100,
				totalTokens: 800,
				requestCount: 3,
				estimatedCostUsd: 4.5,
			}),
			todayByProvider: [
				{
					...breakdown({
						inputTokens: 100,
						outputTokens: 50,
						totalTokens: 150,
						requestCount: 1,
						estimatedCostUsd: 2,
					}),
					providerId: "anthropic",
					providerDisplayName: "Anthropic",
					planLabel: "",
				},
				{
					...breakdown({
						inputTokens: 100,
						cacheReadInputTokens: 500,
						outputTokens: 50,
						totalTokens: 650,
						requestCount: 2,
						estimatedCostUsd: 2.5,
					}),
					providerId: "openai",
					providerDisplayName: "OpenAI",
					planLabel: "pro",
				},
			],
			recentMinuteBuckets: [
				{
					...breakdown({
						inputTokens: 100,
						outputTokens: 50,
						totalTokens: 150,
						requestCount: 1,
						estimatedCostUsd: 2,
					}),
					minuteStartEpochMs: NOW - 10 * 60_000,
					providerId: "anthropic",
					planLabel: "",
				},
				// 超过 24 小时窗口的旧桶会被聚合层裁掉。
				{
					...breakdown({ inputTokens: 999, totalTokens: 999, requestCount: 1, estimatedCostUsd: 9 }),
					minuteStartEpochMs: NOW - 26 * 3_600_000,
					providerId: "openai",
					planLabel: "pro",
				},
			],
			dailySeries: [
				{
					dateKey: "2026-12-21",
					totalTokens: 1_400,
					inputOutputTokens: 600,
					estimatedCostUsd: 14,
					unpricedTokens: 0,
				},
				{ dateKey: "2026-12-22", totalTokens: 700, inputOutputTokens: 350, estimatedCostUsd: 7, unpricedTokens: 0 },
				{
					dateKey: "2026-12-23",
					totalTokens: 800,
					inputOutputTokens: 300,
					estimatedCostUsd: 4.5,
					unpricedTokens: 0,
				},
			],
			// 对端已有超过 7 个完整工作日的历史，合并后起点取最早值并重算 7 日均。
			coverageStartDateKey: "2026-12-10",
			unpricedModelIds: ["custom-x"],
			coverage: {
				status: "partial",
				warnings: ["部分模型或档位不在价目快照中，未计入等效费用：custom-x"],
			},
		});

		const merged = aggregateDailyWorkProgressTokenUsageSummaries({
			localSummary,
			localInstanceDisplayName: "M2-Max MBP",
			scope: "all_devices",
			peerContributions: [
				{
					persistentKanbanInstanceId: "ws-a",
					displayName: "ws-a",
					status: "live",
					capturedAtEpochMs: NOW,
					reason: null,
					summary: peerSummary,
				},
			],
			nowEpochMs: NOW,
		});

		expect(merged.status).toBe("ready");
		expect(merged.today).toMatchObject({
			inputTokens: 300,
			cacheReadInputTokens: 500,
			outputTokens: 150,
			totalTokens: 950,
			requestCount: 4,
			estimatedCostUsd: 5.5,
		});
		expect(merged.todayByProvider.map((p) => [p.providerId, p.planLabel, p.totalTokens, p.estimatedCostUsd])).toEqual(
			[
				["anthropic", "", 300, 3],
				["openai", "pro", 650, 2.5],
			],
		);
		expect(merged.recentMinuteBuckets).toHaveLength(1);
		expect(merged.recentMinuteBuckets[0]?.totalTokens).toBe(300);
		expect(merged.coverageStartDateKey).toBe("2026-12-10");
		// 过去 7 天（12-16..12-22）：12-21 有 2100 / $21，12-22 有 700 / $7，合计 2800 / $28 => 日均 400 / $4。
		expect(merged.sevenDayAverage?.totalTokens).toBeCloseTo(400);
		expect(merged.sevenDayAverage?.estimatedCostUsd).toBeCloseTo(4);
		expect(merged.unpricedModelIds).toEqual(["custom-x"]);
		expect(merged.coverage.warnings.filter((w) => w.includes("custom-x"))).toHaveLength(1);
		expect(merged.peerAggregation).toMatchObject({
			scope: "all_devices",
			localInstanceDisplayName: "M2-Max MBP",
			peers: [{ persistentKanbanInstanceId: "ws-a", displayName: "ws-a", status: "live" }],
		});
	});

	it("跨工作日离线快照（includeTodayBreakdown=false）不计入今日用量，但保留历史序列与仍在 24h 内的分钟桶", () => {
		const localSummary = makeSummary({
			today: breakdown({ inputTokens: 10, totalTokens: 10, requestCount: 1, estimatedCostUsd: 0.1 }),
			dailySeries: [
				{ dateKey: "2026-12-23", totalTokens: 10, inputOutputTokens: 10, estimatedCostUsd: 0.1, unpricedTokens: 0 },
			],
			coverageStartDateKey: "2026-12-23",
		});
		const yesterdaySnapshot = makeSummary({
			dateKey: "2026-12-22",
			today: breakdown({ inputTokens: 5_000, totalTokens: 5_000, requestCount: 10, estimatedCostUsd: 20 }),
			recentMinuteBuckets: [
				{
					...breakdown({ inputTokens: 400, totalTokens: 400, requestCount: 2, estimatedCostUsd: 1.5 }),
					minuteStartEpochMs: NOW - 12 * 3_600_000,
					providerId: "anthropic",
					planLabel: "",
				},
			],
			dailySeries: [
				{
					dateKey: "2026-12-22",
					totalTokens: 5_000,
					inputOutputTokens: 5_000,
					estimatedCostUsd: 20,
					unpricedTokens: 0,
				},
				// 即使快照异常含当天键，也受 includeTodayBreakdown=false 拦截。
				{
					dateKey: "2026-12-23",
					totalTokens: 9_999,
					inputOutputTokens: 9_999,
					estimatedCostUsd: 99,
					unpricedTokens: 0,
				},
			],
			coverageStartDateKey: "2026-12-22",
			priceSnapshot: { asOfDate: "2026-12-16", sources: [] },
		});

		const merged = aggregateDailyWorkProgressTokenUsageSummaries({
			localSummary,
			localInstanceDisplayName: "M2-Max MBP",
			scope: "all_devices",
			peerContributions: [
				{
					persistentKanbanInstanceId: "ws-a",
					displayName: "ws-a",
					status: "cached_offline",
					capturedAtEpochMs: NOW - 12 * 3_600_000,
					reason: "所属实例当前离线",
					summary: yesterdaySnapshot,
					includeTodayBreakdown: false,
				},
			],
			nowEpochMs: NOW,
		});

		expect(merged.today.totalTokens).toBe(10);
		expect(merged.dailySeries.map((day) => [day.dateKey, day.totalTokens])).toEqual([
			["2026-12-22", 5_000],
			["2026-12-23", 10],
		]);
		expect(merged.recentMinuteBuckets).toHaveLength(1);
		expect(merged.recentMinuteBuckets[0]?.totalTokens).toBe(400);
		expect(merged.coverage.warnings.some((w) => w.includes("ws-a") && w.includes("离线"))).toBe(true);
		expect(merged.coverage.warnings.some((w) => w.includes("2026-12-16"))).toBe(true);
	});

	it("本机关闭但对端在线时仍返回 ready 展示对端数据；local_only 原样保留本机并透传对端列表", () => {
		const disabledLocal = makeSummary({
			status: "disabled",
			unavailableReason: "本机已关闭",
			coverage: { status: "partial", warnings: ["本机已关闭"] },
		});
		const livePeer: DailyWorkProgressTokenUsagePeerContribution = {
			persistentKanbanInstanceId: "ws-a",
			displayName: "ws-a",
			status: "live",
			capturedAtEpochMs: NOW,
			reason: null,
			summary: makeSummary({
				today: breakdown({ inputTokens: 300, totalTokens: 300, requestCount: 1, estimatedCostUsd: 1.2 }),
			}),
		};
		const allDevices = aggregateDailyWorkProgressTokenUsageSummaries({
			localSummary: disabledLocal,
			localInstanceDisplayName: "M2-Max MBP",
			scope: "all_devices",
			peerContributions: [livePeer],
			nowEpochMs: NOW,
		});
		expect(allDevices.status).toBe("ready");
		expect(allDevices.today.totalTokens).toBe(300);
		expect(allDevices.coverage.warnings.some((w) => w.includes("本机已关闭"))).toBe(true);

		const localOnly = aggregateDailyWorkProgressTokenUsageSummaries({
			localSummary: makeSummary({ today: breakdown({ totalTokens: 42 }) }),
			localInstanceDisplayName: "M2-Max MBP",
			scope: "local_only",
			peerContributions: [livePeer],
			nowEpochMs: NOW,
		});
		expect(localOnly.today.totalTokens).toBe(42);
		expect(localOnly.peerAggregation?.scope).toBe("local_only");
		expect(localOnly.peerAggregation?.peers).toHaveLength(1);
	});
});
