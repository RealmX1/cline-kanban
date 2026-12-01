import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { findCardSelection } from "@/state/board-state";
import { isTaskCardDisplayedOutsideItsStage } from "@/state/task-board-display-groups";
import type { BoardData, TaskEditorSubmitOptions } from "@/types";
import { isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer } from "@/utils/peer-task-claim-card-presentation";

interface UseTaskStartActionsInput {
	board: BoardData;
	handleCreateTask: (options?: TaskEditorSubmitOptions) => string | null;
	handleCreateTasks: (prompts: string[], options?: TaskEditorSubmitOptions) => string[];
	handleStartTask: (taskId: string) => void;
	handleStartAllBacklogTasks: (taskIds?: string[]) => void;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
}

export interface UseTaskStartActionsResult {
	handleCreateAndStartTask: (options?: TaskEditorSubmitOptions) => string | null;
	handleCreateAndStartTasks: (prompts: string[], options?: TaskEditorSubmitOptions) => string[];
	handleCreateStartAndOpenTask: (options?: TaskEditorSubmitOptions) => string | null;
	handleStartTaskFromBoard: (taskId: string) => void;
	// 一同发起指定的几张 Backlog 卡（多选发起用）：按选中时的代次核对，不在 Backlog 的、整板里已是同号新卡的、
	// 已搁置或迁移围栏中的跳过。
	// 阶段级「启动全部」已退役：人用多选发起，AI 用 `kanban task list --column backlog` + `kanban task start --task-id`。
	handleStartBacklogTaskCardsOfSelectedIncarnations: (
		taskCards: readonly { taskId: string; expectedTaskIncarnationCreatedAtEpochMs: number }[],
	) => void;
}

export function useTaskStartActions({
	board,
	handleCreateTask,
	handleCreateTasks,
	handleStartTask,
	handleStartAllBacklogTasks,
	setSelectedTaskId,
}: UseTaskStartActionsInput): UseTaskStartActionsResult {
	// 事件入口读取最新状态，避免每个 session tick 改变整棵卡片树的 handler 身份。
	const latestTaskStartBoardRef = useRef({ board });
	latestTaskStartBoardRef.current = { board };
	const [pendingTaskStartAfterCreateIds, setPendingTaskStartAfterCreateIds] = useState<string[] | null>(null);

	const startBacklogTasks = useCallback(
		(taskIds: string[]) => {
			const { board } = latestTaskStartBoardRef.current;
			const backlogTaskIds = [...new Set(taskIds.filter((taskId) => taskId.trim().length > 0))].filter((taskId) => {
				const selection = findCardSelection(board, taskId);
				return selection?.column.id === "backlog";
			});

			if (backlogTaskIds.length === 0) {
				return;
			}

			if (backlogTaskIds.length === 1) {
				const firstTaskId = backlogTaskIds[0];
				if (!firstTaskId) {
					return;
				}
				handleStartTask(firstTaskId);
				return;
			}
			handleStartAllBacklogTasks(backlogTaskIds);
		},
		[handleStartAllBacklogTasks, handleStartTask],
	);

	const handleStartBacklogTaskCardsOfSelectedIncarnations = useCallback(
		(taskCards: readonly { taskId: string; expectedTaskIncarnationCreatedAtEpochMs: number }[]) => {
			const { board } = latestTaskStartBoardRef.current;
			// 按当前项目的整板复核（它比列表广播新）：只剩一张时走单卡启动，而单卡启动会解除 Backlog 卡的搁置，
			// 所以确认期间被搁置、进入跨实例迁移围栏的卡要在这里跳过，与多张时的批量启动同一判据。
			startBacklogTasks(
				taskCards
					.filter(({ taskId, expectedTaskIncarnationCreatedAtEpochMs }) => {
						const selection = findCardSelection(board, taskId);
						return (
							selection?.card.createdAt === expectedTaskIncarnationCreatedAtEpochMs &&
							!isTaskCardDisplayedOutsideItsStage(selection.card) &&
							!isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(selection.card)
						);
					})
					.map(({ taskId }) => taskId),
			);
		},
		[startBacklogTasks],
	);

	const handleStartTaskFromBoard = useCallback(
		(taskId: string) => {
			const { board } = latestTaskStartBoardRef.current;
			const selection = findCardSelection(board, taskId);
			if (!selection || selection.column.id !== "backlog") {
				handleStartTask(taskId);
				return;
			}
			startBacklogTasks([taskId]);
		},
		[handleStartTask, startBacklogTasks],
	);

	const handleCreateAndStartTask = useCallback(
		(options?: TaskEditorSubmitOptions): string | null => {
			const taskId = handleCreateTask(options);
			if (!taskId) {
				return null;
			}
			setPendingTaskStartAfterCreateIds([taskId]);
			return taskId;
		},
		[handleCreateTask],
	);

	const handleCreateAndStartTasks = useCallback(
		(prompts: string[], options?: TaskEditorSubmitOptions): string[] => {
			const taskIds = handleCreateTasks(prompts, options);
			if (taskIds.length === 0) {
				return [];
			}
			setPendingTaskStartAfterCreateIds(taskIds);
			return taskIds;
		},
		[handleCreateTasks],
	);

	const handleCreateStartAndOpenTask = useCallback(
		(options?: TaskEditorSubmitOptions): string | null => {
			const taskId = handleCreateTask(options);
			if (!taskId) {
				return null;
			}
			setPendingTaskStartAfterCreateIds([taskId]);
			if (!options?.keepDialogOpen) {
				setSelectedTaskId(taskId);
			}
			return taskId;
		},
		[handleCreateTask, setSelectedTaskId],
	);

	useEffect(() => {
		if (!pendingTaskStartAfterCreateIds || pendingTaskStartAfterCreateIds.length === 0) {
			return;
		}
		const allInBacklog = pendingTaskStartAfterCreateIds.every((taskId) => {
			const selection = findCardSelection(board, taskId);
			return selection?.column.id === "backlog";
		});
		if (!allInBacklog) {
			return;
		}
		startBacklogTasks(pendingTaskStartAfterCreateIds);
		setPendingTaskStartAfterCreateIds(null);
	}, [board, pendingTaskStartAfterCreateIds, startBacklogTasks]);

	return {
		handleCreateAndStartTask,
		handleCreateAndStartTasks,
		handleCreateStartAndOpenTask,
		handleStartTaskFromBoard,
		handleStartBacklogTaskCardsOfSelectedIncarnations,
	};
}
