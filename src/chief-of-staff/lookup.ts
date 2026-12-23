export type LookupPick = { decisions: string[]; words: string[]; cards: string[]; phrases: string[] };
export type Pickable = { match?: { score: number; phrases: string[] } };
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
	pick?: (catalog: string, question: string) => Promise<LookupPick>;
	reference?: string;
	cockpit?: { status: string; checkedAt?: string } | null;
	task?: LookupTask;
	progress?: { received?: boolean; candidate: string; reports: string[] };
};

type Quote = { selected?: string[]; text: string; at: string | null; excerpt?: boolean };
type Version = Pickable & {
	strength?: string;
	reference: string;
	status: string;
	content?: string;
	shortened?: boolean;
	quotes: Quote[];
};
type Card = LookupTask &
	Pickable & {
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
	words: (Quote &
		Pickable & {
			question?: string;
			selected?: string[];
			options?: string[];
			composed?: boolean;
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

function versionText(v: Version, next: Version | undefined, score: (s: string) => number, terms: string[]) {
	const status = next ? `已被 ${next.reference} 取代` : v.status;
	const source = sourceFor(v, score);
	const focus = focusTerms(v, terms);
	const evidence = source ? `原话 ${cited(source, focus)}` : "原话无法核实或不能展示";
	const content = v.content && excerpt(v.content, focus);
	const record =
		content && v.content !== source?.text
			? `登记内容${v.shortened || content.excerpt ? "（节选）" : ""}「${content.text}」 · `
			: "";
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

type Brief = { answer: string; source?: string };
type Hit = { score: number; body: string; brief: Brief; fallback?: boolean };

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
		/做到哪|搞定|做得怎样|忙完|收尾|有结果|完工|进展|交付|完成|进度|回报|状态|派送|做完|做成|实现|落地|上线|部署|发版|哪一步|怎么样了|做到了|做好|做好了|做了没|能用了/u.test(
			text,
		);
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

function focusTerms(record: Pickable, terms: string[]) {
	return [...(record.match?.phrases ?? []).map((t) => t.toLowerCase()), ...terms];
}

function sourceFor(v: Version, score: (s: string) => number) {
	if (v.strength === "chosen_by_user" && v.content) {
		const selected = v.quotes.find((q) => q.selected?.includes(v.content ?? "") && q.text.includes(v.content ?? ""));
		if (selected) return selected;
	}
	const rank = (q: Quote) => (v.match?.phrases.some((t) => q.text.includes(t)) ? 20 : 0) + score(q.text);
	return [...v.quotes].sort((a, b) => rank(b) - rank(a))[0];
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

function citation(q: Quote, terms: string[], ref?: string) {
	return [ref, when(q.at).split(" ")[0], sentence(q.text, terms)].filter(Boolean).join(" · ");
}

function decisionBrief(
	d: LookupRecords["decisions"][number],
	current: Version,
	terms: string[],
	score: (s: string) => number,
): Brief {
	const focus = focusTerms(current, terms);
	const original = sourceFor(current, score);
	const source = original
		? citation(
				original,
				current.strength === "chosen_by_user" && current.content
					? [current.content.toLowerCase(), ...focus]
					: focus,
				current.reference,
			)
		: current.reference;
	if (d.withdrawal !== undefined) {
		return {
			answer: `这项决定已撤回。${current.content ? `撤回前的登记是${sentence(current.content, focus)}。` : "撤回前的原话不能展示。"}`,
			source: d.withdrawal ? citation(d.withdrawal, terms, `${d.id} 撤回`) : source,
		};
	}
	if (!current.content || !original) return { answer: "找到了登记编号。这版的原话无法核实或不能展示。", source };
	const text = sentence(current.content, focus);
	switch (current.strength) {
		case "batch_approval":
			return { answer: `这项只得到整批同意，登记内容是${text}。没有逐项确认的依据。`, source };
		case "agent_summary":
			return { answer: `${text}是 Agent 的归纳。没查到你单独确认这项的依据。`, source };
		case "passing_mention":
			return { answer: `登记为顺带提及的是${text}。这条记录不足以说明你已定下。`, source };
	}
	if (current.status !== "有效") return { answer: `登记内容是${text}，仍未核对。不能据此确认这是现行要求。`, source };
	const answer = current.strength === "chosen_by_user" ? `你亲自选的是${text}。` : `你定下的是${text}。`;
	return { answer: `${answer.replace(/。」。$/u, "。」")}这项决定目前有效。`, source };
}

function wordBrief(w: LookupRecords["words"][number], terms: string[], queryTerms: string[]): Brief {
	const source = citation(w, terms);
	const question = w.question ? `问题是${sentence(w.question, terms)}。` : "";
	// 先看提问中的明确选项。只在没有点名已选项时，再用原文定位词辨明未选的提案。
	const chosenNamed = w.selected?.some((label) =>
		queryTerms.some(
			(t) =>
				label.toLowerCase().includes(t) &&
				!w.options?.some((option) => !w.selected?.includes(option) && option.toLowerCase().includes(t)),
		),
	);
	const mentioned = chosenNamed ? queryTerms : terms;
	const proposed = w.options?.find(
		(option) =>
			!w.selected?.includes(option) &&
			mentioned.some(
				(t) => option.toLowerCase().includes(t) && !w.selected?.some((label) => label.toLowerCase().includes(t)),
			),
	);
	if (proposed)
		return {
			answer: `${question}${sentence(proposed, terms)}当时只是备选方案。记录里你没选这一项。${w.selected?.length ? "当时你选的是" + sentence(w.selected.join("、"), terms) + "。" : ""}`,
			source,
		};
	if (w.selected?.length)
		return {
			answer: `${question}当时你选的是${sentence(w.selected.join("、"), terms)}。这条回答只能证明当时的选择。`,
			source,
		};
	return {
		answer: `${w.composed ? "收录的消息含非键入内容，其中提到" : "当时的原话是"}${sentence(w.text, terms)}。仅凭这条记录，还不能确认现行决定。`,
		source,
	};
}

function cardBrief(card: Card, fallback: boolean): Brief {
	const scope = fallback ? "没有按名称匹配，当前试用卡" : "";
	const result = card.closure ? `结案结果是${card.closure}` : `${card.session ?? "主会话状态未知"}，交付结果未知`;
	return {
		answer: `${scope}《${card.title}》在${card.column}，${result}。`,
		source: `看板更新于 ${when(card.updated)}`,
	};
}

function renderLookup(input: LookupInput, records: LookupRecords) {
	const { text, progress } = input;
	const gaps = new Set(records.gaps);
	const {
		refs,
		terms,
		score,
		wantsSelected,
		asksProgress,
		status: requestedStatus,
		recentWords,
		recentDecisions,
		listByStatus,
		matchesStatus,
	} = lookupQuery(input);
	const selected = records.cards.find((c) => c.selected);
	const namesOther = records.cards.some(
		(c) => !c.selected && (text.includes(c.title) || text.includes(c.taskId) || score(c.title) >= 80),
	);
	const otherCard =
		namesOther ||
		records.cards.some(
			(c) => !c.selected && ((c.match?.score ?? 0) > (selected?.match?.score ?? 0) || score(c.title) > 0),
		);
	const generalProgress =
		asksProgress &&
		!input.priorQuestion &&
		!text.replace(
			/请问|想知道|那|所以|这个|这件事|现在|目前|已经|都|还|到底|后来|最后|如今|怎么样|到哪|啥情况|有结果|搞定|进行|做好|忙完|完工|能用|落地|上线|完成|收尾|进展|进度|如何|状态|怎样|做完|做成|做得|做到|哪一步|哪|做|实现|了|没|有|吗|呢|[，。？！,?!\s]/gu,
			"",
		);
	const selectedProgress =
		!!selected &&
		asksProgress &&
		!namesOther &&
		(wantsSelected ||
			generalProgress ||
			text.includes(selected.title) ||
			text.includes(selected.taskId) ||
			(!!selected.match && !otherCard));
	const asksByReference =
		!!input.reference &&
		refs.some(
			(ref) => ref === input.reference?.toLowerCase() || ref === input.reference?.split("@")[0]?.toLowerCase(),
		);
	// 只有泛问本卡依据时才使用绑定关系，不能用本卡决定替一个具体但缺证的主题作答。
	const asksBasis =
		wantsSelected &&
		!text.replace(
			/请问|这张卡|本卡|试用卡|当前卡|执行卡|正在跟进|刚派|当时|之前|原来|目前|现在|现行|最新|依据|按什么|要求|范围|决定|怎么定|什么|哪条|哪版|如何|核对|改过|变过|变化|哪些|有无|有没有|是什么|执行|办理|做|的|是|了|呢|吗|[，。？！,?!\s]/gu,
			"",
		);
	const implicit =
		!refs.length &&
		selected &&
		(selectedProgress || (!namesOther && asksBasis) || (wantsSelected && !otherCard && !input.pick))
			? input.reference?.split("@")[0]?.toLowerCase()
			: undefined;
	const sections: string[] = [];
	const show = (label: string, hits: Hit[], limit: number) => {
		const sorted = hits.filter((h) => h.score > 0).sort((a, b) => b.score - a.score);
		if (!sorted.length) return [];
		const rows = sorted.slice(0, limit);
		if (rows.length < sorted.length) gaps.add("仅列部分匹配，请缩小关键词范围");
		sections.push(`${label}\n${rows.map((h) => h.body).join("\n\n")}`);
		return rows;
	};
	const decisions: Hit[] = [];
	const found = new Set<string>();
	for (const decision of records.decisions) {
		const { versions, withdrawal, id } = decision;
		const current = versions.at(-1);
		if (!current) continue;
		const exactId = refs.includes(id.toLowerCase());
		const associated = id.toLowerCase() === implicit;
		if (exactId || associated) found.add(id.toLowerCase());
		const matches = versions
			.map((v, i) => {
				const exact = refs.includes(v.reference.toLowerCase());
				if (exact) found.add(v.reference.toLowerCase());
				return {
					i,
					score: exact
						? 100
						: Math.max(v.match?.score ?? 0, score([v.content, ...v.quotes.map((q) => q.text)].join("\n"))),
				};
			})
			.filter((m) => m.score > 0)
			.sort((a, b) => b.score - a.score);
		const weight = exactId
			? 90
			: Math.max(
					associated ? (selectedProgress ? 75 : 1) : 0,
					matches[0]?.score ?? 0,
					withdrawal ? score(withdrawal.text) : 0,
				);
		const matchedStatus = listByStatus && matchesStatus(withdrawal !== undefined, versions.length);
		if (!weight && !matchedStatus && (!recentDecisions || !current.quotes.length)) continue;
		const indices = [
			...new Set([
				...matches.map((m) => m.i),
				versions.length - 1,
				...(exactId || requestedStatus ? versions.map((_, i) => i).reverse() : []),
			]),
		];
		const shown = new Set([versions.length - 1, ...indices.slice(0, 3)]);
		if (indices.length > shown.size) gaps.add("决定历史仅显示部分版本，可按完整引用继续查");
		const rows = versions.flatMap((v, i) => (shown.has(i) ? [versionText(v, versions[i + 1], score, terms)] : []));
		if (withdrawal !== undefined)
			rows.push(`${id} 整条决定已撤回 · ${withdrawal ? cited(withdrawal, terms) : "撤回原话无法核实或不能展示"}`);
		const brief = decisionBrief(decision, current, terms, score);
		const matched = matches[0] && versions[matches[0].i];
		if (matched && matched !== current && withdrawal === undefined) {
			brief.answer = `${matched.reference} 已被取代。${brief.answer}`;
			const quote = sourceFor(matched, score);
			const then = quote ? citation(quote, focusTerms(matched, terms), matched.reference) : matched.reference;
			brief.source = [then, brief.source].filter(Boolean).join("\n出处 · ");
		}
		decisions.push({ score: weight || 1, body: rows.join("\n"), brief });
	}
	if (refs.some((r) => !found.has(r))) gaps.add("部分指定编号或版本在可读记录中没有找到");
	if (implicit && !found.has(implicit)) gaps.add("没有读到试用卡关联的决定，当前依据待核实。");
	const decisionHits = show(recentDecisions ? "最近登记的决定及其依据" : "决定及其依据", decisions, 3);
	const words = [...records.words]
		.sort((a, b) => (Date.parse(b.at ?? "") || 0) - (Date.parse(a.at ?? "") || 0))
		.flatMap((w) => {
			const weight = Math.max(
				w.match?.score ?? 0,
				recentWords ? 1 : score([w.text, w.question, ...(w.options ?? [])].join("\n")),
			);
			if (!weight) return [];
			const focus = focusTerms(w, terms);
			const question = w.question && excerpt(w.question, focus, 240);
			const option = w.options?.find(
				(o) => !w.selected?.includes(o) && focus.some((t) => o.toLowerCase().includes(t)),
			);
			return [
				{
					score: weight,
					brief: wordBrief(w, focus, terms),
					body: [
						question ? `当时的问题${question.excerpt ? "（节选）" : ""}「${question.text}」` : "",
						option ? `未选项${sentence(option, focus)}` : "",
						cited(w, focus) + (w.composed ? "（含非键入内容）" : ""),
					]
						.filter(Boolean)
						.join("\n"),
				},
			];
		});
	const wordHits = show(recentWords ? "最近收录的原话（仅供查证）" : "已收录的原话（仅供查证）", words, 4);
	const cards: Hit[] = records.cards.map((c) => ({
		score:
			text.includes(c.taskId) || text.includes(c.title)
				? 100
				: c.selected && (selectedProgress || wantsSelected || (asksByReference && asksProgress && !namesOther))
					? 90
					: Math.max(c.match?.score ?? 0, score(c.title)),
		body: describeCard(c, progress),
		brief: cardBrief(c, false),
	}));
	if (!cards.some((h) => h.score) && asksProgress && !refs.length && selected)
		cards.push({
			score: 1,
			fallback: true,
			body: `没有按名称匹配，以下为当前试用卡。\n${describeCard(selected, progress)}`,
			brief: cardBrief(selected, true),
		});
	const cardHits = show("看板快照", cards, 3);
	const coverage = `本次查询（${when(Date.now())}）\n范围 · ${records.scope}\n最近收录 · 会话 ${when(records.coverage ?? null)}，驾驶舱 ${when(records.cockpit ?? null)}。`;
	const briefs: Brief[] = [];
	const decision = decisionHits[0],
		word = wordHits[0],
		card = cardHits[0];
	if (decision && (!word || decision.score >= word.score)) {
		briefs.push(decision.brief);
		const second = decisionHits[1];
		const listing =
			recentDecisions || listByStatus || /列出|分别|对比|区别|哪些|几条|两项|各自/u.test(text) || refs.length > 1;
		if (!asksProgress && listing && second) {
			if (second.score >= 60 && !recentDecisions) briefs.push(second.brief);
			else briefs.push({ answer: "这里只列了一项，展开可核对其他匹配记录。" });
		}
	} else if (word) {
		briefs.push(word.brief);
		if (!asksProgress && recentWords && wordHits.length > 1)
			briefs.push({ answer: "这里只列了一条，展开可核对其他原话。" });
	}
	const actualCard = card?.fallback ? undefined : card;
	const historyOnly =
		!asksProgress &&
		!/哪(?:个|一)?列|在哪|位置/u.test(text) &&
		/以前|原话|当时|提过|提到|选过|说过|定过|定的|决定|约定|要求|取代|撤回|依据|确认过/u.test(text);
	if (actualCard && !historyOnly && (asksProgress || wantsSelected || !briefs.length)) briefs.push(actualCard.brief);
	if (!briefs.length) {
		// 全库限制并不意味着本题证据一定被过滤。首屏区分读取缺口与一般限制。
		const missing = [...gaps]
			.filter((g) => !/长原话|已按来源分组复核/u.test(g))
			.map((g) => g.replace(/[。.]$/u, ""))
			.join("、");
		const range =
			records.coverage || records.cockpit
				? `最近收录到会话 ${when(records.coverage ?? null)}，驾驶舱 ${when(records.cockpit ?? null)}。`
				: "最近收录时间未知。";
		briefs.push({
			answer: `在可查记录中未找到匹配内容。${records.scope.replace(/。记录可能尚未更新。$/u, "").replace(/。$/u, "")}。${range}${missing ? missing + "。" : ""}`,
		});
	}
	if (asksProgress) {
		briefs.push({ answer: `${actualCard ? "" : "没有匹配的卡片快照，进展未知。"}没有核查实际部署。` });
	} else if (card && briefs[0] === card.brief && briefs.length === 1) briefs.push({ answer: "这是最近的看板快照。" });
	const citedSources = briefs.flatMap((b) => (b.source ? [`出处 · ${b.source}`] : []));
	const summary = [briefs.map((b) => b.answer.replace(/。」。$/u, "。」")).join(""), ...citedSources]
		.join("\n")
		.replaceAll("\n\n本次查询（", "\n\n 本次查询（");
	return [summary, coverage, ...sections, ...gaps].join("\n\n");
}
