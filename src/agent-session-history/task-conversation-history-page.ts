import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { basename } from "node:path";
import { classifyAssistantTier, truncateUtf8ByBytes } from "deterministic-session-context-core/core";
import { z } from "zod";
import {
	classifyAgentConversationToolKind,
	isPrimaryTimelineMessage,
} from "../agent-conversation/agent-conversation-timeline-grouping";
import { getAgentConversationToolCallDisplay } from "../agent-conversation/agent-conversation-tool-call-display";
import { includeCodexQuestionsOnHistoryPage } from "../agent-conversation/codex-native-question-history";
import type {
	RuntimeBoardCard,
	RuntimeTaskChatMessage,
	RuntimeTaskConversationHistoryDeltaMode,
	RuntimeTaskConversationHistoryDetailLevel,
	RuntimeTaskConversationHistoryMessageBodiesRequest,
	RuntimeTaskConversationHistoryMessageBodiesResponse,
	RuntimeTaskConversationHistoryMessageBodyItem,
	RuntimeTaskConversationHistoryPageRequest,
	RuntimeTaskConversationHistoryPageResponse,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { doesConversationSessionBelongToTask } from "../core/task-main-conversation-session-binding";
import { sessionDeliveryRevision } from "../state/session-delivery-records";
import { isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve } from "./agent-native-transcript-recorded-working-directory-attribution";
import { isCanonicalAntigravityNativeTranscriptPath } from "./antigravity-native-transcript";
import { parseTranscriptJsonRecord, readTranscriptRecord } from "./bounded-agent-transcript-reader";
import { listKnownCodexTranscriptSegmentPaths } from "./codex-native-conversation-transcript-location-for-resume";
import {
	codexTranscriptJsonlPath,
	type NativeTranscriptReadHandle,
	openCodexTranscriptReadSource,
	readCodexTranscriptSessionMetadata,
	statCodexTranscriptReadSource,
} from "./codex-transcript-read-source";
import {
	adjacentCodexAcceptance,
	type CodexUserMessageAcceptance,
	codexPromptTurnId,
	codexUserAcceptance,
	withPrecedingCodexEnvelope,
} from "./codex-user-message-acceptance";
import { parseAcceptedKimiMainUserMessage } from "./kimi-native-conversation-activity-reader";
import {
	type LegacyNativeHistoryEvidence,
	type LegacyNativeHistoryResolution,
	type LegacyNativeHistoryWorkspaceScope,
	resolveLegacyNativeHistorySource,
} from "./legacy-native-history-source";
import { nativeHistoryFileRevision } from "./legacy-native-history-source-scan";
import { extractClaudeCodeQueuedHumanPromptFromTranscriptRecord } from "./native-agent-conversation-transcript-activity";
import {
	assertNativeTranscriptFilePrefixSnapshot,
	captureNativeTranscriptFilePrefixSnapshot,
	findLastCompleteTranscriptLineEndByteOffset,
	NativeTranscriptSnapshotInvalidError,
	nativeTranscriptFilePrefixSnapshotSchema,
} from "./native-transcript-file-prefix-snapshot";
import { transcriptMetadataMatchesNativeConversationIdentity } from "./persisted-agent-transcript-last-conversation-progress-probe";
import {
	compatibilityAuthorship,
	enrichProjectedHistoryPageEntries,
	type ProjectedHistoryRawLineEntry,
} from "./session-context-core-transcript-bridge";
import {
	degradedDeliveryRevision,
	loadSessionProvenance,
	nativeOrigin,
	type SessionProvenance,
} from "./session-provenance";
import { extractSubmittedUserPromptFromTranscriptRecord } from "./submitted-user-prompt-transcript-record-parser";
import { resolveVerifiedAdditionalNativeConversationTranscriptPath } from "./verified-additional-native-conversation-transcript-location";
import {
	assertNativeTranscriptIdentity,
	codexHistoryBaseSchema,
	codexTranscriptSegmentSearchRoot,
	pruneTreeStructuredTranscriptJsonlToActiveBranch,
	readVerifiedCanonicalSessionTranscriptFromSummary,
	resolveTaskConversationHistorySummaryForCodexStorageBinding,
} from "./verified-canonical-session-transcript-reader";

export { pruneTreeStructuredTranscriptJsonlToActiveBranch, readVerifiedCanonicalSessionTranscriptFromSummary };

const HISTORY_MESSAGES_PER_PAGE = 100;
const DEFAULT_SKELETON_PRIMARY_MESSAGES_PER_PAGE = 20;
const INLINE_SECONDARY_BODY_MAX_BYTES = 256;
const LEVEL1_NARRATIVE_INLINE_MAX_BYTES = 4096;
const LEVEL1_NARRATIVE_OVERFLOW_PREVIEW_BYTES = 2048;
const MAXIMUM_SKELETON_PAGE_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAXIMUM_CONTENT_SUMMARY_CHARS = 140;
const TRANSCRIPT_READ_CHUNK_BYTES = 64 * 1024;
const MAXIMUM_TRANSCRIPT_RECORD_BYTES = 8 * 1024 * 1024;
const MAXIMUM_TRANSCRIPT_PAGE_READ_BYTES = 16 * 1024 * 1024;
// 游标失效触发旧快照重读。消息 ID 也区分投影版本，防止无游标首读按重叠消息拼回旧缓存。
function historyProjectionVersion(agentId: string): string {
	return agentId === "claude" ? "claude-v2:" : "";
}

function readHistoryBranchNode(agentId: string, record: Record<string, unknown>) {
	if (agentId === "omp" && "parentId" in record && typeof record.id === "string") {
		return { id: record.id, parentId: typeof record.parentId === "string" ? record.parentId : null };
	}
	if (agentId !== "claude" || typeof record.uuid !== "string" || !("parentUuid" in record)) return null;
	if (record.type === "system" && record.subtype === "compact_boundary" && record.parentUuid === null) {
		// 压缩会另起物理根。保留段尾指向压缩前的主链，logicalParentUuid 有时指向未落盘节点。
		const metadata = readTranscriptRecord(record.compactMetadata);
		const tail = readTranscriptRecord(metadata?.preservedSegment)?.tailUuid;
		const parentId = [tail, record.logicalParentUuid].find(
			(value): value is string => typeof value === "string" && !!value.trim() && value !== record.uuid,
		);
		return { id: record.uuid, parentId: parentId ?? null, missingCompactParent: !parentId };
	}
	return { id: record.uuid, parentId: typeof record.parentUuid === "string" ? record.parentUuid : null };
}

const snapshotFilesSchema = z
	.array(z.object({ segmentThreadId: z.string().nullable(), filePrefix: nativeTranscriptFilePrefixSnapshotSchema }))
	.min(1)
	.max(32);
const historyCursorSchema = z.object({
	beforeQuestionAt: z.number().optional(),
	internalVersion: z.literal(2).optional(),
	readOnlyNativeHistorySourceKey: z.string().optional(),
	nativeSessionId: z.string().optional(),
	codexContentSnapshotFiles: snapshotFilesSchema.optional(),
	sourceRevision: z.string(),
	beforeByteOffset: z.number().int().nonnegative(),
	branchTrackingEnabled: z.boolean(),
	expectedAncestorRecordId: z.string().nullable(),
	newerEnvelope: z.object({ kind: z.string(), fingerprint: z.string() }).nullable(),
	segmentThreadId: z.string().nullable(),
	segmentRevision: z.string().nullable(),
	stableSnapshotFiles: snapshotFilesSchema.optional(),
});
type HistoryCursor = z.infer<typeof historyCursorSchema>;
const historyHeadCursorSchema = z.object({
	questionRevision: z.string().optional(),
	internalVersion: z.literal(1),
	readOnlyNativeHistorySourceKey: z.string().optional(),
	nativeSessionId: z.string(),
	sourceRevision: z.string(),
	stableSnapshotFiles: snapshotFilesSchema,
	headEndByteOffset: z.number().int().nonnegative(),
	tailRecordId: z.string().nullable(),
	branchTrackingEnabled: z.boolean(),
	tailEnvelope: z.object({ kind: z.string(), fingerprint: z.string() }).nullable(),
});
type HistoryHeadCursor = z.infer<typeof historyHeadCursorSchema>;
const retainedMessagesCursorSchema = z.object({
	retainedMessagesRevision: z.string(),
	beforeMessageIndex: z.number().int().nonnegative(),
});
function buildUnavailableTaskConversationHistoryPage(
	notice: string,
	unavailabilityReason: RuntimeTaskConversationHistoryPageResponse["unavailabilityReason"] = "source_unavailable",
): RuntimeTaskConversationHistoryPageResponse {
	return { availability: "unavailable", messages: [], nextCursor: null, notice, unavailabilityReason };
}

function readNativeTranscriptContentText(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return value == null ? "" : JSON.stringify(value, null, 2);
	return value
		.flatMap((value) => {
			const block = readTranscriptRecord(value);
			if (!block) return [];
			if (["text", "input_text", "output_text", "summary_text", "thinking"].includes(String(block.type))) {
				return typeof (block.text ?? block.thinking) === "string" ? [String(block.text ?? block.thinking)] : [];
			}
			if (["image", "input_image", "document", "input_file"].includes(String(block.type))) {
				return ["[原始会话包含图片或文件附件]"];
			}
			return [];
		})
		.join("\n");
}

function buildTextContentSummary(text: string): string | undefined {
	const firstNonEmptyLine = text
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstNonEmptyLine) {
		return undefined;
	}
	return firstNonEmptyLine.length > MAXIMUM_CONTENT_SUMMARY_CHARS
		? `${firstNonEmptyLine.slice(0, MAXIMUM_CONTENT_SUMMARY_CHARS - 1)}…`
		: firstNonEmptyLine;
}

function countTextLines(text: string): number {
	if (!text) return 0;
	let count = 1;
	for (let index = 0; index < text.length; index += 1) {
		if (text.charCodeAt(index) === 10) count += 1;
	}
	return count;
}

function applySkeletonDetailLevel(
	message: RuntimeTaskChatMessage,
	segmentThreadId: string | null,
	byteOffset: number,
	subIndex: number,
): RuntimeTaskChatMessage {
	if (isPrimaryTimelineMessage(message, { keepSubstantiveMidTurnInLevel0: true })) {
		return message;
	}
	const byteLength = Buffer.byteLength(message.content, "utf8");
	if (message.role === "assistant" && message.meta?.assistantTier === "mid_turn_narration") {
		if (byteLength <= LEVEL1_NARRATIVE_INLINE_MAX_BYTES) {
			return message;
		}
		return {
			...message,
			content: truncateUtf8ByBytes(message.content, LEVEL1_NARRATIVE_OVERFLOW_PREVIEW_BYTES),
			meta: {
				...message.meta,
				deferredBody: {
					byteLength,
					lineCount: countTextLines(message.content),
					locator: {
						messageId: message.id,
						segmentThreadId,
						byteOffset,
						subIndex,
					},
				},
			},
		};
	}
	if (byteLength <= INLINE_SECONDARY_BODY_MAX_BYTES) {
		return message;
	}
	return {
		...message,
		content: "",
		meta: {
			...message.meta,
			deferredBody: {
				byteLength,
				lineCount: countTextLines(message.content),
				locator: {
					messageId: message.id,
					segmentThreadId,
					byteOffset,
					subIndex,
				},
			},
		},
	};
}

function isFirstClassDecisionOrPlanToolName(toolName: string | null | undefined): boolean {
	const normalized = (toolName ?? "")
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
	return (
		normalized === "askuserquestion" ||
		normalized === "requestuserinput" ||
		normalized === "requestuserinputasync" ||
		normalized === "askquestion" ||
		normalized === "exitplanmode"
	);
}

interface BackwardScanEntryWithCursorSnapshot extends ProjectedHistoryRawLineEntry {
	cursorBeforeEntry: {
		beforeByteOffset: number;
		branchTrackingEnabled: boolean;
		expectedAncestorRecordId: string | null;
		newerEnvelope: { kind: string; fingerprint: string } | null;
	};
}

function finalizeProjectedHistoryPageEntries(
	entriesChronological: readonly ProjectedHistoryRawLineEntry[],
	agentId: string,
	detailLevel: "full" | "skeleton",
	sourceFile?: string,
	provenance?: SessionProvenance,
): RuntimeTaskChatMessage[] {
	const clonedEntries: ProjectedHistoryRawLineEntry[] = entriesChronological.map((entry) => ({
		...entry,
		messages: entry.messages.map((m) => ({
			...m,
			meta: m.meta ? { ...m.meta } : undefined,
		})),
	}));
	enrichProjectedHistoryPageEntries({
		provenance,
		entries: clonedEntries,
		agentId,
		sourceFile,
	});
	const result: RuntimeTaskChatMessage[] = [];
	for (const entry of clonedEntries) {
		for (let subIndex = 0; subIndex < entry.messages.length; subIndex += 1) {
			const msg = entry.messages[subIndex];
			if (!msg) continue;
			if (provenance && !msg.meta?.provenance) {
				const origin =
					msg.role === "user"
						? provenance.resolve({
								text: msg.content,
								timestamp: msg.createdAt,
								serializedRecord: entry.rawLine,
								nativeMessageId: msg.meta?.nativeMessageIdentity?.replace(/^native-(?:id|record):/u, ""),
								codexAcceptance: entry.codexAcceptance,
								turnId: codexPromptTurnId(entry.record),
								segmentThreadId: entry.segmentThreadId,
							})
						: nativeOrigin(msg.role === "assistant" || msg.role === "reasoning" ? "agent" : "programmatic");
				msg.meta = {
					...msg.meta,
					provenance: origin,
					...(msg.role === "user" ? { messageAuthorship: compatibilityAuthorship(origin) } : {}),
				};
			}
			result.push(
				detailLevel === "skeleton"
					? applySkeletonDetailLevel(msg, entry.segmentThreadId, entry.byteOffset, subIndex)
					: msg,
			);
		}
	}
	return result;
}

