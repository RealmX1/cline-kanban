import { type Checks, excerpt, type LookupInput, type LookupRecords, type Quote, when } from "./lookup";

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

// 原话最多取约 360 字，首、中、尾各 96 字，另在四分之一和四分之三处各取 36 字。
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
	return parts;
}

function wordRows(records: LookupRecords, terms: string[]): Row[] {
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
		const fields = [when(w.at).slice(0, 10), w.task?.taskId ?? "无卡号"];
		const id = `W${i + 1}`;
		const rows: string[] = [];
		const add = (role: string, parts: string[]) => rows.push(JSON.stringify(["原话", id, ...fields, role, ...parts]));
		if (w.question) add("当时的问题", samples(w.question, 55));
		for (const option of w.options ?? []) if (!w.selected?.includes(option)) add("未选项", samples(option, 35));
		const parts = samples(w.text, 96);
		if (parts.length > 1) records.gaps.add("长原话按五处取样，字面关键词另查全文。");
		if (
			parts.length > 1 &&
			terms.some((t) => w.text.toLowerCase().includes(t) && !parts.some((p) => p.toLowerCase().includes(t)))
		) {
			const hit = terms.find(
				(t) => w.text.toLowerCase().includes(t) && !parts.some((p) => p.toLowerCase().includes(t)),
			);
			if (hit) parts.push(excerpt(w.text, [hit], 148).text);
		}
		if (w.selected?.length && w.composed) {
			add("本人所选", w.selected);
			add("含非键入附言，仅可引用所选项", parts);
		} else add(w.selected?.length ? "本人所选及附言" : w.composed ? "含非键入片段" : "原文", parts);
		// 同一原话的题干、备选项、作答和附言作为一个整体复查，分页和分组不得拆散。
		return {
			kind: "words",
			id,
			target: w,
			line: rows.join("\n"),
		};
	});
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
				...v.quotes.map((q) => [
					q.composed ? "含非键入片段" : q.selected?.length ? "本人选择" : "原话证据",
					when(q.at),
					...samples(q.text, 132),
				]),
				...(withdrawal
					? [
							[
								withdrawal.composed ? "撤回材料含非键入片段" : "撤回原话",
								when(withdrawal.at),
								...samples(withdrawal.text, 132),
							],
						]
					: []),
			]);
			yield { kind: "decisions", id: v.reference, line, target: v, next: d.versions[i + 1], withdrawal };
		}
	}
}

const maxPage = 120000;
function pack(records: LookupRecords, entries: Row[]) {
	const result: Row[][] = [];
	let page: Row[] = [];
	let size = 0;
	for (const entry of entries) {
		const length = entry.line.length + 1;
		if (length > maxPage) {
			records.gaps.add("目录中有条目过长，未按意思查找。");
			continue;
		}
		if (size + length > maxPage) {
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

function pages(records: LookupRecords, terms: string[]) {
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
				},
			]),
		};
	});
	// 原话从最早一条起独立分页，追加记录只改变末页。决定和同项目卡尽早查，合页时保留原话前缀。
	const result = pack(records, [...decisionRows(records), ...cardRows]);
	const words = pack(records, wordRows(records, terms));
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

/** 跨条组合触发拦截时，按独立来源拆分。只合并复核仍安全的组，模型调用数有界。 */
async function safeGroups(
	page: Row[],
	records: LookupRecords,
	allowed: (catalog: string) => boolean,
	fragment: (line: string) => boolean,
) {
	if (allowed(catalog(page))) return [page];
	records.gaps.add("目录与问题组合时触发了内容限制，已按来源分组复核。");
	const groups: Row[][] = [];
	let checked = 0;
	const partition = async (rows: Row[]): Promise<void> => {
		if (++checked % 8 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
		if (!rows.length) return;
		if (allowed(catalog(rows))) {
			for (const group of groups) {
				// 不把每个孤立小段反复拼到大组上重扫。按大小相近的块合并。
				if (group.length > rows.length * 4 && groups.length < 4) continue;
				if (allowed(catalog([...group, ...rows]))) {
					group.push(...rows);
					return;
				}
			}
			if (groups.length < 4) groups.push(rows);
			else records.gaps.add("部分目录条目无法安全合并，未按意思查找。");
			return;
		}
		if (rows.length === 1) {
			records.gaps.add("部分来源与问题合在一起无法安全转交，未按意思查找。");
			return;
		}
		const mid = Math.floor(rows.length / 2);
		await partition(rows.slice(0, mid));
		await partition(rows.slice(mid));
	};
	// 片段检测仅用于优先把容易冲突的材料分开，单个常用词不会导致一条记录被剔除。
	await partition(page.filter((r) => !fragment(r.line)));
	await partition(page.filter((r) => fragment(r.line)));
	return groups;
}

/** 页面只用于本机筛查。一次模型请求只发送合并后仍然安全的目录。 */
export async function catalogGroups(input: LookupInput, records: LookupRecords, checks: Checks) {
	const groups: Row[][] = [];
	const question = input.priorQuestion
		? JSON.stringify({ 上次提问仅用于理解指代: input.priorQuestion, 本次问题: input.text })
		: input.text;
	const { catalog: safe } = checks;
	if (!safe(question)) {
		records.gaps.add("问题与上文无法安全转交，未按意思查找。");
		return groups;
	}
	const allowed = (body: string) =>
		safe(body) && safe(body + question) && safe(`目录\n${body}\n问题\n${JSON.stringify(question)}`);
	for (const page of pages(
		records,
		input.terms.map((t) => t.toLowerCase()),
	)) {
		groups.push(...(await safeGroups(page, records, allowed, checks.fragment)));
	}
	return groups;
}

export async function prepareCatalog(input: LookupInput, records: LookupRecords, checks: Checks) {
	const makeQuestion = (rows: Row[]) =>
		JSON.stringify({
			本机日期: when(Date.now()).slice(0, 10),
			范围: records.scope,
			缺口: [...records.gaps],
			试用卡依据:
				rows.some((r) => r.kind === "cards" && r.target.selected) && rows.some((r) => r.id === input.reference)
					? input.reference
					: undefined,
			上次提问仅用于理解指代: input.priorQuestion,
			本次问题: input.text,
		});
	const groups = await catalogGroups(input, records, checks);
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
	// 仅在容量或组合过滤迫使取舍时按显式线索优先。保持正常单页的目录前缀稳定。
	const rows: Row[] = [];
	const max = 240000;
	if (groups.reduce((n, g) => n + catalog(g).length + 1, 0) > max) {
		const priority = (group: Row[]) => (group.some((row) => row.kind !== "words") ? 1 : 0);
		groups.sort((a, b) => priority(b) - priority(a) || score(b) - score(a));
	}
	let size = 0;
	for (const group of groups) {
		const chunk = catalog(group);
		const together = [...rows, ...group];
		const next = catalog(together);
		const q = makeQuestion(together);
		if (
			chunk.length + size > max ||
			!checks.catalog(next) ||
			!checks.catalog(next + q) ||
			!checks.catalog(`目录\n${next}\n问题\n${JSON.stringify(q)}`)
		) {
			records.gaps.add("部分目录受篇幅或组合限制未提供，不能排除更早的记录。");
			continue;
		}
		size += chunk.length + 1;
		rows.push(...group);
	}
	const question = makeQuestion(rows);
	return { rows, body: catalog(rows), question };
}
