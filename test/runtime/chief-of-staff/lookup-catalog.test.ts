import { expect, it, vi } from "vitest";
import { safeLookupCatalog, safeLookupReply } from "../../../src/chief-of-staff/board-port";
import type { LookupInput, LookupRecords } from "../../../src/chief-of-staff/lookup";
import { catalogPages, checkedCatalogIds, prepareCatalog } from "../../../src/chief-of-staff/lookup-catalog";

async function inspectGroups(input: LookupInput, data: LookupRecords, catalog: (s: string) => boolean) {
	const groups = catalogPages(data, catalog);
	for (const rows of groups)
		await input.pick?.(
			rows.map((r) => r.line).join("\n"),
			input.priorQuestion
				? JSON.stringify({ 上次提问仅用于理解指代: input.priorQuestion, 本次问题: input.text })
				: input.text,
		);
}
function records(): LookupRecords {
	return { instanceId: "local", scope: "合成记录", words: [], decisions: [], cards: [], gaps: new Set() };
}
function ask(pick: LookupInput["pick"], text = "当时怎么约定的？"): LookupInput {
	return { instanceId: "local", inputId: "question", text, terms: [], pick };
}
function version(reference: string, content: string) {
	return { reference, content, status: "有效", quotes: [{ text: content, at: "2025-04-01T00:00:00Z" }] };
}
const capture = () => vi.fn(async (_catalog: string, _question: string) => "");

it("旧版和已撤回版都有各自的编号、状态和引文", async () => {
	const data = records();
	data.decisions.push(
		{ id: "D-abcd", versions: [version("D-abcd@1", "内页用彩色。"), version("D-abcd@2", "内页用灰阶。")] },
		{
			id: "D-xyzw",
			versions: [version("D-xyzw@1", "图例加阴影。"), version("D-xyzw@2", "图例加边框。")],
			withdrawal: null,
		},
	);
	const pick = capture();
	await inspectGroups(ask(pick), data, safeLookupReply);
	const catalog = pick.mock.calls[0]?.[0] ?? "";
	expect(catalog).toContain('"D-abcd@1","已被取代"');
	expect(catalog).toContain('"D-abcd@2","有效"');
	expect(catalog).toContain('"D-xyzw@1","已被取代，整条已撤回"');
	expect(catalog).toContain('"D-xyzw@2","已撤回"');
	expect(catalog).toContain("原话证据");
	expect(catalog).toContain("内页用彩色。");
	expect(pick).toHaveBeenCalledOnce();
});

it("来源顺序和登记顺序改变、新原话插入文件开头，已有的原话编号和目录前缀仍然稳定", async () => {
	const data = records();
	data.words.push(
		{ text: "第二次校样", at: "2025-04-02T00:00:00Z" },
		{ text: "第一次校样", at: "2025-04-01T00:00:00Z" },
	);
	data.decisions.push(
		{ id: "D-zzzz", versions: [version("D-zzzz@1", "细边。")] },
		{ id: "D-abcd", versions: [version("D-abcd@1", "直角。")] },
	);
	const pick = capture();
	await inspectGroups(ask(pick), data, safeLookupReply);
	data.decisions.reverse();
	data.words.reverse();
	await inspectGroups(ask(pick), data, safeLookupReply);
	const first = pick.mock.calls[0]?.[0] ?? "";
	expect(first).toBe(pick.mock.calls[1]?.[0]);
	expect(first.split("\n")[0]).toMatch(/"W1".+第一次校样/u);
	data.words.unshift({ text: "第三次校样", at: "2025-04-03T00:00:00Z" });
	data.decisions[0]?.versions.push(version("D-abcd@2", "圆角。"));
	await inspectGroups(ask(pick), data, safeLookupReply);
	const updated = pick.mock.calls[2]?.[0] ?? "";
	expect(updated.split("\n").slice(0, 2)).toEqual(first.split("\n").slice(0, 2));
	expect(updated.split("\n")[2]).toMatch(/"W3".+第三次校样/u);
});

it("原话按真实发生时间编号，兼容时区偏移和有无毫秒混排", async () => {
	const data = records();
	data.words.push(
		{ text: "第四次校样", at: "2025-03-31T21:00:00-07:00" },
		{ text: "第二次校样", at: "2025-04-01T00:00:00Z" },
		{ text: "第三次校样", at: "2025-04-01T00:00:00.120Z" },
		{ text: "第一次校样", at: "2025-04-01T07:30:00+08:00" },
	);
	const pick = capture();
	await inspectGroups(ask(pick), data, safeLookupReply);
	const lines = pick.mock.calls[0]?.[0].split("\n");
	expect(lines?.[0]).toMatch(/"W1".+第一次校样/u);
	expect(lines?.[1]).toMatch(/"W2".+第二次校样/u);
	expect(lines?.[2]).toMatch(/"W3".+第三次校样/u);
	expect(lines?.[3]).toMatch(/"W4".+第四次校样/u);
});

