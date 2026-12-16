import type { ReactNode } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { TaskLongRunningProgressContent } from "@/components/detail-panels/task-long-running-progress-content";
import { useTaskLongRunningProgressSnapshot } from "@/hooks/use-task-long-running-progress-snapshot";

export function TaskLongRunningProgressPanel({
	workspaceId,
	taskId,
	taskIncarnationCreatedAtEpochMs,
	taskCardUpdatedAt,
	surface,
	isVisible,
	canMutateObjectives,
	refreshSignal,
	headerNavigationContent,
	headerEndActions,
}: {
	workspaceId: string | null;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
	taskCardUpdatedAt?: number | null;
	surface: "workbench" | "mobile_tab";
	isVisible: boolean;
	canMutateObjectives: boolean;
	refreshSignal?: number | string | null;
	headerNavigationContent?: ReactNode;
	headerEndActions?: ReactNode;
}) {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const progressState = useTaskLongRunningProgressSnapshot({
		workspaceId,
		taskId,
		expectedTaskIncarnationCreatedAtEpochMs: taskIncarnationCreatedAtEpochMs,
		enabled: isVisible && Boolean(workspaceId),
		refreshSignal,
	});

	return (
		<div className="flex h-full min-h-0 flex-col bg-surface-1" data-task-long-running-progress-panel="">
			{headerNavigationContent || headerEndActions ? (
				<div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border px-2">
					<div className="min-w-0 flex-1">{headerNavigationContent ?? "任务进度"}</div>
					{headerEndActions}
				</div>
			) : null}
			<TaskLongRunningProgressContent
				snapshot={progressState.snapshot}
				loading={progressState.loading}
				refreshing={progressState.refreshing}
				errorKind={progressState.errorKind}
				errorMessage={progressState.errorMessage}
				staleAfterRefreshError={progressState.staleAfterRefreshError}
				surface={surface}
				canMutateObjectives={canMutateObjectives}
				mutatingObjectives={progressState.mutatingObjectives}
				taskCardUpdatedAt={progressState.latestTaskCardUpdatedAt ?? taskCardUpdatedAt}
				onRefresh={progressState.refreshNow}
				onMutateObjectives={progressState.mutateObjectives}
				onOpenRelatedTask={
					host
						? (targetWorkspaceId, targetTaskId, targetIncarnation) =>
								host.onOpenTaskInProject(targetWorkspaceId, targetTaskId, targetIncarnation)
						: undefined
				}
				onCreateRelatedTask={
					host?.onRequestCreateRelatedTask && workspaceId
						? () =>
								host.onRequestCreateRelatedTask?.({
									workUnitType: "kanban_board_card",
									workspaceId,
									taskId,
									taskIncarnationCreatedAtEpochMs,
								})
						: undefined
				}
			/>
		</div>
	);
}
