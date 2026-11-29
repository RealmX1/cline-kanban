import type { RuntimeBoardCard } from "../../core/api-contract";
import { readPeerTaskClaimRecord } from "./peer-task-claim-record-store";

// 工作树准备的第三个来源：认领而来、还在等来源确认迁出的卡，从认领材料（已 fetch 进本机仓库的 H/I/W 提交）
// 物化工作树，而不是从 baseRef 新建。只在 awaiting_source_release 阶段生效：激活后工作树若被删掉再重建，
// 照常从 baseRef 开始，不会把迁移那一刻的旧状态复活。
export interface PeerTaskClaimWorktreeSource {
	claimId: string;
	headCommit: string;
	indexCommit: string;
	worktreeCommit: string;
	headBranchName: string | null;
}

export async function resolvePeerTaskClaimWorktreeSource(input: {
	workspaceId: string;
	card: RuntimeBoardCard;
}): Promise<PeerTaskClaimWorktreeSource | null> {
	const transfer = input.card.taskPeerInstanceOwnershipTransfer;
	if (transfer?.role !== "claimed_from_peer_instance" || transfer.phase !== "awaiting_source_release") return null;
	const record = await readPeerTaskClaimRecord(transfer.claimId);
	// 只迁卡片的认领没有 Git 材料：不从认领材料物化（激活前被围栏，激活后按 baseRef 照常新建）。
	if (record?.manifest && record.manifest.git === null) return null;
	if (
		!record?.manifest ||
		record.target.workspaceId !== input.workspaceId ||
		record.reservedTargetTaskId !== input.card.id ||
		record.targetTaskIncarnationCreatedAtEpochMs !== input.card.createdAt
	)
		throw new Error("认领记录与卡片不一致，不能从认领材料物化工作树。");
	return {
		claimId: record.claimId,
		headCommit: record.manifest.git?.headCommit ?? "",
		indexCommit: record.manifest.git?.indexCommit ?? "",
		worktreeCommit: record.manifest.git?.worktreeCommit ?? "",
		headBranchName: record.manifest.git?.headBranchName ?? null,
	};
}
