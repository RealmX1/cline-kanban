import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CrossProjectRecentlyActiveTaskSwitcherHostContextValue } from "../src/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { DesktopSidebarVisibilityButton } from "../src/components/desktop-sidebar-visibility-button";
import { ViewingSystemPanel } from "../src/components/detail-panels/viewing-system-panel";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ViewingSystemHomePage } from "../src/components/viewing-system-home-page";
import { createInitialBoardData } from "../src/data/board-data";
import { useViewingSystemModel } from "../src/hooks/use-viewing-system-model";
import type { RuntimeCrossProjectTaskSwitcherEntry, RuntimeProjectSummary } from "../src/runtime/types";
import type { BoardCard } from "../src/types";
import "../src/styles/globals.css";
import { presetViewingSystemViewPreferencesOfIsolatedBrowserHarness } from "./viewing-system-browser-harness-view-preferences";

const observedAt = Date.now();
const browserHarnessQueryParameters = new URLSearchParams(location.search);
// scope=current：单项目范围 + Stage 分组；scope=all：所有项目范围 + Action 分组。两者是同一套统一任务视图的两组参数。
const isCurrentProjectScope = (browserHarnessQueryParameters.get("scope") ?? "current") !== "all";
const { selectedScope } = presetViewingSystemViewPreferencesOfIsolatedBrowserHarness({
	groupingMode: isCurrentProjectScope ? "task_stage_grouping" : "action_grouping",
	selectedScope: isCurrentProjectScope ? "single_project_scope" : "board_scope_all_projects",
});
const usesGroupBoundaryFixtures = browserHarnessQueryParameters.has("group-boundary-fixtures");
const usesFullToolbarControls = browserHarnessQueryParameters.has("toolbar-controls");
const usesRunningToolFixture = browserHarnessQueryParameters.has("running-tool");
const initialPanelWidth = Number(browserHarnessQueryParameters.get("panel-width") ?? "320");
const board = createInitialBoardData();
for (const column of board.columns) {
	column.cards = Array.from(
		{ length: 20 },
		(_, index): BoardCard => ({
			id: `${column.id}-${index}`,
			title: usesRunningToolFixture && column.id === "in_progress" && index === 1
				? "工具执行时保持标题单行，手动展开后允许长标题自然换行".repeat(3)
				: `验证任务 ${column.title} ${index}`,
			prompt: "验证紧凑分组标题和首张任务卡的滚动可见性。",
			baseRef: "main",
			agentId: "codex",
			startInPlanMode: false,
			createdAt: observedAt,
			updatedAt: observedAt,
		}),
	);
}
const shelvedCard: BoardCard = {
	...board.columns[0]!.cards[0]!,
	id: "shelved-task",
	title: "已搁置验证任务",
	taskShelvingState: { isShelved: true, lastChangedAt: observedAt },
};
board.columns[0]!.cards.push(shelvedCard);
const waitingCard: BoardCard = { ...board.columns[1]!.cards[0]!, id: "waiting-task", title: "等待自动恢复验证任务" };
board.columns[1]!.cards.push(waitingCard);
if (usesGroupBoundaryFixtures) {
	board.columns.find((column) => column.id === "validation")!.cards = [];
	board.columns[0]!.cards[0]!.title = "超长任务标题用于验证窄屏分组边界和选中轮廓的完整性".repeat(3);
	board.columns[0]!.cards[0]!.pinnedToTaskPinboardAt = observedAt;
	board.columns[0]!.title = "待办分组的超长中文标题用于验证截断".repeat(3);
}
if (browserHarnessQueryParameters.has("pinned-fixtures")) {
	for (const card of board.columns[0]!.cards.slice(0, 7)) card.pinnedToTaskPinboardAt = observedAt;
}
const entries: RuntimeCrossProjectTaskSwitcherEntry[] = board.columns.flatMap((column) =>
	column.cards.map((card) => ({
		taskId: card.id,
		title: card.title,
		agentId: "codex",
		columnId: column.id,
		createdAt: observedAt,
		lastOutputAt: column.id === "in_progress" ? observedAt : null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		turnOwner: column.id === "in_progress" ? ("agent" as const) : null,
		liveness:
			card.id === "waiting-task"
				? ("retrying" as const)
				: column.id === "in_progress"
					? ("live" as const)
					: ("none" as const),
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: observedAt,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: card.pinnedToTaskPinboardAt ?? null,
		taskPinboardPinReason: null,
		taskShelvingState: card.taskShelvingState,
	})),
);
const project: RuntimeProjectSummary = {
	id: "isolated-focus",
	name: "隔离项目",
	path: "/isolated/focus-view-headers",
	availability: { status: "available" },
	taskCounts: { backlog: 21, in_progress: 21, review: 20, validation: 20, trash: 20 },
	inProgressTaskDetails: [],
	crossProjectTaskSwitcherEntries: entries,
};

