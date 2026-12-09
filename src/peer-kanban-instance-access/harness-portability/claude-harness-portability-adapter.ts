import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { encodeClaudeProjectDirectoryName } from "../../agent-session-history/bounded-agent-transcript-reader";
import { followClaudeCodeConversationContinuedInChainFromTranscript } from "../../agent-session-history/claude-code-transcript-continued-in-chain";
import type { RuntimeTaskSessionSummary } from "../../core/api-contract";
import type {
	HarnessPortabilityCapabilities,
	HarnessSessionContinuationForecast,
} from "../../core/harness-portability-contract";
import type { PeerTaskReleaseBlocker, PeerTaskReleaseNotice } from "../../core/peer-task-claim-protocol-contract";
import { isPathExcludedByMigrationCoveragePolicy } from "../migration-coverage-exclusion-policy";
import {
	exportPeerTaskClaudeFileHistoryArchive,
	importPeerTaskClaudeFileHistoryArchive,
	MAXIMUM_PEER_TASK_CLAUDE_FILE_HISTORY_BYTES,
	PEER_TASK_CLAUDE_FILE_HISTORY_MATERIAL_LABEL,
} from "../peer-task-native-conversation/peer-task-claude-file-history-transfer";
import {
	extractPortableFileSetArchive,
	listRegularFilesUnderDirectory,
	writePortableFileSetArchive,
} from "../peer-task-native-conversation/portable-file-set-archive";
import type {
	HarnessAuxiliaryArtifactSpec,
	HarnessNativeConversationExportContext,
	HarnessNativeConversationExportResult,
	HarnessNativeConversationImportContext,
	HarnessNativeConversationImportResult,
	HarnessPortabilityAdapter,
	HarnessReleaseBlockerContext,
	HarnessSourceTranscriptLookupContext,
} from "./harness-portability-adapter";

const claudeNativeSessionIdSchema = z.string().uuid();

export const claudeNativeConversationArchiveMetadataSchema = z
	.object({
		schemaVersion: z.literal(1),
		agentId: z.literal("claude"),
		taskConversationSessionId: z.string().min(1),
		sharedTaskConversationSessionIds: z.array(z.string().min(1)).min(2).max(200).optional(),
		nativeSessionId: claudeNativeSessionIdSchema,
	})
	.strict();

export function claudeProjectsDirectoryPath(): string {
	return join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "projects");
}

async function isRegularFile(path: string): Promise<boolean> {
	try {
		return (await lstat(path)).isFile();
	} catch {
		return false;
	}
}

