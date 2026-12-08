// 跨实例认领的附属存储（prompts、可视化、findings、部署后验证定义、commit provenance）：
// A 冻结时每个存储各导出一份「可移植文件集」材料（JSON 描述 + 随附文件），B 在会话导入之后、激活之前
// 经各存储自己的唯一写点导入，并改写归属（workspace、任务、会话 ID）。
//
// 原则：
// - 尽力而为：某个存储导不出来或导不进去只记一条提示，不拦认领，也不影响执行归属。
// - 每个存储的导入各自幂等（重放跳过已导入的条目），认领记录逐个存储打完成标记，重启后从没做完的继续。
// - 只迁「定义与内容」，不迁来源机器上的过程状态（待处理的预览请求、部署组里的验证结论、执行中的状态）。

import { rm } from "node:fs/promises";
import { z } from "zod";
import type { PeerTaskPortableArchiveCompressionEncoding } from "../../core/peer-task-claim-protocol-contract";
import {
	extractPortableFileSetArchive,
	type PortableFileSetArchiveSourceFile,
	readPortableFileSetArchiveHeader,
	writePortableFileSetArchive,
} from "../peer-task-native-conversation/portable-file-set-archive";

export const PEER_TASK_SIDE_STORE_NAMES = [
	"post_deploy_verification_definitions",
	"task_commit_integration_provenance",
	"task_visualization_artifacts",
	"task_scoped_prompts",
	"exploratory_findings",
] as const;
export type PeerTaskSideStoreName = (typeof PEER_TASK_SIDE_STORE_NAMES)[number];
export const peerTaskSideStoreNameSchema = z.enum(PEER_TASK_SIDE_STORE_NAMES);

// 来源关系的只读快照也装在 side_store_snapshot 里（用这个标签）：它不是要导入的存储，认领方另存给界面显示。
export const SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL = "source_relation_neighborhood_snapshot";

export interface PeerTaskSideStoreExportContext {
	sourceWorkspaceId: string;
	sourceRepositoryPath: string;
	sourceTaskId: string;
	sourceTaskIncarnationCreatedAtEpochMs: number;
	// 这张卡名下的全部会话 ID（主会话、侧会话；交接过主会话时含交接前后的两条）。
	sourceTaskConversationSessionIds: readonly string[];
	// 导出过程中需要临时落盘的文件放这里（调用方负责清理）。
	scratchDirectoryPath: string;
}

export interface PeerTaskSideStoreExport {
	// 存储自己的 JSON 描述，B 侧按该存储的 schema 解析（来源是对端，按不可信输入处理）。
	storeMetadata: unknown;
	files: PortableFileSetArchiveSourceFile[];
}

export interface PeerTaskSideStoreImportContext {
	claimId: string;
	sourcePersistentKanbanInstanceId: string;
	sourceKanbanInstanceDisplayName: string;
	sourceTask: { workspaceId: string; taskId: string; taskIncarnationCreatedAtEpochMs: number };
	targetWorkspaceId: string;
	targetRepositoryPath: string;
	targetTaskId: string;
	targetTaskIncarnationCreatedAtEpochMs: number;
	// 来源会话 ID → 本机会话 ID；不在这张卡名下的会话返回 null。
	mapTaskConversationSessionId: (sourceSessionId: string) => string | null;
	// 本机会话的历史里有没有来源的轮次与消息（原生对话迁过来了）。没有的：turn 锚、草稿的已用证据都不能沿用，
	// 否则会指到本机全新对话里同号的不相干轮次。
	isTargetTaskConversationSessionNativelyContinued: (targetSessionId: string) => boolean;
	// 本机这个会话的 turn checkpoint 里有没有这个提交（随认领迁过来并发布了）。没有的 turnCheckpointCommit 不沿用。
	// 缺省按「没有」处理。
	isTurnCheckpointCommitRetainedForTargetSession?: (targetSessionId: string, commit: string) => boolean;
	now: number;
}

export interface PeerTaskSideStoreImportResult {
	// 给人看的提示（例如「3 条 findings 因本机项目已满没导入」）；全部导入时为空。
	notices: string[];
}

export interface PeerTaskSideStoreTransfer {
	storeName: PeerTaskSideStoreName;
	// 提示里用的中文名，例如「任务作用域的 prompts」。
	storeDisplayName: string;
	// 没有可迁移的内容时返回 null（不产生材料）。
	exportSnapshot(context: PeerTaskSideStoreExportContext): Promise<PeerTaskSideStoreExport | null>;
	importSnapshot(
		context: PeerTaskSideStoreImportContext,
		snapshot: { storeMetadata: unknown; extractedFilesDirectoryPath: string | null },
	): Promise<PeerTaskSideStoreImportResult>;
}

const peerTaskSideStoreArchiveMetadataSchema = z.object({
	schemaVersion: z.literal(1),
	storeName: peerTaskSideStoreNameSchema,
	storeMetadata: z.unknown(),
});

export async function exportPeerTaskSideStoreArchive(input: {
	transfer: PeerTaskSideStoreTransfer;
	context: PeerTaskSideStoreExportContext;
	outputPath: string;
	archiveFormatVersion?: 1 | 2;
	compressionEncoding?: PeerTaskPortableArchiveCompressionEncoding;
}): Promise<{ byteLength: number } | null> {
	const exported = await input.transfer.exportSnapshot(input.context);
	if (!exported) return null;
	const { byteLength } = await writePortableFileSetArchive({
		outputPath: input.outputPath,
		metadata: {
			schemaVersion: 1,
			storeName: input.transfer.storeName,
			storeMetadata: exported.storeMetadata,
		} satisfies z.infer<typeof peerTaskSideStoreArchiveMetadataSchema>,
		files: exported.files,
		archiveFormatVersion: input.archiveFormatVersion,
		compressionEncoding: input.compressionEncoding,
	});
	return { byteLength };
}

export async function importPeerTaskSideStoreArchive(input: {
	transfer: PeerTaskSideStoreTransfer;
	context: PeerTaskSideStoreImportContext;
	archivePath: string;
	// 解包随附文件用的空目录（先清空再解，重放不受上次残留影响）。
	scratchDirectoryPath: string;
}): Promise<PeerTaskSideStoreImportResult> {
	const { header } = await readPortableFileSetArchiveHeader(input.archivePath);
	const metadata = peerTaskSideStoreArchiveMetadataSchema.parse(header.metadata);
	if (metadata.storeName !== input.transfer.storeName)
		throw new Error(`材料标的存储（${metadata.storeName}）与清单不符。`);
	let extractedFilesDirectoryPath: string | null = null;
	if (header.files.length) {
		await rm(input.scratchDirectoryPath, { recursive: true, force: true });
		await extractPortableFileSetArchive({
			archivePath: input.archivePath,
			targetRootDirectoryPath: input.scratchDirectoryPath,
		});
		extractedFilesDirectoryPath = input.scratchDirectoryPath;
	}
	try {
		return await input.transfer.importSnapshot(input.context, {
			storeMetadata: metadata.storeMetadata,
			extractedFilesDirectoryPath,
		});
	} finally {
		if (extractedFilesDirectoryPath)
			await rm(extractedFilesDirectoryPath, { recursive: true, force: true }).catch(() => undefined);
	}
}
