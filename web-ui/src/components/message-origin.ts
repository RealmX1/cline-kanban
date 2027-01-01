import type { RuntimeTaskChatMessage } from "@/runtime/types";

export const authorLabels = {
	human: "真人输入",
	agent: "Agent 来信",
	programmatic: "程序消息",
	mixed: "混合来源",
	unknown: "来源未确认",
};

export type MessageAuthor = keyof typeof authorLabels;

/** 仅用于用户角色消息。原生 role 代表输入通道，优先服从运行时核实的作者。 */
export function inputAuthor(message: RuntimeTaskChatMessage): MessageAuthor {
	if (message.meta?.provenance) return message.meta.provenance.author;
	switch (message.meta?.messageAuthorship) {
		case "agent_authored":
			return "agent";
		case "system_generated":
		case "programmatic_injection":
			return "programmatic";
		case "human_typed":
			return "human";
		default:
			return "unknown";
	}
}

const methods = {
	native: "原生会话",
	immediate: "即时发送",
	after_agent_turn: "排队发送",
	session_startup: "会话启动",
};

const purposes = {
	human_message: "普通对话",
	programmatic_injection: "程序投递",
	task_action: "任务操作",
	prompt_library: "提示词库",
	user_decision_answer: "问题回答",
	session_startup: "开场消息",
	system_continuation: "自动续接",
};

const transports = {
	pty_terminal: "PTY",
	acp_stdio_subprocess: "ACP",
	codex_app_server_subprocess: "Codex App Server",
	claude_agent_sdk_subprocess: "Claude Agent SDK",
	in_process_cline_sdk: "Cline SDK",
};

export function describeDelivery(origin: NonNullable<NonNullable<RuntimeTaskChatMessage["meta"]>["provenance"]>) {
	return [
		origin.purpose && purposes[origin.purpose],
		origin.transport && transports[origin.transport],
		origin.deliveryAttemptCount && `第 ${origin.deliveryAttemptCount} 次尝试`,
		origin.binding && (origin.binding === "native_event" ? "原生事件匹配" : "投递时间窗内唯一匹配"),
	]
		.filter(Boolean)
		.join(" · ");
}

const evidenceLabels = {
	verified_browser: "已核实浏览器会话",
	resolved_agent: "已识别 Agent",
	task_creation: "已核对建卡时的题面和创建者",
	runtime: "运行时登记",
	forwarded: "其他设备转述",
	native: "原生记录",
	delivery_history: "历史投递记录",
	legacy_marker: "历史声明",
	ambiguous: "证据有歧义",
	missing: "缺少证据",
};

export function describeInputOrigin(message: RuntimeTaskChatMessage): string {
	const origin = message.meta?.provenance;
	if (!origin) return authorLabels[inputAuthor(message)];
	const { source } = origin;
	return [authorLabels[origin.author], source?.taskId, methods[origin.method], evidenceLabels[origin.evidence]]
		.filter(Boolean)
		.join(" · ");
}
