import { isPeerTaskClaimRecordSettled } from "../core/peer-task-claim-local-contract";
import { listPeerTaskClaimRecords } from "./peer-task-claim/peer-task-claim-record-store";
import {
	isPeerTaskReleaseRecordOpen,
	peerTaskReleaseJournalStoreFor,
} from "./peer-task-release/peer-task-release-journal";

// 项目永久删除、重复项目合并之前的闸：项目里还有未结束的跨实例迁出（来源侧，含已迁出但对方未确认的）
// 或认领（目标侧）时拒绝。否则迁出记录、围栏与认领记录会失去它们指向的项目，执行归属就说不清了。
export async function assertProjectHasNoPendingPeerTaskOwnershipTransfer(workspaceId: string): Promise<void> {
	const releases = (await peerTaskReleaseJournalStoreFor(workspaceId).read()).releases.filter(
		(record) =>
			isPeerTaskReleaseRecordOpen(record) || (record.phase === "released" && record.acknowledgedAtEpochMs === null),
	);
	if (releases.length)
		throw new Error(
			`项目里还有 ${releases.length} 个任务正在迁到其他实例（或已迁出、对方还没确认）；等它们结束或取消迁出之后再操作。`,
		);
	const claims = (await listPeerTaskClaimRecords()).filter(
		(record) => record.target.workspaceId === workspaceId && !isPeerTaskClaimRecordSettled(record),
	);
	if (claims.length) throw new Error(`项目里还有 ${claims.length} 条进行中的跨实例认领；等它们结束或丢弃之后再操作。`);
}
