import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentTerminalPanel, describeState, getStateTagStyle } from "@/components/detail-panels/agent-terminal-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
	MobileFocusViewCollapsibleControlsProvider,
	useMobileFocusViewCollapsibleControls,
} from "@/hooks/use-mobile-focus-view-collapsible-controls";
import type {
	RuntimeAgentId,
	RuntimeExitCodexTaskConversationSessionPlanModeResponse,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import { beginTaskAgentSessionStartRequestInFlight } from "@/stores/task-agent-session-start-request-in-flight-store";
import { AGENT_TERMINAL_RESTART_ARIA_KEYSHORTCUTS } from "@/terminal/agent-terminal-restart-hotkey-descriptor";
import type { StaleAgentTerminalSessionAutomaticResumePhase } from "@/terminal/stale-agent-terminal-session-automatic-resume-scheduler";
import type { TerminalScrollbackTranscriptLogicalLine } from "@/terminal/terminal-scrollback-transcript-extraction";
import type { AgentInputShortcutInsertionFocusHandle } from "@/utils/keyboard-focus-handoff-to-agent-entry";
import type * as PlatformModule from "@/utils/platform";

// 返回类型直接绑定生产类型（而不是就地写一个窄结构），这样 transcript 逻辑行的形状再变时
// `tsc` 会在这里报错，而不是靠运行期是否恰好走到渲染路径来暴露漂移。
const {
	mockRefreshTerminal,
	mockResyncTerminalView,
	mockUseIsMobile,
	mockTerminalInput,
	mockReadScrollbackTranscript,
	mockHasRenderedAnyTerminalContent,
	mockAutomaticStaleSessionResumePhase,
	mockFocusTerminalInputAfterShortcutInsertion,
	mockIsRefreshing,
	mockExitCodexPlanMode,
	mockShowAppToast,
	mockFetchTaskConversationHistoryPage,
	mockReadCachedTaskConversationHistory,
	mockPlatformOverrides,
} = vi.hoisted(() => ({
	mockRefreshTerminal: vi.fn(async () => {}),
	mockResyncTerminalView: vi.fn(async () => {}),
	mockUseIsMobile: vi.fn(() => false),
	mockTerminalInput: vi.fn((_sequence: string) => true),
	mockReadScrollbackTranscript: vi.fn((): TerminalScrollbackTranscriptLogicalLine[] => []),
	mockHasRenderedAnyTerminalContent: vi.fn(() => true),
	mockAutomaticStaleSessionResumePhase: vi.fn((): StaleAgentTerminalSessionAutomaticResumePhase | null => null),
	mockFocusTerminalInputAfterShortcutInsertion: vi.fn(() => true),
	mockIsRefreshing: vi.fn(() => false),
	mockExitCodexPlanMode: vi.fn<() => Promise<RuntimeExitCodexTaskConversationSessionPlanModeResponse>>(),
	mockShowAppToast: vi.fn(),
	mockFetchTaskConversationHistoryPage: vi.fn(async () => ({
		availability: "available" as const,
		messages: [{ id: "native", role: "assistant" as const, content: "终端画面之外的原生转录", createdAt: 1 }],
		nextCursor: null,
		notice: null,
	})),
	mockReadCachedTaskConversationHistory: vi.fn(async () => null),
	mockPlatformOverrides: { isMacPlatform: null as boolean | null },
}));

vi.mock("@/utils/platform", async (importOriginal) => {
	const actual = (await importOriginal()) as typeof PlatformModule;
	return {
		...actual,
		get isMacPlatform() {
			return mockPlatformOverrides.isMacPlatform ?? actual.isMacPlatform;
		},
	};
});

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: { exitCodexTaskConversationSessionPlanMode: { mutate: mockExitCodexPlanMode } },
	}),
}));
vi.mock("@/components/app-toaster", () => ({ showAppToast: mockShowAppToast }));

const shellControllerFocus = vi.hoisted(() => ({ current: null as (() => void) | null }));
vi.mock("@/terminal/use-persistent-terminal-session", () => ({
	usePersistentTerminalSession: ({ onControllerFocus }: { onControllerFocus: () => void }) => {
		shellControllerFocus.current = onControllerFocus;
		const [isSearchOpen, setIsSearchOpen] = useState(false);
		return {
			containerRef: { current: null },
			lastError: null,
			hasRenderedAnyTerminalContent: mockHasRenderedAnyTerminalContent(),
			isStopping: false,
			isRefreshing: mockIsRefreshing(),
			isResyncingTerminalView: false,
			automaticStaleSessionResumePhase: mockAutomaticStaleSessionResumePhase(),
			isSearchOpen,
			searchOpenRequestKey: 0,
			searchResults: { resultCount: 0, resultIndex: -1 },
			isScrolledAwayFromLatest: false,
			clearTerminal: vi.fn(),
			closeTerminalSearch: () => setIsSearchOpen(false),
			findNextInTerminal: vi.fn(() => false),
			findPreviousInTerminal: vi.fn(() => false),
			openTerminalSearch: () => setIsSearchOpen(true),
			refreshTerminal: mockRefreshTerminal,
			resyncTerminalView: mockResyncTerminalView,
			scrollTerminalToLatest: vi.fn(),
			focusTerminalInputAfterShortcutInsertion: mockFocusTerminalInputAfterShortcutInsertion,
			stopTerminal: vi.fn(async () => {}),
		};
	},
}));

vi.mock("@/runtime/task-conversation-history-query", () => ({
	fetchTaskConversationHistoryPage: mockFetchTaskConversationHistoryPage,
	readCachedTaskConversationHistory: mockReadCachedTaskConversationHistory,
}));

vi.mock("@/hooks/use-is-mobile", () => ({
	useIsMobile: () => mockUseIsMobile(),
}));

vi.mock("@/terminal/terminal-controller-registry", () => {
	const controller = { input: mockTerminalInput, paste: vi.fn(() => true) };
	return {
		getTerminalController: () => controller,
		readTerminalScrollbackTranscript: () => mockReadScrollbackTranscript(),
	};
});

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => undefined,
}));

/** 一条只有单段默认样式的 transcript 逻辑行，形状与提取层产出的生产类型一致。 */
function createTranscriptLogicalLine(
	text: string,
	sourceBufferRowIndex: number,
): TerminalScrollbackTranscriptLogicalLine {
	return {
		text,
		segments: [
			{
				text,
				foregroundColor: null,
				backgroundColor: null,
				isBold: false,
				isDim: false,
				isItalic: false,
				isUnderline: false,
				isStrikethrough: false,
				isInverse: false,
				isInvisible: false,
			},
		],
		sourceBufferRowIndex,
	};
}

function createSummary(agentId: RuntimeAgentId, taskId = "task-1"): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId,
		workspacePath: "/tmp/repo",
		pid: 123,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

function createIdleCodexSummary(taskId = "task-1"): RuntimeTaskSessionSummary {
	const incarnationId = "281fd234-c6df-4563-ae2b-c9b2e33541f1";
	return {
		...createSummary("codex", taskId),
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		runtimeSessionIncarnationId: incarnationId,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: `native-${taskId}`,
			transcriptPath: null,
			observedAt: 1,
		},
		codexNativeSessionControlEndpoint: {
			socketPath: "/isolated/control.sock",
			workspaceId: "workspace-1",
			conversationSessionId: taskId,
			runtimeSessionIncarnationId: incarnationId,
		},
	};
}

/**
 * 确认弹窗走 Radix Portal，挂在 document.body 上而不是测试容器里 —— 只查 container 会永远查不到它。
 */
function findPortalButtonByLabel(label: string): HTMLButtonElement | null {
	return [...document.body.querySelectorAll("button")].find((button) => button.textContent?.trim() === label) ?? null;
}

