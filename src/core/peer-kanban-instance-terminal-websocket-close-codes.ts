// 跨实例远端终端 WebSocket 转发器向浏览器返回的确定性私有关闭码（RFC 6455 4000–4999 区间）。
// 浏览器 WebSocket API 会把握手期 HTTP 401/403/426/502 统一折叠成不透明的 close(1006)，
// 因此来访实例转发器在遇到上游拒绝或暂不可达时完成本地升级并以这些关闭码立即关闭，让前端区分
// 「不可通过重试解决的权限/撤权/协议拒绝」与「可自动恢复的临时断连」。

export const PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED = 4401;
export const PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN = 4403;
export const PEER_TERMINAL_WS_CLOSE_CODE_NOT_FOUND = 4404;
export const PEER_TERMINAL_WS_CLOSE_CODE_PROTOCOL_MISMATCH = 4426;
export const PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE = 4502;
// 端到端 TLS 证书 SHA-256 指纹与已配对记录不匹配：属于安全/配置错误，绝不静默重连。
export const PEER_TERMINAL_WS_CLOSE_CODE_TLS_MISMATCH = 4504;

export function isPeerTerminalWebSocketPermanentRejectionCloseCode(closeCode: number): boolean {
	return (
		closeCode === PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED ||
		closeCode === PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN ||
		closeCode === PEER_TERMINAL_WS_CLOSE_CODE_NOT_FOUND ||
		closeCode === PEER_TERMINAL_WS_CLOSE_CODE_PROTOCOL_MISMATCH ||
		closeCode === PEER_TERMINAL_WS_CLOSE_CODE_TLS_MISMATCH
	);
}

export function isPeerTerminalWebSocketTransientOutageCloseCode(closeCode: number): boolean {
	return closeCode === PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE;
}

export function describePeerTerminalWebSocketCloseCode(closeCode: number, serverReason?: string): string | null {
	const trimmedReason = serverReason?.trim() ?? "";
	if (closeCode === PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED) {
		return trimmedReason || "所属实例拒绝了访问令牌，授权可能已被撤销。";
	}
	if (closeCode === PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN) {
		return trimmedReason || "当前权限档位不支持交互式终端，需所属实例授予 act_as_user。";
	}
	if (closeCode === PEER_TERMINAL_WS_CLOSE_CODE_NOT_FOUND) {
		return trimmedReason || "所属实例未找到该项目或终端通道不可用。";
	}
	if (closeCode === PEER_TERMINAL_WS_CLOSE_CODE_PROTOCOL_MISMATCH) {
		return trimmedReason || "所属实例与本实例的跨实例协议版本不一致。";
	}
	if (closeCode === PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE) {
		return trimmedReason || "所属实例暂不可达，已保留当前画面，等待恢复后自动重连。";
	}
	if (closeCode === PEER_TERMINAL_WS_CLOSE_CODE_TLS_MISMATCH) {
		return trimmedReason || "所属实例的 TLS 证书指纹与已配对记录不匹配，已阻断连接；请核对证书或重新配对。";
	}
	return null;
}
