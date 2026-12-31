// 只读消费旧轮转文件和 UTC 日分段。逐段释放，查询者可以在遍历中直接聚合。
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { formatUtcDayStamp, parseDailySegmentFileName } from "./retained-append-only-file-segments";
import {
	type DiagnosticEventJournalChannel,
	listExistingDiagnosticEventJournalShardFilePathsOldestFirst,
} from "./rotating-jsonl-diagnostic-event-journal";

export type DiagnosticEventJournalRecord = Record<string, unknown> & { recordedAtIso?: unknown };

export function journalReadStats() {
	return { filesRead: 0, filesSkipped: 0, unreadable: 0, bytesRead: 0, malformed: 0 };
}
type Stats = ReturnType<typeof journalReadStats>;

function* parseLines(text: string, since: number | null, stats: Stats) {
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			stats.malformed++;
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			stats.malformed++;
			continue;
		}
		const row = parsed as DiagnosticEventJournalRecord;
		if (since !== null) {
			const at = typeof row.recordedAtIso === "string" ? Date.parse(row.recordedAtIso) : Number.NaN;
			if (!Number.isFinite(at)) {
				stats.malformed++;
				continue;
			}
			if (at < since) continue;
		}
		yield row;
	}
}

export function parseDiagnosticEventJournalRecordsFromJsonlText(
	jsonlText: string,
	recordedAtOrAfterEpochMs: number | null,
): DiagnosticEventJournalRecord[] {
	return [...parseLines(jsonlText, recordedAtOrAfterEpochMs, journalReadStats())];
}

export function* scanDiagnosticJournal(
	channel: DiagnosticEventJournalChannel,
	since: number | null,
	stats = journalReadStats(),
	until?: number,
) {
	// 文件名仅容纳四位年份，输入超界时保守退回逐行筛选。
	const day = since !== null && since >= 0 && since < Date.UTC(10000, 0, 1) ? formatUtcDayStamp(since) : null;
	const ceiling = until === undefined ? Number.NaN : until - 1 + 86400000;
	const lastDay = ceiling >= 0 && ceiling < Date.UTC(10000, 0, 1) ? formatUtcDayStamp(ceiling) : null;
	for (const path of listExistingDiagnosticEventJournalShardFilePathsOldestFirst(channel)) {
		// 文件名按真正写入时刻分配。历史回放多留一天覆盖跨午夜排队，旧布局始终逐行核对。
		const segment = parseDailySegmentFileName(basename(path), ".jsonl");
		if (segment && ((day && segment.dayStamp < day) || (lastDay && segment.dayStamp > lastDay))) {
			stats.filesSkipped++;
			continue;
		}
		let data: Buffer;
		try {
			data = readFileSync(path);
		} catch {
			stats.unreadable++;
			continue;
		}
		stats.filesRead++;
		stats.bytesRead += data.length;
		yield* parseLines(data.toString("utf8"), since, stats);
	}
}

export function readDiagnosticEventJournalRecords(
	channel: DiagnosticEventJournalChannel,
	recordedAtOrAfterEpochMs: number | null,
): DiagnosticEventJournalRecord[] {
	return [...scanDiagnosticJournal(channel, recordedAtOrAfterEpochMs)];
}
