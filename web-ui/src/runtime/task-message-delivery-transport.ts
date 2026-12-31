// 把一条草稿消息交给所属实例，并按投递标识查询它的真实结果。只翻译现有接口的答复，不保存状态。

import type { TaskMessageDraftKey } from "@runtime-contract";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import {
	fetchTaskPromptDeliveryHistory,
	fetchTaskPromptDeliveryQueue,
	mutateTaskPromptDeliveryQueue,
} from "@/runtime/queued-task-prompt-delivery-query";
import {
	describeAgentTurnFailureDeliveryHold,
	describeQueuedTaskPromptDispatchBlockReason,
	describeWaitForNextAgentTurnAfterEarlierDeliveryAttempt,
	isQueuedTaskPromptDeliveryPossiblyDelivered,
} from "@/runtime/queued-task-prompt-delivery-status-wording";
import { readTrpcErrorHttpStatus } from "@/runtime/task-message-draft-query";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeQueuedTaskPromptDeliveryProjection, RuntimeTaskChatMessage } from "@/runtime/types";
import {
	getQueuedTaskPromptDeliveryProjectionsForTask,
	isQueuedTaskPromptDeliveryProjectionStoreOwnedByWorkspace,
	observeQueuedTaskPromptDeliveryProjectionWrites,
} from "@/stores/queued-task-prompt-delivery-projection-store";
import type { VoiceSource } from "@/voice/source";

// 唤醒被回收的会话要等 agent 进程起来，比普通请求慢得多。
const SEND_REQUEST_TIMEOUT_MS = 90_000;
const STATUS_REQUEST_TIMEOUT_MS = 15_000;
const QUEUE_CHANGE_REQUEST_TIMEOUT_MS = 30_000;
// 其他设备不开放投递历史，只能看热记录（按任务至少保留最近 20 条）：这段时间内查不到，按从未受理处理。
const HOT_RECORDS_ARE_CONCLUSIVE_WITHIN_MS = 60 * 60_000;
const MAXIMUM_HISTORY_PAGES = 5;
// 点击时间来自浏览器，落定时间来自所属实例，两边时钟可能差几分钟：多翻一段再断定没有。
const CLOCK_DIFFERENCE_ALLOWANCE_MS = 60 * 60_000;

export interface TaskMessageDeliveryRequest {
	voiceInput?: VoiceSource;
	key: TaskMessageDraftKey;
	deliveryRequestId: string;
	text: string;
	submittedAtEpochMs: number;
	// 所属实例明确受理过：之后查不到记录只能说明记录已清理，不能当成没发出去。
	wasAccepted: boolean;
}

export type TaskMessageSendOutcome =
	| { status: "delivered"; chatMessage: RuntimeTaskChatMessage | null }
	| { status: "accepted"; chatMessage: RuntimeTaskChatMessage | null }
	| { status: "refused"; reason: string }
	| { status: "possibly_delivered"; reason: string }
	// 请求可能到了也可能没到：先按标识核对，没有记录再沿用同一标识重试。
	| { status: "no_answer" };

export type TaskMessageCancelOutcome = "cancelled" | "already_delivered" | "unconfirmed";

export type TaskMessageDeliveryStatus =
	| { status: "unavailable" }
	| { status: "never_registered" }
	| { status: "in_progress"; description: string }
	| { status: "delivered" }
	| { status: "not_delivered"; reason: string }
	| { status: "possibly_delivered"; reason: string };

export interface TaskMessageDeliveryTransport {
	sendImmediately: (request: TaskMessageDeliveryRequest) => Promise<TaskMessageSendOutcome>;
	enqueueAfterAgentTurn: (request: TaskMessageDeliveryRequest) => Promise<TaskMessageSendOutcome>;
	// trustPushedProgress=false：推送里还没有结论时，再向所属实例问一次。推送可能漏，不能一直只看它。
	readStatus: (
		request: TaskMessageDeliveryRequest,
		options: { trustPushedProgress: boolean },
	) => Promise<TaskMessageDeliveryStatus>;
	cancel: (
		request: TaskMessageDeliveryRequest,
		strategy: "immediate" | "after_agent_turn",
	) => Promise<TaskMessageCancelOutcome>;
	// 运行时推来新状态时通知，参数判断某条投递是否在这次推送里。
	observePushedStatuses: (listener: (hasPushedStatus: (request: PushedStatusLookup) => boolean) => void) => () => void;
}

