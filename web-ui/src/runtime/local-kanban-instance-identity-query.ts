import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

export interface LocalKanbanInstanceIdentity {
	persistentKanbanInstanceId: string;
	displayName: string;
}

// 本机的持久实例身份（只读一次、本页缓存）：跨实例认领据它判定卡上记的实例是不是本机，设备标注据它写出本机的显示名。
// 读不到（runtime 还没就绪、或旧 runtime 不支持）时返回 null，下次调用再读。
let localKanbanInstanceIdentityPromise: Promise<LocalKanbanInstanceIdentity | null> | null = null;
export function readLocalKanbanInstanceIdentity(): Promise<LocalKanbanInstanceIdentity | null> {
	localKanbanInstanceIdentityPromise ??= (async () => {
		try {
			const { identity } = await getRuntimeTrpcClient(null).peerInstanceAccess.getLocalInstanceOverview.query();
			return { persistentKanbanInstanceId: identity.persistentKanbanInstanceId, displayName: identity.displayName };
		} catch {
			localKanbanInstanceIdentityPromise = null;
			return null;
		}
	})();
	return localKanbanInstanceIdentityPromise;
}
