// 用自造数据重演几件真实发生过的事（只取其形状，卡号与内容都是编的），确认每件都有规则报出来；
// 同时放进评审指出的反例，确认规则不在正常情况上报警。

import { describe, expect, it } from "vitest";
import { TERMINAL_INPUT_BOX_FAILURE_NOTES } from "../../../src/core/terminal-input-box-contention";
import type { MonitoringObservation } from "../../../src/dispatched-work-monitoring/observation";
import {
	doesObservedModelSatisfyRequestedModel,
	MONITORING_RULES,
	type RuleFinding,
} from "../../../src/dispatched-work-monitoring/rules";
import {
	buildDelivery,
	buildExecution,
	buildObservation,
	buildSession,
	buildTask,
	HOUR,
	MINUTE,
	NOW,
	ORCHESTRATOR,
	WORKSPACE,
} from "./monitoring-test-fixtures";

function evaluate(observation: MonitoringObservation, ruleId: string): RuleFinding[] {
	const rule = MONITORING_RULES.find((candidate) => candidate.id === ruleId);
	if (!rule) {
		throw new Error(`没有这条规则：${ruleId}`);
	}
	return rule.evaluate(observation);
}

function evaluateAll(observation: MonitoringObservation): RuleFinding[] {
	return MONITORING_RULES.flatMap((rule) => rule.evaluate(observation));
}

describe("每条规则都标明来自哪次事故，且用代号", () => {
	it("事故代号不含真实卡号", () => {
		for (const rule of MONITORING_RULES) {
			expect(rule.originIncidentCode).toMatch(/^[a-z]+(-[a-z]+)+$/u);
			expect(rule.summary.length).toBeGreaterThan(10);
		}
		expect(new Set(MONITORING_RULES.map((rule) => rule.id)).size).toBe(MONITORING_RULES.length);
	});
});

describe("启动卡住：首轮输入没被接受", () => {
	const stuckLaunch = buildSession({
		turnOwner: "agent",
		userTurnKind: null,
		startedAt: NOW - 6 * MINUTE,
		summaryUpdatedAt: NOW - 6 * MINUTE,
		lastEffectiveActivityAt: null,
		lastHandoffAt: null,
		acceptance: null,
		startupPrompt: { state: "awaiting_acceptance", registeredAt: NOW - 6 * MINUTE },
		progressEntries: [],
	});

	it("会话起来了、登记过的首轮输入六分钟没有接受回执：报", () => {
		const findings = evaluate(
			buildObservation({ tasks: [buildTask({ session: stuckLaunch })] }),
			"first_input_not_accepted",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			confidence: "likely",
			earliestSignAt: NOW - 6 * MINUTE,
			facts: { variant: "startup_prompt_not_accepted" },
		});
	});

	it("刚起来不到三分钟：不报", () => {
		const session = {
			...stuckLaunch,
			startupPrompt: { state: "awaiting_acceptance" as const, registeredAt: NOW - 2 * MINUTE },
		};
		expect(evaluate(buildObservation({ tasks: [buildTask({ session })] }), "first_input_not_accepted")).toEqual([]);
	});

	it("续接起来等人说话的会话没有首轮输入，也没有新活动：不报", () => {
		// 续接起来的会话一起来就是等用户，不是轮到 agent。
		const resumedWithoutHistoryTimestamps = {
			...stuckLaunch,
			turnOwner: "user" as const,
			startedAt: NOW - 3 * HOUR,
			startupPrompt: null,
		};
		const resumedWithHistory = buildSession({ startedAt: NOW - 3 * HOUR, acceptance: null, startupPrompt: null });
		const observation = buildObservation({
			tasks: [
				buildTask({ taskId: "card1", session: resumedWithoutHistoryTimestamps }),
				buildTask({ taskId: "card2", session: resumedWithHistory }),
			],
		});
		expect(evaluate(observation, "first_input_not_accepted")).toEqual([]);
	});

	it("已经干过活的会话，后来某条消息迟迟没确认：不说成启动失败", () => {
		const session = buildSession({
			acceptance: { state: "pending", pendingSinceAt: NOW - 10 * MINUTE, belongsToCurrentIncarnation: true },
		});
		expect(evaluate(buildObservation({ tasks: [buildTask({ session })] }), "first_input_not_accepted")).toEqual([]);
	});
});

describe("跑成了别的模型", () => {
	const ranOnOtherModel = buildSession({ observedModel: { state: "observed", modelId: "vendor-large-9-1" } });
	const registration = {
		creatorWorkspaceId: ORCHESTRATOR.workspaceId,
		creatorTaskId: ORCHESTRATOR.taskId,
		creatorTaskCreatedAt: ORCHESTRATOR.taskCreatedAt,
		expectedModelByAgentId: { claude: "vendor-flagship-9-2" },
		expectedAgentIds: [],
	};

	it("由任务创建、建卡没指定模型、实际模型与创建方登记的约定不同：确定地报，并指明等创建方", () => {
		const findings = evaluate(
			buildObservation({ tasks: [buildTask({ session: ranOnOtherModel })], expectedModels: [registration] }),
			"model_or_effort_mismatch",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			confidence: "certain",
			waitingOn: { party: "task_agent", taskId: "orch1" },
			facts: {
				variant: "creator_expectation_mismatch",
				expectedModel: "vendor-flagship-9-2",
				observedModel: "vendor-large-9-1",
			},
		});
	});

	it("创建方没登记约定：同一个创建方名下的多张卡只出一条低把握的告知", () => {
		const findings = evaluate(
			buildObservation({
				tasks: [
					buildTask({ taskId: "card1", session: ranOnOtherModel }),
					buildTask({ taskId: "card2", session: ranOnOtherModel }),
				],
			}),
			"model_or_effort_mismatch",
		);
		expect(new Set(findings.map((finding) => finding.mergeKey)).size).toBe(1);
		expect(findings[0]).toMatchObject({ confidence: "unsure", reportOnlyOncePerMergeKey: true });
	});

	it("用户亲手建的卡、创建方未知的卡：不报", () => {
		const observation = buildObservation({
			tasks: [
				buildTask({ taskId: "card1", creator: { kind: "user" }, session: ranOnOtherModel }),
				buildTask({ taskId: "card2", creator: { kind: "unknown" }, session: ranOnOtherModel }),
			],
			expectedModels: [registration],
		});
		expect(evaluate(observation, "model_or_effort_mismatch")).toEqual([]);
	});

	it("建卡显式指定了模型：与约定无关，只和指定值比；没有建卡记录时把握降一档", () => {
		const recorded = buildTask({ requestedModel: "vendor-flagship-9-2", session: ranOnOtherModel });
		const fromCardValue = buildTask({
			taskId: "card2",
			requestedModel: "vendor-flagship-9-2",
			requestedModelSource: "card_current_value",
			session: ranOnOtherModel,
		});
		const findings = evaluate(buildObservation({ tasks: [recorded, fromCardValue] }), "model_or_effort_mismatch");
		expect(findings.map((finding) => finding.confidence)).toEqual(["certain", "likely"]);
		expect(findings[0]?.facts.variant).toBe("explicit_request_mismatch");
	});

	it("实际模型读不到时不报（未知不当成不一致，也不当成一致）", () => {
		const session = buildSession({
			observedModel: { state: "unknown", reason: "这种 agent 的转录里读不出实际模型" },
		});
		expect(
			evaluate(
				buildObservation({ tasks: [buildTask({ session })], expectedModels: [registration] }),
				"model_or_effort_mismatch",
			),
		).toEqual([]);
	});

	it("别名、带参数后缀的模型标识算一致", () => {
		expect(doesObservedModelSatisfyRequestedModel("vendor-flagship-9-2[1m]", "vendor-flagship-9-2")).toBe(true);
		expect(doesObservedModelSatisfyRequestedModel("flagship", "vendor-flagship-9-2")).toBe(true);
		expect(doesObservedModelSatisfyRequestedModel("vendor-flagship-9-2", "vendor-flagship-9-2-20310101")).toBe(true);
		expect(doesObservedModelSatisfyRequestedModel("vendor-flagship-9-2", "vendor-large-9-1")).toBe(false);
	});
});

