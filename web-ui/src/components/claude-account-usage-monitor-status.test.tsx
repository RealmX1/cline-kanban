import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ClaudeAccountUsageAnomalyRecord,
	ClaudeAccountUsageMonitorListHistoryRequest,
	ClaudeAccountUsageMonitorListHistoryResponse,
	RuntimeClaudeAccountUsageMonitorSnapshot,
} from "@/runtime/types";
import {
	observeClaudeAccountUsageMonitorSnapshot,
	resetClaudeAccountUsageMonitorStoreForTests,
} from "@/stores/claude-account-usage-monitor-store";

const mockReadSnapshot = vi.fn<() => Promise<RuntimeClaudeAccountUsageMonitorSnapshot>>();
const mockListHistory =
	vi.fn<
		(input: ClaudeAccountUsageMonitorListHistoryRequest) => Promise<ClaudeAccountUsageMonitorListHistoryResponse>
	>();
const mockPollNow = vi.fn();
const mockUpdateSettings = vi.fn();
const mockAcknowledgeAnomaly = vi.fn();
const mockAcknowledgeAllAnomalies = vi.fn();

vi.mock("@/runtime/claude-account-usage-monitor-query", () => ({
	readClaudeAccountUsageMonitorSnapshot: () => mockReadSnapshot(),
	listClaudeAccountUsageMonitorHistory: (input: ClaudeAccountUsageMonitorListHistoryRequest) => mockListHistory(input),
	pollClaudeAccountUsageMonitorNow: (input: unknown) => mockPollNow(input),
	updateClaudeAccountUsageMonitorSettings: (patch: unknown) => mockUpdateSettings(patch),
	acknowledgeClaudeAccountUsageAnomaly: (input: unknown) => mockAcknowledgeAnomaly(input),
	acknowledgeAllClaudeAccountUsageAnomalies: (input: unknown) => mockAcknowledgeAllAnomalies(input),
}));

import { ClaudeAccountUsageMonitorDialog } from "@/components/claude-account-usage-monitor-dialog";
import { DeviceUsageLine } from "@/components/peer-kanban-instance-management/device-account-usage";
import { useClaudeAccountUsageMonitorSnapshot } from "@/stores/claude-account-usage-monitor-store";

function LocalUsageHarness() {
	const snapshot = useClaudeAccountUsageMonitorSnapshot();
	const [open, setOpen] = useState(false);
	if (!snapshot) return null;
	const reading = snapshot.latestReading;
	return (
		<>
			<DeviceUsageLine
				deviceName="本机"
				shared={[]}
				open={() => setOpen(true)}
				account={{
					providerId: "claude",
					accountFingerprint: null,
					maskedEmail: null,
					planTier: null,
					sampledAtEpochMs: reading?.fetchedAtEpochMs ?? null,
					fiveHour: reading?.fiveHour ?? null,
					sevenDay: reading?.sevenDay ?? null,
					monitor: { status: snapshot.status, openAnomalyCount: snapshot.openAnomalyCount, latestAnomaly: null },
				}}
			/>
			<ClaudeAccountUsageMonitorDialog open={open} onOpenChange={setOpen} />
		</>
	);
}

import { TooltipProvider } from "@/components/ui/tooltip";

