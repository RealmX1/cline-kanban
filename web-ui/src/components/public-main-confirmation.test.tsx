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
const selection = vi.fn();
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
	if (url.pathname.endsWith("workspace.listPublicMainConfirmations")) {
		const page = JSON.parse(String(init.body));
		if (page.pageId) return result(await selection(workspaceId, page, init.signal));
		return result(await list(workspaceId));
	}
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
	autoOpen: true,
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

describe("远端推送确认", () => {
	let container: HTMLDivElement;
	let root: Root;
	let foreground = true;
	beforeEach(async () => {
		vi.useFakeTimers();
		foreground = true;
		vi.spyOn(document, "hasFocus").mockImplementation(() => foreground);
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		const events = vi.spyOn(document, "addEventListener");
		resetKanbanWebUiPageLoadRequestOriginNonceStoreForTests();
		transport.mockClear();
		issue.mockReset().mockResolvedValue("page-nonce");
		vi.stubGlobal("fetch", transport);
		list.mockReset().mockResolvedValue([first]);
		selection.mockReset().mockResolvedValue([first, second]);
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
		await render([]);
		const listener = events.mock.calls.find(([name]) => name === "touchstart")?.[1];
		if (typeof listener !== "function") throw new Error("缺少触摸活动监听");
		listener.call(document, { isTrusted: true } as Event);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetKanbanWebUiPageLoadRequestOriginNonceStoreForTests();
		vi.restoreAllMocks();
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

	it("已发布通告直接来自配对项目，既不计待办也不发送确认查询", async () => {
		await render([
			{
				...remote,
				publicMainConfirmationRevision: undefined,
				recentPublicMainPublications: [{ candidate: first.candidate, triggeredAt: Date.now() }],
			},
		]);
		expect(dialog()).toBeNull();
		await click("通知");
		expect(document.body.textContent).toContain(`已推送到 origin/main · ${first.candidate.slice(0, 12)}`);
		expect(document.body.textContent).toContain("项目 · 电脑");
		expect(list).not.toHaveBeenCalled();
		expect(decide).not.toHaveBeenCalled();
	});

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
		expect(transport).toHaveBeenCalledTimes(4);
	});

	it("旧实例不返回展示资格时只保留通知，仍可手动确认", async () => {
		selection.mockResolvedValue([{ ...first, autoOpen: undefined }]);
		await render();
		expect(dialog()).toBeNull();
		expect(JSON.parse(String(transport.mock.calls.at(-1)?.[1]?.body))).toEqual({
			pageId: expect.any(String),
			interactionAgeMs: 0,
		});
		await click("1 条未读通知");
		await click("待确认远端推送");
		expect(dialog()?.textContent).toContain("card");
		expect(dialog()?.textContent).toContain("推送到 origin/main");
		expect(dialog()?.textContent).toContain("有权读取该仓库的人");
		expect(dialog()?.textContent).toContain("若仓库公开，任何人都能查看");
	});
	it.each(["hidden", "unfocused", "idle"])("%s 页面不参选且保留置顶", async (reason) => {
		if (reason === "hidden") vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
		if (reason === "unfocused") foreground = false;
		if (reason === "idle") vi.advanceTimersByTime(300_001);
		await render();
		expect(dialog()).toBeNull();
		expect(selection).not.toHaveBeenCalled();
		expect(JSON.parse(String(transport.mock.calls.at(-1)?.[1]?.body))).toEqual({});
		expect(document.querySelector('[aria-label="1 条未读通知"]')).not.toBeNull();
	});
	it.each(["hidden", "blur"])("获选页面 %s 后收起，重新聚焦不再次弹窗", async (reason) => {
		await render();
		expect(dialog()).not.toBeNull();
		if (reason === "hidden") {
			vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
			act(() => {
				document.dispatchEvent(new Event("visibilitychange"));
			});
			vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		} else {
			foreground = false;
			act(() => {
				window.dispatchEvent(new Event("blur"));
			});
		}
		foreground = true;
		await render();
		expect(dialog()).toBeNull();
		expect(decide).not.toHaveBeenCalled();
	});
	it("选页期间版本变化沿用同一页标识，多次收到展示资格仍只弹一次", async () => {
		const old = deferred<PublicMainConfirmation[]>();
		selection.mockReturnValueOnce(old.promise);
		await render();
		const page = JSON.parse(String(transport.mock.calls.at(-1)?.[1]?.body));
		expect(page.pageId).toBeTruthy();
		await render([{ ...remote, publicMainConfirmationRevision: "v2" }]);
		expect(selection.mock.calls[0]?.[2]?.aborted).toBe(true);
		expect(JSON.parse(String(transport.mock.calls.at(-1)?.[1]?.body)).pageId).toBe(page.pageId);
		expect(dialog()?.textContent).toContain("card");
		await click("稍后处理");
		await act(async () => old.resolve([first]));
		await render([{ ...remote, publicMainConfirmationRevision: "v3" }]);
		expect(dialog()).toBeNull();
		expect(document.querySelector('[aria-label="1 条未读通知"]')).not.toBeNull();
	});
	it("等候选择结果时失去焦点不显示弹窗", async () => {
		const slow = deferred<PublicMainConfirmation[]>();
		selection.mockReturnValueOnce(slow.promise);
		await render();
		foreground = false;
		await act(async () => slow.resolve([first]));
		expect(dialog()).toBeNull();
	});
	it.each(["blur", "hidden", "revoked", "unmounted"])("选页期间 %s 立即中止参选，迟到的资格无效", async (reason) => {
		const slow = deferred<PublicMainConfirmation[]>();
		selection.mockReturnValueOnce(slow.promise);
		await render();
		const signal = selection.mock.calls[0]?.[2];
		expect(signal?.aborted).toBe(false);
		if (reason === "revoked") await render([]);
		else if (reason === "unmounted") act(() => root.render(null));
		else if (reason === "hidden") {
			vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
			act(() => {
				document.dispatchEvent(new Event("visibilitychange"));
			});
			vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		} else {
			foreground = false;
			act(() => {
				window.dispatchEvent(new Event("blur"));
			});
			foreground = true;
		}
		expect(signal?.aborted).toBe(true);
		await act(async () => slow.resolve([first]));
		expect(dialog()).toBeNull();
		expect(Boolean(document.querySelector('[aria-label="1 条未读通知"]'))).toBe(
			reason === "blur" || reason === "hidden",
		);
	});
	it("选页期间通知可立即手动打开，稍后处理后不再补弹", async () => {
		const slow = deferred<PublicMainConfirmation[]>();
		selection.mockReturnValueOnce(slow.promise);
		await render();
		expect(dialog()).toBeNull();
		await click("1 条未读通知");
		await click("待确认远端推送");
		expect(dialog()?.textContent).toContain("card");
		await click("稍后处理");
		await act(async () => slow.resolve([first]));
		expect(dialog()).toBeNull();
		expect(decide).not.toHaveBeenCalled();
	});
	it("新请求参选时既有确认可提交，空参选结果不覆盖新通知", async () => {
		await render();
		const slow = deferred<PublicMainConfirmation[]>();
		list.mockResolvedValueOnce([first, second]);
		selection.mockReturnValueOnce(slow.promise);
		await render([{ ...remote, publicMainConfirmationRevision: "v2" }]);
		expect(dialog()?.textContent).not.toContain("正在重新核对");
		await click("确认推送");
		expect(decide).toHaveBeenCalledWith("peer~repo", { id: "first", approval: "range", approved: true });
		await act(async () => slow.resolve([]));
		await click("1 条未读通知");
		await click("待确认远端推送");
		expect(dialog()?.textContent).toContain("another");
	});
	it("空明细撤回参选，已返回的资格不能恢复移除的请求", async () => {
		const slow = deferred<PublicMainConfirmation[]>();
		list.mockReturnValueOnce(slow.promise);
		await render();
		expect(dialog()).toBeNull();
		await act(async () => slow.resolve([]));
		expect(dialog()).toBeNull();
		expect(document.querySelector('[aria-label="1 条未读通知"]')).toBeNull();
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
			await click("待确认远端推送");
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
		expect(document.querySelectorAll('section[aria-label="待确认远端推送"] button')).toHaveLength(2);
		await click("another");
		expect(dialog()?.textContent).toContain("another");
		await click("拒绝");
		expect(decide).toHaveBeenCalledWith("repo", { id: "second", approval: "other", approved: false });
		expect(dialog()).toBeNull();
		await click("1 条未读通知");
		await click("待确认远端推送");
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
		expect(document.querySelectorAll('section[aria-label="待确认远端推送"] button')).toHaveLength(2);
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
