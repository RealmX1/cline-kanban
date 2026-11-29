import type { RuntimeAppRouterInputs, RuntimeAppRouterOutputs } from "@runtime-trpc";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

// 跨实例认领的界面传输（docs/peer-kanban-instance-task-claim.md）。
// - `peerTaskClaim.*` 是本机接口（不带项目 scope）：来源实例与项目一律传裸 ID，限定 ID 先拆开；
// - A 侧取消迁出 `taskPeerRelease.cancelAsOwningUser` 是本机项目的 workspace 接口，只能在本机项目里调。
// 改动状态的调用都只给显式的用户手势处理器（命名以 FromExplicitUserGesture 结尾）。

export type PeerTaskClaimPreviewRequest = RuntimeAppRouterInputs["peerTaskClaim"]["preview"];
export type PeerTaskClaimPreviewResponse = RuntimeAppRouterOutputs["peerTaskClaim"]["preview"];
export type PeerTaskClaimStartRequest = RuntimeAppRouterInputs["peerTaskClaim"]["start"];
export type PeerTaskClaimStartResponse = RuntimeAppRouterOutputs["peerTaskClaim"]["start"];
export type PeerTaskClaimRecord = RuntimeAppRouterOutputs["peerTaskClaim"]["getStatus"]["claims"][number];
export type PeerTaskClaimSourceRelationNeighborhoodSnapshotResponse =
	RuntimeAppRouterOutputs["peerTaskClaim"]["getSourceRelationNeighborhoodSnapshot"];
export type PeerTaskReleasePreviewTask = PeerTaskClaimPreviewResponse["source"]["tasks"][number];

const peerTaskClaimClient = () => getRuntimeTrpcClient(null).peerTaskClaim;

export const previewPeerTaskClaim = (input: PeerTaskClaimPreviewRequest) => peerTaskClaimClient().preview.query(input);

export const readPeerTaskClaimRecord = async (claimId: string): Promise<PeerTaskClaimRecord | null> =>
	(await peerTaskClaimClient().getStatus.query({ claimIds: [claimId] })).claims[0] ?? null;

export const readPeerTaskClaimRecords = async (claimIds: string[]): Promise<PeerTaskClaimRecord[]> =>
	claimIds.length ? (await peerTaskClaimClient().getStatus.query({ claimIds })).claims : [];

export const listClaimableSourceTasksOfPeerProject = (input: {
	sourcePeerInstanceId: string;
	sourceWorkspaceId: string;
}) => peerTaskClaimClient().listClaimableSourceTasks.query(input);

export const readPeerTaskClaimSourceRelationNeighborhoodSnapshot = (claimId: string) =>
	peerTaskClaimClient().getSourceRelationNeighborhoodSnapshot.query({ claimId });

export const startPeerTaskClaimFromExplicitUserGesture = (
	input: Omit<PeerTaskClaimStartRequest, "boardMutationInitiatorOfClaimedTaskCards">,
) => peerTaskClaimClient().start.mutate({ ...input, boardMutationInitiatorOfClaimedTaskCards: "web_ui_user_gesture" });

export const discardPeerTaskClaimFromExplicitUserGesture = (claimId: string) =>
	peerTaskClaimClient().discard.mutate({ claimId });

// 界面上的明确确认就是本机用户的授权：原话记确认按钮上的文案，出处记界面入口。
export const copyPeerTaskClaimAsIndependentTaskFromExplicitUserGesture = (claimId: string, confirmationText: string) =>
	peerTaskClaimClient().copyAsIndependentTask.mutate({
		claimId,
		authorization: { userQuote: confirmationText, sourceReference: "web-ui 认领进度对话框的确认" },
	});

// 停止对账之后两边的卡各自可执行：界面上的明确确认就是授权，确认按钮的文案记为原话。
export const stopPeerTaskClaimCopyReconciliationFromExplicitUserGesture = (claimId: string, confirmationText: string) =>
	peerTaskClaimClient().stopCopyReconciliation.mutate({
		claimId,
		authorization: { userQuote: confirmationText, sourceReference: "web-ui 来源详情的确认" },
		boardMutationInitiator: "web_ui_user_gesture",
	});

export const cancelPeerTaskReleaseAsOwningUserFromExplicitUserGesture = (workspaceId: string, claimId: string) =>
	getRuntimeTrpcClient(workspaceId).taskPeerRelease.cancelAsOwningUser.mutate({ claimId });

// 本机的持久实例 ID（只读一次、缓存）：判定卡片上记的来源或认领方是不是本机，从而用裸项目 ID 而不是限定 ID 寻址。
let localPersistentKanbanInstanceIdPromise: Promise<string | null> | null = null;
export function readLocalPersistentKanbanInstanceId(): Promise<string | null> {
	localPersistentKanbanInstanceIdPromise ??= (async () => {
		try {
			return (await getRuntimeTrpcClient(null).peerInstanceAccess.getLocalInstanceOverview.query()).identity
				.persistentKanbanInstanceId;
		} catch {
			// 读不到（runtime 还没就绪、或客户端不支持）：下次再读。
			localPersistentKanbanInstanceIdPromise = null;
			return null;
		}
	})();
	return localPersistentKanbanInstanceIdPromise;
}
