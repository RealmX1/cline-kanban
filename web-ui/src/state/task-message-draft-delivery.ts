// 任务消息草稿的发送与送达核验，与面板无关。
//
// 规则：同一条消息从第一次发送到拿到结论，始终用同一个投递标识，所属实例按标识去重。没拿到答复时先按标识核对，
// 确认没有记录才重试；不是本页刚点的发送（刷新后、别的标签页或设备上）同样先核对。
// 只有确认送达才丢弃文字；确定没送到就放回输入框；可能已送达时停下来等用户决定，绝不自动换标识重发。
import type { TaskMessageDraftKey, TaskMessageDraftOutgoingMessage } from "@runtime-contract";
import {
	isTaskMessageWithoutDeliveryRecord,
	type TaskMessageCancelOutcome,
	type TaskMessageDeliveryRequest,
	type TaskMessageDeliveryTransport,
	taskMessageDeliveryTransport,
} from "@/runtime/task-message-delivery-transport";
import type { RuntimeTaskChatMessage } from "@/runtime/types";
import {
	isTaskMessageAwaitingUserDecision,
	serializeTaskMessageDraftKey,
	type TaskMessageDraftSession,
	taskMessageDraftSession,
} from "@/state/task-message-draft-session";
import { createRandomUuidV4WithInsecureContextFallback as createUuid } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

// 点发送之后这段时间内断线恢复会自动补发；更久就先核实，没发出去的放回输入框，由用户决定还要不要发。
export const AUTOMATIC_RESEND_WINDOW_MS = 10 * 60_000;
const SEND_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const STATUS_POLL_DELAYS_MS = [500, 1_500, 3_000, 5_000, 10_000];
// 推送可能漏掉，所以每隔几次核验就直接问一次所属实例。
const POLLS_PER_DIRECT_QUERY = 4;
// 没有投递记录的指令：发出它的那一页在这段时间内会拿到答复或超时。
const UNRECORDED_MESSAGE_ANSWER_WINDOW_MS = 100_000;
const UNKNOWN_OUTCOME_POLL_DELAY_MS = 60_000;
const UNKNOWN_OUTCOME_POLL_WINDOW_MS = 24 * 60 * 60_000;

export interface TaskMessageAcceptedEvent {
	key: TaskMessageDraftKey;
	chatMessage: RuntimeTaskChatMessage | null;
}

function pickDelay(delaysMs: readonly number[], attempt: number): number {
	return delaysMs[Math.min(attempt, delaysMs.length - 1)] ?? 10_000;
}

// 排队的那种先写进队列，自有记录可查。
function hasNoDeliveryRecord(message: TaskMessageDraftOutgoingMessage): boolean {
	return message.strategy === "immediate" && isTaskMessageWithoutDeliveryRecord(message.text);
}

export class TaskMessageDraftDelivery {
	private readonly runningDeliveries = new Map<string, { key: TaskMessageDraftKey; wake: () => void }>();
	// 可以直接发出的消息：用户刚在本页点了发送，或刚核对过所属实例没有这一条。
	private readonly clearedToSend = new Set<string>();
	private readonly progressByDeliveryRequestId = new Map<string, string>();
	private readonly progressListeners = new Set<() => void>();
	private readonly acceptedListeners = new Set<(event: TaskMessageAcceptedEvent) => void>();
	private started = false;

	constructor(
		private readonly session: TaskMessageDraftSession = taskMessageDraftSession,
		private readonly transport: TaskMessageDeliveryTransport = taskMessageDeliveryTransport,
	) {}

	/** 页面级启动一次：接着核验上次没有结论的消息（刷新、换设备、断线之后都从这里继续）。 */
	start = (): void => {
		if (this.started) return;
		this.started = true;
		this.resumeUnsettledDeliveries();
		this.session.subscribeIndex(this.resumeUnsettledDeliveries);
		window.addEventListener("online", this.wakeAll);
		window.addEventListener("focus", this.wakeAll);
		this.transport.observePushedStatuses((hasPushedStatus) => {
			for (const [deliveryRequestId, { key, wake }] of this.runningDeliveries)
				if (hasPushedStatus({ key, deliveryRequestId })) wake();
		});
	};

	/** 发送当前正文。返回 false 表示没有可发的内容，或冲突还没选择。 */
	send = (key: TaskMessageDraftKey, strategy: TaskMessageDraftOutgoingMessage["strategy"]): boolean => {
		const deliveryRequestId = createUuid();
		this.clearedToSend.add(deliveryRequestId);
		if (!this.session.beginDelivery(key, strategy, deliveryRequestId)) {
			this.clearedToSend.delete(deliveryRequestId);
			return false;
		}
		this.ensureRunning(key, deliveryRequestId);
		return true;
	};

