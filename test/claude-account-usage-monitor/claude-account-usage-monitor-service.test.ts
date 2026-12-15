import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createClaudeAccountUsageMonitorService,
	isClaudeAccountUsageMonitorAutoStartDisabledByEnvironment,
} from "../../src/claude-account-usage-monitor/claude-account-usage-monitor-service";
import type {
	ClaudeAccountUsageProbe,
	ClaudeAccountUsageProbeRefreshResult,
} from "../../src/claude-account-usage-monitor/claude-account-usage-probe";
import type { LocalClaudeActivityDetector } from "../../src/claude-account-usage-monitor/local-claude-activity-detector";
import type {
	ClaudeAccountUsageReading,
	LocalClaudeActivityEvidence,
	RuntimeClaudeAccountUsageMonitorSnapshot,
} from "../../src/core/claude-account-usage-monitor-contract";

function makeReading(fiveHour: number, fetchedAtEpochMs: number): ClaudeAccountUsageReading {
	return {
		fetchedAtEpochMs,
		source: "claude_json_cache",
		accountUuid: "acct-1",
		emailAddress: "dev@example.com",
		organizationName: "Org",
		planTier: "Max",
		fiveHour: { utilizationPercent: fiveHour, isPrecise: true, resetsAtIso: "2026-12-13T21:00:00.000Z" },
		sevenDay: { utilizationPercent: 12.0, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
		scopedWeeklyLimits: [],
		sevenDayBreakdown: [],
		extraUsageSpend: null,
	};
}

function makeActivityEvidence(hasLocalClaudeActivity: boolean, endMs: number): LocalClaudeActivityEvidence {
	return {
		windowStartEpochMs: endMs - 300_000,
		windowEndEpochMs: endMs,
		graceWindowMs: 300_000,
		hasLocalClaudeActivity,
		kanbanActiveClaudeSessions: [],
		localTranscriptUsageFiles: [],
		nonProbeActiveClaudeProcessCount: hasLocalClaudeActivity ? 1 : 0,
		nonProbeIdleClaudeProcessCount: 0,
	};
}

describe("createClaudeAccountUsageMonitorService", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("auto-disables real PTY probe under Vitest unless probe is injected or forced", () => {
		expect(isClaudeAccountUsageMonitorAutoStartDisabledByEnvironment({ VITEST: "true" }, false)).toBe(true);
		expect(isClaudeAccountUsageMonitorAutoStartDisabledByEnvironment({ VITEST: "true" }, true)).toBe(false);
		expect(
			isClaudeAccountUsageMonitorAutoStartDisabledByEnvironment(
				{ KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED: "1" },
				true,
			),
		).toBe(true);
	});

	it("无历史时未登录仍按低频复查，改设置不会提前采集，恢复首轮绕过缓存", async () => {
		const dir = await mkdtemp(join(tmpdir(), "monitor-login-"));
		tempDirs.push(dir);
		const refresh = vi
			.fn<ClaudeAccountUsageProbe["refresh"]>()
			.mockResolvedValueOnce({ ok: false, errorKind: "auth_required", errorMessage: "未登录" })
			.mockResolvedValue({ ok: false, errorKind: "probe_error", errorMessage: "等待刷新" });
		vi.useFakeTimers();
		const service = createClaudeAccountUsageMonitorService({
			storageDatabasePath: join(dir, "test.sqlite"),
			probeWorkingDirectoryPath: dir,
			listKanbanSessionSummaries: () => [],
			initialStartupPollDelayMs: 250,
			probe: { getProbePid: () => null, dispose: async () => {}, refresh },
		});
		try {
			service.start();
			await vi.advanceTimersByTimeAsync(250);
			expect(service.getSnapshot().status).toBe("auth_required");
			await service.updateSettings({ pollIntervalMinutes: 1 });
			await vi.advanceTimersByTimeAsync(299999);
			expect(refresh).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(refresh).toHaveBeenCalledTimes(2);
			expect(refresh.mock.calls[1]?.[0].bypassFreshCache).toBe(true);
		} finally {
			await service.close();
			vi.useRealTimers();
		}
	});

	it("登出期间保留历史但停止采样，重启后登录的首个读数重建基线", async () => {
		const dir = await mkdtemp(join(tmpdir(), "monitor-auth-"));
		tempDirs.push(dir);
		let epoch = 1797180000000;
		let usage = 3;
		let loggedIn = true;
		const refresh = vi.fn(
			async (): Promise<ClaudeAccountUsageProbeRefreshResult> =>
				loggedIn
					? { ok: true, reading: makeReading(usage, epoch), fromFreshCache: false }
					: { ok: false, errorKind: "auth_required", errorMessage: "未登录" },
		);
		const collect = vi.fn(async () => makeActivityEvidence(false, epoch));
		const makeService = () =>
			createClaudeAccountUsageMonitorService({
				storageDatabasePath: join(dir, "monitor.sqlite"),
				probeWorkingDirectoryPath: dir,
				listKanbanSessionSummaries: () => [],
				now: () => epoch,
				probe: { getProbePid: () => null, dispose: async () => {}, refresh },
				activityDetector: {
					observeKanbanSessionSummaries: () => undefined,
					collectLocalClaudeActivityEvidence: collect,
					getLastLocalClaudeActivityAtEpochMs: () => null,
					getDiagnostics: () => ({
						summaryListErrorCount: 0,
						transcriptReadErrorCount: 0,
						processInspectionErrorCount: 0,
					}),
				},
			});
		const service = makeService();
		try {
			expect((await service.pollNow({ force: true })).sample?.classification).toBe("initial_baseline");
		} finally {
			await service.close();
		}
		const unavailable = makeService();
		try {
			refresh.mockResolvedValueOnce({ ok: false, errorKind: "claude_unavailable", errorMessage: "CLI 不可用" });
			expect((await unavailable.pollNow({ force: true })).snapshot.latestReading).toBeNull();
		} finally {
			await unavailable.close();
		}
		const signedOut = makeService();
		try {
			loggedIn = false;
			epoch += 300000;
			const paused = await signedOut.pollNow({ force: true });
			expect(paused).toMatchObject({
				outcome: "disabled",
				sample: null,
				anomaly: null,
				snapshot: {
					status: "auth_required",
					latestReading: null,
					lastErrorMessage: null,
					settings: { enabled: true },
				},
			});
			expect(paused.snapshot.nextScheduledPollAtEpochMs).toBeGreaterThanOrEqual(epoch + 300000);
			expect(collect).toHaveBeenCalledTimes(1);
		} finally {
			await signedOut.close();
		}
		epoch += 300000;
		loggedIn = true;
		usage = 64;
		const reopened = makeService();
		try {
			refresh.mockResolvedValueOnce({ ok: true, fromFreshCache: true, reading: makeReading(3, epoch - 600000) });
			expect((await reopened.pollNow({ force: true })).snapshot).toMatchObject({
				status: "probe_error",
				latestReading: null,
			});
			expect(await reopened.pollNow({ force: true })).toMatchObject({
				outcome: "polled",
				anomaly: null,
				sample: { classification: "initial_baseline" },
			});
			expect(reopened.listHistory({ sampleLimit: 10, anomalyLimit: 10, anomalyStatus: "all" }).samples).toHaveLength(
				2,
			);
		} finally {
			await reopened.close();
		}
	});

	it("records baseline, detects unexplained increase anomaly, enforces 30s manual cooldown, handles 429 exponential backoff, and disposes probe on disable", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-usage-service-"));
		tempDirs.push(tempDir);

		let currentEpochMs = 1_797_180_000_000;
		let nextProbeResult: ClaudeAccountUsageProbeRefreshResult = {
			ok: true,
			reading: makeReading(5.0, currentEpochMs),
			fromFreshCache: false,
		};
		let localActivityFlag = false;
		const disposeSpy = vi.fn(async () => undefined);
		const broadcastSnapshots: RuntimeClaudeAccountUsageMonitorSnapshot[] = [];

		const fakeProbe: ClaudeAccountUsageProbe = {
			refresh: async () => nextProbeResult,
			getProbePid: () => 4242,
			dispose: disposeSpy,
		};
		const fakeActivityDetector: LocalClaudeActivityDetector = {
			observeKanbanSessionSummaries: () => undefined,
			collectLocalClaudeActivityEvidence: async ({ windowEndEpochMs }) =>
				makeActivityEvidence(localActivityFlag, windowEndEpochMs),
			getLastLocalClaudeActivityAtEpochMs: () => (localActivityFlag ? currentEpochMs : null),
			getDiagnostics: () => ({
				summaryListErrorCount: 0,
				transcriptReadErrorCount: 0,
				processInspectionErrorCount: 0,
			}),
		};

		const service = createClaudeAccountUsageMonitorService({
			storageDatabasePath: join(tempDir, "monitor-v1.sqlite3"),
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd"),
			listKanbanSessionSummaries: () => [],
			onSnapshotUpdated: (snapshot) => broadcastSnapshots.push(snapshot),
			probe: fakeProbe,
			activityDetector: fakeActivityDetector,
			env: {},
			manualPollCooldownMs: 30_000,
			now: () => currentEpochMs,
		});

		// 1. First poll -> baseline
		const first = await service.pollNow({ force: false });
		expect(first.outcome).toBe("polled");
		expect(first.sample?.classification).toBe("initial_baseline");
		expect(first.anomaly).toBeNull();
		expect(first.snapshot.openAnomalyCount).toBe(0);

		// 2. Poll 5s later without force -> cooldown_skipped
		currentEpochMs += 5_000;
		const cooled = await service.pollNow({ force: false });
		expect(cooled.outcome).toBe("cooldown_skipped");
		expect(cooled.cooldownRemainingMs).toBe(25_000);

		// 3. Poll 60s later with usage increase and NO local activity -> unexplained_increase anomaly!
		currentEpochMs += 60_000;
		localActivityFlag = false;
		nextProbeResult = {
			ok: true,
			reading: makeReading(12.4, currentEpochMs),
			fromFreshCache: false,
		};
		const second = await service.pollNow({ force: false });
		expect(second.outcome).toBe("polled");
		expect(second.sample?.classification).toBe("unexplained_increase");
		expect(second.anomaly).not.toBeNull();
		expect(second.snapshot.openAnomalyCount).toBe(1);

		// 4. Acknowledge the anomaly -> openAnomalyCount drops to 0
		const ack = service.acknowledgeAnomaly({
			anomalyId: second.anomaly?.anomalyId ?? "",
			status: "acknowledged",
		});
		expect(ack.updated).toBe(true);
		expect(ack.snapshot.openAnomalyCount).toBe(0);

		// 5. Simulate 429 rate limit twice -> 15m then 30m exponential backoff
		currentEpochMs += 60_000;
		nextProbeResult = {
			ok: false,
			errorKind: "rate_limited",
			errorMessage: "HTTP 429",
		};
		const rate1 = await service.pollNow({ force: true });
		expect(rate1.outcome).toBe("failed");
		expect(rate1.snapshot.status).toBe("rate_limited");
		expect(rate1.snapshot.latestReading).toEqual(second.snapshot.latestReading);
		expect(rate1.snapshot.latestReading).not.toBeNull();
		expect(rate1.snapshot.backoffUntilEpochMs).toBe(currentEpochMs + 15 * 60_000);

		// Non-forced manual poll during active 429 backoff MUST be skipped instead of escalating backoff.
		const blockedDuringBackoff = await service.pollNow({ force: false });
		expect(blockedDuringBackoff.outcome).toBe("cooldown_skipped");
		expect(blockedDuringBackoff.cooldownRemainingMs).toBe(15 * 60_000);

		currentEpochMs += 60_000;
		const rate2 = await service.pollNow({ force: true });
		expect(rate2.snapshot.backoffUntilEpochMs).toBe(currentEpochMs + 30 * 60_000);

		// 6. Disabling monitor disposes probe immediately
		const disabledSnapshot = await service.updateSettings({ enabled: false });
		expect(disabledSnapshot.status).toBe("disabled");
		expect(disposeSpy).toHaveBeenCalledTimes(1);

		const pollWhileDisabled = await service.pollNow({ force: true });
		expect(pollWhileDisabled.outcome).toBe("disabled");

		expect(broadcastSnapshots.length).toBeGreaterThan(0);
		await service.close();
	});

	it("accumulates slow sub-threshold idle increases against anchor baseline and degrades gracefully on unwritable DB path", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-usage-anchor-"));
		tempDirs.push(tempDir);

		// Unwritable DB path (directory occupies file path) must NOT throw on construction.
		const degradedService = createClaudeAccountUsageMonitorService({
			storageDatabasePath: tempDir,
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd"),
			listKanbanSessionSummaries: () => [],
			probe: {
				refresh: async () => ({ ok: false, errorKind: "probe_error", errorMessage: "unused" }),
				getProbePid: () => null,
				dispose: async () => undefined,
			},
			env: {},
		});
		expect(degradedService.getSnapshot().status).toBe("probe_error");
		await degradedService.close();

		// Anchor baseline test: +0.3% twice (= +0.6% >= 0.5%) triggers anomaly on poll #3!
		let nowMs = 1_797_180_000_000;
		let fiveHour = 10.0;
		const seenBypassFlags: boolean[] = [];
		const service = createClaudeAccountUsageMonitorService({
			storageDatabasePath: join(tempDir, "anchor-v1.sqlite3"),
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd"),
			listKanbanSessionSummaries: () => [],
			probe: {
				refresh: async (opts) => {
					seenBypassFlags.push(opts.bypassFreshCache);
					return { ok: true, reading: makeReading(fiveHour, nowMs), fromFreshCache: false };
				},
				getProbePid: () => 5555,
				dispose: async () => undefined,
			},
			activityDetector: {
				observeKanbanSessionSummaries: () => undefined,
				collectLocalClaudeActivityEvidence: async ({ windowEndEpochMs }) =>
					makeActivityEvidence(false, windowEndEpochMs),
				getLastLocalClaudeActivityAtEpochMs: () => null,
				getDiagnostics: () => ({
					summaryListErrorCount: 0,
					transcriptReadErrorCount: 0,
					processInspectionErrorCount: 0,
				}),
			},
			env: {},
			now: () => nowMs,
		});

		await service.pollNow({ force: true });
		expect(seenBypassFlags[0]).toBe(true);

		nowMs += 300_000;
		fiveHour = 10.3;
		const small1 = await service.pollNow({ force: false });
		expect(small1.sample?.classification).toBe("no_increase");
		expect(small1.anomaly).toBeNull();

		nowMs += 300_000;
		fiveHour = 10.6;
		const small2 = await service.pollNow({ force: false });
		expect(small2.sample?.classification).toBe("unexplained_increase");
		expect(small2.anomaly).not.toBeNull();
		expect(small2.anomaly?.dimensionDeltas[0]?.deltaValue).toBe(0.6);

		await service.close();
	});

	it("awaits in-flight activity collection before closing SQLite and caps attribution window end at reading.fetchedAtEpochMs", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-usage-close-race-"));
		tempDirs.push(tempDir);

		const nowMs = 1_797_180_300_000;
		const cachedReadingAtMs = nowMs - 240_000; // 4 minutes before poll completion
		let seenWindowEnd: number | null = null;
		let releaseActivity!: () => void;
		const activityStarted = new Promise<void>((resolve) => {
			releaseActivity = resolve;
		});
		let finishActivity!: () => void;
		const activityGate = new Promise<void>((resolve) => {
			finishActivity = resolve;
		});

		const service = createClaudeAccountUsageMonitorService({
			storageDatabasePath: join(tempDir, "race-v1.sqlite3"),
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd"),
			listKanbanSessionSummaries: () => [],
			probe: {
				refresh: async () => ({
					ok: true,
					reading: makeReading(8.0, cachedReadingAtMs),
					fromFreshCache: true,
				}),
				getProbePid: () => 5556,
				dispose: async () => undefined,
			},
			activityDetector: {
				observeKanbanSessionSummaries: () => undefined,
				collectLocalClaudeActivityEvidence: async ({ windowEndEpochMs }) => {
					seenWindowEnd = windowEndEpochMs;
					releaseActivity();
					await activityGate;
					return makeActivityEvidence(false, windowEndEpochMs);
				},
				getLastLocalClaudeActivityAtEpochMs: () => null,
				getDiagnostics: () => ({
					summaryListErrorCount: 0,
					transcriptReadErrorCount: 0,
					processInspectionErrorCount: 0,
				}),
			},
			env: {},
			now: () => nowMs,
		});

		const pollPromise = service.pollNow({ force: true });
		await activityStarted;
		expect(seenWindowEnd).toBe(cachedReadingAtMs);

		const closePromise = service.close();
		finishActivity();
		await expect(Promise.all([pollPromise, closePromise])).resolves.toBeDefined();
	});

	it("advances baseline on sub-threshold local activity, establishes baseline for newly appeared metrics, keeps storage degradation error visible, and serializes disable+re-enable", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-usage-fixreview-"));
		tempDirs.push(tempDir);

		// 1. Storage degradation error stays visible even after a successful poll.
		const degradedNowMs = 1_797_180_000_000;
		const degradedService = createClaudeAccountUsageMonitorService({
			storageDatabasePath: tempDir,
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd-degraded"),
			listKanbanSessionSummaries: () => [],
			probe: {
				refresh: async () => ({ ok: true, reading: makeReading(5.0, degradedNowMs), fromFreshCache: false }),
				getProbePid: () => 5557,
				dispose: async () => undefined,
			},
			activityDetector: {
				observeKanbanSessionSummaries: () => undefined,
				collectLocalClaudeActivityEvidence: async ({ windowEndEpochMs }) =>
					makeActivityEvidence(false, windowEndEpochMs),
				getLastLocalClaudeActivityAtEpochMs: () => null,
				getDiagnostics: () => ({
					summaryListErrorCount: 0,
					transcriptReadErrorCount: 0,
					processInspectionErrorCount: 0,
				}),
			},
			env: {},
			now: () => degradedNowMs,
		});
		const degradedPoll = await degradedService.pollNow({ force: true });
		expect(degradedPoll.outcome).toBe("polled");
		expect(degradedPoll.snapshot.status).toBe("probe_error");
		expect(degradedPoll.snapshot.lastErrorMessage).toContain("监测数据库初始化失败");
		await degradedService.close();

		// 2. Sub-threshold local activity advances anchor so old activity cannot mask later idle growth;
		//    and a metric initially missing (sevenDay: null) establishes baseline when it appears.
		let nowMs = 1_797_180_000_000;
		let reading: ClaudeAccountUsageReading = {
			...makeReading(10.0, nowMs),
			sevenDay: null,
		};
		let localActive = false;
		const service = createClaudeAccountUsageMonitorService({
			storageDatabasePath: join(tempDir, "fixreview-v1.sqlite3"),
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd"),
			listKanbanSessionSummaries: () => [],
			probe: {
				refresh: async () => ({ ok: true, reading, fromFreshCache: false }),
				getProbePid: () => 5558,
				dispose: async () => undefined,
			},
			activityDetector: {
				observeKanbanSessionSummaries: () => undefined,
				collectLocalClaudeActivityEvidence: async ({ windowEndEpochMs }) =>
					makeActivityEvidence(localActive, windowEndEpochMs),
				getLastLocalClaudeActivityAtEpochMs: () => (localActive ? nowMs : null),
				getDiagnostics: () => ({
					summaryListErrorCount: 0,
					transcriptReadErrorCount: 0,
					processInspectionErrorCount: 0,
				}),
			},
			env: {},
			now: () => nowMs,
		});

		// Poll 1: initial baseline with sevenDay: null
		await service.pollNow({ force: true });

		// Poll 2: sevenDay appears at 12.0%, fiveHour nudges +0.2% with local activity -> anchor MUST advance!
		nowMs += 300_000;
		localActive = true;
		reading = {
			...makeReading(10.2, nowMs),
			sevenDay: { utilizationPercent: 12.0, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
		};
		const poll2 = await service.pollNow({ force: false });
		expect(poll2.sample?.classification).toBe("no_increase");

		// Poll 3: completely idle, sevenDay jumps 12% -> 22% -> MUST trigger unexplained_increase!
		nowMs += 600_000;
		localActive = false;
		reading = {
			...makeReading(10.2, nowMs),
			sevenDay: { utilizationPercent: 22.0, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
		};
		const poll3 = await service.pollNow({ force: false });
		expect(poll3.sample?.classification).toBe("unexplained_increase");
		expect(poll3.anomaly?.dimensionDeltas.some((d) => d.dimensionKey === "seven_day")).toBe(true);

		// 3. Concurrent disable -> re-enable while started leaves monitor enabled with a scheduled next poll.
		service.start();
		const [disabledSnap, reenabledSnap] = await Promise.all([
			service.updateSettings({ enabled: false }),
			service.updateSettings({ enabled: true }),
		]);
		expect(disabledSnap.status).toBe("disabled");
		expect(reenabledSnap.settings.enabled).toBe(true);
		expect(reenabledSnap.status).toBe("starting_probe");
		expect(reenabledSnap.nextScheduledPollAtEpochMs).not.toBeNull();
		await service.close();
	});
});
