import { z } from "zod";
import { runtimeCreationResolvedSettingsSchema } from "./api-contract";

const verifiedTaskCreationSourceRequestReferenceSchema = z.object({
	kind: z.enum(["codex_native_turn_input", "independent_task_form_input"]),
	sourceReference: z.string().min(1),
});

export const taskCreationSourceRequestReferenceSchema = z.union([
	verifiedTaskCreationSourceRequestReferenceSchema,
	z.object({ kind: z.literal("codex_native_tool_call"), sourceReference: z.string().min(1) }),
]);

export const taskCreationSourceRequestSchema = verifiedTaskCreationSourceRequestReferenceSchema.extend({
	text: z.string(),
});

const codexTaskCreationSourceSchema = z.object({
	nativeSessionId: z.string(),
	transcriptPath: z.string(),
	toolCallId: z.string(),
	byteOffset: z.number().int().nonnegative(),
	observedAtMs: z.number(),
});
export type CodexTaskCreationSource = z.infer<typeof codexTaskCreationSourceSchema>;

// 账本中的创建快照。正文只在本机显式查询原文时返回。
export const taskCreationRecordSchema = z.object({
	resolvedStartupSettings: runtimeCreationResolvedSettingsSchema.optional(),
	sourceRequest: taskCreationSourceRequestSchema.optional(),
	codexSource: codexTaskCreationSourceSchema.optional(),
});

export type TaskCreationRecord = z.infer<typeof taskCreationRecordSchema>;
export type TaskCreationSourceRequest = z.infer<typeof taskCreationSourceRequestSchema>;
