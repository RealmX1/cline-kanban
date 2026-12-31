import {
	runtimeTerminalWsRestoreBeginMessageSchema,
	runtimeTerminalWsRestoreChunkMessageSchema,
	runtimeTerminalWsRestoreEndMessageSchema,
	TERMINAL_IO_CLOSE_REASON_REPLACING_AFTER_SNAPSHOT,
	TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_CODE,
	TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_REASON_PREFIX,
} from "@runtime-contract";
import {
	describePeerTerminalWebSocketCloseCode,
	isPeerTerminalWebSocketPermanentRejectionCloseCode,
	isPeerTerminalWebSocketTransientOutageCloseCode,
	PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN,
} from "@runtime-peer-kanban-instance-terminal-websocket-close-codes";
import { resolveSessionFacets } from "@runtime-session-activity";
import { ClipboardAddon } from "@xterm/addon-clipboard";
import { FitAddon } from "@xterm/addon-fit";
import { type ISearchOptions, SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { getTerminalThemeColors, type ThemeTerminalColors } from "@/hooks/use-theme";
import { startBrowserMeasurement } from "@/runtime/browser-performance";
import {
	isWebSocketClosedBecauseKanbanRuntimeIsHotRestarting,
	KANBAN_RUNTIME_HOT_RESTART_RECONNECTING_MESSAGE,
} from "@/runtime/kanban-runtime-hot-restart-websocket-close";
import { subscribeToPeerKanbanInstanceRecovery } from "@/runtime/peer-kanban-instance-recovery-events";
import { estimateTaskSessionGeometry, SHELL_SESSION_TERMINAL_COLS } from "@/runtime/task-session-geometry";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskSessionSummary,
	RuntimeTerminalWsClientMessage,
	RuntimeTerminalWsResizeMessage,
	RuntimeTerminalWsRestoreBeginMessage,
	RuntimeTerminalWsServerMessage,
} from "@/runtime/types";
import { subscribeToTaskVisualizationBrowserEvents } from "@/stores/task-visualization-browser-bridge";
import { OSC_52_CLIPBOARD_PROVIDER_TOLERATING_INSECURE_BROWSER_CONTEXT } from "@/terminal/osc-52-clipboard-provider-tolerating-insecure-browser-context";
import { sliceRestoreSnapshotForIncrementalWrite } from "@/terminal/restore-snapshot-slicing";
import {
	forgetStaleSessionAutoResumeCooldownsForWorkspace,
	type StaleAgentTerminalSessionAutomaticResumePhase,
	StaleAgentTerminalSessionAutomaticResumeScheduler,
} from "@/terminal/stale-agent-terminal-session-automatic-resume-scheduler";
import { resolveTerminalClipboardKeyboardShortcutAction } from "@/terminal/terminal-clipboard-keyboard-shortcut-resolution";
import { clearTerminalGeometry, reportTerminalGeometry } from "@/terminal/terminal-geometry-registry";
import {
	isStashTerminalInputBoxToPromptLibraryShortcut,
	isTerminalInputBoxStashInFlight,
	recoverPendingTerminalInputBoxStash,
	stashTerminalInputBoxToPromptLibrary,
} from "@/terminal/terminal-input-box-stash-shortcut";
import { createKanbanTerminalOptions } from "@/terminal/terminal-options";
import { appendTerminalHeuristicText, hasLikelyShellPrompt } from "@/terminal/terminal-prompt-heuristics";
import {
	extractTerminalScrollbackTranscriptLogicalLines,
	hasTerminalScrollbackTranscriptContent,
	type TerminalScrollbackTranscriptLogicalLine,
} from "@/terminal/terminal-scrollback-transcript-extraction";
import { shouldHandOffKeyboardFocusToAgentEntryNow } from "@/utils/keyboard-focus-handoff-to-agent-entry";
import { isFirefox, isMacPlatform, isSafari, isWindowsPlatform } from "@/utils/platform";
import { isBrowserOnTheSameMachineAsAgentRuntimeHostOfProject } from "@/utils/resolve-project-filesystem-access-route-for-browser";

// 原生 Chrome 窗口隐藏及两万行历史恢复已自动核验；非活跃任务暂停继续独立实验。
const PAUSE_HIDDEN_PAGE_TERMINAL_OUTPUT_BY_DEFAULT = true;
// EXPERIMENT_NODE: 切换任务暂停须通过额外切回延迟门槛后才能默认启用。
const PAUSE_INACTIVE_TERMINAL_OUTPUT_BY_DEFAULT = false;
function terminalOutputDemandExperimentEnabled(strategy: "hidden_page" | "inactive_terminal"): boolean {
	const enabledByDefault =
		strategy === "hidden_page"
			? PAUSE_HIDDEN_PAGE_TERMINAL_OUTPUT_BY_DEFAULT
			: PAUSE_INACTIVE_TERMINAL_OUTPUT_BY_DEFAULT;
	return (
		enabledByDefault ||
		(typeof window !== "undefined" &&
			new URL(window.location.href).searchParams.get("terminalOutputDemandExperiment") === strategy)
	);
}
const SHIFT_ENTER_SEQUENCE = "\n";
const RESIZE_DEBOUNCE_MS = 50;
const TERMINAL_RECONNECT_INITIAL_DELAY_MS = 250;
const TERMINAL_RECONNECT_MAX_DELAY_MS = 5_000;
// EXPERIMENT_NODE: 连接连续健康 5 秒后清零重连退避，后续按真实弱网体验校准稳定窗口。
const TERMINAL_TRANSPORT_CONNECTION_STABILITY_BEFORE_RETRY_RESET_MS = 5_000;
const VIEWER_QUEUE_STALL_MS = 5_000;
const OUTPUT_ACKNOWLEDGEMENT_BATCH_MAXIMUM_BYTES = 32 * 1024;
const OUTPUT_ACKNOWLEDGEMENT_BATCH_MAXIMUM_DELAY_MS = 8;
// 可见性恢复超时后重建两条通道，避免在错误的屏幕和鼠标模式上续写。
const AWAITING_RESTORE_SNAPSHOT_TIMEOUT_MS = 5_000;
// 跨实例远端终端的快照恢复等待余量：经由局域网/公网隧道转发大快照时留出更宽松窗口。
const PEER_AWAITING_RESTORE_SNAPSHOT_TIMEOUT_MS = 10_000;
const TERMINAL_RESTORE_TOTAL_TIMEOUT_MS = 60_000;
const TERMINAL_RESTORE_MAXIMUM_FAILED_ATTEMPTS_PER_EPISODE = 3;
// 「重新同步画面」（resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession）等第一份服务端快照的
// 截止时间。刻意远短于上面那个 5s 被动兜底：那是「标签页切回来了，顺手要一份新快照」，等久一点无所谓；
// 这里是用户盯着一块冻住的屏幕、刚刚亲手点下按钮，1.5s 还没等到就说明服务端那条 viewer 大概率已经僵死
// （restoreComplete 永远为 false，把实时输出全扣在 pendingOutputChunks 里），继续干等只是让人多盯 3.5s。
const RESYNC_TERMINAL_VIEW_RESTORE_SNAPSHOT_DEADLINE_MS = 1_500;
// 升级重连之后再等一次的截止时间。给得比上面宽，是因为这一程要重新握手两条 WebSocket 并在服务端
// 重建一份 viewerState，本来就比「往已连着的 control socket 上发一条 request_restore」慢一个数量级。
const RESYNC_TERMINAL_VIEW_ESCALATED_RECONNECT_RESTORE_SNAPSHOT_DEADLINE_MS = 4_000;
const PARKING_ROOT_ID = "kb-persistent-terminal-parking-root";
const HOME_TERMINAL_TASK_ID = "__home_terminal__";
const DETAIL_TERMINAL_TASK_PREFIX = "__detail_terminal__:";
// xterm 6 的 ScrollableElement 把旧滚轮字段归一化后按每单位 50 CSS 像素滚动。
const XTERM_NORMALIZED_MOUSE_WHEEL_DELTA_PIXEL_DISTANCE = 50;
const SEARCH_DECORATIONS: NonNullable<ISearchOptions["decorations"]> = {
	activeMatchBackground: "#0084FF",
	activeMatchBorder: "#66B7FF",
	activeMatchColorOverviewRuler: "#0084FF",
	matchBackground: "#D29922",
	matchBorder: "#D4A72C",
	matchOverviewRuler: "#D29922",
};

export interface TerminalSearchResultState {
	resultCount: number;
	resultIndex: number;
}

interface PersistentTerminalAppearance {
	cursorColor: string;
	terminalBackgroundColor: string;
	themeColors?: ThemeTerminalColors;
}

interface PersistentTerminalSubscriber {
	onConnectionReady?: (taskId: string) => void;
	onLastError?: (message: string | null) => void;
	onSummary?: (summary: RuntimeTaskSessionSummary) => void;
	onOutputText?: (text: string, parsedWriteSequence?: number) => void;
	onSearchOpenRequested?: () => void;
	onSearchResults?: (results: TerminalSearchResultState) => void;
	/** 用户是否已把视口从最新输出处滚开 —— 驱动「跳到最新」按钮的显隐。 */
	onScrolledAwayFromLatestChange?: (isScrolledAwayFromLatest: boolean) => void;
	/**
	 * 这个终端到目前为止有没有渲染出过任何内容（恢复快照或实时输出）。
	 *
	 * 用来把「TUI 区域一片空白」这个哑状态变成可解释、可操作的空态。硬中断后会话进程随上一个 runtime
	 * 一起没了，服务端既没有快照可发、也不会再有输出，用户看到的就是一块纯白 div——既不知道发生了什么，
	 * 也不知道能做什么。双向：实时输出/非空恢复快照把它抬为 true，空恢复快照（xterm 刚被 reset 清成白板）
	 * 把它落回 false；只在值真的变化时通知。
	 */
	onTerminalContentPresenceChange?: (hasRenderedAnyTerminalContent: boolean) => void;
	/** 陈旧会话自动续跑进行到哪一步（null = 没有在进行）；面板据此在续跑途中禁用「重启」并给出说明。 */
	onAutomaticStaleSessionResumePhaseChange?: (phase: StaleAgentTerminalSessionAutomaticResumePhase | null) => void;
}

interface MountPersistentTerminalOptions {
	autoFocus?: boolean;
	isVisible?: boolean;
	/**
	 * 这次挂载所处的视图是不是「相邻卡片导航热键（alt+↑/↓）的接管者」——即它自己在 document 上注册了
	 * 那两条 useHotkeys。只有为 true 时终端才会把 alt+↑/↓ 放行给 document；详见
	 * shouldReleaseAdjacentTaskCardNavigationShortcutToDocumentHotkeyOwner 的说明。
	 */
	isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView?: boolean;
}

interface EnsurePersistentTerminalInput extends PersistentTerminalAppearance {
	deferAutomaticSessionResumeUntilVisibleMount?: boolean;
	taskId: string;
	workspaceId: string;
}

const VIEWER_INPUT_WINDOW_MS = 30_000;
// 相邻小帧共用一次 xterm 调度，仍由解析器逐帧处理 UTF-8、ANSI 和回调。
const LIVE_WRITE_BATCH_BYTES = 16 * 1024;
const LIVE_WRITE_BATCH_FRAMES = 64;

interface TerminalRestoreIdentity {
	terminalRestoreGeneration: number;
	clientId: string;
	ioSocket: WebSocket | null;
	controlSocket: WebSocket | null;
}

function generateTerminalClientId(): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID();
	}
	return `terminal-${Math.random().toString(36).slice(2, 10)}`;
}

function getTerminalIoWebSocketUrl(taskId: string, workspaceId: string, clientId: string): string {
	const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
	const url = new URL(`${protocol}//${window.location.host}/api/terminal/io`);
	url.searchParams.set("taskId", taskId);
	url.searchParams.set("workspaceId", workspaceId);
	url.searchParams.set("clientId", clientId);
	return url.toString();
}

function getTerminalControlWebSocketUrl(taskId: string, workspaceId: string, clientId: string): string {
	const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
	const url = new URL(`${protocol}//${window.location.host}/api/terminal/control`);
	url.searchParams.set("taskId", taskId);
	url.searchParams.set("workspaceId", workspaceId);
	url.searchParams.set("clientId", clientId);
	url.searchParams.set("restoreProtocolVersion", "2");
	return url.toString();
}

function decodeTerminalSocketChunk(decoder: TextDecoder, data: string | ArrayBuffer | Blob): string {
	if (typeof data === "string") {
		return data;
	}
	if (data instanceof ArrayBuffer) {
		return decoder.decode(new Uint8Array(data), { stream: true });
	}
	return "";
}

function getTerminalSocketWriteData(data: string | ArrayBuffer | Blob): string | Uint8Array | null {
	if (typeof data === "string") {
		return data;
	}
	if (data instanceof ArrayBuffer) {
		return new Uint8Array(data);
	}
	return null;
}

function getTerminalSocketChunkByteLength(data: string | ArrayBuffer | Blob): number {
	if (typeof data === "string") {
		return new TextEncoder().encode(data).byteLength;
	}
	if (data instanceof ArrayBuffer) {
		return data.byteLength;
	}
	return 0;
}

function isFindShortcut(event: KeyboardEvent): boolean {
	return (
		event.type === "keydown" &&
		((isMacPlatform && event.metaKey && !event.ctrlKey) || (!isMacPlatform && event.ctrlKey && !event.metaKey)) &&
		!event.altKey &&
		!event.shiftKey &&
		event.key.toLowerCase() === "f"
	);
}

// 详情视图把「切换到上/下一张 task 卡」绑在 alt+↑/↓（见 card-detail-view 的 shouldIgnoreAdjacentCardHotkey）。
// 这里放行的按键集合必须与那条热键声明的修饰键集合**精确**一致，一个都不能多：react-hotkeys-hook 对
// 未声明的修饰键做精确拒绝（dist/index.js 的匹配函数里 `declaredShift !== event.shiftKey` 即 return
// false），所以 `alt+up` 在 shift/ctrl/meta 任一置位时都不匹配。这里一旦放行得比热键宽（例如漏掉
// shift），Shift+Alt+↑/↓ 就会掉进两不管地带——xterm 因为放行而既不发字节也不 preventDefault，事件
// 冒泡到 document 后又被热键精确拒绝，按键既不切卡也不进 agent。排除 ctrl/meta 同理，且 Windows 的
// AltGr 会同时置位 ctrl 与 alt。
function isAdjacentTaskCardNavigationShortcut(event: KeyboardEvent): boolean {
	return (
		event.altKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.shiftKey &&
		(event.key === "ArrowUp" || event.key === "ArrowDown")
	);
}

// 「这个按键长得像切卡热键」还不足以放行——放行只有在**确实有人接管**时才成立。
//
// 那两条 useHotkeys("alt+up"/"alt+down") 只在 CardDetailView 挂载期间注册，而 PersistentTerminal 还
// 在首页底部 shell 终端独立挂载。此时无条件放行会吞掉按键，xterm 既不发
// escape sequence 也不 preventDefault，事件冒泡到 document 后又没有任何热键接住，用户按 alt+↑/↓
// 什么都不会发生（按键被静默吞掉）。
//
// 所以放行必须由挂载点显式声明「我就是那个接管者」——没声明的挂载点一律把按键留给 agent。
function shouldReleaseAdjacentTaskCardNavigationShortcutToDocumentHotkeyOwner(
	event: KeyboardEvent,
	isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView: boolean,
): boolean {
	return isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView && isAdjacentTaskCardNavigationShortcut(event);
}

