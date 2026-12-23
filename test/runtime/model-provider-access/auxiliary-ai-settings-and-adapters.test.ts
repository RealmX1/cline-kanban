import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	getNotificationIntelligenceSettings,
	readAuxiliaryAiPurposeConfiguration,
	saveKanbanModelProviderProfile,
	saveNotificationIntelligenceSettings,
	saveTaskAssistanceModelProviderRoutingSettings,
} from "../../../src/model-provider-access/kanban-model-provider-settings";
import { requestModelProviderJsonObject } from "../../../src/model-provider-access/request-model-provider-chat-completion";
import {
	readAuxiliaryAiPurposeAvailability,
	requestTaskAssistanceJsonObject,
} from "../../../src/model-provider-access/task-assistance-model-provider-routing";
import { createTempDir } from "../../utilities/temp-dir";

const testCredential = "fixture-key";
const errorMarker = "fixture-SHOULD_NOT_LEAK";

afterEach(() => vi.unstubAllEnvs());

it("旧路由可读，备用的配置可用于起名，用途覆盖及提示词经 SDK 保留到请求", async () => {
	const storage = createTempDir("auxiliary-ai-settings");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", storage.path);
	vi.stubEnv("KANBAN_MODEL_PROVIDER_MINIMAX_API_KEY", "");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_DEEPSEEK_API_KEY", "");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_FIXTURE_API_KEY", testCredential);
	const requests: Array<{ body: unknown; authorization?: string; path?: string }> = [];
	const server = createServer(async (request, response) => {
		const buffers: Buffer[] = [];
		for await (const chunk of request) buffers.push(Buffer.from(chunk));
		requests.push({
			body: JSON.parse(Buffer.concat(buffers).toString("utf8")),
			authorization: request.headers.authorization,
			path: request.url,
		});
		response.setHeader("Content-Type", "application/json");
		response.end(
			JSON.stringify({
				id: "completion",
				object: "chat.completion",
				created: 1,
				model: "deepseek-v4-flash",
				choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"ok":true}' } }],
				usage: { prompt_tokens: 42, completion_tokens: 12, total_tokens: 54 },
			}),
		);
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("HTTP fixture has no port");
		expect((await readAuxiliaryAiPurposeAvailability("task_name_suggestion")).status).toBe("unconfigured");
		await saveKanbanModelProviderProfile({
			profile: {
				modelProviderId: "fixture",
				displayName: "DeepSeek fixture",
				providerProtocol: "openai_compatible",
				adapterId: "deepseek",
				credentialSource: "environment",
				baseUrl: `http://127.0.0.1:${address.port}`,
				defaultModelId: "deepseek-v4-flash",
			},
		});
		await saveTaskAssistanceModelProviderRoutingSettings({
			preferredModelProviderId: "minimax",
			fallbackModelProviderId: "fixture",
		});
		expect((await readAuxiliaryAiPurposeAvailability("task_name_suggestion")).status).toBe("available");
		expect(requests).toHaveLength(0);

		const { settings, auxiliaryAi, providerPresets } = await getNotificationIntelligenceSettings();
		expect(auxiliaryAi.sharedRoute.fallback?.modelProviderId).toBe("fixture");
		expect(providerPresets.map((preset) => preset.id)).toEqual([
			"deepseek",
			"minimax",
			"openai",
			"anthropic",
			"google",
			"openrouter",
		]);
		await saveNotificationIntelligenceSettings({
			...settings,
			auxiliaryAi: {
				...auxiliaryAi,
				purposeRoutes: {
					task_name_suggestion: {
						preferred: { modelProviderId: "fixture", modelId: "deepseek-v4-flash", reasoning: "high" },
						fallback: null,
					},
				},
				systemPrompts: { task_name_suggestion: "fixture 自定义命名指令" },
			},
		});
		const request = { operationId: "fixture", stage: "naming", systemPrompt: "默认系统指令", userPrompt: "任务描述" };
		const schema = z.object({ ok: z.boolean() });
		expect(
			await requestTaskAssistanceJsonObject({ ...request, modelUsagePurpose: "task_name_suggestion" }, schema),
		).toMatchObject({ status: "completed", parsedJsonObject: { ok: true } });
		expect(requests[0]).toMatchObject({
			path: "/chat/completions",
			authorization: `Bearer ${testCredential}`,
			body: {
				reasoning_effort: "high",
				thinking: { type: "enabled" },
				messages: expect.arrayContaining([
					{ role: "system", content: expect.stringContaining("fixture 自定义命名指令") },
					{ role: "user", content: "任务描述" },
				]),
			},
		});
		expect(
			await requestTaskAssistanceJsonObject(
				{ ...request, modelUsagePurpose: "task_project_assignment_analysis" },
				schema,
			),
		).toMatchObject({ status: "completed" });
		expect(requests[1]).toMatchObject({
			body: {
				thinking: { type: "disabled" },
				messages: expect.arrayContaining([
					{ role: "system", content: expect.stringContaining("默认系统指令") },
					{ role: "user", content: "任务描述" },
				]),
			},
		});
		expect(requests).toHaveLength(2);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		storage.cleanup();
	}
});

