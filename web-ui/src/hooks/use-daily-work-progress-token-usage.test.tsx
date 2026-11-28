import { describe, expect, it } from "vitest";
import { summarizeDailyWorkProgressTokenUsageWindow } from "@/hooks/use-daily-work-progress-token-usage";
import type { RuntimeDailyWorkProgressTokenUsageSummary } from "@/runtime/types";

const empty = {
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
const generatedAt = Date.parse("2026-10-23T12:00:00Z");
function bucket(minutesAgo: number, providerId: string, totalTokens: number, estimatedCostUsd: number) {
	return {
		...empty,
		minuteStartEpochMs: generatedAt - minutesAgo * 60_000,
		providerId,
		planLabel: providerId === "openai" ? "pro" : "",
		inputTokens: totalTokens,
		totalTokens,
		requestCount: 1,
		estimatedCostUsd,
	};
}
function fixture(): RuntimeDailyWorkProgressTokenUsageSummary {
	return {
		status: "ready",
		unavailableReason: null,
		generatedAtEpochMs: generatedAt,
		dateKey: "2026-10-23",
		timeZone: "UTC",
		workDayStartMinuteOfDay: 240,
		workspaceId: null,
		today: { ...empty, totalTokens: 999 },
		todayByProvider: [],
		sevenDayAverage: null,
		recentMinuteBuckets: [
			bucket(23 * 60, "anthropic", 100, 1),
			bucket(5 * 60, "openai", 20, 0.2),
			bucket(30, "anthropic", 3, 0.03),
			bucket(0, "openai", 4, 0.04),
		],
		dailySeries: [],
		coverageStartDateKey: "2026-10-01",
		priceSnapshot: {
			asOfDate: "2026-11-28",
			sources: [
				{ providerId: "anthropic", displayName: "Anthropic", sourceUrl: "https://example.invalid/a" },
				{ providerId: "openai", displayName: "OpenAI", sourceUrl: "https://example.invalid/o" },
			],
		},
		unpricedModelIds: [],
		coverage: { status: "complete", warnings: [] },
	};
}

describe("token 滚动窗口", () => {
	it("今日直接用运行时按工作日汇总的结果", () => {
		expect(summarizeDailyWorkProgressTokenUsageWindow(fixture(), "today", generatedAt).total.totalTokens).toBe(999);
	});
	it("按锚点向前求和分钟桶，并按 provider 与套餐拆分", () => {
		const summary = fixture();
		expect(summarizeDailyWorkProgressTokenUsageWindow(summary, "24h", generatedAt).total.totalTokens).toBe(127);
		expect(summarizeDailyWorkProgressTokenUsageWindow(summary, "6h", generatedAt).total.totalTokens).toBe(27);
		const lastHour = summarizeDailyWorkProgressTokenUsageWindow(summary, "1h", generatedAt);
		expect(lastHour.total.totalTokens).toBe(7);
		expect(lastHour.providers.map((provider) => [provider.providerDisplayName, provider.planLabel])).toEqual([
			["OpenAI", "pro"],
			["Anthropic", ""],
		]);
	});
	it("锚点随经过时间前移，旧桶滑出窗口", () => {
		// 窗口起点在 30 分钟前那一桶之内时整桶计入；再过 30 分钟它整桶滑出。
		const anchor = generatedAt + 29 * 60_000;
		expect(summarizeDailyWorkProgressTokenUsageWindow(fixture(), "1h", anchor).total.totalTokens).toBe(7);
		expect(summarizeDailyWorkProgressTokenUsageWindow(fixture(), "1h", anchor + 30 * 60_000).total.totalTokens).toBe(
			4,
		);
	});
});
