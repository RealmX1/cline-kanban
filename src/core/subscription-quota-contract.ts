import { z } from "zod";

// 订阅配额速率预测可观测性契约（f5026）。
// 铁律：本契约面向 Kanban GUI、持独立能力令牌的编排侧与外部通知适配器；严禁并入 RuntimeTaskSessionSummary、
// RuntimeLiveTaskResourceUsageSnapshot 或任何 Working Agent 系统提示词/环境变量。

export const SUBSCRIPTION_QUOTA_PROVIDER_IDS = ["codex", "claude", "kimi", "antigravity"] as const;
export const subscriptionQuotaProviderIdSchema = z.enum(SUBSCRIPTION_QUOTA_PROVIDER_IDS);
export type SubscriptionQuotaProviderId = z.infer<typeof subscriptionQuotaProviderIdSchema>;

export const subscriptionQuotaVisibilityStateSchema = z.enum([
	"suppressed",
	"surfaced",
	"urgent",
	"urgent_reset_credit",
	"unavailable",
]);
export type SubscriptionQuotaVisibilityState = z.infer<typeof subscriptionQuotaVisibilityStateSchema>;

export const subscriptionQuotaWindowKindSchema = z.enum(["session_5h", "daily", "weekly", "monthly", "custom"]);
export type SubscriptionQuotaWindowKind = z.infer<typeof subscriptionQuotaWindowKindSchema>;

export const subscriptionQuotaWindowSnapshotSchema = z.object({
	windowId: z.string().min(1),
	label: z.string().min(1),
	kind: subscriptionQuotaWindowKindSchema,
	usedPercent: z.number().min(0).max(100),
	remainingPercent: z.number().min(0).max(100),
	windowMinutes: z.number().int().nonnegative(),
	resetsAtEpochMs: z.number().int().nonnegative().nullable(),
	resetDescription: z.string().nullable(),
});
export type SubscriptionQuotaWindowSnapshot = z.infer<typeof subscriptionQuotaWindowSnapshotSchema>;

export const subscriptionQuotaResetCreditUrgencyTierSchema = z.enum(["normal", "warn_24h", "urgent_6h", "critical_1h"]);
export type SubscriptionQuotaResetCreditUrgencyTier = z.infer<typeof subscriptionQuotaResetCreditUrgencyTierSchema>;

export const subscriptionQuotaResetCreditItemSchema = z.object({
	creditId: z.string().min(1),
	kind: z.enum(["full_reset", "partial_reset"]),
	scope: z.enum(["secondary", "top", "both"]),
	status: z.string().min(1),
	expiresAtEpochMs: z.number().int().nonnegative().nullable(),
	grantedAtEpochMs: z.number().int().nonnegative().nullable(),
	remainingMs: z.number().int().nullable(),
	urgencyTier: subscriptionQuotaResetCreditUrgencyTierSchema,
	// 硬不变式：系统绝不自动消耗任何重置券，仅提醒人工决定。
	redeemableByHumanOnly: z.literal(true),
});
export type SubscriptionQuotaResetCreditItem = z.infer<typeof subscriptionQuotaResetCreditItemSchema>;

export const subscriptionQuotaOverflowBalanceSchema = z.discriminatedUnion("unit", [
	z.object({
		unit: z.literal("currency"),
		enabled: z.boolean(),
		disabledReason: z.string().nullable(),
		resetsAtEpochMs: z.number().int().nonnegative().nullable(),
		balance: z.number().nullable(),
		currencyCode: z.string().min(1),
		spent: z.number().nullable(),
		spendLimit: z.number().nullable(),
		spentPercent: z.number().min(0).max(100).nullable(),
	}),
	z.object({
		unit: z.literal("credits"),
		enabled: z.boolean(),
		disabledReason: z.string().nullable(),
		resetsAtEpochMs: z.number().int().nonnegative().nullable(),
		balance: z.number(),
		unlimited: z.boolean(),
	}),
]);
export type SubscriptionQuotaOverflowBalance = z.infer<typeof subscriptionQuotaOverflowBalanceSchema>;

