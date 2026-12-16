// node scripts/update-auxiliary-ai-provider-catalog.mjs
import { writeFile } from "node:fs/promises";
import { generatedAt, providers } from "@opencode-ai/models/snapshot";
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
		})
		.sort((left, right) => left.id.localeCompare(right.id, "en"));
	return { id, name: id === "google" ? "Google Gemini" : provider.name, baseUrl, models };
});
await writeFile(
	new URL("../src/model-provider-access/auxiliary-ai-provider-catalog.json", import.meta.url),
	JSON.stringify({ generatedAt, presets }, null, "\t") + "\n",
);
