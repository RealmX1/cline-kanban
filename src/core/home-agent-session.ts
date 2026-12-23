// 历史合成会话没有对应任务卡。前缀同时用于归属判断和拒绝旧客户端的执行请求。
const HOME_AGENT_SESSION_NAMESPACE = "__home_agent__";

export const HOME_AGENT_SESSION_PREFIX = `${HOME_AGENT_SESSION_NAMESPACE}:`;

export const HOME_AGENT_RETIRED_EXECUTION_ERROR = "旧侧栏 Agent 已退役，历史会话仅供读取。请在任务卡中启动 Agent。";

export function isHomeAgentSessionId(sessionId: string | null | undefined): boolean {
	return sessionId?.trim().startsWith(HOME_AGENT_SESSION_PREFIX) ?? false;
}

export function isHomeAgentSessionIdForWorkspace(sessionId: string, workspaceId: string): boolean {
	return sessionId.trim().startsWith(`${HOME_AGENT_SESSION_PREFIX}${workspaceId}:`);
}

export function isRetiredHomeAgentLaunch(
	request: {
		taskId: string;
		workspaceTaskId?: string;
		taskConversationSessionMetadata?: { workspaceTaskId: string } | null;
	},
	origin?: string,
): boolean {
	return (
		origin === "home_agent_panel_auto_start" ||
		isHomeAgentSessionId(request.taskId) ||
		isHomeAgentSessionId(request.workspaceTaskId) ||
		isHomeAgentSessionId(request.taskConversationSessionMetadata?.workspaceTaskId)
	);
}

export function assertNotHomeAgentSession(...ids: (string | null | undefined)[]): void {
	if (ids.some(isHomeAgentSessionId)) throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
}
