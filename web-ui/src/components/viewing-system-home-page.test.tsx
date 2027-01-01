import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CrossProjectRecentlyActiveTaskSwitcherHostContextProvider,
	type CrossProjectRecentlyActiveTaskSwitcherHostContextValue,
} from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { KanbanInstanceDeviceLabelProvider } from "@/components/kanban-instance-device-label";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ViewingSystemHomePage as ProductionViewingSystemHomePage } from "@/components/viewing-system-home-page";
import type { SelectedBoardOrSingleProjectScope } from "@/hooks/use-selected-board-or-single-project-scope";
import { resetLastLoadedOtherProjectTaskCardSnapshotCache } from "@/hooks/use-task-card-snapshot-of-other-project-for-cross-project-task-switcher-row-expansion";
import { useViewingSystemModel } from "@/hooks/use-viewing-system-model";
import type {
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeInProgressTaskDetail,
	RuntimeProjectSummary,
	RuntimeTaskInterruption,
	RuntimeTaskInterruptionDetails,
} from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { resetCrossProjectTaskSwitcherPanelViewContinuity } from "@/stores/cross-project-task-switcher-panel-view-continuity-store";
import { resetCrossProjectTaskWorktreeGitMetadataStore } from "@/stores/cross-project-task-worktree-git-metadata-store";
import { createRecentTaskWorktreeMetadataTestFixture } from "../../tests/recent-task-worktree-changes-filter-fixtures";
import { queryTaskCardElementIncludingPortalledActionToolbars } from "../../tests/task-card-action-toolbar-dom-test-queries";

function ViewingSystemHomePage(props: ComponentProps<typeof ProductionViewingSystemHomePage>) {
	const selectedScope: SelectedBoardOrSingleProjectScope = props.host.isBoardScopeAllProjectsSelected
		? "board_scope_all_projects"
		: "single_project_scope";
	const viewingSystemModel = useViewingSystemModel({
		isActive: true,
		selectedScope,
		projects: props.host.projects,
		notificationLogByWorkspaceId: props.host.notificationLogByWorkspaceId,
		currentProjectId: props.host.currentProjectId,
	});
	return <ProductionViewingSystemHomePage {...props} host={{ ...props.host, viewingSystemModel }} />;
}

// 统一任务视图首页（docs/viewing-system-scope-grouping-and-activity-window.md）的渲染契约：与 Focus View 左栏面板
// 同一组分区横排成列且同序、Pinned 全量 / Running 常开、点行走宿主、移动端回落竖排面板、列滚动位置跨重挂载保留；
// 分组与范围是两个独立参数。行本身与 hover 原地展开的行为由面板测试覆盖（同一个渲染 hook）。

const isMobileViewportForTest = vi.hoisted(() => ({ value: false }));
vi.mock("@/hooks/use-is-mobile", () => ({ useIsMobile: () => isMobileViewportForTest.value }));
vi.mock("@/runtime/local-kanban-instance-identity-query", () => ({
	getCachedLocalKanbanInstanceIdentity: () => null,
	subscribeLocalKanbanInstanceIdentity: () => () => {},
	readLocalKanbanInstanceIdentity: vi.fn(async () => ({
		persistentKanbanInstanceId: "wsbwsbwsbwsb",
		displayName: "ws-b",
	})),
}));
const readTaskCardWithBoardColumnInWorkspace = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/task-card-action-query", () => ({
	setTaskPinboardPinStateOfTaskCardInWorkspace: vi.fn(),
	readTaskCardWithBoardColumnInWorkspace,
	moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace: vi.fn(),
}));
vi.mock("@/runtime/cross-project-recently-active-task-switcher-query", () => ({
	fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon: vi.fn(),
}));
const fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/cross-project-task-worktree-git-metadata-query", () => ({
	fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries,
}));

const NOW_MS = Date.now();
const fetchDetails = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/task-interruption-query", () => ({ fetchTaskInterruptionDetails: fetchDetails }));
const interruption: RuntimeTaskInterruption = {
	kind: "process_exit",
	label: "异常退出 · 1",
	exitCode: 1,
	observedAtMs: NOW_MS - 800,
	conversationSessionId: "new-main",
	runtimeSessionIncarnationId: "proc-1",
	turnSequence: 3,
};
const interruptionDetails: RuntimeTaskInterruptionDetails = {
	label: "连接超时",
	explanation: "连接未能在期限内建立。",
	exitCode: 1,
	observedAtMs: NOW_MS - 799,
	phase: "执行",
	signal: null,
	source: "错误行",
	raw: "timeout <host>\n[已脱敏]",
	truncated: true,
	unavailableReason: null,
};

function interruptedEntry(overrides: Partial<RuntimeTaskInterruption> = {}) {
	return makeEntry("failed", {
		turnOwner: "user",
		liveness: "exited",
		userTurnKind: "error",
		interruption: { ...interruption, ...overrides },
	});
}

function makeEntry(
	taskId: string,
	overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {},
): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: `Title ${taskId}`,
		agentId: "claude",
		createdAt: NOW_MS - 60 * 60_000,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		turnOwner: null,
		liveness: "none",
		columnId: "review",
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: NOW_MS - 60_000,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
		...overrides,
	};
}

