import { GitBranch } from "lucide-react";
import type { ReactNode } from "react";
import {
	TaskOwningKanbanInstanceDeviceChip,
	useOwningKanbanInstanceDeviceForTaskLabel,
} from "@/components/kanban-instance-device-label";
import { ProjectIcon, useProjectNameFromVisualIdentityContext } from "@/components/project-visual-identity";
import { AheadBehindIndicator } from "@/components/ui/ahead-behind-indicator";
import { cn } from "@/components/ui/cn";
import {
	shouldDisplayTaskCommitCoverageInCurrentDeployment,
	TaskCommitCoverageInCurrentDeploymentIndicator,
} from "@/components/ui/task-commit-coverage-in-current-deployment-indicator";
import { TaskCommitsIntegratedIntoBaseRefIndicator } from "@/components/ui/task-commits-integrated-into-base-ref-indicator";
import {
	shouldDisplayTaskRetainedCommittedLineChangeSummary,
	TaskRetainedCommittedLineChangeIndicator,
} from "@/components/ui/task-retained-committed-line-change-indicator";
import { describeTaskWorkspaceGitStatusAgainstBaseRef } from "@/components/ui/task-workspace-git-status-against-base-ref-description";
import { TaskWorkspaceModeIconWithTooltip } from "@/components/ui/task-workspace-mode-icon-with-tooltip";
import { Tooltip } from "@/components/ui/tooltip";
import {
	shouldDisplayWorktreeUncommittedChangeSummary,
	WorktreeUncommittedChangeSummaryIndicator,
} from "@/components/ui/worktree-uncommitted-change-summary-indicator";
import type { CrossProjectTaskWorktreeGitMetadataPollObservation } from "@/stores/cross-project-task-worktree-git-metadata-store";
import type { BoardCard, ReviewTaskWorkspaceSnapshot } from "@/types";

const projectNameVisibleCharacterSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** 缩略行和完整卡片共用分组、字号及 Git 判据；展开详情不进入摘要的布局流。 */
export function TaskCardSummaryMetadata({
	workspaceId,
	projectName: fallbackProjectName,
	task,
	snapshot,
	showGitMetadata,
	gitPollStatus,
	timePills,
	className,
}: {
	workspaceId: string | null;
	projectName?: string | null;
	task: Pick<BoardCard, "id" | "worktreeMode"> & { baseRef?: string };
	snapshot: ReviewTaskWorkspaceSnapshot | null | undefined;
	showGitMetadata: boolean;
	gitPollStatus?: CrossProjectTaskWorktreeGitMetadataPollObservation["pollStatus"];
	timePills: ReactNode;
	className?: string;
}) {
	const projectName = useProjectNameFromVisualIdentityContext(workspaceId) ?? fallbackProjectName;
	const owningKanbanInstanceDevice = useOwningKanbanInstanceDeviceForTaskLabel(workspaceId);
	const showIdentityRow = Boolean(projectName || owningKanbanInstanceDevice);
	const effectiveBaseRef = snapshot?.effectiveBaseRef ?? task.baseRef ?? "base branch";
	const declaredBaseRef = snapshot?.declaredBaseRef ?? task.baseRef ?? null;
	const showNonDefaultBaseRefLabel =
		snapshot?.isEffectiveBaseRefRepositoryDefaultBranch === false && effectiveBaseRef !== "base branch";
	const description = snapshot
		? describeTaskWorkspaceGitStatusAgainstBaseRef({
				baseRef: effectiveBaseRef,
				declaredBaseRef,
				baseRefComparisonTargetKind: snapshot.baseRefComparisonTargetKind,
				isEffectiveBaseRefRepositoryDefaultBranch: snapshot.isEffectiveBaseRefRepositoryDefaultBranch,
				commitsAheadOfBaseRef: snapshot.commitsAheadOfBaseRef,
				commitsBehindBaseRef: snapshot.commitsBehindBaseRef,
				taskCommitsIntegratedIntoBaseRef: snapshot.taskCommitsIntegratedIntoBaseRef ?? null,
				taskCommitIntegrationTrackingStatus: snapshot.taskCommitIntegrationTrackingStatus,
			})
		: null;
	const showsDirty = snapshot?.changedFiles != null && shouldDisplayWorktreeUncommittedChangeSummary(snapshot);
	const showsCommitted = shouldDisplayTaskRetainedCommittedLineChangeSummary(
		snapshot?.taskRetainedCommittedLineChangeSummary,
	);
	const showsDeploymentCoverage = shouldDisplayTaskCommitCoverageInCurrentDeployment(
		snapshot?.taskCommitCoverageInCurrentDeployment,
	);
	const hasSecondTelemetryRow = showGitMetadata && (showsDeploymentCoverage || showsCommitted);
	const projectNameCharacters = projectName ? [...projectNameVisibleCharacterSegmenter.segment(projectName)] : [];
	const visibleProjectName =
		projectNameCharacters.length > 20
			? `${projectNameCharacters
					.slice(0, 20)
					.map(({ segment }) => segment)
					.join("")}…`
			: projectName;
	const statisticCellBaseClassName =
		"pointer-events-auto min-w-0 flex-wrap content-center items-center gap-1 font-mono text-[11px] leading-[1.4] [overflow-wrap:anywhere]";
	return (
		<div
			role="group"
			data-task-card-secondary-metadata-row=""
			data-task-card-compact-metadata-row=""
			data-task-directory={showGitMetadata ? "" : undefined}
			aria-label={description ?? undefined}
			className={cn(
				"relative mb-1 grid min-w-0 grid-cols-[minmax(0,34fr)_minmax(0,28fr)_minmax(0,38fr)] items-stretch gap-x-1.5 gap-y-1 text-[10px] leading-[1.4] text-text-secondary",
				className,
			)}
		>
			<div
				data-task-card-identity-row=""
				className={cn("col-span-3 min-w-0 items-center justify-between gap-2", showIdentityRow ? "flex" : "hidden")}
			>
				<span
					role="group"
					data-task-card-summary-cell="project"
					data-task-card-project-metadata-group=""
					className={cn("flex min-w-0 items-center gap-1", projectName && "flex-1")}
					aria-label={projectName ?? undefined}
				>
					{projectName ? (
						<>
							<ProjectIcon workspaceId={workspaceId ?? undefined} projectName={projectName} size={14} />
							{/* 向下弹出：卡片的悬浮动作组在卡顶之上，向上弹会盖住动作按钮（指针移向按钮时还会停在可悬停的提示上）。 */}
							<Tooltip side="bottom" content={projectName}>
								<span className="pointer-events-auto min-w-0 truncate" tabIndex={0}>
									{visibleProjectName}
								</span>
							</Tooltip>
						</>
					) : null}
				</span>
				{/* 跨实例统一看板：项目列表里有其他设备的项目时，归属设备徽标放在全宽首行右侧，避免在首列与项目名抢占宽度；保留 pointer-events-auto 以便在精简行悬停查看完整设备与状态说明。 */}
				<TaskOwningKanbanInstanceDeviceChip
					workspaceId={workspaceId}
					className={cn("pointer-events-auto min-w-0", projectName ? "max-w-[52%]" : "max-w-full")}
				/>
			</div>
			<span
				data-task-card-summary-cell="time"
				data-task-card-time-metadata-group=""
				className={cn(
					"pointer-events-auto flex min-w-0 flex-wrap content-center items-center gap-1 [overflow-wrap:anywhere] [&_span]:min-w-0 [&_span]:max-w-full [&_span]:shrink [&_span]:flex-wrap [&_span]:whitespace-normal",
					!showGitMetadata ? "col-span-3" : hasSecondTelemetryRow && "row-span-2",
				)}
			>
				{timePills}
				{gitPollStatus === "loading" && !snapshot ? (
					<span className="text-text-tertiary">Git 加载中…</span>
				) : gitPollStatus === "unavailable" ? (
					<span className="text-status-orange">{snapshot ? "Git 刷新失败，显示上次数据" : "Git 暂不可用"}</span>
				) : null}
			</span>
			<span
				data-task-card-summary-cell="base_relation"
				data-task-card-base-branch-relation-group=""
				className={cn(showGitMetadata ? "flex" : "hidden", statisticCellBaseClassName)}
			>
				{showGitMetadata ? (
					<>
						<TaskWorkspaceModeIconWithTooltip worktreeMode={task.worktreeMode} />
						{description ? (
							<Tooltip side="bottom" content={description}>
								<span
									role="group"
									data-cross-project-task-switcher-row-worktree-git-metadata=""
									title={description}
									className="flex min-w-0 flex-wrap items-center gap-1"
									tabIndex={0}
									aria-label={description}
								>
									{showNonDefaultBaseRefLabel ? (
										<span
											data-task-card-non-default-base-ref=""
											className="inline-flex min-w-0 max-w-[min(7.5rem,100%)] items-center gap-0.5 rounded bg-surface-3 px-1 text-[10px] leading-[1.3] text-text-secondary"
										>
											<GitBranch size={9} className="shrink-0" aria-hidden="true" />
											<span className="truncate">{effectiveBaseRef}</span>
										</span>
									) : null}
									<AheadBehindIndicator
										ahead={snapshot?.commitsAheadOfBaseRef}
										behind={snapshot?.commitsBehindBaseRef}
										tone="semantic"
										iconSize={10}
										className="min-w-0 max-w-full flex-wrap [&>span]:min-w-0"
									/>
									{snapshot?.taskCommitIntegrationTrackingStatus !== undefined ? (
										<TaskCommitsIntegratedIntoBaseRefIndicator
											taskCommitsIntegratedIntoBaseRef={snapshot.taskCommitsIntegratedIntoBaseRef ?? null}
										/>
									) : null}
								</span>
							</Tooltip>
						) : null}
					</>
				) : null}
			</span>
			<span
				data-task-card-summary-cell="dirty"
				data-task-card-line-change-statistics-group=""
				className={cn(showGitMetadata ? "flex" : "hidden", statisticCellBaseClassName)}
			>
				{showGitMetadata && showsDirty && snapshot?.changedFiles != null ? (
					<Tooltip content="工作树未提交改动：文件数、新增与删除行数">
						<span className="min-w-0 max-w-full" tabIndex={0}>
							<WorktreeUncommittedChangeSummaryIndicator
								changedFiles={snapshot.changedFiles}
								additions={snapshot.additions ?? 0}
								deletions={snapshot.deletions ?? 0}
								showUncommittedChangeBackground
								allowLineWrapping
								showChangedFileCountWithIcon
							/>
						</span>
					</Tooltip>
				) : null}
			</span>
			<span
				data-task-card-summary-cell="deployment_coverage"
				className={cn(hasSecondTelemetryRow ? "flex" : "hidden", statisticCellBaseClassName)}
			>
				{showGitMetadata ? (
					<TaskCommitCoverageInCurrentDeploymentIndicator
						coverage={snapshot?.taskCommitCoverageInCurrentDeployment}
						allowLineWrapping
					/>
				) : null}
			</span>
			<span
				data-task-card-summary-cell="committed_diff"
				className={cn(hasSecondTelemetryRow ? "flex" : "hidden", statisticCellBaseClassName)}
			>
				{showGitMetadata && showsCommitted ? (
					<TaskRetainedCommittedLineChangeIndicator
						showCommittedChangeBackground
						allowLineWrapping
						workspaceId={workspaceId}
						taskId={task.id}
						baseRef={snapshot?.effectiveBaseRef ?? task.baseRef ?? "main"}
						summary={snapshot?.taskRetainedCommittedLineChangeSummary}
						trackingStatus={snapshot?.taskCommitIntegrationTrackingStatus}
					/>
				) : null}
			</span>
		</div>
	);
}
