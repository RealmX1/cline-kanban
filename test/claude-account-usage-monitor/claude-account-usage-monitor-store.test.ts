import type * as FileSystem from "node:fs";
import { linkSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClaudeAccountUsageMonitorStore } from "../../src/claude-account-usage-monitor/claude-account-usage-monitor-store";
import type {
	ClaudeAccountUsageAnomalyRecord,
	ClaudeAccountUsageReading,
	ClaudeAccountUsageSampleRecord,
} from "../../src/core/claude-account-usage-monitor-contract";

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof FileSystem>();
	return { ...fs, linkSync: vi.fn(fs.linkSync) };
});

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
		vi.mocked(linkSync).mockReset();
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("旧库损坏时保留原件并告警，新的设置仍能持久化", async () => {
		const dir = await mkdtemp(join(tmpdir(), "monitor-corrupt-"));
		tempDirs.push(dir);
		const oldPath = join(dir, "old.sqlite");
		const newPath = join(dir, "new.sqlite");
		const warn = vi.fn();
		await writeFile(oldPath, "invalid SQLite header");
		const fresh = createClaudeAccountUsageMonitorStore(newPath, oldPath, warn);
		try {
			fresh.updateSettings({ pollIntervalMinutes: 12 });
		} finally {
			fresh.close();
		}
		const reopened = createClaudeAccountUsageMonitorStore(newPath, oldPath, warn);
		try {
			expect(reopened.getSettings().pollIntervalMinutes).toBe(12);
		} finally {
			reopened.close();
		}
		expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("保留原文件"));
		expect(await readFile(oldPath, "utf8")).toBe("invalid SQLite header");
		expect((await readdir(dir)).some((name) => name.endsWith(".tmp"))).toBe(false);
	});

	it("并发迁移遇到 EEXIST 时沿用已发布的新库及其设置", async () => {
		const dir = await mkdtemp(join(tmpdir(), "monitor-race-"));
		tempDirs.push(dir);
		const oldPath = join(dir, "old.sqlite");
		const newPath = join(dir, "new.sqlite");
		createClaudeAccountUsageMonitorStore(oldPath).close();
		vi.mocked(linkSync).mockImplementationOnce(() => {
			const winner = createClaudeAccountUsageMonitorStore(newPath);
			try {
				winner.updateSettings({ pollIntervalMinutes: 17 });
			} finally {
				winner.close();
			}
			throw Object.assign(new Error("already exists"), { code: "EEXIST" });
		});
		const follower = createClaudeAccountUsageMonitorStore(newPath, oldPath);
		try {
			expect(follower.getSettings().pollIntervalMinutes).toBe(17);
		} finally {
			follower.close();
		}
		expect((await readdir(dir)).some((name) => name.endsWith(".tmp"))).toBe(false);
	});

	it("临时发布失败不创建空目标，下次启动仍能迁移原有设置", async () => {
		const dir = await mkdtemp(join(tmpdir(), "monitor-retry-"));
		tempDirs.push(dir);
		const oldPath = join(dir, "old.sqlite");
		const newPath = join(dir, "new.sqlite");
		const legacy = createClaudeAccountUsageMonitorStore(oldPath);
		try {
			legacy.updateSettings({ enabled: false });
		} finally {
			legacy.close();
		}
		vi.mocked(linkSync).mockImplementationOnce(() => {
			throw Object.assign(new Error("permission denied"), { code: "EACCES" });
		});
		expect(() => createClaudeAccountUsageMonitorStore(newPath, oldPath)).toThrow("permission denied");
		expect(await readdir(dir)).not.toContain("new.sqlite");
		const next = createClaudeAccountUsageMonitorStore(newPath, oldPath);
		try {
			expect(next.getSettings().enabled).toBe(false);
		} finally {
			next.close();
		}
	});

	it("旧库带 WAL 时迁移设置，重启不覆盖新库", async () => {
		const dir = await mkdtemp(join(tmpdir(), "monitor-move-"));
		tempDirs.push(dir);
		const oldPath = join(dir, "old.sqlite");
		const newPath = join(dir, "private", "new.sqlite");
		const legacy = createClaudeAccountUsageMonitorStore(oldPath);
		try {
			legacy.updateSettings({ pollIntervalMinutes: 11 });
			const moved = createClaudeAccountUsageMonitorStore(newPath, oldPath);
			try {
				expect(moved.getSettings().pollIntervalMinutes).toBe(11);
				moved.updateSettings({ pollIntervalMinutes: 13 });
			} finally {
				moved.close();
			}
			const reopened = createClaudeAccountUsageMonitorStore(newPath, oldPath);
			try {
				expect(reopened.getSettings().pollIntervalMinutes).toBe(13);
			} finally {
				reopened.close();
			}
			expect(legacy.getSettings().pollIntervalMinutes).toBe(11);
		} finally {
			legacy.close();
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
