import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectNavigationPanel } from "@/components/project-navigation-panel";
import { useProjectNavigationLayout } from "@/resize/use-project-navigation-layout";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutResetEffect: () => {},
}));

/** Wrapper that owns the sidebar layout state via the hook and passes it as props. */
function PanelWithLayout(
	props: Omit<
		ComponentProps<typeof ProjectNavigationPanel>,
		"sidebarWidth" | "setExpandedSidebarWidth" | "isCollapsed" | "setSidebarCollapsed"
	>,
): React.ReactElement {
	const layout = useProjectNavigationLayout();
	return <ProjectNavigationPanel {...props} {...layout} />;
}

const SIDEBAR_MIN_EXPANDED_WIDTH = 200;
const SIDEBAR_MAX_EXPANDED_WIDTH = 600;
const BOARD_SURFACE_HORIZONTAL_CHROME_PX = 40;

const PROJECTS: RuntimeProjectSummary[] = [
	{
		id: "project-1",
		name: "Kanban",
		path: "/tmp/kanban",
		taskCounts: {
			backlog: 0,
			in_progress: 0,
			review: 0,
			validation: 0,
			trash: 0,
		},
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
	},
];

function getSidebar(container: HTMLElement): HTMLElement {
	const sidebar = container.querySelector("aside");
	if (!sidebar) {
		throw new Error("Sidebar was not rendered");
	}
	return sidebar;
}

function getResizeHandle(container: HTMLElement): HTMLElement {
	const handle = container.querySelector('[aria-label="Resize sidebar"]');
	if (!handle) {
		throw new Error("Resize handle was not rendered");
	}
	return handle as HTMLElement;
}

function getButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
	const button = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === text);
	if (!(button instanceof HTMLButtonElement)) {
		throw new Error(`Button with text "${text}" was not rendered`);
	}
	return button;
}

