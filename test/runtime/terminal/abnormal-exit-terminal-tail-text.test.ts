// 异常退出的屏幕尾：按软折行拼回逻辑行后再脱敏，跨行的密钥不会只遮住前半截。
import { describe, expect, it } from "vitest";

import { buildRedactedAbnormalExitTerminalTailText } from "../../../src/terminal/abnormal-exit-terminal-tail-text";

describe("buildRedactedAbnormalExitTerminalTailText", () => {
	it("软折行（isWrapped）拆开的 token 拼回整行后脱敏，后半截不会原样留下", () => {
		const text = buildRedactedAbnormalExitTerminalTailText([
			{ text: "$ export GITHUB_TOKEN=ghp_", isWrapped: false },
			{ text: "AAAAAAAAAAAAAAAAAAAAAAAA", isWrapped: true },
			{ text: "fatal: auth failed", isWrapped: false },
		]);
		expect(text).not.toContain("AAAAAAAA");
		expect(text.split("\n")).toEqual(["$ export GITHUB_TOKEN=[REDACTED]", "fatal: auth failed"]);
	});

	it("只保留最后 40 条逻辑行", () => {
		const lines = Array.from({ length: 60 }, (_, index) => ({ text: `line ${index}`, isWrapped: false }));
		const text = buildRedactedAbnormalExitTerminalTailText(lines);
		expect(text.split("\n")).toHaveLength(40);
		expect(text.startsWith("line 20")).toBe(true);
	});
});
