// 仅解析已确认的原生对话记录；时间取记录本身，绝不用文件 mtime 补造业务时间。
import { createHash } from "node:crypto";
import type {
	RuntimeAgentNativeConversationSessionIdentity,
	RuntimeLastAgentConversationPromptCacheReferenceObservation,
	RuntimeLastEffectiveAgentConversationActivityObservation,
} from "../core/api-contract";
import { readTranscriptRecord } from "./bounded-agent-transcript-reader";
import { unwrapClaudeCodePastedContentWrappers } from "./claude-code-pasted-content-wrapper-unwrapping";
import {
	extractSubmittedUserPromptFromTranscriptRecord,
	isAcceptedNativeUserInputWithOnlyAttachments,
} from "./submitted-user-prompt-transcript-record-parser";

export type NativeAgentConversationTranscriptActivityObservation =
	RuntimeLastEffectiveAgentConversationActivityObservation & {
		// 仅供接受边沿消费，不持久化进 session summary。
		submittedPromptText?: string;
		// 原生回合状态只用于判断接受事实能否重新开启 Agent 回合，不持久化。
		acceptedNativeAgentTurnIsInProgress?: boolean;
		// 原生回合中的首条输入已有真实模型响应；排队输入不能借用此前的响应。
		acceptedNativeAgentTurnHasModelResponse?: boolean;
		// 仅真实模型响应携带；通用活动和用户接受记录不携带缓存推导。
		nativeAgentResponsePromptCacheReferenceObservation?: RuntimeLastAgentConversationPromptCacheReferenceObservation;
		nativeAgentResponseAcceptedUserInputEventId?: string;
	};

// Claude Code 2.1.332 把回合进行中提交的输入记成 attachment（queued_command），不是 user 记录，且之后不再
// 补写同正文的 user 记录；Kanban 的即时投递撞上 agent 回合时，接受证据只有这一条。只认真人提交的 prompt，
// task-notification 等 harness 注入仍不算。仅用于实时接受核验：历史页与草稿用量照旧只读 user 记录。
function extractClaudeCodeQueuedHumanPromptFromTranscriptRecord(
	record: Record<string, unknown>,
): { text: string; messageId: string | null } | null {
	if (record.type !== "attachment" || record.isSidechain === true) return null;
	const attachment = readTranscriptRecord(record.attachment);
	if (
		attachment?.type !== "queued_command" ||
		attachment.commandMode !== "prompt" ||
		readTranscriptRecord(attachment.origin)?.kind !== "human" ||
		attachment.humanTurn !== true
	)
		return null;
	const prompt = attachment.prompt;
	const rawText =
		typeof prompt === "string"
			? prompt
			: Array.isArray(prompt)
				? prompt
						.map(readTranscriptRecord)
						.flatMap((block) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : []))
						.join("\n")
				: "";
	const text = unwrapClaudeCodePastedContentWrappers(rawText);
	if (!text.trim() || text.trimStart().startsWith("<task-notification>")) return null;
	return { text, messageId: typeof record.uuid === "string" ? record.uuid : null };
}

// Claude Code 的 Esc 中断（含拒绝 ExitPlanMode 等模态后中断）不发任何 hook——没有 Stop，也没有
// PostToolUseFailure——唯一的语义证据是转录里这两种固定正文的 user 记录（无 promptSource / origin）。
// 它不是用户输入，也不是有效活动；只用来把卡在 agent 回合或模态待答的会话交还给用户。
const CLAUDE_CODE_USER_INTERRUPTION_MARKER_TEXTS: ReadonlySet<string> = new Set([
	"[Request interrupted by user]",
	"[Request interrupted by user for tool use]",
]);

export function isClaudeCodeUserInterruptionMarkerRecord(record: Record<string, unknown>): boolean {
	if (
		record.type !== "user" ||
		record.isSidechain === true ||
		record.isMeta === true ||
		record.promptSource !== undefined ||
		record.origin !== undefined
	)
		return false;
	const content = readTranscriptRecord(record.message)?.content;
	if (typeof content === "string") return CLAUDE_CODE_USER_INTERRUPTION_MARKER_TEXTS.has(content);
	if (!Array.isArray(content) || content.length !== 1) return false;
	const block = readTranscriptRecord(content[0]);
	return (
		block?.type === "text" &&
		typeof block.text === "string" &&
		CLAUDE_CODE_USER_INTERRUPTION_MARKER_TEXTS.has(block.text)
	);
}