function Harness() {
	const [panelWidth, setPanelWidth] = useState(initialPanelWidth);
	const [actionResult, setActionResult] = useState("");
	const [countIncrement, setCountIncrement] = useState(0);
	const [toolRunning, setToolRunning] = useState(false);
	const [interrupted, setInterrupted] = useState(false);
	const projects = useMemo(
		() => [
			{
				...project,
				crossProjectTaskSwitcherEntries: [
					...entries.map((entry): RuntimeCrossProjectTaskSwitcherEntry => {
						if (entry.taskId !== "in_progress-1") return entry;
						if (interrupted) return { ...entry, turnOwner: "user", liveness: "interrupted", userTurnKind: "interrupted" };
						if (!toolRunning) return entry;
						return {
							...entry,
							activeBackgroundWork: {
								runningTaskCount: 0,
								runningSubagentCount: 0,
								pendingInputCount: 0,
								inFlightToolCallCount: 1,
								hasLiveShellToolProcess: true,
							},
						};
					}),
					...entries
						.filter((entry) => entry.columnId === "review")
						.slice(0, countIncrement)
						.map((entry, index) => ({ ...entry, taskId: `additional-${index}` })),
				],
			},
			...(usesFullToolbarControls
				? [
						{
							id: "isolated-focus-second",
							name: "第二隔离项目",
							path: "/isolated/focus-view-headers-second",
							availability: { status: "available" as const },
							taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
							inProgressTaskDetails: [],
							crossProjectTaskSwitcherEntries: [],
						},
					]
				: []),
		],
		[countIncrement, toolRunning, interrupted],
	);
	const viewingSystemModel = useViewingSystemModel({
		isActive: true,
		selectedScope,
		projects,
		notificationLogByWorkspaceId: {},
		currentProjectId: project.id,
	});
	// Stage 同时间按 taskId 排序，in_progress-10 紧跟工具状态切换行 in_progress-1。
	const selectedCard = board.columns.find((column) => column.id === "in_progress")!.cards[usesRunningToolFixture ? 10 : 0]!;
	const currentProjectTaskCards = {
		currentProjectDisplayedBoard: board,
		currentProjectTaskSessions: {},
		currentProjectWorkspacePath: project.path,
		currentProjectTaskCardActionHandlers: {},
	};
	const host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue = {
		viewingSystemModel,
		currentProjectTaskCardsForRowExpansion: currentProjectTaskCards,
		projects,
		notificationLogByWorkspaceId: {},
		currentProjectId: project.id,
		isBoardScopeAllProjectsSelected: selectedScope === "board_scope_all_projects",
		focusedTaskInProject: { workspaceId: project.id, taskId: selectedCard.id },
		onOpenTaskInProject: (_workspaceId: string, taskId: string) => setActionResult(`打开:${taskId}`),
		onRequestPinCurrentProjectTaskToTaskPinboard: () => {},
		onUnpinCurrentProjectTaskFromTaskPinboard: () => {},
		onEditCurrentProjectTaskPinboardPinReason: () => {},
		...(usesFullToolbarControls ? { onRequestCreateTaskInBoardScope: () => setActionResult("新建任务") } : {}),
	};
	return (
		<TooltipProvider>
			<div className="flex h-screen flex-col gap-2 overflow-hidden bg-surface-0 p-3 text-text-primary">
				<div className="flex shrink-0 flex-wrap items-center gap-4 text-xs">
					<label>
						左栏宽度{" "}
						<input
							aria-label="左栏宽度"
							type="number"
							value={panelWidth}
							onChange={(event) => setPanelWidth(Number(event.target.value))}
							className="w-20 bg-surface-2 px-1"
						/>
					</label>
					<button type="button" onClick={() => setCountIncrement(5)}>
						增加分组数量
					</button>
					<output aria-label="动作结果">{actionResult}</output>
					{usesRunningToolFixture && (
						<>
							<button type="button" onClick={() => setToolRunning((running) => !running)}>切换工具执行</button>
							<button type="button" onClick={() => setInterrupted((value) => !value)}>切换运行中断</button>
						</>
					)}
				</div>
				{browserHarnessQueryParameters.get("view") === "board" ? (
					<ViewingSystemHomePage host={host} currentProjectTaskCards={currentProjectTaskCards} defaultAgentId="codex" />
				) : (
					<div className="flex min-h-0 flex-1 gap-4">
						<div
							className="flex min-h-0 shrink-0 flex-col [&>div]:flex-1"
							style={{ width: panelWidth, maxWidth: "100%" }}
							data-isolated-compact-header-panel=""
						>
							<ViewingSystemPanel
								host={host}
								currentProjectTaskCards={currentProjectTaskCards}
								defaultAgentId="codex"
								sidebarVisibilityButton={
									usesFullToolbarControls ? (
										<DesktopSidebarVisibilityButton
											side="left"
											label="任务列表"
											isHidden={false}
											compact
											onToggle={() => {}}
										/>
									) : undefined
								}
								onOpenPermanentlyDeletedTaskHistory={
									usesFullToolbarControls ? () => setActionResult("已删除历史") : undefined
								}
							/>
						</div>
						<div className="min-w-0 flex-1 rounded-md border border-border p-4 text-sm text-text-secondary [@media(max-width:768px)]:hidden">
							任务工作台 · {isCurrentProjectScope ? "当前项目 · Stage" : "All projects · Action"}
						</div>
					</div>
				)}
			</div>
		</TooltipProvider>
	);
}
createRoot(document.body.appendChild(document.createElement("div"))).render(<Harness />);
