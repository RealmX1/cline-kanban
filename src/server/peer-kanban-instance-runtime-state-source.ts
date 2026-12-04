import { createHash } from "node:crypto";
import type {
	RuntimeProjectSummary,
	RuntimeProjectUnavailableReason,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import type { PeerKanbanInstanceProjectCatalog } from "../core/peer-kanban-instance-project-catalog-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import {
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	type PeerKanbanInstanceIngressRequestFailureKind,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import type { PeerKanbanInstanceLastReadWorkspaceBoardStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import {
	keepOnlyProjectLevelFieldsOfPeerProjectSummary,
	readPeerKanbanInstanceProjectCatalog,
} from "../peer-kanban-instance-access/peer-kanban-instance-project-catalog";

// 聚合方的状态流数据源：让本机的状态流 hub 能把其他已配对实例的项目与看板下发给浏览器。
//
// 首版用轮询而不是把对端的状态流接过来：hub 只需要「给我这个远端项目现在的看板状态」，其余下发、版本号、
// 恢复全部走 hub 现有的路径，对端入口也不用开放状态流升级。代价是远端看板的更新有几秒延迟
//（见 hub 里的轮询间隔）；本机项目仍是实时推流，不受影响。
//
// 一台对端慢或挂起（休眠、网络丢包）不能拖慢其他对端，也不能拖慢本机：
// - 项目目录按对端各自单飞、各自完成即各自生效，不等最慢的那一台；
// - 读不到的对端按退避重试目录；在它恢复之前，它的看板读取直接短路，不再每轮等一次超时；
// - 看板读取按项目单飞，超时远短于转发写操作的预算。
//
// 给了 lastReadWorkspaceBoardStore 时，每次读到的看板都记进缓存，供所属实例离线时只读展示；
// 所属实例拒绝访问令牌（撤权）时删掉这个实例的缓存（runtime 另有统一的撤权观察，这里直接删，不依赖它是否已登记）。
// 读不到所属实例时，目录里只留项目本身，不留任务级明细。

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
	// 重新读取各已配对实例的项目目录（按对端单飞；读不到的对端按退避跳过）；返回这一轮是否有变化。
	// 变化也会在每个对端各自读完时通过 setProjectCatalogsChangedListener 登记的回调通知，不必等这一轮全部结束。
	refreshProjectCatalogs: () => Promise<boolean>;
	setProjectCatalogsChangedListener: (listener: (() => void) | null) => void;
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
		grantedPermissionLevel: catalog.owningInstanceAdvertisedAccess?.grantedPermissionLevel ?? null,
		acceptsNewTasksFromPeerInstances:
			catalog.owningInstanceAdvertisedAccess?.acceptsNewTasksFromPeerInstances ?? null,
		releasesTasksToPeerInstances: catalog.owningInstanceAdvertisedAccess?.releasesTasksToPeerInstances ?? null,
		peerProtocolVersionCompatible: catalog.owningInstanceAdvertisedAccess?.peerProtocolVersionCompatible ?? null,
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

const PEER_KANBAN_INSTANCE_WORKSPACE_STATE_READ_TIMEOUT_MS = 6_000;
const PEER_KANBAN_INSTANCE_CATALOG_RETRY_INITIAL_DELAY_MS = 10_000;
const PEER_KANBAN_INSTANCE_CATALOG_RETRY_MAXIMUM_DELAY_MS = 60_000;

// 变化判定不含读取时间：对端在线时每次读取都会刷新它，按它判定会让每个连接每 10 秒收到一次毫无变化的项目列表。
// 可达性翻转时整份条目照常下发，里面带着当时最新的读取时间。
function fingerprintIgnoringReadTimes(summaries: readonly RuntimeProjectSummary[]): string {
	return createHash("sha256")
		.update(
			JSON.stringify(
				summaries.map((summary) =>
					summary.owningPeerKanbanInstance
						? {
								...summary,
								owningPeerKanbanInstance: {
									...summary.owningPeerKanbanInstance,
									lastSuccessfulReadAtEpochMs: null,
								},
							}
						: summary,
				),
			),
		)
		.digest("hex");
}

export function createPeerKanbanInstanceRuntimeStateSource(
	options: { lastReadWorkspaceBoardStore?: PeerKanbanInstanceLastReadWorkspaceBoardStore | null } = {},
): PeerKanbanInstanceRuntimeStateSource {
	const lastReadWorkspaceBoardStore = options.lastReadWorkspaceBoardStore ?? null;
	const forgetLastReadBoardsAfterAccessDenied = (peerId: string) => {
		void lastReadWorkspaceBoardStore?.removeAllOfPeer(peerId).catch(() => undefined);
	};
	const catalogByPeerId = new Map<string, PeerKanbanInstanceProjectCatalog>();
	let pairedPeerIdsInOrder: string[] = [];
	const catalogReadInFlightByPeerId = new Map<string, Promise<boolean>>();
	const catalogRetryByPeerId = new Map<string, { delayMs: number; nextAttemptAtEpochMs: number }>();
	const workspaceStateReadInFlightByWorkspaceId = new Map<string, Promise<RuntimeWorkspaceStateResponse>>();
	let projectSummaries: RuntimeProjectSummary[] = [];
	let catalogsFingerprint = fingerprintIgnoringReadTimes([]);
	let changedListener: (() => void) | null = null;

	const recomputeAndNotifyIfChanged = (): boolean => {
		projectSummaries = pairedPeerIdsInOrder.flatMap((peerId) => {
			const catalog = catalogByPeerId.get(peerId);
			return catalog ? toProjectSummaries(catalog) : [];
		});
		const fingerprint = fingerprintIgnoringReadTimes(projectSummaries);
		const changed = fingerprint !== catalogsFingerprint;
		catalogsFingerprint = fingerprint;
		if (changed) changedListener?.();
		return changed;
	};

	const scheduleCatalogRetry = (peerId: string) => {
		const previous = catalogRetryByPeerId.get(peerId);
		const delayMs = previous
			? Math.min(previous.delayMs * 2, PEER_KANBAN_INSTANCE_CATALOG_RETRY_MAXIMUM_DELAY_MS)
			: PEER_KANBAN_INSTANCE_CATALOG_RETRY_INITIAL_DELAY_MS;
		catalogRetryByPeerId.set(peerId, { delayMs, nextAttemptAtEpochMs: Date.now() + delayMs });
	};

	const refreshCatalogOfOnePeer = (record: PairedPeerKanbanInstanceRecordWithAccessToken): Promise<boolean> => {
		const peerId = record.persistentKanbanInstanceId;
		const inFlight = catalogReadInFlightByPeerId.get(peerId);
		if (inFlight) return inFlight;
		const retry = catalogRetryByPeerId.get(peerId);
		if (retry && Date.now() < retry.nextAttemptAtEpochMs) return Promise.resolve(false);
		const read = (async () => {
			try {
				const catalog = await readPeerKanbanInstanceProjectCatalog(record);
				// 读的过程中配对被移除：结果作废。
				if (!pairedPeerIdsInOrder.includes(peerId)) return false;
				if (catalog.reachability.status === "access_denied") forgetLastReadBoardsAfterAccessDenied(peerId);
				catalogByPeerId.set(peerId, catalog);
				if (catalog.reachability.status === "reachable") catalogRetryByPeerId.delete(peerId);
				else scheduleCatalogRetry(peerId);
				return recomputeAndNotifyIfChanged();
			} finally {
				catalogReadInFlightByPeerId.delete(peerId);
			}
		})();
		catalogReadInFlightByPeerId.set(peerId, read);
		return read;
	};

	// 看板读取发现对端整体读不到：在目录里标出来，后续看板读取直接短路，直到下一次目录刷新确认它恢复。
	const markPeerUnreadableAfterWorkspaceStateReadFailure = (
		peerId: string,
		failure: { kind: "unreachable" | "access_denied"; message: string },
	) => {
		if (failure.kind === "access_denied") forgetLastReadBoardsAfterAccessDenied(peerId);
		const known = catalogByPeerId.get(peerId);
		if (!known || known.reachability.status !== "reachable") return;
		catalogByPeerId.set(peerId, {
			...known,
			reachability: { status: failure.kind, message: failure.message },
			projectsAreFromLastSuccessfulRead: true,
			owningInstanceAdvertisedAccess: null,
			projects: known.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary),
		});
		scheduleCatalogRetry(peerId);
		recomputeAndNotifyIfChanged();
	};

	return {
		refreshProjectCatalogs: async () => {
			const records = await listPairedPeerKanbanInstanceRecordsWithAccessToken();
			pairedPeerIdsInOrder = records.map((record) => record.persistentKanbanInstanceId);
			for (const peerId of [...catalogByPeerId.keys()]) {
				if (pairedPeerIdsInOrder.includes(peerId)) continue;
				catalogByPeerId.delete(peerId);
				catalogRetryByPeerId.delete(peerId);
			}
			const changedByRemoval = recomputeAndNotifyIfChanged();
			const changedByRead = await Promise.all(records.map((record) => refreshCatalogOfOnePeer(record)));
			return changedByRemoval || changedByRead.some(Boolean);
		},
		setProjectCatalogsChangedListener: (listener) => {
			changedListener = listener;
		},
		listPeerProjectSummaries: () => projectSummaries,
		readWorkspaceState: (qualifiedWorkspaceId) => {
			const inFlight = workspaceStateReadInFlightByWorkspaceId.get(qualifiedWorkspaceId);
			if (inFlight) return inFlight;
			const read = (async () => {
				const target = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
				const knownCatalog = target ? catalogByPeerId.get(target.persistentKanbanInstanceId) : undefined;
				if (knownCatalog && knownCatalog.reachability.status !== "reachable") {
					throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
						PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[knownCatalog.reachability.status],
						knownCatalog.reachability.message,
					);
				}
				const peer = target
					? await findPairedPeerKanbanInstanceRecordWithAccessToken(target.persistentKanbanInstanceId)
					: null;
				if (!target || !peer) {
					throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
						"owning_peer_kanban_instance_unreachable",
						"这个项目所属的实例尚未与本实例配对，或配对已被移除。",
					);
				}
				const purgeGenerationAtRequestStart =
					lastReadWorkspaceBoardStore?.currentPurgeGenerationOfPeer(target.persistentKanbanInstanceId) ?? 0;
				try {
					const state = await createPeerKanbanInstanceIngressTrpcClient(peer, {
						workspaceId: target.workspaceId,
						requestTimeoutMs: PEER_KANBAN_INSTANCE_WORKSPACE_STATE_READ_TIMEOUT_MS,
					}).workspace.getState.query();
					const qualifiedState = qualifyBareWorkspaceIdsFromOwningKanbanInstance(
						state,
						target.persistentKanbanInstanceId,
					);
					lastReadWorkspaceBoardStore?.record(qualifiedWorkspaceId, qualifiedState, purgeGenerationAtRequestStart);
					return qualifiedState;
				} catch (error) {
					const failure = classifyPeerKanbanInstanceIngressRequestFailure(error);
					if (failure.kind === "unreachable" || failure.kind === "access_denied") {
						markPeerUnreadableAfterWorkspaceStateReadFailure(target.persistentKanbanInstanceId, {
							kind: failure.kind,
							message: failure.message,
						});
					}
					throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
						PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[failure.kind],
						failure.message,
					);
				}
			})().finally(() => workspaceStateReadInFlightByWorkspaceId.delete(qualifiedWorkspaceId));
			workspaceStateReadInFlightByWorkspaceId.set(qualifiedWorkspaceId, read);
			return read;
		},
	};
}