describe("消息没送到", () => {
	const neverIdle = (index: number) =>
		buildDelivery({
			idempotencyKey: `orch1-review-${index}`,
			contentDigest: `digest-${index}`,
			status: "delivery_failed",
			failureReason: "agent_never_became_idle_before_queued_delivery_deadline",
			createdAt: NOW - (6 - index) * HOUR,
			statusUpdatedAt: NOW - (5 - index) * HOUR,
		});

	it("同一来源连发五次都没到：并成一条，写明次数，发现时刻取第一次失败", () => {
		const findings = evaluate(
			buildObservation({ tasks: [buildTask()], deliveries: [1, 2, 3, 4, 5].map(neverIdle) }),
			"message_not_delivered",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			confidence: "certain",
			category: "inform",
			earliestSignAt: NOW - 4 * HOUR,
			facts: { variant: "proven_not_written", unresolvedFailureCount: 5 },
		});
	});

	it("回执是失败、其实可能已经到了：只说没有确认，建议先读对方会话，不建议重发", () => {
		const unconfirmed = [
			buildDelivery({
				idempotencyKey: "k1",
				status: "delivery_failed",
				failureReason: "submit_confirmation_budget_exhausted",
				possiblyDelivered: true,
				statusUpdatedAt: NOW - 20 * MINUTE,
			}),
			buildDelivery({
				idempotencyKey: "k2",
				contentDigest: "digest-b",
				status: "delivery_failed",
				failureReason: "codex_native_prompt_delivery_unconfirmed",
				statusUpdatedAt: NOW - 10 * MINUTE,
			}),
		];
		const findings = evaluate(
			buildObservation({ tasks: [buildTask()], deliveries: unconfirmed }),
			"message_not_delivered",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ confidence: "unsure", facts: { variant: "delivery_unconfirmed" } });
		expect(findings[0]?.suggestedNextStep).toContain("不要直接重发");
	});

	it("同一条消息换 key 重发后到了：算解决；同一来源后来到的是别的消息：先发的那条仍然没到", () => {
		const failedReview = neverIdle(1);
		const sameMessageRetried = buildDelivery({
			idempotencyKey: "orch1-review-retry",
			contentDigest: "digest-1",
			createdAt: NOW - HOUR,
		});
		const unrelatedLaterMessage = buildDelivery({
			idempotencyKey: "orch1-ping",
			contentDigest: "digest-ping",
			createdAt: NOW - HOUR,
		});
		expect(
			evaluate(
				buildObservation({ tasks: [buildTask()], deliveries: [failedReview, sameMessageRetried] }),
				"message_not_delivered",
			),
		).toEqual([]);
		const stillOpen = evaluate(
			buildObservation({ tasks: [buildTask()], deliveries: [failedReview, unrelatedLaterMessage] }),
			"message_not_delivered",
		);
		expect(stillOpen).toHaveLength(1);
		expect(stillOpen[0]?.facts).toMatchObject({ unresolvedFailureCount: 1, otherMessagesDeliveredSinceCount: 1 });
	});

	it("发送方自己取消的不算没送到；被后来的投递取代的不是发送方的决定，按「不知道到没到」报", () => {
		const cancelled = buildDelivery({
			idempotencyKey: "k1",
			status: "delivery_failed",
			failureReason: "cancelled_before_delivery",
		});
		const superseded = buildDelivery({
			idempotencyKey: "k2",
			status: "delivery_failed",
			failureReason: "superseded_by_later_delivery",
			possiblyDelivered: true,
		});
		expect(
			evaluate(buildObservation({ tasks: [buildTask()], deliveries: [cancelled] }), "message_not_delivered"),
		).toEqual([]);
		const findings = evaluate(
			buildObservation({ tasks: [buildTask()], deliveries: [cancelled, superseded] }),
			"message_not_delivered",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			confidence: "unsure",
			occurrenceKey: "k2",
			facts: { variant: "delivery_unconfirmed", unresolvedFailureCount: 1 },
		});
	});

	it.each([null, TERMINAL_INPUT_BOX_FAILURE_NOTES.unverified, TERMINAL_INPUT_BOX_FAILURE_NOTES.unreadable])(
		"存疑占用不归因于用户草稿（%s）",
		(failureDetail) => {
			const blocked = buildDelivery({
				status: "delivery_failed",
				failureReason: "terminal_input_box_contended_but_unstashable",
				failureDetail,
				inputBoxBlocker: "unverified",
			});
			const [finding] = evaluate(
				buildObservation({ tasks: [buildTask()], deliveries: [blocked] }),
				"message_not_delivered",
			);
			expect(finding?.waitingOn).toBeNull();
			expect(finding?.headline).toContain(failureDetail ?? "无法安全写入");
			expect(finding?.suggestedNextStep).not.toContain("清掉");
		},
	);

	it("输入框里有没发出的字把消息挡住：报成等用户处理，不升成要决定，也不建议覆盖", () => {
		const blocked = buildDelivery({
			status: "delivery_failed",
			failureReason: "terminal_input_box_contended_but_unstashable",
			inputBoxBlocker: "draft",
			statusUpdatedAt: NOW - 2 * HOUR,
		});
		const findings = evaluate(
			buildObservation({ tasks: [buildTask()], deliveries: [blocked] }),
			"message_not_delivered",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			category: "inform",
			decision: null,
			waitingOn: { party: "user" },
			facts: { variant: "blocked_by_unsent_draft" },
		});
		expect(findings[0]?.suggestedNextStep).toContain("不会覆盖");
	});

	it("消息排队等对方空闲，而对方看起来早就空着或已经不在：报；对方正忙着且有活动：不报", () => {
		const queued = buildDelivery({
			status: "waiting_for_agent_idle",
			createdAt: NOW - 20 * MINUTE,
			statusUpdatedAt: NOW - 20 * MINUTE,
		});
		const idleTarget = buildTask({ session: buildSession({ lastHandoffAt: NOW - 25 * MINUTE }) });
		const goneTarget = buildTask({
			session: buildSession({ liveness: "exited", summaryUpdatedAt: NOW - 25 * MINUTE }),
		});
		const busyTarget = buildTask({
			session: buildSession({ turnOwner: "agent", userTurnKind: null, lastEffectiveActivityAt: NOW - MINUTE }),
		});
		expect(
			evaluate(buildObservation({ tasks: [idleTarget], deliveries: [queued] }), "message_not_delivered")[0],
		).toMatchObject({
			confidence: "unsure",
			facts: { variant: "queued_while_target_looks_idle" },
		});
		expect(
			evaluate(buildObservation({ tasks: [goneTarget], deliveries: [queued] }), "message_not_delivered")[0],
		).toMatchObject({
			confidence: "likely",
			facts: { variant: "queued_but_target_session_gone" },
		});
		expect(
			evaluate(buildObservation({ tasks: [busyTarget], deliveries: [queued] }), "message_not_delivered"),
		).toEqual([]);
	});

	it("对方因触限、登录或账单错误停下、消息按规则暂扣：不算卡住；会话没了照样报", () => {
		const queued = buildDelivery({
			status: "waiting_for_agent_idle",
			createdAt: NOW - 2 * HOUR,
			statusUpdatedAt: NOW - 2 * HOUR,
		});
		const heldAfterFailure = buildSession({
			userTurnKind: "error",
			holdsQueuedMessagesAfterFailure: true,
			lastHandoffAt: NOW - 3 * HOUR,
			lastEffectiveActivityAt: NOW - 3 * HOUR,
		});
		const evaluateSession = (session: ReturnType<typeof buildSession>) =>
			evaluate(buildObservation({ tasks: [buildTask({ session })], deliveries: [queued] }), "message_not_delivered");
		expect(evaluateSession(heldAfterFailure)).toEqual([]);
		expect(evaluateSession({ ...heldAfterFailure, holdsQueuedMessagesAfterFailure: false })).toHaveLength(1);
		expect(evaluateSession({ ...heldAfterFailure, liveness: "exited" })[0]).toMatchObject({
			facts: { variant: "queued_but_target_session_gone" },
		});
	});

	it("系统一直把对方当成在忙，但对方从消息入队起就没有任何活动：靠另一份证据报出来", () => {
		const queued = buildDelivery({
			status: "waiting_for_agent_idle",
			createdAt: NOW - 35 * MINUTE,
			statusUpdatedAt: NOW - 35 * MINUTE,
		});
		const shownBusyButSilent = buildTask({
			session: buildSession({ turnOwner: "agent", userTurnKind: null, lastEffectiveActivityAt: NOW - 50 * MINUTE }),
		});
		const findings = evaluate(
			buildObservation({ tasks: [shownBusyButSilent], deliveries: [queued] }),
			"message_not_delivered",
		);
		expect(findings[0]).toMatchObject({ confidence: "unsure", facts: { variant: "queued_while_target_silent" } });
	});

	it("后台执行的结果产生了却没交回会话：报；会话声称正在等它的归另一条规则", () => {
		const undelivered = buildExecution({ resultDelivery: "submission_unknown", finishedAt: NOW - HOUR });
		const unparked = evaluate(
			buildObservation({ tasks: [buildTask()], executions: [undelivered] }),
			"message_not_delivered",
		);
		expect(unparked).toHaveLength(1);
		const parked = buildTask({
			session: buildSession({ turnOwner: "agent", userTurnKind: null, parkedOnExecutionIds: ["execution-1"] }),
		});
		expect(
			evaluate(buildObservation({ tasks: [parked], executions: [undelivered] }), "message_not_delivered"),
		).toEqual([]);
	});
});

