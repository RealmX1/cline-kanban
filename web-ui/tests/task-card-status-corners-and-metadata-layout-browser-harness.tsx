import { useRef, useState } from "react";
import { BacklogTaskCardBatchStartSelectionProvider } from "../src/components/backlog-task-card-batch-start-selection";
import { createRoot } from "react-dom/client";
import { CrossProjectRecentlyActiveTaskSwitcherHostContextProvider } from "../src/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { CrossProjectRecentlyActiveTaskSwitcherTaskRow } from "../src/components/detail-panels/cross-project-recently-active-task-switcher-task-row";
import { CrossProjectRecentlyActiveTaskSwitcherTaskRowExpandedTaskCard } from "../src/components/detail-panels/cross-project-recently-active-task-switcher-task-row-expanded-task-card";
import { KanbanInstanceDeviceLabelProvider } from "../src/components/kanban-instance-device-label";
import { TaskCardCornerLayoutSettings } from "../src/components/task-card-corner-layout-settings";
import { LayoutCustomizationsProvider } from "../src/resize/layout-customizations";
import { TaskCardBody } from "../src/components/task-card-body";
import { TaskCardBodyVisualDensityProvider } from "../src/components/task-card-body-visual-density-context";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { useCrossProjectTaskSwitcherRowHoverExpansionInPlace } from "../src/hooks/use-cross-project-task-switcher-row-hover-expansion-in-place";
import { updateCachedLocalKanbanInstanceIdentity } from "../src/runtime/local-kanban-instance-identity-query";
import type {
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeProjectSummary,
	RuntimeTaskSessionSummary,
	RuntimeTaskWorktreeMode,
} from "../src/runtime/types";
import { getTaskWorkspaceSnapshot, setTaskWorkspaceSnapshot } from "../src/stores/workspace-metadata-store";
import type { BoardCard, BoardData } from "../src/types";
import "../src/styles/globals.css";

const nowMs = Date.now();
const layoutParameters = new URLSearchParams(location.search);
const withCorners = layoutParameters.has("corners");
const cardWidth = Number(layoutParameters.get("cardWidth") ?? 280);
const usesLargeStatistics = layoutParameters.has("largeStatistics");
const promptCacheWarmthEstimate = layoutParameters.has("compactedContext") ? {
 promptCacheWarmthAnchorAt: nowMs,
 promptCacheExpectedExpiryAt: nowMs + 3_600_000,
 promptCacheWarmthAnchorSource: "manual_compaction_replaced_main_conversation_without_follow_up_request" as const,
 mainAgentConversationContextTokenCountAfterCompactionReportedByHarness: 200000,
} : undefined;
const usesZeroStatistics = layoutParameters.has("zeroStatistics");
const hasNoKnownTaskCommits = layoutParameters.has("noKnownCommits");
const isBacklogTask = layoutParameters.has("backlog");
const deviceMode = layoutParameters.get("deviceMode"); // "local" | "peer_offline" | null
const hasLongMetadata = layoutParameters.has("longMetadata");
const projectName = hasLongMetadata ? "很长的项目名称-project-with-a-long-name-and-repository-context" : "测试项目";
const activeWorkspaceId = deviceMode === "peer_offline" ? "peer12345678~project-a" : "project-a";
if (deviceMode) {
	updateCachedLocalKanbanInstanceIdentity({
		persistentKanbanInstanceId: "local1234567",
		displayName: "M2-Max MBP",
	});
}
const harnessProjects: RuntimeProjectSummary[] = deviceMode
	? [
			{
				id: "project-a",
				name: projectName,
				path: "/isolated/project-a",
				availability: { status: "available" },
				taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
				inProgressTaskDetails: [],
				crossProjectTaskSwitcherEntries: [],
				gitRemoteOriginUrl: "https://github.com/example/project-a",
			},
			{
				id: "peer12345678~project-a",
				name: projectName,
				path: "/isolated/project-a",
				availability: { status: "available" },
				taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
				inProgressTaskDetails: [],
				crossProjectTaskSwitcherEntries: [],
				gitRemoteOriginUrl: "https://github.com/example/project-a",
				owningPeerKanbanInstance: {
					persistentKanbanInstanceId: "peer12345678",
					displayName: "Linux-GPU-Box",
					reachabilityStatus: "unreachable",
					lastSuccessfulReadAtEpochMs: nowMs - 600_000,
				},
			},
		]
	: [];
