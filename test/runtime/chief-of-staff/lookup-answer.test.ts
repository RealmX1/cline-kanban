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
it("从句子中间开始或结束的逐字引文补齐前提、否定和标点，不能跨编号替换相同短语", async () => {
	for (const [whole, piece] of [
		["这次不要裁边。", "裁边。"],
		["如果下雨，再翻印。", "再翻印"],
		["封面规格：先打样，再签字。", "先打样"],
		["等通知——先别印。", "先别印。"],
		["请核对「书脊」的方向。", "书脊"],
		["Cover: Print after approval.", "Print after"],
	] as const) {
		const data = source();
		data.words[0] = { text: `旧版废止。 ${whole} 后面还有安排。`, at };
		const pick = vi.fn(async () =>
			JSON.stringify({ answer: `你提过「${piece}」`, ids: ["W1"], quotes: [{ id: "W1", text: piece }] }),
		);
		const result = await run(pick, data);
		expect(result.split("\n出处")[0]).toBe(`你提过「${whole}」`);
		expect(pick).toHaveBeenCalledOnce();
	}
	const data = source();
	data.words[0] = { text: "前批：保留圆角。", at };
	data.words[1] = { text: "后批，取消圆角。", at: new Date(2025, 8, 6).toISOString() };
	const answer = await run(
		async () =>
			JSON.stringify({
				answer: "先是「圆角」后来是「圆角」",
				ids: ["W1", "W2"],
				quotes: [
					{ id: "W1", text: "圆角" },
					{ id: "W2", text: "圆角" },
				],
			}),
		data,
	);
	expect(answer.split("\n出处")[0]).toBe("先是「前批：保留圆角。」后来是「后批，取消圆角。」");
});

