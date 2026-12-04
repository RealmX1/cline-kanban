import type { RuntimeBoardCard, RuntimeBoardData } from "./api-contract";
import { resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock } from "./task-peer-instance-ownership-transfer-execution-gate";

// 整板快照不拥有跨实例认领状态：浏览器（含没刷新的旧 bundle）发来的整板保存不能写入、改动或去掉
// `taskPeerInstanceOwnershipTransfer`。字段只由专用卡片动作写入。
//
// 被围栏的卡（迁出中、已迁出、等待来源确认）整张冻结：快照里的移列、漏存、换代与内容改动一律以持久版本为准。
// 迁出时 B 拿到的是冻结那一刻的卡片快照，A 上之后的改动不会被带走；墓碑卡则只供查看。
export function preservePersistedTaskPeerInstanceOwnershipTransferAgainstIncomingBoardSnapshot(
	persistedBoard: RuntimeBoardData,
	incomingBoard: RuntimeBoardData,
): RuntimeBoardData {
	const persistedCards = new Map(
		persistedBoard.columns.flatMap((column) =>
			column.cards.map((card) => [card.id, { card, columnId: column.id }] as const),
		),
	);
	const fencedTaskIds = new Set(
		[...persistedCards.values()]
			.filter(({ card }) => resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card) !== null)
			.map(({ card }) => card.id),
	);
	let changed = false;
	const restoreUnfencedCard = (incoming: RuntimeBoardCard): RuntimeBoardCard => {
		const persisted = persistedCards.get(incoming.id)?.card;
		const persistedTransfer = persisted?.taskPeerInstanceOwnershipTransfer;
		if (persisted && persistedTransfer && persisted.createdAt !== incoming.createdAt) {
			changed = true;
			return persisted;
		}
		const incomingTransfer = incoming.taskPeerInstanceOwnershipTransfer;
		if (JSON.stringify(persistedTransfer) === JSON.stringify(incomingTransfer)) return incoming;
		changed = true;
		if (persistedTransfer) return { ...incoming, taskPeerInstanceOwnershipTransfer: persistedTransfer };
		const { taskPeerInstanceOwnershipTransfer: _ignored, ...withoutTransfer } = incoming;
		return withoutTransfer;
	};
	const columns = incomingBoard.columns.map((column) => {
		const cards: RuntimeBoardCard[] = [];
		for (const card of column.cards) {
			if (!fencedTaskIds.has(card.id)) {
				cards.push(restoreUnfencedCard(card));
				continue;
			}
			const persisted = persistedCards.get(card.id);
			if (persisted?.columnId !== column.id) {
				changed = true;
				continue;
			}
			if (persisted.card !== card) changed = true;
			cards.push(persisted.card);
		}
		for (const taskId of fencedTaskIds) {
			const persisted = persistedCards.get(taskId);
			if (!persisted || persisted.columnId !== column.id || cards.some((card) => card.id === taskId)) continue;
			changed = true;
			cards.push(persisted.card);
		}
		return cards.length === column.cards.length && cards.every((card, index) => card === column.cards[index])
			? column
			: { ...column, cards };
	});
	// 快照里整列缺失时，那一列上的围栏卡也不能跟着消失：按持久版本补回这一列（只带围栏卡）。
	const incomingColumnIds = new Set(incomingBoard.columns.map((column) => column.id));
	for (const persistedColumn of persistedBoard.columns) {
		if (incomingColumnIds.has(persistedColumn.id)) continue;
		const fencedCards = persistedColumn.cards.filter((card) => fencedTaskIds.has(card.id));
		if (!fencedCards.length) continue;
		changed = true;
		columns.push({ ...persistedColumn, cards: fencedCards });
	}
	return changed ? { ...incomingBoard, columns } : incomingBoard;
}
