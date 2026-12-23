import { expect, it, vi } from "vitest";
import { safeLookupReply } from "../../../src/chief-of-staff/board-port";
import type { LookupInput, LookupRecords } from "../../../src/chief-of-staff/lookup";
import { catalogGroups, prepareCatalog } from "../../../src/chief-of-staff/lookup-catalog";
import { containsQuotaStatusFragment } from "../../../src/user-intent-records/quota-status-talk";

async function inspectGroups(
	input: LookupInput,
	data: LookupRecords,
	catalog: (s: string) => boolean,
	fragment: (s: string) => boolean,
) {
	const groups = await catalogGroups(input, data, { catalog, fragment, reply: safeLookupReply });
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
	await inspectGroups(ask(pick), data, safeLookupReply, containsQuotaStatusFragment);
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
	await inspectGroups(ask(pick), data, safeLookupReply, containsQuotaStatusFragment);
	data.decisions.reverse();
	data.words.reverse();
	await inspectGroups(ask(pick), data, safeLookupReply, containsQuotaStatusFragment);
	const first = pick.mock.calls[0]?.[0] ?? "";
	expect(first).toBe(pick.mock.calls[1]?.[0]);
	expect(first.split("\n")[0]).toMatch(/"W1".+第一次校样/u);
	data.words.unshift({ text: "第三次校样", at: "2025-04-03T00:00:00Z" });
	data.decisions[0]?.versions.push(version("D-abcd@2", "圆角。"));
	await inspectGroups(ask(pick), data, safeLookupReply, containsQuotaStatusFragment);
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
	await inspectGroups(ask(pick), data, safeLookupReply, containsQuotaStatusFragment);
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
	await inspectGroups(ask(pick), data, () => true, containsQuotaStatusFragment);
	const before = pick.mock.calls.map(([catalog]) => catalog);
	expect(before.length).toBeGreaterThanOrEqual(4);
	for (const text of ['"W980"', '"D-abcd@1"', '"C1","试用卡","proof"', '"C2","同项目卡","review"'])
		expect(before[0]).toContain(text);
	expect(before[1]).toContain('"W1"');
	const ids = before.flatMap((page) => [...page.matchAll(/"W(\d+)"/gu)].map((match) => Number(match[1])));
	expect(ids.sort((a, b) => a - b)).toEqual(Array.from({ length: 980 }, (_, i) => i + 1));
	data.words.unshift({ text: "本次新增批注", at: new Date(980000).toISOString() });
	pick.mockClear();
	await inspectGroups(ask(pick), data, () => true, containsQuotaStatusFragment);
	const after = pick.mock.calls.map(([catalog]) => catalog);
	expect(after[0]).toContain('"W981"');
	expect(after.slice(1)).toEqual(before.slice(1));
	expect(after[0]?.split('"W981"')[0]).toContain(before[0]?.split('\n["决定"')[0]);
});

it("长原话取五处，保留四分之一及四分之三的关键句，分页优先给出决定及最新原话", async () => {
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
	await inspectGroups(ask(pick), data, () => true, containsQuotaStatusFragment);
	expect(pick).toHaveBeenCalledTimes(2);
	const first = pick.mock.calls[0]?.[0] ?? "";
	for (const text of ["D-abcd@1", "W360", "书衣", "第一处图例", "校色", "第二处图例", "书脊"])
		expect(first).toContain(text);
	expect(pick.mock.calls[1]?.[0]).toContain('"W1"');
	for (const [page] of pick.mock.calls) expect(page.length).toBeLessThanOrEqual(120000);
});

it("跨行组合误报时把独立来源分组复查，保留普通业务用语，不逐行调用模型", async () => {
	const data = records();
	const texts = [
		"额度字段沿用中文名",
		"海报宽度为85%",
		"恢复背景线",
		"上限设为九页",
		...Array.from({ length: 12 }, (_, i) => `色号${i}恢复默认`),
	];
	data.words.push(...texts.map((text) => ({ at: null, text })));
	const pick = capture();
	await inspectGroups(ask(pick), data, safeLookupReply, containsQuotaStatusFragment);
	expect(pick.mock.calls.length).toBeGreaterThan(1);
	expect(pick.mock.calls.length).toBeLessThanOrEqual(4);
	const all = pick.mock.calls.map(([catalog]) => catalog).join("\n");
	for (const text of texts) expect(all).toContain(text);
	for (const [catalog, question] of pick.mock.calls) {
		expect(safeLookupReply(catalog + question)).toBe(true);
		expect(safeLookupReply(`目录\n${catalog}\n问题\n${JSON.stringify(question)}`)).toBe(true);
	}
	expect([...data.gaps].join("")).toContain("分组复核");
});

it("按完整问题与上次提问复核，只跳过组合不安全的来源，题干与选择不能拆开通过", async () => {
	const data = records();
	data.words.push(
		{ text: "书页宽度为75%", at: null },
		{ text: "栏目标题用黑体", at: null },
		{ text: "还有30%", at: null, question: "预估额度", selected: ["还有30%"] },
	);
	const pick = capture();
	const input = { ...ask(pick, "那应该写什么？"), priorQuestion: "额度标题怎么翻译？" };
	await inspectGroups(input, data, safeLookupReply, containsQuotaStatusFragment);
	expect(pick).toHaveBeenCalledOnce();
	const [catalog, question] = pick.mock.calls[0] ?? [];
	expect(catalog).toContain("栏目标题用黑体");
	expect(catalog).not.toMatch(/书页宽度|预估额度|还有30/u);
	expect(question).toBe(JSON.stringify({ 上次提问仅用于理解指代: input.priorQuestion, 本次问题: input.text }));
	expect([...data.gaps].join("")).toContain("无法安全转交");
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
		fragment: containsQuotaStatusFragment,
	});
	expect(answer.body).toContain("D-abcd@1");
	expect(answer.body).toContain("校对清单");
	expect(answer.body.length).toBeLessThanOrEqual(240000);
	expect(answer.question).toContain("部分目录");
});
