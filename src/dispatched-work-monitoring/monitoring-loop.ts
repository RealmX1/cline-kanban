// 监控的规则循环：每一拍读一次观察、跑一遍规则、把发现并进条目、更新成绩单、写心跳。
//
// 它由运行时启动（运行时由系统保活），不活在任何 agent 会话里。几条硬性要求：
// - 规则落盘后，只有持有心跳的实例可以触发通知和巡查。
// - 单飞、有时限：上一拍没跑完就跳过这一拍并计数；观察超时就放弃这一拍并计数。
// - 循环里的任何异常都吞掉并计数，绝不影响运行时。
// - 自己也被盯：每拍写心跳；启动时或两拍之间发现断档，就报一条「这段时间没在看」，并尽量写明原因。
//   循环在转但读不完（超时、失败、上一次观察一直没返回）同样是没在看：连续多拍就报一条。
//
// 写盘的三条约定：
// - 同一份存储只有一个写者。每拍开头和落盘前都重读心跳，发现已被另一个运行时接手就让位；
//   接手时先写一条认领心跳、再读回来确认是自己的。
// - 所有改动（每拍的归并、判定、停止时的落盘）排成一队，一个做完再做下一个。
// - 先写盘、后改内存。写盘失败时内存保持原样，这一拍算失败，下一拍从同样的状态重做；
//   重做是幂等的，唯一的副作用是事件日志里可能多出重复的行。

import { randomUUID } from "node:crypto";
import { type JudgePendingItemInput, judgePendingItem } from "./judge-pending-item";
import {
	type DispatchedWorkMonitoringStore,
	MONITORING_HEARTBEAT_FORMAT_VERSION,
	type MonitoringHeartbeat,
	prunePendingItemsForProjection,
} from "./monitoring-store";
import type { MonitoringObservation } from "./observation";
import type { PendingItem } from "./pending-item";
import { type EvaluatedRule, reconcileFindingsIntoPendingItems } from "./reconcile-findings";
import { MONITORING_RULES, type MonitoringRule, type RuleFinding } from "./rules";
import {
	type MonitoringScorecard,
	recordCountOnlyMatches,
	recordReconcileEvents,
	recordRuleEvaluations,
	recordTickOutcome,
	recordVerdict,
	type TickOutcome,
} from "./scorecard";

export const MONITORING_TICK_INTERVAL_MS = 60_000;
/** 观察阶段的时限：适配层到点就停手，把没读到的范围标成缺口。 */
export const MONITORING_TICK_OBSERVATION_BUDGET_MS = 20_000;
/** 时限之外的兜底：适配层到点还没返回，这一拍直接放弃。 */
const OBSERVATION_BACKSTOP_GRACE_MS = 10_000;
/** 运行时刚起来时会话还在恢复，等一会儿再跑第一拍。 */
const FIRST_TICK_DELAY_MS = 30_000;
/** 两次心跳之间超过这么多拍，就算有一段时间没在看。 */
const BLIND_INTERVAL_TICK_MULTIPLIER = 2.5;
/** 停机前后这么长时间内有本机部署，就把断档归因于部署。 */
const DEPLOYMENT_ATTRIBUTION_WINDOW_MS = 10 * 60_000;
const PERSIST_ITEMS_EVERY_TICKS = 10;
const PERSIST_SCORECARD_EVERY_TICKS = 5;
const SELF_ITEM_QUIET_CLOSE_MS = 24 * 60 * 60 * 1000;
/** 同一个项目连续这么多拍有范围没读到，就报一条：心跳照常不代表这个项目有人在看。 */
const COVERAGE_GAP_REPORT_AFTER_TICKS = 10;
/** 连续这么多拍没有读完一次（超时、失败或上一次观察一直没返回），就报一条。 */
const INCOMPLETE_TICKS_REPORT_AFTER_TICKS = 10;
const EVENT_LOG_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 停止时最多等这么久把内存里的状态落盘：运行时关停不能被监控拖住。 */
const STOP_FLUSH_WAIT_MS = 2_000;

/** 已经过去的事：有一段时间没在看、存储文件坏过。报出来之后安静一天自动关。 */
export const MONITOR_SELF_RULE_ID = "monitor_self";
/** 正在持续的事：循环在转但没读全。情况一恢复（连续两拍不再出现）就关。 */
export const MONITOR_COVERAGE_RULE_ID = "monitor_coverage_gap";
export const MONITOR_SELF_ORIGIN_INCIDENT_CODE = "watcher-died-with-its-host-session";

export type BlindIntervalCause = "deployment_restart" | "runtime_stopped" | "process_paused" | "unexplained";

const BLIND_INTERVAL_CAUSE_TEXT: Record<BlindIntervalCause, string> = {
	deployment_restart: "本机部署重启了运行时",
	runtime_stopped: "运行时被正常停止后又启动",
	process_paused: "运行时进程没有退出，但中间停顿了（机器休眠，或运行时卡住）",
	unexplained: "运行时被强杀、崩溃或机器断电，原因查不到",
};

