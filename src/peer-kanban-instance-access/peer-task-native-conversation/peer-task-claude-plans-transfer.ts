// 跨实例认领的 Plan 文件双写迁移与本机 Canonical Plan Store（根治 9866d 中 37 卡仅 3 卡可读 Plan）：
//
// 1. 导出（A 侧）：只采集本卡绑定会话明确引用的 Plan 文件（ExitPlanMode、Write/Edit/Read 引用、文本中的
//    ~/.claude/plans/*.md 或工作树 .plan/*.md，以及回退交接提取的完整计划正文），绝不整目录倾倒 ~/.claude/plans/。
//    严格限制：只收普通文件、不跟软链、验证 realpath 归属、单文件 <= 8 MiB、单卡 <= 32 MiB、遵循负向排除策略。
// 2. 导入（B 侧）：双写落位——
//    - 来源于 ~/.claude/plans/ 的文件落到目标机 ~/.claude/plans/（同内容跳过、异内容保留目标不覆盖）；
//    - 全部随迁 Plan 均落入本机 Canonical Plan Store：
//      `<runtimeHome>/task-canonical-plans/<workspaceId>/<taskId>/<taskIncarnationCreatedAtEpochMs>/`
//      并维护 index.json，供看板「主会话 Plan」下载在跨机路径换名或会话回落时零丢失读取。

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { PeerTaskPortableArchiveCompressionEncoding } from "../../core/peer-task-claim-protocol-contract";
import { lockedFileSystem } from "../../fs/locked-file-system";
import { getRuntimeHomePath } from "../../state/runtime-home-path";
import {
	isClaudePlansPathReference,
	resolveCrossInstancePlanSourcePathCandidates,
} from "../../task-file-downloads/task-main-session-plan";
import { isPathExcludedByMigrationCoveragePolicy } from "../migration-coverage-exclusion-policy";
import {
	copyFilePreferringClone,
	extractPortableFileSetArchive,
	readPortableFileSetArchiveHeader,
	writePortableFileSetArchive,
} from "./portable-file-set-archive";

export const PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL = "task_plans_and_claude_plans";
export const MAXIMUM_SINGLE_TASK_PLAN_FILE_BYTES = 8 * 1024 * 1024;
export const MAXIMUM_TASK_PLANS_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAXIMUM_CLAUDE_PLAN_TRANSCRIPT_SCAN_LINES = 50_000;

export const taskCanonicalPlanOriginKindSchema = z.enum(["claude_plans", "worktree_plan", "inline_markdown"]);
export type TaskCanonicalPlanOriginKind = z.infer<typeof taskCanonicalPlanOriginKindSchema>;

const taskPlansArchiveEntryMetadataSchema = z
	.object({
		archiveRelativePath: z.string().min(1).max(512),
		originKind: taskCanonicalPlanOriginKindSchema,
		originalPath: z.string().max(2048).nullable(),
		fileName: z.string().min(1).max(255),
	})
	.strict();

const taskPlansArchiveMetadataSchema = z
	.object({
		schemaVersion: z.literal(1),
		entries: z.array(taskPlansArchiveEntryMetadataSchema).max(200),
	})
	.strict();

export const taskCanonicalPlanIndexEntrySchema = z.object({
	fileName: z.string().min(1).max(255),
	canonicalRelativePath: z.string().min(1).max(512),
	originKind: taskCanonicalPlanOriginKindSchema,
	originalPath: z.string().max(2048).nullable(),
	// 来源于 ~/.claude/plans/ 的相对子路径（如 `first/shared.md`），确保 A→B→C 多跳时保留原始子目录结构。
	claudePlansRelativePath: z.string().min(1).max(512).optional(),
	sha256: z.string().regex(/^[0-9a-f]{64}$/u),
	byteLength: z.number().int().nonnegative(),
	recordedAtEpochMs: z.number().int().nonnegative(),
});
export type TaskCanonicalPlanIndexEntry = z.infer<typeof taskCanonicalPlanIndexEntrySchema>;

const taskCanonicalPlanIndexSchema = z.object({
	schemaVersion: z.literal(1),
	entries: z.array(taskCanonicalPlanIndexEntrySchema).max(200),
});

export interface ResolvedTaskCanonicalPlanEntry extends TaskCanonicalPlanIndexEntry {
	canonicalAbsolutePath: string;
}

export function claudePlansDirectoryPath(): string {
	return join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "plans");
}

function encodeSafeStoreSegment(raw: string, fieldName: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("\0")) {
		throw new Error(`Canonical Plan Store ${fieldName} 不合法。`);
	}
	return encodeURIComponent(trimmed);
}

