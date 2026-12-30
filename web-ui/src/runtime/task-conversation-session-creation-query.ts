import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeTaskConversationSessionCreateRequest,
	RuntimeTaskConversationSessionRenameRequest,
} from "@/runtime/types";

export async function lookupTaskConversationSessionCreation(
	workspaceId: string,
	request: RuntimeTaskConversationSessionCreateRequest,
) {
	return getRuntimeTrpcClient(workspaceId).runtime.lookupTaskConversationSessionCreation.query(request);
}
export async function submitOrRecoverTaskConversationSessionCreation(
	workspaceId: string,
	request: RuntimeTaskConversationSessionCreateRequest,
) {
	const runtime = getRuntimeTrpcClient(workspaceId).runtime;
	const previous = await runtime.lookupTaskConversationSessionCreation.query(request);
	return previous ?? (await runtime.createTaskConversationSession.mutate(request));
}
export async function previewTaskConversationSessionCreation(
	workspaceId: string,
	request: RuntimeTaskConversationSessionCreateRequest,
) {
	return getRuntimeTrpcClient(workspaceId).runtime.previewTaskConversationSession.query(request);
}
export async function renameTaskConversationSession(
	workspaceId: string,
	request: RuntimeTaskConversationSessionRenameRequest,
) {
	return getRuntimeTrpcClient(workspaceId).runtime.renameTaskConversationSession.mutate(request);
}

export async function getDefaultClaudeExecutionDevice(workspaceId: string, taskId: string) {
	const result = await getRuntimeTrpcClient(workspaceId).runtime.externalDelegation.query({
		action: "targets",
		taskId,
	});
	if (result.action !== "targets") throw new Error("无法确认 Claude 执行设备。");
	return result.defaultTarget;
}
