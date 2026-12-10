import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";
import { findByteOffsetAfterNextNewline } from "../agent-session-history/agent-conversation-model-token-usage-incremental-reader";
import { parseAntigravityTranscriptRecordTimestampMs } from "../agent-session-history/antigravity-native-transcript";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
} from "../agent-session-history/bounded-agent-transcript-reader";
import { listKnownCodexTranscriptSegmentPaths } from "../agent-session-history/codex-native-conversation-transcript-location-for-resume";
import {
	codexTranscriptJsonlPath,
	codexTranscriptMetadataMatchesPersistentMainConversation,
	openCodexTranscriptReadSource,
	readCodexTranscriptSessionMetadata,
	statCodexTranscriptReadSource,
} from "../agent-session-history/codex-transcript-read-source";
import {
	extractSubmittedUserPromptFromTranscriptRecord,
	isAcceptedNativeUserInputWithOnlyAttachments,
} from "../agent-session-history/submitted-user-prompt-transcript-record-parser";
import {
	countDailyWorkProgressCollectionCost,
	measureDailyWorkProgressAsynchronousStage,
	measureDailyWorkProgressSynchronousStage,
} from "../diagnostics/daily-work-progress-collection-cost-recorder";
import type { CodexStatisticsVerifiedHistoryReadCache } from "./codex-statistics-verified-history-read-cache";
import {
	createProgrammaticPromptReceiptTimeIndex,
	type ProgrammaticPromptReceiptTimeIndex,
} from "./programmatic-prompt-receipt-time-index";
import { readCountedTaskUserPromptStatisticsJsonLines as readAppendedCompleteJsonLines } from "./task-user-prompt-statistics-counted-json-lines-reader";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const EMPTY_PROGRAMMATIC_PROMPT_SHA256S: ReadonlySet<string> = new Set();
// EXPERIMENT_NODE: 原生提交标识可用时，用它替代正文与回执时间窗口的关联。
const PROGRAMMATIC_PROMPT_RECEIPT_MATCH_MAXIMUM_TIMESTAMP_DISTANCE_MS = 5_000;
const MAXIMUM_TRANSCRIPT_INCREMENT_BYTES = 256 * 1024;
const MAXIMUM_OVERSIZED_TRANSCRIPT_LINE_BYTES = 16 * 1024 * 1024;
const MAXIMUM_CODEX_HISTORY_SEGMENTS = 64;
const USER_PROMPT_STATISTICS_PARSER_VERSION_BY_AGENT: Readonly<Record<string, number>> = {
	kimi: 2,
	antigravity: 2,
};
const confirmedSubmissionSchema = z.object({ submissionId: z.string(), submittedAtEpochMs: z.number() });
const taskUserPromptStatisticsRecordFoldCursorSchema = z.object({
	nextByteOffset: z.number().int().nonnegative(),
	fileIdentity: z.string().nullable(),
	rejectedDescendantSession: z.boolean(),
	complete: z.boolean(),
	firstPromptAtEpochMs: z.number().nullable(),
	sourceIntegrityWarning: z.string().nullable().default(null),
	pendingCodexRepresentation: z
		.object({ kind: z.string(), textSha256: z.string(), submittedAtEpochMs: z.number() })
		.nullable(),
	parserVersion: z.number().int().nonnegative().default(0),
});
const codexHistorySegmentCursorSchema = taskUserPromptStatisticsRecordFoldCursorSchema.extend({
	readRecordCount: z.number().int().nonnegative(),
	boundedPrefixEndByteOffset: z.number().int().nonnegative().nullable(),
	boundedPrefixRecordCount: z.number().int().nonnegative().nullable(),
	fileModifiedAtMilliseconds: z.number(),
	stagedSubmissions: z.array(confirmedSubmissionSchema),
});
export const taskUserPromptStatisticsCursorSchema = taskUserPromptStatisticsRecordFoldCursorSchema.extend({
	codexHistorySegmentCursorsByTranscriptPath: z.record(z.string(), codexHistorySegmentCursorSchema).default({}),
	codexHistoryConfirmedSubmissionIds: z.array(z.string()).default([]),
});
export type TaskUserPromptStatisticsCursor = z.infer<typeof taskUserPromptStatisticsCursorSchema>;
export function createEmptyTaskUserPromptStatisticsCursor(): TaskUserPromptStatisticsCursor {
	return {
		nextByteOffset: 0,
		fileIdentity: null,
		rejectedDescendantSession: false,
		complete: false,
		firstPromptAtEpochMs: null,
		sourceIntegrityWarning: null,
		pendingCodexRepresentation: null,
		parserVersion: 0,
		codexHistorySegmentCursorsByTranscriptPath: {},
		codexHistoryConfirmedSubmissionIds: [],
	};
}
export function expectedTaskUserPromptStatisticsParserVersion(sourceAgentId: string): number {
	return USER_PROMPT_STATISTICS_PARSER_VERSION_BY_AGENT[sourceAgentId] ?? 0;
}
export function isTaskUserPromptStatisticsCursorParserOutdated(
	sourceAgentId: string,
	cursor: Pick<TaskUserPromptStatisticsCursor, "parserVersion"> | undefined,
): boolean {
	return (cursor?.parserVersion ?? 0) < expectedTaskUserPromptStatisticsParserVersion(sourceAgentId);
}
function readTranscriptRecordTimestampEpochMs(sourceAgentId: string, record: Record<string, unknown>): number | null {
	if (sourceAgentId === "antigravity") {
		const parsed = parseAntigravityTranscriptRecordTimestampMs(record);
		return parsed !== null && Number.isFinite(parsed) ? parsed : null;
	}
	const rawTimestamp =
		sourceAgentId === "kimi"
			? (record.time ?? record.timestamp ?? record.createdAt ?? record.created_at)
			: (record.timestamp ?? record.createdAt ?? record.created_at);
	const parsed =
		typeof rawTimestamp === "number"
			? rawTimestamp
			: typeof rawTimestamp === "string"
				? Date.parse(rawTimestamp)
				: Number.NaN;
	return Number.isFinite(parsed) ? parsed : null;
}
export interface ConfirmedTaskUserPromptStatisticsSubmission {
	submissionId: string;
	submittedAtEpochMs: number;
}

