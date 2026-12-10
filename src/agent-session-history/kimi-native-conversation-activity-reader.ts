// Kimi 2.x wire 1.5 的主会话接受证据；路径只用于读取，绝不反向生成原生会话身份。
import { stat } from "node:fs/promises";
import { readAppendedCompleteJsonLines } from "agent-conversation-exploration-thread-graph/harness-claude-code";
import { parseTranscriptJsonRecord, readTranscriptRecord } from "./bounded-agent-transcript-reader";
import { readKimiBoundedCompleteTail, resolveExactKimiMainWirePath } from "./kimi-native-transcript";
import type {
	NativeAgentConversationActivityReadResult,
	ReadNativeAgentConversationActivityInput,
} from "./native-agent-conversation-activity-reader";
import type { NativeAgentConversationTranscriptActivityObservation } from "./native-agent-conversation-transcript-activity";
import { parseKimiWireMainUserMessageRecord } from "./submitted-user-prompt-transcript-record-parser";

export { resolveExactKimiMainWirePath };

const MAX_KIMI_WIRE_READ_BYTES = 256 * 1024;
const MAX_KIMI_REMEMBERED_MESSAGE_IDS = 512;

export interface KimiNativeConversationActivityReadCursor {
	transport: "kimi_wire";
	transcriptPath: string;
	fileIdentity: string;
	nextByteOffset: number;
	baselineAtMs: number;
	seenEventIds: string[];
	baselineIgnoredEventIds: string[];
	lastLookedBackPendingAttemptAtMs: number | null;
	promptTurnIds: Array<{ messageId: string; turnId: number }>;
	endedTurnIds: number[];
}

export function parseAcceptedKimiMainUserMessage(
	record: Record<string, unknown>,
	nativeSessionId: string,
): NativeAgentConversationTranscriptActivityObservation | null {
	const parsed = parseKimiWireMainUserMessageRecord(record);
	if (!parsed) return null;
	return {
		observedAtMs: parsed.observedAtMs,
		activityKind: "accepted_user_input",
		evidenceKind: "native_user_prompt_acceptance",
		eventId: `kimi:${nativeSessionId}:${parsed.messageId}`,
		nativeSessionId,
		...(parsed.text.trim() ? { submittedPromptText: parsed.text } : {}),
	};
}

