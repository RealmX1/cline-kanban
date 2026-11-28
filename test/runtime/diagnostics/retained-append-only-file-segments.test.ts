import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	buildDailySegmentFileName,
	describeRetainedFileSegmentWindow,
	enforceRetainedFileSegmentRetentionPolicy,
	listDailySegmentFileNamesOldestFirst,
	parseDailySegmentFileName,
	type RetainedFileSegmentEntry,
	resolveHighestExistingDailySegmentOrdinal,
	selectRetainedFileSegmentsToDelete,
} from "../../../src/diagnostics/retained-append-only-file-segments";
import { createTempDir } from "../../utilities/temp-dir";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

function entry(fileName: string, byteSize: number, ageDays: number): RetainedFileSegmentEntry {
	const modifiedAtEpochMs = NOW - ageDays * DAY_MS;
	return {
		fileName,
		filePath: `/segments/${fileName}`,
		byteSize,
		modifiedAtEpochMs,
		createdAtEpochMs: modifiedAtEpochMs,
	};
}

describe("retained append-only file segments — 三档保留策略", () => {
	it("软预算只删超出下限天数的旧段，不越过 minRetainDays", () => {
		const selection = selectRetainedFileSegmentsToDelete({
			entriesOldestFirst: [entry("a", 100, 40), entry("b", 100, 35), entry("c", 100, 10), entry("d", 100, 1)],
			policy: { minRetainDays: 30, maxTotalBytes: 150, hardCapBytes: null },
			nowEpochMs: NOW,
			protectedFilePaths: new Set(),
		});
		expect(selection.filePathsToDelete).toEqual(["/segments/a", "/segments/b"]);
		// 仍超软预算，但剩下的都在 30 天下限之内：宁可超预算也不删。
		expect(selection.retainedTotalBytes).toBe(200);
		expect(selection.retentionFloorBreached).toBe(false);
	});

	it("只有突破硬上限才越过下限，并如实上报 retentionFloorBreached", () => {
		const selection = selectRetainedFileSegmentsToDelete({
			entriesOldestFirst: [entry("a", 100, 5), entry("b", 100, 3), entry("c", 100, 1)],
			policy: { minRetainDays: 30, maxTotalBytes: 100, hardCapBytes: 150 },
			nowEpochMs: NOW,
			protectedFilePaths: new Set(),
		});
		expect(selection.filePathsToDelete).toEqual(["/segments/a", "/segments/b"]);
		expect(selection.retentionFloorBreached).toBe(true);
	});

	it("正在写的分段无论预算如何都不删", () => {
		const selection = selectRetainedFileSegmentsToDelete({
			entriesOldestFirst: [entry("active", 1_000, 60)],
			policy: { minRetainDays: 1, maxTotalBytes: 10, hardCapBytes: 10 },
			nowEpochMs: NOW,
			protectedFilePaths: new Set(["/segments/active"]),
		});
		expect(selection.filePathsToDelete).toEqual([]);
	});

	it("不设预算（null）时什么都不删", () => {
		const selection = selectRetainedFileSegmentsToDelete({
			entriesOldestFirst: [entry("a", 10 ** 9, 400)],
			policy: { minRetainDays: 0, maxTotalBytes: null, hardCapBytes: null },
			nowEpochMs: NOW,
			protectedFilePaths: new Set(),
		});
		expect(selection.filePathsToDelete).toEqual([]);
	});
});

