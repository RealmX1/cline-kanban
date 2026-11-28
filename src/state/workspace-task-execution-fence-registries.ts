import type { RuntimeBoardData } from "../core/api-contract";
import {
	createWorkspaceTaskExecutionFenceRegistry,
	type TaskPeerInstanceOwnershipTransferExecutionBlock,
	type WorkspaceTaskExecutionFenceRegistry,
} from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId } from "../core/user-shell-terminal-session-task-id";

// 本 runtime 进程里每个 workspace 一份执行围栏登记，终端会话 manager 与 ACP 会话服务共用。
// 第一次用到某个 workspace 时从持久看板初始化（单飞）；之后只由跨实例迁出 / 认领服务改动，
// 改动前必须先 await 初始化完成，免得初始化读到旧看板、把刚设的围栏覆盖掉。
const registriesByWorkspaceId = new Map<
	string,
	{ registry: WorkspaceTaskExecutionFenceRegistry; initialization: Promise<void> | null }
>();

function ensureEntry(workspaceId: string) {
	let entry = registriesByWorkspaceId.get(workspaceId);
	if (!entry) {
		entry = { registry: createWorkspaceTaskExecutionFenceRegistry(), initialization: null };
		registriesByWorkspaceId.set(workspaceId, entry);
	}
	return entry;
}

export function getWorkspaceTaskExecutionFenceRegistry(workspaceId: string): WorkspaceTaskExecutionFenceRegistry {
	return ensureEntry(workspaceId).registry;
}

export async function ensureWorkspaceTaskExecutionFenceRegistryInitializedFromBoard(
	workspaceId: string,
	loadBoard: () => Promise<RuntimeBoardData | null>,
): Promise<WorkspaceTaskExecutionFenceRegistry> {
	const entry = ensureEntry(workspaceId);
	if (!entry.initialization) {
		const initialization = (async () => {
			const board = await loadBoard();
			if (board) entry.registry.replaceFromBoardCards(board.columns.flatMap((column) => column.cards));
		})();
		entry.initialization = initialization;
		initialization.catch(() => {
			// 读不到看板时不留半成品：下一次调用重新初始化。
			if (entry.initialization === initialization) entry.initialization = null;
		});
	}
	await entry.initialization;
	return entry.registry;
}

// 按会话读所属任务的围栏：协作会话传宿主卡 ID，卡片详情 shell 取前缀后的卡片 ID，其余就是会话 ID 本身。
export function readTaskExecutionFenceOfSession(
	workspaceId: string,
	sessionTaskId: string,
	workspaceTaskId?: string | null,
): TaskPeerInstanceOwnershipTransferExecutionBlock | null {
	return getWorkspaceTaskExecutionFenceRegistry(workspaceId).readTaskExecutionFence(
		workspaceTaskId ??
			parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId(sessionTaskId) ??
			sessionTaskId,
	);
}
