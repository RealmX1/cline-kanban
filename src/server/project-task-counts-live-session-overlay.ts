import type { RuntimeBoardData, RuntimeProjectTaskCounts, RuntimeWorkspaceStateResponse } from "../core/api-contract";
import { sessionColumnPlacement, sessionColumnTarget } from "../core/session-column-autoflow";
import { resolveMainTaskConversationSessionSummary } from "../core/task-main-conversation-session-binding";

// 待审会话可把 in_progress 计数叠加到 review；会话中断保留原列计数。
// 已结案计数只能来自持久看板的显式结案，不从会话存活状态推断。
export function applyLiveSessionStateToProjectTaskCounts(
	counts: RuntimeProjectTaskCounts,
	board: RuntimeBoardData,
	sessionSummaries: RuntimeWorkspaceStateResponse["sessions"],
): RuntimeProjectTaskCounts {
	const next = { ...counts };
	const now = Date.now();
	for (const card of board.columns.find((column) => column.id === "in_progress")?.cards ?? []) {
		const summary = resolveMainTaskConversationSessionSummary(card, sessionSummaries);
		if (sessionColumnTarget(sessionColumnPlacement(card, "in_progress"), summary, now) === "review") {
			next.in_progress = Math.max(0, next.in_progress - 1);
			next.review++;
		}
	}
	return next;
}
