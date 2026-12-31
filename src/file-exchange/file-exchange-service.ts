import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	extractPortableFileSetArchive,
	readPortableFileSetArchiveHeader,
	selectPortableArchiveCompressionEncoding,
	writePortableFileSetArchive,
} from "../peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";
import {
	DEFAULT_INSTANCE_TOTAL_QUOTA_BYTES,
	DEFAULT_MAX_EXTRACTED_BYTES,
	DEFAULT_MAX_FILES_PER_TRANSFER,
	DEFAULT_MAX_TRANSFER_BYTES,
	DEFAULT_STALE_STAGING_TTL_MS,
	DEFAULT_TASK_INBOX_QUOTA_BYTES,
	DEFAULT_TASK_OUTBOX_QUOTA_BYTES,
	DEFAULT_TRANSFER_TTL_MS,
	DEFAULT_WORKSPACE_INBOX_QUOTA_BYTES,
	FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION,
	type FileExchangeFileEntry,
	type FileExchangeInboxManifest,
	type FileExchangeLandedStorageMode,
	type FileExchangeOutboxManifest,
	type FileExchangePayloadFormat,
	type FileExchangeSkippedEntry,
	type FileExchangeSourceAttribution,
	type FileExchangeTargetKind,
	fileExchangeInboxManifestSchema,
	fileExchangeOutboxManifestSchema,
	type WorkspaceInboxEffectiveSettings,
	type WorkspaceInboxMode,
} from "./file-exchange-contract";
import { collectSourceFilesForFileExchange, validateRelativePathsForFileExchangeInbound } from "./file-exchange-policy";
import {
	assertManagedFileExchangeAncestorsContainNoSymlinks,
	removeManagedDirectorySafely,
	resolveFileExchangeRootDirectoryPath,
	resolveFileExchangeStagingRootDirectoryPath,
	resolveFileExchangeWorkspacesRootDirectoryPath,
	resolveTaskInboxBatchDirectoryPath,
	resolveTaskInboxDirectoryPath,
	resolveTaskOutboxDirectoryPath,
	resolveTaskOutboxPackageDirectoryPath,
	resolveWorkspaceFileExchangeIdempotencyRecordPath,
	resolveWorkspaceFileExchangeIdempotencyRootPath,
	resolveWorkspaceFileExchangeRootDirectoryPath,
	resolveWorkspaceInboxBatchDirectoryPath,
	resolveWorkspaceInboxBatchesDirectoryPath,
} from "./file-exchange-storage-paths";
import {
	resolveEffectiveWorkspaceInboxSettings,
	resolveWorkspaceInboxLandingDestination,
	type WorkspaceInboxPolicyDependencies,
	writeWorkspaceInboxSettings,
} from "./file-exchange-workspace-inbox";

const ARCHIVE_FILE_NAME = "payload.kpa" as const;
const MANIFEST_FILE_NAME = "manifest.json" as const;
const LANDED_MANIFEST_FILE_NAME = ".kanban-transfer-manifest.json" as const;
const FILES_SUBDIRECTORY_NAME = "files" as const;
const STAGING_PREFIX = ".kanban-staging-" as const;

export interface FileExchangeTaskSnapshot {
	workspaceId: string;
	taskId: string;
	columnId: string;
	createdAtEpochMs: number;
	// 跨实例认领单活围栏：已迁出或处于认领流转冻结态时返回只读拒绝原因。
	peerOwnershipTransferBlockReason?: string | null;
}

export interface FileExchangeWorkspaceDescriptor {
	workspaceId: string;
	workspacePath: string;
}

export interface FileExchangeServiceLimits {
	maxTransferBytes: number;
	maxExtractedBytes: number;
	maxFilesPerTransfer: number;
	taskInboxQuotaBytes: number;
	taskOutboxQuotaBytes: number;
	workspaceInboxQuotaBytes: number;
	instanceTotalQuotaBytes: number;
	transferTtlMs: number;
	staleStagingTtlMs: number;
}

export interface FileExchangeServiceDependencies {
	resolveWorkspaceById: (workspaceId: string) => Promise<FileExchangeWorkspaceDescriptor | null>;
	resolveTaskSnapshot: (input: { workspaceId: string; taskId: string }) => Promise<FileExchangeTaskSnapshot | null>;
	resolveLocalInstanceIdentity?: () => Promise<{ instanceId: string | null; displayName: string | null }>;
	workspaceInboxPolicyDeps?: WorkspaceInboxPolicyDependencies;
	limits?: Partial<FileExchangeServiceLimits>;
	now?: () => number;
}

export interface FileExchangeGarbageCollectionReport {
	removedExpiredCount: number;
	removedQuotaEvictedCount: number;
	removedStaleStagingCount: number;
	freedBytes: number;
}

function isPathStrictlyInside(rootPath: string, candidatePath: string): boolean {
	const rel = relative(resolve(rootPath), resolve(candidatePath));
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 从受信根逐段检查原始路径。仅比较 realpath 会放过整个批次目录被替换或批内文件互指。 */
async function resolveManagedRegularFile(root: string, path: string) {
	if (!isPathStrictlyInside(root, path)) throw new Error("文件路径超出受管文件目录范围。");
	const segments = relative(root, path).split(sep);
	let current = root;
	for (const segment of segments.slice(0, -1)) {
		current = join(current, segment);
		if (!(await lstat(current)).isDirectory()) throw new Error("受管路径包含符号链接或非目录。");
	}
	const info = await lstat(path);
	if (!info.isFile()) throw new Error("受管目标为符号链接或非普通文件。");
	const filePath = await realpath(path);
	if (filePath !== join(await realpath(root), ...segments)) throw new Error("受管路径发生变化。");
	return { filePath, byteLength: info.size };
}

async function computeFileSha256AndSize(filePath: string): Promise<{ sha256: string; byteLength: number }> {
	const hash = createHash("sha256");
	let byteLength = 0;
	for await (const chunk of createReadStream(filePath)) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		byteLength += buffer.length;
		hash.update(buffer);
	}
	return { sha256: hash.digest("hex"), byteLength };
}

function formatReadableTransferId(nowEpochMs: number, prefix: "tx" | "pkg"): string {
	const date = new Date(nowEpochMs);
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
	const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
	return `${prefix}-${stamp}-${suffix}`;
}

/**
 * 落地护栏：递归剥离全部普通文件的写权限与可执行位（0o400），目录保持 0o700，绝不跟随软链。
 */
async function hardenLandedFilesReadOnlyNoExec(rootDir: string): Promise<void> {
	const entries = await readdir(rootDir, { withFileTypes: true });
	for (const entry of entries) {
		const entryPath = join(rootDir, entry.name);
		const info = await lstat(entryPath);
		if (info.isSymbolicLink()) {
			throw new Error(`落地目录出现非法符号链接：${entryPath}`);
		}
		if (info.isDirectory()) {
			await chmod(entryPath, 0o700);
			await hardenLandedFilesReadOnlyNoExec(entryPath);
		} else if (info.isFile()) {
			await chmod(entryPath, 0o400);
		} else {
			throw new Error(`落地目录出现非普通文件：${entryPath}`);
		}
	}
}

