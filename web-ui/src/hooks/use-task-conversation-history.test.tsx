import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTaskConversationHistory } from "@/hooks/use-task-conversation-history";
import {
	buildTaskConversationHistoryClientCacheKey,
	getTaskConversationHistoryClientCacheEntry,
	resetTaskConversationHistoryClientCacheForTests,
} from "@/runtime/task-conversation-history-client-cache";
import type {
	RuntimeCachedTaskConversationHistorySession,
	RuntimeTaskConversationHistoryMessageBodiesResponse,
	RuntimeTaskConversationHistoryPageResponse,
} from "@/runtime/types";

const { fetchPage, fetchBodies, readCached } = vi.hoisted(() => ({
	fetchPage: vi.fn(),
	fetchBodies: vi.fn(),
	readCached: vi.fn(),
}));
vi.mock("@/runtime/task-conversation-history-query", () => ({
	fetchTaskConversationHistoryPage: fetchPage,
	fetchTaskConversationHistoryMessageBodies: fetchBodies,
	readCachedTaskConversationHistory: readCached,
}));
type History = ReturnType<typeof useTaskConversationHistory>;
let captured: History;
const globalThisWithReactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
function Harness({
	workspaceId,
	sessionId = "main",
	stable = false,
	detailLevel,
	offlineOnly = false,
	bindingKey,
	enabled = true,
}: {
	workspaceId: string;
	sessionId?: string;
	stable?: boolean;
	detailLevel?: "full" | "skeleton";
	offlineOnly?: boolean;
	bindingKey?: string;
	enabled?: boolean;
}) {
	captured = useTaskConversationHistory({
		workspaceId,
		workspaceTaskId: "task",
		taskConversationSessionId: sessionId,
		...(stable ? { transcriptReadConsistency: "stable_snapshot" as const } : {}),
		...(detailLevel ? { detailLevel } : {}),
		offlineOnly,
		nativeTranscriptBindingKey: bindingKey,
		enabled,
	});
	return <div>{captured.page?.messages.map((message) => message.content).join("|")}</div>;
}
function page(content: string, nextCursor: string | null = null): RuntimeTaskConversationHistoryPageResponse {
	return {
		availability: "available",
		messages: [{ id: content, role: "assistant", content, createdAt: 1 }],
		nextCursor,
		notice: null,
	};
}
describe("只读历史分页、SWR 缓存与离线按需加载", () => {
	let root: Root;
	let container: HTMLDivElement;
	let previousActEnvironment: boolean | undefined;
	beforeEach(() => {
		previousActEnvironment = globalThisWithReactActEnvironment.IS_REACT_ACT_ENVIRONMENT;
		globalThisWithReactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		root = createRoot(container);
		resetTaskConversationHistoryClientCacheForTests();
		fetchPage.mockReset();
		fetchBodies.mockReset();
		readCached.mockReset().mockResolvedValue(null);
	});
	afterEach(() => {
		act(() => root.unmount());
		vi.useRealTimers();
		resetTaskConversationHistoryClientCacheForTests();
		globalThisWithReactActEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});
	it("读取最新页后可以加载更早记录，保持时间顺序", async () => {
		fetchPage.mockResolvedValueOnce(page("最新", "older")).mockResolvedValueOnce(page("更早"));
		await act(async () => root.render(<Harness workspaceId="project" />));
		await act(async () => captured.loadOlder());
		expect(container.textContent).toBe("更早|最新");
		expect(fetchPage).toHaveBeenLastCalledWith(
			"project",
			{
				workspaceTaskId: "task",
				taskConversationSessionId: "main",
				cursor: "older",
			},
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});
	it("切项目立即清空旧消息，迟到响应不能串入同号任务", async () => {
		let resolveOld: (response: RuntimeTaskConversationHistoryPageResponse) => void = () => {};
		fetchPage.mockReturnValueOnce(
			new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
				resolveOld = resolve;
			}),
		);
		await act(async () => root.render(<Harness workspaceId="old" />));
		fetchPage.mockResolvedValueOnce(page("新项目"));
		await act(async () => root.render(<Harness workspaceId="new" />));
		await act(async () => resolveOld(page("旧项目")));
		expect(container.textContent).toBe("新项目");
	});
	it("早页读取失败保留已读内容，刷新后可以重试", async () => {
		fetchPage.mockResolvedValueOnce(page("已读", "older")).mockRejectedValueOnce(new Error("读取失败"));
		await act(async () => root.render(<Harness workspaceId="project" />));
		await act(async () => captured.loadOlder());
		expect(container.textContent).toBe("已读");
		expect(captured.error).toBe("读取失败");
		fetchPage.mockResolvedValueOnce(page("重新读取"));
		await act(async () => captured.refresh());
		expect(container.textContent).toBe("重新读取");
	});
	it("刷新失败保留已加载内容并切入离线缓存降级态", async () => {
		fetchPage.mockResolvedValueOnce(page("已读")).mockRejectedValueOnce(new Error("读取失败"));
		await act(async () => root.render(<Harness workspaceId="project" />));
		await act(async () => captured.refresh());
		expect(container.textContent).toBe("已读");
		expect(captured.error).toBe("读取失败");
		expect(captured.cacheFallbackMode).toBe("offline_cache");
	});
	it("稳定快照的临时错误最多自动重试两次，身份错误不重试", async () => {
		vi.useFakeTimers();
		fetchPage.mockRejectedValue(new Error("临时连接失败"));
		await act(async () => root.render(<Harness workspaceId="project" stable />));
		await act(async () => vi.runAllTimersAsync());
		expect(fetchPage).toHaveBeenCalledTimes(3);
		expect(captured.error).toBe("临时连接失败");
		fetchPage.mockReset().mockResolvedValue({
			...page(""),
			messages: [],
			availability: "unavailable",
			unavailabilityReason: "identity_mismatch",
			notice: "身份不符",
		});
		await act(async () => captured.refresh());
		expect(fetchPage).toHaveBeenCalledTimes(1);
	});
	it("首次缺少绑定时，绑定就绪后自动补读；已成功的快照不随绑定观测刷新", async () => {
		fetchPage.mockResolvedValueOnce({
			...page(""),
			messages: [],
			availability: "unavailable",
			unavailabilityReason: "binding_pending",
			notice: "等待绑定",
		});
		await act(async () => root.render(<Harness workspaceId="project" stable bindingKey="missing" />));
		fetchPage.mockResolvedValueOnce(page("绑定后正文"));
		await act(async () => root.render(<Harness workspaceId="project" stable bindingKey="ready" />));
		expect(container.textContent).toBe("绑定后正文");
		await act(async () => root.render(<Harness workspaceId="project" stable bindingKey="observed-again" />));
		expect(fetchPage).toHaveBeenCalledTimes(2);
	});
	it("切换会话后拒绝旧会话迟到的分页", async () => {
		fetchPage.mockResolvedValueOnce(page("主会话", "older"));
		await act(async () => root.render(<Harness workspaceId="project" />));
		let resolveOlder: (response: RuntimeTaskConversationHistoryPageResponse) => void = () => {};
		fetchPage.mockReturnValueOnce(
			new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
				resolveOlder = resolve;
			}),
		);
		act(() => {
			void captured.loadOlder();
		});
		fetchPage.mockResolvedValueOnce(page("侧会话"));
		await act(async () => root.render(<Harness workspaceId="project" sessionId="side" />));
		await act(async () => resolveOlder(page("旧分页")));
		expect(container.textContent).toBe("侧会话");
	});
	it("两个只读来源切换时保留已加载正文", async () => {
		vi.useFakeTimers();
		const readOnly = (contents: string[]): RuntimeTaskConversationHistoryPageResponse => ({
			availability: "available",
			messages: contents.map((content) => ({ id: content, role: "assistant", content, createdAt: 1 })),
			nextCursor: null,
			notice: "已核实，仅供阅读。",
			nativeHistorySource: "verified_read_only",
			nativeHistoryLookup: { status: "verified", searchedDirectories: [] },
		});
		fetchPage.mockResolvedValueOnce(readOnly(["old-earlier", "old-latest"]));
		await act(async () => root.render(<Harness workspaceId="project" bindingKey="old-id" />));
		fetchPage.mockResolvedValueOnce({
			availability: "unavailable",
			messages: [],
			nextCursor: null,
			notice: "后台核验",
			nativeHistoryLookup: { status: "scanning", searchedDirectories: [] },
		} satisfies RuntimeTaskConversationHistoryPageResponse);
		await act(async () => root.render(<Harness workspaceId="project" bindingKey="new-id" />));
		expect(captured.page?.nativeHistoryLookup?.status).toBe("scanning");
		fetchPage.mockResolvedValueOnce(readOnly(["new-source"]));
		await act(async () => vi.advanceTimersByTimeAsync(2_000));
		expect(container.textContent).toBe("old-earlier|old-latest");
		expect(captured.error).toContain("历史读取来源已切换");
	});
	it("重扫期间的翻页在扫描结束后自动续接", async () => {
		vi.useFakeTimers();
		fetchPage.mockResolvedValueOnce({
			...page("最新", "older"),
			nativeHistorySource: "verified_read_only",
			nativeHistoryLookup: { status: "verified", searchedDirectories: [] },
		});
		await act(async () => root.render(<Harness workspaceId="project" />));
		fetchPage.mockResolvedValueOnce({
			availability: "unavailable",
			messages: [],
			nextCursor: null,
			notice: "正在后台核验原生转录目录，扫描结束后自动重查。",
			unavailabilityReason: "snapshot_invalid",
			nativeHistoryLookup: { status: "scanning", searchedDirectories: [] },
		});
		await act(async () => captured.loadOlder());
		expect(container.textContent).toBe("最新");
		expect(captured.error).toBeNull();
		fetchPage.mockResolvedValueOnce(page("更早"));
		await act(async () => vi.advanceTimersByTimeAsync(2_000));
		expect(container.textContent).toBe("更早|最新");
	});
	it.each([
		["search_limited", 1],
		["ambiguous", 91],
	] as const)("翻页重查返回 %s 后停止轮询并保留已读两页", async (status, terminalAttempt) => {
		vi.useFakeTimers();
		const unavailable = (
			lookupStatus: "scanning" | typeof status,
			notice: string,
		): RuntimeTaskConversationHistoryPageResponse => ({
			availability: "unavailable",
			messages: [],
			nextCursor: null,
			notice,
			unavailabilityReason: "snapshot_invalid",
			nativeHistoryLookup: { status: lookupStatus, searchedDirectories: ["/native/history"] },
		});
		const scanning = unavailable("scanning", "仍在核验");
		fetchPage.mockResolvedValueOnce(page("最新", "older")).mockResolvedValueOnce(page("更早", "oldest"));
		await act(async () => root.render(<Harness workspaceId="project" />));
		await act(async () => captured.loadOlder());
		fetchPage.mockResolvedValue(scanning);
		await act(async () => captured.loadOlder());
		for (let attempt = 1; attempt < terminalAttempt; attempt++)
			await act(async () => vi.advanceTimersByTimeAsync(2_000));
		const terminal = unavailable(status, "已取得核验结论");
		let resolveTerminalResponse: (response: RuntimeTaskConversationHistoryPageResponse) => void = () => {};
		const terminalResponse = new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
			resolveTerminalResponse = resolve;
		});
		fetchPage.mockReturnValueOnce(terminalResponse).mockResolvedValueOnce(page("不应自动读取的新首屏"));
		await act(async () => vi.advanceTimersByTimeAsync(2_000));
		await act(async () => resolveTerminalResponse(terminal));
		await act(async () => vi.advanceTimersByTimeAsync(10_000));
		expect(captured.error).toBe(terminal.notice);
		expect(captured.page?.nativeHistoryLookup).toEqual(terminal.nativeHistoryLookup);
		expect(container.textContent).toBe("更早|最新");
		expect(fetchPage).toHaveBeenCalledTimes(3 + terminalAttempt);
		expect(fetchPage).toHaveBeenLastCalledWith(
			"project",
			expect.objectContaining({ cursor: "oldest" }),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});
	it("扫描排队超过单次预算后仍自动重查", async () => {
		vi.useFakeTimers();
		let calls = 0;
		fetchPage.mockImplementation(async () => {
			calls += 1;
			if (calls < 50)
				return {
					availability: "unavailable",
					messages: [],
					nextCursor: null,
					notice: "正在后台核验原生转录目录，扫描结束后自动重查。",
					unavailabilityReason: "binding_pending",
					nativeHistoryLookup: { status: "scanning", searchedDirectories: [] },
				};
			return page("完成");
		});
		await act(async () => root.render(<Harness workspaceId="project" />));
		for (let step = 0; step < 60 && container.textContent !== "完成"; step++)
			await act(async () => vi.advanceTimersByTimeAsync(2_000));
		expect(container.textContent).toBe("完成");
		expect(calls).toBeGreaterThan(46);
	});

	it("扫描仍在排队而自动重试耗尽时显示实际等待状态", async () => {
		vi.useFakeTimers();
		fetchPage.mockImplementation(async () => ({
			availability: "unavailable",
			messages: [],
			nextCursor: null,
			notice: "扫描结束后自动重查。",
			unavailabilityReason: "binding_pending",
			nativeHistoryLookup: { status: "scanning", searchedDirectories: ["/native/history"] },
		}));
		await act(async () => root.render(<Harness workspaceId="project" />));
		for (let attempt = 0; attempt < 100; attempt++) await act(async () => vi.advanceTimersByTimeAsync(2_000));
		expect(captured.error).toContain("自动重查已达到等待上限");
		expect(captured.page?.nativeHistoryLookup?.searchedDirectories).toEqual(["/native/history"]);
	});

	it("L2 缓存命中时先瞬时呈现，再凭 afterSnapshotCursor 增量同步；对端离线时保留缓存", async () => {
		const l2Cached: RuntimeCachedTaskConversationHistorySession = {
			workspaceId: "peer12345678~remote",
			workspaceTaskId: "task",
			taskIncarnationCreatedAtEpochMs: 1,
			taskConversationSessionId: "main",
			capturedAtEpochMs: 1000,
			lastSyncedAtEpochMs: 1000,
			completeness: "skeleton_only",
			totalDeferredItemCount: 0,
			cachedDeferredBodyCount: 0,
			estimatedRemainingBodyBytes: 0,
			snapshotHeadCursor: "head-v1",
			nextCursor: null,
			availability: "available",
			notice: null,
			messages: [{ id: "m1", role: "assistant", content: "缓存旧轮次", createdAt: 1 }],
		};
		readCached.mockResolvedValueOnce(l2Cached);
		let resolveUpstream: (res: RuntimeTaskConversationHistoryPageResponse) => void = () => {};
		fetchPage.mockReturnValueOnce(
			new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
				resolveUpstream = resolve;
			}),
		);
		await act(async () => root.render(<Harness workspaceId="peer12345678~remote" stable detailLevel="skeleton" />));
		// While upstream is still pending, L2 cache is already rendered!
		expect(container.textContent).toBe("缓存旧轮次");
		expect(captured.cacheSource).toBe("disk_l2");
		expect(captured.isRefreshing).toBe(true);
		expect(fetchPage).toHaveBeenCalledWith(
			"peer12345678~remote",
			expect.objectContaining({
				afterSnapshotCursor: "head-v1",
				detailLevel: "skeleton",
			}),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);

		await act(async () =>
			resolveUpstream({
				availability: "available",
				messages: [{ id: "m2", role: "assistant", content: "增量新轮次", createdAt: 2 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: "head-v2",
				deltaMode: "incremental_append",
				detailLevel: "skeleton",
			}),
		);
		expect(container.textContent).toBe("缓存旧轮次|增量新轮次");
		expect(captured.cacheSource).toBe("live");
		expect(captured.snapshotHeadCursor).toBe("head-v2");
	});

	it("从骨架切换为完整页时不能按旧游标跳过工具正文", async () => {
		fetchPage.mockResolvedValueOnce({ ...page(""), snapshotHeadCursor: "skeleton-head", detailLevel: "skeleton" });
		await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="skeleton" />));
		expect(captured.snapshotHeadCursor).toBe("skeleton-head");
		fetchPage.mockResolvedValueOnce({ ...page("工具提问"), snapshotHeadCursor: "full-head", detailLevel: "full" });
		await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="full" />));
		expect(fetchPage.mock.calls.at(-1)?.[1]).not.toHaveProperty("afterSnapshotCursor");
		expect(container.textContent).toBe("工具提问");
	});

	it.each(["project", "peer12345678~remote"])(
		"%s 重开文档时用真实回复整体替换旧版 Claude 缓存",
		async (workspaceId) => {
			fetchPage.mockResolvedValueOnce({
				...page("内部请求副本", "旧分页"),
				snapshotHeadCursor: "old-claude",
				detailLevel: "skeleton",
			});
			const reader = <Harness workspaceId={workspaceId} stable detailLevel="skeleton" />;
			await act(async () => root.render(reader));
			await act(async () => root.render(null));
			fetchPage.mockResolvedValueOnce({
				...page("压缩前最后回复", "新分页"),
				snapshotHeadCursor: "new-claude",
				detailLevel: "skeleton",
				deltaMode: "reset_required",
			});
			await act(async () => root.render(reader));
			expect(fetchPage).toHaveBeenLastCalledWith(
				workspaceId,
				expect.objectContaining({ afterSnapshotCursor: "old-claude" }),
				expect.anything(),
			);
			expect(container.textContent).toBe("压缩前最后回复");
			expect(captured.page?.nextCursor).toBe("新分页");
			expect(captured.snapshotHeadCursor).toBe("new-claude");
		},
	);

	it.each(["reset_required", "full_page"] as const)(
		"%s 替换磁盘旧缓存时清除旧前缀、游标和已下载正文计数",
		async (deltaMode) => {
			const old = { id: '["main",null]:100:0', role: "assistant", content: "相同回复", createdAt: 1 };
			readCached.mockResolvedValueOnce({
				...page("相同回复", "old-page"),
				messages: [{ ...old, id: "copy", content: "内部请求副本" }, old],
				cachedDeferredBodyCount: 1,
				snapshotHeadCursor: deltaMode === "reset_required" ? "old-head" : null,
				capturedAtEpochMs: 10,
				lastSyncedAtEpochMs: 10,
			});
			fetchPage.mockResolvedValueOnce({
				...page("相同回复", "new-page"),
				messages: [{ ...old, id: `claude-v2:${old.id}` }],
				snapshotHeadCursor: "new-head",
				detailLevel: "skeleton",
				deltaMode,
			});
			await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="skeleton" />));
			expect(readCached).toHaveBeenCalledTimes(1);
			expect(container.textContent).toBe("相同回复");
			expect(captured.page?.nextCursor).toBe("new-page");
			expect(captured.cachedDeferredBodyCount).toBe(0);
		},
	);

	it("离线读取时旧版默认键入标记不算真人证据，保留正文与结构化决定", async () => {
		readCached.mockResolvedValueOnce({
			...page("旧消息"),
			messages: [
				{ id: "m1", role: "user", content: "旧消息", createdAt: 1, meta: { messageAuthorship: "human_typed" } },
				{
					id: "m2",
					role: "user",
					content: "决定",
					createdAt: 2,
					meta: { messageAuthorship: "human_decision_selection" },
				},
			],
			cachedDeferredBodyCount: 0,
			snapshotHeadCursor: "legacy",
			capturedAtEpochMs: 5,
			lastSyncedAtEpochMs: 5,
		});
		await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="skeleton" offlineOnly />));
		expect(container.textContent).toBe("旧消息|决定");
		expect(captured.page?.messages[0]?.meta?.provenance?.author).toBe("unknown");
		expect(captured.page?.messages[1]?.meta?.messageAuthorship).toBe("human_decision_selection");
		expect(fetchPage).not.toHaveBeenCalled();
	});

	it("在线加载旧对端首屏与更早页都不能依赖协议默认作者", async () => {
		const old = (id: string, next: string | null) => ({
			...page(id, next),
			messages: [
				{
					id,
					role: "user" as const,
					createdAt: 4,
					content: id,
					meta: { messageAuthorship: "human_typed" as const },
				},
			],
		});
		fetchPage.mockResolvedValueOnce(old("first", "next")).mockResolvedValueOnce(old("more", null));
		await act(async () => root.render(<Harness workspaceId="peer12345678~remote" stable detailLevel="skeleton" />));
		await act(async () => captured.loadOlder());
		expect(captured.page?.messages.map((m) => m.meta?.provenance?.author)).toEqual(["unknown", "unknown"]);
	});
	it("重开旧版本的内存缓存时也不把默认键入标记作为证据", async () => {
		const legacy = {
			...page("旧记录"),
			messages: [
				{
					id: "u",
					content: "旧记录",
					role: "user" as const,
					createdAt: 1,
					meta: { messageAuthorship: "human_typed" as const },
				},
			],
		};
		fetchPage.mockResolvedValueOnce(legacy);
		await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="skeleton" />));
		await act(async () => root.render(null));
		await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="skeleton" offlineOnly />));
		expect(captured.cacheSource).toBe("memory_l1");
		expect(captured.page?.messages[0]?.meta?.provenance?.author).toBe("unknown");
	});
	it("跨版本旧游标返回不同来源修订时不会拼接两代页面", async () => {
		fetchPage
			.mockResolvedValueOnce({ ...page("新页", "old"), provenanceRevision: "r1" })
			.mockResolvedValueOnce({ ...page("迟到页"), provenanceRevision: "r2" })
			.mockResolvedValueOnce({ ...page("新快照"), provenanceRevision: "r2" });
		await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="skeleton" />));
		await act(async () => captured.loadOlder());
		expect(container.textContent).toBe("新快照");
		expect(captured.page?.provenanceRevision).toBe("r2");
	});
	it("补证后消息 ID 不变也应替换旧来源和旧分页游标", async () => {
		const last = { id: "last", role: "user", content: "相同正文", createdAt: 2 };
		readCached.mockResolvedValueOnce({
			...page("相同正文", "old-page"),
			messages: [{ ...last, id: "earlier", createdAt: 1, content: "旧来源的前一页" }, last],
			provenanceRevision: "before",
			snapshotHeadCursor: null,
			cachedDeferredBodyCount: 0,
			capturedAtEpochMs: 10,
			lastSyncedAtEpochMs: 10,
		});
		fetchPage.mockResolvedValueOnce({
			...page("相同正文", "new-page"),
			messages: [last],
			provenanceRevision: "after",
			snapshotHeadCursor: "new-head",
			detailLevel: "skeleton",
			deltaMode: "full_page",
		});
		await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="skeleton" />));
		expect(container.textContent).toBe("相同正文");
		expect(captured.page?.nextCursor).toBe("new-page");
		expect(captured.page?.provenanceRevision).toBe("after");
	});

	it("支持单飞按需加载正文与断点续传式增量下载完整离线缓存", async () => {
		const locator1 = { messageId: "t1", segmentThreadId: null, byteOffset: 100, subIndex: 0 };
		const locator2 = { messageId: "t2", segmentThreadId: null, byteOffset: 200, subIndex: 0 };
		fetchPage.mockResolvedValueOnce({
			availability: "available",
			nextCursor: "older-cursor",
			notice: null,
			snapshotHeadCursor: "head-1",
			detailLevel: "skeleton",
			deltaMode: "full_page",
			messages: [
				{ id: "a1", role: "assistant", content: "主回答", createdAt: 2 },
				{
					id: "t1",
					role: "tool",
					content: "",
					createdAt: 3,
					meta: { toolName: "exec_command", deferredBody: { byteLength: 600, locator: locator1 } },
				},
			],
		});
		await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="skeleton" />));

		// Single-flight load of t1
		let resolveBody1: (res: RuntimeTaskConversationHistoryMessageBodiesResponse) => void = () => {};
		fetchBodies.mockReturnValueOnce(
			new Promise<RuntimeTaskConversationHistoryMessageBodiesResponse>((resolve) => {
				resolveBody1 = resolve;
			}),
		);
		act(() => {
			void captured.loadMessageBodies([locator1]);
			void captured.loadMessageBodies([locator1]); // duplicate call should be deduped
		});
		expect(fetchBodies).toHaveBeenCalledTimes(1);
		await act(async () =>
			resolveBody1({
				availability: "available",
				bodies: [{ messageId: "t1", content: "已单独加载的 t1" }],
				notice: null,
			}),
		);
		expect(container.textContent).toContain("已单独加载的 t1");

		// Now full offline download should fetch older page (containing t2) and ONLY request locator2 (excluding already-cached t1!)
		fetchPage.mockResolvedValueOnce({
			availability: "available",
			nextCursor: null,
			notice: null,
			detailLevel: "skeleton",
			deltaMode: "full_page",
			messages: [
				{
					id: "t2",
					role: "tool",
					content: "",
					createdAt: 1,
					meta: { toolName: "read_file", deferredBody: { byteLength: 800, locator: locator2 } },
				},
			],
		});
		fetchBodies.mockResolvedValueOnce({
			availability: "available",
			bodies: [{ messageId: "t2", content: "批量补齐的 t2" }],
			notice: null,
		});

		await act(async () => {
			await captured.downloadFullOfflineCache();
		});

		expect(fetchBodies).toHaveBeenCalledTimes(2);
		expect(fetchBodies).toHaveBeenLastCalledWith(
			"project",
			expect.objectContaining({
				snapshotHeadCursor: "head-1",
				locators: [locator2],
			}),
			expect.any(AbortSignal),
		);
		expect(captured.offlineDownloadState.status).toBe("completed");
		expect(captured.deferredSummary.isFullyCached).toBe(true);
		expect(container.textContent).toContain("批量补齐的 t2");
	});

	it("401 UNAUTHORIZED 撤权时不重试、立即清空当前页与该对端 L1 缓存，绝不切入 offline_cache", async () => {
		vi.useFakeTimers();
		const peerWs = "peer12345678~remote";
		fetchPage.mockResolvedValueOnce({
			...page("敏感远端正文"),
			snapshotHeadCursor: "head-1",
		});
		await act(async () => root.render(<Harness workspaceId={peerWs} stable detailLevel="skeleton" />));
		expect(container.textContent).toBe("敏感远端正文");
		const cacheKey = buildTaskConversationHistoryClientCacheKey(peerWs, "task", "main", null);
		expect(getTaskConversationHistoryClientCacheEntry(cacheKey)).not.toBeNull();

		const unauthorizedErr = Object.assign(new Error("访问凭证已被撤销"), {
			data: { code: "UNAUTHORIZED", httpStatus: 401 },
		});
		fetchPage.mockRejectedValueOnce(unauthorizedErr);
		await act(async () => {
			await captured.refresh();
		});
		// No retry on 401: total calls = 1 (initial) + 1 (refresh) = 2
		expect(fetchPage).toHaveBeenCalledTimes(2);
		expect(captured.page).toBeNull();
		expect(captured.cacheFallbackMode).toBe("live");
		expect(captured.error).toContain("访问凭证已被撤销");
		expect(getTaskConversationHistoryClientCacheEntry(cacheKey)).toBeNull();
	});

	it("Rewind 重置后拒绝旧快照代次的迟到正文，且超 100 locator 按 ≤80 分块请求，下载遇 partially_available 报 error", async () => {
		const loc1 = { messageId: "t-shared", segmentThreadId: null, byteOffset: 100, subIndex: 0 };
		fetchPage.mockResolvedValueOnce({
			availability: "available",
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-before-rewind",
			detailLevel: "skeleton",
			deltaMode: "full_page",
			messages: [
				{
					id: "t-shared",
					role: "tool",
					content: "",
					createdAt: 1,
					meta: { toolName: "exec_command", deferredBody: { byteLength: 400, locator: loc1 } },
				},
			],
		});
		await act(async () => root.render(<Harness workspaceId="project" stable detailLevel="skeleton" />));

		let resolveStaleBody: (res: RuntimeTaskConversationHistoryMessageBodiesResponse) => void = () => {};
		fetchBodies.mockReturnValueOnce(
			new Promise<RuntimeTaskConversationHistoryMessageBodiesResponse>((resolve) => {
				resolveStaleBody = resolve;
			}),
		);
		act(() => {
			void captured.loadMessageBodies([loc1]);
		});

		// Rewind happens while old body request is in-flight!
		fetchPage.mockResolvedValueOnce({
			availability: "available",
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-after-rewind",
			detailLevel: "skeleton",
			deltaMode: "reset_required",
			messages: [
				{
					id: "t-shared",
					role: "tool",
					content: "",
					createdAt: 2,
					meta: { toolName: "exec_command", deferredBody: { byteLength: 500, locator: loc1 } },
				},
			],
		});
		await act(async () => {
			await captured.refresh();
		});
		await act(async () =>
			resolveStaleBody({
				availability: "available",
				bodies: [{ messageId: "t-shared", content: "STALE PRE-REWIND BODY" }],
				notice: null,
			}),
		);
		expect(captured.page?.messages[0]?.content).toBe("");
		expect(captured.page?.messages[0]?.meta?.deferredBody?.byteLength).toBe(500);

		// Chunking > 100 locators into <= 80 per call
		const manyLocators = Array.from({ length: 105 }, (_, i) => ({
			messageId: `m-${i}`,
			segmentThreadId: null,
			byteOffset: 100 + i * 10,
			subIndex: 0,
		}));
		fetchBodies
			.mockResolvedValueOnce({
				availability: "available",
				bodies: manyLocators.slice(0, 80).map((l) => ({ messageId: l.messageId, content: "ok" })),
				notice: null,
			})
			.mockResolvedValueOnce({
				availability: "available",
				bodies: manyLocators.slice(80).map((l) => ({ messageId: l.messageId, content: "ok" })),
				notice: null,
			});
		await act(async () => {
			await captured.loadMessageBodies(manyLocators);
		});
		expect(fetchBodies).toHaveBeenCalledTimes(3);
		expect(fetchBodies.mock.calls[1]?.[1]?.locators).toHaveLength(80);
		expect(fetchBodies.mock.calls[2]?.[1]?.locators).toHaveLength(25);

		// Download full offline cache when batch returns partially_available with item error -> must report error (not completed)
		fetchBodies.mockResolvedValueOnce({
			availability: "partially_available",
			bodies: [{ messageId: "t-shared", content: "", error: "单条损坏" }],
			notice: "部分记录正文无法读取。",
		});
		let ok = true;
		await act(async () => {
			ok = await captured.downloadFullOfflineCache();
		});
		expect(ok).toBe(false);
		expect(captured.offlineDownloadState.status).toBe("error");
		expect(captured.offlineDownloadState.error).toContain("单条损坏");
		expect(captured.offlineDownloadState.completedBodies).toBe(0);

		// Rewind during in-flight offline download exits cleanly into error state (never stuck on fetching_bodies)
		let resolveInFlightDownloadBatch!: (value: RuntimeTaskConversationHistoryMessageBodiesResponse) => void;
		fetchBodies.mockImplementationOnce(
			() =>
				new Promise<RuntimeTaskConversationHistoryMessageBodiesResponse>((resolve) => {
					resolveInFlightDownloadBatch = resolve;
				}),
		);
		let downloadPromise!: Promise<boolean>;
		await act(async () => {
			downloadPromise = captured.downloadFullOfflineCache();
		});
		expect(captured.offlineDownloadState.status).toBe("fetching_bodies");
		fetchPage.mockResolvedValueOnce({
			availability: "available",
			messages: [{ id: "m-after-rewind-2", role: "assistant", content: "post-rewind-2", createdAt: 99 }],
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-v3",
			deltaMode: "reset_required",
		});
		await act(async () => {
			await captured.refresh();
		});
		await act(async () => {
			resolveInFlightDownloadBatch({
				availability: "available",
				bodies: [{ messageId: "t-shared", content: "STALE" }],
				notice: null,
			});
			expect(await downloadPromise).toBe(false);
		});
		expect(captured.offlineDownloadState.status).toBe("error");
		expect(captured.offlineDownloadState.error).toContain("已重置");

		// 401 on body fetch must also abort/invalidate an in-flight page refresh so late page response cannot restore UI/L1
		let resolveLatePageAfter401!: (value: RuntimeTaskConversationHistoryPageResponse) => void;
		fetchPage.mockImplementationOnce(
			() =>
				new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
					resolveLatePageAfter401 = resolve;
				}),
		);
		fetchBodies.mockRejectedValueOnce(Object.assign(new Error("401 revoked"), { data: { code: "UNAUTHORIZED" } }));
		let refreshPromise!: Promise<boolean>;
		await act(async () => {
			refreshPromise = captured.refresh();
		});
		await act(async () => {
			await captured.loadMessageBodies([loc1]);
		});
		expect(captured.page).toBeNull();
		await act(async () => {
			resolveLatePageAfter401({
				availability: "available",
				messages: [{ id: "resurrected", role: "assistant", content: "SHOULD NOT APPEAR", createdAt: 100 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: "head-v4",
				deltaMode: "full_page",
			});
			await refreshPromise;
		});
		expect(captured.page).toBeNull();
	});

	it("无快照头的保留消息刷新有新增尾消息时不保留旧游标，确保可继续加载更早页", async () => {
		fetchPage.mockResolvedValueOnce({
			availability: "partially_available",
			messages: [{ id: "r2", role: "assistant", content: "m2", createdAt: 2 }],
			nextCursor: "retained-rev1-p1",
			notice: "retained",
		});
		await act(async () => root.render(<Harness workspaceId="project-retained" />));
		fetchPage.mockResolvedValueOnce({
			availability: "partially_available",
			messages: [{ id: "r1", role: "user", content: "m1", createdAt: 1 }],
			nextCursor: "retained-rev1-p0",
			notice: "retained",
		});
		await act(async () => {
			await captured.loadOlder();
		});
		expect(captured.page?.nextCursor).toBe("retained-rev1-p0");

		// Refresh observes new retained message r3 with rev2 cursor
		fetchPage.mockResolvedValueOnce({
			availability: "partially_available",
			messages: [
				{ id: "r2", role: "assistant", content: "m2", createdAt: 2 },
				{ id: "r3", role: "assistant", content: "m3", createdAt: 3 },
			],
			nextCursor: "retained-rev2-p1",
			notice: "retained",
		});
		await act(async () => {
			await captured.refresh();
		});
		expect(captured.page?.nextCursor).toBe("retained-rev2-p1");
	});

	it.each(["GATEWAY_TIMEOUT", "UNAUTHORIZED", "FORBIDDEN"] as const)(
		"稳定快照遇到确定性/超时错误 %s 时立即结束，不盲目重试 2 次",
		async (code) => {
			vi.useFakeTimers();
			const error = Object.assign(new Error(`error-${code}`), { data: { code } });
			fetchPage.mockRejectedValue(error);
			await act(async () => root.render(<Harness workspaceId="project" stable />));
			await act(async () => vi.runAllTimersAsync());
			expect(fetchPage).toHaveBeenCalledTimes(1);
			expect(captured.error).toBe(`error-${code}`);
		},
	);

	it("卸载或切换项目时立即中止底层 AbortSignal", async () => {
		let capturedSignal: AbortSignal | undefined;
		fetchPage.mockImplementationOnce((_workspaceId: string, _input: unknown, options?: { signal?: AbortSignal }) => {
			capturedSignal = options?.signal;
			return new Promise(() => {});
		});
		await act(async () => root.render(<Harness workspaceId="peer~project" stable />));
		expect(capturedSignal?.aborted).toBe(false);
		fetchPage.mockResolvedValueOnce(page("新项目"));
		await act(async () => root.render(<Harness workspaceId="local-project" stable />));
		expect(capturedSignal?.aborted).toBe(true);
	});

	it("非本 hook 主动取消的外部 AbortError 结束加载态并展示错误，不永久停在 loading 且不重试", async () => {
		vi.useFakeTimers();
		const externalAbort = Object.assign(new Error("外部请求中止"), { name: "AbortError" });
		fetchPage.mockRejectedValue(externalAbort);
		await act(async () => root.render(<Harness workspaceId="project" stable />));
		await act(async () => vi.runAllTimersAsync());
		expect(fetchPage).toHaveBeenCalledTimes(1);
		expect(captured.isLoading).toBe(false);
		expect(captured.error).toBe("外部请求中止");
	});

	it("enabled=false 时零请求零 L2 缓存读取，切换为 enabled=true 后才激活拉取", async () => {
		fetchPage.mockResolvedValueOnce(page("懒激活首帧"));
		await act(async () => root.render(<Harness workspaceId="project" stable enabled={false} />));
		expect(fetchPage).not.toHaveBeenCalled();
		expect(readCached).not.toHaveBeenCalled();
		expect(captured.isLoading).toBe(false);
		expect(captured.page).toBeNull();

		await act(async () => root.render(<Harness workspaceId="project" stable enabled />));
		expect(fetchPage).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("懒激活首帧");
	});
});
