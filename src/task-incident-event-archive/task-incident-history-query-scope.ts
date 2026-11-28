// 任务告警历史的查询范围：哪些 workspace ID、从什么时刻起算。运行时查询与 CLI 离线回落共用。
//
// - workspace：本项目，加上已经合并进来的重复项目。合并时会把来源项目的历史改挂到目标项目，但那一步失败只留
//   stderr、不阻断合并；读时把来源 ID 一并纳入，这段历史就不会从正常入口消失。
// - 时刻：卡片的创建时刻。档案按 workspace + 卡片短 ID 归属、且随任务长期保留，旧卡永久删除后若有新卡复用
//   同一短 ID，只按 ID 查会把旧卡的告警串到新卡上。卡片已不在看板上（永久删除）时不设下界。

import { listCompletedDuplicateProjectConsolidationSourceWorkspaceIdsMergedInto } from "../state/duplicate-project-consolidation-status";

export interface TaskIncidentHistoryQueryScope {
	readonly workspaceIds: string[];
	readonly occurredAtOrAfter?: number;
}

export async function resolveTaskIncidentHistoryQueryScope(input: {
	workspaceId: string;
	/** 卡片当前的创建时刻；拿不到（离线回落、卡片已永久删除）时为 null。 */
	taskCardCreatedAt: number | null;
}): Promise<TaskIncidentHistoryQueryScope> {
	let mergedSourceWorkspaceIds: string[] = [];
	try {
		mergedSourceWorkspaceIds = await listCompletedDuplicateProjectConsolidationSourceWorkspaceIdsMergedInto(
			input.workspaceId,
		);
	} catch {
		// 合并控制记录读不了只影响「来源项目遗留历史」这一小部分，不让整个查询失败。
	}
	return {
		workspaceIds: [input.workspaceId, ...mergedSourceWorkspaceIds.filter((id) => id !== input.workspaceId)],
		...(input.taskCardCreatedAt === null ? {} : { occurredAtOrAfter: input.taskCardCreatedAt }),
	};
}
