import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesRequest,
	ClaudeAccountUsageMonitorAcknowledgeAnomalyRequest,
	ClaudeAccountUsageMonitorListHistoryRequest,
	ClaudeAccountUsageMonitorPollNowRequest,
	ClaudeAccountUsageMonitorSettingsPatch,
} from "@/runtime/types";

export function readClaudeAccountUsageMonitorSnapshot() {
	return getRuntimeTrpcClient(null).claudeAccountUsageMonitor.getSnapshot.query();
}

export function listClaudeAccountUsageMonitorHistory(input?: Partial<ClaudeAccountUsageMonitorListHistoryRequest>) {
	return getRuntimeTrpcClient(null).claudeAccountUsageMonitor.listHistory.query({
		sampleLimit: input?.sampleLimit ?? 50,
		anomalyLimit: input?.anomalyLimit ?? 50,
		anomalyStatus: input?.anomalyStatus ?? "all",
	});
}

export function updateClaudeAccountUsageMonitorSettings(patch: ClaudeAccountUsageMonitorSettingsPatch) {
	return getRuntimeTrpcClient(null).claudeAccountUsageMonitor.updateSettings.mutate(patch);
}

export function pollClaudeAccountUsageMonitorNow(input?: ClaudeAccountUsageMonitorPollNowRequest) {
	return getRuntimeTrpcClient(null).claudeAccountUsageMonitor.pollNow.mutate(input ?? {});
}

export function acknowledgeClaudeAccountUsageAnomaly(input: ClaudeAccountUsageMonitorAcknowledgeAnomalyRequest) {
	return getRuntimeTrpcClient(null).claudeAccountUsageMonitor.acknowledgeAnomaly.mutate(input);
}

export function acknowledgeAllClaudeAccountUsageAnomalies(
	input?: Partial<ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesRequest>,
) {
	return getRuntimeTrpcClient(null).claudeAccountUsageMonitor.acknowledgeAllAnomalies.mutate({
		status: input?.status ?? "acknowledged",
		note: input?.note,
	});
}
