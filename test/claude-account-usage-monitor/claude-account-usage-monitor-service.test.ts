import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createClaudeAccountUsageMonitorService,
	isClaudeAccountUsageMonitorAutoStartDisabledByEnvironment,
} from "../../src/claude-account-usage-monitor/claude-account-usage-monitor-service";
import { createClaudeAccountUsageMonitorStore } from "../../src/claude-account-usage-monitor/claude-account-usage-monitor-store";
import type {
	ClaudeAccountUsageProbe,
	ClaudeAccountUsageProbeRefreshResult,
} from "../../src/claude-account-usage-monitor/claude-account-usage-probe";
import type { LocalClaudeActivityDetector } from "../../src/claude-account-usage-monitor/local-claude-activity-detector";
import { calculateSessionWeeklyShare } from "../../src/claude-account-usage-monitor/session-weekly-share";
import {
	evaluateClaudeUsageDelta,
	reconcilePeerActivity,
} from "../../src/claude-account-usage-monitor/usage-delta-anomaly-evaluator";
import {
	type ClaudeAccountUsageReading,
	type ClaudeAccountUsageSampleRecord,
	type LocalClaudeActivityEvidence,
	type RuntimeClaudeAccountUsageMonitorSnapshot,
	runtimeClaudeAccountUsageMonitorSnapshotSchema,
} from "../../src/core/claude-account-usage-monitor-contract";
import { readLocalDeviceUsage } from "../../src/peer-kanban-instance-access/device-account-usage";

