import { randomUUID } from "node:crypto";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../core/peer-kanban-instance-access-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	taskVisualizationPreparePreviewResponseSchema,
	taskVisualizationRelativePathSchema,
	taskVisualizationSelectArtifactRequestSchema,
} from "../core/task-visualization-artifact-contract";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { notePeerKanbanInstanceAccessTokenRejected } from "../peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import { buildPeerKanbanInstanceIngressAuthorizationHeaderValue } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { createPeerKanbanInstanceIngressFetch } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport";
import { taskVisualizationViewerRelativeUrl } from "./task-visualization-artifact-service";
import { visualizationResourceContentType } from "./task-visualization-artifact-store";
import { taskVisualizationPublicationMaximumFileSizeBytes } from "./task-visualization-publication-resource-limits";

export const PEER_VISUALIZATION_INGRESS = "/api/peer-task-visualization-content/";
export const PEER_VISUALIZATION_HEADER = "x-kanban-visualization-access";
export const VISUALIZATION_PROXY_PREFIX = "/api/task-visualization-content/peer/";
interface Preview {
	lifetime: AbortController;
	instanceId: string;
	grantId: string;
	pairedAt: number;
	workspaceId: string;
	capability: string;
	expiresAt: number;
	entry: string;
	confirmation: {
		workspaceId: string;
		taskId: string;
		visualizationArtifactId: string;
		revisionId: string;
		contentLoadConfirmationId: string;
	};
}

function encodePath(relativePath: string) {
	return relativePath.split("/").map(encodeURIComponent).join("/");
}

export class VisualizationReadFailure extends Error {
	constructor(readonly status: number) {
		super("远端可视化资源不可用。");
	}
}

// 每个 runtime 各自持有有界映射，无浏览器提供的上游地址、授权令牌或产物缓存。
export class PeerVisualizationContent {
	private readonly previews = new Map<string, Preview>();

	prepare(peer: PairedPeerKanbanInstanceRecordWithAccessToken, workspaceId: string, request: unknown, data: unknown) {
		const selected = taskVisualizationSelectArtifactRequestSchema.parse(request);
		const { artifact, taskAttribution, peerContentAccess, contentAccessExpiresAtMs } =
			taskVisualizationPreparePreviewResponseSchema.parse(data);
		const target = parsePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
		if (
			!target ||
			target.persistentKanbanInstanceId !== peer.persistentKanbanInstanceId ||
			artifact.workspaceId !== workspaceId ||
			taskAttribution.workspaceId !== workspaceId ||
			artifact.taskId !== selected.taskId ||
			taskAttribution.taskId !== selected.taskId ||
			artifact.visualizationArtifactId !== selected.visualizationArtifactId ||
			(selected.revisionId !== undefined && selected.revisionId !== artifact.revisionId) ||
			!peerContentAccess ||
			peerContentAccess.length > 4096 ||
			!/^[\w-]+\.[\w-]+$/u.test(peerContentAccess)
		) {
			throw new Error("所属实例返回的可视化预览信息无效。");
		}
		const now = Date.now();
		const expiresAt = Math.min(contentAccessExpiresAtMs, now + 24 * 60 * 60 * 1000);
		if (expiresAt <= now) throw new VisualizationReadFailure(410);
		for (const [id, item] of this.previews)
			if (item.expiresAt <= now || this.previews.size >= 2048) this.remove(id, item);
		const id = randomUUID();
		const contentLoadConfirmationId = randomUUID();
		this.previews.set(id, {
			lifetime: new AbortController(),
			instanceId: target.persistentKanbanInstanceId,
			grantId: peer.grantId,
			pairedAt: peer.addedAtEpochMs,
			workspaceId: target.workspaceId,
			capability: peerContentAccess,
			expiresAt,
			entry: artifact.entryHtmlRelativePath,
			confirmation: {
				workspaceId,
				taskId: artifact.taskId,
				visualizationArtifactId: artifact.visualizationArtifactId,
				revisionId: artifact.revisionId,
				contentLoadConfirmationId,
			},
		});
		return {
			artifact,
			taskAttribution,
			contentAccessExpiresAtMs: expiresAt,
			contentLoadConfirmationId,
			viewerRelativeUrl: taskVisualizationViewerRelativeUrl(artifact),
			contentRelativeUrl: `${VISUALIZATION_PROXY_PREFIX + id}/${encodePath(artifact.entryHtmlRelativePath)}`,
		};
	}

