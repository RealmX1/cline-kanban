import { filterTaskLookupResultForAgent } from "../core/quota-blind-prompt-egress-firewall";
import { buildKanbanRuntimeUrl } from "../core/runtime-endpoint";
import type { TaskLookupTurn } from "../core/task-lookup-conversation-contract";
import { isRuntimeConnectionRefusedTransportError } from "./cli-runtime-request-retry-while-kanban-runtime-restarts";

export function taskLookupFailureMessage(error: unknown): string {
	if (isRuntimeConnectionRefusedTransportError(error)) return "无法连接看板运行时，请检查是否已启动。";
	let cause = error;
	for (let depth = 0; depth < 6 && cause instanceof Error; depth++) {
		if (cause.name === "TimeoutError" || ("code" in cause && cause.code === "ETIMEDOUT")) return "查卡请求超时。";
		cause = cause.cause;
	}
	return "查卡执行失败。";
}

export function compactTaskLookupResult(conversationId: string, raw: NonNullable<TaskLookupTurn["result"]>) {
	const result = filterTaskLookupResultForAgent(raw);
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
