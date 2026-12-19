import { getRuntimeAgentCatalogEntry, getRuntimeLaunchSupportedAgentCatalog } from "@runtime-agent-catalog";
import type { RuntimeAgentId } from "@/runtime/types";

export function resolveLaunchSupportedAgentCatalogEntry(agentId: RuntimeAgentId | null | undefined) {
	if (!agentId) return null;
	return getRuntimeLaunchSupportedAgentCatalog().find((entry) => entry.id === agentId) ?? null;
}

export function formatSelectedTaskAgentSummaryLabel(input: {
	agentId: RuntimeAgentId | undefined;
	defaultAgentId?: RuntimeAgentId | null;
	peerInstanceDefaultAgentOwnerDisplayName?: string | null;
}): string {
	if (input.peerInstanceDefaultAgentOwnerDisplayName) {
		if (input.agentId !== undefined) {
			const explicitAgentEntry =
				resolveLaunchSupportedAgentCatalogEntry(input.agentId) ?? getRuntimeAgentCatalogEntry(input.agentId);
			return explicitAgentEntry ? explicitAgentEntry.label : input.agentId;
		}
		const peerDefaultEntry = resolveLaunchSupportedAgentCatalogEntry(input.defaultAgentId);
		return peerDefaultEntry
			? `${peerDefaultEntry.label}（${input.peerInstanceDefaultAgentOwnerDisplayName} 默认）`
			: `${input.peerInstanceDefaultAgentOwnerDisplayName} 默认（未知具体 Agent）`;
	}
	const effectiveAgentId = input.agentId ?? input.defaultAgentId ?? null;
	const effectiveAgentEntry = effectiveAgentId ? getRuntimeAgentCatalogEntry(effectiveAgentId) : null;
	const isUsingDefaultOption =
		input.agentId === undefined || (input.defaultAgentId != null && input.agentId === input.defaultAgentId);
	if (effectiveAgentEntry) {
		return isUsingDefaultOption ? `${effectiveAgentEntry.label}（默认）` : effectiveAgentEntry.label;
	}
	return "默认";
}

// 卡片和编辑器共用短名称。缺少声明的旧摘要与明确跟随默认（null）分开显示。
export function formatBacklogStartupAgent(
	declaration: RuntimeAgentId | null | undefined,
	defaultAgentId?: RuntimeAgentId | null,
): string {
	if (declaration === undefined) return "启动 Agent 未知";
	const id = declaration ?? defaultAgentId;
	const label =
		id === "claude"
			? "Claude"
			: id === "codex"
				? "Codex"
				: id
					? (getRuntimeAgentCatalogEntry(id)?.label ?? id)
					: "未知";
	return `${declaration ? "固定" : "默认"} · ${label}`;
}
