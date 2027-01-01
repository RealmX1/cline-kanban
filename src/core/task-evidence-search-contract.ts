import { z } from "zod";

const taskFilterSchema = z.object({
	mode: z.enum(["only", "exclude"]),
	taskId: z.string().trim().min(1).max(128),
});

export const evidenceQuerySchema = z.object({
	query: z.string().trim().min(1).max(512),
	includeToolOutput: z.boolean().default(false),
	limit: z.number().int().positive().max(20).default(5),
	taskFilter: taskFilterSchema.optional(),
});

export const taskEvidenceSearchSchema = evidenceQuerySchema
	.extend({
		workspaceId: z.string().min(1).optional(),
		workspaceIds: z.array(z.string().min(1)).min(2).optional(),
		allProjects: z.boolean().default(false),
		// 仅用于统计时分开部署自检。不得影响授权、范围或检索结果，也不向其他实例转发。
		verificationRun: z.boolean().optional(),
	})
	.refine(
		(input) =>
			Number(input.allProjects) + Number(Boolean(input.workspaceId)) + Number(Boolean(input.workspaceIds)) === 1,
		"须选择一个项目、多个指定项目或全部项目",
	);

export const evidenceHitSchema = z.object({
	// 只投影作者类别。跨实例查询结果不附带投递回执和原生身份。
	author: z.enum(["human", "agent", "programmatic", "mixed", "unknown"]).optional(),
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
	reusedSessions: z.number().int().nonnegative().optional(),
	pendingSessions: z.number().int().nonnegative().optional(),
	gaps: z.array(z.string()),
	notices: z.array(z.string()).optional(),
});
export const evidenceResultSchema = z.object({
	scope: z.enum(["same_repository", "selected_projects", "all_projects"]),
	coverageStatus: z.enum(["complete", "partial", "unavailable"]),
	includeToolOutput: z.boolean(),
	taskFilter: taskFilterSchema.optional(),
	coverage: z.array(
		workspaceEvidenceSchema.omit({ hits: true }).extend({
			workspaceId: z.string(),
			project: z.string(),
			device: z.string(),
			searched: z.boolean(),
		}),
	),
	gaps: z.array(z.string()),
	hits: z.array(evidenceHitSchema.extend({ workspaceId: z.string() })),
});
export type EvidenceQuery = z.infer<typeof evidenceQuerySchema>;
export function matchesTaskFilter(id: string, filter: EvidenceQuery["taskFilter"]): boolean {
	return !filter || (filter.mode === "only" ? id === filter.taskId : id !== filter.taskId);
}
export type TaskEvidenceSearch = z.infer<typeof taskEvidenceSearchSchema>;
export type EvidenceHit = z.infer<typeof evidenceHitSchema>;
export type WorkspaceEvidence = z.infer<typeof workspaceEvidenceSchema>;
export type EvidenceResult = z.infer<typeof evidenceResultSchema>;
