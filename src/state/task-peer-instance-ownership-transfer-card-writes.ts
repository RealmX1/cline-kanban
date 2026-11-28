import type { RuntimeBoardCard } from "../core/api-contract";
import type { RuntimeTaskPeerInstanceOwnershipTransfer } from "../core/peer-task-claim-contract";
import type { TaskMutationIntentWithResolvedActor } from "./workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadWorkspaceBoardById, mutateWorkspaceState } from "./workspace-state";
import { ensureWorkspaceTaskExecutionFenceRegistryInitializedFromBoard } from "./workspace-task-execution-fence-registries";

// 跨实例认领状态（`taskPeerInstanceOwnershipTransfer`）的唯一写点，迁出与认领两侧共用。
//
// 顺序是安全性的一部分：
// - 收紧（设围栏或推进阶段）：先改同步登记、再写卡。写卡失败时撤回登记。这样登记永远不比卡片宽松，
//   写卡还没落盘的那一刻，同步写入漏斗已经在拦了。
// - 放宽（解除围栏）：先写卡、再改登记。写卡失败时登记保持收紧。
// 调用方负责持有 closure 锁（启动路径也先取这把锁，所以「检查后启动」不会与「设围栏」交错）。

export class TaskPeerInstanceOwnershipTransferCardWriteConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TaskPeerInstanceOwnershipTransferCardWriteConflictError";
	}
}

export interface TaskPeerInstanceOwnershipTransferCardWrite {
	workspaceId: string;
	workspacePath: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
	// 写入前卡片上必须是这个状态（按 claimId 与角色比较；undefined 表示必须没有）。不符时拒绝，防止覆盖别的认领。
	expectedClaimIdBeforeWrite: string | null;
	// 可选：写入前卡片上的角色也必须是这个（同一 claimId 在迁出与认领两侧角色不同，复制卡转认领时要确认仍是复制卡）。
	expectedRoleBeforeWrite?: RuntimeTaskPeerInstanceOwnershipTransfer["role"];
	nextTransfer: RuntimeTaskPeerInstanceOwnershipTransfer | undefined;
	intent: TaskMutationIntentWithResolvedActor;
}

function isLoosening(
	before: RuntimeTaskPeerInstanceOwnershipTransfer | undefined,
	after: RuntimeTaskPeerInstanceOwnershipTransfer | undefined,
): boolean {
	if (!before) return false;
	if (!after) return true;
	return (
		(after.role === "claimed_from_peer_instance" && after.phase === "active") ||
		after.role === "copied_from_peer_instance_without_release_evidence"
	);
}

export async function writeTaskCardPeerInstanceOwnershipTransfer(
	write: TaskPeerInstanceOwnershipTransferCardWrite,
): Promise<RuntimeBoardCard> {
	const registry = await ensureWorkspaceTaskExecutionFenceRegistryInitializedFromBoard(write.workspaceId, () =>
		loadWorkspaceBoardById(write.workspaceId),
	);
	const boardBefore = await loadWorkspaceBoardById(write.workspaceId);
	const cardBefore = boardBefore.columns.flatMap((column) => column.cards).find((card) => card.id === write.taskId);
	const loosening = isLoosening(cardBefore?.taskPeerInstanceOwnershipTransfer, write.nextTransfer);
	if (!loosening) registry.setTaskPeerInstanceOwnershipTransfer(write.taskId, write.nextTransfer);
	try {
		const response = await mutateWorkspaceState<RuntimeBoardCard>(write.workspacePath, write.intent, (state) => {
			let written: RuntimeBoardCard | null = null;
			const columns = state.board.columns.map((column) => {
				const index = column.cards.findIndex((card) => card.id === write.taskId);
				if (index < 0) return column;
				const card = column.cards[index] as RuntimeBoardCard;
				if (card.createdAt !== write.taskIncarnationCreatedAtEpochMs)
					throw new TaskPeerInstanceOwnershipTransferCardWriteConflictError("任务已换代，未写入跨实例认领状态。");
				if (
					(card.taskPeerInstanceOwnershipTransfer?.claimId ?? null) !== write.expectedClaimIdBeforeWrite ||
					(write.expectedRoleBeforeWrite !== undefined &&
						card.taskPeerInstanceOwnershipTransfer?.role !== write.expectedRoleBeforeWrite)
				)
					throw new TaskPeerInstanceOwnershipTransferCardWriteConflictError(
						"卡片上的跨实例认领状态已被另一次认领改动，未写入。",
					);
				const { taskPeerInstanceOwnershipTransfer: _previous, ...rest } = card;
				written = write.nextTransfer ? { ...rest, taskPeerInstanceOwnershipTransfer: write.nextTransfer } : rest;
				const cards = [...column.cards];
				cards[index] = written;
				return { ...column, cards };
			});
			if (!written)
				throw new TaskPeerInstanceOwnershipTransferCardWriteConflictError("任务不在看板上，未写入跨实例认领状态。");
			return { board: { ...state.board, columns }, value: written };
		});
		if (loosening) registry.setTaskPeerInstanceOwnershipTransfer(write.taskId, write.nextTransfer);
		return response.value;
	} catch (error) {
		// 收紧失败：登记回到卡片上的实际状态（仍不比卡片宽松）。
		if (!loosening)
			registry.setTaskPeerInstanceOwnershipTransfer(write.taskId, cardBefore?.taskPeerInstanceOwnershipTransfer);
		throw error;
	}
}
