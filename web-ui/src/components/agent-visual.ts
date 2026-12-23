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

const PROVIDER_KEY_TO_AGENT_ID: Readonly<Record<string, RuntimeAgentId>> = {
	anthropic: "claude",
	"claude-code": "claude",
	openai: "codex",
	"kimi-code": "kimi",
	"kimi-custom": "kimi",
	"oh-my-pi": "omp",
	"google-antigravity": "antigravity",
	agy: "antigravity",
	google: "gemini",
	"gemini-cli": "gemini",
	"cursor-agent": "cursor",
	factory: "droid",
	"factory-droid": "droid",
	"kiro-cli": "kiro",
};

function resolveNormalizedAgentIdToken(token: string): RuntimeAgentId | null {
	if (token in AGENT_VISUAL_BY_ID) {
		return token as RuntimeAgentId;
	}
	const directAlias = PROVIDER_KEY_TO_AGENT_ID[token];
	if (directAlias) {
		return directAlias;
	}
	if (token.startsWith("kimi-custom:")) {
		return "kimi";
	}
	if (token.startsWith("omp:")) {
		return "omp";
	}
	return null;
}

/**
 * 将配额 providerId、每日 Token 统计 provider 键、命令路径或 harness 别名归一化为 RuntimeAgentId，
 * 供节拍器、跨实例设备用量、终端 Run 入口与 Token 统计统一复用品牌图标。
 */
export function resolveAgentIdForProviderKey(providerKey: string | null | undefined): RuntimeAgentId | null {
	if (!providerKey) {
		return null;
	}
	const normalized = providerKey.trim().toLowerCase();
	if (!normalized) {
		return null;
	}
	const direct = resolveNormalizedAgentIdToken(normalized);
	if (direct) {
		return direct;
	}
	const basename = normalized.split(/[\\/]/).pop();
	if (basename && basename !== normalized) {
		return resolveNormalizedAgentIdToken(basename);
	}
	return null;
}

export function getAgentVisual(agentId: RuntimeAgentId | string | null | undefined): AgentVisual {
	if (!agentId) {
		return FALLBACK_AGENT_VISUAL;
	}
	return AGENT_VISUAL_BY_ID[agentId as RuntimeAgentId] ?? FALLBACK_AGENT_VISUAL;
}
