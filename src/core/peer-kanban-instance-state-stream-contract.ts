import { z } from "zod";
import {
	runtimeProjectSummarySchema,
	runtimeProjectUnavailableReasonSchema,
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
		type: z.literal("peer_workspace_unavailable"),
		workspaceId: z.string().min(1),
		reason: runtimeProjectUnavailableReasonSchema,
		message: z.string(),
	}),
]);
export type PeerKanbanInstanceStateStreamServerMessage = z.infer<
	typeof peerKanbanInstanceStateStreamServerMessageSchema
>;
