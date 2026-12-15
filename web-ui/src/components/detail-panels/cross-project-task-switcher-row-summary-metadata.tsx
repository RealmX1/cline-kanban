import {
	type CrossProjectTaskSwitcherEntryInProject,
	type CrossProjectTaskSwitcherPromptCacheWarmthEstimate,
	isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import type { ViewingSystemSectionId } from "@runtime-viewing-system-task-section-grouping";
import { Pin } from "lucide-react";
import { BacklogTaskDescriptionLastUpdatedPill } from "@/components/backlog-task-description-last-updated-pill";
import { CrossProjectTaskSwitcherRowPromptCacheWarmthPill } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-prompt-cache-warmth-pill";
import { TaskActivityElapsedTimePills } from "@/components/task-activity-elapsed-time-pills";
import { TaskCardEstimatedCostPill } from "@/components/task-card-estimated-cost-pill";
import { TaskCardSummaryMetadata } from "@/components/task-card-summary-metadata";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import { resolveBoardColumnTitle } from "@/data/board-data";
import { VIEWING_SYSTEM_SECTION_PRESENTATION } from "@/data/viewing-system-section-presentation";
import { useTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntry } from "@/hooks/use-task-worktree-git-metadata-for-cross-project-task-switcher-entry";

export function CrossProjectTaskSwitcherRowSummaryMetadata({
	entryInProject,
	currentProjectId,
	projectName,
	nowMs,
	sectionId,
	promptCacheWarmthEstimate,
}: {
	entryInProject: CrossProjectTaskSwitcherEntryInProject;
	currentProjectId: string | null;
	projectName?: string | null;
	nowMs: number;
	// 行所在分区：阶段标签与「已置顶」小标按分区呈现声明（与分区标题重复的不画）。
	sectionId?: ViewingSystemSectionId;
	promptCacheWarmthEstimate?: CrossProjectTaskSwitcherPromptCacheWarmthEstimate;
}) {
	const { workspaceId, entry } = entryInProject;
	const sectionPresentation = sectionId ? VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId] : undefined;
	const snapshot = useTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntry(
		workspaceId,
		entry.taskId,
		currentProjectId,
	);
	return (
		<TaskCardSummaryMetadata
			workspaceId={workspaceId}
			projectName={projectName}
			task={{ id: entry.taskId, baseRef: entry.baseRef, worktreeMode: entry.worktreeMode }}
			snapshot={snapshot}
			showGitMetadata={entry.columnId !== "backlog" && snapshot != null}
			timePills={
				<>
					{sectionPresentation?.rowsShowStageLabel ? (
						<span className="inline-flex shrink-0 items-center gap-0.5">
							<ColumnIndicator columnId={entry.columnId} size={10} />
							{resolveBoardColumnTitle(entry.columnId)}
						</span>
					) : null}
					{promptCacheWarmthEstimate ? (
						<CrossProjectTaskSwitcherRowPromptCacheWarmthPill
							promptCacheWarmthEstimate={promptCacheWarmthEstimate}
							nowMs={nowMs}
						/>
					) : null}
					<TaskActivityElapsedTimePills task={entry} nowMs={nowMs} />
					<TaskCardEstimatedCostPill
						workspaceId={workspaceId}
						taskCardId={entry.taskId}
						taskCreatedAtEpochMs={entry.createdAt}
						isTrashCard={entry.columnId === "trash"}
						revealHoverActionTooltip={(label) => label ?? undefined}
					/>
					{entry.columnId === "backlog" ? (
						<BacklogTaskDescriptionLastUpdatedPill
							card={{
								taskDescriptionLastUpdatedAt: entry.taskDescriptionLastUpdatedAt,
								updatedAt: entry.taskDescriptionLastUpdatedAt,
							}}
							elapsedNowMs={nowMs}
							revealHoverActionTooltip={(label) => label ?? undefined}
						/>
					) : null}
					{/* 已迁出卡不进 Pinboard（也不给置顶按钮）：迁出前留下的置顶不再显示。 */}
					{entry.pinnedToTaskPinboardAt !== null &&
					!sectionPresentation?.rowsAreCopiesOfMainRows &&
					sectionId !== "peer_moved_out" &&
					!isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry) ? (
						<span
							data-cross-project-task-switcher-row-pinned-marker=""
							className="inline-flex shrink-0 text-accent"
							title={entry.taskPinboardPinReason ?? "已置顶"}
						>
							<Pin size={8} />
						</span>
					) : null}
				</>
			}
		/>
	);
}