describe("AgentTerminalPanel", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		mockRefreshTerminal.mockClear();
		mockFocusTerminalInputAfterShortcutInsertion.mockClear();
		mockResyncTerminalView.mockClear();
		mockTerminalInput.mockClear();
		mockReadScrollbackTranscript.mockClear();
		mockUseIsMobile.mockReturnValue(false);
		mockHasRenderedAnyTerminalContent.mockReturnValue(true);
		mockAutomaticStaleSessionResumePhase.mockReturnValue(null);
		mockIsRefreshing.mockReturnValue(false);
		mockExitCodexPlanMode.mockReset().mockResolvedValue({ status: "exited" });
		mockShowAppToast.mockClear();
	});

	afterEach(() => {
		vi.useRealTimers();
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it.each(["desktop", "compact", "focus", "mobile_focus"])(
		"%s 的共享工具提供当前侧会话的退出入口，不需要原生模式提示",
		async (layout) => {
			const toolbarHost = document.body.appendChild(document.createElement("div"));
			mockUseIsMobile.mockReturnValue(layout === "mobile_focus");
			const summary = createIdleCodexSummary("collaborator-1");
			try {
				await act(async () =>
					root.render(
						<TooltipProvider>
							<AgentTerminalPanel
								taskId="collaborator-1"
								workspaceId="workspace-1"
								summary={summary}
								showSessionToolbar={layout === "desktop"}
								headerInformationContent={layout.includes("focus") ? <span>侧会话信息</span> : undefined}
								mobileHeaderToolbarElement={toolbarHost}
							/>
						</TooltipProvider>,
					),
				);
				if (layout !== "compact")
					await act(async () =>
						document.querySelector<HTMLButtonElement>('[aria-label="终端工具与更多信息"]')!.click(),
					);
				await act(async () => findPortalButtonByLabel("退出计划模式")!.click());
				expect(mockExitCodexPlanMode).toHaveBeenCalledWith({
					taskConversationSessionId: "collaborator-1",
					expectedRuntimeSessionIncarnationId: summary.runtimeSessionIncarnationId,
					expectedNativeConversationSessionId: "native-collaborator-1",
				});
				expect(mockShowAppToast).toHaveBeenCalledWith(
					expect.objectContaining({ intent: "success", message: "已退出计划模式" }),
				);
				expect(mockTerminalInput).not.toHaveBeenCalled();
				expect(mockRefreshTerminal).not.toHaveBeenCalled();
			} finally {
				toolbarHost.remove();
			}
		},
	);

	it("切换等待期间阻止重复点击，关闭再打开工具菜单仍保留进度", async () => {
		let finish!: (response: RuntimeExitCodexTaskConversationSessionPlanModeResponse) => void;
		mockExitCodexPlanMode.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		await act(async () =>
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel taskId="task-1" workspaceId="workspace-1" summary={createIdleCodexSummary()} />
				</TooltipProvider>,
			),
		);
		const trigger = container.querySelector<HTMLButtonElement>('[aria-label="终端工具与更多信息"]')!;
		await act(async () => trigger.click());
		const button = findPortalButtonByLabel("退出计划模式")!;
		await act(async () => {
			button.click();
			button.click();
		});
		expect(mockExitCodexPlanMode).toHaveBeenCalledTimes(1);
		expect(findPortalButtonByLabel("正在退出计划模式…")?.disabled).toBe(true);
		await act(async () => trigger.click());
		await act(async () => trigger.click());
		expect(findPortalButtonByLabel("正在退出计划模式…")?.disabled).toBe(true);
		await act(async () => finish({ status: "already_default" }));
		expect(mockShowAppToast).toHaveBeenCalledWith(expect.objectContaining({ message: "当前已是默认模式" }));
	});

	it.each(["rejected", "unconfirmed"] as const)("%s 如实显示原因，不冒充成功", async (status) => {
		mockExitCodexPlanMode.mockResolvedValue({ status, error: "原生状态尚未确认，请重试" });
		await act(async () =>
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createIdleCodexSummary()}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			),
		);
		await act(async () => findPortalButtonByLabel("退出计划模式")!.click());
		expect(mockShowAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ intent: "danger", message: "原生状态尚未确认，请重试" }),
		);
		expect(findPortalButtonByLabel("退出计划模式")?.disabled).toBe(false);
	});

	it("请求未完成时切换会话，不把旧会话结果显示为新会话成功", async () => {
		let finish!: (response: RuntimeExitCodexTaskConversationSessionPlanModeResponse) => void;
		mockExitCodexPlanMode.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const render = (taskId: string) =>
			act(async () =>
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId={taskId}
							workspaceId="workspace-1"
							summary={createIdleCodexSummary(taskId)}
							showSessionToolbar={false}
						/>
					</TooltipProvider>,
				),
			);
		await render("task-1");
		await act(async () => findPortalButtonByLabel("退出计划模式")!.click());
		await render("collaborator-1");
		expect(findPortalButtonByLabel("退出计划模式")?.disabled).toBe(false);
		await act(async () => finish({ status: "exited" }));
		expect(mockShowAppToast).not.toHaveBeenCalled();
	});

	it.each([
		["stopped", "exited"],
		["stopped", "rejected"],
		["stopped", "request_error"],
		["missing_process", "exited"],
		["missing_endpoint", "exited"],
		["endpoint_restored_after_invalidation", "exited"],
		["changed_endpoint", "request_error"],
		["busy", "exited"],
		["question", "request_error"],
		["read_only", "exited"],
	] as const)("同一运行代和原生身份在 %s 后忽略迟到的 %s 回执", async (condition, outcome) => {
		let resolveModeExitRequest!: (response: RuntimeExitCodexTaskConversationSessionPlanModeResponse) => void;
		let rejectModeExitRequest!: (error: Error) => void;
		mockExitCodexPlanMode.mockImplementationOnce(
			() =>
				new Promise((resolve, reject) => {
					resolveModeExitRequest = resolve;
					rejectModeExitRequest = reject;
				}),
		);
		const render = (summary: RuntimeTaskSessionSummary, isSessionReadOnly = false) =>
			act(async () =>
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={summary}
							taskColumnId={isSessionReadOnly ? "trash" : "in_progress"}
							showSessionToolbar={false}
						/>
					</TooltipProvider>,
				),
			);
		const initialSummary = createIdleCodexSummary();
		await render(initialSummary);
		await act(async () => findPortalButtonByLabel("退出计划模式")!.click());
		expect(mockExitCodexPlanMode).toHaveBeenCalledTimes(1);
		const invalidatedSummary = { ...initialSummary };
		if (condition === "stopped") {
			invalidatedSummary.pid = null;
			invalidatedSummary.turnOwner = "user";
			invalidatedSummary.liveness = "interrupted";
			invalidatedSummary.userTurnKind = "interrupted";
		}
		if (condition === "missing_process") invalidatedSummary.pid = null;
		if (condition === "missing_endpoint" || condition === "endpoint_restored_after_invalidation")
			invalidatedSummary.codexNativeSessionControlEndpoint = null;
		if (condition === "changed_endpoint") {
			invalidatedSummary.codexNativeSessionControlEndpoint = {
				...initialSummary.codexNativeSessionControlEndpoint!,
				socketPath: "/isolated/replacement-control.sock",
			};
		}
		if (condition === "busy") {
			invalidatedSummary.turnOwner = "agent";
			invalidatedSummary.userTurnKind = null;
		}
		if (condition === "question") invalidatedSummary.userTurnKind = "question";
		await render(invalidatedSummary, condition === "read_only");
		if (condition === "endpoint_restored_after_invalidation") await render(initialSummary);
		await act(async () => {
			if (outcome === "request_error") rejectModeExitRequest(new Error("控制端点已断开"));
			else if (outcome === "rejected") resolveModeExitRequest({ status: "rejected", error: "会话已经停止" });
			else resolveModeExitRequest({ status: "exited" });
		});
		expect(mockShowAppToast).not.toHaveBeenCalled();
	});

	it.each(["conversation-a", "conversation-b"] as const)(
		"A→B→A 保留两个目标等待，%s 完成不会清除另一目标",
		async (completedConversationSessionId) => {
			const modeExitRequestResolvers = new Map<
				string,
				(response: RuntimeExitCodexTaskConversationSessionPlanModeResponse) => void
			>();
			for (const conversationSessionId of ["conversation-a", "conversation-b"]) {
				mockExitCodexPlanMode.mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							modeExitRequestResolvers.set(conversationSessionId, resolve);
						}),
				);
			}
			const render = (conversationSessionId: string) =>
				act(async () =>
					root.render(
						<TooltipProvider>
							<AgentTerminalPanel
								taskId={conversationSessionId}
								workspaceId="workspace-1"
								summary={createIdleCodexSummary(conversationSessionId)}
								showSessionToolbar={false}
							/>
						</TooltipProvider>,
					),
				);
			await render("conversation-a");
			await act(async () => findPortalButtonByLabel("退出计划模式")!.click());
			await render("conversation-b");
			await act(async () => findPortalButtonByLabel("退出计划模式")!.click());
			await render("conversation-a");
			const pendingConversationAButton = findPortalButtonByLabel("正在退出计划模式…");
			expect(pendingConversationAButton?.disabled).toBe(true);
			await act(async () => pendingConversationAButton!.click());
			expect(mockExitCodexPlanMode).toHaveBeenCalledTimes(2);
			await render(completedConversationSessionId);
			await act(async () => modeExitRequestResolvers.get(completedConversationSessionId)!({ status: "exited" }));
			expect(findPortalButtonByLabel("退出计划模式")?.disabled).toBe(false);
			const remainingConversationSessionId =
				completedConversationSessionId === "conversation-a" ? "conversation-b" : "conversation-a";
			await render(remainingConversationSessionId);
			const remainingPendingButton = findPortalButtonByLabel("正在退出计划模式…");
			expect(remainingPendingButton?.disabled).toBe(true);
			await act(async () => remainingPendingButton!.click());
			expect(mockExitCodexPlanMode).toHaveBeenCalledTimes(2);
			await act(async () => modeExitRequestResolvers.get(remainingConversationSessionId)!({ status: "exited" }));
			expect(findPortalButtonByLabel("退出计划模式")?.disabled).toBe(false);
		},
	);

	it.each(["busy", "question", "missing_endpoint", "done", "claude"])("%s 会话不会调用退出接口", async (condition) => {
		const summary = createIdleCodexSummary();
		if (condition === "busy") {
			summary.turnOwner = "agent";
			summary.userTurnKind = null;
		}
		if (condition === "question") summary.userTurnKind = "question";
		if (condition === "missing_endpoint") summary.codexNativeSessionControlEndpoint = null;
		if (condition === "claude") summary.agentId = "claude";
		await act(async () =>
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={summary}
						taskColumnId={condition === "done" ? "trash" : "in_progress"}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			),
		);
		const button = findPortalButtonByLabel("退出计划模式");
		if (condition === "done" || condition === "claude") expect(button).toBeNull();
		else expect(button?.disabled).toBe(true);
		expect(mockExitCodexPlanMode).not.toHaveBeenCalled();
	});

	it("手机导航收起时，搜索可见且不联动上方导航", async () => {
		mockUseIsMobile.mockReturnValue(true);
		const toolbarHost = document.body.appendChild(document.createElement("div"));
		function MobileTerminalSearchHarness() {
			const controls = useMobileFocusViewCollapsibleControls({ enabled: true, focusedTaskIdentity: "task-1" });
			return (
				<MobileFocusViewCollapsibleControlsProvider value={controls}>
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={createSummary("codex")}
							showSessionToolbar={false}
							headerInformationContent={<span>会话信息</span>}
							mobileHeaderToolbarElement={toolbarHost}
						/>
					</TooltipProvider>
				</MobileFocusViewCollapsibleControlsProvider>
			);
		}
		try {
			await act(async () => root.render(<MobileTerminalSearchHarness />));
			expect(container.querySelector<HTMLElement>("[data-mobile-focus-view-terminal-toolbar]")?.hidden).toBe(true);
			await act(async () =>
				toolbarHost.querySelector<HTMLButtonElement>('[aria-label="终端工具与更多信息"]')!.click(),
			);
			await act(async () =>
				document.querySelector<HTMLButtonElement>('button[aria-label="Find in terminal"]')!.click(),
			);
			const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Find in terminal"]');
			expect(searchInput).not.toBeNull();
			expect(searchInput!.closest("[hidden]")).toBeNull();
			expect(container.querySelector<HTMLElement>("[data-mobile-focus-view-terminal-toolbar]")?.hidden).toBe(true);
		} finally {
			toolbarHost.remove();
		}
	});

	it.each([true, false])("重启立即显示等待提示，长等待显示时长，完成后清理（完整工具栏=%s）", (showSessionToolbar) => {
		vi.useFakeTimers();
		const renderPanel = () =>
			act(() =>
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={createSummary("codex")}
							showSessionToolbar={showSessionToolbar}
						/>
					</TooltipProvider>,
				),
			);
		mockIsRefreshing.mockReturnValue(true);
		renderPanel();
		expect(container.textContent).toContain("正在重启会话，等待运行时响应…");
		expect(container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]')?.disabled).toBe(true);
		act(() => vi.advanceTimersByTime(15_000));
		expect(container.textContent).toContain("已等待 15 秒");
		mockIsRefreshing.mockReturnValue(false);
		renderPanel();
		expect(container.textContent).not.toContain("已等待");
		expect(container.textContent).not.toContain("正在重启会话");
		expect(container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]')?.disabled).toBe(false);
	});

	it("shows restart in the compact terminal header without requiring a close button", () => {
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createSummary("codex")}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});

		const refreshButton = container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]');
		expect(refreshButton).not.toBeNull();
		expect(refreshButton?.disabled).toBe(false);
		expect(container.querySelector('[aria-label="Close terminal"]')).toBeNull();

		// createSummary 是 running = 活跃回合，所以这一下点出来的是确认弹窗，不是直接重启。
		act(() => {
			refreshButton?.click();
		});
		expect(mockRefreshTerminal).not.toHaveBeenCalled();

		act(() => {
			findPortalButtonByLabel("Restart session")?.click();
		});
		expect(mockRefreshTerminal).toHaveBeenCalledTimes(1);
	});

	it("桌面阅读入口读取原生转录并保留终端与阅读组件", async () => {
		mockUseIsMobile.mockReturnValue(false);
		mockReadScrollbackTranscript.mockReturnValue([createTranscriptLogicalLine("earlier output", 0)]);

		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createSummary("codex")}
						showSessionToolbar
					/>
				</TooltipProvider>,
			);
		});

		const toggle = container.querySelector<HTMLButtonElement>('[aria-label="以文档阅读会话记录"]');
		expect(toggle).not.toBeNull();
		expect(toggle?.getAttribute("aria-pressed")).toBe("false");

		act(() => {
			toggle?.click();
		});

		// 阅读视图叠加在 xterm 之上；xterm 容器仍留在 DOM 里（终端不卸载、PTY 继续跑）。
		expect(container.querySelector('[aria-label="搜索已加载记录"]')).not.toBeNull();
		expect(container.querySelector(".kb-terminal-container")).not.toBeNull();
		await act(async () => {});
		expect(container.textContent).toContain("终端画面之外的原生转录");
		expect(mockReadScrollbackTranscript).not.toHaveBeenCalled();

		const backToTerminal = container.querySelector<HTMLButtonElement>('[aria-label="返回实时终端"]');
		expect(backToTerminal?.getAttribute("aria-pressed")).toBe("true");
		act(() => {
			backToTerminal?.click();
		});
		expect(
			container
				.querySelector("[data-task-conversation-transcript-document-reader]")
				?.closest("[data-terminal-context-split-pane]")
				?.classList.contains("hidden"),
		).toBe(true);
	});

	it.each(["__home_terminal__", "__detail_terminal__:task-1"])("查看输出先关闭 %s 的阅读遮罩再聚焦", (taskId) => {
		mockReadScrollbackTranscript.mockReturnValue([createTranscriptLogicalLine("旧快照", 0)]);
		act(() =>
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel taskId={taskId} workspaceId="workspace-1" summary={null} />
				</TooltipProvider>,
			),
		);
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="以文档阅读会话记录"]')?.click());
		const reader = container.querySelector('[aria-label="筛选终端输出"]');
		expect(reader).not.toBeNull();
		expect(reader?.closest(".hidden")).toBeNull();
		mockFocusTerminalInputAfterShortcutInsertion.mockImplementationOnce(() => {
			expect(!reader?.isConnected || Boolean(reader.closest(".hidden"))).toBe(true);
			return true;
		});
		act(() => shellControllerFocus.current?.());
		expect(mockFocusTerminalInputAfterShortcutInsertion).toHaveBeenCalledOnce();
	});

	it("普通 shell 保留终端缓冲区阅读", () => {
		mockReadScrollbackTranscript.mockReturnValue([createTranscriptLogicalLine("shell 输出", 0)]);
		act(() =>
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel taskId="__detail_terminal__:task-1" workspaceId="workspace-1" summary={null} />
				</TooltipProvider>,
			),
		);
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="以文档阅读会话记录"]')?.click());
		expect(container.querySelector('[aria-label="筛选终端输出"]')).not.toBeNull();
		expect(mockReadScrollbackTranscript).toHaveBeenCalled();
		expect(container.querySelector("[data-task-conversation-transcript-document-reader]")).toBeNull();
	});

	it("同一任务切换文档和终端保留长消息收起状态，切到别的任务再回来才重新展开", () => {
		const open = (taskId: string) =>
			act(() => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId={taskId}
							workspaceId="workspace-1"
							summary={createSummary("codex", taskId)}
							messageComposer={{
								target: {
									workspaceId: "workspace-1",
									taskId,
									conversationSessionId: taskId,
									taskCreatedAtEpochMs: 1,
									taskTitle: "长消息查看状态",
								},
								isAgentTurnRunning: true,
							}}
						/>
					</TooltipProvider>,
				);
			});
		const click = (name: string) =>
			act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click());
		const overlay = () =>
			container.querySelector('[data-terminal-live-split-pane] [data-testid="task-message-composer"]');
		open("task-1");
		const terminal = container.querySelector(".kb-terminal-container")!;
		act(() => {
			terminal.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		});
		expect(overlay()?.getAttribute("data-expanded")).toBe("true");
		for (const input of ["paste", "compositionstart"]) {
			act(() => {
				terminal.dispatchEvent(new Event(input, { bubbles: true }));
			});
			expect(overlay()?.getAttribute("data-expanded")).toBe("false");
			click("写长消息");
		}
		click("收起输入栏");
		click("以文档阅读会话记录");
		expect(overlay()).toBeNull();
		click("返回实时终端");
		expect(overlay()?.getAttribute("data-expanded")).toBe("false");
		open("task-2");
		expect(overlay()?.getAttribute("data-expanded")).toBe("true");
		open("task-1");
		expect(overlay()?.getAttribute("data-expanded")).toBe("true");
	});

	it("快捷输入聚焦在 context_only 态自动退回 split 露出终端输入，split 态保持对开不强关", () => {
		const shortcutInputFocusHandleRef = createRef<AgentInputShortcutInsertionFocusHandle>();
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createSummary("codex")}
						messageComposer={{
							target: {
								workspaceId: "workspace-1",
								taskId: "task-1",
								conversationSessionId: "task-1",
								taskCreatedAtEpochMs: 1,
								taskTitle: "终端输入测试",
							},
							isAgentTurnRunning: false,
						}}
						shortcutInputFocusHandleRef={shortcutInputFocusHandleRef}
					/>
				</TooltipProvider>,
			);
		});
		const overlay = () =>
			container.querySelector('[data-terminal-live-split-pane] [data-testid="task-message-composer"]');
		expect(overlay()?.getAttribute("data-expanded")).toBe("true");
		act(() => {
			container.querySelector<HTMLButtonElement>('[aria-label="以文档阅读会话记录"]')?.click();
		});
		expect(overlay()).toBeNull();
		expect(container.querySelectorAll('[data-testid="task-message-composer"]')).toHaveLength(1);
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("context_only");
		expect(container.querySelector('[aria-label="搜索已加载记录"]')).not.toBeNull();
		mockFocusTerminalInputAfterShortcutInsertion.mockImplementationOnce(() => {
			expect(
				container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
			).toBe("split");
			expect(container.querySelector("[data-terminal-live-split-pane]")?.classList.contains("hidden")).toBe(false);
			expect(container.querySelector("[data-terminal-context-split-pane]")?.classList.contains("hidden")).toBe(
				false,
			);
			return true;
		});
		act(() => {
			expect(shortcutInputFocusHandleRef.current?.focusAgentInputAfterShortcutInsertion()).toBe(true);
		});
		expect(mockFocusTerminalInputAfterShortcutInsertion).toHaveBeenCalledOnce();
		expect(overlay()?.getAttribute("data-expanded")).toBe("false");
		// 已在 split 态时再次快捷插入：保持 split 不强制关闭摘要对照
		act(() => {
			expect(shortcutInputFocusHandleRef.current?.focusAgentInputAfterShortcutInsertion()).toBe(true);
		});
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("split");
		expect(mockTerminalInput).not.toHaveBeenCalled();
	});

	it("shows the virtual key bar only on mobile and sends the exact control sequences", () => {
		mockUseIsMobile.mockReturnValue(false);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createSummary("codex")}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector('[aria-label="Arrow up"]')).toBeNull();

		mockUseIsMobile.mockReturnValue(true);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createSummary("codex")}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});

		act(() => {
			container
				.querySelector<HTMLButtonElement>('[aria-label="Interrupt the agent, or clear the current input line"]')
				?.click();
		});
		vi.useFakeTimers();
		act(() => {
			container
				.querySelector<HTMLButtonElement>(
					'[aria-label="Send Escape; hold for double Escape (open rewind history)"]',
				)
				?.click();
		});
		act(() => vi.advanceTimersByTime(100));
		act(() => {
			container.querySelector<HTMLButtonElement>('[aria-label="Arrow up"]')?.click();
		});

		expect(mockTerminalInput.mock.calls.map((call) => call[0])).toEqual(["\u0003", "\u001b", "\u001b[A"]);
	});

	it("keeps the virtual key bar off synthetic shell terminals, which are not agent TUIs", () => {
		mockUseIsMobile.mockReturnValue(true);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="__detail_terminal__:task-1"
						workspaceId="workspace-1"
						summary={createSummary("codex", "__detail_terminal__:task-1")}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[aria-label="Arrow up"]')).toBeNull();
	});

	it("does not show refresh for compact synthetic home terminals", () => {
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="__home_terminal__"
						workspaceId="workspace-1"
						summary={createSummary("codex", "__home_terminal__")}
						showSessionToolbar={false}
						minimalHeaderTitle="Agent"
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[aria-label="Restart agent session"]')).toBeNull();
		expect(container.querySelector('[aria-label="Find in terminal"]')).not.toBeNull();
	});

	// channel B（distinction ②）：终端 agent 进程已退（liveness="exited"）时面板顶部提示「stream closed」。
	it("exited（终端进程已退 = awaiting_review + pid null）→ 顶部显示 Terminal stream closed 提示", () => {
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={{ ...createSummary("codex"), state: "awaiting_review", pid: null }}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});
		expect(container.textContent).toContain("Terminal stream closed");
	});

	it("信任未完成退出时，隐藏工具栏仍能看到中断原因", () => {
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={{
							...createSummary("claude"),
							turnOwner: "user",
							liveness: "interrupted",
							userTurnKind: "interrupted",
							startupBlocker: "claude_workspace_trust",
							pid: null,
						}}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});
		expect(container.textContent).toContain("目录信任未完成，Claude 已退出");
	});

	it("live awaiting（进程仍在，pid 非 null）→ 不显示 stream closed 提示", () => {
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={{ ...createSummary("codex"), state: "awaiting_review", pid: 123 }}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});
		expect(container.textContent).not.toContain("Terminal stream closed");
	});

	it("Kimi 活体中断显示已中断，终端保持存活且可以继续输入", () => {
		mockUseIsMobile.mockReturnValue(true);
		const summary: RuntimeTaskSessionSummary = {
			...createSummary("kimi"),
			state: "awaiting_review",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "interrupted",
			reviewReason: "interrupted",
			latestHookActivity: {
				activityText: "Resumed after user input",
				toolName: null,
				toolInputSummary: null,
				finalMessage: null,
				hookEventName: "UserPromptSubmit",
				notificationType: null,
				source: "kimi",
			},
		};
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel taskId="task-1" workspaceId="workspace-1" summary={summary} showSessionToolbar />
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("已中断");
		expect(container.textContent).not.toContain("Ready for review");
		expect(container.textContent).not.toContain("Running");
		expect(container.textContent).not.toContain("Terminal stream closed");
		expect(getStateTagStyle(summary)).toBe("danger");
		const arrowUpButton = container.querySelector<HTMLButtonElement>('[aria-label="Arrow up"]');
		expect(arrowUpButton).not.toBeNull();
		expect(arrowUpButton?.disabled).toBe(false);
		act(() => {
			arrowUpButton?.click();
		});
		expect(mockTerminalInput).toHaveBeenCalledWith("\u001b[A");
		expect(summary).toMatchObject({ liveness: "live", pid: 123 });
	});

	// ②-prep × ②-visible 合成反证：Cline SDK 在进程内运行、awaiting 恒 live，即便 pid null 也绝不误报 stream closed。
	it("Cline awaiting（pid null 但 in-process）→ 不显示 stream closed（harness-aware 恒 live）", () => {
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={{ ...createSummary("cline"), state: "awaiting_review", pid: null }}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});
		expect(container.textContent).not.toContain("Terminal stream closed");
	});

	it("running（agent 回合）→ 不显示 stream closed 提示", () => {
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createSummary("codex")}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});
		expect(container.textContent).not.toContain("Terminal stream closed");
	});

	// ── 「重启后 TUI 全白且重启按钮不可用」的前端回归护栏 ──────────────────────────────────
	// 会话在首轮结束前被系统重启 / 本地 redeploy 打断后，新运行时既没有快照可发也不会再有输出，
	// 而 summary.agentId 恰恰是这类中断里最容易丢的字段。以前这两件事叠在一起就是：一块纯白的 div，
	// 外加一个被 `summary.agentId !== null` 判据灰掉的「重启终端会话」按钮 —— 无解释、无出路。

	function createBlankInterruptedSummary(
		overrides: Partial<RuntimeTaskSessionSummary> = {},
	): RuntimeTaskSessionSummary {
		return {
			taskId: "task-1",
			state: "idle",
			agentId: null,
			workspacePath: null,
			pid: null,
			startedAt: null,
			updatedAt: 1,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			...overrides,
		} as RuntimeTaskSessionSummary;
	}

	it("空终端 + agentId 未知 → 给出可解释空态，且重启按钮可点", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary()}
						showSessionToolbar={false}
						minimalHeaderTitle="Terminal"
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("This session is no longer running.");
		expect(container.textContent).toContain("machine restart or a local redeploy");
		const refreshButton = container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]');
		expect(refreshButton?.disabled).toBe(false);
		const emptyNotice = [...container.querySelectorAll("div")].find(
			(element) =>
				element.className.includes("max-w-md") &&
				element.textContent?.includes("This session is no longer running."),
		);
		expect(emptyNotice?.className).toContain("select-none");
	});

	it("从未启动的主会话交接目标（含预填原生复刻身份）不误报随上个 runtime 结束，且居中与工具栏重启按钮均禁用", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-conversation-session-target"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary({
							taskId: "task-conversation-session-target",
							agentId: "antigravity",
							workspacePath: "/repo/worktree",
							agentNativeConversationSessionIdentity: {
								sourceAgentId: "antigravity",
								nativeSessionId: "prepared-fork-native-id",
								transcriptPath: "/tmp/forked.jsonl",
								observedAt: 1,
							},
						})}
						taskAgentSessionLaunchHistoryEvidence="launched_before"
						pendingMainSessionHandoverTargetState="failed"
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("主会话交接暂未完成。");
		expect(container.textContent).not.toContain("取消本次交接");
		expect(container.textContent).not.toContain("It most likely ended with the previous runtime");
		const restartButtons = [...container.querySelectorAll("button")].filter((button) =>
			button.textContent?.includes("Restart terminal session"),
		);
		expect(restartButtons).toHaveLength(0);
		const toolbarRestartButton = container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]');
		expect(toolbarRestartButton?.disabled).toBe(true);
	});

	it("空态里的重启按钮真的会发起重启", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary()}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		const restartButtons = [...container.querySelectorAll("button")].filter((button) =>
			button.textContent?.includes("Restart terminal session"),
		);
		expect(restartButtons).toHaveLength(1);
		act(() => {
			restartButtons[0]?.click();
		});
		expect(mockRefreshTerminal).toHaveBeenCalledTimes(1);
	});

	it("会话是被回收掉的 → 空态换成回收措辞（契约要求 UI 讲清楚，而不是留个空终端）", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary({
							agentSessionRuntimeReclamationOutcome: {
								runtimeSessionIncarnationId: "incarnation-1",
								sessionTransport: "pty_terminal",
								reclamationTrigger: "response_generation_grace_period_expired",
								attemptedAt: 1,
								completedAt: 2,
								rootProcessExitConfirmed: true,
								descendantProcessesExitConfirmed: true,
								survivingDescendantPids: [],
								usedForcefulEscalation: false,
								releasedResources: ["pty"],
								failureReason: null,
								nextRetryAt: null,
							},
						})}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("reclaimed after sitting idle past its retention window");
		expect(container.textContent).not.toContain("This session is no longer running.");
	});

	// 打开任务时的陈旧会话自动续跑在路上：空态要说明正在续跑，且不给任何会和它抢 per-task 闸门的重启入口——
	// 日志里有过续跑 6 秒后用户点重启、把刚起的进程杀掉重来的实例。
	it.each(["waiting_for_visible_dwell", "resume_request_in_flight"] as const)(
		"自动续跑进行中（%s）→ 空态说明正在续跑，重启按钮禁用、不给续跑按钮",
		(phase) => {
			mockHasRenderedAnyTerminalContent.mockReturnValue(false);
			mockAutomaticStaleSessionResumePhase.mockReturnValue(phase);
			act(() => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={createBlankInterruptedSummary({ agentId: "claude" })}
							showSessionToolbar={false}
						/>
					</TooltipProvider>,
				);
			});

			expect(container.textContent).toContain("Resuming the previous conversation…");
			expect(container.textContent).not.toContain("This session is no longer running.");
			const restartButton = container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]');
			expect(restartButton?.disabled).toBe(true);
			expect(
				[...container.querySelectorAll("button")].some((button) =>
					button.textContent?.includes("Restart terminal session"),
				),
			).toBe(false);
		},
	);

	it("自动续跑进行中、屏幕上还有旧输出 → 顶部横幅显示正在续跑，而不是「输出到此为止」", () => {
		mockAutomaticStaleSessionResumePhase.mockReturnValue("resume_request_in_flight");
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={{ ...createSummary("claude"), state: "awaiting_review", pid: null }}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("Resuming the previous conversation…");
		expect(container.textContent).not.toContain("The output above is final.");
	});

	it("当前活体是被空闲回收结束的 → 横幅说明打开即自动续跑，而不是「输出到此为止」", () => {
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={{
							...createSummary("claude"),
							state: "awaiting_review",
							pid: null,
							runtimeSessionIncarnationId: "incarnation-1",
							agentSessionRuntimeReclamationOutcome: {
								runtimeSessionIncarnationId: "incarnation-1",
								sessionTransport: "pty_terminal",
								reclamationTrigger: "response_generation_grace_period_expired",
								attemptedAt: 1,
								completedAt: 2,
								rootProcessExitConfirmed: true,
								descendantProcessesExitConfirmed: true,
								survivingDescendantPids: [],
								usedForcefulEscalation: true,
								releasedResources: ["pty"],
								failureReason: null,
								nextRetryAt: null,
							},
						}}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("reclaimed after sitting idle. It resumes when you open the task");
		expect(container.textContent).not.toContain("The output above is final.");
	});

	// 回收记录写了 failureReason（PTY 根进程已退、但 SIGKILL 后仍有后代存活）：资格判定不自动续跑，
	// 横幅也不能承诺「打开即续跑」，回落为原文案。
	it("当前活体的回收记录带 failureReason → 横幅不承诺自动续跑，回落为「输出到此为止」", () => {
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={{
							...createSummary("claude"),
							state: "awaiting_review",
							pid: null,
							runtimeSessionIncarnationId: "incarnation-1",
							agentSessionRuntimeReclamationOutcome: {
								runtimeSessionIncarnationId: "incarnation-1",
								sessionTransport: "pty_terminal",
								reclamationTrigger: "response_generation_grace_period_expired",
								attemptedAt: 1,
								completedAt: 2,
								rootProcessExitConfirmed: true,
								descendantProcessesExitConfirmed: false,
								survivingDescendantPids: [4242],
								usedForcefulEscalation: true,
								releasedResources: ["pty"],
								failureReason: "SIGKILL 后仍有 1 个后代进程存活",
								nextRetryAt: 3,
							},
						}}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain(
			"Terminal stream closed — the agent process has exited. The output above is final.",
		);
		expect(container.textContent).not.toContain("It resumes when you open the task");
	});

	it("对话面板 agent（Cline）仍然禁用重启，且空态不给重启按钮", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary({ agentId: "cline" })}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		const refreshButton = container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]');
		expect(refreshButton?.disabled).toBe(true);
		expect(
			[...container.querySelectorAll("button")].filter((button) =>
				button.textContent?.includes("Restart terminal session"),
			),
		).toHaveLength(0);
	});

	it("detail shell 终端既不给重启按钮也不给空态（它不是 agent 会话）", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="__detail_terminal__:task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary({ taskId: "__detail_terminal__:task-1" })}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[aria-label="Restart agent session"]')).toBeNull();
		expect(container.textContent).not.toContain("This session is no longer running.");
	});

	it("终端有内容时不显示空态（哪怕会话已经不跑了）", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(true);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary()}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).not.toContain("This session is no longer running.");
	});

	// ── 「新任务在高负载下起不来」的前端回归护栏 ──────────────────────────────────────────
	// 新卡从进 In Progress 到 summary 变 running 之间，summary 是占位、终端是空的——和「随运行时没了」长得
	// 一模一样。此前一律显示「no longer running」并递出续跑式重启按钮；高负载下这个窗口长达数十秒，
	// 用户点下去就会和真正的启动抢同一把 per-task 闸门，把慢启动变成真失败。

	it.each([
		["preparing_task_worktree", "Preparing the task worktree…"],
		["launching_agent_session", "Launching the agent session…"],
	] as const)("启动请求在路上（%s）→ 显示正在启动，且不给任何重启入口", (phase, expectedHeadline) => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		const startRequestInFlight = beginTaskAgentSessionStartRequestInFlight("workspace-1", "task-1");
		startRequestInFlight.advanceToPhase(phase);
		try {
			act(() => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={createBlankInterruptedSummary()}
							taskAgentSessionLaunchHistoryEvidence="never_launched"
							onStartTaskAgentSessionWithTaskPrompt={vi.fn()}
							showSessionToolbar={false}
						/>
					</TooltipProvider>,
				);
			});

			expect(container.textContent).toContain(expectedHeadline);
			expect(container.textContent).not.toContain("This session is no longer running.");
			expect(container.textContent).not.toContain("Restart terminal session");
			expect(container.textContent).not.toContain("Start agent session");
			const toolbarRestartButton = container.querySelector<HTMLButtonElement>(
				'[aria-label="Restart agent session"]',
			);
			expect(toolbarRestartButton?.disabled).toBe(true);
		} finally {
			act(() => {
				startRequestInFlight.finish();
			});
		}
	});

	it("启动请求结束后，空态与重启入口恢复（标记不会粘住）", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		const startRequestInFlight = beginTaskAgentSessionStartRequestInFlight("workspace-1", "task-1");
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary()}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});
		expect(container.textContent).toContain("Preparing the task worktree…");

		act(() => {
			startRequestInFlight.finish();
		});

		expect(container.textContent).toContain("This session is no longer running.");
		const toolbarRestartButton = container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]');
		expect(toolbarRestartButton?.disabled).toBe(false);
	});

	it("另一个 workspace 的同号任务在启动，不影响本面板", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		const startRequestInFlight = beginTaskAgentSessionStartRequestInFlight("workspace-other", "task-1");
		try {
			act(() => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={createBlankInterruptedSummary()}
							showSessionToolbar={false}
						/>
					</TooltipProvider>,
				);
			});

			expect(container.textContent).not.toContain("Preparing the task worktree…");
			expect(container.textContent).toContain("This session is no longer running.");
		} finally {
			startRequestInFlight.finish();
		}
	});

	it("有正面证据从没启动过（worktree 不存在）→ 说「还没启动」，动作只有启动（带原 prompt）", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		const onStartTaskAgentSessionWithTaskPrompt = vi.fn();
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary()}
						taskAgentSessionLaunchHistoryEvidence="never_launched"
						onStartTaskAgentSessionWithTaskPrompt={onStartTaskAgentSessionWithTaskPrompt}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("This task's agent session hasn't started.");
		expect(container.textContent).not.toContain("This session is no longer running.");
		expect(container.textContent).not.toContain("Restart terminal session");
		const startButtons = [...container.querySelectorAll("button")].filter((button) =>
			button.textContent?.includes("Start agent session"),
		);
		expect(startButtons).toHaveLength(1);
		act(() => {
			startButtons[0]?.click();
		});
		expect(onStartTaskAgentSessionWithTaskPrompt).toHaveBeenCalledTimes(1);
		expect(mockRefreshTerminal).not.toHaveBeenCalled();
	});

	it("说不清有没有启动过（卡片缺启动记录但 worktree 在）→ 如实说不知道，启动与续跑都给", () => {
		// 2026-08-13 前启动的存量卡、或写卡失败的卡：字段缺失 ≠ 从没启动过。压成任何一边都会伤到另一边。
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		const onStartTaskAgentSessionWithTaskPrompt = vi.fn();
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary()}
						taskAgentSessionLaunchHistoryEvidence="launch_history_unknown"
						onStartTaskAgentSessionWithTaskPrompt={onStartTaskAgentSessionWithTaskPrompt}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("This task's agent session isn't running.");
		expect(container.textContent).not.toContain("This session is no longer running.");
		expect(container.textContent).not.toContain("hasn't started");
		const buttons = [...container.querySelectorAll("button")];
		const startButton = buttons.find((button) => button.textContent?.includes("Start agent session"));
		const resumeButton = buttons.find((button) => button.textContent?.includes("Restart terminal session"));
		expect(startButton).toBeDefined();
		expect(resumeButton).toBeDefined();
		act(() => {
			resumeButton?.click();
		});
		expect(mockRefreshTerminal).toHaveBeenCalledTimes(1);
		expect(onStartTaskAgentSessionWithTaskPrompt).not.toHaveBeenCalled();
		act(() => {
			startButton?.click();
		});
		expect(onStartTaskAgentSessionWithTaskPrompt).toHaveBeenCalledTimes(1);
	});

	it("卡片确有启动史（硬中断后 summary 退化成占位）→ 仍是「随运行时没了」+ 续跑重启", () => {
		// a86d28ca 那个场景：首轮未结束被硬中断，summary 退化成占位，但卡片记得它启动过。
		// 这里必须保持原解释与续跑动作，不能被误判成「还没启动」去重发 prompt。
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary()}
						taskAgentSessionLaunchHistoryEvidence="launched_before"
						onStartTaskAgentSessionWithTaskPrompt={vi.fn()}
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("This session is no longer running.");
		expect(container.textContent).toContain("Restart terminal session");
		expect(container.textContent).not.toContain("Start agent session");
	});

	it("启动失败（liveness=failed）→ 说启动失败，而不是「随上一个运行时没了」", () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		act(() => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createBlankInterruptedSummary({
							state: "failed",
							agentId: "claude",
							workspacePath: "/tmp/task-1",
							reviewReason: "error",
						})}
						taskAgentSessionLaunchHistoryEvidence="never_launched"
						showSessionToolbar={false}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("This agent session failed to start.");
		expect(container.textContent).not.toContain("This session is no longer running.");
		expect(container.textContent).toContain("Restart terminal session");
	});
});