/** 只保存提交身份与时间。正文只在内存中判断来源，不进入统计持久文件。 */
export function foldTaskUserPromptStatisticsRecord(input: {
	sourceAgentId: string;
	record: Record<string, unknown>;
	serializedRecord: string;
	cursor: z.infer<typeof taskUserPromptStatisticsRecordFoldCursorSchema>;
	programmaticPromptSha256s: ReadonlySet<string>;
	matchesProgrammaticPromptSha256AtRecordTimestamp?: (promptSha256: string) => boolean;
	confirmedDeliveredProgrammaticPromptSha256s?: ReadonlySet<string>;
	matchesConfirmedDeliveredProgrammaticPromptSha256AtRecordTimestamp?: (promptSha256: string) => boolean;
	onExcludedProgrammaticSubmission?: (submissionId: string) => void;
}): ConfirmedTaskUserPromptStatisticsSubmission | null {
	const { sourceAgentId, record, cursor } = input;
	const payload = readTranscriptRecord(record.payload);
	if (sourceAgentId === "codex" && record.type === "session_meta") {
		if (
			typeof payload?.id !== "string" ||
			!codexTranscriptMetadataMatchesPersistentMainConversation(payload.id, record)
		)
			cursor.rejectedDescendantSession = true;
	}
	if (cursor.rejectedDescendantSession || record.isSidechain === true) return null;
	const prompt = extractSubmittedUserPromptFromTranscriptRecord(sourceAgentId, record);
	const attachmentsOnly = isAcceptedNativeUserInputWithOnlyAttachments(sourceAgentId, record);
	if (!prompt && !attachmentsOnly) return null;
	const timestamp = prompt?.submittedAtEpochMs ?? readTranscriptRecordTimestampEpochMs(sourceAgentId, record);
	if (timestamp === null) return null;
	const text = prompt?.text ?? "";
	if (
		/^# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>/u.test(text.trimStart()) ||
		text.trimStart().startsWith("<environment_context>")
	)
		return null;
	const textSha256 = sha256(text);
	// UUID 或原始记录内容在 fork 的继承副本中保持一致；不能把新 native session id 拼进身份。
	const identity = prompt?.messageId ?? sha256(input.serializedRecord);
	const submissionId = `${sourceAgentId}:${identity}`;
	// 撤回已落盘事实仅凭已确认送达的回执，避免尚在排队未送达的 accepted_pending_submit_confirmation 误删真人输入。
	const isConfirmedDeliveredMatch = () =>
		input.confirmedDeliveredProgrammaticPromptSha256s !== undefined ||
		input.matchesConfirmedDeliveredProgrammaticPromptSha256AtRecordTimestamp !== undefined
			? Boolean(
					input.confirmedDeliveredProgrammaticPromptSha256s?.has(textSha256) ||
						input.matchesConfirmedDeliveredProgrammaticPromptSha256AtRecordTimestamp?.(textSha256),
				)
			: true;
	if (input.programmaticPromptSha256s.has(textSha256)) {
		if (isConfirmedDeliveredMatch()) input.onExcludedProgrammaticSubmission?.(submissionId);
		return null;
	}
	// 程序化投递会附上来源块；只识别该显式机器来源，不把普通谈论此术语的正文排除。
	if (
		/^\s*<kanban[^>]*(?:programmatic|injection)/u.test(text) ||
		/^\s*<[^>]*provenance[^>]*>[\s\S]*?context_only_never_quote_as_user_statement/u.test(text)
	)
		return null;
	if (input.matchesProgrammaticPromptSha256AtRecordTimestamp?.(textSha256)) {
		if (isConfirmedDeliveredMatch()) input.onExcludedProgrammaticSubmission?.(submissionId);
		return null;
	}
	if (sourceAgentId === "codex") {
		const kind = String(record.type);
		const previous = cursor.pendingCodexRepresentation;
		if (
			previous &&
			previous.kind !== kind &&
			previous.textSha256 === textSha256 &&
			Math.abs(previous.submittedAtEpochMs - timestamp) <= 1_000
		) {
			cursor.pendingCodexRepresentation = null;
			return null;
		}
		cursor.pendingCodexRepresentation = { kind, textSha256, submittedAtEpochMs: timestamp };
	}
	cursor.firstPromptAtEpochMs = Math.min(cursor.firstPromptAtEpochMs ?? timestamp, timestamp);
	return { submissionId, submittedAtEpochMs: timestamp };
}

