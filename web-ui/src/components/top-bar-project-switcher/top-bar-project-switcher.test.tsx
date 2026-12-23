import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	TopBarProjectSwitcher,
	type TopBarProjectSwitcherState,
} from "@/components/top-bar-project-switcher/top-bar-project-switcher";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ProjectNumericSlotGroupNumber } from "@/hooks/use-project-numeric-slot-group-assignments";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";

function createProject(overrides: Partial<RuntimeProjectSummary> & { id: string }): RuntimeProjectSummary {
	return {
		name: overrides.id,
		path: `/repos/${overrides.id}`,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		...overrides,
	};
}

const PROJECT_ALPHA = createProject({ id: "alpha" });
const PROJECT_BRAVO = createProject({ id: "bravo" });
const PROJECT_CHARLIE = createProject({
	id: "charlie",
	availability: { status: "unavailable", reason: "project_path_missing" },
});

function createSwitcherState(overrides: Partial<TopBarProjectSwitcherState> = {}): TopBarProjectSwitcherState {
	return {
		projects: [PROJECT_ALPHA, PROJECT_BRAVO, PROJECT_CHARLIE],
		currentProjectId: "alpha",
		navigationCurrentProjectId: "alpha",
		// bravo 最近访问，其次 charlie，最后 alpha。
		lastVisitedEpochMsByProjectId: { alpha: 1_000, bravo: 3_000, charlie: 2_000 },
		numericSlotGroupNumberByProjectId: new Map<string, ProjectNumericSlotGroupNumber>(),
		isProjectListLoading: false,
		isProjectSwitching: false,
		onSelectProject: () => {},
		onAddProject: () => {},
		onAssignProjectToNumericSlotGroupNumber: () => {},
		onClearNumericSlotGroupNumber: () => {},
		selectedBoardOrSingleProjectScope: "single_project_scope",
		onSelectBoardScopeAllProjects: () => {},
		...overrides,
	};
}

function queryTrigger(): HTMLButtonElement | null {
	return document.body.querySelector<HTMLButtonElement>('[data-testid="top-bar-project-switcher-trigger"]');
}

function queryRowProjectIds(): string[] {
	return Array.from(document.body.querySelectorAll('[data-testid="project-switcher-table-row"]')).map(
		(row) => row.getAttribute("data-project-id") ?? "",
	);
}

function queryKeyboardHighlightedProjectRowProjectId(): string | null {
	return (
		document.body
			.querySelector('[data-testid="project-switcher-table-row"][aria-current="true"]')
			?.getAttribute("data-project-id") ?? null
	);
}

function queryBoardScopeAllProjectsPseudoRow(): Element | null {
	return document.body.querySelector('[data-testid="project-switcher-board-scope-all-projects-pseudo-row"]');
}

