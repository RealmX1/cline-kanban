// Provider ID 的客户端校验：规则与运行时契约 kanbanModelProviderProfileSchema.modelProviderId 保持一致
// （src/core/notification-intelligence-settings-contract.ts：/^[a-z0-9-]+$/u，最长 80）。
// 只做提示与可选的一键规范化，绝不静默改写用户输入。

export const MODEL_PROVIDER_ID_PATTERN = /^[a-z0-9-]+$/u;
export const MODEL_PROVIDER_ID_MAX_LENGTH = 80;
export const MODEL_PROVIDER_ID_FORMAT_MESSAGE = "只能包含小写字母、数字和连字符（-），例如 my-openai";

export function describeModelProviderIdProblem(modelProviderId: string): string | null {
	if (!MODEL_PROVIDER_ID_PATTERN.test(modelProviderId)) return MODEL_PROVIDER_ID_FORMAT_MESSAGE;
	if (modelProviderId.length > MODEL_PROVIDER_ID_MAX_LENGTH) return `不能超过 ${MODEL_PROVIDER_ID_MAX_LENGTH} 个字符`;
	return null;
}

/** 一键规范化建议：转小写，空白与下划线换成 `-`，去掉其他字符；结果仍不合规时返回 null。 */
export function suggestNormalizedModelProviderId(modelProviderId: string): string | null {
	const normalized = modelProviderId
		.toLowerCase()
		.replace(/[\s_]+/gu, "-")
		.replace(/[^a-z0-9-]/gu, "")
		.replace(/-{2,}/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, MODEL_PROVIDER_ID_MAX_LENGTH);
	return normalized && normalized !== modelProviderId && !describeModelProviderIdProblem(normalized)
		? normalized
		: null;
}

/**
 * 从显示名称就地生成 ID（不做任何翻译）：转小写，空白与下划线换成 `-`，丢弃所有非 ASCII 字母数字字符（含中文），
 * 合并连字符。结果为空返回 null，由调用方回退为 `provider-N`。
 */
export function slugifyDisplayNameToModelProviderId(displayName: string): string | null {
	const slug = displayName
		.toLowerCase()
		.replace(/[\s_]+/gu, "-")
		.replace(/[^a-z0-9-]/gu, "")
		.replace(/-{2,}/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, MODEL_PROVIDER_ID_MAX_LENGTH)
		.replace(/-+$/u, "");
	return slug || null;
}
