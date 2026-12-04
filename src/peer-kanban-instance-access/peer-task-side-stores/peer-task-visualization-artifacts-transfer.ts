import { join } from "node:path";
import { z } from "zod";
import { taskVisualizationArtifactSchema } from "../../core/task-visualization-artifact-contract";
import { raiseTaskVisualizationPublicationStagingSequenceToAtLeast } from "../../task-visualization-artifacts/stage-task-visualization-publication";
import { taskVisualizationTaskStorageDirectory } from "../../task-visualization-artifacts/task-visualization-artifact-storage-paths";
import { TaskVisualizationArtifactStore } from "../../task-visualization-artifacts/task-visualization-artifact-store";
import { listRegularFilesUnderDirectory } from "../peer-task-native-conversation/portable-file-set-archive";
import type { PeerTaskSideStoreTransfer } from "./peer-task-side-store-transfer";

// 任务可视化：带上全部已发布修订（修订历史与版本号原样保留），到本机按本机卡改写归属与署名。
// 限制：可视化 ID 由发布时的 key（没给 key 时是来源机器上源 HTML 的绝对路径）推出；本机再发布同一份源文件时，
// 没给 key 的会成为一个新的可视化，而不是导入那条的新版本。

const visualizationSnapshotSchema = z.object({ latestArtifacts: z.array(taskVisualizationArtifactSchema) });

// 缺省每次操作按当时的 runtime home 建 store（不在构造时固定路径）。
export function createPeerTaskVisualizationArtifactsTransfer(
	injectedStore?: TaskVisualizationArtifactStore,
): PeerTaskSideStoreTransfer {
	const storeOf = () => injectedStore ?? new TaskVisualizationArtifactStore();
	return {
		storeName: "task_visualization_artifacts",
		storeDisplayName: "任务可视化",
		exportSnapshot: async (context) => {
			const store = storeOf();
			const registry = await store.readRegistry(context.sourceWorkspaceId, context.sourceTaskId);
			if (!registry.artifacts.length) return null;
			const taskStorageDirectoryPath = taskVisualizationTaskStorageDirectory(
				store.runtimeHomeDirectoryPath,
				context.sourceWorkspaceId,
				context.sourceTaskId,
			);
			const files = [];
			for (const artifact of registry.artifacts) {
				const revisionsDirectoryPath = join(
					taskStorageDirectoryPath,
					artifact.visualizationArtifactId,
					"published-revisions",
				);
				for (const relativePath of await listRegularFilesUnderDirectory(revisionsDirectoryPath)) {
					// 正在接受中的临时目录不是已发布修订。
					if (relativePath.split("/")[0]?.includes(".being-")) continue;
					files.push({
						sourcePath: join(revisionsDirectoryPath, relativePath),
						relativePath: `${artifact.visualizationArtifactId}/published-revisions/${relativePath}`,
					});
				}
			}
			return { storeMetadata: { latestArtifacts: registry.artifacts }, files };
		},
		importSnapshot: async (context, snapshot) => {
			const { latestArtifacts } = visualizationSnapshotSchema.parse(snapshot.storeMetadata);
			if (!snapshot.extractedFilesDirectoryPath) return { notices: [] };
			const store = storeOf();
			await store.importPublishedRevisionsFromPeerInstanceClaim({
				workspaceId: context.targetWorkspaceId,
				workspaceRepositoryPath: context.targetRepositoryPath,
				taskId: context.targetTaskId,
				sourceTaskStorageDirectoryPath: snapshot.extractedFilesDirectoryPath,
				latestSourceArtifacts: latestArtifacts,
				mapSessionId: context.mapTaskConversationSessionId,
			});
			// 序号按导出时的登记表算，与上面是否跳过（重放）无关：登记写完、抬序号之前中断的，重放照样抬上去。
			// 序号按任务分配、各可视化共用，登记表里各条最新序号的最大值就是来源分配过的最大序号。
			await raiseTaskVisualizationPublicationStagingSequenceToAtLeast({
				runtimeHomeDirectoryPath: store.runtimeHomeDirectoryPath,
				workspaceId: context.targetWorkspaceId,
				taskId: context.targetTaskId,
				minimumPublicationStagingSequence: Math.max(
					0,
					...latestArtifacts.map((artifact) => artifact.latestSourcePublicationStagingSequence ?? 0),
				),
			});
			return { notices: [] };
		},
	};
}