it("升级保留旧默认，单个用途或兼容入口可明确选择共享路由", async () => {
	const storage = createTempDir("auxiliary-ai-legacy-notification");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", storage.path);
	vi.stubEnv("KANBAN_DEFAULT_MODEL_PROVIDER_ID", "");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_MINIMAX_API_KEY", "fixture-key");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_MINIMAX_BASE_URL", "https://fixture.invalid");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_MINIMAX_MODEL_ID", "model");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_DEEPSEEK_API_KEY", "another-fixture-key");
	try {
		await writeFile(
			join(storage.path, "kanban-model-provider-settings.json"),
			JSON.stringify({
				taskAssistanceRoutingSettings: { preferredModelProviderId: "minimax", fallbackModelProviderId: "deepseek" },
			}),
		);
		expect((await readAuxiliaryAiPurposeAvailability("notification_assessment")).status).toBe("unconfigured");
		const { settings, auxiliaryAi } = await getNotificationIntelligenceSettings();
		expect(auxiliaryAi.purposeRoutes.notification_assessment).toBeUndefined();
		await saveNotificationIntelligenceSettings({
			...settings,
			assessmentEnabled: true,
			auxiliaryAi: { ...auxiliaryAi, systemPrompts: { task_name_suggestion: "自定义命名" } },
		});
		expect((await readAuxiliaryAiPurposeAvailability("notification_assessment")).status).toBe("unconfigured");
		await saveNotificationIntelligenceSettings({
			...settings,
			auxiliaryAi: { ...auxiliaryAi, purposeRoutes: { notification_assessment: null } },
		});
		expect((await readAuxiliaryAiPurposeAvailability("notification_assessment")).status).toBe("available");
		expect(
			(await getNotificationIntelligenceSettings()).auxiliaryAi.purposeRoutes.notification_assessment,
		).toBeNull();
		expect(
			(await readAuxiliaryAiPurposeConfiguration("independent_task_creation_draft_generation")).route.preferred,
		).toMatchObject({ modelProviderId: "deepseek" });
		await saveTaskAssistanceModelProviderRoutingSettings({
			preferredModelProviderId: "minimax",
			fallbackModelProviderId: null,
		});
		expect((await readAuxiliaryAiPurposeConfiguration("notification_assessment")).route.preferred).toMatchObject({
			modelProviderId: "minimax",
		});
		expect(
			(await readAuxiliaryAiPurposeConfiguration("independent_task_creation_draft_generation")).route.preferred,
		).toMatchObject({ modelProviderId: "minimax" });
	} finally {
		storage.cleanup();
	}
});

it("活动用途的自定义端点无法清空，新的空端点档案无法加入路由", async () => {
	const storage = createTempDir("auxiliary-ai-active-endpoint");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", storage.path);
	const profile = {
		modelProviderId: "custom-endpoint",
		displayName: "Custom",
		providerProtocol: "openai_compatible",
		adapterId: "openai_compatible",
		credentialSource: "environment",
		defaultModelId: "fixture-model",
	} as const;
	try {
		await saveKanbanModelProviderProfile({ profile });
		const { settings, auxiliaryAi } = await getNotificationIntelligenceSettings();
		const input = {
			...settings,
			auxiliaryAi: {
				...auxiliaryAi,
				purposeRoutes: {
					notification_assessment: {
						preferred: { modelProviderId: profile.modelProviderId, modelId: null, reasoning: "kanban_default" },
						fallback: null,
					},
				},
			},
		} as const;
		await expect(saveNotificationIntelligenceSettings(input)).rejects.toThrow("缺少 Base URL");
		await saveKanbanModelProviderProfile({ profile: { ...profile, baseUrl: "https://fixture.invalid/v1" } });
		await saveNotificationIntelligenceSettings(input);
		await expect(saveKanbanModelProviderProfile({ profile })).rejects.toThrow("请先解除用途绑定");
		expect((await getNotificationIntelligenceSettings()).providers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					modelProviderId: profile.modelProviderId,
					baseUrl: "https://fixture.invalid/v1",
				}),
			]),
		);
	} finally {
		storage.cleanup();
	}
});

