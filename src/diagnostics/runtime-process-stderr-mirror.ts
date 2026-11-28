// 运行时进程 stderr 的落盘镜像：所有 `[warn]` / `[error]` / `[tui-freeze]` 诊断行的长期留存安全网。
//
// 背景：运行时没有统一 logger，各领域 `emitLine` 直接写 `process.stderr`，不带时间戳。stderr 最终落在哪
// 完全取决于谁启动了进程——Terminal 窗口、tmux pane、`/dev/null`（Electron、detached 启动）。窗口一关、
// 回滚一溢出、换个终端重启，事后就再也读不到。2026-11 那次投递排查里，3484 的 stderr 指向
// `/dev/ttys000`，`tui-freeze` 日志全部丢失，只能靠转录、Queue 和 hook 日志拼时间线。
//
// 做法：在进程级拦截 `process.stderr.write` 一次。所有 logger（以及 Node 自身的 `console.*`）最终都走这里，
// 所以**不用迁移任何调用点**就能全覆盖。每行加 ISO 时间戳，写进按进程分文件、按大小分段的留存目录。
//
// 刻意的取舍：
//   - **不镜像 stdout**：远程模式的口令只打印到 stdout，且承诺「never stored in logs」（cli.ts）。
//   - **同步写**（openSync/writeSync）：`writeFatalAndExit` 写完就 `process.exit`，异步缓冲里的内容会丢——
//     而 fatal 恰恰是最需要留下的那一行。运行时 stderr 是低频的边沿日志，同步写普通文件的成本可以接受。
//   - **限速**：每秒最多 N 行，超出的丢弃并计数，之后补写一行说明，防止某个失控的循环把磁盘写爆。
//   - **剥离 ANSI、`\r` 只取最后一段**：关停指示器（ora）每 80ms 刷一帧，原样落盘全是控制序列。
//   - **镜像自身失败绝不写 stderr**（会递归），只停用自己并记下原因。
//   - 文件名带 pid 与进程启动时刻，多个实例（3484/3485、dev:full、集成测试）天然不冲突；
//     启动时刻与诊断 journal 的 `journalWriterProcessStartedAtIso` 同源，两边可以用 (pid, 启动时刻) 对账。

import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { redactSecretShapedSubstringsInCommandLineText } from "./process-command-line-text-truncation-and-secret-redaction";
import {
	enforceRetainedFileSegmentRetentionPolicy,
	type RetainedFileSegmentRetentionPolicy,
} from "./retained-append-only-file-segments";

export const RUNTIME_PROCESS_LOG_ROOT_DIR_ENV_VAR = "KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR";

const RUNTIME_PROCESS_LOG_DIR = "runtime-process-logs";
const RUNTIME_PROCESS_FATAL_REPORT_DIR = "fatal-reports";
const RUNTIME_PROCESS_STDERR_MIRROR_FILE_EXTENSION = ".log";

// 单个分段超过这么大就换下一段（同一进程、序号 +1）。
const DEFAULT_RUNTIME_PROCESS_STDERR_MIRROR_SEGMENT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_RUNTIME_PROCESS_STDERR_MIRROR_MAX_LINES_PER_SECOND = 200;
// 单行上限：超长的一行（例如某处把整个 JSON 打进 stderr）截断并注明，防止一行撑爆一段。
const RUNTIME_PROCESS_STDERR_MIRROR_MAX_LINE_CHARACTERS = 32 * 1024;
// 没有换行符的半行最多攒这么多，超过就当作一整行落盘。
const RUNTIME_PROCESS_STDERR_MIRROR_MAX_PENDING_PARTIAL_LINE_CHARACTERS = 64 * 1024;
const RUNTIME_PROCESS_STDERR_MIRROR_RETENTION_ENFORCEMENT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RUNTIME_PROCESS_FATAL_REPORT_RETAINED_COUNT = 20;

// 30 天下限 + 512 MiB 软预算；硬上限 2 GiB 才突破下限。
export const DEFAULT_RUNTIME_PROCESS_STDERR_MIRROR_RETENTION_POLICY: RetainedFileSegmentRetentionPolicy = {
	minRetainDays: 30,
	maxTotalBytes: 512 * 1024 * 1024,
	hardCapBytes: 2 * 1024 * 1024 * 1024,
};

