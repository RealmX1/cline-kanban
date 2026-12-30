import { z } from "zod";
import { persistentKanbanInstanceIdSchema } from "./peer-kanban-instance-access-contract";

const path = z
	.string()
	.min(1)
	.max(4096)
	.refine((value) => !/[\r\n\0]/u.test(value));
const folder = z
	.string()
	.trim()
	.min(1)
	.max(255)
	.refine((value) => !/[\\/\r\n\0]/u.test(value) && ![".", "..", ".git"].includes(value.toLowerCase()));
export const draft = z.discriminatedUnion("mode", [
	z.strictObject({ mode: z.literal("new"), parent: path, name: folder, github: z.boolean() }),
	z.strictObject({ mode: z.literal("path"), path }),
	z.strictObject({ mode: z.literal("clone"), parent: path, name: folder, url: z.string().trim().min(1).max(2048) }),
]);
export const projectCreationRequest = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("environment") }),
	z.strictObject({ action: z.literal("directories"), path, prefix: z.string().max(255).optional() }),
	z.strictObject({ action: z.literal("preview"), draft }),
	z.strictObject({
		action: z.literal("submit"),
		id: z.string().uuid(),
		initialize: z.boolean(),
		localOnly: z.boolean(),
	}),
]);
export const projectCreationInput = z.strictObject({
	owner: persistentKanbanInstanceIdSchema.nullable(),
	request: projectCreationRequest,
});
export type CreationRequest = z.infer<typeof projectCreationRequest>;
export type ProjectDraft = z.infer<typeof draft>;
export const projectCreationResult = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("environment"), parent: path, roots: z.array(path), login: z.string().nullable() }),
	z.object({ kind: z.literal("directories"), paths: z.array(path).max(200) }),
	z.object({
		kind: z.literal("preview"),
		id: z.string().uuid(),
		path,
		initialize: z.boolean(),
		existing: z.boolean().optional(),
		slug: z.string().nullable(),
	}),
	z.object({ kind: z.literal("registered"), projectId: z.string().min(1) }),
	z.object({
		kind: z.literal("failure"),
		message: z.string(),
		canRegisterLocal: z.boolean(),
	}),
]);
export type CreationResult = z.infer<typeof projectCreationResult>;
