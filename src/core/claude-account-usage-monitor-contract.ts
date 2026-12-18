import { z } from "zod";

export const claudeAccountUsageMonitorSettingsSchema = z.object({
	enabled: z.boolean().default(true),
	pollIntervalMinutes: z.number().int().min(1).max(60).default(5),
	localActivityGraceWindowMinutes: z.number().int().min(1).max(30).default(5),
	minimumAlertDeltaPercent: z.number().min(0.1).max(20).default(0.5),
});
export type ClaudeAccountUsageMonitorSettings = z.infer<typeof claudeAccountUsageMonitorSettingsSchema>;

export const DEFAULT_CLAUDE_ACCOUNT_USAGE_MONITOR_SETTINGS: ClaudeAccountUsageMonitorSettings = {
	enabled: true,
	pollIntervalMinutes: 5,
	localActivityGraceWindowMinutes: 5,
	minimumAlertDeltaPercent: 0.5,
};

export const claudeAccountUsageMonitorSettingsPatchSchema = z.object({
	enabled: z.boolean().optional(),
	pollIntervalMinutes: z.number().int().min(1).max(60).optional(),
	localActivityGraceWindowMinutes: z.number().int().min(1).max(30).optional(),
	minimumAlertDeltaPercent: z.number().min(0.1).max(20).optional(),
});
export type ClaudeAccountUsageMonitorSettingsPatch = z.infer<typeof claudeAccountUsageMonitorSettingsPatchSchema>;

export const claudeAccountUsageWindowMetricSchema = z.object({
	utilizationPercent: z.number().min(0).max(100),
	isPrecise: z.boolean(),
	resetsAtIso: z.string().nullable(),
});
export type ClaudeAccountUsageWindowMetric = z.infer<typeof claudeAccountUsageWindowMetricSchema>;

export const claudeAccountUsageScopedWeeklyLimitSchema = z.object({
	scopeKey: z.string().min(1),
	scopeLabel: z.string().min(1),
	utilizationPercent: z.number().min(0).max(100),
	isPrecise: z.boolean(),
	resetsAtIso: z.string().nullable(),
});
export type ClaudeAccountUsageScopedWeeklyLimit = z.infer<typeof claudeAccountUsageScopedWeeklyLimitSchema>;

export const claudeAccountUsageBreakdownRowSchema = z.object({
	key: z.string().min(1),
	displayName: z.string().min(1),
	percentOfLimit: z.number().min(0),
	sharePercent: z.number().min(0),
});
export type ClaudeAccountUsageBreakdownRow = z.infer<typeof claudeAccountUsageBreakdownRowSchema>;

export const claudeAccountUsageExtraSpendSchema = z.object({
	enabled: z.boolean(),
	usedAmountMinor: z.number().nonnegative(),
	currency: z.string().nullable(),
	exponent: z.number().int().nonnegative().nullable(),
	percent: z.number().min(0).nullable(),
});
export type ClaudeAccountUsageExtraSpend = z.infer<typeof claudeAccountUsageExtraSpendSchema>;

export const claudeAccountUsageReadingSourceSchema = z.enum(["claude_json_cache", "pty_screen_fallback"]);
export type ClaudeAccountUsageReadingSource = z.infer<typeof claudeAccountUsageReadingSourceSchema>;

export const claudeAccountUsageReadingSchema = z.object({
	fetchedAtEpochMs: z.number().int().nonnegative(),
	source: claudeAccountUsageReadingSourceSchema,
	accountUuid: z.string().nullable(),
	emailAddress: z.string().nullable(),
	organizationName: z.string().nullable(),
	planTier: z.string().nullable(),
	fiveHour: claudeAccountUsageWindowMetricSchema.nullable(),
	sevenDay: claudeAccountUsageWindowMetricSchema.nullable(),
	scopedWeeklyLimits: z.array(claudeAccountUsageScopedWeeklyLimitSchema),
	sevenDayBreakdown: z.array(claudeAccountUsageBreakdownRowSchema),
	extraUsageSpend: claudeAccountUsageExtraSpendSchema.nullable(),
});
export type ClaudeAccountUsageReading = z.infer<typeof claudeAccountUsageReadingSchema>;

export const localClaudeActivityKanbanSessionEvidenceSchema = z.object({
	workspaceId: z.string(),
	taskId: z.string(),
	conversationSessionId: z.string(),
	observedAtEpochMs: z.number().int().nonnegative(),
	reason: z.enum(["active_agent_turn", "activity_observation_advanced"]),
});
export type LocalClaudeActivityKanbanSessionEvidence = z.infer<typeof localClaudeActivityKanbanSessionEvidenceSchema>;

export const localClaudeActivityTranscriptFileEvidenceSchema = z.object({
	filePath: z.string(),
	latestMessageAtEpochMs: z.number().int().nonnegative(),
	tokenDelta: z.number().int().nonnegative(),
});
export type LocalClaudeActivityTranscriptFileEvidence = z.infer<typeof localClaudeActivityTranscriptFileEvidenceSchema>;

