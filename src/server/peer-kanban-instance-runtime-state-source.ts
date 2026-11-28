import { createHash } from "node:crypto";
import type {
	RuntimeProjectSummary,
	RuntimeProjectUnavailableReason,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import type { PeerKanbanInstanceProjectCatalog } from "../core/peer-kanban-instance-project-catalog-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import { findPairedPeerKanbanInstanceRecordWithAccessToken } from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	type PeerKanbanInstanceIngressRequestFailureKind,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { readPeerKanbanInstanceProjectCatalogs } from "../peer-kanban-instance-access/peer-kanban-instance-project-catalog";

// 聚合方的状态流数据源：让本机的状态流 hub 能把其他已配对实例的项目与看板下发给浏览器。
//
// 首版用轮询而不是把对端的状态流接过来：hub 只需要「给我这个远端项目现在的看板状态」，其余下发、版本号、
// 恢复全部走 hub 现有的路径，对端入口也不用开放状态流升级。代价是远端看板的更新有几秒延迟
//（见 hub 里的轮询间隔）；本机项目仍是实时推流，不受影响。

export const PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND = {
	unreachable: "owning_peer_kanban_instance_unreachable",
	access_denied: "owning_peer_kanban_instance_access_denied",
	peer_reported_error: "owning_peer_kanban_instance_reported_error",
} as const satisfies Record<PeerKanbanInstanceIngressRequestFailureKind, RuntimeProjectUnavailableReason>;

export class PeerKanbanInstanceWorkspaceStateUnavailableError extends Error {
	constructor(
		readonly unavailableReason: RuntimeProjectUnavailableReason,
		message: string,
	) {
		super(message);
	}
}

export interface PeerKanbanInstanceRuntimeStateSource {
	// 重新读取各已配对实例的项目目录；返回目录内容（含可达性）相对上次是否变化。
	refreshProjectCatalogs: () => Promise<boolean>;
	// 上次读取到的各实例项目，项目 ID 带实例限定，并标明所属实例与可达性。
	listPeerProjectSummaries: () => RuntimeProjectSummary[];
	// 读取一个远端项目当前的看板状态（项目 ID 已换成带限定的）。读不到时抛 PeerKanbanInstanceWorkspaceStateUnavailableError。
	readWorkspaceState: (qualifiedWorkspaceId: string) => Promise<RuntimeWorkspaceStateResponse>;
}

function toProjectSummaries(catalog: PeerKanbanInstanceProjectCatalog): RuntimeProjectSummary[] {
	const owningPeerKanbanInstance = {
		persistentKanbanInstanceId: catalog.peer.persistentKanbanInstanceId,
		displayName: catalog.peer.displayName,
		reachabilityStatus: catalog.reachability.status,
		lastSuccessfulReadAtEpochMs: catalog.lastSuccessfulReadAtEpochMs,
	};
	return catalog.projects.map((project) => ({
		...project,
		owningPeerKanbanInstance,
		// 对端不可达时，上次读到的项目仍然列出，但标成不可用：打开它不会假装能操作。
		availability:
			catalog.reachability.status === "reachable"
				? project.availability
				: {
						status: "unavailable" as const,
						reason: PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[catalog.reachability.status],
					},
	}));
}

export function createPeerKanbanInstanceRuntimeStateSource(): PeerKanbanInstanceRuntimeStateSource {
	let projectSummaries: RuntimeProjectSummary[] = [];
	let catalogsFingerprint = createHash("sha256").update("[]").digest("hex");
	let refreshInFlight: Promise<boolean> | null = null;

	return {
		refreshProjectCatalogs: () => {
			// 单飞：对端慢的时候不叠加请求。
			refreshInFlight ??= (async () => {
				try {
					const summaries = (await readPeerKanbanInstanceProjectCatalogs()).flatMap(toProjectSummaries);
					const fingerprint = createHash("sha256").update(JSON.stringify(summaries)).digest("hex");
					const changed = fingerprint !== catalogsFingerprint;
					projectSummaries = summaries;
					catalogsFingerprint = fingerprint;
					return changed;
				} finally {
					refreshInFlight = null;
				}
			})();
			return refreshInFlight;
		},
		listPeerProjectSummaries: () => projectSummaries,
		readWorkspaceState: async (qualifiedWorkspaceId) => {
			const target = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			const peer = target
				? await findPairedPeerKanbanInstanceRecordWithAccessToken(target.persistentKanbanInstanceId)
				: null;
			if (!target || !peer) {
				throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
					"owning_peer_kanban_instance_unreachable",
					"这个项目所属的实例尚未与本实例配对，或配对已被移除。",
				);
			}
			try {
				const state = await createPeerKanbanInstanceIngressTrpcClient(peer, {
					workspaceId: target.workspaceId,
				}).workspace.getState.query();
				return qualifyBareWorkspaceIdsFromOwningKanbanInstance(state, target.persistentKanbanInstanceId);
			} catch (error) {
				const failure = classifyPeerKanbanInstanceIngressRequestFailure(error);
				throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
					PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[failure.kind],
					failure.message,
				);
			}
		},
	};
}