setTaskWorkspaceSnapshot({
	taskId: "layout-task",
	path: "/isolated/project-a/task-worktree",
	branch: "task-layout",
	isDetached: false,
	headCommit: "task-head",
	baseCommit: "base-head",
	changedFiles: usesZeroStatistics ? 0 : usesLargeStatistics ? 12345 : 2,
	additions: usesZeroStatistics ? 0 : usesLargeStatistics ? 123456789 : 15,
	deletions: usesZeroStatistics ? 0 : usesLargeStatistics ? 987654321 : 4,
	commitsAheadOfBaseRef: usesZeroStatistics ? 0 : usesLargeStatistics ? 1234567 : 2,
	commitsBehindBaseRef: usesZeroStatistics ? 0 : usesLargeStatistics ? 9876543 : 1,
	taskCommitsIntegratedIntoBaseRef: usesZeroStatistics ? 0 : usesLargeStatistics ? 1234567 : 2,
	taskCommitIntegrationTrackingStatus: "complete",
	taskRetainedCommittedLineChangeSummary: { status: "complete", commitCount: 10, additions: usesZeroStatistics ? 0 : usesLargeStatistics ? 123456789 : 15, deletions: usesZeroStatistics ? 0 : usesLargeStatistics ? 987654321 : 4, historyVersion: "isolated-statistics", unavailableReason: null },
	taskCommitCoverageInCurrentDeployment: {
		coverageStatus: hasNoKnownTaskCommits
			? "no_known_task_commits"
			: "some_known_task_commits_in_current_deployment",
		knownTaskCommitCount: hasNoKnownTaskCommits ? 0 : 5,
		matchedTaskCommitCountInCurrentDeployment: hasNoKnownTaskCommits ? 0 : 2,
		currentDeploymentId: "initial-deployment",
		currentDeployedSourceCommit: "abcdef1234567890",
		currentDeploymentRecordedAtIso: "2026-10-23T09:00:00.000Z",
		unavailableReason: null,
		coverageVersion: "initial-coverage",
	},
});

