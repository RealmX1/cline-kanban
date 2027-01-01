import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import { loadTaskConversationHistoryPage } from "../../../src/agent-session-history/task-conversation-history-page";
import { advanceAgentWorkProgress } from "../../../src/core/agent-work-progress";
import type {
	RuntimeTaskChatMessage,
	RuntimeTaskConversationHistoryPageResponse,
} from "../../../src/core/api-contract";
import type { WorkspaceEvidence } from "../../../src/core/task-evidence-search-contract";
import { sessionDeliveryRevision } from "../../../src/state/session-delivery-records";
import {
	listWorkspaceIndexEntries,
	readRegisteredWorkspaceBoardAndSessionsReadOnly,
} from "../../../src/state/workspace-state";
import { TaskEvidenceIndex } from "../../../src/task-indexing-support/task-evidence-index";
import { createDecisionReader } from "../../../src/task-indexing-support/workspace-decision-evidence";
import { createWorkspaceEvidenceSearch } from "../../../src/task-indexing-support/workspace-evidence-search";

vi.mock("../../../src/state/workspace-state", () => ({
	listWorkspaceIndexEntries: vi.fn(),
	readRegisteredWorkspaceBoardAndSessionsReadOnly: vi.fn(),
}));
vi.mock("../../../src/agent-session-history/task-conversation-history-page", () => ({
	loadTaskConversationHistoryPage: vi.fn(),
}));
vi.mock("../../../src/state/session-delivery-records", () => ({ sessionDeliveryRevision: vi.fn() }));
vi.mock("../../../src/task-indexing-support/workspace-decision-evidence", () => ({
	createDecisionReader: () => async () => null,
	mergeWorkspaceDecisions: async (
		_id: string,
		_cards: unknown,
		_sessions: unknown,
		_query: unknown,
		result: WorkspaceEvidence,
	) => result,
}));

const query = { query: "证据查询", includeToolOutput: false, limit: 5 };
const ids = ["a", "b", "c", "d", "e"];
const read = vi.mocked(loadTaskConversationHistoryPage);
function page(
	messages: RuntimeTaskChatMessage[],
	nextCursor: string | null = null,
): RuntimeTaskConversationHistoryPageResponse {
	return {
		availability: "available",
		messages,
		nextCursor,
		notice: null,
		snapshotHeadCursor: "head",
		provenanceRevision: "initial",
		deltaMode: "full_page",
	};
}
function workspace(count = 1) {
	const cards = ["abc12", "bcd23", "cde34"].slice(0, count).map((id) => ({
		id,
		title: "旧标题",
		prompt: "开工",
		createdAt: 1,
		updatedAt: 1,
		baseRef: "main",
		startInPlanMode: false,
	}));
	const sessions = Object.fromEntries(cards.map(({ id }) => [id, createDefaultAcpSummary(id, "claude")]));
	vi.mocked(readRegisteredWorkspaceBoardAndSessionsReadOnly).mockResolvedValue({
		kind: "projection",
		commitId: null,
		board: { columns: [{ id: "backlog", title: "Backlog", cards }] },
		sessions,
	});
	return { cards, sessions };
}
const evidence = page([{ id: "prompt", content: query.query, role: "user", createdAt: 1 }]);
let search: ReturnType<typeof createWorkspaceEvidenceSearch>;
beforeEach(() => {
	vi.mocked(sessionDeliveryRevision).mockReset().mockResolvedValue("initial");
	vi.mocked(listWorkspaceIndexEntries).mockResolvedValue(
		ids.map((workspaceId) => ({ workspaceId, repoPath: "/repo" })),
	);
	read.mockReset().mockResolvedValue(evidence);
	search = createWorkspaceEvidenceSearch(() => []);
});
afterEach(async () => {
	vi.restoreAllMocks();
	await search.close();
});

