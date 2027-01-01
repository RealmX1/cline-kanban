import { loadTaskConversationHistoryPage } from "../agent-session-history/task-conversation-history-page";
import { classifyConversationTurnBoundaryMessage } from "../conversation-tree/conversation-turn-projection";
import type { RuntimeBoardCard, RuntimeTaskChatMessage, RuntimeTaskSessionSummary } from "../core/api-contract";
import { humanMessageContent } from "../core/managed-task-prompt-delivery";
import { isAgentAwaitingModalUserDecision, resolveSessionFacets } from "../core/session-activity";
import type { TaskSessionIntentMaterial } from "../core/task-indexing-support-contract";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";

function formatStructuredDecisionQuestionText(
	decision: NonNullable<NonNullable<RuntimeTaskChatMessage["meta"]>["structuredDecisionDisplay"]>,
): string {
	return decision.questions
		.map((q) => {
			const header = q.header ? `[${q.header}] ` : "";
			const options = q.options.length > 0 ? `\n选项：${q.options.map((opt) => opt.label).join(" / ")}` : "";
			return `${header}${q.questionText}${options}`;
		})
		.join("\n\n");
}

function formatStructuredDecisionAnswerText(
	decision: NonNullable<NonNullable<RuntimeTaskChatMessage["meta"]>["structuredDecisionDisplay"]>,
): string {
	const parts: string[] = [];
	for (const q of decision.questions) {
		const segments: string[] = [];
		if (q.selectedOptionLabels.length > 0) {
			segments.push(`选择：${q.selectedOptionLabels.join("、")}`);
		}
		if (q.freeTextNote) {
			segments.push(`user_note: ${q.freeTextNote}`);
		}
		if (segments.length === 0 && q.rawAnswerText) {
			segments.push(q.rawAnswerText);
		}
		if (segments.length > 0) {
			parts.push(
				decision.questions.length > 1 ? `${q.questionText} -> ${segments.join("；")}` : segments.join("；"),
			);
		}
	}
	if (decision.followupPromptExcerpt) {
		parts.push(`补充：${decision.followupPromptExcerpt}`);
	}
	return parts.join("\n");
}

function normalizeQuestionToolName(toolName: string | null | undefined): string {
	return (toolName?.split(".").at(-1) ?? "")
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
}

function isSupportedQuestionToolName(toolName: string | null | undefined): boolean {
	const normalized = normalizeQuestionToolName(toolName);
	return (
		normalized === "askuserquestion" ||
		normalized === "requestuserinput" ||
		normalized === "requestuserinputasync" ||
		normalized === "askquestion"
	);
}

