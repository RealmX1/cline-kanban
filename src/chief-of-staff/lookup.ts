export type LookupProject = { instanceId: string; workspaceId: string };
export type LookupTask = LookupProject & { taskId: string; taskCreatedAt: number };

/** 查询来源、项目、卡和回执由宿主固定，检索词没有指定执行目标的能力。 */
export type LookupInput = {
	instanceId: string;
	inputId: string;
	text: string;
	terms: string[];
	reference?: string;
	cockpit?: { status: string; checkedAt?: string } | null;
	task?: LookupTask;
	progress?: { received?: boolean; candidate: string; reports: string[] };
};

type Quote = { text: string; at: string | null; excerpt?: boolean };
type Version = {
	reference: string;
	status: string;
	content?: string;
	shortened?: boolean;
	quotes: Quote[];
};
type Card = LookupTask & {
	title: string;
	selected: boolean;
	column: string;
	updated: number;
	session?: string;
	closure?: string;
};
export type LookupRecords = {
	instanceId: string;
	scope: string;
	words: (Quote & { question?: string; composed?: boolean })[];
	decisions: { id: string; versions: Version[]; withdrawal?: Quote | null }[];
	cards: Card[];
	gaps: Set<string>;
	coverage?: string;
	cockpit?: string;
};

export type LookupSource = (input: LookupInput) => Promise<LookupRecords>;

/** 仅路由到明确注册的所属端。缺少归属、来源不可用或返回了其他项目的卡时，不借用别处的记录。 */
export async function querySource(sources: ReadonlyMap<string, LookupSource>, input: LookupInput) {
	const { instanceId, task } = input;
	if (!instanceId?.trim() || (task && task.instanceId !== instanceId))
		return "无法确认所选项目和卡片的所属实例，本次未查询。";
	const read = sources.get(instanceId);
	if (!read) return "尚未接入所选实例的记录，本次未查询。";
	const records = await read(input);
	if (!records.scope?.trim()) return "查询来源未说明覆盖范围，未展示结果。";
	if (
		records.instanceId !== instanceId ||
		records.cards.filter((c) => c.selected).length > 1 ||
		records.cards.some(
			(c) =>
				!task ||
				c.instanceId !== task.instanceId ||
				c.workspaceId !== task.workspaceId ||
				c.selected !== (c.taskId === task.taskId) ||
				(c.taskId === task.taskId && c.taskCreatedAt !== task.taskCreatedAt),
		)
	)
		return "返回的记录与所选实例、项目或卡片不符，未展示。";
	return renderLookup(input, records);
}

function when(value: number | string | null) {
	const date = new Date(value ?? Number.NaN);
	return Number.isFinite(date.getTime()) ? date.toISOString().replace(/\.\d+Z$/u, "Z") : "时间未知";
}

function cited(q: Quote) {
	return `${when(q.at)} ${q.excerpt ? "（原文节选）" : ""}「${q.text}」`;
}

function versionText(v: Version, next: Version | undefined, score: (s: string) => number) {
	const status = next ? `已被 ${next.reference} 取代` : v.status;
	const source = [...v.quotes].sort((a, b) => score(b.text) - score(a.text))[0];
	const evidence = source ? `原话 ${cited(source)}` : "原话无法核实或不能展示";
	const record =
		v.content && v.content !== source?.text ? `登记内容${v.shortened ? "（节选）" : ""}「${v.content}」 · ` : "";
	return `${v.reference}（${status}）${record}${evidence}`;
}

function describeCard(card: Card, progress: LookupInput["progress"]) {
	const state = [
		`${card.selected ? "试用卡" : "同项目卡"}《${card.title}》 · ${card.column} · 创建于 ${when(card.taskCreatedAt)}，更新于 ${when(card.updated)}`,
		`进展 · ${card.session ?? "主会话未知"}`,
	];
	if (card.selected && progress) {
		const notice = progress.reports.find(
			(r) =>
				r === "首条消息与确认的要求不符，已暂停向执行卡发消息。请核对原会话。" ||
				r === "还没有核实执行卡收到完整要求，暂不向执行卡发消息。",
		);
		state.push(notice ?? (progress.received ? "执行卡已收到首轮要求" : "首轮接收情况未知"));
		const reports = progress.reports.filter((r) =>
			/^(?:执行卡已收到原要求|执行卡已收到跟进消息|执行卡已登记进展|执行卡一轮工作已结束，交付结果另行核实|执行卡出现监控事项|执行卡的监控事项已关闭)，(?:全局 Agent 已收到|全局 Agent 接收情况未知|等待交给全局 Agent)$/u.test(
				r,
			),
		);
		state.push(...reports.slice(-3));
		state.push(
			`最近一次核验 · ${!notice && progress.received && progress.candidate === "已核验，可交付" ? progress.candidate : "交付候选未知"}`,
		);
	}
	state.push(`交付结果 · ${card.closure ?? "未知，未查到与本卡对应的结案记录"}`);
	return state.join("\n");
}

