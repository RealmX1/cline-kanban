// `kanban diagnostics retention`：只读汇报各类长期留存实际保住了多长的窗口、占了多少磁盘、近期增速多少。
//
// 用途：保留策略是按「天数下限 + 软预算 + 硬上限」写的，但实际窗口取决于流量；任务告警档案默认不设上限，
// 用户要据此观察积累速度，再决定是否设上限或限制日志量。这里给出可比较的同一口径：最早 / 最新记录时刻、
// 总字节、窗口内日均字节、近 24 小时增量（上界）。离线可用（直接读文件，档案以只读方式打开），不依赖运行时在线；
// 运行时在线时另附它的进程内计数（写失败、下限突破、镜像停用原因等）。

import { stat } from "node:fs/promises";

import type { RuntimeDiagnosticRetentionProcessCounters } from "../core/api-contract";
import { TaskIncidentEventArchive } from "../task-incident-event-archive/task-incident-event-archive";
import {
	describeExternallyAppendedDiagnosticLogFamilyWindow,
	listExternallyAppendedDiagnosticLogFamilies,
} from "./externally-appended-diagnostic-log-rotation";
import {
	describeRetainedFileSegmentWindow,
	describeRetainedFileSegmentWindowFromEntries,
	type RetainedFileSegmentEntry,
	type RetainedFileSegmentRetentionPolicy,
	type RetainedFileSegmentWindow,
} from "./retained-append-only-file-segments";
import {
	ALL_DIAGNOSTIC_EVENT_JOURNAL_CHANNELS,
	getDiagnosticEventJournalChannelDirectoryPath,
	listExistingDiagnosticEventJournalShardFilePathsOldestFirst,
	resolveDiagnosticEventJournalRetentionClass,
	resolveDiagnosticEventJournalRetentionPolicy,
} from "./rotating-jsonl-diagnostic-event-journal";
import {
	DEFAULT_RUNTIME_PROCESS_STDERR_MIRROR_RETENTION_POLICY,
	getRuntimeProcessFatalReportDirectoryPath,
	getRuntimeProcessLogDirectoryPath,
	isRuntimeProcessStderrMirrorSegmentFileName,
} from "./runtime-process-stderr-mirror";

export interface DiagnosticRetentionWindowReportEntry {
	readonly category:
		| "diagnostic_event_journal_channel"
		| "runtime_process_stderr_mirror"
		| "runtime_process_fatal_reports"
		| "externally_appended_diagnostic_log"
		| "task_incident_event_archive";
	readonly label: string;
	readonly directoryPath: string;
	readonly fileCount: number;
	readonly totalBytes: number;
	readonly oldestAtIso: string | null;
	readonly newestAtIso: string | null;
	readonly averageBytesPerRetainedDay: number | null;
	/** 近 24 小时增量的上界：最后写入落在 24 小时内的文件整份计入。 */
	readonly bytesInFilesModifiedWithinLast24Hours: number | null;
	readonly retentionPolicy: RetainedFileSegmentRetentionPolicy | null;
	readonly retentionNote: string | null;
	readonly recordCount?: number;
	readonly recordCountInLast24Hours?: number;
}

export type DiagnosticRetentionRuntimeProcessCountersObservation =
	| { readonly status: "observed"; readonly counters: RuntimeDiagnosticRetentionProcessCounters }
	| { readonly status: "unavailable"; readonly reason: string };

export interface DiagnosticRetentionWindowReport {
	readonly generatedAtIso: string;
	readonly entries: readonly DiagnosticRetentionWindowReportEntry[];
	readonly totalBytes: number;
	readonly runtimeProcessCounters: DiagnosticRetentionRuntimeProcessCountersObservation;
}

function toIso(epochMs: number | null): string | null {
	return epochMs === null ? null : new Date(epochMs).toISOString();
}

function entryFromWindow(
	category: DiagnosticRetentionWindowReportEntry["category"],
	label: string,
	window: RetainedFileSegmentWindow,
	retentionPolicy: RetainedFileSegmentRetentionPolicy | null,
	retentionNote: string | null,
): DiagnosticRetentionWindowReportEntry {
	return {
		category,
		label,
		directoryPath: window.directoryPath,
		fileCount: window.segmentFileCount,
		totalBytes: window.totalBytes,
		oldestAtIso: toIso(window.oldestSegmentCreatedAtEpochMs),
		newestAtIso: toIso(window.newestSegmentModifiedAtEpochMs),
		averageBytesPerRetainedDay: window.averageBytesPerRetainedDay,
		bytesInFilesModifiedWithinLast24Hours: window.bytesInSegmentsModifiedWithinLast24Hours,
		retentionPolicy,
		retentionNote,
	};
}

