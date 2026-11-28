// `kanban task incident-history`：只读查询任务告警与失败档案（L2）。
//
// 优先问运行时；运行时不在线时直接打开档案读取（与 `kanban diagnostics` 一样不依赖 daemon），并在结果里标明来源。
// 档案只用于观察与取证：这里只读，不写任何状态。

import { TRPCClientError } from "@trpc/client";
import type { Command } from "commander";

import {
	type RuntimeTaskIncidentHistoryRequest,
	type RuntimeTaskIncidentHistoryResponse,
	runtimeTaskIncidentHistoryRequestSchema,
} from "../core/api-contract";
import { resolveProjectInputPath } from "../projects/project-path";
import { loadWorkspaceContext } from "../state/workspace-state";
import {
	getTaskIncidentEventArchiveDirectory,
	TaskIncidentEventArchive,
} from "../task-incident-event-archive/task-incident-event-archive";
import { resolveTaskIncidentHistoryQueryScope } from "../task-incident-event-archive/task-incident-history-query-scope";

type RuntimeTaskIncidentHistoryQuery = (
	workspaceId: string,
	input: RuntimeTaskIncidentHistoryRequest,
	timeoutMs: number,
) => Promise<RuntimeTaskIncidentHistoryResponse>;

export type TaskIncidentHistoryCliResponse = RuntimeTaskIncidentHistoryResponse & {
	querySource: "runtime" | "archive_file_fallback";
};

export async function queryTaskIncidentHistoryForCli(input: {
	taskId?: string;
	projectPath?: string;
	limit?: string;
	beforeSequence?: string;
	queryRuntime: RuntimeTaskIncidentHistoryQuery;
	environment?: NodeJS.ProcessEnv;
}): Promise<TaskIncidentHistoryCliResponse> {
	const environment = input.environment ?? process.env;
	const taskId = input.taskId?.trim() || environment.KANBAN_TASK_ID?.trim();
	const projectPath = input.projectPath?.trim() || environment.KANBAN_PROJECT_PATH?.trim();
	if (!taskId || !projectPath)
		throw new Error(
			"缺少 Task 身份：请指定 --task-id / --project-path，或在含 KANBAN_TASK_ID / KANBAN_PROJECT_PATH 的任务会话中调用；不会从 cwd 推测。",
		);
	const request = runtimeTaskIncidentHistoryRequestSchema.parse({
		taskId,
		limit: Number(input.limit ?? 50),
		...(input.beforeSequence ? { beforeSequence: Number(input.beforeSequence) } : {}),
	});
	const workspace = await loadWorkspaceContext(resolveProjectInputPath(projectPath, process.cwd()), {
		autoCreateIfMissing: false,
	});
	try {
		return { ...(await input.queryRuntime(workspace.workspaceId, request, 10_000)), querySource: "runtime" };
	} catch (error) {
		// 权限拒绝与输入错误不走离线回落，避免把真正的门禁错误伪装成网络故障。
		if (error instanceof TRPCClientError && ["UNAUTHORIZED", "FORBIDDEN", "BAD_REQUEST"].includes(error.data?.code))
			throw error;
		// 离线回落严格只读：只读打开档案（库不存在时返回空、绝不新建），也不读看板（读看板可能顺带触发快照
		// 投影恢复写入），因此不按卡片创建时刻过滤——短 ID 被复用的旧卡告警可能混入，运行时在线时没有这个问题。
		const archive = new TaskIncidentEventArchive(getTaskIncidentEventArchiveDirectory(), { readOnly: true });
		try {
			const scope = await resolveTaskIncidentHistoryQueryScope({
				workspaceId: workspace.workspaceId,
				taskCardCreatedAt: null,
			});
			const page = await archive.list({
				workspaceIds: scope.workspaceIds,
				taskId: request.taskId,
				beforeSequence: request.beforeSequence,
				limit: request.limit ?? 50,
			});
			return { ok: true, ...page, querySource: "archive_file_fallback" };
		} finally {
			await archive.close();
		}
	}
}

export function registerTaskIncidentHistoryCommand(
	task: Command,
	dependencies: {
		queryRuntime: RuntimeTaskIncidentHistoryQuery;
		runTaskCommand: (operation: () => Promise<TaskIncidentHistoryCliResponse>) => Promise<void>;
	},
): void {
	task
		.command("incident-history")
		.description(
			"只读查询本 Task 的告警与失败历史（会话告警、异常退出、自动续跑、回收失败、worktree 改动恢复失败等），新到旧分页；运行时不可用时直接读档案。",
		)
		.option("--task-id <id>", "Task ID；默认 KANBAN_TASK_ID。")
		.option("--project-path <path>", "main checkout 路径；默认 KANBAN_PROJECT_PATH。")
		.option("--limit <count>", "每页条数（1–200）。", "50")
		.option("--before-sequence <sequence>", "上一页返回的 nextBeforeSequence。")
		.action(async (options: { taskId?: string; projectPath?: string; limit: string; beforeSequence?: string }) => {
			await dependencies.runTaskCommand(() =>
				queryTaskIncidentHistoryForCli({ ...options, queryRuntime: dependencies.queryRuntime }),
			);
		});
}