export function taskCanonicalPlanStoreDirectoryPath(input: {
	workspaceId: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
}): string {
	return join(
		getRuntimeHomePath(),
		"task-canonical-plans",
		encodeSafeStoreSegment(input.workspaceId, "workspaceId"),
		encodeSafeStoreSegment(input.taskId, "taskId"),
		String(Math.max(0, Math.trunc(input.taskIncarnationCreatedAtEpochMs))),
	);
}

function isPathStrictlyInsideDirectory(rootRealPath: string, candidateRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function sanitizePlanFileName(rawName: string, fallback: string): string {
	const base = basename(rawName)
		.replace(/[/\\\0]/gu, "")
		.trim();
	if (!base || base === "." || base === "..") return fallback;
	return base.slice(0, 180);
}

function isRepoReferenceDocsPlanPath(candidate: string): boolean {
	return /(?:^|[/\\])\.plan[/\\]docs[/\\]/u.test(candidate);
}

function extractCandidatePlanPathsFromText(text: string, normalizedClaudePlansRoot?: string | null): string[] {
	const paths: string[] = [];
	for (const match of text.matchAll(
		/\]\(([^)\n]+\.md)\)|`([^`\n]+\.md)`|((?:\/[\w.\-~/]+|\.plan\/)[^\s`"<>]*\.md)/gu,
	)) {
		const candidate = match[1] ?? match[2] ?? match[3];
		if (!candidate || isRepoReferenceDocsPlanPath(candidate)) continue;
		const normalized = candidate.replaceAll("\\", "/");
		if (
			(normalizedClaudePlansRoot && normalized.startsWith(`${normalizedClaudePlansRoot}/`)) ||
			/\/\.?claude\/plans\//u.test(normalized) ||
			/(?:^|\/)\.plan\//u.test(normalized) ||
			/\/plans\//u.test(normalized)
		) {
			paths.push(candidate);
		}
	}
	return paths;
}

function expandHomeShorthand(rawPath: string): string {
	if (rawPath.startsWith("~/")) {
		return join(homedir(), rawPath.slice(2));
	}
	return rawPath;
}

function collectCandidatePathsFromJsonNode(
	node: unknown,
	results: Set<string>,
	normalizedClaudePlansRoot?: string | null,
	depth = 0,
): void {
	if (depth > 8 || node === null || node === undefined) return;
	if (typeof node === "string") {
		if (node.includes(".md")) {
			for (const extracted of extractCandidatePlanPathsFromText(node, normalizedClaudePlansRoot)) {
				results.add(extracted);
			}
		}
		return;
	}
	if (Array.isArray(node)) {
		for (const item of node) collectCandidatePathsFromJsonNode(item, results, normalizedClaudePlansRoot, depth + 1);
		return;
	}
	if (typeof node !== "object") return;
	const record = node as Record<string, unknown>;
	const toolName = typeof record.name === "string" ? record.name : "";
	const input = record.input && typeof record.input === "object" ? (record.input as Record<string, unknown>) : null;
	if (input) {
		const rawFilePath = input.file_path ?? input.filePath ?? input.planFilePath ?? input.path;
		if (typeof rawFilePath === "string" && rawFilePath.trim().endsWith(".md")) {
			const trimmed = rawFilePath.trim();
			const normalized = trimmed.replaceAll("\\", "/");
			const isExitPlanMode = /(?:^|\.)ExitPlanMode$/u.test(toolName);
			if (
				isExitPlanMode ||
				(normalizedClaudePlansRoot && normalized.startsWith(`${normalizedClaudePlansRoot}/`)) ||
				/[/\\]\.claude[/\\]plans[/\\]/u.test(trimmed) ||
				/[/\\]plans[/\\][^/\\]+\.md$/u.test(trimmed) ||
				(/(?:^|[/\\])\.plan[/\\]/u.test(trimmed) && !isRepoReferenceDocsPlanPath(trimmed))
			) {
				results.add(trimmed);
			}
		}
	}
	for (const value of Object.values(record)) {
		collectCandidatePathsFromJsonNode(value, results, normalizedClaudePlansRoot, depth + 1);
	}
}

/**
 * 扫描绑定会话的转录文件，只提取本会话明确引用的 Plan 文件路径（~/.claude/plans/*.md、自定义 CLAUDE_CONFIG_DIR/plans/*.md 或工作树内 .plan/*.md）。
 */
