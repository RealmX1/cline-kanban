import {
	type AgentConversationCurrentContextSnapshot,
	readAgentConversationCurrentContextSnapshot,
} from "../agent-session-history/agent-conversation-current-context-tokens-reader";
import { readIdleContextCompactionConfig } from "../config/runtime-config";
import {
	buildIdleContextCompactionIdempotencyKey,
	evaluateSessionIdleContextCompactionEligibility,
	type IdleContextCompactionCardGuardContext,
	type IdleContextCompactionExecutionChannel,
	type IdleContextCompactionSkipReason,
} from "../core/agent-idle-context-compaction-policy";
import type { RuntimeIdleContextCompactionConfig, RuntimeTaskSessionSummary } from "../core/api-contract";
import {
	logAgentSessionRetentionInfo,
	logAgentSessionRetentionWarning,
} from "../diagnostics/agent-session-retention-logger";
import {
	findAgentSessionIdleCompactionRecordById,
	type PersistedAgentSessionIdleCompactionRecord,
	settleStaleInFlightIdleCompactionRecords,
	upsertAgentSessionIdleCompactionRecord,
} from "../state/agent-session-idle-compaction-store";
import {
	createDefaultIdleCompactionReadinessJudge,
	type IdleCompactionReadinessJudge,
} from "./agent-idle-compaction-readiness-judge";

export const AGENT_SESSION_IDLE_COMPACTION_SWEEP_INTERVAL_MS = 60_000;
export const AGENT_SESSION_IDLE_COMPACTION_HARD_TIMEOUT_MS = 180_000;
export const AGENT_SESSION_IDLE_COMPACTION_TRANSIENT_SKIP_COOLDOWN_MS = 5 * 60_000;

const PERMANENT_PER_TURN_SKIP_REASONS = new Set<string>([
	"already_compacted_without_follow_up_turn",
	"plan_mode_still_open",
	"awaiting_user_reply",
]);

export interface IdleContextCompactionCandidateSession {
	workspaceId: string;
	taskId: string;
	taskTitle: string | null;
	summary: RuntimeTaskSessionSummary;
	cardContext: IdleContextCompactionCardGuardContext;
	reclamationEligibleAtEpochMs: number | null;
}

export interface SilentIdleCompactionExecutionRequest {
	workspaceId: string;
	taskId: string;
	summary: RuntimeTaskSessionSummary;
	executionChannel: IdleContextCompactionExecutionChannel;
	contextSnapshot: AgentConversationCurrentContextSnapshot;
	timeoutMs: number;
	signal: AbortSignal;
}

export type SilentIdleCompactionExecutionOutcome =
	| {
			status: "completed";
			contextTokensAfter: number | null;
			detail: string;
	  }
	| {
			status: "skipped";
			reason: IdleContextCompactionSkipReason;
			detail: string;
	  }
	| {
			status: "failed";
			reason: string;
			detail: string;
	  };

export type SilentIdleCompactionExecutor = (
	request: SilentIdleCompactionExecutionRequest,
) => Promise<SilentIdleCompactionExecutionOutcome>;

export type SilentIdleCompactionPreflightResult =
	| { eligible: true }
	| { eligible: false; reason: IdleContextCompactionSkipReason; detail: string };

export interface AgentSessionIdleCompactionSweepResult {
	inspectedCount: number;
	skippedPolicyCount: number;
	skippedAlreadyRecordedCount: number;
	skippedReadinessCount: number;
	dryRunWouldCompactCount: number;
	compactedCount: number;
	skippedExecutionCount: number;
	failedCount: number;
}

function createEmptySweepResult(): AgentSessionIdleCompactionSweepResult {
	return {
		inspectedCount: 0,
		skippedPolicyCount: 0,
		skippedAlreadyRecordedCount: 0,
		skippedReadinessCount: 0,
		dryRunWouldCompactCount: 0,
		compactedCount: 0,
		skippedExecutionCount: 0,
		failedCount: 0,
	};
}