describe("做完了却一直显示在跑", () => {
	const parkedOnSix = buildSession({
		turnOwner: "agent",
		userTurnKind: null,
		lastEffectiveActivityAt: NOW - 5 * HOUR,
		parkedOnExecutionIds: ["e1", "e2", "e3", "e4", "e5", "e6"],
	});
	const executions = ["e1", "e2", "e3", "e4", "e5", "e6"].map((executionId) =>
		buildExecution({ executionId, finishedAt: NOW - 4 * HOUR, resultDelivery: "submission_unknown" }),
	);

	it("它等的六个后台执行早都有结果了：确定地报", () => {
		const findings = evaluate(
			buildObservation({ tasks: [buildTask({ session: parkedOnSix })], executions }),
			"shown_running_but_idle",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			confidence: "certain",
			earliestSignAt: NOW - 4 * HOUR,
			facts: { variant: "parked_on_finished_executions", parkedExecutionCount: 6 },
		});
	});

	it("还有一个执行没出结果，或者有一个执行查不到：不报", () => {
		const stillRunning = executions.map((execution, index) =>
			index === 0 ? { ...execution, finished: false, finishedAt: null } : execution,
		);
		expect(
			evaluate(
				buildObservation({ tasks: [buildTask({ session: parkedOnSix })], executions: stillRunning }),
				"shown_running_but_idle",
			),
		).toEqual([]);
		expect(
			evaluate(
				buildObservation({ tasks: [buildTask({ session: parkedOnSix })], executions: executions.slice(1) }),
				"shown_running_but_idle",
			),
		).toEqual([]);
	});

	it("显示在跑但一小时没有任何活动：低把握地报；网络重试中的会话不算", () => {
		const silent = buildSession({
			turnOwner: "agent",
			userTurnKind: null,
			lastEffectiveActivityAt: NOW - 70 * MINUTE,
		});
		expect(
			evaluate(buildObservation({ tasks: [buildTask({ session: silent })] }), "shown_running_but_idle")[0],
		).toMatchObject({
			confidence: "unsure",
		});
		const retrying = { ...silent, liveness: "retrying" as const };
		expect(
			evaluate(buildObservation({ tasks: [buildTask({ session: retrying })] }), "shown_running_but_idle"),
		).toEqual([]);
	});
});

