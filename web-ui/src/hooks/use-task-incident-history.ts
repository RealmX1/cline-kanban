// 任务告警与失败历史：只在用户展开时拉取，「加载更早」按序号翻页。档案读不出时如实显示错误，不伪装成「没有告警」。
import { useCallback, useEffect, useRef, useState } from "react";

import { fetchTaskIncidentHistoryPage } from "@/runtime/task-incident-history-query";
import type { RuntimeTaskIncidentEvent } from "@/runtime/types";

const TASK_INCIDENT_HISTORY_PAGE_SIZE = 50;

interface TaskIncidentHistoryState {
	queryIdentity: string;
	entries: RuntimeTaskIncidentEvent[] | null;
	totalCount: number | null;
	nextBeforeSequence: number | null;
	errorMessage: string | null;
}

export function useTaskIncidentHistory(input: { workspaceId: string | null; taskId: string; isVisible: boolean }) {
	const queryIdentity = `${input.workspaceId ?? ""}\u0000${input.taskId}`;
	const latestQueryIdentityRef = useRef(queryIdentity);
	latestQueryIdentityRef.current = queryIdentity;
	const requestSequenceRef = useRef(0);
	const [state, setState] = useState<TaskIncidentHistoryState>({
		queryIdentity,
		entries: null,
		totalCount: null,
		nextBeforeSequence: null,
		errorMessage: null,
	});
	const [isLoading, setIsLoading] = useState(false);
	const current =
		state.queryIdentity === queryIdentity
			? state
			: { queryIdentity, entries: null, totalCount: null, nextBeforeSequence: null, errorMessage: null };

	const load = useCallback(
		async (mode: "refresh" | "older", beforeSequence: number | null) => {
			const requestSequence = requestSequenceRef.current + 1;
			requestSequenceRef.current = requestSequence;
			const isCurrentRequest = () =>
				latestQueryIdentityRef.current === queryIdentity && requestSequenceRef.current === requestSequence;
			if (!input.workspaceId) {
				setState({ queryIdentity, entries: [], totalCount: 0, nextBeforeSequence: null, errorMessage: null });
				return;
			}
			setIsLoading(true);
			try {
				const response = await fetchTaskIncidentHistoryPage({
					workspaceId: input.workspaceId,
					taskId: input.taskId,
					limit: TASK_INCIDENT_HISTORY_PAGE_SIZE,
					...(mode === "older" && beforeSequence !== null ? { beforeSequence } : {}),
				});
				if (!isCurrentRequest()) return;
				setState((previous) => ({
					queryIdentity,
					entries: response.ok
						? mode === "older" && previous.queryIdentity === queryIdentity && previous.entries
							? [...previous.entries, ...response.entries]
							: response.entries
						: mode === "older" && previous.queryIdentity === queryIdentity
							? previous.entries
							: [],
					totalCount: response.ok ? response.totalCount : previous.totalCount,
					nextBeforeSequence: response.ok ? response.nextBeforeSequence : previous.nextBeforeSequence,
					errorMessage: response.ok ? null : (response.error ?? "告警档案读取失败"),
				}));
			} catch (error) {
				if (!isCurrentRequest()) return;
				setState((previous) => ({
					...(previous.queryIdentity === queryIdentity
						? previous
						: { entries: [], totalCount: null, nextBeforeSequence: null }),
					queryIdentity,
					errorMessage: error instanceof Error ? error.message : String(error),
				}));
			} finally {
				if (isCurrentRequest()) setIsLoading(false);
			}
		},
		[input.taskId, input.workspaceId, queryIdentity],
	);

	useEffect(() => {
		if (input.isVisible) void load("refresh", null);
	}, [input.isVisible, load]);

	return {
		entries: current.entries,
		totalCount: current.totalCount,
		hasOlderEntries: current.nextBeforeSequence !== null,
		errorMessage: current.errorMessage,
		isLoading,
		refresh: () => load("refresh", null),
		loadOlder: () => load("older", current.nextBeforeSequence),
	};
}