async function describeFilePaths(directoryPath: string, filePaths: readonly string[], nowEpochMs: number) {
	const entries: RetainedFileSegmentEntry[] = [];
	for (const filePath of filePaths) {
		try {
			const fileStats = await stat(filePath);
			entries.push({
				fileName: filePath,
				filePath,
				byteSize: fileStats.size,
				modifiedAtEpochMs: fileStats.mtimeMs,
				createdAtEpochMs: fileStats.birthtimeMs > 0 ? fileStats.birthtimeMs : fileStats.mtimeMs,
			});
		} catch {
			// 统计途中被保留策略删除：跳过。
		}
	}
	return describeRetainedFileSegmentWindowFromEntries(directoryPath, entries, nowEpochMs);
}

export async function buildDiagnosticRetentionWindowReport(input: {
	runtimeHomeDirectoryPath: string;
	taskIncidentEventArchiveDirectoryPath: string;
	nowEpochMs: number;
	/** 运行时进程内计数；调用方查询运行时失败时传 unavailable 与原因。 */
	runtimeProcessCounters?: DiagnosticRetentionRuntimeProcessCountersObservation;
}): Promise<DiagnosticRetentionWindowReport> {
	const entries: DiagnosticRetentionWindowReportEntry[] = [];
	const runtimeProcessCounters = input.runtimeProcessCounters ?? {
		status: "unavailable" as const,
		reason: "未查询运行时",
	};

	// 没有任何文件的通道也列出来：「没有活动」和「从第一条起就写失败」在这里要能区分（后者看运行时计数）。
	for (const channel of ALL_DIAGNOSTIC_EVENT_JOURNAL_CHANNELS) {
		const shardFilePaths = listExistingDiagnosticEventJournalShardFilePathsOldestFirst(channel);
		entries.push(
			entryFromWindow(
				"diagnostic_event_journal_channel",
				channel,
				await describeFilePaths(
					getDiagnosticEventJournalChannelDirectoryPath(channel),
					shardFilePaths,
					input.nowEpochMs,
				),
				resolveDiagnosticEventJournalRetentionPolicy(channel),
				shardFilePaths.length === 0
					? `${resolveDiagnosticEventJournalRetentionClass(channel)}；尚无记录`
					: resolveDiagnosticEventJournalRetentionClass(channel),
			),
		);
	}

	const runtimeProcessLogDirectoryPath = getRuntimeProcessLogDirectoryPath();
	entries.push(
		entryFromWindow(
			"runtime_process_stderr_mirror",
			"runtime-process-stderr-mirror",
			await describeRetainedFileSegmentWindow(
				runtimeProcessLogDirectoryPath,
				isRuntimeProcessStderrMirrorSegmentFileName,
				input.nowEpochMs,
			),
			DEFAULT_RUNTIME_PROCESS_STDERR_MIRROR_RETENTION_POLICY,
			null,
		),
	);
	entries.push(
		entryFromWindow(
			"runtime_process_fatal_reports",
			"runtime-process-fatal-reports",
			await describeRetainedFileSegmentWindow(
				getRuntimeProcessFatalReportDirectoryPath(runtimeProcessLogDirectoryPath),
				(fileName) => fileName.endsWith(".json"),
				input.nowEpochMs,
			),
			null,
			"保留最近 20 份",
		),
	);

	for (const family of listExternallyAppendedDiagnosticLogFamilies(input.runtimeHomeDirectoryPath)) {
		entries.push(
			entryFromWindow(
				"externally_appended_diagnostic_log",
				family.label,
				await describeExternallyAppendedDiagnosticLogFamilyWindow(family, input.nowEpochMs),
				family.retentionPolicy,
				`活动文件超过 ${family.rotateWhenActiveFileExceedsBytes} 字节时由运行时轮转`,
			),
		);
	}

	// 报告是只读的：档案以只读方式打开，不建库、不执行上限清理。
	const archive = new TaskIncidentEventArchive(input.taskIncidentEventArchiveDirectoryPath, { readOnly: true });
	try {
		const stats = await archive.stats(input.nowEpochMs - 24 * 60 * 60 * 1000);
		if (stats === null) {
			entries.push({
				category: "task_incident_event_archive",
				label: "task-incident-event-archive",
				directoryPath: input.taskIncidentEventArchiveDirectoryPath,
				fileCount: 0,
				totalBytes: 0,
				oldestAtIso: null,
				newestAtIso: null,
				averageBytesPerRetainedDay: null,
				bytesInFilesModifiedWithinLast24Hours: null,
				retentionPolicy: null,
				retentionNote: "档案尚未创建（还没有记录过任何告警）",
				recordCount: 0,
				recordCountInLast24Hours: 0,
			});
		} else {
			const retainedDays =
				stats.oldestOccurredAt !== null && stats.newestOccurredAt !== null
					? Math.max(1, (stats.newestOccurredAt - stats.oldestOccurredAt) / (24 * 60 * 60 * 1000))
					: null;
			entries.push({
				category: "task_incident_event_archive",
				label: "task-incident-event-archive",
				directoryPath: input.taskIncidentEventArchiveDirectoryPath,
				fileCount: 1,
				totalBytes: stats.databaseBytes,
				oldestAtIso: toIso(stats.oldestOccurredAt),
				newestAtIso: toIso(stats.newestOccurredAt),
				averageBytesPerRetainedDay: retainedDays === null ? null : Math.round(stats.contentBytes / retainedDays),
				bytesInFilesModifiedWithinLast24Hours: null,
				retentionPolicy: null,
				retentionNote:
					stats.maxTotalContentBytes === null
						? "随任务长期保留，未设总量上限"
						: `内容总量上限 ${stats.maxTotalContentBytes} 字节`,
				recordCount: stats.eventCount,
				recordCountInLast24Hours: stats.eventCountInRecentWindow,
			});
		}
	} catch (error) {
		entries.push({
			category: "task_incident_event_archive",
			label: "task-incident-event-archive",
			directoryPath: input.taskIncidentEventArchiveDirectoryPath,
			fileCount: 0,
			totalBytes: 0,
			oldestAtIso: null,
			newestAtIso: null,
			averageBytesPerRetainedDay: null,
			bytesInFilesModifiedWithinLast24Hours: null,
			retentionPolicy: null,
			retentionNote: `档案读取失败：${error instanceof Error ? error.message : String(error)}`,
		});
	} finally {
		await archive.close();
	}

	return {
		generatedAtIso: new Date(input.nowEpochMs).toISOString(),
		entries,
		totalBytes: entries.reduce((total, entry) => total + entry.totalBytes, 0),
		runtimeProcessCounters,
	};
}

