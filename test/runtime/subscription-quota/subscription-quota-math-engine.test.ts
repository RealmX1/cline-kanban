import { describe, expect, it } from "vitest";
import {
	type SubscriptionQuotaObserverSettings,
	type SubscriptionQuotaRawPoolObservation,
	subscriptionQuotaObserverSettingsSchema,
} from "../../../src/core/subscription-quota-contract";
import {
	createInitialPoolTrackerState,
	evaluateSubscriptionQuotaPoolProjection,
	updateAlphaCalibration,
} from "../../../src/subscription-quota/subscription-quota-math-engine";

const HOUR_MS = 60 * 60_000;
const BASE_NOW = 1_797_100_000_000;

function makeSettings(overrides: Partial<SubscriptionQuotaObserverSettings> = {}): SubscriptionQuotaObserverSettings {
	return subscriptionQuotaObserverSettingsSchema.parse({
		defaultKOn: 1.75,
		hysteresisDelta: 0.2,
		minRemainingTopRatio: 0.05,
		activationHoldMs: 0,
		deactivationHoldMs: 15 * 60_000,
		...overrides,
	});
}

function makeRawPool(
	overrides: Partial<SubscriptionQuotaRawPoolObservation> = {},
): SubscriptionQuotaRawPoolObservation {
	return {
		poolId: "default",
		poolLabel: "Subscription Pool",
		topWindow: {
			windowId: "top",
			label: "Weekly Limit",
			kind: "weekly",
			usedPercent: 10,
			remainingPercent: 90,
			windowMinutes: 10_080,
			resetsAtEpochMs: BASE_NOW + 144 * HOUR_MS,
			resetDescription: null,
		},
		secondaryWindow: {
			windowId: "sec",
			label: "5h Window",
			kind: "session_5h",
			usedPercent: 20,
			remainingPercent: 80,
			windowMinutes: 300,
			resetsAtEpochMs: BASE_NOW + 3 * HOUR_MS,
			resetDescription: null,
		},
		intermediateWindows: [],
		resetCredits: [],
		overflowBalance: null,
		status: "ok",
		error: null,
		failureKind: null,
		retryAtEpochMs: null,
		...overrides,
	};
}

