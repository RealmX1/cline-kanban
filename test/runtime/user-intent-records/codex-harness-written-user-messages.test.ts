import { expect, it } from "vitest";
import { parseUserInputsWithSessionContextCore } from "../../../src/user-intent-records/kanban-host-access";
import {
	classifySessionUserInputs,
	type DeliveryRecordForClassification,
	type SessionClassificationContext,
} from "../../../src/user-intent-records/utterance-collection";

const SESSION = "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";

function jsonl(records: unknown[]): string {
	return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}
function userMessage(id: string, text: string, timestamp: string): unknown {
	return {
		timestamp,
		type: "response_item",
		payload: { type: "message", role: "user", id, content: [{ type: "input_text", text }] },
	};
}
const SESSION_META = {
	timestamp: "2026-11-20T10:00:00.000Z",
	type: "session_meta",
	payload: { id: SESSION, cwd: "/workspace/example" },
};

function context(deliveries: DeliveryRecordForClassification[] = []): SessionClassificationContext {
	return {
		device: "device-a",
		agent: "codex",
		nativeSessionId: SESSION,
		transcriptPath: "/fixture/rollout.jsonl",
		kanbanTask: { workspaceId: "ws", taskId: "t0001", taskCreatedAt: 1, conversationSessionId: "t0001" },
		deliveries,
		taskCreatedByHumanUser: false,
		earliestDeliveryRegisteredAt: "2026-11-01T00:00:00.000Z",
		harnessMarksPastedContent: false,
		rejectUtteranceText: () => null,
		redactionPolicyVersion: "test",
		collectedAt: "2026-11-20T12:00:00.000Z",
	};
}

it("Codex 把技能名展开成的技能正文不是用户的话；用户自己写的那句照收", () => {
	const parsed = parseUserInputsWithSessionContextCore(
		"codex",
		jsonl([
			SESSION_META,
			userMessage("msg_a", "提交后 $example-skill", "2026-11-20T10:00:10.000Z"),
			userMessage(
				"msg_b",
				"<skill>\n<name>example-skill</name>\n<path>/workspace/skills/example/SKILL.md</path>\n步骤一：先跑检查。\n</skill>",
				"2026-11-20T10:00:10.000Z",
			),
		]),
		"/fixture/rollout.jsonl",
	);
	const result = classifySessionUserInputs(parsed?.inputs ?? [], context());
	expect(result.utterances.map((utterance) => utterance.text)).toEqual(["提交后 $example-skill"]);
	expect(result.excludedCounts).toEqual({ harness_expanded_content: 1 });
});

it.each(["response_item", "event_msg"])(
	"Codex 双写技能展开消息（%s 在前）时，去重后仍保留原生消息 ID 和展开标记",
	(first) => {
		const timestamp = "2026-11-20T10:00:10.000Z";
		const text =
			"<skill>\n<name>example-skill</name>\n<path>/workspace/skills/example/SKILL.md</path>\n步骤一。\n</skill>";
		const response = userMessage("msg_skill", text, timestamp);
		const event = { timestamp, type: "event_msg", payload: { type: "user_message", message: text } };
		const messages = first === "response_item" ? [response, event] : [event, response];
		const parsed = parseUserInputsWithSessionContextCore(
			"codex",
			jsonl([SESSION_META, ...messages]),
			"/fixture/rollout.jsonl",
		);
		expect(parsed?.inputs).toMatchObject([{ kind: "prompt", messageId: "msg_skill", harnessExpanded: true }]);
	},
);