it("多页先查决定与同项目卡，兼顾最新和最早原话，追加一条不会让其他页前缀变化", async () => {
	const data = records();
	data.decisions.push({ id: "D-abcd", versions: [version("D-abcd@1", "图稿分册。")] });
	const card = { instanceId: "local", workspaceId: "proof", taskCreatedAt: 1, column: "进行中", updated: 2 };
	data.cards.push(
		{ ...card, selected: false, taskId: "review", title: "审阅图例" },
		{ ...card, selected: true, taskId: "proof", title: "校对文字" },
	);
	for (let i = 0; i < 980; i++) data.words.push({ text: "合成稿".repeat(160), at: new Date(i * 1000).toISOString() });
	const pick = capture();
	await inspectGroups(ask(pick), data, () => true);
	const before = pick.mock.calls.map(([catalog]) => catalog);
	expect(before.length).toBeGreaterThanOrEqual(4);
	for (const text of ['"W980"', '"D-abcd@1"', '"C1","试用卡","proof"', '"C2","同项目卡","review"'])
		expect(before[0]).toContain(text);
	expect(before[1]).toContain('"W1"');
	const ids = before.flatMap((page) => [...page.matchAll(/"W(\d+)"/gu)].map((match) => Number(match[1])));
	expect(ids.sort((a, b) => a - b)).toEqual(Array.from({ length: 980 }, (_, i) => i + 1));
	data.words.unshift({ text: "本次新增批注", at: new Date(980000).toISOString() });
	pick.mockClear();
	await inspectGroups(ask(pick), data, () => true);
	const after = pick.mock.calls.map(([catalog]) => catalog);
	expect(after[0]).toContain('"W981"');
	expect(after.slice(1)).toEqual(before.slice(1));
	expect(after[0]?.split('"W981"')[0]).toContain(before[0]?.split('\n["决定"')[0]);
});

it("未超总容量时每页都是全文，优先给出决定及最新原话", async () => {
	const data = records();
	for (let i = 0; i < 360; i++) {
		const text =
			i === 359
				? ["书衣", "第一处图例", "校色", "第二处图例", "书脊"].join("字".repeat(500))
				: "早期图版".repeat(120);
		data.words.push({ at: new Date(i * 1000).toISOString(), text });
	}
	data.decisions.push({ id: "D-abcd", versions: [version("D-abcd@1", "插页分册。")] });
	const pick = capture();
	await inspectGroups(ask(pick), data, () => true);
	expect(pick).toHaveBeenCalledTimes(2);
	const first = pick.mock.calls[0]?.[0] ?? "";
	for (const text of ["D-abcd@1", "W360", "书衣", "第一处图例", "校色", "第二处图例", "书脊"])
		expect(first).toContain(text);
	expect(pick.mock.calls[1]?.[0]).toContain('"W1"');
	for (const [page] of pick.mock.calls) expect(page.length).toBeLessThanOrEqual(120000);
});

const checks = { catalog: safeLookupCatalog, reply: safeLookupReply };
it("多页目录中的普通用量词、比例和重置说明互不影响，只剔除自己谈到额度状况的那张卡", async () => {
	const data = records();
	const notes = ["表头改为用量", "图层不透明度改为65%", "重置网格", "剩余图标沿用原样", "额度字段沿用中文名"];
	for (let i = 0; i < 393; i++)
		data.words.push({
			text: `样张${i}。${notes[i % notes.length]}。${"颜色说明。".repeat(40)}`,
			at: new Date(i * 1000).toISOString(),
		});
	for (let i = 0; i < 145; i++)
		data.cards.push({
			instanceId: "local",
			workspaceId: "studio",
			taskCreatedAt: 1,
			taskId: `item${i}`,
			column: "进行中",
			updated: 2,
			selected: false,
			title: `印刷批次${i}。${notes[i % notes.length]}`,
			description: i === 59 ? "本周用量已达73%" : "校样确认。".repeat(10),
		});
	for (let i = 0; i < 90; i++) {
		const id = `D-a${String(i).padStart(3, "0")}`;
		data.decisions.push({ id, versions: [version(`${id}@1`, notes[i % notes.length] ?? "无")] });
	}
	const { body, question, rows } = await prepareCatalog(ask(capture()), data, checks);
	expect(body.length).toBeGreaterThan(120000);
	expect(safeLookupCatalog(body)).toBe(false);
	expect(checkedCatalogIds(body, question, safeLookupCatalog)?.size).toBe(body.split("\n").length);
	expect(rows.filter((r) => r.kind === "words").map((r) => r.target)).toEqual(data.words);
	expect(rows.filter((r) => r.kind === "decisions").map((r) => r.id)).toEqual(data.decisions.map((d) => d.id + "@1"));
	expect(rows.filter((r) => r.kind === "cards").map((r) => r.target)).toEqual(
		data.cards.filter((c) => c.taskId !== "item59").sort((a, b) => a.taskId.localeCompare(b.taskId)),
	);
	expect(body).not.toContain("73%");
	expect(question).toContain("原话 0 条、决定版本 0 条、卡片 1 张");
});

