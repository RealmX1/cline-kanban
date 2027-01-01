import {
	TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_CODE,
	TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_REASON_PREFIX,
} from "@runtime-contract";
import {
	PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN,
	PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
	PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED,
} from "@runtime-peer-kanban-instance-terminal-websocket-close-codes";
import { Terminal as HeadlessTerminal } from "@xterm/headless";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserPerformanceSnapshot } from "@/runtime/browser-performance";
import { notifyPeerKanbanInstanceRecovered } from "@/runtime/peer-kanban-instance-recovery-events";
import { SHELL_SESSION_TERMINAL_COLS, TASK_SESSION_TERMINAL_COLS } from "@/runtime/task-session-geometry";
import * as runtimeTrpcClientQueryModule from "@/runtime/trpc-client";
import type { RuntimeTerminalWsResizeMessage } from "@/runtime/types";
import {
	disposeAllPersistentTerminalsForWorkspace,
	disposePersistentTerminal,
	ensurePersistentTerminal,
	setBoardTerminalsVisible,
} from "@/terminal/persistent-terminal-manager";
import {
	STALE_AGENT_TERMINAL_SESSION_AUTOMATIC_RESUME_VISIBLE_DWELL_MS,
	type StaleAgentTerminalSessionAutomaticResumePhase,
} from "@/terminal/stale-agent-terminal-session-automatic-resume-scheduler";
import { getTerminalGeometry } from "@/terminal/terminal-geometry-registry";
import type * as PlatformModule from "@/utils/platform";

const fitAddonProposeDimensionsMock = vi.hoisted(() => vi.fn<() => { cols: number; rows: number } | undefined>());
const screenPixelSize = vi.hoisted(() => ({ width: 480, height: 320 }));
const createdTerminalOptions = vi.hoisted(() => [] as Array<{ cols?: number; rows?: number }>);
const terminalBuffer = vi.hoisted(() => ({ baseY: 0, viewportY: 0 }));
// transcript 提取读的是 normal buffer（见 terminal-scrollback-transcript-extraction.ts）。
const terminalNormalBuffer = vi.hoisted(() => ({
	length: 0,
	getLine: (_lineIndex: number) => undefined,
}));
const terminalScrollToBottomMock = vi.hoisted(() => vi.fn());
const terminalResetMock = vi.hoisted(() => vi.fn());
const terminalResizeMock = vi.hoisted(() => vi.fn());
const terminalInputEventHandlers = vi.hoisted(() => ({
	key: [] as Array<(data: { key: string }) => void>,
	scroll: [] as Array<(viewportY: number) => void>,
	data: [] as Array<(data: string) => void>,
	binary: [] as Array<(data: string) => void>,
}));
const terminalWriteSideEffect = vi.hoisted(() => ({ current: null as null | ((data: string | Uint8Array) => void) }));
const nativeTerminalParserControl = vi.hoisted(() => ({ enabled: false }));
// 用来复现「xterm 的 write 回调再也不触发」这一真实卡死形态：写队列是一条串行 promise 链，
// 链上任何一次回调没来就永久悬停，applyRestore 第一句正是 await 这条链。
const terminalWriteCallbackControl = vi.hoisted(() => ({
	suspended: false,
	// 被吞掉的写回调原样留档，供「渲染只是慢、后来还是回来了」这类迟到落屏场景显式放行。
	swallowedWriteCompletionCallbacks: [] as Array<() => void>,
}));
const webglAddonConstructions = vi.hoisted(() => ({ count: 0 }));
const platformOverrides = vi.hoisted(() => ({ isSafari: false, isFirefox: false }));
const webSocketInstances = vi.hoisted(
	() =>
		[] as Array<{
			addEventListener: (type: string, handler: (event: MessageEvent) => void) => void;
			close: () => void;
			closeFromServerWithCode: MockWebSocket["closeFromServerWithCode"];
			messageListeners: Array<(event: MessageEvent) => void>;
			onmessage: ((event: MessageEvent) => void) | null;
			onopen: ((event: Event) => void) | null;
			readyState: number;
			sentMessages: string[];
			send: MockWebSocket["send"];
			url: string;
		}>,
);

vi.mock("@xterm/addon-fit", () => ({
	FitAddon: class {
		proposeDimensions(): { cols: number; rows: number } | undefined {
			return fitAddonProposeDimensionsMock();
		}
	},
}));

vi.mock("@xterm/addon-clipboard", () => ({
	ClipboardAddon: class {},
}));

vi.mock("@xterm/addon-search", () => ({
	SearchAddon: class {
		clearDecorations(): void {}

		findNext(): boolean {
			return true;
		}

		findPrevious(): boolean {
			return true;
		}

		onDidChangeResults(_handler: (results: unknown) => void): void {}
	},
}));

vi.mock("@xterm/addon-unicode11", () => ({
	Unicode11Addon: class {},
}));

vi.mock("@xterm/addon-web-links", () => ({
	WebLinksAddon: class {},
}));

vi.mock("@xterm/addon-webgl", () => ({
	WebglAddon: class {
		constructor() {
			webglAddonConstructions.count += 1;
		}

		dispose(): void {}

		onContextLoss(_handler: () => void): void {}
	},
}));

vi.mock("@/utils/platform", async (importOriginal) => {
	const actual = (await importOriginal()) as typeof PlatformModule;
	return {
		...actual,
		get isSafari() {
			return platformOverrides.isSafari;
		},
		get isFirefox() {
			return platformOverrides.isFirefox;
		},
	};
});

vi.mock("@xterm/xterm", () => ({
	Terminal: class {
		cols: number;
		element: HTMLElement | undefined;
		options: { theme?: unknown };
		rows: number;
		unicode = { activeVersion: "" };
		private readonly nativeTerminal = nativeTerminalParserControl.enabled
			? new HeadlessTerminal({ allowProposedApi: true })
			: null;
		get buffer() {
			return this.nativeTerminal?.buffer ?? { active: terminalBuffer, normal: terminalNormalBuffer };
		}

		get modes() {
			return this.nativeTerminal?.modes;
		}
		private readonly inputDataHandlers: Array<(data: string) => void> = [];

		constructor(options: { cols?: number; rows?: number; theme?: unknown }) {
			this.cols = options.cols ?? 80;
			this.rows = options.rows ?? 24;
			this.options = { theme: options.theme };
			createdTerminalOptions.push({
				cols: options.cols,
				rows: options.rows,
			});
		}

		attachCustomKeyEventHandler(_handler: (event: KeyboardEvent) => boolean): void {}

		clear(): void {}

		clearSelection(): void {}

		dispose(): void {
			this.nativeTerminal?.dispose();
		}

		focus(): void {}

		getSelection(): string {
			return "";
		}

		hasSelection(): boolean {
			return false;
		}

		input(text: string): void {
			for (const handler of this.inputDataHandlers) handler(text);
		}

		loadAddon(_addon: unknown): void {}

		onBinary(handler: (data: string) => void): void {
			terminalInputEventHandlers.binary.push(handler);
		}

		onData(handler: (data: string) => void): void {
			this.inputDataHandlers.push(handler);
			terminalInputEventHandlers.data.push(handler);
		}

		onKey(handler: (data: { key: string }) => void): void {
			terminalInputEventHandlers.key.push(handler);
		}
		onScroll(handler: (viewportY: number) => void): void {
			terminalInputEventHandlers.scroll.push(handler);
		}

		open(hostElement: HTMLElement): void {
			this.element = hostElement;
			const screenElement = document.createElement("div");
			screenElement.className = "xterm-screen";
			screenElement.getBoundingClientRect = () =>
				({
					bottom: screenPixelSize.height,
					height: screenPixelSize.height,
					left: 0,
					right: screenPixelSize.width,
					toJSON: () => ({}),
					top: 0,
					width: screenPixelSize.width,
					x: 0,
					y: 0,
				}) as DOMRect;
			hostElement.appendChild(screenElement);
		}

		paste(text: string): void {
			this.input(text);
		}

		reset(): void {
			terminalResetMock();
			this.nativeTerminal?.reset();
		}

		resize(cols: number, rows: number): void {
			terminalResizeMock(cols, rows);
			this.nativeTerminal?.resize(cols, rows);
			this.cols = cols;
			this.rows = rows;
		}

		scrollToBottom(): void {
			terminalScrollToBottomMock();
		}

		write(data: string | Uint8Array, callback?: () => void): void {
			if (this.nativeTerminal) {
				this.nativeTerminal.write(data, callback);
				return;
			}
			if (data === "\x18\x1bc") {
				this.reset();
				callback?.();
				return;
			}
			terminalWriteSideEffect.current?.(data);
			if (terminalWriteCallbackControl.suspended) {
				// 回调故意吞掉：这一次写永远不会「完成」，写队列自此卡死。
				if (callback) {
					terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.push(callback);
				}
				return;
			}
			callback?.();
		}
	},
}));

class MockResizeObserver implements ResizeObserver {
	static readonly instances: MockResizeObserver[] = [];

	constructor(readonly callback: ResizeObserverCallback) {
		MockResizeObserver.instances.push(this);
	}

	readonly root: Element | Document | null = null;
	readonly rootMargin = "";
	readonly thresholds = [0];

	disconnect(): void {}

	observe(_target: Element): void {}

	takeRecords(): ResizeObserverEntry[] {
		return [];
	}

	unobserve(_target: Element): void {}
}

class MockWebSocket {
	static readonly CLOSED = 3;
	static readonly OPEN = 1;

	binaryType: BinaryType = "blob";
	onclose: ((event: CloseEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onopen: ((event: Event) => void) | null = null;
	readyState = MockWebSocket.OPEN;
	readonly messageListeners: Array<(event: MessageEvent) => void> = [];
	readonly sentMessages: string[] = [];
	readonly url: string;

	constructor(url: string | URL) {
		this.url = String(url);
		webSocketInstances.push(this);
	}

	addEventListener(type: string, handler: (event: MessageEvent) => void): void {
		if (type === "message") {
			this.messageListeners.push(handler);
		}
	}

	close(): void {
		this.readyState = MockWebSocket.CLOSED;
		this.onclose?.(new CloseEvent("close"));
	}

	// 服务端带关闭码关掉连接（例如热重启的 1012）。
	closeFromServerWithCode(code: number, reason?: string): void {
		this.readyState = MockWebSocket.CLOSED;
		this.onclose?.(new CloseEvent("close", { code, reason }));
	}

	send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
		if (typeof data === "string") {
			this.sentMessages.push(data);
		}
	}
}

const appearance = {
	cursorColor: "#fff",
	terminalBackgroundColor: "#000",
};

function createContainer(): HTMLDivElement {
	const container = document.createElement("div");
	container.getBoundingClientRect = () => new DOMRect(0, 0, 480, 320);
	document.body.appendChild(container);
	return container;
}

function getResizeMessages(): RuntimeTerminalWsResizeMessage[] {
	return webSocketInstances
		.filter((socket) => socket.url.includes("/api/terminal/control"))
		.flatMap((socket) => socket.sentMessages)
		.map((message) => JSON.parse(message) as RuntimeTerminalWsResizeMessage)
		.filter((message) => message.type === "resize");
}

function dispatchSocketMessage(
	socket: {
		messageListeners: Array<(event: MessageEvent) => void>;
		onmessage: ((event: MessageEvent) => void) | null;
	},
	data: string | ArrayBuffer,
): void {
	const event = new MessageEvent("message", { data });
	for (const listener of socket.messageListeners) {
		listener(event);
	}
	socket.onmessage?.(event);
}

function setDocumentHidden(hidden: boolean): void {
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		value: hidden ? "hidden" : "visible",
		writable: true,
	});
	document.dispatchEvent(new Event("visibilitychange"));
}

function parseControlMessages(socket: {
	sentMessages: string[];
}): Array<{ type: string; bytes?: number; demand?: string }> {
	return socket.sentMessages.map(
		(message) => JSON.parse(message) as { type: string; bytes?: number; demand?: string },
	);
}

function findNewestTerminalSocket(role: "io" | "control") {
	const socket = webSocketInstances.filter((candidate) => candidate.url.includes(`/api/terminal/${role}`)).at(-1);
	if (!socket) throw new Error(`Expected terminal ${role} socket.`);
	return socket;
}

async function completeTerminalRestoreHandshake(): Promise<void> {
	const controlSocket = findNewestTerminalSocket("control");
	dispatchSocketMessage(
		controlSocket,
		JSON.stringify({ type: "restore", snapshot: "保留的终端画面", cols: 80, rows: 24 }),
	);
	await vi.waitFor(() =>
		expect(parseControlMessages(controlSocket).some((message) => message.type === "restore_complete")).toBe(true),
	);
}

