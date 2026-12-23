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
import { completeQuote, evidenceNote, maxAnswerLength, pastedNote } from "./lookup-quote";

const key = z.string().min(1).max(64);
const response = z.strictObject({
	answer: z.string().trim().min(1).max(maxAnswerLength),
	ids: z.array(key).max(6),
	quotes: z.array(z.strictObject({ id: key, text: z.string().min(1).max(maxAnswerLength) })).max(10),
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
function splitAnswer(answer: string, quotes: Answer["quotes"]) {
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
	return outside;
}

/** 只为同一快照中同一条原话上的完整登记粘贴纠号。异源同文和仅有文字没有出处都不能借证。 */
function registeredSources(row: Row, text: string, rows: ReadonlyMap<string, Row>, used: ReadonlySet<string>) {
	if (row.kind !== "words" || !row.target.composed || !row.target.origin || !row.target.text.includes(text)) return;
	const origin = row.target.origin;
	const candidates = new Map<string, Quote>();
	for (const entry of rows.values()) {
		if (entry.kind !== "decisions") continue;
		const quote = originals(entry).find(
			(q) => q.origin === origin && q.registeredPaste && q.text === text && completeQuote(q, text) === text,
		);
		if (quote) candidates.set(entry.id, quote);
	}
	const selected = [...candidates].filter(([id]) => used.has(id));
	// ids 已选中登记依据时，允许只纠正 quotes 中的原话号。两边均未选中则不能新增依据。
	if (selected.length || !used.has(row.id)) return selected;
	// 同一段原话可支撑不同决定，同一决定的连续修订只列最近的实际匹配版本。
	const latest = new Map<string, [string, Quote]>();
	for (const pair of candidates) {
		const [decision, version] = pair[0].split("@");
		if (!decision) continue;
		const prior = latest.get(decision);
		if (!prior || Number(prior[0].split("@")[1]) < Number(version)) latest.set(decision, pair);
	}
	return [...latest.values()];
}

/** 按引号逐处配对。只认本次交给模型的编号，查证用同一份完整原文，不用拼接字符串或题干。 */
function verify(value: unknown, rows: ReadonlyMap<string, Row>, checks: Checks, cardsRead: boolean) {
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
	const segments = splitAnswer(answer, quotes);
	if (!segments) return;
	if (
		!ids.length &&
		!(cardsRead && /^还没做(?:[。，,！!；;\s]|$)/u.test(answer)) &&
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
	const sentences = new Set<string>();
	const matched: { q: Answer["quotes"][number]; source: Quote; full: string; pasted: boolean }[] = [];
	const references = new Map<string, Set<string>>();
	const cited = new Map<string, Quote>();
	for (const q of quotes) {
		const row = rows.get(q.id);
		if (!row || !q.text.trim() || !checks.reply(q.text)) return;
		let id = q.id;
		let corrected: [string, Quote][] | undefined;
		let hit = originals(row)
			.map((source) => ({ source, full: completeQuote(source, q.text) }))
			.find((m) => m.full);
		if (hit && !used.has(q.id)) return;
		if (!hit) {
			corrected = registeredSources(row, q.text, rows, used);
			const first = corrected?.[0];
			if (!first) return;
			id = first[0];
			hit = { source: first[1], full: q.text };
		}
		if (!hit.full || !checks.reply(hit.full)) return;
		const pasted = !!hit.source.registeredPaste && hit.source.text === q.text;
		if (pasted ? rows.get(id)?.kind !== "decisions" || hit.full !== q.text : q.text.length > 500) return;
		const targets = references.get(q.id) ?? new Set<string>();
		for (const [ref, origin] of corrected ?? [[id, hit.source] as const]) {
			targets.add(ref);
			cited.set(ref, origin);
			const entry = rows.get(ref);
			const withdrawal = entry?.kind === "decisions" && entry.withdrawal === origin;
			citations.push(`${ref} · ${when(origin.at).slice(0, 10)}${withdrawal ? "（撤回依据）" : ""}`);
		}
		references.set(q.id, targets);
		matched.push({ q: { id, text: q.text }, source: hit.source, full: hit.full, pasted });
	}
	// 同一个原话号可能还用于独立键入句。保留仍有引文的编号，只替换引号外已失效的旧号。
	const actual = new Set(ids.flatMap((id) => [...(references.get(id) ?? [id])]));
	// 模型原始 ids 已限六项。不能因为同一原段有多条经核实的决定出处而丢掉回答。
	for (const [i, segment] of segments.entries()) {
		segments[i] = segment.replace(/(?<![a-zA-Z0-9])W\d+(?![a-zA-Z0-9])/gu, (id) => {
			const targets = references.get(id);
			return targets && !targets.has(id) ? [...targets].join("、") : id;
		});
	}
	const outside = segments.join(" ");
	for (const m of outside.matchAll(/D-[a-zA-Z0-9]{4}(?:@\d+)?|(?<![A-Za-z0-9])[CW]\d+(?![A-Za-z0-9])/gu)) {
		const id = m[0];
		if (
			!actual.has(id) &&
			!(id.startsWith("D-") && !id.includes("@") && [...actual].some((v) => v.startsWith(id + "@")))
		)
			return;
	}
	const checked: Answer = { answer: segments[0] ?? "", ids: [...actual], quotes: [] };
	// 连续并列的引文可直接合一。中间有解释时保留原位置和短引，不删除解释或跨来源搬动引文。
	const omit = new Set<number>(),
		keepParts = new Set<number>();
	for (const [first, hit] of matched.entries()) {
		if (hit.pasted || hit.source.excerpt || omit.has(first) || keepParts.has(first)) continue;
		const same = matched.flatMap((m, i) =>
			i > first && !m.pasted && !m.source.excerpt && m.full === hit.full && m.source.at === hit.source.at ? [i] : [],
		);
		if (!same.length) continue;
		const merge =
			[...hit.full].length <= 300 &&
			same.every(
				(i, k) => i === first + k + 1 && /^\s*(?:[、，,；;]|和|及|以及|还有)?\s*$/u.test(segments[i] ?? ""),
			);
		if (!merge) keepParts.add(first);
		for (const i of same) (merge ? omit : keepParts).add(i);
	}
	for (const [i, { q, source, full, pasted }] of matched.entries()) {
		if (!omit.has(i)) {
			const excerpted = source.excerpt || (full !== q.text && (keepParts.has(i) || [...full].length > 300));
			const text = excerpted ? q.text : full;
			if (excerpted && !source.excerpt) sentences.add(`完整原句 · ${q.id} · ${when(source.at)}\n「${full}」`);
			checked.quotes.push({ id: q.id, text });
			checked.answer += `「${text}」${pasted ? pastedNote : ""}${excerpted ? "（节选）" : ""}`;
		}
		if (!omit.has(i + 1)) {
			const tail = segments[i + 1] ?? "";
			checked.answer += tail.startsWith(pastedNote) ? tail.slice(pastedNote.length) : tail;
		}
	}
	if (
		checked.answer.length > maxAnswerLength ||
		checked.answer.includes("本次查询（") ||
		!splitAnswer(checked.answer, checked.quotes) ||
		!checks.reply(checked.answer)
	)
		return;
	return { data: checked, citations, sentences, cited };
}

function details(row: Row, input: LookupInput, data?: Answer, budget = 20000, evidence?: Quote) {
	const terms = (data?.quotes ?? []).filter((q) => q.id === row.id).map((q) => q.text.toLowerCase());
	if (row.kind === "cards") return `看板快照 · ${row.id}\n${describeCard(row.target, input.progress)}`;
	if (row.kind === "decisions") {
		const limit = data
			? Math.max(640, evidence?.registeredPaste ? evidence.text.length : 0, ...terms.map((t) => t.length))
			: Math.floor(budget / (row.withdrawal ? 3 : 2));
		const body = versionText(
			row.target,
			row.next,
			(s) => terms.filter((t) => s.toLowerCase().includes(t)).length,
			terms,
			limit,
			evidence,
		);
		const withdrawal = row.withdrawal;
		const note = withdrawal
			? `\n整条决定已撤回 · ${when(withdrawal.at)} ${withdrawal.excerpt ? "（节选）" : ""}「${excerpt(withdrawal.text, terms, limit).text}」${evidenceNote(withdrawal)}`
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

/** 是否匹配所问的具体表态由模型对照全文判读。程序只限定范围，不拿最早的关键词命中替它选日期。 */
function scopeEarliest(input: LookupInput, records: LookupRecords, data: Answer) {
	if (!/最早|头一回|第一次|首次/u.test(input.text)) return data.answer;
	let answer = data.answer;
	if (
		data.quotes.length &&
		!answer.startsWith("本机能查到的最早是") &&
		!/没(?:能)?(?:查|找)到|未(?:查|找)到|无法(?:核实|确定)|没有(?:查到|找到|证据)/u.test(answer)
	)
		answer = "本机能查到的最早是" + answer;
	const devices = records.uncollectedDevices;
	if (devices?.length && !(answer.includes("未收录") && devices.every((name) => answer.includes(name))))
		answer += `\n未收录设备包括${devices.join("、")}。`;
	return answer;
}

export async function answerLookup(input: LookupInput, records: LookupRecords, checks: Checks): Promise<LookupReport> {
	if (!input.pick) return report("这次没能完成查证。", records, [], checks);
	const catalog = prepareCatalog(input, records, checks);
	const rows = new Map(catalog.rows.map((row) => [row.id, row]));
	const noMatch =
		records.deviceHint && checks.reply(records.deviceHint) ? `没查到。${records.deviceHint}` : "没查到。";
	if (!rows.size) return report(noMatch, records, [], checks);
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
			const accepted = verify(value, rows, checks, records.cardsRead === true);
			if (!accepted) continue;
			const { data, citations, sentences } = accepted;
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
				return row ? [details(row, input, data, undefined, accepted.cited.get(id))] : [];
			});
			const sources = [...new Set([...citations, ...data.ids.filter((id) => !accepted.cited.has(id))])];
			const short = scopeEarliest(input, records, data) + (sources.length ? `\n出处 · ${sources.join(" ｜ ")}` : "");
			if (!checks.reply(short)) continue;
			const result = report(short, records, [...sentences, ...material], checks);
			// 过长、受限等原因导致完整原句放不下时，不展示缺少可核对原句的节选。
			if ([...sentences].every((s) => result.lookupMaterials?.includes(s))) return result;
		} catch {
			// 结构错误、原生过滤和临时失败均至多重答一次。
		}
	}
	if (!received) return report("这次没能完成查证。", records, [], checks);
	if (!selected.size) return { answer: noMatch };
	return report(
		"没能写出核对过的回答。",
		records,
		[...selected].map((row) => details(row, input, undefined, Math.floor(20000 / selected.size))),
		checks,
	);
}
