import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { createInitialBoardData } from "../src/data/board-data";
import type {
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeProjectSummary,
	RuntimeTaskSessionSummary,
} from "../src/runtime/types";
import { moveTaskToColumn } from "../src/state/board-state";
import { setTaskWorkspaceSnapshot } from "../src/stores/workspace-metadata-store";
import type { BoardCard, BoardColumnId, BoardData } from "../src/types";
import { IsolatedViewingSystemView } from "./viewing-system-isolated-browser-host";
import "../src/styles/globals.css";

// 单项目首页就是统一任务视图的首页：范围 = 当前项目（所在同源组），新标签页默认 Stage 分组；
// 手机宽度回落竖排面板。分组不预设，验证新标签页从范围推出的默认值。
const workspaceId = "single-project";
const createdAt = Date.now() - 60_000;
const initialBoard = createInitialBoardData();
for (const column of initialBoard.columns) {
	column.cards = Array.from(
		{ length: column.id === "in_progress" ? 24 : 2 },
		(_, index): BoardCard => ({
			id: `${column.id}-${index}`,
			title: `${column.title} 任务 ${index} · 手机紧凑列表`,
			prompt: "只在隔离浏览器中验证，不启动任务，不写入运行实例。",
			taskDescription: "完整任务简介与操作只在显式展开后显示。",
			agentId: "codex",
			startInPlanMode: true,
			baseRef: "main",
			createdAt,
			// 阶段内按 Description 更新时间倒序（没有对话推进记录时的排序口径）：下标越小越新。
			updatedAt: createdAt - index * 1_000,
			...(column.id === "in_progress" && index === 0
				? { pinnedToTaskPinboardAt: createdAt, taskPinboardPinReason: "置顶行与本体共用紧凑展示" }
				: {}),
			...(column.id === "review" && index === 1
				? { taskShelvingState: { isShelved: true, lastChangedAt: createdAt } }
				: {}),
		}),
	);
}
for (const column of initialBoard.columns) {
	for (const card of column.cards) {
		setTaskWorkspaceSnapshot({
			taskId: card.id,
			path: `/isolated/single-project-mobile-home/${card.id}`,
			branch: null,
			isDetached: false,
			headCommit: null,
			baseCommit: null,
			changedFiles: 1,
			additions: 3,
			deletions: 1,
			commitsAheadOfBaseRef: 1,
			commitsBehindBaseRef: 0,
		});
	}
}

function projectEntriesFromBoard(board: BoardData): RuntimeCrossProjectTaskSwitcherEntry[] {
	return board.columns.flatMap((column) =>
		column.cards.map(
			(card): RuntimeCrossProjectTaskSwitcherEntry => ({
				taskId: card.id,
				title: card.title,
				agentId: "codex",
				columnId: column.id,
				createdAt: card.createdAt,
				lastOutputAt: null,
				lastSubstantiveOutputAt: null,
				agentResponseGenerationStopped: null,
				lastConversationProgressObservation: null,
				turnOwner: card.id === "in_progress-0" ? "agent" : null,
				liveness: card.id === "in_progress-0" ? "live" : "none",
				userTurnKind: null,
				isParkedAwaitingDispatchedBackgroundWork: false,
				taskDescriptionLastUpdatedAt: card.updatedAt,
				lastOpenedByUserAt: null,
				pinnedToTaskPinboardAt: card.pinnedToTaskPinboardAt ?? null,
				taskPinboardPinReason: card.taskPinboardPinReason ?? null,
				...(card.taskShelvingState ? { taskShelvingState: card.taskShelvingState } : {}),
			}),
		),
	);
}

declare global {
	interface Window {
		singleProjectMobileHomeBrowserFixture: {
			showEmptyBoard: () => void;
		};
	}
}

function SingleProjectMobileHomeBrowserHarness() {
	const [board, setBoard] = useState(initialBoard);
	const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
	const [lastAction, setLastAction] = useState("");
	window.singleProjectMobileHomeBrowserFixture = {
		showEmptyBoard: () => setBoard(createInitialBoardData()),
	};
	const moveTask = (taskId: string, columnId: BoardColumnId) => {
		setLastAction(`移列:${taskId}:${columnId}`);
		setBoard((previous) => moveTaskToColumn(previous, taskId, columnId).board);
	};
	const projects = useMemo(
		(): RuntimeProjectSummary[] => [
			{
				id: workspaceId,
				name: "single-project",
				path: "/isolated/single-project-mobile-home",
				availability: { status: "available" },
				taskCounts: { backlog: 2, in_progress: 24, review: 2, validation: 2, trash: 2 },
				inProgressTaskDetails: [],
				crossProjectTaskSwitcherEntries: projectEntriesFromBoard(board),
			},
		],
		[board],
	);
	const session: RuntimeTaskSessionSummary = {
		taskId: "in_progress-0",
		agentId: "codex",
		state: "running",
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		workspacePath: "/isolated/single-project-mobile-home",
		pid: 1,
		startedAt: createdAt,
		updatedAt: createdAt,
		lastOutputAt: createdAt,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
	};
	return (
		<TooltipProvider>
			<output hidden data-browser-last-action="">
				{lastAction}
			</output>
			<main className="flex h-dvh min-w-0 flex-col overflow-hidden bg-surface-0 text-text-primary">
				{selectedTaskId ? (
					<div className="p-3" data-browser-opened-task={selectedTaskId}>
						<button type="button" onClick={() => setSelectedTaskId(null)}>
							返回项目首页
						</button>
					</div>
				) : (
					<IsolatedViewingSystemView
						presentation="home_page"
						selectedScope="single_project_scope"
						host={{
							projects,
							notificationLogByWorkspaceId: {},
							currentProjectId: workspaceId,
							focusedTaskInProject: null,
							onOpenTaskInProject: (_workspaceId, taskId) => setSelectedTaskId(taskId),
							onOpenBacklogTaskEditorInProject: (_workspaceId, taskId) => setLastAction(`编辑:${taskId}`),
							onRequestCreateTaskInBoardScope: () => setLastAction("新建任务"),
							onRequestPinCurrentProjectTaskToTaskPinboard: () => {},
							onUnpinCurrentProjectTaskFromTaskPinboard: () => {},
							onEditCurrentProjectTaskPinboardPinReason: () => {},
						}}
						currentProjectTaskCards={{
							currentProjectDisplayedBoard: board,
							currentProjectTaskSessions: { "in_progress-0": session },
							currentProjectWorkspacePath: "/isolated/single-project-mobile-home",
							currentProjectTaskCardActionHandlers: {
								onStartTask: (taskId) => setLastAction(`启动:${taskId}`),
								onEditTask: (card) => setLastAction(`编辑:${card.id}`),
								onSaveTitle: (taskId) => setLastAction(`改标题:${taskId}`),
								onMoveToReviewTask: (taskId) => moveTask(taskId, "review"),
								onMoveToValidationTask: (taskId) => moveTask(taskId, "validation"),
								onMoveToTrashTask: (taskId) => moveTask(taskId, "trash"),
								onRestoreFromTrashTask: (taskId) => moveTask(taskId, "review"),
								onDeleteTask: (taskId) => setLastAction(`删除:${taskId}`),
							},
						}}
					/>
				)}
			</main>
		</TooltipProvider>
	);
}

createRoot(document.body.appendChild(document.createElement("div"))).render(<SingleProjectMobileHomeBrowserHarness />);