describe("persistent-terminal-manager", () => {
	it("分片恢复中隐藏页面会取消恢复等待，后台不反复重连，重显后重新握手", async () => {
		vi.useFakeTimers();
		ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		const control = findNewestTerminalSocket("control");
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "restore_begin",
				streamGenerationId: "00000000-0000-4000-8000-000000000001",
				outputVersion: 0,
				restoreRequestSequenceNumber: 1,
				outputDemandProtocolVersion: 1,
				snapshotByteLength: 100,
				cols: 80,
				rows: 24,
			}),
		);
		setDocumentHidden(true);
		expect(parseControlMessages(control)).toContainEqual({ type: "declare_output_demand", demand: "paused_output" });
		const socketCount = webSocketInstances.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(webSocketInstances).toHaveLength(socketCount);
		setDocumentHidden(false);
		expect(parseControlMessages(control).at(-1)).toMatchObject({
			type: "declare_output_demand",
			demand: "continuous_output",
		});
		await completeTerminalRestoreHandshake();
	});
	it("有效分片进展续期，但恢复总时限不能被持续小片绕过", async () => {
		vi.useFakeTimers();
		ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		const io = findNewestTerminalSocket("io");
		const control = findNewestTerminalSocket("control");
		const identity = {
			streamGenerationId: "00000000-0000-4000-8000-000000000001",
			outputVersion: 0,
			restoreRequestSequenceNumber: 1,
		};
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "restore_begin",
				...identity,
				outputDemandProtocolVersion: 1,
				snapshotByteLength: 100,
				cols: 80,
				rows: 24,
			}),
		);
		for (let index = 0; index < 14; index += 1) {
			await vi.advanceTimersByTimeAsync(4000);
			dispatchSocketMessage(
				control,
				JSON.stringify({ type: "restore_chunk", ...identity, chunkSequenceNumber: index, snapshotPart: "a" }),
			);
		}
		expect(findNewestTerminalSocket("io")).toBe(io);
		await vi.advanceTimersByTimeAsync(4250);
		expect(findNewestTerminalSocket("io")).not.toBe(io);
		expect(parseControlMessages(control).some((message) => message.type === "restore_complete")).toBe(false);
	});
	it("分片快照按身份和连续序号接收，完整解析前不确认，缺片三次后等待恢复信号", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		const identity = {
			streamGenerationId: "00000000-0000-4000-8000-000000000001",
			outputVersion: 7,
			restoreRequestSequenceNumber: 1,
		};
		const send = (message: object) =>
			dispatchSocketMessage(findNewestTerminalSocket("control"), JSON.stringify({ ...identity, ...message }));
		const control = findNewestTerminalSocket("control");
		send({ type: "restore_begin", snapshotByteLength: 6, cols: 80, rows: 24, outputDemandProtocolVersion: 1 });
		send({ type: "restore_chunk", chunkSequenceNumber: 0, snapshotPart: "中文" });
		await vi.advanceTimersByTimeAsync(0);
		expect(parseControlMessages(control).some((message) => message.type === "restore_complete")).toBe(false);
		send({ type: "restore_end", chunkCount: 1, outputVersion: identity.outputVersion + 1 });
		expect(parseControlMessages(control)).not.toContainEqual(expect.objectContaining({ snapshotReceived: true }));
		send({ type: "restore_end", chunkCount: 1 });
		await vi.advanceTimersByTimeAsync(0);
		expect(parseControlMessages(control)).toContainEqual({
			type: "restore_progress",
			...identity,
			receivedChunkCount: 1,
			parsedByteLength: 0,
			snapshotReceived: true,
		});
		expect(parseControlMessages(control)).toContainEqual({
			type: "restore_complete",
			...identity,
			browserParseMs: expect.any(Number),
		});
		for (let attempt = 0; attempt < 3; attempt += 1) {
			send({
				type: "restore_begin",
				snapshotByteLength: 6,
				cols: 80,
				rows: 24,
				outputDemandProtocolVersion: 1,
				restoreRequestSequenceNumber: attempt + 2,
			});
			send({
				type: "restore_chunk",
				chunkSequenceNumber: 1,
				snapshotPart: "中文",
				restoreRequestSequenceNumber: attempt + 2,
			});
			await vi.advanceTimersByTimeAsync(1000);
		}
		const socketCount = webSocketInstances.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(webSocketInstances).toHaveLength(socketCount);
		window.dispatchEvent(new Event("online"));
		await vi.advanceTimersByTimeAsync(0);
		expect(webSocketInstances.length).toBeGreaterThan(socketCount);
		terminal.dispose();
	});
	it("分片回放耗时在新 IO 就绪之前定格", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		let now = 100;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		try {
			await completeTerminalRestoreHandshake();
			const previousIo = findNewestTerminalSocket("io");
			const control = findNewestTerminalSocket("control");
			const identity = {
				streamGenerationId: "00000000-0000-4000-8000-000000000001",
				outputVersion: 7,
				restoreRequestSequenceNumber: 2,
			};
			const send = (message: object) => dispatchSocketMessage(control, JSON.stringify({ ...identity, ...message }));
			send({ type: "restore_begin", snapshotByteLength: 4, cols: 80, rows: 24, outputDemandProtocolVersion: 1 });
			send({ type: "restore_chunk", chunkSequenceNumber: 0, snapshotPart: "test" });
			send({ type: "restore_end", chunkCount: 1 });
			const newIo = findNewestTerminalSocket("io");
			expect(newIo).not.toBe(previousIo);
			newIo.readyState = 0;
			now = 107;
			await vi.advanceTimersByTimeAsync(0);
			expect(parseControlMessages(control).filter((message) => message.type === "restore_complete")).toHaveLength(1);
			now = 2_107;
			newIo.readyState = MockWebSocket.OPEN;
			newIo.onopen?.(new Event("open"));
			expect(parseControlMessages(control)).toContainEqual({
				type: "restore_complete",
				...identity,
				browserParseMs: 7,
			});
		} finally {
			terminal.dispose();
			clock.mockRestore();
		}
	});
	it("镜像换代拒绝已发出的完成确认时，连续三次失败停止重连", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		const onLastError = vi.fn();
		terminal.subscribe({ onLastError });
		try {
			for (let index = 0; index < 3; index++) {
				const control = findNewestTerminalSocket("control");
				const identity = {
					streamGenerationId: "00000000-0000-4000-8000-000000000001",
					outputVersion: index,
					restoreRequestSequenceNumber: 1,
				};
				const send = (message: object) =>
					dispatchSocketMessage(control, JSON.stringify({ ...identity, ...message }));
				send({ type: "restore_begin", snapshotByteLength: 4, cols: 80, rows: 24, outputDemandProtocolVersion: 1 });
				send({ type: "restore_chunk", chunkSequenceNumber: 0, snapshotPart: "test" });
				send({ type: "restore_end", chunkCount: 1 });
				await vi.advanceTimersByTimeAsync(0);
				expect(parseControlMessages(control)).toContainEqual(
					expect.objectContaining({ type: "restore_complete", ...identity }),
				);

				control.closeFromServerWithCode(
					TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_CODE,
					`${TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_REASON_PREFIX}${identity.restoreRequestSequenceNumber}`,
				);
				if (index < 2) {
					await vi.advanceTimersByTimeAsync(2000);
					expect(findNewestTerminalSocket("control")).not.toBe(control);
				}
			}
			const socketCount = webSocketInstances.length;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(webSocketInstances).toHaveLength(socketCount);
			expect(onLastError).toHaveBeenLastCalledWith(expect.stringContaining("已连续失败三次"));
		} finally {
			terminal.dispose();
		}
	});
	it("仅统计可见终端编辑键到下一帧，忽略焦点报告、泊车、静默过期与跨挂载的解析回调", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-measure", workspaceId: "workspace-1" });
		const container = createContainer();
		terminal.mount(container, appearance, { isVisible: true });
		await completeTerminalRestoreHandshake();
		const io = findNewestTerminalSocket("io");
		const count = (name: string) => browserPerformanceSnapshot().operations[name]?.count ?? 0;
		const inputs = () => count("terminal.inputToNextOutput");
		const parses = () => count("terminal.outputToParsed");
		const before = inputs();
		const key = () => {
			for (const handle of terminalInputEventHandlers.key) handle({ key: "a" });
			for (const send of terminalInputEventHandlers.data) send("a");
		};
		for (const send of terminalInputEventHandlers.data) send("\x1b[O");
		dispatchSocketMessage(io, "progress");
		expect(inputs()).toBe(before);
		key();
		key();
		dispatchSocketMessage(io, "aa");
		await vi.advanceTimersByTimeAsync(0);
		expect(inputs()).toBe(before + 1);
		key();
		await vi.advanceTimersByTimeAsync(30001);
		dispatchSocketMessage(io, "late");
		await vi.advanceTimersByTimeAsync(0);
		expect(inputs()).toBe(before + 1);
		const parsed = parses();
		terminalWriteCallbackControl.suspended = true;
		dispatchSocketMessage(io, "old");
		await vi.advanceTimersByTimeAsync(0);
		key();
		terminal.unmount(container);
		terminalWriteCallbackControl.suspended = false;
		dispatchSocketMessage(io, "parked");
		terminal.mount(container, appearance, { isVisible: true });
		terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.shift()?.();
		await vi.advanceTimersByTimeAsync(0);
		expect(parses()).toBe(parsed);
		dispatchSocketMessage(io, "new");
		await vi.advanceTimersByTimeAsync(0);
		expect(inputs()).toBe(before + 1);
		expect(parses()).toBe(parsed + 1);
		terminal.dispose();
	});

	it("一批解析期间上滚，余下帧不会把用户拉回底部", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-scroll", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		const io = findNewestTerminalSocket("io");
		terminalWriteCallbackControl.suspended = true;
		dispatchSocketMessage(io, "one");
		dispatchSocketMessage(io, "two");
		await vi.advanceTimersByTimeAsync(0);
		const callbacks = terminalWriteCallbackControl.swallowedWriteCompletionCallbacks;
		expect(callbacks).toHaveLength(2);
		const frames: FrameRequestCallback[] = [];
		const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
		terminalScrollToBottomMock.mockClear();
		try {
			callbacks.shift()?.();
			expect(frames).toHaveLength(1);
			terminalBuffer.baseY = 20;
			for (const handle of terminalInputEventHandlers.scroll) handle(0);
			callbacks.shift()?.();
			for (const callback of frames) callback(0);
			expect(terminalScrollToBottomMock).not.toHaveBeenCalled();
		} finally {
			frame.mockRestore();
		}
		terminal.dispose();
	});

	it("积压的小帧按原顺序交给 xterm，首帧不等凑批，逐帧解析后才确认", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-burst", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		const io = findNewestTerminalSocket("io");
		const control = findNewestTerminalSocket("control");
		const notices = vi.fn();
		terminal.subscribe({ onOutputText: notices });
		const writes = vi.fn();
		terminalWriteSideEffect.current = writes;
		terminalWriteCallbackControl.suspended = true;
		const callbacks = terminalWriteCallbackControl.swallowedWriteCompletionCallbacks;
		dispatchSocketMessage(io, "A");
		await vi.advanceTimersByTimeAsync(0);
		expect(writes).toHaveBeenCalledTimes(1);
		for (let i = 0; i < 65; i++) dispatchSocketMessage(io, String(i));
		await vi.advanceTimersByTimeAsync(0);
		expect(callbacks).toHaveLength(1);
		callbacks.shift()?.();
		await vi.advanceTimersByTimeAsync(8);
		expect(callbacks).toHaveLength(64);
		expect(writes.mock.calls.slice(1).map(([text]) => text)).toEqual(Array.from({ length: 64 }, (_, i) => String(i)));
		expect(notices).toHaveBeenCalledTimes(1);
		expect(parseControlMessages(control).at(-1)).toEqual({ type: "output_ack", bytes: 1 });
		for (const complete of callbacks.splice(0)) complete();
		await vi.advanceTimersByTimeAsync(8);
		expect(writes).toHaveBeenLastCalledWith("64");
		expect(callbacks).toHaveLength(1);
		expect(notices).toHaveBeenCalledTimes(65);
		expect(parseControlMessages(control).at(-1)).toEqual({ type: "output_ack", bytes: 118 });
		callbacks.shift()?.();
		await vi.advanceTimersByTimeAsync(8);
		expect(parseControlMessages(control).at(-1)).toEqual({ type: "output_ack", bytes: 2 });
		terminal.dispose();
	});

	it("待解析实时帧不跨 16KiB、重置或同一连接的恢复序号", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-epoch", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		const io = findNewestTerminalSocket("io");
		const control = findNewestTerminalSocket("control");
		terminalWriteCallbackControl.suspended = true;
		const callbacks = terminalWriteCallbackControl.swallowedWriteCompletionCallbacks;
		dispatchSocketMessage(io, new Uint8Array(16 * 1024).buffer);
		dispatchSocketMessage(io, "old");
		terminal.reset();
		dispatchSocketMessage(io, "prior");
		await vi.advanceTimersByTimeAsync(0);
		expect(callbacks).toHaveLength(1);
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "output_demand_state",
				demand: "continuous_output",
				restoreRequestSequenceNumber: 2,
			}),
		);
		dispatchSocketMessage(io, "new");
		for (let i = 0; i < 3; i++) {
			expect(callbacks).toHaveLength(1);
			callbacks.shift()?.();
			await vi.advanceTimersByTimeAsync(8);
		}
		expect(parseControlMessages(control).filter((message) => message.type === "output_ack")).toEqual([]);
		expect(callbacks).toHaveLength(1);
		callbacks.shift()?.();
		await vi.advanceTimersByTimeAsync(8);
		expect(parseControlMessages(control).filter((message) => message.type === "output_ack")).toEqual([
			{ type: "output_ack", bytes: 3 },
		]);
		terminal.dispose();
	});

	it("解析后的 ACK 累计 32KiB 或等待 8ms，连接淘汰时取消旧批次", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		const io = findNewestTerminalSocket("io");
		const control = findNewestTerminalSocket("control");
		dispatchSocketMessage(io, new Uint8Array(16 * 1024).buffer);
		await vi.advanceTimersByTimeAsync(0);
		expect(parseControlMessages(control).filter((message) => message.type === "output_ack")).toEqual([]);
		dispatchSocketMessage(io, new Uint8Array(16 * 1024).buffer);
		await vi.advanceTimersByTimeAsync(0);
		expect(parseControlMessages(control).filter((message) => message.type === "output_ack")).toEqual([
			{ type: "output_ack", bytes: 32 * 1024 },
		]);
		dispatchSocketMessage(io, new Uint8Array(7).buffer);
		await vi.advanceTimersByTimeAsync(7);
		expect(parseControlMessages(control).filter((message) => message.type === "output_ack")).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(parseControlMessages(control).at(-1)).toEqual({ type: "output_ack", bytes: 7 });
		dispatchSocketMessage(io, new Uint8Array(3).buffer);
		await vi.advanceTimersByTimeAsync(0);
		terminal.dispose();
		await vi.advanceTimersByTimeAsync(8);
		expect(parseControlMessages(control).filter((message) => message.type === "output_ack")).toHaveLength(2);
	});
	beforeEach(() => {
		fitAddonProposeDimensionsMock.mockReset();
		fitAddonProposeDimensionsMock.mockReturnValue({ cols: 80, rows: 30 });
		terminalBuffer.baseY = 0;
		terminalBuffer.viewportY = 0;
		terminalScrollToBottomMock.mockReset();
		terminalResetMock.mockReset();
		terminalResizeMock.mockReset();
		terminalInputEventHandlers.key.length = 0;
		terminalInputEventHandlers.scroll.length = 0;
		terminalInputEventHandlers.data.length = 0;
		terminalInputEventHandlers.binary.length = 0;
		terminalWriteSideEffect.current = null;
		nativeTerminalParserControl.enabled = false;
		terminalWriteCallbackControl.suspended = false;
		terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.length = 0;
		webglAddonConstructions.count = 0;
		platformOverrides.isSafari = false;
		platformOverrides.isFirefox = false;
		createdTerminalOptions.length = 0;
		webSocketInstances.length = 0;
		MockResizeObserver.instances.length = 0;
		screenPixelSize.width = 480;
		screenPixelSize.height = 320;
		Object.defineProperty(globalThis, "ResizeObserver", {
			configurable: true,
			value: MockResizeObserver,
			writable: true,
		});
		Object.defineProperty(globalThis, "WebSocket", {
			configurable: true,
			value: MockWebSocket,
			writable: true,
		});
		Object.defineProperty(window, "requestAnimationFrame", {
			configurable: true,
			value: (callback: FrameRequestCallback) => {
				callback(0);
				return 1;
			},
			writable: true,
		});
		setDocumentHidden(false);
	});

	afterEach(() => {
		disposeAllPersistentTerminalsForWorkspace("workspace-1");
		window.history.replaceState(null, "", window.location.pathname);
		vi.useRealTimers();
		document.body.replaceChildren();
	});

	it("滚轮按实际行高校准旧字段并保留标准行单位，隐藏终端拒绝投递", () => {
		vi.useFakeTimers();
		fitAddonProposeDimensionsMock.mockReturnValue({ cols: 80, rows: 20 });
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		const container = createContainer();
		terminal.mount(container, appearance, { isVisible: true });
		vi.advanceTimersByTime(100);
		const wheelEvents: WheelEvent[] = [];
		container.addEventListener("wheel", (event) => wheelEvents.push(event));
		expect(terminal.scrollByMouseWheelLines(-3)).toBe(true);
		expect(wheelEvents).toHaveLength(1);
		expect(wheelEvents[0]).toMatchObject({
			deltaY: -3,
			deltaMode: 1,
			// 每行 16px，xterm 向外取整后为 48px，普通历史正好滚动三行。
			wheelDeltaY: 114,
			wheelDelta: 114,
			clientX: 240,
			clientY: 160,
			bubbles: true,
		});
		terminal.mount(container, appearance, { isVisible: false });
		expect(terminal.scrollByMouseWheelLines(3)).toBe(false);
		expect(wheelEvents).toHaveLength(1);
	});

	it("reclaims the oldest parked terminal beyond the cap, keeping mounted and newer parked ones", () => {
		// mounted 终端（mount 后 visibleContainer 非 null → 非 parked）：永不参与 LRU 回收。
		const mounted = ensurePersistentTerminal({ ...appearance, taskId: "task-keep", workspaceId: "workspace-1" });
		mounted.mount(createContainer(), appearance, { isVisible: true });
		const mountedDisposeSpy = vi.spyOn(mounted, "dispose");

		// 三个 parked 终端（创建后不 mount → isParked()===true）；上限 MAX_PARKED_TERMINALS=2。
		const oldestParked = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		const oldestDisposeSpy = vi.spyOn(oldestParked, "dispose");
		const newerParked = ensurePersistentTerminal({ ...appearance, taskId: "task-b", workspaceId: "workspace-1" });
		const newerDisposeSpy = vi.spyOn(newerParked, "dispose");
		// 创建第 3 个 parked 触发 sweep：parked=[task-a, task-b, task-c]，只回收最旧的 task-a。
		ensurePersistentTerminal({ ...appearance, taskId: "task-c", workspaceId: "workspace-1" });

		expect(oldestDisposeSpy).toHaveBeenCalledTimes(1); // 最旧 parked 被回收
		expect(newerDisposeSpy).not.toHaveBeenCalled(); // 较新 parked 在最近 2 个内，保留
		expect(mountedDisposeSpy).not.toHaveBeenCalled(); // mounted 永不被回收
	});

	it.each([undefined, "new-runtime-incarnation"])(
		"未捕获打开时的会话代次时阻止带参数重启（当前代次=%s）",
		async (currentIncarnation) => {
			const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
			const restart = terminal.captureAgentSessionRestartForFloatingForm();
			const refresh = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true });
			const readCurrentSession = vi.fn(async () => ({
				summary: { taskId: "task-a", runtimeSessionIncarnationId: currentIncarnation },
			}));
			const client = vi.spyOn(runtimeTrpcClientQueryModule, "getRuntimeTrpcClient").mockReturnValue({
				runtime: {
					getTaskConversationSession: {
						query: readCurrentSession,
					},
				},
			} as unknown as ReturnType<typeof runtimeTrpcClientQueryModule.getRuntimeTrpcClient>);
			try {
				await expect(restart(["--extra-argument"])).rejects.toThrow("暂时无法核对原会话代次");
				expect(refresh).not.toHaveBeenCalled();
			} finally {
				client.mockRestore();
			}
		},
	);

	it("does not resend unchanged resize control frames", () => {
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();

		terminal.mount(container, appearance, { isVisible: true });
		terminal.mount(container, appearance, { isVisible: true });

		expect(getResizeMessages()).toEqual([
			{
				cols: 80,
				pixelHeight: 320,
				pixelWidth: 480,
				rows: 30,
				type: "resize",
			},
		]);
	});

	it.each([false, true])("隐藏挂载的异步尺寸回调不调整 PTY，可见后正常调整（预热=%s）", async (prewarmed) => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-hidden-resize",
			workspaceId: "workspace-1",
			deferAutomaticSessionResumeUntilVisibleMount: prewarmed,
		});
		const container = createContainer();
		terminal.mount(container, appearance, { isVisible: false });
		const observer = MockResizeObserver.instances.at(-1);
		if (!observer) throw new Error("隐藏挂载未注册 ResizeObserver");
		// 浏览器首次尺寸通知在 observe 返回后异步到达，再经 manager 的防抖计时器执行。
		await Promise.resolve().then(() => observer.callback([], observer));
		vi.advanceTimersByTime(50);

		expect(fitAddonProposeDimensionsMock).not.toHaveBeenCalled();
		expect(getResizeMessages()).toEqual([]);
		terminal.mount(container, appearance, { isVisible: true });
		vi.advanceTimersByTime(20);
		expect(getResizeMessages().map((message) => [message.cols, message.rows])).toEqual([[80, 30]]);

		const visibleObserver = MockResizeObserver.instances.at(-1);
		if (!visibleObserver) throw new Error("可见挂载未注册 ResizeObserver");
		fitAddonProposeDimensionsMock.mockReturnValue({ cols: 100, rows: 31 });
		await Promise.resolve().then(() => visibleObserver.callback([], visibleObserver));
		vi.advanceTimersByTime(50);
		expect(getResizeMessages().map((message) => [message.cols, message.rows])).toEqual([
			[80, 30],
			[100, 31],
		]);
	});

	it("CSS 隐藏页签保留最后可见尺寸，恢复可见后按实际尺寸调整", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-css-hidden",
			workspaceId: "workspace-1",
		});
		const container = createContainer();
		terminal.mount(container, appearance, { isVisible: true });
		vi.advanceTimersByTime(20);
		const observer = MockResizeObserver.instances.at(-1);
		if (!observer) throw new Error("终端未注册 ResizeObserver");
		expect(getTerminalGeometry("task-css-hidden")).toEqual({ cols: 80, rows: 30 });
		fitAddonProposeDimensionsMock.mockClear();
		fitAddonProposeDimensionsMock.mockReturnValue({ cols: 10, rows: 6 });
		container.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
		await Promise.resolve().then(() => observer.callback([], observer));
		vi.advanceTimersByTime(50);
		expect(fitAddonProposeDimensionsMock).not.toHaveBeenCalled();
		expect(getTerminalGeometry("task-css-hidden")).toEqual({ cols: 80, rows: 30 });
		expect(getResizeMessages().map((message) => [message.cols, message.rows])).toEqual([[80, 30]]);

		container.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400);
		fitAddonProposeDimensionsMock.mockReturnValue({ cols: 100, rows: 31 });
		await Promise.resolve().then(() => observer.callback([], observer));
		vi.advanceTimersByTime(50);
		expect(getTerminalGeometry("task-css-hidden")).toEqual({ cols: 100, rows: 31 });
		expect(getResizeMessages().map((message) => [message.cols, message.rows])).toEqual([
			[80, 30],
			[100, 31],
		]);
	});

	it("sends a resize control frame when fitted dimensions change", () => {
		fitAddonProposeDimensionsMock.mockReturnValueOnce({ cols: 80, rows: 30 }).mockReturnValueOnce({
			cols: 100,
			rows: 31,
		});
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();

		terminal.mount(container, appearance, { isVisible: true });
		terminal.mount(container, appearance, { isVisible: true });

		expect(getResizeMessages().map((message) => [message.cols, message.rows])).toEqual([
			[80, 30],
			[100, 31],
		]);
	});

	// 防回灌守卫：移动视口下行数必须与桌面一样如实跟随 fit 结果，不得被「钉在首次适配值」。
	// 曾短暂存在过一个 mobileLockedRows 软键盘锁，它把首次 fit 的行数永久锁死：既可能锁进
	// display:none 容器算出的极小值且再也抬不回来，也会在可视高度真的变小时让 TUI 把输入行
	// 绘到已被裁掉、且不属于 scrollback 的底部行里（手机上无法靠滚动找回）。若未来又有人以
	// 「防软键盘抖动」为由把行数锁回去，这条会当场失败。
	it("keeps rows following fitted dimensions on a mobile viewport instead of pinning the first fit", () => {
		const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(
			(query: string) =>
				({
					matches: true,
					media: query,
					onchange: null,
					addListener: () => {},
					removeListener: () => {},
					addEventListener: () => {},
					removeEventListener: () => {},
					dispatchEvent: () => false,
				}) as MediaQueryList,
		);
		// 第一次 fit 落在一个高度极小的容器上（模拟 display:none 的 tab），随后容器恢复正常高度，
		// 最后可视高度真的变小（软键盘/横屏）——三段都必须原样传播。
		fitAddonProposeDimensionsMock
			.mockReturnValueOnce({ cols: 40, rows: 2 })
			.mockReturnValueOnce({ cols: 40, rows: 24 })
			.mockReturnValueOnce({ cols: 40, rows: 10 });
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();

		terminal.mount(container, appearance, { isVisible: true });
		terminal.mount(container, appearance, { isVisible: true });
		terminal.mount(container, appearance, { isVisible: true });

		expect(getResizeMessages().map((message) => [message.cols, message.rows])).toEqual([
			[40, 2],
			[40, 24],
			[40, 10],
		]);
		matchMediaSpy.mockRestore();
	});

	it("initializes shell persistent terminals with shell columns", () => {
		ensurePersistentTerminal({
			...appearance,
			taskId: "__home_terminal__",
			workspaceId: "workspace-1",
		});
		ensurePersistentTerminal({
			...appearance,
			taskId: "__detail_terminal__:task-a",
			workspaceId: "workspace-1",
		});
		ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});

		expect(createdTerminalOptions.map((options) => options.cols)).toEqual([
			SHELL_SESSION_TERMINAL_COLS,
			SHELL_SESSION_TERMINAL_COLS,
			TASK_SESSION_TERMINAL_COLS,
		]);
	});

	it("reconnects the terminal stream after a websocket close", () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();
		const lastErrors: Array<string | null> = [];
		terminal.subscribe({
			onLastError: (message) => {
				lastErrors.push(message);
			},
		});
		terminal.mount(container, appearance, { isVisible: true });
		const originalIoSocket = webSocketInstances.find((socket) => socket.url.includes("/api/terminal/io"));

		originalIoSocket?.close();
		vi.advanceTimersByTime(250);

		const ioSockets = webSocketInstances.filter((socket) => socket.url.includes("/api/terminal/io"));
		expect(ioSockets).toHaveLength(2);
		expect(lastErrors.at(-1)).toBe("终端恢复连接中断，正在重新握手。");
	});

	it.each(["io", "control"] as const)("仅 %s 通道断线也成对更换 viewer，快照落屏前不报告就绪", async (role) => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		const onConnectionReady = vi.fn();
		terminal.subscribe({ onConnectionReady });
		await completeTerminalRestoreHandshake();
		onConnectionReady.mockClear();
		const originalIoSocket = findNewestTerminalSocket("io");
		const originalControlSocket = findNewestTerminalSocket("control");
		const originalClientId = new URL(originalControlSocket.url).searchParams.get("clientId");

		findNewestTerminalSocket(role).close();
		vi.advanceTimersByTime(250);

		const currentIoSocket = findNewestTerminalSocket("io");
		const currentControlSocket = findNewestTerminalSocket("control");
		expect(currentIoSocket).not.toBe(originalIoSocket);
		expect(currentControlSocket).not.toBe(originalControlSocket);
		expect(originalIoSocket.readyState).toBe(MockWebSocket.CLOSED);
		expect(originalControlSocket.readyState).toBe(MockWebSocket.CLOSED);
		const currentClientId = new URL(currentControlSocket.url).searchParams.get("clientId");
		expect(currentClientId).not.toBe(originalClientId);
		expect(new URL(currentIoSocket.url).searchParams.get("clientId")).toBe(currentClientId);
		currentIoSocket.onopen?.(new Event("open"));
		currentControlSocket.onopen?.(new Event("open"));
		expect(onConnectionReady).not.toHaveBeenCalled();
		await completeTerminalRestoreHandshake();
		expect(onConnectionReady).toHaveBeenCalledTimes(1);
	});

	it.each(["none", "exited", "failed", "interrupted"] as const)(
		"无进程且 facet 为 %s 时屏蔽终端输入，恢复后不补发旧输入",
		(liveness) => {
			const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
			const ioSocket = findNewestTerminalSocket("io");
			const sendSpy = vi.spyOn(ioSocket, "send");
			const userTurnKind = { none: null, exited: "review", failed: "error", interrupted: "interrupted" }[liveness];
			dispatchSocketMessage(
				findNewestTerminalSocket("control"),
				JSON.stringify({
					type: "state",
					summary: {
						taskId: "task-a",
						agentId: "codex",
						pid: null,
						// 故意与 facet 不同，防止输入门控读回 legacy state。
						state: "running",
						turnOwner: liveness === "none" ? null : "user",
						liveness,
						userTurnKind,
					},
				}),
			);
			for (const report of ["\u001b[<35;14;5M", "\u001b[I", "\u001b[?1;2c", "键盘输入"]) {
				for (const handler of terminalInputEventHandlers.data) handler(report);
			}
			for (const handler of terminalInputEventHandlers.binary) handler("\u001b[M !!");
			expect(terminal.input("已退出时的输入")).toBe(false);
			expect(terminal.paste("已退出时的粘贴")).toBe(false);
			expect(sendSpy).not.toHaveBeenCalled();

			dispatchSocketMessage(
				findNewestTerminalSocket("control"),
				JSON.stringify({
					type: "state",
					summary: { taskId: "task-a", pid: 4321, turnOwner: "user", liveness: "live", userTurnKind: "review" },
				}),
			);
			expect(sendSpy).not.toHaveBeenCalled();
			expect(terminal.input("恢复后的输入")).toBe(true);
			expect(terminal.paste("恢复后的粘贴")).toBe(true);
			expect(sendSpy.mock.calls).toEqual([["恢复后的输入"], ["恢复后的粘贴"]]);
			for (const handler of terminalInputEventHandlers.binary) handler("\u001b[M !!");
			expect(sendSpy).toHaveBeenLastCalledWith(new Uint8Array([27, 91, 77, 32, 33, 33]));
		},
	);

	it("摘要未知时保持输入兼容", () => {
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		expect(terminal.input("摘要尚未到达")).toBe(true);
		expect(findNewestTerminalSocket("io").sentMessages).toEqual(["摘要尚未到达"]);
	});

	it("短暂连接成功后仍按指数退避，稳定五秒后才恢复首档延迟", async () => {
		vi.useFakeTimers();
		ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		const countIoSockets = () =>
			webSocketInstances.filter((socket) => socket.url.includes("/api/terminal/io")).length;
		for (const delayMs of [250, 500, 1_000, 2_000, 4_000, 5_000]) {
			const previousSocketCount = countIoSockets();
			findNewestTerminalSocket("io").close();
			vi.advanceTimersByTime(delayMs - 1);
			expect(countIoSockets()).toBe(previousSocketCount);
			vi.advanceTimersByTime(1);
			expect(countIoSockets()).toBe(previousSocketCount + 1);
			findNewestTerminalSocket("io").onopen?.(new Event("open"));
			await completeTerminalRestoreHandshake();
		}
		vi.advanceTimersByTime(5_000);
		const stableSocketCount = countIoSockets();
		findNewestTerminalSocket("io").close();
		vi.advanceTimersByTime(249);
		expect(countIoSockets()).toBe(stableSocketCount);
		vi.advanceTimersByTime(1);
		expect(countIoSockets()).toBe(stableSocketCount + 1);
	});

	it("单通道打开不取消另一通道的重试，整组恢复前不清除错误或报告就绪", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		const onLastError = vi.fn();
		const onConnectionReady = vi.fn();
		terminal.subscribe({ onLastError, onConnectionReady });
		await completeTerminalRestoreHandshake();
		onConnectionReady.mockClear();
		findNewestTerminalSocket("io").close();
		findNewestTerminalSocket("control").close();
		vi.advanceTimersByTime(250);
		const supersededIoSocket = findNewestTerminalSocket("io");
		findNewestTerminalSocket("control").close();
		supersededIoSocket.onopen?.(new Event("open"));
		expect(onLastError.mock.lastCall?.[0]).toContain("重新握手");
		expect(onConnectionReady).not.toHaveBeenCalled();
		const previousSocketCount = webSocketInstances.length;
		terminal.mount(createContainer(), appearance, { isVisible: true });
		expect(webSocketInstances).toHaveLength(previousSocketCount);
		vi.advanceTimersByTime(500);
		expect(webSocketInstances).toHaveLength(previousSocketCount + 2);
		const ioSocket = findNewestTerminalSocket("io");
		const controlSocket = findNewestTerminalSocket("control");
		controlSocket.onopen?.(new Event("open"));
		expect(onConnectionReady).not.toHaveBeenCalled();
		ioSocket.readyState = 0;
		dispatchSocketMessage(
			controlSocket,
			JSON.stringify({ type: "restore", snapshot: "保留的终端画面", cols: 80, rows: 24 }),
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(parseControlMessages(controlSocket).filter((message) => message.type === "restore_complete")).toEqual([]);
		expect(onConnectionReady).not.toHaveBeenCalled();
		ioSocket.readyState = MockWebSocket.OPEN;
		ioSocket.onopen?.(new Event("open"));
		expect(parseControlMessages(controlSocket).filter((message) => message.type === "restore_complete")).toEqual([
			{ type: "restore_complete" },
		]);
		expect(onConnectionReady).toHaveBeenCalledTimes(1);
		expect(onLastError).toHaveBeenLastCalledWith(null);
	});

	it.each([false, true])("dispose 取消重连与连接稳定计时器（重连在途=%s）", async (isReconnecting) => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		if (isReconnecting) findNewestTerminalSocket("io").close();
		terminal.dispose();
		const previousSocketCount = webSocketInstances.length;
		vi.advanceTimersByTime(20_000);
		expect(webSocketInstances).toHaveLength(previousSocketCount);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("runtime 以 1012 关闭流时说明热重启，并从最短退避重新连接", () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();
		const lastErrors: Array<string | null> = [];
		terminal.subscribe({
			onLastError: (message) => {
				lastErrors.push(message);
			},
		});
		terminal.mount(container, appearance, { isVisible: true });
		const listIoSockets = () => webSocketInstances.filter((socket) => socket.url.includes("/api/terminal/io"));

		// 一次普通断线把退避推到下一档（500ms）。
		listIoSockets()[0]?.close();
		vi.advanceTimersByTime(250);
		expect(listIoSockets()).toHaveLength(2);

		listIoSockets()[1]?.closeFromServerWithCode(1012);
		expect(lastErrors.at(-1)).toBe("Kanban is hot-restarting; agent sessions keep running. Reconnecting...");
		// 退避已重置：250ms 就重连，而不是 500ms。
		vi.advanceTimersByTime(250);
		expect(listIoSockets()).toHaveLength(3);
	});

	// 运行时 redeploy（服务端重启）不会重建 PersistentTerminal：两条 socket 关闭只走 scheduleReconnect →
	// ensureConnected，在同一个实例上重连。重连后服务端 mirror 已丢 ⇒ 空 restore 快照把 xterm reset 成白板，
	// 「有没有渲染过内容」必须跟着落回 false，面板的可解释空态（+「重启终端会话」按钮）才会出现。
	it("resets rendered-content presence when an empty restore snapshot clears a reconnected terminal", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		terminal.mount(createContainer(), appearance, { isVisible: true });
		const terminalContentPresenceChanges: boolean[] = [];
		terminal.subscribe({
			onTerminalContentPresenceChange: (hasRenderedAnyTerminalContent) => {
				terminalContentPresenceChanges.push(hasRenderedAnyTerminalContent);
			},
		});
		const ioSocket = webSocketInstances.find((socket) => socket.url.includes("/api/terminal/io"));
		const controlSocket = webSocketInstances.find((socket) => socket.url.includes("/api/terminal/control"));
		if (!ioSocket || !controlSocket) {
			throw new Error("Expected both control and io sockets.");
		}

		dispatchSocketMessage(
			controlSocket,
			JSON.stringify({ type: "restore", snapshot: "restored screen", cols: 80, rows: 30 }),
		);
		await vi.waitFor(() => {
			expect(terminalContentPresenceChanges).toEqual([false, true]);
		});

		// 服务端重启：两条 socket 关闭，同一实例（未 dispose）退避重连。
		ioSocket.close();
		controlSocket.close();
		await vi.advanceTimersByTimeAsync(1000);
		const reconnectedControlSocket = webSocketInstances
			.filter((socket) => socket.url.includes("/api/terminal/control"))
			.at(-1);
		if (!reconnectedControlSocket || reconnectedControlSocket === controlSocket) {
			throw new Error("Expected a reconnected control socket.");
		}

		dispatchSocketMessage(
			reconnectedControlSocket,
			JSON.stringify({ type: "restore", snapshot: "", cols: 80, rows: 30 }),
		);
		await vi.waitFor(() => {
			expect(terminalContentPresenceChanges).toEqual([false, true, false]);
		});
	});

	it("隐藏输出实验在观察操作期间保持接收，观察结束后恢复暂停", async () => {
		vi.useFakeTimers();
		window.history.replaceState(null, "", "?terminalOutputDemandExperiment=hidden_page");
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-demand", workspaceId: "workspace-1" });
		terminal.mount(createContainer(), appearance, { isVisible: true });
		const control = findNewestTerminalSocket("control");
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "restore",
				snapshot: "保留画面",
				cols: 80,
				rows: 24,
				outputDemandProtocolVersion: 1,
				outputVersion: 0,
				streamGenerationId: "00000000-0000-4000-8000-000000000001",
				restoreRequestSequenceNumber: 1,
			}),
		);
		await vi.advanceTimersByTimeAsync(20);
		setDocumentHidden(true);
		expect(parseControlMessages(control)).toContainEqual({ type: "declare_output_demand", demand: "paused_output" });
		const observation = terminal.waitForLikelyPrompt(1000);
		expect(
			parseControlMessages(control).some(
				(message) => message.type === "declare_output_demand" && message.demand === "continuous_output",
			),
		).toBe(true);
		await vi.advanceTimersByTimeAsync(1000);
		expect(await observation).toBe(false);
		expect(
			parseControlMessages(control).filter(
				(message) => message.type === "declare_output_demand" && message.demand === "paused_output",
			),
		).toHaveLength(2);
	});

	it("空闲隐藏再重显后，免快照连续输出改用服务端公布的恢复序号确认", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-demand", workspaceId: "workspace-1" });
		terminal.mount(createContainer(), appearance, { isVisible: true });
		const control = findNewestTerminalSocket("control");
		const io = findNewestTerminalSocket("io");
		const streamGenerationId = "00000000-0000-4000-8000-000000000001";
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "restore",
				snapshot: "稳定画面",
				cols: 80,
				rows: 24,
				outputDemandProtocolVersion: 1,
				outputVersion: 4,
				streamGenerationId,
				restoreRequestSequenceNumber: 1,
			}),
		);
		await vi.advanceTimersByTimeAsync(20);
		setDocumentHidden(true);
		expect(parseControlMessages(control)).toContainEqual({ type: "declare_output_demand", demand: "paused_output" });
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "output_demand_state",
				demand: "paused_output",
				outputVersion: 4,
				streamGenerationId,
				restoreRequestSequenceNumber: 2,
			}),
		);
		setDocumentHidden(false);
		expect(parseControlMessages(control).at(-1)).toMatchObject({
			type: "declare_output_demand",
			demand: "continuous_output",
			knownOutputVersion: 4,
			knownStreamGenerationId: streamGenerationId,
		});
		expect(parseControlMessages(control).some((message) => message.type === "request_restore")).toBe(false);
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "output_demand_state",
				demand: "continuous_output",
				outputVersion: 4,
				streamGenerationId,
				restoreRequestSequenceNumber: 2,
			}),
		);
		dispatchSocketMessage(io, "后续输出");
		await vi.advanceTimersByTimeAsync(8);
		expect(parseControlMessages(control).filter((message) => message.type === "output_ack")).toEqual([
			{
				type: "output_ack",
				bytes: new TextEncoder().encode("后续输出").byteLength,
				streamGenerationId,
				restoreRequestSequenceNumber: 2,
			},
		]);
	});

	it("暂停期间的旧批次和迟到帧不会改用新恢复序号确认", async () => {
		vi.useFakeTimers();
		ensurePersistentTerminal({ ...appearance, taskId: "task-demand-ack", workspaceId: "workspace-1" });
		const control = findNewestTerminalSocket("control");
		const io = findNewestTerminalSocket("io");
		const streamGenerationId = "00000000-0000-4000-8000-000000000001";
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "restore",
				snapshot: "稳定画面",
				cols: 80,
				rows: 24,
				outputDemandProtocolVersion: 1,
				outputVersion: 4,
				streamGenerationId,
				restoreRequestSequenceNumber: 1,
			}),
		);
		await vi.advanceTimersByTimeAsync(20);
		dispatchSocketMessage(io, "暂停前输出");
		await vi.advanceTimersByTimeAsync(0);
		setDocumentHidden(true);
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "output_demand_state",
				demand: "paused_output",
				outputVersion: 4,
				streamGenerationId,
				restoreRequestSequenceNumber: 2,
			}),
		);
		dispatchSocketMessage(io, "暂停期间迟到帧");
		await vi.advanceTimersByTimeAsync(8);
		expect(parseControlMessages(control).filter((message) => message.type === "output_ack")).toEqual([]);
	});

	it("切换任务实验保留五秒连续接收，快速切回取消暂停", async () => {
		vi.useFakeTimers();
		window.history.replaceState(null, "", "?terminalOutputDemandExperiment=inactive_terminal");
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-demand", workspaceId: "workspace-1" });
		const container = createContainer();
		terminal.mount(container, appearance, { isVisible: true });
		const control = findNewestTerminalSocket("control");
		dispatchSocketMessage(
			control,
			JSON.stringify({
				type: "restore",
				snapshot: "保留画面",
				cols: 80,
				rows: 24,
				outputDemandProtocolVersion: 1,
				outputVersion: 0,
				streamGenerationId: "00000000-0000-4000-8000-000000000001",
			}),
		);
		await vi.advanceTimersByTimeAsync(20);
		terminal.unmount(container);
		await vi.advanceTimersByTimeAsync(4999);
		expect(parseControlMessages(control).some((message) => message.type === "declare_output_demand")).toBe(false);
		terminal.mount(container, appearance, { isVisible: true });
		await vi.advanceTimersByTimeAsync(2);
		expect(parseControlMessages(control).some((message) => message.type === "declare_output_demand")).toBe(false);
		terminal.unmount(container);
		await vi.advanceTimersByTimeAsync(5000);
		expect(parseControlMessages(control)).toContainEqual({ type: "declare_output_demand", demand: "paused_output" });
	});

	it("驾驶舱隐藏看板期间保留连接，跳过终端写入与测量，返回对齐一次", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		const container = createContainer();
		const writes = vi.fn();
		terminalWriteSideEffect.current = writes;
		terminal.mount(container, appearance, { isVisible: true });
		const io = findNewestTerminalSocket("io");
		const control = findNewestTerminalSocket("control");
		dispatchSocketMessage(control, JSON.stringify({ type: "restore", snapshot: "", cols: 80, rows: 30 }));
		vi.advanceTimersByTime(60);
		writes.mockClear();
		fitAddonProposeDimensionsMock.mockClear();
		setBoardTerminalsVisible(false);
		try {
			setDocumentHidden(true);
			setDocumentHidden(false);
			dispatchSocketMessage(io, "新消息");
			const observer = MockResizeObserver.instances.at(-1)!;
			observer.callback([], observer);
			vi.advanceTimersByTime(60);
			expect(writes).not.toHaveBeenCalled();
			expect(fitAddonProposeDimensionsMock).not.toHaveBeenCalled();
			expect(getTerminalGeometry("task-a")?.cols).toBeGreaterThan(0);
			fitAddonProposeDimensionsMock.mockReturnValue({ cols: 94, rows: 33 });
		} finally {
			setBoardTerminalsVisible(true);
		}
		expect(fitAddonProposeDimensionsMock).toHaveBeenCalledTimes(1);
		expect(getTerminalGeometry("task-a")).toEqual({ cols: 94, rows: 33 });
		expect(findNewestTerminalSocket("io")).toBe(io);
		expect(parseControlMessages(control).filter((m) => m.type === "request_restore")).toHaveLength(1);
	});

	it("suspends rendering while hidden and snaps to a fresh snapshot on return", async () => {
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();
		const writes: Array<string | Uint8Array> = [];
		terminalWriteSideEffect.current = (data) => writes.push(data);
		terminal.mount(container, appearance, { isVisible: true });

		const controlSocket = webSocketInstances.find((socket) => socket.url.includes("/api/terminal/control"));
		const ioSocket = webSocketInstances.find((socket) => socket.url.includes("/api/terminal/io"));
		if (!controlSocket || !ioSocket) {
			throw new Error("Expected both control and io sockets.");
		}

		// Finish the initial restore handshake so live output would normally render.
		dispatchSocketMessage(controlSocket, JSON.stringify({ type: "restore", snapshot: "", cols: 80, rows: 30 }));
		const writesAfterRestore = writes.length;

		// Tab goes to the background: output keeps arriving but must not pile up in xterm.
		setDocumentHidden(true);
		dispatchSocketMessage(ioSocket, "output-while-hidden");

		// Nothing was written to the terminal while hidden...
		expect(writes.length).toBe(writesAfterRestore);
		// ...but the bytes were acked so the server keeps the agent's PTY running.
		await vi.waitFor(() =>
			expect(parseControlMessages(controlSocket).some((message) => message.type === "output_ack")).toBe(true),
		);
		// No snapshot was requested yet — only on return.
		expect(parseControlMessages(controlSocket).some((message) => message.type === "request_restore")).toBe(false);

		// Returning to the tab requests one fresh snapshot instead of replaying the backlog.
		setDocumentHidden(false);
		const restoreRequests = parseControlMessages(controlSocket).filter(
			(message) => message.type === "request_restore",
		);
		expect(restoreRequests).toHaveLength(1);
	});

	it("后台返回后快照超时会成对重连，保持错误屏幕不可继续接收输出", async () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		const originalIoSocket = findNewestTerminalSocket("io");
		const originalControlSocket = findNewestTerminalSocket("control");
		const onConnectionReady = vi.fn();
		terminal.subscribe({ onConnectionReady });
		onConnectionReady.mockClear();
		setDocumentHidden(true);
		dispatchSocketMessage(originalIoSocket, "后台输出");
		setDocumentHidden(false);
		await vi.advanceTimersByTimeAsync(5_250);
		expect(findNewestTerminalSocket("io")).not.toBe(originalIoSocket);
		expect(findNewestTerminalSocket("control")).not.toBe(originalControlSocket);
		expect(onConnectionReady).not.toHaveBeenCalled();
		await completeTerminalRestoreHandshake();
		expect(onConnectionReady).toHaveBeenCalledTimes(1);
	});

	it("keeps the terminal at the bottom after restore when it was following output", async () => {
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();
		terminal.mount(container, appearance, { isVisible: true });
		terminalScrollToBottomMock.mockClear();
		terminalBuffer.baseY = 20;
		terminalBuffer.viewportY = 20;

		const controlSocket = webSocketInstances.find((socket) => socket.url.includes("/api/terminal/control"));
		controlSocket?.onmessage?.(
			new MessageEvent("message", {
				data: JSON.stringify({ type: "restore", snapshot: "restored", cols: 80, rows: 30 }),
			}),
		);
		await Promise.resolve();
		await Promise.resolve();

		await vi.waitFor(() => {
			expect(terminalScrollToBottomMock).toHaveBeenCalledTimes(1);
		});
	});

	// 「重新同步画面」：只把屏幕从服务端 mirror 重画一遍，绝不碰 PTY / agent 进程。
	// 它与 refresh()（重启 agent 会话）是两条彻底分开的路，这组用例守的就是这条边界。
	describe("重新同步画面（不重启 agent 会话）", () => {
		function findNewestControlSocket() {
			const socket = webSocketInstances.filter((entry) => entry.url.includes("/api/terminal/control")).at(-1);
			if (!socket) {
				throw new Error("control socket not found");
			}
			return socket;
		}

		function readClientId(socketUrl: string): string {
			return new URL(socketUrl, "http://127.0.0.1").searchParams.get("clientId") ?? "";
		}

		function dispatchRestoreToNewest(snapshot: string): void {
			dispatchSocketMessage(
				findNewestControlSocket(),
				JSON.stringify({ type: "restore", snapshot, cols: 80, rows: 30 }),
			);
		}

		function dispatchStateToNewest(summary: Record<string, unknown>): void {
			dispatchSocketMessage(findNewestControlSocket(), JSON.stringify({ type: "state", summary }));
		}

		function countRestoreCompletions(socket: { sentMessages: string[] }): number {
			return parseControlMessages(socket).filter((message) => message.type === "restore_complete").length;
		}

		function mountedTerminal(taskId: string) {
			const terminal = ensurePersistentTerminal({ ...appearance, taskId, workspaceId: "workspace-1" });
			terminal.mount(createContainer(), appearance, { isVisible: true });
			return terminal;
		}

		it.each([false, true])("光标从 zsh RPROMPT 返回左提示符后识别就绪，新开终端 %s", async (fresh) => {
			vi.useFakeTimers();
			nativeTerminalParserControl.enabled = true;
			const terminal = mountedTerminal("__home_terminal__");
			dispatchRestoreToNewest("启动中");
			await vi.advanceTimersByTimeAsync(30);
			const ready = terminal.waitForLikelyPrompt(3000, fresh);
			const io = findNewestTerminalSocket("io");
			dispatchSocketMessage(io, "\r\n\x1b[32mhost\x1b[>4;");
			dispatchSocketMessage(io, "2m ~/repo % \x1b[0m\x1b[40C12:34\x1b[45D\x1b[?2004h");
			await vi.advanceTimersByTimeAsync(3000);
			expect(await ready).toBe(true);
		});

		it("复用终端时排队中的旧提示符、移动光标和中断字节不能解除等待", async () => {
			vi.useFakeTimers();
			nativeTerminalParserControl.enabled = true;
			const terminal = mountedTerminal("__home_terminal__");
			dispatchRestoreToNewest("启动中");
			await vi.advanceTimersByTimeAsync(30);
			const io = findNewestTerminalSocket("io");
			dispatchSocketMessage(io, "\r\nold % ");
			const ready = terminal.waitForLikelyPrompt(3000, false);
			await vi.advanceTimersByTimeAsync(30);
			dispatchSocketMessage(io, "^C\x1b[2D\x03\x1b[>4;2m");
			await vi.advanceTimersByTimeAsync(3000);
			expect(await ready).toBe(false);
		});

		it("新终端可识别快照中的提示符，复用终端不能将旧提示符或单独的 ^C 当作就绪", async () => {
			vi.useFakeTimers();
			nativeTerminalParserControl.enabled = true;
			const terminal = mountedTerminal("__home_terminal__");
			expect(terminal.isReadyForInput()).toBe(false);
			dispatchRestoreToNewest("host ~/repo ❯ ");
			await vi.advanceTimersByTimeAsync(30);
			expect(terminal.isReadyForInput()).toBe(true);
			const firstPrompt = terminal.waitForLikelyPrompt(3000, true);
			await vi.advanceTimersByTimeAsync(3000);
			expect(await firstPrompt).toBe(true);
			const ignoredInterrupt = terminal.waitForLikelyPrompt(3000);
			dispatchSocketMessage(findNewestTerminalSocket("io"), "^C");
			await vi.advanceTimersByTimeAsync(3000);
			expect(await ignoredInterrupt).toBe(false);
			const returnedPrompt = terminal.waitForLikelyPrompt(3000);
			dispatchSocketMessage(findNewestTerminalSocket("io"), "\r\nuser@host $ ");
			await vi.advanceTimersByTimeAsync(3000);
			expect(await returnedPrompt).toBe(true);
		});

		it.each([
			{ label: "普通 shell", previousOutput: "\x1b[?1049h\x1b[?1000h过期全屏", snapshot: "当前 shell> " },
			{
				label: "未结束的 OSC",
				previousOutput: "\x1b[?1049h\x1b[?1000h过期全屏\x1b]0;未结束的标题",
				snapshot: "当前 shell> ",
			},
			{ label: "空快照", previousOutput: "\x1b[?1049h\x1b[?1000h过期全屏", snapshot: "" },
		])(
			"后台返回先排空 xterm 原生输入，旧全屏字节不能污染当前快照（$label）",
			async ({ previousOutput, snapshot }) => {
				vi.useFakeTimers();
				nativeTerminalParserControl.enabled = true;
				const terminal = mountedTerminal("task-native-pending-input");
				await completeTerminalRestoreHandshake();
				const nativeXtermParserTerminal = Reflect.get(terminal, "terminal") as HeadlessTerminal;
				const previousTerminalIoSocket = findNewestTerminalSocket("io");
				dispatchSocketMessage(previousTerminalIoSocket, previousOutput);
				// 只推进 Promise；真实 WriteBuffer 的解析定时器仍未运行。
				await Promise.resolve();
				await Promise.resolve();
				expect(nativeXtermParserTerminal.buffer.active.type).toBe("normal");
				setDocumentHidden(true);
				dispatchSocketMessage(previousTerminalIoSocket, "后台丢弃输出");
				setDocumentHidden(false);
				dispatchRestoreToNewest(snapshot);
				await vi.advanceTimersByTimeAsync(20);
				expect(countRestoreCompletions(findNewestControlSocket())).toBe(2);
				expect(nativeXtermParserTerminal.buffer.active.type).toBe("normal");
				expect(nativeXtermParserTerminal.modes.mouseTrackingMode).toBe("none");
				expect(nativeXtermParserTerminal.buffer.active.getLine(0)?.translateToString(true)).toBe(snapshot);
			},
		);

		it("control 快照已到达甚至已完成后，旧 IO 的迟到帧仍不能写入新画面", async () => {
			vi.useFakeTimers();
			const terminal = mountedTerminal("task-restore-late-io-boundary");
			await completeTerminalRestoreHandshake();
			const previousTerminalIoSocket = findNewestTerminalSocket("io");
			const terminalControlSocket = findNewestControlSocket();
			const terminalWriteChunks: Array<string | Uint8Array> = [];
			terminalWriteSideEffect.current = (data) => terminalWriteChunks.push(data);
			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			terminalWriteCallbackControl.suspended = true;
			dispatchRestoreToNewest("\x1b[?1049h\x1b[?1000h当前全屏");
			await vi.advanceTimersByTimeAsync(0);
			dispatchSocketMessage(previousTerminalIoSocket, "\x1b[?1049l\x1b[?1000l迟到旧 normal 输出");
			terminalWriteCallbackControl.suspended = false;
			for (const completeWrite of terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.splice(0)) {
				completeWrite();
			}
			await vi.advanceTimersByTimeAsync(20);
			await resync;
			dispatchSocketMessage(previousTerminalIoSocket, "恢复完成后仍在途的旧 IO");
			dispatchSocketMessage(findNewestTerminalSocket("io"), "当前快照之后的新输出");
			await vi.advanceTimersByTimeAsync(0);
			expect(terminalWriteChunks).not.toContain("\x1b[?1049l\x1b[?1000l迟到旧 normal 输出");
			expect(terminalWriteChunks).not.toContain("恢复完成后仍在途的旧 IO");
			expect(terminalWriteChunks.at(-1)).toBe("当前快照之后的新输出");
			expect(new URL(findNewestTerminalSocket("io").url).searchParams.get("clientId")).toBe(
				new URL(terminalControlSocket.url).searchParams.get("clientId"),
			);
			expect(countRestoreCompletions(terminalControlSocket)).toBe(2);
		});

		it("后台返回的替换 IO 未打开时不确认恢复，连接超时后成对重连", async () => {
			vi.useFakeTimers();
			const terminal = mountedTerminal("task-restore-replacement-io-open-timeout");
			await completeTerminalRestoreHandshake();
			const terminalControlSocket = findNewestControlSocket();
			const onConnectionReady = vi.fn();
			terminal.subscribe({ onConnectionReady });
			onConnectionReady.mockClear();
			setDocumentHidden(true);
			dispatchSocketMessage(findNewestTerminalSocket("io"), "后台输出");
			setDocumentHidden(false);
			dispatchRestoreToNewest("当前全屏");
			const replacementTerminalIoSocket = findNewestTerminalSocket("io");
			replacementTerminalIoSocket.readyState = 0;
			await vi.advanceTimersByTimeAsync(0);
			expect(countRestoreCompletions(terminalControlSocket)).toBe(1);
			expect(onConnectionReady).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(5_250);
			expect(findNewestTerminalSocket("io")).not.toBe(replacementTerminalIoSocket);
			expect(findNewestControlSocket()).not.toBe(terminalControlSocket);
			replacementTerminalIoSocket.readyState = MockWebSocket.OPEN;
			replacementTerminalIoSocket.onopen?.(new Event("open"));
			expect(countRestoreCompletions(terminalControlSocket)).toBe(1);
			expect(onConnectionReady).not.toHaveBeenCalled();
			await completeTerminalRestoreHandshake();
			expect(countRestoreCompletions(findNewestControlSocket())).toBe(1);
			expect(onConnectionReady).toHaveBeenCalledTimes(1);
		});

		it("只在控制通道上要一份快照，不打 refreshTaskTerminal", async () => {
			const terminal = mountedTerminal("task-resync-basic");
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true });
			const controlSocket = findNewestControlSocket();

			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			expect(
				parseControlMessages(controlSocket).filter((message) => message.type === "request_restore"),
			).toHaveLength(1);

			dispatchRestoreToNewest("restored screen");
			await resync;

			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it("写队列已经卡死时，快照依然能落屏（这正是「TUI 冻住」最常见的形态）", async () => {
			const terminal = mountedTerminal("task-resync-stalled-write-queue");
			// 制造一次永不回调的写：此后写队列永久悬停，applyRestore 会一直卡在它的第一句上。
			terminalWriteCallbackControl.suspended = true;
			dispatchRestoreToNewest("frozen screen");
			await Promise.resolve();
			terminalWriteCallbackControl.suspended = false;

			const controlSocket = findNewestControlSocket();
			expect(countRestoreCompletions(controlSocket)).toBe(0);

			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			dispatchRestoreToNewest("recovered screen");
			await resync;

			expect(countRestoreCompletions(controlSocket)).toBeGreaterThan(0);
		});

		it("旧写队列解冻后不补写陈旧字节，旧 IO 的 ACK 不能记到替换后的 IO 上", async () => {
			const terminal = mountedTerminal("task-resync-discarded-write-queue-generation");
			await completeTerminalRestoreHandshake();
			const ioSocket = webSocketInstances.filter((entry) => entry.url.includes("/api/terminal/io")).at(-1);
			if (!ioSocket) {
				throw new Error("terminal io socket not found");
			}
			const dataHandedToXtermWrite: string[] = [];
			terminalWriteSideEffect.current = (data) => {
				dataHandedToXtermWrite.push(typeof data === "string" ? data : new TextDecoder().decode(data));
			};
			const staleChunkAlreadyHandedToXterm = "stale-chunk-already-handed-to-xterm";
			const staleChunkStillQueuedBehindTheStalledWrite = "stale-chunk-still-queued-behind-the-stalled-write";

			// 写队列卡死：第一段实时输出的 write 回调被吞掉，第二段就一直排在它后面没机会跑。
			terminalWriteCallbackControl.suspended = true;
			dispatchSocketMessage(ioSocket, staleChunkAlreadyHandedToXterm);
			await Promise.resolve();
			await Promise.resolve();
			dispatchSocketMessage(ioSocket, staleChunkStillQueuedBehindTheStalledWrite);
			await Promise.resolve();
			await Promise.resolve();
			terminalWriteCallbackControl.suspended = false;
			expect(dataHandedToXtermWrite).toEqual([staleChunkAlreadyHandedToXterm]);

			const controlSocket = findNewestControlSocket();
			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			dispatchRestoreToNewest("recovered screen");
			await resync;

			// 卡住的那次写回调此刻才迟到回来：旧链解冻并排空，第二段陈旧输出的 link 于是跑了起来。
			for (const swallowedWriteCompletionCallback of terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.splice(
				0,
			)) {
				swallowedWriteCompletionCallback();
			}
			await new Promise((resolveTick) => setTimeout(resolveTick, 0));

			expect(dataHandedToXtermWrite).not.toContain(staleChunkStillQueuedBehindTheStalledWrite);
			// 恢复快照仍是屏幕上最后落下的东西，没有被陈旧字节追写覆盖。
			expect(dataHandedToXtermWrite.at(-1)).toBe("recovered screen");
			const acknowledgedOutputBytes = parseControlMessages(controlSocket)
				.filter((message) => message.type === "output_ack")
				.reduce((totalBytes, message) => totalBytes + (message.bytes ?? 0), 0);
			expect(acknowledgedOutputBytes).toBe(0);
			const currentIo = findNewestTerminalSocket("io");
			dispatchSocketMessage(currentIo, "新 IO 输出");
			await vi.waitFor(() =>
				expect(parseControlMessages(controlSocket).filter((message) => message.type === "output_ack")).toEqual([
					{ type: "output_ack", bytes: new TextEncoder().encode("新 IO 输出").byteLength },
				]),
			);
		});

		it.each([false, true])(
			"旧快照等待写队列后迟到，不得清屏、改尺寸、滚动或完成恢复（重连=%s）",
			async (reconnect) => {
				vi.useFakeTimers();
				const terminal = mountedTerminal("task-late-restore");
				await completeTerminalRestoreHandshake();
				const oldControlSocket = findNewestControlSocket();
				const writtenChunks: Array<string | Uint8Array> = [];
				terminalWriteSideEffect.current = (data) => writtenChunks.push(data);
				terminalWriteCallbackControl.suspended = true;
				dispatchSocketMessage(findNewestTerminalSocket("io"), "等待回调的实时输出");
				await vi.advanceTimersByTimeAsync(0);
				dispatchSocketMessage(
					oldControlSocket,
					JSON.stringify({
						type: "restore",
						snapshot: "过期快照",
						cols: 20,
						rows: 8,
					}),
				);
				await vi.advanceTimersByTimeAsync(0);
				terminalWriteCallbackControl.suspended = false;

				const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
				if (reconnect) await vi.advanceTimersByTimeAsync(1_600);
				dispatchRestoreToNewest("当前快照");
				await resync;
				const currentControlSocket = findNewestControlSocket();
				const previousCompletionCount = countRestoreCompletions(currentControlSocket);
				const previousOldCompletionCount = countRestoreCompletions(oldControlSocket);
				terminalResetMock.mockClear();
				terminalResizeMock.mockClear();
				terminalScrollToBottomMock.mockClear();
				writtenChunks.length = 0;
				for (const completeWrite of terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.splice(0)) {
					completeWrite();
				}
				await vi.advanceTimersByTimeAsync(0);

				expect(terminalResetMock).not.toHaveBeenCalled();
				expect(terminalResizeMock).not.toHaveBeenCalled();
				expect(terminalScrollToBottomMock).not.toHaveBeenCalled();
				expect(writtenChunks).toEqual([]);
				expect(countRestoreCompletions(currentControlSocket)).toBe(previousCompletionCount);
				expect(countRestoreCompletions(oldControlSocket)).toBe(previousOldCompletionCount);
				if (reconnect) {
					expect(
						parseControlMessages(currentControlSocket).filter((message) => message.type === "output_ack"),
					).toEqual([]);
				}
			},
		);

		it("旧写队列里的会话清屏回调迟到，也不能擦掉已经恢复的新画面", async () => {
			vi.useFakeTimers();
			const terminal = mountedTerminal("task-superseded-queued-reset");
			terminalWriteCallbackControl.suspended = true;
			dispatchSocketMessage(findNewestTerminalSocket("io"), "等待回调的实时输出");
			await vi.advanceTimersByTimeAsync(0);
			terminal.reset();
			terminalWriteCallbackControl.suspended = false;
			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			dispatchRestoreToNewest("当前快照");
			await resync;
			terminalResetMock.mockClear();
			for (const completeWrite of terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.splice(0)) {
				completeWrite();
			}
			await vi.advanceTimersByTimeAsync(0);
			expect(terminalResetMock).not.toHaveBeenCalled();
		});

		it("同一连接连续收到两份快照，只应用最新一份并完成一次握手", async () => {
			vi.useFakeTimers();
			const terminal = mountedTerminal("task-consecutive-snapshots");
			await completeTerminalRestoreHandshake();
			terminalResetMock.mockClear();
			findNewestTerminalSocket("control").sentMessages.length = 0;
			const onConnectionReady = vi.fn();
			terminal.subscribe({ onConnectionReady });
			onConnectionReady.mockClear();
			const writtenChunks: Array<string | Uint8Array> = [];
			terminalWriteSideEffect.current = (data) => writtenChunks.push(data);
			terminalWriteCallbackControl.suspended = true;
			dispatchSocketMessage(findNewestTerminalSocket("io"), "等待回调的实时输出");
			await vi.advanceTimersByTimeAsync(0);
			dispatchRestoreToNewest("过期快照");
			dispatchRestoreToNewest("当前快照");
			terminalWriteCallbackControl.suspended = false;
			for (const completeWrite of terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.splice(0)) {
				completeWrite();
			}
			await vi.advanceTimersByTimeAsync(0);
			expect(writtenChunks).toEqual(["等待回调的实时输出", "当前快照"]);
			expect(terminalResetMock).toHaveBeenCalledTimes(1);
			expect(countRestoreCompletions(findNewestControlSocket())).toBe(1);
			expect(onConnectionReady).toHaveBeenCalledTimes(1);
		});

		it("新恢复完成后，旧快照剩余分片与迟到回调都不再写屏或发送完成回执", async () => {
			vi.useFakeTimers();
			const terminal = mountedTerminal("task-superseded-snapshot-slices");
			const writtenChunks: Array<string | Uint8Array> = [];
			terminalWriteSideEffect.current = (data) => writtenChunks.push(data);
			terminalWriteCallbackControl.suspended = true;
			dispatchRestoreToNewest("过期快照分片".repeat(30_000));
			await vi.advanceTimersByTimeAsync(0);
			expect(writtenChunks).toHaveLength(1);
			terminalWriteCallbackControl.suspended = false;
			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			dispatchRestoreToNewest("当前快照");
			await resync;
			const controlSocket = findNewestControlSocket();
			expect(countRestoreCompletions(controlSocket)).toBe(1);
			writtenChunks.length = 0;
			terminalScrollToBottomMock.mockClear();
			for (const completeWrite of terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.splice(0)) {
				completeWrite();
			}
			await vi.advanceTimersByTimeAsync(0);
			expect(writtenChunks).toEqual([]);
			expect(terminalScrollToBottomMock).not.toHaveBeenCalled();
			expect(countRestoreCompletions(controlSocket)).toBe(1);
		});

		it("等不到快照就换一个 clientId 重连两条 socket（服务端那条 viewer 已僵死，原地重试没用）", async () => {
			vi.useFakeTimers();
			const terminal = mountedTerminal("task-resync-escalation");
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true });
			const controlSocketBeforeResync = findNewestControlSocket();
			const clientIdBeforeResync = readClientId(controlSocketBeforeResync.url);
			const socketCountBeforeResync = webSocketInstances.length;

			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			// 服务端一声不吭：截止时间一到就升级。
			await vi.advanceTimersByTimeAsync(1_600);

			expect(controlSocketBeforeResync.readyState).toBe(3);
			expect(webSocketInstances.length).toBeGreaterThan(socketCountBeforeResync);
			expect(readClientId(findNewestControlSocket().url)).not.toBe(clientIdBeforeResync);

			dispatchRestoreToNewest("recovered after reconnect");
			await resync;
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		// 回归护栏（本次改动的核心不变式）：陈旧会话自动续跑在**每一次** restore 应用上评估，
		// 而升级重连必然要重走一遍 restore。判据全中时它会打出一次 refreshTaskTerminal——用户点的是
		// 「只解冻画面」，结果把还活着的 agent 杀了。抑制闩存在的全部理由就是这一条。
		it("升级重连后拿到空快照，也绝不能顺势变成一次重启", async () => {
			vi.useFakeTimers();
			const terminal = mountedTerminal("task-resync-auto-resume-guard");
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			// 自动续跑的判据逐条命中：PTY 型 agent、pid 为空、非用户回合，且这个 taskId 没进过冷却表。
			dispatchStateToNewest({
				taskId: "task-resync-auto-resume-guard",
				agentId: "claude",
				pid: null,
				state: "idle",
				liveness: "none",
			});

			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			await vi.advanceTimersByTimeAsync(1_600);
			dispatchRestoreToNewest("");
			await resync;

			expect(refreshSpy).not.toHaveBeenCalled();

			// 闩只压这一程：流程终结后，真正意义上的「空快照 = 服务端 mirror 已随运行时丢失」仍然照常续跑
			// （要先等完可见停留门槛）。
			dispatchRestoreToNewest("");
			await vi.advanceTimersByTimeAsync(STALE_AGENT_TERMINAL_SESSION_AUTOMATIC_RESUME_VISIBLE_DWELL_MS + 10);
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});

		// 回归护栏（与上一条同一条不变式，堵的是另一条到达它的路）：等待必须认「本次 resync 请求到的那一份
		// 快照」，而不是「随便哪一次 restore 落了屏」。resync 发起时若已有一份更早的快照在途（写队列慢、
		// 还没落屏），它在等待窗口里落屏会把只数次数的等待顺手满足——resync 提前收尾、finally 清掉抑制闩，
		// 本次真正请求到的空快照随后才落地且不再被抑制，于是打出一次杀 agent 的 refreshTaskTerminal。
		it("第一段等待不认 resync 之前就在途、只是此刻才落屏的旧快照", async () => {
			const terminal = mountedTerminal("task-resync-late-preexisting-snapshot");
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			// 自动续跑的判据逐条命中，闩一旦被提前清掉就会立刻兑现成一次重启。
			dispatchStateToNewest({
				taskId: "task-resync-late-preexisting-snapshot",
				agentId: "claude",
				pid: null,
				state: "idle",
				liveness: "none",
			});

			// resync 之前就有一份非空快照在途，写回调迟迟不来（渲染只是慢，不是死透）。
			terminalWriteCallbackControl.suspended = true;
			dispatchRestoreToNewest("screen frozen before resync");
			await Promise.resolve();
			await Promise.resolve();
			terminalWriteCallbackControl.suspended = false;

			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			// 那份迟到的写回调此刻才回来：**旧**快照落屏，恢复快照的落屏水位随之前进。
			for (const swallowedWriteCompletionCallback of terminalWriteCallbackControl.swallowedWriteCompletionCallbacks.splice(
				0,
			)) {
				swallowedWriteCompletionCallback();
			}
			await new Promise((resolveTick) => setTimeout(resolveTick, 0));
			// 本次 resync 真正请求到的那份快照（服务端 mirror 已随运行时重启丢空）现在才到。
			dispatchRestoreToNewest("");
			await resync;
			await new Promise((resolveTick) => setTimeout(resolveTick, 0));

			expect(refreshSpy).not.toHaveBeenCalled();
		});

		// 回归护栏：升级重连先把 this.controlSocket 置空再 close()，而 close() 只是发起关闭握手——旧 control
		// socket 上此前已入队的 message 事件仍会派发，而「服务端 restore 迟到」正是走到升级这一步的条件本身。
		// 那一帧迟到的 restore 若没被 onmessage 顶部的守卫挡下，就会拆掉刚为新连接武装好的恢复门控、把
		// restoreCompleted 永久压回 false，并真的跑一遍 applyRestore（reset + 写陈旧快照）盖掉刚重画好的屏幕；
		// 同一条路上的 state 帧也会照样流进 notifySummary。
		it("升级重连后，旧 control socket 上迟到的帧一律不再作数", async () => {
			vi.useFakeTimers();
			const terminal = mountedTerminal("task-resync-late-frame-on-stalled-control-socket");
			const dataHandedToXtermWrite: string[] = [];
			terminalWriteSideEffect.current = (data) => {
				dataHandedToXtermWrite.push(typeof data === "string" ? data : new TextDecoder().decode(data));
			};
			const stalledControlSocket = findNewestControlSocket();

			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			// 服务端一声不吭：截止时间一到就换 clientId 重连两条 socket。
			await vi.advanceTimersByTimeAsync(1_600);
			expect(findNewestControlSocket()).not.toBe(stalledControlSocket);

			const screenRedrawnAfterEscalatedReconnect = "screen redrawn after escalated reconnect";
			dispatchRestoreToNewest(screenRedrawnAfterEscalatedReconnect);
			await resync;

			// 旧连接上那两帧此刻才派发：服务端只是慢，不是没发。
			const onSummarySpy = vi.fn();
			const unsubscribe = terminal.subscribe({ onSummary: onSummarySpy });
			const staleScreenFromStalledControlSocket = "stale screen from the stalled control socket";
			dispatchSocketMessage(
				stalledControlSocket,
				JSON.stringify({ type: "restore", snapshot: staleScreenFromStalledControlSocket, cols: 80, rows: 30 }),
			);
			dispatchSocketMessage(
				stalledControlSocket,
				JSON.stringify({
					type: "state",
					summary: { taskId: "task-resync-late-frame-on-stalled-control-socket", state: "idle" },
				}),
			);
			await vi.advanceTimersByTimeAsync(10);
			unsubscribe();

			expect(dataHandedToXtermWrite).not.toContain(staleScreenFromStalledControlSocket);
			expect(dataHandedToXtermWrite.at(-1)).toBe(screenRedrawnAfterEscalatedReconnect);
			expect(onSummarySpy).not.toHaveBeenCalled();
		});
	});

	describe("auto-resume when the user opens or returns to a task whose agent session is gone", () => {
		beforeEach(() => {
			// 同时控制冷却与诊断时钟；rAF 保持外层装好的同步实现，否则挂载后的评估永远不跑。
			vi.useFakeTimers({
				toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
			});
		});

		function findControlSocket() {
			const socket = webSocketInstances.filter((entry) => entry.url.includes("/api/terminal/control")).at(-1);
			if (!socket) {
				throw new Error("control socket not found");
			}
			return socket;
		}

		function findIoSocket() {
			const socket = webSocketInstances.filter((entry) => entry.url.includes("/api/terminal/io")).at(-1);
			if (!socket) {
				throw new Error("terminal io socket not found");
			}
			return socket;
		}

		function dispatchState(summary: Record<string, unknown>): void {
			dispatchSocketMessage(findControlSocket(), JSON.stringify({ type: "state", summary }));
		}

		function dispatchRestore(snapshot: string): void {
			dispatchSocketMessage(findControlSocket(), JSON.stringify({ type: "restore", snapshot, cols: 80, rows: 30 }));
		}

		function mountedTerminal(container: HTMLDivElement = createContainer()) {
			const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
			terminal.mount(container, appearance, { isVisible: true });
			return terminal;
		}

		// 评估发生在 applyRestore().then() 回调里：restore_complete 控制消息在评估之前的同一同步块内发出。
		// 故等到 restore_complete 出现即代表本次评估已跑完，可确定性断言——取代「2 个 microtask」浅时序。
		async function waitForRestoreCompleted(expectedCount = 1): Promise<void> {
			await vi.waitFor(() => {
				const completions = parseControlMessages(findControlSocket()).filter(
					(message) => message.type === "restore_complete",
				);
				expect(completions.length).toBeGreaterThanOrEqual(expectedCount);
			});
		}

		async function waitThroughVisibleDwell(): Promise<void> {
			await vi.advanceTimersByTimeAsync(STALE_AGENT_TERMINAL_SESSION_AUTOMATIC_RESUME_VISIBLE_DWELL_MS);
		}

		function buildReclaimedSummary(runtimeSessionIncarnationId: string): Record<string, unknown> {
			return {
				taskId: "task-a",
				agentId: "claude",
				pid: null,
				state: "awaiting_review",
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "error",
				reviewReason: "error",
				exitCode: 129,
				runtimeSessionIncarnationId,
				agentSessionRuntimeReclamationOutcome: {
					runtimeSessionIncarnationId,
					sessionTransport: "pty_terminal",
					reclamationTrigger: "response_generation_grace_period_expired",
					attemptedAt: 1,
					completedAt: 2,
					rootProcessExitConfirmed: true,
					descendantProcessesExitConfirmed: true,
					survivingDescendantPids: [],
					usedForcefulEscalation: true,
					releasedResources: ["pty", "terminal_state_mirror"],
					failureReason: null,
					nextRetryAt: null,
				},
			};
		}

		// 在用户眼前自然退出（/exit、崩溃）：活体已结束，但没有 Kanban 回收记录。
		function buildExitedInFrontOfUserWithoutKanbanReclamationSummary(
			runtimeSessionIncarnationId: string,
		): Record<string, unknown> {
			return {
				taskId: "task-a",
				agentId: "claude",
				pid: null,
				state: "awaiting_review",
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "error",
				reviewReason: "exit",
				exitCode: 0,
				runtimeSessionIncarnationId,
			};
		}

		function buildLiveSummary(runtimeSessionIncarnationId: string): Record<string, unknown> {
			return {
				taskId: "task-a",
				agentId: "claude",
				pid: 4321,
				state: "awaiting_review",
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
				reviewReason: "hook",
				runtimeSessionIncarnationId,
			};
		}

		const runtimeRestartedStaleAgentSessionState = {
			taskId: "task-a",
			agentId: "claude",
			pid: null,
			state: "idle",
			liveness: "none",
		};

		it.each([false, true])(
			"隐藏预热（复用停放=%s）不续跑、不输入、不 resize，可见挂载并停留后才续跑",
			async (reuseParked) => {
				if (reuseParked) ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
				const terminal = ensurePersistentTerminal({
					...appearance,
					taskId: "task-a",
					workspaceId: "workspace-1",
					deferAutomaticSessionResumeUntilVisibleMount: true,
				});
				const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
				dispatchState(runtimeRestartedStaleAgentSessionState);
				dispatchRestore("");
				await waitForRestoreCompleted();
				await waitThroughVisibleDwell();
				expect(refreshSpy).not.toHaveBeenCalled();
				expect(terminal.input("隐藏输入")).toBe(false);
				expect(terminal.paste("隐藏粘贴")).toBe(false);
				expect(parseControlMessages(findControlSocket()).some((message) => message.type === "resize")).toBe(false);
				const container = createContainer();
				terminal.mount(container, appearance, { isVisible: false });
				await waitThroughVisibleDwell();
				expect(refreshSpy).not.toHaveBeenCalled();
				terminal.mount(container, appearance, { isVisible: true });
				expect(refreshSpy).not.toHaveBeenCalled();
				// 挂载只表示正在接回会话；无进程时不能谎报输入已送达。
				expect(terminal.input("可见输入")).toBe(false);
				await waitThroughVisibleDwell();
				expect(refreshSpy).toHaveBeenCalledTimes(1);
				terminal.mount(container, appearance, { isVisible: true });
				await waitThroughVisibleDwell();
				expect(refreshSpy).toHaveBeenCalledTimes(1);
			},
		);

		it.each([false, true])("预热期间的画面重同步不能变成续跑（恢复前挂载=%s）", async (mountBeforeRestore) => {
			const terminal = ensurePersistentTerminal({
				...appearance,
				taskId: "task-a",
				workspaceId: "workspace-1",
				deferAutomaticSessionResumeUntilVisibleMount: true,
			});
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(runtimeRestartedStaleAgentSessionState);
			dispatchRestore("");
			await waitForRestoreCompleted();
			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			const container = createContainer();
			if (mountBeforeRestore) {
				terminal.mount(container, appearance, { isVisible: true });
			}
			dispatchRestore("");
			await resync;
			terminal.mount(container, appearance, { isVisible: true });
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it("runtime 重启丢了 mirror（空快照）→ 停留后续跑一次，再次空 restore 不重复触发", async () => {
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			let visibleDwellStartedAtMs = performance.now();
			terminal.subscribe({
				onAutomaticStaleSessionResumePhaseChange: (phase) => {
					if (phase === "waiting_for_visible_dwell") visibleDwellStartedAtMs = performance.now();
				},
			});
			dispatchState(runtimeRestartedStaleAgentSessionState);
			dispatchRestore("");
			await waitForRestoreCompleted();
			await vi.advanceTimersByTimeAsync(199 - (performance.now() - visibleDwellStartedAtMs));
			expect(refreshSpy).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(refreshSpy).toHaveBeenCalledTimes(1);
			expect(refreshSpy).toHaveBeenCalledWith(
				"stale_session_client_auto_resume",
				undefined,
				undefined,
				undefined,
				200,
			);

			dispatchRestore("");
			await waitForRestoreCompleted(2);
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});

		it("同一 runtime 内被空闲回收、mirror 还在（快照非空）→ 打开即续跑", async () => {
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(buildReclaimedSummary("incarnation-1"));
			dispatchRestore("old agent output");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});

		it("终端停在泊车区期间会话被回收，重新挂回来（没有新 restore）也会续跑", async () => {
			const container = createContainer();
			const terminal = mountedTerminal(container);
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(buildLiveSummary("incarnation-1"));
			dispatchRestore("live agent screen");
			await waitForRestoreCompleted();
			terminal.unmount(container);
			dispatchState(buildReclaimedSummary("incarnation-1"));
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();

			terminal.mount(container, appearance, { isVisible: true });
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});

		it("只是 summary 变成「已回收」（用户没回来）不续跑；焦点点进终端才算回来", async () => {
			const container = createContainer();
			const terminal = mountedTerminal(container);
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(buildLiveSummary("incarnation-1"));
			dispatchRestore("live agent screen");
			await waitForRestoreCompleted();
			dispatchState(buildReclaimedSummary("incarnation-1"));
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();

			container.firstElementChild?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});

		it("标签页在后台时不续跑，切回可见才续跑", async () => {
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			setDocumentHidden(true);
			dispatchState(runtimeRestartedStaleAgentSessionState);
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();

			setDocumentHidden(false);
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});

		it("停留期间离开（快速翻卡 unmount）→ 这一次作废，不续跑", async () => {
			const container = createContainer();
			const terminal = mountedTerminal(container);
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(runtimeRestartedStaleAgentSessionState);
			dispatchRestore("");
			await waitForRestoreCompleted();
			await vi.advanceTimersByTimeAsync(STALE_AGENT_TERMINAL_SESSION_AUTOMATIC_RESUME_VISIBLE_DWELL_MS / 2);
			terminal.unmount(container);
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it("同一死活体只试一次；续跑出来的新活体之后又被回收，回来时可以再续（冷却过后）", async () => {
			const container = createContainer();
			const terminal = mountedTerminal(container);
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(buildReclaimedSummary("incarnation-1"));
			dispatchRestore("old agent output");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);

			// 同一死活体：再挂一次也不重试。
			terminal.mount(container, appearance, { isVisible: true });
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);

			// 续跑成功换了活体，之后又被回收；越过 60s 跨实例冷却后回到任务，应当再续一次。
			dispatchState(buildLiveSummary("incarnation-2"));
			dispatchState(buildReclaimedSummary("incarnation-2"));
			await vi.advanceTimersByTimeAsync(61_000);
			terminal.mount(container, appearance, { isVisible: true });
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(2);
		});

		// 回归护栏：「空快照 ⇒ 服务端 mirror 已丢」这条证据必须反映 mirror 的**当前**状态。续跑之后服务端往新
		// mirror 里写了 banner（随后还有 agent 输出），那份空快照就不再成立；否则新活体之后在用户眼前自然退出，
		// 过了冷却再回来仍会被当成「mirror 已丢」再拉起一次，绕过「自然退出保持手动」。
		it("空快照续跑后有了新输出，新活体在用户眼前自然退出 → 冷却过后回来也不再凭那份旧空快照续跑", async () => {
			const container = createContainer();
			const terminal = mountedTerminal(container);
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(runtimeRestartedStaleAgentSessionState);
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);

			// 续跑成功：服务端把 banner 写进新 mirror 并经 io 通道推过来（refresh 不会再要一份快照）。
			const terminalContentPresenceChanges: boolean[] = [];
			terminal.subscribe({
				onTerminalContentPresenceChange: (hasRenderedAnyTerminalContent) =>
					terminalContentPresenceChanges.push(hasRenderedAnyTerminalContent),
			});
			dispatchSocketMessage(findIoSocket(), "\r\n[kanban] Refreshing terminal session...\r\n");
			await vi.waitFor(() => {
				expect(terminalContentPresenceChanges.at(-1)).toBe(true);
			});
			dispatchState(buildLiveSummary("incarnation-2"));
			dispatchState(buildExitedInFrontOfUserWithoutKanbanReclamationSummary("incarnation-2"));

			await vi.advanceTimersByTimeAsync(61_000);
			terminal.mount(container, appearance, { isVisible: true });
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});

		// 回归护栏：「重新同步画面」的抑制只管它自己引发的那几份 restore——它拿到的快照不作为「mirror 已丢」的
		// 证据，但不能把整条评估永久封住。活会话 resync 完成后被空闲回收，终端泊车再挂回（socket 没断、不会有
		// 新 restore）时，回收分支照样要续跑：面板横幅承诺的正是「打开任务就接回来」。
		it("画面重同步完成后会话被空闲回收，泊车再挂回（没有新 restore）仍会续跑", async () => {
			const container = createContainer();
			const terminal = mountedTerminal(container);
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(buildLiveSummary("incarnation-1"));
			dispatchRestore("live agent screen");
			await waitForRestoreCompleted();
			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			dispatchRestore("live agent screen redrawn by resync");
			await resync;

			terminal.unmount(container);
			dispatchState(buildReclaimedSummary("incarnation-1"));
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();

			terminal.mount(container, appearance, { isVisible: true });
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});

		// 与上一条互为对照：不再封锁评估之后，resync 拿到的空快照也不能被当成「mirror 已丢」——控制通道僵死期间
		// 的 summary 可能是陈旧值（pid 已空），这时把它当证据就是把「只解冻画面」变成一次杀 agent 的重启。
		it("画面重同步拿到的空快照不算「mirror 已丢」的证据：resync 结束后焦点点进终端也不续跑", async () => {
			const container = createContainer();
			const terminal = mountedTerminal(container);
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(buildLiveSummary("incarnation-1"));
			dispatchRestore("live agent screen");
			await waitForRestoreCompleted();
			dispatchState(runtimeRestartedStaleAgentSessionState);
			const resync = terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
			dispatchRestore("");
			await resync;

			container.firstElementChild?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it("把进行阶段报给订阅者：等停留 → 请求在途 → 结束", async () => {
			const terminal = mountedTerminal();
			let resolveRefresh: (value: { ok: boolean; mode: "resume" }) => void = () => {};
			vi.spyOn(terminal, "refresh").mockImplementation(
				async () =>
					await new Promise<{ ok: boolean; mode: "resume" }>((resolve) => {
						resolveRefresh = resolve;
					}),
			);
			const phases: Array<StaleAgentTerminalSessionAutomaticResumePhase | null> = [];
			terminal.subscribe({ onAutomaticStaleSessionResumePhaseChange: (phase) => phases.push(phase) });
			dispatchState(runtimeRestartedStaleAgentSessionState);
			dispatchRestore("");
			await waitForRestoreCompleted();
			expect(phases).toEqual([null, "waiting_for_visible_dwell"]);
			await waitThroughVisibleDwell();
			expect(phases).toEqual([null, "waiting_for_visible_dwell", "resume_request_in_flight"]);
			resolveRefresh({ ok: true, mode: "resume" });
			await vi.waitFor(() => {
				expect(phases.at(-1)).toBeNull();
			});
		});

		it("does not auto-refresh again from a freshly created terminal instance for the same task", async () => {
			// 按活体闩是 per-实例的，而实例 churn 恰恰是常态：切一张卡（disposePersistentTerminal）、
			// 被 MAX_PARKED_TERMINALS 的 LRU 驱逐后重挂、关掉面板再打开，每次都是一份新实例。
			// 没有跨实例冷却的话，「服务端起不来」这种持续故障会被前端反复叫醒，一次故障变成一串创建请求。
			const firstTerminal = mountedTerminal();
			const firstRefreshSpy = vi.spyOn(firstTerminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(runtimeRestartedStaleAgentSessionState);
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(firstRefreshSpy).toHaveBeenCalledTimes(1);

			disposePersistentTerminal("workspace-1", "task-a");
			const secondTerminal = mountedTerminal();
			expect(secondTerminal).not.toBe(firstTerminal);
			const secondRefreshSpy = vi.spyOn(secondTerminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState(runtimeRestartedStaleAgentSessionState);
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(secondRefreshSpy).not.toHaveBeenCalled();
		});

		it("does not auto-refresh a session the server has already found to have never established its conversation", async () => {
			// 8ef28 / aa23d：续跑注定被服务端预检拒绝，自动重试只会反复撞同一道拒绝；出路在终端面板上由人选。
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState({
				...runtimeRestartedStaleAgentSessionState,
				agentId: "cursor",
				agentNativeConversationPersistenceObservation: {
					persistenceStatus: "conversation_never_established_in_agent_native_store",
					nativeSessionId: null,
					workingDirectoryPath: "/tmp/worktree",
					suspectedBlockingCause: null,
					observedAt: 1,
				},
			});
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it("快照非空、进程在用户眼前自然退出（没有回收记录）→ 不自动续跑", async () => {
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true });
			dispatchState({
				taskId: "task-a",
				agentId: "claude",
				pid: null,
				state: "awaiting_review",
				liveness: "exited",
			});
			dispatchRestore("restored screen");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it("空快照的 review 会话也续跑：续跑不带 prompt、落在用户回合，不可能抢跑", async () => {
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true, mode: "resume" });
			dispatchState({ taskId: "task-a", agentId: "claude", pid: null, state: "awaiting_review" });
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});

		it("启动即失败（liveness=failed）→ 不自动续跑，交给人", async () => {
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true });
			dispatchState({
				taskId: "task-a",
				agentId: "claude",
				pid: null,
				state: "failed",
				turnOwner: "user",
				liveness: "failed",
				userTurnKind: "error",
			});
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		// 这条负例在「hydrate 多源回填 agentId」之后依然成立，且是刻意保留的：自动续跑是**静默**动作，
		// agentId 完全问不出来时不该靠猜去拉起一个 agent。三个源全灭时用户仍有出路——面板会渲染可解释空态 +
		// 「重启终端会话」按钮（那是显式动作，服务端可以安全地退回项目默认档）。
		it("does not auto-refresh when agentId is null (fresh/never-started or shell session)", async () => {
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true });
			dispatchState({ ...runtimeRestartedStaleAgentSessionState, agentId: null });
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it("does not auto-refresh the in-process Cline SDK agent", async () => {
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true });
			dispatchState({ ...runtimeRestartedStaleAgentSessionState, agentId: "cline" });
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();
		});

		it("does not auto-refresh when a live PTY is present (pid non-null)", async () => {
			const terminal = mountedTerminal();
			const refreshSpy = vi.spyOn(terminal, "refresh").mockResolvedValue({ ok: true });
			dispatchState({ taskId: "task-a", agentId: "claude", pid: 4321, state: "running", liveness: "live" });
			dispatchRestore("");
			await waitForRestoreCompleted();
			await waitThroughVisibleDwell();
			expect(refreshSpy).not.toHaveBeenCalled();
		});
	});

	it("keeps the terminal at the bottom after remount when it was following output", () => {
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const firstContainer = createContainer();
		const secondContainer = createContainer();
		terminal.mount(firstContainer, appearance, { isVisible: true });
		terminalScrollToBottomMock.mockClear();
		terminalBuffer.baseY = 20;
		terminalBuffer.viewportY = 20;

		terminal.unmount(firstContainer);
		terminal.mount(secondContainer, appearance, { isVisible: true });

		expect(terminalScrollToBottomMock).toHaveBeenCalledTimes(1);
	});

	it("does not force the terminal to the bottom after restore when the user scrolled up", async () => {
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();
		terminal.mount(container, appearance, { isVisible: true });
		terminalScrollToBottomMock.mockClear();
		terminalBuffer.baseY = 20;
		terminalBuffer.viewportY = 10;

		const controlSocket = webSocketInstances.find((socket) => socket.url.includes("/api/terminal/control"));
		controlSocket?.onmessage?.(
			new MessageEvent("message", {
				data: JSON.stringify({ type: "restore", snapshot: "restored", cols: 80, rows: 30 }),
			}),
		);
		await Promise.resolve();
		await Promise.resolve();

		expect(terminalScrollToBottomMock).not.toHaveBeenCalled();
	});

	it("keeps the terminal at the bottom after live output when it was following output", async () => {
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();
		terminal.mount(container, appearance, { isVisible: true });
		await completeTerminalRestoreHandshake();
		terminalScrollToBottomMock.mockClear();
		terminalBuffer.baseY = 20;
		terminalBuffer.viewportY = 20;
		terminalWriteSideEffect.current = () => {
			terminalBuffer.viewportY = 0;
		};

		const ioSocket = webSocketInstances.find((socket) => socket.url.includes("/api/terminal/io"));
		if (!ioSocket) {
			throw new Error("Expected terminal IO socket.");
		}
		dispatchSocketMessage(ioSocket, "hook output");
		await Promise.resolve();
		await Promise.resolve();

		expect(terminalScrollToBottomMock).toHaveBeenCalledTimes(1);
	});

	it("does not force the terminal to the bottom after live output when the user scrolled up", async () => {
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const container = createContainer();
		terminal.mount(container, appearance, { isVisible: true });
		terminalScrollToBottomMock.mockClear();
		terminalBuffer.baseY = 20;
		terminalBuffer.viewportY = 10;
		terminalWriteSideEffect.current = () => {
			terminalBuffer.viewportY = 0;
		};

		const ioSocket = webSocketInstances.find((socket) => socket.url.includes("/api/terminal/io"));
		if (!ioSocket) {
			throw new Error("Expected terminal IO socket.");
		}
		dispatchSocketMessage(ioSocket, "hook output");
		await Promise.resolve();
		await Promise.resolve();

		expect(terminalScrollToBottomMock).not.toHaveBeenCalled();
	});

	it("does not force the terminal to the bottom after remount when the user scrolled up", () => {
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});
		const firstContainer = createContainer();
		const secondContainer = createContainer();
		terminal.mount(firstContainer, appearance, { isVisible: true });
		terminalScrollToBottomMock.mockClear();
		terminalBuffer.baseY = 20;
		terminalBuffer.viewportY = 10;

		terminal.unmount(firstContainer);
		terminal.mount(secondContainer, appearance, { isVisible: true });

		expect(terminalScrollToBottomMock).not.toHaveBeenCalled();
	});

	it("连续输出在同一帧只尾随滚动一次，聚合确认仍结清全部字节", async () => {
		ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		terminalScrollToBottomMock.mockClear();
		const scheduledAnimationFrameCallbacks: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			scheduledAnimationFrameCallbacks.push(callback);
			return scheduledAnimationFrameCallbacks.length;
		});
		const ioSocket = findNewestTerminalSocket("io");
		const controlSocket = findNewestTerminalSocket("control");
		for (const output of ["第一段", "第二段", "第三段"]) dispatchSocketMessage(ioSocket, output);
		await vi.waitFor(() =>
			expect(parseControlMessages(controlSocket).filter((message) => message.type === "output_ack")).toEqual([
				{ type: "output_ack", bytes: 27 },
			]),
		);

		expect(scheduledAnimationFrameCallbacks).toHaveLength(1);
		expect(terminalScrollToBottomMock).not.toHaveBeenCalled();
		scheduledAnimationFrameCallbacks.shift()?.(0);
		expect(terminalScrollToBottomMock).toHaveBeenCalledTimes(1);

		dispatchSocketMessage(ioSocket, "下一帧");
		await vi.waitFor(() =>
			expect(parseControlMessages(controlSocket).filter((message) => message.type === "output_ack")).toHaveLength(2),
		);
		expect(scheduledAnimationFrameCallbacks).toHaveLength(1);
		scheduledAnimationFrameCallbacks.shift()?.(0);
		expect(terminalScrollToBottomMock).toHaveBeenCalledTimes(2);
	});

	it.each([false, true])("恢复代次变化后只执行新快照请求的尾随滚动（阅读历史=%s）", async (readingHistory) => {
		ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		terminalScrollToBottomMock.mockClear();
		const scheduledAnimationFrameCallbacks: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			scheduledAnimationFrameCallbacks.push(callback);
			return scheduledAnimationFrameCallbacks.length;
		});
		const controlSocket = findNewestTerminalSocket("control");
		dispatchSocketMessage(findNewestTerminalSocket("io"), "旧代次输出");
		await vi.waitFor(() => expect(scheduledAnimationFrameCallbacks).toHaveLength(1));
		if (readingHistory) {
			terminalBuffer.baseY = 20;
			terminalBuffer.viewportY = 10;
		}
		dispatchSocketMessage(controlSocket, JSON.stringify({ type: "restore", snapshot: "新快照", cols: 80, rows: 24 }));
		await vi.waitFor(() =>
			expect(
				parseControlMessages(controlSocket).filter((message) => message.type === "restore_complete"),
			).toHaveLength(2),
		);

		expect(scheduledAnimationFrameCallbacks).toHaveLength(1);
		scheduledAnimationFrameCallbacks.shift()?.(0);
		expect(terminalScrollToBottomMock).toHaveBeenCalledTimes(readingHistory ? 0 : 1);
	});

	it("销毁终端后不执行已经排队的尾随滚动", async () => {
		const terminal = ensurePersistentTerminal({ ...appearance, taskId: "task-a", workspaceId: "workspace-1" });
		await completeTerminalRestoreHandshake();
		terminalScrollToBottomMock.mockClear();
		const scheduledAnimationFrameCallbacks: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			scheduledAnimationFrameCallbacks.push(callback);
			return scheduledAnimationFrameCallbacks.length;
		});
		dispatchSocketMessage(findNewestTerminalSocket("io"), "即将销毁的输出");
		await vi.waitFor(() => expect(scheduledAnimationFrameCallbacks).toHaveLength(1));
		terminal.dispose();
		scheduledAnimationFrameCallbacks.shift()?.(0);
		expect(terminalScrollToBottomMock).not.toHaveBeenCalled();
	});

	it("Safari 与 Firefox 之外的浏览器继续加载 WebGL 渲染器", () => {
		ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});

		expect(webglAddonConstructions.count).toBe(1);
	});

	it.each(["Safari", "Firefox"])("%s 默认使用 DOM 渲染器", (browser) => {
		platformOverrides.isSafari = browser === "Safari";
		platformOverrides.isFirefox = browser === "Firefox";

		ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "workspace-1",
		});

		expect(webglAddonConstructions.count).toBe(0);
	});

	it.each([
		[PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN, "权限不足，需 act_as_user"],
		[PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED, "访问令牌已失效"],
	])("收到跨实例确定性永久拒绝关闭码 %d 时立即停止重连并显示服务端原因，不报连续失败三次", (closeCode, reason) => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "peer12345678~workspace-1",
		});
		const onLastError = vi.fn();
		terminal.subscribe({ onLastError });
		try {
			const control = findNewestTerminalSocket("control");
			const socketCountBeforeClose = webSocketInstances.length;
			control.closeFromServerWithCode(closeCode, reason);

			expect(onLastError).toHaveBeenLastCalledWith(reason);
			vi.advanceTimersByTime(60_000);
			// 永久拒绝期间不再创建新的重连 socket。
			expect(webSocketInstances).toHaveLength(socketCountBeforeClose);
			expect(onLastError).not.toHaveBeenCalledWith(expect.stringContaining("已连续失败三次"));

			// 手动重试或收到权限升级恢复事件后重新建连。
			notifyPeerKanbanInstanceRecovered({
				persistentKanbanInstanceId: "peer12345678",
				kind: "terminal_permission_granted",
			});
			expect(webSocketInstances.length).toBeGreaterThan(socketCountBeforeClose);
		} finally {
			disposeAllPersistentTerminalsForWorkspace("peer12345678~workspace-1");
		}
	});

	it("收到 4502（对端暂不可达）时不消耗三次恢复预算，并在收到对端恢复事件后立即重连", () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "peer12345678~workspace-1",
		});
		const onLastError = vi.fn();
		terminal.subscribe({ onLastError });
		try {
			// 连续 4 次 4502 关闭都不应触发「终端画面恢复已连续失败三次」锁死。
			for (let index = 0; index < 4; index++) {
				const control = findNewestTerminalSocket("control");
				control.closeFromServerWithCode(PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE, "所属实例暂不可达");
				expect(onLastError).toHaveBeenLastCalledWith("所属实例暂不可达");
				expect(onLastError).not.toHaveBeenCalledWith(expect.stringContaining("已连续失败三次"));
				vi.advanceTimersByTime(5_500);
			}
			const countBeforeRecovery = webSocketInstances.length;
			// 再次 4502 进入退避后，对端恢复事件应立即打断退避建连。
			findNewestTerminalSocket("control").closeFromServerWithCode(
				PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
				"所属实例暂不可达",
			);
			notifyPeerKanbanInstanceRecovered({
				persistentKanbanInstanceId: "peer12345678",
				kind: "reachable",
			});
			expect(webSocketInstances.length).toBeGreaterThan(countBeforeRecovery);
		} finally {
			disposeAllPersistentTerminalsForWorkspace("peer12345678~workspace-1");
		}
	});

	it("快照恢复超时仅在 controlSocket.onopen 之后开始计时，远端项目等待 10s", () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "peer12345678~workspace-1",
		});
		const onLastError = vi.fn();
		terminal.subscribe({ onLastError });
		try {
			const control = findNewestTerminalSocket("control");
			// 握手尚未 onopen：推进 15 秒不应触发快照恢复超时。
			vi.advanceTimersByTime(15_000);
			expect(onLastError).not.toHaveBeenCalledWith(expect.stringContaining("未取得有效进展"));

			// onopen 后开始计 10s（6s 时未超时，10s 时超时）。
			control.onopen?.(new Event("open"));
			vi.advanceTimersByTime(6_000);
			expect(onLastError).not.toHaveBeenCalledWith(expect.stringContaining("未取得有效进展"));
			vi.advanceTimersByTime(4_100);
			expect(onLastError).toHaveBeenLastCalledWith(expect.stringContaining("未取得有效进展"));
		} finally {
			disposeAllPersistentTerminalsForWorkspace("peer12345678~workspace-1");
		}
	});

	it("4403 权限不足永久拒绝态忽略普通 reachable 恢复事件，仅在 terminal_permission_granted 时重连", () => {
		vi.useFakeTimers();
		const terminal = ensurePersistentTerminal({
			...appearance,
			taskId: "task-a",
			workspaceId: "peer12345678~workspace-1",
		});
		const onLastError = vi.fn();
		terminal.subscribe({ onLastError });
		try {
			findNewestTerminalSocket("control").closeFromServerWithCode(PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN, "权限不足");
			const countAfter4403 = webSocketInstances.length;
			notifyPeerKanbanInstanceRecovered({
				persistentKanbanInstanceId: "peer12345678",
				kind: "reachable",
			});
			expect(webSocketInstances.length).toBe(countAfter4403);

			notifyPeerKanbanInstanceRecovered({
				persistentKanbanInstanceId: "peer12345678",
				kind: "terminal_permission_granted",
			});
			expect(webSocketInstances.length).toBeGreaterThan(countAfter4403);
		} finally {
			disposeAllPersistentTerminalsForWorkspace("peer12345678~workspace-1");
		}
	});
});

