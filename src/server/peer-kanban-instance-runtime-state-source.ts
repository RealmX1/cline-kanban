import { createHash } from "node:crypto";
import type { TaskConversationHistoryCacheStore } from "../agent-session-history/task-conversation-history-cache-store";
import type {
	RuntimeProjectSummary,
	RuntimeProjectUnavailableReason,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import type {
	PeerKanbanInstanceOwningAdvertisedAccess,
	PeerKanbanInstanceProjectCatalog,
} from "../core/peer-kanban-instance-project-catalog-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import {
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { performPeerKanbanInstanceIngressHandshakeAsAccessor } from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS,
	type PeerKanbanInstanceIngressRequestFailureKind,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import type { PeerKanbanInstanceLastReadWorkspaceBoardStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import {
	keepOnlyProjectLevelFieldsOfPeerProjectSummary,
	persistPeerKanbanInstanceProjectCatalogSnapshot,
	readPeerKanbanInstanceProjectCatalog,
} from "../peer-kanban-instance-access/peer-kanban-instance-project-catalog";
import {
	createPeerKanbanInstanceStateStreamClientManager,
	type PeerKanbanInstanceStateStreamClientManager,
} from "./peer-kanban-instance-state-stream-client";

// 聚合方的状态流数据源：让本机的状态流 hub 能把其他已配对实例的项目与看板下发给浏览器。
//
// 优先经所属实例的 `/api/peer-state/ws` 建立单条长连接状态流（实时推送目录、看板增量与会话更新）；
// 遇到尚未升级的旧所属实例返回 404 时自动回退到 HTTP 轮询。
//
// 容错与隔离：
// - 一台对端慢或挂起（休眠、网络丢包）不能拖慢其他对端，也不能拖慢本机；
// - 401 撤权立即生效并清缓存；
// - 临时网络/超时故障采用滞回判离线：单次大看板超时先做轻量握手复核，对端仍在线时不翻为 unreachable；
//   连续多次临时失败（或状态流断开超出快速重连宽限期）后才标记 unreachable，且保留内存项目列表不闪空；
// - 正在被本机浏览器观看的对端使用更短的重连/复检退避；用户点击「立即重试」通过 forceRecheckPeer 穿透退避。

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

export interface PeerKanbanInstanceRuntimeStateSourceTimingOptions {
	workspaceStateReadTimeoutMs?: number;
	catalogReadTimeoutMs?: number;
	handshakeProbeTimeoutMs?: number;
	consecutiveTransientFailuresBeforeUnreachable?: number;
	streamDisconnectGraceMs?: number;
	activeCatalogRetryInitialDelayMs?: number;
	activeCatalogRetryMaximumDelayMs?: number;
	idleCatalogRetryInitialDelayMs?: number;
	idleCatalogRetryMaximumDelayMs?: number;
	enablePeerStateStreamWebSocket?: boolean;
}

export interface PeerKanbanInstanceRuntimeStateSource {
	// 重新读取各已配对实例的项目目录（已连上状态流的对端跳过 HTTP 目录轮询；读不到的对端按退避跳过）。
	refreshProjectCatalogs: () => Promise<boolean>;
	setProjectCatalogsChangedListener: (listener: (() => void) | null) => void;
	setWorkspaceStateUpdatedListener?: (
		listener: ((qualifiedWorkspaceId: string, workspaceState: RuntimeWorkspaceStateResponse) => void) | null,
	) => void;
	setTaskSessionSummariesUpdatedListener?: (
		listener: ((qualifiedWorkspaceId: string, summaries: RuntimeTaskSessionSummary[]) => void) | null,
	) => void;
	setActiveStreamConsumption?: (active: boolean) => void;
	setWatchedPeerWorkspaceIds?: (workspaceIds: ReadonlySet<string>) => void;
	isWorkspaceSyncedByPeerStateStream?: (qualifiedWorkspaceId: string) => boolean;
	// 穿透退避立即重检某个对端（支持传 peerId 或限定项目 ID；传 null 重检全部对端）。
	forceRecheckPeer?: (peerIdOrQualifiedWorkspaceId: string | null) => Promise<boolean>;
	// 上次读取到的各实例项目，项目 ID 带实例限定，并标明所属实例与可达性。
	listPeerProjectSummaries: () => RuntimeProjectSummary[];
	// 读取一个远端项目当前的看板状态（项目 ID 已换成带限定的）。读不到时抛 PeerKanbanInstanceWorkspaceStateUnavailableError。
	readWorkspaceState: (qualifiedWorkspaceId: string) => Promise<RuntimeWorkspaceStateResponse>;
	close?: () => void;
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

const DEFAULT_WORKSPACE_STATE_READ_TIMEOUT_MS = 15_000;
const DEFAULT_HANDSHAKE_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_CONSECUTIVE_TRANSIENT_FAILURES_BEFORE_UNREACHABLE = 3;
const DEFAULT_STREAM_DISCONNECT_GRACE_MS = 8_000;
const DEFAULT_ACTIVE_CATALOG_RETRY_INITIAL_DELAY_MS = 2_000;
const DEFAULT_ACTIVE_CATALOG_RETRY_MAXIMUM_DELAY_MS = 15_000;
const DEFAULT_IDLE_CATALOG_RETRY_INITIAL_DELAY_MS = 10_000;
const DEFAULT_IDLE_CATALOG_RETRY_MAXIMUM_DELAY_MS = 60_000;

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

function resolvePeerIdFromPeerOrWorkspaceId(peerIdOrQualifiedWorkspaceId: string): string {
	return (
		parsePeerKanbanInstanceQualifiedWorkspaceId(peerIdOrQualifiedWorkspaceId)?.persistentKanbanInstanceId ??
		peerIdOrQualifiedWorkspaceId
	);
}

export function createPeerKanbanInstanceRuntimeStateSource(
	options: {
		lastReadWorkspaceBoardStore?: PeerKanbanInstanceLastReadWorkspaceBoardStore | null;
		taskConversationHistoryCacheStore?: TaskConversationHistoryCacheStore | null;
		timing?: PeerKanbanInstanceRuntimeStateSourceTimingOptions;
	} = {},
): PeerKanbanInstanceRuntimeStateSource {
	const workspaceStateReadTimeoutMs =
		options.timing?.workspaceStateReadTimeoutMs ?? DEFAULT_WORKSPACE_STATE_READ_TIMEOUT_MS;
	const catalogReadTimeoutMs =
		options.timing?.catalogReadTimeoutMs ?? PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS;
	const handshakeProbeTimeoutMs = options.timing?.handshakeProbeTimeoutMs ?? DEFAULT_HANDSHAKE_PROBE_TIMEOUT_MS;
	const consecutiveTransientFailuresBeforeUnreachable = Math.max(
		1,
		options.timing?.consecutiveTransientFailuresBeforeUnreachable ??
			DEFAULT_CONSECUTIVE_TRANSIENT_FAILURES_BEFORE_UNREACHABLE,
	);
	const streamDisconnectGraceMs = options.timing?.streamDisconnectGraceMs ?? DEFAULT_STREAM_DISCONNECT_GRACE_MS;
	const activeCatalogRetryInitialDelayMs =
		options.timing?.activeCatalogRetryInitialDelayMs ?? DEFAULT_ACTIVE_CATALOG_RETRY_INITIAL_DELAY_MS;
	const activeCatalogRetryMaximumDelayMs =
		options.timing?.activeCatalogRetryMaximumDelayMs ?? DEFAULT_ACTIVE_CATALOG_RETRY_MAXIMUM_DELAY_MS;
	const idleCatalogRetryInitialDelayMs =
		options.timing?.idleCatalogRetryInitialDelayMs ?? DEFAULT_IDLE_CATALOG_RETRY_INITIAL_DELAY_MS;
	const idleCatalogRetryMaximumDelayMs =
		options.timing?.idleCatalogRetryMaximumDelayMs ?? DEFAULT_IDLE_CATALOG_RETRY_MAXIMUM_DELAY_MS;
	const enablePeerStateStreamWebSocket = options.timing?.enablePeerStateStreamWebSocket ?? true;

	const lastReadWorkspaceBoardStore = options.lastReadWorkspaceBoardStore ?? null;
	const taskConversationHistoryCacheStore = options.taskConversationHistoryCacheStore ?? null;
	const forgetLastReadBoardsAfterAccessDenied = (peerId: string) => {
		void lastReadWorkspaceBoardStore?.removeAllOfPeer(peerId).catch(() => undefined);
		void taskConversationHistoryCacheStore?.removeAllOfPeer(peerId).catch(() => undefined);
	};

	const catalogByPeerId = new Map<string, PeerKanbanInstanceProjectCatalog>();
	const pairedPeerRecordByPeerId = new Map<string, PairedPeerKanbanInstanceRecordWithAccessToken>();
	let pairedPeerIdsInOrder: string[] = [];
	const catalogReadInFlightByPeerId = new Map<string, Promise<boolean>>();
	const catalogRetryByPeerId = new Map<string, { delayMs: number; nextAttemptAtEpochMs: number }>();
	const consecutiveTransientFailureCountByPeerId = new Map<string, number>();
	const catalogMutationGenerationByPeerId = new Map<string, number>();
	const lastPersistedProjectLevelSnapshotJsonByPeerId = new Map<string, string>();
	const streamDisconnectGraceTimerByPeerId = new Map<string, NodeJS.Timeout>();
	const workspaceStateReadInFlightByWorkspaceId = new Map<string, Promise<RuntimeWorkspaceStateResponse>>();
	const watchedPeerIds = new Set<string>();
	let projectSummaries: RuntimeProjectSummary[] = [];
	let catalogsFingerprint = fingerprintIgnoringReadTimes([]);
	let changedListener: (() => void) | null = null;
	let workspaceStateUpdatedListener:
		| ((qualifiedWorkspaceId: string, workspaceState: RuntimeWorkspaceStateResponse) => void)
		| null = null;
	let taskSessionSummariesUpdatedListener:
		| ((qualifiedWorkspaceId: string, summaries: RuntimeTaskSessionSummary[]) => void)
		| null = null;
	let streamConsumptionActive = false;

	const bumpCatalogMutationGeneration = (peerId: string): number => {
		const next = (catalogMutationGenerationByPeerId.get(peerId) ?? 0) + 1;
		catalogMutationGenerationByPeerId.set(peerId, next);
		return next;
	};

	const clearStreamDisconnectGraceTimer = (peerId: string): void => {
		const timer = streamDisconnectGraceTimerByPeerId.get(peerId);
		if (timer) {
			clearTimeout(timer);
			streamDisconnectGraceTimerByPeerId.delete(peerId);
		}
	};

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
		const isWatched = watchedPeerIds.has(peerId);
		const initialDelayMs = isWatched ? activeCatalogRetryInitialDelayMs : idleCatalogRetryInitialDelayMs;
		const maximumDelayMs = isWatched ? activeCatalogRetryMaximumDelayMs : idleCatalogRetryMaximumDelayMs;
		const previous = catalogRetryByPeerId.get(peerId);
		const delayMs = previous ? Math.min(previous.delayMs * 2, maximumDelayMs) : initialDelayMs;
		catalogRetryByPeerId.set(peerId, { delayMs, nextAttemptAtEpochMs: Date.now() + delayMs });
	};

	const buildPeerSummaryFromRecord = (record: PairedPeerKanbanInstanceRecordWithAccessToken) => {
		const { accessToken: _accessToken, ...peer } = record;
		return peer;
	};

	const markPeerUnreadable = (
		peerId: string,
		failure: { kind: "unreachable" | "access_denied" | "peer_reported_error"; message: string },
	): boolean => {
		clearStreamDisconnectGraceTimer(peerId);
		if (failure.kind === "access_denied") {
			bumpCatalogMutationGeneration(peerId);
			forgetLastReadBoardsAfterAccessDenied(peerId);
			consecutiveTransientFailureCountByPeerId.delete(peerId);
		}
		const known = catalogByPeerId.get(peerId);
		// 临时不可达（unreachable）保留上次已知的权限档位与能力声明，避免前端把 read/operate 误判成
		// null 而卸载文档阅读器并反向盲连终端；撤权（access_denied）与协议/服务端错误仍立即清空。
		const nextAdvertisedAccess =
			failure.kind === "unreachable" ? (known?.owningInstanceAdvertisedAccess ?? null) : null;
		if (known) {
			if (
				known.reachability.status === failure.kind &&
				known.reachability.message === failure.message &&
				known.owningInstanceAdvertisedAccess === nextAdvertisedAccess
			) {
				scheduleCatalogRetry(peerId);
				return false;
			}
			catalogByPeerId.set(peerId, {
				...known,
				reachability: { status: failure.kind, message: failure.message },
				projectsAreFromLastSuccessfulRead: known.projects.length > 0,
				owningInstanceAdvertisedAccess: nextAdvertisedAccess,
				projects: known.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary),
			});
			scheduleCatalogRetry(peerId);
			return recomputeAndNotifyIfChanged();
		}
		const record = pairedPeerRecordByPeerId.get(peerId);
		if (!record) return false;
		catalogByPeerId.set(peerId, {
			peer: buildPeerSummaryFromRecord(record),
			reachability: { status: failure.kind, message: failure.message },
			lastSuccessfulReadAtEpochMs: null,
			projectsAreFromLastSuccessfulRead: false,
			owningInstanceAdvertisedAccess: null,
			projects: [],
		});
		scheduleCatalogRetry(peerId);
		return recomputeAndNotifyIfChanged();
	};

	const recordTransientUnreachableFailureWithHysteresis = (peerId: string, message: string): boolean => {
		const nextCount = (consecutiveTransientFailureCountByPeerId.get(peerId) ?? 0) + 1;
		consecutiveTransientFailureCountByPeerId.set(peerId, nextCount);
		const known = catalogByPeerId.get(peerId);
		if (
			known &&
			known.reachability.status === "reachable" &&
			nextCount < consecutiveTransientFailuresBeforeUnreachable
		) {
			return false;
		}
		return markPeerUnreadable(peerId, { kind: "unreachable", message });
	};

	const applyReachableCatalogFromPeerStream = (
		peerId: string,
		projects: RuntimeProjectSummary[],
		advertisedAccess: PeerKanbanInstanceOwningAdvertisedAccess,
	): void => {
		if (!pairedPeerIdsInOrder.includes(peerId)) return;
		const record = pairedPeerRecordByPeerId.get(peerId);
		if (!record) return;
		clearStreamDisconnectGraceTimer(peerId);
		consecutiveTransientFailureCountByPeerId.delete(peerId);
		catalogRetryByPeerId.delete(peerId);
		bumpCatalogMutationGeneration(peerId);
		const capturedAtEpochMs = Date.now();
		catalogByPeerId.set(peerId, {
			peer: buildPeerSummaryFromRecord(record),
			reachability: { status: "reachable" },
			lastSuccessfulReadAtEpochMs: capturedAtEpochMs,
			projectsAreFromLastSuccessfulRead: false,
			owningInstanceAdvertisedAccess: advertisedAccess,
			projects,
		});
		// 仅在剥离任务明细后的项目级目录确实变化时才落盘快照，避免活跃 agent 高频更新触发无意义的文件锁写盘。
		const strippedProjectsJson = JSON.stringify(projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary));
		if (lastPersistedProjectLevelSnapshotJsonByPeerId.get(peerId) !== strippedProjectsJson) {
			lastPersistedProjectLevelSnapshotJsonByPeerId.set(peerId, strippedProjectsJson);
			void persistPeerKanbanInstanceProjectCatalogSnapshot({
				owningPersistentKanbanInstanceId: peerId,
				capturedAtEpochMs,
				projects,
			}).catch(() => undefined);
		}
		recomputeAndNotifyIfChanged();
	};

	const streamClientManager: PeerKanbanInstanceStateStreamClientManager | null = enablePeerStateStreamWebSocket
		? createPeerKanbanInstanceStateStreamClientManager({
				onConnected: (peerId, advertisedAccess) => {
					clearStreamDisconnectGraceTimer(peerId);
					consecutiveTransientFailureCountByPeerId.delete(peerId);
					catalogRetryByPeerId.delete(peerId);
					const existing = catalogByPeerId.get(peerId);
					if (existing) {
						catalogByPeerId.set(peerId, {
							...existing,
							reachability: { status: "reachable" },
							owningInstanceAdvertisedAccess: advertisedAccess,
						});
						recomputeAndNotifyIfChanged();
					}
				},
				onProjectsUpdated: (peerId, projects, advertisedAccess) => {
					applyReachableCatalogFromPeerStream(peerId, projects, advertisedAccess);
				},
				onWorkspaceStateUpdated: (peerId, qualifiedWorkspaceId, workspaceState) => {
					clearStreamDisconnectGraceTimer(peerId);
					consecutiveTransientFailureCountByPeerId.delete(peerId);
					const purgeGeneration = lastReadWorkspaceBoardStore?.currentPurgeGenerationOfPeer(peerId) ?? 0;
					lastReadWorkspaceBoardStore?.record(qualifiedWorkspaceId, workspaceState, purgeGeneration);
					workspaceStateUpdatedListener?.(qualifiedWorkspaceId, workspaceState);
				},
				onTaskSessionSummariesUpdated: (_peerId, qualifiedWorkspaceId, summaries) => {
					taskSessionSummariesUpdatedListener?.(qualifiedWorkspaceId, summaries);
				},
				onWorkspaceUnavailable: () => {
					// 单项目不可用由所属实例的 peer_projects_updated 同步其 availability；不拖累整台对端的可达性。
				},
				onAccessDenied: (peerId, message) => {
					markPeerUnreadable(peerId, { kind: "access_denied", message });
				},
				onProtocolMismatch: (peerId, message) => {
					const existing = catalogByPeerId.get(peerId);
					if (existing?.owningInstanceAdvertisedAccess) {
						catalogByPeerId.set(peerId, {
							...existing,
							owningInstanceAdvertisedAccess: {
								...existing.owningInstanceAdvertisedAccess,
								peerProtocolVersionCompatible: false,
							},
						});
						recomputeAndNotifyIfChanged();
						return;
					}
					markPeerUnreadable(peerId, { kind: "peer_reported_error", message });
				},
				onStreamUnsupported: () => {
					// 旧版对端返回 404：静默回退到 HTTP 轮询，不计入失败次数。
				},
				onDisconnected: (peerId, reason, wasConnected) => {
					if (!wasConnected) return;
					const existing = catalogByPeerId.get(peerId);
					if (!existing || existing.reachability.status !== "reachable") return;
					if (streamDisconnectGraceTimerByPeerId.has(peerId)) return;
					const timer = setTimeout(() => {
						streamDisconnectGraceTimerByPeerId.delete(peerId);
						if (streamClientManager?.isPeerStreamConnected(peerId)) return;
						markPeerUnreadable(peerId, { kind: "unreachable", message: reason });
					}, streamDisconnectGraceMs);
					timer.unref();
					streamDisconnectGraceTimerByPeerId.set(peerId, timer);
				},
			})
		: null;

	const refreshCatalogOfOnePeer = (
		record: PairedPeerKanbanInstanceRecordWithAccessToken,
		refreshOptions: { bypassRetryBackoff?: boolean; forceEvenIfStreamConnected?: boolean } = {},
	): Promise<boolean> => {
		const peerId = record.persistentKanbanInstanceId;
		if (!refreshOptions.forceEvenIfStreamConnected && streamClientManager?.isPeerStreamConnected(peerId)) {
			return Promise.resolve(false);
		}
		const inFlight = catalogReadInFlightByPeerId.get(peerId);
		if (inFlight) return inFlight;
		const retry = catalogRetryByPeerId.get(peerId);
		if (!refreshOptions.bypassRetryBackoff && retry && Date.now() < retry.nextAttemptAtEpochMs) {
			return Promise.resolve(false);
		}
		const mutationGenerationAtRequestStart = catalogMutationGenerationByPeerId.get(peerId) ?? 0;
		const read = (async () => {
			try {
				const catalog = await readPeerKanbanInstanceProjectCatalog(record, {
					requestTimeoutMs: catalogReadTimeoutMs,
					// 迟到的 HTTP 目录响应不得在代际已前进（如状态流先收到更新或撤权）后覆盖磁盘上的新快照。
					shouldPersistSnapshot: () =>
						pairedPeerIdsInOrder.includes(peerId) &&
						(catalogMutationGenerationByPeerId.get(peerId) ?? 0) === mutationGenerationAtRequestStart,
				});
				// 读的过程中配对被移除，或期间已收到更权威的撤权/状态流更新：旧 HTTP 结果作废，防止迟到响应覆写撤权。
				if (
					!pairedPeerIdsInOrder.includes(peerId) ||
					(catalogMutationGenerationByPeerId.get(peerId) ?? 0) !== mutationGenerationAtRequestStart
				) {
					return false;
				}
				// 读的过程中对端状态流已经连上并推来了更鲜活的数据：不拿旧的 HTTP 失败覆盖它。
				if (catalog.reachability.status !== "reachable" && streamClientManager?.isPeerStreamConnected(peerId)) {
					return false;
				}
				if (catalog.reachability.status === "reachable") {
					clearStreamDisconnectGraceTimer(peerId);
					consecutiveTransientFailureCountByPeerId.delete(peerId);
					catalogRetryByPeerId.delete(peerId);
					catalogByPeerId.set(peerId, catalog);
					lastPersistedProjectLevelSnapshotJsonByPeerId.set(
						peerId,
						JSON.stringify(catalog.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary)),
					);
					if (catalog.owningInstanceAdvertisedAccess?.peerProtocolVersionCompatible === true) {
						streamClientManager?.clearProtocolMismatchAndReconnectIfNeeded(peerId);
					}
					return recomputeAndNotifyIfChanged();
				}
				if (catalog.reachability.status === "access_denied") {
					clearStreamDisconnectGraceTimer(peerId);
					consecutiveTransientFailureCountByPeerId.delete(peerId);
					bumpCatalogMutationGeneration(peerId);
					forgetLastReadBoardsAfterAccessDenied(peerId);
					const previous = catalogByPeerId.get(peerId);
					const preservedProjects =
						catalog.projects.length > 0
							? catalog.projects
							: (previous?.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary) ?? []);
					catalogByPeerId.set(peerId, {
						...catalog,
						projects: preservedProjects,
						projectsAreFromLastSuccessfulRead: preservedProjects.length > 0,
					});
					scheduleCatalogRetry(peerId);
					return recomputeAndNotifyIfChanged();
				}
				if (catalog.reachability.status === "unreachable") {
					const previous = catalogByPeerId.get(peerId);
					if (previous && previous.reachability.status === "reachable") {
						const nextFailures = (consecutiveTransientFailureCountByPeerId.get(peerId) ?? 0) + 1;
						consecutiveTransientFailureCountByPeerId.set(peerId, nextFailures);
						if (nextFailures < consecutiveTransientFailuresBeforeUnreachable) {
							return false;
						}
					}
					const preservedProjects =
						catalog.projects.length > 0
							? catalog.projects
							: (previous?.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary) ?? []);
					catalogByPeerId.set(peerId, {
						...catalog,
						owningInstanceAdvertisedAccess:
							previous?.owningInstanceAdvertisedAccess ?? catalog.owningInstanceAdvertisedAccess,
						projects: preservedProjects,
						projectsAreFromLastSuccessfulRead: preservedProjects.length > 0,
						lastSuccessfulReadAtEpochMs:
							catalog.lastSuccessfulReadAtEpochMs ?? previous?.lastSuccessfulReadAtEpochMs ?? null,
					});
					scheduleCatalogRetry(peerId);
					return recomputeAndNotifyIfChanged();
				}
				// peer_reported_error（例如协议号不兼容或入口 403/500）：保留已知项目壳并按退避重试。
				const previous = catalogByPeerId.get(peerId);
				const preservedProjects =
					catalog.projects.length > 0
						? catalog.projects
						: (previous?.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary) ?? []);
				catalogByPeerId.set(peerId, {
					...catalog,
					projects: preservedProjects,
					projectsAreFromLastSuccessfulRead: preservedProjects.length > 0,
					lastSuccessfulReadAtEpochMs:
						catalog.lastSuccessfulReadAtEpochMs ?? previous?.lastSuccessfulReadAtEpochMs ?? null,
				});
				scheduleCatalogRetry(peerId);
				return recomputeAndNotifyIfChanged();
			} finally {
				catalogReadInFlightByPeerId.delete(peerId);
			}
		})();
		catalogReadInFlightByPeerId.set(peerId, read);
		return read;
	};

	const syncPairedPeersList = async (): Promise<PairedPeerKanbanInstanceRecordWithAccessToken[]> => {
		const records = await listPairedPeerKanbanInstanceRecordsWithAccessToken();
		pairedPeerIdsInOrder = records.map((record) => record.persistentKanbanInstanceId);
		pairedPeerRecordByPeerId.clear();
		for (const record of records) {
			pairedPeerRecordByPeerId.set(record.persistentKanbanInstanceId, record);
		}
		for (const peerId of [...catalogByPeerId.keys()]) {
			if (pairedPeerIdsInOrder.includes(peerId)) continue;
			clearStreamDisconnectGraceTimer(peerId);
			bumpCatalogMutationGeneration(peerId);
			catalogByPeerId.delete(peerId);
			catalogRetryByPeerId.delete(peerId);
			consecutiveTransientFailureCountByPeerId.delete(peerId);
			lastPersistedProjectLevelSnapshotJsonByPeerId.delete(peerId);
		}
		streamClientManager?.syncPairedPeers(records);
		return records;
	};

	return {
		refreshProjectCatalogs: async () => {
			const records = await syncPairedPeersList();
			const changedByRemoval = recomputeAndNotifyIfChanged();
			const changedByRead = await Promise.all(records.map((record) => refreshCatalogOfOnePeer(record)));
			return changedByRemoval || changedByRead.some(Boolean);
		},
		setProjectCatalogsChangedListener: (listener) => {
			changedListener = listener;
		},
		setWorkspaceStateUpdatedListener: (listener) => {
			workspaceStateUpdatedListener = listener;
		},
		setTaskSessionSummariesUpdatedListener: (listener) => {
			taskSessionSummariesUpdatedListener = listener;
		},
		setActiveStreamConsumption: (nextActive) => {
			if (streamConsumptionActive === nextActive) return;
			streamConsumptionActive = nextActive;
			streamClientManager?.setActive(nextActive);
			if (nextActive) {
				void syncPairedPeersList().catch(() => undefined);
			}
		},
		setWatchedPeerWorkspaceIds: (workspaceIds) => {
			watchedPeerIds.clear();
			for (const qualifiedWorkspaceId of workspaceIds) {
				const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
				if (parsed) watchedPeerIds.add(parsed.persistentKanbanInstanceId);
			}
			streamClientManager?.setWatchedWorkspaceIds(workspaceIds);
		},
		isWorkspaceSyncedByPeerStateStream: (qualifiedWorkspaceId) =>
			streamClientManager?.isWorkspaceAuthoritativelyHandledByPeerStateStream(qualifiedWorkspaceId) ?? false,
		forceRecheckPeer: async (peerIdOrQualifiedWorkspaceId) => {
			const records = await syncPairedPeersList();
			const targetPeerId =
				peerIdOrQualifiedWorkspaceId === null
					? null
					: resolvePeerIdFromPeerOrWorkspaceId(peerIdOrQualifiedWorkspaceId);
			const targets = targetPeerId
				? records.filter((record) => record.persistentKanbanInstanceId === targetPeerId)
				: records;
			for (const record of targets) {
				const peerId = record.persistentKanbanInstanceId;
				clearStreamDisconnectGraceTimer(peerId);
				catalogRetryByPeerId.delete(peerId);
				consecutiveTransientFailureCountByPeerId.delete(peerId);
				streamClientManager?.forceReconnectPeer(peerId);
			}
			const results = await Promise.all(
				targets.map((record) =>
					refreshCatalogOfOnePeer(record, { bypassRetryBackoff: true, forceEvenIfStreamConnected: true }),
				),
			);
			return results.some(Boolean);
		},
		listPeerProjectSummaries: () => projectSummaries,
		readWorkspaceState: (qualifiedWorkspaceId) => {
			const target = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			if (target) {
				const knownCatalog = catalogByPeerId.get(target.persistentKanbanInstanceId);
				if (knownCatalog && knownCatalog.reachability.status !== "reachable") {
					return Promise.reject(
						new PeerKanbanInstanceWorkspaceStateUnavailableError(
							PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[knownCatalog.reachability.status],
							knownCatalog.reachability.message,
						),
					);
				}
				const synced = streamClientManager?.getSyncedWorkspaceState(qualifiedWorkspaceId) ?? null;
				if (synced) return Promise.resolve(synced);
			}
			const inFlight = workspaceStateReadInFlightByWorkspaceId.get(qualifiedWorkspaceId);
			if (inFlight) return inFlight;
			const read = (async () => {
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
						requestTimeoutMs: workspaceStateReadTimeoutMs,
					}).workspace.getState.query();
					const qualifiedState = qualifyBareWorkspaceIdsFromOwningKanbanInstance(
						state,
						target.persistentKanbanInstanceId,
					);
					const catalogAfterRead = catalogByPeerId.get(target.persistentKanbanInstanceId);
					if (catalogAfterRead?.reachability.status === "access_denied") {
						throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
							"owning_peer_kanban_instance_access_denied",
							catalogAfterRead.reachability.message,
						);
					}
					const syncedFromStream = streamClientManager?.getSyncedWorkspaceState(qualifiedWorkspaceId) ?? null;
					if (syncedFromStream && syncedFromStream.revision >= qualifiedState.revision) {
						return syncedFromStream;
					}
					consecutiveTransientFailureCountByPeerId.delete(target.persistentKanbanInstanceId);
					lastReadWorkspaceBoardStore?.record(qualifiedWorkspaceId, qualifiedState, purgeGenerationAtRequestStart);
					return qualifiedState;
				} catch (error) {
					// 内部已明确判定的撤权/不可用异常必须原样透传，绝不能被下面的故障分类器误判为网络故障而把 access_denied 退回 unreachable。
					if (error instanceof PeerKanbanInstanceWorkspaceStateUnavailableError) {
						throw error;
					}
					const failure = classifyPeerKanbanInstanceIngressRequestFailure(error);
					if (failure.kind === "access_denied") {
						markPeerUnreadable(target.persistentKanbanInstanceId, {
							kind: "access_denied",
							message: failure.message,
						});
					} else if (failure.kind === "unreachable") {
						// 大看板读取超时前先做一次轻量握手复核：若所属实例在线应答，说明只是本次大读繁忙，不翻转为 unreachable。
						let peerAliveOnHandshake = false;
						let handshakeDeniedMessage: string | null = null;
						try {
							await performPeerKanbanInstanceIngressHandshakeAsAccessor(peer, {
								requestTimeoutMs: handshakeProbeTimeoutMs,
							});
							peerAliveOnHandshake = true;
						} catch (handshakeError) {
							const handshakeFailure = classifyPeerKanbanInstanceIngressRequestFailure(handshakeError);
							if (handshakeFailure.kind === "access_denied") {
								handshakeDeniedMessage = handshakeFailure.message;
							}
						}
						if (handshakeDeniedMessage !== null) {
							markPeerUnreadable(target.persistentKanbanInstanceId, {
								kind: "access_denied",
								message: handshakeDeniedMessage,
							});
							throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
								"owning_peer_kanban_instance_access_denied",
								handshakeDeniedMessage,
							);
						}
						if (peerAliveOnHandshake) {
							consecutiveTransientFailureCountByPeerId.delete(target.persistentKanbanInstanceId);
						} else {
							recordTransientUnreachableFailureWithHysteresis(
								target.persistentKanbanInstanceId,
								failure.message,
							);
						}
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
		close: () => {
			for (const timer of streamDisconnectGraceTimerByPeerId.values()) clearTimeout(timer);
			streamDisconnectGraceTimerByPeerId.clear();
			streamClientManager?.close();
		},
	};
}
