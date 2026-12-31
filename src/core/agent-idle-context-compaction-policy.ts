import { resolveLastAgentConversationPromptCacheReferenceObservation } from "./agent-conversation-activity-observation";
import type {
	RuntimeAgentId,
	RuntimeConversationContextUsage,
	RuntimeIdleContextCompactionConfig,
	RuntimeTaskSessionSummary,
} from "./api-contract";
import {
	CODING_AGENT_PROMPT_CACHE_RETENTION_MEASURED_LOWER_BOUND_BY_AGENT_ID,
	type CodingAgentPromptCacheRetentionMeasuredLowerBound,
} from "./coding-agent-prompt-cache-retention-measured-ttl-lower-bounds";
import {
	isAgentAwaitingModalUserDecision,
	isParkedAwaitingDispatchedBackgroundWork,
	resolveSessionFacets,
} from "./session-activity";

const MINUTE_MS = 60_000;
const ANTIGRAVITY_MEASURED_NEON_MODEL_PATTERN = /^gemini-4-neon(?:-(?:low|medium|high|xhigh|max))?$/u;

export type IdleContextCompactionExecutionChannel =
	| "pty_slash_compact"
	| "codex_app_server_thread_compact_start"
	| "none";

export type IdleContextCompactionHarnessSupportTier = "tier1" | "native" | "tier2_reserved" | "unsupported";

export interface IdleContextCompactionHarnessCapability {
	agentId: RuntimeAgentId;
	tier: IdleContextCompactionHarnessSupportTier;
	supported: boolean;
	nativeIdleCompactionManagedByHarness: boolean;
	defaultEnabled: boolean;
	executionChannel: IdleContextCompactionExecutionChannel;
}

export const IDLE_CONTEXT_COMPACTION_HARNESS_CAPABILITIES: Readonly<
	Record<RuntimeAgentId, IdleContextCompactionHarnessCapability>
> = {
	antigravity: {
		agentId: "antigravity",
		tier: "tier1",
		supported: true,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: true,
		executionChannel: "pty_slash_compact",
	},
	codex: {
		agentId: "codex",
		tier: "tier1",
		supported: true,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: true,
		executionChannel: "codex_app_server_thread_compact_start",
	},
	claude: {
		agentId: "claude",
		tier: "native",
		supported: false,
		nativeIdleCompactionManagedByHarness: true,
		defaultEnabled: false,
		executionChannel: "none",
	},
	kimi: {
		agentId: "kimi",
		tier: "tier2_reserved",
		supported: false,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: false,
		executionChannel: "none",
	},
	omp: {
		agentId: "omp",
		tier: "tier2_reserved",
		supported: false,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: false,
		executionChannel: "none",
	},
	cursor: {
		agentId: "cursor",
		tier: "unsupported",
		supported: false,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: false,
		executionChannel: "none",
	},
	droid: {
		agentId: "droid",
		tier: "unsupported",
		supported: false,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: false,
		executionChannel: "none",
	},
	kiro: {
		agentId: "kiro",
		tier: "unsupported",
		supported: false,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: false,
		executionChannel: "none",
	},
	gemini: {
		agentId: "gemini",
		tier: "unsupported",
		supported: false,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: false,
		executionChannel: "none",
	},
	opencode: {
		agentId: "opencode",
		tier: "unsupported",
		supported: false,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: false,
		executionChannel: "none",
	},
	cline: {
		agentId: "cline",
		tier: "unsupported",
		supported: false,
		nativeIdleCompactionManagedByHarness: false,
		defaultEnabled: false,
		executionChannel: "none",
	},
};

export type IdleContextCompactionSkipReason =
	| "mode_off"
	| "agent_id_missing"
	| "native_idle_compaction_managed_by_harness"
	| "harness_unsupported"
	| "harness_disabled_by_override"
	| "non_main_conversation_session"
	| "session_not_live"
	| "turn_owned_by_agent"
	| "awaiting_modal_user_decision"
	| "session_in_error_turn"
	| "session_interrupted"
	| "user_turn_kind_not_review"
	| "parked_awaiting_background_work"
	| "restoration_guard_active"
	| "task_done"
	| "task_backlog"
	| "task_card_unavailable"
	| "task_shelved"
	| "task_stopped"
	| "peer_instance_transfer_fence"
	| "main_session_handover_active"
	| "queued_prompt_delivery_pending"
	| "background_agent_execution_active"
	| "already_compacted_without_follow_up_turn"
	| "cache_ttl_unmeasured"
	| "cache_anchor_unavailable"
	| "antigravity_model_unmeasured"
	| "cache_lost_across_process_restart"
	| "cache_already_cold"
	| "not_yet_due"
	| "context_tokens_unavailable"
	| "below_min_context_tokens"
	| "plan_mode_still_open"
	| "awaiting_user_reply"
	| "readiness_classifier_unavailable_fail_closed"
	| "native_execution_still_active"
	| "composer_occupied";

