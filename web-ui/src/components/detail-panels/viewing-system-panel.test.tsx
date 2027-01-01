import { createDefaultRuntimeIdleContextCompactionConfig } from "@runtime-contract";
import type { ViewingSystemSectionId } from "@runtime-viewing-system-task-section-grouping";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopSidebarVisibilityButton } from "@/components/desktop-sidebar-visibility-button";
import type { CrossProjectRecentlyActiveTaskSwitcherHostContextValue } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import type { CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-expanded-task-card";
import { CrossProjectTaskSwitcherRowPromptCacheWarmthPill } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-prompt-cache-warmth-pill";
import { ViewingSystemPanel as ProductionViewingSystemPanel } from "@/components/detail-panels/viewing-system-panel";
import { IdleCompactionConfigContext } from "@/components/task-card-context-usage-pill";
import { TooltipProvider } from "@/components/ui/tooltip";
import { VIEWING_SYSTEM_SECTION_PRESENTATION } from "@/data/viewing-system-section-presentation";
import type { SelectedBoardOrSingleProjectScope } from "@/hooks/use-selected-board-or-single-project-scope";
import type { UseStageHeaderPinLayoutOptions } from "@/hooks/use-stage-header-pin-layout";
import {
	resetLastLoadedOtherProjectTaskCardSnapshotCache,
	useTaskCardSnapshotOfOtherProjectForCrossProjectTaskSwitcherRowExpansion,
} from "@/hooks/use-task-card-snapshot-of-other-project-for-cross-project-task-switcher-row-expansion";
import {
	collectUnreadHandoffEntryKeysFromNotificationLog,
	collectViewingSystemEntriesInProjects,
	useViewingSystemModel,
} from "@/hooks/use-viewing-system-model";
import type {
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeProjectSummary,
	RuntimeTaskWorkspaceMetadata,
} from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { resetCrossProjectTaskSwitcherPanelViewContinuity } from "@/stores/cross-project-task-switcher-panel-view-continuity-store";
import { resetCrossProjectTaskWorktreeGitMetadataStore } from "@/stores/cross-project-task-worktree-git-metadata-store";
import { clearAllTaskCardActionCommandsInFlight } from "@/stores/task-card-action-commands-in-flight-store";
import { replaceWorkspaceMetadata, resetWorkspaceMetadataStore } from "@/stores/workspace-metadata-store";
import type { BoardColumnId } from "@/types";
import { queryTaskCardElementIncludingPortalledActionToolbars } from "../../../tests/task-card-action-toolbar-dom-test-queries";

// 测试 wrapper：与 App 一样由真实模型给出分区，范围取宿主的 isBoardScopeAllProjectsSelected。
function ViewingSystemPanel(props: ComponentProps<typeof ProductionViewingSystemPanel>) {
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
	return <ProductionViewingSystemPanel {...props} host={{ ...props.host, viewingSystemModel }} />;
}

// 统一任务视图竖排面板（docs/viewing-system-scope-grouping-and-activity-window.md）的渲染契约：Focus View 左栏、手机首页
// 与跨项目打开的过渡外壳共用。前半部分是从旧跨项目切换面板迁来的行为（默认 Action 分组），文件末尾的 describe.each
// 对 Action / Stage 两种分组逐条校验共用契约，并覆盖单项目范围（同源组）。Action 分组各分区语义见
// docs/context-cross-project-recently-active-task-switcher.md。

const setTaskPinboardPinStateOfTaskCardInWorkspace = vi.hoisted(() => vi.fn());
const readTaskCardWithBoardColumnInWorkspace = vi.hoisted(() => vi.fn());
const fetchTaskWorkspaceInfoForWorkspace = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/workspace-state-query", () => ({ fetchTaskWorkspaceInfoForWorkspace }));
const moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/task-card-action-query", () => ({
	setTaskPinboardPinStateOfTaskCardInWorkspace,
	readTaskCardWithBoardColumnInWorkspace,
	moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace,
}));
const fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/cross-project-recently-active-task-switcher-query", () => ({
	fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon,
}));
const fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/cross-project-task-worktree-git-metadata-query", () => ({
	fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries,
}));

const stickyLayout = vi.hoisted(() => ({ edge: "hidden" as "hidden" | "pinTop" | "pinBottom" }));
vi.mock("@/hooks/use-stage-header-pin-layout", () => ({
	useStageHeaderPinLayout: ({ focusedColumnId, fixedTopGroupIds = [] }: UseStageHeaderPinLayoutOptions) => ({
		focusedCardRailEdge: stickyLayout.edge,
		topPinnedColumnIds: [...fixedTopGroupIds, ...(stickyLayout.edge === "pinTop" ? [focusedColumnId] : [])],
		bottomPinnedColumnIds: stickyLayout.edge === "pinBottom" ? [focusedColumnId] : [],
		compactGroupIds: fixedTopGroupIds,
		columnCount: 3,
		focusedCardContentMaximumHeight: 200,
	}),
}));

function makeTaskWorkspaceMetadata(
	taskId: string,
	counts: { ahead: number; behind: number; changedFiles: number; additions: number; deletions: number },
): RuntimeTaskWorkspaceMetadata {
	return {
		taskId,
		path: `/worktrees/${taskId}`,
		exists: true,
		baseRef: "main",
		baseCommit: null,
		commitsAheadOfBaseRef: counts.ahead,
		commitsBehindBaseRef: counts.behind,
		workspaceGitStatus: {
			baseRef: "main",
			commitsAheadOfBaseRef: counts.ahead,
			commitsBehindBaseRef: counts.behind,
			taskCommitsIntegratedIntoBaseRef: 0,
			taskCommitIntegrationTrackingStatus: "complete",
			observationSource: "live_worktree",
			observedAt: 1,
		},
		branch: null,
		isDetached: true,
		headCommit: "abc",
		changedFiles: counts.changedFiles,
		additions: counts.additions,
		deletions: counts.deletions,
		stateVersion: 1,
	};
}

const NOW_MS = Date.now();
const DAY_MS = 24 * 60 * 60_000;
const EXTENDED_ACTIVITY_HORIZON_MS = 30 * DAY_MS;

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

function makeProject(id: string, entries: RuntimeCrossProjectTaskSwitcherEntry[]): RuntimeProjectSummary {
	return {
		id,
		path: `/repos/${id}`,
		name: id,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: entries,
	};
}

function makeHost(
	overrides: Partial<CrossProjectRecentlyActiveTaskSwitcherHostContextValue> = {},
): CrossProjectRecentlyActiveTaskSwitcherHostContextValue {
	return {
		projects: [
			makeProject("project-a", [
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
			]),
			makeProject("project-b", [
				makeEntry("recent", { pinnedToTaskPinboardAt: 1, taskPinboardPinReason: "keep an eye" }),
			]),
		],
		notificationLogByWorkspaceId: {},
		currentProjectId: "project-a",
		isBoardScopeAllProjectsSelected: true,
		focusedTaskInProject: { workspaceId: "project-a", taskId: "warm" },
		onOpenTaskInProject: vi.fn(),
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
	window.localStorage.clear();
	window.sessionStorage.clear();
	// 分组模式是独立状态：默认从 Action 分组开始，Stage 分组的用例自己切。
	window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "action_grouping");
	resetCrossProjectTaskSwitcherPanelViewContinuity();
	stickyLayout.edge = "hidden";
	setTaskPinboardPinStateOfTaskCardInWorkspace.mockReset();
	setTaskPinboardPinStateOfTaskCardInWorkspace.mockResolvedValue({ boardWasSaved: true });
	readTaskCardWithBoardColumnInWorkspace.mockReset();
	fetchTaskWorkspaceInfoForWorkspace.mockReset();
	fetchTaskWorkspaceInfoForWorkspace.mockResolvedValue({ path: "/Users/test/.cline/worktrees/recent/project-b" });
	moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace.mockReset();
	clearAllTaskCardActionCommandsInFlight();
	fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon.mockReset();
	fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon.mockResolvedValue({
		activityHorizonMs: EXTENDED_ACTIVITY_HORIZON_MS,
		projects: [],
	});
	fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockReset();
	fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockResolvedValue({ tasks: [] });
	resetCrossProjectTaskWorktreeGitMetadataStore();
	resetWorkspaceMetadataStore();
	resetLastLoadedOtherProjectTaskCardSnapshotCache();
	container = document.createElement("div");
	document.body.appendChild(container);
	// 与真实应用一致：卡片复制按钮的 ID tooltip 在键盘聚焦时也必须可用。
	const baseRoot = createRoot(container);
	root = {
		render: (children: ReactNode) => baseRoot.render(<TooltipProvider>{children}</TooltipProvider>),
		unmount: () => baseRoot.unmount(),
	};
});

afterEach(() => {
	act(() => root.unmount());
	vi.useRealTimers();
	container.remove();
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
		previousActEnvironment;
});

function section(name: string): HTMLElement {
	const element = container.querySelector<HTMLElement>(`[data-testid="cross-project-task-switcher-section-${name}"]`);
	if (!element) {
		throw new Error(`section ${name} not rendered`);
	}
	return element;
}

function recentFilterPanel(): HTMLElement {
	if (!queryTaskCardElementIncludingPortalledActionToolbars(document, '[role="dialog"][aria-label="Recent 筛选"]'))
		act(() =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				section("remaining"),
				'button[aria-label^="Recent 筛选"]',
			)!.click(),
		);
	return queryTaskCardElementIncludingPortalledActionToolbars<HTMLElement>(
		document,
		'[role="dialog"][aria-label="Recent 筛选"]',
	)!;
}

function rowInPlaceExpansionState(row: HTMLElement | null | undefined): string | undefined {
	return row?.dataset.crossProjectTaskSwitcherRowInPlaceExpansionState;
}

// hook 只认坐标真的变了的 pointermove（同坐标 = 布局 / 滚动把别的行换到了静止的光标下）：每次真实移动换一个坐标。
let lastDispatchedPointerClientY = 100;
function dispatchPointerMoveAtFreshCoordinates(target: Element | null | undefined): void {
	lastDispatchedPointerClientY += 7;
	target?.dispatchEvent(
		new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: lastDispatchedPointerClientY }),
	);
}
function dispatchPointerMoveAtLastCoordinates(target: Element | null | undefined): void {
	target?.dispatchEvent(
		new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: lastDispatchedPointerClientY }),
	);
}

// 指针在一行上真实移动，再等过 hover 意图的延时。展开后的行没有精简行按钮，事件派发到卡片里的第一个按钮或行本身。
async function hoverRowUntilExpandedInPlace(row: HTMLElement | null | undefined): Promise<void> {
	await act(async () => dispatchPointerMoveAtFreshCoordinates(row?.querySelector("button") ?? row));
	await act(async () => {
		vi.advanceTimersByTime(400);
	});
}

// 指针从一行挪到另一行（不离开面板）：React 的 onPointerLeave / onPointerEnter 由 pointerout + relatedTarget 合成。
async function movePointerFromRowToRow(
	fromRow: HTMLElement | null | undefined,
	toRow: HTMLElement | null | undefined,
): Promise<void> {
	const toRowPointerTarget = toRow?.querySelector("button") ?? toRow;
	await act(async () => {
		(fromRow?.querySelector("button") ?? fromRow)?.dispatchEvent(
			new MouseEvent("pointerout", { bubbles: true, relatedTarget: toRowPointerTarget ?? null }),
		);
		dispatchPointerMoveAtFreshCoordinates(toRowPointerTarget);
	});
}

const IN_LIST_EXPANSION_TOGGLE_SELECTOR =
	'[data-testid="cross-project-task-switcher-full-task-card-in-list-expansion-toggle-button"]';

// jsdom 没有可测量的滚动视口；位置与裁切由隔离浏览器覆盖，这里验证键盘接力。
vi.mock("@floating-ui/dom", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	computePosition: async () => ({ x: 0, y: 0, placement: "top-end", middlewareData: {} }),
}));

function queryInListExpansionToggle(scope: ParentNode | null | undefined): HTMLButtonElement | null {
	return queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
		scope,
		IN_LIST_EXPANSION_TOGGLE_SELECTOR,
	);
}

// 指针移出一行、也移出面板（relatedTarget 是 body）。
async function movePointerOutOfRow(row: HTMLElement | null | undefined): Promise<void> {
	await act(async () => {
		(row?.querySelector("button") ?? row)?.dispatchEvent(
			new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }),
		);
	});
}

// 点卡体上非按钮的位置（标题）：走卡壳自己的 onClick。
function clickTaskCardBodyTitle(scope: ParentNode | null | undefined): void {
	const title = scope?.querySelector<HTMLElement>("[data-task-card-title]");
	if (!title) {
		throw new Error("task card body title not rendered");
	}
	title.click();
}

function makeOtherProjectTaskCardSnapshot(
	taskId: string,
	boardColumnIdContainingTaskCard: "backlog" | "in_progress" | "review" | "validation" | "trash",
	createdAt = NOW_MS - 60 * 60_000,
) {
	return {
		taskCardLookupOutcome: "task_card_found_on_workspace_board",
		taskCardSnapshot: {
			taskCard: {
				id: taskId,
				title: `Card title ${taskId}`,
				prompt: `Prompt ${taskId}`,
				startInPlanMode: false,
				baseRef: "main",
				createdAt,
				updatedAt: createdAt,
			},
			boardColumnIdContainingTaskCard,
			taskSessionSummaryLiveInRuntimeProcessMemory: null,
			taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
		},
	};
}

// jsdom 没有 PointerEvent：用同名 MouseEvent 补上 pointerType（React 的合成事件从原生事件上读它）。
function dispatchTouchPointerEvent(target: Element | null | undefined, type: "pointerdown" | "pointerup"): void {
	const touchPointerEvent = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
	Object.defineProperty(touchPointerEvent, "pointerType", { value: "touch" });
	target?.dispatchEvent(touchPointerEvent);
}

// 触屏没有 hover：手指按住精简行等过长按延时原地展开，再抬手（这里不派发 click，抬手后的 click 由用例自己决定）。
async function longPressRowByTouchUntilExpandedInPlace(rowMainButton: HTMLElement | null | undefined): Promise<void> {
	await act(async () => {
		dispatchTouchPointerEvent(rowMainButton, "pointerdown");
	});
	await act(async () => {
		vi.advanceTimersByTime(600);
	});
	await act(async () => {
		dispatchTouchPointerEvent(rowMainButton, "pointerup");
	});
}

function rowTaskIds(sectionElement: HTMLElement): string[] {
	return [...sectionElement.querySelectorAll<HTMLElement>("[data-cross-project-task-switcher-task-id]")].map(
		(row) => row.dataset.crossProjectTaskSwitcherTaskId ?? "",
	);
}

// 分区展开态按分区 ID 统一持久化（视图级，首页与 Focus View 共用）。
function sectionExpandedOverrides(): Partial<Record<ViewingSystemSectionId, boolean>> {
	return JSON.parse(window.localStorage.getItem(LocalStorageKey.ViewingSystemSectionExpandedOverrides) ?? "{}");
}
function presetSectionExpanded(overrides: Partial<Record<ViewingSystemSectionId, boolean>>): void {
	window.localStorage.setItem(LocalStorageKey.ViewingSystemSectionExpandedOverrides, JSON.stringify(overrides));
}

// 视图级时间窗（取代 Recent 的「Show older」）：经面板头部的 View 控件切换，非 7 天时按需拉扩展快照。
async function chooseActivityWindowInViewControls(label: "7 天" | "30 天" | "全部"): Promise<void> {
	if (!document.querySelector('[role="radiogroup"][aria-label^="时间窗"]')) {
		act(() => container.querySelector<HTMLButtonElement>('[data-testid="viewing-system-view-controls"]')?.click());
	}
	const option = [
		...document.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label^="时间窗"] [role="radio"]'),
	].find((button) => button.textContent === label);
	if (!option) throw new Error(`时间窗选项 ${label} 不存在`);
	await act(async () => option.click());
}

