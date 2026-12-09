import { z } from "zod";
import { runtimeAgentIdSchema } from "./api-contract";

// Harness 跨设备迁移便携性分级契约（L0–L4）：
// 纯数据/宿主无关定义，供本机迁移引擎、Task Capsule v1、Wave 2b（Antigravity/Kimi 适配器与独立会话备份）
// 及 Wave 3（四维验收与异常收件箱）共用。
//
// - L0: 不可迁移 / 已退役（如 cline），执行与续接必须显式拒绝。
// - L1: 仅交接摘要（fallback handover material，如 Progress / Plan / 最后回复），迁移后新建会话。
// - L2: 只读历史（导出/导入单会话只读转录供文档阅读器浏览 + 交接摘要，不承诺原生 CLI 续接，如 Kimi L1/L2）。
// - L3: 完整原生续接（单会话精准导出、冲突安全导入、路径重映射与原生 --resume / resume，如 Codex L3、Antigravity L3）。
// - L4: 双向全保真（在 L3 基础上含文件历史/rewind 备份或伴生目录与 Canonical Plan 双向保真，如 Claude L4、Antigravity L4）。

export const harnessPortabilityTierSchema = z.enum(["L0", "L1", "L2", "L3", "L4"]);
export type HarnessPortabilityTier = z.infer<typeof harnessPortabilityTierSchema>;

export const harnessStorageIsolationScopeSchema = z.enum([
	"none",
	"handover_summary_only",
	"single_session_read_only_transcript",
	"single_session_jsonl_and_companion_dir",
	"single_session_rollout_and_sqlite_family",
	"single_session_sqlite_and_companion_dir",
]);
export type HarnessStorageIsolationScope = z.infer<typeof harnessStorageIsolationScopeSchema>;

export const harnessPortabilityCapabilitiesSchema = z
	.object({
		tier: harnessPortabilityTierSchema,
		isolationScope: harnessStorageIsolationScopeSchema,
		supportsNativeResume: z.boolean(),
		supportsReadOnlyTranscriptImport: z.boolean(),
		supportsFileHistoryTransfer: z.boolean(),
		supportsCanonicalPlanDualWrite: z.boolean(),
		supportsWorktreeAbsentReadOnlyImport: z.boolean(),
		supportsPrefixFastForwardMerge: z.boolean(),
		supportsOnlineConsistentSnapshot: z.boolean(),
		supportsStandaloneLocalSessionEnumeration: z.boolean(),
		// 当 tier 为 L0 / L1 / L2 时，面向 Wave 3 异常收件箱与用户的降级说明；L3 / L4 为 null。
		degradationSummaryForLowerTier: z.string().nullable(),
	})
	.strip();
export type HarnessPortabilityCapabilities = z.infer<typeof harnessPortabilityCapabilitiesSchema>;

export const harnessSessionContinuationExpectationSchema = z.enum(["native_resume", "native_fork", "fresh_session"]);
export type HarnessSessionContinuationExpectation = z.infer<typeof harnessSessionContinuationExpectationSchema>;

export const harnessSessionContinuationForecastSchema = z
	.object({
		taskConversationSessionId: z.string().min(1),
		role: z.enum(["main", "side"]),
		agentId: z.string().nullable(),
		portabilityTier: harnessPortabilityTierSchema,
		expectedContinuation: harnessSessionContinuationExpectationSchema,
		readOnlyHistoryPreserved: z.boolean().default(false),
		reason: z.string(),
		degradationSummary: z.string().nullable().default(null),
	})
	.strip();
export type HarnessSessionContinuationForecast = z.infer<typeof harnessSessionContinuationForecastSchema>;

export const harnessLocalNativeSessionDescriptorSchema = z
	.object({
		agentId: runtimeAgentIdSchema,
		nativeSessionId: z.string().min(1),
		workingDirectoryPath: z.string().nullable(),
		updatedAtEpochMs: z.number().int().nonnegative().nullable(),
		transcriptFilePaths: z.array(z.string()),
		companionDirectoryPaths: z.array(z.string()).default([]),
	})
	.strip();
export type HarnessLocalNativeSessionDescriptor = z.infer<typeof harnessLocalNativeSessionDescriptorSchema>;
