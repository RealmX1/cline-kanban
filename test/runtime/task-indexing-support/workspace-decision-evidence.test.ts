import { expect, it, vi } from "vitest";
import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import {
	createDecisionReader,
	mergeWorkspaceDecisions,
} from "../../../src/task-indexing-support/workspace-decision-evidence";

const store = vi.hoisted(() => ({ read: vi.fn(), utterances: vi.fn() }));
vi.mock("../../../src/user-intent-records/records-storage", () => ({
	createRecordsStorage: () => ({}),
	resolveUserIntentRecordsRootDirectory: () => "/fixture",
	readJsonFileIfPresent: async () => ({ formatVersion: 1 }),
	USER_INTENT_RECORDS_FORMAT_VERSION: 1,
	recordsPaths: { formatVersion: () => "format", decisionChanges: () => "changes" },
	readRecordLines: store.read,
}));
it("同一次查询读一次决定台账，新查询不沿用旧投影", async () => {
	store.read.mockReset().mockResolvedValue({ records: [], unreadableLineCount: 0 });
	const read = createDecisionReader();
	await Promise.all([read(), read()]);
	expect(store.read).toHaveBeenCalledTimes(1);
	await createDecisionReader()();
	expect(store.read).toHaveBeenCalledTimes(2);
});
vi.mock("../../../src/user-intent-records/utterance-index", async (importOriginal) => ({
	...(await importOriginal<object>()),
	loadUtteranceIndex: store.utterances,
}));
it("只合并当前工作区、代次和原生身份仍匹配的已核验台账证据", async () => {
	const session = createDefaultAcpSummary("abc12", "codex");
	session.agentNativeConversationSessionIdentity = {
		nativeSessionId: "native",
		sourceAgentId: "codex",
		observedAt: 1,
		transcriptPath: "/fixture/session",
	};
	const card = {
		id: "abc12",
		title: "标题",
		prompt: "任务",
		createdAt: 1,
		updatedAt: 1,
		baseRef: "main",
		startInPlanMode: false,
	};
	const kanbanTask = { workspaceId: "local", taskId: card.id, conversationSessionId: card.id, taskCreatedAt: 1 };
	const u = {
		utteranceId: "u",
		kind: "typed",
		text: "选定全局样式",
		spans: [],
		messageId: "m",
		kanbanTask,
		device: "test",
		utteredAt: null,
		nativeSessionId: "native",
	};
	const record = {
		v: 1,
		recordType: "decision_version",
		decisionId: "D-test",
		version: 1,
		content: "选定全局样式",
		strength: "stated_on_its_own",
		reason: "first_issue",
		recordedAt: "2026-01-01T00:00:00Z",
		recordedBy: { workspaceId: "local", taskId: "abc12", conversationSessionId: "abc12" },
		quotes: [{ source: "utterance_index", quoteText: u.text, utteranceId: "u" }],
	};
	store.read.mockResolvedValue({ records: [record], unreadableLineCount: 0 });
	store.utterances.mockResolvedValue({ utterances: [u], unreadableLineCount: 0 });
	const run = async (id: string, query = "全局样式") =>
		mergeWorkspaceDecisions(
			id,
			[card],
			{ abc12: session },
			{ query, includeToolOutput: false, limit: 5 },
			{ gaps: [], hits: [], cards: 1, sessions: 1, indexed: 1 },
		);
	expect((await run("local")).hits[0]).toMatchObject({
		kind: "decision",
		messageId: "m",
		excerpt: expect.stringContaining("D-test@1"),
	});
	expect((await run("local", "有效")).hits).toEqual([]);
	const secondary = { ...card, id: "def34" };
	const otherSession = {
		...session,
		taskId: secondary.id,
		agentNativeConversationSessionIdentity: {
			...session.agentNativeConversationSessionIdentity,
			nativeSessionId: "native2",
		},
	};
	const second = {
		...u,
		utteranceId: "u2",
		messageId: "m2",
		nativeSessionId: "native2",
		kanbanTask: { ...u.kanbanTask, taskId: secondary.id, conversationSessionId: secondary.id },
	};
	const filtered = async (taskId: string, mode: "only" | "exclude") => {
		store.read.mockResolvedValueOnce({
			records: [
				{
					...record,
					quotes: [
						...record.quotes,
						{ source: "utterance_index", quoteText: second.text, utteranceId: second.utteranceId },
					],
				},
			],
			unreadableLineCount: 0,
		});
		store.utterances.mockResolvedValueOnce({ utterances: [u, second], unreadableLineCount: 0 });
		return mergeWorkspaceDecisions(
			"local",
			[card, secondary],
			{ abc12: session, def34: otherSession },
			{ query: "全局样式", taskFilter: { taskId, mode }, includeToolOutput: false, limit: 5 },
			{ cards: 1, sessions: 1, indexed: 1, hits: [], gaps: [] },
		);
	};
	expect((await filtered(card.id, "only")).hits[0]?.taskId).toBe(card.id);
	expect((await filtered(secondary.id, "exclude")).hits[0]?.taskId).toBe(card.id);
	expect((await filtered(card.id, "exclude")).hits).toEqual([]);
	secondary.createdAt = 2;
	expect((await filtered(card.id, "only")).hits).toEqual([]);
	store.read.mockResolvedValueOnce({ records: [record, { ...record, decisionId: "D-pair" }], unreadableLineCount: 0 });
	const decisions = (await run("local")).hits;
	expect(decisions.map((hit) => hit.excerpt).sort()).toEqual([
		"D-pair@1 · 有效 · 选定全局样式",
		"D-test@1 · 有效 · 选定全局样式",
	]);
	record.content = "改写全局样式";
	expect((await run("local")).hits).toEqual([]);
	expect((await run("local", "D-test@1")).hits[0].excerpt).toContain("未核对");
	record.content = u.text;
	expect((await run("other")).hits).toEqual([]);
	kanbanTask.taskCreatedAt = 2;
	expect((await run("local")).hits).toEqual([]);
	kanbanTask.taskCreatedAt = 1;
	store.utterances.mockResolvedValue({ utterances: [], unreadableLineCount: 0 });
	expect((await run("local")).hits).toEqual([]);
});
