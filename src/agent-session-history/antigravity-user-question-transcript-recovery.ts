// Antigravity 原生 transcript_full.jsonl 的 ask_question 有界全量恢复与历史投影。
//
// 设计原则对齐 Codex 恢复链并适配 Antigravity 原生日志特性：
// - 规范路径由 resolveVerifiedAntigravityNativeTranscriptPath 严格校验，拒绝非规范路径静默回退；
// - 默认 32 MiB 读取预算；读取前后复核 stat 指纹（dev/ino/size/mtimeNs/ctimeNs），防读取期间并发写入竞态；
// - 任意截断半行、损坏 JSON 或非法记录结构一律诚实上报 coverage: "incomplete"；
// - 大行（>512 KiB）在内存中分两步精准提取：先只读顶层字段与 tool_calls[*].name，仅对确认 name === "ask_question"
//   的元素提取 args，绝不因正文提及字面量或并行大参数工具耗尽预算；
// - 支持回答步骤先于提问步骤乱序落盘，并识别 agy rewind 复用较小 step_index（分纪元投影、避免旧水位污染新题）。
import { open, stat } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import streamJson from "stream-json";
import Filter from "stream-json/filters/Filter.js";
import Stringer from "stream-json/Stringer.js";
import {
	buildAntigravityUserQuestionCallId,
	extractAntigravityUserQuestionPayload,
	extractAntigravityUserQuestionResolution,
} from "../commands/antigravity-user-question-payload-extraction";
import { splitAgentTerminalAnswerTextIntoSelectedOptionLabelsAndFreeformAnswerText } from "../core/agent-terminal-multi-select-answer-text-parsing";
import type {
	RuntimeAgentRaisedUserDecisionHistoryEntry,
	RuntimeAgentRaisedUserQuestionPayload,
	RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload,
} from "../core/api-contract";
import {
	isAntigravityQuestionTrackingRecord,
	isValidAntigravityTranscriptRecordShape,
	parseAntigravityTranscriptRecordTimestampMs,
	resolveVerifiedAntigravityNativeTranscriptPath,
} from "./antigravity-native-transcript";
import { parseTranscriptJsonRecord, readTranscriptRecord } from "./bounded-agent-transcript-reader";

export interface AntigravityUserQuestionTranscriptExchange {
	callId: string;
	rewindEpoch: number;
	stepIndex: number;
	toolCallIndex: number;
	expectedAnswerStepIndex: number;
	lastToolStepIndex: number;
	askedAt: number;
	payload: RuntimeAgentRaisedUserQuestionPayload;
	resolution: RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload | null;
	resolvedAt: number | null;
}

export interface RecoveredAntigravityUserQuestions {
	exchanges: AntigravityUserQuestionTranscriptExchange[];
	coverage: "complete" | "incomplete" | "unavailable";
}

export interface AntigravityUserQuestionTranscriptRecoveryInput {
	sessionId: string;
	transcriptPath?: string | null;
	homeDirectoryPath?: string;
	maximumTranscriptBytesToRead?: number;
}

const DEFAULT_MAXIMUM_TRANSCRIPT_BYTES_TO_READ = 32 * 1024 * 1024;
const DIRECT_JSON_PARSE_LINE_BYTE_LIMIT = 512 * 1024;
const OVERSIZED_RECORD_SKELETON_EXTRACT_BYTE_LIMIT = 64 * 1024;
const OVERSIZED_ASK_QUESTION_ARGS_EXTRACT_BYTE_LIMIT = 512 * 1024;
const OVERSIZED_GENERIC_ANSWER_DIRECT_PARSE_BYTE_LIMIT = 4 * 1024 * 1024;

const ANTIGRAVITY_QUESTION_RECOVERY_TOP_LEVEL_FIELDS = new Set([
	"step_index",
	"source",
	"type",
	"status",
	"created_at",
	"timestamp",
	"createdAt",
	"isSidechain",
]);

interface ProjectedAntigravityExchangesResult {
	exchanges: AntigravityUserQuestionTranscriptExchange[];
	hasUnextractableAskQuestion: boolean;
}

