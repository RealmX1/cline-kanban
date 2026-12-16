import { describe, expect, it } from "vitest";
import { evaluateClaudeUsageDelta } from "../../src/claude-account-usage-monitor/usage-delta-anomaly-evaluator";
import type {
	ClaudeAccountUsageReading,
	LocalClaudeActivityEvidence,
} from "../../src/core/claude-account-usage-monitor-contract";

function makeReading(overrides: Partial<ClaudeAccountUsageReading> = {}): ClaudeAccountUsageReading {
	return {
		fetchedAtEpochMs: 1_700_000_000_000,
		source: "claude_json_cache",
		accountUuid: "acct-1",
		emailAddress: "user@example.com",
		organizationName: "Test Org",
		planTier: "Max",
		fiveHour: {
			utilizationPercent: 10.0,
			isPrecise: true,
			resetsAtIso: "2026-12-13T16:00:00.000Z",
		},
		sevenDay: {
			utilizationPercent: 20.0,
			isPrecise: true,
			resetsAtIso: "2026-12-20T00:00:00.000Z",
		},
		scopedWeeklyLimits: [
			{
				scopeKey: "sonnet",
				scopeLabel: "Sonnet",
				utilizationPercent: 5.0,
				isPrecise: true,
				resetsAtIso: "2026-12-20T00:00:00.000Z",
			},
		],
		sevenDayBreakdown: [
			{ key: "claude_code", displayName: "Claude Code", percentOfLimit: 18.0, sharePercent: 90 },
			{ key: "chat", displayName: "Chat", percentOfLimit: 2.0, sharePercent: 10 },
		],
		extraUsageSpend: {
			enabled: false,
			usedAmountMinor: 0,
			currency: "USD",
			exponent: 2,
			percent: 0,
		},
		...overrides,
	};
}

function makeLocalActivity(hasLocalClaudeActivity: boolean): LocalClaudeActivityEvidence {
	return {
		windowStartEpochMs: 1_700_000_000_000,
		windowEndEpochMs: 1_700_000_300_000,
		graceWindowMs: 300_000,
		hasLocalClaudeActivity,
		kanbanActiveClaudeSessions: [],
		localTranscriptUsageFiles: [],
		nonProbeActiveClaudeProcessCount: hasLocalClaudeActivity ? 1 : 0,
		nonProbeIdleClaudeProcessCount: 0,
	};
}

