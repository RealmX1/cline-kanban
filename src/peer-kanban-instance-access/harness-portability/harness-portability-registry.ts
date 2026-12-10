import type { RuntimeAgentId } from "../../core/api-contract";
import { createClaudeHarnessPortabilityAdapter } from "./claude-harness-portability-adapter";
import { createCodexHarnessPortabilityAdapter } from "./codex-harness-portability-adapter";
import {
	createFallbackHandoverHarnessPortabilityAdapter,
	createRetiredClineHarnessPortabilityAdapter,
} from "./fallback-handover-harness-portability-adapter";
import type { HarnessPortabilityAdapter } from "./harness-portability-adapter";

// Harness 便携性适配器注册表：
// - 内建注册 Claude (L4)、Codex (L3) 与已退役 Cline (L0)，其余 agent 自动回落到诚实声明 L1 的交接摘要适配器；
// - 支持创建独立注册表实例或注入自定义适配器（供 Wave 2b `bcf1d` 接入 Antigravity L3/L4、Kimi L1/L2，
//   以及自动化测试验证自定义 L1/L2/L3/L4 插件零改动接入）。

export interface HarnessPortabilityAdapterRegistry {
	getAdapter(agentId: RuntimeAgentId | string | null | undefined): HarnessPortabilityAdapter | null;
	registerAdapter(adapter: HarnessPortabilityAdapter): void;
	listRegisteredAdapters(): HarnessPortabilityAdapter[];
}

export function createHarnessPortabilityAdapterRegistry(
	initialAdapters?: readonly HarnessPortabilityAdapter[],
): HarnessPortabilityAdapterRegistry {
	const adaptersByAgentId = new Map<string, HarnessPortabilityAdapter>();
	const fallbackCache = new Map<string, HarnessPortabilityAdapter>();

	const defaultAdapters = initialAdapters ?? [
		createClaudeHarnessPortabilityAdapter(),
		createCodexHarnessPortabilityAdapter(),
		createRetiredClineHarnessPortabilityAdapter(),
	];
	for (const adapter of defaultAdapters) {
		adaptersByAgentId.set(adapter.agentId, adapter);
	}

	return {
		getAdapter(agentId: RuntimeAgentId | string | null | undefined): HarnessPortabilityAdapter | null {
			if (!agentId) return null;
			const explicit = adaptersByAgentId.get(agentId);
			if (explicit) return explicit;
			let fallback = fallbackCache.get(agentId);
			if (!fallback) {
				fallback = createFallbackHandoverHarnessPortabilityAdapter(agentId as RuntimeAgentId);
				fallbackCache.set(agentId, fallback);
			}
			return fallback;
		},
		registerAdapter(adapter: HarnessPortabilityAdapter): void {
			adaptersByAgentId.set(adapter.agentId, adapter);
			fallbackCache.delete(adapter.agentId);
		},
		listRegisteredAdapters(): HarnessPortabilityAdapter[] {
			return [...adaptersByAgentId.values()];
		},
	};
}

let defaultHarnessPortabilityAdapterRegistry: HarnessPortabilityAdapterRegistry | null = null;

export function getDefaultHarnessPortabilityAdapterRegistry(): HarnessPortabilityAdapterRegistry {
	if (!defaultHarnessPortabilityAdapterRegistry) {
		defaultHarnessPortabilityAdapterRegistry = createHarnessPortabilityAdapterRegistry();
	}
	return defaultHarnessPortabilityAdapterRegistry;
}
