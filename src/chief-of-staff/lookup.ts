import { answerLookup } from "./lookup-answer";
export type Checks = {
	catalog: (s: string) => boolean;
	reply: (s: string) => boolean;
	fragment: (s: string) => boolean;
};
export type LookupProject = { instanceId: string; workspaceId: string };
export type LookupTask = LookupProject & { taskId: string; taskCreatedAt: number };

/** 查询来源、项目、卡和回执由宿主固定，检索词没有指定执行目标的能力。 */
export type LookupInput = {
	instanceId: string;
	inputId: string;
	text: string;
	terms: string[];
	asksProgress?: boolean;
	priorQuestion?: string;
	queryInputIds?: string[];
	pick?: (catalog: string, question: string) => Promise<string>;
	reference?: string;
	cockpit?: { status: string; checkedAt?: string } | null;
	task?: LookupTask;
	progress?: { received?: boolean; candidate: string; reports: string[] };
};

export type Quote = {
	verify?: (part: string) => boolean;
	composed?: boolean;
	selected?: string[];
	text: string;
	at: string | null;
	excerpt?: boolean;
};
export type Version = {
	at?: string;
	strength?: string;
	reference: string;
	status: string;
	content?: string;
	shortened?: boolean;
	quotes: Quote[];
};
export type Card = LookupTask & {
	description?: string;
	progress?: string;
	waiting?: string;
	release?: "已上线" | "进了公开主干没上线" | "没进主干" | "看不出";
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
	words: (Quote & {
		question?: string;
		selected?: string[];
		options?: string[];
		task?: LookupProject & { taskId: string; taskCreatedAt: number | null };
	})[];
	decisions: { id: string; versions: Version[]; withdrawal?: Quote | null }[];
	cards: Card[];
	gaps: Set<string>;
	coverage?: string;
	cockpit?: string;
};

export type LookupSource = (input: LookupInput) => Promise<LookupRecords>;

/** 仅路由到明确注册的所属端。缺少归属、来源不可用或返回了其他项目的卡时，不借用别处的记录。 */
export async function querySource(sources: ReadonlyMap<string, LookupSource>, input: LookupInput, checks?: Checks) {
	const { instanceId, task } = input;
	if (!instanceId?.trim() || (task && task.instanceId !== instanceId))
		return "无法确认所选项目和卡片的所属实例，本次未查询。";
	const read = sources.get(instanceId);
	if (!read) return "尚未接入所选实例的记录，本次未查询。";
	const records = await read({ ...input, pick: undefined });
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
	if (input.pick && checks) {
		const answer = await answerLookup(input, records, checks);
		if (answer) return answer;
	}
	return renderLookup(input, records);
}