interface RewindEpochBucket {
	rewindEpoch: number;
	highestStepIndex: number;
	highestTurnProgressionStepIndex: number | null;
	highestTurnProgressionObservedAtMs: number | null;
	seenExplicitUserInputStepIndices: Set<number>;
	exchanges: AntigravityUserQuestionTranscriptExchange[];
	exchangeByExpectedAnswerStepIndex: Map<number, AntigravityUserQuestionTranscriptExchange>;
	// 支持回答步骤先于提问步骤乱序落盘：暂存该纪元里尚未匹配到提问的 GENERIC 终态记录。
	unmatchedGenericStepsByIndex: Map<number, Record<string, unknown>[]>;
}

function createRewindEpochBucket(rewindEpoch: number): RewindEpochBucket {
	return {
		rewindEpoch,
		highestStepIndex: -1,
		highestTurnProgressionStepIndex: null,
		highestTurnProgressionObservedAtMs: null,
		seenExplicitUserInputStepIndices: new Set<number>(),
		exchanges: [],
		exchangeByExpectedAnswerStepIndex: new Map(),
		unmatchedGenericStepsByIndex: new Map(),
	};
}

function applyGenericRecordResolutionToExchange(
	exchange: AntigravityUserQuestionTranscriptExchange,
	record: Record<string, unknown>,
): void {
	if (exchange.resolution?.resolutionKind === "answered_in_agent_terminal") return;
	const fallbackResolvedAt = parseAntigravityTranscriptRecordTimestampMs(record);
	const extracted = extractAntigravityUserQuestionResolution({
		payload: exchange.payload,
		stepStatus: record.status,
		stepContent: record.content,
		fallbackResolvedAtMs: Number.isFinite(fallbackResolvedAt) ? fallbackResolvedAt : null,
	});
	if (extracted) {
		exchange.resolution = extracted.resolution;
		exchange.resolvedAt = extracted.resolvedAt;
	}
}

