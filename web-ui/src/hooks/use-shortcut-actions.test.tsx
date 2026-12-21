import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useShortcutActions } from "@/hooks/use-shortcut-actions";

const fetchRuntimeConfigMock = vi.hoisted(() => vi.fn());
const saveRuntimeConfigMock = vi.hoisted(() => vi.fn());
const showAppToastMock = vi.hoisted(() => vi.fn());
const waitForTerminalLikelyPromptMock = vi.hoisted(() => vi.fn());
const getTerminalControllerMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/runtime-config-query", () => ({
	saveRuntimeConfig: saveRuntimeConfigMock,
	fetchRuntimeConfig: fetchRuntimeConfigMock,
}));

vi.mock("@/components/app-toaster", () => ({
	showAppToast: showAppToastMock,
}));

vi.mock("@/terminal/terminal-controller-registry", () => ({
	getTerminalController: getTerminalControllerMock,
	waitForTerminalLikelyPrompt: waitForTerminalLikelyPromptMock,
}));

interface HookSnapshot {
	runningShortcutStage: string | null;
	handleRunShortcut: ReturnType<typeof useShortcutActions>["handleRunShortcut"];
	handleCreateShortcut: ReturnType<typeof useShortcutActions>["handleCreateShortcut"];
}

function requireSnapshot(snapshot: HookSnapshot | null): HookSnapshot {
	if (snapshot === null) {
		throw new Error("Expected a hook snapshot.");
	}
	return snapshot;
}

function HookHarness({
	onSnapshot,
	prepareTerminalForShortcut,
	sendTaskSessionInput,
	currentProjectId = "project-1",
	selectedShortcutLabel = "Ship",
	shortcuts = [{ label: "Ship", command: "npm run ship" }],
}: {
	onSnapshot: (snapshot: HookSnapshot) => void;
	prepareTerminalForShortcut: Parameters<typeof useShortcutActions>[0]["prepareTerminalForShortcut"];
	sendTaskSessionInput: Parameters<typeof useShortcutActions>[0]["sendTaskSessionInput"];
	currentProjectId?: string | null;
	selectedShortcutLabel?: string | null | undefined;
	shortcuts?: Parameters<typeof useShortcutActions>[0]["shortcuts"];
}): null {
	const shortcutActions = useShortcutActions({
		currentProjectId,
		selectedShortcutLabel,
		shortcuts,
		refreshRuntimeProjectConfig: () => {},
		prepareTerminalForShortcut,
		prepareWaitForTerminalConnectionReady: () => async () => true,
		sendTaskSessionInput,
	});

	useEffect(() => {
		onSnapshot({
			runningShortcutStage: shortcutActions.runningShortcutStage,
			handleRunShortcut: shortcutActions.handleRunShortcut,
			handleCreateShortcut: shortcutActions.handleCreateShortcut,
		});
	}, [
		onSnapshot,
		shortcutActions.handleCreateShortcut,
		shortcutActions.handleRunShortcut,
		shortcutActions.runningShortcutStage,
	]);

	return null;
}

