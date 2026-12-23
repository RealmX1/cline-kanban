// 排队 prompt 出队门控的真值表。这套断言里最该钉死的两条：
//   ① `review` 必须**放行**——它恰是本特性的目标态，把它算成「等用户」正是 2026-08-08 那 49 分钟的第二条根因；
//   ② 恢复守卫的**两个**枚举值都必须阻塞——只比较第一个值时，`--continue` 恢复重放自己那次 Stop hook
//      会落在第二个值上，于是「用户只是点开一张卡片」就足以把几小时前排的队全部引爆。
import { describe, expect, it } from "vitest";

import { USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS } from "../../../src/core/agent-turn-failure-reported-by-harness";
import type {
	QueuedTaskPromptDeliveryEntry,
	RuntimeTaskSessionSummary,
	RuntimeTaskSessionUserTurnKind,
} from "../../../src/core/api-contract";
import {
	buildAgentResponseGenerationStopEdgeDedupeKey,
	buildAgentResponseGenerationStopEventIdentity,
	isQueuedTaskPromptDeliveryAwaitingDispatch,
	isQueuedTaskPromptDeliveryClaimStillCurrentForSession,
	MAXIMUM_RECLAIMED_AGENT_SESSION_WAKE_ATTEMPTS_PER_QUEUED_PROGRAMMATIC_ENTRY,
	QUEUED_TASK_PROMPT_DELIVERY_EXPIRY_MS,
	resolveQueuedPromptDispatchBlockReason,
	resolveReclaimedAgentSessionWakeAttemptKey,
	shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead,
} from "../../../src/core/queued-task-prompt-delivery-dispatch-eligibility";

const NOW = 1_700_000_000_000;

function makeSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "awaiting_review",
		agentId: "claude",
		workspacePath: null,
		pid: 4242,
		startedAt: NOW - 10_000,
		updatedAt: NOW,
		lastOutputAt: null,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		// facet 显式给全：resolveSessionFacets 在三者齐备时直接采信，于是这套表格不依赖 legacy 派生。
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		runtimeSessionIncarnationId: "incarnation-1",
		agentResponseGenerationTurnSequence: 7,
		...overrides,
	};
}

function makeEntry(overrides: Partial<QueuedTaskPromptDeliveryEntry> = {}): QueuedTaskPromptDeliveryEntry {
	return {
		queueEntryId: "q1",
		taskId: "task-1",
		text: "跑一下测试",
		deliverTogetherWithNextQueuedEntry: false,
		sourcePromptLibraryEntryId: null,
		sourcePromptLibraryEntryTextSha256: null,
		deliveryState: "queued",
		deliveryAttemptCount: 0,
		lastAttemptedAt: null,
		settledAt: null,
		dispatchIdempotencyKey: null,
		claimedForSessionIncarnationId: null,
		claimedAtTurnSequence: null,
		enqueuedAt: NOW - 1_000,
		expiresAt: NOW + QUEUED_TASK_PROMPT_DELIVERY_EXPIRY_MS,
		lastDeliveryFailureNote: null,
		survivedRuntimeRestartAtEpochMs: null,
		humanReconfirmedAfterRuntimeRestartAtEpochMs: null,
		...overrides,
	};
}

function resolve(
	summaryOverrides: Partial<RuntimeTaskSessionSummary> | null = {},
	entryOverrides: Partial<QueuedTaskPromptDeliveryEntry> = {},
	hasPendingProgrammaticTaskChatInputDelivery = false,
	usageLimitResetsAtMs: number | null = null,
) {
	return resolveQueuedPromptDispatchBlockReason({
		headEntry: makeEntry(entryOverrides),
		sessionSummary: summaryOverrides === null ? null : makeSummary(summaryOverrides),
		hasPendingProgrammaticTaskChatInputDelivery,
		nowEpochMs: NOW,
		usageLimitResetsAtMs,
	});
}

describe("门控 — 放行", () => {
	// 本特性存在的全部意义就在这一条上。
	it("agent 自然完工停在 review 回合时**放行**（review 绝不算「等用户」）", () => {
		expect(resolve({ userTurnKind: "review" })).toBeNull();
	});

	it("会话 live、无任何模态待答、无在途投递、非重启跨越 → 放行", () => {
		expect(resolve()).toBeNull();
	});
});

describe("门控 — agent 还在干活", () => {
	it("turnOwner 为 agent → agent_still_generating", () => {
		expect(resolve({ turnOwner: "agent", userTurnKind: null, state: "running" })).toBe("agent_still_generating");
	});
});

