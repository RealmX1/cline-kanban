import { Bot } from "lucide-react";
import type { ComponentType } from "react";

import {
	AntigravityIcon,
	ClaudeIcon,
	CodexIcon,
	CursorIcon,
	FactoryDroidIcon,
	GeminiIcon,
	KimiIcon,
	KiroIcon,
	OmpIcon,
	OpenCodeIcon,
} from "@/components/ui/agent-brand-icons";
import { ClineIcon } from "@/components/ui/cline-icon";
import type { RuntimeAgentId } from "@/runtime/types";

/**
 * agent 角标图标：全部已注册 agent 使用官方原生品牌 SVG，仅未知兜底使用 Lucide `Bot`。
 * 两者都接受 `{ size, className }`，统一收敛到该组件类型。
 */
export type AgentIconComponent = ComponentType<{ size?: number | string; className?: string }>;

/**
 * 每-agent 的角标视觉：一个可辨识的原生品牌标 + 一个着色 className（status-* / text-* 设计 token）。
 * 纯数据映射（无包装层），供任务卡、设置、引导、Spotlight、会话列表等入口统一复用。
 */
export interface AgentVisual {
	Icon: AgentIconComponent;
	className: string;
}

const AGENT_VISUAL_BY_ID: Record<RuntimeAgentId, AgentVisual> = {
	claude: { Icon: ClaudeIcon, className: "text-status-orange" },
	codex: { Icon: CodexIcon, className: "text-text-primary" },
	cline: { Icon: ClineIcon, className: "text-status-blue" },
	gemini: { Icon: GeminiIcon, className: "text-status-purple" },
	cursor: { Icon: CursorIcon, className: "text-status-green" },
	droid: { Icon: FactoryDroidIcon, className: "text-status-red" },
	kiro: { Icon: KiroIcon, className: "text-status-gold" },
	kimi: { Icon: KimiIcon, className: "text-status-cyan" },
	omp: { Icon: OmpIcon, className: "text-status-violet" },
	antigravity: { Icon: AntigravityIcon, className: "text-status-blue" },
	opencode: { Icon: OpenCodeIcon, className: "text-text-secondary" },
};

const FALLBACK_AGENT_VISUAL: AgentVisual = { Icon: Bot, className: "text-text-secondary" };

export function getAgentVisual(agentId: RuntimeAgentId | string | null | undefined): AgentVisual {
	if (!agentId) {
		return FALLBACK_AGENT_VISUAL;
	}
	return AGENT_VISUAL_BY_ID[agentId as RuntimeAgentId] ?? FALLBACK_AGENT_VISUAL;
}
