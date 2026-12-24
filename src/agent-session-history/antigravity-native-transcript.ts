// Antigravity 原生转录路径解析、安全边界校验与记录辅助工具。
// 所有消费者共用同一规范路径布局与 <USER_REQUEST> 包装解包规则。
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import streamJson from "stream-json";
import Filter from "stream-json/filters/Filter.js";
import Stringer from "stream-json/Stringer.js";
import type { RuntimeLastAgentConversationPromptCacheReferenceObservation } from "../core/api-contract";
import { reportSuppressedFailure } from "../diagnostics/suppressed-failure-reporter";
import { isAntigravityConversationId } from "../terminal/antigravity-terminal-status";
import { parseTranscriptJsonRecord, type TranscriptJsonLineByteRange } from "./bounded-agent-transcript-reader";

const USER_REQUEST_OPEN_TAG = "<USER_REQUEST>";
const USER_REQUEST_CLOSE_TAG = "</USER_REQUEST>";
const LEADING_CONTEXT_SUMMARY_BEFORE_USER_REQUEST_PATTERN =
	/^<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>(?:\r?\n)?(?=<USER_REQUEST>)/u;
const TRAILING_ANTIGRAVITY_SYSTEM_TAGS = ["ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"] as const;

function stripTrailingAntigravitySystemBlocks(text: string): string {
	let current = text;
	while (true) {
		const trimmedEnd = current.trimEnd();
		let stripped = false;
		for (const tag of TRAILING_ANTIGRAVITY_SYSTEM_TAGS) {
			const closeTag = `</${tag}>`;
			const openTag = `<${tag}>`;
			if (!trimmedEnd.endsWith(closeTag)) continue;
			const openIndex = trimmedEnd.lastIndexOf(openTag, trimmedEnd.length - closeTag.length);
			if (openIndex < 0) continue;
			current = trimmedEnd.slice(0, openIndex).replace(/\r?\n$/u, "");
			stripped = true;
			break;
		}
		if (!stripped) return current;
	}
}

// agy 写入 transcript_full.jsonl 的 created_at 仅精确到整秒（毫秒位恒为 .000Z）。
// 与毫秒级下界比较时向下对齐到整秒底，避免同秒内产生的真实输入被误判为早于边界。
export function alignEpochMsFloorToAntigravitySecondPrecision(epochMs: number): number {
	return Math.floor(epochMs / 1000) * 1000;
}

export function getAntigravityUserHomeDirectoryPath(homeDirectoryPath?: string): string {
	const trimmed = homeDirectoryPath?.trim();
	if (trimmed) return trimmed;
	const envHome = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME;
	return envHome?.trim() || homedir();
}

export function buildAntigravityCliStorageRootPath(homeDirectoryPath?: string): string {
	return join(getAntigravityUserHomeDirectoryPath(homeDirectoryPath), ".gemini", "antigravity-cli");
}

export function buildAntigravityNativeTranscriptPath(homeDirectoryPath: string, conversationId: string): string | null {
	if (!isAntigravityConversationId(conversationId)) return null;
	return join(
		buildAntigravityCliStorageRootPath(homeDirectoryPath),
		"brain",
		conversationId,
		".system_generated",
		"logs",
		"transcript_full.jsonl",
	);
}

export function buildAntigravityConversationDatabasePath(
	homeDirectoryPath: string,
	conversationId: string,
): string | null {
	if (!isAntigravityConversationId(conversationId)) return null;
	return join(buildAntigravityCliStorageRootPath(homeDirectoryPath), "conversations", `${conversationId}.db`);
}

export function isCanonicalAntigravityNativeTranscriptPath(filePath: string, conversationId: string): boolean {
	if (!isAntigravityConversationId(conversationId)) return false;
	if (basename(filePath) !== "transcript_full.jsonl") return false;
	const logsDirectory = dirname(filePath);
	if (basename(logsDirectory) !== "logs") return false;
	const systemGeneratedDirectory = dirname(logsDirectory);
	if (basename(systemGeneratedDirectory) !== ".system_generated") return false;
	const conversationBrainDirectory = dirname(systemGeneratedDirectory);
	if (basename(conversationBrainDirectory).toLowerCase() !== conversationId.toLowerCase()) return false;
	const brainDirectory = dirname(conversationBrainDirectory);
	if (basename(brainDirectory) !== "brain") return false;
	const antigravityCliDirectory = dirname(brainDirectory);
	if (basename(antigravityCliDirectory) !== "antigravity-cli") return false;
	const geminiDirectory = dirname(antigravityCliDirectory);
	return basename(geminiDirectory) === ".gemini";
}