interface TaskUserPromptStatisticsTranscriptIncrementInput {
	sourceAgentId: string;
	nativeSessionId: string;
	transcriptPath: string;
	cursor: TaskUserPromptStatisticsCursor;
	programmaticSubmissionReceipts: readonly { promptSha256: string; confirmedAtEpochMs: number }[];
	programmaticReceiptTimeIndex?: ProgrammaticPromptReceiptTimeIndex;
	confirmedDeliveredProgrammaticSubmissionReceipts?: readonly { promptSha256: string; confirmedAtEpochMs: number }[];
	confirmedDeliveredProgrammaticReceiptTimeIndex?: ProgrammaticPromptReceiptTimeIndex;
	codexHistoryReadCache?: CodexStatisticsVerifiedHistoryReadCache;
	codexTranscriptPathsRewrittenWithoutAppend?: ReadonlySet<string>;
}
interface TaskUserPromptStatisticsTranscriptIncrementResult {
	cursor: TaskUserPromptStatisticsCursor;
	submissions: ConfirmedTaskUserPromptStatisticsSubmission[];
	retractedSubmissionIds?: string[];
	warning: string | null;
}
function foldTaskUserPromptStatisticsParsedRecord(
	input: TaskUserPromptStatisticsTranscriptIncrementInput,
	cursor: z.infer<typeof taskUserPromptStatisticsRecordFoldCursorSchema>,
	record: Record<string, unknown>,
	serializedRecord: string,
	onExcludedProgrammaticSubmission?: (submissionId: string) => void,
): ConfirmedTaskUserPromptStatisticsSubmission | null {
	countDailyWorkProgressCollectionCost("transcript_records");
	const recordTimestamp = readTranscriptRecordTimestampEpochMs(input.sourceAgentId, record);
	// 同文的后续真人输入仍需计数，不能把正文哈希做成永久黑名单。
	const receiptTimeIndex = input.programmaticReceiptTimeIndex;
	const programmaticPromptSha256s = receiptTimeIndex
		? EMPTY_PROGRAMMATIC_PROMPT_SHA256S
		: measureDailyWorkProgressSynchronousStage("receipt_match", () => {
				countDailyWorkProgressCollectionCost("receipt_comparisons", input.programmaticSubmissionReceipts.length);
				return new Set(
					input.programmaticSubmissionReceipts
						.filter(
							(receipt) =>
								recordTimestamp !== null &&
								Math.abs(receipt.confirmedAtEpochMs - recordTimestamp) <=
									PROGRAMMATIC_PROMPT_RECEIPT_MATCH_MAXIMUM_TIMESTAMP_DISTANCE_MS,
						)
						.map((receipt) => receipt.promptSha256),
				);
			});
	const confirmedDeliveredReceiptTimeIndex = input.confirmedDeliveredProgrammaticReceiptTimeIndex;
	const confirmedDeliveredProgrammaticPromptSha256s = confirmedDeliveredReceiptTimeIndex
		? EMPTY_PROGRAMMATIC_PROMPT_SHA256S
		: input.confirmedDeliveredProgrammaticSubmissionReceipts
			? new Set(
					input.confirmedDeliveredProgrammaticSubmissionReceipts
						.filter(
							(receipt) =>
								recordTimestamp !== null &&
								Math.abs(receipt.confirmedAtEpochMs - recordTimestamp) <=
									PROGRAMMATIC_PROMPT_RECEIPT_MATCH_MAXIMUM_TIMESTAMP_DISTANCE_MS,
						)
						.map((receipt) => receipt.promptSha256),
				)
			: undefined;
	const submission = foldTaskUserPromptStatisticsRecord({
		...input,
		programmaticPromptSha256s,
		matchesProgrammaticPromptSha256AtRecordTimestamp:
			receiptTimeIndex && recordTimestamp !== null
				? (promptSha256) =>
						measureDailyWorkProgressSynchronousStage("receipt_match", () =>
							receiptTimeIndex.containsWithinTimestampWindow(
								promptSha256,
								recordTimestamp,
								PROGRAMMATIC_PROMPT_RECEIPT_MATCH_MAXIMUM_TIMESTAMP_DISTANCE_MS,
							),
						)
				: undefined,
		confirmedDeliveredProgrammaticPromptSha256s,
		matchesConfirmedDeliveredProgrammaticPromptSha256AtRecordTimestamp:
			confirmedDeliveredReceiptTimeIndex && recordTimestamp !== null
				? (promptSha256) =>
						confirmedDeliveredReceiptTimeIndex.containsWithinTimestampWindow(
							promptSha256,
							recordTimestamp,
							PROGRAMMATIC_PROMPT_RECEIPT_MATCH_MAXIMUM_TIMESTAMP_DISTANCE_MS,
						)
				: undefined,
		record,
		serializedRecord,
		cursor,
		onExcludedProgrammaticSubmission,
	});
	if (!submission) {
		const prompt = extractSubmittedUserPromptFromTranscriptRecord(input.sourceAgentId, record);
		if (prompt && prompt.submittedAtEpochMs === null)
			cursor.sourceIntegrityWarning = "部分人工输入缺少可确认的提交时间";
	}
	return submission;
}

