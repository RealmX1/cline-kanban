import type { Dispatch, SetStateAction } from "react";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDetailTaskNavigation } from "@/hooks/use-detail-task-navigation";
import { PageActive } from "@/hooks/use-page-activity";
import type { BoardData } from "@/types";

function createBoard(): BoardData {
	return {
		columns: [
			{
				id: "backlog",
				title: "Backlog",
				cards: [
					{
						id: "task-1",
						title: "Task 1",
						prompt: "Task 1",
						startInPlanMode: false,
						baseRef: "main",
						createdAt: 1,
						updatedAt: 1,
					},
				],
			},
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
}

interface HookSnapshot {
	selectedTaskId: string | null;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
}

function HookHarness({
	board,
	currentProjectId,
	isCurrentProjectBoardSettled = true,
	onDetailClosed,
	onSnapshot,
}: {
	board: BoardData;
	currentProjectId: string | null;
	isCurrentProjectBoardSettled?: boolean;
	onDetailClosed?: () => void;
	onSnapshot: (snapshot: HookSnapshot) => void;
}): null {
	const navigation = useDetailTaskNavigation({
		board,
		currentProjectId,
		isCurrentProjectBoardSettled,
		onDetailClosed,
	});

	useEffect(() => {
		onSnapshot({
			selectedTaskId: navigation.selectedTaskId,
			setSelectedTaskId: navigation.setSelectedTaskId,
		});
	}, [navigation.selectedTaskId, navigation.setSelectedTaskId, onSnapshot]);

	return null;
}

function requireSnapshot(snapshot: HookSnapshot | null): HookSnapshot {
	if (!snapshot) {
		throw new Error("Expected hook snapshot to be available.");
	}
	return snapshot;
}

describe("useDetailTaskNavigation", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		window.history.replaceState({}, "", "/project-1");
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		window.history.replaceState({}, "", "/");
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("keeps the selected task open across same-project rerenders", () => {
		const board = createBoard();
		let latestSnapshot: HookSnapshot | null = null;

		const renderHarness = (onDetailClosed?: () => void) => {
			act(() => {
				root.render(
					<HookHarness
						board={board}
						currentProjectId="project-1"
						onDetailClosed={onDetailClosed}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>,
				);
			});
		};

		renderHarness(() => {});

		act(() => {
			requireSnapshot(latestSnapshot).setSelectedTaskId("task-1");
		});

		expect(requireSnapshot(latestSnapshot).selectedTaskId).toBe("task-1");

		renderHarness(() => {});

		expect(requireSnapshot(latestSnapshot).selectedTaskId).toBe("task-1");
	});

	it("closes the selected task when the project changes", () => {
		const board = createBoard();
		let latestSnapshot: HookSnapshot | null = null;
		const onDetailClosed = vi.fn();

		act(() => {
			root.render(
				<HookHarness
					board={board}
					currentProjectId="project-1"
					onDetailClosed={onDetailClosed}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		act(() => {
			requireSnapshot(latestSnapshot).setSelectedTaskId("task-1");
		});

		act(() => {
			root.render(
				<HookHarness
					board={board}
					currentProjectId="project-2"
					onDetailClosed={onDetailClosed}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		expect(requireSnapshot(latestSnapshot).selectedTaskId).toBeNull();
		expect(onDetailClosed).toHaveBeenCalled();
	});

	it("保留恢复标签中的任务链接，等其所属项目水合后打开详情", () => {
		window.history.replaceState({}, "", "/project-1?task=task-1&source=restored#anchor");
		const board = createBoard();
		const onSnapshot = vi.fn();
		const render = (currentProjectId: string | null, isCurrentProjectBoardSettled: boolean) =>
			act(() =>
				root.render(
					<HookHarness
						board={board}
						currentProjectId={currentProjectId}
						isCurrentProjectBoardSettled={isCurrentProjectBoardSettled}
						onSnapshot={onSnapshot}
					/>,
				),
			);

		render(null, false);
		render("project-1", false);
		expect(onSnapshot.mock.lastCall?.[0].selectedTaskId).toBeNull();
		expect(location.search).toBe("?task=task-1&source=restored");

		render("project-1", true);
		expect(onSnapshot.mock.lastCall?.[0].selectedTaskId).toBe("task-1");
		expect(location.search).toBe("?task=task-1&source=restored");
		expect(location.hash).toBe("#anchor");
	});

	it("驾驶舱前进后退不重置选卡，隐藏看板更新不改驾驶舱 URL", () => {
		history.replaceState({}, "", "/project-1?task=task-1");
		const onSnapshot = vi.fn();
		const render = (active: boolean) =>
			act(() =>
				root.render(
					<PageActive.Provider value={active}>
						<HookHarness board={createBoard()} currentProjectId="project-1" onSnapshot={onSnapshot} />
					</PageActive.Provider>,
				),
			);
		render(true);
		history.replaceState({}, "", "/project-1?view=cockpit&item=paper");
		act(() => window.dispatchEvent(new PopStateEvent("popstate")));
		render(false);
		expect(location.search).toBe("?view=cockpit&item=paper");
		expect(onSnapshot.mock.lastCall?.[0].selectedTaskId).toBe("task-1");
		history.replaceState({}, "", "/project-1?task=task-1");
		act(() => window.dispatchEvent(new PopStateEvent("popstate")));
		render(true);
		expect(onSnapshot.mock.lastCall?.[0].selectedTaskId).toBe("task-1");
	});

	it("从驾驶舱直接跳回没有选卡的历史项时按地址关闭详情", () => {
		const onSnapshot = vi.fn();
		const render = (active: boolean) =>
			act(() =>
				root.render(
					<PageActive.Provider value={active}>
						<HookHarness board={createBoard()} currentProjectId="project-1" onSnapshot={onSnapshot} />
					</PageActive.Provider>,
				),
			);
		history.replaceState({}, "", "/project-1?task=task-1");
		render(true);
		history.replaceState({}, "", "/project-1?view=cockpit");
		render(false);
		history.replaceState({}, "", "/project-1");
		act(() => {
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		render(true);
		expect(onSnapshot.mock.lastCall?.[0].selectedTaskId).toBeNull();
		expect(location.search).toBe("");
	});

	it("同一任务的浏览器历史导航不会清除当前详情", () => {
		window.history.replaceState({}, "", "/project-1?task=task-1");
		const onSnapshot = vi.fn();
		act(() =>
			root.render(<HookHarness board={createBoard()} currentProjectId="project-1" onSnapshot={onSnapshot} />),
		);
		expect(onSnapshot.mock.lastCall?.[0].selectedTaskId).toBe("task-1");
		onSnapshot.mockClear();

		act(() => {
			window.history.replaceState({}, "", "/project-1?task=task-1#anchor");
			window.dispatchEvent(new PopStateEvent("popstate"));
		});

		expect(onSnapshot.mock.calls.some(([state]) => state.selectedTaskId === null)).toBe(false);
		expect(location.search).toBe("?task=task-1");
	});

	it("用成功加载的目标项目解析链接，不打开回退项目的同 ID 卡片", () => {
		window.history.replaceState({}, "", "/project-1?task=task-1&source=restored");
		const onSnapshot = vi.fn();
		act(() =>
			root.render(<HookHarness board={createBoard()} currentProjectId="project-2" onSnapshot={onSnapshot} />),
		);
		expect(onSnapshot.mock.lastCall?.[0].selectedTaskId).toBeNull();
		expect(location.search).toBe("?source=restored");
	});

	it("加载中的选卡链接会被后退取消，不在加载完后重新打开", () => {
		history.replaceState({}, "", "/project-1?task=task-1");
		const onSnapshot = vi.fn();
		const render = (settled: boolean) =>
			act(() =>
				root.render(
					<HookHarness
						board={createBoard()}
						currentProjectId="project-1"
						isCurrentProjectBoardSettled={settled}
						onSnapshot={onSnapshot}
					/>,
				),
			);
		render(false);
		history.replaceState({}, "", "/project-1");
		act(() => {
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		render(true);
		expect(onSnapshot.mock.lastCall?.[0].selectedTaskId).toBeNull();
		expect(location.search).toBe("");
	});
});
