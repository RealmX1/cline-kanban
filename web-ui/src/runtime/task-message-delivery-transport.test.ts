import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type TaskMessageDeliveryRequest,
	taskMessageDeliveryTransport,
} from "@/runtime/task-message-delivery-transport";
import type { RuntimeQueuedTaskPromptDeliveryProjection } from "@/runtime/types";

const runtime = vi.hoisted(() => ({
	sendTaskChatMessage: { mutate: vi.fn() },
	cancelTaskChatDelivery: { mutate: vi.fn() },
	mutateTaskPromptDeliveryQueue: { mutate: vi.fn() },
	getTaskPromptDeliveryQueue: { query: vi.fn() },
	getTaskPromptDeliveryHistory: { query: vi.fn() },
}));
vi.mock("@/runtime/trpc-client", () => ({ getRuntimeTrpcClient: () => ({ runtime }) }));
const pushed = vi.hoisted(() => ({ projections: [] as unknown[] }));
vi.mock("@/stores/queued-task-prompt-delivery-projection-store", () => ({
	getQueuedTaskPromptDeliveryProjectionsForTask: () => pushed.projections,
	isQueuedTaskPromptDeliveryProjectionStoreOwnedByWorkspace: () => true,
	observeQueuedTaskPromptDeliveryProjectionWrites: () => () => {},
}));

const request: TaskMessageDeliveryRequest = {
	key: { workspaceId: "ws", taskId: "t", taskCreatedAtEpochMs: 1, conversationSessionId: "t" },
	deliveryRequestId: "m1",
	text: "正文",
	submittedAtEpochMs: Date.now(),
	wasAccepted: true,
};
const projection = (deliveryState: string) =>
	({ queueEntryId: "m1", deliveryState }) as unknown as RuntimeQueuedTaskPromptDeliveryProjection;
const queueWith = (...entries: unknown[]) => ({ ok: true, queue: {}, projectedEntriesByTaskId: { t: entries } });

beforeEach(() => {
	for (const procedure of Object.values(runtime)) for (const mock of Object.values(procedure)) mock.mockReset();
	pushed.projections = [];
});

