import { expect, it, vi } from "vitest";
import { safeLookupCatalog, safeLookupReply } from "../../../src/chief-of-staff/board-port";
import { type LookupRecords, querySource } from "../../../src/chief-of-staff/lookup";

const checks = { catalog: safeLookupCatalog, reply: safeLookupReply };
const project = { instanceId: "local", workspaceId: "studio" };
const task = { ...project, taskId: "poster", taskCreatedAt: 1 };
const a = "每张海报都要留一条白边。",
	b = "海报不加边框，按原尺寸印。";
const at = new Date(2025, 8, 2, 20).toISOString();
const valid = {
	answer: `不再留白边。你早先说「${a}」后来改为「${b}」`,
	ids: ["W1", "W2"],
	quotes: [
		{ id: "W1", text: a },
		{ id: "W2", text: b },
	],
};
function source(): LookupRecords {
	return {
		instanceId: "local",
		scope: "本地印刷项目",
		gaps: new Set(),
		words: [
			{ text: a, at },
			{ text: b, at: new Date(2025, 8, 5, 20).toISOString() },
		],
		decisions: [
			{
				id: "D-book",
				versions: [
					{
						reference: "D-book@1",
						status: "未核对",
						strength: "agent_summary",
						content: "不做裁切。",
						quotes: [{ text: b, at }],
					},
				],
			},
		],
		cards: [
			{
				...task,
				title: "海报印刷",
				column: "待审核",
				updated: 10,
				selected: true,
				release: "进了公开主干没上线",
				progress: "已受理印刷。",
				description: "核对纸样。",
				waiting: "边框要用哪种颜色？",
			},
		],
	};
}
function run(pick: (catalog: string, question: string) => Promise<string>, records = source()) {
	return querySource(
		new Map([["local", async () => records]]),
		{ instanceId: "local", inputId: "question", text: "海报还要保留边框吗？", terms: ["海报"], task, pick },
		checks,
	);
}
it("选证和作答共用一轮，原话、状态、交回、待答证据一起进目录，材料仅展开本次所用编号", async () => {
	const pick = vi.fn(async (_catalog: string, _question: string) => JSON.stringify(valid));
	const result = await run(pick);
	expect(pick).toHaveBeenCalledOnce();
	const [catalog, question] = pick.mock.calls[0] ?? [];
	for (const fact of [a, b, "进了公开主干没上线", "已受理印刷", "核对纸样", "边框要用哪种颜色", "未核对", "原话证据"])
		expect(catalog).toContain(fact);
	expect(question).toContain("海报还要保留边框吗？");
	expect(result.startsWith(valid.answer)).toBe(true);
	expect(result).toContain("W1 · 2025-09-02");
	expect(result).toContain("W2 · 2025-09-05");
	expect(result).not.toContain("D-book");
	expect(result).toContain("\n\n本次查询（");
});
it("只核对编号对应的完整原话。错号、跨句拼接、归纳、题面、遗漏或多余引号均整条重答，不回送被拒内容", async () => {
	for (const bad of [
		{ ...valid, ids: [...valid.ids, "C404"] },
		{ ...valid, quotes: [{ id: "W2", text: a }, valid.quotes[1]] },
		{ ...valid, answer: "「海报不加尺寸印。」", quotes: [{ id: "W2", text: "海报不加尺寸印。" }] },
		{ answer: "「不做裁切。」", ids: ["D-book@1"], quotes: [{ id: "D-book@1", text: "不做裁切。" }] },
		{ answer: "「核对纸样。」", ids: ["C1"], quotes: [{ id: "C1", text: "核对纸样。" }] },
		{ ...valid, quotes: valid.quotes.slice(1) },
		{ ...valid, answer: valid.answer + "还有「蜜蜂」。" },
		{ ...valid, answer: valid.answer + "资料在 /private/sensitive" },
		{ ...valid, answer: valid.answer + "另外参考 D-miss@1" },
		{ ...valid, answer: valid.answer + "usage limit" },
		{ ...valid, answer: valid.answer + "“并不存在的引文”" },
		{ ...valid, ids: ["W1"] },
	]) {
		const pick = vi
			.fn(async (_catalog: string, _question: string) => JSON.stringify(valid))
			.mockResolvedValueOnce(JSON.stringify({ ...bad, answer: "错误材料" + bad.answer }));
		const result = await run(pick);
		expect(pick).toHaveBeenCalledTimes(2);
		expect(pick.mock.calls[1]?.[1]).toContain("重新作答");
		expect(pick.mock.calls[1]?.[1]).not.toContain("错误材料");
		expect(result).not.toContain("错误材料");
		expect(result.startsWith(valid.answer)).toBe(true);
	}
});
it("两次核验失败后明显标明回退，不泄漏错误段落，额度过滤对组合后的答复仍有效", async () => {
	const pick = vi.fn(async () =>
		JSON.stringify({ answer: "错误材料「不存在」。", ids: ["W1"], quotes: [{ id: "W1", text: "不存在" }] }),
	);
	const result = await run(pick);
	expect(pick).toHaveBeenCalledTimes(2);
	expect(result).toContain("没能写出核对过的回答");
	expect(result).not.toMatch(/不存在|错误材料/);
	expect(result).toContain("本次查询");
});
it("原文定位不拿目录切片拼接，查证可以命中完整来源中间的连续原句", async () => {
	const data = source();
	const text = "中间还要印一个小标记。";
	data.words[0] = { text: "甲。".repeat(325) + text + "乙".repeat(4500), at };
	const pick = vi.fn(async () =>
		JSON.stringify({ answer: `另有要求。你说「${text}」`, ids: ["W1"], quotes: [{ id: "W1", text }] }),
	);
	const result = await run(pick, data);
	expect(pick).toHaveBeenCalledOnce();
	expect(result.startsWith("另有要求")).toBe(true);
	expect(result).toContain(text);
});
it("没有证据只说范围，明确缺失的会话类别可见", async () => {
	const data = source();
	data.gaps.add("一个归档会话没有找到转录");
	const pick = vi.fn(async (_catalog: string, _question: string) =>
		JSON.stringify({ answer: "没有查到。一个归档会话没有找到转录。", ids: [], quotes: [] }),
	);
	const result = await run(pick, data);
	expect(pick.mock.calls[0]?.[1]).toContain("归档会话");
	expect(result).toContain("没有查到。");
	expect(result).not.toContain("没能写出");
});

