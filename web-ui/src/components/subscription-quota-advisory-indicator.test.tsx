import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	formatSubscriptionQuotaGatingBadge,
	SubscriptionQuotaAdvisoryIndicator,
} from "@/components/subscription-quota-advisory-indicator";
import type { SubscriptionQuotaForecastSnapshot, SubscriptionQuotaPoolProjection } from "@/runtime/types";
import {
	notifySubscriptionQuotaForecastInvalidated,
	observeSubscriptionQuotaForecastSnapshot,
	resetSubscriptionQuotaForecastStore,
} from "@/stores/subscription-quota-forecast-store";

const fetchGatedForecastMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/subscription-quota-query", () => ({
	fetchGatedSubscriptionQuotaForecast: fetchGatedForecastMock,
	fetchSubscriptionQuotaSettings: vi.fn(async () => ({
		enabled: true,
		defaultKOn: 1.75,
		hysteresisExitDelta: 0.2,
		minRemainingTopRatio: 0.05,
		providerOverrides: {},
	})),
	saveSubscriptionQuotaSettings: vi.fn(async (s) => s),
	listSubscriptionQuotaNotificationChannels: vi.fn(async () => []),
	saveSubscriptionQuotaNotificationChannel: vi.fn(async () => ({})),
	deleteSubscriptionQuotaNotificationChannel: vi.fn(async () => ({ deleted: true })),
	testSubscriptionQuotaNotificationChannel: vi.fn(async () => ({ ok: true, error: null })),
	refreshSubscriptionQuotaNow: vi.fn(async () => suppressedSnapshot),
}));

const NOW = 1_797_100_000_000;

const suppressedSnapshot: SubscriptionQuotaForecastSnapshot = {
	generatedAtEpochMs: NOW,
	mode: "gated",
	anySurfaced: false,
	highestVisibilityState: "suppressed",
	accounts: [
		{
			providerId: "codex",
			accountFingerprint: "abcdef1234567890",
			planTierLabel: "pro",
			visibilityState: "suppressed",
			pools: [{ poolId: "default", poolLabel: "Codex Subscription", visibilityState: "suppressed" }],
			updatedAtEpochMs: NOW,
			samplingInstanceId: "m2-max",
			isLocalPollerLeader: true,
		},
	],
};

const baseSurfacedPool: SubscriptionQuotaPoolProjection = {
	poolId: "default",
	poolLabel: "Codex Subscription",
	visibilityState: "urgent_reset_credit",
	detail: {
		gating: {
			slackRatioRho: 1.53,
			remainingSecondaryCombinedTopShare: 0.996,
			remainingTopShare: 0.65,
			kOn: 1.75,
			kOff: 1.95,
			minRemainingTopRatio: 0.05,
			alphaSec: 0.12,
			alphaSampleCount: 4,
			calibrationStatus: "calibrated",
			triggerReasons: ["top_slower_than_secondary_cap", "reset_credit_expiring"],
		},
		topWindow: {
			windowId: "codex-weekly",
			label: "Weekly Limit",
			kind: "weekly",
			usedPercent: 35,
			remainingPercent: 65,
			windowMinutes: 10_080,
			resetsAtEpochMs: NOW + 40 * 3_600_000,
			resetDescription: null,
		},
		secondaryWindow: {
			windowId: "codex-5h",
			label: "5h Window",
			kind: "session_5h",
			usedPercent: 30,
			remainingPercent: 70,
			windowMinutes: 300,
			resetsAtEpochMs: NOW + 2 * 3_600_000,
			resetDescription: null,
		},
		intermediateWindows: [],
		paces: {
			currentSessionTopPercentPerHour: 1.2,
			currentSessionSecondaryPercentPerHour: 10,
			sessionPaceConfidence: "normal",
			rollingShortSecondaryPercentPerHour: 9,
			rollingLongTopPercentPerHour: 0.5,
		},
		forecasts: {
			expectedSecondaryUsagePercentAtReset: { bySessionPace: 50, byRollingPace: 48 },
			expectedTopUsagePercentAtResetByRollingPace: 55,
			expectedTopUnburnedWastePercentAtReset: 45,
			estimatedMsToSecondaryCapBySessionPace: 7 * 3_600_000,
			estimatedMsToSecondaryCapByRollingPace: 7.7 * 3_600_000,
		},
		resetCredits: [
			{
				creditId: "rc-1",
				kind: "full_reset",
				scope: "both",
				status: "available",
				expiresAtEpochMs: NOW + 2 * 3_600_000,
				grantedAtEpochMs: NOW - 10 * 86_400_000,
				remainingMs: 2 * 3_600_000,
				urgencyTier: "urgent_6h",
				redeemableByHumanOnly: true,
			},
		],
		overflowBalance: null,
		provenance: {
			sampledAtEpochMs: NOW,
			stalenessMs: 0,
			isStale: false,
			sourceKind: "active_rpc",
			samplingInstanceId: "m2-max",
		},
	},
};

