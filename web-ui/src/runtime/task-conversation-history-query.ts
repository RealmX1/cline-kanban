import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeTaskConversationHistoryPageRequest,
	RuntimeTaskConversationHistoryPageResponse,
} from "@/runtime/types";

export async function fetchTaskConversationHistoryPage(
	workspaceId: string,
	input: RuntimeTaskConversationHistoryPageRequest,
	options?: { signal?: AbortSignal },
): Promise<RuntimeTaskConversationHistoryPageResponse> {
	return await getRuntimeTrpcClient(workspaceId).runtime.getTaskConversationHistoryPage.query(input, {
		...(options?.signal ? { signal: options.signal } : {}),
		context: { sendAsIndependentHttpRequest: true },
	});
}
