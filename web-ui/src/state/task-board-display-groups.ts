import { isTaskCardMovedOutToPeerInstance } from "@runtime-contract";
import type { BoardCard, BoardColumn, BoardColumnId, BoardDisplayGroup, BoardDisplayGroupId } from "@/types";

export interface TaskBoardDisplayGroupsOptions {
	// 卡片字段还不是已迁出、但同样只该在「已迁出」组里显示的卡（同源合成看板上已有接续卡的来源卡，见
	// same-repository-merged-board.ts）。按显示用的卡 ID。
	cardIdsDisplayedAsMovedOutToPeerInstance?: ReadonlySet<string>;
}

// 已迁到另一台实例的墓碑卡单独成组（优先于搁置）：默认只看迁移后的卡，展开这一组才看到来源上的已迁出卡。
function isMovedOut(card: BoardCard, options?: TaskBoardDisplayGroupsOptions): boolean {
	return (
		isTaskCardMovedOutToPeerInstance(card) || options?.cardIdsDisplayedAsMovedOutToPeerInstance?.has(card.id) === true
	);
}

// 卡不显示在它的真实 Stage 列里（搁置或已迁出）：列内落点、批量启动与清空 Done 都不算它。
export function isTaskCardDisplayedOutsideItsStage(card: BoardCard): boolean {
	return card.taskShelvingState?.isShelved === true || isMovedOut(card);
}

export function projectTaskBoardDisplayGroups(
	columns: readonly BoardColumn[],
	options?: TaskBoardDisplayGroupsOptions,
): BoardDisplayGroup[] {
	const originalStageByTaskId = new Map(
		columns.flatMap((column) => column.cards.map((card) => [card.id, column.id] as const)),
	);
	const movedOutCards = columns.flatMap((column) => column.cards.filter((card) => isMovedOut(card, options)));
	movedOutCards.sort(
		(left, right) =>
			(right.taskPeerInstanceOwnershipTransfer?.lastChangedAtEpochMs ?? 0) -
				(left.taskPeerInstanceOwnershipTransfer?.lastChangedAtEpochMs ?? 0) || left.id.localeCompare(right.id),
	);
	const shelvedCards = columns.flatMap((column) =>
		column.cards.filter((card) => card.taskShelvingState?.isShelved && !isMovedOut(card, options)),
	);
	shelvedCards.sort(
		(left, right) =>
			(right.taskShelvingState?.lastChangedAt ?? 0) - (left.taskShelvingState?.lastChangedAt ?? 0) ||
			left.id.localeCompare(right.id),
	);
	return [
		...columns.map((column) => ({
			...column,
			cards: column.cards.filter((card) => !card.taskShelvingState?.isShelved && !isMovedOut(card, options)),
			originalStageByTaskId,
		})),
		{ id: "shelved", title: "Shelved", cards: shelvedCards, originalStageByTaskId },
		// 只在确有已迁出的卡时出现：从没迁出过任务的看板不多出一个空组。
		...(movedOutCards.length
			? [{ id: "peer_moved_out" as const, title: "已迁出", cards: movedOutCards, originalStageByTaskId }]
			: []),
	];
}

export function resolveTaskCardOriginalStage(group: BoardDisplayGroup, card: BoardCard): BoardColumnId {
	const originalStage =
		group.id === "shelved" || group.id === "peer_moved_out" ? group.originalStageByTaskId?.get(card.id) : group.id;
	if (!originalStage) throw new Error(`任务 ${card.id} 缺少原 Stage。`);
	return originalStage;
}

export function findTaskDisplayGroupId(
	columns: readonly BoardColumn[],
	taskId: string,
	options?: TaskBoardDisplayGroupsOptions,
): BoardDisplayGroupId | null {
	for (const column of columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card)
			return isMovedOut(card, options)
				? "peer_moved_out"
				: card.taskShelvingState?.isShelved
					? "shelved"
					: column.id;
	}
	return null;
}
