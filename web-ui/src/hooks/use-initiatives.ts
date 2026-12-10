import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
	createInitiativeOnRuntime,
	listInitiativesOnRuntime,
	setInitiativeArchivedOnRuntime,
	updateInitiativeOnRuntime,
} from "@/runtime/initiative-query";
import type {
	RuntimeInitiative,
	RuntimeInitiativeArchiveRequest,
	RuntimeInitiativeCreateRequest,
	RuntimeInitiativeUpdateRequest,
	RuntimeProjectSummary,
} from "@/runtime/types";

let sharedInitiatives: RuntimeInitiative[] = [];
let sharedError: string | null = null;
let sharedInitialReadCompleted = false;
let sharedVersion = 0;
let sharedStoreGeneration = 0;
let sharedHasAuthoritativeSnapshot = false;
let sharedReadPromise: Promise<void> | null = null;
let sharedRefreshQueued = false;
let sharedMissingSnapshotRefreshQueued = false;
let sharedRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let sharedRefreshTimerSkipsWhenAuthoritativeSnapshot = false;
let lastSharedRefreshAt = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function getSnapshot(): RuntimeInitiative[] {
	return sharedInitiatives;
}

function getErrorSnapshot(): string | null {
	return sharedError;
}

function getIsLoadingSnapshot(): boolean {
	return !sharedInitialReadCompleted;
}

function notifyListeners(): void {
	for (const listener of listeners) listener();
}

export function resetSharedInitiativesForTests(): void {
	if (sharedRefreshTimer !== null) clearTimeout(sharedRefreshTimer);
	sharedStoreGeneration += 1;
	sharedInitiatives = [];
	sharedError = null;
	sharedInitialReadCompleted = false;
	sharedVersion = 0;
	sharedHasAuthoritativeSnapshot = false;
	sharedReadPromise = null;
	sharedRefreshQueued = false;
	sharedMissingSnapshotRefreshQueued = false;
	sharedRefreshTimer = null;
	sharedRefreshTimerSkipsWhenAuthoritativeSnapshot = false;
	lastSharedRefreshAt = 0;
}

function sortInitiatives(initiatives: readonly RuntimeInitiative[]): RuntimeInitiative[] {
	return [...initiatives].sort(
		(left, right) => right.updatedAt - left.updatedAt || left.initiativeId.localeCompare(right.initiativeId),
	);
}

function replaceSharedInitiativesFromRead(initiatives: readonly RuntimeInitiative[]): void {
	if (initiatives.length > 0) {
		mergeSharedInitiatives(initiatives);
		return;
	}
	sharedVersion += 1;
	sharedInitiatives = sortInitiatives(initiatives);
	sharedError = null;
	sharedInitialReadCompleted = true;
	notifyListeners();
}

function mergeSharedInitiatives(initiatives: readonly RuntimeInitiative[]): void {
	const byId = new Map(sharedInitiatives.map((initiative) => [initiative.initiativeId, initiative] as const));
	for (const incoming of initiatives) {
		const existing = byId.get(incoming.initiativeId);
		if (!existing || existing.updatedAt <= incoming.updatedAt) byId.set(incoming.initiativeId, incoming);
	}
	sharedVersion += 1;
	sharedInitiatives = sortInitiatives([...byId.values()]);
	sharedError = null;
	sharedInitialReadCompleted = true;
	notifyListeners();
}

function upsertSharedInitiative(initiative: RuntimeInitiative): void {
	const existing = sharedInitiatives.find((candidate) => candidate.initiativeId === initiative.initiativeId);
	if (existing && existing.updatedAt > initiative.updatedAt) return;
	mergeSharedInitiatives([initiative]);
}

function scheduleSharedRefresh(skipWhenAuthoritativeSnapshot = false): void {
	if (sharedRefreshTimer !== null) {
		if (!skipWhenAuthoritativeSnapshot) sharedRefreshTimerSkipsWhenAuthoritativeSnapshot = false;
		return;
	}
	sharedRefreshTimerSkipsWhenAuthoritativeSnapshot = skipWhenAuthoritativeSnapshot;
	const delay = Math.max(0, 1_000 - (Date.now() - lastSharedRefreshAt));
	sharedRefreshTimer = setTimeout(() => {
		const skipWhenAuthoritativeSnapshot = sharedRefreshTimerSkipsWhenAuthoritativeSnapshot;
		const shouldSkip = skipWhenAuthoritativeSnapshot && sharedHasAuthoritativeSnapshot;
		sharedRefreshTimer = null;
		sharedRefreshTimerSkipsWhenAuthoritativeSnapshot = false;
		if (shouldSkip) return;
		void refreshSharedInitiatives(skipWhenAuthoritativeSnapshot).catch(() => undefined);
	}, delay);
}

