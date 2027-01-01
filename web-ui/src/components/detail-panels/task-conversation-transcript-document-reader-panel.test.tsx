import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskConversationTranscriptDocumentReaderPanel } from "@/components/detail-panels/task-conversation-transcript-document-reader-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resetTaskConversationHistoryClientCacheForTests } from "@/runtime/task-conversation-history-client-cache";
import type { RuntimeTaskConversationHistoryPageResponse } from "@/runtime/types";
import {
	resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests,
	startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins,
	USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
} from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";

const { fetchPage, fetchBodies, readCached, saveConfig } = vi.hoisted(() => ({
	fetchPage: vi.fn(),
	fetchBodies: vi.fn(),
	readCached: vi.fn(),
	saveConfig: vi.fn(),
}));
vi.mock("@/runtime/task-conversation-history-query", () => ({
	fetchTaskConversationHistoryPage: fetchPage,
	fetchTaskConversationHistoryMessageBodies: fetchBodies,
	readCachedTaskConversationHistory: readCached,
}));
vi.mock("@/runtime/runtime-config-query", () => ({
	fetchRuntimeConfig: async () => ({
		userInterfacePreferencesSharedAcrossBrowserOrigins:
			USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
	}),
	saveRuntimeConfig: saveConfig,
}));
const deferredToolLocator = { messageId: "tool", segmentThreadId: null, byteOffset: 300, subIndex: 0 };
const snapshot: RuntimeTaskConversationHistoryPageResponse = {
	availability: "available",
	nextCursor: "older",
	notice: null,
	snapshotHeadCursor: "head-cursor-1",
	detailLevel: "skeleton",
	deltaMode: "full_page",
	messages: [
		{ id: "user", role: "user", content: "用户提问", createdAt: 1 },
		{ id: "assistant", role: "assistant", content: "回答正文", createdAt: 2 },
		{
			id: "tool",
			role: "tool",
			content: "",
			meta: {
				toolName: "exec_command",
				toolRole: "combined",
				toolKind: "execute",
				contentSummary: "npm run test",
				deferredBody: { byteLength: 1024, locator: deferredToolLocator },
			},
			createdAt: 3,
		},
		{ id: "reasoning", role: "reasoning", content: "已经持久化的可读推理", createdAt: 4 },
		{ id: "system", role: "system", content: "系统记录", createdAt: 5 },
	],
};
const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe("原生会话转录文档（二阶分组、按需正文与缓存）", () => {
	let root: Root;
	let container: HTMLDivElement;
	let previousActEnvironment: boolean | undefined;
	const readerScrollRef = createRef<HTMLElement>() as { current: HTMLElement | null };
	async function render(isVisible = true, nativeTranscriptBindingKey?: string) {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<div hidden={!isVisible}>
						<TaskConversationTranscriptDocumentReaderPanel
							workspaceId="project"
							workspaceTaskId="host-task"
							taskConversationSessionId="side-session"
							nativeTranscriptBindingKey={nativeTranscriptBindingKey}
							isVisible={isVisible}
							scrollContainerRef={readerScrollRef}
						/>
					</div>
				</TooltipProvider>,
			),
		);
	}
	function click(label: string) {
		const button = [...container.querySelectorAll("button")].find((element) => element.textContent?.includes(label));
		expect(button, label).toBeDefined();
		act(() => button?.click());
	}
	beforeEach(async () => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		resetTaskConversationHistoryClientCacheForTests();
		fetchPage.mockReset().mockResolvedValue(snapshot);
		fetchBodies.mockReset().mockResolvedValue({
			availability: "available",
			bodies: [{ messageId: "tool", content: "工具的完整输出" }],
			notice: null,
		});
		readCached.mockReset().mockResolvedValue(null);
		resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests();
		saveConfig.mockReset().mockImplementation(async (_workspace, input) => ({
			userInterfacePreferencesSharedAcrossBrowserOrigins: {
				...USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
				...input.userInterfacePreferencesSharedAcrossBrowserOrigins,
			},
		}));
		await act(async () => startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins());
	});
	afterEach(() => {
		act(() => root.unmount());
		vi.useRealTimers();
		container.remove();
		resetTaskConversationHistoryClientCacheForTests();
		resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests();
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});
	it("首次网络读取失败显示错误，不伪装成尚无记录", async () => {
		vi.useFakeTimers();
		fetchPage.mockRejectedValue(new Error("隔离网络错误"));
		await render();
		await act(async () => vi.runAllTimersAsync());
		expect(container.textContent).toContain("隔离网络错误");
		expect(container.textContent).not.toContain("尚无已持久化");
	});
	it("将次要项二阶打包折叠：展开一级过程组不发正文请求，展开二级单项才按需拉取正文", async () => {
		await render();
		expect(fetchPage).toHaveBeenCalledWith(
			"project",
			{
				workspaceTaskId: "host-task",
				taskConversationSessionId: "side-session",
				cursor: null,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				primaryMessageLimit: 20,
			},
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		// Level 1 shows primary messages + 1 collapsed activity group ("3 步过程 · 1 段推理 · 1 条命令 · 1 条状态")
		expect(container.textContent).toContain("用户提问");
		expect(container.textContent).toContain("回答正文");
		expect(container.textContent).toContain("3 步过程");
		expect(container.textContent).not.toContain("exec_command");
		expect(container.textContent).not.toContain("工具的完整输出");
		expect(container.textContent).not.toContain("已经持久化的可读推理");

		// Expand Level 1 activity group -> ZERO body network requests!
		click("3 步过程");
		expect(fetchBodies).not.toHaveBeenCalled();
		expect(container.textContent).toContain("exec_command");
		expect(container.textContent).toContain("可读推理");
		expect(container.textContent).not.toContain("工具的完整输出");

		// Expand Level 2 deferred tool -> triggers O(1) fetchBodies
		await act(async () => {
			const btn = [...container.querySelectorAll("button")].find((el) => el.textContent?.includes("exec_command"));
			btn?.click();
		});
		expect(fetchBodies).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("工具的完整输出");

		// Expand Level 2 inline reasoning
		click("可读推理");
		expect(container.textContent).toContain("已经持久化的可读推理");

		// Visibility switching works and persists preference
		const select = container.querySelector("select")!;
		await act(async () => {
			select.value = "conversation_only";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(container.querySelector("[data-activity-group-key]")).toBeNull();
		await act(async () => {
			select.value = "all_records";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(saveConfig).toHaveBeenLastCalledWith(null, {
			userInterfacePreferencesSharedAcrossBrowserOrigins: {
				taskConversationTranscriptDocumentVisibility: "all_records",
			},
		});
	});
	it("搜索命中折叠组内项时自动展开并支持手动收起，切回终端再返回触发静默增量同步并保持状态与滚动位置", async () => {
		await render();
		const input = container.querySelector("input")!;
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "npm run test");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(container.textContent).toContain("命中 1");
		expect(container.textContent).toContain("exec_command");
		// Manually collapsing a search-matched group must collapse it cleanly
		click("3 步过程");
		expect(container.textContent).not.toContain("exec_command");
		// Re-expanding works again
		click("3 步过程");
		expect(container.textContent).toContain("exec_command");

		const scroller = readerScrollRef.current!;
		act(() => {
			scroller.scrollTop = 321;
			scroller.dispatchEvent(new Event("scroll"));
		});
		fetchPage.mockResolvedValueOnce({
			availability: "available",
			messages: [],
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-cursor-1",
			deltaMode: "unchanged",
			detailLevel: "skeleton",
		});
		await render(false);
		await render(true);
		expect(fetchPage).toHaveBeenCalledTimes(2);
		expect(fetchPage).toHaveBeenLastCalledWith(
			"project",
			expect.objectContaining({ afterSnapshotCursor: "head-cursor-1" }),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(input.value).toBe("npm run test");
		expect(scroller.scrollTop).toBe(321);
	});
	it("加载早页按增加的高度保持阅读锚点，显式刷新增量推进后等返回才滚到新底部", async () => {
		await render();
		const scroller = readerScrollRef.current!;
		let height = 1000;
		Object.defineProperty(scroller, "scrollHeight", { get: () => height });
		Object.defineProperty(scroller, "clientHeight", { get: () => 200 });
		act(() => {
			scroller.scrollTop = 220;
			scroller.dispatchEvent(new Event("scroll"));
		});
		let resolveOlder: (page: RuntimeTaskConversationHistoryPageResponse) => void = () => {};
		fetchPage.mockReturnValueOnce(
			new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
				resolveOlder = resolve;
			}),
		);
		click("加载更早记录");
		act(() => {
			scroller.scrollTop = 500;
			scroller.dispatchEvent(new Event("scroll"));
		});
		height = 1600;
		await act(async () =>
			resolveOlder({
				...snapshot,
				messages: [{ id: "older", role: "assistant", content: "更早记录", createdAt: 0 }],
				nextCursor: null,
			}),
		);
		expect(scroller.scrollTop).toBe(1100);
		expect(container.textContent).toContain("更早记录");
		let resolveRefresh: (page: RuntimeTaskConversationHistoryPageResponse) => void = () => {};
		fetchPage.mockReturnValueOnce(
			new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
				resolveRefresh = resolve;
			}),
		);
		act(() => click("刷新到最新"));
		// Refresh is still in flight; height grows once new message arrives
		height = 2200;
		await act(async () =>
			resolveRefresh({
				availability: "available",
				messages: [{ id: "newest", role: "assistant", content: "增量新正文", createdAt: 6 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: "head-cursor-2",
				deltaMode: "incremental_append",
				detailLevel: "skeleton",
			}),
		);
		expect(container.textContent).toContain("更早记录");
		expect(container.textContent).toContain("增量新正文");
		expect(scroller.scrollTop).toBe(2200);
	});
	it("离线缓存模式点击未下载延迟正文时展示中性提示而不发起网络请求或红框报错", async () => {
		readCached.mockResolvedValueOnce({
			workspaceId: "project",
			workspaceTaskId: "host-task",
			taskIncarnationCreatedAtEpochMs: null,
			taskConversationSessionId: "side-session",
			capturedAtEpochMs: 1000,
			lastSyncedAtEpochMs: 1000,
			completeness: "skeleton_only",
			totalDeferredItemCount: 1,
			cachedDeferredBodyCount: 0,
			estimatedRemainingBodyBytes: 1024,
			snapshotHeadCursor: "head-cursor-1",
			nextCursor: null,
			availability: "available",
			notice: null,
			messages: snapshot.messages,
		});
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TaskConversationTranscriptDocumentReaderPanel
						workspaceId="project"
						workspaceTaskId="host-task"
						taskConversationSessionId="side-session"
						offlineOnly
					/>
				</TooltipProvider>,
			),
		);
		click("3 步过程");
		await act(async () => {
			const btn = [...container.querySelectorAll("button")].find((el) => el.textContent?.includes("exec_command"));
			btn?.click();
		});
		expect(fetchBodies).not.toHaveBeenCalled();
		expect(container.textContent).toContain("离线缓存模式：此条完整内容");
		expect(container.querySelector(".border-status-red\\/30")).toBeNull();
	});
	it("首次等待绑定不消耗定位末尾意图，自动补读成功后显示最新记录", async () => {
		fetchPage.mockResolvedValueOnce({
			availability: "unavailable",
			messages: [],
			nextCursor: null,
			notice: "等待绑定",
			unavailabilityReason: "binding_pending",
		});
		await render(true, "unbound");
		expect(container.textContent).toContain("等待绑定");
		const scroller = readerScrollRef.current!;
		Object.defineProperty(scroller, "scrollHeight", { get: () => 1600 });
		Object.defineProperty(scroller, "clientHeight", { get: () => 200 });
		await render(true, "bound");
		expect(fetchPage).toHaveBeenCalledTimes(2);
		expect(container.textContent).toContain("回答正文");
		expect(scroller.scrollTop).toBe(1600);
	});

	it("顶层展示结构化问答卡（含选项高亮与自由备注）、计划卡、程序化角标，并在过程组一级直接展示过渡句与折叠分析", async () => {
		fetchPage.mockResolvedValueOnce({
			availability: "available",
			messages: [
				{
					id: "m-prog",
					role: "user",
					content: "定时触发巡检",
					createdAt: 1,
					meta: { messageAuthorship: "programmatic_injection" },
				},
				{
					id: "m-agent",
					role: "user",
					content: "已完成交接",
					createdAt: 1,
					meta: {
						provenance: {
							author: "agent",
							initiator: "agent",
							evidence: "resolved_agent",
							method: "after_agent_turn",
							source: { taskId: "abc12" },
							deliveryIds: ["delivery-id"],
							retryOf: "old-id",
							deliveryAttemptCount: 2,
							transport: "acp_stdio_subprocess",
							binding: "native_event",
							purpose: "programmatic_injection",
						},
					},
				},
				{
					id: "m-nar",
					role: "assistant",
					content: "我先核查一下配置文件再汇总。",
					createdAt: 2,
					meta: { assistantTier: "mid_turn_narration" },
				},
				{
					id: "m-sub",
					role: "assistant",
					content: "## 实质方案对比\n\n- 方案 A：独立目录\n- 方案 B：复用暂存目录",
					createdAt: 3,
					meta: { assistantTier: "mid_turn_substantive_analysis" },
				},
				{
					id: "m-decision",
					role: "tool",
					content: "{}",
					createdAt: 4,
					meta: {
						toolName: "AskUserQuestion",
						structuredDecisionDisplay: {
							decisionToolName: "AskUserQuestion",
							toolCallId: "ask-ui-1",
							resolutionState: "answered",
							pairingRole: "complete",
							questions: [
								{
									id: "q1",
									header: "目录",
									questionText: "分层包放哪里？",
									options: [
										{ label: "独立兄弟目录", description: "不受 64 MiB 限制" },
										{ label: "task-scratch", description: "暂存目录" },
									],
									multiSelect: false,
									selectedOptionLabels: ["独立兄弟目录"],
									freeTextNote: "记住设置只读权限 0444",
									rawAnswerText: "独立兄弟目录",
								},
							],
						},
					},
				},
				{
					id: "m-final",
					role: "assistant",
					content: "收到，已按独立兄弟目录实施。",
					createdAt: 5,
					meta: { assistantTier: "turn_final_response" },
				},
			],
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-cursor-qa",
		});

		await render(true);

		// 默认视图：顶层直接可见结构化问答卡、选项高亮、自由备注、程序化自提示角标与实质性分析段落
		expect(container.querySelector('[data-structured-decision-card=""]')).not.toBeNull();
		expect(container.querySelector('[data-decision-option-selected="true"]')?.textContent).toContain("独立兄弟目录");
		expect(container.querySelector('[data-decision-free-text-note=""]')?.textContent).toContain(
			"记住设置只读权限 0444",
		);
		expect(container.querySelector('[data-programmatic-injection-badge=""]')?.textContent).toContain("程序化自提示");
		expect(container.querySelector('[data-message-author="agent"] summary')?.textContent).toContain(
			"Agent 来信 · abc12 · 排队发送",
		);
		expect(container.querySelector('[data-message-author="agent"]')?.textContent).toContain("delivery-id");
		expect(container.querySelector('[data-message-author="agent"]')?.textContent).toContain(
			"程序投递 · ACP · 第 2 次尝试 · 原生事件匹配",
		);
		expect(container.querySelector('[data-message-author="agent"]')?.textContent).toContain("重试自 · old-id");
		expect(container.textContent).toContain("实质方案对比");

		// 展开过程组一级（0 网络）直接可见完整过渡句正文
		click("1 步过程");
		expect(container.querySelector('[data-activity-group-narrative=""]')?.textContent).toContain(
			"我先核查一下配置文件再汇总。",
		);
		expect(fetchBodies).not.toHaveBeenCalled();

		// 点击顶栏「实质性分析：顶层」切换为「实质性分析：过程组」后，分析段落收进过程组 Level 1
		click("实质性分析：顶层");
		expect(container.textContent).toContain("实质性分析：过程组");
		expect(container.textContent).toContain("折叠分析");

		// 切换「仅对话」模式，一等公民结构化问答卡与自由备注依然在顶层完整展示
		const select = container.querySelector<HTMLSelectElement>('select[aria-label="记录可见度"]');
		await act(async () => {
			if (select) {
				select.value = "conversation_only";
				select.dispatchEvent(new Event("change", { bubbles: true }));
			}
		});
		expect(container.querySelector('[data-structured-decision-card=""]')).not.toBeNull();
		expect(container.querySelector('[data-decision-free-text-note=""]')?.textContent).toContain(
			"记住设置只读权限 0444",
		);
	});

	it("RVF 回归：带预设选项时可见自定义回答、计划拒绝追改不重复渲染正文、折叠超 4 KiB 实质性分析触发安全阀预览", async () => {
		const longSubstantiveBody = `${"## 深度分析章节\n\n这是一段超过四千字节的实质性分析内容，用于在切换进过程组后验证 4 KiB 安全阀截断预览。".repeat(45)}\nFINAL_HIDDEN_TAIL_TOKEN`;
		fetchPage.mockResolvedValue({
			availability: "available",
			messages: [
				{ id: "m-u1", role: "user", content: "分析并提问", createdAt: 1 },
				{
					id: "m-long-sub",
					role: "assistant",
					content: longSubstantiveBody,
					createdAt: 2,
					meta: { assistantTier: "mid_turn_substantive_analysis" },
				},
				{
					id: "m-custom-decision",
					role: "tool",
					content: "{}",
					createdAt: 3,
					meta: {
						toolName: "AskUserQuestion",
						structuredDecisionDisplay: {
							decisionToolName: "AskUserQuestion",
							toolCallId: "ask-custom-1",
							resolutionState: "answered",
							pairingRole: "complete",
							questions: [
								{
									id: "q1",
									header: "方案",
									questionText: "选择哪一种？",
									options: [
										{ label: "Option X", description: null },
										{ label: "Option Y", description: null },
									],
									multiSelect: false,
									selectedOptionLabels: ["Neither"],
									freeTextNote: null,
									rawAnswerText: "Neither",
								},
							],
						},
					},
				},
				{
					id: "m-plan-rej",
					role: "tool",
					content: "补上单测后再执行",
					createdAt: 4,
					meta: {
						toolName: "ExitPlanMode",
						planLifecycle: {
							stage: "rejected_followup",
							toolCallId: "plan-rej-1",
							planText: null,
							planFilePath: null,
							approvalEvidence: null,
							followupInstructionText: "补上单测后再执行",
						},
					},
				},
			],
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-cursor-rvf",
		});

		await render(true);

		// 1. 带预设选项但用户输入自定义回答 Neither 时，界面明确展示「自定义回答：Neither」
		const customAnswerEl = container.querySelector('[data-decision-custom-answer="true"]');
		expect(customAnswerEl?.textContent).toContain("Neither");

		// 2. PlanLifecycleBlock 在 rejected_followup 且无 planText 时，只显示一次「补上单测后再执行」
		const planCard = container.querySelector('[data-plan-lifecycle-card=""]');
		expect(planCard).not.toBeNull();
		const occurrences = (planCard?.textContent ?? "").split("补上单测后再执行").length - 1;
		expect(occurrences).toBe(1);

		// 3. 即使在服务端偏好未到达前点击顶栏切换，也能立刻切换至「过程组」，并触发超 4 KiB 折叠分析 2 KiB 安全阀预览
		click("实质性分析：顶层");
		expect(container.textContent).toContain("实质性分析：过程组");
		click("1 步过程");
		const narrativeBlock = container.querySelector('[data-activity-group-narrative=""]');
		expect(narrativeBlock?.textContent).toContain("已截断预览");
		expect(narrativeBlock?.textContent).not.toContain("FINAL_HIDDEN_TAIL_TOKEN");
		click("展开完整正文");
		expect(narrativeBlock?.textContent).toContain("FINAL_HIDDEN_TAIL_TOKEN");
	});
});
