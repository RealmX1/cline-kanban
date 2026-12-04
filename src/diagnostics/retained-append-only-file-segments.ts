// L1 诊断留存的唯一原语：一个目录装一组「只追加、从不 rename」的分段文件，按策略整段删除最旧的。
//
// 为什么不沿用 rename 链式轮转（`<channel>.jsonl` → `.1` → `.2` …）：同一台机器上多个进程（3484 与
// 3485 两个运行时、Codex 控制宿主、`kanban` CLI）会写同一组文件，而 rename 链依赖「进程内缓存的
// 活动文件大小」。某个进程轮转后，别的进程缓存的尺寸已经过时，它会提前再轮转一次，把一个很小的分片
// 推进链里，同时挤掉一档旧分片——实际保留窗口被悄悄压缩，事后也看不出来。分段文件只追加、不改名，
// 竞态从根上消失：多个写入方最坏只是让某一段比阈值稍大一点，一行也不会丢。
//
// 保留策略是「最少天数下限 + 软预算 + 硬上限」三档，而不是单纯的字节上限：单纯按字节轮转时，
// 保留窗口随流量浮动（高频通道只剩几天），出事时最需要的「上周那次」往往已经被挤掉。下限保证排查
// 窗口可预期；只有总量突破硬上限才越过下限，并如实上报 `retentionFloorBreached`。
//
// 契约：本模块只负责「选哪个文件写」「删哪些旧段」「报告保留窗口」，不负责序列化，也不吞错——
// 调用方各自决定失败时是静默（诊断写入绝不能影响业务路径）还是计数。

