import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";
import type { RawData, WebSocket } from "ws";
import { WebSocketServer } from "ws";
import { currentNativeChatSwitch } from "../agent-conversation/native-chat-switch-guard";
import { assertRuntimeAgentIsNotRetired, isLocalNativeChatSession } from "../core/agent-catalog";
import {
	type RuntimeBoardCard,
	type RuntimeBoardData,
	type RuntimeTerminalWsServerMessage,
	TERMINAL_IO_CLOSE_REASON_REPLACING_AFTER_SNAPSHOT,
	TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_CODE,
	TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_REASON_PREFIX,
} from "../core/api-contract";
import { parseTerminalWsClientMessage } from "../core/api-validation";
import { projectTaskSessionSummaryForBrowser } from "../core/browser-task-session-summary-projection";
import { HOME_AGENT_RETIRED_EXECUTION_ERROR, isHomeAgentSessionId } from "../core/home-agent-session";
import {
	WEBSOCKET_CLOSE_CODE_SERVICE_RESTART,
	WEBSOCKET_CLOSE_REASON_KANBAN_RUNTIME_HANDOVER_RESTART,
} from "../core/kanban-runtime-handover-restart-websocket-close";
import { projectSessionSummaryForPeerV1 } from "../core/peer-kanban-instance-ingress-request-and-response-safeguards";
import { getKanbanRuntimeOrigin } from "../core/runtime-endpoint";
import {
	isWorkspaceHomeUserShellTerminalSessionTaskId,
	parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId,
} from "../core/user-shell-terminal-session-task-id";
import { markNetworkUpgrade, recordNetworkMessage } from "../diagnostics/network-usage";
import { logTuiFreezeInfo, logTuiFreezeWarning } from "../diagnostics/tui-freeze-logger";
import { handleSocketUpgrade } from "../server/middleware";
import { RUNTIME_WEBSOCKET_COMPRESSION_OPTIONS } from "../server/runtime-websocket-compression-options";
import {
	loadPersistedWorkspaceStateById,
	loadWorkspaceBoardById,
	subscribeToCommittedBoardChanges,
} from "../state/workspace-state";
import { isLocalChatProtectedCard, isLocalChatRequest, targetsNativeChat } from "../trpc/native-chat-access";
import type { TerminalSessionService } from "./terminal-session-service";
import type { TerminalRestoreSnapshotTiming } from "./terminal-state-mirror";

interface TerminalAccess {
	remote: boolean;
	workspaceId: string;
	taskId: string;
	revoked: boolean;
	ws?: WebSocket;
}
function terminalAccessBlocked(card: RuntimeBoardCard, remote: boolean) {
	if (remote) return isLocalChatProtectedCard(card);
	const phase = card.sessionTransportSwitch?.phase;
	const committed = card.resumeSessionTransport ?? card.initialSessionTransport;
	return phase === "switching" || phase === "failed" || (!!committed && committed !== "pty_terminal");
}
interface TerminalWebSocketConnectionContext {
	terminalAccess?: TerminalAccess;
	taskId: string;
	workspaceId: string;
	clientId: string;
	terminalManager: TerminalSessionService;
	chunkedRestoreSupported: boolean;
}

interface UpgradeRequest extends IncomingMessage {
	__kanbanUpgradeHandled?: boolean;
}

export interface CreateTerminalWebSocketBridgeRequest {
	server: Server;
	resolveTerminalManager: (
		workspaceId: string,
	) => TerminalSessionService | null | Promise<TerminalSessionService | null>;
	isTerminalIoWebSocketPath: (pathname: string) => boolean;
	isTerminalControlWebSocketPath: (pathname: string) => boolean;
	/**
	 * Optional session validator for remote-mode passcode enforcement.
	 * When provided, WebSocket upgrade requests that fail validation are
	 * rejected with HTTP 401 before the connection is established.
	 * @param cookieHeader - The value of the Cookie request header (may be undefined).
	 * @returns true if the request is authenticated, false otherwise.
	 */
	validateUpgradeSession?: (cookieHeader: string | undefined) => boolean;
}

export interface TerminalWebSocketBridge {
	// 跨实例统一看板：对端入口已经完成鉴权与权限判定的终端升级请求，从这里接进同一套终端流。
	// 调用方必须自己完成鉴权；这里不做 Host / Origin / 口令检查（那些只属于浏览器主端口）。
	// clientIdPrefix 让来访实例的终端观看者与所属实例自己的观看者互不顶替。
	acceptAuthenticatedUpgradeFromPeerKanbanInstanceIngress: (
		request: IncomingMessage,
		socket: Socket,
		head: Buffer,
		options: { clientIdPrefix: string },
	) => void;
	// 计划内 handover：以 1012（Service Restart）关闭全部终端连接，浏览器据此提示「正在热重启」并立即开始重连。
	closeBrowserConnectionsBecauseRuntimeIsRestarting: () => void;
	close: () => Promise<void>;
}

interface IoOutputState {
	enqueueOutput: (chunk: Buffer) => void;
	acknowledgeOutput: (bytes: number) => void;
	/**
	 * 把未确认字节数清零并重新评估背压。
	 *
	 * 存在的理由是一处真实的跨 socket 记账错位：output_ack 从 control socket 上来，却记在 io socket 的
	 * 状态里。control 抖断重连时这份计数不会归零（只有 io 重连才会重建 IoOutputState），丢掉的那批 ack
	 * 永远补不回来——残值若卡在低水位之上且曾越过高水位，canResumeOutput 将永不为真，PTY 永久暂停。
	 * control 重连本身就意味着这条 viewer 要重走一遍 restore 握手、屏幕会被一份新快照整段覆盖，
	 * 在途字节全部作废，所以此刻归零不但安全，而且是唯一正确的对账方式。
	 */
	resetUnacknowledgedOutputAccounting: () => void;
	suspendOutputForViewer: () => void;
	dispose: () => void;
}

// One PTY session can have many browser viewers at the same time.
// Keep shared stream ownership at the task level, then isolate restore,
// buffering, and socket replacement per clientId so one tab cannot evict another.
interface TerminalViewerRestoreAttempt {
	identity: {
		streamGenerationId: string;
		outputVersion: number;
		restoreRequestSequenceNumber: number;
	};
	startedAtMs: number;
	mirrorTiming: TerminalRestoreSnapshotTiming;
	isMirrorCurrent: (() => boolean) | null;
	transmissionStartedAt: number | null;
	transmissionComplete: boolean;
	transportToReceiptAckMs: number | null;
	snapshotByteLength: number | null;
	sentChunkCount: number;
	receivedChunkCount: number;
	parsedByteLength: number;
}

interface TerminalViewerState {
	clientId: string;
	outputDemand: "continuous_output" | "awaiting_restore_snapshot" | "paused_output";
	restoreRequestSequenceNumber: number;
	restoreAttempt: TerminalViewerRestoreAttempt | null;
	pendingOutputChunks: Buffer[];
	pendingOutputByteLength: number;
	restoreComplete: boolean;
	restoreHandshakeCompletionTimeoutTimer: ReturnType<typeof setTimeout> | null;
	ioState: IoOutputState | null;
	ioSocket: WebSocket | null;
	ioInputRevoked: boolean;
	controlSocket: WebSocket | null;
	detachControlListener: (() => void) | null;
	appendPendingOutput: (chunk: Buffer) => void;
	resetPendingOutput: () => void;
	flushPendingOutput: () => void;
	evictUnrestoredViewer: (reason: string) => void;
	finishRestoreAttempt: (
		outcome: "completed" | "cancelled" | "failed",
		reason: string,
		browserParseMs?: number,
	) => void;
	renewRestoreProgressDeadline: () => void;
	clearRestoreHandshakeCompletionTimeoutTimer: () => void;
}

