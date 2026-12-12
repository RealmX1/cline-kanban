import {
	getRuntimeAgentCatalogEntry,
	isKanbanCursorAgentModelId,
	isRuntimeAgentLaunchSupported,
} from "./agent-catalog";
import type { RuntimeTaskSessionSummary, RuntimeTaskTerminalAgentModelOverrideSettings } from "./api-contract";
import {
	isTaskMainSessionHandoverExistingTarget,
	resolveTaskMainSessionHandoverTargetAgentId,
	type TaskMainSessionHandoverAgentId,
	type TaskMainSessionHandoverDestination,
	taskMainSessionHandoverAgentIdSchema,
} from "./task-main-session-handover-contract";

export const TASK_MAIN_SESSION_HANDOVER_MODEL_OVERRIDE_SUPPORTED_AGENT_IDS = [
	"claude",
	"codex",
	"cursor",
	"kimi",
	"omp",
] as const;

export type TaskMainSessionHandoverModelOverrideAgentId =
	(typeof TASK_MAIN_SESSION_HANDOVER_MODEL_OVERRIDE_SUPPORTED_AGENT_IDS)[number];

export function isTaskMainSessionHandoverAgentSupported(agentId: unknown): agentId is TaskMainSessionHandoverAgentId {
	return (
		taskMainSessionHandoverAgentIdSchema.safeParse(agentId).success &&
		isRuntimeAgentLaunchSupported(agentId as TaskMainSessionHandoverAgentId)
	);
}

export function isTaskMainSessionHandoverModelOverrideSupported(
	agentId: TaskMainSessionHandoverAgentId,
): agentId is TaskMainSessionHandoverModelOverrideAgentId {
	return (TASK_MAIN_SESSION_HANDOVER_MODEL_OVERRIDE_SUPPORTED_AGENT_IDS as readonly string[]).includes(agentId);
}

export function validateTaskMainSessionHandoverModelOverride(
	destination: TaskMainSessionHandoverDestination,
	modelId: string | undefined,
): { ok: true; override: RuntimeTaskTerminalAgentModelOverrideSettings | undefined } | { ok: false; error: string } {
	if (modelId === undefined) return { ok: true, override: undefined };
	if (isTaskMainSessionHandoverExistingTarget(destination)) {
		return { ok: false, error: "交接给已有会话时不能覆盖目标模型（--model）。" };
	}
	const targetAgentId = resolveTaskMainSessionHandoverTargetAgentId(destination);
	if (!isTaskMainSessionHandoverModelOverrideSupported(targetAgentId)) {
		return {
			ok: false,
			error: `目标 Agent「${targetAgentId}」不支持在主会话交接时覆盖模型（仅支持 ${TASK_MAIN_SESSION_HANDOVER_MODEL_OVERRIDE_SUPPORTED_AGENT_IDS.join("、")}）。`,
		};
	}
	const trimmed = modelId.trim();
	if (!trimmed) {
		return { ok: false, error: "目标模型 ID 不能为空。" };
	}
	if (targetAgentId === "cursor" && !isKanbanCursorAgentModelId(trimmed)) {
		return {
			ok: false,
			error: "Cursor 目标模型覆盖必须使用 auto、composer 模型或 grok 模型。",
		};
	}
	return {
		ok: true,
		override: {
			agentId: targetAgentId,
			modelId: trimmed,
		},
	};
}

export function getTaskMainSessionHandoverNativeForkAvailability(
	source: RuntimeTaskSessionSummary,
	targetAgentId: TaskMainSessionHandoverAgentId,
) {
	const identity = source.agentNativeConversationSessionIdentity;
	const unavailableReason =
		source.agentId !== targetAgentId
			? "完整原生复刻需要来源与目标使用同一 Agent；跨 Agent 请使用交接材料。"
			: !["claude", "codex", "omp"].includes(targetAgentId)
				? "当前 Agent 不支持完整原生复刻，请使用交接材料。"
				: identity?.sourceAgentId !== targetAgentId || !source.workspacePath
					? "等待可靠的原生身份与工作目录；全新上下文仍可使用。"
					: (targetAgentId === "claude" || targetAgentId === "omp") && !identity.transcriptPath
						? "等待可靠的原生转录路径；全新上下文仍可使用。"
						: null;
	return { available: unavailableReason === null, unavailableReason };
}

export function listTaskMainSessionHandoverTargetCapabilities(source: RuntimeTaskSessionSummary) {
	return taskMainSessionHandoverAgentIdSchema.options
		.filter(isTaskMainSessionHandoverAgentSupported)
		.map((agentId) => ({
			agentId,
			label: getRuntimeAgentCatalogEntry(agentId)?.label ?? agentId,
			installationStatus: "unknown" as const,
			supportsModelOverride: isTaskMainSessionHandoverModelOverrideSupported(agentId),
			completeNativeConversationForkAvailability: getTaskMainSessionHandoverNativeForkAvailability(source, agentId),
		}));
}
