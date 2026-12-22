// 把适配层、规则循环与存储装在一起的工厂。
// 运行时只需要在启动处创建它、start()，在关闭处 stop()，并把 api 放进 tRPC 上下文。

import { realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import {
	createKanbanMonitoringObserver,
	createKanbanSupervisionEntityResolver,
	hasPatrolPeers,
	type KanbanObservationAdapterDependencies,
	type PatrolReads,
	readKanbanRuntimeProcessInstanceId,
	readKanbanRuntimeProcessLiveness,
	readLastLocalDeploymentAt,
	readLocalPatrolCards,
	readPeerPatrolCards,
	type SupervisionEntityResolver,
} from "./kanban-observation-adapter";
import {
	addMonitoringSupervisionSubscriptionRequestSchema,
	type DispatchedWorkMonitoringApi,
	filterPendingItemsForListing,
	judgeMonitoringPendingItemRequestSchema,
	listMonitoringSupervisionSubscriptionsRequestSchema,
	removeMonitoringSupervisionSubscriptionRequestSchema,
} from "./monitoring-api-contract";
import {
	createDispatchedWorkMonitoringLoop,
	MONITOR_COVERAGE_RULE_ID,
	MONITOR_SELF_ORIGIN_INCIDENT_CODE,
	MONITOR_SELF_RULE_ID,
	type MonitoringLoop,
} from "./monitoring-loop";
import {
	createDispatchedWorkMonitoringStore,
	DISPATCHED_WORK_MONITORING_STORAGE_ROOT_ENV,
	type DispatchedWorkMonitoringStore,
	safeForMonitoring,
} from "./monitoring-store";
import {
	type CreatorMessage,
	checkMonitoringBatchAuthorizationBySubscriptions,
	deliverNotifications,
	showSystemNotification,
} from "./notifications";
import type { MonitoringDeliveryAuthorizationVerdict } from "./observation";
import { createPatrol, storageFinding } from "./patrol";
import { MONITORING_RULES } from "./rules";
import { averageDetectionDelayMs, summarizeTickDurations } from "./scorecard";
import {
	createMonitoringSubscriptionId,
	filterMonitoringSubscriptions,
	type MonitoringSupervisionScope,
	type MonitoringSupervisionSubscription,
	readMonitoringSubscriptions,
	sameMonitoringRecipient,
	sameMonitoringSupervisionScope,
	saveMonitoringSubscriptions,
} from "./subscriptions";

/** 设为 1 时运行时不启动监控循环（出问题时的总开关）。 */
export const DISPATCHED_WORK_MONITORING_DISABLED_ENV = "KANBAN_DISPATCHED_WORK_MONITORING_DISABLED";

const RULE_SUMMARY_BY_ID: ReadonlyMap<string, string> = new Map([
	...MONITORING_RULES.map((rule) => [rule.id, rule.summary] as const),
	[MONITOR_SELF_RULE_ID, "监控自己有一段时间没在看（运行时重启、停顿或被杀），或它的存储文件坏过。"] as const,
	[MONITOR_COVERAGE_RULE_ID, "监控循环在转，但连续多拍没读全（某个项目，或整拍都没读完）。"] as const,
]);
const SELF_RULE_IDS: ReadonlySet<string> = new Set([MONITOR_SELF_RULE_ID, MONITOR_COVERAGE_RULE_ID]);

function usesAccountHome() {
	try {
		return realpathSync(homedir()) === realpathSync(userInfo().homedir);
	} catch {
		return false;
	}
}
function isMonitoringDisabledByEnvironment(): boolean {
	return process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV]?.trim() === "1";
}

export interface DispatchedWorkMonitoringService {
	api: DispatchedWorkMonitoringApi;
	start(): void;
	stop(): Promise<void>;
	/** 供排队投递调度器在写入代理终端前复核：该监控摘要对应的监督订阅及收件方状态是否仍有效。 */
	isDeliveryAuthorized(input: {
		workspaceId: string;
		conversationSessionId: string;
		idempotencyKey: string;
	}): Promise<MonitoringDeliveryAuthorizationVerdict>;
	/** 测试用：立即跑一拍。 */
	loop: MonitoringLoop;
}

