// Browser-side query helpers for runtime settings and Cline actions.
// Keep TRPC request details here so components and controller hooks can focus
// on state orchestration instead of transport plumbing.
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeConfigResponse,
	RuntimeConfigSaveRequest,
	RuntimeDebugResetAllStateResponse,
	RuntimeRunUpdateResponse,
	RuntimeTerminalAgentModelSelectionAgentId,
	RuntimeTerminalAgentModelSelectionOptionsResponse,
	RuntimeUpdateStatusResponse,
} from "@/runtime/types";

export async function fetchRuntimeConfig(workspaceId: string | null): Promise<RuntimeConfigResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getConfig.query();
}

// 直接用契约类型而不是再手抄一份字段清单：手抄那份漏加字段时不会编译报错，只会在运行时静默丢掉
// 调用方传进来的设置。
export async function saveRuntimeConfig(
	workspaceId: string | null,
	nextConfig: RuntimeConfigSaveRequest,
): Promise<RuntimeConfigResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	const saved = await trpcClient.runtime.saveConfig.mutate(nextConfig);
	if (nextConfig.selectedAgentId !== undefined) window.dispatchEvent(new Event("kanban-default-agent-changed"));
	return saved;
}

export async function fetchNativeChatAvailability(workspaceId: string, agentId: "claude" | "antigravity") {
	return await getRuntimeTrpcClient(workspaceId).runtime.getNativeChatAvailability.query(
		{ agentId },
		{
			context: { sendAsIndependentHttpRequest: true },
		},
	);
}
export async function fetchCodexChatAvailability(workspaceId: string) {
	return await getRuntimeTrpcClient(workspaceId).runtime.getCodexNativeChatAvailability.query(undefined, {
		context: { sendAsIndependentHttpRequest: true },
	});
}
export async function fetchTerminalAgentModelSelectionOptions(
	workspaceId: string | null,
	agentId: RuntimeTerminalAgentModelSelectionAgentId,
	includeCodexStartupPreview?: boolean,
): Promise<RuntimeTerminalAgentModelSelectionOptionsResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	// 模型探测可能启动 CLI，不能让同轮的分支和关系草稿读取等它一起返回。
	return await trpcClient.runtime.getTerminalAgentModelSelectionOptions.query(
		{ agentId, includeCodexStartupPreview },
		{ context: { sendAsIndependentHttpRequest: true } },
	);
}

export async function resetRuntimeDebugState(workspaceId: string | null): Promise<RuntimeDebugResetAllStateResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.resetAllState.mutate();
}

export async function openFileOnHost(workspaceId: string | null, filePath: string): Promise<void> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	await trpcClient.runtime.openFile.mutate({ filePath });
}

export async function fetchRuntimeUpdateStatus(workspaceId: string | null): Promise<RuntimeUpdateStatusResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getUpdateStatus.query();
}

export async function runRuntimeUpdateNow(workspaceId: string | null): Promise<RuntimeRunUpdateResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.runUpdateNow.mutate();
}
