import { z } from "zod";

// 面向配对实例的展示数据。只允许可枚举的原因和受限标识符，不传播路径、日志、AI 原文或凭证。
export const mainlineTestTrainWarningSchema = z.object({
	baseRef: z
		.string()
		.max(120)
		.regex(/^[\p{L}\p{N}_.-][\p{L}\p{N}_./-]*$/u),
	platformKey: z
		.string()
		.max(80)
		.regex(/^[a-zA-Z0-9_.-]+$/),
	targetCommit: z
		.string()
		.regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
		.optional(),
	reason: z.enum(["fallback", "persistent_failure", "environment_blocked", "stalled", "integrity"]),
	sinceMs: z.number().int().nonnegative(),
	nextRetryAtMs: z.number().int().nonnegative().optional(),
	inFlight: z.number().int().nonnegative().optional(),
	severity: z.enum(["info", "warning", "error", "critical"]).optional(),
});
export type MainlineTestTrainWarning = z.infer<typeof mainlineTestTrainWarningSchema>;
