import type { Quote } from "./lookup";
import type { Row } from "./lookup-catalog";
import { pathMarker } from "./lookup-path";
import { completeQuote, registrationCore } from "./lookup-quote";

type Citation = { id: string; text: string };
type Sources = [string, Quote][];
export type Match = {
	q: Citation;
	source: Quote;
	full: string;
	kind: "typed" | "registered" | "material";
	references: Sources;
	// 本轮全部引文合起来可能放不下。只能退到实际存在的原文，不能留下模型补的标点。
	short?: string;
};

function originals(row: Row): Quote[] {
	if (row.kind === "words") return [row.target];
	if (row.kind === "decisions") return row.withdrawal ? [...row.target.quotes, row.withdrawal] : row.target.quotes;
	return [];
}

/** 仅在当前目录和同一次输入中找登记段。比较时可以略去题序和边缘标点，展示时只用真正登记的原文。 */
function registeredSources(row: Row, text: string, rows: ReadonlyMap<string, Row>, used: ReadonlySet<string>) {
	const core = registrationCore(text);
	if (!/[\p{L}\p{N}]/u.test(core) || row.kind === "cards") return;
	const word = row.kind === "words" ? row.target : undefined;
	if (word && (!word.origin || !word.text.includes(core))) return;
	const candidates: Sources = [];
	for (const entry of word ? rows.values() : [row]) {
		if (entry.kind !== "decisions") continue;
		for (const q of originals(entry)) {
			if (!q.registeredPaste || (word && word.origin !== q.origin) || !registrationCore(q.text).includes(core))
				continue;
			if (completeQuote(q, q.text) !== q.text) continue;
			candidates.push([entry.id, q]);
		}
	}
	const selected = candidates.filter(([id]) => used.has(id));
	if (!selected.length && !used.has(row.id)) return;
	const pool = selected.length ? selected : candidates;
	const exact = pool.filter(([, q]) => q.text === text);
	const equal = pool.filter(([, q]) => registrationCore(q.text) === core);
	const matches = exact.length ? exact : equal.length ? equal : pool;
	// 多个不同登记段都含这几个字时不猜其中一段。
	if (new Set(matches.map(([, q]) => q.text)).size !== 1) return;
	if (selected.length) return matches;
	const latest = new Map<string, [string, Quote]>();
	for (const pair of matches) {
		const [decision, version] = pair[0].split("@");
		if (!decision) continue;
		const prior = latest.get(decision);
		if (!prior || Number(prior[0].split("@")[1]) < Number(version)) latest.set(decision, pair);
	}
	return [...latest.values()];
}

function material(source: Quote, part: string) {
	if (source.text.includes(part) && /[\p{L}\p{N}]/u.test(part)) return source.readPaste?.(part);
	return;
}

export function matchCitation(
	q: Citation,
	row: Row,
	rows: ReadonlyMap<string, Row>,
	used: ReadonlySet<string>,
): Match | undefined {
	if (q.text.match(pathMarker)) return;
	const sources = originals(row);
	const direct = used.has(q.id)
		? sources.map((source) => ({ source, full: completeQuote(source, q.text) })).find((m) => m.full)
		: undefined;
	// 混合输入里的完整键入句仍按本人键入核实。不能因旁边有粘贴而误标整条。
	const typed =
		direct?.full && !(direct.source.registeredPaste && direct.source.text === q.text)
			? {
					q,
					source: direct.source,
					full: direct.full,
					kind: "typed" as const,
					references: [[q.id, direct.source] as [string, Quote]],
				}
			: undefined;
	if (typed) return typed;
	const references = registeredSources(row, q.text, rows, used);
	const first = references?.[0];
	if (first && references) {
		const [id, source] = first;
		const short = material(source, q.text) ?? material(source, registrationCore(q.text));
		return {
			q: { id, text: q.text },
			source,
			full: source.text,
			kind: "registered",
			references,
			short,
		};
	}
	if (!used.has(q.id)) return;
	for (const source of sources) {
		const full = material(source, q.text);
		if (full) return { q, source, full, kind: "material", references: [[q.id, source]] };
	}
	return;
}

export function mismatchReason(row: Row | undefined, q: Citation, used: ReadonlySet<string>) {
	if (!row) return "编号不在本次目录中";
	if (!used.has(q.id)) return "引文编号没有列入 ids，或所列决定不对应这条原话";
	if (row.kind === "cards") return "卡片只能证明状态，不是本人原话";
	const sources = originals(row);
	if (sources.some((s) => s.text.includes(q.text)))
		return "原文位置、来源或完整句意无法核实，不能跨路径、拼接程序片段或使用已替换的旧稿";
	const core = registrationCore(q.text);
	if (core && core !== q.text && sources.some((s) => s.text.includes(core)))
		return "首尾多了标点、题号或空白，按原文逐字引用";
	return "与该编号的原文对不上，请核对文字和出处编号";
}
