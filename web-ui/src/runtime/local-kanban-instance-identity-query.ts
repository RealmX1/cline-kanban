import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

export interface LocalKanbanInstanceIdentity {
	persistentKanbanInstanceId: string;
	displayName: string;
}

type LocalKanbanInstanceIdentityListener = (identity: LocalKanbanInstanceIdentity | null) => void;

// 本机的持久实例身份（按需读取、本页缓存，支持本机改名后即时刷新）：
// 跨实例认领据它判定卡上记的实例是不是本机，设备标注据它写出本机的显示名。
// 读不到（runtime 还没就绪、或旧 runtime 不支持）时返回 null，下次调用再读。
let cachedLocalKanbanInstanceIdentity: LocalKanbanInstanceIdentity | null = null;
let localKanbanInstanceIdentityPromise: Promise<LocalKanbanInstanceIdentity | null> | null = null;
let localKanbanInstanceIdentityCacheGeneration = 0;
const localKanbanInstanceIdentityListeners = new Set<LocalKanbanInstanceIdentityListener>();

function notifyLocalKanbanInstanceIdentityListeners(identity: LocalKanbanInstanceIdentity | null): void {
	for (const listener of localKanbanInstanceIdentityListeners) {
		listener(identity);
	}
}

export function getCachedLocalKanbanInstanceIdentity(): LocalKanbanInstanceIdentity | null {
	return cachedLocalKanbanInstanceIdentity;
}

export function updateCachedLocalKanbanInstanceIdentity(identity: LocalKanbanInstanceIdentity): void {
	localKanbanInstanceIdentityCacheGeneration += 1;
	cachedLocalKanbanInstanceIdentity = identity;
	localKanbanInstanceIdentityPromise = Promise.resolve(identity);
	notifyLocalKanbanInstanceIdentityListeners(identity);
}

export function invalidateLocalKanbanInstanceIdentityCache(): void {
	localKanbanInstanceIdentityCacheGeneration += 1;
	cachedLocalKanbanInstanceIdentity = null;
	localKanbanInstanceIdentityPromise = null;
	notifyLocalKanbanInstanceIdentityListeners(null);
}

export function subscribeLocalKanbanInstanceIdentity(listener: LocalKanbanInstanceIdentityListener): () => void {
	localKanbanInstanceIdentityListeners.add(listener);
	return () => {
		localKanbanInstanceIdentityListeners.delete(listener);
	};
}

export function readLocalKanbanInstanceIdentity(): Promise<LocalKanbanInstanceIdentity | null> {
	if (!localKanbanInstanceIdentityPromise) {
		const readGeneration = localKanbanInstanceIdentityCacheGeneration;
		localKanbanInstanceIdentityPromise = (async () => {
			try {
				const { identity } = await getRuntimeTrpcClient(null).peerInstanceAccess.getLocalInstanceOverview.query();
				const nextIdentity: LocalKanbanInstanceIdentity = {
					persistentKanbanInstanceId: identity.persistentKanbanInstanceId,
					displayName: identity.displayName,
				};
				// 若读取在途期间本机刚完成改名或缓存失效，丢弃旧结果避免覆盖最新显示名。
				if (readGeneration !== localKanbanInstanceIdentityCacheGeneration) {
					return cachedLocalKanbanInstanceIdentity;
				}
				cachedLocalKanbanInstanceIdentity = nextIdentity;
				notifyLocalKanbanInstanceIdentityListeners(nextIdentity);
				return nextIdentity;
			} catch {
				if (readGeneration === localKanbanInstanceIdentityCacheGeneration) {
					localKanbanInstanceIdentityPromise = null;
				}
				return null;
			}
		})();
	}
	return localKanbanInstanceIdentityPromise;
}