describe("门控 — park 必须单列", () => {
	// isAgentSessionCurrentlyGeneratingResponse 对 parked 恒返回 false（park 走独立轨道），
	// 而 submitTaskChatInputWhenReady 一进门就 unpark。不在这里拦，队列就会把 RVF 派发的后台等待
	// 直接 unpark 掉、推着主 agent 在子任务还没回来时往下跑。
	it("parked（sidecar 存在）→ session_parked_awaiting_dispatched_background_work", () => {
		expect(
			resolve({
				turnOwner: "agent",
				userTurnKind: null,
				state: "running",
				awaitingDispatchedBackgroundWork: { sinceMs: NOW - 5_000 },
			}),
		).toBe("session_parked_awaiting_dispatched_background_work");
	});

	it("park 判据优先于 agent_still_generating（两者同时成立时报 park）", () => {
		const reason = resolve({
			turnOwner: "agent",
			userTurnKind: null,
			state: "running",
			awaitingDispatchedBackgroundWork: { sinceMs: NOW - 5_000 },
		});
		expect(reason).not.toBe("agent_still_generating");
	});
});

describe("门控 — 模态待答四种全阻塞", () => {
	const modalUserTurnKinds: RuntimeTaskSessionUserTurnKind[] = [
		"question",
		"plan_review",
		"permission",
		"needs_input",
	];
	for (const userTurnKind of modalUserTurnKinds) {
		it(`userTurnKind=${userTurnKind} → agent_awaiting_modal_user_decision`, () => {
			expect(resolve({ userTurnKind })).toBe("agent_awaiting_modal_user_decision");
		});
	}

	// error / interrupted 不是「等用户拍板」，它们是会话已经出事了——由 liveness 那条门控处理，
	// 不该被算进模态集合（算进去只会让阻塞原因显示成一句与现场不符的话）。
	it("error / interrupted 不落入模态集合", () => {
		expect(resolve({ userTurnKind: "error", liveness: "failed" })).not.toBe("agent_awaiting_modal_user_decision");
		expect(resolve({ userTurnKind: "interrupted", liveness: "interrupted" })).not.toBe(
			"agent_awaiting_modal_user_decision",
		);
	});
});

describe("门控 — 会话不在跑", () => {
	it("运行时压根没有这个会话 → session_not_live（保持 queued，不判失败）", () => {
		expect(resolve(null)).toBe("session_not_live");
	});

	for (const liveness of ["none", "exited", "failed", "interrupted"] as const) {
		it(`liveness=${liveness} → session_not_live`, () => {
			expect(resolve({ liveness, userTurnKind: liveness === "none" ? null : "review", turnOwner: "user" })).toBe(
				"session_not_live",
			);
		});
	}
});

