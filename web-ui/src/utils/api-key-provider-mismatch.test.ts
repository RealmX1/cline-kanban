import { describe, expect, it } from "vitest";
import { detectApiKeyProviderMismatch, maskApiKeyTail } from "@/utils/api-key-provider-mismatch";

describe("detectApiKeyProviderMismatch", () => {
	it.each([
		["sk-proj-test", "https://api.deepseek.com/v1", "OpenAI"],
		["sk-ant-test", "https://api.openai.com/v1", "Anthropic"],
		["AIzaTest", "https://api.openai.com/v1", "Google"],
		["sk-or-test", "https://api.anthropic.com/v1", "OpenRouter"],
	])("%s 配 %s 给出软提示", (keyPrefix, baseUrl, providerName) => {
		const mismatch = detectApiKeyProviderMismatch(keyPrefix, baseUrl);
		expect(mismatch?.expectedProviderName).toBe(providerName);
		expect(mismatch?.message).not.toContain(keyPrefix.slice(-4));
	});
	it.each([
		["sk-proj-test", "https://api.openai.com/v1"],
		["sk-ant-test", "https://api.anthropic.com"],
		["AIzaTest", "https://generativelanguage.googleapis.com/v1beta"],
		["sk-or-test", "https://openrouter.ai/api/v1"],
		["sk-plain", "https://api.deepseek.com/v1"],
		["sk-proj-test", undefined],
		["sk-proj-test", "not a url"],
	])("%s 配 %s 不提示", (keyPrefix, baseUrl) => {
		expect(detectApiKeyProviderMismatch(keyPrefix, baseUrl)).toBeNull();
	});
	it("尾号脱敏：短 key 一位不露", () => {
		expect(maskApiKeyTail("short")).toBe("••••");
		expect(maskApiKeyTail("sk-test-only-a1b2")).toBe("…a1b2");
	});
});
