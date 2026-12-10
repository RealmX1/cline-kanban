import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	codexCrossInstanceConversationFamilyDescriptorSchema,
	exportConsistentCodexConversationFamilySnapshotIntoStagingHome,
	exportStoppedCodexConversationFamilyIntoStagingHome,
	importCodexConversationFamilyFromStagingHome,
	isCodexStagingHomeRelativePathPartOfConversationMaterial,
} from "../../codex-conversation-storage/codex-conversation-storage-cross-instance-transfer";
import {
	prepareManagedCodexConversationStorageHome,
	resolveRecordedCodexConversationHome,
	resolveUserCodexHomeDirectoryPath,
} from "../../codex-conversation-storage/codex-conversation-storage-home";
import type { RuntimeTaskSessionSummary } from "../../core/api-contract";
import type {
	HarnessPortabilityCapabilities,
	HarnessSessionContinuationForecast,
} from "../../core/harness-portability-contract";
import { getRuntimeHomePath } from "../../state/runtime-home-path";
import { readCodexCliVersionForPeerTaskClaimPreview } from "../peer-task-native-conversation/native-agent-cli-version";
import {
	extractPortableFileSetArchive,
	listRegularFilesUnderDirectory,
	writePortableFileSetArchive,
} from "../peer-task-native-conversation/portable-file-set-archive";
import type {
	HarnessNativeConversationExportContext,
	HarnessNativeConversationExportResult,
	HarnessNativeConversationImportContext,
	HarnessNativeConversationImportResult,
	HarnessPortabilityAdapter,
	HarnessSourceTranscriptLookupContext,
} from "./harness-portability-adapter";

const codexNativeSessionIdSchema = z.string().uuid();

export const codexNativeConversationArchiveMetadataSchema = z
	.object({
		schemaVersion: z.literal(1),
		agentId: z.literal("codex"),
		taskConversationSessionId: z.string().min(1),
		sharedTaskConversationSessionIds: z.array(z.string().min(1)).min(2).max(200).optional(),
		nativeSessionId: codexNativeSessionIdSchema,
		family: codexCrossInstanceConversationFamilyDescriptorSchema,
	})
	.strict();

const CODEX_PORTABILITY_CAPABILITIES: HarnessPortabilityCapabilities = {
	tier: "L3",
	isolationScope: "single_session_rollout_and_sqlite_family",
	supportsNativeResume: true,
	supportsReadOnlyTranscriptImport: true,
	supportsFileHistoryTransfer: false,
	supportsCanonicalPlanDualWrite: true,
	supportsWorktreeAbsentReadOnlyImport: true,
	supportsPrefixFastForwardMerge: true,
	supportsOnlineConsistentSnapshot: true,
	supportsStandaloneLocalSessionEnumeration: false,
	degradationSummaryForLowerTier: null,
};