export function getRuntimeProcessLogDirectoryPath(): string {
	const override = process.env[RUNTIME_PROCESS_LOG_ROOT_DIR_ENV_VAR];
	if (override) return override;
	return join(homedir(), ".cline", "kanban", RUNTIME_PROCESS_LOG_DIR);
}

export function getRuntimeProcessFatalReportDirectoryPath(logDirectoryPath = getRuntimeProcessLogDirectoryPath()) {
	return join(logDirectoryPath, RUNTIME_PROCESS_FATAL_REPORT_DIR);
}

const RUNTIME_PROCESS_STDERR_MIRROR_SEGMENT_FILE_NAME_PATTERN =
	/^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z)-pid(\d+)(?:-([a-z0-9]+))?(?:\.(\d+))?\.log$/u;

export function isRuntimeProcessStderrMirrorSegmentFileName(fileName: string): boolean {
	return RUNTIME_PROCESS_STDERR_MIRROR_SEGMENT_FILE_NAME_PATTERN.test(fileName);
}

export interface ParsedRuntimeProcessStderrMirrorSegmentFileName {
	/** 进程启动时刻（文件名安全形式）+ pid：同一次运行的全部分段共享这个键。 */
	readonly processKey: string;
	readonly processId: number;
	readonly label: string | null;
	readonly segmentOrdinal: number;
}

export function parseRuntimeProcessStderrMirrorSegmentFileName(
	fileName: string,
): ParsedRuntimeProcessStderrMirrorSegmentFileName | null {
	const match = RUNTIME_PROCESS_STDERR_MIRROR_SEGMENT_FILE_NAME_PATTERN.exec(fileName);
	if (!match) return null;
	return {
		processKey: `${match[1]}-pid${match[2]}`,
		processId: Number(match[2]),
		label: match[3] ?? null,
		segmentOrdinal: match[4] ? Number(match[4]) : 1,
	};
}

