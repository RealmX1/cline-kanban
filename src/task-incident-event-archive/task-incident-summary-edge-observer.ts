// session summary 的告警 / 失败边沿观察器：把单槽字段的每一次「出现 / 变化」落进任务告警档案。
//
// 为什么需要：summary 上的 warningMessage（8 类以上原因共用一个槽）、reviewReason、exitCode、connectionRetry、
// 自动失败续跑 episode、回收失败原因、原生持久化观测等都只存最新一条——下一次转换或新启动就把上一个原因冲掉，
// 而 sessions.json 只在 graceful shutdown 与客户端 saveState 落盘，硬中断连最后一条都留不住。
//
// 挂载点：runtime-state-hub 的 queueTaskSessionSummaryBroadcast，与「停止生成响应」观察器并列——三条 summary
// 流（终端 / ACP / 进程内）唯一的汇聚点，且在「0 客户端提前返回」之前，与有没有人在看页面无关。
// **不挂在 updateSummary 漏斗里**：那是 facet 的纯写侧，塞进 I/O 副作用还得在两个 transport 各接一份。
//
// 铁律：只读 summary、从不写 summary；判 liveness 一律经 resolveSessionFacets，不读 summary.state。
// 档案只用于观察与取证，任何运行时决策都不得读它。
//
// 防刷：只记边沿；同一字段同一值在同一代内只记一次（每条草稿带确定性的 deduplicationKey，档案按它生成
// eventId，跨进程、跨重启同样只入库一次）；每个任务每分钟最多 30 条，超出的合并成一条 suppressed，在窗口结束时
// 由定时器结算——不能等下一条告警，告警风暴之后任务往往就安静了。
// 「代」= runtimeSessionIncarnationId，缺失时退回会话的 startedAt；两者都没有时不做同值去重。
//
// 基线：水合（进程重启后从 sessions.json 恢复）的 summary 只播种基线、不记事件，否则每次重启都会把盘上残留的
// 告警重新记一遍。没有播种过的会话是本进程里新起的：对照空基线，首条广播就带着的失败（例如 spawn 立即失败）
// 照样记下。

