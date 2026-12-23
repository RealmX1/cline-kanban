import type { RuntimeBoardCard, RuntimeBoardColumnId, RuntimeTaskSessionSummary } from "./api-contract";
import {
	isAgentConversationRecentlyEffectivelyActiveForContinuousColumnAutoflow,
	isParkedAwaitingDispatchedBackgroundWork,
	isSessionInterruptedMidWork,
	isSessionReadyForUserOrOrchestratorReview,
	resolveLastAgentConversationUserHandoffObservation,
	resolveLastEffectiveAgentConversationActivityObservation,
	resolveSessionFacets,
} from "./session-activity";
import {
	doesConversationSessionBelongToTask,
	resolveMainTaskConversationSessionId,
} from "./task-main-conversation-session-binding";
import { isTaskMainSessionHandoverSuspendingAutomaticActions } from "./task-main-session-handover-contract";
import { resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock } from "./task-peer-instance-ownership-transfer-execution-gate";
import { isTaskCardShelved } from "./task-shelving-state";

export const SESSION_COLUMN_AUTOFLOW_COMPONENT = "session-column-autoflow";

/** 摘要热路径只缓存落位条件，不保留正文、附件、会话或整板。写入时从锁内的卡片重新计算。 */
export function sessionColumnPlacement(card: RuntimeBoardCard, column: RuntimeBoardColumnId) {
	if (
		column === "trash" ||
		isTaskCardShelved(card) ||
		isTaskMainSessionHandoverSuspendingAutomaticActions(card) ||
		resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card)
	)
		return null;
	return {
		id: card.id,
		column,
		createdAt: card.createdAt,
		updatedAt: card.updatedAt,
		mainId: resolveMainTaskConversationSessionId(card),
		unshelvedAt: card.taskShelvingState?.lastChangedAt,
	};
}

export type SessionColumnPlacement = NonNullable<ReturnType<typeof sessionColumnPlacement>>;

export function sessionColumnTarget(
	card: SessionColumnPlacement | null,
	summary: RuntimeTaskSessionSummary | null | undefined,
	nowMs: number,
): "review" | "in_progress" | null {
	if (
		!card ||
		!summary ||
		summary.taskId !== card.mainId ||
		!doesConversationSessionBelongToTask(summary, card.id) ||
		summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover ||
		isParkedAwaitingDispatchedBackgroundWork(summary)
	)
		return null;
	const facets = resolveSessionFacets(summary);
	if (isSessionInterruptedMidWork(facets)) return null;
	if (
		card.unshelvedAt !== undefined &&
		Math.max(
			resolveLastEffectiveAgentConversationActivityObservation(summary)?.observedAtMs ?? 0,
			resolveLastAgentConversationUserHandoffObservation(summary)?.observedAtMs ?? 0,
		) <= card.unshelvedAt
	)
		return null;

	// 与旧页面一次 setBoard 一致：已经启动且交棒的 Backlog 卡直接提交最终位置。
	// 标题、进展等编辑也会更新卡片时间，不能拿它过滤早已交棒的 in_progress 卡。
	if (card.column === "backlog" && summary.startedAt == null) return null;
	if (card.column === "in_progress" || card.column === "backlog") {
		if (isSessionReadyForUserOrOrchestratorReview(facets)) return "review";
		return card.column === "backlog" ? "in_progress" : null;
	}
	// 按最新手动落点判断。受理新输入的单次边沿仍由输入接受链路负责。
	return isAgentConversationRecentlyEffectivelyActiveForContinuousColumnAutoflow(summary, nowMs, card.updatedAt)
		? "in_progress"
		: null;
}
