import { z } from "zod";
import {
	runtimeAgentIdSchema,
	runtimeBoardCardSchema,
	runtimeTaskAgentPermissionModeSchema,
	runtimeTaskAutoReviewModeSchema,
	runtimeTaskSubtitleSchema,
	runtimeTaskWorktreeModeSchema,
} from "./api-contract";
import { webUiBoardMutationInitiatorSchema } from "./kanban-web-ui-page-load-request-origin-nonce";

// 跨实例建卡：来访实例请求所属实例在它的某个项目的 Backlog 里新建任务。
// 有效设置（base ref、默认 agent、权限档等）由所属实例按它自己的仓库与配置解析——这些只在所属机器上解析得出来。
// 指向来访机器本地文件或本地会话的字段（prep 文件、复用原生会话、父会话）不在其列。

export const peerKanbanInstanceOriginatedBacklogTaskCreationRequestSchema = z.object({
	// 来访方为这一次建卡意图选定的稳定键。所属实例按「来源实例 + 键」去重：回执丢失后用同一个键重试只会得到同一张卡。
	idempotencyKey: z.string().min(8).max(200),
	// 10d58：浏览器的发起方标注（界面里点提交是用户手势）。只由来访实例的转发层在页面 nonce 校验通过后读取，
	// 细化成用户手势再转述；所属实例不采信它（nonce 不在所属实例解析）。
	boardMutationInitiatorOfNewBacklogTaskCard: webUiBoardMutationInitiatorSchema.optional(),
	requested: z.object({
		title: z.string().optional(),
		taskSubtitle: runtimeTaskSubtitleSchema.optional(),
		taskDescription: z.string().optional(),
		backlogTaskStartReadinessConditionsText: z.string().optional(),
		prompt: z.string().min(1),
		// 之后会成为 git 的位置参数：不接受形似选项的值。
		baseRef: z
			.string()
			.regex(/^[^-^\s][^\s]*$/u, "base ref 不能以 - 或 ^ 开头，也不能含空白")
			.max(255)
			.optional(),
		// 与本机建卡一致：必须显式选择，不从别处推断。
		startInPlanMode: z.boolean(),
		taskAgentPermissionMode: runtimeTaskAgentPermissionModeSchema.optional(),
		autoReviewEnabled: z.boolean().optional(),
		autoReviewMode: runtimeTaskAutoReviewModeSchema.optional(),
		agentId: runtimeAgentIdSchema.optional(),
		worktreeMode: runtimeTaskWorktreeModeSchema.optional(),
		modelId: z.string().optional(),
	}),
});
export type PeerKanbanInstanceOriginatedBacklogTaskCreationRequest = z.infer<
	typeof peerKanbanInstanceOriginatedBacklogTaskCreationRequestSchema
>;

export const peerKanbanInstanceOriginatedBacklogTaskCreationResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
	// 所属实例当前不接收其他实例的新任务（与访问权限相互独立的开关）。
	owningInstanceDoesNotAcceptNewTasks: z.boolean().optional(),
	idempotencyConflict: z.boolean().optional(),
	// true：这个键此前已经建过卡，本次没有新建，返回的是当时那张卡。
	createdByEarlierRequestWithSameIdempotencyKey: z.boolean().optional(),
	// 那张卡此后被删除时为 null；taskId 与创建代次仍然给出。
	createdBacklogTaskCard: runtimeBoardCardSchema.nullable().optional(),
	taskId: z.string().optional(),
	taskIncarnationCreatedAtEpochMs: z.number().optional(),
	// 所属实例解析出的有效设置、来源与提示，形状同本机 `task create` 的输出。
	resolvedSettings: z.unknown().optional(),
	resolvedSettingsFingerprint: z.string().optional(),
	warnings: z.array(z.unknown()).optional(),
	needsAttention: z.boolean().optional(),
});
export type PeerKanbanInstanceOriginatedBacklogTaskCreationResponse = z.infer<
	typeof peerKanbanInstanceOriginatedBacklogTaskCreationResponseSchema
>;

// 按原幂等键查一次建卡的结果（read 档）。
export const peerKanbanInstanceOriginatedBacklogTaskCreationStatusRequestSchema = z.object({
	idempotencyKey: z.string().min(8).max(200),
});
export const peerKanbanInstanceOriginatedBacklogTaskCreationStatusResponseSchema = z.discriminatedUnion("found", [
	z.object({ found: z.literal(false) }),
	z.object({
		found: z.literal(true),
		taskId: z.string(),
		taskIncarnationCreatedAtEpochMs: z.number().nullable(),
		// 那张卡此后被删除时为 null。
		createdBacklogTaskCard: runtimeBoardCardSchema.nullable(),
	}),
]);
export type PeerKanbanInstanceOriginatedBacklogTaskCreationStatusResponse = z.infer<
	typeof peerKanbanInstanceOriginatedBacklogTaskCreationStatusResponseSchema
>;