function codexRolloutThreadIdFromTranscriptPath(path: string, nativeSessionId: string): string | null {
	const fileName = basename(codexTranscriptJsonlPath(path));
	if (fileName.endsWith(`-${nativeSessionId}.jsonl`)) return nativeSessionId;
	const resumedMarker = `-${nativeSessionId}_`;
	const markerIndex = fileName.lastIndexOf(resumedMarker);
	const rolloutThreadId = markerIndex >= 0 ? fileName.slice(markerIndex + resumedMarker.length, -6) : "";
	return fileName.endsWith(".jsonl") && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(rolloutThreadId)
		? rolloutThreadId
		: null;
}

function codexSessionsDirectoryForKnownTranscript(path: string): string {
	const containingDirectory = dirname(resolve(path));
	for (let directory = containingDirectory; ; directory = dirname(directory)) {
		if (basename(directory) === "sessions") return directory;
		if (dirname(directory) === directory) return containingDirectory;
	}
}

interface CodexTaskUserPromptHistorySegment {
	transcriptPath: string;
	fileIdentity: string;
	fileModifiedAtMilliseconds: number;
	fileSizeBytes: number;
	rewrittenWithoutAppend: boolean;
	endByteOffset: number;
	expectedLocalRecordCount: number | null;
	metadataRecord: Record<string, unknown>;
	metadataRecordEndByteOffset: number;
}