describe("门控 — 恢复守卫（两个枚举值都必须阻塞）", () => {
	it("restoring_agent_conversation_without_starting_new_turn → session_restoring_conversation", () => {
		expect(
			resolve({ restorationContinuationGuardState: "restoring_agent_conversation_without_starting_new_turn" }),
		).toBe("session_restoring_conversation");
	});

	// 这一条是「点开卡片就引爆整个队列」那个缺陷的回归钉子：`--continue` 恢复重放跑完之后、
	// harness 打出 Stop hook 的那一刻，守卫恰好停在这第二个值上。
	it("restored_agent_conversation_waiting_for_explicit_user_input 同样阻塞", () => {
		expect(
			resolve({ restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input" }),
		).toBe("session_restoring_conversation");
	});

	it("inactive 不阻塞", () => {
		expect(resolve({ restorationContinuationGuardState: "inactive" })).toBeNull();
	});

	// 守卫的 30 分钟兜底过期是为「别永久吞掉 harness 唤醒通知」设的；对排队投递而言放行 = 用户从没继续过对话，
	// 旧 prompt 就在恢复半小时后自动发出（面板文案却说「你继续之后才发」）。排队门控读声明态、不看兜底过期。
	it("守卫已武装超过 30 分钟兜底期限也照样阻塞", () => {
		expect(
			resolve({
				restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
				startedAt: NOW - 6 * 60 * 60 * 1000,
			}),
		).toBe("session_restoring_conversation");
	});
});

describe("门控 — PTY 单飞槽在途", () => {
	it("有在途程序化投递 → another_programmatic_delivery_in_flight", () => {
		expect(resolve({}, {}, true)).toBe("another_programmatic_delivery_in_flight");
	});
});

describe("门控 — 重启跨越后待人确认", () => {
	it("盖了 restart-crossing 章但还没确认 → awaiting_human_reconfirmation_after_runtime_restart", () => {
		expect(resolve({}, { survivedRuntimeRestartAtEpochMs: NOW - 60_000 })).toBe(
			"awaiting_human_reconfirmation_after_runtime_restart",
		);
	});

	// 用户要的是「确认，然后在**下一次** stop hook 注入」。确认那一刻 agent 往往已经闲着、停止事件是重启前留下的；
	// 这里放行 = 5 秒高亮还没播完，旧 prompt 已经发出去了。
	it("确认之后、agent 还没再停下过一次 → 继续等下一次停止", () => {
		const reconfirmedAt = NOW - 1_000;
		const confirmedEntry = {
			survivedRuntimeRestartAtEpochMs: NOW - 60_000,
			humanReconfirmedAfterRuntimeRestartAtEpochMs: reconfirmedAt,
		};
		expect(resolve({}, confirmedEntry)).toBe("awaiting_first_agent_turn_end_after_restart_reconfirmation");
		expect(
			resolve(
				{
					lastAgentConversationUserHandoffObservation: {
						observedAtMs: reconfirmedAt - 30_000,
						signalConfidence: "harness_turn_complete",
						turnSequence: 7,
					},
				},
				confirmedEntry,
			),
		).toBe("awaiting_first_agent_turn_end_after_restart_reconfirmation");
	});

	it("确认之后 agent 又停下过一次 → 放行", () => {
		const reconfirmedAt = NOW - 1_000;
		expect(
			resolve(
				{
					lastAgentConversationUserHandoffObservation: {
						observedAtMs: reconfirmedAt + 500,
						signalConfidence: "harness_turn_complete",
						turnSequence: 8,
					},
				},
				{
					survivedRuntimeRestartAtEpochMs: NOW - 60_000,
					humanReconfirmedAfterRuntimeRestartAtEpochMs: reconfirmedAt,
				},
			),
		).toBeNull();
	});

	it("确认之后 agent 在干活时，报更具体的 agent_still_generating", () => {
		expect(
			resolve(
				{ state: "running", turnOwner: "agent", userTurnKind: null, reviewReason: null },
				{ survivedRuntimeRestartAtEpochMs: NOW - 60_000, humanReconfirmedAfterRuntimeRestartAtEpochMs: NOW },
			),
		).toBe("agent_still_generating");
	});

	// 排最前不是随意的：重启后此刻 agent 必然不在生成（会话刚被水合成 idle），其余门控都不会命中；
	// 而它是唯一一条不会自行解除的阻塞，被别的原因盖住就等于永远显示不出来、用户无从下手。
	it("与其他阻塞同时成立时排最前（会话不在跑也照样报待确认）", () => {
		expect(resolve(null, { survivedRuntimeRestartAtEpochMs: NOW - 60_000 })).toBe(
			"awaiting_human_reconfirmation_after_runtime_restart",
		);
	});
});

describe("门控 — 托管者", () => {
	function resolveAsInstance(
		thisRuntimeProcessInstanceId: string | null,
		custodianRuntimeProcessInstanceId: string | null | undefined,
	) {
		return resolveQueuedPromptDispatchBlockReason({
			headEntry: makeEntry({ custodianRuntimeProcessInstanceId }),
			sessionSummary: makeSummary(),
			hasPendingProgrammaticTaskChatInputDelivery: false,
			nowEpochMs: NOW,
			thisRuntimeProcessInstanceId,
		});
	}

	// 同机多实例共享 workspaces 根：两个实例各自在自己的会话边沿上认领同一条队列，就会发两遍。
	it("由另一个（此刻活着的）实例托管 → 本实例不发", () => {
		expect(resolveAsInstance("instance-me", "instance-other")).toBe(
			"queued_under_another_live_kanban_runtime_instance",
		);
	});

	it("由本实例托管 → 放行", () => {
		expect(resolveAsInstance("instance-me", "instance-me")).toBeNull();
	});

	it("旧条目没有托管者 / 调用方不给进程身份 → 不启用这道门", () => {
		expect(resolveAsInstance("instance-me", null)).toBeNull();
		expect(resolveAsInstance("instance-me", undefined)).toBeNull();
		expect(resolveAsInstance(null, "instance-other")).toBeNull();
	});
});

describe("isQueuedTaskPromptDeliveryAwaitingDispatch", () => {
	it("queued 且未过期 → true", () => {
		expect(isQueuedTaskPromptDeliveryAwaitingDispatch(makeEntry(), NOW)).toBe(true);
	});

	// 过期由读侧就地算而不是等定时器改状态：那样就不存在「定时器还没跑到、于是一条早该过期的条目
	// 被发了出去」这种窗口。
	it("已过期 → false（即便状态字段仍是 queued）", () => {
		expect(isQueuedTaskPromptDeliveryAwaitingDispatch(makeEntry({ expiresAt: NOW - 1 }), NOW)).toBe(false);
	});

	for (const deliveryState of [
		"claimed_for_dispatch",
		"handed_to_transport",
		"settled_delivered",
		"cancelled",
	] as const) {
		it(`deliveryState=${deliveryState} → false`, () => {
			expect(isQueuedTaskPromptDeliveryAwaitingDispatch(makeEntry({ deliveryState }), NOW)).toBe(false);
		});
	}
});

describe("边沿去重键", () => {
	it("由 incarnation + turnSequence 构成", () => {
		expect(buildAgentResponseGenerationStopEdgeDedupeKey(makeSummary())).toBe("incarnation-1:7");
	});

	it("turnSequence 缺失时按 0 计", () => {
		expect(
			buildAgentResponseGenerationStopEdgeDedupeKey(makeSummary({ agentResponseGenerationTurnSequence: undefined })),
		).toBe("incarnation-1:0");
	});

	// 编一个键出来会让「不同活体」被去重成同一条边沿。宁可跳过这一帧。
	it("没有 incarnation 时返回 null 而不是编一个键", () => {
		expect(
			buildAgentResponseGenerationStopEdgeDedupeKey(makeSummary({ runtimeSessionIncarnationId: null })),
		).toBeNull();
		expect(buildAgentResponseGenerationStopEdgeDedupeKey(null)).toBeNull();
	});
});

describe("停止事件身份（出队边沿）", () => {
	it("同一真实交棒在恢复新进程后身份不变，待命新锚点不能制造出队边沿", () => {
		const handoff = { observedAtMs: NOW - 500, signalConfidence: "harness_turn_complete" as const, turnSequence: 7 };
		const first = makeSummary({ lastAgentConversationUserHandoffObservation: handoff });
		const restored = makeSummary({
			lastAgentConversationUserHandoffObservation: handoff,
			runtimeSessionIncarnationId: "new-incarnation",
			currentAgentProcessUserTurnIdleRetentionStarted: {
				stoppedAt: NOW,
				signalConfidence: "session_ready_never_prompted",
				turnSequence: 7,
			},
		});
		expect(buildAgentResponseGenerationStopEventIdentity(first)).toBe(`7:${NOW - 500}`);
		expect(buildAgentResponseGenerationStopEventIdentity(restored)).toBe(
			buildAgentResponseGenerationStopEventIdentity(first),
		);
	});

	it("确认后恢复出的进程待命和旧停止值不算新的真实交棒", () => {
		expect(
			resolve(
				{
					agentResponseGenerationStopped: {
						stoppedAt: NOW,
						signalConfidence: "harness_turn_complete",
						turnSequence: 7,
					},
					currentAgentProcessUserTurnIdleRetentionStarted: {
						stoppedAt: NOW,
						signalConfidence: "structured_user_turn",
						turnSequence: 7,
					},
				},
				{
					survivedRuntimeRestartAtEpochMs: NOW - 60_000,
					humanReconfirmedAfterRuntimeRestartAtEpochMs: NOW - 1_000,
				},
			),
		).toBe("awaiting_first_agent_turn_end_after_restart_reconfirmation");
	});
	const stopped = { observedAtMs: NOW - 500, signalConfidence: "harness_turn_complete" as const, turnSequence: 7 };
	it("历史交棒仍在摘要中时，Agent 回合、park 和无回合状态均不触发出队", () => {
		for (const override of [
			{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			{ awaitingDispatchedBackgroundWork: { sinceMs: NOW } },
			{ turnOwner: null, liveness: "none", userTurnKind: null },
		] as const)
			expect(
				buildAgentResponseGenerationStopEventIdentity(
					makeSummary({ lastAgentConversationUserHandoffObservation: stopped, ...override }),
				),
			).toBeNull();
	});

	it("没有停止事件（agent 回合中 / park / idle）时返回 null——此刻不构成出队时机", () => {
		expect(
			buildAgentResponseGenerationStopEventIdentity(
				makeSummary({ lastAgentConversationUserHandoffObservation: null }),
			),
		).toBeNull();
		expect(buildAgentResponseGenerationStopEventIdentity(makeSummary())).toBeNull();
		expect(buildAgentResponseGenerationStopEventIdentity(null)).toBeNull();
	});

	// 本条是为什么不能拿「轮次键」当边沿：序号在回合**开始**时递增，停止那一刻序号不变。
	// 只有停止事件对象本身的变化才是停止边沿。
	it("同一轮次键下，停止事件换了（新的 observedAtMs）就是新边沿", () => {
		const first = makeSummary({ lastAgentConversationUserHandoffObservation: stopped });
		const second = makeSummary({ lastAgentConversationUserHandoffObservation: { ...stopped, observedAtMs: NOW } });
		expect(buildAgentResponseGenerationStopEdgeDedupeKey(first)).toBe(
			buildAgentResponseGenerationStopEdgeDedupeKey(second),
		);
		expect(buildAgentResponseGenerationStopEventIdentity(first)).not.toBe(
			buildAgentResponseGenerationStopEventIdentity(second),
		);
	});

	it("换活体不制造新的历史交棒边沿", () => {
		const first = makeSummary({ lastAgentConversationUserHandoffObservation: stopped });
		const second = makeSummary({
			lastAgentConversationUserHandoffObservation: stopped,
			runtimeSessionIncarnationId: "incarnation-2",
		});
		expect(buildAgentResponseGenerationStopEventIdentity(first)).toBe(
			buildAgentResponseGenerationStopEventIdentity(second),
		);
	});

	// agent 回合期间 summary 以 50ms 攒批刷新，同一次停止之后的每一条 metadata 写都不该再触发一次。
	it("同一次停止之后的后续写（事件被冻结）身份不变", () => {
		expect(
			buildAgentResponseGenerationStopEventIdentity(
				makeSummary({ lastAgentConversationUserHandoffObservation: stopped }),
			),
		).toBe(
			buildAgentResponseGenerationStopEventIdentity(
				makeSummary({
					lastAgentConversationUserHandoffObservation: stopped,
					updatedAt: NOW + 5_000,
					lastOutputAt: NOW + 4_000,
				}),
			),
		);
	});
});

describe("认领陈旧复核（双判据）", () => {
	const claimed = makeEntry({
		deliveryState: "claimed_for_dispatch",
		claimedForSessionIncarnationId: "incarnation-1",
		claimedAtTurnSequence: 7,
	});

	it("两个判据都对 → 仍然当前", () => {
		expect(isQueuedTaskPromptDeliveryClaimStillCurrentForSession(claimed, makeSummary())).toBe(true);
	});

	it("换了活体 → 陈旧", () => {
		expect(
			isQueuedTaskPromptDeliveryClaimStillCurrentForSession(
				claimed,
				makeSummary({ runtimeSessionIncarnationId: "incarnation-2" }),
			),
		).toBe(false);
	});

	// 同一活体内用户又发了一句、agent 已经跑过下一轮：这次认领说的那一轮已经过去了。
	it("同活体但回合序号前进了 → 陈旧", () => {
		expect(
			isQueuedTaskPromptDeliveryClaimStillCurrentForSession(
				claimed,
				makeSummary({ agentResponseGenerationTurnSequence: 8 }),
			),
		).toBe(false);
	});

	it("会话没了 / 条目根本没被认领过 → 陈旧", () => {
		expect(isQueuedTaskPromptDeliveryClaimStillCurrentForSession(claimed, null)).toBe(false);
		expect(isQueuedTaskPromptDeliveryClaimStillCurrentForSession(makeEntry(), makeSummary())).toBe(false);
	});
});

describe("退役门禁的持久身份兜底", () => {
	it.each([null, undefined])("摘要为 %s 时持久 Cline 身份明确阻塞", (sessionSummary) => {
		expect(
			resolveQueuedPromptDispatchBlockReason({
				headEntry: makeEntry(),
				sessionSummary,
				persistedAgentId: "cline",
				hasPendingProgrammaticTaskChatInputDelivery: false,
				nowEpochMs: NOW,
			}),
		).toBe("agent_retired");
	});
	it("实际摘要身份优先于卡片的 Cline 选择", () => {
		expect(
			resolveQueuedPromptDispatchBlockReason({
				headEntry: makeEntry(),
				sessionSummary: makeSummary({ agentId: "codex" }),
				persistedAgentId: "cline",
				hasPendingProgrammaticTaskChatInputDelivery: false,
				nowEpochMs: NOW,
			}),
		).toBeNull();
	});
});

// ── 被看板空闲回收的会话：程序化队首唤醒与恢复后放行（2026-12-01 e4ed7）──────────────────────────
const PROGRAMMATIC_LINK: NonNullable<QueuedTaskPromptDeliveryEntry["programmaticInjectionLedgerReceiptLink"]> = {
	injectionLedgerIdempotencyKey: "m2-handoff",
	injectionSource: "m2-d099a-wsb-handoff",
	settledTerminalDeliveryReceipt: null,
};

const CLEAN_RECLAMATION_OUTCOME: NonNullable<RuntimeTaskSessionSummary["agentSessionRuntimeReclamationOutcome"]> = {
	runtimeSessionIncarnationId: "incarnation-1",
	sessionTransport: "pty_terminal",
	reclamationTrigger: "response_generation_grace_period_expired",
	attemptedAt: NOW - 60_000,
	completedAt: NOW - 59_000,
	rootProcessExitConfirmed: true,
	descendantProcessesExitConfirmed: true,
	survivingDescendantPids: [],
	usedForcefulEscalation: false,
	releasedResources: ["pty"],
	failureReason: null,
	nextRetryAt: null,
};

function makeCleanlyReclaimedSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return makeSummary({
		pid: null,
		liveness: "exited",
		turnOwner: "user",
		userTurnKind: "review",
		agentSessionRuntimeReclamationOutcome: CLEAN_RECLAMATION_OUTCOME,
		...overrides,
	});
}

describe("门控 5 — 程序化队首在恢复后放行", () => {
	it("restored_…_waiting 态下程序化队首放行：被接受即视为对话已继续", () => {
		expect(
			resolve(
				{ restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input" },
				{ programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK },
			),
		).toBeNull();
	});

	it("restoring_… 态（恢复尚未完成）程序化队首仍挡", () => {
		expect(
			resolve(
				{ restorationContinuationGuardState: "restoring_agent_conversation_without_starting_new_turn" },
				{ programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK },
			),
		).toBe("session_restoring_conversation");
	});

	it("人排的条目在 restored_…_waiting 态仍要求真人先继续", () => {
		expect(
			resolve({ restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input" }),
		).toBe("session_restoring_conversation");
	});

	it("程序化队首遇到模态待答仍让位", () => {
		expect(
			resolve(
				{
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
					userTurnKind: "question",
				},
				{ programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK },
			),
		).toBe("agent_awaiting_modal_user_decision");
	});
});

describe("门控 4 — 回收会话唤醒", () => {
	const resolveFor = (summary: RuntimeTaskSessionSummary, entry: QueuedTaskPromptDeliveryEntry) =>
		resolveQueuedPromptDispatchBlockReason({
			headEntry: entry,
			sessionSummary: summary,
			hasPendingProgrammaticTaskChatInputDelivery: false,
			nowEpochMs: NOW,
		});

	it("干净回收的会话 + 程序化队首 → 该唤醒", () => {
		const summary = makeCleanlyReclaimedSummary();
		const headEntry = makeEntry({ programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK });
		const dispatchBlockReason = resolveFor(summary, headEntry);
		expect(dispatchBlockReason).toBe("session_not_live");
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry,
				sessionSummary: summary,
				dispatchBlockReason,
			}),
		).toBe(true);
	});

	it("人排的队首不唤醒", () => {
		const summary = makeCleanlyReclaimedSummary();
		const headEntry = makeEntry();
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry,
				sessionSummary: summary,
				dispatchBlockReason: resolveFor(summary, headEntry),
			}),
		).toBe(false);
	});

	it.each([
		["崩溃退出（无回收记录）", { agentSessionRuntimeReclamationOutcome: null }],
		[
			"park 兜底到期回收",
			{
				agentSessionRuntimeReclamationOutcome: {
					...CLEAN_RECLAMATION_OUTCOME,
					reclamationTrigger: "park_abandoned" as const,
				},
			},
		],
		[
			"回收失败",
			{
				agentSessionRuntimeReclamationOutcome: {
					...CLEAN_RECLAMATION_OUTCOME,
					failureReason: "kill failed",
				},
			},
		],
		[
			"仍有存活后代",
			{
				agentSessionRuntimeReclamationOutcome: {
					...CLEAN_RECLAMATION_OUTCOME,
					survivingDescendantPids: [123],
				},
			},
		],
		[
			"回收记录属于上一个活体",
			{
				agentSessionRuntimeReclamationOutcome: {
					...CLEAN_RECLAMATION_OUTCOME,
					runtimeSessionIncarnationId: "incarnation-0",
				},
			},
		],
		["停在 question", { userTurnKind: "question" as const }],
		["停在 plan_review", { userTurnKind: "plan_review" as const }],
		["停在 permission", { userTurnKind: "permission" as const }],
		["停在 needs_input（与门控 3 口径一致）", { userTurnKind: "needs_input" as const }],
	])("%s 不唤醒", (_label, overrides) => {
		const summary = makeCleanlyReclaimedSummary(overrides as Partial<RuntimeTaskSessionSummary>);
		const headEntry = makeEntry({ programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK });
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry,
				sessionSummary: summary,
				dispatchBlockReason: resolveFor(summary, headEntry),
			}),
		).toBe(false);
	});

	it("绑定独立原生回合的条目不唤醒：唤醒必然换出新活体，投递门随即判它失败", () => {
		const summary = makeCleanlyReclaimedSummary();
		const headEntry = makeEntry({
			programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK,
			requiredNativeIndependentUserTurnSessionId: "native-session",
			requiredNativeIndependentUserTurnSessionIncarnationId: "incarnation-1",
		});
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry,
				sessionSummary: summary,
				dispatchBlockReason: "session_not_live",
			}),
		).toBe(false);
	});

	it("同一个被回收的活体只唤醒一次；进行中显示 waking，失败后回到 session_not_live", () => {
		const summary = makeCleanlyReclaimedSummary();
		const inFlight = makeEntry({
			programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK,
			reclaimedAgentSessionWakeAttempts: [
				{ reclaimedRuntimeSessionIncarnationId: "incarnation-1", attemptedAt: NOW - 10, outcome: null },
			],
		});
		expect(resolveFor(summary, inFlight)).toBe("waking_inactivity_reclaimed_agent_session");
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry: inFlight,
				sessionSummary: summary,
				dispatchBlockReason: "session_not_live",
			}),
		).toBe(false);
		const failed = makeEntry({
			programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK,
			reclaimedAgentSessionWakeAttempts: [
				{ reclaimedRuntimeSessionIncarnationId: "incarnation-1", attemptedAt: NOW - 10, outcome: "failed" },
			],
		});
		expect(resolveFor(summary, failed)).toBe("session_not_live");
	});

	it("每条至多唤醒两次：防止「唤醒 → 投不出 → 再被回收 → 再唤醒」循环", () => {
		const summary = makeCleanlyReclaimedSummary({
			runtimeSessionIncarnationId: "incarnation-3",
			agentSessionRuntimeReclamationOutcome: {
				...CLEAN_RECLAMATION_OUTCOME,
				runtimeSessionIncarnationId: "incarnation-3",
			},
		});
		const headEntry = makeEntry({
			programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK,
			reclaimedAgentSessionWakeAttempts: Array.from(
				{ length: MAXIMUM_RECLAIMED_AGENT_SESSION_WAKE_ATTEMPTS_PER_QUEUED_PROGRAMMATIC_ENTRY },
				(_unused, index) => ({
					reclaimedRuntimeSessionIncarnationId: `incarnation-${index + 1}`,
					attemptedAt: NOW - 1_000 + index,
					outcome: "woken" as const,
				}),
			),
		});
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry,
				sessionSummary: summary,
				dispatchBlockReason: resolveFor(summary, headEntry),
			}),
		).toBe(false);
	});
});

