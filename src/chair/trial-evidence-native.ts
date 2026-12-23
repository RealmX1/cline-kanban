import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import streamJson from "stream-json";
import Filter from "stream-json/filters/Filter.js";
import Stringer from "stream-json/Stringer.js";
import { z } from "zod";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
} from "../agent-session-history/bounded-agent-transcript-reader";
import { openCodexTranscriptHistoryReadSource } from "../agent-session-history/codex-transcript-history-read-source";
import {
	codexTranscriptMetadataMatchesPersistentMainConversation,
	type NativeTranscriptReadHandle,
	readCodexTranscriptCompleteLinesFromSource,
	readCodexTranscriptSessionMetadata,
} from "../agent-session-history/codex-transcript-read-source";
import { extractSubmittedUserPromptFromTranscriptRecord } from "../agent-session-history/submitted-user-prompt-transcript-record-parser";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../core/api-contract";
import {
	doesConversationSessionBelongToTask,
	resolveMainTaskConversationSessionId,
} from "../core/task-main-conversation-session-binding";
import {
	resolveTaskMessageNativeAcceptance,
	type TaskMessageInjectionRecord,
} from "../core/task-message-injection-ledger";
import { sha256Hex } from "../user-intent-records/utterance-index";
import { trialPromptMatches } from "./trial-start";

const time = z.number().nonnegative();
const key = z.string().min(1);
// 每次切主另起区间，原生线程续用时按原事件去重，不能用当前主会话认领历史。
export const windowSchema = z.object({
	session: key,
	from: time,
	until: time.nullable(),
	handoverId: key.optional(),
	gapBefore: z.boolean().optional(),
	observedThrough: time.optional(),
	native: z
		.object({
			thread: key,
			path: key,
			cwd: key,
			offset: z.number().int().nonnegative(),
			boundary: key.nullable(),
			started: key.nullable(),
			accepted: z.boolean(),
			observedInput: z.boolean(),
		})
		.nullable(),
});
type Window = z.infer<typeof windowSchema>;
export type Observation = {
	kind: "received" | "progress" | "completed";
	label: "initial" | "instruction" | "progress" | "completed" | "alert" | "closed";
	key: string;
	at: number;
	delivery?: string;
};

export function updateWindows(windows: Window[], card: RuntimeBoardCard, first: number, now: number) {
	const current = resolveMainTaskConversationSessionId(card);
	const handover = card.taskMainSessionHandover;
	const last = windows.at(-1);
	const switched = handover?.targetTaskConversationSessionId === current && handover.handoverId !== last?.handoverId;
	if (last?.session === current && !switched) return;
	if (!last && card.id === current && !switched) {
		windows.push({ session: current, from: first, until: null, native: null });
		return;
	}
	if (
		!handover ||
		handover.targetTaskConversationSessionId !== current ||
		handover.createdAt < (last?.from ?? first) ||
		handover.createdAt > now
	)
		throw new Error("缺少主会话交接依据");
	// 卡上仅保留最近一次切主。缺失中间交接时，不能把旧主任意延长到最后一次交接，
	// 也不能阻止当前主会话继续产生有归属的回报。
	const gapBefore = handover.sourceTaskConversationSessionId !== (last?.session ?? card.id);
	if (!last && !gapBefore) windows.push({ session: card.id, from: first, until: handover.createdAt, native: null });
	else if (last)
		last.until = gapBefore
			? Math.min(handover.createdAt, (last.observedThrough ?? last.from) + 1)
			: handover.createdAt;
	const from =
		handover.reportDeliveryStartedAt ??
		(handover.existingTargetSessionBinding
			? handover.updatedAt
			: (handover.targetSessionStartupCompletedAt ?? handover.updatedAt));
	if (from < handover.createdAt || from > now) throw new Error("接任时刻未核实");
	windows.push({
		session: current,
		from,
		handoverId: handover.handoverId,
		gapBefore,
		until: null,
		native: null,
	});
}

