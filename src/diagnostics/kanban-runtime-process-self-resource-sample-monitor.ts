// Kanban 运行时进程自身的内存 / CPU 基线，每 5 分钟一条。
//
// 两个用途：
//   - 「固定服务器成本」的对照：谈 Kanban 资源占用时，先把它与「随任务数的 agent 进程成本」「随标签页数的
//     前端成本」分开；
//   - 进程内 Cline SDK 会话唯一可见的资源面：它与 Kanban 同进程，无法按 OS 进程拆分，只能从这条基线的
//     heap / CPU 走势间接观察（配合同一条记录里的活跃会话数）。

import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { basename } from "node:path";
import { readCumulativeCodexCompressedTranscriptCacheMetricsByReadSource } from "../agent-session-history/codex-transcript-read-source";
import { lockedFileSystem } from "../fs/locked-file-system";
import { appendDiagnosticEventToRotatingJsonlJournal } from "./rotating-jsonl-diagnostic-event-journal";

const KANBAN_RUNTIME_PROCESS_SELF_RESOURCE_SAMPLE_INTERVAL_MS = 5 * 60_000;

export interface KanbanRuntimeProcessSelfResourceSampleContext {
	countLiveSessionsWithOsProcess: () => number;
}

export function buildKanbanRuntimeProcessSelfResourceSamplePayload(input: {
	memoryUsage: NodeJS.MemoryUsage;
	resourceUsage: NodeJS.ResourceUsage;
	previousResourceUsage: NodeJS.ResourceUsage | null;
	processUptimeSeconds: number;
	liveSessionWithOsProcessCount: number;
}): Record<string, unknown> {
	const { memoryUsage, resourceUsage, previousResourceUsage } = input;
	const cpuMicrosecondsTotal = resourceUsage.userCPUTime + resourceUsage.systemCPUTime;
	const previousCpuMicrosecondsTotal =
		previousResourceUsage === null ? null : previousResourceUsage.userCPUTime + previousResourceUsage.systemCPUTime;
	return {
		residentSetSizeBytes: memoryUsage.rss,
		heapUsedBytes: memoryUsage.heapUsed,
		heapTotalBytes: memoryUsage.heapTotal,
		externalMemoryBytes: memoryUsage.external,
		arrayBuffersBytes: memoryUsage.arrayBuffers,
		// resourceUsage().maxRSS 单位是 KiB（进程生命周期内的峰值）。
		lifetimeMaximumResidentSetSizeKibibytes: resourceUsage.maxRSS,
		cumulativeUserCpuTimeSeconds: resourceUsage.userCPUTime / 1e6,
		cumulativeSystemCpuTimeSeconds: resourceUsage.systemCPUTime / 1e6,
		cpuTimeSecondsConsumedSincePreviousSample:
			previousCpuMicrosecondsTotal === null ? null : (cpuMicrosecondsTotal - previousCpuMicrosecondsTotal) / 1e6,
		processUptimeSeconds: Math.round(input.processUptimeSeconds),
		liveSessionWithOsProcessCount: input.liveSessionWithOsProcessCount,
		cumulativeCodexCompressedTranscriptCacheMetricsByReadSource:
			readCumulativeCodexCompressedTranscriptCacheMetricsByReadSource(),
		sampleIntervalMs: KANBAN_RUNTIME_PROCESS_SELF_RESOURCE_SAMPLE_INTERVAL_MS,
	};
}

export function startKanbanRuntimeProcessSelfResourceSampleMonitor(
	context: KanbanRuntimeProcessSelfResourceSampleContext,
): () => void {
	let previousResourceUsage: NodeJS.ResourceUsage | null = null;
	// KANBAN-VERIFICATION-SCOPED:81b5827d-0759-41c6-966c-659fb9478e9d-BEGIN
	let cumulativeGitChildProcessCount = 0;
	// 只计本进程直接异步启动成功的 git，不采集参数、路径或子进程输出。
	const childProcesses = channel("child_process");
	const observeChild = (event: unknown) => {
		if (!event || typeof event !== "object" || !("process" in event)) return;
		const child = event.process;
		if (child instanceof ChildProcess)
			child.once("spawn", () => {
				if (typeof child.spawnfile === "string" && basename(child.spawnfile) === "git")
					cumulativeGitChildProcessCount++;
			});
	};
	childProcesses.subscribe(observeChild);
	// KANBAN-VERIFICATION-SCOPED:81b5827d-0759-41c6-966c-659fb9478e9d-END
	const recordKanbanRuntimeProcessSelfResourceSample = (): void => {
		try {
			const resourceUsage = process.resourceUsage();
			appendDiagnosticEventToRotatingJsonlJournal(
				"kanban-runtime-process-self-resource-sample",
				// KANBAN-VERIFICATION-SCOPED:81b5827d-0759-41c6-966c-659fb9478e9d-BEGIN
				{
					...buildKanbanRuntimeProcessSelfResourceSamplePayload({
						memoryUsage: process.memoryUsage(),
						resourceUsage,
						previousResourceUsage,
						processUptimeSeconds: process.uptime(),
						liveSessionWithOsProcessCount: context.countLiveSessionsWithOsProcess(),
					}),
					cumulativeGitChildProcessCount,
					cumulativeAtomicWriteBytes: lockedFileSystem.cumulativeAtomicWriteBytes,
				},
				// KANBAN-VERIFICATION-SCOPED:81b5827d-0759-41c6-966c-659fb9478e9d-END
			);
			previousResourceUsage = resourceUsage;
		} catch {
			// 诊断探针绝不能影响运行时。
		}
	};
	// 启动即留一个基线点：「本进程起步时占多少」是后续走势的参照。
	recordKanbanRuntimeProcessSelfResourceSample();
	const sampleTimer = setInterval(
		recordKanbanRuntimeProcessSelfResourceSample,
		KANBAN_RUNTIME_PROCESS_SELF_RESOURCE_SAMPLE_INTERVAL_MS,
	);
	sampleTimer.unref();
	return () => {
		// KANBAN-VERIFICATION-SCOPED:81b5827d-0759-41c6-966c-659fb9478e9d
		childProcesses.unsubscribe(observeChild);
		clearInterval(sampleTimer);
	};
}