const ANTIGRAVITY_CREATED_SUBAGENT_CONVERSATION_ID_PATTERN =
	/^(?:(?:Created|Completed) At:[^\r\n]*\r?\n)*Created the following subagent:\r?\n\{[\s\S]{0,1024}?"conversationId"\s*:\s*"([^"]+)"/u;

export function deriveAntigravityHomeDirectoryFromCanonicalTranscriptPath(
	filePath: string,
	conversationId: string,
): string | null {
	if (!isCanonicalAntigravityNativeTranscriptPath(filePath, conversationId)) return null;
	// <home>/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
	return dirname(dirname(dirname(dirname(dirname(dirname(dirname(filePath)))))));
}

export function extractAntigravityCreatedSubagentConversationIds(record: Record<string, unknown>): string[] {
	if (
		record.source !== "MODEL" ||
		record.type !== "GENERIC" ||
		record.status !== "DONE" ||
		typeof record.content !== "string"
	)
		return [];
	const match = ANTIGRAVITY_CREATED_SUBAGENT_CONVERSATION_ID_PATTERN.exec(record.content);
	const candidate = match?.[1]?.trim();
	return candidate && isAntigravityConversationId(candidate) ? [candidate] : [];
}

async function resolveVerifiedExistingTranscriptCandidate(
	candidatePath: string,
	conversationId: string,
): Promise<string | null> {
	try {
		const metadata = await stat(candidatePath);
		if (!metadata.isFile()) return null;
		const resolvedPath = await realpath(candidatePath);
		return isCanonicalAntigravityNativeTranscriptPath(resolvedPath, conversationId) ? resolvedPath : null;
	} catch {
		return null;
	}
}

export async function resolveVerifiedAntigravityNativeTranscriptPath(input: {
	conversationId: string;
	recordedTranscriptPath?: string | null;
	homeDirectoryPath?: string;
}): Promise<string | null> {
	if (!isAntigravityConversationId(input.conversationId)) return null;
	const recordedTranscriptPath = input.recordedTranscriptPath?.trim();
	if (recordedTranscriptPath) {
		const verifiedRecorded = await resolveVerifiedExistingTranscriptCandidate(
			recordedTranscriptPath,
			input.conversationId,
		);
		if (verifiedRecorded) return verifiedRecorded;
		// 显式记录的路径若本身不符合 Antigravity 规范目录结构，拒绝静默回退到其他文件。
		if (!isCanonicalAntigravityNativeTranscriptPath(recordedTranscriptPath, input.conversationId)) return null;
	}
	const canonicalPath = buildAntigravityNativeTranscriptPath(
		getAntigravityUserHomeDirectoryPath(input.homeDirectoryPath),
		input.conversationId,
	);
	if (!canonicalPath) return null;
	return await resolveVerifiedExistingTranscriptCandidate(canonicalPath, input.conversationId);
}

