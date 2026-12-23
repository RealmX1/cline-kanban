import { answerLookup } from "./lookup-answer";
import { evidenceNote } from "./lookup-quote";
export type Checks = {
	catalog: (s: string) => boolean;
	reply: (s: string) => boolean;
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
	/** 仅在本次读取中标识同一条原话。无编号或文字，不序列化到模型或浏览器。 */
	origin?: symbol;
	/** 仅由登记引文的原始位置核验产生。composed 本身不代表获得引用资格。 */
	registeredPaste?: boolean;
	/** 只为查证验证连续粘贴原文，不用于决定等级或任何写入。 */
	readPaste?: (part: string) => string | undefined;
	resolve?: (part: string) => string | undefined;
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
	release?:
		| "已上线"
		| "进了公开主干没上线"
		| "没进主干"
		| "代码还没提交，没进主干"
		| "这张卡没有代码提交"
		| "这张卡的改动没采用"
		| "看不出";
	title: string;
	selected: boolean;
	column: string;
	updated: number;
	session?: string;
	closure?: string;
	closureReason?: string;
	successor?: LookupTask;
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
	cardsRead?: boolean;
	gaps: Set<string>;
	omitted?: { words: number; decisions: number; cards: number };
	coverage?: string;
	deviceHint?: string;
	uncollectedDevices?: string[];
	cockpit?: string;
};

export type LookupSource = (input: LookupInput) => Promise<LookupRecords>;

export type LookupReport = { answer: string; lookupMaterials?: string[] };

export function noteFiltered(records: LookupRecords, kind: "words" | "decisions" | "cards") {
	records.omitted ??= { words: 0, decisions: 0, cards: 0 };
	records.omitted[kind]++;
}

export function gapLines(records: LookupRecords) {
	const gaps = [...records.gaps];
	const skipped = records.omitted;
	if (skipped)
		gaps.push(
			`内容受限、过长或无法核实，未展示原话 ${skipped.words} 条、决定版本 ${skipped.decisions} 条、卡片 ${skipped.cards} 张。`,
		);
	return gaps;
}

export function displayReport(report: LookupReport) {
	return [report.answer, ...(report.lookupMaterials ?? [])].join("\n\n");
}

/** 仅路由到明确注册的所属端。缺少归属、来源不可用或返回了其他项目的卡时，不借用别处的记录。 */
export async function queryReport(
	sources: ReadonlyMap<string, LookupSource>,
	input: LookupInput,
	checks: Checks,
): Promise<LookupReport> {
	const { instanceId, task } = input;
	if (!instanceId?.trim() || (task && task.instanceId !== instanceId))
		return { answer: "无法确认所选项目和卡片的所属实例，本次未查询。" };
	const read = sources.get(instanceId);
	if (!read) return { answer: "尚未接入所选实例的记录，本次未查询。" };
	const records = await read({ ...input, pick: undefined });
	if (!records.scope?.trim()) return { answer: "查询来源未说明覆盖范围，未展示结果。" };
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
		return { answer: "返回的记录与所选实例、项目或卡片不符，未展示。" };
	return answerLookup(input, records, checks);
}

export async function querySource(sources: ReadonlyMap<string, LookupSource>, input: LookupInput, checks: Checks) {
	return displayReport(await queryReport(sources, input, checks));
}

export function when(value: number | string | null) {
	const date = new Date(value ?? Number.NaN);
	if (!Number.isFinite(date.getTime())) return "时间未知";
	const two = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function cited(q: Quote, terms: string[], limit: number) {
	const part = excerpt(q.text, terms, limit);
	return `${when(q.at)} ${q.excerpt ? "（节选）" : part.excerpt ? "（原文节选）" : ""}「${part.text}」${evidenceNote(q)}`;
}

export function versionText(
	v: Version,
	next: Version | undefined,
	score: (s: string) => number,
	terms: string[],
	limit: number,
	preferred?: Quote,
) {
	const status = next ? `已被 ${next.reference} 取代` : v.status;
	const source = preferred && v.quotes.includes(preferred) ? preferred : sourceFor(v, score);
	const evidence = source ? `原话 ${cited(source, terms, limit)}` : "原话无法核实或不能展示";
	const content = v.content && excerpt(v.content, terms, limit);
	const record =
		content && v.content !== source?.text
			? `登记内容${v.shortened || content.excerpt ? "（节选）" : ""}「${content.text}」 · `
			: "";
	return `${v.reference}（${status}）${record}${evidence}`;
}

export function successorText(card: Card) {
	const next = card.successor;
	return next ? `项目 ${next.workspaceId} 的卡 ${next.taskId}（创建于 ${when(next.taskCreatedAt)}）` : undefined;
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
	if (card.closureReason) state.push(`结案理由 · ${card.closureReason}`);
	if (card.successor) state.push(`转交给 · ${successorText(card)}`);
	return state.join("\n");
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

export function coverage(records: LookupRecords) {
	return `本次查询（${when(Date.now())}）\n范围 · ${records.scope}\n最近收录 · 会话 ${when(records.coverage ?? null)}，驾驶舱 ${when(records.cockpit ?? null)}。`;
}