export interface MonitoringLoopStatus {
	mode: "observe" | "notify";
	runtimeProcessInstanceId: string;
	loopStartedAt: number;
	tickIntervalMs: number;
	/** 最近一拍开始的时刻（不论这一拍成没成）。 */
	lastTickAt: number | null;
	lastTickOutcome: TickOutcome | null;
	lastTickDurationMs: number | null;
	/** 最近一次读完并归并的时刻。 */
	lastCompletedTickAt: number | null;
	/** 到现在连续多少拍没读完；最近一拍读完了为 0。 */
	consecutiveIncompleteTickCount: number;
	/** 最近一拍没读到的范围；最近一拍没读完时为空（那时全部范围都是未知，看 lastTickOutcome）。 */
	lastObservationGaps: MonitoringObservation["gaps"];
	lastObservedTaskCount: number | null;
}

export interface MonitoringLoopDependencies {
	onItemsChanged?: () => void;
	/** 读一次观察。到 deadlineAt 必须停手并把没读到的范围写进 gaps。 */
	observe: (deadlineAt: number) => Promise<MonitoringObservation>;
	store: DispatchedWorkMonitoringStore;
	runtimeProcessInstanceId: string;
	/**
	 * 另一个运行时进程是否还活着。同一份数据上可能同时有两个运行时（开发实例、重启交接的瞬间）：
	 * 存储只能有一个写者，所以后来者在前一个还活着并且还在跑监控时待命。
	 */
	readRuntimeProcessLiveness?: (runtimeProcessInstanceId: string) => Promise<"live" | "dead" | "unknown">;
	/** 最近一次本机部署的时刻；没有或读不到为 null。 */
	readLastDeploymentAt?: () => Promise<number | null>;
	warn?: (message: string) => void;
	now?: () => number;
	rules?: readonly MonitoringRule[];
	onObservation?: (o: MonitoringObservation, items: readonly PendingItem[]) => void;
	patrolFindings?: (o: MonitoringObservation) => Promise<{ findings: RuleFinding[]; readable: boolean }>;
	createItemId?: () => string;
	tickIntervalMs?: number;
	observationBudgetMs?: number;
	firstTickDelayMs?: number;
}

export interface MonitoringLoop {
	start(): void;
	/** 立即跑一拍（测试与启动时用）。 */
	tickNow(): Promise<TickOutcome>;
	stop(): Promise<void>;
	getStatus(): MonitoringLoopStatus;
	listPendingItems(): Promise<PendingItem[]>;
	getScorecard(): Promise<MonitoringScorecard>;
	/**
	 * 给一条发现判「确有其事 / 误报」并立即落盘。找不到条目返回 null。
	 * 本进程还没接手存储时（刚启动，或另一个运行时在跑监控）抛错，不写；写盘失败也抛错，内存不变。
	 */
	judgePendingItem(id: string, input: Omit<JudgePendingItemInput, "at">): Promise<PendingItem | null>;
}

const MONITORING_STATUS_EVIDENCE = {
	kind: "command" as const,
	locator: "kanban monitoring status",
	note: "监控循环的心跳、最近一拍的结果与没读到的范围",
};

function buildBlindIntervalFinding(input: { cause: BlindIntervalCause; fromAt: number; toAt: number }): RuleFinding {
	return {
		ruleId: MONITOR_SELF_RULE_ID,
		mergeKey: `${MONITOR_SELF_RULE_ID}:blind_interval:${input.cause}`,
		occurrenceKey: `from:${input.fromAt}`,
		reportOnlyOncePerMergeKey: false,
		headline: `监控有一段时间没在看：${BLIND_INTERVAL_CAUSE_TEXT[input.cause]}`,
		category: "inform",
		confidence: input.cause === "unexplained" ? "unsure" : "likely",
		workspaceId: null,
		taskId: null,
		taskCreatedAt: null,
		conversationSessionId: null,
		earliestSignAt: input.fromAt,
		evidence: [MONITORING_STATUS_EVIDENCE],
		suggestedNextStep:
			input.cause === "deployment_restart"
				? "部署造成的重启属于预期；这段时间里发生的事会在恢复后的第一拍补报。"
				: "这段时间里发生的事会在恢复后的第一拍补报；反复出现时查运行时为什么停。",
		suggestsNewTask: false,
		waitingOn: null,
		decision: null,
		facts: {
			variant: "blind_interval",
			cause: input.cause,
			blindFromAt: input.fromAt,
			blindToAt: input.toAt,
		},
	};
}