function estimateMessageJsonBytes(message: RuntimeTaskChatMessage): number {
	const metaSize = message.meta ? Buffer.byteLength(JSON.stringify(message.meta), "utf8") : 0;
	return 96 + Buffer.byteLength(message.id, "utf8") + Buffer.byteLength(message.content, "utf8") + metaSize;
}

interface ProjectedMessageExtraMeta {
	toolRole?: "call" | "result" | "combined";
	toolKind?: string;
	toolCallStatus?: string;
	contentSummary?: string;
}

function projectNativeHistoryRecord(
	record: Record<string, unknown>,
	agentId: string,
	conversationSessionId: string,
	byteOffset: number,
	includeQueued = false,
): RuntimeTaskChatMessage[] {
	if (record.isSidechain === true) return [];
	if (agentId === "kimi" && (record.type !== "context.append_message" || record.agentId !== "main")) return [];
	const payload = readTranscriptRecord(record.payload) ?? record;
	const rawMessage = readTranscriptRecord(payload.message) ?? payload;
	const message = agentId === "cursor" ? { ...rawMessage, role: payload.role } : rawMessage;
	const queued =
		includeQueued && agentId === "claude" ? extractClaudeCodeQueuedHumanPromptFromTranscriptRecord(record) : null;
	// Claude 的 api-request-blob 等内部记录也带有 message。只投影对话行，压缩摘要仅用于串联父链。
	if (
		agentId === "claude" &&
		!queued &&
		((record.type !== "user" && record.type !== "assistant") ||
			record.isCompactSummary === true ||
			message.isCompactSummary === true)
	)
		return [];
	const rawTimestamp = record.timestamp ?? record.created_at ?? message.timestamp;
	const timestamp = typeof rawTimestamp === "number" ? rawTimestamp : Date.parse(String(rawTimestamp ?? ""));
	const nativeMessageId = [record.uuid, message.id, payload.id].find(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	const nativeMessageIdentity = nativeMessageId
		? `native-id:${nativeMessageId}`
		: `native-record:${createHash("sha256").update(JSON.stringify(record)).digest("hex")}`;
	const nativeMessagePhase = typeof message.phase === "string" ? message.phase : undefined;
	const messages: RuntimeTaskChatMessage[] = [];
	const append = (
		role: RuntimeTaskChatMessage["role"],
		content: string,
		toolName?: string,
		toolCallId?: string,
		extraMeta?: ProjectedMessageExtraMeta,
	) => {
		if (!content.trim()) return;
		const previousMessage = messages.at(-1);
		if (role === "assistant" && previousMessage?.role === "assistant") {
			previousMessage.content += `\n${content}`;
			return;
		}
		const contentSummary =
			extraMeta?.contentSummary ??
			(role === "reasoning" || role === "system" || role === "tool" ? buildTextContentSummary(content) : undefined);
		const clampedSummary =
			contentSummary && contentSummary.length > MAXIMUM_CONTENT_SUMMARY_CHARS
				? `${contentSummary.slice(0, MAXIMUM_CONTENT_SUMMARY_CHARS - 1)}…`
				: contentSummary;
		messages.push({
			id: `${historyProjectionVersion(agentId)}${conversationSessionId}:${byteOffset}:${messages.length}`,
			role,
			content,
			createdAt: Number.isFinite(timestamp) ? timestamp : 0,
			meta: {
				toolName,
				toolCallId,
				...(extraMeta?.toolRole ? { toolRole: extraMeta.toolRole } : {}),
				...(extraMeta?.toolKind ? { toolKind: extraMeta.toolKind } : {}),
				...(extraMeta?.toolCallStatus ? { toolCallStatus: extraMeta.toolCallStatus } : {}),
				...(clampedSummary ? { contentSummary: clampedSummary } : {}),
				...(role === "assistant" || role === "user" ? { nativeMessageIdentity, nativeMessagePhase } : {}),
			},
		});
	};
	if (queued) {
		append("user", queued.text);
		return messages;
	}
	if (agentId === "antigravity") {
		if (record.source === "USER_EXPLICIT" && record.type === "USER_INPUT") {
			const prompt = extractSubmittedUserPromptFromTranscriptRecord("antigravity", record);
			if (prompt) append("user", prompt.text);
			return messages;
		}
		if (record.source === "MODEL" && record.type === "PLANNER_RESPONSE") {
			if (typeof record.thinking === "string" && record.thinking.trim()) append("reasoning", record.thinking);
			if (typeof record.content === "string" && record.content.trim()) append("assistant", record.content);
			if (Array.isArray(record.tool_calls)) {
				for (const rawCall of record.tool_calls) {
					const call = readTranscriptRecord(rawCall);
					if (!call) continue;
					const toolName = typeof call.name === "string" && call.name.trim() ? call.name : "工具调用";
					const toolCallId = typeof call.id === "string" ? call.id : "";
					const rawArguments = call.args ?? call.arguments ?? call.input;
					const formattedArguments =
						typeof rawArguments === "string" ? rawArguments : JSON.stringify(rawArguments ?? {}, null, 2);
					const displaySummary =
						getAgentConversationToolCallDisplay(toolName, rawArguments).inputSummary ?? undefined;
					append("tool", formattedArguments, toolName, toolCallId, {
						toolRole: "call",
						toolKind: classifyAgentConversationToolKind(toolName),
						contentSummary: displaySummary,
					});
				}
			}
			return messages;
		}
		if (record.source === "MODEL" && record.type === "GENERIC") {
			const parts: string[] = [];
			if (typeof record.content === "string" && record.content.trim()) parts.push(record.content);
			const hasError = typeof record.error === "string" && record.error.trim().length > 0;
			if (hasError) parts.push(`错误: ${String(record.error)}`);
			if (parts.length > 0)
				append("tool", parts.join("\n"), "工具结果", "", {
					toolRole: "result",
					toolCallStatus: hasError ? "failed" : "completed",
				});
			return messages;
		}
		if (record.source === "SYSTEM" && (record.type === "CHECKPOINT" || record.type === "SYSTEM_MESSAGE")) {
			if (typeof record.content === "string" && record.content.trim()) append("system", record.content);
			return messages;
		}
		return messages;
	}
	const user =
		agentId === "kimi"
			? parseAcceptedKimiMainUserMessage(record, conversationSessionId)?.submittedPromptText
			: extractSubmittedUserPromptFromTranscriptRecord(
					agentId,
					agentId === "cursor" ? { ...record, message } : record,
				)?.text;
	if (user) append("user", user);
	else if (agentId === "kimi" && message.role === "user") return [];
	else if (
		agentId === "claude" &&
		message.role === "user" &&
		readNativeTranscriptContentText(message.content).trim()
	) {
		// turn 起点分类器拒绝把旧版无来源记录当成人类输入证据；历史阅读仍保留这些正文。
		append("system", readNativeTranscriptContentText(message.content));
	} else if (
		message.role === "user" &&
		Array.isArray(message.content) &&
		message.content.some((block) => {
			const type = readTranscriptRecord(block)?.type;
			return type === "image" || type === "input_image" || type === "document";
		})
	)
		append("user", readNativeTranscriptContentText(message.content));
	if (message.role === "assistant" && !Array.isArray(message.content))
		append("assistant", readNativeTranscriptContentText(message.content));
	if (record.type === "event_msg" && payload.type === "agent_message")
		append("assistant", readNativeTranscriptContentText(payload.message));
	if (message.role === "toolResult" || message.role === "tool") {
		const toolName = String(message.toolName ?? "工具结果");
		append("tool", readNativeTranscriptContentText(message.content), toolName, String(message.toolCallId ?? ""), {
			toolRole: "result",
			toolKind: classifyAgentConversationToolKind(toolName),
			toolCallStatus: message.isError === true ? "failed" : "completed",
		});
	}
	for (const value of Array.isArray(message.content) ? message.content : [payload]) {
		const block = readTranscriptRecord(value);
		if (!block) continue;
		const type = String(block.type);
		const toolCallId = String(block.call_id ?? block.tool_use_id ?? block.id ?? "");
		if (["tool_use", "toolCall", "function_call", "custom_tool_call"].includes(type)) {
			const argumentsValue = block.input ?? block.arguments;
			const toolName = String(block.name ?? "工具调用");
			const formattedArguments =
				typeof argumentsValue === "string" ? argumentsValue : JSON.stringify(argumentsValue ?? {}, null, 2);
			const displaySummary = getAgentConversationToolCallDisplay(toolName, argumentsValue).inputSummary ?? undefined;
			append("tool", formattedArguments, toolName, toolCallId, {
				toolRole: "call",
				toolKind: classifyAgentConversationToolKind(toolName),
				contentSummary: displaySummary,
			});
		} else if (["tool_result", "function_call_output", "custom_tool_call_output"].includes(type)) {
			const structuredQuestionResult = agentId === "claude" ? readTranscriptRecord(record.toolUseResult) : null;
			const isError = block.is_error === true;
			if (!isError && typeof structuredQuestionResult?.plan === "string" && structuredQuestionResult.plan.trim()) {
				append(
					"tool",
					JSON.stringify({
						plan: structuredQuestionResult.plan,
						filePath: structuredQuestionResult.filePath ?? structuredQuestionResult.planFilePath,
					}),
					"完整计划来源",
					toolCallId,
					{
						toolRole: "result",
						toolCallStatus: "completed",
						contentSummary: "完整计划来源",
					},
				);
			}
			append(
				"tool",
				readTranscriptRecord(structuredQuestionResult?.answers)
					? JSON.stringify({
							answers: structuredQuestionResult?.answers,
							annotations: structuredQuestionResult?.annotations,
						})
					: readNativeTranscriptContentText(block.content ?? block.output),
				"工具结果",
				toolCallId,
				{
					toolRole: "result",
					toolCallStatus: isError ? "failed" : "completed",
				},
			);
		} else if (type === "reasoning" || type === "thinking") {
			append("reasoning", readNativeTranscriptContentText(block.summary ?? block.content ?? block.thinking));
		} else if (message.role === "assistant") {
			append("assistant", readNativeTranscriptContentText([block]));
		}
	}
	return messages;
}

async function* readCompleteTranscriptLinesForward(
	handle: NativeTranscriptReadHandle,
	startByteOffset: number,
	endByteOffset: number,
) {
	let offset = startByteOffset;
	let carry = Buffer.alloc(0);
	let carryStartOffset = startByteOffset;
	while (offset < endByteOffset) {
		const chunkLength = Math.min(
			endByteOffset - offset,
			handle.streamingRangeReads ? MAXIMUM_TRANSCRIPT_PAGE_READ_BYTES : TRANSCRIPT_READ_CHUNK_BYTES,
		);
		const chunk = Buffer.alloc(chunkLength);
		const { bytesRead } = await handle.read(chunk, 0, chunkLength, offset);
		if (bytesRead !== chunkLength) throw new Error("会话记录读取期间发生变化，请刷新后重试。");
		const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
		let lineStart = 0;
		for (let index = 0; index < combined.length; index += 1) {
			if (combined[index] !== 10) continue;
			const line = combined.subarray(lineStart, index);
			if (line.length > MAXIMUM_TRANSCRIPT_RECORD_BYTES) throw new Error("单条会话记录过大，无法完整展示这一页。");
			yield { text: line.toString("utf8"), startOffset: carryStartOffset + lineStart };
			lineStart = index + 1;
		}
		carry = combined.subarray(lineStart);
		carryStartOffset += lineStart;
		if (carry.length > MAXIMUM_TRANSCRIPT_RECORD_BYTES) throw new Error("单条会话记录过大，无法完整展示这一页。");
		offset += bytesRead;
	}
	if (carry.length > 0) {
		yield { text: carry.toString("utf8"), startOffset: carryStartOffset };
	}
}

async function readSingleTranscriptLineAtOffset(
	handle: NativeTranscriptReadHandle,
	byteOffset: number,
	segmentEndByteOffset: number,
): Promise<string> {
	if (byteOffset < 0 || byteOffset >= segmentEndByteOffset) {
		throw new Error("记录字节偏移超出有效范围。");
	}
	if (byteOffset > 0) {
		const previousByte = Buffer.alloc(1);
		const { bytesRead } = await handle.read(previousByte, 0, 1, byteOffset - 1);
		if (bytesRead !== 1 || previousByte[0] !== 10) {
			throw new Error("记录偏移不是有效的换行边界。");
		}
	}
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	let position = byteOffset;
	while (position < segmentEndByteOffset && totalBytes <= MAXIMUM_TRANSCRIPT_RECORD_BYTES) {
		const readLength = Math.min(TRANSCRIPT_READ_CHUNK_BYTES, segmentEndByteOffset - position);
		const chunk = Buffer.alloc(readLength);
		const { bytesRead } = await handle.read(chunk, 0, readLength, position);
		if (bytesRead !== readLength) {
			throw new Error("读取单条记录正文失败。");
		}
		const newlineIndex = chunk.indexOf(10);
		if (newlineIndex >= 0) {
			totalBytes += newlineIndex;
			if (totalBytes > MAXIMUM_TRANSCRIPT_RECORD_BYTES) {
				throw new Error("单条会话记录过大，无法读取完整正文。");
			}
			chunks.push(chunk.subarray(0, newlineIndex));
			return Buffer.concat(chunks).toString("utf8");
		}
		totalBytes += bytesRead;
		if (totalBytes > MAXIMUM_TRANSCRIPT_RECORD_BYTES) {
			throw new Error("单条会话记录过大，无法读取完整正文。");
		}
		chunks.push(chunk);
		position += bytesRead;
	}
	return Buffer.concat(chunks).toString("utf8");
}

// 当读取句柄为流式重解压源（例如超大未落盘的 Codex `.jsonl.zst`）时，单次流扫描提取同一分段内全部定位行，
// 避免逐条 random seek 触发 2*N 次完整流重解压。
export async function readMultipleTranscriptLinesAtOffsetsViaStreamScan(
	handle: NativeTranscriptReadHandle,
	sortedUniqueByteOffsets: readonly number[],
	segmentEndByteOffset: number,
): Promise<Map<number, { text?: string; error?: string }>> {
	const results = new Map<number, { text?: string; error?: string }>();
	const validOffsets: number[] = [];
	for (const offset of sortedUniqueByteOffsets) {
		if (offset < 0 || offset >= segmentEndByteOffset) {
			results.set(offset, { error: "记录字节偏移超出有效范围。" });
		} else {
			validOffsets.push(offset);
		}
	}
	if (validOffsets.length === 0 || !handle.scanPrefix) {
		return results;
	}

	let streamPos = 0;
	let prevByte: number | null = null;
	let nextTargetIdx = 0;
	let activeTargetOffset: number | null = null;
	let activeChunks: Buffer[] = [];
	let activeLength = 0;
	let activeOversized = false;

	await handle.scanPrefix(segmentEndByteOffset, (chunk) => {
		if (chunk.length === 0) return;
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		let cursorInChunk = 0;

		while (cursorInChunk < buf.length) {
			if (activeTargetOffset !== null) {
				const nlIdx = buf.indexOf(10, cursorInChunk);
				if (nlIdx >= 0) {
					const sliceLen = nlIdx - cursorInChunk;
					if (!activeOversized) {
						if (activeLength + sliceLen > MAXIMUM_TRANSCRIPT_RECORD_BYTES) {
							results.set(activeTargetOffset, { error: "单条会话记录过大，无法读取完整正文。" });
						} else {
							if (sliceLen > 0) {
								activeChunks.push(Buffer.from(buf.subarray(cursorInChunk, nlIdx)));
							}
							results.set(activeTargetOffset, { text: Buffer.concat(activeChunks).toString("utf8") });
						}
					}
					activeTargetOffset = null;
					activeChunks = [];
					activeLength = 0;
					activeOversized = false;
					cursorInChunk = nlIdx + 1;
				} else {
					const sliceLen = buf.length - cursorInChunk;
					if (!activeOversized) {
						if (activeLength + sliceLen > MAXIMUM_TRANSCRIPT_RECORD_BYTES) {
							activeOversized = true;
							activeChunks = [];
							results.set(activeTargetOffset, { error: "单条会话记录过大，无法读取完整正文。" });
						} else {
							activeChunks.push(Buffer.from(buf.subarray(cursorInChunk)));
							activeLength += sliceLen;
						}
					}
					cursorInChunk = buf.length;
				}
			} else {
				while (nextTargetIdx < validOffsets.length) {
					const candidate = validOffsets[nextTargetIdx];
					if (candidate === undefined || candidate >= streamPos + cursorInChunk) break;
					results.set(candidate, { error: "记录偏移不是有效的换行边界。" });
					nextTargetIdx += 1;
				}
				if (nextTargetIdx >= validOffsets.length) return false;
				const targetOffset = validOffsets[nextTargetIdx];
				if (targetOffset === undefined || targetOffset >= streamPos + buf.length) break;

				const relIdx = targetOffset - streamPos;
				if (targetOffset > 0) {
					const byteBefore = relIdx > 0 ? buf[relIdx - 1] : prevByte;
					if (byteBefore !== 10) {
						results.set(targetOffset, { error: "记录偏移不是有效的换行边界。" });
						nextTargetIdx += 1;
						cursorInChunk = relIdx;
						continue;
					}
				}
				activeTargetOffset = targetOffset;
				activeChunks = [];
				activeLength = 0;
				activeOversized = false;
				nextTargetIdx += 1;
				cursorInChunk = relIdx;
			}
		}

		prevByte = buf[buf.length - 1] ?? prevByte;
		streamPos += buf.length;
		if (activeTargetOffset === null && nextTargetIdx >= validOffsets.length) {
			return false;
		}
	});

	if (activeTargetOffset !== null && !activeOversized) {
		results.set(activeTargetOffset, { text: Buffer.concat(activeChunks).toString("utf8") });
	}
	for (const offset of validOffsets) {
		if (!results.has(offset)) {
			results.set(offset, { error: "读取单条记录正文失败。" });
		}
	}
	return results;
}

// 按 LF 的字节边界倒读，U+2028/U+2029 只是 JSON 正文，不能被 readline 当成换行。
async function* readCompleteTranscriptLinesBackwards(
	handle: NativeTranscriptReadHandle,
	beforeByteOffset: number,
	firstRecordEndByteOffset = 0,
) {
	let endOffset = beforeByteOffset;
	let incompletePrefix = Buffer.alloc(0);
	let bytesReadForPage = 0;
	while (endOffset > firstRecordEndByteOffset && bytesReadForPage < MAXIMUM_TRANSCRIPT_PAGE_READ_BYTES) {
		const startOffset = Math.max(
			firstRecordEndByteOffset,
			endOffset - (handle.streamingRangeReads ? MAXIMUM_TRANSCRIPT_PAGE_READ_BYTES : TRANSCRIPT_READ_CHUNK_BYTES),
		);
		const chunk = Buffer.alloc(endOffset - startOffset);
		const { bytesRead } = await handle.read(chunk, 0, chunk.length, startOffset);
		if (bytesRead !== chunk.length) throw new Error("会话记录读取期间发生变化，请刷新后重试。");
		bytesReadForPage += bytesRead;
		const combined = Buffer.concat([chunk, incompletePrefix]);
		let lineEnd = combined.length;
		for (let index = combined.length - 1; index >= 0; index--) {
			if (combined[index] !== 10) continue;
			if (lineEnd > index + 1) {
				const line = combined.subarray(index + 1, lineEnd);
				if (line.length > MAXIMUM_TRANSCRIPT_RECORD_BYTES)
					throw new Error("单条会话记录过大，无法完整展示这一页。");
				yield { text: line.toString("utf8"), startOffset: startOffset + index + 1 };
			}
			lineEnd = index;
		}
		incompletePrefix = combined.subarray(0, lineEnd);
		if (incompletePrefix.length > MAXIMUM_TRANSCRIPT_RECORD_BYTES)
			throw new Error("单条会话记录过大，无法完整展示这一页。");
		endOffset = startOffset;
		if (startOffset === firstRecordEndByteOffset && incompletePrefix.length > 0)
			yield { text: incompletePrefix.toString("utf8"), startOffset: firstRecordEndByteOffset };
	}
	if (endOffset <= firstRecordEndByteOffset && firstRecordEndByteOffset > 0) yield { text: "", startOffset: 0 };
}

function decodeTaskConversationHistoryCursor(cursor: string | null | undefined): HistoryCursor | null {
	if (!cursor) return null;
	try {
		return historyCursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
	} catch {
		throw new Error("历史分页标记无效，请刷新后重试。");
	}
}

function encodeTaskConversationHistoryCursor(cursor: HistoryCursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeTaskConversationHistoryHeadCursor(cursor: string | null | undefined): HistoryHeadCursor | null {
	if (!cursor) return null;
	try {
		return historyHeadCursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
	} catch {
		return null;
	}
}

function encodeTaskConversationHistoryHeadCursor(cursor: HistoryHeadCursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function loadRetainedMessagesPage(
	request: RuntimeTaskConversationHistoryPageRequest,
	summary: RuntimeTaskSessionSummary,
	messages: readonly RuntimeTaskChatMessage[],
	taskIncarnationCreatedAtEpochMs: number,
): RuntimeTaskConversationHistoryPageResponse {
	const retainedMessagesRevision = createHash("sha256")
		.update(JSON.stringify([summary.taskId, messages]))
		.digest("hex");
	let beforeMessageIndex = messages.length;
	if (request.cursor) {
		const cursor = retainedMessagesCursorSchema.safeParse(
			JSON.parse(Buffer.from(request.cursor, "base64url").toString("utf8")),
		);
		if (
			!cursor.success ||
			cursor.data.retainedMessagesRevision !== retainedMessagesRevision ||
			cursor.data.beforeMessageIndex > messages.length
		)
			return buildUnavailableTaskConversationHistoryPage("运行实例保留的消息已变化，或分页标记无效，请刷新后重试。");
		beforeMessageIndex = cursor.data.beforeMessageIndex;
	}
	const firstMessageIndex = Math.max(0, beforeMessageIndex - HISTORY_MESSAGES_PER_PAGE);
	return {
		availability: "partially_available",
		messages: messages.slice(firstMessageIndex, beforeMessageIndex),
		nextCursor:
			firstMessageIndex > 0
				? Buffer.from(JSON.stringify({ retainedMessagesRevision, beforeMessageIndex: firstMessageIndex })).toString(
						"base64url",
					)
				: null,
		notice: "显示当前运行实例保留的消息，持久会话记录暂不可用。",
		taskIncarnationCreatedAtEpochMs,
	};
}

export interface LoadTaskConversationHistoryPageInput {
	request: RuntimeTaskConversationHistoryPageRequest;
	card: RuntimeBoardCard | null;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	retainedMessages?: readonly RuntimeTaskChatMessage[];
	codexQuestions?: readonly RuntimeTaskChatMessage[];
	nativeHistoryScope?: LegacyNativeHistoryWorkspaceScope;
	waitForNativeHistoryScan?: boolean;
	onNativeHistoryResolution?: (resolution: LegacyNativeHistoryResolution) => void;
	// 交接材料保存已核实的原生分段，不按目录猜选或漏掉 history_base 祖先。
	onVerifiedTranscriptSegment?: (transcriptPath: string) => void;
}

async function loadBoundOrLegacyPage(
	input: LoadTaskConversationHistoryPageInput,
): Promise<RuntimeTaskConversationHistoryPageResponse> {
	const { request, card, sessions } = input;
	const summary = sessions[request.taskConversationSessionId];
	const boundPage = await loadTaskConversationHistoryPageFromSummary(input);
	if (
		!input.nativeHistoryScope ||
		!card ||
		card.id !== request.workspaceTaskId ||
		!summary ||
		summary.taskId !== request.taskConversationSessionId ||
		!doesConversationSessionBelongToTask(summary, card.id) ||
		(summary.agentId !== "codex" && summary.agentId !== "claude") ||
		boundPage.availability !== "unavailable"
	)
		return boundPage;

	let cursor: HistoryCursor | null = null;
	if (request.cursor) {
		try {
			cursor = decodeTaskConversationHistoryCursor(request.cursor);
		} catch {
			return boundPage;
		}
		if (!cursor?.readOnlyNativeHistorySourceKey) return boundPage;
		if (boundPage.unavailabilityReason === "snapshot_invalid") return boundPage;
	} else if (request.afterSnapshotCursor) {
		const headCursor = decodeTaskConversationHistoryHeadCursor(request.afterSnapshotCursor);
		if (headCursor && !headCursor.readOnlyNativeHistorySourceKey) {
			// Bound transcript vanished after previous bound read; allow legacy fallback only if no snapshot_invalid
			if (boundPage.unavailabilityReason === "snapshot_invalid") return boundPage;
		}
		if (boundPage.unavailabilityReason === "snapshot_invalid") return boundPage;
	}
	const resolution = await resolveLegacyNativeHistorySource({
		scope: input.nativeHistoryScope,
		card,
		summary,
		sessions,
		waitForScan: input.waitForNativeHistoryScan,
	});
	input.onNativeHistoryResolution?.(resolution);
	const evidence = resolution.evidence;
	const lookup = { status: resolution.status, searchedDirectories: resolution.roots };
	if (!evidence)
		return {
			...buildUnavailableTaskConversationHistoryPage(
				resolution.notice,
				resolution.status === "scanning" || !cursor ? boundPage.unavailabilityReason : "snapshot_invalid",
			),
			nativeHistoryLookup: lookup,
		};
	const page = await loadTaskConversationHistoryPageFromSummary(input, evidence);
	return {
		...page,
		nativeHistoryLookup: lookup,
		...(page.availability === "unavailable"
			? {}
			: {
					nativeHistorySource: "verified_read_only" as const,
					notice: page.notice ? `${resolution.notice} ${page.notice}` : resolution.notice,
				}),
	};
}

export async function loadTaskConversationHistoryPage(
	input: LoadTaskConversationHistoryPageInput,
): Promise<RuntimeTaskConversationHistoryPageResponse> {
	const page = await loadBoundOrLegacyPage(input);
	const questions = input.codexQuestions;
	if (
		!questions?.length ||
		page.deltaMode === "unchanged" ||
		page.deltaMode === "incremental_append" ||
		page.unavailabilityReason === "snapshot_invalid"
	)
		return page;
	const cursor = input.request.cursor;
	let upper: number | undefined;
	if (cursor) {
		try {
			upper = decodeTaskConversationHistoryCursor(cursor)?.beforeQuestionAt;
		} catch {
			return page;
		} // 内存分页已包含原始消息，不改变其游标或补入别页的数据。
	}
	includeCodexQuestionsOnHistoryPage(page, questions, !!cursor, upper);
	return page;
}

async function loadTaskConversationHistoryPageFromSummary(
	input: LoadTaskConversationHistoryPageInput,
	readOnlyEvidence?: LegacyNativeHistoryEvidence,
): Promise<RuntimeTaskConversationHistoryPageResponse> {
	const { request, card, sessions } = input;
	const retainedMessages =
		request.transcriptReadConsistency === "stable_snapshot" ? undefined : input.retainedMessages;
	let summary = sessions[request.taskConversationSessionId];
	if (!card || card.id !== request.workspaceTaskId)
		return buildUnavailableTaskConversationHistoryPage("找不到归属于此任务的会话历史。", "identity_mismatch");
	if (!summary)
		return buildUnavailableTaskConversationHistoryPage("等待此会话的持久摘要与原生转录绑定。", "binding_pending");
	if (summary.taskId !== request.taskConversationSessionId || !doesConversationSessionBelongToTask(summary, card.id))
		return buildUnavailableTaskConversationHistoryPage("找不到归属于此任务的会话历史。", "identity_mismatch");
	if (!summary.agentId && request.transcriptReadConsistency === "stable_snapshot")
		return buildUnavailableTaskConversationHistoryPage("等待此会话的 agent 身份与原生转录绑定。", "binding_pending");
	if (request.cursor) {
		try {
			const cursor = JSON.parse(Buffer.from(request.cursor, "base64url").toString("utf8"));
			if (retainedMessagesCursorSchema.safeParse(cursor).success) {
				if (request.transcriptReadConsistency === "stable_snapshot")
					return buildUnavailableTaskConversationHistoryPage(
						"文档阅读只读取持久转录，请刷新后重试。",
						"snapshot_invalid",
					);
				return loadRetainedMessagesPage(request, summary, retainedMessages ?? [], card.createdAt);
			}
		} catch {
			return buildUnavailableTaskConversationHistoryPage("历史分页标记无效，请刷新后重试。");
		}
	}
	try {
		summary = readOnlyEvidence
			? {
					...summary,
					workspacePath: readOnlyEvidence.workingDirectoryPath,
					agentNativeConversationSessionIdentity: readOnlyEvidence.identity,
				}
			: await resolveTaskConversationHistorySummaryForCodexStorageBinding(summary);
		if (summary.agentId === "cursor" || summary.agentId === "kimi" || summary.agentId === "antigravity") {
			const recordedIdentity = summary.agentNativeConversationSessionIdentity;
			if (
				summary.agentId === "antigravity" &&
				recordedIdentity &&
				recordedIdentity.sourceAgentId === "antigravity" &&
				recordedIdentity.transcriptPath?.trim()
			) {
				const resolvedRecordedPath = await realpath(recordedIdentity.transcriptPath).catch(() => null);
				if (
					!isCanonicalAntigravityNativeTranscriptPath(
						resolvedRecordedPath ?? recordedIdentity.transcriptPath,
						recordedIdentity.nativeSessionId,
					)
				) {
					return buildUnavailableTaskConversationHistoryPage(
						"原生会话身份与记录归属不匹配。",
						"identity_mismatch",
					);
				}
			}
			const transcriptPath = await resolveVerifiedAdditionalNativeConversationTranscriptPath(summary);
			if (!transcriptPath || !summary.agentNativeConversationSessionIdentity)
				return buildUnavailableTaskConversationHistoryPage(
					"等待此原生身份及工作目录的可信导出记录。",
					"binding_pending",
				);
			summary = {
				...summary,
				agentNativeConversationSessionIdentity: {
					...summary.agentNativeConversationSessionIdentity,
					transcriptPath,
				},
			};
		}
	} catch (error) {
		return buildUnavailableTaskConversationHistoryPage(
			error instanceof Error ? error.message : "原生历史绑定暂不可核实。",
		);
	}
	const identity = summary.agentNativeConversationSessionIdentity;
	if (identity && summary.agentId && identity.sourceAgentId !== summary.agentId)
		return buildUnavailableTaskConversationHistoryPage("原生会话身份与当前 agent 不匹配。", "identity_mismatch");
	if (
		!identity?.transcriptPath ||
		identity.sourceAgentId !== summary.agentId ||
		!["claude", "codex", "omp", "cursor", "kimi", "antigravity"].includes(identity.sourceAgentId)
	) {
		if (retainedMessages?.length) {
			try {
				return loadRetainedMessagesPage(request, summary, retainedMessages, card.createdAt);
			} catch {
				return buildUnavailableTaskConversationHistoryPage("历史分页标记无效，请刷新后重试。");
			}
		}
		return buildUnavailableTaskConversationHistoryPage(
			"此会话缺少可读取的可信持久记录；任务工作台的其他信息仍然可用。",
			"binding_pending",
		);
	}
	let handle: NativeTranscriptReadHandle | null = null;
	try {
		const identity = summary.agentNativeConversationSessionIdentity;
		if (!identity?.transcriptPath) return buildUnavailableTaskConversationHistoryPage("缺少当前绑定的会话记录。");
		try {
			handle =
				identity.sourceAgentId === "codex"
					? await openCodexTranscriptReadSource(
							identity.transcriptPath,
							identity.nativeSessionId,
							"history_pagination",
						)
					: await open(identity.transcriptPath, "r");
		} catch (error) {
			if (
				!request.cursor &&
				retainedMessages?.length &&
				error instanceof Error &&
				"code" in error &&
				error.code === "ENOENT"
			)
				return loadRetainedMessagesPage(request, summary, retainedMessages, card.createdAt);
			throw error;
		}
		let metadata = await handle.stat();
		if (!metadata.isFile()) return buildUnavailableTaskConversationHistoryPage("会话记录不是可读取的文件。");
		const rootMetadata = metadata;
		const rootNativePath = handle.nativePath ?? identity.transcriptPath;
		const detailLevel: RuntimeTaskConversationHistoryDetailLevel = request.detailLevel ?? "full";
		const usePrimaryMessagePagination = detailLevel === "skeleton" || request.primaryMessageLimit !== undefined;
		const primaryMessageLimit = request.primaryMessageLimit ?? DEFAULT_SKELETON_PRIMARY_MESSAGES_PER_PAGE;
		const usesStableSnapshot =
			Boolean(readOnlyEvidence) ||
			request.transcriptReadConsistency === "stable_snapshot" ||
			detailLevel === "skeleton" ||
			Boolean(request.afterSnapshotCursor);
		const decodedCursor = decodeTaskConversationHistoryCursor(request.cursor);
		const readOnlyNativeHistorySourceKey =
			readOnlyEvidence &&
			createHash("sha256")
				.update(
					JSON.stringify([
						readOnlyEvidence.sourceInstanceId,
						readOnlyEvidence.workspaceId,
						readOnlyEvidence.taskId,
						readOnlyEvidence.taskIncarnationCreatedAtEpochMs,
						readOnlyEvidence.conversationSessionId,
						readOnlyEvidence.agentId,
						readOnlyEvidence.identity.nativeSessionId,
						readOnlyEvidence.agentId === "codex" && readOnlyEvidence.identity.transcriptPath
							? codexTranscriptJsonlPath(readOnlyEvidence.identity.transcriptPath)
							: readOnlyEvidence.identity.transcriptPath,
					]),
				)
				.digest("hex");
		if (decodedCursor && decodedCursor.readOnlyNativeHistorySourceKey !== readOnlyNativeHistorySourceKey) {
			// 持久路径的原生身份通过核验后，才可使补证来源的游标失效。
			if (!readOnlyEvidence && decodedCursor.readOnlyNativeHistorySourceKey)
				await assertNativeTranscriptIdentity(handle, summary);
			return buildUnavailableTaskConversationHistoryPage("历史读取来源已切换，请刷新后重试。", "snapshot_invalid");
		}
		if (
			readOnlyEvidence &&
			nativeHistoryFileRevision(await stat(rootNativePath)) !== readOnlyEvidence.transcriptRevision
		)
			throw new NativeTranscriptSnapshotInvalidError();
		const usesCodexLogicalCursor =
			identity.sourceAgentId === "codex" && (!decodedCursor || decodedCursor.internalVersion === 2);
		const provenance = input.nativeHistoryScope
			? await loadSessionProvenance({
					workspaceId: input.nativeHistoryScope.workspaceId,
					taskId: card.id,
					taskCreatedAt: card.createdAt,
					sessionId: summary.taskId,
					agentId: identity.sourceAgentId,
					nativeSessionId: identity.nativeSessionId,
				})
			: undefined;
		const sourceRevision = createHash("sha256")
			.update(provenance?.revision ?? "")
			.update(historyProjectionVersion(identity.sourceAgentId))
			.update(
				JSON.stringify(
					usesCodexLogicalCursor
						? [
								card.id,
								card.createdAt,
								summary.taskId,
								summary.workspacePath,
								identity.sourceAgentId,
								identity.nativeSessionId,
								codexTranscriptJsonlPath(identity.transcriptPath),
								usesStableSnapshot,
							]
						: usesStableSnapshot
							? [
									card.id,
									card.createdAt,
									summary.taskId,
									summary.workspacePath,
									identity.sourceAgentId,
									identity.nativeSessionId,
									identity.transcriptPath,
								]
							: [card.id, summary.taskId, identity, metadata.dev, metadata.ino, metadata.size, metadata.mtimeMs],
				),
			)
			.digest("hex");
		if (
			decodedCursor &&
			(decodedCursor.sourceRevision !== sourceRevision ||
				(decodedCursor.nativeSessionId !== undefined &&
					decodedCursor.nativeSessionId !== identity.nativeSessionId) ||
				Boolean(decodedCursor.stableSnapshotFiles) !== usesStableSnapshot)
		)
			return buildUnavailableTaskConversationHistoryPage(
				"会话记录已变化，请刷新后重新加载历史。",
				"snapshot_invalid",
			);
		let segmentMetadata = await assertNativeTranscriptIdentity(handle, summary);
		if (!readOnlyEvidence) input.onVerifiedTranscriptSegment?.(handle.nativePath ?? identity.transcriptPath);
		const verifiedSnapshotPaths = new Map<string | null, string>([[null, rootNativePath]]);
		const knownCodexSegmentPaths = new Map<string, string[]>();
		const findParentSegment = async (
			threadId: string,
			currentNativeSessionId: string,
			currentSegmentMetadata: Record<string, unknown> | null,
		): Promise<{ path: string; nativeSessionId: string } | null> => {
			// 分段 ID 与原生 ID 是两条轴；只允许本会话及已核实元数据明确声明的 fork 父身份。
			const nativeSessionIds = new Set([currentNativeSessionId]);
			if (typeof currentSegmentMetadata?.forked_from_id === "string" && currentSegmentMetadata.forked_from_id)
				nativeSessionIds.add(currentSegmentMetadata.forked_from_id);
			const matching: { path: string; nativeSessionId: string }[] = [];
			for (const nativeSessionId of nativeSessionIds) {
				let paths = knownCodexSegmentPaths.get(nativeSessionId);
				if (!paths) {
					paths = await listKnownCodexTranscriptSegmentPaths(
						codexTranscriptSegmentSearchRoot(rootNativePath),
						nativeSessionId,
						{ includeCompressedTranscripts: true },
					);
					knownCodexSegmentPaths.set(nativeSessionId, paths);
				}
				for (const path of paths)
					if (
						basename(codexTranscriptJsonlPath(path)).endsWith(
							threadId === nativeSessionId
								? `-${nativeSessionId}.jsonl`
								: `-${nativeSessionId}_${threadId}.jsonl`,
						)
					)
						matching.push({ path, nativeSessionId });
			}
			return matching.length === 1 ? (matching[0] ?? null) : null;
		};

		const verifyCodexAncestorSnapshots = async (
			targetSnapshotFiles: z.infer<typeof snapshotFilesSchema>,
			requireExistingEntries: boolean,
		) => {
			if (identity.sourceAgentId !== "codex") return;
			let ancestorMetadata = segmentMetadata;
			let ancestorNativeSessionId = identity.nativeSessionId;
			const ancestorPaths = new Set([identity.transcriptPath]);
			while (ancestorMetadata?.history_mode === "paginated" && ancestorPaths.size < 32) {
				const base = codexHistoryBaseSchema.safeParse(ancestorMetadata.history_base);
				if (!base.success) break;
				let snapshot = targetSnapshotFiles.find((entry) => entry.segmentThreadId === base.data.thread_id);
				if (requireExistingEntries && !snapshot) break;
				const parentSegment = await findParentSegment(
					base.data.thread_id,
					ancestorNativeSessionId,
					ancestorMetadata,
				);
				if (!parentSegment || ancestorPaths.has(parentSegment.path)) break;
				const { path: parentPath, nativeSessionId: expectedNativeSessionId } = parentSegment;
				ancestorPaths.add(parentPath);
				const ancestorHandle = await openCodexTranscriptReadSource(parentPath, undefined, "history_pagination");
				try {
					ancestorMetadata = await assertNativeTranscriptIdentity(
						ancestorHandle,
						summary,
						expectedNativeSessionId,
					);
					if (
						typeof ancestorMetadata?.cwd === "string" &&
						summary.workspacePath &&
						!isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve(summary, ancestorMetadata.cwd)
					)
						throw new Error("父历史分段的工作目录归属不符。");
					ancestorNativeSessionId = expectedNativeSessionId;
					const capturedFreshAncestorSnapshot = !snapshot;
					if (!snapshot) {
						snapshot = {
							segmentThreadId: base.data.thread_id,
							filePrefix: await captureNativeTranscriptFilePrefixSnapshot(
								ancestorHandle,
								base.data.end_byte_offset,
								true,
							),
						};
						targetSnapshotFiles.push(snapshot);
					}
					if (snapshot.filePrefix.endByteOffset !== base.data.end_byte_offset)
						throw new NativeTranscriptSnapshotInvalidError();
					if (!capturedFreshAncestorSnapshot) {
						await assertNativeTranscriptFilePrefixSnapshot(ancestorHandle, parentPath, snapshot.filePrefix, true);
					}
					verifiedSnapshotPaths.set(base.data.thread_id, parentPath);
					input.onVerifiedTranscriptSegment?.(parentPath);
				} finally {
					await ancestorHandle.close();
				}
			}
		};

		let deltaModeForPageRead: RuntimeTaskConversationHistoryDeltaMode = "full_page";
		// 问卷结算独立于 rollout 字节尾。只在问卷版本变化时回落到完整页，避免缓存漏掉刚结算的回答。
		const questionRevision = input.codexQuestions?.length
			? createHash("sha256")
					.update(JSON.stringify(input.codexQuestions.map((m) => m.meta?.userDecision)))
					.digest("hex")
			: undefined;

		// 增量推进快速路径：先核验旧快照前缀，未变则零重传，仅追加则正序只读新增字节区间；
		// 前缀被改写/截断/换源/分支切换/增量超限时，在同一次往返内回落到完整最新页并标 reset_required。
		if (!decodedCursor && request.afterSnapshotCursor) {
			const requestedHeadCursor = decodeTaskConversationHistoryHeadCursor(request.afterSnapshotCursor);
			if (
				!requestedHeadCursor ||
				requestedHeadCursor.questionRevision !== questionRevision ||
				requestedHeadCursor.readOnlyNativeHistorySourceKey !== readOnlyNativeHistorySourceKey ||
				requestedHeadCursor.sourceRevision !== sourceRevision ||
				requestedHeadCursor.nativeSessionId !== identity.nativeSessionId
			) {
				deltaModeForPageRead = "reset_required";
			} else {
				const prevRootPrefix = requestedHeadCursor.stableSnapshotFiles.find(
					(entry) => entry.segmentThreadId === null,
				)?.filePrefix;
				if (!prevRootPrefix || prevRootPrefix.endByteOffset !== requestedHeadCursor.headEndByteOffset) {
					deltaModeForPageRead = "reset_required";
				} else {
					let incrementalIdentityMismatch = false;
					try {
						await assertNativeTranscriptFilePrefixSnapshot(
							handle,
							rootNativePath,
							prevRootPrefix,
							identity.sourceAgentId === "codex",
						);
						await verifyCodexAncestorSnapshots(requestedHeadCursor.stableSnapshotFiles, true);
						for (const snapshot of requestedHeadCursor.stableSnapshotFiles) {
							if (snapshot.segmentThreadId !== null && !verifiedSnapshotPaths.has(snapshot.segmentThreadId)) {
								throw new NativeTranscriptSnapshotInvalidError();
							}
						}
						const currentEndByteOffset = await findLastCompleteTranscriptLineEndByteOffset(handle);
						if (currentEndByteOffset < requestedHeadCursor.headEndByteOffset) {
							throw new NativeTranscriptSnapshotInvalidError();
						}
						if (currentEndByteOffset === requestedHeadCursor.headEndByteOffset) {
							return {
								availability: "available",
								messages: [],
								nextCursor: null,
								notice: null,
								snapshotHeadCursor: request.afterSnapshotCursor,
								provenanceRevision: provenance?.revision,
								deltaMode: "unchanged",
								detailLevel,
								taskIncarnationCreatedAtEpochMs: card.createdAt,
							};
						}
						const appendedBytes = currentEndByteOffset - requestedHeadCursor.headEndByteOffset;
						if (appendedBytes > MAXIMUM_TRANSCRIPT_PAGE_READ_BYTES) {
							deltaModeForPageRead = "reset_required";
						} else {
							const metadataEndByteOffset =
								identity.sourceAgentId === "codex"
									? (await readCodexTranscriptSessionMetadata(handle)).endByteOffset
									: 0;
							const appendedRecords: Array<{
								startOffset: number;
								rawLine: string;
								record: Record<string, unknown>;
							}> = [];
							let deltaNotice: string | null = null;
							for await (const line of readCompleteTranscriptLinesForward(
								handle,
								Math.max(requestedHeadCursor.headEndByteOffset, metadataEndByteOffset),
								currentEndByteOffset,
							)) {
								if (!line.text.trim()) continue;
								const record = parseTranscriptJsonRecord(line.text);
								if (!record) {
									deltaNotice = "部分会话记录损坏，已展示可读取的内容。";
									continue;
								}
								if (record.isSidechain === true) continue;
								if (
									!transcriptMetadataMatchesNativeConversationIdentity(
										{ ...identity, nativeSessionId: identity.nativeSessionId },
										record,
									)
								) {
									incrementalIdentityMismatch = true;
									break;
								}
								appendedRecords.push({ startOffset: line.startOffset, rawLine: line.text, record });
							}
							if (incrementalIdentityMismatch) {
								return buildUnavailableTaskConversationHistoryPage(
									"原生会话身份与记录不匹配。",
									"identity_mismatch",
								);
							}
							const selectedFlags = appendedRecords.map(() => true);
							let nextBranchTrackingEnabled = requestedHeadCursor.branchTrackingEnabled;
							let nextTailRecordId = requestedHeadCursor.tailRecordId;
							// 上次读取可能刚好停在 Codex 输入与其接受事件之间。增量无法替换已展示的行。
							let branchResetRequired = Boolean(
								provenance &&
									identity.sourceAgentId === "codex" &&
									codexUserAcceptance(appendedRecords[0]?.record),
							);
							if (identity.sourceAgentId === "claude" || identity.sourceAgentId === "omp") {
								let localBranchTracking = false;
								let localExpectedAncestor: string | null = null;
								let localNewTailId: string | null = null;
								for (let index = appendedRecords.length - 1; index >= 0; index -= 1) {
									const entry = appendedRecords[index];
									if (!entry) continue;
									const node = readHistoryBranchNode(identity.sourceAgentId, entry.record);
									if (!node) {
										if (identity.sourceAgentId === "claude" && localBranchTracking)
											selectedFlags[index] = false;
										continue;
									}
									if (localBranchTracking && localExpectedAncestor !== node.id) {
										selectedFlags[index] = false;
										continue;
									}
									if (!localBranchTracking) {
										localNewTailId = node.id;
										localBranchTracking = true;
									}
									localExpectedAncestor = node.parentId;
									if (node.missingCompactParent) branchResetRequired = true;
								}
								if (localBranchTracking) {
									// 从无树字段的旧历史切换到 Claude 树时，重读以移除无法证明属于新根的旧消息。
									const canAppend = requestedHeadCursor.branchTrackingEnabled
										? localExpectedAncestor === requestedHeadCursor.tailRecordId
										: identity.sourceAgentId !== "claude";
									if (!canAppend) {
										branchResetRequired = true;
									} else {
										nextBranchTrackingEnabled = true;
										nextTailRecordId = localNewTailId;
									}
								}
							}
							if (branchResetRequired) {
								deltaModeForPageRead = "reset_required";
							} else {
								const deltaEntries: ProjectedHistoryRawLineEntry[] = [];
								let prevEnvelope = requestedHeadCursor.tailEnvelope;
								for (let index = 0; index < appendedRecords.length; index += 1) {
									if (!selectedFlags[index]) continue;
									const entry = appendedRecords[index];
									if (!entry) continue;
									const projected = projectNativeHistoryRecord(
										entry.record,
										identity.sourceAgentId,
										JSON.stringify([summary.taskId, null]),
										entry.startOffset,
										Boolean(provenance),
									);
									if (projected.length === 0) {
										// 一次输入已完成，不能再把后续另一条同文输入当作它的回显。
										if (identity.sourceAgentId === "codex" && codexUserAcceptance(entry.record))
											prevEnvelope = null;
										continue;
									}
									if (identity.sourceAgentId === "codex") {
										const fingerprint = createHash("sha256")
											.update(JSON.stringify(projected.map(({ role, content }) => [role, content])))
											.digest("hex");
										const kind = String(entry.record.type);
										if (
											prevEnvelope?.fingerprint === fingerprint &&
											prevEnvelope.kind !== kind &&
											["event_msg", "response_item"].includes(kind) &&
											["event_msg", "response_item"].includes(prevEnvelope.kind)
										) {
											if (index === 0 && provenance && codexUserAcceptance(appendedRecords[1]?.record))
												branchResetRequired = true;
											prevEnvelope = null;
											continue;
										}
										prevEnvelope = { kind, fingerprint };
									}
									deltaEntries.push({
										codexAcceptance:
											identity.sourceAgentId === "codex" && projected.some((m) => m.role === "user")
												? adjacentCodexAcceptance(
														entry.record,
														appendedRecords[index + 1]?.record,
														() => appendedRecords[index + 2]?.record,
													)
												: undefined,
										rawLine: entry.rawLine,
										record: entry.record,
										segmentThreadId: null,
										byteOffset: entry.startOffset,
										messages: projected,
									});
								}
								const deltaMessages = finalizeProjectedHistoryPageEntries(
									deltaEntries,
									identity.sourceAgentId,
									detailLevel,
									rootNativePath,
									provenance,
								);
								let accumulatedDeltaBytes = 0;
								for (const msg of deltaMessages) {
									accumulatedDeltaBytes += estimateMessageJsonBytes(msg);
								}
								const deltaOversized = accumulatedDeltaBytes > MAXIMUM_SKELETON_PAGE_RESPONSE_BYTES;
								if (deltaOversized || branchResetRequired) {
									deltaModeForPageRead = "reset_required";
								} else {
									const updatedRootPrefix = await captureNativeTranscriptFilePrefixSnapshot(
										handle,
										currentEndByteOffset,
										identity.sourceAgentId === "codex",
									);
									const updatedSnapshotFiles = requestedHeadCursor.stableSnapshotFiles.map((entry) =>
										entry.segmentThreadId === null
											? { segmentThreadId: null, filePrefix: updatedRootPrefix }
											: entry,
									);
									for (const snapshot of updatedSnapshotFiles) {
										const path = verifiedSnapshotPaths.get(snapshot.segmentThreadId);
										if (!path) throw new NativeTranscriptSnapshotInvalidError();
										const snapshotHandle =
											identity.sourceAgentId === "codex"
												? await openCodexTranscriptReadSource(path, undefined, "history_pagination")
												: await open(path, "r");
										try {
											await assertNativeTranscriptFilePrefixSnapshot(
												snapshotHandle,
												path,
												snapshot.filePrefix,
												identity.sourceAgentId === "codex",
											);
										} finally {
											await snapshotHandle.close();
										}
									}
									const nextHeadCursor = encodeTaskConversationHistoryHeadCursor({
										internalVersion: 1,
										questionRevision,
										readOnlyNativeHistorySourceKey,
										nativeSessionId: identity.nativeSessionId,
										sourceRevision,
										stableSnapshotFiles: updatedSnapshotFiles,
										headEndByteOffset: currentEndByteOffset,
										tailRecordId: nextTailRecordId,
										branchTrackingEnabled: nextBranchTrackingEnabled,
										tailEnvelope: prevEnvelope,
									});
									return {
										availability: deltaNotice ? "partially_available" : "available",
										messages: deltaMessages,
										nextCursor: null,
										notice: deltaNotice,
										snapshotHeadCursor: nextHeadCursor,
										provenanceRevision: provenance?.revision,
										deltaMode: "incremental_append",
										detailLevel,
										taskIncarnationCreatedAtEpochMs: card.createdAt,
									};
								}
							}
						}
					} catch {
						// 前缀被截断、改写或祖先变更，单次往返内回落到最新完整基线。
						verifiedSnapshotPaths.clear();
						verifiedSnapshotPaths.set(null, rootNativePath);
						deltaModeForPageRead = "reset_required";
					}
				}
			}
		}

		const existingSnapshotFilesFromCursor = usesStableSnapshot
			? decodedCursor?.stableSnapshotFiles
			: decodedCursor?.codexContentSnapshotFiles;
		const capturedFreshRootFilePrefix =
			(usesStableSnapshot || usesCodexLogicalCursor) && !existingSnapshotFilesFromCursor;
		const stableSnapshotFiles =
			usesStableSnapshot || usesCodexLogicalCursor
				? (existingSnapshotFilesFromCursor ?? [
						{
							segmentThreadId: null,
							filePrefix: await captureNativeTranscriptFilePrefixSnapshot(
								handle,
								undefined,
								identity.sourceAgentId === "codex",
							),
						},
					])
				: undefined;
		const rootFilePrefix = stableSnapshotFiles?.find((entry) => entry.segmentThreadId === null)?.filePrefix;
		if (usesStableSnapshot && !rootFilePrefix) throw new NativeTranscriptSnapshotInvalidError();
		if (rootFilePrefix && !capturedFreshRootFilePrefix)
			await assertNativeTranscriptFilePrefixSnapshot(
				handle,
				rootNativePath,
				rootFilePrefix,
				identity.sourceAgentId === "codex",
			);
		const cursor: HistoryCursor = decodedCursor ?? {
			internalVersion: 2,
			readOnlyNativeHistorySourceKey,
			nativeSessionId: identity.nativeSessionId,
			sourceRevision,
			beforeByteOffset: rootFilePrefix?.endByteOffset ?? metadata.size,
			branchTrackingEnabled: false,
			expectedAncestorRecordId: null,
			newerEnvelope: null,
			segmentThreadId: null,
			segmentRevision: null,
			stableSnapshotFiles: usesStableSnapshot ? stableSnapshotFiles : undefined,
			codexContentSnapshotFiles: usesCodexLogicalCursor && !usesStableSnapshot ? stableSnapshotFiles : undefined,
		};
		let selectedSegmentNativeSessionId = identity.nativeSessionId;

		// 首次打开就固定全部可核实的祖先前缀，不能等用户翻页时再采纳已改写的父段。
		if (stableSnapshotFiles && identity.sourceAgentId === "codex") {
			await verifyCodexAncestorSnapshots(stableSnapshotFiles, Boolean(decodedCursor));
		}

		let selectedSegmentThreadId: string | null = null;
		let selectedSegmentEndByteOffset = rootFilePrefix?.endByteOffset ?? metadata.size;
		const visitedSegmentPaths = new Set([identity.transcriptPath]);
		while (selectedSegmentThreadId !== cursor.segmentThreadId) {
			const base = codexHistoryBaseSchema.safeParse(segmentMetadata?.history_base);
			if (
				identity.sourceAgentId !== "codex" ||
				segmentMetadata?.history_mode !== "paginated" ||
				!base.success ||
				visitedSegmentPaths.size >= 32
			)
				return buildUnavailableTaskConversationHistoryPage("更早的会话分段链无法核实，请刷新后重试。");
			const parentSegment = await findParentSegment(
				base.data.thread_id,
				selectedSegmentNativeSessionId,
				segmentMetadata,
			);
			if (!parentSegment || visitedSegmentPaths.has(parentSegment.path))
				return buildUnavailableTaskConversationHistoryPage("更早的会话分段缺失或归属不唯一。");
			const { path: parentPath, nativeSessionId: expectedParentNativeSessionId } = parentSegment;
			visitedSegmentPaths.add(parentPath);
			await handle.close();
			handle = null;
			handle = await openCodexTranscriptReadSource(parentPath, undefined, "history_pagination");
			metadata = await handle.stat();
			segmentMetadata = await assertNativeTranscriptIdentity(handle, summary, expectedParentNativeSessionId);
			if (
				typeof segmentMetadata?.cwd === "string" &&
				summary.workspacePath &&
				!isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve(summary, segmentMetadata.cwd)
			)
				throw new Error("父历史分段的工作目录归属不符。");
			selectedSegmentNativeSessionId = expectedParentNativeSessionId;
			input.onVerifiedTranscriptSegment?.(parentPath);
			selectedSegmentThreadId = base.data.thread_id;
			selectedSegmentEndByteOffset = base.data.end_byte_offset;
			if (selectedSegmentEndByteOffset > metadata.size)
				return buildUnavailableTaskConversationHistoryPage("更早的会话分段已截断，请刷新后重试。");
			const boundary = Buffer.alloc(1);
			await handle.read(boundary, 0, 1, selectedSegmentEndByteOffset - 1);
			if (boundary[0] !== 10)
				return buildUnavailableTaskConversationHistoryPage("更早的会话分段截点不是完整记录边界。");
			if (stableSnapshotFiles) {
				const segmentSnapshot = stableSnapshotFiles.find(
					(entry) => entry.segmentThreadId === selectedSegmentThreadId,
				);
				if (!segmentSnapshot || segmentSnapshot.filePrefix.endByteOffset !== selectedSegmentEndByteOffset)
					throw new NativeTranscriptSnapshotInvalidError();
				await assertNativeTranscriptFilePrefixSnapshot(handle, parentPath, segmentSnapshot.filePrefix, true);
				verifiedSnapshotPaths.set(selectedSegmentThreadId, parentPath);
			}
		}
		if (cursor.beforeByteOffset > selectedSegmentEndByteOffset)
			return buildUnavailableTaskConversationHistoryPage("历史分页位置超过该分段的有效范围。");
		const segmentRevision = createHash("sha256")
			.update(
				JSON.stringify(
					usesCodexLogicalCursor
						? [
								identity.nativeSessionId,
								selectedSegmentThreadId,
								stableSnapshotFiles?.find((entry) => entry.segmentThreadId === selectedSegmentThreadId)
									?.filePrefix.prefixSha256,
								selectedSegmentEndByteOffset,
							]
						: [metadata.dev, metadata.ino, metadata.size, metadata.mtimeMs, selectedSegmentEndByteOffset],
				),
			)
			.digest("hex");
		if (!usesStableSnapshot && cursor.segmentRevision !== null && cursor.segmentRevision !== segmentRevision)
			return buildUnavailableTaskConversationHistoryPage("更早的会话记录已变化，请刷新后重试。");
		cursor.segmentRevision = segmentRevision;
		const newestEntriesFirst: BackwardScanEntryWithCursorSnapshot[] = [];
		let collectedRawMessageCount = 0;
		let notice: string | null = null;
		let missingCompactParent = false;
		let primaryMessageCount = 0;
		let accumulatedResponseBytes = 0;
		let backwardSeenToolInTurn = false;
		let backwardSeenTurnFinalAssistant = false;
		let backwardImmediatelyFollowedByDecisionTool = false;
		const backwardFollowingToolNames: string[] = [];
		let newestTailRecordId: string | null = null;
		let newestBranchTrackingEnabled = false;
		let newestTailEnvelope: { kind: string; fingerprint: string } | null = null;
		let newestTailEnvelopeCandidateActive = !decodedCursor && selectedSegmentThreadId === null;
		let followingAcceptance: { value: CodexUserMessageAcceptance; beforeByteOffset: number } | undefined;
		let inspectPreviousEnvelopeOnly = false;
		const metadataEndByteOffset =
			identity.sourceAgentId === "codex" ? (await readCodexTranscriptSessionMetadata(handle)).endByteOffset : 0;
		for await (const line of readCompleteTranscriptLinesBackwards(
			handle,
			cursor.beforeByteOffset,
			metadataEndByteOffset,
		)) {
			// 即使最后一条用户输入刚好达到页上限，也再看一行核对双写的另一种信封。游标不向前移动。
			const newest = newestEntriesFirst.at(-1);
			const record = parseTranscriptJsonRecord(line.text);
			if (newest?.codexAcceptance && newest.byteOffset === cursor.beforeByteOffset) {
				newest.codexAcceptance = withPrecedingCodexEnvelope(newest.codexAcceptance, newest.record, record);
			}
			if (inspectPreviousEnvelopeOnly) break;
			// 体积限制或精确投影裁剪退回本行时，下一页还需重读相邻的接受事件。
			const beforeLine = cursor.beforeByteOffset;
			const prevBeforeByteOffset = followingAcceptance?.beforeByteOffset ?? beforeLine;
			const adjacentAcceptance = followingAcceptance?.value;
			followingAcceptance = undefined;
			const prevBranchTrackingEnabled = cursor.branchTrackingEnabled;
			const prevExpectedAncestorRecordId = cursor.expectedAncestorRecordId;
			const prevNewerEnvelope = cursor.newerEnvelope;
			cursor.beforeByteOffset = line.startOffset;
			if (!line.text.trim()) continue;
			if (!record) {
				notice = "部分会话记录损坏，已展示可读取的内容。";
				continue;
			}
			if (record.isSidechain === true) continue;
			if (
				!transcriptMetadataMatchesNativeConversationIdentity(
					{ ...identity, nativeSessionId: selectedSegmentNativeSessionId },
					record,
				)
			)
				return buildUnavailableTaskConversationHistoryPage("原生会话身份与记录不匹配。");
			const node = readHistoryBranchNode(identity.sourceAgentId, record);
			// 进入树分支后，无树字段的旧记录不能证明属于该分支，包括根节点之前的消息。
			if (!node && identity.sourceAgentId === "claude" && cursor.branchTrackingEnabled) continue;
			if (node) {
				if (cursor.branchTrackingEnabled && cursor.expectedAncestorRecordId !== node.id) continue;
				if (!cursor.branchTrackingEnabled && !decodedCursor && selectedSegmentThreadId === null) {
					newestBranchTrackingEnabled = true;
					newestTailRecordId = node.id;
				}
				cursor.branchTrackingEnabled = true;
				cursor.expectedAncestorRecordId = node.parentId;
				if (node.missingCompactParent) {
					missingCompactParent = true;
					cursor.beforeByteOffset = 0;
					break;
				}
			}
			const projected = projectNativeHistoryRecord(
				record,
				identity.sourceAgentId,
				JSON.stringify([summary.taskId, selectedSegmentThreadId]),
				line.startOffset,
				Boolean(provenance),
			);
			if (projected.length === 0) {
				if (identity.sourceAgentId === "codex") {
					const value = codexUserAcceptance(record);
					if (value) {
						followingAcceptance = { value, beforeByteOffset: beforeLine };
						// 文件已以接受事件闭合，哪怕本页只容得下一条输入，也不能保留待配对尾项。
						if (!newestEntriesFirst.length) newestTailEnvelopeCandidateActive = false;
						cursor.newerEnvelope = null;
					}
				}
				continue;
			}
			if (identity.sourceAgentId === "codex") {
				const fingerprint = createHash("sha256")
					.update(JSON.stringify(projected.map(({ role, content }) => [role, content])))
					.digest("hex");
				const kind = String(record.type);
				if (
					cursor.newerEnvelope?.fingerprint === fingerprint &&
					cursor.newerEnvelope.kind !== kind &&
					["event_msg", "response_item"].includes(kind) &&
					["event_msg", "response_item"].includes(cursor.newerEnvelope.kind)
				) {
					if (newestTailEnvelopeCandidateActive) {
						// 文件尾记录已在本次倒扫中被紧邻的前一条记录配对抵消，清空尾信封，避免误吞后续同文新回合。
						newestTailEnvelope = null;
						newestTailEnvelopeCandidateActive = false;
					}
					cursor.newerEnvelope = null;
					continue;
				}
				const envelope = { kind, fingerprint };
				if (newestTailEnvelopeCandidateActive) {
					if (!newestTailEnvelope) {
						newestTailEnvelope = envelope;
					} else {
						newestTailEnvelopeCandidateActive = false;
					}
				}
				cursor.newerEnvelope = envelope;
			}
			const preliminaryShaped =
				detailLevel === "skeleton"
					? projected.map((msg, subIndex) => {
							if (
								msg.role === "tool" &&
								msg.meta?.toolRole !== "result" &&
								isFirstClassDecisionOrPlanToolName(msg.meta?.toolName)
							) {
								return msg;
							}
							return applySkeletonDetailLevel(msg, selectedSegmentThreadId, line.startOffset, subIndex);
						})
					: projected;
			if (usePrimaryMessagePagination) {
				let lineEstimatedBytes = 0;
				for (const msg of preliminaryShaped) {
					lineEstimatedBytes += estimateMessageJsonBytes(msg);
				}
				// 刻意保留的前向推进不变量：每页至少吐出 1 条记录（newestEntriesFirst.length > 0 才截断），
				// 避免单条 >4 MiB 主消息导致分页游标无法推进；单记录大小仍由 MAXIMUM_TRANSCRIPT_RECORD_BYTES (8 MiB) 封顶。
				if (
					newestEntriesFirst.length > 0 &&
					accumulatedResponseBytes + lineEstimatedBytes > MAXIMUM_SKELETON_PAGE_RESPONSE_BYTES
				) {
					cursor.beforeByteOffset = prevBeforeByteOffset;
					cursor.branchTrackingEnabled = prevBranchTrackingEnabled;
					cursor.expectedAncestorRecordId = prevExpectedAncestorRecordId;
					cursor.newerEnvelope = prevNewerEnvelope;
					break;
				}
				accumulatedResponseBytes += lineEstimatedBytes;
				// 倒扫方向为新→旧，按当前回合内已见的后续工具/回复实时估算每条消息是否计入主消息配额，
				// 避免短过渡句占用 20 条主消息配额，同时将结构化问答/计划调用提前计入配额。
				for (let msgIdx = preliminaryShaped.length - 1; msgIdx >= 0; msgIdx -= 1) {
					const msg = preliminaryShaped[msgIdx];
					if (!msg) continue;
					if (msg.role === "user") {
						primaryMessageCount += 1;
						backwardSeenToolInTurn = false;
						backwardSeenTurnFinalAssistant = false;
						backwardImmediatelyFollowedByDecisionTool = false;
						backwardFollowingToolNames.length = 0;
					} else if (msg.role === "tool") {
						if (msg.meta?.toolRole !== "result" && isFirstClassDecisionOrPlanToolName(msg.meta?.toolName)) {
							primaryMessageCount += 1;
							backwardImmediatelyFollowedByDecisionTool = true;
						} else {
							backwardImmediatelyFollowedByDecisionTool = false;
						}
						backwardSeenToolInTurn = true;
						if (msg.meta?.toolName && backwardFollowingToolNames.length < 16) {
							backwardFollowingToolNames.push(msg.meta.toolName);
						}
					} else if (msg.role === "assistant") {
						const isCommentary = (msg.meta?.nativeMessagePhase ?? "").toLowerCase() === "commentary";
						if (!isCommentary) {
							if (!backwardSeenToolInTurn) {
								primaryMessageCount += 1;
								backwardSeenTurnFinalAssistant = true;
							} else if (backwardSeenTurnFinalAssistant) {
								const { tier } = classifyAssistantTier(
									{
										kind: "assistant_message",
										text: msg.content,
										timestampIso: null,
										sourceSpan: {
											startLine: 1,
											endLine: 1,
											startByteOffset: 0,
											endByteOffset: 0,
											sourceLocator: "pagination_precheck",
										},
										rawLineNumbers: [1],
										nativePhase: msg.meta?.nativeMessagePhase ?? null,
										accompaniedToolNames: [...backwardFollowingToolNames],
										precedesDecisionTool: backwardImmediatelyFollowedByDecisionTool,
									},
									false,
									true,
								);
								if (tier !== "mid_turn_narration") {
									primaryMessageCount += 1;
								}
							} else {
								primaryMessageCount += 1;
							}
						}
						backwardImmediatelyFollowedByDecisionTool = false;
					} else if (isPrimaryTimelineMessage(msg)) {
						primaryMessageCount += 1;
					}
				}
			}
			newestEntriesFirst.push({
				codexAcceptance: adjacentAcceptance,
				rawLine: line.text,
				record,
				segmentThreadId: selectedSegmentThreadId,
				byteOffset: line.startOffset,
				messages: projected,
				cursorBeforeEntry: {
					beforeByteOffset: prevBeforeByteOffset,
					branchTrackingEnabled: prevBranchTrackingEnabled,
					expectedAncestorRecordId: prevExpectedAncestorRecordId,
					newerEnvelope: prevNewerEnvelope,
				},
			});
			collectedRawMessageCount += projected.length;
			if (
				usePrimaryMessagePagination
					? primaryMessageCount >= primaryMessageLimit
					: collectedRawMessageCount >= HISTORY_MESSAGES_PER_PAGE
			) {
				if (!adjacentAcceptance) break;
				inspectPreviousEnvelopeOnly = true;
			}
		}
		const latestMetadata = await handle.stat();
		const latestRootMetadata =
			identity.sourceAgentId === "codex"
				? await statCodexTranscriptReadSource(rootNativePath, undefined, "history_pagination")
				: await stat(identity.transcriptPath);
		if (
			!usesStableSnapshot &&
			(latestMetadata.size !== metadata.size ||
				latestRootMetadata.size !== rootMetadata.size ||
				(!usesCodexLogicalCursor &&
					(latestMetadata.mtimeMs !== metadata.mtimeMs ||
						latestRootMetadata.dev !== rootMetadata.dev ||
						latestRootMetadata.ino !== rootMetadata.ino ||
						latestRootMetadata.mtimeMs !== rootMetadata.mtimeMs)) ||
				(usesCodexLogicalCursor &&
					(rootFilePrefix?.observedFileByteLength ?? rootFilePrefix?.endByteOffset) !== rootMetadata.size))
		)
			return buildUnavailableTaskConversationHistoryPage("会话记录读取期间发生变化，请刷新后重试。");
		for (const snapshot of stableSnapshotFiles ?? []) {
			const path = verifiedSnapshotPaths.get(snapshot.segmentThreadId);
			if (!path) throw new NativeTranscriptSnapshotInvalidError();
			const snapshotHandle =
				identity.sourceAgentId === "codex"
					? await openCodexTranscriptReadSource(path, undefined, "history_pagination")
					: await open(path, "r");
			try {
				await assertNativeTranscriptFilePrefixSnapshot(
					snapshotHandle,
					path,
					snapshot.filePrefix,
					identity.sourceAgentId === "codex",
				);
			} finally {
				await snapshotHandle.close();
			}
		}
		const snapshotHeadCursor =
			!decodedCursor && stableSnapshotFiles && rootFilePrefix
				? encodeTaskConversationHistoryHeadCursor({
						internalVersion: 1,
						questionRevision,
						readOnlyNativeHistorySourceKey,
						nativeSessionId: identity.nativeSessionId,
						sourceRevision,
						stableSnapshotFiles,
						headEndByteOffset: rootFilePrefix.endByteOffset,
						tailRecordId: newestTailRecordId,
						branchTrackingEnabled: newestBranchTrackingEnabled,
						tailEnvelope: newestTailEnvelope,
					})
				: undefined;
		const entriesChronological = newestEntriesFirst.reverse();
		const sourceFileForPage = verifiedSnapshotPaths.get(selectedSegmentThreadId) ?? identity.transcriptPath;
		let shapedMessages = finalizeProjectedHistoryPageEntries(
			entriesChronological,
			identity.sourceAgentId,
			detailLevel,
			sourceFileForPage,
			provenance,
		);
		// 增强后 O(N) 单次计算截断点并复核 4 MiB 响应体积上限与主消息配额（保留至少 1 条记录满足前向推进不变量），
		// 避免逐条回退引发 O(N²) 重复全页解析。
		if (usePrimaryMessagePagination && entriesChronological.length > 1) {
			const entryMessageRanges: Array<{ start: number; end: number }> = [];
			let msgCursor = 0;
			for (const entry of entriesChronological) {
				const count = entry.messages.length;
				entryMessageRanges.push({ start: msgCursor, end: msgCursor + count });
				msgCursor += count;
			}
			const totalBytes = Buffer.byteLength(JSON.stringify(shapedMessages), "utf8");
			let totalPrimary = 0;
			for (const msg of shapedMessages) {
				if (isPrimaryTimelineMessage(msg, { keepSubstantiveMidTurnInLevel0: true })) {
					totalPrimary += 1;
				}
			}
			if (totalBytes > MAXIMUM_SKELETON_PAGE_RESPONSE_BYTES || totalPrimary > primaryMessageLimit) {
				let suffixBytes = 2; // "[]"
				let suffixPrimary = 0;
				let keepFromIndex = entriesChronological.length - 1;
				for (let idx = entriesChronological.length - 1; idx >= 0; idx -= 1) {
					const range = entryMessageRanges[idx];
					if (!range) continue;
					let entryBytes = 0;
					let entryPrimary = 0;
					for (let mIdx = range.start; mIdx < range.end; mIdx += 1) {
						const m = shapedMessages[mIdx];
						if (!m) continue;
						entryBytes += Buffer.byteLength(JSON.stringify(m), "utf8") + 1;
						if (isPrimaryTimelineMessage(m, { keepSubstantiveMidTurnInLevel0: true })) {
							entryPrimary += 1;
						}
					}
					const isLastRemaining = idx === entriesChronological.length - 1;
					if (
						!isLastRemaining &&
						(suffixBytes + entryBytes > MAXIMUM_SKELETON_PAGE_RESPONSE_BYTES ||
							suffixPrimary + entryPrimary > primaryMessageLimit)
					) {
						break;
					}
					suffixBytes += entryBytes;
					suffixPrimary += entryPrimary;
					keepFromIndex = idx;
				}
				if (keepFromIndex > 0) {
					const lastDropped = entriesChronological[keepFromIndex - 1];
					if (lastDropped) {
						cursor.beforeByteOffset = lastDropped.cursorBeforeEntry.beforeByteOffset;
						cursor.branchTrackingEnabled = lastDropped.cursorBeforeEntry.branchTrackingEnabled;
						cursor.expectedAncestorRecordId = lastDropped.cursorBeforeEntry.expectedAncestorRecordId;
						cursor.newerEnvelope = lastDropped.cursorBeforeEntry.newerEnvelope;
						cursor.segmentThreadId = selectedSegmentThreadId;
						cursor.segmentRevision = segmentRevision;
					}
					shapedMessages = finalizeProjectedHistoryPageEntries(
						entriesChronological.slice(keepFromIndex),
						identity.sourceAgentId,
						detailLevel,
						sourceFileForPage,
						provenance,
					);
				}
			}
		}
		// 仅在剪枝稳定且真正触及分段头（beforeByteOffset === 0）后才计算祖先/父分段缺失提示，避免残留失实告警。
		if (cursor.beforeByteOffset === 0 && missingCompactParent)
			notice = "压缩前的会话记录不可核实，已展示可确认的内容。";
		if (cursor.beforeByteOffset === 0 && cursor.branchTrackingEnabled && cursor.expectedAncestorRecordId !== null)
			notice = "会话分支的部分祖先记录不可用，已展示可确认的内容。";
		if (
			cursor.beforeByteOffset === 0 &&
			identity.sourceAgentId === "codex" &&
			segmentMetadata?.history_mode === "paginated" &&
			segmentMetadata.history_base != null
		) {
			const base = codexHistoryBaseSchema.safeParse(segmentMetadata.history_base);
			const parentSegment =
				base.success &&
				(!stableSnapshotFiles || stableSnapshotFiles.some((entry) => entry.segmentThreadId === base.data.thread_id))
					? await findParentSegment(base.data.thread_id, selectedSegmentNativeSessionId, segmentMetadata)
					: null;
			if (base.success && parentSegment && !visitedSegmentPaths.has(parentSegment.path)) {
				cursor.segmentThreadId = base.data.thread_id;
				cursor.segmentRevision = null;
				cursor.beforeByteOffset = base.data.end_byte_offset;
			} else notice = "更早的会话分段不可用，当前展示的历史尚不完整。";
		}
		return {
			availability: notice ? "partially_available" : "available",
			messages: shapedMessages,
			nextCursor:
				cursor.beforeByteOffset > 0
					? encodeTaskConversationHistoryCursor(
							input.codexQuestions?.length
								? { ...cursor, beforeQuestionAt: shapedMessages[0]?.createdAt ?? cursor.beforeQuestionAt }
								: cursor,
						)
					: null,
			notice,
			...(snapshotHeadCursor ? { snapshotHeadCursor } : {}),
			provenanceRevision: provenance?.revision,
			deltaMode: deltaModeForPageRead,
			detailLevel,
			taskIncarnationCreatedAtEpochMs: card.createdAt,
		};
	} catch (error) {
		return buildUnavailableTaskConversationHistoryPage(
			error instanceof Error && !String(error.message).includes("ENOENT")
				? error.message
				: "会话记录不存在或已被移走。",
			error instanceof NativeTranscriptSnapshotInvalidError
				? "snapshot_invalid"
				: error instanceof Error && /身份|归属/.test(error.message)
					? "identity_mismatch"
					: "source_unavailable",
		);
	} finally {
		await handle?.close();
	}
}

export interface LoadTaskConversationHistoryMessageBodiesInput {
	request: RuntimeTaskConversationHistoryMessageBodiesRequest;
	card: RuntimeBoardCard | null;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	nativeHistoryScope?: LegacyNativeHistoryWorkspaceScope;
	waitForNativeHistoryScan?: boolean;
}

function buildUnavailableMessageBodiesResponse(
	notice: string,
	unavailabilityReason: RuntimeTaskConversationHistoryMessageBodiesResponse["unavailabilityReason"] = "source_unavailable",
): RuntimeTaskConversationHistoryMessageBodiesResponse {
	return { availability: "unavailable", bodies: [], notice, unavailabilityReason };
}

export async function loadTaskConversationHistoryMessageBodies(
	input: LoadTaskConversationHistoryMessageBodiesInput,
): Promise<RuntimeTaskConversationHistoryMessageBodiesResponse> {
	const { request, card, sessions } = input;
	const summary = sessions[request.taskConversationSessionId];
	const boundResult = await loadTaskConversationHistoryMessageBodiesFromSummary(input);
	if (
		!input.nativeHistoryScope ||
		!card ||
		card.id !== request.workspaceTaskId ||
		!summary ||
		summary.taskId !== request.taskConversationSessionId ||
		!doesConversationSessionBelongToTask(summary, card.id) ||
		(summary.agentId !== "codex" && summary.agentId !== "claude") ||
		boundResult.availability !== "unavailable"
	) {
		return boundResult;
	}
	const headCursor = decodeTaskConversationHistoryHeadCursor(request.snapshotHeadCursor);
	if (!headCursor?.readOnlyNativeHistorySourceKey) return boundResult;
	if (boundResult.unavailabilityReason === "snapshot_invalid") return boundResult;
	const resolution = await resolveLegacyNativeHistorySource({
		scope: input.nativeHistoryScope,
		card,
		summary,
		sessions,
		waitForScan: input.waitForNativeHistoryScan,
	});
	if (!resolution.evidence) {
		return buildUnavailableMessageBodiesResponse(
			resolution.notice,
			resolution.status === "scanning" ? boundResult.unavailabilityReason : "snapshot_invalid",
		);
	}
	return loadTaskConversationHistoryMessageBodiesFromSummary(input, resolution.evidence);
}

async function loadTaskConversationHistoryMessageBodiesFromSummary(
	input: LoadTaskConversationHistoryMessageBodiesInput,
	readOnlyEvidence?: LegacyNativeHistoryEvidence,
): Promise<RuntimeTaskConversationHistoryMessageBodiesResponse> {
	const { request, card, sessions } = input;
	const decodedHeadCursor = decodeTaskConversationHistoryHeadCursor(request.snapshotHeadCursor);
	if (!decodedHeadCursor) {
		return buildUnavailableMessageBodiesResponse("会话快照标记无效，请刷新到最新后重试。", "snapshot_invalid");
	}
	let summary = sessions[request.taskConversationSessionId];
	if (!card || card.id !== request.workspaceTaskId) {
		return buildUnavailableMessageBodiesResponse("找不到归属于此任务的会话历史。", "identity_mismatch");
	}
	if (!summary) {
		return buildUnavailableMessageBodiesResponse("等待此会话的持久摘要与原生转录绑定。", "binding_pending");
	}
	if (summary.taskId !== request.taskConversationSessionId || !doesConversationSessionBelongToTask(summary, card.id)) {
		return buildUnavailableMessageBodiesResponse("找不到归属于此任务的会话历史。", "identity_mismatch");
	}
	try {
		summary = readOnlyEvidence
			? {
					...summary,
					workspacePath: readOnlyEvidence.workingDirectoryPath,
					agentNativeConversationSessionIdentity: readOnlyEvidence.identity,
				}
			: await resolveTaskConversationHistorySummaryForCodexStorageBinding(summary);
		if (summary.agentId === "cursor" || summary.agentId === "kimi" || summary.agentId === "antigravity") {
			const recordedIdentity = summary.agentNativeConversationSessionIdentity;
			if (
				summary.agentId === "antigravity" &&
				recordedIdentity &&
				recordedIdentity.sourceAgentId === "antigravity" &&
				recordedIdentity.transcriptPath?.trim()
			) {
				const resolvedRecordedPath = await realpath(recordedIdentity.transcriptPath).catch(() => null);
				if (
					!isCanonicalAntigravityNativeTranscriptPath(
						resolvedRecordedPath ?? recordedIdentity.transcriptPath,
						recordedIdentity.nativeSessionId,
					)
				) {
					return buildUnavailableMessageBodiesResponse("原生会话身份与记录归属不匹配。", "identity_mismatch");
				}
			}
			const transcriptPath = await resolveVerifiedAdditionalNativeConversationTranscriptPath(summary);
			if (!transcriptPath || !summary.agentNativeConversationSessionIdentity) {
				return buildUnavailableMessageBodiesResponse("等待此原生身份及工作目录的可信导出记录。", "binding_pending");
			}
			summary = {
				...summary,
				agentNativeConversationSessionIdentity: {
					...summary.agentNativeConversationSessionIdentity,
					transcriptPath,
				},
			};
		}
	} catch (error) {
		return buildUnavailableMessageBodiesResponse(error instanceof Error ? error.message : "原生历史绑定暂不可核实。");
	}
	const identity = summary.agentNativeConversationSessionIdentity;
	if (identity && summary.agentId && identity.sourceAgentId !== summary.agentId) {
		return buildUnavailableMessageBodiesResponse("原生会话身份与当前 agent 不匹配。", "identity_mismatch");
	}
	if (
		!identity?.transcriptPath ||
		identity.sourceAgentId !== summary.agentId ||
		!["claude", "codex", "omp", "cursor", "kimi", "antigravity"].includes(identity.sourceAgentId)
	) {
		return buildUnavailableMessageBodiesResponse("此会话缺少可读取的可信持久记录。", "binding_pending");
	}

	let rootHandle: NativeTranscriptReadHandle | null = null;
	try {
		rootHandle =
			identity.sourceAgentId === "codex"
				? await openCodexTranscriptReadSource(
						identity.transcriptPath,
						identity.nativeSessionId,
						"history_pagination",
					)
				: await open(identity.transcriptPath, "r");
		const metadata = await rootHandle.stat();
		if (!metadata.isFile()) {
			return buildUnavailableMessageBodiesResponse("会话记录不是可读取的文件。");
		}
		const rootNativePath = rootHandle.nativePath ?? identity.transcriptPath;
		const readOnlyNativeHistorySourceKey =
			readOnlyEvidence &&
			createHash("sha256")
				.update(
					JSON.stringify([
						readOnlyEvidence.sourceInstanceId,
						readOnlyEvidence.workspaceId,
						readOnlyEvidence.taskId,
						readOnlyEvidence.taskIncarnationCreatedAtEpochMs,
						readOnlyEvidence.conversationSessionId,
						readOnlyEvidence.agentId,
						readOnlyEvidence.identity.nativeSessionId,
						readOnlyEvidence.agentId === "codex" && readOnlyEvidence.identity.transcriptPath
							? codexTranscriptJsonlPath(readOnlyEvidence.identity.transcriptPath)
							: readOnlyEvidence.identity.transcriptPath,
					]),
				)
				.digest("hex");
		if (decodedHeadCursor.readOnlyNativeHistorySourceKey !== readOnlyNativeHistorySourceKey) {
			// 持久路径的原生身份通过核验后，才可使补证来源的快照失效（与分页读取同口径）。
			if (!readOnlyEvidence && decodedHeadCursor.readOnlyNativeHistorySourceKey) {
				await assertNativeTranscriptIdentity(rootHandle, summary);
			}
			return buildUnavailableMessageBodiesResponse("历史读取来源已切换，请刷新后重试。", "snapshot_invalid");
		}
		if (
			readOnlyEvidence &&
			nativeHistoryFileRevision(await stat(rootNativePath)) !== readOnlyEvidence.transcriptRevision
		) {
			throw new NativeTranscriptSnapshotInvalidError();
		}
		const usesStableSnapshot = true;
		const usesCodexLogicalCursor = identity.sourceAgentId === "codex";
		const revision = input.nativeHistoryScope
			? await sessionDeliveryRevision(input.nativeHistoryScope.workspaceId, summary.taskId).catch(
					() => "unavailable",
				)
			: "";
		// 只加载原文，不重做归因。健康和降级游标都须命中当前投递修订和同一会话快照。
		const snapshotIdentity = JSON.stringify([
			card.id,
			card.createdAt,
			summary.taskId,
			summary.workspacePath,
			identity.sourceAgentId,
			identity.nativeSessionId,
			...(usesCodexLogicalCursor
				? [codexTranscriptJsonlPath(identity.transcriptPath), usesStableSnapshot]
				: [identity.transcriptPath]),
		]);
		const computeRevision = (deliveryRevision: string) =>
			createHash("sha256")
				.update(deliveryRevision)
				.update(historyProjectionVersion(identity.sourceAgentId))
				.update(snapshotIdentity)
				.digest("hex");
		if (
			(decodedHeadCursor.sourceRevision !== computeRevision(revision) &&
				(!input.nativeHistoryScope ||
					decodedHeadCursor.sourceRevision !== computeRevision(degradedDeliveryRevision(revision)))) ||
			decodedHeadCursor.nativeSessionId !== identity.nativeSessionId
		) {
			return buildUnavailableMessageBodiesResponse("会话记录已变化，请刷新后重试。", "snapshot_invalid");
		}

		const rootSnapshot = decodedHeadCursor.stableSnapshotFiles.find((entry) => entry.segmentThreadId === null);
		if (!rootSnapshot) {
			throw new NativeTranscriptSnapshotInvalidError();
		}
		await assertNativeTranscriptFilePrefixSnapshot(
			rootHandle,
			rootNativePath,
			rootSnapshot.filePrefix,
			identity.sourceAgentId === "codex",
		);
		const rootSegmentMetadata = await assertNativeTranscriptIdentity(rootHandle, summary);

		const verifiedSegments = new Map<string | null, { path: string; nativeSessionId: string; endByteOffset: number }>(
			[
				[
					null,
					{
						path: rootNativePath,
						nativeSessionId: identity.nativeSessionId,
						endByteOffset: rootSnapshot.filePrefix.endByteOffset,
					},
				],
			],
		);

		if (identity.sourceAgentId === "codex" && decodedHeadCursor.stableSnapshotFiles.length > 1) {
			const knownCodexSegmentPaths = new Map<string, string[]>();
			const findParentSegment = async (
				threadId: string,
				currentNativeSessionId: string,
				currentSegmentMetadata: Record<string, unknown> | null,
			): Promise<{ path: string; nativeSessionId: string } | null> => {
				const nativeSessionIds = new Set([currentNativeSessionId]);
				if (typeof currentSegmentMetadata?.forked_from_id === "string" && currentSegmentMetadata.forked_from_id)
					nativeSessionIds.add(currentSegmentMetadata.forked_from_id);
				const matching: { path: string; nativeSessionId: string }[] = [];
				for (const nativeSessionId of nativeSessionIds) {
					let paths = knownCodexSegmentPaths.get(nativeSessionId);
					if (!paths) {
						paths = await listKnownCodexTranscriptSegmentPaths(
							codexTranscriptSegmentSearchRoot(rootNativePath),
							nativeSessionId,
							{ includeCompressedTranscripts: true },
						);
						knownCodexSegmentPaths.set(nativeSessionId, paths);
					}
					for (const path of paths)
						if (
							basename(codexTranscriptJsonlPath(path)).endsWith(
								threadId === nativeSessionId
									? `-${nativeSessionId}.jsonl`
									: `-${nativeSessionId}_${threadId}.jsonl`,
							)
						)
							matching.push({ path, nativeSessionId });
				}
				return matching.length === 1 ? (matching[0] ?? null) : null;
			};

			let ancestorMetadata = rootSegmentMetadata;
			let ancestorNativeSessionId = identity.nativeSessionId;
			const ancestorPaths = new Set([identity.transcriptPath]);
			while (ancestorMetadata?.history_mode === "paginated" && ancestorPaths.size < 32) {
				const base = codexHistoryBaseSchema.safeParse(ancestorMetadata.history_base);
				if (!base.success) break;
				const snapshot = decodedHeadCursor.stableSnapshotFiles.find(
					(entry) => entry.segmentThreadId === base.data.thread_id,
				);
				if (!snapshot) break;
				const parentSegment = await findParentSegment(
					base.data.thread_id,
					ancestorNativeSessionId,
					ancestorMetadata,
				);
				if (!parentSegment || ancestorPaths.has(parentSegment.path)) break;
				ancestorPaths.add(parentSegment.path);
				const ancestorHandle = await openCodexTranscriptReadSource(
					parentSegment.path,
					undefined,
					"history_pagination",
				);
				try {
					ancestorMetadata = await assertNativeTranscriptIdentity(
						ancestorHandle,
						summary,
						parentSegment.nativeSessionId,
					);
					if (
						typeof ancestorMetadata?.cwd === "string" &&
						summary.workspacePath &&
						!isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve(summary, ancestorMetadata.cwd)
					)
						throw new Error("父历史分段的工作目录归属不符。");
					ancestorNativeSessionId = parentSegment.nativeSessionId;
					if (snapshot.filePrefix.endByteOffset !== base.data.end_byte_offset)
						throw new NativeTranscriptSnapshotInvalidError();
					await assertNativeTranscriptFilePrefixSnapshot(
						ancestorHandle,
						parentSegment.path,
						snapshot.filePrefix,
						true,
					);
					verifiedSegments.set(base.data.thread_id, {
						path: parentSegment.path,
						nativeSessionId: parentSegment.nativeSessionId,
						endByteOffset: snapshot.filePrefix.endByteOffset,
					});
				} finally {
					await ancestorHandle.close();
				}
			}
		}

		// 按 segmentThreadId 分组并在每段内按 byteOffset 升序顺序 seek，同偏移多 subIndex 只读解析一次。
		const groupedLocators = new Map<
			string | null,
			Array<{
				requestIndex: number;
				locator: RuntimeTaskConversationHistoryMessageBodiesRequest["locators"][number];
			}>
		>();
		for (let requestIndex = 0; requestIndex < request.locators.length; requestIndex += 1) {
			const locator = request.locators[requestIndex];
			if (!locator) continue;
			const bucket = groupedLocators.get(locator.segmentThreadId) ?? [];
			bucket.push({ requestIndex, locator });
			groupedLocators.set(locator.segmentThreadId, bucket);
		}

		const resultsByRequestIndex = new Array<RuntimeTaskConversationHistoryMessageBodyItem>(request.locators.length);
		let successCount = 0;
		let errorCount = 0;
		const recheckedSegments = new Set<string | null>();

		for (const [segmentThreadId, entries] of groupedLocators) {
			const segmentInfo = verifiedSegments.get(segmentThreadId);
			if (!segmentInfo) {
				for (const { requestIndex, locator } of entries) {
					resultsByRequestIndex[requestIndex] = {
						messageId: locator.messageId,
						content: "",
						error: "找不到对应的已核实历史分段。",
					};
					errorCount += 1;
				}
				continue;
			}
			entries.sort((a, b) => a.locator.byteOffset - b.locator.byteOffset || a.locator.subIndex - b.locator.subIndex);

			const isRootSegment = segmentThreadId === null;
			const segmentHandle = isRootSegment
				? rootHandle
				: await openCodexTranscriptReadSource(segmentInfo.path, undefined, "history_pagination");
			try {
				let streamedLinesByOffset: Map<number, { text?: string; error?: string }> | null = null;
				if (segmentHandle.streamingRangeReads && segmentHandle.scanPrefix) {
					const uniqueOffsets: number[] = [];
					for (const { locator } of entries) {
						if (uniqueOffsets.at(-1) !== locator.byteOffset) {
							uniqueOffsets.push(locator.byteOffset);
						}
					}
					streamedLinesByOffset = await readMultipleTranscriptLinesAtOffsetsViaStreamScan(
						segmentHandle,
						uniqueOffsets,
						segmentInfo.endByteOffset,
					);
				}

				let lastByteOffset = -1;
				let lastProjected: RuntimeTaskChatMessage[] | null = null;
				let lastLineError: string | null = null;

				for (const { requestIndex, locator } of entries) {
					if (locator.byteOffset !== lastByteOffset) {
						lastByteOffset = locator.byteOffset;
						lastProjected = null;
						lastLineError = null;
						try {
							let lineText: string;
							if (streamedLinesByOffset) {
								const streamed = streamedLinesByOffset.get(locator.byteOffset);
								if (!streamed || streamed.error || streamed.text === undefined) {
									lastLineError = streamed?.error ?? "读取单条记录正文失败。";
									lineText = "";
								} else {
									lineText = streamed.text;
								}
							} else {
								lineText = await readSingleTranscriptLineAtOffset(
									segmentHandle,
									locator.byteOffset,
									segmentInfo.endByteOffset,
								);
							}
							if (!lastLineError) {
								const record = parseTranscriptJsonRecord(lineText);
								if (!record) {
									lastLineError = "单条会话记录损坏，无法解析。";
								} else if (
									!transcriptMetadataMatchesNativeConversationIdentity(
										{ ...identity, nativeSessionId: segmentInfo.nativeSessionId },
										record,
									)
								) {
									lastLineError = "原生会话身份与记录不匹配。";
								} else {
									lastProjected = projectNativeHistoryRecord(
										record,
										identity.sourceAgentId,
										JSON.stringify([summary.taskId, segmentThreadId]),
										locator.byteOffset,
										Boolean(input.nativeHistoryScope),
									);
								}
							}
						} catch (error) {
							lastLineError = error instanceof Error ? error.message : "读取单条记录正文失败。";
						}
					}

					if (lastLineError || !lastProjected) {
						resultsByRequestIndex[requestIndex] = {
							messageId: locator.messageId,
							content: "",
							error: lastLineError ?? "无法解析记录正文。",
						};
						errorCount += 1;
						continue;
					}

					const targetMessage = lastProjected[locator.subIndex];
					if (!targetMessage || targetMessage.id !== locator.messageId) {
						resultsByRequestIndex[requestIndex] = {
							messageId: locator.messageId,
							content: "",
							error: "记录定位与快照内容不一致，请刷新到最新后重试。",
						};
						errorCount += 1;
						continue;
					}

					resultsByRequestIndex[requestIndex] = {
						messageId: locator.messageId,
						content: targetMessage.content,
						...(targetMessage.meta?.structuredToolCall
							? { structuredToolCall: targetMessage.meta.structuredToolCall }
							: {}),
					};
					successCount += 1;
				}

				// 读后复检已触及分段的前缀快照，消除读前核验与按偏移取正文之间的 TOCTOU 窗口。
				const segmentSnapshot = decodedHeadCursor.stableSnapshotFiles.find(
					(entry) => entry.segmentThreadId === segmentThreadId,
				);
				if (!segmentSnapshot) {
					throw new NativeTranscriptSnapshotInvalidError();
				}
				await assertNativeTranscriptFilePrefixSnapshot(
					segmentHandle,
					segmentInfo.path,
					segmentSnapshot.filePrefix,
					identity.sourceAgentId === "codex",
				);
				recheckedSegments.add(segmentThreadId);
			} finally {
				if (!isRootSegment) {
					await segmentHandle.close();
				}
			}
		}

		if (!recheckedSegments.has(null)) {
			await assertNativeTranscriptFilePrefixSnapshot(
				rootHandle,
				rootNativePath,
				rootSnapshot.filePrefix,
				identity.sourceAgentId === "codex",
			);
		}

		return {
			availability: errorCount === 0 ? "available" : successCount > 0 ? "partially_available" : "unavailable",
			bodies: resultsByRequestIndex,
			notice: errorCount > 0 ? "部分记录正文无法读取。" : null,
		};
	} catch (error) {
		return buildUnavailableMessageBodiesResponse(
			error instanceof Error && !String(error.message).includes("ENOENT")
				? error.message
				: "会话记录不存在或已被移走。",
			error instanceof NativeTranscriptSnapshotInvalidError
				? "snapshot_invalid"
				: error instanceof Error && /身份|归属/.test(error.message)
					? "identity_mismatch"
					: "source_unavailable",
		);
	} finally {
		await rootHandle?.close();
	}
}