type Recovery = RuntimeConversationContextUsage["recovery"];

export function isMeasuredAntigravityModel(modelId?: string | null): boolean {
	return !!modelId && ANTIGRAVITY_MEASURED_NEON_MODEL_PATTERN.test(modelId);
}
// 仅对已验证的原生恢复渠道放宽。开始 Hook 和分身能力均不能证明压缩后可原地回退。见 docs/idle-context-compaction.md。
export function resolveCompactionRecovery(summary: RuntimeTaskSessionSummary): Recovery {
	if (
		summary.agentId === "antigravity" &&
		summary.runtimeSessionIncarnationId &&
		summary.antigravityCliVersionAtLaunch === "1.5.32" &&
		isMeasuredAntigravityModel(
			resolveLastAgentConversationPromptCacheReferenceObservation(summary)?.antigravityNativeResponse?.modelId,
		)
	)
		return "same_session";
	const endpoint = summary.codexNativeSessionControlEndpoint;
	if (
		summary.agentId === "codex" &&
		endpoint?.compactionRecovery === "revert_before_turn" &&
		summary.runtimeSessionIncarnationId &&
		endpoint.conversationSessionId === summary.taskId &&
		endpoint.runtimeSessionIncarnationId === summary.runtimeSessionIncarnationId
	)
		return "same_session";
	return "unknown";
}

export interface EffectiveIdleContextCompactionSettingsForAgent {
	requiresStrictReadiness: boolean;
	enabled: boolean;
	skipReason: IdleContextCompactionSkipReason | null;
	capability: IdleContextCompactionHarnessCapability;
	minContextTokens: number;
	leadTimeBeforeExpiryMs: number;
	idleMinutesOverride: number | null;
}

export function resolveEffectiveIdleContextCompactionSettingsForAgent(
	config: RuntimeIdleContextCompactionConfig,
	agentId: RuntimeAgentId,
	recovery: Recovery = "unknown",
): EffectiveIdleContextCompactionSettingsForAgent {
	const capability = IDLE_CONTEXT_COMPACTION_HARNESS_CAPABILITIES[agentId];
	const override = config.harnessOverrides[agentId];
	const normal = override?.minContextTokens ?? config.defaultMinContextTokens;
	const requiresStrictReadiness = recovery !== "same_session";
	let skipReason: IdleContextCompactionSkipReason | null = null;
	if (config.mode === "off") skipReason = "mode_off";
	else if (capability.nativeIdleCompactionManagedByHarness) skipReason = "native_idle_compaction_managed_by_harness";
	else if (!capability.supported) skipReason = "harness_unsupported";
	else if (!(override?.enabled ?? capability.defaultEnabled)) skipReason = "harness_disabled_by_override";
	return {
		enabled: skipReason === null,
		skipReason,
		capability,
		requiresStrictReadiness,
		minContextTokens: requiresStrictReadiness ? Math.max(normal, config.conservativeMinContextTokens) : normal,
		leadTimeBeforeExpiryMs: config.leadTimeBeforeExpiryMinutes * MINUTE_MS,
		idleMinutesOverride: override?.idleMinutesOverride ?? null,
	};
}

export type IdleContextCompactionTimingResult =
	| {
			status: "skip";
			reason: IdleContextCompactionSkipReason;
			cacheAnchorAtEpochMs?: number;
			cacheExpiryAtEpochMs?: number;
	  }
	| {
			status: "scheduled";
			cacheAnchorAtEpochMs: number;
			cacheExpiryAtEpochMs: number;
			reclamationEligibleAtEpochMs: number | null;
			targetAtEpochMs: number;
			isDue: boolean;
	  };

