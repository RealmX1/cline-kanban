import type {
	RuntimeEffectiveAgentConversationActivityEvidenceKind,
	RuntimeLastAgentConversationPromptCacheReferenceObservation,
	RuntimeLastAgentConversationUserHandoffObservation,
	RuntimeLastEffectiveAgentConversationActivityObservation,
	RuntimeTaskConversationSessionActivityObservation,
	RuntimeTaskSessionSummary,
} from "./api-contract";
import { LAST_CONVERSATION_PROGRESS_FUTURE_OBSERVATION_TOLERANCE_MS } from "./last-conversation-progress-observation";

type CompatibleAgentConversationActivitySummary = Partial<
	Pick<
		RuntimeTaskSessionSummary,
		| "lastEffectiveAgentConversationActivityObservation"
		| "lastConversationProgressObservation"
		| "lastMainAgentConversationModelRequestDispatchObservation"
		| "lastSubstantiveOutputAt"
	>
>;

const EFFECTIVE_ACTIVITY_EVIDENCE_CONFIDENCE: Record<RuntimeEffectiveAgentConversationActivityEvidenceKind, number> = {
	terminal_output_heuristic_classification: 0,
	agent_lifecycle_hook_event: 2,
	structured_agent_session_event: 2,
	persisted_agent_transcript: 3,
	native_user_prompt_acceptance: 4,
};

export function isTrustedEffectiveAgentConversationActivityObservation(
	observation: RuntimeLastEffectiveAgentConversationActivityObservation | null | undefined,
): observation is RuntimeLastEffectiveAgentConversationActivityObservation {
	return (
		observation != null &&
		Number.isFinite(observation.observedAtMs) &&
		observation.observedAtMs > 0 &&
		observation.evidenceKind !== "terminal_output_heuristic_classification"
	);
}

// 旧盘只有可信语义观测可以迁移。前置提交 hook 不证明接受，实质 TUI 戳不证明会话活动。
export function resolveLastEffectiveAgentConversationActivityObservation(
	summary: CompatibleAgentConversationActivitySummary | null | undefined,
): RuntimeLastEffectiveAgentConversationActivityObservation | null {
	if (!summary) return null;
	if (summary.lastEffectiveAgentConversationActivityObservation !== undefined) {
		const current = summary.lastEffectiveAgentConversationActivityObservation;
		return isTrustedEffectiveAgentConversationActivityObservation(current) ? current : null;
	}
	const progress = summary.lastConversationProgressObservation;
	let candidate: RuntimeLastEffectiveAgentConversationActivityObservation | null =
		progress && progress.evidenceKind !== "terminal_output_heuristic_classification"
			? { ...progress, activityKind: "agent_output" }
			: null;
	const request = summary.lastMainAgentConversationModelRequestDispatchObservation;
	if (
		request &&
		request.evidenceKind !== "user_prompt_submit_hook_event_accepted" &&
		request.evidenceKind !== "before_agent_hook_event"
	) {
		const requestCandidate: RuntimeLastEffectiveAgentConversationActivityObservation = {
			observedAtMs: request.observedAtMs,
			evidenceKind: "agent_lifecycle_hook_event",
			activityKind:
				request.evidenceKind ===
					"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request" ||
				request.evidenceKind ===
					"automatic_context_compaction_completed_continuation_model_request_follows_immediately"
					? "context_compaction"
					: "tool_activity",
		};
		if (candidate === null || requestCandidate.observedAtMs > candidate.observedAtMs) candidate = requestCandidate;
	}
	return isTrustedEffectiveAgentConversationActivityObservation(candidate) ? candidate : null;
}

export interface MergeLastEffectiveAgentConversationActivityObservationOptions {
	nowMs: number;
	allowCorrectionOfPreviousTerminalHeuristic?: boolean;
	isAgentResponseGenerationTurnInProgress?: boolean;
	futureObservationToleranceMs?: number;
}

