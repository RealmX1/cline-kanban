import { describe, expect, it } from "vitest";
import {
	formatDailyWorkProgressWorkDate,
	isDailyWorkProgressWorkDayStartMinuteOfDay,
	listDailyWorkProgressWorkDayStartMinuteOptions,
	readNextDailyWorkProgressWorkDayBoundaryEpochMs,
} from "../../../src/core/daily-work-progress-work-day";

const at = (iso: string) => Date.parse(iso);

describe("工作日日界线", () => {
	it("日界线为 0 时等同本地自然日", () => {
		expect(formatDailyWorkProgressWorkDate(at("2026-10-23T00:00:00Z"), "UTC", 0)).toBe("2026-10-23");
		expect(formatDailyWorkProgressWorkDate(at("2026-10-22T23:59:59Z"), "UTC", 0)).toBe("2026-10-22");
	});
	it("日界线之前的活动归前一工作日，日界线当分钟起算新一天", () => {
		expect(formatDailyWorkProgressWorkDate(at("2026-10-23T03:59:00Z"), "UTC", 240)).toBe("2026-10-22");
		expect(formatDailyWorkProgressWorkDate(at("2026-10-23T04:00:00Z"), "UTC", 240)).toBe("2026-10-23");
		// 跨月、跨年回退。
		expect(formatDailyWorkProgressWorkDate(at("2027-01-01T01:00:00Z"), "UTC", 240)).toBe("2026-12-31");
	});
	it("按本地墙钟切日，覆盖非整点时区", () => {
		// Asia/Kolkata 为 +05:30：UTC 22:00 是本地次日 03:30。
		expect(formatDailyWorkProgressWorkDate(at("2026-10-22T22:00:00Z"), "Asia/Kolkata", 240)).toBe("2026-10-22");
		expect(formatDailyWorkProgressWorkDate(at("2026-10-22T22:30:00Z"), "Asia/Kolkata", 240)).toBe("2026-10-23");
	});
	it("DST 切换日按本地墙钟时间判断，不用 epoch 减日界线", () => {
		// 2026-03-08 美东春令：02:00 跳到 03:00。本地 03:59 EDT = 07:59Z，仍属前一工作日。
		expect(formatDailyWorkProgressWorkDate(at("2026-03-08T07:59:00Z"), "America/New_York", 240)).toBe("2026-03-07");
		expect(formatDailyWorkProgressWorkDate(at("2026-03-08T08:00:00Z"), "America/New_York", 240)).toBe("2026-03-08");
		// 2026-11-01 美东秋令：02:00 回到 01:00。本地 04:00 EST = 09:00Z。
		expect(formatDailyWorkProgressWorkDate(at("2026-11-01T08:59:00Z"), "America/New_York", 240)).toBe("2026-10-31");
		expect(formatDailyWorkProgressWorkDate(at("2026-11-01T09:00:00Z"), "America/New_York", 240)).toBe("2026-11-01");
	});
	it("下一日界线落在本地日界线时刻，DST 当天的工作日长度随之变化", () => {
		expect(readNextDailyWorkProgressWorkDayBoundaryEpochMs(at("2026-10-23T12:34:56Z"), "UTC", 240)).toBe(
			at("2026-10-24T04:00:00Z"),
		);
		expect(readNextDailyWorkProgressWorkDayBoundaryEpochMs(at("2026-10-23T02:00:00Z"), "UTC", 240)).toBe(
			at("2026-10-23T04:00:00Z"),
		);
		// 春令当天的工作日只有 23 小时。
		expect(readNextDailyWorkProgressWorkDayBoundaryEpochMs(at("2026-03-07T09:00:00Z"), "America/New_York", 240)).toBe(
			at("2026-03-08T08:00:00Z"),
		);
		// 秋令当天的工作日有 25 小时。
		expect(readNextDailyWorkProgressWorkDayBoundaryEpochMs(at("2026-10-31T08:00:00Z"), "America/New_York", 240)).toBe(
			at("2026-11-01T09:00:00Z"),
		);
		expect(readNextDailyWorkProgressWorkDayBoundaryEpochMs(at("2026-10-22T21:00:00Z"), "Asia/Kolkata", 240)).toBe(
			at("2026-10-22T22:30:00Z"),
		);
	});
	it("秋令回拨时日界线落在重复的那一小时内，先到达第一次日界线", () => {
		// 2026-11-01 美东：01:29 EDT = 05:29Z；第一次 01:30 EDT = 05:30Z，回拨后第二次 01:30 EST = 06:30Z。
		expect(readNextDailyWorkProgressWorkDayBoundaryEpochMs(at("2026-11-01T05:29:00Z"), "America/New_York", 90)).toBe(
			at("2026-11-01T05:30:00Z"),
		);
	});
	it("只接受 00:00–08:00 内 30 分钟步长的日界线", () => {
		expect(listDailyWorkProgressWorkDayStartMinuteOptions()).toHaveLength(17);
		expect(isDailyWorkProgressWorkDayStartMinuteOfDay(240)).toBe(true);
		for (const value of [-30, 15, 510, 4.5, "240"])
			expect(isDailyWorkProgressWorkDayStartMinuteOfDay(value)).toBe(false);
	});
});