function makeReading(fiveHour: number, fetchedAtEpochMs: number, weekly = 12): ClaudeAccountUsageReading {
	return {
		fetchedAtEpochMs,
		source: "claude_json_cache",
		accountUuid: "acct-1",
		emailAddress: "dev@example.com",
		organizationName: "Org",
		planTier: "Max",
		fiveHour: { utilizationPercent: fiveHour, isPrecise: true, resetsAtIso: "2026-12-13T21:00:00.000Z" },
		sevenDay: { utilizationPercent: weekly, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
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

const sessionStart = Date.parse("2026-12-13T16:00:00Z");

function weeklySample(minutes: number, used: number): ClaudeAccountUsageSampleRecord {
	const at = sessionStart + minutes * 60_000;
	const reading = makeReading(80, at);
	reading.sevenDay = { utilizationPercent: used, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00Z" };
	return {
		sampleId: String(minutes),
		sampledAtEpochMs: at + 1000,
		reading,
		classification: "no_increase",
		dimensionDeltas: [],
		localActivityEvidence: null,
		anomalyId: null,
	};
}

describe("当前 Session 的周用量占比", () => {
	const latest = weeklySample(60, 40);
	const calculate = (...older: ClaudeAccountUsageSampleRecord[]) =>
		calculateSessionWeeklyShare(latest.reading, () => [latest, ...older]);

	it("用实际采集时间和周读数计算两个分母，忽略 5 小时自身的百分比", () => {
		expect(calculate(weeklySample(0, 30))).toEqual({
			kind: "point",
			startEpochMs: sessionStart,
			isPrecise: true,
			ofLimitPercent: { min: 10, max: 10 },
			ofUsedPercent: { min: 25, max: 25 },
		});
	});

	it("夹住起点的两次读数给出上下界；漏掉前一条时只报告可确认的下限", () => {
		const first = weeklySample(2, 31);
		const before = weeklySample(-2, 30);
		before.reading.sevenDay = { utilizationPercent: 30, isPrecise: false, resetsAtIso: "2026-12-20T00:00:10Z" };
		before.sampledAtEpochMs = sessionStart + 500;
		expect(calculate(first, before)).toEqual({
			kind: "range",
			startEpochMs: sessionStart,
			isPrecise: false,
			ofLimitPercent: { min: 9, max: 10 },
			ofUsedPercent: { min: 22.5, max: 25 },
		});
		expect(calculate(first)).toMatchObject({
			kind: "lower_bound",
			startEpochMs: first.reading.fetchedAtEpochMs,
			ofLimitPercent: { min: 9, max: null },
			ofUsedPercent: { min: 22.5, max: null },
		});
		expect(calculate()).toEqual({ kind: "unavailable", reason: "missing_history" });
		first.classification = "initial_baseline";
		expect(calculate(first, before)).toMatchObject({ kind: "lower_bound" });
	});

	it("跨周仅取新周，零分母不生成比值", () => {
		const reading = weeklySample(60, 4).reading;
		reading.sevenDay = { utilizationPercent: 4, isPrecise: true, resetsAtIso: "2026-12-20T16:30:00Z" };
		const previousWeek = weeklySample(30, 90);
		previousWeek.reading.sevenDay = { utilizationPercent: 90, isPrecise: true, resetsAtIso: "2026-12-13T16:30:15Z" };
		expect(calculateSessionWeeklyShare(reading, () => [previousWeek])).toMatchObject({
			kind: "point",
			startEpochMs: sessionStart + 30 * 60_000,
			ofLimitPercent: { min: 4, max: 4 },
			ofUsedPercent: { min: 100, max: 100 },
		});
		expect(calculateSessionWeeklyShare(weeklySample(5, 0).reading, () => [])).toMatchObject({
			ofLimitPercent: { min: 0, max: 0 },
			ofUsedPercent: null,
		});
	});

	it("跳过单次缺失的周窗口，兼容同邮箱旧记录，但遇到登录基线或换号就停止", () => {
		const partial = weeklySample(15, 33);
		partial.reading.source = "pty_screen_fallback";
		partial.reading.sevenDay = { utilizationPercent: 33, isPrecise: false, resetsAtIso: null };
		const start = weeklySample(0, 30);
		start.reading.accountUuid = null;
		start.reading.emailAddress = "Dev@Example.com";
		expect(calculate(partial, start)).toMatchObject({ kind: "point", ofLimitPercent: { min: 10 } });
		partial.reading.sevenDay = null;
		expect(calculate(partial, start)).toMatchObject({ kind: "point", ofLimitPercent: { min: 10 } });
		partial.classification = "initial_baseline";
		expect(calculate(partial, start)).toMatchObject({ reason: "missing_history" });
		partial.classification = "account_switched";
		expect(calculate(partial, start)).toMatchObject({ reason: "account_changed" });
		partial.classification = "no_increase";
		partial.reading.accountUuid = null;
		partial.reading.emailAddress = null;
		expect(calculate(weeklySample(20, 35), partial, start)).toMatchObject({
			kind: "lower_bound",
			ofLimitPercent: { min: 5, max: null },
		});
	});

	it("整数读数的取整误差不掩盖两次精确读数间的回落", () => {
		const coarse = weeklySample(20, 40);
		coarse.reading.sevenDay = { utilizationPercent: 40, isPrecise: false, resetsAtIso: "2026-12-20T00:00:00Z" };
		const precise = weeklySample(30, 39.7);
		expect(calculate(precise, coarse, weeklySample(0, 30))).toMatchObject({
			kind: "point",
			ofLimitPercent: { min: 10 },
		});
		expect(calculate(precise, coarse, weeklySample(0, 39.9))).toMatchObject({ reason: "usage_decreased" });
		expect(calculate(weeklySample(30, 39), coarse)).toMatchObject({ reason: "usage_decreased" });
	});

	it("检查累计回落，较早的取整误差不会覆盖已知下限或形成虚假的单值", () => {
		const coarse = weeklySample(20, 40);
		coarse.reading.sevenDay = { utilizationPercent: 40, isPrecise: false, resetsAtIso: "2026-12-20T00:00:00Z" };
		const end = weeklySample(60, 39);
		end.reading.sevenDay = { ...coarse.reading.sevenDay, utilizationPercent: 39 };
		expect(calculateSessionWeeklyShare(end.reading, () => [end, weeklySample(30, 39.5), coarse])).toMatchObject({
			reason: "usage_decreased",
		});
		expect(calculate(weeklySample(30, 39.6), coarse)).toMatchObject({
			kind: "lower_bound",
			isPrecise: true,
			ofLimitPercent: { min: expect.closeTo(0.4), max: null },
		});
		const inverted = weeklySample(-2, 31);
		inverted.reading.sevenDay = { ...coarse.reading.sevenDay, utilizationPercent: 31 };
		expect(calculate(weeklySample(2, 30.4), inverted)).toMatchObject({
			kind: "lower_bound",
			ofLimitPercent: { min: expect.closeTo(9.6), max: null },
		});
	});

	it("高精度小额读数计算后再格式化，占比不超过 100%", () => {
		expect(calculateSessionWeeklyShare(weeklySample(60, 0.06).reading, () => [weeklySample(0, 0)])).toMatchObject({
			ofLimitPercent: { min: 0.06, max: 0.06 },
			ofUsedPercent: { min: 100, max: 100 },
		});
	});

	it("向下取整的中间读数不能抬高下限，最新整数低于已知精确用量时暂停推算", () => {
		const rounded = weeklySample(40, 39);
		rounded.reading.sevenDay = { utilizationPercent: 39, isPrecise: false, resetsAtIso: "2026-12-20T00:00:00Z" };
		expect(calculate(rounded, weeklySample(0, 39.4))).toMatchObject({
			kind: "point",
			ofLimitPercent: { min: expect.closeTo(0.6), max: expect.closeTo(0.6) },
			ofUsedPercent: { min: expect.closeTo(1.5), max: expect.closeTo(1.5) },
		});
		expect(calculate(rounded, weeklySample(-2, 39.4))).toMatchObject({
			kind: "range",
			ofLimitPercent: { min: 0, max: expect.closeTo(0.6) },
		});
		expect(calculate(rounded, weeklySample(20, 39.4))).toMatchObject({
			kind: "lower_bound",
			ofLimitPercent: { min: expect.closeTo(0.6), max: null },
		});
		expect(
			calculateSessionWeeklyShare(rounded.reading, () => [weeklySample(20, 39.4), weeklySample(-2, 38)]),
		).toEqual({ kind: "unavailable", reason: "usage_decreased" });
	});

	it("无法确认同账号、同周期或读数中途回落时不拼接历史", () => {
		const previous = weeklySample(5, 30);
		previous.reading.accountUuid = "other";
		expect(calculate(previous)).toEqual({ kind: "unavailable", reason: "account_changed" });
		expect(calculate(weeklySample(20, 28), weeklySample(0, 30))).toEqual({
			kind: "unavailable",
			reason: "usage_decreased",
		});
		expect(calculateSessionWeeklyShare({ ...latest.reading, fiveHour: null }, () => [])).toEqual({
			kind: "unavailable",
			reason: "unknown_window",
		});
		const differentWeek = weeklySample(15, 10);
		differentWeek.reading.sevenDay = { utilizationPercent: 10, isPrecise: true, resetsAtIso: "2026-12-20T03:00:00Z" };
		expect(calculate(differentWeek)).toEqual({ kind: "unavailable", reason: "unknown_window" });
	});
});

describe("createClaudeAccountUsageMonitorService", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("同号两端按读数时间核对，已解释增长不告警，离线和切号不沿用旧证据", async () => {
		const dir = await mkdtemp(join(tmpdir(), "usage-peers-"));
		tempDirs.push(dir);
		let now = 1_797_180_000_000;
		let amount = 5;
		let uuid = "acct-1";
		let otherLast: number | null = null;
		const detector: LocalClaudeActivityDetector = {
			observeKanbanSessionSummaries: () => undefined,
			collectLocalClaudeActivityEvidence: async ({ windowEndEpochMs }) =>
				makeActivityEvidence(false, windowEndEpochMs),
			getLastLocalClaudeActivityAtEpochMs: () => null,
			getDiagnostics: () => ({
				summaryListErrorCount: 0,
				transcriptReadErrorCount: 0,
				processInspectionErrorCount: 0,
			}),
		};
		const shared = {
			probeWorkingDirectoryPath: dir,
			listKanbanSessionSummaries: () => [],
			probe: {
				refresh: async () => ({
					ok: true as const,
					reading: { ...makeReading(5, now, amount), accountUuid: uuid },
					fromFreshCache: false,
				}),
				verifyAccount: async (id: string) => id === uuid,
				getProbePid: () => null,
				dispose: async () => {},
			},
			activityDetector: detector,
			now: () => now,
		};
		const refreshRemote = vi.fn<ClaudeAccountUsageProbe["refresh"]>(shared.probe.refresh);
		const remote = createClaudeAccountUsageMonitorService({
			...shared,
			probe: { ...shared.probe, refresh: refreshRemote },
			storageDatabasePath: join(dir, "remote.sqlite"),
			peerActivityDetector: { ...detector, getLastLocalClaudeActivityAtEpochMs: () => otherLast },
		});
		const check = vi.fn(remote.checkLocalActivity);
		const local = createClaudeAccountUsageMonitorService({
			...shared,
			storageDatabasePath: join(dir, "local.sqlite"),
			checkPeerActivity: check,
		});
		try {
			await Promise.all([remote.pollNow(), local.pollNow()]);
			expect(check).not.toHaveBeenCalled();
			now += 240000;
			refreshRemote.mockResolvedValueOnce({ ok: false, errorKind: "rate_limited", errorMessage: "429" });
			expect((await remote.pollNow()).snapshot.status).toBe("rate_limited");
			otherLast = now - 30000;
			amount = 9;
			const explained = await local.pollNow();
			expect(explained.sample?.classification).toBe("explained_peer_activity");
			expect(explained.snapshot.openAnomalyCount).toBe(0);
			expect(check).toHaveBeenCalledOnce();
			const request = check.mock.calls[0]?.[0];
			if (!request) throw new Error("核对请求未发送");
			expect(
				await Promise.all([
					remote.checkLocalActivity({ ...request, windowStarts: [now - 5_000] }),
					remote.checkLocalActivity({ ...request, windowStarts: [now - 60_000] }),
				]),
			).toEqual([["idle"], ["active"]]);
			expect(check.mock.calls[0]?.[0]).toMatchObject({ windowEnd: now, windowStarts: [now - 600000] });
			expect(
				await remote.checkLocalActivity({
					accountFingerprint: "a".repeat(24),
					windowStarts: [now - 60000],
					windowEnd: now,
				}),
			).toEqual(["unknown"]);
			now += 60000;
			otherLast = now + 1;
			amount = 12;
			const unexplained = await local.pollNow();
			expect(unexplained.anomaly?.dimensionDeltas[0]?.deltaValue).toBe(3);
			expect(unexplained.anomaly?.summaryText).toContain("待核实");
			const [summary] = readLocalDeviceUsage(local);
			expect(summary?.maskedEmail).toBe("d***@example.com");
			const reading = makeReading(12, now);
			reading.fiveHour = { utilizationPercent: 12, isPrecise: true, resetsAtIso: "x".repeat(100) };
			expect(
				readLocalDeviceUsage({
					getSnapshot: () => ({ ...local.getSnapshot(), latestReading: reading }),
					listHistory: local.listHistory,
				})[0]?.fiveHour?.resetsAtIso,
			).toBeNull();
			expect(summary?.monitor?.latestAnomaly?.deltas[0]).toMatchObject({ kind: "seven_day", deltaValue: 3 });
			const weekly = unexplained.anomaly;
			if (!weekly) throw new Error("缺少周额度告警");
			const [withLegacyHistory] = readLocalDeviceUsage({
				getSnapshot: local.getSnapshot,
				listHistory: () => ({
					samples: [],
					anomalies: [{ ...weekly, status: "historical", detectedAtEpochMs: now + 1 }],
				}),
			});
			expect(withLegacyHistory?.monitor?.latestAnomaly).toEqual(summary?.monitor?.latestAnomaly);
			expect(JSON.stringify(summary)).not.toMatch(/dev@|acct-1|localActivity|probePid|summaryText|anomalyId|note/);
			now += 60000;
			check.mockRejectedValueOnce(new Error("offline"));
			amount = 14;
			expect((await local.pollNow()).snapshot.openAnomalyCount).toBe(2);
			now += 60000;
			uuid = "acct-2";
			expect((await local.pollNow()).sample?.classification).toBe("account_switched");
			expect(readLocalDeviceUsage(local)[0]?.monitor?.latestAnomaly?.isCurrentAccount).toBe(false);
			await local.updateSettings({ enabled: false });
			expect(readLocalDeviceUsage(local)[0]).toMatchObject({
				fiveHour: null,
				sevenDay: null,
				maskedEmail: null,
				accountFingerprint: null,
			});
		} finally {
			await Promise.all([remote.close(), local.close()]);
		}
	});

	it("跨周期仅剔除有同账号活动证据的增长维度", async () => {
		const end = Date.parse("2026-12-13T16:02:00Z");
		const before = makeReading(5, end - 300000, 12);
		const current = makeReading(5, end, 19);
		const scope = { scopeKey: "opus", scopeLabel: "Opus", isPrecise: true };
		before.scopedWeeklyLimits = [{ ...scope, utilizationPercent: 99, resetsAtIso: "2026-12-13T16:00:00Z" }];
		current.scopedWeeklyLimits = [{ ...scope, utilizationPercent: 5, resetsAtIso: "2026-12-20T16:00:00Z" }];
		const input = {
			previousReading: before,
			currentReading: current,
			localActivity: makeActivityEvidence(false, end),
		};
		const evaluation = evaluateClaudeUsageDelta({
			...input,
			minimumAlertDeltaPercent: 0.5,
			lastLocalClaudeActivityAtEpochMs: null,
		});
		const result = await reconcilePeerActivity({
			...input,
			evaluation,
			check: async ({ windowStarts }) => windowStarts.map((start) => (start <= end - 180000 ? "active" : "idle")),
		});
		expect(result.classification).toBe("unexplained_increase");
		expect(result.significantPositiveDeltas.map((d) => d.dimensionKey)).toEqual(["scoped:opus"]);
	});

	it("重新启动后仅在确认登录和采样后恢复占比，停用即隐藏", async () => {
		const dir = await mkdtemp(join(tmpdir(), "monitor-share-"));
		tempDirs.push(dir);
		let reading = weeklySample(0, 30).reading;
		const makeService = (store = createClaudeAccountUsageMonitorStore(join(dir, "test.sqlite"))) =>
			createClaudeAccountUsageMonitorService({
				store,
				storageDatabasePath: join(dir, "test.sqlite"),
				probeWorkingDirectoryPath: dir,
				listKanbanSessionSummaries: () => [],
				now: () => reading.fetchedAtEpochMs + 1_000,
				probe: {
					getProbePid: () => null,
					dispose: async () => {},
					refresh: async () => ({ ok: true, reading, fromFreshCache: false }),
				},
				activityDetector: {
					observeKanbanSessionSummaries: () => undefined,
					collectLocalClaudeActivityEvidence: async () => makeActivityEvidence(false, reading.fetchedAtEpochMs),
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
			await service.pollNow({ force: true });
			reading = weeklySample(60, 40).reading;
			const { snapshot } = await service.pollNow({ force: true });
			expect(runtimeClaudeAccountUsageMonitorSnapshotSchema.parse(snapshot).currentSessionWeeklyShare).toMatchObject(
				{
					ofUsedPercent: { min: 25, max: 25 },
					ofLimitPercent: { min: 10, max: 10 },
				},
			);
		} finally {
			await service.close();
		}
		const store = createClaudeAccountUsageMonitorStore(join(dir, "test.sqlite"));
		const list = vi.spyOn(store, "listSamplesSinceWithPredecessor").mockImplementationOnce(() => {
			throw new Error("SQLITE_BUSY");
		});
		const reopened = makeService(store);
		try {
			expect(reopened.getSnapshot().currentSessionWeeklyShare).toBeUndefined();
			const { snapshot } = await reopened.pollNow({ force: true });
			expect(snapshot.currentSessionWeeklyShare).toMatchObject({ kind: "point", ofLimitPercent: { min: 10 } });
			expect(reopened.getSnapshot().currentSessionWeeklyShare).toEqual(snapshot.currentSessionWeeklyShare);
			expect(list).toHaveBeenCalledTimes(2);
			reading = { ...reading, accountUuid: null, emailAddress: null };
			expect(await reopened.pollNow({ force: true })).toMatchObject({
				outcome: "failed",
				sample: null,
				snapshot: { status: "probe_error", latestReading: null },
			});
			reading = { ...reading, accountUuid: "another-account", emailAddress: "other@example.com" };
			const switched = await reopened.pollNow({ force: true });
			expect(switched.sample?.classification).toBe("account_switched");
			expect(store.getLatestSample()?.reading.accountUuid).toBe("another-account");
			expect(switched.snapshot.currentSessionWeeklyShare).toEqual({
				kind: "unavailable",
				reason: "account_changed",
			});
			reading = {
				...weeklySample(61, 41).reading,
				accountUuid: "another-account",
				emailAddress: "other@example.com",
			};
			expect((await reopened.pollNow({ force: true })).snapshot.currentSessionWeeklyShare).toMatchObject({
				reason: "account_changed",
			});
			reading = weeklySample(62, 42).reading;
			expect((await reopened.pollNow({ force: true })).snapshot.currentSessionWeeklyShare).toMatchObject({
				reason: "account_changed",
			});
			reading = { ...weeklySample(62, 45).reading, accountUuid: null, emailAddress: "third@example.com" };
			expect((await reopened.pollNow({ force: true })).sample?.classification).toBe("account_switched");
			expect((await reopened.updateSettings({ enabled: false })).currentSessionWeeklyShare).toBeUndefined();
		} finally {
			await reopened.close();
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
			reading: makeReading(5, currentEpochMs, 12.5),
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
		let reading = makeReading(80, nowMs, 10);
		const seenBypassFlags: boolean[] = [];
		const service = createClaudeAccountUsageMonitorService({
			storageDatabasePath: join(tempDir, "anchor-v1.sqlite3"),
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd"),
			listKanbanSessionSummaries: () => [],
			probe: {
				refresh: async (opts) => {
					seenBypassFlags.push(opts.bypassFreshCache);
					return { ok: true, reading, fromFreshCache: false };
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
		reading = makeReading(2, nowMs, 10.3);
		reading.fiveHour = { utilizationPercent: 2, isPrecise: true, resetsAtIso: "2026-12-14T02:00:00Z" };
		const small1 = await service.pollNow({ force: false });
		expect(small1.sample?.classification).toBe("no_increase");
		expect(small1.anomaly).toBeNull();

		nowMs += 300_000;
		reading = makeReading(85, nowMs, 10.6);
		const small2 = await service.pollNow({ force: false });
		expect(small2.sample?.classification).toBe("unexplained_increase");
		expect(small2.anomaly).not.toBeNull();
		expect(small2.anomaly?.dimensionDeltas).toMatchObject([{ dimensionKey: "seven_day", deltaValue: 0.6 }]);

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
