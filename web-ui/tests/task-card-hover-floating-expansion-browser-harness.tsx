import { buildCrossProjectTaskSwitcherEntryKey } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { PrimaryActionButtonWithAdditionalActionMenu } from "../src/components/primary-action-button-with-additional-action-menu";
import { TaskCommentsDialogProvider } from "../src/components/task-comments-dialog-provider";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { createInitialBoardData } from "../src/data/board-data";
import type { RuntimeCrossProjectTaskSwitcherEntry, RuntimeProjectSummary } from "../src/runtime/types";
import { writeCrossProjectTaskSwitcherPanelViewContinuity } from "../src/stores/cross-project-task-switcher-panel-view-continuity-store";
import { setTaskWorkspaceSnapshot } from "../src/stores/workspace-metadata-store";
import type { BoardCard } from "../src/types";
import { IsolatedViewingSystemView, presetViewingSystemGroupingModeOfThisBrowserTab } from "./viewing-system-isolated-browser-host";
import "../src/styles/globals.css";

// 四个宿主是统一任务视图两个参数的取值：首页（横排列，手机宽度回落竖排）/ Focus View 左栏面板 ×
// All projects（Action 分组，任务落在 Recent）/ 单项目（Stage 分组，任务落在 Review）。同一份行与展开代码。
const query = new URLSearchParams(location.search);
const viewHost = query.get("host") ?? "focus";
const isSingleProjectHost = viewHost.startsWith("single-");
presetViewingSystemGroupingModeOfThisBrowserTab(isSingleProjectHost ? "task_stage_grouping" : "action_grouping");
const now = Date.now();
const includesGroupSpacingFixtures = query.has("groupSpacing");
const includesCompleteReviewCardActions = query.has("completeReviewCardActions");
// 用户此前点过「Keep expanded in list」的行：在列表里直接是完整卡片（跨重挂载的视图记忆，首页与左栏共用）。
writeCrossProjectTaskSwitcherPanelViewContinuity({
	crossProjectTaskSwitcherEntryKeysKeptExpandedInListAsFullTaskCardByUser: (query.get("keptExpanded") ?? "")
		.split(",")
		.filter(Boolean)
		.map((taskId) => buildCrossProjectTaskSwitcherEntryKey("project-a", taskId)),
});
const taskCards: BoardCard[] = Array.from({ length: 35 }, (_, index) => ({
	id: `hover-${index}`,
	title: `悬浮任务 ${index}`,
	prompt: `原始需求：悬浮任务 ${index}`,
	agentId: "codex",
	baseRef: "main",
	startInPlanMode: false,
	createdAt: now - 86_400_000,
	updatedAt: now - index,
	pinnedToTaskPinboardAt: includesGroupSpacingFixtures && index === 0 ? now : undefined,
}));
for (const card of taskCards) {
	setTaskWorkspaceSnapshot({ taskId: card.id, path: `/isolated/project-a/${card.id}`, branch: null, isDetached: false, headCommit: null, baseCommit: null, commitsAheadOfBaseRef: null, commitsBehindBaseRef: null, changedFiles: 3, additions: 4, deletions: 1,
		taskRetainedCommittedLineChangeSummary: { status: "complete", commitCount: 1, additions: 123, deletions: 45, historyVersion: "wheel-history", unavailableReason: null } });
}
const entries: RuntimeCrossProjectTaskSwitcherEntry[] = taskCards.map((card, index) => ({
	taskId: card.id, title: card.title, agentId: "codex", columnId: "review", createdAt: card.createdAt,
	lastOutputAt: null, lastSubstantiveOutputAt: null, agentResponseGenerationStopped: null,
	lastConversationProgressObservation: null, turnOwner: null, liveness: "none", userTurnKind: null,
	isParkedAwaitingDispatchedBackgroundWork: false, taskDescriptionLastUpdatedAt: now - index,
	lastOpenedByUserAt: null, pinnedToTaskPinboardAt: card.pinnedToTaskPinboardAt ?? null, taskPinboardPinReason: null,
}));
if (query.has("interruption")) {
	entries[0] = {
		...entries[0]!,
		turnOwner: "user", liveness: "exited", userTurnKind: "error",
		interruption: {
			kind: "process_exit", label: "异常退出", observedAtMs: 1_700_000_000_000, exitCode: 9,
			conversationSessionId: "hover-0", runtimeSessionIncarnationId: "process-1", turnSequence: 5,
		},
	};
}
const projects: RuntimeProjectSummary[] = [{
	id: "project-a", name: "project-a", path: "/isolated/project-a", availability: { status: "available" },
	taskCounts: { backlog: 0, in_progress: 0, review: 35, validation: 0, trash: 0 }, inProgressTaskDetails: [], crossProjectTaskSwitcherEntries: entries,
}];

