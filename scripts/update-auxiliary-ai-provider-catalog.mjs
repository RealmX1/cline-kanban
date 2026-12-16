// node scripts/update-auxiliary-ai-provider-catalog.mjs
import { readFile, writeFile } from "node:fs/promises";
import { generatedAt, providers } from "@opencode-ai/models/snapshot";
const catalogUrl = new URL("../src/model-provider-access/auxiliary-ai-provider-catalog.json", import.meta.url);
// 目录同时承担运行时能力判定（图片输入、推理档位）：上游快照下架的条目沿用上一版元数据，单独放进预设的
// retiredModels，只供已保存绑定查能力，不进建议列表、也不参与排序与变体分组。
// 规则：retired =（上一版 models + 上一版 retiredModels）− 本次上游；重新出现在上游的条目回到 models。
const previousPresets = await readFile(catalogUrl, "utf8").then(
	(text) => JSON.parse(text).presets ?? [],
	(error) => {
		if (error?.code === "ENOENT") return [];
		throw error;
	},
);
const selectedProviders = [
	["deepseek", "https://api.deepseek.com"],
	["minimax", "https://api.minimax.io/v1"],
	["openai", "https://api.openai.com/v1"],
	["anthropic", "https://api.anthropic.com/v1"],
	["google", "https://generativelanguage.googleapis.com/v1beta"],
	["openrouter", "https://openrouter.ai/api/v1"],
];
const levels = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const presets = selectedProviders.map(([id, baseUrl]) => {
	const provider = providers[id];
	const models = Object.values(provider.models)
		.filter((model) => (model.type ?? "chat") === "chat" && model.modalities?.output?.includes("text") && !/(?:deep-research|llama-guard|content-safety)/u.test(model.id))
		.map((model) => {
			const reasoning = new Set();
			for (const option of model.reasoning_options ?? []) {
				if (option.type === "effort") {
					for (const value of option.values) {
						const level = value ?? "none";
						if (levels.has(level) && !(id === "openrouter" && level === "max")) reasoning.add(level);
					}
				}
				if (option.type === "toggle") reasoning.add("none").add("low");
				if (option.type === "budget_tokens") reasoning.add("low").add("medium").add("high");
			}
			return {
				id: model.id,
				name: id === "deepseek" ? model.id : model.name,
				imageInput: model.modalities?.input?.includes("image") ?? false,
				reasoning: [...reasoning],
				...(model.release_date ? { releaseDate: model.release_date } : {}),
			};
		});
	const upstreamModelIds = new Set(models.map((model) => model.id));
	const previousPreset = previousPresets.find((preset) => preset.id === id);
	const retiredModels = new Map();
	for (const model of [...(previousPreset?.retiredModels ?? []), ...(previousPreset?.models ?? [])])
		if (!upstreamModelIds.has(model.id)) retiredModels.set(model.id, model);
	const byId = (left, right) => left.id.localeCompare(right.id, "en");
	return {
		id,
		name: id === "google" ? "Google Gemini" : provider.name,
		baseUrl,
		models: models.sort(byId),
		retiredModels: [...retiredModels.values()].sort(byId),
	};
});
await writeFile(
	catalogUrl,
	JSON.stringify({ generatedAt, presets }, null, "\t") + "\n",
);
