import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { notificationIntelligenceSettingsSchema } from "../../../src/core/notification-intelligence-settings-contract";
import {
	getNotificationIntelligenceSettings,
	readTaskAssistanceModelProviderRoutingSettings,
	reconcilePersistedAuxiliaryAiSharedRoute,
	saveKanbanModelProviderProfile,
	saveNotificationIntelligenceSettings,
	saveTaskAssistanceModelProviderRoutingSettings,
} from "../../../src/model-provider-access/kanban-model-provider-settings";
import {
	readAuxiliaryAiPurposeAvailability,
	requestTaskAssistanceJsonObject,
} from "../../../src/model-provider-access/task-assistance-model-provider-routing";
import { createTempDir } from "../../utilities/temp-dir";

beforeEach(() => {
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("KANBAN_MODEL_PROVIDER_") || key === "KANBAN_DEFAULT_MODEL_PROVIDER_ID")
			vi.stubEnv(key, undefined);
	}
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});
it("新设备和旧版无效主备都使用空路由，继承共享配置的请求不会发包", async () => {
	const directory = createTempDir("empty-shared-route-");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", directory.path);
	vi.stubEnv("KANBAN_MODEL_PROVIDER_MINIMAX_API_KEY", "");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_DEEPSEEK_API_KEY", "");
	const path = join(directory.path, "kanban-model-provider-settings.json");
	const empty = { preferred: null, fallback: null };
	try {
		await reconcilePersistedAuxiliaryAiSharedRoute();
		expect((await getNotificationIntelligenceSettings()).auxiliaryAi.sharedRoute).toEqual(empty);
		await writeFile(
			path,
			JSON.stringify({
				taskAssistanceRoutingSettings: { preferredModelProviderId: "minimax", fallbackModelProviderId: "deepseek" },
			}),
		);
		await reconcilePersistedAuxiliaryAiSharedRoute();
		const migrated = await readFile(path, "utf8");
		await reconcilePersistedAuxiliaryAiSharedRoute();
		expect(await readFile(path, "utf8")).toBe(migrated);
		expect((await getNotificationIntelligenceSettings()).auxiliaryAi.sharedRoute).toEqual(empty);
		expect(await readTaskAssistanceModelProviderRoutingSettings()).toEqual({
			preferredModelProviderId: null,
			fallbackModelProviderId: null,
		});
		const fetchImplementation = vi.fn();
		for (const modelUsagePurpose of [
			"task_project_assignment_analysis",
			"task_lookup_candidate_recall",
			"task_name_suggestion",
			"backlog_task_start_readiness_assessment",
		] as const) {
			expect(await readAuxiliaryAiPurposeAvailability(modelUsagePurpose)).toEqual({ status: "unconfigured" });
			expect(
				await requestTaskAssistanceJsonObject(
					{ modelUsagePurpose, operationId: "empty", stage: "test", systemPrompt: "test", userPrompt: "test" },
					z.object({}),
					{ fetchImplementation },
				),
			).toMatchObject({ status: "unavailable", unavailableReason: "model_provider_not_configured", attempts: [] });
		}
		expect(fetchImplementation).not.toHaveBeenCalled();
	} finally {
		directory.cleanup();
	}
});

it("存量有效备用升为唯一首选，保留绑定模型和用途覆盖，再清理单独失效的备用", async () => {
	const directory = createTempDir("upgrade-shared-route-");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", directory.path);
	vi.stubEnv("KANBAN_MODEL_PROVIDER_FIXTURE_API_KEY", "fixture");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_FIXTURE_BASE_URL", "https://fixture.invalid");
	const path = join(directory.path, "kanban-model-provider-settings.json");
	const valid = { modelProviderId: "fixture", modelId: "fixture-model", reasoning: "high" };
	const missing = { ...valid, modelProviderId: "missing" };
	const purposeRoutes = { task_name_suggestion: { preferred: missing, fallback: null } };
	try {
		for (const sharedRoute of [
			{ preferred: missing, fallback: valid },
			{ preferred: valid, fallback: missing },
		]) {
			await writeFile(path, JSON.stringify({ auxiliaryAi: { sharedRoute, purposeRoutes, systemPrompts: {} } }));
			await reconcilePersistedAuxiliaryAiSharedRoute();
			expect((await getNotificationIntelligenceSettings()).auxiliaryAi).toMatchObject({
				sharedRoute: { preferred: valid, fallback: null },
				purposeRoutes,
			});
			expect(await readTaskAssistanceModelProviderRoutingSettings()).toEqual({
				preferredModelProviderId: "fixture",
				fallbackModelProviderId: null,
			});
			expect((await readAuxiliaryAiPurposeAvailability("backlog_task_start_readiness_assessment")).status).toBe(
				"available",
			);
		}
	} finally {
		directory.cleanup();
	}
});

it.each([
	{ explicit: "", second: false, expected: "fixture" },
	{ explicit: "missing", second: false, expected: null },
	{ explicit: "deepseek", second: true, expected: "deepseek" },
	{ explicit: "", second: true, expected: null },
])("环境变量补选遵守显式默认和唯一候选规则 %o", async ({ explicit, second, expected }) => {
	vi.stubEnv("KANBAN_DEFAULT_MODEL_PROVIDER_ID", explicit);
	if (second) vi.stubEnv("KANBAN_MODEL_PROVIDER_DEEPSEEK_API_KEY", "fixture");
	const directory = createTempDir("upgrade-env-");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", directory.path);
	vi.stubEnv("KANBAN_MODEL_PROVIDER_FIXTURE_API_KEY", "fixture");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_FIXTURE_BASE_URL", "https://fixture.invalid");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_FIXTURE_MODEL_ID", "text");
	try {
		await reconcilePersistedAuxiliaryAiSharedRoute();
		expect(await readTaskAssistanceModelProviderRoutingSettings()).toEqual({
			preferredModelProviderId: expected,
			fallbackModelProviderId: null,
		});
	} finally {
		directory.cleanup();
	}
});