describe("subscription-quota-math-engine", () => {
	it("S1: suppresses Codex early in the week when top limit is the tighter constraint (zero noise + omitted detail)", () => {
		const res = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeRawPool(),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});

		expect(res.projection.visibilityState).toBe("suppressed");
		expect(res.projection.detail).toBeUndefined();

		const diag = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeRawPool(),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "diagnostics_raw",
		});
		expect(diag.projection.detail?.gating.slackRatioRho).toBeCloseTo(3.87, 1);
	});

	it("S2: surfaces Codex late in the week when top depletion lags behind combined secondary window capacity * k", () => {
		const rawPool = makeRawPool({
			topWindow: {
				windowId: "codex-weekly",
				label: "Weekly Limit",
				kind: "weekly",
				usedPercent: 35,
				remainingPercent: 65,
				windowMinutes: 10_080,
				resetsAtEpochMs: BASE_NOW + 40 * HOUR_MS,
				resetDescription: null,
			},
			secondaryWindow: {
				windowId: "codex-5h",
				label: "5h Window",
				kind: "session_5h",
				usedPercent: 30,
				remainingPercent: 70,
				windowMinutes: 300,
				resetsAtEpochMs: BASE_NOW + 2 * HOUR_MS,
				resetDescription: null,
			},
		});
		const res = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool,
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});

		expect(res.projection.visibilityState).toBe("surfaced");
		expect(res.projection.detail?.gating.slackRatioRho).toBeCloseTo(1.53, 1);
		expect(res.projection.detail?.gating.triggerReasons).toContain("top_slower_than_secondary_cap");
	});

	it("S3: suppresses heavy Codex user late in the week who already spent 85% weekly quota", () => {
		const rawPool = makeRawPool({
			topWindow: {
				windowId: "codex-weekly",
				label: "Weekly Limit",
				kind: "weekly",
				usedPercent: 85,
				remainingPercent: 15,
				windowMinutes: 10_080,
				resetsAtEpochMs: BASE_NOW + 24 * HOUR_MS,
				resetDescription: null,
			},
			secondaryWindow: {
				windowId: "codex-5h",
				label: "5h Window",
				kind: "session_5h",
				usedPercent: 50,
				remainingPercent: 50,
				windowMinutes: 300,
				resetsAtEpochMs: BASE_NOW + 2 * HOUR_MS,
				resetDescription: null,
			},
		});
		const res = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool,
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});

		expect(res.projection.visibilityState).toBe("suppressed");
		expect(res.projection.detail).toBeUndefined();
	});

	it("S4 (c815a regression): bypasses main ratio gate immediately when ResetCredit #1 expires within 6h", () => {
		const rawPool = makeRawPool({
			// Even early in week where rho = 3.87 > 1.75:
			resetCredits: [
				{
					creditId: "codex-reset-credit-1",
					kind: "full_reset",
					scope: "both",
					status: "available",
					expiresAtEpochMs: BASE_NOW + Math.round(2.45 * HOUR_MS),
					grantedAtEpochMs: BASE_NOW - 10 * 24 * HOUR_MS,
					remainingMs: null,
					urgencyTier: "normal",
					redeemableByHumanOnly: true,
				},
			],
		});
		const res = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool,
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings({ activationHoldMs: 5 * 60_000 }),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});

		expect(res.projection.visibilityState).toBe("urgent_reset_credit");
		expect(res.projection.detail?.gating.triggerReasons).toContain("reset_credit_expiring");
		expect(res.projection.detail?.resetCredits[0]?.urgencyTier).toBe("urgent_6h");
		expect(res.projection.detail?.resetCredits[0]?.redeemableByHumanOnly).toBe(true);
	});

	it("S6 & S7: handles Kimi monthly top constraint (suppressed Day 10, surfaced Day 26)", () => {
		const day10 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "kimi",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "kimi-monthly",
					label: "Monthly Limit",
					kind: "monthly",
					usedPercent: 20,
					remainingPercent: 80,
					windowMinutes: 43_200,
					resetsAtEpochMs: BASE_NOW + 480 * HOUR_MS,
					resetDescription: null,
				},
				secondaryWindow: {
					windowId: "kimi-5h",
					label: "5h Window",
					kind: "session_5h",
					usedPercent: 10,
					remainingPercent: 90,
					windowMinutes: 300,
					resetsAtEpochMs: BASE_NOW + 4 * HOUR_MS,
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_http",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(day10.projection.visibilityState).toBe("suppressed");

		const day26 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "kimi",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "kimi-monthly",
					label: "Monthly Limit",
					kind: "monthly",
					usedPercent: 50,
					remainingPercent: 50,
					windowMinutes: 43_200,
					resetsAtEpochMs: BASE_NOW + 96 * HOUR_MS,
					resetDescription: null,
				},
				secondaryWindow: {
					windowId: "kimi-5h",
					label: "5h Window",
					kind: "session_5h",
					usedPercent: 25,
					remainingPercent: 75,
					windowMinutes: 300,
					resetsAtEpochMs: BASE_NOW + 3 * HOUR_MS,
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_http",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(day26.projection.visibilityState).toBe("surfaced");
		expect(day26.projection.detail?.gating.slackRatioRho).toBeCloseTo(1.55, 1);
	});

	it("S8: degrades gracefully to single_window_fallback when secondary window is absent (AGY Free/Plus)", () => {
		const res = evaluateSubscriptionQuotaPoolProjection({
			providerId: "antigravity",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "gemini-weekly",
					label: "Gemini Weekly",
					kind: "weekly",
					usedPercent: 60,
					remainingPercent: 40,
					windowMinutes: 10_080,
					resetsAtEpochMs: BASE_NOW + 20 * HOUR_MS,
					resetDescription: null,
				},
				secondaryWindow: null,
			}),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_cli",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(res.projection.visibilityState).toBe("surfaced");
		expect(res.projection.detail?.gating.calibrationStatus).toBe("single_window_fallback");
		expect(res.projection.detail?.gating.triggerReasons).toContain("single_window_fallback");
	});

	it("calibrates alpha_sec online via EWMA after >=3 valid deltas and ignores reset boundaries", () => {
		const topReset = BASE_NOW + 100 * HOUR_MS;
		const secReset = BASE_NOW + 4 * HOUR_MS;
		let state = updateAlphaCalibration("codex", null, {
			sampledAtEpochMs: BASE_NOW,
			topWindow: {
				windowId: "t",
				label: "t",
				kind: "weekly",
				usedPercent: 10,
				remainingPercent: 90,
				windowMinutes: 10_080,
				resetsAtEpochMs: topReset,
				resetDescription: null,
			},
			secondaryWindow: {
				windowId: "s",
				label: "s",
				kind: "session_5h",
				usedPercent: 0,
				remainingPercent: 100,
				windowMinutes: 300,
				resetsAtEpochMs: secReset,
				resetDescription: null,
			},
		});
		expect(state?.sampleCount).toBe(0);

		// 3 consecutive deltas with true ratio 2% top / 20% sec = 0.10
		for (let step = 1; step <= 3; step += 1) {
			state = updateAlphaCalibration("codex", state, {
				sampledAtEpochMs: BASE_NOW + step * 15 * 60_000,
				topWindow: {
					windowId: "t",
					label: "t",
					kind: "weekly",
					usedPercent: 10 + step * 2,
					remainingPercent: 90 - step * 2,
					windowMinutes: 10_080,
					resetsAtEpochMs: topReset,
					resetDescription: null,
				},
				secondaryWindow: {
					windowId: "s",
					label: "s",
					kind: "session_5h",
					usedPercent: step * 20,
					remainingPercent: 100 - step * 20,
					windowMinutes: 300,
					resetsAtEpochMs: secReset,
					resetDescription: null,
				},
			});
		}
		expect(state?.sampleCount).toBe(3);
		expect(state?.alphaSec).toBeCloseTo(0.1, 4);

		// Secondary window reset should NOT corrupt alphaSec
		const afterReset = updateAlphaCalibration("codex", state, {
			sampledAtEpochMs: BASE_NOW + 6 * HOUR_MS,
			topWindow: {
				windowId: "t",
				label: "t",
				kind: "weekly",
				usedPercent: 16,
				remainingPercent: 84,
				windowMinutes: 10_080,
				resetsAtEpochMs: topReset,
				resetDescription: null,
			},
			secondaryWindow: {
				windowId: "s",
				label: "s",
				kind: "session_5h",
				usedPercent: 0,
				remainingPercent: 100,
				windowMinutes: 300,
				resetsAtEpochMs: secReset + 5 * HOUR_MS,
				resetDescription: null,
			},
		});
		expect(afterReset?.sampleCount).toBe(3);
		expect(afterReset?.alphaSec).toBeCloseTo(0.1, 4);
	});

	it("enforces asymmetric Schmitt-trigger hysteresis and activation/deactivation hold against flapping", () => {
		const settings = makeSettings({
			defaultKOn: 1.75,
			hysteresisDelta: 0.2, // kOff = 1.95
			activationHoldMs: 5 * 60_000,
			deactivationHoldMs: 15 * 60_000,
		});
		const triggerPool = makeRawPool({
			topWindow: {
				windowId: "t",
				label: "Weekly",
				kind: "weekly",
				usedPercent: 35,
				remainingPercent: 65,
				windowMinutes: 10_080,
				resetsAtEpochMs: BASE_NOW + 40 * HOUR_MS,
				resetDescription: null,
			},
			secondaryWindow: {
				windowId: "s",
				label: "5h",
				kind: "session_5h",
				usedPercent: 30,
				remainingPercent: 70,
				windowMinutes: 300,
				resetsAtEpochMs: BASE_NOW + 2 * HOUR_MS,
				resetDescription: null,
			},
		});

		// Sample 1: stays suppressed pending hold confirmation
		const r1 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: triggerPool,
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: createInitialPoolTrackerState(BASE_NOW),
			settings,
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(r1.projection.visibilityState).toBe("suppressed");

		// Sample 2: 2nd consecutive confirming sample activates surfaced
		const r2 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: triggerPool,
			sampledAtEpochMs: BASE_NOW + 60_000,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: r1.nextTrackerState,
			settings,
			nowEpochMs: BASE_NOW + 60_000,
			projectionMode: "gated",
		});
		expect(r2.projection.visibilityState).toBe("surfaced");

		// Inside hysteresis band (rho ~ 1.85, between 1.75 and 1.95): stays surfaced!
		const midBandPool = makeRawPool({
			topWindow: {
				windowId: "t",
				label: "Weekly",
				kind: "weekly",
				usedPercent: 46,
				remainingPercent: 54,
				windowMinutes: 10_080,
				resetsAtEpochMs: BASE_NOW + 40 * HOUR_MS,
				resetDescription: null,
			},
			secondaryWindow: {
				windowId: "s",
				label: "5h",
				kind: "session_5h",
				usedPercent: 30,
				remainingPercent: 70,
				windowMinutes: 300,
				resetsAtEpochMs: BASE_NOW + 2 * HOUR_MS,
				resetDescription: null,
			},
		});
		const r3 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: midBandPool,
			sampledAtEpochMs: BASE_NOW + 20 * 60_000,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: r2.nextTrackerState,
			settings,
			nowEpochMs: BASE_NOW + 20 * 60_000,
			projectionMode: "gated",
		});
		expect(r3.projection.visibilityState).toBe("surfaced");
	});

	it("computes reset-safe current session pace and rolling window forecasts without negative slopes", () => {
		const topReset = BASE_NOW + 40 * HOUR_MS;
		const secReset = BASE_NOW + 4 * HOUR_MS;
		const settings = makeSettings();
		const s1 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "t",
					label: "W",
					kind: "weekly",
					usedPercent: 30,
					remainingPercent: 70,
					windowMinutes: 10_080,
					resetsAtEpochMs: topReset,
					resetDescription: null,
				},
				secondaryWindow: {
					windowId: "s",
					label: "5h",
					kind: "session_5h",
					usedPercent: 10,
					remainingPercent: 90,
					windowMinutes: 300,
					resetsAtEpochMs: secReset,
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings,
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		// 30 minutes later: +10% secondary (=20%/h), +1% top (=2%/h)
		const t2 = BASE_NOW + 30 * 60_000;
		const s2 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "t",
					label: "W",
					kind: "weekly",
					usedPercent: 31,
					remainingPercent: 69,
					windowMinutes: 10_080,
					resetsAtEpochMs: topReset,
					resetDescription: null,
				},
				secondaryWindow: {
					windowId: "s",
					label: "5h",
					kind: "session_5h",
					usedPercent: 20,
					remainingPercent: 80,
					windowMinutes: 300,
					resetsAtEpochMs: secReset,
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: t2,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: s1.nextTrackerState,
			settings,
			nowEpochMs: t2,
			projectionMode: "diagnostics_raw",
		});

		expect(s2.projection.detail?.paces.sessionPaceConfidence).toBe("normal");
		expect(s2.projection.detail?.paces.currentSessionSecondaryPercentPerHour).toBeCloseTo(20, 2);
		expect(s2.projection.detail?.paces.rollingShortSecondaryPercentPerHour).toBeCloseTo(20, 2);
		// 3.5h left * 20%/h = +70% -> 20% + 70% = 90% expected at reset
		expect(s2.projection.detail?.forecasts.expectedSecondaryUsagePercentAtReset.bySessionPace).toBeCloseTo(90, 1);
	});

	it("F08 & F19: degrades >2h stale data (suppressing ResetCredit) and expired top windows to unavailable instead of rho=0 urgent", () => {
		// >2h stale observation even with 30m expiring ResetCredit MUST degrade to unavailable
		const staleRes = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeRawPool({
				resetCredits: [
					{
						creditId: "rc-stale",
						kind: "full_reset",
						scope: "both",
						status: "available",
						expiresAtEpochMs: BASE_NOW + 30 * 60_000,
						grantedAtEpochMs: BASE_NOW - 10 * 24 * HOUR_MS,
						remainingMs: null,
						urgencyTier: "normal",
						redeemableByHumanOnly: true,
					},
				],
			}),
			sampledAtEpochMs: BASE_NOW - 3 * HOUR_MS, // 3h stale > 2h threshold
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(staleRes.projection.visibilityState).toBe("unavailable");
		expect(staleRes.projection.detail).toBeUndefined();
		expect(staleRes.resetCreditTierCrossings).toHaveLength(0);

		// Expired top window (resetsAt <= now) MUST degrade to unavailable (never rho=0 -> urgent)
		const expiredTop = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "codex-weekly",
					label: "Weekly Limit",
					kind: "weekly",
					usedPercent: 35,
					remainingPercent: 65,
					windowMinutes: 10_080,
					resetsAtEpochMs: BASE_NOW - 60_000, // already expired
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: BASE_NOW - 5 * 60_000,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "diagnostics_raw",
		});
		expect(expiredTop.projection.visibilityState).toBe("unavailable");
		expect(expiredTop.projection.detail).toBeUndefined();
	});

	it("F10: emits distinct resetCreditTierCrossings across warn_24h -> urgent_6h -> critical_1h", () => {
		const expiresAt = BASE_NOW + 20 * HOUR_MS;
		const makeCreditPool = () =>
			makeRawPool({
				resetCredits: [
					{
						creditId: "rc-tier-1",
						kind: "full_reset",
						scope: "both",
						status: "available",
						expiresAtEpochMs: expiresAt,
						grantedAtEpochMs: BASE_NOW - 10 * 24 * HOUR_MS,
						remainingMs: null,
						urgencyTier: "normal",
						redeemableByHumanOnly: true,
					},
				],
			});

		// Step 1: 20h remaining -> warn_24h crossing
		const s1 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeCreditPool(),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(s1.resetCreditTierCrossings).toEqual([
			expect.objectContaining({
				credit: expect.objectContaining({ creditId: "rc-tier-1" }),
				previousTier: "normal",
				currentTier: "warn_24h",
			}),
		]);

		// Step 2: 4h remaining -> urgent_6h crossing
		const t2 = expiresAt - 4 * HOUR_MS;
		const s2 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeCreditPool(),
			sampledAtEpochMs: t2,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: s1.nextTrackerState,
			settings: makeSettings(),
			nowEpochMs: t2,
			projectionMode: "gated",
		});
		expect(s2.resetCreditTierCrossings).toEqual([
			expect.objectContaining({
				credit: expect.objectContaining({ creditId: "rc-tier-1" }),
				previousTier: "warn_24h",
				currentTier: "urgent_6h",
			}),
		]);

		// Step 3: 30m remaining -> critical_1h crossing (even though visibilityState stayed urgent_reset_credit!)
		const t3 = expiresAt - 30 * 60_000;
		const s3 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeCreditPool(),
			sampledAtEpochMs: t3,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: s2.nextTrackerState,
			settings: makeSettings(),
			nowEpochMs: t3,
			projectionMode: "gated",
		});
		expect(s3.projection.visibilityState).toBe("urgent_reset_credit");
		expect(s3.resetCreditTierCrossings).toEqual([
			expect.objectContaining({
				credit: expect.objectContaining({ creditId: "rc-tier-1" }),
				previousTier: "urgent_6h",
				currentTier: "critical_1h",
			}),
		]);
	});

	it("F14: repeated re-evaluation on identical sampledAtEpochMs or readOnlyProjection does not advance hysteresis", () => {
		const settings = makeSettings({ activationHoldMs: 5 * 60_000 });
		const triggerPool = makeRawPool({
			topWindow: {
				windowId: "t",
				label: "Weekly",
				kind: "weekly",
				usedPercent: 35,
				remainingPercent: 65,
				windowMinutes: 10_080,
				resetsAtEpochMs: BASE_NOW + 40 * HOUR_MS,
				resetDescription: null,
			},
			secondaryWindow: {
				windowId: "s",
				label: "5h",
				kind: "session_5h",
				usedPercent: 30,
				remainingPercent: 70,
				windowMinutes: 300,
				resetsAtEpochMs: BASE_NOW + 2 * HOUR_MS,
				resetDescription: null,
			},
		});

		const first = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: triggerPool,
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: createInitialPoolTrackerState(BASE_NOW),
			settings,
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(first.projection.visibilityState).toBe("suppressed");
		expect(first.nextTrackerState.hysteresis.pendingTransitionSampleCount).toBe(1);

		// Re-evaluating with SAME sampledAtEpochMs (e.g., settings tweak or polling no-op) must NOT confirm!
		const sameSample = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: triggerPool,
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: first.nextTrackerState,
			settings,
			nowEpochMs: BASE_NOW + 10_000,
			projectionMode: "gated",
		});
		expect(sameSample.projection.visibilityState).toBe("suppressed");
		expect(sameSample.nextTrackerState.hysteresis.pendingTransitionSampleCount).toBe(1);

		// readOnlyProjection: true with newer now/sample must NEVER mutate hysteresis confirmation count
		const readOnly = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: triggerPool,
			sampledAtEpochMs: BASE_NOW + 60_000,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: first.nextTrackerState,
			settings,
			nowEpochMs: BASE_NOW + 60_000,
			projectionMode: "diagnostics_raw",
			readOnlyProjection: true,
		});
		expect(readOnly.nextTrackerState.hysteresis.pendingTransitionSampleCount).toBe(1);
		expect(readOnly.projection.visibilityState).toBe("suppressed");
	});

	it("F17: cold-start (<3 calibration samples) strictly uses provider prior alpha instead of noisy partial EWMA", () => {
		const topReset = BASE_NOW + 40 * HOUR_MS;
		const secReset = BASE_NOW + 2 * HOUR_MS;
		const settings = makeSettings();

		const s0 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "t",
					label: "W",
					kind: "weekly",
					usedPercent: 30,
					remainingPercent: 70,
					windowMinutes: 10_080,
					resetsAtEpochMs: topReset,
					resetDescription: null,
				},
				secondaryWindow: {
					windowId: "s",
					label: "5h",
					kind: "session_5h",
					usedPercent: 10,
					remainingPercent: 90,
					windowMinutes: 300,
					resetsAtEpochMs: secReset,
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings,
			nowEpochMs: BASE_NOW,
			projectionMode: "diagnostics_raw",
		});

		// 1 noisy sample with extreme ratio (10% top / 20% sec = 0.50), still <3 samples -> must keep codex prior 0.12
		const s1 = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "t",
					label: "W",
					kind: "weekly",
					usedPercent: 40,
					remainingPercent: 60,
					windowMinutes: 10_080,
					resetsAtEpochMs: topReset,
					resetDescription: null,
				},
				secondaryWindow: {
					windowId: "s",
					label: "5h",
					kind: "session_5h",
					usedPercent: 30,
					remainingPercent: 70,
					windowMinutes: 300,
					resetsAtEpochMs: secReset,
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: BASE_NOW + 15 * 60_000,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: s0.nextTrackerState,
			settings,
			nowEpochMs: BASE_NOW + 15 * 60_000,
			projectionMode: "diagnostics_raw",
		});
		expect(s1.projection.detail?.gating.calibrationStatus).toBe("prior_uncalibrated");
		expect(s1.projection.detail?.gating.alphaSampleCount).toBe(1);
		expect(s1.projection.detail?.gating.alphaSec).toBeCloseTo(0.12, 4);
	});

	it("F18: strips idle zero-consumption polling periods from currentSessionSecondaryPercentPerHour", () => {
		const topReset = BASE_NOW + 40 * HOUR_MS;
		const secReset = BASE_NOW + 4 * HOUR_MS;
		const settings = makeSettings();
		let tracker = createInitialPoolTrackerState(BASE_NOW);

		// 60 minutes of idle polling (0% usage every 15m)
		for (let i = 0; i <= 4; i += 1) {
			const t = BASE_NOW + i * 15 * 60_000;
			const res = evaluateSubscriptionQuotaPoolProjection({
				providerId: "codex",
				rawPool: makeRawPool({
					topWindow: {
						windowId: "t",
						label: "W",
						kind: "weekly",
						usedPercent: 30,
						remainingPercent: 70,
						windowMinutes: 10_080,
						resetsAtEpochMs: topReset,
						resetDescription: null,
					},
					secondaryWindow: {
						windowId: "s",
						label: "5h",
						kind: "session_5h",
						usedPercent: 10,
						remainingPercent: 90,
						windowMinutes: 300,
						resetsAtEpochMs: secReset,
						resetDescription: null,
					},
				}),
				sampledAtEpochMs: t,
				sourceKind: "active_rpc",
				samplingInstanceId: "inst-a",
				previousTrackerState: tracker,
				settings,
				nowEpochMs: t,
				projectionMode: "diagnostics_raw",
			});
			tracker = res.nextTrackerState;
		}

		// Active coding burst: +15% secondary in 30 minutes (= 30%/h, NOT diluted by 60m idle!)
		const activeTime = BASE_NOW + 90 * 60_000;
		const activeRes = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "t",
					label: "W",
					kind: "weekly",
					usedPercent: 32,
					remainingPercent: 68,
					windowMinutes: 10_080,
					resetsAtEpochMs: topReset,
					resetDescription: null,
				},
				secondaryWindow: {
					windowId: "s",
					label: "5h",
					kind: "session_5h",
					usedPercent: 25,
					remainingPercent: 75,
					windowMinutes: 300,
					resetsAtEpochMs: secReset,
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: activeTime,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: tracker,
			settings,
			nowEpochMs: activeTime,
			projectionMode: "diagnostics_raw",
		});
		expect(activeRes.projection.detail?.paces.currentSessionSecondaryPercentPerHour).toBeCloseTo(30, 1);
	});

	it("F20: evaluates intermediate <-> secondary pair in 3-layer nested constraints (monthly -> weekly -> 5h)", () => {
		// Top monthly has plenty of time (rho top<->sec high), but intermediate weekly has 70% remaining with only 25h left
		// so weekly cannot be burned by remaining 5h windows!
		const res = evaluateSubscriptionQuotaPoolProjection({
			providerId: "kimi",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "kimi-monthly",
					label: "Monthly",
					kind: "monthly",
					usedPercent: 50,
					remainingPercent: 50,
					windowMinutes: 43_200,
					resetsAtEpochMs: BASE_NOW + 480 * HOUR_MS,
					resetDescription: null,
				},
				intermediateWindows: [
					{
						windowId: "kimi-weekly",
						label: "Weekly",
						kind: "weekly",
						usedPercent: 25,
						remainingPercent: 75,
						windowMinutes: 10_080,
						resetsAtEpochMs: BASE_NOW + 25 * HOUR_MS,
						resetDescription: null,
					},
				],
				secondaryWindow: {
					windowId: "kimi-5h",
					label: "5h",
					kind: "session_5h",
					usedPercent: 50,
					remainingPercent: 50,
					windowMinutes: 300,
					resetsAtEpochMs: BASE_NOW + 2 * HOUR_MS,
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_http",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(res.projection.visibilityState).toBe("surfaced");
		expect(res.projection.detail?.gating.slackRatioRho).not.toBeNull();
		expect(res.projection.detail?.gating.slackRatioRho ?? 99).toBeLessThanOrEqual(1.75);
	});

	it("R9, R12 & R13: honors per-pool staleness, preserves top R_min=5% guard on 3-layer Kimi, and respects resetCreditBypassEnabled=false", () => {
		// R9: Pool-level sampledAtEpochMs > 2h stale degrades to unavailable even if account sampledAtEpochMs is fresh
		const staleFable = evaluateSubscriptionQuotaPoolProjection({
			providerId: "claude",
			rawPool: makeRawPool({
				poolId: "fable",
				poolLabel: "Claude Fable",
				sampledAtEpochMs: BASE_NOW - 3 * HOUR_MS,
			}),
			sampledAtEpochMs: BASE_NOW, // fresh account timestamp from statusline
			sourceKind: "statusline_stdin",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(staleFable.projection.visibilityState).toBe("unavailable");

		// R12: Top monthly has only 1% remaining (<5% R_min) while weekly intermediate has 80% remaining -> MUST stay suppressed!
		const kimiLowTop = evaluateSubscriptionQuotaPoolProjection({
			providerId: "kimi",
			rawPool: makeRawPool({
				topWindow: {
					windowId: "kimi-monthly",
					label: "Monthly",
					kind: "monthly",
					usedPercent: 99,
					remainingPercent: 1,
					windowMinutes: 43_200,
					resetsAtEpochMs: BASE_NOW + 480 * HOUR_MS,
					resetDescription: null,
				},
				intermediateWindows: [
					{
						windowId: "kimi-weekly",
						label: "Weekly",
						kind: "weekly",
						usedPercent: 20,
						remainingPercent: 80,
						windowMinutes: 10_080,
						resetsAtEpochMs: BASE_NOW + 25 * HOUR_MS,
						resetDescription: null,
					},
				],
				secondaryWindow: {
					windowId: "kimi-5h",
					label: "5h",
					kind: "session_5h",
					usedPercent: 50,
					remainingPercent: 50,
					windowMinutes: 300,
					resetsAtEpochMs: BASE_NOW + 2 * HOUR_MS,
					resetDescription: null,
				},
			}),
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_http",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings(),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(kimiLowTop.projection.visibilityState).toBe("suppressed");

		// R13: resetCreditBypassEnabled=false emits NO crossings and does NOT pre-consume tiers before re-enabling!
		const creditPool = makeRawPool({
			topWindow: {
				windowId: "w",
				label: "Weekly",
				kind: "weekly",
				usedPercent: 35,
				remainingPercent: 65,
				windowMinutes: 10_080,
				resetsAtEpochMs: BASE_NOW + 40 * HOUR_MS,
				resetDescription: null,
			},
			resetCredits: [
				{
					creditId: "rc-bypass-off",
					kind: "full_reset",
					scope: "both",
					status: "available",
					expiresAtEpochMs: BASE_NOW + 30 * 60_000,
					grantedAtEpochMs: BASE_NOW - 10 * 24 * HOUR_MS,
					remainingMs: null,
					urgencyTier: "normal",
					redeemableByHumanOnly: true,
				},
			],
		});
		const disabledBypass = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: creditPool,
			sampledAtEpochMs: BASE_NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: null,
			settings: makeSettings({ resetCreditBypassEnabled: false }),
			nowEpochMs: BASE_NOW,
			projectionMode: "gated",
		});
		expect(disabledBypass.resetCreditTierCrossings).toHaveLength(0);
		expect(disabledBypass.nextTrackerState.hysteresis.notifiedResetCreditTierByKey).toEqual({});

		// Re-enabling bypass later still detects the critical_1h crossing!
		const reenabledBypass = evaluateSubscriptionQuotaPoolProjection({
			providerId: "codex",
			rawPool: creditPool,
			sampledAtEpochMs: BASE_NOW + 60_000,
			sourceKind: "active_rpc",
			samplingInstanceId: "inst-a",
			previousTrackerState: disabledBypass.nextTrackerState,
			settings: makeSettings({ resetCreditBypassEnabled: true }),
			nowEpochMs: BASE_NOW + 60_000,
			projectionMode: "gated",
		});
		expect(reenabledBypass.resetCreditTierCrossings).toHaveLength(1);
		expect(reenabledBypass.resetCreditTierCrossings[0]?.currentTier).toBe("critical_1h");
	});
});
