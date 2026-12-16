import { describe, expect, it } from "vitest";
import {
	buildAntigravityUserQuestionCallId,
	buildAntigravityUserQuestionDecisionSourceId,
	extractAntigravityUserQuestionPayload,
	extractAntigravityUserQuestionResolution,
} from "../../../src/commands/antigravity-user-question-payload-extraction";

const nativeSessionId = "b43775e5-a1c6-4187-82d5-743570eac61f";

describe("Antigravity ask_question 载荷与结局纯函数提取", () => {
	it("解析单选与多选（is_multi_select）纯字符串选项并生成稳定调用身份", () => {
		const single = extractAntigravityUserQuestionPayload({
			stepIndex: 12,
			toolCallIndex: 1,
			nativeConversationSessionId: nativeSessionId,
			toolInput: {
				questions: [
					{
						question: "选择发布方式",
						options: ["(Recommended) 渐进灰度", "全量切换"],
					},
				],
			},
		});
		expect(single).not.toBeNull();
		expect(single?.decisionSourceId).toBe(
			buildAntigravityUserQuestionDecisionSourceId({
				nativeConversationSessionId: nativeSessionId,
				stepIndex: 12,
				toolCallIndex: 1,
			}),
		);
		expect(buildAntigravityUserQuestionCallId(12, 1)).toBe("step:12:tool:1");
		expect(single?.allowsFreeformAnswer).toBe(true);
		expect(single?.multiSelect).toBe(false);
		expect(single?.options.map((option) => option.label)).toEqual(["(Recommended) 渐进灰度", "全量切换"]);
		expect(single?.orderedQuestions[0]?.selectionMode).toBe("single");

		const multi = extractAntigravityUserQuestionPayload({
			stepIndex: 20,
			toolCallIndex: 0,
			nativeConversationSessionId: nativeSessionId,
			toolInput: {
				questions: [
					{
						question: "需要开启哪些检查？",
						is_multi_select: true,
						options: ["类型检查, 静态格式化", "单测", "集成测试"],
					},
					{
						question: "是否同步更新文档？",
						options: ["是", "否"],
					},
				],
			},
		});
		expect(multi?.options).toEqual([]);
		expect(multi?.orderedQuestions).toHaveLength(2);
		expect(multi?.orderedQuestions[0]?.selectionMode).toBe("multiple");
		expect(multi?.orderedQuestions[1]?.selectionMode).toBe("single");
		expect(multi?.questionMarkdown).toContain("1. 需要开启哪些检查？");
		expect(multi?.questionMarkdown).toContain("2. 是否同步更新文档？");
	});

	it("残缺或非法 questions 返回 null，不补录半截问题", () => {
		expect(
			extractAntigravityUserQuestionPayload({
				stepIndex: 5,
				toolCallIndex: 0,
				toolInput: { questions: [] },
			}),
		).toBeNull();
		expect(
			extractAntigravityUserQuestionPayload({
				stepIndex: 5,
				toolCallIndex: 0,
				toolInput: {
					questions: [
						{ question: "有效问题", options: ["A"] },
						{ question: "   ", options: ["B"] },
					],
				},
			}),
		).toBeNull();
	});

	it("解析 DONE 步骤的 Completed At、A1/A2 多行回答与多选逗号拼接", () => {
		const payload = extractAntigravityUserQuestionPayload({
			stepIndex: 73,
			toolCallIndex: 0,
			nativeConversationSessionId: nativeSessionId,
			toolInput: {
				questions: [
					{
						question: "第一问",
						is_multi_select: true,
						options: ["选项一, 含逗号", "选项二"],
					},
					{
						question: "第二问",
						options: ["是", "否"],
					},
				],
			},
		});
		if (!payload) throw new Error("expected payload");
		const extracted = extractAntigravityUserQuestionResolution({
			payload,
			stepStatus: "DONE",
			stepContent: [
				"Created At: 2026-12-16T03:55:35+08:00",
				"Completed At: 2026-12-16T04:13:04+08:00",
				"Duration: 17m28s",
				"A1: 选项一, 含逗号, 补充说明",
				"A2: 第一行自由回答",
				"A1: 这里是自由文本里的字面量，不能错切回 A1",
				"第二行续写",
			].join("\n"),
			fallbackResolvedAtMs: 1_000,
		});
		expect(extracted).not.toBeNull();
		expect(extracted?.resolvedAt).toBe(Date.parse("2026-12-16T04:13:04+08:00"));
		expect(extracted?.resolution.sourceAgentId).toBe("antigravity");
		expect(extracted?.resolution.resolutionKind).toBe("answered_in_agent_terminal");
		expect(extracted?.resolution.answersForQuestions).toEqual([
			{ questionText: "第一问", answerText: "选项一, 含逗号, 补充说明", notesText: null },
			{
				questionText: "第二问",
				answerText: "第一行自由回答\nA1: 这里是自由文本里的字面量，不能错切回 A1\n第二行续写",
				notesText: null,
			},
		]);
	});

	it("CANCELED 归类为 interrupted_without_answer，ERROR 归类为 failed_without_answer，RUNNING 返回 null", () => {
		const payload = extractAntigravityUserQuestionPayload({
			stepIndex: 40,
			toolCallIndex: 0,
			nativeConversationSessionId: nativeSessionId,
			toolInput: {
				questions: [{ question: "继续吗？", options: ["继续", "暂停"] }],
			},
		});
		if (!payload) throw new Error("expected payload");

		const canceled = extractAntigravityUserQuestionResolution({
			payload,
			stepStatus: "CANCELED",
			stepContent: "Created At: 2026-12-16T10:00:00Z\nStep was canceled",
			fallbackResolvedAtMs: 2_000,
		});
		expect(canceled?.resolution.resolutionKind).toBe("interrupted_without_answer");
		expect(canceled?.resolvedAt).toBe(2_000);

		const failed = extractAntigravityUserQuestionResolution({
			payload,
			stepStatus: "ERROR",
			stepContent: "Tool failed",
			fallbackResolvedAtMs: 3_000,
		});
		expect(failed?.resolution.resolutionKind).toBe("failed_without_answer");

		expect(
			extractAntigravityUserQuestionResolution({
				payload,
				stepStatus: "RUNNING",
				stepContent: "",
			}),
		).toBeNull();
	});
});
