import type { BoardColumn, BoardColumnId, BoardDisplayGroupId } from "@/types";

export interface ProgrammaticCardMoveInFlight {
	taskId: string;
	fromColumnId: BoardColumnId;
	toColumnId: BoardColumnId;
	insertAtTop: boolean;
}

function isMatchingProgrammaticCardMove(
	taskId: string | null | undefined,
	fromColumnId: BoardColumnId,
	toColumnId: BoardColumnId,
	programmaticCardMoveInFlight?: ProgrammaticCardMoveInFlight | null,
): boolean {
	return (
		taskId !== null &&
		taskId !== undefined &&
		programmaticCardMoveInFlight?.taskId === taskId &&
		programmaticCardMoveInFlight.fromColumnId === fromColumnId &&
		programmaticCardMoveInFlight.toColumnId === toColumnId
	);
}

export function isAllowedCrossColumnCardMove(
	fromColumnId: BoardColumnId,
	toColumnId: BoardColumnId,
	options?: {
		taskId?: string | null;
		programmaticCardMoveInFlight?: ProgrammaticCardMoveInFlight | null;
	},
): boolean {
	if (fromColumnId === "backlog" && toColumnId === "in_progress") {
		return true;
	}
	if (toColumnId === "trash" && fromColumnId !== "trash") {
		return true;
	}
	if (fromColumnId === "trash" && toColumnId === "review") {
		return true;
	}
	// Free forward drag into the manual-validation buffer (mirrors how In Progress/Review feed
	// the validation step). The reverse — validation → in_progress — is programmatic-only below.
	if ((fromColumnId === "in_progress" || fromColumnId === "review") && toColumnId === "validation") {
		return true;
	}
	// Free reverse drag: pull a card from the manual-validation buffer back into Review (undo the
	// "moved into validation" step). Mirrors review → validation above; pure board re-classification
	// with no session side effects.
	if (fromColumnId === "validation" && toColumnId === "review") {
		return true;
	}
	if (
		(fromColumnId === "in_progress" && toColumnId === "review") ||
		(fromColumnId === "review" && toColumnId === "in_progress") ||
		(fromColumnId === "validation" && toColumnId === "in_progress")
	) {
		return isMatchingProgrammaticCardMove(
			options?.taskId,
			fromColumnId,
			toColumnId,
			options?.programmaticCardMoveInFlight,
		);
	}
	return false;
}

export function findCardColumnId(columns: ReadonlyArray<BoardColumn>, taskId: string): BoardColumnId | null {
	for (const column of columns) {
		if (column.cards.some((card) => card.id === taskId)) {
			return column.id;
		}
	}
	return null;
}

export function isCardDropDisabled(
	columnId: BoardDisplayGroupId,
	activeDragSourceColumnId: BoardDisplayGroupId | null,
	options?: {
		activeDragTaskId?: string | null;
		programmaticCardMoveInFlight?: ProgrammaticCardMoveInFlight | null;
	},
): boolean {
	if (!activeDragSourceColumnId) {
		return false;
	}
	// 已迁出的墓碑卡只读：不能拖进、拖出（含拖进搁置），也不在组内重排。
	if (columnId === "peer_moved_out" || activeDragSourceColumnId === "peer_moved_out") return true;
	if (columnId === "shelved") return activeDragSourceColumnId === "shelved";
	if (activeDragSourceColumnId === "shelved") return false;
	if (columnId === "review") {
		return !isAllowedCrossColumnCardMove(activeDragSourceColumnId, columnId, {
			taskId: options?.activeDragTaskId,
			programmaticCardMoveInFlight: options?.programmaticCardMoveInFlight,
		});
	}
	if (columnId === "backlog") {
		// 别的列不能拖回 backlog；backlog 自身也不接受列内重排——它按 Description 最后更新时间排序
		// （sortBacklogColumnCardsByTaskDescriptionLastUpdatedAtDescending），手动顺序会被立刻覆盖。
		return true;
	}
	if (columnId === "in_progress") {
		if (activeDragSourceColumnId === "backlog" || activeDragSourceColumnId === "in_progress") {
			return false;
		}
		return !isAllowedCrossColumnCardMove(activeDragSourceColumnId, columnId, {
			taskId: options?.activeDragTaskId,
			programmaticCardMoveInFlight: options?.programmaticCardMoveInFlight,
		});
	}
	if (columnId === "validation") {
		return !isAllowedCrossColumnCardMove(activeDragSourceColumnId, columnId, {
			taskId: options?.activeDragTaskId,
			programmaticCardMoveInFlight: options?.programmaticCardMoveInFlight,
		});
	}
	if (columnId === "trash") {
		return activeDragSourceColumnId === "trash";
	}
	return false;
}