function formatBytes(bytes: number | null): string {
	if (bytes === null) return "-";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
	return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

export function renderDiagnosticRetentionWindowReportAsText(report: DiagnosticRetentionWindowReport): string {
	const lines = [`诊断与告警留存窗口（${report.generatedAtIso}，合计 ${formatBytes(report.totalBytes)}）`, ""];
	for (const entry of report.entries) {
		const policy = entry.retentionPolicy
			? `下限 ${entry.retentionPolicy.minRetainDays} 天 / 软预算 ${formatBytes(entry.retentionPolicy.maxTotalBytes)} / 硬上限 ${formatBytes(entry.retentionPolicy.hardCapBytes)}`
			: "";
		const records =
			entry.recordCount !== undefined
				? ` 记录 ${entry.recordCount} 条（近 24h ${entry.recordCountInLast24Hours ?? 0} 条）`
				: "";
		const recentBytes =
			entry.bytesInFilesModifiedWithinLast24Hours !== null
				? `，近 24h ≤ ${formatBytes(entry.bytesInFilesModifiedWithinLast24Hours)}`
				: "";
		lines.push(
			`- [${entry.category}] ${entry.label}: ${entry.fileCount} 个文件 ${formatBytes(entry.totalBytes)}，最早 ${entry.oldestAtIso ?? "-"}，最新 ${entry.newestAtIso ?? "-"}，日均 ${formatBytes(entry.averageBytesPerRetainedDay)}${recentBytes}${records}`,
		);
		if (policy || entry.retentionNote) lines.push(`    ${[policy, entry.retentionNote].filter(Boolean).join("；")}`);
	}
	lines.push("");
	const observation = report.runtimeProcessCounters;
	if (observation.status === "unavailable") {
		lines.push(`运行时进程内计数：不可用（${observation.reason}）`);
	} else {
		const counters = observation.counters;
		const formatCounts = (counts: Readonly<Record<string, number>>) => {
			const pairs = Object.entries(counts).filter(([, count]) => count > 0);
			return pairs.length === 0 ? "无" : pairs.map(([key, count]) => `${key}=${count}`).join(", ");
		};
		lines.push(
			`运行时进程内计数（pid ${counters.processId}，端口 ${counters.runtimePort}，自 ${counters.processStartedAtIso} 起）：`,
			`  - journal 写失败：${formatCounts(counters.diagnosticEventJournalWriteFailureCountByChannel)}`,
			`  - 保留下限被突破：${formatCounts(counters.retentionFloorBreachCountByLabel)}`,
			`  - 告警档案写入失败：${counters.taskIncidentEventRecordingFailureCount}`,
			`  - 吞错调用点：${formatCounts(counters.suppressedFailureCountBySite)}`,
			counters.stderrMirror === null
				? "  - stderr 镜像：未安装"
				: `  - stderr 镜像：${counters.stderrMirror.disabledReason === null ? "工作中" : `已停用（${counters.stderrMirror.disabledReason}）`}，限速丢弃 ${counters.stderrMirror.droppedLineCount} 行，当前段 ${counters.stderrMirror.currentSegmentFilePath ?? "-"}`,
		);
	}
	return `${lines.join("\n")}\n`;
}
