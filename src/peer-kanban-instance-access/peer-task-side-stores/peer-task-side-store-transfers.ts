import { peerTaskCommitIntegrationProvenanceTransfer } from "./peer-task-commit-integration-provenance-transfer";
import {
	createPeerTaskExploratoryFindingsTransfer,
	type PeerInstanceClaimExploratoryFindingsImporter,
} from "./peer-task-exploratory-findings-transfer";
import { peerTaskPostDeployVerificationDefinitionsTransfer } from "./peer-task-post-deploy-verification-definitions-transfer";
import { peerTaskScopedPromptsTransfer } from "./peer-task-scoped-prompts-transfer";
import { PEER_TASK_SIDE_STORE_NAMES, type PeerTaskSideStoreTransfer } from "./peer-task-side-store-transfer";
import { createPeerTaskVisualizationArtifactsTransfer } from "./peer-task-visualization-artifacts-transfer";

// 全部附属存储，按导入顺序排列（PEER_TASK_SIDE_STORE_NAMES）。findings 的导入须经 exploratory-api 的写点，
// 由 runtime 注入；A 侧只导出，不需要它。
export function createPeerTaskSideStoreTransfers(input: {
	importExploratoryFindings: PeerInstanceClaimExploratoryFindingsImporter | null;
}): PeerTaskSideStoreTransfer[] {
	const transfers = [
		peerTaskPostDeployVerificationDefinitionsTransfer,
		peerTaskCommitIntegrationProvenanceTransfer,
		createPeerTaskVisualizationArtifactsTransfer(),
		peerTaskScopedPromptsTransfer,
		createPeerTaskExploratoryFindingsTransfer(input.importExploratoryFindings),
	];
	return PEER_TASK_SIDE_STORE_NAMES.map((storeName) => {
		const transfer = transfers.find((candidate) => candidate.storeName === storeName);
		if (!transfer) throw new Error(`缺少附属存储 ${storeName} 的迁移实现。`);
		return transfer;
	});
}
