import { z } from "zod";
import {
	importTaskCommitIntegrationProvenanceFromPeerInstanceClaim,
	readTaskCommitIntegrationProvenanceEntryForPeerInstanceClaimExport,
} from "../../workspace/task-commit-integration-provenance";
import type { PeerTaskSideStoreTransfer } from "./peer-task-side-store-transfer";

// commit provenance：任务的创建锚点（来源的 base 边界）与观测到的任务提交随认领迁过来，本机据此继续判断「哪些提交是这个任务的、
// 是否已落地」，不会把来源上已有的任务提交当成 base 的一部分。
export const peerTaskCommitIntegrationProvenanceTransfer: PeerTaskSideStoreTransfer = {
	storeName: "task_commit_integration_provenance",
	storeDisplayName: "任务提交归属历史",
	exportSnapshot: async (context) => {
		const entry = await readTaskCommitIntegrationProvenanceEntryForPeerInstanceClaimExport(
			context.sourceWorkspaceId,
			context.sourceTaskId,
		);
		return entry ? { storeMetadata: { entry }, files: [] } : null;
	},
	importSnapshot: async (context, snapshot) => {
		const { entry } = z.object({ entry: z.unknown() }).parse(snapshot.storeMetadata);
		await importTaskCommitIntegrationProvenanceFromPeerInstanceClaim({
			workspaceId: context.targetWorkspaceId,
			targetTaskId: context.targetTaskId,
			sourceEntry: entry,
		});
		return { notices: [] };
	},
};