type Hit = { score: number; body: string };

// 模型可能把查询类别或状态当成关键词。按字段查这类条件，不能要求它也出现在原话里。
// 本人明确加引号的词仍须逐字检索。
function categoryOnly(term: string) {
	return !term.replace(
		/历史版本|最近|以前|之前|过去|当时|历史|哪些|什么|哪几|决定|规则|要求|约定|定过|定了|定下|原话|说过|说了|提过|问过|讲过|撤回|取代|替代|旧版|记录|版本|已|被|的|了|\s/gu,
		"",
	);
}

/** 明确的编号和逐字引号由程序识别。多词交集排在前面，再按单个词补查。 */
export function lookupQuery(input: LookupInput) {
	const { text } = input;
	const quotes = [...text.matchAll(/[「“"《]([^」”"》\n]{1,160})[」”"》]/gu)].map((m) => m[1] ?? "");
	const keywords = input.terms.filter((t) => !categoryOnly(t));
	const terms = [
		...new Set([...quotes, ...keywords].map((t) => t.trim().toLowerCase()).filter((t) => t && t.length <= 160)),
	].slice(0, 8);
	const refs = [...text.matchAll(/D-[a-z0-9]{4}(?![a-z0-9])(?:@\d+)?/giu)].map((m) => m[0].toLowerCase());
	const wantsSelected = /这张|这份|本卡|试用卡|当前卡|正在跟进|执行卡|那张|这件|手上|刚派/u.test(text);
	if (!terms.length && !refs.length && !wantsSelected) {
		const literal = /(?:说过|提过|定过|决定过|关于)([^，。！？?\n]{2,80})/u
			.exec(text)?.[1]
			?.replace(/(?:吗|呢)$/u, "")
			.trim();
		if (literal && !categoryOnly(literal) && !/谁|什么|哪些|哪几|几条|怎么|多少|取代|撤回/u.test(literal))
			terms.push(literal.toLowerCase());
	}
	const overview = !refs.length && !terms.length && !wantsSelected;
	const status = /撤回|取代|替代|旧版|历史版本/u.test(text);
	const score = (value: string) => {
		const haystack = value.toLowerCase();
		return terms.filter((t) => haystack.includes(t)).length;
	};
	return {
		refs,
		terms,
		score,
		wantsSelected,
		status,
		recentDecisions: overview && !status && /定过|定了|决定|规则|要求|约定|定下/u.test(text),
		recentWords: overview && !status && /原话|说过|说了|提过|讲过|问过/u.test(text),
		listByStatus: overview && status,
		matchesStatus: (withdrawn: boolean, versions: number) =>
			(/撤回/u.test(text) && withdrawn) || (/取代|替代|旧版|历史版本/u.test(text) && versions > 1),
	};
}

/** 只对已通过全文安全检查的材料节选，保留连续原文和时间，不将节选当成完整决定。 */
export function excerpt(text: string, terms: string[], limit = 640) {
	if (text.length <= limit) return { text, excerpt: false };
	const lower = text.toLowerCase();
	const term = terms.find((t) => lower.includes(t));
	let start = Math.max(0, Math.min(text.length - limit, term ? lower.indexOf(term) - Math.floor(limit / 3) : 0));
	if (start && (text.codePointAt(start - 1) ?? 0) > 0xffff) start--;
	let end = start + limit;
	if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end--;
	return { text: text.slice(start, end), excerpt: true };
}

function renderLookup(input: LookupInput, records: LookupRecords) {
	const { text, progress } = input;
	const gaps = new Set(records.gaps);
	const {
		refs,
		score,
		wantsSelected,
		status: requestedStatus,
		recentWords,
		recentDecisions,
		listByStatus,
		matchesStatus,
	} = lookupQuery(input);
	// 本卡引用由宿主确定，缺少本卡证据时不能误报用户写错编号。
	const implicit =
		!refs.length && wantsSelected && records.cards.some((c) => c.selected)
			? input.reference?.split("@")[0]?.toLowerCase()
			: undefined;
	const sections: string[] = [];
	const show = (label: string, hits: Hit[], limit: number) => {
		const sorted = hits.filter((h) => h.score > 0).sort((a, b) => b.score - a.score);
		if (!sorted.length) return;
		const rows = sorted.slice(0, limit);
		if (rows.length < sorted.length) gaps.add("仅列部分匹配，请缩小关键词范围");
		sections.push(`${label}\n${rows.map((h) => h.body).join("\n\n")}`);
	};
	const decisions: Hit[] = [];
	const found = new Set<string>();
	for (const decision of records.decisions) {
		const { versions, withdrawal, id } = decision;
		const current = versions.at(-1);
		if (!current) continue;
		const exactId = refs.includes(id.toLowerCase()) || id.toLowerCase() === implicit;
		if (exactId) found.add(id.toLowerCase());
		const matches = versions
			.map((v, i) => {
				const exact = refs.includes(v.reference.toLowerCase());
				if (exact) found.add(v.reference.toLowerCase());
				return { i, score: exact ? 100 : score([v.content, ...v.quotes.map((q) => q.text)].join("\n")) };
			})
			.filter((m) => m.score > 0)
			.sort((a, b) => b.score - a.score);
		const weight = exactId ? 90 : Math.max(matches[0]?.score ?? 0, withdrawal ? score(withdrawal.text) : 0);
		const matchedStatus = listByStatus && matchesStatus(withdrawal !== undefined, versions.length);
		if (!weight && !matchedStatus && (!recentDecisions || !current.quotes.length)) continue;
		const indices = [
			...new Set([
				...matches.map((m) => m.i),
				versions.length - 1,
				...(exactId || requestedStatus ? versions.map((_, i) => i).reverse() : []),
			]),
		];
		const selected = new Set([versions.length - 1, ...indices.slice(0, 3)]);
		if (indices.length > selected.size) gaps.add("决定历史仅显示部分版本，可按完整引用继续查");
		const rows = versions.flatMap((v, i) => (selected.has(i) ? [versionText(v, versions[i + 1], score)] : []));
		if (withdrawal !== undefined)
			rows.push(`${id} 整条决定已撤回 · ${withdrawal ? cited(withdrawal) : "撤回原话无法核实或不能展示"}`);
		decisions.push({ score: weight || 1, body: rows.join("\n") });
	}
	if (refs.some((r) => !found.has(r))) gaps.add("部分指定编号或版本在可读记录中没有找到");
	if (implicit && !found.has(implicit)) gaps.add("没有读到试用卡关联的决定，当前依据待核实。");
	show(recentDecisions ? "最近登记的决定及其依据" : "决定及其依据", decisions, 3);
	const words = records.words.map((w) => ({
		score: recentWords ? 1 : score(`${w.text}\n${w.question ?? ""}`),
		body: [w.question ? `当时的问题「${w.question}」` : "", cited(w) + (w.composed ? "（含非键入内容）" : "")]
			.filter(Boolean)
			.join("\n"),
	}));
	show(recentWords ? "最近收录的原话（仅供查证）" : "已收录的原话（仅供查证）", words, 4);
	const cards = records.cards.map((c) => ({
		score:
			text.includes(c.taskId) || text.includes(c.title) ? 100 : c.selected && wantsSelected ? 90 : score(c.title),
		body: describeCard(c, progress),
	}));
	if (
		!cards.some((h) => h.score) &&
		/进展|交付|完成|进度|回报|状态|派送|做完|哪一步|怎么样了/u.test(text) &&
		!refs.length
	) {
		const selected = records.cards.find((c) => c.selected);
		if (selected)
			cards.push({ score: 1, body: `没有按名称匹配，以下为当前试用卡。\n${describeCard(selected, progress)}` });
	}
	show("看板快照", cards, 3);
	const coverage = `本次查询（${when(Date.now())}）\n范围 · ${records.scope}\n最近收录 · 会话 ${when(records.coverage ?? null)}，驾驶舱 ${when(records.cockpit ?? null)}。`;
	if (!sections.length) sections.push("在可查记录中未找到匹配内容。可以换一个关键词或提供原句、决定编号再查。");
	return [coverage, ...sections, ...gaps].join("\n\n");
}
