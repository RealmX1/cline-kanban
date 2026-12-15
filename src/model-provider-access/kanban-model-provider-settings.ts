// Kanban 自身功能的 provider 配置；不接管 agent harness / SDK 的认证。
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AsyncEntry } from "@napi-rs/keyring";
import { z } from "zod";
import {
	type AuxiliaryAiBinding,
	type AuxiliaryAiPurpose,
	type AuxiliaryAiRoute,
	type AuxiliaryAiSettings,
	auxiliaryAiBindingSchema,
	auxiliaryAiPurposeSchema,
	auxiliaryAiSettingsSchema,
} from "../core/auxiliary-ai-settings-contract";
import {
	describeAuxiliaryAiProviderProblem,
	describeNotificationIntelligencePurposeBindingProblem,
	findNotificationIntelligencePurposeBindingProblems,
	listAuxiliaryAiBoundProviderIds,
	listNewlyIntroducedNotificationIntelligencePurposeBindingProblems,
} from "../core/notification-intelligence-purpose-binding-problems";
import {
	type KanbanModelProviderProfile,
	type KanbanModelProviderProfileStatus,
	kanbanModelProviderProfileSchema,
	type NotificationIntelligenceSettings,
	notificationIntelligenceSettingsSchema,
	saveKanbanModelProviderProfileRequestSchema,
} from "../core/notification-intelligence-settings-contract";
import {
	type TaskAssistanceModelProviderRoutingSettings,
	taskAssistanceModelProviderRoutingSettingsSchema,
} from "../core/task-assistance-model-provider-routing-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { validateNotificationSpeechConfiguration } from "../notifications/notification-speech-provider-catalog";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import {
	auxiliaryAiProviderPresets,
	findAuxiliaryAiCatalogModel,
	resolveAuxiliaryAiProfileAdapter,
} from "./auxiliary-ai-provider-catalog";
import { auxiliaryAiSystemPromptDefaults } from "./auxiliary-ai-system-prompts";
import {
	DEFAULT_MODEL_PROVIDER_ID_ENVIRONMENT_VARIABLE_NAME,
	getModelProviderApiKeyEnvironmentVariableName,
	KNOWN_MODEL_PROVIDER_DEFAULTS,
	type ModelProviderCredential,
	readConfiguredModelProviderIds,
	resolveDefaultModelProviderId,
	resolveModelProviderCredential,
	toModelProviderEnvironmentVariableSegment,
} from "./model-provider-credentials-from-environment";
import type { ModelUsagePurpose } from "./model-provider-usage-record";

