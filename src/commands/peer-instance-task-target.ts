// `kanban task … --instance <名称|ID> --project <workspaceId>`：把任务命令指向另一个已配对实例上的项目。
// CLI 始终只连本机 runtime：这里把目标解析成限定项目 ID，之后的请求由本机 runtime 转发到所属实例。
// 不带 --instance 时这里什么都不做，任务命令的行为与以前完全一致。

import type { PairedPeerKanbanInstanceSummary } from "../core/peer-kanban-instance-access-contract";
import { buildPeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";

export interface ActivePeerInstanceTaskTarget {
	qualifiedWorkspaceId: string;
	workspaceIdOnOwningInstance: string;
	owningInstance: { persistentKanbanInstanceId: string; displayName: string };
	// 人读标签，出现在输出与报错里；不是文件系统路径。
	workspaceLabel: string;
}

let activeTarget: ActivePeerInstanceTaskTarget | null = null;

export function getActivePeerInstanceTaskTarget(): ActivePeerInstanceTaskTarget | null {
	return activeTarget;
}

export function resetActivePeerInstanceTaskTargetForTest(): void {
	activeTarget = null;
}

// 已接入跨实例目标的子命令（相对 `kanban task` 的命令路径）。其余子命令带 --instance 时直接拒绝：
// 它们会在 CLI 进程里读写本机的项目状态文件，对着另一个实例的项目执行只会读错或写错地方。
export const TASK_SUBCOMMANDS_SUPPORTING_PEER_INSTANCE_TARGET: ReadonlySet<string> = new Set([
	"get",
	"list",
	"conversation-session list",
	"conversation-session get",
	"message",
	"message-status",
	"create",
	"update",
	"start",
	"shelve",
	"unshelve",
]);

export function resolvePairedPeerKanbanInstanceSummaryByNameOrId(
	peers: readonly PairedPeerKanbanInstanceSummary[],
	nameOrId: string,
): PairedPeerKanbanInstanceSummary {
	const wanted = nameOrId.trim();
	const byId = peers.find((peer) => peer.persistentKanbanInstanceId === wanted);
	if (byId) return byId;
	const byName = peers.filter((peer) => peer.displayName.toLowerCase() === wanted.toLowerCase());
	if (byName.length === 1 && byName[0]) return byName[0];
	if (byName.length > 1) throw new Error(`有 ${byName.length} 个已配对实例都叫「${wanted}」，请改用实例 ID。`);
	throw new Error(`没有名为或 ID 为「${wanted}」的已配对实例；用 kanban instance peer list 查看。`);
}

export async function activatePeerInstanceTaskTargetFromCommandOptions(input: {
	options: { instance?: string; project?: string };
	taskSubcommandPath: string;
	listPairedPeers: () => Promise<PairedPeerKanbanInstanceSummary[]>;
}): Promise<void> {
	const instance = input.options.instance?.trim();
	const project = input.options.project?.trim();
	if (!instance) {
		if (project) throw new Error("--project 只与 --instance 一起使用；本机项目请用 --project-path。");
		return;
	}
	if (!project) throw new Error("--instance 需要同时用 --project 指明所属实例上的项目 ID（workspaceId）。");
	if (!TASK_SUBCOMMANDS_SUPPORTING_PEER_INSTANCE_TARGET.has(input.taskSubcommandPath)) {
		throw new Error(`kanban task ${input.taskSubcommandPath} 暂不支持 --instance；请在所属实例上执行这个命令。`);
	}
	const peer = resolvePairedPeerKanbanInstanceSummaryByNameOrId(await input.listPairedPeers(), instance);
	activeTarget = {
		qualifiedWorkspaceId: buildPeerKanbanInstanceQualifiedWorkspaceId({
			persistentKanbanInstanceId: peer.persistentKanbanInstanceId,
			workspaceId: project,
		}),
		workspaceIdOnOwningInstance: project,
		owningInstance: { persistentKanbanInstanceId: peer.persistentKanbanInstanceId, displayName: peer.displayName },
		workspaceLabel: `${peer.displayName} / ${project}`,
	};
}

// 给仍然只认本机项目的代码路径用：带着跨实例目标走到这里说明接线遗漏，必须失败而不是悄悄改成操作本机项目。
export function assertNoActivePeerInstanceTaskTarget(): void {
	if (activeTarget) {
		throw new Error("这个命令路径只能操作本机项目，不能与 --instance 一起使用。");
	}
}