export function projectTaskSessionIntentMessages(
	messages: readonly RuntimeTaskChatMessage[],
	finalTurnIsInProgress = false,
): TaskSessionIntentMaterial["messages"] {
	const intentMessages: TaskSessionIntentMaterial["messages"] = [];
	const questionCallIds = new Set<string>();
	const absorbedDecisionCallIds = new Set<string>();
	const nonDecisionToolCallIds = new Set<string>();
	let pendingAntigravityRawQuestionId: string | null = null;
	let pendingAntigravityAbsorbedAnswer = false;
	let turnUserMessageId: string | null = null;
	let finalResponse: RuntimeTaskChatMessage | undefined;
	const appendFinalResponse = (isInProgress = false) => {
		if (
			finalResponse &&
			turnUserMessageId &&
			(!isInProgress || ["final", "final_answer"].includes(finalResponse.meta?.nativeMessagePhase ?? ""))
		)
			intentMessages.push({
				kind: "agent_turn_final_response",
				sourceMessageId: finalResponse.id,
				turnUserMessageId,
				text: finalResponse.content,
			});
		finalResponse = undefined;
	};
	for (const message of messages) {
		const structuredDecision = message.meta?.structuredDecisionDisplay;
		if (structuredDecision) {
			if (
				structuredDecision.pairingRole === "answer_only" &&
				structuredDecision.toolCallId &&
				nonDecisionToolCallIds.has(structuredDecision.toolCallId)
			) {
				continue;
			}
			const callKey = structuredDecision.toolCallId || message.id;
			if (structuredDecision.pairingRole !== "answer_only") {
				const questionText = formatStructuredDecisionQuestionText(structuredDecision) || message.content;
				if (questionText.trim()) {
					intentMessages.push({
						kind: "user_question",
						sourceMessageId: message.id,
						turnUserMessageId,
						questionToolCallId: callKey,
						text: questionText,
					});
				}
			}
			const isFailedOrRejectedDecision =
				structuredDecision.resolutionState === "abandoned_without_recorded_tool_result" ||
				structuredDecision.resolutionState === "user_rejected_without_answering";
			const answerText = isFailedOrRejectedDecision ? "" : formatStructuredDecisionAnswerText(structuredDecision);
			if (answerText.trim()) {
				intentMessages.push({
					kind: "user_question_answer",
					sourceMessageId: message.id,
					turnUserMessageId,
					questionToolCallId: callKey,
					text: answerText,
				});
				if (structuredDecision.toolCallId) {
					absorbedDecisionCallIds.add(structuredDecision.toolCallId);
				}
				if (structuredDecision.decisionToolName === "ask_question") {
					pendingAntigravityAbsorbedAnswer = true;
				}
			} else if (isFailedOrRejectedDecision) {
				if (structuredDecision.followupPromptExcerpt?.trim()) {
					intentMessages.push({
						kind: "user_prompt",
						sourceMessageId: message.id,
						turnUserMessageId,
						text: structuredDecision.followupPromptExcerpt.trim(),
					});
				}
				if (structuredDecision.toolCallId) {
					absorbedDecisionCallIds.add(structuredDecision.toolCallId);
				}
				if (structuredDecision.decisionToolName === "ask_question") {
					pendingAntigravityAbsorbedAnswer = true;
				}
			} else if (structuredDecision.pairingRole === "call_only") {
				if (structuredDecision.toolCallId) {
					questionCallIds.add(structuredDecision.toolCallId);
				}
				if (structuredDecision.decisionToolName === "ask_question") {
					pendingAntigravityRawQuestionId = callKey;
				}
			}
			continue;
		}
		if (message.meta?.planLifecycle?.followupInstructionText) {
			appendFinalResponse();
			pendingAntigravityRawQuestionId = null;
			pendingAntigravityAbsorbedAnswer = false;
			turnUserMessageId = message.id;
			intentMessages.push({
				kind: "user_prompt",
				sourceMessageId: message.id,
				turnUserMessageId,
				text: message.meta.planLifecycle.followupInstructionText,
			});
			continue;
		}
		if (classifyConversationTurnBoundaryMessage(message)) {
			appendFinalResponse();
			pendingAntigravityRawQuestionId = null;
			pendingAntigravityAbsorbedAnswer = false;
			turnUserMessageId = message.id;
			// 机器投递也能开启回合，但不能因此纳入用户意图。
			const text = message.meta?.provenance
				? humanMessageContent(message.content, message.meta.provenance)
				: message.content;
			if (
				!text.trim() ||
				message.meta?.messageAuthorship === "agent_authored" ||
				message.meta?.messageAuthorship === "programmatic_injection" ||
				message.meta?.messageAuthorship === "system_generated"
			)
				continue;
			intentMessages.push({
				kind: "user_prompt",
				sourceMessageId: message.id,
				turnUserMessageId,
				text,
			});
		} else if (
			message.role === "assistant" &&
			message.meta?.nativeMessagePhase !== "commentary" &&
			message.meta?.assistantTier !== "mid_turn_narration"
		) {
			finalResponse = message;
		} else if (message.role === "tool") {
			const callId = message.meta?.toolCallId ?? "";
			if (callId && absorbedDecisionCallIds.has(callId) && message.meta?.toolRole === "result") {
				continue;
			}
			if (!callId && pendingAntigravityAbsorbedAnswer && message.meta?.toolRole === "result") {
				if (/^A1\s*[:：]/m.test(message.content.trim())) {
					pendingAntigravityAbsorbedAnswer = false;
					continue;
				}
			}
			if (callId) {
				if (message.meta?.toolRejection) {
					if (questionCallIds.has(callId)) {
						questionCallIds.delete(callId);
						absorbedDecisionCallIds.add(callId);
					}
					continue;
				}
				const isQuestion = !questionCallIds.has(callId) && isSupportedQuestionToolName(message.meta?.toolName);
				if (isQuestion) {
					questionCallIds.add(callId);
				} else if (message.meta?.toolRole !== "result" && !questionCallIds.has(callId)) {
					nonDecisionToolCallIds.add(callId);
				}
				if (isQuestion || questionCallIds.has(callId)) {
					if (!isQuestion && message.meta?.toolRole === "result") {
						const trimmed = message.content.trim();
						if (
							message.meta.toolCallStatus === "failed" ||
							message.meta.toolCallStatus === "error" ||
							/"(?:aborted|cancelled|canceled)"\s*:\s*true/i.test(trimmed) ||
							/the user doesn't want to proceed with this tool use/i.test(trimmed)
						) {
							questionCallIds.delete(callId);
							absorbedDecisionCallIds.add(callId);
							continue;
						}
					}
					intentMessages.push({
						kind: isQuestion ? "user_question" : "user_question_answer",
						sourceMessageId: message.id,
						turnUserMessageId,
						questionToolCallId: callId,
						text: message.content,
					});
				}
			} else if (isSupportedQuestionToolName(message.meta?.toolName) && message.meta?.toolRole !== "result") {
				pendingAntigravityRawQuestionId = message.id;
				intentMessages.push({
					kind: "user_question",
					sourceMessageId: message.id,
					turnUserMessageId,
					questionToolCallId: message.id,
					text: message.content,
				});
			} else if (pendingAntigravityRawQuestionId && message.meta?.toolRole === "result") {
				const answeredQuestionId = pendingAntigravityRawQuestionId;
				pendingAntigravityRawQuestionId = null;
				intentMessages.push({
					kind: "user_question_answer",
					sourceMessageId: message.id,
					turnUserMessageId,
					questionToolCallId: answeredQuestionId,
					text: message.content,
				});
			}
		}
	}
	appendFinalResponse(finalTurnIsInProgress);
	return intentMessages;
}

