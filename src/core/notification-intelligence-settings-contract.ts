import { z } from "zod";
import {
	auxiliaryAiAdapterSchema,
	auxiliaryAiProviderPresetSchema,
	auxiliaryAiPurposeSchema,
	auxiliaryAiRouteSchema,
	auxiliaryAiSettingsSchema,
} from "./auxiliary-ai-settings-contract";

export const kanbanModelProviderProfileSchema = z.object({
	modelProviderId: z
		.string()
		.regex(/^[a-z0-9-]+$/u)
		.max(80),
	displayName: z.string().min(1).max(100),
	adapterId: auxiliaryAiAdapterSchema.optional(),
	providerProtocol: z.enum(["openai_compatible", "deepinfra", "alibaba"]),
	credentialSource: z.enum(["environment", "system_credential_store"]),
	baseUrl: z.string().url().optional(),
	defaultModelId: z.string().max(200).optional(),
	supportsImageInput: z.boolean().optional(),
	alibabaRegion: z.enum(["beijing", "singapore"]).default("beijing"),
	alibabaWorkspaceId: z
		.string()
		.regex(/^[a-zA-Z0-9-]+$/u)
		.optional(),
});
export type KanbanModelProviderProfile = z.infer<typeof kanbanModelProviderProfileSchema>;
export const kanbanModelPurposeBindingSchema = z
	.object({ modelProviderId: z.string(), modelId: z.string().min(1) })
	.nullable();
export const notificationIntelligenceSettingsSchema = z.object({
	assessmentEnabled: z.boolean().default(false),
	summaryLanguage: z.enum(["zh-CN", "en-US"]).default("zh-CN"),
	fallbackAfterMinutes: z.number().int().min(1).max(60).default(10),
	taskNameSuggestionBinding: kanbanModelPurposeBindingSchema.default(null),
	independentTaskCreationDraftGenerationBinding: kanbanModelPurposeBindingSchema.optional(),
	notificationAssessmentBinding: kanbanModelPurposeBindingSchema.default(null),
	notificationSpeechBinding: kanbanModelPurposeBindingSchema.default(null),
	speechMode: z.enum(["off", "chime", "summary"]).default("chime"),
	speechProvider: z.enum(["browser", "deepinfra", "alibaba"]).default("browser"),
	speechVoice: z.string().max(100).default(""),
	speechSpeed: z.number().min(0.25).max(4).default(1),
	speechPitch: z.number().min(0.5).max(2).default(1),
	speechVolume: z.number().min(0).max(1).default(1),
	speechStyleInstruction: z.string().max(1000).default(""),
});
export type NotificationIntelligenceSettings = z.infer<typeof notificationIntelligenceSettingsSchema>;
export const kanbanModelProviderProfileStatusSchema = kanbanModelProviderProfileSchema.extend({
	localModelId: z.string().optional(),
	credentialConfigured: z.boolean(),
	credentialStatusMessage: z.string().nullable(),
	/** 已生效凭据的脱敏尾号：`…a1b2`；长度 < 8 时只给 `••••`；无凭据为 null。明文绝不下发。 */
	credentialTail: z.string().nullable().default(null),
	/** 钥匙串里是否存有本档案的 key（只看落盘引用，不论能否读出）；钥匙串锁定时仍为 true。 */
	credentialStored: z.boolean().default(false),
	/** 钥匙串凭据最近一次写入时间；老档案、环境变量来源或无凭据为 null。 */
	credentialUpdatedAt: z.string().nullable().default(null),
	/** 环境变量来源时读取的变量名（只是名字，不含值）。 */
	credentialEnvironmentVariableName: z.string().nullable().default(null),
});
export type KanbanModelProviderProfileStatus = z.infer<typeof kanbanModelProviderProfileStatusSchema>;
export const notificationIntelligenceSettingsResponseSchema = z.object({
	hasSyncDevice: z.boolean().optional(),
	revision: z.string().optional(),
	settings: notificationIntelligenceSettingsSchema,
	providers: z.array(kanbanModelProviderProfileStatusSchema),
	auxiliaryAi: auxiliaryAiSettingsSchema.optional(),
	legacyDefaultAiRoutes: z.partialRecord(auxiliaryAiPurposeSchema, auxiliaryAiRouteSchema).optional(),
	providerPresets: z.array(auxiliaryAiProviderPresetSchema).optional(),
	defaultSystemPrompts: z.record(auxiliaryAiPurposeSchema, z.string()).optional(),
});
export const saveNotificationIntelligenceSettingsRequestSchema = notificationIntelligenceSettingsSchema.extend({
	revision: z.string().optional(),
	auxiliaryAi: auxiliaryAiSettingsSchema.optional(),
});
export const saveKanbanModelProviderProfileRequestSchema = z
	.object({
		revision: z.string().optional(),
		localOnly: z.boolean().optional(),
		profile: kanbanModelProviderProfileSchema,
		apiKey: z.string().trim().min(1).max(8192).optional(),
		deleteSavedCredential: z.boolean().optional(),
	})
	.superRefine((value, context) => {
		if (value.apiKey && (value.deleteSavedCredential || value.profile.credentialSource !== "system_credential_store"))
			context.addIssue({ code: "custom", message: "密钥输入与凭据来源或删除操作冲突" });
	});
export const saveKanbanModelProviderProfileResponseSchema = z.object({
	ok: z.literal(true),
	revision: z.string().optional(),
	provider: kanbanModelProviderProfileStatusSchema,
	sharedRoute: auxiliaryAiRouteSchema.optional(),
});
export type SaveKanbanModelProviderProfileResponse = z.infer<typeof saveKanbanModelProviderProfileResponseSchema>;
// 探活只接受已保存档案 ID（与可选模型），不接受裸 key 或 URL，防止被用作任意地址的请求代理。
export const testKanbanModelProviderConnectionRequestSchema = z
	.object({
		modelProviderId: z
			.string()
			.regex(/^[a-z0-9-]+$/u)
			.max(80),
		modelId: z.string().trim().min(1).max(200).optional(),
	})
	.strict();
export const kanbanModelProviderConnectionTestFailureCodeSchema = z.enum([
	"provider_not_found",
	"speech_provider_not_testable",
	"credential_unavailable",
	"credential_store_unavailable",
	"endpoint_or_model_missing",
	"authentication_failed",
	"model_or_endpoint_not_found",
	"rate_limited",
	"http_error",
	"timeout",
	"network_error",
	"incomplete_response",
]);
export type KanbanModelProviderConnectionTestFailureCode = z.infer<
	typeof kanbanModelProviderConnectionTestFailureCodeSchema
>;
export const testKanbanModelProviderConnectionResponseSchema = z.object({
	ok: z.boolean(),
	failureCode: kanbanModelProviderConnectionTestFailureCodeSchema.optional(),
	httpStatusCode: z.number().int().optional(),
	testedModelId: z.string().nullable(),
	resolvedModelId: z.string().optional(),
	elapsedMs: z.number().int().min(0),
	/** 封闭分类生成的一句话说明；不含上游原文、URL 或凭据明文。 */
	message: z.string(),
	testedAt: z.string(),
});
export type TestKanbanModelProviderConnectionResponse = z.infer<typeof testKanbanModelProviderConnectionResponseSchema>;
