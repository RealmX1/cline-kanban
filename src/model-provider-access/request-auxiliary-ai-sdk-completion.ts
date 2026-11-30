import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createMinimaxOpenAI } from "@minimax-ai/ai-sdk-provider";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import {
	APICallError,
	generateText,
	type LanguageModelUsage,
	type ModelMessage,
	NoObjectGeneratedError,
	Output,
} from "ai";
import { z } from "zod";
import type { AuxiliaryAiAdapter } from "../core/auxiliary-ai-settings-contract";
import type { ModelProviderCredential } from "./model-provider-credentials-from-environment";
import type { ModelProviderChatCompletionRequest } from "./request-model-provider-chat-completion";

function modelForProvider(
	adapter: AuxiliaryAiAdapter,
	credential: ModelProviderCredential,
	fetch: typeof globalThis.fetch,
) {
	const settings = { apiKey: credential.apiKey, baseURL: credential.baseUrl, fetch };
	const modelId = credential.modelId;
	switch (adapter) {
		case "deepseek":
			return createDeepSeek(settings).chat(modelId);
		case "minimax":
			return createMinimaxOpenAI(settings).chat(modelId);
		case "openai":
			return createOpenAI(settings).responses(modelId);
		case "anthropic":
			return createAnthropic(settings).languageModel(modelId);
		case "google":
			return createGoogle(settings).languageModel(modelId);
		case "openrouter":
			return createOpenRouter(settings).chat(modelId);
		case "openai_compatible":
			return createOpenAICompatible({ ...settings, name: credential.modelProviderId }).chatModel(modelId);
	}
}

function reasoningSettings(
	adapter: AuxiliaryAiAdapter,
	credential: ModelProviderCredential,
	request: ModelProviderChatCompletionRequest,
): Pick<Parameters<typeof generateText>[0], "reasoning" | "providerOptions"> {
	const selected = credential.reasoning ?? "kanban_default";
	const providerOptions = adapter === "openai" ? { openai: { store: false } } : undefined;
	if (selected === "provider_default") return { providerOptions };
	const defaultThinkingDisabled = request.providerSideThinking !== "provider_default";
	const reasoning = selected === "kanban_default" ? undefined : selected;
	if (adapter === "deepseek" && !reasoning && defaultThinkingDisabled)
		return { providerOptions: { deepseek: { thinking: { type: "disabled" } } } };
	if (adapter === "minimax") {
		const modelId = credential.modelId.toLowerCase();
		if (modelId.startsWith("minimax-m3.1"))
			return {
				providerOptions: {
					minimax: {
						reasoningEffort: reasoning === "none" || reasoning === "minimal" ? "low" : (reasoning ?? "low"),
					},
				},
			};
		if (modelId === "minimax-m3") {
			if (reasoning === "none" || (!reasoning && defaultThinkingDisabled))
				return { providerOptions: { minimax: { thinking: { type: "disabled" } } } };
			if (reasoning) return { providerOptions: { minimax: { thinking: { type: "adaptive" } } } };
		}
		return {};
	}
	if (adapter === "openrouter" && reasoning)
		return { providerOptions: { openrouter: { reasoning: { effort: reasoning === "max" ? "xhigh" : reasoning } } } };
	return { reasoning, providerOptions };
}

const compatibilityCacheUsageSchema = z.object({
	usage: z
		.object({
			prompt_cache_hit_tokens: z.number().nullish(),
			cache_read_input_tokens: z.number().nullish(),
			cache_creation_input_tokens: z.number().nullish(),
			prompt_tokens_details: z.object({ cached_tokens: z.number().nullish() }).nullish(),
		})
		.optional(),
});

function completionUsage(adapter: AuxiliaryAiAdapter, usage: LanguageModelUsage | undefined, rawResponse: unknown) {
	const raw = compatibilityCacheUsageSchema.safeParse(rawResponse).data?.usage;
	const fallbackRead =
		raw?.prompt_tokens_details?.cached_tokens ??
		raw?.prompt_cache_hit_tokens ??
		raw?.cache_read_input_tokens ??
		undefined;
	const fallbackWrite = raw?.cache_creation_input_tokens ?? undefined;
	return {
		promptTokenCount: usage?.inputTokens,
		completionTokenCount: usage?.outputTokens,
		totalTokenCount: usage?.totalTokens,
		cacheReadTokenCount:
			adapter === "minimax" ? fallbackRead : (usage?.inputTokenDetails?.cacheReadTokens ?? fallbackRead),
		cacheWriteTokenCount:
			adapter === "minimax" ? fallbackWrite : (usage?.inputTokenDetails?.cacheWriteTokens ?? fallbackWrite),
	};
}