/** 超过单页的大行仍要完整解析，只保留核实来源所需的字段。残行和坏行不能推进游标。 */
export async function readLargeEvidenceLine(
	file: Pick<NativeTranscriptReadHandle, "read" | "scanPrefix" | "streamingRangeReads">,
	start: number,
	size: number,
	filter: RegExp,
) {
	let end = start;
	let complete = false;
	const deadline = performance.now() + 5000;
	const digest = createHash("sha256");
	const output: Buffer[] = [];
	let length = 0;
	const parser = streamJson.parser({ packValues: false, packKeys: true });
	const parsed = pipeline(
		parser,
		new Filter({ filter }),
		new Stringer(),
		new Writable({
			write(chunk: Buffer, _encoding, callback) {
				length += chunk.length;
				if (length > 1024 * 1024) return callback(new Error("回报身份字段超出读取预算"));
				output.push(chunk);
				callback();
			},
		}),
	);
	void parsed.catch(() => {}); // 解析错误可能早于异步读结束，最终在下方统一回收。
	function feed(bytes: Uint8Array) {
		if (performance.now() >= deadline || parser.destroyed || parser.writableLength > 16 * 1024 * 1024)
			throw new Error("回报读取超出预算");
		const lf = bytes.indexOf(10);
		const part = lf < 0 ? bytes : bytes.subarray(0, lf + 1);
		end += part.byteLength;
		complete = lf >= 0;
		digest.update(part);
		parser.write(part);
	}
	try {
		if (file.streamingRangeReads && file.scanPrefix) {
			// 没缓存的压缩转录每次 read 都从头解压。单次扫描至本行末即停。
			let skip = start;
			await file.scanPrefix(size, (bytes) => {
				if (performance.now() >= deadline) throw new Error("回报读取超时");
				if (skip >= bytes.byteLength) {
					skip -= bytes.byteLength;
					return true;
				}
				feed(bytes.subarray(skip));
				skip = 0;
				return !complete;
			});
		} else {
			const budget = file.streamingRangeReads ? 16 * 1024 * 1024 : 256 * 1024;
			while (!complete && end < size) {
				const bytes = Buffer.alloc(Math.min(size - end, budget));
				const { bytesRead } = await file.read(bytes, 0, bytes.length, end);
				if (!bytesRead) break;
				feed(bytes.subarray(0, bytesRead));
			}
		}
		parser.end();
		await parsed;
	} finally {
		parser.destroy();
	}
	if (!complete) throw new Error("等待完整回报");
	return { line: Buffer.concat(output).toString("utf8"), end, digest: digest.digest("hex") };
}

function inWindow(window: Window, at: number, now: number) {
	return at >= window.from && at <= now && (window.until === null || at < window.until);
}

function genuine(record: Record<string, unknown>) {
	return !record.synthetic && !record.isMeta && !record.isSidechain;
}

async function boundary(handle: NativeTranscriptReadHandle, offset: number) {
	const bytes = Buffer.alloc(Math.min(offset, 1024));
	const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset - bytes.length);
	if (bytesRead !== bytes.length) throw new Error("读取期间转录已变化");
	return sha256Hex(bytes.toString("base64"));
}

