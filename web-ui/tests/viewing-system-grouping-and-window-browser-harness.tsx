import { useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { SelectedBoardOrSingleProjectScope } from "../src/hooks/use-selected-board-or-single-project-scope";
import type {
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeInProgressTaskDetail,
	RuntimeProjectSummary,
} from "../src/runtime/types";
import {
	type IsolatedViewingSystemGroupingMode,
	IsolatedViewingSystemView,
	presetViewingSystemGroupingModeOfThisBrowserTab,
} from "./viewing-system-isolated-browser-host";
import "../src/styles/globals.css";

// 统一任务视图的两个平行参数（项目范围 × 分组模式）与视图级时间窗、项目筛选。范围由这里的按钮切换
// （真实 App 里是顶栏项目切换器），分组与时间窗只经视图自己的 View 控件改。
const query = new URLSearchParams(location.search);
const presetGroupingMode = query.get("grouping");
if (presetGroupingMode === "task_stage_grouping" || presetGroupingMode === "action_grouping") {
	presetViewingSystemGroupingModeOfThisBrowserTab(presetGroupingMode satisfies IsolatedViewingSystemGroupingMode);
}
const initialScope: SelectedBoardOrSingleProjectScope =
	query.get("scope") === "single" ? "single_project_scope" : "board_scope_all_projects";
const includesInitiative = query.get("initiative") === "1";
const pinnedInitiative = {
	initiativeId: "11111111-1111-4111-8111-111111111111",
	availability: "available" as const,
	title: "Attention initiative",
	isArchived: false,
};

const now = Date.now();
const minute = 60_000;
const day = 86_400_000;

function entry(taskId: string, overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry>): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: `任务 ${taskId}`,
		agentId: "codex",
		columnId: "review",
		createdAt: now - 200 * day,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		turnOwner: null,
		liveness: "none",
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: now,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
		...overrides,
	};
}

// 广播（7 天取景，另含置顶、搁置、运行中这些不受时间窗限制的条目）。更早的条目只在 30 天 / 全部时间窗的扩展快照里。
const projectAEntries = [
	entry("a-running", {
		columnId: "in_progress",
		turnOwner: "agent",
		liveness: "live",
		lastOutputAt: now - 1_000,
		lastSubstantiveOutputAt: now - 1_000,
		taskDescriptionLastUpdatedAt: now - 5 * minute,
	}),
	entry("a-review", { taskDescriptionLastUpdatedAt: now - 60 * minute }),
	entry("a-pinned", {
		taskDescriptionLastUpdatedAt: now - 120 * minute,
		pinnedToTaskPinboardAt: now - day,
		...(includesInitiative
			? { taskInitiative: pinnedInitiative, taskPinboardPinRevisitWithinMs: 259_200_000, lastOpenedByUserAt: now }
			: {}),
	}),
	entry("a-backlog", { columnId: "backlog", taskDescriptionLastUpdatedAt: now - 180 * minute }),
	entry("a-pinned-old", {
		taskDescriptionLastUpdatedAt: now - 60 * day,
		pinnedToTaskPinboardAt: now - 50 * day,
		...(includesInitiative
			? { taskInitiative: pinnedInitiative, taskPinboardPinRevisitWithinMs: 259_200_000 }
			: {}),
	}),
	entry("a-shelved-old", {
		taskDescriptionLastUpdatedAt: now - 40 * day,
		taskShelvingState: { isShelved: true, lastChangedAt: now - 40 * day },
	}),
];
const projectBEntries = [entry("b-review", { taskDescriptionLastUpdatedAt: now - 30 * minute })];
const runningTaskDetail: RuntimeInProgressTaskDetail = {
	taskId: "a-running",
	title: "任务 a-running",
	agentId: "codex",
	createdAt: now - 200 * day,
	lastOutputAt: now - 1_000,
	lastSubstantiveOutputAt: now - 1_000,
	turnOwner: "agent",
	liveness: "live",
};
const projects: RuntimeProjectSummary[] = [
	{
		id: "project-a",
		name: "project-a",
		path: "/isolated/project-a",
		availability: { status: "available" },
		taskCounts: { backlog: 1, in_progress: 1, review: 4, validation: 0, trash: 0 },
		inProgressTaskDetails: [runningTaskDetail],
		crossProjectTaskSwitcherEntries: projectAEntries,
	},
	{
		id: "project-b",
		name: "project-b",
		path: "/isolated/project-b",
		availability: { status: "available" },
		taskCounts: { backlog: 0, in_progress: 0, review: 1, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: projectBEntries,
	},
];

function Harness() {
	const [selectedScope, setSelectedScope] = useState<SelectedBoardOrSingleProjectScope>(initialScope);
	const [opened, setOpened] = useState("");
	return (
		<TooltipProvider>
			<main className="flex h-screen min-w-0 flex-col bg-surface-0 text-text-primary">
				<div className="flex shrink-0 items-center gap-3 px-3 pt-2 text-xs">
					<button
						type="button"
						onClick={() =>
							setSelectedScope((scope) =>
								scope === "board_scope_all_projects" ? "single_project_scope" : "board_scope_all_projects",
							)
						}
					>
						切换项目范围
					</button>
					<output aria-label="当前项目范围">{selectedScope}</output>
					<output aria-label="已打开任务">{opened}</output>
				</div>
				<IsolatedViewingSystemView
					presentation="home_page"
					selectedScope={selectedScope}
					host={{
						projects,
						notificationLogByWorkspaceId: {},
						currentProjectId: "project-a",
						focusedTaskInProject: null,
						onOpenTaskInProject: (workspaceId, taskId) => setOpened(`${workspaceId}:${taskId}`),
						onRequestPinCurrentProjectTaskToTaskPinboard: () => {},
						onUnpinCurrentProjectTaskFromTaskPinboard: () => {},
						onEditCurrentProjectTaskPinboardPinReason: () => {},
					}}
					currentProjectTaskCards={null}
				/>
			</main>
		</TooltipProvider>
	);
}

createRoot(document.body.appendChild(document.createElement("div"))).render(<Harness />);
