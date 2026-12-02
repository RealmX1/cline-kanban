import { useState } from "react";
import { createRoot } from "react-dom/client";
import { CrossProjectRecentlyActiveTaskSwitcherHostContextProvider } from "../src/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { TaskCardBody } from "../src/components/task-card-body";
import { TaskCommentsDialogProvider } from "../src/components/task-comments-dialog-provider";
import { Dialog, DialogBody, DialogHeader } from "../src/components/ui/dialog";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { createInitialBoardData } from "../src/data/board-data";
import { useTaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher } from "../src/hooks/use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher";
import type { RuntimeCrossProjectTaskSwitcherEntry, RuntimeProjectSummary } from "../src/runtime/types";
import type { BoardCard } from "../src/types";
import { IsolatedViewingSystemView, presetViewingSystemGroupingModeOfThisBrowserTab } from "./viewing-system-isolated-browser-host";
import "../src/styles/globals.css";

// 关联预览的来源卡挂在哪些宿主上：统一任务视图的首页列（All projects · Action 分组）与 Focus View 左栏
// （单项目 · Stage 分组）里 hover 展开的行、左栏当前任务的只读副本、手机详情顶部副本。
const mode = new URLSearchParams(location.search).get("host") ?? "home";
presetViewingSystemGroupingModeOfThisBrowserTab(mode === "home" ? "action_grouping" : "task_stage_grouping");

const now = Date.now();
const subject: BoardCard = { id: "subject", title: "关联预览来源任务", prompt: "隔离浏览器验证", agentId: "codex", startInPlanMode: false, baseRef: "main", createdAt: 1, updatedAt: 1 };
const board = createInitialBoardData();
board.columns.find((column) => column.id === "review")!.cards = [subject];
const subjectEntry: RuntimeCrossProjectTaskSwitcherEntry = {
	taskId: subject.id, title: subject.title, agentId: "codex", columnId: "review", createdAt: subject.createdAt,
	lastOutputAt: null, lastSubstantiveOutputAt: null, agentResponseGenerationStopped: null, lastConversationProgressObservation: null,
	turnOwner: null, liveness: "none", userTurnKind: null, isParkedAwaitingDispatchedBackgroundWork: false,
	taskDescriptionLastUpdatedAt: now - 1_000, lastOpenedByUserAt: null, pinnedToTaskPinboardAt: null, taskPinboardPinReason: null,
};
const projects: RuntimeProjectSummary[] = ["project-a", "project-b", "unavailable-project"].map((id) => ({ id, name: id === "project-b" ? "另一个项目" : "当前项目", path: `/isolated/${id}`, availability: id === "unavailable-project" ? { status: "unavailable", reason: "project_path_missing" } : { status: "available" }, taskCounts: { backlog: 0, in_progress: 0, review: 1, validation: 0, trash: 1 }, inProgressTaskDetails: [], crossProjectTaskSwitcherEntries: id === "project-a" ? [subjectEntry] : [] }));
const currentProjectTaskCards = { currentProjectDisplayedBoard: board, currentProjectTaskSessions: {}, currentProjectWorkspacePath: "/isolated/project-a", currentProjectTaskCardActionHandlers: {} };

function Harness() {
	const [opened, setOpened] = useState("");
	const [edited, setEdited] = useState<BoardCard | null>(null);
	const actions = useTaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher({ onRequestEditBacklogTaskCardInOtherProject: (_workspaceId, card) => setEdited(card) });
	const host = { projects, currentProjectId: "project-a", defaultAgentId: "codex" as const, otherProjectTaskCardActionHandlers: actions, notificationLogByWorkspaceId: {}, focusedTaskInProject: null, onOpenTaskInProject: (workspaceId: string, taskId: string, createdAt?: number) => setOpened(`${workspaceId}:${taskId}:${createdAt}`), onRequestPinCurrentProjectTaskToTaskPinboard: () => {}, onUnpinCurrentProjectTaskFromTaskPinboard: () => {}, onEditCurrentProjectTaskPinboardPinReason: () => {} };
	const detachedCardHost = <CrossProjectRecentlyActiveTaskSwitcherHostContextProvider value={{ ...host, isBoardScopeAllProjectsSelected: false }}>
		<div className="w-80 max-w-full"><TaskCardBody card={subject} columnId="review" renderRole={mode === "sticky" ? "focused_task_card_copy_in_cross_project_task_switcher" : "focused_task_card_copy_in_mobile_detail_header"} onClick={() => setOpened("误触来源卡片")} /></div>
	</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>;
	return <TooltipProvider><TaskCommentsDialogProvider currentWorkspaceId="project-a">
		<main className="mx-auto flex min-h-screen max-w-5xl flex-col gap-3 bg-surface-0 p-3 text-text-primary">
			<p className="text-sm">隔离关联任务预览 · {mode}</p>
			<output aria-label="已打开任务" className="text-xs">{opened}</output>
			{mode === "home" ? <div className="flex min-h-0 flex-col" style={{ height: 600 }}><IsolatedViewingSystemView presentation="home_page" selectedScope="board_scope_all_projects" host={host} currentProjectTaskCards={currentProjectTaskCards} /></div>
				: mode === "focus" ? <div className="flex min-h-0 flex-col" style={{ height: 600, width: 340 }}><IsolatedViewingSystemView presentation="focus_view_panel" selectedScope="single_project_scope" host={host} currentProjectTaskCards={currentProjectTaskCards} /></div>
				: detachedCardHost}
			{actions.otherProjectTaskCardActionConfirmationDialogs}
			<Dialog open={edited !== null} onOpenChange={(open) => { if (!open) setEdited(null); }}><DialogHeader title="编辑关联任务" /><DialogBody><textarea aria-label="关联任务描述" defaultValue={edited?.prompt} /></DialogBody></Dialog>
		</main>
	</TaskCommentsDialogProvider></TooltipProvider>;
}
createRoot(document.body.appendChild(document.createElement("div"))).render(<Harness />);