// 单调归并不依赖 incarnation。只有明确标记的旧 TUI 猜测可以被持久转录纠偏。
export function mergeLastEffectiveAgentConversationActivityObservation(
	previous: RuntimeLastEffectiveAgentConversationActivityObservation | null | undefined,
	incoming: RuntimeLastEffectiveAgentConversationActivityObservation,
	options: MergeLastEffectiveAgentConversationActivityObservationOptions,
): RuntimeLastEffectiveAgentConversationActivityObservation | null {
	if (!isTrustedEffectiveAgentConversationActivityObservation(incoming)) return previous ?? null;
	if (
		incoming.observedAtMs >
		options.nowMs +
			(options.futureObservationToleranceMs ?? LAST_CONVERSATION_PROGRESS_FUTURE_OBSERVATION_TOLERANCE_MS)
	)
		return previous ?? null;
	const normalized = incoming.observedAtMs > options.nowMs ? { ...incoming, observedAtMs: options.nowMs } : incoming;
	if (
		previous?.eventId &&
		previous.eventId === normalized.eventId &&
		previous.nativeSessionId === normalized.nativeSessionId
	)
		return previous;
	if (
		previous?.evidenceKind === "terminal_output_heuristic_classification" &&
		normalized.evidenceKind === "persisted_agent_transcript" &&
		options.allowCorrectionOfPreviousTerminalHeuristic === true &&
		options.isAgentResponseGenerationTurnInProgress !== true
	)
		return normalized;
	if (!previous || normalized.observedAtMs > previous.observedAtMs) return normalized;
	if (
		normalized.observedAtMs === previous.observedAtMs &&
		EFFECTIVE_ACTIVITY_EVIDENCE_CONFIDENCE[normalized.evidenceKind] >
			EFFECTIVE_ACTIVITY_EVIDENCE_CONFIDENCE[previous.evidenceKind]
	)
		return normalized;
	return previous;
}

export function resolveLastAgentConversationUserHandoffObservation(
	summary:
		| Partial<
				Pick<
					RuntimeTaskSessionSummary,
					"lastAgentConversationUserHandoffObservation" | "agentResponseGenerationStopped"
				>
		  >
		| null
		| undefined,
): RuntimeLastAgentConversationUserHandoffObservation | null {
	// 旧 stopped 也曾由恢复产生，缺少真实边沿证明时不能升级成历史交棒。
	return summary?.lastAgentConversationUserHandoffObservation ?? null;
}

export function resolveCurrentAgentProcessUserTurnIdleRetentionStarted(
	summary:
		| Partial<
				Pick<
					RuntimeTaskSessionSummary,
					"currentAgentProcessUserTurnIdleRetentionStarted" | "agentResponseGenerationStopped"
				>
		  >
		| null
		| undefined,
): RuntimeTaskSessionSummary["currentAgentProcessUserTurnIdleRetentionStarted"] {
	if (!summary) return null;
	return summary.currentAgentProcessUserTurnIdleRetentionStarted !== undefined
		? summary.currentAgentProcessUserTurnIdleRetentionStarted
		: (summary.agentResponseGenerationStopped ?? null);
}

export function resolveLastAgentConversationPromptCacheReferenceObservation(
	summary:
		| Partial<
				Pick<
					RuntimeTaskSessionSummary,
					| "lastAgentConversationPromptCacheReferenceObservation"
					| "lastMainAgentConversationModelRequestDispatchObservation"
				>
		  >
		| null
		| undefined,
): RuntimeLastAgentConversationPromptCacheReferenceObservation | null {
	if (!summary) return null;
	return summary.lastAgentConversationPromptCacheReferenceObservation !== undefined
		? summary.lastAgentConversationPromptCacheReferenceObservation
		: (summary.lastMainAgentConversationModelRequestDispatchObservation ?? null);
}

