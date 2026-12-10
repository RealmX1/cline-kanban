import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import type { RuntimeTaskConversationHistoryPageResponse } from "@/runtime/types";

const MAX_CLIENT_CACHE_ENTRIES = 24;
const MAX_CLIENT_CACHE_BYTES = 32 * 1024 * 1024;

export interface TaskConversationHistoryClientCacheEntry {
	workspaceId: string;
	peerInstanceId: string | null;
	workspaceTaskId: string;
	taskConversationSessionId: string;
	page: RuntimeTaskConversationHistoryPageResponse;
	snapshotHeadCursor: string | null;
	capturedAtEpochMs: number;
	lastSyncedAtEpochMs: number;
	cachedDeferredBodyCount: number;
	scrollTop: number | null;
	expandedGroupKeys: string[];
	expandedItemIds: string[];
	approximateBytes: number;
}

const cacheEntries = new Map<string, TaskConversationHistoryClientCacheEntry>();

export function buildTaskConversationHistoryClientCacheKey(
	workspaceId: string,
	workspaceTaskId: string,
	taskConversationSessionId: string,
	taskIncarnationCreatedAtEpochMs?: number | null,
): string {
	return JSON.stringify([
		workspaceId,
		workspaceTaskId,
		taskConversationSessionId,
		taskIncarnationCreatedAtEpochMs ?? null,
	]);
}

export function estimateTaskConversationHistoryPageBytes(page: RuntimeTaskConversationHistoryPageResponse): number {
	let bytes = 256;
	for (const message of page.messages) {
		bytes += 128 + message.id.length * 2 + message.content.length * 2;
		if (message.meta?.contentSummary) {
			bytes += message.meta.contentSummary.length * 2;
		}
	}
	return bytes;
}

function getTotalCachedBytes(): number {
	let total = 0;
	for (const entry of cacheEntries.values()) {
		total += entry.approximateBytes;
	}
	return total;
}

function evictIfNeeded(protectedKey: string): void {
	let totalBytes = getTotalCachedBytes();
	for (const [key, entry] of cacheEntries) {
		if (cacheEntries.size <= MAX_CLIENT_CACHE_ENTRIES && totalBytes <= MAX_CLIENT_CACHE_BYTES) {
			break;
		}
		if (key === protectedKey) continue;
		cacheEntries.delete(key);
		totalBytes -= entry.approximateBytes;
	}
}

export function getTaskConversationHistoryClientCacheEntry(
	key: string,
): TaskConversationHistoryClientCacheEntry | null {
	const existing = cacheEntries.get(key);
	if (!existing) return null;
	// Refresh LRU recency
	cacheEntries.delete(key);
	cacheEntries.set(key, existing);
	return existing;
}

export function setTaskConversationHistoryClientCacheEntry(
	key: string,
	input: Omit<TaskConversationHistoryClientCacheEntry, "peerInstanceId" | "approximateBytes"> & {
		approximateBytes?: number;
	},
): TaskConversationHistoryClientCacheEntry {
	const peerTarget = parsePeerKanbanInstanceQualifiedWorkspaceId(input.workspaceId);
	const entry: TaskConversationHistoryClientCacheEntry = {
		...input,
		peerInstanceId: peerTarget?.persistentKanbanInstanceId ?? null,
		approximateBytes: input.approximateBytes ?? estimateTaskConversationHistoryPageBytes(input.page),
	};
	if (cacheEntries.has(key)) {
		cacheEntries.delete(key);
	}
	cacheEntries.set(key, entry);
	evictIfNeeded(key);
	return entry;
}

export function updateTaskConversationHistoryClientCacheUiState(
	key: string,
	patch: {
		scrollTop?: number | null;
		expandedGroupKeys?: string[];
		expandedItemIds?: string[];
	},
): void {
	const existing = cacheEntries.get(key);
	if (!existing) return;
	const updated: TaskConversationHistoryClientCacheEntry = {
		...existing,
		...(patch.scrollTop !== undefined ? { scrollTop: patch.scrollTop } : {}),
		...(patch.expandedGroupKeys !== undefined ? { expandedGroupKeys: patch.expandedGroupKeys } : {}),
		...(patch.expandedItemIds !== undefined ? { expandedItemIds: patch.expandedItemIds } : {}),
	};
	cacheEntries.delete(key);
	cacheEntries.set(key, updated);
}

export function purgeTaskConversationHistoryClientCacheForPeerInstance(peerInstanceId: string): void {
	for (const [key, entry] of [...cacheEntries]) {
		if (entry.peerInstanceId === peerInstanceId) {
			cacheEntries.delete(key);
		}
	}
}

export function resetTaskConversationHistoryClientCacheForTests(): void {
	cacheEntries.clear();
}