export function parseNativeAgentConversationTranscriptActivity(input: {
	identity: RuntimeAgentNativeConversationSessionIdentity;
	record: Record<string, unknown>;
	serializedRecord: string;
}): NativeAgentConversationTranscriptActivityObservation | null {
	const { identity, record } = input;
	if (record.isSidechain === true || record.synthetic === true || record.isMeta === true) return null;
	if (typeof record.sessionId === "string" && record.sessionId !== identity.nativeSessionId) return null;
	const timestamp = record.timestamp ?? record.createdAt ?? record.created_at;
	const observedAtMs =
		typeof timestamp === "number" ? timestamp : typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
	if (!Number.isFinite(observedAtMs)) return null;
	const payload = readTranscriptRecord(record.payload);
	const message = readTranscriptRecord(record.message);
	if (message?.model === "<synthetic>") return null;
	const source = identity.sourceAgentId;
	let activityKind: RuntimeLastEffectiveAgentConversationActivityObservation["activityKind"] | null = null;
	const queuedPrompt = source === "claude" ? extractClaudeCodeQueuedHumanPromptFromTranscriptRecord(record) : null;
	const prompt = queuedPrompt ?? extractSubmittedUserPromptFromTranscriptRecord(source, record);
	if (prompt || isAcceptedNativeUserInputWithOnlyAttachments(source, record)) activityKind = "accepted_user_input";
	else if (source === "claude") {
		const content = Array.isArray(message?.content) ? message.content.map(readTranscriptRecord) : [];
		if (record.type === "system" && record.subtype === "compact_boundary") activityKind = "context_compaction";
		else if (record.type === "assistant" && content.some((block) => block?.type === "tool_use"))
			activityKind = "tool_activity";
		else if (
			record.type === "assistant" &&
			content.some((block) => block?.type === "text" || block?.type === "thinking")
		)
			activityKind = "agent_output";
		else if (record.type === "user" && content.some((block) => block?.type === "tool_result"))
			activityKind = "tool_activity";
	} else if (source === "omp") {
		if (record.type === "compaction") activityKind = "context_compaction";
		else if (record.type === "message" && message?.role === "toolResult") activityKind = "tool_activity";
		else if (record.type === "message" && message?.role === "assistant") {
			const blocks = Array.isArray(message.content) ? message.content.map(readTranscriptRecord) : [];
			activityKind = blocks.some((block) => block?.type === "toolCall") ? "tool_activity" : "agent_output";
		}
	} else if (source === "codex") {
		if (record.type === "compacted" || (record.type === "event_msg" && payload?.type === "context_compacted"))
			activityKind = "context_compaction";
		else if (
			record.type === "response_item" &&
			["function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output"].includes(
				String(payload?.type),
			)
		)
			activityKind = "tool_activity";
		else if (
			(record.type === "response_item" && payload?.type === "message" && payload.role === "assistant") ||
			(record.type === "event_msg" && ["agent_message", "agent_reasoning"].includes(String(payload?.type)))
		)
			activityKind = "agent_output";
	} else if (source === "antigravity") {
		if (record.source === "SYSTEM" && record.type === "CHECKPOINT") activityKind = "context_compaction";
		else if (record.source === "MODEL" && record.type === "GENERIC") activityKind = "tool_activity";
		else if (record.source === "MODEL" && record.type === "PLANNER_RESPONSE") {
			const hasVisibleOutput =
				(typeof record.content === "string" && record.content.trim().length > 0) ||
				(typeof record.thinking === "string" && record.thinking.trim().length > 0);
			const hasToolCalls = Array.isArray(record.tool_calls) && record.tool_calls.length > 0;
			if (hasVisibleOutput) activityKind = "agent_output";
			else if (hasToolCalls) activityKind = "tool_activity";
		}
	}
	if (!activityKind) return null;
	const nativeMessageId =
		prompt?.messageId ??
		(typeof record.uuid === "string"
			? record.uuid
			: typeof record.id === "string"
				? record.id
				: typeof payload?.id === "string"
					? payload.id
					: createHash("sha256").update(input.serializedRecord).digest("hex"));
	return {
		observedAtMs,
		evidenceKind:
			activityKind === "accepted_user_input" ? "native_user_prompt_acceptance" : "persisted_agent_transcript",
		activityKind,
		eventId: `${source}:${identity.nativeSessionId}:${nativeMessageId}`,
		nativeSessionId: identity.nativeSessionId,
		...(prompt ? { submittedPromptText: prompt.text } : {}),
		// 排队输入只在 agent 回合进行中出现；回执据此结算为「排在当前回合之后送达」。
		...(queuedPrompt ? { acceptedNativeAgentTurnIsInProgress: true } : {}),
		...(record.isCompactSummary !== true &&
		message?.isCompactSummary !== true &&
		(record.type === "assistant" ||
			(record.type === "message" && message?.role === "assistant") ||
			(source === "antigravity" && record.source === "MODEL" && record.type === "PLANNER_RESPONSE")) &&
		(activityKind === "agent_output" || activityKind === "tool_activity")
			? {
					nativeAgentResponsePromptCacheReferenceObservation: {
						observedAtMs,
						evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate" as const,
					},
				}
			: {}),
	};
}
