// 原话索引：用户亲手输入或亲自选择的内容，逐字保存（先遮盖凭据），带出处。只追加。
// 有正面证据才收；程序投递的、agent 转述的、来历不明的不进这里。
// 一条消息里粘贴进来的部分留在正文中但单独标出；程序投递混进来的片段也标出，不能当引文。

import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readBrowserUtterances } from "./browser-records";
import { questionAndAnswerTalkAboutQuotaRemainingStatus, talksAboutQuotaRemainingStatus } from "./quota-status-talk";
import {
	appendRecordLines,
	isMissingFileError,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
} from "./records-storage";

export const UTTERANCE_KINDS = ["typed", "option_answer", "plan_rejection_followup"] as const;

/** 这句话经哪条路进了会话。只是事实标注。 */
export const UTTERANCE_CHANNELS = [
	"terminal",
	"terminal_mid_turn",
	"kanban_page_message",
	"kanban_review_comments",
	"kanban_prompt_library",
	"kanban_task_creation",
	"structured_question",
] as const;

/**
 * 正文里不算「用户键入」的范围（UTF-16 下标，左闭右开），其余部分都是键入的。
 * - `pasted_or_composed`：粘贴块，或看板把用户的话和别的内容拼在一起发出的消息。可能是用户自己写好贴进来的，
 *   也可能是别人写的；程序分不清，所以能当引文，但不能让决定自动变成有效。
 * - `program_delivered`：对得上投递登记的程序正文。不是用户说的，不能当引文。
 */
export const UTTERANCE_SPAN_KINDS = ["pasted_or_composed", "program_delivered"] as const;
export type UtteranceSpanKind = (typeof UTTERANCE_SPAN_KINDS)[number];

const utteranceSpanSchema = z.object({
	start: z.number().int().nonnegative(),
	end: z.number().int().nonnegative(),
	kind: z.enum(UTTERANCE_SPAN_KINDS),
});
export type UtteranceSpan = z.infer<typeof utteranceSpanSchema>;

export const utteranceRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("utterance"),
	/** `<agent>:<原生会话 ID>#<消息 ID>`，与长期授权登记的出处写法一致。 */
	utteranceId: z.string().min(1),
	device: z.string().min(1),
	openedFromInstanceId: z.string().min(1).optional(),
	agent: z.string().min(1),
	nativeSessionId: z.string().min(1),
	messageId: z.string().min(1),
	/** 跨会话去重用：分叉出的会话带着父会话记录的副本，同一条消息只收一次。 */
	dedupKey: z.string().min(1),
	/** UTC；转录里没有时间时为 null，不推断。 */
	utteredAt: z.string().nullable(),
	kind: z.enum(UTTERANCE_KINDS),
	/** 按钮生成的固定文案，只证明一次选择。 */
	selection: z.literal("plan_approval").optional(),
	/** 撤回后在同一输入位置重发的下一稿。 */
	supersededBy: z.string().min(1).optional(),
	channel: z.enum(UTTERANCE_CHANNELS),
	inputMethod: z.literal("voice").optional(),
	text: z.string(),
	textSha256: z.string(),
	spans: z.array(utteranceSpanSchema),
	/** 选项作答时的问题原文与选项；其他种类为 null。 */
	question: z
		.object({
			text: z.string(),
			header: z.string().nullable(),
			options: z.array(z.string()),
			selected: z.array(z.string()),
			note: z.string().nullable(),
		})
		.nullable(),
	/** 会话所属的看板卡；没有卡的会话为 null。 */
	kanbanTask: z
		.object({
			workspaceId: z.string(),
			taskId: z.string(),
			taskCreatedAt: z.number().nullable(),
			conversationSessionId: z.string().nullable(),
		})
		.nullable(),
	transcript: z.object({ path: z.string(), startLine: z.number().int() }),
	/** 收录时用的凭据遮盖规则版本和分类规则版本。已收的正文不重写。 */
	redactionPolicyVersion: z.string(),
	classifierVersion: z.number().int(),
	collectedAt: z.string(),
});
export type UtteranceRecord = z.infer<typeof utteranceRecordSchema>;

