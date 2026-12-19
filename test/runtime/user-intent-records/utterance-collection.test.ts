import { expect, it } from "vitest";
import {
	classifySessionUserInputs,
	type DeliveryRecordForClassification,
	type ParsedUserInput,
	type SessionClassificationContext,
} from "../../../src/user-intent-records/utterance-collection";
import { verifyQuoteAgainstUtterance } from "../../../src/user-intent-records/utterance-index";

const REGISTRY_START = "2026-11-10T00:00:00.000Z";

function context(overrides: Partial<SessionClassificationContext> = {}): SessionClassificationContext {
	return {
		device: "device-a",
		agent: "claude",
		nativeSessionId: "11111111-1111-4111-8111-111111111111",
		transcriptPath: "/fixture/transcript.jsonl",
		kanbanTask: { workspaceId: "ws", taskId: "t0001", taskCreatedAt: 1, conversationSessionId: "t0001" },
		deliveries: [],
		taskCreatedByHumanUser: false,
		earliestDeliveryRegisteredAt: REGISTRY_START,
		harnessMarksPastedContent: true,
		rejectUtteranceText: () => null,
		redactionPolicyVersion: "test",
		collectedAt: "2026-11-20T00:00:00.000Z",
		...overrides,
	};
}

function prompt(overrides: Partial<Extract<ParsedUserInput, { kind: "prompt" }>> & { text: string }): ParsedUserInput {
	return {
		kind: "prompt",
		variant: "typed",
		messageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		utteredAt: "2026-11-20T10:00:00.000Z",
		segments: null,
		midTurn: false,
		declaredProgrammatic: false,
		harnessExpanded: false,
		startLine: 1,
		...overrides,
	};
}

function delivery(
	overrides: Partial<DeliveryRecordForClassification> & { normalizedBody: string },
): DeliveryRecordForClassification {
	return {
		messageType: "programmatic_injection",
		isComposedReviewComments: false,
		registeredAt: "2026-11-20T09:59:50.000Z",
		...overrides,
	};
}

const PROGRAM_BODY = "来自编排任务：请汇报当前进度，并列出阻塞项。";

it("终端键入的消息整条收为键入档；回合中途发的标出渠道", () => {
	const result = classifySessionUserInputs(
		[
			prompt({ text: "表名改用复数。" }),
			prompt({ text: "索引先不建。", messageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", midTurn: true }),
		],
		context(),
	);
	expect(result.utterances.map((utterance) => [utterance.text, utterance.channel, utterance.spans])).toEqual([
		["表名改用复数。", "terminal", []],
		["索引先不建。", "terminal_mid_turn", []],
	]);
	expect(result.utterances[0]?.utteranceId).toBe(
		"claude:11111111-1111-4111-8111-111111111111#aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	);
});

it("程序写的排队消息对得上投递登记：整条不收，即使登记的是投递失败", () => {
	const result = classifySessionUserInputs(
		[
			prompt({
				text: PROGRAM_BODY,
				midTurn: true,
				segments: [{ origin: "pasted_content_block", text: PROGRAM_BODY }],
			}),
		],
		context({ deliveries: [delivery({ normalizedBody: PROGRAM_BODY })] }),
	);
	expect(result.utterances).toEqual([]);
	expect(result.excludedCounts).toEqual({ matched_program_delivery: 1 });
});

it("用户键入的一句和一段程序消息合在一条里：只收用户那句，程序那段不能当引文", () => {
	const typed = "先别动数据库。";
	const text = `${typed}${PROGRAM_BODY}`;
	const result = classifySessionUserInputs(
		[
			prompt({
				text,
				segments: [
					{ origin: "typed", text: typed },
					{ origin: "pasted_content_block", text: PROGRAM_BODY },
				],
			}),
		],
		context({ deliveries: [delivery({ normalizedBody: PROGRAM_BODY })] }),
	);
	const utterance = result.utterances[0] ?? null;
	expect(utterance?.spans).toEqual([{ start: typed.length, end: text.length, kind: "program_delivered" }]);
	expect(verifyQuoteAgainstUtterance(utterance, typed)).toMatchObject({ verified: true, grade: "typed" });
	expect(verifyQuoteAgainstUtterance(utterance, "请汇报当前进度")).toMatchObject({
		verified: false,
		failure: "quote_overlaps_program_delivered_content",
	});
});

it("从看板输入栏发的多行消息：虽然整条是粘贴块，对上「人写的消息」登记后算键入档", () => {
	const body = "第一行要求。\n第二行要求。";
	const result = classifySessionUserInputs(
		[prompt({ text: body, segments: [{ origin: "pasted_content_block", text: body }] })],
		context({ deliveries: [delivery({ messageType: "human_message", normalizedBody: body })] }),
	);
	const utterance = result.utterances[0] ?? null;
	expect(utterance?.channel).toBe("kanban_page_message");
	expect(utterance?.spans).toEqual([]);
	expect(verifyQuoteAgainstUtterance(utterance, body)).toMatchObject({
		verified: true,
		grade: "typed",
		isWholeUtterance: true,
	});
});

it("评审意见是看板把代码和用户评论拼成的：收，但整条在粘贴或拼成档", () => {
	const body = "src/example.ts:12 | allowAutomaticPublish = true\n> 删除这条规则";
	const result = classifySessionUserInputs(
		[prompt({ text: body, segments: [{ origin: "pasted_content_block", text: body }] })],
		context({
			deliveries: [delivery({ messageType: "human_message", isComposedReviewComments: true, normalizedBody: body })],
		}),
	);
	const utterance = result.utterances[0] ?? null;
	expect(utterance?.channel).toBe("kanban_review_comments");
	expect(verifyQuoteAgainstUtterance(utterance, "allowAutomaticPublish = true")).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
	});
});

it("用户自己贴进终端的长答复（没有登记）：能当引文，落在粘贴或拼成档", () => {
	const pasted = "这是我用听写写好的一长段答复，里面定了三件事。";
	const result = classifySessionUserInputs(
		[
			prompt({
				text: `补充：${pasted}`,
				segments: [
					{ origin: "typed", text: "补充：" },
					{ origin: "pasted_content_block", text: pasted },
				],
			}),
			prompt({
				text: pasted,
				messageId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
				segments: [{ origin: "pasted_content_block", text: pasted }],
			}),
		],
		context(),
	);
	expect(result.utterances).toHaveLength(2);
	expect(verifyQuoteAgainstUtterance(result.utterances[0] ?? null, "定了三件事")).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
	});
	expect(verifyQuoteAgainstUtterance(result.utterances[0] ?? null, "补充：")).toMatchObject({ grade: "typed" });
	expect(verifyQuoteAgainstUtterance(result.utterances[1] ?? null, pasted)).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
		isWholeUtterance: true,
	});
});

