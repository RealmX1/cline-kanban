import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";

const executeFileAsync = promisify(execFile);

export const SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES = 64 * 1024;
export const RACY_CLEAN_WINDOW_MS = 2_000;
export const DEFAULT_PRESERVED_VERIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const STREAM_COPY_CHUNK_SIZE_BYTES = 256 * 1024;
export const TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME = ".target-verified-backup-baselines";
const MAX_RECENT_TARGET_BASELINES = 5;

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const bigintStringSchema = z.string().regex(/^-?\d+$/u);

export function compareDeterministicCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

export const runtimeStateStatSnapshotSchema = z.strictObject({
	dev: bigintStringSchema,
	ino: bigintStringSchema,
	size: z.number().int().nonnegative(),
	mtimeNs: bigintStringSchema,
	ctimeNs: bigintStringSchema,
	mode: z.number().int().nonnegative(),
});
export type RuntimeStateStatSnapshot = z.infer<typeof runtimeStateStatSnapshotSchema>;

export const runtimeStateFileManifestEntrySchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("file"),
		relativePath: z.string(),
		sourceStat: runtimeStateStatSnapshotSchema,
		sourceSha256: digestSchema,
		preservedRelativePath: z.string(),
		preservedStat: runtimeStateStatSnapshotSchema,
		preservedSha256: digestSchema,
		verifiedAtEpochMs: z.number().finite(),
	}),
	z.strictObject({
		kind: z.literal("symlink"),
		relativePath: z.string(),
		symlinkTarget: z.string(),
		preservedRelativePath: z.string(),
		preservedSha256: digestSchema,
		verifiedAtEpochMs: z.number().finite(),
	}),
	z.strictObject({
		kind: z.literal("sqlite"),
		relativePath: z.string(),
		sourceStat: runtimeStateStatSnapshotSchema,
		walStat: runtimeStateStatSnapshotSchema.nullable(),
		sourceSha256: digestSchema.nullable(),
		walSha256: digestSchema.nullable(),
		concurrentlyMutatedDuringCapture: z.boolean().optional(),
		preservedRelativePath: z.string(),
		preservedStat: runtimeStateStatSnapshotSchema,
		preservedSha256: digestSchema,
		verifiedAtEpochMs: z.number().finite(),
	}),
	z.strictObject({
		kind: z.literal("workspace_snapshot_file"),
		relativePath: z.string(),
		mode: z.number().int().nonnegative(),
		sourceSha256: digestSchema,
		preservedRelativePath: z.string(),
		preservedStat: runtimeStateStatSnapshotSchema,
		preservedSha256: digestSchema,
		verifiedAtEpochMs: z.number().finite(),
	}),
]);
export type RuntimeStateFileManifestEntry = z.infer<typeof runtimeStateFileManifestEntrySchema>;

export const runtimeStateBackupCheckpointManifestV2Schema = z.object({
	manifestVersion: z.literal(2),
	source: z.string(),
	destination: z.string(),
	sourceFingerprint: digestSchema.nullable().optional(),
	sourceFingerprintBeforeCapture: digestSchema.optional(),
	sourceFingerprintAfterCapture: digestSchema.optional(),
	concurrentSourceChangesObserved: z.boolean().optional(),
	preservedFingerprint: digestSchema,
	reusedFromExecutionDirectory: z.string().optional(),
	workspaceSnapshotKind: z.enum(["uninitialized", "legacy", "journal", "projection"]).optional(),
	capturedAtEpochMs: z.number().finite(),
	copiedAtEpochMs: z.number().finite().optional(),
	directoryModes: z.record(z.string(), z.number().int().nonnegative()),
	fileManifest: z.array(runtimeStateFileManifestEntrySchema),
});
export type RuntimeStateBackupCheckpointManifestV2 = z.infer<typeof runtimeStateBackupCheckpointManifestV2Schema>;

const targetVerifiedBackupBaselineEntrySchema = z.strictObject({
	executionId: z.string().min(1),
	executionDirectory: z.string().min(1),
	referencedBackupOwnerDirectories: z.array(z.string().min(1)),
	recordedAtEpochMs: z.number().finite(),
});
export type TargetVerifiedBackupBaselineEntry = z.infer<typeof targetVerifiedBackupBaselineEntrySchema>;

