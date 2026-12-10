import type {
	PeerKanbanInstanceActiveIncomingConnectionsOverview,
	PeerKanbanInstanceIngressListenerFailure,
	PeerKanbanInstanceIngressListenerSettings,
} from "../core/peer-kanban-instance-access-contract";

// 本 runtime 进程实际在监听的对端入口。监听可能失败（端口被占、地址未就绪），所以「设置」与「实际」分开报告。
let activeIngressListener: PeerKanbanInstanceIngressListenerSettings | null = null;
let activeIngressTlsCertificateSha256Fingerprint: string | null = null;
let lastIngressListenerFailure: PeerKanbanInstanceIngressListenerFailure | null = null;

export function recordActivePeerKanbanInstanceIngressListener(
	listener: PeerKanbanInstanceIngressListenerSettings | null,
	tlsCertificateSha256Fingerprint: string | null = null,
): void {
	activeIngressListener = listener;
	activeIngressTlsCertificateSha256Fingerprint = listener ? tlsCertificateSha256Fingerprint : null;
	if (listener !== null) {
		lastIngressListenerFailure = null;
	}
}

export function getActivePeerKanbanInstanceIngressListener(): PeerKanbanInstanceIngressListenerSettings | null {
	return activeIngressListener;
}

export function getActivePeerKanbanInstanceIngressTlsCertificateSha256Fingerprint(): string | null {
	return activeIngressTlsCertificateSha256Fingerprint;
}

export function recordPeerKanbanInstanceIngressListenerFailure(
	failure: PeerKanbanInstanceIngressListenerFailure | null,
): void {
	lastIngressListenerFailure = failure;
}

export function getLastPeerKanbanInstanceIngressListenerFailure(): PeerKanbanInstanceIngressListenerFailure | null {
	return lastIngressListenerFailure;
}

const EMPTY_ACTIVE_INCOMING_CONNECTIONS: PeerKanbanInstanceActiveIncomingConnectionsOverview = {
	stateStreamCount: 0,
	terminalCount: 0,
	materialStreamCount: 0,
	byGrantId: {},
};

let readActiveIncomingConnections: (() => PeerKanbanInstanceActiveIncomingConnectionsOverview) | null = null;

export function registerPeerKanbanInstanceActiveIncomingConnectionsReader(
	reader: (() => PeerKanbanInstanceActiveIncomingConnectionsOverview) | null,
): void {
	readActiveIncomingConnections = reader;
}

export function getActivePeerKanbanInstanceIncomingConnections(): PeerKanbanInstanceActiveIncomingConnectionsOverview {
	return readActiveIncomingConnections?.() ?? { ...EMPTY_ACTIVE_INCOMING_CONNECTIONS, byGrantId: {} };
}

// 本进程的入口监听由 runtime server 持有；这里只登记「让实际监听追上落盘设置」的回调，
// 供路由器在设置更新后调用（放在这里而不是 server 模块，避免路由器反向依赖 server）。
// 没有 runtime server 的进程（CLI、单测）里没有登记，调用是 no-op。
let reconcileIngressListenerWithPersistedSettings: (() => Promise<unknown>) | null = null;

export function registerPeerKanbanInstanceIngressListenerReconciliation(
	reconcile: (() => Promise<unknown>) | null,
): void {
	reconcileIngressListenerWithPersistedSettings = reconcile;
}

export async function reconcilePeerKanbanInstanceIngressListenerWithPersistedSettings(): Promise<void> {
	await reconcileIngressListenerWithPersistedSettings?.();
}

// grant 被撤销或降档后，让入口立即断开那些已不被允许的长连接（终端）。同样由 runtime server 登记。
let disconnectLiveConnectionsNoLongerPermittedByTheirGrant: (() => Promise<unknown>) | null = null;

export function registerPeerKanbanInstanceLiveConnectionGrantEnforcement(
	enforce: (() => Promise<unknown>) | null,
): void {
	disconnectLiveConnectionsNoLongerPermittedByTheirGrant = enforce;
}

export async function enforceCurrentGrantsOnLivePeerKanbanInstanceConnections(): Promise<void> {
	await disconnectLiveConnectionsNoLongerPermittedByTheirGrant?.();
}