export function when(value: number | string | null) {
	const date = new Date(value ?? Number.NaN);
	if (!Number.isFinite(date.getTime())) return "时间未知";
	const two = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function cited(q: Quote, terms: string[] = []) {
	const part = excerpt(q.text, terms);
	return `${when(q.at)} ${q.excerpt || part.excerpt ? "（原文节选）" : ""}「${part.text}」`;
}

export function versionText(v: Version, next: Version | undefined, score: (s: string) => number, terms: string[]) {
	const status = next ? `已被 ${next.reference} 取代` : v.status;
	const source = sourceFor(v, score);
	const focus = terms;
	const evidence = source ? `原话 ${cited(source, focus)}` : "原话无法核实或不能展示";
	const content = v.content && excerpt(v.content, focus);
	const record =
		content && v.content !== source?.text
			? `登记内容${v.shortened || content.excerpt ? "（节选）" : ""}「${content.text}」 · `
			: "";
	return `${v.reference}（${status}）${record}${evidence}`;
}

export function describeCard(card: Card, progress: LookupInput["progress"]) {
	const state = [
		`${card.selected ? "试用卡" : "同项目卡"}《${card.title}》 · ${card.column} · 创建于 ${when(card.taskCreatedAt)}，更新于 ${when(card.updated)}`,
		`进展 · ${card.session ?? "主会话未知"}`,
	];
	if (card.description) state.push("简介 · " + card.description);
	if (card.progress) state.push("最近进展 · " + card.progress);
	if (card.waiting) state.push("正在等你 · " + card.waiting);
	state.push("本机上线情况 · " + (card.release ?? "看不出"));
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
	const wantsSelected = /这张卡|本卡|试用卡|当前卡|正在跟进|执行卡|手上这|刚派/u.test(text);
	if (!terms.length && !refs.length && !wantsSelected) {
		const literal = /(?:说过|提过|定过|决定过|关于)([^，。！？?\n]{2,80})/u
			.exec(text)?.[1]
			?.replace(/(?:吗|呢)$/u, "")
			.trim();
		if (literal && !categoryOnly(literal) && !/谁|什么|哪些|哪几|几条|怎么|多少|取代|撤回/u.test(literal))
			terms.push(literal.toLowerCase());
	}
	// 只有明确要求浏览列表时才按时间回顾，具体问题没有命中不能退回最近几条。
	const overview =
		!refs.length &&
		!terms.length &&
		!wantsSelected &&
		categoryOnly(
			text.replace(
				/请|帮|看看|列出|查查|显示|我|你|有|是|都|还|跟|和|几年|最近几条|几条|吗|呢|[，。！？、,.!?]/gu,
				"",
			),
		);
	const asksProgress =
		input.asksProgress ||
		/进展|交付|进度|状态|做完|完成|做成|做好|做到哪|搞定|上线|部署|能用|完工|做得怎样|做了没|回报|派送/u.test(text);
	const status = /撤回|取代|替代|旧版|历史版本/u.test(text);
	const score = (value: string) => {
		const haystack = value.toLowerCase();
		const exact = quotes.some((t) => t && haystack.includes(t.toLowerCase()));
		return (exact ? 80 : 0) + terms.filter((t) => haystack.includes(t)).length;
	};
	return {
		refs,
		terms,
		score,
		wantsSelected,
		asksProgress,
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

function sourceFor(v: Version, score: (s: string) => number) {
	if (v.strength === "chosen_by_user" && v.content) {
		const selected = v.quotes.find((q) => q.selected?.includes(v.content ?? "") && q.text.includes(v.content ?? ""));
		if (selected) return selected;
	}
	return [...v.quotes].sort((a, b) => score(b.text) - score(a.text))[0];
}

// 优先取包含定位词的整句，避免把半句话（尤其是否定句）解释成决定。
function sentence(text: string, terms: string[]) {
	const lower = text.toLowerCase();
	const term = terms.find((t) => lower.includes(t));
	const offset = term ? lower.indexOf(term) : 0;
	let start = offset;
	while (start > 0 && !/[。！？!?；;\n]/u.test(text[start - 1] ?? "")) start--;
	let end = offset;
	while (end < text.length && !/[。！？!?；;\n]/u.test(text[end] ?? "")) end++;
	const part = excerpt(text.slice(start, end + 1).trim() || text, terms, 110);
	return part.excerpt ? `节选「${part.text}」` : `「${part.text}」`;
}

export function coverage(records: LookupRecords) {
	return `本次查询（${when(Date.now())}）\n范围 · ${records.scope}\n最近收录 · 会话 ${when(records.coverage ?? null)}，驾驶舱 ${when(records.cockpit ?? null)}。`;
}

/** 无模型、两次查证均不合格或目录不可用时，才使用程序的字面检索。不得拼入被拒的模型内容。 */
function renderLookup(input: LookupInput, records: LookupRecords) {
	const {
		refs,
		terms,
		score,
		wantsSelected,
		recentWords,
		recentDecisions,
		asksProgress,
		listByStatus,
		matchesStatus,
	} = lookupQuery(input);
	const gaps = new Set(records.gaps);
	const sections: string[] = [];
	const chosen = records.cards.find((c) => c.selected);
	const aboutThis = wantsSelected && !/说过|提过|以前|原话/u.test(input.text);
	const attached =
		chosen && (aboutThis || (asksProgress && !terms.length)) ? input.reference?.split("@")[0] : undefined;
	const hits = records.decisions
		.flatMap((d) => {
			const current = d.versions.at(-1);
			if (!current) return [];
			const direct =
				refs.includes(d.id.toLowerCase()) || d.versions.some((v) => refs.includes(v.reference.toLowerCase()));
			const rank = direct
				? 100
				: Math.max(
						...d.versions.map((v) => score([v.content, ...v.quotes.map((q) => q.text)].join("\n"))),
						score(d.withdrawal?.text ?? ""),
					);
			const byStatus = listByStatus && matchesStatus(d.withdrawal !== undefined, d.versions.length);
			if (!rank && !byStatus && !recentDecisions && d.id !== attached) return [];
			const list = d.versions.filter((v) => v === current || direct || byStatus || score(v.content ?? "") > 0);
			const shown = list.length <= 4 ? list : [list[0], ...list.slice(-3)].filter((v) => v !== undefined);
			const lines = shown.map((v) => versionText(v, d.versions[d.versions.indexOf(v) + 1], score, terms));
			if (d.withdrawal !== undefined)
				lines.push(
					`${d.id} 整条决定已撤回 · ${d.withdrawal ? cited(d.withdrawal, terms) : "撤回原话无法核实或不能展示"}`,
				);
			return [{ rank, body: lines.join("\n"), d, current }];
		})
		.sort((a, b) => b.rank - a.rank);
	if (
		refs.some(
			(id) =>
				!records.decisions.some(
					(d) => d.id.toLowerCase() === id || d.versions.some((v) => v.reference.toLowerCase() === id),
				),
		)
	)
		gaps.add("部分指定编号或版本在可读记录中没有找到");
	const words = records.words
		.map((w) => ({ w, rank: score([w.text, w.question, ...(w.options ?? [])].join("\n")) }))
		.filter(({ rank }) => rank || recentWords)
		.sort((a, b) => b.rank - a.rank || (Date.parse(b.w.at ?? "") || 0) - (Date.parse(a.w.at ?? "") || 0));
	const cards = records.cards
		.map((c) => ({ c, rank: input.text.includes(c.taskId) || input.text.includes(c.title) ? 100 : score(c.title) }))
		.filter(({ c, rank }) => rank || (c.selected && (wantsSelected || asksProgress)))
		.sort((a, b) => b.rank - a.rank);
	const show = (label: string, lines: string[], max: number) => {
		if (!lines.length) return;
		sections.push(label + "\n" + lines.slice(0, max).join("\n\n"));
		if (lines.length > max) gaps.add("仅列部分匹配，请缩小关键词范围");
	};
	show(
		recentDecisions ? "最近登记的决定及其依据" : "决定及其依据",
		hits.map((h) => h.body),
		3,
	);
	show(
		recentWords ? "最近收录的原话（仅供查证）" : "已收录的原话（仅供查证）",
		words.map(({ w }) =>
			[
				w.question ? `当时的问题「${excerpt(w.question, terms, 240).text}」` : "",
				cited(w, terms) + (w.composed ? "（含非键入内容）" : ""),
			]
				.filter(Boolean)
				.join("\n"),
		),
		4,
	);
	show(
		"看板快照",
		cards.map(({ c }) => describeCard(c, input.progress)),
		3,
	);
	const first = hits[0],
		word = words[0],
		card = cards[0];
	const brief: string[] = [];
	if (
		first &&
		(first.rank || recentDecisions || listByStatus || wantsSelected || !terms.length) &&
		(!word || first.rank >= word.rank)
	) {
		const v = first.current,
			q = sourceFor(v, score);
		const label =
			first.d.withdrawal !== undefined
				? q?.composed
					? "已撤回 · 含非键入内容的引文"
					: "已撤回"
				: q?.composed
					? "含非键入内容的引文"
					: ((
							{
								batch_approval: "整批同意",
								agent_summary: "Agent 的归纳",
								passing_mention: "顺带提及",
								chosen_by_user: "你亲自选的是",
							} as Record<string, string>
						)[v.strength ?? ""] ?? "原话");
		brief.push(
			q
				? `${v.reference} · ${label} · 出处 ${when(q.at).slice(0, 10)} ${sentence(q.text, terms)}`
				: "登记的原话无法核实或不能展示。",
		);
	} else if (word) {
		const { w } = word;
		const other = w.options?.find((o) => !w.selected?.includes(o) && score(o) && !w.selected?.some((s) => score(s)));
		if (w.question) brief.push(sentence(w.question, terms));
		if (other) brief.push(`${sentence(other, terms)}是备选方案，你没选这一项。`);
		brief.push(
			`${when(w.at).slice(0, 10)} ${w.selected?.length ? "当时你选的是" : w.composed ? "含非键入内容，待核实" : ""}${sentence(w.text, terms)}`,
		);
	}
	if ((recentDecisions && hits.length > 1) || (recentWords && words.length > 1)) brief.push("展开可看其他记录。");
	if (card && (card.rank || (!terms.length && (asksProgress || aboutThis))))
		brief.push(
			`《${card.c.title}》在${card.c.column}，${card.c.closure ?? "交付结果未知"}。${card.c.release ?? "看不出"}。`,
		);
	if (!brief.length) brief.push(`在可查记录中未找到匹配内容。${records.scope}${[...gaps].join("")}`);
	return [`已退回程序查证。${brief.join("")}`, coverage(records), ...sections, ...gaps].join("\n\n");
}
