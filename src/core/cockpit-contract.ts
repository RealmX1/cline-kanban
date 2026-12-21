import { z } from "zod";

export const cockpitSectionSchema = z.enum(["pending", "held", "notice", "handled", "review"]);
export const cockpitDeliverySchema = z.enum(["not_applicable", "pending", "delivered", "not_delivered", "unknown"]);
export type CockpitDelivery = z.infer<typeof cockpitDeliverySchema>;
const key = z.string().min(1).max(160);
export const cockpitTargetSchema = z
	.object({ itemId: key, occurrenceId: key.optional(), revision: key.optional(), questionId: key.optional() })
	.strict();
export type CockpitTarget = z.infer<typeof cockpitTargetSchema>;
export const cockpitReadSchema = z
	.object({
		section: cockpitSectionSchema.optional(),
		around: key.optional(),
		refresh: z.boolean().optional(),
		workspaceId: z.string().max(256).optional(),
		offset: z.number().int().nonnegative().default(0),
		version: key.optional(),
	})
	.strict();
export type CockpitRead = z.input<typeof cockpitReadSchema>;

export const cockpitRowSchema = z.object({
	itemId: key,
	occurrenceId: key,
	revision: key,
	handlingVersion: key,
	section: cockpitSectionSchema,
	source: z.enum(["native", "monitor", "review"]),
	workspaceId: z.string().nullable(),
	taskId: z.string().nullable(),
	taskCreatedAt: z.number().nullable(),
	conversationSessionId: z.string().nullable(),
	headline: z.string(),
	waitingOn: z.string().nullable(),
	deliveryOutcome: cockpitDeliverySchema,
	detectedAt: z.number().nullable(),
	revisitAt: z.number().nullable(),
	href: z.string(),
});
export type CockpitRow = z.infer<typeof cockpitRowSchema>;
export const cockpitHealthSchema = z.object({
	source: z.string(),
	workspaceId: z.string().nullable(),
	status: z.enum(["ok", "unavailable", "partial", "uninitialized"]),
	observedAt: z.number().nullable(),
});
export type CockpitHealth = z.infer<typeof cockpitHealthSchema>;
export const cockpitSummarySchema = z.object({
	version: key,
	counts: z.object({
		pending: z.number(),
		held: z.number(),
		notice: z.number(),
		handled: z.number(),
		review: z.number(),
	}),
	complete: z.boolean(),
});
export const cockpitListSchema = cockpitSummarySchema.extend({
	rows: z.array(cockpitRowSchema),
	sources: z.array(cockpitHealthSchema),
	section: cockpitSectionSchema,
	offset: z.number(),
	nextOffset: z.number().nullable(),
	protocol: z.literal(1),
	projects: z.array(z.string()),
});
export type CockpitList = z.infer<typeof cockpitListSchema>;
