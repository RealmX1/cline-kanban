import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDispatchedWorkMonitoringLoop } from "../../../src/dispatched-work-monitoring/monitoring-loop";
import {
	createDispatchedWorkMonitoringStore,
	safeForMonitoring,
	saveMonitorState,
} from "../../../src/dispatched-work-monitoring/monitoring-store";
import { type CreatorMessage, deliverNotifications } from "../../../src/dispatched-work-monitoring/notifications";
import type { ObservedDelivery, PatrolCard } from "../../../src/dispatched-work-monitoring/observation";
import { createPatrol, patrolCardKey, patrolMaterial } from "../../../src/dispatched-work-monitoring/patrol";
import { validateReport } from "../../../src/dispatched-work-monitoring/patrol-report";
import { MONITORING_RULES } from "../../../src/dispatched-work-monitoring/rules";
import {
	MONITORING_SUBSCRIPTIONS_FORMAT_VERSION,
	saveMonitoringSubscriptions,
} from "../../../src/dispatched-work-monitoring/subscriptions";
import { createTempDir } from "../../utilities/temp-dir";
import {
	buildDelivery,
	buildExecution,
	buildFinding,
	buildObservation,
	buildSession,
	buildTask,
	createInMemoryMonitoringStore,
	HOUR,
	MINUTE,
	NOW,
	ORCHESTRATOR,
	WORKSPACE,
} from "./monitoring-test-fixtures";

let tmp: ReturnType<typeof createTempDir>;
beforeEach(() => {
	tmp = createTempDir();
});
afterEach(() => tmp.cleanup());
const creator = { ...ORCHESTRATOR, conversationSessionId: "side", conversationSessionRole: "side" } as const;
const child = buildTask({ creator });
const parent = buildTask({
	taskId: creator.taskId,
	taskCreatedAt: creator.taskCreatedAt,
	creator: { kind: "user" },
	liveSideSessionIds: ["side"],
	session: buildSession({ conversationSessionId: creator.taskId, reclaimedAt: NOW - MINUTE, liveness: "exited" }),
});
const receipt = (m: CreatorMessage, at: number, overrides: Partial<ObservedDelivery> = {}) =>
	buildDelivery({
		source: m.source,
		targetTaskId: m.taskId,
		targetConversationSessionId: m.attemptId,
		idempotencyKey: m.idempotencyKey,
		contentDigest: m.promptSha256,
		status: "delivery_failed",
		failureReason: "terminal_input_box_contended_but_unstashable",
		createdAt: at,
		statusUpdatedAt: at,
		...overrides,
	});

async function subscribeCreatorSide(directory: string, subscribedAt: number = NOW - HOUR) {
	await saveMonitoringSubscriptions(directory, {
		formatVersion: MONITORING_SUBSCRIPTIONS_FORMAT_VERSION,
		subscriptions: [
			{
				id: "sub-creator-side",
				recipient: {
					workspaceId: creator.workspaceId,
					taskId: creator.taskId,
					taskCreatedAt: creator.taskCreatedAt,
					conversationSessionId: creator.conversationSessionId,
					conversationSessionRole: "side",
				},
				scope: {
					kind: "created_by_task",
					creatorWorkspaceId: creator.workspaceId,
					creatorTaskId: creator.taskId,
					creatorTaskCreatedAt: creator.taskCreatedAt,
					creatorConversationSessionId: creator.conversationSessionId,
				},
				subscribedAt,
				note: null,
			},
		],
	});
}

