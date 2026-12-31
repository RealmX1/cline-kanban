import {
	type Checks,
	excerpt,
	gapLines,
	type LookupInput,
	type LookupRecords,
	noteFiltered,
	type Quote,
	successorText,
	when,
} from "./lookup";
import { pathMarker } from "./lookup-path";
import { pastedNote, pasteFitsAnswer } from "./lookup-quote";

export type Row = { id: string; line: string } & (
	| { kind: "words"; target: LookupRecords["words"][number] }
	| {
			kind: "decisions";
			target: LookupRecords["decisions"][number]["versions"][number];
			next?: LookupRecords["decisions"][number]["versions"][number];
			withdrawal?: Quote | null;
	  }
	| { kind: "cards"; target: LookupRecords["cards"][number] }
);
const strengthLabels: Record<string, string> = {
	chosen_by_user: "本人选择",
	stated_on_its_own: "单独说过",
	batch_approval: "整批放行",
	agent_summary: "Agent 归纳",
	passing_mention: "顺带提及",
};

// 仅当整份目录超限时，才把选中的长记录改为不连续节选。
function samples(text: string, width: number) {
	const extra = Math.ceil((width * 3) / 8);
	if (text.length <= width * 3 + extra * 2) return [text];
	const parts: string[] = [];
	for (const [i, size] of [width, extra, width, extra, width].entries()) {
		let start = Math.min(text.length - size, Math.max(0, Math.floor((text.length * i) / 4 - size / 2)));
		let end = start + size;
		if (start && (text.codePointAt(start - 1) ?? 0) > 0xffff) start--;
		if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end++;
		parts.push(text.slice(start, end));
	}
	// 长原话中的工作树卡号可能在取样空隙内。单独提供卡号，不拼接成原话。
	for (const marker of new Set(text.match(pathMarker))) {
		if (marker.includes(" · 卡 ") && !parts.some((p) => p.includes(marker))) parts.push(marker);
	}
	return parts;
}

type Word = LookupRecords["words"][number];

function wordLine(w: Word, id: string, terms?: string[]) {
	const fields = [when(w.at).slice(0, 10), w.task?.taskId ?? "无卡号"];
	const add = (role: string, text: string, width: number) => {
		if (!terms) {
			fields.push(role, text);
			return;
		}
		const parts = samples(text, width);
		const hit =
			parts.length > 1 &&
			terms.find((t) => text.toLowerCase().includes(t) && !parts.some((p) => p.toLowerCase().includes(t)));
		if (hit) parts.push(excerpt(text, [hit], 148).text);
		fields.push(parts.length > 1 ? role + "（节选）" : role, ...parts);
	};
	if (w.question) add("当时的问题", w.question, 55);
	for (const option of w.options ?? []) if (!w.selected?.includes(option)) add("未选项", option, 35);
	if (w.selected?.length && w.composed) {
		for (const option of w.selected) add("本人所选", option, 35);
		add("含非键入附言，所选项与粘贴材料分开核对", w.text, 96);
	} else
		add(w.selected?.length ? "本人所选及附言" : w.composed ? "含粘贴片段，只能逐字引用为材料" : "原文", w.text, 96);
	return JSON.stringify(["原话", id, ...fields]);
}

function wordRows(records: LookupRecords): Row[] {
	// 浏览器和转录按发生时间归并。新消息到来时，先前的 W 编号不因来源顺序变化而整体移动。
	const sorted = records.words
		.map((w) => {
			const time = Date.parse(w.at ?? "");
			return { w, time: Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER };
		})
		.sort(
			(a, b) =>
				a.time - b.time ||
				a.w.text.localeCompare(b.w.text) ||
				(a.w.question ?? "").localeCompare(b.w.question ?? ""),
		);
	return sorted.map(({ w }, i) => {
		const id = `W${i + 1}`;
		return { kind: "words", id, target: w, line: wordLine(w, id) };
	});
}

