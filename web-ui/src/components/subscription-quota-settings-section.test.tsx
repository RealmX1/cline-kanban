import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubscriptionQuotaSettingsSection } from "@/components/subscription-quota-settings-section";
import type {
	SubscriptionQuotaForecastSnapshot,
	SubscriptionQuotaNotificationChannelRedacted,
	SubscriptionQuotaObserverSettings,
} from "@/runtime/types";

const queryMocks = vi.hoisted(() => ({
	fetchGatedSubscriptionQuotaForecast: vi.fn(),
	fetchSubscriptionQuotaDiagnosticsSnapshot: vi.fn(),
	refreshSubscriptionQuotaNow: vi.fn(),
	fetchSubscriptionQuotaSettings: vi.fn(),
	saveSubscriptionQuotaSettings: vi.fn(),
	listSubscriptionQuotaNotificationChannels: vi.fn(),
	saveSubscriptionQuotaNotificationChannel: vi.fn(),
	deleteSubscriptionQuotaNotificationChannel: vi.fn(),
	testSubscriptionQuotaNotificationChannel: vi.fn(),
}));

vi.mock("@/runtime/subscription-quota-query", () => queryMocks);

const NOW = 1_797_100_000_000;

const defaultSettings: SubscriptionQuotaObserverSettings = {
	enabled: true,
	defaultKOn: 1.75,
	hysteresisDelta: 0.2,
	minRemainingTopRatio: 0.05,
	activationHoldMs: 5 * 60_000,
	deactivationHoldMs: 15 * 60_000,
	urgentSlackRatioThreshold: 1.25,
	providerKOnOverrides: {},
	resetCreditBypassEnabled: true,
	resetCreditWarnHours: 24,
	resetCreditUrgentHours: 6,
	resetCreditCriticalHours: 1,
	singleWindowFallbackEnabled: true,
	showSuppressedRawInGuiDiagnostics: false,
};

const rawDiagnosticsSnapshot: SubscriptionQuotaForecastSnapshot = {
	generatedAtEpochMs: NOW,
	mode: "diagnostics_raw",
	anySurfaced: false,
	highestVisibilityState: "suppressed",
	accounts: [
		{
			providerId: "codex",
			accountFingerprint: "abcdef1234567890",
			planTierLabel: "pro",
			visibilityState: "suppressed",
			pools: [
				{
					poolId: "default",
					poolLabel: "Codex Subscription",
					visibilityState: "suppressed",
					detail: {
						gating: {
							slackRatioRho: 3.45,
							remainingSecondaryCombinedTopShare: 3.1,
							remainingTopShare: 0.9,
							kOn: 1.75,
							kOff: 1.95,
							minRemainingTopRatio: 0.05,
							alphaSec: 0.12,
							alphaSampleCount: 3,
							calibrationStatus: "calibrated",
							triggerReasons: [],
						},
						topWindow: {
							windowId: "codex-weekly",
							label: "Weekly Limit",
							kind: "weekly",
							usedPercent: 10,
							remainingPercent: 90,
							windowMinutes: 10_080,
							resetsAtEpochMs: NOW + 120 * 3_600_000,
							resetDescription: null,
						},
						secondaryWindow: {
							windowId: "codex-5h",
							label: "5h Window",
							kind: "session_5h",
							usedPercent: 20,
							remainingPercent: 80,
							windowMinutes: 300,
							resetsAtEpochMs: NOW + 3 * 3_600_000,
							resetDescription: null,
						},
						intermediateWindows: [],
						paces: {
							currentSessionTopPercentPerHour: null,
							currentSessionSecondaryPercentPerHour: null,
							sessionPaceConfidence: "insufficient_window",
							rollingShortSecondaryPercentPerHour: null,
							rollingLongTopPercentPerHour: null,
						},
						forecasts: {
							expectedSecondaryUsagePercentAtReset: { bySessionPace: null, byRollingPace: null },
							expectedTopUsagePercentAtResetByRollingPace: null,
							expectedTopUnburnedWastePercentAtReset: null,
							estimatedMsToSecondaryCapBySessionPace: null,
							estimatedMsToSecondaryCapByRollingPace: null,
						},
						resetCredits: [],
						overflowBalance: null,
						provenance: {
							sampledAtEpochMs: NOW,
							stalenessMs: 0,
							isStale: false,
							sourceKind: "active_rpc",
							samplingInstanceId: "m2-max",
						},
					},
				},
			],
			updatedAtEpochMs: NOW,
			samplingInstanceId: "m2-max",
			isLocalPollerLeader: true,
		},
	],
};

