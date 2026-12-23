import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notificationIntelligenceSettingsSchema } from "../../src/core/notification-intelligence-settings-contract";
import {
	getNotificationIntelligenceSettings,
	reconcilePersistedAuxiliaryAiSharedRoute,
	resolveKanbanChatCredential,
	resolveKanbanProviderAccess,
	saveKanbanModelProviderProfile,
	saveNotificationIntelligenceSettings,
	saveTaskAssistanceModelProviderRoutingSettings,
} from "../../src/model-provider-access/kanban-model-provider-settings";

const testCredentials = {
	first: "fixture-key",
	second: "second-key",
	saved: "private-saved-key",
	locked: "fixture-only-locked-7777",
	switched: "fixture-only-switch-5555",
	incomplete: "fixture-only-incomplete-3333",
	short: "abc1234",
};
const vault = vi.hoisted(() => new Map<string, string>());
const keyring = vi.hoisted(() => ({ locked: false }));
vi.mock("@napi-rs/keyring", () => ({
	AsyncEntry: class {
		constructor(
			_service: string,
			private reference: string,
		) {}
		async getPassword() {
			if (keyring.locked) throw new Error("keyring locked");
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
describe("统一 BYOK 凭据来源", () => {
	it("补齐默认模型自动选用，可用首选、锁定的钥匙串和手动清空均受保护", async () => {
		const profile = {
			modelProviderId: "first",
			displayName: "first",
			providerProtocol: "openai_compatible" as const,
			credentialSource: "system_credential_store" as const,
			baseUrl: "https://fixture.invalid",
			defaultModelId: "model",
		};
		const route = async () => (await getNotificationIntelligenceSettings()).auxiliaryAi.sharedRoute;
		await saveKanbanModelProviderProfile({
			profile: { ...profile, defaultModelId: undefined },
			apiKey: testCredentials.first,
		});
		expect(await route()).toEqual({ preferred: null, fallback: null });
		expect((await saveKanbanModelProviderProfile({ profile })).sharedRoute?.preferred?.modelProviderId).toBe("first");
		await saveKanbanModelProviderProfile({
			profile: { ...profile, modelProviderId: "second" },
			apiKey: testCredentials.second,
		});
		expect((await route()).preferred?.modelProviderId).toBe("first");
		keyring.locked = true;
		try {
			await reconcilePersistedAuxiliaryAiSharedRoute();
			expect((await route()).preferred?.modelProviderId).toBe("first");
		} finally {
			keyring.locked = false;
		}
		await saveTaskAssistanceModelProviderRoutingSettings({
			preferredModelProviderId: "absent",
			fallbackModelProviderId: null,
		});
		await reconcilePersistedAuxiliaryAiSharedRoute();
		expect(await route()).toEqual({ preferred: null, fallback: null });
		await saveKanbanModelProviderProfile({ profile });
		expect((await route()).preferred?.modelProviderId).toBe("first");
		await saveTaskAssistanceModelProviderRoutingSettings({
			preferredModelProviderId: null,
			fallbackModelProviderId: null,
		});
		await saveKanbanModelProviderProfile({ profile });
		await reconcilePersistedAuxiliaryAiSharedRoute();
		expect(await route()).toEqual({ preferred: null, fallback: null });
	});

	it("历史起名绑定不再受用途保存校验约束，保存后仍保留原字段", async () => {
		const legacyProfile = {
			modelProviderId: "legacy-task-name-provider",
			displayName: "历史起名服务",
			providerProtocol: "alibaba" as const,
			credentialSource: "environment" as const,
			alibabaRegion: "beijing" as const,
		};
		await saveKanbanModelProviderProfile({ profile: legacyProfile });
		const legacyBinding = { modelProviderId: legacyProfile.modelProviderId, modelId: "legacy-name-model" };
		await saveNotificationIntelligenceSettings(
			notificationIntelligenceSettingsSchema.parse({
				taskNameSuggestionBinding: legacyBinding,
				fallbackAfterMinutes: 25,
			}),
		);
		expect((await getNotificationIntelligenceSettings()).settings).toMatchObject({
			taskNameSuggestionBinding: legacyBinding,
			fallbackAfterMinutes: 25,
		});
	});
	it("保存密钥只返回状态；起名使用绑定模型；删除后不悄悄使用环境密钥", async () => {
		const profile = {
			modelProviderId: "test-provider",
			displayName: "测试",
			providerProtocol: "openai_compatible" as const,
			credentialSource: "system_credential_store" as const,
			baseUrl: "https://example.invalid",
			defaultModelId: "text-model",
			alibabaRegion: "beijing" as const,
		};
		await saveKanbanModelProviderProfile({ profile, apiKey: testCredentials.saved });
		const settings = notificationIntelligenceSettingsSchema.parse({
			taskNameSuggestionBinding: { modelProviderId: profile.modelProviderId, modelId: "selected-model" },
		});
		await saveNotificationIntelligenceSettings(settings);
		expect(await resolveKanbanChatCredential("task_name_suggestion")).toMatchObject({
			apiKey: testCredentials.saved,
			modelId: "selected-model",
		});
		const view = await getNotificationIntelligenceSettings();
		expect(JSON.stringify(view)).not.toContain(testCredentials.saved);
		expect(
			view.providers.find((candidate) => candidate.modelProviderId === profile.modelProviderId)
				?.credentialConfigured,
		).toBe(true);
		await saveKanbanModelProviderProfile({ profile, deleteSavedCredential: true });
		expect(
			await resolveKanbanProviderAccess(profile.modelProviderId, {
				KANBAN_MODEL_PROVIDER_TEST_PROVIDER_API_KEY: "environment-key",
			}),
		).toBeNull();
		await saveKanbanModelProviderProfile({ profile: { ...profile, credentialSource: "environment" } });
		expect(
			(
				await resolveKanbanProviderAccess(profile.modelProviderId, {
					KANBAN_MODEL_PROVIDER_TEST_PROVIDER_API_KEY: "environment-key",
				})
			)?.apiKey,
		).toBe("environment-key");
	});
	it("已落盘的坏文本绑定不再锁死无关字段的保存，新引入的坏绑定仍被拒并写明用途", async () => {
		const textProfile = {
			modelProviderId: "text-provider-later-mislabeled-as-tts",
			displayName: "文本服务",
			providerProtocol: "openai_compatible" as const,
			credentialSource: "environment" as const,
			baseUrl: "https://example.invalid",
			defaultModelId: "text-model",
			alibabaRegion: "beijing" as const,
		};
		await saveKanbanModelProviderProfile({ profile: textProfile });
		const textBinding = { modelProviderId: textProfile.modelProviderId, modelId: "text-model" };
		await saveNotificationIntelligenceSettings(
			notificationIntelligenceSettingsSchema.parse({
				independentTaskCreationDraftGenerationBinding: textBinding,
				notificationAssessmentBinding: textBinding,
			}),
		);
		// 复现现场：被文本用途引用的档案之后被改成 TTS 服务类型。
		await saveKanbanModelProviderProfile({ profile: { ...textProfile, providerProtocol: "alibaba" } });
		await saveNotificationIntelligenceSettings(
			notificationIntelligenceSettingsSchema.parse({
				independentTaskCreationDraftGenerationBinding: textBinding,
				notificationAssessmentBinding: textBinding,
				speechMode: "summary",
				speechProvider: "browser",
			}),
		);
		expect((await getNotificationIntelligenceSettings()).settings.speechMode).toBe("summary");
		const ttsProfile = { ...textProfile, modelProviderId: "tts-only-provider", providerProtocol: "alibaba" as const };
		await saveKanbanModelProviderProfile({ profile: ttsProfile });
		for (const bindingKey of [
			"notificationAssessmentBinding",
			"independentTaskCreationDraftGenerationBinding",
		] as const) {
			const purpose = bindingKey === "notificationAssessmentBinding" ? "通知判断与摘要" : "分出独立任务草稿";
			await expect(
				saveNotificationIntelligenceSettings(
					notificationIntelligenceSettingsSchema.parse({
						independentTaskCreationDraftGenerationBinding: textBinding,
						notificationAssessmentBinding: textBinding,
						[bindingKey]: { modelProviderId: ttsProfile.modelProviderId, modelId: "text-model" },
					}),
				),
			).rejects.toThrow(`「${purpose}」绑定的 provider tts-only-provider 服务类型为阿里百炼 TTS`);
		}
	});
	it("已落盘的语音配置因档案变动失效时，不阻止保存无关字段；改动语音字段仍做完整校验", async () => {
		const speechProfile = {
			modelProviderId: "speech-provider-later-changed",
			displayName: "语音服务",
			providerProtocol: "deepinfra" as const,
			credentialSource: "environment" as const,
			alibabaRegion: "beijing" as const,
		};
		await saveKanbanModelProviderProfile({ profile: speechProfile });
		const speechSettings = {
			speechMode: "summary",
			speechProvider: "deepinfra",
			notificationSpeechBinding: { modelProviderId: speechProfile.modelProviderId, modelId: "hexgrad/Kokoro-82M" },
			speechVoice: "zf_xiaobei",
		};
		await saveNotificationIntelligenceSettings(notificationIntelligenceSettingsSchema.parse(speechSettings));
		await saveKanbanModelProviderProfile({ profile: { ...speechProfile, providerProtocol: "alibaba" } });
		await saveNotificationIntelligenceSettings(
			notificationIntelligenceSettingsSchema.parse({ ...speechSettings, fallbackAfterMinutes: 20 }),
		);
		expect((await getNotificationIntelligenceSettings()).settings.fallbackAfterMinutes).toBe(20);
		await expect(
			saveNotificationIntelligenceSettings(
				notificationIntelligenceSettingsSchema.parse({ ...speechSettings, speechVoice: "zf_xiaoni" }),
			),
		).rejects.toThrow(/TTS provider/u);
	});
	describe("脱敏尾号与凭据更新时间", () => {
		afterEach(() => vi.unstubAllEnvs());
		const keychainProfile = {
			modelProviderId: "tail-keychain-provider",
			displayName: "尾号测试",
			providerProtocol: "openai_compatible" as const,
			credentialSource: "system_credential_store" as const,
			baseUrl: "https://example.invalid",
			defaultModelId: "text-model",
			alibabaRegion: "beijing" as const,
		};
		const findProvider = async (modelProviderId: string) =>
			(await getNotificationIntelligenceSettings()).providers.find(
				(provider) => provider.modelProviderId === modelProviderId,
			);

		it("保存回包与设置页只给尾号；updatedAt 写 key 时记录、改元数据保留、删 key 清空", async () => {
			const fakeKey = "fixture-only-tail-a1b2";
			const saved = await saveKanbanModelProviderProfile({ profile: keychainProfile, apiKey: fakeKey });
			expect(saved).toMatchObject({
				modelProviderId: keychainProfile.modelProviderId,
				credentialConfigured: true,
				credentialTail: "…a1b2",
				credentialEnvironmentVariableName: null,
			});
			expect(saved.credentialUpdatedAt).toEqual(expect.any(String));
			expect(Number.isNaN(Date.parse(saved.credentialUpdatedAt ?? ""))).toBe(false);
			expect(JSON.stringify(saved)).not.toContain(fakeKey);
			expect(saved).not.toHaveProperty("credentialReference");
			const settingsFile = await readFile(
				join(process.env.KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT ?? "", "kanban-model-provider-settings.json"),
				"utf8",
			);
			expect(settingsFile).not.toContain(fakeKey);
			const view = await getNotificationIntelligenceSettings();
			expect(JSON.stringify(view)).not.toContain(fakeKey);
			expect(await findProvider(keychainProfile.modelProviderId)).toMatchObject({
				credentialTail: "…a1b2",
				credentialUpdatedAt: saved.credentialUpdatedAt,
			});

			const renamed = await saveKanbanModelProviderProfile({
				profile: { ...keychainProfile, displayName: "只改名称" },
			});
			expect(renamed).toMatchObject({
				displayName: "只改名称",
				credentialTail: "…a1b2",
				credentialUpdatedAt: saved.credentialUpdatedAt,
			});

			const deleted = await saveKanbanModelProviderProfile({
				profile: keychainProfile,
				deleteSavedCredential: true,
			});
			expect(deleted).toMatchObject({
				credentialConfigured: false,
				credentialTail: null,
				credentialUpdatedAt: null,
			});
		});

		it("钥匙串锁定时仍标记已存 key，但不给尾号", async () => {
			const lockedProfile = { ...keychainProfile, modelProviderId: "tail-locked-provider" };
			const saved = await saveKanbanModelProviderProfile({
				profile: lockedProfile,
				apiKey: testCredentials.locked,
			});
			expect(saved).toMatchObject({ credentialStored: true, credentialTail: "…7777" });
			expect(saved).not.toHaveProperty("credentialReference");
			keyring.locked = true;
			try {
				const locked = await findProvider(lockedProfile.modelProviderId);
				expect(locked).toMatchObject({ credentialConfigured: false, credentialStored: true, credentialTail: null });
				expect(locked).not.toHaveProperty("credentialReference");
			} finally {
				keyring.locked = false;
			}
			const withoutKey = await saveKanbanModelProviderProfile({
				profile: { ...keychainProfile, modelProviderId: "tail-never-stored-provider" },
			});
			expect(withoutKey.credentialStored).toBe(false);
		});
		it("切到环境变量来源后钥匙串引用仍在，credentialStored 保持 true", async () => {
			const switchingProfile = { ...keychainProfile, modelProviderId: "tail-switching-provider" };
			await saveKanbanModelProviderProfile({ profile: switchingProfile, apiKey: testCredentials.switched });
			const switched = await saveKanbanModelProviderProfile({
				profile: { ...switchingProfile, credentialSource: "environment" },
			});
			expect(switched.credentialStored).toBe(true);
			expect(switched).not.toHaveProperty("credentialReference");
		});
		it.each(["environment", "system_credential_store"] as const)(
			"已落盘 %s 文本档案缺默认模型时，状态写明缺少端点或模型",
			async (credentialSource) => {
				const modelProviderId = `tail-incomplete-${credentialSource === "environment" ? "env" : "keychain"}`;
				vi.stubEnv(
					`KANBAN_MODEL_PROVIDER_${modelProviderId.toUpperCase().replaceAll("-", "_")}_API_KEY`,
					"env-test-only-key-3333",
				);
				const status = await saveKanbanModelProviderProfile({
					profile: { ...keychainProfile, modelProviderId, credentialSource, defaultModelId: undefined },
					...(credentialSource === "system_credential_store" ? { apiKey: testCredentials.incomplete } : {}),
				});
				expect(status).toMatchObject({
					credentialTail: "…3333",
					credentialStatusMessage: "已加载 …3333，但缺少 Base URL 或默认模型",
				});
			},
		);
		it("短 key 不露任何字符", async () => {
			const saved = await saveKanbanModelProviderProfile({
				profile: { ...keychainProfile, modelProviderId: "tail-short-key-provider" },
				apiKey: testCredentials.short,
			});
			expect(saved.credentialTail).toBe("••••");
			expect(JSON.stringify(saved)).not.toContain(testCredentials.short);
		});

		it("环境变量来源带出变量名与尾号；未设置变量时写明变量名", async () => {
			const envProfile = {
				...keychainProfile,
				modelProviderId: "tail-env-provider",
				credentialSource: "environment" as const,
			};
			await saveKanbanModelProviderProfile({ profile: envProfile });
			vi.stubEnv("KANBAN_MODEL_PROVIDER_TAIL_ENV_PROVIDER_API_KEY", "");
			expect(await findProvider(envProfile.modelProviderId)).toMatchObject({
				credentialConfigured: false,
				credentialTail: null,
				credentialEnvironmentVariableName: "KANBAN_MODEL_PROVIDER_TAIL_ENV_PROVIDER_API_KEY",
				credentialStatusMessage: "未设置环境变量 KANBAN_MODEL_PROVIDER_TAIL_ENV_PROVIDER_API_KEY",
			});
			vi.stubEnv("KANBAN_MODEL_PROVIDER_TAIL_ENV_PROVIDER_API_KEY", "env-test-only-key-9876");
			const loaded = await findProvider(envProfile.modelProviderId);
			expect(loaded).toMatchObject({
				credentialConfigured: true,
				credentialTail: "…9876",
				credentialUpdatedAt: null,
				credentialEnvironmentVariableName: "KANBAN_MODEL_PROVIDER_TAIL_ENV_PROVIDER_API_KEY",
			});
			expect(JSON.stringify(loaded)).not.toContain("env-test-only-key-9876");
		});
	});
	it("拒绝将密钥发送到含凭据或查询参数的配置端点", async () => {
		await expect(
			saveKanbanModelProviderProfile({
				profile: {
					modelProviderId: "bad-url",
					displayName: "bad",
					providerProtocol: "openai_compatible",
					credentialSource: "environment",
					baseUrl: "https://example.invalid/?api_key=secret",
				},
			}),
		).rejects.toThrow(/地址/u);
	});
});
