import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BoardColumn } from "@/components/board-column";
import { FocusViewStageGroupHeaderActions } from "@/components/detail-panels/focus-view-stage-group-header-actions";
import { KanbanInstanceDeviceLabelProvider } from "@/components/kanban-instance-device-label";
import {
	type SameRepositoryMergedBoardSiblingTaskCardsContextValue,
	SameRepositoryMergedBoardSiblingTaskCardsProvider,
	useSameRepositorySiblingTaskCardBusinessProps,
} from "@/components/same-repository-merged-board-sibling-task-cards";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeProjectSummary } from "@/runtime/types";
import {
	buildSameRepositoryMergedBoard,
	formatSameRepositorySiblingMergedTaskCardId,
	type SameRepositoryMergedBoard,
	type SameRepositorySiblingTaskCard,
} from "@/state/same-repository-merged-board";
import { clearCompactTaskRowExpansionSessionForTests } from "@/stores/compact-task-row-expansion-session";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";
import { resolveOwningKanbanInstanceDeviceOfProject } from "@/utils/same-repository-projects-across-kanban-instances";

const dragDisabledByDraggableId = vi.hoisted(() => new Map<string, boolean>());

vi.mock("@hello-pangea/dnd", () => ({
	Droppable: ({
		children,
	}: {
		children: (provided: {
			innerRef: (element: HTMLElement | null) => void;
			droppableProps: Record<string, never>;
			placeholder: null;
		}) => ReactNode;
	}) => <>{children({ innerRef: () => {}, droppableProps: {}, placeholder: null })}</>,
	Draggable: ({
		children,
		draggableId,
		isDragDisabled,
	}: {
		children: (
			provided: { innerRef: () => void; draggableProps: { style?: undefined }; dragHandleProps: null },
			snapshot: { isDragging: boolean },
		) => ReactNode;
		draggableId: string;
		isDragDisabled?: boolean;
	}) => {
		dragDisabledByDraggableId.set(draggableId, isDragDisabled === true);
		return <>{children({ innerRef: () => {}, draggableProps: {}, dragHandleProps: null }, { isDragging: false })}</>;
	},
}));

vi.mock("@/runtime/local-kanban-instance-identity-query", () => ({
	readLocalKanbanInstanceIdentity: vi.fn(async () => ({
		persistentKanbanInstanceId: "wsbwsbwsbwsb",
		displayName: "ws-b",
	})),
}));

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => undefined,
	useTaskWorkspaceInfoValue: () => null,
}));

const base = {
	path: "/repos/cline-kanban",
	availability: { status: "available" as const },
	taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
	inProgressTaskDetails: [],
	crossProjectTaskSwitcherEntries: [],
};
const localKanban: RuntimeProjectSummary = {
	...base,
	id: "cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
};
const m2Kanban: RuntimeProjectSummary = {
	...base,
	id: "m2m2m2m2m2m2~cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
	owningPeerKanbanInstance: {
		persistentKanbanInstanceId: "m2m2m2m2m2m2",
		displayName: "M2",
		reachabilityStatus: "reachable",
		lastSuccessfulReadAtEpochMs: 1,
	},
};

function card(id: string, updatedAt: number): BoardCard {
	return { id, title: id, prompt: id, startInPlanMode: false, baseRef: "main", createdAt: 1, updatedAt };
}

function board(columnId: BoardColumnId, cards: BoardCard[]): BoardData {
	return { columns: [{ id: columnId, title: columnId, cards }] };
}

function merge(input: {
	columnId: BoardColumnId;
	localCards: BoardCard[];
	m2Cards: BoardCard[];
	m2IsReadOnly?: boolean;
}): SameRepositoryMergedBoard {
	return buildSameRepositoryMergedBoard({
		members: [
			{
				workspaceId: localKanban.id,
				device: resolveOwningKanbanInstanceDeviceOfProject(localKanban),
				board: board(input.columnId, input.localCards),
				sessions: {},
				workspacePath: "/repos/cline-kanban",
				isPrimary: true,
				isReadOnly: false,
			},
			{
				workspaceId: m2Kanban.id,
				device: resolveOwningKanbanInstanceDeviceOfProject(m2Kanban),
				board: board(input.columnId, input.m2Cards),
				sessions: {},
				workspacePath: "/m2/cline-kanban",
				isPrimary: false,
				isReadOnly: input.m2IsReadOnly ?? false,
			},
		],
		cardOrdering: "interleaved_by_recent_update",
		hiddenDeviceKeys: new Set(),
		alwaysVisibleMergedTaskCardId: null,
	});
}

// 卡上的操作条 portal 到 body，卡内只留一个 aria-owns 指向它的占位。
function toolbarButtonOf(cardElement: HTMLElement | null, ariaLabel: string): HTMLButtonElement | null {
	const toolbarId = cardElement
		?.querySelector<HTMLElement>("[data-task-card-action-toolbar-placeholder]")
		?.getAttribute("aria-owns");
	return toolbarId
		? (document.getElementById(toolbarId)?.querySelector<HTMLButtonElement>(`[aria-label="${ariaLabel}"]`) ?? null)
		: null;
}

