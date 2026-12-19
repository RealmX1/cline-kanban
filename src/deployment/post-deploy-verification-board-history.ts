import type { RuntimeBoardData } from "../core/api-contract";
import { kanbanBoardCardWorkUnitQualifiedReferenceSchema } from "../core/inter-work-unit-relation-ledger-event-contract";
import type { ActivatedKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture } from "../inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import { loadWorkspaceBoardById } from "../state/workspace-state";
import type { ReconcileGroupBoardTask, VerificationColumnChange } from "./post-deploy-verification-state";

function instanceKey(id: string, createdAt: number) {
	return `${id}:${createdAt}`;
}

export function boardColumnsChanged(previous: RuntimeBoardData, current: RuntimeBoardData): boolean {
	const columns = new Map(
		previous.columns.flatMap((column) =>
			column.cards.map((card) => [instanceKey(card.id, card.createdAt), column.id] as const),
		),
	);
	for (const column of current.columns) {
		for (const card of column.cards) {
			const key = instanceKey(card.id, card.createdAt);
			if (columns.get(key) !== column.id) return true;
			columns.delete(key);
		}
	}
	return columns.size > 0;
}

type History = {
	cursor: number;
	byInstance: Map<string, VerificationColumnChange[]>;
};

/** 账本是真相源。每个运行时仅首读回放历史，之后按提交序号增量读取。只在内存保留影响入组和退出的列变化。 */
export function createVerificationBoardReader(
	ledger: Pick<ActivatedKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture["ledgerClient"], "listCommittedEvents">,
) {
	const histories = new Map<string, History>();
	return async (workspaceId: string): Promise<ReconcileGroupBoardTask[]> => {
		const board = await loadWorkspaceBoardById(workspaceId, {
			requireCompleteRead: true,
			requireExistingBoard: true,
		});
		let history = histories.get(workspaceId);
		if (!history) {
			history = { cursor: 0, byInstance: new Map() };
			histories.set(workspaceId, history);
		}
		const limit = 1000;
		for (;;) {
			const batch = await ledger.listCommittedEvents({
				subjectWorkspaceId: workspaceId,
				eventFamily: "task_mutation_event",
				afterGlobalCommittedEventSequence: history.cursor,
				limit,
			});
			for (const event of batch) {
				// 并发读取同一页只追加一次。
				if (event.globalCommittedEventSequence <= history.cursor) continue;
				history.cursor = event.globalCommittedEventSequence;
				const payload = event.eventPayload;
				const columnId = payload.toBoardColumnId ?? payload.boardColumnIdAtCreation;
				if (
					columnId !== "validation" &&
					columnId !== "backlog" &&
					columnId !== "trash" &&
					columnId !== "review" &&
					columnId !== "in_progress"
				)
					continue;
				const subject = kanbanBoardCardWorkUnitQualifiedReferenceSchema.safeParse(payload.subjectKanbanBoardCard);
				if (
					!subject.success ||
					subject.data.workspaceId !== workspaceId ||
					subject.data.taskId !== event.subjectTaskId
				)
					continue;
				const key = instanceKey(subject.data.taskId, subject.data.taskIncarnationCreatedAtEpochMs);
				const changes = history.byInstance.get(key) ?? [];
				changes.push({
					occurredAt: event.occurredAt,
					columnId,
					fromValidation: payload.fromBoardColumnId === "validation",
				});
				history.byInstance.set(key, changes);
			}
			if (batch.length < limit) break;
		}
		const { byInstance } = history;
		return board.columns.flatMap((column) =>
			column.cards.map((card) => ({
				taskId: card.id,
				columnId: column.id,
				taskIncarnationCreatedAtEpochMs: card.createdAt,
				columnChanges: byInstance.get(instanceKey(card.id, card.createdAt)),
			})),
		);
	};
}