export async function collectReferencedPlanFilePathsFromTranscripts(
	transcriptFilePaths: readonly string[],
	claudePlansRootDirectoryPath?: string,
): Promise<string[]> {
	const effectiveClaudePlansRoot = claudePlansRootDirectoryPath ?? claudePlansDirectoryPath();
	const normalizedClaudePlansRoot = effectiveClaudePlansRoot.replaceAll("\\", "/").replace(/\/+$/u, "");
	const results = new Set<string>();
	for (const transcriptFilePath of transcriptFilePaths) {
		const stream = createReadStream(transcriptFilePath, { encoding: "utf8" });
		const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
		let lineCount = 0;
		try {
			for await (const line of lines) {
				lineCount += 1;
				if (lineCount > MAXIMUM_CLAUDE_PLAN_TRANSCRIPT_SCAN_LINES) break;
				if (!line.includes(".md") && !line.includes("ExitPlanMode")) continue;
				try {
					const parsed: unknown = JSON.parse(line);
					collectCandidatePathsFromJsonNode(parsed, results, normalizedClaudePlansRoot);
				} catch {
					for (const extracted of extractCandidatePlanPathsFromText(line, normalizedClaudePlansRoot)) {
						results.add(extracted);
					}
				}
			}
		} catch {
			// 单个不可读转录跳过，不影响其他会话采集。
		} finally {
			lines.close();
			stream.destroy();
		}
	}
	return [...results];
}

async function computeFileSha256(filePath: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(filePath)) {
		hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return hash.digest("hex");
}

function sanitizePortableSubpath(rawRelativePath: string, fallbackFileName: string): string {
	const segments = rawRelativePath
		.split(/[\\/]/u)
		.map((segment) => segment.replace(/\0/gu, "").trim())
		.filter((segment) => segment.length > 0 && segment !== "." && segment !== "..");
	if (segments.length === 0) return fallbackFileName;
	return segments
		.map((segment, index) => (index === segments.length - 1 ? segment.slice(0, 180) : segment.slice(0, 120)))
		.join("/");
}