interface TerminalStreamState {
	outputVersion: number;
	streamGenerationId: string;
	viewers: Map<string, TerminalViewerState>;
	// There is one real terminal process, but many browser tabs can watch it.
	// If one tab falls behind, we pause the shared PTY so it does not get flooded.
	// We cannot let a faster tab resume on its own, because the slower tab is still behind.
	// VS Code does the same basic thing for one terminal view by tracking unacknowledged
	// output and pausing once it crosses a high watermark, then resuming below a low watermark.
	// Our extra wrinkle is that one PTY can have many viewers, so we track every backpressured
	// viewer here and only resume once the last slow viewer catches up or disconnects.
	backpressuredViewerIds: Set<string>;
	detachOutputListener: (() => void) | null;
}

const OUTPUT_BATCH_INTERVAL_MS = 4;
const LOW_LATENCY_CHUNK_BYTES = 256;
const LOW_LATENCY_IDLE_WINDOW_MS = 5;
// 单个 IO 帧的大小上限。批处理窗口内攒下的输出可能拼成数百 KB 的巨帧,而客户端 xterm 对单个
// chunk 是整段同步解析(WriteBuffer 的 12ms 时间预算只在 chunk 之间检查)——巨帧意味着一次
// 超长解析、write 回调与 output_ack 大幅推迟,进而触发 ack 背压暂停 PTY、冻结键盘回显。
// 分帧后客户端逐帧解析/逐帧 ack,未确认字节平滑收敛。取值与 OUTPUT_BUFFER_HIGH_WATER_MARK_BYTES
// 对齐:单帧不会仅凭 ws.bufferedAmount 一项瞬时越过 socket 高水位。
const OUTPUT_FRAME_MAX_BYTES = 16 * 1024;
// EXPERIMENT_NODE: 以冻结语料的远程延迟、暂停占比和内存测量持续校准有界发送窗口。
const OUTPUT_BUFFER_HIGH_WATER_MARK_BYTES = 256 * 1024;
const OUTPUT_BUFFER_LOW_WATER_MARK_BYTES = 64 * 1024;
const OUTPUT_ACK_HIGH_WATER_MARK_BYTES = 400_000;
const OUTPUT_ACK_LOW_WATER_MARK_BYTES = 200_000;
const OUTPUT_RESUME_CHECK_INTERVAL_MS = 16;
// [tui-freeze] 诊断:PTY 被 ack 背压暂停期间,新按键的 shell 回显完全停产——用户体感即
// 「键盘输入冻结」。暂停超过该阈值才打日志,短暂正常流控不刷屏。
const OUTPUT_BACKPRESSURE_PAUSE_WARN_THRESHOLD_MS = 200;
// 背压暂停的时长上限。既有设计写明「只有最后一个慢 viewer 追上**或断开**才 resume」——但从来没有
// 任何东西保证这两件事会发生:一条半开的 socket 既不 drain 也不 close,它的 unack 计数就永远停在
// 高水位之上,共享 PTY 于是被这一个 viewer 永久按住,其他标签页跟着一起哑。超过这个时长就直接把这条
// viewer 逐出(terminate → close → ioState.dispose → resume),宁可断一个人,不能拖死一条 PTY。
const MAX_OUTPUT_BACKPRESSURE_PAUSE_BEFORE_EVICTING_VIEWER_MS = 30_000;
// 只有有效接收或解析进展才能续期；停滞或总期限耗尽就淘汰观看连接，不能在未知屏幕上续写。
const RESTORE_HANDSHAKE_COMPLETION_TIMEOUT_MS = 10_000;
const RESTORE_HANDSHAKE_TOTAL_TIMEOUT_MS = 60_000;
const RESTORE_SNAPSHOT_CHUNK_MAXIMUM_UTF8_BYTES = 64 * 1024;
const RESTORE_SNAPSHOT_MAXIMUM_UTF8_BYTES = 64 * 1024 * 1024;
// 溢出只淘汰观看连接；Agent 和权威 mirror 继续运行，重连必须重新握手。
const MAX_PENDING_OUTPUT_BYTES_BUFFERED_DURING_RESTORE_HANDSHAKE = 4 * 1024 * 1024;
// WebSocket 心跳。半开连接(睡眠唤醒、NAT 空闲超时、中间盒静默丢弃)不会触发 close 事件:socket 停在
// OPEN、字节永不到达、客户端也就永不重连。ping/pong 是唯一能把这种「看起来还连着」的连接判死的手段。
const WEBSOCKET_HEARTBEAT_PING_INTERVAL_MS = 20_000;
const MAX_CONSECUTIVE_MISSED_WEBSOCKET_HEARTBEAT_PONGS_BEFORE_TERMINATE = 2;

function getWebSocketTransportSocket(ws: WebSocket): Socket | null {
	const transportSocket = (ws as WebSocket & { _socket?: Socket })._socket;
	return transportSocket ?? null;
}

function rawDataToBuffer(message: RawData): Buffer {
	if (typeof message === "string") {
		return Buffer.from(message, "utf8");
	}
	if (Buffer.isBuffer(message)) {
		return message;
	}
	if (Array.isArray(message)) {
		return Buffer.concat(message.map((part) => rawDataToBuffer(part)));
	}
	return Buffer.from(message);
}

function parseWebSocketPayload(message: RawData) {
	try {
		const text = typeof message === "string" ? message : message.toString("utf8");
		const parsed = JSON.parse(text) as unknown;
		return parseTerminalWsClientMessage(parsed);
	} catch {
		return null;
	}
}

const peerByTerminalSocket = new WeakMap<WebSocket, string>();
function sendControlMessage(ws: WebSocket, message: RuntimeTerminalWsServerMessage): void {
	if (ws.readyState !== ws.OPEN) {
		return;
	}
	const payload = JSON.stringify(message);
	ws.send(payload);
	recordNetworkMessage("terminal.control", payload, false, peerByTerminalSocket.get(ws));
}

function buildConnectionKey(workspaceId: string, taskId: string): string {
	return `${workspaceId}:${taskId}`;
}

function getTerminalClientId(url: URL): string {
	return url.searchParams.get("clientId")?.trim() || "legacy";
}

