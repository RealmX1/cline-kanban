import { getAntigravityNativeChatAvailability } from "../acp-client-session/antigravity-acp-session";
import type { RuntimeAgentId } from "../core/api-contract";
import { getClaudeNativeChatAvailability } from "./claude-native-conversation-connection-runtime";
import { getCodexNativeChatAvailability } from "./codex-native-chat-owner";

// 回退只关闭新启动与跨通道接管，仍允许对既有同通道会话停止、查证与恢复。
export function disabledNativeChatReason(agentId: RuntimeAgentId) {
	return process.env.KANBAN_DISABLED_NATIVE_CHAT_AGENTS?.split(",")
		.map((x) => x.trim())
		.includes(agentId)
		? "此设备已停用该 Agent 的新对话和界面切换。"
		: null;
}

export async function getNativeChatAvailability(agentId: RuntimeAgentId, cwd: string): Promise<string | null> {
	const disabled = disabledNativeChatReason(agentId);
	if (disabled) return disabled;
	switch (agentId) {
		case "codex":
			return getCodexNativeChatAvailability(cwd);
		case "claude":
			return getClaudeNativeChatAvailability(cwd);
		case "antigravity":
			return getAntigravityNativeChatAvailability(cwd);
		default:
			return "当前 Agent 不支持订阅对话。";
	}
}
