// 隔离验收：建卡来源与工作监控通知资格分离。
// 全部数据均为隔离自造夹具，落盘仅在临时目录，不触碰真实 HOME 或真实会话。

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDispatchedWorkMonitoringLoop } from "../../../src/dispatched-work-monitoring/monitoring-loop";
import { createDispatchedWorkMonitoringStore } from "../../../src/dispatched-work-monitoring/monitoring-store";
import {
	type CreatorMessage,
	deliverNotifications,
	isMonitoringBatchAuthorizedBySubscriptions,
} from "../../../src/dispatched-work-monitoring/notifications";
import {
	MONITORING_UNSUBSCRIBED_CANCELLATION_FAILURE_NOTE,
	type MonitoringObservation,
	type ObservedDelivery,
} from "../../../src/dispatched-work-monitoring/observation";
import type { PendingItem } from "../../../src/dispatched-work-monitoring/pending-item";
import { reconcileFindingsIntoPendingItems } from "../../../src/dispatched-work-monitoring/reconcile-findings";
import {
	MONITORING_SUBSCRIPTIONS_FORMAT_VERSION,
	type MonitoringSupervisionSubscription,
	saveMonitoringSubscriptions,
} from "../../../src/dispatched-work-monitoring/subscriptions";
import { createTempDir } from "../../utilities/temp-dir";
import {
	buildDelivery,
	buildFinding,
	buildObservation,
	buildSession,
	buildTask,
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

const mainCreator = {
	...ORCHESTRATOR,
	conversationSessionId: ORCHESTRATOR.taskId,
	conversationSessionRole: "main",
} as const;

const sideCreator = {
	...ORCHESTRATOR,
	conversationSessionId: "orch1-side",
	conversationSessionRole: "side",
} as const;

function onlineCreatorTask(overrides: Partial<ReturnType<typeof buildTask>> = {}) {
	return buildTask({
		taskId: ORCHESTRATOR.taskId,
		taskCreatedAt: ORCHESTRATOR.taskCreatedAt,
		creator: { kind: "user" },
		stoppedSessionIds: [],
		liveSideSessionIds: ["orch1-side"],
		session: buildSession({
			conversationSessionId: ORCHESTRATOR.taskId,
			liveness: "live",
			turnOwner: "user",
			userTurnKind: "review",
			explicitlyStopped: false,
		}),
		...overrides,
	});
}

async function writeSubs(subscriptions: readonly MonitoringSupervisionSubscription[]) {
	await saveMonitoringSubscriptions(tmp.path, {
		formatVersion: MONITORING_SUBSCRIPTIONS_FORMAT_VERSION,
		subscriptions: [...subscriptions],
	});
}

function makeTaskSub(input: {
	id: string;
	recipientTaskId?: string;
	recipientTaskCreatedAt?: number;
	recipientSessionId: string;
	recipientRole: "main" | "side";
	targetTaskId: string;
	targetTaskCreatedAt?: number;
	subscribedAt: number;
}): MonitoringSupervisionSubscription {
	return {
		id: input.id,
		recipient: {
			workspaceId: WORKSPACE,
			taskId: input.recipientTaskId ?? ORCHESTRATOR.taskId,
			taskCreatedAt: input.recipientTaskCreatedAt ?? ORCHESTRATOR.taskCreatedAt,
			conversationSessionId: input.recipientSessionId,
			conversationSessionRole: input.recipientRole,
		},
		scope: {
			kind: "task",
			workspaceId: WORKSPACE,
			taskId: input.targetTaskId,
			taskCreatedAt: input.targetTaskCreatedAt ?? NOW - 4 * HOUR,
		},
		subscribedAt: input.subscribedAt,
		note: null,
	};
}

function makeItem(input: {
	id: string;
	taskId: string;
	taskCreatedAt?: number;
	detectedAt?: number;
	earliestSignAt?: number;
	ruleId?: string;
	occurrenceKey?: string;
	facts?: Record<string, string | number | boolean | null>;
}): PendingItem {
	const at = input.detectedAt ?? NOW;
	const result = reconcileFindingsIntoPendingItems({
		items: [],
		observedAt: at,
		findings: [
			buildFinding({
				ruleId: input.ruleId ?? "publication_pending",
				mergeKey: `${input.ruleId ?? "publication_pending"}:${WORKSPACE}:${input.taskId}`,
				occurrenceKey: input.occurrenceKey ?? `occ-${input.id}`,
				taskId: input.taskId,
				taskCreatedAt: input.taskCreatedAt ?? NOW - 4 * HOUR,
				conversationSessionId: input.taskId,
				earliestSignAt: input.earliestSignAt ?? at,
				facts: input.facts ?? { variant: "prepared_not_published" },
			}),
		],
		evaluatedRules: [
			{
				ruleId: input.ruleId ?? "publication_pending",
				originIncidentCode: "publication-wait-indistinguishable-from-stall",
				requiredScopes: ["tasks", "publications"],
				succeeded: true,
				absenceClosePolicy: { kind: "consecutive_ticks", ticks: 2 },
			},
		],
		instanceId: "isolated-test",
		absentTickCountByItemId: new Map(),
		gaps: [],
		createItemId: () => input.id,
	});
	const created = result.items[0];
	if (!created) throw new Error("测试条目生成失败");
	return created;
}

function failedReceipt(m: CreatorMessage, at: number, overrides: Partial<ObservedDelivery> = {}): ObservedDelivery {
	return buildDelivery({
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
}

describe("显式监督订阅边界与验收场景", () => {
	it("隔离复现：未订阅的在线创建会话对「发布等待后自动关闭」「空闲回收/会话中断」及对照发布阻塞均零投递，条目仍可查且用户通知照常", async () => {
		const store = createDispatchedWorkMonitoringStore(tmp.path);
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const channels = { enqueue, alert };

		const creatorCard = onlineCreatorTask();
		// 独立子卡 A：复现先触发「发布仍在等待」随后自动关闭，再进入等用户审核的正常空闲回收（以及无正常空闲回收证据时的退化对照）。
		let independentTask = buildTask({
			taskId: "indep-a",
			creator: mainCreator,
			session: buildSession({
				conversationSessionId: "indep-a",
				liveness: "live",
				turnOwner: "user",
				userTurnKind: "review",
			}),
		});
		// 对照卡 B：仍然成立的发布阻塞（等待网页确认）。
		const blockedTask = buildTask({
			taskId: "blocked-b",
			creator: mainCreator,
			session: buildSession({
				conversationSessionId: "blocked-b",
				liveness: "live",
				turnOwner: "user",
				userTurnKind: "review",
			}),
		});
		// 即使为创建方登记了模型/agent 约定，也不能被当成通知订阅。
		const expectedModels = [
			{
				creatorWorkspaceId: WORKSPACE,
				creatorTaskId: ORCHESTRATOR.taskId,
				creatorTaskCreatedAt: ORCHESTRATOR.taskCreatedAt,
				expectedModelByAgentId: { claude: "claude-opus-4-6" },
				expectedAgentIds: ["codex"],
			},
		];

		let now = NOW - HOUR;
		let pendingPublications: MonitoringObservation["pendingPublications"] = [];
		const makeObs = () =>
			buildObservation({
				observedAt: now,
				tasks: [creatorCard, independentTask, blockedTask],
				pendingPublications,
				expectedModels,
			});

		const loop = createDispatchedWorkMonitoringLoop({
			store,
			runtimeProcessInstanceId: "isolated",
			now: () => now,
			observe: async () => makeObs(),
		});

		try {
			// 初始化通知通道水位。
			await loop.tickNow();
			await deliverNotifications(tmp.path, makeObs(), await loop.listPendingItems(), channels);

			// 场景 1：独立卡出现发布候选等待 + 对照卡出现网页确认阻塞。
			now = NOW;
			pendingPublications = [
				{
					workspaceId: WORKSPACE,
					taskId: "indep-a",
					candidateCommit: "a".repeat(40),
					pendingSinceAt: NOW - 35 * MINUTE,
					waitingFor: "unknown",
				},
				{
					workspaceId: WORKSPACE,
					taskId: "blocked-b",
					candidateCommit: "b".repeat(40),
					pendingSinceAt: NOW - 5 * MINUTE,
					waitingFor: "web_confirmation",
				},
			];
			await loop.tickNow();
			let items = await loop.listPendingItems();
			expect(
				items.filter(
					(i) => i.status === "open" && i.source.kind === "rule" && i.source.ruleId === "publication_pending",
				),
			).toHaveLength(2);
			await deliverNotifications(tmp.path, makeObs(), items, channels);
			// 未订阅的在线创建会话零投递，用户通知照常发出。
			expect(enqueue).not.toHaveBeenCalled();
			expect(alert.mock.calls.some(([text]) => text.includes("发布仍在等待"))).toBe(true);

			// 独立卡发布候选消失两拍后自动关闭；对照卡仍保持 open。
			pendingPublications = pendingPublications.filter((p) => p.taskId === "blocked-b");
			for (const step of [1, 2]) {
				now = NOW + step * MINUTE;
				await loop.tickNow();
				await deliverNotifications(tmp.path, makeObs(), await loop.listPendingItems(), channels);
			}
			items = await loop.listPendingItems();
			expect(
				items.find(
					(i) =>
						i.subject.taskId === "indep-a" &&
						i.source.kind === "rule" &&
						i.source.ruleId === "publication_pending",
				)?.status,
			).toBe("closed");
			expect(
				items.find(
					(i) =>
						i.subject.taskId === "blocked-b" &&
						i.source.kind === "rule" &&
						i.source.ruleId === "publication_pending",
				)?.status,
			).toBe("open");
			// 约定模型/agent 规则仍照常发现并保留可查询条目，但不作为通知订阅向创建方投递。
			expect(
				items.some(
					(i) =>
						i.subject.taskId === "indep-a" &&
						i.source.kind === "rule" &&
						i.source.ruleId === "model_or_effort_mismatch" &&
						i.status === "open",
				),
			).toBe(true);

			// 场景 2a：独立卡完成交回等用户审核时正常空闲回收（3d8d1583 保护：不产生会话中断条目）。
			now = NOW + 20 * MINUTE;
			independentTask = buildTask({
				taskId: "indep-a",
				creator: mainCreator,
				session: buildSession({
					conversationSessionId: "indep-a",
					liveness: "exited",
					userTurnKind: "review",
					exitCode: 143,
					reclaimedAt: now - 12 * MINUTE,
					reclaimedAfterIdle: true,
				}),
			});
			await loop.tickNow();
			items = await loop.listPendingItems();
			expect(
				items.some(
					(i) =>
						i.subject.taskId === "indep-a" &&
						i.source.kind === "rule" &&
						i.source.ruleId === "session_gone_while_in_progress",
				),
			).toBe(false);
			await deliverNotifications(tmp.path, makeObs(), items, channels);
			expect(enqueue).not.toHaveBeenCalled();

			// 场景 2b：即使发生无法证明正常空闲回收的会话退出（产生可查询条目），未订阅创建会话仍零投递。
			now = NOW + 35 * MINUTE;
			independentTask = buildTask({
				taskId: "indep-a",
				creator: mainCreator,
				session: buildSession({
					conversationSessionId: "indep-a",
					liveness: "exited",
					userTurnKind: "review",
					exitCode: 143,
					reclaimedAt: now - 12 * MINUTE,
					reclaimedAfterIdle: false,
				}),
			});
			await loop.tickNow();
			items = await loop.listPendingItems();
			const sessionItem = items.find(
				(i) =>
					i.subject.taskId === "indep-a" &&
					i.source.kind === "rule" &&
					i.source.ruleId === "session_gone_while_in_progress",
			);
			expect(sessionItem?.status).toBe("open");
			await deliverNotifications(tmp.path, makeObs(), items, channels);
			expect(enqueue).not.toHaveBeenCalled();
			expect(alert.mock.calls.some(([text]) => text.includes("会话已回收，卡仍在进行中"))).toBe(true);

			// 对照：显式监督会话订阅对照卡 blocked-b 之后，对新发现的发布阻塞按范围收到一次、不重复。
			const subAt = NOW + 40 * MINUTE;
			await writeSubs([
				makeTaskSub({
					id: "sub-blocked-b",
					recipientSessionId: ORCHESTRATOR.taskId,
					recipientRole: "main",
					targetTaskId: "blocked-b",
					subscribedAt: subAt,
				}),
			]);
			// 已在订阅前发现的历史条目（detectedAt = NOW < subAt）不会在刚订阅时一次补发。
			now = NOW + 41 * MINUTE;
			await loop.tickNow();
			await deliverNotifications(tmp.path, makeObs(), await loop.listPendingItems(), channels);
			expect(enqueue).not.toHaveBeenCalled();

			// 对照卡出现订阅后的新一次阻塞发生（新 candidateCommit）→ 显式监督会话收到一次且后续不重复。
			now = NOW + 45 * MINUTE;
			pendingPublications = [
				{
					workspaceId: WORKSPACE,
					taskId: "blocked-b",
					candidateCommit: "c".repeat(40),
					pendingSinceAt: NOW + 42 * MINUTE,
					waitingFor: "web_confirmation",
				},
			];
			await loop.tickNow();
			items = await loop.listPendingItems();
			await deliverNotifications(tmp.path, makeObs(), items, channels);
			expect(enqueue).toHaveBeenCalledTimes(1);
			expect(enqueue.mock.calls[0]?.[0]).toMatchObject({
				taskId: ORCHESTRATOR.taskId,
				attemptId: ORCHESTRATOR.taskId,
			});
			expect(enqueue.mock.calls[0]?.[0]?.text).toContain("blocked-b 发布仍在等待");
			expect(enqueue.mock.calls[0]?.[0]?.text).not.toContain("indep-a");

			// 下一拍与半小时后不再重复发送同一摘要。
			now = NOW + 80 * MINUTE;
			await deliverNotifications(tmp.path, makeObs(), items, channels);
			expect(enqueue).toHaveBeenCalledTimes(1);
		} finally {
			await loop.stop();
		}
	});

	it("取消订阅后不再重试、离线退回后退订不再恢复投递、预写让位后退订不再补发，且重新订阅不补发历史噪音", async () => {
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const channels = { enqueue, alert };
		const owner = onlineCreatorTask();
		const child = buildTask({ taskId: "card-r", creator: mainCreator });
		const item1 = makeItem({ id: "item-1", taskId: "card-r", detectedAt: NOW });

		await writeSubs([
			makeTaskSub({
				id: "sub-1",
				recipientSessionId: ORCHESTRATOR.taskId,
				recipientRole: "main",
				targetTaskId: "card-r",
				subscribedAt: NOW,
			}),
		]);
		const tick = (at: number, items: readonly PendingItem[], obs: Partial<MonitoringObservation> = {}, extra = {}) =>
			deliverNotifications(tmp.path, buildObservation({ observedAt: at, tasks: [owner, child], ...obs }), items, {
				...channels,
				...extra,
			});

		// 1. 首次发件失败 → 冷却期内取消订阅 → 30 分钟后不再重试。
		await tick(NOW, [item1]);
		expect(enqueue).toHaveBeenCalledTimes(1);
		const firstMsg = enqueue.mock.calls[0]?.[0] as CreatorMessage;
		expect(
			await isMonitoringBatchAuthorizedBySubscriptions(tmp.path, {
				workspaceId: WORKSPACE,
				conversationSessionId: ORCHESTRATOR.taskId,
				idempotencyKey: firstMsg.idempotencyKey,
			}),
		).toBe("authorized");

		await writeSubs([]);
		expect(
			await isMonitoringBatchAuthorizedBySubscriptions(tmp.path, {
				workspaceId: WORKSPACE,
				conversationSessionId: ORCHESTRATOR.taskId,
				idempotencyKey: firstMsg.idempotencyKey,
			}),
		).toBe("unauthorized");

		await tick(NOW + 31 * MINUTE, [item1], { deliveries: [failedReceipt(firstMsg, NOW)] });
		expect(enqueue).toHaveBeenCalledTimes(1);

		// 2. 退订期间新发现的历史条目 item-noise，之后重新订阅也不补发 item-1 和 item-noise。
		const noiseItem = makeItem({ id: "item-noise", taskId: "card-r", detectedAt: NOW + 40 * MINUTE });
		await tick(NOW + 40 * MINUTE, [item1, noiseItem]);
		expect(enqueue).toHaveBeenCalledTimes(1);

		const resubAt = NOW + 50 * MINUTE;
		await writeSubs([
			makeTaskSub({
				id: "sub-2",
				recipientSessionId: ORCHESTRATOR.taskId,
				recipientRole: "main",
				targetTaskId: "card-r",
				subscribedAt: resubAt,
			}),
		]);
		await tick(NOW + 51 * MINUTE, [item1, noiseItem]);
		expect(enqueue).toHaveBeenCalledTimes(1);

		// 重新订阅后真正新发现的事项 item-fresh 正常送达。
		const freshItem = makeItem({ id: "item-fresh", taskId: "card-r", detectedAt: NOW + 65 * MINUTE });
		await tick(NOW + 65 * MINUTE, [item1, noiseItem, freshItem]);
		expect(enqueue).toHaveBeenCalledTimes(2);
		expect(enqueue.mock.calls[1]?.[0]?.text).toContain("（item-fresh）");
		expect(enqueue.mock.calls[1]?.[0]?.text).not.toMatch(/（item-1）|（item-noise）/u);

		// 3. 即使在下一拍清扫前瞬间退订并重订（新 subscribedAt 更晚），旧批次也不会被重订复活。
		const freshMsg = enqueue.mock.calls[1]?.[0] as CreatorMessage;
		await writeSubs([]);
		await writeSubs([
			makeTaskSub({
				id: "sub-3",
				recipientSessionId: ORCHESTRATOR.taskId,
				recipientRole: "main",
				targetTaskId: "card-r",
				subscribedAt: NOW + 70 * MINUTE,
			}),
		]);
		await tick(NOW + 100 * MINUTE, [freshItem], {
			deliveries: [failedReceipt(freshMsg, NOW + 65 * MINUTE, { failureReason: "session_ended_before_delivery" })],
		});
		expect(enqueue).toHaveBeenCalledTimes(2);

		// 4. 预写后让位，接手前退订 → 接任者不补发。
		const prewriteItem = makeItem({ id: "item-prewrite", taskId: "card-r", detectedAt: NOW + 135 * MINUTE });
		const stateFile = join(tmp.path, "notifications.json");
		const beforePrewrite = readFileSync(stateFile, "utf8");
		await tick(
			NOW + 135 * MINUTE,
			[prewriteItem],
			{},
			{
				owns: async () => readFileSync(stateFile, "utf8") === beforePrewrite,
			},
		);
		expect(enqueue).toHaveBeenCalledTimes(2);
		await writeSubs([]);
		await tick(NOW + 136 * MINUTE, [prewriteItem]);
		expect(enqueue).toHaveBeenCalledTimes(2);
	});

	it("同批混合订阅：仅投递已订阅子集；部分退订后重建批次不含退订项；多名监督方独立去重互不屏蔽", async () => {
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const channels = { enqueue, alert };

		const orch1 = onlineCreatorTask();
		const orch2 = buildTask({
			taskId: "orch2",
			taskCreatedAt: ORCHESTRATOR.taskCreatedAt,
			creator: { kind: "user" },
			stoppedSessionIds: [],
			liveSideSessionIds: ["orch2-side"],
			session: buildSession({ conversationSessionId: "orch2", liveness: "live" }),
		});
		const taskA = buildTask({ taskId: "task-a", creator: mainCreator });
		const taskB = buildTask({ taskId: "task-b", creator: mainCreator });
		const taskC = buildTask({ taskId: "task-c", creator: mainCreator });
		const tasks = [orch1, orch2, taskA, taskB, taskC];

		// orch1 订阅 task-a 与 task-b（未订阅 task-c）；orch2 侧会话仅订阅 task-a。
		const subA = makeTaskSub({
			id: "sub-a",
			recipientSessionId: ORCHESTRATOR.taskId,
			recipientRole: "main",
			targetTaskId: "task-a",
			subscribedAt: NOW,
		});
		const subB = makeTaskSub({
			id: "sub-b",
			recipientSessionId: ORCHESTRATOR.taskId,
			recipientRole: "main",
			targetTaskId: "task-b",
			subscribedAt: NOW,
		});
		const subOrch2A = makeTaskSub({
			id: "sub-orch2-a",
			recipientTaskId: "orch2",
			recipientSessionId: "orch2-side",
			recipientRole: "side",
			targetTaskId: "task-a",
			subscribedAt: NOW,
		});
		await writeSubs([subA, subB, subOrch2A]);

		const itemA = makeItem({ id: "item-a", taskId: "task-a", detectedAt: NOW });
		const itemB = makeItem({ id: "item-b", taskId: "task-b", detectedAt: NOW });
		const itemC = makeItem({ id: "item-c", taskId: "task-c", detectedAt: NOW });
		const items = [itemA, itemB, itemC];

		await deliverNotifications(tmp.path, buildObservation({ observedAt: NOW, tasks }), items, channels);
		expect(enqueue).toHaveBeenCalledTimes(2);
		const msgOrch1 = enqueue.mock.calls.find(([m]) => m.taskId === ORCHESTRATOR.taskId)?.[0];
		const msgOrch2 = enqueue.mock.calls.find(([m]) => m.taskId === "orch2")?.[0];
		expect(msgOrch1?.text).toContain("（item-a）");
		expect(msgOrch1?.text).toContain("（item-b）");
		expect(msgOrch1?.text).not.toContain("（item-c）");
		expect(msgOrch2?.attemptId).toBe("orch2-side");
		expect(msgOrch2?.text).toContain("（item-a）");
		expect(msgOrch2?.text).not.toMatch(/（item-b）|（item-c）/u);

		// 假设 orch1 的混合批次在排队等待时，orch1 取消了对 task-b 的订阅 → 投递前校验拦截整批。
		await writeSubs([subA, subOrch2A]);
		expect(
			await isMonitoringBatchAuthorizedBySubscriptions(tmp.path, {
				workspaceId: WORKSPACE,
				conversationSessionId: ORCHESTRATOR.taskId,
				idempotencyKey: msgOrch1?.idempotencyKey ?? "",
			}),
		).toBe("unauthorized");
		// orch2 的订阅完全不受影响。
		expect(
			await isMonitoringBatchAuthorizedBySubscriptions(tmp.path, {
				workspaceId: WORKSPACE,
				conversationSessionId: "orch2-side",
				idempotencyKey: msgOrch2?.idempotencyKey ?? "",
			}),
		).toBe("authorized");

		// 调度器在写入前以订阅失效取消混合批次；在 30 分钟冷却期内按真实 1 分钟节奏多次扫描，
		// 冷却结束后仍须正确重建并投递仍保持订阅的 item-a（回归 RVF F2）。
		const deliveries = [
			failedReceipt(msgOrch1 as CreatorMessage, NOW + 5 * MINUTE, {
				failureReason: "cancelled_before_delivery",
				failureDetail: MONITORING_UNSUBSCRIBED_CANCELLATION_FAILURE_NOTE,
			}),
			buildDelivery({
				source: msgOrch2?.source ?? "dispatched_work_monitor",
				targetTaskId: "orch2",
				targetConversationSessionId: "orch2-side",
				idempotencyKey: msgOrch2?.idempotencyKey ?? "",
				contentDigest: msgOrch2?.promptSha256 ?? "",
				status: "delivered_and_submit_confirmed",
				failureReason: null,
			}),
		];
		for (const minute of [6, 10, 20]) {
			await deliverNotifications(
				tmp.path,
				buildObservation({ observedAt: NOW + minute * MINUTE, tasks, deliveries }),
				items,
				channels,
			);
		}
		expect(enqueue).toHaveBeenCalledTimes(2);
		await deliverNotifications(
			tmp.path,
			buildObservation({ observedAt: NOW + 36 * MINUTE, tasks, deliveries }),
			items,
			channels,
		);
		expect(enqueue).toHaveBeenCalledTimes(3);
		const rebuilt = enqueue.mock.calls[2]?.[0];
		expect(rebuilt?.taskId).toBe(ORCHESTRATOR.taskId);
		expect(rebuilt?.idempotencyKey).not.toBe(msgOrch1?.idempotencyKey);
		expect(rebuilt?.text).toContain("（item-a）");
		expect(rebuilt?.text).not.toContain("（item-b）");
	});

	it("主侧会话严格隔离与离线恢复：订阅主会话不投侧会话、订阅侧会话不投主会话，离线不唤醒并在恢复后合并送达", async () => {
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const channels = { enqueue, alert };

		const childBySide = buildTask({ taskId: "child-side", creator: sideCreator });
		const childByMain = buildTask({ taskId: "child-main", creator: mainCreator });
		// 只为侧会话订阅其创建的任务。
		await writeSubs([
			{
				id: "sub-only-side",
				recipient: {
					workspaceId: WORKSPACE,
					taskId: ORCHESTRATOR.taskId,
					taskCreatedAt: ORCHESTRATOR.taskCreatedAt,
					conversationSessionId: "orch1-side",
					conversationSessionRole: "side",
				},
				scope: {
					kind: "created_by_task",
					creatorWorkspaceId: WORKSPACE,
					creatorTaskId: ORCHESTRATOR.taskId,
					creatorTaskCreatedAt: ORCHESTRATOR.taskCreatedAt,
					creatorConversationSessionId: "orch1-side",
				},
				subscribedAt: NOW,
				note: null,
			},
		]);

		const itemSide = makeItem({ id: "item-side", taskId: "child-side", detectedAt: NOW });
		const itemMain = makeItem({ id: "item-main", taskId: "child-main", detectedAt: NOW });

		// 侧会话不在线、主会话在线：绝不改投主会话。
		await deliverNotifications(
			tmp.path,
			buildObservation({
				observedAt: NOW,
				tasks: [onlineCreatorTask({ liveSideSessionIds: [] }), childBySide, childByMain],
			}),
			[itemSide, itemMain],
			channels,
		);
		expect(enqueue).not.toHaveBeenCalled();
		expect(alert).toHaveBeenCalledTimes(1);

		// 侧会话上线且主会话已 Stop：侧会话只收到自己作用域内的 child-side，不收 child-main。
		await deliverNotifications(
			tmp.path,
			buildObservation({
				observedAt: NOW + 5 * MINUTE,
				tasks: [
					onlineCreatorTask({
						liveSideSessionIds: ["orch1-side"],
						stoppedSessionIds: [ORCHESTRATOR.taskId],
						session: buildSession({
							conversationSessionId: ORCHESTRATOR.taskId,
							explicitlyStopped: true,
						}),
					}),
					childBySide,
					childByMain,
				],
			}),
			[itemSide, itemMain],
			channels,
		);
		expect(enqueue).toHaveBeenCalledTimes(1);
		expect(enqueue.mock.calls[0]?.[0]?.attemptId).toBe("orch1-side");
		expect(enqueue.mock.calls[0]?.[0]?.text).toContain("（item-side）");
		expect(enqueue.mock.calls[0]?.[0]?.text).not.toContain("（item-main）");
	});

	it("升级前遗留的旧 notifications.json 批次不含订阅元数据，直接丢弃且不再重试", async () => {
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const owner = onlineCreatorTask();
		const child = buildTask({ taskId: "legacy-card", creator: mainCreator });
		const item = makeItem({ id: "legacy-item", taskId: "legacy-card", detectedAt: NOW });

		// 模拟旧版监控预写但未发出的批次（无 role、无 eventTargets）。
		const statePath = join(tmp.path, "notifications.json");
		writeFileSync(
			statePath,
			JSON.stringify({
				since: NOW - HOUR,
				lastAlert: null,
				user: [],
				creator: [],
				batches: [
					{
						to: {
							workspaceId: WORKSPACE,
							taskId: ORCHESTRATOR.taskId,
							createdAt: ORCHESTRATOR.taskCreatedAt,
							attemptId: ORCHESTRATOR.taskId,
						},
						events: ["legacy-event-hash"],
						key: "monitor-legacy-key",
						attempt: 1,
						at: NOW - 40 * MINUTE,
						text: "【Kanban 工作监控】旧批次",
					},
				],
			}),
		);
		expect(
			await isMonitoringBatchAuthorizedBySubscriptions(tmp.path, {
				workspaceId: WORKSPACE,
				conversationSessionId: ORCHESTRATOR.taskId,
				idempotencyKey: "monitor-legacy-key",
			}),
		).toBe("unauthorized");

		await deliverNotifications(tmp.path, buildObservation({ observedAt: NOW, tasks: [owner, child] }), [item], {
			enqueue,
			alert,
		});
		expect(enqueue).not.toHaveBeenCalled();
		expect(existsSync(statePath)).toBe(true);
		expect(JSON.parse(readFileSync(statePath, "utf8")).batches).toEqual([]);
	});

	it("预写让位后部分退订且收件会话短暂离线，恢复上线后按剩余订阅重建正文，绝不发出已退订项（RVF F1）", async () => {
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const channels = { enqueue, alert };
		const ownerOnline = onlineCreatorTask();
		const ownerOffline = onlineCreatorTask({
			session: buildSession({ conversationSessionId: ORCHESTRATOR.taskId, liveness: "exited", reclaimedAt: NOW }),
		});
		const taskA = buildTask({ taskId: "pre-a", creator: mainCreator });
		const taskB = buildTask({ taskId: "pre-b", creator: mainCreator });
		const subA = makeTaskSub({
			id: "sub-pre-a",
			recipientSessionId: ORCHESTRATOR.taskId,
			recipientRole: "main",
			targetTaskId: "pre-a",
			subscribedAt: NOW,
		});
		const subB = makeTaskSub({
			id: "sub-pre-b",
			recipientSessionId: ORCHESTRATOR.taskId,
			recipientRole: "main",
			targetTaskId: "pre-b",
			subscribedAt: NOW,
		});
		await writeSubs([subA, subB]);
		const items = [
			makeItem({ id: "item-pre-a", taskId: "pre-a", detectedAt: NOW }),
			makeItem({ id: "item-pre-b", taskId: "pre-b", detectedAt: NOW }),
		];
		const statePath = join(tmp.path, "notifications.json");
		// 首拍预写后立刻让位（尚未入队）。
		await deliverNotifications(
			tmp.path,
			buildObservation({ observedAt: NOW, tasks: [ownerOnline, taskA, taskB] }),
			items,
			{
				...channels,
				owns: async () => !existsSync(statePath),
			},
		);
		expect(enqueue).not.toHaveBeenCalled();
		const prewrittenKey = JSON.parse(readFileSync(statePath, "utf8")).batches[0].key as string;

		// 退订 B，同时收件会话短暂离线。
		await writeSubs([subA]);
		await deliverNotifications(
			tmp.path,
			buildObservation({ observedAt: NOW + MINUTE, tasks: [ownerOffline, taskA, taskB] }),
			items,
			channels,
		);
		expect(enqueue).not.toHaveBeenCalled();
		// 裁剪后尚未重建正文的旧批次绝不能通过写前授权检查。
		expect(
			await isMonitoringBatchAuthorizedBySubscriptions(tmp.path, {
				workspaceId: WORKSPACE,
				conversationSessionId: ORCHESTRATOR.taskId,
				idempotencyKey: prewrittenKey,
			}),
		).toBe("unauthorized");

		// 收件会话恢复上线后，必须重建新正文并换键，只含 pre-a、绝不含 pre-b。
		await deliverNotifications(
			tmp.path,
			buildObservation({ observedAt: NOW + 2 * MINUTE, tasks: [ownerOnline, taskA, taskB] }),
			items,
			channels,
		);
		expect(enqueue).toHaveBeenCalledTimes(1);
		expect(enqueue.mock.calls[0]?.[0]?.idempotencyKey).not.toBe(prewrittenKey);
		expect(enqueue.mock.calls[0]?.[0]?.text).toContain("（item-pre-a）");
		expect(enqueue.mock.calls[0]?.[0]?.text).not.toContain("（item-pre-b）");
	});

	it("规划与入队竞态退订部分事件时回滚有效项去重，下拍补发有效项（RVF F3）", async () => {
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const owner = onlineCreatorTask();
		const taskA = buildTask({ taskId: "race-a", creator: mainCreator });
		const taskB = buildTask({ taskId: "race-b", creator: mainCreator });
		const subA = makeTaskSub({
			id: "sub-race-a",
			recipientSessionId: ORCHESTRATOR.taskId,
			recipientRole: "main",
			targetTaskId: "race-a",
			subscribedAt: NOW,
		});
		const subB = makeTaskSub({
			id: "sub-race-b",
			recipientSessionId: ORCHESTRATOR.taskId,
			recipientRole: "main",
			targetTaskId: "race-b",
			subscribedAt: NOW,
		});
		await writeSubs([subA, subB]);
		const items = [
			makeItem({ id: "item-race-a", taskId: "race-a", detectedAt: NOW }),
			makeItem({ id: "item-race-b", taskId: "race-b", detectedAt: NOW }),
		];
		let ownsCalls = 0;
		await deliverNotifications(tmp.path, buildObservation({ observedAt: NOW, tasks: [owner, taskA, taskB] }), items, {
			enqueue,
			alert,
			owns: async () => {
				ownsCalls += 1;
				// 第 4 次 owns 检查位于预写落盘之后、调用 enqueue 之前：模拟此刻退订 race-b。
				if (ownsCalls === 4) {
					await writeSubs([subA]);
				}
				return true;
			},
		});
		expect(enqueue).not.toHaveBeenCalled();

		// 下一拍立刻补发仍有效的 item-race-a，不发已退订的 item-race-b。
		await deliverNotifications(
			tmp.path,
			buildObservation({ observedAt: NOW + MINUTE, tasks: [owner, taskA, taskB] }),
			items,
			{ enqueue, alert },
		);
		expect(enqueue).toHaveBeenCalledTimes(1);
		expect(enqueue.mock.calls[0]?.[0]?.text).toContain("（item-race-a）");
		expect(enqueue.mock.calls[0]?.[0]?.text).not.toContain("（item-race-b）");
	});

	it("人工取消混合摘要后再退订其中一项，不误判为退订取消、不重投（RVF F4）", async () => {
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const channels = { enqueue, alert };
		const owner = onlineCreatorTask();
		const taskA = buildTask({ taskId: "man-a", creator: mainCreator });
		const taskB = buildTask({ taskId: "man-b", creator: mainCreator });
		const subA = makeTaskSub({
			id: "sub-man-a",
			recipientSessionId: ORCHESTRATOR.taskId,
			recipientRole: "main",
			targetTaskId: "man-a",
			subscribedAt: NOW,
		});
		const subB = makeTaskSub({
			id: "sub-man-b",
			recipientSessionId: ORCHESTRATOR.taskId,
			recipientRole: "main",
			targetTaskId: "man-b",
			subscribedAt: NOW,
		});
		await writeSubs([subA, subB]);
		const items = [
			makeItem({ id: "item-man-a", taskId: "man-a", detectedAt: NOW }),
			makeItem({ id: "item-man-b", taskId: "man-b", detectedAt: NOW }),
		];
		await deliverNotifications(
			tmp.path,
			buildObservation({ observedAt: NOW, tasks: [owner, taskA, taskB] }),
			items,
			channels,
		);
		expect(enqueue).toHaveBeenCalledTimes(1);
		const sent = enqueue.mock.calls[0]?.[0] as CreatorMessage;

		// 用户手动取消（failureDetail 为 null，不带订阅失效标记），随后又退订 B。
		await writeSubs([subA]);
		await deliverNotifications(
			tmp.path,
			buildObservation({
				observedAt: NOW + 35 * MINUTE,
				tasks: [owner, taskA, taskB],
				deliveries: [
					failedReceipt(sent, NOW + MINUTE, { failureReason: "cancelled_before_delivery", failureDetail: null }),
				],
			}),
			items,
			channels,
		);
		expect(enqueue).toHaveBeenCalledTimes(1);
	});

	it("creation_origins 短暂不可读不误删等待恢复的 created_by_task 批次；第 3 次重试在 deliveries 缺口内保持可授权（RVF F6 & F10）", async () => {
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const channels = { enqueue, alert };
		const owner = onlineCreatorTask();
		const ownerOffline = onlineCreatorTask({
			session: buildSession({ conversationSessionId: ORCHESTRATOR.taskId, liveness: "exited", reclaimedAt: NOW }),
		});
		const child = buildTask({ taskId: "gap-child", creator: mainCreator });
		const childUnknownCreator = buildTask({ taskId: "gap-child", creator: { kind: "unknown" } });
		await writeSubs([
			{
				id: "sub-gap-created",
				recipient: {
					workspaceId: WORKSPACE,
					taskId: ORCHESTRATOR.taskId,
					taskCreatedAt: ORCHESTRATOR.taskCreatedAt,
					conversationSessionId: ORCHESTRATOR.taskId,
					conversationSessionRole: "main",
				},
				scope: {
					kind: "created_by_task",
					creatorWorkspaceId: WORKSPACE,
					creatorTaskId: ORCHESTRATOR.taskId,
					creatorTaskCreatedAt: ORCHESTRATOR.taskCreatedAt,
				},
				subscribedAt: NOW,
				note: null,
			},
		]);
		const items = [makeItem({ id: "item-gap", taskId: "gap-child", detectedAt: NOW })];
		await deliverNotifications(
			tmp.path,
			buildObservation({ observedAt: NOW, tasks: [owner, child] }),
			items,
			channels,
		);
		const m1 = enqueue.mock.calls[0]?.[0] as CreatorMessage;

		// 离线退回后，遇到一拍 creation_origins 缺口（creator 变成 unknown），不能丢弃待恢复批次。
		await deliverNotifications(
			tmp.path,
			buildObservation({
				observedAt: NOW + 5 * MINUTE,
				tasks: [ownerOffline, childUnknownCreator],
				deliveries: [failedReceipt(m1, NOW + 5 * MINUTE, { failureReason: "session_ended_before_delivery" })],
				gaps: [{ workspaceId: WORKSPACE, scope: "creation_origins", reason: "账本繁忙" }],
			}),
			items,
			channels,
		);
		// 下一拍缺口恢复、收件会话上线且满 30 分钟冷却：正常恢复投递。
		await deliverNotifications(
			tmp.path,
			buildObservation({ observedAt: NOW + 36 * MINUTE, tasks: [owner, child] }),
			items,
			channels,
		);
		expect(enqueue).toHaveBeenCalledTimes(2);

		// 第 2 次失败、推进到第 3 次提交后遇到 deliveries 缺口：批次继续留在状态里，授权核对仍为 authorized。
		const m2 = enqueue.mock.calls[1]?.[0] as CreatorMessage;
		await deliverNotifications(
			tmp.path,
			buildObservation({
				observedAt: NOW + 70 * MINUTE,
				tasks: [owner, child],
				deliveries: [failedReceipt(m2, NOW + 36 * MINUTE)],
			}),
			items,
			channels,
		);
		expect(enqueue).toHaveBeenCalledTimes(3);
		const m3 = enqueue.mock.calls[2]?.[0] as CreatorMessage;
		await deliverNotifications(
			tmp.path,
			buildObservation({
				observedAt: NOW + 71 * MINUTE,
				tasks: [owner, child],
				gaps: [{ workspaceId: WORKSPACE, scope: "deliveries", reason: "暂时缺读" }],
			}),
			items,
			channels,
		);
		expect(
			await isMonitoringBatchAuthorizedBySubscriptions(tmp.path, {
				workspaceId: WORKSPACE,
				conversationSessionId: ORCHESTRATOR.taskId,
				idempotencyKey: m3.idempotencyKey,
			}),
		).toBe("authorized");
	});

	it("subscriptions.json 损坏只暂停向 Agent 发件，不阻断用户侧正常系统通知，修复后可恢复（RVF F7）", async () => {
		const enqueue = vi.fn(async (_message: CreatorMessage) => {});
		const alert = vi.fn(async (_text: string) => {});
		const onStateFailure = vi.fn();
		const owner = onlineCreatorTask();
		const child = buildTask({ taskId: "corrupt-card", creator: mainCreator });
		const items = [makeItem({ id: "item-corrupt", taskId: "corrupt-card", detectedAt: NOW })];
		writeFileSync(join(tmp.path, "subscriptions.json"), "{broken");

		await expect(
			deliverNotifications(tmp.path, buildObservation({ observedAt: NOW, tasks: [owner, child] }), items, {
				enqueue,
				alert,
				onStateFailure,
			}),
		).rejects.toThrow();
		expect(enqueue).not.toHaveBeenCalled();
		expect(onStateFailure).toHaveBeenLastCalledWith(true, "subscriptions.json");
		// 用户侧仍收到真实的发布阻塞通知，不会被订阅文件损坏吞掉。
		expect(alert.mock.calls.some(([text]) => text.includes("corrupt-card 发布仍在等待"))).toBe(true);
		expect(
			await isMonitoringBatchAuthorizedBySubscriptions(tmp.path, {
				workspaceId: WORKSPACE,
				conversationSessionId: ORCHESTRATOR.taskId,
				idempotencyKey: "any",
			}),
		).toBe("indeterminate");
	});
});
