import { useSyncExternalStore } from "react";

import type { RuntimeTaskEstimatedCostSummary } from "@/runtime/types";

// 全项目各任务卡的 Session Estimated Cost 叶子订阅 store。
//
// 沿用 task-resource-usage-snapshot-store 的设计模式：
//   - 按 `${workspaceId}\0${taskId}` 索引，天然覆盖当前项目看板、Focus View、置顶板与 All Projects 跨项目行；
//   - 叶子药丸按卡片复合键订阅，批量刷新时只通知数值发生可见变化的卡片，App 与卡体本身不重渲染。

export type TaskEstimatedCostWindowPreference = "off" | 15 | 30 | 60 | 360 | 1440;

export const TASK_ESTIMATED_COST_WINDOW_OPTIONS: ReadonlyArray<{
	value: TaskEstimatedCostWindowPreference;
	shortLabel: string;
	label: string;
}> = [
	{ value: 15, shortLabel: "15m", label: "近 15 分钟" },
	{ value: 30, shortLabel: "30m", label: "近 30 分钟" },
	{ value: 60, shortLabel: "1h", label: "近 1 小时" },
	{ value: 360, shortLabel: "6h", label: "近 6 小时" },
	{ value: 1440, shortLabel: "24h", label: "近 24 小时" },
	{ value: "off", shortLabel: "仅总计", label: "仅显示总计" },
];

export const DEFAULT_TASK_ESTIMATED_COST_WINDOW_PREFERENCE: TaskEstimatedCostWindowPreference = 60;
const WINDOW_PREFERENCE_STORAGE_KEY = "kanban:task-estimated-cost-window-preference";

type StoreListener = () => void;

let summariesByCompositeKey = new Map<string, RuntimeTaskEstimatedCostSummary>();
const listenersByCompositeKey = new Map<string, Set<StoreListener>>();
const preferenceListeners = new Set<StoreListener>();
const retainedExtraWorkspaceCounts = new Map<string, number>();
let extraWorkspaceSnapshot: readonly string[] = [];
const extraWorkspaceListeners = new Set<StoreListener>();

export interface TaskEstimatedCostScopeUpdateHints {
	preservedUnavailablePeerInstanceIds?: readonly string[];
	clearedPeerInstanceIds?: readonly string[];
	preservedUnavailableLocalScope?: boolean;
	localScopeCleared?: boolean;
}

function extractPeerInstanceIdPrefix(workspaceId: string): string | null {
	const tildeIndex = workspaceId.indexOf("~");
	return tildeIndex > 0 ? workspaceId.slice(0, tildeIndex) : null;
}

function commitNextSummaries(next: Map<string, RuntimeTaskEstimatedCostSummary>): void {
	const previous = summariesByCompositeKey;
	summariesByCompositeKey = next;
	const touched = new Set([...previous.keys(), ...next.keys()]);
	for (const key of touched) {
		if (!areSummariesVisiblyEqual(previous.get(key), next.get(key))) {
			emitTaskEstimatedCost(key);
		}
	}
}

function isValidWindowPreference(value: unknown): value is TaskEstimatedCostWindowPreference {
	return value === "off" || value === 15 || value === 30 || value === 60 || value === 360 || value === 1440;
}

function loadInitialWindowPreference(): TaskEstimatedCostWindowPreference {
	if (typeof window === "undefined") return DEFAULT_TASK_ESTIMATED_COST_WINDOW_PREFERENCE;
	try {
		const raw = window.localStorage.getItem(WINDOW_PREFERENCE_STORAGE_KEY);
		if (!raw) return DEFAULT_TASK_ESTIMATED_COST_WINDOW_PREFERENCE;
		if (raw === "off") return "off";
		const numeric = Number(raw);
		return isValidWindowPreference(numeric) ? numeric : DEFAULT_TASK_ESTIMATED_COST_WINDOW_PREFERENCE;
	} catch {
		return DEFAULT_TASK_ESTIMATED_COST_WINDOW_PREFERENCE;
	}
}

let currentWindowPreference: TaskEstimatedCostWindowPreference = loadInitialWindowPreference();

export function buildTaskEstimatedCostCompositeKey(workspaceId: string, taskCardId: string): string {
	return `${workspaceId}\0${taskCardId}`;
}

