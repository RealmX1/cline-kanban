// 排队 prompt 的状态 / 阻塞原因 → 人话。**纯函数**，与 terminal-delivery-contention-notice.ts 同形：
// 判据全在运行时（服务端给枚举值），前端只做措辞映射，这样措辞可以独立单测、也不会与判据漂移。

import type {
	QueuedTaskPromptDeliveryState,
	QueuedTaskPromptDispatchBlockReason,
	RuntimeQueuedTaskPromptDeliveryProjection,
} from "@/runtime/types";

export type QueuedTaskPromptDeliveryStatusChipTone = "neutral" | "warning" | "active" | "success" | "danger" | "muted";

export interface QueuedTaskPromptDeliveryStatusChip {
	label: string;
	tone: QueuedTaskPromptDeliveryStatusChipTone;
}

const STATUS_CHIP_BY_DELIVERY_STATE: Record<QueuedTaskPromptDeliveryState, QueuedTaskPromptDeliveryStatusChip> = {
	queued: { label: "等待投递", tone: "neutral" },
	// 认领与交付对用户是同一件事：「正在发」。拆成两个词只会让人困惑它们有什么区别。
	claimed_for_dispatch: { label: "发送中", tone: "active" },
	handed_to_transport: { label: "等待提交确认", tone: "active" },
	settled_delivered: { label: "已确认送达", tone: "success" },
	settled_failed: { label: "投递失败", tone: "danger" },
	cancelled: { label: "已取消", tone: "muted" },
	// 不是失败：它从未被尝试过，只是放太久已经不可信了。
	expired: { label: "已过期，未发送", tone: "muted" },
};

export function describeQueuedTaskPromptDeliveryStatusChip(
	projection: Pick<
		RuntimeQueuedTaskPromptDeliveryProjection,
		"deliveryState" | "awaitsHumanReconfirmationAfterRuntimeRestart"
	> &
		Partial<
			Pick<
				RuntimeQueuedTaskPromptDeliveryProjection,
				"managedDelivery" | "lastDeliveryFailureNote" | "isReadOnlyHistoricalDelivery"
			>
		>,
): QueuedTaskPromptDeliveryStatusChip {
	if (projection.isReadOnlyHistoricalDelivery)
		return { label: `历史：${STATUS_CHIP_BY_DELIVERY_STATE[projection.deliveryState].label}`, tone: "muted" };
	if (projection.deliveryState === "queued" && projection.awaitsHumanReconfirmationAfterRuntimeRestart) {
		return { label: "重启后待确认", tone: "warning" };
	}
	const receipt = projection.managedDelivery?.terminalDeliveryReceipt;
	if (receipt?.status === "delivered_queued_behind_active_agent_turn")
		return { label: "已送达，等待 agent 处理", tone: "success" };
	if (isQueuedTaskPromptDeliveryPossiblyDelivered(projection)) return { label: "未确认送达", tone: "warning" };
	if (projection.deliveryState === "settled_delivered" && projection.managedDelivery?.matchedHumanNativeInput)
		return { label: "已由人工送达", tone: "success" };
	if (describeQueuedTaskPromptDeliveryLateConfirmation(projection))
		return { label: "已确认送达（迟到确认）", tone: "success" };
	return STATUS_CHIP_BY_DELIVERY_STATE[projection.deliveryState];
}

// 「已交给 agent、只是没取得接收证据」的失败：与路由表的「可能已送达」一档一致（不自动重投、保留可见），
// 界面用 warning 而不是 danger，避免用户以为确定没送到而手动重贴、造成重复。
const POSSIBLY_DELIVERED_FAILURE_REASONS: ReadonlySet<string> = new Set([
	"submit_confirmation_budget_exhausted",
	"runtime_restarted_before_confirmation",
	"codex_native_prompt_delivery_unconfirmed",
	"native_independent_user_turn_capability_unavailable",
	"native_independent_user_turn_session_replaced",
]);
// 独立原生回合的两种失败也会在交给 transport 之前（预检）判出；只有已持久标记「提交可能开始」才算可能已送达。
const NATIVE_INDEPENDENT_USER_TURN_FAILURE_REASONS: ReadonlySet<string> = new Set([
	"native_independent_user_turn_capability_unavailable",
	"native_independent_user_turn_session_replaced",
]);
// 只有这两种会被迟到的原生接受证据自动改判为送达。
const LATE_CONFIRMABLE_FAILURE_REASONS: ReadonlySet<string> = new Set([
	"submit_confirmation_budget_exhausted",
	"runtime_restarted_before_confirmation",
]);