describe("evaluateClaudeUsageDelta", () => {
	it("classifies the first sample as initial_baseline", () => {
		const result = evaluateClaudeUsageDelta({
			previousReading: null,
			currentReading: makeReading(),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(result.classification).toBe("initial_baseline");
		expect(result.significantPositiveDeltas).toEqual([]);
	});

	it("resets baseline without alerting when accountUuid switches", () => {
		const result = evaluateClaudeUsageDelta({
			previousReading: makeReading({ accountUuid: "acct-1" }),
			currentReading: makeReading({
				accountUuid: "acct-2",
				sevenDay: { utilizationPercent: 45.0, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(result.classification).toBe("account_switched");
		expect(result.significantPositiveDeltas).toEqual([]);
	});

	it("flags unexplained_increase with 0.1% precision and computes breakdown deltas when local machine is idle", () => {
		const previous = makeReading();
		const current = makeReading({
			fiveHour: { utilizationPercent: 10.6, isPrecise: true, resetsAtIso: "2026-12-13T16:00:02.000Z" },
			sevenDay: { utilizationPercent: 20.5, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
			sevenDayBreakdown: [
				{ key: "claude_code", displayName: "Claude Code", percentOfLimit: 18.0, sharePercent: 87.8 },
				{ key: "chat", displayName: "Chat", percentOfLimit: 2.5, sharePercent: 12.2 },
			],
		});
		const result = evaluateClaudeUsageDelta({
			previousReading: previous,
			currentReading: current,
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(result.classification).toBe("unexplained_increase");
		expect(result.significantPositiveDeltas).toMatchObject([{ dimensionKey: "seven_day", deltaValue: 0.5 }]);
		expect(result.summaryText).toContain("本周全模型额度");
		expect(result.summaryText).not.toContain("5h");
		expect(result.breakdownDeltas).toEqual([
			{
				key: "chat",
				displayName: "Chat",
				beforePercentOfLimit: 2.0,
				afterPercentOfLimit: 2.5,
				deltaPercentOfLimit: 0.5,
			},
		]);
	});

	it.each([
		[10, 85, false],
		[70, 5, false],
		[70, 5, true],
		[null, 80, false],
	])("5 小时用量 %s → %s，重置 %s，均不参与周额度告警和基线推进", (before, after, reset) => {
		const result = evaluateClaudeUsageDelta({
			previousReading: makeReading({
				fiveHour:
					before === null
						? null
						: { utilizationPercent: before, isPrecise: true, resetsAtIso: "2026-12-13T16:00:00Z" },
			}),
			currentReading: makeReading({
				fiveHour: {
					utilizationPercent: after,
					isPrecise: true,
					resetsAtIso: reset ? "2026-12-13T21:00:00Z" : "2026-12-13T16:00:00Z",
				},
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(result).toMatchObject({
			classification: "no_increase",
			dimensionDeltas: [],
			significantPositiveDeltas: [],
			anyMetricDecreased: false,
			hasNewlyAppearedMetric: false,
		});
	});

	it("marks increase as explained_local_activity when local machine had Claude activity", () => {
		const result = evaluateClaudeUsageDelta({
			previousReading: makeReading(),
			currentReading: makeReading({
				sevenDay: { utilizationPercent: 28.0, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
			}),
			localActivity: makeLocalActivity(true),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: 1_700_000_250_000,
		});
		expect(result.classification).toBe("explained_local_activity");
		expect(result.significantPositiveDeltas).toHaveLength(1);
	});

	it("ignores sub-threshold deltas and enforces >=1% threshold for coarse screen fallback", () => {
		const subThresholdPrecise = evaluateClaudeUsageDelta({
			previousReading: makeReading(),
			currentReading: makeReading({
				sevenDay: { utilizationPercent: 20.4, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(subThresholdPrecise.classification).toBe("no_increase");

		const coarseFallbackSmall = evaluateClaudeUsageDelta({
			previousReading: makeReading({
				source: "pty_screen_fallback",
				sevenDay: { utilizationPercent: 10, isPrecise: false, resetsAtIso: null },
			}),
			currentReading: makeReading({
				source: "pty_screen_fallback",
				sevenDay: { utilizationPercent: 10.8, isPrecise: false, resetsAtIso: null },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(coarseFallbackSmall.classification).toBe("no_increase");
	});

	it("classifies clean window reset as window_reset, but catches idle growth after window reset", () => {
		const cleanReset = evaluateClaudeUsageDelta({
			previousReading: makeReading({
				sevenDay: { utilizationPercent: 40, isPrecise: true, resetsAtIso: "2026-12-13T16:00:00.000Z" },
			}),
			currentReading: makeReading({
				sevenDay: { utilizationPercent: 0, isPrecise: true, resetsAtIso: "2026-12-20T16:00:00.000Z" },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: Date.parse("2026-12-13T15:30:00.000Z"),
		});
		expect(cleanReset.classification).toBe("window_reset");

		const idleGrowthAfterReset = evaluateClaudeUsageDelta({
			previousReading: makeReading({
				sevenDay: { utilizationPercent: 40, isPrecise: true, resetsAtIso: "2026-12-13T16:00:00.000Z" },
			}),
			currentReading: makeReading({
				sevenDay: { utilizationPercent: 4.5, isPrecise: true, resetsAtIso: "2026-12-20T16:00:00.000Z" },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: Date.parse("2026-12-13T15:30:00.000Z"),
		});
		expect(idleGrowthAfterReset.classification).toBe("unexplained_increase");
		expect(idleGrowthAfterReset.significantPositiveDeltas[0]?.windowResetDetected).toBe(true);
	});

	it("triggers alert on any positive Extra Usage spend delta", () => {
		const result = evaluateClaudeUsageDelta({
			previousReading: makeReading({
				extraUsageSpend: { enabled: true, usedAmountMinor: 100, currency: "USD", exponent: 2, percent: 5 },
			}),
			currentReading: makeReading({
				extraUsageSpend: { enabled: true, usedAmountMinor: 125, currency: "USD", exponent: 2, percent: 6.2 },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(result.classification).toBe("unexplained_increase");
		expect(result.significantPositiveDeltas.some((d) => d.dimensionKey === "extra_usage_spend")).toBe(true);
	});

	it("does NOT allow pre-reset grace-window local activity to mask post-reset unexplained growth", () => {
		const result = evaluateClaudeUsageDelta({
			previousReading: makeReading({
				sevenDay: { utilizationPercent: 40, isPrecise: true, resetsAtIso: "2026-12-13T16:00:00.000Z" },
			}),
			currentReading: makeReading({
				sevenDay: { utilizationPercent: 3.5, isPrecise: true, resetsAtIso: "2026-12-20T16:00:00.000Z" },
			}),
			// Pre-reset local activity at 15:58 made the grace-window hasLocalClaudeActivity=true.
			localActivity: makeLocalActivity(true),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: Date.parse("2026-12-13T15:58:00.000Z"),
		});
		expect(result.classification).toBe("unexplained_increase");
		expect(result.significantPositiveDeltas[0]?.windowResetDetected).toBe(true);
	});

	it("缓存读取之后的活动不能解释新周期增长，采样时刻已有的活动仍有效", () => {
		const readingTime = Date.parse("2026-12-13T16:01:00Z");
		const input = {
			previousReading: makeReading({
				fetchedAtEpochMs: Date.parse("2026-12-13T15:59:00Z"),
				sevenDay: { utilizationPercent: 40, isPrecise: true, resetsAtIso: "2026-12-13T16:00:00.000Z" },
			}),
			currentReading: makeReading({
				fetchedAtEpochMs: readingTime,
				sevenDay: { utilizationPercent: 3, isPrecise: true, resetsAtIso: "2026-12-20T16:00:00.000Z" },
			}),
			localActivity: {
				...makeLocalActivity(true),
				windowStartEpochMs: readingTime - 120_000,
				windowEndEpochMs: readingTime,
			},
			minimumAlertDeltaPercent: 0.5,
		};
		const late = evaluateClaudeUsageDelta({
			...input,
			lastLocalClaudeActivityAtEpochMs: Date.parse("2026-12-13T16:03:00Z"),
		});
		expect(late.classification).toBe("unexplained_increase");
		const onTime = evaluateClaudeUsageDelta({ ...input, lastLocalClaudeActivityAtEpochMs: readingTime });
		expect(onTime.classification).toBe("window_reset");
	});

	it("treats non-ISO reset strings safely without false window resets and catches Extra Usage enabling from null", () => {
		const nonIso = evaluateClaudeUsageDelta({
			previousReading: makeReading({
				sevenDay: { utilizationPercent: 10, isPrecise: false, resetsAtIso: "5pm (America/Los_Angeles)" },
			}),
			currentReading: makeReading({
				sevenDay: { utilizationPercent: 10, isPrecise: false, resetsAtIso: "in 2 hr 10 min" },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(nonIso.classification).toBe("no_increase");

		// Extra Usage recovering from null (e.g. PTY fallback omitted spend) establishes baseline without false alert.
		const extraFromNull = evaluateClaudeUsageDelta({
			previousReading: makeReading({ extraUsageSpend: null }),
			currentReading: makeReading({
				extraUsageSpend: { enabled: true, usedAmountMinor: 317, currency: "USD", exponent: 2, percent: 1 },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(extraFromNull.classification).toBe("no_increase");
		expect(extraFromNull.hasNewlyAppearedMetric).toBe(true);

		// Extra Usage explicitly transitioning from enabled=false to enabled=true with positive spend DOES alert.
		const extraFromDisabled = evaluateClaudeUsageDelta({
			previousReading: makeReading({
				extraUsageSpend: { enabled: false, usedAmountMinor: 0, currency: "USD", exponent: 2, percent: 0 },
			}),
			currentReading: makeReading({
				extraUsageSpend: { enabled: true, usedAmountMinor: 50, currency: "USD", exponent: 2, percent: 1 },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(extraFromDisabled.classification).toBe("unexplained_increase");

		// 5h 重置与周额度增长同时发生，告警只报告周额度。
		const multiDimPostReset = evaluateClaudeUsageDelta({
			previousReading: makeReading({
				fiveHour: { utilizationPercent: 40, isPrecise: true, resetsAtIso: "2026-12-13T16:00:00.000Z" },
				sevenDay: { utilizationPercent: 20, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
			}),
			currentReading: makeReading({
				fiveHour: { utilizationPercent: 3.5, isPrecise: true, resetsAtIso: "2026-12-13T21:00:00.000Z" },
				sevenDay: { utilizationPercent: 22.0, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
			}),
			localActivity: makeLocalActivity(false),
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		expect(multiDimPostReset.classification).toBe("unexplained_increase");
		expect(multiDimPostReset.significantPositiveDeltas.map((d) => d.dimensionKey)).toEqual(["seven_day"]);
	});
});
