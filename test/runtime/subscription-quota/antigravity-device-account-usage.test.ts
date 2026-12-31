import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localDeviceUsageSchema } from "../../../src/core/device-account-usage-contract";
import { createAntigravityDeviceUsageReader } from "../../../src/subscription-quota/antigravity-device-account-usage";
import {
	probeAntigravityQuotaReadOnly,
	resetAntigravityUsageUnsupportedLatchForTests,
} from "../../../src/subscription-quota/probes/antigravity-quota-probe";
import { computeSubscriptionAccountFingerprint } from "../../../src/subscription-quota/quota-control-plane-storage";
import { createTempDir } from "../../utilities/temp-dir";

const epoch = Date.parse("2026-12-16T01:00:00Z");
const groups = [
	{
		name: "Gemini Models",
		buckets: [
			{ window: "weekly", remaining_fraction: 0.72, id: "private", reset_time: "2026-12-21T08:00:00+08:00" },
			{ window: "5h", disabled: true, remaining_fraction: 1 },
			{ window: "daily", remaining_fraction: 0.01 },
		],
	},
	{
		name: "Claude and GPT models",
		buckets: [
			{ window: "5h", remainingFraction: 0.375, resetTime: "2026-12-16T01:00:15Z" },
			{ window: "weekly", remainingFraction: 1, resetTime: "private" },
			{ window: "5h", disabled: true, remaining_fraction: 0 },
		],
	},
	{ name: "Disabled", buckets: [{ window: "weekly", disabled: true, remaining_fraction: 0 }] },
	{ name: "Missing", buckets: [{ window: "weekly" }, { window: "5h", remaining_fraction: null }] },
];
const output = {
	stdout: JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } }),
	stderr: "private",
};