export const targetVerifiedBackupBaselineSchema = z.strictObject({
	schemaVersion: z.literal(1),
	runtimeHomeDirectoryPath: z.string().min(1),
	runtimeHost: z.string().min(1),
	runtimePort: z.number().int().positive(),
	executionId: z.string().min(1),
	executionDirectory: z.string().min(1),
	referencedBackupOwnerDirectories: z.array(z.string().min(1)),
	recordedAtEpochMs: z.number().finite(),
	recentBaselines: z.array(targetVerifiedBackupBaselineEntrySchema).optional(),
});
export type TargetVerifiedBackupBaseline = z.infer<typeof targetVerifiedBackupBaselineSchema>;

export interface TargetBackupBaselineScope {
	runtimeHomeDirectoryPath: string;
	runtimeHost: string;
	runtimePort: number;
}

function sha256Hex(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

export function normalizeManifestRelativePath(relativePath: string): string {
	if (!relativePath || relativePath === ".") return "";
	return relativePath.split(sep).join("/");
}

export function joinManifestRelativePath(rootPath: string, relativePath: string): string {
	if (!relativePath) return rootPath;
	return join(rootPath, ...relativePath.split("/"));
}

export function toStatSnapshot(stats: BigIntStats): RuntimeStateStatSnapshot {
	return {
		dev: stats.dev.toString(),
		ino: stats.ino.toString(),
		size: Number(stats.size),
		mtimeNs: stats.mtimeNs.toString(),
		ctimeNs: stats.ctimeNs.toString(),
		mode: Number(stats.mode & 0o7777n),
	};
}

export async function readStatSnapshot(
	path: string,
): Promise<{ stats: BigIntStats; snapshot: RuntimeStateStatSnapshot }> {
	const stats = await lstat(path, { bigint: true });
	return { stats, snapshot: toStatSnapshot(stats) };
}

export function statSnapshotsEqual(left: RuntimeStateStatSnapshot, right: RuntimeStateStatSnapshot): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs &&
		left.mode === right.mode
	);
}

export function isStatWithinRacyWindow(
	stat: RuntimeStateStatSnapshot,
	referenceEpochMs: number,
	windowMs = RACY_CLEAN_WINDOW_MS,
): boolean {
	const referenceNs = BigInt(Math.floor(referenceEpochMs)) * 1_000_000n;
	const windowNs = BigInt(Math.max(0, Math.floor(windowMs))) * 1_000_000n;
	const cutoffNs = referenceNs - windowNs;
	return BigInt(stat.mtimeNs) > cutoffNs || BigInt(stat.ctimeNs) > cutoffNs;
}

export function hasSubMillisecondTimestampPrecision(stat: RuntimeStateStatSnapshot): boolean {
	return BigInt(stat.mtimeNs) % 1_000_000n !== 0n || BigInt(stat.ctimeNs) % 1_000_000n !== 0n;
}

export function canTrustSourceMetadataWithoutHash(
	currentStat: RuntimeStateStatSnapshot,
	previousStat: RuntimeStateStatSnapshot,
	previousCapturedAtEpochMs: number,
	nowEpochMs: number,
): boolean {
	if (currentStat.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES) return false;
	if (!statSnapshotsEqual(currentStat, previousStat)) return false;
	if (isStatWithinRacyWindow(currentStat, previousCapturedAtEpochMs)) return false;
	if (isStatWithinRacyWindow(currentStat, nowEpochMs)) return false;
	return true;
}

export function canTrustPreservedMetadataWithoutHash(
	currentStat: RuntimeStateStatSnapshot,
	previousEntry: { preservedStat: RuntimeStateStatSnapshot; verifiedAtEpochMs: number },
	nowEpochMs: number,
	maxVerifyAgeMs = DEFAULT_PRESERVED_VERIFICATION_TTL_MS,
): boolean {
	if (currentStat.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES) return false;
	if (!statSnapshotsEqual(currentStat, previousEntry.preservedStat)) return false;
	if (nowEpochMs < previousEntry.verifiedAtEpochMs) return false;
	if (nowEpochMs - previousEntry.verifiedAtEpochMs > maxVerifyAgeMs) return false;
	if (isStatWithinRacyWindow(currentStat, nowEpochMs)) return false;
	return true;
}

