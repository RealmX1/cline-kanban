// 「别的进程按路径追加」的诊断日志由运行时单点轮转。
//
// 背景：有几份诊断日志的写入方不是运行时本身，而且都没有轮转：
//   - PTY host 日志（由 detached 的 PTY host 进程写，归属 host-process）；
//   - hook 最终投递失败日志（由短命的 `kanban hooks` CLI 进程写）；
//   - task-session-start 诊断日志（运行时）；
//   - PTY host 恢复进度、spawn 归属解决历史（runtime-client）。
// 这些写入方每次写都按路径重新打开文件（`appendFile` / `appendFileSync` / `open(path, "a")`），所以 rename
// 之后下一次写入自然落到新文件——轮转因此交给运行时一处负责，**任何写入方都不用改**。更重要的是不改 PTY host
// 代码：host-process 依赖闭包里的任何改动都会改变 build identity，触发 host 换代。
//
// 这些文件没有一份被程序当作状态读回（恢复预算的真相源是单独的 `.json`，history 只追加作审计），
// 所以轮转不改变任何决策。

import { readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

import {
	describeRetainedFileSegmentWindow,
	enforceRetainedFileSegmentRetentionPolicy,
	type RetainedFileSegmentRetentionPolicy,
	type RetainedFileSegmentWindow,
} from "./retained-append-only-file-segments";

export interface ExternallyAppendedDiagnosticLogFamily {
	/** 保留报告里显示的名字。 */
	readonly label: string;
	readonly directoryPath: string;
	/** 识别活动文件名（写入方追加的那个文件）。 */
	readonly isActiveFileName: (fileName: string) => boolean;
	readonly rotateWhenActiveFileExceedsBytes: number;
	/** 只作用于轮转出来的文件；活动文件永不删除。 */
	readonly retentionPolicy: RetainedFileSegmentRetentionPolicy;
}

const ROTATED_FILE_INFIX = ".rotated-";
// 轮转时刻戳：`2026-11-28T13-26-27-139Z`，定长 24 个字符。
const ROTATED_FILE_STAMP_LENGTH = 24;
const ROTATED_FILE_STAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/u;

function splitFileNameExtension(fileName: string): { stem: string; extension: string } {
	const dotIndex = fileName.lastIndexOf(".");
	return dotIndex <= 0
		? { stem: fileName, extension: "" }
		: { stem: fileName.slice(0, dotIndex), extension: fileName.slice(dotIndex) };
}

// `p3484-agent-session-pty-host.log` → `p3484-agent-session-pty-host.rotated-2026-11-28T13-26-27-139Z.log`
export function buildRotatedDiagnosticLogFileName(activeFileName: string, rotatedAtEpochMs: number): string {
	const { stem, extension } = splitFileNameExtension(activeFileName);
	const stamp = new Date(rotatedAtEpochMs).toISOString().replace(/:/gu, "-").replace(".", "-");
	return `${stem}${ROTATED_FILE_INFIX}${stamp}${extension}`;
}

/** 是轮转文件则返回它原本的活动文件名，否则返回 null。 */
export function parseRotatedDiagnosticLogActiveFileName(fileName: string): string | null {
	const infixIndex = fileName.lastIndexOf(ROTATED_FILE_INFIX);
	if (infixIndex <= 0) return null;
	const stem = fileName.slice(0, infixIndex);
	const rest = fileName.slice(infixIndex + ROTATED_FILE_INFIX.length);
	const stamp = rest.slice(0, ROTATED_FILE_STAMP_LENGTH);
	const extension = rest.slice(ROTATED_FILE_STAMP_LENGTH);
	if (!ROTATED_FILE_STAMP_PATTERN.test(stamp)) return null;
	if (extension !== "" && !/^\.[a-z0-9]+$/u.test(extension)) return null;
	return `${stem}${extension}`;
}

function isRotatedFileOfFamily(family: ExternallyAppendedDiagnosticLogFamily, fileName: string): boolean {
	const activeFileName = parseRotatedDiagnosticLogActiveFileName(fileName);
	return activeFileName !== null && family.isActiveFileName(activeFileName);
}

export interface ExternallyAppendedDiagnosticLogRotationResult {
	readonly rotatedFilePaths: readonly string[];
	readonly deletedFilePaths: readonly string[];
}

export async function rotateAndRetainExternallyAppendedDiagnosticLogFamily(
	family: ExternallyAppendedDiagnosticLogFamily,
	nowEpochMs: number,
): Promise<ExternallyAppendedDiagnosticLogRotationResult> {
	const rotatedFilePaths: string[] = [];
	let fileNames: string[];
	try {
		fileNames = await readdir(family.directoryPath);
	} catch {
		return { rotatedFilePaths, deletedFilePaths: [] };
	}
	for (const fileName of fileNames) {
		if (!family.isActiveFileName(fileName)) continue;
		const activeFilePath = join(family.directoryPath, fileName);
		try {
			const { size } = await stat(activeFilePath);
			if (size <= family.rotateWhenActiveFileExceedsBytes) continue;
			const rotatedFilePath = join(family.directoryPath, buildRotatedDiagnosticLogFileName(fileName, nowEpochMs));
			await rename(activeFilePath, rotatedFilePath);
			rotatedFilePaths.push(rotatedFilePath);
		} catch {
			// 列目录之后文件消失、或 rename 被拒：这一轮不轮转，下一轮再看。
		}
	}
	const { deletedFilePaths } = await enforceRetainedFileSegmentRetentionPolicy({
		directoryPath: family.directoryPath,
		isSegmentFileName: (fileName) => isRotatedFileOfFamily(family, fileName),
		policy: family.retentionPolicy,
		nowEpochMs,
		diagnosticLabel: `externally-appended-diagnostic-log:${family.label}`,
	});
	return { rotatedFilePaths, deletedFilePaths };
}

export async function describeExternallyAppendedDiagnosticLogFamilyWindow(
	family: ExternallyAppendedDiagnosticLogFamily,
	nowEpochMs?: number,
): Promise<RetainedFileSegmentWindow> {
	// 报告把活动文件与轮转文件合在一起：这才是此刻实际可读的窗口。
	return await describeRetainedFileSegmentWindow(
		family.directoryPath,
		(fileName) => family.isActiveFileName(fileName) || isRotatedFileOfFamily(family, fileName),
		nowEpochMs,
	);
}

const MEBIBYTE = 1024 * 1024;

// 这些日志量小而价值高（例如 hook 投递失败是丢投的唯一持久证据），下限给得长：超过 16 MiB 才轮转，
// 轮转出来的文件至少保留 90 天，超过硬上限才越过下限。
const LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_RETENTION_POLICY: RetainedFileSegmentRetentionPolicy = {
	minRetainDays: 90,
	maxTotalBytes: 64 * MEBIBYTE,
	hardCapBytes: 512 * MEBIBYTE,
};
const LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_ROTATION_THRESHOLD_BYTES = 16 * MEBIBYTE;

export function listExternallyAppendedDiagnosticLogFamilies(
	runtimeHomeDirectoryPath: string,
): ExternallyAppendedDiagnosticLogFamily[] {
	const ptyHostDirectoryPath = join(runtimeHomeDirectoryPath, "agent-session-pty-host");
	return [
		{
			label: "agent-session-pty-host-log",
			directoryPath: join(ptyHostDirectoryPath, "logs"),
			// host 自己的 JSONL 日志，以及 host 外层启动进程的原始 stderr。
			isActiveFileName: (fileName) =>
				/^p[a-z0-9]+-agent-session-pty-host(?:-launcher-stderr)?\.log$/u.test(fileName),
			rotateWhenActiveFileExceedsBytes: LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_ROTATION_THRESHOLD_BYTES,
			retentionPolicy: LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_RETENTION_POLICY,
		},
		{
			label: "agent-session-pty-host-recovery-history",
			directoryPath: ptyHostDirectoryPath,
			isActiveFileName: (fileName) => /^p[a-z0-9]+-[a-z0-9-]+-history\.jsonl$/u.test(fileName),
			rotateWhenActiveFileExceedsBytes: LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_ROTATION_THRESHOLD_BYTES,
			retentionPolicy: LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_RETENTION_POLICY,
		},
		{
			label: "agent-hook-delivery-failures",
			directoryPath: join(runtimeHomeDirectoryPath, "agent-hook-delivery-failures"),
			isActiveFileName: (fileName) => fileName === "agent-hook-delivery-failures.log",
			rotateWhenActiveFileExceedsBytes: LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_ROTATION_THRESHOLD_BYTES,
			// 丢投没有别的证据：下限一年。
			retentionPolicy: { ...LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_RETENTION_POLICY, minRetainDays: 365 },
		},
		{
			label: "task-session-start-diagnostics",
			directoryPath: join(runtimeHomeDirectoryPath, "task-session-start-diagnostics"),
			isActiveFileName: (fileName) => fileName === "task-session-start-diagnostics.log",
			rotateWhenActiveFileExceedsBytes: LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_ROTATION_THRESHOLD_BYTES,
			retentionPolicy: LOW_VOLUME_HIGH_VALUE_DIAGNOSTIC_LOG_RETENTION_POLICY,
		},
	];
}

const EXTERNALLY_APPENDED_DIAGNOSTIC_LOG_ROTATION_INTERVAL_MS = 6 * 60 * 60 * 1000;

// 运行时启动时执行一次，之后每 6h 一次。永不抛错；某一轮失败只是等下一轮。
export function startExternallyAppendedDiagnosticLogRotation(input: {
	runtimeHomeDirectoryPath: string;
	nowEpochMs?: () => number;
}): () => void {
	const nowEpochMs = input.nowEpochMs ?? Date.now;
	let running = false;
	const runOnce = async () => {
		if (running) return;
		running = true;
		try {
			for (const family of listExternallyAppendedDiagnosticLogFamilies(input.runtimeHomeDirectoryPath)) {
				try {
					await rotateAndRetainExternallyAppendedDiagnosticLogFamily(family, nowEpochMs());
				} catch {
					// 一个日志族失败不影响其他族。
				}
			}
		} finally {
			running = false;
		}
	};
	void runOnce();
	const timer = setInterval(() => {
		void runOnce();
	}, EXTERNALLY_APPENDED_DIAGNOSTIC_LOG_ROTATION_INTERVAL_MS);
	timer.unref();
	return () => clearInterval(timer);
}
