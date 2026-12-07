export interface PeerKanbanInstanceRecoveryEvent {
	persistentKanbanInstanceId: string;
	kind: "reachable" | "terminal_permission_granted";
}

type PeerKanbanInstanceRecoveryListener = (event: PeerKanbanInstanceRecoveryEvent) => void;

const listeners = new Set<PeerKanbanInstanceRecoveryListener>();

export function notifyPeerKanbanInstanceRecovered(event: PeerKanbanInstanceRecoveryEvent): void {
	for (const listener of [...listeners]) {
		try {
			listener(event);
		} catch {
			// 单个订阅者异常不影响其他监听者。
		}
	}
}

export function subscribeToPeerKanbanInstanceRecovery(listener: PeerKanbanInstanceRecoveryListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
