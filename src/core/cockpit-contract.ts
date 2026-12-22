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
	// 只看这次提交时的本人证据，不能根据当前实例的身份消除提示。
	missingInstanceId: z.literal(true).optional(),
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
	generation: z.string(),
	projects: z.array(z.string()),
});
export type CockpitList = z.infer<typeof cockpitListSchema>;

const operation = z.object({
	requestId: z.string().uuid(),
	itemId: key,
	occurrenceId: key,
	expectedRevision: key,
	expectedHandlingVersion: key,
	questionId: key.optional(),
	channel: z.enum(["cockpit", "conversation"]),
});
const revisit = operation.extend({ revisitAt: z.number().int().positive(), timeZone: z.string().min(1).max(100) });
const response = z
	.object({
		decisionQuestionId: z.string().min(1),
		selectedOptionIds: z.array(z.string().min(1)).max(100),
		freeformText: z.string().max(32000).nullable(),
	})
	.strict();
export const cockpitHandleSchema = z.discriminatedUnion("kind", [
	operation
		.extend({ kind: z.literal("answer"), questionId: key, orderedQuestionAnswers: z.array(response).min(1).max(100) })
		.strict(),
	revisit.extend({ kind: z.literal("hold") }).strict(),
	revisit.extend({ kind: z.literal("reschedule") }).strict(),
	operation.extend({ kind: z.literal("resume") }).strict(),
	operation.extend({ kind: z.literal("cancelUnreceived") }).strict(),
	operation
		.extend({
			kind: z.literal("comment"),
			expectedHandlingVersion: key.optional(),
			text: z.string().min(1).max(12000),
			partId: key.optional(),
			parentId: key.optional(),
		})
		.strict(),
]);
export type CockpitAction = z.infer<typeof cockpitHandleSchema>;
export const cockpitResultRequestSchema = operation.pick({ itemId: true, requestId: true }).strict();
export const cockpitReceiptSchema = z.object({
	missingInstanceId: z.literal(true).optional(),
	recordId: key,
	requestId: key,
	itemId: key,
	occurrenceId: key,
	revision: key,
	handlingVersion: key,
	kind: z.enum(["answer", "comment", "hold", "reschedule", "resume", "cancelUnreceived"]),
	channel: z.enum(["cockpit", "conversation"]),
	recordedAt: z.number(),
	result: z.enum(["recorded", "superseded", "cancelled"]),
	deliveryOutcome: cockpitDeliverySchema,
});
export type CockpitReceipt = z.infer<typeof cockpitReceiptSchema>;
// 私有本人操作证据。只对外返回上面的回执。不能从客户端接受 actor 或已展开的选项原文。
export const cockpitEvidenceSchema = z.object({
	receipt: cockpitReceiptSchema,
	action: cockpitHandleSchema,
	actor: z.object({ sessionId: key, instanceId: z.string().nullable(), kind: z.literal("browser") }),
	question: z.string().nullable(),
	answers: z.array(
		z.object({
			question: z.string(),
			options: z.array(z.object({ optionId: z.string(), label: z.string() })),
			labels: z.array(z.string()),
			text: z.string().nullable(),
		}),
	),
});
export type CockpitEvidence = z.infer<typeof cockpitEvidenceSchema>;
export const cockpitCommentSchema = z.object({
	missingInstanceId: z.literal(true).optional(),
	recordId: key,
	partId: key.nullable(),
	parentId: key.nullable(),
	text: z.string(),
	recordedAt: z.number(),
	revision: key,
});
export const cockpitDraftSchema = cockpitTargetSchema
	.extend({
		orderedQuestionAnswers: z.array(response).max(100),
		answerDraftEditVersion: z.number().int().nonnegative(),
	})
	.strict();
export type CockpitDraft = z.infer<typeof cockpitDraftSchema>;