function getParkingRoot(): HTMLDivElement {
	const existingRoot = document.getElementById(PARKING_ROOT_ID);
	if (existingRoot instanceof HTMLDivElement) {
		return existingRoot;
	}
	const root = document.createElement("div");
	root.id = PARKING_ROOT_ID;
	root.setAttribute("aria-hidden", "true");
	Object.assign(root.style, {
		position: "fixed",
		left: "-10000px",
		top: "-10000px",
		width: "1px",
		height: "1px",
		overflow: "hidden",
		opacity: "0",
		pointerEvents: "none",
	});
	document.body.appendChild(root);
	return root;
}

function buildKey(workspaceId: string, taskId: string): string {
	return `${workspaceId}:${taskId}`;
}

function isShellTerminalTaskId(taskId: string): boolean {
	return taskId === HOME_TERMINAL_TASK_ID || taskId.startsWith(DETAIL_TERMINAL_TASK_PREFIX);
}

function estimateInitialTerminalGeometry(taskId: string): { cols: number; rows: number } {
	const geometry = estimateTaskSessionGeometry(window.innerWidth, window.innerHeight);
	if (!isShellTerminalTaskId(taskId)) {
		return geometry;
	}
	return {
		...geometry,
		cols: SHELL_SESSION_TERMINAL_COLS,
	};
}

function resizeMessagesEqual(left: RuntimeTerminalWsResizeMessage, right: RuntimeTerminalWsResizeMessage): boolean {
	return (
		left.cols === right.cols &&
		left.rows === right.rows &&
		left.pixelWidth === right.pixelWidth &&
		left.pixelHeight === right.pixelHeight
	);
}

class PersistentTerminal {
	private readonly terminal: Terminal;
	private readonly fitAddon = new FitAddon();
	private readonly searchAddon = new SearchAddon({ highlightLimit: 3000 });
	private readonly hostElement: HTMLDivElement;
	private readonly subscribers = new Set<PersistentTerminalSubscriber>();
	private readonly parkingRoot: HTMLDivElement;
	private readonly unicode11Addon = new Unicode11Addon();
	// This identifies one browser viewer, not the PTY session itself.
	// The server uses it to keep per-tab restore and socket state while all tabs
	// still share the same taskId backed PTY.
	//
	// 可变而非 readonly：「重新同步画面」升级到强制重连时会轮换它。服务端的 viewerState 以 clientId 为键，
	// 沿用旧键就会重新拿到那条已经僵死的条目（restoreComplete 卡在 false、还挂在 backpressuredViewerIds
	// 里），重连也就白连了。
	private clientId = generateTerminalClientId();
	private appearance: PersistentTerminalAppearance;
	private latestSummary: RuntimeTaskSessionSummary | null = null;
	private lastError: string | null = null;
	private resizeObserver: ResizeObserver | null = null;
	private resizeTimer: ReturnType<typeof setTimeout> | null = null;
	private visibleContainer: HTMLDivElement | null = null;
	private isMountedContainerVisible = false;
	// 当前这次挂载所处的视图是否自己注册了 alt+↑/↓ 切卡热键（见同名 mount option）。随 mount 写入、
	// 随 unmount 归零——泊车终端没有任何可见容器，自然也就不在任何接管者内部。
	private isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView = false;
	private ioSocket: WebSocket | null = null;
	private controlSocket: WebSocket | null = null;
	private connectionReady = false;
	private restoreCompleted = false;
	private hasReceivedRestoreSnapshotForCurrentViewer = false;
	private terminalRestoreGeneration = 0;
	private pendingScrollToBottomAnimationFrameRestoreGeneration: number | null = null;
	private hasRenderedAnyTerminalContent = false;
	// 「用户打开 / 回到这个任务时把已经不在的 PTY agent 会话接回来」：资格、停留门槛、按活体计的闩与跨实例
	// 冷却都在调度器里（见 stale-agent-terminal-session-automatic-resume-scheduler.ts），本类只在各个
	// 「打开 / 回到」信号上叫它评估一次。
	private readonly staleAgentTerminalSessionAutomaticResumeScheduler: StaleAgentTerminalSessionAutomaticResumeScheduler;
	private outputTextDecoder = new TextDecoder();
	private pendingOutputAcknowledgement: {
		bytes: number;
		ioSocket: WebSocket;
		controlSocket: WebSocket;
		streamGenerationId?: string;
		restoreRequestSequenceNumber?: number;
	} | null = null;
	private outputAcknowledgementTimer: ReturnType<typeof setTimeout> | null = null;
	private terminalWriteQueue: Promise<void> = Promise.resolve();
	private pendingLiveWrites: {
		tail: Promise<void>;
		bytes: number;
		writes: Array<() => Promise<void>>;
	} | null = null;
	private visibleOutputEpoch = 0;
	private inputMeasurement?: { started: number; finish: () => void };
	// 排队时编号。开始等待提示符之前已经收到的输出，即使稍后才解析，也不能证明 Shell 已返回。
	private outputWriteSequence = 0;
	// 写队列的代次。discardStalledTerminalWriteQueue 换得掉 terminalWriteQueue 这个「队尾指针」，却取消不了
	// 已经排在旧链上、正等着前驱 write 回调的那些 link——而写队列卡死最常见的成因（xterm 写缓冲积压、
	// rAF/setTimeout 被节流）恰恰会稍后解冻，把整条旧链排空。每次入队记下当时的代次，执行体里发现代次
	// 已被推进就自认属于「已丢弃的旧链」并让路，不再往刚 reset 过的屏幕里补写陈旧字节。
	private discardedTerminalWriteQueueGeneration = 0;
	private slowFlushLogged = false;
	private lastSentResizeMessage: RuntimeTerminalWsResizeMessage | null = null;
	private reconnectTimer: number | null = null;
	private reconnectAttempt = 0;
	private terminalTransportConnectionStabilityTimer: number | null = null;
	private disposed = false;
	// User-initiated refresh swaps the backing PTY but should NOT wipe the visible
	// scrollback. The hook reads and clears this flag before deciding whether the
	// new sessionStartedAt warrants resetting the xterm instance.
	private suppressNextRestartReset = false;
	// While the browser tab is hidden the renderer (xterm's requestAnimationFrame loop)
	// is paused by the browser, so writing live output would pile up a backlog that
	// replays as a multi-minute "time-lapse" when the tab is shown again. Instead we
	// suspend rendering while hidden (still acking so the agent keeps running) and snap
	// straight to a fresh server snapshot on return.
	private documentVisible: boolean;
	private renderingSuspended: boolean;
	private needsSnapshotResync = false;
	private outputDemandSupported = false;
	private viewerActivityProtocolSupported = false;
	private pendingVisibleViewerActivityNotification = false;
	private outputDemandFallbackToContinuous = false;
	private suppressAutomaticResumeForOutputDemandRecovery = false;
	private outputDemandPaused = false;
	private outputDemandOutputVersion = -1;
	private outputDemandStreamGenerationId: string | undefined;
	private restoreRequestSequenceNumber: number | undefined;
	private restoreSnapshotOutputVersion = 0;
	private chunkedRestoreActive = false;
	private browserRestoreParseMs: number | null = null;
	private completedRestoreChunkCount = 0;
	private pendingChunkedRestore: {
		begin: RuntimeTerminalWsRestoreBeginMessage;
		snapshotParts: string[];
		receivedByteLength: number;
	} | null = null;
	private restoreAttemptStartedAtMs = 0;
	private failedTerminalRestoreAttemptCount = 0;
	private restoreFailureCountBeforeCompletion: { restoreRequestSequenceNumber: number; count: number } | null = null;
	private restoreRetryBudgetExhausted = false;
	private permanentPeerRejectionActive = false;
	private permanentPeerRejectionCloseCode: number | null = null;
	private inputDisabled = false;
	private readonly unsubscribeTerminalRestoreRecoverySignals: () => void;
	private readonly unsubscribePeerKanbanInstanceRecoverySignals: () => void;
	private continuousOutputObservationCount = 0;
	private inactiveOutputPauseTimer: ReturnType<typeof setTimeout> | null = null;

	private updateOutputDemandForVisibility(): boolean {
		if (this.inactiveOutputPauseTimer) {
			clearTimeout(this.inactiveOutputPauseTimer);
			this.inactiveOutputPauseTimer = null;
		}
		if (!this.outputDemandSupported || this.outputDemandFallbackToContinuous) return false;
		const needsContinuous = this.continuousOutputObservationCount > 0;
		const shouldPauseHidden =
			!this.documentVisible && terminalOutputDemandExperimentEnabled("hidden_page") && !needsContinuous;
		const shouldPauseInactive =
			(!this.visibleContainer || !this.isMountedContainerVisible) &&
			terminalOutputDemandExperimentEnabled("inactive_terminal") &&
			!needsContinuous;
		const pause = () => {
			if (
				this.disposed ||
				!this.outputDemandSupported ||
				this.continuousOutputObservationCount > 0 ||
				this.outputDemandPaused
			)
				return;
			this.outputDemandPaused = this.sendControlMessage({ type: "declare_output_demand", demand: "paused_output" });
			if (this.outputDemandPaused && this.awaitingRestoreSnapshot) {
				this.pendingChunkedRestore = null;
				this.outputDemandOutputVersion = -1;
				this.discardStalledTerminalWriteQueue();
				this.endAwaitingRestoreSnapshotGate();
			}
		};
		if (shouldPauseHidden) {
			pause();
			return false;
		}
		if (shouldPauseInactive) {
			this.inactiveOutputPauseTimer = setTimeout(pause, 5000);
			return false;
		}
		if (!this.outputDemandPaused) return false;
		this.outputDemandPaused = false;
		this.suppressAutomaticResumeForOutputDemandRecovery = true;
		this.beginAwaitingRestoreSnapshotGate();
		this.sendControlMessage({
			type: "declare_output_demand",
			demand: "continuous_output",
			knownOutputVersion: this.outputDemandOutputVersion,
			knownStreamGenerationId: this.outputDemandStreamGenerationId,
		});
		return true;
	}

	// 可见性恢复竞态门控:标签页回归可见、已发出 request_restore、恢复快照尚未落屏的窗口内,
	// 实时 io chunk 只 ack + 丢弃(不写 xterm)——否则这些 chunk 会先写进过期屏幕(time-lapse
	// 闪帧),随后又被 reset+快照整段覆盖(双重渲染)。丢弃无损:请求前的在途 chunk 已进服务端
	// mirror(必含于快照),之后的 chunk 被服务端 restoreComplete=false 缓冲、restore_complete
	// 后重放。5s 超时后成对重连，从新 viewer 的完整快照恢复。
	private awaitingRestoreSnapshot = false;
	private awaitingRestoreSnapshotTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
	// 「重新同步画面」期间抑制陈旧会话自动续跑的一次性闩（与上面 suppressNextRestartReset 同构）。
	//
	// 非它不可的理由：resync 升级重连后，服务端在 control socket 连上时**无条件**重推一份快照，客户端照常
	// 走 applyRestore → 落到自动续跑的评估点。若此时服务端 mirror 恰好是空的、而客户端
	// 手里那份 latestSummary 又是控制通道僵死前的陈旧值（pid 为 null），自动续跑的全部判据就都命中了——
	// 用户点的是「只把画面解冻，别动 agent」，结果反而打出一次 refreshTaskTerminal 把活着的 agent 杀了。
	// 这正是本功能存在的意义的反面，所以 resync 路径上必须显式压掉这条自动路径。
	private suppressNextStaleSessionAutoResumeTriggeredByViewResync = false;
	// 恢复快照的「到达序号」与「已落屏的最新到达序号」，外加等待者集合。resync 用它判断服务端到底有没有把
	// **它这次请求的**那份快照送到并写进屏幕：序号没前进 = 服务端那条 viewer 僵死，该升级成换 clientId 重连了。
	//
	// 为什么按到达序号而不是只数「应用了几次」：resync 发起时可能已经有一份更早的快照在途（写队列慢、还没
	// 落屏），它恰好在 resync 的等待窗口里落屏时，会把「只数次数」的等待顺手满足——resync 于是提前收尾、
	// finally 清掉抑制闩，而本次真正请求到的那份快照随后才落地、不再被抑制。若它恰是空快照且 latestSummary
	// 是控制通道僵死前的陈旧值（pid 为 null），自动续跑的判据就全中，「只解冻画面」当场
	// 变成一次杀掉活 agent 的 refreshTaskTerminal。按序号比较即把「早于本次请求到达的快照」整类排除在外。
	private restoreSnapshotArrivalSequence = 0;
	private latestAppliedRestoreSnapshotArrivalSequence = 0;
	private readonly restoreSnapshotApplicationWaiters = new Set<() => void>();
	private scrolledAwayFromLatest = false;
	// 最近一份落屏的 restore 是否「快照为空、且不是画面重同步引起的」——自动续跑「服务端 mirror 已丢」证据的
	// 前两条（第三条「之后没渲染过内容」见 readLatestRestoreSnapshotTrustedAsEvidenceOfServerTerminalMirrorLoss）。
	//
	// resync 引起的那份快照落屏时把它压成 false：resync 是在 viewer 通路坏掉时发起的，拿到的空快照不可信，
	// 而它也盖掉了先前那份快照留在屏幕上的结论（预热泊车期间的空 restore 之后又 resync，可见挂载时不续跑）。
	// 但 resync 只作废这条证据、**不封锁评估本身**：回收分支依赖的是服务端回收记录，与快照无关；若在 resync
	// 之后把整条评估挡到下一份 restore 为止，活会话 resync 后被回收、泊车再挂回（socket 没断、没有新 restore）
	// 时就永远续不上了。resync 进行中自己触发的评估由 suppressNextStaleSessionAutoResumeTriggeredByViewResync 挡。
	private latestAppliedRestoreWasEmptyAndNotTriggeredByViewResync = false;

