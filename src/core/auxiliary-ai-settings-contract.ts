import { z } from "zod";

export const auxiliaryAiPurposes = [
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
export type AuxiliaryAiPurpose = (typeof auxiliaryAiPurposes)[number];
export const auxiliaryAiPurposeSchema = z.enum(auxiliaryAiPurposes);
export const auxiliaryAiAdapterSchema = z.enum([
	"deepseek",
	"minimax",
	"openai",
	"anthropic",
	"google",
	"openrouter",
	"openai_compatible",
]);
export type AuxiliaryAiAdapter = z.infer<typeof auxiliaryAiAdapterSchema>;
export const auxiliaryAiReasoningSchema = z.enum([
	"kanban_default",
	"provider_default",
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);
const providerIdSchema = z
	.string()
	.regex(/^[a-z0-9-]+$/u)
	.max(80);
export const auxiliaryAiBindingSchema = z.object({
	modelProviderId: providerIdSchema,
	// 空值沿用 Provider 档案的模型，兼容旧的仅按 Provider 指定的路由。
	modelId: z.string().trim().min(1).max(200).nullable(),
	reasoning: auxiliaryAiReasoningSchema.default("kanban_default"),
});
export const auxiliaryAiRouteSchema = z
	.object({
		preferred: auxiliaryAiBindingSchema.nullable(),
		fallback: auxiliaryAiBindingSchema.nullable(),
	})
	.refine(
		(route) =>
			!route.preferred || !route.fallback || route.preferred.modelProviderId !== route.fallback.modelProviderId,
		"首选与备用须使用不同的 Provider",
	);
export const auxiliaryAiSettingsSchema = z.object({
	sharedRoute: auxiliaryAiRouteSchema,
	// 空映射项保留升级前的默认路由，null 显式继承共享路由。
	purposeRoutes: z.partialRecord(auxiliaryAiPurposeSchema, auxiliaryAiRouteSchema.nullable()),
	systemPrompts: z.partialRecord(auxiliaryAiPurposeSchema, z.string().trim().min(1).max(24_000)),
});
export type AuxiliaryAiBinding = z.infer<typeof auxiliaryAiBindingSchema>;
export type AuxiliaryAiRoute = z.infer<typeof auxiliaryAiRouteSchema>;
export type AuxiliaryAiSettings = z.infer<typeof auxiliaryAiSettingsSchema>;

const auxiliaryAiProviderPresetModelSchema = z.object({
	id: z.string(),
	name: z.string(),
	imageInput: z.boolean(),
	reasoning: z.array(auxiliaryAiReasoningSchema),
	/** 发布日期（YYYY-MM-DD，来自 models.dev 快照的 release_date）；用于把建议列表排成新模型在前。 */
	releaseDate: z.string().optional(),
});
export const auxiliaryAiProviderPresetSchema = z.object({
	id: auxiliaryAiAdapterSchema.exclude(["openai_compatible"]),
	name: z.string(),
	baseUrl: z.string().url(),
	/** 上游在架模型：建议列表按数组顺序渲染。 */
	models: z.array(auxiliaryAiProviderPresetModelSchema),
	/**
	 * 上游快照已下架、沿用旧元数据的模型：已保存绑定仍可能使用它们，只供能力查询（推理档位、图片输入），
	 * 先查 models 再查这里；不进建议列表，也不参与排序与变体分组。
	 */
	retiredModels: z.array(auxiliaryAiProviderPresetModelSchema).optional(),
});
