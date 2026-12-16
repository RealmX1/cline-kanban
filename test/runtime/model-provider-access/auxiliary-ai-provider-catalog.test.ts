import { describe, expect, it } from "vitest";
import {
	auxiliaryAiProviderPresets,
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

describe("内置目录快照", () => {
	const openAiModelIds = auxiliaryAiProviderPresets
		.find((preset) => preset.id === "openai")
		?.models.map((entry) => entry.id);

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