it("整条都是粘贴块、对不上登记、又早于最早一条投递登记：来历不明，不收", () => {
	const body = "一条看不出是谁写的整条粘贴消息。";
	const input = prompt({
		text: body,
		utteredAt: "2026-11-01T00:00:00.000Z",
		segments: [{ origin: "pasted_content_block", text: body }],
	});
	expect(classifySessionUserInputs([input], context()).excludedCounts).toEqual({
		origin_unknown_before_delivery_registry: 1,
	});
	// 同一时间键入的消息有正面证据，照收。
	expect(
		classifySessionUserInputs([{ ...input, segments: null } as ParsedUserInput], context()).utterances,
	).toHaveLength(1);
	// 标不出粘贴的 harness：登记覆盖之前的消息分不清键入和程序投递，不收；覆盖之后的收。
	const withoutPasteMarks = context({ agent: "codex", harnessMarksPastedContent: false });
	expect(
		classifySessionUserInputs([{ ...input, segments: null } as ParsedUserInput], withoutPasteMarks).utterances,
	).toEqual([]);
	expect(classifySessionUserInputs([prompt({ text: body })], withoutPasteMarks).utterances).toHaveLength(1);
});

it("建卡时的首条消息：建卡人是用户才收；自带程序声明的、谈额度的都不收", () => {
	const body = "## 目标\n把导出改成流式。";
	const startup = [delivery({ messageType: "session_startup", normalizedBody: body })];
	const byAgent = classifySessionUserInputs([prompt({ text: body })], context({ deliveries: startup }));
	expect(byAgent.excludedCounts).toEqual({ task_created_by_agent: 1 });
	const byUser = classifySessionUserInputs(
		[prompt({ text: body })],
		context({ deliveries: startup, taskCreatedByHumanUser: true }),
	);
	expect(byUser.utterances[0]?.channel).toBe("kanban_task_creation");
	expect(
		classifySessionUserInputs([prompt({ text: "自带声明的程序消息", declaredProgrammatic: true })], context())
			.excludedCounts,
	).toEqual({ declared_programmatic: 1 });
	expect(
		classifySessionUserInputs(
			[prompt({ text: "一句谈额度的话" })],
			context({ rejectUtteranceText: (text) => (text.includes("额度") ? "含额度信息" : null) }),
		).excludedCounts,
	).toEqual({ contains_quota_information: 1 });
});

it("很短的程序正文只在整条消息就是它时才算对上；登记时间离得太远的不算", () => {
	const short = [delivery({ normalizedBody: "继续" })];
	const sentence = classifySessionUserInputs(
		[prompt({ text: "先继续做导出，别的放一放。" })],
		context({ deliveries: short }),
	);
	expect(sentence.utterances[0]?.spans).toEqual([]);
	expect(classifySessionUserInputs([prompt({ text: "继续" })], context({ deliveries: short })).utterances).toEqual([]);
	const stale = [delivery({ normalizedBody: PROGRAM_BODY, registeredAt: "2026-11-12T00:00:00.000Z" })];
	expect(
		classifySessionUserInputs([prompt({ text: PROGRAM_BODY })], context({ deliveries: stale })).utterances,
	).toHaveLength(1);
});

it("选项作答：正文是用户选的选项和备注，题面另存；同一会话两次相同的短答各有出处", () => {
	const result = classifySessionUserInputs(
		[
			{
				kind: "option_answer",
				messageId: "toolu_fixture_1",
				utteredAt: "2026-11-20T11:00:00.000Z",
				question: {
					text: "D-ab2c@1 采用哪种做法？",
					header: "做法",
					options: ["流式", "分页"],
					selected: ["流式"],
					note: "先不做压缩",
				},
				startLine: 9,
			},
		],
		context(),
	);
	expect(result.utterances[0]).toMatchObject({
		kind: "option_answer",
		channel: "structured_question",
		text: "流式\n先不做压缩",
		question: { selected: ["流式"] },
	});
	const codex = context({ agent: "codex", harnessMarksPastedContent: false });
	const twice = classifySessionUserInputs(
		[
			prompt({ text: "可", messageId: "line-2", utteredAt: "2026-11-20T10:00:00.000Z" }),
			prompt({ text: "可", messageId: "line-5", utteredAt: "2026-11-20T10:05:00.000Z" }),
		],
		codex,
	);
	expect(new Set(twice.utterances.map((utterance) => utterance.dedupKey)).size).toBe(2);
	expect(new Set(twice.utterances.map((utterance) => utterance.utteranceId)).size).toBe(2);
});