// A 侧导出：把本任务会话引用的 Claude Plan、已有 Canonical Plan Store 副本（支持 A→B→C 多跳）、
// 工作树 .plan 文件与回退计划正文打进可移植文件集。
export async function exportPeerTaskPlansArchive(input: {
	transcriptFilePaths: readonly string[];
	worktreePath: string;
	fallbackInlinePlanMarkdown?: string | null;
	outputPath: string;
	scratchDirectoryPath: string;
	maximumBytes: number;
	archiveFormatVersion?: 1 | 2;
	compressionEncoding?: PeerTaskPortableArchiveCompressionEncoding;
	claudePlansRootDirectoryPath?: string;
	sourceWorkspaceId?: string;
	sourceTaskId?: string;
	sourceTaskIncarnationCreatedAtEpochMs?: number;
	recordedOtherInstanceWorkspacePaths?: readonly string[];
}): Promise<{ byteLength: number; fileCount: number } | null> {
	const effectiveLimit = Math.min(MAXIMUM_TASK_PLANS_ARCHIVE_BYTES, Math.max(0, input.maximumBytes));
	if (effectiveLimit === 0) return null;
	const claudePlansRoot = input.claudePlansRootDirectoryPath ?? claudePlansDirectoryPath();
	const claudePlansRealRoot = await realpath(claudePlansRoot).catch(() => null);
	const worktreeRealRoot = await realpath(input.worktreePath).catch(() => null);
	const candidatePaths = await collectReferencedPlanFilePathsFromTranscripts(
		input.transcriptFilePaths,
		claudePlansRoot,
	);
	const existingCanonicalEntries =
		input.sourceWorkspaceId && input.sourceTaskId && input.sourceTaskIncarnationCreatedAtEpochMs !== undefined
			? await readTaskCanonicalPlanStoreIndex({
					workspaceId: input.sourceWorkspaceId,
					taskId: input.sourceTaskId,
					taskIncarnationCreatedAtEpochMs: input.sourceTaskIncarnationCreatedAtEpochMs,
				})
			: [];
	const canonicalByOriginalPath = new Map<string, ResolvedTaskCanonicalPlanEntry>();
	const canonicalClaudePlansBySubpath = new Map<string, ResolvedTaskCanonicalPlanEntry>();
	const canonicalClaudePlansByFileName = new Map<string, ResolvedTaskCanonicalPlanEntry>();
	for (const canonicalEntry of existingCanonicalEntries) {
		if (canonicalEntry.originalPath) {
			canonicalByOriginalPath.set(canonicalEntry.originalPath, canonicalEntry);
		}
		if (canonicalEntry.originKind === "claude_plans") {
			if (canonicalEntry.claudePlansRelativePath) {
				canonicalClaudePlansBySubpath.set(canonicalEntry.claudePlansRelativePath, canonicalEntry);
			}
			canonicalClaudePlansByFileName.set(canonicalEntry.fileName, canonicalEntry);
		}
	}

	const extractClaudePlansSubpath = (rawPath: string | null): string | null => {
		if (!rawPath) return null;
		const normalized = rawPath.replaceAll("\\", "/");
		const markerIndex = normalized.lastIndexOf("/plans/");
		if (markerIndex >= 0) {
			const tail = normalized.slice(markerIndex + "/plans/".length).replace(/^\/+/u, "");
			return tail.length > 0 ? tail : null;
		}
		if (claudePlansRoot) {
			const normalizedRoot = claudePlansRoot.replaceAll("\\", "/").replace(/\/+$/u, "");
			if (normalized.startsWith(`${normalizedRoot}/`)) {
				const tail = normalized.slice(normalizedRoot.length + 1).replace(/^\/+/u, "");
				return tail.length > 0 ? tail : null;
			}
		}
		return null;
	};

	const files: Array<{ sourcePath: string; relativePath: string }> = [];
	const entriesMetadata: Array<z.infer<typeof taskPlansArchiveEntryMetadataSchema>> = [];
	const seenRealPaths = new Set<string>();
	const exportedSha256s = new Set<string>();
	const exportedCanonicalKeys = new Set<string>();
	const usedArchivePaths = new Set<string>();
	let totalBytes = 0;

	const allocateArchivePath = (preferredPath: string, fallbackFileName: string): string => {
		if (!usedArchivePaths.has(preferredPath)) {
			usedArchivePaths.add(preferredPath);
			return preferredPath;
		}
		let counter = entriesMetadata.length + 1;
		for (;;) {
			const candidate = `canonical-plans/${String(counter).padStart(3, "0")}-${fallbackFileName}`;
			if (!usedArchivePaths.has(candidate)) {
				usedArchivePaths.add(candidate);
				return candidate;
			}
			counter += 1;
		}
	};

	for (const rawCandidate of candidatePaths) {
		if (!rawCandidate || rawCandidate.includes("\0") || /^https?:/iu.test(rawCandidate)) continue;
		const expanded = expandHomeShorthand(rawCandidate);
		const literalResolved = isAbsolute(expanded) ? resolve(expanded) : resolve(input.worktreePath, expanded);
		const isClaudePlanRef = isClaudePlansPathReference(expanded, claudePlansRoot);

		// 跨机多跳（A→B→C）支持：
		// 对来自 ~/.claude/plans/ 的引用，若本机任务专属 Canonical Plan Store 已有对应规范副本，
		// 必须跳过全局 ~/.claude/plans/（含同路径字面命中），统一交由下方任务专属规范副本导出，
		// 避免 A/B 根路径相同且 B 存在无关任务同名文件时把无关计划泄露到 C。
		const claudeSubpath = isClaudePlanRef ? extractClaudePlansSubpath(expanded) : null;
		const hasTaskScopedCanonicalForClaudeRef =
			isClaudePlanRef &&
			(canonicalByOriginalPath.has(rawCandidate) ||
				canonicalByOriginalPath.has(expanded) ||
				(claudeSubpath !== null && canonicalClaudePlansBySubpath.has(claudeSubpath)) ||
				canonicalClaudePlansByFileName.has(basename(expanded)));
		const resolutionCandidates: string[] = [];
		if (!(hasTaskScopedCanonicalForClaudeRef && isClaudePlansPathReference(literalResolved, claudePlansRoot))) {
			resolutionCandidates.push(literalResolved);
		}
		const remappedCandidates = resolveCrossInstancePlanSourcePathCandidates({
			sourceReference: expanded,
			localWorkspacePath: input.worktreePath,
			recordedOtherInstanceWorkspacePaths: input.recordedOtherInstanceWorkspacePaths,
			localClaudePlansDirectoryPath: claudePlansRoot,
		});
		for (const candidatePath of remappedCandidates) {
			if (candidatePath === literalResolved) continue;
			if (hasTaskScopedCanonicalForClaudeRef && isClaudePlansPathReference(candidatePath, claudePlansRoot)) {
				continue;
			}
			resolutionCandidates.push(candidatePath);
		}

		let matchedPath: string | null = null;
		let statInfo: Awaited<ReturnType<typeof lstat>> | null = null;
		for (const candidatePath of resolutionCandidates) {
			try {
				const candidateStat = await lstat(candidatePath);
				if (candidateStat.isFile()) {
					matchedPath = candidatePath;
					statInfo = candidateStat;
					break;
				}
			} catch {
				// 尝试下一个重映射候选路径。
			}
		}
		if (!matchedPath || !statInfo) continue;
		if (statInfo.size <= 0 || statInfo.size > MAXIMUM_SINGLE_TASK_PLAN_FILE_BYTES) continue;
		const actualRealPath = await realpath(matchedPath).catch(() => null);
		if (!actualRealPath || seenRealPaths.has(actualRealPath)) continue;

		let originKind: TaskCanonicalPlanOriginKind | null = null;
		let relativeInsideRoot: string | null = null;
		if (claudePlansRealRoot && isPathStrictlyInsideDirectory(claudePlansRealRoot, actualRealPath)) {
			originKind = "claude_plans";
			relativeInsideRoot = relative(claudePlansRealRoot, actualRealPath);
		} else if (worktreeRealRoot && isPathStrictlyInsideDirectory(worktreeRealRoot, actualRealPath)) {
			originKind = "worktree_plan";
			relativeInsideRoot = relative(worktreeRealRoot, actualRealPath);
		}
		if (!originKind || !relativeInsideRoot) continue;
		// 对已确认位于受信任根目录内的相对路径套用负向排除策略，避免受测/受管 HOME 位于 TMPDIR 下时被误拦。
		if (isPathExcludedByMigrationCoveragePolicy(relativeInsideRoot)) continue;

		if (totalBytes + statInfo.size > effectiveLimit) continue;
		const sha256 = await computeFileSha256(actualRealPath);
		seenRealPaths.add(actualRealPath);
		exportedSha256s.add(sha256);
		exportedCanonicalKeys.add(`${sha256}\u0000${originKind}\u0000${rawCandidate}`);
		totalBytes += statInfo.size;

		const fileName = sanitizePlanFileName(basename(actualRealPath), `plan-${entriesMetadata.length + 1}.md`);
		const preferredArchivePath =
			originKind === "claude_plans"
				? `claude-plans/${sanitizePortableSubpath(relativeInsideRoot, fileName)}`
				: `canonical-plans/${String(entriesMetadata.length + 1).padStart(3, "0")}-${fileName}`;
		const archiveRelativePath = allocateArchivePath(preferredArchivePath, fileName);
		files.push({ sourcePath: actualRealPath, relativePath: archiveRelativePath });
		entriesMetadata.push({
			archiveRelativePath,
			originKind,
			originalPath: rawCandidate,
			fileName,
		});
	}

	// 二次跨机迁移（A→B→C）保底：把本任务 Canonical Plan Store 里仍可读且尚未随上方导出的规范副本一并带走。
	for (const canonicalEntry of existingCanonicalEntries) {
		const canonicalSubpath =
			canonicalEntry.originKind === "claude_plans"
				? (canonicalEntry.claudePlansRelativePath ?? extractClaudePlansSubpath(canonicalEntry.originalPath))
				: null;
		const canonicalKey = `${canonicalEntry.sha256}\u0000${canonicalEntry.originKind}\u0000${canonicalSubpath ?? canonicalEntry.originalPath ?? ""}`;
		if (exportedCanonicalKeys.has(canonicalKey)) continue;
		let statInfo: Awaited<ReturnType<typeof lstat>>;
		try {
			statInfo = await lstat(canonicalEntry.canonicalAbsolutePath);
		} catch {
			continue;
		}
		if (!statInfo.isFile()) continue;
		if (statInfo.size <= 0 || statInfo.size > MAXIMUM_SINGLE_TASK_PLAN_FILE_BYTES) continue;
		const actualRealPath = await realpath(canonicalEntry.canonicalAbsolutePath).catch(() => null);
		if (!actualRealPath) continue;
		// 同内容但不同 claudePlansRelativePath（如 first/shared.md 与 second/shared.md）允许各自导出到对应子路径；
		// 其他情况按真实文件路径去重。
		const canonicalRealPathDedupKey =
			canonicalSubpath !== null ? `${actualRealPath}\u0000${canonicalSubpath}` : actualRealPath;
		if (seenRealPaths.has(canonicalRealPathDedupKey)) continue;
		if (totalBytes + statInfo.size > effectiveLimit) continue;
		const sha256 = await computeFileSha256(actualRealPath);
		if (canonicalEntry.originKind === "inline_markdown" && exportedSha256s.has(sha256)) continue;
		seenRealPaths.add(canonicalRealPathDedupKey);
		exportedSha256s.add(sha256);
		exportedCanonicalKeys.add(canonicalKey);
		totalBytes += statInfo.size;

		const safeName = sanitizePlanFileName(canonicalEntry.fileName, `plan-${entriesMetadata.length + 1}.md`);
		const preferredArchivePath =
			canonicalEntry.originKind === "claude_plans"
				? `claude-plans/${sanitizePortableSubpath(canonicalSubpath ?? safeName, safeName)}`
				: `canonical-plans/${String(entriesMetadata.length + 1).padStart(3, "0")}-${safeName}`;
		const archiveRelativePath = allocateArchivePath(preferredArchivePath, safeName);
		files.push({ sourcePath: actualRealPath, relativePath: archiveRelativePath });
		entriesMetadata.push({
			archiveRelativePath,
			originKind: canonicalEntry.originKind,
			originalPath: canonicalEntry.originalPath,
			fileName: safeName,
		});
	}

	// 无论是否采集到其他工作树/Plan 文件，只要主会话有非空回退计划正文且内容尚未被现有文件覆盖，均独立写入规范副本，
	// 防止工作树中读过无关文档屏蔽真正的主会话内联计划。
	const trimmedInline = input.fallbackInlinePlanMarkdown?.trim() ?? "";
	if (trimmedInline.length > 0) {
		const inlineBytes = Buffer.from(`${trimmedInline}\n`, "utf8");
		const inlineSha256 = createHash("sha256").update(inlineBytes).digest("hex");
		if (
			!exportedSha256s.has(inlineSha256) &&
			inlineBytes.length <= MAXIMUM_SINGLE_TASK_PLAN_FILE_BYTES &&
			totalBytes + inlineBytes.length <= effectiveLimit
		) {
			await mkdir(input.scratchDirectoryPath, { recursive: true, mode: 0o700 });
			const inlineScratchPath = join(input.scratchDirectoryPath, "main-session-plan.md");
			await writeFile(inlineScratchPath, inlineBytes, { mode: 0o600 });
			const archiveRelativePath = allocateArchivePath(
				"canonical-plans/main-session-plan.md",
				"main-session-plan.md",
			);
			exportedSha256s.add(inlineSha256);
			totalBytes += inlineBytes.length;
			files.push({ sourcePath: inlineScratchPath, relativePath: archiveRelativePath });
			entriesMetadata.push({
				archiveRelativePath,
				originKind: "inline_markdown",
				originalPath: null,
				fileName: "main-session-plan.md",
			});
		}
	}

	if (files.length === 0) return null;
	const written = await writePortableFileSetArchive({
		outputPath: input.outputPath,
		metadata: taskPlansArchiveMetadataSchema.parse({
			schemaVersion: 1,
			entries: entriesMetadata,
		}),
		files,
		archiveFormatVersion: input.archiveFormatVersion,
		compressionEncoding: input.compressionEncoding,
	});
	return { byteLength: written.byteLength, fileCount: files.length };
}