	constructor(
		private readonly taskId: string,
		private readonly workspaceId: string,
		appearance: PersistentTerminalAppearance,
		private shouldDeferAutomaticSessionResumeUntilVisibleMount = false,
	) {
		this.appearance = appearance;
		this.staleAgentTerminalSessionAutomaticResumeScheduler = new StaleAgentTerminalSessionAutomaticResumeScheduler({
			workspaceId,
			taskId,
			isAllowedToEvaluateAutomaticResumeNow: () => this.isAllowedToEvaluateStaleSessionAutomaticResumeNow(),
			readLatestSummary: () => this.latestSummary,
			readLatestRestoreSnapshotTrustedAsEvidenceOfServerTerminalMirrorLoss: () =>
				this.readLatestRestoreSnapshotTrustedAsEvidenceOfServerTerminalMirrorLoss(),
			requestAutomaticResume: async (frontendVisibleDwellElapsedMs) =>
				await this.refresh(
					"stale_session_client_auto_resume",
					undefined,
					undefined,
					undefined,
					frontendVisibleDwellElapsedMs,
				),
			onPhaseChange: (phase) => this.notifyAutomaticStaleSessionResumePhase(phase),
		});
		this.parkingRoot = getParkingRoot();
		this.hostElement = document.createElement("div");
		Object.assign(this.hostElement.style, {
			width: "100%",
			height: "100%",
		});
		this.parkingRoot.appendChild(this.hostElement);
		const initialGeometry = estimateInitialTerminalGeometry(this.taskId);

		this.terminal = new Terminal({
			...createKanbanTerminalOptions({
				cursorColor: this.appearance.cursorColor,
				isMacPlatform,
				terminalBackgroundColor: this.appearance.terminalBackgroundColor,
				themeColors: this.appearance.themeColors ?? getTerminalThemeColors(),
			}),
			cols: initialGeometry.cols,
			rows: initialGeometry.rows,
		});
		this.terminal.loadAddon(this.fitAddon);
		this.terminal.loadAddon(
			new ClipboardAddon(undefined, OSC_52_CLIPBOARD_PROVIDER_TOLERATING_INSECURE_BROWSER_CONTEXT),
		);
		this.terminal.loadAddon(this.searchAddon);
		this.terminal.loadAddon(new WebLinksAddon());
		this.terminal.loadAddon(this.unicode11Addon);
		this.terminal.unicode.activeVersion = "11";
		this.terminal.open(this.hostElement);
		// onData 还包含焦点、鼠标和协议应答。只在 xterm 即将发送实际编辑键时起算。
		this.terminal.onKey(({ key }) => {
			if (!this.isTerminalCurrentlyVisiblyMounted() || !this.isReadyForInput()) return;
			if (key === "\r" || key === "\n") {
				this.inputMeasurement = undefined;
				return;
			}
			const started = performance.now();
			if (this.inputMeasurement && started - this.inputMeasurement.started <= VIEWER_INPUT_WINDOW_MS) return;
			const finish = startBrowserMeasurement("terminal.inputToNextOutput");
			this.inputMeasurement = finish ? { started, finish } : undefined;
		});
		this.terminal.onData((data) => {
			this.sendIoData(data);
		});
		this.terminal.onBinary((data) => {
			const bytes = new Uint8Array(data.length);
			for (let index = 0; index < data.length; index += 1) {
				bytes[index] = data.charCodeAt(index) & 0xff;
			}
			this.sendIoData(bytes);
		});
		this.terminal.attachCustomKeyEventHandler((event) => {
			if (
				shouldReleaseAdjacentTaskCardNavigationShortcutToDocumentHotkeyOwner(
					event,
					this.isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView,
				)
			) {
				// alt+↑/↓ 是详情视图的切卡热键。不放行的话 xterm 会把它转成 escape sequence 发进
				// agent TUI 并 preventDefault，焦点落在终端里时就永远切不了卡。返回 false 表示
				// 「xterm 不要处理」——既不发字节也不 preventDefault，事件继续冒泡到 document 级热键。
				// 只有确实挂在接管者内部时才这么做，否则按键会被吞进两不管地带（见上面那个判定函数）。
				return false;
			}
			if (event.key === "Enter" && event.shiftKey) {
				if (event.type === "keydown") {
					this.terminal.input(SHIFT_ENTER_SEQUENCE);
				}
				return false;
			}
			const clipboardShortcutAction = resolveTerminalClipboardKeyboardShortcutAction(event, {
				isMacPlatform,
				isWindowsPlatform,
				terminalHasSelection: this.terminal.hasSelection(),
				// 按这个终端所属的项目判断，不按当前打开的项目。
				browserIsOnDifferentMachineThanAgentRuntimeHost: !isBrowserOnTheSameMachineAsAgentRuntimeHostOfProject(
					this.workspaceId,
				),
			});
			if (clipboardShortcutAction.kind === "copy-terminal-selection-to-system-clipboard") {
				// preventDefault 挡掉浏览器对这组按键的默认动作（Chrome 的 Ctrl+Shift+C 是「检查元素」）。
				event.preventDefault();
				this.copyTerminalSelectionToSystemClipboard();
				if (clipboardShortcutAction.clearSelectionAfterCopy) {
					this.terminal.clearSelection();
				}
				return false;
			}
			if (clipboardShortcutAction.kind === "release-to-browser-native-paste-of-this-device-clipboard") {
				// 返回 false 且不 preventDefault：xterm 不把它转成 `^V`，浏览器照常触发 paste 事件，
				// 由 xterm 自己的 paste 监听读出 clipboardData 发给 agent。http 下也可用，不需要 Clipboard API。
				return false;
			}
			if (isFindShortcut(event)) {
				event.preventDefault();
				this.notifySearchOpenRequested();
				return false;
			}
			if (!isShellTerminalTaskId(this.taskId) && isStashTerminalInputBoxToPromptLibraryShortcut(event)) {
				// 只接管 agent 任务终端。shell 终端里 Ctrl+S 是 XOFF、没有可读的输入框，接管它等于改掉
				// 一个与本特性无关的终端语义。
				//
				// preventDefault 挡的是 macOS 上 Cmd+S 漏给浏览器的「存储页面」对话框；返回 false 让 xterm
				// 不要把这个字节发给 PTY——它由服务端在写库成功之后才转发，从而保证「库里没有 ⇒ 框里还在」。
				event.preventDefault();
				void stashTerminalInputBoxToPromptLibrary({ workspaceId: this.workspaceId, taskId: this.taskId });
				return false;
			}
			if (
				isTerminalInputBoxStashInFlight({ workspaceId: this.workspaceId, taskId: this.taskId }) &&
				event.type === "keydown" &&
				!event.metaKey &&
				!event.altKey
			) {
				event.preventDefault();
				return false;
			}
			return true;
		});
		this.searchAddon.onDidChangeResults((results) => {
			this.notifySearchResults(results);
		});
		this.terminal.onScroll(() => {
			this.refreshScrolledAwayFromLatest();
		});

		if (!isSafari && !isFirefox) {
			// Safari 走 xterm 的 DOM 渲染器：它在 Cmd +/- 缩放时始终清晰（Safari 不改变
			// window.devicePixelRatio，WebGL canvas 缓冲区不会按新 DPR 重新光栅化、文字发虚），
			// 同时也规避了较新 Safari 的 WebGL 渲染破损（xterm.js #5816）。
			// Firefox 同样走 DOM，避免抗指纹保护破坏 WebGL 字形图集、把文字显示成彩色竖线（#4746）。
			try {
				const webglAddon = new WebglAddon();
				webglAddon.onContextLoss(() => {
					webglAddon.dispose();
				});
				this.terminal.loadAddon(webglAddon);
			} catch {
				// Fall back to the default DOM renderer when WebGL is unavailable.
			}
		}

		this.documentVisible = terminalDocumentVisible();
		this.renderingSuspended = !this.documentVisible;
		if (typeof document !== "undefined") {
			document.addEventListener("visibilitychange", this.handleVisibilityChange);
		}
		window.addEventListener("online", this.resumeTerminalRestoreAfterRecoverySignal);
		this.unsubscribeTerminalRestoreRecoverySignals = subscribeToTaskVisualizationBrowserEvents((message) => {
			if (message.type === "stream_reconnected" && message.workspaceId === this.workspaceId)
				this.resumeTerminalRestoreAfterRecoverySignal();
		});
		const peerSeparatorIndex = this.workspaceId.indexOf("~");
		const owningPeerKanbanInstanceId = peerSeparatorIndex > 0 ? this.workspaceId.slice(0, peerSeparatorIndex) : null;
		this.unsubscribePeerKanbanInstanceRecoverySignals = owningPeerKanbanInstanceId
			? subscribeToPeerKanbanInstanceRecovery((event) => {
					if (event.persistentKanbanInstanceId !== owningPeerKanbanInstanceId) return;
					// 4403（权限不足，未达到 act_as_user）仅在权限档位明确升至 act_as_user 时重试，
					// 收到普通 reachable 恢复事件不应盲目重连。
					if (
						this.permanentPeerRejectionActive &&
						this.permanentPeerRejectionCloseCode === PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN &&
						event.kind !== "terminal_permission_granted"
					) {
						return;
					}
					// 若已在握手中则不打断当前新连接。
					const connectingState =
						typeof WebSocket !== "undefined" && typeof WebSocket.CONNECTING === "number"
							? WebSocket.CONNECTING
							: 0;
					if (
						!this.permanentPeerRejectionActive &&
						!this.restoreRetryBudgetExhausted &&
						((this.ioSocket !== null && this.ioSocket.readyState === connectingState) ||
							(this.controlSocket !== null && this.controlSocket.readyState === connectingState))
					) {
						return;
					}
					if (
						this.permanentPeerRejectionActive ||
						this.restoreRetryBudgetExhausted ||
						!this.connectionReady ||
						this.lastError !== null
					) {
						this.retryConnectionNow();
					}
				})
			: () => {};
		// 焦点点进终端也算「回到这个任务」：覆盖标签页一直可见、人离开数小时后回来直接点进终端的情形——
		// 那时既没有新的挂载，也没有可见性变化。
		this.hostElement.addEventListener("focusin", this.handleTerminalFocusIn);

		this.ensureConnected();
	}

	private readonly handleVisibilityChange = (): void => {
		this.setDocumentVisible(terminalDocumentVisible());
	};

	syncBoardVisibility(): void {
		this.handleVisibilityChange();
		if (this.documentVisible) this.requestResize();
	}

	private readonly handleTerminalFocusIn = (): void => {
		this.recordDiscreteVisibleViewerActivity();
		this.staleAgentTerminalSessionAutomaticResumeScheduler.evaluateOnUserOpenSignal();
	};

	private endVisibleOutputMeasurements(): void {
		this.visibleOutputEpoch++;
		this.inputMeasurement = undefined;
	}

	private isTerminalCurrentlyVisiblyMounted(): boolean {
		return this.visibleContainer !== null && this.isMountedContainerVisible && this.documentVisible;
	}

	private recordDiscreteVisibleViewerActivity(): void {
		if (!this.isTerminalCurrentlyVisiblyMounted()) {
			return;
		}
		if (
			this.viewerActivityProtocolSupported &&
			this.sendControlMessage({ type: "declare_viewer_activity", activity: "visible" })
		) {
			this.pendingVisibleViewerActivityNotification = false;
			return;
		}
		this.pendingVisibleViewerActivityNotification = true;
	}

	private flushPendingVisibleViewerActivityIfSupported(): void {
		if (!this.pendingVisibleViewerActivityNotification) {
			return;
		}
		if (!this.isTerminalCurrentlyVisiblyMounted()) {
			this.pendingVisibleViewerActivityNotification = false;
			return;
		}
		if (
			this.viewerActivityProtocolSupported &&
			this.sendControlMessage({ type: "declare_viewer_activity", activity: "visible" })
		) {
			this.pendingVisibleViewerActivityNotification = false;
		}
	}

	// 只有用户此刻真的看着这个终端时才评估自动续跑：可见挂载、标签页可见、已有一份落屏的 restore
	// （快照空不空是资格判据之一），且没有被预热延迟或进行中的「重新同步画面」抑制。
	private isAllowedToEvaluateStaleSessionAutomaticResumeNow(): boolean {
		return (
			this.visibleContainer !== null &&
			this.isMountedContainerVisible &&
			this.documentVisible &&
			this.restoreCompleted &&
			!this.shouldDeferAutomaticSessionResumeUntilVisibleMount &&
			!this.suppressNextStaleSessionAutoResumeTriggeredByViewResync &&
			!this.suppressAutomaticResumeForOutputDemandRecovery
		);
	}

	// 「服务端 mirror 已随旧 runtime 丢失」这条证据必须反映 mirror 的**当前**状态，而不是某一刻的历史结论：
	// 空 restore 之后只要渲染过任何内容——续跑后服务端写进新 mirror 的会话重启完成提示、
	// agent 输出——就说明 mirror 已经有东西了，证据随即作废。否则续跑出来的新活体之后在用户眼前自然退出，
	// 过了冷却再回来，仍会被这份陈旧的空快照当成「mirror 已丢」再拉起一次（refresh 不会再要一份快照来纠正它）。
	// hasRenderedAnyTerminalContent 正是「自最近一次空 restore 以来」的那一位：空快照落屏把它落回 false，
	// 任何输出或非空快照把它置 true。
	private readLatestRestoreSnapshotTrustedAsEvidenceOfServerTerminalMirrorLoss(): boolean {
		return this.latestAppliedRestoreWasEmptyAndNotTriggeredByViewResync && !this.hasRenderedAnyTerminalContent;
	}

	private notifyAutomaticStaleSessionResumePhase(phase: StaleAgentTerminalSessionAutomaticResumePhase | null): void {
		for (const subscriber of this.subscribers) {
			subscriber.onAutomaticStaleSessionResumePhaseChange?.(phase);
		}
	}

	private setDocumentVisible(visible: boolean): void {
		if (this.documentVisible === visible) {
			return;
		}
		this.documentVisible = visible;
		this.renderingSuspended = !visible;
		if (!visible) this.endVisibleOutputMeasurements();
		if (visible) {
			this.recordDiscreteVisibleViewerActivity();
			this.resumeTerminalRestoreAfterRecoverySignal();
		} else {
			this.pendingVisibleViewerActivityNotification = false;
		}
		const resumedUsingOutputDemand = this.updateOutputDemandForVisibility();
		if (visible && this.needsSnapshotResync && !resumedUsingOutputDemand) {
			this.needsSnapshotResync = false;
			// 先武装 awaiting 门控再发请求:恢复快照到达前的实时 chunk 不再写进过期屏幕
			// (见 awaitingRestoreSnapshot 字段注释的竞态说明)。
			this.beginAwaitingRestoreSnapshotGate();
			this.requestSnapshotResync();
		}
		// 标签页切回来 = 用户回到这个任务；切走时还在等停留时长的那一次作废。
		if (visible && !resumedUsingOutputDemand) {
			this.staleAgentTerminalSessionAutomaticResumeScheduler.evaluateOnUserOpenSignal();
		} else {
			this.staleAgentTerminalSessionAutomaticResumeScheduler.cancelPendingVisibleDwell();
		}
	}

	private requestSnapshotResync(): void {
		// We discarded live output while hidden, so the visible terminal is stale. Ask the
		// server for a fresh snapshot (the server-side mirror stays current in real time) to
		// jump straight to the latest screen — no frame-by-frame catch-up. If the control
		// socket is currently closed, the pending reconnect already sends a restore snapshot,
		// so this is a no-op in that case.
		this.sendControlMessage({ type: "request_restore" });
	}

	private beginAwaitingRestoreSnapshotGate(options?: { startTimeoutTimer?: boolean }): void {
		this.cancelPendingOutputAcknowledgement();
		this.discardStalledTerminalWriteQueue();
		this.browserRestoreParseMs = null;
		this.connectionReady = false;
		this.restoreCompleted = false;
		this.clearTerminalTransportConnectionStabilityTimer();
		this.clearAwaitingRestoreSnapshotTimeoutTimer();
		this.awaitingRestoreSnapshot = true;
		if (options?.startTimeoutTimer !== false) {
			this.restoreAttemptStartedAtMs = Date.now();
			this.renewTerminalRestoreProgressDeadline();
		}
	}

	private renewTerminalRestoreProgressDeadline(): void {
		this.clearAwaitingRestoreSnapshotTimeoutTimer();
		const stepTimeoutMs = this.workspaceId.includes("~")
			? PEER_AWAITING_RESTORE_SNAPSHOT_TIMEOUT_MS
			: AWAITING_RESTORE_SNAPSHOT_TIMEOUT_MS;
		const elapsedMs = this.restoreAttemptStartedAtMs > 0 ? Date.now() - this.restoreAttemptStartedAtMs : 0;
		this.awaitingRestoreSnapshotTimeoutTimer = setTimeout(
			() => {
				this.awaitingRestoreSnapshotTimeoutTimer = null;
				this.failTerminalRestoreAndReconnect("终端恢复未取得有效进展，正在重新握手。");
			},
			Math.max(0, Math.min(stepTimeoutMs, TERMINAL_RESTORE_TOTAL_TIMEOUT_MS - elapsedMs)),
		);
	}