export const utteranceRetractionRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("retraction"),
	utteranceId: z.string().min(1),
	reason: z.string().min(1),
	retractedAt: z.string(),
});
export type UtteranceRetractionRecord = z.infer<typeof utteranceRetractionRecordSchema>;

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function buildUtteranceId(input: { agent: string; nativeSessionId: string; messageId: string }): string {
	return `${input.agent}:${input.nativeSessionId}#${input.messageId}`;
}

// Claude 的消息 ID 是 UUID，Codex 的是 `msg_<UUID>`；选项作答和驳回计划时附的话的 ID 是
// 「工具调用号或消息 ID」加一段后缀（`/q2`、`/plan-rejection-followup`），工具调用号（`toolu_…`、`call_…`）也全局唯一。
// 后缀要算进去：同一次提问里两道题答了同一个字，时间和正文都一样，只有题号不同。
const GLOBALLY_UNIQUE_MESSAGE_ID_PATTERN =
	/^(?:(?:[a-z]+_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:toolu|call)_[A-Za-z0-9_-]{8,})(?:\/[a-z0-9-]+)?$/u;

/**
 * 消息 ID 全局唯一（UUID 之类）时按 ID 去重；只在会话内唯一（如行号）时按「时间＋正文摘要」去重，
 * 这样同一会话里两次内容相同的短答（时间不同）不会被并成一条。时间也没有时只能按会话内的 ID。
 */
export function buildUtteranceDedupKey(input: {
	agent: string;
	nativeSessionId: string;
	messageId: string;
	utteredAt: string | null;
	textSha256: string;
}): string {
	if (GLOBALLY_UNIQUE_MESSAGE_ID_PATTERN.test(input.messageId)) return `${input.agent}#id#${input.messageId}`;
	if (input.utteredAt) return `${input.agent}#at#${input.utteredAt}#${input.textSha256}`;
	return `${input.agent}#session#${input.nativeSessionId}#${input.messageId}`;
}

/** 出处的写法：`<设备> <UTC 时间> <agent>:<会话 ID>#<消息 ID> 「原话」`。 */
export function formatUtteranceSourceQuote(
	utterance: Pick<UtteranceRecord, "device" | "utteredAt" | "utteranceId" | "openedFromInstanceId">,
	quoteText: string,
): string {
	const time = utterance.utteredAt ? utterance.utteredAt.replace(/\.\d+Z$/u, "Z") : "时间未知";
	const via = utterance.openedFromInstanceId ? `（从 ${utterance.openedFromInstanceId} 打开）` : "";
	return `${utterance.device}${via} ${time} ${utterance.utteranceId} 「${quoteText}」`;
}

export interface UtteranceIndexSnapshot {
	utterances: UtteranceRecord[];
	retractedUtteranceIds: Set<string>;
	codexLineSources: Map<string, string>;
	unreadableLineCount: number;
}

function yearMonthOf(isoTime: string | null, fallback: Date): string {
	const time = isoTime && !Number.isNaN(Date.parse(isoTime)) ? new Date(isoTime) : fallback;
	return time.toISOString().slice(0, 7);
}

/**
 * 重放索引文件：同一条原话有多条记录时以收录时间最晚的为准（重新分类时追加）；撤销晚于最后一次收录的不返回。
 * 记录按原话的月份分文件，撤销写在撤销当月的文件里，所以先后只能按记录里的时间比，不能按读到的顺序。
 */
