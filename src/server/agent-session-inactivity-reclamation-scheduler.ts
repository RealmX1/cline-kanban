// 会话回收调度器：按固定 tick 扫描 durable 期限账本，对到期且仍然有效的记录执行回收。
//
// 三条刻意的设计决定：
//  1. **单一 setInterval 而非每 task 一个 timer**。task 数量无上界，per-task timer 意味着无上界的
//     timer 与 unref 管理；tick 时按账本快照批量判定更简单，也天然能处理「进程重启后账本里躺着一堆
//     早已到期的记录」。
//  2. **账本里存的是绝对 eligibleAt**，所以 Kanban / OS 停机期间流逝的墙钟时间自然计入——重启恢复
//     不需要任何补偿逻辑，扫描到「已过期」直接执行即可。
//  3. **陈旧定时器双重防护**：真正动手前重新比对 (incarnationId, turnSequence) 与当前 summary，并复查
//     该会话此刻是否仍处于计时态。任一不匹配一律置 superseded 并放弃回收——宁可漏回收，绝不误杀一个
//     已经继续跑起来的会话。
import { readAgentSessionUserTurnIdleProcessRetentionDurationMinutes } from "../config/runtime-config";
import { isAgentWaitingToSelfResumeAfterUsageLimit } from "../core/agent-turn-failure-reported-by-harness";
import type { RuntimeAgentSessionReclamationOutcome, RuntimeTaskSessionSummary } from "../core/api-contract";
import {
	isAgentSessionRuntimeReclamationDue,
	isReclamationDeadlineStillCurrentForSession,
} from "../core/session-activity";
import {
	logAgentSessionRetentionInfo,
	logAgentSessionRetentionWarning,
} from "../diagnostics/agent-session-retention-logger";
import {
	markAgentRaisedPendingUserDecisionsReclaimed,
	unmarkAgentRaisedPendingUserDecisionsReclaimedForAbortedAttempt,
} from "../state/agent-raised-pending-user-decision-store";
import {
	isLiveAgentSessionReclamationState,
	type PersistedAgentSessionReclamationDeadlineRecord,
	readAllAgentSessionReclamationDeadlineRecords,
	recordAgentSessionRetentionDeadline,
	refreshAgentSessionUserTurnIdleProcessRetentionDeadline,
	supersedeAgentSessionRetentionDeadlinesForTask,
	updateAgentSessionReclamationProgress,
} from "../state/agent-session-reclamation-deadline-store";
import { hasSessionOwnedBackgroundAgentExecutionRequiringRetention } from "../state/session-owned-background-agent-executions";
import { isAgentSessionRetentionDeadlineBearing } from "./agent-session-response-generation-stop-observer";
import { AgentSessionReclamationAbortedBeforeTerminationError } from "./transport-aware-agent-session-reclamation";

// tick 间隔：小时级的宽限期下，60 秒的判定粒度绰绰有余，而扫描成本（每 workspace 读一个小 JSON）
// 可以忽略。刻意不做成可配置——粒度不是产品决策。
export const AGENT_SESSION_RECLAMATION_SWEEP_INTERVAL_MS = 60_000;
// 持续推迟回收时每条记录的 info 日志节流窗口，避免 60 秒 sweep 持续刷屏。
const NATIVE_TURN_RECHECK_DEFERRED_LOG_INTERVAL_MS = 15 * 60_000;

// 回收失败后的指数退避：4s 起步、逐次翻倍、30 分钟封顶。封顶是为了让「宿主机层面卡住的僵尸进程」
// 保持低频重试而不是永久刷日志。
const RECLAIM_RETRY_INITIAL_BACKOFF_MS = 4_000;
const RECLAIM_RETRY_MAX_BACKOFF_MS = 30 * 60_000;

export function computeReclaimRetryBackoffMs(attemptCount: number): number {
	const exponent = Math.max(0, attemptCount - 1);
	// 2 ** exponent 在 attemptCount 很大时会溢出成 Infinity，Math.min 仍然给出封顶值，故无需额外守卫。
	return Math.min(RECLAIM_RETRY_INITIAL_BACKOFF_MS * 2 ** exponent, RECLAIM_RETRY_MAX_BACKOFF_MS);
}

export interface AgentSessionReclamationRequest {
	workspaceId: string;
	record: PersistedAgentSessionReclamationDeadlineRecord;
	summary: RuntimeTaskSessionSummary;
	attemptedAt: number;
}