async function replay() {
	const store = createDispatchedWorkMonitoringStore(tmp.path);
	await subscribeCreatorSide(tmp.path);
	const events: CreatorMessage[] = [];
	const alerts: string[] = [];
	const channels = {
		enqueue: async (m: CreatorMessage) => {
			events.push(m);
		},
		alert: async (s: string) => {
			alerts.push(s);
		},
	};
	const executions = Array.from({ length: 6 }, (_, n) =>
		buildExecution({ executionId: `run-${n}`, finishedAt: NOW - 20 * MINUTE, resultDelivery: "submission_unknown" }),
	);
	const running = buildTask({
		creator,
		session: buildSession({
			turnOwner: "agent",
			userTurnKind: null,
			parkedOnExecutionIds: executions.map((e) => e.executionId),
		}),
	});
	const outbound = Array.from({ length: 5 }, (_, n) => ({
		sender: { workspaceId: WORKSPACE, taskId: child.taskId, createdAt: child.taskCreatedAt },
		id: String(n),
		instanceId: "123456789012",
		workspaceId: "remote",
		taskId: "dest",
		preparedAt: NOW - n,
		updatedAt: NOW - n,
		status: n < 2 ? "unknown" : "failed",
		promptSha256: "ab",
	}));
	const o = buildObservation({
		tasks: [running, parent, buildTask({ taskId: "second", creator })],
		outbound,
		executions,
		pendingPublications: [
			{
				workspaceId: WORKSPACE,
				taskId: "card1",
				candidateCommit: "f".repeat(40),
				pendingSinceAt: NOW - 40 * MINUTE,
				waitingFor: "unknown",
			},
			{
				workspaceId: WORKSPACE,
				taskId: "second",
				candidateCommit: "d".repeat(40),
				pendingSinceAt: NOW - 3 * MINUTE,
				waitingFor: "web_confirmation",
			},
		],
	});
	const loop = createDispatchedWorkMonitoringLoop({
		store,
		runtimeProcessInstanceId: "isolated",
		now: () => NOW,
		observe: async () => o,
	});
	expect(await loop.tickNow()).toBe("completed");
	const items = await loop.listPendingItems();
	await loop.stop();
	const send = (at: number, deliveries: ObservedDelivery[] = []) =>
		deliverNotifications(tmp.path, { ...o, observedAt: at, deliveries }, items, channels);
	await deliverNotifications(tmp.path, { ...o, observedAt: NOW - HOUR }, [], channels);
	await send(NOW);
	return { items, o, send, events, alerts, channels };
}
it("隔离存储重演 2、5、8，汇总给创建会话，网页确认和候选分开，可能已送达不催重发", async () => {
	const { items, send, events, alerts } = await replay();
	expect(items.map((i) => i.facts.variant)).toEqual(
		expect.arrayContaining([
			"outbound",
			"parked_on_finished_executions",
			"prepared_not_published",
			"waiting_for_web_confirmation",
		]),
	);
	expect(items.find((i) => i.facts.variant === "outbound")).toMatchObject({
		confidence: "unsure",
		facts: { unresolvedFailureCount: 5 },
	});
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({ attemptId: "side", taskId: creator.taskId, maxWaitForAgentIdleMs: 2 * HOUR });
	expect(events[0]?.text).toContain("请勿直接重发");
	expect(alerts).toHaveLength(1);
	await send(NOW + 31 * MINUTE);
	expect(events).toHaveLength(1);
	expect(alerts).toHaveLength(1);
});
it("只有确定未写入的自发摘要可隔半小时再发，跨重启最多三次", async () => {
	const { events, send } = await replay();
	for (let i = 0; i < 3; i++) {
		const at = NOW + 30 * i * MINUTE;
		const d = receipt(events[i] as CreatorMessage, at);
		await send(at + 29 * MINUTE, [d]);
		expect(events).toHaveLength(i + 1);
		await send(at + 30 * MINUTE, [d]);
	}
	expect(events).toHaveLength(3);
	expect(new Set(events.map((m) => m.idempotencyKey)).size).toBe(3);
});
it.each([
	{ possiblyDelivered: true },
	{ possiblyHeldInRecipientInbox: true },
	{ nativelyAccepted: true },
	{ lateConfirmed: true },
	{ failureReason: "cancelled_before_delivery" },
	{ failureReason: null },
])("不重试不确定、已接受或人工取消的投递 %o", async (overrides) => {
	const { events, send } = await replay();
	await send(NOW + HOUR, [receipt(events[0] as CreatorMessage, NOW, overrides)]);
	expect(events).toHaveLength(1);
});
it("首次过滤积压，监控自己的失败不递归，用户卡只走系统且保留限频中的新事件", async () => {
	const { events, items, alerts, o, channels } = await replay();
	const item = items.find((i) => i.confidence === "certain");
	if (!item) throw new Error("缺少重演条目");
	const fresh = { ...item, id: "new", lastOccurrenceKey: "next" };
	const send = async (t: number) =>
		deliverNotifications(
			tmp.path,
			{ ...o, observedAt: t, tasks: [buildTask({ creator: { kind: "user" } })] },
			[
				...items,
				fresh,
				{ ...item, id: "old", earliestSignAt: NOW - 2 * HOUR },
				{ ...item, id: "self", facts: { source: "dispatched_work_monitor" } },
			],
			channels,
		);
	await send(NOW + MINUTE);
	expect(alerts).toHaveLength(1);
	await send(NOW + 10 * MINUTE);
	expect(alerts[1]).toContain("1 件");
	expect(events).toHaveLength(1);
});
it("明确交接覆盖创建约定，普通恢复仍按建卡记录比", () => {
	const evaluate = (handover?: { modelId: string | null }) =>
		MONITORING_RULES.find((r) => r.id === "model_or_effort_mismatch")?.evaluate(
			buildObservation({
				tasks: [
					buildTask({
						creator,
						handover,
						session: buildSession({ observedModel: { state: "observed", modelId: "other-2" } }),
					}),
				],
				expectedModels: [
					{
						creatorWorkspaceId: WORKSPACE,
						creatorTaskId: creator.taskId,
						creatorTaskCreatedAt: creator.taskCreatedAt,
						expectedModelByAgentId: { claude: "registered-1" },
						expectedAgentIds: ["codex"],
					},
				],
			}),
		);
	expect(evaluate()).toHaveLength(2);
	expect(evaluate({ modelId: null })).toHaveLength(0);
	expect(evaluate({ modelId: "expected-3" })).toHaveLength(1);
});

