import { useEffect, useState } from "react";

import { readTaskCardWithBoardColumnInWorkspace } from "@/runtime/task-card-action-query";
import type { RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries } from "@/runtime/types";

export type OtherProjectTaskCardSnapshotLoadState =
	| { otherProjectTaskCardSnapshotLoadStatus: "loading" }
	| {
			otherProjectTaskCardSnapshotLoadStatus: "loaded";
			taskCardSnapshot: RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries;
			/** 发起读取时的条目，跨挂载缓存不标记为最新。 */
			loadedForEntryRefreshKey: string | undefined;
			refreshFailure?: string;
	  }
	| { otherProjectTaskCardSnapshotLoadStatus: "task_card_not_found" }
	| { otherProjectTaskCardSnapshotLoadStatus: "failed"; failureMessage: string };

// 一轮读取完成后合并后续更新，不延迟首次加载。
const OTHER_PROJECT_TASK_CARD_SNAPSHOT_REFRESH_INTERVAL_MS = 500;

// hover 浮层每次挂载都会取一次：记住每张卡上一次读到的快照，再 hover 同一行时先显示它、再在后台刷新。
// 只是显示用的近似值，上限内按插入顺序淘汰。
const LAST_LOADED_OTHER_PROJECT_TASK_CARD_SNAPSHOT_CACHE_ENTRY_LIMIT = 100;
const lastLoadedOtherProjectTaskCardSnapshotByWorkspaceAndTaskId = new Map<
	string,
	RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries
>();

function rememberLastLoadedOtherProjectTaskCardSnapshot(
	cacheKey: string,
	taskCardSnapshot: RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries,
): void {
	lastLoadedOtherProjectTaskCardSnapshotByWorkspaceAndTaskId.delete(cacheKey);
	lastLoadedOtherProjectTaskCardSnapshotByWorkspaceAndTaskId.set(cacheKey, taskCardSnapshot);
	if (
		lastLoadedOtherProjectTaskCardSnapshotByWorkspaceAndTaskId.size >
		LAST_LOADED_OTHER_PROJECT_TASK_CARD_SNAPSHOT_CACHE_ENTRY_LIMIT
	) {
		const oldestCacheKey = lastLoadedOtherProjectTaskCardSnapshotByWorkspaceAndTaskId.keys().next().value;
		if (oldestCacheKey !== undefined) {
			lastLoadedOtherProjectTaskCardSnapshotByWorkspaceAndTaskId.delete(oldestCacheKey);
		}
	}
}

/** 测试用：清空跨挂载的快照记忆。 */
export function resetLastLoadedOtherProjectTaskCardSnapshotCache(): void {
	for (const reader of expandedCards.values()) reader.dispose();
	lastLoadedOtherProjectTaskCardSnapshotByWorkspaceAndTaskId.clear();
}

type SnapshotListener = (state: OtherProjectTaskCardSnapshotLoadState) => void;

// Pinned、焦点副本和普通行可能同时挂载。只在最后一个使用者离开时取消请求。
const expandedCards = new Map<string, ReturnType<typeof createExpandedCardReader>>();