async function readCodexTaskUserPromptHistoryIncrement(
	input: TaskUserPromptStatisticsTranscriptIncrementInput,
): Promise<TaskUserPromptStatisticsTranscriptIncrementResult> {
	const cursor: TaskUserPromptStatisticsCursor = {
		...input.cursor,
		complete: false,
		codexHistorySegmentCursorsByTranscriptPath: { ...input.cursor.codexHistorySegmentCursorsByTranscriptPath },
		codexHistoryConfirmedSubmissionIds: [...input.cursor.codexHistoryConfirmedSubmissionIds],
	};
	const submissions: ConfirmedTaskUserPromptStatisticsSubmission[] = [];
	let segmentPaths: string[] | null = null;
	const segments: CodexTaskUserPromptHistorySegment[] = [];
	const visitedPaths = new Set<string>();
	const appendVerifiedSegmentPlan = async (
		transcriptPath: string,
		endByteOffset: number | null,
		expectedTotalRecordCount: number | null,
	): Promise<void> => {
		const path = resolve(transcriptPath);
		if (visitedPaths.has(path) || visitedPaths.size >= MAXIMUM_CODEX_HISTORY_SEGMENTS)
			throw new Error("Codex 历史分段有循环或超过续接预算");
		visitedPaths.add(path);
		const metadata = await statCodexTranscriptReadSource(path);
		const cachedHeader = input.codexHistoryReadCache
			? await input.codexHistoryReadCache.readPrefix(path, input.nativeSessionId, MAXIMUM_TRANSCRIPT_INCREMENT_BYTES)
			: null;
		const prefix = cachedHeader
			? null
			: await readAppendedCompleteJsonLines(
					path,
					0,
					MAXIMUM_TRANSCRIPT_INCREMENT_BYTES,
					"codex_prefix_validation",
					"codex",
				);
		let first =
			cachedHeader?.firstRecord ??
			(prefix?.completeLines[0] ? parseTranscriptJsonRecord(prefix.completeLines[0]) : null);
		let metadataRecordEndByteOffset =
			cachedHeader?.firstRecordEndByteOffset ?? prefix?.firstCompleteLineEndByteOffset ?? 0;
		if (!first) {
			const source = await openCodexTranscriptReadSource(path);
			try {
				const header = await readCodexTranscriptSessionMetadata(source);
				first = header.record;
				metadataRecordEndByteOffset = header.endByteOffset;
			} finally {
				await source.close();
			}
		}
		const payload = readTranscriptRecord(first?.payload);
		if (
			first?.type !== "session_meta" ||
			payload?.id !== input.nativeSessionId ||
			(payload.session_id !== undefined && payload.session_id !== input.nativeSessionId)
		)
			throw new Error("Codex 历史分段身份不可验证");
		const byteBoundary = endByteOffset ?? metadata.size;
		if (byteBoundary <= 0 || byteBoundary > metadata.size) throw new Error("Codex 父分段字节边界不可验证");
		let inheritedRecordCount = 0;
		if (payload.history_base != null) {
			const base = readTranscriptRecord(payload.history_base);
			if (
				payload.history_mode !== "paginated" ||
				!base ||
				typeof base.thread_id !== "string" ||
				!Number.isSafeInteger(base.end_byte_offset) ||
				(base.end_byte_offset as number) <= 0 ||
				!Number.isSafeInteger(base.end_ordinal_exclusive) ||
				(base.end_ordinal_exclusive as number) <= 0
			)
				throw new Error("Codex 父分段引用不可验证");
			if (!segmentPaths) {
				segmentPaths = await measureDailyWorkProgressAsynchronousStage("codex_directory_discovery", () =>
					(
						input.codexHistoryReadCache?.listSegmentPaths.bind(input.codexHistoryReadCache) ??
						listKnownCodexTranscriptSegmentPaths
					)(codexSessionsDirectoryForKnownTranscript(input.transcriptPath), input.nativeSessionId, {
						includeCompressedTranscripts: true,
					}),
				);
			}
			const parentPaths = segmentPaths.filter(
				(candidate) => codexRolloutThreadIdFromTranscriptPath(candidate, input.nativeSessionId) === base.thread_id,
			);
			if (parentPaths.length !== 1) throw new Error("Codex 父分段缺失或身份不唯一");
			inheritedRecordCount = base.end_ordinal_exclusive as number;
			await appendVerifiedSegmentPlan(
				parentPaths[0] as string,
				base.end_byte_offset as number,
				inheritedRecordCount,
			);
		}
		const expectedLocalRecordCount =
			expectedTotalRecordCount === null ? null : expectedTotalRecordCount - inheritedRecordCount;
		if (expectedLocalRecordCount !== null && expectedLocalRecordCount <= 0)
			throw new Error("Codex 父分段累计记录边界不可验证");
		segments.push({
			transcriptPath: path,
			fileIdentity: `${String(metadata.dev)}:${String(metadata.ino)}`,
			fileModifiedAtMilliseconds: metadata.mtimeMs,
			fileSizeBytes: metadata.size,
			rewrittenWithoutAppend:
				cachedHeader?.rewrittenWithoutAppend === true ||
				input.codexTranscriptPathsRewrittenWithoutAppend?.has(path) === true,
			endByteOffset: byteBoundary,
			expectedLocalRecordCount,
			metadataRecord: first,
			metadataRecordEndByteOffset,
		});
	};
	try {
		await appendVerifiedSegmentPlan(input.transcriptPath, null, null);
	} catch (error) {
		return { cursor, submissions, warning: error instanceof Error ? error.message : "Codex 历史分段暂时不可读" };
	}
	let remainingBytes = MAXIMUM_TRANSCRIPT_INCREMENT_BYTES;
	let precedingPendingRepresentation: TaskUserPromptStatisticsCursor["pendingCodexRepresentation"] = null;
	let precedingDescendantSessionWasRejected = false;
	const confirmedSubmissionIds = new Set(cursor.codexHistoryConfirmedSubmissionIds);
	for (const segment of segments) {
		const segmentCursorKey = codexTranscriptJsonlPath(segment.transcriptPath);
		const previous =
			cursor.codexHistorySegmentCursorsByTranscriptPath[segmentCursorKey] ??
			cursor.codexHistorySegmentCursorsByTranscriptPath[segment.transcriptPath];
		const boundedPrefixEndByteOffset = segment.expectedLocalRecordCount === null ? null : segment.endByteOffset;
		const segmentCursor: z.infer<typeof codexHistorySegmentCursorSchema> =
			previous &&
			previous.fileIdentity === segment.fileIdentity &&
			!segment.rewrittenWithoutAppend &&
			!(
				previous.complete &&
				previous.fileModifiedAtMilliseconds !== segment.fileModifiedAtMilliseconds &&
				segment.fileSizeBytes <= previous.nextByteOffset
			) &&
			previous.nextByteOffset <= segment.endByteOffset &&
			previous.boundedPrefixEndByteOffset === boundedPrefixEndByteOffset &&
			previous.boundedPrefixRecordCount === segment.expectedLocalRecordCount &&
			!(
				previous.sourceIntegrityWarning &&
				previous.fileModifiedAtMilliseconds !== segment.fileModifiedAtMilliseconds
			)
				? { ...previous, stagedSubmissions: [...previous.stagedSubmissions] }
				: {
						...taskUserPromptStatisticsRecordFoldCursorSchema.parse(createEmptyTaskUserPromptStatisticsCursor()),
						pendingCodexRepresentation: precedingPendingRepresentation,
						rejectedDescendantSession: precedingDescendantSessionWasRejected,
						readRecordCount: 0,
						boundedPrefixEndByteOffset,
						boundedPrefixRecordCount: segment.expectedLocalRecordCount,
						fileModifiedAtMilliseconds: segment.fileModifiedAtMilliseconds,
						stagedSubmissions: [],
					};
		segmentCursor.fileIdentity = segment.fileIdentity;
		segmentCursor.fileModifiedAtMilliseconds = segment.fileModifiedAtMilliseconds;
		cursor.codexHistorySegmentCursorsByTranscriptPath[segmentCursorKey] = segmentCursor;
		if (
			segment.metadataRecordEndByteOffset > MAXIMUM_TRANSCRIPT_INCREMENT_BYTES &&
			segmentCursor.nextByteOffset < segment.metadataRecordEndByteOffset
		) {
			if (segment.endByteOffset < segment.metadataRecordEndByteOffset)
				return { cursor, submissions, warning: "Codex 父分段字节边界不是完整记录" };
			const consumedBytes = Math.min(
				remainingBytes,
				segment.metadataRecordEndByteOffset - segmentCursor.nextByteOffset,
			);
			segmentCursor.nextByteOffset += consumedBytes;
			remainingBytes -= consumedBytes;
			if (segmentCursor.nextByteOffset === segment.metadataRecordEndByteOffset) {
				segmentCursor.readRecordCount += 1;
				foldTaskUserPromptStatisticsParsedRecord(
					input,
					segmentCursor,
					segment.metadataRecord,
					JSON.stringify(segment.metadataRecord),
				);
			}
			if (segment.expectedLocalRecordCount === null) cursor.nextByteOffset = segmentCursor.nextByteOffset;
		}
		if (segmentCursor.nextByteOffset < segment.endByteOffset) {
			if (remainingBytes <= 0) return { cursor, submissions, warning: null };
			const previousByteOffset = segmentCursor.nextByteOffset;
			const maximumBytes = Math.min(remainingBytes, segment.endByteOffset - previousByteOffset);
			const chunk = await readAppendedCompleteJsonLines(
				segment.transcriptPath,
				previousByteOffset,
				maximumBytes,
				"transcript_body_read",
				"codex",
			);
			remainingBytes -= maximumBytes;
			for (const line of chunk.completeLines) {
				segmentCursor.readRecordCount += 1;
				const record = parseTranscriptJsonRecord(line);
				const payload = readTranscriptRecord(record?.payload);
				if (!record) segmentCursor.sourceIntegrityWarning = "部分转录记录格式无法识别";
				else if (
					(record.type === "session_meta" &&
						(payload?.id !== input.nativeSessionId ||
							(payload.session_id !== undefined && payload.session_id !== input.nativeSessionId))) ||
					(typeof record.sessionId === "string" && record.sessionId !== input.nativeSessionId)
				) {
					if (previous) cursor.codexHistorySegmentCursorsByTranscriptPath[segmentCursorKey] = previous;
					else delete cursor.codexHistorySegmentCursorsByTranscriptPath[segmentCursorKey];
					return { cursor, submissions, warning: "原生会话身份与转录不匹配" };
				} else {
					const submission = measureDailyWorkProgressSynchronousStage("transcript_record_fold", () =>
						foldTaskUserPromptStatisticsParsedRecord(input, segmentCursor, record, line),
					);
					if (submission) segmentCursor.stagedSubmissions.push(submission);
				}
			}
			segmentCursor.nextByteOffset = chunk.nextByteOffset;
			if (chunk.nextByteOffset === previousByteOffset) {
				const warning =
					maximumBytes === MAXIMUM_TRANSCRIPT_INCREMENT_BYTES
						? "转录单行超过读取预算"
						: boundedPrefixEndByteOffset !== null && maximumBytes === segment.endByteOffset - previousByteOffset
							? "Codex 父分段字节边界不是完整记录"
							: null;
				return { cursor, submissions, warning };
			}
		}
		const reachedSegmentBoundary = segmentCursor.nextByteOffset === segment.endByteOffset;
		if (boundedPrefixEndByteOffset !== null) {
			if (segmentCursor.sourceIntegrityWarning)
				return { cursor, submissions, warning: segmentCursor.sourceIntegrityWarning };
			if (!reachedSegmentBoundary) return { cursor, submissions, warning: null };
			if (segmentCursor.readRecordCount !== segment.expectedLocalRecordCount) {
				segmentCursor.sourceIntegrityWarning = "Codex 父分段累计记录边界不匹配";
				return { cursor, submissions, warning: segmentCursor.sourceIntegrityWarning };
			}
		}
		// 父前缀的身份、字节和累计 ordinal 全部核对后，才发布暂存的提交；只持久化身份与时间。
		for (const submission of segmentCursor.stagedSubmissions) {
			if (confirmedSubmissionIds.has(submission.submissionId)) continue;
			confirmedSubmissionIds.add(submission.submissionId);
			cursor.codexHistoryConfirmedSubmissionIds.push(submission.submissionId);
			submissions.push(submission);
		}
		segmentCursor.stagedSubmissions = [];
		precedingPendingRepresentation = segmentCursor.pendingCodexRepresentation;
		precedingDescendantSessionWasRejected = segmentCursor.rejectedDescendantSession;
		cursor.pendingCodexRepresentation = precedingPendingRepresentation;
		cursor.rejectedDescendantSession = precedingDescendantSessionWasRejected;
		if (segmentCursor.firstPromptAtEpochMs !== null)
			cursor.firstPromptAtEpochMs = Math.min(
				cursor.firstPromptAtEpochMs ?? Infinity,
				segmentCursor.firstPromptAtEpochMs,
			);
		segmentCursor.complete = reachedSegmentBoundary;
		if (segment.expectedLocalRecordCount === null) {
			cursor.nextByteOffset = segmentCursor.nextByteOffset;
			cursor.fileIdentity = segment.fileIdentity;
			cursor.sourceIntegrityWarning = segmentCursor.sourceIntegrityWarning;
			const warning =
				cursor.sourceIntegrityWarning ?? (cursor.rejectedDescendantSession ? "已排除 agent 分身会话" : null);
			cursor.complete = reachedSegmentBoundary && warning === null;
			return { cursor, submissions, warning };
		}
	}
	return { cursor, submissions, warning: null };
}

