import { z } from "zod";

export const evidenceQuerySchema = z.object({
	query: z.string().trim().min(1).max(512),
	includeToolOutput: z.boolean().default(false),
	limit: z.number().int().positive().max(20).default(5),
});

export const taskEvidenceSearchSchema = evidenceQuerySchema
	.extend({
		workspaceId: z.string().min(1).optional(),
		allProjects: z.boolean().default(false),
	})
	.refine((input) => input.allProjects !== Boolean(input.workspaceId), "须选择项目或全部项目");

export const evidenceHitSchema = z.object({
	taskId: z.string(),
	createdAt: z.number(),
	title: z.string(),
	sessionId: z.string().nullable(),
	messageId: z.string().nullable(),
	timestamp: z.number(),
	kind: z.enum([
		"overview",
		"decision",
		"user_prompt",
		"user_question",
		"user_question_answer",
		"agent_turn_final_response",
		"discussion",
		"plan",
		"rejection",
		"tool_output",
	]),
	excerpt: z.string(),
	exact: z.boolean(),
	score: z.number(),
});
export const workspaceEvidenceSchema = z.object({
	hits: z.array(evidenceHitSchema).max(20),
	cards: z.number(),
	sessions: z.number(),
	indexed: z.number(),
	gaps: z.array(z.string()),
});
export const evidenceResultSchema = z.object({
	scope: z.enum(["same_repository", "all_projects"]),
	includeToolOutput: z.boolean(),
	coverage: z.array(
		workspaceEvidenceSchema.omit({ hits: true }).extend({
			workspaceId: z.string(),
			project: z.string(),
			device: z.string(),
		}),
	),
	gaps: z.array(z.string()),
	hits: z.array(evidenceHitSchema.extend({ workspaceId: z.string() })),
});
export type EvidenceQuery = z.infer<typeof evidenceQuerySchema>;
export type TaskEvidenceSearch = z.infer<typeof taskEvidenceSearchSchema>;
export type EvidenceHit = z.infer<typeof evidenceHitSchema>;
export type WorkspaceEvidence = z.infer<typeof workspaceEvidenceSchema>;
export type EvidenceResult = z.infer<typeof evidenceResultSchema>;
