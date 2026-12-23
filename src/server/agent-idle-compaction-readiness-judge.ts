import { z } from "zod";
import {
	type AgentConversationCurrentContextSnapshot,
	IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS,
} from "../agent-session-history/agent-conversation-current-context-tokens-reader";
import type { IdleContextCompactionSkipReason } from "../core/agent-idle-context-compaction-policy";
import type { RuntimeIdleContextCompactionAwaitingUserReplyGuardMode } from "../core/api-contract";
import {
	readAuxiliaryAiPurposeAvailability,
	requestTaskAssistanceJsonObject,
} from "../model-provider-access/task-assistance-model-provider-routing";

const CLASSIFIER_REQUEST_TIMEOUT_MS = 12_000;

const awaitingUserReplyClassificationSchema = z.object({
	classification: z.enum(["awaiting_user_reply", "safe_idle_milestone", "uncertain"]),
	reason: z.string().max(240),
});

export type AwaitingUserReplyClassification = z.infer<typeof awaitingUserReplyClassificationSchema>;

export const IDLE_COMPACTION_AWAITING_USER_REPLY_SYSTEM_PROMPT = [
	"You classify whether the tail of a coding agent's latest assistant message is waiting for a user reply/decision or is a completed idle milestone.",
	'Return strict JSON matching {"classification": "awaiting_user_reply" | "safe_idle_milestone" | "uncertain", "reason": "<short reason>"}.',
	"Rules:",
	'- Choose "awaiting_user_reply" if the assistant asks a question, presents options/trade-offs for the user to choose, asks for plan approval/confirmation, or pauses waiting for user input before taking the next action.',
	'- Choose "safe_idle_milestone" ONLY if the assistant has finished a concrete milestone, fix, or standalone answer and is not blocking on any unanswered question or pending approval.',
	'- If ambiguous, choose "uncertain" (fail-closed).',
].join("\n");

export interface IdleCompactionReadinessJudgeInput {
	taskId: string;
	taskTitle: string | null;
	guardMode: RuntimeIdleContextCompactionAwaitingUserReplyGuardMode;
	requiresStrictReadiness?: boolean;
	contextSnapshot: AgentConversationCurrentContextSnapshot;
	abortSignal?: AbortSignal;
}

export type IdleCompactionReadinessVerdict =
	| {
			decision: "allow";
			detail: string;
	  }
	| {
			decision: "skip";
			reason: IdleContextCompactionSkipReason;
			detail: string;
	  };

export interface IdleCompactionReadinessJudge {
	judge(input: IdleCompactionReadinessJudgeInput): Promise<IdleCompactionReadinessVerdict>;
}

const DETERMINISTIC_AWAITING_USER_REPLY_PATTERNS: readonly RegExp[] = [
	/[?？]\s*$/u,
	/(?:请确认|请拍板|请选择|请回复|请告知|等你确认|等待你的确认|等待确认|是否继续|是否开始|要不要|你想选哪|你倾向哪|需要你拍板|待决问题|待你确认)/u,
	/(?:please confirm|would you like me to|should i proceed|which option|let me know (?:if|which|how|whether)|waiting for your (?:approval|confirmation|reply|input)|ready to proceed\?|approve (?:this )?plan)/iu,
];

function stripFencedCodeBlocks(text: string): string {
	return text.replace(/```[\s\S]*?```/gu, " ");
}

export function looksLikeAwaitingUserReplyDeterministically(assistantExcerpt: string): boolean {
	const cleaned = stripFencedCodeBlocks(assistantExcerpt).trim();
	if (!cleaned) return false;
	const tailWindow = cleaned.slice(-800);
	return DETERMINISTIC_AWAITING_USER_REPLY_PATTERNS.some((pattern) => pattern.test(tailWindow));
}

export function redactSensitiveTextForAuxiliaryClassifier(rawText: string): string {
	return rawText
		.replace(
			/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu,
			"[REDACTED_PRIVATE_KEY]",
		)
		.replace(
			/(?:^|\r?\n)(?:[A-Za-z0-9+/=]{16,}\r?\n){2,}-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
			"\n[REDACTED_PRIVATE_KEY]",
		)
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/giu, "$1[REDACTED_TOKEN]")
		.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu, "[REDACTED_JWT]")
		.replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxa|AKIA|AIza)[A-Za-z0-9_-]{16,}\b/gu, "[REDACTED_SECRET]")
		.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/giu, "$1[REDACTED_USER]:[REDACTED_PASS]@")
		.replace(
			/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|client[_-]?secret)["']?\s*[:=]\s*["']?)([^\s"',;}{]{6,})(["']?)/giu,
			"$1[REDACTED]$3",
		);
}

export interface CreateDefaultIdleCompactionReadinessJudgeOptions {
	classifyAssistantReplyExcerpt?: (input: {
		taskId: string;
		assistantReplyTailExcerpt: string;
		abortSignal?: AbortSignal;
	}) => Promise<
		{ status: "succeeded"; data: AwaitingUserReplyClassification } | { status: "unavailable"; detail: string }
	>;
}

async function defaultClassifyAssistantReplyExcerpt(input: {
	taskId: string;
	assistantReplyTailExcerpt: string;
	abortSignal?: AbortSignal;
}): Promise<
	{ status: "succeeded"; data: AwaitingUserReplyClassification } | { status: "unavailable"; detail: string }