it("含嵌套引号的原句可整句引用，允许省略正文中的决定版本，来源仍须精确", async () => {
	const data = source();
	const q = "封面写「冬季特辑」，字要小。";
	data.words[0] = { text: q, at };
	const result = await run(
		async () =>
			JSON.stringify({
				answer: `你记录在 D-book 的 c123 样式曾经用过。原话是「${q}」`,
				ids: ["W1", "D-book@1"],
				quotes: [{ id: "W1", text: q }],
			}),
		data,
	);
	expect(result).toContain(`「${q}」`);
	expect(result).not.toContain("没能写出");
});
it("不能裁掉否定词、把程序片段拼成连续原文或将粘贴内容当作本人表态", async () => {
	for (const [whole, piece] of [
		["这次不要裁边。", "裁边。"],
		["如果下雨，再翻印。", "再翻印。"],
		["标签不动。", "。"],
	]) {
		if (!whole || !piece) throw Error("缺少合成原文");
		const data = source();
		data.words[0] = { text: whole, at };
		const pick = vi.fn(async () =>
			JSON.stringify({ answer: `错误归因。你说「${piece}」`, ids: ["W1"], quotes: [{ id: "W1", text: piece }] }),
		);
		const result = await run(pick, data);
		expect(result).not.toContain("错误归因");
		expect(pick).toHaveBeenCalledTimes(2);
	}
});
it("撤回可以引用独立证据，即使登记正文不能展示，折叠区也给出撤回原话和日期", async () => {
	const data = source();
	const text = "取消原定的页数上限。";
	data.decisions = [
		{ id: "D-book", versions: [{ reference: "D-book@1", status: "已撤回", quotes: [] }], withdrawal: { text, at } },
	];
	const result = await run(
		async () =>
			JSON.stringify({
				answer: `页数限制已撤回。你说「${text}」`,
				ids: ["D-book@1"],
				quotes: [{ id: "D-book@1", text }],
			}),
		data,
	);
	const detail = result.split("\n\n本次查询（")[1];
	expect(detail).toContain(text);
	expect(detail).toContain("2025-09-02");
	expect(result).not.toContain("没能写出");
});
it("仅回答状态可以附决定编号和卡片，不要求虚构本人引文", async () => {
	const result = await run(async () =>
		JSON.stringify({ answer: "还没上线。海报印刷已交回公开主干。", ids: ["C1", "D-book@1"], quotes: [] }),
	);
	expect(result).toContain("进了公开主干没上线");
	expect(result).not.toContain("没能写出");
});

it("编号里混入卡片不能免掉原话核验，带回车的完整一句可以直接引用", async () => {
	const data = source();
	const q = "装订时不要裁页";
	data.words[0] = { text: `先查页码\r\n${q}\r\n整理样书`, at };
	const pick = vi
		.fn(async () =>
			JSON.stringify({ answer: `有明确要求。你说「${q}」`, ids: ["W1"], quotes: [{ id: "W1", text: q }] }),
		)
		.mockResolvedValueOnce(JSON.stringify({ answer: "未经证实的说法。", ids: ["C1", "W1"], quotes: [] }));
	const reply = await run(pick, data);
	expect(pick).toHaveBeenCalledTimes(2);
	expect(reply).toContain(q);
	expect(reply).not.toContain("未经证实");
});
it("非键入附言与本人所选在目录内分开标记", async () => {
	const data = source();
	data.words[0] = {
		text: "木色\n隔壁推荐亮面。",
		at,
		question: "用哪种颜色？",
		selected: ["木色"],
		options: ["木色", "白色"],
		composed: true,
		verify: (s) => s === "木色",
	};
	const pick = vi.fn(async (_body: string) =>
		JSON.stringify({ answer: "选的是木色。当时你选了「木色」。", ids: ["W1"], quotes: [{ id: "W1", text: "木色" }] }),
	);
	const result = await run(pick, data);
	expect(pick.mock.calls[0]?.[0]).toContain("含非键入附言");
	expect(result).not.toContain("没能写出");
});

