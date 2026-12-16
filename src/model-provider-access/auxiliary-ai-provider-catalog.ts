import { z } from "zod";
import { type AuxiliaryAiAdapter, auxiliaryAiProviderPresetSchema } from "../core/auxiliary-ai-settings-contract";
import type { KanbanModelProviderProfile } from "../core/notification-intelligence-settings-contract";
import catalog from "./auxiliary-ai-provider-catalog.json";

// 短版本号（1–2 位数字，后接结尾、`-` 或 `.`）开头的后缀表示新版本而非变体：claude-opus-4-8 不是 claude-opus-4 的变体，
// 而 8 位日期（claude-haiku-4-5-20251001）、gpt-4o-2024-08-06 这类后缀仍算变体。
const NEW_VERSION_SUFFIX_PATTERN = /^\d{1,2}(?:$|[-.])/u;

/**
 * 变体的直接基础模型：同一预设中最长的另一个 id，使本 id 以 `${base}-` 开头，且剩余后缀不是新版本号。
 * 例如 gpt-6.1-terra-healthcare → gpt-6.1-terra、gpt-5.4-mini → gpt-5.4；不是任何模型的变体时返回 undefined。
 */
export function findAuxiliaryAiCatalogModelVariantBaseId(
	modelId: string,
	presetModelIds: readonly string[],
): string | undefined {
	let baseId: string | undefined;
	for (const candidateId of presetModelIds) {
		if (candidateId === modelId || !modelId.startsWith(`${candidateId}-`)) continue;
		if (NEW_VERSION_SUFFIX_PATTERN.test(modelId.slice(candidateId.length + 1))) continue;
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

function compareModelIdsNaturalDescending(left: string, right: string) {
	return right.localeCompare(left, "en", { numeric: true });
}

/**
 * 把一个预设的模型排成新模型在前（设置页建议列表按数组顺序渲染）。变体紧跟在其根基础模型之后（沿变体链解析到根）；
 * 分组按根模型发布日期倒序（无日期排最后），同日按根 id 自然数字倒序；组内根模型在前，其余变体按发布日期倒序、
 * 再按 id 自然数字倒序。纯函数，供内置快照与将来的在线目录来源复用。
 */
export function sortAuxiliaryAiCatalogModelsNewestFirst<TModel extends { id: string; releaseDate?: string }>(
	models: readonly TModel[],
): TModel[] {
	const presetModelIds = models.map((model) => model.id);
	const releaseDateById = new Map(models.map((model) => [model.id, model.releaseDate]));
	const findRootId = (modelId: string) => {
		let rootId = modelId;
		for (
			let baseId = findAuxiliaryAiCatalogModelVariantBaseId(rootId, presetModelIds);
			baseId;
			baseId = findAuxiliaryAiCatalogModelVariantBaseId(rootId, presetModelIds)
		)
			rootId = baseId;
		return rootId;
	};
	const groups = new Map<string, TModel[]>();
	for (const model of models) {
		const rootId = findRootId(model.id);
		groups.set(rootId, [...(groups.get(rootId) ?? []), model]);
	}
	return [...groups.entries()]
		.sort(
			([leftRootId], [rightRootId]) =>
				compareReleaseDatesDescending(releaseDateById.get(leftRootId), releaseDateById.get(rightRootId)) ||
				compareModelIdsNaturalDescending(leftRootId, rightRootId),
		)
		.flatMap(([rootId, members]) =>
			[...members].sort(
				(left, right) =>
					Number(right.id === rootId) - Number(left.id === rootId) ||
					compareReleaseDatesDescending(left.releaseDate, right.releaseDate) ||
					compareModelIdsNaturalDescending(left.id, right.id),
			),
		);
}

export const auxiliaryAiProviderPresets = z
	.array(auxiliaryAiProviderPresetSchema)
	.parse(catalog.presets)
	.map((preset) => ({ ...preset, models: sortAuxiliaryAiCatalogModelsNewestFirst(preset.models) }));

export function findAuxiliaryAiCatalogModel(adapter: AuxiliaryAiAdapter | undefined, modelId: string) {
	return auxiliaryAiProviderPresets
		.find((preset) => preset.id === adapter)
		?.models.find((model) => model.id === modelId);
}

export function resolveAuxiliaryAiProfileAdapter(profile: KanbanModelProviderProfile): AuxiliaryAiAdapter | undefined {
	if (profile.adapterId) return profile.adapterId;
	// 旧自定义端点保留原有通信契约。确认是官方端点后才启用对应 SDK。
	const endpoint = profile.baseUrl?.replace(/\/+$/u, "");
	if (endpoint === "https://api.deepseek.com" || endpoint === "https://api.deepseek.com/v1") return "deepseek";
	if (endpoint && /^https:\/\/api\.minimax\.(?:io|chat|cn)\/v1$/u.test(endpoint)) return "minimax";
	return undefined;
}