type QueuedTaskPromptDeliveryOutcomeProjection = Pick<RuntimeQueuedTaskPromptDeliveryProjection, "deliveryState"> &
	Partial<
		Pick<
			RuntimeQueuedTaskPromptDeliveryProjection,
			"managedDelivery" | "lastDeliveryFailureNote" | "nativeIndependentUserTurnSubmissionProgress"
		>
	>;

export function isQueuedTaskPromptDeliveryPossiblyDelivered(
	projection: QueuedTaskPromptDeliveryOutcomeProjection,
): boolean {
	if (projection.deliveryState !== "settled_failed") return false;
	const reason = projection.managedDelivery?.terminalDeliveryReceipt?.reason;
	if (reason != null && NATIVE_INDEPENDENT_USER_TURN_FAILURE_REASONS.has(reason))
		return projection.nativeIndependentUserTurnSubmissionProgress?.submissionMayHaveStartedAtEpochMs != null;
	return (
		(reason != null && POSSIBLY_DELIVERED_FAILURE_REASONS.has(reason)) ||
		/may or may not|未.*确认|possibly|可能已/i.test(projection.lastDeliveryFailureNote ?? "")
	);
}

/** 未确认送达时说明「消息到了哪一步、该怎么查」；不是未确认送达返回 null。 */
export function describeQueuedTaskPromptDeliveryUnconfirmedOutcomeExplanation(
	projection: QueuedTaskPromptDeliveryOutcomeProjection,
): string | null {
	if (!isQueuedTaskPromptDeliveryPossiblyDelivered(projection)) return null;
	const reason = projection.managedDelivery?.terminalDeliveryReceipt?.reason;
	const lateConfirmationHint =
		reason != null && LATE_CONFIRMABLE_FAILURE_REASONS.has(reason) ? "迟到的接收证据会自动改判为送达。" : "";
	// session_startup 同时覆盖启动参数首发与启动后自动粘贴的首发，措辞不区分两者。
	const handedOver =
		projection.managedDelivery?.deliveryStrategy === "session_startup" ? "已作为启动提示交给 agent" : "已交给 agent";
	return `${handedOver}，未取得接收证据。请先在会话里查看是否已出现，不要直接重发。${lateConfirmationHint}`;
}

const HUMAN_DELIVERY_MATCH_KIND_WORDING = {
	normalized_exact: "全文相同",
	exact_substring: "包含全文",
	approximate_substring: "近似匹配",
} as const;

/** 程序化长消息投递前发现人工已送达同一内容：说明未再次发送及匹配方式；其余条目返回 null。 */
export function describeQueuedTaskPromptDeliveryMatchedHumanDelivery(
	projection: QueuedTaskPromptDeliveryOutcomeProjection,
): string | null {
	const matched = projection.managedDelivery?.matchedHumanNativeInput;
	if (projection.deliveryState !== "settled_delivered" || !matched) return null;
	return `会话里已有人工送达的同一内容，未再次发送（匹配方式：${HUMAN_DELIVERY_MATCH_KIND_WORDING[matched.matchKind]}）。如判断有误，可重新排队。`;
}

/** 先记为未确认、后由迟到的原生接受证据改判为送达的条目：说明先前的判断，便于对照。 */
export function describeQueuedTaskPromptDeliveryLateConfirmation(
	projection: QueuedTaskPromptDeliveryOutcomeProjection,
): string | null {
	const managedDelivery = projection.managedDelivery;
	const previousReason = managedDelivery?.previousUnconfirmedTerminalDeliveryReceipt?.reason;
	if (
		projection.deliveryState !== "settled_delivered" ||
		managedDelivery?.recoveredTerminalReceiptAtEpochMs == null ||
		previousReason == null ||
		!POSSIBLY_DELIVERED_FAILURE_REASONS.has(previousReason)
	)
		return null;
	return "先前记为未确认送达，之后取得 agent 接收证据，已改判为送达。";
}

