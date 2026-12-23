import { z } from "zod";

/** 工作区策略、事件、操作与不可变报告共同使用的本机持久化版本。 */
export const SELF_REFLECTION_SCHEMA_VERSION = 1 as const;

const count = z.int().nonnegative();
const key = z.string().min(1).max(256);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);

export const reflectionConfigSchema = z
	.strictObject({
		mode: z.enum(["off", "observe", "pilot"]),
		maxCalls: count,
		maxColdInputTokens: count,
		allowSupplement: z.boolean(),
	})
	.refine((x) => x.mode !== "pilot" || (x.maxCalls > 0 && x.maxColdInputTokens > 0), {
		message: "试点须明确设置调用数与最坏冷读预算。",
	});
export type ReflectionConfig = z.infer<typeof reflectionConfigSchema>;

export const reflectionTriggerSchema = z.enum(["pre_compact", "handback", "before_cold"]);
export type ReflectionTrigger = z.infer<typeof reflectionTriggerSchema>;
export const reflectionStatusSchema = z.strictObject({
	revision: count,
	config: reflectionConfigSchema,
	changedAt: count,
	chargedCalls: count,
	chargedColdInputTokens: count,
	measuredCalls: count,
	measuredColdInputTokens: count,
	observations: count,
	eligiblePairs: count,
	sampledPairs: count,
	measuredPairs: count,
	frozenPairs: count,
	completePairs: count,
	reports: count,
	paused: z.array(z.strictObject({ profile: digest, reason: key, at: count })),
	recent: z.array(
		z.strictObject({
			id: digest,
			taskId: key,
			at: count,
			triggers: z.array(reflectionTriggerSchema),
			status: key,
			reason: key.nullable(),
			minimumCalls: count.nullable(),
			minimumColdInputTokens: count.nullable(),
		}),
	),
});
export type ReflectionStatus = z.infer<typeof reflectionStatusSchema>;

export const reflectionApprovalSchema = z.strictObject({
	id: z.uuid(),
	taskId: key,
	childId: key,
	command: z.string(),
	cwd: z.string(),
	environment: z.string().nullable(),
	reason: z.string().nullable(),
	expiresAt: count,
});
export type ReflectionApproval = z.infer<typeof reflectionApprovalSchema>;

export const reflectionSourceSchema = z.strictObject({
	workspaceId: key,
	taskId: key,
	taskCreatedAt: count,
	sessionId: key,
	incarnation: key,
	nativeSessionId: key,
	agent: z.enum(["codex", "claude", "antigravity"]),
	turnId: key,
	turnSequence: count,
	progress: digest,
	observedAt: count,
	coverage: z.enum(["current", "previous_complete"]),
	compaction: key.nullable(),
	pendingTools: count.nullable(),
	truncated: z.boolean(),
	influences: z.array(
		z.enum(["prior_instructions", "prior_reflection", "prior_experiment", "interrupted_tool", "unknown"]),
	),
	handback: z
		.strictObject({
			operationId: key,
			base: key,
			candidate: digest.or(z.string().regex(/^[0-9a-f]{40}$/u)),
			projected: z.literal(true).optional(),
		})
		.nullable(),
});
export type ReflectionSource = z.infer<typeof reflectionSourceSchema>;

// 管理侧的冻结原件含证据来源。首评方只读 createReflectionSignalReader 提供的三项字段。
export const reflectionReportSchema = z.strictObject({
	version: z.literal(SELF_REFLECTION_SCHEMA_VERSION),
	reportId: z.uuid(),
	sourceId: digest,
	source: reflectionSourceSchema,
	triggers: z.array(reflectionTriggerSchema),
	harnessVersion: key,
	model: key,
	evidence: key,
	frozenAt: count,
	warnings: z.array(z.enum(["missing_usage", "child_compacted", "limit_exceeded", "unverified_cache"])),
	text: z
		.string()
		.max(256 * 1024)
		.refine((value) => value.trim().length > 0),
	sha256: digest,
});
export type ReflectionReport = z.infer<typeof reflectionReportSchema>;
export const reflectionPageRequestSchema = z.strictObject({
	after: z.string().max(256).optional(),
	limit: z.int().min(1).max(50).default(10),
});
export const reflectionPageSchema = z.strictObject({
	version: z.literal(SELF_REFLECTION_SCHEMA_VERSION),
	items: z.array(reflectionReportSchema),
	cursor: z.string().nullable(),
	more: z.boolean(),
});
export type ReflectionPage = z.infer<typeof reflectionPageSchema>;
