import { z } from "zod";
import { ASSERTED_INTER_WORK_UNIT_REFERENCE_RELATION_KINDS } from "./inter-work-unit-asserted-relation-kind-registry-contract";
import { RECORDED_INTER_WORK_UNIT_RELATION_KINDS } from "./inter-work-unit-recorded-relation-projection-contract";
import { persistentKanbanInstanceIdSchema } from "./peer-kanban-instance-access-contract";

const name = z.string().trim().min(1).max(48);
const id = z.string().min(1).max(128);
export const taskTopicSchema = z.object({
	id,
	name,
	goal: z.string().max(160),
	representativeKeys: z.array(z.string()).max(3),
	renamed: z.boolean(),
});
export const topicEdgeSchema = z.object({
	id: z.string(),
	source: z.string(),
	target: z.string(),
	kind: z.enum([...RECORDED_INTER_WORK_UNIT_RELATION_KINDS, ...ASSERTED_INTER_WORK_UNIT_REFERENCE_RELATION_KINDS]),
	symmetric: z.boolean(),
});
export const topicAddressSchema = z.object({
	instanceId: persistentKanbanInstanceIdSchema,
	workspaceId: z
		.string()
		.min(1)
		.refine((value) => !value.includes("~")),
	taskId: z.string().min(1),
	createdAt: z.number().int().nonnegative(),
});
export const topicMaterialSchema = topicAddressSchema.extend({
	originalWorkspaceId: z.string().min(1),
	aliases: z.array(z.string()).optional(),
	title: z.string().max(256),
	summary: z.string().max(120),
	project: z.string().max(128),
	claim: z.object({ id: z.string(), side: z.enum(["released", "active"]), other: topicAddressSchema }).optional(),
});
export const topicSourceSchema = z.object({
	unavailableWorkspaces: z.array(z.string()).optional(),
	cards: z.array(topicMaterialSchema),
	edges: z.array(topicEdgeSchema),
});
export const taskTopicMembershipSchema = topicAddressSchema.extend({
	key: z.string(),
	primary: z.string().nullable(),
	secondary: z.array(z.string()).max(2),
	source: z.enum(["local", "ai", "manual"]),
	reason: z.string().max(160),
});
export const taskTopicSnapshotSchema = z.object({
	revision: z.number().int(),
	updatedAt: z.number(),
	topics: z.array(taskTopicSchema),
	members: z.array(taskTopicMembershipSchema),
	edges: z.array(topicEdgeSchema),
	enabled: z.boolean(),
	paused: z.boolean(),
	pending: z.number(),
	warning: z.string().nullable(),
});
export const topicCorrectionSchema = z.object({
	requestId: z.string().uuid(),
	revision: z.number().int().nonnegative(),
	change: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("rename"), topicId: id, name }),
		z.object({ kind: z.literal("create"), key: z.string(), name }),
		z.object({ kind: z.literal("move"), key: z.string(), topicId: id, secondary: z.array(id).max(2).optional() }),
		z.object({ kind: z.literal("exclude"), key: z.string() }),
		z.object({ kind: z.literal("restore"), key: z.string() }),
	]),
});
export const topicConfigurationSchema = z.object({
	host: persistentKanbanInstanceIdSchema.nullable(),
	participants: z.array(persistentKanbanInstanceIdSchema),
});
export const topicCommandSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("configure"), settings: topicConfigurationSchema }),
	z.object({ kind: z.enum(["enable", "pause", "resume", "recompute"]) }),
	z.object({ kind: z.literal("correct"), correction: topicCorrectionSchema }),
]);
export const topicViewSchema = taskTopicSnapshotSchema.extend({
	localId: persistentKanbanInstanceIdSchema,
	settings: topicConfigurationSchema,
	available: z.array(z.object({ id: persistentKanbanInstanceIdSchema, label: z.string() })),
	offline: z.boolean(),
	writable: z.boolean(),
	busy: z.boolean(),
});
export type TaskTopic = z.infer<typeof taskTopicSchema>;
export type TopicEdge = z.infer<typeof topicEdgeSchema>;
export type TopicAddress = z.infer<typeof topicAddressSchema>;
export type TopicMaterial = z.infer<typeof topicMaterialSchema>;
export type TopicSource = z.infer<typeof topicSourceSchema>;
export type TaskTopicMembership = z.infer<typeof taskTopicMembershipSchema>;
export type TaskTopicSnapshot = z.infer<typeof taskTopicSnapshotSchema>;
export type TopicCorrection = z.infer<typeof topicCorrectionSchema>;
export type TopicCommand = z.infer<typeof topicCommandSchema>;
export type TopicView = z.infer<typeof topicViewSchema>;
