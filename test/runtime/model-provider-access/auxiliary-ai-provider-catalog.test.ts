import { describe, expect, it } from "vitest";
import { notificationIntelligenceSettingsResponseSchema } from "../../../src/core/notification-intelligence-settings-contract";
import {
	auxiliaryAiProviderPresets,
	buildAuxiliaryAiProviderPreset,
	findAuxiliaryAiCatalogModel,
	findAuxiliaryAiCatalogModelVariantBaseId,
	sortAuxiliaryAiCatalogModelsNewestFirst,
} from "../../../src/model-provider-access/auxiliary-ai-provider-catalog";

describe("findAuxiliaryAiCatalogModelVariantBaseId", () => {
	const presetModelIds = [
		"gpt-6.1-terra",
		"gpt-6.1-terra-healthcare",
		"gpt-5.4",
		"gpt-5.4-mini",
		"claude-haiku-4-5",
		"claude-haiku-4-5-20251001",
		"gpt-4o",
		"gpt-4o-2024-08-06",
		"deepseek-v4-flash",
		"deepseek-v4-flash-vision-exp",
		"claude-opus-4",
		"claude-opus-4-8",
	];

	it.each([
		["gpt-6.1-terra-healthcare", "gpt-6.1-terra"],
		["gpt-5.4-mini", "gpt-5.4"],
		["claude-haiku-4-5-20251001", "claude-haiku-4-5"],
		["gpt-4o-2024-08-06", "gpt-4o"],
		["deepseek-v4-flash-vision-exp", "deepseek-v4-flash"],
	])("%s 的基础模型是 %s", (modelId, baseId) => {
		expect(findAuxiliaryAiCatalogModelVariantBaseId(modelId, presetModelIds)).toBe(baseId);
	});

	it.each(["claude-opus-4-8", "gpt-6.1-terra", "gpt-5.4"])("%s 不是变体（短版本号后缀表示新版本）", (modelId) => {
		expect(findAuxiliaryAiCatalogModelVariantBaseId(modelId, presetModelIds)).toBeUndefined();
	});
});

describe("sortAuxiliaryAiCatalogModelsNewestFirst", () => {
	const model = (id: string, releaseDate?: string) => (releaseDate ? { id, releaseDate } : { id });

	it("按根模型发布日期倒序分组，变体紧跟根模型，无日期排最后", () => {
		const alphabetical = [
			model("gpt-4.1"),
			model("gpt-5.4", "2026-03-05"),
			model("gpt-5.4-mini", "2026-03-20"),
			model("gpt-5.4-mini-2026-03-17", "2026-03-17"),
			model("gpt-6.1-terra", "2026-10-26"),
			model("gpt-6.1-terra-healthcare", "2026-12-11"),
			model("gpt-6.2-sol", "2026-11-17"),
			model("gpt-6.2-sol-healthcare", "2026-11-24"),
			model("gpt-6.3-astra", "2026-12-11"),
			model("gpt-6.3-astra-fast", "2026-12-12"),
			model("gpt-6.3-astra-healthcare", "2026-12-11"),
		];
		const sorted = sortAuxiliaryAiCatalogModelsNewestFirst(alphabetical);
		expect(sorted.map((entry) => entry.id)).toEqual([
			"gpt-6.3-astra",
			"gpt-6.3-astra-fast",
			"gpt-6.3-astra-healthcare",
			"gpt-6.2-sol",
			"gpt-6.2-sol-healthcare",
			"gpt-6.1-terra",
			"gpt-6.1-terra-healthcare",
			"gpt-5.4",
			"gpt-5.4-mini",
			"gpt-5.4-mini-2026-03-17",
			"gpt-4.1",
		]);
		expect(alphabetical[0]?.id).toBe("gpt-4.1");
	});

	it("同日的根模型按 id 自然数字倒序；短版本号不归入旧版本分组", () => {
		const sorted = sortAuxiliaryAiCatalogModelsNewestFirst([
			model("claude-opus-4", "2025-05-22"),
			model("claude-opus-4-8", "2026-05-28"),
			model("claude-opus-4-10", "2026-05-28"),
			model("claude-haiku-4-5", "2025-10-15"),
			model("claude-haiku-4-5-20251001", "2025-10-15"),
		]);
		expect(sorted.map((entry) => entry.id)).toEqual([
			"claude-opus-4-10",
			"claude-opus-4-8",
			"claude-haiku-4-5",
			"claude-haiku-4-5-20251001",
			"claude-opus-4",
		]);
	});
});

describe("buildAuxiliaryAiProviderPreset", () => {
	const entry = (id: string, releaseDate?: string) => ({
		id,
		name: id,
		imageInput: false,
		reasoning: [],
		...(releaseDate ? { releaseDate } : {}),
	});

	it("下架条目不参与排序：下架的无日期基础模型不会把在架变体拖到更早的独立模型之后", () => {
		const preset = buildAuxiliaryAiProviderPreset({
			id: "openrouter",
			name: "OpenRouter",
			baseUrl: "https://fixture.invalid/v1",
			models: [entry("other/older-model", "2025-06-01"), entry("vendor/large-2512", "2025-12-02")],
			retiredModels: [entry("vendor/large")],
		});
		expect(preset.models.map((model) => model.id)).toEqual(["vendor/large-2512", "other/older-model"]);
		expect(preset.retiredModels.map((model) => model.id)).toEqual(["vendor/large"]);
	});
});