export async function readTaskUserPromptStatisticsTranscriptIncrement(
	input: TaskUserPromptStatisticsTranscriptIncrementInput,
): Promise<TaskUserPromptStatisticsTranscriptIncrementResult> {
	if (!input.programmaticReceiptTimeIndex && process.env.KANBAN_DAILY_WORK_PROGRESS_RECEIPT_INDEX_DISABLED !== "1")
		input = {
			...input,
			programmaticReceiptTimeIndex: createProgrammaticPromptReceiptTimeIndex(input.programmaticSubmissionReceipts),
		};
	let cursor = { ...input.cursor };
	const submissions: ConfirmedTaskUserPromptStatisticsSubmission[] = [];
	try {
		if (input.sourceAgentId === "codex") {
			const source = await openCodexTranscriptReadSource(input.transcriptPath, input.nativeSessionId);
			input = { ...input, transcriptPath: source.nativePath };
			await source.close();
			const result = await readCodexTaskUserPromptHistoryIncrement(input);
			if (result.warning) input.codexHistoryReadCache?.invalidateSession(input.nativeSessionId);
			return result;
		}
		const metadata = await stat(input.transcriptPath);
		const fileIdentity = `${String(metadata.dev)}:${String(metadata.ino)}`;
		const expectedParserVersion = expectedTaskUserPromptStatisticsParserVersion(input.sourceAgentId);
		if (
			cursor.fileIdentity !== fileIdentity ||
			metadata.size < cursor.nextByteOffset ||
			isTaskUserPromptStatisticsCursorParserOutdated(input.sourceAgentId, cursor)
		)
			cursor = createEmptyTaskUserPromptStatisticsCursor();
		if (expectedParserVersion > 0) cursor.parserVersion = expectedParserVersion;
		cursor.fileIdentity = fileIdentity;
		const retractedSubmissionIds: string[] = [];
		const processLines = (lines: readonly string[]): "ok" | "identity_mismatch" => {
			for (const line of lines) {
				const record = parseTranscriptJsonRecord(line);
				if (!record) {
					cursor.sourceIntegrityWarning = "部分转录记录格式无法识别";
					continue;
				}
				if (typeof record.sessionId === "string" && record.sessionId !== input.nativeSessionId)
					return "identity_mismatch";
				const submission = measureDailyWorkProgressSynchronousStage("transcript_record_fold", () =>
					foldTaskUserPromptStatisticsParsedRecord(input, cursor, record, line, (submissionId) =>
						retractedSubmissionIds.push(submissionId),
					),
				);
				if (submission) submissions.push(submission);
			}
			return "ok";
		};
		const readStartByteOffset = cursor.nextByteOffset;
		const chunk = await readAppendedCompleteJsonLines(
			input.transcriptPath,
			readStartByteOffset,
			MAXIMUM_TRANSCRIPT_INCREMENT_BYTES,
			"transcript_body_read",
			input.sourceAgentId,
		);
		if (processLines(chunk.completeLines) === "identity_mismatch") {
			return { cursor: input.cursor, submissions: [], warning: "原生会话身份与转录不匹配" };
		}
		cursor.nextByteOffset = chunk.nextByteOffset;
		let reachedEndOfFile =
			!chunk.appendedBytesRemainBeyondIncrementalReadBudget && chunk.nextByteOffset === metadata.size;
		let transientWarning: string | null = null;
		if (chunk.nextByteOffset === readStartByteOffset && chunk.appendedBytesRemainBeyondIncrementalReadBudget) {
			// 单行超过 256 KiB 窗口（例如内联图片或巨型工具输出）：定位行尾，16 MiB 内整行解析，更长则越过并记录告警，避免卡死整份转录。
			const byteOffsetAfterLongLine = await findByteOffsetAfterNextNewline(
				input.transcriptPath,
				readStartByteOffset + MAXIMUM_TRANSCRIPT_INCREMENT_BYTES,
			);
			if (byteOffsetAfterLongLine !== null) {
				const lineBytes = byteOffsetAfterLongLine - readStartByteOffset;
				if (lineBytes <= MAXIMUM_OVERSIZED_TRANSCRIPT_LINE_BYTES) {
					const longLine = await readAppendedCompleteJsonLines(
						input.transcriptPath,
						readStartByteOffset,
						lineBytes,
						"transcript_body_read",
						input.sourceAgentId,
					);
					if (processLines(longLine.completeLines) === "identity_mismatch") {
						return { cursor: input.cursor, submissions: [], warning: "原生会话身份与转录不匹配" };
					}
				} else {
					cursor.sourceIntegrityWarning = "转录单行超过读取预算";
				}
				cursor.nextByteOffset = byteOffsetAfterLongLine;
				reachedEndOfFile = byteOffsetAfterLongLine === metadata.size;
			} else {
				// 尾部超过 256 KiB 且尚未换行：以瞬态告警退出 200ms 快速回填队列，待后续轮转或写入换行后再继续消费。
				transientWarning = "转录末尾存在未换行长行，等待写入完成";
			}
		}
		cursor.complete = reachedEndOfFile;
		return {
			cursor,
			submissions,
			...(retractedSubmissionIds.length > 0 ? { retractedSubmissionIds } : {}),
			warning:
				cursor.sourceIntegrityWarning ??
				(cursor.rejectedDescendantSession ? "已排除 agent 分身会话" : transientWarning),
		};
	} catch {
		input.codexHistoryReadCache?.invalidateSession(input.nativeSessionId);
		cursor.complete = false;
		return { cursor, submissions: [], warning: "部分任务转录暂时不可读" };
	}
}
