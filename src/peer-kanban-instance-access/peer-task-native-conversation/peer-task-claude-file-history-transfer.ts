// 跨实例认领的 Claude file-history：Claude Code 编辑文件前把原文件备份到 `<配置目录>/file-history/<原生会话 ID>/<哈希>@v<n>`，
// 转录里的 file-history-snapshot 条目引用这些备份；`/rewind` 恢复代码时读它们。只迁转录不迁备份，B 上 rewind 只能回退对话、
// 恢复不了文件。
//
// - A 冻结时，对原生对话已打进材料的 Claude 会话导出备份（只收普通文件，不跟软链），装在 side_store_snapshot 里、
//   标签 claude_file_history。旧版认领方不认这个标签，直接忽略。体量与其他材料共用每任务的上限，另有单独的上限。
//   只带工作树内文件的备份：转录里以相对路径记的条目引用的那些。工作树外的文件（计划文件、dotfile、配置……）记的是
//   A 上的绝对路径，到 B 上恢复不到原处，带过去只是把无关内容送到另一台机器（与 fallback 交接材料同一口径）。
// - B 只给原生对话导进来了的 Claude 会话落位到本机配置目录（同样认 CLAUDE_CONFIG_DIR）。已有同名文件：内容相同视为重放，
//   内容不同的不覆盖、只计数（备份文件名按路径哈希与版本号起，同名不同内容意味着本机已有另一份历史）。
// - 转录里的备份条目，工作树内的文件记相对路径（换了工作树路径照样对得上），工作树外的记绝对路径（到 B 上一般不成立）。

import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { PeerTaskPortableArchiveCompressionEncoding } from "../../core/peer-task-claim-protocol-contract";
import {
	extractPortableFileSetArchive,
	listRegularFilesUnderDirectory,
	readPortableFileSetArchiveHeader,
	writePortableFileSetArchive,
} from "./portable-file-set-archive";

export const PEER_TASK_CLAUDE_FILE_HISTORY_MATERIAL_LABEL = "claude_file_history";
export const MAXIMUM_PEER_TASK_CLAUDE_FILE_HISTORY_BYTES = 256 * 1024 * 1024;

const claudeFileHistoryArchiveMetadataSchema = z
	.object({
		schemaVersion: z.literal(1),
		nativeSessionIds: z.array(z.string().uuid()).max(200),
	})
	.strict();

// 与 Claude CLI 同口径：设置了 CLAUDE_CONFIG_DIR 时在它下面。
function claudeFileHistoryRootDirectoryPath() {
	return join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "file-history");
}

async function isRealDirectory(path: string) {
	try {
		return (await lstat(path)).isDirectory();
	} catch {
		return false;
	}
}

// 转录里 file-history-snapshot 条目引用的、工作树内文件（相对路径）的备份文件名。读不了的转录跳过。
export async function collectClaudeFileHistoryBackupFileNamesOfFilesInsideWorktree(
	transcriptFilePaths: readonly string[],
): Promise<Set<string>> {
	const names = new Set<string>();
	for (const transcriptFilePath of transcriptFilePaths) {
		const stream = createReadStream(transcriptFilePath, { encoding: "utf8" });
		const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
		try {
			for await (const line of lines) {
				if (!line.includes('"file-history-snapshot"')) continue;
				let entry: unknown;
				try {
					entry = JSON.parse(line);
				} catch {
					continue;
				}
				const backups = (entry as { snapshot?: { trackedFileBackups?: unknown } } | null)?.snapshot
					?.trackedFileBackups;
				if (!backups || typeof backups !== "object") continue;
				for (const [trackedPath, backup] of Object.entries(backups)) {
					const backupFileName = (backup as { backupFileName?: unknown } | null)?.backupFileName;
					if (!isAbsolute(trackedPath) && typeof backupFileName === "string" && backupFileName)
						names.add(backupFileName);
				}
			}
		} catch {
			// 读不了的转录不贡献备份名：宁可少带，也不把工作树外的内容带走。
		} finally {
			lines.close();
			stream.destroy();
		}
	}
	return names;
}

