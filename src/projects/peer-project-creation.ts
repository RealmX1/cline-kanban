import { buildPeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { type CreationRequest, type CreationResult, projectCreationResult } from "../core/project-creation";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	performPeerKanbanInstanceIngressHandshakeAsAccessor,
	resolvePeerKanbanInstanceCompatibility,
} from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import {
	getPeerKanbanInstanceConfigurationGeneration,
	triggerForceRecheckPeerKanbanInstance,
} from "../peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import { createPeerKanbanInstanceIngressTrpcClient } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";

export async function forwardProjectCreation(
	owner: string,
	request: CreationRequest,
	session: string,
): Promise<CreationResult> {
	const fail = (message: string): CreationResult => ({ kind: "failure", message, canRegisterLocal: false });
	const generation = getPeerKanbanInstanceConfigurationGeneration(owner);
	const current = () => generation === getPeerKanbanInstanceConfigurationGeneration(owner);
	try {
		const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(owner);
		if (!peer) return fail("目标设备尚未配对。");
		const endpoint = {
			...buildOutboundEndpointFromPairedPeerRecord(peer),
			shouldObserveAccessTokenRejection: current,
		};
		const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(endpoint, {
			requestTimeoutMs: 10000,
		});
		if (
			!current() ||
			handshake.owningPersistentKanbanInstanceId !== owner ||
			handshake.grantId !== peer.grantId ||
			handshake.grantedPermissionLevel !== "act_as_user"
		)
			return fail("请核对目标设备和「视同本人」授权。");
		if (resolvePeerKanbanInstanceCompatibility(handshake) !== "compatible" || !handshake.supportsProjectCreation)
			return fail("请升级目标设备的 Kanban 后重试。");
		const client = createPeerKanbanInstanceIngressTrpcClient(endpoint, {
			cockpitBrowserSession: session,
			requestTimeoutMs: request.action === "submit" ? 180000 : 50000,
		});
		const result = projectCreationResult.parse(await client.projects.serveCreation.mutate(request));
		if (!current()) return fail("配对发生变化，请核对目标设备上的项目。");
		if (result.kind !== "registered") return result;
		const projectId = buildPeerKanbanInstanceQualifiedWorkspaceId({
			persistentKanbanInstanceId: owner,
			workspaceId: result.projectId,
		});
		await triggerForceRecheckPeerKanbanInstance(owner).catch(() => false);
		return { kind: "registered", projectId };
	} catch {
		return request.action === "submit"
			? {
					kind: "failure",
					message: "结果尚未确认，请使用原请求重试。",
					canRegisterLocal: false,
				}
			: fail("无法连接目标设备，请检查连接、授权与版本。");
	}
}