describe("会话断了或不在了", () => {
	it("干到一半出错退出、过了几小时没人知道：确定地报，不管卡在哪一列", () => {
		const crashed = buildSession({
			liveness: "exited",
			userTurnKind: "error",
			exitCode: 143,
			summaryUpdatedAt: NOW - 3 * HOUR,
			lastHandoffAt: NOW - 3 * HOUR,
		});
		for (const column of ["in_progress", "review", "validation"] as const) {
			const findings = evaluate(
				buildObservation({ tasks: [buildTask({ column, creator: { kind: "user" }, session: crashed })] }),
				"session_gone_while_in_progress",
			);
			expect(findings).toHaveLength(1);
			expect(findings[0]).toMatchObject({
				confidence: "certain",
				earliestSignAt: NOW - 3 * HOUR,
				facts: { variant: "ended_in_error", processGone: true, column },
			});
		}
	});

	it("交棒后正常回收，即使主会话因摘要前移后仍在进行中，也不连锁报警", () => {
		// 退出码 143 既可能是崩溃也可能是空闲回收；区别在回合是以报错结束，还是正常交棒之后被回收。
		const reclaimed = buildSession({
			liveness: "exited",
			userTurnKind: "review",
			exitCode: 143,
			reclaimedAt: NOW - 2 * HOUR,
			summaryUpdatedAt: NOW - 2 * HOUR,
		});
		const tasks = [buildTask({ session: reclaimed })];
		const monitor = buildDelivery({ source: "dispatched_work_monitor", statusUpdatedAt: NOW - HOUR });
		for (const deliveries of [
			[],
			[monitor],
			[{ ...monitor, status: "waiting_for_agent_idle" as const }],
			[{ ...monitor, status: "delivery_failed" as const, failureReason: "session_ended_before_delivery" }],
		]) {
			expect(evaluate(buildObservation({ tasks, deliveries }), "session_gone_while_in_progress")).toEqual([]);
		}
		const skipped = buildDelivery({
			...monitor,
			status: "delivery_failed",
			failureReason: "session_ended_before_delivery",
		});
		expect(evaluate(buildObservation({ tasks, deliveries: [skipped] }), "message_not_delivered")).toEqual([]);
		expect(
			evaluate(
				buildObservation({ tasks, deliveries: [{ ...skipped, possiblyDelivered: true }] }),
				"message_not_delivered",
			),
		).toHaveLength(1);
		// 同样的退出码，报错、搁置后台工作到期和没有回收证据的退出各自保留原判据。
		for (const session of [
			{ ...reclaimed, userTurnKind: "error" as const },
			{ ...reclaimed, reclaimedAfterIdle: false },
			{ ...reclaimed, reclaimedAt: null, reclaimedAfterIdle: false },
		]) {
			expect(
				evaluate(buildObservation({ tasks: [buildTask({ session })] }), "session_gone_while_in_progress"),
			).toHaveLength(1);
		}
	});

	it("空闲回收而卡还在进行中：派出来和用户自己的卡都只在有其他消息等着时报", () => {
		const reclaimed = buildSession({
			liveness: "exited",
			reclaimedAt: NOW - 2 * HOUR,
			summaryUpdatedAt: NOW - 2 * HOUR,
		});
		const ownCard = buildTask({ creator: { kind: "user" }, session: reclaimed });
		expect(evaluate(buildObservation({ tasks: [ownCard] }), "session_gone_while_in_progress")).toEqual([]);
		const queued = buildDelivery({
			status: "waiting_for_agent_idle",
			createdAt: NOW - HOUR,
			statusUpdatedAt: NOW - HOUR,
		});
		for (const task of [ownCard, buildTask({ session: reclaimed })]) {
			expect(
				evaluate(buildObservation({ tasks: [task], deliveries: [queued] }), "session_gone_while_in_progress"),
			).toMatchObject([
				{
					confidence: "likely",
					waitingOn: { party: "user" },
					facts: { variant: "reclaimed_while_waiting_for_user" },
				},
			]);
		}
		// 已经移到 Review 的卡，显示与实际一致，不报。
		expect(
			evaluate(
				buildObservation({ tasks: [buildTask({ column: "review", session: reclaimed })] }),
				"session_gone_while_in_progress",
			),
		).toEqual([]);
	});

	it("用户显式停掉的不报；停没停读不到时把握降为不确定", () => {
		const crashed = buildSession({
			liveness: "exited",
			userTurnKind: "error",
			summaryUpdatedAt: NOW - HOUR,
			lastHandoffAt: NOW - HOUR,
		});
		expect(
			evaluate(
				buildObservation({ tasks: [buildTask({ session: { ...crashed, explicitlyStopped: true } })] }),
				"session_gone_while_in_progress",
			),
		).toEqual([]);
		expect(
			evaluate(
				buildObservation({ tasks: [buildTask({ session: { ...crashed, explicitlyStopped: "unknown" } })] }),
				"session_gone_while_in_progress",
			)[0]?.confidence,
		).toBe("unsure");
	});

	it("被中断的会话：派出来的活报，用户自己的卡不报（多半是他自己按的）", () => {
		const interrupted = buildSession({
			liveness: "interrupted",
			userTurnKind: "interrupted",
			summaryUpdatedAt: NOW - HOUR,
			lastHandoffAt: NOW - HOUR,
		});
		expect(
			evaluate(buildObservation({ tasks: [buildTask({ session: interrupted })] }), "session_gone_while_in_progress"),
		).toHaveLength(1);
		expect(
			evaluate(
				buildObservation({ tasks: [buildTask({ creator: { kind: "user" }, session: interrupted })] }),
				"session_gone_while_in_progress",
			),
		).toEqual([]);
	});
});

