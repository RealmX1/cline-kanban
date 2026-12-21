import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getTerminalThemeColors, saveThemeId } from "@/hooks/use-theme";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import type { TerminalController } from "@/terminal/terminal-controller-registry";
import { usePersistentTerminalSession } from "@/terminal/use-persistent-terminal-session";

const ensurePersistentTerminalMock = vi.hoisted(() => vi.fn());
const disposePersistentTerminalMock = vi.hoisted(() => vi.fn());
const registerTerminalControllerMock = vi.hoisted(() => vi.fn());

interface TestPersistentTerminalSubscriber {
	onSearchOpenRequested?: () => void;
	onSearchResults?: (results: { resultCount: number; resultIndex: number }) => void;
}

vi.mock("@/terminal/persistent-terminal-manager", () => ({
	ensurePersistentTerminal: ensurePersistentTerminalMock,
	disposePersistentTerminal: disposePersistentTerminalMock,
}));

vi.mock("@/terminal/terminal-controller-registry", () => ({
	registerTerminalController: registerTerminalControllerMock,
}));

function createPersistentTerminalMock() {
	return {
		subscribe: vi.fn((_subscriber: TestPersistentTerminalSubscriber) => vi.fn()),
		mount: vi.fn(),
		unmount: vi.fn(),
		reset: vi.fn(),
		resetForSessionRestartAndRequestServerMirrorSnapshot: vi.fn(),
		input: vi.fn(() => true),
		paste: vi.fn(() => true),
		waitForLikelyPrompt: vi.fn(async () => true),
		readScrollbackTranscript: vi.fn(() => []),
		hasScrollbackTranscriptContent: vi.fn(() => false),
		isScrolledAwayFromLatest: vi.fn(() => false),
		scrollToLatest: vi.fn(),
		clear: vi.fn(),
		clearSearch: vi.fn(),
		focus: vi.fn(),
		searchNext: vi.fn(() => true),
		searchPrevious: vi.fn(() => true),
		stop: vi.fn(async () => {}),
		refresh: vi.fn(async () => ({ ok: true })),
		consumeRestartResetSuppression: vi.fn(() => false),
	};
}

function HookHarness({
	taskId,
	workspaceId,
	sessionStartedAt,
	enabled = true,
	onSummary,
	onConnectionReady,
	onControllerInput,
	onControllerFocus,
}: {
	taskId: string;
	workspaceId: string | null;
	sessionStartedAt: number | null;
	enabled?: boolean;
	onSummary?: (summary: RuntimeTaskSessionSummary) => void;
	onConnectionReady?: (taskId: string) => void;
	onControllerInput?: () => void;
	onControllerFocus?: () => void;
}) {
	const {
		containerRef,
		closeTerminalSearch,
		findNextInTerminal,
		findPreviousInTerminal,
		isSearchOpen,
		searchResults,
		focusTerminalInputAfterShortcutInsertion,
		refreshTerminal,
		isRefreshing,
		lastError,
	} = usePersistentTerminalSession({
		taskId,
		workspaceId,
		enabled,
		onSummary,
		onConnectionReady,
		onControllerInput,
		onControllerFocus,
		sessionStartedAt,
		terminalBackgroundColor: "terminal-background",
		cursorColor: "cursor-color",
	});

	return (
		<div
			ref={containerRef}
			data-search-open={String(isSearchOpen)}
			data-search-result-count={String(searchResults.resultCount)}
			data-search-result-index={String(searchResults.resultIndex)}
			data-is-refreshing={String(isRefreshing)}
			data-last-error={lastError ?? ""}
		>
			<button type="button" onClick={() => void refreshTerminal()}>
				重启会话
			</button>
			<button type="button" onClick={() => closeTerminalSearch()}>
				close
			</button>
			<button type="button" onClick={() => findNextInTerminal("needle", { caseSensitive: true })}>
				next
			</button>
			<button type="button" onClick={() => findPreviousInTerminal("needle")}>
				previous
			</button>
			<button type="button" onClick={focusTerminalInputAfterShortcutInsertion}>
				聚焦当前终端输入
			</button>
		</div>
	);
}