const surfacedSnapshot: SubscriptionQuotaForecastSnapshot = {
	generatedAtEpochMs: NOW,
	mode: "gated",
	anySurfaced: true,
	highestVisibilityState: "urgent_reset_credit",
	accounts: [
		{
			providerId: "codex",
			accountFingerprint: "abcdef1234567890",
			planTierLabel: "pro",
			visibilityState: "urgent_reset_credit",
			pools: [baseSurfacedPool],
			updatedAtEpochMs: NOW,
			samplingInstanceId: "m2-max",
			isLocalPollerLeader: true,
		},
	],
};

describe("SubscriptionQuotaAdvisoryIndicator", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		fetchGatedForecastMock.mockReset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		resetSubscriptionQuotaForecastStore();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		resetSubscriptionQuotaForecastStore();
	});

	it("renders nothing when all accounts are suppressed (zero visual noise)", () => {
		act(() => {
			observeSubscriptionQuotaForecastSnapshot(suppressedSnapshot);
			root.render(<SubscriptionQuotaAdvisoryIndicator isMobile={false} />);
		});
		expect(container.innerHTML).toBe("");
	});

	it("surfaces the compact pill and dialog with ResetCredit human-only notice when threshold triggers", () => {
		act(() => {
			observeSubscriptionQuotaForecastSnapshot(surfacedSnapshot);
			root.render(<SubscriptionQuotaAdvisoryIndicator isMobile={false} />);
		});
		const trigger = container.querySelector(
			'[data-testid="subscription-quota-advisory-pill"]',
		) as HTMLButtonElement | null;
		expect(trigger).not.toBeNull();
		expect(trigger?.querySelector('[data-agent-brand-icon="codex"]')).not.toBeNull();
		expect(trigger?.textContent).toContain("65%");
		expect(trigger?.getAttribute("aria-label")).toContain("Codex");
		expect(trigger?.getAttribute("aria-label")).toContain("ResetCredit 临期");
		expect(trigger?.querySelector("svg.lucide-flame")).not.toBeNull();

		act(() => {
			trigger?.click();
		});
		expect(document.body.textContent).toContain("订阅配额节拍提醒");
		expect(document.body.textContent).toContain("ρ=1.53 ≤ 1.75");
		expect(document.body.textContent).toContain("仅人工决定，绝不自动消耗");
	});

	it("renders provider brand icon on mobile trigger and deduplicated brand icons for multi-pool alerts", () => {
		act(() => {
			observeSubscriptionQuotaForecastSnapshot(surfacedSnapshot);
			root.render(<SubscriptionQuotaAdvisoryIndicator isMobile />);
		});
		const mobileTrigger = container.querySelector('[data-testid="subscription-quota-advisory-pill"]');
		expect(mobileTrigger?.querySelector('[data-agent-brand-icon="codex"]')).not.toBeNull();
		expect(mobileTrigger?.textContent).toBe("");

		const multiPoolSnapshot: SubscriptionQuotaForecastSnapshot = {
			...surfacedSnapshot,
			accounts: [
				...surfacedSnapshot.accounts,
				{
					...surfacedSnapshot.accounts[0]!,
					providerId: "antigravity",
					accountFingerprint: "acct-agy-1",
					pools: [{ ...baseSurfacedPool, poolId: "gemini", poolLabel: "Gemini Models" }],
				},
			],
		};
		act(() => {
			observeSubscriptionQuotaForecastSnapshot(multiPoolSnapshot);
			root.render(<SubscriptionQuotaAdvisoryIndicator isMobile={false} />);
		});
		const multiTrigger = container.querySelector('[data-testid="subscription-quota-advisory-pill"]');
		expect(multiTrigger?.querySelector('[data-agent-brand-icon="codex"]')).not.toBeNull();
		expect(multiTrigger?.querySelector('[data-agent-brand-icon="antigravity"]')).not.toBeNull();
		expect(multiTrigger?.textContent).toBe("2");
	});

	it("提醒消退后保留打开的面板并清除旧数据，关闭后隐藏入口", () => {
		act(() => {
			observeSubscriptionQuotaForecastSnapshot(surfacedSnapshot);
			root.render(<SubscriptionQuotaAdvisoryIndicator isMobile={false} />);
		});
		act(() => container.querySelector<HTMLButtonElement>("button")?.click());
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog).toBeTruthy();
		act(() => observeSubscriptionQuotaForecastSnapshot({ ...suppressedSnapshot, generatedAtEpochMs: NOW + 1 }));
		expect(document.querySelector('[role="dialog"]')).toBe(dialog);
		expect(dialog?.textContent).toContain("当前没有需要显示的配额提醒");
		expect(dialog?.textContent).not.toContain("仅人工决定");
		act(() => dialog?.querySelector<HTMLButtonElement>('[aria-label="Close"]')?.click());
		expect(container.innerHTML).toBe("");
	});
	it("F24: formats accurate gating badge for hysteresis band and ResetCredit bypass without false inequalities", () => {
		const baseDetail = baseSurfacedPool.detail;
		if (!baseDetail) throw new Error("Expected detail");

		// Hysteresis band (kOn=1.75 < rho=1.85 < kOff=1.95)
		const hysteresisPool: SubscriptionQuotaPoolProjection = {
			...baseSurfacedPool,
			visibilityState: "surfaced",
			detail: {
				...baseDetail,
				gating: {
					...baseDetail.gating,
					slackRatioRho: 1.85,
					triggerReasons: ["top_slower_than_secondary_cap"],
				},
			},
		};
		expect(formatSubscriptionQuotaGatingBadge(hysteresisPool)).toBe("ρ=1.85（滞回 < 1.95）");

		// ResetCredit-only bypass (rho=2.80 > kOn=1.75): MUST NEVER say `2.80 ≤ 1.75`!
		const creditBypassPool: SubscriptionQuotaPoolProjection = {
			...baseSurfacedPool,
			visibilityState: "urgent_reset_credit",
			detail: {
				...baseDetail,
				gating: {
					...baseDetail.gating,
					slackRatioRho: 2.8,
					triggerReasons: ["reset_credit_expiring"],
				},
			},
		};
		const creditBadge = formatSubscriptionQuotaGatingBadge(creditBypassPool);
		expect(creditBadge).toBe("ResetCredit 临期（ρ=2.80）");
		expect(creditBadge).not.toContain("≤");
	});

	it("F02: fetches gated forecast over authenticated tRPC when shared WebSocket broadcasts revision invalidation", async () => {
		fetchGatedForecastMock.mockResolvedValueOnce(surfacedSnapshot);
		act(() => {
			root.render(<SubscriptionQuotaAdvisoryIndicator isMobile={false} />);
		});
		expect(container.innerHTML).toBe("");

		await act(async () => {
			notifySubscriptionQuotaForecastInvalidated(1);
			await Promise.resolve();
		});
		expect(fetchGatedForecastMock).toHaveBeenCalledTimes(1);
		expect(container.querySelector('[data-testid="subscription-quota-advisory-pill"]')).not.toBeNull();
	});

	it("differentiates urgent vs urgent_reset_credit badges on mobile and refreshes countdown on hover/focus", () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(NOW);
			const urgentSnapshot: SubscriptionQuotaForecastSnapshot = {
				...surfacedSnapshot,
				highestVisibilityState: "urgent",
				accounts: [
					{
						...surfacedSnapshot.accounts[0]!,
						visibilityState: "urgent",
						pools: [{ ...baseSurfacedPool, visibilityState: "urgent" }],
					},
				],
			};
			act(() => {
				observeSubscriptionQuotaForecastSnapshot(urgentSnapshot);
				root.render(<SubscriptionQuotaAdvisoryIndicator isMobile />);
			});
			const trigger = container.querySelector<HTMLButtonElement>('[data-testid="subscription-quota-advisory-pill"]');
			expect(trigger?.querySelector(".bg-status-orange")).not.toBeNull();
			expect(trigger?.querySelector(".bg-status-red")).toBeNull();
			expect(trigger?.getAttribute("aria-label")).toContain("Weekly Limit 余 65%");
			expect(trigger?.getAttribute("aria-label")).toContain("重置 1d 16h");

			vi.setSystemTime(NOW + 2 * 3_600_000);
			act(() => {
				trigger?.focus();
			});
			expect(trigger?.getAttribute("aria-label")).toContain("重置 1d 14h");
		} finally {
			vi.useRealTimers();
		}
	});
});