const card: PatrolCard = {
	workspaceId: WORKSPACE,
	taskId: child.taskId,
	createdAt: child.taskCreatedAt,
	sessionId: "card1",
	turnOwner: "user",
	liveness: "live",
	background: 0,
	column: "in_progress",
	assistant: "我会盯着集成。",
	progress: "进行中",
	gitAhead: 1,
};
const report = (runId: string, conclusion: string) => JSON.stringify({ runId, results: [{ card: "1", conclusion }] });
const observe = (at: number) => buildObservation({ observedAt: at, tasks: [child] });
it("单飞、每小时不变也巡，拒绝迟到报告，保留未决项，连续失败告警并恢复", async () => {
	const warn = vi.fn();
	const run = vi.fn(async (prompt: string) => {
		const id = prompt.match(/"runId":"([^"]+)"/u)?.[1] ?? "";
		const n = run.mock.calls.length;
		if (n === 2) return { status: "timeout" as const, raw: "" };
		return { status: "ok" as const, raw: report(n === 3 ? randomUUID() : id, n === 4 ? "watch_lost" : "waiting") };
	});
	const patrol = createPatrol({
		directory: tmp.path,
		warn,
		owns: async () => true,
		collect: async () => ({ cards: [card], gaps: [] }),
		run,
	});
	await Promise.all([patrol.tick(observe(NOW), []), patrol.tick(observe(NOW), [])]);
	await patrol.tick(observe(NOW + HOUR - 1), []);
	expect(run).toHaveBeenCalledTimes(1);
	for (const i of [1, 2]) await patrol.tick(observe(NOW + i * HOUR), []);
	expect(patrol.findings(observe(NOW + 2 * HOUR))[0]).toMatchObject({
		facts: { timeouts: 1, streak: 2, lastFailure: "wrong_run" },
	});
	await patrol.tick(observe(NOW + 3 * HOUR), []);
	expect(run.mock.calls[3]?.[0]).toContain('"card":"1","conclusion":"waiting"');
	expect(run.mock.calls[3]?.[0]).not.toContain(patrolCardKey(card));
	expect(JSON.parse(readFileSync(join(tmp.path, "patrol.json"), "utf8"))).not.toHaveProperty("lastFailure");
	expect(patrol.findings(observe(NOW + 3 * HOUR))).toMatchObject([{ facts: { variant: "watch_lost" } }]);
	expect(warn).not.toHaveBeenCalled();
	await patrol.stop();
});
it("按卡去除敏感文本，原件、报告和观察窗写前再扫，拒绝迟报和额外字段", async () => {
	const leak = "每周剩余额度 92%";
	expect(patrolMaterial({ ...card, progress: leak })).not.toHaveProperty("assistant");
	const id = randomUUID();
	expect(validateReport(report(randomUUID(), "done"), id, [patrolCardKey(card)])).toEqual({ failure: "wrong_run" });
	expect(validateReport(report(id, "done"), id, [])).toEqual({ failure: "unknown_card" });
	for (const value of [leak, "usage: 3", "tokens left 5", "配额", "usedPercent", "可用量"])
		expect(safeForMonitoring(value)).toBe(false);
	await expect(saveMonitorState(tmp.path, "bad.json", { unsafe: leak })).rejects.toThrow();
	const patrol = createPatrol({
		directory: tmp.path,
		warn: vi.fn(),
		owns: async () => true,
		collect: async () => ({ cards: [card], gaps: [] }),
		run: async () => ({ status: "ok", raw: leak }),
	});
	for (let i = 0; i < 26; i++) await patrol.tick(observe(NOW + i * HOUR), []);
	const dir = join(tmp.path, "patrol-runs");
	expect(readdirSync(dir).filter((name) => name.endsWith(".json"))).toHaveLength(24);
	expect(readFileSync(join(dir, "2.json"), "utf8")).not.toContain(leak);
	expect(readFileSync(join(tmp.path, "patrol.json"), "utf8")).not.toContain(leak);
	await patrol.stop();
});

