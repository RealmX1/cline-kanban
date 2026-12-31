import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceAccountUsageSchema } from "../../../src/core/device-account-usage-contract";
import { CodexDeviceUsage } from "../../../src/subscription-quota/codex-device-usage";
import {
	probeCodexQuotaViaAppServer,
	resolveCodexAccountIdentity,
} from "../../../src/subscription-quota/probes/codex-quota-probe";
import { SubscriptionQuotaControlPlaneStorage } from "../../../src/subscription-quota/quota-control-plane-storage";
import { SubscriptionQuotaForecastService } from "../../../src/subscription-quota/subscription-quota-forecast-service";
import { createTempDir } from "../../utilities/temp-dir";

const NOW = 1_797_100_000_000;
let home: ReturnType<typeof createTempDir>;
let usage: CodexDeviceUsage;
let now: number;
let enabled: boolean;
function login(id: string | null, at = NOW - 60_000) {
	const file = join(home.path, "auth.json");
	writeFileSync(file, JSON.stringify({ tokens: { access_token: "private-token", account_id: id } }));
	utimesSync(file, at / 1000, at / 1000);
	return resolveCodexAccountIdentity().accountFingerprint;
}
function sample(
	payload: unknown,
	sampledAtEpochMs = now,
	accountFingerprint = resolveCodexAccountIdentity().accountFingerprint,
) {
	usage.observe({ accountFingerprint, sampledAtEpochMs, payload });
	return deviceAccountUsageSchema.parse(usage.read());
}

beforeEach(() => {
	home = createTempDir("codex-device-");
	vi.stubEnv("HOME", home.path);
	vi.stubEnv("CODEX_HOME", home.path);
	now = NOW;
	enabled = true;
	usage = new CodexDeviceUsage(
		() => enabled,
		() => now,
	);
	login("private-id");
});
afterEach(() => {
	vi.unstubAllEnvs();
	home.cleanup();
});

