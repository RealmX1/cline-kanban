import type { PeerKanbanInstanceIngressHandshakeResponse } from "../core/peer-kanban-instance-access-contract";

// 仅在本次本人握手确认时发对话请求，不能沿用页面上一次清单的结果。
export function supportsConversation({
	supportsCockpit,
	cockpitHost,
}: Pick<PeerKanbanInstanceIngressHandshakeResponse, "supportsCockpit" | "cockpitHost">) {
	return supportsCockpit === true && cockpitHost?.configured === true && cockpitHost.supportsConversation === true;
}