export const subscriptionQuotaFailureKindSchema = z.enum([
	"missing_credentials",
	"stale_token",
	"delegated_refresh_required",
	"keychain_unavailable",
	"missing_scope",
	"no_subscription",
	"network",
	"server",
	"parse",
	"rate_limited",
	"cli_unavailable",
	"usage_unavailable",
	"unknown",
]);
export type SubscriptionQuotaFailureKind = z.infer<typeof subscriptionQuotaFailureKindSchema>;

export const subscriptionQuotaSourceKindSchema = z.enum([
	"passive_transcript",
	"statusline_stdin",
	"active_rpc",
	"active_cli",
	"active_http",
	"peer_replicated",
]);
export type SubscriptionQuotaSourceKind = z.infer<typeof subscriptionQuotaSourceKindSchema>;

export const subscriptionQuotaCalibrationStatusSchema = z.enum([
	"calibrated",
	"prior_uncalibrated",
	"single_window_fallback",
	"unavailable",
]);
export type SubscriptionQuotaCalibrationStatus = z.infer<typeof subscriptionQuotaCalibrationStatusSchema>;

export const subscriptionQuotaTriggerReasonSchema = z.enum([
	"top_slower_than_secondary_cap",
	"reset_credit_expiring",
	"single_window_fallback",
]);
export type SubscriptionQuotaTriggerReason = z.infer<typeof subscriptionQuotaTriggerReasonSchema>;

export const subscriptionQuotaPaceConfidenceSchema = z.enum(["normal", "low", "insufficient_window"]);
export type SubscriptionQuotaPaceConfidence = z.infer<typeof subscriptionQuotaPaceConfidenceSchema>;

export const subscriptionQuotaPoolDetailSchema = z.object({
	gating: z.object({
		slackRatioRho: z.number().nonnegative().nullable(),
		remainingSecondaryCombinedTopShare: z.number().nonnegative().nullable(),
		remainingTopShare: z.number().min(0).max(1).nullable(),
		kOn: z.number().min(1.5).max(2.0),
		kOff: z.number().min(1.5).max(3.0),
		minRemainingTopRatio: z.number().min(0).max(1),
		alphaSec: z.number().positive().max(1).nullable(),
		alphaSampleCount: z.number().int().nonnegative(),
		calibrationStatus: subscriptionQuotaCalibrationStatusSchema,
		triggerReasons: z.array(subscriptionQuotaTriggerReasonSchema),
	}),
	topWindow: subscriptionQuotaWindowSnapshotSchema.nullable(),
	secondaryWindow: subscriptionQuotaWindowSnapshotSchema.nullable(),
	intermediateWindows: z.array(subscriptionQuotaWindowSnapshotSchema),
	paces: z.object({
		currentSessionTopPercentPerHour: z.number().nonnegative().nullable(),
		currentSessionSecondaryPercentPerHour: z.number().nonnegative().nullable(),
		sessionPaceConfidence: subscriptionQuotaPaceConfidenceSchema,
		rollingShortSecondaryPercentPerHour: z.number().nonnegative().nullable(),
		rollingLongTopPercentPerHour: z.number().nonnegative().nullable(),
	}),
	forecasts: z.object({
		expectedSecondaryUsagePercentAtReset: z.object({
			bySessionPace: z.number().min(0).max(100).nullable(),
			byRollingPace: z.number().min(0).max(100).nullable(),
		}),
		expectedTopUsagePercentAtResetByRollingPace: z.number().min(0).max(100).nullable(),
		expectedTopUnburnedWastePercentAtReset: z.number().min(0).max(100).nullable(),
		estimatedMsToSecondaryCapBySessionPace: z.number().nonnegative().nullable(),
		estimatedMsToSecondaryCapByRollingPace: z.number().nonnegative().nullable(),
	}),
	resetCredits: z.array(subscriptionQuotaResetCreditItemSchema),
	overflowBalance: subscriptionQuotaOverflowBalanceSchema.nullable(),
	provenance: z.object({
		sampledAtEpochMs: z.number().int().nonnegative(),
		stalenessMs: z.number().int().nonnegative(),
		isStale: z.boolean(),
		sourceKind: subscriptionQuotaSourceKindSchema,
		samplingInstanceId: z.string().min(1),
	}),
});
export type SubscriptionQuotaPoolDetail = z.infer<typeof subscriptionQuotaPoolDetailSchema>;

