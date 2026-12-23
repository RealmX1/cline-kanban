import type { QueuedTaskPromptDeliveryEntry } from "./api-contract";
import { isHomeAgentSessionId } from "./home-agent-session";

// 只匹配已退役的自动协议；用户自行标注 RVF 的普通任务消息仍沿通用投递路径。
export function isRetiredRvfAutomaticMessageSource(source: string | null | undefined): boolean {
	return (
		source === "rvf_automatic_closeout" ||
		source === "rvf-out-of-band-decision-point" ||
		source === "rvf_review_start_boundary"
	);
}

export function isHomeAgentQueuedDelivery(entry: QueuedTaskPromptDeliveryEntry): boolean {
	return (
		isHomeAgentSessionId(entry.taskId) ||
		isHomeAgentSessionId(entry.workspaceTaskId) ||
		isHomeAgentSessionId(entry.programmaticInjectionLedgerReceiptLink?.injectionLedgerTaskId)
	);
}

export function isReadOnlyHistoricalQueuedDelivery(entry: QueuedTaskPromptDeliveryEntry): boolean {
	return (
		isHomeAgentQueuedDelivery(entry) ||
		isRetiredRvfAutomaticMessageSource(entry.programmaticInjectionLedgerReceiptLink?.injectionSource) ||
		isRetiredRvfAutomaticMessageSource(entry.managedDelivery?.sourceLabel)
	);
}
