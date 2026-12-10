import type { RuntimeBoardData } from "./api-contract";

export interface TaskInitiativeMemberCard {
	id: string;
	taskInitiativeId?: string;
}

interface TaskInitiativeBoard<TCard extends TaskInitiativeMemberCard> {
	columns: Array<{ cards: TCard[] }>;
}

export function setTaskInitiativeMembership<
	TCard extends TaskInitiativeMemberCard,
	TBoard extends TaskInitiativeBoard<TCard>,
>(board: TBoard, taskId: string, initiativeId: string | null): { board: TBoard; updated: boolean } {
	let updated = false;
	const columns = board.columns.map((column) => {
		let columnUpdated = false;
		const cards = column.cards.map((card) => {
			if (card.id !== taskId || (card.taskInitiativeId ?? null) === initiativeId) return card;
			updated = true;
			columnUpdated = true;
			if (initiativeId === null) {
				const { taskInitiativeId: _removed, ...withoutInitiative } = card;
				return withoutInitiative as TCard;
			}
			return { ...card, taskInitiativeId: initiativeId };
		});
		return columnUpdated ? { ...column, cards } : column;
	});
	return updated ? { board: { ...board, columns }, updated } : { board, updated };
}

export function preservePersistedTaskInitiativeMembershipAgainstIncomingBoardSnapshot(
	persistedBoard: RuntimeBoardData,
	incomingBoard: RuntimeBoardData,
): RuntimeBoardData {
	const persistedCards = new Map(
		persistedBoard.columns.flatMap((column) => column.cards.map((card) => [card.id, card] as const)),
	);
	return {
		...incomingBoard,
		columns: incomingBoard.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) => {
				const persisted = persistedCards.get(card.id);
				if (
					!persisted ||
					persisted.createdAt !== card.createdAt ||
					persisted.taskInitiativeId === card.taskInitiativeId
				)
					return card;
				if (persisted.taskInitiativeId === undefined) {
					const { taskInitiativeId: _removed, ...withoutInitiative } = card;
					return withoutInitiative;
				}
				return { ...card, taskInitiativeId: persisted.taskInitiativeId };
			}),
		})),
	};
}
