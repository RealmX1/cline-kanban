import { z } from "zod";
import { type StoredPromptLibraryEntry, storedPromptLibraryEntrySchema } from "../../core/api-contract";
import { mutateWorkspacePromptLibrary, readWorkspacePromptLibrarySnapshot } from "../../state/prompt-library-store";
import type { PeerTaskSideStoreTransfer } from "./peer-task-side-store-transfer";

// 任务作用域的 prompts：按会话 ID 分桶（不是卡 ID）。只迁这张卡名下各会话的桶；repo / global 桶本来就不属于任务。
// 草稿的「已用」证据（matchEvidence）指向转录里的用户消息：会话的原生对话迁过来了时，workspace 与会话 ID 改写成本机的
//（原生会话与消息 ID 在导入的转录里仍然成立）；没迁过来的（本机是全新对话）只保留「已用」标记，证据不带。

const promptsSnapshotSchema = z.object({
	promptsBySourceSessionId: z.record(z.string(), z.array(storedPromptLibraryEntrySchema)),
});

function rewriteEntryForTarget(
	entry: StoredPromptLibraryEntry,
	input: {
		targetWorkspaceId: string;
		mapSessionId: (sessionId: string) => string | null;
		isTargetSessionNativelyContinued: (targetSessionId: string) => boolean;
	},
): StoredPromptLibraryEntry & { scope: "task" } {
	const evidence = entry.draftUsage?.matchEvidence;
	const mappedSessionId = evidence ? input.mapSessionId(evidence.taskId) : null;
	const mappedEvidenceSessionId =
		mappedSessionId && input.isTargetSessionNativelyContinued(mappedSessionId) ? mappedSessionId : null;
	return {
		...entry,
		scope: "task",
		...(entry.draftUsage
			? {
					draftUsage: {
						...entry.draftUsage,
						matchEvidence:
							evidence && mappedEvidenceSessionId
								? { ...evidence, workspaceId: input.targetWorkspaceId, taskId: mappedEvidenceSessionId }
								: undefined,
					},
				}
			: {}),
	};
}

export const peerTaskScopedPromptsTransfer: PeerTaskSideStoreTransfer = {
	storeName: "task_scoped_prompts",
	storeDisplayName: "任务作用域的 prompts",
	exportSnapshot: async (context) => {
		const library = await readWorkspacePromptLibrarySnapshot(context.sourceWorkspaceId);
		const promptsBySourceSessionId: Record<string, StoredPromptLibraryEntry[]> = {};
		for (const sessionId of new Set(context.sourceTaskConversationSessionIds)) {
			const prompts = library.taskScopedPromptsByTaskId[sessionId];
			if (prompts?.length) promptsBySourceSessionId[sessionId] = prompts;
		}
		if (!Object.keys(promptsBySourceSessionId).length) return null;
		return { storeMetadata: { promptsBySourceSessionId }, files: [] };
	},
	importSnapshot: async (context, snapshot) => {
		const { promptsBySourceSessionId } = promptsSnapshotSchema.parse(snapshot.storeMetadata);
		const promptsByTaskId: Record<string, Array<StoredPromptLibraryEntry & { scope: "task" }>> = {};
		const notices: string[] = [];
		for (const [sourceSessionId, prompts] of Object.entries(promptsBySourceSessionId)) {
			const targetSessionId = context.mapTaskConversationSessionId(sourceSessionId);
			if (!targetSessionId) {
				notices.push(`会话 ${sourceSessionId} 不在本机卡名下，它的 ${prompts.length} 条 prompts 没导入。`);
				continue;
			}
			promptsByTaskId[targetSessionId] = [
				...(promptsByTaskId[targetSessionId] ?? []),
				...prompts.map((entry) =>
					rewriteEntryForTarget(entry, {
						targetWorkspaceId: context.targetWorkspaceId,
						mapSessionId: context.mapTaskConversationSessionId,
						isTargetSessionNativelyContinued: context.isTargetTaskConversationSessionNativelyContinued,
					}),
				),
			];
		}
		if (Object.keys(promptsByTaskId).length)
			await mutateWorkspacePromptLibrary(
				context.targetWorkspaceId,
				{ kind: "import_task_scoped_prompts_from_peer_instance_claim", promptsByTaskId },
				context.now,
			);
		return { notices };
	},
};
