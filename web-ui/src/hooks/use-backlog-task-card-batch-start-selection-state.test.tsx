import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SameRepositoryMergedBoardSiblingTaskCardsContextValue } from "@/components/same-repository-merged-board-sibling-task-cards";
import { useBacklogTaskCardBatchStartSelectionState } from "@/hooks/use-backlog-task-card-batch-start-selection-state";
import {
	buildSameRepositoryMergedBoard,
	formatSameRepositorySiblingMergedTaskCardId,
	type SameRepositoryMergedBoard,
} from "@/state/same-repository-merged-board";
import type { BoardCard, BoardData } from "@/types";
import type { OwningKanbanInstanceDevice } from "@/utils/same-repository-projects-across-kanban-instances";

const LOCAL_DEVICE: OwningKanbanInstanceDevice = { kind: "local" };
const M2_DEVICE = {
	kind: "peer",
	persistentKanbanInstanceId: "m2m2m2m2m2m2",
	displayName: "M2",
	reachabilityStatus: "reachable",
	lastSuccessfulReadAtEpochMs: 1,
} as OwningKanbanInstanceDevice;
const M2 = "m2m2m2m2m2m2~cline-kanban";

function card(id: string, overrides: Partial<BoardCard> = {}): BoardCard {
	return {
		id,
		title: id,
		prompt: id,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function backlog(cards: BoardCard[]): BoardData {
	return { columns: [{ id: "backlog", title: "Backlog", cards }] };
}

function merged(localBoard: BoardData, m2Board: BoardData, m2IsReadOnly = false): SameRepositoryMergedBoard {
	return buildSameRepositoryMergedBoard({
		members: [
			{
				workspaceId: "cline-kanban",
				device: LOCAL_DEVICE,
				board: localBoard,
				sessions: {},
				workspacePath: null,
				isPrimary: true,
				isReadOnly: false,
			},
			{
				workspaceId: M2,
				device: M2_DEVICE,
				board: m2Board,
				sessions: {},
				workspacePath: null,
				isPrimary: false,
				isReadOnly: m2IsReadOnly,
			},
		],
		cardOrdering: "segmented_by_device_local_first",
		hiddenDeviceKeys: new Set(),
		alwaysVisibleMergedTaskCardId: null,
	});
}

type HookResult = ReturnType<typeof useBacklogTaskCardBatchStartSelectionState>;

describe("useBacklogTaskCardBatchStartSelectionState", () => {
	let container: HTMLDivElement;
	let root: Root;
	let latest: HookResult | null = null;
	const startCurrentProjectBacklogTasks = vi.fn();
	const siblingOnStartTask = vi.fn();
	const siblingTaskCards = {
		buildTaskCardActionHandlerBundleForOtherProjectTaskCard: vi.fn(() => ({ onStartTask: siblingOnStartTask })),
	} as unknown as SameRepositoryMergedBoardSiblingTaskCardsContextValue;

	function Harness(props: {
		isEnabled?: boolean;
		scopeKey?: string;
		board: BoardData;
		mergedBoard?: SameRepositoryMergedBoard | null;
		isCurrentProjectReadOnly?: boolean;
	}) {
		latest = useBacklogTaskCardBatchStartSelectionState({
			isEnabled: props.isEnabled ?? true,
			selectionScopeKey: props.scopeKey ?? "single:cline-kanban",
			currentProjectBoard: props.board,
			sameRepositoryMergedBoard: props.mergedBoard ?? null,
			sameRepositorySiblingTaskCards: props.mergedBoard ? siblingTaskCards : null,
			isCurrentProjectReadOnly: props.isCurrentProjectReadOnly ?? false,
			startCurrentProjectBacklogTasks,
		});
		return null;
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		startCurrentProjectBacklogTasks.mockReset();
		siblingOnStartTask.mockReset();
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		latest = null;
	});

	it("未启用时不提供选择；搁置的卡与只读设备上的卡不能选", async () => {
		const board = backlog([
			card("a0001"),
			card("b0002", { taskShelvingState: { isShelved: true, lastChangedAt: 1 } }),
		]);
		await act(async () => root.render(<Harness board={board} isEnabled={false} />));
		expect(latest?.contextValue).toBeNull();

		const mergedBoard = merged(board, backlog([card("c0003")]), true);
		await act(async () => root.render(<Harness board={board} mergedBoard={mergedBoard} />));
		expect([...(latest?.contextValue?.selectableTaskCardKeys ?? [])]).toEqual(["a0001"]);
	});

	it("跨设备勾选后确认：本机的卡一次交给本机启动，其他设备的卡逐张交给那台设备；确认框按设备分组、本机在前", async () => {
		const localBoard = backlog([card("a0001"), card("a0002")]);
		const mergedBoard = merged(localBoard, backlog([card("c0003")]));
		const siblingKey = formatSameRepositorySiblingMergedTaskCardId(M2, "c0003");
		await act(async () => root.render(<Harness board={localBoard} mergedBoard={mergedBoard} />));
		act(() => {
			latest?.contextValue?.toggleTaskCardSelection(siblingKey);
			latest?.contextValue?.toggleTaskCardSelection("a0002");
			latest?.contextValue?.toggleTaskCardSelection("a0001");
		});
		act(() => latest?.contextValue?.toggleTaskCardSelection("a0001"));
		expect(
			latest?.contextValue?.selectedTaskCardGroups.map((group) => [group.device?.kind, group.taskCards.length]),
		).toEqual([
			["local", 1],
			["peer", 1],
		]);

		act(() => latest?.contextValue?.requestStartSelectedTaskCards());
		expect(latest?.pendingConfirmationGroups?.map((group) => group.taskCards.map((taskCard) => taskCard.id))).toEqual(
			[["a0002"], ["c0003"]],
		);
		act(() => latest?.confirmStartSelectedTaskCards());
		expect(startCurrentProjectBacklogTasks).toHaveBeenCalledWith(["a0002"]);
		expect(siblingTaskCards.buildTaskCardActionHandlerBundleForOtherProjectTaskCard).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceId: M2, taskCard: expect.objectContaining({ id: "c0003" }) }),
		);
		expect(siblingOnStartTask).toHaveBeenCalledWith("c0003");
		expect(latest?.pendingConfirmationGroups).toBeNull();
		expect(latest?.contextValue?.selectedTaskCardKeys.size).toBe(0);
	});

	it("离开 Backlog 的卡自动退出选择；换项目或范围清空选择", async () => {
		await act(async () => root.render(<Harness board={backlog([card("a0001"), card("a0002")])} />));
		act(() => {
			latest?.contextValue?.toggleTaskCardSelection("a0001");
			latest?.contextValue?.toggleTaskCardSelection("a0002");
		});
		await act(async () => root.render(<Harness board={backlog([card("a0002")])} />));
		expect([...(latest?.contextValue?.selectedTaskCardKeys ?? [])]).toEqual(["a0002"]);
		// 普通看板只有一组、不标设备。
		expect(latest?.contextValue?.selectedTaskCardGroups.map((group) => group.device)).toEqual([null]);

		await act(async () => root.render(<Harness board={backlog([card("a0002")])} scopeKey="single:other" />));
		expect(latest?.contextValue?.selectedTaskCardKeys.size).toBe(0);
	});

	it("当前打开的是只读的远端项目时，它的卡不能选", async () => {
		const board = backlog([card("a0001")]);
		await act(async () => root.render(<Harness board={board} isCurrentProjectReadOnly />));
		expect(latest?.contextValue?.selectableTaskCardKeys.size).toBe(0);
	});

	it("原卡被删、同号新卡进了 Backlog：新卡不继承选择，确认时也不发起", async () => {
		await act(async () => root.render(<Harness board={backlog([card("a0001", { createdAt: 1 })])} />));
		act(() => latest?.contextValue?.toggleTaskCardSelection("a0001"));
		act(() => latest?.contextValue?.requestStartSelectedTaskCards());
		expect(latest?.pendingConfirmationGroups?.[0]?.taskCards.map((taskCard) => taskCard.id)).toEqual(["a0001"]);

		await act(async () => root.render(<Harness board={backlog([card("a0001", { createdAt: 2 })])} />));
		expect(latest?.contextValue?.selectedTaskCardKeys.size).toBe(0);
		expect(latest?.pendingConfirmationGroups).toBeNull();
		act(() => latest?.confirmStartSelectedTaskCards());
		expect(startCurrentProjectBacklogTasks).not.toHaveBeenCalled();
	});

	it("卡暂时不可选（所在设备变只读、被筛掉）后选择即移除，回来时不会带着旧勾选复活", async () => {
		const localBoard = backlog([card("a0001")]);
		const m2Board = backlog([card("c0003")]);
		const siblingKey = formatSameRepositorySiblingMergedTaskCardId(M2, "c0003");
		await act(async () => root.render(<Harness board={localBoard} mergedBoard={merged(localBoard, m2Board)} />));
		act(() => latest?.contextValue?.toggleTaskCardSelection(siblingKey));
		expect(latest?.contextValue?.selectedTaskCardKeys.has(siblingKey)).toBe(true);

		await act(async () =>
			root.render(<Harness board={localBoard} mergedBoard={merged(localBoard, m2Board, true)} />),
		);
		await act(async () => root.render(<Harness board={localBoard} mergedBoard={merged(localBoard, m2Board)} />));
		expect(latest?.contextValue?.selectedTaskCardKeys.size).toBe(0);
	});
});
