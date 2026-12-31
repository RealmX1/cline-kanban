import type { RuntimeConfigState } from "../config/runtime-config";
import type { RuntimeBoardCard, RuntimeCreationResolvedSettings } from "../core/api-contract";
import { resolveCreationStartupSettings } from "../core/creation-startup-settings";
import { resolveTaskAgentPermissionModeFromLegacyAutonomousFlag } from "../core/task-agent-permission-mode";
import {
	readCreationAgentDefaultModel,
	readCreationAgentDefaultModelWithoutBlockingBacklogCard,
	readStaticallyKnownCreationAgentDefaultModelId,
} from "../terminal/creation-agent-default-model";

export async function resolveWebTaskCreationSettings(
	workspacePath: string,
	card: RuntimeBoardCard,
	config: RuntimeConfigState,
): Promise<RuntimeCreationResolvedSettings> {
	const agentId = card.agentId ?? config.selectedAgentId;
	const modelId =
		card.terminalAgentModelOverrideSettings?.agentId === agentId
			? card.terminalAgentModelOverrideSettings.modelId
			: undefined;
	const defaults = await readCreationAgentDefaultModelWithoutBlockingBacklogCard(
		() => readCreationAgentDefaultModel(agentId, workspacePath, modelId),
		{ taskAgentSessionInitialization: card.taskAgentSessionInitialization },
	);
	return describeWebTaskCreationSettings(card, config, defaults.modelId);
}

export function describeWebTaskCreationSettings(
	card: RuntimeBoardCard,
	config: RuntimeConfigState,
	defaultModelId = readStaticallyKnownCreationAgentDefaultModelId(card.agentId ?? config.selectedAgentId),
): RuntimeCreationResolvedSettings {
	const agentId = card.agentId ?? config.selectedAgentId;
	const modelId =
		card.terminalAgentModelOverrideSettings?.agentId === agentId
			? card.terminalAgentModelOverrideSettings.modelId
			: undefined;
	return {
		...resolveCreationStartupSettings({
			agentId,
			agentSelectionSource: card.agentId ? "explicit_request" : "workspace_config_default",
			startInPlanMode: card.startInPlanMode,
			startInPlanModeSelectionSource: "unknown",
			taskAgentPermissionMode:
				card.taskAgentPermissionMode ??
				resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(config.agentAutonomousModeEnabled),
			permissionSelectionSource: card.taskAgentPermissionMode === undefined ? "workspace_config_default" : "unknown",
			modelId,
			modelSelectionSource: modelId || defaultModelId === null ? "unknown" : undefined,
			defaultModelId,
			requestedAgentSessionTransport:
				agentId === "omp"
					? card.ompAgentSessionTransport
					: agentId === "codex"
						? card.initialSessionTransport
						: undefined,
			// OMP 卡可能自动固化了全局默认。Codex 对话只有主动选择才写入，沿用 explicit_request。
			sessionTransportSelectionSource: agentId === "omp" && card.ompAgentSessionTransport ? "unknown" : undefined,
			defaultSessionTransport: agentId === "omp" ? config.ompAgentSessionTransportForNewTasks : undefined,
		}),
		baseRef: { value: card.baseRef, source: "unknown" },
		worktreeMode: {
			value: card.worktreeMode ?? "branch",
			source: card.worktreeMode ? "unknown" : "built_in_default",
		},
	};
}