function nativeObservation(
	window: Window,
	line: string,
	first: boolean,
	prompt: string,
	handed: string | null,
	revisions?: Map<string, TaskMessageInjectionRecord>,
): Observation | null {
	const native = window.native;
	const record = parseTranscriptJsonRecord(line);
	if (!record || !native) throw new Error("回报转录不完整");
	const payload = readTranscriptRecord(record.payload);
	if (record.type !== "event_msg" || !payload || !genuine(record) || !genuine(payload)) return null;
	if (payload.type === "item_completed" && readTranscriptRecord(payload.item)?.type !== "UserMessage") return null;
	const at = Date.parse(String(record.timestamp));
	const now = Date.now();
	if (!Number.isFinite(at) || at > now) throw new Error("回报时间不明");
	if (!inWindow(window, at, now)) return null;
	if (["thread_rolled_back", "thread_reverted", "conversation_reverted"].includes(String(payload.type)))
		throw new Error("转录已回退");
	const turn = payload.turn_id;
	if (payload.type === "task_started") {
		native.started = typeof turn === "string" ? turn : null;
		native.accepted = false;
		return null;
	}
	if (payload.type === "turn_aborted" || (payload.type === "error" && payload.will_retry !== true)) {
		native.started = null;
		return null;
	}
	if (!native.started || turn !== native.started) return null;
	const source = JSON.stringify([native.thread, turn]);
	if (payload.type === "item_completed" && payload.thread_id === native.thread) {
		const item = readTranscriptRecord(payload.item);
		if (item?.type !== "UserMessage" || !genuine(item)) return null;
		if (typeof item.id !== "string" || !item.id) throw new Error("原生输入缺少事件号");
		const initial = first && !native.observedInput;
		native.observedInput = true;
		native.accepted = true;
		if (!initial && !revisions?.size) return null;
		const submitted = extractSubmittedUserPromptFromTranscriptRecord("codex", {
			type: "response_item",
			payload: { type: "message", role: "user", content: item.content },
		});
		if (!initial) {
			if (!submitted) return null;
			const r = revisions?.get(sha256Hex(submitted.text));
			if (!r || !(Date.parse(r.created_at) <= at)) return null;
			const marker = /^【改口通知 (N-[a-f0-9]{10})】\r?\n/u.exec(submitted.text)?.[1];
			if (!marker || !r.idempotency_key.startsWith(`user-intent-${marker}-`)) return null;
			revisions?.delete(r.prompt_sha256);
			return {
				kind: "received",
				label: "instruction",
				key: JSON.stringify([native.thread, turn, item.id]),
				delivery: sha256Hex(r.idempotency_key),
				at,
			};
		}
		// 只认首条。包装回执与签发全文必须同时吻合，后续同文输入不能顶替。
		if (!submitted) throw new Error("首条原生输入缺少可核实的正文");
		if (trialPromptMatches(submitted.text, prompt, handed))
			return { kind: "received", label: "initial", key: JSON.stringify([source, item.id]), at };
	}
	if (payload.type === "task_complete") {
		native.started = null;
		if (native.accepted && payload.error == null) return { kind: "completed", label: "completed", key: source, at };
	}
	return null;
}