// A 侧。没有任何备份时返回 null（不产生材料）；超出上限时抛错，由调用方记成提示。
export async function exportPeerTaskClaudeFileHistoryArchive(input: {
	sessions: ReadonlyArray<{ nativeSessionId: string; transcriptFilePaths: readonly string[] }>;
	outputPath: string;
	maximumBytes: number;
	archiveFormatVersion?: 1 | 2;
	compressionEncoding?: PeerTaskPortableArchiveCompressionEncoding;
}): Promise<{ byteLength: number; nativeSessionIds: string[]; fileCount: number } | null> {
	const root = claudeFileHistoryRootDirectoryPath();
	const files: Array<{ relativePath: string; sourcePath: string }> = [];
	const included: string[] = [];
	let totalBytes = 0;
	const seenSessionIds = new Set<string>();
	for (const session of input.sessions) {
		const nativeSessionId = session.nativeSessionId;
		if (seenSessionIds.has(nativeSessionId)) continue;
		seenSessionIds.add(nativeSessionId);
		if (!z.string().uuid().safeParse(nativeSessionId).success) continue;
		const directory = join(root, nativeSessionId);
		// 会话目录是软链时不跟进去：跟过去可能读到配置目录之外的文件。
		if (!(await isRealDirectory(directory))) continue;
		const wanted = await collectClaudeFileHistoryBackupFileNamesOfFilesInsideWorktree(session.transcriptFilePaths);
		const relativePaths = (await listRegularFilesUnderDirectory(directory)).filter((relativePath) =>
			wanted.has(relativePath),
		);
		if (relativePaths.length === 0) continue;
		included.push(nativeSessionId);
		for (const relativePath of relativePaths) {
			const sourcePath = join(directory, ...relativePath.split("/"));
			totalBytes += (await lstat(sourcePath)).size;
			if (totalBytes > input.maximumBytes)
				throw new Error(
					`Claude 的文件备份超过 ${Math.floor(input.maximumBytes / 1024 / 1024)} MiB 上限，没有随材料带上（本机 /rewind 恢复不了迁移之前的文件）。`,
				);
			files.push({ relativePath: `${nativeSessionId}/${relativePath}`, sourcePath });
		}
	}
	if (files.length === 0) return null;
	const written = await writePortableFileSetArchive({
		outputPath: input.outputPath,
		metadata: claudeFileHistoryArchiveMetadataSchema.parse({ schemaVersion: 1, nativeSessionIds: included }),
		files,
		archiveFormatVersion: input.archiveFormatVersion,
		compressionEncoding: input.compressionEncoding,
	});
	return { byteLength: written.byteLength, nativeSessionIds: included, fileCount: files.length };
}

// B 侧。只落位 allowedNativeSessionIds（本机已导入原生对话的 Claude 会话）的备份。
export async function importPeerTaskClaudeFileHistoryArchive(input: {
	archivePath: string;
	allowedNativeSessionIds: ReadonlySet<string>;
}): Promise<{ writtenFileCount: number; alreadyPresentFileCount: number; skippedDifferentFileCount: number }> {
	const { header } = await readPortableFileSetArchiveHeader(input.archivePath);
	const metadata = claudeFileHistoryArchiveMetadataSchema.parse(header.metadata);
	const declared = new Set(metadata.nativeSessionIds);
	const sessionIdOf = (relativePath: string) => relativePath.split("/")[0] ?? "";
	if (!header.files.every((file) => declared.has(sessionIdOf(file.relativePath)) && file.relativePath.includes("/")))
		throw new Error("Claude 文件备份材料里有不属于所列会话的文件。");
	const totalBytes = header.files.reduce((total, file) => total + file.byteLength, 0);
	if (totalBytes > MAXIMUM_PEER_TASK_CLAUDE_FILE_HISTORY_BYTES) throw new Error("Claude 文件备份材料超出上限。");
	const extracted = await extractPortableFileSetArchive({
		archivePath: input.archivePath,
		targetRootDirectoryPath: claudeFileHistoryRootDirectoryPath(),
		selectRelativePath: (relativePath) => input.allowedNativeSessionIds.has(sessionIdOf(relativePath)),
		existingFileWithDifferentContent: "skip",
		maximumTotalExtractedBytes: MAXIMUM_PEER_TASK_CLAUDE_FILE_HISTORY_BYTES,
	});
	return {
		writtenFileCount: extracted.writtenRelativePaths.length,
		alreadyPresentFileCount: extracted.alreadyPresentRelativePaths.length,
		skippedDifferentFileCount: extracted.skippedDifferentRelativePaths.length,
	};
}