function interruptedCompletionDetail(finishReason: NoObjectGeneratedError["finishReason"]) {
	switch (finishReason) {
		case "length":
			return "模型回复达到输出长度限制，正文被截断。";
		case "tool-calls":
			return "模型返回了工具调用。";
		case "content-filter":
			return "模型回复被服务商内容过滤拦截。";
		case "error":
			return "模型服务报告生成失败。";
		default:
			return undefined;
	}
}
export async function requestAuxiliaryAiSdkCompletion(
	adapter: AuxiliaryAiAdapter,
	credential: ModelProviderCredential,
	request: ModelProviderChatCompletionRequest,
	jsonMode: boolean,
	fetchImplementation: typeof globalThis.fetch,
	abortSignal: AbortSignal,
): Promise<
	Partial<ReturnType<typeof completionUsage>> & {
		httpStatusCode?: number;
		resolvedModelId?: string;
		messageContent?: string;
		failureDetail?: string;
		error?: unknown;
	}
> {
	let httpStatusCode: number | undefined;
	let miniMaxUsageBody: Promise<unknown> | undefined;
	const fetchWithStatus: typeof globalThis.fetch = async (input, init) => {
		const response = await fetchImplementation(input, { ...init, redirect: "error" });
		httpStatusCode = response.status;
		if (adapter === "minimax" && response.ok)
			miniMaxUsageBody = response
				.clone()
				.json()
				.catch(() => undefined);
		return response;
	};
	const messages: ModelMessage[] = [
		{
			role: "user",
			content: request.questionImages?.length
				? [
						{ type: "text", text: request.userPrompt },
						...request.questionImages.map((image) => ({
							type: "image" as const,
							image: Buffer.from(image.data, "base64"),
							mediaType: image.mimeType,
						})),
					]
				: request.userPrompt,
		},
	];
	try {
		const result = await generateText({
			model: modelForProvider(adapter, credential, fetchWithStatus),
			system: request.systemPrompt,
			messages,
			maxRetries: 0,
			abortSignal,
			temperature: request.temperature,
			...reasoningSettings(adapter, credential, request),
			// MiniMax 的输出协议沿用提示词约束与 Kanban 的 JSON 校验。
			output: jsonMode && adapter !== "minimax" ? Output.json() : undefined,
		});
		const finishReasonOmitted =
			adapter === "openai_compatible" && result.finishReason === "other" && !result.rawFinishReason;
		const complete = (result.finishReason === "stop" || finishReasonOmitted) && !result.toolCalls.length;
		const messageContent =
			adapter === "minimax" ? result.text.replace(/^\s*(?:<think>[\s\S]*?<\/think>\s*)+/u, "") : result.text;
		return {
			httpStatusCode,
			resolvedModelId: result.response.modelId,
			...completionUsage(adapter, result.usage, miniMaxUsageBody ? await miniMaxUsageBody : result.response.body),
			messageContent: complete ? messageContent : undefined,
			failureDetail: complete
				? undefined
				: (interruptedCompletionDetail(result.finishReason) ?? "模型返回了工具调用或不完整结果。"),
		};
	} catch (error) {
		if (NoObjectGeneratedError.isInstance(error))
			return {
				httpStatusCode,
				resolvedModelId: error.response?.modelId,
				...completionUsage(adapter, error.usage, error.response?.body),
				failureDetail:
					interruptedCompletionDetail(error.finishReason) ??
					(error.text?.trim() ? "模型服务未返回可解析的 JSON 正文。" : undefined),
			};
		return {
			httpStatusCode: APICallError.isInstance(error) ? (error.statusCode ?? httpStatusCode) : httpStatusCode,
			error,
		};
	}
}
