import {
	type DeviceActivityQuery,
	type DeviceActivityResult,
	deviceActivitySchema,
} from "../core/device-activity-contract";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
} from "./paired-peer-kanban-instance-store";
import { checkPairedPeerKanbanInstanceRecord } from "./peer-kanban-instance-access-local-administration";
import { getPeerKanbanInstanceConfigurationGeneration } from "./peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
} from "./peer-kanban-instance-ingress-outbound-client";
import { getPeerKanbanInstanceLastReadWorkspaceBoardStore } from "./peer-kanban-instance-last-read-workspace-board-store";

export async function queryDeviceActivity(
	instanceId: string,
	grantId: string,
	query: DeviceActivityQuery,
): Promise<DeviceActivityResult> {
	const denied = { status: "access_denied", data: null } as const;
	const unavailable = { status: "unavailable", data: null } as const;
	const store = getPeerKanbanInstanceLastReadWorkspaceBoardStore();
	const generation = store.currentPurgeGenerationOfPeer(instanceId);
	const configuration = getPeerKanbanInstanceConfigurationGeneration(instanceId);
	const valid = () =>
		generation === store.currentPurgeGenerationOfPeer(instanceId) &&
		configuration === getPeerKanbanInstanceConfigurationGeneration(instanceId);
	try {
		const record = (await listPairedPeerKanbanInstanceRecordsWithAccessToken()).find(
			(item) => item.persistentKanbanInstanceId === instanceId && item.grantId === grantId,
		);
		if (!record || !valid()) return denied;
		const result = await checkPairedPeerKanbanInstanceRecord(record, {
			requestTimeoutMs: 2000,
			shouldObserveAccessTokenRejection: valid,
		});
		if (!valid()) return denied;
		if (!result.reachable) return result.failureKind === "access_denied" ? denied : unavailable;
		if (result.handshake.grantId !== grantId) return denied;
		if (result.compatibility !== "compatible" || !result.handshake.supportsDeviceActivity)
			return { status: "unsupported", data: null };
		const client = createPeerKanbanInstanceIngressTrpcClient(
			{ ...buildOutboundEndpointFromPairedPeerRecord(record), shouldObserveAccessTokenRejection: valid },
			{ requestTimeoutMs: 5000 },
		);
		const data = deviceActivitySchema.parse(await client.deviceActivityPeer.readLocal.query(query));
		return valid() ? { status: "available", data } : denied;
	} catch (error) {
		return !valid() || classifyPeerKanbanInstanceIngressRequestFailure(error).kind === "access_denied"
			? denied
			: unavailable;
	}
}
