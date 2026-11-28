import type { DropResult } from "@hello-pangea/dnd";
import { describe, expect, it } from "vitest";
import { buildTaskCardBusinessProps } from "@/components/task-card-business-props";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { normalizeBoardData, resolveTaskCardDropFromDragResultByTaskId } from "@/state/board-state";
import { isCardDropDisabled } from "@/state/drag-rules";
import { findTaskDisplayGroupId, projectTaskBoardDisplayGroups } from "@/state/task-board-display-groups";
import { collectTasksPinnedToTaskPinboard } from "@/state/task-pinboard-pinning";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";

const stages: BoardColumnId[] = ["backlog", "in_progress", "review", "validation", "trash"];
const card = (id: string, isShelved = false, lastChangedAt = 1): BoardCard => ({
	id,
	title: id,
	prompt: id,
	startInPlanMode: false,
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
	...(isShelved ? { taskShelvingState: { isShelved, lastChangedAt }, pinnedToTaskPinboardAt: 1 } : {}),
});
const board = (): BoardData => ({
	columns: stages.map((id, index) => ({ id, title: id, cards: [card(id, true, index + 1), card(`active-${id}`)] })),
});
function drop(taskId: string, source: string, destination: string, index = 0): DropResult {
	return {
		draggableId: taskId,
		type: "CARD",
		source: { droppableId: source, index: 0 },
		destination: { droppableId: destination, index },
		reason: "DROP",
		mode: "FLUID",
		combine: null,
	};
}

describe("真实 Stage 与 Shelved 展示分组", () => {
	it("共享卡片领域层每份会话集合只扫描一次，并按真实任务归属隔离活动", () => {
		let collectionScans = 0;
		const summaries = new Proxy<Record<string, RuntimeTaskSessionSummary>>(
			{
				"task-a": { taskId: "task-a" } as RuntimeTaskSessionSummary,
				"task-b": { taskId: "task-b" } as RuntimeTaskSessionSummary,
				"side-a": {
					taskId: "side-a",
					taskConversationSessionMetadata: { workspaceTaskId: "task-a" },
				} as RuntimeTaskSessionSummary,
			},
			{
				ownKeys(target) {
					collectionScans += 1;
					return Reflect.ownKeys(target);
				},
			},
		);
		const observations = (id: string) =>
			buildTaskCardBusinessProps({ card: card(id), columnId: "review", handlers: {}, taskSessions: summaries })
				.taskConversationSessionActivityObservations;
		expect(observations("task-a")?.map((entry) => entry.sessionId)).toEqual(["task-a", "side-a"]);
		expect(observations("task-b")?.map((entry) => entry.sessionId)).toEqual(["task-b"]);
		expect(collectionScans).toBe(1);
	});
	it("五个 Stage 的搁置卡只在最后一组出现，保留完整持久看板和置顶意图", () => {
		const original = board();
		const groups = projectTaskBoardDisplayGroups(original.columns);
		expect(groups.map((group) => group.id)).toEqual([...stages, "shelved"]);
		expect(groups.find((group) => group.id === "shelved")?.cards.map((task) => task.id)).toEqual(
			[...stages].reverse(),
		);
		expect(groups.slice(0, 5).flatMap((group) => group.cards.map((task) => task.id))).toEqual(
			stages.map((stage) => `active-${stage}`),
		);
		expect(original.columns.every((column) => column.cards.length === 2)).toBe(true);
		expect(collectTasksPinnedToTaskPinboard(original)).toEqual([]);
		expect(normalizeBoardData(original)?.columns[0]?.cards[0]?.taskShelvingState).toEqual({
			isShelved: true,
			lastChangedAt: 1,
		});
	});
	it.each(stages)("搁置 %s 卡拖回原 Stage 仅取消搁置", (stage) => {
		expect(resolveTaskCardDropFromDragResultByTaskId(board(), drop(stage, "shelved", stage))).toEqual({
			taskCardDropKind: "task_card_shelving_state_changed",
			taskId: stage,
			isShelved: false,
		});
	});
	it("拖入 Shelved、组内不排序，搁置 Backlog 可拖到 In Progress 启动", () => {
		expect(
			resolveTaskCardDropFromDragResultByTaskId(board(), drop("active-review", "review", "shelved")),
		).toMatchObject({ taskCardDropKind: "task_card_shelving_state_changed", isShelved: true });
		expect(resolveTaskCardDropFromDragResultByTaskId(board(), drop("review", "shelved", "shelved", 2))).toEqual({
			taskCardDropKind: "no_effective_task_card_drop",
		});
		expect(
			resolveTaskCardDropFromDragResultByTaskId(board(), drop("backlog", "shelved", "in_progress")),
		).toMatchObject({
			taskCardDropKind: "task_card_moved_between_board_columns",
			fromColumnId: "backlog",
			toColumnId: "in_progress",
		});
		expect(resolveTaskCardDropFromDragResultByTaskId(board(), drop("review", "shelved", "validation"))).toEqual({
			taskCardDropKind: "no_effective_task_card_drop",
		});
	});
	it("显示索引绕过隐藏卡，按任务 ID 和可见目标锚点定位", () => {
		const original = board();
		original.columns[1]?.cards.push(card("second-active"));
		expect(
			resolveTaskCardDropFromDragResultByTaskId(original, drop("active-review", "review", "validation")),
		).toMatchObject({ taskId: "active-review", destinationIndex: 1 });
		expect(
			resolveTaskCardDropFromDragResultByTaskId(original, drop("second-active", "in_progress", "in_progress")),
		).toMatchObject({ taskId: "second-active", destinationIndex: 1 });
	});
	it("Shelved 卡片动作按原 Stage 判断，仅保留 Backlog 的单独启动", () => {
		const action = () => {};
		for (const stage of stages) {
			const props = buildTaskCardBusinessProps({
				card: card(stage, true),
				columnId: stage,
				handlers: {
					onStartTask: action,
					onMoveToReviewTask: action,
					onMoveToValidationTask: action,
					onRestoreFromTrashTask: action,
					onMoveToTrashTask: action,
				},
			});
			expect(props.onStart).toBe(stage === "backlog" ? action : undefined);
			expect(props.onMoveToReview).toBeUndefined();
			expect(props.onMoveToValidation).toBeUndefined();
			expect(props.onRestoreFromTrash).toBeUndefined();
			expect(props.onMoveToTrash).toBeUndefined();
		}
	});
});

