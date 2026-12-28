import { TRPCClientError } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey } from "@/state/task-editor-peer-kanban-instance-creation-idempotency-key";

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
	it.each([false, true])("重试升级前未确认建卡按原键查回，不重发旧设置 enabled=%s", async (enabled) => {
		const project = `bbbbbbbbbbbb~retry${String(enabled)}`;
		const prefix = { prompt: "旧卡", baseRef: "main", startInPlanMode: true };
		const legacy = {
			...prefix,
			autoReviewEnabled: enabled,
			autoReviewMode: enabled ? ("pr" as const) : ("commit" as const),
			agentId: "codex" as const,
		};
		const previous = reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey(project, legacy);
		const requested = { ...prefix, agentId: "codex" as const };
		const key = reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey(project, requested);
		expect(key).toEqual({ ...previous, legacyFingerprint: true });
		client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query.mockResolvedValueOnce({
			found: true,
			taskId: "old01",
			createdBacklogTaskCard: null,
			taskIncarnationCreatedAtEpochMs: 1,
		});
		await expect(
			createBacklogTaskCardOnOwningPeerKanbanInstance(project, { ...key, requested }),
		).resolves.toMatchObject({ taskId: "old01" });
		expect(client.workspace.createBacklogTaskCardForPeerInstance.mutate).not.toHaveBeenCalled();
	});
	it("旧键未查到结果时保留原键，绝不重投", async () => {
		const project = "bbbbbbbbbbbb~unconfirmed";
		const legacy = { ...request.requested, autoReviewEnabled: false, autoReviewMode: "commit" as const };
		const key = reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey(project, legacy);
		client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query.mockResolvedValue({ found: false });
		const retry = () => reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey(project, request.requested);
		await expect(
			createBacklogTaskCardOnOwningPeerKanbanInstance(project, { ...retry(), requested: request.requested }),
		).rejects.toThrow("未重新提交");
		expect(retry().idempotencyKey).toBe(key.idempotencyKey);
		expect(client.workspace.createBacklogTaskCardForPeerInstance.mutate).not.toHaveBeenCalled();
	});
	it("多份旧请求无法唯一匹配时停止，保留原键供人工核对", () => {
		const project = "bbbbbbbbbbbb~ambiguous";
		const old = [true, false].map((enabled) => ({
			...request.requested,
			autoReviewEnabled: enabled,
			autoReviewMode: "pr" as const,
		}));
		const slot = "task-editor-pending-peer-instance-creation:bbbbbbbbbbbb~ambiguous:default";
		// 用两次独立的旧提交构造同槽的两条记录，避免新版匹配逻辑提前合并它们。
		const entries = old.flatMap((input) => {
			localStorage.removeItem(slot);
			reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey(project, input);
			return JSON.parse(localStorage.getItem(slot) ?? "[]") as unknown[];
		});
		expect(entries).toHaveLength(2);
		const original = JSON.stringify(entries);
		localStorage.setItem(slot, original);
		expect(() => reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey(project, request.requested)).toThrow(
			"多份旧建卡请求",
		);
		expect(localStorage.getItem(slot)).toBe(original);
	});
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

	it("参数类的确定性失败直接抛出，不对账也不重发", async () => {
		client.workspace.createBacklogTaskCardForPeerInstance.mutate.mockRejectedValueOnce(
			trpcErrorWithCode("BAD_REQUEST"),
		);
		await expect(createBacklogTaskCardOnOwningPeerKanbanInstance("bbbbbbbbbbbb~p", request)).rejects.toThrow();
		expect(client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query).not.toHaveBeenCalled();
		expect(client.workspace.createBacklogTaskCardForPeerInstance.mutate).toHaveBeenCalledTimes(1);
	});

	it("被拒（例如回执丢失后降成只读）时先按原键查：查到就是上次那张卡；查不到照原样报错，绝不重发", async () => {
		client.workspace.createBacklogTaskCardForPeerInstance.mutate.mockRejectedValueOnce(
			trpcErrorWithCode("FORBIDDEN"),
		);
		client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query.mockResolvedValueOnce({
			found: true,
			taskId: "rem03",
			taskIncarnationCreatedAtEpochMs: 7,
			createdBacklogTaskCard: null,
		});
		await expect(createBacklogTaskCardOnOwningPeerKanbanInstance("bbbbbbbbbbbb~p", request)).resolves.toMatchObject({
			taskId: "rem03",
			createdByEarlierRequestWithSameIdempotencyKey: true,
		});

		client.workspace.createBacklogTaskCardForPeerInstance.mutate.mockRejectedValueOnce(
			trpcErrorWithCode("FORBIDDEN"),
		);
		client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query.mockResolvedValueOnce({ found: false });
		await expect(createBacklogTaskCardOnOwningPeerKanbanInstance("bbbbbbbbbbbb~p", request)).rejects.toThrow(
			"FORBIDDEN",
		);
		expect(client.workspace.createBacklogTaskCardForPeerInstance.mutate).toHaveBeenCalledTimes(2);
	});

	it("结果未确认、按原键也查不到时：报错里保留「可能已经建好」，不让人以为请求没到", async () => {
		client.workspace.createBacklogTaskCardForPeerInstance.mutate.mockRejectedValueOnce(
			trpcErrorWithCode("BAD_GATEWAY"),
		);
		client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query.mockRejectedValueOnce(
			trpcErrorWithCode("SERVICE_UNAVAILABLE"),
		);
		await expect(createBacklogTaskCardOnOwningPeerKanbanInstance("bbbbbbbbbbbb~p", request)).rejects.toThrow(
			"可能已经建好",
		);
		expect(client.workspace.createBacklogTaskCardForPeerInstance.mutate).toHaveBeenCalledTimes(1);
	});
});