describe("ProjectNavigationPanel width persistence", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let previousAppVersion: unknown;
	let previousInnerWidth: number;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		previousAppVersion = (globalThis as typeof globalThis & { __APP_VERSION__?: unknown }).__APP_VERSION__;
		(globalThis as typeof globalThis & { __APP_VERSION__?: string }).__APP_VERSION__ = "test";
		previousInnerWidth = window.innerWidth;
		Object.defineProperty(window, "innerWidth", {
			value: 1600,
			configurable: true,
			writable: true,
		});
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
		localStorage.clear();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
		if (typeof previousAppVersion === "undefined") {
			delete (globalThis as typeof globalThis & { __APP_VERSION__?: unknown }).__APP_VERSION__;
		} else {
			(globalThis as typeof globalThis & { __APP_VERSION__?: unknown }).__APP_VERSION__ = previousAppVersion;
		}
		Object.defineProperty(window, "innerWidth", {
			value: previousInnerWidth,
			configurable: true,
			writable: true,
		});
	});

	function renderPanel(overrides: Partial<ComponentProps<typeof PanelWithLayout>> = {}): void {
		act(() => {
			root.render(
				<PanelWithLayout
					projects={PROJECTS}
					currentProjectId="project-1"
					permanentlyDeletingProjectId={null}
					activeSection="projects"
					onActiveSectionChange={() => {}}
					canShowAgentSection
					selectedAgentId={null}
					onSelectProject={() => {}}
					onGetPermanentDeletionPreview={async () => {
						throw new Error("Permanent deletion preview was not expected in this test.");
					}}
					onPermanentlyDeleteProjectData={async () => {
						throw new Error("Permanent project data deletion was not expected in this test.");
					}}
					onAddProject={() => {}}
					{...overrides}
				/>,
			);
		});
	}

	function getExpectedDefaultWidthPx(viewportWidth: number): number {
		const proportionalWidth = Math.round((viewportWidth - BOARD_SURFACE_HORIZONTAL_CHROME_PX) / 5);
		return Math.max(SIDEBAR_MIN_EXPANDED_WIDTH, Math.min(SIDEBAR_MAX_EXPANDED_WIDTH, proportionalWidth));
	}

	function clampExpandedWidth(width: number): number {
		return Math.max(SIDEBAR_MIN_EXPANDED_WIDTH, Math.min(SIDEBAR_MAX_EXPANDED_WIDTH, width));
	}

	it("uses a proportional one-fifth default width when no value is persisted", () => {
		renderPanel();
		const sidebar = getSidebar(container);
		expect(sidebar.style.width).toBe(`${getExpectedDefaultWidthPx(window.innerWidth)}px`);
	});

	it("persists resized width and restores it on remount", () => {
		renderPanel();
		const initialWidth = getExpectedDefaultWidthPx(window.innerWidth);
		const expectedResizedWidth = clampExpandedWidth(initialWidth + 160);
		const resizeHandle = getResizeHandle(container);
		act(() => {
			resizeHandle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 300 }));
		});
		act(() => {
			window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 460 }));
		});
		act(() => {
			window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
		});

		expect(localStorage.getItem(LocalStorageKey.ProjectNavigationPanelWidth)).toBe(String(expectedResizedWidth));

		act(() => {
			root.unmount();
		});
		root = createRoot(container);

		renderPanel();
		const sidebar = getSidebar(container);
		expect(sidebar.style.width).toBe(`${expectedResizedWidth}px`);
	});

	it("renders beta hint card with report issue in the projects view", () => {
		renderPanel();
		expect(container.textContent).toContain("Kanban 仍在测试阶段，欢迎反馈使用体验。");
		expect(container.textContent).toContain("报告问题");
	});

	it("lists the task search shortcut in the always-visible shortcut hints", () => {
		renderPanel();
		// Spotlight 长期只有热键一个入口且 UI 上无任何 ⌘K 文案；速查卡是不打开弹层就能看到它的唯一位置，
		// 且必须落在常驻区（折叠区默认不展开）。
		const searchHint = Array.from(container.querySelectorAll("div")).find(
			(row) => row.firstElementChild?.textContent === "Search tasks",
		);
		expect(searchHint).toBeInstanceOf(HTMLElement);
		expect(Array.from(searchHint?.querySelectorAll("kbd") ?? []).map((kbd) => kbd.textContent)).toContain("K");
	});

	it("shows a persistent warning on an unavailable project row", () => {
		renderPanel({
			projects: [
				{
					...PROJECTS[0]!,
					availability: { status: "unavailable", reason: "project_path_missing" },
				},
			],
		});
		expect(container.textContent).toContain("Unavailable");
		expect(container.querySelector('[aria-label="Project unavailable"]')).not.toBeNull();
	});

	it.each(["Enter", " ", "ArrowDown"])("全项目视图用 %j 打开项目菜单时保持当前项目范围", async (key) => {
		const onSelectProject = vi.fn();
		renderPanel({ currentProjectId: null, onSelectProject });
		const projectActionsTrigger = container.querySelector<HTMLButtonElement>('[aria-label="Project actions"]');
		expect(projectActionsTrigger).not.toBeNull();
		await act(async () => {
			projectActionsTrigger?.focus();
			projectActionsTrigger?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
		});
		expect(projectActionsTrigger?.getAttribute("aria-expanded")).toBe("true");
		expect(document.querySelector('[role="menu"]')).not.toBeNull();
		expect(onSelectProject).not.toHaveBeenCalled();

		const editVisualIdentityMenuItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
			(item) => item.textContent === "编辑项目图标与颜色",
		);
		expect(editVisualIdentityMenuItem).not.toBeUndefined();
		await act(async () => {
			editVisualIdentityMenuItem?.focus();
			editVisualIdentityMenuItem?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
			);
		});
		expect(document.querySelector('[role="dialog"][aria-labelledby]')?.textContent).toContain("编辑项目图标与颜色");
		expect(onSelectProject).not.toHaveBeenCalled();
	});

	it("同一仓库在本机与 M2 上合成一行并逐台标出设备；同名异源的项目仍单独成行；设备标识打开那台设备上的项目", () => {
		const onSelectProject = vi.fn();
		const m2 = {
			persistentKanbanInstanceId: "m2m2m2m2m2m2",
			displayName: "M2",
			reachabilityStatus: "reachable" as const,
			lastSuccessfulReadAtEpochMs: 1,
		};
		const localKanban: RuntimeProjectSummary = {
			...PROJECTS[0]!,
			id: "cline-kanban",
			name: "cline-kanban",
			path: "/repos/cline-kanban",
			gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
			taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
		};
		const m2Kanban: RuntimeProjectSummary = {
			...localKanban,
			id: "m2m2m2m2m2m2~cline-kanban",
			gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
			taskCounts: { backlog: 0, in_progress: 0, review: 16, validation: 0, trash: 0 },
			owningPeerKanbanInstance: m2,
		};
		const m2SameNameOtherRepository: RuntimeProjectSummary = {
			...m2Kanban,
			id: "m2m2m2m2m2m2~cline-kanban-fork",
			path: "/repos/zz/cline-kanban",
			gitRemoteOriginUrl: "https://github.com/someone-else/cline-kanban",
		};
		renderPanel({
			projects: [m2Kanban, localKanban, m2SameNameOtherRepository],
			currentProjectId: null,
			onSelectProject,
		});
		const rows = container.querySelectorAll(".kb-project-row[role='button']");
		expect(rows).toHaveLength(2);
		const groupRow = container.querySelector<HTMLElement>('[data-testid="same-repository-project-group-row"]');
		const deviceLines = Array.from(
			groupRow?.querySelectorAll<HTMLElement>('[data-testid="same-repository-project-device-line"]') ?? [],
		);
		expect(deviceLines.map((line) => line.dataset.projectId)).toEqual(["cline-kanban", "m2m2m2m2m2m2~cline-kanban"]);
		const localChip = deviceLines[0]?.querySelector<HTMLButtonElement>(
			'[data-owning-kanban-instance-device="local"]',
		);
		const peerChip = deviceLines[1]?.querySelector<HTMLButtonElement>('[data-owning-kanban-instance-device="peer"]');
		expect(localChip?.textContent).toContain("本机");
		expect(peerChip?.textContent).toContain("M2");
		expect(localChip?.className).not.toBe(peerChip?.className);
		act(() => peerChip?.click());
		expect(onSelectProject).toHaveBeenLastCalledWith("m2m2m2m2m2m2~cline-kanban");
		act(() => groupRow?.click());
		expect(onSelectProject).toHaveBeenLastCalledWith("cline-kanban");
		const otherRow = Array.from(rows).find((row) => row !== groupRow);
		expect(otherRow?.querySelector('[data-owning-kanban-instance-device="peer"]')?.textContent).toContain("M2");
		expect(otherRow?.querySelector('[data-testid="same-repository-project-device-line"]')).toBeNull();
		// 点 M2 那一行的计数（不是设备标识）也打开 M2 上的项目，不冒泡成打开整行的本机项目。
		act(() => groupRow?.click());
		expect(onSelectProject).toHaveBeenLastCalledWith("cline-kanban");
		const m2ReviewCount = deviceLines[1]?.querySelector<HTMLElement>('[title="Review"]');
		expect(m2ReviewCount?.textContent).toContain("16");
		act(() => m2ReviewCount?.click());
		expect(onSelectProject).toHaveBeenLastCalledWith("m2m2m2m2m2m2~cline-kanban");
	});

	it("合成行的项目菜单写明只作用于本机那一个", async () => {
		const localKanban: RuntimeProjectSummary = {
			...PROJECTS[0]!,
			id: "cline-kanban",
			name: "cline-kanban",
			path: "/repos/cline-kanban",
			gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
		};
		const m2Kanban: RuntimeProjectSummary = {
			...localKanban,
			id: "m2m2m2m2m2m2~cline-kanban",
			path: "/Users/m2/cline-kanban",
			gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
			owningPeerKanbanInstance: {
				persistentKanbanInstanceId: "m2m2m2m2m2m2",
				displayName: "M2",
				reachabilityStatus: "reachable",
				lastSuccessfulReadAtEpochMs: 1,
			},
		};
		// 当前在 M2 上：行头显示的是 M2 的路径，菜单仍只作用于本机那一个，必须写明。
		renderPanel({ projects: [localKanban, m2Kanban], currentProjectId: m2Kanban.id });
		const trigger = container.querySelector<HTMLButtonElement>('[aria-label="本机项目的操作"]');
		expect(trigger).not.toBeNull();
		await act(async () => {
			trigger?.focus();
			trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		expect(document.querySelector('[role="menu"]')?.textContent).toContain("只作用于本机");
		expect(document.querySelector('[role="menu"]')?.textContent).toContain("/repos/cline-kanban");
	});

	it("合成行逐台标出不可用的成员：本机目录失效、远端在线但项目读不到；远端离线时由设备标识说明，不再叠标", () => {
		const peerOf = (reachabilityStatus: "reachable" | "unreachable") => ({
			persistentKanbanInstanceId: "m2m2m2m2m2m2",
			displayName: "M2",
			reachabilityStatus,
			lastSuccessfulReadAtEpochMs: 1,
		});
		const localKanban: RuntimeProjectSummary = {
			...PROJECTS[0]!,
			id: "cline-kanban",
			name: "cline-kanban",
			path: "/repos/cline-kanban",
			gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
			availability: { status: "unavailable", reason: "project_path_missing" },
		};
		const m2Kanban: RuntimeProjectSummary = {
			...localKanban,
			id: "m2m2m2m2m2m2~cline-kanban",
			gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
			availability: { status: "unavailable", reason: "owning_peer_kanban_instance_reported_error" },
			owningPeerKanbanInstance: peerOf("reachable"),
		};
		const markedProjectIds = () =>
			Array.from(
				container.querySelectorAll<HTMLElement>('[data-testid="same-repository-project-member-unavailable-mark"]'),
			).map(
				(mark) =>
					mark.closest<HTMLElement>('[data-testid="same-repository-project-device-line"]')?.dataset.projectId,
			);
		renderPanel({ projects: [localKanban, m2Kanban], currentProjectId: null });
		expect(markedProjectIds()).toEqual([localKanban.id, m2Kanban.id]);
		// 行头不再标一个说不清是哪台的 Unavailable。
		expect(container.querySelector('[aria-label="Project unavailable"]')).toBeNull();

		renderPanel({
			projects: [
				{ ...localKanban, availability: { status: "available" } },
				{
					...m2Kanban,
					availability: { status: "unavailable", reason: "owning_peer_kanban_instance_unreachable" },
					owningPeerKanbanInstance: peerOf("unreachable"),
				},
			],
			currentProjectId: null,
		});
		expect(markedProjectIds()).toEqual([]);
		expect(container.textContent).toContain("离线");
	});

	it.each(["Enter", " "])("项目行自身仍能用 %j 选择项目", (key) => {
		const onSelectProject = vi.fn();
		renderPanel({ currentProjectId: null, onSelectProject });
		const projectRow = container.querySelector<HTMLElement>(".kb-project-row");
		expect(projectRow).not.toBeNull();
		act(() => {
			projectRow?.focus();
			projectRow?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
		});
		expect(onSelectProject).toHaveBeenCalledExactlyOnceWith("project-1");
	});

	it("persists terminal tips dismissal", () => {
		renderPanel({
			activeSection: "agent",
			selectedAgentId: "droid",
		});
		expect(container.textContent).toContain("Tips");
		expect(localStorage.getItem(LocalStorageKey.AgentTipsDismissed)).toBeNull();

		const hideButton = container.querySelector('[aria-label="Dismiss tips"]') as HTMLButtonElement;
		act(() => {
			hideButton.click();
		});

		expect(container.textContent).toContain("Show tips");
		expect(localStorage.getItem(LocalStorageKey.AgentTipsDismissed)).toBe("true");

		const showTipsButton = getButtonByText(container, "Show tips");
		act(() => {
			showTipsButton.click();
		});

		expect(container.textContent).toContain("Tips");
		expect(localStorage.getItem(LocalStorageKey.AgentTipsDismissed)).toBeNull();
	});
});