export async function loadUtteranceIndex(
	storage: RecordsStorage,
	options?: { includeBrowser?: boolean },
): Promise<UtteranceIndexSnapshot> {
	const browser =
		options?.includeBrowser === false
			? { utterances: [], unreadableLineCount: 0 }
			: await readBrowserUtterances(storage);
	const codexLineSources = new Map<string, string>();
	const originalTimes = new Map<string, string>();
	const directory = recordsPaths.utteranceDirectory(storage.rootDirectory);
	let fileNames: string[];
	try {
		fileNames = (await readdir(directory)).filter((name) => name.endsWith(".jsonl")).sort();
	} catch (error) {
		if (!isMissingFileError(error)) throw error;
		return { ...browser, codexLineSources, retractedUtteranceIds: new Set() };
	}
	const byId = new Map<string, UtteranceRecord>();
	const latestRetractionAtById = new Map<string, string>();
	for (const row of browser.utterances) byId.set(row.utteranceId, row);
	let unreadableLineCount = browser.unreadableLineCount;
	for (const fileName of fileNames) {
		const read = await readRecordLines(join(directory, fileName));
		unreadableLineCount += read.unreadableLineCount;
		for (const record of read.records) {
			const utterance = utteranceRecordSchema.safeParse(record);
			if (utterance.success) {
				if (
					utterance.data.agent === "codex" &&
					utterance.data.messageId.startsWith("line-") &&
					utterance.data.transcript &&
					(!originalTimes.has(utterance.data.utteranceId) ||
						utterance.data.collectedAt < (originalTimes.get(utterance.data.utteranceId) ?? ""))
				) {
					originalTimes.set(utterance.data.utteranceId, utterance.data.collectedAt);
					codexLineSources.set(utterance.data.utteranceId, utterance.data.transcript.path);
				}
				const existing = byId.get(utterance.data.utteranceId);
				if (!existing || utterance.data.collectedAt >= existing.collectedAt)
					byId.set(utterance.data.utteranceId, utterance.data);
				continue;
			}
			const retraction = utteranceRetractionRecordSchema.safeParse(record);
			if (!retraction.success) {
				unreadableLineCount += 1;
				continue;
			}
			const previous = latestRetractionAtById.get(retraction.data.utteranceId);
			if (!previous || retraction.data.retractedAt > previous)
				latestRetractionAtById.set(retraction.data.utteranceId, retraction.data.retractedAt);
		}
	}
	const retractedUtteranceIds = new Set<string>();
	for (const [utteranceId, retractedAt] of latestRetractionAtById) {
		const utterance = byId.get(utteranceId);
		// 撤销之后又被重新收录（分类规则改回来）时，以后来的收录为准。
		if (!utterance || retractedAt >= utterance.collectedAt) retractedUtteranceIds.add(utteranceId);
	}
	return {
		utterances: [...byId.values()].filter((utterance) => !retractedUtteranceIds.has(utterance.utteranceId)),
		retractedUtteranceIds,
		codexLineSources,
		unreadableLineCount,
	};
}

export async function appendUtterances(storage: RecordsStorage, utterances: readonly UtteranceRecord[]): Promise<void> {
	const byMonth = new Map<string, UtteranceRecord[]>();
	for (const utterance of utterances) {
		const yearMonth = yearMonthOf(utterance.utteredAt, storage.now());
		const bucket = byMonth.get(yearMonth) ?? [];
		bucket.push(utterance);
		byMonth.set(yearMonth, bucket);
	}
	for (const [yearMonth, bucket] of byMonth)
		await appendRecordLines(
			recordsPaths.utteranceMonthFile(storage.rootDirectory, yearMonth),
			bucket,
			storage.rootDirectory,
		);
}

/** 发现某条不是用户亲手输入时，追加一条撤销，原记录不改不删。 */
export async function retractUtterance(storage: RecordsStorage, utteranceId: string, reason: string): Promise<void> {
	const record: UtteranceRetractionRecord = {
		v: 1,
		recordType: "retraction",
		utteranceId,
		reason,
		retractedAt: storage.now().toISOString(),
	};
	await appendRecordLines(
		recordsPaths.utteranceMonthFile(storage.rootDirectory, yearMonthOf(null, storage.now())),
		[record],
		storage.rootDirectory,
	);
}

export interface UtteranceSearchQuery {
	includeSuperseded?: boolean;
	/** 全部都要出现的关键词；不分大小写，逐字比对，不做分词或语义匹配。 */
	keywords?: readonly string[];
	sinceIso?: string;
	untilIso?: string;
	nativeSessionId?: string;
	taskId?: string;
	limit?: number;
}

/**
 * 谈到额度或用量剩余状况的原话留在索引里，但不向任何卡输出：查不出来，只计数；
 * 可以当引文（照常逐字核验），但引文的文字不显示。按正文现算，不落盘：判断规则改了不用重新收录。
 */
