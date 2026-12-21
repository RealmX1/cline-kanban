import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildRemoveMonitoringSubscriptionRequestFromCliOptions,
	queryMonitoringPendingItemForCli,
	queryMonitoringPendingItemsForCli,
	queryMonitoringStatusForCli,
	queryMonitoringSubscriptionsForCli,
	resolveMonitoringRecipientFromCliOptions,
	resolveMonitoringSubscriptionScopeFromCliOptions,
} from "../../../src/commands/dispatched-work-monitoring";
import {
	createDispatchedWorkMonitoringService,
	DISPATCHED_WORK_MONITORING_DISABLED_ENV,
} from "../../../src/dispatched-work-monitoring/monitoring-service";
import {
	createDispatchedWorkMonitoringStore,
	getDispatchedWorkMonitoringDirectory,
	saveMonitorState,
} from "../../../src/dispatched-work-monitoring/monitoring-store";
import type { PendingItem } from "../../../src/dispatched-work-monitoring/pending-item";
import { reconcileFindingsIntoPendingItems } from "../../../src/dispatched-work-monitoring/reconcile-findings";
import {
	MONITORING_SUBSCRIPTIONS_FORMAT_VERSION,
	saveMonitoringSubscriptions,
} from "../../../src/dispatched-work-monitoring/subscriptions";
import { createTempDir } from "../../utilities/temp-dir";
import { buildFinding, createInMemoryMonitoringStore, MINUTE, NOW } from "./monitoring-test-fixtures";

function buildItem(id: string): PendingItem {
	const { items } = reconcileFindingsIntoPendingItems({
		items: [],
		findings: [buildFinding()],
		evaluatedRules: [
			{
				ruleId: "demo_rule",
				originIncidentCode: "demo-incident",
				requiredScopes: [],
				succeeded: true,
				absenceClosePolicy: { kind: "consecutive_ticks", ticks: 2 },
			},
		],
		gaps: [],
		observedAt: NOW,
		instanceId: "instance-demo",
		absentTickCountByItemId: new Map(),
		createItemId: () => id,
	});
	return items[0] as PendingItem;
}

function createService() {
	return createDispatchedWorkMonitoringService({
		listLiveSessionSummaries: () => [],
		getWorkspacePathById: () => null,
		store: createInMemoryMonitoringStore(),
		now: () => NOW,
	});
}