export function unwrapAntigravityUserInputContent(rawContent: string): string {
	// Compaction 后 Antigravity 会在 <USER_REQUEST> 之前拼接 <CONTEXT_SUMMARY>...</CONTEXT_SUMMARY>。
	// 非贪婪且仅当紧跟 <USER_REQUEST> 时剥离，防止正文自身出现 </CONTEXT_SUMMARY> 造成错切。
	const working = rawContent.replace(LEADING_CONTEXT_SUMMARY_BEFORE_USER_REQUEST_PATTERN, "");
	if (!working.startsWith(USER_REQUEST_OPEN_TAG)) return rawContent;
	const afterOpenTag = working.slice(USER_REQUEST_OPEN_TAG.length).replace(/^\r?\n/u, "");
	// 从末尾反向剥离完整闭合的系统附注块，避免正文自身提及 <ADDITIONAL_METADATA> 时被左向正则提前吞掉。
	// 同时裁掉 </USER_REQUEST> 后的尾部空白/换行，避免无附注的闭合记录被误判为截断。
	const strippedTrailing = stripTrailingAntigravitySystemBlocks(afterOpenTag).trimEnd();
	if (strippedTrailing.endsWith(USER_REQUEST_CLOSE_TAG)) {
		return strippedTrailing.slice(0, strippedTrailing.length - USER_REQUEST_CLOSE_TAG.length).replace(/\r?\n$/u, "");
	}
	// 超长提示词可能被截断而缺失闭合 </USER_REQUEST>，此时剥离开头包装标签并保留全部剩余正文。
	return afterOpenTag;
}

export function parseAntigravityTranscriptRecordTimestampMs(record: Record<string, unknown>): number {
	const raw = record.created_at ?? record.timestamp ?? record.createdAt;
	return typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : Number.NaN;
}

export function isValidAntigravityTranscriptRecordShape(record: Record<string, unknown>): boolean {
	return (
		typeof record.step_index === "number" &&
		Number.isInteger(record.step_index) &&
		record.step_index >= 0 &&
		typeof record.source === "string" &&
		record.source.length > 0 &&
		typeof record.type === "string" &&
		record.type.length > 0
	);
}

// PreInvocation 追加的上下文也会写成 USER_INPUT。它不能占用回答步号、推进提问水位或触发 rewind。
export function isAntigravityQuestionTrackingRecord(record: Record<string, unknown>): boolean {
	return (
		isValidAntigravityTranscriptRecordShape(record) &&
		record.isSidechain !== true &&
		!(record.source === "SYSTEM_SDK" && record.type === "USER_INPUT")
	);
}

export interface AntigravityPendingAskQuestionStep {
	stepIndex: number;
	toolCallIndex?: number;
	expectedAnswerStepIndex: number;
	lastToolStepIndex: number;
	observedAtMs: number;
}

export interface AntigravityTranscriptTailStepObservation {
	highestStepIndex: number;
	highestTurnProgressionStepIndex: number | null;
	highestTurnProgressionObservedAtMs?: number | null;
	observedStepIndices: number[];
	pendingAskQuestion: AntigravityPendingAskQuestionStep | null;
	// 同条 PLANNER_RESPONSE 中尚未闭合的全部 ask_question 批次（供跨批次增量游标续接后续提问）。
	pendingAskQuestionBatch?: AntigravityPendingAskQuestionStep[];
	// 本批观测是否涉及 ask_question 的发起、回答、取消或越过（供实时账本对账按需唤醒）。
	observedAskQuestionLifecycleActivity?: boolean;
	// 本批观测到 agy rewind 复用较小 step_index（通知下游重置单调步骤水位）。
	observedStepIndexRewind?: boolean;
}

export interface AntigravityTranscriptTailStepTrackerObserveOptions {
	// 反向补读（>256 KiB 基线后缀扫描）必须显式传 "reverse_backfill"，严禁把逆序历史记录误判为 rewind。
	order?: "chronological" | "reverse_backfill";
	onStepIndexRewind?: () => void;
}

export interface AntigravityTranscriptTailStepTracker {
	observe(record: Record<string, unknown>, options?: AntigravityTranscriptTailStepTrackerObserveOptions): void;
	finalize(): AntigravityTranscriptTailStepObservation | null;
}

const ANTIGRAVITY_ASK_QUESTION_TOOL_NAME = "ask_question";
const MAX_OBSERVED_ANTIGRAVITY_TAIL_STEP_INDICES = 64;

function findAntigravityAskQuestionToolCallIndices(toolCalls: unknown): number[] {
	if (!Array.isArray(toolCalls)) return [];
	const indices: number[] = [];
	for (let index = 0; index < toolCalls.length; index += 1) {
		const call = toolCalls[index];
		if (
			typeof call === "object" &&
			call !== null &&
			"name" in call &&
			call.name === ANTIGRAVITY_ASK_QUESTION_TOOL_NAME
		) {
			indices.push(index);
		}
	}
	return indices;
}

