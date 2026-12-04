import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTaskStartActions } from "@/hooks/use-task-start-actions";
import type { BoardCard, BoardData } from "@/types";

const CARD_CREATED_AT = 1_000;

function createCard(id: string, prompt = "Do something"): BoardCard {
	return {
		id,
		title: prompt,
		prompt,
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt: CARD_CREATED_AT,
		updatedAt: Date.now(),
	};
}

function incarnations(taskIds: string[]) {
	return taskIds.map((taskId) => ({ taskId, expectedTaskIncarnationCreatedAtEpochMs: CARD_CREATED_AT }));
}

function createBoard({
	backlogCards,
	inProgressCards = [],
}: {
	backlogCards: BoardCard[];
	inProgressCards?: BoardCard[];
}): BoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: backlogCards },
			{ id: "in_progress", title: "In Progress", cards: inProgressCards },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
}

type TaskStartActionsSnapshot = ReturnType<typeof useTaskStartActions>;

function TaskStartActionsHarness({
	board,
	handleStartTask,
	handleStartAllBacklogTasks,
	onSnapshot,
}: {
	board: BoardData;
	handleStartTask: (taskId: string) => void;
	handleStartAllBacklogTasks: (taskIds?: string[]) => void;
	onSnapshot: (snapshot: TaskStartActionsSnapshot) => void;
}): null {
	const actions = useTaskStartActions({
		board,
		handleCreateTask: () => null,
		handleCreateTasks: () => [],
		handleStartTask,
		handleStartAllBacklogTasks,
		setSelectedTaskId: () => {},
	});

	useEffect(() => {
		onSnapshot(actions);
	}, [actions, onSnapshot]);

	return null;
}