it("问题、其他记录不影响合规比例；题干、选项和作答、决定与引文在各自记录内合查", async () => {
	const data = records();
	data.words.push(
		{ text: "书页宽度为75%", at: null },
		{ text: "栏目标题用黑体", at: null },
		{ text: "还有30%", at: null, question: "预估额度", selected: ["还有30%"] },
		{ text: "选黑体", at: null, question: "配额列", options: ["选黑体", "已用50%"], selected: ["选黑体"] },
		{ text: "一段\n\n原文", at: null, question: "颜色", options: ["红", "蓝"] },
	);
	data.decisions.push({
		id: "D-zzzz",
		versions: [{ ...version("D-zzzz@1", "额度说明"), quotes: [{ text: "这期用了60%", at: null }] }],
	});
	const input = { ...ask(capture(), "那应该写什么？"), priorQuestion: "额度标题怎么翻译？" };
	const { body, question } = await prepareCatalog(input, data, checks);
	expect(body.split("\n")).toHaveLength(3);
	expect(body).toContain("栏目标题用黑体");
	expect(body).toContain("书页宽度为75%");
	expect(body).not.toMatch(/预估额度|还有30|配额列|选黑体|D-zzzz/u);
	expect(question).toContain(input.priorQuestion);
	expect(question).toContain("原话 2 条、决定版本 1 条、卡片 0 张");
	expect(checkedCatalogIds(body, question, safeLookupCatalog)?.size).toBe(body.split("\n").length);
	expect(checkedCatalogIds(body + "\n" + body, question, safeLookupCatalog)).toBeUndefined();
});

it("超过目录容量时优先保住决定和卡片。普通关键词不得把它们挤出本轮", async () => {
	const data = records();
	data.decisions.push({ id: "D-abcd", versions: [version("D-abcd@1", "扉页用灰阶。")] });
	data.cards.push({
		instanceId: "local",
		workspaceId: "proof",
		taskId: "index",
		taskCreatedAt: 1,
		title: "校对清单",
		selected: true,
		column: "进行中",
		updated: 2,
	});
	for (let i = 0; i < 1200; i++)
		data.words.push({ at: new Date(i * 1000).toISOString(), text: "旧的讨论。".repeat(80) });
	const answer = await prepareCatalog({ ...ask(capture()), terms: ["旧的讨论"] }, data, {
		catalog: () => true,
		reply: safeLookupReply,
	});
	expect(answer.body).toContain("D-abcd@1");
	expect(answer.body).toContain("校对清单");
	expect(answer.body.length).toBeLessThanOrEqual(240000);
	expect(answer.question).toContain("部分目录");
});

it("即使单条超过分组篇幅，整份目录没超限也给出正文、问题、选项和附言的全文", () => {
	const data = records();
	const question = "甲".repeat(1240) + "题干中段" + "乙".repeat(580);
	const option = "候选图稿" + "丙".repeat(450);
	const choice = "入选图稿" + "丁".repeat(560);
	const note = "附言" + "戊".repeat(1500);
	const body = `${choice}\n${note}`;
	data.words.push(
		{ question, options: [choice, option], selected: [choice], text: body, composed: true, at: null },
		{ text: "幅".repeat(121000), at: null },
	);
	const c = prepareCatalog(ask(capture()), data, checks);
	expect(c.rows).toHaveLength(2);
	for (const field of [question, option, choice, body, "幅".repeat(121000)])
		expect(c.body).toContain(JSON.stringify(field));
	expect(c.question).not.toMatch(/仅提供节选|部分目录/);
});

it("按序列化后的真实容量选择最长的无关记录，刚好装下就不再节选。命中题干也受保护", () => {
	const data = records();
	const protectedText = "重".repeat(98000),
		long = "余".repeat(82000),
		short = "短".repeat(65000);
	data.words = [
		{ at: null, text: protectedText, question: "使用星光海报吗？" },
		{ at: null, text: long },
		{ at: null, text: short },
	];
	const c = prepareCatalog(ask(capture(), "星光海报在哪里？"), data, checks);
	expect(c.body.length).toBeLessThanOrEqual(240000);
	expect(c.body).toContain(protectedText);
	expect(c.body).toContain(short);
	expect(c.body).not.toContain(long);
	expect(c.question).toContain("1 条原话仅提供节选");
	expect(c.rows).toHaveLength(3);
	expect(c.rows.find((r) => r.kind === "words" && r.target.text === long)?.line).toContain("节选");
});

it("总容量刚好装下全部原文时不取样，多一个换行需按转义后长度节选", () => {
	const data = records();
	data.words = [
		{ at: null, text: "乙".repeat(120000) },
		{ at: null, text: "甲" },
	];
	const input = ask(capture());
	const remaining = 240000 - prepareCatalog(input, data, checks).body.length;
	data.words[1] = { at: null, text: "甲".repeat(remaining + 1) };
	const full = prepareCatalog(input, data, checks);
	expect(full.body.length).toBe(240000);
	expect(full.question).not.toContain("节选");
	data.words[1] = { at: null, text: "甲".repeat(remaining) + "\n" };
	const over = prepareCatalog(input, data, checks);
	expect(over.question).toContain("1 条原话仅提供节选");
	expect(over.body.length).toBeLessThanOrEqual(240000);
});