it("同一 Provider 的不同模型各有冷却状态，显式单路由可立即重试", async () => {
	const storage = createTempDir("auxiliary-ai-purpose-cooldown");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", storage.path);
	const environmentVariables = {
		KANBAN_MODEL_PROVIDER_MINIMAX_API_KEY: "fixture-key",
		KANBAN_MODEL_PROVIDER_MINIMAX_BASE_URL: "https://fixture.invalid/v1",
		KANBAN_MODEL_PROVIDER_DEEPSEEK_API_KEY: "fixture-backup-key",
	};
	const requests: string[] = [];
	const fetchImplementation: typeof fetch = async (_input, init) => {
		const { model } = JSON.parse(String(init?.body));
		requests.push(model);
		return model === "failing-model"
			? new Response("", { status: 503 })
			: Response.json({ model, choices: [{ message: { content: '{"ok":true}' } }] });
	};
	const request = {
		operationId: "cooldown",
		stage: "test",
		systemPrompt: "JSON",
		userPrompt: "test",
		modelUsagePurpose: "task_name_suggestion" as const,
	};
	const preferred = (modelId: string) => ({
		modelProviderId: "minimax",
		modelId,
		reasoning: "kanban_default" as const,
	});
	const fallback = { modelProviderId: "deepseek", modelId: null, reasoning: "kanban_default" as const };
	const call = (model: string, withFallback: boolean, backupCredential = true) =>
		requestTaskAssistanceJsonObject(request, z.object({ ok: z.boolean() }), {
			environmentVariables: backupCredential
				? environmentVariables
				: { ...environmentVariables, KANBAN_MODEL_PROVIDER_DEEPSEEK_API_KEY: "" },
			fetchImplementation,
			now: () => 1_000,
			purposeConfiguration: {
				route: { preferred: preferred(model), fallback: withFallback ? fallback : null },
				systemPrompt: undefined,
			},
		});
	try {
		await call("failing-model", true);
		await call("healthy-model", true);
		expect(await call("failing-model", true)).toMatchObject({
			status: "completed",
			attempts: [{ failureReason: "preferred_provider_cooling_down" }, { outcome: "completed" }],
		});
		expect(requests.filter((model) => model === "failing-model")).toHaveLength(1);
		await call("failing-model", false);
		await call("failing-model", false);
		expect(requests.filter((model) => model === "failing-model")).toHaveLength(3);
		expect(await call("failing-model", true, false)).toMatchObject({
			status: "unavailable",
			attempts: [{ outcome: "unavailable" }, { failureReason: "model_provider_not_configured" }],
		});
		expect(requests.filter((model) => model === "failing-model")).toHaveLength(4);
	} finally {
		storage.cleanup();
	}
});

it("MiniMax 适配器维持低推理默认、剥离前导思考并按回包记录缓存", async () => {
	const observeAttempt = vi.fn();
	const fetchImplementation = vi.fn<typeof fetch>().mockResolvedValueOnce(
		Response.json({
			id: "minimax-fixture",
			model: "MiniMax-M3.1-Flash",
			choices: [
				{
					index: 0,
					finish_reason: "stop",
					message: { role: "assistant", content: '<think>thought</think>{"ok":true}' },
				},
			],
			usage: {
				prompt_tokens: 40,
				completion_tokens: 6,
				total_tokens: 46,
				prompt_cache_hit_tokens: 8,
				cache_creation_input_tokens: 2,
				prompt_tokens_details: { cached_tokens: null },
			},
		}),
	);
	const result = await requestModelProviderJsonObject(
		{
			modelUsagePurpose: "task_name_suggestion",
			systemPrompt: "Return JSON",
			userPrompt: "input",
		},
		z.object({ ok: z.boolean() }),
		{
			credential: {
				modelProviderId: "minimax",
				adapterId: "minimax",
				apiKey: testCredential,
				baseUrl: "https://fixture.invalid/v1",
				modelId: "MiniMax-M3.1-Flash",
			},
			fetchImplementation,
			observeAttempt,
		},
	);
	expect(result).toEqual({ status: "completed", parsedJsonObject: { ok: true } });
	expect(JSON.parse(String(fetchImplementation.mock.calls[0]?.[1]?.body))).toMatchObject({
		reasoning_effort: "low",
		reasoning_split: true,
	});
	expect(observeAttempt).toHaveBeenCalledWith(
		expect.objectContaining({
			cacheReadTokenCount: 8,
			cacheWriteTokenCount: 2,
		}),
	);
});