	/** 还没送达时撤回，确认撤回后文字才放回输入框；其余情况继续核对真实结果。 */
	cancel = async (key: TaskMessageDraftKey, deliveryRequestId: string): Promise<TaskMessageCancelOutcome> => {
		const message = this.session.getOutgoingMessage(key, deliveryRequestId);
		if (!message) return "unconfirmed";
		// 撤回请求断网或超时：不知道拦没拦下，按没能确认处理，接着核对。
		const outcome = await this.transport
			.cancel(this.buildRequest(key, message), message.strategy)
			.catch(() => "unconfirmed" as const);
		if (outcome === "cancelled") this.session.returnToEditor(key, deliveryRequestId, "已取消发送，文字放回输入框。");
		else this.runningDeliveries.get(deliveryRequestId)?.wake();
		return outcome;
	};

	/** 用户确认会话里已经有这条消息。 */
	confirmDelivered = (key: TaskMessageDraftKey, deliveryRequestId: string): void => {
		this.session.completeDelivery(key, deliveryRequestId);
	};

	/** 没送达、当时放不下的文字，用户腾出输入框后放回去；仍放不下就保持原样。 */
	putBackIntoEditor = (key: TaskMessageDraftKey, deliveryRequestId: string): void => {
		if (this.session.getOutgoingMessage(key, deliveryRequestId)?.phase === "not_delivered")
			this.session.returnToEditor(key, deliveryRequestId, null);
	};

	/** 用户在「可能已送达」或「没有送达」时明确要求再发一次：这是一条新的投递，换新标识。 */
	resendAsNewDelivery = (key: TaskMessageDraftKey, deliveryRequestId: string): void => {
		const message = this.session.getOutgoingMessage(key, deliveryRequestId);
		if (!message || !isTaskMessageAwaitingUserDecision(message)) return;
		const replacementId = createUuid();
		this.clearedToSend.add(replacementId);
		this.session.updateOutgoingMessage(key, deliveryRequestId, {
			deliveryRequestId: replacementId,
			submittedAtEpochMs: Date.now(),
			phase: "submitting",
			note: null,
		});
		this.ensureRunning(key, replacementId);
	};

	subscribeProgress = (listener: () => void): (() => void) => {
		this.progressListeners.add(listener);
		return () => this.progressListeners.delete(listener);
	};

	getProgressDescription = (deliveryRequestId: string): string | null =>
		this.progressByDeliveryRequestId.get(deliveryRequestId) ?? null;

	/** 所属实例受理后通知界面，聊天面板据此立刻显示这条消息。 */
	subscribeAccepted = (listener: (event: TaskMessageAcceptedEvent) => void): (() => void) => {
		this.acceptedListeners.add(listener);
		return () => this.acceptedListeners.delete(listener);
	};

	private wakeAll = (): void => {
		for (const { wake } of this.runningDeliveries.values()) wake();
	};

	private resumeUnsettledDeliveries = (): void => {
		for (const { key, message } of this.session.listOutgoingMessages())
			this.ensureRunning(key, message.deliveryRequestId);
	};

	private buildRequest(
		key: TaskMessageDraftKey,
		message: TaskMessageDraftOutgoingMessage,
	): TaskMessageDeliveryRequest {
		return {
			key,
			deliveryRequestId: message.deliveryRequestId,
			text: message.text,
			...(message.voiceInput ? { voiceInput: message.voiceInput } : {}),
			submittedAtEpochMs: message.submittedAtEpochMs,
			wasAccepted: message.phase !== "submitting",
		};
	}

	// 立即发送按点击顺序逐条来：前一条还没写进会话时，后一条会在所属实例上把它取代掉。
	private isWaitingForEarlierMessage(key: TaskMessageDraftKey, message: TaskMessageDraftOutgoingMessage): boolean {
		return (
			message.strategy === "immediate" &&
			this.session
				.listOutgoingMessages()
				.some(
					(other) =>
						other.message.strategy === "immediate" &&
						!isTaskMessageAwaitingUserDecision(other.message) &&
						other.message.submittedAtEpochMs < message.submittedAtEpochMs &&
						serializeTaskMessageDraftKey(other.key) === serializeTaskMessageDraftKey(key),
				)
		);
	}

	private ensureRunning(key: TaskMessageDraftKey, deliveryRequestId: string): void {
		if (this.runningDeliveries.has(deliveryRequestId)) return;
		const control = { key, wake: () => {} };
		this.runningDeliveries.set(deliveryRequestId, control);
		void this.run(key, deliveryRequestId, control).finally(() => {
			this.runningDeliveries.delete(deliveryRequestId);
			this.clearedToSend.delete(deliveryRequestId);
			this.setProgress(deliveryRequestId, null);
		});
	}

	private setProgress(deliveryRequestId: string, description: string | null): void {
		if ((this.progressByDeliveryRequestId.get(deliveryRequestId) ?? null) === description) return;
		if (description === null) this.progressByDeliveryRequestId.delete(deliveryRequestId);
		else this.progressByDeliveryRequestId.set(deliveryRequestId, description);
		for (const listener of this.progressListeners) listener();
	}

	private waitFor(control: { wake: () => void }, delayMs: number): Promise<void> {
		return new Promise((resolve) => {
			const timer = window.setTimeout(resolve, delayMs);
			control.wake = () => {
				window.clearTimeout(timer);
				resolve();
			};
		});
	}