it("首轮已被接受，第二次尚未确认时不会把首发误报为超时", () => {
	const first = buildSession({
		turnOwner: "agent",
		lastEffectiveActivityAt: null,
		lastHandoffAt: null,
		startupPrompt: { state: "accepted", registeredAt: NOW - HOUR },
		acceptance: { state: "pending", pendingSinceAt: NOW - 30 * MINUTE, belongsToCurrentIncarnation: true },
	});
	expect(
		MONITORING_RULES.find((r) => r.id === "first_input_not_accepted")?.evaluate(
			buildObservation({ tasks: [buildTask({ session: first })] }),
		),
	).toEqual([]);
});
it("Review 创建方已退出，巡查完成摘要和半小时后的发布提醒均不入队，之后也没有中断条目", async () => {
	const owner = buildTask({
		...parent,
		column: "review",
		creator: { ...ORCHESTRATOR, taskId: "upstream" },
	});
	const tasks = [
		buildTask({ creator: { ...creator, conversationSessionId: creator.taskId, conversationSessionRole: "main" } }),
		owner,
	];
	const enqueue = vi.fn(async (_message: CreatorMessage) => {});
	const alert = vi.fn(async (_text: string) => {});
	let now = NOW;
	const observe = () =>
		buildObservation({
			observedAt: now,
			tasks,
			pendingPublications:
				now < NOW + 30 * MINUTE
					? []
					: [
							{
								workspaceId: WORKSPACE,
								taskId: child.taskId,
								candidateCommit: "a".repeat(40),
								pendingSinceAt: NOW + 25 * MINUTE,
								waitingFor: "web_confirmation",
							},
						],
		});
	const loop = createDispatchedWorkMonitoringLoop({
		store: createInMemoryMonitoringStore(),
		runtimeProcessInstanceId: "isolated",
		now: () => now,
		observe: async () => observe(),
		patrolFindings: async () => ({
			readable: true,
			findings: [buildFinding({ ruleId: "patrol", facts: { variant: "done", patrolRunId: "run" } })],
		}),
	});
	try {
		for (let minute = 0; minute <= 105; minute++) {
			now = NOW + minute * MINUTE;
			expect(await loop.tickNow()).toBe("completed");
			const items = await loop.listPendingItems();
			expect(
				items.some((i) => i.source.kind === "rule" && i.source.ruleId === "session_gone_while_in_progress"),
			).toBe(false);
			await deliverNotifications(tmp.path, observe(), items, { enqueue, alert });
		}
		expect(enqueue).not.toHaveBeenCalled();
		expect(alert).toHaveBeenCalledTimes(2);
		expect(alert).toHaveBeenCalledWith(expect.stringContaining("可能已完成"));
		expect(alert).toHaveBeenCalledWith(expect.stringContaining("发布仍在等待"));
		// 模拟旧版投递已使卡片前移，交棒后网页未移回，随后运行时正常回收。
		owner.column = "in_progress";
		owner.session = buildSession({ conversationSessionId: creator.taskId });
		for (let minute = 106; minute <= 180; minute++) {
			now = NOW + minute * MINUTE;
			if (minute === 166) {
				owner.session = buildSession({
					conversationSessionId: creator.taskId,
					liveness: "exited",
					reclaimedAt: now,
					exitCode: 143,
				});
			}
			expect(await loop.tickNow()).toBe("completed");
		}
		expect((await loop.listPendingItems()).filter((i) => i.subject.taskId === owner.taskId)).toEqual([]);
	} finally {
		await loop.stop();
	}
});