// 档案落盘形状：只多存钥匙串引用与凭据写入时间，明文永不进 JSON。
const persistedProfileSchema = kanbanModelProviderProfileSchema.extend({
	credentialReference: z.string().optional(),
	credentialUpdatedAt: z.string().optional(),
});
type PersistedKanbanModelProviderProfile = z.infer<typeof persistedProfileSchema>;
const persistedSchema = z.object({
	auxiliaryAi: auxiliaryAiSettingsSchema.optional(),
	sharedAiRouteChosen: z.boolean().optional(),
	taskAssistanceRoutingSettings: taskAssistanceModelProviderRoutingSettingsSchema.default(() =>
		taskAssistanceModelProviderRoutingSettingsSchema.parse({}),
	),
	settings: notificationIntelligenceSettingsSchema.default(() => notificationIntelligenceSettingsSchema.parse({})),
	profiles: z.array(persistedProfileSchema).default([]),
});
function settingsPath() {
	return join(
		process.env.KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT ?? getRuntimeHomePath(),
		"kanban-model-provider-settings.json",
	);
}
async function readPersistedSettings() {
	try {
		return persistedSchema.parse(JSON.parse(await readFile(settingsPath(), "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return persistedSchema.parse({
				sharedAiRouteChosen:
					!process.env[DEFAULT_MODEL_PROVIDER_ID_ENVIRONMENT_VARIABLE_NAME]?.trim() &&
					readConfiguredModelProviderIds().length === 0,
			});
		throw error;
	}
}
function credentialEntry(reference: string) {
	const installation = createHash("sha256").update(getRuntimeHomePath()).digest("hex").slice(0, 24);
	return new AsyncEntry(`cline-kanban-model-provider-${installation}`, reference, {
		linux: { store: "secret-service" },
	});
}
// 仅由环境变量配置、尚未落盘的文本 provider：设置页列表与保存校验看到的是同一组档案。
function listEnvironmentConfiguredProviderProfilesMissingFromPersisted(
	persistedProfiles: readonly KanbanModelProviderProfile[],
): KanbanModelProviderProfile[] {
	return readConfiguredModelProviderIds()
		.filter((modelProviderId) => !persistedProfiles.some((profile) => profile.modelProviderId === modelProviderId))
		.map((modelProviderId) => {
			const segment = toModelProviderEnvironmentVariableSegment(modelProviderId);
			return {
				modelProviderId,
				displayName: modelProviderId,
				providerProtocol: "openai_compatible",
				credentialSource: "environment",
				alibabaRegion: "beijing",
				baseUrl:
					process.env[`KANBAN_MODEL_PROVIDER_${segment}_BASE_URL`] ??
					KNOWN_MODEL_PROVIDER_DEFAULTS[modelProviderId]?.baseUrl,
				defaultModelId:
					process.env[`KANBAN_MODEL_PROVIDER_${segment}_MODEL_ID`] ??
					KNOWN_MODEL_PROVIDER_DEFAULTS[modelProviderId]?.modelId,
			};
		});
}
// 这些字段改动时才对语音配置做完整校验；档案变动导致的既有失效不阻止其它字段保存（播放时失败会回退提示音并留档）。
const NOTIFICATION_SPEECH_CONFIGURATION_FIELDS_VALIDATED_ON_CHANGE = [
	"speechMode",
	"speechProvider",
	"notificationSpeechBinding",
	"speechVoice",
	"speechSpeed",
	"speechPitch",
	"speechStyleInstruction",
	"summaryLanguage",
] as const satisfies readonly (keyof NotificationIntelligenceSettings)[];
export async function readNotificationIntelligenceSettings(): Promise<NotificationIntelligenceSettings> {
	return (await readPersistedSettings()).settings;
}
export async function readTaskAssistanceModelProviderRoutingSettings(): Promise<TaskAssistanceModelProviderRoutingSettings> {
	return (await readPersistedSettings()).taskAssistanceRoutingSettings;
}
export async function saveTaskAssistanceModelProviderRoutingSettings(
	input: TaskAssistanceModelProviderRoutingSettings,
) {
	const taskAssistanceRoutingSettings = taskAssistanceModelProviderRoutingSettingsSchema.parse(input);
	await lockedFileSystem.withLock({ path: settingsPath() }, async () => {
		const persisted = await readPersistedSettings();
		const auxiliaryAi = persisted.auxiliaryAi;
		const sharedRoute = auxiliaryAi
			? routeFromLegacy(taskAssistanceRoutingSettings, auxiliaryAi.sharedRoute)
			: undefined;
		await lockedFileSystem.writeJsonFileAtomic(
			settingsPath(),
			{
				...persisted,
				taskAssistanceRoutingSettings,
				auxiliaryAi: auxiliaryAi && { ...auxiliaryAi, sharedRoute },
				sharedAiRouteChosen: true,
			},
			{ lock: null },
		);
	});
	return taskAssistanceRoutingSettings;
}
export async function saveNotificationIntelligenceSettings(
	input: NotificationIntelligenceSettings & { auxiliaryAi?: AuxiliaryAiSettings },
): Promise<void> {
	const settings = notificationIntelligenceSettingsSchema.parse(input);
	await lockedFileSystem.withLock({ path: settingsPath() }, async () => {
		const persisted = await readPersistedSettings();
		const selectableProfiles = [
			...persisted.profiles,
			...listEnvironmentConfiguredProviderProfilesMissingFromPersisted(persisted.profiles),
		];
		// 只拒绝本次新引入的绑定问题；已落盘的坏绑定若也拦，会让声音模式等无关字段永远存不上。
		const newlyIntroducedProblems = listNewlyIntroducedNotificationIntelligencePurposeBindingProblems(
			findNotificationIntelligencePurposeBindingProblems(
				input.auxiliaryAi ? withoutLegacyTextBindings(persisted.settings) : persisted.settings,
				selectableProfiles,
			),
			findNotificationIntelligencePurposeBindingProblems(
				input.auxiliaryAi ? withoutLegacyTextBindings(settings) : settings,
				selectableProfiles,
			),
		);
		if (newlyIntroducedProblems.length > 0)
			throw new Error(newlyIntroducedProblems.map(describeNotificationIntelligencePurposeBindingProblem).join("；"));
		const speechConfigurationChanged = NOTIFICATION_SPEECH_CONFIGURATION_FIELDS_VALIDATED_ON_CHANGE.some(
			(field) => JSON.stringify(settings[field]) !== JSON.stringify(persisted.settings[field]),
		);
		if (settings.speechMode === "summary" && settings.speechProvider !== "browser" && speechConfigurationChanged)
			validateNotificationSpeechConfiguration(
				settings,
				persisted.profiles.find(
					(profile) => profile.modelProviderId === settings.notificationSpeechBinding?.modelProviderId,
				),
			);
		const previousAi = effectiveAuxiliaryAiSettings(persisted);
		const auxiliaryAi = input.auxiliaryAi ?? updateAuxiliaryAiForLegacyBindings(persisted, settings);
		const sharedAiRouteChosen =
			persisted.sharedAiRouteChosen ||
			(input.auxiliaryAi &&
				JSON.stringify(input.auxiliaryAi.sharedRoute) !== JSON.stringify(previousAi.sharedRoute));
		if (input.auxiliaryAi)
			validateAuxiliaryAiRouteChanges(
				effectiveAuxiliaryAiSettings(persisted),
				input.auxiliaryAi,
				selectableProfiles,
			);
		const taskAssistanceRoutingSettings = auxiliaryAi
			? {
					preferredModelProviderId: auxiliaryAi.sharedRoute.preferred?.modelProviderId ?? null,
					fallbackModelProviderId: auxiliaryAi.sharedRoute.fallback?.modelProviderId ?? null,
				}
			: persisted.taskAssistanceRoutingSettings;
		await lockedFileSystem.writeJsonFileAtomic(
			settingsPath(),
			{ ...persisted, settings, auxiliaryAi, sharedAiRouteChosen, taskAssistanceRoutingSettings },
			{ lock: null },
		);
	});
}
export async function saveKanbanModelProviderProfile(
	input: z.input<typeof saveKanbanModelProviderProfileRequestSchema>,
): Promise<KanbanModelProviderProfileStatus> {
	const parsed = saveKanbanModelProviderProfileRequestSchema.parse(input);
	if (parsed.profile.adapterId && parsed.profile.providerProtocol !== "openai_compatible")
		throw new Error("语言模型适配器需绑定文本 Provider 档案");
	const preset = auxiliaryAiProviderPresets.find((entry) => entry.id === parsed.profile.adapterId);
	if (preset && !parsed.profile.baseUrl) parsed.profile.baseUrl = preset.baseUrl;
	if (parsed.profile.baseUrl) {
		const url = new URL(parsed.profile.baseUrl);
		if (
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			(url.protocol !== "https:" &&
				!(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
		)
			throw new Error("Provider 地址必须为 HTTPS 或本机 HTTP，且不能包含凭据、查询或片段");
	}
	const storedProfile = await lockedFileSystem.withLock({ path: settingsPath() }, async () => {
		const persisted = await readPersistedSettings();
		const previous = persisted.profiles.find((profile) => profile.modelProviderId === parsed.profile.modelProviderId);
		const previousProfile =
			previous ||
			listEnvironmentConfiguredProviderProfilesMissingFromPersisted(persisted.profiles).find(
				(profile) => profile.modelProviderId === parsed.profile.modelProviderId,
			);
		if (
			previousProfile?.providerProtocol === "openai_compatible" &&
			previousProfile.baseUrl &&
			parsed.profile.providerProtocol === "openai_compatible" &&
			!parsed.profile.baseUrl &&
			listAuxiliaryAiBoundProviderIds(
				effectiveAuxiliaryAiSettings(persisted),
				legacyImplicitPurposeRoutes(persisted),
			).has(parsed.profile.modelProviderId)
		)
			throw new Error(`语言模型 Provider ${parsed.profile.modelProviderId} 缺少 Base URL，请先解除用途绑定`);
		let reference = previous?.credentialReference;
		if (parsed.deleteSavedCredential && reference) {
			reference = undefined;
		}
		const newReference = parsed.apiKey ? randomUUID() : undefined;
		if (newReference && parsed.apiKey) {
			await credentialEntry(newReference).setPassword(parsed.apiKey);
			reference = newReference;
		}
		// 写入新 key 记录时间；删除 key 清空；只改元数据时沿用旧时间。
		const credentialUpdatedAt = newReference
			? new Date().toISOString()
			: reference
				? previous?.credentialUpdatedAt
				: undefined;
		const nextProfile: PersistedKanbanModelProviderProfile = {
			...parsed.profile,
			credentialReference: reference,
			credentialUpdatedAt,
		};
		try {
			await lockedFileSystem.writeJsonFileAtomic(
				settingsPath(),
				{
					...persisted,
					profiles: [
						...persisted.profiles.filter((profile) => profile.modelProviderId !== parsed.profile.modelProviderId),
						nextProfile,
					],
				},
				{ lock: null },
			);
		} catch (error) {
			if (newReference) await credentialEntry(newReference).deletePassword();
			throw error;
		}
		if ((newReference || parsed.deleteSavedCredential) && previous?.credentialReference)
			await credentialEntry(previous.credentialReference).deletePassword();
		return nextProfile;
	});
	return describeKanbanModelProviderProfileStatus(storedProfile);
}
/** 设置页可见的档案（已落盘或仅由环境变量配置），不含凭据引用；找不到返回 undefined。 */
export async function readSelectableKanbanModelProviderProfile(
	modelProviderId: string,
): Promise<KanbanModelProviderProfile | undefined> {
	const persisted = await readPersistedSettings();
	const profile =
		persisted.profiles.find((candidate) => candidate.modelProviderId === modelProviderId) ??
		listEnvironmentConfiguredProviderProfilesMissingFromPersisted(persisted.profiles).find(
			(candidate) => candidate.modelProviderId === modelProviderId,
		);
	return profile ? kanbanModelProviderProfileSchema.parse(profile) : undefined;
}
/** 凭据脱敏尾号：只露最后 4 位；长度不足 8 时一位都不露。 */
export function maskModelProviderCredentialTail(apiKey: string): string {
	const trimmed = apiKey.trim();
	return trimmed.length < 8 ? "••••" : `…${trimmed.slice(-4)}`;
}
// 设置页与单档案保存回包共用：就地读出凭据算尾号后立即丢弃明文，只返回脱敏状态。
async function describeKanbanModelProviderProfileStatus(
	profile: KanbanModelProviderProfile | PersistedKanbanModelProviderProfile,
): Promise<KanbanModelProviderProfileStatus> {
	const publicProfile = {
		...kanbanModelProviderProfileSchema.parse(profile),
		adapterId:
			profile.providerProtocol === "openai_compatible" ? resolveAuxiliaryAiProfileAdapter(profile) : undefined,
	};
	const credentialEnvironmentVariableName =
		profile.credentialSource === "environment"
			? getModelProviderApiKeyEnvironmentVariableName(profile.modelProviderId)
			: null;
	// 只看钥匙串引用是否还在，与当前来源和能否读出都无关：切到环境变量来源时旧 key 仍留在钥匙串里。
	const credentialStored = "credentialReference" in profile && Boolean(profile.credentialReference);
	// 只影响状态描述，不改 resolveKanbanProviderAccess 的运行时语义。
	const missingTextEndpointOrModel =
		profile.providerProtocol === "openai_compatible" && (!profile.baseUrl || !profile.defaultModelId);
	const persistedCredentialUpdatedAt =
		profile.credentialSource === "system_credential_store" && "credentialUpdatedAt" in profile
			? (profile.credentialUpdatedAt ?? null)
			: null;
	try {
		const access = await resolveKanbanProviderAccess(profile.modelProviderId);
		const credentialTail = access ? maskModelProviderCredentialTail(access.apiKey) : null;
		return {
			...publicProfile,
			credentialConfigured: Boolean(access),
			credentialStatusMessage: access
				? missingTextEndpointOrModel
					? `已加载 ${credentialTail}，但缺少 Base URL 或默认模型`
					: null
				: credentialEnvironmentVariableName
					? process.env[credentialEnvironmentVariableName]?.trim()
						? `已设置环境变量 ${credentialEnvironmentVariableName}，但缺少 Base URL 或默认模型`
						: `未设置环境变量 ${credentialEnvironmentVariableName}`
					: "当前来源未配置可用凭据",
			credentialTail,
			credentialStored,
			credentialUpdatedAt: access ? persistedCredentialUpdatedAt : null,
			credentialEnvironmentVariableName,
		};
	} catch {
		return {
			...publicProfile,
			credentialConfigured: false,
			credentialStatusMessage: "系统凭据库不可用或已锁定；可切换到环境变量",
			credentialTail: null,
			credentialStored,
			credentialUpdatedAt: persistedCredentialUpdatedAt,
			credentialEnvironmentVariableName,
		};
	}
}
export async function resolveKanbanProviderAccess(
	modelProviderId: string,
	environment = process.env,
	explicitModelId?: string,
): Promise<{ profile: KanbanModelProviderProfile; apiKey: string } | null> {
	const persisted = await readPersistedSettings();
	const profile = persisted.profiles.find((candidate) => candidate.modelProviderId === modelProviderId);
	if (!profile) {
		const legacy = resolveModelProviderCredential(modelProviderId, environment, explicitModelId);
		return legacy
			? {
					profile: {
						modelProviderId,
						displayName: modelProviderId,
						providerProtocol: "openai_compatible",
						credentialSource: "environment",
						baseUrl: legacy.baseUrl,
						defaultModelId: legacy.modelId,
						alibabaRegion: "beijing",
					},
					apiKey: legacy.apiKey,
				}
			: null;
	}
	const apiKey =
		profile.credentialSource === "environment"
			? environment[getModelProviderApiKeyEnvironmentVariableName(modelProviderId)]?.trim()
			: profile.credentialReference
				? await credentialEntry(profile.credentialReference).getPassword()
				: undefined;
	return apiKey ? { profile, apiKey } : null;
}
export async function resolveKanbanChatCredential(
	purpose: ModelUsagePurpose,
	explicitProviderId?: string,
): Promise<ModelProviderCredential | null> {
	const settings = await readNotificationIntelligenceSettings();
	const binding =
		purpose === "task_name_suggestion"
			? settings.taskNameSuggestionBinding
			: purpose === "independent_task_creation_draft_generation"
				? settings.independentTaskCreationDraftGenerationBinding
				: settings.notificationAssessmentBinding;
	const providerId =
		explicitProviderId ??
		binding?.modelProviderId ??
		(purpose === "independent_task_creation_draft_generation" ? "deepseek" : resolveDefaultModelProviderId());
	if (!providerId) return null;
	const access = await resolveKanbanProviderAccess(providerId);
	if (!access || access.profile.providerProtocol !== "openai_compatible") return null;
	const modelId = binding?.modelProviderId === providerId ? binding.modelId : access.profile.defaultModelId;
	if (!modelId || !access.profile.baseUrl) return null;
	return {
		modelProviderId: providerId,
		apiKey: access.apiKey,
		baseUrl: access.profile.baseUrl.replace(/\/+$/u, ""),
		modelId,
	};
}
export async function getNotificationIntelligenceSettings() {
	const persisted = await readPersistedSettings();
	const profiles: Array<KanbanModelProviderProfile | PersistedKanbanModelProviderProfile> = [
		...persisted.profiles,
		...listEnvironmentConfiguredProviderProfilesMissingFromPersisted(persisted.profiles),
	];
	const providers = await Promise.all(profiles.map(describeKanbanModelProviderProfileStatus));
	return {
		settings: persisted.settings,
		providers,
		auxiliaryAi: effectiveAuxiliaryAiSettings(persisted),
		legacyDefaultAiRoutes: legacyImplicitPurposeRoutes(persisted),
		providerPresets: auxiliaryAiProviderPresets,
		defaultSystemPrompts: auxiliaryAiSystemPromptDefaults,
	};
}

function providerBinding(modelProviderId: string, modelId: string | null = null): AuxiliaryAiBinding {
	return { modelProviderId, modelId, reasoning: "kanban_default" };
}

function routeFromLegacy(
	legacy: TaskAssistanceModelProviderRoutingSettings,
	previous?: AuxiliaryAiRoute,
): AuxiliaryAiRoute {
	function choose(id: string) {
		return (
			[previous?.preferred, previous?.fallback].find((binding) => binding?.modelProviderId === id) ??
			providerBinding(id)
		);
	}
	return {
		preferred: legacy.preferredModelProviderId ? choose(legacy.preferredModelProviderId) : null,
		fallback:
			legacy.fallbackModelProviderId && legacy.fallbackModelProviderId !== legacy.preferredModelProviderId
				? choose(legacy.fallbackModelProviderId)
				: null,
	};
}

function effectiveAuxiliaryAiSettings(persisted: z.infer<typeof persistedSchema>): AuxiliaryAiSettings {
	if (persisted.auxiliaryAi) return persisted.auxiliaryAi;
	const sharedRoute = routeFromLegacy(persisted.taskAssistanceRoutingSettings);
	const purposeRoutes: AuxiliaryAiSettings["purposeRoutes"] = {};
	for (const key of Object.keys(legacyPurposeBindings) as (keyof typeof legacyPurposeBindings)[]) {
		const binding = persisted.settings[key];
		const parsed = auxiliaryAiBindingSchema.safeParse(binding);
		if (parsed.success) purposeRoutes[legacyPurposeBindings[key]] = { preferred: parsed.data, fallback: null };
	}
	return { sharedRoute, purposeRoutes, systemPrompts: {} };
}

function withoutLegacyTextBindings(settings: NotificationIntelligenceSettings): NotificationIntelligenceSettings {
	return { ...settings, notificationAssessmentBinding: null, independentTaskCreationDraftGenerationBinding: null };
}

function legacyImplicitPurposeRoutes(
	persisted: z.infer<typeof persistedSchema>,
): Partial<Record<AuxiliaryAiPurpose, AuxiliaryAiRoute>> {
	if (persisted.sharedAiRouteChosen) return {};
	const notificationProvider = auxiliaryAiBindingSchema.safeParse({
		modelProviderId: resolveDefaultModelProviderId(),
		modelId: null,
	});
	return {
		notification_assessment: {
			preferred: notificationProvider.success ? notificationProvider.data : null,
			fallback: null,
		},
		...(persisted.profiles.some((profile) => profile.modelProviderId === "deepseek") ||
		readConfiguredModelProviderIds().includes("deepseek")
			? { independent_task_creation_draft_generation: { preferred: providerBinding("deepseek"), fallback: null } }
			: {}),
	};
}

export async function readAuxiliaryAiPurposeConfiguration(purpose: AuxiliaryAiPurpose) {
	const persisted = await readPersistedSettings();
	const settings = effectiveAuxiliaryAiSettings(persisted);
	const purposeRoute = settings.purposeRoutes[purpose];
	return {
		route:
			(purposeRoute === undefined ? legacyImplicitPurposeRoutes(persisted)[purpose] : purposeRoute) ??
			settings.sharedRoute,
		systemPrompt: settings.systemPrompts[purpose],
	};
}

/**
 * 生效用途路由里绑定到该 Provider 的模型：先看共享首选、共享备用，再看各用途（未单独设置的用途沿用旧版隐式路由）。
 * 与业务调用（readAuxiliaryAiPurposeConfiguration）用同一套生效规则；只返回显式选择的模型，不猜预设。
 */
export async function readRoutedModelIdForProvider(modelProviderId: string): Promise<string | null> {
	const persisted = await readPersistedSettings();
	const settings = effectiveAuxiliaryAiSettings(persisted);
	const legacyRoutes = legacyImplicitPurposeRoutes(persisted);
	const purposeRoutes = auxiliaryAiPurposeSchema.options.map((purpose) => {
		const route = settings.purposeRoutes[purpose];
		return route === undefined ? legacyRoutes[purpose] : route;
	});
	for (const route of [settings.sharedRoute, ...purposeRoutes]) {
		for (const binding of [route?.preferred, route?.fallback]) {
			if (binding?.modelProviderId === modelProviderId && binding.modelId) return binding.modelId;
		}
	}
	return null;
}

export async function resolveAuxiliaryAiBinding(
	binding: AuxiliaryAiBinding,
): Promise<{ credential: ModelProviderCredential; supportsImages: boolean } | null> {
	const access = await resolveKanbanProviderAccess(binding.modelProviderId, process.env, binding.modelId ?? undefined);
	if (!access || access.profile.providerProtocol !== "openai_compatible") return null;
	const { profile, apiKey } = access;
	const modelId = binding.modelId ?? profile.defaultModelId;
	if (!profile.baseUrl || !modelId) return null;
	const adapterId = resolveAuxiliaryAiProfileAdapter(profile);
	const model = findAuxiliaryAiCatalogModel(adapterId, modelId);
	return {
		credential: {
			modelProviderId: binding.modelProviderId,
			apiKey,
			adapterId,
			reasoning: binding.reasoning,
			baseUrl: profile.baseUrl.replace(/\/+$/u, ""),
			modelId,
		},
		supportsImages: profile.supportsImageInput ?? model?.imageInput ?? /^MiniMax-M3(?:\.|$)/iu.test(modelId),
	};
}

const legacyPurposeBindings = {
	notificationAssessmentBinding: "notification_assessment",
	independentTaskCreationDraftGenerationBinding: "independent_task_creation_draft_generation",
} as const;

function updateAuxiliaryAiForLegacyBindings(
	persisted: z.infer<typeof persistedSchema>,
	settings: NotificationIntelligenceSettings,
): AuxiliaryAiSettings | undefined {
	const auxiliaryAi = persisted.auxiliaryAi;
	if (!auxiliaryAi) return undefined;
	const purposeRoutes = { ...auxiliaryAi.purposeRoutes };
	for (const [key, purpose] of Object.entries(legacyPurposeBindings) as [
		keyof typeof legacyPurposeBindings,
		(typeof legacyPurposeBindings)[keyof typeof legacyPurposeBindings],
	][]) {
		const binding = settings[key];
		if (JSON.stringify(binding) === JSON.stringify(persisted.settings[key])) continue;
		if (binding)
			purposeRoutes[purpose] = {
				preferred: providerBinding(binding.modelProviderId, binding.modelId),
				fallback: null,
			};
		else purposeRoutes[purpose] = null;
	}
	return { ...auxiliaryAi, purposeRoutes };
}
function validateAuxiliaryAiRouteChanges(
	previous: AuxiliaryAiSettings,
	next: AuxiliaryAiSettings,
	profiles: KanbanModelProviderProfile[],
) {
	const priorProviderIds = listAuxiliaryAiBoundProviderIds(previous);
	for (const providerId of listAuxiliaryAiBoundProviderIds(next)) {
		if (priorProviderIds.has(providerId)) continue;
		const problem = describeAuxiliaryAiProviderProblem(
			providerId,
			profiles.find((profile) => profile.modelProviderId === providerId),
		);
		if (problem) throw new Error(problem);
	}
}