function makeAnomaly(status: "open" | "acknowledged" = "open"): ClaudeAccountUsageAnomalyRecord {
	return {
		anomalyId: "anom-ui-1",
		detectedAtEpochMs: 1_797_180_500_000,
		previousSampledAtEpochMs: 1_797_180_200_000,
		accountUuid: "acct-1",
		emailAddress: "dev@example.com",
		summaryText: "无本机 Claude 任务但用量增长：本周全模型额度: 22.5% → 24.0% (+1.5%)",
		dimensionDeltas: [
			{
				dimensionKey: "seven_day",
				dimensionLabel: "本周全模型额度",
				unit: "percent",
				beforeValue: 22.5,
				afterValue: 24.0,
				deltaValue: 1.5,
				windowResetDetected: false,
			},
		],
		breakdownDeltas: [
			{
				key: "chat",
				displayName: "Chat",
				beforePercentOfLimit: 1.0,
				afterPercentOfLimit: 2.5,
				deltaPercentOfLimit: 1.5,
			},
		],
		previousReading: null,
		currentReading: {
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
			extraUsageSpend: null,
		},
		localActivityEvidence: {
			windowStartEpochMs: 1_797_180_200_000,
			windowEndEpochMs: 1_797_180_500_000,
			graceWindowMs: 300_000,
			hasLocalClaudeActivity: false,
			kanbanActiveClaudeSessions: [],
			localTranscriptUsageFiles: [],
			nonProbeActiveClaudeProcessCount: 0,
			nonProbeIdleClaudeProcessCount: 1,
		},
		status,
		acknowledgedAtEpochMs: status === "acknowledged" ? 1_797_180_600_000 : null,
		note: null,
	};
}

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
			sevenDayBreakdown: [
				{ key: "claude_code", displayName: "Claude Code", percentOfLimit: 21.5, sharePercent: 89.6 },
				{ key: "chat", displayName: "Chat", percentOfLimit: 2.5, sharePercent: 10.4 },
			],
			extraUsageSpend: null,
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

