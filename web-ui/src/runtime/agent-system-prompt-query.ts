import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

type SystemPromptClient = ReturnType<typeof getRuntimeTrpcClient>["agentSystemPrompt"];
type SystemPromptReadInput = Parameters<SystemPromptClient["preview"]["mutate"]>[0];
type SystemPromptSaveInput = Parameters<SystemPromptClient["save"]["mutate"]>[0];
export type SystemPromptHarness = SystemPromptReadInput["harness"];
export type SystemPromptTaskTarget = NonNullable<SystemPromptReadInput["task"]>;
export type SystemPromptEditorData = Awaited<ReturnType<SystemPromptClient["read"]["query"]>>;
export type SystemPromptLayer = SystemPromptSaveInput["layer"];

export function readAgentSystemPromptEditor(
	workspaceId: string | null,
	input: SystemPromptReadInput,
	signal?: AbortSignal,
) {
	const client = getRuntimeTrpcClient(workspaceId).agentSystemPrompt;
	if (input.draft) return client.preview.mutate(input, { signal });
	return client.read.query(input, { signal });
}

export function saveAgentSystemPromptLayer(workspaceId: string | null, input: SystemPromptSaveInput) {
	return getRuntimeTrpcClient(workspaceId).agentSystemPrompt.save.mutate(input);
}
