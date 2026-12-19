import { describe, expect, it } from "vitest";
import { buildTaskCardBusinessProps } from "@/components/task-card-business-props";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { normalizeBoardData } from "@/state/board-state";
import { isTaskCardDisplayedOutsideItsStage } from "@/state/task-board-display-groups";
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
describe("真实 Stage 与 Shelved / 已迁出", () => {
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
	it("五个 Stage 的搁置卡都不算在真实 Stage 里，持久看板与置顶意图原样保留", () => {
		const original = board();
		for (const stage of stages) {
			const column = original.columns.find((candidate) => candidate.id === stage);
			expect(column?.cards.map((task) => isTaskCardDisplayedOutsideItsStage(task))).toEqual([true, false]);
		}
		expect(original.columns.every((column) => column.cards.length === 2)).toBe(true);
		expect(normalizeBoardData(original)?.columns[0]?.cards[0]?.taskShelvingState).toEqual({
			isShelved: true,
			lastChangedAt: 1,
		});
	});
	it("移到 Review 入口只给 In Progress（交还回合）与 Validation（撤回验证）卡", () => {
		const action = () => {};
		for (const stage of stages) {
			const props = buildTaskCardBusinessProps({
				card: card(stage),
				columnId: stage,
				handlers: { onMoveToReviewTask: action, moveToReviewLoadingById: { [stage]: true } },
			});
			expect(props.onMoveToReview).toBe(stage === "in_progress" || stage === "validation" ? action : undefined);
			// 两种来源列的在途都让按钮转圈并禁用。
			expect(props.isMoveToReviewLoading).toBe(stage === "in_progress" || stage === "validation");
		}
	});
	it("已启动过的 Backlog 卡保留详情入口，隐藏编辑和启动", () => {
		const open = () => {};
		const props = buildTaskCardBusinessProps({
			card: { ...card("old"), mostRecentlyLaunchedAgentSessionAgentId: "codex" },
			columnId: "backlog",
			handlers: { onStartTask: () => {}, onEditTask: () => {} },
			onActivateCard: open,
		});
		expect(props.onClick).toBe(open);
		expect(props.onStart).toBeUndefined();
		expect(props.onOpenTaskEditor).toBeUndefined();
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

describe("已迁到另一台实例的卡", () => {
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

	it("已迁出的墓碑卡（含同时搁置的）不算在真实 Stage 里；迁出进行中的卡仍在原 Stage", () => {
		expect(isTaskCardDisplayedOutsideItsStage(withTransfer(card("moved"), releasing("released")))).toBe(true);
		expect(isTaskCardDisplayedOutsideItsStage(withTransfer(card("moved-shelved", true), releasing("released")))).toBe(
			true,
		);
		expect(isTaskCardDisplayedOutsideItsStage(withTransfer(card("moving"), releasing("frozen")))).toBe(false);
	});

	it("迁移进行中与已迁出的卡不给启动、移列、编辑与搁置，迁移进行中的卡不能删", () => {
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
