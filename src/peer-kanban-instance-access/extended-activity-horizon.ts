import pLimit from "p-limit";
import {
	type RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonRequest as Request,
	type RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse as Response,
	runtimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponseSchema,
} from "../core/api-contract";
import {
	buildPeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
} from "./paired-peer-kanban-instance-store";
import { checkPairedPeerKanbanInstanceRecord } from "./peer-kanban-instance-access-local-administration";
import { getPeerKanbanInstanceConfigurationGeneration } from "./peer-kanban-instance-active-endpoint-registry";
import { createPeerKanbanInstanceIngressTrpcClient } from "./peer-kanban-instance-ingress-outbound-client";
import { getPeerKanbanInstanceLastReadWorkspaceBoardStore } from "./peer-kanban-instance-last-read-workspace-board-store";

const limit = pLimit(4);
export async function extendHistoryWithPeerEntries(local: Response, request: Request): Promise<Response> {
	const idsByPeer = new Map<string, Set<string>>();
	for (const id of request.remoteWorkspaceIds ?? []) {
		const parts = parsePeerKanbanInstanceQualifiedWorkspaceId(id);
		if (!parts) continue;
		const ids = idsByPeer.get(parts.persistentKanbanInstanceId) ?? new Set<string>();
		ids.add(parts.workspaceId);
		idsByPeer.set(parts.persistentKanbanInstanceId, ids);
	}
	let incomplete = false;
	const unavailable = () => {
		incomplete = true;
		return [];
	};
	const additional = await Promise.all(
		[...idsByPeer].map(([id, ids]) =>
			limit(async () => {
				const boardStore = getPeerKanbanInstanceLastReadWorkspaceBoardStore();
				const generation = boardStore.currentPurgeGenerationOfPeer(id),
					config = getPeerKanbanInstanceConfigurationGeneration(id);
				const valid = () =>
					generation === boardStore.currentPurgeGenerationOfPeer(id) &&
					config === getPeerKanbanInstanceConfigurationGeneration(id);
				const record = await findPairedPeerKanbanInstanceRecordWithAccessToken(id);
				if (!record || !valid()) return unavailable();
				const check = await checkPairedPeerKanbanInstanceRecord(record, {
					requestTimeoutMs: 2500,
					shouldObserveAccessTokenRejection: valid,
				});
				if (
					!valid() ||
					!check.reachable ||
					check.compatibility !== "compatible" ||
					check.handshake.owningPersistentKanbanInstanceId !== id ||
					check.handshake.grantId !== record.grantId
				)
					return unavailable();
				const client = createPeerKanbanInstanceIngressTrpcClient(
					{ ...buildOutboundEndpointFromPairedPeerRecord(record), shouldObserveAccessTokenRejection: valid },
					{ requestTimeoutMs: 7000 },
				);
				const result = runtimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponseSchema.parse(
					await client.projects.listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon.query({
						activityHorizon: request.activityHorizon,
						omitsEntriesWithinBroadcastActivityScope: request.omitsEntriesWithinBroadcastActivityScope,
						workspaceIds: [...ids],
					}),
				);
				if (!valid() || result.activityHorizonMs !== local.activityHorizonMs) return unavailable();
				return result.projects
					.filter((p) => ids.has(p.workspaceId))
					.map((p) => ({
						...p,
						workspaceId: buildPeerKanbanInstanceQualifiedWorkspaceId({
							persistentKanbanInstanceId: id,
							workspaceId: p.workspaceId,
						}),
					}));
			}).catch(unavailable),
		),
	);
	return { ...local, ...(incomplete ? { incomplete } : {}), projects: [...local.projects, ...additional.flat()] };
}