describe("门控 4 — 跨实例认领导入、本机尚未首次启动的主会话（731ea）", () => {
	// 认领导入的摘要：有 agent 与原生身份，没有本机进程、启动时间与运行代际。
	const makeClaimImportedSummary = (overrides: Partial<RuntimeTaskSessionSummary> = {}) =>
		makeSummary({
			state: "idle",
			pid: null,
			startedAt: null,
			turnOwner: null,
			liveness: "none",
			userTurnKind: null,
			runtimeSessionIncarnationId: null,
			agentResponseGenerationTurnSequence: undefined,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: "imported-native",
				transcriptPath: "/isolated/imported-native.jsonl",
				observedAt: NOW - 100_000,
			},
			...overrides,
		});
	const programmaticHead = (overrides: Partial<QueuedTaskPromptDeliveryEntry> = {}) =>
		makeEntry({ programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK, ...overrides });

	it("调用方按卡上认领记录声明后该唤醒；没有声明（缺卡证）则不唤醒", () => {
		const summary = makeClaimImportedSummary();
		const headEntry = programmaticHead();
		const dispatchBlockReason = resolveQueuedPromptDispatchBlockReason({
			headEntry,
			sessionSummary: summary,
			hasPendingProgrammaticTaskChatInputDelivery: false,
			nowEpochMs: NOW,
		});
		expect(dispatchBlockReason).toBe("session_not_live");
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry,
				sessionSummary: summary,
				dispatchBlockReason,
				peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch: true,
			}),
		).toBe(true);
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry,
				sessionSummary: summary,
				dispatchBlockReason,
			}),
		).toBe(false);
	});

	it("唤醒尝试以导入的原生身份去重：同一会话只试一次，进行中显示 waking", () => {
		const summary = makeClaimImportedSummary();
		const key = resolveReclaimedAgentSessionWakeAttemptKey(summary, true);
		expect(key).toBe("peer-instance-claim-imported-native-session:imported-native");
		expect(resolveReclaimedAgentSessionWakeAttemptKey(summary, false)).toBeNull();
		expect(resolveReclaimedAgentSessionWakeAttemptKey(makeCleanlyReclaimedSummary(), true)).toBe("incarnation-1");
		const inFlight = programmaticHead({
			reclaimedAgentSessionWakeAttempts: [
				{ reclaimedRuntimeSessionIncarnationId: key ?? "", attemptedAt: NOW - 10, outcome: null },
			],
		});
		expect(
			resolveQueuedPromptDispatchBlockReason({
				headEntry: inFlight,
				sessionSummary: summary,
				hasPendingProgrammaticTaskChatInputDelivery: false,
				nowEpochMs: NOW,
			}),
		).toBe("waking_inactivity_reclaimed_agent_session");
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry: inFlight,
				sessionSummary: summary,
				dispatchBlockReason: "session_not_live",
				peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch: true,
			}),
		).toBe(false);
	});

	it("停在模态待答时同样不唤醒", () => {
		const summary = makeClaimImportedSummary({ turnOwner: "user", userTurnKind: "needs_input" });
		expect(
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry: programmaticHead(),
				sessionSummary: summary,
				dispatchBlockReason: "session_not_live",
				peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch: true,
			}),
		).toBe(false);
	});
});