	private handleDeterministicPeerTerminalClose(closeEvent: CloseEvent): boolean {
		const code = closeEvent.code;
		if (isPeerTerminalWebSocketPermanentRejectionCloseCode(code)) {
			this.permanentPeerRejectionActive = true;
			this.permanentPeerRejectionCloseCode = code;
			this.clearReconnectTimer();
			this.clearAwaitingRestoreSnapshotTimeoutTimer();
			this.clearTerminalTransportConnectionStabilityTimer();
			this.awaitingRestoreSnapshot = false;
			this.connectionReady = false;
			const previousIo = this.ioSocket;
			const previousControl = this.controlSocket;
			this.ioSocket = null;
			this.controlSocket = null;
			try {
				previousIo?.close(1000, "peer_terminal_rejected");
			} catch {
				// 忽略关闭异常。
			}
			try {
				previousControl?.close(1000, "peer_terminal_rejected");
			} catch {
				// 忽略关闭异常。
			}
			this.lastError = describePeerTerminalWebSocketCloseCode(code, closeEvent.reason);
			this.notifyLastError();
			return true;
		}
		if (isPeerTerminalWebSocketTransientOutageCloseCode(code)) {
			// 对端暂不可达（4502）：保留当前画面并按退避重连，但不消耗三次快照恢复预算。
			this.clearAwaitingRestoreSnapshotTimeoutTimer();
			this.clearTerminalTransportConnectionStabilityTimer();
			this.lastError = describePeerTerminalWebSocketCloseCode(code, closeEvent.reason);
			this.notifyLastError();
			this.reconnectTerminalSocketsUnderRotatedClientId({ preserveReconnectBackoff: true });
			return true;
		}
		return false;
	}

	retryConnectionNow(): void {
		if (this.disposed) return;
		this.permanentPeerRejectionActive = false;
		this.permanentPeerRejectionCloseCode = null;
		this.restoreRetryBudgetExhausted = false;
		this.failedTerminalRestoreAttemptCount = 0;
		this.reconnectAttempt = 0;
		this.clearReconnectTimer();
		this.lastError = null;
		this.notifyLastError();
		if (this.ioSocket || this.controlSocket) {
			this.reconnectTerminalSocketsUnderRotatedClientId({ preserveReconnectBackoff: false });
			return;
		}
		this.ensureConnected();
	}

	private failTerminalRestoreAndReconnect(message: string): void {
		this.failedTerminalRestoreAttemptCount += 1;
		this.restoreRetryBudgetExhausted =
			this.failedTerminalRestoreAttemptCount >= TERMINAL_RESTORE_MAXIMUM_FAILED_ATTEMPTS_PER_EPISODE;
		this.suppressAutomaticResumeForOutputDemandRecovery = true;
		this.lastError = this.restoreRetryBudgetExhausted
			? "终端画面恢复已连续失败三次，保留画面，等待连接恢复、页面重新可见或运行时代际更新后自动重试。"
			: message;
		this.notifyLastError();
		this.reconnectTerminalSocketsUnderRotatedClientId({ preserveReconnectBackoff: true });
	}

	private readonly resumeTerminalRestoreAfterRecoverySignal = (): void => {
		if (this.disposed || !this.restoreRetryBudgetExhausted) return;
		this.restoreRetryBudgetExhausted = false;
		this.failedTerminalRestoreAttemptCount = 0;
		this.reconnectAttempt = 0;
		this.ensureConnected();
	};

	private reportChunkedRestoreProgress(
		receivedChunkCount: number,
		parsedByteLength: number,
		snapshotReceived?: true,
	): void {
		if (
			!this.chunkedRestoreActive ||
			this.restoreRequestSequenceNumber === undefined ||
			!this.outputDemandStreamGenerationId
		)
			return;
		this.sendControlMessage({
			type: "restore_progress",
			streamGenerationId: this.outputDemandStreamGenerationId,
			outputVersion: this.restoreSnapshotOutputVersion,
			restoreRequestSequenceNumber: this.restoreRequestSequenceNumber,
			receivedChunkCount,
			parsedByteLength,
			...(snapshotReceived ? { snapshotReceived } : {}),
		});
	}

	private endAwaitingRestoreSnapshotGate(): void {
		this.awaitingRestoreSnapshot = false;
		this.clearAwaitingRestoreSnapshotTimeoutTimer();
	}

	private clearAwaitingRestoreSnapshotTimeoutTimer(): void {
		if (this.awaitingRestoreSnapshotTimeoutTimer !== null) {
			clearTimeout(this.awaitingRestoreSnapshotTimeoutTimer);
			this.awaitingRestoreSnapshotTimeoutTimer = null;
		}
	}

	// 快照应用完成时按「它自己的到达序号」抬高水位——落屏顺序未必等于到达顺序（写队列可能把更早的一份卡在
	// 后面），故取 max 而非直接赋值，水位只前进不回退。
	private notifyRestoreSnapshotApplied(appliedRestoreSnapshotArrivalSequence: number): void {
		if (appliedRestoreSnapshotArrivalSequence > this.latestAppliedRestoreSnapshotArrivalSequence) {
			this.latestAppliedRestoreSnapshotArrivalSequence = appliedRestoreSnapshotArrivalSequence;
		}
		for (const waiter of [...this.restoreSnapshotApplicationWaiters]) {
			waiter();
		}
	}

	private async waitForRestoreSnapshotApplication(
		restoreSnapshotArrivalSequenceBeforeWait: number,
		deadlineMs: number,
	): Promise<boolean> {
		if (this.latestAppliedRestoreSnapshotArrivalSequence > restoreSnapshotArrivalSequenceBeforeWait) {
			return true;
		}
		return await new Promise<boolean>((resolve) => {
			let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
			const waiter = (): void => {
				// 只有「到达序号晚于本次等待起点」的快照才算数：更早在途、此刻才落屏的那份顶替不了，继续等。
				if (this.latestAppliedRestoreSnapshotArrivalSequence <= restoreSnapshotArrivalSequenceBeforeWait) {
					return;
				}
				if (deadlineTimer !== null) {
					clearTimeout(deadlineTimer);
					deadlineTimer = null;
				}
				this.restoreSnapshotApplicationWaiters.delete(waiter);
				resolve(true);
			};
			this.restoreSnapshotApplicationWaiters.add(waiter);
			deadlineTimer = setTimeout(() => {
				deadlineTimer = null;
				this.restoreSnapshotApplicationWaiters.delete(waiter);
				resolve(false);
			}, deadlineMs);
		});
	}

	// 丢掉卡住的写队列。applyRestore 的第一句就是 await 这条链，而链上任何一次 terminal.write 的回调没被
	// 触发就会让它永久悬着——恢复快照于是永远排在一条死队列后面，画面再也不会更新。
	//
	// 换掉队尾指针只是把新写入接到一条干净的链上，**取消不了**旧链：旧链上每个 link 都已经作为前驱的
	// then 回调注册好了，前驱的 write 回调一旦迟到触发（卡死最常见的成因就是「渲染只是被节流、后来还是
	// 回来了」），整条旧链会照常排空。所以这里必须同时推进代次，让旧链上的 link 在自己的执行体里认出
	// 「我已经被丢弃了」——否则那些陈旧字节会插进 sliceRestoreSnapshotForIncrementalWrite 按固定字符数
	// 硬切出来的快照分片之间，把跨片的 ANSI 序列截断成重影或乱码。
	private discardStalledTerminalWriteQueue(): void {
		this.pendingLiveWrites = null;
		this.endVisibleOutputMeasurements();
		this.terminalWriteQueue = Promise.resolve();
		this.discardedTerminalWriteQueueGeneration += 1;
		this.terminalRestoreGeneration += 1;
		this.slowFlushLogged = false;
	}

	private isCurrentTerminalRestore(restoreIdentity: TerminalRestoreIdentity): boolean {
		return (
			!this.disposed &&
			restoreIdentity.terminalRestoreGeneration === this.terminalRestoreGeneration &&
			restoreIdentity.clientId === this.clientId &&
			restoreIdentity.ioSocket === this.ioSocket &&
			restoreIdentity.controlSocket === this.controlSocket
		);
	}

	// 换一个 clientId 重连两条 socket。服务端按 clientId 存 viewerState，所以「同一个 clientId 重连」拿回的
	// 还是那条僵死条目；换 id 才等于要一份干净的 viewer。旧条目在两条 socket 关闭后被服务端
	// cleanupViewerStateIfUnused 回收，顺带从 backpressuredViewerIds 里摘掉——如果共享 PTY 正是被这一个
	// 慢 viewer 单独按住的，这一下也把 PTY 放开了。
	//
	// 先把字段置空再 close：两条 socket 的**每一个**事件处理器（onopen / onmessage / onerror / onclose）以及
	// applyRestore 的 then/catch 续体，都以 `this.xxxSocket !== socket` 作为「我已经不是当前连接」的判据，先
	// 置空即让它们静默退出，不会反过来把新连接的状态清掉、也不会再排一次 scheduleReconnect 与这里的
	// ensureConnected 抢。onmessage 上那道守卫和 onclose 上的一样是必需的：close() 只是发起关闭握手，此前
	// 已入队的 message 事件仍会派发（服务端 restore 迟到，本就是走到这个升级分支的条件本身）。
	private reconnectTerminalSocketsUnderRotatedClientId({
		preserveReconnectBackoff = false,
	}: {
		preserveReconnectBackoff?: boolean;
	} = {}): void {
		if (this.disposed) {
			return;
		}
		this.cancelPendingOutputAcknowledgement();
		this.clientId = generateTerminalClientId();
		this.discardStalledTerminalWriteQueue();
		this.endAwaitingRestoreSnapshotGate();
		this.needsSnapshotResync = false;
		const stalledIoSocket = this.ioSocket;
		const stalledControlSocket = this.controlSocket;
		this.ioSocket = null;
		this.controlSocket = null;
		this.connectionReady = false;
		this.restoreCompleted = false;
		this.lastSentResizeMessage = null;
		this.pendingChunkedRestore = null;
		this.restoreAttemptStartedAtMs = 0;
		this.outputDemandPaused = false;
		this.restoreRequestSequenceNumber = undefined;
		this.restoreFailureCountBeforeCompletion = null;
		this.hasReceivedRestoreSnapshotForCurrentViewer = false;
		this.outputTextDecoder = new TextDecoder();
		for (const stalledSocket of [stalledIoSocket, stalledControlSocket]) {
			try {
				stalledSocket?.close(1000, "Resyncing terminal view.");
			} catch {
				// 关不掉就让它自己超时；重要的是本实例已经不再认它。
			}
		}
		this.clearReconnectTimer();
		this.clearTerminalTransportConnectionStabilityTimer();
		if (this.restoreRetryBudgetExhausted) return;
		if (preserveReconnectBackoff) {
			this.scheduleReconnect();
		} else {
			this.reconnectAttempt = 0;
			this.ensureConnected();
		}
	}

	private notifyLastError(): void {
		for (const subscriber of this.subscribers) {
			subscriber.onLastError?.(this.lastError);
		}
	}

	private notifySummary(summary: RuntimeTaskSessionSummary): void {
		this.latestSummary = summary;
		for (const subscriber of this.subscribers) {
			subscriber.onSummary?.(summary);
		}
	}

	private notifyOutputText(text: string, parsedWriteSequence?: number): void {
		this.markTerminalContentPresent();
		for (const subscriber of this.subscribers) {
			subscriber.onOutputText?.(text, parsedWriteSequence);
		}
	}

	// 跟随「屏幕上此刻是否真的有内容」的双向标志，而非一次性闸门：运行时 redeploy 时两条 socket 只是关闭
	// 重连（scheduleReconnect → ensureConnected 都作用在同一个实例上，dispose 只由关面板/换任务/LRU 回收触发），
	// 所以「此前渲染过内容的终端」会活着看到 applyRestore 的 reset + 空快照——不落回 false 的话，屏幕已被清成
	// 白板而空态卡片却不显示。只在值真的变化时通知订阅者，避免每次 restore 都刷一遍。
	private setHasRenderedAnyTerminalContent(nextHasRenderedAnyTerminalContent: boolean): void {
		if (this.hasRenderedAnyTerminalContent === nextHasRenderedAnyTerminalContent) {
			return;
		}
		this.hasRenderedAnyTerminalContent = nextHasRenderedAnyTerminalContent;
		for (const subscriber of this.subscribers) {
			subscriber.onTerminalContentPresenceChange?.(nextHasRenderedAnyTerminalContent);
		}
	}

	private markTerminalContentPresent(): void {
		this.setHasRenderedAnyTerminalContent(true);
	}

	private notifyConnectionReady(): void {
		if (
			this.connectionReady ||
			this.ioSocket?.readyState !== WebSocket.OPEN ||
			this.controlSocket?.readyState !== WebSocket.OPEN ||
			!this.restoreCompleted
		) {
			return;
		}
		// 新 IO 打开才证明服务端已替换旧出口，此前不能让快照之后的输出流向正在关闭的旧 IO。
		this.endAwaitingRestoreSnapshotGate();
		this.restoreFailureCountBeforeCompletion =
			this.restoreRequestSequenceNumber === undefined
				? null
				: {
						restoreRequestSequenceNumber: this.restoreRequestSequenceNumber,
						count: this.failedTerminalRestoreAttemptCount,
					};
		this.sendControlMessage({
			type: "restore_complete",
			...(this.chunkedRestoreActive
				? {
						streamGenerationId: this.outputDemandStreamGenerationId,
						outputVersion: this.restoreSnapshotOutputVersion,
						...(this.browserRestoreParseMs === null ? {} : { browserParseMs: this.browserRestoreParseMs }),
					}
				: {}),
			...(this.restoreRequestSequenceNumber === undefined
				? {}
				: { restoreRequestSequenceNumber: this.restoreRequestSequenceNumber }),
		});
		this.updateOutputDemandForVisibility();
		this.connectionReady = true;
		this.failedTerminalRestoreAttemptCount = 0;
		void recoverPendingTerminalInputBoxStash({ workspaceId: this.workspaceId, taskId: this.taskId });
		this.clearReconnectTimer();
		this.lastError = null;
		this.notifyLastError();
		this.terminalTransportConnectionStabilityTimer = window.setTimeout(() => {
			this.terminalTransportConnectionStabilityTimer = null;
			this.reconnectAttempt = 0;
		}, TERMINAL_TRANSPORT_CONNECTION_STABILITY_BEFORE_RETRY_RESET_MS);
		for (const subscriber of this.subscribers) {
			subscriber.onConnectionReady?.(this.taskId);
		}
	}

	private copyTerminalSelectionToSystemClipboard(): void {
		const selectedText = this.terminal.getSelection();
		if (navigator.clipboard?.writeText) {
			void navigator.clipboard.writeText(selectedText).catch(() => {
				// Ignore clipboard failures.
			});
			return;
		}
		// 非安全上下文（经局域网 / tailnet 的 http 访问）没有 Clipboard API：在这次按键手势里同步触发原生 copy。
		// 焦点就在 xterm 的 textarea 上，copy 事件冒泡到 xterm 自己的 copy 监听，由它把选区写进 clipboardData。
		// 刻意不借隐藏 textarea：焦点移出终端会向开了焦点上报的 agent 发 `\e[O` / `\e[I`。
		try {
			document.execCommand("copy");
		} catch {
			// Ignore clipboard failures.
		}
	}

	private notifySearchOpenRequested(): void {
		for (const subscriber of this.subscribers) {
			subscriber.onSearchOpenRequested?.();
		}
	}

	private notifySearchResults(results: TerminalSearchResultState): void {
		for (const subscriber of this.subscribers) {
			subscriber.onSearchResults?.(results);
		}
	}

	// 复用写入路径的贴底判据（shouldKeepScrolledToBottom）的反面，两处保持同一个阈值语义：
	// 写入侧用它决定「要不要跟随输出」，这里用它决定「要不要提示用户跳回最新」。
	private refreshScrolledAwayFromLatest(): void {
		const nextScrolledAwayFromLatest = !this.shouldKeepScrolledToBottom();
		if (nextScrolledAwayFromLatest === this.scrolledAwayFromLatest) {
			return;
		}
		this.scrolledAwayFromLatest = nextScrolledAwayFromLatest;
		if (nextScrolledAwayFromLatest) this.pendingScrollToBottomAnimationFrameRestoreGeneration = null;
		for (const subscriber of this.subscribers) {
			subscriber.onScrolledAwayFromLatestChange?.(nextScrolledAwayFromLatest);
		}
	}

