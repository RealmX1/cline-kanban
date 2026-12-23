import { type LookupInput, type LookupRecords, lookupQuery, type Pickable, when } from "./lookup";

type Row = {
	kind: "decisions" | "words" | "cards";
	id: string;
	target: Pickable;
	parts: string[];
	line: string;
};

const labels = { decisions: "决定", words: "原话", cards: "卡片" };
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

function row(kind: Row["kind"], id: string, target: Pickable, fields: string[], parts: string[]): Row {
	return { kind, id, target, parts, line: JSON.stringify([labels[kind], id, ...fields, ...parts]) };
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
		const fields = [when(w.at).slice(0, 10), w.task?.taskId ?? "无卡号"];
		const id = `W${i + 1}`;
		const rows: Row[] = [];
		if (w.question) rows.push(row("words", id, w, [...fields, "当时的问题"], samples(w.question, 55)));
		for (const option of w.options ?? [])
			if (!w.selected?.includes(option)) rows.push(row("words", id, w, [...fields, "未选项"], samples(option, 35)));
		const parts = samples(w.text, 96);
		if (parts.length > 1) records.gaps.add("长原话按五处取样，字面关键词另查全文。");
		rows.push(
			row(
				"words",
				id,
				w,
				[...fields, w.selected?.length ? "本人所选及附言" : w.composed ? "含非键入片段" : "原文"],
				parts,
			),
		);
		// 同一原话的题干、备选项、作答和附言作为一个整体复查，分页和分组不得拆散。
		return {
			kind: "words",
			id,
			target: w,
			parts: rows.flatMap((r) => r.parts),
			line: rows.map((r) => r.line).join("\n"),
		};
	});
}

function* decisionRows(records: LookupRecords) {
	for (const d of [...records.decisions].sort((a, b) => a.id.localeCompare(b.id))) {
		const current = d.versions.at(-1);
		for (const v of d.versions) {
			if (!v.content || !v.quotes.length) continue;
			const status = v === current ? v.status : "已被取代";
			const fields = [
				d.withdrawal !== undefined ? (v === current ? "已撤回" : "已被取代，整条已撤回") : status,
				strengthLabels[v.strength ?? ""] ?? "分量未知",
			];
			yield row("decisions", v.reference, v, fields, [v.content]);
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

function pages(records: LookupRecords) {
	const cards = [...records.cards].sort(
		(a, b) => Number(b.selected) - Number(a.selected) || a.taskId.localeCompare(b.taskId),
	);
	const cardRows = cards.map((c, i) =>
		row("cards", `C${i + 1}`, c, [c.selected ? "试用卡" : "同项目卡", c.taskId], [c.title]),
	);
	// 原话从最早一条起独立分页，追加记录只改变末页。决定和同项目卡尽早查，合页时保留原话前缀。
	const result = pack(records, [...decisionRows(records), ...cardRows]);
	const words = pack(records, wordRows(records));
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

/** 只准选本次、这一组内的同类记录。模型给的短句仅定位原文，不作答复正文。 */
export async function pickLookup(
	input: LookupInput,
	records: LookupRecords,
	safe: (text: string) => boolean,
	containsQuotaStatusFragment: (text: string) => boolean,
) {
	if (!input.pick) return;
	const { refs, asksProgress } = lookupQuery(input);
	const onlyReferences =
		!asksProgress &&
		!input.priorQuestion &&
		!input.text.replace(/D-[a-z0-9]{4}(?:@\d+)?|查询|查|和|与|[\s、，,。?？]/giu, "");
	if (
		onlyReferences &&
		refs.length &&
		refs.every((ref) =>
			records.decisions.some(
				(d) => d.id.toLowerCase() === ref || d.versions.some((v) => v.reference.toLowerCase() === ref),
			),
		)
	)
		return;
	const question = input.priorQuestion
		? JSON.stringify({ 上次提问仅用于理解指代: input.priorQuestion, 本次问题: input.text })
		: input.text;
	if (!safe(question)) {
		records.gaps.add("问题与上文无法安全转交，未按意思查找。");
		return;
	}
	const allowed = (body: string) =>
		safe(body) && safe(body + question) && safe(`目录\n${body}\n问题\n${JSON.stringify(question)}`);
	for (const page of pages(records)) {
		for (const checked of await safeGroups(page, records, allowed, containsQuotaStatusFragment)) {
			try {
				const picked = await input.pick(catalog(checked), question);
				for (const { kind, id, target, parts } of checked) {
					const rank = picked[kind].indexOf(id);
					if (rank < 0) continue;
					const match = target.match ?? { score: 0, phrases: [] };
					match.score = Math.max(match.score, 70 - Math.min(rank, 20));
					for (const phrase of picked.phrases) {
						if (phrase.trim() && parts.some((part) => part.includes(phrase)) && !match.phrases.includes(phrase))
							match.phrases.push(phrase);
					}
					target.match = match;
				}
			} catch {
				records.gaps.add("按意思查找未完成，已补查编号和字面关键词。");
				return;
			}
		}
	}
}
