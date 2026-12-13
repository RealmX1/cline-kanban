import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const AGENTS_DOC_PATH = resolve(import.meta.dirname, "../../AGENTS.md");
// Antigravity CLI 在 ~23.5KB 附近静默截断 AGENTS.md，Codex 在 32KiB 静默截断。
// 将硬预算锁在 22,000 UTF-8 字节，确保双端零截断并保留小幅增量余量。
const MAX_AGENTS_DOC_UTF8_BYTES = 22_000;

describe("AGENTS.md size budget", () => {
	it("stays within UTF-8 byte budget to prevent silent harness truncation", () => {
		const content = readFileSync(AGENTS_DOC_PATH, "utf8");
		const byteLength = Buffer.byteLength(content, "utf8");
		expect(
			byteLength,
			`AGENTS.md is ${byteLength} UTF-8 bytes, exceeding the ${MAX_AGENTS_DOC_UTF8_BYTES}-byte budget. Move detailed rationale or runbooks into docs/ and keep only load-bearing rules + pointers in AGENTS.md.`,
		).toBeLessThanOrEqual(MAX_AGENTS_DOC_UTF8_BYTES);
	});
});