// 「重新同步画面」与「重启 agent 会话」是两个语义完全不同的动作，而这两个按钮在本面板里要渲染两遍
// （完整工具栏 / 紧凑头部）。每条断言都在 showSessionToolbar 的两种取值下各跑一遍 —— 历史上这两处并列
// 的 JSX 正是「改了一处、忘了另一处」的常发地。
describe.each([true, false])(
	"画面 resync 与 agent 会话重启的分离（showSessionToolbar=%s）",
	(showSessionToolbar: boolean) => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
			mockRefreshTerminal.mockClear();
			mockResyncTerminalView.mockClear();
			mockUseIsMobile.mockReturnValue(false);
			mockHasRenderedAnyTerminalContent.mockReturnValue(true);
		});

		afterEach(() => {
			act(() => {
				root.unmount();
			});
			container.remove();
		});

		function renderPanel(props: { taskId?: string; summary: RuntimeTaskSessionSummary }): void {
			act(() => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId={props.taskId ?? "task-1"}
							workspaceId="workspace-1"
							summary={props.summary}
							showSessionToolbar={showSessionToolbar}
							minimalHeaderTitle="Terminal"
						/>
					</TooltipProvider>,
				);
			});
		}

		it("resync 按钮只重画画面，绝不打到重启 agent 会话那条路上", () => {
			renderPanel({ summary: createSummary("codex") });

			const resyncButton = container.querySelector<HTMLButtonElement>('[aria-label="Resync terminal view"]');
			expect(resyncButton).not.toBeNull();
			expect(resyncButton?.disabled).toBe(false);

			act(() => {
				resyncButton?.click();
			});

			expect(mockResyncTerminalView).toHaveBeenCalledTimes(1);
			// 这是本次改动的核心不变式：resync 一路上不存在任何能到达 refreshTaskTerminal 的分支。
			expect(mockRefreshTerminal).not.toHaveBeenCalled();
			expect(findPortalButtonByLabel("Restart session")).toBeNull();
		});

		it("合成 shell 会话没有 agent 可重启，但画面冻住时照样要能 resync", () => {
			renderPanel({
				taskId: "__detail_terminal__:task-1",
				summary: createSummary("codex", "__detail_terminal__:task-1"),
			});

			expect(container.querySelector('[aria-label="Restart agent session"]')).toBeNull();
			const resyncButton = container.querySelector<HTMLButtonElement>('[aria-label="Resync terminal view"]');
			expect(resyncButton).not.toBeNull();

			act(() => {
				resyncButton?.click();
			});
			expect(mockResyncTerminalView).toHaveBeenCalledTimes(1);
		});

		it("活跃回合里点重启先弹确认；取消掉就什么都不发生", () => {
			renderPanel({ summary: createSummary("codex") });

			act(() => {
				container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]')?.click();
			});
			expect(mockRefreshTerminal).not.toHaveBeenCalled();
			expect(findPortalButtonByLabel("Restart session")).not.toBeNull();

			act(() => {
				findPortalButtonByLabel("Cancel")?.click();
			});
			expect(mockRefreshTerminal).not.toHaveBeenCalled();
		});

		it("没有回合在跑时重启不打扰用户，直接执行", () => {
			renderPanel({ summary: { ...createSummary("codex"), state: "idle", pid: null } });

			act(() => {
				container.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]')?.click();
			});

			expect(mockRefreshTerminal).toHaveBeenCalledTimes(1);
			expect(findPortalButtonByLabel("Restart session")).toBeNull();
		});
	},
);