// agy 的 created_at 用于计时，step_index 用于同一原生会话内的响应排序（含同秒和宿主时钟回拨）。
export function selectLatestAntigravityNativePromptCacheReference(
	previous: RuntimeLastAgentConversationPromptCacheReferenceObservation | null,
	incoming: RuntimeLastAgentConversationPromptCacheReferenceObservation,
): RuntimeLastAgentConversationPromptCacheReferenceObservation | null {
	const previousResponse = previous?.antigravityNativeResponse;
	const incomingResponse = incoming.antigravityNativeResponse;
	if (!incomingResponse) return previous;
	if (
		!previousResponse &&
		previous?.evidenceKind ===
			"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request"
	) {
		return incoming.observedAtMs > previous.observedAtMs ? incoming : previous;
	}
	if (
		!previousResponse ||
		previousResponse.nativeSessionId !== incomingResponse.nativeSessionId ||
		incomingResponse.stepIndex > previousResponse.stepIndex
	)
		return incoming;
	return previous;
}

export function recordEffectiveAgentConversationActivityPatch(
	observation: RuntimeLastEffectiveAgentConversationActivityObservation,
	promptCacheReferenceObservation?: RuntimeLastAgentConversationPromptCacheReferenceObservation | null,
): Partial<RuntimeTaskSessionSummary> {
	return {
		lastEffectiveAgentConversationActivityObservation: observation,
		...(promptCacheReferenceObservation !== undefined
			? { lastAgentConversationPromptCacheReferenceObservation: promptCacheReferenceObservation }
			: {}),
	};
}

type TaskConversationActivitySummary = CompatibleAgentConversationActivitySummary &
	Pick<RuntimeTaskSessionSummary, "taskId" | "agentId" | "taskConversationSessionMetadata"> &
	Partial<Pick<RuntimeTaskSessionSummary, "lastAgentConversationUserHandoffObservation">>;

// 各会话独立记录各自的活动与交棒时间；任务级展示与排序经下方综合纯函数跨会话聚合，绝不互写污染。
export function collectTaskConversationSessionActivityObservations(
	card: {
		id: string;
		mainTaskConversationSessionId?: string;
		taskMainSessionHandover?: { sourceTaskConversationSessionId: string };
	},
	summaries: Iterable<TaskConversationActivitySummary>,
): RuntimeTaskConversationSessionActivityObservation[] {
	const mainSessionId = card.mainTaskConversationSessionId ?? card.id;
	const observations = new Map<string, RuntimeTaskConversationSessionActivityObservation>();
	for (const summary of summaries) {
		const metadata = summary.taskConversationSessionMetadata;
		if (metadata ? metadata.workspaceTaskId !== card.id : summary.taskId !== card.id) continue;
		if (summary.taskId !== mainSessionId && summary.taskId !== card.id && metadata?.workspaceTaskId !== card.id)
			continue;
		const role: RuntimeTaskConversationSessionActivityObservation["role"] =
			summary.taskId === mainSessionId
				? "main"
				: summary.taskId === card.id ||
						summary.taskId === card.taskMainSessionHandover?.sourceTaskConversationSessionId ||
						metadata?.taskConversationSessionHasHeldMainResponsibility === true ||
						metadata?.taskConversationSessionRoleAtCreation === "main" ||
						metadata?.taskConversationSessionRole === "main"
					? "former_main"
					: metadata?.taskConversationSessionRole === "by_the_way"
						? "by_the_way"
						: "task_collaborator";
		const handoffObservation = resolveLastAgentConversationUserHandoffObservation(summary);
		observations.set(summary.taskId, {
			sessionId: summary.taskId,
			role,
			agentId: summary.agentId,
			lastEffectiveAgentConversationActivityObservation:
				resolveLastEffectiveAgentConversationActivityObservation(summary),
			lastAgentConversationUserHandoffObservation: handoffObservation,
		});
	}
	if (!observations.has(mainSessionId)) {
		observations.set(mainSessionId, {
			sessionId: mainSessionId,
			role: "main",
			agentId: null,
			lastEffectiveAgentConversationActivityObservation: null,
			lastAgentConversationUserHandoffObservation: null,
		});
	}
	return [...observations.values()].sort((left, right) => {
		if (left.role === "main") return right.role === "main" ? 0 : -1;
		if (right.role === "main") return 1;
		return left.sessionId.localeCompare(right.sessionId);
	});
}

