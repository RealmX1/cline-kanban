import { afterEach, describe, expect, it } from "vitest";
import { readAntigravityTerminalComposerOccupancy } from "../../../src/terminal/antigravity-terminal-composer-occupancy";
import type { TerminalScreenSnapshot } from "../../../src/terminal/terminal-input-box-reader";
import { TerminalStateMirror } from "../../../src/terminal/terminal-state-mirror";

const mirrors: TerminalStateMirror[] = [];
afterEach(() => {
	for (const mirror of mirrors.splice(0)) mirror.dispose();
});

const BORDER = "─".repeat(80);

function buildBorderedComposerSnapshot(
	bodyLines: Array<{ text: string; dimmedTextColumnRanges?: [number, number][] }>,
	cursorRow: number | undefined,
	cursorColumn: number | undefined,
): TerminalScreenSnapshot {
	return {
		columnCount: 80,
		cursorRow,
		cursorColumn,
		lines: [
			{ text: BORDER, isWrapped: false },
			...bodyLines.map((line) => ({
				text: line.text,
				isWrapped: false,
				...(line.dimmedTextColumnRanges ? { dimmedTextColumnRanges: line.dimmedTextColumnRanges } : {}),
			})),
			{ text: BORDER, isWrapped: false },
			{ text: "Gemini 4 Neon (High) | idle | v1.5.30", isWrapped: false },
		],
	};
}

describe("Antigravity 活动输入框的保守判空", () => {
	it("识别真实 agy 空框（无占位文案，光标在列 2）", () => {
		const snapshot = buildBorderedComposerSnapshot([{ text: `> ${" ".repeat(78)}` }], 1, 2);
		expect(readAntigravityTerminalComposerOccupancy(snapshot)).toBe("empty");
	});

	it("识别带 dim 占位文案的空框，不把同文手输误判为空", () => {
		const placeholder = buildBorderedComposerSnapshot(
			[{ text: "> Ask Antigravity...", dimmedTextColumnRanges: [[2, 20]] }],
			1,
			2,
		);
		expect(readAntigravityTerminalComposerOccupancy(placeholder)).toBe("empty");

		const typed = buildBorderedComposerSnapshot([{ text: "> Ask Antigravity...", dimmedTextColumnRanges: [] }], 1, 2);
		expect(readAntigravityTerminalComposerOccupancy(typed)).toBe("nonempty");
	});

	it("识别单行、纯空格与多行草稿为 nonempty", () => {
		expect(readAntigravityTerminalComposerOccupancy(buildBorderedComposerSnapshot([{ text: "> abc" }], 1, 5))).toBe(
			"nonempty",
		);
		expect(readAntigravityTerminalComposerOccupancy(buildBorderedComposerSnapshot([{ text: ">    " }], 1, 5))).toBe(
			"nonempty",
		);
		expect(
			readAntigravityTerminalComposerOccupancy(
				buildBorderedComposerSnapshot([{ text: "> 1. 可。" }, { text: "  2. " }], 2, 5),
			),
		).toBe("nonempty");
	});

	it("无边框信任弹窗、缺失光标或光标在框外时返回 unreadable", () => {
		const trustPrompt: TerminalScreenSnapshot = {
			columnCount: 80,
			cursorRow: 1,
			cursorColumn: 2,
			lines: [
				{ text: "Do you trust the contents of this project?", isWrapped: false },
				{ text: "> Yes, I trust this folder", isWrapped: false },
				{ text: "  No, exit", isWrapped: false },
			],
		};
		expect(readAntigravityTerminalComposerOccupancy(trustPrompt)).toBe("unreadable");
		expect(
			readAntigravityTerminalComposerOccupancy(
				buildBorderedComposerSnapshot([{ text: "> " }], undefined, undefined),
			),
		).toBe("unreadable");
		expect(readAntigravityTerminalComposerOccupancy(buildBorderedComposerSnapshot([{ text: "> " }], 3, 0))).toBe(
			"unreadable",
		);
	});

	it("真实 headless TerminalStateMirror 保留光标位置与退格清空后的空框状态", async () => {
		const mirror = new TerminalStateMirror(80, 24);
		mirrors.push(mirror);
		mirror.applyOutput(Buffer.from(`${BORDER}\r\n> abc\r\n${BORDER}\x1b[2;6H`));
		expect(
			readAntigravityTerminalComposerOccupancy(
				await mirror.getScreenSnapshot({ includeDimmedTextColumnRanges: true }),
			),
		).toBe("nonempty");

		mirror.applyOutput(Buffer.from("\x1b[2;1H\x1b[2K> \x1b[2;3H"));
		expect(
			readAntigravityTerminalComposerOccupancy(
				await mirror.getScreenSnapshot({ includeDimmedTextColumnRanges: true }),
			),
		).toBe("empty");
	});
});
