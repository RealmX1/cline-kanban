import { appendFileSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	buildRotatedDiagnosticLogFileName,
	describeExternallyAppendedDiagnosticLogFamilyWindow,
	type ExternallyAppendedDiagnosticLogFamily,
	listExternallyAppendedDiagnosticLogFamilies,
	parseRotatedDiagnosticLogActiveFileName,
	rotateAndRetainExternallyAppendedDiagnosticLogFamily,
} from "../../../src/diagnostics/externally-appended-diagnostic-log-rotation";
import { createTempDir } from "../../utilities/temp-dir";

const DAY_MS = 86_400_000;

describe("externally appended diagnostic log rotation", () => {
	let tempDir: { path: string; cleanup: () => void };

	beforeEach(() => {
		tempDir = createTempDir("kanban-external-log-rotation-");
	});

	afterEach(() => {
		tempDir.cleanup();
	});

	function family(
		overrides: Partial<ExternallyAppendedDiagnosticLogFamily> = {},
	): ExternallyAppendedDiagnosticLogFamily {
		return {
			label: "test",
			directoryPath: tempDir.path,
			isActiveFileName: (fileName) => fileName === "host.log",
			rotateWhenActiveFileExceedsBytes: 100,
			retentionPolicy: { minRetainDays: 30, maxTotalBytes: 300, hardCapBytes: null },
			...overrides,
		};
	}

	it("轮转文件名可逆地带回活动文件名", () => {
		const rotated = buildRotatedDiagnosticLogFileName(
			"p3484-agent-session-pty-host.log",
			Date.UTC(2026, 10, 28, 13, 26, 27, 139),
		);
		expect(rotated).toBe("p3484-agent-session-pty-host.rotated-2026-11-28T13-26-27-139Z.log");
		expect(parseRotatedDiagnosticLogActiveFileName(rotated)).toBe("p3484-agent-session-pty-host.log");
		expect(parseRotatedDiagnosticLogActiveFileName("p3484-agent-session-pty-host.log")).toBeNull();
		expect(parseRotatedDiagnosticLogActiveFileName("x.rotated-not-a-stamp.log")).toBeNull();
	});

	it("活动文件超过阈值时 rename 出去，写入方下一次按路径追加自然落到新文件", async () => {
		const activeFilePath = join(tempDir.path, "host.log");
		writeFileSync(activeFilePath, "x".repeat(150));
		const result = await rotateAndRetainExternallyAppendedDiagnosticLogFamily(family(), Date.now());
		expect(result.rotatedFilePaths).toHaveLength(1);
		// 模拟写入方：按路径重新打开追加。
		appendFileSync(activeFilePath, '{"event":"after-rotation"}\n');
		expect(readFileSync(activeFilePath, "utf8")).toBe('{"event":"after-rotation"}\n');
		expect(readFileSync(result.rotatedFilePaths[0] ?? "", "utf8")).toBe("x".repeat(150));
	});

	it("未超过阈值不轮转；轮转出来的旧文件按保留策略老化，活动文件从不删除", async () => {
		const activeFilePath = join(tempDir.path, "host.log");
		writeFileSync(activeFilePath, "small");
		const oldRotated = join(tempDir.path, buildRotatedDiagnosticLogFileName("host.log", Date.now() - 60 * DAY_MS));
		writeFileSync(oldRotated, "y".repeat(400));
		const at = (Date.now() - 60 * DAY_MS) / 1000;
		utimesSync(oldRotated, at, at);
		const result = await rotateAndRetainExternallyAppendedDiagnosticLogFamily(family(), Date.now());
		expect(result.rotatedFilePaths).toEqual([]);
		expect(result.deletedFilePaths).toEqual([oldRotated]);
		expect(readdirSync(tempDir.path)).toEqual(["host.log"]);
	});

	it("报告窗口把活动文件与轮转文件合在一起统计", async () => {
		writeFileSync(join(tempDir.path, "host.log"), "a".repeat(10));
		writeFileSync(join(tempDir.path, buildRotatedDiagnosticLogFileName("host.log", Date.now())), "b".repeat(20));
		writeFileSync(join(tempDir.path, "unrelated.log"), "c".repeat(1000));
		const window = await describeExternallyAppendedDiagnosticLogFamilyWindow(family());
		expect(window.segmentFileCount).toBe(2);
		expect(window.totalBytes).toBe(30);
	});

	it("登记的四个日志族覆盖 PTY host、启动 stderr、恢复历史、hook 投递失败与会话启动诊断", () => {
		const runtimeHome = join(tempDir.path, "home");
		mkdirSync(runtimeHome);
		const families = listExternallyAppendedDiagnosticLogFamilies(runtimeHome);
		const matches = (label: string, fileName: string) =>
			families.find((candidate) => candidate.label === label)?.isActiveFileName(fileName) ?? false;
		expect(matches("agent-session-pty-host-log", "p3484-agent-session-pty-host.log")).toBe(true);
		expect(matches("agent-session-pty-host-log", "p3484-agent-session-pty-host-launcher-stderr.log")).toBe(true);
		expect(
			matches(
				"agent-session-pty-host-recovery-history",
				"p3484-generation-discovery-recovery-progress-history.jsonl",
			),
		).toBe(true);
		expect(
			matches(
				"agent-session-pty-host-recovery-history",
				"p3484-pending-hosted-session-spawn-ownership-resolution-history.jsonl",
			),
		).toBe(true);
		// 恢复预算的真相源（.json）不是日志，绝不能被轮转。
		expect(matches("agent-session-pty-host-recovery-history", "p3484-generation-discovery-recovery.json")).toBe(
			false,
		);
		expect(matches("agent-hook-delivery-failures", "agent-hook-delivery-failures.log")).toBe(true);
		expect(
			families.find((candidate) => candidate.label === "agent-hook-delivery-failures")?.retentionPolicy
				.minRetainDays,
		).toBe(365);
		expect(matches("task-session-start-diagnostics", "task-session-start-diagnostics.log")).toBe(true);
	});
});
