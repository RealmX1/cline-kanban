import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeMutateTaskDeliveryObjectivesRequest,
	RuntimeMutateTaskDeliveryObjectivesResponse,
	RuntimeTaskLongRunningProgressSnapshotRequest,
	RuntimeTaskLongRunningProgressSnapshotResponse,
} from "@/runtime/types";

export type TaskLongRunningProgressQueryErrorKind =
	| "peer_protocol_incompatible"
	| "offline_or_unreachable"
	| "not_found"
	| "unknown_error";

export function classifyTaskLongRunningProgressQueryError(error: unknown): {
	kind: TaskLongRunningProgressQueryErrorKind;
	message: string;
} {
	const raw = error instanceof Error ? error.message : String(error);
	const lower = raw.toLowerCase();
	if (
		lower.includes('no "query"-procedure on path') ||
		lower.includes("no procedure found") ||
		lower.includes("protocol") ||
		lower.includes("协议版本") ||
		lower.includes("未开放") ||
		lower.includes("not allowed on peer")
	) {
		return {
			kind: "peer_protocol_incompatible",
			message: "对端实例协议版本不支持完整长程进度快照，已降级保留基础任务信息。",
		};
	}
	if (
		lower.includes("fetch failed") ||
		lower.includes("unreachable") ||
		lower.includes("offline") ||
		lower.includes("econnrefused") ||
		lower.includes("timed out") ||
		lower.includes("离线") ||
		lower.includes("不可达")
	) {
		return {
			kind: "offline_or_unreachable",
			message: "目标实例暂不可达或处于离线状态，活跃进度显示为未知。",
		};
	}
	if (lower.includes("not_found") || lower.includes("未找到任务")) {
		return { kind: "not_found", message: raw };
	}
	return { kind: "unknown_error", message: raw || "读取长程进度失败" };
}

export async function fetchTaskLongRunningProgressSnapshot(
	workspaceId: string,
	request: RuntimeTaskLongRunningProgressSnapshotRequest,
): Promise<RuntimeTaskLongRunningProgressSnapshotResponse> {
	return await getRuntimeTrpcClient(workspaceId).runtime.getTaskLongRunningProgressSnapshot.query(request);
}

export async function mutateTaskDeliveryObjectives(
	workspaceId: string,
	request: RuntimeMutateTaskDeliveryObjectivesRequest,
): Promise<RuntimeMutateTaskDeliveryObjectivesResponse> {
	return await getRuntimeTrpcClient(workspaceId).runtime.mutateTaskDeliveryObjectives.mutate(request);
}
