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
	NoOutputGeneratedError,
	Output,
	streamText,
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

const openAiResponsesSseEventMetadataSchema = z.object({
	type: z.string(),
	response: z
		.object({
			model: z.string().nullish(),
			incomplete_details: z.object({ reason: z.string().nullish() }).nullish(),
			usage: z
				.object({
					input_tokens: z.number().nullish(),
					output_tokens: z.number().nullish(),
					total_tokens: z.number().nullish(),
					input_tokens_details: z.object({ cached_tokens: z.number().nullish() }).nullish(),
				})
				.nullish(),
		})
		.nullish(),
});

interface OpenAiResponsesSseObservation {
	isSseStream: boolean;
	sawCompleted: boolean;
	sawIncomplete: boolean;
	incompleteReason?: string;
	sawFailed: boolean;
	modelId?: string;
	usage?: {
		promptTokenCount?: number;
		completionTokenCount?: number;
		totalTokenCount?: number;
		cacheReadTokenCount?: number;
	};
}

function observeOpenAiResponsesSseEventPayload(payload: string, observation: OpenAiResponsesSseObservation) {
	const trimmed = payload.trim();
	if (!trimmed || trimmed === "[DONE]") return;
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(trimmed);
	} catch {
		return;
	}
	const parsed = openAiResponsesSseEventMetadataSchema.safeParse(parsedJson);
	if (!parsed.success) return;
	const { type, response } = parsed.data;
	if (response?.model) observation.modelId = response.model;
	if (response?.usage) {
		observation.usage = {
			promptTokenCount: response.usage.input_tokens ?? undefined,
			completionTokenCount: response.usage.output_tokens ?? undefined,
			totalTokenCount: response.usage.total_tokens ?? undefined,
			cacheReadTokenCount: response.usage.input_tokens_details?.cached_tokens ?? undefined,
		};
	}
	if (type === "response.completed") {
		observation.sawCompleted = true;
	} else if (type === "response.incomplete") {
		observation.sawIncomplete = true;
		if (response?.incomplete_details?.reason) {
			observation.incompleteReason = response.incomplete_details.reason;
		}
	} else if (type === "response.failed" || type === "error") {
		observation.sawFailed = true;
	}
}