> {
	const availability = await readAuxiliaryAiPurposeAvailability("notification_assessment");
	if (availability.status !== "available") {
		return {
			status: "unavailable",
			detail:
				availability.status === "unknown"
					? "Auxiliary AI routing configuration is temporarily unreadable."
					: "No auxiliary AI provider is configured for lightweight reply classification.",
		};
	}

	// 仅外发经脱敏裁剪的末条助手回复短文本（≤ 2,000 字符），不外发任务标题、全量历史或任何配额数据。
	const boundedExcerpt = redactSensitiveTextForAuxiliaryClassifier(
		input.assistantReplyTailExcerpt.slice(-IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS),
	);
	const userPrompt = JSON.stringify({
		assistantReplyTailExcerpt: boundedExcerpt,
	});

	const result = await requestTaskAssistanceJsonObject(
		{
			modelUsagePurpose: "notification_assessment",
			operationId: `idle-compaction-readiness:${input.taskId}:${Date.now()}`,
			stage: "idle_compaction_awaiting_user_reply_classification",
			systemPrompt: IDLE_COMPACTION_AWAITING_USER_REPLY_SYSTEM_PROMPT,
			renderSystemPrompt: () => IDLE_COMPACTION_AWAITING_USER_REPLY_SYSTEM_PROMPT,
			userPrompt,
			requestTimeoutMs: CLASSIFIER_REQUEST_TIMEOUT_MS,
			abortSignal: input.abortSignal,
		},
		awaitingUserReplyClassificationSchema,
		{
			purposeConfiguration: availability.configuration,
		},
	);

	if (result.status !== "completed") {
		return {
			status: "unavailable",
			detail: result.unavailableDetail ?? result.unavailableReason ?? "Auxiliary classifier call failed.",
		};
	}
	return { status: "succeeded", data: result.parsedJsonObject };
}

export function createDefaultIdleCompactionReadinessJudge(
	options: CreateDefaultIdleCompactionReadinessJudgeOptions = {},
): IdleCompactionReadinessJudge {
	const classify = options.classifyAssistantReplyExcerpt ?? defaultClassifyAssistantReplyExcerpt;

	return {
		async judge(input: IdleCompactionReadinessJudgeInput): Promise<IdleCompactionReadinessVerdict> {
			if (input.contextSnapshot.planModeStillOpen) {
				return {
					decision: "skip",
					reason: "plan_mode_still_open",
					detail: "Session transcript indicates Plan Mode is still open.",
				};
			}

			const excerpt = input.contextSnapshot.lastAssistantMessageTailExcerpt?.trim() ?? "";

			if (input.requiresStrictReadiness) {
				if (!excerpt || input.guardMode === "deterministic_only")
					return {
						decision: "skip",
						reason: "readiness_classifier_unavailable_fail_closed",
						detail: "Unverified recovery requires explicit confirmation from the lightweight classifier.",
					};
				if (looksLikeAwaitingUserReplyDeterministically(excerpt))
					return {
						decision: "skip",
						reason: "awaiting_user_reply",
						detail: "Strict guard detected a pending user decision.",
					};
			}
			if (input.guardMode === "deterministic_only") {
				if (excerpt.length > 0 && looksLikeAwaitingUserReplyDeterministically(excerpt)) {
					return {
						decision: "skip",
						reason: "awaiting_user_reply",
						detail: "Latest assistant reply tail matches deterministic awaiting-user-reply heuristic.",
					};
				}
				return {
					decision: "allow",
					detail: "Passed deterministic readiness guards.",
				};
			}

			// deterministic_and_lightweight_classifier（默认，严格 fail-closed）
			if (!excerpt) {
				return {
					decision: "skip",
					reason: "readiness_classifier_unavailable_fail_closed",
					detail: "Latest assistant reply excerpt unavailable; fail-closed.",
				};
			}

			try {
				const redactedExcerpt = redactSensitiveTextForAuxiliaryClassifier(
					excerpt.slice(-IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS),
				);
				const classificationResult = await classify({
					taskId: input.taskId,
					assistantReplyTailExcerpt: redactedExcerpt,
					abortSignal: input.abortSignal,
				});
				if (classificationResult.status !== "succeeded") {
					return {
						decision: "skip",
						reason: "readiness_classifier_unavailable_fail_closed",
						detail: classificationResult.detail,
					};
				}
				if (classificationResult.data.classification === "awaiting_user_reply") {
					return {
						decision: "skip",
						reason: "awaiting_user_reply",
						detail: classificationResult.data.reason,
					};
				}
				if (classificationResult.data.classification !== "safe_idle_milestone") {
					return {
						decision: "skip",
						reason: "readiness_classifier_unavailable_fail_closed",
						detail: `Classifier returned uncertain: ${classificationResult.data.reason}`,
					};
				}
				return {
					decision: "allow",
					detail: classificationResult.data.reason,
				};
			} catch (error) {
				return {
					decision: "skip",
					reason: "readiness_classifier_unavailable_fail_closed",
					detail: error instanceof Error ? error.message : String(error),
				};
			}
		},
	};
}