describe("同源项目合成看板的兄弟卡", () => {
	let container: HTMLDivElement;
	let root: Root;
	const siblingOnStartTask = vi.fn();
	const siblingOnRestoreFromTrashTask = vi.fn();
	const buildBundle = vi.fn(() => ({
		onStartTask: siblingOnStartTask,
		onRestoreFromTrashTask: siblingOnRestoreFromTrashTask,
	}));

	function contextValue(
		merged: SameRepositoryMergedBoard,
		viewControls: SameRepositoryMergedBoardSiblingTaskCardsContextValue["viewControls"] = null,
	): SameRepositoryMergedBoardSiblingTaskCardsContextValue {
		return {
			siblingTaskCardsByMergedId: merged.siblingTaskCardsByMergedId,
			nonDraggableMergedTaskCardIds: merged.nonDraggableMergedTaskCardIds,
			buildTaskCardActionHandlerBundleForOtherProjectTaskCard: buildBundle,
			onActivateSiblingTaskCard: vi.fn(),
			onSiblingTaskCardActionSettled: vi.fn(),
			defaultAgentId: null,
			viewControls,
		};
	}

	async function render(
		merged: SameRepositoryMergedBoard,
		children: ReactNode,
		viewControls: SameRepositoryMergedBoardSiblingTaskCardsContextValue["viewControls"] = null,
	) {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<KanbanInstanceDeviceLabelProvider projects={[localKanban, m2Kanban]}>
						<SameRepositoryMergedBoardSiblingTaskCardsProvider value={contextValue(merged, viewControls)}>
							{children}
						</SameRepositoryMergedBoardSiblingTaskCardsProvider>
					</KanbanInstanceDeviceLabelProvider>
				</TooltipProvider>,
			),
		);
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
		dragDisabledByDraggableId.clear();
		siblingOnStartTask.mockReset();
		siblingOnRestoreFromTrashTask.mockReset();
		buildBundle.mockClear();
	});

	afterEach(() => {
		clearCompactTaskRowExpansionSessionForTests();
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("两台设备上同号的卡各有唯一的 DOM 身份；兄弟卡的按钮以真实的 workspace 与任务号执行，主成员的卡不受影响", async () => {
		const merged = merge({ columnId: "backlog", localCards: [card("abcde", 1)], m2Cards: [card("abcde", 2)] });
		const primaryOnStartTask = vi.fn();
		await render(
			merged,
			<BoardColumn
				column={merged.board.columns[0]!}
				taskSessions={{}}
				workspacePath="/repos/cline-kanban"
				onStartTask={primaryOnStartTask}
			/>,
		);
		const mergedId = formatSameRepositorySiblingMergedTaskCardId(m2Kanban.id, "abcde");
		const taskIds = [...container.querySelectorAll<HTMLElement>("[data-task-id]")].map((el) => el.dataset.taskId);
		// 交错混排：M2 的卡更新，排在前。
		expect(taskIds).toEqual([mergedId, "abcde"]);

		const siblingSurface = container.querySelector<HTMLElement>(`[data-task-id="${mergedId}"]`);
		expect(
			siblingSurface?.querySelector<HTMLElement>(".kb-board-card-surface")?.dataset.taskCardOwningKanbanInstance,
		).toBe("peer");
		expect(siblingSurface?.dataset.verificationAnchor).toBeUndefined();
		await act(async () => toolbarButtonOf(siblingSurface, "Start task")?.click());
		expect(buildBundle).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceId: m2Kanban.id, taskCard: expect.objectContaining({ id: "abcde" }) }),
		);
		expect(siblingOnStartTask).toHaveBeenCalledWith("abcde");
		expect(primaryOnStartTask).not.toHaveBeenCalled();

		const primarySurface = container.querySelector<HTMLElement>('[data-task-id="abcde"]');
		await act(async () => toolbarButtonOf(primarySurface, "Start task")?.click());
		expect(primaryOnStartTask).toHaveBeenCalledWith("abcde");
		expect(siblingOnStartTask).toHaveBeenCalledTimes(1);
		expect(dragDisabledByDraggableId.get(mergedId)).toBe(false);
	});

	it("只读设备上的兄弟卡不给动作、不可拖", async () => {
		const merged = merge({ columnId: "review", localCards: [], m2Cards: [card("fghij", 2)], m2IsReadOnly: true });
		await render(merged, <BoardColumn column={merged.board.columns[0]!} taskSessions={{}} workspacePath={null} />);
		const mergedId = formatSameRepositorySiblingMergedTaskCardId(m2Kanban.id, "fghij");
		expect(container.querySelector(`[data-task-id="${mergedId}"]`)).not.toBeNull();
		expect(buildBundle).not.toHaveBeenCalled();
		expect(dragDisabledByDraggableId.get(mergedId)).toBe(true);
	});

	it("列里只有其他设备的卡时，Start all 与永久删除不可用（只作用于当前打开的设备）", async () => {
		const backlog = merge({ columnId: "backlog", localCards: [], m2Cards: [card("abcde", 2)] });
		await render(
			backlog,
			<BoardColumn
				column={backlog.board.columns[0]!}
				taskSessions={{}}
				workspacePath={null}
				onRequestStartAllReadyBacklogTasks={vi.fn()}
			/>,
		);
		expect(container.querySelector<HTMLButtonElement>('[aria-label="Start all ready backlog tasks"]')?.disabled).toBe(
			true,
		);
		expect(
			container.querySelector<HTMLButtonElement>('[aria-label="Start all ready backlog tasks"]')?.title,
		).toContain("只有其他设备上的卡");

		const trash = merge({ columnId: "trash", localCards: [], m2Cards: [card("abcde", 2)] });
		await render(
			trash,
			<BoardColumn column={trash.board.columns[0]!} taskSessions={{}} workspacePath={null} onClearTrash={vi.fn()} />,
		);
		expect(container.querySelector<HTMLButtonElement>('[aria-label="Clear done"]')?.disabled).toBe(true);
	});

	it("「重新打开最近结案」取看得见的卡里最近的一张；是兄弟卡时交给那台设备执行", async () => {
		const trash = merge({ columnId: "trash", localCards: [card("old11", 1)], m2Cards: [card("new22", 5)] });
		const primaryOnRestore = vi.fn();
		await render(
			trash,
			<FocusViewStageGroupHeaderActions
				column={{ ...trash.board.columns[0]!, id: "trash" }}
				onClearTrash={vi.fn()}
				onRestoreFromTrashTask={primaryOnRestore}
			/>,
		);
		await act(async () =>
			container.querySelector<HTMLButtonElement>('[aria-label="重新打开最近结案的任务"]')?.click(),
		);
		expect(siblingOnRestoreFromTrashTask).toHaveBeenCalledWith("new22");
		expect(primaryOnRestore).not.toHaveBeenCalled();
		expect(container.querySelector<HTMLButtonElement>('[aria-label="Clear done"]')?.disabled).toBe(false);
	});

	it("当前设备被设备筛选隐藏时，Start all 与永久删除禁用并说明（即使正聚焦的本机卡还留在列里）", async () => {
		const trash = merge({ columnId: "trash", localCards: [card("keep1", 1)], m2Cards: [card("new22", 5)] });
		const viewControls = {
			devices: [{ isPrimary: true, isHidden: true }],
		} as unknown as SameRepositoryMergedBoardSiblingTaskCardsContextValue["viewControls"];
		await render(
			trash,
			<BoardColumn column={trash.board.columns[0]!} taskSessions={{}} workspacePath={null} onClearTrash={vi.fn()} />,
			viewControls,
		);
		const clearDone = container.querySelector<HTMLButtonElement>('[aria-label="Clear done"]');
		expect(clearDone?.disabled).toBe(true);
		expect(clearDone?.title).toContain("已被设备筛选隐藏");

		await render(
			trash,
			<FocusViewStageGroupHeaderActions
				column={{ ...trash.board.columns[0]!, id: "trash" }}
				onClearTrash={vi.fn()}
			/>,
			viewControls,
		);
		expect(container.querySelector<HTMLButtonElement>('[aria-label="Clear done"]')?.disabled).toBe(true);
	});

	it("其他设备上的兄弟卡不给永久删除（不对来访实例开放）；本机的兄弟项目照常", async () => {
		const deleteTask = vi.fn();
		buildBundle.mockImplementation(() => ({
			onStartTask: siblingOnStartTask,
			onRestoreFromTrashTask: siblingOnRestoreFromTrashTask,
			onDeleteTask: deleteTask,
		}));
		const trash = merge({ columnId: "trash", localCards: [], m2Cards: [card("gone1", 5)] });
		const sibling = trash.siblingTaskCardsByMergedId.get(
			formatSameRepositorySiblingMergedTaskCardId(m2Kanban.id, "gone1"),
		);
		if (!sibling) throw new Error("应有兄弟卡");
		const captured: Array<{ onDeleteTask?: unknown }> = [];
		function Probe({ target }: { target: SameRepositorySiblingTaskCard }) {
			captured.push(useSameRepositorySiblingTaskCardBusinessProps({ sibling: target, columnId: "trash" }));
			return null;
		}
		await render(trash, <Probe target={sibling} />);
		expect(captured.at(-1)?.onDeleteTask).toBeUndefined();

		await render(trash, <Probe target={{ ...sibling, device: { kind: "local" } }} />);
		expect(captured.at(-1)?.onDeleteTask).toBeDefined();
		buildBundle.mockImplementation(() => ({
			onStartTask: siblingOnStartTask,
			onRestoreFromTrashTask: siblingOnRestoreFromTrashTask,
		}));
	});
});
