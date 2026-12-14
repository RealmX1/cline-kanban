import { z } from "zod";
import {
	runtimeLiveTaskResourceUsageSnapshotSchema,
	runtimeProjectSummarySchema,
	runtimeProjectUnavailableReasonSchema,
	runtimeQueuedTaskPromptDeliveryProjectionsByTaskIdSchema,
	runtimeStateEntityUpdateSchema,
	runtimeTaskSessionSummarySchema,
	runtimeWorkspaceStateResponseSchema,
} from "./api-contract";
import { peerKanbanInstanceOwningAdvertisedAccessSchema } from "./peer-kanban-instance-project-catalog-contract";

// 跨实例对端状态流 WebSocket 契约（/api/peer-state/ws）。
// 沿用跨实例协议 v1：旧版所属实例不认识该路径会返回 404，来访实例自动回退到 HTTP 轮询。
// 所属实例通过此通道只读推送本机项目目录与已订阅项目的看板/会话增量，绝不改变所属实例的 activeWorkspace，
// 也不再转推第三台实例的项目。

export const PEER_KANBAN_INSTANCE_STATE_STREAM_PATH = "/api/peer-state/ws";

export const peerKanbanInstanceStateStreamClientMessageSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("subscribe_workspaces"),
		workspaceIds: z.array(z.string().min(1)).max(200),
	}),
	z.object({
		type: z.literal("request_workspace_snapshot"),
		workspaceId: z.string().min(1),
	}),
]);
export type PeerKanbanInstanceStateStreamClientMessage = z.infer<
	typeof peerKanbanInstanceStateStreamClientMessageSchema
>;

export const peerKanbanInstanceStateStreamServerMessageSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("peer_stream_hello"),
		runtimeGenerationId: z.string().min(1),
		owningInstanceAdvertisedAccess: peerKanbanInstanceOwningAdvertisedAccessSchema,
	}),
	z.object({
		type: z.literal("peer_projects_updated"),
		projects: z.array(runtimeProjectSummarySchema),
		owningInstanceAdvertisedAccess: peerKanbanInstanceOwningAdvertisedAccessSchema,
	}),
	z.object({
		type: z.literal("peer_workspace_snapshot"),
		workspaceId: z.string().min(1),
		sequenceNumber: z.number().int().nonnegative(),
		workspaceState: runtimeWorkspaceStateResponseSchema,
	}),
	z.object({
		type: z.literal("peer_workspace_delta"),
		workspaceId: z.string().min(1),
		previousSequenceNumber: z.number().int().nonnegative(),
		sequenceNumber: z.number().int().positive(),
		update: runtimeStateEntityUpdateSchema,
	}),
	z.object({
		type: z.literal("peer_task_sessions_updated"),
		workspaceId: z.string().min(1),
		summaries: z.array(runtimeTaskSessionSummarySchema),
	}),
	z.object({
		type: z.literal("peer_task_resource_usage_snapshots_updated"),
		workspaceId: z.string().min(1),
		snapshots: z.array(runtimeLiveTaskResourceUsageSnapshotSchema),
	}),
	z.object({
		type: z.literal("peer_queued_task_prompt_deliveries_updated"),
		workspaceId: z.string().min(1),
		projectedEntriesByTaskId: runtimeQueuedTaskPromptDeliveryProjectionsByTaskIdSchema,
	}),
	// 实例级未读交棒红点快照（握手连接后发送一次全实例非空项目映射）与单项目增量更新（不限于 subscribedWorkspaceIds，
	// 使统一看板所有项目视图无需切入远端项目即可实时展示/同步熄灭未读红点）。
	z.object({
		type: z.literal("peer_unread_handoff_tasks_snapshot"),
		unreadTaskIdsByWorkspaceId: z.record(z.string().min(1), z.array(z.string().min(1))),
	}),
	z.object({
		type: z.literal("peer_unread_handoff_tasks_updated"),
		workspaceId: z.string().min(1),
		unreadTaskIds: z.array(z.string().min(1)),
	}),
	z.object({
		type: z.literal("peer_workspace_unavailable"),
		workspaceId: z.string().min(1),
		reason: runtimeProjectUnavailableReasonSchema,
		message: z.string(),
	}),
]);
export type PeerKanbanInstanceStateStreamServerMessage = z.infer<
	typeof peerKanbanInstanceStateStreamServerMessageSchema
>;
