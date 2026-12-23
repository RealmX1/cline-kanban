import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	fetchTaskCreationOriginOfKanbanBoardCard,
	fetchTaskCreationSources,
} from "@/runtime/task-creation-origin-query";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		workUnit: { getTaskCreatorCategories: { query }, getTaskCreationOrigin: { query } },
	}),
}));

const VALID_RESPONSE = {
	taskCreationOrigin: {
		recordState: "not_recorded",
		notRecordedReason: "card_predates_relation_ledger_live_capture",
		unavailableReason: null,
		subjectKanbanBoardCard: null,
		createdAt: null,
		creator: null,
		creationKanbanInstance: null,
		derivationSource: null,
		derivationSourceConversationSession: null,
		creationOriginSource: null,
		migrationHistory: [],
		creationLedgerEventId: null,
	},
	owningKanbanInstance: null,
	readerPersistentKanbanInstanceId: null,
};

beforeEach(() => {
	query.mockReset();
});

describe("fetchTaskCreationOriginOfKanbanBoardCard（10d58）", () => {
	it("形状合契约的应答原样交出", async () => {
		query.mockResolvedValue(VALID_RESPONSE);
		await expect(
			fetchTaskCreationOriginOfKanbanBoardCard({ projectId: "project-a", taskId: "c0001" }),
		).resolves.toMatchObject({ taskCreationOriginReadOutcome: "read", response: VALID_RESPONSE });
	});

	it("形状不合契约的应答（例如转发改写坏了迁移来历）收成读失败，不抛错", async () => {
		query.mockResolvedValue({
			...VALID_RESPONSE,
			taskCreationOrigin: { ...VALID_RESPONSE.taskCreationOrigin, migrationHistory: [{ migrationKind: "?" }] },
		});
		await expect(
			fetchTaskCreationOriginOfKanbanBoardCard({ projectId: "bbbbbbbbbbbb~cline-kanban", taskId: "c0001" }),
		).resolves.toMatchObject({ taskCreationOriginReadOutcome: "read_failed" });
	});

	it("传输失败也收成读失败", async () => {
		query.mockRejectedValue(new Error("offline"));
		await expect(
			fetchTaskCreationOriginOfKanbanBoardCard({ projectId: "project-a", taskId: "c0001" }),
		).resolves.toEqual({ taskCreationOriginReadOutcome: "read_failed", failureMessage: "offline" });
	});
});

describe("fetchTaskCreationSources", () => {
	const tasks = ["a", "b", "c"].map((taskId) => ({ taskId, createdAt: 1000 }));
	const signal = new AbortController().signal;
	it("优先使用新版的来源序列，旧设备只提供手动判定", async () => {
		const matches = [true, false, null];
		const sources = ["manual", "system", null];
		query.mockResolvedValueOnce({ matches, sources }).mockResolvedValueOnce({ matches });
		await expect(fetchTaskCreationSources("peer~a", tasks, signal)).resolves.toEqual(sources);
		await expect(fetchTaskCreationSources("peer~a", tasks, signal)).resolves.toEqual([
			"manual",
			"legacy_non_manual",
			null,
		]);
	});
	it("新版设备的额外枚举仅影响对应卡，保留可识别的来源", async () => {
		query.mockResolvedValueOnce({
			matches: [true, false, false],
			sources: ["manual", "future_agent", "sidebar_agent"],
		});
		await expect(fetchTaskCreationSources("a", tasks, signal)).resolves.toEqual([
			"manual",
			"legacy_non_manual",
			"sidebar_agent",
		]);
	});
	it("旧角标数组不能作为七类来源，提示更新设备", async () => {
		query.mockResolvedValueOnce(["human_user", null, null]);
		await expect(fetchTaskCreationSources("peer~a", tasks, signal)).rejects.toThrow("尚不支持");
		expect(query).toHaveBeenCalledWith({ tasks, includeSources: true }, expect.objectContaining({ signal }));
	});
	it("拒绝顺序无法对应的短应答", async () => {
		query.mockResolvedValueOnce({ matches: [true, false, null], sources: ["manual"] });
		await expect(fetchTaskCreationSources("a", tasks, signal)).rejects.toThrow("数量不符");
	});
});
