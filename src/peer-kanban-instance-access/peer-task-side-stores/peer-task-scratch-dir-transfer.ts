// 任务受管暂存区（KANBAN_TASK_SCRATCH_DIR）的跨设备随迁与胶囊打包模块。
//
// 安全与配额边界：
// 1. 严格仅扫描 `<runtimeHome>/task-scratch/<workspaceId>/<taskId>` 下的普通文件，绝不跟软链，
//    绝不泛扫 OS `/tmp` 或 `/private/tmp/claude-*`。
// 2. 导出端与导入端双端强制执行 `MigrationCoverageExclusionPolicy`（含 `.env`/私钥/凭据硬排除与
//    `node_modules/` 等可重建目录排除）。
// 3. 软上限默认 64 MiB：按 mtimeMs 降序（同时间按路径升序）确定性纳入最新文件，超出软上限的旧文件跳过
//    并产出结构化 notice，绝不阻塞任务导出。

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import type {
	PeerTaskPortableArchiveCompressionEncoding,
	PeerTaskReleaseNotice,
} from "../../core/peer-task-claim-protocol-contract";
import {
	assertManagedScratchAncestorsContainNoSymlinks,
	ensureTaskScratchDirectory,
	resolveTaskScratchDirectoryPath,
} from "../../workspace/task-scratch-directory";
import {
	evaluateMigrationCoverageExclusion,
	type MigrationExclusionCategory,
} from "../migration-coverage-exclusion-policy";
import {
	DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES,
	extractPortableFileSetArchive,
	readPortableFileSetArchiveHeader,
	selectPortableArchiveCompressionEncoding,
	verifyPortableFileSetArchiveIntegrity,
	writePortableFileSetArchive,
} from "../peer-task-native-conversation/portable-file-set-archive";

export const PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL = "task_scratch_dir" as const;
export const DEFAULT_TASK_SCRATCH_DIR_SOFT_LIMIT_BYTES = 64 * 1024 * 1024;
const MAXIMUM_NOTICE_PATH_SAMPLES = 10;
const EMPTY_SCRATCH_DIR_FINGERPRINT_SHA256 = createHash("sha256").update("kanban-task-scratch-empty-v1").digest("hex");

export const peerTaskScratchDirArchiveMetadataSchema = z
	.object({
		schemaVersion: z.literal(1),
		kind: z.literal("kanban_task_scratch_dir"),
		sourceWorkspaceId: z.string().min(1),
		sourceTaskId: z.string().min(1),
		softLimitBytes: z.number().int().positive(),
		excludedFileCount: z.number().int().nonnegative().default(0),
		overflowSkippedFileCount: z.number().int().nonnegative().default(0),
	})
	.strip();
export type PeerTaskScratchDirArchiveMetadata = z.infer<typeof peerTaskScratchDirArchiveMetadataSchema>;

interface ScannedScratchCandidateFile {
	absolutePath: string;
	relativePath: string;
	byteLength: number;
	mtimeMs: number;
}

interface ScratchDirScanResult {
	includedFiles: ScannedScratchCandidateFile[];
	includedTotalBytes: number;
	overflowSkippedFiles: ScannedScratchCandidateFile[];
	overflowSkippedTotalBytes: number;
	excludedFiles: Array<{
		relativePath: string;
		category: MigrationExclusionCategory | "symlink_or_non_regular";
		rule: string;
	}>;
}

