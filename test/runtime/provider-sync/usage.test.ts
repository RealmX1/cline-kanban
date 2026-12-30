import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { attemptModelProviderChatCompletion } from "../../../src/model-provider-access/request-model-provider-chat-completion";
import { newDevice } from "../../../src/provider-sync/device";
import { activateUsage, startRequest, usageView } from "../../../src/provider-sync/usage";

it("同钥跨档案合计，区分探活与实际调用，缺失 token 不补零", async () => {
	const code = randomBytes(32).toString("base64url"),
		sample = randomUUID();
	const a = newDevice(code, "kanban-config", ["private"], false);
	const b = newDevice(code, "kanban-config", [], true);
	const prompt = {
		modelUsagePurpose: "provider_connectivity_test" as const,
		systemPrompt: "test",
		userPrompt: "test",
	};
	const credentials = {
		modelProviderId: "sample",
		apiKey: sample,
		baseUrl: "https://example.invalid",
		modelId: "fixture",
		systemCredential: true,
	};
	activateUsage(code, a.state);
	await attemptModelProviderChatCompletion(credentials, prompt, undefined, async () =>
		Response.json({
			choices: [{ message: { content: "ok" } }],
			usage: { prompt_tokens: 9, completion_tokens: 3 },
		}),
	);
	await attemptModelProviderChatCompletion({ ...credentials, systemCredential: false }, prompt, undefined, async () =>
		Response.json({}),
	);
	startRequest("openai", sample, "recognition", 2.5)?.(true);
	startRequest("private", sample, "text")?.(false);
	activateUsage(code, a.state);
	expect(a.state.usage.rows.map((r) => r.category)).toEqual(["test", "recognition"]);
	const incomplete = usageView(a.state.usage, undefined, new Map()).keys[0];
	expect(incomplete.local).toMatchObject({ input: 9, output: 3, requests: 2, seconds: 2.5 });
	expect(incomplete.remote).toBeNull();
	expect(incomplete.total).toBeNull();
	activateUsage(code, b.state);
	startRequest("another", sample, "speech", 13)?.(true);
	startRequest("another", sample, "speech", 7)?.(false);
	startRequest("another", sample, "text")?.(true, 6);
	startRequest("another", randomUUID(), "text")?.(true, 7, 10);
	activateUsage(code, b.state);
	const stats = usageView(a.state.usage, b.state.usage, new Map());
	expect(stats.keys).toHaveLength(2);
	expect(stats.keys[0].total).toEqual({
		input: 15,
		output: 3,
		missingOutput: true,
		missingInput: false,
		requests: 5,
		success: 4,
		failure: 1,
		characters: 20,
		seconds: 2.5,
	});
	expect(JSON.stringify(stats).includes(sample)).toBe(false);
});