it.each([
	{
		content: '{"ok":true}',
		finishReason: undefined,
		expected: { status: "completed", parsedJsonObject: { ok: true } },
	},
	{
		content: "",
		finishReason: "stop",
		expected: { status: "unavailable", unavailableDetail: "Model provider returned an empty answer." },
	},
	{
		content: '{"ok":',
		finishReason: "length",
		expected: { status: "unavailable", unavailableDetail: "模型回复达到输出长度限制，正文被截断。" },
	},
	{
		content: "not json",
		finishReason: "stop",
		expected: { status: "unavailable", unavailableDetail: "模型服务未返回可解析的 JSON 正文。" },
	},
])("兼容网关回复按结束原因和正文处理 %#", async ({ content, finishReason, expected }) => {
	const result = await requestModelProviderJsonObject(
		{ modelUsagePurpose: "task_name_suggestion", systemPrompt: "Return JSON", userPrompt: "input" },
		z.object({ ok: z.boolean() }),
		{
			credential: {
				modelProviderId: "compat-fixture",
				adapterId: "openai_compatible",
				apiKey: testCredential,
				baseUrl: "https://fixture.invalid/v1",
				modelId: "fixture-model",
			},
			fetchImplementation: async () =>
				Response.json({ choices: [{ finish_reason: finishReason, message: { role: "assistant", content } }] }),
		},
	);
	expect(result).toMatchObject(expected);
});