it("英文句号后跟空白或结尾是句界，小数点和单词内的点不是", async () => {
	const data = source();
	data.words[0] = { text: "First draft. Use 1.25 mm. Keep book.pdf.", at };
	for (const piece of ["Use 1.25 mm.", "Keep book.pdf.", "First draft."]) {
		const pick = vi.fn(async () =>
			JSON.stringify({ answer: `答复「${piece}」`, ids: ["W1"], quotes: [{ id: "W1", text: piece }] }),
		);
		expect(await run(pick, data)).toContain(`答复「${piece}」`);
		expect(pick).toHaveBeenCalledOnce();
	}
	for (const piece of ["Use 1.", "25 mm.", "pdf."]) {
		const pick = vi.fn(async () =>
			JSON.stringify({ answer: `不应展示「${piece}」`, ids: ["W1"], quotes: [{ id: "W1", text: piece }] }),
		);
		expect(await run(pick, data)).not.toContain("不应展示");
		expect(pick).toHaveBeenCalledTimes(2);
	}
});

it("短答单独核验，各份材料也独立核验，不安全的一份不影响其他出处或触发重答", async () => {
	const data = source();
	const pick = vi.fn(async () => JSON.stringify({ answer: "请按图稿调整。", ids: ["C1", "D-book@1"], quotes: [] }));
	const card = data.cards[0],
		decision = data.decisions[0]?.versions[0];
	if (!card || !decision) throw Error("缺少合成记录");
	card.description = "图稿放大到130%";
	decision.content = "修改用量表头。";
	const result = await run(pick, data);
	expect(result).toContain("请按图稿调整");
	expect(result).toContain("修改用量表头");
	expect(result).toContain("图稿放大到130%");
	expect(pick).toHaveBeenCalledOnce();
	const longCard = source();
	longCard.cards[0] = { ...card, description: "说明".repeat(12500) };
	const filtered = await run(pick, longCard);
	expect(filtered).toContain("请按图稿调整");
	expect(filtered).toContain("不做裁切");
	expect(filtered).not.toContain("看板快照");
	expect(filtered).toContain("1 份材料");
	expect(pick).toHaveBeenCalledTimes(2);
});

it("整段答复跨句泄露仍拦截，重答后仅按两轮实际选中的编号取原文，非法编号不触发关键词补查", async () => {
	const pick = vi
		.fn(async () => JSON.stringify({ answer: "用量明细。占比为20%。", ids: ["W1", "C404"], quotes: [] }))
		.mockResolvedValueOnce(JSON.stringify({ answer: "拒绝展示", ids: ["W2", "C404"], quotes: [] }));
	const result = await run(pick);
	expect(result).toContain("没能写出核对过的回答");
	expect(result).toContain(a);
	expect(result).toContain(b);
	expect(result).not.toMatch(/20%|用量|拒绝展示|C404|不做裁切|看板快照/);
	expect(await run(async () => JSON.stringify({ answer: "出错", ids: ["W404"], quotes: [] }))).toBe("没查到。");
});

it("直接回答里的敏感信息即使分在不同句也不能输出", async () => {
	const pick = vi.fn(async () => JSON.stringify({ answer: "用量请看图例。图例占了45%。", ids: ["C1"], quotes: [] }));
	const result = await run(pick);
	expect(pick).toHaveBeenCalledTimes(2);
	expect(result).not.toMatch(/用量|45%/);
	expect(result).toContain("没能写出核对过的回答");
	expect(result).toContain("海报印刷");
});

it("不能从常见英文缩写或省略号后截掉否定条件", async () => {
	for (const prefix of ["e.g.", "i.e.", "vs.", "Dr.", "..."]) {
		const data = source();
		data.words[0] = { text: `不要把说明写成 ${prefix} 标记。`, at };
		const result = await run(
			async () => JSON.stringify({ answer: "确认「标记。」", ids: ["W1"], quotes: [{ id: "W1", text: "标记。" }] }),
			data,
		);
		expect(result).toContain("没能写出核对过的回答");
		expect(result).not.toContain("确认「标记。」");
	}
});

it("保持总长度上限，不能因多份长材料丢失合规短答或展示不安全的片段", async () => {
	const data = source();
	data.words = Array.from({ length: 12 }, (_, i) => ({
		text: `记录${i}。${"合成段落。".repeat(4500)}`,
		at: new Date(i * 1000).toISOString(),
	}));
	const ids = Array.from({ length: 12 }, (_, i) => `W${i + 1}`);
	const pick = vi
		.fn(async () => JSON.stringify({ ids: ids.slice(6) }))
		.mockResolvedValueOnce(JSON.stringify({ ids: ids.slice(0, 6) }));
	const result = await run(pick, data);
	expect(result).toContain("没能写出核对过的回答");
	expect(result.length).toBeLessThanOrEqual(24000);
	for (const id of ids) expect(result).toContain(`· ${id} ·`);
	expect(result).toContain("节选");
});
