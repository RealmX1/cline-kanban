import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AuxiliaryAiBinding, AuxiliaryAiPurpose, AuxiliaryAiRoute } from "../core/auxiliary-ai-settings-contract";
import {
	type TaskAssistanceModelProviderAttempt,
	type TaskAssistanceModelProviderRoutingSettings,
	taskAssistanceModelProviderRoutingSettingsSchema,
} from "../core/task-assistance-model-provider-routing-contract";
import { appendDiagnosticEventToRotatingJsonlJournal } from "../diagnostics/rotating-jsonl-diagnostic-event-journal";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { readAuxiliaryAiPurposeConfiguration, resolveAuxiliaryAiBinding } from "./kanban-model-provider-settings";
import {
	type ModelProviderCredential,
	resolveModelProviderCredential,
} from "./model-provider-credentials-from-environment";
import type { RoutedModelUsagePurpose } from "./model-provider-usage-record";
import {
	type ModelProviderChatCompletionRequest,
	type ModelProviderJsonObjectResult,
	type ModelProviderRequestOptions,
	requestModelProviderJsonObject,
} from "./request-model-provider-chat-completion";

export const TASK_ASSISTANCE_PREFERRED_PROVIDER_COOLDOWN_MS = 60_000;
const providerRecoveryStateSchema = z.record(
	z.string(),
	z.object({
		configurationFingerprint: z.string(),
		cooldownUntilEpochMs: z.number(),
		lastFailure: z
			.object({ occurredAtEpochMs: z.number(), operationId: z.string(), stage: z.string(), reason: z.string() })
			.optional(),
	}),
);

export interface TaskAssistanceModelRequest extends ModelProviderChatCompletionRequest {
	// 探活不走主备路由；用途路由只接受业务用途。
	modelUsagePurpose: RoutedModelUsagePurpose;
	operationId: string;
	stage: string;
	promptPurpose?: AuxiliaryAiPurpose;
	systemPromptContext?: string;
	renderSystemPrompt?: (template: string) => string;
}
export interface TaskAssistanceModelRequestOptions<T> extends ModelProviderRequestOptions {
	storageDirectoryPath?: string;
	routingSettings?: TaskAssistanceModelProviderRoutingSettings;
	now?: () => number;
	/** 业务身份、范围及可用性校验也属于结果验收，失败可以切换备用。 */
	validateParsedJsonObject?: (value: T) => void;
	onAttempt?: (attempt: TaskAssistanceModelProviderAttempt) => void;
	purposeConfiguration?: Awaited<ReturnType<typeof readAuxiliaryAiPurposeConfiguration>>;
}
export type TaskAssistanceModelResult<T> = ModelProviderJsonObjectResult<T> & {
	attempts: TaskAssistanceModelProviderAttempt[];
};

