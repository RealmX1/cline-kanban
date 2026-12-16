import { useEffect } from "react";

import {
	readDailyWorkProgressStatisticsUpdateSnapshot,
	subscribeToDailyWorkProgressStatisticsUpdates,
} from "@/runtime/daily-work-progress-statistics-invalidation-events";
import { readTaskEstimatedCostBatch } from "@/runtime/daily-work-progress-statistics-query";
import {
	clearTaskEstimatedCostSummariesForScopes,
	getRequestedExtraTaskEstimatedCostWorkspaceIds,
	replaceTaskEstimatedCostSummaries,
	replaceTaskEstimatedCostSummariesForScope,
	resolveEffectiveTaskEstimatedCostWindowMinutes,
	subscribeToRequestedExtraTaskEstimatedCostWorkspaces,
	useTaskEstimatedCostWindowPreference,
} from "@/stores/task-estimated-cost-store";

// 近期滚动窗口会随时间自然衰减（即使没有新请求）：每 60 秒轻刷一次以保持「近 1h」数字新鲜。
const RECENT_WINDOW_DECAY_REFRESH_INTERVAL_MS = 60_000;
const MAX_BATCH_WORKSPACE_IDS = 200;

function resolveEffectiveBatchWorkspaceIds(visibleWorkspaceIds: readonly string[] | undefined): string[] | undefined {
	if (visibleWorkspaceIds === undefined) return undefined;
	// 优先保留当前主可见项目，再按字典序拼入额外挂载的跨项目 ID，防止超限时截断主项目。
	const primary = [...new Set(visibleWorkspaceIds.filter(Boolean))];
	const primarySet = new Set(primary);
	const extras = getRequestedExtraTaskEstimatedCostWorkspaceIds().filter(
		(workspaceId) => workspaceId && !primarySet.has(workspaceId),
	);
	return [...primary, ...extras].slice(0, MAX_BATCH_WORKSPACE_IDS);
}

/**
 * 在应用根部静默同步可见项目范围（含按需展开的跨项目关联预览）的 Task Session Estimated Cost 到模块级叶子 store。
 * 额外项目订阅留在 effect 内并以微任务合并，确保卡片挂载/卸载绝不触发 App 重渲染，也避免切项目时先发包含旧对端的双请求；
 * 隐藏标签页推迟至恢复可见时补拉。
 *
 * `visibleWorkspaceIds === undefined` 表示全部项目（本机 + 在线对端）全量同步；
 * 传入空数组 `[]` 且无额外挂载项目时表示当前无可见项目（如首屏/项目不可用空态），不发起全量跨网扇出。
 */