describe("retained append-only file segments — 按 UTC 日命名", () => {
	it("当天第一段不带序号，后续段带 .N，解析与排序互逆", () => {
		expect(buildDailySegmentFileName("2026-11-28", 1, ".jsonl")).toBe("2026-11-28.jsonl");
		expect(buildDailySegmentFileName("2026-11-28", 3, ".jsonl")).toBe("2026-11-28.3.jsonl");
		expect(parseDailySegmentFileName("2026-11-28.jsonl", ".jsonl")).toEqual({ dayStamp: "2026-11-28", ordinal: 1 });
		expect(parseDailySegmentFileName("2026-11-28.12.jsonl", ".jsonl")).toEqual({
			dayStamp: "2026-11-28",
			ordinal: 12,
		});
		// 旧布局（`<channel>.<N>.jsonl`）与无关文件都不是日分段。
		expect(parseDailySegmentFileName("git-command-failure.1.jsonl", ".jsonl")).toBeNull();
		expect(parseDailySegmentFileName("2026-11-28.1.jsonl", ".jsonl")).toBeNull();
		expect(
			listDailySegmentFileNamesOldestFirst(
				["2026-11-28.10.jsonl", "2026-11-27.jsonl", "2026-11-28.2.jsonl", "2026-11-28.jsonl", "notes.txt"],
				".jsonl",
			),
		).toEqual(["2026-11-27.jsonl", "2026-11-28.jsonl", "2026-11-28.2.jsonl", "2026-11-28.10.jsonl"]);
		expect(
			resolveHighestExistingDailySegmentOrdinal(["2026-11-28.jsonl", "2026-11-28.4.jsonl"], "2026-11-28", ".jsonl"),
		).toBe(4);
		expect(resolveHighestExistingDailySegmentOrdinal([], "2026-11-28", ".jsonl")).toBe(1);
	});
});

describe("retained append-only file segments — 磁盘上的执行与报告", () => {
	let tempDir: { path: string; cleanup: () => void };

	beforeEach(() => {
		tempDir = createTempDir("kanban-retained-segments-");
	});

	afterEach(() => {
		tempDir.cleanup();
	});

	it("按最后写入时刻删最旧的段，并报告剩余窗口与日均字节", async () => {
		const realNow = Date.now();
		const writeSegment = (fileName: string, byteSize: number, ageDays: number) => {
			const filePath = join(tempDir.path, fileName);
			writeFileSync(filePath, "x".repeat(byteSize));
			const at = (realNow - ageDays * DAY_MS) / 1000;
			utimesSync(filePath, at, at);
		};
		writeSegment("2026-10-01.jsonl", 300, 50);
		writeSegment("2026-11-20.jsonl", 200, 8);
		writeSegment("2026-11-28.jsonl", 100, 0);
		writeSegment("unrelated.txt", 999, 90);
		const isSegment = (fileName: string) => parseDailySegmentFileName(fileName, ".jsonl") !== null;

		const result = await enforceRetainedFileSegmentRetentionPolicy({
			directoryPath: tempDir.path,
			isSegmentFileName: isSegment,
			policy: { minRetainDays: 30, maxTotalBytes: 250, hardCapBytes: null },
			nowEpochMs: realNow,
		});
		expect(result.deletedFilePaths).toEqual([join(tempDir.path, "2026-10-01.jsonl")]);
		expect(result.retainedTotalBytesAfterEnforcement).toBe(300);

		const window = await describeRetainedFileSegmentWindow(tempDir.path, isSegment);
		expect(window.segmentFileCount).toBe(2);
		expect(window.totalBytes).toBe(300);
		expect(window.averageBytesPerRetainedDay).not.toBeNull();
	});

	it("目录不存在时报告空窗口、执行策略不报错", async () => {
		const missing = join(tempDir.path, "missing");
		await expect(
			enforceRetainedFileSegmentRetentionPolicy({
				directoryPath: missing,
				isSegmentFileName: () => true,
				policy: { minRetainDays: 0, maxTotalBytes: 0, hardCapBytes: 0 },
				nowEpochMs: Date.now(),
			}),
		).resolves.toMatchObject({ deletedFilePaths: [] });
		await expect(describeRetainedFileSegmentWindow(missing, () => true)).resolves.toMatchObject({
			segmentFileCount: 0,
			oldestSegmentCreatedAtEpochMs: null,
		});
	});
});
