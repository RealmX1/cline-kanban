import { basename } from "node:path";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import type { CodexTaskCreationSource, TaskCreationSourceRequest } from "../core/task-creation-record-contract";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
	splitCompleteJsonLines,
} from "./bounded-agent-transcript-reader";
import {
	codexTranscriptJsonlPath,
	codexTranscriptMetadataMatchesPersistentMainConversation,
	openCodexTranscriptReadSource,
	readCodexTranscriptSessionMetadata,
} from "./codex-transcript-read-source";
import { isCodexTextBlockEligibleForUserPromptEvidence } from "./submitted-user-prompt-transcript-record-parser";

const transcriptWindowBytes = 4 * 1024 * 1024;

// 原生工具调用的记录可能等到命令退出才写入。建卡时冻结定位信息，显式查询时再核对原件。
export async function observeCodexTaskCreationSource(
	summary: RuntimeTaskSessionSummary,
	toolCallId: string,
): Promise<CodexTaskCreationSource | undefined> {
	const observedAtMs = Date.now();
	const identity = summary.agentNativeConversationSessionIdentity;
	if (summary.agentId !== "codex" || identity?.sourceAgentId !== "codex" || !identity.transcriptPath) return undefined;
	const handle = await openCodexTranscriptReadSource(identity.transcriptPath, identity.nativeSessionId);
	try {
		const { record } = await readCodexTranscriptSessionMetadata(handle);
		if (!codexTranscriptMetadataMatchesPersistentMainConversation(identity.nativeSessionId, record)) return undefined;
		return {
			nativeSessionId: identity.nativeSessionId,
			transcriptPath: handle.nativePath,
			toolCallId,
			byteOffset: (await handle.stat()).size,
			observedAtMs,
		};
	} finally {
		await handle.close();
	}
}

export function readCodexTaskCreationSourceRequestFromLines(
	source: CodexTaskCreationSource,
	lines: string[],
	observedLineCount = 0,
): TaskCreationSourceRequest | undefined {
	const records = lines.flatMap((line, index) => {
		const record = parseTranscriptJsonRecord(line);
		const payload = readTranscriptRecord(record?.payload);
		const item = readTranscriptRecord(payload?.item);
		if (
			record?.type !== "event_msg" ||
			payload?.type !== "item_completed" ||
			payload.thread_id !== source.nativeSessionId ||
			typeof payload.turn_id !== "string" ||
			record.synthetic ||
			record.isSidechain ||
			record.isMeta ||
			record.promptSource === "system" ||
			readTranscriptRecord(record.origin)?.kind === "task-notification" ||
			payload.synthetic ||
			item?.synthetic ||
			!item ||
			typeof item.id !== "string" ||
			typeof record.timestamp !== "string"
		)
			return [];
		const at = Date.parse(record.timestamp);
		return Number.isFinite(at) ? [{ at, turnId: payload.turn_id, item, index }] : [];
	});

	const commands = records.filter(({ item }) => item.type === "CommandExecution" && item.id === source.toolCallId);
	const [command] = commands;
	if (!command || commands.length !== 1 || command.index < observedLineCount || command.at < source.observedAtMs)
		return undefined;
	const { turnId, at, item } = command;
	const duration = readTranscriptRecord(item.duration);
	if (
		typeof duration?.secs !== "number" ||
		!Number.isSafeInteger(duration.secs) ||
		duration.secs < 0 ||
		typeof duration.nanos !== "number" ||
		!Number.isSafeInteger(duration.nanos) ||
		duration.nanos < 0 ||
		duration.nanos >= 1_000_000_000
	)
		return undefined;
	// ISO 墙钟在 JS 中只有毫秒精度。耗时取整后再比较原生记录，避免亚毫秒舍入排除当次输入。
	const commandStartedAtMs = at - Math.floor(duration.secs * 1_000 + duration.nanos / 1_000_000);
	if (commandStartedAtMs > source.observedAtMs) return undefined;
	const input = records
		.slice(0, records.indexOf(command))
		.reverse()
		.find(
			(record) => record.turnId === turnId && record.item.type === "UserMessage" && record.at <= commandStartedAtMs,
		);
	if (!input || !Array.isArray(input.item.content)) return undefined;
	const text = input.item.content
		.map((value: unknown) => {
			const part = readTranscriptRecord(value);
			return (part?.type === "text" || part?.type === "input_text") &&
				typeof part.text === "string" &&
				isCodexTextBlockEligibleForUserPromptEvidence(part.text)
				? part.text
				: "";
		})
		.join("");
	if (!text.trim() || Buffer.byteLength(text) > 64 * 1024) return undefined;
	return {
		kind: "codex_native_turn_input",
		sourceReference: `codex:${source.nativeSessionId}:${turnId}:${input.item.id}`,
		text,
	};
}

export async function readCodexTaskCreationSourceRequest(source: CodexTaskCreationSource) {
	const handle = await openCodexTranscriptReadSource(source.transcriptPath, source.nativeSessionId);
	try {
		const { record } = await readCodexTranscriptSessionMetadata(handle);
		if (!codexTranscriptMetadataMatchesPersistentMainConversation(source.nativeSessionId, record)) return undefined;
		// 压缩归档保留逻辑偏移。原生指针若已指向不同的分页分片，旧偏移失效。
		if (
			basename(codexTranscriptJsonlPath(handle.nativePath)) !==
			basename(codexTranscriptJsonlPath(source.transcriptPath))
		)
			return undefined;
		const { size } = await handle.stat();
		if (size < source.byteOffset) return undefined;
		const start = Math.max(0, source.byteOffset - transcriptWindowBytes);
		const buffer = Buffer.alloc(Math.min(size - start, transcriptWindowBytes * 2));
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
		const boundary = start ? "file_middle" : "file_start";
		const observedLines = splitCompleteJsonLines(buffer.subarray(0, source.byteOffset - start), boundary);
		const lines = splitCompleteJsonLines(buffer.subarray(0, bytesRead), boundary);
		return readCodexTaskCreationSourceRequestFromLines(source, lines, observedLines.length);
	} finally {
		await handle.close();
	}
}
