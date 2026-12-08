import type { RuntimeTaskPeerInstanceOwnershipTransfer } from "./peer-task-claim-contract";

// 跨实例认领的执行围栏：一处判定，全入口接线。判定只看卡片字段（持久、整板保存改不动），
// 不看持久 Stop（显式启动会清掉它，不能当围栏用）。
//
// 被围栏的三种状态：
// - 迁出方 requested / frozen：正在迁到别的实例，停止接受输入，会话由迁出服务停下；
// - 迁出方 released：已迁出的墓碑卡，执行归属已经在别的实例上，永不再执行；
// - 认领方 awaiting_source_release：材料已经落到本机，但还没观察到来源 released，不能先跑。

export type TaskPeerInstanceOwnershipTransferExecutionBlockReasonCode =
	| "task_releasing_to_peer_instance"
	| "task_moved_out_to_peer_instance"
	| "task_awaiting_release_from_source_peer_instance"
	| "task_main_session_native_conversation_diverged";

export interface TaskPeerInstanceOwnershipTransferExecutionBlock {
	reasonCode: TaskPeerInstanceOwnershipTransferExecutionBlockReasonCode;
	message: string;
}

export function resolveTaskPeerInstanceOwnershipTransferExecutionBlock(
	transfer: RuntimeTaskPeerInstanceOwnershipTransfer | undefined,
): TaskPeerInstanceOwnershipTransferExecutionBlock | null {
	if (!transfer) return null;
	if (transfer.role === "releasing_to_peer_instance") {
		const peerName = transfer.claimingPeerInstance.displayName;
		if (transfer.phase === "released")
			return {
				reasonCode: "task_moved_out_to_peer_instance",
				message: `任务已迁到「${peerName}」，执行归属在那台实例上；本机上的这张卡只供查看。`,
			};
		return {
			reasonCode: "task_releasing_to_peer_instance",
			message: `任务正在迁到「${peerName}」，迁出期间不接受输入、不启动会话。需要继续在本机做时，先取消迁出。`,
		};
	}
	if (transfer.role === "claimed_from_peer_instance" && transfer.phase === "awaiting_source_release")
		return {
			reasonCode: "task_awaiting_release_from_source_peer_instance",
			message: `任务从「${transfer.sourcePeerInstance.displayName}」认领而来，还在等来源确认迁出，确认之前不能执行。`,
		};
	if (transfer.mainSessionNativeConversationDivergence) {
		const divergence = transfer.mainSessionNativeConversationDivergence;
		return {
			reasonCode: "task_main_session_native_conversation_diverged",
			message: `主会话原生对话（${divergence.agentId}:${divergence.nativeSessionId}）与本机同 UUID 副本存在真实分叉，已保留现场并禁止自动启动或续接：${divergence.summaryMessage}`,
		};
	}
	return null;
}

export function resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card: {
	taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
}): TaskPeerInstanceOwnershipTransferExecutionBlock | null {
	return resolveTaskPeerInstanceOwnershipTransferExecutionBlock(card.taskPeerInstanceOwnershipTransfer);
}

export class TaskExecutionBlockedByPeerInstanceOwnershipTransferError extends Error {
	readonly reasonCode: TaskPeerInstanceOwnershipTransferExecutionBlockReasonCode;
	constructor(block: TaskPeerInstanceOwnershipTransferExecutionBlock) {
		super(block.message);
		this.name = "TaskExecutionBlockedByPeerInstanceOwnershipTransferError";
		this.reasonCode = block.reasonCode;
	}
}

export function assertTaskCardAllowsExecutionUnderPeerInstanceOwnershipTransfer(card: {
	taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
}): void {
	const block = resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card);
	if (block) throw new TaskExecutionBlockedByPeerInstanceOwnershipTransferError(block);
}

// 同步读取的围栏登记：PTY 写入是同步的，读不了看板。每个 workspace 一份，runtime 加载 workspace 时从看板初始化，
// 迁出 / 认领服务设或解围栏时**先改登记、再写卡**（写卡失败再撤回登记），所以登记永远不比卡片宽松。
export interface WorkspaceTaskExecutionFenceRegistry {
	readTaskExecutionFence(workspaceTaskId: string): TaskPeerInstanceOwnershipTransferExecutionBlock | null;
	replaceFromBoardCards(
		cards: Iterable<{ id: string; taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer }>,
	): void;
	setTaskPeerInstanceOwnershipTransfer(
		workspaceTaskId: string,
		transfer: RuntimeTaskPeerInstanceOwnershipTransfer | undefined,
	): void;
}

export function createWorkspaceTaskExecutionFenceRegistry(): WorkspaceTaskExecutionFenceRegistry {
	const fences = new Map<string, TaskPeerInstanceOwnershipTransferExecutionBlock>();
	const apply = (taskId: string, transfer: RuntimeTaskPeerInstanceOwnershipTransfer | undefined) => {
		const block = resolveTaskPeerInstanceOwnershipTransferExecutionBlock(transfer);
		if (block) fences.set(taskId, block);
		else fences.delete(taskId);
	};
	return {
		readTaskExecutionFence: (taskId) => fences.get(taskId) ?? null,
		replaceFromBoardCards: (cards) => {
			fences.clear();
			for (const card of cards) apply(card.id, card.taskPeerInstanceOwnershipTransfer);
		},
		setTaskPeerInstanceOwnershipTransfer: apply,
	};
}
