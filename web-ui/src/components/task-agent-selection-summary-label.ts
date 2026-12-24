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

export function formatBacklogStartupAgent(
	agentId: RuntimeAgentId | undefined,
	defaultAgentId?: RuntimeAgentId | null,
): string {
	const id = agentId ?? defaultAgentId;
	if (!id) return "跟随默认 · 未知";
	const label = id === "claude" ? "Claude" : id === "codex" ? "Codex" : (getRuntimeAgentCatalogEntry(id)?.label ?? id);
	return `${agentId ? "固定" : "跟随默认"} · ${label}`;
}
