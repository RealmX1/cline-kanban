import type { RuntimeTerminalAgentModelSelectionOptionsResponse } from "@/runtime/types";

export function resolveCodexTaskReasoningEffortSelection(input: {
	explicitModelId: string | undefined;
	override: string | undefined;
	catalog: RuntimeTerminalAgentModelSelectionOptionsResponse | null;
	codexStartupPreview: RuntimeTerminalAgentModelSelectionOptionsResponse["codexStartupPreview"] | null;
	startInPlanMode: boolean;
	catalogWarning: string | null;
	catalogIsLoading?: boolean;
	catalogVerifiedInWorkspace: boolean;
}) {
	const catalog = input.catalog?.agentId === "codex" ? input.catalog : null;
	const preview = input.codexStartupPreview;
	const effectiveModelId = input.explicitModelId ?? preview?.configuredModelId ?? catalog?.defaultModelId;
	const model = effectiveModelId ? catalog?.options.find((option) => option.modelId === effectiveModelId) : undefined;
	const options = model?.supportedReasoningEfforts ?? [];
	// 首次读取还没有目录，也不算失败。已有健康目录时，刷新中的 loading 不取消不兼容拦截。
	const hasRefreshWarning = Boolean(input.catalogWarning || catalog?.warning);
	const inheritedEffort = preview
		? input.startInPlanMode
			? preview.planModeReasoningEffort
			: (preview.normalModeReasoningEffort ?? (hasRefreshWarning ? undefined : model?.defaultReasoningEffort))
		: undefined;
	// 同一项目本次已实测的目录在刷新失败时仍可用于校验，跨项目缓存或降级响应不能作为拦截依据。
	const canVerify = Boolean(
		catalog && !catalog.warning && input.catalogVerifiedInWorkspace && model?.supportedReasoningEfforts !== undefined,
	);
	const awaitingFirstCatalog =
		Boolean(input.catalogIsLoading) && !input.catalogVerifiedInWorkspace && !hasRefreshWarning;
	const validationError =
		canVerify &&
		(input.explicitModelId || preview) &&
		input.override &&
		!options.some((option) => option.effort === input.override)
			? `模型 ${effectiveModelId} 不支持推理强度 ${input.override}，请选择该模型支持的档位。`
			: null;
	return {
		options,
		inheritedEffort,
		validationError,
		recoveryMessage:
			!awaitingFirstCatalog && (hasRefreshWarning || !canVerify)
				? "推理档位未能加载，已保留选择和上次目录；目录或连接恢复后自动重验。"
				: null,
	};
}