async function typeIntoProjectSwitcherFilterInput(value: string): Promise<void> {
	const filterInput = document.body.querySelector<HTMLInputElement>('[data-testid="project-switcher-filter-input"]');
	await act(async () => {
		Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(filterInput, value);
		filterInput?.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function pressKeyOnProjectSwitcherPanel(key: string): Promise<void> {
	const panel = document.body.querySelector('[data-testid="top-bar-project-switcher-panel"]');
	await act(async () => {
		panel?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
	});
}

// 过滤词 "a" 是伪行标签「all projects」的子串（伪行可见），"ab" 不是（伪行隐藏）。三个 lab 项目的名字里既没有 a
// 也没有 b，两个过滤词都只经路径子串命中它们，于是过滤前后项目行集合与相对顺序完全一致——只剩伪行显隐这一个变量。
// filler 项目只为凑够过滤框的出现门槛，名字和路径都不含 a。
const FILTER_QUERY_KEEPING_ALL_PROJECTS_PSEUDO_ROW_VISIBLE = "a";
const FILTER_QUERY_HIDING_ALL_PROJECTS_PSEUDO_ROW = "ab";

function createAllProjectsPseudoRowVisibilityToggleSwitcherState(
	overrides: Partial<TopBarProjectSwitcherState> = {},
): TopBarProjectSwitcherState {
	const labProjectsMatchedOnlyByPath = ["one", "two", "three"].map((id) =>
		createProject({ id, path: `/work/lab/${id}` }),
	);
	const fillerProjectsMatchedByNeitherFilterQuery = Array.from({ length: 5 }, (_unused, index) =>
		createProject({ id: `filler-${index}` }),
	);
	return createSwitcherState({
		projects: [...labProjectsMatchedOnlyByPath, ...fillerProjectsMatchedByNeitherFilterQuery],
		currentProjectId: "filler-0",
		navigationCurrentProjectId: "filler-0",
		lastVisitedEpochMsByProjectId: { one: 3_000, two: 2_000, three: 1_000 },
		...overrides,
	});
}

describe("TopBarProjectSwitcher", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		// Radix 的 modal 层（DropdownMenu）在 portal 里，卸载后偶有残留节点；不清干净会影响下一个用例。
		document.body.replaceChildren();
		localStorage.clear();
		vi.restoreAllMocks();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function renderSwitcher(state: TopBarProjectSwitcherState): Promise<void> {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBarProjectSwitcher {...state} />
				</TooltipProvider>,
			);
		});
	}

	async function openSwitcher(state?: TopBarProjectSwitcherState): Promise<void> {
		await renderSwitcher(state ?? createSwitcherState());
		const trigger = queryTrigger();
		await act(async () => {
			trigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			trigger?.click();
		});
	}

	it("renders nothing when the runtime knows about no projects", async () => {
		await renderSwitcher(createSwitcherState({ projects: [] }));
		expect(queryTrigger()).toBeNull();
	});

	it("disables the trigger while the project list is still loading", async () => {
		await renderSwitcher(createSwitcherState({ projects: [], isProjectListLoading: true }));
		expect(queryTrigger()?.disabled).toBe(true);
	});

	it("shows the live agent task count of the project being navigated to", async () => {
		await renderSwitcher(
			createSwitcherState({
				projects: [
					createProject({
						id: "alpha",
						inProgressTaskDetails: [
							{
								taskId: "task-1",
								title: "task-1",
								agentId: "claude",
								createdAt: 1,
								lastOutputAt: 2,
								lastSubstantiveOutputAt: 2,
								turnOwner: "agent",
								liveness: "live",
							},
							{
								taskId: "task-2",
								title: "task-2",
								agentId: "claude",
								createdAt: 1,
								lastOutputAt: 2,
								lastSubstantiveOutputAt: 2,
								turnOwner: "user",
								liveness: "live",
							},
						],
					}),
				],
			}),
		);
		expect(
			document.body.querySelector('[data-testid="top-bar-project-switcher-live-agent-task-count"]')?.textContent,
		).toBe("1");
	});

	it("orders rows by recency and can switch to alphabetical, persisting the preference", async () => {
		await openSwitcher();
		expect(queryRowProjectIds()).toEqual(["bravo", "charlie", "alpha"]);

		const alphabeticalSortButton = document.body.querySelector<HTMLButtonElement>(
			'[data-testid="project-switcher-sort-order-name_asc"]',
		);
		await act(async () => alphabeticalSortButton?.click());

		expect(queryRowProjectIds()).toEqual(["alpha", "bravo", "charlie"]);
		expect(localStorage.getItem(LocalStorageKey.ProjectSwitcherTableSortOrder)).toBe("name_asc");
	});

	it("marks the current project and flags unavailable projects", async () => {
		await openSwitcher();
		const currentRow = document.body
			.querySelector('[data-testid="project-switcher-current-project-marker"]')
			?.closest("[data-project-id]");
		expect(currentRow?.getAttribute("data-project-id")).toBe("alpha");

		const unavailableRow = document.body
			.querySelector('[aria-label="Project unavailable"]')
			?.closest("[data-project-id]");
		expect(unavailableRow?.getAttribute("data-project-id")).toBe("charlie");
	});

	it("合成行的设备标识只在当前所在的那一行亮起：不在当前项目的合成行，本机标识不显示为已打开", async () => {
		const m2 = {
			persistentKanbanInstanceId: "m2m2m2m2m2m2",
			displayName: "M2",
			reachabilityStatus: "reachable" as const,
			lastSuccessfulReadAtEpochMs: 1,
		};
		const localKanban = createProject({ id: "cline-kanban", gitRemoteOriginUrl: "https://github.com/example/k" });
		const m2Kanban = createProject({
			id: "m2m2m2m2m2m2~cline-kanban",
			name: "cline-kanban",
			gitRemoteOriginUrl: "git@github.com:example/k.git",
			owningPeerKanbanInstance: m2,
		});
		const localNotes = createProject({ id: "notes", gitRemoteOriginUrl: "https://github.com/example/notes" });
		const m2Notes = createProject({
			id: "m2m2m2m2m2m2~notes",
			name: "notes",
			gitRemoteOriginUrl: "https://github.com/example/notes",
			owningPeerKanbanInstance: m2,
		});
		await openSwitcher(
			createSwitcherState({
				projects: [localKanban, m2Kanban, localNotes, m2Notes],
				currentProjectId: m2Kanban.id,
				navigationCurrentProjectId: m2Kanban.id,
			}),
		);
		const pressedChips = Array.from(
			document.body.querySelectorAll<HTMLElement>('[data-owning-kanban-instance-device][aria-pressed="true"]'),
		);
		expect(pressedChips.map((chip) => chip.closest("[data-project-id]")?.getAttribute("data-project-id"))).toEqual([
			m2Kanban.id,
		]);
		expect(pressedChips[0]?.getAttribute("data-owning-kanban-instance-device")).toBe("peer");
	});

	it("合成行把不可用逐台标在设备标识后面，行头不再标一个说不清是哪台的 Unavailable", async () => {
		const localKanban = createProject({
			id: "cline-kanban",
			gitRemoteOriginUrl: "https://github.com/example/k",
			availability: { status: "unavailable", reason: "project_path_missing" },
		});
		const m2Kanban = createProject({
			id: "m2m2m2m2m2m2~cline-kanban",
			name: "cline-kanban",
			gitRemoteOriginUrl: "git@github.com:example/k.git",
			owningPeerKanbanInstance: {
				persistentKanbanInstanceId: "m2m2m2m2m2m2",
				displayName: "M2",
				reachabilityStatus: "reachable",
				lastSuccessfulReadAtEpochMs: 1,
			},
		});
		await openSwitcher(createSwitcherState({ projects: [localKanban, m2Kanban], currentProjectId: m2Kanban.id }));
		const groupRow = document.body.querySelector<HTMLElement>(`[data-project-id="${m2Kanban.id}"]`);
		const marks = Array.from(
			groupRow?.querySelectorAll<HTMLElement>('[data-testid="same-repository-project-member-unavailable-mark"]') ??
				[],
		);
		expect(marks).toHaveLength(1);
		expect(
			marks[0]?.parentElement
				?.querySelector("[data-owning-kanban-instance-device]")
				?.getAttribute("data-owning-kanban-instance-device"),
		).toBe("local");
		expect(groupRow?.querySelector('[aria-label="Project unavailable"]')).toBeNull();
	});

	it("switches to the clicked project and ignores a click on the current project", async () => {
		const onSelectProject = vi.fn();
		await openSwitcher(createSwitcherState({ onSelectProject }));

		const bravoRow = document.body.querySelector<HTMLElement>('[data-project-id="bravo"]');
		await act(async () => bravoRow?.click());
		expect(onSelectProject).toHaveBeenCalledWith("bravo");
		expect(document.body.querySelector('[data-testid="top-bar-project-switcher-panel"]')).toBeNull();

		onSelectProject.mockClear();
		await openSwitcher(createSwitcherState({ onSelectProject }));
		const alphaRow = document.body.querySelector<HTMLElement>('[data-project-id="alpha"]');
		await act(async () => alphaRow?.click());
		expect(onSelectProject).not.toHaveBeenCalled();
	});

	it("lists the All projects pseudo-row (Board Scope) first; clicking it selects Board Scope and closes", async () => {
		const onSelectBoardScopeAllProjects = vi.fn();
		const onSelectProject = vi.fn();
		await openSwitcher(createSwitcherState({ onSelectBoardScopeAllProjects, onSelectProject }));

		const firstBodyRow = document.body.querySelector("tbody > tr");
		expect(firstBodyRow?.getAttribute("data-testid")).toBe("project-switcher-board-scope-all-projects-pseudo-row");
		await act(async () => (firstBodyRow as HTMLElement | null)?.click());
		expect(onSelectBoardScopeAllProjects).toHaveBeenCalledTimes(1);
		expect(onSelectProject).not.toHaveBeenCalled();
		expect(document.body.querySelector('[data-testid="top-bar-project-switcher-panel"]')).toBeNull();
	});

	it("reaches the pseudo-row with the keyboard: ArrowUp from the initial row then Enter selects Board Scope", async () => {
		const onSelectBoardScopeAllProjects = vi.fn();
		await openSwitcher(createSwitcherState({ onSelectBoardScopeAllProjects }));
		const panel = document.body.querySelector('[data-testid="top-bar-project-switcher-panel"]');
		await act(async () => {
			panel?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
		});
		expect(
			document.body
				.querySelector('[data-testid="project-switcher-board-scope-all-projects-pseudo-row"]')
				?.getAttribute("aria-current"),
		).toBe("true");
		await act(async () => {
			panel?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onSelectBoardScopeAllProjects).toHaveBeenCalledTimes(1);
	});

	it("All Projects 顶栏只保留项目切换器，打开后按 Enter 仍收窄到当前项目", async () => {
		const onSelectProject = vi.fn();
		await renderSwitcher(
			createSwitcherState({
				onSelectProject,
				selectedBoardOrSingleProjectScope: "board_scope_all_projects",
			}),
		);
		expect(queryTrigger()?.textContent).toContain("All projects");
		expect(container.querySelectorAll("button")).toHaveLength(1);
		expect(container.textContent).not.toContain("bravo");
		expect(onSelectProject).not.toHaveBeenCalled();
		expect(document.body.querySelector('[data-testid="top-bar-project-switcher-panel"]')).toBeNull();

		await openSwitcher(
			createSwitcherState({ onSelectProject, selectedBoardOrSingleProjectScope: "board_scope_all_projects" }),
		);
		expect(document.body.querySelector('[data-testid="project-switcher-current-project-marker"]')).toBeNull();
		expect(
			document.body
				.querySelector('[data-testid="project-switcher-board-scope-all-projects-pseudo-row"]')
				?.querySelector('[aria-label="Current"]'),
		).not.toBeNull();
		const panel = document.body.querySelector('[data-testid="top-bar-project-switcher-panel"]');
		await act(async () => {
			panel?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onSelectProject).toHaveBeenCalledWith("alpha");
	});

	it("selects the first non-current project when Enter is pressed right after opening", async () => {
		const onSelectProject = vi.fn();
		await openSwitcher(createSwitcherState({ onSelectProject }));

		const panel = document.body.querySelector('[data-testid="top-bar-project-switcher-panel"]');
		await act(async () => {
			panel?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onSelectProject).toHaveBeenCalledWith("bravo");
	});

	it("keeps the keyboard highlight on the same project when the filter query hides the All projects pseudo-row", async () => {
		const onSelectProject = vi.fn();
		await openSwitcher(createAllProjectsPseudoRowVisibilityToggleSwitcherState({ onSelectProject }));
		await typeIntoProjectSwitcherFilterInput(FILTER_QUERY_KEEPING_ALL_PROJECTS_PSEUDO_ROW_VISIBLE);
		expect(queryBoardScopeAllProjectsPseudoRow()).not.toBeNull();
		expect(queryRowProjectIds()).toEqual(["one", "two", "three"]);
		await pressKeyOnProjectSwitcherPanel("Home");
		await pressKeyOnProjectSwitcherPanel("ArrowDown");
		await pressKeyOnProjectSwitcherPanel("ArrowDown");
		expect(queryKeyboardHighlightedProjectRowProjectId()).toBe("two");

		await typeIntoProjectSwitcherFilterInput(FILTER_QUERY_HIDING_ALL_PROJECTS_PSEUDO_ROW);
		expect(queryBoardScopeAllProjectsPseudoRow()).toBeNull();
		expect(queryRowProjectIds()).toEqual(["one", "two", "three"]);
		expect(queryKeyboardHighlightedProjectRowProjectId()).toBe("two");
		await pressKeyOnProjectSwitcherPanel("Enter");
		expect(onSelectProject).toHaveBeenCalledWith("two");
	});

	it("keeps the keyboard highlight on the same project when the All projects pseudo-row reappears", async () => {
		const onSelectProject = vi.fn();
		await openSwitcher(createAllProjectsPseudoRowVisibilityToggleSwitcherState({ onSelectProject }));
		await typeIntoProjectSwitcherFilterInput(FILTER_QUERY_HIDING_ALL_PROJECTS_PSEUDO_ROW);
		expect(queryBoardScopeAllProjectsPseudoRow()).toBeNull();
		await pressKeyOnProjectSwitcherPanel("Home");
		await pressKeyOnProjectSwitcherPanel("ArrowDown");
		expect(queryKeyboardHighlightedProjectRowProjectId()).toBe("two");

		await typeIntoProjectSwitcherFilterInput(FILTER_QUERY_KEEPING_ALL_PROJECTS_PSEUDO_ROW_VISIBLE);
		expect(queryBoardScopeAllProjectsPseudoRow()).not.toBeNull();
		expect(queryRowProjectIds()).toEqual(["one", "two", "three"]);
		expect(queryKeyboardHighlightedProjectRowProjectId()).toBe("two");
		await pressKeyOnProjectSwitcherPanel("Enter");
		expect(onSelectProject).toHaveBeenCalledWith("two");
	});

	it("moves the keyboard highlight from the All projects pseudo-row to the first project row when the pseudo-row hides", async () => {
		const onSelectProject = vi.fn();
		await openSwitcher(createAllProjectsPseudoRowVisibilityToggleSwitcherState({ onSelectProject }));
		await typeIntoProjectSwitcherFilterInput(FILTER_QUERY_KEEPING_ALL_PROJECTS_PSEUDO_ROW_VISIBLE);
		await pressKeyOnProjectSwitcherPanel("Home");
		expect(queryBoardScopeAllProjectsPseudoRow()?.getAttribute("aria-current")).toBe("true");

		await typeIntoProjectSwitcherFilterInput(FILTER_QUERY_HIDING_ALL_PROJECTS_PSEUDO_ROW);
		expect(queryKeyboardHighlightedProjectRowProjectId()).toBe("one");
		await pressKeyOnProjectSwitcherPanel("Enter");
		expect(onSelectProject).toHaveBeenCalledWith("one");
	});

	it("keeps the load-bearing columns out of the column menu and toggles the optional ones", async () => {
		await openSwitcher();
		expect(document.body.textContent).toContain("Awaiting you");
		expect(document.body.textContent).not.toContain("Task distribution");

		const columnMenuTrigger = document.body.querySelector<HTMLButtonElement>(
			'[data-testid="project-switcher-column-visibility-menu-trigger"]',
		);
		await act(async () => {
			// Radix DropdownMenu 的 trigger 只认 pointerdown（Popover 认 click），两者不能混用。
			columnMenuTrigger?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
		});

		const menuItemLabels = Array.from(document.body.querySelectorAll('[role="menuitemcheckbox"]')).map(
			(item) => item.textContent?.trim() ?? "",
		);
		expect(menuItemLabels).toEqual(["Slot", "Awaiting you", "Task distribution (B/IP/R/V)", "Last visited"]);

		const awaitingYouMenuItem = Array.from(document.body.querySelectorAll('[role="menuitemcheckbox"]')).find(
			(item) => item.textContent?.trim() === "Awaiting you",
		);
		await act(async () => (awaitingYouMenuItem as HTMLElement | undefined)?.click());

		const columnHeaderLabels = Array.from(document.body.querySelectorAll("th")).map(
			(header) => header.textContent?.trim() ?? "",
		);
		expect(columnHeaderLabels).not.toContain("Awaiting you");
		expect(localStorage.getItem(LocalStorageKey.ProjectSwitcherTableColumnVisibility)).toContain(
			'"awaiting_user_task_count":false',
		);
	});

	it("hides the numeric slot group column from both the header and the rows once it is toggled off", async () => {
		await openSwitcher();
		expect(
			Array.from(document.body.querySelectorAll("th")).map((header) => header.textContent?.trim() ?? ""),
		).toContain("Slot");

		const columnMenuTrigger = document.body.querySelector<HTMLButtonElement>(
			'[data-testid="project-switcher-column-visibility-menu-trigger"]',
		);
		await act(async () => {
			columnMenuTrigger?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
		});

		const slotMenuItem = Array.from(document.body.querySelectorAll('[role="menuitemcheckbox"]')).find(
			(item) => item.textContent?.trim() === "Slot",
		);
		await act(async () => (slotMenuItem as HTMLElement | undefined)?.click());

		const columnHeaderLabels = Array.from(document.body.querySelectorAll("th")).map(
			(header) => header.textContent?.trim() ?? "",
		);
		expect(columnHeaderLabels).not.toContain("Slot");
		expect(document.body.querySelector('[data-testid="project-switcher-numeric-slot-cell-trigger"]')).toBeNull();
		expect(localStorage.getItem(LocalStorageKey.ProjectSwitcherTableColumnVisibility)).toContain(
			'"numeric_slot_group":false',
		);
	});

	it("binds a numeric slot group from inside the table without switching projects", async () => {
		const onAssignProjectToNumericSlotGroupNumber = vi.fn();
		const onSelectProject = vi.fn();
		await openSwitcher(createSwitcherState({ onAssignProjectToNumericSlotGroupNumber, onSelectProject }));

		const bravoRow = document.body.querySelector<HTMLElement>('[data-project-id="bravo"]');
		const slotTrigger = bravoRow?.querySelector<HTMLButtonElement>(
			'[data-testid="project-switcher-numeric-slot-cell-trigger"]',
		);
		await act(async () => slotTrigger?.click());

		const slotButton = Array.from(document.body.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "2",
		);
		await act(async () => slotButton?.click());

		expect(onAssignProjectToNumericSlotGroupNumber).toHaveBeenCalledWith(2, "bravo");
		expect(onSelectProject).not.toHaveBeenCalled();
	});

	it("shows the bound slot number for a project that already has one", async () => {
		await openSwitcher(
			createSwitcherState({
				numericSlotGroupNumberByProjectId: new Map<string, ProjectNumericSlotGroupNumber>([["bravo", 7]]),
			}),
		);
		const bravoRow = document.body.querySelector<HTMLElement>('[data-project-id="bravo"]');
		expect(bravoRow?.querySelector("kbd")?.textContent).toBe("7");
	});

	it("forwards the Add project action and closes the panel", async () => {
		const onAddProject = vi.fn();
		await openSwitcher(createSwitcherState({ onAddProject }));

		const addProjectButton = document.body.querySelector<HTMLButtonElement>(
			'[data-testid="project-switcher-add-project"]',
		);
		await act(async () => addProjectButton?.click());

		expect(onAddProject).toHaveBeenCalledTimes(1);
		expect(document.body.querySelector('[data-testid="top-bar-project-switcher-panel"]')).toBeNull();
	});

	it("only offers the filter input once the project list is long enough to warrant it", async () => {
		await openSwitcher();
		expect(document.body.querySelector('[data-testid="project-switcher-filter-input"]')).toBeNull();

		await act(async () => {
			root.unmount();
		});
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);

		const manyProjects = Array.from({ length: 8 }, (_unused, index) => createProject({ id: `project-${index}` }));
		await openSwitcher(
			createSwitcherState({
				projects: manyProjects,
				currentProjectId: "project-0",
				navigationCurrentProjectId: "project-0",
			}),
		);
		expect(document.body.querySelector('[data-testid="project-switcher-filter-input"]')).not.toBeNull();
	});

	it("所有项目范围下顶栏运行数汇总全部可用项目；单项目范围汇总同仓库跨设备成员", async () => {
		const m2 = {
			persistentKanbanInstanceId: "m2m2m2m2m2m2",
			displayName: "M2",
			reachabilityStatus: "reachable" as const,
			lastSuccessfulReadAtEpochMs: 1,
		};
		const liveEntry = (taskId: string, columnId: "in_progress" | "review" | "validation" = "in_progress") => ({
			taskId,
			title: taskId,
			agentId: "claude" as const,
			createdAt: 1,
			lastOutputAt: 2,
			lastSubstantiveOutputAt: 2,
			turnOwner: "agent" as const,
			liveness: "live" as const,
			userTurnKind: null,
			columnId,
			isParkedAwaitingDispatchedBackgroundWork: false,
			taskDescriptionLastUpdatedAt: 1,
			lastOpenedByUserAt: null,
			pinnedToTaskPinboardAt: null,
			taskPinboardPinReason: null,
		});
		const projects = [
			createProject({
				id: "local-shared",
				gitRemoteOriginUrl: "https://github.com/org/shared",
				crossProjectTaskSwitcherEntries: [
					liveEntry("local-in-progress", "in_progress"),
					liveEntry("local-validation", "validation"),
				],
			}),
			createProject({
				id: "m2m2m2m2m2m2~shared",
				name: "shared",
				gitRemoteOriginUrl: "git@github.com:org/shared.git",
				owningPeerKanbanInstance: m2,
				crossProjectTaskSwitcherEntries: [liveEntry("peer-review", "review")],
			}),
			createProject({
				id: "other-project",
				gitRemoteOriginUrl: "https://github.com/org/other",
				crossProjectTaskSwitcherEntries: [liveEntry("other-live", "in_progress")],
			}),
			createProject({
				id: "unavailable-project",
				availability: { status: "unavailable", reason: "project_path_missing" },
				crossProjectTaskSwitcherEntries: [liveEntry("ignored-live", "in_progress")],
			}),
		];

		// 单项目范围：local-shared (2) + 同源 peer (1) = 3，不含 other-project 与不可用项目。
		await renderSwitcher(
			createSwitcherState({
				projects,
				currentProjectId: "local-shared",
				navigationCurrentProjectId: "local-shared",
				selectedBoardOrSingleProjectScope: "single_project_scope",
			}),
		);
		expect(
			document.body.querySelector('[data-testid="top-bar-project-switcher-live-agent-task-count"]')?.textContent,
		).toBe("3");

		// 所有项目范围：全部可用项目 2 + 1 + 1 = 4，不含不可用项目。
		await renderSwitcher(
			createSwitcherState({
				projects,
				currentProjectId: "local-shared",
				navigationCurrentProjectId: "local-shared",
				selectedBoardOrSingleProjectScope: "board_scope_all_projects",
			}),
		);
		expect(
			document.body.querySelector('[data-testid="top-bar-project-switcher-live-agent-task-count"]')?.textContent,
		).toBe("4");

		// 宿主传入 viewingSystemLiveRunningTaskCount（已应用排除集与跨实例接续去重）时，顶栏直接复用该值。
		await renderSwitcher(
			createSwitcherState({
				projects,
				currentProjectId: "local-shared",
				navigationCurrentProjectId: "local-shared",
				selectedBoardOrSingleProjectScope: "board_scope_all_projects",
				viewingSystemLiveRunningTaskCount: 1,
			}),
		);
		expect(
			document.body.querySelector('[data-testid="top-bar-project-switcher-live-agent-task-count"]')?.textContent,
		).toBe("1");
	});
});