export function computeIdleContextCompactionTiming(input: {
	summary: RuntimeTaskSessionSummary;
	effectiveSettings: Pick<
		EffectiveIdleContextCompactionSettingsForAgent,
		"leadTimeBeforeExpiryMs" | "idleMinutesOverride"
	>;
	reclamationEligibleAtEpochMs: number | null;
	nowEpochMs: number;
	promptCacheRetentionMeasuredLowerBoundByAgentId?: Readonly<
		Partial<Record<RuntimeAgentId, CodingAgentPromptCacheRetentionMeasuredLowerBound>>
	>;
}): IdleContextCompactionTimingResult {
	const { summary, effectiveSettings, reclamationEligibleAtEpochMs, nowEpochMs } = input;
	const agentId = summary.agentId;
	if (!agentId) {
		return { status: "skip", reason: "agent_id_missing" };
	}
	const lowerBounds =
		input.promptCacheRetentionMeasuredLowerBoundByAgentId ??
		CODING_AGENT_PROMPT_CACHE_RETENTION_MEASURED_LOWER_BOUND_BY_AGENT_ID;
	const measuredLowerBound = lowerBounds[agentId];
	if (!measuredLowerBound) {
		return { status: "skip", reason: "cache_ttl_unmeasured" };
	}

	const cacheReferenceObservation = resolveLastAgentConversationPromptCacheReferenceObservation(summary);
	if (!cacheReferenceObservation) {
		return { status: "skip", reason: "cache_anchor_unavailable" };
	}
	if (
		cacheReferenceObservation.evidenceKind ===
		"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request"
	) {
		return { status: "skip", reason: "already_compacted_without_follow_up_turn" };
	}
	if (measuredLowerBound.promptCacheWarmthAnchorSignal === "completed_antigravity_native_planner_response") {
		const modelId = cacheReferenceObservation.antigravityNativeResponse?.modelId;
		if (!isMeasuredAntigravityModel(modelId)) {
			return { status: "skip", reason: "antigravity_model_unmeasured" };
		}
	}
	const isSameProcessOnlyCache =
		measuredLowerBound.promptCacheRetentionScope === "same_agent_process_only_cache_lost_when_agent_process_exits";
	if (isSameProcessOnlyCache) {
		if (summary.startedAt === null || cacheReferenceObservation.observedAtMs < summary.startedAt) {
			return { status: "skip", reason: "cache_lost_across_process_restart" };
		}
	}

	const cacheAnchorAtEpochMs = cacheReferenceObservation.observedAtMs;
	const cacheExpiryAtEpochMs = cacheAnchorAtEpochMs + measuredLowerBound.promptCacheRetentionTtlLowerBoundMs;
	if (nowEpochMs >= cacheExpiryAtEpochMs) {
		return {
			status: "skip",
			reason: "cache_already_cold",
			cacheAnchorAtEpochMs,
			cacheExpiryAtEpochMs,
		};
	}

	const leadMs = effectiveSettings.leadTimeBeforeExpiryMs;
	const candidateTargets: number[] = [cacheExpiryAtEpochMs - leadMs];
	if (reclamationEligibleAtEpochMs !== null) {
		candidateTargets.push(reclamationEligibleAtEpochMs - leadMs);
	}
	if (effectiveSettings.idleMinutesOverride !== null) {
		candidateTargets.push(cacheAnchorAtEpochMs + effectiveSettings.idleMinutesOverride * MINUTE_MS);
	}
	const targetAtEpochMs = Math.min(...candidateTargets);

	return {
		status: "scheduled",
		cacheAnchorAtEpochMs,
		cacheExpiryAtEpochMs,
		reclamationEligibleAtEpochMs,
		targetAtEpochMs,
		isDue: nowEpochMs >= targetAtEpochMs,
	};
}

export interface IdleContextCompactionCardGuardContext {
	column: string | null;
	isShelved: boolean;
	isStopped: boolean;
	isPeerTransferBlocked: boolean;
	hasActiveMainSessionHandover: boolean;
	hasQueuedPromptDelivery: boolean;
	hasBackgroundAgentExecutionRequiringRetention: boolean;
}

export function sessionMaintenanceCardBlock(
	cardContext: IdleContextCompactionCardGuardContext,
): IdleContextCompactionSkipReason | null {
	if (cardContext.column === null) {
		return "task_card_unavailable";
	}
	if (cardContext.column === "trash" || cardContext.column === "done") {
		return "task_done";
	}
	if (cardContext.column === "backlog") {
		return "task_backlog";
	}
	if (cardContext.isShelved) {
		return "task_shelved";
	}
	if (cardContext.isStopped) {
		return "task_stopped";
	}
	if (cardContext.isPeerTransferBlocked) {
		return "peer_instance_transfer_fence";
	}
	if (cardContext.hasActiveMainSessionHandover) {
		return "main_session_handover_active";
	}
	if (cardContext.hasQueuedPromptDelivery) {
		return "queued_prompt_delivery_pending";
	}
	if (cardContext.hasBackgroundAgentExecutionRequiringRetention) {
		return "background_agent_execution_active";
	}
	return null;
}