describe("ViewingSystemPanel", () => {
	it("缩略项目名和整行按钮各打开一次，工具按钮不误触打开", () => {
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
		const host = makeHost();
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const row = section("remaining").querySelector('[data-cross-project-task-switcher-task-id="recent"]')!;
		const projectName = row.querySelector<HTMLElement>("[data-task-card-project-metadata-group] span[tabindex]")!;
		act(() => projectName.click());
		expect(host.onOpenTaskInProject).toHaveBeenCalledExactlyOnceWith("project-b", "recent");
		act(() =>
			row.querySelector<HTMLButtonElement>("[data-cross-project-task-switcher-compact-row-open-task]")!.click(),
		);
		expect(host.onOpenTaskInProject).toHaveBeenCalledTimes(2);
		act(() =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				row,
				'[aria-label="Keep expanded in list"]',
			)!.click(),
		);
		expect(host.onOpenTaskInProject).toHaveBeenCalledTimes(2);
	});

	it.each(["加载中", "已加载"])(
		"启动准备在标题下显示，三态保留等待状态且真实会话接管后去重：%s",
		async (snapshotState) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			if (snapshotState === "加载中") {
				readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
			} else {
				readTaskCardWithBoardColumnInWorkspace.mockResolvedValue(
					makeOtherProjectTaskCardSnapshot("start", "backlog", 123),
				);
			}
			presetSectionExpanded({ running: true });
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
			const renderEntries = (
				phase: "starting_agent" | "waiting_for_evidence" | "waiting_for_dependency",
				live = false,
			) => {
				const entries = [
					makeEntry("start", {
						createdAt: 123,
						columnId: live ? "in_progress" : "backlog",
						taskEditorCreationAgentStartupProgress: { ...progress, phase },
						...(live ? { turnOwner: "agent" as const, liveness: "live" as const } : {}),
					}),
					makeEntry("live", { turnOwner: "agent", liveness: "live" }),
				];
				act(() =>
					root.render(
						<ViewingSystemPanel
							host={makeHost({
								currentProjectId: null,
								projects: [makeProject("project-a", entries)],
								onOpenTaskInProject,
								onOpenBacklogTaskEditorInProject,
							})}
						/>,
					),
				);
			};
			renderEntries("starting_agent");
			const running = section("running");
			expect(running?.querySelector('[title*="1 正在启动"]')).not.toBeNull();
			expect(
				running?.querySelector('[data-verification-anchor="task-editor-creation-agent-startup:start"]')
					?.textContent,
			).toBe("正在启动");
			const startupRow = running.querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="start"]');
			act(() => startupRow?.querySelector<HTMLButtonElement>('button[aria-label^="打开任务"]')?.click());
			expect(onOpenTaskInProject).toHaveBeenCalledWith("project-a", "start", 123, "agent_startup_detail");
			expect(onOpenBacklogTaskEditorInProject).not.toHaveBeenCalled();
			const assertStartupNoticeFollowsTitleInStatusArea = (cardRoot: Element | null) => {
				const title = cardRoot?.querySelector(
					"[data-cross-project-task-switcher-row-title], [data-task-card-title]",
				);
				const notice = cardRoot?.querySelector(
					'[data-verification-anchor="task-editor-creation-agent-startup:start"]',
				);
				expect(title).not.toBeNull();
				expect(notice).not.toBeNull();
				if (!title || !notice) throw new Error("启动提示与任务标题必须同时存在");
				expect(title.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
				expect(cardRoot?.querySelector("[data-task-card-status-notices]")?.contains(notice)).toBe(true);
			};
			assertStartupNoticeFollowsTitleInStatusArea(startupRow);
			await hoverRowUntilExpandedInPlace(startupRow);
			expect(startupRow?.querySelector('[role="status"][aria-hidden="true"]')?.className).toContain("invisible");
			expect(
				startupRow?.querySelector(
					'[data-cross-project-task-switcher-hover-floating-card] [data-verification-anchor="task-editor-creation-agent-startup:start"]',
				)?.textContent,
			).toBe("正在启动");
			const fullTaskCard = () =>
				startupRow?.querySelector('[data-testid="cross-project-task-switcher-full-task-card"]') ?? null;
			assertStartupNoticeFollowsTitleInStatusArea(fullTaskCard());
			await act(async () => queryInListExpansionToggle(startupRow)?.click());
			expect(rowInPlaceExpansionState(startupRow)).toBe("kept_expanded_in_list");
			assertStartupNoticeFollowsTitleInStatusArea(fullTaskCard());
			renderEntries("waiting_for_evidence");
			expect(running?.textContent).toContain("正在核验启动结果");
			renderEntries("waiting_for_dependency");
			expect(running?.textContent).toContain("启动等待恢复");
			renderEntries("starting_agent", true);
			expect(running?.textContent).toContain("Running2");
			expect(
				running?.querySelector('[data-verification-anchor="task-editor-creation-agent-startup:start"]'),
			).toBeNull();
			expect(running?.querySelectorAll('[data-cross-project-task-switcher-task-id="start"]')).toHaveLength(1);
		},
	);

	it("网络等待进入自动恢复组，确证执行后回到 Running", () => {
		presetSectionExpanded({ running: true });
		const renderEntries = (liveness: "retrying" | "live") =>
			act(() =>
				root.render(
					<ViewingSystemPanel
						host={makeHost({
							projects: [
								makeProject("project-a", [
									makeEntry("retrying", {
										turnOwner: "agent",
										liveness,
										agentResponseGenerationTurnStarted: { startedAt: NOW_MS - 2000, turnSequence: 1 },
									}),
									makeEntry("other", {
										turnOwner: "agent",
										liveness: "live",
										agentResponseGenerationTurnStarted: { startedAt: NOW_MS - 1000, turnSequence: 1 },
									}),
								]),
							],
						})}
					/>,
				),
			);
		renderEntries("retrying");
		expect(rowTaskIds(section("running"))).toEqual(["other"]);
		expect(rowTaskIds(section("waiting-automatic-recovery"))).toEqual(["retrying"]);
		expect(section("waiting-automatic-recovery").textContent).toContain("等待自动恢复");
		expect(rowTaskIds(section("remaining"))).not.toContain("retrying");
		renderEntries("live");
		expect(rowTaskIds(section("running"))).toEqual(["retrying", "other"]);
		expect(section("running").textContent).not.toContain("重连中");
		expect(
			container.querySelector('[data-testid="cross-project-task-switcher-section-waiting-automatic-recovery"]'),
		).toBeNull();
	});

	it("主 Agent 真实处理推导的缓存参考在药丸提示中保留明确的请求时间估计来源", () => {
		act(() =>
			root.render(
				<CrossProjectTaskSwitcherRowPromptCacheWarmthPill
					nowMs={NOW_MS}
					promptCacheWarmthEstimate={{
						promptCacheWarmthAnchorAt: NOW_MS - 100,
						promptCacheExpectedExpiryAt: NOW_MS + 54 * 60_000,
						promptCacheWarmthAnchorSource: "main_agent_conversation_request_processing_cache_reference_estimate",
					}}
				/>,
			),
		);
		expect(container.querySelector("span[title]")?.getAttribute("title")).toContain(
			"主 Agent 真实处理或响应推导的请求时间估计",
		);
	});

	it("统一 Recent 收录近期 Backlog / Validation / Done，并支持阶段并集和 All 重置", () => {
		const host = makeHost({
			projects: [
				makeProject("project-a", [
					makeEntry("pinned-backlog", { columnId: "backlog", pinnedToTaskPinboardAt: 1 }),
					makeEntry("validation", { columnId: "validation" }),
					makeEntry("done", { columnId: "trash" }),
					makeEntry("review", { columnId: "review" }),
					makeEntry("in-progress", { columnId: "in_progress" }),
					makeEntry("old-backlog", { columnId: "backlog", taskDescriptionLastUpdatedAt: NOW_MS - 60 * DAY_MS }),
				]),
			],
		});
		act(() => root.render(<ViewingSystemPanel host={host} />));
		expect(container.querySelector('[data-testid="cross-project-task-switcher-section-backlog"]')).toBeNull();
		const filters = queryTaskCardElementIncludingPortalledActionToolbars(
			recentFilterPanel(),
			'[aria-label="Filter recent tasks by stage"]',
		);
		const filterButton = (label: string) =>
			[...(filters?.querySelectorAll("button") ?? [])].find((button) => button.textContent === label);
		expect(filterButton("In progress / Review")?.getAttribute("aria-pressed")).toBe("true");
		expect(filterButton("All")?.getAttribute("aria-pressed")).toBe("false");
		expect(rowTaskIds(section("remaining"))).toEqual(["in-progress", "review"]);
		act(() => filterButton("All")?.click());
		expect(rowTaskIds(section("remaining"))).toEqual([
			"done",
			"in-progress",
			"pinned-backlog",
			"review",
			"validation",
		]);
		act(() => filterButton("Backlog")?.click());
		expect(rowTaskIds(section("remaining"))).toEqual(["pinned-backlog"]);
		act(() => filterButton("已结案")?.click());
		expect(rowTaskIds(section("remaining"))).toEqual(["done", "pinned-backlog"]);
		expect(filterButton("Backlog")?.getAttribute("aria-pressed")).toBe("true");
		expect(filterButton("All")?.getAttribute("aria-pressed")).toBe("false");
		act(() => filterButton("Backlog")?.click());
		expect(rowTaskIds(section("remaining"))).toEqual(["done"]);
		act(() => filterButton("已结案")?.click());
		expect(filterButton("All")?.getAttribute("aria-pressed")).toBe("true");
		act(() => filterButton("In progress / Review")?.click());
		expect(rowTaskIds(section("remaining"))).toEqual(["in-progress", "review"]);
		act(() => filterButton("Validation")?.click());
		expect(rowTaskIds(section("remaining"))).toEqual(["in-progress", "review", "validation"]);
		act(() => filterButton("All")?.click());
		expect(rowTaskIds(section("remaining"))).toHaveLength(5);
		expect(rowTaskIds(section("pinned"))).toEqual(["pinned-backlog"]);
	});

	it("已迁到另一台实例的墓碑卡只进独立的「已迁出」分区（默认收起、空时隐藏），展开后写明去向且不给置顶", () => {
		const movedOutTransfer = {
			role: "releasing_to_peer_instance" as const,
			claimId: "22222222-2222-4222-8222-222222222222",
			claimingPeerInstance: { persistentKanbanInstanceId: "m2instance01", displayName: "M2", grantId: "g" },
			phase: "released" as const,
			busyStrategy: "wait_until_ready" as const,
			requestedAtEpochMs: NOW_MS - 60_000,
			lastChangedAtEpochMs: NOW_MS - 60_000,
		};
		const renderWith = (entries: RuntimeCrossProjectTaskSwitcherEntry[]) =>
			act(() =>
				root.render(
					<ViewingSystemPanel
						host={makeHost({ projects: [makeProject("project-a", entries)], focusedTaskInProject: null })}
					/>,
				),
			);
		const movedOutSection = () =>
			container.querySelector<HTMLElement>('[data-testid="cross-project-task-switcher-section-peer-moved-out"]');

		renderWith([makeEntry("review", { columnId: "review" })]);
		expect(movedOutSection()).toBeNull();

		renderWith([
			makeEntry("review", { columnId: "review" }),
			makeEntry("moved-out", {
				columnId: "in_progress",
				pinnedToTaskPinboardAt: 1,
				// 迁出前留下的 agent 回合（摘要可能没来得及更新）：墓碑行也不显示运行角标。
				turnOwner: "agent",
				liveness: "live",
				taskPeerInstanceOwnershipTransfer: movedOutTransfer,
			}),
		]);
		// 墓碑卡不进 Recent、Running，带着置顶也不进 Pinned：没有别的置顶卡时 Pinned 整组不出现。
		expect(rowTaskIds(section("remaining"))).toEqual(["review"]);
		expect(rowTaskIds(section("running"))).toEqual([]);
		expect(container.querySelector('[data-testid="cross-project-task-switcher-section-pinned"]')).toBeNull();
		const toggle = movedOutSection()?.querySelector<HTMLButtonElement>('button[aria-label="展开 已迁出"]');
		expect(toggle?.getAttribute("aria-expanded")).toBe("false");
		expect(rowTaskIds(section("peer-moved-out"))).toEqual([]);
		act(() => toggle?.click());
		expect(rowTaskIds(section("peer-moved-out"))).toEqual(["moved-out"]);
		const row = section("peer-moved-out").querySelector<HTMLElement>(
			'[data-cross-project-task-switcher-task-id="moved-out"]',
		);
		expect(row?.textContent).toContain("已迁到「M2」");
		// 已迁出卡不进 Pinboard：迁出前的置顶图标不显示；执行已在另一台实例上，角上的运行角标也不显示。
		expect(row?.querySelector("[data-task-card-corner-status-indicator=pinned]")).toBeNull();
		expect(row?.querySelector("[data-task-card-corner-status-indicator]")).toBeNull();
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(row ?? document, '[aria-label="Pin to Pinboard"]'),
		).toBeNull();
		const reviewRow = section("remaining").querySelector<HTMLElement>(
			'[data-cross-project-task-switcher-task-id="review"]',
		);
		expect(reviewRow?.textContent).not.toContain("已迁到");
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(reviewRow ?? document, '[aria-label="Pin to Pinboard"]'),
		).not.toBeNull();
	});

	it.each([
		["remaining", "Recent"],
		["prompt-cache-warm", "Cache warm · your turn"],
	])("%s 可独立收起与展开", (sectionName, title) => {
		act(() => root.render(<ViewingSystemPanel host={makeHost({ focusedTaskInProject: null })} />));
		const toggle = section(sectionName).querySelector<HTMLButtonElement>(`button[aria-label="收起 ${title}"]`);
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");
		act(() => toggle?.click());
		expect(rowTaskIds(section(sectionName))).toEqual([]);
		expect(toggle?.getAttribute("aria-expanded")).toBe("false");
		act(() => toggle?.click());
		expect(rowTaskIds(section(sectionName)).length).toBeGreaterThan(0);
	});
	function renderFocusedTask(
		taskId: string,
		columnId: BoardColumnId,
		host = makeHost(),
		fullCardTitle = `完整焦点卡 ${taskId}`,
	) {
		const currentProjectTaskCards: CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion = {
			currentProjectDisplayedBoard: {
				columns: [
					{
						id: columnId,
						title: columnId,
						cards: [
							{
								id: taskId,
								title: fullCardTitle,
								prompt: "搜索命中的完整任务需求",
								baseRef: "main",
								startInPlanMode: false,
								createdAt:
									host.projects
										.find((project) => project.id === host.currentProjectId)
										?.crossProjectTaskSwitcherEntries?.find((entry) => entry.taskId === taskId)?.createdAt ??
									NOW_MS - 60 * DAY_MS,
								updatedAt: NOW_MS,
							},
						],
					},
				],
			},
			currentProjectTaskSessions: {},
			currentProjectTaskCardActionHandlers: { onRestoreFromTrashTask: vi.fn() },
			currentProjectWorkspacePath: "/repos/project-a",
		};
		act(() => root.render(<ViewingSystemPanel host={host} currentProjectTaskCards={currentProjectTaskCards} />));
		return currentProjectTaskCards;
	}

	it.each(["pinTop", "pinBottom"] as const)("%s 的 sticky 默认精简、无额外标题且定位锚点唯一", (edge) => {
		stickyLayout.edge = edge;
		renderFocusedTask("warm", "review");
		const sticky = container.querySelector<HTMLElement>("[data-cross-project-focused-task-sticky-edge]")!;
		const row = sticky.querySelector<HTMLElement>("[data-cross-project-task-switcher-row-in-place-expansion-state]");
		expect(rowInPlaceExpansionState(row)).toBe("compact_row");
		expect(sticky.textContent).not.toContain("当前聚焦任务");
		expect(sticky.textContent).toContain("project-a");
		expect(sticky.querySelector("[data-testid='cross-project-task-switcher-full-task-card']")).toBeNull();
		expect(
			sticky.querySelector(
				"[data-cross-project-focused-task-scroll-anchor], [data-verification-anchor], [data-task-id]",
			),
		).toBeNull();
		expect(
			container.querySelectorAll('[data-cross-project-focused-task-scroll-anchor="project-a:warm"]'),
		).toHaveLength(1);
		expect(
			container.querySelectorAll(
				'[data-verification-anchor="cross-project-task-switcher-section-row:project-a:warm"]',
			),
		).toHaveLength(1);
	});

	it("sticky 与源行双向同步手动展开，并跨重新挂载保留", () => {
		stickyLayout.edge = "pinTop";
		renderFocusedTask("warm", "review");
		const source = container.querySelector<HTMLElement>("[data-cross-project-focused-task-scroll-anchor]")!;
		const stickyRow = () =>
			container.querySelector<HTMLElement>(
				"[data-cross-project-focused-task-sticky-edge] [data-cross-project-task-switcher-row-in-place-expansion-state]",
			)!;
		const toggle = (row: HTMLElement) =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				row,
				IN_LIST_EXPANSION_TOGGLE_SELECTOR,
			)!;
		act(() => toggle(source).click());
		expect(rowInPlaceExpansionState(stickyRow())).toBe("kept_expanded_in_list");
		act(() => toggle(stickyRow()).click());
		expect(rowInPlaceExpansionState(source)).toBe("compact_row");
		act(() => toggle(stickyRow()).click());
		expect(rowInPlaceExpansionState(source)).toBe("kept_expanded_in_list");
		act(() => toggle(source).click());
		expect(rowInPlaceExpansionState(stickyRow())).toBe("compact_row");
		act(() => toggle(stickyRow()).click());
		act(() => root.render(null));
		renderFocusedTask("warm", "review");
		expect(rowInPlaceExpansionState(stickyRow())).toBe("kept_expanded_in_list");
	});

	it.each(["pinTop", "pinBottom"] as const)(
		"%s sticky 的 hover 仅临时展开副本且占位脱离文档流，不改变源行或固定展开记录",
		async (edge) => {
			vi.useFakeTimers();
			stickyLayout.edge = edge;
			renderFocusedTask("warm", "review");
			const source = container.querySelector<HTMLElement>("[data-cross-project-focused-task-scroll-anchor]")!;
			const sticky = container.querySelector<HTMLElement>(
				"[data-cross-project-focused-task-sticky-edge] [data-cross-project-task-switcher-row-in-place-expansion-state]",
			)!;
			const placeholder = () =>
				sticky.querySelector<HTMLElement>("[data-cross-project-task-switcher-compact-row-placeholder]");
			expect(placeholder()?.classList.contains("relative")).toBe(true);
			expect(placeholder()?.classList.contains("absolute")).toBe(false);
			await hoverRowUntilExpandedInPlace(sticky);
			expect(rowInPlaceExpansionState(sticky)).toBe("expanded_in_place_by_hover");
			expect(rowInPlaceExpansionState(source)).toBe("compact_row");
			expect(placeholder()?.getAttribute("aria-hidden")).toBe("true");
			// cn 不做 tailwind-merge：sticky hover 展开时占位节点只能带 absolute、不能残留 relative。
			expect(placeholder()?.classList.contains("absolute")).toBe(true);
			expect(placeholder()?.classList.contains("relative")).toBe(false);
			act(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
			expect(rowInPlaceExpansionState(sticky)).toBe("compact_row");
			expect(placeholder()?.classList.contains("relative")).toBe(true);
			expect(placeholder()?.classList.contains("absolute")).toBe(false);
			act(() => root.render(null));
			renderFocusedTask("warm", "review");
			expect(
				rowInPlaceExpansionState(
					container.querySelector<HTMLElement>("[data-cross-project-focused-task-scroll-anchor]"),
				),
			).toBe("compact_row");
		},
	);

	it("Recent 收起时保留 Backlog 焦点任务的唯一定位行，不另造组外副本", () => {
		const host = makeHost({
			projects: [
				makeProject("project-a", [
					makeEntry("focused-backlog", { columnId: "backlog", pinnedToTaskPinboardAt: 1 }),
				]),
			],
			focusedTaskInProject: { workspaceId: "project-a", taskId: "focused-backlog" },
		});
		renderFocusedTask("focused-backlog", "backlog", host);
		const recentFilters = recentFilterPanel();
		act(() =>
			[...recentFilters.querySelectorAll<HTMLButtonElement>('[aria-label="Filter recent tasks by stage"] button')]
				.find((button) => button.textContent === "All")
				?.click(),
		);
		act(() =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				section("remaining"),
				'button[aria-label="收起 Recent"]',
			)?.click(),
		);
		expect(section("remaining").querySelector('button[aria-expanded="false"]')).not.toBeNull();
		expect(rowTaskIds(section("remaining"))).toEqual(["focused-backlog"]);
		expect(
			container.querySelectorAll('[data-cross-project-focused-task-scroll-anchor="project-a:focused-backlog"]'),
		).toHaveLength(1);
		expect(section("pinned").querySelector("[data-cross-project-focused-task-scroll-anchor]")).toBeNull();
		expect(container.querySelector("[data-cross-project-focused-task-outside-sections]")).toBeNull();
	});

	it("搜索命中的未置顶 Done 即使完全不在广播里，也默认以缩略行展示并在 hover / 手动展开后保留完整卡体动作", async () => {
		vi.useFakeTimers();
		const host = makeHost({ focusedTaskInProject: { workspaceId: "project-a", taskId: "outside" } });
		const taskCards = renderFocusedTask("outside", "trash", host);
		const fallback = container.querySelector<HTMLElement>("[data-cross-project-focused-task-outside-sections]")!;
		expect(fallback.textContent).toContain("完整焦点卡 outside");
		expect(fallback.textContent).toContain("已结案");
		expect(fallback.querySelector("[data-task-id]")).toBeNull();
		expect(fallback.querySelector("[data-cross-project-task-switcher-task-id]")).toBeNull();
		expect(fallback.querySelector('[data-testid="cross-project-task-switcher-full-task-card"]')).toBeNull();
		const fallbackRow = fallback.querySelector<HTMLElement>(
			"[data-cross-project-task-switcher-row-in-place-expansion-state]",
		)!;
		expect(fallbackRow.dataset.crossProjectTaskSwitcherRowInPlaceExpansionState).toBe("compact_row");
		expect(
			container.querySelectorAll('[data-cross-project-focused-task-scroll-anchor="project-a:outside"]'),
		).toHaveLength(1);
		expect(rowTaskIds(section("remaining"))).not.toContain("outside");

		await hoverRowUntilExpandedInPlace(fallbackRow);
		expect(fallbackRow.dataset.crossProjectTaskSwitcherRowInPlaceExpansionState).toBe("expanded_in_place_by_hover");
		expect(fallback.querySelector('[data-testid="cross-project-task-switcher-full-task-card"]')).not.toBeNull();
		const restore = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			fallback,
			'button[aria-label="重新打开已结案任务"]',
		);
		act(() => restore?.click());
		expect(taskCards.currentProjectTaskCardActionHandlers.onRestoreFromTrashTask).toHaveBeenCalledWith("outside");

		// 手动切换固定展开与收起，并核验外层去掉 shrink-0、主列表保留最小高度及展开卡被动语义。
		const fullCardShell = fallback.querySelector<HTMLElement>(".kb-board-card-shell")!;
		expect(fullCardShell.style.cursor).toBe("default");
		expect(fullCardShell.querySelector("[data-task-card-title]")?.getAttribute("role")).toBeNull();
		const keepExpandedButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			fallback,
			'button[aria-label="Keep expanded in list"]',
		);
		expect(keepExpandedButton).not.toBeNull();
		act(() => keepExpandedButton?.click());
		expect(fallbackRow.dataset.crossProjectTaskSwitcherRowInPlaceExpansionState).toBe("kept_expanded_in_list");
		expect(fallback.classList.contains("shrink-0")).toBe(false);
		expect(fallback.classList.contains("max-h-[25%]")).toBe(true);
		const scrollWrapper = container.querySelector<HTMLElement>(
			"[data-task-card-column-scroll-container]",
		)?.parentElement;
		expect(scrollWrapper?.classList.contains("min-h-0")).toBe(true);
		expect(scrollWrapper?.classList.contains("min-h-24")).toBe(false);
		const collapseButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			fallback,
			'button[aria-label="Collapse to compact row"]',
		);
		expect(collapseButton).not.toBeNull();
		act(() => collapseButton?.click());
		expect(fallbackRow.dataset.crossProjectTaskSwitcherRowInPlaceExpansionState).toBe("compact_row");
		expect(fallback.classList.contains("shrink-0")).toBe(true);
	});

	it("分组外当前聚焦任务：悬浮展开不向上盖住标题栏、支持缓存倒计时药丸、操作栏转发滚轮、触屏停冒泡点按可收起", async () => {
		vi.useFakeTimers();
		const host = makeHost({
			projects: [makeProject("project-a", []), makeProject("project-b", [makeEntry("other-review")])],
			focusedTaskInProject: { workspaceId: "project-a", taskId: "warm-outside" },
		});
		const currentProjectTaskCards: CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion = {
			currentProjectDisplayedBoard: {
				columns: [
					{
						id: "review",
						title: "Review",
						cards: [
							{
								id: "warm-outside",
								title: "分组外热缓存任务",
								prompt: "测试缓存倒计时与浮层向下展开",
								baseRef: "main",
								agentId: "claude",
								startInPlanMode: false,
								createdAt: NOW_MS - 60 * DAY_MS,
								updatedAt: NOW_MS - 60 * DAY_MS,
							},
						],
					},
				],
			},
			currentProjectTaskSessions: {
				"warm-outside": {
					taskId: "warm-outside",
					state: "awaiting_review",
					agentId: "claude",
					workspacePath: "/repos/project-a",
					pid: null,
					startedAt: NOW_MS - 10 * 60_000,
					updatedAt: NOW_MS - 5 * 60_000,
					lastOutputAt: NOW_MS - 5 * 60_000,
					reviewReason: null,
					exitCode: 0,
					lastHookAt: null,
					latestHookActivity: null,
					turnOwner: "user",
					liveness: "exited",
					userTurnKind: "review",
					lastMainAgentConversationModelRequestDispatchObservation: {
						observedAtMs: NOW_MS - 5 * 60_000,
						evidenceKind: "post_tool_use_hook_event",
					},
				},
			},
			currentProjectTaskCardActionHandlers: {},
			currentProjectWorkspacePath: "/repos/project-a",
		};
		act(() => root.render(<ViewingSystemPanel host={host} currentProjectTaskCards={currentProjectTaskCards} />));
		const panelRoot = container.querySelector<HTMLElement>("[data-cross-project-focused-task-visibility-panel]")!;
		const fallback = container.querySelector<HTMLElement>("[data-cross-project-focused-task-outside-sections]")!;
		const fallbackRow = fallback.querySelector<HTMLElement>(
			"[data-cross-project-task-switcher-row-in-place-expansion-state]",
		)!;
		// RVF-4: 热缓存倒计时药丸正常展示。
		expect(fallback.textContent).toMatch(/[45]\d\.\dm/);

		// RVF-6: 缩略行浮动操作栏可把滚轮事件转发到下方主列表滚动容器。
		const listScrollContainer = container.querySelector<HTMLElement>("[data-task-card-column-scroll-container]")!;
		listScrollContainer.style.overflowY = "auto";
		Object.defineProperties(listScrollContainer, {
			clientHeight: { configurable: true, value: 200 },
			scrollHeight: { configurable: true, value: 800 },
		});
		listScrollContainer.scrollTop = 0;
		const pinButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			fallbackRow,
			'button[aria-label="Pin to Pinboard"]',
		)!;
		expect(pinButton).not.toBeNull();
		act(() => {
			pinButton.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 60 }));
		});
		expect(listScrollContainer.scrollTop).toBe(60);

		// RVF-2: 完整卡高于行下剩余空间时，浮层保持 top=0px、不向上盖住「当前聚焦任务」标题与顶部工具栏，改为卡内滚动。
		Object.defineProperty(panelRoot, "clientHeight", { configurable: true, value: 400 });
		vi.spyOn(panelRoot, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 400));
		vi.spyOn(fallbackRow, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 120, 310, 48));
		await hoverRowUntilExpandedInPlace(fallbackRow);
		const floatingCard = fallbackRow.querySelector<HTMLElement>(
			"[data-cross-project-task-switcher-hover-floating-card]",
		)!;
		const floatingContent = floatingCard.firstElementChild as HTMLElement;
		vi.spyOn(floatingContent, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 120, 310, 450));
		act(() => {
			window.dispatchEvent(new Event("resize"));
		});
		expect(floatingCard.style.top).toBe("0px");
		expect(floatingCard.style.maxHeight).toBe("280px");
		expect(floatingCard.classList.contains("overflow-y-auto")).toBe(true);

		// RVF-5 & FR-3: Portal 内连续两次按下不误关浮层；另一张卡按钮 stopPropagation 后捕获兜底仍收起。
		const expandedToggleInPortal = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			fallbackRow,
			'button[aria-label="Keep expanded in list"]',
		)!;
		expect(expandedToggleInPortal).not.toBeNull();
		await act(async () => {
			expandedToggleInPortal.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
			expandedToggleInPortal.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
			vi.advanceTimersByTime(0);
		});
		expect(fallbackRow.dataset.crossProjectTaskSwitcherRowInPlaceExpansionState).toBe("expanded_in_place_by_hover");

		const outsideStopPropagationButton = document.createElement("button");
		outsideStopPropagationButton.addEventListener("pointerdown", (event) => event.stopPropagation());
		listScrollContainer.appendChild(outsideStopPropagationButton);
		await act(async () => {
			outsideStopPropagationButton.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
			vi.advanceTimersByTime(0);
		});
		expect(fallbackRow.dataset.crossProjectTaskSwitcherRowInPlaceExpansionState).toBe("compact_row");

		// FR-2: 键盘聚焦分组外缩略行后悬浮展开，焦点交接至展开卡的动作栏开关而不是落空。
		const compactRowButton = fallbackRow.querySelector<HTMLButtonElement>(
			"[data-cross-project-task-switcher-compact-row-open-task]",
		)!;
		const matchesSpy = vi
			.spyOn(compactRowButton, "matches")
			.mockImplementation((selector) =>
				selector === ":focus-visible" ? true : Element.prototype.matches.call(compactRowButton, selector),
			);
		compactRowButton.focus();
		await hoverRowUntilExpandedInPlace(fallbackRow);
		matchesSpy.mockRestore();
		expect(
			document.activeElement?.getAttribute("data-testid") ===
				"cross-project-task-switcher-full-task-card-in-list-expansion-toggle-button" ||
				document.activeElement?.hasAttribute("data-task-card-action-toolbar-placeholder"),
		).toBe(true);
	});

	it.each([
		"most_recent_conversation_progress_only",
		"most_recently_touched_by_conversation_progress_or_user_open_or_description_edit",
	])("排序 %s 下 Recent 排除当前任务时显示独立焦点区，任务正常归组后移除独立区并重绑唯一定位行", (mode) => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemTimeOrderedSectionOrderingMode, mode);
		const host = makeHost({
			projects: [
				makeProject("project-a", [makeEntry("outside", { taskDescriptionLastUpdatedAt: NOW_MS - 60 * DAY_MS })]),
			],
			focusedTaskInProject: { workspaceId: "project-a", taskId: "outside" },
		});
		renderFocusedTask("outside", "review", host);
		expect(container.querySelector("[data-cross-project-focused-task-outside-sections]")).not.toBeNull();
		renderFocusedTask("outside", "review", {
			...host,
			projects: [
				makeProject("project-a", [
					makeEntry("outside", {
						lastConversationProgressObservation: {
							observedAtMs: NOW_MS,
							evidenceKind: "persisted_agent_transcript",
						},
						lastOpenedByUserAt: NOW_MS,
					}),
				]),
			],
		});
		expect(container.querySelector("[data-cross-project-focused-task-outside-sections]")).toBeNull();
		expect(
			container.querySelectorAll('[data-cross-project-focused-task-scroll-anchor="project-a:outside"]'),
		).toHaveLength(1);
	});

	it("Running 收起时保留当前任务行，不修改收起偏好，优先于重复的 Pinned 行作为定位源", () => {
		const host = makeHost({
			projects: [
				makeProject("project-a", [
					makeEntry("running", {
						turnOwner: "agent",
						liveness: "live",
						lastOutputAt: NOW_MS,
						pinnedToTaskPinboardAt: 1,
					}),
				]),
			],
			focusedTaskInProject: { workspaceId: "project-a", taskId: "running" },
		});
		renderFocusedTask("running", "in_progress", host);
		expect(rowTaskIds(section("running"))).toEqual(["running"]);
		expect(section("running").querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
		expect(section("running").querySelector("[data-cross-project-focused-task-scroll-anchor]")).not.toBeNull();
		expect(section("pinned").querySelector("[data-cross-project-focused-task-scroll-anchor]")).toBeNull();
		expect(sectionExpandedOverrides().running).not.toBe(true);
	});

	it("仅在 Pinned 的焦点卡超出前五条仍保留，收起 Pinned 后只留它且偏好仍为收起", () => {
		const entries = Array.from({ length: 8 }, (_, index) =>
			makeEntry(`pinned-${index}`, {
				columnId: "trash",
				taskDescriptionLastUpdatedAt: NOW_MS - 60 * DAY_MS,
				pinnedToTaskPinboardAt: index + 1,
			}),
		);
		const host = makeHost({
			projects: [makeProject("project-a", entries)],
			focusedTaskInProject: { workspaceId: "project-a", taskId: "pinned-0" },
		});
		renderFocusedTask("pinned-0", "trash", host);
		expect(rowTaskIds(section("pinned"))).toContain("pinned-0");
		expect(rowTaskIds(section("pinned"))).toHaveLength(6);
		act(() => section("pinned").querySelector<HTMLButtonElement>("button[aria-expanded]")?.click());
		expect(rowTaskIds(section("pinned"))).toEqual(["pinned-0"]);
		expect(sectionExpandedOverrides().pinned).toBe(false);
	});

	it("Pinned 展开过全部后取消置顶降回预览上限内，不再显示无效的 Show less", () => {
		const pinnedEntries = (count: number) =>
			Array.from({ length: count }, (_, index) =>
				makeEntry(`pinned-${index}`, { columnId: "trash", pinnedToTaskPinboardAt: index + 1 }),
			);
		const previewToggle = () =>
			[...section("pinned").querySelectorAll("button")].find((button) =>
				/^Show (less|\d+ more)$/.test(button.textContent ?? ""),
			);
		act(() =>
			root.render(
				<ViewingSystemPanel host={makeHost({ projects: [makeProject("project-a", pinnedEntries(7))] })} />,
			),
		);
		expect(previewToggle()?.textContent).toBe("Show 2 more");
		act(() => previewToggle()?.click());
		expect(previewToggle()?.textContent).toBe("Show less");
		act(() =>
			root.render(
				<ViewingSystemPanel host={makeHost({ projects: [makeProject("project-a", pinnedEntries(3))] })} />,
			),
		);
		expect(rowTaskIds(section("pinned"))).toHaveLength(3);
		expect(previewToggle()).toBeUndefined();
	});

	it("跨项目在途同号任务绝不拿旧项目 board 充当目标卡，显示目标占位且不创建 Sticky 副本", () => {
		const host = makeHost({
			projects: [makeProject("project-a", []), makeProject("project-b", [])],
			focusedTaskInProject: { workspaceId: "project-b", taskId: "outside" },
		});
		renderFocusedTask("outside", "review", host);
		const fallback = container.querySelector("[data-cross-project-focused-task-outside-sections]");
		expect(fallback).not.toBeNull();
		expect(fallback?.textContent).not.toContain("完整焦点卡 outside");
		expect(fallback?.textContent).toContain("加载");
		expect(container.querySelector("[data-cross-project-focused-task-sticky-edge]")).toBeNull();
	});

	it.each(["running_collapsed", "pinned_collapsed", "pinned_truncated"] as const)(
		"跨项目未水合的 %s 按复合身份保留定位行，水合后升级目标卡且不改折叠偏好",
		async (scenario) => {
			vi.useFakeTimers();
			const targetTaskId = "same-id";
			const targetSection = scenario === "running_collapsed" ? "running" : "pinned";
			const targetColumnId = scenario === "running_collapsed" ? "in_progress" : "trash";
			if (scenario === "pinned_collapsed") {
				presetSectionExpanded({ pinned: false });
			}
			const targetEntry = makeEntry(targetTaskId, {
				title: "目标项目的定位任务",
				createdAt: NOW_MS - 60 * DAY_MS,
				taskDescriptionLastUpdatedAt: NOW_MS - 60 * DAY_MS,
				columnId: targetColumnId,
				pinnedToTaskPinboardAt: 1,
				...(scenario === "running_collapsed"
					? { turnOwner: "agent" as const, liveness: "live" as const, lastOutputAt: NOW_MS }
					: {}),
			});
			const targetEntries = [
				targetEntry,
				...Array.from({ length: 7 }, (_, index) =>
					makeEntry(`other-pinned-${index}`, { columnId: "trash", pinnedToTaskPinboardAt: index + 2 }),
				),
			];
			const host = makeHost({
				projects: [
					makeProject("project-a", [makeEntry(targetTaskId, { title: "旧项目同号任务" })]),
					makeProject("project-b", targetEntries),
				],
				currentProjectId: "project-a",
				focusedTaskInProject: { workspaceId: "project-b", taskId: targetTaskId },
			});
			const queryTargetAnchor = () =>
				section(targetSection).querySelector<HTMLElement>(
					'[data-cross-project-focused-task-scroll-anchor="project-b:same-id"]',
				);
			const assertCollapsedPreferencesAndUniqueTarget = () => {
				expect(
					container.querySelectorAll('[data-cross-project-focused-task-scroll-anchor="project-b:same-id"]'),
				).toHaveLength(1);
				expect(queryTargetAnchor()?.textContent).toContain("目标项目的定位任务");
				expect(queryTargetAnchor()?.dataset.crossProjectTaskSwitcherWorkspaceId).toBe("project-b");
				expect(container.querySelector("[data-cross-project-focused-task-outside-sections]")).toBeNull();
				if (scenario === "running_collapsed") {
					expect(rowTaskIds(section("running"))).toEqual([targetTaskId]);
					expect(section("running").querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe(
						"false",
					);
					expect(sectionExpandedOverrides().running).not.toBe(true);
				} else if (scenario === "pinned_collapsed") {
					expect(rowTaskIds(section("pinned"))).toEqual([targetTaskId]);
					expect(section("pinned").querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe(
						"false",
					);
					expect(sectionExpandedOverrides().pinned).toBe(false);
				} else {
					expect(rowTaskIds(section("pinned"))).toHaveLength(6);
					expect(rowTaskIds(section("pinned"))).toContain(targetTaskId);
				}
			};
			act(() => root.render(<ViewingSystemPanel host={host} currentProjectTaskCards={null} />));
			assertCollapsedPreferencesAndUniqueTarget();
			expect(
				container.querySelector(
					"[data-cross-project-focused-task-outside-sections] [data-cross-project-task-switcher-row-in-place-expansion-state]",
				),
			).toBeNull();

			// 旧项目的同号完整 board 仍在时，不能把它当成目标项目的卡片。
			renderFocusedTask(targetTaskId, "review", host, "旧项目同号完整卡");
			assertCollapsedPreferencesAndUniqueTarget();
			expect(queryTargetAnchor()?.textContent).not.toContain("旧项目同号完整卡");
			expect(
				container.querySelector(
					"[data-cross-project-focused-task-outside-sections] [data-cross-project-task-switcher-row-in-place-expansion-state]",
				),
			).toBeNull();

			const hydratedTaskCards = renderFocusedTask(
				targetTaskId,
				targetColumnId,
				{ ...host, currentProjectId: "project-b" },
				"水合后的目标项目完整卡",
			);
			assertCollapsedPreferencesAndUniqueTarget();
			await hoverRowUntilExpandedInPlace(queryTargetAnchor());
			expect(queryTargetAnchor()?.textContent).toContain("水合后的目标项目完整卡");
			expect(queryTargetAnchor()?.textContent).not.toContain("旧项目同号任务");
			if (scenario !== "running_collapsed") {
				act(() =>
					queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
						queryTargetAnchor(),
						'button[aria-label="重新打开已结案任务"]',
					)?.click(),
				);
				expect(hydratedTaskCards.currentProjectTaskCardActionHandlers.onRestoreFromTrashTask).toHaveBeenCalledWith(
					targetTaskId,
				);
			}
		},
	);

	it("各区按归属渲染：Running 默认收起只显示计数，Pinned 与剩余区重复同一任务", () => {
		act(() => root.render(<ViewingSystemPanel host={makeHost()} />));

		expect(section("running").textContent).toContain("Running1");
		expect(rowTaskIds(section("running"))).toEqual([]);
		expect(rowTaskIds(section("prompt-cache-warm"))).toEqual(["warm"]);
		expect(section("prompt-cache-warm").textContent).toMatch(/[45]\d\.\dm/);
		expect(rowTaskIds(section("pinned"))).toEqual(["recent"]);
		expect(rowTaskIds(section("remaining"))).toEqual(["recent"]);
		// 焦点任务高亮。
		expect(section("prompt-cache-warm").querySelector('[aria-current="true"]')).not.toBeNull();
	});

	it("重挂载（Focus View 左栏 ↔ 跨项目打开的过渡外壳）后保留时间窗（快照里的旧任务）与滚动位置", async () => {
		fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon.mockResolvedValue({
			activityHorizonMs: EXTENDED_ACTIVITY_HORIZON_MS,
			projects: [
				{
					workspaceId: "project-b",
					crossProjectTaskSwitcherEntries: [
						makeEntry("older", { taskDescriptionLastUpdatedAt: NOW_MS - 20 * DAY_MS }),
					],
				},
			],
		});
		act(() => root.render(<ViewingSystemPanel host={makeHost()} />));
		expect(rowTaskIds(section("remaining"))).not.toContain("older");
		await chooseActivityWindowInViewControls("30 天");
		expect(rowTaskIds(section("remaining"))).toContain("older");
		const panel = container.querySelector<HTMLElement>(
			'[data-testid="cross-project-recently-active-task-switcher-panel"]',
		);
		if (panel) {
			panel.scrollTop = 120;
			act(() => panel.dispatchEvent(new Event("scroll")));
		}

		act(() => root.render(<div />));
		await act(async () => root.render(<ViewingSystemPanel host={makeHost()} />));
		expect(rowTaskIds(section("remaining"))).toContain("older");
		expect(
			container.querySelector<HTMLElement>('[data-testid="cross-project-recently-active-task-switcher-panel"]')
				?.scrollTop,
		).toBe(120);
	});

	it("Pinned 区可折叠（默认展开），折叠态落 localStorage", () => {
		act(() => root.render(<ViewingSystemPanel host={makeHost()} />));
		const toggle = section("pinned").querySelector<HTMLButtonElement>("button[aria-expanded]");
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");
		act(() => toggle?.click());

		expect(container.querySelector('[data-testid="cross-project-task-switcher-section-pinned"]')).toBeNull();
		const pinnedRailEntry = container.querySelector<HTMLElement>(
			'[data-focus-view-group-header-rail-entry="pinned"]',
		)!;
		expect(rowTaskIds(pinnedRailEntry)).toEqual([]);
		expect(pinnedRailEntry.textContent).toContain("Pinned1");
		expect(sectionExpandedOverrides().pinned).toBe(false);
		act(() => pinnedRailEntry.querySelector<HTMLButtonElement>('[aria-label="展开 Pinned"]')!.click());
		expect(container.querySelector('[data-focus-view-group-header-rail-entry="pinned"]')).toBeNull();
		expect(rowTaskIds(section("pinned"))).toEqual(["recent"]);
	});

	it("行内只显示会话时间，创建时间留详情；缓存 tooltip 写明估计起点与来源", () => {
		act(() => root.render(<ViewingSystemPanel host={makeHost()} />));
		const warmRow = section("prompt-cache-warm").querySelector<HTMLElement>(
			'[data-cross-project-task-switcher-task-id="warm"]',
		);
		expect(warmRow?.querySelector('[title^="Created ·"]')).toBeNull();
		expect(warmRow?.querySelector("[data-task-conversation-session-activity-details]")).not.toBeNull();
		const countdownTitle = warmRow?.querySelector('[title^="缓存预计过期"]')?.getAttribute("title");
		expect(countdownTitle).toContain("估计起点");
		expect(countdownTitle).toContain("最后一次主对话请求的代理观测（估计）");
	});

	it("Running 与 Cache warm 默认关闭时显示主会话最近用量，阈值随回退能力切换", () => {
		presetSectionExpanded({ running: true });
		const usage = {
			usedTokens: 266666,
			windowTokens: 872000,
			observedAtMs: NOW_MS,
			source: "last_input" as const,
			recovery: "same_session" as const,
		};
		const host = makeHost({
			projects: [
				makeProject("project-a", [
					makeEntry("running", {
						turnOwner: "agent",
						liveness: "live",
						lastOutputAt: NOW_MS - 1000,
						agentId: "codex",
						contextUsage: usage,
					}),
					makeEntry("compacted-running", {
						turnOwner: "agent",
						liveness: "live",
						lastOutputAt: NOW_MS - 1200,
						agentId: "codex",
						contextUsage: usage,
						lastMainAgentConversationModelRequestDispatchObservation: {
							observedAtMs: NOW_MS - 1200,
							evidenceKind:
								"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
						},
					}),
					makeEntry("unmeasured", {
						turnOwner: "agent",
						liveness: "live",
						lastOutputAt: NOW_MS - 1500,
						agentId: "antigravity",
						contextUsage: usage,
						lastAgentConversationPromptCacheReferenceObservation: {
							observedAtMs: NOW_MS - 1500,
							evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
							antigravityNativeResponse: { nativeSessionId: "native", stepIndex: 5, modelId: "gemini-4-carbon" },
						},
					}),
					makeEntry("warm", {
						turnOwner: "user",
						liveness: "live",
						userTurnKind: "review",
						agentId: "codex",
						agentProcessStartedAt: NOW_MS - 3600000,
						contextUsage: { ...usage, recovery: "unknown" },
						lastMainAgentConversationModelRequestDispatchObservation: {
							observedAtMs: NOW_MS - 60000,
							evidenceKind: "post_tool_use_hook_event",
						},
					}),
				]),
			],
		});
		act(() =>
			root.render(
				<IdleCompactionConfigContext.Provider value={createDefaultRuntimeIdleContextCompactionConfig()}>
					<ViewingSystemPanel host={host} />
				</IdleCompactionConfigContext.Provider>,
			),
		);
		const running = section("running").querySelector(
			'[data-cross-project-task-switcher-task-id="running"] [data-task-context-usage]',
		);
		const unmeasured = section("running").querySelector(
			'[data-cross-project-task-switcher-task-id="unmeasured"] [data-task-context-usage]',
		);
		const compacted = section("running").querySelector(
			'[data-cross-project-task-switcher-task-id="compacted-running"]',
		);
		expect(compacted).not.toBeNull();
		expect(compacted?.querySelector("[data-task-context-usage]")).toBeNull();
		expect(unmeasured?.className).not.toContain("text-status-orange");
		expect(unmeasured?.getAttribute("aria-label")).toContain("跳过空闲压缩");
		expect(running?.getAttribute("tabindex")).toBe("0");
		const warm = section("prompt-cache-warm").querySelector("[data-task-context-usage]");
		expect(running?.textContent).toBe("Context ≈266k");
		expect(running?.className).toContain("text-status-orange");
		expect(running?.getAttribute("aria-label")).toContain("空闲压缩已关闭");
		expect(warm?.textContent).toBe("Context ≈266k");
		expect(warm?.getAttribute("aria-label")).toContain("保守阈值");
		expect(warm?.className).not.toContain("text-status-orange");
	});
	// 用户拍板 B′（2026-10-05）：手动 /compact 后留在 Cache warm，但不显示倒计时，改显示「已压缩」。
	it("手动压缩后的行留在 Cache warm，显示 Compacted 而不是倒计时；harness 报了大小就带 ~N k", () => {
		function compactedEntry(taskId: string, contextTokenCount?: number) {
			return makeEntry(taskId, {
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
				lastMainAgentConversationModelRequestDispatchObservation: {
					observedAtMs: NOW_MS - 60_000,
					evidenceKind:
						"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
					...(contextTokenCount !== undefined
						? { mainAgentConversationContextTokenCountAfterCompactionReportedByHarness: contextTokenCount }
						: {}),
				},
			});
		}
		act(() =>
			root.render(
				<ViewingSystemPanel
					host={makeHost({
						projects: [
							makeProject("project-a", [
								compactedEntry("claude-compacted"),
								{
									...compactedEntry("kimi-compacted", 41_600),
									agentId: "kimi",
									agentProcessStartedAt: NOW_MS - 3_600_000,
								},
							]),
						],
					})}
				/>,
			),
		);
		const claudeRow = section("prompt-cache-warm").querySelector<HTMLElement>(
			'[data-cross-project-task-switcher-task-id="claude-compacted"]',
		);
		const compactedPill = claudeRow?.querySelector('[title^="Compacted ·"]');
		expect(compactedPill?.textContent).toBe("Compacted");
		expect(compactedPill?.getAttribute("title")).toContain("rewrites the compacted context");
		expect(claudeRow?.querySelector('[title^="缓存预计过期"]')).toBeNull();

		const kimiRow = section("prompt-cache-warm").querySelector<HTMLElement>(
			'[data-cross-project-task-switcher-task-id="kimi-compacted"]',
		);
		expect(kimiRow?.querySelector('[title^="Compacted ·"]')?.textContent).toBe("Compacted · ~42k");
	});

	it("列表初次加载、失败、恢复和沿用旧数据都有明确状态", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		let complete!: (value: { tasks: [] }) => void;
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockReturnValueOnce(
			new Promise((resolve) => {
				complete = resolve;
			}),
		);
		const host = makeHost({
			projects: [makeProject("project-b", [makeEntry("recent")])],
			focusedTaskInProject: null,
		});
		await act(async () => root.render(<ViewingSystemPanel host={host} />));
		const row = () => container.querySelector('[data-cross-project-task-switcher-task-id="recent"]')?.textContent;
		expect(row()).toContain("Git 加载中…");
		await act(async () => complete({ tasks: [] }));
		expect(row()).toContain("Git 暂不可用");
		const success = {
			tasks: [
				{
					workspaceId: "project-b",
					taskId: "recent",
					availability: "available",
					taskWorkspaceMetadata: makeTaskWorkspaceMetadata("recent", {
						ahead: 2,
						behind: 1,
						changedFiles: 3,
						additions: 5,
						deletions: 2,
					}),
				},
			],
		};
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries
			.mockResolvedValueOnce(success)
			.mockRejectedValueOnce(new Error("网络中断"))
			.mockResolvedValueOnce(success);
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(row()).toContain("(3 files +5 -2)");
		expect(row()).not.toContain("Git 暂不可用");
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(row()).toContain("Git 刷新失败，显示上次数据");
		expect(row()).toContain("(3 files +5 -2)");
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(row()).not.toContain("Git 刷新失败");
	});

	// 2026-10-05 用户反馈：This project 卡片上「相对 base 的提交关系」与「未提交改动」也要出现在 All projects 的默认行上。
	it("行上显示 ahead/behind 与未提交改动：其他项目读轮询结果，当前项目优先读推流 store；Backlog 与无改动不显示", async () => {
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockResolvedValue({
			tasks: [
				{
					workspaceId: "project-b",
					taskId: "recent",
					availability: "available",
					taskWorkspaceMetadata: makeTaskWorkspaceMetadata("recent", {
						ahead: 2,
						behind: 1,
						changedFiles: 3,
						additions: 5,
						deletions: 2,
					}),
				},
			],
		});
		replaceWorkspaceMetadata({
			homeGitSummary: null,
			homeGitStateVersion: 0,
			taskWorkspaces: [
				makeTaskWorkspaceMetadata("warm", { ahead: 4, behind: 0, changedFiles: 0, additions: 0, deletions: 0 }),
			],
		});
		const host = makeHost({
			projects: [
				makeProject("project-a", [
					makeEntry("warm", {
						turnOwner: "user",
						liveness: "exited",
						userTurnKind: "review",
						lastMainAgentConversationModelRequestDispatchObservation: {
							observedAtMs: NOW_MS - 5 * 60_000,
							evidenceKind: "post_tool_use_hook_event",
						},
					}),
					makeEntry("backlog-task", { columnId: "backlog" }),
				]),
				makeProject("project-b", [makeEntry("recent", { baseRef: "develop" })]),
			],
		});
		await act(async () => {
			root.render(<ViewingSystemPanel host={host} />);
		});

		// 请求全部非 Backlog 条目，含当前项目：All projects 下状态流只探焦点任务，当前项目其余行也靠轮询。
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).toHaveBeenCalledWith(
			"project-a",
			{
				tasks: [
					{ workspaceId: "project-a", taskId: "warm" },
					{ workspaceId: "project-b", taskId: "recent" },
				],
			},
			expect.any(AbortSignal),
		);
		const gitMetadataOf = (taskId: string) =>
			container.querySelector<HTMLElement>(
				`[data-cross-project-task-switcher-section="remaining"][data-cross-project-task-switcher-task-id="${taskId}"] [data-task-directory]`,
			) ??
			container.querySelector<HTMLElement>(
				`[data-cross-project-task-switcher-section="prompt_cache_warm"][data-cross-project-task-switcher-task-id="${taskId}"] [data-task-directory]`,
			);
		const otherProjectGitMetadata = gitMetadataOf("recent");
		expect(otherProjectGitMetadata?.textContent).toContain("(3 files +5 -2)");
		expect(otherProjectGitMetadata?.getAttribute("aria-label")).toContain("2 commits ahead of develop");
		const currentProjectGitMetadata = gitMetadataOf("warm");
		expect(currentProjectGitMetadata?.getAttribute("aria-label")).toContain("4 commits ahead of base branch");
		expect(currentProjectGitMetadata?.textContent).not.toContain("files");
		expect(currentProjectGitMetadata?.textContent).not.toContain("Git 刷新失败");
		expect(gitMetadataOf("backlog-task")).toBeNull();
	});

	it.each(["上下文未水合", "卡片不在看板", "同号已重建", "服务端未找到卡片", "服务端读取失败", "服务端已加载卡片"])(
		"当前项目展开时保留推流 Git、dirty 和部署覆盖摘要：%s",
		async (currentProjectTaskCardAvailability) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
			if (currentProjectTaskCardAvailability === "服务端未找到卡片") {
				readTaskCardWithBoardColumnInWorkspace.mockResolvedValue({
					taskCardLookupOutcome: "task_card_not_found_on_workspace_board",
					lookedUpTaskId: "streamed-git",
				});
			} else if (currentProjectTaskCardAvailability === "服务端读取失败") {
				readTaskCardWithBoardColumnInWorkspace.mockRejectedValue(new Error("快照暂不可读"));
			} else if (currentProjectTaskCardAvailability === "服务端已加载卡片") {
				readTaskCardWithBoardColumnInWorkspace.mockResolvedValue(
					makeOtherProjectTaskCardSnapshot("streamed-git", "review"),
				);
			}
			replaceWorkspaceMetadata({
				homeGitSummary: null,
				homeGitStateVersion: 0,
				taskWorkspaces: [
					{
						...makeTaskWorkspaceMetadata("streamed-git", {
							ahead: 2,
							behind: 1,
							changedFiles: 3,
							additions: 15,
							deletions: 4,
						}),
						taskCommitCoverageInCurrentDeployment: {
							coverageStatus: "some_known_task_commits_in_current_deployment",
							knownTaskCommitCount: 2,
							matchedTaskCommitCountInCurrentDeployment: 1,
							currentDeploymentId: "deployment-streamed-git",
							currentDeployedSourceCommit: "abcdef1234567890",
							currentDeploymentRecordedAtIso: "2026-11-05T00:00:00.000Z",
							unavailableReason: null,
							coverageVersion: "streamed-git-v1",
						},
					},
				],
			});
			const host = makeHost({
				projects: [makeProject("project-a", [makeEntry("streamed-git", { baseRef: "main" })])],
				focusedTaskInProject: null,
			});
			const currentProjectTaskCards: CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion | null =
				currentProjectTaskCardAvailability === "卡片不在看板" || currentProjectTaskCardAvailability === "同号已重建"
					? {
							currentProjectDisplayedBoard: {
								columns:
									currentProjectTaskCardAvailability === "卡片不在看板"
										? []
										: [
												{
													id: "review",
													title: "Review",
													cards: [
														makeOtherProjectTaskCardSnapshot("streamed-git", "review", 123)
															.taskCardSnapshot.taskCard,
													],
												},
											],
							},
							currentProjectTaskSessions: {},
							currentProjectTaskCardActionHandlers: {},
							currentProjectWorkspacePath: "/repos/project-a",
						}
					: null;
			await act(async () =>
				root.render(<ViewingSystemPanel host={host} currentProjectTaskCards={currentProjectTaskCards} />),
			);
			const queryCurrentProjectTaskRow = () =>
				section("remaining").querySelector<HTMLElement>(
					'[data-cross-project-task-switcher-task-id="streamed-git"]',
				);
			const compactGitMetadata = queryCurrentProjectTaskRow()?.querySelector("[data-task-directory]");
			expect(compactGitMetadata?.textContent).toContain("+15");
			expect(compactGitMetadata?.textContent).toContain("-4");
			expect(compactGitMetadata?.textContent).toContain("1/2");
			expect(
				compactGitMetadata
					?.querySelector("[data-task-commit-coverage-in-current-deployment] button")
					?.getAttribute("aria-label"),
			).toBe("部署覆盖：1/2 个已知提交");
			const compactGitDescription = compactGitMetadata
				?.querySelector("[data-cross-project-task-switcher-row-worktree-git-metadata]")
				?.getAttribute("title");
			expect(compactGitDescription).toContain("2 commits ahead of main");
			await hoverRowUntilExpandedInPlace(queryCurrentProjectTaskRow());
			expect(rowInPlaceExpansionState(queryCurrentProjectTaskRow())).toBe("expanded_in_place_by_hover");
			const assertExpandedGitMetadataMatchesCompactRow = () => {
				const expandedTaskCard = queryCurrentProjectTaskRow()?.querySelector(
					'[data-testid="cross-project-task-switcher-full-task-card"]',
				);
				expect(expandedTaskCard).not.toBeNull();
				if (currentProjectTaskCardAvailability === "服务端已加载卡片") {
					expect(expandedTaskCard?.querySelector("[data-task-card-render-role]")).not.toBeNull();
				} else {
					expect(
						expandedTaskCard?.querySelector(
							"[data-cross-project-task-switcher-full-task-card-unavailable-fallback]",
						),
					).not.toBeNull();
				}
				if (currentProjectTaskCardAvailability !== "服务端已加载卡片") {
					expect(expandedTaskCard?.textContent).toContain(
						{
							上下文未水合: "Loading task…",
							卡片不在看板: "This task is no longer on the board.",
							同号已重建: "This task is no longer on the board.",
							服务端未找到卡片: "This task is no longer on its board.",
							服务端读取失败: "Could not load the task: 快照暂不可读",
						}[currentProjectTaskCardAvailability],
					);
				}
				const expandedGitMetadata = expandedTaskCard?.querySelector("[data-task-directory]");
				expect(expandedGitMetadata?.textContent).toBe(compactGitMetadata?.textContent);
				expect(
					expandedGitMetadata
						?.querySelector("[data-cross-project-task-switcher-row-worktree-git-metadata]")
						?.getAttribute("title"),
				).toBe(compactGitDescription);
			};
			assertExpandedGitMetadataMatchesCompactRow();
			await act(async () => queryInListExpansionToggle(queryCurrentProjectTaskRow())?.click());
			expect(rowInPlaceExpansionState(queryCurrentProjectTaskRow())).toBe("kept_expanded_in_list");
			assertExpandedGitMetadataMatchesCompactRow();
		},
	);

	it("其他项目同号任务展开兜底只用所属项目轮询，不借当前项目推流", async () => {
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
		replaceWorkspaceMetadata({
			homeGitSummary: null,
			homeGitStateVersion: 0,
			taskWorkspaces: [
				makeTaskWorkspaceMetadata("shared-task-id", {
					ahead: 2,
					behind: 1,
					changedFiles: 3,
					additions: 15,
					deletions: 4,
				}),
			],
		});
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockResolvedValue({
			tasks: [
				{
					workspaceId: "project-b",
					taskId: "shared-task-id",
					availability: "available",
					taskWorkspaceMetadata: makeTaskWorkspaceMetadata("shared-task-id", {
						ahead: 9,
						behind: 0,
						changedFiles: 1,
						additions: 7,
						deletions: 0,
					}),
				},
			],
		});
		const host = makeHost({
			projects: [makeProject("project-a", []), makeProject("project-b", [makeEntry("shared-task-id")])],
			focusedTaskInProject: null,
		});
		await act(async () => root.render(<ViewingSystemPanel host={host} currentProjectTaskCards={null} />));
		const row = section("remaining").querySelector<HTMLElement>(
			'[data-cross-project-task-switcher-task-id="shared-task-id"]',
		);
		await act(async () => queryInListExpansionToggle(row)?.click());
		const fallback = row?.querySelector("[data-cross-project-task-switcher-full-task-card-unavailable-fallback]");
		expect(fallback).not.toBeNull();
		expect(fallback?.querySelector("[data-task-directory]")?.textContent).toContain("+7");
		expect(fallback?.querySelector("[data-task-directory]")?.textContent).not.toContain("+15");
		expect(
			fallback?.querySelector("[data-cross-project-task-switcher-row-worktree-git-metadata]")?.getAttribute("title"),
		).toContain("9 commits ahead of");
	});

	it("当前项目的行在推流里没有数据（All projects 下不在探测范围）时回落到轮询结果", async () => {
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockResolvedValue({
			tasks: [
				{
					workspaceId: "project-a",
					taskId: "warm",
					availability: "available",
					taskWorkspaceMetadata: makeTaskWorkspaceMetadata("warm", {
						ahead: 7,
						behind: 0,
						changedFiles: 0,
						additions: 0,
						deletions: 0,
					}),
				},
			],
		});
		await act(async () => {
			root.render(<ViewingSystemPanel host={makeHost()} />);
		});
		expect(
			container
				.querySelector<HTMLElement>(
					'[data-cross-project-task-switcher-section="prompt_cache_warm"][data-cross-project-task-switcher-task-id="warm"] [data-cross-project-task-switcher-row-worktree-git-metadata]',
				)
				?.getAttribute("title"),
		).toContain("7 commits ahead of");
	});

	it("展开 Running 后列出在跑的任务，展开态落 localStorage", () => {
		act(() => root.render(<ViewingSystemPanel host={makeHost()} />));
		const toggle = section("running").querySelector<HTMLButtonElement>("button[aria-expanded]");
		act(() => toggle?.click());

		expect(rowTaskIds(section("running"))).toEqual(["running"]);
		expect(sectionExpandedOverrides().running).toBe(true);
	});

	it("分区首行不为悬浮操作预留顶部空白", () => {
		presetSectionExpanded({ running: true });
		act(() => root.render(<ViewingSystemPanel host={makeHost()} />));
		for (const sectionName of ["pinned", "running", "prompt-cache-warm", "remaining"]) {
			const firstRow = section(sectionName).querySelector<HTMLElement>("[data-cross-project-task-switcher-task-id]");
			if (sectionName === "pinned") {
				expect(firstRow?.parentElement?.matches("[data-viewing-system-initiative-row-group]")).toBe(true);
				expect(firstRow?.previousElementSibling?.textContent).toContain("No initiative");
			} else {
				expect(firstRow?.matches(":first-child"), `${sectionName} 首行紧挨 header`).toBe(true);
			}
			expect(firstRow?.classList.contains("first:mt-4"), `${sectionName} 首行上外边距`).toBe(false);
		}
	});

	// 2026-10-04 用户反馈：Running 区随 agent 动作不断重排闪烁。agent 输出（spinner 重绘）只推进 lastOutputAt，
	// 不该改变顺序；新进入 agent 回合的任务追加在末尾。
	it("Running 区顺序不随 agent 输出变化，新进入的任务追加在末尾", () => {
		presetSectionExpanded({ running: true });
		function runningEntry(taskId: string, turnStartedAgoMs: number, lastOutputAgoMs: number) {
			return makeEntry(taskId, {
				turnOwner: "agent",
				liveness: "live",
				lastOutputAt: NOW_MS - lastOutputAgoMs,
				agentResponseGenerationTurnStarted: { startedAt: NOW_MS - turnStartedAgoMs, turnSequence: 1 },
			});
		}
		function renderWithRunningEntries(entries: RuntimeCrossProjectTaskSwitcherEntry[]) {
			act(() =>
				root.render(<ViewingSystemPanel host={makeHost({ projects: [makeProject("project-a", entries)] })} />),
			);
		}

		renderWithRunningEntries([runningEntry("b", 60_000, 3_000), runningEntry("a", 120_000, 1_000)]);
		expect(rowTaskIds(section("running"))).toEqual(["a", "b"]);
		renderWithRunningEntries([runningEntry("b", 60_000, 500), runningEntry("a", 120_000, 2_500)]);
		expect(rowTaskIds(section("running"))).toEqual(["a", "b"]);
		renderWithRunningEntries([
			runningEntry("c", 1_000, 100),
			runningEntry("b", 60_000, 4_000),
			runningEntry("a", 120_000, 200),
		]);
		expect(rowTaskIds(section("running"))).toEqual(["a", "b", "c"]);
	});

	it("点击行走宿主的跨项目打开，键是 (workspaceId, taskId)", () => {
		const host = makeHost();
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const recentRowButton = section("remaining").querySelector<HTMLButtonElement>(
			'[data-cross-project-task-switcher-task-id="recent"] button:not([aria-expanded])',
		);
		act(() => recentRowButton?.click());

		expect(host.onOpenTaskInProject).toHaveBeenCalledWith("project-b", "recent");
	});

	it("当前项目 Backlog 卡固定展开后，编辑描述只更新描述时长，创建时间不变", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: NOW_MS });
		const createdAt = NOW_MS - DAY_MS;
		const renderCard = (prompt: string, updatedAt: number) => {
			const entry = makeEntry("local", {
				columnId: "backlog",
				createdAt,
				taskDescriptionLastUpdatedAt: updatedAt,
				pinnedToTaskPinboardAt: 1,
			});
			const host = makeHost({ projects: [makeProject("project-a", [entry])] });
			const card = {
				id: entry.taskId,
				title: entry.title,
				prompt,
				baseRef: "main",
				startInPlanMode: false,
				createdAt,
				updatedAt,
				taskDescriptionLastUpdatedAt: updatedAt,
			};
			act(() =>
				root.render(
					<ViewingSystemPanel
						host={host}
						currentProjectTaskCards={{
							currentProjectDisplayedBoard: { columns: [{ id: "backlog", title: "Backlog", cards: [card] }] },
							currentProjectTaskSessions: {},
							currentProjectTaskCardActionHandlers: {},
							currentProjectWorkspacePath: "/repos/project-a",
						}}
					/>,
				),
			);
		};
		const row = () =>
			section("pinned").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="local"]');
		renderCard("初始描述", createdAt);
		await act(async () => queryInListExpansionToggle(row())?.click());
		const creationTime = () => row()?.querySelector("[data-task-card-expandable-details] time")?.textContent;
		const descriptionAge = () =>
			row()?.querySelector("[data-backlog-task-description-last-updated-pill]")?.textContent;
		expect(creationTime()).toBe(new Date(createdAt).toLocaleString());
		const initialAge = descriptionAge();
		expect(initialAge).toBeTruthy();
		renderCard("编辑后的描述", NOW_MS - 60_000);
		expect(descriptionAge()).toBe("1.0m");
		expect(descriptionAge()).not.toBe(initialAge);
		expect(row()?.querySelector("[data-task-created-at-pill]")?.textContent).toBe(initialAge);
		expect(creationTime()).toBe(new Date(createdAt).toLocaleString());
		expect(readTaskCardWithBoardColumnInWorkspace).not.toHaveBeenCalled();
	});

	it("触屏展开 Backlog 后从加载到固定展开只显示一次原始创建时间，收起后隐藏", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let resolveSnapshot: (snapshot: unknown) => void = () => {};
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(
			new Promise((resolve) => {
				resolveSnapshot = resolve;
			}),
		);
		const createdAt = NOW_MS - DAY_MS;
		const entry = makeEntry("backlog-task", { columnId: "backlog", createdAt });
		const host = makeHost({ projects: [makeProject("project-a", []), makeProject("project-b", [entry])] });
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const recentFilters = recentFilterPanel();
		act(() =>
			[...recentFilters.querySelectorAll<HTMLButtonElement>('[aria-label="Filter recent tasks by stage"] button')]
				.find((button) => button.textContent === "All")
				?.click(),
		);
		const row = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="backlog-task"]');
		const expectCreationTime = () => {
			expect(row()?.textContent?.match(/任务创建于/g)).toHaveLength(1);
			expect(row()?.querySelector("time")?.dateTime).toBe(new Date(createdAt).toISOString());
			expect(row()?.querySelector("time")?.textContent).toBe(new Date(createdAt).toLocaleString());
		};
		expect(row()?.textContent).not.toContain("任务创建于");
		await longPressRowByTouchUntilExpandedInPlace(row()?.querySelector("button"));
		expect(
			row()?.querySelector("[data-cross-project-task-switcher-full-task-card-unavailable-fallback]"),
		).toBeTruthy();
		expectCreationTime();
		// 长按抬手后浏览器派发的 click 会被吞掉，随后才是手动固定展开。
		act(() => row()?.querySelector<HTMLElement>("[data-cross-project-task-switcher-row-title]")?.click());
		await act(async () => queryInListExpansionToggle(row())?.click());
		expect(rowInPlaceExpansionState(row())).toBe("kept_expanded_in_list");
		const snapshot = makeOtherProjectTaskCardSnapshot(entry.taskId, "backlog", createdAt);
		snapshot.taskCardSnapshot.taskCard.updatedAt = NOW_MS;
		await act(async () => {
			resolveSnapshot(snapshot);
		});
		expect(row()?.textContent).toContain("Card title backlog-task");
		expectCreationTime();
		await act(async () => queryInListExpansionToggle(row())?.click());
		expect(rowInPlaceExpansionState(row())).toBe("compact_row");
		expect(row()?.textContent).not.toContain("任务创建于");
	});

	it("点 backlog 行原地打开编辑对话框（不切项目、不打开任务）", () => {
		const host = makeHost({
			projects: [
				makeProject("project-a", []),
				makeProject("project-b", [
					// 旧设备可能只有失败会话留下的 Claude，无法据此得知当前选择。
					makeEntry("backlog-task", { columnId: "backlog", agentId: "claude" }),
					makeEntry("follow", { columnId: "backlog", agentId: null, backlogTaskHasLaunchHistory: false }),
				]),
			],
			onOpenBacklogTaskEditorInProject: vi.fn(),
		});
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const recentFilters = recentFilterPanel();
		act(() =>
			[...recentFilters.querySelectorAll<HTMLButtonElement>('[aria-label="Filter recent tasks by stage"] button')]
				.find((button) => button.textContent === "All")
				?.click(),
		);
		expect(
			container.querySelector(
				'[data-cross-project-task-switcher-task-id="backlog-task"] [data-backlog-task-description-last-updated-pill]',
			)?.textContent,
		).toMatch(/^1\.\dm$/);
		for (const id of ["backlog-task", "follow"]) {
			const title = section("remaining").querySelector(
				`[data-cross-project-task-switcher-task-id="${id}"] [data-cross-project-task-switcher-row-title]`,
			);
			expect(title?.previousElementSibling).toBeNull();
		}
		act(() =>
			section("remaining")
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
		expect(host.onOpenTaskInProject).not.toHaveBeenCalled();
	});

	it("已有启动历史的 backlog 行使用 AgentBrandIcon 显示会话 Agent 图标", () => {
		const host = makeHost({
			projects: [
				makeProject("project-a", []),
				makeProject("project-b", [
					makeEntry("backlog-with-history", {
						columnId: "backlog",
						agentId: "claude",
						backlogTaskHasLaunchHistory: true,
					}),
				]),
			],
		});
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const recentFilters = recentFilterPanel();
		act(() =>
			[...recentFilters.querySelectorAll<HTMLButtonElement>('[aria-label="Filter recent tasks by stage"] button')]
				.find((button) => button.textContent === "All")
				?.click(),
		);
		const icon = section("remaining").querySelector(
			'[data-cross-project-task-switcher-task-id="backlog-with-history"] [data-agent-brand-icon="claude"]',
		);
		expect(icon).not.toBeNull();
	});

	it("已迁出的 Backlog 卡只读：点行打开详情，不开编辑器", () => {
		const host = makeHost({
			projects: [
				makeProject("project-b", [
					makeEntry("moved-out-backlog", {
						columnId: "backlog",
						taskPeerInstanceOwnershipTransfer: {
							role: "releasing_to_peer_instance",
							claimId: "22222222-2222-4222-8222-222222222222",
							claimingPeerInstance: {
								persistentKanbanInstanceId: "m2instance01",
								displayName: "M2",
								grantId: "g",
							},
							phase: "released",
							busyStrategy: "wait_until_ready",
							requestedAtEpochMs: NOW_MS - 60_000,
							lastChangedAtEpochMs: NOW_MS - 60_000,
						},
					}),
				]),
			],
			onOpenBacklogTaskEditorInProject: vi.fn(),
		});
		act(() => root.render(<ViewingSystemPanel host={host} />));
		act(() =>
			section("peer-moved-out").querySelector<HTMLButtonElement>('button[aria-label="展开 已迁出"]')?.click(),
		);
		act(() =>
			section("peer-moved-out")
				.querySelector<HTMLButtonElement>(
					'[data-cross-project-task-switcher-task-id="moved-out-backlog"] button:not([aria-expanded])',
				)
				?.click(),
		);
		expect(host.onOpenTaskInProject).toHaveBeenCalledWith(
			"project-b",
			"moved-out-backlog",
			expect.any(Number),
			"read_only_task_detail",
		);
		expect(host.onOpenBacklogTaskEditorInProject).not.toHaveBeenCalled();
	});

	it("多个副本共享读取，临时断线保留旧卡，身份冲突清缓存，跨设备同号独立", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		function Copy({ workspaceId, version }: { workspaceId: string; version: string }) {
			const state = useTaskCardSnapshotOfOtherProjectForCrossProjectTaskSwitcherRowExpansion({
				workspaceId,
				taskId: "recent",
				createdAt: 123,
				entryRefreshKey: version,
			});
			return <span>{state.otherProjectTaskCardSnapshotLoadStatus}</span>;
		}
		const render = (version: string, duplicate: boolean) =>
			root.render(
				<>
					<Copy workspaceId="project-a" version={version} />
					{duplicate ? <Copy workspaceId="project-a" version={version} /> : null}
					<Copy workspaceId="wsaaaaaaaaaa~project-a" version="original" />
				</>,
			);
		const snapshot = makeOtherProjectTaskCardSnapshot("recent", "review", 123);
		readTaskCardWithBoardColumnInWorkspace
			.mockResolvedValueOnce(snapshot)
			.mockReturnValueOnce(new Promise(() => {}))
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce({ data: { code: "CONFLICT" } })
			.mockReturnValue(new Promise(() => {}));
		await act(async () => render("1", true));
		expect(readTaskCardWithBoardColumnInWorkspace).toHaveBeenCalledTimes(2);
		expect(container.textContent).toBe("loadedloadedloading");
		act(() => render("2", false));
		await act(async () => {
			vi.advanceTimersByTime(500);
		});
		expect(container.textContent).toBe("loadedloading");
		act(() => render("3", false));
		await act(async () => {
			vi.advanceTimersByTime(2999);
		});
		expect(readTaskCardWithBoardColumnInWorkspace).toHaveBeenCalledTimes(3);
		await act(async () => {
			vi.advanceTimersByTime(1);
		});
		expect(container.textContent).toBe("task_card_not_foundloading");
		act(() => root.render(null));
		act(() => render("4", false));
		expect(container.textContent).toBe("loadingloading");
	});

	it("等待期间阶段变化不显示旧操作，补读失败后联网可恢复", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let resolveFirst: (value: unknown) => void = () => {};
		readTaskCardWithBoardColumnInWorkspace
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveFirst = resolve;
				}),
			)
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValue(makeOtherProjectTaskCardSnapshot("recent", "validation"));
		const render = (columnId: "review" | "validation") =>
			root.render(
				<ViewingSystemPanel
					host={makeHost({
						projects: [makeProject("project-b", [makeEntry("recent", { columnId, pinnedToTaskPinboardAt: 1 })])],
					})}
				/>,
			);
		const row = () =>
			section("pinned").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		presetSectionExpanded({ pinned: true });
		act(() => render("review"));
		await hoverRowUntilExpandedInPlace(row());
		act(() => render("validation"));
		await act(async () => resolveFirst(makeOtherProjectTaskCardSnapshot("recent", "review")));
		expect(row()?.textContent).toContain("Loading task");
		await act(async () => {
			vi.advanceTimersByTime(500);
		});
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(row(), '[aria-label="Move task to validation"]'),
		).toBeNull();
		await act(async () => {
			vi.advanceTimersByTime(3000);
		});
		expect(row()?.textContent).toContain("Could not load the task: offline");
		await act(async () => {
			window.dispatchEvent(new Event("online"));
		});
		expect(row()?.textContent).toContain("Card title recent");
	});

	it("远端首读挂起时超时取消，静止条目重试失败后第二个副本可恢复", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		function Copy() {
			const state = useTaskCardSnapshotOfOtherProjectForCrossProjectTaskSwitcherRowExpansion({
				workspaceId: "wsaaaaaaaaaa~project-a",
				taskId: "recent",
				createdAt: 123,
				entryRefreshKey: "same",
			});
			return <span>{state.otherProjectTaskCardSnapshotLoadStatus}</span>;
		}
		const render = (duplicate: boolean) =>
			root.render(
				<>
					<Copy />
					{duplicate ? <Copy /> : null}
				</>,
			);
		readTaskCardWithBoardColumnInWorkspace
			.mockReturnValueOnce(new Promise(() => {}))
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValue(makeOtherProjectTaskCardSnapshot("recent", "review", 123));
		act(() => render(false));
		await act(async () => {
			vi.advanceTimersByTime(25_000);
		});
		expect(readTaskCardWithBoardColumnInWorkspace.mock.calls[0]![3].aborted).toBe(true);
		expect(container.textContent).toBe("failed");
		await act(async () => {
			vi.advanceTimersByTime(3000);
		});
		await act(async () => {
			vi.advanceTimersByTime(60000);
		});
		expect(readTaskCardWithBoardColumnInWorkspace).toHaveBeenCalledTimes(2);
		await act(async () => render(true));
		expect(container.textContent).toBe("loadedloaded");
	});
	it("悬停首读跨过连续广播后仍展示完整操作，合并补读并在离开时取消", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let resolveFirst: (value: unknown) => void = () => {};
		readTaskCardWithBoardColumnInWorkspace
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveFirst = resolve;
				}),
			)
			.mockReturnValue(new Promise(() => {}));
		const render = (version: number) =>
			root.render(
				<ViewingSystemPanel
					host={makeHost({
						projects: [makeProject("project-b", [makeEntry("recent", { title: String(version) })])],
					})}
				/>,
			);
		const row = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		act(() => render(0));
		await hoverRowUntilExpandedInPlace(row());
		for (let i = 1; i <= 7; i++) {
			await act(async () => {
				vi.advanceTimersByTime(300);
				render(i);
			});
		}
		expect(readTaskCardWithBoardColumnInWorkspace).toHaveBeenCalledTimes(1);
		await act(async () => resolveFirst(makeOtherProjectTaskCardSnapshot("recent", "review")));
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(row(), '[aria-label="View original prompt"]'),
		).toBeTruthy();
		await act(async () => {
			vi.advanceTimersByTime(500);
		});
		expect(readTaskCardWithBoardColumnInWorkspace).toHaveBeenCalledTimes(2);
		const signal = readTaskCardWithBoardColumnInWorkspace.mock.calls[1]![3];
		expect(signal.aborted).toBe(false);
		act(() => root.render(null));
		expect(signal.aborted).toBe(true);
	});

	it("同号任务重建后不沿用旧缓存，旧请求晚到也不能替换新卡", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let resolveOld: (value: unknown) => void = () => {};
		readTaskCardWithBoardColumnInWorkspace
			.mockResolvedValueOnce(makeOtherProjectTaskCardSnapshot("recent", "review"))
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveOld = resolve;
				}),
			)
			.mockReturnValue(new Promise(() => {}));
		const render = (createdAt: number, title: string) =>
			root.render(
				<ViewingSystemPanel
					host={makeHost({ projects: [makeProject("project-b", [makeEntry("recent", { createdAt, title })])] })}
				/>,
			);
		const row = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		const original = NOW_MS - 60 * 60_000;
		act(() => render(original, "before"));
		await hoverRowUntilExpandedInPlace(row());
		expect(row()?.textContent).toContain("Card title recent");
		act(() => render(original, "update"));
		await act(async () => {
			vi.advanceTimersByTime(500);
		});
		act(() => render(original + 1, "after"));
		expect(readTaskCardWithBoardColumnInWorkspace.mock.calls[1]![3].aborted).toBe(true);
		await act(async () => resolveOld(makeOtherProjectTaskCardSnapshot("recent", "review")));
		expect(row()?.textContent).toContain("Loading task");
		expect(row()?.textContent).not.toContain("Card title recent");
	});
	it("其他项目的行 hover：复用预取卡体作为悬浮层，精简行隐藏且不可交互但保留占位；固定展开与卡片动作沿用原链路", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockResolvedValue({
			taskCardLookupOutcome: "task_card_found_on_workspace_board",
			taskCardSnapshot: {
				taskCard: {
					id: "recent",
					title: "Recent task in project B",
					prompt: "Do the recent thing",
					startInPlanMode: false,
					baseRef: "main",
					createdAt: NOW_MS - 60 * 60_000,
					updatedAt: NOW_MS - 60 * 60_000,
				},
				boardColumnIdContainingTaskCard: "review",
				taskSessionSummaryLiveInRuntimeProcessMemory: null,
				taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
			},
		});
		moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace.mockResolvedValue({
			taskCardSnapshotAfterAction: {
				taskCard: { id: "recent" },
				boardColumnIdContainingTaskCard: "validation",
			},
		});
		const host = makeHost();
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const queryRecentRow = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		// 行上不再有常驻占位的展开 chevron。
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(queryRecentRow(), '[aria-label="Expand task card"]'),
		).toBeNull();
		await act(async () => dispatchPointerMoveAtFreshCoordinates(queryRecentRow()?.querySelector("button")));
		// 还没到 hover 意图的延时：完整卡片已隐藏挂载在这一行里（预取），行仍是精简行。
		expect(readTaskCardWithBoardColumnInWorkspace).toHaveBeenCalledWith(
			"project-b",
			"recent",
			NOW_MS - 60 * 60_000,
			expect.any(AbortSignal),
		);
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("compact_row");
		expect(
			queryRecentRow()
				?.querySelector('[data-testid="cross-project-task-switcher-full-task-card"]')
				?.closest("[hidden]"),
		).not.toBeNull();
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		const expandedRow = queryRecentRow();
		expect(rowInPlaceExpansionState(expandedRow)).toBe("expanded_in_place_by_hover");
		// 精简行保留自然高度，但不再展示、命中或参与键盘导航。
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		const placeholder = expandedRow?.querySelector("[data-cross-project-task-switcher-compact-row-placeholder]");
		expect(placeholder?.hasAttribute("inert")).toBe(true);
		expect(placeholder?.classList.contains("invisible")).toBe(true);
		expect(placeholder?.classList.contains("relative")).toBe(true);
		expect(placeholder?.classList.contains("absolute")).toBe(false);
		expect(placeholder?.querySelector("[data-cross-project-task-switcher-row-title]")).not.toBeNull();
		expect(
			expandedRow
				?.querySelector("[data-cross-project-task-switcher-hover-floating-card]")
				?.classList.contains("absolute"),
		).toBe(true);
		expect(
			expandedRow?.querySelector('[data-testid="cross-project-task-switcher-full-task-card"]')?.closest("[hidden]"),
		).toBeNull();
		// 展开用的就是预取时挂载的那个实例：没有再读一次。
		expect(readTaskCardWithBoardColumnInWorkspace).toHaveBeenCalledTimes(1);
		const expandedTaskCard = expandedRow?.querySelector(
			'[data-task-card-render-role="expanded_card_copy_in_cross_project_task_switcher_row"]',
		);
		expect(expandedTaskCard?.textContent).toContain("Recent task in project B");
		// 卡片副本不持有 DOM 身份（data-task-id 全局唯一属于本体卡）。
		expect(expandedTaskCard?.hasAttribute("data-task-id")).toBe(false);
		// 项目名并进卡体元信息行最左（对应精简行第 2 行最左）。
		expect(
			expandedTaskCard?.querySelector("[data-task-card-compact-metadata-row]")?.firstElementChild?.textContent,
		).toBe("project-b");
		// 展开开关在卡体 hover 动作组的最右一格；展开发生在静止的光标下，动作组第一帧就可见，精简行上的开关不会闪没。
		const hoverExpandedToggle = queryInListExpansionToggle(expandedRow);
		const hoverExpandedActionToolbar = hoverExpandedToggle?.closest<HTMLElement>("[data-task-card-primary-actions]");
		expect(hoverExpandedToggle?.parentElement?.lastElementChild).toBe(hoverExpandedToggle);
		expect(hoverExpandedActionToolbar?.dataset.taskCardActionToolbarState).toBe("visible");
		// 卡体动作组（铅笔、置顶、原始 prompt、移列、删除……）与精简行同一坐标：叠在首行上方，不压首行的字。
		// 一般紧凑密度（Focus View 左栏列表）的 top-1 压在首行右端，这里不能用。
		expect(hoverExpandedActionToolbar?.parentElement).toBe(document.body);
		expect(hoverExpandedActionToolbar?.classList.contains("top-1")).toBe(false);
		expect(hoverExpandedToggle?.dataset.crossProjectTaskSwitcherFullTaskCardInListExpansionState).toBe(
			"collapsed_to_compact_row",
		);
		expect(hoverExpandedToggle?.getAttribute("aria-label")).toBe("Keep expanded in list");

		await act(async () => hoverExpandedToggle?.click());
		const keptExpandedRow = queryRecentRow();
		expect(rowInPlaceExpansionState(keptExpandedRow)).toBe("kept_expanded_in_list");
		// 原地替换，不是「精简行 + 下方完整卡」：标题只出现一次。
		expect(keptExpandedRow?.textContent?.split("Recent task in project B")).toHaveLength(2);
		const keptExpandedToggle = queryInListExpansionToggle(keptExpandedRow);
		expect(keptExpandedToggle?.dataset.crossProjectTaskSwitcherFullTaskCardInListExpansionState).toBe(
			"kept_expanded_in_list",
		);
		expect(keptExpandedToggle?.getAttribute("aria-label")).toBe("Collapse to compact row");
		// 固定展开的卡在列表里常驻：动作组照常只在 hover / 聚焦时显形。
		expect(keptExpandedToggle?.closest("[data-task-card-primary-actions]")?.classList.contains("opacity-0")).toBe(
			true,
		);

		// 复制使用卡片所属项目的只读查询，不能借当前项目 project-a 的路径。
		await act(async () =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				keptExpandedRow,
				'[aria-label="Copy directory path"]',
			)?.click(),
		);
		expect(fetchTaskWorkspaceInfoForWorkspace).toHaveBeenCalledWith("project-b", {
			taskId: "recent",
			baseRef: "main",
			worktreeMode: undefined,
		});

		await act(async () =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				keptExpandedRow,
				'[aria-label="Move task to validation"]',
			)?.click(),
		);
		expect(moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace).toHaveBeenCalledWith("project-b", {
			taskId: "recent",
			targetBoardColumnId: "validation",
			boardMutationInitiator: "web_ui_user_gesture",
			expectedTaskIncarnationCreatedAtEpochMs: NOW_MS - 60 * 60_000,
		});
		expect(host.onOpenTaskInProject).not.toHaveBeenCalled();

		await act(async () => queryInListExpansionToggle(queryRecentRow())?.click());
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("compact_row");
		// 刚收起、指针还在这一行上：不能一动又原地展开。
		await hoverRowUntilExpandedInPlace(queryRecentRow());
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("compact_row");
		// 指针离开这一行再回来：照常展开。
		await movePointerOutOfRow(queryRecentRow());
		await hoverRowUntilExpandedInPlace(queryRecentRow());
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("expanded_in_place_by_hover");
	});

	it("离开浮层 300ms 后收起，下一行停够 350ms 再展开；同坐标事件不发起意图，返回与 Esc 沿用现有语义", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
		const host = makeHost({
			projects: [makeProject("project-a", []), makeProject("project-b", [makeEntry("first"), makeEntry("second")])],
		});
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const queryRow = (taskId: string) =>
			section("remaining").querySelector<HTMLElement>(`[data-cross-project-task-switcher-task-id="${taskId}"]`);

		await hoverRowUntilExpandedInPlace(queryRow("first"));
		expect(rowInPlaceExpansionState(queryRow("first"))).toBe("expanded_in_place_by_hover");

		await movePointerFromRowToRow(queryRow("first"), queryRow("second"));
		await act(async () => {
			vi.advanceTimersByTime(300);
		});
		// 离开卡片后 300ms 收起；下一行的 350ms 意图仍在计时。
		expect(rowInPlaceExpansionState(queryRow("first"))).toBe("compact_row");
		expect(rowInPlaceExpansionState(queryRow("second"))).toBe("compact_row");
		await act(async () => {
			vi.advanceTimersByTime(100);
		});
		expect(rowInPlaceExpansionState(queryRow("first"))).toBe("compact_row");
		expect(rowInPlaceExpansionState(queryRow("second"))).toBe("expanded_in_place_by_hover");

		// 布局 / 滚动把别的行换到静止的光标下时浏览器补发的同坐标事件：不算移动，不发起意图、不连锁展开。
		await act(async () => dispatchPointerMoveAtLastCoordinates(queryRow("first")?.querySelector("button")));
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		expect(rowInPlaceExpansionState(queryRow("second"))).toBe("expanded_in_place_by_hover");
		expect(rowInPlaceExpansionState(queryRow("first"))).toBe("compact_row");

		// 指针离开整个面板：延时后收起；延时内回来就不收。
		await movePointerOutOfRow(queryRow("second"));
		await act(async () => {
			vi.advanceTimersByTime(200);
		});
		expect(rowInPlaceExpansionState(queryRow("second"))).toBe("expanded_in_place_by_hover");
		await act(async () => dispatchPointerMoveAtFreshCoordinates(queryRow("second")?.querySelector("button")));
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		expect(rowInPlaceExpansionState(queryRow("second"))).toBe("expanded_in_place_by_hover");
		await movePointerOutOfRow(queryRow("second"));
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		expect(rowInPlaceExpansionState(queryRow("second"))).toBe("compact_row");

		await hoverRowUntilExpandedInPlace(queryRow("first"));
		expect(rowInPlaceExpansionState(queryRow("first"))).toBe("expanded_in_place_by_hover");
		await act(async () => {
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		});
		expect(rowInPlaceExpansionState(queryRow("first"))).toBe("compact_row");
	});

	it("悬浮卡片交接与收起不写宿主 scrollTop，不垫顶部空白", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
		act(() =>
			root.render(
				<ViewingSystemPanel
					host={makeHost({
						projects: [
							makeProject("project-a", []),
							makeProject("project-b", [makeEntry("first"), makeEntry("second")]),
						],
					})}
				/>,
			),
		);
		const queryRow = (taskId: string) =>
			section("remaining").querySelector<HTMLElement>(`[data-cross-project-task-switcher-task-id="${taskId}"]`);
		const panel = container.querySelector<HTMLElement>(
			'[data-testid="cross-project-recently-active-task-switcher-panel"]',
		)!;
		const setScrollTop = vi.fn();
		Object.defineProperty(panel, "scrollTop", { configurable: true, get: () => 200, set: setScrollTop });
		await hoverRowUntilExpandedInPlace(queryRow("first"));
		await movePointerFromRowToRow(queryRow("first"), queryRow("second"));
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		expect(rowInPlaceExpansionState(queryRow("first"))).toBe("compact_row");
		expect(rowInPlaceExpansionState(queryRow("second"))).toBe("expanded_in_place_by_hover");
		await movePointerOutOfRow(queryRow("second"));
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		expect(rowInPlaceExpansionState(queryRow("second"))).toBe("compact_row");
		expect(setScrollTop).not.toHaveBeenCalled();
		expect(panel.style.paddingTop).toBe("");
	});

	it("精简行右上角的展开开关常驻 DOM（键盘 Tab 得到），点它不等 hover 意图直接原地固定展开；卡快照未到时完整卡先画同一个首行", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
		const host = makeHost({
			notificationLogByWorkspaceId: {
				"project-b": [{ id: "n1", workspaceId: "project-b", taskId: "recent", visitedAt: null } as never],
			},
		});
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const queryRecentRow = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		const compactRowToggle = queryInListExpansionToggle(queryRecentRow());
		expect(compactRowToggle).not.toBeNull();
		expect(compactRowToggle?.disabled).toBe(false);
		expect(compactRowToggle?.dataset.crossProjectTaskSwitcherFullTaskCardInListExpansionState).toBe(
			"collapsed_to_compact_row",
		);
		// 与完整卡片同一几何：hover 动作组叠在首行上方（不压首行的字）、开关是最右一格。
		const compactRowActionToolbar = compactRowToggle?.closest("[data-task-card-primary-actions]");
		expect(compactRowActionToolbar?.classList.contains("fixed")).toBe(true);
		expect(compactRowActionToolbar?.getAttribute("data-task-card-primary-actions")).toBe("");
		expect(compactRowActionToolbar?.parentElement).toBe(document.body);
		expect(compactRowToggle?.parentElement?.lastElementChild).toBe(compactRowToggle);
		expect(queryRecentRow()?.querySelector("[data-task-card-corner-status-indicator]")).not.toBeNull();

		// 指针移进行（hover 意图开始）后按下开关：意图作废，直接固定展开。
		await act(async () => dispatchPointerMoveAtFreshCoordinates(queryRecentRow()?.querySelector("button")));
		await act(async () => {
			compactRowToggle?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
			compactRowToggle?.click();
		});
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		const keptExpandedRow = queryRecentRow();
		expect(rowInPlaceExpansionState(keptExpandedRow)).toBe("kept_expanded_in_list");
		// 快照还在读：先画同一个首行，角标仍挂在行外框，提示放在下面，开关仍在。
		const unavailableFallback = keptExpandedRow?.querySelector(
			"[data-cross-project-task-switcher-full-task-card-unavailable-fallback]",
		);
		expect(unavailableFallback?.querySelector("[data-cross-project-task-switcher-row-title]")?.textContent).toBe(
			"Title recent",
		);
		expect(
			keptExpandedRow
				?.querySelector("[data-task-card-corner-status-indicator=unread_handoff]")
				?.getAttribute("data-task-card-corner-status-indicator"),
		).toBe("unread_handoff");
		expect(unavailableFallback?.textContent).toContain("Loading task…");
		expect(
			queryInListExpansionToggle(unavailableFallback)?.dataset
				.crossProjectTaskSwitcherFullTaskCardInListExpansionState,
		).toBe("kept_expanded_in_list");
		// 兜底态点它也等于点精简行。
		act(() =>
			unavailableFallback?.querySelector<HTMLElement>("[data-cross-project-task-switcher-row-title]")?.click(),
		);
		expect(host.onOpenTaskInProject).toHaveBeenCalledWith("project-b", "recent");
	});

	it.each(["键盘焦点", "用户已移走焦点", "非 focus-visible 焦点"])(
		"慢速快照升级卡体时保留打开任务入口：%s",
		async (focusCase) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			let resolveSnapshot: (snapshot: unknown) => void = () => {};
			readTaskCardWithBoardColumnInWorkspace.mockReturnValue(
				new Promise((resolve) => {
					resolveSnapshot = resolve;
				}),
			);
			const host = makeHost();
			act(() => root.render(<ViewingSystemPanel host={host} />));
			const row = section("remaining").querySelector<HTMLElement>(
				'[data-cross-project-task-switcher-task-id="recent"]',
			);
			const compactEntry = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				row,
				'button[aria-label="打开任务：Title recent"]',
			);
			act(() => compactEntry?.focus());
			await hoverRowUntilExpandedInPlace(row);
			const fallbackEntry = row?.querySelector<HTMLElement>(
				"[data-cross-project-task-switcher-full-task-card-unavailable-fallback-open-task-keyboard-entry]",
			);
			expect(document.activeElement).toBe(fallbackEntry);
			const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
			const externalButton = document.createElement("button");
			document.body.appendChild(externalButton);
			let matchesSpy: ReturnType<typeof vi.spyOn> | undefined;
			if (focusCase === "用户已移走焦点") externalButton.focus();
			if (focusCase === "非 focus-visible 焦点" && fallbackEntry) {
				const originalMatches = fallbackEntry.matches.bind(fallbackEntry);
				matchesSpy = vi
					.spyOn(fallbackEntry, "matches")
					.mockImplementation((selector) => (selector === ":focus-visible" ? false : originalMatches(selector)));
			}
			focusSpy.mockClear();
			await act(async () => {
				resolveSnapshot(makeOtherProjectTaskCardSnapshot("recent", "review"));
			});
			await act(async () => {
				await Promise.resolve();
			});
			const title = row?.querySelector<HTMLElement>("[data-task-card-title]");
			expect(title).not.toBeNull();
			if (focusCase === "键盘焦点") {
				expect(document.activeElement).toBe(title);
				expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
				for (const key of ["Enter", " "]) {
					act(() => title?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
				}
				expect(host.onOpenTaskInProject).toHaveBeenCalledTimes(2);
				expect(host.onOpenTaskInProject).toHaveBeenLastCalledWith("project-b", "recent");
			} else {
				expect(document.activeElement).toBe(focusCase === "用户已移走焦点" ? externalButton : document.body);
				expect(focusSpy).not.toHaveBeenCalled();
			}
			matchesSpy?.mockRestore();
			focusSpy.mockRestore();
			externalButton.remove();
		},
	);

	it("键盘按展开开关切换形态后焦点交给触发那一行新形态下的开关（含卡快照到达后兜底换成卡体），不落到 body；展开态的首行 / 卡体标题是可聚焦、Enter / Space 打开任务的键盘入口", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let resolveOtherProjectTaskCardSnapshot: (snapshot: unknown) => void = () => {};
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(
			new Promise((resolve) => {
				resolveOtherProjectTaskCardSnapshot = resolve;
			}),
		);
		const host = makeHost();
		act(() => root.render(<ViewingSystemPanel host={host} />));
		// 置顶的任务在 Pinned 与下方区各有一行，固定展开按任务记、两行一起展开：焦点只回到触发的下方区那一行。
		const queryRemainingRecentRow = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		const queryPinnedRecentRow = () =>
			section("pinned").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		// 浏览器里键盘 Enter / Space 按在按钮上 = 先有焦点、再派发 click。
		const pressInListExpansionToggleByKeyboard = async (toggle: HTMLButtonElement | null) => {
			await act(async () => {
				toggle?.focus();
				toggle?.click();
			});
			// 焦点接力排在这次提交之后的微任务里。
			await act(async () => {
				await Promise.resolve();
			});
		};
		const flushMicrotasksAfterCommit = async () => {
			await act(async () => {
				await Promise.resolve();
			});
		};

		// 精简行 → 固定展开：卡快照还在读，焦点落在兜底上的开关（同一坐标），不是 body。
		await pressInListExpansionToggleByKeyboard(queryInListExpansionToggle(queryRemainingRecentRow()));
		expect(rowInPlaceExpansionState(queryRemainingRecentRow())).toBe("kept_expanded_in_list");
		expect(rowInPlaceExpansionState(queryPinnedRecentRow())).toBe("kept_expanded_in_list");
		const unavailableFallback = queryRemainingRecentRow()?.querySelector<HTMLElement>(
			"[data-cross-project-task-switcher-full-task-card-unavailable-fallback]",
		);
		const fallbackToggle = queryInListExpansionToggle(unavailableFallback);
		expect(fallbackToggle?.dataset.crossProjectTaskSwitcherFullTaskCardInListExpansionState).toBe(
			"kept_expanded_in_list",
		);
		expect(document.activeElement).toBe(fallbackToggle);

		// 兜底的首行是打开任务的键盘入口：可聚焦、Enter 打开，与点首行同一结果。
		const fallbackOpenTaskKeyboardEntry = unavailableFallback?.querySelector<HTMLElement>(
			"[data-cross-project-task-switcher-full-task-card-unavailable-fallback-open-task-keyboard-entry]",
		);
		expect(fallbackOpenTaskKeyboardEntry?.getAttribute("role")).toBe("button");
		expect(fallbackOpenTaskKeyboardEntry?.tabIndex).toBe(0);
		expect(fallbackOpenTaskKeyboardEntry?.querySelector("button")).toBeNull();
		act(() => {
			fallbackOpenTaskKeyboardEntry?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(host.onOpenTaskInProject).toHaveBeenCalledTimes(1);
		expect(host.onOpenTaskInProject).toHaveBeenLastCalledWith("project-b", "recent");

		// 快照到了，兜底换成卡体：焦点跟到卡体上的开关。
		await act(async () => {
			fallbackToggle?.focus();
		});
		await act(async () => {
			resolveOtherProjectTaskCardSnapshot(makeOtherProjectTaskCardSnapshot("recent", "review"));
		});
		await flushMicrotasksAfterCommit();
		const keptExpandedRemainingRow = queryRemainingRecentRow();
		expect(
			keptExpandedRemainingRow?.querySelector(
				"[data-cross-project-task-switcher-full-task-card-unavailable-fallback]",
			),
		).toBeNull();
		const taskCardBodyToggle = queryInListExpansionToggle(
			keptExpandedRemainingRow?.querySelector(
				'[data-task-card-render-role="expanded_card_copy_in_cross_project_task_switcher_row"]',
			),
		);
		expect(taskCardBodyToggle).not.toBeNull();
		expect(document.activeElement).toBe(taskCardBodyToggle);

		// 卡体标题是打开任务的键盘入口：可聚焦、Enter / Space 打开；标题里没有嵌套的按钮。
		const taskCardBodyTitle = keptExpandedRemainingRow?.querySelector<HTMLElement>("[data-task-card-title]");
		expect(taskCardBodyTitle?.getAttribute("role")).toBe("button");
		expect(taskCardBodyTitle?.tabIndex).toBe(0);
		expect(taskCardBodyTitle?.querySelector("button")).toBeNull();
		act(() => {
			taskCardBodyTitle?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(host.onOpenTaskInProject).toHaveBeenCalledTimes(2);
		act(() => {
			taskCardBodyTitle?.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
		});
		expect(host.onOpenTaskInProject).toHaveBeenCalledTimes(3);
		expect(host.onOpenTaskInProject).toHaveBeenLastCalledWith("project-b", "recent");

		// 固定展开 → 精简行：焦点回到这一行精简行上的开关。
		await pressInListExpansionToggleByKeyboard(taskCardBodyToggle);
		expect(rowInPlaceExpansionState(queryRemainingRecentRow())).toBe("compact_row");
		const compactRowToggle = queryInListExpansionToggle(queryRemainingRecentRow());
		expect(compactRowToggle?.dataset.crossProjectTaskSwitcherFullTaskCardInListExpansionState).toBe(
			"collapsed_to_compact_row",
		);
		expect(document.activeElement).toBe(compactRowToggle);

		// 焦点不在开关上（鼠标点、Safari 不给按钮焦点）时不接力：照旧不抢焦点。
		await act(async () => {
			compactRowToggle?.blur();
			queryInListExpansionToggle(queryRemainingRecentRow())?.click();
		});
		await flushMicrotasksAfterCommit();
		expect(rowInPlaceExpansionState(queryRemainingRecentRow())).toBe("kept_expanded_in_list");
		expect(document.activeElement).toBe(document.body);
	});

	it("展开开关三态：命中区用伪元素向上、向右扩到 24×24（不向左盖住相邻动作按钮，按钮盒子不动）；读屏用 aria-pressed 表达「保持展开」开关、不用 aria-expanded——hover 原地展开时内容已可见展开但开关未按下", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockResolvedValue(makeOtherProjectTaskCardSnapshot("recent", "review"));
		act(() => root.render(<ViewingSystemPanel host={makeHost()} />));
		const queryRecentRow = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		const expectToggleHitAreaExtendedUpAndRightOnlyWithButtonBoxUnchanged = (toggle: HTMLButtonElement | null) => {
			expect(toggle).not.toBeNull();
			for (const hitAreaExtensionClassName of [
				"relative",
				"after:absolute",
				"after:-top-1",
				"after:-right-1",
				"after:bottom-0",
				"after:left-0",
			]) {
				expect(toggle?.classList.contains(hitAreaExtensionClassName), hitAreaExtensionClassName).toBe(true);
			}
			// 按钮盒子本身仍是 xs icon-only（20×20）：三态同一坐标不受影响。
			expect(toggle?.classList.contains("h-5")).toBe(true);
			expect(toggle?.classList.contains("aspect-square")).toBe(true);
		};

		const compactRowToggle = queryInListExpansionToggle(queryRecentRow());
		expectToggleHitAreaExtendedUpAndRightOnlyWithButtonBoxUnchanged(compactRowToggle);
		expect(compactRowToggle?.hasAttribute("aria-expanded")).toBe(false);
		expect(compactRowToggle?.getAttribute("aria-pressed")).toBe("false");

		await hoverRowUntilExpandedInPlace(queryRecentRow());
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("expanded_in_place_by_hover");
		const hoverExpandedToggle = queryInListExpansionToggle(queryRecentRow());
		expect(hoverExpandedToggle?.dataset.crossProjectTaskSwitcherFullTaskCardInListExpansionState).toBe(
			"collapsed_to_compact_row",
		);
		expectToggleHitAreaExtendedUpAndRightOnlyWithButtonBoxUnchanged(hoverExpandedToggle);
		// 内容已可见展开，但「保持展开」没按下：不宣布 collapsed，也不宣布 pressed。
		expect(hoverExpandedToggle?.hasAttribute("aria-expanded")).toBe(false);
		expect(hoverExpandedToggle?.getAttribute("aria-pressed")).toBe("false");

		await act(async () => hoverExpandedToggle?.click());
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("kept_expanded_in_list");
		const keptExpandedToggle = queryInListExpansionToggle(queryRecentRow());
		expectToggleHitAreaExtendedUpAndRightOnlyWithButtonBoxUnchanged(keptExpandedToggle);
		expect(keptExpandedToggle?.hasAttribute("aria-expanded")).toBe(false);
		expect(keptExpandedToggle?.getAttribute("aria-pressed")).toBe("true");
		// label 文案照旧随状态切换。
		expect(keptExpandedToggle?.getAttribute("aria-label")).toBe("Collapse to compact row");

		await act(async () => keptExpandedToggle?.click());
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("compact_row");
		expect(queryInListExpansionToggle(queryRecentRow())?.getAttribute("aria-pressed")).toBe("false");
	});

	it("点完整卡片（hover 展开 / 固定展开）的卡体 = 点精简行：立即打开不延迟、不接双击改标题；Pinned 行照样跳到下方区那一行；置顶的 Done 卡也能点开；Backlog 原地打开编辑框；点完不收起（收起会让列表在指针下移动）", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockImplementation(
			(_workspaceId: string, taskId: string, createdAt: number) =>
				Promise.resolve(
					makeOtherProjectTaskCardSnapshot(
						taskId,
						taskId === "done-pinned" ? "trash" : taskId === "backlog-task" ? "backlog" : "in_progress",
						createdAt,
					),
				),
		);
		const host = makeHost({
			projects: [
				makeProject("project-a", []),
				makeProject("project-b", [
					makeEntry("running-pinned", {
						columnId: "in_progress",
						turnOwner: "agent",
						liveness: "live",
						lastOutputAt: NOW_MS - 1_000,
						pinnedToTaskPinboardAt: 2,
					}),
					makeEntry("done-pinned", { columnId: "trash", pinnedToTaskPinboardAt: 1 }),
					makeEntry("backlog-task", { columnId: "backlog", createdAt: NOW_MS - DAY_MS }),
				]),
			],
			onOpenBacklogTaskEditorInProject: vi.fn(),
		});
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const queryRow = (sectionName: string, taskId: string) =>
			section(sectionName).querySelector<HTMLElement>(`[data-cross-project-task-switcher-task-id="${taskId}"]`);
		expect(section("running").querySelector('button[aria-expanded="true"]')).toBeNull();

		// Pinned 区的 In progress 行：卡体单击立即打开（不等 220ms 双击窗口），并像精简行一样展开 Running、跳过去。
		await hoverRowUntilExpandedInPlace(queryRow("pinned", "running-pinned"));
		const pinnedRunningRow = queryRow("pinned", "running-pinned");
		expect(rowInPlaceExpansionState(pinnedRunningRow)).toBe("expanded_in_place_by_hover");
		expect(pinnedRunningRow?.textContent).toContain("Card title running-pinned");
		expect(pinnedRunningRow?.textContent).not.toContain("任务创建于");
		// Pinned 副本也按任务实际状态显示运行角标，标题内不再画 In progress 标记。
		expect(pinnedRunningRow?.querySelector('[data-task-card-corner-status-indicator="running"]')).not.toBeNull();
		expect(pinnedRunningRow?.querySelector("[data-task-card-in-progress-column-status-marker]")).toBeNull();
		expect(pinnedRunningRow?.querySelector(".animate-spin")).toBeNull();
		act(() => clickTaskCardBodyTitle(pinnedRunningRow));
		expect(host.onOpenTaskInProject).toHaveBeenLastCalledWith("project-b", "running-pinned");
		expect(rowInPlaceExpansionState(queryRow("pinned", "running-pinned"))).toBe("expanded_in_place_by_hover");
		expect(section("running").querySelector('button[aria-expanded="true"]')).not.toBeNull();
		// Running 区与 Pinned 副本显示同一个运行角标。
		await movePointerFromRowToRow(queryRow("pinned", "running-pinned"), queryRow("running", "running-pinned"));
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		expect(
			queryRow("running", "running-pinned")
				?.querySelector("[data-task-card-corner-status-indicator=running]")
				?.getAttribute("data-task-card-corner-status-indicator"),
		).toBe("running");

		// 置顶的 Done 卡：本体卡上不可点，这里与精简行一样能打开。
		await movePointerFromRowToRow(queryRow("running", "running-pinned"), queryRow("pinned", "done-pinned"));
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		act(() => clickTaskCardBodyTitle(queryRow("pinned", "done-pinned")));
		expect(host.onOpenTaskInProject).toHaveBeenLastCalledWith("project-b", "done-pinned");

		// Backlog：原地打开编辑框（与点精简行同一条路径，不是卡体自己的编辑回调）。
		const recentFilters = recentFilterPanel();
		act(() =>
			[...recentFilters.querySelectorAll<HTMLButtonElement>('[aria-label="Filter recent tasks by stage"] button')]
				.find((button) => button.textContent === "All")
				?.click(),
		);
		await movePointerFromRowToRow(queryRow("pinned", "done-pinned"), queryRow("remaining", "backlog-task"));
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		expect(queryRow("remaining", "backlog-task")?.querySelector("time")?.dateTime).toBe(
			new Date(NOW_MS - DAY_MS).toISOString(),
		);
		act(() => clickTaskCardBodyTitle(queryRow("remaining", "backlog-task")));
		expect(host.onOpenBacklogTaskEditorInProject).toHaveBeenCalledWith("project-b", "backlog-task", NOW_MS - DAY_MS);
		expect(host.onOpenTaskInProject).not.toHaveBeenCalledWith("project-b", "backlog-task");

		// 固定展开的卡同样：单击立即打开；双击不进改标题（改标题走铅笔）。
		await act(async () => queryInListExpansionToggle(queryRow("pinned", "running-pinned"))?.click());
		const keptExpandedRunningRow = queryRow("running", "running-pinned");
		expect(rowInPlaceExpansionState(keptExpandedRunningRow)).toBe("kept_expanded_in_list");
		const openCallCountBeforeKeptCardClick = vi.mocked(host.onOpenTaskInProject).mock.calls.length;
		act(() => clickTaskCardBodyTitle(keptExpandedRunningRow));
		expect(vi.mocked(host.onOpenTaskInProject).mock.calls.length).toBe(openCallCountBeforeKeptCardClick + 1);
		act(() => {
			keptExpandedRunningRow
				?.querySelector("[data-task-card-title]")
				?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
		});
		expect(keptExpandedRunningRow?.querySelector("textarea")).toBeNull();
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		// 没有被延迟的第二次打开。
		expect(vi.mocked(host.onOpenTaskInProject).mock.calls.length).toBe(openCallCountBeforeKeptCardClick + 1);
	});

	it("hover 意图期间在行上按下鼠标：不再在按下与抬起之间把这一行换成卡片，这次点击照常打开任务", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
		const host = makeHost();
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const queryRecentRow = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		const rowMainButton = queryRecentRow()?.querySelector<HTMLButtonElement>("button");
		await act(async () => dispatchPointerMoveAtFreshCoordinates(rowMainButton));
		await act(async () => {
			vi.advanceTimersByTime(300);
			rowMainButton?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
			vi.advanceTimersByTime(300);
		});
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("compact_row");
		await act(async () => rowMainButton?.click());
		expect(host.onOpenTaskInProject).toHaveBeenCalledWith("project-b", "recent");
	});

	it("没等到意图就离开不展开", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
		act(() => root.render(<ViewingSystemPanel host={makeHost()} />));
		const queryRecentRow = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		await act(async () => dispatchPointerMoveAtFreshCoordinates(queryRecentRow()?.querySelector("button")));
		await act(async () => {
			vi.advanceTimersByTime(100);
		});
		await movePointerOutOfRow(queryRecentRow());
		await act(async () => {
			vi.advanceTimersByTime(400);
		});
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("compact_row");
		// 意图作废后预取用的隐藏卡片也撤掉。
		expect(queryRecentRow()?.querySelector('[data-testid="cross-project-task-switcher-full-task-card"]')).toBeNull();
	});

	it("触屏长按原地展开：紧随的那次行 click 被吞；长按后没有 click 落到行上时，「吞 click」标志不滞留到之后的点行", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
		const host = makeHost();
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const queryRecentRow = () =>
			section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
		const pressEscape = async () => {
			await act(async () => {
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
			});
		};

		// 原意图：长按展开后抬手紧随的 click（手指下已经换成了卡片，这里快照未到、是兜底首行）不当成「打开任务」。
		await longPressRowByTouchUntilExpandedInPlace(queryRecentRow()?.querySelector("button"));
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("expanded_in_place_by_hover");
		act(() => queryRecentRow()?.querySelector<HTMLElement>("[data-cross-project-task-switcher-row-title]")?.click());
		expect(host.onOpenTaskInProject).not.toHaveBeenCalled();
		await pressEscape();
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("compact_row");

		// 长按后浏览器没发 click → Esc 收起 → 再点行要照常打开任务。
		await longPressRowByTouchUntilExpandedInPlace(queryRecentRow()?.querySelector("button"));
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("expanded_in_place_by_hover");
		await pressEscape();
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("compact_row");
		await act(async () => queryRecentRow()?.querySelector<HTMLButtonElement>("button")?.click());
		expect(host.onOpenTaskInProject).toHaveBeenCalledWith("project-b", "recent");

		// 长按后没发 click、这一行还展开着，直接轻点另一行（新手势）也要照常打开任务。
		await longPressRowByTouchUntilExpandedInPlace(queryRecentRow()?.querySelector("button"));
		expect(rowInPlaceExpansionState(queryRecentRow())).toBe("expanded_in_place_by_hover");
		const warmRowMainButton = section("prompt-cache-warm").querySelector<HTMLButtonElement>(
			'[data-cross-project-task-switcher-task-id="warm"] button',
		);
		await act(async () => {
			dispatchTouchPointerEvent(warmRowMainButton, "pointerdown");
			dispatchTouchPointerEvent(warmRowMainButton, "pointerup");
			warmRowMainButton?.click();
		});
		expect(host.onOpenTaskInProject).toHaveBeenLastCalledWith("project-a", "warm");
	});

	it("App 常驻的 Esc 热键早于行展开在 document 上注册、对每次 Esc 都 preventDefault：没有弹窗时 Esc 仍收起 hover 展开的行", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		readTaskCardWithBoardColumnInWorkspace.mockReturnValue(new Promise(() => {}));
		// 模拟 use-app-hotkeys 的 useHotkeys("escape", …, { preventDefault: true })：react-hotkeys-hook 在应用启动时就于
		// document 上以 bubble 阶段注册（早于行展开时才注册的收起监听，同节点同阶段按注册顺序先跑），且在回调之前无条件
		// preventDefault。
		const preventDefaultOfEveryEscapeKeydownLikeAppEscapeHotkey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
			}
		};
		document.addEventListener("keydown", preventDefaultOfEveryEscapeKeydownLikeAppEscapeHotkey);
		try {
			act(() => root.render(<ViewingSystemPanel host={makeHost()} />));
			const queryRecentRow = () =>
				section("remaining").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="recent"]');
			await hoverRowUntilExpandedInPlace(queryRecentRow());
			expect(rowInPlaceExpansionState(queryRecentRow())).toBe("expanded_in_place_by_hover");

			const escapeKeydownWithoutAnyDialogOpen = new KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			});
			await act(async () => {
				document.body.dispatchEvent(escapeKeydownWithoutAnyDialogOpen);
			});
			// 前提：这次 Esc 确实已被「App 热键」preventDefault。
			expect(escapeKeydownWithoutAnyDialogOpen.defaultPrevented).toBe(true);
			expect(rowInPlaceExpansionState(queryRecentRow())).toBe("compact_row");
		} finally {
			document.removeEventListener("keydown", preventDefaultOfEveryEscapeKeydownLikeAppEscapeHotkey);
		}
	});

	it("当前项目的行 hover：原地展开的卡直接用宿主给的本页 board 与动作，不读服务端", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const onMoveToValidationTask = vi.fn();
		const host = makeHost();
		act(() =>
			root.render(
				<ViewingSystemPanel
					host={host}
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
											prompt: "warm",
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
						currentProjectTaskCardActionHandlers: { onMoveToValidationTask },
						currentProjectWorkspacePath: "/repos/project-a",
					}}
				/>,
			),
		);
		const queryWarmRow = () =>
			section("prompt-cache-warm").querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="warm"]');
		await hoverRowUntilExpandedInPlace(queryWarmRow());

		expect(readTaskCardWithBoardColumnInWorkspace).not.toHaveBeenCalled();
		expect(rowInPlaceExpansionState(queryWarmRow())).toBe("expanded_in_place_by_hover");
		expect(queryWarmRow()?.textContent).toContain("Warm task from the in-browser board");
		await act(async () =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				queryWarmRow(),
				'[aria-label="Move task to validation"]',
			)?.click(),
		);
		expect(onMoveToValidationTask).toHaveBeenCalledWith("warm");
	});

	it("hover 展开卡上弹出的原始 prompt 弹窗（portal 挂在 body 下、不在面板 DOM 里）：在弹窗里按下或按 Esc 不收起这一行，Copy 能复制；真正在面板外按下照旧收起", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const previousClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		try {
			const host = makeHost();
			act(() =>
				root.render(
					<ViewingSystemPanel
						host={host}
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
					/>,
				),
			);
			const queryWarmRow = () =>
				section("prompt-cache-warm").querySelector<HTMLElement>(
					'[data-cross-project-task-switcher-task-id="warm"]',
				);
			const queryOriginalPromptDialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
			await hoverRowUntilExpandedInPlace(queryWarmRow());
			expect(rowInPlaceExpansionState(queryWarmRow())).toBe("expanded_in_place_by_hover");

			await act(async () =>
				queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
					queryWarmRow(),
					'[aria-label="View original prompt"]',
				)?.click(),
			);
			const originalPromptDialog = queryOriginalPromptDialog();
			expect(originalPromptDialog?.textContent).toContain("Original prompt of the warm task");
			expect(container.contains(originalPromptDialog)).toBe(false);

			// 先按下再 click，与真实浏览器同序：按下若把这一行收起，卡体连同弹窗卸载，click 就落空。
			const copyButton = [...(originalPromptDialog?.querySelectorAll("button") ?? [])].find(
				(button) => button.textContent?.trim() === "Copy prompt",
			);
			await act(async () => {
				copyButton?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
			});
			expect(rowInPlaceExpansionState(queryWarmRow())).toBe("expanded_in_place_by_hover");
			expect(queryOriginalPromptDialog()).not.toBeNull();
			await act(async () => copyButton?.click());
			expect(writeText).toHaveBeenCalledExactlyOnceWith("Original prompt of the warm task");

			// Esc 只关最上层的弹窗：弹窗关掉，hover 展开的这一行不跟着收起。与真实焦点一致，Esc 派发到弹窗内获得焦点的
			// 元素上（Radix 把焦点困在 role=dialog 的 Content 里）。
			const elementFocusedInsideOriginalPromptDialog = document.activeElement;
			expect(queryOriginalPromptDialog()?.contains(elementFocusedInsideOriginalPromptDialog)).toBe(true);
			await act(async () => {
				elementFocusedInsideOriginalPromptDialog?.dispatchEvent(
					new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
				);
			});
			expect(queryOriginalPromptDialog()).toBeNull();
			expect(rowInPlaceExpansionState(queryWarmRow())).toBe("expanded_in_place_by_hover");

			await act(async () => {
				document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
			});
			expect(rowInPlaceExpansionState(queryWarmRow())).toBe("compact_row");
		} finally {
			if (previousClipboardDescriptor) {
				Object.defineProperty(navigator, "clipboard", previousClipboardDescriptor);
			} else {
				Reflect.deleteProperty(navigator, "clipboard");
			}
		}
	});

	it("对非当前项目的卡取消置顶走 runtime；当前项目的卡走浏览器既有链路", async () => {
		const host = makeHost();
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const unpinOtherProject = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			section("pinned"),
			'[aria-label="Unpin from Pinboard"]',
		);
		await act(async () => unpinOtherProject?.click());
		// 与当前项目同一个 taskCardAction 命令，只是不带 overlay。
		expect(setTaskPinboardPinStateOfTaskCardInWorkspace).toHaveBeenCalledWith("project-b", {
			taskPinboardPinAction: "unpin_task_card",
			taskId: "recent",
			boardMutationInitiator: "web_ui_user_gesture",
		});

		const pinCurrentProject = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			section("prompt-cache-warm"),
			'[aria-label="Pin to Pinboard"]',
		);
		act(() => pinCurrentProject?.click());
		expect(host.onRequestPinCurrentProjectTaskToTaskPinboard).toHaveBeenCalledWith("warm");
	});

	it("扩展时间窗后取消置顶的旧任务不再按快照留在 Pinned；扩展期间随 30 秒 tick 刷新快照，收敛到新状态", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const olderThanBroadcastActivityHorizon = { taskDescriptionLastUpdatedAt: NOW_MS - 20 * DAY_MS };
		const oldPinnedEntry = makeEntry("old-pinned", {
			...olderThanBroadcastActivityHorizon,
			pinnedToTaskPinboardAt: 1,
		});
		const snapshotContaining = (entry: RuntimeCrossProjectTaskSwitcherEntry) => ({
			activityHorizonMs: EXTENDED_ACTIVITY_HORIZON_MS,
			projects: [{ workspaceId: "project-b", crossProjectTaskSwitcherEntries: [entry] }],
		});
		fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon.mockResolvedValue(
			snapshotContaining(oldPinnedEntry),
		);
		const hostWithBroadcastEntries = (entries: RuntimeCrossProjectTaskSwitcherEntry[]) =>
			makeHost({ projects: [makeProject("project-a", []), makeProject("project-b", entries)] });

		act(() => root.render(<ViewingSystemPanel host={hostWithBroadcastEntries([oldPinnedEntry])} />));
		expect(fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon).not.toHaveBeenCalled();
		await chooseActivityWindowInViewControls("30 天");
		expect(rowTaskIds(section("pinned"))).toEqual(["old-pinned"]);
		expect(fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon).toHaveBeenCalledTimes(1);

		// 取消置顶：旧卡滑出广播取景范围，广播里不再有它；快照里它仍是置顶态，不得补回。
		act(() => root.render(<ViewingSystemPanel host={hostWithBroadcastEntries([])} />));
		expect(container.querySelector('[data-testid="cross-project-task-switcher-section-pinned"]')).toBeNull();
		expect(rowTaskIds(section("remaining"))).toEqual([]);

		// 下一个 tick 重新拉快照：它以未置顶的旧任务身份由快照补回剩余区。
		fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon.mockResolvedValue(
			snapshotContaining({ ...oldPinnedEntry, pinnedToTaskPinboardAt: null }),
		);
		await act(async () => {
			vi.advanceTimersByTime(30_000);
		});
		expect(fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon).toHaveBeenCalledTimes(2);
		expect(container.querySelector('[data-testid="cross-project-task-switcher-section-pinned"]')).toBeNull();
		expect(rowTaskIds(section("remaining"))).toEqual(["old-pinned"]);
	});
	// 两种分组走同一份代码（docs/viewing-system-scope-grouping-and-activity-window.md 铁律）：下面的契约对两种分组逐条成立，
	// 只有「review 列任务的主分区是哪个」与「分区顺序」这两项随分组取值不同。
	describe.each([
		{
			groupingMode: "action_grouping" as const,
			mainSectionOfReviewTask: "remaining" as const,
			expectedRenderedSectionOrder: [
				"pinned",
				"running",
				"prompt_cache_warm",
				"remaining",
				"shelved",
				"peer_moved_out",
			] satisfies ViewingSystemSectionId[],
		},
		{
			groupingMode: "task_stage_grouping" as const,
			mainSectionOfReviewTask: "review" as const,
			expectedRenderedSectionOrder: [
				"pinned",
				"backlog",
				"in_progress",
				"review",
				"validation",
				"trash",
				"shelved",
				"peer_moved_out",
			] satisfies ViewingSystemSectionId[],
		},
	])("两种分组同一契约：$groupingMode", ({ groupingMode, mainSectionOfReviewTask, expectedRenderedSectionOrder }) => {
		const testIdSuffixOf = (sectionId: ViewingSystemSectionId) => sectionId.replaceAll("_", "-");
		const sectionById = (sectionId: ViewingSystemSectionId) => section(testIdSuffixOf(sectionId));
		const titleOf = (sectionId: ViewingSystemSectionId) => VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId].title;
		const headerToggleOf = (sectionId: ViewingSystemSectionId) =>
			sectionById(sectionId).querySelector<HTMLButtonElement>(
				`button[aria-label="收起 ${titleOf(sectionId)}"], button[aria-label="展开 ${titleOf(sectionId)}"]`,
			);
		const rowButtonOf = (sectionId: ViewingSystemSectionId, taskId: string) =>
			sectionById(sectionId).querySelector<HTMLButtonElement>(
				`[data-cross-project-task-switcher-task-id="${taskId}"] button:not([aria-expanded])`,
			);
		const movedOutTransfer = {
			role: "releasing_to_peer_instance" as const,
			claimId: "33333333-3333-4333-8333-333333333333",
			claimingPeerInstance: { persistentKanbanInstanceId: "m2instance01", displayName: "M2", grantId: "g" },
			phase: "released" as const,
			busyStrategy: "wait_until_ready" as const,
			requestedAtEpochMs: NOW_MS - 60_000,
			lastChangedAtEpochMs: NOW_MS - 60_000,
		};

		beforeEach(() => {
			window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingModeAllProjects, groupingMode);
			window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingModeSingleProject, groupingMode);
		});

		it("分区按分组声明的顺序渲染；Pinned 是副本、Shelved 与已迁出独占且按声明默认收起", () => {
			const host = makeHost({
				projects: [
					makeProject("project-a", [
						makeEntry("running-task", {
							columnId: "in_progress",
							turnOwner: "agent",
							liveness: "live",
							lastOutputAt: NOW_MS - 1_000,
						}),
						makeEntry("review-pinned", { columnId: "review", pinnedToTaskPinboardAt: 1 }),
						makeEntry("backlog-task", { columnId: "backlog" }),
						makeEntry("done-task", { columnId: "trash" }),
						// 搁置优先于原 Stage 与 Pinned。
						makeEntry("shelved-task", {
							columnId: "review",
							pinnedToTaskPinboardAt: 2,
							taskShelvingState: { isShelved: true, lastChangedAt: NOW_MS - 1_000 },
						}),
						makeEntry("moved-out-task", {
							columnId: "review",
							pinnedToTaskPinboardAt: 3,
							taskPeerInstanceOwnershipTransfer: movedOutTransfer,
						}),
					]),
				],
				focusedTaskInProject: null,
			});
			act(() => root.render(<ViewingSystemPanel host={host} />));
			expect(
				container
					.querySelector('[data-cross-project-focused-task-visibility-panel=""]')
					?.getAttribute("data-viewing-system-grouping-mode"),
			).toBe(groupingMode);
			const renderedSectionIds = [
				...new Set(
					[...container.querySelectorAll<HTMLElement>("[data-viewing-system-section-id]")].map(
						(element) => element.dataset.viewingSystemSectionId,
					),
				),
			];
			expect(renderedSectionIds).toEqual(expectedRenderedSectionOrder);
			// Pinned 副本在面板顶部自己的限高滚动区，不随主滚动区滚走；主分区都在主滚动区里。
			const panelScrollContainer = container.querySelector(
				'[data-testid="cross-project-recently-active-task-switcher-panel"]',
			);
			expect(panelScrollContainer?.contains(sectionById("pinned"))).toBe(false);
			for (const sectionId of expectedRenderedSectionOrder.slice(1)) {
				expect(panelScrollContainer?.contains(sectionById(sectionId)), sectionId).toBe(true);
			}

			// Pinned 是副本：同一任务也在它的主分区里；搁置与已迁出的置顶卡不进 Pinned。
			expect(rowTaskIds(sectionById("pinned"))).toEqual(["review-pinned"]);
			expect(rowTaskIds(sectionById(mainSectionOfReviewTask))).toContain("review-pinned");
			for (const sectionId of expectedRenderedSectionOrder) {
				if (sectionId === "shelved" || sectionId === "peer_moved_out") continue;
				expect(rowTaskIds(sectionById(sectionId)), sectionId).not.toContain("shelved-task");
				expect(rowTaskIds(sectionById(sectionId)), sectionId).not.toContain("moved-out-task");
			}

			// 默认展开态只按分区呈现声明决定，不按分组分支。
			for (const sectionId of expectedRenderedSectionOrder) {
				const presentation = VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId];
				if (!presentation.isCollapsible) continue;
				expect(headerToggleOf(sectionId)?.getAttribute("aria-expanded"), sectionId).toBe(
					String(presentation.defaultExpanded),
				);
			}
			expect(rowTaskIds(sectionById("shelved"))).toEqual([]);
			expect(rowTaskIds(sectionById("peer_moved_out"))).toEqual([]);
			act(() => headerToggleOf("shelved")?.click());
			act(() => headerToggleOf("peer_moved_out")?.click());
			expect(rowTaskIds(sectionById("shelved"))).toEqual(["shelved-task"]);
			expect(rowTaskIds(sectionById("peer_moved_out"))).toEqual(["moved-out-task"]);
		});

		it("点行打开：主分区与 Pinned 行走宿主的跨项目打开，Pinned 行展开收起的主分区；Backlog 行原地打开编辑框", () => {
			presetSectionExpanded({ [mainSectionOfReviewTask]: false });
			const host = makeHost({
				projects: [
					makeProject("project-a", []),
					makeProject("project-b", [
						makeEntry("review-pinned", { columnId: "review", pinnedToTaskPinboardAt: 2 }),
						makeEntry("backlog-pinned", { columnId: "backlog", pinnedToTaskPinboardAt: 1 }),
					]),
				],
				focusedTaskInProject: null,
				onOpenBacklogTaskEditorInProject: vi.fn(),
			});
			act(() => root.render(<ViewingSystemPanel host={host} />));
			expect(headerToggleOf(mainSectionOfReviewTask)?.getAttribute("aria-expanded")).toBe("false");
			expect(rowTaskIds(sectionById(mainSectionOfReviewTask))).toEqual([]);

			act(() => rowButtonOf("pinned", "review-pinned")?.click());
			expect(host.onOpenTaskInProject).toHaveBeenLastCalledWith("project-b", "review-pinned");
			// 主分区那一行被展开出来（跳过去由隔离浏览器覆盖滚动几何）。
			expect(headerToggleOf(mainSectionOfReviewTask)?.getAttribute("aria-expanded")).toBe("true");
			expect(rowTaskIds(sectionById(mainSectionOfReviewTask))).toContain("review-pinned");

			act(() => rowButtonOf(mainSectionOfReviewTask, "review-pinned")?.click());
			expect(host.onOpenTaskInProject).toHaveBeenCalledTimes(2);
			expect(host.onOpenTaskInProject).toHaveBeenLastCalledWith("project-b", "review-pinned");

			act(() => rowButtonOf("pinned", "backlog-pinned")?.click());
			expect(host.onOpenBacklogTaskEditorInProject).toHaveBeenCalledWith(
				"project-b",
				"backlog-pinned",
				NOW_MS - 60 * 60_000,
			);
			expect(host.onOpenTaskInProject).not.toHaveBeenCalledWith("project-b", "backlog-pinned");
		});

		it("焦点任务：主分区收起时只保留它这一行作唯一定位源（优先于 Pinned 副本），不改收起偏好", () => {
			presetSectionExpanded({ [mainSectionOfReviewTask]: false });
			const host = makeHost({
				projects: [
					makeProject("project-a", [
						makeEntry("focused", { columnId: "review", pinnedToTaskPinboardAt: 1 }),
						makeEntry("sibling", { columnId: "review" }),
					]),
				],
				focusedTaskInProject: { workspaceId: "project-a", taskId: "focused" },
			});
			renderFocusedTask("focused", "review", host);
			expect(headerToggleOf(mainSectionOfReviewTask)?.getAttribute("aria-expanded")).toBe("false");
			expect(rowTaskIds(sectionById(mainSectionOfReviewTask))).toEqual(["focused"]);
			expect(
				container.querySelectorAll('[data-cross-project-focused-task-scroll-anchor="project-a:focused"]'),
			).toHaveLength(1);
			expect(
				sectionById(mainSectionOfReviewTask).querySelector(
					'[data-cross-project-focused-task-scroll-anchor="project-a:focused"]',
				),
			).not.toBeNull();
			expect(rowTaskIds(sectionById("pinned"))).toEqual(["focused"]);
			expect(sectionById("pinned").querySelector("[data-cross-project-focused-task-scroll-anchor]")).toBeNull();
			expect(container.querySelector("[data-cross-project-focused-task-outside-sections]")).toBeNull();
			expect(sectionExpandedOverrides()[mainSectionOfReviewTask]).toBe(false);
		});

		it.each(["pinTop", "pinBottom"] as const)(
			"焦点行滚出视口（%s）时在主分区的 rail 条目里给 Sticky 副本，定位锚点仍唯一",
			(edge) => {
				stickyLayout.edge = edge;
				const host = makeHost({
					projects: [makeProject("project-a", [makeEntry("focused", { columnId: "review" })])],
					focusedTaskInProject: { workspaceId: "project-a", taskId: "focused" },
				});
				renderFocusedTask("focused", "review", host);
				const railEntry = container.querySelector<HTMLElement>(
					`[data-focus-view-group-header-rail-entry="${mainSectionOfReviewTask}"]`,
				);
				const sticky = railEntry?.querySelector<HTMLElement>(
					`[data-cross-project-focused-task-sticky-edge="${edge === "pinTop" ? "top" : "bottom"}"]`,
				);
				expect(sticky).not.toBeNull();
				expect(rowTaskIds(sticky!)).toEqual(["focused"]);
				expect(
					container.querySelectorAll('[data-cross-project-focused-task-scroll-anchor="project-a:focused"]'),
				).toHaveLength(1);
				expect(sticky?.querySelector("[data-cross-project-focused-task-scroll-anchor]")).toBeNull();
			},
		);

		it("折叠状态按分区 ID 持久化，跨重新挂载保留", () => {
			const host = makeHost({
				projects: [
					makeProject("project-a", [
						makeEntry("review-task", { columnId: "review" }),
						makeEntry("shelved-task", {
							columnId: "review",
							taskShelvingState: { isShelved: true, lastChangedAt: NOW_MS - 1_000 },
						}),
					]),
				],
				focusedTaskInProject: null,
			});
			act(() => root.render(<ViewingSystemPanel host={host} />));
			act(() => headerToggleOf(mainSectionOfReviewTask)?.click());
			act(() => headerToggleOf("shelved")?.click());
			expect(sectionExpandedOverrides()).toMatchObject({ [mainSectionOfReviewTask]: false, shelved: true });

			act(() => root.render(<div />));
			act(() => root.render(<ViewingSystemPanel host={host} />));
			expect(headerToggleOf(mainSectionOfReviewTask)?.getAttribute("aria-expanded")).toBe("false");
			expect(rowTaskIds(sectionById(mainSectionOfReviewTask))).toEqual([]);
			expect(headerToggleOf("shelved")?.getAttribute("aria-expanded")).toBe("true");
			expect(rowTaskIds(sectionById("shelved"))).toEqual(["shelved-task"]);
		});

		it.each([true, false])(
			"头部工具栏：侧栏按钮 → 新任务 → 已删除 Task → Projects 筛选 → View 控件，固定在滚动区外、位于所有分区之前（All projects=%s）",
			(isBoardScopeAllProjectsSelected) => {
				const host = makeHost({
					isBoardScopeAllProjectsSelected,
					focusedTaskInProject: null,
					onRequestCreateTaskInBoardScope: vi.fn(),
				});
				const onOpenPermanentlyDeletedTaskHistory = vi.fn();
				act(() =>
					root.render(
						<ViewingSystemPanel
							host={host}
							onOpenPermanentlyDeletedTaskHistory={onOpenPermanentlyDeletedTaskHistory}
							sidebarVisibilityButton={
								<DesktopSidebarVisibilityButton
									side="left"
									label="任务列表"
									isHidden={false}
									compact
									onToggle={() => {}}
								/>
							}
						/>,
					),
				);
				const toolbar = container.querySelector<HTMLElement>('[data-testid="viewing-system-panel-toolbar"]')!;
				const createButton = toolbar.querySelector<HTMLButtonElement>('button[aria-label="新任务"]')!;
				const hideButton = toolbar.querySelector('[aria-label="隐藏任务列表"]');
				const projectFilter = toolbar.querySelector('[data-testid="viewing-system-project-device-filter"]');
				const viewControls = toolbar.querySelector('[data-testid="viewing-system-view-controls"]');
				const historyButton = toolbar.querySelector<HTMLButtonElement>('[aria-label="已删除 Task"]');
				const historyIcon = historyButton?.querySelector("svg");
				expect(hideButton).not.toBeNull();
				expect(viewControls).not.toBeNull();
				expect(historyButton).not.toBeNull();
				expect(createButton.className).toContain("h-6");
				expect(historyButton?.className).toContain("h-6");
				expect(historyButton?.className).toContain("shrink-0");
				expect(historyIcon?.getAttribute("width")).toBe("14");
				expect(historyIcon?.getAttribute("height")).toBe("14");
				if (isBoardScopeAllProjectsSelected) expect(projectFilter).not.toBeNull();
				const follows = (earlier: Element | null, later: Element | null) =>
					Boolean(earlier && later && earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);
				expect(follows(hideButton, createButton)).toBe(true);
				expect(follows(createButton, historyButton)).toBe(true);
				expect(follows(historyButton, viewControls)).toBe(true);
				const creationFilter = toolbar.querySelector('[data-testid="viewing-system-creation-filter"]');
				expect(follows(creationFilter, viewControls)).toBe(true);
				if (isBoardScopeAllProjectsSelected) expect(follows(projectFilter, creationFilter)).toBe(true);
				const scrollContainer = container.querySelector(
					'[data-testid="cross-project-recently-active-task-switcher-panel"]',
				);
				expect(scrollContainer?.contains(createButton)).toBe(false);
				// 单项目范围下默认宿主的置顶任务（project-b）不在范围内，没有 Pinned：取第一个渲染的分区。
				expect(follows(createButton, container.querySelector("[data-viewing-system-section-id]"))).toBe(true);
				act(() => createButton.click());
				act(() => historyButton?.click());
				expect(host.onRequestCreateTaskInBoardScope).toHaveBeenCalledTimes(1);
				expect(onOpenPermanentlyDeletedTaskHistory).toHaveBeenCalledTimes(1);

				act(() => root.render(<ViewingSystemPanel host={host} showsCreateTaskButton={false} />));
				expect(container.querySelector('button[aria-label="新任务"]')).toBeNull();
			},
		);

		describe("单项目范围 = 当前项目所在的同源组", () => {
			const peerM2 = {
				persistentKanbanInstanceId: "m2m2m2m2m2m2",
				displayName: "M2",
				reachabilityStatus: "reachable" as const,
				lastSuccessfulReadAtEpochMs: 1,
			};
			const sameRepositoryProjects = (): RuntimeProjectSummary[] => [
				{
					...makeProject("project-a", [makeEntry("local-task", { columnId: "review" })]),
					gitRemoteOriginUrl: "git@github.com:org/shared.git",
				},
				{
					...makeProject("m2m2m2m2m2m2~shared", [makeEntry("peer-task", { columnId: "review" })]),
					gitRemoteOriginUrl: "https://github.com/org/shared",
					owningPeerKanbanInstance: peerM2,
				},
				{
					...makeProject("project-other", [makeEntry("other-task", { columnId: "review" })]),
					gitRemoteOriginUrl: "git@github.com:org/other.git",
				},
			];
			const scopedHost = (overrides: Partial<CrossProjectRecentlyActiveTaskSwitcherHostContextValue> = {}) =>
				makeHost({
					projects: sameRepositoryProjects(),
					currentProjectId: "project-a",
					isBoardScopeAllProjectsSelected: false,
					focusedTaskInProject: null,
					...overrides,
				});

			it("收本机与其他设备上的同源成员，不收别的项目；切范围只改取哪些项目、不改分组；打开另一台设备的卡不翻转范围", () => {
				act(() => root.render(<ViewingSystemPanel host={scopedHost()} />));
				expect([...rowTaskIds(sectionById(mainSectionOfReviewTask))].sort()).toEqual(["local-task", "peer-task"]);

				act(() => root.render(<ViewingSystemPanel host={scopedHost({ isBoardScopeAllProjectsSelected: true })} />));
				expect([...rowTaskIds(sectionById(mainSectionOfReviewTask))].sort()).toEqual([
					"local-task",
					"other-task",
					"peer-task",
				]);
				expect(
					container
						.querySelector('[data-cross-project-focused-task-visibility-panel=""]')
						?.getAttribute("data-viewing-system-grouping-mode"),
				).toBe(groupingMode);

				// 当前项目换成同源组里另一台设备的成员：范围仍是这个同源组。
				act(() =>
					root.render(<ViewingSystemPanel host={scopedHost({ currentProjectId: "m2m2m2m2m2m2~shared" })} />),
				);
				expect([...rowTaskIds(sectionById(mainSectionOfReviewTask))].sort()).toEqual(["local-task", "peer-task"]);
			});

			it("设备 chip 排除某台设备后，它的任务从所有分区消失；排除集按标签页持久化", () => {
				act(() =>
					root.render(
						<ViewingSystemPanel
							host={scopedHost({
								projects: sameRepositoryProjects().map((project) =>
									project.id === "m2m2m2m2m2m2~shared"
										? {
												...project,
												crossProjectTaskSwitcherEntries: [
													makeEntry("peer-task", { columnId: "review", pinnedToTaskPinboardAt: 1 }),
												],
											}
										: project,
								),
							})}
						/>,
					),
				);
				expect(rowTaskIds(sectionById("pinned"))).toEqual(["peer-task"]);
				const peerChip = container.querySelector<HTMLButtonElement>(
					'[data-viewing-system-project-device-filter-member="m2m2m2m2m2m2~shared"] button',
				);
				expect(peerChip).not.toBeNull();
				act(() => peerChip?.click());
				expect(rowTaskIds(sectionById(mainSectionOfReviewTask))).toEqual(["local-task"]);
				expect(container.querySelector('[data-testid="cross-project-task-switcher-section-pinned"]')).toBeNull();
				expect(window.sessionStorage.getItem(LocalStorageKey.ViewingSystemExcludedWorkspaceIds)).toBe(
					'["m2m2m2m2m2m2~shared"]',
				);
			});
		});
	});

	it("Focus View 顶栏展示真实运行数胶囊并支持一键聚焦 Running；安静运行、合法后台等待与中途打断分层呈现", () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingModeAllProjects, "action_grouping");
		const host = makeHost({
			projects: [
				makeProject("project-a", [
					makeEntry("active-run", {
						columnId: "in_progress",
						turnOwner: "agent",
						liveness: "live",
						lastConversationProgressObservation: {
							observedAtMs: NOW_MS - 30_000,
							evidenceKind: "agent_lifecycle_hook_event",
						},
					}),
					makeEntry("bg-waiting", {
						columnId: "in_progress",
						turnOwner: "agent",
						liveness: "live",
						agentProcessStartedAt: NOW_MS - 30 * 60_000,
						lastConversationProgressObservation: {
							observedAtMs: NOW_MS - 25 * 60_000,
							evidenceKind: "agent_lifecycle_hook_event",
						},
						activeBackgroundWork: {
							runningTaskCount: 1,
							runningSubagentCount: 0,
							pendingInputCount: 0,
							inFlightToolCallCount: 0,
							hasLiveShellToolProcess: false,
						},
					}),
					makeEntry("quiet-run", {
						columnId: "validation",
						turnOwner: "agent",
						liveness: "live",
						agentProcessStartedAt: NOW_MS - 30 * 60_000,
						lastConversationProgressObservation: {
							observedAtMs: NOW_MS - 25 * 60_000,
							evidenceKind: "agent_lifecycle_hook_event",
						},
					}),
					makeEntry("mid-interrupted", {
						columnId: "in_progress",
						turnOwner: "user",
						liveness: "interrupted",
						userTurnKind: "interrupted",
						lastMainAgentConversationModelRequestDispatchObservation: {
							observedAtMs: NOW_MS - 60_000,
							evidenceKind: "post_tool_use_hook_event",
						},
					}),
				]),
			],
		});
		act(() => root.render(<ViewingSystemPanel host={host} />));

		// Focus View 工具栏的实时运行数胶囊：3 live（无障碍标签含 2 活跃 / 1 静默；bg-waiting 受合法后台等待豁免，不计为静默）。
		const livePill = container.querySelector<HTMLButtonElement>(
			'[data-testid="viewing-system-panel-live-running-pill"]',
		);
		expect(livePill).not.toBeNull();
		expect(livePill?.textContent).toContain("3 live");
		expect(livePill?.getAttribute("aria-label")).toContain("2 活跃");
		expect(livePill?.getAttribute("aria-label")).toContain("1 静默");
		// Running 在 Focus View 默认收起；点击 live 胶囊应直接展开并定位。
		expect(container.querySelector('[data-cross-project-task-switcher-task-id="bg-waiting"]')).toBeNull();
		act(() => livePill?.click());

		// Running 分区先排活跃与后台等待，再排安静运行；安静运行带静默提示，后台等待带后台提示而不标静默。
		const runningSections = container.querySelectorAll<HTMLElement>(
			'[data-testid="cross-project-task-switcher-section-running"]',
		);
		expect(runningSections.length).toBeGreaterThan(0);
		expect(runningSections[0]?.querySelector('[title*="2 活跃运行，1 静默"]')).not.toBeNull();
		const bgRow = container.querySelector('[data-cross-project-task-switcher-task-id="bg-waiting"]');
		const notice = bgRow?.querySelector("[data-task-card-legal-background-work-notice]");
		expect(notice?.textContent).toBe("×1");
		expect(notice?.getAttribute("aria-label")).toBe("后台任务运行中 (1)");
		expect(notice?.getAttribute("title")).toContain("后台任务运行中 (1)");
		expect(
			bgRow
				?.querySelector("[data-cross-project-task-switcher-compact-row-open-task]")
				?.getAttribute("aria-description"),
		).toBe("后台任务运行中 (1)");
		expect(bgRow?.querySelector("[data-task-card-running-quiet-notice]")).toBeNull();
		const quietRow = container.querySelector('[data-cross-project-task-switcher-task-id="quiet-run"]');
		expect(quietRow?.querySelector("[data-task-card-running-quiet-notice]")?.getAttribute("aria-label")).toMatch(
			/静默 25\.\dm/,
		);

		// 中途打断独立落入 Interrupted 分区，绝不进缓存仍热分区。
		const interruptedSection = container.querySelector<HTMLElement>(
			'[data-testid="cross-project-task-switcher-section-interrupted"]',
		);
		expect(interruptedSection).not.toBeNull();
		expect(interruptedSection?.querySelector("[data-task-card-interrupted-notice]")?.getAttribute("aria-label")).toBe(
			"工作中途被打断",
		);
		expect(rowTaskIds(section("prompt-cache-warm"))).toEqual([]);
	});

	it("Stage 分组头在行内与顶轨孪生同步显示 live 与 interrupted 分解计数", () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingModeSingleProject, "task_stage_grouping");
		stickyLayout.edge = "pinTop";
		const host = makeHost({
			isBoardScopeAllProjectsSelected: false,
			focusedTaskInProject: { workspaceId: "project-a", taskId: "in-prog-live" },
			projects: [
				makeProject("project-a", [
					makeEntry("in-prog-live", {
						columnId: "in_progress",
						turnOwner: "agent",
						liveness: "live",
						lastConversationProgressObservation: {
							observedAtMs: NOW_MS - 30_000,
							evidenceKind: "agent_lifecycle_hook_event",
						},
					}),
					makeEntry("in-prog-interrupted", {
						columnId: "in_progress",
						turnOwner: "user",
						liveness: "interrupted",
						userTurnKind: "interrupted",
					}),
				]),
			],
		});
		act(() => root.render(<ViewingSystemPanel host={host} />));
		const inProgressHeader = container.querySelector<HTMLElement>(
			'[data-testid="cross-project-task-switcher-section-in-progress"]',
		);
		expect(inProgressHeader?.querySelector('[data-stage-section-running-count="1"]')).not.toBeNull();
		expect(inProgressHeader?.querySelector('[data-stage-section-interrupted-count="1"]')).not.toBeNull();
	});
});