describe("发布停在半路", () => {
	const publication = {
		workspaceId: WORKSPACE,
		taskId: "card1",
		candidateCommit: "c".repeat(40),
		pendingSinceAt: NOW - 5 * MINUTE,
	};

	it("网页上有一条等着点的确认：报成等用户，并写明监控不代点", () => {
		const findings = evaluate(
			buildObservation({
				tasks: [buildTask()],
				pendingPublications: [{ ...publication, waitingFor: "web_confirmation" }],
			}),
			"publication_pending",
		);
		expect(findings[0]).toMatchObject({
			confidence: "certain",
			waitingOn: { party: "user" },
			facts: { variant: "waiting_for_web_confirmation" },
		});
		expect(findings[0]?.suggestedNextStep).toContain("不代点");
	});

	it("只有备好的候选、没有确认请求：不说成等用户点确认；刚备好不报，放久了才报，在等谁写未知", () => {
		const prepared = { ...publication, waitingFor: "unknown" as const };
		expect(
			evaluate(buildObservation({ tasks: [buildTask()], pendingPublications: [prepared] }), "publication_pending"),
		).toEqual([]);
		const findings = evaluate(
			buildObservation({
				tasks: [buildTask()],
				pendingPublications: [{ ...prepared, pendingSinceAt: NOW - 45 * MINUTE }],
			}),
			"publication_pending",
		);
		expect(findings[0]).toMatchObject({
			confidence: "likely",
			waitingOn: null,
			facts: { variant: "prepared_not_published" },
		});
		expect(findings[0]?.headline).not.toContain("等用户");
	});
});

describe("停下来没说明状态（只计数，不出条目）", () => {
	const rule = MONITORING_RULES.find((candidate) => candidate.id === "stopped_without_status");

	it("这条规则只计数", () => {
		expect(rule?.reporting).toBe("count_only");
	});

	it("交还回合十分钟以上、最后一条进展还写着进行中或根本没有进展：命中", () => {
		const stillInProgress = buildSession({ progressEntries: [{ outcome: "in_progress", recordedAt: NOW - HOUR }] });
		const noProgress = buildSession({ progressEntries: [] });
		const findings = evaluate(
			buildObservation({
				tasks: [
					buildTask({ taskId: "card1", session: stillInProgress }),
					buildTask({ taskId: "card2", session: noProgress }),
				],
			}),
			"stopped_without_status",
		);
		expect(findings.map((finding) => finding.facts.variant)).toEqual([
			"latest_progress_still_in_progress",
			"no_progress_recorded",
		]);
		expect(findings[0]?.facts.createdByTask).toBe(true);
	});

	it("以提问、计划审阅、权限请求结束的回合，以报错结束的回合，会话已经不在的：不命中", () => {
		const base = { progressEntries: [] };
		const tasks = [
			buildTask({ taskId: "card1", session: buildSession({ ...base, userTurnKind: "question" }) }),
			buildTask({ taskId: "card2", session: buildSession({ ...base, userTurnKind: "plan_review" }) }),
			buildTask({ taskId: "card3", session: buildSession({ ...base, userTurnKind: "permission" }) }),
			buildTask({ taskId: "card4", session: buildSession({ ...base, userTurnKind: "error" }) }),
			buildTask({ taskId: "card5", session: buildSession({ ...base, liveness: "exited" }) }),
			buildTask({ taskId: "card6", session: buildSession({ ...base, turnOwner: "agent", userTurnKind: null }) }),
		];
		expect(evaluate(buildObservation({ tasks }), "stopped_without_status")).toEqual([]);
	});
});

describe("正常的卡不出条目", () => {
	it("各种正常状态下，所有规则都不报", () => {
		const working = buildSession({
			turnOwner: "agent",
			userTurnKind: null,
			lastEffectiveActivityAt: NOW - 2 * MINUTE,
		});
		const waitingOnRunningExecution = buildSession({
			turnOwner: "agent",
			userTurnKind: null,
			lastEffectiveActivityAt: NOW - 90 * MINUTE,
			parkedOnExecutionIds: ["execution-running"],
		});
		const tasks = [
			buildTask({ taskId: "card1", session: buildSession() }),
			buildTask({ taskId: "card2", session: working }),
			buildTask({ taskId: "card3", session: waitingOnRunningExecution }),
			buildTask({ taskId: "card4", session: buildSession({ userTurnKind: "question", progressEntries: [] }) }),
			buildTask({
				taskId: "card5",
				column: "review",
				session: buildSession({ liveness: "exited", reclaimedAt: NOW - 5 * HOUR }),
			}),
			buildTask({ taskId: "card6", session: null }),
			buildTask({
				taskId: "card7",
				requestedModel: "vendor-flagship-9-2",
				session: buildSession({ observedModel: { state: "observed", modelId: "vendor-flagship-9-2" } }),
			}),
		];
		const observation = buildObservation({
			tasks,
			deliveries: [
				buildDelivery({ targetTaskId: "card1" }),
				buildDelivery({ targetTaskId: "card2", idempotencyKey: "k2" }),
			],
			executions: [
				buildExecution({
					taskId: "card3",
					executionId: "execution-running",
					finished: false,
					finishedAt: null,
					resultDelivery: "not_attempted",
				}),
				buildExecution({ taskId: "card1", executionId: "execution-done" }),
			],
		});
		const findings = evaluateAll(observation).filter((finding) => finding.ruleId !== "stopped_without_status");
		expect(findings).toEqual([]);
	});
});