it("采样间崩溃仍通报已显式监督的会话，正常空闲回收不混入中断摘要", async () => {
	const store = createDispatchedWorkMonitoringStore(tmp.path);
	await subscribeCreatorSide(tmp.path, NOW - 2 * HOUR);
	const send = vi.fn(async (_m: CreatorMessage) => {});
	const channels = { enqueue: send, alert: vi.fn(async () => {}) };
	let now = NOW - HOUR;
	let tasks = [child, parent];
	const observe = () => buildObservation({ tasks, observedAt: now });
	const loop = createDispatchedWorkMonitoringLoop({
		store,
		runtimeProcessInstanceId: "isolated",
		now: () => now,
		observe: async () => observe(),
	});
	await loop.tickNow();
	await deliverNotifications(tmp.path, observe(), await loop.listPendingItems(), channels);
	for (let n = 0; n < 3; n++) {
		now += 15 * MINUTE;
		tasks = [
			buildTask({
				creator,
				session: buildSession({
					incarnationId: String(n),
					liveness: "failed",
					exitCode: 1,
					endedSinceAt: now - 12 * MINUTE,
				}),
			}),
			buildTask({
				creator,
				taskId: "other",
				session: buildSession({
					conversationSessionId: "other",
					liveness: "exited",
					reclaimedAt: NOW - 59 * MINUTE,
				}),
			}),
			parent,
		];
		await loop.tickNow();
		const items = await loop.listPendingItems();
		expect(items.map((i) => i.facts.variant)).toContain("ended_in_error");
		expect(items.map((i) => i.facts.variant)).not.toContain("reclaimed_while_waiting_for_user");
		await deliverNotifications(tmp.path, observe(), items, channels);
	}
	expect(send.mock.calls.length).toBeGreaterThan(0);
	expect(send.mock.calls.every(([m]) => m.taskId === creator.taskId && m.attemptId === "side")).toBe(true);
	await loop.stop();
});
it("重复读取旧失败回执，后续不同内容成功都不会再次投递原事件", async () => {
	const { events, send } = await replay();
	const d = receipt(events[0] as CreatorMessage, NOW);
	await send(NOW + 30 * MINUTE, [d]);
	await send(NOW + HOUR, [
		d,
		{ ...d, idempotencyKey: "different", contentDigest: "different", status: "delivered_and_submit_confirmed" },
	]);
	expect(events).toHaveLength(2);
});
it("已撤销的结果投递不会被当作新的未送达消息", () => {
	const o = buildObservation({
		tasks: [child],
		executions: [buildExecution({ cancelled: true, resultDelivery: "known_not_submitted" })],
	});
	expect(MONITORING_RULES.find((r) => r.id === "message_not_delivered")?.evaluate(o)).toEqual([]);
});

it("常见限额提示整卡剥离，认证模块名与测试通过率不阻塞", () => {
	for (const value of [
		"You've hit your limit · resets 10pm",
		"You've hit your session limit · resets 3pm",
		"5-hour limit reached",
		"weekly limit reached",
		"本周上限已到，周四重置",
		"余额不足",
		"\\u914d\\u989d 5",
	]) {
		expect(safeForMonitoring(value)).toBe(false);
		expect(patrolMaterial({ ...card, assistant: value })).not.toHaveProperty("progress");
	}
	expect(safeForMonitoring("auth-token-service 的 token 解析测试已通过，覆盖率 98%")).toBe(true);
});

it("巡查区分新证据、同次重复、离场和短暂断网，恢复后再次报警", async () => {
	const remote = { ...card, workspaceId: "123456789012~project" };
	let cards = [card, remote];
	let gaps: string[] = [];
	const run = vi.fn(async (prompt: string) => {
		const runId = prompt.match(/"runId":"([^"]+)"/u)?.[1];
		return {
			status: "ok" as const,
			raw: JSON.stringify({ runId, results: cards.map((_, i) => ({ card: String(i + 1), conclusion: "blocked" })) }),
		};
	});
	const deps = {
		directory: tmp.path,
		warn: vi.fn(),
		owns: async () => true,
		collect: async () => ({ cards, gaps }),
		run,
	};
	const patrol = createPatrol(deps);
	const tick = async (n: number) => {
		const o = observe(NOW + n * HOUR);
		await patrol.tick(o, []);
		return patrol.findings(o);
	};
	const a = await tick(0);
	expect(a).toHaveLength(2);
	expect((await tick(1))[0]?.occurrenceKey).toEqual(a[0]?.occurrenceKey);
	cards = [{ ...card, assistantAt: NOW + 2 * HOUR }];
	gaps = ["123456789012"];
	const b = await tick(2);
	expect(b).toHaveLength(3);
	expect(b.find((f) => f.workspaceId === WORKSPACE)?.occurrenceKey).not.toEqual(a[0]?.occurrenceKey);
	const gap = b.find((f) => f.ruleId === "patrol_failure");
	gaps = [];
	expect(await tick(3)).toHaveLength(1);
	gaps = ["123456789012"];
	expect((await tick(4)).find((f) => f.ruleId === "patrol_failure")?.occurrenceKey).not.toEqual(gap?.occurrenceKey);
	await patrol.stop();
	const restored = createPatrol(deps);
	expect((await restored.read(observe(NOW + 5 * HOUR))).findings).toHaveLength(2);
	gaps = [];
	cards = [];
	await restored.tick(buildObservation({ observedAt: NOW + 5 * HOUR }), []);
	expect(restored.findings(observe(NOW + 5 * HOUR))).toHaveLength(0);
	await saveMonitorState(tmp.path, "patrol.json", null);
	expect(await restored.read(observe(NOW + 6 * HOUR))).toMatchObject({
		readable: false,
		findings: [{ ruleId: "monitor_storage" }],
	});
	await restored.stop();
});