describe("已迁到另一台实例的卡（已迁出分组）", () => {
	const releasing = (phase: "requested" | "frozen" | "released", lastChangedAtEpochMs = 1) => ({
		role: "releasing_to_peer_instance" as const,
		claimId: "00000000-0000-4000-8000-000000000001",
		claimingPeerInstance: { persistentKanbanInstanceId: "bbbbbbbbbbbb", displayName: "M2", grantId: "g" },
		phase,
		busyStrategy: "wait_until_ready" as const,
		requestedAtEpochMs: 1,
		lastChangedAtEpochMs,
	});
	const withTransfer = (base: BoardCard, transfer: BoardCard["taskPeerInstanceOwnershipTransfer"]): BoardCard => ({
		...base,
		taskPeerInstanceOwnershipTransfer: transfer,
	});

	it("已迁出的墓碑卡只出现在「已迁出」一组（优先于搁置），按迁出时间新的在前；迁出进行中的卡留在原 Stage", () => {
		const columns: BoardData["columns"] = [
			{
				id: "in_progress",
				title: "In Progress",
				cards: [
					withTransfer(card("moved-old"), releasing("released", 1)),
					withTransfer(card("moving"), releasing("frozen")),
					withTransfer(card("moved-shelved", true), releasing("released", 5)),
				],
			},
			{ id: "review", title: "Review", cards: [withTransfer(card("moved-new"), releasing("released", 9))] },
		];
		const groups = projectTaskBoardDisplayGroups(columns);
		expect(groups.find((group) => group.id === "peer_moved_out")?.cards.map((task) => task.id)).toEqual([
			"moved-new",
			"moved-shelved",
			"moved-old",
		]);
		expect(groups.find((group) => group.id === "in_progress")?.cards.map((task) => task.id)).toEqual(["moving"]);
		expect(groups.find((group) => group.id === "shelved")?.cards).toEqual([]);
		expect(findTaskDisplayGroupId(columns, "moved-shelved")).toBe("peer_moved_out");
	});

	it("不能拖进、拖出已迁出分组；迁移进行中与已迁出的卡不给启动、移列、编辑与搁置，迁移进行中的卡不能删", () => {
		expect(isCardDropDisabled("peer_moved_out", "in_progress")).toBe(true);
		expect(isCardDropDisabled("shelved", "peer_moved_out")).toBe(true);
		expect(isCardDropDisabled("review", "peer_moved_out")).toBe(true);
		const handlers = {
			onStartTask: () => undefined,
			onMoveToTrashTask: () => undefined,
			onSetTaskShelvingState: () => undefined,
			onDeleteTask: () => undefined,
			onEditTask: () => undefined,
		};
		const fenced = buildTaskCardBusinessProps({
			card: withTransfer(card("moving"), releasing("frozen")),
			columnId: "backlog",
			handlers,
		});
		expect(fenced.onStart).toBeUndefined();
		expect(fenced.onOpenTaskEditor).toBeUndefined();
		expect(fenced.onSetTaskShelvingState).toBeUndefined();
		expect(fenced.onDeleteTask).toBeUndefined();
		const movedOut = buildTaskCardBusinessProps({
			card: withTransfer(card("moved"), releasing("released")),
			columnId: "review",
			handlers,
		});
		expect(movedOut.onMoveToTrash).toBeUndefined();
		expect(movedOut.onSetTaskShelvingState).toBeUndefined();
		expect(movedOut.onDeleteTask).toBeDefined();
	});
});
