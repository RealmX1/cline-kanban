import type {
	PeerKanbanInstanceIngressEndpointEntry,
	PeerKanbanInstanceReachabilityFailureReasonCode,
	PeerKanbanInstanceStateTransport,
} from "../core/peer-kanban-instance-access-contract";

// 本 runtime 进程内各已配对对端的运行态路由、配置代次与状态快照：
// - auto_failover 临时切到备用端点时仅更新内存中的运行态活跃端点，不覆写用户在盘上配置的首选优先级；
// - 每次用户显式修改端点/配对/移除时递增 configurationGeneration，迟到的自动探测与旧在途读取据此作废；
// - tRPC 转发、终端 WebSocket 转发、跨实例认领与 83e8f live-status 查询统一经此读到当前生效端点，
//   保证 4 条通道始终与状态流保持同一路径。

export interface RuntimePeerKanbanInstanceLiveObservation {
	reachabilityStatus: "reachable" | "unreachable" | "access_denied" | "peer_reported_error";
	reachabilityFailureReasonCode: PeerKanbanInstanceReachabilityFailureReasonCode | null;
	reachabilityMessage: string | null;
	lastSuccessfulReadAtEpochMs: number | null;
	activeEndpointId: string | null;
	activeEndpointBaseUrl: string | null;
	activeStateTransport: PeerKanbanInstanceStateTransport;
	grantedPermissionLevel: "read" | "operate" | "act_as_user" | null;
	acceptsNewTasksFromPeerInstances: boolean | null;
	releasesTasksToPeerInstances: boolean | null;
	acceptsPeerFileTransfers?: boolean | null;
	peerProtocolVersionCompatible: boolean | null;
	lastObservedRoundTripLatencyMs: number | null;
}

const runtimeActiveEndpointIdByPeerId = new Map<string, string>();
const runtimeLiveObservationByPeerId = new Map<string, RuntimePeerKanbanInstanceLiveObservation>();
const lastObservedOwningDisplayNameByPeerId = new Map<string, string>();
const configurationGenerationByPeerId = new Map<string, number>();
const peerInstanceBecameReachableListeners = new Set<(persistentKanbanInstanceId: string) => void>();

export function registerPeerInstanceBecameReachableListener(
	listener: (persistentKanbanInstanceId: string) => void,
): () => void {
	peerInstanceBecameReachableListeners.add(listener);
	return () => {
		peerInstanceBecameReachableListeners.delete(listener);
	};
}

export function bumpPeerKanbanInstanceConfigurationGeneration(persistentKanbanInstanceId: string): number {
	const next = (configurationGenerationByPeerId.get(persistentKanbanInstanceId) ?? 0) + 1;
	configurationGenerationByPeerId.set(persistentKanbanInstanceId, next);
	return next;
}

export function getPeerKanbanInstanceConfigurationGeneration(persistentKanbanInstanceId: string): number {
	return configurationGenerationByPeerId.get(persistentKanbanInstanceId) ?? 0;
}

export function setRuntimeActiveIngressEndpointIdForPeer(
	persistentKanbanInstanceId: string,
	endpointId: string | null,
): void {
	if (endpointId === null) {
		runtimeActiveEndpointIdByPeerId.delete(persistentKanbanInstanceId);
		return;
	}
	runtimeActiveEndpointIdByPeerId.set(persistentKanbanInstanceId, endpointId);
}

export function getRuntimeActiveIngressEndpointIdForPeer(persistentKanbanInstanceId: string): string | null {
	return runtimeActiveEndpointIdByPeerId.get(persistentKanbanInstanceId) ?? null;
}

export function recordRuntimePeerKanbanInstanceLiveObservation(
	persistentKanbanInstanceId: string,
	observation: RuntimePeerKanbanInstanceLiveObservation | null,
): void {
	const previousStatus = runtimeLiveObservationByPeerId.get(persistentKanbanInstanceId)?.reachabilityStatus ?? null;
	if (observation === null) {
		runtimeLiveObservationByPeerId.delete(persistentKanbanInstanceId);
		return;
	}
	runtimeLiveObservationByPeerId.set(persistentKanbanInstanceId, observation);
	if (previousStatus !== "reachable" && observation.reachabilityStatus === "reachable") {
		for (const listener of peerInstanceBecameReachableListeners) {
			try {
				listener(persistentKanbanInstanceId);
			} catch {
				// 单个监听器失败不影响其他唤醒通知。
			}
		}
	}
}

export function getRuntimePeerKanbanInstanceLiveObservation(
	persistentKanbanInstanceId: string,
): RuntimePeerKanbanInstanceLiveObservation | null {
	return runtimeLiveObservationByPeerId.get(persistentKanbanInstanceId) ?? null;
}