async function listClaudeCompanionFiles(projectDirectory: string, nativeSessionId: string): Promise<string[]> {
	const companionDirectory = join(projectDirectory, nativeSessionId);
	try {
		if (!(await lstat(companionDirectory)).isDirectory()) return [];
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return (await listRegularFilesUnderDirectory(companionDirectory))
		.filter(
			(relativePath) =>
				!isPathExcludedByMigrationCoveragePolicy(relativePath, { excludeRebuildableDependencies: false }),
		)
		.map((relativePath) => `${nativeSessionId}/${relativePath}`);
}

async function resolveClaudeSourceProjectDirectory(input: {
	nativeSessionId: string;
	transcriptPath: string | null;
	worktreePath: string | null;
}): Promise<string> {
	const fileName = `${input.nativeSessionId}.jsonl`;
	if (
		input.transcriptPath &&
		basename(input.transcriptPath) === fileName &&
		(await isRegularFile(input.transcriptPath))
	) {
		return dirname(input.transcriptPath);
	}
	if (input.worktreePath) {
		const resolvedWorktree = await realpath(input.worktreePath).catch(() => resolve(input.worktreePath ?? ""));
		if (resolvedWorktree) {
			const candidate = join(claudeProjectsDirectoryPath(), encodeClaudeProjectDirectoryName(resolvedWorktree));
			if (await isRegularFile(join(candidate, fileName))) return candidate;
		}
	}
	throw new Error("没找到这个 Claude 会话的原生转录。");
}

export async function listClaudeSourceConversationTranscriptFilePathsForAdapter(
	input: HarnessSourceTranscriptLookupContext,
): Promise<string[]> {
	const projectDirectory = await resolveClaudeSourceProjectDirectory(input).catch(() => null);
	if (!projectDirectory) return [];
	const companions = await listClaudeCompanionFiles(projectDirectory, input.nativeSessionId).catch(() => []);
	return [
		join(projectDirectory, `${input.nativeSessionId}.jsonl`),
		...companions
			.filter((relativePath) => relativePath.endsWith(".jsonl"))
			.map((relativePath) => join(projectDirectory, ...relativePath.split("/"))),
	];
}

const claudeFileHistoryAuxiliaryArtifactSpec: HarnessAuxiliaryArtifactSpec = {
	sideStoreLabel: PEER_TASK_CLAUDE_FILE_HISTORY_MATERIAL_LABEL,
	displayName: "Claude 文件备份",
	failureExportNoticeCode: "claude_file_history_not_transferred",
	failureImportNoticeCode: "claude_file_history_not_imported",
	async exportArchive(ctx) {
		const claudeSessions = ctx.exportedNativeSessions.filter((session) => session.agentId === "claude");
		if (claudeSessions.length === 0) return null;
		const sessions = [];
		for (const session of claudeSessions) {
			sessions.push({
				nativeSessionId: session.nativeSessionId,
				transcriptFilePaths: await listClaudeSourceConversationTranscriptFilePathsForAdapter({
					nativeSessionId: session.nativeSessionId,
					transcriptPath: session.transcriptPath,
					worktreePath: ctx.worktreePath,
				}),
			});
		}
		const exported = await exportPeerTaskClaudeFileHistoryArchive({
			sessions,
			outputPath: ctx.outputPath,
			maximumBytes: Math.max(0, Math.min(MAXIMUM_PEER_TASK_CLAUDE_FILE_HISTORY_BYTES, ctx.maximumBytes)),
			archiveFormatVersion: ctx.archiveFormatVersion,
			compressionEncoding: ctx.compressionEncoding,
		});
		if (!exported) return null;
		return { byteLength: exported.byteLength };
	},
	async importArchive(ctx) {
		if (ctx.importedNativeSessionIds.size === 0) return { notices: [] };
		const imported = await importPeerTaskClaudeFileHistoryArchive({
			archivePath: ctx.archivePath,
			allowedNativeSessionIds: ctx.importedNativeSessionIds,
		});
		const notices: PeerTaskReleaseNotice[] = [];
		if (imported.skippedDifferentFileCount) {
			notices.push({
				code: "claude_file_history_partially_imported",
				message: `Claude 的文件备份有 ${imported.skippedDifferentFileCount} 个与本机已有的同名备份内容不同，保留本机的、没有覆盖。`,
			});
		}
		return { notices };
	},
};

const CLAUDE_PORTABILITY_CAPABILITIES: HarnessPortabilityCapabilities = {
	tier: "L4",
	isolationScope: "single_session_jsonl_and_companion_dir",
	supportsNativeResume: true,
	supportsReadOnlyTranscriptImport: true,
	supportsFileHistoryTransfer: true,
	supportsCanonicalPlanDualWrite: true,
	supportsWorktreeAbsentReadOnlyImport: true,
	supportsPrefixFastForwardMerge: false,
	supportsOnlineConsistentSnapshot: true,
	supportsStandaloneLocalSessionEnumeration: false,
	degradationSummaryForLowerTier: null,
};

export function createClaudeHarnessPortabilityAdapter(): HarnessPortabilityAdapter {
	return {
		agentId: "claude",
		capabilities: CLAUDE_PORTABILITY_CAPABILITIES,
		auxiliaryArtifactSpecs: [claudeFileHistoryAuxiliaryArtifactSpec],

		validateNativeSessionId(nativeSessionId: string): boolean {
			return claudeNativeSessionIdSchema.safeParse(nativeSessionId).success;
		},

		forecastSessionContinuation(
			summary: RuntimeTaskSessionSummary,
			role: "main" | "side" = "main",
		): HarnessSessionContinuationForecast {
			const identity = summary.agentNativeConversationSessionIdentity;
			if (!summary.agentId || !identity) {
				return {
					taskConversationSessionId: summary.taskId,
					role,
					agentId: summary.agentId,
					portabilityTier: "L4",
					expectedContinuation: "fresh_session",
					readOnlyHistoryPreserved: false,
					reason: "这个会话还没有可续接的原生对话。",
					degradationSummary: null,
				};
			}
			if (identity.sourceAgentId !== "claude") {
				return {
					taskConversationSessionId: summary.taskId,
					role,
					agentId: summary.agentId,
					portabilityTier: "L4",
					expectedContinuation: "fresh_session",
					readOnlyHistoryPreserved: false,
					reason: `${summary.agentId} 的原生对话暂不支持跨实例迁移，到本机后以全新会话开始（进展与阶段目标保留）。`,
					degradationSummary: null,
				};
			}
			if (!claudeNativeSessionIdSchema.safeParse(identity.nativeSessionId).success) {
				return {
					taskConversationSessionId: summary.taskId,
					role,
					agentId: summary.agentId,
					portabilityTier: "L4",
					expectedContinuation: "fresh_session",
					readOnlyHistoryPreserved: false,
					reason: "原生会话 ID 格式无法识别。",
					degradationSummary: null,
				};
			}
			return {
				taskConversationSessionId: summary.taskId,
				role,
				agentId: summary.agentId,
				portabilityTier: "L4",
				expectedContinuation: "native_resume",
				readOnlyHistoryPreserved: true,
				reason: "迁移原生转录，到本机后按原生身份续接；工作目录不同不影响续接。",
				degradationSummary: null,
			};
		},

		async inspectReleaseBlockers(ctx: HarnessReleaseBlockerContext): Promise<PeerTaskReleaseBlocker[]> {
			const transcriptPath = ctx.summary.agentNativeConversationSessionIdentity?.transcriptPath;
			if (!transcriptPath) return [];
			if (await followClaudeCodeConversationContinuedInChainFromTranscript({ transcriptPath }).catch(() => null)) {
				return [
					{
						code: "claude_session_moved_into_background",
						message:
							"这个 Claude 会话已被搬进 Claude 的后台会话（/background）；先在来源上打开任务把它收回，再迁移。",
						taskConversationSessionId: ctx.summary.taskId,
					},
				];
			}
			return [];
		},

		async listSourceTranscriptFilePaths(ctx: HarnessSourceTranscriptLookupContext): Promise<string[]> {
			return await listClaudeSourceConversationTranscriptFilePathsForAdapter(ctx);
		},

		async exportNativeConversation(
			ctx: HarnessNativeConversationExportContext,
		): Promise<HarnessNativeConversationExportResult> {
			const identity = ctx.summary.agentNativeConversationSessionIdentity;
			if (!identity) throw new Error("这个会话还没有可续接的原生对话。");
			const nativeSessionId = claudeNativeSessionIdSchema.parse(identity.nativeSessionId);
			const uniqueSharedIds =
				ctx.sharedTaskConversationSessionIds && ctx.sharedTaskConversationSessionIds.length > 1
					? [...new Set([ctx.summary.taskId, ...ctx.sharedTaskConversationSessionIds])]
					: undefined;
			const projectDirectory = await resolveClaudeSourceProjectDirectory({
				nativeSessionId,
				transcriptPath: identity.transcriptPath,
				worktreePath: ctx.worktreePath,
			});
			const companionFiles = await listClaudeCompanionFiles(projectDirectory, nativeSessionId);
			const metadata = claudeNativeConversationArchiveMetadataSchema.parse({
				schemaVersion: 1,
				agentId: "claude",
				taskConversationSessionId: ctx.summary.taskId,
				...(uniqueSharedIds && uniqueSharedIds.length > 1
					? { sharedTaskConversationSessionIds: uniqueSharedIds }
					: {}),
				nativeSessionId,
			});
			const written = await writePortableFileSetArchive({
				outputPath: ctx.outputPath,
				metadata,
				files: [`${nativeSessionId}.jsonl`, ...companionFiles].map((relativePath) => ({
					relativePath,
					sourcePath: join(projectDirectory, ...relativePath.split("/")),
				})),
				archiveFormatVersion: ctx.archiveFormatVersion,
				compressionEncoding: ctx.compressionEncoding,
				...(ctx.maximumTotalUncompressedBytes !== undefined
					? { maximumTotalUncompressedBytes: ctx.maximumTotalUncompressedBytes }
					: {}),
			});
			return {
				agentId: "claude",
				nativeSessionId,
				byteLength: written.byteLength,
				metadata,
			};
		},

		async importNativeConversation(
			ctx: HarnessNativeConversationImportContext,
		): Promise<HarnessNativeConversationImportResult> {
			const metadata = claudeNativeConversationArchiveMetadataSchema.parse(ctx.archiveMetadata);
			const allowed = (relativePath: string) =>
				relativePath === `${metadata.nativeSessionId}.jsonl` ||
				relativePath.startsWith(`${metadata.nativeSessionId}/`);
			if (!ctx.archiveRelativePaths.every(allowed)) {
				throw new Error("Claude 会话材料里有不属于这个会话的文件。");
			}
			if (!ctx.archiveRelativePaths.includes(`${metadata.nativeSessionId}.jsonl`)) {
				throw new Error("Claude 会话材料里缺少主转录。");
			}
			let projectDirectory: string;
			if (ctx.mode === "read_only_history_only") {
				// Done 只读归档可能没有工作树：绝不对不存在的目标工作树调用 realpath 抛 ENOENT。
				if (ctx.targetWorktreePath) {
					const resolvedPath = await realpath(ctx.targetWorktreePath).catch(() =>
						resolve(ctx.targetWorktreePath ?? ""),
					);
					projectDirectory = join(claudeProjectsDirectoryPath(), encodeClaudeProjectDirectoryName(resolvedPath));
				} else {
					projectDirectory = join(
						claudeProjectsDirectoryPath(),
						"kanban-done-read-only-archives",
						encodeURIComponent(ctx.importOwnerKey),
					);
				}
			} else {
				if (!ctx.targetWorktreePath) {
					throw new Error("Claude 原生续接导入需要目标工作树路径。");
				}
				projectDirectory = join(
					claudeProjectsDirectoryPath(),
					encodeClaudeProjectDirectoryName(await realpath(ctx.targetWorktreePath)),
				);
			}
			await extractPortableFileSetArchive({
				archivePath: ctx.archivePath,
				targetRootDirectoryPath: projectDirectory,
				existingFileWithDifferentContent: ctx.mode === "read_only_history_only" ? "skip" : "reject",
			});
			return {
				taskConversationSessionId: ctx.expectedTaskConversationSessionId,
				agentId: "claude",
				identity: {
					sourceAgentId: "claude",
					nativeSessionId: metadata.nativeSessionId,
					transcriptPath: join(projectDirectory, `${metadata.nativeSessionId}.jsonl`),
					observedAt: ctx.now,
				},
				readOnlyHistoryOnly: ctx.mode === "read_only_history_only",
			};
		},
	};
}
