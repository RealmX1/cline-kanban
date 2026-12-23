import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialBar, useTrialMessageGuard } from "./trial";

const rpc = vi.hoisted(() => ({ status: vi.fn(), act: vi.fn(), renew: vi.fn(async () => null) }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ chiefTrial: { status: { mutate: rpc.status }, act: { mutate: rpc.act } } }),
}));
vi.mock("@/components/cockpit/entry", () => ({ cockpitClient: rpc.renew }));
const target = {
	taskId: "hidden-work-number",
	workspaceId: "studio",
	taskCreatedAtEpochMs: 102030,
	conversationSessionId: "primary",
	taskTitle: "样书校对",
};
function Task() {
	const guard = useTrialMessageGuard(target);
	return (
		<>
			<button type="button" disabled={guard.blocked}>
				发送
			</button>
			{guard.notice}
		</>
	);
}
let div: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const paused = {
	mode: "paused",
	revision: "private-revision",
	stopRevision: "stop-when-pending",
	title: "样书校对",
	createdAt: 102030,
	ticket: "session-preview",
	basis: "只看标题",
	busy: false,
	reports: [],
	deliveries: [],
	candidate: "还未核对",
};
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	div = document.createElement("div");
	document.body.append(div);
	root = createRoot(div);
	rpc.status.mockResolvedValue(paused);
});
afterEach(() => {
	act(() => root.unmount());
	div.remove();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});