export const subscriptionQuotaPoolProjectionSchema = z.object({
	poolId: z.string().min(1),
	poolLabel: z.string().min(1),
	visibilityState: subscriptionQuotaVisibilityStateSchema,
	// 在默认门控投影下，当 visibilityState === "suppressed" 或 "unavailable" 时省略 detail（零数字泄漏）。
	detail: subscriptionQuotaPoolDetailSchema.optional(),
	unavailableReason: z.string().nullable().optional(),
	failureKind: subscriptionQuotaFailureKindSchema.nullable().optional(),
});
export type SubscriptionQuotaPoolProjection = z.infer<typeof subscriptionQuotaPoolProjectionSchema>;

export const subscriptionQuotaAccountProjectionSchema = z.object({
	providerId: subscriptionQuotaProviderIdSchema,
	accountFingerprint: z.string().min(8),
	planTierLabel: z.string().nullable(),
	visibilityState: subscriptionQuotaVisibilityStateSchema,
	pools: z.array(subscriptionQuotaPoolProjectionSchema),
	updatedAtEpochMs: z.number().int().nonnegative(),
	samplingInstanceId: z.string().min(1),
	isLocalPollerLeader: z.boolean(),
});
export type SubscriptionQuotaAccountProjection = z.infer<typeof subscriptionQuotaAccountProjectionSchema>;

export const subscriptionQuotaForecastSnapshotSchema = z.object({
	generatedAtEpochMs: z.number().int().nonnegative(),
	mode: z.enum(["gated", "diagnostics_raw"]),
	anySurfaced: z.boolean(),
	highestVisibilityState: subscriptionQuotaVisibilityStateSchema,
	accounts: z.array(subscriptionQuotaAccountProjectionSchema),
});
export type SubscriptionQuotaForecastSnapshot = z.infer<typeof subscriptionQuotaForecastSnapshotSchema>;

export const subscriptionQuotaObserverSettingsSchema = z.object({
	enabled: z.boolean().default(true),
	defaultKOn: z.number().min(1.5).max(2.0).default(1.75),
	hysteresisDelta: z.number().min(0.05).max(0.5).default(0.2),
	minRemainingTopRatio: z.number().min(0).max(0.5).default(0.05),
	activationHoldMs: z
		.number()
		.int()
		.nonnegative()
		.default(5 * 60_000),
	deactivationHoldMs: z
		.number()
		.int()
		.nonnegative()
		.default(15 * 60_000),
	urgentSlackRatioThreshold: z.number().min(0.8).max(1.5).default(1.15),
	providerKOnOverrides: z
		.object({
			codex: z.number().min(1.5).max(2.0).optional(),
			claude: z.number().min(1.5).max(2.0).optional(),
			kimi: z.number().min(1.5).max(2.0).optional(),
			antigravity: z.number().min(1.5).max(2.0).optional(),
		})
		.default({}),
	resetCreditBypassEnabled: z.boolean().default(true),
	resetCreditWarnHours: z.number().positive().default(24),
	resetCreditUrgentHours: z.number().positive().default(6),
	resetCreditCriticalHours: z.number().positive().default(1),
	singleWindowFallbackEnabled: z.boolean().default(true),
	showSuppressedRawInGuiDiagnostics: z.boolean().default(false),
});
export type SubscriptionQuotaObserverSettings = z.infer<typeof subscriptionQuotaObserverSettingsSchema>;

export const subscriptionQuotaNotificationChannelKindSchema = z.enum([
	"discord_webhook",
	"slack_webhook",
	"generic_webhook",
]);
export type SubscriptionQuotaNotificationChannelKind = z.infer<typeof subscriptionQuotaNotificationChannelKindSchema>;

export const subscriptionQuotaNotificationChannelInputSchema = z.object({
	id: z.string().min(1).max(64).optional(),
	name: z.string().trim().min(1).max(80),
	kind: subscriptionQuotaNotificationChannelKindSchema,
	enabled: z.boolean().default(true),
	webhookUrl: z.string().url(),
	cooldownMs: z
		.number()
		.int()
		.min(60_000)
		.max(86_400_000)
		.default(15 * 60_000),
});
export type SubscriptionQuotaNotificationChannelInput = z.infer<typeof subscriptionQuotaNotificationChannelInputSchema>;