function wrapOpenAiResponsesSseResponse(response: Response, observation: OpenAiResponsesSseObservation): Response {
	const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
	if (!response.ok || !response.body || !contentType.includes("text/event-stream")) {
		return response;
	}
	observation.isSseStream = true;
	const decoder = new TextDecoder();
	let lineBuffer = "";
	let eventDataLines: string[] = [];
	const flushEvent = () => {
		if (eventDataLines.length === 0) return;
		const payload = eventDataLines.join("\n");
		eventDataLines = [];
		observeOpenAiResponsesSseEventPayload(payload, observation);
	};
	const processLine = (rawLine: string) => {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line === "") {
			flushEvent();
			return;
		}
		if (line.startsWith("data:")) {
			const rest = line.slice(5);
			eventDataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
		}
	};
	const tap = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			controller.enqueue(chunk);
			lineBuffer += decoder.decode(chunk, { stream: true });
			const lines = lineBuffer.split("\n");
			lineBuffer = lines.pop() ?? "";
			for (const line of lines) processLine(line);
		},
		flush() {
			lineBuffer += decoder.decode();
			if (lineBuffer) processLine(lineBuffer);
			flushEvent();
		},
	});
	return new Response(response.body.pipeThrough(tap), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

function incompleteOpenAiResponseDetail(reason: string | undefined): string {
	if (reason === "max_output_tokens") return "模型回复达到输出长度限制，正文被截断。";
	if (reason === "content_filter") return "模型回复被服务商内容过滤拦截。";
	return "模型回复未完整结束，结果不可用。";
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
const SAFE_RESOLVED_MODEL_ID_PATTERN = /^[\w.:/@+-]{1,160}$/u;
/**
 * 上游回包里的 `model` 字段是不可信文本：有的网关会把整个请求（含 key）回显进去。它会被写进用量日志、
 * 路由 attempts 与设置页探活结果，所以只放行形如模型 ID 的值；含凭据或形状可疑时回退为请求的 modelId。
 */
export function sanitizeResolvedModelId(
	resolvedModelId: string | undefined,
	credential: Pick<ModelProviderCredential, "apiKey" | "modelId">,
): string | undefined {
	if (resolvedModelId === undefined) return undefined;
	const apiKey = credential.apiKey.trim();
	if ((apiKey && resolvedModelId.includes(apiKey)) || !SAFE_RESOLVED_MODEL_ID_PATTERN.test(resolvedModelId))
		return credential.modelId;
	return resolvedModelId;
}
type AuxiliaryAiSdkCompletionAttempt = Partial<ReturnType<typeof completionUsage>> & {
	httpStatusCode?: number;
	resolvedModelId?: string;
	messageContent?: string;
	failureDetail?: string;
	error?: unknown;
	/** 仅探活请求：HTTP 成功且因输出上限截断结束，已足以证明端点、鉴权与模型可用。 */
	connectivityProvenByOutputTokenLimitFinish?: boolean;
};
export async function requestAuxiliaryAiSdkCompletion(
	adapter: AuxiliaryAiAdapter,
	credential: ModelProviderCredential,
	request: ModelProviderChatCompletionRequest,
	jsonMode: boolean,
	fetchImplementation: typeof globalThis.fetch,
	abortSignal: AbortSignal,
): Promise<AuxiliaryAiSdkCompletionAttempt> {
	const attempt = await requestAuxiliaryAiSdkCompletionWithUntrustedModelId(
		adapter,
		credential,
		request,
		jsonMode,
		fetchImplementation,
		abortSignal,
	);
	return { ...attempt, resolvedModelId: sanitizeResolvedModelId(attempt.resolvedModelId, credential) };
}
async function requestAuxiliaryAiSdkCompletionWithUntrustedModelId(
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
		/** 仅探活请求：HTTP 成功且因输出上限截断结束，已足以证明端点、鉴权与模型可用。 */
		connectivityProvenByOutputTokenLimitFinish?: boolean;
	}
> {
	const acceptsOutputTokenLimitFinish = request.connectivityProbeAcceptsOutputTokenLimitFinish === true;
	let httpStatusCode: number | undefined;
	let miniMaxUsageBody: Promise<unknown> | undefined;
	const openAiSseObservation: OpenAiResponsesSseObservation = {
		isSseStream: false,
		sawCompleted: false,
		sawIncomplete: false,
		sawFailed: false,
	};
	const fetchWithStatus: typeof globalThis.fetch = async (input, init) => {
		const response = await fetchImplementation(input, { ...init, redirect: "error" });
		httpStatusCode = response.status;
		if (adapter === "minimax" && response.ok)
			miniMaxUsageBody = response
				.clone()
				.json()
				.catch(() => undefined);
		if (adapter === "openai") {
			return wrapOpenAiResponsesSseResponse(response, openAiSseObservation);
		}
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
		const commonOptions = {
			model: modelForProvider(adapter, credential, fetchWithStatus),
			system: request.systemPrompt,
			messages,
			maxRetries: 0,
			abortSignal,
			temperature: request.temperature,
			...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
			...reasoningSettings(adapter, credential, request),
			// MiniMax 的输出协议沿用提示词约束与 Kanban 的 JSON 校验。
			output: jsonMode && adapter !== "minimax" ? Output.json() : undefined,
		};
		let resultText: string;
		let resultUsage: LanguageModelUsage;
		let resultFinishReason: NoObjectGeneratedError["finishReason"];
		let resultRawFinishReason: string | undefined;
		let resultToolCallCount: number;
		let resultResponseModelId: string | undefined;
		let resultResponseBody: unknown;
		if (adapter === "openai") {
			// OpenAI Responses 在重推理期间可能静默数十秒；走 SSE 流式保活可在 ~1s 内建流，避免中间链路踢断静默 TCP，
			// 同时保持 maxRetries: 0（遵守每阶段每家最多一次请求的路由契约）。
			let streamError: unknown;
			const streamed = streamText({
				...commonOptions,
				onError: ({ error }) => {
					streamError ??= error;
				},
			});
			await streamed.consumeStream();
			if (openAiSseObservation.sawFailed) {
				const [sdkUsage, sdkResponse] = await Promise.all([
					Promise.resolve(streamed.usage).catch(() => undefined),
					Promise.resolve(streamed.response).catch(() => undefined),
				]);
				const usageFromSdk = completionUsage(adapter, sdkUsage, sdkResponse?.body);
				return {
					httpStatusCode,
					resolvedModelId: sdkResponse?.modelId ?? openAiSseObservation.modelId,
					promptTokenCount: usageFromSdk.promptTokenCount ?? openAiSseObservation.usage?.promptTokenCount,
					completionTokenCount:
						usageFromSdk.completionTokenCount ?? openAiSseObservation.usage?.completionTokenCount,
					totalTokenCount: usageFromSdk.totalTokenCount ?? openAiSseObservation.usage?.totalTokenCount,
					cacheReadTokenCount: usageFromSdk.cacheReadTokenCount ?? openAiSseObservation.usage?.cacheReadTokenCount,
					cacheWriteTokenCount: usageFromSdk.cacheWriteTokenCount,
					failureDetail: "模型服务报告生成失败。",
				};
			}
			if (streamError !== undefined) throw streamError;
			const [text, usage, finishReason, rawFinishReason, toolCalls, response] = await Promise.all([
				streamed.text,
				streamed.usage,
				streamed.finishReason,
				streamed.rawFinishReason,
				streamed.toolCalls,
				streamed.response,
			]);
			resultText = text;
			resultUsage = usage;
			resultFinishReason = finishReason;
			resultRawFinishReason = rawFinishReason;
			resultToolCallCount = toolCalls.length;
			resultResponseModelId = response.modelId ?? openAiSseObservation.modelId;
			resultResponseBody = response.body;
			if (openAiSseObservation.sawIncomplete) {
				if (acceptsOutputTokenLimitFinish && openAiSseObservation.incompleteReason === "max_output_tokens")
					return {
						httpStatusCode,
						resolvedModelId: resultResponseModelId,
						...completionUsage(adapter, resultUsage, resultResponseBody),
						connectivityProvenByOutputTokenLimitFinish: true,
					};
				return {
					httpStatusCode,
					resolvedModelId: resultResponseModelId,
					...completionUsage(adapter, resultUsage, resultResponseBody),
					failureDetail:
						interruptedCompletionDetail(resultFinishReason) ??
						incompleteOpenAiResponseDetail(openAiSseObservation.incompleteReason),
				};
			}
			if (openAiSseObservation.isSseStream && !openAiSseObservation.sawCompleted) {
				return {
					httpStatusCode,
					resolvedModelId: resultResponseModelId,
					...completionUsage(adapter, resultUsage, resultResponseBody),
					failureDetail: "模型流式响应在完成前提前结束。",
				};
			}
			const streamComplete = resultFinishReason === "stop" && resultToolCallCount === 0;
			if (streamComplete && jsonMode) {
				// 触发与 generateText 一致的 Output.json() 校验语义，非法 JSON 时抛出 NoObjectGeneratedError。
				await streamed.output;
			}
		} else {
			const result = await generateText(commonOptions);
			resultText = result.text;
			resultUsage = result.usage;
			resultFinishReason = result.finishReason;
			resultRawFinishReason = result.rawFinishReason;
			resultToolCallCount = result.toolCalls.length;
			resultResponseModelId = result.response.modelId;
			resultResponseBody = result.response.body;
		}
		const finishReasonOmitted =
			adapter === "openai_compatible" && resultFinishReason === "other" && !resultRawFinishReason;
		const complete = (resultFinishReason === "stop" || finishReasonOmitted) && resultToolCallCount === 0;
		const messageContent =
			adapter === "minimax" ? resultText.replace(/^\s*(?:<think>[\s\S]*?<\/think>\s*)+/u, "") : resultText;
		if (acceptsOutputTokenLimitFinish && resultFinishReason === "length" && resultToolCallCount === 0)
			return {
				httpStatusCode,
				resolvedModelId: resultResponseModelId,
				...completionUsage(adapter, resultUsage, miniMaxUsageBody ? await miniMaxUsageBody : resultResponseBody),
				connectivityProvenByOutputTokenLimitFinish: true,
			};
		return {
			httpStatusCode,
			resolvedModelId: resultResponseModelId,
			...completionUsage(adapter, resultUsage, miniMaxUsageBody ? await miniMaxUsageBody : resultResponseBody),
			messageContent: complete ? messageContent : undefined,
			failureDetail: complete
				? undefined
				: (interruptedCompletionDetail(resultFinishReason) ?? "模型返回了工具调用或不完整结果。"),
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
		if (NoOutputGeneratedError.isInstance(error) && !abortSignal.aborted)
			return {
				httpStatusCode,
				failureDetail: "Model provider returned an empty answer.",
			};
		return {
			// 优先保留实际 fetch 观测到的 HTTP 状态码，避免 SDK 对流内错误合成的 statusCode 覆盖真实的 HTTP 200。
			httpStatusCode: httpStatusCode ?? (APICallError.isInstance(error) ? error.statusCode : undefined),
			error,
		};
	}
}
