import { describe, expect, it } from "vitest";
import {
	type DeviceAccountUsage,
	type DeviceUsageOverview,
	deviceUsageOverviewSchema,
	localDeviceUsageSchema,
} from "../../../src/core/device-account-usage-contract";
import { createDeviceUsagePaceReader } from "../../../src/subscription-quota/device-usage-pace";
import { recentShortPace } from "../../../src/subscription-quota/subscription-quota-math-engine";

const minute = 60000;
const now = Date.UTC(2026, 11, 4);
const reset = now + 180 * minute;
function point(age: number, used: number, cycle = reset) {
	return { sampledAtEpochMs: now - age * minute, secondaryUsedPercent: used, secondaryResetsAtEpochMs: cycle };
}
describe("近期节拍", () => {
	it("较早启动的慢请求只为相同授权的长名称模型组补入较新的样本", async () => {
		const row: DeviceAccountUsage = {
			providerId: "antigravity",
			poolLabel: "G".repeat(98),
			antigravityStatus: "signed_in",
			accountFingerprint: "a".repeat(24),
			maskedEmail: null,
			planTier: null,
			sampledAtEpochMs: now - 30 * minute,
			fiveHour: { utilizationPercent: 10, isPrecise: true, resetsAtIso: new Date(reset).toISOString() },
			sevenDay: null,
		};
		const at = (age: number, used: number) => ({
			local: [
				{
					...row,
					sampledAtEpochMs: now - age * minute,
					fiveHour: { utilizationPercent: used, isPrecise: true, resetsAtIso: new Date(reset).toISOString() },
				},
			],
			peers: [],
		});
		let latest = at(30, 10);
		let resolveDelayed!: (overview: DeviceUsageOverview) => void;
		const delayed = new Promise<DeviceUsageOverview>((resolve) => {
			resolveDelayed = resolve;
		});
		const read = createDeviceUsagePaceReader(
			async (active) => (active ? delayed : latest),
			() => now,
		);
		await read(false);
		const slow = read(true);
		await read(false);
		resolveDelayed(at(15, 25));
		expect((await slow).local[0]?.shortPace?.percentPerHour).toBeCloseTo(60);
		latest = at(0, 25);
		const pace = (await read(false)).local[0]?.shortPace;
		expect(pace?.percentPerHour).toBeLessThan(30);
		expect(pace?.percentPerHour).toBeGreaterThan(0);
	});
	it("排序后核实最新样本所属重置周期", () => {
		const points = [point(0, 20), point(10, 15), point(20, 10, now)];
		expect(recentShortPace(points, now, reset + minute)?.percentPerHour).toBeCloseTo(30);
		expect(recentShortPace(points, now, now)).toBeUndefined();
		expect(recentShortPace(points, now, null)).toBeUndefined();
	});
	it("慢采样和并发读不中断预测，重名组不混算", async () => {
		const row: DeviceAccountUsage = {
			providerId: "antigravity",
			poolLabel: "Gemini",
			antigravityStatus: "signed_in",
			accountFingerprint: "c".repeat(24),
			maskedEmail: null,
			planTier: null,
			sampledAtEpochMs: now - 20 * minute,
			fiveHour: { utilizationPercent: 20, isPrecise: true, resetsAtIso: new Date(reset).toISOString() },
			sevenDay: null,
		};
		const overview: DeviceUsageOverview = { local: [row], peers: [] };
		const read = createDeviceUsagePaceReader(
			async () => overview,
			() => now,
		);
		await read(false);
		overview.local = [{ ...row, accountFingerprint: null, antigravityStatus: "sampling", fiveHour: null }];
		expect((await read(true)).local[0]?.shortPace).toBeUndefined();
		const last = {
			...row,
			sampledAtEpochMs: now,
			fiveHour: { utilizationPercent: 30, isPrecise: true, resetsAtIso: new Date(reset).toISOString() },
		};
		overview.local = [last];
		for (const result of await Promise.all([read(false), read(true)]))
			expect(result.local[0]?.shortPace?.percentPerHour).toBeCloseTo(30);
		overview.local = [last, { ...last, poolLabel: "Gemini (2)" }];
		expect((await read(false)).local.every((r) => !r.shortPace)).toBe(true);
	});
	it("按时间积分，等速段细分和 60 分钟前的消耗均不改变预测", () => {
		const expected = { percentPerHour: 14, expectedUsedPercent: 72, exhaustsAtEpochMs: null };
		expect(recentShortPace([point(60, 18), point(30, 21), point(0, 30)], now)).toEqual(expected);
		expect(recentShortPace([point(0, 30), point(60, 18), point(30, 21)], now)).toEqual(expected);
		const split = recentShortPace(
			[point(75, 0), point(60, 18), point(40, 20), point(30, 21), point(10, 27), point(0, 30)],
			now,
		);
		expect(split?.percentPerHour).toBeCloseTo(14);
		expect(split?.expectedUsedPercent).toBeCloseTo(72);
		expect(recentShortPace([point(60, 18), point(30, 27), point(0, 30)], now)?.percentPerHour).toBe(10);
	});
	it("截断断层、回退和重置，过期或积累不足不预测，静默可为零", () => {
		for (const p of [point(9, 10), point(31, 10), point(20, 25), point(20, 10, now)])
			expect(recentShortPace([p, point(0, 20)], now)).toBeUndefined();
		expect(recentShortPace([point(50, 10), point(31, 20)], now)).toBeUndefined();
		expect(recentShortPace([point(10, 20), point(0, 20)], now)?.percentPerHour).toBe(0);
		expect(recentShortPace([point(30, 70), point(0, 80)], now)).toEqual({
			percentPerHour: 20,
			expectedUsedPercent: 100,
			exhaustsAtEpochMs: now + 60 * minute,
		});
	});
	it("同号分设备、授权和周期，重复读不推进样本，撤权清空，对端不能注入预测", async () => {
		const account: DeviceAccountUsage = {
			providerId: "codex",
			accountFingerprint: "a".repeat(24),
			maskedEmail: null,
			planTier: null,
			sampledAtEpochMs: now - 30 * minute,
			codex: { status: "signed_in", shortWindowMinutes: 300 },
			fiveHour: { utilizationPercent: 10, resetsAtIso: new Date(reset).toISOString(), isPrecise: true },
			sevenDay: {
				utilizationPercent: 2,
				resetsAtIso: new Date(now + 24 * 60 * minute).toISOString(),
				isPrecise: true,
			},
		};
		const peer: DeviceUsageOverview["peers"][number] = {
			instanceId: "remote",
			grantId: "one",
			status: "available",
			accounts: [account],
		};
		const read = createDeviceUsagePaceReader(
			async () => ({ local: [account], peers: [peer] }),
			() => now,
		);
		await read(false);
		peer.grantId = "two";
		account.sampledAtEpochMs = now;
		if (!account.fiveHour || !account.sevenDay) throw new Error("缺少测试窗口");
		account.fiveHour.utilizationPercent = 20;
		account.sevenDay.utilizationPercent = 3;
		const result = deviceUsageOverviewSchema.parse(await read(false));
		expect(result.local[0]?.weeklyPace?.expectedUsedPercent).toBeCloseTo(51);
		expect(result.local[0]?.shortPace?.percentPerHour).toBeCloseTo(20);
		expect(result.peers[0]?.accounts[0]?.shortPace).toBeUndefined();
		expect(localDeviceUsageSchema.parse(result.local)[0]).not.toHaveProperty("shortPace");
		expect(await read(false)).toEqual(result);
		peer.status = "access_denied";
		expect((await read(false)).peers[0]?.accounts).toEqual([]);
		peer.status = "available";
		expect((await read(false)).peers[0]?.accounts[0]?.shortPace).toBeUndefined();
	});
});