function isProcessAlive(processId: number): boolean {
	try {
		process.kill(processId, 0);
		return true;
	} catch (error) {
		// EPERM：进程存在，只是不归我们管。
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

// 同一目录被多个实例共写（3484 / 3485 / dev:full）：保留策略只看文件，会把**另一个仍在运行的实例**正在写的
// 分段删掉，那个实例随后写进一个已解除链接的 inode，诊断就此丢失。每个仍存活进程的最新分段一律保护。
// pid 被系统复用时，最多让一段本该删除的旧日志多留一轮。
function listNewestSegmentFilePathOfEveryLiveProcess(directoryPath: string): string[] {
	let fileNames: string[];
	try {
		fileNames = readdirSync(directoryPath);
	} catch {
		return [];
	}
	const newestByProcessKey = new Map<string, { ordinal: number; fileName: string; processId: number }>();
	for (const fileName of fileNames) {
		const parsed = parseRuntimeProcessStderrMirrorSegmentFileName(fileName);
		if (!parsed) continue;
		const previous = newestByProcessKey.get(parsed.processKey);
		if (!previous || parsed.segmentOrdinal > previous.ordinal) {
			newestByProcessKey.set(parsed.processKey, {
				ordinal: parsed.segmentOrdinal,
				fileName,
				processId: parsed.processId,
			});
		}
	}
	return [...newestByProcessKey.values()]
		.filter((entry) => isProcessAlive(entry.processId))
		.map((entry) => join(directoryPath, entry.fileName));
}

// 进程启动时刻转成文件名安全的紧凑形式：`2026-11-28T13:26:27.139Z` → `2026-11-28T13-26-27-139Z`。
function formatFileNameSafeIsoTimestamp(iso: string): string {
	return iso.replace(/:/gu, "-").replace(".", "-");
}

export function buildRuntimeProcessStderrMirrorSegmentFileName(input: {
	processStartedAtIso: string;
	processId: number;
	label: string | null;
	segmentOrdinal: number;
}): string {
	const labelPart = input.label ? `-${input.label.toLowerCase().replace(/[^a-z0-9]/gu, "")}` : "";
	const ordinalPart = input.segmentOrdinal <= 1 ? "" : `.${input.segmentOrdinal}`;
	return `${formatFileNameSafeIsoTimestamp(input.processStartedAtIso)}-pid${input.processId}${labelPart}${ordinalPart}${RUNTIME_PROCESS_STDERR_MIRROR_FILE_EXTENSION}`;
}

// CSI（含 SGR 颜色、光标移动、清屏）、OSC（标题、超链接）以及其余两字节 ESC 序列。
const ANSI_ESCAPE_SEQUENCE_PATTERN =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: 剥离终端控制序列本身就要匹配控制字符。
	/\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B[@-Z\\-_]/gu;

// 把一行原始 stderr 文本规整成落盘形式；返回 null 表示这一行不值得落盘（例如只剩 spinner 擦除）。
export function normalizeRuntimeProcessStderrLineForMirror(rawLine: string): string | null {
	let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
	// `\r` 在终端里意味着「回到行首重画」，人眼最终看到的是最后一段。
	const lastCarriageReturnIndex = line.lastIndexOf("\r");
	if (lastCarriageReturnIndex >= 0) line = line.slice(lastCarriageReturnIndex + 1);
	line = line.replace(ANSI_ESCAPE_SEQUENCE_PATTERN, "");
	if (line.trim().length === 0) return null;
	if (line.length > RUNTIME_PROCESS_STDERR_MIRROR_MAX_LINE_CHARACTERS) {
		const omitted = line.length - RUNTIME_PROCESS_STDERR_MIRROR_MAX_LINE_CHARACTERS;
		line = `${line.slice(0, RUNTIME_PROCESS_STDERR_MIRROR_MAX_LINE_CHARACTERS)}…[stderr-mirror truncated ${omitted} chars]`;
	}
	return redactSecretShapedSubstringsInCommandLineText(line);
}

function chunkToText(chunk: unknown, encoding: unknown): string | null {
	if (typeof chunk === "string") {
		if (typeof encoding === "string" && encoding !== "utf8" && encoding !== "utf-8" && Buffer.isEncoding(encoding)) {
			return Buffer.from(chunk, encoding).toString("utf8");
		}
		return chunk;
	}
	if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString("utf8");
	return null;
}

export interface RuntimeProcessStderrMirrorOptions {
	/** 默认 `process.stderr`；测试传入假流。 */
	stream?: { write: (...args: never[]) => boolean };
	directoryPath?: string;
	processId?: number;
	processStartedAtIso: string;
	/** 打开每个分段时调用，生成文件名里的人读标签（例如 `p3484`）。权威端口另以 note 行记录。 */
	resolveFileNameLabel?: () => string | null;
	/** 写进每个分段第一行的 JSON 文件头（pid、启动时刻、段序号由本模块权威写入）。 */
	header?: Record<string, unknown>;
	nowEpochMs?: () => number;
	segmentMaxBytes?: number;
	maxLinesPerSecond?: number;
	retentionPolicy?: RetainedFileSegmentRetentionPolicy;
	/** 启动时与之后每 6h 执行一次保留策略；测试可关掉。 */
	enforceRetentionPeriodically?: boolean;
	/** 让 V8 在 OOM 等原生 fatal 时把诊断报告写进镜像目录（JS 层的 stderr 拦截接不住这类崩溃）。 */
	enableNodeFatalErrorReport?: boolean;
}

export interface RuntimeProcessStderrMirrorHandle {
	/** 只写镜像文件、不写真实 stderr 的结构化备注，例如 `runtime_listening`。 */
	recordNote: (event: string, fields?: Record<string, unknown>) => void;
	getCurrentSegmentFilePath: () => string | null;
	getDisabledReason: () => string | null;
	getDroppedLineCount: () => number;
	enforceRetentionNow: () => Promise<void>;
	/**
	 * 文件名标签（例如 `p3484`）变了就换到新分段。端口在开段时取值，启动早期写过 stderr、或端口被占用而换端口
	 * 重试时，第一段的标签会是旧端口；监听成功后调用，让之后的分段带上真实端口。
	 */
	rolloverIfFileNameLabelChanged: () => void;
	uninstall: () => void;
}

let installedRuntimeProcessStderrMirror: RuntimeProcessStderrMirrorHandle | null = null;

export function getInstalledRuntimeProcessStderrMirror(): RuntimeProcessStderrMirrorHandle | null {
	return installedRuntimeProcessStderrMirror;
}

function safeErrorText(error: unknown): string {
	if (error instanceof Error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code ? `${code}: ${error.message}` : error.message;
	}
	return String(error);
}

function pruneOldestRuntimeProcessFatalReports(fatalReportDirectoryPath: string): void {
	try {
		const reports = readdirSync(fatalReportDirectoryPath)
			.filter((fileName) => fileName.endsWith(".json"))
			.map((fileName) => {
				const filePath = join(fatalReportDirectoryPath, fileName);
				return { filePath, modifiedAtEpochMs: statSync(filePath).mtimeMs };
			})
			.sort((left, right) => right.modifiedAtEpochMs - left.modifiedAtEpochMs);
		for (const report of reports.slice(RUNTIME_PROCESS_FATAL_REPORT_RETAINED_COUNT)) {
			rmSync(report.filePath, { force: true });
		}
	} catch {
		// 报告目录读不了不影响镜像本身。
	}
}

export function installRuntimeProcessStderrMirror(
	options: RuntimeProcessStderrMirrorOptions,
): RuntimeProcessStderrMirrorHandle {
	if (installedRuntimeProcessStderrMirror) return installedRuntimeProcessStderrMirror;

	const stream = (options.stream ?? process.stderr) as unknown as {
		write: (chunk: unknown, encodingOrCallback?: unknown, callback?: unknown) => boolean;
	};
	const directoryPath = options.directoryPath ?? getRuntimeProcessLogDirectoryPath();
	const processId = options.processId ?? process.pid;
	const nowEpochMs = options.nowEpochMs ?? Date.now;
	const segmentMaxBytes = options.segmentMaxBytes ?? DEFAULT_RUNTIME_PROCESS_STDERR_MIRROR_SEGMENT_MAX_BYTES;
	const maxLinesPerSecond = options.maxLinesPerSecond ?? DEFAULT_RUNTIME_PROCESS_STDERR_MIRROR_MAX_LINES_PER_SECOND;
	const retentionPolicy = options.retentionPolicy ?? DEFAULT_RUNTIME_PROCESS_STDERR_MIRROR_RETENTION_POLICY;

	let fileDescriptor: number | null = null;
	let currentSegmentFilePath: string | null = null;
	let currentSegmentOrdinal = 0;
	let currentSegmentBytes = 0;
	let currentSegmentLabel: string | null = null;
	let disabledReason: string | null = null;
	let pendingPartialLine = "";
	let mirroring = false;
	let rateWindowStartedAtEpochMs = 0;
	let rateWindowLineCount = 0;
	let droppedLineCountSinceLastNotice = 0;
	let totalDroppedLineCount = 0;
	let retentionTimer: NodeJS.Timeout | null = null;
	let uninstalled = false;

	const disable = (reason: string): void => {
		disabledReason = reason;
		if (fileDescriptor !== null) {
			try {
				closeSync(fileDescriptor);
			} catch {
				// 已经在停用路径上，忽略。
			}
			fileDescriptor = null;
		}
	};

	// 在 enforceRetentionNow 定义之后才会被真正调用（第一次写入发生在安装完成之后）。
	let scheduleRetentionEnforcement: () => void = () => {};

	const openNextSegment = (): boolean => {
		if (fileDescriptor !== null) {
			try {
				closeSync(fileDescriptor);
			} catch {
				// 旧段关闭失败不影响新段。
			}
			fileDescriptor = null;
		}
		try {
			mkdirSync(directoryPath, { recursive: true });
			currentSegmentOrdinal += 1;
			currentSegmentLabel = options.resolveFileNameLabel?.() ?? null;
			const fileName = buildRuntimeProcessStderrMirrorSegmentFileName({
				processStartedAtIso: options.processStartedAtIso,
				processId,
				label: currentSegmentLabel,
				segmentOrdinal: currentSegmentOrdinal,
			});
			currentSegmentFilePath = join(directoryPath, fileName);
			fileDescriptor = openSync(currentSegmentFilePath, "a", 0o600);
			const headerLine = `${JSON.stringify({
				...options.header,
				kind: "kanban-runtime-process-stderr-mirror-segment-header",
				schemaVersion: 1,
				processId,
				processStartedAtIso: options.processStartedAtIso,
				segmentOrdinal: currentSegmentOrdinal,
				segmentOpenedAtIso: new Date(nowEpochMs()).toISOString(),
			})}\n`;
			currentSegmentBytes = writeSync(fileDescriptor, headerLine);
			// 换段即执行一次保留策略：持续刷屏时硬上限不能等到下一个 6 小时周期才生效。
			if (currentSegmentOrdinal > 1) scheduleRetentionEnforcement();
			return true;
		} catch (error) {
			disable(`open_failed: ${safeErrorText(error)}`);
			return false;
		}
	};

	const writeMirroredText = (text: string): void => {
		if (disabledReason !== null) return;
		if (fileDescriptor === null || currentSegmentBytes + Buffer.byteLength(text, "utf8") > segmentMaxBytes) {
			if (!openNextSegment()) return;
		}
		try {
			currentSegmentBytes += writeSync(fileDescriptor as number, text);
		} catch (error) {
			disable(`write_failed: ${safeErrorText(error)}`);
		}
	};

	const admitLineUnderRateLimit = (epochMs: number): boolean => {
		if (epochMs - rateWindowStartedAtEpochMs >= 1000) {
			if (droppedLineCountSinceLastNotice > 0) {
				writeMirroredText(
					`${new Date(epochMs).toISOString()} [stderr-mirror] dropped ${droppedLineCountSinceLastNotice} lines over the ${maxLinesPerSecond}/s limit\n`,
				);
				droppedLineCountSinceLastNotice = 0;
			}
			rateWindowStartedAtEpochMs = epochMs;
			rateWindowLineCount = 0;
		}
		if (rateWindowLineCount >= maxLinesPerSecond) {
			droppedLineCountSinceLastNotice += 1;
			totalDroppedLineCount += 1;
			return false;
		}
		rateWindowLineCount += 1;
		return true;
	};

	const mirrorCompleteLine = (rawLine: string, epochMs: number): void => {
		const normalized = normalizeRuntimeProcessStderrLineForMirror(rawLine);
		if (normalized === null) return;
		if (!admitLineUnderRateLimit(epochMs)) return;
		writeMirroredText(`${new Date(epochMs).toISOString()} ${normalized}\n`);
	};

	const mirrorChunk = (chunk: unknown, encoding: unknown): void => {
		const text = chunkToText(chunk, encoding);
		if (text === null || text.length === 0) return;
		const epochMs = nowEpochMs();
		const combined = pendingPartialLine + text;
		const lines = combined.split("\n");
		pendingPartialLine = lines.pop() ?? "";
		for (const line of lines) mirrorCompleteLine(line, epochMs);
		if (pendingPartialLine.length > RUNTIME_PROCESS_STDERR_MIRROR_MAX_PENDING_PARTIAL_LINE_CHARACTERS) {
			mirrorCompleteLine(pendingPartialLine, epochMs);
			pendingPartialLine = "";
		}
	};

	const originalWrite = stream.write;
	const interceptedWrite = function (
		this: unknown,
		chunk: unknown,
		encodingOrCallback?: unknown,
		callback?: unknown,
	): boolean {
		if (!mirroring && disabledReason === null) {
			mirroring = true;
			try {
				mirrorChunk(chunk, typeof encodingOrCallback === "string" ? encodingOrCallback : undefined);
			} catch (error) {
				disable(`mirror_failed: ${safeErrorText(error)}`);
			} finally {
				mirroring = false;
			}
		}
		return originalWrite.call(this ?? stream, chunk, encodingOrCallback, callback);
	};
	stream.write = interceptedWrite;

	const enforceRetentionNow = async (): Promise<void> => {
		if (disabledReason !== null) return;
		try {
			await enforceRetainedFileSegmentRetentionPolicy({
				directoryPath,
				isSegmentFileName: isRuntimeProcessStderrMirrorSegmentFileName,
				policy: retentionPolicy,
				nowEpochMs: nowEpochMs(),
				protectedFilePaths: new Set([
					...(currentSegmentFilePath ? [currentSegmentFilePath] : []),
					...listNewestSegmentFilePathOfEveryLiveProcess(directoryPath),
				]),
				diagnosticLabel: "runtime-process-stderr-mirror",
			});
		} catch {
			// 保留策略执行失败只意味着这一轮没删旧段；下一轮再试。
		}
	};

	scheduleRetentionEnforcement = () => {
		void enforceRetentionNow();
	};

	// Node 原生诊断报告默认带上**全部环境变量**（API key、远程模式的 `KANBAN_INTERNAL_AUTH_TOKEN` 都在里面）。
	// 只在能排除环境变量的 Node 上开启；目录 0700。
	if (options.enableNodeFatalErrorReport === true && "excludeEnv" in process.report) {
		try {
			const fatalReportDirectoryPath = getRuntimeProcessFatalReportDirectoryPath(directoryPath);
			mkdirSync(fatalReportDirectoryPath, { recursive: true, mode: 0o700 });
			chmodSync(fatalReportDirectoryPath, 0o700);
			pruneOldestRuntimeProcessFatalReports(fatalReportDirectoryPath);
			process.report.excludeEnv = true;
			process.report.directory = fatalReportDirectoryPath;
			process.report.reportOnFatalError = true;
		} catch {
			// 报告是锦上添花：失败不影响 stderr 镜像。
		}
	}

	// 进程退出前同步补写：没有换行结尾的半行，以及「上一秒被限速丢弃了 N 行」的说明。
	const flushAtProcessExit = (): void => {
		if (uninstalled || disabledReason !== null) return;
		try {
			if (droppedLineCountSinceLastNotice > 0) {
				writeMirroredText(
					`${new Date(nowEpochMs()).toISOString()} [stderr-mirror] dropped ${droppedLineCountSinceLastNotice} lines over the ${maxLinesPerSecond}/s limit\n`,
				);
				droppedLineCountSinceLastNotice = 0;
			}
			if (pendingPartialLine.length > 0) {
				const normalized = normalizeRuntimeProcessStderrLineForMirror(pendingPartialLine);
				pendingPartialLine = "";
				if (normalized !== null) writeMirroredText(`${new Date(nowEpochMs()).toISOString()} ${normalized}\n`);
			}
		} catch {
			// 退出路径，忽略。
		}
	};
	process.once("exit", flushAtProcessExit);

	if (options.enforceRetentionPeriodically !== false) {
		void enforceRetentionNow();
		retentionTimer = setInterval(() => {
			void enforceRetentionNow();
		}, RUNTIME_PROCESS_STDERR_MIRROR_RETENTION_ENFORCEMENT_INTERVAL_MS);
		retentionTimer.unref();
	}

	const handle: RuntimeProcessStderrMirrorHandle = {
		recordNote: (event, fields) => {
			if (uninstalled) return;
			try {
				writeMirroredText(
					`${new Date(nowEpochMs()).toISOString()} [stderr-mirror] ${event} ${JSON.stringify(fields ?? {})}\n`,
				);
			} catch (error) {
				disable(`note_failed: ${safeErrorText(error)}`);
			}
		},
		getCurrentSegmentFilePath: () => currentSegmentFilePath,
		getDisabledReason: () => disabledReason,
		getDroppedLineCount: () => totalDroppedLineCount,
		enforceRetentionNow,
		rolloverIfFileNameLabelChanged: () => {
			if (uninstalled || disabledReason !== null || fileDescriptor === null) return;
			try {
				const label = options.resolveFileNameLabel?.() ?? null;
				if (label !== currentSegmentLabel) openNextSegment();
			} catch (error) {
				disable(`rollover_failed: ${safeErrorText(error)}`);
			}
		},
		uninstall: () => {
			if (uninstalled) return;
			flushAtProcessExit();
			uninstalled = true;
			process.off("exit", flushAtProcessExit);
			if (stream.write === interceptedWrite) stream.write = originalWrite;
			if (retentionTimer) clearInterval(retentionTimer);
			if (fileDescriptor !== null) {
				try {
					closeSync(fileDescriptor);
				} catch {
					// 卸载路径，忽略。
				}
				fileDescriptor = null;
			}
			if (installedRuntimeProcessStderrMirror === handle) installedRuntimeProcessStderrMirror = null;
		},
	};
	installedRuntimeProcessStderrMirror = handle;
	return handle;
}