export interface AntigravityTranscriptTailStepTrackerInitialState {
	highestStepIndex: number;
	highestTurnProgressionStepIndex: number | null;
	highestTurnProgressionObservedAtMs?: number | null;
	observedStepIndices: readonly number[];
	trackedPendingAskQuestions?: readonly AntigravityPendingAskQuestionStep[];
	// 兼容旧游标字段（单标量）。
	trackedPendingAskQuestionAnswerStepIndex?: number | null;
}

// 追踪 Antigravity transcript 尾部步骤，识别未闭合的 ask_question 工具调用（agy CLI 在用户作答前
// 标题常滞留在 tool_use/working，转录末尾停在含 ask_question 的 PLANNER_RESPONSE(DONE)）。
// 支持接收上一次增量游标已观测的步骤状态，避免跨批乱序或重复补写重新打开已作答的问题；
// 仅在正序扫描且观测到时间戳未倒流的 USER_EXPLICIT/USER_INPUT 步号回退时判定 rewind，
// 防止反向补读或 PLANNER_RESPONSE 乱序补写触发假 rewind。
export function createAntigravityTranscriptTailStepTracker(
	initialState?: AntigravityTranscriptTailStepTrackerInitialState | null,
): AntigravityTranscriptTailStepTracker {
	let highestStepIndex = initialState?.highestStepIndex ?? -1;
	let highestTurnProgressionStepIndex: number | null = initialState?.highestTurnProgressionStepIndex ?? null;
	let highestTurnProgressionObservedAtMs: number | null = initialState?.highestTurnProgressionObservedAtMs ?? null;
	const observedStepIndices = new Set<number>(initialState?.observedStepIndices ?? []);
	const observedExplicitUserInputStepIndices = new Set<number>();
	let trackedPendingAnswerStepIndex = initialState?.trackedPendingAskQuestionAnswerStepIndex ?? null;
	let latestAskQuestionBatch: AntigravityPendingAskQuestionStep[] = [
		...(initialState?.trackedPendingAskQuestions ?? []),
	];
	let observedAskQuestionLifecycleActivity = false;
	let observedStepIndexRewind = false;

	return {
		observe(record: Record<string, unknown>, options?: AntigravityTranscriptTailStepTrackerObserveOptions): void {
			if (!isAntigravityQuestionTrackingRecord(record)) return;
			const isReverseBackfill = options?.order === "reverse_backfill";
			const stepIndex = record.step_index as number;
			const observedAtMs = parseAntigravityTranscriptRecordTimestampMs(record);
			const hasValidObservedAtMs = Number.isFinite(observedAtMs) && observedAtMs > 0;
			const isTurnProgressionRecord =
				record.type === "USER_INPUT" || record.type === "PLANNER_RESPONSE" || record.type === "ERROR_MESSAGE";
			const isExplicitUserInput = record.source === "USER_EXPLICIT" && record.type === "USER_INPUT";

			// 仅在正序消费时，遇到时间戳未倒流的 USER_EXPLICIT/USER_INPUT 步号回退或重复，才判定为真实 agy rewind。
			// PLANNER_RESPONSE 乱序补写与 >256 KiB 反向补读绝不触发 rewind。
			if (
				!isReverseBackfill &&
				isExplicitUserInput &&
				highestTurnProgressionStepIndex !== null &&
				(stepIndex < highestTurnProgressionStepIndex ||
					(stepIndex === highestTurnProgressionStepIndex &&
						(observedExplicitUserInputStepIndices.has(stepIndex) || observedStepIndices.has(stepIndex)))) &&
				(highestTurnProgressionObservedAtMs === null ||
					!hasValidObservedAtMs ||
					observedAtMs >= highestTurnProgressionObservedAtMs)
			) {
				observedStepIndexRewind = true;
				options?.onStepIndexRewind?.();
				for (const existing of [...observedStepIndices]) {
					if (existing >= stepIndex) observedStepIndices.delete(existing);
				}
				for (const existing of [...observedExplicitUserInputStepIndices]) {
					if (existing >= stepIndex) observedExplicitUserInputStepIndices.delete(existing);
				}
				highestStepIndex = stepIndex;
				highestTurnProgressionStepIndex = stepIndex;
				highestTurnProgressionObservedAtMs = hasValidObservedAtMs ? observedAtMs : null;
				latestAskQuestionBatch = latestAskQuestionBatch.filter((item) => item.stepIndex < stepIndex);
				if (trackedPendingAnswerStepIndex !== null && trackedPendingAnswerStepIndex >= stepIndex) {
					trackedPendingAnswerStepIndex = null;
					observedAskQuestionLifecycleActivity = true;
				}
			}

			observedStepIndices.add(stepIndex);
			if (stepIndex > highestStepIndex) highestStepIndex = stepIndex;
			if (isExplicitUserInput) observedExplicitUserInputStepIndices.add(stepIndex);
			if (isTurnProgressionRecord) {
				if (highestTurnProgressionStepIndex === null || stepIndex > highestTurnProgressionStepIndex) {
					highestTurnProgressionStepIndex = stepIndex;
					if (hasValidObservedAtMs) {
						highestTurnProgressionObservedAtMs =
							highestTurnProgressionObservedAtMs === null
								? observedAtMs
								: Math.max(highestTurnProgressionObservedAtMs, observedAtMs);
					}
				} else if (stepIndex === highestTurnProgressionStepIndex && hasValidObservedAtMs) {
					highestTurnProgressionObservedAtMs =
						highestTurnProgressionObservedAtMs === null
							? observedAtMs
							: Math.max(highestTurnProgressionObservedAtMs, observedAtMs);
				}
				if (trackedPendingAnswerStepIndex !== null && stepIndex > trackedPendingAnswerStepIndex) {
					observedAskQuestionLifecycleActivity = true;
				}
				if (latestAskQuestionBatch.some((item) => stepIndex > item.stepIndex)) {
					observedAskQuestionLifecycleActivity = true;
				}
			}
			if (
				!isReverseBackfill &&
				trackedPendingAnswerStepIndex !== null &&
				stepIndex === trackedPendingAnswerStepIndex &&
				record.source === "MODEL" &&
				record.type === "GENERIC" &&
				(record.status === "DONE" || record.status === "CANCELED" || record.status === "ERROR")
			) {
				observedAskQuestionLifecycleActivity = true;
			}
			if (
				!isReverseBackfill &&
				latestAskQuestionBatch.some((item) => item.expectedAnswerStepIndex === stepIndex) &&
				record.source === "MODEL" &&
				record.type === "GENERIC" &&
				(record.status === "DONE" || record.status === "CANCELED" || record.status === "ERROR")
			) {
				observedAskQuestionLifecycleActivity = true;
			}
			if (
				record.source === "MODEL" &&
				record.type === "PLANNER_RESPONSE" &&
				record.status === "DONE" &&
				Array.isArray(record.tool_calls)
			) {
				const askQuestionToolIndices = findAntigravityAskQuestionToolCallIndices(record.tool_calls);
				if (askQuestionToolIndices.length > 0) {
					if (!isReverseBackfill) observedAskQuestionLifecycleActivity = true;
					const latestBatchStepIndex = latestAskQuestionBatch[0]?.stepIndex ?? -1;
					if (hasValidObservedAtMs && stepIndex >= latestBatchStepIndex) {
						const lastToolStepIndex = stepIndex + record.tool_calls.length;
						latestAskQuestionBatch = askQuestionToolIndices.slice(0, 16).map((toolCallIndex) => ({
							stepIndex,
							toolCallIndex,
							expectedAnswerStepIndex: stepIndex + 1 + toolCallIndex,
							lastToolStepIndex,
							observedAtMs,
						}));
					}
				}
			}
		},
		finalize(): AntigravityTranscriptTailStepObservation | null {
			if (highestStepIndex < 0) return null;
			// 同条 PLANNER_RESPONSE 含多个 ask_question 时，保留全部尚未闭合的调用并指向第一个，与面板展示顺序一致。
			const remainingPendingBatch = latestAskQuestionBatch.filter(
				(candidate) =>
					!observedStepIndices.has(candidate.expectedAnswerStepIndex) &&
					highestStepIndex <= candidate.lastToolStepIndex &&
					(highestTurnProgressionStepIndex === null || highestTurnProgressionStepIndex <= candidate.stepIndex),
			);
			const pendingAskQuestion = remainingPendingBatch[0] ?? null;
			const sortedStepIndices = Array.from(observedStepIndices)
				.sort((left, right) => left - right)
				.slice(-MAX_OBSERVED_ANTIGRAVITY_TAIL_STEP_INDICES);
			return {
				highestStepIndex,
				highestTurnProgressionStepIndex,
				highestTurnProgressionObservedAtMs,
				observedStepIndices: sortedStepIndices,
				pendingAskQuestion,
				pendingAskQuestionBatch: remainingPendingBatch,
				observedAskQuestionLifecycleActivity: observedAskQuestionLifecycleActivity || pendingAskQuestion !== null,
				...(observedStepIndexRewind ? { observedStepIndexRewind: true } : {}),
			};
		},
	};
}