function Harness() {
	const [fullCardTitleSuffix, setFullCardTitleSuffix] = useState("");
	const [actionResult, setActionResult] = useState("");
	const [disabledMenuOpen, setDisabledMenuOpen] = useState(false);
	const board = useMemo(() => {
		const nextBoard = createInitialBoardData();
		nextBoard.columns.find((column) => column.id === "review")!.cards = taskCards.map((card) => ({ ...card, title: card.title + fullCardTitleSuffix }));
		return nextBoard;
	}, [fullCardTitleSuffix]);
	const completeReviewCardActionHandlers = includesCompleteReviewCardActions ? {
		onSetTaskShelvingState: (taskId: string) => setActionResult(`shelve:${taskId}`),
		onRequestPinToTaskPinboard: (taskId: string) => setActionResult(`pin:${taskId}`),
		onDeleteTask: (taskId: string) => setActionResult(`delete:${taskId}`),
	} : {};
	const currentProjectTaskCards = {
		currentProjectDisplayedBoard: board,
		currentProjectTaskSessions: {},
		currentProjectWorkspacePath: "/isolated/project-a",
		currentProjectTaskCardActionHandlers: {
			onMoveToValidationTask: (taskId: string) => setActionResult(`validation:${taskId}`),
			onMoveToTrashTask: (taskId: string) => setActionResult(`done:${taskId}`),
			...completeReviewCardActionHandlers,
		},
	};
	const otherProject = query.get("otherProject");
	const host = {
		projects: otherProject ? projects.map(project => ({
			...project, id: otherProject,
			owningPeerKanbanInstance: otherProject.includes("~") ? {
				persistentKanbanInstanceId: "wsaaaaaaaaaa", displayName: "WS-A", reachabilityStatus: "reachable" as const,
				grantedPermissionLevel: "operate" as const, lastSuccessfulReadAtEpochMs: now,
			} : undefined,
			crossProjectTaskSwitcherEntries: entries.map(entry => ({ ...entry, title: entry.title + (fullCardTitleSuffix ? " 已更新" : "") })),
		})) : projects,
		notificationLogByWorkspaceId: {}, currentProjectId: otherProject ? "project-b" : "project-a",
		focusedTaskInProject: null,
		onOpenTaskInProject: (_workspaceId: string, taskId: string) => setActionResult(`open:${taskId}`),
		onRequestPinCurrentProjectTaskToTaskPinboard: () => {},
		onUnpinCurrentProjectTaskFromTaskPinboard: () => {},
		onEditCurrentProjectTaskPinboardPinReason: () => {},
	};
	const showsHomeColumns = viewHost === "home" || viewHost === "single-home";
	const harness = (
		<div className="flex h-screen flex-col gap-2 bg-surface-0 p-3 text-text-primary">
			<div className="flex shrink-0 gap-4">
				<button type="button" onClick={() => setFullCardTitleSuffix(" 需要完整展示并可滚动的长任务标题".repeat(200))}>模拟卡片内容增长</button>
				<button type="button" onClick={() => setFullCardTitleSuffix("")}>恢复卡片内容</button>
				<PrimaryActionButtonWithAdditionalActionMenu open={disabledMenuOpen} onOpenChange={setDisabledMenuOpen} icon={null} primaryLabel="禁用快捷操作" primaryAccessibleLabel="禁用快捷操作" onPrimaryAction={() => {}} additionalAction={{ label: "禁用附加操作", onSelect: () => {} }} disabled />
				<output aria-label="动作结果" className={includesCompleteReviewCardActions ? "sr-only" : undefined}>{actionResult}</output>
			</div>
			<div data-isolated-hover-host="" className={`flex min-h-0 flex-1 flex-col ${showsHomeColumns || includesCompleteReviewCardActions ? "w-full" : "w-[360px]"}`}>
				<IsolatedViewingSystemView
					presentation={showsHomeColumns ? "home_page" : "focus_view_panel"}
					selectedScope={isSingleProjectHost ? "single_project_scope" : "board_scope_all_projects"}
					host={host}
					currentProjectTaskCards={currentProjectTaskCards}
				/>
			</div>
		</div>
	);
	return <TooltipProvider>{includesCompleteReviewCardActions
		? <TaskCommentsDialogProvider currentWorkspaceId="project-a">{harness}</TaskCommentsDialogProvider>
		: harness}</TooltipProvider>;
}
const mountElement = document.createElement("div");
document.body.appendChild(mountElement);
createRoot(mountElement).render(<Harness />);