export function createDispatchedWorkMonitoringService(
	deps: KanbanObservationAdapterDependencies &
		Partial<PatrolReads> & {
			enqueue?: (message: CreatorMessage) => Promise<void>;
			warn?: (message: string) => void;
			store?: DispatchedWorkMonitoringStore;
			onItemsChanged?: () => void;
			entityResolver?: SupervisionEntityResolver;
			onSubscriptionsRemoved?: (
				recipients: readonly { workspaceId: string; conversationSessionId: string }[],
			) => void;
		},
): DispatchedWorkMonitoringService {
	const store = deps.store ?? createDispatchedWorkMonitoringStore();
	const now = deps.now ?? Date.now;
	const entityResolver = deps.entityResolver ?? createKanbanSupervisionEntityResolver(deps);
	const runtimeProcessInstanceId = readKanbanRuntimeProcessInstanceId();
	const { readHistory, readGit, enqueue } = deps;
	const warn = (message: string) => deps.warn?.(`[dispatched-work-monitoring] ${message}`);
	let stopped = false;
	let stopping = false;
	let notificationFailure: { since: number; file: string } | null = null;
	let subscriptionMutationQueue: Promise<unknown> = Promise.resolve();
	const runSubscriptionMutation = <T>(work: () => Promise<T>): Promise<T> => {
		const next = subscriptionMutationQueue.then(work, work);
		subscriptionMutationQueue = next.catch(() => {});
		return next;
	};
	const assertCanMutateSubscriptions = async (): Promise<void> => {
		if (stopped || stopping) {
			throw new Error("监控服务正在停止，暂不修改监督订阅。");
		}
		const heartbeat = await store.readHeartbeat();
		if (
			heartbeat &&
			heartbeat.runtimeProcessInstanceId !== runtimeProcessInstanceId &&
			heartbeat.gracefullyStoppedAt === null &&
			(await readKanbanRuntimeProcessLiveness(heartbeat.runtimeProcessInstanceId)) === "live"
		) {
			throw new Error("监控存储正由另一个运行中的看板实例持有，请在那个实例上修改监督订阅。");
		}
	};
	const owns = async () =>
		!stopped && (await store.readHeartbeat())?.runtimeProcessInstanceId === runtimeProcessInstanceId;
	const patrol =
		readHistory &&
		readGit &&
		enqueue &&
		usesAccountHome() &&
		!process.env[DISPATCHED_WORK_MONITORING_STORAGE_ROOT_ENV]?.trim()
			? createPatrol({
					directory: store.directory,
					hasPeers: hasPatrolPeers,
					owns,
					warn,
					collect: async (o, signal) => {
						// 对端读慢不应使本机巡查失败，保留未核实的对端记录。
						const peerSignal = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
						const missing = { cards: [], gaps: ["unknown"], active: [] };
						const [local, peer] = await Promise.all([
							readLocalPatrolCards(o, { readHistory, readGit }, signal),
							Promise.race([
								readPeerPatrolCards(peerSignal).catch(() => missing),
								new Promise<typeof missing>((resolve) =>
									peerSignal.addEventListener("abort", () => resolve(missing), { once: true }),
								),
							]),
						]);
						return { cards: [...local, ...peer.cards], gaps: peer.gaps, active: peer.active };
					},
				})
			: null;
	let delivery: Promise<void> | undefined;
	const loop = createDispatchedWorkMonitoringLoop({
		patrolFindings: patrol
			? async (o) => {
					const result = await patrol.read(o);
					if (notificationFailure !== null)
						result.findings.push(storageFinding(notificationFailure.file, notificationFailure.since));
					return result;
				}
			: undefined,
		onItemsChanged: deps.onItemsChanged,
		onObservation:
			patrol && enqueue
				? (o, items) => {
						void patrol.tick(o, items);
						if (!delivery && !stopped)
							delivery = deliverNotifications(store.directory, o, items, {
								owns: async () => !stopping && (await owns()),
								enqueue,
								alert: showSystemNotification,
								onStateFailure: (failed, failedFile) => {
									if (!failed) {
										notificationFailure = null;
										return;
									}
									const file = failedFile ?? "notifications.json";
									notificationFailure =
										notificationFailure?.file === file ? notificationFailure : { since: o.observedAt, file };
								},
							})
								.catch(() => warn("通知状态或投递出口不可用，请查看监控条目。"))
								.finally(() => {
									delivery = undefined;
								});
					}
				: undefined,
		observe: createKanbanMonitoringObserver(deps),
		store,
		runtimeProcessInstanceId,
		readLastDeploymentAt: readLastLocalDeploymentAt,
		readRuntimeProcessLiveness: readKanbanRuntimeProcessLiveness,
		warn: deps.warn ? (message) => deps.warn?.(`[dispatched-work-monitoring] ${message}`) : undefined,
		now: deps.now,
	});

	const api: DispatchedWorkMonitoringApi = {
		async getStatus() {
			const items = await loop.listPendingItems();
			return {
				...loop.getStatus(),
				enabled: !isMonitoringDisabledByEnvironment(),
				lastObservationGaps: [...loop.getStatus().lastObservationGaps],
				unresolvedPendingItemCount: items.filter((item) => item.status !== "closed").length,
				storageDirectory: store.directory,
			};
		},
		async listPendingItems(input) {
			return filterPendingItemsForListing(await loop.listPendingItems(), input);
		},
		async getPendingItem(input) {
			return { item: (await loop.listPendingItems()).find((item) => item.id === input.id) ?? null };
		},
		async judgePendingItem(input) {
			const request = judgeMonitoringPendingItemRequestSchema.parse(input);
			// 备注会进条目和事件日志，干活的 agent 读得到：带额度或用量信息的不收。
			if (request.note !== null && !scanOutboundWorkingAgentPromptForQuotaLeakage(request.note).allowed) {
				throw new Error("备注里带有额度或用量信息，条目不能记这类内容。请去掉后重试。");
			}
			return {
				item: await loop.judgePendingItem(request.id, {
					verdict: request.verdict,
					judgedBy: request.judgedBy,
					note: request.note,
				}),
			};
		},
		async getScorecard() {
			const [scorecard, items] = await Promise.all([loop.getScorecard(), loop.listPendingItems()]);
			const unresolvedCountByRuleId = new Map<string, number>();
			for (const item of items) {
				if (item.status !== "closed") {
					const id = item.source.kind === "patrol" ? "patrol" : item.source.ruleId;
					unresolvedCountByRuleId.set(id, (unresolvedCountByRuleId.get(id) ?? 0) + 1);
				}
			}
			// 没报过的规则也列出来：一条规则从没报过，本身就是成绩单上的一行。
			const ruleIds = new Set([...RULE_SUMMARY_BY_ID.keys(), ...Object.keys(scorecard.rules)]);
			const durations = summarizeTickDurations(scorecard);
			return {
				since: scorecard.since,
				rules: [...ruleIds].map((ruleId) => {
					const score = scorecard.rules[ruleId];
					const definition = MONITORING_RULES.find((rule) => rule.id === ruleId);
					return {
						ruleId,
						originIncidentCode:
							score?.originIncidentCode ??
							definition?.originIncidentCode ??
							(SELF_RULE_IDS.has(ruleId) ? MONITOR_SELF_ORIGIN_INCIDENT_CODE : "unknown"),
						summary:
							ruleId === "monitor_storage"
								? "巡查或通知状态不可用。"
								: (RULE_SUMMARY_BY_ID.get(ruleId) ??
									(ruleId === "patrol"
										? "巡查发现未交代的工作或无人承接的等待。"
										: ruleId === "patrol_failure"
											? "巡查失败或读不到对端。"
											: "（这条规则已不在当前版本里）")),
						reportedCount: score?.reportedCount ?? 0,
						confirmedRealCount: score?.confirmedRealCount ?? 0,
						falseAlarmCount: score?.falseAlarmCount ?? 0,
						clearedWithoutVerdictCount: score?.clearedWithoutVerdictCount ?? 0,
						agedOutWithoutVerdictCount: score?.agedOutWithoutVerdictCount ?? 0,
						unresolvedCount: unresolvedCountByRuleId.get(ruleId) ?? 0,
						averageDetectionDelayMs: score ? averageDetectionDelayMs(score) : null,
						evaluationFailureCount: score?.evaluationFailureCount ?? 0,
						countOnly: score?.countOnly
							? {
									currentlyMatchingCount: score.countOnly.currentlyMatchingCount,
									currentlyMatchingCreatedByTaskCount: score.countOnly.currentlyMatchingCreatedByTaskCount,
									distinctOccurrenceCount: score.countOnly.distinctOccurrenceCount,
								}
							: definition?.reporting === "count_only"
								? {
										currentlyMatchingCount: 0,
										currentlyMatchingCreatedByTaskCount: 0,
										distinctOccurrenceCount: 0,
									}
								: null,
					};
				}),
				ticks: {
					completedCount: scorecard.ticks.completedCount,
					skippedBecausePreviousStillRunningCount: scorecard.ticks.skippedBecausePreviousStillRunningCount,
					timedOutCount: scorecard.ticks.timedOutCount,
					failedCount: scorecard.ticks.failedCount,
					partialObservationCount: scorecard.ticks.partialObservationCount,
					durationSampleCount: durations.sampleCount,
					medianDurationMs: durations.medianMs,
					slowestDurationMs: durations.slowestMs,
				},
			};
		},
		async listSupervisionSubscriptions(input) {
			const request = listMonitoringSupervisionSubscriptionsRequestSchema.parse(input);
			const recipientWorkspaceId =
				request.recipientWorkspaceId ??
				(request.recipientProjectPath
					? (await entityResolver.resolveWorkspace({ projectPath: request.recipientProjectPath })).workspaceId
					: undefined);
			const targetWorkspaceId =
				request.targetWorkspaceId ??
				(request.targetProjectPath
					? (await entityResolver.resolveWorkspace({ projectPath: request.targetProjectPath })).workspaceId
					: undefined);
			const doc = await readMonitoringSubscriptions(store.directory);
			return {
				subscriptions: filterMonitoringSubscriptions(doc.subscriptions, {
					recipientWorkspaceId,
					recipientTaskId: request.recipientTaskId,
					recipientConversationSessionId: request.recipientConversationSessionId,
					targetWorkspaceId,
					targetTaskId: request.targetTaskId,
					scopeKind: request.scopeKind,
				}),
			};
		},
		async addSupervisionSubscription(input) {
			const request = addMonitoringSupervisionSubscriptionRequestSchema.parse(input);
			const note = request.note?.trim() || null;
			if (note !== null && !safeForMonitoring(note)) {
				throw new Error("备注里带有额度或用量信息，监督订阅不能记这类内容。请去掉后重试。");
			}
			const recipient = await entityResolver.resolveTaskSession(request.recipient);
			let scope: MonitoringSupervisionScope;
			if (request.scope.kind === "task") {
				const target = await entityResolver.resolveTask({
					workspaceId:
						request.scope.workspaceId ?? (!request.scope.projectPath ? recipient.workspaceId : undefined),
					projectPath: request.scope.projectPath,
					taskId: request.scope.taskId,
					expectedTaskCreatedAt: request.scope.expectedTaskCreatedAt,
				});
				if (target.workspaceId === recipient.workspaceId && target.taskId === recipient.taskId) {
					throw new Error("不能为任务订阅其自身的监控通知。");
				}
				scope = {
					kind: "task",
					workspaceId: target.workspaceId,
					taskId: target.taskId,
					taskCreatedAt: target.taskCreatedAt,
				};
			} else {
				const creatorTask = await entityResolver.resolveTask({
					workspaceId:
						request.scope.creatorWorkspaceId ??
						(!request.scope.creatorProjectPath ? recipient.workspaceId : undefined),
					projectPath: request.scope.creatorProjectPath,
					taskId: request.scope.creatorTaskId,
					expectedTaskCreatedAt: request.scope.expectedCreatorTaskCreatedAt,
				});
				let creatorConversationSessionId: string | undefined;
				if (request.scope.creatorConversationSessionId) {
					const creatorSession = await entityResolver.resolveTaskSession({
						workspaceId: creatorTask.workspaceId,
						taskId: creatorTask.taskId,
						conversationSessionId: request.scope.creatorConversationSessionId,
						expectedTaskCreatedAt: creatorTask.taskCreatedAt,
					});
					creatorConversationSessionId = creatorSession.conversationSessionId;
				}
				const targetWorkspace =
					request.scope.targetWorkspaceId || request.scope.targetProjectPath
						? await entityResolver.resolveWorkspace({
								workspaceId: request.scope.targetWorkspaceId,
								projectPath: request.scope.targetProjectPath,
							})
						: null;
				scope = {
					kind: "created_by_task",
					creatorWorkspaceId: creatorTask.workspaceId,
					creatorTaskId: creatorTask.taskId,
					creatorTaskCreatedAt: creatorTask.taskCreatedAt,
					...(creatorConversationSessionId ? { creatorConversationSessionId } : {}),
					...(targetWorkspace ? { targetWorkspaceId: targetWorkspace.workspaceId } : {}),
				};
			}
			return await runSubscriptionMutation(async () => {
				await assertCanMutateSubscriptions();
				const doc = await readMonitoringSubscriptions(store.directory);
				const existingIndex = doc.subscriptions.findIndex(
					(sub) =>
						sameMonitoringRecipient(sub.recipient, recipient) && sameMonitoringSupervisionScope(sub.scope, scope),
				);
				if (existingIndex >= 0) {
					const existing = doc.subscriptions[existingIndex] as MonitoringSupervisionSubscription;
					if (existing.note !== note) {
						const updated: MonitoringSupervisionSubscription = { ...existing, note };
						doc.subscriptions[existingIndex] = updated;
						await saveMonitoringSubscriptions(store.directory, doc);
						return { subscription: updated, created: false };
					}
					return { subscription: existing, created: false };
				}
				const createdSubscription: MonitoringSupervisionSubscription = {
					id: createMonitoringSubscriptionId(),
					recipient,
					scope,
					subscribedAt: now(),
					note,
				};
				doc.subscriptions.push(createdSubscription);
				await saveMonitoringSubscriptions(store.directory, doc);
				return { subscription: createdSubscription, created: true };
			});
		},
		async removeSupervisionSubscription(input) {
			const request = removeMonitoringSupervisionSubscriptionRequestSchema.parse(input);
			let resolvedRecipientWorkspaceId: string | undefined;
			let resolvedTargetWorkspaceId: string | undefined;
			let resolvedCreatorWorkspaceId: string | undefined;
			if (!("id" in request)) {
				if (!request.allForRecipient && !request.scope) {
					throw new Error("取消监督订阅时请提供订阅 ID，或同时指定收件会话与范围（或 allForRecipient）。");
				}
				resolvedRecipientWorkspaceId =
					request.recipient.workspaceId ??
					(request.recipient.projectPath
						? (await entityResolver.resolveWorkspace({ projectPath: request.recipient.projectPath })).workspaceId
						: undefined);
				if (!resolvedRecipientWorkspaceId) {
					throw new Error("取消监督订阅缺少收件会话所属项目：请提供 workspaceId 或 projectPath。");
				}
				if (request.scope?.kind === "task") {
					resolvedTargetWorkspaceId =
						request.scope.workspaceId ??
						(request.scope.projectPath
							? (await entityResolver.resolveWorkspace({ projectPath: request.scope.projectPath })).workspaceId
							: resolvedRecipientWorkspaceId);
				} else if (request.scope?.kind === "created_by_task") {
					resolvedCreatorWorkspaceId =
						request.scope.creatorWorkspaceId ??
						(request.scope.creatorProjectPath
							? (await entityResolver.resolveWorkspace({ projectPath: request.scope.creatorProjectPath }))
									.workspaceId
							: resolvedRecipientWorkspaceId);
					if (request.scope.targetWorkspaceId || request.scope.targetProjectPath) {
						resolvedTargetWorkspaceId =
							request.scope.targetWorkspaceId ??
							(await entityResolver.resolveWorkspace({ projectPath: request.scope.targetProjectPath }))
								.workspaceId;
					}
				}
			}
			const result = await runSubscriptionMutation(async () => {
				await assertCanMutateSubscriptions();
				const doc = await readMonitoringSubscriptions(store.directory);
				const kept: MonitoringSupervisionSubscription[] = [];
				const removed: MonitoringSupervisionSubscription[] = [];
				for (const sub of doc.subscriptions) {
					let matches = false;
					if ("id" in request) {
						matches = sub.id === request.id;
					} else {
						const recipientMatches =
							sub.recipient.workspaceId === resolvedRecipientWorkspaceId &&
							sub.recipient.taskId === request.recipient.taskId &&
							sub.recipient.conversationSessionId === request.recipient.conversationSessionId;
						if (recipientMatches) {
							if (request.allForRecipient) {
								matches = true;
							} else if (request.scope?.kind === "task" && sub.scope.kind === "task") {
								matches =
									sub.scope.workspaceId === resolvedTargetWorkspaceId &&
									sub.scope.taskId === request.scope.taskId;
							} else if (request.scope?.kind === "created_by_task" && sub.scope.kind === "created_by_task") {
								matches =
									sub.scope.creatorWorkspaceId === resolvedCreatorWorkspaceId &&
									sub.scope.creatorTaskId === request.scope.creatorTaskId &&
									(request.scope.creatorConversationSessionId === undefined ||
										sub.scope.creatorConversationSessionId === request.scope.creatorConversationSessionId) &&
									(resolvedTargetWorkspaceId === undefined ||
										sub.scope.targetWorkspaceId === resolvedTargetWorkspaceId);
							}
						}
					}
					if (matches) {
						removed.push(sub);
					} else {
						kept.push(sub);
					}
				}
				if (removed.length > 0) {
					await saveMonitoringSubscriptions(store.directory, {
						formatVersion: doc.formatVersion,
						subscriptions: kept,
					});
				}
				return { removedCount: removed.length, removedSubscriptions: removed };
			});
			if (result.removedSubscriptions.length > 0 && deps.onSubscriptionsRemoved) {
				const recipientsByKey = new Map<string, { workspaceId: string; conversationSessionId: string }>();
				for (const sub of result.removedSubscriptions) {
					const key = `${sub.recipient.workspaceId}\0${sub.recipient.conversationSessionId}`;
					recipientsByKey.set(key, {
						workspaceId: sub.recipient.workspaceId,
						conversationSessionId: sub.recipient.conversationSessionId,
					});
				}
				try {
					deps.onSubscriptionsRemoved([...recipientsByKey.values()]);
				} catch {
					// 主动唤醒队列清扫失败不影响退订落盘；投递前校验仍会兜底拦下。
				}
			}
			return result;
		},
	};

	return {
		api,
		loop,
		isDeliveryAuthorized: async (input) => {
			const verdict = await checkMonitoringBatchAuthorizationBySubscriptions(store.directory, input);
			if (verdict.status !== "authorized") return verdict.status;
			if (!entityResolver.checkRecipientEligibility) return "authorized";
			const eligibility = await entityResolver.checkRecipientEligibility(verdict.recipient);
			if (eligibility === "ineligible") return "unauthorized";
			if (eligibility === "deferred") return "deferred";
			if (eligibility === "indeterminate") return "indeterminate";
			return "authorized";
		},
		start: () => {
			if (isMonitoringDisabledByEnvironment()) {
				return;
			}
			loop.start();
		},
		stop: async () => {
			stopping = true;
			await patrol?.stop();
			stopped = true;
			await loop.stop();
		},
	};
}
