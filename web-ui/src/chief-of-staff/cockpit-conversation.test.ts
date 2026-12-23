import { TRPCClientError } from "@trpc/client";
import { afterEach, expect, it, vi } from "vitest";
import { cockpitConversationTransport as transport } from "./cockpit-conversation";
import { BrowserAccessLost, RejectedInput, StaleReference } from "./conversation-panel";

const api = vi.hoisted(() => ({
	snapshot: vi.fn(),
	wait: vi.fn(),
	send: vi.fn(),
	issue: vi.fn(),
	read: vi.fn(() => "nonce"),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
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
