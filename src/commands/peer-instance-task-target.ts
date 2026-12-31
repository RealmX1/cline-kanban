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
	// --expect-task-incarnation：写命令把它交给所属实例核对，同号任务被删除重建后不会写到新卡上。
	expectedTaskIncarnationCreatedAtEpochMs: number | null;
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
	"deployment-status",
	"get",
	"search",
	"list",
	"conversation-session list",
	"conversation-session get",
	"main-session-handover prepare",
	"main-session-handover request",
	"main-session-handover status",
	"main-session-handover cancel",
	"main-session-handover retry",
	"message",
	"message-status",
	"create",
	"update",
	"start",
	"resume",
	"shelve",
	"unshelve",
	"trash",
	"delete",
	"file list",
	"file inspect",
]);

// 会改变目标卡的子命令；只有它们接受 --expect-task-incarnation。
const TASK_SUBCOMMANDS_WRITING_TO_ONE_PEER_INSTANCE_TASK: ReadonlySet<string> = new Set([
	"main-session-handover request",
	"message",
	"update",
	"start",
	"resume",
	"shelve",
	"unshelve",
	"trash",
	"delete",
]);

class UnpairedTargetError extends Error {}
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
	throw new UnpairedTargetError(`没有名为或 ID 为「${wanted}」的已配对实例；用 kanban instance peer list 查看。`);
}

export async function activatePeerInstanceTaskTargetFromCommandOptions(input: {
	options: { instance?: string; project?: string; expectTaskIncarnation?: string };
	taskSubcommandPath: string;
	// 子命令自己的 --project-path（若有）。它指本机项目，与 --instance 同给是自相矛盾的请求。
	subcommandLocalProjectPath?: string;
	// 子命令 --task-id 的取值来源（commander 的 getOptionValueSource）。
	// conversation-session 的 --task-id 缺省取本机当前任务，跨实例时这个缺省值指的是另一台机器上的同号任务。
	subcommandTaskIdOptionValueSource?: string;
	listPairedPeers: () => Promise<PairedPeerKanbanInstanceSummary[]>;
	onUnpairedMessage?: (input: {
		instance: string;
		project: string;
		error: unknown;
		expectedCreatedAt?: number;
	}) => void;
}): Promise<void> {
	const instance = input.options.instance?.trim();
	const project = input.options.project?.trim();
	const hasExpectTaskIncarnationOption = input.options.expectTaskIncarnation !== undefined;
	const expectTaskIncarnation = input.options.expectTaskIncarnation?.trim();
	if (!instance) {
		if (project) throw new Error("--project 只与 --instance 一起使用；本机项目请用 --project-path。");
		// file send / file pull 使用 --to-instance / --from-instance 并自行消费 --expect-task-incarnation，不在此拦。
		if (
			hasExpectTaskIncarnationOption &&
			input.taskSubcommandPath !== "file send" &&
			input.taskSubcommandPath !== "file pull"
		) {
			throw new Error("--expect-task-incarnation 只与 --instance 一起使用。");
		}
		return;
	}
	if (!project) throw new Error("--instance 需要同时用 --project 指明所属实例上的项目 ID（workspaceId）。");
	if (!TASK_SUBCOMMANDS_SUPPORTING_PEER_INSTANCE_TARGET.has(input.taskSubcommandPath)) {
		throw new Error(`kanban task ${input.taskSubcommandPath} 暂不支持 --instance；请在所属实例上执行这个命令。`);
	}
	if (input.subcommandLocalProjectPath?.trim()) {
		throw new Error("--project-path 指本机项目，不能与 --instance 一起使用；所属实例上的项目用 --project 指定。");
	}
	if (
		input.taskSubcommandPath.startsWith("conversation-session ") &&
		input.subcommandTaskIdOptionValueSource !== undefined &&
		input.subcommandTaskIdOptionValueSource !== "cli"
	) {
		throw new Error("跨实例时必须显式给出 --task-id：缺省值是本机当前会话所属的任务，不是所属实例上的任务。");
	}
	let expectedTaskIncarnationCreatedAtEpochMs: number | null = null;
	if (hasExpectTaskIncarnationOption) {
		if (!TASK_SUBCOMMANDS_WRITING_TO_ONE_PEER_INSTANCE_TASK.has(input.taskSubcommandPath)) {
			throw new Error(
				`--expect-task-incarnation 只用于改变一张卡的命令（${[...TASK_SUBCOMMANDS_WRITING_TO_ONE_PEER_INSTANCE_TASK].join("、")}）。`,
			);
		}
		const parsed = expectTaskIncarnation ? Number(expectTaskIncarnation) : Number.NaN;
		if (!Number.isSafeInteger(parsed) || parsed <= 0) {
			throw new Error("--expect-task-incarnation 需要卡片的创建时间（毫秒时间戳，见 task get 输出的 createdAt）。");
		}
		expectedTaskIncarnationCreatedAtEpochMs = parsed;
	}
	const peers = await input.listPairedPeers();
	let peer: PairedPeerKanbanInstanceSummary;
	try {
		peer = resolvePairedPeerKanbanInstanceSummaryByNameOrId(peers, instance);
	} catch (error) {
		if (!(error instanceof UnpairedTargetError) || input.taskSubcommandPath !== "message" || !input.onUnpairedMessage)
			throw error;
		input.onUnpairedMessage({
			instance,
			project,
			error,
			expectedCreatedAt: expectedTaskIncarnationCreatedAtEpochMs ?? undefined,
		});
		return;
	}
	activeTarget = {
		qualifiedWorkspaceId: buildPeerKanbanInstanceQualifiedWorkspaceId({
			persistentKanbanInstanceId: peer.persistentKanbanInstanceId,
			workspaceId: project,
		}),
		workspaceIdOnOwningInstance: project,
		owningInstance: { persistentKanbanInstanceId: peer.persistentKanbanInstanceId, displayName: peer.displayName },
		workspaceLabel: `${peer.displayName} / ${project}`,
		expectedTaskIncarnationCreatedAtEpochMs,
	};
}

// preAction 钩子里失败的请求：错误已经以 JSON 打印到 stdout，cli.ts 只需要按失败退出。
export class PeerInstanceTaskTargetRejectedAndReportedError extends Error {}

export function expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget(): {
	expectedTaskIncarnationCreatedAtEpochMs?: number;
} {
	return activeTarget?.expectedTaskIncarnationCreatedAtEpochMs
		? { expectedTaskIncarnationCreatedAtEpochMs: activeTarget.expectedTaskIncarnationCreatedAtEpochMs }
		: {};
}

// 给仍然只认本机项目的代码路径用：带着跨实例目标走到这里说明接线遗漏，必须失败而不是悄悄改成操作本机项目。
export function assertNoActivePeerInstanceTaskTarget(): void {
	if (activeTarget) {
		throw new Error("这个命令路径只能操作本机项目，不能与 --instance 一起使用。");
	}
}
