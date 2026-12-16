import { useCallback, useEffect, useRef, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import {
	classifyTaskLongRunningProgressQueryError,
	fetchTaskLongRunningProgressSnapshot,
	mutateTaskDeliveryObjectives,
	type TaskLongRunningProgressQueryErrorKind,
} from "@/runtime/task-long-running-progress-query";
import type {
	RuntimeMutateTaskDeliveryObjectivesRequest,
	RuntimeTaskLongRunningProgressSnapshotResponse,
} from "@/runtime/types";

const REFRESH_DEBOUNCE_MS = 500;

export interface UseTaskLongRunningProgressSnapshotResult {
	snapshot: RuntimeTaskLongRunningProgressSnapshotResponse | null;
	latestTaskCardUpdatedAt: number | null;
	loading: boolean;
	refreshing: boolean;
	errorKind: TaskLongRunningProgressQueryErrorKind | null;
	errorMessage: string | null;
	staleAfterRefreshError: boolean;
	refreshNow: () => void;
	mutateObjectives: (
		mutations: RuntimeMutateTaskDeliveryObjectivesRequest["mutations"],
		expectedTaskCardUpdatedAt: number,
	) => Promise<boolean>;
	mutatingObjectives: boolean;
}

export function useTaskLongRunningProgressSnapshot(input: {
	workspaceId: string | null;
	taskId: string | null;
	expectedTaskIncarnationCreatedAtEpochMs?: number;
	enabled: boolean;
	/** 外部轻量信号（如 `${summary.updatedAt}:${card.updatedAt}`）；变化时防抖刷新。 */
	refreshSignal?: number | string | null;
}): UseTaskLongRunningProgressSnapshotResult {
	const { workspaceId, taskId, expectedTaskIncarnationCreatedAtEpochMs, enabled, refreshSignal } = input;
	const [snapshot, setSnapshot] = useState<RuntimeTaskLongRunningProgressSnapshotResponse | null>(null);
	const [latestTaskCardUpdatedAt, setLatestTaskCardUpdatedAt] = useState<number | null>(null);
	const [loading, setLoading] = useState(false);
	const [refreshing, setRefreshing] = useState(false);
	const [errorKind, setErrorKind] = useState<TaskLongRunningProgressQueryErrorKind | null>(null);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [staleAfterRefreshError, setStaleAfterRefreshError] = useState(false);
	const [mutatingObjectives, setMutatingObjectives] = useState(false);

	const generationRef = useRef(0);
	const snapshotRef = useRef<RuntimeTaskLongRunningProgressSnapshotResponse | null>(null);
	snapshotRef.current = snapshot;
	const identityKey = `${workspaceId ?? ""}::${taskId ?? ""}::${expectedTaskIncarnationCreatedAtEpochMs ?? ""}`;
	const lastIdentityRef = useRef(identityKey);

	useEffect(() => {
		if (lastIdentityRef.current !== identityKey) {
			lastIdentityRef.current = identityKey;
			generationRef.current += 1;
			setSnapshot(null);
			setLatestTaskCardUpdatedAt(null);
			setErrorKind(null);
			setErrorMessage(null);
			setStaleAfterRefreshError(false);
			setLoading(false);
			setRefreshing(false);
		}
	}, [identityKey]);

	const loadSnapshot = useCallback(
		async (isBackgroundRefresh: boolean) => {
			if (!enabled || !workspaceId || !taskId) return;
			const gen = ++generationRef.current;
			if (isBackgroundRefresh && snapshotRef.current) setRefreshing(true);
			else setLoading(true);
			try {
				const result = await fetchTaskLongRunningProgressSnapshot(workspaceId, {
					taskId,
					...(expectedTaskIncarnationCreatedAtEpochMs !== undefined
						? { expectedTaskIncarnationCreatedAtEpochMs }
						: {}),
				});
				if (gen !== generationRef.current) return;
				setSnapshot(result);
				setLatestTaskCardUpdatedAt(result.taskCardUpdatedAt);
				setErrorKind(null);
				setErrorMessage(null);
				setStaleAfterRefreshError(false);
			} catch (error) {
				if (gen !== generationRef.current) return;
				const classified = classifyTaskLongRunningProgressQueryError(error);
				setErrorKind(classified.kind);
				setErrorMessage(classified.message);
				if (snapshotRef.current) {
					setStaleAfterRefreshError(true);
				}
			} finally {
				if (gen === generationRef.current) {
					setLoading(false);
					setRefreshing(false);
				}
			}
		},
		[enabled, workspaceId, taskId, expectedTaskIncarnationCreatedAtEpochMs],
	);

	// 首次可见时立即拉取；隐藏态 enabled=false 时零请求。
	useEffect(() => {
		if (!enabled || !workspaceId || !taskId) return;
		void loadSnapshot(false);
	}, [enabled, workspaceId, taskId, expectedTaskIncarnationCreatedAtEpochMs, loadSnapshot]);

	// 仅在可见时响应外部信号防抖刷新（≥500ms）
	const lastRefreshSignalRef = useRef(refreshSignal);
	useEffect(() => {
		if (!enabled || !workspaceId || !taskId) {
			lastRefreshSignalRef.current = refreshSignal;
			return;
		}
		if (lastRefreshSignalRef.current === refreshSignal) return;
		lastRefreshSignalRef.current = refreshSignal;
		const timer = window.setTimeout(() => {
			void loadSnapshot(true);
		}, REFRESH_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [enabled, workspaceId, taskId, refreshSignal, loadSnapshot]);

	const refreshNow = useCallback(() => {
		void loadSnapshot(Boolean(snapshotRef.current));
	}, [loadSnapshot]);

	const mutateObjectives = useCallback(
		async (
			mutations: RuntimeMutateTaskDeliveryObjectivesRequest["mutations"],
			expectedTaskCardUpdatedAt: number,
		): Promise<boolean> => {
			if (!workspaceId || !taskId) return false;
			setMutatingObjectives(true);
			try {
				const mutationResult = await mutateTaskDeliveryObjectives(workspaceId, {
					taskId,
					expectedTaskCardUpdatedAt,
					writerRole: "user",
					mutations,
				});
				setLatestTaskCardUpdatedAt(mutationResult.taskUpdatedAt);
				setSnapshot((previous) =>
					previous
						? {
								...previous,
								taskCardUpdatedAt: mutationResult.taskUpdatedAt,
								deliveryObjectivePhases: mutationResult.phases,
							}
						: previous,
				);
				await loadSnapshot(true);
				return true;
			} catch (error) {
				const rawMessage = error instanceof Error ? error.message : String(error);
				const isConflict =
					rawMessage.toLowerCase().includes("conflict") ||
					rawMessage.includes("已被其他操作更新") ||
					rawMessage.includes("乐观锁");
				showAppToast({
					intent: isConflict ? "warning" : "danger",
					message: isConflict
						? "任务概况或目标已被其他操作更新，正在自动刷新最新快照，请刷新后重试。"
						: `更新交付目标失败：${rawMessage}`,
				});
				if (isConflict) {
					void loadSnapshot(true);
				}
				return false;
			} finally {
				setMutatingObjectives(false);
			}
		},
		[workspaceId, taskId, loadSnapshot],
	);

	return {
		snapshot,
		latestTaskCardUpdatedAt,
		loading,
		refreshing,
		errorKind,
		errorMessage,
		staleAfterRefreshError,
		refreshNow,
		mutateObjectives,
		mutatingObjectives,
	};
}