describe("门控 3.5 — 上一轮触限、登录或账单错误期间暂扣", () => {
	const failedTurn = (
		failureType: string,
		overrides: Partial<NonNullable<RuntimeTaskSessionSummary["agentTurnFailureReportedByHarness"]>> = {},
	): Partial<RuntimeTaskSessionSummary> => ({
		userTurnKind: "error",
		agentTurnFailureReportedByHarness: {
			failureType,
			observedAtMs: NOW - 60_000,
			runtimeSessionIncarnationId: "incarnation-1",
			turnSequence: 7,
			...overrides,
		},
	});

	it.each(["rate_limit", "authentication_failed", "billing_error"])("%s → 不发", (failureType) => {
		expect(resolve(failedTurn(failureType))).toBe("agent_still_generating");
	});

	it("5xx 与断网照常放行：再发一次就可能成功", () => {
		expect(resolve(failedTurn("server_error"))).toBeNull();
	});

	it("四种放行条件任一满足即放行", () => {
		// 会话恢复：新的一轮开始时记录已清除，这一轮正常结束后停在 review。
		expect(resolve({ userTurnKind: "review", agentTurnFailureReportedByHarness: null })).toBeNull();
		// 到了恢复时刻（含余量）。
		expect(resolve(failedTurn("rate_limit"), {}, false, NOW - 10 * 60_000)).toBeNull();
		// 超时。
		expect(
			resolve(failedTurn("rate_limit", { observedAtMs: NOW - USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS })),
		).toBeNull();
		// 用户手动放行。
		expect(
			resolve(failedTurn("rate_limit"), { agentTurnFailureHoldReleasedByUserAtEpochMs: NOW - 1_000 }),
		).toBeNull();
	});

	it("会话已不在跑：程序化队首仍暂扣，不为注定失败的投递唤醒它；人排的如实说会话不在跑", () => {
		const reclaimed = { ...failedTurn("authentication_failed"), liveness: "exited" as const, pid: null };
		expect(resolve(reclaimed, { programmaticInjectionLedgerReceiptLink: PROGRAMMATIC_LINK })).toBe(
			"agent_still_generating",
		);
		expect(resolve(reclaimed)).toBe("session_not_live");
	});

	it("手动放行同时越过「重启确认后再等一次停止」，但越不过恢复守卫", () => {
		const reconfirmed = {
			survivedRuntimeRestartAtEpochMs: NOW - 9_000,
			humanReconfirmedAfterRuntimeRestartAtEpochMs: NOW - 8_000,
		};
		const released = { ...reconfirmed, agentTurnFailureHoldReleasedByUserAtEpochMs: NOW - 1_000 };
		expect(resolve(failedTurn("rate_limit"), released)).toBeNull();
		// 放行早于重启确认：那次放行说的是重启之前的事，照旧等下一次停止。
		expect(
			resolve(failedTurn("server_error"), {
				...reconfirmed,
				agentTurnFailureHoldReleasedByUserAtEpochMs: NOW - 8_500,
			}),
		).toBe("awaiting_first_agent_turn_end_after_restart_reconfirmation");
		expect(
			resolve(
				{
					...failedTurn("rate_limit"),
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
				},
				released,
			),
		).toBe("session_restoring_conversation");
	});
});
