import { createHash } from "node:crypto";

import { REDACTION_POLICY_VERSION, redactSecrets } from "deterministic-session-context-core/core";
import { z } from "zod";
import {
	containsQuotaPercentage,
	questionAndAnswerTalkAboutQuotaRemainingStatus,
	talksAboutQuotaRemainingStatus,
} from "./quota-status-talk";
import {
	appendRecordLines,
	ensureRecordsRoot,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
} from "./records-storage";
import type { UtteranceRecord } from "./utterance-index";

export const BROWSER_UTTERANCE_SCHEMA_VERSION = 6;
const id = z
	.string()
	.max(256)
	.refine((value) => value.trim().length > 0);
const question = z
	.object({
		decisionQuestionId: z.string().refine((value) => !!value.trim()),
		optionIds: z.array(z.string().min(1)).optional(),
		selectedOptionIds: z.array(z.string().min(1)).optional(),
		questionId: id,
		itemId: id,
		occurrenceId: id,
		revision: id,
		text: z.string().min(1),
		options: z.array(z.string()),
		selected: z.array(z.string()),
	})
	.strict()
	.refine((q) => q.selected.every((label) => !!label.trim() && q.options.includes(label)));
const browserRecordSchema = z
	.object({
		v: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(BROWSER_UTTERANCE_SCHEMA_VERSION)]),
		answerPrompt: z.string().nullable().optional(),
		commentTarget: z
			.strictObject({
				itemId: id,
				occurrenceId: id,
				revision: id,
				partId: id.optional(),
				parentId: id.optional(),
				questionId: id.optional(),
				question: z.string().nullable(),
			})
			.optional(),
		instanceId: id,
		openedFromInstanceId: id.optional(),
		recordId: id,
		browserSessionId: id,
		recordedAt: z.number().int().nonnegative().max(8640000000000000),
		channel: z.enum(["conversation", "cockpit"]),
		kind: z.enum(["message", "answer", "comment", "annotation"]),
		// 一条原生活动的多道子问仍按一个处理记录收录。
		entries: z
			.array(
				z
					.object({
						text: z.string(),
						voice: z.literal(true).optional(),
						composed: z.boolean(),
						question: question.optional(),
					})
					.strict()
					.refine((e) => e.text.trim() !== "" || !!e.question?.selected.length),
			)
			.min(1),
	})
	.strict()
	.refine(
		(r) =>
			!r.entries.some((entry) => entry.voice) ||
			(r.v >= 5 && r.kind === "comment") ||
			(r.v === 6 && r.kind === "message" && r.channel === "conversation"),
	)
	.refine((r) => r.v >= 4 || r.openedFromInstanceId === undefined)
	.refine((r) => (r.v === 2 ? !r.commentTarget : (r.kind === "comment") === !!r.commentTarget))
	.refine((r) =>
		r.kind === "answer"
			? r.entries.every((e) => !!e.question) &&
				new Set(r.entries.map((e) => e.question?.decisionQuestionId)).size === r.entries.length
			: r.entries.length === 1 && !r.entries[0]?.question,
	);

export { browserRecordSchema };
export type BrowserRecord = z.infer<typeof browserRecordSchema>;
const file = (storage: RecordsStorage) => recordsPaths.browserSubmissions(storage.rootDirectory);
function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

// v2 未保留选项编号、组题面或评论位置。跨版本只比较当时实际保存过的字段。
function sameSubmission(a: BrowserRecord, b: BrowserRecord) {
	if (a.v === b.v) return JSON.stringify(a) === JSON.stringify(b);
	if (a.v !== 2 && b.v !== 2) return JSON.stringify({ ...a, v: 4 }) === JSON.stringify({ ...b, v: 4 });
	const earlier = (r: BrowserRecord) =>
		JSON.stringify(r, (key, value) =>
			["v", "commentTarget", "answerPrompt", "optionIds", "selectedOptionIds"].includes(key) ? undefined : value,
		);
	return earlier(a) === earlier(b);
}

function contentParts(record: BrowserRecord) {
	const parts = record.entries
		.flatMap((e) => [e.question?.text, ...(e.question?.options ?? []), e.text])
		.filter((p): p is string => !!p);
	if (record.commentTarget?.question) parts.unshift(record.commentTarget.question);
	if (record.answerPrompt) parts.unshift(record.answerPrompt);
	return parts;
}
function privateQuotaDetails(record: BrowserRecord, parts: string[]) {
	return (
		containsQuotaPercentage(parts.join(" ")) ||
		((record.kind === "answer" || !!record.commentTarget?.question) &&
			questionAndAnswerTalkAboutQuotaRemainingStatus(parts))
	);
}

export class BrowserRecordError extends Error {
	constructor(
		readonly reason: "invalid" | "filtered" | "conflict",
		message: string,
	) {
		super(message);
	}
}