it("超过三百字的补全句正文标节选，折叠材料给出未经裁切的整句", async () => {
	const data = source();
	const piece = "红色插图";
	const whole = `如果${"甲".repeat(561)}，应当使用${piece}并且${"乙".repeat(643)}再签字。`;
	data.words[0] = { text: `作废。${whole}明天确认。`, at };
	const pick = vi.fn(async () =>
		JSON.stringify({ answer: `你写过「${piece}」。`, ids: ["W1"], quotes: [{ id: "W1", text: piece }] }),
	);
	const result = await run(pick, data);
	expect(result.split("\n出处")[0]).toBe(`你写过「${piece}」（节选）。`);
	expect(result.split("\n\n本次查询（")[1]).toContain(`「${whole}」`);
	expect(pick).toHaveBeenCalledOnce();
});
it("不拿标点或不连续文字自动补句，补齐后的整段答复也须通过安全检查", async () => {
	for (const piece of ["。", "直接裁边", "先确认再裁边", "先确认，"]) {
		const data = source();
		data.words[0] = { text: "先确认，再裁边，比例缩到45%。", at };
		const pick = vi.fn(async () =>
			JSON.stringify({ answer: `用量这一列说过「${piece}」`, ids: ["W1"], quotes: [{ id: "W1", text: piece }] }),
		);
		const result = await run(pick, data);
		expect(result).not.toContain("用量这一列");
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
		resolve: (s) => (s === "木色" ? s : undefined),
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
			JSON.stringify({ answer: `当时「${piece}」`, ids: ["W1"], quotes: [{ id: "W1", text: piece }] }),
		);
		expect(await run(pick, data)).toContain(piece === "pdf." ? "当时「Keep book.pdf.」" : "当时「Use 1.25 mm.」");
		expect(pick).toHaveBeenCalledOnce();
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
		expect(result).toContain(`确认「不要把说明写成 ${prefix} 标记。」`);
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

it("读过所选项目才能在没有相关编号时说明还没做，保留未展示的卡片数量", async () => {
	const data = source();
	data.cardsRead = true;
	data.omitted = { cards: 3, words: 0, decisions: 0 };
	const pick = vi.fn(async (_body: string, _question: string) =>
		JSON.stringify({ answer: "还没做。所选项目里没有相关任务，另有三张卡没展示。", ids: [], quotes: [] }),
	);
	expect(await run(pick, data)).toContain("还没做。");
	expect(pick.mock.calls[0]?.[1]).toContain("卡片 3 张");
	expect(pick.mock.calls[0]?.[1]).toContain('"已读取所选项目卡片":true');
	data.cardsRead = false;
	expect(await run(pick, data)).not.toContain("还没做");
});

it("没选卡片不能借验收未做宣称上线，补全后超出短答上限也要重答", async () => {
	const data = source();
	data.cardsRead = true;
	data.words[0] = { text: `${"甲".repeat(292)}样张。`, at };
	const pick = vi
		.fn(async () => JSON.stringify({ answer: "已经能用，还没做验收。", ids: [], quotes: [] }))
		.mockResolvedValueOnce(
			JSON.stringify({ answer: `${"乙".repeat(690)}「样张」`, ids: ["W1"], quotes: [{ id: "W1", text: "样张" }] }),
		);
	const result = await run(pick, data);
	expect(pick).toHaveBeenCalledTimes(2);
	expect(result).not.toMatch(/乙|已经能用/);
});

it("同一句的相邻引文合并，夹有其他解释时保留两段节选和一份完整原句", async () => {
	const data = source();
	const sentence = "标题用粗体，页码用灰色。";
	data.words[0] = { text: sentence, at };
	const ask = (answer: string) =>
		run(
			async () =>
				JSON.stringify({
					answer,
					ids: ["W1"],
					quotes: [
						{ id: "W1", text: "标题用粗体" },
						{ id: "W1", text: "页码用灰色" },
					],
				}),
			data,
		);
	const merged = await ask("写过「标题用粗体」和「页码用灰色」。");
	expect(merged.split("\n出处")[0]).toBe(`写过「${sentence}」。`);
	const separate = await ask("标题是「标题用粗体」，另一个条件是「页码用灰色」。");
	expect(separate.split("\n出处")[0]).toBe("标题是「标题用粗体」（节选），另一个条件是「页码用灰色」（节选）。");
	expect(separate).toContain("完整原句");
	expect(separate).toContain(sentence);
});

it("两处相邻第三处隔开时不能吞掉中间的引文", async () => {
	const data = source();
	const whole = "内页用蓝色，封面用灰色，书脊用金色。";
	data.words[0] = { text: whole, at };
	const parts = ["内页用蓝色", "封面用灰色", "书脊用金色"];
	const result = await run(
		async () =>
			JSON.stringify({
				answer: "你说过「内页用蓝色」和「封面用灰色」，还说「书脊用金色」。",
				ids: ["W1"],
				quotes: parts.map((text) => ({ id: "W1", text })),
			}),
		data,
	);
	for (const part of parts) expect(result.split("\n出处")[0]).toContain(`「${part}」（节选）`);
});

it("最早类查证说明本机范围和所有未收录设备，只引明确符合提问的那一句", async () => {
	const data = source();
	const piece = "校样检查是印刷中最重要的一步。";
	data.words[0] = { text: "校样检查安排在下午。", at };
	data.words[1] = { text: piece, at: new Date(2025, 8, 6).toISOString() };
	data.uncollectedDevices = ["东楼终端", "印刷室"];
	for (const first of ["最早", "头一回", "第一次", "首次"]) {
		const pick = vi.fn(async () =>
			JSON.stringify({
				answer: `本机能查到的最早是 9 月 6 日，原话是「${piece}」`,
				ids: ["W2"],
				quotes: [{ id: "W2", text: piece }],
			}),
		);
		const result = await querySource(
			new Map([["local", async () => data]]),
			{
				instanceId: "local",
				task,
				text: `我${first}强调校样检查很重要是什么时候？`,
				terms: [],
				inputId: "question",
				pick,
			},
			checks,
		);
		expect(result.startsWith("本机能查到的最早是")).toBe(true);
		expect(result).toContain("未收录设备包括东楼终端、印刷室");
		expect(result).toContain("2025-09-06");
		expect(result).not.toContain("安排在下午");
	}
});

it("重答提示逐处列出不匹配引文和分类原因，不带上轮回答，拒绝材料不进用户结果", async () => {
	const pick = vi
		.fn(async (_body: string, _question: string) => JSON.stringify(valid))
		.mockResolvedValueOnce(
			JSON.stringify({
				answer: "首次输出「不在目录」和「不相关短语」和「每张海报都要留一条白边！」",
				ids: ["W1", "W2", "W404"],
				quotes: [
					{ id: "W404", text: "不在目录" },
					{ id: "W2", text: "不相关短语" },
					{ id: "W1", text: "每张海报都要留一条白边！" },
				],
			}),
		);
	const answer = await run(pick);
	const retry = pick.mock.calls[1]?.[1] ?? "";
	expect(pick).toHaveBeenCalledTimes(2);
	for (const text of [
		"不在目录",
		"W404",
		"编号不在本次目录",
		"不相关短语",
		"原文对不上",
		"每张海报都要留一条白边！",
		"多了标点",
		"换一句或不引",
	])
		expect(retry).toContain(text);
	expect(retry).not.toContain("首次输出");
	expect(answer.startsWith(valid.answer)).toBe(true);
	expect(answer).not.toMatch(/不相关短语|W404|首次输出/);
});
it("受限的引文与诊断不能随重试进入模型，仍可换成确切的无匹配回答", async () => {
	for (const text of ["附件在 /private/fixture/no-output", "本周用量已到76%"]) {
		const pick = vi
			.fn(async (_body: string, _question: string) =>
				JSON.stringify({ answer: "没查到你问的这件事。", ids: [], quotes: [] }),
			)
			.mockResolvedValueOnce(
				JSON.stringify({
					answer: `你提供的是「${text}」`,
					ids: ["W1"],
					quotes: [{ id: "W1", text }],
				}),
			);
		const data = source();
		data.uncollectedDevices = ["北楼终端", "西楼终端"];
		const result = await run(pick, data);
		expect(pick.mock.calls[1]?.[1]).not.toMatch(/no-output|76%/);
		expect(result.startsWith("没查到你问的这件事。")).toBe(true);
		expect(result).toContain("北楼终端、西楼终端");
	}
});

it("混合回答只纠正粘贴引文的归属，保留相近事项的区别和另一句键入记录", async () => {
	for (const lead of ["你最终决定", "你也同意了", "你选了", "你明确要求", "你敲定了", "您决定", "你亲手写过"]) {
		const records = source();
		records.words[0] = { text: a, at, composed: true, readPaste: (part) => (part === a ? a : undefined) };
		records.uncollectedDevices = ["印刷机"];
		const reply = {
			...valid,
			answer: `没查到你问的这件事。相近的记录讲的是海报，${lead}「${a}」，9月5日你写过「${b}」两条都没提到明信片。`,
		};
		const result = await run(async () => JSON.stringify(reply), records);
		expect(result).toContain(
			`没查到你问的这件事。相近的记录讲的是海报，你贴进来的一段里写着「${a}」（出自粘贴进来的内容，不一定是本人写的），9月5日你写过「${b}」两条都没提到明信片。`,
		);
		expect(result).toContain("未收录设备包括印刷机");
		expect(result).not.toContain(lead);
	}
});

it("不靠粘贴另起一句断言本人同意，重答说明哪段只能当作材料", async () => {
	const records = source();
	records.words[0] = { text: a, at, composed: true, readPaste: (part) => (part === a ? a : undefined) };
	const ids = ["W1"],
		quotes = [{ id: "W1", text: a }];
	const pick = vi
		.fn(async (_catalog: string, _question: string) =>
			JSON.stringify({
				answer: `没查到你批准过。你贴进来的一段里写着「${a}」`,
				ids,
				quotes,
			}),
		)
		.mockResolvedValueOnce(JSON.stringify({ answer: `你最终批准了。你贴进来的一段里写着「${a}」`, ids, quotes }));
	const result = await run(pick, records);
	expect(pick.mock.calls[1]?.[1]).toContain("只查到粘贴材料");
	expect(pick.mock.calls[1]?.[1]).toContain(a);
	expect(result).toContain("没查到你批准过");
	expect(result).not.toContain("你最终批准");
});
it("正文漏报的引文也按原句提示模型补上编号", async () => {
	const pick = vi
		.fn(async (_catalog: string, _question: string) => JSON.stringify(valid))
		.mockResolvedValueOnce(JSON.stringify({ ...valid, answer: valid.answer + "另有「缺了编号的稿件」" }));
	const result = await run(pick);
	expect(pick.mock.calls[1]?.[1]).toContain("缺了编号的稿件");
	expect(pick.mock.calls[1]?.[1]).toContain("未列入 quotes");
	expect(result.startsWith(valid.answer)).toBe(true);
});