it("本机没有卡仍能查配对实例，一轮可检查超过 24 张等待卡", async () => {
	const cards = Array.from({ length: 80 }, (_, i) => ({
		...card,
		taskId: String(i),
		workspaceId: "123456789012~project",
		assistant: "完成".repeat(300),
	}));
	const run = vi.fn(async (prompt: string) => {
		const runId = prompt.match(/"runId":"([^"]+)"/u)?.[1];
		return {
			status: "ok" as const,
			raw: JSON.stringify({ runId, results: cards.map((_, i) => ({ card: String(i + 1), conclusion: "done" })) }),
		};
	});
	const patrol = createPatrol({
		directory: tmp.path,
		warn: vi.fn(),
		owns: async () => true,
		collect: async () => ({ cards, gaps: [] }),
		hasPeers: async () => true,
		run,
	});
	const o = buildObservation();
	await patrol.tick(o, []);
	expect(patrol.findings(o)).toHaveLength(80);
	await patrol.stop();
});

it("无本地发送卡的跨设备失败仍报给人，成功只能消除同文同目标", () => {
	const row = {
		instanceId: "123456789012",
		workspaceId: "remote",
		taskId: "dest",
		preparedAt: NOW - 100,
		updatedAt: NOW - 50,
		status: "failed",
		promptSha256: "ab",
		actorHash: "user",
		id: "a",
	};
	const evaluate = (digest: string) =>
		MONITORING_RULES.find((r) => r.id === "message_not_delivered")?.evaluate(
			buildObservation({
				outbound: [
					row,
					{ ...row, preparedAt: NOW, updatedAt: NOW, promptSha256: digest, status: "delivered", id: "b" },
				],
			}),
		);
	expect(evaluate("cd")).toMatchObject([{ taskId: null, confidence: "certain" }]);
	expect(evaluate("ab")).toEqual([]);
});

it("正常停机中断巡查会清掉未完成标识，重启后不算崩溃", async () => {
	let ready: () => void = () => {};
	const started = new Promise<void>((r) => {
		ready = r;
	});
	const patrol = createPatrol({
		directory: tmp.path,
		warn: vi.fn(),
		owns: async () => true,
		collect: async () => ({ cards: [card], gaps: [] }),
		run: async (_prompt, signal) => {
			ready();
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			return { status: "failed", raw: "" };
		},
	});
	const flight = patrol.tick(observe(NOW), []);
	await started;
	await patrol.stop();
	await flight;
	expect(JSON.parse(readFileSync(join(tmp.path, "patrol.json"), "utf8"))).toMatchObject({
		running: null,
		at: null,
		streak: 0,
		failures: 0,
	});
});

it("常见错误码和限额说明被剥离，普通用例数和时间不被误拦", () => {
	for (const text of [
		"insufficient_quota",
		"quota_exceeded",
		"usage_limit_reached",
		"You've reached your usage cap",
		"out of credits",
		"out of quota",
		"You're out of extra usage",
	]) {
		expect(safeForMonitoring(text)).toBe(false);
	}
	for (const text of [
		"caused 2 errors",
		"refused 403 ",
		"paused 10 minutes",
		"reused 3 fixtures",
		"used 2 files",
		"remaining 3 tests",
		"剩余3个用例待修",
		"已用 2 秒完成",
		"内存消耗50MB",
		"重置了2个状态",
		"重置检查点",
	])
		expect(safeForMonitoring(text)).toBe(true);
});