function createExpandedCardReader(cacheKey: string, workspaceId: string, taskId: string, createdAt: number) {
	const listeners = new Set<SnapshotListener>();
	let activeRequest: AbortController | undefined;
	let deadline: number | undefined;
	let invalidIdentity = false;
	let failed = false;
	let retried = false;
	let refreshKey: string | undefined;

	let timer: number | undefined;
	let state = cachedSnapshot(cacheKey);

	function publish(next: OtherProjectTaskCardSnapshotLoadState) {
		state = next;
		for (const listener of listeners) listener(next);
	}

	// 更新再频繁也不推迟已安排的读取。期间的变化只要求完成后再读一次。
	function scheduleRefresh(delay = OTHER_PROJECT_TASK_CARD_SNAPSHOT_REFRESH_INTERVAL_MS) {
		if (invalidIdentity || activeRequest || timer !== undefined) return;
		timer = window.setTimeout(read, delay);
	}

	function retryFailedRead() {
		if (!failed || activeRequest) return;
		window.clearTimeout(timer);
		void read();
	}

	function discardSnapshot(permanent: boolean) {
		invalidIdentity = permanent;
		lastLoadedOtherProjectTaskCardSnapshotByWorkspaceAndTaskId.delete(cacheKey);
		publish({ otherProjectTaskCardSnapshotLoadStatus: "task_card_not_found" });
	}

	async function read() {
		timer = undefined;
		const controller = new AbortController();
		activeRequest = controller;
		const requestedKey = refreshKey;
		try {
			const response = await Promise.race([
				readTaskCardWithBoardColumnInWorkspace(workspaceId, taskId, createdAt, controller.signal),
				new Promise<never>((_, reject) => {
					// 给运行时的跨实例只读转发（20 秒）留出返回错误的时间。
					deadline = window.setTimeout(() => {
						reject(new Error("等待任务卡片超时。"));
						controller.abort();
					}, 25_000);
				}),
			]);
			if (activeRequest !== controller) return;
			failed = false;
			retried = false;
			if (response.taskCardLookupOutcome !== "task_card_found_on_workspace_board") return discardSnapshot(false);
			if (response.taskCardSnapshot.taskCard.createdAt !== createdAt) return discardSnapshot(true);
			rememberLastLoadedOtherProjectTaskCardSnapshot(cacheKey, response.taskCardSnapshot);
			publish({
				otherProjectTaskCardSnapshotLoadStatus: "loaded",
				taskCardSnapshot: response.taskCardSnapshot,
				loadedForEntryRefreshKey: requestedKey,
			});
		} catch (error) {
			if (activeRequest !== controller) return;
			// 查询携带创建时间。服务端明确拒绝旧身份时，不得把上次的卡片当作断线缓存。
			const data = error && typeof error === "object" && "data" in error ? error.data : null;
			if (data && typeof data === "object" && "code" in data && data.code === "CONFLICT") {
				failed = false;
				return discardSnapshot(true);
			}
			failed = true;
			const failureMessage = error instanceof Error ? error.message : String(error);
			publish(
				state.otherProjectTaskCardSnapshotLoadStatus === "loaded"
					? { ...state, refreshFailure: failureMessage }
					: { otherProjectTaskCardSnapshotLoadStatus: "failed", failureMessage },
			);
		} finally {
			window.clearTimeout(deadline);
			if (activeRequest === controller) {
				activeRequest = undefined;
				if (requestedKey !== refreshKey) scheduleRefresh();
				// 静止任务断线后只自动重试一次；以后等联网、新副本或广播，避免轮询。
				else if (failed && !retried) {
					retried = true;
					scheduleRefresh(3000);
				}
			}
		}
	}

	function dispose() {
		window.removeEventListener("online", retryFailedRead);
		window.clearTimeout(timer);
		window.clearTimeout(deadline);
		const request = activeRequest;
		activeRequest = undefined;
		request?.abort();
		expandedCards.delete(cacheKey);
	}
	window.addEventListener("online", retryFailedRead);
	return {
		dispose,
		subscribe(listener: SnapshotListener) {
			listeners.add(listener);
			listener(state);
			retryFailedRead();
			return () => {
				listeners.delete(listener);
				if (listeners.size > 0) return;
				dispose();
			};
		},
		refresh(key: string) {
			if (refreshKey === key) return;
			const firstRead = refreshKey === undefined;
			refreshKey = key;

			if (firstRead) void read();
			else scheduleRefresh();
		},
	};
}

function cachedSnapshot(cacheKey: string): OtherProjectTaskCardSnapshotLoadState {
	const taskCardSnapshot = lastLoadedOtherProjectTaskCardSnapshotByWorkspaceAndTaskId.get(cacheKey);
	return taskCardSnapshot
		? { otherProjectTaskCardSnapshotLoadStatus: "loaded", taskCardSnapshot, loadedForEntryRefreshKey: undefined }
		: { otherProjectTaskCardSnapshotLoadStatus: "loading" };
}

export function useTaskCardSnapshotOfOtherProjectForCrossProjectTaskSwitcherRowExpansion({
	workspaceId,
	taskId,
	createdAt,
	entryRefreshKey,
}: {
	workspaceId: string;
	taskId: string;
	createdAt: number;
	entryRefreshKey: string;
}): OtherProjectTaskCardSnapshotLoadState {
	const cacheKey = JSON.stringify([workspaceId, taskId, createdAt]);
	const [result, setResult] = useState(() => ({ cacheKey, state: cachedSnapshot(cacheKey) }));

	useEffect(() => {
		let reader = expandedCards.get(cacheKey);
		if (!reader) {
			reader = createExpandedCardReader(cacheKey, workspaceId, taskId, createdAt);
			expandedCards.set(cacheKey, reader);
		}
		return reader.subscribe((state) => setResult({ cacheKey, state }));
	}, [cacheKey, workspaceId, taskId, createdAt]);

	useEffect(() => {
		expandedCards.get(cacheKey)?.refresh(entryRefreshKey);
	}, [cacheKey, entryRefreshKey]);

	return result.cacheKey === cacheKey ? result.state : cachedSnapshot(cacheKey);
}
