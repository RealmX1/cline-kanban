import { z } from "zod";

export const DELEGATION_PATH = "/api/peer-delegation/v1";
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const requestSchema = z.strictObject({
	id: z.string().min(1).max(256),
	prompt: z
		.string()
		.min(1)
		.max(2 * 1024 * 1024),
	model: z
		.string()
		.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/[\]-]{0,199}$/)
		.optional(),
	nativeId: z.uuid().optional(),
	writable: z.boolean(),
});
export type RemoteRequest = z.infer<typeof requestSchema>;
export type Tool = (id: string, op: string, args: Record<string, unknown>) => Promise<string>;

export const fromOwner = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("discover") }),
	z.strictObject({ type: z.literal("recover"), id: requestSchema.shape.id }),
	z.strictObject({ type: z.literal("run"), request: requestSchema }),
	z.strictObject({ type: z.literal("reply"), id: z.uuid(), content: z.string(), failed: z.boolean() }),
]);
export const outcomeSchema = z.object({
	report: z.string().min(1),
	nativeId: z.uuid(),
	model: z.string().optional(),
	raw: z.string(),
});
export const fromExecutor = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("host"),
		host: z.object({
			agent: z.literal("claude"),
			available: z.boolean(),
			models: z.array(z.string()),
			reason: z.string().optional(),
		}),
	}),
	z.object({ type: z.literal("identity"), nativeId: z.uuid() }),
	z.object({
		type: z.literal("call"),
		id: z.uuid(),
		op: z.enum(["read", "search", "list", "diff", "write", "command"]),
		args: z.record(z.string(), z.unknown()),
	}),
	z.object({ type: z.literal("result"), outcome: outcomeSchema }),
	z.object({ type: z.literal("recovered"), id: requestSchema.shape.id, outcome: outcomeSchema }),
	z.object({ type: z.literal("failed"), message: z.string() }),
]);
