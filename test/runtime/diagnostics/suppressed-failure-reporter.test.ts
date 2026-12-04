import { afterEach, describe, expect, it, vi } from "vitest";

import {
	getSuppressedFailureCountsForThisProcess,
	reportSuppressedFailure,
} from "../../../src/diagnostics/suppressed-failure-reporter";

describe("reportSuppressedFailure", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("同一调用点第一次必写，之后每分钟至多一行并带累计次数；计数从不丢", () => {
		const writes: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			writes.push(String(chunk));
			return true;
		});
		const site = `test-site-${Math.random()}`;
		reportSuppressedFailure(site, new Error("first"), { workspaceId: "ws" }, 1_000);
		reportSuppressedFailure(site, new Error("second"), {}, 2_000);
		reportSuppressedFailure(site, new Error("third"), {}, 3_000);
		reportSuppressedFailure(site, new Error("after a minute"), {}, 62_000);
		const lines = writes.filter((line) => line.includes(site));
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("countSinceLastReport=1 totalCountThisProcess=1 workspaceId=ws");
		expect(lines[1]).toContain('countSinceLastReport=3 totalCountThisProcess=4 error="after a minute"');
		expect(getSuppressedFailureCountsForThisProcess().get(site)).toBe(4);
	});
});
