import { setTimeout } from "node:timers/promises";
import xterm from "@xterm/headless";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	CLAUDE_TERMINAL_INPUT_BOX_GRAMMAR,
	measureTerminalDisplayColumnWidth,
	readTerminalInputBox,
} from "../../../src/terminal/terminal-input-box-reader";
import { type TerminalRestoreSnapshotTiming, TerminalStateMirror } from "../../../src/terminal/terminal-state-mirror";

const mirrors: TerminalStateMirror[] = [];

function createMirror(cols = 80, rows = 24): TerminalStateMirror {
	const mirror = new TerminalStateMirror(cols, rows);
	mirrors.push(mirror);
	return mirror;
}

afterEach(() => {
	while (mirrors.length > 0) {
		mirrors.pop()?.dispose();
	}
});

describe("TerminalStateMirror", () => {
	it("将高频小块和大块写成有界批次，并生成相同快照", async () => {
		const write = vi.spyOn(xterm.Terminal.prototype, "write");
		try {
			const fragmented = createMirror(100, 30);
			const chunks = Array.from({ length: 6_000 }, (_, index) =>
				Buffer.from(`\x1b[3${index % 8}m${index} 汉字🙂\x1b[0m\r\n`),
			);
			for (const chunk of chunks) fragmented.applyOutput(chunk);
			const fragmentedSnapshot = await fragmented.getSnapshot();
			expect(write).toHaveBeenCalledTimes(24);
			write.mockClear();

			const contiguous = createMirror(100, 30);
			const bytes = Buffer.concat(chunks);
			contiguous.applyOutput(bytes);
			expect(await contiguous.getSnapshot()).toEqual(fragmentedSnapshot);
			expect(write).toHaveBeenCalledTimes(Math.ceil(bytes.length / (16 * 1024)));
			expect(write.mock.calls.every(([batch]) => batch.length <= 16 * 1024)).toBe(true);
			const written = write.mock.calls.map(([batch]) => (typeof batch === "string" ? Buffer.from(batch) : batch));
			expect(Buffer.concat(written)).toEqual(bytes);
		} finally {
			write.mockRestore();
		}
	});

	it("跨批次保留 UTF-8 尾字节和 ANSI，resize 与两类读屏按入队顺序执行", async () => {
		const mirror = createMirror(80, 24);
		const modePrefixWithBoundary = Buffer.concat([Buffer.alloc(16 * 1024 - 4, 0), Buffer.from("\x1b[?1049h")]);
		const character = Buffer.from("🙂");
		mirror.applyOutput(modePrefixWithBoundary);
		mirror.applyOutput(character.subarray(0, 2));
		const checkpoint = mirror.getSnapshot();
		mirror.resize(100, 30);
		const viewport = mirror.getViewportSnapshot();
		mirror.applyOutput(character.subarray(2));
		const screen = mirror.getScreenSnapshot();
		mirror.resize(80, 24);
		mirror.applyOutput(Buffer.from("\x1b[?1000h\x1b[?1006h尾"));

		await expect(checkpoint).resolves.toMatchObject({
			snapshot: expect.stringContaining("\x1b[?1049h"),
			pendingUtf8InputByteLength: 2,
			cols: 80,
			rows: 24,
		});
		await expect(viewport).resolves.toMatchObject({ cols: 100, rows: 30 });
		expect((await screen).lines[0]?.text.trim()).toBe("🙂");
		const final = await mirror.getSnapshot();
		expect(final).toMatchObject({ cols: 80, rows: 24 });
		expect(final.pendingUtf8InputByteLength).toBeUndefined();
		expect(final.snapshot).toContain("🙂尾");
		expect(final.snapshot).toContain("\x1b[?1006h");
	});

	it.each(["退", "䀀", "𐀀"])("跨批和读屏边界保留带 0x80 延续字节的码点 %s", async (character) => {
		const mirror = createMirror();
		const bytes = Buffer.from(character);
		mirror.applyOutput(Buffer.concat([Buffer.alloc(16 * 1024 - 2, 0), bytes, Buffer.from("!")]));
		expect((await mirror.getScreenSnapshot()).lines[0]?.text.trim()).toBe(`${character}!`);
		mirror.applyOutput(Buffer.concat([Buffer.alloc(16 * 1024 - 5, 0), bytes, Buffer.from("!")]));
		expect((await mirror.getScreenSnapshot()).lines[0]?.text.trim()).toBe(`${character}!${character}!`);
		mirror.applyOutput(bytes.subarray(0, bytes.length - 1));
		expect((await mirror.getSnapshot()).pendingUtf8InputByteLength).toBe(bytes.length - 1);
		mirror.applyOutput(bytes.subarray(-1));
		expect((await mirror.getScreenSnapshot()).lines[0]?.text.trim()).toBe(`${character}!${character}!${character}`);
	});

	it("换代保留已经排队的读屏，跳过其后的废弃镜像批次", async () => {
		const mirror = createMirror();
		const write = vi.spyOn(xterm.Terminal.prototype, "write");
		try {
			mirror.applyOutput(Buffer.from("before-dispose"));
			const finalScreen = mirror.getScreenSnapshot();
			mirror.applyOutput(Buffer.alloc(256 * 1024, 0x61));
			const restore = mirror.getSnapshotForRestore({
				isCurrent: () => true,
				timing: { enqueuedAt: null, queueMs: null, serializeMs: null, cacheHit: null },
			});
			mirror.dispose();
			expect((await finalScreen).lines[0]?.text.trim()).toBe("before-dispose");
			await expect(restore).resolves.toEqual({ kind: "obsolete" });
			expect(write).toHaveBeenCalledTimes(1);
		} finally {
			write.mockRestore();
		}
	});

	it("持续输出时快照保留已入队边界，其他镜像仍可应答", async () => {
		const noisyMirror = createMirror(80, 24);
		const responses: string[] = [];
		const quietMirror = new TerminalStateMirror(80, 24, { onInputResponse: (data) => responses.push(data) });
		mirrors.push(quietMirror);

		noisyMirror.applyOutput(Buffer.from("before-snapshot"));
		const snapshot = noisyMirror.getSnapshot();
		let keepProducing = true;
		let produced = 0;
		const flood = (async () => {
			while (keepProducing && produced < 32_768) {
				for (let index = 0; index < 128; index++) {
					noisyMirror.applyOutput(Buffer.from("\r\nafter-snapshot"));
					produced++;
				}
				await setTimeout(1);
			}
		})();
		quietMirror.applyOutput(Buffer.from("ping\x1b[6n"));
		try {
			const screen = await quietMirror.getScreenSnapshot();
			expect(screen.lines[0]?.text.trim()).toBe("ping");
			expect(responses).toEqual(["\x1b[1;5R"]);
			expect(produced).toBeGreaterThan(0);
			expect(produced).toBeLessThan(32_768);
			const captured = await snapshot;
			expect(captured.snapshot).toContain("before-snapshot");
			expect(captured.snapshot).not.toContain("after-snapshot");
		} finally {
			keepProducing = false;
			await flood;
			await noisyMirror.getSnapshot();
		}
	});

	it("取消旧恢复只跳过快照，后续输出和缓存状态仍按顺序应用", async () => {
		const mirror = createMirror();
		const timing: TerminalRestoreSnapshotTiming = {
			enqueuedAt: null,
			queueMs: null,
			serializeMs: null,
			cacheHit: null,
		};
		let isCurrent = true;
		mirror.applyOutput(Buffer.from("before"));
		const obsolete = mirror.getSnapshotForRestore({ isCurrent: () => isCurrent, timing });
		mirror.applyOutput(Buffer.from("-after"));
		isCurrent = false;
		await expect(obsolete).resolves.toEqual({ kind: "obsolete" });
		expect(timing).toEqual({ enqueuedAt: expect.any(Number), queueMs: null, serializeMs: null, cacheHit: null });

		const latest = await mirror.getSnapshotForRestore({ isCurrent: () => true, timing });
		expect(latest).toMatchObject({ kind: "ready", snapshot: { snapshot: expect.stringContaining("before-after") } });
		expect(timing).toMatchObject({ queueMs: expect.any(Number), serializeMs: expect.any(Number), cacheHit: false });
		await mirror.getSnapshotForRestore({ isCurrent: () => true, timing });
		expect(timing).toMatchObject({ serializeMs: 0, cacheHit: true });
	});

	it.each([1006, 1016])("快照往返保留鼠标坐标编码 %i，并在启用跟踪前恢复编码", async (encodingMode) => {
		const mirror = createMirror(200, 40);
		mirror.applyOutput(Buffer.from(`\u001b[?1003h\u001b[?${encodingMode}h\u001b[?2004h画面`, "utf8"));
		const snapshots = [await mirror.getSnapshot(), await mirror.getViewportSnapshot()];

		for (const snapshot of snapshots) {
			const responses: string[] = [];
			const restoredMirror = new TerminalStateMirror(200, 40, { onInputResponse: (data) => responses.push(data) });
			mirrors.push(restoredMirror);
			restoredMirror.applyOutput(Buffer.from(snapshot.snapshot, "utf8"));
			restoredMirror.applyOutput(Buffer.from(`\u001b[?${encodingMode}$p`, "utf8"));
			await restoredMirror.getSnapshot();

			expect(responses).toContain(`\u001b[?${encodingMode};1$y`);
			expect(snapshot.snapshot.indexOf(`\u001b[?${encodingMode}h`)).toBeLessThan(
				snapshot.snapshot.indexOf("\u001b[?1003h"),
			);
			expect(snapshot.snapshot).toContain("\u001b[?2004h");
			expect(snapshot.snapshot).toContain("画面");
		}
	});

	it("跟踪跨输出分片和同一指令内按顺序切换的坐标编码", async () => {
		const mirror = createMirror();
		for (const chunk of ["\u001b[?10", "06;1016;1003h", "\u001b[?1006h"]) {
			mirror.applyOutput(Buffer.from(chunk, "utf8"));
		}

		const snapshot = await mirror.getSnapshot();
		expect(snapshot.snapshot).toContain("\u001b[?1006h");
		expect(snapshot.snapshot).not.toContain("\u001b[?1016h");
	});

	it.each([
		["\u001b[?1006:1016h", 1006],
		["\u001b[?1016:1006h", 1016],
		["\u001b[?1006h\u001b[?1:1016h", 1006],
		["\u001b[?1016h\u001b[?1:1006h", 1016],
		["\u001b[?1006h\u001b[?1:1006l", 1006],
		["\u001b[?1016h\u001b[?1:1016l", 1016],
		["\u001b[?1006h\u001b[?1006:1016l", null],
		["\u001b[?1016h\u001b[?1016:1006l", null],
		["\u001b[?1006:1016;1016:1006;1003h", 1016],
		["\u001b[?1016:1006;1006:1016;1003h", 1006],
	])("快照往返只按主参数处理分片 CSI 的坐标编码：%j", async (output, expectedEncodingMode) => {
		const originalResponses: string[] = [];
		const mirror = new TerminalStateMirror(80, 24, { onInputResponse: (data) => originalResponses.push(data) });
		mirrors.push(mirror);
		for (const character of output) {
			mirror.applyOutput(Buffer.from(character, "utf8"));
		}
		const snapshots = [await mirror.getSnapshot(), await mirror.getViewportSnapshot()];
		const modeQueries = "\u001b[?1006$p\u001b[?1016$p";
		mirror.applyOutput(Buffer.from(modeQueries, "utf8"));
		await mirror.getSnapshot();
		expect(originalResponses).toEqual(
			[1006, 1016].map(
				(encodingMode) => `\u001b[?${encodingMode};${encodingMode === expectedEncodingMode ? 1 : 2}$y`,
			),
		);

		for (const snapshot of snapshots) {
			const restoredResponses: string[] = [];
			const restoredMirror = new TerminalStateMirror(80, 24, {
				onInputResponse: (data) => restoredResponses.push(data),
			});
			mirrors.push(restoredMirror);
			restoredMirror.applyOutput(Buffer.from(snapshot.snapshot + modeQueries, "utf8"));
			await restoredMirror.getSnapshot();
			expect(restoredResponses).toEqual(originalResponses);
		}
	});

	it.each(["\u001b[?1006l", "\u001b[?1016l", "\u001bc"])(
		"关闭编码或完整重置后不会从快照恢复旧编码：%j",
		async (resetSequence) => {
			const mirror = createMirror();
			mirror.applyOutput(Buffer.from("\u001b[?1003h\u001b[?1006h", "utf8"));
			const beforeReset = await mirror.getSnapshot();
			mirror.applyOutput(Buffer.from(resetSequence, "utf8"));
			const afterReset = await mirror.getSnapshot();

			expect(beforeReset.snapshot).toContain("\u001b[?1006h");
			expect(afterReset.snapshot).not.toContain("\u001b[?1006h");
			expect(afterReset.snapshot).not.toContain("\u001b[?1016h");
			expect(afterReset).not.toBe(beforeReset);
		},
	);

	it("保留旧式鼠标协议，并让软重置保持当前坐标编码", async () => {
		const mirror = createMirror();
		mirror.applyOutput(Buffer.from("\u001b[?1000h", "utf8"));
		const legacySnapshot = await mirror.getSnapshot();
		expect(legacySnapshot.snapshot).not.toContain("\u001b[?1006h");
		mirror.applyOutput(Buffer.from("\u001b[?1006h\u001b[!p", "utf8"));
		expect((await mirror.getSnapshot()).snapshot).toContain("\u001b[?1006h");
	});

	it("serializes inline terminal content and dimensions", async () => {
		const mirror = createMirror(100, 30);

		mirror.applyOutput(Buffer.from("hello\r\nworld", "utf8"));

		const snapshot = await mirror.getSnapshot();

		expect(snapshot.cols).toBe(100);
		expect(snapshot.rows).toBe(30);
		expect(snapshot.snapshot).toContain("hello");
		expect(snapshot.snapshot).toContain("world");
	});

	it("preserves more than the previous 10k-line scrollback limit", async () => {
		const mirror = createMirror(100, 30);
		const lines = Array.from({ length: 10_050 }, (_, index) => `line-${String(index + 1).padStart(5, "0")}`);

		mirror.applyOutput(Buffer.from(lines.join("\r\n"), "utf8"));

		const snapshot = await mirror.getSnapshot();

		expect(snapshot.snapshot).toContain("line-00001");
		expect(snapshot.snapshot).toContain("line-10050");
	});

	it("honors CSI 3 J (erase scrollback) so an inline clear+reprint replaces history instead of stacking it", async () => {
		// Codex (inline / --no-alt-screen) re-renders by erasing scrollback + screen and reprinting the
		// whole transcript. The mirror must honor CSI 3 J; otherwise its scrollback only grows and every
		// restore replays a stale, duplicated history. (session-manager stops suppressing 3 J for Codex.)
		const mirror = createMirror(80, 5);
		const esc = String.fromCharCode(0x1b);

		// Tall transcript: most of it scrolls off the 5-row viewport into scrollback.
		const oldLines = Array.from({ length: 30 }, (_, index) => `old-line-${String(index + 1).padStart(3, "0")}`);
		mirror.applyOutput(Buffer.from(oldLines.join("\r\n"), "utf8"));

		// Erase scrollback (3 J) + erase screen (2 J) + home, then reprint.
		mirror.applyOutput(Buffer.from(`${esc}[3J${esc}[2J${esc}[Hreprinted-transcript`, "utf8"));

		const snapshot = await mirror.getSnapshot();

		expect(snapshot.snapshot).toContain("reprinted-transcript");
		expect(snapshot.snapshot).not.toContain("old-line-001");
		expect(snapshot.snapshot).not.toContain("old-line-030");
	});

	it("preserves alternate-screen state when the active buffer is alternate", async () => {
		const mirror = createMirror();

		mirror.applyOutput(Buffer.from("\u001b[?1049h\u001b[Hfullscreen", "utf8"));

		const snapshot = await mirror.getSnapshot();

		expect(snapshot.snapshot).toContain("\u001b[?1049h");
		expect(snapshot.snapshot).toContain("fullscreen");
	});

	// 读框接缝：镜像交出的行 + 软折行标记，必须能被 terminal-input-box-reader 直接消费。
	// 这条路径替代了「serialize 出带 ANSI 的字符串再用正则猜 TUI 画法」，是 W1 就绪判定的新底座。
	it("exposes buffer lines that terminal-input-box-reader can parse into the input box content", async () => {
		const mirror = createMirror(100, 30);
		const boundary = "─".repeat(100);
		// 真机形态：横线 / `❯` + U+00A0 + 内容 / 横线，框下面还有状态行。
		mirror.applyOutput(
			Buffer.from(
				["banner", boundary, "❯ typed-but-not-submitted", boundary, "  ⏸ manual mode on"].join("\r\n"),
				"utf8",
			),
		);

		const screenSnapshot = await mirror.getScreenSnapshot();
		const reading = readTerminalInputBox(screenSnapshot, CLAUDE_TERMINAL_INPUT_BOX_GRAMMAR);

		expect(screenSnapshot.columnCount).toBe(100);
		expect(reading?.text).toBe("typed-but-not-submitted");
	});

	// 宽字符走真 xterm buffer 才看得出问题：48 个中文字占满 96 列，但 translateToString 交出来的
	// 字符串只有 48 个码元（宽字符的第二个单元格宽度为 0、不产出字符）。按码元数判「写满」会漏判，
	// 于是自折出来的续行被误当作硬换行，还原出的文本凭空多出一个换行 —— 静默的数据损坏。
	it("还原被中文写满整行后自折的输入时不凭空多出换行", async () => {
		const mirror = createMirror(100, 30);
		const boundary = "─".repeat(100);
		const chineseFullRow = "中".repeat(48);

		mirror.applyOutput(
			Buffer.from(["banner", boundary, `❯ ${chineseFullRow}`, "  尾巴", boundary].join("\r\n"), "utf8"),
		);

		const screenSnapshot = await mirror.getScreenSnapshot();
		const reading = readTerminalInputBox(screenSnapshot, CLAUDE_TERMINAL_INPUT_BOX_GRAMMAR);

		// 真 buffer 行确实只交出 48 个中文码元（宽字符的第二个单元格宽度为 0、不产出字符），
		// 而它占满了 96 列 —— 「码元数 ≠ 显示列宽」在此坐实。
		const rawContentRow = screenSnapshot.lines[2].text
			.replace(CLAUDE_TERMINAL_INPUT_BOX_GRAMMAR.promptPrefixPattern, "")
			.replace(/\s+$/u, "");
		expect(rawContentRow).toHaveLength(48);
		expect(measureTerminalDisplayColumnWidth(rawContentRow)).toBe(96);
		expect(reading?.logicalLines).toEqual([`${chineseFullRow}尾巴`]);
		expect(reading?.text).not.toContain("\n");
	});

	it("reports an empty input box as empty text rather than a bare prompt glyph", async () => {
		const mirror = createMirror(100, 30);
		const boundary = "─".repeat(100);

		mirror.applyOutput(Buffer.from(["banner", boundary, "❯ ", boundary].join("\r\n"), "utf8"));

		const reading = readTerminalInputBox(await mirror.getScreenSnapshot(), CLAUDE_TERMINAL_INPUT_BOX_GRAMMAR);

		expect(reading).not.toBeNull();
		expect(reading?.text).toBe("");
	});

	it("applies queued resizes before generating a snapshot", async () => {
		const mirror = createMirror(80, 24);

		mirror.applyOutput(Buffer.from("before resize", "utf8"));
		mirror.resize(120, 40);
		mirror.applyOutput(Buffer.from("\r\nafter resize", "utf8"));

		const snapshot = await mirror.getSnapshot();

		expect(snapshot.cols).toBe(120);
		expect(snapshot.rows).toBe(40);
		expect(snapshot.snapshot).toContain("after resize");
	});

	// dirty-flag 缓存：同一份 snapshot 对象被复用即证明未重跑同步序列化（返回同一引用 ⇔ 命中缓存）。
	it("reuses the cached snapshot object when no output arrived since the last snapshot", async () => {
		const mirror = createMirror(100, 30);

		mirror.applyOutput(Buffer.from("stable content", "utf8"));

		const first = await mirror.getSnapshot();
		const second = await mirror.getSnapshot();

		expect(second).toBe(first);
		expect(second.snapshot).toContain("stable content");
	});

	it("recomputes the snapshot after new output arrives", async () => {
		const mirror = createMirror(100, 30);

		mirror.applyOutput(Buffer.from("first line", "utf8"));
		const first = await mirror.getSnapshot();

		mirror.applyOutput(Buffer.from("\r\nsecond line", "utf8"));
		const second = await mirror.getSnapshot();

		expect(second).not.toBe(first);
		expect(second.snapshot).toContain("second line");
	});

	it("recomputes the snapshot after a resize changes dimensions", async () => {
		const mirror = createMirror(80, 24);

		mirror.applyOutput(Buffer.from("content", "utf8"));
		const first = await mirror.getSnapshot();

		mirror.resize(120, 40);
		const second = await mirror.getSnapshot();

		expect(second).not.toBe(first);
		expect(second.cols).toBe(120);
		expect(second.rows).toBe(40);
	});

	it("emits terminal query responses through the optional callback", async () => {
		const onInputResponse = vi.fn();
		const mirror = new TerminalStateMirror(80, 24, {
			onInputResponse,
		});
		mirrors.push(mirror);

		mirror.applyOutput(Buffer.from("\u001b[6n", "utf8"));
		await mirror.getSnapshot();

		expect(onInputResponse).toHaveBeenCalledWith("\u001b[1;1R");
	});

	describe("getViewportSnapshot（活动屏快照：就绪判定用，不付 2 万行 scrollback 序列化成本）", () => {
		it("only contains the active screen and excludes scrolled-off history", async () => {
			const mirror = createMirror(80, 5);
			// 30 行灌进 5 行视口：前 25 行进 scrollback，末尾若干行留在活动屏。
			const lines = Array.from({ length: 30 }, (_, index) => `history-line-${String(index + 1).padStart(3, "0")}`);
			mirror.applyOutput(Buffer.from(lines.join("\r\n"), "utf8"));

			const viewportSnapshot = await mirror.getViewportSnapshot();
			const fullSnapshot = await mirror.getSnapshot();

			// 活动屏尾行两者都有；滚出视口的历史只在全量快照里。
			expect(viewportSnapshot.snapshot).toContain("history-line-030");
			expect(viewportSnapshot.snapshot).not.toContain("history-line-001");
			expect(fullSnapshot.snapshot).toContain("history-line-001");
			expect(viewportSnapshot.cols).toBe(80);
			expect(viewportSnapshot.rows).toBe(5);
		});

		it("applies queued writes and resizes before generating a viewport snapshot", async () => {
			const mirror = createMirror(80, 24);

			mirror.applyOutput(Buffer.from("before resize", "utf8"));
			mirror.resize(120, 40);
			mirror.applyOutput(Buffer.from("\r\nviewport content after resize", "utf8"));

			const snapshot = await mirror.getViewportSnapshot();

			expect(snapshot.cols).toBe(120);
			expect(snapshot.rows).toBe(40);
			expect(snapshot.snapshot).toContain("viewport content after resize");
		});

		it("matches the tail of the full snapshot for prompt-readiness style consumers", async () => {
			// 就绪判定语义等价性：现状管线是「全量 serialize 后取最后 rows 行」，viewport 快照
			// 就是活动屏——两者对「最后一屏内容」的呈现应一致（此处用包含关系断言核心内容行，
			// 避免依赖 serialize 对空行/光标位置的边缘格式差）。
			const mirror = createMirror(80, 6);
			const promptFrame = "╭──────────────╮\r\n│ > │\r\n╰──────────────╯";
			mirror.applyOutput(Buffer.from(`some earlier output\r\n${promptFrame}`, "utf8"));

			const viewportSnapshot = await mirror.getViewportSnapshot();
			const fullSnapshot = await mirror.getSnapshot();

			for (const promptLine of ["│ > │", "╭──────────────╮", "╰──────────────╯"]) {
				expect(viewportSnapshot.snapshot).toContain(promptLine);
				expect(fullSnapshot.snapshot).toContain(promptLine);
			}
		});
	});
});
