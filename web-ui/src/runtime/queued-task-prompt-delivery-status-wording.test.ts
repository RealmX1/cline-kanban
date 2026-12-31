// @vitest-environment node
// 排队 prompt 措辞：每一个阻塞原因都要有人话；「Sending…」两个内部状态对用户是同一件事；
// 重启后待确认要盖过普通的 Queued；角标只数还没落定的条目。
import { describe, expect, it } from "vitest";

import {
	describeAgentTurnFailureDeliveryHold,
	describeInFlightDeliveryCancelResult,
	describeQueuedTaskPromptDeliveryLateConfirmation,
	describeQueuedTaskPromptDeliveryMatchedHumanDelivery,
	describeQueuedTaskPromptDeliveryStatusChip,
	describeQueuedTaskPromptDeliveryUnconfirmedOutcomeExplanation,
	describeQueuedTaskPromptDispatchBlockReason,
	describeWaitForNextAgentTurnAfterEarlierDeliveryAttempt,
	isQueuedTaskPromptDeliveryInFlight,
	summarizeQueuedTaskPromptDeliveryCountIndicator,
} from "@/runtime/queued-task-prompt-delivery-status-wording";
import type {
	QueuedTaskPromptDeliveryState,
	QueuedTaskPromptDispatchBlockReason,
	RuntimeQueuedTaskPromptDeliveryProjection,
} from "@/runtime/types";

function projection(
	overrides: Partial<RuntimeQueuedTaskPromptDeliveryProjection> = {},
): RuntimeQueuedTaskPromptDeliveryProjection {
	return {
		queueEntryId: "q1",
		taskId: "task-1",
		deliveryState: "queued",
		textPreview: "跑测试",
		textLength: 3,
		deliverTogetherWithNextQueuedEntry: false,
		dispatchBlockReason: null,
		awaitsHumanReconfirmationAfterRuntimeRestart: false,
		deliveryAttemptCount: 0,
		lastDeliveryFailureNote: null,
		sourcePromptLibraryEntryId: null,
		sourcePromptLibraryEntryTextChangedSinceEnqueue: null,
		enqueuedAt: 1,
		expiresAt: 2,
		settledAt: null,
		...overrides,
	};
}

const ALL_BLOCK_REASONS: QueuedTaskPromptDispatchBlockReason[] = [
	"awaiting_human_reconfirmation_after_runtime_restart",
	"agent_still_generating",
	"session_parked_awaiting_dispatched_background_work",
	"agent_awaiting_modal_user_decision",
	"session_not_live",
	"waking_inactivity_reclaimed_agent_session",
	"session_restoring_conversation",
	"another_programmatic_delivery_in_flight",
];

const ALL_DELIVERY_STATES: QueuedTaskPromptDeliveryState[] = [
	"queued",
	"claimed_for_dispatch",
	"handed_to_transport",
	"settled_delivered",
	"settled_failed",
	"cancelled",
	"expired",
];

