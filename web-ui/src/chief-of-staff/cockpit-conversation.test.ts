import { TRPCClientError } from "@trpc/client";
import { afterEach, expect, it, vi } from "vitest";
import { conversationAt, cockpitConversationTransport as transport } from "./cockpit-conversation";
import { BrowserAccessLost, RejectedInput, StaleReference } from "./conversation-panel";

const api = vi.hoisted(() => ({
	snapshot: vi.fn(),
	forward: vi.fn(),
	wait: vi.fn(),
	send: vi.fn(),
	act: vi.fn(),
	issue: vi.fn(),
	read: vi.fn(() => "nonce"),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		cockpit: { forward: { mutate: api.forward } },
		chiefTrial: { act: { mutate: api.act } },
		chiefConversation: {
			snapshot: { mutate: api.snapshot },
			waitForChange: { mutate: api.wait },
			send: { mutate: api.send },
		},
	}),
}));
vi.mock("@/runtime/kanban-web-ui-page-load-request-origin-nonce-store", () => ({
	reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime: api.issue,
	readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests: api.read,
}));
afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});
function failure(status: number) {
	return new TRPCClientError("status", { meta: { response: new Response(null, { status }) } });
}
it("来访浮窗仅转交文字、引用和语音来源，结果未知时只按原号读取", async () => {
	const remote = conversationAt("book");
	const input = {
		inputId: "question",
		inputEvidence: "typed" as const,
		text: "校对",
		voiceInput: { original: "校", composed: false },
		itemRef: { itemId: "cover", occurrenceId: "one", revision: "v" },
	};
	api.forward
		.mockResolvedValueOnce({ status: "unknown" })
		.mockResolvedValueOnce({ status: "ok", data: { startRevision: "v" } })
		.mockResolvedValueOnce({ status: "old" });
	await expect(remote.send(input)).rejects.toThrow("未确认");
	await expect(remote.snapshot(input.inputId)).rejects.toMatchObject({ reason: "off", revision: "v" });
	await expect(remote.start?.("v")).rejects.toMatchObject({ reason: "old" });
	expect(api.forward.mock.calls.map(([arg]) => arg)).toEqual([
		{ owner: "book", request: { name: "conversationSend", input } },
		{ owner: "book", request: { name: "conversationSnapshot", input: { inputId: "question" } } },
		{ owner: "book", request: { name: "conversationStart", input: { revision: "v" } } },
	]);
	expect(remote.decideChange).toBeUndefined();
	expect(remote.reconsider).toBeUndefined();
	expect(api.act).not.toHaveBeenCalled();
});
it("运行时重启先恢复本机页面会话，再取 nonce，只补查原输入号", async () => {
	const restore = vi.fn(async () => Response.json({ required: false, authenticated: true }));
	vi.stubGlobal("fetch", restore);
	api.snapshot.mockRejectedValueOnce(failure(403)).mockResolvedValueOnce(null);
	expect(await transport.snapshot("input")).toBeNull();
	expect(restore).toHaveBeenCalledTimes(1);
	expect(api.issue).toHaveBeenCalledTimes(1);
	expect(api.snapshot.mock.calls).toEqual([[{ inputId: "input" }], [{ inputId: "input" }]]);
	const signal = new AbortController().signal;
	api.wait.mockResolvedValueOnce("next");
	expect(await transport.wait("old", signal)).toBe("next");
	expect(api.wait).toHaveBeenCalledWith({ after: "old" }, { signal, context: { sendAsIndependentHttpRequest: true } });
});
it("口令撤权清空本人视图，网关暂不可用仍允许重连", async () => {
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockResolvedValueOnce(Response.json({ required: true, authenticated: false }))
			.mockResolvedValueOnce(new Response(null, { status: 503 })),
	);
	api.snapshot.mockRejectedValueOnce(failure(401)).mockRejectedValueOnce(failure(403));
	await expect(transport.snapshot()).rejects.toBeInstanceOf(BrowserAccessLost);
	await expect(transport.snapshot()).rejects.toThrow("暂时无法连接");
	expect(api.issue).not.toHaveBeenCalled();
});
it("发送失败不重投，区分失效引用和服务中断", async () => {
	const input = { inputId: "id", inputEvidence: "typed" as const, text: "内容" };
	const error = (code: string, message: string) => Object.assign(new TRPCClientError(message), { data: { code } });
	api.send
		.mockRejectedValueOnce(failure(401))
		.mockRejectedValueOnce(error("CONFLICT", "引用已失效"))
		.mockRejectedValueOnce(error("SERVICE_UNAVAILABLE", "暂停"));
	await expect(transport.send(input)).rejects.toBeInstanceOf(BrowserAccessLost);
	await expect(transport.send(input)).rejects.toBeInstanceOf(StaleReference);
	await expect(transport.send(input)).rejects.toBeInstanceOf(RejectedInput);
	expect(api.send).toHaveBeenCalledTimes(3);
	expect(api.issue).not.toHaveBeenCalled();
});
it("原话核对走试用入口，只传原输入号和版本，拒绝或失联不重投", async () => {
	const check = transport.reconsider;
	if (!check) throw Error("缺少核对入口");
	api.act
		.mockResolvedValueOnce({})
		.mockRejectedValueOnce(failure(403))
		.mockRejectedValueOnce(Object.assign(new TRPCClientError("内部详情"), { data: { code: "CONFLICT" } }))
		.mockRejectedValueOnce(Object.assign(new TRPCClientError("内部详情"), { data: { code: "PRECONDITION_FAILED" } }))
		.mockRejectedValueOnce(Error("断线"));
	await check("original", "first");
	expect(api.act.mock.calls[0]?.[0]).toEqual({ action: "reconsider", inputId: "original", revision: "first" });
	await expect(check("original", "first")).rejects.toBeInstanceOf(BrowserAccessLost);
	await expect(check("original", "first")).rejects.toThrow("正忙");
	await expect(check("original", "first")).rejects.toBeInstanceOf(StaleReference);
	await expect(check("original", "first")).rejects.toThrow("断线");
	expect(api.act).toHaveBeenCalledTimes(5);
	expect(api.issue).not.toHaveBeenCalled();
	expect(api.send).not.toHaveBeenCalled();
});
it.each(["confirmChange", "keepChange"] as const)("选择 %s 只回传原消息和选项标识，不带提案或原文", async (action) => {
	const decide = transport.decideChange;
	if (!decide) throw Error("缺少确认入口");
	const choice = { action, inputId: "original", revision: "version", selectionId: "selection" };
	const fromSnapshot = { ...choice, expected: "old", proposal: "加上色标。" };
	api.act
		.mockResolvedValueOnce({})
		.mockRejectedValueOnce(Object.assign(new TRPCClientError("诊断"), { data: { code: "PRECONDITION_FAILED" } }))
		.mockRejectedValueOnce(failure(403));
	await decide(fromSnapshot);
	await expect(decide(fromSnapshot)).rejects.toBeInstanceOf(StaleReference);
	await expect(decide(fromSnapshot)).rejects.toBeInstanceOf(BrowserAccessLost);
	expect(api.act.mock.calls.map(([input]) => input)).toEqual([choice, choice, choice]);
	expect(api.act.mock.calls[0]?.[1].context).toEqual({ sendAsIndependentHttpRequest: true });
	expect(api.send).not.toHaveBeenCalled();
	expect(api.issue).not.toHaveBeenCalled();
});

it("来访发送前已拒绝可继续编辑，本机登录失效与配对拒绝分别提示", async () => {
	const remote = conversationAt("book");
	const input = { inputId: "test", text: "校对", inputEvidence: "typed" as const };
	for (const status of ["disabled", "denied", "old", "offline", "incompatible"]) {
		api.forward.mockResolvedValueOnce({ status });
		await expect(remote.send(input)).rejects.toBeInstanceOf(RejectedInput);
	}
	api.forward.mockResolvedValueOnce({ status: "bad_input", reason: "请清空语音草稿后手动输入。" });
	await expect(remote.send(input)).rejects.toThrow("语音草稿");
	api.forward.mockRejectedValueOnce(failure(403)).mockRejectedValueOnce(failure(401));
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ authenticated: false })),
	);
	await expect(remote.send(input)).rejects.toBeInstanceOf(BrowserAccessLost);
	await expect(remote.snapshot()).rejects.toBeInstanceOf(BrowserAccessLost);
	api.forward.mockResolvedValueOnce({ status: "denied" });
	await expect(remote.snapshot()).rejects.toMatchObject({ reason: "denied" });
});
