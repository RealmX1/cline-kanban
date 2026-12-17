import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ClaudeAccountUsageAnomalyRecord,
	ClaudeAccountUsageMonitorListHistoryResponse,
	RuntimeClaudeAccountUsageMonitorSnapshot,
} from "@/runtime/types";
import {
	observeClaudeAccountUsageMonitorSnapshot,
	resetClaudeAccountUsageMonitorStoreForTests,
} from "@/stores/claude-account-usage-monitor-store";

const mockReadSnapshot = vi.fn<() => Promise<RuntimeClaudeAccountUsageMonitorSnapshot>>();
const mockListHistory = vi.fn<() => Promise<ClaudeAccountUsageMonitorListHistoryResponse>>();
const mockPollNow = vi.fn();
const mockUpdateSettings = vi.fn();
const mockAcknowledgeAnomaly = vi.fn();
const mockAcknowledgeAllAnomalies = vi.fn();

vi.mock("@/runtime/claude-account-usage-monitor-query", () => ({
	readClaudeAccountUsageMonitorSnapshot: () => mockReadSnapshot(),
	listClaudeAccountUsageMonitorHistory: () => mockListHistory(),
	pollClaudeAccountUsageMonitorNow: (input: unknown) => mockPollNow(input),
	updateClaudeAccountUsageMonitorSettings: (patch: unknown) => mockUpdateSettings(patch),
	acknowledgeClaudeAccountUsageAnomaly: (input: unknown) => mockAcknowledgeAnomaly(input),
	acknowledgeAllClaudeAccountUsageAnomalies: (input: unknown) => mockAcknowledgeAllAnomalies(input),
}));

import { ClaudeAccountUsageMonitorDialog } from "@/components/claude-account-usage-monitor-dialog";

