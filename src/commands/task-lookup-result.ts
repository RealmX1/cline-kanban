import { isTaskLookupOutputSafeForAgent } from "../core/quota-blind-prompt-egress-firewall";
import { buildKanbanRuntimeUrl } from "../core/runtime-endpoint";
import type { TaskLookupTurn } from "../core/task-lookup-conversation-contract";

export function compactTaskLookupResult(conversationId: string, result: NonNullable<TaskLookupTurn["result"]>) {
	if (!isTaskLookupOutputSafeForAgent(result))
		return { ok: false as const, conversationId, error: "查卡结果不可用。" };
	return {
		ok: true as const,
		conversationId,
		summary: result.answerText.slice(0, 480),
		omittedCardCount: Math.max(0, result.candidates.length - 5),
		coverageGaps: result.contextCompleteness.slice(0, 8),
		omittedGapCount: Math.max(0, result.contextCompleteness.length - 8),
		cards: result.candidates.slice(0, 5).map((c) => {
			const { workspaceId, taskId, taskIncarnationCreatedAtEpochMs } = c.taskReference;
			const params = new URLSearchParams({ task: taskId });
			if (c.sessionId) params.set("conversationSession", c.sessionId);
			return {
				workspaceId,
				taskId,
				createdAt: taskIncarnationCreatedAtEpochMs,
				title: c.title.slice(0, 160),
				sessionId: c.sessionId,
				url: buildKanbanRuntimeUrl(`/${encodeURIComponent(workspaceId)}?${params}`),
				reason: c.matchingReason.slice(0, 300),
				evidence: c.evidence.slice(0, 2).map((v) => v.slice(0, 320)),
				limitations: c.limitations.slice(0, 2).map((v) => v.slice(0, 180)),
			};
		}),
	};
}
