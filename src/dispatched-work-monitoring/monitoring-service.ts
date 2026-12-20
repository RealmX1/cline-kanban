// 把适配层、规则循环与存储装在一起的工厂。
// 运行时只需要在启动处创建它、start()，在关闭处 stop()，并把 api 放进 tRPC 上下文。

import { realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import {
	createKanbanMonitoringObserver,
	hasPatrolPeers,
	type KanbanObservationAdapterDependencies,
	type PatrolReads,
	readKanbanRuntimeProcessInstanceId,
	readKanbanRuntimeProcessLiveness,
	readLastLocalDeploymentAt,
	readLocalPatrolCards,
	readPeerPatrolCards,
} from "./kanban-observation-adapter";
import {
	type DispatchedWorkMonitoringApi,
	filterPendingItemsForListing,
	judgeMonitoringPendingItemRequestSchema,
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
} from "./monitoring-store";
import { type CreatorMessage, deliverNotifications, showSystemNotification } from "./notifications";
import { createPatrol, storageFinding } from "./patrol";
import { MONITORING_RULES } from "./rules";
import { averageDetectionDelayMs, summarizeTickDurations } from "./scorecard";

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
	/** 测试用：立即跑一拍。 */
	loop: MonitoringLoop;
}

export function createDispatchedWorkMonitoringService(
	deps: KanbanObservationAdapterDependencies &
		Partial<PatrolReads> & {
			enqueue?: (message: CreatorMessage) => Promise<void>;
			warn?: (message: string) => void;
			store?: DispatchedWorkMonitoringStore;
		},
): DispatchedWorkMonitoringService {
	const store = deps.store ?? createDispatchedWorkMonitoringStore();
	const runtimeProcessInstanceId = readKanbanRuntimeProcessInstanceId();
	const { readHistory, readGit, enqueue } = deps;
	const warn = (message: string) => deps.warn?.(`[dispatched-work-monitoring] ${message}`);
	let stopped = false;
	let stopping = false;
	let notificationFailureSince: number | null = null;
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
					if (notificationFailureSince !== null)
						result.findings.push(storageFinding("notifications.json", notificationFailureSince));
					return result;
				}
			: undefined,
		onObservation:
			patrol && enqueue
				? (o, items) => {
						void patrol.tick(o, items);
						if (!delivery && !stopped)
							delivery = deliverNotifications(store.directory, o, items, {
								owns: async () => !stopping && (await owns()),
								enqueue,
								alert: showSystemNotification,
								onStateFailure: (failed) => {
									notificationFailureSince = failed ? (notificationFailureSince ?? o.observedAt) : null;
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
	};

	return {
		api,
		loop,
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
