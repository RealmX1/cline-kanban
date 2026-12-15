import { useSyncExternalStore } from "react";
import type { RuntimeClaudeAccountUsageMonitorSnapshot } from "@/runtime/types";

let latestSnapshot: RuntimeClaudeAccountUsageMonitorSnapshot | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function getSnapshot(): RuntimeClaudeAccountUsageMonitorSnapshot | null {
	return latestSnapshot;
}

export function observeClaudeAccountUsageMonitorSnapshot(snapshot: RuntimeClaudeAccountUsageMonitorSnapshot): void {
	if (latestSnapshot && snapshot.updatedAtEpochMs < latestSnapshot.updatedAtEpochMs) {
		return;
	}
	latestSnapshot = snapshot;
	for (const listener of listeners) {
		listener();
	}
}

export function resetClaudeAccountUsageMonitorStoreForTests(): void {
	latestSnapshot = null;
	for (const listener of listeners) {
		listener();
	}
}

export function useClaudeAccountUsageMonitorSnapshot(): RuntimeClaudeAccountUsageMonitorSnapshot | null {
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