describe("监控服务", () => {
	const previousDisabled = process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV];
	afterEach(() => {
		if (previousDisabled === undefined) {
			delete process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV];
		} else {
			process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV] = previousDisabled;
		}
	});

	it("判定的备注带额度或用量信息：拒收，不进条目也不进事件日志", async () => {
		const { api } = createService();
		await expect(
			api.judgePendingItem({ id: "item-1", verdict: "real", judgedBy: "human", note: "当时 Codex 周余 12%" }),
		).rejects.toThrow("额度");
		// 普通备注能过这一关（这里循环还没接手存储，被后面那一关挡住，报的是另一个原因）。
		await expect(
			api.judgePendingItem({ id: "item-1", verdict: "real", judgedBy: "human", note: "终端里确实停在信任确认上" }),
		).rejects.toThrow("还没接手存储");
	});

	it("被总开关关掉时 status 写明没启用；成绩单里监控自检两条规则的事故代号不写成未知", async () => {
		const service = createService();
		// 测试进程默认把监控关着（不让运行时测试顺带起循环）；这里先打开再关上。
		delete process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV];
		expect((await service.api.getStatus()).enabled).toBe(true);
		process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV] = "1";
		expect(await service.api.getStatus()).toMatchObject({
			enabled: false,
			lastTickAt: null,
			lastCompletedTickAt: null,
			consecutiveIncompleteTickCount: 0,
		});
		const scorecard = await service.api.getScorecard();
		const selfRules = scorecard.rules.filter((rule) => rule.ruleId.startsWith("monitor_"));
		expect(selfRules.map((rule) => rule.ruleId).sort()).toEqual(["monitor_coverage_gap", "monitor_self"]);
		for (const rule of selfRules) {
			expect(rule.originIncidentCode).toBe("watcher-died-with-its-host-session");
			expect(rule.agedOutWithoutVerdictCount).toBe(0);
		}
		expect(scorecard.rules.every((rule) => rule.originIncidentCode !== "unknown")).toBe(true);
	});
	it("显式监督订阅支持登记、幂等重复、按条件查询、取消及额度防线校验", async () => {
		const tmp = createTempDir();
		try {
			const onSubscriptionsRemoved = vi.fn();
			const service = createDispatchedWorkMonitoringService({
				listLiveSessionSummaries: () => [],
				getWorkspacePathById: () => null,
				store: createDispatchedWorkMonitoringStore(tmp.path),
				now: () => NOW,
				onSubscriptionsRemoved,
				entityResolver: {
					async resolveWorkspace(locator) {
						if (locator.workspaceId === "demo-ws" || locator.projectPath === "/srv/demo") {
							return { workspaceId: "demo-ws", repoPath: "/srv/demo" };
						}
						throw new Error("未登记项目");
					},
					async resolveTask(locator) {
						const createdAtByTask: Record<string, number> = {
							orch1: NOW - 10 * MINUTE,
							child1: NOW - 5 * MINUTE,
							child2: NOW - 4 * MINUTE,
						};
						const createdAt = createdAtByTask[locator.taskId];
						if (!createdAt) throw new Error(`未找到任务 ${locator.taskId}`);
						return { workspaceId: "demo-ws", taskId: locator.taskId, taskCreatedAt: createdAt };
					},
					async resolveTaskSession(locator) {
						if (locator.taskId === "orch1" && locator.conversationSessionId === "orch1") {
							return {
								workspaceId: "demo-ws",
								taskId: "orch1",
								taskCreatedAt: NOW - 10 * MINUTE,
								conversationSessionId: "orch1",
								conversationSessionRole: "main",
							};
						}
						if (locator.taskId === "orch1" && locator.conversationSessionId === "orch1-side") {
							return {
								workspaceId: "demo-ws",
								taskId: "orch1",
								taskCreatedAt: NOW - 10 * MINUTE,
								conversationSessionId: "orch1-side",
								conversationSessionRole: "side",
							};
						}
						throw new Error("无效会话");
					},
				},
			});

			// 拒绝自监督和含额度信息的备注。
			await expect(
				service.api.addSupervisionSubscription({
					recipient: { projectPath: "/srv/demo", taskId: "orch1", conversationSessionId: "orch1" },
					scope: { kind: "task", taskId: "orch1" },
				}),
			).rejects.toThrow("自身");
			await expect(
				service.api.addSupervisionSubscription({
					recipient: { projectPath: "/srv/demo", taskId: "orch1", conversationSessionId: "orch1" },
					scope: { kind: "task", taskId: "child1" },
					note: "周额度还剩 10%",
				}),
			).rejects.toThrow("额度");

			// 正常登记单卡监督，重复登记幂等保留原 ID 与 subscribedAt。
			const first = await service.api.addSupervisionSubscription({
				recipient: { projectPath: "/srv/demo", taskId: "orch1", conversationSessionId: "orch1" },
				scope: { kind: "task", taskId: "child1" },
				note: "盯着发布",
			});
			expect(first.created).toBe(true);
			expect(first.subscription.recipient.conversationSessionRole).toBe("main");
			const duplicate = await service.api.addSupervisionSubscription({
				recipient: { workspaceId: "demo-ws", taskId: "orch1", conversationSessionId: "orch1" },
				scope: { kind: "task", workspaceId: "demo-ws", taskId: "child1" },
				note: "盯着发布",
			});
			expect(duplicate.created).toBe(false);
			expect(duplicate.subscription.id).toBe(first.subscription.id);
			expect(duplicate.subscription.subscribedAt).toBe(first.subscription.subscribedAt);

			// 侧会话独立登记按创建方监督。
			const sideSub = await service.api.addSupervisionSubscription({
				recipient: { workspaceId: "demo-ws", taskId: "orch1", conversationSessionId: "orch1-side" },
				scope: { kind: "created_by_task", creatorTaskId: "orch1", creatorConversationSessionId: "orch1-side" },
			});
			expect(sideSub.subscription.recipient.conversationSessionRole).toBe("side");

			// 查询过滤。
			expect((await service.api.listSupervisionSubscriptions({})).subscriptions).toHaveLength(2);
			expect(
				(
					await service.api.listSupervisionSubscriptions({
						recipientConversationSessionId: "orch1-side",
					})
				).subscriptions.map((s) => s.id),
			).toEqual([sideSub.subscription.id]);

			// 取消触发 onSubscriptionsRemoved 以便立即拦截排队摘要。
			const removed = await service.api.removeSupervisionSubscription({ id: first.subscription.id });
			expect(removed.removedCount).toBe(1);
			expect(onSubscriptionsRemoved).toHaveBeenCalledWith([
				{ workspaceId: "demo-ws", conversationSessionId: "orch1" },
			]);
			expect((await service.api.listSupervisionSubscriptions({})).subscriptions).toHaveLength(1);

			// 验证 F5 & FR2：可逆暂停（搁置/Stop）返回 deferred，永久失效返回 unauthorized，板状态暂不可读返回 indeterminate。
			let eligibility: "eligible" | "deferred" | "ineligible" | "indeterminate" = "eligible";
			const guardedService = createDispatchedWorkMonitoringService({
				listLiveSessionSummaries: () => [],
				getWorkspacePathById: () => null,
				store: createDispatchedWorkMonitoringStore(tmp.path),
				now: () => NOW,
				entityResolver: {
					resolveWorkspace: async () => ({ workspaceId: "demo-ws", repoPath: "/srv/demo" }),
					resolveTask: async (l) => ({
						workspaceId: "demo-ws",
						taskId: l.taskId,
						taskCreatedAt: NOW - 5 * MINUTE,
					}),
					resolveTaskSession: async (l) => ({
						workspaceId: "demo-ws",
						taskId: l.taskId,
						taskCreatedAt: NOW - 10 * MINUTE,
						conversationSessionId: l.conversationSessionId,
						conversationSessionRole: "side",
					}),
					checkRecipientEligibility: async () => eligibility,
				},
			});
			await saveMonitorState(tmp.path, "notifications.json", {
				since: NOW - 10 * MINUTE,
				lastAlert: null,
				user: [],
				creator: [],
				batches: [
					{
						to: {
							workspaceId: "demo-ws",
							taskId: "orch1",
							createdAt: NOW - 10 * MINUTE,
							attemptId: "orch1-side",
							role: "side",
						},
						events: ["e1"],
						eventTargets: {
							e1: {
								workspaceId: "demo-ws",
								taskId: "child1",
								taskCreatedAt: NOW - 5 * MINUTE,
								detectedAt: NOW,
								creator: {
									workspaceId: "demo-ws",
									taskId: "orch1",
									taskCreatedAt: NOW - 10 * MINUTE,
									conversationSessionId: "orch1-side",
								},
							},
						},
						key: "monitor-shelve-check",
						attempt: 1,
						at: NOW,
						text: "【Kanban 工作监控】摘要",
					},
				],
			});
			const checkInput = {
				workspaceId: "demo-ws",
				conversationSessionId: "orch1-side",
				idempotencyKey: "monitor-shelve-check",
			};
			expect(await guardedService.isDeliveryAuthorized(checkInput)).toBe("authorized");
			eligibility = "deferred";
			expect(await guardedService.isDeliveryAuthorized(checkInput)).toBe("deferred");
			eligibility = "ineligible";
			expect(await guardedService.isDeliveryAuthorized(checkInput)).toBe("unauthorized");
			eligibility = "indeterminate";
			expect(await guardedService.isDeliveryAuthorized(checkInput)).toBe("indeterminate");
		} finally {
			tmp.cleanup();
		}
	});

	it("CLI 监督订阅参数拒绝不匹配的项目标志，并将相对路径按调用方 cwd 解析（RVF F8 & F9）", () => {
		expect(() =>
			resolveMonitoringSubscriptionScopeFromCliOptions({
				createdByTask: "orch1",
				project: "other-ws",
			}),
		).toThrow("--target-project");
		expect(() =>
			resolveMonitoringSubscriptionScopeFromCliOptions({
				taskId: "child1",
				targetProject: "other-ws",
			}),
		).toThrow("--project");
		expect(() =>
			resolveMonitoringSubscriptionScopeFromCliOptions({
				createdByCurrentTask: true,
				creatorProject: "other-ws",
			}),
		).toThrow("--creator-project");

		expect(
			resolveMonitoringSubscriptionScopeFromCliOptions({
				createdByTask: "orch1",
				targetProjectPath: ".",
			}),
		).toMatchObject({
			kind: "created_by_task",
			creatorTaskId: "orch1",
			targetProjectPath: resolve("."),
		});
		expect(
			resolveMonitoringRecipientFromCliOptions({
				recipientProjectPath: ".",
				recipientTaskId: "orch1",
				recipientSessionId: "orch1",
			}),
		).toMatchObject({
			projectPath: resolve("."),
			taskId: "orch1",
			conversationSessionId: "orch1",
		});

		// 验证 FR3：remove --all-for-recipient 与 --id 不得静默忽略附加的项目/创建会话筛选标志。
		expect(() =>
			buildRemoveMonitoringSubscriptionRequestFromCliOptions({
				recipientProject: "demo-ws",
				recipientTaskId: "orch1",
				recipientSessionId: "orch1",
				allForRecipient: true,
				targetProject: "other-ws",
			}),
		).toThrow("--all-for-recipient");
		expect(() =>
			buildRemoveMonitoringSubscriptionRequestFromCliOptions({
				id: "sub-1",
				project: "other-ws",
			}),
		).toThrow("--id");
	});
});

