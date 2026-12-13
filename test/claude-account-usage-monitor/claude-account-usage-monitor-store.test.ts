import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createClaudeAccountUsageMonitorStore } from "../../src/claude-account-usage-monitor/claude-account-usage-monitor-store";
import type {
	ClaudeAccountUsageAnomalyRecord,
	ClaudeAccountUsageReading,
	ClaudeAccountUsageSampleRecord,
} from "../../src/core/claude-account-usage-monitor-contract";

function makeReading(fiveHour: number): ClaudeAccountUsageReading {
	return {
		fetchedAtEpochMs: 1_797_180_000_000,
		source: "claude_json_cache",
		accountUuid: "acct-1",
		emailAddress: "dev@example.com",
		organizationName: "Org",
		planTier: "Max",
		fiveHour: { utilizationPercent: fiveHour, isPrecise: true, resetsAtIso: "2026-12-13T21:00:00.000Z" },
		sevenDay: { utilizationPercent: 20.0, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
		scopedWeeklyLimits: [],
		sevenDayBreakdown: [],
		extraUsageSpend: null,
	};
}

describe("createClaudeAccountUsageMonitorStore", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("persists settings, samples, and anomalies across reopen and supports acknowledging alerts", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-usage-store-"));
		tempDirs.push(tempDir);
		const dbPath = join(tempDir, "monitor-v1.sqlite3");

		const store = createClaudeAccountUsageMonitorStore(dbPath);
		expect(store.getSettings().enabled).toBe(true);
		expect(store.getSettings().pollIntervalMinutes).toBe(5);

		const updated = store.updateSettings({ pollIntervalMinutes: 10, minimumAlertDeltaPercent: 1.5 });
		expect(updated.pollIntervalMinutes).toBe(10);
		expect(updated.minimumAlertDeltaPercent).toBe(1.5);

		const nowMs = 1_797_180_100_000;
		const oldSample: ClaudeAccountUsageSampleRecord = {
			sampleId: "old-sample",
			sampledAtEpochMs: nowMs - 31 * 24 * 60 * 60 * 1_000,
			classification: "initial_baseline",
			reading: makeReading(1.0),
			dimensionDeltas: [],
			localActivityEvidence: null,
			anomalyId: null,
		};
		const recentSample: ClaudeAccountUsageSampleRecord = {
			sampleId: "recent-sample",
			sampledAtEpochMs: nowMs,
			classification: "unexplained_increase",
			reading: makeReading(8.5),
			dimensionDeltas: [
				{
					dimensionKey: "five_hour",
					dimensionLabel: "5h 窗口",
					unit: "percent",
					beforeValue: 1.0,
					afterValue: 8.5,
					deltaValue: 7.5,
					windowResetDetected: false,
				},
			],
			localActivityEvidence: null,
			anomalyId: "anom-1",
		};
		store.recordSample(oldSample, oldSample.sampledAtEpochMs);
		store.recordSample(recentSample, nowMs);
		expect(store.listSamples(10).map((s) => s.sampleId)).toEqual(["recent-sample"]);

		const anomaly: ClaudeAccountUsageAnomalyRecord = {
			anomalyId: "anom-1",
			detectedAtEpochMs: nowMs,
			previousSampledAtEpochMs: nowMs - 300_000,
			accountUuid: "acct-1",
			emailAddress: "dev@example.com",
			summaryText: "无本机 Claude 任务但用量增长：5h 窗口: 1.0% → 8.5% (+7.5%)",
			dimensionDeltas: recentSample.dimensionDeltas,
			breakdownDeltas: [],
			previousReading: makeReading(1.0),
			currentReading: makeReading(8.5),
			localActivityEvidence: {
				windowStartEpochMs: nowMs - 300_000,
				windowEndEpochMs: nowMs,
				graceWindowMs: 300_000,
				hasLocalClaudeActivity: false,
				kanbanActiveClaudeSessions: [],
				localTranscriptUsageFiles: [],
				nonProbeActiveClaudeProcessCount: 0,
				nonProbeIdleClaudeProcessCount: 1,
			},
			status: "open",
			acknowledgedAtEpochMs: null,
			note: null,
		};
		store.recordAnomaly(anomaly);
		store.close();

		// Reopen DB to verify durability across runtime restarts.
		const reopened = createClaudeAccountUsageMonitorStore(dbPath);
		expect(reopened.getSettings().pollIntervalMinutes).toBe(10);
		expect(reopened.getLatestSample()?.sampleId).toBe("recent-sample");
		expect(reopened.countOpenAnomalies()).toBe(1);
		expect(reopened.getLatestOpenAnomaly()?.anomalyId).toBe("anom-1");

		const acked = reopened.acknowledgeAnomaly({
			anomalyId: "anom-1",
			status: "acknowledged",
			note: "Confirmed web chat usage",
			acknowledgedAtEpochMs: nowMs + 5_000,
		});
		expect(acked?.status).toBe("acknowledged");
		expect(acked?.note).toBe("Confirmed web chat usage");
		expect(reopened.countOpenAnomalies()).toBe(0);
		reopened.close();
	});
});
