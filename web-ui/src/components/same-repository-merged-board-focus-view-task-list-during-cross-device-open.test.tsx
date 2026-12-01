import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type FrozenSameRepositoryMergedFocusViewTaskList,
	isFrozenSameRepositoryMergedFocusViewTaskListUsableForCrossProjectOpen,
	SameRepositoryMergedFocusViewTaskListDuringCrossDeviceOpen,
} from "@/components/same-repository-merged-board-focus-view-task-list-during-cross-device-open";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
	buildSameRepositoryMergedBoard,
	formatSameRepositorySiblingMergedTaskCardId,
} from "@/state/same-repository-merged-board";
import type { BoardCard, BoardData } from "@/types";
import type { OwningKanbanInstanceDevice } from "@/utils/same-repository-projects-across-kanban-instances";

// 卡片本体与本测试无关：只留 DOM 身份、归属 workspace、可拖性、选中态、动作与单击入口。
const renderedCards = vi.hoisted(
	() =>
		[] as Array<{
			id: string;
			ownerWorkspaceId: string | undefined;
			selected: boolean;
			isDragDisabled: boolean;
			hasStartAction: boolean;
		}>,
);
vi.mock("@/components/board-card", () => ({
	BoardCard: ({
		card,
		draggableId,
		taskCardOwnedByOtherProjectWorkspaceId,
		isDragDisabled,
		selected,
		onClick,
		onStart,
	}: {
		card: BoardCard;
		draggableId?: string;
		taskCardOwnedByOtherProjectWorkspaceId?: string;
		isDragDisabled?: boolean;
		selected?: boolean;
		onClick?: (card: BoardCard) => void;
		onStart?: unknown;
	}) => {
		const id = draggableId ?? card.id;
		renderedCards.push({
			id,
			ownerWorkspaceId: taskCardOwnedByOtherProjectWorkspaceId,
			selected: selected === true,
			isDragDisabled: isDragDisabled === true,
			hasStartAction: onStart !== undefined,
		});
		return (
			<button type="button" data-task-id={id} onClick={() => onClick?.(card)}>
				{card.title}
			</button>
		);
	},
}));
vi.mock("@hello-pangea/dnd", () => ({
	DragDropContext: ({ children }: { children: ReactNode }) => <>{children}</>,
	Droppable: ({
		children,
	}: {
		children: (provided: { innerRef: () => void; droppableProps: object; placeholder: null }) => ReactNode;
	}) => <>{children({ innerRef: () => {}, droppableProps: {}, placeholder: null })}</>,
}));

const M2 = "m2m2m2m2m2m2~cline-kanban";

function card(id: string, updatedAt: number): BoardCard {
	return { id, title: id, prompt: id, startInPlanMode: false, baseRef: "main", createdAt: 7, updatedAt };
}

function review(cards: BoardCard[]): BoardData {
	return { columns: [{ id: "review", title: "Review", cards }] };
}

describe("合成看板跨设备打开在途时的冻结任务列表", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		renderedCards.length = 0;
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("焦点挪到正在打开的那张卡；单击旧主成员的卡按它所在的项目打开", async () => {
		const mergedBoard = buildSameRepositoryMergedBoard({
			members: [
				{
					workspaceId: "cline-kanban",
					device: { kind: "local" } as OwningKanbanInstanceDevice,
					board: review([card("a0001", 1)]),
					sessions: {},
					workspacePath: null,
					isPrimary: true,
					isReadOnly: false,
				},
				{
					workspaceId: M2,
					device: {
						kind: "peer",
						persistentKanbanInstanceId: "m2m2m2m2m2m2",
						displayName: "M2",
						reachabilityStatus: "reachable",
						lastSuccessfulReadAtEpochMs: 1,
					} as OwningKanbanInstanceDevice,
					board: review([card("c0003", 5)]),
					sessions: {},
					workspacePath: null,
					isPrimary: false,
					isReadOnly: false,
				},
			],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
			alwaysVisibleMergedTaskCardId: null,
		});
		const column = mergedBoard.board.columns[0]!;
		const frozen: FrozenSameRepositoryMergedFocusViewTaskList = {
			primaryWorkspaceId: "cline-kanban",
			primaryDevice: { kind: "local" },
			groupWorkspaceIds: new Set(["cline-kanban", M2]),
			selection: { card: card("a0001", 1), column, allColumns: mergedBoard.board.columns },
			taskSessions: {},
			workspacePath: null,
			siblingTaskCardsByMergedId: mergedBoard.siblingTaskCardsByMergedId,
		};
		const onOpenTaskInProject = vi.fn();
		await act(async () =>
			root.render(
				<TooltipProvider>
					<SameRepositoryMergedFocusViewTaskListDuringCrossDeviceOpen
						frozen={frozen}
						targetWorkspaceId={M2}
						targetTaskId="c0003"
						sidebarVisibilityButton={null}
						onOpenTaskInProject={onOpenTaskInProject}
						defaultAgentId={null}
					/>
				</TooltipProvider>,
			),
		);
		const targetId = formatSameRepositorySiblingMergedTaskCardId(M2, "c0003");
		// 此刻当前项目已是目标项目：旧主成员的卡也换成复合 ID、显式带上它自己的 workspace，不串到目标项目。
		const originId = formatSameRepositorySiblingMergedTaskCardId("cline-kanban", "a0001");
		expect(renderedCards.filter((entry) => entry.selected).map((entry) => entry.id)).toContain(targetId);
		const originEntry = renderedCards.find((entry) => entry.id === originId);
		expect(originEntry).toMatchObject({ ownerWorkspaceId: "cline-kanban", selected: false });
		// 冻结列表只读：都不可拖、没有卡片动作。
		expect(renderedCards.every((entry) => entry.isDragDisabled && !entry.hasStartAction)).toBe(true);

		await act(async () => container.querySelector<HTMLButtonElement>(`[data-task-id="${originId}"]`)?.click());
		expect(onOpenTaskInProject).toHaveBeenCalledWith("cline-kanban", "a0001", 7);
	});

	it("只在从冻结时的主成员的 Focus View 发起的打开里使用", () => {
		const frozen: FrozenSameRepositoryMergedFocusViewTaskList = {
			primaryWorkspaceId: "cline-kanban",
			primaryDevice: { kind: "local" },
			groupWorkspaceIds: new Set(["cline-kanban", M2]),
			selection: { card: card("a0001", 1), column: review([]).columns[0]!, allColumns: [] },
			taskSessions: {},
			workspacePath: null,
			siblingTaskCardsByMergedId: new Map(),
		};
		expect(
			isFrozenSameRepositoryMergedFocusViewTaskListUsableForCrossProjectOpen(frozen, {
				repoId: M2,
				originFocusedTaskInProject: { repoId: "cline-kanban" },
			}),
		).toBe(true);
		expect(
			isFrozenSameRepositoryMergedFocusViewTaskListUsableForCrossProjectOpen(frozen, {
				repoId: M2,
				originFocusedTaskInProject: { repoId: "other-project" },
			}),
		).toBe(false);
		expect(
			isFrozenSameRepositoryMergedFocusViewTaskListUsableForCrossProjectOpen(frozen, {
				repoId: M2,
				originFocusedTaskInProject: null,
			}),
		).toBe(false);
		expect(
			isFrozenSameRepositoryMergedFocusViewTaskListUsableForCrossProjectOpen(null, {
				repoId: M2,
				originFocusedTaskInProject: { repoId: "cline-kanban" },
			}),
		).toBe(false);
	});
});