// B 侧导入：双写目标机 ~/.claude/plans/（冲突保留本机）+ Canonical Plan Store（内容寻址命名，完整保留随迁计划）。
export async function importPeerTaskPlansArchive(input: {
	archivePath: string;
	targetWorkspaceId: string;
	targetTaskId: string;
	targetTaskIncarnationCreatedAtEpochMs: number;
	now: number;
	claudePlansRootDirectoryPath?: string;
}): Promise<{
	canonicalStoredCount: number;
	claudePlansWrittenCount: number;
	claudePlansSkippedDifferentCount: number;
}> {
	const { header } = await readPortableFileSetArchiveHeader(input.archivePath);
	const metadata = taskPlansArchiveMetadataSchema.parse(header.metadata);
	const totalBytes = header.files.reduce((sum, file) => sum + file.byteLength, 0);
	if (totalBytes > MAXIMUM_TASK_PLANS_ARCHIVE_BYTES) {
		throw new Error("任务 Plan 归档超出体积上限。");
	}
	const entryByArchivePath = new Map(metadata.entries.map((entry) => [entry.archiveRelativePath, entry]));
	const headerFileByArchivePath = new Map(header.files.map((file) => [file.relativePath, file]));
	for (const file of header.files) {
		if (!entryByArchivePath.has(file.relativePath)) {
			throw new Error(`Plan 归档包含未声明的文件：${file.relativePath}`);
		}
		if (file.byteLength > MAXIMUM_SINGLE_TASK_PLAN_FILE_BYTES) {
			throw new Error(`单个 Plan 文件超出大小上限：${file.relativePath}`);
		}
	}

	// 1. 来源于 ~/.claude/plans/ 的文件落位到本机 ~/.claude/plans/（保留子目录结构防同名碰撞；同内容跳过、异内容保留本机）。
	const claudePlanArchivePaths = new Set(
		metadata.entries
			.filter(
				(entry) => entry.originKind === "claude_plans" && entry.archiveRelativePath.startsWith("claude-plans/"),
			)
			.map((entry) => entry.archiveRelativePath),
	);
	let claudePlansWrittenCount = 0;
	let claudePlansSkippedDifferentCount = 0;
	if (claudePlanArchivePaths.size > 0) {
		const claudeRoot = input.claudePlansRootDirectoryPath ?? claudePlansDirectoryPath();
		const extractedClaude = await extractPortableFileSetArchive({
			archivePath: input.archivePath,
			targetRootDirectoryPath: claudeRoot,
			selectRelativePath: (relativePath) => claudePlanArchivePaths.has(relativePath),
			mapRelativePath: (relativePath) => {
				const subPath = relativePath.slice("claude-plans/".length);
				const entry = entryByArchivePath.get(relativePath);
				return sanitizePortableSubpath(
					subPath,
					sanitizePlanFileName(entry?.fileName ?? basename(relativePath), "plan.md"),
				);
			},
			existingFileWithDifferentContent: "skip",
			maximumTotalExtractedBytes: MAXIMUM_TASK_PLANS_ARCHIVE_BYTES,
		});
		claudePlansWrittenCount = extractedClaude.writtenRelativePaths.length;
		claudePlansSkippedDifferentCount = extractedClaude.skippedDifferentRelativePaths.length;
	}

	// 2. 全部 Plan 文件按内容寻址路径（`<sha256前12位>-<fileName>`）落入本任务的 Canonical Plan Store，
	//    确保同名异容的多个版本均独立落盘，且 index.json 记录的 sha256 与磁盘实存字节严格一致。
	const storeDir = taskCanonicalPlanStoreDirectoryPath({
		workspaceId: input.targetWorkspaceId,
		taskId: input.targetTaskId,
		taskIncarnationCreatedAtEpochMs: input.targetTaskIncarnationCreatedAtEpochMs,
	});
	const filesDir = join(storeDir, "files");
	const mappedCanonicalFileByArchivePath = new Map<string, string>();
	for (const entry of metadata.entries) {
		const fileEntry = headerFileByArchivePath.get(entry.archiveRelativePath);
		if (!fileEntry) continue;
		const safeName = sanitizePlanFileName(entry.fileName, "plan.md");
		mappedCanonicalFileByArchivePath.set(entry.archiveRelativePath, `${fileEntry.sha256.slice(0, 12)}-${safeName}`);
	}
	const extractedCanonical = await extractPortableFileSetArchive({
		archivePath: input.archivePath,
		targetRootDirectoryPath: filesDir,
		mapRelativePath: (relativePath) => {
			const mapped = mappedCanonicalFileByArchivePath.get(relativePath);
			if (!mapped) {
				throw new Error(`Plan 归档映射缺少条目：${relativePath}`);
			}
			return mapped;
		},
		existingFileWithDifferentContent: "skip",
		maximumTotalExtractedBytes: MAXIMUM_TASK_PLANS_ARCHIVE_BYTES,
	});
	const skippedCanonicalPaths = new Set(extractedCanonical.skippedDifferentRelativePaths);
	const indexPath = join(storeDir, "index.json");
	const existingEntries = await readTaskCanonicalPlanStoreIndex({
		workspaceId: input.targetWorkspaceId,
		taskId: input.targetTaskId,
		taskIncarnationCreatedAtEpochMs: input.targetTaskIncarnationCreatedAtEpochMs,
	});
	const mergedByKey = new Map<string, TaskCanonicalPlanIndexEntry>();
	for (const existing of existingEntries) {
		const { canonicalAbsolutePath: _ignored, ...stored } = existing;
		mergedByKey.set(
			`${stored.canonicalRelativePath}\u0000${stored.sha256}\u0000${stored.claudePlansRelativePath ?? ""}`,
			stored,
		);
	}
	let canonicalStoredCount = 0;
	for (const entry of metadata.entries) {
		const fileEntry = headerFileByArchivePath.get(entry.archiveRelativePath);
		const mappedFile = mappedCanonicalFileByArchivePath.get(entry.archiveRelativePath);
		if (!fileEntry || !mappedFile || skippedCanonicalPaths.has(mappedFile)) continue;
		const canonicalRelativePath = `files/${mappedFile}`;
		const claudePlansRelativePath =
			entry.originKind === "claude_plans" && entry.archiveRelativePath.startsWith("claude-plans/")
				? sanitizePortableSubpath(
						entry.archiveRelativePath.slice("claude-plans/".length),
						sanitizePlanFileName(entry.fileName, "plan.md"),
					)
				: undefined;
		const indexEntry: TaskCanonicalPlanIndexEntry = {
			fileName: entry.fileName,
			canonicalRelativePath,
			originKind: entry.originKind,
			originalPath: entry.originalPath,
			...(claudePlansRelativePath ? { claudePlansRelativePath } : {}),
			sha256: fileEntry.sha256,
			byteLength: fileEntry.byteLength,
			recordedAtEpochMs: input.now,
		};
		mergedByKey.set(
			`${canonicalRelativePath}\u0000${fileEntry.sha256}\u0000${claudePlansRelativePath ?? ""}`,
			indexEntry,
		);
		canonicalStoredCount += 1;
	}
	await mkdir(dirname(indexPath), { recursive: true, mode: 0o700 });
	await lockedFileSystem.writeJsonFileAtomic(
		indexPath,
		taskCanonicalPlanIndexSchema.parse({
			schemaVersion: 1,
			entries: [...mergedByKey.values()],
		}),
		{ lock: null, durable: true, fileMode: 0o600 },
	);
	return {
		canonicalStoredCount,
		claudePlansWrittenCount,
		claudePlansSkippedDifferentCount,
	};
}

