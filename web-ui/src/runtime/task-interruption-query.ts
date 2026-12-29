import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeTaskInterruptionDetails, RuntimeTaskInterruptionDetailsRequest } from "@/runtime/types";

export function fetchTaskInterruptionDetails(
	workspaceId: string,
	input: RuntimeTaskInterruptionDetailsRequest,
	signal: AbortSignal,
): Promise<RuntimeTaskInterruptionDetails> {
	return getRuntimeTrpcClient(workspaceId).runtime.getTaskInterruptionDetails.query(input, { signal });
}