describe("useTaskStartActions 按 id 启动 Backlog 卡", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let latestSnapshot: TaskStartActionsSnapshot | null;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		latestSnapshot = null;
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function requireSnapshot(): TaskStartActionsSnapshot {
		if (!latestSnapshot) {
			throw new Error("Expected useTaskStartActions snapshot.");
		}
		return latestSnapshot;
	}

	async function renderHarness({
		board,
		handleStartTask,
		handleStartAllBacklogTasks,
	}: {
		board: BoardData;
		handleStartTask: (taskId: string) => void;
		handleStartAllBacklogTasks: (taskIds?: string[]) => void;
	}): Promise<void> {
		await act(async () => {
			root.render(
				createElement(TaskStartActionsHarness, {
					board,
					handleStartTask,
					handleStartAllBacklogTasks,
					onSnapshot: (snapshot) => {
						latestSnapshot = snapshot;
					},
				}),
			);
		});
	}

	it("稳定启动入口读取更新后的看板，不启动刚离开 backlog 的卡", async () => {
		const handleStartTask = vi.fn();
		const handleStartAllBacklogTasks = vi.fn();
		const board = createBoard({ backlogCards: [createCard("task-1", "First"), createCard("task-2", "Second")] });
		await renderHarness({ board, handleStartTask, handleStartAllBacklogTasks });
		const first = requireSnapshot();
		const changedBoard = createBoard({
			backlogCards: [createCard("task-2", "Second")],
			inProgressCards: [createCard("task-1", "First")],
		});
		await renderHarness({ board: changedBoard, handleStartTask, handleStartAllBacklogTasks });
		expect(requireSnapshot().handleStartTaskFromBoard).toBe(first.handleStartTaskFromBoard);
		expect(requireSnapshot().handleStartBacklogTaskCardsOfSelectedIncarnations).toBe(
			first.handleStartBacklogTaskCardsOfSelectedIncarnations,
		);
		act(() => first.handleStartBacklogTaskCardsOfSelectedIncarnations(incarnations(["task-1", "task-2"])));
		expect(handleStartTask).toHaveBeenCalledTimes(1);
		expect(handleStartTask).toHaveBeenCalledWith("task-2");
		expect(handleStartAllBacklogTasks).not.toHaveBeenCalled();
	});

	it("多张 Backlog 卡（去重、跳过空 id）一同交给批量启动", async () => {
		const handleStartTask = vi.fn();
		const handleStartAllBacklogTasks = vi.fn();
		await renderHarness({
			board: createBoard({
				backlogCards: [createCard("task-1"), createCard("task-2"), createCard("task-3")],
				inProgressCards: [createCard("task-4")],
			}),
			handleStartTask,
			handleStartAllBacklogTasks,
		});

		act(() => {
			requireSnapshot().handleStartBacklogTaskCardsOfSelectedIncarnations(
				incarnations(["task-1", "task-3", "task-1", " ", "task-4", "missing"]),
			);
		});
		expect(handleStartAllBacklogTasks).toHaveBeenCalledTimes(1);
		expect(handleStartAllBacklogTasks).toHaveBeenCalledWith(["task-1", "task-3"]);
		expect(handleStartTask).not.toHaveBeenCalled();
	});

	it("按选中时的代次核对：整板里已是同号新卡的跳过", async () => {
		// 回归（RVF）：多选确认期间整板先收到同号新卡、列表广播仍显示旧卡时，曾按任务号启动了新卡。
		const handleStartTask = vi.fn();
		const handleStartAllBacklogTasks = vi.fn();
		await renderHarness({
			board: createBoard({ backlogCards: [{ ...createCard("task-1"), createdAt: 2 }, createCard("task-2")] }),
			handleStartTask,
			handleStartAllBacklogTasks,
		});
		act(() => {
			requireSnapshot().handleStartBacklogTaskCardsOfSelectedIncarnations([
				{ taskId: "task-1", expectedTaskIncarnationCreatedAtEpochMs: 1 },
				{ taskId: "task-2", expectedTaskIncarnationCreatedAtEpochMs: CARD_CREATED_AT },
			]);
		});
		expect(handleStartTask).toHaveBeenCalledWith("task-2");
		expect(handleStartTask).toHaveBeenCalledTimes(1);
		expect(handleStartAllBacklogTasks).not.toHaveBeenCalled();
	});

	it("整板里确认期间已被搁置、或进入跨实例迁移围栏的卡跳过：只剩一张时也不交给会解除搁置的单卡启动", async () => {
		// 回归（RVF 第二轮）：列表广播仍显示可启动时，整板已收到搁置；单卡启动会解除 Backlog 卡的搁置再启动。
		const handleStartTask = vi.fn();
		const handleStartAllBacklogTasks = vi.fn();
		await renderHarness({
			board: createBoard({
				backlogCards: [
					{ ...createCard("shelved"), taskShelvingState: { isShelved: true, lastChangedAt: 5 } },
					{
						...createCard("migrating"),
						taskPeerInstanceOwnershipTransfer: {
							role: "releasing_to_peer_instance",
							claimId: "22222222-2222-4222-8222-222222222222",
							claimingPeerInstance: {
								persistentKanbanInstanceId: "m2instance01",
								displayName: "M2",
								grantId: "g",
							},
							phase: "frozen",
							busyStrategy: "wait_until_ready",
							requestedAtEpochMs: 1,
							lastChangedAtEpochMs: 1,
						},
					},
					createCard("ready"),
				],
			}),
			handleStartTask,
			handleStartAllBacklogTasks,
		});
		act(() =>
			requireSnapshot().handleStartBacklogTaskCardsOfSelectedIncarnations(
				incarnations(["shelved", "migrating", "ready"]),
			),
		);
		expect(handleStartTask).toHaveBeenCalledWith("ready");
		expect(handleStartTask).toHaveBeenCalledTimes(1);
		act(() => requireSnapshot().handleStartBacklogTaskCardsOfSelectedIncarnations(incarnations(["shelved"])));
		expect(handleStartTask).toHaveBeenCalledTimes(1);
		expect(handleStartAllBacklogTasks).not.toHaveBeenCalled();
	});

	it("没有仍在 Backlog 的卡时什么都不做", async () => {
		const handleStartTask = vi.fn();
		const handleStartAllBacklogTasks = vi.fn();
		await renderHarness({
			board: createBoard({ backlogCards: [], inProgressCards: [createCard("task-1")] }),
			handleStartTask,
			handleStartAllBacklogTasks,
		});

		act(() => {
			requireSnapshot().handleStartBacklogTaskCardsOfSelectedIncarnations(incarnations(["task-1"]));
			requireSnapshot().handleStartBacklogTaskCardsOfSelectedIncarnations([]);
		});
		expect(handleStartTask).not.toHaveBeenCalled();
		expect(handleStartAllBacklogTasks).not.toHaveBeenCalled();
	});

	it("卡面 Start：Backlog 卡与非 Backlog 卡都交给单卡启动", async () => {
		const handleStartTask = vi.fn();
		const handleStartAllBacklogTasks = vi.fn();
		await renderHarness({
			board: createBoard({ backlogCards: [createCard("task-1")], inProgressCards: [createCard("task-2")] }),
			handleStartTask,
			handleStartAllBacklogTasks,
		});

		act(() => {
			requireSnapshot().handleStartTaskFromBoard("task-1");
			requireSnapshot().handleStartTaskFromBoard("task-2");
		});
		expect(handleStartTask.mock.calls).toEqual([["task-1"], ["task-2"]]);
		expect(handleStartAllBacklogTasks).not.toHaveBeenCalled();
	});
});
