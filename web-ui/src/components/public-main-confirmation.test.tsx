import { KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME } from "@runtime-kanban-web-ui-page-load-request-origin-nonce";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationCenter } from "@/components/notification-center";
import {
	reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime,
	resetKanbanWebUiPageLoadRequestOriginNonceStoreForTests,
} from "@/runtime/kanban-web-ui-page-load-request-origin-nonce-store";
import type { PublicMainConfirmation, RuntimeProjectSummary } from "@/runtime/types";

const issue = vi.fn();
const list = vi.fn();
const decide = vi.fn();
// 保留浏览器实际的 nonce 签发、独立 HTTP 和跨实例路由，只替换网络边界。
const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(String(input), "http://kanban.test");
	const headers = new Headers(init?.headers);
	const result = (data: unknown) => Response.json({ result: { data } });
	if (url.pathname.endsWith("runtime.issueKanbanWebUiPageLoadRequestOriginNonce"))
		return result({ kanbanWebUiPageLoadIssuedRequestOriginNonce: await issue() });
	if (init?.method !== "POST" || url.searchParams.has("batch")) throw new Error("确认接口须独立 POST");
	if (headers.get(KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME) !== "page-nonce")
		throw new Error("缺少已签发的页面 nonce");
	const workspaceId = headers.get("x-kanban-workspace-id");
	if (url.pathname.endsWith("workspace.listPublicMainConfirmations")) return result(await list(workspaceId));
	if (url.pathname.endsWith("workspace.decidePublicMainConfirmation"))
		return result(await decide(workspaceId, JSON.parse(String(init.body))));
	throw new Error("未预期的请求");
});
vi.mock("@/components/notification-log-dialog", () => ({ NotificationLogDialog: () => null }));
vi.mock("@/hooks/use-review-ready-notifications", () => ({ resolveReviewReadyNotificationTitle: () => "普通通知" }));

const local: RuntimeProjectSummary = {
	id: "repo",
	path: "/repo",
	name: "项目",
	availability: { status: "available" },
	taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
	inProgressTaskDetails: [],
	crossProjectTaskSwitcherEntries: [],
	publicMainConfirmationRevision: "v1",
};
const peer: NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]> = {
	persistentKanbanInstanceId: "peer",
	grantedPermissionLevel: "act_as_user",
	displayName: "电脑",
	reachabilityStatus: "reachable",
	lastSuccessfulReadAtEpochMs: 1,
	peerProtocolVersionCompatible: true,
};
const remote = { ...local, id: "peer~repo", owningPeerKanbanInstance: peer };
const first: PublicMainConfirmation = {
	taskId: "card",
	id: "first",
	approval: "range",
	count: 3,
	createdAt: 1,
	base: "a".repeat(40),
	candidate: "b".repeat(40),
	target: "https://example.com/repo",
	commits: ["界面", "测试", "文档"].map((title, index) => ({
		sha: String(index).repeat(40),
		title,
		author: "示例作者",
	})),
};
const second = { ...first, id: "second", taskId: "another", approval: "other" };

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((accept, fail) => {
		resolve = accept;
		reject = fail;
	});
	return { promise, resolve, reject };
}