it("保存语音或未完成的档案不清理正在配置中的主备", async () => {
	const directory = createTempDir("preserve-partial-route-");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", directory.path);
	const route = { preferredModelProviderId: "incomplete", fallbackModelProviderId: "another" };
	try {
		await saveTaskAssistanceModelProviderRoutingSettings(route);
		for (const providerProtocol of ["alibaba", "openai_compatible"] as const) {
			await saveKanbanModelProviderProfile({
				profile: {
					modelProviderId: "partial",
					displayName: "partial",
					providerProtocol,
					credentialSource: "environment",
				},
			});
			expect(await readTaskAssistanceModelProviderRoutingSettings()).toEqual(route);
		}
	} finally {
		directory.cleanup();
	}
});

it("新请求读取持久配置，补选可用档案，手选优先后档案变化解除冷却", async () => {
	const directory = createTempDir("task-assistance-provider-persistence-");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", directory.path);
	vi.stubEnv("KANBAN_MODEL_PROVIDER_MINIMAX_API_KEY", "fixture-minimax");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_DEEPSEEK_API_KEY", "fixture-deepseek");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_MINIMAX_BASE_URL", "");
	vi.stubEnv("KANBAN_MODEL_PROVIDER_MINIMAX_MODEL_ID", "");
	const response = () =>
		new Response(JSON.stringify({ model: "actual-model", choices: [{ message: { content: '{"accepted":true}' } }] }));
	const fetchImplementation = vi.fn().mockImplementation(async () => response());
	const request = {
		modelUsagePurpose: "task_project_assignment_analysis" as const,
		operationId: "persisted-route",
		stage: "project_assignment",
		systemPrompt: "输出 JSON",
		userPrompt: "判断归属",
	};
	const profile = {
		modelProviderId: "deepseek",
		displayName: "DeepSeek",
		providerProtocol: "openai_compatible" as const,
		credentialSource: "environment" as const,
		baseUrl: "https://deepseek.invalid",
		defaultModelId: "configured-deepseek",
		alibabaRegion: "beijing" as const,
	};
	try {
		expect(await readTaskAssistanceModelProviderRoutingSettings()).toEqual({
			preferredModelProviderId: null,
			fallbackModelProviderId: null,
		});
		await saveTaskAssistanceModelProviderRoutingSettings({
			preferredModelProviderId: "minimax",
			fallbackModelProviderId: "deepseek",
		});
		await saveKanbanModelProviderProfile({ profile });
		const settingsPath = join(directory.path, "kanban-model-provider-settings.json");
		const previousSettingsText = await readFile(settingsPath, "utf8");
		await writeFile(settingsPath, "invalid persisted JSON");
		expect(
			await requestTaskAssistanceJsonObject(request, z.object({ accepted: z.boolean() }), { fetchImplementation }),
		).toMatchObject({ status: "unavailable", unavailableReason: "model_provider_not_configured" });
		expect(fetchImplementation).not.toHaveBeenCalled();
		await writeFile(settingsPath, previousSettingsText);
		await requestTaskAssistanceJsonObject(request, z.object({ accepted: z.boolean() }), { fetchImplementation });
		expect(fetchImplementation.mock.calls[0]?.[0]).toContain("deepseek.invalid");
		const minimaxProfile = {
			...profile,
			modelProviderId: "minimax",
			displayName: "MiniMax",
			baseUrl: "https://minimax.invalid/v1",
			defaultModelId: "MiniMax-M2.5",
		};
		await saveKanbanModelProviderProfile({ profile: minimaxProfile });
		expect((await readTaskAssistanceModelProviderRoutingSettings()).preferredModelProviderId).toBe("deepseek");
		await saveTaskAssistanceModelProviderRoutingSettings({
			preferredModelProviderId: "minimax",
			fallbackModelProviderId: "deepseek",
		});
		fetchImplementation.mockImplementationOnce(async () => new Response("", { status: 503 }));
		await requestTaskAssistanceJsonObject(request, z.object({ accepted: z.boolean() }), { fetchImplementation });
		expect(fetchImplementation.mock.calls[1]?.[0]).toContain("minimax.invalid");
		expect(fetchImplementation.mock.calls[2]?.[0]).toContain("deepseek.invalid");
		await saveKanbanModelProviderProfile({ profile: { ...minimaxProfile, defaultModelId: "MiniMax-M3" } });
		await requestTaskAssistanceJsonObject(request, z.object({ accepted: z.boolean() }), { fetchImplementation });
		expect(JSON.parse(fetchImplementation.mock.calls[3]?.[1].body).model).toBe("MiniMax-M3");
		await saveTaskAssistanceModelProviderRoutingSettings({
			preferredModelProviderId: "deepseek",
			fallbackModelProviderId: null,
		});
		await saveNotificationIntelligenceSettings(notificationIntelligenceSettingsSchema.parse({}));
		expect(await readTaskAssistanceModelProviderRoutingSettings()).toEqual({
			preferredModelProviderId: "deepseek",
			fallbackModelProviderId: null,
		});
		await requestTaskAssistanceJsonObject(request, z.object({ accepted: z.boolean() }), { fetchImplementation });
		expect(fetchImplementation.mock.calls[4]?.[0]).toContain("deepseek.invalid");
	} finally {
		directory.cleanup();
	}
});