it("等待全部离场后不再积累连续失败；对端重新活动时保留未核销的承诺", async () => {
	const remote = { ...card, workspaceId: "123456789012~project" };
	const id = JSON.stringify([remote.workspaceId, remote.taskId, remote.createdAt, remote.sessionId]);
	let phase = 0;
	const collect = vi.fn(async () => ({
		cards: phase === 3 ? [] : [remote],
		gaps: [],
		active: phase === 3 ? [id] : [],
	}));
	const run = vi.fn(async (prompt: string) => {
		const runId = prompt.match(/"runId":"([^"]+)"/u)?.[1];
		if (!phase)
			return {
				status: "ok" as const,
				raw: JSON.stringify({ runId, results: [{ card: "1", conclusion: "waiting" }] }),
			};
		return { status: "failed" as const, raw: "" };
	});
	const patrol = createPatrol({ directory: tmp.path, owns: async () => true, collect, run, warn: vi.fn() });
	for (phase = 0; phase < 4; phase++) await patrol.tick(observe(NOW + phase * HOUR), []);
	expect(JSON.parse(readFileSync(join(tmp.path, "patrol.json"), "utf8"))).toMatchObject({
		streak: 0,
		failures: 2,
		since: null,
		window: [{ conclusion: "waiting" }],
	});
	expect(run).toHaveBeenCalledTimes(3);
	await patrol.stop();
});

it("超大一轮按字节预算轮转且保持同一覆盖缺口的起始时间", async () => {
	const cards = Array.from({ length: 256 }, (_, i) => ({
		...card,
		taskId: "a".repeat(120) + i,
		assistant: "进".repeat(600),
		progress: "文".repeat(240),
	}));
	const seen = new Set<string>();
	const patrol = createPatrol({
		directory: tmp.path,
		owns: async () => true,
		collect: async () => ({ cards, gaps: [] }),
		warn: vi.fn(),
		run: async (prompt) => {
			const runId = prompt.match(/"runId":"([^"]+)"/u)?.[1];
			const data = JSON.parse(prompt.slice(prompt.lastIndexOf("材料 ") + 3)) as {
				cards: { card: string; taskId: string }[];
			};
			for (const c of data.cards) seen.add(c.taskId);
			return {
				status: "ok",
				raw: JSON.stringify({ runId, results: data.cards.map((c) => ({ card: c.card, conclusion: "unknown" })) }),
			};
		},
	});
	const start = observe(NOW);
	await patrol.tick(start, []);
	expect(seen.size).toBeGreaterThan(0);
	expect(seen.size).toBeLessThan(256);
	const first = patrol.findings(start)[0]?.occurrenceKey;
	for (const i of [1, 2]) await patrol.tick(observe(NOW + i * HOUR), []);
	expect(seen.size).toBe(256);
	expect(patrol.findings(start)[0]).toMatchObject({ occurrenceKey: first, facts: { variant: "full" } });
	await patrol.stop();
});

it("175 项报告按本轮编号还原相似的稳定键，重复和遗漏均不能部分采纳", () => {
	const runId = randomUUID();
	const keys = Array.from({ length: 175 }, (_, i) => `99f${i.toString(16).padStart(13, "0")}`);
	const results = keys.map((_, i) => ({ card: String(i + 1), conclusion: "waiting" })).reverse();
	const parse = () => validateReport(JSON.stringify({ runId, results }), runId, keys);
	expect(parse()).toEqual({
		report: { runId, results: keys.map((card) => ({ card, conclusion: "waiting" })).reverse() },
	});
	results.pop();
	expect(parse()).toEqual({ failure: "missing_card" });
	results.push({ card: "175", conclusion: "done" });
	expect(parse()).toEqual({ failure: "duplicate_card" });
	const full = Array.from({ length: 256 }, (_, i) => String(i + 1));
	expect(
		validateReport(
			JSON.stringify({ runId, results: [...full, "1", "2"].map((card) => ({ card, conclusion: "unknown" })) }),
			runId,
			full,
		),
	).toEqual({ failure: "duplicate_card" });
	expect(validateReport("", runId, keys)).toEqual({ failure: "empty" });
	expect(validateReport("{}", runId, keys)).toEqual({ failure: "invalid_report" });
});

it("保留无正文失败的阶段，避免将超时、空回答和进程异常混为一谈", async () => {
	let i = 0;
	const patrol = createPatrol({
		directory: tmp.path,
		warn: vi.fn(),
		owns: async () => true,
		collect: async () => {
			if (!i) throw new Error("private");
			return { cards: [card], gaps: [] };
		},
		run: async () => ({ status: i === 1 ? "ok" : i === 2 ? "failed" : "timeout", raw: "" }),
	});
	for (const failure of ["collection", "empty", "failed", "timeout"]) {
		await patrol.tick(observe(NOW + i * HOUR), []);
		i++;
		const stored = JSON.parse(readFileSync(join(tmp.path, "patrol-runs", `${i}.json`), "utf8"));
		expect(stored).toMatchObject({ report: null, raw: "", failure });
	}
	await patrol.stop();
});