export interface PushedStatusLookup {
	key: TaskMessageDraftKey;
	deliveryRequestId: string;
}

const FAILURE_REASON_WORDING: Record<string, string> = {
	no_active_terminal_session: "会话没有在运行",
	session_ended_before_delivery: "会话在消息送达前结束了",
	cancelled_before_delivery: "已取消，没有送达",
	human_terminal_contention_timeout: "终端有人在操作，消息没有写入",
	terminal_input_box_contended_but_unstashable: "无法安全写入终端输入框，消息没有写入",
	terminal_prompt_readiness_timeout: "会话一直没有准备好接收输入",
	agent_awaiting_user_decision_timeout: "agent 一直在等你回答问题，消息没有写入",
	superseded_by_later_delivery: "被之后的另一条消息取代，没有写入",
};

function describeFailure(
	reason: string | null | undefined,
	receiptNote: string | null | undefined,
	fallback?: string | null,
): string {
	// 争用回执细分草稿、来源不明和读不到框。旧队列的通用英文兜底不覆盖中文原因。
	if (
		(reason === "human_terminal_contention_timeout" || reason === "terminal_input_box_contended_but_unstashable") &&
		receiptNote?.trim()
	)
		return receiptNote;
	return (
		(reason ? FAILURE_REASON_WORDING[reason] : undefined) ?? receiptNote ?? fallback ?? reason ?? "没有送达，原因未知"
	);
}

const POSSIBLY_DELIVERED_EXPLANATION = "已交给会话，但没有取得 agent 收到的证据。请先在会话里看看有没有出现。";

export function classifyTaskMessageDeliveryProjection(
	projection: RuntimeQueuedTaskPromptDeliveryProjection,
): TaskMessageDeliveryStatus {
	switch (projection.deliveryState) {
		case "settled_delivered":
			return { status: "delivered" };
		case "settled_failed":
			return isQueuedTaskPromptDeliveryPossiblyDelivered(projection)
				? { status: "possibly_delivered", reason: POSSIBLY_DELIVERED_EXPLANATION }
				: {
						status: "not_delivered",
						reason: describeFailure(
							projection.managedDelivery?.terminalDeliveryReceipt?.reason,
							projection.managedDelivery?.terminalDeliveryReceipt?.failureNote,
							projection.lastDeliveryFailureNote,
						),
					};
		case "cancelled":
			return { status: "not_delivered", reason: "已取消，没有送达" };
		case "expired":
			return { status: "not_delivered", reason: "等待太久已过期，没有送达" };
		case "queued":
			return {
				status: "in_progress",
				description:
					describeAgentTurnFailureDeliveryHold(projection.agentTurnFailureDeliveryHold) ??
					describeQueuedTaskPromptDispatchBlockReason(projection.dispatchBlockReason) ??
					describeWaitForNextAgentTurnAfterEarlierDeliveryAttempt(projection) ??
					"已排队，即将发出",
			};
		default:
			return { status: "in_progress", description: "已交给会话，等 agent 确认收到" };
	}
}

/** `/clear` 由所属实例直接执行，不留投递记录：既查不到结果，重发也不会被去重。 */
export function isTaskMessageWithoutDeliveryRecord(text: string): boolean {
	return /^\/clear\s*$/i.test(text.trim());
}

function isRequestRejectedByRuntime(error: unknown): error is Error {
	const httpStatus = readTrpcErrorHttpStatus(error);
	// 412 是页面标识过期（运行时重启），429 是限流：都不代表这条消息被拒绝。
	return httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 412 && httpStatus !== 429;
}

