import { z } from "zod";
import { runtimeProjectSummarySchema } from "./api-contract";
import { pairedPeerKanbanInstanceSummarySchema } from "./peer-kanban-instance-access-contract";

// 聚合方看到的「某个已配对实例上有哪些项目」。项目 ID 一律是带实例限定的 ID。
// 对端离线或拒绝访问时不报错：给出原因，并附上上次成功读取的结果与读取时间，由界面和 CLI 标成旧数据。

export const peerKanbanInstanceReachabilitySchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("reachable") }),
	z.object({
		status: z.enum(["unreachable", "access_denied", "peer_reported_error"]),
		message: z.string(),
	}),
]);
export type PeerKanbanInstanceReachability = z.infer<typeof peerKanbanInstanceReachabilitySchema>;

export const peerKanbanInstanceProjectCatalogSchema = z.object({
	peer: pairedPeerKanbanInstanceSummarySchema,
	reachability: peerKanbanInstanceReachabilitySchema,
	// 最近一次从该实例成功读到项目目录的时间；从未成功过为 null。
	lastSuccessfulReadAtEpochMs: z.number().nullable(),
	// true：projects 来自上次成功读取的落盘快照，不是这次读到的。
	projectsAreFromLastSuccessfulRead: z.boolean(),
	projects: z.array(runtimeProjectSummarySchema),
});
export type PeerKanbanInstanceProjectCatalog = z.infer<typeof peerKanbanInstanceProjectCatalogSchema>;

export const peerKanbanInstanceProjectCatalogsResponseSchema = z.object({
	catalogs: z.array(peerKanbanInstanceProjectCatalogSchema),
});
