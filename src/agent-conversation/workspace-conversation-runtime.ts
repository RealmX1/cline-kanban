import {
	AcpClientConnectionRuntime,
	type AcpConnectionRuntimeHandlers,
} from "../acp-client-session/acp-client-connection-runtime";
import { CodexNativeConversationConnectionRuntime } from "./codex-native-conversation-connection-runtime";
import type { StructuredAgentConversationConnectionRuntime } from "./structured-agent-conversation-connection-runtime";

// 同工作区共享任务登记表、围栏和待答中心。比较宿主始终显式注入自己的独立连接。
export function createWorkspaceConversationRuntime(
	handlers: AcpConnectionRuntimeHandlers,
	workspaceId: string,
): StructuredAgentConversationConnectionRuntime {
	const acp = new AcpClientConnectionRuntime(handlers);
	const native = new CodexNativeConversationConnectionRuntime(handlers, {
		workspaceId,
		binary: "codex",
		environment: process.env,
	});
	const runtime = (id: string) => (native.owns(id) ? native : acp);
	return {
		getConnection: (id) => runtime(id).getConnection(id),
		getStartingTaskSessionProcessOwnership: (id) => runtime(id).getStartingTaskSessionProcessOwnership(id),
		isReplayingPersistedConversationHistory: (id) => runtime(id).isReplayingPersistedConversationHistory(id),
		startTaskConnection: (input) =>
			input.agentId === "codex" ? native.startTaskConnection(input) : acp.startTaskConnection(input),
		disposeTaskConnection: (id) => runtime(id).disposeTaskConnection(id),
		disposeAllTaskConnections: () => {
			native.disposeAllTaskConnections();
			acp.disposeAllTaskConnections();
		},
		stopTaskConnectionAndConfirmExit: (id, options) => runtime(id).stopTaskConnectionAndConfirmExit(id, options),
	};
}