function isPathInsideOrEqual(rootRealPath: string, candidateRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function computeFileSha256(filePath: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(filePath)) {
		hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return hash.digest("hex");
}

async function scanTaskScratchDirectoryWithPolicy(input: {
	workspaceId: string;
	taskId: string;
	scratchDirectoryPath: string;
	softLimitBytes: number;
	maximumTotalUncompressedBytes: number;
}): Promise<ScratchDirScanResult> {
	const excludedFiles: ScratchDirScanResult["excludedFiles"] = [];
	const ancestorCheck = await assertManagedScratchAncestorsContainNoSymlinks({
		workspaceId: input.workspaceId,
		taskId: input.taskId,
	});
	if (!ancestorCheck.exists || !ancestorCheck.scratchRootRealPath) {
		return {
			includedFiles: [],
			includedTotalBytes: 0,
			overflowSkippedFiles: [],
			overflowSkippedTotalBytes: 0,
			excludedFiles,
		};
	}
	const rootStat = await lstat(input.scratchDirectoryPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!rootStat) {
		return {
			includedFiles: [],
			includedTotalBytes: 0,
			overflowSkippedFiles: [],
			overflowSkippedTotalBytes: 0,
			excludedFiles,
		};
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		excludedFiles.push({
			relativePath: ".",
			category: "symlink_or_non_regular",
			rule: "scratch_root_not_regular_directory",
		});
		return {
			includedFiles: [],
			includedTotalBytes: 0,
			overflowSkippedFiles: [],
			overflowSkippedTotalBytes: 0,
			excludedFiles,
		};
	}

	const rootRealPath = await realpath(input.scratchDirectoryPath);
	if (
		!isPathInsideOrEqual(ancestorCheck.scratchRootRealPath, rootRealPath) ||
		rootRealPath === ancestorCheck.scratchRootRealPath
	) {
		throw new Error("任务暂存目录解析路径越出受管根目录，拒绝扫描。");
	}
	const allowedCandidates: ScannedScratchCandidateFile[] = [];
	const stack: string[] = [""];

	while (stack.length > 0) {
		const relDir = stack.pop();
		if (relDir === undefined) continue;
		const absDir = relDir ? join(input.scratchDirectoryPath, ...relDir.split("/")) : input.scratchDirectoryPath;
		const dirEntries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
		for (const entry of dirEntries) {
			const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
			const absPath = join(absDir, entry.name);
			if (entry.isSymbolicLink()) {
				excludedFiles.push({
					relativePath: relPath,
					category: "symlink_or_non_regular",
					rule: "symlink_not_followed",
				});
				continue;
			}
			// 同时检查相对路径与（若命中系统外部 tmp 模式的）绝对路径。
			const relativeDecision = evaluateMigrationCoverageExclusion(relPath, {
				excludeRebuildableDependencies: true,
			});
			if (relativeDecision.excluded) {
				excludedFiles.push({
					relativePath: relPath,
					category: relativeDecision.category ?? "credentials_and_secrets",
					rule: relativeDecision.matchedRule ?? "policy_excluded",
				});
				continue;
			}
			if (entry.isDirectory()) {
				const dirReal = await realpath(absPath).catch(() => null);
				if (!dirReal || !isPathInsideOrEqual(rootRealPath, dirReal)) {
					excludedFiles.push({
						relativePath: relPath,
						category: "symlink_or_non_regular",
						rule: "directory_escapes_scratch_root",
					});
					continue;
				}
				stack.push(relPath);
				continue;
			}
			if (!entry.isFile()) {
				excludedFiles.push({
					relativePath: relPath,
					category: "symlink_or_non_regular",
					rule: "non_regular_file",
				});
				continue;
			}
			const fileStat = await lstat(absPath).catch(() => null);
			if (!fileStat?.isFile()) continue;
			allowedCandidates.push({
				absolutePath: absPath,
				relativePath: relPath,
				byteLength: fileStat.size,
				mtimeMs: fileStat.mtimeMs,
			});
		}
	}

	// 按 mtimeMs 降序（最新优先）、同时间按 relativePath 升序确定性挑选，遵守 64 MiB 软上限与总硬上限。
	allowedCandidates.sort((left, right) => {
		if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
		return left.relativePath.localeCompare(right.relativePath);
	});

	const effectiveLimitBytes = Math.min(input.softLimitBytes, input.maximumTotalUncompressedBytes);
	const includedFiles: ScannedScratchCandidateFile[] = [];
	const overflowSkippedFiles: ScannedScratchCandidateFile[] = [];
	let includedTotalBytes = 0;
	let overflowSkippedTotalBytes = 0;

	for (const candidate of allowedCandidates) {
		if (includedTotalBytes + candidate.byteLength <= effectiveLimitBytes) {
			includedFiles.push(candidate);
			includedTotalBytes += candidate.byteLength;
		} else {
			overflowSkippedFiles.push(candidate);
			overflowSkippedTotalBytes += candidate.byteLength;
		}
	}

	// 写入归档时按 relativePath 升序，确保归档字节和内容指纹确定性。
	includedFiles.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
	excludedFiles.sort((left, right) => left.relativePath.localeCompare(right.relativePath));

	return {
		includedFiles,
		includedTotalBytes,
		overflowSkippedFiles,
		overflowSkippedTotalBytes,
		excludedFiles,
	};
}

function buildScratchDirNotices(scan: ScratchDirScanResult, softLimitBytes: number): PeerTaskReleaseNotice[] {
	const notices: PeerTaskReleaseNotice[] = [];
	if (scan.excludedFiles.length > 0) {
		const categories = [...new Set(scan.excludedFiles.map((item) => item.category))].sort();
		const samplePaths = scan.excludedFiles.slice(0, MAXIMUM_NOTICE_PATH_SAMPLES).map((item) => item.relativePath);
		const moreSuffix =
			scan.excludedFiles.length > samplePaths.length
				? ` 等共 ${scan.excludedFiles.length} 项`
				: `（共 ${scan.excludedFiles.length} 项）`;
		notices.push({
			code: "task_scratch_dir_excluded_files",
			sideStoreName: PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
			message: `受管暂存区（KANBAN_TASK_SCRATCH_DIR）已按安全与覆盖排除策略硬排除 ${samplePaths.join(", ")}${moreSuffix}（类别：${categories.join(", ")}）。`,
		});
	}
	if (scan.overflowSkippedFiles.length > 0) {
		const softLimitMiB = Math.max(1, Math.round(softLimitBytes / (1024 * 1024)));
		const skippedMiB = (scan.overflowSkippedTotalBytes / (1024 * 1024)).toFixed(2);
		notices.push({
			code: "task_scratch_dir_soft_limit_exceeded",
			sideStoreName: PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
			message: `受管暂存区超出 ${softLimitMiB} MiB 软上限：已按最新优先保留 ${scan.includedFiles.length} 个文件，跳过较旧的 ${scan.overflowSkippedFiles.length} 个文件（约 ${skippedMiB} MiB）。`,
		});
	}
	return notices;
}

export function computeContentFingerprintFromFileEntries(
	entries: ReadonlyArray<{ relativePath: string; byteLength: number; sha256: string }>,
): string {
	if (entries.length === 0) return EMPTY_SCRATCH_DIR_FINGERPRINT_SHA256;
	const sorted = [...entries].sort((left, right) => left.relativePath.localeCompare(right.relativePath));
	const hash = createHash("sha256");
	hash.update("kanban-task-scratch-v1\n");
	for (const entry of sorted) {
		hash.update(`${entry.relativePath}\u0000${entry.byteLength}\u0000${entry.sha256}\n`);
	}
	return hash.digest("hex");
}

export async function computePeerTaskScratchDirContentFingerprint(input: {
	workspaceId: string;
	taskId: string;
	softLimitBytes?: number;
	maximumTotalUncompressedBytes?: number;
}): Promise<string> {
	const scratchDirectoryPath = resolveTaskScratchDirectoryPath({
		workspaceId: input.workspaceId,
		taskId: input.taskId,
	});
	const scan = await scanTaskScratchDirectoryWithPolicy({
		workspaceId: input.workspaceId,
		taskId: input.taskId,
		scratchDirectoryPath,
		softLimitBytes: input.softLimitBytes ?? DEFAULT_TASK_SCRATCH_DIR_SOFT_LIMIT_BYTES,
		maximumTotalUncompressedBytes:
			input.maximumTotalUncompressedBytes ?? DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES,
	});
	if (scan.includedFiles.length === 0) return EMPTY_SCRATCH_DIR_FINGERPRINT_SHA256;
	const hashedEntries = await Promise.all(
		scan.includedFiles.map(async (file) => ({
			relativePath: file.relativePath,
			byteLength: file.byteLength,
			sha256: await computeFileSha256(file.absolutePath),
		})),
	);
	return computeContentFingerprintFromFileEntries(hashedEntries);
}

export interface ExportPeerTaskScratchDirArchiveResult {
	exported: boolean;
	archiveByteLength: number;
	uncompressedByteLength: number;
	includedFileCount: number;
	excludedFileCount: number;
	overflowSkippedFileCount: number;
	contentFingerprintSha256: string;
	notices: PeerTaskReleaseNotice[];
}

export async function exportPeerTaskScratchDirArchive(input: {
	workspaceId: string;
	taskId: string;
	outputPath: string;
	softLimitBytes?: number;
	archiveFormatVersion?: 1 | 2;
	compressionEncoding?: PeerTaskPortableArchiveCompressionEncoding;
	maximumTotalUncompressedBytes?: number;
}): Promise<ExportPeerTaskScratchDirArchiveResult> {
	const softLimitBytes = input.softLimitBytes ?? DEFAULT_TASK_SCRATCH_DIR_SOFT_LIMIT_BYTES;
	const maximumTotalUncompressedBytes =
		input.maximumTotalUncompressedBytes ?? DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES;
	const scratchDirectoryPath = resolveTaskScratchDirectoryPath({
		workspaceId: input.workspaceId,
		taskId: input.taskId,
	});
	const scan = await scanTaskScratchDirectoryWithPolicy({
		workspaceId: input.workspaceId,
		taskId: input.taskId,
		scratchDirectoryPath,
		softLimitBytes,
		maximumTotalUncompressedBytes,
	});
	const notices = buildScratchDirNotices(scan, softLimitBytes);
	if (scan.includedFiles.length === 0) {
		return {
			exported: false,
			archiveByteLength: 0,
			uncompressedByteLength: 0,
			includedFileCount: 0,
			excludedFileCount: scan.excludedFiles.length,
			overflowSkippedFileCount: scan.overflowSkippedFiles.length,
			contentFingerprintSha256: EMPTY_SCRATCH_DIR_FINGERPRINT_SHA256,
			notices,
		};
	}

	const metadata: PeerTaskScratchDirArchiveMetadata = {
		schemaVersion: 1,
		kind: "kanban_task_scratch_dir",
		sourceWorkspaceId: input.workspaceId,
		sourceTaskId: input.taskId,
		softLimitBytes,
		excludedFileCount: scan.excludedFiles.length,
		overflowSkippedFileCount: scan.overflowSkippedFiles.length,
	};
	const archiveFormatVersion = input.archiveFormatVersion ?? 2;
	const written = await writePortableFileSetArchive({
		outputPath: input.outputPath,
		metadata,
		files: scan.includedFiles.map((file) => ({
			sourcePath: file.absolutePath,
			relativePath: file.relativePath,
		})),
		archiveFormatVersion,
		...(archiveFormatVersion === 2
			? { compressionEncoding: input.compressionEncoding ?? selectPortableArchiveCompressionEncoding() }
			: {}),
		maximumTotalUncompressedBytes,
	});
	const contentFingerprintSha256 = computeContentFingerprintFromFileEntries(written.header.files);
	return {
		exported: true,
		archiveByteLength: written.byteLength,
		uncompressedByteLength: scan.includedTotalBytes,
		includedFileCount: scan.includedFiles.length,
		excludedFileCount: scan.excludedFiles.length,
		overflowSkippedFileCount: scan.overflowSkippedFiles.length,
		contentFingerprintSha256,
		notices,
	};
}

export interface InspectScratchArchivePolicyComplianceResult {
	metadata: PeerTaskScratchDirArchiveMetadata;
	excludedEntries: Array<{ relativePath: string; category: MigrationExclusionCategory; rule: string }>;
	totalUncompressedBytes: number;
}

export async function inspectPeerTaskScratchDirArchivePolicyCompliance(
	archivePath: string,
): Promise<InspectScratchArchivePolicyComplianceResult> {
	const { header } = await readPortableFileSetArchiveHeader(archivePath);
	const metadata = peerTaskScratchDirArchiveMetadataSchema.parse(header.metadata);
	const excludedEntries: InspectScratchArchivePolicyComplianceResult["excludedEntries"] = [];
	let totalUncompressedBytes = 0;
	for (const file of header.files) {
		totalUncompressedBytes += file.byteLength;
		const decision = evaluateMigrationCoverageExclusion(file.relativePath, {
			excludeRebuildableDependencies: true,
		});
		if (decision.excluded) {
			excludedEntries.push({
				relativePath: file.relativePath,
				category: decision.category ?? "credentials_and_secrets",
				rule: decision.matchedRule ?? "policy_excluded",
			});
		}
	}
	return { metadata, excludedEntries, totalUncompressedBytes };
}

export interface ImportPeerTaskScratchDirArchiveResult {
	targetScratchDirectoryPath: string;
	writtenFileCount: number;
	alreadyPresentFileCount: number;
	skippedDifferentFileCount: number;
	rejectedByPolicyRelativePaths: string[];
	notices: PeerTaskReleaseNotice[];
}

export async function importPeerTaskScratchDirArchive(input: {
	archivePath: string;
	targetWorkspaceId: string;
	targetTaskId: string;
	maximumTotalUncompressedBytes?: number;
}): Promise<ImportPeerTaskScratchDirArchiveResult> {
	const compliance = await inspectPeerTaskScratchDirArchivePolicyCompliance(input.archivePath);
	const rejectedByPolicySet = new Set(compliance.excludedEntries.map((item) => item.relativePath));
	const rejectedByPolicyRelativePaths = [...rejectedByPolicySet].sort();
	const notices: PeerTaskReleaseNotice[] = [];
	if (rejectedByPolicyRelativePaths.length > 0) {
		const sample = rejectedByPolicyRelativePaths.slice(0, MAXIMUM_NOTICE_PATH_SAMPLES).join(", ");
		notices.push({
			code: "task_scratch_dir_import_excluded_files",
			sideStoreName: PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
			message: `导入受管暂存区时拦截了违反凭据/排除策略的条目（共 ${rejectedByPolicyRelativePaths.length} 项：${sample}），未落盘。`,
		});
	}
	const targetScratchDirectoryPath = await ensureTaskScratchDirectory({
		workspaceId: input.targetWorkspaceId,
		taskId: input.targetTaskId,
	});
	// 若全部条目均违反策略，仍需先核验归档完整性与明文上限再返回，避免截断或损坏归档被静默吞过。
	const maxBytes = input.maximumTotalUncompressedBytes ?? DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES;
	if (
		rejectedByPolicySet.size > 0 &&
		rejectedByPolicySet.size === (await readPortableFileSetArchiveHeader(input.archivePath)).header.files.length
	) {
		await verifyPortableFileSetArchiveIntegrity({
			archivePath: input.archivePath,
			maximumTotalExtractedBytes: maxBytes,
		});
		return {
			targetScratchDirectoryPath,
			writtenFileCount: 0,
			alreadyPresentFileCount: 0,
			skippedDifferentFileCount: 0,
			rejectedByPolicyRelativePaths,
			notices,
		};
	}
	const extracted = await extractPortableFileSetArchive({
		archivePath: input.archivePath,
		targetRootDirectoryPath: targetScratchDirectoryPath,
		existingFileWithDifferentContent: "skip",
		maximumTotalExtractedBytes: maxBytes,
		selectRelativePath: (relativePath) => !rejectedByPolicySet.has(relativePath),
	});
	return {
		targetScratchDirectoryPath,
		writtenFileCount: extracted.writtenRelativePaths.length,
		alreadyPresentFileCount: extracted.alreadyPresentRelativePaths.length,
		skippedDifferentFileCount: extracted.skippedDifferentRelativePaths.length,
		rejectedByPolicyRelativePaths,
		notices,
	};
}
