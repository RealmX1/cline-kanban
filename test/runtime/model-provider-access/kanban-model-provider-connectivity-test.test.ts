import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { testKanbanModelProviderConnection } from "../../../src/model-provider-access/kanban-model-provider-connectivity-test";
import {
	getNotificationIntelligenceSettings,
	saveKanbanModelProviderProfile,
	saveNotificationIntelligenceSettings,
} from "../../../src/model-provider-access/kanban-model-provider-settings";
import { requestModelProviderJsonObject } from "../../../src/model-provider-access/request-model-provider-chat-completion";
import { createTempDir } from "../../utilities/temp-dir";

const vault = vi.hoisted(() => new Map<string, string>());
vi.mock("@napi-rs/keyring", () => ({
	AsyncEntry: class {
		constructor(
			_service: string,
			private reference: string,
		) {}
		async getPassword() {
			return vault.get(this.reference);
		}
		async setPassword(value: string) {
			vault.set(this.reference, value);
		}
		async deletePassword() {
			return vault.delete(this.reference);
		}
	},
}));
const usageRecords = vi.hoisted(() => [] as unknown[]);
vi.mock("../../../src/model-provider-access/model-provider-usage-record", () => ({
	recordModelProviderUsage: (record: unknown) => usageRecords.push(record),
}));

// 假 key：只用于断言它不会出现在响应、usage 记录或错误文案中。
const FAKE_API_KEY = "demo-provider-a1b2";
const UPSTREAM_SECRET_ECHO = "demo-upstream-echo";

let storage: ReturnType<typeof createTempDir>;
beforeEach(() => {
	storage = createTempDir("provider-connectivity-test");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", storage.path);
	usageRecords.length = 0;
});
afterEach(() => {
	vi.unstubAllEnvs();
	storage.cleanup();
});

async function saveTextProvider(modelProviderId: string, adapterId: "openai" | "deepseek" | "openai_compatible") {
	await saveKanbanModelProviderProfile({
		profile: {
			modelProviderId,
			displayName: modelProviderId,
			adapterId,
			providerProtocol: "openai_compatible",
			credentialSource: "system_credential_store",
			baseUrl: "https://fixture.invalid/v1",
			defaultModelId: "fixture-model",
		},
		apiKey: FAKE_API_KEY,
	});
}

function requestBody(fetchImplementation: ReturnType<typeof vi.fn<typeof fetch>>, index = 0): Record<string, unknown> {
	return JSON.parse(String(fetchImplementation.mock.calls[index]?.[1]?.body)) as Record<string, unknown>;
}

function expectNoSecretLeak(value: unknown) {
	const serialized = JSON.stringify(value);
	expect(serialized).not.toContain(FAKE_API_KEY);
	expect(serialized).not.toContain(UPSTREAM_SECRET_ECHO);
	expect(serialized).not.toContain("fixture.invalid");
}

const ssePayload = (events: Array<Record<string, unknown>>) =>
	events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");