describe("describeState / getStateTagStyle（facet 真相源驱动，行为与 legacy state 逐项等价）", () => {
	function makeStatusSummary(overrides: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary {
		return {
			taskId: "task-1",
			state: "idle",
			agentId: "claude",
			workspacePath: null,
			pid: null,
			startedAt: null,
			updatedAt: 1,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			...overrides,
		};
	}

	it("null summary → No session yet / neutral", () => {
		expect(describeState(null)).toBe("No session yet");
		expect(getStateTagStyle(null)).toBe("neutral");
	});

	it("Claude 信任待答和确认前退出分别提示当前状态", () => {
		const summary = makeStatusSummary({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "needs_input",
			startupBlocker: "claude_workspace_trust",
			pid: 123,
		});
		expect(describeState(summary)).toBe("等待目录信任确认");
		expect(
			describeState({
				...summary,
				turnOwner: "user",
				liveness: "interrupted",
				userTurnKind: "interrupted",
				pid: null,
			}),
		).toBe("目录信任未完成");
	});

	it("running（agent 回合）→ Running / success", () => {
		const summary = makeStatusSummary({ state: "running", pid: 123, lastOutputAt: 1 });
		expect(describeState(summary)).toBe("Running");
		expect(getStateTagStyle(summary)).toBe("success");
	});

	it("awaiting_review（live，有 pid）→ Ready for review / warning", () => {
		const summary = makeStatusSummary({ state: "awaiting_review", pid: 123 });
		expect(describeState(summary)).toBe("Ready for review");
		expect(getStateTagStyle(summary)).toBe("warning");
	});

	it("awaiting_review（exited，无 pid）→ 仍 Ready for review / warning（不因进程已退而改变展示）", () => {
		const summary = makeStatusSummary({ state: "awaiting_review", pid: null });
		expect(describeState(summary)).toBe("Ready for review");
		expect(getStateTagStyle(summary)).toBe("warning");
	});

	it("interrupted → Interrupted / danger", () => {
		const summary = makeStatusSummary({ state: "interrupted" });
		expect(describeState(summary)).toBe("Interrupted");
		expect(getStateTagStyle(summary)).toBe("danger");
	});

	it("failed → Failed / danger", () => {
		const summary = makeStatusSummary({ state: "failed" });
		expect(describeState(summary)).toBe("Failed");
		expect(getStateTagStyle(summary)).toBe("danger");
	});

	it("idle → Idle / neutral", () => {
		const summary = makeStatusSummary({ state: "idle" });
		expect(describeState(summary)).toBe("Idle");
		expect(getStateTagStyle(summary)).toBe("neutral");
	});

	it("采信已存在的显式 facet：exited 的 awaiting_review 仍走 user 分支", () => {
		const summary = makeStatusSummary({
			state: "awaiting_review",
			pid: null,
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
		});
		expect(describeState(summary)).toBe("Ready for review");
		expect(getStateTagStyle(summary)).toBe("warning");
	});
});

describe("Focus View 独立重启按钮与终端重启快捷键（⌃⌥R / Ctrl+Alt+R）", () => {
	let container: HTMLDivElement;
	let root: Root;

	function createRestartHotkeyEvent(overrides: KeyboardEventInit = {}): KeyboardEvent {
		return new KeyboardEvent("keydown", {
			key: "r",
			code: "KeyR",
			ctrlKey: true,
			altKey: true,
			bubbles: true,
			cancelable: true,
			...overrides,
		});
	}

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		mockRefreshTerminal.mockClear();
		mockResyncTerminalView.mockClear();
		mockUseIsMobile.mockReturnValue(false);
		mockHasRenderedAnyTerminalContent.mockReturnValue(true);
		mockAutomaticStaleSessionResumePhase.mockReturnValue(null);
		mockIsRefreshing.mockReturnValue(false);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("Focus View 桌面端将重启按钮移出「…」更多菜单，直接展示在工具栏上且菜单内不重复", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={{ ...createSummary("codex", "task-1"), state: "idle", pid: null }}
						showSessionToolbar={false}
						headerInformationContent={<span>会话信息</span>}
					/>
				</TooltipProvider>,
			);
		});

		const toolbar = container.querySelector<HTMLElement>("[data-focus-view-session-information-toolbar]");
		expect(toolbar).not.toBeNull();
		const restartButton = toolbar?.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]');
		expect(restartButton).not.toBeNull();
		expect(restartButton?.getAttribute("aria-keyshortcuts")).toBe(AGENT_TERMINAL_RESTART_ARIA_KEYSHORTCUTS);
		// Focus View 桌面 32px 工具栏内不附带粗指针 min-h-11，避免宽屏粗指针设备撑破工具栏。
		expect(restartButton?.className).not.toContain("[@media(pointer:coarse)]:min-h-11");

		// 点击外部重启按钮直接生效（空闲回合无需二次确认）。
		await act(async () => {
			restartButton?.click();
		});
		expect(mockRefreshTerminal).toHaveBeenCalledTimes(1);

		// 打开「…」更多菜单后，Resync 仍在菜单内，重启按钮不再重复出现在菜单里。
		await act(async () => {
			toolbar?.querySelector<HTMLButtonElement>('[aria-label="终端工具与更多信息"]')?.click();
		});
		const popover = document.body.querySelector<HTMLElement>('[aria-label="终端工具与更多信息"][role="dialog"]');
		expect(popover).not.toBeNull();
		expect(popover?.querySelector('[aria-label="Resync terminal view"]')).not.toBeNull();
		expect(popover?.querySelector('[aria-label="Restart agent session"]')).toBeNull();
	});

	it("Focus View 移动端使用互斥无空档断点（min-[600px]:inline-flex 与 min-[600px]:hidden），避免 cn 同时输出 inline-flex 与 hidden", async () => {
		mockUseIsMobile.mockReturnValue(true);
		const toolbarHost = document.body.appendChild(document.createElement("div"));
		try {
			await act(async () => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={{ ...createSummary("codex", "task-1"), state: "idle", pid: null }}
							showSessionToolbar={false}
							headerInformationContent={<span>会话信息</span>}
							mobileHeaderToolbarElement={toolbarHost}
						/>
					</TooltipProvider>,
				);
			});

			const toolbar = toolbarHost.querySelector<HTMLElement>("[data-focus-view-session-information-toolbar]");
			const toolbarRestartButton = toolbar?.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]');
			expect(toolbarRestartButton).not.toBeNull();
			const toolbarRestartWrapperClasses =
				toolbarRestartButton?.parentElement?.parentElement?.className.split(/\s+/) ?? [];
			expect(toolbarRestartWrapperClasses).toContain("hidden");
			expect(toolbarRestartWrapperClasses).toContain("min-[600px]:inline-flex");
			expect(toolbarRestartWrapperClasses).not.toContain("inline-flex");

			await act(async () => {
				toolbar?.querySelector<HTMLButtonElement>('[aria-label="终端工具与更多信息"]')?.click();
			});
			const popover = document.body.querySelector<HTMLElement>('[aria-label="终端工具与更多信息"][role="dialog"]');
			const popoverRestartButton = popover?.querySelector<HTMLButtonElement>('[aria-label="Restart agent session"]');
			expect(popoverRestartButton).not.toBeNull();
			const popoverRestartWrapperClasses =
				popoverRestartButton?.parentElement?.parentElement?.className.split(/\s+/) ?? [];
			expect(popoverRestartWrapperClasses).toContain("inline-flex");
			expect(popoverRestartWrapperClasses).toContain("min-[600px]:hidden");
			expect(popoverRestartWrapperClasses).not.toContain("hidden");
		} finally {
			toolbarHost.remove();
		}
	});

	it("快捷键在终端焦点内于捕获阶段拦截（不泄漏到终端），空闲直接重启、活跃弹确认、取消恢复焦点、切卡关确认", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={{ ...createSummary("codex", "task-1"), state: "idle", pid: null }}
						showSessionToolbar={false}
						headerInformationContent={<span>会话信息</span>}
					/>
				</TooltipProvider>,
			);
		});

		const terminalContainer = container.querySelector<HTMLDivElement>(".kb-terminal-container")!;
		const xtermTextarea = document.createElement("textarea");
		xtermTextarea.className = "xterm-helper-textarea";
		terminalContainer.appendChild(xtermTextarea);
		xtermTextarea.focus();

		const terminalReceivedKeydown = vi.fn();
		xtermTextarea.addEventListener("keydown", terminalReceivedKeydown);

		const idleEvent = createRestartHotkeyEvent();
		await act(async () => {
			xtermTextarea.dispatchEvent(idleEvent);
		});
		expect(idleEvent.defaultPrevented).toBe(true);
		expect(terminalReceivedKeydown).not.toHaveBeenCalled();
		expect(mockRefreshTerminal).toHaveBeenCalledTimes(1);

		// repeat 长按继续阻止泄漏到终端，但不再重复触发重启。
		const repeatEvent = createRestartHotkeyEvent({ repeat: true });
		await act(async () => {
			xtermTextarea.dispatchEvent(repeatEvent);
		});
		expect(repeatEvent.defaultPrevented).toBe(true);
		expect(terminalReceivedKeydown).not.toHaveBeenCalled();
		expect(mockRefreshTerminal).toHaveBeenCalledTimes(1);

		// macOS 按下 ⌃⌥R 时浏览器可能上报 key="®" + code="KeyR"，同样于捕获阶段拦截且生效。
		const macOptionGlyphEvent = createRestartHotkeyEvent({ key: "®", code: "KeyR" });
		await act(async () => {
			xtermTextarea.dispatchEvent(macOptionGlyphEvent);
		});
		expect(macOptionGlyphEvent.defaultPrevented).toBe(true);
		expect(terminalReceivedKeydown).not.toHaveBeenCalled();
		expect(mockRefreshTerminal).toHaveBeenCalledTimes(2);

		// macOS Firefox 按下 ⌃⌥R 时 Option 会同时置位 AltGraph：无论焦点在终端还是看板本身都必须生效；
		// 非 macOS（Windows/Linux）带上 AltGraph 则是真实 AltGr 字符输入，必须继续放行。
		const createAltGraphRestartEvent = (key: string): KeyboardEvent => {
			const event = createRestartHotkeyEvent({ key, code: "KeyR", modifierAltGraph: true });
			Object.defineProperty(event, "getModifierState", {
				value: (modifier: string) => modifier === "AltGraph",
				configurable: true,
			});
			return event;
		};
		const boardFocusTarget = document.createElement("button");
		boardFocusTarget.type = "button";
		boardFocusTarget.textContent = "看板标题区";
		document.body.appendChild(boardFocusTarget);
		try {
			mockPlatformOverrides.isMacPlatform = true;
			const macFirefoxInTerminalEvent = createAltGraphRestartEvent("®");
			await act(async () => {
				xtermTextarea.dispatchEvent(macFirefoxInTerminalEvent);
			});
			expect(macFirefoxInTerminalEvent.defaultPrevented).toBe(true);
			expect(terminalReceivedKeydown).not.toHaveBeenCalled();
			expect(mockRefreshTerminal).toHaveBeenCalledTimes(3);

			// 真正将焦点移出终端到看板元素上再触发快捷键。
			boardFocusTarget.focus();
			expect(document.activeElement).toBe(boardFocusTarget);
			expect(document.activeElement).not.toBe(xtermTextarea);
			const macFirefoxOnBoardEvent = createAltGraphRestartEvent("r");
			await act(async () => {
				boardFocusTarget.dispatchEvent(macFirefoxOnBoardEvent);
			});
			expect(macFirefoxOnBoardEvent.defaultPrevented).toBe(true);
			expect(mockRefreshTerminal).toHaveBeenCalledTimes(4);

			mockPlatformOverrides.isMacPlatform = false;
			const windowsAltGrEvent = createAltGraphRestartEvent("r");
			await act(async () => {
				boardFocusTarget.dispatchEvent(windowsAltGrEvent);
			});
			expect(windowsAltGrEvent.defaultPrevented).toBe(false);
			expect(mockRefreshTerminal).toHaveBeenCalledTimes(4);
		} finally {
			mockPlatformOverrides.isMacPlatform = null;
			boardFocusTarget.remove();
			xtermTextarea.focus();
		}

		// 活跃回合按快捷键只弹确认弹窗，不直接杀进程；取消后把焦点恢复回原终端输入框。
		mockRefreshTerminal.mockClear();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-1"
						workspaceId="workspace-1"
						summary={createSummary("codex", "task-1")}
						showSessionToolbar={false}
						headerInformationContent={<span>会话信息</span>}
					/>
				</TooltipProvider>,
			);
		});
		xtermTextarea.focus();
		expect(document.activeElement).toBe(xtermTextarea);

		const activeEvent = createRestartHotkeyEvent();
		await act(async () => {
			xtermTextarea.dispatchEvent(activeEvent);
		});
		expect(activeEvent.defaultPrevented).toBe(true);
		expect(mockRefreshTerminal).not.toHaveBeenCalled();
		expect(findPortalButtonByLabel("Restart session")).not.toBeNull();

		// 确认弹窗已打开时再按快捷键被忽略；点 Cancel 后关闭弹窗并恢复终端焦点。
		const whileModalOpenEvent = createRestartHotkeyEvent();
		await act(async () => {
			xtermTextarea.dispatchEvent(whileModalOpenEvent);
		});
		expect(mockRefreshTerminal).not.toHaveBeenCalled();
		await act(async () => {
			findPortalButtonByLabel("Cancel")?.click();
		});
		expect(findPortalButtonByLabel("Restart session")).toBeNull();
		expect(document.activeElement).toBe(xtermTextarea);

		// 再次弹出确认后切换任务会关闭旧确认框；确认后真正执行重启。
		await act(async () => {
			xtermTextarea.dispatchEvent(createRestartHotkeyEvent());
		});
		expect(findPortalButtonByLabel("Restart session")).not.toBeNull();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-2"
						workspaceId="workspace-1"
						summary={createSummary("codex", "task-2")}
						showSessionToolbar={false}
						headerInformationContent={<span>会话信息</span>}
					/>
				</TooltipProvider>,
			);
		});
		expect(findPortalButtonByLabel("Restart session")).toBeNull();

		await act(async () => {
			xtermTextarea.dispatchEvent(createRestartHotkeyEvent());
		});
		await act(async () => {
			findPortalButtonByLabel("Restart session")?.click();
		});
		expect(mockRefreshTerminal).toHaveBeenCalledTimes(1);
	});

	it("终端外输入框、只读/未启用/合成 shell、禁用快捷键与重启中状态均安全避让", async () => {
		const outsideTextarea = document.createElement("textarea");
		document.body.appendChild(outsideTextarea);

		try {
			await act(async () => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={{ ...createSummary("codex", "task-1"), state: "idle", pid: null }}
							showSessionToolbar={false}
							headerInformationContent={<span>会话信息</span>}
						/>
					</TooltipProvider>,
				);
			});

			// 焦点在终端外 textarea（例如 Diff 评论输入框）时放行，不拦截也不重启。
			const outsideEvent = createRestartHotkeyEvent();
			await act(async () => {
				outsideTextarea.dispatchEvent(outsideEvent);
			});
			expect(outsideEvent.defaultPrevented).toBe(false);
			expect(mockRefreshTerminal).not.toHaveBeenCalled();

			// 重启进行中：继续拦截防泄漏，但不重复发起请求。
			mockIsRefreshing.mockReturnValue(true);
			await act(async () => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={{ ...createSummary("codex", "task-1"), state: "idle", pid: null }}
							showSessionToolbar={false}
							headerInformationContent={<span>会话信息</span>}
						/>
					</TooltipProvider>,
				);
			});
			const refreshingEvent = createRestartHotkeyEvent();
			await act(async () => {
				document.body.dispatchEvent(refreshingEvent);
			});
			expect(refreshingEvent.defaultPrevented).toBe(true);
			expect(mockRefreshTerminal).not.toHaveBeenCalled();
			mockIsRefreshing.mockReturnValue(false);

			// disableTerminalInput=true（只读终端）时放行。
			await act(async () => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={{ ...createSummary("codex", "task-1"), state: "idle", pid: null }}
							showSessionToolbar={false}
							headerInformationContent={<span>会话信息</span>}
							disableTerminalInput
						/>
					</TooltipProvider>,
				);
			});
			const readOnlyEvent = createRestartHotkeyEvent();
			await act(async () => {
				document.body.dispatchEvent(readOnlyEvent);
			});
			expect(readOnlyEvent.defaultPrevented).toBe(false);
			expect(mockRefreshTerminal).not.toHaveBeenCalled();

			// terminalEnabled=false 时放行。
			await act(async () => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={{ ...createSummary("codex", "task-1"), state: "idle", pid: null }}
							showSessionToolbar={false}
							headerInformationContent={<span>会话信息</span>}
							terminalEnabled={false}
						/>
					</TooltipProvider>,
				);
			});
			const terminalDisabledEvent = createRestartHotkeyEvent();
			await act(async () => {
				document.body.dispatchEvent(terminalDisabledEvent);
			});
			expect(terminalDisabledEvent.defaultPrevented).toBe(false);
			expect(mockRefreshTerminal).not.toHaveBeenCalled();

			// isRestartHotkeyEnabled=false（例如终端被全屏前景层/Git 历史遮挡）时放行。
			await act(async () => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-1"
							workspaceId="workspace-1"
							summary={{ ...createSummary("codex", "task-1"), state: "idle", pid: null }}
							showSessionToolbar={false}
							headerInformationContent={<span>会话信息</span>}
							isRestartHotkeyEnabled={false}
						/>
					</TooltipProvider>,
				);
			});
			const disabledEvent = createRestartHotkeyEvent();
			await act(async () => {
				document.body.dispatchEvent(disabledEvent);
			});
			expect(disabledEvent.defaultPrevented).toBe(false);
			expect(mockRefreshTerminal).not.toHaveBeenCalled();

			// 合成 shell 终端不响应重启快捷键。
			await act(async () => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="__detail_terminal__:task-1"
							workspaceId="workspace-1"
							summary={{ ...createSummary("codex", "__detail_terminal__:task-1"), state: "idle", pid: null }}
							showSessionToolbar={false}
						/>
					</TooltipProvider>,
				);
			});
			const shellEvent = createRestartHotkeyEvent();
			await act(async () => {
				document.body.dispatchEvent(shellEvent);
			});
			expect(shellEvent.defaultPrevented).toBe(false);
			expect(mockRefreshTerminal).not.toHaveBeenCalled();
		} finally {
			outsideTextarea.remove();
		}
	});

	it("支持 Focus View 一级入口展开三态对开、双窗格各自独显，且与宿主全屏 isExpanded 严格正交", async () => {
		const onToggleExpand = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-split-1"
						workspaceId="workspace-1"
						summary={createSummary("codex", "task-split-1")}
						showSessionToolbar={false}
						headerInformationContent={<span data-testid="focus-info">Focus Header</span>}
						isExpanded={false}
						onToggleExpand={onToggleExpand}
						taskOverview={{
							title: "终端三态对开验证任务",
							taskDescription: "用于验证对开与独显的正交性。",
							initialPrompt: "请支持面板内左右对开和单窗格独显。",
						}}
					/>
				</TooltipProvider>,
			);
		});

		// 默认 terminal_only：未激活历史面板，Focus View 一级工具栏直接可见对开按钮
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("terminal_only");
		expect(container.querySelector("[data-terminal-context-split-pane]")).toBeNull();
		const splitToggle = container.querySelector<HTMLButtonElement>("[data-terminal-context-split-toggle]");
		expect(splitToggle).not.toBeNull();

		// 点击展开 split：左侧任务锚点+缩略面板、中间分隔条、右侧实时终端+24px 子标题条同时出现
		await act(async () => {
			splitToggle?.click();
		});
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("split");
		expect(container.querySelector("[data-terminal-context-split-pane]")?.classList.contains("hidden")).toBe(false);
		expect(container.querySelector("[data-terminal-live-split-pane]")?.classList.contains("hidden")).toBe(false);
		expect(container.querySelector("[data-terminal-split-subpane-header]")).not.toBeNull();
		expect(container.textContent).toContain("终端三态对开验证任务");
		expect(onToggleExpand).not.toHaveBeenCalled();

		// 从 split 点击 GUI 窗格「只显示此面板」→ context_only（xterm 仍保留挂载但 hidden）
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-context-pane-solo-button]")?.click();
		});
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("context_only");
		expect(container.querySelector("[data-terminal-live-split-pane]")?.classList.contains("hidden")).toBe(true);
		expect(container.querySelector(".kb-terminal-container")).not.toBeNull();
		expect(onToggleExpand).not.toHaveBeenCalled();

		// 外部宿主全屏状态 isExpanded 变化不影响面板内三态
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-split-1"
						workspaceId="workspace-1"
						summary={createSummary("codex", "task-split-1")}
						showSessionToolbar={false}
						headerInformationContent={<span data-testid="focus-info">Focus Header</span>}
						isExpanded
						onToggleExpand={onToggleExpand}
						taskOverview={{
							title: "终端三态对开验证任务",
							taskDescription: "用于验证对开与独显的正交性。",
							initialPrompt: "请支持面板内左右对开和单窗格独显。",
						}}
					/>
				</TooltipProvider>,
			);
		});
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("context_only");

		// 点击「恢复对开」回到 split，再点击 Terminal 子窗格「只显示终端」回到 terminal_only（摘要面板保活 hidden）
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-context-pane-restore-split-button]")?.click();
		});
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("split");
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-terminal-pane-solo-button]")?.click();
		});
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("terminal_only");
		expect(container.querySelector("[data-terminal-context-split-pane]")?.classList.contains("hidden")).toBe(true);
		expect(onToggleExpand).not.toHaveBeenCalled();
	});

	it("响应 Ctrl+Alt+S / Ctrl+Alt+D 热键切换三态，且在摘要搜索框输入时忽略热键", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-hotkey-1"
						workspaceId="workspace-1"
						summary={createSummary("codex", "task-hotkey-1")}
						showSessionToolbar
					/>
				</TooltipProvider>,
			);
		});

		const dispatchCtrlAlt = (key: string, code: string, target: EventTarget = document.body) => {
			const event = new KeyboardEvent("keydown", {
				ctrlKey: true,
				altKey: true,
				key,
				code,
				bubbles: true,
				cancelable: true,
			});
			act(() => {
				target.dispatchEvent(event);
			});
			return event;
		};

		// Ctrl+Alt+S: terminal_only -> split
		const openSplitEvent = dispatchCtrlAlt("s", "KeyS");
		expect(openSplitEvent.defaultPrevented).toBe(true);
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("split");

		// 焦点在摘要搜索输入框内时忽略热键
		const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]');
		expect(searchInput).not.toBeNull();
		const ignoredEvent = dispatchCtrlAlt("s", "KeyS", searchInput!);
		expect(ignoredEvent.defaultPrevented).toBe(false);
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("split");

		// Ctrl+Alt+D: split -> context_only -> split
		dispatchCtrlAlt("d", "KeyD");
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("context_only");
		dispatchCtrlAlt("d", "KeyD");
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("split");

		// Ctrl+Alt+S: split -> terminal_only
		dispatchCtrlAlt("s", "KeyS");
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("terminal_only");

		// macOS Firefox 下 Option 同时置位 AltGraph 时 ⌃⌥S / ⌃⌥D 同样生效；非 macOS 下真实 AltGr 放行。
		const dispatchCtrlAltWithAltGraph = (key: string, code: string) => {
			const event = new KeyboardEvent("keydown", {
				ctrlKey: true,
				altKey: true,
				key,
				code,
				modifierAltGraph: true,
				bubbles: true,
				cancelable: true,
			});
			Object.defineProperty(event, "getModifierState", {
				value: (modifier: string) => modifier === "AltGraph",
				configurable: true,
			});
			act(() => {
				document.body.dispatchEvent(event);
			});
			return event;
		};
		try {
			mockPlatformOverrides.isMacPlatform = true;
			const macFirefoxSplitEvent = dispatchCtrlAltWithAltGraph("ß", "KeyS");
			expect(macFirefoxSplitEvent.defaultPrevented).toBe(true);
			expect(
				container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
			).toBe("split");

			const macFirefoxSoloEvent = dispatchCtrlAltWithAltGraph("∂", "KeyD");
			expect(macFirefoxSoloEvent.defaultPrevented).toBe(true);
			expect(
				container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
			).toBe("context_only");

			mockPlatformOverrides.isMacPlatform = false;
			const windowsAltGrSoloEvent = dispatchCtrlAltWithAltGraph("d", "KeyD");
			expect(windowsAltGrSoloEvent.defaultPrevented).toBe(false);
			expect(
				container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
			).toBe("context_only");
		} finally {
			mockPlatformOverrides.isMacPlatform = null;
		}
	});

	it("空终端恢复提示在 split 态局部化于终端子窗格内，不遮挡左侧摘要对照", async () => {
		mockHasRenderedAnyTerminalContent.mockReturnValue(false);
		try {
			await act(async () => {
				root.render(
					<TooltipProvider>
						<AgentTerminalPanel
							taskId="task-empty-split"
							workspaceId="workspace-1"
							summary={{
								...createSummary("codex", "task-empty-split"),
								state: "idle",
								turnOwner: null,
								liveness: "exited",
								pid: null,
							}}
							showSessionToolbar
							taskOverview={{ title: "已退出任务的回溯" }}
						/>
					</TooltipProvider>,
				);
			});

			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-terminal-context-split-toggle]")?.click();
			});
			const contextPane = container.querySelector("[data-terminal-context-split-pane]");
			const liveTerminalPane = container.querySelector("[data-terminal-live-split-pane]");
			expect(contextPane?.classList.contains("hidden")).toBe(false);
			expect(contextPane?.textContent).toContain("已退出任务的回溯");
			expect(liveTerminalPane?.textContent).toContain("Restart terminal session");
			expect(contextPane?.textContent).not.toContain("Restart terminal session");
		} finally {
			mockHasRenderedAnyTerminalContent.mockReturnValue(true);
		}
	});

	it("移动端 split 态使用上下布局、支持抽屉高度预设切换与触控拖拽分隔条", async () => {
		mockUseIsMobile.mockReturnValue(true);
		window.localStorage.clear();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-mobile-split"
						workspaceId="workspace-1"
						summary={createSummary("codex", "task-mobile-split")}
						showSessionToolbar
					/>
				</TooltipProvider>,
			);
		});

		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-terminal-context-split-toggle]")?.click();
		});
		const body = container.querySelector<HTMLDivElement>("[data-terminal-pane-view-mode]");
		expect(body?.getAttribute("data-terminal-pane-view-mode")).toBe("split");
		expect(body?.getAttribute("data-terminal-split-orientation")).toBe("top_bottom");

		// 移动端抽屉高度预设切换按钮（加高 ↔ 紧凑）
		const heightToggle = container.querySelector<HTMLButtonElement>("[data-mobile-drawer-height-toggle]");
		expect(heightToggle).not.toBeNull();
		expect(heightToggle?.textContent).toContain("加高");
		await act(async () => {
			heightToggle?.click();
		});
		expect(container.querySelector<HTMLButtonElement>("[data-mobile-drawer-height-toggle]")?.textContent).toContain(
			"紧凑",
		);

		// 分隔条具备触控拖动能力（touch-none + touchstart 弹出参考线 + touchend 提交比例）
		const separator = container.querySelector<HTMLDivElement>('[role="separator"]');
		expect(separator).not.toBeNull();
		expect(separator?.className).toContain("touch-none");
		Object.defineProperty(body, "getBoundingClientRect", {
			value: () => ({ left: 0, top: 0, width: 390, height: 640, right: 390, bottom: 640 }),
			configurable: true,
		});
		const touchStartEvent = new Event("touchstart", { bubbles: true, cancelable: true });
		Object.defineProperty(touchStartEvent, "touches", {
			value: {
				length: 1,
				0: { identifier: 1, clientX: 100, clientY: 260 },
				item: (index: number) => (index === 0 ? { identifier: 1, clientX: 100, clientY: 260 } : null),
			},
		});
		act(() => {
			separator?.dispatchEvent(touchStartEvent);
		});
		expect(container.querySelector("[data-terminal-split-drag-preview-guide]")).not.toBeNull();

		const touchEndEvent = new Event("touchend", { bubbles: true, cancelable: true });
		Object.defineProperty(touchEndEvent, "touches", { value: { length: 0, item: () => null } });
		Object.defineProperty(touchEndEvent, "changedTouches", {
			value: {
				length: 1,
				0: { identifier: 1, clientX: 100, clientY: 210 },
				item: (index: number) => (index === 0 ? { identifier: 1, clientX: 100, clientY: 210 } : null),
			},
		});
		act(() => {
			window.dispatchEvent(touchEndEvent);
		});
		expect(container.querySelector("[data-terminal-split-drag-preview-guide]")).toBeNull();

		// 双指场景（一指按终端 id=10，二指拖分隔条 id=20）+ touchcancel 不得持久化已中断的拖动手势
		const ratioBeforeCancel = window.localStorage.getItem("kanban.terminal-context-split-ratio.v1");
		const twoFingerStart = new Event("touchstart", { bubbles: true, cancelable: true });
		Object.defineProperty(twoFingerStart, "touches", {
			value: {
				length: 2,
				0: { identifier: 10, clientX: 50, clientY: 500 },
				1: { identifier: 20, clientX: 100, clientY: 250 },
				item: (index: number) =>
					index === 0
						? { identifier: 10, clientX: 50, clientY: 500 }
						: index === 1
							? { identifier: 20, clientX: 100, clientY: 250 }
							: null,
			},
		});
		Object.defineProperty(twoFingerStart, "changedTouches", {
			value: {
				length: 1,
				0: { identifier: 20, clientX: 100, clientY: 250 },
				item: (index: number) => (index === 0 ? { identifier: 20, clientX: 100, clientY: 250 } : null),
			},
		});
		act(() => {
			separator?.dispatchEvent(twoFingerStart);
		});
		expect(container.querySelector("[data-terminal-split-drag-preview-guide]")).not.toBeNull();

		// 系统取消二指（id=20）手势时，隐藏参考线且不得改写已持久化比例
		const touchCancelEvent = new Event("touchcancel", { bubbles: true, cancelable: true });
		Object.defineProperty(touchCancelEvent, "touches", {
			value: {
				length: 1,
				0: { identifier: 10, clientX: 50, clientY: 500 },
				item: (index: number) => (index === 0 ? { identifier: 10, clientX: 50, clientY: 500 } : null),
			},
		});
		Object.defineProperty(touchCancelEvent, "changedTouches", {
			value: {
				length: 1,
				0: { identifier: 20, clientX: 100, clientY: 160 },
				item: (index: number) => (index === 0 ? { identifier: 20, clientX: 100, clientY: 160 } : null),
			},
		});
		act(() => {
			window.dispatchEvent(touchCancelEvent);
		});
		expect(container.querySelector("[data-terminal-split-drag-preview-guide]")).toBeNull();
		expect(window.localStorage.getItem("kanban.terminal-context-split-ratio.v1")).toBe(ratioBeforeCancel);
	});

	it("在 split 态切换任务或主侧会话（含 A → B → A 往返）时，新会话首帧即归位 terminal_only 且不提前读取缓存或复活旧对开态", async () => {
		mockFetchTaskConversationHistoryPage.mockClear();
		mockReadCachedTaskConversationHistory.mockClear();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-session-A"
						workspaceId="workspace-1"
						summary={createSummary("codex", "task-session-A")}
						showSessionToolbar
					/>
				</TooltipProvider>,
			);
		});
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-terminal-context-split-toggle]")?.click();
		});
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("split");
		const readsAfterA = mockReadCachedTaskConversationHistory.mock.calls.length;
		const fetchesAfterA = mockFetchTaskConversationHistoryPage.mock.calls.length;
		expect(readsAfterA + fetchesAfterA).toBeGreaterThan(0);

		// 直接切到会话 B：新会话未手动展开前不得发出任何 L2 缓存读取或网络请求
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-session-B"
						workspaceId="workspace-1"
						summary={createSummary("codex", "task-session-B")}
						showSessionToolbar
					/>
				</TooltipProvider>,
			);
		});
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("terminal_only");
		expect(container.querySelector("[data-terminal-context-split-pane]")).toBeNull();
		expect(mockReadCachedTaskConversationHistory.mock.calls.length).toBe(readsAfterA);
		expect(mockFetchTaskConversationHistoryPage.mock.calls.length).toBe(fetchesAfterA);

		// 从 B 切回 A：必须保持 terminal_only，不得复活切换前 A 的旧 split 状态
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel
						taskId="task-session-A"
						workspaceId="workspace-1"
						summary={createSummary("codex", "task-session-A")}
						showSessionToolbar
					/>
				</TooltipProvider>,
			);
		});
		expect(
			container.querySelector("[data-terminal-pane-view-mode]")?.getAttribute("data-terminal-pane-view-mode"),
		).toBe("terminal_only");
		expect(container.querySelector("[data-terminal-context-split-pane]")).toBeNull();
		expect(mockReadCachedTaskConversationHistory.mock.calls.length).toBe(readsAfterA);
		expect(mockFetchTaskConversationHistoryPage.mock.calls.length).toBe(fetchesAfterA);
	});
});
