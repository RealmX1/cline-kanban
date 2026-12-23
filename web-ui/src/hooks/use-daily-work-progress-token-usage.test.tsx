import { describe, expect, it } from "vitest";
import {
	calculateDailyWorkProgressProviderShares,
	describeDailyWorkProgressPeerEntry,
	describeDailyWorkProgressTokenUsageProvider,
	formatDailyWorkProgressCacheHitRate,
	formatDailyWorkProgressPeerStatusLabel,
} from "@/components/daily-work-progress-token-usage";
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
	it("滚动窗口把 antigravity、kimi-code 与 omp:* 映射到与今日一致的 Provider 显示名", () => {
		const summary: RuntimeDailyWorkProgressTokenUsageSummary = {
			...fixture(),
			priceSnapshot: {
				asOfDate: "2026-12-10",
				sources: [
					{ providerId: "anthropic", displayName: "Anthropic", sourceUrl: "https://example.invalid/a" },
					{ providerId: "openai", displayName: "OpenAI", sourceUrl: "https://example.invalid/o" },
					{ providerId: "google", displayName: "Google", sourceUrl: "https://example.invalid/g" },
					{ providerId: "moonshot", displayName: "Moonshot", sourceUrl: "https://example.invalid/m" },
				],
			},
			recentMinuteBuckets: [
				bucket(10, "antigravity", 300, 0.3),
				bucket(8, "kimi-code", 200, 0.2),
				bucket(6, "omp:openai", 100, 0.1),
				bucket(5, "kimi-custom:openrouter", 80, 0),
				bucket(4, "kimi-custom", 60, 0),
				bucket(3, "omp", 50, 0),
			],
		};
		const lastHour = summarizeDailyWorkProgressTokenUsageWindow(summary, "1h", generatedAt);
		expect(lastHour.providers.map((provider) => [provider.providerId, provider.providerDisplayName])).toEqual([
			["antigravity", "Google"],
			["kimi-code", "Moonshot"],
			["omp:openai", "OpenAI"],
			["kimi-custom:openrouter", "openrouter"],
			["kimi-custom", "Kimi 自定义"],
			["omp", "oh-my-pi"],
		]);
		expect(lastHour.providers.map((provider) => describeDailyWorkProgressTokenUsageProvider(provider))).toEqual([
			"Google（Antigravity）",
			"Moonshot（Kimi Code）",
			"OpenAI（oh-my-pi）",
			"openrouter（Kimi 自定义）",
			"Kimi 自定义",
			"oh-my-pi",
		]);
	});
});

describe("token 缓存命中率与 Provider 占比", () => {
	it("按全部输入计算缓存命中率并处理边界值", () => {
		expect(formatDailyWorkProgressCacheHitRate(0, 0)).toBeNull();
		expect(formatDailyWorkProgressCacheHitRate(1000, 0)).toBe("0%");
		expect(formatDailyWorkProgressCacheHitRate(0, 1000)).toBe("100%");
		expect(formatDailyWorkProgressCacheHitRate(10_000, 10)).toBe("<1%");
		expect(formatDailyWorkProgressCacheHitRate(10, 10_000)).toBe(">99%");
		expect(formatDailyWorkProgressCacheHitRate(1_200_000, 46_000_000)).toBe("97%");
	});
	it("全部已定价时按等效费用计算占比，存在未定价用量或总费用为 0 时回退按 token 总量", () => {
		expect(
			calculateDailyWorkProgressProviderShares([
				{ estimatedCostUsd: 30, totalTokens: 100, unpricedTokens: 0 },
				{ estimatedCostUsd: 10, totalTokens: 900, unpricedTokens: 0 },
			]),
		).toEqual({ basis: "cost", shares: [75, 25] });
		expect(
			calculateDailyWorkProgressProviderShares([
				{ estimatedCostUsd: 0.1, totalTokens: 100, unpricedTokens: 0 },
				{ estimatedCostUsd: 0, totalTokens: 900, unpricedTokens: 900 },
			]),
		).toEqual({ basis: "tokens", shares: [10, 90] });
		expect(
			calculateDailyWorkProgressProviderShares([
				{ estimatedCostUsd: 0, totalTokens: 300, unpricedTokens: 300 },
				{ estimatedCostUsd: 0, totalTokens: 100, unpricedTokens: 100 },
			]),
		).toEqual({ basis: "tokens", shares: [75, 25] });
		expect(
			calculateDailyWorkProgressProviderShares([{ estimatedCostUsd: 0, totalTokens: 0, unpricedTokens: 0 }]),
		).toEqual({ basis: "tokens", shares: [0] });
	});
});

describe("跨机设备同步状态文案", () => {
	it("按在线、离线缓存（含时间）、不可达、待升级与已关闭格式化标签与详情", () => {
		const capturedAt = Date.parse("2026-12-23T08:05:00Z");
		expect(formatDailyWorkProgressPeerStatusLabel({ status: "live", capturedAtEpochMs: capturedAt }, "UTC")).toBe(
			"在线",
		);
		expect(
			formatDailyWorkProgressPeerStatusLabel({ status: "cached_offline", capturedAtEpochMs: capturedAt }, "UTC"),
		).toBe("离线缓存 08:05");
		expect(formatDailyWorkProgressPeerStatusLabel({ status: "cached_offline", capturedAtEpochMs: null }, "UTC")).toBe(
			"离线缓存",
		);
		expect(formatDailyWorkProgressPeerStatusLabel({ status: "unavailable", capturedAtEpochMs: null }, "UTC")).toBe(
			"不可达",
		);
		expect(formatDailyWorkProgressPeerStatusLabel({ status: "unsupported", capturedAtEpochMs: null }, "UTC")).toBe(
			"待升级",
		);
		expect(formatDailyWorkProgressPeerStatusLabel({ status: "disabled", capturedAtEpochMs: null }, "UTC")).toBe(
			"已关闭",
		);
		expect(
			describeDailyWorkProgressPeerEntry(
				{
					persistentKanbanInstanceId: "ws-a",
					displayName: "ws-a",
					status: "cached_offline",
					capturedAtEpochMs: capturedAt,
					priceSnapshotAsOfDate: "2026-12-23",
					reason: "所属实例当前离线",
				},
				"UTC",
			),
		).toBe("ws-a：离线缓存 08:05 · 价目 2026-12-23 · 所属实例当前离线");
	});
});