describe("运行时不在线时命令行直接读存储", () => {
	const runtimeOffline = async (): Promise<never> => {
		throw new Error("connect ECONNREFUSED");
	};
	afterEach(() => {
		rmSync(getDispatchedWorkMonitoringDirectory(), { recursive: true, force: true });
	});

	it("status、items list、items get 都能回落，并写明读的是存储文件", async () => {
		const store = createDispatchedWorkMonitoringStore();
		await store.writePendingItems([buildItem("item-1")]);
		await store.writeHeartbeat({
			formatVersion: 1,
			runtimeProcessInstanceId: "runtime-old",
			loopStartedAt: NOW - 60 * MINUTE,
			lastTickAt: NOW - 5 * MINUTE,
			tickIntervalMs: MINUTE,
			gracefullyStoppedAt: null,
			unreportedBlindSince: null,
		});

		expect(await queryMonitoringStatusForCli({ queryRuntime: runtimeOffline, now: () => NOW })).toMatchObject({
			querySource: "store_file_fallback",
			runtimeReachable: false,
			heartbeatAgeMs: 5 * MINUTE,
			unresolvedPendingItemCount: 1,
		});
		expect(await queryMonitoringPendingItemsForCli({}, { queryRuntime: runtimeOffline })).toMatchObject({
			querySource: "store_file_fallback",
			totalCount: 1,
		});
		expect(await queryMonitoringPendingItemForCli("item-1", { queryRuntime: runtimeOffline })).toMatchObject({
			querySource: "store_file_fallback",
			item: { id: "item-1" },
		});
		expect(await queryMonitoringPendingItemForCli("no-such-item", { queryRuntime: runtimeOffline })).toMatchObject({
			querySource: "store_file_fallback",
			item: null,
		});
		await saveMonitoringSubscriptions(store.directory, {
			formatVersion: MONITORING_SUBSCRIPTIONS_FORMAT_VERSION,
			subscriptions: [
				{
					id: "sub-offline-1",
					recipient: {
						workspaceId: "demo-ws",
						taskId: "orch1",
						taskCreatedAt: NOW - 10 * MINUTE,
						conversationSessionId: "orch1",
						conversationSessionRole: "main",
					},
					scope: {
						kind: "task",
						workspaceId: "demo-ws",
						taskId: "child1",
						taskCreatedAt: NOW - 5 * MINUTE,
					},
					subscribedAt: NOW - MINUTE,
					note: null,
				},
			],
		});
		expect(
			await queryMonitoringSubscriptionsForCli({ recipientTaskId: "orch1" }, { queryRuntime: runtimeOffline }),
		).toMatchObject({
			querySource: "store_file_fallback",
			subscriptions: [{ id: "sub-offline-1" }],
		});
	});
});