export interface CreateAgentSessionIdleCompactionSchedulerOptions {
	listCandidateSessions: () =>
		| Promise<IdleContextCompactionCandidateSession[]>
		| IdleContextCompactionCandidateSession[];
	getLiveCandidateSynchronously: (workspaceId: string, taskId: string) => IdleContextCompactionCandidateSession | null;
	// 动作前异步刷新完整候选上下文（看板列/搁置/围栏/交接/队列/显式 Stop/后台工作/实时 summary）。
	refreshCandidateBeforeAction?: (
		workspaceId: string,
		taskId: string,
	) => Promise<IdleContextCompactionCandidateSession | null>;
	// 执行器只读预检（如 Antigravity 空输入框确证），在 dry_run 与 enabled 两条分支均执行，保证演练不虚报。
	preflightExecutionBeforeAction?: (input: {
		workspaceId: string;
		taskId: string;
		executionChannel: IdleContextCompactionExecutionChannel;
		summary: RuntimeTaskSessionSummary;
	}) => Promise<SilentIdleCompactionPreflightResult>;
	inspectNativeExecutionBeforeIdleCompaction?: (
		workspaceId: string,
		taskId: string,
	) => Promise<"allow_compaction" | "defer_compaction">;
	executeSilentCompaction: SilentIdleCompactionExecutor;
	readIdleCompactionConfig?: () => Promise<RuntimeIdleContextCompactionConfig>;
	readCurrentContextSnapshot?: typeof readAgentConversationCurrentContextSnapshot;
	readinessJudge?: IdleCompactionReadinessJudge;
	findCompactionRecordById?: typeof findAgentSessionIdleCompactionRecordById;
	upsertCompactionRecord?: typeof upsertAgentSessionIdleCompactionRecord;
	settleStaleInFlightRecords?: typeof settleStaleInFlightIdleCompactionRecords;
	now?: () => number;
	sweepIntervalMs?: number;
	hardTimeoutMs?: number;
	transientSkipCooldownMs?: number;
}

export interface AgentSessionIdleCompactionScheduler {
	start(): void;
	stop(): void;
	runSweepNow(): Promise<AgentSessionIdleCompactionSweepResult>;
	isIdleContextCompactionInFlight(workspaceId: string, taskId: string): boolean;
}

function makeWorkspaceTaskKey(workspaceId: string, taskId: string): string {
	return `${workspaceId}:${taskId}`;
}

function shouldSkipDueToExistingRecord(input: {
	existing: PersistedAgentSessionIdleCompactionRecord;
	config: RuntimeIdleContextCompactionConfig;
	minContextTokens: number;
	nowMs: number;
	transientSkipCooldownMs: number;
}): boolean {
	const { existing, config, minContextTokens, nowMs, transientSkipCooldownMs } = input;
	if (existing.status === "completed" || existing.status === "in_flight") {
		return true;
	}
	if (existing.status === "dry_run_would_compact") {
		return config.mode === "dry_run";
	}
	if (existing.status === "skipped") {
		if (existing.reason && PERMANENT_PER_TURN_SKIP_REASONS.has(existing.reason)) {
			return true;
		}
		if (existing.reason === "below_min_context_tokens") {
			// 若用户把阈值调低到低于上次观测值，立即允许重评；否则不重复扫盘。
			if (existing.contextTokensBefore !== null && existing.contextTokensBefore < minContextTokens) {
				return true;
			}
			return false;
		}
		// 临时跳过（草稿占用、分类器暂时不可用等）按短冷却窗允许重评，避免单次瞬态锁死整轮。
		return nowMs - existing.updatedAt < transientSkipCooldownMs;
	}
	// failed 状态同样按冷却窗允许重评。
	return nowMs - existing.updatedAt < transientSkipCooldownMs;
}