	private remove(id: string, item: Preview) {
		this.previews.delete(id);
		item.lifetime.abort();
	}

	forget(instanceId: string, keep?: { grantId: string; addedAtEpochMs: number }) {
		for (const [id, item] of this.previews)
			if (
				item.instanceId === instanceId &&
				(!keep || keep.grantId !== item.grantId || keep.addedAtEpochMs !== item.pairedAt)
			)
				this.remove(id, item);
	}

	lookup(id: string) {
		return this.previews.get(id);
	}

	async read(id: string, relativePath: string, head: boolean, signal: AbortSignal) {
		const item = this.previews.get(id);
		if (!item || item.expiresAt <= Date.now()) throw new VisualizationReadFailure(410);
		const path = taskVisualizationRelativePathSchema.parse(relativePath);
		const getPeer = async () => {
			const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(item.instanceId);
			if (
				!peer ||
				this.previews.get(id) !== item ||
				peer.grantId !== item.grantId ||
				peer.addedAtEpochMs !== item.pairedAt
			) {
				this.remove(id, item);
				throw new VisualizationReadFailure(403);
			}
			return peer;
		};
		const endpoint = buildOutboundEndpointFromPairedPeerRecord(await getPeer());
		const ingressFetch = createPeerKanbanInstanceIngressFetch({
			tlsCertificateSha256Fingerprint: endpoint.tlsCertificateSha256Fingerprint,
			streamResponseBody: true,
		});
		// 仅限制无进展的等待时间，不能让持续接收的大文件在第 20 秒中途失败。
		const timeout = new AbortController();
		const idle = setTimeout(() => timeout.abort(), 20_000);
		try {
			const response = await ingressFetch(endpoint.ingressBaseUrl + PEER_VISUALIZATION_INGRESS + encodePath(path), {
				method: head ? "HEAD" : "GET",
				redirect: "error",
				signal: AbortSignal.any([signal, item.lifetime.signal, timeout.signal]),
				headers: {
					authorization: buildPeerKanbanInstanceIngressAuthorizationHeaderValue(endpoint.accessToken),
					[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
						PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
					),
					"x-kanban-workspace-id": item.workspaceId,
					[PEER_VISUALIZATION_HEADER]: item.capability,
				},
			});
			idle.refresh();
			if (response.status !== 200) {
				await response.body?.cancel();
				if (response.status === 401) {
					const current = await getPeer();
					if (
						current.accessToken !== endpoint.accessToken ||
						buildOutboundEndpointFromPairedPeerRecord(current).ingressBaseUrl !== endpoint.ingressBaseUrl
					)
						throw new VisualizationReadFailure(403);
					this.forget(item.instanceId);
					notePeerKanbanInstanceAccessTokenRejected(item.instanceId);
				}
				throw new VisualizationReadFailure(response.status);
			}
			const entry = path === item.entry;
			if (response.headers.get("x-kanban-visualization-resource") !== (entry ? "entry" : "asset")) {
				await response.body?.cancel();
				throw new VisualizationReadFailure(502);
			}
			const chunks: Buffer[] = [];
			let bytes = 0;
			if (response.body) {
				const reader = response.body.getReader();
				for (;;) {
					const result = await reader.read();
					if (result.done) break;
					idle.refresh();
					bytes += result.value.byteLength;
					if (bytes > taskVisualizationPublicationMaximumFileSizeBytes) {
						await reader.cancel();
						throw new VisualizationReadFailure(502);
					}
					chunks.push(Buffer.from(result.value));
				}
			}
			await getPeer();
			if (item.expiresAt <= Date.now()) throw new VisualizationReadFailure(410);
			return {
				content: Buffer.concat(chunks),
				contentType: visualizationResourceContentType(path),
				contentLoadConfirmation: entry
					? { ...item.confirmation, type: "kanban_visualization_content_loaded" as const }
					: null,
			};
		} finally {
			clearTimeout(idle);
		}
	}
}