function Harness() {
	const [selected, setSelected] = useState(false);
	const [isRunning, setIsRunning] = useState(true);
	const [hasUnread, setHasUnread] = useState(true);
	const [isKeptExpanded, setIsKeptExpanded] = useState(false);
	const [isSnapshotUnavailable, setIsSnapshotUnavailable] = useState(false);
	const [worktreeMode, setWorktreeMode] = useState<RuntimeTaskWorktreeMode>("branch");
	const [openedCount, setOpenedCount] = useState(0);
	const panelRef = useRef<HTMLDivElement>(null);
	const hover = useCrossProjectTaskSwitcherRowHoverExpansionInPlace({ panelScrollContainerRef: panelRef });
	const card: BoardCard = {
		id: "layout-task",
		pinnedToTaskPinboardAt: withCorners ? nowMs : undefined,
		title: hasLongMetadata ? "很长的任务标题：展开后最多显示三行，并且所有元信息始终保持在标题上方，标题仅向下增加内容，无需重新阅读 Project、base branch、dirty 与时间药丸" : "统一布局的任务标题",
		prompt: "隔离的卡片布局验证",
		agentId: "codex",
		baseRef: "main",
		worktreeMode,
		startInPlanMode: false,
		createdAt: nowMs - 60_000,
		updatedAt: nowMs,
	};
	const summary: RuntimeTaskSessionSummary = {
		taskId: card.id,
		state: isRunning ? "running" : "awaiting_review",
		turnOwner: isRunning ? "agent" : "user",
		liveness: "live",
		userTurnKind: isRunning ? null : "review",
		agentId: "codex",
		workspacePath: "/isolated/project-a",
		pid: 1,
		startedAt: nowMs,
		updatedAt: nowMs,
		lastOutputAt: nowMs,
		lastHookAt: nowMs,
		reviewReason: null,
		exitCode: null,
		agentConversationPromptSubmissionAcceptance: hasLongMetadata ? {
			status: "unconfirmed", attemptedAtMs: nowMs, runtimeSessionIncarnationId: "layout-process",
		} : undefined,
		agentCurrentWorkPhaseGoal: { goalText: "验证元信息在展开时保持稳定", source: "agent_explicit_declaration", updatedAt: nowMs },
		latestHookActivity: {
			activityText: "检查 Task Card 布局",
			toolName: null,
			toolInputSummary: null,
			finalMessage: null,
			hookEventName: "PostToolUse",
			notificationType: null,
			source: "codex",
		},
	};
	const taskColumnId = isBacklogTask ? ("backlog" as const) : ("in_progress" as const);
	const entry: RuntimeCrossProjectTaskSwitcherEntry = {
		taskId: card.id,
		title: card.title,
		agentId: "codex",
		baseRef: "main",
		worktreeMode,
		columnId: taskColumnId,
		turnOwner: isRunning ? "agent" : "user",
		liveness: "live",
		userTurnKind: isRunning ? null : "review",
		lastOutputAt: nowMs,
		createdAt: card.createdAt,
		taskDescriptionLastUpdatedAt: nowMs,
		lastOpenedByUserAt: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		lastSubstantiveOutputAt: nowMs,
		pinnedToTaskPinboardAt: card.pinnedToTaskPinboardAt ?? null,
		taskPinboardPinReason: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		agentConversationPromptSubmissionAcceptance: summary.agentConversationPromptSubmissionAcceptance,
	};
	const entryInProject = { workspaceId: activeWorkspaceId, projectName, entry };
	const board: BoardData = {
		columns: [{ id: taskColumnId, title: isBacklogTask ? "Backlog" : "In Progress", cards: [card] }],
	};
	const expansionState = isKeptExpanded
		? "kept_expanded_in_list"
		: hover.rowExpandedInPlaceByHover
			? "expanded_in_place_by_hover"
			: "compact_row";
	const openTask = () => setOpenedCount((count) => count + 1);
	const toggleKeptExpanded = () => {
		hover.cancelPendingHoverIntent();
		if (isKeptExpanded) hover.suppressHoverExpansionUntilPointerLeavesRow(`${activeWorkspaceId}:layout-task`);
		else hover.forgetHoverExpansionOfRowNowKeptExpandedInList();
		setIsKeptExpanded((value) => !value);
	};
	return (
		<TooltipProvider>
		<BacklogTaskCardBatchStartSelectionProvider value={withCorners && isBacklogTask ? {
			selectableTaskCardKeys: new Set([`${activeWorkspaceId}:layout-task`]),
			selectedTaskCardKeys: new Set(selected ? [`${activeWorkspaceId}:layout-task`] : []),
			toggleTaskCardSelection: () => setSelected((current) => !current),
			clearSelection: () => setSelected(false),
			selectedTaskCardGroups: [],
			requestStartSelectedTaskCards: () => {},
		} : null}>
			<KanbanInstanceDeviceLabelProvider projects={harnessProjects}>
				<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider
					value={{
						projects: harnessProjects,
						currentProjectId: activeWorkspaceId,
						isBoardScopeAllProjectsSelected: false,
						focusedTaskInProject: null,
						notificationLogByWorkspaceId: hasUnread
							? {
									[activeWorkspaceId]: [
										{
											id: "unread",
											workspaceId: activeWorkspaceId,
											taskId: card.id,
											repoName: "测试项目",
											taskTitle: card.title,
											userTurnKind: "review",
											triggeredAt: nowMs,
											visitedAt: null,
											isDone: false,
										},
									],
								}
							: {},
						onOpenTaskInProject: openTask,
						onRequestPinCurrentProjectTaskToTaskPinboard: () => {},
						onUnpinCurrentProjectTaskFromTaskPinboard: () => {},
						onEditCurrentProjectTaskPinboardPinReason: () => {},
					}}
				>
					<div className="min-h-screen bg-surface-0 p-6 text-text-primary">
						{withCorners ? <TaskCardCornerLayoutSettings /> : null}
						<div className="mb-8 flex flex-wrap gap-4">
							<button type="button" onClick={() => setIsRunning((value) => !value)}>
								切换运行状态
							</button>
							<button type="button" onClick={() => setHasUnread((value) => !value)}>
								切换未读状态
							</button>
							<button
								type="button"
								onClick={() => setWorktreeMode((value) => (value === "branch" ? "inplace" : "branch"))}
							>
								切换工作区类型
							</button>
							<button type="button" onClick={() => setIsSnapshotUnavailable((value) => !value)}>
								切换快照可用性
							</button>
							<output aria-label="打开任务次数">{openedCount}</output>
							<button
								type="button"
								onClick={() => {
									const previous = getTaskWorkspaceSnapshot("layout-task");
									if (previous)
										setTaskWorkspaceSnapshot({
											...previous,
											changedFiles: 123,
											additions: 2300,
											deletions: 45,
											commitsAheadOfBaseRef: 29,
											commitsBehindBaseRef: 9,
										});
								}}
							>
								切换统计密度
							</button>
							<button
								type="button"
								onClick={() => {
									const previous = getTaskWorkspaceSnapshot("layout-task");
									if (previous?.taskCommitCoverageInCurrentDeployment)
										setTaskWorkspaceSnapshot({
											...previous,
											taskCommitCoverageInCurrentDeployment: {
												...previous.taskCommitCoverageInCurrentDeployment,
												coverageStatus: "no_known_task_commits_in_current_deployment",
												matchedTaskCommitCountInCurrentDeployment: 0,
												currentDeploymentId: "rollback-deployment",
												coverageVersion: "rollback-coverage",
											},
										});
								}}
							>
								模拟部署回滚
							</button>
						</div>
						<div className={withCorners ? "flex flex-col items-start" : "flex flex-wrap items-start gap-8"}>
							<section className={withCorners ? "overflow-y-auto" : undefined} style={{ width: cardWidth, maxWidth: "100%" }} data-layout-host="all-projects">
								<h2 className="mb-6">All Projects</h2>
								<div ref={panelRef} className={withCorners ? "relative overflow-y-auto px-0.5" : "relative p-2"} {...hover.panelPointerHandlers}>
									<CrossProjectRecentlyActiveTaskSwitcherTaskRow
										entryInProject={entryInProject}
										sectionId="remaining"
										promptCacheWarmthEstimate={promptCacheWarmthEstimate}
										isFocused={false}
										isUnreadHandoff={hasUnread}
										nowMs={nowMs}
										showsProjectName
										currentProjectId={activeWorkspaceId}
										inPlaceExpansionState={expansionState}
										onOpen={openTask}
										onTogglePinnedToTaskPinboard={() => {}}
										onKeepExpandedInListAsFullTaskCard={toggleKeptExpanded}
										rowHoverExpansionTriggerProps={hover.buildRowHoverExpansionTriggerProps(
											{ entryKey: `${activeWorkspaceId}:layout-task`, sectionId: "remaining" },
											isKeptExpanded ? "kept_expanded_in_list" : "compact_row",
										)}
										fullTaskCard={
											<CrossProjectRecentlyActiveTaskSwitcherTaskRowExpandedTaskCard
												entryInProject={entryInProject}
												currentProjectId={isSnapshotUnavailable ? null : activeWorkspaceId}
												currentProjectTaskCards={{
													currentProjectDisplayedBoard: board,
													currentProjectTaskSessions: { [card.id]: summary },
													currentProjectWorkspacePath: "/isolated/project-a",
													currentProjectTaskCardActionHandlers: {},
												}}
												otherProjectWorkspacePath="/isolated/project-a"
												defaultAgentId="codex"
												buildTaskCardActionHandlerBundleForOtherProjectTaskCard={() => ({})}
												rowContext={{
													projectName,
													promptCacheWarmthEstimate,
													nowMs,
													inListExpansionState: isKeptExpanded
														? "kept_expanded_in_list"
														: "collapsed_to_compact_row",
													onToggleInListExpansion: toggleKeptExpanded,
													isPresentedAsHoveredFromFirstFrame: Boolean(
														hover.rowExpandedInPlaceByHover?.isPointerOverRow,
													),
													onActivateRow: openTask,
												}}
											/>
										}
									/>
								</div>
							</section>
							<section className={withCorners ? "overflow-y-auto" : undefined} style={{ width: cardWidth, maxWidth: "100%" }} data-layout-host="focused-copy">
								<h2 className="mb-6">Focus View 焦点副本</h2>
								<TaskCardBodyVisualDensityProvider value="compact_row_in_focus_view_left_column">
									<TaskCardBody
										card={card}
										columnId={taskColumnId}
										sessionSummary={summary}
										taskCardWorkspaceIdForCrossProjectGitMetadataPolling={activeWorkspaceId}
										workspacePath={`/isolated/${projectName}`}
										renderRole="focused_task_card_copy_in_cross_project_task_switcher"
									/>
								</TaskCardBodyVisualDensityProvider>
							</section>
							<section className={withCorners ? "overflow-y-auto" : undefined} style={{ width: cardWidth, maxWidth: "100%" }} data-layout-host="standard-board">
								<h2 className="mb-6">标准卡片</h2>
								<TaskCardBody
									card={card}
									taskCardWorkspaceIdForCrossProjectGitMetadataPolling={activeWorkspaceId}
									workspacePath={`/isolated/${projectName}`}
									columnId={taskColumnId}
									sessionSummary={summary}
									renderRole="task_card_copy_in_post_deploy_verification_panel_entry"
									onClick={openTask}
								/>
							</section>
						</div>
					</div>
				</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
			</KanbanInstanceDeviceLabelProvider>
		</BacklogTaskCardBatchStartSelectionProvider>
		</TooltipProvider>
	);
}

const mountElement = document.createElement("div");
document.body.appendChild(mountElement);
createRoot(mountElement).render(<LayoutCustomizationsProvider onResetBottomTerminalLayoutCustomizations={() => {}}><Harness /></LayoutCustomizationsProvider>);