export function isUtteranceWithheldFromOutput(utterance: UtteranceRecord): boolean {
	// 选项题连题头、没选的选项和附言一起看：查询会把整道题带出来，哪一处谈到都不能输出。
	// 一问一答合起来看：题面问额度怎么样、选的是「不多了」，分开看都不算。
	const question = utterance.question;
	if (!question)
		return (
			talksAboutQuotaRemainingStatus(utterance.text) ||
			(utterance.spans.some((span) => span.kind === "program_delivered") &&
				talksAboutQuotaRemainingStatus(userWrittenWholeText(utterance)))
		);
	return questionAndAnswerTalkAboutQuotaRemainingStatus([
		question.text,
		question.header ?? "",
		...question.options,
		question.note ?? "",
		utterance.text,
	]);
}

/** 引文不显示时，出处里代替引文文字的字样。 */
export const HIDDEN_QUOTE_PLACEHOLDER = "引文未显示";

export function countUtterancesWithheldFromOutput(utterances: readonly UtteranceRecord[]): number {
	return utterances.filter(isUtteranceWithheldFromOutput).length;
}

/** 原号恢复前分叉副本可能已单独入账。两号均可核对引文，列表只展示一份。 */
export function withoutForkCopies(rows: readonly UtteranceRecord[]): UtteranceRecord[] {
	const source = new Map<string, string>();
	return rows.filter((row) => {
		const session = source.get(row.dedupKey);
		if (session !== undefined) return session === row.nativeSessionId;
		source.set(row.dedupKey, row.nativeSessionId);
		return true;
	});
}

export function searchUtterances(
	utterances: readonly UtteranceRecord[],
	query: UtteranceSearchQuery,
): UtteranceRecord[] {
	const keywords = (query.keywords ?? []).map((keyword) => keyword.toLowerCase()).filter(Boolean);
	const since = query.sinceIso ? Date.parse(query.sinceIso) : Number.NEGATIVE_INFINITY;
	const until = query.untilIso ? Date.parse(query.untilIso) : Number.POSITIVE_INFINITY;
	const matched = utterances.filter((utterance) => {
		if (utterance.supersededBy && !query.includeSuperseded) return false;
		if (isUtteranceWithheldFromOutput(utterance)) return false;
		if (query.nativeSessionId && utterance.nativeSessionId !== query.nativeSessionId) return false;
		if (query.taskId && utterance.kanbanTask?.taskId !== query.taskId) return false;
		if (query.sinceIso || query.untilIso) {
			const at = utterance.utteredAt ? Date.parse(utterance.utteredAt) : Number.NaN;
			if (Number.isNaN(at) || at < since || at > until) return false;
		}
		if (keywords.length === 0) return true;
		const haystack = `${userWrittenWholeText(utterance)}\n${utterance.question?.text ?? ""}`.toLowerCase();
		return keywords.every((keyword) => haystack.includes(keyword));
	});
	const unique = withoutForkCopies(matched);
	unique.sort((left, right) => (right.utteredAt ?? "").localeCompare(left.utteredAt ?? ""));
	return query.limit ? unique.slice(0, query.limit) : unique;
}

/** 接受完整的 `<agent>:<会话 ID>#<消息 ID>`，或只给其中的消息 ID 部分（要求唯一）。 */
export function findUtteranceByReference(
	utterances: readonly UtteranceRecord[],
	reference: string,
): UtteranceRecord | null {
	const trimmed = reference.trim();
	const exact = utterances.find((utterance) => utterance.utteranceId === trimmed);
	if (exact) return exact;
	const byMessageId = utterances.filter((utterance) => utterance.messageId === trimmed);
	return byMessageId.length === 1 ? (byMessageId[0] ?? null) : null;
}

export type QuoteVerificationFailure =
	| "utterance_not_in_index"
	| "quote_is_empty"
	| "quote_text_not_found_in_utterance"
	| "quote_overlaps_program_delivered_content";

/** 引文落在哪一档：全在键入的部分，还是碰到了粘贴或拼成的部分。 */
export type QuoteGrade = "typed" | "pasted_or_composed" | "plan_approval" | "superseded";

export type QuoteVerification =
	| {
			verified: true;
			utterance: UtteranceRecord;
			start: number;
			end: number;
			grade: QuoteGrade;
			/** 引文就是整条原话（首尾空白不计），不是从中截出来的一段。 */
			isWholeUtterance: boolean;
	  }
	| { verified: false; failure: QuoteVerificationFailure; utterance: UtteranceRecord | null };