describe("queued-task-prompt-delivery-status-wording", () => {
	it("每一个阻塞原因都有措辞；null = 没被挡", () => {
		for (const reason of ALL_BLOCK_REASONS) {
			expect(describeQueuedTaskPromptDispatchBlockReason(reason), reason).toBeTruthy();
		}
		expect(describeQueuedTaskPromptDispatchBlockReason(null)).toBeNull();
	});

	it("本轮已投递过、又没有别的阻塞时才说在等下一轮，并提醒先取消再另发", () => {
		const waiting = { waitsForNextAgentTurnAfterEarlierDeliveryAttempt: true } as const;
		const wording = describeWaitForNextAgentTurnAfterEarlierDeliveryAttempt({
			...waiting,
			dispatchBlockReason: null,
		});
		expect(wording).toContain("再完成一轮后按顺序继续发送");
		expect(wording).toContain("先取消这条");
		expect(
			describeWaitForNextAgentTurnAfterEarlierDeliveryAttempt({
				...waiting,
				dispatchBlockReason: "agent_still_generating",
			}),
		).toBeNull();
		expect(describeWaitForNextAgentTurnAfterEarlierDeliveryAttempt({ dispatchBlockReason: null })).toBeNull();
	});

	it("触限与登录、账单错误各说明为什么扣着、怎样才会发", () => {
		const limited = describeAgentTurnFailureDeliveryHold({ failureType: "rate_limit" });
		expect(limited).toContain("用量限额");
		expect(limited).toContain("恢复后自动发送，最多扣 5.5 小时");
		expect(describeAgentTurnFailureDeliveryHold({ failureType: "authentication_failed" })).toContain(
			"登录或账单错误",
		);
		expect(describeAgentTurnFailureDeliveryHold(undefined)).toBeNull();
	});

	it("每种状态均有文案，并区分发送与等待提交确认", () => {
		for (const deliveryState of ALL_DELIVERY_STATES) {
			expect(
				describeQueuedTaskPromptDeliveryStatusChip(projection({ deliveryState })).label,
				deliveryState,
			).toBeTruthy();
		}
		expect(
			describeQueuedTaskPromptDeliveryStatusChip(projection({ deliveryState: "claimed_for_dispatch" })).label,
		).toBe("发送中");
		expect(
			describeQueuedTaskPromptDeliveryStatusChip(projection({ deliveryState: "handed_to_transport" })).label,
		).toBe("等待提交确认");
	});

	// 过期不是失败：它从未被尝试过。
	it("expired 的措辞明说「没发」，且不是 danger 色", () => {
		const chip = describeQueuedTaskPromptDeliveryStatusChip(projection({ deliveryState: "expired" }));
		expect(chip.label).toContain("未发送");
		expect(chip.tone).not.toBe("danger");
	});

	it("重启后待确认盖过普通的 Queued，并用 warning 色", () => {
		expect(
			describeQueuedTaskPromptDeliveryStatusChip(projection({ awaitsHumanReconfirmationAfterRuntimeRestart: true })),
		).toEqual({ label: "重启后待确认", tone: "warning" });
	});

	it("在途判定只认认领 / 交付两态", () => {
		expect(isQueuedTaskPromptDeliveryInFlight(projection({ deliveryState: "claimed_for_dispatch" }))).toBe(true);
		expect(isQueuedTaskPromptDeliveryInFlight(projection({ deliveryState: "handed_to_transport" }))).toBe(true);
		expect(isQueuedTaskPromptDeliveryInFlight(projection({ deliveryState: "queued" }))).toBe(false);
	});

	it("角标只数还没落定的条目；失败与重启待确认分别置位", () => {
		expect(
			summarizeQueuedTaskPromptDeliveryCountIndicator([
				projection({ queueEntryId: "a" }),
				projection({ queueEntryId: "b", deliveryState: "handed_to_transport" }),
				projection({ queueEntryId: "c", deliveryState: "settled_delivered" }),
				projection({ queueEntryId: "d", deliveryState: "settled_failed" }),
				projection({ queueEntryId: "e", awaitsHumanReconfirmationAfterRuntimeRestart: true }),
			]),
		).toEqual({
			pendingCount: 3,
			hasFailedEntries: true,
			hasUnconfirmedEntries: false,
			hasEntriesAwaitingReconfirmationAfterRestart: true,
		});
		expect(summarizeQueuedTaskPromptDeliveryCountIndicator([])).toEqual({
			pendingCount: 0,
			hasFailedEntries: false,
			hasUnconfirmedEntries: false,
			hasEntriesAwaitingReconfirmationAfterRestart: false,
		});
	});

	const managedDelivery = (
		overrides: Partial<NonNullable<RuntimeQueuedTaskPromptDeliveryProjection["managedDelivery"]>> = {},
	): NonNullable<RuntimeQueuedTaskPromptDeliveryProjection["managedDelivery"]> => ({
		messageType: "programmatic_injection",
		deliveryStrategy: "after_agent_turn",
		sourceLabel: null,
		imageAttachmentCount: 0,
		terminalDeliveryReceipt: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
		...overrides,
	});

	it("未确认送达只转 warning 角标；确定没送达才转红", () => {
		const unconfirmed = projection({
			queueEntryId: "unconfirmed",
			deliveryState: "settled_failed",
			managedDelivery: managedDelivery(),
		});
		expect(summarizeQueuedTaskPromptDeliveryCountIndicator([unconfirmed])).toMatchObject({
			hasFailedEntries: false,
			hasUnconfirmedEntries: true,
		});
		const definitelyFailed = projection({
			queueEntryId: "failed",
			deliveryState: "settled_failed",
			managedDelivery: managedDelivery({
				terminalDeliveryReceipt: { status: "delivery_failed", reason: "human_terminal_contention_timeout" },
			}),
		});
		expect(summarizeQueuedTaskPromptDeliveryCountIndicator([unconfirmed, definitelyFailed])).toMatchObject({
			hasFailedEntries: true,
			hasUnconfirmedEntries: true,
		});
	});

	it("未确认送达按投递方式说明；只有可迟到改判的原因才承诺自动改判", () => {
		const explanation = describeQueuedTaskPromptDeliveryUnconfirmedOutcomeExplanation(
			projection({ deliveryState: "settled_failed", managedDelivery: managedDelivery() }),
		);
		expect(explanation).toContain("已交给 agent");
		expect(explanation).toContain("自动改判");
		expect(
			describeQueuedTaskPromptDeliveryUnconfirmedOutcomeExplanation(
				projection({
					deliveryState: "settled_failed",
					managedDelivery: managedDelivery({ deliveryStrategy: "session_startup" }),
				}),
			),
		).toContain("启动提示");
		const codexUnconfirmed = describeQueuedTaskPromptDeliveryUnconfirmedOutcomeExplanation(
			projection({
				deliveryState: "settled_failed",
				managedDelivery: managedDelivery({
					terminalDeliveryReceipt: {
						status: "delivery_failed",
						reason: "codex_native_prompt_delivery_unconfirmed",
					},
				}),
			}),
		);
		expect(codexUnconfirmed).toContain("不要直接重发");
		expect(codexUnconfirmed).not.toContain("自动改判");
	});

	it("原生独立回合的失败只有标记过「提交可能开始」才算未确认送达，预检失败是确定没送到", () => {
		const nativeIndependentFailure = (submissionMayHaveStartedAtEpochMs: number | null) =>
			projection({
				deliveryState: "settled_failed",
				managedDelivery: managedDelivery({
					terminalDeliveryReceipt: {
						status: "delivery_failed",
						reason: "native_independent_user_turn_session_replaced",
					},
				}),
				nativeIndependentUserTurnSubmissionProgress: {
					predecessorNativeTurnId: "turn-1",
					submissionMayHaveStartedAtEpochMs,
				},
			});
		expect(describeQueuedTaskPromptDeliveryStatusChip(nativeIndependentFailure(10))).toEqual({
			label: "未确认送达",
			tone: "warning",
		});
		expect(describeQueuedTaskPromptDeliveryStatusChip(nativeIndependentFailure(null)).tone).toBe("danger");
	});

	it("已由人工送达的程序化条目显示未再次发送与匹配方式", () => {
		const matched = projection({
			deliveryState: "settled_delivered",
			managedDelivery: managedDelivery({
				terminalDeliveryReceipt: { status: "delivered_and_submit_confirmed", reason: null },
				matchedHumanNativeInput: { eventId: "e", observedAtMs: 1, matchKind: "approximate_substring" },
			}),
		});
		expect(describeQueuedTaskPromptDeliveryStatusChip(matched)).toEqual({ label: "已由人工送达", tone: "success" });
		expect(describeQueuedTaskPromptDeliveryMatchedHumanDelivery(matched)).toContain(
			"未再次发送（匹配方式：近似匹配）",
		);
	});

	it("迟到改判为送达的条目显示迟到确认并说明先前判断", () => {
		const lateConfirmed = projection({
			deliveryState: "settled_delivered",
			managedDelivery: managedDelivery({
				terminalDeliveryReceipt: { status: "delivered_and_submit_confirmed", reason: null },
				recoveredTerminalReceiptAtEpochMs: 10,
				previousUnconfirmedTerminalDeliveryReceipt: {
					status: "delivery_failed",
					reason: "submit_confirmation_budget_exhausted",
				},
			}),
		});
		expect(describeQueuedTaskPromptDeliveryStatusChip(lateConfirmed)).toEqual({
			label: "已确认送达（迟到确认）",
			tone: "success",
		});
		expect(describeQueuedTaskPromptDeliveryLateConfirmation(lateConfirmed)).toContain("先前记为未确认送达");
		expect(
			describeQueuedTaskPromptDeliveryLateConfirmation(projection({ deliveryState: "settled_delivered" })),
		).toBeNull();
	});

	// already_delivered 必须让用户看见，不能吞成「取消成功」。
	it("取消晚了要明说，其余回执不打扰", () => {
		expect(describeInFlightDeliveryCancelResult("already_delivered")).toContain("Too late");
		expect(describeInFlightDeliveryCancelResult("cancelled_before_delivery")).toBeNull();
		expect(describeInFlightDeliveryCancelResult("no_pending_delivery")).toBeNull();
		expect(describeInFlightDeliveryCancelResult(null)).toBeNull();
	});
});