function buildUnreadableStoreFileFinding(
	notice: { file: string; preservedAs: string | null },
	noticedAt: number,
): RuleFinding {
	return {
		ruleId: MONITOR_SELF_RULE_ID,
		mergeKey: `${MONITOR_SELF_RULE_ID}:unreadable_store_file:${notice.file}`,
		occurrenceKey: notice.preservedAs ?? "not_preserved",
		reportOnlyOncePerMergeKey: false,
		headline: `监控自己的存储文件 ${notice.file} 内容坏了，已按空的重新开始：之前的条目或成绩可能不在了`,
		category: "inform",
		confidence: "certain",
		workspaceId: null,
		taskId: null,
		taskCreatedAt: null,
		conversationSessionId: null,
		earliestSignAt: noticedAt,
		evidence: [MONITORING_STATUS_EVIDENCE],
		suggestedNextStep:
			notice.preservedAs === null
				? "坏掉的文件没能改名留存；事件日志里仍有完整历史。"
				: "坏掉的文件已改名留存在监控的存储目录里（文件名见 facts）；事件日志里仍有完整历史。",
		suggestsNewTask: false,
		waitingOn: null,
		decision: null,
		facts: { variant: "unreadable_store_file", file: notice.file, preservedAs: notice.preservedAs },
	};
}

function buildCoverageGapFinding(input: {
	workspaceId: string;
	sinceAt: number;
	scopes: readonly string[];
}): RuleFinding {
	return {
		ruleId: MONITOR_COVERAGE_RULE_ID,
		mergeKey: `${MONITOR_COVERAGE_RULE_ID}:project:${input.workspaceId}`,
		occurrenceKey: `since:${input.sinceAt}`,
		reportOnlyOncePerMergeKey: false,
		headline: "监控循环在转，但有一个项目连续多拍没读全：这个项目里的情况是未知，不是正常",
		category: "inform",
		confidence: "certain",
		workspaceId: input.workspaceId,
		taskId: null,
		taskCreatedAt: null,
		conversationSessionId: null,
		earliestSignAt: input.sinceAt,
		evidence: [{ ...MONITORING_STATUS_EVIDENCE, note: "最近一拍没读到的范围与原因" }],
		suggestedNextStep: "看 status 里没读到的原因；持续超时说明这个项目的在途卡太多或磁盘太慢，需要调整每拍的读取量。",
		suggestsNewTask: false,
		waitingOn: null,
		decision: null,
		facts: { variant: "coverage_gap", gapSinceAt: input.sinceAt, scopes: [...input.scopes].sort().join(",") },
	};
}

function buildLoopNotCompletingFinding(input: {
	sinceAt: number;
	ticks: number;
	lastOutcome: TickOutcome;
}): RuleFinding {
	return {
		ruleId: MONITOR_COVERAGE_RULE_ID,
		mergeKey: `${MONITOR_COVERAGE_RULE_ID}:loop_not_completing`,
		occurrenceKey: `since:${input.sinceAt}`,
		reportOnlyOncePerMergeKey: false,
		headline: "监控循环在转，但连续多拍没有读完一次：这段时间所有项目的情况都是未知，不是正常",
		category: "inform",
		confidence: "certain",
		workspaceId: null,
		taskId: null,
		taskCreatedAt: null,
		conversationSessionId: null,
		earliestSignAt: input.sinceAt,
		evidence: [MONITORING_STATUS_EVIDENCE],
		suggestedNextStep: "看 status 里最近一拍的结果；一直超时或一直被跳过说明读取卡住了，需要查运行时。",
		suggestsNewTask: true,
		waitingOn: null,
		decision: null,
		facts: {
			variant: "loop_not_completing",
			incompleteSinceAt: input.sinceAt,
			consecutiveIncompleteTicks: input.ticks,
			lastOutcome: input.lastOutcome,
		},
	};
}

const SELF_EVALUATED_RULES: readonly EvaluatedRule[] = [
	{
		ruleId: MONITOR_SELF_RULE_ID,
		originIncidentCode: MONITOR_SELF_ORIGIN_INCIDENT_CODE,
		requiredScopes: [],
		succeeded: true,
		absenceClosePolicy: { kind: "after_quiet_ms", ms: SELF_ITEM_QUIET_CLOSE_MS },
	},
	{
		ruleId: MONITOR_COVERAGE_RULE_ID,
		originIncidentCode: MONITOR_SELF_ORIGIN_INCIDENT_CODE,
		requiredScopes: [],
		succeeded: true,
		absenceClosePolicy: { kind: "consecutive_ticks", ticks: 2 },
	},
];

type SettledTickOutcome = Exclude<TickOutcome, "standing_by_other_runtime_active">;

interface CoverageGapStreak {
	ticks: number;
	sinceAt: number;
	scopes: readonly string[];
}

