import { z } from "zod";
import { runtimeProjectSummarySchema } from "./api-contract";
import {
	pairedPeerKanbanInstanceSummarySchema,
	peerAdvertisedDefaultAgentIdWireSchema,
	peerAdvertisedInstalledAgentIdsWireSchema,
	peerKanbanInstanceAccessPermissionLevelSchema,
	peerKanbanInstanceReachabilityFailureReasonCodeSchema,
	peerKanbanInstanceTransportSecurityModeSchema,
} from "./peer-kanban-instance-access-contract";

// 聚合方看到的「某个已配对实例上有哪些项目」。项目 ID 一律是带实例限定的 ID。
// 对端离线或拒绝访问时不报错：给出原因，并附上上次成功读取的结果与读取时间，由界面和 CLI 标成旧数据。

export const peerKanbanInstanceReachabilitySchema = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("reachable"),
		activeEndpointId: z.string().nullable().optional(),
		activeBaseUrl: z.string().optional(),
		roundTripLatencyMs: z.number().nonnegative().optional(),
		transportSecurityMode: peerKanbanInstanceTransportSecurityModeSchema.optional(),
	}),
	z.object({
		status: z.enum(["unreachable", "access_denied", "peer_reported_error"]),
		failureReasonCode: peerKanbanInstanceReachabilityFailureReasonCodeSchema.optional(),
		testedEndpointId: z.string().nullable().optional(),
		testedBaseUrl: z.string().optional(),
		message: z.string(),
	}),
]);
export type PeerKanbanInstanceReachability = z.infer<typeof peerKanbanInstanceReachabilitySchema>;

export const peerKanbanInstanceOwningAdvertisedAccessSchema = z.object({
	grantedPermissionLevel: peerKanbanInstanceAccessPermissionLevelSchema,
	acceptsNewTasksFromPeerInstances: z.boolean(),
	releasesTasksToPeerInstances: z.boolean().default(false),
	acceptsPeerFileTransfers: z.boolean().default(false),
	peerProtocolVersionCompatible: z.boolean().default(true),
	supportsTaskVisualizationRead: z.boolean().optional(),
	supportsTaskWorkspaceFiles: z.boolean().optional(),
	supportsTaskInterruptionDetails: z.boolean().optional(),
	supportsTaskEvidenceSearch: z.boolean().optional(),
	supportsTaskSubtitle: z.boolean().optional(),
	supportsGitRepositoryInfo: z.boolean().optional(),
	supportsTaskEvidenceFilter: z.boolean().optional(),
	supportsTaskDeployment: z.boolean().optional(),
	// 所属实例当前全局默认 Agent 与已检测安装的可启动 Agent 列表（旧所属实例缺省时按未知处理；未知新 Agent ID 向前兼容降级）。
	defaultAgentId: peerAdvertisedDefaultAgentIdWireSchema,
	installedAgentIds: peerAdvertisedInstalledAgentIdsWireSchema,
});
export type PeerKanbanInstanceOwningAdvertisedAccess = z.infer<typeof peerKanbanInstanceOwningAdvertisedAccessSchema>;

export const peerKanbanInstanceProjectCatalogSchema = z.object({
	peer: pairedPeerKanbanInstanceSummarySchema,
	reachability: peerKanbanInstanceReachabilitySchema,
	// 最近一次从该实例成功读到项目目录的时间；从未成功过为 null。
	lastSuccessfulReadAtEpochMs: z.number().nullable(),
	// true：projects 来自上次成功读取的落盘快照，不是这次读到的。
	projectsAreFromLastSuccessfulRead: z.boolean(),
	// 这次读取时所属实例在握手里报的档位、「接收新任务」开关与协议号是否一致；握手没成功（或对端读不到）时为 null。
	// 协议号不一致时只能读目录：界面据此不让在它的项目里建卡，而不是等提交时才报错。
	owningInstanceAdvertisedAccess: peerKanbanInstanceOwningAdvertisedAccessSchema.nullable().default(null),
	projects: z.array(runtimeProjectSummarySchema),
});
export type PeerKanbanInstanceProjectCatalog = z.infer<typeof peerKanbanInstanceProjectCatalogSchema>;

export const peerKanbanInstanceProjectCatalogsResponseSchema = z.object({
	catalogs: z.array(peerKanbanInstanceProjectCatalogSchema),
});