export function createAgentSessionIdleCompactionScheduler(
	options: CreateAgentSessionIdleCompactionSchedulerOptions,
): AgentSessionIdleCompactionScheduler {
	const now = options.now ?? (() => Date.now());
	const sweepIntervalMs = options.sweepIntervalMs ?? AGENT_SESSION_IDLE_COMPACTION_SWEEP_INTERVAL_MS;
	const hardTimeoutMs = options.hardTimeoutMs ?? AGENT_SESSION_IDLE_COMPACTION_HARD_TIMEOUT_MS;
	const transientSkipCooldownMs =
		options.transientSkipCooldownMs ?? AGENT_SESSION_IDLE_COMPACTION_TRANSIENT_SKIP_COOLDOWN_MS;
	const readConfig = options.readIdleCompactionConfig ?? readIdleContextCompactionConfig;
	const readSnapshot = options.readCurrentContextSnapshot ?? readAgentConversationCurrentContextSnapshot;
	const readinessJudge = options.readinessJudge ?? createDefaultIdleCompactionReadinessJudge();
	const findRecordById = options.findCompactionRecordById ?? findAgentSessionIdleCompactionRecordById;
	const upsertRecord = options.upsertCompactionRecord ?? upsertAgentSessionIdleCompactionRecord;
	const settleStaleRecords = options.settleStaleInFlightRecords ?? settleStaleInFlightIdleCompactionRecords;

	let sweepTimer: NodeJS.Timeout | null = null;
	let inFlightSweep: Promise<AgentSessionIdleCompactionSweepResult> | null = null;
	const settledWorkspaces = new Set<string>();
	const inFlightByWorkspaceTaskKey = new Map<string, { startedAtEpochMs: number; recordId: string }>();

	const isIdleContextCompactionInFlight = (workspaceId: string, taskId: string): boolean => {
		const entry = inFlightByWorkspaceTaskKey.get(makeWorkspaceTaskKey(workspaceId, taskId));
		if (!entry) return false;
		if (now() - entry.startedAtEpochMs >= hardTimeoutMs) {
			inFlightByWorkspaceTaskKey.delete(makeWorkspaceTaskKey(workspaceId, taskId));
			return false;
		}
		return true;
	};

	const processCandidate = async (
		candidate: IdleContextCompactionCandidateSession,
		result: AgentSessionIdleCompactionSweepResult,
	): Promise<void> => {
		result.inspectedCount += 1;
		// 每个候选均重读最新配置，避免前序候选耗时期间用户关闭功能或切换演练模式后仍按旧设置执行。
		const config = await readConfig();
		if (config.mode === "off") {
			result.skippedPolicyCount += 1;
			return;
		}

		const key = makeWorkspaceTaskKey(candidate.workspaceId, candidate.taskId);
		if (isIdleContextCompactionInFlight(candidate.workspaceId, candidate.taskId)) {
			result.skippedAlreadyRecordedCount += 1;
			return;
		}

		const nowMs = now();
		const eligibility = evaluateSessionIdleContextCompactionEligibility({
			summary: candidate.summary,
			config,
			cardContext: candidate.cardContext,
			reclamationEligibleAtEpochMs: candidate.reclamationEligibleAtEpochMs,
			nowEpochMs: nowMs,
		});
		if (!eligibility.eligible) {
			result.skippedPolicyCount += 1;
			return;
		}

		const { effectiveSettings, timing } = eligibility;
		const agentId = candidate.summary.agentId;
		if (!agentId) {
			result.skippedPolicyCount += 1;
			return;
		}

		if (!settledWorkspaces.has(candidate.workspaceId)) {
			settledWorkspaces.add(candidate.workspaceId);
			await settleStaleRecords(candidate.workspaceId, nowMs).catch(() => 0);
		}

		const recordId = buildIdleContextCompactionIdempotencyKey({
			taskId: candidate.taskId,
			runtimeSessionIncarnationId: candidate.summary.runtimeSessionIncarnationId,
			turnSequence: candidate.summary.agentResponseGenerationTurnSequence,
			cacheAnchorAtEpochMs: timing.cacheAnchorAtEpochMs,
		});

		const existing = await findRecordById(candidate.workspaceId, recordId);
		if (
			existing &&
			shouldSkipDueToExistingRecord({
				existing,
				config,
				minContextTokens: effectiveSettings.minContextTokens,
				nowMs,
				transientSkipCooldownMs,
			})
		) {
			result.skippedAlreadyRecordedCount += 1;
			return;
		}

		const snapshot = await readSnapshot({ summary: candidate.summary });
		if (!snapshot || snapshot.currentContextTokens === null) {
			if (snapshot?.recentlyCompactedWithoutNewTurn) {
				await upsertRecord(candidate.workspaceId, {
					recordId,
					taskId: candidate.taskId,
					agentId,
					status: "skipped",
					contextTokensBefore: null,
					contextTokensAfter: null,
					reason: "already_compacted_without_follow_up_turn",
					detail: "Transcript shows recent compaction without a new turn.",
					targetAtEpochMs: timing.targetAtEpochMs,
					cacheExpiryAtEpochMs: timing.cacheExpiryAtEpochMs,
					nowEpochMs: now(),
				});
			}
			result.skippedPolicyCount += 1;
			return;
		}
		if (snapshot.recentlyCompactedWithoutNewTurn) {
			await upsertRecord(candidate.workspaceId, {
				recordId,
				taskId: candidate.taskId,
				agentId,
				status: "skipped",
				contextTokensBefore: snapshot.currentContextTokens,
				contextTokensAfter: null,
				reason: "already_compacted_without_follow_up_turn",
				detail: "Transcript shows recent compaction without a new turn.",
				targetAtEpochMs: timing.targetAtEpochMs,
				cacheExpiryAtEpochMs: timing.cacheExpiryAtEpochMs,
				nowEpochMs: now(),
			});
			result.skippedPolicyCount += 1;
			return;
		}
		if (snapshot.currentContextTokens < effectiveSettings.minContextTokens) {
			await upsertRecord(candidate.workspaceId, {
				recordId,
				taskId: candidate.taskId,
				agentId,
				status: "skipped",
				contextTokensBefore: snapshot.currentContextTokens,
				contextTokensAfter: null,
				reason: "below_min_context_tokens",
				detail: `Current context ${snapshot.currentContextTokens} < threshold ${effectiveSettings.minContextTokens}.`,
				targetAtEpochMs: timing.targetAtEpochMs,
				cacheExpiryAtEpochMs: timing.cacheExpiryAtEpochMs,
				nowEpochMs: now(),
			});
			result.skippedPolicyCount += 1;
			return;
		}

		if (options.inspectNativeExecutionBeforeIdleCompaction) {
			const nativeDecision = await options.inspectNativeExecutionBeforeIdleCompaction(
				candidate.workspaceId,
				candidate.taskId,
			);
			if (nativeDecision === "defer_compaction") {
				result.skippedPolicyCount += 1;
				return;
			}
		}

		const verdict = await readinessJudge.judge({
			taskId: candidate.taskId,
			taskTitle: candidate.taskTitle,
			guardMode: config.awaitingUserReplyGuardMode,
			requiresStrictReadiness: effectiveSettings.requiresStrictReadiness,
			contextSnapshot: snapshot,
		});
		if (verdict.decision === "skip") {
			await upsertRecord(candidate.workspaceId, {
				recordId,
				taskId: candidate.taskId,
				agentId,
				status: "skipped",
				contextTokensBefore: snapshot.currentContextTokens,
				contextTokensAfter: null,
				reason: verdict.reason,
				detail: verdict.detail,
				targetAtEpochMs: timing.targetAtEpochMs,
				cacheExpiryAtEpochMs: timing.cacheExpiryAtEpochMs,
				nowEpochMs: now(),
			});
			logAgentSessionRetentionInfo(
				`idle-compaction-skipped workspaceId=${candidate.workspaceId} taskId=${candidate.taskId} agentId=${agentId} reason=${verdict.reason}`,
			);
			result.skippedReadinessCount += 1;
			return;
		}

		// 跨过异步分类与原生查询后，对 dry_run 与 enabled 均执行完整实时复检（最新配置 + 最新看板/队列/停止状态 + 执行器预检）。
		const latestConfig = await readConfig();
		if (
			latestConfig.mode !== config.mode ||
			latestConfig.awaitingUserReplyGuardMode !== config.awaitingUserReplyGuardMode
		) {
			result.skippedPolicyCount += 1;
			return;
		}
		const refreshedCandidate = options.refreshCandidateBeforeAction
			? await options.refreshCandidateBeforeAction(candidate.workspaceId, candidate.taskId)
			: options.getLiveCandidateSynchronously(candidate.workspaceId, candidate.taskId);
		if (!refreshedCandidate) {
			result.skippedPolicyCount += 1;
			return;
		}
		const refreshedEligibility = evaluateSessionIdleContextCompactionEligibility({
			summary: refreshedCandidate.summary,
			config: latestConfig,
			cardContext: refreshedCandidate.cardContext,
			reclamationEligibleAtEpochMs: refreshedCandidate.reclamationEligibleAtEpochMs,
			nowEpochMs: now(),
		});
		if (
			!refreshedEligibility.eligible ||
			refreshedEligibility.timing.cacheAnchorAtEpochMs !== timing.cacheAnchorAtEpochMs
		) {
			result.skippedPolicyCount += 1;
			return;
		}
		if (
			refreshedEligibility.effectiveSettings.requiresStrictReadiness !== effectiveSettings.requiresStrictReadiness ||
			refreshedCandidate.summary.agentNativeConversationSessionIdentity?.nativeSessionId !==
				candidate.summary.agentNativeConversationSessionIdentity?.nativeSessionId ||
			snapshot.currentContextTokens < refreshedEligibility.effectiveSettings.minContextTokens
		) {
			result.skippedPolicyCount += 1;
			return;
		}
		const refreshedRecordId = buildIdleContextCompactionIdempotencyKey({
			taskId: refreshedCandidate.taskId,
			runtimeSessionIncarnationId: refreshedCandidate.summary.runtimeSessionIncarnationId,
			turnSequence: refreshedCandidate.summary.agentResponseGenerationTurnSequence,
			cacheAnchorAtEpochMs: refreshedEligibility.timing.cacheAnchorAtEpochMs,
		});
		if (refreshedRecordId !== recordId) {
			result.skippedPolicyCount += 1;
			return;
		}

		if (options.preflightExecutionBeforeAction) {
			const preflight = await options.preflightExecutionBeforeAction({
				workspaceId: candidate.workspaceId,
				taskId: candidate.taskId,
				executionChannel: refreshedEligibility.effectiveSettings.capability.executionChannel,
				summary: refreshedCandidate.summary,
			});
			if (!preflight.eligible) {
				await upsertRecord(candidate.workspaceId, {
					recordId,
					taskId: candidate.taskId,
					agentId,
					status: "skipped",
					contextTokensBefore: snapshot.currentContextTokens,
					contextTokensAfter: null,
					reason: preflight.reason,
					detail: preflight.detail,
					targetAtEpochMs: refreshedEligibility.timing.targetAtEpochMs,
					cacheExpiryAtEpochMs: refreshedEligibility.timing.cacheExpiryAtEpochMs,
					nowEpochMs: now(),
				});
				result.skippedExecutionCount += 1;
				return;
			}
		}

		// 同一轮内也可能发生人工压缩、追加或回退，不能沿用变更前的判断。
		const current = await readSnapshot({ summary: refreshedCandidate.summary });
		if (
			!current ||
			current.recentlyCompactedWithoutNewTurn ||
			current.planModeStillOpen ||
			current.transcriptPath !== snapshot.transcriptPath ||
			current.currentContextTokens !== snapshot.currentContextTokens ||
			current.latestCompactionObservedCount !== snapshot.latestCompactionObservedCount ||
			current.latestCheckpointStepIndex !== snapshot.latestCheckpointStepIndex ||
			current.lastAssistantMessageTailExcerpt !== snapshot.lastAssistantMessageTailExcerpt
		) {
			result.skippedPolicyCount += 1;
			return;
		}

		if (latestConfig.mode === "dry_run") {
			await upsertRecord(candidate.workspaceId, {
				recordId,
				taskId: candidate.taskId,
				agentId,
				status: "dry_run_would_compact",
				contextTokensBefore: snapshot.currentContextTokens,
				contextTokensAfter: null,
				reason: null,
				detail: verdict.detail,
				targetAtEpochMs: refreshedEligibility.timing.targetAtEpochMs,
				cacheExpiryAtEpochMs: refreshedEligibility.timing.cacheExpiryAtEpochMs,
				nowEpochMs: now(),
			});
			logAgentSessionRetentionInfo(
				`idle-compaction-dry-run workspaceId=${candidate.workspaceId} taskId=${candidate.taskId} agentId=${agentId} tokens=${snapshot.currentContextTokens}`,
			);
			result.dryRunWouldCompactCount += 1;
			return;
		}

		// 真正动手前的同一事件循环 tick 同步终检，并在写盘前先置位内存 in_flight 互斥保护，彻底封堵与回收器的竞态窗口。
		const syncCandidate = options.getLiveCandidateSynchronously(candidate.workspaceId, candidate.taskId);
		if (!syncCandidate) {
			result.skippedPolicyCount += 1;
			return;
		}
		const syncEligibility = evaluateSessionIdleContextCompactionEligibility({
			summary: syncCandidate.summary,
			config: latestConfig,
			cardContext: refreshedCandidate.cardContext,
			reclamationEligibleAtEpochMs: refreshedCandidate.reclamationEligibleAtEpochMs,
			nowEpochMs: now(),
		});
		if (
			!syncEligibility.eligible ||
			syncEligibility.timing.cacheAnchorAtEpochMs !== timing.cacheAnchorAtEpochMs ||
			syncEligibility.effectiveSettings.requiresStrictReadiness !== effectiveSettings.requiresStrictReadiness ||
			syncCandidate.summary.agentNativeConversationSessionIdentity?.nativeSessionId !==
				candidate.summary.agentNativeConversationSessionIdentity?.nativeSessionId ||
			syncCandidate.summary.agentNativeConversationSessionIdentity?.transcriptPath !==
				refreshedCandidate.summary.agentNativeConversationSessionIdentity?.transcriptPath
		) {
			result.skippedPolicyCount += 1;
			return;
		}
		const syncRecordId = buildIdleContextCompactionIdempotencyKey({
			taskId: syncCandidate.taskId,
			runtimeSessionIncarnationId: syncCandidate.summary.runtimeSessionIncarnationId,
			turnSequence: syncCandidate.summary.agentResponseGenerationTurnSequence,
			cacheAnchorAtEpochMs: syncEligibility.timing.cacheAnchorAtEpochMs,
		});
		if (syncRecordId !== recordId) {
			result.skippedPolicyCount += 1;
			return;
		}

		const startedAt = now();
		inFlightByWorkspaceTaskKey.set(key, { startedAtEpochMs: startedAt, recordId });
		const abortController = new AbortController();
		try {
			await upsertRecord(candidate.workspaceId, {
				recordId,
				taskId: candidate.taskId,
				agentId,
				status: "in_flight",
				contextTokensBefore: snapshot.currentContextTokens,
				contextTokensAfter: null,
				reason: null,
				detail: `Starting silent idle compaction via ${refreshedEligibility.effectiveSettings.capability.executionChannel}.`,
				targetAtEpochMs: refreshedEligibility.timing.targetAtEpochMs,
				cacheExpiryAtEpochMs: refreshedEligibility.timing.cacheExpiryAtEpochMs,
				nowEpochMs: startedAt,
			});

			// 账本落盘后在同一 tick 再复检一次实时摘要、幂等键与原生会话 ID，避免写盘期间换轮沿用旧判决。
			const postPersistCandidate = options.getLiveCandidateSynchronously(candidate.workspaceId, candidate.taskId);
			const postPersistEligibility = postPersistCandidate
				? evaluateSessionIdleContextCompactionEligibility({
						summary: postPersistCandidate.summary,
						config: latestConfig,
						cardContext: refreshedCandidate.cardContext,
						reclamationEligibleAtEpochMs: refreshedCandidate.reclamationEligibleAtEpochMs,
						nowEpochMs: now(),
					})
				: null;
			const postPersistRecordId =
				postPersistCandidate && postPersistEligibility?.eligible
					? buildIdleContextCompactionIdempotencyKey({
							taskId: postPersistCandidate.taskId,
							runtimeSessionIncarnationId: postPersistCandidate.summary.runtimeSessionIncarnationId,
							turnSequence: postPersistCandidate.summary.agentResponseGenerationTurnSequence,
							cacheAnchorAtEpochMs: postPersistEligibility.timing.cacheAnchorAtEpochMs,
						})
					: null;
			const expectedNativeSessionId =
				refreshedCandidate.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
			const postPersistNativeSessionId =
				postPersistCandidate?.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
			if (
				!postPersistCandidate ||
				!postPersistEligibility?.eligible ||
				postPersistEligibility.effectiveSettings.requiresStrictReadiness !==
					effectiveSettings.requiresStrictReadiness ||
				postPersistEligibility.timing.cacheAnchorAtEpochMs !== timing.cacheAnchorAtEpochMs ||
				postPersistCandidate.summary.agentNativeConversationSessionIdentity?.transcriptPath !==
					refreshedCandidate.summary.agentNativeConversationSessionIdentity?.transcriptPath ||
				postPersistRecordId !== recordId ||
				(expectedNativeSessionId !== null && postPersistNativeSessionId !== expectedNativeSessionId)
			) {
				await upsertRecord(candidate.workspaceId, {
					recordId,
					taskId: candidate.taskId,
					agentId,
					status: "skipped",
					contextTokensBefore: snapshot.currentContextTokens,
					contextTokensAfter: null,
					reason: "native_execution_still_active",
					detail: "Session or turn changed while persisting in_flight idle compaction record.",
					targetAtEpochMs: refreshedEligibility.timing.targetAtEpochMs,
					cacheExpiryAtEpochMs: refreshedEligibility.timing.cacheExpiryAtEpochMs,
					nowEpochMs: now(),
				});
				result.skippedExecutionCount += 1;
				return;
			}

			let timeoutHandle: NodeJS.Timeout | null = null;
			const outcome = await Promise.race<SilentIdleCompactionExecutionOutcome>([
				options.executeSilentCompaction({
					workspaceId: candidate.workspaceId,
					taskId: candidate.taskId,
					summary: postPersistCandidate.summary,
					executionChannel: refreshedEligibility.effectiveSettings.capability.executionChannel,
					contextSnapshot: snapshot,
					timeoutMs: hardTimeoutMs,
					signal: abortController.signal,
				}),
				new Promise<SilentIdleCompactionExecutionOutcome>((resolve) => {
					timeoutHandle = setTimeout(() => {
						abortController.abort();
						resolve({
							status: "failed",
							reason: "compaction_hard_timeout",
							detail: `Silent idle compaction exceeded ${hardTimeoutMs}ms hard timeout.`,
						});
					}, hardTimeoutMs);
					timeoutHandle.unref?.();
				}),
			]).finally(() => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
			});

			const finishedAt = now();
			if (outcome.status === "completed") {
				await upsertRecord(candidate.workspaceId, {
					recordId,
					taskId: candidate.taskId,
					agentId,
					status: "completed",
					contextTokensBefore: snapshot.currentContextTokens,
					contextTokensAfter: outcome.contextTokensAfter,
					reason: null,
					detail: outcome.detail,
					targetAtEpochMs: refreshedEligibility.timing.targetAtEpochMs,
					cacheExpiryAtEpochMs: refreshedEligibility.timing.cacheExpiryAtEpochMs,
					nowEpochMs: finishedAt,
				});
				logAgentSessionRetentionInfo(
					`idle-compaction-completed workspaceId=${candidate.workspaceId} taskId=${candidate.taskId} agentId=${agentId} before=${snapshot.currentContextTokens} after=${outcome.contextTokensAfter ?? "unknown"}`,
				);
				result.compactedCount += 1;
			} else if (outcome.status === "skipped") {
				await upsertRecord(candidate.workspaceId, {
					recordId,
					taskId: candidate.taskId,
					agentId,
					status: "skipped",
					contextTokensBefore: snapshot.currentContextTokens,
					contextTokensAfter: null,
					reason: outcome.reason,
					detail: outcome.detail,
					targetAtEpochMs: refreshedEligibility.timing.targetAtEpochMs,
					cacheExpiryAtEpochMs: refreshedEligibility.timing.cacheExpiryAtEpochMs,
					nowEpochMs: finishedAt,
				});
				logAgentSessionRetentionInfo(
					`idle-compaction-execution-skipped workspaceId=${candidate.workspaceId} taskId=${candidate.taskId} agentId=${agentId} reason=${outcome.reason}`,
				);
				result.skippedExecutionCount += 1;
			} else {
				await upsertRecord(candidate.workspaceId, {
					recordId,
					taskId: candidate.taskId,
					agentId,
					status: "failed",
					contextTokensBefore: snapshot.currentContextTokens,
					contextTokensAfter: null,
					reason: outcome.reason,
					detail: outcome.detail,
					targetAtEpochMs: refreshedEligibility.timing.targetAtEpochMs,
					cacheExpiryAtEpochMs: refreshedEligibility.timing.cacheExpiryAtEpochMs,
					nowEpochMs: finishedAt,
				});
				logAgentSessionRetentionWarning(
					`idle-compaction-failed workspaceId=${candidate.workspaceId} taskId=${candidate.taskId} agentId=${agentId} reason=${outcome.reason}`,
				);
				result.failedCount += 1;
			}
		} catch (error) {
			abortController.abort();
			const message = error instanceof Error ? error.message : String(error);
			await upsertRecord(candidate.workspaceId, {
				recordId,
				taskId: candidate.taskId,
				agentId,
				status: "failed",
				contextTokensBefore: snapshot.currentContextTokens,
				contextTokensAfter: null,
				reason: "unexpected_execution_error",
				detail: message,
				targetAtEpochMs: refreshedEligibility.timing.targetAtEpochMs,
				cacheExpiryAtEpochMs: refreshedEligibility.timing.cacheExpiryAtEpochMs,
				nowEpochMs: now(),
			}).catch(() => undefined);
			logAgentSessionRetentionWarning(
				`idle-compaction-failed workspaceId=${candidate.workspaceId} taskId=${candidate.taskId} agentId=${agentId} reason=unexpected_execution_error`,
			);
			result.failedCount += 1;
		} finally {
			abortController.abort();
			inFlightByWorkspaceTaskKey.delete(key);
		}
	};

	const runSweepInternal = async (): Promise<AgentSessionIdleCompactionSweepResult> => {
		const result = createEmptySweepResult();
		let config: RuntimeIdleContextCompactionConfig;
		try {
			config = await readConfig();
		} catch (error) {
			logAgentSessionRetentionWarning(
				`idle-compaction-config-read-failed reason=${error instanceof Error ? error.message : String(error)}`,
			);
			return result;
		}
		if (config.mode === "off") {
			return result;
		}
		const candidates = await options.listCandidateSessions();
		for (const candidate of candidates) {
			try {
				await processCandidate(candidate, result);
			} catch (error) {
				logAgentSessionRetentionWarning(
					`idle-compaction-candidate-error workspaceId=${candidate.workspaceId} taskId=${candidate.taskId} reason=${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				result.failedCount += 1;
			}
		}
		return result;
	};

	const runSweepNow = async (): Promise<AgentSessionIdleCompactionSweepResult> => {
		if (inFlightSweep) {
			return await inFlightSweep;
		}
		const promise = runSweepInternal().finally(() => {
			if (inFlightSweep === promise) {
				inFlightSweep = null;
			}
		});
		inFlightSweep = promise;
		return await promise;
	};

	return {
		start() {
			if (sweepTimer) return;
			void runSweepNow();
			sweepTimer = setInterval(() => {
				void runSweepNow();
			}, sweepIntervalMs);
			sweepTimer.unref?.();
		},
		stop() {
			if (sweepTimer) {
				clearInterval(sweepTimer);
				sweepTimer = null;
			}
		},
		runSweepNow,
		isIdleContextCompactionInFlight,
	};
}
