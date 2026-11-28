import { describe, expect, it } from "vitest";
import { buildDailyWorkProgressTokenUsageHeatmapCells } from "@/components/daily-work-progress-token-usage-heatmap";

describe("token 格子图", () => {
	const summary = {
		// 2026-10-22 是周四。
		dateKey: "2026-10-22",
		coverageStartDateKey: "2026-10-12",
		dailySeries: [
			{ dateKey: "2026-10-12", totalTokens: 10, inputOutputTokens: 1, estimatedCostUsd: 4, unpricedTokens: 0 },
			{ dateKey: "2026-10-13", totalTokens: 20, inputOutputTokens: 2, estimatedCostUsd: 3, unpricedTokens: 0 },
			{ dateKey: "2026-10-14", totalTokens: 30, inputOutputTokens: 3, estimatedCostUsd: 2, unpricedTokens: 0 },
			{ dateKey: "2026-10-15", totalTokens: 40, inputOutputTokens: 4, estimatedCostUsd: 1, unpricedTokens: 0 },
		],
	};
	it("53 周、周一开始，最后一列止于今天，之后的日子不绘制", () => {
		const weeks = buildDailyWorkProgressTokenUsageHeatmapCells(summary, "cost");
		expect(weeks).toHaveLength(53);
		const lastWeek = weeks.at(-1) ?? [];
		expect(lastWeek[0]?.dateKey).toBe("2026-10-19");
		expect(lastWeek.map((cell) => cell.future)).toEqual([false, false, false, false, true, true, true]);
	});
	it("按非零日分位分级，着色依据切换时分级跟随，早于记录起点的格子标为无记录", () => {
		const cells = buildDailyWorkProgressTokenUsageHeatmapCells(summary, "cost").flat();
		const level = (dateKey: string, cellsToRead = cells) =>
			cellsToRead.find((cell) => cell.dateKey === dateKey)?.level;
		expect(["2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15"].map((date) => level(date))).toEqual([4, 3, 2, 1]);
		const byTotal = buildDailyWorkProgressTokenUsageHeatmapCells(summary, "total").flat();
		expect(level("2026-10-12", byTotal)).toBe(1);
		expect(level("2026-10-16")).toBe(0);
		expect(cells.find((cell) => cell.dateKey === "2026-10-11")?.beforeCoverage).toBe(true);
		expect(cells.find((cell) => cell.dateKey === "2026-10-16")?.beforeCoverage).toBe(false);
	});
	it("最大的一天总是最深色；按费用着色时全部未定价的日子不与零用量同色", () => {
		const single = buildDailyWorkProgressTokenUsageHeatmapCells(
			{
				dateKey: "2026-10-22",
				coverageStartDateKey: "2026-10-01",
				dailySeries: [
					{ dateKey: "2026-10-20", totalTokens: 5, inputOutputTokens: 5, estimatedCostUsd: 1, unpricedTokens: 0 },
					{ dateKey: "2026-10-21", totalTokens: 9, inputOutputTokens: 9, estimatedCostUsd: 0, unpricedTokens: 9 },
				],
			},
			"cost",
		).flat();
		expect(single.find((cell) => cell.dateKey === "2026-10-20")?.level).toBe(4);
		expect(single.find((cell) => cell.dateKey === "2026-10-21")?.level).toBe(1);
		expect(single.find((cell) => cell.dateKey === "2026-10-22")?.level).toBe(0);
	});
});