export async function readTaskSessionIntentMaterial(input: {
	nativeHistoryScope?: { workspaceId: string; workspacePath: string };
	card: RuntimeBoardCard;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	abortSignal?: AbortSignal;
}): Promise<{ sessionIntent: TaskSessionIntentMaterial; missingContextParts: string[] }> {
	const taskConversationSessionId = resolveMainTaskConversationSessionId(input.card);
	const pages: RuntimeTaskChatMessage[][] = [];
	const missingContextParts: string[] = [];
	let cursor: string | null = null;
	let scannedMessageByteCount = 0;
	// EXPERIMENT_NODE: Intent System 建模后替换此来源；内容查询另接 agentic search（脚本 grep）与 Embedding/RAG。
	for (let pageNumber = 0; pageNumber < 64; pageNumber++) {
		input.abortSignal?.throwIfAborted();
		const page = await loadTaskConversationHistoryPage({
			nativeHistoryScope: input.nativeHistoryScope,
			card: input.card,
			sessions: input.sessions,
			request: {
				workspaceTaskId: input.card.id,
				taskConversationSessionId,
				transcriptReadConsistency: "stable_snapshot",
				cursor,
			},
		});
		if (page.availability !== "available")
			missingContextParts.push(`session_intent_${page.unavailabilityReason ?? "source"}_unavailable`);
		pages.push(page.messages);
		cursor = page.nextCursor;
		if (!cursor) break;
		scannedMessageByteCount += Buffer.byteLength(JSON.stringify(page.messages));
		if (pageNumber === 63 || scannedMessageByteCount >= 16 * 1024 * 1024) {
			missingContextParts.push("session_intent_scan_bounded");
			break;
		}
	}
	const summary = input.sessions[taskConversationSessionId];
	const mainTaskConversationSessionFacets = summary ? resolveSessionFacets(summary) : null;
	const messages = projectTaskSessionIntentMessages(
		pages.reverse().flat(),
		mainTaskConversationSessionFacets
			? mainTaskConversationSessionFacets.turnOwner === "agent" ||
					isAgentAwaitingModalUserDecision(mainTaskConversationSessionFacets)
			: false,
	);
	if (!messages.length) missingContextParts.push("session_intent_messages_unavailable");
	return {
		sessionIntent: {
			taskConversationSessionId,
			nativeSessionId:
				input.sessions[taskConversationSessionId]?.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
			messages,
		},
		missingContextParts: [...new Set(missingContextParts)],
	};
}