/**
 * 重复项目合并时迁移已落盘的 Canonical Plan Store 副本（幂等，保留已有目标文件，绝不覆盖不同内容）。
 */
export async function migrateTaskCanonicalPlanStoreBetweenWorkspaces(input: {
	sourceWorkspaceId: string;
	targetWorkspaceId: string;
	tasks: ReadonlyArray<{ taskId: string; createdAt: number }>;
}): Promise<number> {
	if (input.sourceWorkspaceId === input.targetWorkspaceId) return 0;
	let migratedEntryCount = 0;
	for (const task of input.tasks) {
		const sourceEntries = await readTaskCanonicalPlanStoreIndex({
			workspaceId: input.sourceWorkspaceId,
			taskId: task.taskId,
			taskIncarnationCreatedAtEpochMs: task.createdAt,
		});
		if (sourceEntries.length === 0) continue;
		const targetStoreDir = taskCanonicalPlanStoreDirectoryPath({
			workspaceId: input.targetWorkspaceId,
			taskId: task.taskId,
			taskIncarnationCreatedAtEpochMs: task.createdAt,
		});
		const existingTargetEntries = await readTaskCanonicalPlanStoreIndex({
			workspaceId: input.targetWorkspaceId,
			taskId: task.taskId,
			taskIncarnationCreatedAtEpochMs: task.createdAt,
		});
		const mergedByKey = new Map<string, TaskCanonicalPlanIndexEntry>();
		for (const existing of existingTargetEntries) {
			const { canonicalAbsolutePath: _ignored, ...stored } = existing;
			mergedByKey.set(`${stored.canonicalRelativePath}\u0000${stored.sha256}`, stored);
		}
		for (const sourceEntry of sourceEntries) {
			const sourceStat = await lstat(sourceEntry.canonicalAbsolutePath).catch(() => null);
			if (!sourceStat?.isFile()) continue;
			const targetFilePath = resolve(targetStoreDir, ...sourceEntry.canonicalRelativePath.split("/"));
			const rel = relative(resolve(targetStoreDir), targetFilePath);
			if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
			const existingTargetStat = await lstat(targetFilePath).catch(() => null);
			if (!existingTargetStat) {
				await mkdir(dirname(targetFilePath), { recursive: true, mode: 0o700 });
				const pendingPath = `${targetFilePath}.${randomUUID()}.pending-write`;
				await copyFilePreferringClone(sourceEntry.canonicalAbsolutePath, pendingPath);
				await rename(pendingPath, targetFilePath);
			} else if (!existingTargetStat.isFile()) {
				continue;
			} else {
				const targetSha = await computeFileSha256(targetFilePath);
				if (targetSha !== sourceEntry.sha256) continue;
			}
			const { canonicalAbsolutePath: _ignored, ...stored } = sourceEntry;
			const key = `${stored.canonicalRelativePath}\u0000${stored.sha256}`;
			if (!mergedByKey.has(key)) {
				mergedByKey.set(key, stored);
				migratedEntryCount += 1;
			}
		}
		if (mergedByKey.size > 0) {
			const targetIndexPath = join(targetStoreDir, "index.json");
			await mkdir(dirname(targetIndexPath), { recursive: true, mode: 0o700 });
			await lockedFileSystem.writeJsonFileAtomic(
				targetIndexPath,
				taskCanonicalPlanIndexSchema.parse({
					schemaVersion: 1,
					entries: [...mergedByKey.values()],
				}),
				{ lock: null, durable: true, fileMode: 0o600 },
			);
		}
	}
	return migratedEntryCount;
}