describe("ClaudeAccountUsageMonitorStatus & Dialog", () => {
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

	it("暂停后保留该设备未确认数，不显示旧读数", () => {
		act(() => {
			observeClaudeAccountUsageMonitorSnapshot(makeSnapshot({ status: "disabled", openAnomalyCount: 2 }));
			root.render(<LocalUsageHarness />);
		});
		expect(container.textContent).toContain("监测已暂停");
		expect(container.textContent).not.toContain("%");
		expect(container.querySelector('[data-testid="claude-account-usage-monitor-anomaly-badge"]')?.textContent).toBe(
			"2",
		);
	});

	it("未登录时显示暂停，隐藏旧缓存中的用量", () => {
		act(() => {
			observeClaudeAccountUsageMonitorSnapshot(makeSnapshot({ status: "auth_required", openAnomalyCount: 1 }));
			root.render(
				<TooltipProvider>
					<LocalUsageHarness />
				</TooltipProvider>,
			);
		});
		expect(container.textContent).toContain("未登录 · 已暂停");
		expect(container.textContent).not.toContain("%");
		expect(container.querySelector('[data-testid="claude-account-usage-monitor-anomaly-badge"]')).toBeNull();
	});

	it("未登录期间即使开窗刷新快照失败，也可中性查看旧告警且不提示当前异常", async () => {
		const previous = makeAnomaly("open");
		mockReadSnapshot.mockRejectedValueOnce(new Error("状态暂不可读"));
		mockListHistory.mockResolvedValue({ samples: [], anomalies: [previous] });
		act(() => {
			observeClaudeAccountUsageMonitorSnapshot(
				makeSnapshot({ status: "auth_required", latestReading: null, openAnomalyCount: 1 }),
			);
			root.render(
				<TooltipProvider>
					<LocalUsageHarness />
				</TooltipProvider>,
			);
		});
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[aria-label^="查看本机 Claude 异常监测"]')?.click();
		});
		expect(document.body.textContent).toContain("历史异常记录");
		expect(document.body.textContent).toContain(previous.summaryText);
		expect(document.body.textContent).toContain("未确认");
		expect(document.body.textContent).not.toContain("全部确认");
		expect(document.body.querySelector('[class*="status-red"]')).toBeNull();
	});

	it("旧 5 小时提醒只在历史可见，设备行的周额度缺失时不借用 5 小时用量", async () => {
		const snapshot = makeSnapshot();
		if (!snapshot.latestReading) throw new Error("缺少样本");
		snapshot.latestReading.sevenDay = null;
		const legacy: ClaudeAccountUsageAnomalyRecord = {
			...makeAnomaly(),
			status: "historical",
			summaryText: "旧 5h 窗口增长",
		};
		mockReadSnapshot.mockResolvedValue(snapshot);
		mockListHistory.mockImplementation(async ({ anomalyStatus }) => ({
			samples: [],
			anomalies: anomalyStatus === "open" ? [] : [legacy],
		}));
		act(() => {
			observeClaudeAccountUsageMonitorSnapshot(snapshot);
			root.render(
				<TooltipProvider>
					<LocalUsageHarness />
				</TooltipProvider>,
			);
		});
		expect(container.textContent).toContain("周 暂无");
		expect(container.textContent).toContain("5h 12.5%");
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[aria-label^="查看本机 Claude 异常监测"]')?.click();
		});
		expect(document.body.textContent).toContain("仅历史记录");
		expect(document.body.textContent).toContain("本周全模型用量暂无读数");
		expect(document.body.textContent).not.toContain("全部确认");
		expect(document.body.textContent).not.toContain("确认已阅");
		expect(document.body.querySelector('[class*="status-red"]')).toBeNull();
	});

	it("renders healthy usage percentages in device row and displays red badge when open anomalies arrive via WebSocket push", () => {
		const healthySnapshot = makeSnapshot();
		act(() => {
			observeClaudeAccountUsageMonitorSnapshot(healthySnapshot);
			root.render(
				<TooltipProvider>
					<LocalUsageHarness />
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[data-agent-brand-icon="claude"]')).not.toBeNull();
		expect(container.textContent).toContain("5h 12.5%");
		expect(container.textContent).toContain("周 24.0%");
		expect(container.querySelector('[data-testid="claude-account-usage-monitor-anomaly-badge"]')).toBeNull();

		// Push an open anomaly snapshot -> red badge appears immediately.
		const anomaly = makeAnomaly("open");
		act(() => {
			observeClaudeAccountUsageMonitorSnapshot(
				makeSnapshot({
					openAnomalyCount: 1,
					latestOpenAnomaly: anomaly,
					updatedAtEpochMs: healthySnapshot.updatedAtEpochMs + 1_000,
				}),
			);
		});

		const badge = container.querySelector('[data-testid="claude-account-usage-monitor-anomaly-badge"]');
		expect(badge?.textContent).toBe("1");
	});

	it("opens detail dialog showing anomaly evidence and acknowledges an open anomaly", async () => {
		const anomaly = makeAnomaly("open");
		const snapshotWithAnomaly = makeSnapshot({
			openAnomalyCount: 1,
			latestOpenAnomaly: anomaly,
			updatedAtEpochMs: 1_797_180_600_000,
		});
		const snapshotAfterAck = makeSnapshot({
			openAnomalyCount: 0,
			latestOpenAnomaly: null,
			updatedAtEpochMs: 1_797_180_700_000,
		});

		mockReadSnapshot.mockResolvedValue(snapshotWithAnomaly);
		mockListHistory.mockResolvedValue({
			samples: [],
			anomalies: [anomaly],
		});
		mockAcknowledgeAnomaly.mockResolvedValue({
			updated: true,
			anomaly: makeAnomaly("acknowledged"),
			snapshot: snapshotAfterAck,
		});

		act(() => {
			observeClaudeAccountUsageMonitorSnapshot(snapshotWithAnomaly);
			root.render(
				<TooltipProvider>
					<LocalUsageHarness />
				</TooltipProvider>,
			);
		});

		const button = container.querySelector<HTMLButtonElement>('[aria-label^="查看本机 Claude 异常监测"]');
		await act(async () => {
			button?.click();
			await Promise.resolve();
		});

		expect(document.body.textContent).toContain("本机 Claude 账号用量异常监测");
		expect(document.body.textContent).toContain("本周全模型额度");
		expect(document.body.textContent).not.toContain("5 小时窗口 (Current session)");
		expect(document.body.textContent).toContain("纯空闲挂机进程 1");

		const ackButton = Array.from(document.body.querySelectorAll("button")).find((el) =>
			el.textContent?.includes("确认已阅"),
		);
		expect(ackButton).toBeTruthy();

		await act(async () => {
			ackButton?.click();
			await Promise.resolve();
		});

		expect(mockAcknowledgeAnomaly).toHaveBeenCalledWith({
			anomalyId: "anom-ui-1",
			status: "acknowledged",
		});
		expect(container.querySelector('[data-testid="claude-account-usage-monitor-anomaly-badge"]')).toBeNull();
	});
});