/** 前一主会话降为侧会话后，只读其在任期内的记录。水合事件仅作唤醒。 */
export async function readWindow(
	window: Window,
	card: RuntimeBoardCard,
	summary: RuntimeTaskSessionSummary | undefined,
	ledger: TaskMessageInjectionRecord[],
	first: boolean,
	prompt: string,
	handed: string | null,
	observe: (value: Observation) => void,
) {
	const identity = summary?.agentNativeConversationSessionIdentity;
	if (
		!summary ||
		summary.taskId !== window.session ||
		!doesConversationSessionBelongToTask(summary, card.id) ||
		identity?.sourceAgentId !== "codex" ||
		!identity.nativeSessionId ||
		!identity.transcriptPath ||
		!summary.workspacePath ||
		!summary.runtimeSessionIncarnationId
	)
		throw new Error("执行会话归属未知");
	const thread = identity.nativeSessionId;
	const native = window.native ?? {
		thread,
		path: identity.transcriptPath,
		cwd: summary.workspacePath,
		offset: 0,
		boundary: null,
		started: null,
		accepted: false,
		observedInput: false,
	};
	if (native.thread !== thread || native.cwd !== summary.workspacePath) throw new Error("原生会话已换代");
	native.path = identity.transcriptPath;
	window.native = native;
	const now = Date.now();
	for (const entry of summary.agentWorkProgressEntries ?? []) {
		if (
			entry.owningKanbanTaskConversationSessionId !== window.session ||
			entry.owningNativeConversationSessionId !== thread ||
			!entry.owningRuntimeSessionIncarnationId ||
			!inWindow(window, entry.recordedAt, now)
		)
			continue;
		observe({
			kind: "progress",
			label: "progress",
			key: JSON.stringify([thread, entry.owningRuntimeSessionIncarnationId, entry.progressEntryId]),
			at: entry.recordedAt,
		});
	}
	const revisions = new Map<string, TaskMessageInjectionRecord>();
	for (const record of ledger) {
		const at = Date.parse(record.created_at);
		if (
			record.task_id !== card.id ||
			record.attempt_id !== window.session ||
			record.source !== "chief_of_staff" ||
			!inWindow(window, at, now)
		)
			continue;
		const accepted = resolveTaskMessageNativeAcceptance(record);
		const op = record.codex_native_prompt_delivery_operation;
		if (
			!accepted &&
			!op &&
			record.terminal_delivery_status === "delivered_and_submit_confirmed" &&
			record.idempotency_key.startsWith("user-intent-")
		)
			revisions.set(record.prompt_sha256, record);
		const proof = record.codex_native_prompt_delivery_evidence ?? op?.historicalAcceptanceEvidence;
		if (
			accepted?.channel !== "codex_turn_start" ||
			proof?.nativeSessionId !== thread ||
			!proof.nativeTurnId ||
			proof.nativeUserMessageId !== accepted.native_event_id
		)
			continue;
		observe({
			kind: "received",
			label: "instruction",
			key: JSON.stringify([thread, proof.nativeTurnId, proof.nativeUserMessageId]),
			delivery: sha256Hex(record.idempotency_key),
			at,
		});
	}
	const handle = await openCodexTranscriptHistoryReadSource(native.path, thread);
	try {
		const { record, endByteOffset } = await readCodexTranscriptSessionMetadata(handle);
		const metadata = readTranscriptRecord(record.payload);
		if (
			!codexTranscriptMetadataMatchesPersistentMainConversation(thread, record) ||
			metadata?.cwd !== native.cwd ||
			!["cli", "vscode"].includes(String(metadata.source))
		)
			throw new Error("转录归属不符");
		const start = native.offset || endByteOffset;
		if (native.offset && (native.offset < endByteOffset || (await boundary(handle, start)) !== native.boundary))
			throw new Error("转录游标已失效");
		const page = await readCodexTranscriptCompleteLinesFromSource(handle, start, 8 * 1024 * 1024);
		if (page.fileWasTruncated) throw new Error("转录已截断");
		if (page.nextByteOffset === start && page.appendedBytesRemainBeyondIncrementalReadBudget) {
			let large = await readLargeEvidenceLine(
				handle,
				start,
				page.fileSizeBytes,
				/^(type|timestamp|isMeta|isSidechain|synthetic|payload\.(type|turn_id|thread_id|will_retry|error|isMeta|isSidechain|synthetic|item\.(type|id|synthetic|isMeta|isSidechain)))$/u,
			);
			// 先在副本核对事件归属。仅原题对应的第一条输入需要正文，字段顺序不影响判断。
			if (first && !native.observedInput) {
				const probe = { ...native };
				nativeObservation({ ...window, native: probe }, large.line, false, prompt, handed);
				if (probe.observedInput) {
					const full = await readLargeEvidenceLine(
						handle,
						start,
						page.fileSizeBytes,
						/^(type|timestamp|isMeta|isSidechain|synthetic|payload\.(type|turn_id|thread_id|will_retry|error|isMeta|isSidechain|synthetic|item\.(type|id|synthetic|isMeta|isSidechain|content\.\d+\.(type|text))))$/u,
					);
					if (full.end !== large.end || full.digest !== large.digest) throw new Error("读取期间转录已变化");
					large = full;
				}
			}
			page.completeLines.push(large.line);
			page.nextByteOffset = large.end;
		}
		const pending = { ...window, native: { ...native } };
		for (const line of page.completeLines) {
			const value = nativeObservation(pending, line, first, prompt, handed, revisions);
			if (value) observe(value);
		}
		window.native = {
			...pending.native,
			offset: page.nextByteOffset,
			boundary: await boundary(handle, page.nextByteOffset),
		};
		return page.nextByteOffset === page.fileSizeBytes;
	} finally {
		await handle.close();
	}
}