export async function fsyncPath(path: string): Promise<void> {
	const handle = await open(path, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export interface StreamProgressHooks {
	assertNotRevoked?: () => void;
	onBytesHashed?: (bytes: number) => void;
	onBytesCopied?: (bytes: number) => void;
	reportProgress?: () => void;
}

export async function hashRegularFileStream(
	path: string,
	hooks: StreamProgressHooks = {},
): Promise<{ sha256: string; bytesRead: number; statSnapshot: RuntimeStateStatSnapshot }> {
	hooks.assertNotRevoked?.();
	const hash = createHash("sha256");
	let totalBytes = 0;
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const fdStats = await handle.stat({ bigint: true });
		if (!fdStats.isFile()) {
			throw Object.assign(new Error(`仅支持对普通文件计算流式摘要：${path}`), { path });
		}
		const buffer = Buffer.allocUnsafe(STREAM_COPY_CHUNK_SIZE_BYTES);
		while (true) {
			hooks.assertNotRevoked?.();
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			hash.update(buffer.subarray(0, bytesRead));
			totalBytes += bytesRead;
			hooks.onBytesHashed?.(bytesRead);
			hooks.reportProgress?.();
		}
		return {
			sha256: hash.digest("hex"),
			bytesRead: totalBytes,
			statSnapshot: toStatSnapshot(fdStats),
		};
	} finally {
		await handle.close();
	}
}

function createSourceChangedDuringCaptureError(source: string, destination?: string): Error {
	return Object.assign(new Error("运行时文件副本与源内容不一致，等待逐项重验"), {
		code: "SOURCE_CONTENT_CHANGED_DURING_CAPTURE",
		path: source,
		...(destination ? { dest: destination } : {}),
	});
}

export async function copyAndHashOrdinaryFileSinglePass(
	input: {
		source: string;
		destination: string;
		nowEpochMs?: () => number;
	} & StreamProgressHooks,
): Promise<{
	sourceStat: RuntimeStateStatSnapshot;
	preservedStat: RuntimeStateStatSnapshot;
	sha256: string;
	bytesCopied: number;
	racyRehashedBytes: number;
}> {
	const { source, destination } = input;
	const readWallClockMs = input.nowEpochMs ?? Date.now;
	input.assertNotRevoked?.();
	// 必须在打开与读取源文件前记录墙钟，防止粗时钟文件系统上的慢拷贝在结束时滚出 2s racy 窗口而漏掉同刻度等长覆写。
	const copyStartedWallClockMs = readWallClockMs();
	const { stats: beforeStats, snapshot: beforeStat } = await readStatSnapshot(source);
	if (!beforeStats.isFile()) {
		throw new Error(`运行时状态包含无法按普通文件复制的类型：${source}`);
	}
	await mkdir(dirname(destination), { recursive: true });
	const hash = createHash("sha256");
	let totalBytes = 0;
	let racyRehashedBytes = 0;
	const sourceHandle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const openedStats = await sourceHandle.stat({ bigint: true });
		if (!openedStats.isFile() || openedStats.dev !== beforeStats.dev || openedStats.ino !== beforeStats.ino) {
			throw createSourceChangedDuringCaptureError(source, destination);
		}
		const destinationHandle = await open(destination, "wx", 0o600);
		try {
			const buffer = Buffer.allocUnsafe(STREAM_COPY_CHUNK_SIZE_BYTES);
			while (true) {
				input.assertNotRevoked?.();
				const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, null);
				if (bytesRead === 0) break;
				const chunk = buffer.subarray(0, bytesRead);
				hash.update(chunk);
				let offset = 0;
				while (offset < chunk.length) {
					const { bytesWritten } = await destinationHandle.write(chunk, offset, chunk.length - offset);
					offset += bytesWritten;
				}
				totalBytes += bytesRead;
				input.onBytesHashed?.(bytesRead);
				input.onBytesCopied?.(bytesRead);
				input.reportProgress?.();
			}
			await destinationHandle.chmod(beforeStat.mode);
			await destinationHandle.sync();
		} finally {
			await destinationHandle.close();
		}
		const afterFdStat = toStatSnapshot(await sourceHandle.stat({ bigint: true }));
		const afterPathStat = await readStatSnapshot(source).then(
			(result) => result.snapshot,
			(error: unknown) => {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					throw createSourceChangedDuringCaptureError(source, destination);
				}
				throw error;
			},
		);
		if (
			totalBytes !== beforeStat.size ||
			!statSnapshotsEqual(beforeStat, afterFdStat) ||
			!statSnapshotsEqual(beforeStat, afterPathStat)
		) {
			throw createSourceChangedDuringCaptureError(source, destination);
		}
	} finally {
		await sourceHandle.close();
	}
	const sha256 = hash.digest("hex");
	// 小文件或在无亚毫秒时间戳精度的粗时钟文件系统上，只要开始或结束墙钟落入 2s racy 窗口，就追加源端摘要复核以防同长度原地覆写。
	if (
		(isStatWithinRacyWindow(beforeStat, copyStartedWallClockMs) ||
			isStatWithinRacyWindow(beforeStat, readWallClockMs())) &&
		(beforeStat.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES || !hasSubMillisecondTimestampPrecision(beforeStat))
	) {
		const confirmed = await hashRegularFileStream(source, {
			assertNotRevoked: input.assertNotRevoked,
			onBytesHashed: (bytes) => {
				racyRehashedBytes += bytes;
				input.onBytesHashed?.(bytes);
			},
			reportProgress: input.reportProgress,
		}).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw createSourceChangedDuringCaptureError(source, destination);
			}
			throw error;
		});
		if (confirmed.sha256 !== sha256 || !statSnapshotsEqual(confirmed.statSnapshot, beforeStat)) {
			throw createSourceChangedDuringCaptureError(source, destination);
		}
	}
	const { snapshot: preservedStat } = await readStatSnapshot(destination);
	if (preservedStat.size !== totalBytes) {
		throw createSourceChangedDuringCaptureError(source, destination);
	}
	return {
		sourceStat: beforeStat,
		preservedStat,
		sha256,
		bytesCopied: totalBytes,
		racyRehashedBytes,
	};
}