function projectAntigravityUserQuestionTranscriptRecordsWithDiagnostics(
	records: ReadonlyArray<Record<string, unknown> | null>,
	nativeSessionId?: string,
): ProjectedAntigravityExchangesResult {
	const epochs: RewindEpochBucket[] = [createRewindEpochBucket(0)];
	let currentEpoch = epochs[0] as RewindEpochBucket;
	const usedCallIds = new Set<string>();
	let hasUnextractableAskQuestion = false;

	for (const record of records) {
		if (!record || !isAntigravityQuestionTrackingRecord(record)) continue;
		const stepIndex = record.step_index as number;
		const recordObservedAtMs = parseAntigravityTranscriptRecordTimestampMs(record);
		const hasValidObservedAtMs = Number.isFinite(recordObservedAtMs) && recordObservedAtMs > 0;
		const isTurnProgressionRecord =
			record.type === "USER_INPUT" || record.type === "PLANNER_RESPONSE" || record.type === "ERROR_MESSAGE";
		const isExplicitUserInput = record.source === "USER_EXPLICIT" && record.type === "USER_INPUT";

		// 仅当观测到时间戳未倒流的 USER_EXPLICIT/USER_INPUT 步号回退或重复时才开启 rewind 新纪元，
		// 防止 PLANNER_RESPONSE 跨步乱序补写误开新纪元复活已作答旧题。
		const isRewindStart =
			isExplicitUserInput &&
			currentEpoch.highestTurnProgressionStepIndex !== null &&
			(stepIndex < currentEpoch.highestTurnProgressionStepIndex ||
				(stepIndex === currentEpoch.highestTurnProgressionStepIndex &&
					currentEpoch.seenExplicitUserInputStepIndices.has(stepIndex))) &&
			(currentEpoch.highestTurnProgressionObservedAtMs === null ||
				!hasValidObservedAtMs ||
				recordObservedAtMs >= currentEpoch.highestTurnProgressionObservedAtMs);
		if (isRewindStart) {
			for (const exchange of currentEpoch.exchanges) {
				if (exchange.resolution === null && exchange.stepIndex >= stepIndex) {
					exchange.resolution = {
						decisionSourceId: exchange.payload.decisionSourceId,
						sourceAgentId: "antigravity",
						...(nativeSessionId ? { nativeConversationSessionId: nativeSessionId } : {}),
						resolutionKind: "interrupted_without_answer",
						answersForQuestions: [],
					};
				}
			}
			currentEpoch = createRewindEpochBucket(currentEpoch.rewindEpoch + 1);
			epochs.push(currentEpoch);
		}

		if (stepIndex > currentEpoch.highestStepIndex) currentEpoch.highestStepIndex = stepIndex;
		if (isExplicitUserInput) currentEpoch.seenExplicitUserInputStepIndices.add(stepIndex);
		if (isTurnProgressionRecord) {
			if (
				currentEpoch.highestTurnProgressionStepIndex === null ||
				stepIndex > currentEpoch.highestTurnProgressionStepIndex
			) {
				currentEpoch.highestTurnProgressionStepIndex = stepIndex;
				if (hasValidObservedAtMs) {
					currentEpoch.highestTurnProgressionObservedAtMs =
						currentEpoch.highestTurnProgressionObservedAtMs === null
							? recordObservedAtMs
							: Math.max(currentEpoch.highestTurnProgressionObservedAtMs, recordObservedAtMs);
				}
			} else if (stepIndex === currentEpoch.highestTurnProgressionStepIndex && hasValidObservedAtMs) {
				currentEpoch.highestTurnProgressionObservedAtMs =
					currentEpoch.highestTurnProgressionObservedAtMs === null
						? recordObservedAtMs
						: Math.max(currentEpoch.highestTurnProgressionObservedAtMs, recordObservedAtMs);
			}
		}

		if (
			record.source === "MODEL" &&
			record.type === "PLANNER_RESPONSE" &&
			record.status === "DONE" &&
			Array.isArray(record.tool_calls)
		) {
			const askedAt = parseAntigravityTranscriptRecordTimestampMs(record);
			for (let toolCallIndex = 0; toolCallIndex < record.tool_calls.length; toolCallIndex += 1) {
				const toolCall = readTranscriptRecord(record.tool_calls[toolCallIndex]);
				if (!toolCall || toolCall.name !== "ask_question") continue;
				if (!Number.isFinite(askedAt) || askedAt <= 0) {
					hasUnextractableAskQuestion = true;
					continue;
				}
				const extractedPayload = extractAntigravityUserQuestionPayload({
					stepIndex,
					toolCallIndex,
					toolInput: readTranscriptRecord(toolCall.args),
					nativeConversationSessionId: nativeSessionId,
				});
				if (!extractedPayload) {
					hasUnextractableAskQuestion = true;
					continue;
				}
				const baseCallId = buildAntigravityUserQuestionCallId(stepIndex, toolCallIndex);
				// 同一纪元内重复补写完全相同的 step+tool 提问保持幂等；
				// 若旧调用已被取消/结束且同一步号上生成了正文不同的新重试提问，则赋予独立后缀保留新题。
				const existingSameStepInEpoch = currentEpoch.exchanges
					.filter((candidate) => candidate.stepIndex === stepIndex && candidate.toolCallIndex === toolCallIndex)
					.at(-1);
				if (
					existingSameStepInEpoch &&
					(existingSameStepInEpoch.payload.questionMarkdown === extractedPayload.questionMarkdown ||
						existingSameStepInEpoch.resolution === null)
				) {
					continue;
				}
				let callId = baseCallId;
				if (usedCallIds.has(callId)) {
					let revisionNumber = Math.max(1, currentEpoch.rewindEpoch);
					while (usedCallIds.has(`${baseCallId}:rev:${revisionNumber}`)) {
						revisionNumber += 1;
					}
					callId = `${baseCallId}:rev:${revisionNumber}`;
				}
				const decisionSourceId = nativeSessionId ? `${nativeSessionId}:${callId}` : callId;
				const payload: RuntimeAgentRaisedUserQuestionPayload =
					decisionSourceId === extractedPayload.decisionSourceId
						? extractedPayload
						: { ...extractedPayload, decisionSourceId };
				const expectedAnswerStepIndex = stepIndex + 1 + toolCallIndex;
				const exchange: AntigravityUserQuestionTranscriptExchange = {
					callId,
					rewindEpoch: currentEpoch.rewindEpoch,
					stepIndex,
					toolCallIndex,
					expectedAnswerStepIndex,
					lastToolStepIndex: stepIndex + record.tool_calls.length,
					askedAt,
					payload,
					resolution: null,
					resolvedAt: null,
				};
				usedCallIds.add(callId);
				currentEpoch.exchanges.push(exchange);
				currentEpoch.exchangeByExpectedAnswerStepIndex.set(expectedAnswerStepIndex, exchange);

				// 若该提问对应的回答步骤乱序先于提问落盘，立即在此补配对。
				const earlierGenericRecords = currentEpoch.unmatchedGenericStepsByIndex.get(expectedAnswerStepIndex);
				if (earlierGenericRecords) {
					for (const genericRecord of earlierGenericRecords) {
						applyGenericRecordResolutionToExchange(exchange, genericRecord);
					}
					currentEpoch.unmatchedGenericStepsByIndex.delete(expectedAnswerStepIndex);
				}
			}
			continue;
		}

		if (record.source === "MODEL" && record.type === "GENERIC") {
			const exchange = currentEpoch.exchangeByExpectedAnswerStepIndex.get(stepIndex);
			if (exchange) {
				applyGenericRecordResolutionToExchange(exchange, record);
			} else if (record.status === "DONE" || record.status === "CANCELED" || record.status === "ERROR") {
				const pending = currentEpoch.unmatchedGenericStepsByIndex.get(stepIndex) ?? [];
				pending.push(record);
				currentEpoch.unmatchedGenericStepsByIndex.set(stepIndex, pending);
			}
		}
	}

	const orderedExchanges: AntigravityUserQuestionTranscriptExchange[] = [];
	for (const epoch of epochs) {
		// 同一纪元内按步号与调用序号排序；跨纪元严格保留日志时序（rewind 后的新题永远排在后面）。
		const sortedInEpoch = [...epoch.exchanges].sort(
			(left, right) => left.stepIndex - right.stepIndex || left.toolCallIndex - right.toolCallIndex,
		);
		for (const exchange of sortedInEpoch) {
			if (exchange.resolution === null) {
				const conversationAdvancedPastQuestion =
					epoch.highestStepIndex > exchange.lastToolStepIndex ||
					(epoch.highestTurnProgressionStepIndex !== null &&
						epoch.highestTurnProgressionStepIndex > exchange.stepIndex);
				if (conversationAdvancedPastQuestion) {
					exchange.resolution = {
						decisionSourceId: exchange.payload.decisionSourceId,
						sourceAgentId: "antigravity",
						...(nativeSessionId ? { nativeConversationSessionId: nativeSessionId } : {}),
						resolutionKind: "interrupted_without_answer",
						answersForQuestions: [],
					};
				}
			}
			orderedExchanges.push(exchange);
		}
	}

	return {
		exchanges: orderedExchanges,
		hasUnextractableAskQuestion,
	};
}

