import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

// 本机缓存的「上次读到的远端看板」：只读本机缓存，不联系所属实例。所属实例离线时离线页据此只读展示任务。
export async function fetchLastReadPeerKanbanInstanceWorkspaceBoard(qualifiedWorkspaceId: string) {
	const { lastReadBoard } = await getRuntimeTrpcClient(null).peerInstanceAccess.readLastReadPeerWorkspaceBoard.query({
		qualifiedWorkspaceId,
	});
	return lastReadBoard;
}