import { readdirSync, statSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

export interface RetainedFileSegmentRetentionPolicy {
	/** 最后一次写入落在这么多天以内的分段，不会因 `maxTotalBytes` 被删。 */
	readonly minRetainDays: number;
	/** 软预算：总字节超出时从最旧的分段删起，但不越过 `minRetainDays` 下限。`null` 表示不设。 */
	readonly maxTotalBytes: number | null;
	/** 硬上限：总字节仍超出时突破下限继续删（最旧先删，正在写的分段除外）。`null` 表示不设。 */
	readonly hardCapBytes: number | null;
}

export interface RetainedFileSegmentEntry {
	readonly fileName: string;
	readonly filePath: string;
	readonly byteSize: number;
	readonly modifiedAtEpochMs: number;
	/** 文件系统给出的创建时刻；拿不到（部分文件系统返回 0）时退回修改时刻。 */
	readonly createdAtEpochMs: number;
}

export interface RetainedFileSegmentWindow {
	readonly directoryPath: string;
	readonly segmentFileCount: number;
	readonly totalBytes: number;
	readonly oldestSegmentCreatedAtEpochMs: number | null;
	readonly newestSegmentModifiedAtEpochMs: number | null;
	/** 保留窗口内的日均字节：总字节 ÷ 窗口跨度（不足一天按一天算）。窗口为空时为 null。 */
	readonly averageBytesPerRetainedDay: number | null;
	/**
	 * 近 24 小时增量的上界：最后写入落在 24 小时内的分段的总字节（跨越 24 小时边界的分段整段计入）。
	 * 调用方没有给出当前时刻时为 null。
	 */
	readonly bytesInSegmentsModifiedWithinLast24Hours: number | null;
}

export interface RetainedFileSegmentRetentionEnforcementResult {
	readonly deletedFilePaths: readonly string[];
	readonly retainedTotalBytesAfterEnforcement: number;
	/** 为了守住硬上限，删掉了仍处于 `minRetainDays` 下限之内的分段。 */
	readonly retentionFloorBreached: boolean;
}

function toRetainedFileSegmentEntry(
	directoryPath: string,
	fileName: string,
	fileStats: { size: number; mtimeMs: number; birthtimeMs: number; isFile: () => boolean },
): RetainedFileSegmentEntry | null {
	if (!fileStats.isFile()) return null;
	return {
		fileName,
		filePath: join(directoryPath, fileName),
		byteSize: fileStats.size,
		modifiedAtEpochMs: fileStats.mtimeMs,
		createdAtEpochMs: fileStats.birthtimeMs > 0 ? fileStats.birthtimeMs : fileStats.mtimeMs,
	};
}

// 按「最后写入」从旧到新排序；同一时刻按文件名，保证删除顺序确定。
function sortRetainedFileSegmentsOldestFirst(entries: RetainedFileSegmentEntry[]): RetainedFileSegmentEntry[] {
	return entries.sort(
		(left, right) => left.modifiedAtEpochMs - right.modifiedAtEpochMs || left.fileName.localeCompare(right.fileName),
	);
}

export async function listRetainedFileSegments(
	directoryPath: string,
	isSegmentFileName: (fileName: string) => boolean,
): Promise<RetainedFileSegmentEntry[]> {
	let fileNames: string[];
	try {
		fileNames = await readdir(directoryPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const entries: RetainedFileSegmentEntry[] = [];
	for (const fileName of fileNames) {
		if (!isSegmentFileName(fileName)) continue;
		try {
			const entry = toRetainedFileSegmentEntry(directoryPath, fileName, await stat(join(directoryPath, fileName)));
			if (entry) entries.push(entry);
		} catch (error) {
			// 列目录与 stat 之间被别的进程删掉（它也在执行保留策略）属正常，跳过即可。
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return sortRetainedFileSegmentsOldestFirst(entries);
}

export function listRetainedFileSegmentsSync(
	directoryPath: string,
	isSegmentFileName: (fileName: string) => boolean,
): RetainedFileSegmentEntry[] {
	let fileNames: string[];
	try {
		fileNames = readdirSync(directoryPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const entries: RetainedFileSegmentEntry[] = [];
	for (const fileName of fileNames) {
		if (!isSegmentFileName(fileName)) continue;
		try {
			const entry = toRetainedFileSegmentEntry(directoryPath, fileName, statSync(join(directoryPath, fileName)));
			if (entry) entries.push(entry);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return sortRetainedFileSegmentsOldestFirst(entries);
}

export function describeRetainedFileSegmentWindowFromEntries(
	directoryPath: string,
	entries: readonly RetainedFileSegmentEntry[],
	nowEpochMs?: number,
): RetainedFileSegmentWindow {
	const bytesInSegmentsModifiedWithinLast24Hours =
		nowEpochMs === undefined
			? null
			: entries
					.filter((entry) => entry.modifiedAtEpochMs >= nowEpochMs - MILLISECONDS_PER_DAY)
					.reduce((total, entry) => total + entry.byteSize, 0);
	if (entries.length === 0) {
		return {
			directoryPath,
			segmentFileCount: 0,
			totalBytes: 0,
			oldestSegmentCreatedAtEpochMs: null,
			newestSegmentModifiedAtEpochMs: null,
			averageBytesPerRetainedDay: null,
			bytesInSegmentsModifiedWithinLast24Hours,
		};
	}
	let totalBytes = 0;
	let oldestCreatedAt = Number.POSITIVE_INFINITY;
	let newestModifiedAt = Number.NEGATIVE_INFINITY;
	for (const entry of entries) {
		totalBytes += entry.byteSize;
		oldestCreatedAt = Math.min(oldestCreatedAt, entry.createdAtEpochMs, entry.modifiedAtEpochMs);
		newestModifiedAt = Math.max(newestModifiedAt, entry.modifiedAtEpochMs);
	}
	const retainedDays = Math.max(1, (newestModifiedAt - oldestCreatedAt) / MILLISECONDS_PER_DAY);
	return {
		directoryPath,
		segmentFileCount: entries.length,
		totalBytes,
		oldestSegmentCreatedAtEpochMs: oldestCreatedAt,
		newestSegmentModifiedAtEpochMs: newestModifiedAt,
		averageBytesPerRetainedDay: Math.round(totalBytes / retainedDays),
		bytesInSegmentsModifiedWithinLast24Hours,
	};
}

export async function describeRetainedFileSegmentWindow(
	directoryPath: string,
	isSegmentFileName: (fileName: string) => boolean,
	nowEpochMs?: number,
): Promise<RetainedFileSegmentWindow> {
	return describeRetainedFileSegmentWindowFromEntries(
		directoryPath,
		await listRetainedFileSegments(directoryPath, isSegmentFileName),
		nowEpochMs,
	);
}

// 为守住硬上限而删掉了下限之内的分段：这意味着某一类日志的流量已经超出设计预期，排查窗口比承诺的短。
// 按来源计数（进程内，供运行时诊断计数 procedure 读取），并留 stderr（由运行时 stderr 镜像落盘）：
// 每个来源第一次与之后每 100 次各一行。
const retentionFloorBreachCountByLabel = new Map<string, number>();

export function reportRetainedFileSegmentRetentionFloorBreach(label: string, details: Record<string, unknown>): void {
	const breachCount = (retentionFloorBreachCountByLabel.get(label) ?? 0) + 1;
	retentionFloorBreachCountByLabel.set(label, breachCount);
	if (breachCount !== 1 && breachCount % 100 !== 0) return;
	try {
		process.stderr.write(
			`[warn] [diagnostic-retention] retention_floor_breached label=${label} breachCountThisProcess=${breachCount} ${JSON.stringify(details)}\n`,
		);
	} catch {
		// 连 stderr 都写不了时只能放弃。
	}
}

export function getRetainedFileSegmentRetentionFloorBreachCountsForThisProcess(): ReadonlyMap<string, number> {
	return retentionFloorBreachCountByLabel;
}

// 纯函数：给定按旧到新排好的分段，决定删哪些。单独导出，便于不碰磁盘地测三档策略。
export function selectRetainedFileSegmentsToDelete(input: {
	entriesOldestFirst: readonly RetainedFileSegmentEntry[];
	policy: RetainedFileSegmentRetentionPolicy;
	nowEpochMs: number;
	protectedFilePaths: ReadonlySet<string>;
}): { filePathsToDelete: string[]; retainedTotalBytes: number; retentionFloorBreached: boolean } {
	const { entriesOldestFirst, policy, nowEpochMs, protectedFilePaths } = input;
	let retainedTotalBytes = entriesOldestFirst.reduce((total, entry) => total + entry.byteSize, 0);
	const floorEpochMs = nowEpochMs - policy.minRetainDays * MILLISECONDS_PER_DAY;
	const filePathsToDelete: string[] = [];
	const deleted = new Set<string>();
	let retentionFloorBreached = false;

	if (policy.maxTotalBytes !== null) {
		for (const entry of entriesOldestFirst) {
			if (retainedTotalBytes <= policy.maxTotalBytes) break;
			if (protectedFilePaths.has(entry.filePath)) continue;
			// 排序按最后写入时刻，故遇到第一个仍在下限之内的分段，之后的都更新，软预算到此为止。
			if (entry.modifiedAtEpochMs >= floorEpochMs) break;
			filePathsToDelete.push(entry.filePath);
			deleted.add(entry.filePath);
			retainedTotalBytes -= entry.byteSize;
		}
	}
	if (policy.hardCapBytes !== null && retainedTotalBytes > policy.hardCapBytes) {
		for (const entry of entriesOldestFirst) {
			if (retainedTotalBytes <= policy.hardCapBytes) break;
			if (deleted.has(entry.filePath) || protectedFilePaths.has(entry.filePath)) continue;
			if (entry.modifiedAtEpochMs >= floorEpochMs) retentionFloorBreached = true;
			filePathsToDelete.push(entry.filePath);
			deleted.add(entry.filePath);
			retainedTotalBytes -= entry.byteSize;
		}
	}
	return { filePathsToDelete, retainedTotalBytes, retentionFloorBreached };
}

export async function enforceRetainedFileSegmentRetentionPolicy(input: {
	directoryPath: string;
	isSegmentFileName: (fileName: string) => boolean;
	policy: RetainedFileSegmentRetentionPolicy;
	nowEpochMs: number;
	/** 正在写的分段：无论预算如何都不删。 */
	protectedFilePaths?: ReadonlySet<string>;
	/** 下限被突破时用于计数与 stderr 的来源名；缺省为目录路径。 */
	diagnosticLabel?: string;
}): Promise<RetainedFileSegmentRetentionEnforcementResult> {
	const entriesOldestFirst = await listRetainedFileSegments(input.directoryPath, input.isSegmentFileName);
	const selection = selectRetainedFileSegmentsToDelete({
		entriesOldestFirst,
		policy: input.policy,
		nowEpochMs: input.nowEpochMs,
		protectedFilePaths: input.protectedFilePaths ?? new Set(),
	});
	const deletedFilePaths: string[] = [];
	for (const filePath of selection.filePathsToDelete) {
		// force：别的进程可能已先一步删掉同一段。
		await rm(filePath, { force: true });
		deletedFilePaths.push(filePath);
	}
	if (selection.retentionFloorBreached) {
		reportRetainedFileSegmentRetentionFloorBreach(input.diagnosticLabel ?? input.directoryPath, {
			directoryPath: input.directoryPath,
			deletedFileCount: deletedFilePaths.length,
			retainedTotalBytes: selection.retainedTotalBytes,
			policy: input.policy,
		});
	}
	return {
		deletedFilePaths,
		retainedTotalBytesAfterEnforcement: selection.retainedTotalBytes,
		retentionFloorBreached: selection.retentionFloorBreached,
	};
}

// ---- 按 UTC 日命名的分段（多写入方共写同一通道时使用）----
//
// 文件名：`<YYYY-MM-DD><扩展名>` 为当天第一段，`<YYYY-MM-DD>.<N><扩展名>`（N ≥ 2）为当天后续段。
// 文件名里的日期只用于「选哪个文件写」与读取排序；保留策略看文件的实际写入时刻。

const UTC_DAY_STAMP_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

export function formatUtcDayStamp(epochMs: number): string {
	return new Date(epochMs).toISOString().slice(0, 10);
}

export function buildDailySegmentFileName(dayStamp: string, ordinal: number, extension: string): string {
	return ordinal <= 1 ? `${dayStamp}${extension}` : `${dayStamp}.${ordinal}${extension}`;
}

export function parseDailySegmentFileName(
	fileName: string,
	extension: string,
): { dayStamp: string; ordinal: number } | null {
	if (!fileName.endsWith(extension)) return null;
	const stem = fileName.slice(0, fileName.length - extension.length);
	const [dayStamp, ordinalText, ...rest] = stem.split(".");
	if (!dayStamp || rest.length > 0 || !UTC_DAY_STAMP_PATTERN.test(dayStamp)) return null;
	if (ordinalText === undefined) return { dayStamp, ordinal: 1 };
	if (!/^[2-9]\d*$|^[1-9]\d+$/u.test(ordinalText)) return null;
	return { dayStamp, ordinal: Number(ordinalText) };
}

export function compareDailySegmentFileNamesOldestFirst(left: string, right: string, extension: string): number {
	const leftParsed = parseDailySegmentFileName(left, extension);
	const rightParsed = parseDailySegmentFileName(right, extension);
	if (!leftParsed || !rightParsed) return left.localeCompare(right);
	return leftParsed.dayStamp.localeCompare(rightParsed.dayStamp) || leftParsed.ordinal - rightParsed.ordinal;
}

export function listDailySegmentFileNamesOldestFirst(fileNames: readonly string[], extension: string): string[] {
	return fileNames
		.filter((fileName) => parseDailySegmentFileName(fileName, extension) !== null)
		.sort((left, right) => compareDailySegmentFileNamesOldestFirst(left, right, extension));
}

/** 当天已有的最大段序号；当天还没有分段时返回 1（即将写第一段）。 */
export function resolveHighestExistingDailySegmentOrdinal(
	fileNames: readonly string[],
	dayStamp: string,
	extension: string,
): number {
	let highest = 1;
	for (const fileName of fileNames) {
		const parsed = parseDailySegmentFileName(fileName, extension);
		if (parsed && parsed.dayStamp === dayStamp) highest = Math.max(highest, parsed.ordinal);
	}
	return highest;
}
