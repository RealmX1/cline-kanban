import { useEffect, useSyncExternalStore } from "react";

import {
	readDailyWorkProgressStatisticsUpdateSnapshot,
	subscribeToDailyWorkProgressStatisticsUpdates,
} from "@/runtime/daily-work-progress-statistics-invalidation-events";
import { readTaskEstimatedCostBatch } from "@/runtime/daily-work-progress-statistics-query";
import {
	getRequestedExtraTaskEstimatedCostWorkspaceIds,
	replaceTaskEstimatedCostSummaries,
	replaceTaskEstimatedCostSummariesForScope,
	resolveEffectiveTaskEstimatedCostWindowMinutes,
	subscribeToRequestedExtraTaskEstimatedCostWorkspaces,
	useTaskEstimatedCostWindowPreference,
} from "@/stores/task-estimated-cost-store";

// 近期滚动窗口会随时间自然衰减（即使没有新请求）：每 60 秒轻刷一次以保持「近 1h」数字新鲜。
const RECENT_WINDOW_DECAY_REFRESH_INTERVAL_MS = 60_000;
const EMPTY_WORKSPACE_IDS: readonly string[] = [];

/**
 * 在应用根部静默同步可见项目范围（含按需展开的跨项目关联预览）的 Task Session Estimated Cost 到模块级叶子 store。
 * 不返回 React state，因此 token 统计刷新绝不会触发 App 重渲染；隐藏标签页推迟至恢复可见时补拉。
 */
export function useTaskEstimatedCostSync(visibleWorkspaceIds?: readonly string[]): void {
	const windowPreference = useTaskEstimatedCostWindowPreference();
	const recentWindowMinutes = resolveEffectiveTaskEstimatedCostWindowMinutes(windowPreference);
	const extraWorkspaceIds = useSyncExternalStore(
		subscribeToRequestedExtraTaskEstimatedCostWorkspaces,
		getRequestedExtraTaskEstimatedCostWorkspaceIds,
		() => EMPTY_WORKSPACE_IDS,
	);
	const scopedWorkspaceIdsKey = visibleWorkspaceIds
		? [...new Set([...visibleWorkspaceIds, ...extraWorkspaceIds])].sort().join("\0")
		: "*";

	useEffect(() => {
		let cancelled = false;
		let inFlight = false;
		let pendingRefetch = false;
		let pendingVisibilityRefetch = false;
		let lastObservedTokenUsageGeneration = readDailyWorkProgressStatisticsUpdateSnapshot().tokenUsageGeneration;
		const requestWorkspaceIds =
			scopedWorkspaceIdsKey === "*" ? undefined : scopedWorkspaceIdsKey.split("\0").filter(Boolean);

		const fetchBatch = async () => {
			if (cancelled) return;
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
			try {
				const response = await readTaskEstimatedCostBatch({
					...(requestWorkspaceIds && requestWorkspaceIds.length > 0 ? { workspaceIds: requestWorkspaceIds } : {}),
					recentWindowMinutes,
				});
				if (cancelled) return;
				if (response.status === "ready") {
					replaceTaskEstimatedCostSummariesForScope(requestWorkspaceIds, response.items);
				} else if (response.status === "disabled") {
					replaceTaskEstimatedCostSummaries([]);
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

		void fetchBatch();

		const unsubscribe = subscribeToDailyWorkProgressStatisticsUpdates(() => {
			const nextGeneration = readDailyWorkProgressStatisticsUpdateSnapshot().tokenUsageGeneration;
			if (nextGeneration !== lastObservedTokenUsageGeneration) {
				lastObservedTokenUsageGeneration = nextGeneration;
				void fetchBatch();
			}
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
			unsubscribe();
			document.removeEventListener("visibilitychange", handleVisibilityChange);
			window.clearInterval(decayTimer);
		};
	}, [recentWindowMinutes, scopedWorkspaceIdsKey]);
}