describe("collectViewingSystemEntriesInProjects", () => {
	// 超出广播 7 天取景窗、但仍在 30 天扩展窗内的「最后被碰」时刻。
	const OLDER_THAN_BROADCAST_ACTIVITY_HORIZON = { taskDescriptionLastUpdatedAt: NOW_MS - 20 * DAY_MS };

	it("广播条目优先，扩展时间窗的快照只补广播取景范围外的旧任务；不可用项目整体剔除", () => {
		const unavailableProject: RuntimeProjectSummary = {
			...makeProject("project-gone", [makeEntry("x")]),
			availability: { status: "unavailable", reason: "project_path_missing" },
		};
		const entries = collectViewingSystemEntriesInProjects(
			[makeProject("project-a", [makeEntry("fresh", { title: "fresh title" })]), unavailableProject],
			{
				activityHorizonMs: EXTENDED_ACTIVITY_HORIZON_MS,
				projects: [
					{
						workspaceId: "project-a",
						crossProjectTaskSwitcherEntries: [
							makeEntry("fresh", { title: "stale title" }),
							makeEntry("older", OLDER_THAN_BROADCAST_ACTIVITY_HORIZON),
						],
					},
					{
						workspaceId: "project-gone",
						crossProjectTaskSwitcherEntries: [makeEntry("y", OLDER_THAN_BROADCAST_ACTIVITY_HORIZON)],
					},
				],
			},
			NOW_MS,
		);
		expect(entries.map(({ workspaceId, entry }) => [workspaceId, entry.taskId, entry.title])).toEqual([
			["project-a", "fresh", "fresh title"],
			["project-a", "older", "Title older"],
		]);
	});

	it("快照里落在广播取景范围内却不在广播里的条目已失效（取消置顶 / 结案 / 已删除），不按旧状态补回", () => {
		const entries = collectViewingSystemEntriesInProjects(
			// 广播里已经没有这些任务：旧置顶卡被取消置顶后滑出取景范围；最近碰过的卡被结案 或删除。
			[makeProject("project-a", [])],
			{
				activityHorizonMs: EXTENDED_ACTIVITY_HORIZON_MS,
				projects: [
					{
						workspaceId: "project-a",
						crossProjectTaskSwitcherEntries: [
							// 快照时是置顶的旧卡（review 列）；此后被取消置顶，或取消置顶并结案。
							makeEntry("unpinned-or-unpinned-and-moved-to-done-since-snapshot", {
								...OLDER_THAN_BROADCAST_ACTIVITY_HORIZON,
								pinnedToTaskPinboardAt: 1,
							}),
							makeEntry("moved-to-done-or-deleted-since-snapshot"),
							makeEntry("agent-holding-turn-at-snapshot-since-deleted", {
								...OLDER_THAN_BROADCAST_ACTIVITY_HORIZON,
								turnOwner: "agent",
								liveness: "live",
							}),
							makeEntry("older-outside-broadcast-activity-scope", OLDER_THAN_BROADCAST_ACTIVITY_HORIZON),
						],
					},
				],
			},
			NOW_MS,
		);
		expect(entries.map(({ entry }) => entry.taskId)).toEqual(["older-outside-broadcast-activity-scope"]);
	});
});

describe("collectUnreadHandoffEntryKeysFromNotificationLog", () => {
	it("只收 visitedAt 为空的条目，键带 workspaceId", () => {
		const keys = collectUnreadHandoffEntryKeysFromNotificationLog({
			"project-a": [
				{ id: "1", workspaceId: "project-a", taskId: "t1", visitedAt: null } as never,
				{ id: "2", workspaceId: "project-a", taskId: "t2", visitedAt: 5 } as never,
			],
		});
		expect([...keys]).toEqual(["project-a:t1"]);
	});
});
