// 任务告警与失败档案：浏览器侧读取助手，把 tRPC 细节挡在这里。
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeTaskIncidentHistoryResponse } from "@/runtime/types";

export async function fetchTaskIncidentHistoryPage(input: {
	workspaceId: string;
	taskId: string;
	beforeSequence?: number;
	limit?: number;
}): Promise<RuntimeTaskIncidentHistoryResponse> {
	return await getRuntimeTrpcClient(input.workspaceId).runtime.getTaskIncidentHistory.query({
		taskId: input.taskId,
		...(input.beforeSequence !== undefined ? { beforeSequence: input.beforeSequence } : {}),
		...(input.limit !== undefined ? { limit: input.limit } : {}),
	});
}