export function resolveEffectiveTaskEstimatedCostWindowMinutes(preference: TaskEstimatedCostWindowPreference): number {
	return preference === "off" ? 60 : preference;
}

export function formatTaskEstimatedCostWindowShortLabel(minutes: number): string {
	if (minutes % 60 === 0) return `${minutes / 60}h`;
	return `${minutes}m`;
}

export function getTaskEstimatedCostWindowPreference(): TaskEstimatedCostWindowPreference {
	return currentWindowPreference;
}

export function setTaskEstimatedCostWindowPreference(next: TaskEstimatedCostWindowPreference): void {
	if (!isValidWindowPreference(next) || next === currentWindowPreference) return;
	currentWindowPreference = next;
	if (typeof window !== "undefined") {
		try {
			window.localStorage.setItem(WINDOW_PREFERENCE_STORAGE_KEY, String(next));
		} catch {
			// 无痕模式或配额受限时忽略持久化失败。
		}
	}
	for (const listener of preferenceListeners) listener();
}

function subscribeToWindowPreference(listener: StoreListener): () => void {
	preferenceListeners.add(listener);
	return () => {
		preferenceListeners.delete(listener);
	};
}

export function useTaskEstimatedCostWindowPreference(): TaskEstimatedCostWindowPreference {
	return useSyncExternalStore(
		subscribeToWindowPreference,
		() => currentWindowPreference,
		() => DEFAULT_TASK_ESTIMATED_COST_WINDOW_PREFERENCE,
	);
}

function emitTaskEstimatedCost(compositeKey: string): void {
	for (const listener of listenersByCompositeKey.get(compositeKey) ?? []) {
		listener();
	}
}

function subscribeToTaskEstimatedCost(compositeKey: string, listener: StoreListener): () => void {
	const listeners = listenersByCompositeKey.get(compositeKey) ?? new Set<StoreListener>();
	listeners.add(listener);
	listenersByCompositeKey.set(compositeKey, listeners);
	return () => {
		const current = listenersByCompositeKey.get(compositeKey);
		if (!current) return;
		current.delete(listener);
		if (current.size === 0) {
			listenersByCompositeKey.delete(compositeKey);
		}
	};
}

function areSummariesVisiblyEqual(
	left: RuntimeTaskEstimatedCostSummary | undefined,
	right: RuntimeTaskEstimatedCostSummary | undefined,
): boolean {
	if (left === right) return true;
	if (!left || !right) return false;
	return JSON.stringify({ ...left, generatedAtEpochMs: 0 }) === JSON.stringify({ ...right, generatedAtEpochMs: 0 });
}

export function replaceTaskEstimatedCostSummaries(summaries: readonly RuntimeTaskEstimatedCostSummary[]): void {
	const next = new Map<string, RuntimeTaskEstimatedCostSummary>();
	for (const summary of summaries) {
		next.set(buildTaskEstimatedCostCompositeKey(summary.workspaceId, summary.taskId), summary);
	}
	commitNextSummaries(next);
}

export function clearTaskEstimatedCostSummariesForScopes(hints: TaskEstimatedCostScopeUpdateHints): void {
	const clearedPeerSet = new Set(hints.clearedPeerInstanceIds ?? []);
	const clearLocal = hints.localScopeCleared === true;
	if (clearedPeerSet.size === 0 && !clearLocal) return;
	const next = new Map<string, RuntimeTaskEstimatedCostSummary>();
	for (const [key, value] of summariesByCompositeKey) {
		const peerId = extractPeerInstanceIdPrefix(value.workspaceId);
		const shouldClear = peerId !== null ? clearedPeerSet.has(peerId) : clearLocal;
		if (!shouldClear) next.set(key, value);
	}
	commitNextSummaries(next);
}