export async function readKimiNativeConversationActivity(
	input: ReadNativeAgentConversationActivityInput,
): Promise<NativeAgentConversationActivityReadResult | null> {
	const path = await resolveExactKimiMainWirePath(input);
	if (!path || input.signal?.aborted) return null;
	const metadata = await stat(path);
	const fileIdentity = `${metadata.dev}:${metadata.ino}`;
	const previous = input.cursor?.transport === "kimi_wire" ? input.cursor : null;
	const cursor =
		previous?.transcriptPath === path &&
		previous.fileIdentity === fileIdentity &&
		metadata.size >= previous.nextByteOffset
			? previous
			: null;
	const acceptance = input.summary.agentConversationPromptSubmissionAcceptance;
	const pendingAttemptAtMs =
		acceptance &&
		acceptance.status !== "accepted" &&
		acceptance.runtimeSessionIncarnationId === input.summary.runtimeSessionIncarnationId &&
		acceptance.attemptedAtMs >= (input.summary.startedAt ?? Number.POSITIVE_INFINITY)
			? acceptance.attemptedAtMs
			: null;
	const lookBackForPendingAttempt =
		pendingAttemptAtMs !== null && pendingAttemptAtMs !== cursor?.lastLookedBackPendingAttemptAtMs;
	const isBaseline = cursor === null;
	let lines: string[];
	let nextByteOffset: number;
	let completeReadWindowEndByteOffset: number;
	let moreAppendedTranscriptBytesRemain = false;
	if (isBaseline || lookBackForPendingAttempt) {
		const tail = await readKimiBoundedCompleteTail(path, MAX_KIMI_WIRE_READ_BYTES);
		if (!tail || tail.fileIdentity !== fileIdentity) return null;
		lines = tail.lines;
		completeReadWindowEndByteOffset = tail.nextByteOffset;
		// 候选回查只补恢复证据，已有游标仍须连续消费尾部预算之前的未读增量。
		nextByteOffset = cursor?.nextByteOffset ?? tail.nextByteOffset;
		moreAppendedTranscriptBytesRemain = cursor !== null && tail.nextByteOffset > cursor.nextByteOffset;
	} else {
		const appended = await readAppendedCompleteJsonLines(path, cursor.nextByteOffset, MAX_KIMI_WIRE_READ_BYTES);
		if (appended.fileWasTruncated) return null;
		lines = appended.completeLines;
		nextByteOffset = appended.nextByteOffset;
		completeReadWindowEndByteOffset = appended.nextByteOffset;
		moreAppendedTranscriptBytesRemain = appended.appendedBytesRemainBeyondIncrementalReadBudget;
	}
	const latestMetadata = await stat(path);
	if (`${latestMetadata.dev}:${latestMetadata.ino}` !== fileIdentity || latestMetadata.size < nextByteOffset)
		return null;
	const records = lines.map(parseTranscriptJsonRecord).filter((record) => record !== null);
	const promptTurnIds = new Map(cursor?.promptTurnIds.map(({ messageId, turnId }) => [messageId, turnId]));
	const endedTurnIds = new Set(cursor?.endedTurnIds ?? []);
	for (const record of records) {
		if (
			record.type === "turn.prompt" &&
			record.agentId === "main" &&
			typeof record.promptId === "string" &&
			typeof record.turnId === "number"
		)
			promptTurnIds.set(record.promptId, record.turnId);
		if (record.type === "turn.ended" && record.agentId === "main" && typeof record.turnId === "number")
			endedTurnIds.add(record.turnId);
	}
	const seen = new Set(cursor?.seenEventIds ?? []);
	const baselineIgnored = new Set(cursor?.baselineIgnoredEventIds ?? []);
	const events: NativeAgentConversationTranscriptActivityObservation[] = [];
	const lastConfirmedAtMs =
		acceptance?.status === "accepted" &&
		acceptance.runtimeSessionIncarnationId === input.summary.runtimeSessionIncarnationId &&
		acceptance.nativeSessionId === input.summary.agentNativeConversationSessionIdentity?.nativeSessionId
			? (acceptance.confirmedAtMs ?? 0)
			: 0;
	// compact / hook 期间可能延迟落盘：候选仍待确认时以提交时刻为界，不能被较晚的基线时间挡掉。
	let acceptanceCutoffAtMs =
		pendingAttemptAtMs ?? Math.max(cursor?.baselineAtMs ?? input.observedAtMs, lastConfirmedAtMs);
	for (const record of records) {
		const event = parseAcceptedKimiMainUserMessage(
			record,
			input.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? "",
		);
		if (!event?.eventId) continue;
		const wasSeen = seen.has(event.eventId);
		seen.add(event.eventId);
		const mayRecoverBaselineAcceptance = lookBackForPendingAttempt && baselineIgnored.has(event.eventId);
		if (wasSeen && !mayRecoverBaselineAcceptance) continue;
		if ((isBaseline && !lookBackForPendingAttempt) || event.observedAtMs < acceptanceCutoffAtMs) {
			if (isBaseline) baselineIgnored.add(event.eventId);
			continue;
		}
		baselineIgnored.delete(event.eventId);
		acceptanceCutoffAtMs = event.observedAtMs;
		const messageId = readTranscriptRecord(record.message)?.id;
		const turnId = typeof messageId === "string" ? promptTurnIds.get(messageId) : undefined;
		// 实际读取窗口未完整到达 EOF 时，结束记录可能仍未读到；只确认接受事实，不能重开回合。
		events.push({
			...event,
			acceptedNativeAgentTurnIsInProgress:
				turnId !== undefined &&
				completeReadWindowEndByteOffset === latestMetadata.size &&
				!endedTurnIds.has(turnId),
		});
	}
	return {
		events,
		cursor: {
			transport: "kimi_wire",
			transcriptPath: path,
			fileIdentity,
			nextByteOffset,
			baselineAtMs: cursor?.baselineAtMs ?? input.observedAtMs,
			seenEventIds: [...seen].slice(-MAX_KIMI_REMEMBERED_MESSAGE_IDS),
			baselineIgnoredEventIds: [...baselineIgnored].slice(-MAX_KIMI_REMEMBERED_MESSAGE_IDS),
			lastLookedBackPendingAttemptAtMs: pendingAttemptAtMs,
			promptTurnIds: [...promptTurnIds]
				.slice(-MAX_KIMI_REMEMBERED_MESSAGE_IDS)
				.map(([messageId, turnId]) => ({ messageId, turnId })),
			endedTurnIds: [...endedTurnIds].slice(-MAX_KIMI_REMEMBERED_MESSAGE_IDS),
		},
		moreAppendedTranscriptBytesRemain,
	};
}