export function useTaskEstimatedCostSync(visibleWorkspaceIds?: readonly string[]): void {
	const windowPreference = useTaskEstimatedCostWindowPreference();
	const recentWindowMinutes = resolveEffectiveTaskEstimatedCostWindowMinutes(windowPreference);
	const visibleWorkspaceIdsKey = visibleWorkspaceIds
		? [...new Set(visibleWorkspaceIds.filter(Boolean))].sort().join("\0")
		: "*";

	useEffect(() => {
		const stableVisibleWorkspaceIds =
			visibleWorkspaceIdsKey === "*" ? undefined : visibleWorkspaceIdsKey.split("\0").filter(Boolean);

		let cancelled = false;
		let inFlight = false;
		let pendingRefetch = false;
		let pendingVisibilityRefetch = false;
		let scheduledMicrotask = false;
		let lastObservedTokenUsageGeneration = readDailyWorkProgressStatisticsUpdateSnapshot().tokenUsageGeneration;
		let lastDispatchedScopeKey: string | null = null;

		const readScope = () => {
			const requestWorkspaceIds = resolveEffectiveBatchWorkspaceIds(stableVisibleWorkspaceIds);
			const scopeKey = requestWorkspaceIds === undefined ? "*" : [...requestWorkspaceIds].sort().join("\0");
			return { requestWorkspaceIds, scopeKey };
		};

		const fetchBatch = async () => {
			if (cancelled) return;
			const { requestWorkspaceIds, scopeKey } = readScope();
			if (requestWorkspaceIds !== undefined && requestWorkspaceIds.length === 0) {
				lastDispatchedScopeKey = scopeKey;
				return;
			}
			if (document.visibilityState === "hidden") {
				pendingVisibilityRefetch = true;
				return;
			}
			if (inFlight) {
				pendingRefetch = true;
				return;
			}
			inFlight = true;
			pendingVisibilityRefetch = false;
			lastDispatchedScopeKey = scopeKey;
			try {
				const response = await readTaskEstimatedCostBatch({
					...(requestWorkspaceIds !== undefined ? { workspaceIds: requestWorkspaceIds } : {}),
					recentWindowMinutes,
				});
				if (cancelled) return;
				const scopeHints = {
					preservedUnavailablePeerInstanceIds: response.preservedUnavailablePeerInstanceIds,
					clearedPeerInstanceIds: response.clearedPeerInstanceIds,
					preservedUnavailableLocalScope: response.preservedUnavailableLocalScope,
					localScopeCleared: response.localScopeCleared,
				};
				if (response.status === "ready") {
					replaceTaskEstimatedCostSummariesForScope(requestWorkspaceIds, response.items, scopeHints);
				} else if (response.status === "disabled") {
					if (requestWorkspaceIds === undefined) {
						replaceTaskEstimatedCostSummaries([]);
					} else {
						clearTaskEstimatedCostSummariesForScopes({
							localScopeCleared: true,
							clearedPeerInstanceIds: response.clearedPeerInstanceIds,
						});
					}
				} else if (
					(response.clearedPeerInstanceIds && response.clearedPeerInstanceIds.length > 0) ||
					response.localScopeCleared
				) {
					clearTaskEstimatedCostSummariesForScopes(scopeHints);
				}
			} catch {
				// 暂不可用时保留上次已知快照，等待下一次推流或定时器重试。
			} finally {
				inFlight = false;
				if (pendingRefetch && !cancelled) {
					pendingRefetch = false;
					void fetchBatch();
				}
			}
		};

		const scheduleScopeFetch = (onlyIfScopeChanged: boolean) => {
			if (scheduledMicrotask) return;
			scheduledMicrotask = true;
			queueMicrotask(() => {
				scheduledMicrotask = false;
				if (cancelled) return;
				if (onlyIfScopeChanged && readScope().scopeKey === lastDispatchedScopeKey) return;
				void fetchBatch();
			});
		};

		// 通过微任务合并同一次 commit 中的旧卡清理与新卡挂载，避免切单项目时发出包含刚离开项目的双请求。
		scheduleScopeFetch(false);

		const unsubscribeExtraWorkspaces =
			stableVisibleWorkspaceIds !== undefined
				? subscribeToRequestedExtraTaskEstimatedCostWorkspaces(() => {
						scheduleScopeFetch(true);
					})
				: () => {};

		const unsubscribeTokenUpdates = subscribeToDailyWorkProgressStatisticsUpdates(() => {
			const nextGeneration = readDailyWorkProgressStatisticsUpdateSnapshot().tokenUsageGeneration;
			if (nextGeneration === lastObservedTokenUsageGeneration) return;
			lastObservedTokenUsageGeneration = nextGeneration;
			const { requestWorkspaceIds } = readScope();
			if (
				requestWorkspaceIds !== undefined &&
				(requestWorkspaceIds.length === 0 || requestWorkspaceIds.every((workspaceId) => workspaceId.includes("~")))
			) {
				return;
			}
			void fetchBatch();
		});

		const handleVisibilityChange = () => {
			if (document.visibilityState !== "hidden" && pendingVisibilityRefetch) {
				void fetchBatch();
			}
		};
		document.addEventListener("visibilitychange", handleVisibilityChange);

		const decayTimer = window.setInterval(() => {
			if (document.visibilityState === "hidden") {
				pendingVisibilityRefetch = true;
				return;
			}
			void fetchBatch();
		}, RECENT_WINDOW_DECAY_REFRESH_INTERVAL_MS);

		return () => {
			cancelled = true;
			unsubscribeExtraWorkspaces();
			unsubscribeTokenUpdates();
			document.removeEventListener("visibilitychange", handleVisibilityChange);
			window.clearInterval(decayTimer);
		};
	}, [recentWindowMinutes, visibleWorkspaceIdsKey]);
}
