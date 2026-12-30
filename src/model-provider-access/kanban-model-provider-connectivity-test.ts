// 设置页「测试连接」：按**已保存**档案 ID 发一次最小输出的探活请求。
//
// 与真实运行时同一条链路（resolveAuxiliaryAiBinding → attemptModelProviderChatCompletion），但刻意：
// - 不接受请求体里的 key 或 URL（防 SSRF，也避免明文经过网络层再绕一圈）；
// - 15s 超时、零重试、不回退备用、不读写主备路由的冷却状态；
// - 失败只给封闭分类文案，绝不回传上游原文、URL 或凭据。

import { resolveProviderConnectionTestModel } from "../core/notification-intelligence-purpose-binding-problems";
import {
	type KanbanModelProviderConnectionTestFailureCode,
	type TestKanbanModelProviderConnectionResponse,
	testKanbanModelProviderConnectionRequestSchema,
} from "../core/notification-intelligence-settings-contract";
import type { ModelProviderTransportErrorCode } from "../core/task-assistance-model-provider-routing-contract";
import {
	maskModelProviderCredentialTail,
	readSelectableKanbanModelProviderProfile,
	resolveAuxiliaryAiBinding,
	resolveKanbanProviderConnectionTestModel,
} from "./kanban-model-provider-settings";
import { recordModelProviderUsage } from "./model-provider-usage-record";
import {
	attemptModelProviderChatCompletion,
	DEFAULT_MODEL_PROVIDER_REQUEST_TIMEOUT_MS,
	type ModelProviderChatCompletionRequest,
} from "./request-model-provider-chat-completion";

// chat 类协议 1 个 token 足以证明鉴权与模型可用；OpenAI Responses 的 max_output_tokens 下限是 16。
const CHAT_PROBE_MAX_OUTPUT_TOKENS = 1;
const OPENAI_RESPONSES_PROBE_MAX_OUTPUT_TOKENS = 16;
const TIMEOUT_TRANSPORT_ERROR_CODES: ReadonlySet<ModelProviderTransportErrorCode> = new Set([
	"timeout",
	"connect_timeout",
	"headers_timeout",
	"body_timeout",
]);

export interface KanbanModelProviderConnectionTestOptions {
	/** 单测用：不必真的联网。 */
	fetchImplementation?: typeof globalThis.fetch;
	requestTimeoutMs?: number;
	now?: () => Date;
}