it("OpenAI Responses 适配器走 SSE 流式保活，准确解析 JSON、缓存用量、未完成/流内失败与建流后断连且不重试", async () => {
	const requests: Array<{ path?: string; body: Record<string, unknown> }> = [];
	let mode:
		| "ok"
		| "ok_multiline_sse"
		| "incomplete"
		| "incomplete_null_details"
		| "failed_before_delta"
		| "failed_after_delta"
		| "bad_json"
		| "http_503"
		| "mid_stream_reset" = "ok";
	let releaseMidStreamReset: (() => void) | undefined;
	let midStreamResetGate = new Promise<void>((resolve) => {
		releaseMidStreamReset = resolve;
	});
	const ssePayload = (events: Array<Record<string, unknown>>) =>
		events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	const server = createServer(async (request, response) => {
		const buffers: Buffer[] = [];
		for await (const chunk of request) buffers.push(Buffer.from(chunk));
		requests.push({
			path: request.url,
			body: JSON.parse(Buffer.concat(buffers).toString("utf8")) as Record<string, unknown>,
		});
		if (mode === "http_503") {
			response.writeHead(503, { "Content-Type": "application/json" });
			response.end('{"error":"overloaded"}');
			return;
		}
		if (mode === "mid_stream_reset") {
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.flushHeaders();
			response.write(
				ssePayload([
					{ type: "response.created", response: { id: "resp_reset", model: "gpt-6.2-sol-2026", created_at: 1 } },
				]),
			);
			await midStreamResetGate;
			response.socket?.destroy();
			return;
		}
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		if (mode === "ok") {
			response.end(
				ssePayload([
					{ type: "response.created", response: { id: "resp_ok", model: "gpt-6.2-sol-2026", created_at: 1 } },
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
					},
					{
						type: "response.output_text.delta",
						item_id: "msg_1",
						output_index: 0,
						content_index: 0,
						delta: '{"ok":',
					},
					{
						type: "response.output_text.delta",
						item_id: "msg_1",
						output_index: 0,
						content_index: 0,
						delta: "true}",
					},
					{
						type: "response.completed",
						response: {
							id: "resp_ok",
							model: "gpt-6.2-sol-2026",
							status: "completed",
							usage: {
								input_tokens: 120,
								output_tokens: 15,
								total_tokens: 135,
								input_tokens_details: { cached_tokens: 96 },
							},
						},
					},
				]),
			);
			return;
		}
		if (mode === "ok_multiline_sse") {
			const completedJsonLines = JSON.stringify(
				{
					type: "response.completed",
					response: {
						id: "resp_multi",
						model: "gpt-6.2-sol-2026",
						status: "completed",
						usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35 },
					},
				},
				null,
				2,
			)
				.split("\n")
				.map((line) => `data: ${line}`)
				.join("\n");
			response.end(
				`${ssePayload([
					{ type: "response.created", response: { id: "resp_multi", model: "gpt-6.2-sol-2026", created_at: 1 } },
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "message", id: "msg_multi", role: "assistant", status: "in_progress", content: [] },
					},
					{
						type: "response.output_text.delta",
						item_id: "msg_multi",
						output_index: 0,
						content_index: 0,
						delta: '{"ok":true}',
					},
				])}event: response.completed\n${completedJsonLines}\n\n`,
			);
			return;
		}
		if (mode === "incomplete") {
			response.end(
				ssePayload([
					{ type: "response.created", response: { id: "resp_inc", model: "gpt-6.2-sol-2026", created_at: 1 } },
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "message", id: "msg_inc", role: "assistant", status: "in_progress", content: [] },
					},
					{
						type: "response.output_text.delta",
						item_id: "msg_inc",
						output_index: 0,
						content_index: 0,
						delta: '{"ok":',
					},
					{
						type: "response.incomplete",
						response: {
							id: "resp_inc",
							model: "gpt-6.2-sol-2026",
							status: "incomplete",
							incomplete_details: { reason: "max_output_tokens" },
							usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
						},
					},
				]),
			);
			return;
		}
		if (mode === "incomplete_null_details") {
			response.end(
				ssePayload([
					{
						type: "response.created",
						response: { id: "resp_inc_null", model: "gpt-6.2-sol-2026", created_at: 1 },
					},
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "message", id: "msg_inc_null", role: "assistant", status: "in_progress", content: [] },
					},
					{
						type: "response.output_text.delta",
						item_id: "msg_inc_null",
						output_index: 0,
						content_index: 0,
						delta: '{"ok":true}',
					},
					{
						type: "response.incomplete",
						response: {
							id: "resp_inc_null",
							model: "gpt-6.2-sol-2026",
							status: "incomplete",
							incomplete_details: null,
							usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
						},
					},
				]),
			);
			return;
		}
		if (mode === "failed_before_delta") {
			response.end(
				ssePayload([
					{
						type: "response.created",
						response: { id: "resp_fail_pre", model: "gpt-6.2-sol-2026", created_at: 1 },
					},
					{
						type: "response.failed",
						sequence_number: 2,
						response: {
							id: "resp_fail_pre",
							model: "gpt-6.2-sol-2026",
							status: "failed",
							error: { code: "rate_limit_exceeded", message: errorMarker },
							usage: { input_tokens: 20, output_tokens: 0, total_tokens: 20 },
						},
					},
				]),
			);
			return;
		}
		if (mode === "failed_after_delta") {
			response.end(
				ssePayload([
					{
						type: "response.created",
						response: { id: "resp_fail_post", model: "gpt-6.2-sol-2026", created_at: 1 },
					},
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "message", id: "msg_fail_post", role: "assistant", status: "in_progress", content: [] },
					},
					{
						type: "response.output_text.delta",
						item_id: "msg_fail_post",
						output_index: 0,
						content_index: 0,
						delta: '{"ok":',
					},
					{
						type: "response.failed",
						sequence_number: 4,
						response: {
							id: "resp_fail_post",
							model: "gpt-6.2-sol-2026",
							status: "failed",
							error: { code: "server_error", message: errorMarker },
							usage: { input_tokens: 25, output_tokens: 4, total_tokens: 29 },
						},
					},
				]),
			);
			return;
		}
		response.end(
			ssePayload([
				{ type: "response.created", response: { id: "resp_bad", model: "gpt-6.2-sol-2026", created_at: 1 } },
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "message", id: "msg_bad", role: "assistant", status: "in_progress", content: [] },
				},
				{
					type: "response.output_text.delta",
					item_id: "msg_bad",
					output_index: 0,
					content_index: 0,
					delta: "not valid json",
				},
				{
					type: "response.completed",
					response: {
						id: "resp_bad",
						model: "gpt-6.2-sol-2026",
						status: "completed",
						usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
					},
				},
			]),
		);
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("OpenAI HTTP fixture has no port");
		const credential = {
			modelProviderId: "openai",
			adapterId: "openai" as const,
			apiKey: testCredential,
			baseUrl: `http://127.0.0.1:${address.port}/v1`,
			modelId: "gpt-6.2-sol",
		};
		const baseRequest = {
			modelUsagePurpose: "backlog_task_start_readiness_assessment" as const,
			systemPrompt: "Return JSON",
			userPrompt: "assess",
		};
		const schema = z.object({ ok: z.boolean() });
		const observeAttempt = vi.fn();

		const okResult = await requestModelProviderJsonObject(baseRequest, schema, { credential, observeAttempt });
		expect(okResult).toEqual({ status: "completed", parsedJsonObject: { ok: true } });
		expect(requests[0]).toMatchObject({ path: "/v1/responses", body: { stream: true, store: false } });
		expect(observeAttempt).toHaveBeenLastCalledWith(
			expect.objectContaining({
				httpStatusCode: 200,
				resolvedModelId: "gpt-6.2-sol-2026",
				promptTokenCount: 120,
				completionTokenCount: 15,
				cacheReadTokenCount: 96,
			}),
		);

		mode = "ok_multiline_sse";
		expect(await requestModelProviderJsonObject(baseRequest, schema, { credential, observeAttempt })).toEqual({
			status: "completed",
			parsedJsonObject: { ok: true },
		});

		mode = "incomplete";
		expect(await requestModelProviderJsonObject(baseRequest, schema, { credential })).toEqual({
			status: "unavailable",
			unavailableReason: "request_failed",
			unavailableDetail: "模型回复达到输出长度限制，正文被截断。",
		});

		mode = "incomplete_null_details";
		expect(await requestModelProviderJsonObject(baseRequest, schema, { credential })).toEqual({
			status: "unavailable",
			unavailableReason: "request_failed",
			unavailableDetail: "模型回复未完整结束，结果不可用。",
		});

		mode = "failed_before_delta";
		const failedBefore = await requestModelProviderJsonObject(baseRequest, schema, { credential, observeAttempt });
		expect(failedBefore).toEqual({
			status: "unavailable",
			unavailableReason: "request_failed",
			unavailableDetail: "模型服务报告生成失败。",
		});
		expect(JSON.stringify(failedBefore)).not.toContain(errorMarker);
		expect(observeAttempt).toHaveBeenLastCalledWith(
			expect.objectContaining({
				httpStatusCode: 200,
				resolvedModelId: "gpt-6.2-sol-2026",
				promptTokenCount: 20,
			}),
		);

		mode = "failed_after_delta";
		const failedAfter = await requestModelProviderJsonObject(baseRequest, schema, { credential, observeAttempt });
		expect(failedAfter).toEqual({
			status: "unavailable",
			unavailableReason: "request_failed",
			unavailableDetail: "模型服务报告生成失败。",
		});
		expect(JSON.stringify(failedAfter)).not.toContain(errorMarker);
		expect(observeAttempt).toHaveBeenLastCalledWith(
			expect.objectContaining({
				httpStatusCode: 200,
				resolvedModelId: "gpt-6.2-sol-2026",
				promptTokenCount: 25,
				completionTokenCount: 4,
			}),
		);

		mode = "bad_json";
		expect(await requestModelProviderJsonObject(baseRequest, schema, { credential })).toEqual({
			status: "unavailable",
			unavailableReason: "request_failed",
			unavailableDetail: "模型服务未返回可解析的 JSON 正文。",
		});

		mode = "http_503";
		expect(await requestModelProviderJsonObject(baseRequest, schema, { credential, observeAttempt })).toEqual({
			status: "unavailable",
			unavailableReason: "request_failed",
			unavailableDetail: "Model provider returned HTTP 503.",
		});
		expect(observeAttempt).toHaveBeenLastCalledWith(expect.objectContaining({ httpStatusCode: 503 }));

		mode = "mid_stream_reset";
		midStreamResetGate = new Promise<void>((resolve) => {
			releaseMidStreamReset = resolve;
		});
		const resetResult = await requestModelProviderJsonObject(baseRequest, schema, {
			credential,
			observeAttempt,
			fetchImplementation: async (input, init) => {
				const response = await globalThis.fetch(input, init);
				expect(response.status).toBe(200);
				releaseMidStreamReset?.();
				return response;
			},
		});
		expect(resetResult).toEqual({
			status: "unavailable",
			unavailableReason: "request_failed",
			unavailableDetail: "与模型服务的网络连接中途断开。",
		});
		expect(observeAttempt).toHaveBeenLastCalledWith(
			expect.objectContaining({ httpStatusCode: 200, transportErrorCode: "socket_closed" }),
		);
		// 严格验证 9 个场景共计 9 次请求，maxRetries: 0 未发生隐式重试。
		expect(requests).toHaveLength(9);
	} finally {
		releaseMidStreamReset?.();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