describe("Codex 本机只读设备摘要", () => {
	it("按实际时长识别调换的窗口，优先 codex 桶，秒和毫秒重置时间各自换算，输出仅含白名单字段", () => {
		const row = sample({
			accountId: "private-id",
			rateLimits: { primary: { usedPercent: 99 } },
			rateLimitsByLimitId: {
				codex: {
					planType: "pro",
					primary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: NOW / 1000 + 3600 },
					secondary: { usedPercent: 0, windowDurationMins: 180, resetsAt: NOW + 60000 },
					credits: "private-credit",
					rateLimitResetCredits: "private-coupon",
				},
			},
		});
		expect(row).toEqual({
			providerId: "codex",
			accountFingerprint: expect.stringMatching(/^[a-f0-9]{24}$/),
			maskedEmail: null,
			planTier: "pro",
			sampledAtEpochMs: NOW,
			codex: { status: "signed_in", shortWindowMinutes: 180 },
			fiveHour: { utilizationPercent: 0, isPrecise: false, resetsAtIso: new Date(NOW + 60000).toISOString() },
			sevenDay: { utilizationPercent: 41, isPrecise: false, resetsAtIso: new Date(NOW + 3600000).toISOString() },
		});
		now += 60000;
		expect(usage.read().fiveHour).toBeNull();
		expect(usage.read().sevenDay?.utilizationPercent).toBe(41);
		now += 7200000;
		expect(usage.read().sampledAtEpochMs).toBeNull();
	});
	it.each([
		[null, null, 12, 43],
		[10080, null, 43, 12],
		[null, 300, 43, 12],
		[300, 10080, 12, 43],
		[180, 300, 12, null],
		[10080, 10080, null, 12],
		[1440, 43200, null, null],
		[0, -1, null, null],
	])("主次窗口 %s / %s 分钟，不将日或月误作周", (a, b, hourly, weekly) => {
		const row = sample({
			primary: { used_percent: 12, window_duration_mins: a },
			secondary: { used_percent: 43, window_duration_mins: b },
		});
		expect(row.fiveHour?.utilizationPercent ?? null).toBe(hourly);
		expect(row.sevenDay?.utilizationPercent ?? null).toBe(weekly);
	});
	it("单个主周窗、单个次短窗、缺省单窗和畸形字段都不沿用旧值", () => {
		expect(sample({ primary: { used_percent: 8, window_minutes: 10080 } })).toMatchObject({
			fiveHour: null,
			sevenDay: { utilizationPercent: 8 },
		});
		expect(sample({ secondary: { usedPercent: 6.5, windowDurationMins: 90 } })).toMatchObject({
			fiveHour: { utilizationPercent: 6.5 },
			sevenDay: null,
		});
		expect(sample({ primary: { usedPercent: 19 } })).toMatchObject({
			codex: { shortWindowMinutes: 300 },
			sevenDay: null,
		});
		expect(sample({ secondary: { usedPercent: 17 } })).toMatchObject({
			fiveHour: null,
			sevenDay: { utilizationPercent: 17 },
		});
		expect(
			sample({
				primary: { usedPercent: 42, resetsAt: 1e30 },
				secondary: { usedPercent: 101 },
				planType: "private-id",
			}),
		).toMatchObject({ fiveHour: { resetsAtIso: null }, sevenDay: null, planTier: null });
		expect(sample({ rateLimits: null })).toMatchObject({ sampledAtEpochMs: null, fiveHour: null, sevenDay: null });
		expect(sample({ rateLimitsByLimitId: { other: {} } }).sampledAtEpochMs).toBeNull();
		expect(sample({ primary: { usedPercent: 101 } }).codex?.shortWindowMinutes).toBeNull();
	});
	it("同号凭据续期保留有效样本，传输失败标记上次时间，归属不明的慢 RPC 不能覆盖新样本", () => {
		const credentialsAtStart = resolveCodexAccountIdentity().credentialsUpdatedAtEpochMs;
		const payload = {
			primary: { usedPercent: 23, resetsAt: NOW / 1000 + 12.5 },
			secondary: { usedPercent: 42, resetsAt: new Date(NOW + 60000).toISOString() },
		};
		sample(payload);
		now += 3000;
		const accountFingerprint = login("private-id", now);
		expect(usage.read().fiveHour?.resetsAtIso).toBe(new Date(NOW + 12500).toISOString());
		expect(usage.read().sevenDay?.resetsAtIso).toBe(new Date(NOW + 60000).toISOString());
		expect(sample(payload, NOW + 1).sampledAtEpochMs).toBe(NOW);
		usage.observe({
			accountFingerprint,
			credentialsAtStart,
			sampledAtEpochMs: now,
			payload: { primary: { usedPercent: 50 } },
		});
		expect(usage.read().fiveHour?.utilizationPercent).toBe(23);
		usage.observe({
			accountFingerprint,
			credentialsAtStart,
			sampledAtEpochMs: now,
			payload: null,
			transportFailed: true,
		});
		expect(usage.read()).toMatchObject({
			sampledAtEpochMs: NOW,
			codex: { previousSample: true },
			fiveHour: { utilizationPercent: 23 },
		});
		usage.observe({
			accountFingerprint,
			credentialsAtStart,
			sampledAtEpochMs: now,
			payload: { ...payload, accountId: "private-id" },
		});
		expect(usage.read().sampledAtEpochMs).toBe(now);
		expect(usage.read().codex?.previousSample).toBeUndefined();
		expect(sample(null)).toMatchObject({ sampledAtEpochMs: null, fiveHour: null, sevenDay: null });
	});
	it("快速切回原账号不接收中途账号的迟到日志，最后窗口重置后隐藏全部读数元数据", () => {
		sample({ planType: "pro", primary: { usedPercent: 12, resetsAt: NOW + 6000 } });
		login("other-id", NOW + 1000);
		login("private-id", NOW + 3000);
		now += 4000;
		expect(sample({ primary: { usedPercent: 91 } }, NOW + 2000).fiveHour?.utilizationPercent).toBe(12);
		now += 2000;
		expect(usage.read()).toMatchObject({
			fiveHour: null,
			sevenDay: null,
			sampledAtEpochMs: null,
			planTier: null,
			codex: { shortWindowMinutes: null },
		});
	});
	it("切号、回扫、过期响应、错误归属、无稳定 ID、退出登录和停用时不串号", () => {
		const payload = { primary: { usedPercent: 23 } };
		const old = sample(payload);
		const current = login("new-id", NOW);
		expect(usage.read()).toMatchObject({ accountFingerprint: current, fiveHour: null });
		expect(sample(payload, NOW, old.accountFingerprint ?? "")).toMatchObject({ fiveHour: null });
		expect(sample(payload, NOW - 10)).toMatchObject({ fiveHour: null });
		expect(sample({ ...payload, accountId: "private-id" }).fiveHour).toBeNull();
		expect(sample({ ...payload, limit_id: "other" }).fiveHour).toBeNull();
		expect(sample(payload).fiveHour?.utilizationPercent).toBe(23);
		login(null);
		expect(sample(payload)).toMatchObject({
			accountFingerprint: null,
			fiveHour: null,
			codex: { status: "unidentified" },
		});
		writeFileSync(join(home.path, "auth.json"), "{}");
		expect(usage.read()).toMatchObject({ accountFingerprint: null, codex: { status: "no_credentials" } });
		login("private-id");
		enabled = false;
		expect(sample(payload)).toMatchObject({
			accountFingerprint: null,
			fiveHour: null,
			codex: { status: "disabled" },
		});
	});
	it("探测开始前已取消时不启动缺失的命令", async () => {
		const result = await probeCodexQuotaViaAppServer({
			codexBinary: join(home.path, "missing-codex"),
			samplingInstanceId: "local",
			signal: AbortSignal.abort(),
		});
		expect(result.pools[0]?.error).toBe("Codex quota probe aborted.");
	});
	it("原有 app-server 只读 RPC 的样本可直接使用，不需额外探测", async () => {
		const fetchImpl = vi.fn<typeof fetch>();
		await probeCodexQuotaViaAppServer({
			codexBinary: process.execPath,
			codexArgs: [
				"-e",
				`
				require("node:readline").createInterface({input: process.stdin}).on("line", line => {
					const {method, id} = JSON.parse(line);
					if (method === "initialize") console.log(JSON.stringify({id, result:{}}));
					else if (method === "account/rateLimits/read") console.log(JSON.stringify({id, result:{
						rateLimits: {secondary:{usedPercent:27}}, rateLimitResetCredits:{availableCount:0}
					}}));
					else if (method !== "initialized") process.exit(2);
				});
			`,
			],
			samplingInstanceId: "local",
			now: () => NOW,
			onRateLimits: usage.observe,
			fetchImpl,
		});
		expect(usage.read().sevenDay?.utilizationPercent).toBe(27);
		expect(fetchImpl).not.toHaveBeenCalled();
	});
	it("只采纳本机合并前的 rollout，后到旧样本和同号对端观测不覆盖本机", () => {
		const service = new SubscriptionQuotaForecastService({
			localInstanceId: "local",
			localInstanceDisplayName: "local",
			storage: new SubscriptionQuotaControlPlaneStorage(home.path),
			now: () => NOW,
		});
		service.ingestPassiveCodexRolloutRateLimits({
			rateLimitsPayload: { primary: { used_percent: 22, window_minutes: 300 } },
			observedAtEpochMs: NOW,
		});
		service.ingestPassiveCodexRolloutRateLimits({
			rateLimitsPayload: { primary: { used_percent: 77 } },
			observedAtEpochMs: NOW - 1000,
		});
		const observation = service
			.buildLocalPeerReplicationResponse()
			.observations.find((obs) => obs.providerId === "codex");
		if (!observation) throw new Error("缺少本机样本");
		service.ingestPeerReplicationResponse({
			instanceId: "peer",
			generatedAtEpochMs: NOW,
			knownCredentialFingerprints: [],
			observations: [
				{
					...observation,
					samplingInstanceId: "peer",
					sampledAtEpochMs: NOW + 1,
					pools: observation.pools.map((pool) => ({
						...pool,
						secondaryWindow: pool.secondaryWindow && { ...pool.secondaryWindow, usedPercent: 99 },
					})),
				},
			],
		});
		expect(service.codexDeviceUsage.read().fiveHour?.utilizationPercent).toBe(22);
	});
});
