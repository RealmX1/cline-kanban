// 跨项目「最近活跃任务」切换面板（docs/context-cross-project-recently-active-task-switcher.md）的浏览器侧传输助手。
// 把 tRPC 细节挡在这里，hook / 组件只管状态编排（同 findings-query.ts 的分层）。
//
// 面板的主数据不经这里：条目随 projects_updated 广播（RuntimeProjectSummary.crossProjectTaskSwitcherEntries）。
// 这里只有两件按需的事：记「我最后打开」、统一任务视图 30 天 / 全部时间窗的扩展快照。卡片动作（含置顶）走 taskCardAction，见
// task-card-action-commands-for-any-workspace.ts。

import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonRequest,
	RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse,
	RuntimeRecordTaskOpenedByUserResponse,
} from "@/runtime/types";

// 非 workspace-scoped（按 input.workspaceId 写）；连接 scope 用目标项目即可。
export async function recordTaskOpenedByUserOnRuntime(
	workspaceId: string,
	taskId: string,
	taskIncarnationCreatedAtEpochMs?: number,
): Promise<RuntimeRecordTaskOpenedByUserResponse> {
	return await getRuntimeTrpcClient(workspaceId).projects.recordTaskOpenedByUser.mutate({
		workspaceId,
		taskId,
		taskIncarnationCreatedAtEpochMs,
	});
}

export async function fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon(
	currentWorkspaceId: string | null,
	request: RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonRequest,
): Promise<RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse> {
	return await getRuntimeTrpcClient(
		currentWorkspaceId,
	).projects.listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon.query(request);
}
