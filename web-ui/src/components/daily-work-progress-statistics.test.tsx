import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	calculateDailyWorkProgressMilestoneProgressPercent,
	DailyWorkProgressSummaryButton,
	summarizeDailyWorkProgressHistoryStartDates,
} from "@/components/daily-work-progress-statistics";
import {
	countDailyWorkProgressContributingDevices,
	DailyWorkProgressTokenUsageSection,
} from "@/components/daily-work-progress-token-usage";
import type { DailyWorkProgressStatisticsController } from "@/hooks/use-daily-work-progress-statistics";
import type { DailyWorkProgressTokenUsageController } from "@/hooks/use-daily-work-progress-token-usage";
import type { RuntimeDailyWorkProgressTokenUsageSummary } from "@/runtime/types";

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

describe("跨机 Token 汇总 UI 设备计数与切换", () => {
	let container: HTMLDivElement | null = null;
	let root: Root | null = null;

	afterEach(async () => {
		if (root) {
			await act(async () => {
				root?.unmount();
			});
			root = null;
		}
		container?.remove();
		container = null;
	});

	function createSummary(
		peerAggregation: RuntimeDailyWorkProgressTokenUsageSummary["peerAggregation"],
	): RuntimeDailyWorkProgressTokenUsageSummary {
		return {
			status: "ready",
			unavailableReason: null,
			generatedAtEpochMs: Date.parse("2026-12-23T12:00:00Z"),
			dateKey: "2026-12-23",
			timeZone: "UTC",
			workDayStartMinuteOfDay: 240,
			workspaceId: null,
			today: {
				inputTokens: 1_000,
				cacheWriteInputTokens: 0,
				cacheReadInputTokens: 0,
				outputTokens: 500,
				reasoningOutputTokens: 0,
				totalTokens: 1_500,
				requestCount: 2,
				estimatedCostUsd: 1.5,
				unpricedTokens: 0,
			},
			todayByProvider: [],
			sevenDayAverage: null,
			recentMinuteBuckets: [],
			dailySeries: [],
			coverageStartDateKey: "2026-12-23",
			priceSnapshot: { asOfDate: "2026-12-23", sources: [] },
			unpricedModelIds: [],
			coverage: { status: "complete", warnings: [] },
			peerAggregation,
		};
	}

	function createTokenUsageController(
		summary: RuntimeDailyWorkProgressTokenUsageSummary,
		overrides: Partial<DailyWorkProgressTokenUsageController> = {},
	): DailyWorkProgressTokenUsageController {
		return {
			summary,
			error: null,
			selectedWindow: "today",
			selectWindow: vi.fn(),
			heatmapMeasure: "cost",
			selectHeatmapMeasure: vi.fn(),
			deviceScope: summary.peerAggregation?.scope === "local_only" ? "local_only" : "all_devices",
			selectDeviceScope: vi.fn(),
			displayed: { total: summary.today, providers: summary.todayByProvider },
			...overrides,
		};
	}

	it("仅计入实际参与汇总的设备（排除不可达/待升级/已关闭对端与已关闭本机）", () => {
		expect(
			countDailyWorkProgressContributingDevices({
				scope: "all_devices",
				localInstanceDisplayName: "MBP",
				localStatus: "ready",
				peers: [
					{
						persistentKanbanInstanceId: "p1",
						displayName: "ws-a",
						status: "unavailable",
						capturedAtEpochMs: null,
						priceSnapshotAsOfDate: null,
						reason: "离线",
					},
					{
						persistentKanbanInstanceId: "p2",
						displayName: "M4 MM",
						status: "unsupported",
						capturedAtEpochMs: null,
						priceSnapshotAsOfDate: null,
						reason: "待升级",
					},
				],
			}),
		).toBe(1);
		expect(
			countDailyWorkProgressContributingDevices({
				scope: "all_devices",
				localInstanceDisplayName: "MBP",
				localStatus: "disabled",
				peers: [
					{
						persistentKanbanInstanceId: "p1",
						displayName: "ws-a",
						status: "live",
						capturedAtEpochMs: Date.parse("2026-12-23T12:00:00Z"),
						priceSnapshotAsOfDate: "2026-12-23",
						reason: null,
					},
					{
						persistentKanbanInstanceId: "p2",
						displayName: "M4 MM",
						status: "cached_offline",
						capturedAtEpochMs: Date.parse("2026-12-23T11:30:00Z"),
						priceSnapshotAsOfDate: "2026-12-23",
						reason: "离线",
					},
				],
			}),
		).toBe(2);
	});

	it("渲染设备范围切换与各设备状态条，点击仅本机触发 selectDeviceScope，且顶栏文案如实反映参与设备数", async () => {
		const selectDeviceScope = vi.fn();
		const summary = createSummary({
			scope: "all_devices",
			localInstanceDisplayName: "M2-Max MBP",
			localStatus: "disabled",
			peers: [
				{
					persistentKanbanInstanceId: "ws-a",
					displayName: "ws-a",
					status: "live",
					capturedAtEpochMs: Date.parse("2026-12-23T12:00:00Z"),
					priceSnapshotAsOfDate: "2026-12-23",
					reason: null,
				},
				{
					persistentKanbanInstanceId: "m4-mm",
					displayName: "M4 MM",
					status: "unavailable",
					capturedAtEpochMs: null,
					priceSnapshotAsOfDate: null,
					reason: "离线",
				},
			],
		});
		const tokenUsage = createTokenUsageController(summary, { selectDeviceScope });
		const progress = {
			workspaceId: null,
			summary: null,
			error: null,
			workDayStartMinuteOfDay: 240,
			isExpanded: false,
			toggleExpanded: vi.fn(),
			tokenUsage,
		} as unknown as DailyWorkProgressStatisticsController;

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<div>
					<DailyWorkProgressSummaryButton progress={progress} />
					<DailyWorkProgressTokenUsageSection tokenUsage={tokenUsage} />
				</div>,
			);
		});

		const summaryButton = container.querySelector('[data-verification-anchor="daily-work-progress-summary"]');
		expect(summaryButton?.getAttribute("title")).toContain("当前仅 1 台远端设备有数据");
		expect(summaryButton?.getAttribute("title")).not.toContain("含 3 台设备");

		const localChip = container.querySelector('[data-local-token-usage-status="disabled"]');
		expect(localChip?.textContent).toContain("本机 · 已关闭");

		const unavailableChip = container.querySelector('[data-peer-token-usage-status="unavailable"]');
		expect(unavailableChip?.textContent).toContain("不可达");

		const localOnlyRadio = Array.from(container.querySelectorAll('[role="radio"]')).find(
			(element) => element.textContent === "仅本机",
		) as HTMLButtonElement | undefined;
		expect(localOnlyRadio).toBeDefined();
		await act(async () => {
			localOnlyRadio?.click();
		});
		expect(selectDeviceScope).toHaveBeenCalledWith("local_only");
	});
});