export function readAntigravityNativePromptCacheReference(
	record: Record<string, unknown>,
	nativeSessionId: string,
): RuntimeLastAgentConversationPromptCacheReferenceObservation | null {
	const stepIndex = record.step_index;
	if (
		record.source !== "MODEL" ||
		record.type !== "PLANNER_RESPONSE" ||
		record.status !== "DONE" ||
		record.isSidechain === true ||
		record.synthetic === true ||
		record.isMeta === true ||
		record.isCompactSummary === true ||
		typeof stepIndex !== "number" ||
		!Number.isSafeInteger(stepIndex) ||
		stepIndex < 0
	)
		return null;
	const observedAtMs = parseAntigravityTranscriptRecordTimestampMs(record);
	if (!Number.isFinite(observedAtMs) || observedAtMs <= 0) return null;
	return {
		observedAtMs,
		evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		antigravityNativeResponse: {
			nativeSessionId,
			stepIndex,
			modelId: typeof record.model === "string" ? record.model.trim() || null : null,
		},
	};
}

const ANTIGRAVITY_CACHE_REFERENCE_RECORD_FIELDS = new Set([
	"step_index",
	"source",
	"type",
	"status",
	"model",
	"created_at",
	"timestamp",
	"createdAt",
	"sessionId",
	"isSidechain",
	"synthetic",
	"isMeta",
	"isCompactSummary",
]);