const COW_FALLBACK_ERROR_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL"]);
const darwinApfsDeviceCache = new Map<bigint, boolean>();

export async function isDarwinApfsSameVolume(sourceDev: bigint, destinationParentPath: string): Promise<boolean> {
	if (process.platform !== "darwin") return false;
	const parentStats = await lstat(destinationParentPath, { bigint: true }).catch(() => null);
	if (!parentStats || parentStats.dev !== sourceDev) return false;
	const cached = darwinApfsDeviceCache.get(sourceDev);
	if (cached !== undefined) return cached;
	try {
		const { stdout } = await executeFileAsync("/bin/df", ["-T", "apfs", "--", destinationParentPath], {
			timeout: 5_000,
		});
		const nonEmptyLines = stdout
			.trim()
			.split(/\r?\n/u)
			.filter((line) => line.length > 0);
		const isApfs = nonEmptyLines.length >= 2;
		darwinApfsDeviceCache.set(sourceDev, isApfs);
		return isApfs;
	} catch {
		darwinApfsDeviceCache.set(sourceDev, false);
		return false;
	}
}

export async function cloneVerifiedPreservedFile(input: {
	predecessorFilePath: string;
	destinationPath: string;
	expectedMode: number;
	checkDarwinApfsSameVolume?: (sourceDev: bigint, destinationParentPath: string) => Promise<boolean>;
}): Promise<{ preservedStat: RuntimeStateStatSnapshot; usedCopyOnWrite: boolean }> {
	const { predecessorFilePath, destinationPath, expectedMode } = input;
	const { stats } = await readStatSnapshot(predecessorFilePath);
	if (!stats.isFile()) {
		throw new Error(`前序已核验副本不是普通文件，拒绝克隆：${predecessorFilePath}`);
	}
	const destinationParentPath = dirname(destinationPath);
	await mkdir(destinationParentPath, { recursive: true });
	const existingDestination = await lstat(destinationPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (existingDestination) {
		throw Object.assign(new Error(`目标备份文件已存在，拒绝覆盖：${destinationPath}`), {
			code: "EEXIST",
			path: destinationPath,
		});
	}

	let usedCopyOnWrite = false;
	if (process.platform === "darwin" && Number(stats.size) > SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES) {
		// Node 22 的 libuv 在 macOS 上使用 fcopyfile() 而不调用 APFS clonefile(2)；
		// 但 /bin/cp -c 在跨文件系统或非 APFS 卷上会静默回退成普通复制，因此必须先确认同卷 APFS 再启用。
		const sameApfsVolume = await (input.checkDarwinApfsSameVolume ?? isDarwinApfsSameVolume)(
			stats.dev,
			destinationParentPath,
		);
		if (sameApfsVolume) {
			try {
				await executeFileAsync("/bin/cp", ["-c", "-P", "-p", "--", predecessorFilePath, destinationPath], {
					timeout: 30_000,
				});
				const cloned = await lstat(destinationPath, { bigint: true });
				if (cloned.isFile() && cloned.dev === stats.dev && cloned.size === stats.size && cloned.ino !== stats.ino) {
					usedCopyOnWrite = true;
				} else {
					await rm(destinationPath, { force: true }).catch(() => undefined);
				}
			} catch {
				await rm(destinationPath, { force: true }).catch(() => undefined);
			}
		}
	} else if (process.platform !== "darwin") {
		try {
			await copyFile(
				predecessorFilePath,
				destinationPath,
				constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE,
			);
			usedCopyOnWrite = true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (!COW_FALLBACK_ERROR_CODES.has(code)) throw error;
		}
	}

	if (!usedCopyOnWrite) {
		await copyFile(predecessorFilePath, destinationPath, constants.COPYFILE_EXCL);
	}
	let { snapshot: preservedStat } = await readStatSnapshot(destinationPath);
	if (preservedStat.mode !== expectedMode) {
		await chmod(destinationPath, expectedMode);
		preservedStat = (await readStatSnapshot(destinationPath)).snapshot;
	}
	// 无论是否经过 CoW 克隆（包括 cp -c 在罕见特例下内部回退），落盘前统一文件级 fsync 确保可持久化。
	await fsyncPath(destinationPath);
	preservedStat = (await readStatSnapshot(destinationPath)).snapshot;
	return { preservedStat, usedCopyOnWrite };
}

export async function verifySqliteDatabaseQuickCheckReadOnly(filePath: string): Promise<string | null> {
	const scratchDirectory = await mkdtemp(join(tmpdir(), "kanban-sqlite-verify-"));
	try {
		const isolatedCopy = join(scratchDirectory, "check.sqlite");
		const { stats } = await readStatSnapshot(filePath);
		if (!stats.isFile()) return `目标 SQLite 不是普通文件：${filePath}`;
		await cloneVerifiedPreservedFile({
			predecessorFilePath: filePath,
			destinationPath: isolatedCopy,
			expectedMode: 0o600,
		});
		let database: Database.Database | undefined;
		try {
			database = new Database(isolatedCopy, { readonly: true, fileMustExist: true });
			const outcome = database.pragma("quick_check", { simple: true });
			return outcome === "ok" ? null : `SQLite quick_check 未通过：${String(outcome)}`;
		} catch (error) {
			return `SQLite 打开或一致性检查失败：${String(error)}`;
		} finally {
			database?.close();
		}
	} catch (error) {
		return `准备只读 SQLite 核验副本失败：${String(error)}`;
	} finally {
		await rm(scratchDirectory, { recursive: true, force: true }).catch(() => undefined);
	}
}

export function computeDirectoryFingerprintFromFileManifest(
	fileManifest: readonly RuntimeStateFileManifestEntry[],
	directoryModes: Readonly<Record<string, number>>,
): string {
	const sortedDirectories = Object.entries(directoryModes).sort(([left], [right]) =>
		compareDeterministicCodeUnits(left, right),
	);
	const sortedFiles = [...fileManifest]
		.sort((left, right) => compareDeterministicCodeUnits(left.relativePath, right.relativePath))
		.map((entry) => {
			if (entry.kind === "symlink") {
				return [entry.relativePath, "symlink", entry.symlinkTarget] as const;
			}
			if (entry.kind === "workspace_snapshot_file") {
				return [entry.relativePath, "workspace_snapshot_file", entry.mode, entry.preservedSha256] as const;
			}
			return [entry.relativePath, entry.kind, entry.preservedStat.mode, entry.preservedSha256] as const;
		});
	return sha256Hex(JSON.stringify({ version: 2, directories: sortedDirectories, files: sortedFiles }));
}

export function computeEntrySourceFingerprintFromFileManifest(
	fileManifest: readonly RuntimeStateFileManifestEntry[],
	directoryModes: Readonly<Record<string, number>>,
): string {
	const sortedDirectories = Object.entries(directoryModes).sort(([left], [right]) =>
		compareDeterministicCodeUnits(left, right),
	);
	const sortedFiles = [...fileManifest]
		.sort((left, right) => compareDeterministicCodeUnits(left.relativePath, right.relativePath))
		.map((entry) => {
			if (entry.kind === "symlink") {
				return [entry.relativePath, "symlink", entry.symlinkTarget] as const;
			}
			if (entry.kind === "workspace_snapshot_file") {
				return [entry.relativePath, "workspace_snapshot_file", entry.mode, entry.sourceSha256] as const;
			}
			if (entry.kind === "sqlite") {
				return [
					entry.relativePath,
					"sqlite",
					entry.sourceStat.mode,
					entry.sourceSha256 ?? entry.sourceStat,
					entry.walSha256 ?? entry.walStat,
				] as const;
			}
			return [entry.relativePath, "file", entry.sourceStat.mode, entry.sourceSha256] as const;
		});
	return sha256Hex(JSON.stringify({ version: 2, directories: sortedDirectories, files: sortedFiles }));
}

export function computeManifestPreservedStats(fileManifest: readonly RuntimeStateFileManifestEntry[]): {
	preservedBytes: number;
	preservedFileCount: number;
} {
	let preservedBytes = 0;
	for (const entry of fileManifest) {
		if (entry.kind === "symlink") continue;
		preservedBytes += entry.preservedStat.size;
	}
	return { preservedBytes, preservedFileCount: fileManifest.length };
}

export async function listLocalPreservedRuntimeEntryNames(backupRoot: string): Promise<string[]> {
	const rootStat = await readStatSnapshot(backupRoot).catch(() => null);
	if (!rootStat?.stats.isDirectory()) return [];
	const entryNames: string[] = [];
	const topEntries = (await readdir(backupRoot).catch(() => [])).sort(compareDeterministicCodeUnits);
	for (const topEntry of topEntries) {
		if (topEntry === "workspaces") {
			const workspacesPath = join(backupRoot, "workspaces");
			const wsStat = await readStatSnapshot(workspacesPath).catch(() => null);
			if (wsStat?.stats.isDirectory()) {
				const workspaceEntries = (await readdir(workspacesPath).catch(() => [])).sort(
					compareDeterministicCodeUnits,
				);
				for (const wsEntry of workspaceEntries) {
					entryNames.push(join("workspaces", wsEntry));
				}
			} else {
				entryNames.push(topEntry);
			}
		} else {
			entryNames.push(topEntry);
		}
	}
	return entryNames.sort(compareDeterministicCodeUnits);
}

export function computeCompletedBackupEntryManifestSha256(input: {
	currentEntryBackups: readonly {
		entryName: string;
		destination: string;
		preservedFingerprint: string;
	}[];
	retiredHistoricalCheckpointFilenames: readonly string[];
	retiredHistoricalEntryNames: readonly string[];
}): string {
	const sortedEntries = [...input.currentEntryBackups]
		.sort(
			(left, right) =>
				compareDeterministicCodeUnits(left.entryName, right.entryName) ||
				compareDeterministicCodeUnits(left.destination, right.destination) ||
				compareDeterministicCodeUnits(left.preservedFingerprint, right.preservedFingerprint),
		)
		.map((entry) => [entry.entryName, entry.destination, entry.preservedFingerprint] as const);
	const sortedRetiredCheckpoints = [...new Set(input.retiredHistoricalCheckpointFilenames)].sort(
		compareDeterministicCodeUnits,
	);
	const sortedRetiredEntries = [...new Set(input.retiredHistoricalEntryNames)].sort(compareDeterministicCodeUnits);
	return sha256Hex(
		JSON.stringify({
			version: 1,
			currentEntryBackups: sortedEntries,
			retiredHistoricalCheckpointFilenames: sortedRetiredCheckpoints,
			retiredHistoricalEntryNames: sortedRetiredEntries,
		}),
	);
}

export function isPathEqualOrInside(candidatePath: string, rootPath: string): boolean {
	const normalizedCandidate = resolve(candidatePath);
	const normalizedRoot = resolve(rootPath);
	return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}${sep}`);
}

/**
 * 核验备份副本目标路径严格位于已核验拥有者的 `preserved-runtime-state/` 或
 * `preserved-runtime-state-versions/<sha256(entryName)>/<uuid>/` 之下，且中间路径无符号链接重定向。
 */
export async function resolveVerifiedBackupDestinationWithinOwner(input: {
	canonicalOwnerDirectory: string;
	entryName: string;
	candidateDestination: string;
}): Promise<string | null> {
	const { canonicalOwnerDirectory, entryName, candidateDestination } = input;
	if (basename(candidateDestination) !== basename(entryName)) return null;
	const preservedParent = await realpath(dirname(candidateDestination)).catch(() => null);
	if (!preservedParent) return null;
	const expectedDirectRoot = resolve(join(canonicalOwnerDirectory, "preserved-runtime-state"));
	const expectedDirectParent = resolve(join(expectedDirectRoot, dirname(entryName)));
	const expectedVersionRoot = resolve(
		join(canonicalOwnerDirectory, "preserved-runtime-state-versions", sha256Hex(entryName)),
	);
	const matchesDirect =
		preservedParent === expectedDirectParent && isPathEqualOrInside(preservedParent, expectedDirectRoot);
	const matchesVersion =
		dirname(preservedParent) === expectedVersionRoot && isPathEqualOrInside(preservedParent, expectedVersionRoot);
	if (!matchesDirect && !matchesVersion) return null;
	return join(preservedParent, basename(candidateDestination));
}

export async function isUnaliasedDirectoryPathInsideRoot(
	canonicalRoot: string,
	candidateDirectoryPath: string,
): Promise<boolean> {
	const expected = resolve(candidateDirectoryPath);
	if (!isPathEqualOrInside(expected, canonicalRoot)) return false;
	const real = await realpath(expected).catch(() => null);
	return real === expected;
}

export async function resolveCanonicalPathHandlingMissingTail(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const absolute = resolve(path);
		const parent = dirname(absolute);
		if (parent === absolute) return absolute;
		return join(await resolveCanonicalPathHandlingMissingTail(parent), absolute.slice(parent.length + 1));
	}
}

export async function resolveTargetVerifiedBackupBaselineLocation(
	executionDirectory: string,
	scope: TargetBackupBaselineScope,
): Promise<{
	path: string;
	baselinesDirectory: string;
	canonicalRuntimeHome: string;
	canonicalExecutionDirectory: string;
} | null> {
	const canonicalExecutionDirectory = await resolveCanonicalPathHandlingMissingTail(executionDirectory);
	const canonicalRuntimeHome = await resolveCanonicalPathHandlingMissingTail(scope.runtimeHomeDirectoryPath);
	const parentDirectory = dirname(canonicalExecutionDirectory);
	if (parentDirectory === canonicalExecutionDirectory) return null;
	if (
		isPathEqualOrInside(canonicalExecutionDirectory, canonicalRuntimeHome) ||
		isPathEqualOrInside(parentDirectory, canonicalRuntimeHome)
	) {
		return null;
	}
	const baselinesDirectory = join(parentDirectory, TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME);
	const existingBaselinesStat = await lstat(baselinesDirectory).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		return "unusable" as const;
	});
	if (existingBaselinesStat === "unusable") return null;
	if (existingBaselinesStat && !existingBaselinesStat.isDirectory()) return null;
	const canonicalBaselinesDirectory = await resolveCanonicalPathHandlingMissingTail(baselinesDirectory);
	// 拒绝任何把基线目录重定向到别处（尤其是 runtimeHome 内）的符号链接。
	if (canonicalBaselinesDirectory !== baselinesDirectory) return null;
	if (
		isPathEqualOrInside(canonicalBaselinesDirectory, canonicalRuntimeHome) ||
		isPathEqualOrInside(canonicalRuntimeHome, canonicalBaselinesDirectory)
	) {
		return null;
	}
	const key = sha256Hex(
		JSON.stringify({
			runtimeHomeDirectoryPath: canonicalRuntimeHome,
			runtimeHost: scope.runtimeHost,
			runtimePort: scope.runtimePort,
		}),
	);
	const filePath = join(baselinesDirectory, `${key}.json`);
	const existingFileStat = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		return "unusable" as const;
	});
	if (existingFileStat === "unusable") return null;
	if (existingFileStat && !existingFileStat.isFile()) return null;
	return {
		path: filePath,
		baselinesDirectory,
		canonicalRuntimeHome,
		canonicalExecutionDirectory,
	};
}

export async function readTargetVerifiedBackupBaseline(
	executionDirectory: string,
	scope: TargetBackupBaselineScope,
): Promise<TargetVerifiedBackupBaseline | null> {
	try {
		const location = await resolveTargetVerifiedBackupBaselineLocation(executionDirectory, scope);
		if (!location) return null;
		const parsed = targetVerifiedBackupBaselineSchema.safeParse(JSON.parse(await readFile(location.path, "utf8")));
		if (!parsed.success) return null;
		if (
			parsed.data.runtimeHomeDirectoryPath !== location.canonicalRuntimeHome ||
			parsed.data.runtimeHost !== scope.runtimeHost ||
			parsed.data.runtimePort !== scope.runtimePort
		) {
			return null;
		}
		if (isPathEqualOrInside(parsed.data.executionDirectory, location.canonicalRuntimeHome)) return null;
		return parsed.data;
	} catch {
		return null;
	}
}

export function resolveTargetBackupBaselinesCoordinationLockPath(executionsRoot: string): string {
	return join(executionsRoot, TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME, ".coordination");
}

export async function writeTargetVerifiedBackupBaseline(input: {
	executionDirectory: string;
	runtimeHomeDirectoryPath: string;
	runtimeHost: string;
	runtimePort: number;
	executionId: string;
	referencedBackupOwnerDirectories: readonly string[];
	recordedAtEpochMs?: number;
}): Promise<string | null> {
	const location = await resolveTargetVerifiedBackupBaselineLocation(input.executionDirectory, {
		runtimeHomeDirectoryPath: input.runtimeHomeDirectoryPath,
		runtimeHost: input.runtimeHost,
		runtimePort: input.runtimePort,
	});
	if (!location) return null;
	const dedupedOwners: string[] = [];
	const seenOwners = new Set<string>([location.canonicalExecutionDirectory]);
	for (const owner of input.referencedBackupOwnerDirectories) {
		const canonicalOwner = await resolveCanonicalPathHandlingMissingTail(owner);
		if (seenOwners.has(canonicalOwner) || isPathEqualOrInside(canonicalOwner, location.canonicalRuntimeHome))
			continue;
		seenOwners.add(canonicalOwner);
		dedupedOwners.push(canonicalOwner);
	}
	const recordedAtEpochMs = input.recordedAtEpochMs ?? Date.now();
	const newEntry: TargetVerifiedBackupBaselineEntry = {
		executionId: input.executionId,
		executionDirectory: location.canonicalExecutionDirectory,
		referencedBackupOwnerDirectories: dedupedOwners,
		recordedAtEpochMs,
	};
	const coordinationLockPath = join(location.baselinesDirectory, ".coordination");
	const wrotePath = await lockedFileSystem.withLock({ path: coordinationLockPath }, async () => {
		for (const requiredDirectory of [location.canonicalExecutionDirectory, ...dedupedOwners]) {
			const stat = await lstat(requiredDirectory).catch(() => null);
			if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
				return null;
			}
		}
		await lockedFileSystem.withLock({ path: location.path }, async () => {
			const existing = await readTargetVerifiedBackupBaseline(input.executionDirectory, {
				runtimeHomeDirectoryPath: input.runtimeHomeDirectoryPath,
				runtimeHost: input.runtimeHost,
				runtimePort: input.runtimePort,
			});
			const priorEntries: TargetVerifiedBackupBaselineEntry[] = existing
				? (existing.recentBaselines ?? [
						{
							executionId: existing.executionId,
							executionDirectory: existing.executionDirectory,
							referencedBackupOwnerDirectories: existing.referencedBackupOwnerDirectories,
							recordedAtEpochMs: existing.recordedAtEpochMs,
						},
					])
				: [];
			const mergedRecent: TargetVerifiedBackupBaselineEntry[] = [newEntry];
			const seenExecutionDirs = new Set<string>([newEntry.executionDirectory]);
			for (const prior of priorEntries) {
				if (mergedRecent.length >= MAX_RECENT_TARGET_BASELINES) break;
				if (seenExecutionDirs.has(prior.executionDirectory)) continue;
				if (isPathEqualOrInside(prior.executionDirectory, location.canonicalRuntimeHome)) continue;
				seenExecutionDirs.add(prior.executionDirectory);
				mergedRecent.push(prior);
			}
			const payload = targetVerifiedBackupBaselineSchema.parse({
				schemaVersion: 1,
				runtimeHomeDirectoryPath: location.canonicalRuntimeHome,
				runtimeHost: input.runtimeHost,
				runtimePort: input.runtimePort,
				executionId: newEntry.executionId,
				executionDirectory: newEntry.executionDirectory,
				referencedBackupOwnerDirectories: newEntry.referencedBackupOwnerDirectories,
				recordedAtEpochMs: newEntry.recordedAtEpochMs,
				recentBaselines: mergedRecent,
			});
			await lockedFileSystem.writeJsonFileAtomic(location.path, payload, {
				lock: null,
				durable: true,
				fileMode: 0o600,
			});
		});
		return location.path;
	});
	return wrotePath;
}