describe("testKanbanModelProviderConnection", () => {
	it("OpenAI Responses 用 max_output_tokens=16 探活，因输出上限截断也算连通", async () => {
		await saveTextProvider("probe-openai", "openai");
		const fetchImplementation = vi.fn<typeof fetch>(
			async () =>
				new Response(
					ssePayload([
						{ type: "response.created", response: { id: "resp", model: "gpt-fixture", created_at: 1 } },
						{
							type: "response.output_item.added",
							output_index: 0,
							item: { type: "message", id: "msg", role: "assistant", status: "in_progress", content: [] },
						},
						{
							type: "response.output_text.delta",
							item_id: "msg",
							output_index: 0,
							content_index: 0,
							delta: "O",
						},
						{
							type: "response.incomplete",
							response: {
								id: "resp",
								model: "gpt-fixture",
								status: "incomplete",
								incomplete_details: { reason: "max_output_tokens" },
								usage: { input_tokens: 10, output_tokens: 16, total_tokens: 26 },
							},
						},
					]),
					{ status: 200, headers: { "Content-Type": "text/event-stream" } },
				),
		);
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-openai" },
			{ fetchImplementation },
		);
		expect(result).toMatchObject({ ok: true, httpStatusCode: 200, testedModelId: "fixture-model" });
		expect(fetchImplementation).toHaveBeenCalledTimes(1);
		expect(requestBody(fetchImplementation)).toMatchObject({ max_output_tokens: 16 });
		expect(usageRecords).toEqual([
			expect.objectContaining({ modelUsagePurpose: "provider_connectivity_test", outcome: "completed" }),
		]);
		expectNoSecretLeak(result);
		expectNoSecretLeak(usageRecords);
	});

	it.each(["openai_compatible", "deepseek"] as const)(
		"%s chat 探活用 max_tokens=1，finish_reason=length 判为连通",
		async (adapterId) => {
			await saveTextProvider(`probe-${adapterId.replaceAll("_", "-")}`, adapterId);
			const fetchImplementation = vi.fn<typeof fetch>(async () =>
				Response.json({
					model: "fixture-model",
					choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "O" } }],
					usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
				}),
			);
			const result = await testKanbanModelProviderConnection(
				{ modelProviderId: `probe-${adapterId.replaceAll("_", "-")}` },
				{ fetchImplementation },
			);
			expect(result).toMatchObject({ ok: true, testedModelId: "fixture-model" });
			expect(requestBody(fetchImplementation)).toMatchObject({ max_tokens: 1 });
			expectNoSecretLeak(result);
		},
	);

	it.each([
		{ status: 401, failureCode: "authentication_failed" },
		{ status: 403, failureCode: "authentication_failed" },
		{ status: 404, failureCode: "model_or_endpoint_not_found" },
		{ status: 429, failureCode: "rate_limited" },
		{ status: 500, failureCode: "http_error" },
	])("HTTP $status 归为 $failureCode，单次请求、不回退备用、不写冷却、不泄露", async ({ status, failureCode }) => {
		await saveTextProvider("probe-preferred", "openai_compatible");
		await saveTextProvider("probe-fallback", "deepseek");
		await saveNotificationIntelligenceSettings({
			assessmentEnabled: false,
			summaryLanguage: "zh-CN",
			fallbackAfterMinutes: 10,
			taskNameSuggestionBinding: null,
			notificationAssessmentBinding: null,
			notificationSpeechBinding: null,
			speechMode: "chime",
			speechProvider: "browser",
			speechVoice: "",
			speechSpeed: 1,
			speechPitch: 1,
			speechVolume: 1,
			speechStyleInstruction: "",
			auxiliaryAi: {
				sharedRoute: {
					preferred: { modelProviderId: "probe-preferred", modelId: null, reasoning: "kanban_default" },
					fallback: { modelProviderId: "probe-fallback", modelId: null, reasoning: "kanban_default" },
				},
				purposeRoutes: {},
				systemPrompts: {},
			},
		});
		const fetchImplementation = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({ error: { message: `invalid key ${UPSTREAM_SECRET_ECHO} ${FAKE_API_KEY}` } }),
					{
						status,
						headers: { "Content-Type": "application/json" },
					},
				),
		);
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-preferred" },
			{ fetchImplementation },
		);
		expect(result).toMatchObject({ ok: false, failureCode, httpStatusCode: status });
		expect(fetchImplementation).toHaveBeenCalledTimes(1);
		expect(existsSync(join(storage.path, "provider-recovery-state.json"))).toBe(false);
		if (failureCode === "authentication_failed") expect(result.message).toContain("…a1b2");
		expect(usageRecords).toEqual([
			expect.objectContaining({
				outcome: "unavailable",
				httpStatusCode: status,
				unavailableReason: "request_failed",
			}),
		]);
		expectNoSecretLeak(result);
		expectNoSecretLeak(usageRecords);
	});

	it("超时归为 timeout，不重试", async () => {
		await saveTextProvider("probe-timeout", "openai_compatible");
		const fetchImplementation = vi.fn<typeof fetch>(
			(_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				}),
		);
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-timeout" },
			{ fetchImplementation, requestTimeoutMs: 30 },
		);
		expect(result).toMatchObject({ ok: false, failureCode: "timeout" });
		expect(fetchImplementation).toHaveBeenCalledTimes(1);
		expectNoSecretLeak(result);
	});

	it("TTS 档案、缺凭据、未知档案都不发请求并给出封闭分类", async () => {
		const fetchImplementation = vi.fn<typeof fetch>();
		await saveKanbanModelProviderProfile({
			profile: {
				modelProviderId: "probe-tts",
				displayName: "语音",
				providerProtocol: "deepinfra",
				credentialSource: "system_credential_store",
			},
			apiKey: FAKE_API_KEY,
		});
		await saveKanbanModelProviderProfile({
			profile: {
				modelProviderId: "probe-no-key",
				displayName: "无 key",
				providerProtocol: "openai_compatible",
				credentialSource: "system_credential_store",
				baseUrl: "https://fixture.invalid/v1",
				defaultModelId: "fixture-model",
			},
		});
		expect(
			await testKanbanModelProviderConnection({ modelProviderId: "probe-tts" }, { fetchImplementation }),
		).toMatchObject({ ok: false, failureCode: "speech_provider_not_testable" });
		expect(
			await testKanbanModelProviderConnection({ modelProviderId: "probe-no-key" }, { fetchImplementation }),
		).toMatchObject({ ok: false, failureCode: "credential_unavailable" });
		expect(
			await testKanbanModelProviderConnection({ modelProviderId: "probe-missing" }, { fetchImplementation }),
		).toMatchObject({ ok: false, failureCode: "provider_not_found" });
		expect(fetchImplementation).not.toHaveBeenCalled();
	});

	it.each([
		{ finishReason: "stop", content: "OK" },
		{ finishReason: "content_filter", content: "" },
	])(
		"上游 model 字段回显 key（finish=$finishReason）时，响应与 usage 都不含 key",
		async ({ finishReason, content }) => {
			await saveTextProvider("probe-echo", "openai_compatible");
			const fetchImplementation = vi.fn<typeof fetch>(async () =>
				Response.json({
					model: FAKE_API_KEY,
					choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", content } }],
				}),
			);
			const result = await testKanbanModelProviderConnection(
				{ modelProviderId: "probe-echo" },
				{ fetchImplementation },
			);
			expect(result.resolvedModelId ?? "fixture-model").toBe("fixture-model");
			expectNoSecretLeak(result);
			expectNoSecretLeak(usageRecords);
		},
	);

	it("业务路径（SDK 与旧直连 HTTP）同样丢弃回显 key 的 resolvedModelId", async () => {
		const observed: unknown[] = [];
		for (const adapterId of ["openai_compatible", undefined] as const) {
			const result = await requestModelProviderJsonObject(
				{ modelUsagePurpose: "task_name_suggestion", systemPrompt: "Return JSON", userPrompt: "input" },
				z.object({ ok: z.boolean() }),
				{
					credential: {
						modelProviderId: "echo-business",
						...(adapterId ? { adapterId } : {}),
						apiKey: FAKE_API_KEY,
						baseUrl: "https://fixture.invalid/v1",
						modelId: "fixture-model",
					},
					fetchImplementation: async () =>
						Response.json({
							model: `prefix ${FAKE_API_KEY}`,
							choices: [{ finish_reason: "stop", message: { role: "assistant", content: '{"ok":true}' } }],
						}),
					observeAttempt: async (observation) => {
						observed.push(observation);
					},
				},
			);
			expect(result).toMatchObject({ status: "completed" });
		}
		expect(observed).toHaveLength(2);
		expectNoSecretLeak(observed);
		expectNoSecretLeak(usageRecords);
	});

	it.each([
		{ content: "", finishReason: "stop" },
		{ content: null, finishReason: "stop" },
	])("普通空响应（content=$content）不算连通", async ({ content, finishReason }) => {
		await saveTextProvider("probe-empty", "openai_compatible");
		const fetchImplementation = vi.fn<typeof fetch>(async () =>
			Response.json({
				choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", content } }],
			}),
		);
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-empty" },
			{ fetchImplementation },
		);
		expect(result).toMatchObject({ ok: false, failureCode: "incomplete_response" });
	});

	it("没有 adapterId 的旧自定义端点与业务一样走直连 HTTP，max_tokens=1 且 length 判通", async () => {
		await saveKanbanModelProviderProfile({
			profile: {
				modelProviderId: "probe-legacy",
				displayName: "旧自定义端点",
				providerProtocol: "openai_compatible",
				credentialSource: "system_credential_store",
				baseUrl: "https://fixture.invalid/v1",
				defaultModelId: "fixture-model",
			},
			apiKey: FAKE_API_KEY,
		});
		const fetchImplementation = vi.fn<typeof fetch>(async () =>
			Response.json({
				id: 12345,
				model: "fixture-model",
				choices: [{ finish_reason: "length", message: { content: "O" } }],
			}),
		);
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-legacy" },
			{ fetchImplementation },
		);
		expect(result).toMatchObject({ ok: true, testedModelId: "fixture-model" });
		expect(String(fetchImplementation.mock.calls[0]?.[0])).toBe("https://fixture.invalid/v1/chat/completions");
		expect(requestBody(fetchImplementation)).toMatchObject({ max_tokens: 1 });
	});

	async function saveLegacyProvider(modelProviderId: string) {
		await saveKanbanModelProviderProfile({
			profile: {
				modelProviderId,
				displayName: "旧自定义端点",
				providerProtocol: "openai_compatible",
				credentialSource: "system_credential_store",
				baseUrl: "https://fixture.invalid/v1",
				defaultModelId: "fixture-model",
			},
			apiKey: FAKE_API_KEY,
		});
	}

	it("R1 旧直连 HTTP 路径拒绝跟随重定向，3xx 归为非预期重定向", async () => {
		await saveLegacyProvider("probe-legacy-redirect");
		const fetchImplementation = vi.fn<typeof fetch>(async (_input, init) => {
			if (init?.redirect === "error")
				throw new TypeError("fetch failed", { cause: new TypeError("unexpected redirect") });
			return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:9/internal" } });
		});
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-legacy-redirect" },
			{ fetchImplementation },
		);
		expect(fetchImplementation.mock.calls[0]?.[1]?.redirect).toBe("error");
		expect(result).toMatchObject({
			ok: false,
			failureCode: "network_error",
			message: "模型服务返回了非预期的重定向。",
		});
		expect(usageRecords).toEqual([expect.objectContaining({ transportErrorCode: "unexpected_redirect" })]);
	});

	it("R1 即使拿到 3xx 回包也归为非预期重定向，文案为中文", async () => {
		await saveLegacyProvider("probe-legacy-302");
		const fetchImplementation = vi.fn<typeof fetch>(async () => new Response(null, { status: 302 }));
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-legacy-302" },
			{ fetchImplementation },
		);
		expect(result).toMatchObject({ ok: false, httpStatusCode: 302 });
		expect(result.message).toMatch(/重定向/u);
		expect(usageRecords).toEqual([expect.objectContaining({ transportErrorCode: "unexpected_redirect" })]);
	});

	it.each(["openai_compatible", undefined] as const)(
		"R5 空正文（adapter=%s）失败文案为中文封闭文案",
		async (adapterId) => {
			if (adapterId) await saveTextProvider("probe-empty-copy", adapterId);
			else await saveLegacyProvider("probe-empty-copy");
			const fetchImplementation = vi.fn<typeof fetch>(async () =>
				Response.json({
					choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "" } }],
				}),
			);
			const result = await testKanbanModelProviderConnection(
				{ modelProviderId: "probe-empty-copy" },
				{ fetchImplementation },
			);
			expect(result).toMatchObject({ ok: false, failureCode: "incomplete_response" });
			expect(result.message).not.toMatch(/[A-Za-z]{4,}/u);
		},
	);

	it("底层建连超时也归为 timeout", async () => {
		await saveTextProvider("probe-connect-timeout", "openai_compatible");
		const fetchImplementation = vi.fn<typeof fetch>(async () => {
			throw Object.assign(new TypeError("fetch failed"), {
				cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
			});
		});
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-connect-timeout" },
			{ fetchImplementation },
		);
		expect(result).toMatchObject({ ok: false, failureCode: "timeout" });
	});

	const baseNotificationSettings = {
		assessmentEnabled: false,
		summaryLanguage: "zh-CN" as const,
		fallbackAfterMinutes: 10,
		taskNameSuggestionBinding: null,
		notificationAssessmentBinding: null,
		notificationSpeechBinding: null,
		speechMode: "chime" as const,
		speechProvider: "browser" as const,
		speechVoice: "",
		speechSpeed: 1,
		speechPitch: 1,
		speechVolume: 1,
		speechStyleInstruction: "",
	};
	async function saveProviderWithoutDefaultModel(modelProviderId: string, baseUrl?: string) {
		await saveKanbanModelProviderProfile({
			profile: {
				modelProviderId,
				displayName: modelProviderId,
				adapterId: "openai_compatible",
				providerProtocol: "openai_compatible",
				credentialSource: "system_credential_store",
				...(baseUrl ? { baseUrl } : {}),
			},
			apiKey: FAKE_API_KEY,
		});
	}

	it.each([
		{ where: "共享备用", route: "shared_fallback" },
		{ where: "用途路由", route: "purpose" },
	] as const)("没有默认模型时用$where绑定的模型测试，testedModelId 为该模型", async ({ route }) => {
		await saveProviderWithoutDefaultModel("probe-routed", "https://fixture.invalid/v1");
		await saveTextProvider("probe-routed-other", "openai_compatible");
		const binding = {
			modelProviderId: "probe-routed",
			modelId: "routed-model",
			reasoning: "kanban_default" as const,
		};
		const other = { modelProviderId: "probe-routed-other", modelId: null, reasoning: "kanban_default" as const };
		await saveNotificationIntelligenceSettings({
			...baseNotificationSettings,
			auxiliaryAi: {
				sharedRoute: { preferred: other, fallback: route === "shared_fallback" ? binding : null },
				purposeRoutes: route === "purpose" ? { task_name_suggestion: { preferred: binding, fallback: null } } : {},
				systemPrompts: {},
			},
		});
		const fetchImplementation = vi.fn<typeof fetch>(async () =>
			Response.json({
				choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "O" } }],
			}),
		);
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-routed" },
			{ fetchImplementation },
		);
		expect(result).toMatchObject({ ok: true, testedModelId: "routed-model" });
		expect(requestBody(fetchImplementation)).toMatchObject({ model: "routed-model" });
	});

	it("没有任何可测模型、或缺 Base URL 时给出分项提示且不发请求", async () => {
		const fetchImplementation = vi.fn<typeof fetch>();
		await saveProviderWithoutDefaultModel("probe-no-model", "https://fixture.invalid/v1");
		expect(
			await testKanbanModelProviderConnection({ modelProviderId: "probe-no-model" }, { fetchImplementation }),
		).toMatchObject({
			ok: false,
			failureCode: "endpoint_or_model_missing",
			message: "没有可测试的模型：请填写「默认文本模型」，或在「语言模型用途」里为该 Provider 选择模型",
		});
		await saveProviderWithoutDefaultModel("probe-no-base-url");
		expect(
			await testKanbanModelProviderConnection(
				{ modelProviderId: "probe-no-base-url", modelId: "some-model" },
				{ fetchImplementation },
			),
		).toMatchObject({
			ok: false,
			failureCode: "endpoint_or_model_missing",
			message: "缺少 Base URL：请在高级连接设置中填写并保存",
		});
		expect(fetchImplementation).not.toHaveBeenCalled();
	});

	const routedBinding = (modelProviderId: string, modelId: string | null) => ({
		modelProviderId,
		modelId,
		reasoning: "kanban_default" as const,
	});
	const chatLengthResponse = () =>
		vi.fn<typeof fetch>(async () =>
			Response.json({
				choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "O" } }],
			}),
		);
	const allPurposes = [
		"task_name_suggestion",
		"conversation_session_naming",
		"task_topic_classification",
		"task_project_assignment_analysis",
		"task_lookup_candidate_recall",
		"task_lookup_candidate_explanation",
		"task_lookup_conversation",
		"task_indexing_support_relation_analysis",
		"mainline_train_failure_assessment",
		"backlog_task_start_readiness_assessment",
		"independent_task_creation_draft_generation",
		"notification_assessment",
	] as const;

	it("F4 全部用途单独配置时不测共享路由里未被使用的模型", async () => {
		await saveProviderWithoutDefaultModel("probe-overridden", "https://fixture.invalid/v1");
		await saveNotificationIntelligenceSettings({
			...baseNotificationSettings,
			auxiliaryAi: {
				sharedRoute: { preferred: routedBinding("probe-overridden", "unused-model"), fallback: null },
				purposeRoutes: Object.fromEntries(
					allPurposes.map((purpose) => [
						purpose,
						{ preferred: routedBinding("probe-overridden", "new-model"), fallback: null },
					]),
				),
				systemPrompts: {},
			},
		});
		const fetchImplementation = chatLengthResponse();
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-overridden" },
			{ fetchImplementation },
		);
		expect(result).toMatchObject({ ok: true, testedModelId: "new-model" });
		expect(requestBody(fetchImplementation)).toMatchObject({ model: "new-model" });
	});

	it("F3 多个用途绑定同一 Provider 的不同模型时按用途枚举顺序选择", async () => {
		await saveProviderWithoutDefaultModel("probe-multi-purpose", "https://fixture.invalid/v1");
		await saveNotificationIntelligenceSettings({
			...baseNotificationSettings,
			auxiliaryAi: {
				sharedRoute: { preferred: null, fallback: null },
				purposeRoutes: {
					notification_assessment: { preferred: routedBinding("probe-multi-purpose", "model-a"), fallback: null },
					task_name_suggestion: { preferred: routedBinding("probe-multi-purpose", "model-b"), fallback: null },
				},
				systemPrompts: {},
			},
		});
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-multi-purpose" },
			{ fetchImplementation: chatLengthResponse() },
		);
		expect(result).toMatchObject({ ok: true, testedModelId: "model-b" });
	});

	it("F9 测的是用途模型时 404 提示核对实际测试的模型", async () => {
		await saveProviderWithoutDefaultModel("probe-routed-404", "https://fixture.invalid/v1");
		await saveNotificationIntelligenceSettings({
			...baseNotificationSettings,
			auxiliaryAi: {
				sharedRoute: { preferred: routedBinding("probe-routed-404", "routed-model"), fallback: null },
				purposeRoutes: {},
				systemPrompts: {},
			},
		});
		const result = await testKanbanModelProviderConnection(
			{ modelProviderId: "probe-routed-404" },
			{ fetchImplementation: vi.fn<typeof fetch>(async () => new Response("{}", { status: 404 })) },
		);
		expect(result).toMatchObject({
			ok: false,
			failureCode: "model_or_endpoint_not_found",
			testedModelId: "routed-model",
		});
		expect(result.message).toBe("模型或端点不可用（HTTP 404）：请核对 Base URL 与实际测试的模型");
	});

	it("F10 默认模型为空串或纯空白时视为未设置", async () => {
		const fetchImplementation = vi.fn<typeof fetch>();
		const blankSaved = await saveKanbanModelProviderProfile({
			profile: {
				modelProviderId: "probe-blank-model",
				displayName: "空白模型",
				adapterId: "openai_compatible",
				providerProtocol: "openai_compatible",
				credentialSource: "system_credential_store",
				baseUrl: "https://fixture.invalid/v1",
				defaultModelId: "   ",
			},
			apiKey: FAKE_API_KEY,
		});
		expect(blankSaved.defaultModelId).toBeUndefined();
		expect(
			await testKanbanModelProviderConnection({ modelProviderId: "probe-blank-model" }, { fetchImplementation }),
		).toMatchObject({ ok: false, failureCode: "endpoint_or_model_missing", testedModelId: null });
		await saveKanbanModelProviderProfile({
			profile: {
				modelProviderId: "probe-empty-model-no-url",
				displayName: "空串模型",
				providerProtocol: "openai_compatible",
				credentialSource: "system_credential_store",
				defaultModelId: "",
			},
			apiKey: FAKE_API_KEY,
		});
		expect(
			await testKanbanModelProviderConnection(
				{ modelProviderId: "probe-empty-model-no-url" },
				{ fetchImplementation },
			),
		).toMatchObject({ ok: false, testedModelId: null });
		expect(fetchImplementation).not.toHaveBeenCalled();
	});

	it("F8 只在用途路由选了模型的档案，状态不再提示缺少模型；仅环境变量配置的档案凭据显示可用", async () => {
		vi.stubEnv("KANBAN_MODEL_PROVIDER_PROBE_ENV_ONLY_API_KEY", "env-test-only-key-7777");
		vi.stubEnv("KANBAN_MODEL_PROVIDER_PROBE_ENV_ONLY_BASE_URL", "https://fixture.invalid/v1");
		vi.stubEnv("KANBAN_MODEL_PROVIDER_PROBE_ENV_ONLY_MODEL_ID", "");
		await saveProviderWithoutDefaultModel("probe-status-routed", "https://fixture.invalid/v1");
		await saveNotificationIntelligenceSettings({
			...baseNotificationSettings,
			auxiliaryAi: {
				sharedRoute: {
					preferred: routedBinding("probe-status-routed", "routed-model"),
					fallback: routedBinding("probe-env-only", "env-routed-model"),
				},
				purposeRoutes: {},
				systemPrompts: {},
			},
		});
		const { providers } = await getNotificationIntelligenceSettings();
		expect(providers.find((provider) => provider.modelProviderId === "probe-status-routed")).toMatchObject({
			credentialConfigured: true,
			credentialStatusMessage: null,
		});
		const environmentOnly = providers.find((provider) => provider.modelProviderId === "probe-env-only");
		expect(environmentOnly).toMatchObject({ credentialConfigured: true, credentialStatusMessage: null });
		expect(JSON.stringify(providers)).not.toContain(FAKE_API_KEY);
		expect(JSON.stringify(providers)).not.toContain("env-test-only-key-7777");
		expect(
			await testKanbanModelProviderConnection(
				{ modelProviderId: "probe-env-only" },
				{ fetchImplementation: chatLengthResponse() },
			),
		).toMatchObject({ ok: true, testedModelId: "env-routed-model" });
	});

	it("请求体只接受档案 ID 与模型，拒绝裸 key 或 URL", async () => {
		await expect(
			testKanbanModelProviderConnection({ modelProviderId: "probe-x", apiKey: FAKE_API_KEY }),
		).rejects.toThrow();
		await expect(
			testKanbanModelProviderConnection({ modelProviderId: "probe-x", baseUrl: "https://attacker.invalid" }),
		).rejects.toThrow();
	});
});
