import { z } from "zod";
import {
	type Checks,
	coverage,
	describeCard,
	excerpt,
	gapLines,
	type LookupInput,
	type LookupRecords,
	type LookupReport,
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

function pickedIds(value: unknown) {
	if (value && typeof value === "object" && "ids" in value && Array.isArray(value.ids))
		return value.ids.slice(0, 6).filter((id): id is string => typeof id === "string");
}

/** 两层进程边界都拒绝不安全的原文。仅从已核验的目录取编号，故意不生成可通过答复核验的结构。 */
export function checkedPickReply(raw: string, ids: ReadonlySet<string>, check: Checks["reply"]) {
	if (raw.length > 65536) return;
	if (check(raw)) return raw;
	try {
		const selected = pickedIds(JSON.parse(raw))?.filter((id) => ids.has(id));
		if (!selected) return;
		const result = JSON.stringify({ ids: selected });
		if (check(result)) return result;
	} catch {
		// 非结构化输出不能用于定位来源。
	}
	return;
}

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
	const boundary = (i: number) => {
		if (/[。！？!?；;\r\n]/u.test(source[i] ?? "")) return true;
		if (source[i] !== "." || (i + 1 < source.length && !/\s/u.test(source[i + 1] ?? ""))) return false;
		// 常见缩写和省略号后不能截掉前半句的限定语。
		return !/(?:\.|\b(?:e\.g|i\.e|vs|mr|mrs|ms|dr|prof))$/iu.test(source.slice(Math.max(0, i - 8), i));
	};
	let start = offset,
		end = offset + text.length;
	while (start > 0 && /[ \t]/u.test(source[start - 1] ?? "")) start--;
	while (end < source.length && /[ \t]/u.test(source[end] ?? "")) end++;
	return (
		(!start || boundary(start - 1)) && (end === source.length || boundary(offset + text.length - 1) || boundary(end))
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
function verify(value: unknown, rows: ReadonlyMap<string, Row>, checks: Checks) {
	const parsed = response.safeParse(value);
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

function details(row: Row, input: LookupInput, data?: Answer, budget = 20000) {
	const terms = (data?.quotes ?? []).filter((q) => q.id === row.id).map((q) => q.text.toLowerCase());
	if (row.kind === "cards") return `看板快照 · ${row.id}\n${describeCard(row.target, input.progress)}`;
	if (row.kind === "decisions") {
		const limit = data ? 640 : Math.floor(budget / (row.withdrawal ? 3 : 2));
		const body = versionText(
			row.target,
			row.next,
			(s) => terms.filter((t) => s.toLowerCase().includes(t)).length,
			terms,
			limit,
		);
		const withdrawal = row.withdrawal;
		const note = withdrawal
			? `\n整条决定已撤回 · ${when(withdrawal.at)} 「${excerpt(withdrawal.text, terms, limit).text}」`
			: withdrawal === null
				? "\n整条决定已撤回，撤回原话无法核实或不能展示"
				: "";
		return `决定及其依据\n${body}${note}`;
	}
	const w = row.target;
	const width = w.question ? (data ? 240 : Math.min(3000, Math.floor(budget / 3))) : 0;
	const part = excerpt(w.text, terms, data ? 640 : budget - width);
	return [
		`已收录的原话 · ${row.id} · ${when(w.at)}`,
		w.question ? `当时的问题「${excerpt(w.question, terms, width).text}」` : "",
		`${part.excerpt ? "节选" : ""}「${part.text}」${w.composed ? "（含非键入内容）" : ""}`,
	]
		.filter(Boolean)
		.join("\n");
}

/** 不从展示文本反推边界。原话里面也可能有空行或伪造的标题。 */
function report(answer: string, records: LookupRecords, material: string[], checks: Checks): LookupReport {
	const heading = coverage(records);
	const lookupMaterials = [checks.reply(heading) ? heading : "本次查询（范围无法展示）"];
	// 保留原来的总长上限，只加长度，不拼接内容做跨记录过滤。先为范围、缺口与省略提示留位。
	let remaining = 24000 - answer.length - (lookupMaterials[0]?.length ?? 0) - 100;
	const fits = (part: string) => {
		if (!checks.reply(part) || part.length + 2 > remaining) return false;
		remaining -= part.length + 2;
		return true;
	};
	const gaps = gapLines(records).filter(fits);
	const safe = material.filter(fits);
	const missing = material.length - safe.length;
	if (missing) gaps.push(`另有 ${missing} 份材料受限或过长，未展示。`);
	lookupMaterials.push(...safe, ...gaps);
	return { answer, lookupMaterials };
}

export async function answerLookup(input: LookupInput, records: LookupRecords, checks: Checks): Promise<LookupReport> {
	if (!input.pick) return report("这次没能完成查证。", records, [], checks);
	const catalog = prepareCatalog(input, records, checks);
	const rows = new Map(catalog.rows.map((row) => [row.id, row]));
	if (!rows.size) return report("没查到。", records, [], checks);
	if (rows.size !== catalog.rows.length) return report("这次没能完成查证。", records, [], checks);
	let received = false;
	const selected = new Set<Row>();
	for (const retry of [false, true]) {
		// 重答不回传被拒的输出，包括其中的引文、编号和任何受限片段。
		const question = retry
			? `上次的内容、篇幅或引文未通过核验。请缩短内容并按原问题重新作答，只用本目录确有的编号，逐一核实每一处「」和 quotes 的编号、顺序与原文。不能引用登记归纳、卡片、题干或未选择的选项。\n${catalog.question}`
			: catalog.question;
		if (!checks.catalog(question)) break;
		try {
			const raw = await input.pick(catalog.body, question);
			const value: unknown = JSON.parse(raw);
			// 两次核验都失败时只允许按目录取回原文，绝不回显被拒的答复和引文。
			const ids = pickedIds(value);
			if (!ids) continue;
			received = true;
			for (const id of ids) {
				const row = rows.get(id);
				if (row) selected.add(row);
			}
			if (!checks.reply(raw)) continue;
			const accepted = verify(value, rows, checks);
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
			if (checks.reply(short)) return report(short, records, material, checks);
		} catch {
			// 结构错误、原生过滤和临时失败均至多重答一次。
		}
	}
	if (!received) return report("这次没能完成查证。", records, [], checks);
	if (!selected.size) return { answer: "没查到。" };
	return report(
		"没能写出核对过的回答。",
		records,
		[...selected].map((row) => details(row, input, undefined, Math.floor(20000 / selected.size))),
		checks,
	);
}