export function recordLastObservedOwningDisplayNameForPeer(
	persistentKanbanInstanceId: string,
	owningDisplayName: string | null,
): void {
	const normalized = owningDisplayName?.trim() || null;
	if (normalized === null) {
		lastObservedOwningDisplayNameByPeerId.delete(persistentKanbanInstanceId);
		return;
	}
	lastObservedOwningDisplayNameByPeerId.set(persistentKanbanInstanceId, normalized);
}

export function getLastObservedOwningDisplayNameForPeer(persistentKanbanInstanceId: string): string | null {
	return lastObservedOwningDisplayNameByPeerId.get(persistentKanbanInstanceId) ?? null;
}

export function clearRuntimePeerKanbanInstanceTracking(persistentKanbanInstanceId: string): void {
	bumpPeerKanbanInstanceConfigurationGeneration(persistentKanbanInstanceId);
	runtimeActiveEndpointIdByPeerId.delete(persistentKanbanInstanceId);
	runtimeLiveObservationByPeerId.delete(persistentKanbanInstanceId);
	lastObservedOwningDisplayNameByPeerId.delete(persistentKanbanInstanceId);
}

// 由 runtime server / state source 登记的「立即同步已配对对端配置变化」回调，
// 避免 tRPC 路由器反向依赖 server 模块。
let notifyPairedPeerConfigurationChangedCallback: ((peerId: string | null) => Promise<unknown>) | null = null;

export function registerPairedPeerConfigurationChangedNotifier(
	callback: ((peerId: string | null) => Promise<unknown>) | null,
): void {
	notifyPairedPeerConfigurationChangedCallback = callback;
}

export async function notifyPairedPeerConfigurationChanged(peerId: string | null): Promise<void> {
	await notifyPairedPeerConfigurationChangedCallback?.(peerId);
}

// 由 runtime state hub 登记的「穿透退避强制重检某对端」回调（含 0 项目对端）。
let forceRecheckPeerHandler: ((peerId: string | null) => Promise<unknown>) | null = null;

export function registerPeerKanbanInstanceForceRecheckHandler(
	handler: ((peerId: string | null) => Promise<unknown>) | null,
): void {
	forceRecheckPeerHandler = handler;
}

export async function triggerForceRecheckPeerKanbanInstance(peerId: string | null): Promise<boolean> {
	if (!forceRecheckPeerHandler) return false;
	await forceRecheckPeerHandler(peerId);
	return true;
}

// 由终端转发器登记：当某对端的活跃端点/指纹被显式切换或对端被移除时，断开该对端仍走旧链路的活终端连接，
// 让前端按 4502 保留画面并自动重连到新端点。
const liveTerminalDisconnectListeners = new Set<(peerId: string, reason: string) => void>();

export function registerPeerTerminalEndpointDisconnectListener(
	listener: (peerId: string, reason: string) => void,
): () => void {
	liveTerminalDisconnectListeners.add(listener);
	return () => {
		liveTerminalDisconnectListeners.delete(listener);
	};
}

export function disconnectLivePeerTerminalForwardingsForPeer(peerId: string, reason: string): void {
	for (const listener of liveTerminalDisconnectListeners) {
		try {
			listener(peerId, reason);
		} catch {
			// 单个清理监听器失败不影响其他清理动作。
		}
	}
}

// 供各出站调用方从已配对记录解析“此刻应使用的端点”：
// manual 模式固定取记录上的 activeIngressEndpointId；auto_failover 模式优先取内存运行态切换后的活跃端点。
export function selectEffectivePeerIngressEndpoint(input: {
	persistentKanbanInstanceId: string;
	endpointSelectionMode: "manual" | "auto_failover";
	activeIngressEndpointId: string;
	ingressEndpoints: readonly PeerKanbanInstanceIngressEndpointEntry[];
}): PeerKanbanInstanceIngressEndpointEntry {
	const [fallback] = input.ingressEndpoints;
	if (!fallback) {
		throw new Error(`已配对实例 ${input.persistentKanbanInstanceId} 没有任何可用的入口端点。`);
	}
	if (input.endpointSelectionMode === "auto_failover") {
		const runtimeOverrideId = getRuntimeActiveIngressEndpointIdForPeer(input.persistentKanbanInstanceId);
		if (runtimeOverrideId) {
			const matchedOverride = input.ingressEndpoints.find((entry) => entry.id === runtimeOverrideId);
			if (matchedOverride) return matchedOverride;
		}
	}
	return input.ingressEndpoints.find((entry) => entry.id === input.activeIngressEndpointId) ?? fallback;
}