	private clearReconnectTimer(): void {
		if (this.reconnectTimer !== null) {
			window.clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
	}

	private scheduleReconnect(): void {
		if (this.disposed || this.reconnectTimer !== null) {
			return;
		}
		const delay = Math.min(
			TERMINAL_RECONNECT_INITIAL_DELAY_MS * 2 ** this.reconnectAttempt,
			TERMINAL_RECONNECT_MAX_DELAY_MS,
		);
		this.reconnectAttempt += 1;
		this.reconnectTimer = window.setTimeout(() => {
			this.reconnectTimer = null;
			this.ensureConnected();
			if (!this.disposed && (!this.ioSocket || !this.controlSocket)) {
				this.scheduleReconnect();
			}
		}, delay);
	}

	private clearTerminalTransportConnectionStabilityTimer(): void {
		if (this.terminalTransportConnectionStabilityTimer !== null) {
			window.clearTimeout(this.terminalTransportConnectionStabilityTimer);
			this.terminalTransportConnectionStabilityTimer = null;
		}
	}

	private sendControlMessage(message: RuntimeTerminalWsClientMessage): boolean {
		if (!this.controlSocket || this.controlSocket.readyState !== WebSocket.OPEN) {
			return false;
		}
		this.controlSocket.send(JSON.stringify(message));
		return true;
	}

	setInputDisabled(disabled: boolean): void {
		this.inputDisabled = disabled;
	}

	private canSendTerminalInputToCurrentSession(): boolean {
		if (
			this.inputDisabled ||
			this.shouldDeferAutomaticSessionResumeUntilVisibleMount ||
			!this.ioSocket ||
			this.ioSocket.readyState !== WebSocket.OPEN
		) {
			return false;
		}
		if (this.latestSummary?.pid === null) {
			const { liveness } = resolveSessionFacets(this.latestSummary);
			if (liveness === "none" || liveness === "exited" || liveness === "failed" || liveness === "interrupted") {
				return false;
			}
		}
		return true;
	}

	private sendIoData(data: string | Uint8Array): boolean {
		if (!this.canSendTerminalInputToCurrentSession() || !this.ioSocket) {
			return false;
		}
		this.ioSocket.send(data);
		return true;
	}

	private cancelPendingOutputAcknowledgement(): void {
		if (this.outputAcknowledgementTimer !== null) clearTimeout(this.outputAcknowledgementTimer);
		this.outputAcknowledgementTimer = null;
		this.pendingOutputAcknowledgement = null;
	}

	private flushProcessedOutputAcknowledgement(): void {
		const pending = this.pendingOutputAcknowledgement;
		this.cancelPendingOutputAcknowledgement();
		if (
			!this.disposed &&
			pending &&
			this.ioSocket === pending.ioSocket &&
			this.controlSocket === pending.controlSocket
		) {
			this.sendControlMessage({
				type: "output_ack",
				bytes: pending.bytes,
				...(pending.streamGenerationId === undefined || pending.restoreRequestSequenceNumber === undefined
					? {}
					: {
							streamGenerationId: pending.streamGenerationId,
							restoreRequestSequenceNumber: pending.restoreRequestSequenceNumber,
						}),
			});
		}
	}

	private acknowledgeProcessedOutput(
		bytes: number,
		ioSocket = this.ioSocket,
		controlSocket = this.controlSocket,
	): void {
		if (
			this.disposed ||
			bytes <= 0 ||
			!ioSocket ||
			!controlSocket ||
			this.ioSocket !== ioSocket ||
			this.controlSocket !== controlSocket
		)
			return;
		if (
			this.pendingOutputAcknowledgement &&
			(this.pendingOutputAcknowledgement.ioSocket !== ioSocket ||
				this.pendingOutputAcknowledgement.controlSocket !== controlSocket)
		)
			this.cancelPendingOutputAcknowledgement();
		this.pendingOutputAcknowledgement ??= {
			bytes: 0,
			ioSocket,
			controlSocket,
			streamGenerationId: this.outputDemandStreamGenerationId,
			restoreRequestSequenceNumber: this.restoreRequestSequenceNumber,
		};
		this.pendingOutputAcknowledgement.bytes += bytes;
		if (this.pendingOutputAcknowledgement.bytes >= OUTPUT_ACKNOWLEDGEMENT_BATCH_MAXIMUM_BYTES) {
			this.flushProcessedOutputAcknowledgement();
		} else {
			this.outputAcknowledgementTimer ??= setTimeout(
				() => this.flushProcessedOutputAcknowledgement(),
				OUTPUT_ACKNOWLEDGEMENT_BATCH_MAXIMUM_DELAY_MS,
			);
		}
	}

	private enqueueTerminalWrite(
		data: string | Uint8Array,
		options: {
			ackBytes?: number;
			notifyText?: string | null;
			keepScrolledToBottom?: boolean;
			restoreIdentity?: TerminalRestoreIdentity;
		} = {},
	): Promise<void> {
		const ackBytes = options.ackBytes ?? 0;
		const notifyText = options.notifyText ?? null;
		const writeSequence = notifyText ? ++this.outputWriteSequence : undefined;
		const enqueuedAt = performance.now();
		const generationAtEnqueue = this.discardedTerminalWriteQueueGeneration;
		const visibleEpoch = this.visibleOutputEpoch;
		const finishParse =
			ackBytes > 0 && this.isTerminalCurrentlyVisiblyMounted()
				? startBrowserMeasurement("terminal.outputToParsed")
				: undefined;
		const stream = this.outputDemandStreamGenerationId;
		const restoreSequence = this.restoreRequestSequenceNumber;
		const controlSocketAtEnqueue = this.controlSocket;
		const ioSocketAtEnqueue = this.ioSocket;
		const isWriteCurrent = (): boolean =>
			!this.disposed &&
			generationAtEnqueue === this.discardedTerminalWriteQueueGeneration &&
			(!options.restoreIdentity || this.isCurrentTerminalRestore(options.restoreIdentity));
		const acknowledgeOutput = (): void => {
			// IO 替换会重建服务端背压记账；旧输出的 ACK 不能扣减新 IO 的未确认字节。
			if (
				ackBytes > 0 &&
				stream === this.outputDemandStreamGenerationId &&
				restoreSequence === this.restoreRequestSequenceNumber &&
				this.controlSocket === controlSocketAtEnqueue &&
				this.ioSocket === ioSocketAtEnqueue
			) {
				this.acknowledgeProcessedOutput(ackBytes, ioSocketAtEnqueue, controlSocketAtEnqueue);
			}
		};
		const write = () =>
			new Promise<void>((resolve) => {
				if (this.disposed) {
					resolve();
					return;
				}
				if (!isWriteCurrent()) {
					// 淘汰的旧链不得补写；IO 尚未替换时仍须结清原连接的背压。
					acknowledgeOutput();
					resolve();
					return;
				}
				const shouldKeepScrolledToBottom =
					options.keepScrolledToBottom === false ? false : this.shouldKeepScrolledToBottom();
				this.terminal.write(data, () => {
					acknowledgeOutput();
					if (!isWriteCurrent()) {
						resolve();
						return;
					}
					if (visibleEpoch === this.visibleOutputEpoch) finishParse?.();
					const elapsed = performance.now() - enqueuedAt;
					if (elapsed > VIEWER_QUEUE_STALL_MS) {
						if (!this.slowFlushLogged) {
							console.warn(`[tui-freeze] viewer-queue taskId=${this.taskId} elapsedMs=${Math.round(elapsed)}`);
							this.slowFlushLogged = true;
						}
					} else if (this.slowFlushLogged) {
						this.slowFlushLogged = false;
					}
					if (notifyText) {
						this.notifyOutputText(notifyText, writeSequence);
					}
					// 同一批写入可能跨多个解析时间片，期间用户上滚应立即停止跟随。
					if (!this.scrolledAwayFromLatest) this.keepScrolledToBottom(shouldKeepScrolledToBottom);
					resolve();
				});
			});
		// 只追加到尚未执行的实时队尾。reset、clear、快照及系统消息都替换队尾，不能跨越。
		const pending = this.pendingLiveWrites;
		if (
			ackBytes > 0 &&
			pending?.tail === this.terminalWriteQueue &&
			pending.bytes + ackBytes <= LIVE_WRITE_BATCH_BYTES &&
			pending.writes.length < LIVE_WRITE_BATCH_FRAMES
		) {
			pending.writes.push(write);
			pending.bytes += ackBytes;
			return pending.tail;
		}
		const previous = this.terminalWriteQueue.catch(() => undefined);
		if (ackBytes === 0) {
			this.terminalWriteQueue = previous.then(write);
		} else {
			const writes = [write];
			const tail = previous.then(async () => {
				if (this.pendingLiveWrites?.writes === writes) this.pendingLiveWrites = null;
				if (writes.length === 1) await write();
				else await Promise.allSettled(writes.map((start) => start()));
			});
			this.pendingLiveWrites = { tail, bytes: ackBytes, writes };
			this.terminalWriteQueue = tail;
		}
		return this.terminalWriteQueue;
	}

	private async applyRestore(
		snapshot: string,
		cols: number | null | undefined,
		rows: number | null | undefined,
		restoreIdentity: TerminalRestoreIdentity,
	): Promise<boolean> {
		const shouldKeepScrolledToBottom = this.shouldKeepScrolledToBottom();
		await this.terminalWriteQueue.catch(() => undefined);
		// 等写队列期间可能已完成新恢复；清屏前就必须淘汰旧恢复，完成回调里的守卫来不及。
		if (!this.isCurrentTerminalRestore(restoreIdentity)) {
			return false;
		}
		// CAN 终止旧的半截控制序列，RIS 在 xterm 原生解析队列中排在未解析旧字节之后完成重置。
		await this.enqueueTerminalWrite("\x18\x1bc", { keepScrolledToBottom: false, restoreIdentity });
		if (!this.isCurrentTerminalRestore(restoreIdentity)) {
			return false;
		}
		if (cols && rows && (this.terminal.cols !== cols || this.terminal.rows !== rows)) {
			this.terminal.resize(cols, rows);
		}
		if (!snapshot) {
			// 空快照 = 服务端 mirror 已随运行时重启丢失：上面的 RIS 刚把 xterm 清成白板，屏幕上确实
			// 一无所有，标志必须跟着落回 false，「会话已随运行时结束」的空态卡片才会出现。
			this.setHasRenderedAnyTerminalContent(false);
			this.keepScrolledToBottom(shouldKeepScrolledToBottom);
			return true;
		}
		this.markTerminalContentPresent();
		// 快照分片写入:整段写会让 xterm 在一次 write 里同步解析数 MB(其 12ms 时间预算只在
		// chunk 之间生效),页面冻结且 restore_complete 被推迟。切片后写队列逐段解析,主线程
		// 在片间保持可响应。滚动定位保持在全部写完之后。
		let parsedByteLength = 0;
		for (const snapshotSlice of sliceRestoreSnapshotForIncrementalWrite(snapshot)) {
			await this.enqueueTerminalWrite(snapshotSlice, {
				keepScrolledToBottom: false,
				restoreIdentity,
			});
			if (!this.isCurrentTerminalRestore(restoreIdentity)) return false;
			parsedByteLength += new TextEncoder().encode(snapshotSlice).byteLength;
			this.renewTerminalRestoreProgressDeadline();
			this.reportChunkedRestoreProgress(this.completedRestoreChunkCount, parsedByteLength);
		}
		if (!this.isCurrentTerminalRestore(restoreIdentity)) {
			return false;
		}
		this.keepScrolledToBottom(shouldKeepScrolledToBottom);
		return true;
	}

	private getRenderedPixelSize(): { pixelWidth?: number; pixelHeight?: number } {
		const screenElement = this.terminal.element?.querySelector<HTMLElement>(".xterm-screen");
		if (!screenElement) {
			return {};
		}
		const bounds = screenElement.getBoundingClientRect();
		const pixelWidth = Math.round(bounds.width);
		const pixelHeight = Math.round(bounds.height);
		return {
			pixelWidth: pixelWidth > 0 ? pixelWidth : undefined,
			pixelHeight: pixelHeight > 0 ? pixelHeight : undefined,
		};
	}

	private requestResize(): void {
		// 隐藏挂载仍有容器；尺寸观察、socket 打开与 restore 回调都不得因此调整活 PTY。
		if (!boardVisible || !this.visibleContainer || !this.isMountedContainerVisible) {
			return;
		}
		// 手机页签用 display:none 保留挂载；此时百分比样式不能作为可用尺寸，保留最后可见几何。
		const containerBounds = this.visibleContainer.getBoundingClientRect();
		if (containerBounds.width <= 0 || containerBounds.height <= 0) {
			return;
		}
		const proposedDimensions = this.fitAddon.proposeDimensions();
		const nextCols =
			proposedDimensions && Number.isFinite(proposedDimensions.cols)
				? Math.max(1, Math.floor(proposedDimensions.cols))
				: this.terminal.cols;
		// 行数与列数一样如实跟随可视高度。手机 Focus View 会随 visualViewport 收缩避开软键盘，
		// 折叠区域也会改变可用高度；这些尺寸变化必须正常传到 PTY，不能固定首次行数，否则 TUI
		// 的输入或选择区会落在被裁掉且不属于 scrollback 的底部。旧版 inline 全量重印问题已随
		// Codex 恢复原生 alternate screen 解决，不应以锁定行数规避 resize。
		const nextRows =
			proposedDimensions && Number.isFinite(proposedDimensions.rows)
				? Math.max(1, Math.floor(proposedDimensions.rows))
				: this.terminal.rows;
		if (nextCols !== this.terminal.cols || nextRows !== this.terminal.rows) {
			this.terminal.resize(nextCols, nextRows);
		}
		const renderedPixelSize = this.getRenderedPixelSize();
		reportTerminalGeometry(this.taskId, {
			cols: this.terminal.cols,
			rows: this.terminal.rows,
		});
		const resizeMessage: RuntimeTerminalWsResizeMessage = {
			type: "resize",
			cols: this.terminal.cols,
			rows: this.terminal.rows,
			pixelWidth: renderedPixelSize.pixelWidth,
			pixelHeight: renderedPixelSize.pixelHeight,
		};
		if (this.lastSentResizeMessage && resizeMessagesEqual(this.lastSentResizeMessage, resizeMessage)) {
			return;
		}
		if (this.sendControlMessage(resizeMessage)) {
			this.lastSentResizeMessage = resizeMessage;
		}
	}

	private shouldKeepScrolledToBottom(): boolean {
		const buffer = this.terminal.buffer.active;
		return buffer.baseY - buffer.viewportY <= 1;
	}

	private keepScrolledToBottom(shouldKeepScrolledToBottom: boolean): void {
		if (!shouldKeepScrolledToBottom) {
			return;
		}
		// 连续输出在同一帧只滚动一次，保留最后一次请求所属的恢复代次。
		const hasPendingScrollToBottomAnimationFrame = this.pendingScrollToBottomAnimationFrameRestoreGeneration !== null;
		this.pendingScrollToBottomAnimationFrameRestoreGeneration = this.terminalRestoreGeneration;
		if (hasPendingScrollToBottomAnimationFrame) {
			return;
		}
		window.requestAnimationFrame(() => {
			const restoreGenerationBeforeScheduledScroll = this.pendingScrollToBottomAnimationFrameRestoreGeneration;
			this.pendingScrollToBottomAnimationFrameRestoreGeneration = null;
			if (this.disposed || restoreGenerationBeforeScheduledScroll !== this.terminalRestoreGeneration) {
				return;
			}
			this.terminal.scrollToBottom();
		});
	}

	private connectIo(): void {
		if (this.ioSocket) {
			return;
		}
		const ioSocket = new WebSocket(getTerminalIoWebSocketUrl(this.taskId, this.workspaceId, this.clientId));
		ioSocket.binaryType = "arraybuffer";
		ioSocket.addEventListener("message", (event) => {
			if (this.disposed || this.ioSocket !== ioSocket) {
				return;
			}
			const writeData = getTerminalSocketWriteData(event.data);
			if (!writeData) {
				return;
			}
			const ackBytes = getTerminalSocketChunkByteLength(event.data);
			this.outputDemandOutputVersion = -1;
			// Decode every chunk regardless of visibility so the streaming TextDecoder and
			// activity notifications stay consistent across the hidden window.
			const decoded = decodeTerminalSocketChunk(this.outputTextDecoder, event.data);
			if (this.renderingSuspended) {
				// Tab is hidden: skip the xterm write (the renderer is paused, so it would
				// only build a backlog). Ack immediately to keep the agent's PTY flowing,
				// keep activity notifications alive, and remember to resync on return.
				// 已声明 paused_output 时服务端会清零该观看者的未确认字节并停止转发。
				// 这些迟到帧属于递增前的恢复序号，不能在新序号下确认。
				if (!this.outputDemandPaused) {
					this.acknowledgeProcessedOutput(ackBytes);
				}
				if (decoded) {
					this.notifyOutputText(decoded);
				}
				this.needsSnapshotResync = true;
				return;
			}
			if (this.awaitingRestoreSnapshot) {
				// 标签页已回归可见、恢复快照在途:这段实时 chunk 属于「将被快照整段覆盖」的
				// 过期窗口——ack + 丢弃,但**不**置 needsSnapshotResync(快照本就在途,置位会
				// 自触发下一轮 request_restore 死循环)。丢弃无损,见 awaitingRestoreSnapshot 注释。
				this.acknowledgeProcessedOutput(ackBytes);
				if (decoded) {
					this.notifyOutputText(decoded);
				}
				return;
			}
			const input = this.inputMeasurement;
			this.inputMeasurement = undefined;
			if (
				input &&
				this.isTerminalCurrentlyVisiblyMounted() &&
				performance.now() - input.started <= VIEWER_INPUT_WINDOW_MS
			)
				input.finish();
			void this.enqueueTerminalWrite(writeData, {
				ackBytes,
				notifyText: decoded || null,
			});
		});
		this.ioSocket = ioSocket;
		ioSocket.onopen = () => {
			if (this.disposed || this.ioSocket !== ioSocket) {
				return;
			}
			if (this.restoreCompleted && this.visibleContainer) {
				this.requestResize();
			}
			if (this.restoreCompleted) {
				this.notifyConnectionReady();
			}
		};
		ioSocket.onerror = () => {
			if (this.disposed || this.ioSocket !== ioSocket) {
				return;
			}
			this.clearTerminalTransportConnectionStabilityTimer();
			this.lastError = "Terminal stream failed.";
			this.notifyLastError();
		};
		ioSocket.onclose = (closeEvent) => {
			if (this.disposed || this.ioSocket !== ioSocket) {
				return;
			}
			if (this.handleDeterministicPeerTerminalClose(closeEvent)) {
				return;
			}
			if (this.awaitingRestoreSnapshot && !isWebSocketClosedBecauseKanbanRuntimeIsHotRestarting(closeEvent)) {
				this.failTerminalRestoreAndReconnect("终端恢复连接中断，正在重新握手。");
				return;
			}
			// 热重启：agent 还在跑，新 runtime 几秒内就回来——如实说明，并从最短退避开始重连。
			if (isWebSocketClosedBecauseKanbanRuntimeIsHotRestarting(closeEvent)) {
				this.lastError = KANBAN_RUNTIME_HOT_RESTART_RECONNECTING_MESSAGE;
				this.reconnectAttempt = 0;
			} else {
				this.lastError = "Terminal stream closed. Reconnecting...";
			}
			this.notifyLastError();
			this.reconnectTerminalSocketsUnderRotatedClientId({ preserveReconnectBackoff: true });
		};
	}

	private connectControl(): void {
		if (this.controlSocket) {
			return;
		}
		const controlSocket = new WebSocket(getTerminalControlWebSocketUrl(this.taskId, this.workspaceId, this.clientId));
		this.controlSocket = controlSocket;
		this.viewerActivityProtocolSupported = false;
		// 建连握手阶段只武装门控不启动快照超时计时，待 controlSocket.onopen 后再开始计算快照等待时间，
		// 避免跨机握手耗时提前触发 5s 快照恢复超时。
		if (!this.awaitingRestoreSnapshot) this.beginAwaitingRestoreSnapshotGate({ startTimeoutTimer: false });
		this.lastSentResizeMessage = null;
		controlSocket.onopen = () => {
			if (this.disposed || this.controlSocket !== controlSocket) {
				return;
			}
			if (this.awaitingRestoreSnapshot) {
				this.restoreAttemptStartedAtMs = Date.now();
				this.renewTerminalRestoreProgressDeadline();
			}
			this.notifyConnectionReady();
		};
		controlSocket.onmessage = (event) => {
			// 与 onopen / onerror / onclose 同源的守卫，必须在解析帧之前：升级重连
			// （reconnectTerminalSocketsUnderRotatedClientId）先把 this.controlSocket 置空再 close()，而 close()
			// 只是发起关闭握手——此前已入队的 message 事件仍会照常派发。旧连接上迟到的一帧 restore 若不挡下，
			// 会拆掉刚为新连接武装好的恢复门控、把 restoreCompleted 永久压回 false（它自己的 .then() 又被下面
			// 那道同款守卫挡住，再也没人把它置回 true），并用陈旧快照盖掉刚重画好的画面。
			if (this.disposed || this.controlSocket !== controlSocket) {
				return;
			}
			let payload: RuntimeTerminalWsServerMessage;
			try {
				payload = JSON.parse(String(event.data)) as RuntimeTerminalWsServerMessage;
			} catch {
				// Ignore malformed control frames.
				return;
			}

			if (payload.type === "output_demand_state") {
				// 免快照重显不发 restore_begin。暂停已经把服务端序号加一；只在序号前进时改用新序号，
				// 并取消尚未发出的旧批次，避免旧输出记入新账。相同或更旧的序号保持隔离。
				if (
					(payload.demand === "paused_output" || payload.demand === "continuous_output") &&
					payload.restoreRequestSequenceNumber !== undefined &&
					(this.restoreRequestSequenceNumber === undefined ||
						payload.restoreRequestSequenceNumber > this.restoreRequestSequenceNumber)
				) {
					this.cancelPendingOutputAcknowledgement();
					this.pendingLiveWrites = null;
					this.endVisibleOutputMeasurements();
					this.restoreRequestSequenceNumber = payload.restoreRequestSequenceNumber;
				}
				if (payload.demand === "continuous_output" && this.awaitingRestoreSnapshot) {
					this.endAwaitingRestoreSnapshotGate();
					this.needsSnapshotResync = false;
					this.restoreCompleted = true;
					this.notifyConnectionReady();
					this.suppressAutomaticResumeForOutputDemandRecovery = false;
				}
				return;
			}
			let browserParseStartedAt: number | null = null;
			if (payload.type === "restore_begin") {
				const parsed = runtimeTerminalWsRestoreBeginMessageSchema.safeParse(payload);
				if (!parsed.success) {
					this.failTerminalRestoreAndReconnect("终端恢复起始帧无效。");
					return;
				}
				const begin = parsed.data;
				if (
					this.outputDemandStreamGenerationId === begin.streamGenerationId &&
					this.restoreRequestSequenceNumber !== undefined &&
					begin.restoreRequestSequenceNumber <= this.restoreRequestSequenceNumber
				)
					return;
				this.beginAwaitingRestoreSnapshotGate();
				this.chunkedRestoreActive = true;
				this.outputDemandSupported = true;
				this.viewerActivityProtocolSupported = begin.viewerActivityProtocolVersion === 1;
				this.flushPendingVisibleViewerActivityIfSupported();
				this.outputDemandStreamGenerationId = begin.streamGenerationId;
				this.outputDemandOutputVersion = -1;
				this.restoreSnapshotOutputVersion = begin.outputVersion;
				this.restoreRequestSequenceNumber = begin.restoreRequestSequenceNumber;
				this.pendingChunkedRestore = { begin, snapshotParts: [], receivedByteLength: 0 };
				this.outputDemandPaused = false;
				this.updateOutputDemandForVisibility();
				return;
			}
			if (payload.type === "restore_chunk" || payload.type === "restore_end") {
				const pending = this.pendingChunkedRestore;
				if (!pending) return;
				if (
					payload.streamGenerationId !== pending.begin.streamGenerationId ||
					payload.outputVersion !== pending.begin.outputVersion ||
					payload.restoreRequestSequenceNumber !== pending.begin.restoreRequestSequenceNumber
				)
					return;
				if (payload.type === "restore_chunk") {
					const parsed = runtimeTerminalWsRestoreChunkMessageSchema.safeParse(payload);
					if (!parsed.success || parsed.data.chunkSequenceNumber !== pending.snapshotParts.length) {
						this.failTerminalRestoreAndReconnect("终端恢复分片缺失或顺序无效。");
						return;
					}
					const byteLength = new TextEncoder().encode(parsed.data.snapshotPart).byteLength;
					if (
						byteLength > 64 * 1024 ||
						pending.receivedByteLength + byteLength > pending.begin.snapshotByteLength
					) {
						this.failTerminalRestoreAndReconnect("终端恢复分片超过字节上限。");
						return;
					}
					pending.snapshotParts.push(parsed.data.snapshotPart);
					pending.receivedByteLength += byteLength;
					this.renewTerminalRestoreProgressDeadline();
					this.reportChunkedRestoreProgress(pending.snapshotParts.length, 0);
					return;
				}
				const parsed = runtimeTerminalWsRestoreEndMessageSchema.safeParse(payload);
				if (
					!parsed.success ||
					parsed.data.chunkCount !== pending.snapshotParts.length ||
					pending.receivedByteLength !== pending.begin.snapshotByteLength
				) {
					this.failTerminalRestoreAndReconnect("终端恢复快照不完整。");
					return;
				}
				// 回执先于正文拼接，让服务端能区分传输和浏览器回放。计数未增加时不会续期。
				this.reportChunkedRestoreProgress(pending.snapshotParts.length, 0, true);
				browserParseStartedAt = performance.now();
				this.completedRestoreChunkCount = pending.snapshotParts.length;
				this.pendingChunkedRestore = null;
				payload = { ...pending.begin, type: "restore", snapshot: pending.snapshotParts.join("") };
			}
			if (payload.type === "restore") {
				this.endVisibleOutputMeasurements();
				this.chunkedRestoreActive = browserParseStartedAt !== null;
				this.browserRestoreParseMs = null;
				this.cancelPendingOutputAcknowledgement();
				this.outputDemandSupported = payload.outputDemandProtocolVersion === 1;
				this.viewerActivityProtocolSupported = payload.viewerActivityProtocolVersion === 1;
				this.flushPendingVisibleViewerActivityIfSupported();
				this.outputDemandOutputVersion = payload.outputVersion ?? -1;
				this.restoreSnapshotOutputVersion = payload.outputVersion ?? 0;
				this.outputDemandStreamGenerationId = payload.streamGenerationId;
				this.restoreRequestSequenceNumber = payload.restoreRequestSequenceNumber;
				this.outputDemandPaused = false;
				const shouldReplaceTerminalIoSocketAfterRestoreSnapshot = this.hasReceivedRestoreSnapshotForCurrentViewer;
				this.hasReceivedRestoreSnapshotForCurrentViewer = true;
				this.awaitingRestoreSnapshot = true;
				this.connectionReady = false;
				this.clearTerminalTransportConnectionStabilityTimer();
				this.restoreCompleted = false;
				this.renewTerminalRestoreProgressDeadline();
				if (shouldReplaceTerminalIoSocketAfterRestoreSnapshot) {
					// control 快照证明服务端已关转发闸，但旧 IO 仍可能有在途帧；换 IO 才能隔离这些字节。
					const previousIoSocket = this.ioSocket;
					this.ioSocket = null;
					this.outputTextDecoder = new TextDecoder();
					try {
						previousIoSocket?.close(1000, TERMINAL_IO_CLOSE_REASON_REPLACING_AFTER_SNAPSHOT);
					} catch {
						// 当前实例已不再接受该 IO 的事件，关闭失败不影响新通道建立。
					}
					this.connectIo();
				}
				// 到达序号在此刻定死（而非等落屏时再取），resync 才能分辨「本次请求到的那一份」与「更早在途、
				// 恰好此刻才落屏的那一份」。
				this.restoreSnapshotArrivalSequence += 1;
				const arrivedRestoreSnapshotArrivalSequence = this.restoreSnapshotArrivalSequence;
				const restoreIdentity: TerminalRestoreIdentity = {
					terminalRestoreGeneration: ++this.terminalRestoreGeneration,
					clientId: this.clientId,
					ioSocket: this.ioSocket,
					controlSocket,
				};
				void this.applyRestore(payload.snapshot, payload.cols, payload.rows, restoreIdentity)
					.then((applied) => {
						if (!applied || !this.isCurrentTerminalRestore(restoreIdentity)) {
							return;
						}
						this.browserRestoreParseMs =
							browserParseStartedAt === null ? null : performance.now() - browserParseStartedAt;
						this.restoreCompleted = true;
						if (this.ioSocket && this.visibleContainer) {
							this.requestResize();
						}
						if (this.ioSocket) {
							this.notifyConnectionReady();
						}
						// 「重新同步画面」引发的 restore 绝不允许升级成一次杀 agent 的 refreshTaskTerminal，
						// 见 suppressNextStaleSessionAutoResumeTriggeredByViewResync 的字段注释；它的快照也不作为
						// 「mirror 已丢」的证据，见 latestAppliedRestoreWasEmptyAndNotTriggeredByViewResync。判定放在
						// notifyRestoreSnapshotApplied 之前：那个通知会唤醒 resync 的等待者，而等待者返回后
						// resync 的 finally 就把闩清了。
						this.latestAppliedRestoreWasEmptyAndNotTriggeredByViewResync =
							!payload.snapshot &&
							!this.suppressNextStaleSessionAutoResumeTriggeredByViewResync &&
							!this.suppressAutomaticResumeForOutputDemandRecovery;
						this.staleAgentTerminalSessionAutomaticResumeScheduler.evaluateOnUserOpenSignal();
						this.notifyRestoreSnapshotApplied(arrivedRestoreSnapshotArrivalSequence);
						this.suppressAutomaticResumeForOutputDemandRecovery = false;
					})
					.catch(() => {
						if (!this.isCurrentTerminalRestore(restoreIdentity)) {
							return;
						}
						this.failTerminalRestoreAndReconnect("终端恢复解析失败，正在重新握手。");
					});
				return;
			}
			if (payload.type === "state") {
				this.notifySummary(payload.summary);
				return;
			}
			if (payload.type === "exit") {
				const label =
					payload.reason === "inactivity_reclamation"
						? payload.code == null
							? "session reclaimed after sitting idle"
							: `session reclaimed after sitting idle (code ${payload.code})`
						: payload.code == null
							? "session exited"
							: `session exited with code ${payload.code}`;
				void this.enqueueTerminalWrite(`\r\n[kanban] ${label}\r\n`);
				return;
			}
			if (payload.type === "error") {
				if (this.awaitingRestoreSnapshot) {
					this.failTerminalRestoreAndReconnect(payload.message);
					return;
				}
				if (
					this.outputDemandSupported &&
					!this.outputDemandFallbackToContinuous &&
					(this.outputDemandPaused || this.awaitingRestoreSnapshot)
				) {
					this.outputDemandFallbackToContinuous = true;
					this.outputDemandPaused = false;
					this.reconnectTerminalSocketsUnderRotatedClientId({ preserveReconnectBackoff: true });
				}
				this.lastError = payload.message;
				this.notifyLastError();
				void this.enqueueTerminalWrite(`\r\n[kanban] ${payload.message}\r\n`);
			}
		};
		controlSocket.onerror = () => {
			if (this.disposed || this.controlSocket !== controlSocket) {
				return;
			}
			this.clearTerminalTransportConnectionStabilityTimer();
			this.lastError = "Terminal control connection failed.";
			this.notifyLastError();
		};
		controlSocket.onclose = (closeEvent) => {
			if (this.disposed || this.controlSocket !== controlSocket) {
				return;
			}
			if (this.handleDeterministicPeerTerminalClose(closeEvent)) {
				return;
			}
			if (
				closeEvent.code === TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_CODE &&
				closeEvent.reason.startsWith(TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_REASON_PREFIX)
			) {
				const rejectedSequence = Number(
					closeEvent.reason.slice(TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_REASON_PREFIX.length),
				);
				const previous = this.restoreFailureCountBeforeCompletion;
				if (previous && previous.restoreRequestSequenceNumber === rejectedSequence) {
					this.failedTerminalRestoreAttemptCount = Math.max(
						this.failedTerminalRestoreAttemptCount,
						previous.count,
					);
				}
				this.failTerminalRestoreAndReconnect("终端恢复期间会话镜像已更新，正在重新握手。");
				return;
			}
			if (this.awaitingRestoreSnapshot && !isWebSocketClosedBecauseKanbanRuntimeIsHotRestarting(closeEvent)) {
				this.failTerminalRestoreAndReconnect("终端恢复控制连接中断，正在重新握手。");
				return;
			}
			if (isWebSocketClosedBecauseKanbanRuntimeIsHotRestarting(closeEvent)) {
				this.lastError = KANBAN_RUNTIME_HOT_RESTART_RECONNECTING_MESSAGE;
				this.reconnectAttempt = 0;
			} else {
				this.lastError = "Terminal control connection closed. Reconnecting...";
			}
			this.notifyLastError();
			this.reconnectTerminalSocketsUnderRotatedClientId({ preserveReconnectBackoff: true });
		};
	}

	private ensureConnected(): void {
		if (
			this.disposed ||
			this.reconnectTimer !== null ||
			this.restoreRetryBudgetExhausted ||
			this.permanentPeerRejectionActive
		) {
			return;
		}
		if (!this.ioSocket) {
			this.connectIo();
		}
		if (!this.controlSocket) {
			this.connectControl();
		}
	}

	private updateAppearance(appearance: PersistentTerminalAppearance): void {
		this.appearance = appearance;
		this.terminal.options.theme = {
			...this.terminal.options.theme,
			...createKanbanTerminalOptions({
				cursorColor: appearance.cursorColor,
				isMacPlatform,
				terminalBackgroundColor: appearance.terminalBackgroundColor,
				themeColors: appearance.themeColors ?? getTerminalThemeColors(),
			}).theme,
		};
	}

	deferAutomaticSessionResumeUntilVisibleMount(): void {
		if (this.isParked()) this.shouldDeferAutomaticSessionResumeUntilVisibleMount = true;
	}

	setAppearance(appearance: PersistentTerminalAppearance): void {
		this.updateAppearance(appearance);
	}

	subscribe(subscriber: PersistentTerminalSubscriber): () => void {
		this.subscribers.add(subscriber);
		subscriber.onLastError?.(this.lastError);
		subscriber.onTerminalContentPresenceChange?.(this.hasRenderedAnyTerminalContent);
		if (this.latestSummary) {
			subscriber.onSummary?.(this.latestSummary);
		}
		if (this.connectionReady) {
			subscriber.onConnectionReady?.(this.taskId);
		}
		subscriber.onAutomaticStaleSessionResumePhaseChange?.(
			this.staleAgentTerminalSessionAutomaticResumeScheduler.getPhase(),
		);
		return () => {
			this.subscribers.delete(subscriber);
		};
	}

	mount(
		container: HTMLDivElement,
		appearance: PersistentTerminalAppearance,
		options: MountPersistentTerminalOptions,
	): void {
		if (this.disposed) {
			return;
		}
		const wasVisiblyMounted = this.isTerminalCurrentlyVisiblyMounted();
		this.ensureConnected();
		this.updateAppearance(appearance);
		this.isMountedContainerVisible = options.isVisible !== false;
		if (!this.isMountedContainerVisible || this.visibleContainer !== container) this.endVisibleOutputMeasurements();
		this.isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView =
			options.isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView === true;
		const shouldKeepScrolledToBottom = this.shouldKeepScrolledToBottom();
		if (this.visibleContainer !== container) {
			this.visibleContainer = container;
			container.appendChild(this.hostElement);
		}
		if (!wasVisiblyMounted && this.isTerminalCurrentlyVisiblyMounted()) {
			this.recordDiscreteVisibleViewerActivity();
		} else if (!this.isTerminalCurrentlyVisiblyMounted()) {
			this.pendingVisibleViewerActivityNotification = false;
		}
		const resumedUsingOutputDemand = this.updateOutputDemandForVisibility();
		if (this.resizeObserver) {
			this.resizeObserver.disconnect();
		}
		this.resizeObserver = new ResizeObserver(() => {
			if (this.resizeTimer !== null) {
				clearTimeout(this.resizeTimer);
			}
			this.resizeTimer = setTimeout(() => {
				this.resizeTimer = null;
				this.requestResize();
			}, RESIZE_DEBOUNCE_MS);
		});
		this.resizeObserver.observe(container);
		if (options.isVisible !== false) {
			window.requestAnimationFrame(() => {
				this.requestResize();
				this.keepScrolledToBottom(shouldKeepScrolledToBottom);
				// 排下这一帧到回调真正执行之间，本终端可能已经被下一次切卡 unmount 到隐藏的 parking
				// root 去了——连按 alt+↑/↓ 翻卡时，两次 React commit 落在同一帧里就正好这样。此时若
				// 仍然 focus，就是把键盘焦点打进屏幕外那个**旧 task** 的终端：用户看着新卡，后续击键
				// 与 Ctrl+S 暂存却全进了旧 task 的 PTY。更糟的是这之后
				// `shouldHandOffKeyboardFocusToAgentEntryNow()` 会把泊车终端的 helper textarea 认成
				// 「用户正在编辑」，把随后每一次焦点交接请求都否决掉，焦点从此永久滞留在屏幕外。
				// 所以这里补上与 `requestResize()` 里 `if (!this.visibleContainer) return;` 同源的那道
				// 门：只有本终端此刻仍挂在发起这次 mount 的那个容器上，autoFocus 才算数。
				const isStillMountedOnMountRequestContainer = this.visibleContainer === container;
				// 每一次可见挂载都是「用户打开了这个任务」，包括从泊车区重新挂回来：那时 socket 没断、
				// 不会有新的 restore，以前的「只在 restore 落屏时判」在这里永远轮不到。
				if (isStillMountedOnMountRequestContainer && !resumedUsingOutputDemand) {
					this.shouldDeferAutomaticSessionResumeUntilVisibleMount = false;
					this.staleAgentTerminalSessionAutomaticResumeScheduler.evaluateOnUserOpenSignal();
				}
				if (
					options.autoFocus &&
					this.documentVisible &&
					isStillMountedOnMountRequestContainer &&
					shouldHandOffKeyboardFocusToAgentEntryNow()
				) {
					this.terminal.focus();
				}
			});
		}
	}

	unmount(container: HTMLDivElement | null): void {
		if (this.disposed && this.visibleContainer === null) {
			return;
		}
		if (this.resizeObserver) {
			this.resizeObserver.disconnect();
			this.resizeObserver = null;
		}
		if (this.resizeTimer !== null) {
			clearTimeout(this.resizeTimer);
			this.resizeTimer = null;
		}
		if (container && this.visibleContainer !== container) {
			return;
		}
		this.visibleContainer = null;
		this.endVisibleOutputMeasurements();
		this.pendingVisibleViewerActivityNotification = false;
		this.updateOutputDemandForVisibility();
		this.isMountedContainerVisible = false;
		// 用户已经离开这个任务：还在等停留时长的自动续跑作废（快速翻卡时沿途的卡都走这里）。
		this.staleAgentTerminalSessionAutomaticResumeScheduler.cancelPendingVisibleDwell();
		// 泊车终端不在任何视图内部，接管者身份随之作废：否则一个曾在详情视图里挂过的终端被泊车后
		// 仍然放行 alt+↑/↓，而此刻详情视图早已卸载、热键无人注册，按键又落回被静默吞掉的老路。
		this.isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView = false;
		clearTerminalGeometry(this.taskId);
		this.parkingRoot.appendChild(this.hostElement);
	}

	// 「泊车」= 已 unmount 到隐藏 parkingRoot、当前没有任何可见容器挂载它（visibleContainer===null）。
	// 泊车终端仍持有 WebGL 上下文 + 两条 socket + scrollback，是 LRU 回收的唯一合法对象；
	// mounted（visibleContainer 非 null）的终端仍被 hook 的 terminalRef 引用，回收会调用已 dispose 实例。
	isParked(): boolean {
		return this.visibleContainer === null;
	}

	focus(): void {
		this.terminal.focus();
	}

	isReadyForInput(): boolean {
		return this.connectionReady && this.canSendTerminalInputToCurrentSession();
	}

	input(text: string): boolean {
		if (!this.canSendTerminalInputToCurrentSession()) {
			return false;
		}
		this.terminal.input(text);
		return true;
	}

	paste(text: string): boolean {
		if (!this.canSendTerminalInputToCurrentSession()) {
			return false;
		}
		this.terminal.paste(text);
		return true;
	}

	readScrollbackTranscript(): TerminalScrollbackTranscriptLogicalLine[] {
		return extractTerminalScrollbackTranscriptLogicalLines(this.terminal);
	}

	hasScrollbackTranscriptContent(): boolean {
		return hasTerminalScrollbackTranscriptContent(this.terminal);
	}

	isScrolledAwayFromLatest(): boolean {
		return this.scrolledAwayFromLatest;
	}

	/** 经 xterm 的滚轮入口，保留普通历史、鼠标协议和 alternate buffer 各自的原生行为。 */
	scrollByMouseWheelLines(lineDelta: number): boolean {
		const screen = this.terminal.element?.querySelector<HTMLElement>(".xterm-screen");
		if (this.disposed || !this.isMountedContainerVisible || !screen || !Number.isFinite(lineDelta) || lineDelta === 0)
			return false;
		const bounds = screen.getBoundingClientRect();
		if (bounds.width <= 0 || bounds.height <= 0) return false;
		const wheelEvent = new WheelEvent("wheel", {
			bubbles: true,
			cancelable: true,
			deltaMode: WheelEvent.DOM_DELTA_LINE,
			deltaY: lineDelta,
			clientX: bounds.left + bounds.width / 2,
			clientY: bounds.top + bounds.height / 2,
		});
		// 普通历史优先读取旧字段，按实际行高抵消 xterm 的固定像素倍率。
		// deltaY 仍保留行单位，鼠标协议与 alternate buffer 继续由 xterm 原生分流。
		// WebGL 的屏幕 CSS 总高度经过取整，须从画布的设备像素恢复精确行高；DOM 渲染器直接均分屏幕。
		const rendererCanvas = screen.querySelector("canvas");
		const renderedRowHeight = rendererCanvas
			? rendererCanvas.height / window.devicePixelRatio / this.terminal.rows
			: bounds.height / this.terminal.rows;
		const scrollSensitivity = this.terminal.options.scrollSensitivity ?? 1;
		const currentViewportRow = this.terminal.buffer.active.viewportY;
		// xterm 会把每次滚动距离向外取整为整数像素；按相邻行边界计算，避免小数行高累计偏移。
		const scrollPixelDistance =
			Math.round((currentViewportRow + lineDelta) * renderedRowHeight) -
			Math.round(currentViewportRow * renderedRowHeight);
		// 取目标整数像素对应区间的中点，避免归一化浮点误差再次向外多取整一像素。
		const scrollPixelDistanceBeforeXtermRounding = scrollPixelDistance - Math.sign(scrollPixelDistance) * 0.5;
		const legacyWheelDelta =
			(-scrollPixelDistanceBeforeXtermRounding * 120) /
			(XTERM_NORMALIZED_MOUSE_WHEEL_DELTA_PIXEL_DISTANCE * scrollSensitivity);
		Object.defineProperties(wheelEvent, {
			wheelDeltaY: { value: legacyWheelDelta },
			wheelDelta: { value: legacyWheelDelta },
			wheelDeltaX: { value: 0 },
		});
		screen.dispatchEvent(wheelEvent);
		return true;
	}

	scrollToLatest(): void {
		this.terminal.scrollToBottom();
		this.refreshScrolledAwayFromLatest();
	}

	clear(): void {
		this.terminalWriteQueue = this.terminalWriteQueue
			.catch(() => undefined)
			.then(() => {
				if (this.disposed) {
					return;
				}
				this.terminal.clear();
			});
	}

	searchNext(query: string, options: Pick<ISearchOptions, "caseSensitive"> = {}): boolean {
		const normalizedQuery = query.trim();
		if (!normalizedQuery) {
			this.clearSearch();
			this.notifySearchResults({ resultCount: 0, resultIndex: -1 });
			return false;
		}
		return this.searchAddon.findNext(normalizedQuery, {
			...options,
			decorations: SEARCH_DECORATIONS,
			incremental: true,
		});
	}

	searchPrevious(query: string, options: Pick<ISearchOptions, "caseSensitive"> = {}): boolean {
		const normalizedQuery = query.trim();
		if (!normalizedQuery) {
			this.clearSearch();
			this.notifySearchResults({ resultCount: 0, resultIndex: -1 });
			return false;
		}
		return this.searchAddon.findPrevious(normalizedQuery, {
			...options,
			decorations: SEARCH_DECORATIONS,
		});
	}

	clearSearch(): void {
		this.searchAddon.clearDecorations();
		this.terminal.clearSelection();
	}

	reset(): void {
		const generationAtEnqueue = this.discardedTerminalWriteQueueGeneration;
		this.terminalWriteQueue = this.terminalWriteQueue
			.catch(() => undefined)
			.then(() => {
				if (this.disposed || generationAtEnqueue !== this.discardedTerminalWriteQueueGeneration) {
					return;
				}
				this.terminal.reset();
			});
	}

	// 会话重启（sessionStartedAt 变了）时的清屏，清完立刻向服务端 mirror 要一份快照。只清不补会永久白屏：
	// sessionStartedAt 也会因为摘要错配而变（跨项目切换时同号任务的旧摘要残留），这时 PTY 根本没换，
	// agent 停在那里不会再有新输出。真重启时 mirror 本就是新会话的画面，补一份也无害。顺序有保证：
	// applyRestore 先等写队列（含这次 reset）再清屏写快照。
	resetForSessionRestartAndRequestServerMirrorSnapshot(): void {
		this.reset();
		this.requestSnapshotResync();
	}

	private readShellPromptBeforeCursor(): string | null {
		const current = this.terminal.buffer.active;
		if (current.type !== "normal") return null;
		const line = current.getLine(current.baseY + current.cursorY);
		const prefix = line?.translateToString(false, 0, current.cursorX);
		return prefix && hasLikelyShellPrompt(prefix) ? prefix : null;
	}

	waitForLikelyPrompt(timeoutMs: number, acceptCurrentPrompt = false): Promise<boolean> {
		if (timeoutMs <= 0) {
			return Promise.resolve(false);
		}

		// 新终端的提示符可能已随首份快照到达。中断旧进程时必须等待新输出，不能复用旧行或仅凭 ^C 回显发送。
		if (acceptCurrentPrompt && this.readShellPromptBeforeCursor()) return Promise.resolve(true);
		const previousWriteSequence = this.outputWriteSequence;

		this.continuousOutputObservationCount += 1;
		this.updateOutputDemandForVisibility();
		return new Promise((resolve) => {
			let buffer = "";
			let settled = false;

			const cleanup = (result: boolean) => {
				if (settled) {
					return;
				}
				settled = true;
				window.clearTimeout(timeoutId);
				unsubscribe();
				this.continuousOutputObservationCount -= 1;
				this.updateOutputDemandForVisibility();
				resolve(result);
			};

			const unsubscribe = this.subscribe({
				onOutputText: (text, parsedWriteSequence) => {
					if (parsedWriteSequence === undefined || parsedWriteSequence <= previousWriteSequence) return;
					buffer = appendTerminalHeuristicText(buffer, text);
					// zsh RPROMPT 绘制右侧文本后把光标移回左提示符后方。以解析后的光标位置为准，
					// 同时要求本次新输出确实打印过该提示符，避免仅移动光标或中断回显命中旧行。
					const prompt = this.readShellPromptBeforeCursor();
					if (prompt && buffer.includes(prompt)) cleanup(true);
				},
			});

			const timeoutId = window.setTimeout(() => {
				cleanup(false);
			}, timeoutMs);
		});
	}

	async stop(): Promise<void> {
		this.sendControlMessage({ type: "stop" });
		const trpcClient = getRuntimeTrpcClient(this.workspaceId);
		await trpcClient.runtime.stopTaskSession.mutate({ taskId: this.taskId });
	}

	// 只把画面重新同步一遍，**不碰 PTY、不碰 agent 进程**——与下面那个 refresh() 是彻底不同的两件事。
	//
	// 服务端始终维护一份独立于任何 viewer、实时更新的终端 mirror；「TUI 冻住了」几乎总是这条 viewer 侧的
	// 通路坏了（客户端写队列卡死、服务端 restoreComplete 闸门永远解不开、半开的 socket 不触发 onclose），
	// 而不是 agent 出了事。这个方法就是把这条通路整条重建一遍，屏幕从 mirror 重画，agent 全程不知情。
	//
	// 递进自愈，一个按钮覆盖已知的全部卡死形态：
	//   ① 解掉可能正卡着的可见性恢复门控，并按当前真实的 visibilityState 重算派生位（修状态漂移）；
	//   ② 丢掉可能已经死掉的写队列，否则快照永远排在它后面；
	//   ③ 重新武装门控、发 request_restore，等一份新快照落屏；
	//   ④ 等不到就升级：换 clientId 重连两条 socket，服务端在 control 连上时无条件重推快照，握手整条重来。
	//
	// 不变式：这条路径上不存在任何能到达 refreshTaskTerminal 的分支——全程只有 WebSocket 上的
	// request_restore，不进 tRPC、不产生 TaskSessionStartOrigin、不参与自动重启熔断记账、不改
	// sessionStartedAt。唯一一处需要显式堵的漏是陈旧会话自动续跑（它在每次 restore 应用上评估），
	// 由 suppressNextStaleSessionAutoResumeTriggeredByViewResync 这道闩压住。
	async resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession(): Promise<void> {
		if (this.disposed) {
			return;
		}
		// 闩必须在发出 request_restore **之前**置起，才能覆盖本次 resync 引发的每一次 restore 应用——
		// 包括升级重连后服务端无条件重推的那一份。
		this.suppressNextStaleSessionAutoResumeTriggeredByViewResync = true;
		try {
			this.endAwaitingRestoreSnapshotGate();
			const documentVisible = terminalDocumentVisible();
			this.documentVisible = documentVisible;
			this.renderingSuspended = !documentVisible;
			this.needsSnapshotResync = false;
			this.beginAwaitingRestoreSnapshotGate();
			// 基线卡在发出请求的这一刻：在此之前就已到达、只是还没落屏的快照都不算「本次 resync 请求到的
			// 那一份」，不能拿来提前满足下面的等待（否则闩会在本次快照落地之前就被 finally 清掉）。
			const restoreSnapshotArrivalSequenceBeforeResyncRequest = this.restoreSnapshotArrivalSequence;
			this.requestSnapshotResync();
			if (
				await this.waitForRestoreSnapshotApplication(
					restoreSnapshotArrivalSequenceBeforeResyncRequest,
					RESYNC_TERMINAL_VIEW_RESTORE_SNAPSHOT_DEADLINE_MS,
				)
			) {
				return;
			}
			// 升级时一并淘汰旧写队列与恢复代次；新 viewer 会重新走 restore 握手，不必再发 request_restore。
			// 第二段的基线独立重取：它等的是**重连之后**才到达的那份快照。第一段那份迟到的快照虽然已被
			// applyRestore().then() 里的 `this.controlSocket !== controlSocket` 守卫挡在水位之外，但把这条
			// 不变式押在另一个函数的守卫上太脆——在本地把基线取准，两段等待各自的语义才是自洽的。
			const restoreSnapshotArrivalSequenceBeforeEscalatedReconnect = this.restoreSnapshotArrivalSequence;
			this.reconnectTerminalSocketsUnderRotatedClientId();
			await this.waitForRestoreSnapshotApplication(
				restoreSnapshotArrivalSequenceBeforeEscalatedReconnect,
				RESYNC_TERMINAL_VIEW_ESCALATED_RECONNECT_RESTORE_SNAPSHOT_DEADLINE_MS,
			);
		} finally {
			// 无条件清闩（成功应用 / 整体超时放弃都算流程终结）：留着不清等于把「自动接回陈旧会话」这个
			// 功能在这个终端实例上永久关掉。
			this.suppressNextStaleSessionAutoResumeTriggeredByViewResync = false;
		}
	}

	// taskSessionStartOriginDeclaredByClient 纯归因、不改行为：默认不传即由服务端记成 refresh_task_terminal
	// （人点的刷新），只有陈旧会话自动续跑这条自动路径显式声明自己。不这样声明的话，服务端
	// 收到的两种请求逐字相同，而 refresh 实测占 pty 创建量的 68%——「这 68% 里有多少是程序自己点的」
	// 正是排查会话反复重建时的第一个问题。
	//
	// adoptExistingAgentConversationAsTaskSessionIdentity：「从既有对话迁入」——服务端先把这段对话复制进本会话的
	// 工作目录并钉成身份，再按 id 续跑（见 api-contract 的同名字段）。只由人在终端面板上选定后传入。
	async refresh(
		taskSessionStartOriginDeclaredByClient?: "stale_session_client_auto_resume",
		adoptExistingAgentConversationAsTaskSessionIdentity?: RuntimeTaskAgentSessionInitialization,
		// 「停止后台会话并在这里续跑」：只有人在终端面板上确认后才传 true（服务端语义见 api-contract 同名字段）。
		forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser?: boolean,
		additionalAgentStartupArgumentsForThisRestart?: string[],
		automaticResumeFrontendVisibleDwellElapsedMs?: number,
	): Promise<{ ok: boolean; error?: string; mode?: "resume" | "fresh" }> {
		this.suppressNextRestartReset = true;
		const trpcClient = getRuntimeTrpcClient(this.workspaceId);
		try {
			const result = await trpcClient.runtime.refreshTaskTerminal.mutate({
				taskId: this.taskId,
				cols: this.terminal.cols,
				rows: this.terminal.rows,
				...(additionalAgentStartupArgumentsForThisRestart !== undefined
					? { additionalAgentStartupArgumentsForThisRestart }
					: {}),
				taskSessionStartOriginDeclaredByClient,
				...(automaticResumeFrontendVisibleDwellElapsedMs !== undefined
					? { automaticResumeFrontendVisibleDwellElapsedMs }
					: {}),
				...(adoptExistingAgentConversationAsTaskSessionIdentity
					? { adoptExistingAgentConversationAsTaskSessionIdentity }
					: {}),
				...(forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser
					? { forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser: true }
					: {}),
			});
			if (!result.ok) {
				this.suppressNextRestartReset = false;
			}
			return { ok: result.ok, error: result.error, mode: result.mode };
		} catch (error) {
			this.suppressNextRestartReset = false;
			throw error;
		}
	}

	captureAgentSessionRestartForFloatingForm(): (arguments_: string[]) => Promise<void> {
		const incarnation = this.latestSummary?.runtimeSessionIncarnationId;
		const workspaceTaskId = this.latestSummary?.taskConversationSessionMetadata?.workspaceTaskId ?? this.taskId;
		return async (arguments_) => {
			const current = await getRuntimeTrpcClient(this.workspaceId).runtime.getTaskConversationSession.query({
				taskId: workspaceTaskId,
				taskConversationSessionId: this.taskId,
			});
			const currentIncarnation = current.summary?.runtimeSessionIncarnationId;
			if (!current.summary || !incarnation || !currentIncarnation)
				throw new Error("暂时无法核对原会话代次，参数已保留，未执行重启。");
			if (currentIncarnation !== incarnation) throw new Error("原会话身份已变化，参数已保留，未执行重启。");
			const result = await this.refresh(undefined, undefined, undefined, arguments_);
			if (!result.ok) throw new Error(result.error ?? "重启原会话失败，参数已保留。");
		};
	}

	consumeRestartResetSuppression(): boolean {
		const value = this.suppressNextRestartReset;
		this.suppressNextRestartReset = false;
		return value;
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		window.removeEventListener("online", this.resumeTerminalRestoreAfterRecoverySignal);
		this.unsubscribeTerminalRestoreRecoverySignals();
		this.unsubscribePeerKanbanInstanceRecoverySignals();
		this.pendingChunkedRestore = null;
		this.cancelPendingOutputAcknowledgement();
		if (this.inactiveOutputPauseTimer) clearTimeout(this.inactiveOutputPauseTimer);
		this.staleAgentTerminalSessionAutomaticResumeScheduler.dispose();
		if (typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", this.handleVisibilityChange);
		}
		this.clearReconnectTimer();
		this.clearTerminalTransportConnectionStabilityTimer();
		this.clearAwaitingRestoreSnapshotTimeoutTimer();
		// 在途的 resync 等待者不再可能被唤醒；丢掉引用，让它们各自到点以「没等到」收场。
		this.restoreSnapshotApplicationWaiters.clear();
		this.unmount(this.visibleContainer);
		this.ioSocket?.close();
		this.controlSocket?.close();
		this.ioSocket = null;
		this.controlSocket = null;
		this.subscribers.clear();
		this.terminal.dispose();
		this.hostElement.remove();
	}
}

const terminals = new Map<string, PersistentTerminal>();
let boardVisible = true;
function terminalDocumentVisible() {
	return boardVisible && (typeof document === "undefined" || document.visibilityState === "visible");
}

// 不重挂终端。沿用标签页在后台时的输出确认和恢复快照机制。
export function setBoardTerminalsVisible(visible: boolean) {
	if (boardVisible === visible) return;
	boardVisible = visible;
	for (const terminal of terminals.values()) terminal.syncBoardVisibility();
}

// 同时存活的客户端 xterm 上限：保留全部 mounted（可见挂载中）的 + 最近 MAX_PARKED_TERMINALS 个 parked 的，
// 其余 dispose 回收（释放 WebGL 上下文 + 两条 socket + scrollback）。曾经的实现只「泊车」不回收，导致一个
// 标签页里每看过一个任务就泄漏一个活终端、无上限（还会撞浏览器约 16 个 WebGL 上下文的硬上限）。
// 服务端 mirror 持完整 scrollback，被回收任务 revisit 时重连并从快照完整恢复，故回收对用户几乎无感。
// N=2 让最近来回切的两三个任务仍即时；更久以前看过的回收掉，回到时走一次与「切回隐藏标签页/刷新页面」相同的重连。
// ponytail: Map 迭代严格按插入序 = LRU；cache hit 时 delete 再 set 重排为 MRU（Map.set 对已存在 key 不改顺序），无需额外时间戳。
const MAX_PARKED_TERMINALS = 2;

function reclaimParkedTerminalsBeyondLimit(): void {
	const parkedKeys: string[] = [];
	for (const [key, terminal] of terminals) {
		if (terminal.isParked()) {
			parkedKeys.push(key);
		}
	}
	// parkedKeys 头部最旧、尾部最新（Map 插入序）；只回收超出上限的最旧若干个。
	// 必须 Math.max(0, …) clamp：slice(0, 负数) 会从尾部反向取值，反而错误驱逐最近的终端。
	const evictCount = Math.max(0, parkedKeys.length - MAX_PARKED_TERMINALS);
	for (const key of parkedKeys.slice(0, evictCount)) {
		terminals.get(key)?.dispose();
		terminals.delete(key);
	}
}

export function ensurePersistentTerminal(input: EnsurePersistentTerminalInput): PersistentTerminal {
	const key = buildKey(input.workspaceId, input.taskId);
	const existing = terminals.get(key);
	if (existing) {
		if (input.deferAutomaticSessionResumeUntilVisibleMount) existing.deferAutomaticSessionResumeUntilVisibleMount();
		existing.setAppearance({
			cursorColor: input.cursorColor,
			terminalBackgroundColor: input.terminalBackgroundColor,
			themeColors: input.themeColors,
		});
		// 重排为 MRU：Map.set 对已存在 key 不改插入顺序，必须先 delete 再 set 才能移到末尾。
		terminals.delete(key);
		terminals.set(key, existing);
		reclaimParkedTerminalsBeyondLimit();
		return existing;
	}
	const terminal = new PersistentTerminal(
		input.taskId,
		input.workspaceId,
		{
			cursorColor: input.cursorColor,
			terminalBackgroundColor: input.terminalBackgroundColor,
			themeColors: input.themeColors,
		},
		input.deferAutomaticSessionResumeUntilVisibleMount,
	);
	terminals.set(key, terminal);
	// 刚创建的终端尚未 mount（isParked()===true）但处于 parkedKeys 末尾（最新），不会被本次 sweep 回收。
	reclaimParkedTerminalsBeyondLimit();
	return terminal;
}

export function disposePersistentTerminal(workspaceId: string, taskId: string): void {
	const key = buildKey(workspaceId, taskId);
	const terminal = terminals.get(key);
	if (!terminal) {
		return;
	}
	terminal.dispose();
	terminals.delete(key);
}

export function disposeAllPersistentTerminalsForWorkspace(workspaceId: string): void {
	for (const [key, terminal] of terminals.entries()) {
		if (!key.startsWith(`${workspaceId}:`)) {
			continue;
		}
		terminal.dispose();
		terminals.delete(key);
	}
	// 这个 workspace 的终端被整体拆掉了，它的续跑冷却也一并作废：冷却拦的是「实例 churn 导致
	// 重复放电」，而整体拆除是一条粗粒度的、由外部显式触发的边界，不属于那种 churn。
	// 注意与 disposePersistentTerminal 的区别——**那**条恰恰是切卡片时的实例 churn 本身，
	// 在那里清冷却等于把这道守卫整个废掉。
	forgetStaleSessionAutoResumeCooldownsForWorkspace(workspaceId);
}