it("自动部署缺证按项目、候选和落地集合去重，缺样本不消警，只提醒用户", async () => {
	const channels = { enqueue: vi.fn(), alert: vi.fn() };
	const store = createInMemoryMonitoringStore();
	let now = NOW;
	const sample = {
		repositoryKey: "repo",
		workspaceId: WORKSPACE,
		candidate: "f".repeat(40),
		missing: ["a".repeat(40), "b".repeat(40)],
		checkedAtEpochMs: NOW,
	};
	let records = [sample];
	const observe = () => buildObservation({ observedAt: now, deployFollow: { complete: false, records } });
	const loop = createDispatchedWorkMonitoringLoop({
		store,
		runtimeProcessInstanceId: "local",
		now: () => now,
		observe: async () => observe(),
		tickIntervalMs: 11 * MINUTE,
	});
	await deliverNotifications(tmp.path, buildObservation({ observedAt: NOW + MINUTE }), [], channels);
	now += 2 * MINUTE;
	async function tick() {
		expect(await loop.tickNow()).toBe("completed");
		await deliverNotifications(tmp.path, observe(), store.items, channels);
		now += 11 * MINUTE;
	}
	await tick();
	await tick();
	expect(channels.alert).toHaveBeenCalledTimes(1);
	expect(channels.alert).toHaveBeenCalledWith(expect.stringContaining("自动部署暂停"));
	expect(store.items).toMatchObject([
		{ status: "open", subject: { workspaceId: WORKSPACE, taskId: null }, occurrenceCount: 1 },
	]);
	records = [{ ...sample, repositoryKey: "different", workspaceId: "other", missing: [] }];
	await tick();
	await tick();
	expect(store.items[0]?.status).toBe("unknown");
	records = [{ ...sample, workspaceId: "new-anchor" }];
	await tick();
	expect(store.items).toHaveLength(1);
	expect(store.items[0]?.subject.workspaceId).toBe("new-anchor");
	expect(channels.alert).toHaveBeenCalledTimes(1);
	records = [{ ...sample, missing: ["a".repeat(40)] }];
	await tick();
	expect(channels.alert).toHaveBeenCalledTimes(2);
	records = [{ ...sample, candidate: "e".repeat(40), missing: ["a".repeat(40)] }];
	await tick();
	expect(channels.alert).toHaveBeenCalledTimes(3);
	now -= 6 * MINUTE;
	records = [{ ...sample, candidate: "e".repeat(40) }];
	await tick();
	expect(channels.alert).toHaveBeenCalledTimes(3);
	records = [{ ...sample, workspaceId: "new-anchor", missing: [] }];
	await tick();
	expect(channels.alert).toHaveBeenCalledTimes(3);
	await tick();
	expect(store.items[0]?.status).toBe("closed");
	expect(channels.enqueue).not.toHaveBeenCalled();
	await loop.stop();
});

it("旧观察窗带连续失败、无失败原因时仍能按稳定键继续巡查", async () => {
	const key = patrolCardKey(card);
	await saveMonitorState(tmp.path, "patrol.json", {
		at: NOW - HOUR,
		running: null,
		attempts: 3,
		failures: 2,
		streak: 2,
		timeouts: 0,
		since: NOW - 2 * HOUR,
		window: [
			{ ...card, card: key, evidenceKey: "old", runId: randomUUID(), at: NOW - 3 * HOUR, conclusion: "waiting" },
		],
		cursor: 0,
		full: null,
		gaps: [],
	});
	const run = vi.fn(async (prompt: string) => ({
		status: "ok" as const,
		raw: report(prompt.match(/"runId":"([^"]+)"/u)?.[1] ?? "", "resolved"),
	}));
	const patrol = createPatrol({
		directory: tmp.path,
		warn: vi.fn(),
		owns: async () => true,
		collect: async () => ({ cards: [card], gaps: [] }),
		run,
	});
	await patrol.tick(observe(NOW), []);
	expect(run.mock.calls[0]?.[0]).toContain('"window":[{"card":"1","conclusion":"waiting"');
	expect(JSON.parse(readFileSync(join(tmp.path, "patrol.json"), "utf8"))).toMatchObject({
		streak: 0,
		failures: 2,
		window: [],
	});
	await patrol.stop();
});
