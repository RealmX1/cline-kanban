import { getRuntimeAgentCatalogEntry } from "@runtime-agent-catalog";
import type { ReactNode } from "react";

import { getAgentVisual, resolveAgentIdForProviderKey } from "@/components/agent-visual";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeAgentId } from "@/runtime/types";

const AGENT_DISPLAY_NAME_FALLBACK_BY_ID: Readonly<Record<RuntimeAgentId, string>> = {
	claude: "Claude Code",
	codex: "OpenAI Codex",
	cline: "Cline",
	gemini: "Gemini CLI",
	cursor: "Cursor",
	droid: "Factory Droid",
	kiro: "Kiro",
	kimi: "Kimi Code",
	omp: "Oh My Pi (omp)",
	antigravity: "Google Antigravity",
	opencode: "OpenCode",
};

const AGENT_SHORT_NAME_BY_ID: Readonly<Record<RuntimeAgentId, string>> = {
	claude: "Claude",
	codex: "Codex",
	cline: "Cline",
	gemini: "Gemini",
	cursor: "Cursor",
	droid: "Droid",
	kiro: "Kiro",
	kimi: "Kimi",
	omp: "omp",
	antigravity: "Antigravity",
	opencode: "OpenCode",
};

/**
 * 将 RuntimeAgentId 或已知 provider 键解析为友好完整展示名（优先读取 runtime catalog，避免裸显小写 agentId）。
 */
export function resolveAgentDisplayName(agentId: RuntimeAgentId | string | null | undefined): string {
	if (!agentId) {
		return "未知 Agent";
	}
	const resolved = resolveAgentIdForProviderKey(agentId);
	if (resolved) {
		const catalogEntry =
			typeof getRuntimeAgentCatalogEntry === "function" ? getRuntimeAgentCatalogEntry(resolved) : null;
		return catalogEntry?.label ?? AGENT_DISPLAY_NAME_FALLBACK_BY_ID[resolved];
	}
	return agentId;
}

/**
 * 解析紧凑短名（如 Claude / Codex / Antigravity / Kimi），用于空间受限卡片与 Tooltip 摘要。
 */
export function resolveAgentShortName(agentId: RuntimeAgentId | string | null | undefined): string {
	if (!agentId) {
		return "Agent";
	}
	const resolved = resolveAgentIdForProviderKey(agentId);
	if (resolved) {
		return AGENT_SHORT_NAME_BY_ID[resolved];
	}
	return agentId;
}

export interface AgentBrandIconProps {
	agentId: RuntimeAgentId | string | null | undefined;
	size?: number | string;
	/** 次要状态（无数据、退役、默认未固定等）降饱和呈现。 */
	muted?: boolean;
	/** 覆写品牌默认着色；未传时使用 getAgentVisual(agentId).className。 */
	colorClassName?: string;
	/** 可选角标（如固定 Lock、券临期红点、待决蓝点）。 */
	badge?: ReactNode;
	/** 传入后自动外包 Tooltip。 */
	tooltip?: ReactNode;
	tooltipSide?: "top" | "right" | "bottom" | "left";
	tooltipDelayDuration?: number;
	className?: string;
	iconClassName?: string;
	"aria-label"?: string;
	title?: string;
}

/**
 * 统一的 Coding Agent / Provider / Harness 品牌图标原语：
 * 自动解析 provider 别名、复用官方品牌 SVG 与语义着色，并统一对齐、角标与 Tooltip。
 */
export function AgentBrandIcon({
	agentId,
	size = 14,
	muted = false,
	colorClassName,
	badge,
	tooltip,
	tooltipSide = "top",
	tooltipDelayDuration,
	className,
	iconClassName,
	"aria-label": ariaLabel,
	title,
}: AgentBrandIconProps): React.ReactElement {
	const resolvedId = resolveAgentIdForProviderKey(agentId);
	const visual = getAgentVisual(resolvedId);
	const Icon = visual.Icon;

	const wrapperClassName = cn(
		"relative inline-flex shrink-0 items-center justify-center",
		muted && "opacity-55",
		className,
	);
	const resolvedTitle = tooltip ? undefined : title;
	const inner = (
		<>
			<Icon size={size} className={cn("shrink-0", colorClassName ?? visual.className, iconClassName)} />
			{badge}
		</>
	);
	const node = ariaLabel ? (
		<span
			className={wrapperClassName}
			data-agent-brand-icon={resolvedId ?? "unknown"}
			role="img"
			aria-label={ariaLabel}
			title={resolvedTitle}
		>
			{inner}
		</span>
	) : (
		<span className={wrapperClassName} data-agent-brand-icon={resolvedId ?? "unknown"} title={resolvedTitle}>
			{inner}
		</span>
	);

	if (tooltip) {
		return (
			<Tooltip content={tooltip} side={tooltipSide} delayDuration={tooltipDelayDuration}>
				{node}
			</Tooltip>
		);
	}
	return node;
}