function decisionEvidence(q: Quote, withdrawal = false) {
	const inline = q.registeredPaste && pasteFitsAnswer(q.text, q.excerpt);
	const label = q.registeredPaste
		? inline
			? (withdrawal ? "撤回登记引文" : "登记引文") + pastedNote
			: "登记粘贴引文过长，只能逐字引用片段为材料"
		: q.composed
			? withdrawal
				? "撤回材料含非键入片段"
				: "含非键入片段"
			: withdrawal
				? "撤回原话"
				: q.selected?.length
					? "本人选择"
					: "原话证据";
	return [label + (q.excerpt ? "（节选）" : ""), when(q.at), q.text];
}

function* decisionRows(records: LookupRecords): Generator<Row> {
	for (const d of [...records.decisions].sort((a, b) => a.id.localeCompare(b.id))) {
		const current = d.versions.at(-1);
		for (const [i, v] of d.versions.entries()) {
			const withdrawal = v === current ? d.withdrawal : undefined;
			if ((!v.content || !v.quotes.length) && !withdrawal) continue;
			const status = v === current ? v.status : "已被取代";
			const fields = [
				d.withdrawal !== undefined ? (v === current ? "已撤回" : "已被取代，整条已撤回") : status,
				strengthLabels[v.strength ?? ""] ?? "分量未知",
			];
			const line = JSON.stringify([
				"决定",
				v.reference,
				...fields,
				"登记于" + when(v.at ?? null),
				"登记内容",
				v.content ?? "原登记受限",
				...v.quotes.map((q) => decisionEvidence(q)),
				...(withdrawal ? [decisionEvidence(withdrawal, true)] : []),
			]);
			yield { kind: "decisions", id: v.reference, line, target: v, next: d.versions[i + 1], withdrawal };
		}
	}
}

const maxPage = 120000;
function pack(records: LookupRecords, entries: Row[], check: Checks["catalog"]) {
	const result: Row[][] = [];
	let page: Row[] = [];
	let size = 0;
	for (const entry of entries) {
		if (!check(entry.line)) {
			noteFiltered(records, entry.kind);
			continue;
		}
		const length = entry.line.length + 1;
		if (page.length && size + length > maxPage) {
			result.push(page);
			size = 0;
			page = [];
		}
		page.push(entry);
		size += length;
	}
	if (page.length) result.push(page);
	return result;
}

export function catalogPages(records: LookupRecords, check: Checks["catalog"]) {
	const cards = [...records.cards].sort(
		(a, b) => Number(b.selected) - Number(a.selected) || a.taskId.localeCompare(b.taskId),
	);
	const cardRows = cards.map((c, i): Row => {
		const id = `C${i + 1}`;
		return {
			kind: "cards",
			id,
			target: c,
			line: JSON.stringify([
				"卡片",
				id,
				c.selected ? "试用卡" : "同项目卡",
				c.taskId,
				c.title,
				{
					列: c.column,
					更新: when(c.updated),
					本机上线情况: c.release ?? "看不出",
					简介: c.description,
					最近进展: c.progress,
					等待本人: c.waiting,
					主会话: c.session,
					结案: c.closure,
					结案理由: c.closureReason,
					承接任务: successorText(c),
				},
			]),
		};
	});
	// 原话从最早一条起独立分页，追加记录只改变末页。决定和同项目卡尽早查，合页时保留原话前缀。
	const result = pack(records, [...decisionRows(records), ...cardRows], check);
	const words = pack(records, wordRows(records), check);
	const latest = words.pop();
	const last = result.at(-1);
	if (latest) {
		if (last && catalog([...latest, ...last]).length <= maxPage) last.unshift(...latest);
		else result.push(latest);
	}
	// 最新页之后先查最早页，随后交替从两端取页，避免时间不足时旧记录总排在最后。
	let oldest = 0;
	while (oldest < words.length) {
		const early = words[oldest++];
		if (early) result.push(early);
		if (oldest < words.length) {
			const late = words.pop();
			if (late) result.push(late);
		}
	}
	return result;
}

function catalog(rows: Row[]) {
	return rows.map((r) => r.line).join("\n");
}