describe("useShortcutActions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		fetchRuntimeConfigMock.mockReset().mockResolvedValue({ shortcuts: [] });
		saveRuntimeConfigMock.mockReset();
		showAppToastMock.mockReset();
		getTerminalControllerMock.mockReset().mockReturnValue({ isReadyForInput: () => true });
		waitForTerminalLikelyPromptMock.mockReset();
		waitForTerminalLikelyPromptMock.mockResolvedValue(true);
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		vi.useRealTimers();
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("interrupts reused terminals before sending the shortcut command", async () => {
		const prepareTerminalForShortcut = vi.fn(async () => ({
			hadExistingOpenTerminal: true,
			ok: true,
			targetTaskId: "__home_terminal__",
		}));
		const sendTaskSessionInput = vi.fn(async () => ({ ok: true }));
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					prepareTerminalForShortcut={prepareTerminalForShortcut}
					sendTaskSessionInput={sendTaskSessionInput}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			await requireSnapshot(latestSnapshot).handleRunShortcut("Ship");
		});

		expect(waitForTerminalLikelyPromptMock).toHaveBeenCalledWith("__home_terminal__", 3000, false);
		expect(sendTaskSessionInput).toHaveBeenNthCalledWith(1, "__home_terminal__", "\u0003", {
			appendNewline: false,
			requireTerminalInputSuccess: true,
		});
		expect(sendTaskSessionInput).toHaveBeenNthCalledWith(2, "__home_terminal__", "npm run ship", {
			appendNewline: true,
			requireTerminalInputSuccess: true,
		});
		expect(showAppToastMock).toHaveBeenCalledWith(
			expect.objectContaining({
				message: "「Ship」已发送到项目终端。",
				action: expect.objectContaining({ label: "查看输出" }),
			}),
			"shortcut-sent",
		);
		const terminal = { scrollToLatest: vi.fn(), focus: vi.fn() };
		getTerminalControllerMock.mockReturnValue(terminal);
		showAppToastMock.mock.calls[0]?.[0].action.onClick();
		expect(terminal.scrollToLatest).toHaveBeenCalledOnce();
		expect(terminal.focus).toHaveBeenCalledOnce();
	});

	it("反馈打开和连接阶段，防重复点击，超时后收到旧终端回执也不再发送", async () => {
		vi.useFakeTimers();
		let connect!: () => void;
		let finish!: () => void;
		const ready = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const prepare = vi.fn<Parameters<typeof useShortcutActions>[0]["prepareTerminalForShortcut"]>(
			async ({ onConnecting }) => {
				connect = onConnecting;
				await ready;
				return { ok: true, targetTaskId: "__home_terminal__", hadExistingOpenTerminal: true };
			},
		);
		const send = vi.fn(async () => ({ ok: true }));
		let snapshot!: HookSnapshot;
		await act(async () =>
			root.render(
				<HookHarness
					prepareTerminalForShortcut={prepare}
					sendTaskSessionInput={send}
					onSnapshot={(value) => {
						snapshot = value;
					}}
				/>,
			),
		);
		let run!: Promise<void>;
		await act(async () => {
			run = snapshot.handleRunShortcut("Ship");
			await snapshot.handleRunShortcut("Ship");
		});
		expect(prepare).toHaveBeenCalledOnce();
		expect(snapshot.runningShortcutStage).toBe("打开终端");
		act(() => connect());
		expect(snapshot.runningShortcutStage).toBe("连接终端");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_000);
			await run;
		});
		expect(snapshot.runningShortcutStage).toBeNull();
		expect(showAppToastMock.mock.calls[0]?.[0].message).toContain("连接终端时，等待超时");
		await act(async () => finish());
		expect(send).not.toHaveBeenCalled();
		expect(showAppToastMock).toHaveBeenCalledOnce();
	});

	it("切换项目后，即便旧项目的提示符随后就绪也不发命令", async () => {
		let resolvePrompt!: (ready: boolean) => void;
		waitForTerminalLikelyPromptMock.mockReturnValue(
			new Promise<boolean>((resolve) => {
				resolvePrompt = resolve;
			}),
		);
		const prepare = vi.fn(async () => ({ ok: true, targetTaskId: "__home_terminal__" }));
		const send = vi.fn(async () => ({ ok: true }));
		let snapshot!: HookSnapshot;
		const render = (projectId: string) =>
			root.render(
				<HookHarness
					currentProjectId={projectId}
					prepareTerminalForShortcut={prepare}
					sendTaskSessionInput={send}
					onSnapshot={(value) => {
						snapshot = value;
					}}
				/>,
			);
		await act(async () => render("project-1"));
		await act(async () => {
			void snapshot.handleRunShortcut("Ship");
		});
		expect(snapshot.runningShortcutStage).toBe("等待提示符");
		await act(async () => render("project-2"));
		expect(showAppToastMock).not.toHaveBeenCalled();
		await act(async () => {
			void snapshot.handleRunShortcut("Ship");
		});
		expect(snapshot.runningShortcutStage).toBe("等待提示符");
		expect(prepare).toHaveBeenCalledTimes(2);
		await act(async () => resolvePrompt(true));
		expect(send).toHaveBeenCalledOnce();
		expect(showAppToastMock).toHaveBeenCalledOnce();
		expect(showAppToastMock.mock.calls[0]?.[0].message).toContain("已发送");
		expect(snapshot.runningShortcutStage).toBeNull();
	});

	it.each(["无连接", "中途断开", "提示符超时"])("%s 时不继续发送脚本", async (condition) => {
		if (condition === "无连接") getTerminalControllerMock.mockReturnValue(null);
		if (condition === "中途断开")
			getTerminalControllerMock.mockReturnValueOnce({ isReadyForInput: () => true }).mockReturnValue(null);
		if (condition === "提示符超时") waitForTerminalLikelyPromptMock.mockResolvedValue(false);
		const send = vi.fn(async () => ({ ok: true }));
		let snapshot!: HookSnapshot;
		await act(async () =>
			root.render(
				<HookHarness
					prepareTerminalForShortcut={async () => ({
						ok: true,
						targetTaskId: "terminal",
						hadExistingOpenTerminal: true,
					})}
					sendTaskSessionInput={send}
					onSnapshot={(value) => {
						snapshot = value;
					}}
				/>,
			),
		);
		await act(async () => snapshot.handleRunShortcut("Ship"));
		expect(send).toHaveBeenCalledTimes(condition === "无连接" ? 0 : 1);
		if (condition !== "无连接") expect(send).toHaveBeenCalledWith("terminal", "\u0003", expect.anything());
		expect(showAppToastMock).toHaveBeenCalledOnce();
		expect(showAppToastMock.mock.calls[0]?.[0].message).toContain("未发送");
		expect(snapshot.runningShortcutStage).toBeNull();
	});

	it("中断原命令失败时提示具体原因并停止发送", async () => {
		const send = vi.fn(async () => ({ ok: false, message: "连接已关闭" }));
		let snapshot!: HookSnapshot;
		await act(async () =>
			root.render(
				<HookHarness
					prepareTerminalForShortcut={async () => ({
						ok: true,
						targetTaskId: "terminal",
						hadExistingOpenTerminal: true,
					})}
					sendTaskSessionInput={send}
					onSnapshot={(value) => {
						snapshot = value;
					}}
				/>,
			),
		);
		await act(async () => snapshot.handleRunShortcut("Ship"));
		expect(snapshot.runningShortcutStage).toBeNull();
		expect(send).toHaveBeenCalledOnce();
		expect(showAppToastMock.mock.calls[0]?.[0].message).toContain("中断原命令时，连接已关闭");
	});

	it("发送超时提示结果未知，迟到的成功回执不再误报或重试", async () => {
		vi.useFakeTimers();
		let finish!: (value: { ok: boolean }) => void;
		const send = vi.fn(
			() =>
				new Promise<{ ok: boolean }>((resolve) => {
					finish = resolve;
				}),
		);
		let snapshot!: HookSnapshot;
		await act(async () =>
			root.render(
				<HookHarness
					prepareTerminalForShortcut={async () => ({ ok: true, targetTaskId: "terminal" })}
					sendTaskSessionInput={send}
					onSnapshot={(value) => {
						snapshot = value;
					}}
				/>,
			),
		);
		await act(async () => {
			void snapshot.handleRunShortcut("Ship");
		});
		expect(snapshot.runningShortcutStage).toBe("发送命令");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_000);
		});
		expect(snapshot.runningShortcutStage).toBeNull();
		expect(showAppToastMock.mock.calls[0]?.[0].message).toContain("发送超时，结果未知");
		await act(async () => finish({ ok: true }));
		expect(send).toHaveBeenCalledOnce();
		expect(showAppToastMock).toHaveBeenCalledOnce();
	});

	it("跨项目导航后仍保存到原项目，并保留打开浮窗后新增的快捷方式", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const prepareTerminalForShortcut = vi.fn(async () => ({ ok: true }));
		const sendTaskSessionInput = vi.fn(async () => ({ ok: true }));
		const onSnapshot = (snapshot: HookSnapshot) => {
			latestSnapshot = snapshot;
		};
		await act(async () =>
			root.render(
				<HookHarness
					currentProjectId="project-a"
					shortcuts={[]}
					prepareTerminalForShortcut={prepareTerminalForShortcut}
					sendTaskSessionInput={sendTaskSessionInput}
					onSnapshot={onSnapshot}
				/>,
			),
		);
		const saveFromOriginalWindow = requireSnapshot(latestSnapshot).handleCreateShortcut;
		await act(async () =>
			root.render(
				<HookHarness
					currentProjectId="project-b"
					shortcuts={[]}
					prepareTerminalForShortcut={prepareTerminalForShortcut}
					sendTaskSessionInput={sendTaskSessionInput}
					onSnapshot={onSnapshot}
				/>,
			),
		);
		fetchRuntimeConfigMock.mockResolvedValue({ shortcuts: [{ label: "Run", command: "npm run build" }] });
		await act(async () => {
			await saveFromOriginalWindow({ label: "Run", command: "npm run dev" });
		});
		expect(fetchRuntimeConfigMock).toHaveBeenCalledWith("project-a");
		expect(saveRuntimeConfigMock).toHaveBeenCalledWith("project-a", {
			shortcuts: [
				{ label: "Run", command: "npm run build" },
				{ label: "Run 2", command: "npm run dev", icon: undefined },
			],
			selectedShortcutLabel: "Run 2",
		});
	});

	it("waits for a prompt without interrupting when it just opened the terminal", async () => {
		const prepareTerminalForShortcut = vi.fn(async () => ({
			hadExistingOpenTerminal: false,
			ok: true,
			targetTaskId: "__home_terminal__",
		}));
		const sendTaskSessionInput = vi.fn(async () => ({ ok: true }));
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					prepareTerminalForShortcut={prepareTerminalForShortcut}
					sendTaskSessionInput={sendTaskSessionInput}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			await requireSnapshot(latestSnapshot).handleRunShortcut("Ship");
		});

		expect(waitForTerminalLikelyPromptMock).toHaveBeenCalledWith("__home_terminal__", 3000, true);
		expect(sendTaskSessionInput).toHaveBeenCalledTimes(1);
		expect(sendTaskSessionInput).toHaveBeenNthCalledWith(1, "__home_terminal__", "npm run ship", {
			appendNewline: true,
			requireTerminalInputSuccess: true,
		});
	});

	it("saves a created shortcut and selects it", async () => {
		saveRuntimeConfigMock.mockResolvedValue({
			selectedShortcutLabel: "Run",
			shortcuts: [{ label: "Run", command: "npm run dev", icon: "play" }],
		});
		const prepareTerminalForShortcut = vi.fn(async () => ({
			hadExistingOpenTerminal: true,
			ok: true,
			targetTaskId: "__home_terminal__",
		}));
		const sendTaskSessionInput = vi.fn(async () => ({ ok: true }));
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					prepareTerminalForShortcut={prepareTerminalForShortcut}
					sendTaskSessionInput={sendTaskSessionInput}
					currentProjectId="project-1"
					selectedShortcutLabel={null}
					shortcuts={[]}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			await requireSnapshot(latestSnapshot).handleCreateShortcut({
				label: "Run",
				command: "npm run dev",
				description: " 启动应用 ",
				icon: "play",
			});
		});

		expect(saveRuntimeConfigMock).toHaveBeenCalledWith("project-1", {
			shortcuts: [{ label: "Run", command: "npm run dev", icon: "play", description: "启动应用" }],
			selectedShortcutLabel: "Run",
		});
		expect(showAppToastMock).not.toHaveBeenCalled();
	});
});