/**
 * 选出 Antigravity 当前最应呈现在待答面板中的提问：
 * 若最新 rewind 纪元里仍有多个同批未闭合提问，按终端实际弹出顺序取第一个未闭合提问，
 * 确保终端锚点与待答面板始终指向同一调用；若全部已闭合，则取最后一条。
 */
export function selectActiveOrLatestAntigravityUserQuestionExchange(
	exchanges: readonly AntigravityUserQuestionTranscriptExchange[],
): AntigravityUserQuestionTranscriptExchange | null {
	const last = exchanges.at(-1);
	if (!last) return null;
	const latestEpoch = last.rewindEpoch;
	const firstUnresolvedInLatestEpoch = exchanges.find(
		(exchange) => exchange.rewindEpoch === latestEpoch && exchange.resolution === null,
	);
	return firstUnresolvedInLatestEpoch ?? last;
}

export function projectAntigravityUserQuestionTranscriptLines(
	lines: readonly string[],
	nativeSessionId?: string,
): AntigravityUserQuestionTranscriptExchange[] {
	return projectAntigravityUserQuestionTranscriptRecordsWithDiagnostics(
		lines.map((line) => parseTranscriptJsonRecord(line)),
		nativeSessionId,
	).exchanges;
}

export function buildAntigravityUserQuestionTranscriptHistoryEntries(
	taskId: string,
	exchanges: readonly AntigravityUserQuestionTranscriptExchange[],
): RuntimeAgentRaisedUserDecisionHistoryEntry[] {
	return exchanges.flatMap((exchange, index) => {
		const answered = exchange.resolution?.resolutionKind === "answered_in_agent_terminal";
		const successor = exchanges[index + 1];
		// 同条 PLANNER_RESPONSE 里并列排队的后续提问尚未构成取代，不能把未闭合前序提问提前列为已取代历史。
		const supersededByLaterQuestion =
			successor !== undefined &&
			!(
				successor.rewindEpoch === exchange.rewindEpoch &&
				successor.stepIndex === exchange.stepIndex &&
				exchange.resolution === null
			);
		const resolution = answered
			? "answered_in_agent_terminal"
			: supersededByLaterQuestion
				? "superseded_by_later_question_without_answer"
				: exchange.resolution?.resolutionKind;
		if (!resolution) return [];
		return [
			{
				historyEntryId: `transcript:${exchange.payload.decisionSourceId}`,
				taskId,
				recordSource: "agent_conversation_transcript" as const,
				decisionKind: "ordinary_user_question" as const,
				askedAt: exchange.askedAt,
				resolvedAt: answered ? exchange.resolvedAt : (successor?.askedAt ?? exchange.resolvedAt ?? null),
				resolution,
				orderedQuestions: exchange.payload.orderedQuestions,
				questionAnswers: exchange.payload.orderedQuestions.map((question, questionIndex) => {
					const text = exchange.resolution?.answersForQuestions[questionIndex]?.answerText;
					const parsed = text
						? splitAgentTerminalAnswerTextIntoSelectedOptionLabelsAndFreeformAnswerText(
								text,
								question.options.map((option) => option.label),
							)
						: { selectedOptionLabels: [], freeformAnswerText: null };
					return { decisionQuestionId: question.decisionQuestionId, ...parsed, notesText: null };
				}),
				answerDeliveryState: null,
			},
		];
	});
}