export type SessionIdleContextCompactionEligibilityResult =
	| {
			eligible: false;
			reason: IdleContextCompactionSkipReason;
			targetAtEpochMs?: number;
			cacheExpiryAtEpochMs?: number;
	  }
	| {
			eligible: true;
			effectiveSettings: EffectiveIdleContextCompactionSettingsForAgent;
			timing: Extract<IdleContextCompactionTimingResult, { status: "scheduled" }>;
	  };

export function evaluateSessionIdleContextCompactionEligibility(input: {
	summary: RuntimeTaskSessionSummary;
	config: RuntimeIdleContextCompactionConfig;
	cardContext: IdleContextCompactionCardGuardContext;
	reclamationEligibleAtEpochMs: number | null;
	nowEpochMs: number;
	promptCacheRetentionMeasuredLowerBoundByAgentId?: Readonly<
		Partial<Record<RuntimeAgentId, CodingAgentPromptCacheRetentionMeasuredLowerBound>>
	>;
}): SessionIdleContextCompactionEligibilityResult {
	const { summary, config, cardContext, reclamationEligibleAtEpochMs, nowEpochMs } = input;
	if (config.mode === "off") {
		return { eligible: false, reason: "mode_off" };
	}
	if (!summary.agentId) {
		return { eligible: false, reason: "agent_id_missing" };
	}

	const effectiveSettings = resolveEffectiveIdleContextCompactionSettingsForAgent(
		config,
		summary.agentId,
		resolveCompactionRecovery(summary),
	);
	if (!effectiveSettings.enabled) {
		return { eligible: false, reason: effectiveSettings.skipReason ?? "harness_unsupported" };
	}

	const sessionRole = summary.taskConversationSessionMetadata?.taskConversationSessionRole ?? "main";
	if (sessionRole !== "main") {
		return { eligible: false, reason: "non_main_conversation_session" };
	}

	// 严格经 resolveSessionFacets 决策，绝不读 legacy summary.state。
	const facets = resolveSessionFacets(summary);
	if (facets.liveness !== "live") {
		return { eligible: false, reason: "session_not_live" };
	}
	if (facets.turnOwner !== "user") {
		return { eligible: false, reason: "turn_owned_by_agent" };
	}
	if (isAgentAwaitingModalUserDecision(facets)) {
		return { eligible: false, reason: "awaiting_modal_user_decision" };
	}
	if (facets.userTurnKind === "error") {
		return { eligible: false, reason: "session_in_error_turn" };
	}
	if (facets.userTurnKind === "interrupted") {
		return { eligible: false, reason: "session_interrupted" };
	}
	if (facets.userTurnKind !== "review") {
		return { eligible: false, reason: "user_turn_kind_not_review" };
	}
	if (isParkedAwaitingDispatchedBackgroundWork(summary)) {
		return { eligible: false, reason: "parked_awaiting_background_work" };
	}
	if (summary.restorationContinuationGuardState && summary.restorationContinuationGuardState !== "inactive") {
		return { eligible: false, reason: "restoration_guard_active" };
	}

	const cardBlock = sessionMaintenanceCardBlock(cardContext);
	if (cardBlock) return { eligible: false, reason: cardBlock };

	const timing = computeIdleContextCompactionTiming({
		summary,
		effectiveSettings,
		reclamationEligibleAtEpochMs,
		nowEpochMs,
		promptCacheRetentionMeasuredLowerBoundByAgentId: input.promptCacheRetentionMeasuredLowerBoundByAgentId,
	});
	if (timing.status === "skip") {
		return {
			eligible: false,
			reason: timing.reason,
			...(timing.cacheExpiryAtEpochMs !== undefined ? { cacheExpiryAtEpochMs: timing.cacheExpiryAtEpochMs } : {}),
		};
	}
	if (!timing.isDue) {
		return {
			eligible: false,
			reason: "not_yet_due",
			targetAtEpochMs: timing.targetAtEpochMs,
			cacheExpiryAtEpochMs: timing.cacheExpiryAtEpochMs,
		};
	}

	return {
		eligible: true,
		effectiveSettings,
		timing,
	};
}

export function buildIdleContextCompactionIdempotencyKey(input: {
	taskId: string;
	runtimeSessionIncarnationId: string | null | undefined;
	turnSequence: number | null | undefined;
	cacheAnchorAtEpochMs: number;
}): string {
	const incarnation = input.runtimeSessionIncarnationId ?? "no-incarnation";
	const turnSeq =
		typeof input.turnSequence === "number" && Number.isFinite(input.turnSequence)
			? String(input.turnSequence)
			: `anchor-${input.cacheAnchorAtEpochMs}`;
	return `${input.taskId}:${incarnation}:${turnSeq}`;
}