async function readJsonFileIfExists(filePath: string): Promise<unknown | null> {
	const text = await readFile(filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (text === null) return null;
	return JSON.parse(text);
}

async function readInboxManifestsUnderDirectory(parentDir: string): Promise<FileExchangeInboxManifest[]> {
	const entries = await readdir(parentDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	const manifests: FileExchangeInboxManifest[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(STAGING_PREFIX)) continue;
		const manifestPath = join(parentDir, entry.name, MANIFEST_FILE_NAME);
		const parsedRaw = await readJsonFileIfExists(manifestPath).catch(() => null);
		if (!parsedRaw) continue;
		const parsed = fileExchangeInboxManifestSchema.safeParse(parsedRaw);
		if (parsed.success) {
			manifests.push(parsed.data);
		}
	}
	manifests.sort((left, right) => right.receivedAtEpochMs - left.receivedAtEpochMs);
	return manifests;
}

async function readOutboxManifestsUnderDirectory(parentDir: string): Promise<FileExchangeOutboxManifest[]> {
	const entries = await readdir(parentDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	const manifests: FileExchangeOutboxManifest[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(STAGING_PREFIX)) continue;
		const manifestPath = join(parentDir, entry.name, MANIFEST_FILE_NAME);
		const parsedRaw = await readJsonFileIfExists(manifestPath).catch(() => null);
		if (!parsedRaw) continue;
		const parsed = fileExchangeOutboxManifestSchema.safeParse(parsedRaw);
		if (parsed.success) {
			manifests.push(parsed.data);
		}
	}
	manifests.sort((left, right) => right.createdAtEpochMs - left.createdAtEpochMs);
	return manifests;
}

export class FileExchangeService {
	private readonly deps: FileExchangeServiceDependencies;
	private readonly limits: FileExchangeServiceLimits;
	private readonly now: () => number;
	private readonly activeOutboxDownloads = new Set<string>();
	private gcTimer: ReturnType<typeof setInterval> | null = null;

	constructor(deps: FileExchangeServiceDependencies) {
		this.deps = deps;
		this.now = deps.now ?? (() => Date.now());
		this.limits = {
			maxTransferBytes: deps.limits?.maxTransferBytes ?? DEFAULT_MAX_TRANSFER_BYTES,
			maxExtractedBytes: deps.limits?.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES,
			maxFilesPerTransfer: deps.limits?.maxFilesPerTransfer ?? DEFAULT_MAX_FILES_PER_TRANSFER,
			taskInboxQuotaBytes: deps.limits?.taskInboxQuotaBytes ?? DEFAULT_TASK_INBOX_QUOTA_BYTES,
			taskOutboxQuotaBytes: deps.limits?.taskOutboxQuotaBytes ?? DEFAULT_TASK_OUTBOX_QUOTA_BYTES,
			workspaceInboxQuotaBytes: deps.limits?.workspaceInboxQuotaBytes ?? DEFAULT_WORKSPACE_INBOX_QUOTA_BYTES,
			instanceTotalQuotaBytes: deps.limits?.instanceTotalQuotaBytes ?? DEFAULT_INSTANCE_TOTAL_QUOTA_BYTES,
			transferTtlMs: deps.limits?.transferTtlMs ?? DEFAULT_TRANSFER_TTL_MS,
			staleStagingTtlMs: deps.limits?.staleStagingTtlMs ?? DEFAULT_STALE_STAGING_TTL_MS,
		};
	}

	startPeriodicGarbageCollection(intervalMs = 6 * 60 * 60 * 1000): void {
		if (this.gcTimer) return;
		void this.runGarbageCollection().catch(() => undefined);
		this.gcTimer = setInterval(() => {
			void this.runGarbageCollection().catch(() => undefined);
		}, intervalMs);
		this.gcTimer.unref();
	}

	stop(): void {
		if (this.gcTimer) {
			clearInterval(this.gcTimer);
			this.gcTimer = null;
		}
	}

	private async resolveWorkspaceOrThrow(workspaceId: string): Promise<FileExchangeWorkspaceDescriptor> {
		const workspace = await this.deps.resolveWorkspaceById(workspaceId);
		if (!workspace) {
			throw new Error(`指定项目未登记或不存在：${workspaceId}`);
		}
		return workspace;
	}

	private async assertWritableTaskTarget(input: {
		workspaceId: string;
		taskId: string;
		expectedTaskIncarnationCreatedAtEpochMs?: number;
	}): Promise<FileExchangeTaskSnapshot> {
		const snapshot = await this.deps.resolveTaskSnapshot({
			workspaceId: input.workspaceId,
			taskId: input.taskId,
		});
		if (!snapshot) {
			throw new Error(`目标任务不存在：${input.workspaceId}/${input.taskId}`);
		}
		if (
			input.expectedTaskIncarnationCreatedAtEpochMs !== undefined &&
			snapshot.createdAtEpochMs !== input.expectedTaskIncarnationCreatedAtEpochMs
		) {
			throw new Error(
				`目标任务创建代次不匹配（期望 ${input.expectedTaskIncarnationCreatedAtEpochMs}，实际 ${snapshot.createdAtEpochMs}），已拒绝写入。`,
			);
		}
		if (snapshot.columnId === "done" || snapshot.columnId === "trash") {
			throw new Error(`目标任务 ${input.taskId} 已处于只读列（${snapshot.columnId}），拒绝入站写入。`);
		}
		if (snapshot.peerOwnershipTransferBlockReason) {
			throw new Error(
				`目标任务 ${input.taskId} 受跨实例认领单活围栏保护（${snapshot.peerOwnershipTransferBlockReason}），拒绝入站写入。`,
			);
		}
		return snapshot;
	}

	private async buildLocalSourceAttribution(input: {
		workspaceId: string | null;
		taskId: string | null;
		originKind: FileExchangeSourceAttribution["originKind"];
		actorKind?: string | null;
		declaredSummary?: string | null;
	}): Promise<FileExchangeSourceAttribution> {
		const identity = this.deps.resolveLocalInstanceIdentity
			? await this.deps.resolveLocalInstanceIdentity().catch(() => ({ instanceId: null, displayName: null }))
			: { instanceId: null, displayName: null };
		return {
			originKind: input.originKind,
			instanceId: identity.instanceId,
			instanceDisplayName: identity.displayName,
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			actorKind: input.actorKind ?? null,
			declaredSummary: input.declaredSummary ?? null,
		};
	}

	private async evictExpiredEntriesInBucket(input: {
		kind: "inbox" | "outbox";
		bucketDir: string;
		nowEpochMs: number;
	}): Promise<number> {
		let freed = 0;
		if (input.kind === "inbox") {
			const manifests = await readInboxManifestsUnderDirectory(input.bucketDir);
			for (const manifest of manifests) {
				if (!manifest.pinned && manifest.expiresAtEpochMs <= input.nowEpochMs) {
					await this.deleteInboxBatchDirectories(manifest);
					freed += manifest.totalBytes;
				}
			}
		} else {
			const manifests = await readOutboxManifestsUnderDirectory(input.bucketDir);
			for (const manifest of manifests) {
				if (!manifest.pinned && manifest.expiresAtEpochMs <= input.nowEpochMs) {
					await removeManagedDirectorySafely(join(input.bucketDir, manifest.packageId));
					freed += manifest.archiveByteLength;
				}
			}
		}
		return freed;
	}

	private async deleteInboxBatchDirectories(manifest: FileExchangeInboxManifest): Promise<void> {
		if (manifest.targetKind === "task_inbox" && manifest.taskId) {
			const batchDir = resolveTaskInboxBatchDirectoryPath({
				workspaceId: manifest.workspaceId,
				taskId: manifest.taskId,
				transferId: manifest.transferId,
			});
			await removeManagedDirectorySafely(batchDir);
			return;
		}
		const metadataBatchDir = resolveWorkspaceInboxBatchDirectoryPath(manifest.workspaceId, manifest.transferId);
		if (
			(manifest.storageMode === "workspace_inbox_repo_subdir" ||
				manifest.storageMode === "workspace_inbox_shadow_dir") &&
			manifest.landedDirectoryPath !== metadataBatchDir
		) {
			// 安全校验：只删除名称与 transferId 一致且位于预期父目录下的普通目录，绝不跨目录误删。
			if (basename(manifest.landedDirectoryPath) === manifest.transferId) {
				const info = await lstat(manifest.landedDirectoryPath).catch(() => null);
				if (info && !info.isSymbolicLink() && info.isDirectory()) {
					await removeManagedDirectorySafely(manifest.landedDirectoryPath);
				}
			}
		}
		await removeManagedDirectorySafely(metadataBatchDir);
	}

	async getWorkspaceInboxSettings(workspaceId: string): Promise<WorkspaceInboxEffectiveSettings> {
		const workspace = await this.resolveWorkspaceOrThrow(workspaceId);
		return await resolveEffectiveWorkspaceInboxSettings({
			workspaceId: workspace.workspaceId,
			workspacePath: workspace.workspacePath,
			deps: this.deps.workspaceInboxPolicyDeps,
		});
	}

	async setWorkspaceInboxSettings(input: {
		workspaceId: string;
		mode?: WorkspaceInboxMode;
		repoRelativeDir?: string;
	}): Promise<WorkspaceInboxEffectiveSettings> {
		const workspace = await this.resolveWorkspaceOrThrow(input.workspaceId);
		return await writeWorkspaceInboxSettings({
			workspaceId: workspace.workspaceId,
			workspacePath: workspace.workspacePath,
			mode: input.mode,
			repoRelativeDir: input.repoRelativeDir,
			deps: this.deps.workspaceInboxPolicyDeps,
		});
	}

	/**
	 * 发送方显式打包发布到自身任务的不可变 Outbox。
	 */
	async publishFromTaskPaths(input: {
		workspaceId: string;
		taskId: string;
		sourcePaths: readonly string[];
		baseDirectory?: string;
		label?: string;
		note?: string;
		strictNoSkip?: boolean;
		pinned?: boolean;
		actorKind?: string | null;
	}): Promise<{ manifest: FileExchangeOutboxManifest; archivePath: string }> {
		await this.resolveWorkspaceOrThrow(input.workspaceId);
		// Done 列与跨实例认领单活围栏卡禁止发布新 Outbox 包。
		await this.assertWritableTaskTarget({
			workspaceId: input.workspaceId,
			taskId: input.taskId,
		});
		await assertManagedFileExchangeAncestorsContainNoSymlinks({
			workspaceId: input.workspaceId,
			taskId: input.taskId,
		});

		const collected = await collectSourceFilesForFileExchange({
			sourcePaths: input.sourcePaths,
			baseDirectory: input.baseDirectory,
			strictNoSkip: input.strictNoSkip,
			maxFiles: this.limits.maxFilesPerTransfer,
			maxTotalBytes: this.limits.maxExtractedBytes,
		});

		const nowEpochMs = this.now();
		const outboxRoot = resolveTaskOutboxDirectoryPath({
			workspaceId: input.workspaceId,
			taskId: input.taskId,
		});
		await mkdir(outboxRoot, { recursive: true, mode: 0o700 });
		await this.evictExpiredEntriesInBucket({ kind: "outbox", bucketDir: outboxRoot, nowEpochMs });

		const existingOutbox = await readOutboxManifestsUnderDirectory(outboxRoot);
		const currentOutboxBytes = existingOutbox.reduce((sum, item) => sum + item.archiveByteLength, 0);

		const packageId = formatReadableTransferId(nowEpochMs, "pkg");
		const stagingDir = join(outboxRoot, `${STAGING_PREFIX}${randomUUID()}`);
		const finalDir = resolveTaskOutboxPackageDirectoryPath({
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			packageId,
		});
		await mkdir(stagingDir, { recursive: true, mode: 0o700 });

		try {
			const stagedArchivePath = join(stagingDir, ARCHIVE_FILE_NAME);
			const written = await writePortableFileSetArchive({
				outputPath: stagedArchivePath,
				metadata: {
					kind: "kanban_file_exchange_outbox",
					schemaVersion: FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION,
					packageId,
					workspaceId: input.workspaceId,
					taskId: input.taskId,
				},
				files: collected.files.map((file) => ({
					sourcePath: file.absolutePath,
					relativePath: file.relativePath,
				})),
				archiveFormatVersion: 2,
				compressionEncoding: selectPortableArchiveCompressionEncoding(),
				maximumTotalUncompressedBytes: this.limits.maxExtractedBytes,
			});

			if (written.byteLength > this.limits.maxTransferBytes) {
				throw new Error(
					`归档体积超出单次传输上限（${Math.ceil(written.byteLength / 1024 / 1024)} MiB > ${Math.floor(this.limits.maxTransferBytes / 1024 / 1024)} MiB）。`,
				);
			}
			if (currentOutboxBytes + written.byteLength > this.limits.taskOutboxQuotaBytes) {
				throw new Error(
					`任务 Outbox 配额不足（当前 ${Math.ceil(currentOutboxBytes / 1024 / 1024)} MiB + 新包 ${Math.ceil(written.byteLength / 1024 / 1024)} MiB > 上限 ${Math.floor(this.limits.taskOutboxQuotaBytes / 1024 / 1024)} MiB）。`,
				);
			}

			const { sha256: archiveSha256 } = await computeFileSha256AndSize(stagedArchivePath);
			await chmod(stagedArchivePath, 0o400);

			const sourceAttribution = await this.buildLocalSourceAttribution({
				workspaceId: input.workspaceId,
				taskId: input.taskId,
				originKind: "local_task",
				actorKind: input.actorKind,
			});

			const manifest: FileExchangeOutboxManifest = fileExchangeOutboxManifestSchema.parse({
				schemaVersion: FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION,
				kind: "outbox_package",
				packageId,
				workspaceId: input.workspaceId,
				taskId: input.taskId,
				label: input.label?.trim() || null,
				note: input.note?.trim() || null,
				createdAtEpochMs: nowEpochMs,
				expiresAtEpochMs: nowEpochMs + this.limits.transferTtlMs,
				pinned: input.pinned ?? false,
				totalBytes: collected.totalBytes,
				archiveByteLength: written.byteLength,
				archiveSha256,
				archiveFormatVersion: 2,
				fileCount: written.header.files.length,
				files: written.header.files.map<FileExchangeFileEntry>((entry) => ({
					relativePath: entry.relativePath,
					byteLength: entry.byteLength,
					sha256: entry.sha256,
				})),
				skippedEntries: collected.skippedEntries,
				sourceAttribution,
			});

			const stagedManifestPath = join(stagingDir, MANIFEST_FILE_NAME);
			await lockedFileSystem.writeTextFileAtomic(stagedManifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
			await chmod(stagedManifestPath, 0o400);
			await rename(stagingDir, finalDir);
			return { manifest, archivePath: join(finalDir, ARCHIVE_FILE_NAME) };
		} catch (error) {
			await removeManagedDirectorySafely(stagingDir).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * 通道无关的统一入站引擎：被同实例 send、同实例 pull、以及后续跨实例 HTTP POST 与浏览器上传共用。
	 * 执行：幂等查重 → 归档完整性与接收端凭据二次硬拦截 → 隔离暂存解压 → 只读去 +x → 原子落位。
	 */
	async ingestArchiveToTarget(input: {
		archivePath: string;
		format?: FileExchangePayloadFormat;
		singleFileRelativePath?: string | null;
		targetKind: FileExchangeTargetKind;
		targetWorkspaceId: string;
		targetTaskId?: string | null;
		expectedTargetTaskIncarnationCreatedAtEpochMs?: number;
		idempotencyNamespace?: string;
		idempotencyKey?: string;
		label?: string | null;
		note?: string | null;
		pinned?: boolean;
		skippedEntries?: readonly FileExchangeSkippedEntry[];
		sourceAttribution: FileExchangeSourceAttribution;
		assertStillPermittedBeforeCommit?: () => Promise<void>;
	}): Promise<{ deduplicated: boolean; manifest: FileExchangeInboxManifest }> {
		const format: FileExchangePayloadFormat = input.format ?? "kpa_archive";
		const workspace = await this.resolveWorkspaceOrThrow(input.targetWorkspaceId);
		await assertManagedFileExchangeAncestorsContainNoSymlinks({
			workspaceId: workspace.workspaceId,
			...(input.targetKind === "task_inbox" && input.targetTaskId ? { taskId: input.targetTaskId } : {}),
		});

		const ingestLockPath = join(resolveWorkspaceFileExchangeRootDirectoryPath(workspace.workspaceId), ".ingest.lock");
		await mkdir(dirname(ingestLockPath), { recursive: true, mode: 0o700 });
		return await lockedFileSystem.withLock({ type: "file", path: ingestLockPath }, async () => {
			// 先核验目标可写性、创建代次与单活围栏，绝不让旧幂等记录绕过已重建代次或已进 Done 列门禁。
			if (input.targetKind === "task_inbox") {
				if (!input.targetTaskId) {
					throw new Error("投递到 task_inbox 时必须提供目标任务 ID。");
				}
				await this.assertWritableTaskTarget({
					workspaceId: workspace.workspaceId,
					taskId: input.targetTaskId,
					expectedTaskIncarnationCreatedAtEpochMs: input.expectedTargetTaskIncarnationCreatedAtEpochMs,
				});
			}

			const archiveStat = await stat(input.archivePath);
			if (archiveStat.size > this.limits.maxTransferBytes) {
				throw new Error(
					`入站负载体积超出上限（${Math.ceil(archiveStat.size / 1024 / 1024)} MiB > ${Math.floor(this.limits.maxTransferBytes / 1024 / 1024)} MiB）。`,
				);
			}
			const { sha256: payloadSha256 } = await computeFileSha256AndSize(input.archivePath);

			const normalizedIdempotencyKey = input.idempotencyKey?.trim() || null;
			const targetScopeKeySegment = `${input.targetKind}:${input.targetKind === "task_inbox" ? (input.targetTaskId ?? "") : "workspace"}`;
			const namespacedIdempotencyKey = normalizedIdempotencyKey
				? `${input.idempotencyNamespace ?? "local"}:${targetScopeKeySegment}:${normalizedIdempotencyKey}`
				: null;
			if (namespacedIdempotencyKey) {
				const recordPath = resolveWorkspaceFileExchangeIdempotencyRecordPath(
					workspace.workspaceId,
					namespacedIdempotencyKey,
				);
				const existingRecord = await readJsonFileIfExists(recordPath).catch(() => null);
				if (existingRecord) {
					const parsed = fileExchangeInboxManifestSchema.safeParse(existingRecord);
					if (parsed.success) {
						const landedExists = await stat(parsed.data.landedDirectoryPath)
							.then((info) => info.isDirectory())
							.catch(() => false);
						if (landedExists) {
							const normalizedSingleRelForCheck =
								format === "single_file"
									? (input.singleFileRelativePath?.trim().replace(/\\/gu, "/") ?? "")
									: null;
							const sameSingleFile =
								normalizedSingleRelForCheck === null ||
								parsed.data.files.some((entry) => entry.relativePath === normalizedSingleRelForCheck);
							if (parsed.data.payloadSha256 !== payloadSha256 || !sameSingleFile) {
								throw new Error(
									`幂等键 ${normalizedIdempotencyKey} 已用于不同的文件或内容摘要，请更换新的幂等键后重试。`,
								);
							}
							return { deduplicated: true, manifest: parsed.data };
						}
						await unlink(recordPath).catch(() => undefined);
					}
				}
			}

			let landedFileEntries: FileExchangeFileEntry[];
			let declaredTotalBytes: number;
			let normalizedSingleFileRelPath: string | null = null;

			if (format === "single_file") {
				const rawRel = input.singleFileRelativePath?.trim().replace(/\\/gu, "/") ?? "";
				if (!rawRel) {
					throw new Error("single_file 入站负载缺少 singleFileRelativePath。");
				}
				validateRelativePathsForFileExchangeInbound([rawRel]);
				if (archiveStat.size > this.limits.maxExtractedBytes) {
					throw new Error(
						`入站单文件大小超出上限（${Math.ceil(archiveStat.size / 1024 / 1024)} MiB > ${Math.floor(this.limits.maxExtractedBytes / 1024 / 1024)} MiB）。`,
					);
				}
				normalizedSingleFileRelPath = rawRel;
				declaredTotalBytes = archiveStat.size;
				landedFileEntries = [
					{
						relativePath: rawRel,
						byteLength: archiveStat.size,
						sha256: payloadSha256,
					},
				];
			} else {
				const { header } = await readPortableFileSetArchiveHeader(input.archivePath);
				if (header.files.length === 0) {
					throw new Error("入站归档不包含任何文件。");
				}
				if (header.files.length > this.limits.maxFilesPerTransfer) {
					throw new Error(`入站文件数超出上限（${header.files.length} > ${this.limits.maxFilesPerTransfer}）。`);
				}
				declaredTotalBytes = header.files.reduce((sum, entry) => sum + entry.byteLength, 0);
				if (declaredTotalBytes > this.limits.maxExtractedBytes) {
					throw new Error(
						`入站文件声明的明文总大小超出上限（${Math.ceil(declaredTotalBytes / 1024 / 1024)} MiB > ${Math.floor(this.limits.maxExtractedBytes / 1024 / 1024)} MiB）。`,
					);
				}
				validateRelativePathsForFileExchangeInbound(header.files.map((entry) => entry.relativePath));
				landedFileEntries = header.files.map<FileExchangeFileEntry>((entry) => ({
					relativePath: entry.relativePath,
					byteLength: entry.byteLength,
					sha256: entry.sha256,
				}));
			}

			const nowEpochMs = this.now();
			const transferId = formatReadableTransferId(nowEpochMs, "tx");

			let storageMode: FileExchangeLandedStorageMode;
			let finalLandedDir: string;
			let metadataBucketDir: string;
			let quotaLimitBytes: number;

			if (input.targetKind === "task_inbox" && input.targetTaskId) {
				const taskInboxRoot = resolveTaskInboxDirectoryPath({
					workspaceId: workspace.workspaceId,
					taskId: input.targetTaskId,
				});
				await mkdir(taskInboxRoot, { recursive: true, mode: 0o700 });
				storageMode = "task_inbox_runtime_home";
				metadataBucketDir = taskInboxRoot;
				finalLandedDir = resolveTaskInboxBatchDirectoryPath({
					workspaceId: workspace.workspaceId,
					taskId: input.targetTaskId,
					transferId,
				});
				quotaLimitBytes = this.limits.taskInboxQuotaBytes;
			} else {
				const destination = await resolveWorkspaceInboxLandingDestination({
					workspaceId: workspace.workspaceId,
					workspacePath: workspace.workspacePath,
					deps: this.deps.workspaceInboxPolicyDeps,
				});
				storageMode = destination.storageMode;
				metadataBucketDir = resolveWorkspaceInboxBatchesDirectoryPath(workspace.workspaceId);
				await mkdir(metadataBucketDir, { recursive: true, mode: 0o700 });
				finalLandedDir = join(destination.parentBatchesDirectoryPath, transferId);
				quotaLimitBytes = this.limits.workspaceInboxQuotaBytes;
			}

			await this.evictExpiredEntriesInBucket({ kind: "inbox", bucketDir: metadataBucketDir, nowEpochMs });
			const existingBatches = await readInboxManifestsUnderDirectory(metadataBucketDir);
			const currentBucketBytes = existingBatches.reduce((sum, item) => sum + item.totalBytes, 0);
			if (currentBucketBytes + declaredTotalBytes > quotaLimitBytes) {
				throw new Error(
					`目标 Inbox 配额不足（当前 ${Math.ceil(currentBucketBytes / 1024 / 1024)} MiB + 新增 ${Math.ceil(declaredTotalBytes / 1024 / 1024)} MiB > 上限 ${Math.floor(quotaLimitBytes / 1024 / 1024)} MiB）。`,
				);
			}

			const landedParentDir = dirname(finalLandedDir);
			const landedStagingDir = join(landedParentDir, `${STAGING_PREFIX}${randomUUID()}`);
			const metadataBatchDir =
				input.targetKind === "workspace_inbox"
					? resolveWorkspaceInboxBatchDirectoryPath(workspace.workspaceId, transferId)
					: finalLandedDir;
			const needsSeparateMetadataBatch = metadataBatchDir !== finalLandedDir;
			const metadataStagingDir = needsSeparateMetadataBatch
				? join(metadataBucketDir, `${STAGING_PREFIX}${randomUUID()}`)
				: null;

			await mkdir(landedStagingDir, { recursive: true, mode: 0o700 });
			if (metadataStagingDir) {
				await mkdir(metadataStagingDir, { recursive: true, mode: 0o700 });
			}

			try {
				const filesTargetDir =
					storageMode === "task_inbox_runtime_home" || storageMode === "workspace_inbox_runtime_home"
						? join(landedStagingDir, FILES_SUBDIRECTORY_NAME)
						: landedStagingDir;
				await mkdir(filesTargetDir, { recursive: true, mode: 0o700 });

				if (format === "single_file" && normalizedSingleFileRelPath) {
					const destinationFilePath = join(filesTargetDir, normalizedSingleFileRelPath);
					await mkdir(dirname(destinationFilePath), { recursive: true, mode: 0o700 });
					await copyFile(input.archivePath, destinationFilePath);
				} else {
					await extractPortableFileSetArchive({
						archivePath: input.archivePath,
						targetRootDirectoryPath: filesTargetDir,
						existingFileWithDifferentContent: "reject",
						maximumTotalExtractedBytes: this.limits.maxExtractedBytes,
					});
				}

				await hardenLandedFilesReadOnlyNoExec(filesTargetDir);

				// 解压/落盘完成、即将原子 rename 提交前的最后一道授权/开关复核，闭合解压期间撤权竞态窗口。
				if (input.assertStillPermittedBeforeCommit) {
					await input.assertStillPermittedBeforeCommit();
				}

				const manifest: FileExchangeInboxManifest = fileExchangeInboxManifestSchema.parse({
					schemaVersion: FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION,
					kind: "inbox_transfer",
					transferId,
					idempotencyKey: normalizedIdempotencyKey,
					targetKind: input.targetKind,
					workspaceId: workspace.workspaceId,
					taskId: input.targetKind === "task_inbox" ? (input.targetTaskId ?? null) : null,
					label: input.label?.trim() || null,
					note: input.note?.trim() || null,
					receivedAtEpochMs: nowEpochMs,
					expiresAtEpochMs: nowEpochMs + this.limits.transferTtlMs,
					pinned: input.pinned ?? false,
					totalBytes: declaredTotalBytes,
					payloadSha256,
					fileCount: landedFileEntries.length,
					storageMode,
					landedDirectoryPath:
						storageMode === "task_inbox_runtime_home" || storageMode === "workspace_inbox_runtime_home"
							? join(finalLandedDir, FILES_SUBDIRECTORY_NAME)
							: finalLandedDir,
					files: landedFileEntries,
					skippedEntries: [...(input.skippedEntries ?? [])],
					sourceAttribution: input.sourceAttribution,
				});

				const manifestJson = `${JSON.stringify(manifest, null, "\t")}\n`;
				if (needsSeparateMetadataBatch && metadataStagingDir) {
					const repoManifestPath = join(landedStagingDir, LANDED_MANIFEST_FILE_NAME);
					await lockedFileSystem.writeTextFileAtomic(repoManifestPath, manifestJson);
					await chmod(repoManifestPath, 0o400);

					const authManifestPath = join(metadataStagingDir, MANIFEST_FILE_NAME);
					await lockedFileSystem.writeTextFileAtomic(authManifestPath, manifestJson);
					await chmod(authManifestPath, 0o400);

					await rename(landedStagingDir, finalLandedDir);
					await rename(metadataStagingDir, metadataBatchDir);
				} else {
					const manifestPath = join(landedStagingDir, MANIFEST_FILE_NAME);
					await lockedFileSystem.writeTextFileAtomic(manifestPath, manifestJson);
					await chmod(manifestPath, 0o400);
					await rename(landedStagingDir, finalLandedDir);
				}

				if (namespacedIdempotencyKey) {
					const recordPath = resolveWorkspaceFileExchangeIdempotencyRecordPath(
						workspace.workspaceId,
						namespacedIdempotencyKey,
					);
					await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
					await lockedFileSystem.writeTextFileAtomic(recordPath, manifestJson);
				}

				return { deduplicated: false, manifest };
			} catch (error) {
				await removeManagedDirectorySafely(landedStagingDir).catch(() => undefined);
				if (metadataStagingDir) {
					await removeManagedDirectorySafely(metadataStagingDir).catch(() => undefined);
				}
				throw error;
			}
		});
	}

	/**
	 * 同实例发送：打包来源路径并直接走统一入站引擎落到目标任务 Inbox 或 Workspace Inbox。
	 */
	async sendLocal(input: {
		sourceWorkspaceId: string;
		sourceTaskId?: string | null;
		sourcePaths: readonly string[];
		baseDirectory?: string;
		targetKind: FileExchangeTargetKind;
		targetWorkspaceId?: string;
		targetTaskId?: string | null;
		expectedTargetTaskIncarnationCreatedAtEpochMs?: number;
		label?: string;
		note?: string;
		idempotencyKey?: string;
		strictNoSkip?: boolean;
		pinned?: boolean;
		originKind?: FileExchangeSourceAttribution["originKind"];
		actorKind?: string | null;
	}): Promise<{ deduplicated: boolean; manifest: FileExchangeInboxManifest }> {
		const targetWorkspaceId = input.targetWorkspaceId ?? input.sourceWorkspaceId;
		// 目标校验、打包与带作用域+摘要核验的幂等去重统一交由 ingestArchiveToTarget 在锁内原子完成。
		const collected = await collectSourceFilesForFileExchange({
			sourcePaths: input.sourcePaths,
			baseDirectory: input.baseDirectory,
			strictNoSkip: input.strictNoSkip,
			maxFiles: this.limits.maxFilesPerTransfer,
			maxTotalBytes: this.limits.maxExtractedBytes,
		});

		const stagingRoot = resolveFileExchangeStagingRootDirectoryPath();
		await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
		const tempArchiveDir = join(stagingRoot, `${STAGING_PREFIX}${randomUUID()}`);
		await mkdir(tempArchiveDir, { recursive: true, mode: 0o700 });
		const tempArchivePath = join(tempArchiveDir, ARCHIVE_FILE_NAME);

		try {
			await writePortableFileSetArchive({
				outputPath: tempArchivePath,
				metadata: {
					kind: "kanban_file_exchange_local_send",
					schemaVersion: FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION,
					sourceWorkspaceId: input.sourceWorkspaceId,
					sourceTaskId: input.sourceTaskId ?? null,
				},
				files: collected.files.map((file) => ({
					sourcePath: file.absolutePath,
					relativePath: file.relativePath,
				})),
				archiveFormatVersion: 2,
				compressionEncoding: selectPortableArchiveCompressionEncoding(),
				maximumTotalUncompressedBytes: this.limits.maxExtractedBytes,
			});

			const sourceAttribution = await this.buildLocalSourceAttribution({
				workspaceId: input.sourceWorkspaceId,
				taskId: input.sourceTaskId ?? null,
				originKind: input.originKind ?? (input.sourceTaskId ? "local_task" : "local_cli"),
				actorKind: input.actorKind,
			});

			return await this.ingestArchiveToTarget({
				archivePath: tempArchivePath,
				targetKind: input.targetKind,
				targetWorkspaceId,
				targetTaskId: input.targetTaskId,
				expectedTargetTaskIncarnationCreatedAtEpochMs: input.expectedTargetTaskIncarnationCreatedAtEpochMs,
				idempotencyNamespace: "local",
				idempotencyKey: input.idempotencyKey?.trim() || undefined,
				label: input.label,
				note: input.note,
				pinned: input.pinned,
				skippedEntries: collected.skippedEntries,
				sourceAttribution,
			});
		} finally {
			await removeManagedDirectorySafely(tempArchiveDir).catch(() => undefined);
		}
	}

	/**
	 * 同实例从指定任务的 Outbox 拉取不可变包到目标任务 Inbox 或 Workspace Inbox。
	 */
	async pullFromLocalOutbox(input: {
		sourceWorkspaceId: string;
		sourceTaskId: string;
		packageId: string;
		targetKind: FileExchangeTargetKind;
		targetWorkspaceId: string;
		targetTaskId?: string | null;
		expectedTargetTaskIncarnationCreatedAtEpochMs?: number;
		idempotencyKey?: string;
		pinned?: boolean;
	}): Promise<{ deduplicated: boolean; manifest: FileExchangeInboxManifest }> {
		await this.resolveWorkspaceOrThrow(input.sourceWorkspaceId);
		await assertManagedFileExchangeAncestorsContainNoSymlinks({
			workspaceId: input.sourceWorkspaceId,
			taskId: input.sourceTaskId,
		});
		const packageDir = resolveTaskOutboxPackageDirectoryPath({
			workspaceId: input.sourceWorkspaceId,
			taskId: input.sourceTaskId,
			packageId: input.packageId,
		});
		const rawManifest = await readJsonFileIfExists(join(packageDir, MANIFEST_FILE_NAME));
		if (!rawManifest) {
			throw new Error(`来源 Outbox 包不存在：${input.sourceWorkspaceId}/${input.sourceTaskId}/${input.packageId}`);
		}
		const outboxManifest = fileExchangeOutboxManifestSchema.parse(rawManifest);
		const archivePath = join(packageDir, ARCHIVE_FILE_NAME);
		const { sha256 } = await computeFileSha256AndSize(archivePath);
		if (sha256 !== outboxManifest.archiveSha256) {
			throw new Error(`来源 Outbox 包完整性校验失败（SHA-256 不匹配）：${input.packageId}`);
		}

		return await this.ingestArchiveToTarget({
			archivePath,
			targetKind: input.targetKind,
			targetWorkspaceId: input.targetWorkspaceId,
			targetTaskId: input.targetTaskId,
			expectedTargetTaskIncarnationCreatedAtEpochMs: input.expectedTargetTaskIncarnationCreatedAtEpochMs,
			idempotencyNamespace: "local",
			idempotencyKey: input.idempotencyKey,
			label: outboxManifest.label,
			note: outboxManifest.note,
			pinned: input.pinned,
			skippedEntries: outboxManifest.skippedEntries,
			sourceAttribution: outboxManifest.sourceAttribution,
		});
	}

	async list(input: {
		workspaceId: string;
		taskId?: string | null;
		scope?: "task" | "workspace" | "all";
		peerGrantIdFilter?: string | null;
	}): Promise<{
		workspaceId: string;
		taskId: string | null;
		taskInbox: FileExchangeInboxManifest[];
		taskOutbox: FileExchangeOutboxManifest[];
		workspaceInbox: FileExchangeInboxManifest[];
	}> {
		await this.resolveWorkspaceOrThrow(input.workspaceId);
		const scope = input.scope ?? "all";
		const taskId = input.taskId ?? null;
		const filterPeerOwnedInbox = (entries: FileExchangeInboxManifest[]): FileExchangeInboxManifest[] => {
			if (!input.peerGrantIdFilter) return entries;
			return entries.filter(
				(entry) =>
					entry.sourceAttribution.originKind === "peer_instance" &&
					entry.sourceAttribution.peerGrantId === input.peerGrantIdFilter,
			);
		};
		const taskInbox =
			(scope === "task" || scope === "all") && taskId
				? filterPeerOwnedInbox(
						await readInboxManifestsUnderDirectory(
							resolveTaskInboxDirectoryPath({ workspaceId: input.workspaceId, taskId }),
						),
					)
				: [];
		const taskOutbox =
			(scope === "task" || scope === "all") && taskId
				? await readOutboxManifestsUnderDirectory(
						resolveTaskOutboxDirectoryPath({ workspaceId: input.workspaceId, taskId }),
					)
				: [];
		const workspaceInbox =
			scope === "workspace" || scope === "all"
				? filterPeerOwnedInbox(
						await readInboxManifestsUnderDirectory(resolveWorkspaceInboxBatchesDirectoryPath(input.workspaceId)),
					)
				: [];
		return {
			workspaceId: input.workspaceId,
			taskId,
			taskInbox,
			taskOutbox,
			workspaceInbox,
		};
	}

	async inspect(input: {
		workspaceId: string;
		entryId: string;
		taskId?: string | null;
		peerGrantIdFilter?: string | null;
	}): Promise<FileExchangeInboxManifest | FileExchangeOutboxManifest> {
		await this.resolveWorkspaceOrThrow(input.workspaceId);
		const canPeerReadInbox = (manifest: FileExchangeInboxManifest): boolean => {
			if (!input.peerGrantIdFilter) return true;
			return (
				manifest.sourceAttribution.originKind === "peer_instance" &&
				manifest.sourceAttribution.peerGrantId === input.peerGrantIdFilter
			);
		};
		if (input.taskId) {
			const taskInboxManifest = await readJsonFileIfExists(
				join(
					resolveTaskInboxBatchDirectoryPath({
						workspaceId: input.workspaceId,
						taskId: input.taskId,
						transferId: input.entryId,
					}),
					MANIFEST_FILE_NAME,
				),
			);
			if (taskInboxManifest) {
				const parsed = fileExchangeInboxManifestSchema.parse(taskInboxManifest);
				if (!canPeerReadInbox(parsed)) {
					throw new Error("无权查看非本授权写入的未发布 Inbox 记录。");
				}
				return parsed;
			}
			const taskOutboxManifest = await readJsonFileIfExists(
				join(
					resolveTaskOutboxPackageDirectoryPath({
						workspaceId: input.workspaceId,
						taskId: input.taskId,
						packageId: input.entryId,
					}),
					MANIFEST_FILE_NAME,
				),
			);
			if (taskOutboxManifest) {
				return fileExchangeOutboxManifestSchema.parse(taskOutboxManifest);
			}
		}
		const wsInboxManifest = await readJsonFileIfExists(
			join(resolveWorkspaceInboxBatchDirectoryPath(input.workspaceId, input.entryId), MANIFEST_FILE_NAME),
		);
		if (wsInboxManifest) {
			const parsed = fileExchangeInboxManifestSchema.parse(wsInboxManifest);
			if (!canPeerReadInbox(parsed)) {
				throw new Error("无权查看非本授权写入的未发布 Workspace Inbox 记录。");
			}
			return parsed;
		}
		throw new Error(`未找到对应的文件交换记录：${input.entryId}`);
	}

	async listTaskOutbox(input: {
		workspaceId: string;
		taskId: string;
	}): Promise<{ workspaceId: string; taskId: string; taskOutbox: FileExchangeOutboxManifest[] }> {
		await this.resolveWorkspaceOrThrow(input.workspaceId);
		const taskOutbox = await readOutboxManifestsUnderDirectory(
			resolveTaskOutboxDirectoryPath({ workspaceId: input.workspaceId, taskId: input.taskId }),
		);
		return {
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			taskOutbox,
		};
	}

	async getInboundTransferStatus(input: {
		workspaceId: string;
		idempotencyKey: string;
		peerGrantIdFilter?: string | null;
		targetKind?: FileExchangeTargetKind;
		targetTaskId?: string | null;
	}): Promise<{ found: boolean; manifest: FileExchangeInboxManifest | null }> {
		await this.resolveWorkspaceOrThrow(input.workspaceId);
		const normalizedKey = input.idempotencyKey.trim();
		if (!normalizedKey) return { found: false, manifest: null };
		const namespace = input.peerGrantIdFilter ? `peer:${input.peerGrantIdFilter}` : "local";
		const candidateNamespacedKeys: string[] = [];
		if (input.targetKind) {
			const scopeSegment = `${input.targetKind}:${input.targetKind === "task_inbox" ? (input.targetTaskId ?? "") : "workspace"}`;
			candidateNamespacedKeys.push(`${namespace}:${scopeSegment}:${normalizedKey}`);
		} else if (input.targetTaskId) {
			candidateNamespacedKeys.push(`${namespace}:task_inbox:${input.targetTaskId}:${normalizedKey}`);
		} else {
			candidateNamespacedKeys.push(`${namespace}:workspace_inbox:workspace:${normalizedKey}`);
		}
		candidateNamespacedKeys.push(`${namespace}:${normalizedKey}`);

		for (const namespacedKey of candidateNamespacedKeys) {
			const recordPath = resolveWorkspaceFileExchangeIdempotencyRecordPath(input.workspaceId, namespacedKey);
			const raw = await readJsonFileIfExists(recordPath).catch(() => null);
			if (!raw) continue;
			const parsed = fileExchangeInboxManifestSchema.safeParse(raw);
			if (!parsed.success) continue;
			if (input.targetKind && parsed.data.targetKind !== input.targetKind) continue;
			if (input.targetTaskId && parsed.data.taskId !== input.targetTaskId) continue;
			const landedExists = await stat(parsed.data.landedDirectoryPath)
				.then((info) => info.isDirectory())
				.catch(() => false);
			if (!landedExists) {
				await unlink(recordPath).catch(() => undefined);
				continue;
			}
			return { found: true, manifest: parsed.data };
		}
		// 若调用方仅按 idempotencyKey 查询（未指定 targetKind/targetTaskId），回退扫描当前项目的幂等目录并严格核对 grantId 与落盘存在性。
		const idempotencyRoot = resolveWorkspaceFileExchangeIdempotencyRootPath(input.workspaceId);
		const dirEntries = await readdir(idempotencyRoot).catch(() => []);
		for (const fileName of dirEntries) {
			if (!fileName.endsWith(".json")) continue;
			const recordPath = join(idempotencyRoot, fileName);
			const raw = await readJsonFileIfExists(recordPath).catch(() => null);
			if (!raw) continue;
			const parsed = fileExchangeInboxManifestSchema.safeParse(raw);
			if (!parsed.success) continue;
			if (parsed.data.idempotencyKey !== normalizedKey) continue;
			if (input.peerGrantIdFilter) {
				if (
					parsed.data.sourceAttribution.originKind !== "peer_instance" ||
					parsed.data.sourceAttribution.peerGrantId !== input.peerGrantIdFilter
				) {
					continue;
				}
			} else if (parsed.data.sourceAttribution.originKind === "peer_instance") {
				continue;
			}
			if (input.targetKind && parsed.data.targetKind !== input.targetKind) continue;
			if (input.targetTaskId && parsed.data.taskId !== input.targetTaskId) continue;
			const landedExists = await stat(parsed.data.landedDirectoryPath)
				.then((info) => info.isDirectory())
				.catch(() => false);
			if (!landedExists) {
				await unlink(recordPath).catch(() => undefined);
				continue;
			}
			return { found: true, manifest: parsed.data };
		}
		return { found: false, manifest: null };
	}

	getMaxTransferBytes(): number {
		return this.limits.maxTransferBytes;
	}

	async createStagingFilePath(prefix = "transfer"): Promise<string> {
		const stagingRoot = resolveFileExchangeStagingRootDirectoryPath();
		await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
		return join(stagingRoot, `${STAGING_PREFIX}${prefix}-${randomUUID()}.part`);
	}

	async packageLocalPathsToStagedPayload(input: {
		sourceWorkspaceId: string;
		sourcePaths: readonly string[];
		baseDirectory?: string;
		strictNoSkip?: boolean;
	}): Promise<{
		stagedPayloadPath: string;
		format: FileExchangePayloadFormat;
		singleFileRelativePath: string | null;
		payloadSha256: string;
		payloadBytes: number;
		skippedEntries: FileExchangeSkippedEntry[];
		cleanup: () => Promise<void>;
	}> {
		const sourceWorkspace = await this.resolveWorkspaceOrThrow(input.sourceWorkspaceId);
		const collected = await collectSourceFilesForFileExchange({
			sourcePaths: input.sourcePaths,
			baseDirectory: input.baseDirectory ?? sourceWorkspace.workspacePath,
			maxFiles: this.limits.maxFilesPerTransfer,
			maxTotalBytes: this.limits.maxExtractedBytes,
			strictNoSkip: input.strictNoSkip,
		});
		const stagedPayloadPath = await this.createStagingFilePath("outbound");
		try {
			const written = await writePortableFileSetArchive({
				outputPath: stagedPayloadPath,
				metadata: {
					kind: "kanban_file_exchange_outbound_transfer",
					schemaVersion: FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION,
					workspaceId: sourceWorkspace.workspaceId,
				},
				files: collected.files.map((file) => ({
					sourcePath: file.absolutePath,
					relativePath: file.relativePath,
				})),
				archiveFormatVersion: 2,
				compressionEncoding: selectPortableArchiveCompressionEncoding(),
				maximumTotalUncompressedBytes: this.limits.maxExtractedBytes,
			});
			if (written.byteLength > this.limits.maxTransferBytes) {
				throw new Error(
					`归档后体积超出单次传输上限（${Math.ceil(written.byteLength / 1024 / 1024)} MiB > ${Math.floor(this.limits.maxTransferBytes / 1024 / 1024)} MiB）。`,
				);
			}
			const { sha256: payloadSha256 } = await computeFileSha256AndSize(stagedPayloadPath);
			return {
				stagedPayloadPath,
				format: "kpa_archive",
				singleFileRelativePath: null,
				payloadSha256,
				payloadBytes: written.byteLength,
				skippedEntries: collected.skippedEntries,
				cleanup: async () => {
					await unlink(stagedPayloadPath).catch(() => undefined);
				},
			};
		} catch (error) {
			await unlink(stagedPayloadPath).catch(() => undefined);
			throw error;
		}
	}

	async resolveOutboxPackageForStream(input: { workspaceId: string; taskId: string; packageId: string }): Promise<{
		manifest: FileExchangeOutboxManifest;
		payloadPath: string;
		byteLength: number;
		format: FileExchangePayloadFormat;
		payloadSha256: string;
	}> {
		await this.resolveWorkspaceOrThrow(input.workspaceId);
		await assertManagedFileExchangeAncestorsContainNoSymlinks({
			workspaceId: input.workspaceId,
			taskId: input.taskId,
		});
		const packageDir = resolveTaskOutboxPackageDirectoryPath({
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			packageId: input.packageId,
		});
		const root = resolveWorkspaceFileExchangeRootDirectoryPath(input.workspaceId);
		const metadata = await resolveManagedRegularFile(root, join(packageDir, MANIFEST_FILE_NAME)).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			},
		);
		const rawManifest = metadata && (await readJsonFileIfExists(metadata.filePath));
		if (!rawManifest) throw new Error(`未找到指定的 Outbox 包：${input.packageId}`);
		const manifest = fileExchangeOutboxManifestSchema.parse(rawManifest);
		const payload = await resolveManagedRegularFile(root, join(packageDir, ARCHIVE_FILE_NAME));
		return {
			manifest,
			payloadPath: payload.filePath,
			byteLength: payload.byteLength,
			format: "kpa_archive",
			payloadSha256: manifest.archiveSha256,
		};
	}

	async resolveEntryFileForDownload(input: {
		workspaceId: string;
		scope: "task_inbox" | "task_outbox" | "workspace_inbox";
		taskId?: string | null;
		entryId: string;
		relativePath: string;
		peerGrantIdFilter?: string | null;
		metadataOnly?: boolean;
		signal?: AbortSignal;
	}): Promise<{
		filePath: string;
		byteLength: number;
		fileName: string;
		sha256: string;
		cleanup: () => Promise<void>;
	}> {
		input.signal?.throwIfAborted();
		const workspace = await this.resolveWorkspaceOrThrow(input.workspaceId);
		const normalizedRel = input.relativePath.trim().replace(/\\/gu, "/");
		validateRelativePathsForFileExchangeInbound([normalizedRel]);

		if (input.scope === "task_outbox") {
			if (!input.taskId) throw new Error("下载 task_outbox 文件时必须提供 taskId。");
			const outbox = await this.resolveOutboxPackageForStream({
				workspaceId: input.workspaceId,
				taskId: input.taskId,
				packageId: input.entryId,
			});
			const entry = outbox.manifest.files.find((item) => item.relativePath === normalizedRel);
			if (!entry) {
				throw new Error(`Outbox 包 ${input.entryId} 中不存在文件：${normalizedRel}`);
			}
			// HEAD 或仅查元数据时直接返回 manifest 中的精确长度与摘要，避免整包解压放大 I/O。
			if (input.metadataOnly) {
				return {
					filePath: "",
					byteLength: entry.byteLength,
					fileName: basename(normalizedRel),
					sha256: entry.sha256,
					cleanup: async () => undefined,
				};
			}
			// 以单次明文上限预留暂存空间，直到响应结束且文件已清理，避免分段请求叠加解压。
			input.signal?.throwIfAborted();
			const { instanceTotalQuotaBytes, maxExtractedBytes } = this.limits;
			const slots = Math.max(1, Math.floor(instanceTotalQuotaBytes / Math.max(1, maxExtractedBytes)));
			if (this.activeOutboxDownloads.size >= slots) {
				throw Object.assign(new Error("Outbox 下载暂存空间繁忙，请稍后重试。"), { code: "OUTBOX_DOWNLOAD_BUSY" });
			}
			const stagingRoot = resolveFileExchangeStagingRootDirectoryPath();
			const extractDir = join(stagingRoot, `${STAGING_PREFIX}download-${randomUUID()}`);
			this.activeOutboxDownloads.add(extractDir);
			const cleanup = async () => {
				await removeManagedDirectorySafely(extractDir).catch(() => undefined);
				this.activeOutboxDownloads.delete(extractDir);
			};
			try {
				await mkdir(extractDir, { recursive: true, mode: 0o700 });
				await extractPortableFileSetArchive({
					archivePath: outbox.payloadPath,
					targetRootDirectoryPath: extractDir,
					selectRelativePath: (path) => path === normalizedRel,
					signal: input.signal,
					existingFileWithDifferentContent: "reject",
					maximumTotalExtractedBytes: Math.min(entry.byteLength, maxExtractedBytes, instanceTotalQuotaBytes),
				});
				const extractedFilePath = join(extractDir, normalizedRel);
				const resolvedRoot = await realpath(extractDir);
				const resolvedTarget = await realpath(extractedFilePath);
				if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) {
					throw new Error("文件路径超出受管解压目录范围。");
				}
				const fileStat = await lstat(resolvedTarget);
				if (!fileStat.isFile() || fileStat.size !== entry.byteLength) {
					throw new Error("Outbox 文件与清单不符。");
				}
				input.signal?.throwIfAborted();
				return {
					filePath: resolvedTarget,
					byteLength: fileStat.size,
					fileName: basename(normalizedRel),
					sha256: entry.sha256,
					cleanup,
				};
			} catch (error) {
				await cleanup();
				throw error;
			}
		}

		// task_inbox 或 workspace_inbox
		const batchDir =
			input.scope === "task_inbox"
				? (() => {
						if (!input.taskId) throw new Error("下载 task_inbox 文件时必须提供 taskId。");
						return resolveTaskInboxBatchDirectoryPath({
							workspaceId: input.workspaceId,
							taskId: input.taskId,
							transferId: input.entryId,
						});
					})()
				: resolveWorkspaceInboxBatchDirectoryPath(input.workspaceId, input.entryId);
		await assertManagedFileExchangeAncestorsContainNoSymlinks({
			workspaceId: input.workspaceId,
			taskId: input.scope === "task_inbox" ? (input.taskId ?? undefined) : undefined,
		});
		const managedRoot = resolveWorkspaceFileExchangeRootDirectoryPath(input.workspaceId);
		const metadata = await resolveManagedRegularFile(managedRoot, join(batchDir, MANIFEST_FILE_NAME)).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			},
		);
		const rawManifest = metadata && (await readJsonFileIfExists(metadata.filePath));
		if (!rawManifest) {
			throw new Error(`未找到指定的 Inbox 批次：${input.entryId}`);
		}
		const manifest = fileExchangeInboxManifestSchema.parse(rawManifest);
		if (
			input.peerGrantIdFilter &&
			(manifest.sourceAttribution.originKind !== "peer_instance" ||
				manifest.sourceAttribution.peerGrantId !== input.peerGrantIdFilter)
		) {
			throw new Error("无权下载非本授权写入的未发布 Inbox 文件。");
		}
		const entry = manifest.files.find((item) => item.relativePath === normalizedRel);
		if (!entry) {
			throw new Error(`Inbox 批次 ${input.entryId} 中不存在文件：${normalizedRel}`);
		}
		if (manifest.targetKind !== input.scope || manifest.transferId !== input.entryId) {
			throw new Error("Inbox 批次与清单不符。");
		}
		// 项目合并后，受管目录随项目迁移，清单中的旧绝对路径不能作为读取依据。
		let root = managedRoot;
		let landedDir = join(batchDir, FILES_SUBDIRECTORY_NAME);
		if (
			manifest.storageMode === "workspace_inbox_repo_subdir" ||
			manifest.storageMode === "workspace_inbox_shadow_dir"
		) {
			const externalRoot =
				manifest.storageMode === "workspace_inbox_repo_subdir"
					? workspace.workspacePath
					: (await this.getWorkspaceInboxSettings(input.workspaceId)).shadowWorkspaceRootPath;
			if (
				input.scope !== "workspace_inbox" ||
				!externalRoot ||
				!(await lstat(externalRoot).catch(() => null))?.isDirectory()
			) {
				throw new Error("Workspace Inbox 根目录无效或为符号链接。");
			}
			root = await realpath(externalRoot);
			landedDir = manifest.landedDirectoryPath;
			if (basename(landedDir) !== manifest.transferId) throw new Error("Workspace Inbox 批次目录与清单不符。");
		}
		const file = await resolveManagedRegularFile(root, join(landedDir, normalizedRel));
		input.signal?.throwIfAborted();
		return {
			...file,
			fileName: basename(normalizedRel),
			sha256: entry.sha256,
			cleanup: async () => undefined,
		};
	}

	/**
	 * 自动 GC：清理超时半截暂存目录、已过 TTL 的未置顶条目，以及超出实例总配额时的最旧未置顶条目。
	 */
	async runGarbageCollection(nowEpochMs = this.now()): Promise<FileExchangeGarbageCollectionReport> {
		const report: FileExchangeGarbageCollectionReport = {
			removedExpiredCount: 0,
			removedQuotaEvictedCount: 0,
			removedStaleStagingCount: 0,
			freedBytes: 0,
		};
		const check = await assertManagedFileExchangeAncestorsContainNoSymlinks().catch(() => ({
			exists: false,
			rootRealPath: null,
		}));
		if (!check.exists || !check.rootRealPath) {
			return report;
		}

		// 1. 清理超时暂存目录
		const stagingRoot = resolveFileExchangeStagingRootDirectoryPath();
		const stagingEntries = await readdir(stagingRoot, { withFileTypes: true }).catch(() => []);
		for (const entry of stagingEntries) {
			if (!entry.name.startsWith(STAGING_PREFIX)) continue;
			const entryPath = join(stagingRoot, entry.name);
			const info = await lstat(entryPath).catch(() => null);
			if (!info || info.isSymbolicLink()) continue;
			if (nowEpochMs - info.mtimeMs >= this.limits.staleStagingTtlMs) {
				await removeManagedDirectorySafely(entryPath).catch(() => undefined);
				report.removedStaleStagingCount += 1;
			}
		}

		// 2. 扫描全部项目与任务的受管条目，清理已过期未置顶条目，并收集剩余条目的 LRU 列表。
		type LiveEntry =
			| { kind: "inbox"; manifest: FileExchangeInboxManifest; timestamp: number; bytes: number }
			| {
					kind: "outbox";
					manifest: FileExchangeOutboxManifest;
					bucketDir: string;
					timestamp: number;
					bytes: number;
			  };
		const liveEntries: LiveEntry[] = [];
		const workspacesRoot = resolveFileExchangeWorkspacesRootDirectoryPath();
		const workspaceDirs = await readdir(workspacesRoot, { withFileTypes: true }).catch(() => []);
		for (const wsEntry of workspaceDirs) {
			if (!wsEntry.isDirectory()) continue;
			const wsPath = join(workspacesRoot, wsEntry.name);
			const wsRealPath = await realpath(wsPath).catch(() => null);
			if (!wsRealPath || !isPathStrictlyInside(check.rootRealPath, wsRealPath)) continue;

			const wsBatchesDir = join(wsRealPath, "workspace-inbox", "batches");
			for (const manifest of await readInboxManifestsUnderDirectory(wsBatchesDir)) {
				if (!manifest.pinned && manifest.expiresAtEpochMs <= nowEpochMs) {
					await this.deleteInboxBatchDirectories(manifest).catch(() => undefined);
					report.removedExpiredCount += 1;
					report.freedBytes += manifest.totalBytes;
				} else {
					liveEntries.push({
						kind: "inbox",
						manifest,
						timestamp: manifest.receivedAtEpochMs,
						bytes: manifest.totalBytes,
					});
				}
			}

			const tasksRoot = join(wsRealPath, "tasks");
			const taskDirs = await readdir(tasksRoot, { withFileTypes: true }).catch(() => []);
			for (const taskEntry of taskDirs) {
				if (!taskEntry.isDirectory()) continue;
				const taskInboxDir = join(tasksRoot, taskEntry.name, "inbox");
				for (const manifest of await readInboxManifestsUnderDirectory(taskInboxDir)) {
					if (!manifest.pinned && manifest.expiresAtEpochMs <= nowEpochMs) {
						await this.deleteInboxBatchDirectories(manifest).catch(() => undefined);
						report.removedExpiredCount += 1;
						report.freedBytes += manifest.totalBytes;
					} else {
						liveEntries.push({
							kind: "inbox",
							manifest,
							timestamp: manifest.receivedAtEpochMs,
							bytes: manifest.totalBytes,
						});
					}
				}
				const taskOutboxDir = join(tasksRoot, taskEntry.name, "outbox");
				for (const manifest of await readOutboxManifestsUnderDirectory(taskOutboxDir)) {
					if (!manifest.pinned && manifest.expiresAtEpochMs <= nowEpochMs) {
						await removeManagedDirectorySafely(join(taskOutboxDir, manifest.packageId)).catch(() => undefined);
						report.removedExpiredCount += 1;
						report.freedBytes += manifest.archiveByteLength;
					} else {
						liveEntries.push({
							kind: "outbox",
							manifest,
							bucketDir: taskOutboxDir,
							timestamp: manifest.createdAtEpochMs,
							bytes: manifest.archiveByteLength,
						});
					}
				}
			}
		}

		// 3. 实例级总配额 LRU 回收（跳过 pinned 条目）
		let totalBytes = liveEntries.reduce((sum, item) => sum + item.bytes, 0);
		if (totalBytes > this.limits.instanceTotalQuotaBytes) {
			const evictable = liveEntries
				.filter((item) => !item.manifest.pinned)
				.sort((left, right) => left.timestamp - right.timestamp);
			for (const item of evictable) {
				if (totalBytes <= this.limits.instanceTotalQuotaBytes) break;
				if (item.kind === "inbox") {
					await this.deleteInboxBatchDirectories(item.manifest).catch(() => undefined);
				} else {
					await removeManagedDirectorySafely(join(item.bucketDir, item.manifest.packageId)).catch(() => undefined);
				}
				totalBytes -= item.bytes;
				report.removedQuotaEvictedCount += 1;
				report.freedBytes += item.bytes;
			}
		}

		return report;
	}
}

export function resolveManagedFileExchangeRootPathForDiagnostics(): string {
	return resolveFileExchangeRootDirectoryPath();
}