it("Codex 异步提问的作答收成逐题的回答：选了给出的选项算选择，自己写的算附言", () => {
	const reply = (entries: { answer: string; question: string; index: number }[]) =>
		`<send_user_message_question_reply>\n${JSON.stringify(
			entries.map((entry) => ({
				answer: entry.answer,
				question: entry.question,
				questionItemId: JSON.stringify(["request_user_input_async", "call_1", entry.index]),
			})),
		)}\n</send_user_message_question_reply>`;
	const parsed = parseUserInputsWithSessionContextCore(
		"codex",
		jsonl([
			SESSION_META,
			{
				timestamp: "2026-11-20T10:01:00.000Z",
				type: "response_item",
				payload: {
					type: "function_call",
					name: "request_user_input_async",
					call_id: "call_1",
					arguments: JSON.stringify({
						questions: [
							{ title: "导出用哪种方式？", options: ["流式", "分页"] },
							{ title: "默认每页多少条？", options: ["五十", "一百"] },
							{ title: "备注？" },
						],
					}),
				},
			},
			userMessage(
				"msg_a",
				reply([{ answer: "分页", question: "导出用哪种方式？", index: 0 }]),
				"2026-11-20T10:02:00.000Z",
			),
			userMessage(
				"msg_b",
				reply([
					{ answer: "两百，页面上能改", question: "默认每页多少条？", index: 1 },
					{ answer: "按月", question: "备注？", index: 2 },
					{ answer: "流式", question: "不相符的题面？", index: 0 },
				]),
				"2026-11-20T10:02:05.000Z",
			),
		]),
		"/fixture/rollout.jsonl",
	);
	const result = classifySessionUserInputs(parsed?.inputs ?? [], context());
	expect(
		result.utterances.map((utterance) => [
			utterance.kind,
			utterance.channel,
			utterance.messageId,
			utterance.question,
		]),
	).toEqual([
		[
			"option_answer",
			"structured_question",
			"call_1/q1",
			{ text: "导出用哪种方式？", header: null, options: ["流式", "分页"], selected: ["分页"], note: null },
		],
		[
			"option_answer",
			"structured_question",
			"call_1/q2",
			{
				text: "默认每页多少条？",
				header: null,
				options: ["五十", "一百"],
				selected: [],
				note: "两百，页面上能改",
			},
		],
		[
			"option_answer",
			"structured_question",
			"call_1/q3",
			{ text: "备注？", header: null, options: [], selected: [], note: "按月" },
		],
	]);
	expect(result.excludedCounts).toEqual({ option_answer_without_question: 1 });
	// 程序包的那层 JSON 不进原话正文。
	expect(result.utterances.some((utterance) => utterance.text.includes("send_user_message_question_reply"))).toBe(
		false,
	);
});

it("以计划模式启动的卡：登记的正文前面多一个斜杠命令，转录里没有，照样对得上", () => {
	const body = "## 目标\n把导出改成分页，默认每页五十条。";
	const parsed = parseUserInputsWithSessionContextCore(
		"codex",
		jsonl([SESSION_META, userMessage("msg_a", body, "2026-11-20T10:00:10.000Z")]),
		"/fixture/rollout.jsonl",
	);
	const startup: DeliveryRecordForClassification = {
		messageType: "session_startup",
		isComposedReviewComments: false,
		normalizedBody: `/plan ${body}`,
		registeredAt: "2026-11-20T10:00:05.000Z",
	};
	const byAgent = classifySessionUserInputs(parsed?.inputs ?? [], context([startup]));
	expect(byAgent.utterances).toEqual([]);
	expect(byAgent.excludedCounts).toEqual({ task_created_by_agent: 1 });
	const byUser = classifySessionUserInputs(parsed?.inputs ?? [], {
		...context([startup]),
		taskCreatedByHumanUser: true,
	});
	expect(byUser.utterances.map((utterance) => [utterance.channel, utterance.text])).toEqual([
		["kanban_task_creation", body],
	]);
	// 斜杠命令后面的正文对不上时不算。
	const other = classifySessionUserInputs(parsed?.inputs ?? [], {
		...context([{ ...startup, normalizedBody: "/plan ## 目标\n另一件完全不同的事情，与导出无关。" }]),
	});
	expect(other.utterances.map((utterance) => utterance.channel)).toEqual(["terminal"]);
});