export const localClaudeActivityEvidenceSchema = z.object({
	windowStartEpochMs: z.number().int().nonnegative(),
	windowEndEpochMs: z.number().int().nonnegative(),
	graceWindowMs: z.number().int().nonnegative(),
	hasLocalClaudeActivity: z.boolean(),
	kanbanActiveClaudeSessions: z.array(localClaudeActivityKanbanSessionEvidenceSchema),
	localTranscriptUsageFiles: z.array(localClaudeActivityTranscriptFileEvidenceSchema),
	nonProbeActiveClaudeProcessCount: z.number().int().nonnegative(),
	nonProbeIdleClaudeProcessCount: z.number().int().nonnegative(),
});
export type LocalClaudeActivityEvidence = z.infer<typeof localClaudeActivityEvidenceSchema>;

export const claudeAccountUsageSampleClassificationSchema = z.enum([
	"initial_baseline",
	"account_switched",
	"no_increase",
	"window_reset",
	"explained_local_activity",
	"explained_peer_activity",
	"unexplained_increase",
]);
export type ClaudeAccountUsageSampleClassification = z.infer<typeof claudeAccountUsageSampleClassificationSchema>;

export const claudeAccountUsageDimensionDeltaSchema = z.object({
	dimensionKey: z.string().min(1),
	dimensionLabel: z.string().min(1),
	unit: z.enum(["percent", "currency_minor"]),
	beforeValue: z.number(),
	afterValue: z.number(),
	deltaValue: z.number(),
	windowResetDetected: z.boolean(),
	currency: z.string().nullable().optional(),
	exponent: z.number().int().nonnegative().nullable().optional(),
});
export type ClaudeAccountUsageDimensionDelta = z.infer<typeof claudeAccountUsageDimensionDeltaSchema>;

export const claudeAccountUsageBreakdownDeltaSchema = z.object({
	key: z.string().min(1),
	displayName: z.string().min(1),
	beforePercentOfLimit: z.number(),
	afterPercentOfLimit: z.number(),
	deltaPercentOfLimit: z.number(),
});
export type ClaudeAccountUsageBreakdownDelta = z.infer<typeof claudeAccountUsageBreakdownDeltaSchema>;

export const claudeAccountUsageSampleRecordSchema = z.object({
	sampleId: z.string().min(1),
	sampledAtEpochMs: z.number().int().nonnegative(),
	classification: claudeAccountUsageSampleClassificationSchema,
	reading: claudeAccountUsageReadingSchema,
	dimensionDeltas: z.array(claudeAccountUsageDimensionDeltaSchema),
	localActivityEvidence: localClaudeActivityEvidenceSchema.nullable(),
	anomalyId: z.string().nullable(),
});
export type ClaudeAccountUsageSampleRecord = z.infer<typeof claudeAccountUsageSampleRecordSchema>;

// historical 只用于展示旧版纯 5 小时提醒，不代表用户已经确认或忽略。
export const claudeAccountUsageAnomalyStatusSchema = z.enum(["open", "acknowledged", "dismissed", "historical"]);
export type ClaudeAccountUsageAnomalyStatus = z.infer<typeof claudeAccountUsageAnomalyStatusSchema>;

export const claudeAccountUsageAnomalyRecordSchema = z.object({
	anomalyId: z.string().min(1),
	detectedAtEpochMs: z.number().int().nonnegative(),
	previousSampledAtEpochMs: z.number().int().nonnegative().nullable(),
	accountUuid: z.string().nullable(),
	emailAddress: z.string().nullable(),
	summaryText: z.string(),
	dimensionDeltas: z.array(claudeAccountUsageDimensionDeltaSchema),
	breakdownDeltas: z.array(claudeAccountUsageBreakdownDeltaSchema),
	previousReading: claudeAccountUsageReadingSchema.nullable(),
	currentReading: claudeAccountUsageReadingSchema,
	localActivityEvidence: localClaudeActivityEvidenceSchema,
	status: claudeAccountUsageAnomalyStatusSchema,
	acknowledgedAtEpochMs: z.number().int().nonnegative().nullable(),
	note: z.string().nullable(),
});
export type ClaudeAccountUsageAnomalyRecord = z.infer<typeof claudeAccountUsageAnomalyRecordSchema>;

export const claudeAccountUsageMonitorStatusSchema = z.enum([
	"disabled",
	"claude_unavailable",
	"starting_probe",
	"healthy",
	"rate_limited",
	"auth_required",
	"probe_error",
]);
export type ClaudeAccountUsageMonitorStatus = z.infer<typeof claudeAccountUsageMonitorStatusSchema>;

const weeklySharePercent = z.number().min(0).max(100);
const weeklyShareBounds = z.object({
	min: weeklySharePercent,
	max: weeklySharePercent.nullable(),
});

export const claudeSessionWeeklyShareSchema = z.union([
	z.object({
		kind: z.enum(["point", "range", "lower_bound"]),
		startEpochMs: z.number().int().nonnegative(),
		isPrecise: z.boolean(),
		ofUsedPercent: weeklyShareBounds.nullable(),
		ofLimitPercent: weeklyShareBounds,
	}),
	z.object({
		kind: z.literal("unavailable"),
		reason: z.enum(["unknown_window", "unknown_account", "account_changed", "usage_decreased", "missing_history"]),
	}),
]);
export type ClaudeSessionWeeklyShare = z.infer<typeof claudeSessionWeeklyShareSchema>;