async function runBoundedStreamJsonFilterOnBuffer(
	lineSlice: Buffer,
	byteLimit: number,
	filter: (stack: readonly (string | number | null)[]) => boolean,
): Promise<Record<string, unknown> | null> {
	const chunks: Buffer[] = [];
	let collectedBytes = 0;
	try {
		await pipeline(
			Readable.from([lineSlice]),
			streamJson.parser({ packValues: false, packKeys: true }),
			new Filter({ filter }),
			new Stringer(),
			new Writable({
				write(chunk: Buffer, _encoding, callback) {
					collectedBytes += chunk.length;
					if (collectedBytes > byteLimit) {
						callback(new Error("Antigravity oversized record exceeded extraction budget."));
						return;
					}
					chunks.push(chunk);
					callback();
				},
			}),
		);
		return parseTranscriptJsonRecord(Buffer.concat(chunks).toString("utf8"));
	} catch {
		return null;
	}
}

// 对内存中已读出的大行（>512 KiB）分两步精准提取：
// 1. 先只提取顶层白名单字段与 tool_calls[*].name（不含任何 args，防大文件参数耗尽预算）；
// 2. 仅当确实存在 name === "ask_question" 的调用时，才只对命中索引提取 args 并合并回对应 tool_call。
async function readOversizedAntigravityRecordFromBuffer(lineSlice: Buffer): Promise<Record<string, unknown> | null> {
	const skeleton = await runBoundedStreamJsonFilterOnBuffer(
		lineSlice,
		OVERSIZED_RECORD_SKELETON_EXTRACT_BYTE_LIMIT,
		(stack) =>
			(stack.length === 1 &&
				typeof stack[0] === "string" &&
				ANTIGRAVITY_QUESTION_RECOVERY_TOP_LEVEL_FIELDS.has(stack[0])) ||
			(stack.length === 3 && stack[0] === "tool_calls" && typeof stack[1] === "number" && stack[2] === "name"),
	);
	if (!skeleton) return null;
	if (
		skeleton.source !== "MODEL" ||
		skeleton.type !== "PLANNER_RESPONSE" ||
		skeleton.status !== "DONE" ||
		!Array.isArray(skeleton.tool_calls)
	) {
		return skeleton;
	}
	const askQuestionIndices = new Set<number>();
	for (let index = 0; index < skeleton.tool_calls.length; index += 1) {
		const call = readTranscriptRecord(skeleton.tool_calls[index]);
		if (call?.name === "ask_question") askQuestionIndices.add(index);
	}
	if (askQuestionIndices.size === 0) return skeleton;

	const extractedArgsContainer = await runBoundedStreamJsonFilterOnBuffer(
		lineSlice,
		OVERSIZED_ASK_QUESTION_ARGS_EXTRACT_BYTE_LIMIT,
		(stack) =>
			stack[0] === "tool_calls" &&
			typeof stack[1] === "number" &&
			askQuestionIndices.has(stack[1]) &&
			(stack[2] === "name" || stack[2] === "args"),
	);
	if (!extractedArgsContainer || !Array.isArray(extractedArgsContainer.tool_calls)) return null;

	// stream-json Filter 过滤数组元素后，输出数组只保留被选中的元素并按原顺序排列，按序回填至原 tool_calls 位置。
	const mergedToolCalls = [...skeleton.tool_calls];
	const sortedTargetIndices = [...askQuestionIndices].sort((left, right) => left - right);
	if (extractedArgsContainer.tool_calls.length !== sortedTargetIndices.length) return null;
	for (let offset = 0; offset < sortedTargetIndices.length; offset += 1) {
		const targetIndex = sortedTargetIndices[offset] as number;
		mergedToolCalls[targetIndex] = extractedArgsContainer.tool_calls[offset];
	}
	return { ...skeleton, tool_calls: mergedToolCalls };
}