function fingerprint(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
async function readProviderRecoveryState(path: string) {
	try {
		return providerRecoveryStateSchema.parse(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		// 缓存状态损坏不阻塞请求：忽略冷却，下次失败/成功会原子修复；原错误留在诊断。
		appendDiagnosticEventToRotatingJsonlJournal("task-assistance-routing", {
			event: "provider_recovery_state_unreadable",
		});
		return {};
	}
}
function bindingForProvider(modelProviderId: string): AuxiliaryAiBinding {
	return { modelProviderId, modelId: null, reasoning: "kanban_default" };
}

function routeFromProviderIds(routing: TaskAssistanceModelProviderRoutingSettings): AuxiliaryAiRoute {
	return {
		preferred: routing.preferredModelProviderId ? bindingForProvider(routing.preferredModelProviderId) : null,
		fallback: routing.fallbackModelProviderId ? bindingForProvider(routing.fallbackModelProviderId) : null,
	};
}

function candidateBindings(route: AuxiliaryAiRoute): AuxiliaryAiBinding[] {
	return [
		route.preferred,
		route.fallback?.modelProviderId !== route.preferred?.modelProviderId ? route.fallback : null,
	].filter((binding): binding is AuxiliaryAiBinding => binding !== null);
}

async function resolveProviderCredential(
	binding: AuxiliaryAiBinding,
	environment?: NodeJS.ProcessEnv,
): Promise<{ credential: ModelProviderCredential; supportsImages: boolean } | null> {
	if (!environment) return resolveAuxiliaryAiBinding(binding);
	const credential = resolveModelProviderCredential(
		binding.modelProviderId,
		environment,
		binding.modelId ?? undefined,
	);
	return credential
		? {
				credential: { ...credential, reasoning: binding.reasoning },
				supportsImages: /^MiniMax-M3(?:\.|$)/iu.test(credential.modelId),
			}
		: null;
}

export async function readAuxiliaryAiPurposeAvailability(
	purpose: AuxiliaryAiPurpose,
): Promise<
	| { status: "available"; configuration: Awaited<ReturnType<typeof readAuxiliaryAiPurposeConfiguration>> }
	| { status: "unknown" | "unconfigured" }
> {
	try {
		const configuration = await readAuxiliaryAiPurposeConfiguration(purpose);
		const candidates = await Promise.allSettled(
			candidateBindings(configuration.route).map(resolveAuxiliaryAiBinding),
		);
		for (const candidate of candidates) {
			if (candidate.status === "fulfilled" && candidate.value) return { status: "available", configuration };
		}
		return {
			status: candidates.some((candidate) => candidate.status === "rejected")
				? ("unknown" as const)
				: ("unconfigured" as const),
		};
	} catch {
		return { status: "unknown" as const };
	}
}

function resolveProviderRecoveryStatePath(storageDirectoryPath?: string) {
	return join(
		storageDirectoryPath ??
			join(
				process.env.KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT ?? getRuntimeHomePath(),
				"task-assistance-model-routing",
			),
		"provider-recovery-state.json",
	);
}

type ProviderRecoveryState = z.infer<typeof providerRecoveryStateSchema>;

function recoveryForConfiguration(state: ProviderRecoveryState, providerId: string, configurationFingerprint: string) {
	const entry = state[`${providerId}:${configurationFingerprint}`] ?? state[providerId];
	return entry?.configurationFingerprint === configurationFingerprint ? entry : undefined;
}

export async function readTaskAssistancePreferredProviderRecovery(route: AuxiliaryAiRoute) {
	const { preferred, fallback } = route;
	if (!preferred || !fallback || preferred.modelProviderId === fallback.modelProviderId) return null;
	const [access, backupAccess] = await Promise.all([
		resolveProviderCredential(preferred),
		resolveProviderCredential(fallback).catch(() => null),
	]);
	if (!access || !backupAccess) return null;
	const state = await readProviderRecoveryState(resolveProviderRecoveryStatePath());
	return recoveryForConfiguration(
		state,
		preferred.modelProviderId,
		fingerprint([route, access.credential, access.supportsImages]),
	);
}

/** 每个逻辑阶段每家最多一次；取消不降级，首选冷却状态可跨运行时重启。 */
export async function requestTaskAssistanceJsonObject<T>(
	request: TaskAssistanceModelRequest,
	outputSchema: z.ZodType<T>,
	options: TaskAssistanceModelRequestOptions<T> = {},
): Promise<TaskAssistanceModelResult<T>> {
	request = { ...request, abortSignal: request.abortSignal ?? options.abortSignal };
	const attempts: TaskAssistanceModelProviderAttempt[] = [];
	const cancelled = (): TaskAssistanceModelResult<T> => ({
		status: "unavailable",
		unavailableReason: "execution_cancelled",
		unavailableDetail: "分析已取消。",
		attempts,
	});
	if (request.abortSignal?.aborted) return cancelled();
	let route: AuxiliaryAiRoute;
	let configuredSystemPrompt: string | undefined;
	try {
		if (options.purposeConfiguration) {
			route = options.purposeConfiguration.route;
			configuredSystemPrompt = options.purposeConfiguration.systemPrompt;
		} else if (options.routingSettings || options.environmentVariables) {
			route = routeFromProviderIds(
				options.routingSettings ?? taskAssistanceModelProviderRoutingSettingsSchema.parse({}),
			);
		} else {
			const settings = await readAuxiliaryAiPurposeConfiguration(request.promptPurpose ?? request.modelUsagePurpose);
			route = settings.route;
			configuredSystemPrompt = settings.systemPrompt;
		}
		if (request.modelProviderId) {
			const selected = candidateBindings(route).find((entry) => entry.modelProviderId === request.modelProviderId);
			route = { preferred: selected ?? bindingForProvider(request.modelProviderId), fallback: null };
		}
	} catch {
		appendDiagnosticEventToRotatingJsonlJournal("task-assistance-routing", {
			event: "routing_settings_unreadable",
			operationId: request.operationId,
			stage: request.stage,
		});
		return {
			status: "unavailable",
			unavailableReason: "model_provider_not_configured",
			unavailableDetail: "辅助 AI 主备设置暂不可读；配置恢复后新请求会自动重验。",
			attempts,
		};
	}
	const recoveryPath = resolveProviderRecoveryStatePath(options.storageDirectoryPath);
	const effectiveSystemPrompt = configuredSystemPrompt
		? (request.renderSystemPrompt?.(configuredSystemPrompt) ?? configuredSystemPrompt) +
			(request.systemPromptContext ?? "")
		: request.systemPrompt;
	const prefixHash = configuredSystemPrompt
		? fingerprint(effectiveSystemPrompt)
		: (request.stablePromptPrefixSha256 ?? fingerprint(request.systemPrompt));
	const now = options.now ?? Date.now;
	let fallbackReason: string | undefined;
	let lastResult: ModelProviderJsonObjectResult<T> = {
		status: "unavailable",
		unavailableReason: "model_provider_not_configured",
	};
	const publish = (attempt: TaskAssistanceModelProviderAttempt) => {
		attempts.push(attempt);
		appendDiagnosticEventToRotatingJsonlJournal("task-assistance-routing", { ...attempt });
		options.onAttempt?.(attempt);
	};
	const candidates = await Promise.all(
		candidateBindings(route).map(async (binding) => {
			try {
				const access = await resolveProviderCredential(binding, options.environmentVariables);
				return { binding, access, credentialUnreadable: false };
			} catch {
				return { binding, access: null, credentialUnreadable: true };
			}
		}),
	);
	const requiresImages = Boolean(request.questionImages?.length);
	const hasFallback = candidates.some(
		({ binding, access }) =>
			binding === route.fallback && access !== null && (!requiresImages || access.supportsImages),
	);
	for (const { binding, access, credentialUnreadable } of candidates) {
		const providerId = binding.modelProviderId;
		if (request.abortSignal?.aborted) return cancelled();
		const baseAttempt = {
			operationId: request.operationId,
			stage: request.stage,
			modelUsagePurpose: request.modelUsagePurpose,
			modelProviderId: providerId,
			stablePromptPrefixSha256: prefixHash,
		};
		const skip = (reason: string, modelId: string | null) => {
			publish({
				...baseAttempt,
				requestedModelId: modelId,
				resolvedModelId: null,
				elapsedMs: 0,
				outcome: "skipped",
				failureReason: reason,
				fallbackReason,
			});
			fallbackReason = `${providerId}:${reason}`;
		};
		if (credentialUnreadable) {
			skip("credential_store_unreadable", binding.modelId ?? null);
			if (lastResult.status === "unavailable" && lastResult.unavailableReason === "model_provider_not_configured") {
				lastResult = {
					status: "unavailable",
					unavailableReason: "request_failed",
					unavailableDetail: "辅助 AI 凭据暂不可读（系统钥匙串可能已锁定或不可访问）。",
				};
			}
			continue;
		}
		if (!access) {
			skip("model_provider_not_configured", null);
			continue;
		}
		const { credential } = access;
		if (requiresImages && !access.supportsImages) {
			skip("image_input_not_supported", credential.modelId);
			lastResult = {
				status: "unavailable",
				unavailableReason: "request_failed",
				unavailableDetail: "已配置的模型不支持查卡图片；请配置兼容图片的 provider。图片已保留。",
			};
			continue;
		}
		const configurationFingerprint = fingerprint([route, credential, access.supportsImages]);
		const isPreferred = providerId === route.preferred?.modelProviderId;
		const isPreferredWithFallback = hasFallback && isPreferred;
		const recoveryState = isPreferredWithFallback
			? recoveryForConfiguration(await readProviderRecoveryState(recoveryPath), providerId, configurationFingerprint)
			: undefined;
		if (recoveryState && recoveryState.cooldownUntilEpochMs > now()) {
			skip("preferred_provider_cooling_down", credential.modelId);
			lastResult = {
				status: "unavailable",
				unavailableReason: "request_failed",
				unavailableDetail: "首选模型暂时冷却，将在冷却结束后的新请求自动重验。",
			};
			continue;
		}
		const schemaWithBusinessValidation = outputSchema.superRefine((value, context) => {
			try {
				options.validateParsedJsonObject?.(value);
			} catch {
				context.addIssue({ code: "custom", message: "模型结果未通过业务身份或内容校验" });
			}
		});
		const timeout =
			request.requestTimeoutMs ??
			(["task_name_suggestion", "task_project_assignment_analysis"].includes(request.modelUsagePurpose)
				? 15_000
				: 60_000);
		const systemPrompt = `${effectiveSystemPrompt}\n\n只输出最终 JSON 正文，不调用工具。输出 JSON schema：\n${JSON.stringify(z.toJSONSchema(outputSchema, { target: "draft-7", unrepresentable: "any" }))}`;
		const result = await requestModelProviderJsonObject(
			{
				...request,
				modelProviderId: providerId,
				requestTimeoutMs: timeout,
				stablePromptPrefixSha256: prefixHash,
				fallbackReason,
				systemPrompt,
			},
			schemaWithBusinessValidation,
			{
				...options,
				credential,
				observeAttempt: async (observation) => {
					publish({
						...baseAttempt,
						requestedModelId: credential.modelId,
						resolvedModelId: observation.resolvedModelId ?? null,
						elapsedMs: observation.elapsedMs,
						outcome: observation.result.status,
						inputTokens: observation.promptTokenCount,
						outputTokens: observation.completionTokenCount,
						cacheReadTokens: observation.cacheReadTokenCount,
						cacheWriteTokens: observation.cacheWriteTokenCount,
						fallbackReason,
						failureReason:
							observation.result.status === "unavailable"
								? (observation.result.unavailableDetail ?? observation.result.unavailableReason)
								: undefined,
						transportErrorCode: observation.transportErrorCode,
					});
					await options.observeAttempt?.(observation);
				},
			},
		);
		if (
			request.abortSignal?.aborted ||
			(result.status === "unavailable" && result.unavailableReason === "execution_cancelled")
		)
			return cancelled();
		if (isPreferred) {
			await lockedFileSystem
				.withLock({ path: recoveryPath }, async () => {
					const persisted = await readProviderRecoveryState(recoveryPath);
					// 取锁与读盘都可能等待；取消后不得新增冷却、清除冷却或覆盖原有失败历史。
					if (request.abortSignal?.aborted) return;
					const nowMs = now();
					const cutoff = nowMs - 7 * 24 * 60 * 60 * 1000;
					let pruned = false;
					for (const [key, entry] of Object.entries(persisted)) {
						const lastRelevantAt = Math.max(
							entry.cooldownUntilEpochMs,
							entry.lastFailure?.occurredAtEpochMs ?? 0,
						);
						if (lastRelevantAt < cutoff) {
							delete persisted[key];
							pruned = true;
						}
					}
					const recoveryKey = `${providerId}:${configurationFingerprint}`;
					const prior = recoveryForConfiguration(persisted, providerId, configurationFingerprint);
					if (result.status === "completed") {
						if (prior?.cooldownUntilEpochMs) {
							persisted[recoveryKey] = { ...prior, cooldownUntilEpochMs: 0 };
							if (persisted[providerId] === prior) delete persisted[providerId];
						} else if (!pruned) return;
					} else
						persisted[recoveryKey] = {
							configurationFingerprint,
							cooldownUntilEpochMs: hasFallback ? nowMs + TASK_ASSISTANCE_PREFERRED_PROVIDER_COOLDOWN_MS : 0,
							lastFailure: {
								occurredAtEpochMs: nowMs,
								operationId: request.operationId,
								stage: request.stage,
								reason: result.unavailableDetail ?? result.unavailableReason,
							},
						};
					await lockedFileSystem.writeJsonFileAtomic(recoveryPath, persisted, { lock: null });
				})
				.catch(() =>
					appendDiagnosticEventToRotatingJsonlJournal("task-assistance-routing", {
						event: "provider_recovery_state_write_failed",
						...baseAttempt,
					}),
				);
		}
		if (request.abortSignal?.aborted) return cancelled();
		if (result.status === "completed") return { ...result, attempts };
		fallbackReason = `${providerId}:${result.unavailableDetail ?? result.unavailableReason}`;
		lastResult = result;
	}
	return { ...lastResult, attempts };
}