export async function testKanbanModelProviderConnection(
	input: unknown,
	options: KanbanModelProviderConnectionTestOptions = {},
): Promise<TestKanbanModelProviderConnectionResponse> {
	const { modelProviderId, modelId: requestedModelId } = testKanbanModelProviderConnectionRequestSchema.parse(input);
	const now = options.now ?? (() => new Date());
	const testedAt = now().toISOString();
	const failure = (
		failureCode: KanbanModelProviderConnectionTestFailureCode,
		message: string,
		details: { testedModelId: string | null; elapsedMs?: number; httpStatusCode?: number; resolvedModelId?: string },
	): TestKanbanModelProviderConnectionResponse => ({
		ok: false,
		failureCode,
		message,
		testedAt,
		elapsedMs: details.elapsedMs ?? 0,
		testedModelId: details.testedModelId,
		...(details.httpStatusCode === undefined ? {} : { httpStatusCode: details.httpStatusCode }),
		...(details.resolvedModelId ? { resolvedModelId: details.resolvedModelId } : {}),
	});

	let profile: Awaited<ReturnType<typeof readSelectableKanbanModelProviderProfile>>;
	try {
		profile = await readSelectableKanbanModelProviderProfile(modelProviderId);
	} catch {
		return failure("provider_not_found", "无法读取 Provider 设置，请稍后重试", { testedModelId: null });
	}
	if (!profile)
		return failure("provider_not_found", `找不到已保存的 Provider ${modelProviderId}，请先保存`, {
			testedModelId: null,
		});
	if (profile.providerProtocol !== "openai_compatible")
		return failure("speech_provider_not_testable", "语音合成档案不支持文本探活，请用「试听」验证", {
			testedModelId: null,
		});
	// 用当前实际会用的模型测：请求指定 > 生效用途路由里绑定的模型 > 档案默认模型（与设置页预告同一条共享规则）；
	// 都没有时不猜预设模型。读路由失败时退化为只看请求与默认模型。
	const connectionTestModelInput = { modelProviderId, requestedModelId, defaultModelId: profile.defaultModelId };
	const connectionTestModel = await resolveKanbanProviderConnectionTestModel(connectionTestModelInput).catch(() =>
		resolveProviderConnectionTestModel({ ...connectionTestModelInput, auxiliaryAi: null }),
	);
	const plannedModelId = connectionTestModel?.modelId ?? null;
	if (!profile.baseUrl)
		return failure("endpoint_or_model_missing", "缺少 Base URL：请在高级连接设置中填写并保存", {
			testedModelId: plannedModelId,
		});
	if (!plannedModelId)
		return failure(
			"endpoint_or_model_missing",
			"没有可测试的模型：请填写「默认文本模型」，或在「语言模型用途」里为该 Provider 选择模型",
			{ testedModelId: null },
		);

	let resolved: Awaited<ReturnType<typeof resolveAuxiliaryAiBinding>>;
	try {
		resolved = await resolveAuxiliaryAiBinding({
			testModel: plannedModelId,
			modelProviderId,
			modelId: plannedModelId,
			reasoning: "kanban_default",
		});
	} catch {
		return failure("credential_store_unavailable", "系统钥匙串不可用或已锁定，可切换为环境变量来源", {
			testedModelId: plannedModelId,
		});
	}
	if (!resolved) {
		recordModelProviderUsage({
			modelUsagePurpose: "provider_connectivity_test",
			modelProviderId,
			modelId: plannedModelId,
			outcome: "unavailable",
			unavailableReason: "model_provider_not_configured",
			elapsedMs: 0,
			promptCharacterCount: 0,
		});
		return failure(
			"credential_unavailable",
			profile.credentialSource === "environment"
				? "未读到环境变量中的 API Key，请设置后重启运行时"
				: "尚未保存 API Key，请先填写并保存",
			{ testedModelId: plannedModelId },
		);
	}

	const { credential } = resolved;
	const credentialTail = maskModelProviderCredentialTail(credential.apiKey);
	const probeRequest: ModelProviderChatCompletionRequest = {
		modelUsagePurpose: "provider_connectivity_test",
		systemPrompt: "Connectivity check.",
		userPrompt: "Reply with OK.",
		maxOutputTokens:
			credential.adapterId === "openai" ? OPENAI_RESPONSES_PROBE_MAX_OUTPUT_TOKENS : CHAT_PROBE_MAX_OUTPUT_TOKENS,
		connectivityProbeAcceptsOutputTokenLimitFinish: true,
		requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_MODEL_PROVIDER_REQUEST_TIMEOUT_MS,
	};
	const startedAtEpochMs = Date.now();
	// 与业务调用同一个分流点：带 adapterId 走 SDK，旧自定义端点走直连 HTTP。
	const attempt = await attemptModelProviderChatCompletion(
		credential,
		probeRequest,
		undefined,
		options.fetchImplementation ?? globalThis.fetch,
	);
	const elapsedMs = Math.max(0, Date.now() - startedAtEpochMs);
	const { httpStatusCode, resolvedModelId, transportErrorCode } = attempt;
	const httpFailed = httpStatusCode !== undefined && httpStatusCode >= 400;
	// 普通结束必须有非空正文（与业务一致）；只有输出上限截断这一特例放行空正文。
	const connected =
		!httpFailed &&
		(attempt.connectivityProvenByOutputTokenLimitFinish === true || attempt.result.status === "completed");
	// 下层文案是封闭集合，但部分为英文；设置页只透传中文文案，其余按分类给中文兜底。
	const rawResultDetail = attempt.result.status === "unavailable" ? attempt.result.unavailableDetail : undefined;
	const resultDetail = rawResultDetail && /[\u4e00-\u9fff]/u.test(rawResultDetail) ? rawResultDetail : undefined;

	let failureCode: KanbanModelProviderConnectionTestFailureCode | undefined;
	let message: string;
	if (connected) {
		message = httpStatusCode === undefined ? "连接正常" : `连接正常（HTTP ${httpStatusCode}）`;
	} else if (transportErrorCode && TIMEOUT_TRANSPORT_ERROR_CODES.has(transportErrorCode)) {
		failureCode = "timeout";
		message =
			transportErrorCode === "timeout" ? "请求超时：模型服务在 15 秒内没有完成响应" : (resultDetail ?? "请求超时");
	} else if (httpStatusCode === 401 || httpStatusCode === 403) {
		failureCode = "authentication_failed";
		message = `鉴权失败（HTTP ${httpStatusCode}）：Key 无效、过期或与当前端点不匹配（当前 ${credentialTail}）`;
	} else if (httpStatusCode === 404) {
		failureCode = "model_or_endpoint_not_found";
		// 不在文案里重复模型 ID：响应的 testedModelId 已带上实际测试的模型，由界面统一展示。
		message = "模型或端点不可用（HTTP 404）：请核对 Base URL 与实际测试的模型";
	} else if (httpStatusCode === 429) {
		failureCode = "rate_limited";
		message = "请求受限或额度不足（HTTP 429）：请检查服务商配额";
	} else if (httpFailed) {
		failureCode = "http_error";
		message = `模型服务返回 HTTP ${httpStatusCode}`;
	} else if (transportErrorCode || httpStatusCode === undefined || httpStatusCode >= 300) {
		failureCode = "network_error";
		// 下层只产出封闭分类文案（classifyModelProviderFailure），不含上游正文。
		message = resultDetail ?? "模型服务请求失败；已省略上游错误详情。";
	} else {
		failureCode = "incomplete_response";
		message = resultDetail ?? "模型服务返回了空正文或不完整结果";
	}

	recordModelProviderUsage({
		modelUsagePurpose: "provider_connectivity_test",
		modelProviderId: credential.modelProviderId,
		modelId: resolvedModelId ?? credential.modelId,
		requestedModelId: credential.modelId,
		resolvedModelId,
		outcome: connected ? "completed" : "unavailable",
		...(connected ? {} : { unavailableReason: "request_failed", unavailableDetail: message }),
		...(transportErrorCode ? { transportErrorCode } : {}),
		...(httpStatusCode === undefined ? {} : { httpStatusCode }),
		elapsedMs,
		promptCharacterCount: probeRequest.systemPrompt.length + probeRequest.userPrompt.length,
		...(attempt.promptTokenCount === undefined ? {} : { promptTokenCount: attempt.promptTokenCount }),
		...(attempt.completionTokenCount === undefined ? {} : { completionTokenCount: attempt.completionTokenCount }),
		...(attempt.totalTokenCount === undefined ? {} : { totalTokenCount: attempt.totalTokenCount }),
	});

	return {
		ok: connected,
		...(failureCode ? { failureCode } : {}),
		...(httpStatusCode === undefined ? {} : { httpStatusCode }),
		testedModelId: credential.modelId,
		...(resolvedModelId ? { resolvedModelId } : {}),
		elapsedMs,
		message,
		testedAt,
	};
}