/** 只接受运行时已验证的操作记录，不能将此入口直接暴露给浏览器或 agent。 */
export async function collectBrowserRecord(
	storage: RecordsStorage,
	input: BrowserRecord,
	evidence: {
		actor: "verified_browser" | "agent" | "program";
		sessionId: string;
		rejectText: (text: string) => boolean;
	},
) {
	const validated = browserRecordSchema.safeParse(input);
	if (!validated.success) throw new BrowserRecordError("invalid", "本人证据格式不符");
	// 未携带打开设备的本机记录继续使用第三版，避免仅因本机使用就阻断旧版回读。
	const record = validated.data;
	if (record.v === 6 && !(record.kind === "message" && record.entries.some((e) => e.voice))) record.v = 5;
	if (record.v === 5 && !record.entries.some((e) => e.voice)) record.v = 4;
	if (record.v === 4 && !record.openedFromInstanceId) record.v = 3;
	if (evidence.actor !== "verified_browser" || record.browserSessionId !== evidence.sessionId)
		throw new BrowserRecordError("invalid", "缺少本人操作证据");
	const parts = contentParts(record);
	const body = parts.join("\n");
	if (
		privateQuotaDetails(record, parts) ||
		record.entries.some(
			(e) =>
				e.question &&
				[...e.question.options, e.text].some((opt) =>
					evidence.rejectText(`${e.question?.text} ${opt}`.replace(/\s+/gu, " ")),
				),
		) ||
		[body, parts.join(" "), body.replace(/\s+/gu, " ")].some(
			(value) =>
				evidence.rejectText(value) || talksAboutQuotaRemainingStatus(value) || redactSecrets(value).text !== value,
		)
	)
		throw new BrowserRecordError("filtered", "内容不适合收录");
	await ensureRecordsRoot(storage);
	const path = file(storage);
	return storage.withFileLock(path, async () => {
		const lines = await readRecordLines(path);
		if (lines.unreadableLineCount) throw new Error("本人记录不可读");
		for (const row of lines.records) {
			const check = browserRecordSchema.safeParse(row);
			if (!check.success) throw new Error("本人记录格式不支持，已暂停写入");
			const prev = check.data;
			if (prev.recordId !== record.recordId || prev.instanceId !== record.instanceId) continue;
			if (!sameSubmission(prev, record)) throw new BrowserRecordError("conflict", "记录号对应的内容已变化");
			return false;
		}
		await appendRecordLines(path, [record]);
		return true;
	});
}

/** 读取真实操作记录，和转录共用原话查询、撤销和决定引文核验。 */
export async function readBrowserUtterances(storage: RecordsStorage) {
	const path = file(storage);
	const sourceLines: number[] = [];
	const lines = await readRecordLines(path, sourceLines);
	const utterances: UtteranceRecord[] = [];
	let unreadableLineCount = lines.unreadableLineCount;
	const seen = new Set<string>();
	for (const [index, row] of lines.records.entries()) {
		const parsed = browserRecordSchema.safeParse(row);
		if (!parsed.success) {
			unreadableLineCount++;
			continue;
		}
		const startLine = sourceLines[index];
		if (startLine === undefined) {
			unreadableLineCount++;
			continue;
		}
		const r = parsed.data;
		if (privateQuotaDetails(r, contentParts(r))) continue;
		const key = digest(JSON.stringify([r.instanceId, r.recordId]));
		if (seen.has(key)) {
			unreadableLineCount++;
			continue;
		}
		seen.add(key);
		for (const [i, entry] of r.entries.entries()) {
			const q = entry.question;
			const note = entry.text.trim() ? entry.text : "";
			const text = [...(q?.selected ?? []), note].filter(Boolean).join("\n");
			const messageId = `${key}/${i + 1}`;
			const at = new Date(r.recordedAt).toISOString();
			const session = digest(JSON.stringify([r.instanceId, r.browserSessionId]));
			utterances.push({
				v: 1,
				recordType: "utterance",
				device: r.instanceId,
				...(r.openedFromInstanceId ? { openedFromInstanceId: r.openedFromInstanceId } : {}),
				agent: "browser",
				nativeSessionId: session,
				messageId,
				utteranceId: `browser:${session}#${messageId}`,
				dedupKey: `browser#${messageId}`,
				kind: q?.selected.length ? "option_answer" : "typed",
				channel: q ? "structured_question" : "kanban_page_message",
				...(entry.voice ? { inputMethod: "voice" as const } : {}),
				utteredAt: at,
				text,
				textSha256: digest(text),
				spans:
					note && entry.composed
						? [{ start: text.length - note.length, end: text.length, kind: "pasted_or_composed" }]
						: [],
				question: q
					? { text: q.text, header: null, options: q.options, selected: q.selected, note: note || null }
					: null,
				kanbanTask: null,
				transcript: { path, startLine },
				collectedAt: at,
				redactionPolicyVersion: REDACTION_POLICY_VERSION,
				classifierVersion: r.v,
			});
		}
	}
	return { utterances, unreadableLineCount };
}