// 跨块记录可能携带大段工具输出或响应正文。只组装用于校验和缓存参考的顶层字段。
export async function readAntigravityPromptCacheRecordFromRange(
	path: string,
	range: TranscriptJsonLineByteRange,
	signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
	const metadataChunks: Buffer[] = [];
	let metadataBytes = 0;
	try {
		await pipeline(
			createReadStream(path, { start: range.startByteOffset, end: range.endByteOffsetExclusive - 1 }),
			streamJson.parser({ packValues: false, packKeys: true }),
			new Filter({
				filter: (stack) =>
					(stack.length === 1 &&
						typeof stack[0] === "string" &&
						ANTIGRAVITY_CACHE_REFERENCE_RECORD_FIELDS.has(stack[0])) ||
					(stack.length === 3 && stack[0] === "tool_calls" && typeof stack[1] === "number" && stack[2] === "name"),
			}),
			new Stringer(),
			new Writable({
				write(chunk: Buffer, _encoding, callback) {
					metadataBytes += chunk.length;
					if (metadataBytes > 16 * 1024) {
						callback(new Error("Antigravity 缓存响应元数据超出读取预算。"));
						return;
					}
					metadataChunks.push(chunk);
					callback();
				},
			}),
			{ signal },
		);
		return parseTranscriptJsonRecord(Buffer.concat(metadataChunks).toString("utf8"));
	} catch (error) {
		if (signal?.aborted) return null;
		reportSuppressedFailure("antigravity-native-transcript.cache-response-metadata", error);
		return null;
	}
}