function removeSpans(text: string, spans: readonly UtteranceSpan[], kind?: UtteranceSpanKind): string {
	let kept = "";
	let cursor = 0;
	for (const span of [...spans].sort((left, right) => left.start - right.start)) {
		if (kind && span.kind !== kind) continue;
		kept += text.slice(cursor, Math.max(cursor, span.start));
		cursor = Math.max(cursor, span.end);
	}
	return kept + text.slice(cursor);
}

function overlapsSpan(spans: readonly UtteranceSpan[], kind: UtteranceSpanKind, start: number, end: number): boolean {
	return spans.some((span) => span.kind === kind && start < span.end && end > span.start);
}

/**
 * 用户在这条消息里写的全部内容：去掉程序投递的片段，首尾空白不计。
 * 引用「整条原话」时用它，不要直接拿 `text`：`text` 里可能夹着程序片段，带着它的引文核不过。
 */
export function userWrittenWholeText(utterance: Pick<UtteranceRecord, "text" | "spans">): string {
	return removeSpans(utterance.text, utterance.spans, "program_delivered").trim();
}

/** 引用中可以夹有粘贴块，但至少要有本人输入的非空文字。 */
export function hasTypedContent(utterance: Pick<UtteranceRecord, "text" | "spans">) {
	return removeSpans(utterance.text, utterance.spans).trim().length > 0;
}

/**
 * 引文必须是原话的精确片段：逐字符比对，区分大小写，保留空白和标点。
 * 同一段文字在原话里出现多次时取最好的一处：先要不碰程序投递的片段，其次优先全在键入部分的。
 */
export function verifyQuoteAgainstUtterance(utterance: UtteranceRecord | null, quoteText: string): QuoteVerification {
	if (!utterance) return { verified: false, failure: "utterance_not_in_index", utterance: null };
	if (!quoteText) return { verified: false, failure: "quote_is_empty", utterance };
	// 消息里混有程序投递的片段时，「整条」指去掉这些片段后用户写的全部内容。
	const userWrittenText = userWrittenWholeText(utterance);
	const isWholeUtterance = quoteText.trim() === userWrittenText && userWrittenText.length > 0;
	let searchFrom = 0;
	let foundAny = false;
	let pastedOccurrence: { start: number; end: number } | null = null;
	for (;;) {
		const start = utterance.text.indexOf(quoteText, searchFrom);
		if (start === -1) break;
		foundAny = true;
		const end = start + quoteText.length;
		searchFrom = start + 1;
		if (overlapsSpan(utterance.spans, "program_delivered", start, end)) continue;
		if (!overlapsSpan(utterance.spans, "pasted_or_composed", start, end))
			return {
				verified: true,
				utterance,
				start,
				end,
				grade: utterance.selection ?? (utterance.supersededBy ? "superseded" : "typed"),
				isWholeUtterance,
			};
		pastedOccurrence ??= { start, end };
	}
	if (pastedOccurrence)
		return { verified: true, utterance, ...pastedOccurrence, grade: "pasted_or_composed", isWholeUtterance };
	// 用户的话被程序片段隔成前后两截时，「整条」在正文里不是连着的一段，上面的逐字查找找不到它
	// （或只在程序片段里碰巧找到同样的字）。这时引文要与用户写的全部内容一字不差，才当整条认。
	const programSpans = utterance.spans.filter((span) => span.kind === "program_delivered");
	if (programSpans.length > 0 && userWrittenText.length > 0 && quoteText === userWrittenText) {
		const touchesPasted = utterance.spans.some(
			(span) =>
				span.kind === "pasted_or_composed" &&
				!programSpans.some((program) => program.start <= span.start && span.end <= program.end),
		);
		return {
			verified: true,
			utterance,
			// 这种引文在正文里没有连续的位置：给的是整条消息的范围，中间夹着的程序片段不属于引文。
			start: 0,
			end: utterance.text.length,
			grade: touchesPasted ? "pasted_or_composed" : "typed",
			isWholeUtterance: true,
		};
	}
	return {
		verified: false,
		failure: foundAny ? "quote_overlaps_program_delivered_content" : "quote_text_not_found_in_utterance",
		utterance,
	};
}
