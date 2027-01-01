// 迟到改判的纯判据：一条已应用的原生接受输入，能否证明某条「可能已送达」的投递其实送达了。
//
// 只认已交给 agent、只是没取得接收证据的两种失败；确定没送达的失败（取消、会话结束、门控超时等）绝不改判。
// 正文严格相等（调用方已还原 harness 包装），时间落在最后一次尝试之后的观察期内，目标代际与原生会话一致；
// 多条同样可能对应时保持未知——宁可漏认，也不能把一次真实送达记到另一条投递上。
import type { QueuedTaskPromptDeliveryEntry } from "./api-contract";
import { deliveredMessageText } from "./managed-task-prompt-delivery";
import { isReadOnlyHistoricalQueuedDelivery } from "./retired-message-delivery-history";
import { areSubmittedPromptTextsEqualForReceiptConfirmation } from "./submitted-prompt-text-receipt-equality";

const LATE_CONFIRMABLE_MANAGED_DELIVERY_FAILURE_REASONS: ReadonlySet<string> = new Set([
	"submit_confirmation_budget_exhausted",
	"runtime_restarted_before_confirmation",
]);

export interface LateNativeAcceptanceOfManagedPromptDelivery {
	runtimeSessionIncarnationId: string;
	nativeSessionId: string;
	acceptedAtMs: number;
	submittedPromptText: string;
	agentId?: string | null;
}

export function selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance(
	entries: readonly QueuedTaskPromptDeliveryEntry[],
	acceptance: LateNativeAcceptanceOfManagedPromptDelivery,
	confirmationObservationBudgetMs: number,
): QueuedTaskPromptDeliveryEntry | null {
	const candidates = entries.filter((entry) => {
		if (isReadOnlyHistoricalQueuedDelivery(entry) || entry.deliveryState !== "settled_failed") return false;
		const managedDelivery = entry.managedDelivery;
		const reason = managedDelivery?.terminalDeliveryReceipt?.reason;
		if (!managedDelivery || !reason || !LATE_CONFIRMABLE_MANAGED_DELIVERY_FAILURE_REASONS.has(reason)) return false;
		// 只有正文、没有附件的投递才能凭正文证明；带图请求的转录正文另含图片路径。
		if (managedDelivery.imageAttachmentCount > 0) return false;
		const targetIncarnation =
			managedDelivery.targetRuntimeSessionIncarnationId ?? entry.claimedForSessionIncarnationId;
		if (targetIncarnation && targetIncarnation !== acceptance.runtimeSessionIncarnationId) return false;
		if (managedDelivery.targetNativeSessionId && managedDelivery.targetNativeSessionId !== acceptance.nativeSessionId)
			return false;
		const attemptedAtMs = entry.lastAttemptedAt ?? entry.enqueuedAt;
		if (
			acceptance.acceptedAtMs < attemptedAtMs ||
			acceptance.acceptedAtMs > attemptedAtMs + confirmationObservationBudgetMs
		)
			return false;
		return areSubmittedPromptTextsEqualForReceiptConfirmation(
			acceptance.submittedPromptText,
			deliveredMessageText(entry),
			{
				agentId: acceptance.agentId,
			},
		);
	});
	return candidates.length === 1 ? (candidates[0] ?? null) : null;
}