describe("公开推送确认", () => {
	let container: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		vi.useFakeTimers();
		resetKanbanWebUiPageLoadRequestOriginNonceStoreForTests();
		transport.mockClear();
		issue.mockReset().mockResolvedValue("page-nonce");
		vi.stubGlobal("fetch", transport);
		list.mockReset().mockResolvedValue([first]);
		decide.mockReset().mockResolvedValue(true);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetKanbanWebUiPageLoadRequestOriginNonceStoreForTests();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});
	const render = async (projects: RuntimeProjectSummary[] = [remote]) => {
		await act(async () =>
			root.render(
				<NotificationCenter
					projects={projects}
					panelGroups={[]}
					allGroups={[]}
					unreadCount={0}
					allEntriesSortedByTriggeredAtDescending={[]}
					onFocusTask={vi.fn()}
					onMarkGroupVisited={vi.fn()}
					onMarkAllPanelGroupsVisited={vi.fn()}
					onMarkAllHistoryGroupsVisited={vi.fn()}
					onClearAll={vi.fn()}
				/>,
			),
		);
	};
	const dialog = () => document.querySelector('[role="dialog"]');
	const click = async (label: string) => {
		const button = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent?.includes(label) || button.getAttribute("aria-label") === label,
		);
		if (!button) throw new Error(`缺少按键 ${label}`);
		await act(async () => button.click());
	};

	it("首帧与页面 nonce 签发并发时等签发完成，跨实例读取和确认各用独立请求", async () => {
		const pending = deferred<string>();
		issue.mockReturnValueOnce(pending.promise);
		const startup = reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime();
		await render();
		expect(transport).toHaveBeenCalledTimes(1);
		await act(async () => {
			pending.resolve("page-nonce");
			await startup;
		});
		expect(issue).toHaveBeenCalledTimes(1);
		expect(list).toHaveBeenCalledWith("peer~repo");
		await click("确认推送");
		expect(decide).toHaveBeenCalledWith("peer~repo", { id: "first", approval: "range", approved: true });
		expect(transport).toHaveBeenCalledTimes(3);
	});

	it("页面 nonce 签发期间撤权时不再拉取", async () => {
		const pending = deferred<string>();
		issue.mockReturnValueOnce(pending.promise);
		await render();
		await render([]);
		await act(async () => pending.resolve("page-nonce"));
		expect(transport).toHaveBeenCalledTimes(1);
		expect(list).not.toHaveBeenCalled();
	});

	it("决定等候重签 nonce 时撤权，不再发出决定或展示提交明细", async () => {
		await render();
		const pending = deferred<string>();
		issue.mockReturnValueOnce(pending.promise);
		const reconnect = reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime();
		await click("确认推送");
		await render([{ ...remote, owningPeerKanbanInstance: { ...peer, grantedPermissionLevel: "read" } }]);
		await act(async () => {
			pending.resolve("page-nonce");
			await reconnect;
		});
		expect(decide).not.toHaveBeenCalled();
		expect(dialog()?.textContent).not.toContain("示例作者");
		expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("未能确认操作结果");
		await click("关闭");
		expect(dialog()).toBeNull();
	});

	it.each([-3_600_000, 3_600_000])(
		"设备时钟偏差 %i 毫秒也从本机收到起计时，通知可重开并只提交一次",
		async (offset) => {
			list.mockResolvedValue([{ ...first, createdAt: Date.now() + offset }]);
			await render();
			expect(dialog()?.textContent).toContain("3 个提交");
			expect(dialog()?.textContent).toContain("示例作者");
			expect(dialog()?.textContent).toContain("界面");
			expect(dialog()?.textContent).toContain("111111111111");
			act(() => vi.advanceTimersByTime(59_999));
			expect(dialog()).not.toBeNull();
			act(() => vi.advanceTimersByTime(1));
			expect(dialog()).toBeNull();
			expect(decide).not.toHaveBeenCalled();
			await click("1 条未读通知");
			await click("待确认公开推送");
			act(() => vi.advanceTimersByTime(60_001));
			await click("确认推送");
			expect(decide).toHaveBeenCalledTimes(1);
			expect(decide).toHaveBeenCalledWith("peer~repo", { id: "first", approval: "range", approved: true });
			expect(dialog()).toBeNull();
			expect(document.querySelector('[aria-label="1 条未读通知"]')).toBeNull();
		},
	);

	it("本机多条可依次处理，收起后保留在独立置顶区域，过长列表明确提示截断", async () => {
		list.mockResolvedValue([{ ...first, count: 103 }, second]);
		await render([local]);
		expect(dialog()?.textContent).toContain("本机");
		expect(dialog()?.textContent).toContain("仅显示前 3 个提交");
		await click("稍后处理");
		expect(dialog()).toBeNull();
		await click("2 条未读通知");
		expect(document.querySelectorAll('section[aria-label="待确认公开推送"] button')).toHaveLength(2);
		await click("another");
		expect(dialog()?.textContent).toContain("another");
		await click("拒绝");
		expect(decide).toHaveBeenCalledWith("repo", { id: "second", approval: "other", approved: false });
		expect(dialog()).toBeNull();
		await click("1 条未读通知");
		await click("待确认公开推送");
		expect(dialog()?.textContent).toContain("card");
	});

	it.each([
		{ grantedPermissionLevel: "read" },
		{ grantedPermissionLevel: "operate" },
		{ reachabilityStatus: "unreachable" },
		{ peerProtocolVersionCompatible: false },
		{ peerProtocolVersionCompatible: null },
	] as const)("配对机失权或不可达时清空明细，不读取新版本 %o", async (change) => {
		await render();
		expect(dialog()).not.toBeNull();
		await render([{ ...remote, owningPeerKanbanInstance: { ...peer, ...change } }]);
		expect(dialog()).toBeNull();
		expect(document.querySelector('[aria-label="1 条未读通知"]')).toBeNull();
		expect(list).toHaveBeenCalledTimes(1);
		await render();
		expect(list).toHaveBeenCalledTimes(2);
	});

	it("无待办或项目不可用时不发查询，断线重新接入同版本也不采纳旧响应", async () => {
		await render([
			{ ...local, publicMainConfirmationRevision: undefined },
			{ ...remote, availability: { status: "unavailable", reason: "owning_peer_kanban_instance_unreachable" } },
		]);
		expect(list).not.toHaveBeenCalled();
		const old = deferred<PublicMainConfirmation[]>();
		list.mockReturnValueOnce(old.promise).mockResolvedValue([second]);
		await render();
		await render([]);
		await render();
		await act(async () => old.resolve([first]));
		expect(dialog()?.textContent).toContain("another");
		expect(list).toHaveBeenCalledTimes(2);
	});

	it("按项目和版本独立读取，慢响应不能覆盖新版本或影响其他项目", async () => {
		const old = deferred<PublicMainConfirmation[]>();
		list.mockReturnValueOnce(old.promise).mockResolvedValueOnce([first]).mockResolvedValueOnce([second]);
		await render([remote, local]);
		expect(dialog()?.textContent).toContain("本机");
		await click("稍后处理");
		await render([{ ...remote }, { ...local }]);
		expect(list).toHaveBeenCalledTimes(2);
		await render([{ ...remote, publicMainConfirmationRevision: "v2" }, local]);
		await act(async () => old.resolve([first]));
		expect(dialog()?.textContent).toContain("another");
		expect(list.mock.calls).toEqual([["peer~repo"], ["repo"], ["peer~repo"]]);
		await render([local]);
		expect(dialog()).toBeNull();
		await click("1 条未读通知");
		expect(document.body.textContent).toContain("本机");
	});

	it("同请求随项目版本更新沿用第一次接收时间", async () => {
		await render();
		act(() => vi.advanceTimersByTime(40_000));
		await render([{ ...remote, publicMainConfirmationRevision: "v2" }]);
		act(() => vi.advanceTimersByTime(20_001));
		expect(dialog()).toBeNull();
		expect(document.querySelector('[aria-label="1 条未读通知"]')).not.toBeNull();
	});

	it.each([false, true])("版本刷新时锁定既有弹窗，不批准其他项目或任务（手动打开 %s）", async (manual) => {
		const following = deferred<PublicMainConfirmation[]>();
		list.mockResolvedValueOnce([first]).mockResolvedValueOnce([second]).mockReturnValueOnce(following.promise);
		await render([remote, local]);
		if (manual) {
			await click("稍后处理");
			await click("2 条未读通知");
			await click("card");
		}
		const original = dialog();
		await render([{ ...remote, publicMainConfirmationRevision: "v2" }, local]);
		expect(dialog()).toBe(original);
		expect(dialog()?.textContent).toContain("card");
		expect(dialog()?.textContent).toContain("正在重新核对");
		await click("确认推送");
		expect(decide).not.toHaveBeenCalled();
		await act(async () => following.resolve([first, second]));
		expect(dialog()).toBe(original);
		expect(dialog()?.textContent).toContain("card");
		list.mockResolvedValueOnce([second]);
		await render([{ ...remote, publicMainConfirmationRevision: "v3" }, local]);
		expect(dialog()?.textContent).not.toContain("another");
		expect(dialog()?.textContent).toContain("请求已失效");
		await click("确认推送");
		expect(decide).not.toHaveBeenCalled();
		await click("关闭");
		expect(dialog()).toBeNull();
		await click("2 条未读通知");
		expect(document.querySelectorAll('section[aria-label="待确认公开推送"] button')).toHaveLength(2);
	});

	it("短暂断开和重连只隐藏提交明细，保留在途状态和失败反馈", async () => {
		const sending = deferred<boolean>();
		decide.mockReturnValueOnce(sending.promise);
		await render();
		await click("确认推送");
		await render([]);
		expect(dialog()?.textContent).toContain("正在提交决定");
		expect(dialog()?.textContent).not.toContain("示例作者");
		await render();
		expect(dialog()?.textContent).toContain("正在提交决定");
		await click("拒绝");
		expect(decide).toHaveBeenCalledTimes(1);
		await render([]);
		await act(async () => sending.reject(new Error("offline")));
		expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("未能确认操作结果");
		await render();
		await click("确认推送");
		expect(decide).toHaveBeenCalledTimes(2);
	});

	it("在途确认超过一分钟也不关闭、改选或重复提交，失败可重试", async () => {
		const sending = deferred<boolean>();
		decide.mockReturnValueOnce(sending.promise);
		await render();
		await click("确认推送");
		act(() => vi.advanceTimersByTime(60_001));
		await click("稍后处理");
		await click("Close");
		act(() => {
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		await click("拒绝");
		await click("确认推送");
		expect(decide).toHaveBeenCalledTimes(1);
		await act(async () => sending.reject(new Error("offline")));
		expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("未能确认操作结果");
		await click("确认推送");
		expect(decide).toHaveBeenCalledTimes(2);
		expect(dialog()).toBeNull();
	});

	it("已被其他设备处理时提示失效且禁止再次决定", async () => {
		decide.mockResolvedValue(false);
		await render();
		await click("确认推送");
		expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("已在其他设备处理");
		await click("拒绝");
		expect(decide).toHaveBeenCalledTimes(1);
		await click("关闭");
		expect(dialog()).toBeNull();
		expect(document.querySelector('[aria-label="1 条未读通知"]')).toBeNull();
	});

	it("同一帧连按只发一次决定，移除广播先到时清空明细并保留结果反馈", async () => {
		const sending = deferred<boolean>();
		decide.mockReturnValueOnce(sending.promise);
		await render();
		const approve = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "确认推送");
		await act(async () => {
			approve?.click();
			approve?.click();
		});
		expect(decide).toHaveBeenCalledTimes(1);
		await render([{ ...remote, publicMainConfirmationRevision: undefined }]);
		expect(dialog()?.textContent).not.toContain("示例作者");
		expect(dialog()?.textContent).toContain("正在提交决定");
		await act(async () => sending.resolve(false));
		expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("请求已失效");
		await click("关闭");
		expect(dialog()).toBeNull();
	});

	it("明细获取失败显示可手动重试的置顶入口，不轮询", async () => {
		list.mockRejectedValueOnce(new Error("offline"));
		await render();
		act(() => vi.advanceTimersByTime(120_000));
		expect(list).toHaveBeenCalledTimes(1);
		await click("1 条未读通知");
		await click("读取失败，重试");
		expect(dialog()?.textContent).toContain("card");
	});
});
