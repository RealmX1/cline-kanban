// 本机凭已存的访问令牌向某个已配对实例发请求、被它拒绝（HTTP 401）时，就是本机观察到了撤权。
// 撤权表达的是「不再给你看」：本机从它那里读来的缓存（看板、目录里的任务明细）此刻就要删掉，不论这次是哪条路径发现的
// ——状态流轮询、CLI 转发、项目目录读取、peer check、终端连接。各路径只负责报告，删什么由 runtime 统一登记的监听决定。
//
// 只报告「已存令牌被拒」：配对时拿新配对码握手失败说的是那个新令牌，与已有配对的缓存无关，不走这里。
// 撤权后若本机一次请求都没发到所属实例、它就离线了，本机无从得知，缓存会保留到下次观察到拒绝或移除配对为止。

type AccessTokenRejectionListener = (persistentKanbanInstanceId: string) => void;

const listeners = new Set<AccessTokenRejectionListener>();

export function onPeerKanbanInstanceAccessTokenRejected(listener: AccessTokenRejectionListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function notePeerKanbanInstanceAccessTokenRejected(persistentKanbanInstanceId: string): void {
	for (const listener of listeners) {
		try {
			listener(persistentKanbanInstanceId);
		} catch {
			// 清理失败不影响发现撤权的那条请求如实报错。
		}
	}
}
