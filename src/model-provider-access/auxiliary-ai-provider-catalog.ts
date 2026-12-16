import { z } from "zod";
import { type AuxiliaryAiAdapter, auxiliaryAiProviderPresetSchema } from "../core/auxiliary-ai-settings-contract";
import type { KanbanModelProviderProfile } from "../core/notification-intelligence-settings-contract";
import catalog from "./auxiliary-ai-provider-catalog.json";

// 短版本号（1–2 位数字，后接结尾、`-` 或 `.`）开头的后缀表示新版本而非变体：claude-opus-4-8 不是 claude-opus-4 的变体，
// 而 8 位日期（claude-haiku-4-5-20251001）、gpt-4o-2024-08-06 这类后缀仍算变体。
const NEW_VERSION_SUFFIX_PATTERN = /^\d{1,2}(?:$|[-.])/u;

/**
 * 变体的直接基础模型：同一预设中最长的另一个 id，使本 id 以 `${base}-` 开头且剩余后缀不是新版本号，或以 `${base}:`
 * 开头（OpenRouter 的 `:free`、`:tee` 等部署变体）。例如 gpt-6.1-terra-healthcare → gpt-6.1-terra、
 * gpt-5.4-mini → gpt-5.4、z-ai/glm-5.3:free → z-ai/glm-5.3；不是任何模型的变体时返回 undefined。
 */
export function findAuxiliaryAiCatalogModelVariantBaseId(
	modelId: string,
	presetModelIds: readonly string[],
): string | undefined {
	let baseId: string | undefined;
	for (const candidateId of presetModelIds) {
		if (candidateId === modelId) continue;
		const isColonVariant = modelId.startsWith(`${candidateId}:`);
		const isDashVariant =
			modelId.startsWith(`${candidateId}-`) &&
			!NEW_VERSION_SUFFIX_PATTERN.test(modelId.slice(candidateId.length + 1));
		if (!isColonVariant && !isDashVariant) continue;
		if (!baseId || candidateId.length > baseId.length) baseId = candidateId;
	}
	return baseId;
}

function compareReleaseDatesDescending(left: string | undefined, right: string | undefined) {
	if (left === right) return 0;
	if (!left) return 1;
	if (!right) return -1;
	return left < right ? 1 : -1;
}

function compareModelsNewestFirst(
	left: { id: string; releaseDate?: string },
	right: { id: string; releaseDate?: string },
) {
	return (
		compareReleaseDatesDescending(left.releaseDate, right.releaseDate) ||
		right.id.localeCompare(left.id, "en", { numeric: true })
	);
}

/**
 * 把一个预设的模型排成新模型在前（设置页建议列表按数组顺序渲染）。按「直接基础模型」建成变体树：
 * 根模型（不是任何模型的变体）按发布日期倒序（无日期排最后）、同日按 id 自然数字倒序；每个模型后面紧跟它自己的
 * 变体，变体之间同样按发布日期倒序、再按 id 自然数字倒序，递归展开。这样变体始终紧跟其基础模型
 * （z-ai/glm-5.3-flash:tee 跟在 z-ai/glm-5.3-flash 之后），旧版本的新变体也不会浮到新版本之上。
 * 纯函数，供内置快照与将来的在线目录来源复用。
 */
export function sortAuxiliaryAiCatalogModelsNewestFirst<TModel extends { id: string; releaseDate?: string }>(
	models: readonly TModel[],
): TModel[] {
	const presetModelIds = models.map((model) => model.id);
	const roots: TModel[] = [];
	const variantsByBaseId = new Map<string, TModel[]>();
	for (const model of models) {
		const baseId = findAuxiliaryAiCatalogModelVariantBaseId(model.id, presetModelIds);
		if (baseId) variantsByBaseId.set(baseId, [...(variantsByBaseId.get(baseId) ?? []), model]);
		else roots.push(model);
	}
	const sorted: TModel[] = [];
	const expandedIds = new Set<string>();
	const appendWithVariants = (model: TModel) => {
		sorted.push(model);
		if (expandedIds.has(model.id)) return;
		expandedIds.add(model.id);
		for (const variant of [...(variantsByBaseId.get(model.id) ?? [])].sort(compareModelsNewestFirst))
			appendWithVariants(variant);
	};
	for (const root of [...roots].sort(compareModelsNewestFirst)) appendWithVariants(root);
	return sorted;
}

// 目录文件里每个预设都带 retiredModels（缺省视为空），下发前端时原样保留供能力查询。
const auxiliaryAiProviderCatalogPresetsSchema = z.array(
	auxiliaryAiProviderPresetSchema.extend({
		retiredModels: auxiliaryAiProviderPresetSchema.shape.models.default([]),
	}),
);
type AuxiliaryAiProviderCatalogPreset = z.infer<typeof auxiliaryAiProviderCatalogPresetsSchema>[number];

/**
 * 目录预设 → 下发给设置页的预设：只对在架 models 排序；retiredModels 不参与排序与变体分组（否则下架的无日期基础模型
 * 会把在架变体一起拖到列表末尾），原样保留供能力查询。
 */
export function buildAuxiliaryAiProviderPreset(
	preset: AuxiliaryAiProviderCatalogPreset,
): AuxiliaryAiProviderCatalogPreset {
	return { ...preset, models: sortAuxiliaryAiCatalogModelsNewestFirst(preset.models) };
}

/** 设置页用的预设：models 只含上游在架模型并按新模型在前排序，retiredModels 只供能力查询。 */
export const auxiliaryAiProviderPresets = auxiliaryAiProviderCatalogPresetsSchema
	.parse(catalog.presets)
	.map(buildAuxiliaryAiProviderPreset);

/**
 * 查模型的能力元数据（图片输入、推理档位）：先查在架模型，再查上游已下架但仍可能被已保存绑定使用的条目，
 * 避免上游下架让已有绑定的能力判定退化。前端用途编辑器按同一顺序查找。
 */
export function findAuxiliaryAiCatalogModel(adapter: AuxiliaryAiAdapter | undefined, modelId: string) {
	const preset = auxiliaryAiProviderPresets.find((entry) => entry.id === adapter);
	return (
		preset?.models.find((model) => model.id === modelId) ??
		preset?.retiredModels.find((model) => model.id === modelId)
	);
}

export function resolveAuxiliaryAiProfileAdapter(profile: KanbanModelProviderProfile): AuxiliaryAiAdapter | undefined {
	if (profile.adapterId) return profile.adapterId;
	// 旧自定义端点保留原有通信契约。确认是官方端点后才启用对应 SDK。
	const endpoint = profile.baseUrl?.replace(/\/+$/u, "");
	if (endpoint === "https://api.deepseek.com" || endpoint === "https://api.deepseek.com/v1") return "deepseek";
	if (endpoint && /^https:\/\/api\.minimax\.(?:io|chat|cn)\/v1$/u.test(endpoint)) return "minimax";
	return undefined;
}
