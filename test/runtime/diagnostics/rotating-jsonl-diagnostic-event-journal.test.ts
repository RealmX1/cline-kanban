import { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatUtcDayStamp } from "../../../src/diagnostics/retained-append-only-file-segments";
import {
	ALL_DIAGNOSTIC_EVENT_JOURNAL_CHANNELS,
	appendDiagnosticEventToRotatingJsonlJournal,
	DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR,
	enforceDiagnosticEventJournalChannelRetention,
	getDiagnosticEventJournalActiveFilePath,
	getDiagnosticEventJournalChannelDirectoryPath,
	getDiagnosticEventJournalDirectoryPath,
	getDiagnosticEventJournalWriteFailureCountsForThisProcess,
	listExistingDiagnosticEventJournalShardFilePathsOldestFirst,
	resolveDiagnosticEventJournalRetentionClass,
	resolveDiagnosticEventJournalRetentionPolicy,
	serializeDiagnosticEventJournalLine,
	waitForPendingDiagnosticEventJournalWrites,
} from "../../../src/diagnostics/rotating-jsonl-diagnostic-event-journal";
import { createTempDir } from "../../utilities/temp-dir";

const originalJournalRootDir = process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR];

describe("rotating JSONL diagnostic event journal", () => {
	let tempDir: { path: string; cleanup: () => void };

	beforeEach(() => {
		tempDir = createTempDir("kanban-diagnostic-event-journal-");
		process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR] = tempDir.path;
	});

	afterEach(async () => {
		await waitForPendingDiagnosticEventJournalWrites();
		if (originalJournalRootDir === undefined) {
			delete process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR];
		} else {
			process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR] = originalJournalRootDir;
		}
		tempDir.cleanup();
	});

	it("stamps every record with its recording time, channel and writer process so lines stay self-describing", () => {
		// 多个 Kanban 实例共写同一组 journal 文件，缺了写入方标识就无法把样本拆回单进程视角。
		const line = serializeDiagnosticEventJournalLine(
			"event-loop-delay-window-sample",
			{ p99Ms: 91.4, maxMs: 412.7 },
			"2026-08-16T04:05:06.007Z",
		);
		const parsed = JSON.parse(line) as Record<string, unknown>;

		expect(line.endsWith("\n")).toBe(true);
		// 逐键断言挡不住「悄悄多写了一个键」——启动时刻是动态值，无法整体 toEqual，故单列一条键集断言
		// 把记录形状钉死：新增权威字段必须显式改这里，不能顺手混进 JSONL 让下游解析器措手不及。
		expect(Object.keys(parsed).sort()).toEqual([
			"channel",
			"journalWriterProcessId",
			"journalWriterProcessStartedAtIso",
			"maxMs",
			"p99Ms",
			"recordedAtIso",
		]);
		expect(parsed.recordedAtIso).toBe("2026-08-16T04:05:06.007Z");
		expect(parsed.channel).toBe("event-loop-delay-window-sample");
		expect(parsed.journalWriterProcessId).toBe(process.pid);
		// pid 会被系统回收复用，而 journal 可跨越数十天：必须配上启动时刻才是唯一键。
		expect(typeof parsed.journalWriterProcessStartedAtIso).toBe("string");
		expect(Number.isNaN(Date.parse(parsed.journalWriterProcessStartedAtIso as string))).toBe(false);
		expect(parsed.p99Ms).toBe(91.4);
		expect(parsed.maxMs).toBe(412.7);
	});

	it("keeps its authoritative fields even when a payload smuggles the same keys past the type guard", () => {
		// `processId?: never` 之类的类型约束挡不住声明为 Record<string, unknown> 的变量——TS 不会拿
		// 索引签名去比对可选属性，编译期一个错都不报。所以运行时必须再夺回一次所有权。
		const payloadSmugglingReservedKeys: Record<string, unknown> = {
			journalWriterProcessId: 999_999,
			journalWriterProcessStartedAtIso: "1999-01-01T00:00:00.000Z",
			channel: "git-command-failure",
			recordedAtIso: "1999-01-01T00:00:00.000Z",
			taskId: "w0n47",
		};

		const line = serializeDiagnosticEventJournalLine(
			"event-loop-delay-window-sample",
			payloadSmugglingReservedKeys,
			"2026-08-16T04:05:06.007Z",
		);
		const parsed = JSON.parse(line) as Record<string, unknown>;

		expect(parsed.journalWriterProcessId).toBe(process.pid);
		expect(parsed.channel).toBe("event-loop-delay-window-sample");
		expect(parsed.recordedAtIso).toBe("2026-08-16T04:05:06.007Z");
		expect(parsed.journalWriterProcessStartedAtIso).not.toBe("1999-01-01T00:00:00.000Z");
		// 非保留键照常保留。
		expect(parsed.taskId).toBe("w0n47");
	});

	it("degrades an unserializable payload into a self-explaining record instead of dropping the event", () => {
		const circularPayload: Record<string, unknown> = { taskId: "w0n47" };
		circularPayload.self = circularPayload;

		const line = serializeDiagnosticEventJournalLine(
			"git-command-failure",
			circularPayload,
			"2026-08-16T04:05:06.007Z",
		);
		const parsed = JSON.parse(line) as Record<string, unknown>;

		expect(parsed.channel).toBe("git-command-failure");
		expect(parsed.recordedAtIso).toBe("2026-08-16T04:05:06.007Z");
		expect(parsed.journalWriterProcessId).toBe(process.pid);
		expect(typeof parsed.journalWriterProcessStartedAtIso).toBe("string");
		expect(typeof parsed.journalPayloadSerializationError).toBe("string");
	});

	it("appends one parseable JSON object per line, in call order", async () => {
		for (let sampleIndex = 0; sampleIndex < 5; sampleIndex++) {
			appendDiagnosticEventToRotatingJsonlJournal("event-loop-delay-window-sample", { sampleIndex });
		}
		await waitForPendingDiagnosticEventJournalWrites();

		const activeFilePath = getDiagnosticEventJournalActiveFilePath("event-loop-delay-window-sample");
		const lines = readFileSync(activeFilePath, "utf8").trimEnd().split("\n");

		expect(lines).toHaveLength(5);
		expect(lines.map((line) => (JSON.parse(line) as { sampleIndex: number }).sampleIndex)).toEqual([0, 1, 2, 3, 4]);
	});

	it("新建的分段权限为 0600，超过 512 KiB 的单条记录也完整成行（一次 write 落盘）", async () => {
		appendDiagnosticEventToRotatingJsonlJournal("task-session-abnormal-exit", { blob: "y".repeat(1_100_000) });
		await waitForPendingDiagnosticEventJournalWrites();
		const activeFilePath = getDiagnosticEventJournalActiveFilePath("task-session-abnormal-exit");
		expect(statSync(activeFilePath).mode & 0o777).toBe(0o600);
		const [line] = readFileSync(activeFilePath, "utf8").trimEnd().split("\n");
		expect((JSON.parse(line ?? "{}") as { blob: string }).blob).toHaveLength(1_100_000);
	});

	it("writes into a per-channel daily segment and starts a second segment of the same day once the first is over the cap", async () => {
		const channelDirectoryPath = getDiagnosticEventJournalChannelDirectoryPath("git-command-failure");
		const dayStamp = formatUtcDayStamp(Date.now());
		mkdirSync(channelDirectoryPath, { recursive: true });
		// 直接把当天第一段预填到超过 8 MiB 上限，避免为了触发换段而真写几百万行。
		writeFileSync(join(channelDirectoryPath, `${dayStamp}.jsonl`), `${"x".repeat(9 * 1024 * 1024)}\n`, "utf8");

		appendDiagnosticEventToRotatingJsonlJournal("git-command-failure", { exitCode: -1, errorCode: "EBADF" });
		await waitForPendingDiagnosticEventJournalWrites();

		// 旧段原样保留（从不 rename），新行落进当天第二段。
		expect(readdirSync(channelDirectoryPath).sort()).toEqual([`${dayStamp}.2.jsonl`, `${dayStamp}.jsonl`]);
		expect(readFileSync(join(channelDirectoryPath, `${dayStamp}.jsonl`), "utf8").startsWith("xxx")).toBe(true);
		expect(getDiagnosticEventJournalActiveFilePath("git-command-failure")).toBe(
			join(channelDirectoryPath, `${dayStamp}.2.jsonl`),
		);
		const activeLines = readFileSync(join(channelDirectoryPath, `${dayStamp}.2.jsonl`), "utf8")
			.trimEnd()
			.split("\n");
		expect(activeLines).toHaveLength(1);
		expect((JSON.parse(activeLines[0]) as { errorCode: string }).errorCode).toBe("EBADF");
	});

	it("keeps a minimum number of days per retention class instead of a byte-driven window", () => {
		expect(resolveDiagnosticEventJournalRetentionClass("git-command-failure")).toBe("trip_wire");
		expect(resolveDiagnosticEventJournalRetentionPolicy("git-command-failure").minRetainDays).toBe(30);
		expect(resolveDiagnosticEventJournalRetentionClass("runtime-state-broadcast-cost-window-sample")).toBe(
			"high_frequency_window_sample",
		);
		// 自称「为事后统计而留」的通道与资源占用通道同档。
		for (const channel of [
			"model-provider-usage",
			"task-assistance-routing",
			"task-attributed-process-lifetime-episode",
		] as const) {
			expect(resolveDiagnosticEventJournalRetentionClass(channel)).toBe("statistics");
			expect(resolveDiagnosticEventJournalRetentionPolicy(channel).minRetainDays).toBe(21);
		}
		expect(ALL_DIAGNOSTIC_EVENT_JOURNAL_CHANNELS).toContain("codex-app-server-abnormal-exit-stderr-tail");
	});

	it("ages legacy rotated files out under the same policy, oldest first, but never deletes a segment within the day floor", async () => {
		const journalDirectoryPath = getDiagnosticEventJournalDirectoryPath();
		const channel = "git-command-failure";
		const now = Date.now();
		const touch = (filePath: string, byteSize: number, ageDays: number) => {
			writeFileSync(filePath, "x".repeat(byteSize));
			const at = (now - ageDays * 86_400_000) / 1000;
			utimesSync(filePath, at, at);
		};
		mkdirSync(getDiagnosticEventJournalChannelDirectoryPath(channel), { recursive: true });
		touch(join(journalDirectoryPath, `${channel}.2.jsonl`), 30 * 1024 * 1024, 60);
		touch(join(journalDirectoryPath, `${channel}.1.jsonl`), 30 * 1024 * 1024, 45);
		touch(join(getDiagnosticEventJournalChannelDirectoryPath(channel), "2026-11-20.jsonl"), 30 * 1024 * 1024, 5);

		const result = await enforceDiagnosticEventJournalChannelRetention(channel, now);
		// 90 MiB 超出 40 MiB 软预算：两个超过 30 天的早期文件被删，5 天前的日分段在下限之内保留。
		expect(result.deletedFilePaths).toEqual([
			join(journalDirectoryPath, `${channel}.2.jsonl`),
			join(journalDirectoryPath, `${channel}.1.jsonl`),
		]);
		expect(result.retentionFloorBreached).toBe(false);
	});

	it("lists legacy shards (oldest generation first) before daily segments so readers see the whole retained window", () => {
		const journalDirectoryPath = getDiagnosticEventJournalDirectoryPath();
		const channel = "task-attributed-process-lifetime-episode";
		const channelDirectoryPath = getDiagnosticEventJournalChannelDirectoryPath(channel);
		mkdirSync(channelDirectoryPath, { recursive: true });
		writeFileSync(join(journalDirectoryPath, `${channel}.2.jsonl`), "");
		writeFileSync(join(journalDirectoryPath, `${channel}.1.jsonl`), "");
		writeFileSync(join(journalDirectoryPath, `${channel}.jsonl`), "");
		writeFileSync(join(channelDirectoryPath, "2026-11-28.2.jsonl"), "");
		writeFileSync(join(channelDirectoryPath, "2026-11-27.jsonl"), "");
		writeFileSync(join(channelDirectoryPath, "2026-11-28.jsonl"), "");

		expect(listExistingDiagnosticEventJournalShardFilePathsOldestFirst(channel)).toEqual([
			join(journalDirectoryPath, `${channel}.2.jsonl`),
			join(journalDirectoryPath, `${channel}.1.jsonl`),
			join(journalDirectoryPath, `${channel}.jsonl`),
			join(channelDirectoryPath, "2026-11-27.jsonl"),
			join(channelDirectoryPath, "2026-11-28.jsonl"),
			join(channelDirectoryPath, "2026-11-28.2.jsonl"),
		]);
	});

	it("counts its own write failures and leaves one stderr line instead of failing silently", async () => {
		// 根目录指向一个普通文件：mkdir 必然失败。
		const blockedRoot = join(tempDir.path, "not-a-directory");
		writeFileSync(blockedRoot, "occupied");
		process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR] = blockedRoot;
		const stderrLines: string[] = [];
		const originalWrite = process.stderr.write;
		process.stderr.write = ((chunk: string) => {
			stderrLines.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			const before = getDiagnosticEventJournalWriteFailureCountsForThisProcess().get("pty-session-exit") ?? 0;
			appendDiagnosticEventToRotatingJsonlJournal("pty-session-exit", { exitCode: 1 });
			appendDiagnosticEventToRotatingJsonlJournal("pty-session-exit", { exitCode: 2 });
			await waitForPendingDiagnosticEventJournalWrites();
			expect(getDiagnosticEventJournalWriteFailureCountsForThisProcess().get("pty-session-exit")).toBe(before + 2);
			if (before === 0) {
				expect(stderrLines.filter((line) => line.includes("[diagnostic-event-journal] write_failed"))).toHaveLength(
					1,
				);
			}
		} finally {
			process.stderr.write = originalWrite;
		}
	});
});
