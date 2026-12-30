import type { RawData } from "ws";
import { WebSocket } from "ws";
import type {
	RuntimeLiveTaskResourceUsageSnapshot,
	RuntimeProjectSummary,
	RuntimeProjectUnavailableReason,
	RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	RuntimeStateStreamSnapshotMessage,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
	type PeerKanbanInstanceReachabilityFailureReasonCode,
} from "../core/peer-kanban-instance-access-contract";
import type { PeerKanbanInstanceOwningAdvertisedAccess } from "../core/peer-kanban-instance-project-catalog-contract";
import {
	buildPeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	PEER_KANBAN_INSTANCE_STATE_STREAM_PATH,
	type PeerKanbanInstanceStateStreamClientMessage,
	peerKanbanInstanceStateStreamServerMessageSchema,
} from "../core/peer-kanban-instance-state-stream-contract";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import { applyRuntimeStateEntityUpdate } from "../core/runtime-state-stream-entity-synchronization";
import { recordNetworkMessage } from "../diagnostics/network-usage";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { notePeerKanbanInstanceAccessTokenRejected } from "../peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import {
	buildPeerKanbanInstanceIngressAuthorizationHeaderValue,
	classifyPeerKanbanInstanceIngressRequestFailure,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import {
	buildPeerKanbanInstanceStateStreamWebSocketOptions,
	PeerKanbanInstanceInsecureDowngradeRejectedError,
	PeerKanbanInstanceTlsCertificateMismatchError,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport";
import { qualifyProjectSummariesFromOwningKanbanInstance } from "../peer-kanban-instance-access/peer-kanban-instance-project-catalog";

// 来访实例的对端状态流客户端：为每个已配对实例维护一条长连接 WebSocket（/api/peer-state/ws），
// 取代 2.5s 整板 HTTP 轮询与 10s 目录轮询。
// - 仅在有本机浏览器连接时激活；无浏览器时优雅关闭，不占后台连接。
// - 遇到旧版所属实例返回 404 时标记不支持并自动回退 HTTP 轮询（冷却一段时间或手动重检时复探）。
// - 遇到 401 立即触发本机撤权观察并停止重连；遇到 426 标为协议版本不兼容。

// 跨洋 / DERP 转发链路冷 TLS 握手实测可达 8.75s，适当放宽 WS 握手超时避免频繁假超时。
const STATE_STREAM_HANDSHAKE_TIMEOUT_MS = 15_000;
const STATE_STREAM_CLIENT_PING_INTERVAL_MS = 15_000;
const STATE_STREAM_CLIENT_MAX_MISSED_PONGS = 2;
const UNSUPPORTED_404_REPROBE_INTERVAL_MS = 5 * 60_000;
// 瞬时读盘异常（project_path_access_could_not_be_verified）仅短时抑制 2.5s 轮询，到期后自动恢复兜底；
// 结构性项目失效（路径丢失 / 非 git 仓）则保持抑制直到目录重新报告 available 或重连。
const TRANSIENT_WORKSPACE_UNAVAILABLE_POLL_SUPPRESSION_TTL_MS = 15_000;

const ACTIVE_RECONNECT_INITIAL_DELAY_MS = 1_000;
const ACTIVE_RECONNECT_MAXIMUM_DELAY_MS = 15_000;
const IDLE_RECONNECT_INITIAL_DELAY_MS = 5_000;
const IDLE_RECONNECT_MAXIMUM_DELAY_MS = 60_000;

export interface PeerKanbanInstanceStateStreamClientCallbacks {
	onConnected: (peerId: string, advertisedAccess: PeerKanbanInstanceOwningAdvertisedAccess) => void;
	onProjectsUpdated: (
		peerId: string,
		projects: RuntimeProjectSummary[],
		advertisedAccess: PeerKanbanInstanceOwningAdvertisedAccess,
	) => void;
	onWorkspaceStateUpdated: (
		peerId: string,
		qualifiedWorkspaceId: string,
		workspaceState: RuntimeWorkspaceStateResponse,
	) => void;
	onTaskSessionSummariesUpdated: (
		peerId: string,
		qualifiedWorkspaceId: string,
		summaries: RuntimeTaskSessionSummary[],
	) => void;
	onTaskResourceUsageSnapshotsUpdated?: (
		peerId: string,
		qualifiedWorkspaceId: string,
		snapshots: RuntimeLiveTaskResourceUsageSnapshot[],
	) => void;
	onQueuedTaskPromptDeliveriesUpdated?: (
		peerId: string,
		qualifiedWorkspaceId: string,
		projectedEntriesByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	) => void;
	onUnreadHandoffTasksSnapshot?: (
		peerId: string,
		qualifiedUnreadTaskIdsByWorkspaceId: Record<string, string[]>,
	) => void;
	onUnreadHandoffTasksUpdated?: (peerId: string, qualifiedWorkspaceId: string, unreadTaskIds: string[]) => void;
	onWorkspaceUnavailable: (
		peerId: string,
		qualifiedWorkspaceId: string,
		reason: RuntimeProjectUnavailableReason,
		message: string,
	) => void;
	onAccessDenied: (peerId: string, message: string) => void;
	onProtocolMismatch: (peerId: string, message: string) => void;
	onTlsCertificateMismatch?: (peerId: string, message: string) => void;
	onStreamUnsupported: (peerId: string) => void;
	onDisconnected: (
		peerId: string,
		reason: string,
		wasConnected: boolean,
		failureReasonCode?: PeerKanbanInstanceReachabilityFailureReasonCode,
	) => void;
}

export type PeerWorkspaceSnapshotOverStreamResult =
	| { status: "snapshot"; workspaceState: RuntimeWorkspaceStateResponse }
	| { status: "unavailable"; reason: RuntimeProjectUnavailableReason; message: string }
	| { status: "fallback" };

export interface PeerKanbanInstanceStateStreamClientManager {
	setActive: (active: boolean) => void;
	syncPairedPeers: (records: readonly PairedPeerKanbanInstanceRecordWithAccessToken[]) => void;
	setWatchedWorkspaceIds: (qualifiedWorkspaceIds: ReadonlySet<string>) => void;
	getSyncedWorkspaceState: (qualifiedWorkspaceId: string) => RuntimeWorkspaceStateResponse | null;
	// 优先通过已连上的暖状态流 WebSocket 按需拉取某远端项目首帧快照（零冷 TCP/TLS 握手）。
	// 流未连接、等待超时或中途断连时返回 fallback，由调用方无缝回退 HTTP。
	requestWorkspaceSnapshotOverStream: (
		qualifiedWorkspaceId: string,
		timeoutMs: number,
	) => Promise<PeerWorkspaceSnapshotOverStreamResult>;
	isWorkspaceAuthoritativelyHandledByPeerStateStream: (qualifiedWorkspaceId: string) => boolean;
	isPeerStreamConnected: (peerId: string) => boolean;
	isPeerStreamUnsupported: (peerId: string) => boolean;
	clearProtocolMismatchAndReconnectIfNeeded: (peerId: string) => void;
	forceReconnectPeer: (peerId: string) => void;
	close: () => void;
}

interface CachedPeerWorkspaceState {
	sequenceNumber: number;
	bareWorkspaceState: RuntimeWorkspaceStateResponse;
	qualifiedWorkspaceState: RuntimeWorkspaceStateResponse;
}

interface PeerStreamConnectionState {
	record: PairedPeerKanbanInstanceRecordWithAccessToken;
	connectedEndpointId: string | null;
	connectedBaseUrl: string | null;
	socket: WebSocket | null;
	connected: boolean;
	unsupportedUntilEpochMs: number;
	accessDenied: boolean;
	protocolMismatch: boolean;
	tlsMismatch: boolean;
	reconnectDelayMs: number | null;
	reconnectTimer: NodeJS.Timeout | null;
	pingTimer: NodeJS.Timeout | null;
	missedPongCount: number;
	lastSentSubscribedWorkspaceIdsSignature: string | null;
	lastSentSubscribedBareWorkspaceIds: Set<string>;
	// 记录通过 subscribe_workspaces 新增订阅或显式 request_workspace_snapshot 发出后尚未收到回执的 bareId，
	// 避免首帧建连先 syncSubscriptionsOnSocket 再 requestWorkspaceSnapshotOverStream 时重复发两次整板快照。
	inFlightSnapshotRequestedBareIds: Set<string>;
	workspaceStateByBareId: Map<string, CachedPeerWorkspaceState>;
	unavailableWorkspaceSuppressionUntilByBareId: Map<string, number>;
	pendingSnapshotWaitersByBareId: Map<string, Set<(result: PeerWorkspaceSnapshotOverStreamResult) => void>>;
}

function toPeerStateStreamWebSocketUrl(ingressBaseUrl: string): string {
	const parsed = new URL(ingressBaseUrl);
	parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
	parsed.pathname = PEER_KANBAN_INSTANCE_STATE_STREAM_PATH;
	parsed.search = "";
	parsed.hash = "";
	return parsed.toString();
}

function wrapBareWorkspaceStateForEntityPatch(
	bareWorkspaceId: string,
	bareWorkspaceState: RuntimeWorkspaceStateResponse,
): RuntimeStateStreamSnapshotMessage {
	return {
		type: "snapshot",
		currentProjectId: bareWorkspaceId,
		projects: [],
		workspaceState: bareWorkspaceState,
		workspaceMetadata: null,
		notificationLog: [],
	};
}

export function createPeerKanbanInstanceStateStreamClientManager(
	callbacks: PeerKanbanInstanceStateStreamClientCallbacks,
	options: {
		now?: () => number;
		createWebSocket?: (url: string, headers: Record<string, string>) => WebSocket;
		pingIntervalMs?: number;
		activeReconnectInitialDelayMs?: number;
		idleReconnectInitialDelayMs?: number;
	} = {},
): PeerKanbanInstanceStateStreamClientManager {
	const now = options.now ?? Date.now;
	const pingIntervalMs = options.pingIntervalMs ?? STATE_STREAM_CLIENT_PING_INTERVAL_MS;
	const activeReconnectInitialDelayMs = options.activeReconnectInitialDelayMs ?? ACTIVE_RECONNECT_INITIAL_DELAY_MS;
	const idleReconnectInitialDelayMs = options.idleReconnectInitialDelayMs ?? IDLE_RECONNECT_INITIAL_DELAY_MS;

	const connectionsByPeerId = new Map<string, PeerStreamConnectionState>();
	const watchedBareWorkspaceIdsByPeerId = new Map<string, Set<string>>();
	const ephemeralSnapshotDemandCountByPeerId = new Map<string, Map<string, number>>();
	let active = false;
	let closed = false;

	const getWatchedBareWorkspaceIds = (peerId: string): string[] => {
		const watched = watchedBareWorkspaceIdsByPeerId.get(peerId);
		const ephemeral = ephemeralSnapshotDemandCountByPeerId.get(peerId);
		if (!watched && !ephemeral) return [];
		if (!ephemeral || ephemeral.size === 0) return watched ? [...watched].sort() : [];
		const merged = new Set<string>(watched ?? []);
		for (const bareId of ephemeral.keys()) merged.add(bareId);
		return [...merged].sort();
	};

	const hasWatchedWorkspaceForPeer = (peerId: string): boolean => {
		const watched = watchedBareWorkspaceIdsByPeerId.get(peerId);
		if (watched !== undefined && watched.size > 0) return true;
		const ephemeral = ephemeralSnapshotDemandCountByPeerId.get(peerId);
		return ephemeral !== undefined && ephemeral.size > 0;
	};

	const resolvePendingSnapshotWaiters = (
		state: PeerStreamConnectionState,
		bareId: string,
		result: PeerWorkspaceSnapshotOverStreamResult,
	): void => {
		const waiters = state.pendingSnapshotWaitersByBareId.get(bareId);
		if (!waiters || waiters.size === 0) return;
		state.pendingSnapshotWaitersByBareId.delete(bareId);
		for (const resolve of [...waiters]) {
			resolve(result);
		}
	};

	const resolveAllPendingSnapshotWaitersAsFallback = (state: PeerStreamConnectionState): void => {
		if (state.pendingSnapshotWaitersByBareId.size === 0) return;
		const entries = [...state.pendingSnapshotWaitersByBareId.values()];
		state.pendingSnapshotWaitersByBareId.clear();
		for (const waiters of entries) {
			for (const resolve of [...waiters]) {
				resolve({ status: "fallback" });
			}
		}
	};

	const sendClientMessage = (
		state: PeerStreamConnectionState,
		message: PeerKanbanInstanceStateStreamClientMessage,
	) => {
		if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return;
		try {
			const payload = JSON.stringify(message);
			state.socket.send(payload);
			recordNetworkMessage("peer.request", payload, false, state.record.persistentKanbanInstanceId);
		} catch {
			// 发送失败交由 socket 的 close/error 路径统一处理。
		}
	};

	const syncSubscriptionsOnSocket = (state: PeerStreamConnectionState, force = false): void => {
		if (!state.connected || !state.socket || state.socket.readyState !== WebSocket.OPEN) return;
		const workspaceIds = getWatchedBareWorkspaceIds(state.record.persistentKanbanInstanceId);
		const signature = JSON.stringify(workspaceIds);
		if (!force && state.lastSentSubscribedWorkspaceIdsSignature === signature) return;
		const previousSubscribed = state.lastSentSubscribedBareWorkspaceIds;
		const nextSubscribed = new Set(workspaceIds);
		state.lastSentSubscribedWorkspaceIdsSignature = signature;
		state.lastSentSubscribedBareWorkspaceIds = nextSubscribed;
		for (const bareId of [...state.workspaceStateByBareId.keys()]) {
			if (!nextSubscribed.has(bareId)) state.workspaceStateByBareId.delete(bareId);
		}
		for (const bareId of [...state.unavailableWorkspaceSuppressionUntilByBareId.keys()]) {
			if (!nextSubscribed.has(bareId)) state.unavailableWorkspaceSuppressionUntilByBareId.delete(bareId);
		}
		for (const bareId of [...state.inFlightSnapshotRequestedBareIds]) {
			if (!nextSubscribed.has(bareId)) state.inFlightSnapshotRequestedBareIds.delete(bareId);
		}
		for (const bareId of workspaceIds) {
			// 对端收到 subscribe_workspaces 会为新订阅或尚未建立基线的项目立即推送 peer_workspace_snapshot。
			if (force || !previousSubscribed.has(bareId) || !state.workspaceStateByBareId.has(bareId)) {
				state.inFlightSnapshotRequestedBareIds.add(bareId);
			}
		}
		sendClientMessage(state, { type: "subscribe_workspaces", workspaceIds });
	};

	const clearTimers = (state: PeerStreamConnectionState): void => {
		if (state.reconnectTimer) {
			clearTimeout(state.reconnectTimer);
			state.reconnectTimer = null;
		}
		if (state.pingTimer) {
			clearInterval(state.pingTimer);
			state.pingTimer = null;
		}
	};

	const teardownSocket = (state: PeerStreamConnectionState): void => {
		if (state.pingTimer) {
			clearInterval(state.pingTimer);
			state.pingTimer = null;
		}
		state.missedPongCount = 0;
		const socket = state.socket;
		state.socket = null;
		state.connected = false;
		state.lastSentSubscribedWorkspaceIdsSignature = null;
		state.lastSentSubscribedBareWorkspaceIds.clear();
		state.inFlightSnapshotRequestedBareIds.clear();
		// 断连后清空流内缓存：重连收到 peer_stream_hello 之后、新 peer_workspace_snapshot 到达之前，
		// 不能把断连前的陈旧看板冒充为最新已同步状态。
		state.workspaceStateByBareId.clear();
		state.unavailableWorkspaceSuppressionUntilByBareId.clear();
		resolveAllPendingSnapshotWaitersAsFallback(state);
		if (!socket) return;
		socket.removeAllListeners();
		socket.on("error", () => undefined);
		try {
			if (socket.readyState === WebSocket.OPEN) socket.close(1000, "client_closing");
			else socket.terminate();
		} catch {
			// 忽略关闭过程中的竞态异常。
		}
	};

	const scheduleReconnect = (state: PeerStreamConnectionState): void => {
		if (closed || !active) return;
		if (state.accessDenied || state.protocolMismatch || state.tlsMismatch) return;
		if (state.unsupportedUntilEpochMs > now()) return;
		if (state.reconnectTimer) return;
		const isPeerWatched = hasWatchedWorkspaceForPeer(state.record.persistentKanbanInstanceId);
		const initialDelay = isPeerWatched ? activeReconnectInitialDelayMs : idleReconnectInitialDelayMs;
		const maximumDelay = isPeerWatched ? ACTIVE_RECONNECT_MAXIMUM_DELAY_MS : IDLE_RECONNECT_MAXIMUM_DELAY_MS;
		const delayMs =
			state.reconnectDelayMs === null ? initialDelay : Math.min(state.reconnectDelayMs * 2, maximumDelay);
		state.reconnectDelayMs = delayMs;
		state.reconnectTimer = setTimeout(() => {
			recordNetworkMessage("peer.reconnect", 0, false, state.record.persistentKanbanInstanceId);
			state.reconnectTimer = null;
			ensureConnected(state);
		}, delayMs);
		state.reconnectTimer.unref();
	};

	const handleServerMessage = (state: PeerStreamConnectionState, rawData: RawData): void => {
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(String(rawData));
		} catch {
			return;
		}
		const parsed = peerKanbanInstanceStateStreamServerMessageSchema.safeParse(parsedJson);
		if (!parsed.success) return;
		const message = parsed.data;
		const peerId = state.record.persistentKanbanInstanceId;
		recordNetworkMessage("peer.received." + message.type, rawData, true, peerId);

		if (message.type === "peer_stream_hello") {
			state.connected = true;
			state.reconnectDelayMs = null;
			state.unsupportedUntilEpochMs = 0;
			state.accessDenied = false;
			state.protocolMismatch = false;
			state.tlsMismatch = false;
			callbacks.onConnected(peerId, message.owningInstanceAdvertisedAccess);
			syncSubscriptionsOnSocket(state, true);
			return;
		}

		if (message.type === "peer_projects_updated") {
			// 若先前不可用的项目在目录里恢复为可用，重新订阅以获取最新快照。
			for (const project of message.projects) {
				if (
					project.availability.status === "available" &&
					state.unavailableWorkspaceSuppressionUntilByBareId.delete(project.id)
				) {
					if (getWatchedBareWorkspaceIds(peerId).includes(project.id)) {
						sendClientMessage(state, { type: "request_workspace_snapshot", workspaceId: project.id });
					}
				}
			}
			const qualifiedProjects = qualifyProjectSummariesFromOwningKanbanInstance(message.projects, peerId);
			callbacks.onProjectsUpdated(peerId, qualifiedProjects, message.owningInstanceAdvertisedAccess);
			return;
		}

		if (message.type === "peer_workspace_snapshot") {
			state.inFlightSnapshotRequestedBareIds.delete(message.workspaceId);
			state.unavailableWorkspaceSuppressionUntilByBareId.delete(message.workspaceId);
			const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
				persistentKanbanInstanceId: peerId,
				workspaceId: message.workspaceId,
			});
			const qualifiedWorkspaceState = qualifyBareWorkspaceIdsFromOwningKanbanInstance(
				message.workspaceState,
				peerId,
			);
			state.workspaceStateByBareId.set(message.workspaceId, {
				sequenceNumber: message.sequenceNumber,
				bareWorkspaceState: message.workspaceState,
				qualifiedWorkspaceState,
			});
			callbacks.onWorkspaceStateUpdated(peerId, qualifiedWorkspaceId, qualifiedWorkspaceState);
			resolvePendingSnapshotWaiters(state, message.workspaceId, {
				status: "snapshot",
				workspaceState: qualifiedWorkspaceState,
			});
			return;
		}

		if (message.type === "peer_workspace_delta") {
			const cached = state.workspaceStateByBareId.get(message.workspaceId);
			if (!cached || cached.sequenceNumber !== message.previousSequenceNumber) {
				sendClientMessage(state, { type: "request_workspace_snapshot", workspaceId: message.workspaceId });
				return;
			}
			try {
				const updatedSnapshot = applyRuntimeStateEntityUpdate(
					wrapBareWorkspaceStateForEntityPatch(message.workspaceId, cached.bareWorkspaceState),
					message.update,
				);
				if (!updatedSnapshot.workspaceState) {
					sendClientMessage(state, { type: "request_workspace_snapshot", workspaceId: message.workspaceId });
					return;
				}
				const bareWorkspaceState = updatedSnapshot.workspaceState;
				const qualifiedWorkspaceState = qualifyBareWorkspaceIdsFromOwningKanbanInstance(bareWorkspaceState, peerId);
				state.workspaceStateByBareId.set(message.workspaceId, {
					sequenceNumber: message.sequenceNumber,
					bareWorkspaceState,
					qualifiedWorkspaceState,
				});
				const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
					persistentKanbanInstanceId: peerId,
					workspaceId: message.workspaceId,
				});
				callbacks.onWorkspaceStateUpdated(peerId, qualifiedWorkspaceId, qualifiedWorkspaceState);
			} catch {
				sendClientMessage(state, { type: "request_workspace_snapshot", workspaceId: message.workspaceId });
			}
			return;
		}

		if (message.type === "peer_task_sessions_updated") {
			const cached = state.workspaceStateByBareId.get(message.workspaceId);
			const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
				persistentKanbanInstanceId: peerId,
				workspaceId: message.workspaceId,
			});
			const qualifiedSummaries = qualifyBareWorkspaceIdsFromOwningKanbanInstance(message.summaries, peerId);
			if (cached) {
				const nextBareSessions = { ...cached.bareWorkspaceState.sessions };
				for (const summary of message.summaries) {
					nextBareSessions[summary.taskId] = summary;
				}
				const nextQualifiedSessions = { ...cached.qualifiedWorkspaceState.sessions };
				for (const summary of qualifiedSummaries) {
					nextQualifiedSessions[summary.taskId] = summary;
				}
				state.workspaceStateByBareId.set(message.workspaceId, {
					sequenceNumber: cached.sequenceNumber,
					bareWorkspaceState: { ...cached.bareWorkspaceState, sessions: nextBareSessions },
					qualifiedWorkspaceState: { ...cached.qualifiedWorkspaceState, sessions: nextQualifiedSessions },
				});
			}
			callbacks.onTaskSessionSummariesUpdated(peerId, qualifiedWorkspaceId, qualifiedSummaries);
			return;
		}

		if (message.type === "peer_task_resource_usage_snapshots_updated") {
			const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
				persistentKanbanInstanceId: peerId,
				workspaceId: message.workspaceId,
			});
			const qualifiedSnapshots = qualifyBareWorkspaceIdsFromOwningKanbanInstance(message.snapshots, peerId);
			callbacks.onTaskResourceUsageSnapshotsUpdated?.(peerId, qualifiedWorkspaceId, qualifiedSnapshots);
			return;
		}

		if (message.type === "peer_queued_task_prompt_deliveries_updated") {
			const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
				persistentKanbanInstanceId: peerId,
				workspaceId: message.workspaceId,
			});
			const qualifiedProjectedEntriesByTaskId = qualifyBareWorkspaceIdsFromOwningKanbanInstance(
				message.projectedEntriesByTaskId,
				peerId,
			);
			callbacks.onQueuedTaskPromptDeliveriesUpdated?.(
				peerId,
				qualifiedWorkspaceId,
				qualifiedProjectedEntriesByTaskId,
			);
			return;
		}

		if (message.type === "peer_unread_handoff_tasks_snapshot") {
			const qualifiedUnreadTaskIdsByWorkspaceId: Record<string, string[]> = {};
			for (const [bareWorkspaceId, unreadTaskIds] of Object.entries(message.unreadTaskIdsByWorkspaceId)) {
				if (unreadTaskIds.length === 0) continue;
				const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
					persistentKanbanInstanceId: peerId,
					workspaceId: bareWorkspaceId,
				});
				qualifiedUnreadTaskIdsByWorkspaceId[qualifiedWorkspaceId] = [...unreadTaskIds];
			}
			callbacks.onUnreadHandoffTasksSnapshot?.(peerId, qualifiedUnreadTaskIdsByWorkspaceId);
			return;
		}

		if (message.type === "peer_unread_handoff_tasks_updated") {
			const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
				persistentKanbanInstanceId: peerId,
				workspaceId: message.workspaceId,
			});
			callbacks.onUnreadHandoffTasksUpdated?.(peerId, qualifiedWorkspaceId, [...message.unreadTaskIds]);
			return;
		}

		if (message.type === "peer_workspace_unavailable") {
			state.inFlightSnapshotRequestedBareIds.delete(message.workspaceId);
			state.workspaceStateByBareId.delete(message.workspaceId);
			const isStructuralProjectUnavailability =
				message.reason === "project_path_missing" ||
				message.reason === "project_path_not_directory" ||
				message.reason === "git_work_tree_unavailable";
			state.unavailableWorkspaceSuppressionUntilByBareId.set(
				message.workspaceId,
				isStructuralProjectUnavailability
					? Number.POSITIVE_INFINITY
					: now() + TRANSIENT_WORKSPACE_UNAVAILABLE_POLL_SUPPRESSION_TTL_MS,
			);
			const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
				persistentKanbanInstanceId: peerId,
				workspaceId: message.workspaceId,
			});
			callbacks.onWorkspaceUnavailable(peerId, qualifiedWorkspaceId, message.reason, message.message);
			resolvePendingSnapshotWaiters(state, message.workspaceId, {
				status: "unavailable",
				reason: message.reason,
				message: message.message,
			});
		}
	};

	const ensureConnected = (state: PeerStreamConnectionState): void => {
		if (closed || !active) return;
		if (state.socket) return;
		if (state.accessDenied || state.protocolMismatch || state.tlsMismatch) return;
		if (state.unsupportedUntilEpochMs > now()) return;
		const peerId = state.record.persistentKanbanInstanceId;
		const effectiveEndpoint = buildOutboundEndpointFromPairedPeerRecord(state.record);
		let wsUrl: string;
		try {
			wsUrl = toPeerStateStreamWebSocketUrl(effectiveEndpoint.ingressBaseUrl);
		} catch {
			return;
		}
		const headers: Record<string, string> = {
			authorization: buildPeerKanbanInstanceIngressAuthorizationHeaderValue(effectiveEndpoint.accessToken),
			[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
				PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
			),
		};
		let socket: WebSocket;
		try {
			socket = options.createWebSocket
				? options.createWebSocket(wsUrl, headers)
				: new WebSocket(
						wsUrl,
						buildPeerKanbanInstanceStateStreamWebSocketOptions({
							wsUrl,
							headers,
							handshakeTimeoutMs: STATE_STREAM_HANDSHAKE_TIMEOUT_MS,
							tlsCertificateSha256Fingerprint: effectiveEndpoint.tlsCertificateSha256Fingerprint,
						}),
					);
		} catch (error) {
			if (
				error instanceof PeerKanbanInstanceTlsCertificateMismatchError ||
				error instanceof PeerKanbanInstanceInsecureDowngradeRejectedError
			) {
				state.tlsMismatch = true;
				callbacks.onTlsCertificateMismatch?.(peerId, error.message);
			}
			return;
		}
		state.connectedEndpointId = effectiveEndpoint.endpointId;
		state.connectedBaseUrl = effectiveEndpoint.ingressBaseUrl;
		state.socket = socket;
		state.connected = false;
		state.missedPongCount = 0;

		let handledUnexpectedHttpStatus = false;
		let lastSocketError: Error | null = null;

		socket.on("open", () => {
			if (state.socket !== socket) return;
			state.missedPongCount = 0;
			state.pingTimer = setInterval(() => {
				if (state.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
				state.missedPongCount += 1;
				if (state.missedPongCount > STATE_STREAM_CLIENT_MAX_MISSED_PONGS) {
					socket.terminate();
					return;
				}
				try {
					socket.ping();
				} catch {
					socket.terminate();
				}
			}, pingIntervalMs);
			state.pingTimer.unref();
		});

		socket.on("pong", () => {
			if (state.socket !== socket) return;
			state.missedPongCount = 0;
		});

		socket.on("message", (data, isBinary) => {
			if (state.socket !== socket || isBinary) return;
			state.missedPongCount = 0;
			handleServerMessage(state, data);
		});

		socket.on("unexpected-response", (_request, response) => {
			if (state.socket !== socket) return;
			handledUnexpectedHttpStatus = true;
			const statusCode = response.statusCode ?? 0;
			response.resume();
			teardownSocket(state);
			if (statusCode === 404) {
				state.unsupportedUntilEpochMs = now() + UNSUPPORTED_404_REPROBE_INTERVAL_MS;
				callbacks.onStreamUnsupported(peerId);
				return;
			}
			if (statusCode === 401) {
				state.accessDenied = true;
				state.workspaceStateByBareId.clear();
				notePeerKanbanInstanceAccessTokenRejected(peerId);
				callbacks.onAccessDenied(
					peerId,
					"所属实例拒绝了访问令牌：grant 可能已被撤销，需要在所属实例重新签发并重新配对。",
				);
				return;
			}
			if (statusCode === 426) {
				state.protocolMismatch = true;
				state.workspaceStateByBareId.clear();
				callbacks.onProtocolMismatch(
					peerId,
					"所属实例与本实例的跨实例协议版本不一致；请把两台设备升级到相同版本。",
				);
				return;
			}
			callbacks.onDisconnected(peerId, `所属实例状态流握手失败（HTTP ${statusCode}）。`, false);
			scheduleReconnect(state);
		});

		socket.on("error", (error) => {
			if (state.socket !== socket) return;
			lastSocketError = error instanceof Error ? error : new Error(String(error));
		});

		socket.on("close", (_code, reasonBuffer) => {
			if (state.socket !== socket) return;
			const wasConnected = state.connected;
			const disconnectedBaseUrl = state.connectedBaseUrl ?? effectiveEndpoint.ingressBaseUrl;
			teardownSocket(state);
			if (handledUnexpectedHttpStatus || closed || !active) return;
			if (
				lastSocketError instanceof PeerKanbanInstanceTlsCertificateMismatchError ||
				lastSocketError instanceof PeerKanbanInstanceInsecureDowngradeRejectedError
			) {
				state.tlsMismatch = true;
				callbacks.onTlsCertificateMismatch?.(peerId, lastSocketError.message);
				return;
			}
			const classifiedError = lastSocketError
				? classifyPeerKanbanInstanceIngressRequestFailure(lastSocketError, {
						ingressBaseUrl: disconnectedBaseUrl,
					})
				: null;
			const reason =
				reasonBuffer.toString("utf8").trim() || classifiedError?.message || "与所属实例的状态流连接中断。";
			callbacks.onDisconnected(peerId, reason, wasConnected, classifiedError?.reasonCode);
			scheduleReconnect(state);
		});
	};

	const closeConnectionState = (state: PeerStreamConnectionState): void => {
		clearTimers(state);
		teardownSocket(state);
		state.workspaceStateByBareId.clear();
	};

	return {
		setActive: (nextActive) => {
			if (closed || active === nextActive) return;
			active = nextActive;
			if (!active) {
				for (const state of connectionsByPeerId.values()) {
					clearTimers(state);
					teardownSocket(state);
					state.reconnectDelayMs = null;
				}
				return;
			}
			for (const state of connectionsByPeerId.values()) {
				ensureConnected(state);
			}
		},
		syncPairedPeers: (records) => {
			if (closed) return;
			const nextById = new Map(records.map((record) => [record.persistentKanbanInstanceId, record]));
			for (const [peerId, state] of [...connectionsByPeerId]) {
				if (!nextById.has(peerId)) {
					closeConnectionState(state);
					connectionsByPeerId.delete(peerId);
				}
			}
			for (const record of records) {
				const peerId = record.persistentKanbanInstanceId;
				const existing = connectionsByPeerId.get(peerId);
				if (!existing) {
					const created: PeerStreamConnectionState = {
						record,
						connectedEndpointId: null,
						connectedBaseUrl: null,
						socket: null,
						connected: false,
						unsupportedUntilEpochMs: 0,
						accessDenied: false,
						protocolMismatch: false,
						tlsMismatch: false,
						reconnectDelayMs: null,
						reconnectTimer: null,
						pingTimer: null,
						missedPongCount: 0,
						lastSentSubscribedWorkspaceIdsSignature: null,
						lastSentSubscribedBareWorkspaceIds: new Set(),
						inFlightSnapshotRequestedBareIds: new Set(),
						workspaceStateByBareId: new Map(),
						unavailableWorkspaceSuppressionUntilByBareId: new Map(),
						pendingSnapshotWaitersByBareId: new Map(),
					};
					connectionsByPeerId.set(peerId, created);
					if (active) ensureConnected(created);
					continue;
				}
				const nextEffectiveEndpoint = buildOutboundEndpointFromPairedPeerRecord(record);
				const previousBaseUrl = existing.connectedBaseUrl ?? existing.record.ingressBaseUrl;
				const credentialsOrEndpointChanged =
					previousBaseUrl !== nextEffectiveEndpoint.ingressBaseUrl ||
					existing.record.tlsCertificateSha256Fingerprint !== record.tlsCertificateSha256Fingerprint ||
					existing.record.accessToken !== record.accessToken ||
					existing.record.grantId !== record.grantId;
				existing.record = record;
				if (credentialsOrEndpointChanged) {
					clearTimers(existing);
					teardownSocket(existing);
					existing.unsupportedUntilEpochMs = 0;
					existing.accessDenied = false;
					existing.protocolMismatch = false;
					existing.tlsMismatch = false;
					existing.reconnectDelayMs = null;
					existing.workspaceStateByBareId.clear();
					if (active) ensureConnected(existing);
				} else if (active && !existing.socket && !existing.reconnectTimer) {
					ensureConnected(existing);
				}
			}
		},
		setWatchedWorkspaceIds: (qualifiedWorkspaceIds) => {
			if (closed) return;
			watchedBareWorkspaceIdsByPeerId.clear();
			for (const qualifiedId of qualifiedWorkspaceIds) {
				const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedId);
				if (!parsed) continue;
				const set = watchedBareWorkspaceIdsByPeerId.get(parsed.persistentKanbanInstanceId) ?? new Set<string>();
				set.add(parsed.workspaceId);
				watchedBareWorkspaceIdsByPeerId.set(parsed.persistentKanbanInstanceId, set);
			}
			for (const state of connectionsByPeerId.values()) {
				if (state.connected) {
					syncSubscriptionsOnSocket(state);
				} else if (
					active &&
					hasWatchedWorkspaceForPeer(state.record.persistentKanbanInstanceId) &&
					state.reconnectTimer &&
					(state.reconnectDelayMs ?? 0) > activeReconnectInitialDelayMs
				) {
					// 用户刚切到该对端项目：缩短当前退避等待，尽快重连。
					clearTimeout(state.reconnectTimer);
					state.reconnectTimer = null;
					state.reconnectDelayMs = null;
					ensureConnected(state);
				}
			}
		},
		getSyncedWorkspaceState: (qualifiedWorkspaceId) => {
			const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			if (!parsed) return null;
			const state = connectionsByPeerId.get(parsed.persistentKanbanInstanceId);
			if (!state || !state.connected) return null;
			return state.workspaceStateByBareId.get(parsed.workspaceId)?.qualifiedWorkspaceState ?? null;
		},
		requestWorkspaceSnapshotOverStream: (qualifiedWorkspaceId, timeoutMs) => {
			if (closed || timeoutMs <= 0) return Promise.resolve({ status: "fallback" });
			const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			if (!parsed) return Promise.resolve({ status: "fallback" });
			const state = connectionsByPeerId.get(parsed.persistentKanbanInstanceId);
			if (!state || !state.connected || !state.socket || state.socket.readyState !== WebSocket.OPEN) {
				return Promise.resolve({ status: "fallback" });
			}
			const cached = state.workspaceStateByBareId.get(parsed.workspaceId);
			if (cached) {
				return Promise.resolve({ status: "snapshot", workspaceState: cached.qualifiedWorkspaceState });
			}
			const peerId = parsed.persistentKanbanInstanceId;
			const bareId = parsed.workspaceId;
			return new Promise<PeerWorkspaceSnapshotOverStreamResult>((resolve) => {
				let settled = false;
				const peerDemands = ephemeralSnapshotDemandCountByPeerId.get(peerId) ?? new Map<string, number>();
				peerDemands.set(bareId, (peerDemands.get(bareId) ?? 0) + 1);
				ephemeralSnapshotDemandCountByPeerId.set(peerId, peerDemands);

				const waiters = state.pendingSnapshotWaitersByBareId.get(bareId) ?? new Set();
				const finish = (result: PeerWorkspaceSnapshotOverStreamResult) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					const currentWaiters = state.pendingSnapshotWaitersByBareId.get(bareId);
					currentWaiters?.delete(finish);
					if (currentWaiters?.size === 0) state.pendingSnapshotWaitersByBareId.delete(bareId);
					const currentPeerDemands = ephemeralSnapshotDemandCountByPeerId.get(peerId);
					if (currentPeerDemands) {
						const remaining = (currentPeerDemands.get(bareId) ?? 1) - 1;
						if (remaining <= 0) currentPeerDemands.delete(bareId);
						else currentPeerDemands.set(bareId, remaining);
						if (currentPeerDemands.size === 0) ephemeralSnapshotDemandCountByPeerId.delete(peerId);
					}
					if (!closed && state.connected && connectionsByPeerId.get(peerId) === state) {
						syncSubscriptionsOnSocket(state);
					}
					resolve(result);
				};
				waiters.add(finish);
				state.pendingSnapshotWaitersByBareId.set(bareId, waiters);

				const timer = setTimeout(() => {
					// 超时时清除在途标记，允许后续显式重试重新发送 request_workspace_snapshot。
					state.inFlightSnapshotRequestedBareIds.delete(bareId);
					finish({ status: "fallback" });
				}, timeoutMs);
				timer.unref();

				const previousSignature = state.lastSentSubscribedWorkspaceIdsSignature;
				syncSubscriptionsOnSocket(state);
				// 仅当订阅集合未变且当前没有已在途的快照请求时（例如此前收过 unavailable 如今重试）才补发一次快照请求，
				// 避免刚通过 subscribe_workspaces 触发首份快照后又立即重发第二份完整看板。
				if (
					state.lastSentSubscribedWorkspaceIdsSignature === previousSignature &&
					!state.inFlightSnapshotRequestedBareIds.has(bareId)
				) {
					state.inFlightSnapshotRequestedBareIds.add(bareId);
					sendClientMessage(state, { type: "request_workspace_snapshot", workspaceId: bareId });
				}
			});
		},
		isWorkspaceAuthoritativelyHandledByPeerStateStream: (qualifiedWorkspaceId) => {
			const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			if (!parsed) return false;
			const state = connectionsByPeerId.get(parsed.persistentKanbanInstanceId);
			if (!state || !state.connected) return false;
			if (state.workspaceStateByBareId.has(parsed.workspaceId)) return true;
			const suppressedUntil = state.unavailableWorkspaceSuppressionUntilByBareId.get(parsed.workspaceId);
			if (suppressedUntil === undefined) return false;
			if (suppressedUntil > now()) return true;
			state.unavailableWorkspaceSuppressionUntilByBareId.delete(parsed.workspaceId);
			return false;
		},
		isPeerStreamConnected: (peerId) => connectionsByPeerId.get(peerId)?.connected === true,
		isPeerStreamUnsupported: (peerId) => {
			const state = connectionsByPeerId.get(peerId);
			return state !== undefined && state.unsupportedUntilEpochMs > now();
		},
		clearProtocolMismatchAndReconnectIfNeeded: (peerId) => {
			if (closed) return;
			const state = connectionsByPeerId.get(peerId);
			if (!state || !state.protocolMismatch) return;
			state.protocolMismatch = false;
			state.reconnectDelayMs = null;
			if (active && !state.socket && !state.reconnectTimer) {
				ensureConnected(state);
			}
		},
		forceReconnectPeer: (peerId) => {
			if (closed) return;
			const state = connectionsByPeerId.get(peerId);
			if (!state) return;
			if (state.reconnectTimer) {
				clearTimeout(state.reconnectTimer);
				state.reconnectTimer = null;
			}
			state.unsupportedUntilEpochMs = 0;
			state.accessDenied = false;
			state.protocolMismatch = false;
			state.tlsMismatch = false;
			state.reconnectDelayMs = null;
			const nextEffectiveEndpoint = buildOutboundEndpointFromPairedPeerRecord(state.record);
			const endpointChanged =
				state.connectedBaseUrl !== null && state.connectedBaseUrl !== nextEffectiveEndpoint.ingressBaseUrl;
			// 若 syncPairedPeers 刚刚已经朝目标端点发起了建连（CONNECTING），不要立刻拆掉它触发双重跨洋握手。
			const alreadyConnectingToTargetEndpoint =
				!state.connected &&
				state.socket !== null &&
				state.socket.readyState === WebSocket.CONNECTING &&
				state.connectedBaseUrl === nextEffectiveEndpoint.ingressBaseUrl;
			if (alreadyConnectingToTargetEndpoint) {
				return;
			}
			if (!state.connected || endpointChanged) {
				clearTimers(state);
				teardownSocket(state);
				if (active) ensureConnected(state);
			} else {
				// 保持已连接的 socket 及其 pingTimer 心跳，仅强制重发订阅并刷新不可用标记。
				state.unavailableWorkspaceSuppressionUntilByBareId.clear();
				syncSubscriptionsOnSocket(state, true);
			}
		},
		close: () => {
			closed = true;
			active = false;
			for (const state of connectionsByPeerId.values()) {
				closeConnectionState(state);
			}
			connectionsByPeerId.clear();
			watchedBareWorkspaceIdsByPeerId.clear();
			ephemeralSnapshotDemandCountByPeerId.clear();
		},
	};
}
