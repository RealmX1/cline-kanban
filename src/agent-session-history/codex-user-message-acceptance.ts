import { readTranscriptRecord } from "./bounded-agent-transcript-reader";
import { extractSubmittedUserPromptFromTranscriptRecord } from "./submitted-user-prompt-transcript-record-parser";

type RecordLine = Record<string, unknown>;
export interface CodexUserMessageAcceptance {
	thread: string;
	turn: string;
	id: string;
	time: number;
	text: string;
	envelopeId?: string;
	envelopeTurn?: string;
}

export function codexPromptTurnId(record: RecordLine | null | undefined) {
	const payload = readTranscriptRecord(record?.payload);
	const turn = payload?.turn_id ?? readTranscriptRecord(payload?.internal_chat_message_metadata_passthrough)?.turn_id;
	return typeof turn === "string" && turn ? turn : undefined;
}

export const CODEX_INPUT_EVENT_GAP_MS = 1000;

/** item_completed 是输入的接受证据，本身不能再生成一条时间线消息。 */
export function codexUserAcceptance(record: RecordLine | null | undefined): CodexUserMessageAcceptance | undefined {
	if (
		record?.type !== "event_msg" ||
		record.synthetic === true ||
		record.isSidechain === true ||
		record.isMeta === true
	)
		return;
	const payload = readTranscriptRecord(record.payload);
	const item = readTranscriptRecord(payload?.item);
	if (
		payload?.type !== "item_completed" ||
		item?.type !== "UserMessage" ||
		payload.synthetic === true ||
		item.synthetic === true ||
		typeof payload.thread_id !== "string" ||
		!payload.thread_id ||
		typeof payload.turn_id !== "string" ||
		!payload.turn_id ||
		typeof item.id !== "string" ||
		!item.id
	)
		return;
	const time = Date.parse(String(record.timestamp ?? ""));
	if (!Number.isFinite(time)) return;
	const prompt = extractSubmittedUserPromptFromTranscriptRecord("codex", {
		type: "response_item",
		payload: { type: "message", role: "user", content: item.content },
	});
	if (prompt) return { thread: payload.thread_id, turn: payload.turn_id, id: item.id, time, text: prompt.text };
}

function isPairedEnvelope(record: RecordLine, next: RecordLine) {
	if (
		record.type === next.type ||
		[record, next].some((row) => row.synthetic === true || row.isSidechain === true || row.isMeta === true)
	)
		return false;
	const first = Date.parse(String(record.timestamp ?? ""));
	const second = Date.parse(String(next.timestamp ?? ""));
	if (
		!Number.isFinite(first) ||
		!Number.isFinite(second) ||
		second < first ||
		second - first > CODEX_INPUT_EVENT_GAP_MS
	)
		return false;
	const prompt = extractSubmittedUserPromptFromTranscriptRecord("codex", record);
	return !!prompt && extractSubmittedUserPromptFromTranscriptRecord("codex", next)?.text === prompt.text;
}

function withEnvelope(accepted: CodexUserMessageAcceptance, other: RecordLine) {
	const id = readTranscriptRecord(other.payload)?.id;
	return { ...accepted, envelopeTurn: codexPromptTurnId(other), envelopeId: typeof id === "string" ? id : undefined };
}

/** 倒扫和全文解析都可能保留较晚的信封。另一条即使被去重，其身份和冲突证据仍然有效。 */
export function withPrecedingCodexEnvelope(
	accepted: CodexUserMessageAcceptance,
	record: RecordLine,
	previous: RecordLine | null | undefined,
) {
	return previous && isPairedEnvelope(previous, record) ? withEnvelope(accepted, previous) : accepted;
}

/** 只跨过同次输入紧邻的另一种信封。两次写盘允许毫秒差，不向后寻找下一条同文输入。 */
export function adjacentCodexAcceptance(
	record: RecordLine,
	next: RecordLine | null | undefined,
	after: () => RecordLine | null | undefined,
	previous?: () => RecordLine | null | undefined,
): CodexUserMessageAcceptance | undefined {
	if (!next) return;
	const immediate = codexUserAcceptance(next);
	if (immediate) return withPrecedingCodexEnvelope(immediate, record, previous?.());
	if (!isPairedEnvelope(record, next)) return;
	const completed = codexUserAcceptance(after());
	if (!completed || completed.time < Date.parse(String(next.timestamp))) return;
	return withEnvelope(completed, next);
}