export type AgentSessionReclamationExecutor = (
	request: AgentSessionReclamationRequest,
) => Promise<RuntimeAgentSessionReclamationOutcome>;

// 一次扫描的结果，供测试断言与诊断日志使用（不落盘——账本里已有逐条记录）。
export interface AgentSessionReclamationSweepResult {
	inspectedRecordCount: number;
	skippedNotDueCount: number;
	skippedBackoffCount: number;
	supersededStaleCount: number;
	reclaimedCount: number;
	failedCount: number;
}

function createEmptySweepResult(): AgentSessionReclamationSweepResult {
	return {
		inspectedRecordCount: 0,
		skippedNotDueCount: 0,
		skippedBackoffCount: 0,
		supersededStaleCount: 0,
		reclaimedCount: 0,
		failedCount: 0,
	};
}

export interface CreateAgentSessionInactivityReclamationSchedulerOptions {
	// 按 workspaceId + taskId 取当前内存里的会话 summary。返回 null = 该会话已不在内存中
	// （服务重启、项目被移除、会话已被清理）⇒ 没有可回收的运行时，记录置 superseded。
	getTaskSessionSummary: (workspaceId: string, taskId: string) => RuntimeTaskSessionSummary | null;
	reclaimAgentSession: AgentSessionReclamationExecutor;
	hasBackgroundAgentExecutionRequiringRetention?: typeof hasSessionOwnedBackgroundAgentExecutionRequiringRetention;
	isIdleContextCompactionInFlight?: (workspaceId: string, taskId: string) => boolean;
	inspectNativeTurnExecutionBeforeReviewReclamation?: (
		workspaceId: string,
		taskId: string,
	) => Promise<"allow_reclamation" | "defer_reclamation">;
	// 同步终检：在写 reclaiming / 标待答 / 真正终止前的同一事件循环 tick 复核会话是否仍可回收，
	// 阻断原生核验与实际强杀之间的异步 TOCTOU 竞态。
	isSessionStillEligibleForScheduledReclamationSynchronously?: (
		workspaceId: string,
		record: PersistedAgentSessionReclamationDeadlineRecord,
	) => boolean;
	now?: () => number;
	sweepIntervalMs?: number;
	readAllDeadlineRecords?: typeof readAllAgentSessionReclamationDeadlineRecords;
	readUserTurnIdleProcessRetentionDurationMinutes?: typeof readAgentSessionUserTurnIdleProcessRetentionDurationMinutes;
	refreshUserTurnIdleProcessRetentionDeadline?: typeof refreshAgentSessionUserTurnIdleProcessRetentionDeadline;
	recordRetentionDeadline?: typeof recordAgentSessionRetentionDeadline;
	updateReclamationProgress?: typeof updateAgentSessionReclamationProgress;
	supersedeRetentionDeadlines?: typeof supersedeAgentSessionRetentionDeadlinesForTask;
	markPendingUserDecisionsReclaimed?: typeof markAgentRaisedPendingUserDecisionsReclaimed;
	unmarkPendingUserDecisionsReclaimed?: typeof unmarkAgentRaisedPendingUserDecisionsReclaimedForAbortedAttempt;
	onReclamationOutcome?: (input: {
		workspaceId: string;
		record: PersistedAgentSessionReclamationDeadlineRecord;
		outcome: RuntimeAgentSessionReclamationOutcome;
	}) => void;
}

export interface AgentSessionInactivityReclamationScheduler {
	// 启动：立即跑一次扫描（重启恢复），随后按 tick 周期扫描。
	start(): void;
	stop(): void;
	// 测试与手动触发用：跑一次扫描并返回统计。
	runSweepNow(): Promise<AgentSessionReclamationSweepResult>;
}