function makeLiveAgentInProgressTaskDetail(taskId: string): RuntimeInProgressTaskDetail {
	return {
		taskId,
		title: `Title ${taskId}`,
		agentId: "claude",
		createdAt: NOW_MS - 60 * 60_000,
		lastOutputAt: NOW_MS - 1_000,
		lastSubstantiveOutputAt: NOW_MS - 1_000,
		turnOwner: "agent",
		liveness: "live",
	};
}

function makeProject(
	id: string,
	entries: RuntimeCrossProjectTaskSwitcherEntry[],
	overrides: Partial<RuntimeProjectSummary> = {},
): RuntimeProjectSummary {
	return {
		id,
		path: `/repos/${id}`,
		name: id,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: entries,
		...overrides,
	};
}

function makeHost(
	overrides: Partial<CrossProjectRecentlyActiveTaskSwitcherHostContextValue> = {},
): CrossProjectRecentlyActiveTaskSwitcherHostContextValue {
	return {
		projects: [
			makeProject(
				"project-a",
				[
					makeEntry("running", { turnOwner: "agent", liveness: "live", lastOutputAt: NOW_MS - 1_000 }),
					makeEntry("warm", {
						turnOwner: "user",
						liveness: "exited",
						userTurnKind: "review",
						lastMainAgentConversationModelRequestDispatchObservation: {
							observedAtMs: NOW_MS - 5 * 60_000,
							evidenceKind: "post_tool_use_hook_event",
						},
					}),
				],
				{
					inProgressTaskDetails: [makeLiveAgentInProgressTaskDetail("running")],
					taskCounts: { backlog: 0, in_progress: 1, review: 2, validation: 0, trash: 0 },
				},
			),
			makeProject("project-b", [
				makeEntry("recent", { pinnedToTaskPinboardAt: 1, taskPinboardPinReason: "keep an eye" }),
				makeEntry("backlog-task", { columnId: "backlog" }),
			]),
		],
		notificationLogByWorkspaceId: {},
		currentProjectId: "project-a",
		isBoardScopeAllProjectsSelected: true,
		focusedTaskInProject: null,
		onOpenTaskInProject: vi.fn(),
		onOpenBacklogTaskEditorInProject: vi.fn(),
		onRequestCreateTaskInBoardScope: vi.fn(),
		onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
		onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
		onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
		...overrides,
	};
}

let container: HTMLDivElement;
let root: Root;
let previousActEnvironment: boolean | undefined;

beforeEach(() => {
	previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
		.IS_REACT_ACT_ENVIRONMENT;
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	isMobileViewportForTest.value = false;
	window.localStorage.clear();
	window.sessionStorage.clear();
	// 分组模式是独立状态：默认从 Action 分组开始，Stage 分组的用例自己切。
	window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "action_grouping");
	resetCrossProjectTaskSwitcherPanelViewContinuity();
	readTaskCardWithBoardColumnInWorkspace.mockReset();
	fetchDetails.mockReset().mockResolvedValue(interruptionDetails);
	fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockReset();
	fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockResolvedValue({ tasks: [] });
	resetCrossProjectTaskWorktreeGitMetadataStore();
	resetLastLoadedOtherProjectTaskCardSnapshotCache();
	container = document.createElement("div");
	document.body.appendChild(container);
	const baseRoot = createRoot(container);
	root = {
		render: (children: ReactNode) => baseRoot.render(<TooltipProvider>{children}</TooltipProvider>),
		unmount: () => baseRoot.unmount(),
	};
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
		previousActEnvironment;
});

function renderBoard(host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue): void {
	act(() => root.render(<ViewingSystemHomePage host={host} currentProjectTaskCards={null} defaultAgentId={null} />));
}

function sectionColumnTestIdSuffixesInOrder(): string[] {
	return [
		...container.querySelectorAll<HTMLElement>('section[data-testid^="cross-project-task-switcher-section-"]'),
	].map((sectionColumn) => sectionColumn.dataset.testid?.replace("cross-project-task-switcher-section-", "") ?? "");
}

function sectionColumnScrollContainer(testIdSuffix: string): HTMLElement {
	const element = container.querySelector<HTMLElement>(
		`[data-testid="cross-project-task-switcher-section-column-scroll-container-${testIdSuffix}"]`,
	);
	if (!element) {
		throw new Error(`section column ${testIdSuffix} not rendered`);
	}
	return element;
}

function rowTaskIds(scope: ParentNode): string[] {
	return [...scope.querySelectorAll<HTMLElement>("[data-cross-project-task-switcher-task-id]")].map(
		(row) => row.dataset.crossProjectTaskSwitcherTaskId ?? "",
	);
}