// 返回给前端的安全投影：屏蔽 Webhook URL 中的密钥路径段。
export const subscriptionQuotaNotificationChannelRedactedSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	kind: subscriptionQuotaNotificationChannelKindSchema,
	enabled: z.boolean(),
	redactedWebhookUrl: z.string().min(1),
	cooldownMs: z.number().int().nonnegative(),
	lastDeliveredAtEpochMs: z.number().int().nonnegative().nullable(),
	lastError: z.string().nullable(),
});
export type SubscriptionQuotaNotificationChannelRedacted = z.infer<
	typeof subscriptionQuotaNotificationChannelRedactedSchema
>;

export const subscriptionQuotaRawPoolObservationSchema = z.object({
	poolId: z.string().min(1),
	poolLabel: z.string().min(1),
	topWindow: subscriptionQuotaWindowSnapshotSchema.nullable(),
	secondaryWindow: subscriptionQuotaWindowSnapshotSchema.nullable(),
	intermediateWindows: z.array(subscriptionQuotaWindowSnapshotSchema).default([]),
	resetCredits: z.array(subscriptionQuotaResetCreditItemSchema).default([]),
	// F09：区分上游响应权威声明了重置券列表（含明确 0 张）vs 未返回该字段（被动日志/精简 RPC 省略）。
	resetCreditsAuthoritativelyReported: z.boolean().optional(),
	overflowBalance: subscriptionQuotaOverflowBalanceSchema.nullable().default(null),
	status: z.enum(["ok", "error", "unavailable"]),
	error: z.string().nullable().default(null),
	failureKind: subscriptionQuotaFailureKindSchema.nullable().default(null),
	retryAtEpochMs: z.number().int().nonnegative().nullable().default(null),
	// R9：池级独立采样时间戳（局部更新如 Claude statusline 只刷新 default 池，绝不把旧 fable 池年龄归零）。
	sampledAtEpochMs: z.number().int().nonnegative().optional(),
});
export type SubscriptionQuotaRawPoolObservation = z.infer<typeof subscriptionQuotaRawPoolObservationSchema>;

export const subscriptionQuotaRawAccountObservationSchema = z.object({
	providerId: subscriptionQuotaProviderIdSchema,
	accountFingerprint: z.string().min(8),
	planTierLabel: z.string().nullable().default(null),
	sampledAtEpochMs: z.number().int().nonnegative(),
	sourceKind: subscriptionQuotaSourceKindSchema,
	samplingInstanceId: z.string().min(1),
	// R9：显式标明是否为局部快照（如 statusline_stdin / passive_rollout），跨设备复制后仍保持局部语义，避免删除其他池。
	isPartialSnapshot: z.boolean().optional(),
	pools: z.array(subscriptionQuotaRawPoolObservationSchema),
});
export type SubscriptionQuotaRawAccountObservation = z.infer<typeof subscriptionQuotaRawAccountObservationSchema>;

export const subscriptionQuotaPeerReplicationResponseSchema = z.object({
	instanceId: z.string().min(1),
	generatedAtEpochMs: z.number().int().nonnegative(),
	observations: z.array(subscriptionQuotaRawAccountObservationSchema),
	knownCredentialFingerprints: z.array(
		z.object({
			providerId: subscriptionQuotaProviderIdSchema,
			accountFingerprint: z.string().min(8),
		}),
	),
});
export type SubscriptionQuotaPeerReplicationResponse = z.infer<typeof subscriptionQuotaPeerReplicationResponseSchema>;

export const claudeStatusLineRateLimitsIngestInputSchema = z.object({
	configDir: z.string().trim().min(1).nullable().optional(),
	fiveHour: z
		.object({
			usedPercentage: z.number().min(0).max(100),
			resetsAtEpochMs: z.number().int().nonnegative().nullable().optional(),
		})
		.nullable()
		.optional(),
	sevenDay: z
		.object({
			usedPercentage: z.number().min(0).max(100),
			resetsAtEpochMs: z.number().int().nonnegative().nullable().optional(),
		})
		.nullable()
		.optional(),
	sampledAtEpochMs: z.number().int().nonnegative().optional(),
});
export type ClaudeStatusLineRateLimitsIngestInput = z.infer<typeof claudeStatusLineRateLimitsIngestInputSchema>;

export const KANBAN_QUOTA_OBSERVER_CAPABILITY_TOKEN_HEADER_NAME = "x-kanban-quota-observer-token" as const;