export function createAgentSessionInactivityReclamationScheduler(
	options: CreateAgentSessionInactivityReclamationSchedulerOptions,
): AgentSessionInactivityReclamationScheduler {
	const now = options.now ?? (() => Date.now());
	const sweepIntervalMs = options.sweepIntervalMs ?? AGENT_SESSION_RECLAMATION_SWEEP_INTERVAL_MS;
	const readAllDeadlineRecords = options.readAllDeadlineRecords ?? readAllAgentSessionReclamationDeadlineRecords;
	const readUserTurnIdleProcessRetentionDurationMinutes =
		options.readUserTurnIdleProcessRetentionDurationMinutes ??
		readAgentSessionUserTurnIdleProcessRetentionDurationMinutes;
	const refreshUserTurnIdleProcessRetentionDeadline =
		options.refreshUserTurnIdleProcessRetentionDeadline ?? refreshAgentSessionUserTurnIdleProcessRetentionDeadline;
	const recordRetentionDeadline = options.recordRetentionDeadline ?? recordAgentSessionRetentionDeadline;
	const updateReclamationProgress = options.updateReclamationProgress ?? updateAgentSessionReclamationProgress;
	const supersedeRetentionDeadlines =
		options.supersedeRetentionDeadlines ?? supersedeAgentSessionRetentionDeadlinesForTask;
	const markPendingUserDecisionsReclaimed =
		options.markPendingUserDecisionsReclaimed ?? markAgentRaisedPendingUserDecisionsReclaimed;
	const unmarkPendingUserDecisionsReclaimed =
		options.unmarkPendingUserDecisionsReclaimed ?? unmarkAgentRaisedPendingUserDecisionsReclaimedForAbortedAttempt;

	let sweepTimer: NodeJS.Timeout | null = null;
	// 单次扫描可能跨越多个 await（读账本、执行回收），必须防止 tick 重入把同一条记录回收两次。
	let inFlightSweep: Promise<AgentSessionReclamationSweepResult> | null = null;
	const nativeTurnRecheckDeferredLastLoggedAtByRecordKey = new Map<string, number>();
	const usageLimitDeferredLoggedAtMsByRecordId = new Map<string, number>();

	const supersedeStaleRecord = async (
		workspaceId: string,
		record: PersistedAgentSessionReclamationDeadlineRecord,
		reason: string,
		nowMs: number,
	): Promise<void> => {
		logAgentSessionRetentionInfo(
			`stale-deadline-superseded workspaceId=${workspaceId} taskId=${record.taskId} recordId=${record.recordId} reason=${reason}`,
		);
		await supersedeRetentionDeadlines(workspaceId, record.taskId, nowMs);
	};

	// 计划 §7.2 的「回收前标记」：把该 task 所有 status==="pending" 的待答决策标上 reclaimedAt，
	// 于是 UI 与答案投递侧能区分「提问它的会话还活着、可以直接答」与「会话已被回收、必须先恢复再投递」。
	//
	// 刻意放在**动手回收之前**、且**不区分回收成败**，方向是「宁可多标、绝不漏标」：
	//  - 漏标（先杀后标，中间崩溃 / 标记失败）会让下游误以为还能直接投递给一个已经死掉的会话，
	//    答案静默丢失；
	//  - 多标（回收最终判失败、进程侥幸还在）最坏只是多做一次会话恢复。何况三种 transport 的失败态
	//    都发生在「SIGTERM/SIGKILL 或 stop 会话已经执行过」之后，那个会话本来就不再可依赖。
	// 标记本身是幂等的（只改 reclaimedAt===null 的 pending 记录），故 reclaiming 重跑不会覆盖首次时刻。
	//
	// 该函数写盘，失败绝不允许掀翻回收流程：捕获后只记一行结构化诊断（隐私红线：不含问题正文 /
	// 选项 / 工具参数正文）。
	const markPendingUserDecisionsAsReclaimed = async (
		workspaceId: string,
		taskId: string,
		reclaimedAt: number,
	): Promise<void> => {
		try {
			const markedDecisionCount = await markPendingUserDecisionsReclaimed(workspaceId, taskId, reclaimedAt);
			if (markedDecisionCount > 0) {
				logAgentSessionRetentionInfo(
					`pending-user-decisions-marked-reclaimed workspaceId=${workspaceId} taskId=${taskId} markedCount=${markedDecisionCount}`,
				);
			}
		} catch (error) {
			logAgentSessionRetentionWarning(
				`pending-user-decision-reclaim-marking-failed workspaceId=${workspaceId} taskId=${taskId} reason=${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	};

	const isWaitingToSelfResumeAfterUsageLimit = (workspaceId: string, taskId: string): boolean => {
		const summary = options.getTaskSessionSummary(workspaceId, taskId);
		return summary !== null && isAgentWaitingToSelfResumeAfterUsageLimit(summary, now());
	};

	const readReanchoredSameTurnStoppedAt = (
		record: PersistedAgentSessionReclamationDeadlineRecord,
		latestSummary: RuntimeTaskSessionSummary | null,
	): number | null => {
		if (
			latestSummary === null ||
			latestSummary.runtimeSessionIncarnationId !== record.runtimeSessionIncarnationId ||
			(latestSummary.agentResponseGenerationTurnSequence ?? 0) !== record.agentResponseGenerationTurnSequence ||
			record.retentionAnchorKind !== "agent_response_generation_stopped"
		) {
			return null;
		}
		const currentIdleRetentionStarted =
			latestSummary.currentAgentProcessUserTurnIdleRetentionStarted !== undefined
				? latestSummary.currentAgentProcessUserTurnIdleRetentionStarted
				: (latestSummary.agentResponseGenerationStopped ?? null);
		return currentIdleRetentionStarted !== null &&
			currentIdleRetentionStarted.turnSequence === record.agentResponseGenerationTurnSequence &&
			currentIdleRetentionStarted.stoppedAt > record.retentionAnchorAt
			? currentIdleRetentionStarted.stoppedAt
			: null;
	};

	const isReanchoredSameTurnRecord = (
		record: PersistedAgentSessionReclamationDeadlineRecord,
		latestSummary: RuntimeTaskSessionSummary | null,
	): boolean => readReanchoredSameTurnStoppedAt(record, latestSummary) !== null;

	// 同回合待命起点已在内存中向后重锚，但磁盘账本仍停在旧锚点（可能是异步写盘在途，也可能是之前写盘
	// 曾短暂失败）。一旦新重锚起点对应的期限也已逼近/过期或已落后超过 10 秒，由 sweep 自愈补写账本，
	// 防止一次瞬态写盘失败让调度器永远跳过该进程。
	const syncReanchoredRecordIfDrifted = async (
		workspaceId: string,
		record: PersistedAgentSessionReclamationDeadlineRecord,
		summary: RuntimeTaskSessionSummary,
		reanchoredStoppedAt: number,
		durationMinutes: number | null,
		nowMs: number,
	): Promise<void> => {
		if (durationMinutes === null) return;
		const reanchoredEligibleAt = reanchoredStoppedAt + durationMinutes * 60_000;
		const driftedPastInFlightWriteGrace = nowMs - reanchoredStoppedAt >= 10_000;
		if (!driftedPastInFlightWriteGrace && nowMs < reanchoredEligibleAt) return;
		try {
			await recordRetentionDeadline(workspaceId, {
				taskId: record.taskId,
				agentId: record.agentId,
				sessionTransport: record.sessionTransport,
				runtimeSessionIncarnationId: record.runtimeSessionIncarnationId,
				agentResponseGenerationTurnSequence: record.agentResponseGenerationTurnSequence,
				retentionAnchorKind: record.retentionAnchorKind,
				retentionAnchorAt: reanchoredStoppedAt,
				responseGenerationStopSignalConfidence:
					summary.currentAgentProcessUserTurnIdleRetentionStarted?.signalConfidence ??
					record.responseGenerationStopSignalConfidence,
				reclamationEligibleAt: reanchoredEligibleAt,
				recordedAt: nowMs,
			});
		} catch (error) {
			logAgentSessionRetentionWarning(
				`reanchored-deadline-resync-failed workspaceId=${workspaceId} taskId=${record.taskId} recoveryCondition=next_sweep reason=${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	const reclaimOneRecord = async (
		workspaceId: string,
		record: PersistedAgentSessionReclamationDeadlineRecord,
		summary: RuntimeTaskSessionSummary,
		result: AgentSessionReclamationSweepResult,
		nowMs: number,
	): Promise<void> => {
		if (options.isIdleContextCompactionInFlight?.(workspaceId, record.taskId)) {
			logAgentSessionRetentionInfo(
				`idle-compaction-reclamation-deferred workspaceId=${workspaceId} taskId=${record.taskId}`,
			);
			return;
		}
		// Claude 触限后留在原会话里等限制解除，杀掉它就没人继续了。只跳过、不改期限：每轮扫描都会按保留时长把期限算回去。
		if (isWaitingToSelfResumeAfterUsageLimit(workspaceId, record.taskId)) {
			const lastLoggedAt = usageLimitDeferredLoggedAtMsByRecordId.get(record.recordId);
			if (lastLoggedAt === undefined || nowMs - lastLoggedAt >= NATIVE_TURN_RECHECK_DEFERRED_LOG_INTERVAL_MS) {
				usageLimitDeferredLoggedAtMsByRecordId.set(record.recordId, nowMs);
				logAgentSessionRetentionInfo(
					`usage-limit-self-resume-reclamation-deferred workspaceId=${workspaceId} taskId=${record.taskId} recoveryCondition=next_agent_turn_or_maximum_wait_elapsed`,
				);
			}
			return;
		}
		usageLimitDeferredLoggedAtMsByRecordId.delete(record.recordId);
		const requiresRetention = await (
			options.hasBackgroundAgentExecutionRequiringRetention ??
			hasSessionOwnedBackgroundAgentExecutionRequiringRetention
		)({ workspaceId, taskId: record.taskId });
		if (requiresRetention) {
			logAgentSessionRetentionInfo(
				`background-agent-reclamation-deferred workspaceId=${workspaceId} taskId=${record.taskId} recoveryCondition=native_process_exit_or_original_result_available`,
			);
			return;
		}
		// 原生补证或后台工作读取可能跨越一次设置保存，真正回收前再核对，避免仍按旧的短期限终止。
		if (record.retentionAnchorKind === "agent_response_generation_stopped") {
			try {
				const latestDurationMinutes = await readUserTurnIdleProcessRetentionDurationMinutes();
				if (record.reclamationEligibleAt !== record.retentionAnchorAt + latestDurationMinutes * 60_000) {
					const refreshed = await refreshUserTurnIdleProcessRetentionDeadline(
						workspaceId,
						record.recordId,
						latestDurationMinutes,
						now(),
					);
					if (!refreshed) return;
					record = refreshed;
				}
				if (!isAgentSessionRuntimeReclamationDue(record.reclamationEligibleAt, now())) {
					result.skippedNotDueCount++;
					return;
				}
			} catch (error) {
				logAgentSessionRetentionWarning(
					`idle-retention-policy-final-recheck-failed workspaceId=${workspaceId} taskId=${record.taskId} recoveryCondition=next_sweep reason=${error instanceof Error ? error.message : String(error)}`,
				);
				return;
			}
		}
		const refreshedSummary = options.getTaskSessionSummary(workspaceId, record.taskId);
		if (
			!isReclamationDeadlineStillCurrentForSession(record, refreshedSummary) ||
			!refreshedSummary ||
			!isAgentSessionRetentionDeadlineBearing(refreshedSummary) ||
			options.isSessionStillEligibleForScheduledReclamationSynchronously?.(workspaceId, record) === false
		)
			return;
		const revertOrSupersedeRecordForAbortedAttempt = async (
			reason: string,
			undoPendingUserDecisionMarking: boolean,
		): Promise<void> => {
			if (undoPendingUserDecisionMarking) {
				try {
					await unmarkPendingUserDecisionsReclaimed(workspaceId, record.taskId, nowMs, now());
				} catch (error) {
					logAgentSessionRetentionWarning(
						`pending-user-decision-reclaim-unmarking-failed workspaceId=${workspaceId} taskId=${record.taskId} reason=${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			const latestSummary = options.getTaskSessionSummary(workspaceId, record.taskId);
			const reanchoredSameTurn = isReanchoredSameTurnRecord(record, latestSummary);
			const stale =
				!isReclamationDeadlineStillCurrentForSession(record, latestSummary) ||
				!latestSummary ||
				!isAgentSessionRetentionDeadlineBearing(latestSummary);
			if (stale && !reanchoredSameTurn) {
				// 仅作废本条旧 recordId，绝不按 taskId 全量 supersede，避免误伤异步窗口期间已落盘的新回合期限。
				result.supersededStaleCount += 1;
				logAgentSessionRetentionInfo(
					`stale-deadline-superseded workspaceId=${workspaceId} taskId=${record.taskId} recordId=${record.recordId} reason=${reason}`,
				);
				await updateReclamationProgress(workspaceId, record.recordId, {
					reclamationState: "superseded",
					updatedAt: now(),
					nextReclaimRetryAt: null,
					lastReclaimFailureReason: null,
				});
			} else {
				await updateReclamationProgress(workspaceId, record.recordId, {
					reclamationState: "grace_running",
					updatedAt: now(),
					nextReclaimRetryAt: null,
					lastReclaimFailureReason: null,
				});
				logAgentSessionRetentionInfo(
					`reclaim-aborted-session-became-active workspaceId=${workspaceId} taskId=${record.taskId} recordId=${record.recordId} reason=${reason}`,
				);
			}
		};
		const abortBeforeTerminationIfNoLongerEligible = async (
			reason: string,
			undoPendingUserDecisionMarking: boolean,
		): Promise<boolean> => {
			const latestSummary = options.getTaskSessionSummary(workspaceId, record.taskId);
			const stale =
				!isReclamationDeadlineStillCurrentForSession(record, latestSummary) ||
				!latestSummary ||
				!isAgentSessionRetentionDeadlineBearing(latestSummary);
			const deferredSynchronously =
				!stale &&
				(options.isIdleContextCompactionInFlight?.(workspaceId, record.taskId) === true ||
					isWaitingToSelfResumeAfterUsageLimit(workspaceId, record.taskId) ||
					options.isSessionStillEligibleForScheduledReclamationSynchronously?.(workspaceId, record) === false);
			if (!stale && !deferredSynchronously) return false;
			await revertOrSupersedeRecordForAbortedAttempt(reason, undoPendingUserDecisionMarking);
			return true;
		};
		// 本次是第几次尝试。**必须在写账本之前算好**：账本实现可能返回同一个记录对象，
		// 事后再读 record.reclamationAttemptCount 会把已经自增过的值又加一次，退避时长直接翻倍。
		const attemptCount = record.reclamationAttemptCount + 1;
		// 先落 reclaiming：进程若在回收中途崩溃，重启扫描看到这个状态就知道要重跑幂等回收。
		await updateReclamationProgress(workspaceId, record.recordId, {
			reclamationState: "reclaiming",
			updatedAt: nowMs,
			incrementAttemptCount: true,
		});
		if (await abortBeforeTerminationIfNoLongerEligible("changed-during-reclaiming-write", false)) {
			return;
		}
		await markPendingUserDecisionsAsReclaimed(workspaceId, record.taskId, nowMs);
		if (await abortBeforeTerminationIfNoLongerEligible("changed-before-reclaim-execution", true)) {
			return;
		}
		let outcome: RuntimeAgentSessionReclamationOutcome;
		try {
			outcome = await options.reclaimAgentSession({
				workspaceId,
				record,
				summary: options.getTaskSessionSummary(workspaceId, record.taskId) ?? refreshedSummary ?? summary,
				attemptedAt: nowMs,
			});
		} catch (error) {
			if (error instanceof AgentSessionReclamationAbortedBeforeTerminationError) {
				await revertOrSupersedeRecordForAbortedAttempt("executor-synchronous-recheck", true);
				return;
			}
			const failureReason = error instanceof Error ? error.message : String(error);
			const nextReclaimRetryAt = now() + computeReclaimRetryBackoffMs(attemptCount);
			await updateReclamationProgress(workspaceId, record.recordId, {
				reclamationState: "reclaim_failed",
				updatedAt: now(),
				nextReclaimRetryAt,
				lastReclaimFailureReason: failureReason,
			});
			result.failedCount += 1;
			logAgentSessionRetentionWarning(
				`reclaim-threw workspaceId=${workspaceId} taskId=${record.taskId} attempt=${attemptCount} nextRetryAt=${nextReclaimRetryAt} reason=${failureReason}`,
			);
			return;
		}
		options.onReclamationOutcome?.({ workspaceId, record, outcome });
		if (outcome.failureReason !== null) {
			const nextReclaimRetryAt = outcome.nextRetryAt ?? now() + computeReclaimRetryBackoffMs(attemptCount);
			await updateReclamationProgress(workspaceId, record.recordId, {
				reclamationState: "reclaim_failed",
				updatedAt: now(),
				nextReclaimRetryAt,
				lastReclaimFailureReason: outcome.failureReason,
			});
			result.failedCount += 1;
			logAgentSessionRetentionWarning(
				`reclaim-failed workspaceId=${workspaceId} taskId=${record.taskId} transport=${record.sessionTransport} attempt=${attemptCount} survivingDescendants=${outcome.survivingDescendantPids.length} nextRetryAt=${nextReclaimRetryAt} reason=${outcome.failureReason}`,
			);
			return;
		}
		await updateReclamationProgress(workspaceId, record.recordId, {
			reclamationState: "reclaimed",
			updatedAt: now(),
			nextReclaimRetryAt: null,
			lastReclaimFailureReason: null,
		});
		result.reclaimedCount += 1;
		logAgentSessionRetentionInfo(
			`reclaimed workspaceId=${workspaceId} taskId=${record.taskId} transport=${record.sessionTransport} trigger=${outcome.reclamationTrigger} rootExitConfirmed=${outcome.rootProcessExitConfirmed} descendantsExitConfirmed=${outcome.descendantProcessesExitConfirmed} forceful=${outcome.usedForcefulEscalation} released=${outcome.releasedResources.join("|")}`,
		);
	};

	const sweep = async (): Promise<AgentSessionReclamationSweepResult> => {
		const result = createEmptySweepResult();
		const recordsByWorkspaceId = await readAllDeadlineRecords();
		let durationMinutes: number | null = null;
		try {
			durationMinutes = await readUserTurnIdleProcessRetentionDurationMinutes();
		} catch (error) {
			logAgentSessionRetentionWarning(
				`idle-retention-policy-read-failed recoveryCondition=next_sweep reason=${error instanceof Error ? error.message : String(error)}`,
			);
		}
		// 保护期内就恢复或结束的会话不会再走到回收那一步，它们的限频记录在这里清掉。
		const liveRecordIds = new Set(
			Object.values(recordsByWorkspaceId)
				.flat()
				.filter((record) => isLiveAgentSessionReclamationState(record.reclamationState))
				.map((record) => record.recordId),
		);
		for (const recordId of usageLimitDeferredLoggedAtMsByRecordId.keys())
			if (!liveRecordIds.has(recordId)) usageLimitDeferredLoggedAtMsByRecordId.delete(recordId);
		for (const [workspaceId, records] of Object.entries(recordsByWorkspaceId)) {
			for (const observedRecord of records) {
				let record = observedRecord;
				if (!isLiveAgentSessionReclamationState(record.reclamationState)) {
					continue;
				}
				result.inspectedRecordCount += 1;
				const nowMs = now();

				// 先核实并持久化最新策略，再判到期；延长设置同样必须在旧期限触发之前生效。
				if (record.retentionAnchorKind === "agent_response_generation_stopped") {
					if (durationMinutes === null) continue;
					if (record.reclamationEligibleAt !== record.retentionAnchorAt + durationMinutes * 60_000) {
						try {
							const refreshed = await refreshUserTurnIdleProcessRetentionDeadline(
								workspaceId,
								record.recordId,
								durationMinutes,
								nowMs,
							);
							if (!refreshed) continue;
							record = refreshed;
						} catch (error) {
							logAgentSessionRetentionWarning(
								`idle-retention-deadline-refresh-failed workspaceId=${workspaceId} taskId=${record.taskId} recoveryCondition=next_sweep reason=${error instanceof Error ? error.message : String(error)}`,
							);
							continue;
						}
					}
				}

				// 回收失败后的退避窗口内不重试。
				if (
					record.reclamationState === "reclaim_failed" &&
					record.nextReclaimRetryAt !== null &&
					nowMs < record.nextReclaimRetryAt
				) {
					result.skippedBackoffCount += 1;
					continue;
				}

				// 普通待命的中断回收仍受最新期限约束；park 保留原有的幂等恢复策略。
				const mustResumeInterruptedReclamation =
					record.reclamationState === "reclaiming" &&
					record.retentionAnchorKind === "session_parked_awaiting_dispatched_background_work";
				if (
					!mustResumeInterruptedReclamation &&
					!isAgentSessionRuntimeReclamationDue(record.reclamationEligibleAt, nowMs)
				) {
					result.skippedNotDueCount += 1;
					continue;
				}

				const summary = options.getTaskSessionSummary(workspaceId, record.taskId);
				// 防护一：活体 / 回合序号必须仍然对得上（会话没被重启、也没继续跑过）。
				// 同代同回合的待命起点重锚会就地刷新同一 recordId；sweep 持有的是更早的快照，绝不能按 taskId 误作废新期限。
				if (!isReclamationDeadlineStillCurrentForSession(record, summary)) {
					const reanchoredStoppedAt = readReanchoredSameTurnStoppedAt(record, summary);
					if (reanchoredStoppedAt !== null && summary && isAgentSessionRetentionDeadlineBearing(summary)) {
						await syncReanchoredRecordIfDrifted(
							workspaceId,
							record,
							summary,
							reanchoredStoppedAt,
							durationMinutes,
							nowMs,
						);
						continue;
					}
					result.supersededStaleCount += 1;
					await supersedeStaleRecord(workspaceId, record, "incarnation-or-turn-sequence-mismatch", nowMs);
					continue;
				}
				// 防护二：此刻仍处于计时态（没有回到 agent 回合、运行时资源还在）。
				// summary 在上一句已被证明非空，这里的断言只是取窄类型。
				const currentSummary = summary as RuntimeTaskSessionSummary;
				if (!isAgentSessionRetentionDeadlineBearing(currentSummary)) {
					result.supersededStaleCount += 1;
					await supersedeStaleRecord(workspaceId, record, "session-no-longer-deadline-bearing", nowMs);
					continue;
				}

				// 重启后的首轮 sweep 也必须补证，不能抢在原生观察器纠偏之前把后台等待中的进程杀掉。
				if (options.inspectNativeTurnExecutionBeforeReviewReclamation) {
					let eligibility: "allow_reclamation" | "defer_reclamation";
					try {
						eligibility = await options.inspectNativeTurnExecutionBeforeReviewReclamation(
							workspaceId,
							record.taskId,
						);
					} catch (error) {
						logAgentSessionRetentionWarning(
							`native-turn-recheck-failed workspaceId=${workspaceId} taskId=${record.taskId} reason=${error instanceof Error ? error.message : String(error)}`,
						);
						continue;
					}
					const refreshed = options.getTaskSessionSummary(workspaceId, record.taskId);
					if (
						!isReclamationDeadlineStillCurrentForSession(record, refreshed) ||
						!refreshed ||
						!isAgentSessionRetentionDeadlineBearing(refreshed)
					) {
						const reanchoredStoppedAt = readReanchoredSameTurnStoppedAt(record, refreshed);
						if (reanchoredStoppedAt !== null && refreshed && isAgentSessionRetentionDeadlineBearing(refreshed)) {
							await syncReanchoredRecordIfDrifted(
								workspaceId,
								record,
								refreshed,
								reanchoredStoppedAt,
								durationMinutes,
								now(),
							);
							continue;
						}
						result.supersededStaleCount += 1;
						await supersedeStaleRecord(workspaceId, record, "native-turn-recheck-invalidated-deadline", now());
						continue;
					}
					if (eligibility === "defer_reclamation") {
						const recordLogKey = `${workspaceId}::${record.recordId}`;
						const deferredNowMs = now();
						const lastDeferredLoggedAt = nativeTurnRecheckDeferredLastLoggedAtByRecordKey.get(recordLogKey);
						if (
							lastDeferredLoggedAt === undefined ||
							deferredNowMs - lastDeferredLoggedAt >= NATIVE_TURN_RECHECK_DEFERRED_LOG_INTERVAL_MS
						) {
							nativeTurnRecheckDeferredLastLoggedAtByRecordKey.set(recordLogKey, deferredNowMs);
							logAgentSessionRetentionInfo(
								`native-turn-recheck-deferred workspaceId=${workspaceId} taskId=${record.taskId} recordId=${record.recordId}`,
							);
						}
						continue;
					}
					nativeTurnRecheckDeferredLastLoggedAtByRecordKey.delete(`${workspaceId}::${record.recordId}`);
					await reclaimOneRecord(workspaceId, record, refreshed, result, now());
				} else await reclaimOneRecord(workspaceId, record, currentSummary, result, nowMs);
			}
		}
		return result;
	};

	const runSweepNow = (): Promise<AgentSessionReclamationSweepResult> => {
		if (inFlightSweep) {
			return inFlightSweep;
		}
		const started = sweep()
			.catch((error: unknown) => {
				logAgentSessionRetentionWarning(
					`sweep-failed reason=${error instanceof Error ? error.message : String(error)}`,
				);
				return createEmptySweepResult();
			})
			.finally(() => {
				inFlightSweep = null;
			});
		inFlightSweep = started;
		return started;
	};

	return {
		start() {
			if (sweepTimer !== null) {
				return;
			}
			// 重启恢复：立刻扫一次，把停机期间已经到期的记录处理掉。
			void runSweepNow();
			const timer = setInterval(() => {
				void runSweepNow();
			}, sweepIntervalMs);
			// 不为这个探针把 Node 进程钉住；生产环境另有引用。
			timer.unref?.();
			sweepTimer = timer;
		},
		stop() {
			if (sweepTimer === null) {
				return;
			}
			clearInterval(sweepTimer);
			sweepTimer = null;
		},
		runSweepNow,
	};
}