export function createDispatchedWorkMonitoringLoop(deps: MonitoringLoopDependencies): MonitoringLoop {
	const now = deps.now ?? Date.now;
	const rules = deps.rules ?? MONITORING_RULES;
	const createItemId = deps.createItemId ?? (() => `pending-item-${randomUUID()}`);
	const tickIntervalMs = deps.tickIntervalMs ?? MONITORING_TICK_INTERVAL_MS;
	const observationBudgetMs = deps.observationBudgetMs ?? MONITORING_TICK_OBSERVATION_BUDGET_MS;
	const loopStartedAt = now();
	const me = deps.runtimeProcessInstanceId;

	let timer: NodeJS.Timeout | null = null;
	let firstTickTimer: NodeJS.Timeout | null = null;
	let stopped = false;
	let inFlight: Promise<TickOutcome> | null = null;
	/** 兜底超时之后仍未返回的观察：它结束之前不再读新的观察。 */
	let abandonedObservation: Promise<unknown> | null = null;

	// 已经落盘的状态在内存里的副本。只在写盘成功之后才换成新的。
	let items: PendingItem[] | null = null;
	let scorecard: MonitoringScorecard | null = null;
	let absentTickCountByItemId = new Map<string, number>();
	/** 每个项目连续多少拍有范围没读到、从哪一拍开始、最近一次是哪些范围。 */
	let coverageGapStreakByWorkspaceId = new Map<string, CoverageGapStreak>();
	/** 连续多少拍没读完、从哪一拍开始；最近一拍读完了为 null。 */
	let incompleteStreak: { ticks: number; sinceAt: number } | null = null;
	/** 这一串「没读完」有没有写成过条目。写盘一直失败时写不成：恢复后的第一拍要补报。 */
	let incompleteStreakReported = false;
	/** 已经发现、还没写成条目的断档。写盘成功才清空，中间的拍失败不会把它弄丢。 */
	let pendingBlind: { cause: BlindIntervalCause; fromAt: number } | null = null;
	let pendingUnreadableFileNotices: { file: string; preservedAs: string | null }[] = [];
	/** 本进程是否已经接手存储（成为唯一写者）。 */
	let ownsStore = false;
	let lastAttemptAt: number | null = null;
	let lastCompletedTickAt: number | null = null;
	let lastTickOutcome: TickOutcome | null = null;
	let lastTickDurationMs: number | null = null;
	let lastObservationGaps: MonitoringObservation["gaps"] = [];
	let lastObservedTaskCount: number | null = null;
	let lastKnownInstanceId: string | null = null;
	let lastEventLogPruneAt: number | null = null;
	let ticksSinceItemsPersisted = 0;
	let ticksSinceScorecardPersisted = 0;
	let warnedFailureCount = 0;

	const warn = (message: string): void => {
		try {
			deps.warn?.(message);
		} catch {
			// 报错通道自己坏了也不能影响循环。
		}
	};

	/** 所有改存储的动作排成一队。 */
	let mutationQueue: Promise<unknown> = Promise.resolve();
	const runExclusive = <TResult>(work: () => Promise<TResult>): Promise<TResult> => {
		const result = mutationQueue.then(work, work);
		mutationQueue = result.catch(() => {});
		return result;
	};

	const ensureLoaded = async (): Promise<{ items: PendingItem[]; scorecard: MonitoringScorecard }> => {
		if (items === null) {
			items = await deps.store.readPendingItems();
		}
		if (scorecard === null) {
			scorecard = await deps.store.readScorecard(now());
		}
		return { items, scorecard };
	};

	const writeHeartbeat = async (
		at: number,
		gracefullyStoppedAt: number | null,
		unreportedBlindSince: number | null = pendingBlind?.fromAt ?? null,
	): Promise<void> => {
		await deps.store.writeHeartbeat({
			formatVersion: MONITORING_HEARTBEAT_FORMAT_VERSION,
			runtimeProcessInstanceId: me,
			loopStartedAt,
			lastTickAt: at,
			tickIntervalMs,
			gracefullyStoppedAt,
			unreportedBlindSince,
		});
	};

	/** 存储已被另一个运行时接手：本进程让位，内存里的副本作废。 */
	const yieldStore = (): void => {
		ownsStore = false;
		items = null;
		scorecard = null;
		absentTickCountByItemId = new Map();
	};

	const isHeldByAnotherRuntime = (heartbeat: MonitoringHeartbeat | null): boolean =>
		heartbeat !== null && heartbeat.runtimeProcessInstanceId !== me;

	const attributeRestart = async (previous: MonitoringHeartbeat, at: number): Promise<BlindIntervalCause> => {
		try {
			const lastDeploymentAt = (await deps.readLastDeploymentAt?.()) ?? null;
			if (
				lastDeploymentAt !== null &&
				lastDeploymentAt >= previous.lastTickAt - DEPLOYMENT_ATTRIBUTION_WINDOW_MS &&
				lastDeploymentAt <= at + DEPLOYMENT_ATTRIBUTION_WINDOW_MS
			) {
				return "deployment_restart";
			}
		} catch {
			// 读不到部署记录就照原样报。
		}
		return previous.gracefullyStoppedAt !== null ? "runtime_stopped" : "unexplained";
	};

	/** 每拍开头：确认本进程是（或成为）这份存储唯一的写者。返回 false 表示这一拍待命。 */
	const confirmStoreOwnership = async (startedAt: number): Promise<boolean> => {
		const heartbeat = await deps.store.readHeartbeat();
		if (ownsStore) {
			if (isHeldByAnotherRuntime(heartbeat)) {
				yieldStore();
				return false;
			}
			if (lastAttemptAt !== null && startedAt - lastAttemptAt > BLIND_INTERVAL_TICK_MULTIPLIER * tickIntervalMs) {
				pendingBlind ??= { cause: "process_paused", fromAt: lastAttemptAt };
			}
			return true;
		}
		if (heartbeat && isHeldByAnotherRuntime(heartbeat)) {
			const previousStillTicking =
				heartbeat.gracefullyStoppedAt === null &&
				startedAt - heartbeat.lastTickAt <= BLIND_INTERVAL_TICK_MULTIPLIER * heartbeat.tickIntervalMs;
			if (previousStillTicking) {
				const liveness = (await deps.readRuntimeProcessLiveness?.(heartbeat.runtimeProcessInstanceId)) ?? "dead";
				if (liveness !== "dead") {
					return false;
				}
			}
			// 上一个进程留下的、还没写成条目的断档接着算；否则看它最后一拍到现在隔了多久。
			const blindFromAt =
				heartbeat.unreportedBlindSince ??
				(startedAt - heartbeat.lastTickAt > BLIND_INTERVAL_TICK_MULTIPLIER * heartbeat.tickIntervalMs
					? heartbeat.lastTickAt
					: null);
			if (blindFromAt !== null && pendingBlind === null) {
				pendingBlind = { cause: await attributeRestart(heartbeat, startedAt), fromAt: blindFromAt };
			}
		}
		// 先认领再确认：两个运行时同时接手时，后写的那个留下，先写的读回来发现不是自己就待命。
		await writeHeartbeat(startedAt, null);
		if (isHeldByAnotherRuntime(await deps.store.readHeartbeat())) {
			return false;
		}
		ownsStore = true;
		// 接手时从盘上重读：待命期间内存里的副本可能已经过时。
		items = null;
		scorecard = null;
		absentTickCountByItemId = new Map();
		return true;
	};

	/**
	 * 一拍的收尾：把这一拍的发现并进条目、记成绩、写盘，写成之后才更新内存。
	 * observation 为 null 表示这一拍没读完：只处理监控自己的发现，别的条目一概不动。
	 */
	const settleTick = (input: {
		startedAt: number;
		outcome: SettledTickOutcome;
		observation: MonitoringObservation | null;
	}): Promise<"settled" | "yielded" | "stopped"> =>
		runExclusive(async () => {
			const { startedAt, outcome, observation } = input;
			if (stopped) {
				// 停止之后才跑完的拍不再写盘：停止时已经落过一次，再写会盖掉「正常停止」的记号。
				return "stopped";
			}
			if (isHeldByAnotherRuntime(await deps.store.readHeartbeat())) {
				yieldStore();
				return "yielded";
			}
			const state = await ensureLoaded();
			const unreadableFileNotices = [...pendingUnreadableFileNotices, ...deps.store.takeUnreadableFileNotices()];
			pendingUnreadableFileNotices = unreadableFileNotices;
			const observedAt = observation?.observedAt ?? startedAt;
			const nextScorecard = structuredClone(state.scorecard);

			const findings: RuleFinding[] = [];
			if (pendingBlind) {
				findings.push(buildBlindIntervalFinding({ ...pendingBlind, toAt: startedAt }));
			}
			for (const notice of unreadableFileNotices) {
				findings.push(buildUnreadableStoreFileFinding(notice, startedAt));
			}

			let nextCoverageGapStreaks = coverageGapStreakByWorkspaceId;
			if (observation) {
				const gapScopesByWorkspaceId = new Map<string, Set<string>>();
				for (const gap of observation.gaps) {
					const scopes = gapScopesByWorkspaceId.get(gap.workspaceId) ?? new Set<string>();
					scopes.add(gap.scope);
					gapScopesByWorkspaceId.set(gap.workspaceId, scopes);
				}
				nextCoverageGapStreaks = new Map();
				for (const [workspaceId, scopes] of gapScopesByWorkspaceId) {
					const previous = coverageGapStreakByWorkspaceId.get(workspaceId);
					nextCoverageGapStreaks.set(workspaceId, {
						ticks: (previous?.ticks ?? 0) + 1,
						sinceAt: previous?.sinceAt ?? observedAt,
						scopes: [...scopes],
					});
				}
			}
			// 这一拍没读完时，各项目读没读全是未知：已经报出来的缺口照旧报着，不因为没看到就关。
			for (const [workspaceId, streak] of nextCoverageGapStreaks) {
				if (streak.ticks >= COVERAGE_GAP_REPORT_AFTER_TICKS) {
					findings.push(buildCoverageGapFinding({ workspaceId, sinceAt: streak.sinceAt, scopes: streak.scopes }));
				}
			}
			const nextIncompleteStreak =
				outcome === "completed"
					? null
					: { ticks: (incompleteStreak?.ticks ?? 0) + 1, sinceAt: incompleteStreak?.sinceAt ?? startedAt };
			const reportingIncompleteStreak =
				nextIncompleteStreak !== null && nextIncompleteStreak.ticks >= INCOMPLETE_TICKS_REPORT_AFTER_TICKS;
			if (nextIncompleteStreak && reportingIncompleteStreak) {
				findings.push(buildLoopNotCompletingFinding({ ...nextIncompleteStreak, lastOutcome: outcome }));
			} else if (
				nextIncompleteStreak === null &&
				incompleteStreak !== null &&
				incompleteStreak.ticks >= INCOMPLETE_TICKS_REPORT_AFTER_TICKS &&
				!incompleteStreakReported
			) {
				// 刚恢复，而之前那一长串没读完一直没能写成条目（连写盘都失败时就是这样）：补报一次，
				// 不让这段时间不留痕迹。它两拍之后按情况消失关闭。
				findings.push(buildLoopNotCompletingFinding({ ...incompleteStreak, lastOutcome: "failed" }));
			}

			const evaluatedRules: EvaluatedRule[] = [...SELF_EVALUATED_RULES];
			if (observation) {
				if (deps.patrolFindings) {
					const patrol = await deps.patrolFindings(observation);
					for (const ruleId of ["patrol", "patrol_failure", "monitor_storage"]) {
						evaluatedRules.push({
							ruleId,
							originIncidentCode: "hourly-patrol",
							requiredScopes: ruleId === "patrol" ? ["tasks"] : [],
							succeeded: ruleId === "monitor_storage" || patrol.readable,
							absenceClosePolicy: { kind: "consecutive_ticks", ticks: 2 },
						});
					}
					findings.push(...patrol.findings);
				}
				for (const rule of rules) {
					let succeeded = true;
					try {
						const ruleFindings = rule.evaluate(observation);
						if (rule.reporting === "count_only") {
							recordCountOnlyMatches(
								nextScorecard,
								{ ruleId: rule.id, originIncidentCode: rule.originIncidentCode },
								ruleFindings.map((finding) => ({
									occurrenceIdentity: `${finding.mergeKey}|${finding.occurrenceKey}`,
									createdByTask: finding.facts.createdByTask === true,
								})),
							);
							continue;
						}
						findings.push(...ruleFindings);
					} catch (error) {
						succeeded = false;
						warn(`rule ${rule.id} failed: ${error instanceof Error ? error.message : String(error)}`);
					}
					evaluatedRules.push({
						ruleId: rule.id,
						originIncidentCode: rule.originIncidentCode,
						requiredScopes: rule.requiredScopes,
						coversMergeKey: rule.coversMergeKey?.bind(rule, observation),
						succeeded,
						absenceClosePolicy: { kind: "consecutive_ticks", ticks: 2 },
					});
				}
			}

			const reconciled = reconcileFindingsIntoPendingItems({
				items: state.items,
				findings,
				evaluatedRules,
				gaps: observation?.gaps ?? [],
				observedAt,
				instanceId: observation?.instanceId ?? lastKnownInstanceId,
				absentTickCountByItemId,
				createItemId,
			});
			const nextItems = prunePendingItemsForProjection(reconciled.items, observedAt);

			recordRuleEvaluations(nextScorecard, evaluatedRules);
			recordReconcileEvents(
				nextScorecard,
				reconciled.events,
				new Map(evaluatedRules.map((rule) => [rule.ruleId, rule.originIncidentCode])),
			);
			recordTickOutcome(nextScorecard, outcome, {
				durationMs: outcome === "skipped_previous_still_running" ? null : now() - startedAt,
				partialObservation: observation !== null && observation.gaps.length > 0,
			});

			// 写盘：事件 → 条目 → 成绩单 → 心跳。任何一步失败都抛出去，下面的内存更新不会发生。
			if (reconciled.events.length > 0) {
				const itemById = new Map(nextItems.map((item) => [item.id, item]));
				await deps.store.appendEvents(
					reconciled.events.map((event) => ({ ...event, item: itemById.get(event.itemId) ?? null })),
					observedAt,
				);
			}
			const persistItems = reconciled.materiallyChanged || ticksSinceItemsPersisted + 1 >= PERSIST_ITEMS_EVERY_TICKS;
			if (persistItems) {
				await deps.store.writePendingItems(nextItems);
				if (reconciled.materiallyChanged) deps.onItemsChanged?.();
			}
			const persistScorecard =
				reconciled.events.length > 0 || ticksSinceScorecardPersisted + 1 >= PERSIST_SCORECARD_EVERY_TICKS;
			if (persistScorecard) {
				await deps.store.writeScorecard(nextScorecard);
			}
			// 断档的发现到这里已经在条目里了，心跳里不再留「还没报」的记号。
			await writeHeartbeat(startedAt, null, null);

			pendingBlind = null;
			pendingUnreadableFileNotices = [];
			items = nextItems;
			scorecard = nextScorecard;
			absentTickCountByItemId = reconciled.absentTickCountByItemId;
			coverageGapStreakByWorkspaceId = nextCoverageGapStreaks;
			incompleteStreakReported =
				nextIncompleteStreak !== null && (incompleteStreakReported || reportingIncompleteStreak);
			incompleteStreak = nextIncompleteStreak;
			ticksSinceItemsPersisted = persistItems ? 0 : ticksSinceItemsPersisted + 1;
			ticksSinceScorecardPersisted = persistScorecard ? 0 : ticksSinceScorecardPersisted + 1;
			if (observation) {
				lastCompletedTickAt = startedAt;
				lastKnownInstanceId = observation.instanceId;
				lastObservationGaps = observation.gaps;
				lastObservedTaskCount = observation.tasks.length;
				deps.onObservation?.(observation, nextItems);
			} else {
				// 没读完的一拍：上一拍的缺口已经过时，留着会让人以为只有那几处没读到。
				lastObservationGaps = [];
				lastObservedTaskCount = null;
			}
			if (lastEventLogPruneAt === null || startedAt - lastEventLogPruneAt >= EVENT_LOG_PRUNE_INTERVAL_MS) {
				lastEventLogPruneAt = startedAt;
				await deps.store.pruneExpiredEventLogs(startedAt).catch(() => {});
			}
			return "settled";
		});

	const runTick = async (startedAt: number): Promise<TickOutcome> => {
		if (!(await confirmStoreOwnership(startedAt))) {
			return "standing_by_other_runtime_active";
		}
		lastAttemptAt = startedAt;

		let outcome: SettledTickOutcome;
		let observation: MonitoringObservation | null = null;
		if (abandonedObservation) {
			// 上一次观察到现在还没返回：不再叠一个新的上去，但这一拍照样记账、照样能报「一直没读完」。
			outcome = "skipped_previous_still_running";
		} else {
			const observationPromise = deps.observe(startedAt + observationBudgetMs);
			let backstopTimer: NodeJS.Timeout | null = null;
			const backstop = new Promise<"timed_out">((resolve) => {
				backstopTimer = setTimeout(() => resolve("timed_out"), observationBudgetMs + OBSERVATION_BACKSTOP_GRACE_MS);
				backstopTimer.unref();
			});
			try {
				const raced = await Promise.race([observationPromise, backstop]);
				if (raced === "timed_out") {
					abandonedObservation = observationPromise
						.catch(() => {})
						.finally(() => {
							abandonedObservation = null;
						});
					outcome = "timed_out";
				} else {
					observation = raced;
					outcome = "completed";
				}
			} catch (error) {
				outcome = "failed";
				noteFailure(error);
			} finally {
				if (backstopTimer !== null) {
					clearTimeout(backstopTimer);
				}
			}
		}
		const settled = await settleTick({ startedAt, outcome, observation });
		return settled === "yielded" ? "standing_by_other_runtime_active" : outcome;
	};

	const noteFailure = (error: unknown): void => {
		warnedFailureCount += 1;
		// 持续失败时不刷屏：第一次报，之后每 60 次报一次。
		if (warnedFailureCount === 1 || warnedFailureCount % 60 === 0) {
			warn(`tick failed (${warnedFailureCount} so far): ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	const tickNow = async (): Promise<TickOutcome> => {
		if (inFlight) {
			// 上一拍还在跑（多半卡在写盘上）：只记一笔，不排第二拍。
			await runExclusive(async () => {
				if (ownsStore) {
					recordTickOutcome((await ensureLoaded()).scorecard, "skipped_previous_still_running", {
						durationMs: null,
						partialObservation: false,
					});
				}
			}).catch(() => {});
			lastTickOutcome = "skipped_previous_still_running";
			return "skipped_previous_still_running";
		}
		const startedAt = now();
		const run = (async (): Promise<TickOutcome> => {
			try {
				return await runTick(startedAt);
			} catch (error) {
				// 认领、归并或写盘失败：内存里的条目和成绩没有动过，只记一笔失败。
				noteFailure(error);
				lastAttemptAt = startedAt;
				incompleteStreak = {
					ticks: (incompleteStreak?.ticks ?? 0) + 1,
					sinceAt: incompleteStreak?.sinceAt ?? startedAt,
				};
				lastObservationGaps = [];
				lastObservedTaskCount = null;
				await runExclusive(async () => {
					if (scorecard) {
						recordTickOutcome(scorecard, "failed", { durationMs: now() - startedAt, partialObservation: false });
					}
				}).catch(() => {});
				return "failed";
			}
		})();
		inFlight = run;
		try {
			const outcome = await run;
			lastTickOutcome = outcome;
			lastTickDurationMs = now() - startedAt;
			return outcome;
		} finally {
			inFlight = null;
		}
	};

	return {
		start() {
			if (timer || stopped) {
				return;
			}
			firstTickTimer = setTimeout(() => {
				firstTickTimer = null;
				void tickNow();
			}, deps.firstTickDelayMs ?? FIRST_TICK_DELAY_MS);
			firstTickTimer.unref();
			timer = setInterval(() => {
				if (!stopped) {
					void tickNow();
				}
			}, tickIntervalMs);
			timer.unref();
		},
		tickNow,
		async stop() {
			stopped = true;
			if (firstTickTimer) {
				clearTimeout(firstTickTimer);
				firstTickTimer = null;
			}
			if (timer) {
				clearInterval(timer);
				timer = null;
			}
			// 不等在途的那一拍读完（可能要几十秒）：它读完之后发现已经停止，就不会再写盘。
			const flush = runExclusive(async () => {
				// 待命的进程从没接手过存储，停的时候也不写；已经被别人接手的同理。
				if (!ownsStore || isHeldByAnotherRuntime(await deps.store.readHeartbeat())) {
					return;
				}
				if (items !== null) {
					await deps.store.writePendingItems(items);
				}
				if (scorecard !== null) {
					await deps.store.writeScorecard(scorecard);
				}
				if (lastAttemptAt !== null) {
					await writeHeartbeat(lastAttemptAt, now());
				}
			}).catch((error: unknown) => {
				warn(`flush on stop failed: ${error instanceof Error ? error.message : String(error)}`);
			});
			let waitTimer: NodeJS.Timeout | null = null;
			await Promise.race([
				flush,
				new Promise<void>((resolve) => {
					waitTimer = setTimeout(resolve, STOP_FLUSH_WAIT_MS);
					waitTimer.unref();
				}),
			]);
			if (waitTimer !== null) {
				clearTimeout(waitTimer);
			}
		},
		getStatus() {
			return {
				mode: deps.onObservation ? "notify" : "observe",
				runtimeProcessInstanceId: me,
				loopStartedAt,
				tickIntervalMs,
				lastTickAt: lastAttemptAt,
				lastTickOutcome,
				lastTickDurationMs,
				lastCompletedTickAt,
				consecutiveIncompleteTickCount: incompleteStreak?.ticks ?? 0,
				lastObservationGaps,
				lastObservedTaskCount,
			};
		},
		async listPendingItems() {
			// 待命时内存里没有权威副本，直接读盘上另一个运行时写的那份。
			// 自己是写者时排进同一队再读：不和正在落盘的一拍抢着加载，排到时已经让位的话按非写者读。
			return ownsStore
				? await runExclusive(async () =>
						ownsStore
							? [...(await ensureLoaded()).items]
							: await deps.store.readPendingItems({ asNonWriter: true }),
					)
				: await deps.store.readPendingItems({ asNonWriter: true });
		},
		async getScorecard() {
			return ownsStore
				? await runExclusive(async () =>
						ownsStore
							? (await ensureLoaded()).scorecard
							: await deps.store.readScorecard(now(), { asNonWriter: true }),
					)
				: await deps.store.readScorecard(now(), { asNonWriter: true });
		},
		judgePendingItem(id, input) {
			return runExclusive(async () => {
				if (!ownsStore || stopped) {
					throw new Error("监控循环还没接手存储（运行时刚启动、正在停止，或另一个运行时正在跑监控），稍后再试。");
				}
				if (isHeldByAnotherRuntime(await deps.store.readHeartbeat())) {
					yieldStore();
					throw new Error("监控的存储刚被另一个运行时接手，稍后再试。");
				}
				const state = await ensureLoaded();
				const index = state.items.findIndex((item) => item.id === id);
				const existing = state.items[index];
				if (!existing) {
					return null;
				}
				const at = now();
				const judged = judgePendingItem(existing, { ...input, at });
				if (!judged.event) {
					return existing;
				}
				const nextItems = [...state.items];
				nextItems[index] = judged.item;
				const nextScorecard = structuredClone(state.scorecard);
				recordVerdict(
					nextScorecard,
					judged.event,
					existing.source.kind === "rule" ? existing.source.originIncidentCode : "hourly-patrol",
				);
				// 先写盘再改内存：写盘失败时这次判定等于没发生，调用方会收到错误，可以原样重试。
				await deps.store.appendEvents([{ ...judged.event, item: judged.item }], at);
				await deps.store.writePendingItems(nextItems);
				deps.onItemsChanged?.();
				await deps.store.writeScorecard(nextScorecard);
				items = nextItems;
				scorecard = nextScorecard;
				ticksSinceItemsPersisted = 0;
				ticksSinceScorecardPersisted = 0;
				return judged.item;
			});
		},
	};
}
