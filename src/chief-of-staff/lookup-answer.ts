import { z } from "zod";
import {
	type Checks,
	coverage,
	describeCard,
	excerpt,
	type LookupInput,
	type LookupRecords,
	type Quote,
	versionText,
	when,
} from "./lookup";
import { prepareCatalog, type Row } from "./lookup-catalog";

const key = z.string().min(1).max(64);
const response = z.strictObject({
	answer: z.string().trim().min(1).max(900),
	ids: z.array(key).max(6),
	quotes: z.array(z.strictObject({ id: key, text: z.string().min(1).max(500) })).max(10),
});
type Answer = z.infer<typeof response>;

function originals(row: Row): Quote[] {
	if (row.kind === "words") return [row.target];
	if (row.kind === "decisions") return row.withdrawal ? [...row.target.quotes, row.withdrawal] : row.target.quotes;
	// 卡片只能证明状态，不能拿介绍、进展或待回答题面当作本人引文。
	return [];
}

// 逐条剥掉框住的完整引文，原句内部可以再有成对的引号。
function unquoted(answer: string, quotes: Answer["quotes"]) {
	let start = 0;
	const outside: string[] = [];
	for (const q of quotes) {
		let depth = 0;
		for (const ch of q.text) {
			if (ch === "「") depth++;
			if (ch === "」" && --depth < 0) return;
		}
		if (depth) return;
		const framed = `「${q.text}」`;
		const index = answer.indexOf(framed, start);
		if (index < 0) return;
		outside.push(answer.slice(start, index));
		start = index + framed.length;
	}
	outside.push(answer.slice(start));
	const plain = outside.join(" ");
	if (/[「」“”『』"‘]/u.test(plain) || /(?<![a-z])’|’(?![a-z])/iu.test(plain)) return;
	return plain;
}

/** 句界和输入来源须落在同一次出现上。不能拿一处粘贴的完整句和另一处键入的半句拼证据。 */
export function sentenceAt(source: string, offset: number, text: string) {
	if (source === text) return true;
	if ([...text.trim()].length < 2) return false;
	const boundary = /[。！？!?；;\r\n]/u;
	let start = offset,
		end = offset + text.length;
	while (start > 0 && /[ \t]/u.test(source[start - 1] ?? "")) start--;
	while (end < source.length && /[ \t]/u.test(source[end] ?? "")) end++;
	return (
		(!start || boundary.test(source[start - 1] ?? "")) &&
		(end === source.length || boundary.test(text.slice(-1)) || boundary.test(source[end] ?? ""))
	);
}

function fullQuote(o: Quote, text: string) {
	if (!o.text.includes(text) || !/[\p{L}\p{N}]/u.test(text)) return false;
	if (o.verify) return o.verify(text);
	if (o.composed) return false;
	if (o.selected?.includes(text)) return true;
	for (let offset = o.text.indexOf(text); offset >= 0; offset = o.text.indexOf(text, offset + 1))
		if (sentenceAt(o.text, offset, text)) return true;
	return false;
}

/** 按引号逐处配对。只认本次交给模型的编号，查证用同一份完整原文，不用拼接字符串或题干。 */
function verify(raw: string, rows: ReadonlyMap<string, Row>, checks: Checks) {
	if (!checks.reply(raw)) return;
	const parsed = response.safeParse(JSON.parse(raw));
	if (!parsed.success) return;
	const { answer, ids, quotes } = parsed.data;
	const used = new Set(ids);
	if (
		ids.length !== used.size ||
		ids.some((id) => !rows.has(id)) ||
		!checks.reply(answer) ||
		answer.includes("本次查询（")
	)
		return;
	const outside = unquoted(answer, quotes);
	if (outside === undefined) return;
	for (const m of outside.matchAll(/D-[a-zA-Z0-9]{4}(?:@\d+)?|(?<![A-Za-z0-9])[CW]\d+(?![A-Za-z0-9])/gu)) {
		const id = m[0];
		if (!used.has(id) && !(id.startsWith("D-") && !id.includes("@") && ids.some((v) => v.startsWith(id + "@"))))
			return;
	}
	if (
		!ids.length &&
		!/未找到|没找到|没查到|未查到|无法核实|没有找到|缺少|没有查到|没能查到|没能找到|没有对应|无法判断|没看到|未见/u.test(
			answer,
		)
	)
		return;
	if (
		ids.length &&
		!quotes.length &&
		(ids.some((id) => rows.get(id)?.kind === "words") || !ids.some((id) => rows.get(id)?.kind === "cards"))
	)
		return;
	const citations: string[] = [];
	for (const q of quotes) {
		const row = rows.get(q.id);
		if (!row || !used.has(q.id) || !q.text.trim() || !checks.reply(q.text)) return;
		const source = originals(row).find((o) => fullQuote(o, q.text));
		if (!source) return;
		citations.push(`${q.id} · ${when(source.at).slice(0, 10)}`);
	}
	return { data: parsed.data, citations };
}

function details(row: Row, input: LookupInput, data: Answer) {
	const terms = data.quotes.filter((q) => q.id === row.id).map((q) => q.text.toLowerCase());
	if (row.kind === "cards") return `看板快照 · ${row.id}\n${describeCard(row.target, input.progress)}`;
	if (row.kind === "decisions") {
		const body = versionText(
			row.target,
			row.next,
			(s) => terms.filter((t) => s.toLowerCase().includes(t)).length,
			terms,
		);
		const withdrawal = row.withdrawal;
		const note = withdrawal
			? `\n整条决定已撤回 · ${when(withdrawal.at)} 「${excerpt(withdrawal.text, terms).text}」`
			: withdrawal === null
				? "\n整条决定已撤回，撤回原话无法核实或不能展示"
				: "";
		return `决定及其依据\n${body}${note}`;
	}
	const w = row.target;
	const part = excerpt(w.text, terms);
	return [
		`已收录的原话 · ${row.id} · ${when(w.at)}`,
		w.question ? `当时的问题「${excerpt(w.question, terms, 240).text}」` : "",
		`${part.excerpt ? "节选" : ""}「${part.text}」${w.composed ? "（含非键入内容）" : ""}`,
	]
		.filter(Boolean)
		.join("\n");
}

export async function answerLookup(input: LookupInput, records: LookupRecords, checks: Checks) {
	if (!input.pick) return;
	const catalog = await prepareCatalog(input, records, checks);
	const rows = new Map(catalog.rows.map((row) => [row.id, row]));
	if (!rows.size || rows.size !== catalog.rows.length) return;
	for (const retry of [false, true]) {
		// 重答不回传被拒的输出，包括其中的引文、编号和任何受限片段。
		const question = retry
			? `上次的内容、篇幅或引文未通过核验。请缩短内容并按原问题重新作答，只用本目录确有的编号，逐一核实每一处「」和 quotes 的编号、顺序与原文。不能引用登记归纳、卡片、题干或未选择的选项。\n${catalog.question}`
			: catalog.question;
		if (
			!checks.catalog(question) ||
			!checks.catalog(catalog.body + question) ||
			!checks.catalog(`目录\n${catalog.body}\n问题\n${JSON.stringify(question)}`)
		)
			break;
		try {
			const raw = await input.pick(catalog.body, question);
			const accepted = verify(raw, rows, checks);
			if (!accepted) continue;
			const { data, citations } = accepted;
			const related = [...data.ids];
			if (
				input.reference &&
				rows.has(input.reference) &&
				!related.includes(input.reference) &&
				data.ids.some((id) => {
					const r = rows.get(id);
					return r?.kind === "cards" && r.target.selected;
				})
			)
				related.push(input.reference);
			const material = related.flatMap((id) => {
				const row = rows.get(id);
				return row ? [details(row, input, data)] : [];
			});
			const sources = [
				...new Set([...citations, ...data.ids.filter((id) => !data.quotes.some((q) => q.id === id))]),
			];
			const short = data.answer + (sources.length ? `\n出处 · ${sources.join(" ｜ ")}` : "");
			const reply = [short, coverage(records), ...material, ...records.gaps].join("\n\n");
			if (checks.reply(reply)) return reply;
		} catch {
			// 结构错误、原生过滤和临时失败均至多重答一次。
		}
	}
	records.gaps.add("模型查证未完成或引用未通过核验，已改用编号和字面关键词。");
}
