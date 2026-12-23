import { isDeepStrictEqual } from "node:util";
import type { RuntimeBoardCard, RuntimeBoardColumnId, RuntimeBoardData } from "../core/api-contract";
import type { TaskMutationIntentWithResolvedActor } from "./workspace-board-persistence-funnel-task-mutation-event-capture-port";

// 保存协议使用 JSON。忽略服务端恢复字段产生的 undefined 属性以及对象键顺序。
export function sameBoardSnapshot(a: RuntimeBoardData | RuntimeBoardCard, b: RuntimeBoardData | RuntimeBoardCard) {
	return isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
}

/**
 * 旧标签页在版本冲突后可能把本地落位重新合入新版本。普通手势已经走 taskCardAction，
 * 整板 PUT 仍可保存其他编辑，但不能凭旧会话改动已有卡的位置。
 */
export function preserveRuntimeSessionColumnPlacement(
	persisted: RuntimeBoardData,
	requested: RuntimeBoardData,
	incoming: RuntimeBoardData,
	intent: TaskMutationIntentWithResolvedActor,
): RuntimeBoardData {
	const actor = intent.resolvedKanbanActor;
	const origin =
		actor.kanbanActorKind === "kanban_peer_instance_forwarded_actor"
			? actor.actorAsResolvedByOriginKanbanInstance
			: actor;
	if (
		intent.taskMutationIntentKind !== "web_ui_workspace_board_state_save" ||
		origin?.kanbanActorKind !==
			"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation"
	)
		return incoming;
	const requestedColumns = new Map(
		requested.columns.flatMap((column) => column.cards.map((card) => [card.id, column.id] as const)),
	);
	const annotated = new Set(
		intent.webUiBoardMutationInitiatorAnnotationsForTaskMutationEventCapture
			?.filter((a) => a.boardMutationInitiator === "web_ui_client_automation_session_facet_driven_column_autoflow")
			.map((a) => a.taskId),
	);
	const before = new Map(
		persisted.columns.flatMap((column) =>
			column.cards.map((card, index) => [card.id, { card, index, columnId: column.id }] as const),
		),
	);
	const restore = new Map<string, { card: RuntimeBoardCard; columnId: RuntimeBoardColumnId; index: number }>();
	for (const column of incoming.columns) {
		for (const card of column.cards) {
			const prior = before.get(card.id);
			if (!prior || card.createdAt !== prior.card.createdAt) continue;
			const from = prior.columnId;
			const to = requestedColumns.get(card.id);
			if (!to || from === "trash" || to === "trash" || (from === to && !annotated.has(card.id))) continue;
			const withoutMove = { ...card, updatedAt: prior.card.updatedAt };
			restore.set(card.id, {
				...prior,
				card: sameBoardSnapshot(withoutMove, prior.card) ? prior.card : card,
			});
		}
	}
	if (!restore.size) return incoming;
	const placements = [...restore.values()].sort((a, b) => a.index - b.index);
	return {
		...incoming,
		columns: incoming.columns.map((column) => {
			const cards = column.cards.filter((card) => !restore.has(card.id));
			for (const entry of placements) if (entry.columnId === column.id) cards.splice(entry.index, 0, entry.card);
			return { ...column, cards };
		}),
	};
}
