import { z } from "zod";

export const cockpitSectionSchema = z.enum([
	"pending",
	"held",
	"notice",
	"handled",
	"review",
	"decisions",
	"materials",
	"conflicts",
]);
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
	conflictId: key.optional(),
	eventAt: z.number().optional(),
	occurrenceId: key,
	revision: key,
	handlingVersion: key,
	section: cockpitSectionSchema,
	source: z.enum([
		"native",
		"monitor",
		"review",
		"decision",
		"patrol",
		"handback",
		"deployment",
		"verification",
		"conflict",
	]),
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
	unacknowledgedConflicts: z.number().optional(),
	version: key,
	counts: z.object({
		pending: z.number(),
		held: z.number(),
		notice: z.number(),
		handled: z.number(),
		review: z.number(),
		decisions: z.number(),
		materials: z.number(),
		conflicts: z.number(),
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

const point = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict();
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
	operation.extend({ kind: z.literal("acceptAsIs") }).strict(),
	operation.extend({ kind: z.literal("resume") }).strict(),
	operation.extend({ kind: z.literal("cancelUnreceived") }).strict(),
	operation
		.extend({
			kind: z.literal("comment"),
			expectedHandlingVersion: key.optional(),
			text: z.string().min(1).max(12000),
			partId: key.optional(),
			parentId: key.optional(),
			point: point.optional(),
			historical: z.literal(true).optional(),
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
	kind: z.enum(["answer", "comment", "hold", "reschedule", "resume", "acceptAsIs", "cancelUnreceived"]),
	channel: z.enum(["cockpit", "conversation"]),
	recordedAt: z.number(),
	seenStatus: z.string().optional(),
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
	point: point.optional(),
	occurrenceId: key.optional(),
	seenStatus: z.string().optional(),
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

// 原件只能从生产方登记的不可变引用读取。客户端不提供文件名、命令或 URL。
const refId = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,159}$/);
const timestamp = z.number().int().nonnegative().max(8640000000000000);
const scope = z.object({ workspaceId: refId, taskId: refId, taskCreatedAt: timestamp }).strict();
const revisionFields = { operationId: refId, expectedRevision: key.nullable(), instanceId: refId };
const materialPart = z
	.object({
		partId: refId,
		label: z.string().min(1).max(64),
		text: z.string().min(1).max(2000),
		original: z
			.object({
				kind: z.enum(["text", "png"]),
				sourceId: refId,
				version: refId,
				sha256: z.string().regex(/^[a-f0-9]{64}$/),
			})
			.strict()
			.optional(),
	})
	.strict();
export const cockpitMaterialSchema = z
	.object({
		...revisionFields,
		...scope.shape,
		producer: z.enum(["handback", "deployment"]),
		candidate: z.string().regex(/^[a-f0-9]{40}$/),
		deploymentId: z.string().uuid().optional(),
		receiptId: refId,
		eventAt: timestamp,
		state: z.enum(["candidate", "confirmed", "revoked"]),
		conclusion: z.string().min(1).max(400),
		risks: z.array(z.string().min(1).max(300)).max(10),
		untested: z.array(z.string().min(1).max(300)).max(10),
		parts: z.array(materialPart).min(1).max(32),
	})
	.strict()
	.refine(
		(m) =>
			(m.producer === "deployment") === !!m.deploymentId &&
			new Set(m.parts.map((p) => p.partId)).size === m.parts.length,
	);
export type CockpitMaterial = z.infer<typeof cockpitMaterialSchema>;
export const cockpitConflictSchema = z
	.object({
		...revisionFields,
		conflictId: refId,
		branch: refId,
		decisionReference: z.string().regex(/^D-[a-z0-9]{4}@[1-9]\d*$/),
		quoteIndex: z.number().int().nonnegative(),
		from: timestamp,
		to: timestamp,
		timeZone: key.refine((zone) => {
			try {
				new Intl.DateTimeFormat("zh-CN", { timeZone: zone });
				return true;
			} catch {
				return false;
			}
		}),
		basis: z.string().min(1).max(400),
		category: z.enum(["assignment", "direction"]),
		judgment: z.string().min(1).max(400),
		reason: z.string().min(1).max(1000),
		confidence: z.enum(["确定", "多半", "拿不准"]),
		correction: z.string().min(1).max(400).optional(),
		delegations: z
			.array(scope.extend({ sourceId: refId, version: refId }).strict())
			.min(1)
			.max(200),
	})
	.strict()
	.refine((c) => c.from < c.to && (c.category !== "assignment" || !!c.correction));
export type CockpitConflict = z.infer<typeof cockpitConflictSchema>;
export const cockpitConflictTargetSchema = z
	.object({ conflictId: refId, revision: key.optional(), partId: key.optional() })
	.strict();
export type CockpitConflictTarget = z.infer<typeof cockpitConflictTargetSchema>;
export const cockpitRegistrationSchema = z.object({
	itemId: key,
	occurrenceId: key,
	revision: key,
	conflictId: refId.optional(),
});
export type CockpitRegistration = z.infer<typeof cockpitRegistrationSchema>;
export const cockpitOriginalRequestSchema = z
	.object({ itemId: key, occurrenceId: key, revision: key, partId: key })
	.strict();
export type CockpitOriginalRequest = z.infer<typeof cockpitOriginalRequestSchema>;
export const cockpitOriginalSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("text"), text: z.string() }),
	z.object({ kind: z.literal("png"), base64: z.string() }),
	z.object({
		kind: z.literal("unavailable"),
		reason: z.enum(["unconnected", "missing", "expired", "forbidden", "unavailable"]),
	}),
]);
export type CockpitOriginal = z.infer<typeof cockpitOriginalSchema>;
