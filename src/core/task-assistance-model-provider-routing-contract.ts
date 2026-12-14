import { z } from "zod";

const providerReferenceSchema = z
	.string()
	.trim()
	.regex(/^[a-z0-9-]+$/u)
	.max(80);
/** 模型与凭据由 provider 档案持有；用途路由只保存引用。 */
export const taskAssistanceModelProviderRoutingSettingsSchema = z.object({
	preferredModelProviderId: providerReferenceSchema.nullable().default("minimax"),
	fallbackModelProviderId: providerReferenceSchema.nullable().default("deepseek"),
});
export type TaskAssistanceModelProviderRoutingSettings = z.infer<
	typeof taskAssistanceModelProviderRoutingSettingsSchema
>;

export const modelProviderTransportErrorCodeSchema = z.enum([
	"timeout",
	"connect_timeout",
	"headers_timeout",
	"body_timeout",
	"socket_closed",
	"dns_resolution_failed",
	"connection_refused",
	"network_unreachable",
	"tls_handshake_failed",
	"unexpected_redirect",
	"invalid_json_response",
]);
export type ModelProviderTransportErrorCode = z.infer<typeof modelProviderTransportErrorCodeSchema>;

export const taskAssistanceModelProviderAttemptSchema = z.object({
	operationId: z.string(),
	stage: z.string(),
	modelUsagePurpose: z.string(),
	modelProviderId: z.string(),
	requestedModelId: z.string().nullable(),
	resolvedModelId: z.string().nullable(),
	outcome: z.enum(["completed", "unavailable", "skipped"]),
	elapsedMs: z.number(),
	inputTokens: z.number().optional(),
	outputTokens: z.number().optional(),
	cacheReadTokens: z.number().optional(),
	cacheWriteTokens: z.number().optional(),
	stablePromptPrefixSha256: z.string(),
	fallbackReason: z.string().optional(),
	failureReason: z.string().optional(),
	transportErrorCode: modelProviderTransportErrorCodeSchema.optional(),
});
export type TaskAssistanceModelProviderAttempt = z.infer<typeof taskAssistanceModelProviderAttemptSchema>;