import { createHash } from "node:crypto";
import type {
	RuntimeTaskIncidentEventKind,
	RuntimeTaskIncidentEventSeverity,
	RuntimeTaskSessionLiveness,
	RuntimeTaskSessionReviewReason,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";

import { resolveSessionFacets } from "../core/session-activity";
import type { TaskIncidentEventDraft } from "./task-incident-event-recording";

export interface TaskIncidentSummaryFingerprint {
	readonly runtimeSessionIncarnationId: string | null;
	/** 同值去重的「代」：incarnation，缺失时退回 startedAt；都没有时为 null（不做同值去重）。 */
	readonly generationKey: string | null;
	readonly warningMessage: string | null;
	readonly reviewReason: RuntimeTaskSessionReviewReason;
	readonly exitCode: number | null;
	/** null 只出现在空基线里（尚未观测过）。 */
	readonly liveness: RuntimeTaskSessionLiveness | null;
	readonly connectionRetryFirstErrorAt: number | null;
	readonly connectionRetryCount: number | null;
	readonly automaticFailureContinuationKey: string | null;
	readonly reclamationFailureReason: string | null;
	readonly nativeConversationPersistenceKey: string | null;
	readonly heldByHarnessBackgroundSessionKey: string | null;
}

const INCIDENT_REVIEW_REASON_SEVERITY: Readonly<
	Partial<Record<NonNullable<RuntimeTaskSessionReviewReason>, RuntimeTaskIncidentEventSeverity>>
> = {
	error: "error",
	exit: "warning",
	idle_stall: "warning",
	interrupted: "info",
	manual_review: "info",
};

const INCIDENT_REVIEW_REASON_MESSAGE: Readonly<Partial<Record<NonNullable<RuntimeTaskSessionReviewReason>, string>>> = {
	error: "会话进入错误状态，等待人工处理",
	exit: "agent 进程已退出，等待人工处理",
	idle_stall: "agent 停在交互提示符超过阈值，被判定为空转并转入审查",
	interrupted: "会话被中断",
	manual_review: "用户手动把会话转入审查",
};

function normalizeWarningMessage(summary: RuntimeTaskSessionSummary): string | null {
	const warning = summary.warningMessage?.trim();
	return warning ? warning : null;
}

export function buildTaskIncidentSummaryFingerprint(
	summary: RuntimeTaskSessionSummary,
): TaskIncidentSummaryFingerprint {
	const continuation = summary.automaticAgentFailureContinuation ?? null;
	const persistence = summary.agentNativeConversationPersistenceObservation ?? null;
	const held = summary.agentNativeConversationHeldByHarnessBackgroundSessionObservation ?? null;
	const runtimeSessionIncarnationId = summary.runtimeSessionIncarnationId ?? null;
	return {
		runtimeSessionIncarnationId,
		generationKey:
			runtimeSessionIncarnationId !== null
				? `incarnation:${runtimeSessionIncarnationId}`
				: summary.startedAt !== null
					? `started:${summary.startedAt}`
					: null,
		warningMessage: normalizeWarningMessage(summary),
		reviewReason: summary.reviewReason,
		exitCode: summary.exitCode,
		liveness: resolveSessionFacets(summary).liveness,
		connectionRetryFirstErrorAt: summary.connectionRetry?.firstErrorAt ?? null,
		connectionRetryCount: summary.connectionRetry?.retryCount ?? null,
		automaticFailureContinuationKey: continuation ? `${continuation.episodeId}:${continuation.phase}` : null,
		reclamationFailureReason: summary.agentSessionRuntimeReclamationOutcome?.failureReason ?? null,
		nativeConversationPersistenceKey: persistence
			? `${persistence.persistenceStatus}:${persistence.nativeSessionId ?? ""}:${persistence.suspectedBlockingCause ?? ""}`
			: null,
		heldByHarnessBackgroundSessionKey: held
			? `${held.harnessBackgroundSessionShortId}:${held.nativeSessionId}:${held.reclaimBlockedReason}`
			: null,
	};
}

// 本进程里第一次见到、且没有被水合播种过的会话：对照这个空基线（同一代），首条广播里已有的失败照样成边沿。
function buildEmptyTaskIncidentSummaryBaseline(
	current: TaskIncidentSummaryFingerprint,
): TaskIncidentSummaryFingerprint {
	return {
		runtimeSessionIncarnationId: current.runtimeSessionIncarnationId,
		generationKey: current.generationKey,
		warningMessage: null,
		reviewReason: null,
		exitCode: null,
		liveness: null,
		connectionRetryFirstErrorAt: null,
		connectionRetryCount: null,
		automaticFailureContinuationKey: null,
		reclamationFailureReason: null,
		nativeConversationPersistenceKey: null,
		heldByHarnessBackgroundSessionKey: null,
	};
}

const TASK_INCIDENT_DEDUPLICATION_FIELD_BY_KIND: Readonly<Partial<Record<RuntimeTaskIncidentEventKind, string>>> = {
	session_warning_raised: "warning_message_value",
	session_warning_changed: "warning_message_value",
};

function shortValueFingerprint(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function previewText(text: string, maxCharacters = 200): string {
	return text.length <= maxCharacters ? text : `${text.slice(0, maxCharacters)}…`;
}

// 纯函数：给定上一次指纹与这一条 summary，产出要记的事件与新指纹。previous 为 null 表示本进程首次观测、且
// 没有水合基线：对照空基线。每条草稿带 deduplicationKey（代 + 种类 + 值指纹），代未知时不带。
export function deriveTaskIncidentSummaryEdges(
	previousOrNull: TaskIncidentSummaryFingerprint | null,
	summary: RuntimeTaskSessionSummary,
	context: { workspaceId: string; nowMs: number },
): { fingerprint: TaskIncidentSummaryFingerprint; drafts: TaskIncidentEventDraft[] } {
	const fingerprint = buildTaskIncidentSummaryFingerprint(summary);
	if (summary.agentId === null) return { fingerprint, drafts: [] };
	const previous = previousOrNull ?? buildEmptyTaskIncidentSummaryBaseline(fingerprint);

	const sameIncarnation = previous.generationKey === fingerprint.generationKey;
	const base = {
		occurredAt: context.nowMs,
		workspaceId: context.workspaceId,
		taskId: summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId,
		conversationSessionId: summary.taskId,
		runtimeSessionIncarnationId: fingerprint.runtimeSessionIncarnationId,
		agentId: summary.agentId,
		source: "summary_edge" as const,
	};
	const drafts: TaskIncidentEventDraft[] = [];
	const push = (
		kind: RuntimeTaskIncidentEventKind,
		severity: RuntimeTaskIncidentEventSeverity,
		code: string | null,
		message: string,
		valueIdentity: string,
		details?: Record<string, unknown>,
	) => {
		// 去重按「字段 + 值」：告警「出现」与「换成另一个原因」是同一个槽的同一个值，同代 A → B → A 不再记第二次 A。
		const deduplicationField = TASK_INCIDENT_DEDUPLICATION_FIELD_BY_KIND[kind] ?? kind;
		const deduplicationKey =
			fingerprint.generationKey === null
				? undefined
				: `${fingerprint.generationKey}\u0000${deduplicationField}\u0000${shortValueFingerprint(valueIdentity)}`;
		drafts.push({ ...base, kind, severity, code, message, details, deduplicationKey });
	};

	// warningMessage：一个槽装着续跑被拒、自动重启熔断、Plan 就绪超时、身份恢复等待等多类原因，没有 code，只存文本。
	if (fingerprint.warningMessage !== previous.warningMessage) {
		if (fingerprint.warningMessage !== null && previous.warningMessage === null) {
			push("session_warning_raised", "warning", null, fingerprint.warningMessage, fingerprint.warningMessage);
		} else if (fingerprint.warningMessage !== null && previous.warningMessage !== null) {
			push("session_warning_changed", "warning", null, fingerprint.warningMessage, fingerprint.warningMessage, {
				previousWarningMessagePreview: previewText(previous.warningMessage),
			});
		} else if (previous.warningMessage !== null) {
			push("session_warning_cleared", "info", null, "会话告警已清除", previous.warningMessage, {
				previousWarningMessagePreview: previewText(previous.warningMessage),
			});
		}
	}

	// reviewReason：只记异常与人工介入的进入边沿；hook / completion / attention 是常规回合，不记。
	const reviewReason = fingerprint.reviewReason;
	if (
		reviewReason !== null &&
		INCIDENT_REVIEW_REASON_SEVERITY[reviewReason] !== undefined &&
		(reviewReason !== previous.reviewReason || !sameIncarnation)
	) {
		// 退出码 0 的 exit 是 agent 正常收场（例如用户输入 /exit），只记 info。
		const reviewReasonSeverity =
			reviewReason === "exit" && fingerprint.exitCode === 0
				? "info"
				: (INCIDENT_REVIEW_REASON_SEVERITY[reviewReason] ?? "info");
		push(
			"session_review_reason_entered",
			reviewReasonSeverity,
			reviewReason,
			INCIDENT_REVIEW_REASON_MESSAGE[reviewReason] ?? reviewReason,
			reviewReason,
			{ exitCode: fingerprint.exitCode },
		);
	}

	// 非零退出：每一代第一次出现即记。
	if (
		fingerprint.exitCode !== null &&
		fingerprint.exitCode !== 0 &&
		(fingerprint.exitCode !== previous.exitCode || !sameIncarnation)
	) {
		push(
			"session_process_exited_nonzero",
			"error",
			String(fingerprint.exitCode),
			`agent 进程以退出码 ${fingerprint.exitCode} 退出`,
			String(fingerprint.exitCode),
			{ pid: summary.pid },
		);
	}

	// liveness：spawn 失败单独记；interrupted 已由 reviewReason 覆盖时不重复。
	if (fingerprint.liveness !== previous.liveness || !sameIncarnation) {
		if (fingerprint.liveness === "failed" && previous.liveness !== "failed") {
			push("session_liveness_failed", "error", "failed", "会话启动或运行失败", "failed");
		} else if (
			fingerprint.liveness === "interrupted" &&
			previous.liveness !== "interrupted" &&
			reviewReason !== "interrupted"
		) {
			push("session_liveness_interrupted", "info", "interrupted", "会话被中断", "interrupted");
		}
	}

	// connectionRetry：只记一段重试期的开始与结束（结束时带次数），不记每次尝试。
	if (fingerprint.connectionRetryFirstErrorAt !== previous.connectionRetryFirstErrorAt) {
		if (previous.connectionRetryFirstErrorAt !== null) {
			push(
				"session_connection_retry_ended",
				"info",
				null,
				"连接重试期结束",
				String(previous.connectionRetryFirstErrorAt),
				{
					retryCount: previous.connectionRetryCount,
					durationMs: context.nowMs - previous.connectionRetryFirstErrorAt,
				},
			);
		}
		if (fingerprint.connectionRetryFirstErrorAt !== null) {
			push(
				"session_connection_retry_started",
				"warning",
				null,
				"agent 连接中断，开始自动重试",
				String(fingerprint.connectionRetryFirstErrorAt),
				{
					firstErrorAt: fingerprint.connectionRetryFirstErrorAt,
				},
			);
		}
	}

	// 自动失败续跑：episode 身份或阶段变化即记。summary 侧本来就带这个字段，episode 文件被新一轮覆盖也不丢历史。
	const continuation = summary.automaticAgentFailureContinuation ?? null;
	if (
		continuation !== null &&
		fingerprint.automaticFailureContinuationKey !== previous.automaticFailureContinuationKey
	) {
		const severity: RuntimeTaskIncidentEventSeverity =
			continuation.phase === "failed" || continuation.phase === "expired"
				? "error"
				: continuation.phase === "waiting_backoff" || continuation.phase === "waiting_machine_evidence"
					? "warning"
					: "info";
		push(
			"automatic_failure_continuation_phase_changed",
			severity,
			continuation.phase,
			`自动失败续跑（${continuation.reason === "connection" ? "连接中断" : "模型容量"}）进入阶段 ${continuation.phase}`,
			fingerprint.automaticFailureContinuationKey ?? "",
			{
				episodeId: continuation.episodeId,
				reason: continuation.reason,
				attemptCount: continuation.attemptCount,
				acceptedCount: continuation.acceptedCount,
				blockingReason: continuation.blockingReason,
				firstErrorAtMs: continuation.firstErrorAtMs,
				lastErrorAtMs: continuation.lastErrorAtMs,
			},
		);
	}

	// 回收失败原因：变化即记。
	if (
		fingerprint.reclamationFailureReason !== null &&
		fingerprint.reclamationFailureReason !== previous.reclamationFailureReason
	) {
		const outcome = summary.agentSessionRuntimeReclamationOutcome;
		push(
			"session_runtime_reclamation_failed",
			"warning",
			null,
			fingerprint.reclamationFailureReason,
			fingerprint.reclamationFailureReason,
			{
				reclamationTrigger: outcome?.reclamationTrigger ?? null,
				attemptedAt: outcome?.attemptedAt ?? null,
				nextRetryAt: outcome?.nextRetryAt ?? null,
				survivingDescendantPids: outcome?.survivingDescendantPids ?? [],
			},
		);
	}

	// 原生持久化观测（例如 Cursor 对话从未建立）：变成非空的新值即记。
	const persistence = summary.agentNativeConversationPersistenceObservation ?? null;
	if (
		persistence !== null &&
		fingerprint.nativeConversationPersistenceKey !== previous.nativeConversationPersistenceKey &&
		persistence.persistenceStatus !== "conversation_established_in_agent_native_store"
	) {
		push(
			"native_conversation_persistence_observation_changed",
			"warning",
			persistence.persistenceStatus,
			persistence.persistenceStatus === "first_prompt_not_persisted_within_startup_window"
				? "启动窗口内首条 prompt 没有落进 agent 的会话存储"
				: "这段对话从未在 agent 的会话存储里建立",
			fingerprint.nativeConversationPersistenceKey ?? "",
			{
				nativeSessionId: persistence.nativeSessionId,
				suspectedBlockingCause: persistence.suspectedBlockingCause,
			},
		);
	}

	// 对话被 harness 后台会话占着、不能安全收回。
	const held = summary.agentNativeConversationHeldByHarnessBackgroundSessionObservation ?? null;
	if (held !== null && fingerprint.heldByHarnessBackgroundSessionKey !== previous.heldByHarnessBackgroundSessionKey) {
		push(
			"native_conversation_held_by_harness_background_session",
			"warning",
			held.reclaimBlockedReason,
			"要续跑的对话正被 harness 后台会话占着，暂时不能收回",
			fingerprint.heldByHarnessBackgroundSessionKey ?? "",
			{
				harnessBackgroundSessionShortId: held.harnessBackgroundSessionShortId,
				nativeSessionId: held.nativeSessionId,
				automaticReclaimWatchActive: held.automaticReclaimWatchActive,
			},
		);
	}

	return { fingerprint, drafts };
}

const TASK_INCIDENT_RATE_LIMIT_WINDOW_MS = 60_000;
const TASK_INCIDENT_RATE_LIMIT_MAX_EVENTS_PER_WINDOW = 30;

interface TaskIncidentRateLimitState {
	windowStartedAtMs: number;
	admittedCount: number;
	suppressedCount: number;
	lastSuppressedDraft: TaskIncidentEventDraft | null;
	suppressionFlushTimer: { cancel: () => void } | null;
}

export interface TaskIncidentSummaryEdgeObserver {
	/** 水合的 summary：只建基线，不记事件。 */
	seedBaseline: (workspaceId: string, summary: RuntimeTaskSessionSummary) => void;
	observeTaskSessionSummary: (workspaceId: string, summary: RuntimeTaskSessionSummary) => void;
}

function scheduleUnrefTimer(callback: () => void, delayMs: number): { cancel: () => void } {
	const timer = setTimeout(callback, delayMs);
	timer.unref();
	return { cancel: () => clearTimeout(timer) };
}

export function createTaskIncidentSummaryEdgeObserver(deps: {
	record: (drafts: TaskIncidentEventDraft[]) => void;
	nowMs?: () => number;
	/** 测试注入；缺省用 unref 的 setTimeout。 */
	scheduleTimer?: (callback: () => void, delayMs: number) => { cancel: () => void };
}): TaskIncidentSummaryEdgeObserver {
	const nowMs = deps.nowMs ?? Date.now;
	const scheduleTimer = deps.scheduleTimer ?? scheduleUnrefTimer;
	const fingerprintBySessionKey = new Map<string, TaskIncidentSummaryFingerprint>();
	// 同一代已记过的去重键：代变了就整体换掉，内存随活跃会话数有界。档案按同一键生成 eventId，这里只是让重复
	// 的草稿不占限流额度。
	const recordedDeduplicationKeysBySessionKey = new Map<string, { generationKey: string; keys: Set<string> }>();
	const rateLimitStateByTaskKey = new Map<string, TaskIncidentRateLimitState>();

	const buildSuppressedSummaryDraft = (
		state: TaskIncidentRateLimitState,
		now: number,
	): TaskIncidentEventDraft | null => {
		if (state.suppressedCount === 0 || state.lastSuppressedDraft === null) return null;
		const draft: TaskIncidentEventDraft = {
			...state.lastSuppressedDraft,
			occurredAt: now,
			kind: "incident_events_suppressed_by_rate_limit",
			severity: "warning",
			code: null,
			message: `自 ${new Date(state.windowStartedAtMs).toISOString()} 起的一分钟内另有 ${state.suppressedCount} 条告警超出每分钟 ${TASK_INCIDENT_RATE_LIMIT_MAX_EVENTS_PER_WINDOW} 条的上限，未逐条记录；最后一条是 ${state.lastSuppressedDraft.kind}`,
			details: {
				suppressedCount: state.suppressedCount,
				windowStartedAt: state.windowStartedAtMs,
				lastSuppressedKind: state.lastSuppressedDraft.kind,
				lastSuppressedMessagePreview: previewText(state.lastSuppressedDraft.message),
			},
			deduplicationKey: undefined,
		};
		state.suppressedCount = 0;
		state.lastSuppressedDraft = null;
		state.suppressionFlushTimer?.cancel();
		state.suppressionFlushTimer = null;
		return draft;
	};

	const applyRateLimit = (drafts: TaskIncidentEventDraft[], now: number): TaskIncidentEventDraft[] => {
		const admitted: TaskIncidentEventDraft[] = [];
		for (const draft of drafts) {
			const taskKey = `${draft.workspaceId}:${draft.taskId}`;
			let state = rateLimitStateByTaskKey.get(taskKey);
			if (!state || now - state.windowStartedAtMs >= TASK_INCIDENT_RATE_LIMIT_WINDOW_MS) {
				// 定时器还没来得及结算上一窗口时，在这里补结算。
				const pendingSuppressed = state ? buildSuppressedSummaryDraft(state, now) : null;
				if (pendingSuppressed) admitted.push(pendingSuppressed);
				state = {
					windowStartedAtMs: now,
					admittedCount: 0,
					suppressedCount: 0,
					lastSuppressedDraft: null,
					suppressionFlushTimer: null,
				};
				rateLimitStateByTaskKey.set(taskKey, state);
			}
			if (state.admittedCount >= TASK_INCIDENT_RATE_LIMIT_MAX_EVENTS_PER_WINDOW) {
				state.suppressedCount += 1;
				state.lastSuppressedDraft = draft;
				if (state.suppressionFlushTimer === null) {
					const windowState = state;
					// 窗口结束即结算：告警风暴之后任务往往就安静了，不能等下一条告警。
					windowState.suppressionFlushTimer = scheduleTimer(
						() => {
							windowState.suppressionFlushTimer = null;
							const flushed = buildSuppressedSummaryDraft(windowState, nowMs());
							if (flushed) deps.record([flushed]);
						},
						Math.max(0, windowState.windowStartedAtMs + TASK_INCIDENT_RATE_LIMIT_WINDOW_MS - now),
					);
				}
				continue;
			}
			state.admittedCount += 1;
			admitted.push(draft);
		}
		return admitted;
	};

	const filterAlreadyRecordedInThisGeneration = (
		sessionKey: string,
		fingerprint: TaskIncidentSummaryFingerprint,
		drafts: TaskIncidentEventDraft[],
	): TaskIncidentEventDraft[] => {
		if (fingerprint.generationKey === null) return drafts;
		let recorded = recordedDeduplicationKeysBySessionKey.get(sessionKey);
		if (!recorded || recorded.generationKey !== fingerprint.generationKey) {
			recorded = { generationKey: fingerprint.generationKey, keys: new Set() };
			recordedDeduplicationKeysBySessionKey.set(sessionKey, recorded);
		}
		const fresh: TaskIncidentEventDraft[] = [];
		for (const draft of drafts) {
			if (draft.deduplicationKey !== undefined) {
				if (recorded.keys.has(draft.deduplicationKey)) continue;
				recorded.keys.add(draft.deduplicationKey);
			}
			fresh.push(draft);
		}
		return fresh;
	};

	return {
		seedBaseline: (workspaceId, summary) => {
			fingerprintBySessionKey.set(`${workspaceId}:${summary.taskId}`, buildTaskIncidentSummaryFingerprint(summary));
		},
		observeTaskSessionSummary: (workspaceId, summary) => {
			const sessionKey = `${workspaceId}:${summary.taskId}`;
			const now = nowMs();
			const { fingerprint, drafts } = deriveTaskIncidentSummaryEdges(
				fingerprintBySessionKey.get(sessionKey) ?? null,
				summary,
				{ workspaceId, nowMs: now },
			);
			fingerprintBySessionKey.set(sessionKey, fingerprint);
			if (drafts.length === 0) return;
			const fresh = filterAlreadyRecordedInThisGeneration(sessionKey, fingerprint, drafts);
			if (fresh.length === 0) return;
			const admitted = applyRateLimit(fresh, now);
			if (admitted.length > 0) deps.record(admitted);
		},
	};
}