describe("Antigravity 设备用量", () => {
	let home: ReturnType<typeof createTempDir>;
	let dir: string;
	let now: number;
	function signIn(email: string) {
		writeFileSync(
			join(dir, "antigravity-oauth-token"),
			JSON.stringify({ id_token_email: email, token: { access_token: "private" } }),
		);
	}
	const command = vi.fn(async () => output);
	function reader() {
		return createAntigravityDeviceUsageReader({ samplingInstanceId: "private", runCommand: command, now: () => now });
	}

	beforeEach(() => {
		home = createTempDir("kanban-antigravity-device-");
		dir = join(home.path, ".gemini", "antigravity-cli");
		mkdirSync(dir, { recursive: true });
		vi.stubEnv("HOME", home.path);
		now = epoch;
		command.mockReset();
		resetAntigravityUsageUnsupportedLatchForTests();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		resetAntigravityUsageUnsupportedLatchForTests();
		vi.unstubAllEnvs();
		home.cleanup();
	});

	it("后台已采样时被动读不重复执行命令，切号后立即失效", async () => {
		signIn("alice@example.com");
		const read = reader();
		await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: read.observe,
		});
		expect((await read(false))[0]?.poolLabel).toBe("Gemini Models");
		now += 60_000;
		const latest = await read(false);
		expect(latest[0]?.sevenDay?.utilizationPercent).toBe(28);
		expect(latest[1]?.fiveHour).toBeNull();
		command.mockResolvedValueOnce({ stdout: "", stderr: "usage unavailable" });
		const failure = await read(true);
		expect(failure[0]?.antigravityStatus).not.toBe("signed_in");
		expect(await read(false)).toEqual(failure);
		signIn("bob@example.com");
		expect((await read(false))[0]?.antigravityStatus).toBe("unknown");
		expect(command).toHaveBeenCalledTimes(2);
	});
	it("优先采信原生身份，保留分组、真实零值、缺失和独立的重置时间，仅允许脱敏字段", async () => {
		signIn("Alice@Example.com");
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ email: "old@example.com" }));
		const rows = await reader()();
		expect(command).toHaveBeenCalledWith("agy", ["usage", "--json"], expect.any(Number), expect.any(AbortSignal));
		expect(localDeviceUsageSchema.parse(rows)).toEqual(rows);
		const identity = {
			providerId: "antigravity",
			antigravityStatus: "signed_in",
			maskedEmail: "a***@example.com",
			accountFingerprint: computeSubscriptionAccountFingerprint("antigravity", "email:alice@example.com"),
			sampledAtEpochMs: epoch,
			planTier: null,
		};
		expect(rows).toEqual([
			{
				...identity,
				poolLabel: "Gemini Models",
				fiveHour: null,
				sevenDay: { utilizationPercent: 28, isPrecise: true, resetsAtIso: "2026-12-21T00:00:00.000Z" },
			},
			{
				...identity,
				poolLabel: "Claude and GPT models",
				fiveHour: { utilizationPercent: 62.5, isPrecise: true, resetsAtIso: "2026-12-16T01:00:15.000Z" },
				sevenDay: { utilizationPercent: 0, isPrecise: true, resetsAtIso: null },
			},
			{ ...identity, poolLabel: "Missing", fiveHour: null, sevenDay: null },
		]);
	});

	it("同账号合并并发查询，切号与重置后不沿用旧读数，在途切号不泄漏身份", async () => {
		signIn("first@example.com");
		const read = reader();
		const [a, b] = await Promise.all([read(), read()]);
		expect(a).toEqual(b);
		expect(command).toHaveBeenCalledTimes(1);
		now += 16_000;
		await read();
		expect(command).toHaveBeenCalledTimes(2);
		signIn("next@example.com");
		expect((await read())[0]?.accountFingerprint).not.toBe(a[0]?.accountFingerprint);
		expect(command).toHaveBeenCalledTimes(3);
		signIn("third@example.com");
		const pending = read();
		signIn("fourth@example.com");
		expect(await pending).toMatchObject([
			{ accountFingerprint: null, maskedEmail: null, sampledAtEpochMs: null, fiveHour: null, sevenDay: null },
		]);
		expect((await read())[0]?.maskedEmail).toBe("f***@example.com");
	});

	it("匿名主机指纹和其他 Gemini 客户端的身份不参与共用，重复或敏感组名安全降级", async () => {
		const read = reader();
		expect((await read())[0]?.accountFingerprint).toBeNull();
		writeFileSync(join(dir, "..", "oauth_creds.json"), JSON.stringify({ email: "other@example.com" }));
		command.mockResolvedValueOnce({
			stdout: JSON.stringify({
				groups: ["a@example.com", "Gemini", "Gemini"].map((name) => ({
					name,
					buckets: [{ window: "5h", remaining_fraction: 0 }],
				})),
			}),
			stderr: "",
		});
		const rows = await read();
		expect(rows.map((row) => row.poolLabel)).toEqual(["模型组 1", "Gemini", "Gemini (2)"]);
		expect(
			rows.every(
				(row) =>
					row.accountFingerprint === null && row.maskedEmail === null && row.fiveHour?.utilizationPercent === 100,
			),
		).toBe(true);
	});
	it.each([
		["run agy login", "signed_out"],
		["spawn agy ENOENT", "cli_unavailable"],
		["429", "rate_limited"],
		["timeout", "unavailable"],
	])("只投影错误状态 %s", async (reason, status) => {
		command.mockRejectedValueOnce(new Error(`${reason} private`));
		const rows = await reader()();
		expect(rows).toMatchObject([
			{ antigravityStatus: status, maskedEmail: null, accountFingerprint: null, fiveHour: null, sevenDay: null },
		]);
		expect(JSON.stringify(rows)).not.toMatch(/private|example|monitor/);
	});

	it("空组或全部禁用仍可确认账号，不捏造窗口和组名", async () => {
		signIn("alice@example.com");
		for (const data of [[], [groups[2]]]) {
			command.mockResolvedValueOnce({ stdout: JSON.stringify({ groups: data }), stderr: "" });
			const rows = await reader()();
			expect(rows).toMatchObject([
				{
					antigravityStatus: "signed_in",
					maskedEmail: "a***@example.com",
					sampledAtEpochMs: epoch,
					fiveHour: null,
					sevenDay: null,
				},
			]);
			expect(rows[0]).not.toHaveProperty("poolLabel");
		}
	});

	it("同组同窗口只选已用比例最高的有效桶，过去的重置时间不会击穿缓存", async () => {
		signIn("alice@example.com");
		command.mockResolvedValueOnce({
			stdout: JSON.stringify({
				groups: [
					{
						name: "Gemini",
						buckets: [
							{ window: "weekly", remaining_fraction: -0.01, reset_time: "2026-12-13T00:00:00Z" },
							{ window: "weekly", remaining_fraction: 0.9 },
							{ window: "5h", remaining_fraction: 1.00001 },
						],
					},
				],
			}),
			stderr: "",
		});
		const read = reader();
		expect(await read()).toMatchObject([
			{
				fiveHour: { utilizationPercent: 0 },
				sevenDay: { utilizationPercent: 100, resetsAtIso: "2026-12-13T00:00:00.000Z" },
			},
		]);
		await read();
		expect(command).toHaveBeenCalledTimes(1);
	});

	it("慢采样先返回等待态，下一次查询复用同一结果，超时与切号有别", async () => {
		vi.useFakeTimers();
		signIn("alice@example.com");
		const read = reader();
		expect((await read(false))[0]?.antigravityStatus).toBe("unknown");
		expect(command).not.toHaveBeenCalled();
		let finish = () => {};
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(output);
				}),
		);
		const pending = read();
		await vi.advanceTimersByTimeAsync(401);
		expect((await pending)[0]?.antigravityStatus).toBe("sampling");
		finish();
		expect((await read())[0]?.antigravityStatus).toBe("signed_in");
		expect((await read(false))[0]?.maskedEmail).toBe("a***@example.com");
		expect(command).toHaveBeenCalledTimes(1);
		vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort());
		expect((await reader()())[0]?.antigravityStatus).toBe("unavailable");
	});

	it.each(["失败", "切号", "重置"])("慢采样完成时立即核实身份与有效期，不等下一次读取（%s）", async (reason) => {
		vi.useFakeTimers();
		signIn("alice@example.com");
		const read = reader();
		command.mockImplementationOnce(async () => {
			await new Promise((resolve) => setTimeout(resolve, 800));
			if (reason === "失败") throw new Error("Please sign in");
			return output;
		});
		const first = read();
		await vi.advanceTimersByTimeAsync(401);
		expect((await first)[0]?.antigravityStatus).toBe("sampling");
		if (reason === "切号") signIn("bob@example.com");
		await vi.advanceTimersByTimeAsync(401);
		if (reason === "切号") signIn("alice@example.com");
		now += reason === "重置" ? 16_000 : 4_000;
		expect((await read())[0]?.antigravityStatus).toBe("signed_in");
		expect(command).toHaveBeenCalledTimes(2);
	});

	it("前置空组不能遮盖真实响应，错误包与无关日志不算已登录或限流", async () => {
		const prefix = '{"groups":[]}\n';
		command.mockResolvedValueOnce({ stdout: prefix + output.stdout, stderr: "" });
		expect(await reader()()).toHaveLength(3);
		command.mockResolvedValueOnce({
			stdout: `${prefix}{"status":"ERROR","groups":[],"error":"Not logged in"}`,
			stderr: "",
		});
		expect((await reader()())[0]?.antigravityStatus).toBe("signed_out");
		command.mockResolvedValueOnce({ stdout: "help: agy login, line 429", stderr: "" });
		expect((await reader()())[0]?.antigravityStatus).toBe("unavailable");
	});

	it("子进程退出 127 和非零 JSON 错误仅返回安全分类", async () => {
		const agyBinary = join(home.path, "fake-agy");
		for (const [code, kind] of [
			[127, "cli_unavailable"],
			[1, "missing_credentials"],
		] as const) {
			writeFileSync(agyBinary, `#!/bin/sh\necho '{"error":"Not logged in private"}'\nexit ${code}\n`, {
				mode: 0o700,
			});
			const result = await probeAntigravityQuotaReadOnly({ agyBinary, samplingInstanceId: "test" });
			expect(result.pools[0]?.failureKind).toBe(kind);
			expect(result.pools[0]?.error).not.toContain("private");
		}
	});

	it("JSON 错误只识别登录与限流，短暂失败后无需等成功缓存过期", async () => {
		signIn("alice@example.com");
		const read = reader();
		for (const [message, status] of [
			["Not logged in", "signed_out"],
			["429", "rate_limited"],
		]) {
			command.mockResolvedValueOnce({ stdout: JSON.stringify({ status: "ERROR", error: message }), stderr: "" });
			expect((await read())[0]?.antigravityStatus).toBe(status);
			now += 4000;
		}
		expect((await read())[0]?.antigravityStatus).toBe("signed_in");
	});

	it("输出无法解析或疑似计费回合时降级，熔断后不再发起探测", async () => {
		signIn("Alice@example.com");
		command.mockResolvedValueOnce({ stdout: "private", stderr: "" });
		expect((await reader()())[0]?.antigravityStatus).toBe("unavailable");
		command.mockResolvedValueOnce({ stdout: '{"type":"assistant"}', stderr: "" });
		expect((await reader()())[0]?.antigravityStatus).toBe("unavailable");
		expect((await reader()())[0]?.antigravityStatus).toBe("unavailable");
		expect(command).toHaveBeenCalledTimes(2);
	});
});