describe("项目会话证据索引", () => {
	it("不能把临时降级页当作下一次健康搜索的增量基线", async () => {
		workspace();
		read.mockResolvedValueOnce({ ...evidence, provenanceRevision: "degraded:initial" });
		await search("a", query);
		await search("a", query);
		expect(read.mock.calls[1]?.[0].request.afterSnapshotCursor).toBeUndefined();
	});
	it("只补来源也废弃该会话的旧游标，其他会话仍可复用", async () => {
		workspace(2);
		await search("a", query);
		vi.mocked(sessionDeliveryRevision).mockImplementation(async (_, id) => (id === "abc12" ? "late" : "initial"));
		read.mockImplementation(async ({ request }) => {
			if (request.taskConversationSessionId !== "abc12") return { ...page([]), deltaMode: "unchanged" };
			expect(request.afterSnapshotCursor).toBeUndefined();
			return page([
				{
					...evidence.messages[0],
					meta: {
						provenance: {
							author: "agent",
							initiator: "agent",
							method: "immediate",
							evidence: "resolved_agent",
						},
					},
				},
			]);
		});
		const result = await search("a", query);
		expect(result.reusedSessions).toBe(1);
		expect(result.hits.find((hit) => hit.taskId === "abc12")).toMatchObject({ kind: "discussion", author: "agent" });
		expect(result.hits.find((hit) => hit.taskId === "bcd23")).toMatchObject({ kind: "user_prompt" });
	});
	it("卡号筛选在读取原文与截取前生效，不清除其他会话缓存或混入已排除的命中", async () => {
		workspace(3);
		const one = await search("a", { ...query, taskFilter: { mode: "only", taskId: "bcd23" } });
		expect(one.cards).toBe(1);
		expect(one.sessions).toBe(1);
		expect(one.hits.map((hit) => hit.taskId)).toEqual(["bcd23"]);
		expect(read).toHaveBeenCalledTimes(1);
		const other = await search("a", { ...query, taskFilter: { mode: "exclude", taskId: "bcd23" } });
		expect(other.hits.map((hit) => hit.taskId).sort()).toEqual(["abc12", "cde34"]);
		expect(read).toHaveBeenCalledTimes(3);
		read.mockResolvedValue({ ...page([]), deltaMode: "unchanged" });
		const all = await search("a", query);
		expect(all.reusedSessions).toBe(3);
		expect(all.hits).toHaveLength(3);
		const missing = await search("a", { ...query, taskFilter: { mode: "only", taskId: "missing" } });
		expect(missing).toMatchObject({ cards: 0, sessions: 0, hits: [] });
	});
	it("两个常用项目可跨 15 分钟复用，批量和工具搜索不延长寿命或抢占名额，2 小时后回收", async () => {
		workspace();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const direct = { retain: true, readDecisions: createDecisionReader() };
		try {
			for (const id of ["a", "b", "c"]) await search(id, query, undefined, undefined, direct);
			await search("a", { ...query, includeToolOutput: true }, undefined, undefined, direct);
			await search("d", query);
			await vi.advanceTimersByTimeAsync(16 * 60000);
			read.mockImplementation(async ({ request }) =>
				request.afterSnapshotCursor ? { ...page([]), deltaMode: "unchanged" } : evidence,
			);
			for (const id of ["a", "d"]) expect((await search(id, query)).reusedSessions).toBe(0);
			for (const id of ["b", "c"]) expect((await search(id, query)).reusedSessions).toBe(1);
			expect((await search("a", { ...query, includeToolOutput: true })).reusedSessions).toBe(0);
			await vi.advanceTimersByTimeAsync(105 * 60000);
			expect((await search("c", query)).reusedSessions).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
	it("超出临时库空间预算时不保留额外索引，超大单库不会清空另一个项目", async () => {
		workspace();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const direct = { retain: true, readDecisions: createDecisionReader() };
		const bytes = vi.spyOn(TaskEvidenceIndex.prototype, "sizeBytes", "get").mockReturnValue(70 * 1024 * 1024);
		try {
			for (const id of ["a", "b"]) await search(id, query, undefined, undefined, direct);
			bytes.mockReturnValueOnce(150 * 1024 * 1024);
			await search("c", query, undefined, undefined, direct);
			await vi.advanceTimersByTimeAsync(20 * 60000);
			read.mockImplementation(async ({ request }) =>
				request.afterSnapshotCursor ? { ...page([]), deltaMode: "unchanged" } : evidence,
			);
			for (const id of ["a", "c"]) expect((await search(id, query)).reusedSessions).toBe(0);
			expect((await search("b", query)).reusedSessions).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});
	it("两个慢会话轮流超时也不会阻止第三条会话，单卡短符号和词项查询均可独立命中", async () => {
		workspace(3);
		const now = vi.spyOn(Date, "now").mockReturnValue(0);
		const slow = async () => {
			now.mockReturnValue(Date.now() + 101);
			return page([], "more");
		};
		read.mockImplementationOnce(slow).mockImplementationOnce(slow);
		for (const deadline of [100, 201]) expect((await search("a", query, deadline)).pendingSessions).toBe(3);
		read.mockResolvedValue(page([{ id: "msg", role: "user", createdAt: 2, content: "AI 查卡 #1 案例" }]));
		const result = await search("a", query, 500);
		const firstThree = read.mock.calls.slice(0, 3).map(([input]) => input.request.workspaceTaskId);
		expect(new Set(firstThree).size).toBe(3);
		expect(result.indexed).toBe(3);
		for (const q of ["#1", "AI", "查卡", "AI 案例"]) {
			const scoped = await search("a", { ...query, query: q, taskFilter: { mode: "only", taskId: "abc12" } }, 600);
			expect(scoped.hits.map((h) => h.taskId)).toEqual(["abc12"]);
		}
	});
	it("分页未读完的会话下一轮让出位置，未完成数只包括未处理的会话", async () => {
		workspace(2);
		const now = vi.spyOn(Date, "now").mockReturnValue(0);
		read.mockImplementationOnce(async () => {
			now.mockReturnValue(101);
			return page([], "more");
		});
		const result = await search("a", query, 100);
		expect(result.pendingSessions).toBe(2);
		const blocked = read.mock.calls[0][0].request.workspaceTaskId;
		now.mockReturnValue(102);
		expect((await search("a", query, 500)).pendingSessions).toBe(0);
		expect(read.mock.calls[1][0].request.workspaceTaskId).not.toBe(blocked);
	});
	it("已登记但未初始化的空项目可读，投影缺失仍拒绝", async () => {
		const snapshot = { commitId: null, board: null, sessions: {} };
		vi.mocked(readRegisteredWorkspaceBoardAndSessionsReadOnly)
			.mockResolvedValueOnce({ ...snapshot, kind: "uninitialized" })
			.mockResolvedValueOnce({ ...snapshot, kind: "projection" });
		expect(await search("a", query)).toMatchObject({ cards: 0, sessions: 0, indexed: 0, hits: [], gaps: [] });
		await expect(search("a", query)).rejects.toThrow("看板不可读");
	});
	it("标题和正文拆开的受限读数也不能进入概况", async () => {
		const { cards } = workspace();
		cards[0].title = "本周配额";
		cards[0].prompt = "示例测试 51%";
		read.mockResolvedValue(page([]));
		expect((await search("a", { ...query, query: "示例测试" })).hits).toEqual([]);
		expect((await search("a", { ...query, query: "abc12" })).hits[0]?.taskId).toBe("abc12");
	});
	it("取消后不再读取下一页，释放队列给后续查询", async () => {
		workspace();
		const abort = new AbortController();
		read.mockImplementationOnce(async () => {
			abort.abort();
			return page([], "next");
		});
		await expect(search("a", query, undefined, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
		expect(read).toHaveBeenCalledTimes(1);
		expect((await search("a", query)).hits[0]?.excerpt).toBe(query.query);
	});
	it("优先复核上轮已索引的结果，后续冷会话耗尽预算仍保留命中", async () => {
		workspace();
		await search("a", query);
		const { cards } = workspace(3);
		cards[0].title = "改名后";
		const deadline = Date.now() + 10000;
		const now = vi.spyOn(Date, "now").mockReturnValue(deadline - 1);
		read.mockImplementation(async ({ request }) => {
			if (request.afterSnapshotCursor) return { ...page([]), deltaMode: "unchanged" };
			now.mockReturnValue(deadline + 1);
			return page([]);
		});
		const result = await search("a", query, deadline);
		expect(result.hits[0]).toMatchObject({ taskId: "abc12", title: "改名后" });
		expect(result.indexed).toBe(2);
		expect(result.gaps).toContain("索引尚未完成，重试可继续");
	});
	it("空闲过期后释放匿名库，下次重新读取快照", async () => {
		workspace();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await search("a", query);
			await vi.advanceTimersByTimeAsync(16 * 60_000);
			await search("a", query);
			expect(read.mock.calls[1][0].request.afterSnapshotCursor).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});
	it("五个项目轮查复用快照，归属失效时不返回旧命中，关闭后拒绝继续查询", async () => {
		workspace();
		for (const id of ids) await search(id, query);
		read.mockResolvedValue({ ...page([]), deltaMode: "unchanged" });
		for (const id of ids) expect((await search(id, query)).hits).toHaveLength(1);
		expect(read.mock.calls.slice(ids.length).every(([input]) => input.request.afterSnapshotCursor === "head")).toBe(
			true,
		);
		read.mockResolvedValue({ ...page([]), availability: "unavailable", unavailabilityReason: "identity_mismatch" });
		const result = await search("a", query);
		expect(result.hits).toEqual([]);
		expect(result.indexed).toBe(0);
		expect(result.gaps).toContain("identity_mismatch × 1");
		await search.close();
		await expect(search("a", query)).rejects.toThrow("已关闭");
	});
	it("按已登记项目回退读取长问答，保留跨页关联并收录较早的进展", async () => {
		const { sessions } = workspace();
		const summary = sessions.abc12;
		for (const text of ["早先进展", "当前进展"]) {
			summary.agentWorkProgressEntries = advanceAgentWorkProgress(
				summary,
				{ progressEntryId: text, progressText: text, progressEntryOutcome: "completed" },
				text,
				100,
			);
		}
		read.mockImplementation(async ({ request, nativeHistoryScope }) => {
			if (nativeHistoryScope?.workspacePath !== "/repo" || request.detailLevel !== "full") return page([]);
			if (request.cursor)
				return page([
					{ role: "user", id: "u", createdAt: 1, content: "先问我" },
					{
						role: "tool",
						id: "call",
						createdAt: 2,
						content: "如何处理",
						meta: { toolRole: "call", toolName: "AskUserQuestion", toolCallId: "one" },
					},
				]);
			return page(
				[
					{
						role: "tool",
						id: "answer",
						createdAt: 3,
						content: "长回答".repeat(100) + query.query,
						meta: { toolRole: "result", toolCallId: "one" },
					},
				],
				"older",
			);
		});
		expect((await search("a", query)).hits[0]).toMatchObject({ messageId: "answer", kind: "user_question_answer" });
		expect((await search("a", { ...query, query: "早先进展" })).hits[0]).toMatchObject({ kind: "overview" });
	});
});