/** 一行就是一个来源。题干、选项、附言和作答共享一个编号，原文内的换行由 JSON 转义。 */
export function checkedCatalogIds(body: string, question: string, check: Checks["catalog"]) {
	if (!check(question)) return;
	const seen = new Set<string>();
	for (const line of body.split("\n")) {
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			return;
		}
		if (!Array.isArray(record) || !["原话", "卡片", "决定"].includes(record[0]) || JSON.stringify(record) !== line)
			return;
		const id: unknown = record[1];
		if (
			typeof id !== "string" ||
			!/^(?:[CW][1-9]\d*|D-[a-z0-9]{4}@[1-9]\d*)$/u.test(id) ||
			id.length > 64 ||
			seen.has(id) ||
			!check(line)
		)
			return;
		seen.add(id);
	}
	return seen;
}

const maxCatalog = 240000;

function compactWords(rows: Row[], input: LookupInput, check: Checks["catalog"]) {
	const clipped = new Set<Row>();
	// 包括 JSON 转义和行间换行。12 万字符的分组只影响顺序，不能成为删减的依据。
	let size = rows.reduce((n, r) => n + r.line.length + 1, -1);
	if (size <= maxCatalog) return clipped;
	const terms = [
		...new Set(
			[
				...input.terms,
				...Array.from(
					input.text.matchAll(/(?=([\p{Script=Han}]{2}))|([a-z\d_-]{2,})/giu),
					(m) => m[1] ?? m[2] ?? "",
				),
			]
				.map((t) => t.trim().toLowerCase())
				.filter(Boolean),
		),
	];
	const candidates = rows.flatMap((row) => {
		if (row.kind !== "words") return [];
		const w = row.target;
		const fields = [w.text, w.question ?? "", ...(w.options ?? []), ...(w.selected ?? [])].map((t) =>
			t.toLowerCase(),
		);
		const related = terms.some((term) => fields.some((text) => text.includes(term)));
		return [{ row, related }];
	});
	candidates.sort((a, b) => Number(a.related) - Number(b.related) || b.row.line.length - a.row.line.length);
	for (const { row } of candidates) {
		if (size <= maxCatalog) break;
		const line = wordLine(row.target, row.id, terms);
		if (line.length >= row.line.length || !check(line)) continue;
		size -= row.line.length - line.length;
		row.line = line;
		clipped.add(row);
	}
	return clipped;
}

export function prepareCatalog(input: LookupInput, records: LookupRecords, checks: Checks) {
	const makeQuestion = (rows: Row[]) =>
		JSON.stringify({
			本机日期: when(Date.now()).slice(0, 10),
			范围: records.scope,
			已读取所选项目卡片: records.cardsRead === true,
			缺口: gapLines(records),
			试用卡依据:
				rows.some((r) => r.kind === "cards" && r.target.selected) && rows.some((r) => r.id === input.reference)
					? input.reference
					: undefined,
			上次提问仅用于理解指代: input.priorQuestion,
			本次问题: input.text,
		});
	const groups = catalogPages(records, checks.catalog);
	const clipped = compactWords(groups.flat(), input, checks.catalog);
	const score = (rows: Row[]) => {
		let weight = 0;
		for (const row of rows) {
			if (
				row.kind === "decisions" &&
				input.text.toLowerCase().includes(row.id.split("@")[0]?.toLowerCase() ?? row.id)
			)
				weight += 100;
			const line = row.line.toLowerCase();
			if (input.terms.some((t) => line.includes(t.toLowerCase()))) weight++;
		}
		return weight;
	};
	// 仅在目录超过容量时按显式线索优先。保持正常单页的目录前缀稳定。
	const rows: Row[] = [];
	if (groups.reduce((n, g) => n + catalog(g).length + 1, -1) > maxCatalog) {
		const priority = (group: Row[]) => (group.some((row) => row.kind !== "words") ? 1 : 0);
		groups.sort((a, b) => priority(b) - priority(a) || score(b) - score(a));
	}
	let size = 0;
	for (const group of groups) {
		for (const row of group) {
			const length = row.line.length + (rows.length ? 1 : 0);
			if (size + length > maxCatalog) {
				noteFiltered(records, row.kind);
				records.gaps.add("部分目录受篇幅限制未提供，不能排除更早的记录。");
				continue;
			}
			size += length;
			rows.push(row);
		}
	}
	const count = rows.filter((row) => clipped.has(row)).length;
	if (count) records.gaps.add(`受目录篇幅限制，${count} 条原话仅提供节选。`);
	const question = makeQuestion(rows);
	return { rows, body: catalog(rows), question };
}
