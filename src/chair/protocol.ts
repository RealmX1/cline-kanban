import { z } from "zod";
export const CHAIR_SCHEMA_VERSION = 1;
const key = z.string().trim().min(1).max(128);
const envelope = z
	.object({
		version: z.literal(CHAIR_SCHEMA_VERSION),
		operationId: z.string().uuid(),
		delegationId: z.string().uuid(),
		workspaceId: key,
	})
	.strict();
const task = envelope.extend({ taskId: key, createdAt: z.number().int().nonnegative() });
export const chairRequest = z.discriminatedUnion("kind", [
	envelope.extend({
		kind: z.literal("create"),
		title: z.string().trim().min(1).max(80),
		prompt: z.string().trim().min(1).max(32000),
		startInPlanMode: z.boolean(),
		baseRef: key,
		modelId: key,
		permission: z.enum(["ask_for_every_tool_use", "auto_approve_file_edits_only"]),
	}),
	task.extend({ kind: z.literal("register"), references: z.array(key).min(1).max(32) }),
	task.extend({ kind: z.literal("start") }),
	task.extend({ kind: z.literal("send"), text: z.string().trim().min(1).max(32000) }),
]);
export type ChairRequest = z.infer<typeof chairRequest>;
export const receipt = z
	.object({
		taskId: key,
		createdAt: z.number().int().nonnegative(),
		result: z.enum(["created", "registered", "started", "queued"]),
		references: z.array(key).optional(),
		deliveryId: z.string().optional(),
	})
	.strict();
export type ChairReceipt = z.infer<typeof receipt>;