export const runtimeClaudeAccountUsageMonitorSnapshotSchema = z.object({
	status: claudeAccountUsageMonitorStatusSchema,
	settings: claudeAccountUsageMonitorSettingsSchema,
	latestReading: claudeAccountUsageReadingSchema.nullable(),
	currentSessionWeeklyShare: claudeSessionWeeklyShareSchema.optional(),
	lastSampleClassification: claudeAccountUsageSampleClassificationSchema.nullable(),
	lastPollAttemptAtEpochMs: z.number().int().nonnegative().nullable(),
	lastSuccessfulPollAtEpochMs: z.number().int().nonnegative().nullable(),
	nextScheduledPollAtEpochMs: z.number().int().nonnegative().nullable(),
	backoffUntilEpochMs: z.number().int().nonnegative().nullable(),
	lastErrorMessage: z.string().nullable(),
	probePid: z.number().int().positive().nullable(),
	openAnomalyCount: z.number().int().nonnegative(),
	latestOpenAnomaly: claudeAccountUsageAnomalyRecordSchema.nullable(),
	updatedAtEpochMs: z.number().int().nonnegative(),
});
export type RuntimeClaudeAccountUsageMonitorSnapshot = z.infer<typeof runtimeClaudeAccountUsageMonitorSnapshotSchema>;

export const claudeAccountUsageMonitorListHistoryRequestSchema = z.object({
	sampleLimit: z.number().int().min(1).max(200).default(50),
	anomalyLimit: z.number().int().min(1).max(200).default(50),
	anomalyStatus: z.enum(["open", "all"]).default("all"),
});
export type ClaudeAccountUsageMonitorListHistoryRequest = z.infer<
	typeof claudeAccountUsageMonitorListHistoryRequestSchema
>;

export const claudeAccountUsageMonitorListHistoryResponseSchema = z.object({
	samples: z.array(claudeAccountUsageSampleRecordSchema),
	anomalies: z.array(claudeAccountUsageAnomalyRecordSchema),
});
export type ClaudeAccountUsageMonitorListHistoryResponse = z.infer<
	typeof claudeAccountUsageMonitorListHistoryResponseSchema
>;

export const claudeAccountUsageMonitorPollNowRequestSchema = z.object({
	force: z.boolean().optional(),
});
export type ClaudeAccountUsageMonitorPollNowRequest = z.infer<typeof claudeAccountUsageMonitorPollNowRequestSchema>;

export const claudeAccountUsageMonitorPollNowResponseSchema = z.object({
	outcome: z.enum(["polled", "cooldown_skipped", "disabled", "in_progress_coalesced", "failed"]),
	cooldownRemainingMs: z.number().int().nonnegative().nullable(),
	sample: claudeAccountUsageSampleRecordSchema.nullable(),
	anomaly: claudeAccountUsageAnomalyRecordSchema.nullable(),
	snapshot: runtimeClaudeAccountUsageMonitorSnapshotSchema,
});
export type ClaudeAccountUsageMonitorPollNowResponse = z.infer<typeof claudeAccountUsageMonitorPollNowResponseSchema>;

export const claudeAccountUsageMonitorAcknowledgeAnomalyRequestSchema = z.object({
	anomalyId: z.string().min(1),
	status: z.enum(["acknowledged", "dismissed"]).default("acknowledged"),
	note: z.string().max(500).optional(),
});
export type ClaudeAccountUsageMonitorAcknowledgeAnomalyRequest = z.infer<
	typeof claudeAccountUsageMonitorAcknowledgeAnomalyRequestSchema
>;

export const claudeAccountUsageMonitorAcknowledgeAnomalyResponseSchema = z.object({
	updated: z.boolean(),
	anomaly: claudeAccountUsageAnomalyRecordSchema.nullable(),
	snapshot: runtimeClaudeAccountUsageMonitorSnapshotSchema,
});
export type ClaudeAccountUsageMonitorAcknowledgeAnomalyResponse = z.infer<
	typeof claudeAccountUsageMonitorAcknowledgeAnomalyResponseSchema
>;

export const claudeAccountUsageMonitorAcknowledgeAllAnomaliesRequestSchema = z.object({
	status: z.enum(["acknowledged", "dismissed"]).default("acknowledged"),
	note: z.string().max(500).optional(),
});
export type ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesRequest = z.infer<
	typeof claudeAccountUsageMonitorAcknowledgeAllAnomaliesRequestSchema
>;

export const claudeAccountUsageMonitorAcknowledgeAllAnomaliesResponseSchema = z.object({
	updatedCount: z.number().int().nonnegative(),
	snapshot: runtimeClaudeAccountUsageMonitorSnapshotSchema,
});
export type ClaudeAccountUsageMonitorAcknowledgeAllAnomaliesResponse = z.infer<
	typeof claudeAccountUsageMonitorAcknowledgeAllAnomaliesResponseSchema
>;