export function createCodexHarnessPortabilityAdapter(): HarnessPortabilityAdapter {
	return {
		agentId: "codex",
		capabilities: CODEX_PORTABILITY_CAPABILITIES,

		validateNativeSessionId(nativeSessionId: string): boolean {
			return codexNativeSessionIdSchema.safeParse(nativeSessionId).success;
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
					portabilityTier: "L3",
					expectedContinuation: "fresh_session",
					readOnlyHistoryPreserved: false,
					reason: "这个会话还没有可续接的原生对话。",
					degradationSummary: null,
				};
			}
			if (identity.sourceAgentId !== "codex") {
				return {
					taskConversationSessionId: summary.taskId,
					role,
					agentId: summary.agentId,
					portabilityTier: "L3",
					expectedContinuation: "fresh_session",
					readOnlyHistoryPreserved: false,
					reason: `${summary.agentId} 的原生对话暂不支持跨实例迁移，到本机后以全新会话开始（进展与阶段目标保留）。`,
					degradationSummary: null,
				};
			}
			if (!codexNativeSessionIdSchema.safeParse(identity.nativeSessionId).success) {
				return {
					taskConversationSessionId: summary.taskId,
					role,
					agentId: summary.agentId,
					portabilityTier: "L3",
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
				portabilityTier: "L3",
				expectedContinuation: "native_resume",
				readOnlyHistoryPreserved: true,
				reason: "迁移原生转录，到本机后按原生身份续接；工作目录不同不影响续接。",
				degradationSummary: null,
			};
		},

		async readCliVersionForPreview(): Promise<string | null> {
			return await readCodexCliVersionForPeerTaskClaimPreview();
		},

		describeCliVersionMismatchNotice(sourceVersion: string | null, targetVersion: string | null): string | null {
			if (!sourceVersion || !targetVersion || sourceVersion === targetVersion) return null;
			return `注意：两端 Codex 版本不同（来源 ${sourceVersion}，本机 ${targetVersion}），数据库结构不同时这个会话会 fallback 成全新会话；可以先把两端升到同一版本。`;
		},

		async listSourceTranscriptFilePaths(ctx: HarnessSourceTranscriptLookupContext): Promise<string[]> {
			return ctx.transcriptPath ? [ctx.transcriptPath] : [];
		},

		async exportNativeConversation(
			ctx: HarnessNativeConversationExportContext,
		): Promise<HarnessNativeConversationExportResult> {
			const identity = ctx.summary.agentNativeConversationSessionIdentity;
			if (!identity) throw new Error("这个会话还没有可续接的原生对话。");
			const nativeSessionId = codexNativeSessionIdSchema.parse(identity.nativeSessionId);
			const uniqueSharedIds =
				ctx.sharedTaskConversationSessionIds && ctx.sharedTaskConversationSessionIds.length > 1
					? [...new Set([ctx.summary.taskId, ...ctx.sharedTaskConversationSessionIds])]
					: undefined;
			const sourceHomeDirectoryPath = resolveRecordedCodexConversationHome({
				codexConversationStorageHomeDirectoryPath: ctx.summary.codexConversationStorageHomeDirectoryPath,
				transcriptPath: identity.transcriptPath,
				environment: process.env,
				workingDirectoryPath: ctx.worktreePath ?? ctx.summary.workspacePath ?? process.cwd(),
			});
			const stagingHomeDirectoryPath = join(ctx.scratchDirectoryPath, `codex-staging-${nativeSessionId}`);
			const exported =
				ctx.consistencyMode === "online_consistent_snapshot"
					? await exportConsistentCodexConversationFamilySnapshotIntoStagingHome({
							sourceHomeDirectoryPath,
							nativeSessionId,
							stagingHomeDirectoryPath,
							scratchDirectoryPath: join(ctx.scratchDirectoryPath, `codex-export-${nativeSessionId}`),
							createConsistentSqliteSnapshot: ctx.createConsistentSqliteSnapshot,
						})
					: await exportStoppedCodexConversationFamilyIntoStagingHome({
							sourceHomeDirectoryPath,
							nativeSessionId,
							stagingHomeDirectoryPath,
							scratchDirectoryPath: join(ctx.scratchDirectoryPath, `codex-export-${nativeSessionId}`),
						});
			const metadata = codexNativeConversationArchiveMetadataSchema.parse({
				schemaVersion: 1,
				agentId: "codex",
				taskConversationSessionId: ctx.summary.taskId,
				...(uniqueSharedIds && uniqueSharedIds.length > 1
					? { sharedTaskConversationSessionIds: uniqueSharedIds }
					: {}),
				nativeSessionId,
				family: exported.descriptor,
			});
			const files = (await listRegularFilesUnderDirectory(stagingHomeDirectoryPath)).filter(
				isCodexStagingHomeRelativePathPartOfConversationMaterial,
			);
			const written = await writePortableFileSetArchive({
				outputPath: ctx.outputPath,
				metadata,
				files: files.map((relativePath) => ({
					relativePath,
					sourcePath: join(stagingHomeDirectoryPath, ...relativePath.split("/")),
				})),
				archiveFormatVersion: ctx.archiveFormatVersion,
				compressionEncoding: ctx.compressionEncoding,
				...(ctx.maximumTotalUncompressedBytes !== undefined
					? { maximumTotalUncompressedBytes: ctx.maximumTotalUncompressedBytes }
					: {}),
			});
			return {
				agentId: "codex",
				nativeSessionId,
				byteLength: written.byteLength,
				metadata,
			};
		},

		async importNativeConversation(
			ctx: HarnessNativeConversationImportContext,
		): Promise<HarnessNativeConversationImportResult> {
			const metadata = codexNativeConversationArchiveMetadataSchema.parse(ctx.archiveMetadata);
			if (!ctx.archiveRelativePaths.every(isCodexStagingHomeRelativePathPartOfConversationMaterial)) {
				throw new Error("Codex 会话材料里有不属于会话存储的文件。");
			}
			if (metadata.family.rootNativeSessionId !== metadata.nativeSessionId) {
				throw new Error("Codex 会话族描述的根会话与归档身份不一致。");
			}
			// Done / 只读历史模式：严格落盘到隔离只读归档目录，绝不写入本机活跃受管 CODEX_HOME，
			// 避免只读查看归档时快进替换或与本机同 UUID 活跃会话产生分叉冲突。
			if (ctx.mode === "read_only_history_only") {
				const rootMember = metadata.family.members.find(
					(member) => member.nativeSessionId === metadata.nativeSessionId,
				);
				if (!rootMember) {
					throw new Error("Codex 只读归档缺少根会话的相对转录路径。");
				}
				const safeOwnerKey = encodeURIComponent(ctx.importOwnerKey.trim() || "read-only");
				const readOnlyDirectoryPath = join(
					getRuntimeHomePath(),
					"codex-archived-read-only-conversations",
					safeOwnerKey,
					metadata.nativeSessionId,
				);
				await mkdir(readOnlyDirectoryPath, { recursive: true, mode: 0o700 });
				await extractPortableFileSetArchive({
					archivePath: ctx.archivePath,
					targetRootDirectoryPath: readOnlyDirectoryPath,
					existingFileWithDifferentContent: "skip",
				});
				return {
					taskConversationSessionId: ctx.expectedTaskConversationSessionId,
					agentId: "codex",
					identity: {
						sourceAgentId: "codex",
						nativeSessionId: metadata.nativeSessionId,
						transcriptPath: join(readOnlyDirectoryPath, ...rootMember.relativeTranscriptPath.split("/")),
						observedAt: ctx.now,
					},
					readOnlyHistoryOnly: true,
				};
			}
			const stagingHomeDirectoryPath = join(ctx.scratchDirectoryPath, `codex-staging-${metadata.nativeSessionId}`);
			await rm(stagingHomeDirectoryPath, { recursive: true, force: true });
			await extractPortableFileSetArchive({
				archivePath: ctx.archivePath,
				targetRootDirectoryPath: stagingHomeDirectoryPath,
			});
			const targetHomeDirectoryPath = await prepareManagedCodexConversationStorageHome(
				resolveUserCodexHomeDirectoryPath(process.env, ctx.targetWorktreePath ?? process.cwd()),
			);
			const imported = await importCodexConversationFamilyFromStagingHome({
				stagingHomeDirectoryPath,
				descriptor: metadata.family,
				targetHomeDirectoryPath,
				scratchDirectoryPath: join(ctx.scratchDirectoryPath, `codex-import-${metadata.nativeSessionId}`),
				importOwnerKey: ctx.importOwnerKey,
			});
			return {
				taskConversationSessionId: ctx.expectedTaskConversationSessionId,
				agentId: "codex",
				identity: {
					sourceAgentId: "codex",
					nativeSessionId: metadata.nativeSessionId,
					transcriptPath: imported.rootTranscriptPath,
					observedAt: ctx.now,
				},
				codexConversationStorageHomeDirectoryPath: targetHomeDirectoryPath,
				readOnlyHistoryOnly: false,
			};
		},
	};
}
