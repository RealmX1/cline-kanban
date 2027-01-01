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
	function placeholderSessionPayload(label: string, email?: string) {
		const sessionValue = ["fixture", label].join("-");
		const payload =
			email === undefined
				? { token: { access_token: sessionValue } }
				: { id_token_email: email, token: { access_token: sessionValue } };
		return JSON.stringify(payload);
	}
	function signIn(email: string, revisionLabel = "default") {
		writeFileSync(join(dir, "antigravity-oauth-token"), placeholderSessionPayload(revisionLabel, email));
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

	it("冷启动被动读和慢采样占位态保留原生已核验身份，错误态与非原生身份仍置空", async () => {
		vi.useFakeTimers();
		signIn("Alice@Example.com");
		const expectedFingerprint = computeSubscriptionAccountFingerprint("antigravity", "email:alice@example.com");
		const read = reader();
		const cold = await read(false);
		expect(localDeviceUsageSchema.parse(cold)).toEqual(cold);
		expect(cold).toEqual([
			{
				providerId: "antigravity",
				antigravityStatus: "unknown",
				accountFingerprint: expectedFingerprint,
				maskedEmail: "a***@example.com",
				planTier: null,
				sampledAtEpochMs: null,
				fiveHour: null,
				sevenDay: null,
			},
		]);
		expect(command).not.toHaveBeenCalled();

		let finish = () => {};
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(output);
				}),
		);
		const pending = read(true);
		// 在途慢采样期间的被动读也应保留已核验身份。
		expect(await read(false)).toMatchObject([
			{
				antigravityStatus: "sampling",
				accountFingerprint: expectedFingerprint,
				maskedEmail: "a***@example.com",
			},
		]);
		await vi.advanceTimersByTimeAsync(401);
		expect(await pending).toMatchObject([
			{
				antigravityStatus: "sampling",
				accountFingerprint: expectedFingerprint,
				maskedEmail: "a***@example.com",
			},
		]);
		finish();
		expect((await read(true))[0]?.antigravityStatus).toBe("signed_in");

		// 慢采样 400ms 竞态窗口内若切号，不泄漏旧账号身份。
		const raceRead = reader();
		let finishRace = () => {};
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishRace = () => resolve(output);
				}),
		);
		const racePending = raceRead(true);
		await vi.advanceTimersByTimeAsync(200);
		signIn("bob@example.com");
		await vi.advanceTimersByTimeAsync(201);
		expect(await racePending).toMatchObject([
			{
				antigravityStatus: "sampling",
				accountFingerprint: null,
				maskedEmail: null,
			},
		]);
		finishRace();
		await Promise.resolve();

		// 即使存在原生登录文件，所有错误态（含越过 3 秒按需重试 TTL 后的被动读）均保持错误态且不泄漏身份；
		// 按需读取在 3 秒后仍可重试恢复，切号也会立即清除旧失败记忆。
		for (const [reason, status] of [
			["run agy login", "signed_out"],
			["spawn agy ENOENT", "cli_unavailable"],
			["429", "rate_limited"],
			["timeout", "unavailable"],
		] as const) {
			command.mockRejectedValueOnce(new Error(reason));
			const errRead = reader();
			const errRows = await errRead(true);
			expect(errRows).toMatchObject([
				{ antigravityStatus: status, accountFingerprint: null, maskedEmail: null, fiveHour: null, sevenDay: null },
			]);
			expect(await errRead(false)).toEqual(errRows);
			now += 4_000;
			expect(await errRead(false)).toEqual(errRows);
			// 3 秒后按需重试仍可恢复成功并清除失败记忆。
			command.mockResolvedValueOnce(output);
			expect((await errRead(true))[0]?.antigravityStatus).toBe("signed_in");
			expect((await errRead(false))[0]?.antigravityStatus).toBe("signed_in");
		}
	});

	it("后台探针失败或熔断时回调 observe 清除旧被动缓存并抑制被动读身份，切号后立即失效", async () => {
		signIn("alice@example.com");
		const read = reader();
		await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: read.observe,
		});
		expect((await read(false))[0]?.antigravityStatus).toBe("signed_in");

		now += 60_000;
		command.mockRejectedValueOnce(new Error("run agy login"));
		await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: read.observe,
		});
		expect(await read(false)).toMatchObject([
			{ antigravityStatus: "signed_out", accountFingerprint: null, maskedEmail: null },
		]);

		// 切号后立即清除旧账号失败记忆，恢复新账号被动身份。
		signIn("bob@example.com");
		expect(await read(false)).toMatchObject([
			{
				antigravityStatus: "unknown",
				accountFingerprint: computeSubscriptionAccountFingerprint("antigravity", "email:bob@example.com"),
				maskedEmail: "b***@example.com",
			},
		]);

		// 触发进程级熔断后，后续后台探针继续通过 observe 抑制被动读身份。
		now += 60_000;
		command.mockResolvedValueOnce({ stdout: '{"type":"assistant"}', stderr: "" });
		await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: read.observe,
		});
		expect(await read(false)).toMatchObject([
			{ antigravityStatus: "unavailable", accountFingerprint: null, maskedEmail: null },
		]);
	});

	it("后台探针遇到合法空模型组、全禁用桶或无数值桶时按已登录回传，不误判为读取失败", async () => {
		signIn("alice@example.com");
		const expectedFp = computeSubscriptionAccountFingerprint("antigravity", "email:alice@example.com");
		for (const data of [[], [groups[2]], [{ name: "EmptyBuckets", buckets: [] }]]) {
			const read = reader();
			command.mockResolvedValueOnce({ stdout: JSON.stringify({ groups: data }), stderr: "" });
			await probeAntigravityQuotaReadOnly({
				samplingInstanceId: "private",
				runCommand: command,
				now: () => now,
				onDeviceObservation: read.observe,
			});
			const rows = await read(false);
			expect(rows[0]).toMatchObject({
				antigravityStatus: "signed_in",
				accountFingerprint: expectedFp,
				maskedEmail: "a***@example.com",
			});
		}
	});

	it("后台失败同步清除旧前台缓存，并发乱序时旧结果不覆盖更新的退出或成功状态", async () => {
		signIn("alice@example.com");
		const read = reader();

		// 第 0 秒前台成功，第 5 秒后台确认未登录：立刻清掉 30 秒前台缓存。
		expect((await read(true))[0]?.antigravityStatus).toBe("signed_in");
		now += 5_000;
		command.mockRejectedValueOnce(new Error("run agy login"));
		await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: read.observe,
		});
		expect(await read(false)).toMatchObject([
			{ antigravityStatus: "signed_out", accountFingerprint: null, maskedEmail: null },
		]);

		// 确定性错误超过 10 分钟不静默翻案；同号重登写入新凭据后立刻失效恢复。
		now += 15 * 60_000;
		expect(await read(false)).toMatchObject([
			{ antigravityStatus: "signed_out", accountFingerprint: null, maskedEmail: null },
		]);
		signIn("alice@example.com", "fresh-token");
		expect(await read(false)).toMatchObject([
			{
				antigravityStatus: "unknown",
				accountFingerprint: computeSubscriptionAccountFingerprint("antigravity", "email:alice@example.com"),
				maskedEmail: "a***@example.com",
			},
		]);

		// 较早启动的后台慢成功晚于更新的前台退出返回时，不覆盖退出状态。
		let resolveSlowBg!: (value: { stdout: string; stderr: string }) => void;
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveSlowBg = resolve;
				}),
		);
		const slowBg = probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: read.observe,
		});
		now += 2_000;
		command.mockRejectedValueOnce(new Error("run agy login"));
		expect((await read(true))[0]?.antigravityStatus).toBe("signed_out");
		resolveSlowBg(output);
		await slowBg;
		expect(await read(false)).toMatchObject([
			{ antigravityStatus: "signed_out", accountFingerprint: null, maskedEmail: null },
		]);

		// 较早启动的前台慢成功晚于更新的后台退出返回时，不覆盖退出状态。
		signIn("alice@example.com", "relogin-token");
		let resolveSlowFg!: (value: { stdout: string; stderr: string }) => void;
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveSlowFg = resolve;
				}),
		);
		const slowFg = read(true);
		now += 2_000;
		command.mockRejectedValueOnce(new Error("run agy login"));
		await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: read.observe,
		});
		resolveSlowFg(output);
		expect((await slowFg)[0]?.antigravityStatus).toBe("signed_out");
		expect(await read(false)).toMatchObject([
			{ antigravityStatus: "signed_out", accountFingerprint: null, maskedEmail: null },
		]);
	});

	it("reconcileAfterWait 保留在途 sampling 与有效读数，精确识别不可共享身份切号，同号续期不误判切号", async () => {
		vi.useFakeTimers();
		signIn("alice@example.com", "token-1");
		const read = reader();

		// 采样期间同号 token 续期（文件变化但邮箱未变）不误判为切号。
		let finishRefresh!: () => void;
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishRefresh = () => resolve(output);
				}),
		);
		const refreshPending = read(true);
		signIn("alice@example.com", "token-2");
		finishRefresh();
		expect((await refreshPending)[0]?.antigravityStatus).toBe("signed_in");

		// 30 秒缓存过期但 10 分钟 passive 仍在时，新慢采样返回 sampling，reconcileAfterWait 不得用旧 passive 覆盖 sampling。
		now += 60_000;
		let finishSlow!: () => void;
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishSlow = () => resolve(output);
				}),
		);
		const stampBeforeSlow = read.identityStamp();
		const slowPending = read(true);
		await vi.advanceTimersByTimeAsync(401);
		const initialSampling = await slowPending;
		expect(initialSampling[0]?.antigravityStatus).toBe("sampling");
		const reconciledStillSampling = await read.reconcileAfterWait(stampBeforeSlow, initialSampling);
		expect(reconciledStillSampling[0]?.antigravityStatus).toBe("sampling");
		finishSlow();
		await vi.advanceTimersByTimeAsync(1);
		const reconciledDone = await read.reconcileAfterWait(stampBeforeSlow, initialSampling);
		expect(reconciledDone[0]?.antigravityStatus).toBe("signed_in");

		// 不可共享身份（oauth_creds.json）等待慢对端期间缓存过期保留 sampling，若切换身份则立即替换掉旧用量。
		const anonHome = createTempDir("kanban-antigravity-anon-");
		try {
			vi.stubEnv("HOME", anonHome.path);
			const anonDir = join(anonHome.path, ".gemini");
			mkdirSync(anonDir, { recursive: true });
			writeFileSync(join(anonDir, "oauth_creds.json"), JSON.stringify({ email: "one@example.com" }));
			const anonRead = reader();
			const stamp1 = anonRead.identityStamp();
			const signedInAnon = await anonRead(true);
			expect(signedInAnon[0]?.antigravityStatus).toBe("signed_in");
			expect(signedInAnon[0]?.accountFingerprint).toBeNull();
			// 未切号但 3 秒短期缓存过期：reconcileAfterWait 保留新鲜读数（或 sampling）。
			now += 4_000;
			expect(await anonRead.reconcileAfterWait(stamp1, signedInAnon)).toEqual(signedInAnon);
			// 切换到另一不可共享身份：即使对外 fingerprint 均为 null，仍经内部 stamp 识别并丢弃旧用量。
			writeFileSync(join(anonDir, "oauth_creds.json"), JSON.stringify({ email: "two@example.com" }));
			const afterSwitch = await anonRead.reconcileAfterWait(stamp1, signedInAnon);
			expect(afterSwitch[0]?.antigravityStatus).toBe("unknown");
			expect(afterSwitch[0]?.sevenDay).toBeNull();
		} finally {
			anonHome.cleanup();
		}
	});

	it("临时超时 10 分钟后恢复借读，采样期间重登不把旧失败绑到新凭据，空组不掩盖后续错误，匿名凭据切换失效且旧成功不盖新被动读数", async () => {
		vi.useFakeTimers();
		signIn("alice@example.com", "old-token");
		const expectedFp = computeSubscriptionAccountFingerprint("antigravity", "email:alice@example.com");

		// 1. 非熔断临时 unavailable 10 分钟后自动恢复带身份 unknown（不永久阻断借读）。
		const tempRead = reader();
		command.mockRejectedValueOnce(new Error("timeout"));
		expect((await tempRead(true))[0]?.antigravityStatus).toBe("unavailable");
		now += 5 * 60_000;
		expect((await tempRead(false))[0]?.antigravityStatus).toBe("unavailable");
		now += 6 * 60_000;
		expect(await tempRead(false)).toMatchObject([
			{ antigravityStatus: "unknown", accountFingerprint: expectedFp, maskedEmail: "a***@example.com" },
		]);

		// 2. 采样期间同号重登写入新凭据，旧凭据的 signed_out 失败不得绑定到新凭据（前台与后台两条路径）。
		const reloginRead = reader();
		let rejectOldFg!: (err: Error) => void;
		command.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					rejectOldFg = reject;
				}),
		);
		const oldFg = reloginRead(true);
		signIn("alice@example.com", "new-token-fg");
		rejectOldFg(new Error("run agy login"));
		expect((await oldFg)[0]?.antigravityStatus).toBe("unknown");
		expect(await reloginRead(false)).toMatchObject([
			{ antigravityStatus: "unknown", accountFingerprint: expectedFp, maskedEmail: "a***@example.com" },
		]);

		let rejectOldBg!: (err: Error) => void;
		command.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					rejectOldBg = reject;
				}),
		);
		const oldBg = probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: reloginRead.observe,
		});
		signIn("alice@example.com", "new-token-bg");
		rejectOldBg(new Error("run agy login"));
		await oldBg;
		expect(await reloginRead(false)).toMatchObject([
			{ antigravityStatus: "unknown", accountFingerprint: expectedFp, maskedEmail: "a***@example.com" },
		]);

		// 3. 首次失败后 3 秒重试耗时 >400ms：reconcileAfterWait 保留 sampling 不被旧失败覆盖；初始失败后后台成功则切到成功。
		const retryRead = reader();
		command.mockRejectedValueOnce(new Error("run agy login"));
		const firstFailure = await retryRead(true);
		expect(firstFailure[0]?.antigravityStatus).toBe("signed_out");
		const stampFail = retryRead.identityStamp();
		now += 4_000;
		let finishRetry!: () => void;
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishRetry = () => resolve(output);
				}),
		);
		const retryPending = retryRead(true);
		await vi.advanceTimersByTimeAsync(401);
		const retrySampling = await retryPending;
		expect(retrySampling[0]?.antigravityStatus).toBe("sampling");
		expect((await retryRead.reconcileAfterWait(stampFail, retrySampling))[0]?.antigravityStatus).toBe("sampling");
		finishRetry();
		await vi.advanceTimersByTimeAsync(1);
		expect((await retryRead.reconcileAfterWait(stampFail, firstFailure))[0]?.antigravityStatus).toBe("signed_in");

		// 4. 前置空桶模型组后紧跟明确 ERROR 包时，预测与设备展示均识别为未登录。
		const errOrderRead = reader();
		command.mockResolvedValueOnce({
			stdout: '{"groups":[{"name":"Empty","buckets":[]}]}\n{"status":"ERROR","error":"Not logged in"}',
			stderr: "",
		});
		await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: errOrderRead.observe,
		});
		expect(await errOrderRead(false)).toMatchObject([
			{ antigravityStatus: "signed_out", accountFingerprint: null, maskedEmail: null },
		]);

		// 5. 无法识别账号字段的原生凭据切换时，3 秒短期缓存与 reconcileAfterWait 立即失效。
		const rawAnonHome = createTempDir("kanban-antigravity-raw-anon-");
		try {
			vi.stubEnv("HOME", rawAnonHome.path);
			const rawAnonDir = join(rawAnonHome.path, ".gemini", "antigravity-cli");
			mkdirSync(rawAnonDir, { recursive: true });
			writeFileSync(join(rawAnonDir, "antigravity-oauth-token"), placeholderSessionPayload("acct-a"));
			const rawRead = reader();
			const rawStamp = rawRead.identityStamp();
			const rawRows = await rawRead(true);
			expect(rawRows[0]?.antigravityStatus).toBe("signed_in");
			writeFileSync(join(rawAnonDir, "antigravity-oauth-token"), placeholderSessionPayload("acct-b"));
			expect((await rawRead.reconcileAfterWait(rawStamp, rawRows))[0]?.antigravityStatus).toBe("unknown");
		} finally {
			rawAnonHome.cleanup();
			vi.stubEnv("HOME", home.path);
		}

		// 6. 较早启动的前台慢成功晚于更新的后台被动成功返回时，按需与被动读取均返回较新读数。
		signIn("alice@example.com", "ordered-token");
		const orderRead = reader();
		let resolveOldFg!: (value: { stdout: string; stderr: string }) => void;
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveOldFg = resolve;
				}),
		);
		const oldFgSample = orderRead(true);
		now += 5_000;
		const newerOutput = {
			stdout: JSON.stringify({
				groups: [{ name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: 0.2 }] }],
			}),
			stderr: "",
		};
		command.mockResolvedValueOnce(newerOutput);
		await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "private",
			runCommand: command,
			now: () => now,
			onDeviceObservation: orderRead.observe,
		});
		resolveOldFg(output);
		expect((await oldFgSample)[0]?.sevenDay?.utilizationPercent).toBe(80);
		expect((await orderRead(true))[0]?.sevenDay?.utilizationPercent).toBe(80);
	});

	it("非原生身份在冷启动被动读和慢采样时仍保持身份为空", async () => {
		vi.useFakeTimers();
		writeFileSync(join(dir, "..", "oauth_creds.json"), JSON.stringify({ email: "other@example.com" }));
		const read = reader();
		expect(await read(false)).toMatchObject([
			{ antigravityStatus: "unknown", accountFingerprint: null, maskedEmail: null },
		]);
		let finish = () => {};
		command.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(output);
				}),
		);
		const pending = read(true);
		await vi.advanceTimersByTimeAsync(401);
		expect(await pending).toMatchObject([
			{ antigravityStatus: "sampling", accountFingerprint: null, maskedEmail: null },
		]);
		finish();
		await Promise.resolve();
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