export interface AggregatedTaskConversationActivityObservation {
	observation: RuntimeLastEffectiveAgentConversationActivityObservation;
	sourceSessionId: string | null;
	sourceRole: RuntimeTaskConversationSessionActivityObservation["role"];
	sourceAgentId: RuntimeTaskConversationSessionActivityObservation["agentId"];
}

// 综合归属同一任务卡的全部对话会话（main / task_collaborator / by_the_way / former_main）的可信推进时间，
// 供任务卡 Time Pill、Viewing System 排序/时间窗、CLI 跨项目查询与 Spotlight 共享；
// 当调用方尚未提供会话列表（例如旧远端 peer 实例条目或仅传主会话字段的单测）时安全回退到主会话观测。
export function resolveAggregatedTaskConversationActivityObservation(
	input:
		| (CompatibleAgentConversationActivitySummary & {
				taskConversationSessionActivityObservations?: readonly RuntimeTaskConversationSessionActivityObservation[];
		  })
		| null
		| undefined,
): AggregatedTaskConversationActivityObservation | null {
	if (!input) return null;
	const sessionObservations = input.taskConversationSessionActivityObservations;
	if (sessionObservations && sessionObservations.length > 0) {
		let best: AggregatedTaskConversationActivityObservation | null = null;
		for (const item of sessionObservations) {
			const observation = item.lastEffectiveAgentConversationActivityObservation;
			if (!isTrustedEffectiveAgentConversationActivityObservation(observation)) continue;
			if (!best) {
				best = {
					observation,
					sourceSessionId: item.sessionId,
					sourceRole: item.role,
					sourceAgentId: item.agentId,
				};
				continue;
			}
			if (observation.observedAtMs !== best.observation.observedAtMs) {
				if (observation.observedAtMs > best.observation.observedAtMs) {
					best = {
						observation,
						sourceSessionId: item.sessionId,
						sourceRole: item.role,
						sourceAgentId: item.agentId,
					};
				}
				continue;
			}
			const incomingConfidence = EFFECTIVE_ACTIVITY_EVIDENCE_CONFIDENCE[observation.evidenceKind];
			const bestConfidence = EFFECTIVE_ACTIVITY_EVIDENCE_CONFIDENCE[best.observation.evidenceKind];
			if (incomingConfidence !== bestConfidence) {
				if (incomingConfidence > bestConfidence) {
					best = {
						observation,
						sourceSessionId: item.sessionId,
						sourceRole: item.role,
						sourceAgentId: item.agentId,
					};
				}
				continue;
			}
			if (item.role !== best.sourceRole && (item.role === "main" || best.sourceRole === "main")) {
				if (item.role === "main") {
					best = {
						observation,
						sourceSessionId: item.sessionId,
						sourceRole: item.role,
						sourceAgentId: item.agentId,
					};
				}
				continue;
			}
			if (best.sourceSessionId !== null && item.sessionId.localeCompare(best.sourceSessionId) < 0) {
				best = {
					observation,
					sourceSessionId: item.sessionId,
					sourceRole: item.role,
					sourceAgentId: item.agentId,
				};
			}
		}
		return best;
	}
	const fallbackObservation = resolveLastEffectiveAgentConversationActivityObservation(input);
	if (!fallbackObservation) return null;
	return {
		observation: fallbackObservation,
		sourceSessionId: null,
		sourceRole: "main",
		sourceAgentId: null,
	};
}
