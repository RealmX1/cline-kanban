import { z } from "zod";

const count = z.number().int().nonnegative();
export const trainNodeSchema = z.enum([
	"checkout",
	"typecheck",
	"web:typecheck",
	"lint",
	"web:test",
	"root-tests",
	"precommit-safe",
	"runtime-integration-parallel",
	"runtime-integration-serial",
	"packaged-browser-acceptance",
	"concluding",
	"triage",
	"publication",
]);
export type TrainNode = z.infer<typeof trainNodeSchema>;
export const trainEventSchema = z.object({
	node: trainNodeSchema,
	state: z.enum(["waiting", "running", "passed", "failed", "skipped", "reused", "aborted"]),
	at: count,
});
export type TrainEvent = z.infer<typeof trainEventSchema>;
const trainGateState = z.enum(["active", "queued"]);
export type TrainGateState = z.infer<typeof trainGateState>;
export const trainActivitySchema = z.object({
	workspaceId: z.string(),
	runId: z.string().regex(/^[\w.-]{1,128}$/),
	target: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
	started: count,
	ended: count.nullable(),
	status: z.enum(["running", "stalled", "already_green", "passed", "failed", "aborted"]),
	gateState: trainGateState.optional(),
	nodes: z
		.array(
			z.object({
				node: trainNodeSchema,
				state: trainEventSchema.shape.state.or(z.enum(["pending", "unknown"])),
				durationMs: count.nullable(),
			}),
		)
		.max(32),
	events: z.array(trainEventSchema).max(512),
	failures: count,
});
export type TrainActivity = z.infer<typeof trainActivitySchema>;
export const fullTestActivitySchema = z.object({
	runId: z.string().regex(/^[a-f0-9-]{16,64}$/),
	pool: z.enum(["heavy-test", "medium-test", "light-test", "typecheck"]),
	suite: z.enum(["root", "web", "incremental"]),
	stage: trainNodeSchema.or(z.literal("packaged")),
	since: count,
	position: count.positive().nullable(),
	task: z
		.object({ workspaceId: z.string(), taskId: z.string(), createdAt: count, title: z.string().max(240).optional() })
		.nullable(),
});
export type FullTestActivity = z.infer<typeof fullTestActivitySchema>;
export const deviceActivityQuerySchema = z.object({
	view: z.enum(["summary", "detail", "history"]),
	page: count.max(10000).default(0),
});
export type DeviceActivityQuery = z.infer<typeof deviceActivityQuerySchema>;
export const deviceActivitySchema = z.object({
	sampledAt: count,
	resources: z
		.object({
			sampledAtEpochMs: count,
			cpuUsagePercent: z.number().min(0).max(100).nullable(),
			memory: z.object({ usedBytes: count, totalBytes: count.positive() }).nullable(),
			disk: z.object({ availableBytes: count }).nullable(),
		})
		.nullable(),
	projectCount: count.optional(),
	active: count,
	queued: count,
	// 旧端没有列车占槽观测，缺失时不可按零处理。
	trainGate: z.object({ active: count, queued: count, unmatchedActive: count }).optional(),
	incomplete: z.boolean(),
	tests: z.array(fullTestActivitySchema),
	trains: z.array(trainActivitySchema),
	more: z.boolean(),
	trainIncomplete: z.boolean(),
});
export type DeviceActivity = z.infer<typeof deviceActivitySchema>;
export const deviceActivityResultSchema = z.object({
	status: z.enum(["available", "unavailable", "unsupported", "access_denied"]),
	data: deviceActivitySchema.nullable(),
});
export type DeviceActivityResult = z.infer<typeof deviceActivityResultSchema>;
