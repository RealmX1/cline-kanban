import { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
	buildKanbanRuntimeProcessSelfResourceSamplePayload,
	startKanbanRuntimeProcessSelfResourceSampleMonitor,
} from "../../../src/diagnostics/kanban-runtime-process-self-resource-sample-monitor";
import * as journal from "../../../src/diagnostics/rotating-jsonl-diagnostic-event-journal";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";

function resourceUsage(userCPUTime: number, systemCPUTime: number): NodeJS.ResourceUsage {
	return { ...process.resourceUsage(), userCPUTime, systemCPUTime, maxRSS: 720_000 };
}

const MEMORY_USAGE: NodeJS.MemoryUsage = {
	rss: 700 * 1024 ** 2,
	heapUsed: 180 * 1024 ** 2,
	heapTotal: 220 * 1024 ** 2,
	external: 40 * 1024 ** 2,
	arrayBuffers: 12 * 1024 ** 2,
};

describe("buildKanbanRuntimeProcessSelfResourceSamplePayload", () => {
	it("沿用采样窗口累计真实原子写入字节和成功派生的 git，停止时退订", async () => {
		const directory = await mkdtemp(join(tmpdir(), "runtime-sample-"));
		const path = join(directory, "sample");
		const append = vi.spyOn(journal, "appendDiagnosticEventToRotatingJsonlJournal").mockImplementation(() => {});
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const initial = lockedFileSystem.cumulativeAtomicWriteBytes;
		const stop = startKanbanRuntimeProcessSelfResourceSampleMonitor({ countLiveSessionsWithOsProcess: () => 0 });
		try {
			for (const spawnfile of ["git", "/usr/bin/git", "other", undefined]) {
				const child = Object.assign(new ChildProcess(), { spawnfile });
				child.emit("spawn");
			}
			for (let i = 0; i < 2; i++) await lockedFileSystem.writeTextFileAtomic(path, "板", { lock: null });
			vi.advanceTimersByTime(300_000);
			expect(append).toHaveBeenLastCalledWith(
				"kanban-runtime-process-self-resource-sample",
				expect.objectContaining({
					cumulativeGitChildProcessCount: 2,
					cumulativeAtomicWriteBytes: initial + 3,
				}),
			);
		} finally {
			stop();
			vi.useRealTimers();
			append.mockRestore();
			await rm(directory, { recursive: true, force: true });
		}
		const child = new ChildProcess();
		expect(child.listenerCount("spawn")).toBe(0);
	});

	it("reports the CPU consumed since the previous sample so a busy window stands out", () => {
		const payload = buildKanbanRuntimeProcessSelfResourceSamplePayload({
			memoryUsage: MEMORY_USAGE,
			resourceUsage: resourceUsage(12_000_000, 3_000_000),
			previousResourceUsage: resourceUsage(10_000_000, 2_500_000),
			processUptimeSeconds: 3600.4,
			liveSessionWithOsProcessCount: 17,
		});

		expect(payload).toMatchObject({
			residentSetSizeBytes: 700 * 1024 ** 2,
			heapUsedBytes: 180 * 1024 ** 2,
			lifetimeMaximumResidentSetSizeKibibytes: 720_000,
			cumulativeUserCpuTimeSeconds: 12,
			cumulativeSystemCpuTimeSeconds: 3,
			cpuTimeSecondsConsumedSincePreviousSample: 2.5,
			processUptimeSeconds: 3600,
			liveSessionWithOsProcessCount: 17,
		});
	});

	it("leaves the CPU delta empty for the baseline sample", () => {
		expect(
			buildKanbanRuntimeProcessSelfResourceSamplePayload({
				memoryUsage: MEMORY_USAGE,
				resourceUsage: resourceUsage(1, 1),
				previousResourceUsage: null,
				processUptimeSeconds: 1,
				liveSessionWithOsProcessCount: 0,
			}).cpuTimeSecondsConsumedSincePreviousSample,
		).toBeNull();
	});
});