export function isTaskPromptDeliveryWaitingForAgentTurn(
	projection: Pick<RuntimeQueuedTaskPromptDeliveryProjection, "managedDelivery" | "isReadOnlyHistoricalDelivery">,
): boolean {
	return (
		!projection.isReadOnlyHistoricalDelivery &&
		(projection.managedDelivery == null || projection.managedDelivery.deliveryStrategy === "after_agent_turn")
	);
}

export function describeTaskPromptDeliveryMessageType(projection: RuntimeQueuedTaskPromptDeliveryProjection): string {
	const messageType =
		projection.managedDelivery?.messageType ??
		(projection.programmaticInjectionSource
			? "programmatic_injection"
			: projection.sourcePromptLibraryEntryId
				? "prompt_library"
				: "human_message");
	return {
		human_message: "人工发送",
		prompt_library: "Prompt Library",
		programmatic_injection: "自动注入",
		task_action: "快捷动作",
		session_startup: "启动提示",
		user_decision_answer: "问题答复",
		system_continuation: "系统续接",
	}[messageType];
}

const DISPATCH_BLOCK_REASON_WORDING: Record<QueuedTaskPromptDispatchBlockReason, string> = {
	agent_retired: "Cline agent 已退役，保留待发记录，停止自动投递。",
	session_report_execution_qualification_pending:
		"等待侧会话回报目标的任务执行资格；停止、结案、搁置或交接等待时不投递。",
	awaiting_native_independent_user_turn_query_retry: "原生回合查询暂时失败，系统将在原截止时间内自动重试，尚未发送。",
	task_main_session_handover_awaiting_user: "主会话正在交接或等待用户消息，排队投递已暂停。",
	awaiting_human_reconfirmation_after_runtime_restart: "此消息在重启前排入，请确认保留或取消。",
	agent_still_generating: "等待 agent 结束当前回合。",
	session_parked_awaiting_dispatched_background_work: "agent 正在等待它派发的后台工作。",
	agent_awaiting_modal_user_decision: "agent 正在等你答复，队列暂不投递。",
	session_not_live: "会话尚未运行，恢复会话并结束下一轮后再投递。",
	waking_inactivity_reclaimed_agent_session: "会话因空闲已被回收，正在唤醒以投递这条自动消息。",
	session_restoring_conversation: "对话刚恢复，等你继续对话且 agent 结束一轮后再投递。",
	another_programmatic_delivery_in_flight: "另一条自动消息正在投递，请稍候。",
	queued_under_another_live_kanban_runtime_instance: "此消息由另一个仍在运行的 Kanban 实例负责投递。",
	awaiting_first_agent_turn_end_after_restart_reconfirmation: "已在重启后确认，等待 agent 再结束一轮后投递。",
	task_execution_fenced_by_peer_instance_ownership_transfer:
		"任务正在跨实例迁移（或已迁出、在等来源确认），期间不投递。",
};

/** 只对仍在排队的条目有意义；null = 下一个停止边沿就发（或此刻就在发）。 */
export function describeQueuedTaskPromptDispatchBlockReason(
	blockReason: QueuedTaskPromptDispatchBlockReason | null,
): string | null {
	return blockReason === null ? null : DISPATCH_BLOCK_REASON_WORDING[blockReason];
}

/** 上一轮触限、登录或账单错误时说明为什么扣着、怎样才会发；没有暂扣返回 null。上限即 USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS。 */
export function describeAgentTurnFailureDeliveryHold(
	hold: RuntimeQueuedTaskPromptDeliveryProjection["agentTurnFailureDeliveryHold"],
): string | null {
	if (!hold) return null;
	return hold.failureType === "rate_limit"
		? "agent 触发用量限额，现在发会再次失败。恢复后自动发送，最多扣 5.5 小时。"
		: "agent 因登录或账单错误停下，现在发会再次失败。处理好并继续对话后自动发送，最多扣 5.5 小时。";
}

