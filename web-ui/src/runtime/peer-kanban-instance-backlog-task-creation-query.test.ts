import { TRPCClientError } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
	workspace: {
		createBacklogTaskCardForPeerInstance: { mutate: vi.fn() },
		getPeerInstanceOriginatedBacklogTaskCreationStatus: { query: vi.fn() },
	},
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => client,
	isRuntimeTrpcTransportFailure: (error: unknown) => error instanceof TRPCClientError && !error.shape,
}));

import { createBacklogTaskCardOnOwningPeerKanbanInstance } from "@/runtime/peer-kanban-instance-backlog-task-creation-query";

const request = {
	idempotencyKey: "web-ui-0000-1111",
	requested: { prompt: "p", startInPlanMode: false },
} as const;

function trpcErrorWithCode(code: string) {
	return TRPCClientError.from({ error: { message: code, code: -32603, data: { code } } });
}

afterEach(() => {
	vi.resetAllMocks();
});

describe("在另一台设备的项目里建卡（浏览器侧）", () => {
	it("结果未确认时先按原键查：查到就是那张卡，不再发第二次", async () => {
		client.workspace.createBacklogTaskCardForPeerInstance.mutate.mockRejectedValueOnce(
			trpcErrorWithCode("BAD_GATEWAY"),
		);
		client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query.mockResolvedValueOnce({
			found: true,
			taskId: "rem01",
			taskIncarnationCreatedAtEpochMs: 5,
			createdBacklogTaskCard: null,
		});
		await expect(createBacklogTaskCardOnOwningPeerKanbanInstance("bbbbbbbbbbbb~p", request)).resolves.toMatchObject({
			ok: true,
			taskId: "rem01",
			createdByEarlierRequestWithSameIdempotencyKey: true,
		});
		expect(client.workspace.createBacklogTaskCardForPeerInstance.mutate).toHaveBeenCalledTimes(1);
		expect(client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query).toHaveBeenCalledWith({
			idempotencyKey: request.idempotencyKey,
		});
	});

	it("查不到才用同一个请求再发一次", async () => {
		client.workspace.createBacklogTaskCardForPeerInstance.mutate
			.mockRejectedValueOnce(trpcErrorWithCode("GATEWAY_TIMEOUT"))
			.mockResolvedValueOnce({ ok: true, taskId: "rem02" });
		client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query.mockResolvedValueOnce({ found: false });
		await expect(createBacklogTaskCardOnOwningPeerKanbanInstance("bbbbbbbbbbbb~p", request)).resolves.toMatchObject({
			taskId: "rem02",
		});
		expect(client.workspace.createBacklogTaskCardForPeerInstance.mutate).toHaveBeenNthCalledWith(2, request);
	});

	it("确定性的失败（权限、参数）直接抛出，不对账也不重发", async () => {
		client.workspace.createBacklogTaskCardForPeerInstance.mutate.mockRejectedValueOnce(
			trpcErrorWithCode("FORBIDDEN"),
		);
		await expect(createBacklogTaskCardOnOwningPeerKanbanInstance("bbbbbbbbbbbb~p", request)).rejects.toThrow();
		expect(client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query).not.toHaveBeenCalled();
		expect(client.workspace.createBacklogTaskCardForPeerInstance.mutate).toHaveBeenCalledTimes(1);
	});
});
