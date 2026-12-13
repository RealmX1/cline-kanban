import { useSyncExternalStore } from "react";
import type { SubscriptionQuotaForecastSnapshot } from "@/runtime/types";

let latestSubscriptionQuotaForecastSnapshot: SubscriptionQuotaForecastSnapshot | null = null;
let latestInvalidationRevision = -1;
let invalidationGeneration = 0;

const quotaForecastStoreListeners = new Set<() => void>();
const invalidationListeners = new Set<() => void>();

const subscribeToSubscriptionQuotaForecastStore = (listener: () => void) => {
	quotaForecastStoreListeners.add(listener);
	return () => {
		quotaForecastStoreListeners.delete(listener);
	};
};

const readSubscriptionQuotaForecastStoreSnapshot = () => latestSubscriptionQuotaForecastSnapshot;

const subscribeToSubscriptionQuotaForecastInvalidations = (listener: () => void) => {
	invalidationListeners.add(listener);
	return () => {
		invalidationListeners.delete(listener);
	};
};

const readSubscriptionQuotaForecastInvalidationGeneration = () => invalidationGeneration;

export function observeSubscriptionQuotaForecastSnapshot(snapshot: SubscriptionQuotaForecastSnapshot | null): void {
	latestSubscriptionQuotaForecastSnapshot = snapshot;
	for (const listener of quotaForecastStoreListeners) {
		listener();
	}
}

/**
 * 共享 WebSocket 只广播 revision（不含任何配额数值或状态标志），浏览器收到后通过此事件触发
 * 经鉴权的 `subscriptionQuota.getGatedForecast` 拉取，维持严格 Quota-Blind 通道隔离。
 */
export function notifySubscriptionQuotaForecastInvalidated(revision?: number): void {
	if (revision !== undefined) {
		if (revision <= latestInvalidationRevision) {
			return;
		}
		latestInvalidationRevision = revision;
	} else {
		// 重连 / 收到新基线快照时重置 revision 水位，防止 runtime 热重启后 revision 从 1 重新递增被误去重。
		latestInvalidationRevision = -1;
	}
	invalidationGeneration += 1;
	for (const listener of invalidationListeners) {
		listener();
	}
}

export function resetSubscriptionQuotaForecastStore(): void {
	latestSubscriptionQuotaForecastSnapshot = null;
	latestInvalidationRevision = -1;
	invalidationGeneration = 0;
	for (const listener of quotaForecastStoreListeners) {
		listener();
	}
	for (const listener of invalidationListeners) {
		listener();
	}
}

export function useSubscriptionQuotaForecast(): SubscriptionQuotaForecastSnapshot | null {
	return useSyncExternalStore(
		subscribeToSubscriptionQuotaForecastStore,
		readSubscriptionQuotaForecastStoreSnapshot,
		readSubscriptionQuotaForecastStoreSnapshot,
	);
}

export function useSubscriptionQuotaForecastInvalidationGeneration(): number {
	return useSyncExternalStore(
		subscribeToSubscriptionQuotaForecastInvalidations,
		readSubscriptionQuotaForecastInvalidationGeneration,
		readSubscriptionQuotaForecastInvalidationGeneration,
	);
}