export async function readTaskCanonicalPlanStoreIndex(input: {
	workspaceId: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
}): Promise<ResolvedTaskCanonicalPlanEntry[]> {
	const storeDir = taskCanonicalPlanStoreDirectoryPath(input);
	const indexPath = join(storeDir, "index.json");
	let raw: string;
	try {
		raw = await readFile(indexPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		return [];
	}
	let parsed: z.infer<typeof taskCanonicalPlanIndexSchema>;
	try {
		parsed = taskCanonicalPlanIndexSchema.parse(JSON.parse(raw));
	} catch {
		return [];
	}
	const resolvedStoreDir = resolve(storeDir);
	const results: ResolvedTaskCanonicalPlanEntry[] = [];
	for (const entry of parsed.entries) {
		if (
			entry.canonicalRelativePath.includes("\0") ||
			entry.canonicalRelativePath.startsWith("/") ||
			entry.canonicalRelativePath.split(/[\\/]/u).includes("..")
		) {
			continue;
		}
		const absolutePath = resolve(resolvedStoreDir, ...entry.canonicalRelativePath.split("/"));
		const rel = relative(resolvedStoreDir, absolutePath);
		if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
		results.push({
			...entry,
			canonicalAbsolutePath: absolutePath,
		});
	}
	return results;
}

export function computeTaskCanonicalPlanCandidateId(
	taskId: string,
	entry: Pick<ResolvedTaskCanonicalPlanEntry, "canonicalRelativePath" | "sha256">,
): string {
	return createHash("sha256")
		.update(JSON.stringify(["canonical-plan-store", taskId, entry.canonicalRelativePath, entry.sha256]))
		.digest("hex");
}
