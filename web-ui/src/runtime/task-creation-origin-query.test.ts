import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchTaskCreationOriginOfKanbanBoardCard } from "@/runtime/task-creation-origin-query";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ workUnit: { getTaskCreationOrigin: { query } } }),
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
