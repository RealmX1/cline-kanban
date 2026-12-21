import { createHash } from "node:crypto";

import { REDACTION_POLICY_VERSION, redactSecrets } from "deterministic-session-context-core/core";
import { z } from "zod";
import { questionAndAnswerTalkAboutQuotaRemainingStatus, talksAboutQuotaRemainingStatus } from "./quota-status-talk";
import {
	appendRecordLines,
	ensureRecordsRoot,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
} from "./records-storage";
import type { UtteranceRecord } from "./utterance-index";

export const BROWSER_UTTERANCE_SCHEMA_VERSION = 2;
const id = z.string().trim().min(1).max(256);
const question = z
	.object({
		decisionQuestionId: id,
		questionId: id,
		itemId: id,
		occurrenceId: id,
		revision: id,
		text: z.string().min(1),
		options: z.array(z.string()),
		selected: z.array(z.string()),
	})
	.strict()
	.refine((q) => q.selected.every((label) => q.options.includes(label)));
const browserRecordSchema = z
	.object({
		v: z.literal(BROWSER_UTTERANCE_SCHEMA_VERSION),
		instanceId: id,
		recordId: id,
		browserSessionId: id,
		recordedAt: z.number().int().nonnegative().max(8640000000000000),
		channel: z.enum(["conversation", "cockpit"]),
		kind: z.enum(["message", "answer", "comment", "annotation"]),
		// 一条原生活动的多道子问仍按一个处理记录收录。
		entries: z
			.array(
				z
					.object({ text: z.string(), composed: z.boolean(), question: question.optional() })
					.strict()
					.refine((e) => e.text.trim() !== "" || !!e.question?.selected.length),
			)
			.min(1),
	})
	.strict()
	.refine((r) =>
		r.kind === "answer"
			? r.entries.every((e) => !!e.question) &&
				new Set(r.entries.map((e) => e.question?.decisionQuestionId)).size === r.entries.length
			: r.entries.length === 1 && !r.entries[0]?.question,
	);

export type BrowserRecord = z.infer<typeof browserRecordSchema>;
const file = (storage: RecordsStorage) => recordsPaths.browserSubmissions(storage.rootDirectory);
function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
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
	const record = browserRecordSchema.parse(input);
	if (evidence.actor !== "verified_browser" || record.browserSessionId !== evidence.sessionId)
		throw new Error("缺少本人操作证据");
	const parts = record.entries
		.flatMap((e) => [e.question?.text, ...(e.question?.options ?? []), e.text])
		.filter((p): p is string => !!p);
	const body = parts.join("\n");
	if (
		(record.kind === "answer" && questionAndAnswerTalkAboutQuotaRemainingStatus(parts)) ||
		record.entries.some((e) =>
			e.question?.options.some((opt) => evidence.rejectText(`${e.question?.text} ${opt}`)),
		) ||
		[body, parts.join(" "), body.replace(/\s+/gu, " ")].some(
			(value) =>
				evidence.rejectText(value) || talksAboutQuotaRemainingStatus(value) || redactSecrets(value).text !== value,
		)
	)
		throw new Error("内容不适合收录");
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
			if (JSON.stringify(prev) !== JSON.stringify(record)) throw new Error("记录号对应的内容已变化");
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
				agent: "browser",
				nativeSessionId: session,
				messageId,
				utteranceId: `browser:${session}#${messageId}`,
				dedupKey: `browser#${messageId}`,
				kind: q?.selected.length ? "option_answer" : "typed",
				channel: q ? "structured_question" : "kanban_page_message",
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
