// 监控对外接口的请求与响应形状（查询，外加「给条目判真假」这一个只改监控自身数据的写动作）。CLI 与运行时共用；这个文件不依赖看板内部，CLI 可以直接导入。

import { z } from "zod";
import { type PendingItem, pendingItemSchema } from "./pending-item";

export const DISPATCHED_WORK_MONITORING_PENDING_ITEM_LIST_LIMIT_MAX = 500;

export const listMonitoringPendingItemsRequestSchema = z.object({
	/** unresolved：还没关闭的（默认）；closed：已关闭的；all：全部。 */
	status: z.enum(["unresolved", "closed", "all"]).default("unresolved"),
	ruleId: z.string().optional(),
	workspaceId: z.string().optional(),
	taskId: z.string().optional(),
	limit: z.number().int().min(1).max(DISPATCHED_WORK_MONITORING_PENDING_ITEM_LIST_LIMIT_MAX).default(50),
});
export type ListMonitoringPendingItemsRequest = z.input<typeof listMonitoringPendingItemsRequestSchema>;

export const listMonitoringPendingItemsResponseSchema = z.object({
	/** 最近发现的在前。 */
	items: z.array(pendingItemSchema),
	/** 符合筛选条件的总数（可能多于返回的条数）。 */
	totalCount: z.number().int().nonnegative(),
});
export type ListMonitoringPendingItemsResponse = z.infer<typeof listMonitoringPendingItemsResponseSchema>;

export const getMonitoringPendingItemRequestSchema = z.object({ id: z.string().min(1) });
export const getMonitoringPendingItemResponseSchema = z.object({ item: pendingItemSchema.nullable() });
export type GetMonitoringPendingItemResponse = z.infer<typeof getMonitoringPendingItemResponseSchema>;

export const judgeMonitoringPendingItemRequestSchema = z.object({
	id: z.string().min(1),
	/** real：确有其事；false_alarm：误报（条目就此关闭，计入这条规则的误报数）。 */
	verdict: z.enum(["real", "false_alarm"]),
	judgedBy: z.enum(["patrol", "task_agent", "human"]),
	note: z.string().max(500).nullable().default(null),
});
export type JudgeMonitoringPendingItemRequest = z.input<typeof judgeMonitoringPendingItemRequestSchema>;
export const judgeMonitoringPendingItemResponseSchema = z.object({ item: pendingItemSchema.nullable() });
export type JudgeMonitoringPendingItemResponse = z.infer<typeof judgeMonitoringPendingItemResponseSchema>;

const observationGapSchema = z.object({
	scope: z.enum(["tasks", "deliveries", "executions", "publications", "expected_models", "creation_origins"]),
	workspaceId: z.string(),
	reason: z.string(),
});

export const monitoringStatusResponseSchema = z.object({
	/** 隔离环境默认仅观察。 */
	mode: z.enum(["observe", "notify"]),
	/** 循环是否启用。被总开关关掉时为 false：这时下面的数字都停在原地，没有人在看。 */
	enabled: z.boolean(),
	runtimeProcessInstanceId: z.string(),
	loopStartedAt: z.number(),
	tickIntervalMs: z.number(),
	/** 最近一拍开始的时刻（不论成没成）；还没跑过第一拍为 null。 */
	lastTickAt: z.number().nullable(),
	/** 最近一次读完并归并的时刻；从没读完过为 null。 */
	lastCompletedTickAt: z.number().nullable(),
	/** 到现在连续多少拍没读完。 */
	consecutiveIncompleteTickCount: z.number().int().nonnegative(),
	lastTickOutcome: z
		.enum(["completed", "skipped_previous_still_running", "timed_out", "failed", "standing_by_other_runtime_active"])
		.nullable(),
	lastTickDurationMs: z.number().nullable(),
	/** 最近一拍没读到的范围：这些范围里的情况是未知，不是正常。 */
	lastObservationGaps: z.array(observationGapSchema),
	lastObservedTaskCount: z.number().nullable(),
	unresolvedPendingItemCount: z.number().int().nonnegative(),
	storageDirectory: z.string(),
});
export type MonitoringStatusResponse = z.infer<typeof monitoringStatusResponseSchema>;

export const monitoringScorecardResponseSchema = z.object({
	since: z.number(),
	rules: z.array(
		z.object({
			ruleId: z.string(),
			originIncidentCode: z.string(),
			summary: z.string(),
			reportedCount: z.number(),
			confirmedRealCount: z.number(),
			falseAlarmCount: z.number(),
			clearedWithoutVerdictCount: z.number(),
			/** 没人判过、依据的记录过期后自动关闭的条数：到关闭时仍没有解决的迹象。 */
			agedOutWithoutVerdictCount: z.number(),
			/** 现在还没关闭的条目数。 */
			unresolvedCount: z.number(),
			/** 平均晚发现多久；还没报过为 null。 */
			averageDetectionDelayMs: z.number().nullable(),
			evaluationFailureCount: z.number(),
			/** 只计数、不出条目的规则：它如果出条目会报多少。出条目的规则为 null。 */
			countOnly: z
				.object({
					currentlyMatchingCount: z.number(),
					currentlyMatchingCreatedByTaskCount: z.number(),
					distinctOccurrenceCount: z.number(),
				})
				.nullable(),
		}),
	),
	ticks: z.object({
		completedCount: z.number(),
		skippedBecausePreviousStillRunningCount: z.number(),
		timedOutCount: z.number(),
		failedCount: z.number(),
		partialObservationCount: z.number(),
		durationSampleCount: z.number(),
		medianDurationMs: z.number().nullable(),
		slowestDurationMs: z.number().nullable(),
	}),
});
export type MonitoringScorecardResponse = z.infer<typeof monitoringScorecardResponseSchema>;

export interface DispatchedWorkMonitoringApi {
	getStatus(): Promise<MonitoringStatusResponse>;
	listPendingItems(input: ListMonitoringPendingItemsRequest): Promise<ListMonitoringPendingItemsResponse>;
	getPendingItem(input: { id: string }): Promise<GetMonitoringPendingItemResponse>;
	getScorecard(): Promise<MonitoringScorecardResponse>;
	/** 唯一的写动作，只改监控自己的条目与成绩单，不碰任何卡片或会话。 */
	judgePendingItem(input: JudgeMonitoringPendingItemRequest): Promise<JudgeMonitoringPendingItemResponse>;
}

export function filterPendingItemsForListing(
	items: readonly PendingItem[],
	input: ListMonitoringPendingItemsRequest,
): ListMonitoringPendingItemsResponse {
	const request = listMonitoringPendingItemsRequestSchema.parse(input);
	const matching = items
		.filter((item) => {
			if (request.status === "unresolved" && item.status === "closed") return false;
			if (request.status === "closed" && item.status !== "closed") return false;
			if (request.ruleId && (item.source.kind === "rule" ? item.source.ruleId : "patrol") !== request.ruleId)
				return false;
			if (request.workspaceId && item.subject.workspaceId !== request.workspaceId) return false;
			if (request.taskId && item.subject.taskId !== request.taskId) return false;
			return true;
		})
		.sort((left, right) => right.detectedAt - left.detectedAt);
	return { items: matching.slice(0, request.limit), totalCount: matching.length };
}