describe("评审指出的反例", () => {
	const failed = (overrides: Parameters<typeof buildDelivery>[0] = {}) =>
		buildDelivery({
			status: "delivery_failed",
			failureReason: "agent_never_became_idle_before_queued_delivery_deadline",
			...overrides,
		});

	it("启动：一起来就轮到 agent、却连首轮输入的登记都没有、也没有任何活动——五分钟后按「不确定」报", () => {
		const blockedBeforeRegistration = buildSession({
			turnOwner: "agent",
			userTurnKind: null,
			startedAt: NOW - 6 * MINUTE,
			lastEffectiveActivityAt: null,
			lastHandoffAt: null,
			acceptance: null,
			startupPrompt: null,
			progressEntries: [],
		});
		const findings = evaluate(
			buildObservation({ tasks: [buildTask({ session: blockedBeforeRegistration })] }),
			"first_input_not_accepted",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			confidence: "unsure",
			earliestSignAt: NOW - 6 * MINUTE,
			facts: { variant: "started_on_agent_turn_without_any_activity" },
		});
		const justStarted = { ...blockedBeforeRegistration, startedAt: NOW - 4 * MINUTE };
		expect(
			evaluate(buildObservation({ tasks: [buildTask({ session: justStarted })] }), "first_input_not_accepted"),
		).toEqual([]);
	});

	it("模型比对：版本号多一段是另一个模型；只差发布日期或厂商前缀算同一个；复合别名看家族", () => {
		expect(doesObservedModelSatisfyRequestedModel("vendor-flagship-5", "vendor-flagship-5-5")).toBe(false);
		expect(doesObservedModelSatisfyRequestedModel("vendor-flagship-5-5", "vendor-flagship-5-5-20310102")).toBe(true);
		expect(doesObservedModelSatisfyRequestedModel("flagship", "vendor-flagship-5-5")).toBe(true);
		expect(doesObservedModelSatisfyRequestedModel("flagship", "vendor-compact-5-5")).toBe(false);
		expect(doesObservedModelSatisfyRequestedModel("opusplan", "claude-sonnet-9-1")).toBe(true);
		expect(doesObservedModelSatisfyRequestedModel("opusplan", "claude-haiku-9-1")).toBe(false);
	});

	it("创建方没登记约定：名下有几张卡都只出一条，指向卡号最小的那张；登记没读到时不下结论", () => {
		const session = buildSession({ observedModel: { state: "observed", modelId: "vendor-flagship-9-2" } });
		const tasks = ["card3", "card1", "card2"].map((taskId) => buildTask({ taskId, session }));
		const findings = evaluate(buildObservation({ tasks }), "model_or_effort_mismatch");
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			taskId: "card1",
			facts: { variant: "creator_expectation_unregistered", cardsWithoutExpectationCount: 3 },
		});
		const registrationUnreadable = buildObservation({
			tasks,
			gaps: [{ scope: "expected_models", workspaceId: WORKSPACE, reason: "约定模型登记读不到" }],
		});
		expect(evaluate(registrationUnreadable, "model_or_effort_mismatch")).toEqual([]);
		// 创建方在另一个项目里、而那个项目这一拍根本没列出来：同样不下结论。
		const creatorElsewhere = buildTask({ session, creator: { ...ORCHESTRATOR, workspaceId: "other-workspace" } });
		expect(evaluate(buildObservation({ tasks: [creatorElsewhere] }), "model_or_effort_mismatch")).toEqual([]);
	});

	it("约定的 agent：只比建卡时明确没指定 agent 的卡", () => {
		const registration = {
			creatorWorkspaceId: WORKSPACE,
			creatorTaskId: ORCHESTRATOR.taskId,
			creatorTaskCreatedAt: ORCHESTRATOR.taskCreatedAt,
			expectedModelByAgentId: {},
			expectedAgentIds: ["codex"],
		};
		const evaluateWith = (overrides: Parameters<typeof buildTask>[0]) =>
			evaluate(
				buildObservation({ tasks: [buildTask(overrides)], expectedModels: [registration] }),
				"model_or_effort_mismatch",
			).filter((finding) => finding.facts.variant === "creator_expected_agent_mismatch");
		const mismatch = evaluateWith({ agentId: "claude", agentExplicitlyRequested: false });
		expect(mismatch).toHaveLength(1);
		expect(mismatch[0]).toMatchObject({
			confidence: "certain",
			waitingOn: { party: "task_agent", taskId: ORCHESTRATOR.taskId },
			facts: { expectedAgents: "codex", observedAgent: "claude" },
		});
		expect(evaluateWith({ agentId: "codex", agentExplicitlyRequested: false })).toEqual([]);
		expect(evaluateWith({ agentId: "claude", agentExplicitlyRequested: true })).toEqual([]);
		expect(evaluateWith({ agentId: "claude", agentExplicitlyRequested: "unknown" })).toEqual([]);
	});

	it("消息：以最新的那条失败为这一次发生；失败记录过期的时刻跟着最新一条走", () => {
		const first = failed({ idempotencyKey: "k1", createdAt: NOW - 5 * HOUR, statusUpdatedAt: NOW - 4 * HOUR });
		const second = failed({ idempotencyKey: "k2", createdAt: NOW - 2 * HOUR, statusUpdatedAt: NOW - HOUR });
		const [finding] = evaluate(
			buildObservation({ tasks: [buildTask()], deliveries: [first, second] }),
			"message_not_delivered",
		);
		expect(finding).toMatchObject({
			occurrenceKey: "k2",
			earliestSignAt: NOW - 4 * HOUR,
			occurrenceSignAt: NOW - HOUR,
			facts: { unresolvedFailureCount: 2, lastFailureIdempotencyKey: "k2" },
		});
		expect(finding?.agesOutAt).toBeGreaterThan(NOW);
		// 最早那条滑出回看窗口，不会让同一条最新失败变成「又发生了一次」。
		const [afterFirstAgedOut] = evaluate(
			buildObservation({ tasks: [buildTask()], deliveries: [second] }),
			"message_not_delivered",
		);
		expect(afterFirstAgedOut?.occurrenceKey).toBe("k2");
	});

	it("消息：先前有一条失败，不遮住同一来源后面一条卡在排队的", () => {
		const earlierFailure = failed({
			idempotencyKey: "k1",
			createdAt: NOW - 3 * HOUR,
			statusUpdatedAt: NOW - 2 * HOUR,
		});
		const stuckInQueue = buildDelivery({
			idempotencyKey: "k2",
			contentDigest: "digest-b",
			status: "waiting_for_agent_idle",
			createdAt: NOW - 40 * MINUTE,
			statusUpdatedAt: NOW - 40 * MINUTE,
		});
		const findings = evaluate(
			buildObservation({ tasks: [buildTask()], deliveries: [earlierFailure, stuckInQueue] }),
			"message_not_delivered",
		);
		expect(findings.map((finding) => finding.facts.variant).sort()).toEqual([
			"proven_not_written",
			"queued_while_target_looks_idle",
		]);
		expect(new Set(findings.map((finding) => finding.mergeKey)).size).toBe(2);
	});

	it("消息：按目标会话分开——发给侧会话的失败，不因为主会话收到了同一条而算解决；条目指向侧会话", () => {
		const toSideSession = failed({ idempotencyKey: "k1", targetConversationSessionId: "side-1" });
		const sameContentToMainSession = buildDelivery({
			idempotencyKey: "k1-retry",
			targetConversationSessionId: "card1",
			createdAt: NOW - 10 * MINUTE,
			statusUpdatedAt: NOW - 10 * MINUTE,
		});
		const findings = evaluate(
			buildObservation({ tasks: [buildTask()], deliveries: [toSideSession, sameContentToMainSession] }),
			"message_not_delivered",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ conversationSessionId: "side-1", facts: { targetIsMainSession: false } });
		// 发给侧会话、还在排队的消息：监控读不到侧会话的状态，不拿主会话的空闲去判断它。
		const queuedToSideSession = buildDelivery({
			targetConversationSessionId: "side-1",
			status: "waiting_for_agent_idle",
			createdAt: NOW - 2 * HOUR,
			statusUpdatedAt: NOW - 2 * HOUR,
		});
		expect(
			evaluate(
				buildObservation({ tasks: [buildTask()], deliveries: [queuedToSideSession] }),
				"message_not_delivered",
			),
		).toEqual([]);
	});

	it("消息：到没到只问看板自己的判断——它说可能已送达就按不确定报，否则按确定没到报，不看失败原因的字面", () => {
		const evaluateOne = (overrides: Parameters<typeof buildDelivery>[0]) =>
			evaluate(
				buildObservation({ tasks: [buildTask()], deliveries: [failed(overrides)] }),
				"message_not_delivered",
			)[0];
		for (const failureReason of ["session_ended_before_delivery", "superseded_by_later_delivery"]) {
			expect(evaluateOne({ failureReason, possiblyDelivered: true })).toMatchObject({
				confidence: "unsure",
				facts: { variant: "delivery_unconfirmed" },
			});
			expect(evaluateOne({ failureReason, possiblyDelivered: false })).toMatchObject({
				confidence: "certain",
				facts: { variant: "proven_not_written" },
			});
		}
		// 「等到期限对方也没空下来」只是保留的旧代码：给人看的原因用看板写下的说明。
		expect(
			evaluateOne({
				failureReason: "agent_never_became_idle_before_queued_delivery_deadline",
				failureDetail: "对方输入框里有没发出的字，等到期限也没让出来",
			}),
		).toMatchObject({
			facts: {
				variant: "proven_not_written",
				lastFailureDetail: "对方输入框里有没发出的字，等到期限也没让出来",
			},
		});
	});

	it("消息：可能被对方的收件箱暂扣着——报成结果未知，写明请勿重发", () => {
		const [finding] = evaluate(
			buildObservation({
				tasks: [buildTask()],
				deliveries: [
					failed({
						failureReason: "submit_confirmation_budget_exhausted",
						possiblyDelivered: true,
						possiblyHeldInRecipientInbox: true,
					}),
				],
			}),
			"message_not_delivered",
		);
		expect(finding).toMatchObject({ confidence: "unsure", facts: { variant: "possibly_held_in_recipient_inbox" } });
		expect(finding?.headline).toContain("请勿重发");
		expect(finding?.suggestedNextStep).toContain("不要重发");
	});

	it("消息：一组里混着几种失败——只要有一条可能被暂扣，整条就写明请勿重发，并带上那一条的证据", () => {
		const held = failed({
			idempotencyKey: "held",
			contentDigest: "digest-held",
			failureReason: "submit_confirmation_budget_exhausted",
			possiblyDelivered: true,
			possiblyHeldInRecipientInbox: true,
			statusUpdatedAt: NOW - 30 * MINUTE,
		});
		const evaluateWithLater = (later: Parameters<typeof buildDelivery>[0]) =>
			evaluate(
				buildObservation({
					tasks: [buildTask()],
					deliveries: [
						held,
						failed({
							idempotencyKey: "later",
							contentDigest: "digest-later",
							statusUpdatedAt: NOW - MINUTE,
							...later,
						}),
					],
				}),
				"message_not_delivered",
			)[0];

		// 后一条被输入框里没发的字挡住。
		const thenDraft = evaluateWithLater({
			failureReason: "terminal_input_box_contended_but_unstashable",
			inputBoxBlocker: "draft",
		});
		expect(thenDraft).toMatchObject({
			confidence: "unsure",
			occurrenceKey: "later",
			waitingOn: { party: "user" },
			facts: {
				variant: "possibly_held_in_recipient_inbox",
				possiblyHeldFailureCount: 1,
				latestFailureBlockedByUnsentDraft: true,
				decisiveFailureIdempotencyKey: "held",
			},
		});
		expect(thenDraft?.headline).toContain("请勿重发");
		expect(thenDraft?.suggestedNextStep).toContain("不要重发");
		expect(thenDraft?.suggestedNextStep).toContain("输入框里有没发出的字");
		expect(thenDraft?.evidence.map((evidence) => evidence.locator).join("\n")).toContain("held");

		// 后一条确定没写入。
		const thenNotWritten = evaluateWithLater({});
		expect(thenNotWritten).toMatchObject({
			confidence: "unsure",
			facts: { variant: "possibly_held_in_recipient_inbox", decisiveFailureIdempotencyKey: "held" },
		});
		expect(thenNotWritten?.headline).toContain("请勿重发");
	});

	it("消息：前一条不确定到没到、后一条被草稿挡住——不建议重发，同时写明要有人处理输入框", () => {
		const [finding] = evaluate(
			buildObservation({
				tasks: [buildTask()],
				deliveries: [
					failed({
						idempotencyKey: "unconfirmed",
						contentDigest: "digest-a",
						failureReason: "codex_native_prompt_delivery_unconfirmed",
						possiblyDelivered: true,
						statusUpdatedAt: NOW - 30 * MINUTE,
					}),
					failed({
						idempotencyKey: "draft",
						contentDigest: "digest-b",
						failureReason: "terminal_input_box_contended_but_unstashable",
						inputBoxBlocker: "draft",
						statusUpdatedAt: NOW - MINUTE,
					}),
				],
			}),
			"message_not_delivered",
		);
		expect(finding).toMatchObject({
			confidence: "unsure",
			facts: { variant: "delivery_unconfirmed", latestFailureBlockedByUnsentDraft: true },
		});
		expect(finding?.suggestedNextStep).toContain("不要直接重发");
		expect(finding?.suggestedNextStep).toContain("输入框里有没发出的字");
	});

	it("后台执行：会话记着在等的执行都有结果了，但它已经不是「活着、轮到 agent」——另一条规则不管，这里照报", () => {
		const executions = [
			buildExecution({
				executionId: "execution-done",
				finishedAt: NOW - 2 * HOUR,
				resultDelivery: "known_not_submitted",
			}),
		];
		const evaluateBoth = (session: ReturnType<typeof buildSession>) => {
			const observation = buildObservation({ tasks: [buildTask({ session })], executions });
			return {
				undelivered: evaluate(observation, "message_not_delivered"),
				shownRunning: evaluate(observation, "shown_running_but_idle"),
			};
		};
		const stillParked = evaluateBoth(
			buildSession({ turnOwner: "agent", userTurnKind: null, parkedOnExecutionIds: ["execution-done"] }),
		);
		expect(stillParked.undelivered).toEqual([]);
		expect(stillParked.shownRunning).toHaveLength(1);

		const handedBack = evaluateBoth(buildSession({ turnOwner: "user", parkedOnExecutionIds: ["execution-done"] }));
		expect(handedBack.shownRunning).toEqual([]);
		expect(handedBack.undelivered).toHaveLength(1);
	});

	it("消息：终态仍写着失败、但账本里有对方原生接受的证据——算已送达，不出条目，只在成绩单上计数", () => {
		const nativelyAccepted = failed({ idempotencyKey: "k1", possiblyDelivered: true, nativelyAccepted: true });
		const lateConfirmed = buildDelivery({ idempotencyKey: "k2", contentDigest: "digest-b", lateConfirmed: true });
		// 发给已经不在途的卡的消息也计数，但没有规则为它出条目。
		const toFinishedCard = failed({ targetTaskId: "done-card", nativelyAccepted: true });
		const stillFailed = failed({ targetTaskId: "done-card", idempotencyKey: "k3" });
		const observation = buildObservation({
			tasks: [buildTask()],
			deliveries: [nativelyAccepted, lateConfirmed, toFinishedCard, stillFailed],
		});
		expect(evaluate(observation, "message_not_delivered")).toEqual([]);
		const counted = evaluate(observation, "delivery_failure_later_confirmed");
		expect(counted.map((finding) => finding.facts.variant).sort()).toEqual([
			"failed_terminal_state_with_native_acceptance",
			"failed_terminal_state_with_native_acceptance",
			"late_confirmed",
		]);
		expect(MONITORING_RULES.find((rule) => rule.id === "delivery_failure_later_confirmed")?.reporting).toBe(
			"count_only",
		);
	});

	it("后台执行：会话还在等别的执行时，已经有结果却没交回的那个照样报", () => {
		const session = buildSession({
			turnOwner: "agent",
			userTurnKind: null,
			parkedOnExecutionIds: ["execution-running"],
		});
		const executions = [
			buildExecution({
				executionId: "execution-running",
				finished: false,
				finishedAt: null,
				resultDelivery: "not_attempted",
			}),
			buildExecution({
				executionId: "execution-done",
				finishedAt: NOW - 2 * HOUR,
				resultDelivery: "known_not_submitted",
			}),
		];
		const findings = evaluate(
			buildObservation({ tasks: [buildTask({ session })], executions }),
			"message_not_delivered",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			occurrenceKey: "execution-done",
			facts: { variant: "execution_result_not_submitted", undeliveredExecutionCount: 1 },
		});
		expect(findings[0]?.evidence[0]?.locator).toBe(
			"kanban task command-execution inspect --task-id card1 --execution-id execution-done --project-path /srv/projects/demo",
		);
	});

	it("会话断了：系统已经排定自动恢复的不报；起点用它断掉的时刻，不用几小时前的上一次交棒", () => {
		const crashed = buildSession({
			liveness: "exited",
			userTurnKind: "error",
			lastHandoffAt: NOW - 5 * HOUR,
			summaryUpdatedAt: NOW - MINUTE,
			endedSinceAt: NOW - 20 * MINUTE,
		});
		const evaluateSession = (session: ReturnType<typeof buildSession>) =>
			evaluate(buildObservation({ tasks: [buildTask({ session })] }), "session_gone_while_in_progress");
		expect(evaluateSession(crashed)[0]).toMatchObject({ earliestSignAt: NOW - 20 * MINUTE });
		expect(evaluateSession({ ...crashed, automaticRecoveryPending: true })).toEqual([]);
		// 刚断：还没到该报的时候，哪怕上一次交棒在很久以前。
		expect(evaluateSession({ ...crashed, endedSinceAt: NOW - MINUTE })).toEqual([]);
	});

	it("会话正常退出后「有没有人在等」与消息规则同一个口径：发送方取消的、发给别的会话的不算", () => {
		const exitedAfterHandoff = buildSession({
			liveness: "exited",
			userTurnKind: "review",
			summaryUpdatedAt: NOW - 3 * HOUR,
			endedSinceAt: NOW - 3 * HOUR,
		});
		const task = buildTask({ creator: { kind: "user" }, session: exitedAfterHandoff });
		const evaluateWith = (delivery: ReturnType<typeof buildDelivery>) =>
			evaluate(buildObservation({ tasks: [task], deliveries: [delivery] }), "session_gone_while_in_progress");
		const afterExit = { createdAt: NOW - HOUR, statusUpdatedAt: NOW - HOUR };
		expect(evaluateWith(failed({ ...afterExit, failureReason: "cancelled_before_delivery" }))).toEqual([]);
		expect(evaluateWith(failed({ ...afterExit, targetConversationSessionId: "side-1" }))).toEqual([]);
		expect(evaluateWith(failed(afterExit))).toHaveLength(1);
	});

	it("证据命令可以照抄执行：带卡号和项目路径，路径里有空格时加引号", () => {
		const crashed = buildSession({ liveness: "exited", userTurnKind: "error", endedSinceAt: NOW - HOUR });
		const [finding] = evaluate(
			buildObservation({
				tasks: [buildTask({ session: crashed })],
				projectPathByWorkspaceId: { [WORKSPACE]: "/srv/my projects/demo" },
			}),
			"session_gone_while_in_progress",
		);
		expect(finding?.evidence[0]?.locator).toBe(
			"kanban task get --task-id card1 --project-path '/srv/my projects/demo'",
		);
	});

	it("同号的卡删除重建之后是另一件事：归并键带创建时刻", () => {
		const crashed = buildSession({ liveness: "exited", userTurnKind: "error", endedSinceAt: NOW - HOUR });
		const mergeKeyOf = (taskCreatedAt: number) =>
			evaluate(
				buildObservation({ tasks: [buildTask({ taskCreatedAt, session: crashed })] }),
				"session_gone_while_in_progress",
			)[0]?.mergeKey;
		expect(mergeKeyOf(NOW - 4 * HOUR)).not.toBe(mergeKeyOf(NOW - 2 * HOUR));
	});
});