export function replaceTaskEstimatedCostSummariesForScope(
	scopedWorkspaceIds: readonly string[] | undefined,
	summaries: readonly RuntimeTaskEstimatedCostSummary[],
	hints?: TaskEstimatedCostScopeUpdateHints,
): void {
	const preservedPeerSet = new Set(hints?.preservedUnavailablePeerInstanceIds ?? []);
	const clearedPeerSet = new Set(hints?.clearedPeerInstanceIds ?? []);
	const preserveLocal = hints?.preservedUnavailableLocalScope === true;
	const clearLocal = hints?.localScopeCleared === true;
	const scopeSet = scopedWorkspaceIds && scopedWorkspaceIds.length > 0 ? new Set(scopedWorkspaceIds) : null;

	const isPreserved = (workspaceId: string): boolean => {
		const peerId = extractPeerInstanceIdPrefix(workspaceId);
		return peerId !== null ? preservedPeerSet.has(peerId) : preserveLocal;
	};
	const isCleared = (workspaceId: string): boolean => {
		const peerId = extractPeerInstanceIdPrefix(workspaceId);
		return peerId !== null ? clearedPeerSet.has(peerId) : clearLocal;
	};

	const next = new Map<string, RuntimeTaskEstimatedCostSummary>();
	for (const [key, value] of summariesByCompositeKey) {
		if (isCleared(value.workspaceId)) continue;
		if (isPreserved(value.workspaceId)) {
			next.set(key, value);
			continue;
		}
		if (scopeSet !== null && !scopeSet.has(value.workspaceId)) {
			next.set(key, value);
		}
	}
	for (const summary of summaries) {
		if (!isCleared(summary.workspaceId)) {
			next.set(buildTaskEstimatedCostCompositeKey(summary.workspaceId, summary.taskId), summary);
		}
	}
	commitNextSummaries(next);
}

function publishExtraWorkspaces(): void {
	// useSyncExternalStore 按引用比较快照，仅在集合变化时生成新数组。
	extraWorkspaceSnapshot = [...retainedExtraWorkspaceCounts.keys()].sort();
	for (const listener of extraWorkspaceListeners) listener();
}

/** 供单项目视图中的跨项目关联卡预览或直开详情按引用计数登记所依赖的项目 ID（含本机与跨实例限定 ID），卸载时自动释放。 */
export function retainExtraTaskEstimatedCostWorkspace(workspaceId: string | null | undefined): () => void {
	if (!workspaceId) return () => {};
	const previousCount = retainedExtraWorkspaceCounts.get(workspaceId) ?? 0;
	retainedExtraWorkspaceCounts.set(workspaceId, previousCount + 1);
	if (previousCount === 0) publishExtraWorkspaces();
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const currentCount = retainedExtraWorkspaceCounts.get(workspaceId) ?? 0;
		if (currentCount <= 1) {
			if (retainedExtraWorkspaceCounts.delete(workspaceId)) publishExtraWorkspaces();
		} else {
			retainedExtraWorkspaceCounts.set(workspaceId, currentCount - 1);
		}
	};
}

export function getRequestedExtraTaskEstimatedCostWorkspaceIds(): readonly string[] {
	return extraWorkspaceSnapshot;
}

export function subscribeToRequestedExtraTaskEstimatedCostWorkspaces(listener: StoreListener): () => void {
	extraWorkspaceListeners.add(listener);
	return () => {
		extraWorkspaceListeners.delete(listener);
	};
}

export function resetTaskEstimatedCostStore(): void {
	replaceTaskEstimatedCostSummaries([]);
	const preferenceChanged = currentWindowPreference !== DEFAULT_TASK_ESTIMATED_COST_WINDOW_PREFERENCE;
	currentWindowPreference = DEFAULT_TASK_ESTIMATED_COST_WINDOW_PREFERENCE;
	if (retainedExtraWorkspaceCounts.size > 0) {
		retainedExtraWorkspaceCounts.clear();
		publishExtraWorkspaces();
	}
	if (preferenceChanged) {
		for (const listener of preferenceListeners) listener();
	}
}

export function useTaskEstimatedCostSummaryValue(
	workspaceId: string | null | undefined,
	taskCardId: string | null | undefined,
	taskIncarnationCreatedAtEpochMs?: number | null,
): RuntimeTaskEstimatedCostSummary | null {
	const compositeKey = workspaceId && taskCardId ? buildTaskEstimatedCostCompositeKey(workspaceId, taskCardId) : null;
	const summary = useSyncExternalStore(
		(listener) => (compositeKey ? subscribeToTaskEstimatedCost(compositeKey, listener) : () => {}),
		() => (compositeKey ? (summariesByCompositeKey.get(compositeKey) ?? null) : null),
		() => null,
	);
	if (!summary) return null;
	if (
		typeof taskIncarnationCreatedAtEpochMs === "number" &&
		summary.taskIncarnationCreatedAtEpochMs !== taskIncarnationCreatedAtEpochMs
	) {
		return null;
	}
	return summary;
}