/** 会话没有阻塞、但本轮已交出过一条时说明为什么还在等、着急怎么办；不适用返回 null。 */
export function describeWaitForNextAgentTurnAfterEarlierDeliveryAttempt(
	projection: Pick<
		RuntimeQueuedTaskPromptDeliveryProjection,
		"waitsForNextAgentTurnAfterEarlierDeliveryAttempt" | "dispatchBlockReason"
	>,
): string | null {
	return projection.waitsForNextAgentTurnAfterEarlierDeliveryAttempt && projection.dispatchBlockReason === null
		? "本轮已投递过一条消息（无论是否成功），等 agent 再完成一轮后按顺序继续发送。着急的话，先取消这条再直接发给 agent；不取消会发两遍。"
		: null;
}

/** 已交给 transport 的条目不能再撤回一个已经粘进框里的字节——取消按钮要如实说出来。 */
export function isQueuedTaskPromptDeliveryInFlight(
	projection: Pick<RuntimeQueuedTaskPromptDeliveryProjection, "deliveryState" | "isReadOnlyHistoricalDelivery">,
): boolean {
	return (
		!projection.isReadOnlyHistoricalDelivery &&
		(projection.deliveryState === "claimed_for_dispatch" || projection.deliveryState === "handed_to_transport")
	);
}

export function isQueuedTaskPromptDeliveryTerminal(
	projection: Pick<RuntimeQueuedTaskPromptDeliveryProjection, "deliveryState" | "isReadOnlyHistoricalDelivery">,
): boolean {
	return (
		projection.isReadOnlyHistoricalDelivery === true ||
		projection.deliveryState === "settled_delivered" ||
		projection.deliveryState === "settled_failed" ||
		projection.deliveryState === "cancelled" ||
		projection.deliveryState === "expired"
	);
}

export interface QueuedTaskPromptDeliveryCountIndicator {
	// 仍在排队 / 正在发的条数。0 = 不显示角标。
	pendingCount: number;
	// 有确定没送达的失败条目：角标转红，提醒用户去决定要不要重排。
	hasFailedEntries: boolean;
	// 有「未确认送达」的条目：角标转 warning 色，提醒先查会话再决定，不要直接重发。
	hasUnconfirmedEntries: boolean;
	// 有重启后待确认的条目：角标转 warning 色。
	hasEntriesAwaitingReconfirmationAfterRestart: boolean;
}

export function summarizeQueuedTaskPromptDeliveryCountIndicator(
	projections: readonly RuntimeQueuedTaskPromptDeliveryProjection[],
): QueuedTaskPromptDeliveryCountIndicator {
	let pendingCount = 0;
	let hasFailedEntries = false;
	let hasUnconfirmedEntries = false;
	let hasEntriesAwaitingReconfirmationAfterRestart = false;
	for (const projection of projections) {
		if (projection.isReadOnlyHistoricalDelivery) continue;
		if (isTaskPromptDeliveryWaitingForAgentTurn(projection) && !isQueuedTaskPromptDeliveryTerminal(projection)) {
			pendingCount += 1;
		}
		if (isQueuedTaskPromptDeliveryPossiblyDelivered(projection)) {
			hasUnconfirmedEntries = true;
		} else if (projection.deliveryState === "settled_failed") {
			hasFailedEntries = true;
		}
		if (projection.awaitsHumanReconfirmationAfterRuntimeRestart) {
			hasEntriesAwaitingReconfirmationAfterRestart = true;
		}
	}
	return { pendingCount, hasFailedEntries, hasUnconfirmedEntries, hasEntriesAwaitingReconfirmationAfterRestart };
}

export function describeInFlightDeliveryCancelResult(
	cancelResult: "cancelled_before_delivery" | "already_delivered" | "no_pending_delivery" | null | undefined,
): string | null {
	if (cancelResult === "already_delivered") {
		return "Too late to cancel — it was already pasted into the agent's input.";
	}
	return null;
}
