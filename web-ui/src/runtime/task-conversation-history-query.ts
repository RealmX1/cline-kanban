import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeCachedTaskConversationHistorySession,
	RuntimeCachedTaskConversationHistorySummary,
	RuntimeTaskConversationHistoryCacheClearSessionRequest,
	RuntimeTaskConversationHistoryCacheReadRequest,
	RuntimeTaskConversationHistoryMessageBodiesRequest,
	RuntimeTaskConversationHistoryMessageBodiesResponse,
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

export async function fetchTaskConversationHistoryMessageBodies(
	workspaceId: string,
	input: RuntimeTaskConversationHistoryMessageBodiesRequest,
	signal?: AbortSignal,
): Promise<RuntimeTaskConversationHistoryMessageBodiesResponse> {
	return await getRuntimeTrpcClient(workspaceId).runtime.getTaskConversationHistoryMessageBodies.mutate(input, {
		context: { sendAsIndependentHttpRequest: true },
		signal,
	});
}

export async function readCachedTaskConversationHistory(
	input: RuntimeTaskConversationHistoryCacheReadRequest,
	signal?: AbortSignal,
): Promise<RuntimeCachedTaskConversationHistorySession | null> {
	const response = await getRuntimeTrpcClient(null).taskConversationHistoryCache.read.query(input, {
		context: { sendAsIndependentHttpRequest: true },
		signal,
	});
	return response.cached;
}

export async function listCachedTaskConversationHistoryForWorkspace(
	workspaceId: string,
	signal?: AbortSignal,
): Promise<RuntimeCachedTaskConversationHistorySummary[]> {
	const response = await getRuntimeTrpcClient(null).taskConversationHistoryCache.listForWorkspace.query(
		{ workspaceId },
		{
			context: { sendAsIndependentHttpRequest: true },
			signal,
		},
	);
	return response.sessions;
}

export async function clearCachedTaskConversationHistorySession(
	input: RuntimeTaskConversationHistoryCacheClearSessionRequest,
): Promise<boolean> {
	const response = await getRuntimeTrpcClient(null).taskConversationHistoryCache.clearSession.mutate(input, {
		context: { sendAsIndependentHttpRequest: true },
	});
	return response.removed;
}