export function createTerminalWebSocketBridge({
	server,
	resolveTerminalManager,
	isTerminalIoWebSocketPath,
	isTerminalControlWebSocketPath,
	validateUpgradeSession,
}: CreateTerminalWebSocketBridgeRequest): TerminalWebSocketBridge {
	const activeSockets = new Set<Socket>();
	// 已连接的浏览器也可能早于切换申请。提交时同步撤销写权限，退出锁后关连接，按键和控制帧不读盘。
	const connections = new Set<TerminalAccess>();
	const unsubscribe = subscribeToCommittedBoardChanges((workspaceId, previous, board, sessions) => {
		if (!connections.size) return;
		const protectedCards = new Map<string, RuntimeBoardCard>();
		if (previous !== board)
			for (const column of board.columns)
				for (const card of column.cards) if (isLocalChatProtectedCard(card)) protectedCards.set(card.id, card);
		for (const access of connections) {
			if (access.workspaceId !== workspaceId || access.revoked) continue;
			const card = protectedCards.get(access.taskId);
			if (
				!(card && terminalAccessBlocked(card, access.remote)) &&
				!(access.remote && isLocalNativeChatSession(sessions[access.taskId]))
			)
				continue;
			access.revoked = true;
			queueMicrotask(() => access.ws?.close(1008, "Terminal access revoked."));
		}
	});
	// IO 与控制通道成对连接，复用同一份在途读取。确认资格前禁止接管控制器或触发自动恢复。
	const loadingBoards = new Map<string, Promise<RuntimeBoardData>>();
	const localBoard = (workspaceId: string) => {
		let pending = loadingBoards.get(workspaceId);
		if (!pending) {
			pending = loadWorkspaceBoardById(workspaceId, { requireCompleteRead: true }).finally(() =>
				loadingBoards.delete(workspaceId),
			);
			loadingBoards.set(workspaceId, pending);
		}
		return pending;
	};
	const terminalStreamStates = new Map<string, TerminalStreamState>();
	server.on("connection", (socket: Socket) => {
		socket.setNoDelay(true);
		activeSockets.add(socket);
		socket.on("close", () => {
			activeSockets.delete(socket);
		});
	});

	const ioServer = new WebSocketServer({ noServer: true, perMessageDeflate: RUNTIME_WEBSOCKET_COMPRESSION_OPTIONS });
	const controlServer = new WebSocketServer({
		noServer: true,
		perMessageDeflate: RUNTIME_WEBSOCKET_COMPRESSION_OPTIONS,
	});

	const getOrCreateTerminalStreamState = (connectionKey: string): TerminalStreamState => {
		const existing = terminalStreamStates.get(connectionKey);
		if (existing) {
			return existing;
		}
		const created: TerminalStreamState = {
			viewers: new Map(),
			outputVersion: 0,
			streamGenerationId: randomUUID(),
			backpressuredViewerIds: new Set(),
			detachOutputListener: null,
		};
		terminalStreamStates.set(connectionKey, created);
		return created;
	};

	const cleanupTerminalStreamStateIfUnused = (connectionKey: string): void => {
		const state = terminalStreamStates.get(connectionKey);
		if (!state || state.viewers.size > 0) {
			return;
		}
		state.detachOutputListener?.();
		state.detachOutputListener = null;
		terminalStreamStates.delete(connectionKey);
	};

	const getOrCreateViewerState = (
		streamState: TerminalStreamState,
		clientId: string,
		taskId: string,
		workspaceId: string,
	): TerminalViewerState => {
		const existing = streamState.viewers.get(clientId);
		if (existing) {
			return existing;
		}
		const created: TerminalViewerState = {
			clientId,
			outputDemand: "continuous_output",
			restoreRequestSequenceNumber: 0,
			restoreAttempt: null,
			pendingOutputChunks: [],
			pendingOutputByteLength: 0,
			restoreComplete: false,
			restoreHandshakeCompletionTimeoutTimer: null,
			ioState: null,
			ioSocket: null,
			ioInputRevoked: false,
			controlSocket: null,
			detachControlListener: null,
			appendPendingOutput: (chunk: Buffer) => {
				created.pendingOutputChunks.push(chunk);
				created.pendingOutputByteLength += chunk.byteLength;
				if (created.pendingOutputByteLength <= MAX_PENDING_OUTPUT_BYTES_BUFFERED_DURING_RESTORE_HANDSHAKE) {
					return;
				}
				created.evictUnrestoredViewer("pending-buffer-overflow");
			},
			resetPendingOutput: () => {
				created.pendingOutputChunks = [];
				created.pendingOutputByteLength = 0;
			},
			flushPendingOutput: () => {
				if (!created.restoreComplete || !created.ioState || created.pendingOutputChunks.length === 0) {
					return;
				}
				const flushedChunks = created.pendingOutputChunks;
				created.resetPendingOutput();
				for (const chunk of flushedChunks) {
					created.ioState.enqueueOutput(chunk);
				}
			},
			evictUnrestoredViewer: (reason) => {
				const rejectedRestoreSequence = created.restoreAttempt?.identity.restoreRequestSequenceNumber;
				if (created.restoreAttempt) created.finishRestoreAttempt("failed", reason);
				else
					logTuiFreezeWarning(
						`[tui-freeze] restore-viewer-evicted ${JSON.stringify({ workspaceId, taskId, clientId, reason, pendingBytes: created.pendingOutputByteLength })}`,
					);
				created.outputDemand = "paused_output";
				created.resetPendingOutput();
				created.ioState?.suspendOutputForViewer();
				const control = created.controlSocket;
				if (
					reason === "snapshot-mirror-replaced" &&
					rejectedRestoreSequence !== undefined &&
					control &&
					control.readyState === control.OPEN
				) {
					// 由 control 通知确认失败，浏览器收到原因后成对重连，避免 IO 先断掩盖该失败。
					created.ioInputRevoked = true;
					control.close(
						TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_CODE,
						`${TERMINAL_RESTORE_MIRROR_REPLACED_CLOSE_REASON_PREFIX}${rejectedRestoreSequence}`,
					);
					return;
				}
				created.ioSocket?.terminate();
				control?.terminate();
			},
			finishRestoreAttempt: (outcome, reason, browserParseMs) => {
				const attempt = created.restoreAttempt;
				created.restoreAttempt = null;
				created.clearRestoreHandshakeCompletionTimeoutTimer();
				if (!attempt) return;
				const { enqueuedAt, queueMs, serializeMs, cacheHit } = attempt.mirrorTiming;
				const details = {
					workspaceId,
					taskId,
					clientId,
					...attempt.identity,
					outcome,
					reason,
					mirrorQueueMs: queueMs,
					mirrorQueueWaitUntilCancelMs:
						queueMs === null && enqueuedAt !== null ? performance.now() - enqueuedAt : null,
					serializeMs,
					cacheHit,
					transportToReceiptAckMs: attempt.transportToReceiptAckMs,
					browserParseMs: browserParseMs ?? null,
					snapshotBytes: attempt.snapshotByteLength,
					sentChunks: attempt.sentChunkCount,
					receivedChunks: attempt.receivedChunkCount,
					parsedBytes: attempt.parsedByteLength,
					pendingOutputBytes: created.pendingOutputByteLength,
				};
				const log = outcome === "failed" ? logTuiFreezeWarning : logTuiFreezeInfo;
				log(`[tui-freeze] terminal-restore ${JSON.stringify(details)}`);
			},
			renewRestoreProgressDeadline: () => {
				created.clearRestoreHandshakeCompletionTimeoutTimer();
				const attempt = created.restoreAttempt;
				if (!attempt) return;
				const remainingMs = RESTORE_HANDSHAKE_TOTAL_TIMEOUT_MS - (Date.now() - attempt.startedAtMs);
				created.restoreHandshakeCompletionTimeoutTimer = setTimeout(
					() => created.evictUnrestoredViewer("handshake-timeout"),
					Math.max(0, Math.min(RESTORE_HANDSHAKE_COMPLETION_TIMEOUT_MS, remainingMs)),
				);
				created.restoreHandshakeCompletionTimeoutTimer.unref?.();
			},
			clearRestoreHandshakeCompletionTimeoutTimer: () => {
				if (created.restoreHandshakeCompletionTimeoutTimer !== null) {
					clearTimeout(created.restoreHandshakeCompletionTimeoutTimer);
					created.restoreHandshakeCompletionTimeoutTimer = null;
				}
			},
		};
		streamState.viewers.set(clientId, created);
		return created;
	};

	const cleanupViewerStateIfUnused = (
		connectionKey: string,
		streamState: TerminalStreamState,
		viewerState: TerminalViewerState,
	): void => {
		if (viewerState.ioSocket || viewerState.controlSocket) {
			return;
		}
		viewerState.detachControlListener?.();
		viewerState.detachControlListener = null;
		viewerState.clearRestoreHandshakeCompletionTimeoutTimer();
		viewerState.resetPendingOutput();
		streamState.viewers.delete(viewerState.clientId);
		cleanupTerminalStreamStateIfUnused(connectionKey);
	};

	const createIoOutputState = (
		ws: WebSocket,
		streamState: TerminalStreamState,
		clientId: string,
		taskId: string,
		terminalManager: TerminalSessionService,
	): IoOutputState => {
		let pendingOutputChunks: Buffer[] = [];
		let outputFlushTimer: ReturnType<typeof setTimeout> | null = null;
		let lastOutputSentAt = 0;
		let outputPaused = false;
		let resumeCheckTimer: ReturnType<typeof setTimeout> | null = null;
		// Same idea as VS Code terminal flow control: count output that has been sent
		// but not yet acknowledged as committed by the terminal renderer. We also look
		// at the websocket's own bufferedAmount so we catch both xterm lag and socket lag.
		let unacknowledgedOutputBytes = 0;
		let outputPausedAt: number | null = null;
		let outputPauseReason: "ack-high-water" | "socket-buffered" | null = null;
		let backpressureEvictionTimer: ReturnType<typeof setTimeout> | null = null;

		const clearBackpressureEvictionTimer = () => {
			if (backpressureEvictionTimer !== null) {
				clearTimeout(backpressureEvictionTimer);
				backpressureEvictionTimer = null;
			}
		};

		const armBackpressureEvictionTimer = () => {
			clearBackpressureEvictionTimer();
			backpressureEvictionTimer = setTimeout(() => {
				backpressureEvictionTimer = null;
				if (!outputPaused) {
					return;
				}
				logTuiFreezeWarning(
					`[tui-freeze] output-backpressure-eviction taskId=${taskId} clientId=${clientId} pausedForMs=${outputPausedAt === null ? "unknown" : Date.now() - outputPausedAt} reason=${outputPauseReason ?? "unknown"} unackBytes=${unacknowledgedOutputBytes} socketBufferedBytes=${ws.bufferedAmount}`,
				);
				// terminate 而不是 close：会拖到这一步的往往正是那种「关不掉」的半开连接，close 只是排一个
				// 可能永远发不出去的关闭帧。terminate 直接销毁底层 socket，close 事件随之触发，
				// dispose 在那条路径上把自己从 backpressuredViewerIds 摘掉并放开共享 PTY。
				try {
					ws.terminate();
				} catch {
					// Ignore termination errors; the close handler still runs the cleanup.
				}
			}, MAX_OUTPUT_BACKPRESSURE_PAUSE_BEFORE_EVICTING_VIEWER_MS);
			backpressureEvictionTimer.unref?.();
		};

		const logOutputPauseEndedIfSlow = (endTrigger: "resume" | "dispose") => {
			if (outputPausedAt === null) {
				return;
			}
			const pauseDurationMs = Date.now() - outputPausedAt;
			if (pauseDurationMs >= OUTPUT_BACKPRESSURE_PAUSE_WARN_THRESHOLD_MS) {
				logTuiFreezeWarning(
					`[tui-freeze] output-backpressure taskId=${taskId} clientId=${clientId} durationMs=${pauseDurationMs} reason=${outputPauseReason ?? "unknown"} endTrigger=${endTrigger} unackBytes=${unacknowledgedOutputBytes} socketBufferedBytes=${ws.bufferedAmount}`,
				);
			}
			outputPausedAt = null;
			outputPauseReason = null;
		};

		const shouldPauseOutput = () =>
			ws.bufferedAmount >= OUTPUT_BUFFER_HIGH_WATER_MARK_BYTES ||
			unacknowledgedOutputBytes >= OUTPUT_ACK_HIGH_WATER_MARK_BYTES;

		const canResumeOutput = () =>
			ws.bufferedAmount < OUTPUT_BUFFER_LOW_WATER_MARK_BYTES &&
			unacknowledgedOutputBytes < OUTPUT_ACK_LOW_WATER_MARK_BYTES;

		const clearResumeCheck = () => {
			if (resumeCheckTimer !== null) {
				clearTimeout(resumeCheckTimer);
				resumeCheckTimer = null;
			}
			const transportSocket = getWebSocketTransportSocket(ws);
			transportSocket?.removeListener("drain", checkResumeAfterBackpressure);
		};

		const checkResumeAfterBackpressure = () => {
			if (!outputPaused) {
				clearResumeCheck();
				return;
			}
			if (ws.readyState !== ws.OPEN) {
				return;
			}
			if (canResumeOutput()) {
				outputPaused = false;
				logOutputPauseEndedIfSlow("resume");
				clearResumeCheck();
				clearBackpressureEvictionTimer();
				streamState.backpressuredViewerIds.delete(clientId);
				if (streamState.backpressuredViewerIds.size === 0) {
					terminalManager.resumeOutput(taskId);
				}
				// 暂停期间 flushOutputBatch 会把未发送的余帧退回 pendingOutputChunks;这里没有
				// 定时器在等的话必须主动续发,否则余帧要等到下一次 PTY 输出才会被捎带出去。
				if (pendingOutputChunks.length > 0 && outputFlushTimer === null) {
					flushOutputBatch();
				}
				return;
			}
			scheduleResumeCheck();
		};

		const scheduleResumeCheck = () => {
			if (!outputPaused) {
				return;
			}
			clearResumeCheck();
			const transportSocket = getWebSocketTransportSocket(ws);
			transportSocket?.once("drain", checkResumeAfterBackpressure);
			resumeCheckTimer = setTimeout(() => {
				resumeCheckTimer = null;
				checkResumeAfterBackpressure();
			}, OUTPUT_RESUME_CHECK_INTERVAL_MS);
		};

		const checkBackpressureAfterSend = (chunk: Buffer) => {
			if (outputPaused || ws.readyState !== ws.OPEN) {
				return;
			}
			unacknowledgedOutputBytes += chunk.byteLength;
			if (shouldPauseOutput()) {
				outputPaused = true;
				outputPausedAt = Date.now();
				outputPauseReason =
					unacknowledgedOutputBytes >= OUTPUT_ACK_HIGH_WATER_MARK_BYTES ? "ack-high-water" : "socket-buffered";
				const previouslyPaused = streamState.backpressuredViewerIds.size > 0;
				streamState.backpressuredViewerIds.add(clientId);
				if (!previouslyPaused) {
					terminalManager.pauseOutput(taskId);
				}
				scheduleResumeCheck();
				armBackpressureEvictionTimer();
			}
		};

		const sendOutputChunk = (chunk: Buffer) => {
			if (ws.readyState !== ws.OPEN) {
				return;
			}
			ws.send(chunk);
			recordNetworkMessage("terminal.io", chunk, false, peerByTerminalSocket.get(ws));
			lastOutputSentAt = Date.now();
			checkBackpressureAfterSend(chunk);
		};

		const flushOutputBatch = () => {
			outputFlushTimer = null;
			if (pendingOutputChunks.length === 0 || ws.readyState !== ws.OPEN) {
				pendingOutputChunks = [];
				return;
			}
			if (outputPaused) {
				// 已处于背压暂停:保留 pendingOutputChunks 不发送,等 checkResumeAfterBackpressure
				// 的 resume 分支重新触发 flush。暂停期间发出的帧不会计入 unacknowledgedOutputBytes
				// (checkBackpressureAfterSend 在 paused 时直接返回),客户端对它们的 ack 会把计数
				// 提前打到低水位、过早 resume PTY,让大批量输出绕过流控直灌渲染队列。
				return;
			}
			const batchedOutput = Buffer.concat(pendingOutputChunks);
			pendingOutputChunks = [];
			// 按帧上限切片发送(subarray 零拷贝)。字节流内容与顺序不变,仅消息边界变化——客户端
			// 流式 TextDecoder + xterm 增量解析器对任意切点(跨帧 ANSI / UTF-8 断裂)均安全。
			// 逐帧走 sendOutputChunk 保持逐帧背压记账。
			for (let frameOffset = 0; frameOffset < batchedOutput.byteLength; frameOffset += OUTPUT_FRAME_MAX_BYTES) {
				if (outputPaused) {
					// 上一帧触发了背压暂停:立即停发,把余帧退回队首等 resume 后续传。本函数全程
					// 同步,循环期间不会有交错 enqueue,unshift 保证余帧排在暂停期间新到 chunk 之前。
					pendingOutputChunks.unshift(batchedOutput.subarray(frameOffset));
					return;
				}
				sendOutputChunk(batchedOutput.subarray(frameOffset, frameOffset + OUTPUT_FRAME_MAX_BYTES));
			}
		};

		return {
			enqueueOutput: (chunk: Buffer) => {
				const now = Date.now();
				// !outputPaused:暂停期间低延迟路径若直发,该帧同样不计入 unacknowledgedOutputBytes
				// 记账(与 flushOutputBatch 的暂停停发同一漏洞),必须排队等 resume。
				const shouldSendImmediately =
					!outputPaused &&
					pendingOutputChunks.length === 0 &&
					outputFlushTimer === null &&
					chunk.byteLength <= LOW_LATENCY_CHUNK_BYTES &&
					now - lastOutputSentAt >= LOW_LATENCY_IDLE_WINDOW_MS;
				if (shouldSendImmediately) {
					sendOutputChunk(chunk);
					return;
				}
				pendingOutputChunks.push(chunk);
				if (outputFlushTimer === null) {
					outputFlushTimer = setTimeout(flushOutputBatch, OUTPUT_BATCH_INTERVAL_MS);
				}
			},
			acknowledgeOutput: (bytes: number) => {
				unacknowledgedOutputBytes = Math.max(0, unacknowledgedOutputBytes - Math.max(0, Math.floor(bytes)));
				checkResumeAfterBackpressure();
			},
			suspendOutputForViewer: () => {
				if (outputFlushTimer !== null) {
					clearTimeout(outputFlushTimer);
					outputFlushTimer = null;
				}
				pendingOutputChunks = [];
				unacknowledgedOutputBytes = 0;
				clearResumeCheck();
				clearBackpressureEvictionTimer();
				if (outputPaused) {
					outputPaused = false;
					logOutputPauseEndedIfSlow("dispose");
					streamState.backpressuredViewerIds.delete(clientId);
					if (streamState.backpressuredViewerIds.size === 0) terminalManager.resumeOutput(taskId);
				}
			},
			resetUnacknowledgedOutputAccounting: () => {
				unacknowledgedOutputBytes = 0;
				checkResumeAfterBackpressure();
			},
			dispose: () => {
				if (outputFlushTimer !== null) {
					clearTimeout(outputFlushTimer);
					outputFlushTimer = null;
				}
				clearResumeCheck();
				clearBackpressureEvictionTimer();
				if (outputPaused) {
					outputPaused = false;
					logOutputPauseEndedIfSlow("dispose");
					streamState.backpressuredViewerIds.delete(clientId);
					if (streamState.backpressuredViewerIds.size === 0) {
						terminalManager.resumeOutput(taskId);
					}
				}
				pendingOutputChunks = [];
			},
		};
	};

	const ensureOutputListener = (
		streamState: TerminalStreamState,
		taskId: string,
		terminalManager: TerminalSessionService,
	): void => {
		if (streamState.detachOutputListener) {
			return;
		}
		// Attach PTY output once per task session and fan it out to every viewer.
		// Earlier code attached per websocket, which made the same task effectively
		// last-viewer-wins across tabs.
		streamState.detachOutputListener = terminalManager.attach(taskId, {
			onOutput: (chunk) => {
				streamState.outputVersion += 1;
				for (const viewerState of streamState.viewers.values()) {
					if (viewerState.outputDemand === "paused_output") continue;
					if (viewerState.restoreComplete && viewerState.ioState) {
						viewerState.ioState.enqueueOutput(chunk);
						continue;
					}
					viewerState.appendPendingOutput(chunk);
				}
			},
		});
	};

	// 周期 ping,连续若干次收不到 pong 即判死。没有这一层的话,半开连接会一直停在 OPEN:服务端以为
	// 还连着(继续往一个黑洞里发字节、继续等一个永远不来的 restore_complete / output_ack),客户端也
	// 因为没有 close 事件而不会重连。返回值是解绑函数,由各自的 close 处理器调用。
	const attachWebSocketHeartbeat = (ws: WebSocket, socketRole: "io" | "control", taskId: string, clientId: string) => {
		let consecutiveMissedPongCount = 0;
		const handlePong = () => {
			consecutiveMissedPongCount = 0;
		};
		ws.on("pong", handlePong);
		const heartbeatTimer = setInterval(() => {
			if (ws.readyState !== ws.OPEN) {
				return;
			}
			if (consecutiveMissedPongCount >= MAX_CONSECUTIVE_MISSED_WEBSOCKET_HEARTBEAT_PONGS_BEFORE_TERMINATE) {
				logTuiFreezeWarning(
					`[tui-freeze] websocket-heartbeat-timeout taskId=${taskId} clientId=${clientId} socketRole=${socketRole} missedPongs=${consecutiveMissedPongCount}`,
				);
				try {
					ws.terminate();
				} catch {
					// Ignore termination errors; the close handler still runs the cleanup.
				}
				return;
			}
			consecutiveMissedPongCount += 1;
			try {
				ws.ping();
			} catch {
				// Ignore ping errors; the next tick escalates to terminate.
			}
		}, WEBSOCKET_HEARTBEAT_PING_INTERVAL_MS);
		heartbeatTimer.unref?.();
		return () => {
			clearInterval(heartbeatTimer);
			ws.off("pong", handlePong);
		};
	};

	// 鉴权之后的公共部分：按 URL 找到（必要时懒加载）任务的终端管理器并接上对应的 io / control 流。
	const acceptAuthenticatedTerminalUpgrade = (
		request: IncomingMessage,
		socket: Socket,
		head: Buffer,
		url: URL,
		peer?: { clientIdPrefix: string },
	): void => {
		const clientIdPrefix = peer?.clientIdPrefix ?? "";
		const isIoRequest = isTerminalIoWebSocketPath(url.pathname);
		const isControlRequest = isTerminalControlWebSocketPath(url.pathname);
		const taskId = url.searchParams.get("taskId")?.trim();
		const workspaceId = url.searchParams.get("workspaceId")?.trim();
		if ((!isIoRequest && !isControlRequest) || !taskId || !workspaceId) {
			socket.destroy();
			return;
		}
		socket.on("error", () => {
			if (!socket.destroyed) socket.destroy();
		});
		if (isHomeAgentSessionId(taskId)) {
			socket.end(
				"HTTP/1.1 410 Gone\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n" +
					HOME_AGENT_RETIRED_EXECUTION_ERROR,
			);
			return;
		}
		const completeUpgradeWithManager = async (terminalManager: TerminalSessionService | null) => {
			if (socket.destroyed) return;
			if (!terminalManager) {
				socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
				return;
			}
			let terminalAccess: TerminalAccess | undefined;
			// 对端经本机回环转发时仍是远端。先验证具体目标，再接入终端，避免触发会话恢复和控制权变更。
			const remote = !!peer || !isLocalChatRequest(request);
			const shellOwner = parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId(taskId);
			if (remote || (!shellOwner && !isWorkspaceHomeUserShellTerminalSessionTaskId(taskId))) {
				const owner = shellOwner ?? taskId;
				const access: TerminalAccess = { workspaceId, taskId: owner, remote, revoked: false };
				terminalAccess = access;
				connections.add(access);
				socket.once("close", () => connections.delete(access));
				const blocked = remote
					? await targetsNativeChat(workspaceId, { sessionIds: [taskId, owner] }, (id) =>
							terminalManager.getSummary(id),
						).catch(() => true)
					: await localBoard(workspaceId)
							.then((board) =>
								board.columns.some((column) =>
									column.cards.some((card) => card.id === taskId && terminalAccessBlocked(card, false)),
								),
							)
							.catch(() => true);
				if (socket.destroyed) return;
				if (blocked || access.revoked || currentNativeChatSwitch(workspaceId, taskId)?.phase === "switching") {
					socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
					return;
				}
			}
			const targetServer = isIoRequest ? ioServer : controlServer;
			const clientId = `${clientIdPrefix}${getTerminalClientId(url)}`;
			targetServer.handleUpgrade(request, socket, head, (ws: WebSocket) => {
				if (terminalAccess) terminalAccess.ws = ws;
				if (clientIdPrefix.startsWith("peer-")) peerByTerminalSocket.set(ws, clientIdPrefix.slice(5, -1));
				markNetworkUpgrade(
					socket,
					"terminal",
					clientIdPrefix ? "peer-ingress" : "ui",
					clientIdPrefix.startsWith("peer-") ? clientIdPrefix.slice(5, -1) : "",
				);
				targetServer.emit("connection", ws, {
					terminalAccess,
					taskId,
					workspaceId,
					clientId,
					terminalManager,
					chunkedRestoreSupported: url.searchParams.get("restoreProtocolVersion") === "2",
				});
			});
		};
		void Promise.resolve(resolveTerminalManager(workspaceId))
			.then(completeUpgradeWithManager)
			.catch(() => {
				if (!socket.destroyed) socket.destroy();
			});
	};

	server.on("upgrade", (request, socket, head) => {
		try {
			(socket as Socket).setNoDelay(true);
			const upgradeRequest = request as UpgradeRequest;
			// 已被更早的监听接走（例如聚合方把远端项目的终端转给所属实例）：不再处理，更不能当成未知项目断开它。
			if (upgradeRequest.__kanbanUpgradeHandled) {
				return;
			}
			const url = new URL(request.url ?? "/", getKanbanRuntimeOrigin());
			const pathname = url.pathname;
			const isIoRequest = isTerminalIoWebSocketPath(pathname);
			const isControlRequest = isTerminalControlWebSocketPath(pathname);
			if (!isIoRequest && !isControlRequest) {
				return;
			}
			if (handleSocketUpgrade(request, socket).end) {
				return;
			}
			// ── Passcode gate for terminal WebSocket upgrades ─────────────────
			if (validateUpgradeSession !== undefined && !validateUpgradeSession(request.headers.cookie)) {
				(socket as Socket).write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				(socket as Socket).destroy();
				return;
			}
			// ── End passcode gate ─────────────────────────────────────────────
			upgradeRequest.__kanbanUpgradeHandled = true;
			acceptAuthenticatedTerminalUpgrade(request, socket as Socket, head, url);
		} catch {
			socket.destroy();
		}
	});

	ioServer.on("connection", (ws: WebSocket, context: unknown) => {
		ws.on("error", () => ws.terminate());
		const taskId = (context as TerminalWebSocketConnectionContext).taskId;
		const workspaceId = (context as TerminalWebSocketConnectionContext).workspaceId;
		const clientId = (context as TerminalWebSocketConnectionContext).clientId;
		const terminalManager = (context as TerminalWebSocketConnectionContext).terminalManager;
		const connectionKey = buildConnectionKey(workspaceId, taskId);
		terminalManager.recoverStaleSession(taskId);
		const streamState = getOrCreateTerminalStreamState(connectionKey);
		const viewerState = getOrCreateViewerState(streamState, clientId, taskId, workspaceId);
		const previousIoSocket = viewerState.ioSocket;
		viewerState.ioState?.dispose();
		viewerState.ioState = createIoOutputState(ws, streamState, clientId, taskId, terminalManager);
		viewerState.ioSocket = ws;
		viewerState.flushPendingOutput();
		ensureOutputListener(streamState, taskId, terminalManager);
		const detachIoHeartbeat = attachWebSocketHeartbeat(ws, "io", taskId, clientId);
		if (previousIoSocket && previousIoSocket !== ws) {
			previousIoSocket.close(1000, "Replaced by newer terminal stream.");
		}

		ws.on("message", async (rawMessage: RawData) => {
			recordNetworkMessage("terminal.input", rawMessage, true, peerByTerminalSocket.get(ws));
			if (
				viewerState.ioSocket !== ws ||
				viewerState.ioInputRevoked ||
				ws.readyState !== ws.OPEN ||
				(context as TerminalWebSocketConnectionContext).terminalAccess?.revoked ||
				currentNativeChatSwitch(workspaceId, taskId)?.phase === "switching"
			)
				return;
			try {
				// 进程已回收时，保留画面仍可能产生鼠标或焦点报告。没有输入接收者不代表传输故障；
				// 丢弃这些字节并保留 viewer，续跑后的新进程仍可复用同一条连接。
				const summary = terminalManager.writeInput(taskId, rawDataToBuffer(rawMessage));
				if (summary === null) {
					const currentSummary = terminalManager.getSummary(taskId);
					assertRuntimeAgentIsNotRetired(currentSummary?.agentId);
					if (currentSummary) return;
					const persistedState = await loadPersistedWorkspaceStateById(workspaceId);
					const card = persistedState.board.columns
						.flatMap((column) => column.cards)
						.find((entry) => entry.id === taskId);
					assertRuntimeAgentIsNotRetired(persistedState.sessions[taskId]?.agentId ?? card?.agentId);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ws.close(1011, message);
			}
		});

		ws.on("close", (code, reason) => {
			detachIoHeartbeat();
			if (viewerState.ioSocket !== ws) {
				return;
			}
			viewerState.ioSocket = null;
			viewerState.ioState?.dispose();
			viewerState.ioState = null;
			// 前一次快照触发的正常换线可能晚于下一次快照入队，关闭旧 IO 时继续等新 IO。
			const isBrowserReplacingIo =
				code === 1000 && reason.toString() === TERMINAL_IO_CLOSE_REASON_REPLACING_AFTER_SNAPSHOT;
			if (!isBrowserReplacingIo && viewerState.restoreAttempt?.transmissionStartedAt === null) {
				viewerState.evictUnrestoredViewer("io-closed-before-snapshot");
			}
			cleanupViewerStateIfUnused(connectionKey, streamState, viewerState);
		});
	});

	controlServer.on("connection", (ws: WebSocket, context: unknown) => {
		ws.on("error", () => ws.terminate());
		const taskId = (context as TerminalWebSocketConnectionContext).taskId;
		const workspaceId = (context as TerminalWebSocketConnectionContext).workspaceId;
		const clientId = (context as TerminalWebSocketConnectionContext).clientId;
		const chunkedRestoreSupported = (context as TerminalWebSocketConnectionContext).chunkedRestoreSupported;
		const terminalManager = (context as TerminalWebSocketConnectionContext).terminalManager;
		const connectionKey = buildConnectionKey(workspaceId, taskId);
		terminalManager.recoverStaleSession(taskId);
		const streamState = getOrCreateTerminalStreamState(connectionKey);
		const viewerState = getOrCreateViewerState(streamState, clientId, taskId, workspaceId);
		const previousControlSocket = viewerState.controlSocket;
		viewerState.finishRestoreAttempt("cancelled", "control-replaced");
		viewerState.restoreComplete = false;
		viewerState.resetPendingOutput();
		viewerState.controlSocket = ws;
		// control 重连意味着这条 viewer 要重走一遍 restore 握手、屏幕会被新快照整段覆盖，在途字节全部作废。
		// 借这一刻把 io 侧的未确认字节数归零，堵掉「control 抖断丢掉那批 ack → 残值永远压在低水位之上 →
		// PTY 永久暂停」那条路（见 resetUnacknowledgedOutputAccounting 的注释）。
		viewerState.ioState?.resetUnacknowledgedOutputAccounting();
		ensureOutputListener(streamState, taskId, terminalManager);
		const detachControlHeartbeat = attachWebSocketHeartbeat(ws, "control", taskId, clientId);
		viewerState.detachControlListener?.();
		viewerState.detachControlListener = terminalManager.attach(taskId, {
			onState: (summary) => {
				const projected = projectTaskSessionSummaryForBrowser(summary);
				sendControlMessage(ws, {
					type: "state",
					summary: peerByTerminalSocket.has(ws) ? projectSessionSummaryForPeerV1(projected) : projected,
				});
			},
			onExit: (code, details) => {
				sendControlMessage(ws, {
					type: "exit",
					code,
					...(details?.reason ? { reason: details.reason } : {}),
				});
			},
		});
		if (previousControlSocket && previousControlSocket !== ws) {
			previousControlSocket.close(1000, "Replaced by newer terminal control connection.");
		}

		const verifyRestoreMirror = (attempt: TerminalViewerRestoreAttempt): boolean => {
			if (attempt.isMirrorCurrent?.() !== false) return true;
			viewerState.evictUnrestoredViewer("snapshot-mirror-replaced");
			return false;
		};

		// Re-enter the restore handshake for this viewer: stop forwarding live output
		// (it buffers into pendingOutputChunks until restore_complete) and send a fresh
		// snapshot. Used both on initial connect and when a hidden tab returns and asks
		// to jump straight to the latest screen via request_restore.
		const sendRestoreSnapshot = (): void => {
			viewerState.finishRestoreAttempt("cancelled", "superseded");
			viewerState.outputDemand = "awaiting_restore_snapshot";
			const identity = {
				streamGenerationId: streamState.streamGenerationId,
				outputVersion: streamState.outputVersion,
				restoreRequestSequenceNumber: ++viewerState.restoreRequestSequenceNumber,
			};
			const attempt: TerminalViewerRestoreAttempt = {
				identity,
				startedAtMs: Date.now(),
				mirrorTiming: { enqueuedAt: null, queueMs: null, serializeMs: null, cacheHit: null },
				isMirrorCurrent: null,
				transmissionStartedAt: null,
				transmissionComplete: false,
				transportToReceiptAckMs: null,
				snapshotByteLength: null,
				sentChunkCount: 0,
				receivedChunkCount: 0,
				parsedByteLength: 0,
			};
			viewerState.restoreAttempt = attempt;
			viewerState.restoreComplete = false;
			viewerState.resetPendingOutput();
			viewerState.renewRestoreProgressDeadline();
			const isCurrentRestore = () =>
				viewerState.controlSocket === ws && viewerState.restoreAttempt === attempt && ws.readyState === ws.OPEN;
			void terminalManager
				.getRestoreSnapshot(taskId, { isCurrent: isCurrentRestore, timing: attempt.mirrorTiming })
				.then(async (result) => {
					if (!isCurrentRestore()) return;
					if (result.kind === "obsolete") {
						viewerState.evictUnrestoredViewer("snapshot-mirror-replaced");
						return;
					}
					attempt.isMirrorCurrent = result.isMirrorCurrent;
					if (!verifyRestoreMirror(attempt)) return;
					const { snapshot } = result;
					attempt.transmissionStartedAt = performance.now();
					if (chunkedRestoreSupported) {
						const snapshotBytes = Buffer.from(snapshot?.snapshot ?? "", "utf8");
						attempt.snapshotByteLength = snapshotBytes.byteLength;
						if (snapshotBytes.byteLength > RESTORE_SNAPSHOT_MAXIMUM_UTF8_BYTES) {
							viewerState.evictUnrestoredViewer("snapshot-too-large");
							return;
						}
						sendControlMessage(ws, {
							type: "restore_begin",
							...identity,
							outputDemandProtocolVersion: 1,
							viewerActivityProtocolVersion: 1,
							snapshotByteLength: snapshotBytes.byteLength,
							cols: snapshot?.cols ?? null,
							rows: snapshot?.rows ?? null,
						});
						for (let offset = 0; offset < snapshotBytes.byteLength; ) {
							if (!isCurrentRestore() || !verifyRestoreMirror(attempt)) return;
							let end = Math.min(offset + RESTORE_SNAPSHOT_CHUNK_MAXIMUM_UTF8_BYTES, snapshotBytes.byteLength);
							while (end < snapshotBytes.byteLength && (snapshotBytes[end]! & 0xc0) === 0x80) end -= 1;
							const message: RuntimeTerminalWsServerMessage = {
								type: "restore_chunk",
								...identity,
								chunkSequenceNumber: attempt.sentChunkCount++,
								snapshotPart: snapshotBytes.subarray(offset, end).toString("utf8"),
							};
							await new Promise<void>((resolve, reject) => {
								const payload = JSON.stringify(message);
								ws.send(payload, (error) => (error ? reject(error) : resolve()));
								recordNetworkMessage("terminal.restore", payload, false, peerByTerminalSocket.get(ws));
							});
							offset = end;
						}
						if (isCurrentRestore() && verifyRestoreMirror(attempt)) {
							attempt.transmissionComplete = true;
							sendControlMessage(ws, {
								type: "restore_end",
								...identity,
								chunkCount: attempt.sentChunkCount,
							});
						}
						return;
					}
					attempt.snapshotByteLength = Buffer.byteLength(snapshot?.snapshot ?? "", "utf8");
					attempt.transmissionComplete = true;
					sendControlMessage(ws, {
						type: "restore",
						outputDemandProtocolVersion: 1,
						viewerActivityProtocolVersion: 1,
						...identity,
						snapshot: snapshot?.snapshot ?? "",
						cols: snapshot?.cols ?? null,
						rows: snapshot?.rows ?? null,
					});
				})
				.catch(() => {
					if (isCurrentRestore()) viewerState.evictUnrestoredViewer("snapshot-read-or-send-failed");
				});
		};
		sendRestoreSnapshot();

		ws.on("message", (rawMessage: RawData) => {
			recordNetworkMessage("terminal.input", rawMessage, true, peerByTerminalSocket.get(ws));
			if (
				viewerState.controlSocket !== ws ||
				ws.readyState !== ws.OPEN ||
				(context as TerminalWebSocketConnectionContext).terminalAccess?.revoked ||
				currentNativeChatSwitch(workspaceId, taskId)?.phase === "switching"
			)
				return;
			const message = parseWebSocketPayload(rawMessage);
			if (!message) {
				sendControlMessage(ws, {
					type: "error",
					message: "Invalid terminal control payload.",
				});
				return;
			}

			if (message.type === "declare_output_demand") {
				if (message.demand === "paused_output") {
					viewerState.finishRestoreAttempt("cancelled", "viewer-paused");
					viewerState.outputDemand = "paused_output";
					viewerState.restoreComplete = false;
					viewerState.restoreRequestSequenceNumber += 1;
					viewerState.resetPendingOutput();
					viewerState.ioState?.suspendOutputForViewer();
				} else if (
					!viewerState.ioInputRevoked &&
					message.demand === "continuous_output" &&
					message.knownOutputVersion === streamState.outputVersion &&
					message.knownStreamGenerationId === streamState.streamGenerationId
				) {
					viewerState.finishRestoreAttempt("cancelled", "current-output-version");
					viewerState.outputDemand = "continuous_output";
					viewerState.restoreComplete = true;
					viewerState.resetPendingOutput();
				} else {
					sendRestoreSnapshot();
				}
				// 暂停已把恢复序号加一，用来拒绝旧 ACK。免快照续传不再发 restore_begin，
				// 必须在这里公布当前序号，客户端才能确认后续输出。
				// 新快照路径会再递增一次，序号由 restore_begin 公布；若本帧提前带上同一个序号，
				// 客户端会把它当成已见代次而丢掉这份快照。
				sendControlMessage(ws, {
					type: "output_demand_state",
					demand: viewerState.outputDemand,
					outputVersion: streamState.outputVersion,
					streamGenerationId: streamState.streamGenerationId,
					...(viewerState.outputDemand === "awaiting_restore_snapshot"
						? {}
						: { restoreRequestSequenceNumber: viewerState.restoreRequestSequenceNumber }),
				});
				return;
			}
			if (message.type === "declare_viewer_activity") {
				if (message.activity === "visible") {
					terminalManager.noteUserActivityForIdleRetention?.(taskId, "terminal_viewer_visible");
				}
				return;
			}
			if (message.type === "resize") {
				terminalManager.resize(taskId, message.cols, message.rows, message.pixelWidth, message.pixelHeight);
				return;
			}

			if (message.type === "stop") {
				// 浏览器随后提交 runtime.stopTaskSession。预约时让显式 Stop 先撤销预约，避免这里的提前退出被当成交棒。
				if (currentNativeChatSwitch(workspaceId, taskId)) return;
				terminalManager.stopTaskSession(taskId);
				return;
			}

			if (message.type === "output_ack") {
				if (
					(chunkedRestoreSupported ||
						message.streamGenerationId !== undefined ||
						message.restoreRequestSequenceNumber !== undefined) &&
					(message.streamGenerationId !== streamState.streamGenerationId ||
						message.restoreRequestSequenceNumber !== viewerState.restoreRequestSequenceNumber)
				)
					return;
				viewerState.ioState?.acknowledgeOutput(message.bytes);
				return;
			}
			if (message.type === "restore_progress") {
				const attempt = viewerState.restoreAttempt;
				if (
					!chunkedRestoreSupported ||
					!attempt ||
					message.restoreRequestSequenceNumber !== attempt.identity.restoreRequestSequenceNumber ||
					message.streamGenerationId !== attempt.identity.streamGenerationId ||
					message.outputVersion !== attempt.identity.outputVersion
				)
					return;
				if (!verifyRestoreMirror(attempt)) return;
				if (
					message.receivedChunkCount < attempt.receivedChunkCount ||
					message.receivedChunkCount > attempt.sentChunkCount ||
					message.parsedByteLength < attempt.parsedByteLength ||
					message.parsedByteLength > (attempt.snapshotByteLength ?? 0)
				)
					return;
				if (
					message.snapshotReceived &&
					attempt.transmissionComplete &&
					attempt.transmissionStartedAt !== null &&
					attempt.transportToReceiptAckMs === null &&
					message.receivedChunkCount === attempt.sentChunkCount
				) {
					attempt.transportToReceiptAckMs = performance.now() - attempt.transmissionStartedAt;
				}
				if (
					message.receivedChunkCount > attempt.receivedChunkCount ||
					message.parsedByteLength > attempt.parsedByteLength
				) {
					attempt.receivedChunkCount = message.receivedChunkCount;
					attempt.parsedByteLength = message.parsedByteLength;
					viewerState.renewRestoreProgressDeadline();
				}
				return;
			}

			if (message.type === "restore_complete") {
				const attempt = viewerState.restoreAttempt;
				if (!attempt?.transmissionComplete) return;
				if (
					chunkedRestoreSupported &&
					(viewerState.ioSocket?.readyState !== ws.OPEN ||
						message.streamGenerationId !== attempt.identity.streamGenerationId ||
						message.outputVersion !== attempt.identity.outputVersion ||
						message.restoreRequestSequenceNumber !== attempt.identity.restoreRequestSequenceNumber)
				)
					return;
				if (
					viewerState.outputDemand === "paused_output" ||
					(message.restoreRequestSequenceNumber !== undefined &&
						message.restoreRequestSequenceNumber !== viewerState.restoreRequestSequenceNumber)
				)
					return;
				if (!verifyRestoreMirror(attempt)) return;
				viewerState.outputDemand = "continuous_output";
				viewerState.restoreComplete = true;
				// 换线可能来自刚拒绝的快照，只有确认本代画面才重新放行输入。
				viewerState.ioInputRevoked = false;
				viewerState.finishRestoreAttempt(
					"completed",
					"restore-complete",
					chunkedRestoreSupported ? message.browserParseMs : undefined,
				);
				viewerState.flushPendingOutput();
				return;
			}

			if (message.type === "request_restore") {
				sendRestoreSnapshot();
			}
		});

		ws.on("close", () => {
			detachControlHeartbeat();
			if (viewerState.controlSocket !== ws) {
				return;
			}
			viewerState.controlSocket = null;
			viewerState.detachControlListener?.();
			viewerState.detachControlListener = null;
			viewerState.finishRestoreAttempt("cancelled", "control-closed");
			cleanupViewerStateIfUnused(connectionKey, streamState, viewerState);
		});
	});

	return {
		acceptAuthenticatedUpgradeFromPeerKanbanInstanceIngress: (request, socket, head, options) => {
			try {
				socket.setNoDelay(true);
				// 入口 server 的连接不经主 server 的 connection 事件，这里补登记，关停时一并断开。
				activeSockets.add(socket);
				socket.once("close", () => activeSockets.delete(socket));
				acceptAuthenticatedTerminalUpgrade(
					request,
					socket,
					head,
					new URL(request.url ?? "/", "http://peer-kanban-instance-ingress"),
					options,
				);
			} catch {
				socket.destroy();
			}
		},
		closeBrowserConnectionsBecauseRuntimeIsRestarting: () => {
			for (const client of [...ioServer.clients, ...controlServer.clients]) {
				try {
					client.close(
						WEBSOCKET_CLOSE_CODE_SERVICE_RESTART,
						WEBSOCKET_CLOSE_REASON_KANBAN_RUNTIME_HANDOVER_RESTART,
					);
				} catch {
					// 连接已在断开中。
				}
			}
		},
		close: async () => {
			unsubscribe();
			for (const client of ioServer.clients) {
				try {
					client.terminate();
				} catch {
					// Ignore websocket termination errors during shutdown.
				}
			}
			for (const client of controlServer.clients) {
				try {
					client.terminate();
				} catch {
					// Ignore websocket termination errors during shutdown.
				}
			}
			await new Promise<void>((resolveCloseWebSockets) => {
				ioServer.close(() => {
					controlServer.close(() => {
						resolveCloseWebSockets();
					});
				});
			});
			for (const socket of activeSockets) {
				try {
					socket.destroy();
				} catch {
					// Ignore socket destroy errors during shutdown.
				}
			}
		},
	};
}
