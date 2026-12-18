import {
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

export async function fetchTaskVisualizationArtifacts(
	workspaceId: string,
	taskId: string,
	signal?: AbortSignal,
	capabilityConfirmed = false,
) {
	if (!capabilityConfirmed && looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)) {
		const target = parsePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
		const unavailable = (message: string, code: string) => Object.assign(new Error(message), { data: { code } });
		if (!target) throw unavailable("远端项目标识无效。", "BAD_REQUEST");
		// 独立查看页没有 App 的项目目录。用同一握手确认身份和可选能力，旧端不发送新查询。
		const { check } = await getRuntimeTrpcClient(null).peerInstanceAccess.checkPairedPeer.query(
			{ instance: target.persistentKanbanInstanceId },
			{ signal },
		);
		signal?.throwIfAborted();
		if (!check.reachable) {
			if (check.failureKind === "access_denied")
				throw unavailable("所属设备拒绝访问，授权可能已撤销，请重新配对。", "UNAUTHORIZED");
			if (check.failureKind === "peer_reported_error") {
				const message =
					check.failureReasonCode === "protocol_version_mismatch"
						? "跨实例协议版本不一致，请升级两端。"
						: check.failureReasonCode === "tls_certificate_mismatch"
							? "所属设备证书指纹不匹配，请核对配对配置。"
							: check.failureReasonCode === "tls_handshake_failed"
								? "所属设备安全连接失败，请核对证书与入口。"
								: "所属设备身份或入口不匹配，请核对配对配置。";
				throw unavailable(message, "PRECONDITION_FAILED");
			}
			throw unavailable("所属设备暂时不可达，请检查连接后重试。", "SERVICE_UNAVAILABLE");
		}
		if (check.compatibility !== "compatible") throw unavailable("跨实例协议版本不一致，请升级两端。", "CONFLICT");
		if (check.handshake.supportsTaskVisualizationRead !== true)
			throw unavailable("所属设备尚不支持跨实例可视化，请升级所属设备。", "METHOD_NOT_SUPPORTED");
	}
	return await getRuntimeTrpcClient(workspaceId).taskVisualizationArtifacts.list.query({ taskId }, { signal });
}

export async function fetchVisualizationRevisions(
	workspaceId: string,
	taskId: string,
	visualizationArtifactId: string,
	signal: AbortSignal,
) {
	return (
		await getRuntimeTrpcClient(workspaceId).taskVisualizationArtifacts.listRevisions.query(
			{ taskId, visualizationArtifactId },
			{ signal },
		)
	).revisions;
}

export async function prepareTaskVisualizationPreview(
	workspaceId: string,
	taskId: string,
	visualizationArtifactId: string,
	revisionId?: string,
	signal?: AbortSignal,
) {
	return await getRuntimeTrpcClient(workspaceId).taskVisualizationArtifacts.preparePreview.query(
		{ taskId, visualizationArtifactId, revisionId },
		{ signal },
	);
}