	private async run(
		key: TaskMessageDraftKey,
		deliveryRequestId: string,
		control: { wake: () => void },
	): Promise<void> {
		let sendAttempt = 0;
		let pollAttempt = 0;
		for (;;) {
			// 每一步都重读：别的标签页或设备可能已经得出结论。
			const message = this.session.getOutgoingMessage(key, deliveryRequestId);
			if (!message || message.phase === "not_delivered") return;
			const request = this.buildRequest(key, message);
			const ageMs = Date.now() - message.submittedAtEpochMs;
			const maySendAutomatically = message.phase === "submitting" && ageMs < AUTOMATIC_RESEND_WINDOW_MS;

			if (maySendAutomatically && this.isWaitingForEarlierMessage(key, message)) {
				this.setProgress(deliveryRequestId, "等上一条送达后再发");
				await this.waitFor(control, 300);
				continue;
			}
			if (maySendAutomatically && this.clearedToSend.delete(deliveryRequestId)) {
				const outcome =
					message.strategy === "immediate"
						? await this.transport.sendImmediately(request)
						: await this.transport.enqueueAfterAgentTurn(request);
				if (outcome.status === "no_answer") {
					if (hasNoDeliveryRecord(message)) {
						this.markUnrecordedMessageOutcomeUnknown(key, deliveryRequestId);
						continue;
					}
					this.setProgress(deliveryRequestId, "还没连上，恢复后自动发出（不会重复）");
					await this.waitFor(control, pickDelay(SEND_RETRY_DELAYS_MS, sendAttempt++));
					continue;
				}
				if (outcome.status === "refused") {
					this.session.returnToEditor(key, deliveryRequestId, `没有送达：${outcome.reason}`);
					return;
				}
				if (outcome.status === "possibly_delivered") {
					this.session.updateOutgoingMessage(key, deliveryRequestId, {
						phase: "outcome_unknown",
						note: outcome.reason,
					});
					continue;
				}
				for (const listener of this.acceptedListeners) listener({ key, chatMessage: outcome.chatMessage });
				if (outcome.status === "delivered") {
					this.session.completeDelivery(key, deliveryRequestId);
					return;
				}
				this.setProgress(deliveryRequestId, null);
				this.session.updateOutgoingMessage(key, deliveryRequestId, { phase: "accepted" });
				continue;
			}

			if (message.phase === "accepted") {
				await this.waitFor(control, pickDelay(STATUS_POLL_DELAYS_MS, pollAttempt++));
			} else if (message.phase === "outcome_unknown") {
				if (ageMs > UNKNOWN_OUTCOME_POLL_WINDOW_MS) return;
				await this.waitFor(control, UNKNOWN_OUTCOME_POLL_DELAY_MS);
			}
			const status = await this.transport.readStatus(request, {
				trustPushedProgress: message.phase === "accepted" && pollAttempt % POLLS_PER_DIRECT_QUERY !== 0,
			});
			switch (status.status) {
				case "delivered":
					this.session.completeDelivery(key, deliveryRequestId);
					return;
				case "not_delivered":
					this.session.returnToEditor(key, deliveryRequestId, `没有送达：${status.reason}`);
					return;
				case "never_registered":
					if (message.phase === "outcome_unknown") break;
					if (hasNoDeliveryRecord(message)) {
						// 查不到不代表没执行。发出它的那一页可能还在等答复，等过了再交给用户判断。
						if (ageMs < UNRECORDED_MESSAGE_ANSWER_WINDOW_MS) await this.waitFor(control, 5_000);
						else this.markUnrecordedMessageOutcomeUnknown(key, deliveryRequestId);
						break;
					}
					if (maySendAutomatically) {
						this.clearedToSend.add(deliveryRequestId);
						break;
					}
					this.session.returnToEditor(
						key,
						deliveryRequestId,
						"断线太久，这条消息没有发出去。确认还需要的话请再点发送。",
					);
					return;
				case "possibly_delivered":
					this.session.updateOutgoingMessage(key, deliveryRequestId, {
						phase: "outcome_unknown",
						note: status.reason,
					});
					break;
				case "in_progress":
					this.setProgress(deliveryRequestId, status.description);
					if (message.phase === "submitting")
						this.session.updateOutgoingMessage(key, deliveryRequestId, { phase: "accepted" });
					break;
				case "unavailable":
					this.setProgress(
						deliveryRequestId,
						maySendAutomatically ? "还没连上，恢复后自动发出（不会重复）" : "连不上，恢复后继续核对是否送达",
					);
					if (message.phase === "submitting")
						await this.waitFor(control, pickDelay(SEND_RETRY_DELAYS_MS, sendAttempt++));
					break;
			}
		}
	}

	private markUnrecordedMessageOutcomeUnknown(key: TaskMessageDraftKey, deliveryRequestId: string): void {
		this.session.updateOutgoingMessage(key, deliveryRequestId, {
			phase: "outcome_unknown",
			note: "没收到答复，不确定这条指令有没有执行。请先看看会话。",
		});
	}
}

export const taskMessageDraftDelivery = new TaskMessageDraftDelivery();