describe("PersistentTerminal 可见观看者活动信号与空闲回收退出文案", () => {
	const workspaceId = "workspace-viewer-activity";
	const appearance = {
		theme: { background: "#000000", foreground: "#ffffff" },
		cursorColor: "#ffffff",
		terminalBackgroundColor: "#000000",
		fontFamily: "monospace",
		fontSize: 13,
	};

	function readSentViewerActivityMessages(socket: { sentMessages: string[] }): unknown[] {
		return socket.sentMessages
			.map((raw) => {
				try {
					return JSON.parse(raw) as { type?: string };
				} catch {
					return null;
				}
			})
			.filter((msg) => msg?.type === "declare_viewer_activity");
	}

	function emitControlMessage(socket: (typeof webSocketInstances)[number], payload: Record<string, unknown>): void {
		const event = new MessageEvent("message", { data: JSON.stringify(payload) });
		socket.onmessage?.(event);
		for (const listener of socket.messageListeners) listener(event);
	}

	function findControlSocketForTask(taskId: string) {
		const matches = webSocketInstances.filter(
			(socket) => socket.url.includes("/api/terminal/control") && socket.url.includes(`taskId=${taskId}`),
		);
		const newest = matches[matches.length - 1];
		if (!newest) throw new Error(`Missing control socket for ${taskId}`);
		return newest;
	}

	it("仅在可见挂载、标签页切回可见与焦点进入时发送 declare_viewer_activity，泊车/预热与旧版服务端均不发送", () => {
		const originalVisibilityState = Object.getOwnPropertyDescriptor(document, "visibilityState");
		let currentVisibilityState: DocumentVisibilityState = "visible";
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => currentVisibilityState,
		});
		const container = document.createElement("div");
		document.body.appendChild(container);
		try {
			// 1. 预热（未挂载）：即使服务端声明支持 viewerActivityProtocolVersion=1 也不发送。
			const prewarmed = ensurePersistentTerminal({ ...appearance, taskId: "task-prewarmed", workspaceId });
			const prewarmControl = findControlSocketForTask("task-prewarmed");
			prewarmControl.readyState = WebSocket.OPEN;
			prewarmControl.onopen?.(new Event("open"));
			emitControlMessage(prewarmControl, {
				type: "restore",
				outputDemandProtocolVersion: 1,
				viewerActivityProtocolVersion: 1,
				snapshot: "",
			});
			expect(readSentViewerActivityMessages(prewarmControl)).toHaveLength(0);

			// 2. 从泊车/预热变为可见挂载：立即发送一次 declare_viewer_activity。
			prewarmed.mount(container, appearance, { isVisible: true });
			expect(readSentViewerActivityMessages(prewarmControl)).toEqual([
				{ type: "declare_viewer_activity", activity: "visible" },
			]);

			// 3. 同一可见容器重复 mount（如主题更新）：不重复刷屏。
			prewarmed.mount(container, appearance, { isVisible: true });
			expect(readSentViewerActivityMessages(prewarmControl)).toHaveLength(1);

			// 4. 标签页隐藏再切回可见：再发送一次；若已 unmount 泊车则不发送。
			currentVisibilityState = "hidden";
			document.dispatchEvent(new Event("visibilitychange"));
			currentVisibilityState = "visible";
			document.dispatchEvent(new Event("visibilitychange"));
			expect(readSentViewerActivityMessages(prewarmControl)).toHaveLength(2);

			prewarmed.unmount(container);
			currentVisibilityState = "hidden";
			document.dispatchEvent(new Event("visibilitychange"));
			currentVisibilityState = "visible";
			document.dispatchEvent(new Event("visibilitychange"));
			expect(readSentViewerActivityMessages(prewarmControl)).toHaveLength(2);

			// 5. 旧版服务端未声明 viewerActivityProtocolVersion：即便可见挂载也不发送，保持向后兼容。
			const legacy = ensurePersistentTerminal({ ...appearance, taskId: "task-legacy", workspaceId });
			legacy.mount(container, appearance, { isVisible: true });
			const legacyControl = findControlSocketForTask("task-legacy");
			legacyControl.readyState = WebSocket.OPEN;
			legacyControl.onopen?.(new Event("open"));
			emitControlMessage(legacyControl, {
				type: "restore",
				outputDemandProtocolVersion: 1,
				snapshot: "",
			});
			expect(readSentViewerActivityMessages(legacyControl)).toHaveLength(0);
		} finally {
			container.remove();
			disposeAllPersistentTerminalsForWorkspace(workspaceId);
			if (originalVisibilityState) {
				Object.defineProperty(document, "visibilityState", originalVisibilityState);
			} else {
				delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
			}
		}
	});

	it("收到 reason=inactivity_reclamation 的 exit 消息时渲染明确的空闲回收提示而非裸 code 0", async () => {
		const written: string[] = [];
		terminalWriteSideEffect.current = (data) => {
			written.push(typeof data === "string" ? data : new TextDecoder().decode(data));
		};
		try {
			ensurePersistentTerminal({ ...appearance, taskId: "task-reclaimed-exit", workspaceId });
			const control = findControlSocketForTask("task-reclaimed-exit");
			control.readyState = WebSocket.OPEN;
			control.onopen?.(new Event("open"));
			emitControlMessage(control, {
				type: "exit",
				code: 0,
				reason: "inactivity_reclamation",
			});
			await vi.waitFor(() => {
				expect(written.join("")).toContain("[kanban] session reclaimed after sitting idle (code 0)");
			});

			emitControlMessage(control, {
				type: "exit",
				code: 0,
			});
			await vi.waitFor(() => {
				expect(written.join("")).toContain("[kanban] session exited with code 0");
			});
		} finally {
			terminalWriteSideEffect.current = null;
			disposeAllPersistentTerminalsForWorkspace(workspaceId);
		}
	});
});
