import { describe, expect, it } from "vitest";
import {
	calculateDailyWorkProgressMilestoneProgressPercent,
	summarizeDailyWorkProgressHistoryStartDates,
} from "@/components/daily-work-progress-statistics";

describe("今日进展指标辅助计算", () => {
	it("计算里程碑达成进度：未达标时封顶 99% 并保底 1%，达标后为 100%", () => {
		expect(calculateDailyWorkProgressMilestoneProgressPercent(0, 5)).toBe(0);
		expect(calculateDailyWorkProgressMilestoneProgressPercent(1, 200)).toBe(1);
		expect(calculateDailyWorkProgressMilestoneProgressPercent(3, 5)).toBe(60);
		expect(calculateDailyWorkProgressMilestoneProgressPercent(24, 25)).toBe(96);
		expect(calculateDailyWorkProgressMilestoneProgressPercent(199, 200)).toBe(99);
		expect(calculateDailyWorkProgressMilestoneProgressPercent(200, 200)).toBe(100);
		expect(calculateDailyWorkProgressMilestoneProgressPercent(120, 100)).toBe(100);
		expect(calculateDailyWorkProgressMilestoneProgressPercent(100, null)).toBe(100);
	});

	it("仅在全部指标起点一致时合并为全局注脚，部分缺失或不同日期时显式区分", () => {
		expect(
			summarizeDailyWorkProgressHistoryStartDates([
				{ metric: "entered_validation", historyStartDate: null },
				{ metric: "entered_done", historyStartDate: null },
			]),
		).toBeNull();
		expect(
			summarizeDailyWorkProgressHistoryStartDates([
				{ metric: "entered_validation", historyStartDate: "2026-10-01" },
				{ metric: "entered_done", historyStartDate: "2026-10-01" },
				{ metric: "human_prompt", historyStartDate: "2026-10-01" },
			]),
		).toBe("完整记录自 2026-10-01");
		expect(
			summarizeDailyWorkProgressHistoryStartDates([
				{ metric: "entered_validation", historyStartDate: "2026-10-02" },
				{ metric: "entered_done", historyStartDate: "2026-10-02" },
				{ metric: "human_prompt", historyStartDate: null },
			]),
		).toBe("完整记录自 Validation · 已结案 2026-10-02（Prompt 等待完整记录）");
		expect(
			summarizeDailyWorkProgressHistoryStartDates([
				{ metric: "entered_validation", historyStartDate: "2026-10-01" },
				{ metric: "entered_done", historyStartDate: "2026-10-01" },
				{ metric: "human_prompt", historyStartDate: "2026-10-05" },
			]),
		).toBe("完整记录自 Validation · 已结案 2026-10-01；Prompt 2026-10-05");
	});
});
