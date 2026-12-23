import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { readAppendedCompleteJsonLines } from "agent-conversation-exploration-thread-graph/harness-claude-code";
import { z } from "zod";
import { withRunningCodexAppServerControlSocketConnection } from "../codex-native-session-protocol/codex-app-server-request-connection";
import { selectLatestAntigravityNativePromptCacheReference } from "../core/agent-conversation-activity-observation";
import type {
	RuntimeLastAgentConversationPromptCacheReferenceObservation,
	RuntimeLastEffectiveAgentConversationActivityObservation,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import type { CodexNativeAgentTurnExecutionObservation } from "../core/codex-native-agent-turn-execution-observation";
import {
	type CodexNativeDirectInputReadinessObservation,
	isCodexAwaitingInputNativeReconciliationCandidate,
} from "../core/codex-native-direct-input-readiness";
import {
	type AntigravityPendingAskQuestionStep,
	type AntigravityTranscriptTailStepObservation,
	alignEpochMsFloorToAntigravitySecondPrecision,
	createAntigravityTranscriptTailStepTracker,
	parseAntigravityTranscriptRecordTimestampMs,
	readAntigravityNativePromptCacheReference,
	readAntigravityPromptCacheRecordFromRange,
	resolveVerifiedAntigravityNativeTranscriptPath,
} from "./antigravity-native-transcript";
import {
	parseTranscriptJsonRecord,
	readBoundedJsonLines,
	readCompleteJsonLinesBackwards,
	splitCompleteJsonLines,
} from "./bounded-agent-transcript-reader";
import {
	type CodexCurrentNativeTurnToolActivityReadCursor,
	readCodexCurrentNativeTurnToolActivity,
} from "./codex-current-native-turn-tool-activity-reader";
import {
	readCodexNativeAgentTurnExecution,
	withCodexNativeObservationReadSlot,
} from "./codex-native-agent-turn-execution-reader";
import { supplementCodexNativeTurnExecutionWithTranscriptEvidence } from "./codex-native-turn-completion-transcript-evidence";
import {
	type CodexPromptSubmissionAcceptanceReconciliation,
	reconcileCodexPromptSubmissionAcceptance,
} from "./codex-prompt-submission-acceptance-reconciliation";
import {
	type KimiNativeConversationActivityReadCursor,
	readKimiNativeConversationActivity,
} from "./kimi-native-conversation-activity-reader";
import {
	isClaudeCodeUserInterruptionMarkerRecord,
	type NativeAgentConversationTranscriptActivityObservation,
	parseNativeAgentConversationTranscriptActivity,
} from "./native-agent-conversation-transcript-activity";
import { transcriptMetadataMatchesNativeConversationIdentity } from "./persisted-agent-transcript-last-conversation-progress-probe";
import { extractSubmittedUserPromptFromTranscriptRecord } from "./submitted-user-prompt-transcript-record-parser";

export const MAX_INCREMENTAL_NATIVE_ACTIVITY_TRANSCRIPT_READ_BYTES = 256 * 1024;
const MAX_ANTIGRAVITY_CACHE_REFERENCE_TRANSCRIPT_READ_BYTES = 24 * 1024 * 1024;
export const MAX_RECENT_CODEX_NATIVE_ACTIVITY_TURNS = 32;
const MAX_REMEMBERED_NATIVE_ACTIVITY_EVENT_IDS = 512;

interface CodexFullMessageSummaryPageReadFrame {
	summaryPageCursor: string | null;
	turnIdSequenceDigest: string;
}
type CodexFullMessagePageReadRecovery =
	| {
			phase: "locating_predecessor";
			nextSummaryPageCursor: string;
			newerSummaryPages: CodexFullMessageSummaryPageReadFrame[];
	  }
	| {
			phase: "reading_full_pages";
			summaryPagesPendingFullRead: CodexFullMessageSummaryPageReadFrame[];
	  }
	| { phase: "establishing_rewind_baseline" };

export type NativeAgentConversationActivityReadCursor =
	| KimiNativeConversationActivityReadCursor
	| {
			transport: "transcript";
			fileIdentity: string;
			nextByteOffset: number;
			baselineAtMs: number;
			seenEventIds: string[];
			antigravityTailStepState?: {
				highestStepIndex: number;
				highestTurnProgressionStepIndex: number | null;
				highestTurnProgressionObservedAtMs?: number | null;
				observedStepIndices: number[];
				trackedPendingAskQuestions?: AntigravityPendingAskQuestionStep[];
				trackedPendingAskQuestionAnswerStepIndex?: number | null;
			};
	  }
	| {
			transport: "codex_control";
			predecessorTurnId: string | null;
			lastAcceptedUserInputItemId?: string | null;
			activityProjectionWasOverBudget?: boolean;
			acceptedSummaryUserInputEventIdsPendingFullRead?: string[];
			fullMessagePageReadRecovery?: CodexFullMessagePageReadRecovery;
			seenEventIds: string[];
	  };
// 回退后步号可复用，也可能再次超过旧水位。用量和缓存参考并不保证同时持久化。
export function shouldResetAntigravityRewindBaseline(
	previous: RuntimeLastAgentConversationPromptCacheReferenceObservation | null | undefined,
	latest: RuntimeLastAgentConversationPromptCacheReferenceObservation | undefined,
	hasUsage: boolean,
	rewindAtMs: number | undefined,
): boolean {
	if (
		previous?.evidenceKind ===
		"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request"
	)
		return rewindAtMs !== undefined && rewindAtMs > previous.observedAtMs;
	const before = previous?.antigravityNativeResponse;
	if (!before) return !!previous || hasUsage;
	const after = latest?.antigravityNativeResponse;
	return (
		!after ||
		before.nativeSessionId !== after.nativeSessionId ||
		before.stepIndex !== after.stepIndex ||
		previous.observedAtMs !== latest.observedAtMs
	);
}

export interface NativeAgentConversationActivityReadResult {
	events: NativeAgentConversationTranscriptActivityObservation[];
	cursor: NativeAgentConversationActivityReadCursor | null;
	// 基线和增量都读请求参考。基线只作缓存补证，不重放历史活动或接受边沿。
	antigravityPromptCacheReferenceObservation?: RuntimeLastAgentConversationPromptCacheReferenceObservation;
	antigravityBaselineContainsRewind?: boolean;
	antigravityBaselineRewindAtMs?: number;
	antigravityEndsInCheckpoint?: boolean;
	// 基线与增量共享尾部步骤观测：用于在 agy 标题卡在 tool_use/working 时识别未闭合 ask_question 及其解除。
	antigravityTranscriptTailStepObservation?: AntigravityTranscriptTailStepObservation;
	moreAppendedTranscriptBytesRemain?: boolean;
	promptSubmissionAcceptanceReconciliation?: CodexPromptSubmissionAcceptanceReconciliation | null;
	codexNativeDirectInputReadiness?: CodexNativeDirectInputReadinessObservation;
	codexNativeAgentTurnExecution?: CodexNativeAgentTurnExecutionObservation;
	codexNativeAgentTurnExecutionReadFailure?: string;
	nativeActivityProjectionReadFailure?: string;
	codexFullMessageReadContinuation?: { progressToken: string; madeProgress: boolean };
	codexToolTranscriptCursor?: CodexCurrentNativeTurnToolActivityReadCursor;
	// 建立转录基线时已在其中的、本代启动之后的真人输入。只作历史补证（启动首发、卡片候选），
	// 绝不当作实时接受边沿：接管重启时这些输入早已处理过，重放会重开回合。
	// 数量受基线窗口约束，不另截断——截断会把有歧义的输入看成唯一。
	acceptedUserInputsAlreadyPresentWhenBaselineWasEstablished?: NativeAgentConversationTranscriptActivityObservation[];
	// 窗口是否覆盖本代启动以来的全部记录；false 时下游不得据此判断「唯一匹配」。
	acceptedUserInputsBaselineCoversWholeIncarnation?: boolean;
	// 本次新读到的 Claude 用户中断标记（见 isClaudeCodeUserInterruptionMarkerRecord），按转录顺序。
	claudeCodeUserInterruptionMarkers?: { eventId: string; observedAtMs: number }[];
}
export interface ReadNativeAgentConversationActivityInput {
	workspaceId: string;
	summary: RuntimeTaskSessionSummary;
	cursor: NativeAgentConversationActivityReadCursor | null;
	observedAtMs: number;
	signal?: AbortSignal;
	codexToolTranscriptCursor?: CodexCurrentNativeTurnToolActivityReadCursor | null;
	// false 仅跳过独立执行状态查询，保留原生消息活动与输入接受核验。
	shouldReadCodexNativeAgentTurnExecution?: boolean;
	shouldReconcilePromptSubmissionAcceptance?: boolean;
	forcePromptSubmissionAcceptanceReconciliation?: boolean;
}

function rememberEventIds(ids: Iterable<string>): string[] {
	return [...new Set(ids)].slice(-MAX_REMEMBERED_NATIVE_ACTIVITY_EVENT_IDS);
}

// Claude 工具结果会超过单次解析窗口。跨过超长行时只找换行，不拼接或解析大正文，
// 每轮最多扫描 8 MiB。上一个字节即行边界证据，自动续跑只保存偏移也能安全继续。
async function readClaudeActivityLines(path: string, offset: number, size: number, signal?: AbortSignal) {
	const budget = MAX_INCREMENTAL_NATIVE_ACTIVITY_TRANSCRIPT_READ_BYTES;
	let completeLines: string[] = [];
	let nextByteOffset = offset;
	if (offset < size) {
		const file = await open(path, "r");
		try {
			const buffer = Buffer.allocUnsafe(Math.min(budget, size - offset) + 1);
			const scanLimit = Math.min(size, offset + 8 * 1024 * 1024);
			while (nextByteOffset < scanLimit) {
				signal?.throwIfAborted();
				const prefix = nextByteOffset > 0 ? 1 : 0;
				const length = Math.min(budget, scanLimit - nextByteOffset);
				const { bytesRead } = await file.read(buffer, 0, length + prefix, nextByteOffset - prefix);
				if (bytesRead < length + prefix) return null;
				const bytes = buffer.subarray(prefix, bytesRead);
				const skipping = prefix > 0 && buffer[0] !== 0x0a;
				const end = bytes.lastIndexOf(0x0a);
				if (end >= 0) {
					const start = skipping ? bytes.indexOf(0x0a) + 1 : 0;
					completeLines = splitCompleteJsonLines(bytes.subarray(start, end + 1), "file_start");
					nextByteOffset += end + 1;
					break;
				}
				// 正常半行留在行首等下次追加，绝不把超长行尾部误当成新的输入。
				if (!skipping && length < budget) break;
				nextByteOffset += length;
			}
		} finally {
			await file.close();
		}
	}
	return {
		completeLines,
		nextByteOffset,
		appendedBytesRemainBeyondIncrementalReadBudget:
			nextByteOffset < size && (nextByteOffset > offset || size - offset > budget),
	};
}

export async function readExactNativeTranscriptActivity(
	input: Pick<ReadNativeAgentConversationActivityInput, "cursor" | "observedAtMs" | "signal"> & {
		summary: Pick<RuntimeTaskSessionSummary, "agentId" | "agentNativeConversationSessionIdentity" | "startedAt">;
	},
): Promise<NativeAgentConversationActivityReadResult | null> {
	const identity = input.summary.agentNativeConversationSessionIdentity;
	if (
		!identity ||
		!["claude", "omp", "antigravity"].includes(identity.sourceAgentId) ||
		identity.sourceAgentId !== input.summary.agentId
	)
		return null;
	const path =
		identity.sourceAgentId === "antigravity"
			? await resolveVerifiedAntigravityNativeTranscriptPath({
					conversationId: identity.nativeSessionId,
					recordedTranscriptPath: identity.transcriptPath,
				})
			: identity.transcriptPath;
	if (!path) return null;
	const metadata = await stat(path);
	if (!metadata.isFile()) return null;
	const fileIdentity = `${metadata.dev}:${metadata.ino}`;
	const cursor = input.cursor?.transport === "transcript" ? input.cursor : null;
	let cacheReference: RuntimeLastAgentConversationPromptCacheReferenceObservation | null = null;
	const isIncrementalRead = Boolean(
		cursor && cursor.fileIdentity === fileIdentity && metadata.size >= cursor.nextByteOffset,
	);
	const antigravityTailStepTracker =
		identity.sourceAgentId === "antigravity"
			? createAntigravityTranscriptTailStepTracker(isIncrementalRead ? cursor?.antigravityTailStepState : null)
			: null;
	let rewindAtMs: number | undefined;
	let endsInCheckpoint = false;
	const observeStep = (record: Record<string, unknown>) => {
		if (!antigravityTailStepTracker || record.isSidechain === true) return;
		const incoming = readAntigravityNativePromptCacheReference(record, identity.nativeSessionId);
		if (incoming) cacheReference = selectLatestAntigravityNativePromptCacheReference(cacheReference, incoming);
		if (record.source === "SYSTEM" && record.type === "CHECKPOINT") endsInCheckpoint = true;
		else if (
			record.source === "MODEL" &&
			record.type === "PLANNER_RESPONSE" &&
			record.status === "DONE" &&
			!record.isMeta &&
			!record.synthetic &&
			!record.isCompactSummary
		)
			endsInCheckpoint = false;
		antigravityTailStepTracker.observe(record, {
			onStepIndexRewind: () => {
				cacheReference = null;
				const at = parseAntigravityTranscriptRecordTimestampMs(record);
				rewindAtMs = Number.isFinite(at) ? at : undefined;
				endsInCheckpoint = false;
			},
		});
	};
	if (!cursor || cursor.fileIdentity !== fileIdentity || metadata.size < cursor.nextByteOffset) {
		// 重启、身份更换、转录替换或截断只建立新基线，不重放历史的接受边沿。
		const baseline = await readBoundedJsonLines(
			path,
			metadata.size,
			MAX_INCREMENTAL_NATIVE_ACTIVITY_TRANSCRIPT_READ_BYTES,
			identity.sourceAgentId,
		);
		const contiguousTailStart = baseline.lines.length - (baseline.contiguousTailLineCount ?? baseline.lines.length);
		const seenEventIds: string[] = [];
		const acceptedUserInputsSinceIncarnationStarted: NativeAgentConversationTranscriptActivityObservation[] = [];
		let latestClaudeCodeUserInterruptionMarker: { eventId: string; observedAtMs: number } | null = null;
		const rawIncarnationStartedAtMs = input.summary.startedAt;
		const incarnationStartedAtMs =
			identity.sourceAgentId === "antigravity" && typeof rawIncarnationStartedAtMs === "number"
				? alignEpochMsFloorToAntigravitySecondPrecision(rawIncarnationStartedAtMs)
				: rawIncarnationStartedAtMs;
		// 窗口覆盖本代启动以来的全部记录（整份读完，或窗口里已出现本代启动之前的记录），才能据此判断唯一性。
		let baselineCoversWholeIncarnation =
			!baseline.transcriptWasTruncated && metadata.size <= MAX_INCREMENTAL_NATIVE_ACTIVITY_TRANSCRIPT_READ_BYTES;
		for (const [index, line] of baseline.lines.entries()) {
			const record = parseTranscriptJsonRecord(line);
			if (!record) continue;
			if (!transcriptMetadataMatchesNativeConversationIdentity(identity, record)) return null;
			if (index >= contiguousTailStart && metadata.size <= MAX_INCREMENTAL_NATIVE_ACTIVITY_TRANSCRIPT_READ_BYTES) {
				observeStep(record);
			}
			const rawRecordTimestamp = record.timestamp ?? record.createdAt ?? record.created_at;
			const recordTimestampMs =
				typeof rawRecordTimestamp === "number"
					? rawRecordTimestamp
					: typeof rawRecordTimestamp === "string"
						? Date.parse(rawRecordTimestamp)
						: Number.NaN;
			const recordIsFromThisIncarnation =
				typeof incarnationStartedAtMs === "number" &&
				Number.isFinite(recordTimestampMs) &&
				recordTimestampMs >= incarnationStartedAtMs;
			if (
				typeof incarnationStartedAtMs === "number" &&
				Number.isFinite(recordTimestampMs) &&
				!recordIsFromThisIncarnation
			)
				baselineCoversWholeIncarnation = true;
			// 中断标记可能早于观察器首次读取（例如 runtime 离线期间按了 Esc）；只取本代启动之后最新的一条。
			if (identity.sourceAgentId === "claude" && isClaudeCodeUserInterruptionMarkerRecord(record)) {
				if (typeof record.uuid === "string" && recordIsFromThisIncarnation) {
					const markerEventId = `claude:${identity.nativeSessionId}:${record.uuid}`;
					seenEventIds.push(markerEventId);
					latestClaudeCodeUserInterruptionMarker = { eventId: markerEventId, observedAtMs: recordTimestampMs };
				}
				continue;
			}
			const activity = parseNativeAgentConversationTranscriptActivity({ identity, record, serializedRecord: line });
			if (activity?.eventId) seenEventIds.push(activity.eventId);
			// argv 首发在观察器首次读取前就已写进转录；只收本代启动之后的，旧代输入不能冒领本代回执。
			if (
				activity?.eventId &&
				activity.activityKind === "accepted_user_input" &&
				activity.evidenceKind === "native_user_prompt_acceptance" &&
				typeof incarnationStartedAtMs === "number" &&
				activity.observedAtMs >= incarnationStartedAtMs
			)
				acceptedUserInputsSinceIncarnationStarted.push(activity);
		}
		if (
			identity.sourceAgentId === "antigravity" &&
			metadata.size > MAX_INCREMENTAL_NATIVE_ACTIVITY_TRANSCRIPT_READ_BYTES
		) {
			// 大文件只收集有界连续后缀的步骤元数据，再按正序识别回退。不能把倒读次序当成历史。
			const steps: Record<string, unknown>[] = [];
			for await (const line of readCompleteJsonLinesBackwards(path, metadata.size, {
				maximumBytesToRead: MAX_ANTIGRAVITY_CACHE_REFERENCE_TRANSCRIPT_READ_BYTES,
				signal: input.signal,
			})) {
				const record =
					typeof line === "string"
						? parseTranscriptJsonRecord(line)
						: await readAntigravityPromptCacheRecordFromRange(path, line, input.signal);
				if (!record) continue;
				if (!transcriptMetadataMatchesNativeConversationIdentity(identity, record)) return null;
				if (record.isSidechain === true) continue;
				const {
					step_index,
					source,
					type,
					status,
					created_at,
					createdAt,
					timestamp,
					model,
					synthetic,
					isMeta,
					isCompactSummary,
					tool_calls,
				} = record;
				steps.push({
					step_index,
					source,
					type,
					status,
					created_at,
					createdAt,
					timestamp,
					model,
					synthetic,
					isMeta,
					isCompactSummary,
					tool_calls: Array.isArray(tool_calls)
						? tool_calls.map((tool) => ({
								name: typeof tool === "object" && tool && "name" in tool ? tool.name : null,
							}))
						: undefined,
				});
			}
			for (const step of steps.reverse()) observeStep(step);
		}
		const antigravityTailStepObservation = antigravityTailStepTracker?.finalize() ?? null;
		const antigravityBaselineContainsRewind = antigravityTailStepObservation?.observedStepIndexRewind === true;
		// 只矫正水位，不重放历史回退。已闭合的提问仍需唤醒账本对账。
		if (antigravityTailStepObservation) delete antigravityTailStepObservation.observedStepIndexRewind;
		return {
			...(antigravityBaselineContainsRewind
				? { antigravityBaselineContainsRewind, antigravityBaselineRewindAtMs: rewindAtMs }
				: {}),
			...(endsInCheckpoint ? { antigravityEndsInCheckpoint: true } : {}),
			events: [],
			...(cacheReference ? { antigravityPromptCacheReferenceObservation: cacheReference } : {}),
			...(antigravityTailStepObservation
				? { antigravityTranscriptTailStepObservation: antigravityTailStepObservation }
				: {}),
			cursor:
				baseline.nextCompleteLineByteOffset === null
					? null
					: {
							transport: "transcript",
							fileIdentity,
							nextByteOffset: baseline.nextCompleteLineByteOffset ?? metadata.size,
							baselineAtMs: input.observedAtMs,
							seenEventIds: rememberEventIds(seenEventIds),
							...(antigravityTailStepObservation
								? {
										antigravityTailStepState: {
											highestStepIndex: antigravityTailStepObservation.highestStepIndex,
											highestTurnProgressionStepIndex:
												antigravityTailStepObservation.highestTurnProgressionStepIndex,
											highestTurnProgressionObservedAtMs:
												antigravityTailStepObservation.highestTurnProgressionObservedAtMs ?? null,
											observedStepIndices: antigravityTailStepObservation.observedStepIndices,
											trackedPendingAskQuestions:
												antigravityTailStepObservation.pendingAskQuestionBatch ?? [],
											trackedPendingAskQuestionAnswerStepIndex:
												antigravityTailStepObservation.pendingAskQuestion?.expectedAnswerStepIndex ?? null,
										},
									}
								: {}),
						},
			...(acceptedUserInputsSinceIncarnationStarted.length > 0
				? {
						acceptedUserInputsAlreadyPresentWhenBaselineWasEstablished: acceptedUserInputsSinceIncarnationStarted,
						acceptedUserInputsBaselineCoversWholeIncarnation: baselineCoversWholeIncarnation,
					}
				: {}),
			...(latestClaudeCodeUserInterruptionMarker
				? { claudeCodeUserInterruptionMarkers: [latestClaudeCodeUserInterruptionMarker] }
				: {}),
		};
	}
	const appended =
		identity.sourceAgentId === "claude"
			? await readClaudeActivityLines(path, cursor.nextByteOffset, metadata.size, input.signal)
			: await readAppendedCompleteJsonLines(
					path,
					cursor.nextByteOffset,
					MAX_INCREMENTAL_NATIVE_ACTIVITY_TRANSCRIPT_READ_BYTES,
				);
	if (!appended || ("fileWasTruncated" in appended && appended.fileWasTruncated)) return null;
	const latestMetadata = await stat(path);
	if (`${latestMetadata.dev}:${latestMetadata.ino}` !== fileIdentity || latestMetadata.size < appended.nextByteOffset)
		return null;
	if (
		identity.sourceAgentId === "antigravity" &&
		appended.appendedBytesRemainBeyondIncrementalReadBudget &&
		appended.nextByteOffset === cursor.nextByteOffset
	)
		// 单行超过预算时，重建有界尾窗可继续观察后续完成响应，不从超长行中段重放活动。
		return readExactNativeTranscriptActivity({ ...input, cursor: null });
	const seen = new Set(cursor.seenEventIds);
	const events: NativeAgentConversationTranscriptActivityObservation[] = [];
	const claudeCodeUserInterruptionMarkers: { eventId: string; observedAtMs: number }[] = [];
	for (const line of appended.completeLines) {
		const record = parseTranscriptJsonRecord(line);
		if (!record) continue;
		if (!transcriptMetadataMatchesNativeConversationIdentity(identity, record)) return null;
		observeStep(record);
		if (identity.sourceAgentId === "claude" && isClaudeCodeUserInterruptionMarkerRecord(record)) {
			const markerEventId =
				typeof record.uuid === "string" ? `claude:${identity.nativeSessionId}:${record.uuid}` : null;
			const markerObservedAtMs = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
			if (markerEventId && !seen.has(markerEventId) && Number.isFinite(markerObservedAtMs)) {
				seen.add(markerEventId);
				claudeCodeUserInterruptionMarkers.push({ eventId: markerEventId, observedAtMs: markerObservedAtMs });
			}
			continue;
		}
		const event = parseNativeAgentConversationTranscriptActivity({ identity, record, serializedRecord: line });
		if (!event?.eventId || seen.has(event.eventId)) continue;
		seen.add(event.eventId);
		// 新追加的旧转录复制记录不能伪装成刚接受的输入；其余活动保留自身时间交 reducer 合并。
		// Antigravity 的 created_at 仅精确到整秒，同秒内新追加（且不在 seenEventIds 中）的记录不应被毫秒级基线误丢弃。
		const effectiveBaselineAtMs =
			identity.sourceAgentId === "antigravity"
				? alignEpochMsFloorToAntigravitySecondPrecision(cursor.baselineAtMs)
				: cursor.baselineAtMs;
		if (event.activityKind === "accepted_user_input" && event.observedAtMs < effectiveBaselineAtMs) continue;
		events.push(event);
	}
	const antigravityTailStepObservation = antigravityTailStepTracker?.finalize() ?? null;
	return {
		events,
		...(endsInCheckpoint ? { antigravityEndsInCheckpoint: true } : {}),
		...(cacheReference ? { antigravityPromptCacheReferenceObservation: cacheReference } : {}),
		...(antigravityTailStepObservation
			? { antigravityTranscriptTailStepObservation: antigravityTailStepObservation }
			: {}),
		cursor: {
			...cursor,
			nextByteOffset: appended.nextByteOffset,
			seenEventIds: rememberEventIds(seen),
			...(antigravityTailStepObservation
				? {
						antigravityTailStepState: {
							highestStepIndex: antigravityTailStepObservation.highestStepIndex,
							highestTurnProgressionStepIndex: antigravityTailStepObservation.highestTurnProgressionStepIndex,
							highestTurnProgressionObservedAtMs:
								antigravityTailStepObservation.highestTurnProgressionObservedAtMs ?? null,
							observedStepIndices: antigravityTailStepObservation.observedStepIndices,
							trackedPendingAskQuestions: antigravityTailStepObservation.pendingAskQuestionBatch ?? [],
							trackedPendingAskQuestionAnswerStepIndex:
								antigravityTailStepObservation.pendingAskQuestion?.expectedAnswerStepIndex ?? null,
						},
					}
				: {}),
		},
		moreAppendedTranscriptBytesRemain: appended.appendedBytesRemainBeyondIncrementalReadBudget,
		...(claudeCodeUserInterruptionMarkers.length > 0 ? { claudeCodeUserInterruptionMarkers } : {}),
	};
}

const nativeItemSchema = z.looseObject({ id: z.string(), type: z.string() });
const nativeTurnSchema = z.looseObject({ id: z.string(), status: z.string(), items: z.array(nativeItemSchema) });
const nativeTurnPageSchema = z.object({
	data: z.array(nativeTurnSchema),
	nextCursor: z.string().nullable().optional(),
});

function describeCodexFullMessageSummaryPage(
	summaryPageCursor: string | null,
	page: z.infer<typeof nativeTurnPageSchema>,
): CodexFullMessageSummaryPageReadFrame {
	return {
		summaryPageCursor,
		turnIdSequenceDigest: createHash("sha256")
			.update(JSON.stringify(page.data.map((turn) => turn.id)))
			.digest("hex"),
	};
}

function codexFullMessageReadContinuation(
	cursor: NativeAgentConversationActivityReadCursor | null,
	madeProgress: boolean,
): Pick<NativeAgentConversationActivityReadResult, "codexFullMessageReadContinuation"> {
	if (
		cursor?.transport !== "codex_control" ||
		(cursor.acceptedSummaryUserInputEventIdsPendingFullRead === undefined && !cursor.fullMessagePageReadRecovery)
	)
		return {};
	return {
		codexFullMessageReadContinuation: {
			progressToken: createHash("sha256")
				.update(
					JSON.stringify([
						cursor.predecessorTurnId,
						cursor.lastAcceptedUserInputItemId,
						cursor.acceptedSummaryUserInputEventIdsPendingFullRead,
						cursor.fullMessagePageReadRecovery,
					]),
				)
				.digest("hex"),
			madeProgress,
		},
	};
}

function serializeCodexNativeItemSemanticActivity(item: Record<string, unknown>): string {
	const semanticItem = { ...item };
	// 子代理自己的状态与工具耗时变化不等于主对话收到新结果；调用/完成状态和实际输出仍参与身份。
	delete semanticItem.agentsStates;
	delete semanticItem.durationMs;
	return JSON.stringify(semanticItem);
}

function isCodexNativeModelResponseItem(item: Record<string, unknown>): boolean {
	if (item.type === "agentMessage") return typeof item.text === "string" && item.text.trim().length > 0;
	return (
		item.type === "reasoning" &&
		[item.summary, item.content].some(
			(parts) => Array.isArray(parts) && parts.some((part) => typeof part === "string" && part.trim().length > 0),
		)
	);
}

async function readCurrentCodexNativeActivity(
	input: ReadNativeAgentConversationActivityInput,
): Promise<NativeAgentConversationActivityReadResult | null> {
	const { summary } = input;
	const identity = summary.agentNativeConversationSessionIdentity;
	const endpoint = summary.codexNativeSessionControlEndpoint;
	if (summary.agentId !== "codex" || identity?.sourceAgentId !== "codex" || !identity.nativeSessionId) return null;
	const cursor = input.cursor?.transport === "codex_control" ? input.cursor : null;
	const reconciliation =
		input.shouldReconcilePromptSubmissionAcceptance === false
			? null
			: await reconcileCodexPromptSubmissionAcceptance({
					summary,
					observedAtMs: input.observedAtMs,
					force: input.forcePromptSubmissionAcceptanceReconciliation,
				});
	if (
		!endpoint ||
		endpoint.workspaceId !== input.workspaceId ||
		endpoint.conversationSessionId !== summary.taskId ||
		endpoint.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId
	)
		return reconciliation ? { events: [], cursor, promptSubmissionAcceptanceReconciliation: reconciliation } : null;

	let execution: CodexNativeAgentTurnExecutionObservation | null = null;
	let executionReadFailure: string | undefined;
	if (input.shouldReadCodexNativeAgentTurnExecution !== false) {
		try {
			execution = await readCodexNativeAgentTurnExecution(input);
		} catch (error) {
			executionReadFailure = error instanceof Error ? error.message : String(error);
		}
	}
	if (input.shouldReadCodexNativeAgentTurnExecution !== false && !input.signal?.aborted) {
		execution = await supplementCodexNativeTurnExecutionWithTranscriptEvidence({ ...input, control: execution });
	}
	const independentObservations = {
		...(execution ? { codexNativeAgentTurnExecution: execution } : {}),
		...(executionReadFailure ? { codexNativeAgentTurnExecutionReadFailure: executionReadFailure } : {}),
		...(isCodexAwaitingInputNativeReconciliationCandidate(summary) &&
		execution?.threadStatus === "idle" &&
		execution.executionStatus === "finished" &&
		execution.activeFlags.length === 0 &&
		execution.canAcceptDirectInput === true
			? {
					codexNativeDirectInputReadiness: {
						nativeSessionId: identity.nativeSessionId,
						observedAtMs: input.observedAtMs,
					},
				}
			: {}),
	};
	const result = await withCodexNativeObservationReadSlot(() =>
		withRunningCodexAppServerControlSocketConnection(
			async (port): Promise<NativeAgentConversationActivityReadResult | null> => {
				// 独立状态查询已经核对完整有界加载列表，不能再由消息路径的第一页限制吞掉该证明。
				// 状态未知时仍单独核对加载身份，不 resume、不 turn/start、不向共享 daemon 写入。
				if (!execution) {
					const loaded = z
						.object({ data: z.array(z.string()), nextCursor: z.string().nullable().optional() })
						.parse(await port.request("thread/loaded/list", { cursor: null, limit: 100 }));
					if (!loaded.data.includes(identity.nativeSessionId))
						return reconciliation
							? { events: [], cursor, promptSubmissionAcceptanceReconciliation: reconciliation }
							: null;
				}
				const recoveryBeforeRead = cursor?.fullMessagePageReadRecovery;
				// 一次只定位或完整读取一页；先证明前驱仍在分支中，再按旧到新消费保存的页书签。
				const expectedFullReadFrame =
					recoveryBeforeRead?.phase === "reading_full_pages"
						? recoveryBeforeRead.summaryPagesPendingFullRead.at(-1)
						: undefined;
				const summaryPageCursor =
					recoveryBeforeRead?.phase === "locating_predecessor"
						? recoveryBeforeRead.nextSummaryPageCursor
						: (expectedFullReadFrame?.summaryPageCursor ?? null);
				const summaryPage = nativeTurnPageSchema.parse(
					await port.request("thread/turns/list", {
						threadId: identity.nativeSessionId,
						cursor: summaryPageCursor,
						limit: MAX_RECENT_CODEX_NATIVE_ACTIVITY_TURNS,
						sortDirection: "desc",
						itemsView: "summary",
					}),
				);
				const summaryPageFrame = describeCodexFullMessageSummaryPage(summaryPageCursor, summaryPage);
				if (
					expectedFullReadFrame &&
					expectedFullReadFrame.turnIdSequenceDigest !== summaryPageFrame.turnIdSequenceDigest
				) {
					// 页布局已经变化，旧书签不能证明当前分支；保留已消费位置，从最新页重新定位。
					const resetCursor = cursor ? { ...cursor, fullMessagePageReadRecovery: undefined } : null;
					return {
						events: [],
						cursor: resetCursor,
						...independentObservations,
						promptSubmissionAcceptanceReconciliation: reconciliation,
						...codexFullMessageReadContinuation(resetCursor, true),
						nativeActivityProjectionReadFailure: "原生回合页布局已变化，自动重新定位待补前驱。",
					};
				}
				const summaryTurns = [...summaryPage.data].reverse();
				const predecessorIndex = cursor?.predecessorTurnId
					? summaryTurns.findIndex((turn) => turn.id === cursor.predecessorTurnId)
					: -1;
				let fullMessagePageReadRecovery = recoveryBeforeRead;
				if (
					cursor?.acceptedSummaryUserInputEventIdsPendingFullRead !== undefined &&
					cursor.predecessorTurnId !== null &&
					predecessorIndex < 0 &&
					!expectedFullReadFrame &&
					recoveryBeforeRead?.phase !== "establishing_rewind_baseline" &&
					(summaryPage.nextCursor || recoveryBeforeRead?.phase === "locating_predecessor")
				) {
					const newerSummaryPages =
						recoveryBeforeRead?.phase === "locating_predecessor" ? recoveryBeforeRead.newerSummaryPages : [];
					if (
						summaryPage.nextCursor &&
						(!summaryPage.data.length ||
							[...newerSummaryPages, summaryPageFrame].some(
								(frame) => frame.summaryPageCursor === summaryPage.nextCursor,
							))
					)
						throw new Error("原生回合分页没有向前推进，保留恢复位置并退避重试。");
					const nextCursor = {
						...cursor,
						fullMessagePageReadRecovery: summaryPage.nextCursor
							? {
									phase: "locating_predecessor" as const,
									nextSummaryPageCursor: summaryPage.nextCursor,
									newerSummaryPages: [...newerSummaryPages, summaryPageFrame],
								}
							: { phase: "establishing_rewind_baseline" as const },
					};
					return {
						events: [],
						cursor: nextCursor,
						...independentObservations,
						promptSubmissionAcceptanceReconciliation: reconciliation,
						...codexFullMessageReadContinuation(nextCursor, true),
					};
				}
				if (recoveryBeforeRead?.phase === "locating_predecessor" && predecessorIndex >= 0)
					fullMessagePageReadRecovery = {
						phase: "reading_full_pages",
						summaryPagesPendingFullRead: [...recoveryBeforeRead.newerSummaryPages, summaryPageFrame],
					};
				const isPagedFullRead = fullMessagePageReadRecovery?.phase === "reading_full_pages";
				const isBaseline =
					recoveryBeforeRead?.phase === "establishing_rewind_baseline" ||
					!cursor ||
					(!isPagedFullRead && cursor.predecessorTurnId !== null && predecessorIndex < 0);
				// 首次只读取最新回合建立基线；之后只读取前驱起的新增前缀，避免每次搬运旧工具历史。

				const fullReadLimit = isBaseline ? 1 : Math.max(1, summaryTurns.length - Math.max(0, predecessorIndex));
				let fullPage = summaryPage;
				let fullReadFailure: string | undefined;
				try {
					fullPage = nativeTurnPageSchema.parse(
						await port.request("thread/turns/list", {
							threadId: identity.nativeSessionId,
							cursor: summaryPageCursor,
							limit: fullReadLimit,
							sortDirection: "desc",
							itemsView: "full",
						}),
					);
					if (fullPage.data.length < Math.min(fullReadLimit, summaryPage.data.length))
						throw new Error("完整原生回合页尚未覆盖待核验前驱，保留恢复水位。");
				} catch (error) {
					fullReadFailure = error instanceof Error ? error.message : String(error);
					fullPage = summaryPage;
					// 冷启动仍须完整建基线；已有前驱时，新回合首条输入的 summary 证据可以独立落地。
					if (isBaseline)
						return {
							events: [],
							cursor,
							...independentObservations,
							promptSubmissionAcceptanceReconciliation: reconciliation,
							...codexFullMessageReadContinuation(cursor, false),
							nativeActivityProjectionReadFailure: fullReadFailure,
						};
				}

				const fullTurns = fullPage.data.slice(0, fullReadLimit);
				if (fullTurns.some((turn, index) => turn.id !== summaryPage.data[index]?.id))
					return {
						events: [],
						cursor,
						...independentObservations,
						...codexFullMessageReadContinuation(cursor, false),
						nativeActivityProjectionReadFailure: "summary 与 full 原生回合位置不一致，等待重新核验。",
					};
				const turns = fullTurns.reverse();
				const seen = new Set(cursor?.seenEventIds ?? []);
				const acceptedSummaryUserInputEventIdsPendingFullRead = new Set(
					cursor?.acceptedSummaryUserInputEventIdsPendingFullRead ?? [],
				);
				const eligibleTurns = isBaseline ? turns.slice(-1) : turns;
				const activityBudgetExceeded =
					eligibleTurns.reduce((count, turn) => count + turn.items.length, 0) >
					MAX_REMEMBERED_NATIVE_ACTIVITY_EVENT_IDS;

				const events: NativeAgentConversationTranscriptActivityObservation[] = [];
				for (const turn of eligibleTurns) {
					const predecessorUserInputIndex =
						turn.id === cursor?.predecessorTurnId && cursor.lastAcceptedUserInputItemId
							? turn.items.findIndex(
									(item) => item.id === cursor.lastAcceptedUserInputItemId && item.type === "userMessage",
								)
							: -1;
					const firstUserInputIndex = turn.items.findIndex((item) => item.type === "userMessage");
					const firstUserInput = turn.items[firstUserInputIndex];
					const hasModelResponseAfterFirstUserInput =
						firstUserInputIndex >= 0 &&
						turn.items.slice(firstUserInputIndex + 1).some(isCodexNativeModelResponseItem);
					for (const [itemIndex, item] of turn.items.entries()) {
						const nativeItemIdentity = `${identity.nativeSessionId}:${turn.id}:${item.id}`;
						const eventId =
							item.type === "userMessage"
								? `codex:${nativeItemIdentity}`
								: `codex:${nativeItemIdentity}:${createHash("sha256").update(serializeCodexNativeItemSemanticActivity(item)).digest("hex")}`;
						if (
							seen.has(eventId) ||
							(item.type === "userMessage" && acceptedSummaryUserInputEventIdsPendingFullRead.has(eventId))
						)
							continue;
						seen.add(eventId);
						if (isBaseline) continue;
						if (item.type === "userMessage") {
							if (
								activityBudgetExceeded &&
								turn.id === cursor?.predecessorTurnId &&
								cursor.lastAcceptedUserInputItemId === undefined
							)
								continue;
							// 用户消息有独立位置水位，不因工具条目挤出 512 个去重 ID 而重复或丢失接受。
							if (
								turn.id === cursor?.predecessorTurnId &&
								cursor.lastAcceptedUserInputItemId !== undefined &&
								cursor.lastAcceptedUserInputItemId !== null &&
								(predecessorUserInputIndex < 0 || itemIndex <= predecessorUserInputIndex)
							)
								continue;
						} else if (
							activityBudgetExceeded ||
							// 分页补读只补用户接受；旧工具历史留作基线，不以发现时刻刷新当前活动。
							isPagedFullRead ||
							(cursor?.activityProjectionWasOverBudget && turn.id === cursor.predecessorTurnId)
						)
							continue;
						let activityKind: RuntimeLastEffectiveAgentConversationActivityObservation["activityKind"] | null =
							null;
						if (item.type === "userMessage") activityKind = "accepted_user_input";
						else if (["agentMessage", "reasoning", "plan", "imageGeneration"].includes(item.type))
							activityKind = "agent_output";
						else if (
							[
								"commandExecution",
								"fileChange",
								"mcpToolCall",
								"dynamicToolCall",
								"collabAgentToolCall",
								"webSearch",
								"imageView",
								"functionCallOutput",
							].includes(item.type)
						)
							activityKind = "tool_activity";
						else if (item.type === "contextCompaction") activityKind = "context_compaction";
						const prompt =
							item.type === "userMessage"
								? extractSubmittedUserPromptFromTranscriptRecord("codex", {
										type: "response_item",
										payload: { type: "message", role: "user", id: item.id, content: item.content },
									})
								: null;
						if (activityKind)
							events.push({
								observedAtMs: input.observedAtMs,
								activityKind,
								evidenceKind:
									activityKind === "accepted_user_input"
										? "native_user_prompt_acceptance"
										: "structured_agent_session_event",
								eventId,
								nativeSessionId: identity.nativeSessionId,
								...(item.type === "userMessage"
									? {
											acceptedNativeAgentTurnIsInProgress: turn.status === "inProgress",
											acceptedNativeAgentTurnHasModelResponse:
												item === firstUserInput && hasModelResponseAfterFirstUserInput,
										}
									: {}),
								...(isCodexNativeModelResponseItem(item)
									? {
											...(firstUserInput
												? {
														nativeAgentResponseAcceptedUserInputEventId: `codex:${identity.nativeSessionId}:${turn.id}:${firstUserInput.id}`,
													}
												: {}),
											// 已结束回合没有原始时间：只能由匹配的本代提交时间补估计，不能拿发现时刻续期。
											...(turn.status === "inProgress"
												? {
														nativeAgentResponsePromptCacheReferenceObservation: {
															observedAtMs: input.observedAtMs,
															evidenceKind:
																"main_agent_conversation_request_processing_cache_reference_estimate" as const,
														},
													}
												: {}),
										}
									: {}),
								...(prompt ? { submittedPromptText: prompt.text } : {}),
							});
						if (activityKind === "accepted_user_input" && fullReadFailure)
							acceptedSummaryUserInputEventIdsPendingFullRead.add(eventId);
					}
				}
				if (!fullReadFailure && fullMessagePageReadRecovery?.phase === "reading_full_pages") {
					const remainingSummaryPages = fullMessagePageReadRecovery.summaryPagesPendingFullRead.slice(0, -1);
					fullMessagePageReadRecovery = remainingSummaryPages.length
						? { phase: "reading_full_pages", summaryPagesPendingFullRead: remainingSummaryPages }
						: undefined;
				} else if (!fullReadFailure) fullMessagePageReadRecovery = undefined;
				const nextCursor: Extract<NativeAgentConversationActivityReadCursor, { transport: "codex_control" }> = {
					transport: "codex_control",
					activityProjectionWasOverBudget: fullReadFailure
						? cursor?.activityProjectionWasOverBudget
						: activityBudgetExceeded || isPagedFullRead,
					// summary 只证明首条输入；完整位置须等 full 覆盖后再推进，避免跳过旧回合 steering。
					predecessorTurnId: fullReadFailure ? (cursor?.predecessorTurnId ?? null) : (turns.at(-1)?.id ?? null),
					lastAcceptedUserInputItemId: fullReadFailure
						? cursor?.lastAcceptedUserInputItemId
						: (turns
								.at(-1)
								?.items.slice()
								.reverse()
								.find((item) => item.type === "userMessage")?.id ?? null),
					...(fullReadFailure || fullMessagePageReadRecovery
						? {
								acceptedSummaryUserInputEventIdsPendingFullRead: [
									...acceptedSummaryUserInputEventIdsPendingFullRead,
								],
							}
						: {}),
					...(fullMessagePageReadRecovery ? { fullMessagePageReadRecovery } : {}),
					seenEventIds: rememberEventIds(seen),
				};
				return {
					events,
					promptSubmissionAcceptanceReconciliation: reconciliation,
					...(fullReadFailure ? { nativeActivityProjectionReadFailure: fullReadFailure } : {}),
					...independentObservations,
					cursor: nextCursor,
					...codexFullMessageReadContinuation(nextCursor, !fullReadFailure),
				};
			},
			{
				socketPath: endpoint.socketPath,
				clientName: "kanban_native_conversation_activity_observer",
				requestTimeoutMs: 2_000,
				signal: input.signal,
			},
		),
	).catch((error: unknown) => {
		// 消息投影读取失败不能吞掉已取得的轻量执行状态，也不消费活动游标。
		if (execution || reconciliation || cursor?.acceptedSummaryUserInputEventIdsPendingFullRead !== undefined)
			return {
				events: [],
				cursor,
				...independentObservations,
				promptSubmissionAcceptanceReconciliation: reconciliation,
				...codexFullMessageReadContinuation(cursor, false),
				nativeActivityProjectionReadFailure: error instanceof Error ? error.message : String(error),
			};
		throw error;
	});
	if (!result || !execution) return result;
	try {
		const tools = await readCodexCurrentNativeTurnToolActivity({
			summary,
			execution,
			cursor: input.codexToolTranscriptCursor ?? null,
			observedAtMs: input.observedAtMs,
			maximumReadBytes: MAX_INCREMENTAL_NATIVE_ACTIVITY_TRANSCRIPT_READ_BYTES,
		});
		if (tools)
			return {
				...result,
				codexNativeAgentTurnExecution: {
					...execution,
					latestSameNativeTurnPersistedToolActivityObservation:
						tools.cursor.latestSameNativeTurnPersistedToolActivityObservation,
				},
				events: [...result.events, ...tools.events],
				codexToolTranscriptCursor: tools.cursor,
				moreAppendedTranscriptBytesRemain: tools.moreAppendedTranscriptBytesRemain,
			};
	} catch {
		// 转录暂缺、正在轮换或无法证明分支时，只暂停工具补充，原生状态和消息读取继续工作。
	}
	return result;
}

export async function readNativeAgentConversationActivity(
	input: ReadNativeAgentConversationActivityInput,
): Promise<NativeAgentConversationActivityReadResult | null> {
	if (input.signal?.aborted) return null;
	if (input.summary.agentId === "codex") return readCurrentCodexNativeActivity(input);
	if (input.summary.agentId === "kimi") return readKimiNativeConversationActivity(input);
	return readExactNativeTranscriptActivity(input);
}