describe("SubscriptionQuotaSettingsSection (F23 always-accessible human settings)", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		for (const fn of Object.values(queryMocks)) {
			fn.mockReset();
		}
		queryMocks.fetchSubscriptionQuotaSettings.mockResolvedValue(defaultSettings);
		queryMocks.saveSubscriptionQuotaSettings.mockImplementation(async (s) => s);
		queryMocks.fetchGatedSubscriptionQuotaForecast.mockResolvedValue({
			generatedAtEpochMs: NOW,
			mode: "gated",
			anySurfaced: false,
			highestVisibilityState: "suppressed",
			accounts: [],
		});
		queryMocks.fetchSubscriptionQuotaDiagnosticsSnapshot.mockResolvedValue(rawDiagnosticsSnapshot);
		queryMocks.listSubscriptionQuotaNotificationChannels.mockResolvedValue([]);
		queryMocks.saveSubscriptionQuotaNotificationChannel.mockResolvedValue({
			id: "ch-1",
			name: "Ops Discord",
			kind: "discord_webhook",
			enabled: true,
			redactedWebhookUrl: "https://discord.com/api/***",
			cooldownMs: 15 * 60_000,
			lastDeliveredAtEpochMs: null,
			lastError: null,
		} satisfies SubscriptionQuotaNotificationChannelRedacted);
		queryMocks.testSubscriptionQuotaNotificationChannel.mockResolvedValue({ ok: true, error: null });
		queryMocks.deleteSubscriptionQuotaNotificationChannel.mockResolvedValue({ deleted: true });

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("allows human operators to toggle enabled, inspect raw suppressed diagnostics, and manage Discord webhooks even when top-bar pill is suppressed", async () => {
		await act(async () => {
			root.render(<SubscriptionQuotaSettingsSection open={true} disabled={false} />);
			await Promise.resolve();
		});

		expect(queryMocks.fetchSubscriptionQuotaSettings).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("订阅配额节拍与 Quota-Blind 隔离");
		expect(container.textContent).toContain("k = 1.75×");

		// Toggle enabled switch off
		const switchBtn = container.querySelector<HTMLButtonElement>('button[aria-label="启用订阅配额节拍监测"]');
		expect(switchBtn).not.toBeNull();
		await act(async () => {
			switchBtn?.click();
			await Promise.resolve();
		});
		expect(queryMocks.saveSubscriptionQuotaSettings).toHaveBeenCalledWith(
			expect.objectContaining({ enabled: false }),
		);

		// Open raw diagnostics view to inspect suppressed Codex pool
		const diagBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("查看原始诊断"),
		);
		expect(diagBtn).toBeDefined();
		await act(async () => {
			diagBtn?.click();
			await Promise.resolve();
		});
		expect(queryMocks.fetchSubscriptionQuotaDiagnosticsSnapshot).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("日常静默（未达门槛）");
		expect(container.textContent).toContain("ρ=3.45");
		expect(container.textContent).toContain("Working Agent 不可访问");

		// Add Discord webhook channel
		queryMocks.listSubscriptionQuotaNotificationChannels.mockResolvedValueOnce([
			{
				id: "ch-1",
				name: "Ops Discord",
				kind: "discord_webhook",
				enabled: true,
				redactedWebhookUrl: "https://discord.com/api/***",
				cooldownMs: 15 * 60_000,
				lastDeliveredAtEpochMs: null,
				lastError: null,
			},
		]);
		const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="外部通知通道名称"]');
		const urlInput = container.querySelector<HTMLInputElement>('input[aria-label="外部通知 Webhook URL"]');
		const addBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("添加通道"),
		);
		expect(nameInput && urlInput && addBtn).toBeTruthy();
		const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		await act(async () => {
			valueSetter?.call(nameInput, "Ops Discord");
			nameInput?.dispatchEvent(new Event("input", { bubbles: true }));
			valueSetter?.call(urlInput, "https://discord.com/api/webhooks/123/secret");
			urlInput?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			addBtn?.click();
			await Promise.resolve();
		});
		expect(queryMocks.saveSubscriptionQuotaNotificationChannel).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "Ops Discord",
				kind: "discord_webhook",
				webhookUrl: "https://discord.com/api/webhooks/123/secret",
			}),
		);
		expect(container.textContent).toContain("Ops Discord");
	});
});