async function sendImmediately(request: TaskMessageDeliveryRequest): Promise<TaskMessageSendOutcome> {
	const { key, deliveryRequestId, text } = request;
	try {
		const response = await getRuntimeTrpcClient(key.workspaceId).runtime.sendTaskChatMessage.mutate(
			{
				taskId: key.conversationSessionId,
				targetTaskConversationSessionId: key.conversationSessionId,
				...(request.voiceInput && !looksLikePeerKanbanInstanceQualifiedWorkspaceId(key.workspaceId)
					? {
							deliveryOrigin: {
								messageType: "human_message" as const,
								sourceLabel: "语音",
								voiceInput: request.voiceInput,
							},
						}
					: {}),
				text,
				deliveryRequestId,
			},
			{ signal: AbortSignal.timeout(SEND_REQUEST_TIMEOUT_MS) },
		);
		const chatMessage = response.message ?? null;
		const receipt = response.terminalDelivery;
		if (response.ok) {
			const isConfirmed =
				// 没有后续回执可等，受理就是最终答复。
				isTaskMessageWithoutDeliveryRecord(text) ||
				receipt?.status === "delivered_and_submit_confirmed" ||
				receipt?.status === "delivered_queued_behind_active_agent_turn";
			return { status: isConfirmed ? "delivered" : "accepted", chatMessage };
		}
		const possiblyDelivered = isQueuedTaskPromptDeliveryPossiblyDelivered({
			deliveryState: "settled_failed",
			managedDelivery: receipt
				? {
						messageType: "human_message",
						deliveryStrategy: "immediate",
						sourceLabel: null,
						imageAttachmentCount: 0,
						terminalDeliveryReceipt: receipt,
					}
				: undefined,
			lastDeliveryFailureNote: response.error ?? null,
		});
		if (possiblyDelivered) return { status: "possibly_delivered", reason: POSSIBLY_DELIVERED_EXPLANATION };
		// 唤醒失败等情况下答复正文比通用原因更具体。
		const genericReason = response.error === "Task chat session is not running." ? null : response.error;
		return {
			status: "refused",
			reason: genericReason ?? describeFailure(receipt?.reason, receipt?.failureNote, response.error),
		};
	} catch (error) {
		return isRequestRejectedByRuntime(error) ? { status: "refused", reason: error.message } : { status: "no_answer" };
	}
}

async function enqueueAfterAgentTurn(request: TaskMessageDeliveryRequest): Promise<TaskMessageSendOutcome> {
	const { key, deliveryRequestId, text } = request;
	try {
		const response = await mutateTaskPromptDeliveryQueue(
			key.workspaceId,
			{
				kind: "enqueue_prompt_for_delivery_after_current_turn",
				taskId: key.conversationSessionId,
				queueEntryId: deliveryRequestId,
				...(request.voiceInput ? { voiceInput: request.voiceInput } : {}),
				text,
				workspaceTaskId: key.taskId,
			},
			AbortSignal.timeout(QUEUE_CHANGE_REQUEST_TIMEOUT_MS),
		);
		return response.ok
			? { status: "accepted", chatMessage: null }
			: { status: "refused", reason: response.error ?? "没能加入队列" };
	} catch (error) {
		return isRequestRejectedByRuntime(error) ? { status: "refused", reason: error.message } : { status: "no_answer" };
	}
}

const RECORD_NO_LONGER_AVAILABLE: TaskMessageDeliveryStatus = {
	status: "possibly_delivered",
	reason: "已查不到这条投递记录，无法确认是否送达。请先在会话里看看有没有出现。",
};

async function readArchivedStatus(request: TaskMessageDeliveryRequest): Promise<TaskMessageDeliveryStatus> {
	let cursor: Parameters<typeof fetchTaskPromptDeliveryHistory>[1]["cursor"] = null;
	for (let pageIndex = 0; pageIndex < MAXIMUM_HISTORY_PAGES; pageIndex++) {
		const page = await fetchTaskPromptDeliveryHistory(
			request.key.workspaceId,
			{ taskId: request.key.conversationSessionId, cursor },
			AbortSignal.timeout(STATUS_REQUEST_TIMEOUT_MS),
		);
		if (!page.ok) return { status: "unavailable" };
		const archived = page.entries.find(({ projection }) => projection.queueEntryId === request.deliveryRequestId);
		if (archived) {
			const status = classifyTaskMessageDeliveryProjection(archived.projection);
			// 归档后不会再变：没有结论就一直没有结论了。
			return status.status === "in_progress" ? RECORD_NO_LONGER_AVAILABLE : status;
		}
		// 按落定时间从新到旧分页：下一页都早于点击时间很多，就不可能再有这一条。
		if (
			!page.nextCursor ||
			page.nextCursor.beforeSettledAt < request.submittedAtEpochMs - CLOCK_DIFFERENCE_ALLOWANCE_MS
		)
			return request.wasAccepted ? RECORD_NO_LONGER_AVAILABLE : { status: "never_registered" };
		cursor = page.nextCursor;
	}
	return RECORD_NO_LONGER_AVAILABLE;
}

