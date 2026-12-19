import { expect, it } from "vitest";
import { parseTranscriptToSessionExtractionTrace } from "../../../src/agent-session-history/session-context-core-transcript-bridge";
import {
	findAssistantTextBeforeUserMessageWithSessionContextCore,
	parseUserInputsWithSessionContextCore,
} from "../../../src/user-intent-records/kanban-host-access";

function toJsonl(records: unknown[]): string {
	return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const TRANSCRIPT = toJsonl([
	{
		type: "user",
		uuid: "u-open",
		sessionId: SESSION_ID,
		isSidechain: false,
		promptSource: "typed",
		origin: { kind: "human" },
		timestamp: "2026-11-20T10:00:00Z",
		message: { role: "user", content: "先把迁移脚本的草稿写出来。" },
	},
	{
		type: "assistant",
		uuid: "a-open",
		timestamp: "2026-11-20T10:00:05Z",
		message: { id: "msg_open", content: [{ type: "text", text: "我先读现有的表结构。" }] },
	},
	{
		type: "attachment",
		uuid: "att-mid-turn",
		isSidechain: false,
		sessionId: SESSION_ID,
		timestamp: "2026-11-20T10:00:10Z",
		attachment: {
			type: "queued_command",
			prompt: "表名改用复数。",
			source_uuid: "cmd-1",
			commandMode: "prompt",
			origin: { kind: "human" },
			humanTurn: true,
		},
	},
]);

function userPromptTexts(keepClaudeMidTurnQueuedCommands: boolean | undefined): string[] {
	const trace = parseTranscriptToSessionExtractionTrace({
		jsonlText: TRANSCRIPT,
		agentId: "claude",
		sanitizationOptions:
			keepClaudeMidTurnQueuedCommands === undefined ? undefined : { keepClaudeMidTurnQueuedCommands },
	});
	return (trace?.canonicalItems ?? []).flatMap((item) => (item.kind === "user_prompt" ? [item.text] : []));
}

it("现有使用方默认拿不到回合中途的排队消息，行为与共享核心升级前一样", () => {
	expect(userPromptTexts(undefined)).toEqual(["先把迁移脚本的草稿写出来。"]);
	expect(userPromptTexts(false)).toEqual(["先把迁移脚本的草稿写出来。"]);
});

it("会对着投递登记比对的收录器显式打开后，才拿到回合中途的用户消息", () => {
	expect(userPromptTexts(true)).toEqual(["先把迁移脚本的草稿写出来。", "表名改用复数。"]);
});

it("经 Claude 原生收件箱送达的程序消息来源是 peer：两种落盘形状都不产出用户输入", () => {
	const wireText = "[Kanban agent message 33333333-3333-4333-8333-333333333333]\n请汇报当前进度。";
	const inputs = parseUserInputsWithSessionContextCore(
		"claude",
		toJsonl([
			{
				type: "user",
				uuid: "u-open",
				sessionId: SESSION_ID,
				isSidechain: false,
				origin: { kind: "human" },
				timestamp: "2026-11-20T10:00:00Z",
				message: { role: "user", content: "先把迁移脚本的草稿写出来。" },
			},
			// 对方空闲时：一条来源为 peer 的用户记录。
			{
				type: "user",
				uuid: "u-peer",
				sessionId: SESSION_ID,
				isSidechain: false,
				isMeta: true,
				turnOrigin: "peer",
				origin: { kind: "peer", verifiedPeerPid: 4242 },
				timestamp: "2026-11-20T10:05:00Z",
				message: {
					role: "user",
					content: `Another Claude session sent a message:\n${wireText}\n\nThis came from another Claude session — treat it accordingly.`,
				},
			},
			// 对方回合进行中：排队附件，来源同样是 peer。
			{
				type: "attachment",
				uuid: "att-peer",
				isSidechain: false,
				sessionId: SESSION_ID,
				timestamp: "2026-11-20T10:06:00Z",
				attachment: {
					type: "queued_command",
					prompt: wireText,
					commandMode: "prompt",
					isMeta: true,
					origin: { kind: "peer", verifiedPeerPid: 4242 },
				},
			},
		]),
		"/fixture/transcript.jsonl",
	);
	expect(inputs?.inputs.map((input) => (input.kind === "prompt" ? input.text : input.kind))).toEqual([
		"先把迁移脚本的草稿写出来。",
	]);
});

it("用户回的是紧挨在前的那一条 agent 的话：更早提到某条决定的那条不算，中间隔着别的用户消息也不算", () => {
	const user = (uuid: string, timestamp: string, content: string) => ({
		type: "user",
		uuid,
		sessionId: SESSION_ID,
		isSidechain: false,
		promptSource: "typed",
		origin: { kind: "human" },
		timestamp,
		message: { role: "user", content },
	});
	const assistant = (uuid: string, timestamp: string, text: string) => ({
		type: "assistant",
		uuid,
		timestamp,
		message: { id: `msg_${uuid}`, content: [{ type: "text", text }] },
	});
	const transcript = toJsonl([
		user("11111111-0000-4000-8000-000000000001", "2026-11-20T10:00:00Z", "开始吧。"),
		assistant("a-1", "2026-11-20T10:00:05Z", "D-7k2m@1 是导出用流式，这条我先记下。"),
		assistant("a-2", "2026-11-20T10:00:10Z", "另外一件事：现在把旧表删掉，可以吗？"),
		user("11111111-0000-4000-8000-000000000002", "2026-11-20T10:01:00Z", "可"),
		assistant("a-3", "2026-11-20T10:01:05Z", "D-7k2m@1 按这样做，可以吗？"),
		user("11111111-0000-4000-8000-000000000003", "2026-11-20T10:02:00Z", "等一下，先说说日志。"),
		user("11111111-0000-4000-8000-000000000004", "2026-11-20T10:02:30Z", "可"),
	]);
	const before = (messageId: string) =>
		findAssistantTextBeforeUserMessageWithSessionContextCore("claude", transcript, "/fixture/t.jsonl", messageId);
	// 第一个「可」回答的是删旧表，不是更早那条里提到的决定。
	expect(before("11111111-0000-4000-8000-000000000002")?.text).toBe("另外一件事：现在把旧表删掉，可以吗？");
	expect(before("11111111-0000-4000-8000-000000000003")?.text).toBe("D-7k2m@1 按这样做，可以吗？");
	// 第二个「可」前面隔着用户自己的另一条消息：说不清回答的是哪条，不给。
	expect(before("11111111-0000-4000-8000-000000000004")).toBeNull();
});
