import { z } from "zod";
export const CHAIR_SCHEMA_VERSION = 2;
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
		reference: key,
		title: z.string().trim().min(1).max(80),
		prompt: z.string().trim().min(1).max(32000),
		startInPlanMode: z.boolean(),
		baseRef: key,
		modelId: key,
		permission: z.enum(["ask_for_every_tool_use", "auto_approve_file_edits_only"]),
	}),
	task.extend({ kind: z.literal("register"), references: z.array(key).min(1).max(32) }),
	task.extend({ kind: z.literal("reissue"), from: key, to: key, prompt: z.string().trim().min(1).max(32000) }),
	task.extend({ kind: z.literal("start"), references: z.array(key).min(1) }),
	task.extend({ kind: z.literal("send"), references: z.array(key).min(1), text: z.string().trim().min(1).max(32000) }),
]);
export type ChairRequest = z.infer<typeof chairRequest>;
export const receipt = z
	.object({
		taskId: key,
		createdAt: z.number().int().nonnegative(),
		result: z.enum(["created", "registered", "started", "queued", "reissued"]),
		references: z.array(key).optional(),
		deliveryId: z.string().optional(),
	})
	.strict();
export type ChairReceipt = z.infer<typeof receipt>;

// 浏览器能引用会话类型。端口中只保留对话服务需要的投影，不使网页经类型导入运行时队列和授权库。
export type Reading = { kind: "issue" | "revise" | "withdraw"; quote: string } | { kind: "clarify" | "unrelated" };
interface InputProjection {
	id: string;
	selectionId?: string;
	expected: string | null;
	reference?: string;
	result: string;
	checked?: number;
}
export interface LocalPort {
	bind(
		id: string,
		task: { workspaceId: string; taskId: string; taskCreatedAt: number },
		reference: string,
	): Promise<void>;
	subject(reference: string): Promise<string>;
	reconcileInputs(persisted: Set<string>): Promise<void>;
	patrol(id?: string): Promise<unknown>;
	reserve(id: string, text: string, expected: string | null, received: number): Promise<void>;
	read(): Promise<{ inputs: InputProjection[] }>;
	apply(id: string, text: string, reading: Reading, device: string): Promise<string | undefined>;
	resolveInput(priorId: string, by: string): Promise<void>;
	status(): Promise<{ state: { inputs: InputProjection[] }; lines: string[]; open: unknown[] }>;
}