function button(name: string) {
	const b = [...div.querySelectorAll("button")].find((btn) => btn.textContent === name);
	if (!b) throw Error(`缺少按钮 ${name}`);
	return b;
}
it("默认没有试用控制项", async () => {
	rpc.status.mockResolvedValue(null);
	await act(async () => root.render(<TrialBar />));
	expect(div.textContent).toBe("");
	expect(rpc.act).not.toHaveBeenCalled();
});
it("只问答用普通状态说明，其他首启拒绝保留原有提示", async () => {
	const chat = { ...paused, mode: "chat", ticket: undefined, basis: undefined };
	rpc.status.mockResolvedValue({ ...chat, questionsOnly: true });
	await act(async () => root.render(<TrialBar expanded />));
	expect(div.querySelector('[role="status"]')?.textContent).toBe("现在只能问答，还不能派活");
	expect(div.querySelector(".text-status-orange")).toBeNull();
	expect(div.textContent).not.toMatch(/确认并开始|重新确认/);
	const reason = "首启情况未核实，不能重复启动。";
	rpc.status.mockResolvedValue({ ...chat, reason });
	await act(async () => {
		window.dispatchEvent(new Event("chief-trial-changed"));
	});
	expect(div.querySelector(".text-status-orange")?.textContent).toBe(reason);
	expect(div.textContent).not.toContain("现在只能问答");
});
it("宿主未连接也展示暂停，一次确认只提交当前预览，未展示授权标识", async () => {
	await act(async () => root.render(<TrialBar />));
	expect(div.textContent).toContain("试用已暂停，需要你重新确认");
	expect(div.textContent).toContain("样书校对");
	expect(div.textContent).toContain("不会重发旧消息");
	expect(div.innerHTML).not.toMatch(/session-preview|private-revision|hidden-work-number/);
	const active = { ...paused, mode: "active", ticket: undefined };
	rpc.act.mockResolvedValue(active);
	rpc.status.mockResolvedValue(active);
	await act(async () => button("重新确认").click());
	expect(rpc.act).toHaveBeenCalledTimes(1);
	expect(rpc.act.mock.calls[0]?.[0]).toEqual({ action: "sign", revision: paused.revision, ticket: paused.ticket });
	expect(div.textContent).toContain("全局 Agent 正在跟进");
	expect(button("紧急停写").disabled).toBe(false);
	expect(button("结束试用").disabled).toBe(false);
});
it("任务页直接拿回原卡，全局 Agent 离线时，恢复发送并列出冻结消息", async () => {
	await act(async () => root.render(<Task />));
	expect(rpc.status.mock.calls[0]?.[0].target).toEqual({
		taskId: target.taskId,
		workspaceId: target.workspaceId,
		taskCreatedAtEpochMs: target.taskCreatedAtEpochMs,
	});
	expect(button("发送").disabled).toBe(true);
	expect(div.textContent).toContain("这张卡由全局 Agent 管理。要直接给执行卡发消息，请先结束试用");
	rpc.act.mockResolvedValue({
		...paused,
		mode: "ended",
		ticket: undefined,
		deliveries: ["未送出，已取消 · 补标页码", "结果未知，已冻结 · 核对日期"],
	});
	rpc.status.mockResolvedValue({
		...paused,
		mode: "ended",
		ticket: undefined,
		deliveries: ["未送出，已取消 · 补标页码", "结果未知，已冻结 · 核对日期"],
	});
	await act(async () => button("结束试用").click());
	expect(rpc.act.mock.calls[0]?.[0].action).toBe("end");
	expect(rpc.act.mock.calls[0]?.[0].revision).toBe("stop-when-pending");
	expect(rpc.act.mock.calls[0]?.[0].ticket).toBeUndefined();
	expect(button("发送").disabled).toBe(false);
	expect(div.textContent).toContain("核对日期");
	expect(div.textContent).toContain("补标页码");
	rpc.status.mockResolvedValue(null);
	await act(async () => {
		window.dispatchEvent(new Event("focus"));
	});
	expect(div.textContent).not.toContain("核对日期");
});
it("重签响应丢失只重查状态，不自动重签或重发消息", async () => {
	await act(async () => root.render(<TrialBar />));
	rpc.act.mockRejectedValue(new Error("失联"));
	await act(async () => button("重新确认").click());
	expect(rpc.act).toHaveBeenCalledTimes(1);
	expect(rpc.status.mock.calls.length).toBeGreaterThan(1);
	expect(button("结束试用").disabled).toBe(false);
});
it("暂停且撤权待核实时只给重试停写和归还，不能提前重签", async () => {
	rpc.status.mockResolvedValue({ ...paused, ticket: undefined, retryFreeze: true });
	await act(async () => root.render(<TrialBar />));
	expect(button("重试停写").disabled).toBe(false);
	expect(button("结束试用").disabled).toBe(false);
	expect(div.textContent).not.toContain("重新确认并开始");
	expect([...div.querySelectorAll("button")].some((b) => b.textContent === "重新确认")).toBe(false);
});
it("结束响应丢失后直接读回普通可用状态和冻结清单，不重投", async () => {
	await act(async () => root.render(<Task />));
	rpc.act.mockRejectedValue(new Error("断网"));
	rpc.status.mockResolvedValue({
		...paused,
		ticket: undefined,
		mode: "ended",
		deliveries: ["结果未知，已冻结 · 核对日期"],
	});
	await act(async () => button("结束试用").click());
	expect(rpc.act).toHaveBeenCalledTimes(1);
	expect(button("发送").disabled).toBe(false);
	expect(div.textContent).toContain("核对日期");
});
it("同页断网后收到会话过期，仍能续取本人页面凭据并显示暂停", async () => {
	rpc.status
		.mockResolvedValueOnce({ ...paused, mode: "active", ticket: undefined })
		.mockRejectedValueOnce(Error("disconnected"))
		.mockRejectedValueOnce({ data: { code: "FORBIDDEN" } })
		.mockResolvedValue(paused);
	await act(async () => root.render(<TrialBar />));
	expect(div.textContent).toContain("正在跟进");
	await act(async () => {
		window.dispatchEvent(new Event("online"));
	});
	await act(async () => {
		window.dispatchEvent(new Event("focus"));
	});
	expect(rpc.renew).toHaveBeenCalledWith(true);
	expect(div.textContent).toContain("试用已暂停，需要你重新确认");
	expect(rpc.act).not.toHaveBeenCalled();
});