function formatBigIntStatSignature(stats: {
	dev: bigint;
	ino: bigint;
	mode: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
}): string {
	return `${stats.dev}:${stats.ino}:${stats.mode}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

interface IndexedGenericRowRange {
	recordIndex: number;
	stepIndex: number;
	start: number;
	end: number;
}

async function readAndProjectAntigravityTranscriptOnce(input: {
	resolvedTranscriptPath: string;
	sessionId: string;
	maximumBytesToRead: number;
}): Promise<RecoveredAntigravityUserQuestions | "file_changed_during_read"> {
	let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		fileHandle = await open(input.resolvedTranscriptPath, "r");
		const beforeStats = await fileHandle.stat({ bigint: true });
		if (!beforeStats.isFile()) return { exchanges: [], coverage: "unavailable" };
		const fileSize = Number(beforeStats.size);
		if (!Number.isSafeInteger(fileSize) || fileSize < 0) return { exchanges: [], coverage: "incomplete" };
		if (fileSize === 0) return { exchanges: [], coverage: "complete" };
		if (fileSize > input.maximumBytesToRead) return { exchanges: [], coverage: "incomplete" };
		const beforeSignature = formatBigIntStatSignature(beforeStats);

		const fullBuffer = Buffer.allocUnsafe(fileSize);
		let totalBytesRead = 0;
		while (totalBytesRead < fileSize) {
			const { bytesRead } = await fileHandle.read(
				fullBuffer,
				totalBytesRead,
				fileSize - totalBytesRead,
				totalBytesRead,
			);
			if (bytesRead <= 0) break;
			totalBytesRead += bytesRead;
		}
		if (totalBytesRead !== fileSize) return { exchanges: [], coverage: "incomplete" };

		const afterPathStats = await stat(input.resolvedTranscriptPath, { bigint: true }).catch(() => null);
		if (!afterPathStats || formatBigIntStatSignature(afterPathStats) !== beforeSignature) {
			return "file_changed_during_read";
		}

		let complete = true;
		const relevantRecords: Record<string, unknown>[] = [];
		const expectedAnswerStepIndices = new Set<number>();
		// 记录尚未确认是否为 ask_question 回答步骤的 GENERIC 位置，扫完后针对命中 expectedAnswerStepIndices
		// 的行从内存 fullBuffer 补解完整 content（支持回答先于提问乱序落盘，且不滞留无关大工具输出）。
		const deferredGenericRows: IndexedGenericRowRange[] = [];

		let lineStart = 0;
		while (lineStart < totalBytesRead) {
			const newlineOffset = fullBuffer.indexOf(0x0a, lineStart);
			const rawLineEnd = newlineOffset >= 0 ? newlineOffset : totalBytesRead;
			let lineEnd = rawLineEnd;
			if (lineEnd > lineStart && fullBuffer[lineEnd - 1] === 0x0d) {
				lineEnd -= 1;
			}
			const nextLineStart = newlineOffset >= 0 ? newlineOffset + 1 : totalBytesRead;
			if (lineEnd <= lineStart) {
				lineStart = nextLineStart;
				continue;
			}
			const lineByteLength = lineEnd - lineStart;
			const lineSlice = fullBuffer.subarray(lineStart, lineEnd);
			const parsedRecord =
				lineByteLength <= DIRECT_JSON_PARSE_LINE_BYTE_LIMIT
					? parseTranscriptJsonRecord(lineSlice.toString("utf8"))
					: await readOversizedAntigravityRecordFromBuffer(lineSlice);

			if (parsedRecord === null || !isValidAntigravityTranscriptRecordShape(parsedRecord)) {
				complete = false;
				lineStart = nextLineStart;
				continue;
			}
			if (parsedRecord.isSidechain === true) {
				lineStart = nextLineStart;
				continue;
			}

			const stepIndex = parsedRecord.step_index as number;
			if (
				parsedRecord.source === "MODEL" &&
				parsedRecord.type === "PLANNER_RESPONSE" &&
				parsedRecord.status === "DONE" &&
				Array.isArray(parsedRecord.tool_calls)
			) {
				let hasAskQuestionCall = false;
				for (let toolCallIndex = 0; toolCallIndex < parsedRecord.tool_calls.length; toolCallIndex += 1) {
					const toolCall = readTranscriptRecord(parsedRecord.tool_calls[toolCallIndex]);
					if (toolCall?.name === "ask_question") {
						hasAskQuestionCall = true;
						expectedAnswerStepIndices.add(stepIndex + 1 + toolCallIndex);
					}
				}
				if (hasAskQuestionCall) {
					relevantRecords.push(parsedRecord);
				} else {
					relevantRecords.push({
						step_index: stepIndex,
						source: parsedRecord.source,
						type: parsedRecord.type,
						status: parsedRecord.status,
					});
				}
			} else if (parsedRecord.source === "MODEL" && parsedRecord.type === "GENERIC") {
				const skeleton = {
					step_index: stepIndex,
					source: parsedRecord.source,
					type: parsedRecord.type,
					status: parsedRecord.status,
				};
				const recordIndex = relevantRecords.length;
				if (expectedAnswerStepIndices.has(stepIndex) && lineByteLength <= DIRECT_JSON_PARSE_LINE_BYTE_LIMIT) {
					relevantRecords.push(parsedRecord);
				} else {
					relevantRecords.push(skeleton);
					if (
						parsedRecord.status === "DONE" ||
						parsedRecord.status === "CANCELED" ||
						parsedRecord.status === "ERROR"
					) {
						deferredGenericRows.push({ recordIndex, stepIndex, start: lineStart, end: lineEnd });
					}
				}
			} else {
				relevantRecords.push({
					step_index: stepIndex,
					source: parsedRecord.source,
					type: parsedRecord.type,
					status: parsedRecord.status,
				});
			}

			lineStart = nextLineStart;
		}

		// 第二遍补解落在 expectedAnswerStepIndices 的 GENERIC 行（覆盖乱序落盘与超大行回答步骤）。
		for (const deferred of deferredGenericRows) {
			if (!expectedAnswerStepIndices.has(deferred.stepIndex)) continue;
			const lineByteLength = deferred.end - deferred.start;
			if (lineByteLength > OVERSIZED_GENERIC_ANSWER_DIRECT_PARSE_BYTE_LIMIT) {
				complete = false;
				continue;
			}
			const fullGenericRecord = parseTranscriptJsonRecord(
				fullBuffer.subarray(deferred.start, deferred.end).toString("utf8"),
			);
			if (!fullGenericRecord || !isValidAntigravityTranscriptRecordShape(fullGenericRecord)) {
				complete = false;
				continue;
			}
			relevantRecords[deferred.recordIndex] = fullGenericRecord;
		}

		const projected = projectAntigravityUserQuestionTranscriptRecordsWithDiagnostics(
			relevantRecords,
			input.sessionId,
		);
		if (projected.hasUnextractableAskQuestion) {
			complete = false;
		}
		return {
			exchanges: projected.exchanges,
			coverage: complete ? "complete" : "incomplete",
		};
	} catch {
		return { exchanges: [], coverage: "incomplete" };
	} finally {
		await fileHandle?.close();
	}
}

export async function recoverAntigravityUserQuestionsFromKnownConversation(
	input: AntigravityUserQuestionTranscriptRecoveryInput,
): Promise<RecoveredAntigravityUserQuestions> {
	const resolvedTranscriptPath = await resolveVerifiedAntigravityNativeTranscriptPath({
		conversationId: input.sessionId,
		recordedTranscriptPath: input.transcriptPath,
		homeDirectoryPath: input.homeDirectoryPath,
	});
	if (!resolvedTranscriptPath) {
		return { exchanges: [], coverage: "unavailable" };
	}

	const maximumBytesToRead = Math.max(
		1,
		input.maximumTranscriptBytesToRead ?? DEFAULT_MAXIMUM_TRANSCRIPT_BYTES_TO_READ,
	);
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const result = await readAndProjectAntigravityTranscriptOnce({
			resolvedTranscriptPath,
			sessionId: input.sessionId,
			maximumBytesToRead,
		});
		if (result !== "file_changed_during_read") {
			return result;
		}
	}
	return { exchanges: [], coverage: "incomplete" };
}
