import type { Command } from "commander";
import type { AllProjectsTaskGroupQueryResult } from "../core/all-projects-task-group-query";
import {
	type RuntimeTaskEstimatedCostBatchResponse,
	type RuntimeTaskEstimatedCostSummary,
	TASK_ESTIMATED_COST_DEFAULT_WINDOW_MINUTES,
	TASK_ESTIMATED_COST_MAXIMUM_WINDOW_MINUTES,
	TASK_ESTIMATED_COST_MINIMUM_WINDOW_MINUTES,
} from "../core/api-contract";

export interface TaskEstimatedCostCliFlagOptions {
	includeEstimatedCost?: boolean;
	estimatedCostWindowMinutes?: number;
}

export interface ResolvedTaskEstimatedCostCliRequest {
	includeEstimatedCost: boolean;
	recentWindowMinutes: number;
}

export function parseEstimatedCostWindowMinutes(value: string): number {
	const parsed = Number(value);
	if (
		!/^\d+$/u.test(value) ||
		!Number.isSafeInteger(parsed) ||
		parsed < TASK_ESTIMATED_COST_MINIMUM_WINDOW_MINUTES ||
		parsed > TASK_ESTIMATED_COST_MAXIMUM_WINDOW_MINUTES
	) {
		throw new Error(
			`--estimated-cost-window-minutes 必须为 ${TASK_ESTIMATED_COST_MINIMUM_WINDOW_MINUTES} 至 ${TASK_ESTIMATED_COST_MAXIMUM_WINDOW_MINUTES} 之间的整数分钟。`,
		);
	}
	return parsed;
}

export function addTaskEstimatedCostCliOptions(command: Command): Command {
	return command
		.option(
			"--include-estimated-cost",
			"显式包含任务的公开 API 等效估算成本：顶层金额只含直接管理会话，Agent 自发子代理（仅统计 Claude、Antigravity、Kimi）单列在 agentSpawnedSubagentUsage，两者相加才是任务合计（默认对 Agent 隐藏，即使 --verbose 也不返回）。",
		)
		.option(
			"--estimated-cost-window-minutes <minutes>",
			`近期滚动窗口分钟数（${TASK_ESTIMATED_COST_MINIMUM_WINDOW_MINUTES}-${TASK_ESTIMATED_COST_MAXIMUM_WINDOW_MINUTES}，默认 ${TASK_ESTIMATED_COST_DEFAULT_WINDOW_MINUTES}；需配合 --include-estimated-cost）。`,
			parseEstimatedCostWindowMinutes,
		);
}

export function resolveTaskEstimatedCostCliRequest(
	options: TaskEstimatedCostCliFlagOptions,
): ResolvedTaskEstimatedCostCliRequest {
	if (!options.includeEstimatedCost && options.estimatedCostWindowMinutes !== undefined) {
		throw new Error("--estimated-cost-window-minutes 必须配合 --include-estimated-cost 使用。");
	}
	return {
		includeEstimatedCost: options.includeEstimatedCost === true,
		recentWindowMinutes: options.estimatedCostWindowMinutes ?? TASK_ESTIMATED_COST_DEFAULT_WINDOW_MINUTES,
	};
}

export function attachEstimatedCostToAllProjectsQueryResult(
	result: AllProjectsTaskGroupQueryResult,
	batchResponse: RuntimeTaskEstimatedCostBatchResponse | null,
	unavailableReason?: string,
): Record<string, unknown> {
	const summaryByKey = new Map<string, RuntimeTaskEstimatedCostSummary>();
	for (const item of batchResponse?.items ?? []) {
		summaryByKey.set(`${item.workspaceId}\0${item.taskId}\0${item.taskIncarnationCreatedAtEpochMs}`, item);
	}
	return {
		...result,
		estimatedCostMetadata: batchResponse
			? {
					status: batchResponse.status,
					unavailableReason: batchResponse.unavailableReason,
					generatedAtEpochMs: batchResponse.generatedAtEpochMs,
					recentWindowMinutes: batchResponse.recentWindowMinutes,
					pricingSnapshotAsOfDate: batchResponse.pricingSnapshotAsOfDate,
				}
			: {
					status: "unavailable" as const,
					unavailableReason: unavailableReason ?? "估算成本查询不可用",
				},
		groups: result.groups.map((group) => ({
			...group,
			tasks: group.tasks.map((task) => ({
				...task,
				estimatedCost: summaryByKey.get(`${task.workspaceId}\0${task.taskId}\0${task.createdAt}`) ?? null,
			})),
		})),
	};
}
