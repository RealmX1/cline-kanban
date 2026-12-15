import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeClaimDailyWorkProgressCelebrationsRequest,
	RuntimeDailyWorkProgressRequest,
	RuntimeSetDailyWorkProgressWorkDayStartRequest,
	RuntimeTaskEstimatedCostBatchRequest,
	RuntimeTaskEstimatedCostDetailRequest,
} from "@/runtime/types";
export function readDailyWorkProgressSummary(input: RuntimeDailyWorkProgressRequest) {
	return getRuntimeTrpcClient(null).dailyWorkProgressStatistics.getSummary.query(input);
}
export function claimDailyWorkProgressCelebrations(input: RuntimeClaimDailyWorkProgressCelebrationsRequest) {
	return getRuntimeTrpcClient(null).dailyWorkProgressStatistics.claimCelebrations.mutate(input);
}
export function setDailyWorkProgressWorkDayStart(input: RuntimeSetDailyWorkProgressWorkDayStartRequest) {
	return getRuntimeTrpcClient(null).dailyWorkProgressStatistics.setWorkDayStart.mutate(input);
}
export function readDailyWorkProgressTokenUsageSummary(input: RuntimeDailyWorkProgressRequest) {
	return getRuntimeTrpcClient(null).dailyWorkProgressStatistics.getTokenUsageSummary.query(input);
}
export function readTaskEstimatedCostBatch(input: RuntimeTaskEstimatedCostBatchRequest) {
	return getRuntimeTrpcClient(null).dailyWorkProgressStatistics.getTaskEstimatedCostBatch.query(input);
}
export function readTaskEstimatedCostDetail(input: RuntimeTaskEstimatedCostDetailRequest) {
	return getRuntimeTrpcClient(null).dailyWorkProgressStatistics.getTaskEstimatedCostDetail.query(input);
}