async function refreshSharedInitiatives(skipWhenAuthoritativeSnapshot = false): Promise<void> {
	if (sharedReadPromise) {
		if (skipWhenAuthoritativeSnapshot) sharedMissingSnapshotRefreshQueued = true;
		else sharedRefreshQueued = true;
		return sharedReadPromise;
	}
	const requestVersion = sharedVersion;
	const requestGeneration = sharedStoreGeneration;
	const readPromise = (async () => {
		const response = await listInitiativesOnRuntime();
		if (requestGeneration !== sharedStoreGeneration) return;
		if (requestVersion === sharedVersion) replaceSharedInitiativesFromRead(response.initiatives);
		else mergeSharedInitiatives(response.initiatives);
	})();
	sharedReadPromise = readPromise;
	try {
		await readPromise;
	} catch (failure) {
		if (requestGeneration === sharedStoreGeneration && requestVersion === sharedVersion) {
			sharedError = failure instanceof Error ? failure.message : String(failure);
			sharedInitialReadCompleted = true;
			notifyListeners();
		}
		throw failure;
	} finally {
		if (requestGeneration === sharedStoreGeneration && sharedReadPromise === readPromise) {
			sharedReadPromise = null;
			lastSharedRefreshAt = Date.now();
			const shouldQueueWriteRefresh = sharedRefreshQueued;
			const shouldQueueMissingSnapshotRefresh =
				sharedMissingSnapshotRefreshQueued && !sharedHasAuthoritativeSnapshot;
			sharedRefreshQueued = false;
			sharedMissingSnapshotRefreshQueued = false;
			if (shouldQueueWriteRefresh) scheduleSharedRefresh(false);
			else if (shouldQueueMissingSnapshotRefresh) scheduleSharedRefresh(true);
		}
	}
}

export interface UseInitiativesOptions {
	enabled?: boolean;
	projects?: readonly RuntimeProjectSummary[];
	initiativeSnapshot?: readonly RuntimeInitiative[];
	initiativeSnapshotIsAuthoritative?: boolean;
}

export function useInitiatives({
	enabled = true,
	projects,
	initiativeSnapshot,
	initiativeSnapshotIsAuthoritative,
}: UseInitiativesOptions = {}) {
	const initiatives = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
	const error = useSyncExternalStore(subscribe, getErrorSnapshot, getErrorSnapshot);
	const isLoading = useSyncExternalStore(subscribe, getIsLoadingSnapshot, getIsLoadingSnapshot) && enabled;
	const hasAuthoritativeSnapshot = initiativeSnapshotIsAuthoritative ?? initiativeSnapshot !== undefined;
	const refresh = useCallback(async () => {
		await refreshSharedInitiatives();
	}, []);
	useEffect(() => {
		const providesStreamSnapshot =
			initiativeSnapshot !== undefined || initiativeSnapshotIsAuthoritative !== undefined;
		if (providesStreamSnapshot) {
			sharedHasAuthoritativeSnapshot = enabled && hasAuthoritativeSnapshot;
			if (sharedHasAuthoritativeSnapshot) sharedMissingSnapshotRefreshQueued = false;
			if (
				sharedHasAuthoritativeSnapshot &&
				sharedRefreshTimer !== null &&
				sharedRefreshTimerSkipsWhenAuthoritativeSnapshot
			) {
				clearTimeout(sharedRefreshTimer);
				sharedRefreshTimer = null;
				sharedRefreshTimerSkipsWhenAuthoritativeSnapshot = false;
			}
		}
		if (enabled && hasAuthoritativeSnapshot && initiativeSnapshot !== undefined)
			mergeSharedInitiatives([...initiativeSnapshot]);
		if (enabled && !hasAuthoritativeSnapshot && !sharedHasAuthoritativeSnapshot) scheduleSharedRefresh(true);
	}, [enabled, projects, hasAuthoritativeSnapshot, initiativeSnapshot, initiativeSnapshotIsAuthoritative]);
	const createInitiative = useCallback(
		async (input: RuntimeInitiativeCreateRequest) => {
			const requestGeneration = sharedStoreGeneration;
			const initiative = await createInitiativeOnRuntime(input);
			if (requestGeneration !== sharedStoreGeneration) return initiative;
			upsertSharedInitiative(initiative);
			await refresh().catch(() => undefined);
			return initiative;
		},
		[refresh],
	);
	const updateInitiative = useCallback(
		async (input: RuntimeInitiativeUpdateRequest) => {
			const requestGeneration = sharedStoreGeneration;
			const initiative = await updateInitiativeOnRuntime(input);
			if (requestGeneration !== sharedStoreGeneration) return initiative;
			upsertSharedInitiative(initiative);
			await refresh().catch(() => undefined);
			return initiative;
		},
		[refresh],
	);
	const setInitiativeArchived = useCallback(
		async (input: RuntimeInitiativeArchiveRequest) => {
			const requestGeneration = sharedStoreGeneration;
			const initiative = await setInitiativeArchivedOnRuntime(input);
			if (requestGeneration !== sharedStoreGeneration) return initiative;
			upsertSharedInitiative(initiative);
			await refresh().catch(() => undefined);
			return initiative;
		},
		[refresh],
	);
	return { initiatives, isLoading, error, refresh, createInitiative, updateInitiative, setInitiativeArchived };
}