function makeSnapshot(
	overrides: Partial<RuntimeClaudeAccountUsageMonitorSnapshot> = {},
): RuntimeClaudeAccountUsageMonitorSnapshot {
	return {
		status: "healthy",
		settings: {
			enabled: true,
			pollIntervalMinutes: 5,
			localActivityGraceWindowMinutes: 5,
			minimumAlertDeltaPercent: 0.5,
		},
		latestReading: {
			fetchedAtEpochMs: 1_797_180_500_000,
			source: "claude_json_cache",
			accountUuid: "acct-1",
			emailAddress: "dev@example.com",
			organizationName: "Org",
			planTier: "Max",
			fiveHour: { utilizationPercent: 12.5, isPrecise: true, resetsAtIso: "2026-12-13T21:00:00.000Z" },
			sevenDay: { utilizationPercent: 24.0, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
			scopedWeeklyLimits: [],
			sevenDayBreakdown: [],
			extraUsageSpend: {
				enabled: true,
				usedAmountMinor: 425,
				currency: "USD",
				exponent: 2,
				percent: 8.5,
			},
		},
		lastSampleClassification: "no_increase",
		lastPollAttemptAtEpochMs: 1_797_180_500_000,
		lastSuccessfulPollAtEpochMs: 1_797_180_500_000,
		nextScheduledPollAtEpochMs: 1_797_180_800_000,
		backoffUntilEpochMs: null,
		lastErrorMessage: null,
		probePid: 9001,
		openAnomalyCount: 0,
		latestOpenAnomaly: null,
		updatedAtEpochMs: 1_797_180_500_000,
		...overrides,
	};
}

describe("ClaudeAccountUsageMonitorDialog", () => {
	let root: Root;
	let container: HTMLDivElement;

	beforeEach(() => {
		vi.clearAllMocks();
		resetClaudeAccountUsageMonitorStoreForTests();
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("周占比随快照更新并区分范围、下限、零分母与数据不足", async () => {
		const point = {
			kind: "point" as const,
			startEpochMs: 1_797_180_000_000,
			isPrecise: true,
			ofUsedPercent: { min: 25, max: 25 },
			ofLimitPercent: { min: 6, max: 6 },
		};
		const initial = makeSnapshot({ currentSessionWeeklyShare: point });
		mockReadSnapshot.mockResolvedValue(initial);
		mockListHistory.mockResolvedValue({ samples: [], anomalies: [] });
		await act(async () => {
			root.render(<ClaudeAccountUsageMonitorDialog open onOpenChange={() => undefined} />);
		});
		const share = () => document.body.querySelector('[aria-label="当前 Session 周用量占比"]')?.textContent;
		expect(share()).toContain("占本周已用量25.0%");
		expect(share()).toContain("占本周总额度6.0%");

		let updatedAtEpochMs = initial.updatedAtEpochMs;
		const update = async (patch: Partial<RuntimeClaudeAccountUsageMonitorSnapshot>) => {
			await act(async () => {
				observeClaudeAccountUsageMonitorSnapshot(makeSnapshot({ ...patch, updatedAtEpochMs: ++updatedAtEpochMs }));
			});
		};
		await update({
			currentSessionWeeklyShare: {
				...point,
				kind: "range",
				ofUsedPercent: { min: 22.5, max: 25 },
				ofLimitPercent: { min: 5.4, max: 6 },
			},
		});
		expect(share()).toContain("22.5%–25.0%");
		expect(share()).toContain("5.4%–6.0%");
		await update({
			currentSessionWeeklyShare: {
				...point,
				kind: "lower_bound",
				ofUsedPercent: { min: 20.833, max: null },
				ofLimitPercent: { min: 5, max: null },
			},
		});
		expect(share()).toContain("至少 20.8%");
		expect(share()).toContain("至少 5.0%");
		await update({
			currentSessionWeeklyShare: { ...point, ofUsedPercent: null, ofLimitPercent: { min: 0, max: 0 } },
		});
		expect(share()).toContain("占本周已用量—");
		expect(share()).toContain("占本周总额度0.0%");
		await update({ currentSessionWeeklyShare: { kind: "unavailable", reason: "usage_decreased" } });
		expect(share()).toBeUndefined();
		expect(document.body.textContent).toContain("本周用量读数出现回落");
		await update({ currentSessionWeeklyShare: point, status: "auth_required", latestReading: null });
		expect(share()).toBeUndefined();
	});

	it("已有顶栏快照时开窗仍读取最新登录状态，每次只请求一组历史", async () => {
		const previous = makeSnapshot();
		observeClaudeAccountUsageMonitorSnapshot(previous);
		const freshSnapshot = makeSnapshot({
			status: "auth_required",
			latestReading: null,
			updatedAtEpochMs: previous.updatedAtEpochMs + 1,
		});
		let finishSnapshot!: () => void;
		mockReadSnapshot.mockResolvedValue(freshSnapshot).mockReturnValueOnce(
			new Promise((resolve) => {
				finishSnapshot = () => resolve(freshSnapshot);
			}),
		);
		mockListHistory.mockResolvedValue({ samples: [], anomalies: [] });
		const showDialog = async (open: boolean) => {
			await act(async () => {
				root.render(<ClaudeAccountUsageMonitorDialog open={open} onOpenChange={() => undefined} />);
			});
		};
		await showDialog(true);
		expect(mockListHistory).not.toHaveBeenCalled();
		await act(async () => finishSnapshot());
		expect(document.body.textContent).toContain("未登录，已暂停监测");
		expect(document.body.textContent).not.toContain("等待首次采集读数");
		expect(document.body.textContent).not.toContain("dev@example.com");
		expect(mockReadSnapshot).toHaveBeenCalledTimes(1);
		expect(mockListHistory).toHaveBeenCalledTimes(2);
		await showDialog(false);
		await showDialog(true);
		expect(mockReadSnapshot).toHaveBeenCalledTimes(2);
		expect(mockListHistory).toHaveBeenCalledTimes(4);
	});

	it("缺少 CLI 时图标和说明均不提示正常采集", async () => {
		mockReadSnapshot.mockResolvedValue(makeSnapshot({ status: "claude_unavailable", latestReading: null }));
		mockListHistory.mockResolvedValue({ samples: [], anomalies: [] });
		await act(async () => {
			root.render(<ClaudeAccountUsageMonitorDialog open onOpenChange={() => undefined} />);
		});
		expect(document.body.textContent).toContain("未找到 Claude CLI");
		expect(document.body.textContent).not.toContain("等待首次采集读数");
		expect(document.body.querySelector("svg.text-status-orange")).not.toBeNull();
	});

	it("preserves unsaved settings drafts across background snapshot broadcasts and renders Extra Usage & anomaly note", async () => {
		const initialSnapshot = makeSnapshot();
		const currentReading = initialSnapshot.latestReading;
		if (!currentReading) {
			throw new Error("Expected latestReading in test snapshot");
		}
		const notedAnomaly: ClaudeAccountUsageAnomalyRecord = {
			anomalyId: "anom-note-1",
			detectedAtEpochMs: 1_797_180_400_000,
			previousSampledAtEpochMs: 1_797_180_100_000,
			accountUuid: "acct-1",
			emailAddress: "dev@example.com",
			summaryText: "无本机 Claude 任务但用量增长：5h 窗口: 5.0% → 9.0% (+4.0%)",
			dimensionDeltas: [],
			breakdownDeltas: [],
			previousReading: null,
			currentReading,
			localActivityEvidence: {
				windowStartEpochMs: 1_797_180_100_000,
				windowEndEpochMs: 1_797_180_400_000,
				graceWindowMs: 300_000,
				hasLocalClaudeActivity: false,
				kanbanActiveClaudeSessions: [],
				localTranscriptUsageFiles: [],
				nonProbeActiveClaudeProcessCount: 0,
				nonProbeIdleClaudeProcessCount: 0,
			},
			status: "acknowledged",
			acknowledgedAtEpochMs: 1_797_180_450_000,
			note: "来自手机端 Web Chat",
		};
		mockReadSnapshot.mockResolvedValue(initialSnapshot);
		mockListHistory.mockResolvedValue({ samples: [], anomalies: [notedAnomaly] });

		await act(async () => {
			observeClaudeAccountUsageMonitorSnapshot(initialSnapshot);
			root.render(<ClaudeAccountUsageMonitorDialog open onOpenChange={() => undefined} />);
			await Promise.resolve();
		});

		expect(document.body.textContent).toContain("Extra Usage 扣费");
		expect(document.body.textContent).toContain("$4.25");
		expect(document.body.textContent).toContain("备注：来自手机端 Web Chat");

		// Expand settings and modify interval input to "15".
		const settingsToggle = Array.from(document.body.querySelectorAll("button")).find((el) =>
			el.textContent?.includes("监测参数设置"),
		);
		await act(async () => {
			settingsToggle?.click();
		});

		const intervalInput = document.body.querySelector<HTMLInputElement>('input[aria-label="轮询间隔"]');
		expect(intervalInput?.value).toBe("5");

		const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		await act(async () => {
			nativeSetter?.call(intervalInput, "15");
			intervalInput?.dispatchEvent(new Event("input", { bubbles: true }));
			intervalInput?.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(intervalInput?.value).toBe("15");

		// Push a new background poll snapshot with unchanged settings -> draft MUST remain "15"!
		await act(async () => {
			observeClaudeAccountUsageMonitorSnapshot(
				makeSnapshot({ updatedAtEpochMs: initialSnapshot.updatedAtEpochMs + 60_000 }),
			);
			await Promise.resolve();
		});
		expect(intervalInput?.value).toBe("15");
	});

	it("disables manual poll button during active 429 rate-limit backoff", async () => {
		const rateLimitedSnapshot = makeSnapshot({
			status: "rate_limited",
			backoffUntilEpochMs: Date.now() + 15 * 60_000,
			lastErrorMessage: "HTTP 429 Too Many Requests",
		});
		mockReadSnapshot.mockResolvedValue(rateLimitedSnapshot);
		mockListHistory.mockResolvedValue({ samples: [], anomalies: [] });

		await act(async () => {
			observeClaudeAccountUsageMonitorSnapshot(rateLimitedSnapshot);
			root.render(<ClaudeAccountUsageMonitorDialog open onOpenChange={() => undefined} />);
			await Promise.resolve();
		});

		const backoffButton = Array.from(document.body.querySelectorAll("button")).find((el) =>
			el.textContent?.includes("限流退避中"),
		);
		expect(backoffButton).toBeTruthy();
		expect(backoffButton?.disabled).toBe(true);
	});
});