describe("投递状态与撤回结果的判定", () => {
	it("触限暂扣时说真正的原因，不说「等待 agent 结束当前回合」", async () => {
		pushed.projections = [
			{
				...projection("queued"),
				dispatchBlockReason: "agent_still_generating",
				agentTurnFailureDeliveryHold: { failureType: "rate_limit" },
			},
		];
		expect(await taskMessageDeliveryTransport.readStatus(request, { trustPushedProgress: true })).toMatchObject({
			status: "in_progress",
			description: expect.stringContaining("用量限额"),
		});
	});

	it("本轮已投递过一条时说明要等下一轮，不说「即将发出」", async () => {
		pushed.projections = [
			{
				...projection("queued"),
				dispatchBlockReason: null,
				waitsForNextAgentTurnAfterEarlierDeliveryAttempt: true,
			},
		];
		expect(await taskMessageDeliveryTransport.readStatus(request, { trustPushedProgress: true })).toMatchObject({
			status: "in_progress",
			description: expect.stringContaining("等 agent 再完成一轮后按顺序继续发送"),
		});
	});

	it.each(["无法区分终端界面提示和未发送的草稿，消息没有写入。", undefined])(
		"争用优先显示回执详情，旧队列用中文兜底（%s）",
		async (failureNote) => {
			pushed.projections = [
				{
					...projection("settled_failed"),
					lastDeliveryFailureNote: "The terminal input box held unsent text that could not be set aside.",
					managedDelivery: {
						messageType: "human_message",
						deliveryStrategy: "immediate",
						sourceLabel: null,
						imageAttachmentCount: 0,
						terminalDeliveryReceipt: {
							status: "delivery_failed",
							reason: "terminal_input_box_contended_but_unstashable",
							failureNote,
						},
					},
				},
			];
			expect(await taskMessageDeliveryTransport.readStatus(request, { trustPushedProgress: true })).toEqual({
				status: "not_delivered",
				reason: failureNote ?? "无法安全写入终端输入框，消息没有写入",
			});
		},
	);

	it.each([
		{ label: "条目已标成取消", response: queueWith(projection("cancelled")), expected: "cancelled" },
		{ label: "条目已不在热记录里", response: queueWith(), expected: "unconfirmed" },
		{
			label: "条目还在交给会话的途中",
			response: queueWith(projection("handed_to_transport")),
			expected: "unconfirmed",
		},
		{ label: "条目已送达", response: queueWith(projection("settled_delivered")), expected: "already_delivered" },
		{
			label: "写入前拦下，条目稍后才更新",
			response: {
				...queueWith(projection("handed_to_transport")),
				inFlightDeliveryCancelResult: "cancelled_before_delivery",
			},
			expected: "cancelled",
		},
		{
			label: "来不及拦",
			response: {
				...queueWith(projection("handed_to_transport")),
				inFlightDeliveryCancelResult: "already_delivered",
			},
			expected: "already_delivered",
		},
	])("撤回排队消息：$label", async ({ response, expected }) => {
		runtime.mutateTaskPromptDeliveryQueue.mutate.mockResolvedValue(response);
		expect(await taskMessageDeliveryTransport.cancel(request, "after_agent_turn")).toBe(expected);
	});

	it("推送里还没有结论时可以要求直接问所属实例；推送已有结论就不多问", async () => {
		pushed.projections = [projection("handed_to_transport")];
		runtime.getTaskPromptDeliveryQueue.query.mockResolvedValue(queueWith(projection("settled_delivered")));
		expect(await taskMessageDeliveryTransport.readStatus(request, { trustPushedProgress: true })).toMatchObject({
			status: "in_progress",
		});
		expect(runtime.getTaskPromptDeliveryQueue.query).not.toHaveBeenCalled();
		expect(await taskMessageDeliveryTransport.readStatus(request, { trustPushedProgress: false })).toEqual({
			status: "delivered",
		});
		pushed.projections = [projection("settled_delivered")];
		expect(await taskMessageDeliveryTransport.readStatus(request, { trustPushedProgress: false })).toEqual({
			status: "delivered",
		});
		expect(runtime.getTaskPromptDeliveryQueue.query).toHaveBeenCalledOnce();
	});

	it("没带投递标识的受理只对 /clear 算完成，其余仍要核对送达", async () => {
		runtime.sendTaskChatMessage.mutate.mockResolvedValue({ ok: true, summary: null });
		expect(await taskMessageDeliveryTransport.sendImmediately({ ...request, text: "/clear" })).toMatchObject({
			status: "delivered",
		});
		expect(await taskMessageDeliveryTransport.sendImmediately(request)).toMatchObject({ status: "accepted" });
	});

	it("归档里没有结论的记录不会再变，交给用户判断", async () => {
		runtime.getTaskPromptDeliveryQueue.query.mockResolvedValue(queueWith());
		runtime.getTaskPromptDeliveryHistory.query.mockResolvedValue({
			ok: true,
			entries: [{ archivedAt: Date.now(), projection: projection("handed_to_transport") }],
			nextCursor: null,
		});
		expect(await taskMessageDeliveryTransport.readStatus(request, { trustPushedProgress: true })).toMatchObject({
			status: "possibly_delivered",
		});
	});

	it("本机时钟比所属实例快时，仍翻到后面的归档页去找", async () => {
		const now = Date.now();
		runtime.getTaskPromptDeliveryQueue.query.mockResolvedValue(queueWith());
		runtime.getTaskPromptDeliveryHistory.query
			.mockResolvedValueOnce({
				ok: true,
				entries: [{ archivedAt: now - 300_000, projection: { queueEntryId: "later", deliveryState: "cancelled" } }],
				nextCursor: { beforeSettledAt: now - 300_000, beforeQueueEntryId: "later" },
			})
			.mockResolvedValueOnce({
				ok: true,
				entries: [{ archivedAt: now - 300_000, projection: projection("settled_delivered") }],
				nextCursor: null,
			});
		expect(
			await taskMessageDeliveryTransport.readStatus(
				{ ...request, submittedAtEpochMs: now, wasAccepted: false },
				{ trustPushedProgress: true },
			),
		).toEqual({ status: "delivered" });
	});

	it("代理以网页形式拒收过大的请求时算明确拒绝；代理暂时找不到运行时仍算没有答复", async () => {
		const proxyError = (status: number) =>
			new TRPCClientError(`HTTP ${status}`, { meta: { response: new Response("<html>", { status }) } });
		runtime.sendTaskChatMessage.mutate.mockRejectedValueOnce(proxyError(413));
		expect(await taskMessageDeliveryTransport.sendImmediately(request)).toMatchObject({ status: "refused" });
		runtime.sendTaskChatMessage.mutate.mockRejectedValueOnce(proxyError(404));
		expect(await taskMessageDeliveryTransport.sendImmediately(request)).toEqual({ status: "no_answer" });
	});
});
