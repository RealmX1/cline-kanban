import { describe, expect, it } from "vitest";
import { formatCompactElapsedSince } from "./format-compact-elapsed";

const NOW = 1_000_000_000_000;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const YEAR = 365 * DAY;

describe("formatCompactElapsedSince 卡片时间精度", () => {
	it("卡片按单一单位保留一位小数，非数字的 now 不变", () => {
		expect(formatCompactElapsedSince(NOW - 40 * SECOND, NOW, 1)).toBe("now");
		expect(formatCompactElapsedSince(NOW - 2 * MINUTE, NOW, 1)).toBe("2.0m");
		expect(formatCompactElapsedSince(NOW - 90 * MINUTE, NOW, 1)).toBe("1.5h");
		expect(formatCompactElapsedSince(NOW - 34 * HOUR, NOW, 1)).toBe("1.4d");
		expect(formatCompactElapsedSince(NOW - 11 * DAY, NOW, 1)).toBe("1.6w");
		expect(formatCompactElapsedSince(NOW - 1.5 * YEAR, NOW, 1)).toBe("1.5y");
	});

	it("临界值四舍五入后进位，默认整数显示仍按原单位向下取整", () => {
		expect(formatCompactElapsedSince(NOW - HOUR + 3 * SECOND, NOW, 1)).toBe("1.0h");
		expect(formatCompactElapsedSince(NOW - DAY + MINUTE, NOW, 1)).toBe("1.0d");
		expect(formatCompactElapsedSince(NOW - WEEK + HOUR, NOW, 1)).toBe("1.0w");
		expect(formatCompactElapsedSince(NOW - HOUR + SECOND, NOW)).toBe("59m");
	});
});