describe("usePersistentTerminalSession", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		ensurePersistentTerminalMock.mockReset();
		disposePersistentTerminalMock.mockReset();
		registerTerminalControllerMock.mockReset();
		registerTerminalControllerMock.mockReturnValue(() => {});
		ensurePersistentTerminalMock.mockImplementation(() => createPersistentTerminalMock());
		window.localStorage.clear();
		saveThemeId("default");
		document.documentElement.removeAttribute("data-theme");
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	it("无焦点交接回调时直接聚焦终端，有回调时不绕过面板阅读模式", () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);
		act(() => root.render(<HookHarness taskId="task-1" workspaceId="ws" sessionStartedAt={1} />));
		const controller: TerminalController | undefined = registerTerminalControllerMock.mock.calls[0]?.[1];
		if (!controller) throw new Error("未注册终端控制器");
		controller.focus?.();
		expect(terminal.focus).toHaveBeenCalledOnce();
		const reveal = vi.fn();
		act(() =>
			root.render(<HookHarness taskId="task-1" workspaceId="ws" sessionStartedAt={1} onControllerFocus={reveal} />),
		);
		controller.focus?.();
		expect(reveal).toHaveBeenCalledOnce();
		expect(terminal.focus).toHaveBeenCalledOnce();
	});

	it("只在虚拟按键或快捷粘贴被接受时让出原生输入区，滚动和失败不触发", () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);
		const reveal = vi.fn();
		act(() =>
			root.render(<HookHarness taskId="task-1" workspaceId="ws" sessionStartedAt={1} onControllerInput={reveal} />),
		);
		const controller: TerminalController | undefined = registerTerminalControllerMock.mock.calls[0]?.[1];
		if (!controller) throw new Error("未注册终端控制器");
		controller.scrollToLatest?.();
		terminal.paste.mockReturnValueOnce(false);
		expect(controller.paste("被拒绝")).toBe(false);
		expect(reveal).not.toHaveBeenCalled();
		expect(controller.input("\r")).toBe(true);
		expect(controller.paste("快捷粘贴")).toBe(true);
		expect(reveal).toHaveBeenCalledTimes(2);
	});

	it("重复点击不重复提交，旧任务的迟到失败不会覆盖当前任务的重启进度", async () => {
		const firstTerminal = createPersistentTerminalMock();
		const secondTerminal = createPersistentTerminalMock();
		let finishFirstRestart: ((result: { ok: boolean; error?: string }) => void) | undefined;
		let finishSecondRestart: ((result: { ok: boolean }) => void) | undefined;
		firstTerminal.refresh.mockImplementation(
			() =>
				new Promise((resolve) => {
					finishFirstRestart = resolve;
				}),
		);
		secondTerminal.refresh.mockImplementation(
			() =>
				new Promise((resolve) => {
					finishSecondRestart = resolve;
				}),
		);
		ensurePersistentTerminalMock.mockImplementation(({ taskId }: { taskId: string }) =>
			taskId === "first" ? firstTerminal : secondTerminal,
		);
		const renderTask = (taskId: string) =>
			act(() => root.render(<HookHarness taskId={taskId} workspaceId="workspace-1" sessionStartedAt={1} />));
		const clickRestart = () =>
			[...container.querySelectorAll("button")].find((button) => button.textContent === "重启会话")?.click();
		renderTask("first");
		act(() => {
			clickRestart();
			clickRestart();
		});
		expect(firstTerminal.refresh).toHaveBeenCalledTimes(1);
		expect(container.firstElementChild?.getAttribute("data-is-refreshing")).toBe("true");
		renderTask("second");
		expect(container.firstElementChild?.getAttribute("data-is-refreshing")).toBe("false");
		act(() => {
			clickRestart();
		});
		await act(async () => {
			finishFirstRestart?.({ ok: false, error: "旧任务的迟到错误" });
		});
		expect(container.firstElementChild?.getAttribute("data-is-refreshing")).toBe("true");
		expect(container.firstElementChild?.getAttribute("data-last-error")).toBe("");
		await act(async () => {
			finishSecondRestart?.({ ok: true });
		});
		expect(container.firstElementChild?.getAttribute("data-is-refreshing")).toBe("false");
	});

	it("切回仍在重启的任务时保持等待锁，不会再发一次，迟到失败只结算原来那次", async () => {
		const firstTerminal = createPersistentTerminalMock();
		const secondTerminal = createPersistentTerminalMock();
		let finishFirstRestart: ((result: { ok: boolean; error?: string }) => void) | undefined;
		firstTerminal.refresh.mockImplementation(
			() =>
				new Promise((resolve) => {
					finishFirstRestart = resolve;
				}),
		);
		ensurePersistentTerminalMock.mockImplementation(({ taskId }: { taskId: string }) =>
			taskId === "first" ? firstTerminal : secondTerminal,
		);
		const renderTask = (taskId: string) =>
			act(() => root.render(<HookHarness taskId={taskId} workspaceId="workspace-1" sessionStartedAt={1} />));
		const clickRestart = () =>
			[...container.querySelectorAll("button")].find((button) => button.textContent === "重启会话")?.click();
		renderTask("first");
		act(() => {
			clickRestart();
		});
		expect(firstTerminal.refresh).toHaveBeenCalledTimes(1);
		expect(container.firstElementChild?.getAttribute("data-is-refreshing")).toBe("true");
		renderTask("second");
		expect(container.firstElementChild?.getAttribute("data-is-refreshing")).toBe("false");
		renderTask("first");
		expect(container.firstElementChild?.getAttribute("data-is-refreshing")).toBe("true");
		act(() => {
			clickRestart();
		});
		expect(firstTerminal.refresh).toHaveBeenCalledTimes(1);
		expect(secondTerminal.refresh).not.toHaveBeenCalled();
		await act(async () => {
			finishFirstRestart?.({ ok: false, error: "第一次请求的迟到失败" });
		});
		expect(container.firstElementChild?.getAttribute("data-is-refreshing")).toBe("false");
		expect(container.firstElementChild?.getAttribute("data-last-error")).toBe("第一次请求的迟到失败");
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		window.localStorage.clear();
		saveThemeId("default");
		document.documentElement.removeAttribute("data-theme");
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("快捷输入聚焦只交给当前挂载终端，禁用时跳过且不延迟执行", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);
		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});
		const agentInput = document.createElement("textarea");
		container.firstElementChild?.appendChild(agentInput);
		terminal.focus.mockImplementation(() => agentInput.focus());
		const shortcutButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "聚焦当前终端输入",
		);
		shortcutButton?.click();
		expect(document.activeElement).toBe(agentInput);
		expect(terminal.focus).toHaveBeenCalledOnce();
		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} enabled={false} />);
		});
		shortcutButton?.focus();
		shortcutButton?.click();
		expect(terminal.focus).toHaveBeenCalledOnce();
		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});
		expect(document.activeElement).toBe(shortcutButton);
		expect(terminal.focus).toHaveBeenCalledOnce();
	});

	it("resets the persistent terminal in place and re-requests the server mirror snapshot when a new session starts for the same task", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		expect(disposePersistentTerminalMock).not.toHaveBeenCalled();
		expect(ensurePersistentTerminalMock).toHaveBeenCalledTimes(1);
		expect(terminal.resetForSessionRestartAndRequestServerMirrorSnapshot).not.toHaveBeenCalled();

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={200} />);
		});

		expect(disposePersistentTerminalMock).not.toHaveBeenCalled();
		// 只清不补会在「摘要错配导致的假重启」后永久白屏，所以清屏必须连带向服务端 mirror 要快照。
		expect(terminal.resetForSessionRestartAndRequestServerMirrorSnapshot).toHaveBeenCalledTimes(1);
		expect(ensurePersistentTerminalMock).toHaveBeenCalledTimes(2);
	});

	it("clears terminal search when a new session starts for the same task", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		const harness = container.querySelector("[data-search-open]");
		const subscriber = terminal.subscribe.mock.calls[0]?.[0];
		await act(async () => {
			subscriber?.onSearchOpenRequested?.();
			subscriber?.onSearchResults?.({ resultCount: 3, resultIndex: 1 });
		});

		expect(harness?.getAttribute("data-search-open")).toBe("true");
		expect(harness?.getAttribute("data-search-result-count")).toBe("3");

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={200} />);
		});

		expect(terminal.clearSearch).toHaveBeenCalledTimes(1);
		expect(terminal.resetForSessionRestartAndRequestServerMirrorSnapshot).toHaveBeenCalledTimes(1);
		expect(harness?.getAttribute("data-search-open")).toBe("false");
		expect(harness?.getAttribute("data-search-result-count")).toBe("0");
		expect(harness?.getAttribute("data-search-result-index")).toBe("-1");
	});

	it("does not dispose when the selected task changes", async () => {
		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		await act(async () => {
			root.render(<HookHarness taskId="task-b" workspaceId="project-1" sessionStartedAt={200} />);
		});

		expect(disposePersistentTerminalMock).not.toHaveBeenCalled();
		expect(ensurePersistentTerminalMock).toHaveBeenCalledTimes(2);
	});

	it("clears parked terminal search when the selected task changes", async () => {
		const firstTerminal = createPersistentTerminalMock();
		const secondTerminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValueOnce(firstTerminal).mockReturnValueOnce(secondTerminal);

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		const harness = container.querySelector("[data-search-open]");
		const subscriber = firstTerminal.subscribe.mock.calls[0]?.[0];
		await act(async () => {
			subscriber?.onSearchOpenRequested?.();
			subscriber?.onSearchResults?.({ resultCount: 7, resultIndex: 4 });
		});

		expect(harness?.getAttribute("data-search-open")).toBe("true");
		expect(harness?.getAttribute("data-search-result-count")).toBe("7");

		await act(async () => {
			root.render(<HookHarness taskId="task-b" workspaceId="project-1" sessionStartedAt={200} />);
		});

		expect(firstTerminal.clearSearch).toHaveBeenCalledTimes(1);
		expect(secondTerminal.clearSearch).not.toHaveBeenCalled();
		expect(harness?.getAttribute("data-search-open")).toBe("false");
		expect(harness?.getAttribute("data-search-result-count")).toBe("0");
		expect(harness?.getAttribute("data-search-result-index")).toBe("-1");
	});

	it("disposes terminal when disabled", async () => {
		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} enabled />);
		});

		disposePersistentTerminalMock.mockClear();

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} enabled={false} />);
		});

		expect(disposePersistentTerminalMock).toHaveBeenCalledTimes(1);
		expect(disposePersistentTerminalMock).toHaveBeenCalledWith("project-1", "task-a");
	});

	it("does not remount when callback props change", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-a"
					workspaceId="project-1"
					sessionStartedAt={100}
					onSummary={() => {}}
					onConnectionReady={() => {}}
				/>,
			);
		});

		expect(terminal.mount).toHaveBeenCalledTimes(1);
		expect(terminal.unmount).not.toHaveBeenCalled();

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-a"
					workspaceId="project-1"
					sessionStartedAt={100}
					onSummary={() => {}}
					onConnectionReady={() => {}}
				/>,
			);
		});

		expect(terminal.mount).toHaveBeenCalledTimes(1);
		expect(terminal.unmount).not.toHaveBeenCalled();
	});

	it("updates terminal appearance when the active theme changes", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		expect(ensurePersistentTerminalMock).toHaveBeenCalledWith(
			expect.objectContaining({
				themeColors: getTerminalThemeColors("default"),
			}),
		);

		await act(async () => {
			saveThemeId("graphite");
		});

		expect(ensurePersistentTerminalMock).toHaveBeenLastCalledWith(
			expect.objectContaining({
				themeColors: getTerminalThemeColors("graphite"),
			}),
		);
	});

	it("opens terminal search and tracks result updates from the persistent terminal", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		const harness = container.querySelector("[data-search-open]");
		expect(harness?.getAttribute("data-search-open")).toBe("false");

		const subscriber = terminal.subscribe.mock.calls[0]?.[0];
		await act(async () => {
			subscriber?.onSearchOpenRequested?.();
			subscriber?.onSearchResults?.({ resultCount: 5, resultIndex: 2 });
		});

		expect(harness?.getAttribute("data-search-open")).toBe("true");
		expect(harness?.getAttribute("data-search-result-count")).toBe("5");
		expect(harness?.getAttribute("data-search-result-index")).toBe("2");
	});

	it("forwards search actions to the persistent terminal and clears search on close", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		const nextButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "next",
		);
		const previousButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "previous",
		);
		const closeButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "close",
		);

		await act(async () => {
			nextButton?.click();
			previousButton?.click();
			closeButton?.click();
		});

		expect(terminal.searchNext).toHaveBeenCalledWith("needle", { caseSensitive: true });
		expect(terminal.searchPrevious).toHaveBeenCalledWith("needle", undefined);
		expect(terminal.clearSearch).toHaveBeenCalledTimes(1);
		expect(terminal.focus).toHaveBeenCalledTimes(1);
	});
});
