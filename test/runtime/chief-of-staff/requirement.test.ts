import { expect, it } from "vitest";
import { asksOpinion, classify, lookupAfterFailure, splitQuestion } from "../../../src/chief-of-staff/requirement";

it("待确认的调整不因附问先后位置、查进度或查询旧版而降成纯查询", () => {
	const statement = "图例旁也配个色号吧。";
	const proposal = "在地图图例旁标注色号。";
	for (const question of ["这张卡的进展如何？", "我之前说过图例放哪儿吗？", "旧版图例换成什么了？"]) {
		const reading = { kind: "clarify" as const, proposal, question };
		for (const text of [statement + question, question + statement]) {
			expect(splitQuestion(text, reading)).toEqual({ statement, question });
			expect(classify(text, reading, true)).toEqual(reading);
		}
		expect(classify(question, { kind: "clarify" }, true).kind).toBe("lookup");
	}
});

it("明确调整与独立附问分开判断，改动和撤销仍须引用整条原文", () => {
	for (const [kind, statement] of [
		["revise", "图例改为黑白。"],
		["withdraw", "撤回图例配色要求。"],
	] as const) {
		for (const question of ["索引要不要改版？", "图注还按原来排吗？", "假设缩印会糊吗？"]) {
			for (const text of [statement + question, question + statement]) {
				expect(classify(text, { kind, quote: text, question }, true)).toEqual({ kind, quote: text });
				expect(classify(text, { kind, quote: statement, question }, true).kind).toBe("clarify");
			}
		}
	}
});

it("附问无法藏起否定、引述、前提、指代或对整条改动的反问", () => {
	for (const [statement, question] of [
		["不要改成黑白。", "样张出了没？"],
		["他说图例改为黑白。", "你同意吗？"],
		["图例改为黑白。", "知道我只是在举例吗？"],
		["假设图例改为黑白。", "印费会少吗？"],
		["按原来归档。", "缩印会糊吗？"],
		["图例改为黑白，", "要不要？"],
	]) {
		const text = statement + question;
		expect(classify(text, { kind: "revise", quote: text, question }, true).kind).toBe("clarify");
	}
});

it("未绑定时明确征求建议可以正常讨论，事实问题仍查证", () => {
	for (const question of [
		"帮我想想插图怎么分组好吗？",
		"山地写生应该注意哪些事项？",
		"你觉得蓝色线条清楚吗？",
		"你有什么想法？",
	]) {
		expect(asksOpinion(question)).toBe(true);
		expect(classify(question, { kind: "unrelated" }, false).kind).toBe("unrelated");
	}
	for (const question of [
		"地图册有多少页？",
		"你觉得我以前说过图例位置吗？",
		"你认为校样已经通过了吗？",
		"你上次有什么建议？",
		"你觉得谁签收了校样？",
	]) {
		expect(asksOpinion(question)).toBe(false);
		expect(classify(question, { kind: "unrelated" }, false).kind).toBe("lookup");
	}
});
it("模型即使给出候选也不能把假设或历史片段当成本轮要改的事", () => {
	const reading = { kind: "clarify" as const, proposal: "索引改用小号字。" };
	expect(classify("如果索引改成小号字，能省几页？", { ...reading, question: "能省几页？" }, true).kind).toBe("lookup");
	expect(classify("我以前说过改成小号字吗？", { ...reading, question: "说过改成小号字吗？" }, true).kind).toBe(
		"lookup",
	);
	for (const question of ["要不要？", "能不能这样改？", "要不要改？"]) {
		const text = "索引改用小号字。" + question;
		expect(classify(text, { kind: "revise", quote: text, question }, true).kind).toBe("clarify");
	}
});

it("判读失败的提问兜底不替用户执行或忽略疑问语气的改动请求", () => {
	for (const text of ["试排做完了吗？", "我之前怎么定的？", "请查一下封面要求", "当时撤回了什么？"])
		expect(lookupAfterFailure(text)).toBe(true);
	for (const text of [
		"把范围缩小到前两页好吗？",
		"帮我取消排版吗？",
		"能不能撤销这次选择？",
		"改为横版。什么时候开始？",
		"改成单栏，进度如何？",
		"请暂停校对，可以吗？",
		"帮我建张卡复查，好不好？",
	])
		expect(lookupAfterFailure(text)).toBe(false);
});