describe("ViewingSystemHomePage", () => {
	it("单项目首页的慢批次保留加载状态，其他卡片先显示 Git 统计", async () => {
		let finish!: (result: { tasks: [] }) => void;
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		fetchMetadata
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finish = resolve;
				}),
			)
			.mockImplementationOnce(
				async (_scope: string, { tasks }: { tasks: { workspaceId: string; taskId: string }[] }) => ({
					tasks: tasks.map((task) => ({
						...task,
						availability: "available",
						taskWorkspaceMetadata: createRecentTaskWorktreeMetadataTestFixture(task.taskId, {
							changedFiles: 2,
							additions: 9,
							commitsAheadOfBaseRef: 3,
						}),
					})),
				}),
			);
		const entries = Array.from({ length: 13 }, (_, index) => makeEntry(`task-${index}`));
		const host = makeHost({
			projects: [makeProject("project-a", entries)],
			isBoardScopeAllProjectsSelected: false,
			focusedTaskInProject: null,
		});
		await act(async () =>
			root.render(<ViewingSystemHomePage host={host} currentProjectTaskCards={null} defaultAgentId={null} />),
		);
		const list = sectionColumnScrollContainer("remaining");
		expect(list.textContent).toContain("Git 加载中…");
		expect(list.textContent).toContain("2 files");
		expect(list.querySelector("svg.lucide-arrow-up")).not.toBeNull();
		await act(async () => finish({ tasks: [] }));
		expect(list.textContent).toContain("Git 暂不可用");
		expect(list.textContent).not.toContain("Git 加载中…");
	});

	it.each([
		["remaining", "Recent"],
		["prompt-cache-warm", "Cache warm · your turn"],
	])("%s 默认展开，收起成窄列且保留键盘焦点", (sectionName, title) => {
		renderBoard(makeHost());
		const toggle = container.querySelector<HTMLButtonElement>(`button[aria-label="Collapse ${title}"]`);
		expect(toggle).not.toBeNull();
		expect(rowTaskIds(sectionColumnScrollContainer(sectionName)).length).toBeGreaterThan(0);
		toggle?.focus();
		act(() => toggle?.click());
		expect(document.activeElement).toBe(toggle);
		expect(toggle?.getAttribute("aria-expanded")).toBe("false");
		expect(toggle?.closest("section")?.className).toContain("w-10");
		expect(rowTaskIds(sectionColumnScrollContainer(sectionName))).toEqual([]);
		act(() => toggle?.click());
		expect(document.activeElement).toBe(toggle);
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");
		expect(rowTaskIds(sectionColumnScrollContainer(sectionName)).length).toBeGreaterThan(0);
	});

	it("启动准备显示独立计数和等待状态，真实会话接管后去掉启动标签且不重复", () => {
		window.localStorage.setItem("kanban.crossProjectTaskSwitcher.runningSectionExpanded", "true");
		const progress = {
			submissionId: "00000000-0000-4000-8000-000000000001",
			workspaceId: "project-a",
			taskId: "start",
			taskIncarnationCreatedAtEpochMs: 123,
			cardPersisted: true,
			relationsCompleted: true,
			startRequested: true,
			startCompleted: false,
			phase: "starting_agent" as const,
			lastError: null,
			recoveryCondition: null,
			attemptsInCurrentRecoveryRound: 1,
			acceptedAtEpochMs: NOW_MS,
			updatedAtEpochMs: NOW_MS,
		};
		const onOpenTaskInProject = vi.fn();
		const onOpenBacklogTaskEditorInProject = vi.fn();
		const renderEntries = (phase: "starting_agent" | "waiting_for_evidence", live = false) => {
			const entries = [
				makeEntry("start", {
					createdAt: 123,
					columnId: live ? "in_progress" : "backlog",
					taskEditorCreationAgentStartupProgress: { ...progress, phase },
					...(live ? { turnOwner: "agent" as const, liveness: "live" as const } : {}),
				}),
				makeEntry("live", { turnOwner: "agent", liveness: "live" }),
			];
			renderBoard(
				makeHost({
					projects: [makeProject("project-a", entries)],
					onOpenTaskInProject,
					onOpenBacklogTaskEditorInProject,
				}),
			);
		};
		renderEntries("starting_agent");
		const running = container.querySelector<HTMLElement>(
			'[data-testid="cross-project-task-switcher-section-running"]',
		);
		expect(running?.textContent).toContain("1 运行中 · 1 正在启动");
		expect(
			running?.querySelector('[data-verification-anchor="task-editor-creation-agent-startup:start"]')?.textContent,
		).toBe("正在启动");
		renderEntries("waiting_for_evidence");
		expect(running?.textContent).toContain("正在核验启动结果");
		act(() =>
			running
				?.querySelector<HTMLButtonElement>(
					'[data-cross-project-task-switcher-task-id="start"] button[aria-label^="打开任务"]',
				)
				?.click(),
		);
		expect(onOpenTaskInProject).toHaveBeenCalledWith("project-a", "start", 123, "agent_startup_detail");
		expect(onOpenBacklogTaskEditorInProject).not.toHaveBeenCalled();
		renderEntries("starting_agent", true);
		expect(running?.textContent).toContain("2 运行中");
		expect(
			running?.querySelector('[data-verification-anchor="task-editor-creation-agent-startup:start"]'),
		).toBeNull();
		expect(running?.querySelectorAll('[data-cross-project-task-switcher-task-id="start"]')).toHaveLength(1);
	});

	it("Recent 空列表保留阶段筛选和显示更早入口", () => {
		renderBoard(makeHost({ projects: [makeProject("project-a", [])] }));
		expect(sectionColumnScrollContainer("remaining").textContent).toContain("No recent tasks match these filters.");
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(container, '[aria-label="Filter recent tasks by stage"]'),
		).not.toBeNull();
	});
	it("同一组分区横排成列，与 Focus View 同序：Pinned | Running | Cache warm · your turn | Recent", () => {
		renderBoard(makeHost());

		expect(sectionColumnTestIdSuffixesInOrder()).toEqual([
			"pinned",
			"running",
			"prompt-cache-warm",
			"remaining",
			"shelved",
		]);
		expect(rowTaskIds(sectionColumnScrollContainer("pinned"))).toEqual(["recent"]);
		expect(rowTaskIds(sectionColumnScrollContainer("prompt-cache-warm"))).toEqual(["warm"]);
		expect(rowTaskIds(sectionColumnScrollContainer("running"))).toEqual(["running"]);
		// 首行紧贴标题，不为悬浮动作组增加外边距。
		const firstRunningRow = sectionColumnScrollContainer("running").querySelector<HTMLElement>(
			"[data-cross-project-task-switcher-task-id]",
		);
		expect(firstRunningRow?.parentElement).toBe(sectionColumnScrollContainer("running"));
		expect(firstRunningRow?.className).not.toContain("first:mt-4");
	});

	it("没有置顶时 Pinned 列不渲染", () => {
		renderBoard(
			makeHost({
				projects: [makeProject("project-a", [makeEntry("recent")])],
			}),
		);

		expect(sectionColumnTestIdSuffixesInOrder()).toEqual(["running", "prompt-cache-warm", "remaining", "shelved"]);
	});

	it("Pinned 列全量显示、不折叠；Running 列不读左栏的收起偏好，始终列出行", () => {
		window.localStorage.setItem(LocalStorageKey.CrossProjectTaskSwitcherRunningSectionExpanded, "false");
		window.localStorage.setItem(LocalStorageKey.CrossProjectTaskSwitcherPinnedSectionCollapsed, "true");
		const pinnedTaskIds = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
		renderBoard(
			makeHost({
				projects: [
					makeProject("project-a", [
						makeEntry("running", { turnOwner: "agent", liveness: "live", lastOutputAt: NOW_MS - 1_000 }),
						...pinnedTaskIds.map((taskId, index) => makeEntry(taskId, { pinnedToTaskPinboardAt: index + 1 })),
					]),
				],
			}),
		);

		expect(rowTaskIds(sectionColumnScrollContainer("pinned"))).toHaveLength(pinnedTaskIds.length);
		expect(sectionColumnScrollContainer("pinned").textContent).not.toContain("more");
		expect(
			container.querySelector('[data-testid="cross-project-task-switcher-section-pinned"] button[aria-expanded]'),
		).toBeNull();
		expect(rowTaskIds(sectionColumnScrollContainer("running"))).toEqual(["running"]);
		expect(
			container.querySelector('[data-testid="cross-project-task-switcher-section-running"] button[aria-expanded]'),
		).toBeNull();
	});

	it("点行走宿主的跨项目打开；backlog 行原地打开编辑对话框", () => {
		const host = makeHost();
		renderBoard(host);
		act(() =>
			[...container.querySelectorAll<HTMLButtonElement>('[aria-label="Filter recent tasks by stage"] button')]
				.find((button) => button.textContent === "All")
				?.click(),
		);

		act(() =>
			sectionColumnScrollContainer("remaining")
				.querySelector<HTMLButtonElement>(
					'[data-cross-project-task-switcher-task-id="recent"] button:not([aria-expanded])',
				)
				?.click(),
		);
		expect(host.onOpenTaskInProject).toHaveBeenCalledWith("project-b", "recent");

		act(() =>
			sectionColumnScrollContainer("remaining")
				.querySelector<HTMLButtonElement>(
					'[data-cross-project-task-switcher-task-id="backlog-task"] button:not([aria-expanded])',
				)
				?.click(),
		);
		expect(host.onOpenBacklogTaskEditorInProject).toHaveBeenCalledWith(
			"project-b",
			"backlog-task",
			NOW_MS - 60 * 60_000,
		);
		expect(host.onOpenTaskInProject).toHaveBeenCalledTimes(1);
	});

	it("来源部分选中时标示筛选后的待审数，避免沿用项目总计", () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemCreationFilter, "manual,task_agent");
		renderBoard(
			makeHost({
				projects: [
					makeProject("project-a", [], {
						taskCounts: { backlog: 0, in_progress: 0, review: 3, validation: 0, trash: 0 },
					}),
				],
			}),
		);
		expect(
			container.querySelector('[data-testid="board-scope-all-projects-home-page-summary"]')?.textContent,
		).toContain("0 awaiting you (filtered)");
	});

	it("页头：不重复渲染 h1 项目名，摘要与筛选/新任务 同处一个工具栏，新任务 走 Board Scope 建卡", () => {
		const host = makeHost();
		renderBoard(host);

		expect(container.querySelector("h1")).toBeNull();
		const header = container.querySelector("header")!;
		expect(header.querySelector('[data-testid="board-scope-all-projects-home-page-summary"]')?.textContent).toBe(
			"2 projects · 1 live · 2 awaiting you",
		);
		expect(
			header
				.querySelector('[data-testid="viewing-system-project-device-filter"]')
				?.nextElementSibling?.getAttribute("data-testid"),
		).toBe("viewing-system-creation-filter");
		expect(header.querySelector('[data-testid="viewing-system-view-controls"]')).not.toBeNull();
		act(() =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				container,
				'button[aria-label="新任务"]',
			)?.click(),
		);
		expect(host.onRequestCreateTaskInBoardScope).toHaveBeenCalledTimes(1);
	});

	it("移动端放不下多列：回落竖排的切换面板，不渲染冗余页头层且不重复 新任务", () => {
		isMobileViewportForTest.value = true;
		renderBoard(makeHost());

		expect(sectionColumnTestIdSuffixesInOrder()).toEqual([
			"pinned",
			"running",
			"prompt-cache-warm",
			"remaining",
			"shelved",
		]);
		expect(container.querySelector("header")).toBeNull();
		expect(container.querySelector("h1")).toBeNull();
		expect(container.querySelector('[data-testid="board-scope-all-projects-home-page-summary"]')).toBeNull();
		expect(
			container.querySelector('[data-testid="cross-project-recently-active-task-switcher-panel"]'),
		).not.toBeNull();
		expect(
			container.querySelector(
				'[data-testid="board-scope-all-projects-home-page-cross-project-task-switcher-section-columns-board"]',
			),
		).toBeNull();
		expect(container.querySelectorAll('button[aria-label="新任务"]')).toHaveLength(1);
	});

	it("各列滚动位置互不影响，卸载（进 Focus View）再挂载（Back）后还原", () => {
		renderBoard(makeHost());
		const recentColumnScrollContainer = sectionColumnScrollContainer("remaining");
		recentColumnScrollContainer.scrollTop = 140;
		act(() => recentColumnScrollContainer.dispatchEvent(new Event("scroll")));
		const runningColumnScrollContainer = sectionColumnScrollContainer("running");
		runningColumnScrollContainer.scrollTop = 30;
		act(() => runningColumnScrollContainer.dispatchEvent(new Event("scroll")));

		act(() => root.render(<div />));
		renderBoard(makeHost());

		expect(sectionColumnScrollContainer("remaining").scrollTop).toBe(140);
		expect(sectionColumnScrollContainer("running").scrollTop).toBe(30);
		expect(sectionColumnScrollContainer("prompt-cache-warm").scrollTop).toBe(0);
	});

	it("置顶清空（Pinned 列消失）再出现置顶时，Pinned 列还原记住的滚动位置", () => {
		const makeHostWithPinnedEntryPresence = (hasPinnedEntry: boolean) =>
			makeHost({
				projects: [
					makeProject("project-b", [
						makeEntry("recent", hasPinnedEntry ? { pinnedToTaskPinboardAt: 1 } : {}),
						makeEntry("backlog-task", { columnId: "backlog" }),
					]),
				],
			});
		renderBoard(makeHostWithPinnedEntryPresence(true));
		const pinnedColumnScrollContainer = sectionColumnScrollContainer("pinned");
		pinnedColumnScrollContainer.scrollTop = 90;
		act(() => pinnedColumnScrollContainer.dispatchEvent(new Event("scroll")));

		renderBoard(makeHostWithPinnedEntryPresence(false));
		expect(sectionColumnTestIdSuffixesInOrder()).not.toContain("pinned");

		renderBoard(makeHostWithPinnedEntryPresence(true));
		expect(sectionColumnScrollContainer("pinned").scrollTop).toBe(90);
	});

	it("列里 hover 展开卡上弹出的原始 prompt 弹窗（portal 挂在 body 下、不在列 DOM 里）：在弹窗里按下不收起这一行；真正在列外按下照旧收起", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			act(() =>
				root.render(
					<ViewingSystemHomePage
						host={makeHost()}
						currentProjectTaskCards={{
							currentProjectDisplayedBoard: {
								columns: [
									{
										id: "review",
										title: "Review",
										cards: [
											{
												id: "warm",
												title: "Warm task from the in-browser board",
												prompt: "Original prompt of the warm task",
												startInPlanMode: false,
												baseRef: "main",
												createdAt: NOW_MS - 60 * 60_000,
												updatedAt: NOW_MS - 60 * 60_000,
											},
										],
									},
								],
							},
							currentProjectTaskSessions: {},
							currentProjectTaskCardActionHandlers: {},
							currentProjectWorkspacePath: "/repos/project-a",
						}}
						defaultAgentId={null}
					/>,
				),
			);
			const queryWarmRow = () =>
				sectionColumnScrollContainer("prompt-cache-warm").querySelector<HTMLElement>(
					'[data-cross-project-task-switcher-task-id="warm"]',
				);
			const warmRowInPlaceExpansionState = () =>
				queryWarmRow()?.dataset.crossProjectTaskSwitcherRowInPlaceExpansionState;
			// hook 只认坐标真的变了的 pointermove；再等过 hover 意图的延时。
			await act(async () =>
				(queryWarmRow()?.querySelector("button") ?? queryWarmRow())?.dispatchEvent(
					new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: 137 }),
				),
			);
			await act(async () => {
				vi.advanceTimersByTime(400);
			});
			expect(warmRowInPlaceExpansionState()).toBe("expanded_in_place_by_hover");

			await act(async () =>
				queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
					queryWarmRow(),
					'[aria-label="View original prompt"]',
				)?.click(),
			);
			const originalPromptDialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
			expect(originalPromptDialog?.textContent).toContain("Original prompt of the warm task");
			expect(container.contains(originalPromptDialog)).toBe(false);

			const copyButton = [...(originalPromptDialog?.querySelectorAll("button") ?? [])].find(
				(button) => button.textContent?.trim() === "Copy prompt",
			);
			await act(async () => {
				copyButton?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
			});
			expect(warmRowInPlaceExpansionState()).toBe("expanded_in_place_by_hover");
			expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

			await act(async () => {
				document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
			});
			expect(warmRowInPlaceExpansionState()).toBe("compact_row");
		} finally {
			vi.useRealTimers();
		}
	});

	it("其他设备上的任务行用虚线外框，本机的行保持常态", async () => {
		const host = makeHost({
			projects: [
				makeProject("cline-kanban", [makeEntry("local1")], {
					gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
				}),
				makeProject("m2m2m2m2m2m2~cline-kanban", [makeEntry("peer1")], {
					gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
					owningPeerKanbanInstance: {
						persistentKanbanInstanceId: "m2m2m2m2m2m2",
						displayName: "M2",
						reachabilityStatus: "reachable",
						lastSuccessfulReadAtEpochMs: 1,
					},
				}),
			],
			currentProjectId: "cline-kanban",
		});
		await act(async () =>
			root.render(
				<KanbanInstanceDeviceLabelProvider projects={host.projects}>
					<ViewingSystemHomePage host={host} currentProjectTaskCards={null} defaultAgentId={null} />
				</KanbanInstanceDeviceLabelProvider>,
			),
		);
		const compactRowOf = (taskId: string) =>
			container
				.querySelector(`[data-cross-project-task-switcher-task-id="${taskId}"]`)
				?.querySelector<HTMLElement>("[data-cross-project-task-switcher-compact-row-placeholder]");
		expect(compactRowOf("peer1")?.dataset.taskCardOwningKanbanInstance).toBe("peer");
		expect(compactRowOf("peer1")?.className).toContain("outline-dashed");
		expect(compactRowOf("local1")?.dataset.taskCardOwningKanbanInstance).toBeUndefined();
		expect(compactRowOf("local1")?.className).toContain("ring-1");
	});

	it("首页顶栏运行数与 Stage 列头使用统一口径：纳入 Validation 运行任务并标注安静与中断分解", () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingModeAllProjects, "task_stage_grouping");
		const host = makeHost({
			projects: [
				makeProject("project-a", [
					makeEntry("active-in-progress", {
						columnId: "in_progress",
						turnOwner: "agent",
						liveness: "live",
						lastConversationProgressObservation: {
							observedAtMs: NOW_MS - 30_000,
							evidenceKind: "agent_lifecycle_hook_event",
						},
					}),
					makeEntry("quiet-in-validation", {
						columnId: "validation",
						turnOwner: "agent",
						liveness: "live",
						agentProcessStartedAt: NOW_MS - 30 * 60_000,
						lastConversationProgressObservation: {
							observedAtMs: NOW_MS - 20 * 60_000,
							evidenceKind: "agent_lifecycle_hook_event",
						},
					}),
					makeEntry("interrupted-in-progress", {
						columnId: "in_progress",
						turnOwner: "user",
						liveness: "interrupted",
						userTurnKind: "interrupted",
					}),
				]),
			],
		});
		// 与静默起点使用同一时刻，避免前序用例耗时跨过 0.1 分钟的舍入边界。
		const clock = vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
		try {
			renderBoard(host);
		} finally {
			clock.mockRestore();
		}
		expect(container.textContent).toContain("2 live");
		const inProgressColumn = container.querySelector<HTMLElement>(
			'[data-testid="cross-project-task-switcher-section-in-progress"]',
		);
		expect(inProgressColumn?.querySelector('[data-stage-section-running-count="1"]')).not.toBeNull();
		expect(inProgressColumn?.querySelector('[data-stage-section-interrupted-count="1"]')).not.toBeNull();
		expect(inProgressColumn?.querySelector("[data-task-card-interrupted-notice]")?.getAttribute("aria-label")).toBe(
			"工作中途被打断",
		);
		const validationColumn = container.querySelector<HTMLElement>(
			'[data-testid="cross-project-task-switcher-section-validation"]',
		);
		expect(validationColumn?.querySelector('[data-stage-section-running-count="1"]')).not.toBeNull();
		expect(validationColumn?.querySelector("[data-task-card-running-quiet-notice]")?.getAttribute("aria-label")).toBe(
			"静默 20.0m",
		);
	});

	it("按需读取本轮详情，精确原因同步至置顶副本，不把原文写入卡片或激活任务", async () => {
		const entry = { ...interruptedEntry(), pinnedToTaskPinboardAt: NOW_MS };
		const host = makeHost({ projects: [makeProject("another-project", [entry])] });
		renderBoard(host);
		const notices = container.querySelectorAll<HTMLButtonElement>("[data-task-card-interrupted-notice]");
		expect(notices).toHaveLength(2);
		const firstNotice = notices.item(0);
		expect(firstNotice.textContent).toBe(interruption.label);
		expect(fetchDetails).not.toHaveBeenCalled();
		await act(async () => firstNotice.focus());
		expect(fetchDetails).toHaveBeenCalledTimes(1);
		expect(fetchDetails).toHaveBeenCalledWith(
			"another-project",
			{
				taskId: "failed",
				createdAt: entry.createdAt,
				conversationSessionId: "new-main",
				runtimeSessionIncarnationId: "proc-1",
				turnSequence: 3,
				observedAtMs: interruption.observedAtMs,
			},
			expect.any(AbortSignal),
		);
		const panel = document.body.querySelector("[data-task-card-interruption-panel]");
		expect(panel?.textContent).toContain(interruptionDetails.explanation);
		expect(panel?.textContent).toContain("Claude");
		expect(panel?.textContent).toContain("退出码 1");
		expect(panel?.textContent).toContain("已截断");
		expect(panel?.querySelector("pre")?.textContent).toBe(interruptionDetails.raw);
		expect(panel?.querySelector("host")).toBeNull();
		expect(container.textContent).not.toContain("timeout");
		expect([...notices].map((button) => button.textContent)).toEqual(["连接超时", "连接超时"]);
		act(() => firstNotice.click());
		expect(host.onOpenTaskInProject).not.toHaveBeenCalled();
		expect(fetchDetails).toHaveBeenCalledTimes(1);
	});

	it("快速划过不读取原文，同时悬停的同轮副本只读取一次，关闭最后一个浮层才释放", async () => {
		vi.useFakeTimers();
		try {
			const entry = { ...interruptedEntry(), pinnedToTaskPinboardAt: NOW_MS };
			renderBoard(makeHost({ projects: [makeProject("project-a", [entry])] }));
			const notices = container.querySelectorAll<HTMLButtonElement>("[data-task-card-interrupted-notice]");
			const pointer = (index: number, event: "pointerover" | "pointerout") => {
				act(() => {
					notices.item(index).dispatchEvent(new Event(event, { bubbles: true }));
				});
			};
			const advance = (ms: number) =>
				act(async () => {
					await vi.advanceTimersByTimeAsync(ms);
				});
			pointer(0, "pointerover");
			pointer(0, "pointerout");
			await advance(250);
			expect(fetchDetails).not.toHaveBeenCalled();
			pointer(0, "pointerover");
			await advance(155);
			pointer(0, "pointerout");
			pointer(1, "pointerover");
			await advance(155);
			expect(document.body.querySelectorAll("[data-task-card-interruption-panel]")).toHaveLength(2);
			expect(fetchDetails).toHaveBeenCalledTimes(1);
			const signal: AbortSignal = fetchDetails.mock.calls[0]![2];
			await advance(100);
			expect(signal.aborted).toBe(false);
			pointer(1, "pointerout");
			await advance(250);
			expect(signal.aborted).toBe(true);
			expect(document.body.querySelector("[data-task-card-interruption-panel]")).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("换轮终止读取，迟到的原文和标签不进入新一轮；缺失原文时说明原因", async () => {
		let resolveOld!: (result: RuntimeTaskInterruptionDetails) => void;
		fetchDetails.mockReturnValueOnce(
			new Promise<RuntimeTaskInterruptionDetails>((resolve) => {
				resolveOld = resolve;
			}),
		);
		const renderTurn = (turnSequence: number) =>
			renderBoard(makeHost({ projects: [makeProject("project-a", [interruptedEntry({ turnSequence })])] }));
		const trigger = () => container.querySelector<HTMLButtonElement>("[data-task-card-interrupted-notice]")!;
		renderTurn(3);
		await act(async () => trigger().click());
		const signal: AbortSignal = fetchDetails.mock.calls[0]![2];
		renderTurn(4);
		expect(signal.aborted).toBe(true);
		await act(async () => resolveOld(interruptionDetails));
		expect(document.body.querySelector("[data-task-card-interruption-panel]")).toBeNull();
		expect(trigger().textContent).toBe(interruption.label);
		fetchDetails.mockResolvedValueOnce({
			...interruptionDetails,
			raw: null,
			source: "进程退出告警",
			unavailableReason: "同次原文已过期",
		});
		await act(async () => trigger().click());
		expect(document.body.textContent).toContain("同次原文已过期");
		expect(document.body.textContent).toContain("来源 进程退出告警");
		expect(document.body.textContent).not.toContain("timeout");
		expect(document.body.textContent).not.toContain("复制原文");
	});

	it.each([
		["reachable", true, null],
		["reachable", false, "所属设备未声明支持"],
		["unreachable", false, "所属设备暂时不可达"],
		["unreachable", true, "所属设备暂时不可达"],
		["access_denied", true, "所属设备拒绝访问"],
	] as const)(
		"所属设备 %s 且读取能力为 %s 时，查询与降级均只看所属项目",
		async (reachabilityStatus, supported, reason) => {
			const id = "m2m2m2m2m2m2~remote";
			const host = makeHost({
				projects: [
					makeProject(id, [interruptedEntry()], {
						owningPeerKanbanInstance: {
							persistentKanbanInstanceId: "m2m2m2m2m2m2",
							displayName: "M2",
							reachabilityStatus,
							lastSuccessfulReadAtEpochMs: NOW_MS,
							supportsTaskInterruptionDetails: supported || undefined,
						},
					}),
				],
			});
			act(() =>
				root.render(
					<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider value={host}>
						<ViewingSystemHomePage host={host} currentProjectTaskCards={null} defaultAgentId={null} />
					</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>,
				),
			);
			await act(async () =>
				container.querySelector<HTMLButtonElement>("[data-task-card-interrupted-notice]")!.click(),
			);
			if (reason === null) {
				expect(fetchDetails.mock.calls[0]?.[0]).toBe(id);
				expect(document.body.textContent).toContain("timeout");
			} else {
				expect(fetchDetails).not.toHaveBeenCalled();
				expect(document.body.textContent).toContain(reason);
			}
		},
	);

	it("另一副本可重试已失败的请求，离开未固定详情后关闭并释放原文", async () => {
		vi.useFakeTimers();
		try {
			const entry = { ...interruptedEntry(), pinnedToTaskPinboardAt: NOW_MS };
			renderBoard(makeHost({ projects: [makeProject("project-a", [entry])] }));
			const notices = container.querySelectorAll<HTMLButtonElement>("[data-task-card-interrupted-notice]");
			fetchDetails.mockRejectedValueOnce(new Error("retryable"));
			await act(async () => notices.item(0).focus());
			expect(document.body.textContent).toContain("无法读取本轮详情");
			await act(async () => notices.item(1).focus());
			expect(fetchDetails).toHaveBeenCalledTimes(2);
			expect(document.body.textContent).toContain("timeout");
			const panels = document.body.querySelectorAll<HTMLElement>("[data-task-card-interruption-panel]");
			const panel = panels.item(panels.length - 1);
			act(() => panel.querySelector<HTMLButtonElement>("button")?.focus());
			act(() => panel.querySelector<HTMLButtonElement>("button")?.blur());
			await act(async () => {
				await vi.advanceTimersByTimeAsync(300);
			});
			expect(document.body.textContent).not.toContain("timeout");
		} finally {
			vi.useRealTimers();
		}
	});

	it("已交棒的资源回收异常不进入中断分组；无错误原文时不额外报错", async () => {
		const entry = {
			...interruptedEntry({ kind: "reclamation_failed", label: "回收异常" }),
			userTurnKind: "review" as const,
		};
		renderBoard(makeHost({ projects: [makeProject("project-a", [entry])] }));
		expect(container.querySelector("[data-task-card-interrupted-notice]")).toBeNull();
		const button = container.querySelector<HTMLButtonElement>("[data-task-card-reclamation-failed-notice]")!;
		expect(button.textContent).toBe("回收异常");
		fetchDetails.mockResolvedValueOnce({
			...interruptionDetails,
			label: "回收异常",
			explanation: "后代进程仍存活",
			raw: null,
		});
		await act(async () => button.click());
		expect(document.body.textContent).toContain("后代进程仍存活");
		expect(document.body.textContent).not.toContain("未找到可核实");
	});

	it("已回收仅作中性提示，读取失败不暴露错误响应或覆盖摘要", async () => {
		const idle = interruptedEntry({ kind: "idle_reclaimed", label: "空闲回收", exitCode: 143 });
		renderBoard(makeHost({ projects: [makeProject("project-a", [idle])] }));
		expect(container.querySelector("[data-task-card-interrupted-notice]")).toBeNull();
		const button = container.querySelector<HTMLButtonElement>("[data-task-card-idle-reclaimed-notice]")!;
		expect(button.textContent).toBe("空闲回收");
		expect(button.classList.contains("text-status-red")).toBe(false);
		fetchDetails.mockRejectedValueOnce(new Error("private-message"));
		await act(async () => button.click());
		expect(document.body.textContent).toContain("无法读取本轮详情");
		expect(document.body.textContent).not.toContain("private-message");
		expect(button.textContent).toBe("空闲回收");
	});

	it("因错误停下的卡片写明原因：触限单独说明，其余带错误类型", async () => {
		const failedEntry = (taskId: string, agentTurnFailureType?: string) =>
			makeEntry(taskId, {
				columnId: "in_progress",
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "error",
				agentTurnFailureType,
			});
		renderBoard(
			makeHost({
				projects: [
					makeProject("project-a", [
						failedEntry("limited", "rate_limit"),
						failedEntry("server", "server_error"),
						failedEntry("unknown-reason"),
					]),
				],
			}),
		);
		const notice = (taskId: string) =>
			container.querySelector(
				`[data-cross-project-task-switcher-task-id="${taskId}"] [data-task-card-interrupted-notice]`,
			);
		expect(notice("limited")?.textContent).toBe("触限");
		expect(notice("limited")?.getAttribute("title")).toContain("已达到使用上限");
		expect(notice("server")?.getAttribute("aria-label")).toBe("执行出错中断（server_error）");
		expect(notice("server")?.textContent).toBe("服务端错误");
		expect(notice("unknown-reason")?.getAttribute("aria-label")).toBe("执行出错中断");
		await act(async () => notice("unknown-reason")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
		expect(document.body.textContent).toContain("无法核实原文");
		expect(fetchDetails).not.toHaveBeenCalled();
	});
});
