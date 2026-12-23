import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import { loadTaskConversationHistoryPage } from "../../../src/agent-session-history/task-conversation-history-page";
import { advanceAgentWorkProgress } from "../../../src/core/agent-work-progress";
import type {
	RuntimeTaskChatMessage,
	RuntimeTaskConversationHistoryPageResponse,
} from "../../../src/core/api-contract";
import type { WorkspaceEvidence } from "../../../src/core/task-evidence-search-contract";
import {
	listWorkspaceIndexEntries,
	readRegisteredWorkspaceBoardAndSessionsReadOnly,
} from "../../../src/state/workspace-state";
import { createWorkspaceEvidenceSearch } from "../../../src/task-indexing-support/workspace-evidence-search";

vi.mock("../../../src/state/workspace-state", () => ({
	listWorkspaceIndexEntries: vi.fn(),
	readRegisteredWorkspaceBoardAndSessionsReadOnly: vi.fn(),
}));
vi.mock("../../../src/agent-session-history/task-conversation-history-page", () => ({
	loadTaskConversationHistoryPage: vi.fn(),
}));
vi.mock("../../../src/task-indexing-support/workspace-decision-evidence", () => ({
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