function findPushedProjection({ key, deliveryRequestId }: PushedStatusLookup) {
	if (!isQueuedTaskPromptDeliveryProjectionStoreOwnedByWorkspace(key.workspaceId)) return undefined;
	return getQueuedTaskPromptDeliveryProjectionsForTask(key.conversationSessionId).find(
		(projection) => projection.queueEntryId === deliveryRequestId,
	);
}

async function readStatus(
	request: TaskMessageDeliveryRequest,
	{ trustPushedProgress }: { trustPushedProgress: boolean },
): Promise<TaskMessageDeliveryStatus> {
	const { key, deliveryRequestId, submittedAtEpochMs } = request;
	// 当前项目的投影由运行时推送，先读它，不为每次核验拉整份队列。
	const pushed = findPushedProjection(request);
	if (pushed) {
		const pushedStatus = classifyTaskMessageDeliveryProjection(pushed);
		if (trustPushedProgress || pushedStatus.status !== "in_progress") return pushedStatus;
	}
	try {
		const response = await fetchTaskPromptDeliveryQueue(
			key.workspaceId,
			AbortSignal.timeout(STATUS_REQUEST_TIMEOUT_MS),
		);
		if (!response.ok || !response.projectedEntriesByTaskId) return { status: "unavailable" };
		const projection = (response.projectedEntriesByTaskId[key.conversationSessionId] ?? []).find(
			(candidate) => candidate.queueEntryId === deliveryRequestId,
		);
		if (projection) return classifyTaskMessageDeliveryProjection(projection);
	} catch {
		return { status: "unavailable" };
	}
	try {
		return await readArchivedStatus(request);
	} catch (error) {
		if (!isRequestRejectedByRuntime(error)) return { status: "unavailable" };
		return !request.wasAccepted && Date.now() - submittedAtEpochMs < HOT_RECORDS_ARE_CONCLUSIVE_WITHIN_MS
			? { status: "never_registered" }
			: RECORD_NO_LONGER_AVAILABLE;
	}
}

async function cancel(
	{ key, deliveryRequestId }: TaskMessageDeliveryRequest,
	strategy: "immediate" | "after_agent_turn",
): Promise<TaskMessageCancelOutcome> {
	const signal = AbortSignal.timeout(QUEUE_CHANGE_REQUEST_TIMEOUT_MS);
	if (strategy === "after_agent_turn") {
		const response = await mutateTaskPromptDeliveryQueue(
			key.workspaceId,
			{
				kind: "cancel_queued_prompt_delivery",
				taskId: key.conversationSessionId,
				queueEntryId: deliveryRequestId,
			},
			signal,
		);
		if (!response.ok) return "unconfirmed";
		// 已经交给会话的那条要在写入前拦下，结果单独给出；条目本身稍后才会标成已取消。
		if (response.inFlightDeliveryCancelResult === "cancelled_before_delivery") return "cancelled";
		if (response.inFlightDeliveryCancelResult === "already_delivered") return "already_delivered";
		const entry = response.projectedEntriesByTaskId?.[key.conversationSessionId]?.find(
			(projection) => projection.queueEntryId === deliveryRequestId,
		);
		if (entry?.deliveryState === "settled_delivered") return "already_delivered";
		// 查不到这一条不等于撤回成功：它可能早已送达并归档。
		return entry?.deliveryState === "cancelled" ? "cancelled" : "unconfirmed";
	}
	const response = await getRuntimeTrpcClient(key.workspaceId).runtime.cancelTaskChatDelivery.mutate(
		{
			taskId: key.conversationSessionId,
			idempotencyKey: deliveryRequestId,
		},
		{ signal },
	);
	if (!response.ok || response.cancelResult === "no_pending_delivery") return "unconfirmed";
	return response.cancelResult === "cancelled_before_delivery" ? "cancelled" : "already_delivered";
}

export const taskMessageDeliveryTransport: TaskMessageDeliveryTransport = {
	sendImmediately,
	enqueueAfterAgentTurn,
	readStatus,
	cancel,
	observePushedStatuses: (listener) =>
		observeQueuedTaskPromptDeliveryProjectionWrites(() =>
			listener((request) => findPushedProjection(request) !== undefined),
		),
};