describe("OpenRouter 冒号变体", () => {
	const model = (id: string, releaseDate: string) => ({ id, releaseDate });

	it.each([
		["qwen/qwen4-35b-a3b:tee", "qwen/qwen4-35b-a3b"],
		["z-ai/glm-5.3:free", "z-ai/glm-5.3"],
		["z-ai/glm-5.3-flash:tee", "z-ai/glm-5.3-flash"],
	])("%s 的基础模型是 %s", (modelId, baseId) => {
		expect(
			findAuxiliaryAiCatalogModelVariantBaseId(modelId, [
				"qwen/qwen4-35b-a3b",
				"z-ai/glm-5.3",
				"z-ai/glm-5.3-flash",
				modelId,
			]),
		).toBe(baseId);
	});

	it("冒号变体紧跟各自的基础模型，不脱离分组也不排在基础模型之前", () => {
		const sorted = sortAuxiliaryAiCatalogModelsNewestFirst([
			model("google/gemma-4-31b-it", "2026-04-02"),
			model("google/gemma-4-31b-it:free", "2026-04-02"),
			model("google/gemma-4-31b-it:tee", "2026-04-02"),
			model("qwen/qwen4-35b-a3b", "2026-12-04"),
			model("qwen/qwen4-35b-a3b:tee", "2026-12-04"),
			model("z-ai/glm-5.3", "2026-08-14"),
			model("z-ai/glm-5.3-flash", "2026-08-26"),
			model("z-ai/glm-5.3-flash:tee", "2026-08-26"),
			model("z-ai/glm-5.3-flashx", "2026-09-18"),
			model("z-ai/glm-5.3-flashx-legal", "2026-11-02"),
			model("z-ai/glm-5.3:free", "2026-08-14"),
		]);
		expect(sorted.map((entry) => entry.id)).toEqual([
			"qwen/qwen4-35b-a3b",
			"qwen/qwen4-35b-a3b:tee",
			"z-ai/glm-5.3",
			"z-ai/glm-5.3-flashx",
			"z-ai/glm-5.3-flashx-legal",
			"z-ai/glm-5.3-flash",
			"z-ai/glm-5.3-flash:tee",
			"z-ai/glm-5.3:free",
			"google/gemma-4-31b-it",
			"google/gemma-4-31b-it:tee",
			"google/gemma-4-31b-it:free",
		]);
	});
});

describe("内置目录快照", () => {
	const openAiModelIds = auxiliaryAiProviderPresets
		.find((preset) => preset.id === "openai")
		?.models.map((entry) => entry.id);

	const suggestionIds = (presetId: string) =>
		auxiliaryAiProviderPresets.find((preset) => preset.id === presetId)?.models.map((entry) => entry.id) ?? [];

	it("上游下架的旧条目不进建议列表，只用于能力查询", () => {
		expect(suggestionIds("openai")).not.toContain("gpt-5-mini");
		expect(suggestionIds("anthropic")).not.toContain("claude-sonnet-4-5");
		expect(suggestionIds("openrouter")).not.toContain("openai/gpt-5-pro");
		expect(suggestionIds("openrouter")).not.toContain("stepfun/step-5-preview");
		expect(findAuxiliaryAiCatalogModel("openai", "gpt-5-mini")).toMatchObject({ imageInput: true });
		expect(findAuxiliaryAiCatalogModel("anthropic", "claude-sonnet-4-5")).toMatchObject({ imageInput: true });
		expect(findAuxiliaryAiCatalogModel("openai", "gpt-6.3-astra")?.id).toBe("gpt-6.3-astra");
		for (const preset of auxiliaryAiProviderPresets) {
			const liveIds = new Set(preset.models.map((entry) => entry.id));
			expect(preset.retiredModels.filter((entry) => liveIds.has(entry.id))).toEqual([]);
		}
	});

	it("下发给前端的预设契约保留下架条目的能力元数据，供用途编辑器限制推理档位", () => {
		const presets =
			notificationIntelligenceSettingsResponseSchema.shape.providerPresets.parse(auxiliaryAiProviderPresets);
		const openAi = presets?.find((preset) => preset.id === "openai");
		expect(openAi?.models.map((entry) => entry.id)).not.toContain("gpt-5-pro");
		expect(openAi?.retiredModels?.find((entry) => entry.id === "gpt-5-pro")).toMatchObject({ reasoning: ["high"] });
	});

	it("在架的带日期模型不会被下架的旧基础模型拖到列表末尾", () => {
		const openRouterIds = suggestionIds("openrouter");
		const index = openRouterIds.indexOf("mistralai/mistral-large-2512");
		expect(index).toBeGreaterThanOrEqual(0);
		expect(index).toBeLessThan(openRouterIds.length - 1);
		const undatedTail = (
			auxiliaryAiProviderPresets.find((preset) => preset.id === "openrouter")?.models ?? []
		).filter((entry) => !entry.releaseDate);
		expect(undatedTail).toEqual([]);
	});

	it("OpenAI 预设包含 gpt-6.3-astra 并以它开头", () => {
		expect(openAiModelIds).toContain("gpt-6.3-astra");
		expect(openAiModelIds?.[0]).toBe("gpt-6.3-astra");
	});

	it("新版本的基础模型排在旧版本的新变体之前", () => {
		expect(openAiModelIds?.indexOf("gpt-6.2-sol")).toBeLessThan(
			openAiModelIds?.indexOf("gpt-6.1-terra-healthcare") ?? -1,
		);
	});
});
