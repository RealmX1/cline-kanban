import { z } from "zod";
import { type AuxiliaryAiAdapter, auxiliaryAiProviderPresetSchema } from "../core/auxiliary-ai-settings-contract";
import type { KanbanModelProviderProfile } from "../core/notification-intelligence-settings-contract";
import catalog from "./auxiliary-ai-provider-catalog.json";

export const auxiliaryAiProviderPresets = z.array(auxiliaryAiProviderPresetSchema).parse(catalog.presets);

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
