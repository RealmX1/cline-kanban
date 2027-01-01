import { createHash } from "node:crypto";
import type { TaskConversationHistoryCacheStore } from "../agent-session-history/task-conversation-history-cache-store";
import type {
	RuntimeLiveTaskResourceUsageSnapshot,
	RuntimeProjectSummary,
	RuntimeProjectUnavailableReason,
	RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import type {
	PeerKanbanInstanceReachabilityFailureReasonCode,
	PeerKanbanInstanceStateTransport,
} from "../core/peer-kanban-instance-access-contract";
import type {
	PeerKanbanInstanceOwningAdvertisedAccess,
	PeerKanbanInstanceProjectCatalog,
} from "../core/peer-kanban-instance-project-catalog-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	type NormalizedPairedPeerKanbanInstanceRecordWithAccessToken,
	resolveEffectiveEndpointOfPairedPeerRecord,
	summarizePairedPeerRecord,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { performPeerKanbanInstanceIngressHandshakeAsAccessor } from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import {
	clearRuntimePeerKanbanInstanceTracking,
	getPeerKanbanInstanceConfigurationGeneration,
	getRuntimeActiveIngressEndpointIdForPeer,
	recordLastObservedOwningDisplayNameForPeer,
	recordRuntimePeerKanbanInstanceLiveObservation,
	setRuntimeActiveIngressEndpointIdForPeer,
} from "../peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS,
	type PeerKanbanInstanceIngressRequestFailureKind,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { resolvePeerKanbanInstanceTransportSecurityMode } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport";
import type { PeerKanbanInstanceLastReadTokenUsageStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-token-usage-store";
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
// 多端点热切换与容错隔离：
// - 一台对端慢或挂起（休眠、网络丢包）不能拖慢其他对端，也不能拖慢本机；
// - 401 撤权与 TLS 证书指纹不匹配立即生效并阻断，绝不触发自动切换或盲目重试，也不被主端点超时覆盖；
// - auto_failover 模式下：仅 local_tunnel_port_not_listening 立即试探备用端点；普通超时/远端断连严格遵守滞回，
//   达到连续失败阈值或状态流宽限期到期仍未恢复时才切备用端点；被动切到备用端点后按配置代次守护并低频探测
//   更高优先级端点，连续成功 2 次后自动平滑回切（用户主动 endpoints use 切到的持久首选绝不被自动改回）；
// - 每次用户手动修改端点配置都会推进 configurationGeneration，使迟到的自动探测与旧在途读取立即作废。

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
	primaryEndpointRecoveryProbeIntervalMs?: number;
	primaryEndpointRecoveryConsecutiveSuccessesRequired?: number;
	enablePeerStateStreamWebSocket?: boolean;
}

export interface PeerKanbanInstanceRuntimeStateSource {
	// 重新读取各已配对实例的项目目录（已连上状态流的对端跳过 HTTP 目录轮询；读不到的对端按退避跳过）。
	// 传入 onlyPersistentKanbanInstanceId 时仅等待目标对端，避免被其他无关离线对端阻塞。
	refreshProjectCatalogs: (options?: { onlyPersistentKanbanInstanceId?: string }) => Promise<boolean>;
	setProjectCatalogsChangedListener: (listener: (() => void) | null) => void;
	setWorkspaceStateUpdatedListener?: (
		listener: ((qualifiedWorkspaceId: string, workspaceState: RuntimeWorkspaceStateResponse) => void) | null,
	) => void;
	setTaskSessionSummariesUpdatedListener?: (
		listener: ((qualifiedWorkspaceId: string, summaries: RuntimeTaskSessionSummary[]) => void) | null,
	) => void;
	setTaskResourceUsageSnapshotsUpdatedListener?: (
		listener: ((qualifiedWorkspaceId: string, snapshots: RuntimeLiveTaskResourceUsageSnapshot[]) => void) | null,
	) => void;
	setQueuedTaskPromptDeliveriesUpdatedListener?: (
		listener:
			| ((
					qualifiedWorkspaceId: string,
					projectedEntriesByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
			  ) => void)
			| null,
	) => void;
	setPeerUnreadHandoffTasksUpdatedListener?: (
		listener: ((peerUnreadHandoffTaskIdsByWorkspaceId: Record<string, string[]>) => void) | null,
	) => void;
	setPeerReachabilityChangedListener?: (listener: ((changedPeerIds: readonly string[]) => void) | null) => void;
	getPeerUnreadHandoffTaskIdsByWorkspaceId?: () => Record<string, string[]>;
	isPeerKnownUnavailable?: (persistentKanbanInstanceId: string) => boolean;
	getPeerConnectionGeneration?: (persistentKanbanInstanceId: string) => number;
	setActiveStreamConsumption?: (active: boolean) => void;
	setWatchedPeerWorkspaceIds?: (workspaceIds: ReadonlySet<string>) => void;
	isWorkspaceSyncedByPeerStateStream?: (qualifiedWorkspaceId: string) => boolean;
	getSyncedWorkspaceState?: (qualifiedWorkspaceId: string) => RuntimeWorkspaceStateResponse | null;
	// 判断目标远端项目所属对端的权威在线目录是否尚未送达（例如刚完成 WS 握手尚未收到 peer_projects_updated、
	// 目录读取仍在途或对端当前离线无权威目录）。用于防止把有效远端项目误判为「已删除」而切回本机项目。
	isPeerProjectDirectoryPending?: (qualifiedWorkspaceId: string) => boolean;
	// 穿透退避立即重检某个对端（支持传 peerId 或限定项目 ID；传 null 重检全部对端）。
	forceRecheckPeer?: (peerIdOrQualifiedWorkspaceId: string | null) => Promise<boolean>;
	// 上次读取到的各实例项目，项目 ID 带实例限定，并标明所属实例与可达性。
	listPeerProjectSummaries: () => RuntimeProjectSummary[];
	// 读取一个远端项目当前的看板状态（项目 ID 已换成带限定的）。读不到时抛 PeerKanbanInstanceWorkspaceStateUnavailableError。
	readWorkspaceState: (qualifiedWorkspaceId: string) => Promise<RuntimeWorkspaceStateResponse>;
	// 浏览器首帧打开远端项目专用：若所属对端 state_stream_ws 已连通，优先复用暖 WS 按需拉取首帧（零冷 TLS 握手），
	// 流未连、超时或断连时无缝回退 HTTP readWorkspaceState。
	readWorkspaceStatePreferringPeerStateStream?: (
		qualifiedWorkspaceId: string,
		options?: { streamWaitTimeoutMs?: number },
	) => Promise<RuntimeWorkspaceStateResponse>;
	close?: () => void;
}

type AutoFailoverOutcome = "switched" | "aborted_by_security_or_revocation" | "stale_configuration" | "none_available";

function toProjectSummaries(
	catalog: PeerKanbanInstanceProjectCatalog,
	record: NormalizedPairedPeerKanbanInstanceRecordWithAccessToken | undefined,
	activeStateTransport: PeerKanbanInstanceStateTransport,
): RuntimeProjectSummary[] {
	const effectiveEndpoint = record ? resolveEffectiveEndpointOfPairedPeerRecord(record) : null;
	// 不可达或探测报错时仍保留实际生效的路由端点，避免失败的备用探测 endpointId 覆盖当前活跃路由标识。
	const activeBaseUrl =
		catalog.reachability.status === "reachable"
			? (catalog.reachability.activeBaseUrl ?? effectiveEndpoint?.baseUrl ?? catalog.peer.ingressBaseUrl)
			: (effectiveEndpoint?.baseUrl ?? catalog.peer.ingressBaseUrl);
	const activeEndpointId =
		catalog.reachability.status === "reachable"
			? (catalog.reachability.activeEndpointId ?? effectiveEndpoint?.id ?? null)
			: (effectiveEndpoint?.id ?? null);
	const matchedEndpoint =
		(activeEndpointId ? record?.ingressEndpoints.find((entry) => entry.id === activeEndpointId) : undefined) ??
		effectiveEndpoint;
	const transportSecurityMode =
		catalog.reachability.status === "reachable" && catalog.reachability.transportSecurityMode
			? catalog.reachability.transportSecurityMode
			: resolvePeerKanbanInstanceTransportSecurityMode(activeBaseUrl, record?.tlsCertificateSha256Fingerprint);
	const owningPeerKanbanInstance = {
		persistentKanbanInstanceId: catalog.peer.persistentKanbanInstanceId,
		displayName: record?.displayName ?? catalog.peer.displayName,
		grantId: catalog.peer.grantId,
		reachabilityStatus: catalog.reachability.status,
		lastSuccessfulReadAtEpochMs: catalog.lastSuccessfulReadAtEpochMs,
		grantedPermissionLevel: catalog.owningInstanceAdvertisedAccess?.grantedPermissionLevel ?? null,
		acceptsNewTasksFromPeerInstances:
			catalog.owningInstanceAdvertisedAccess?.acceptsNewTasksFromPeerInstances ?? null,
		releasesTasksToPeerInstances: catalog.owningInstanceAdvertisedAccess?.releasesTasksToPeerInstances ?? null,
		acceptsPeerFileTransfers: catalog.owningInstanceAdvertisedAccess?.acceptsPeerFileTransfers ?? null,
		peerProtocolVersionCompatible: catalog.owningInstanceAdvertisedAccess?.peerProtocolVersionCompatible ?? null,
		supportsTaskVisualizationRead: catalog.owningInstanceAdvertisedAccess?.supportsTaskVisualizationRead,
		supportsTaskWorkspaceFiles: catalog.owningInstanceAdvertisedAccess?.supportsTaskWorkspaceFiles,
		supportsTaskInterruptionDetails: catalog.owningInstanceAdvertisedAccess?.supportsTaskInterruptionDetails,
		supportsTaskEvidenceSearch: catalog.owningInstanceAdvertisedAccess?.supportsTaskEvidenceSearch,
		supportsTaskSubtitle: catalog.owningInstanceAdvertisedAccess?.supportsTaskSubtitle,
		supportsGitRepositoryInfo: catalog.owningInstanceAdvertisedAccess?.supportsGitRepositoryInfo,
		supportsTaskEvidenceFilter: catalog.owningInstanceAdvertisedAccess?.supportsTaskEvidenceFilter,
		supportsTaskDeployment: catalog.owningInstanceAdvertisedAccess?.supportsTaskDeployment,
		defaultAgentId: catalog.owningInstanceAdvertisedAccess?.defaultAgentId ?? null,
		...(catalog.owningInstanceAdvertisedAccess?.installedAgentIds !== undefined
			? { installedAgentIds: catalog.owningInstanceAdvertisedAccess.installedAgentIds }
			: {}),
		reachabilityFailureReasonCode:
			catalog.reachability.status === "reachable" ? null : (catalog.reachability.failureReasonCode ?? null),
		activeIngressEndpointId: matchedEndpoint?.id ?? activeEndpointId,
		activeIngressEndpointLabel: matchedEndpoint?.label ?? null,
		activeIngressEndpointBaseUrl: activeBaseUrl,
		configuredIngressEndpointCount: record?.ingressEndpoints.length ?? 1,
		transportSecurityMode,
		activeStateTransport,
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
const DEFAULT_PEER_STATE_STREAM_INITIAL_SNAPSHOT_WAIT_MS = 8_000;
// 跨洋 / DERP 链路冷 TLS 握手实测 5–8.75s；3s 复核必然误判离线，放宽至 8s。
const DEFAULT_HANDSHAKE_PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_CONSECUTIVE_TRANSIENT_FAILURES_BEFORE_UNREACHABLE = 3;
const DEFAULT_STREAM_DISCONNECT_GRACE_MS = 8_000;
const DEFAULT_ACTIVE_CATALOG_RETRY_INITIAL_DELAY_MS = 2_000;
const DEFAULT_ACTIVE_CATALOG_RETRY_MAXIMUM_DELAY_MS = 15_000;
const DEFAULT_IDLE_CATALOG_RETRY_INITIAL_DELAY_MS = 10_000;
const DEFAULT_IDLE_CATALOG_RETRY_MAXIMUM_DELAY_MS = 60_000;
const DEFAULT_PRIMARY_ENDPOINT_RECOVERY_PROBE_INTERVAL_MS = 30_000;
const DEFAULT_PRIMARY_ENDPOINT_RECOVERY_CONSECUTIVE_SUCCESSES_REQUIRED = 2;

// 变化判定不含读取时间：对端在线时每次读取都会刷新它，按它判定会让每个连接每 10 秒收到一次毫无变化的项目列表。
// 可达性、故障原因或活跃端点翻转时整份条目照常下发，里面带着当时最新的读取时间。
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
		lastReadTokenUsageStore?: PeerKanbanInstanceLastReadTokenUsageStore | null;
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
	const primaryEndpointRecoveryProbeIntervalMs =
		options.timing?.primaryEndpointRecoveryProbeIntervalMs ?? DEFAULT_PRIMARY_ENDPOINT_RECOVERY_PROBE_INTERVAL_MS;
	const primaryEndpointRecoveryConsecutiveSuccessesRequired = Math.max(
		1,
		options.timing?.primaryEndpointRecoveryConsecutiveSuccessesRequired ??
			DEFAULT_PRIMARY_ENDPOINT_RECOVERY_CONSECUTIVE_SUCCESSES_REQUIRED,
	);
	const enablePeerStateStreamWebSocket = options.timing?.enablePeerStateStreamWebSocket ?? true;

	const lastReadWorkspaceBoardStore = options.lastReadWorkspaceBoardStore ?? null;
	const lastReadTokenUsageStore = options.lastReadTokenUsageStore ?? null;
	const taskConversationHistoryCacheStore = options.taskConversationHistoryCacheStore ?? null;
	const forgetLastReadBoardsAfterAccessDenied = (peerId: string) => {
		void lastReadWorkspaceBoardStore?.removeAllOfPeer(peerId).catch(() => undefined);
		void lastReadTokenUsageStore?.removeAllOfPeer(peerId).catch(() => undefined);
		void taskConversationHistoryCacheStore?.removeAllOfPeer(peerId).catch(() => undefined);
	};

	const catalogByPeerId = new Map<string, PeerKanbanInstanceProjectCatalog>();
	const pairedPeerRecordByPeerId = new Map<string, NormalizedPairedPeerKanbanInstanceRecordWithAccessToken>();
	let pairedPeerIdsInOrder: string[] = [];
	const catalogReadInFlightByPeerId = new Map<string, Promise<boolean>>();
	const catalogRetryByPeerId = new Map<string, { delayMs: number; nextAttemptAtEpochMs: number }>();
	const consecutiveTransientFailureCountByPeerId = new Map<string, number>();
	const catalogMutationGenerationByPeerId = new Map<string, number>();
	const lastPersistedProjectLevelSnapshotJsonByPeerId = new Map<string, string>();
	const streamDisconnectGraceTimerByPeerId = new Map<string, NodeJS.Timeout>();
	const latestStreamDisconnectDiagnosisByPeerId = new Map<
		string,
		{ reason: string; reasonCode?: PeerKanbanInstanceReachabilityFailureReasonCode }
	>();
	const workspaceStateReadInFlightByWorkspaceId = new Map<
		string,
		{ configGeneration: number; promise: Promise<RuntimeWorkspaceStateResponse> }
	>();
	const failoverInFlightByPeerId = new Map<
		string,
		{ configGeneration: number; promise: Promise<AutoFailoverOutcome> }
	>();
	const primaryRecoveryTimerByPeerId = new Map<string, NodeJS.Timeout>();
	const primaryRecoveryInFlightByPeerId = new Set<string>();
	const primaryRecoveryConsecutiveSuccessesByPeerAndEndpoint = new Map<string, number>();
	const lastObservedLatencyMsByPeerId = new Map<string, number>();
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
	let taskResourceUsageSnapshotsUpdatedListener:
		| ((qualifiedWorkspaceId: string, snapshots: RuntimeLiveTaskResourceUsageSnapshot[]) => void)
		| null = null;
	let queuedTaskPromptDeliveriesUpdatedListener:
		| ((
				qualifiedWorkspaceId: string,
				projectedEntriesByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
		  ) => void)
		| null = null;
	let peerUnreadHandoffTasksUpdatedListener:
		| ((peerUnreadHandoffTaskIdsByWorkspaceId: Record<string, string[]>) => void)
		| null = null;
	let peerReachabilityChangedListener: ((changedPeerIds: readonly string[]) => void) | null = null;
	const unreadHandoffTaskIdsByPeerId = new Map<string, Map<string, string[]>>();
	const peerConnectionGenerationByPeerId = new Map<string, number>();
	const lastEmittedPeerReachabilitySignatureByPeerId = new Map<string, string>();
	let lastPeerUnreadHandoffFingerprint = "{}";

	const emitPeerReachabilityChangesIfNeeded = (): void => {
		const nextSignatureByPeerId = new Map<string, string>();
		for (const peerId of pairedPeerIdsInOrder) {
			const catalog = catalogByPeerId.get(peerId);
			const reachabilityStatus = catalog?.reachability.status ?? "pending";
			const protocolCompatible = catalog?.owningInstanceAdvertisedAccess?.peerProtocolVersionCompatible ?? "unknown";
			const connectionGeneration = peerConnectionGenerationByPeerId.get(peerId) ?? 0;
			nextSignatureByPeerId.set(peerId, `${reachabilityStatus}:${protocolCompatible}:${connectionGeneration}`);
		}
		const changedPeerIds: string[] = [];
		for (const [peerId, nextSignature] of nextSignatureByPeerId) {
			if (lastEmittedPeerReachabilitySignatureByPeerId.get(peerId) !== nextSignature) {
				changedPeerIds.push(peerId);
			}
		}
		for (const previousPeerId of lastEmittedPeerReachabilitySignatureByPeerId.keys()) {
			if (!nextSignatureByPeerId.has(previousPeerId)) {
				changedPeerIds.push(previousPeerId);
			}
		}
		lastEmittedPeerReachabilitySignatureByPeerId.clear();
		for (const [peerId, signature] of nextSignatureByPeerId) {
			lastEmittedPeerReachabilitySignatureByPeerId.set(peerId, signature);
		}
		if (changedPeerIds.length > 0) {
			peerReachabilityChangedListener?.(changedPeerIds);
		}
	};

	const bumpPeerConnectionGeneration = (peerId: string, options: { emitImmediately?: boolean } = {}): void => {
		peerConnectionGenerationByPeerId.set(peerId, (peerConnectionGenerationByPeerId.get(peerId) ?? 0) + 1);
		if (options.emitImmediately) {
			emitPeerReachabilityChangesIfNeeded();
		}
	};

	const buildAggregatedPeerUnreadHandoffTaskIdsByWorkspaceId = (): Record<string, string[]> => {
		const entries: Array<[string, string[]]> = [];
		for (const workspaceMap of unreadHandoffTaskIdsByPeerId.values()) {
			for (const [qualifiedWorkspaceId, taskIds] of workspaceMap) {
				if (taskIds.length > 0) {
					entries.push([qualifiedWorkspaceId, [...taskIds]]);
				}
			}
		}
		entries.sort(([left], [right]) => left.localeCompare(right, "en"));
		return Object.fromEntries(entries);
	};

	const emitPeerUnreadHandoffTasksUpdatedIfChanged = (): void => {
		const aggregated = buildAggregatedPeerUnreadHandoffTaskIdsByWorkspaceId();
		const nextFingerprint = JSON.stringify(aggregated);
		if (nextFingerprint === lastPeerUnreadHandoffFingerprint) return;
		lastPeerUnreadHandoffFingerprint = nextFingerprint;
		peerUnreadHandoffTasksUpdatedListener?.(aggregated);
	};

	const clearUnreadHandoffTasksOfPeer = (peerId: string): void => {
		if (unreadHandoffTaskIdsByPeerId.delete(peerId)) {
			emitPeerUnreadHandoffTasksUpdatedIfChanged();
		}
	};
	let streamConsumptionActive = false;
	let closed = false;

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

	const clearPrimaryRecoveryTimer = (peerId: string): void => {
		const timer = primaryRecoveryTimerByPeerId.get(peerId);
		if (timer) {
			clearTimeout(timer);
			primaryRecoveryTimerByPeerId.delete(peerId);
		}
		for (const key of [...primaryRecoveryConsecutiveSuccessesByPeerAndEndpoint.keys()]) {
			if (key.startsWith(`${peerId}:`)) primaryRecoveryConsecutiveSuccessesByPeerAndEndpoint.delete(key);
		}
	};

	const resolveActiveStateTransportForPeer = (
		peerId: string,
		reachabilityStatus: "reachable" | "unreachable" | "access_denied" | "peer_reported_error",
	): PeerKanbanInstanceStateTransport => {
		if (streamClientManager?.isPeerStreamConnected(peerId)) return "state_stream_ws";
		if (reachabilityStatus === "reachable") return "http_polling";
		return "disconnected";
	};

	const publishLiveObservationsToRegistry = (): void => {
		for (const peerId of pairedPeerIdsInOrder) {
			const catalog = catalogByPeerId.get(peerId);
			const record = pairedPeerRecordByPeerId.get(peerId);
			if (!catalog || !record) continue;
			const effectiveEndpoint = resolveEffectiveEndpointOfPairedPeerRecord(record);
			// activeEndpointId/BaseUrl 始终反映当前实际路由端点，不把失败的候选探测端点伪装成活跃端点。
			const activeEndpointId =
				catalog.reachability.status === "reachable"
					? (catalog.reachability.activeEndpointId ?? effectiveEndpoint.id)
					: effectiveEndpoint.id;
			const activeEndpointBaseUrl =
				catalog.reachability.status === "reachable"
					? (catalog.reachability.activeBaseUrl ?? effectiveEndpoint.baseUrl)
					: effectiveEndpoint.baseUrl;
			recordRuntimePeerKanbanInstanceLiveObservation(peerId, {
				reachabilityStatus: catalog.reachability.status,
				reachabilityFailureReasonCode:
					catalog.reachability.status === "reachable" ? null : (catalog.reachability.failureReasonCode ?? null),
				reachabilityMessage: catalog.reachability.status === "reachable" ? null : catalog.reachability.message,
				lastSuccessfulReadAtEpochMs: catalog.lastSuccessfulReadAtEpochMs,
				activeEndpointId,
				activeEndpointBaseUrl,
				activeStateTransport: resolveActiveStateTransportForPeer(peerId, catalog.reachability.status),
				grantedPermissionLevel: catalog.owningInstanceAdvertisedAccess?.grantedPermissionLevel ?? null,
				acceptsNewTasksFromPeerInstances:
					catalog.owningInstanceAdvertisedAccess?.acceptsNewTasksFromPeerInstances ?? null,
				releasesTasksToPeerInstances: catalog.owningInstanceAdvertisedAccess?.releasesTasksToPeerInstances ?? null,
				acceptsPeerFileTransfers: catalog.owningInstanceAdvertisedAccess?.acceptsPeerFileTransfers ?? null,
				peerProtocolVersionCompatible:
					catalog.owningInstanceAdvertisedAccess?.peerProtocolVersionCompatible ?? null,
				lastObservedRoundTripLatencyMs: lastObservedLatencyMsByPeerId.get(peerId) ?? null,
			});
		}
	};

	const recomputeAndNotifyIfChanged = (): boolean => {
		// 单一不变式：无论通过状态流、HTTP 目录探测还是停用重连判定，凡是不再配对、不可达或协议不兼容的对端，
		// 均立刻清除其内存未读交棒红点集合，杜绝离线/撤权后的旧红点残留。
		let clearedStaleUnread = false;
		for (const peerId of [...unreadHandoffTaskIdsByPeerId.keys()]) {
			const catalog = catalogByPeerId.get(peerId);
			if (
				!pairedPeerRecordByPeerId.has(peerId) ||
				!catalog ||
				catalog.reachability.status !== "reachable" ||
				catalog.owningInstanceAdvertisedAccess?.peerProtocolVersionCompatible === false
			) {
				unreadHandoffTaskIdsByPeerId.delete(peerId);
				clearedStaleUnread = true;
			}
		}
		if (clearedStaleUnread) {
			emitPeerUnreadHandoffTasksUpdatedIfChanged();
		}
		const previousSummaries = new Map(projectSummaries.map((summary) => [summary.id, summary]));
		projectSummaries = pairedPeerIdsInOrder.flatMap((peerId) => {
			const catalog = catalogByPeerId.get(peerId);
			if (!catalog) return [];
			const record = pairedPeerRecordByPeerId.get(peerId);
			const activeStateTransport = resolveActiveStateTransportForPeer(peerId, catalog.reachability.status);
			const summaries = toProjectSummaries(catalog, record, activeStateTransport);
			if (catalog.reachability.status === "reachable") return summaries;
			// 只展示同一授权存续期间的最后记录。撤权或协议错误立即丢弃，重连后以新目录为准。
			for (const summary of summaries) {
				const previous = previousSummaries.get(summary.id);
				if (
					catalog.reachability.status === "unreachable" &&
					previous?.owningPeerKanbanInstance?.grantId === catalog.peer.grantId &&
					previous?.mainlineTestTrainWarnings
				) {
					summary.mainlineTestTrainWarnings = previous.mainlineTestTrainWarnings;
				} else delete summary.mainlineTestTrainWarnings;
			}
			return summaries;
		});
		publishLiveObservationsToRegistry();
		emitPeerReachabilityChangesIfNeeded();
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

	// 仅在发生被动 auto_failover（运行态覆盖与持久首选不同）时启动高优先级恢复探测，
	// 绝不把用户手动 `endpoints use` 选中的持久首选端点偷偷回切走。
	const listRecoveryCandidatesForPassivelyFailedOverPeer = (
		record: NormalizedPairedPeerKanbanInstanceRecordWithAccessToken,
	) => {
		const runtimeOverrideId = getRuntimeActiveIngressEndpointIdForPeer(record.persistentKanbanInstanceId);
		if (!runtimeOverrideId || runtimeOverrideId === record.activeIngressEndpointId) return [];
		const currentIndex = record.ingressEndpoints.findIndex((entry) => entry.id === runtimeOverrideId);
		if (currentIndex < 0) return [];
		const candidates: typeof record.ingressEndpoints = [];
		const preferredEndpoint = record.ingressEndpoints.find((entry) => entry.id === record.activeIngressEndpointId);
		if (preferredEndpoint && preferredEndpoint.id !== runtimeOverrideId) {
			candidates.push(preferredEndpoint);
		}
		for (let index = 0; index < currentIndex; index += 1) {
			const entry = record.ingressEndpoints[index];
			if (entry && !candidates.some((item) => item.id === entry.id)) {
				candidates.push(entry);
			}
		}
		return candidates;
	};

	const ensurePrimaryEndpointRecoveryProbeRunning = (peerId: string): void => {
		if (closed) return;
		const record = pairedPeerRecordByPeerId.get(peerId);
		if (!record || record.endpointSelectionMode !== "auto_failover" || record.ingressEndpoints.length <= 1) {
			clearPrimaryRecoveryTimer(peerId);
			return;
		}
		if (listRecoveryCandidatesForPassivelyFailedOverPeer(record).length === 0) {
			clearPrimaryRecoveryTimer(peerId);
			return;
		}
		if (primaryRecoveryTimerByPeerId.has(peerId)) return;
		const timer = setInterval(() => {
			void probeHigherPriorityEndpointsForRecovery(peerId);
		}, primaryEndpointRecoveryProbeIntervalMs);
		timer.unref();
		primaryRecoveryTimerByPeerId.set(peerId, timer);
	};

	const probeHigherPriorityEndpointsForRecovery = async (peerId: string): Promise<void> => {
		if (closed || primaryRecoveryInFlightByPeerId.has(peerId)) return;
		primaryRecoveryInFlightByPeerId.add(peerId);
		try {
			const record = pairedPeerRecordByPeerId.get(peerId);
			if (!record || record.endpointSelectionMode !== "auto_failover" || record.ingressEndpoints.length <= 1) {
				clearPrimaryRecoveryTimer(peerId);
				return;
			}
			const candidates = listRecoveryCandidatesForPassivelyFailedOverPeer(record);
			if (candidates.length === 0) {
				clearPrimaryRecoveryTimer(peerId);
				return;
			}
			const configGenAtStart = getPeerKanbanInstanceConfigurationGeneration(peerId);
			for (const candidate of candidates) {
				const counterKey = `${peerId}:${candidate.id}`;
				const outbound = {
					...buildOutboundEndpointFromPairedPeerRecord(record, candidate),
					shouldObserveAccessTokenRejection: () =>
						!closed && getPeerKanbanInstanceConfigurationGeneration(peerId) === configGenAtStart,
				};
				const startedAt = Date.now();
				try {
					const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(outbound, {
						requestTimeoutMs: handshakeProbeTimeoutMs,
					});
					// 若探测期间用户改了端点配置或切到 manual，本次旧探测立即作废。
					const latestRecord = pairedPeerRecordByPeerId.get(peerId);
					if (
						closed ||
						getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenAtStart ||
						!latestRecord ||
						latestRecord.endpointSelectionMode !== "auto_failover" ||
						!latestRecord.ingressEndpoints.some((entry) => entry.id === candidate.id)
					) {
						return;
					}
					if (handshake.owningPersistentKanbanInstanceId !== latestRecord.persistentKanbanInstanceId) {
						primaryRecoveryConsecutiveSuccessesByPeerAndEndpoint.delete(counterKey);
						continue;
					}
					recordLastObservedOwningDisplayNameForPeer(peerId, handshake.owningDisplayName);
					lastObservedLatencyMsByPeerId.set(peerId, Math.max(0, Date.now() - startedAt));
					const successes = (primaryRecoveryConsecutiveSuccessesByPeerAndEndpoint.get(counterKey) ?? 0) + 1;
					primaryRecoveryConsecutiveSuccessesByPeerAndEndpoint.set(counterKey, successes);
					if (successes >= primaryEndpointRecoveryConsecutiveSuccessesRequired) {
						// 连续探测健康通过：自动平滑回切到持久首选或更高优先级端点。
						const returningToPreferred = candidate.id === latestRecord.activeIngressEndpointId;
						setRuntimeActiveIngressEndpointIdForPeer(peerId, returningToPreferred ? null : candidate.id);
						primaryRecoveryConsecutiveSuccessesByPeerAndEndpoint.delete(counterKey);
						if (returningToPreferred) clearPrimaryRecoveryTimer(peerId);
						consecutiveTransientFailureCountByPeerId.delete(peerId);
						catalogRetryByPeerId.delete(peerId);
						streamClientManager?.forceReconnectPeer(peerId);
						void refreshCatalogOfOnePeer(latestRecord, {
							bypassRetryBackoff: true,
							forceEvenIfStreamConnected: true,
							ignoreExistingInFlight: true,
						});
						return;
					}
					return;
				} catch {
					primaryRecoveryConsecutiveSuccessesByPeerAndEndpoint.delete(counterKey);
				}
			}
		} finally {
			primaryRecoveryInFlightByPeerId.delete(peerId);
		}
	};

	const tryAutoFailoverToAlternativeEndpoint = (
		record: NormalizedPairedPeerKanbanInstanceRecordWithAccessToken,
		failedEndpointId: string,
	): Promise<AutoFailoverOutcome> => {
		const peerId = record.persistentKanbanInstanceId;
		if (closed || record.endpointSelectionMode !== "auto_failover" || record.ingressEndpoints.length <= 1) {
			return Promise.resolve("none_available");
		}
		const configGenAtStart = getPeerKanbanInstanceConfigurationGeneration(peerId);
		const existing = failoverInFlightByPeerId.get(peerId);
		if (existing && existing.configGeneration === configGenAtStart) return existing.promise;
		let run: Promise<AutoFailoverOutcome> | null = null;
		run = (async (): Promise<AutoFailoverOutcome> => {
			for (const candidate of record.ingressEndpoints) {
				if (candidate.id === failedEndpointId) continue;
				if (closed || getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenAtStart) {
					return "stale_configuration";
				}
				const outbound = {
					...buildOutboundEndpointFromPairedPeerRecord(record, candidate),
					shouldObserveAccessTokenRejection: () =>
						!closed && getPeerKanbanInstanceConfigurationGeneration(peerId) === configGenAtStart,
				};
				const startedAt = Date.now();
				try {
					const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(outbound, {
						requestTimeoutMs: handshakeProbeTimeoutMs,
					});
					// 收到握手回包后必须复核配置代次与最新模式，防止迟到探针覆盖用户手动切好的端点。
					const latestRecord = pairedPeerRecordByPeerId.get(peerId);
					if (
						closed ||
						getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenAtStart ||
						!latestRecord ||
						latestRecord.endpointSelectionMode !== "auto_failover" ||
						!latestRecord.ingressEndpoints.some((entry) => entry.id === candidate.id)
					) {
						return "stale_configuration";
					}
					if (handshake.owningPersistentKanbanInstanceId !== latestRecord.persistentKanbanInstanceId) continue;
					recordLastObservedOwningDisplayNameForPeer(peerId, handshake.owningDisplayName);
					lastObservedLatencyMsByPeerId.set(peerId, Math.max(0, Date.now() - startedAt));
					setRuntimeActiveIngressEndpointIdForPeer(
						peerId,
						candidate.id === latestRecord.activeIngressEndpointId ? null : candidate.id,
					);
					consecutiveTransientFailureCountByPeerId.delete(peerId);
					catalogRetryByPeerId.delete(peerId);
					latestStreamDisconnectDiagnosisByPeerId.delete(peerId);
					ensurePrimaryEndpointRecoveryProbeRunning(peerId);
					streamClientManager?.forceReconnectPeer(peerId);
					return "switched";
				} catch (probeError) {
					if (closed || getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenAtStart) {
						return "stale_configuration";
					}
					const classified = classifyPeerKanbanInstanceIngressRequestFailure(probeError, {
						ingressBaseUrl: candidate.baseUrl,
					});
					if (classified.kind === "access_denied") {
						markPeerUnreadable(peerId, {
							kind: "access_denied",
							reasonCode: classified.reasonCode,
							message: classified.message,
							testedEndpointId: candidate.id,
							testedBaseUrl: candidate.baseUrl,
						});
						return "aborted_by_security_or_revocation";
					}
					if (classified.reasonCode === "tls_certificate_mismatch") {
						bumpCatalogMutationGeneration(peerId);
						markPeerUnreadable(peerId, {
							kind: "peer_reported_error",
							reasonCode: classified.reasonCode,
							message: classified.message,
							testedEndpointId: candidate.id,
							testedBaseUrl: candidate.baseUrl,
						});
						return "aborted_by_security_or_revocation";
					}
				}
			}
			return "none_available";
		})().finally(() => {
			if (run && failoverInFlightByPeerId.get(peerId)?.promise === run) {
				failoverInFlightByPeerId.delete(peerId);
			}
		});
		failoverInFlightByPeerId.set(peerId, { configGeneration: configGenAtStart, promise: run });
		return run;
	};

	const markPeerUnreadable = (
		peerId: string,
		failure: {
			kind: "unreachable" | "access_denied" | "peer_reported_error";
			reasonCode?: PeerKanbanInstanceReachabilityFailureReasonCode;
			message: string;
			testedEndpointId?: string | null;
			testedBaseUrl?: string;
		},
	): boolean => {
		clearStreamDisconnectGraceTimer(peerId);
		clearUnreadHandoffTasksOfPeer(peerId);
		if (failure.kind === "access_denied") {
			bumpCatalogMutationGeneration(peerId);
			forgetLastReadBoardsAfterAccessDenied(peerId);
			consecutiveTransientFailureCountByPeerId.delete(peerId);
		} else if (failure.reasonCode === "tls_certificate_mismatch") {
			bumpCatalogMutationGeneration(peerId);
			consecutiveTransientFailureCountByPeerId.delete(peerId);
		}
		const record = pairedPeerRecordByPeerId.get(peerId);
		const effectiveEndpoint = record ? resolveEffectiveEndpointOfPairedPeerRecord(record) : null;
		const testedEndpointId = failure.testedEndpointId ?? effectiveEndpoint?.id ?? null;
		const testedBaseUrl = failure.testedBaseUrl ?? effectiveEndpoint?.baseUrl;
		const known = catalogByPeerId.get(peerId);
		// 临时不可达（unreachable）保留上次已知的权限档位与能力声明，避免前端把 read/operate 误判成
		// null 而卸载文档阅读器并反向盲连终端；撤权（access_denied）与协议/服务端错误仍立即清空。
		const nextAdvertisedAccess =
			failure.kind === "unreachable" ? (known?.owningInstanceAdvertisedAccess ?? null) : null;
		const nextReachability = {
			status: failure.kind,
			...(failure.reasonCode ? { failureReasonCode: failure.reasonCode } : {}),
			testedEndpointId,
			...(testedBaseUrl ? { testedBaseUrl } : {}),
			message: failure.message,
		} as const;
		if (known) {
			const sameReasonCode =
				known.reachability.status !== "reachable" &&
				known.reachability.failureReasonCode === failure.reasonCode &&
				known.reachability.testedEndpointId === testedEndpointId;
			if (
				known.reachability.status === failure.kind &&
				known.reachability.message === failure.message &&
				sameReasonCode &&
				known.owningInstanceAdvertisedAccess === nextAdvertisedAccess
			) {
				scheduleCatalogRetry(peerId);
				return false;
			}
			catalogByPeerId.set(peerId, {
				...known,
				reachability: nextReachability,
				projectsAreFromLastSuccessfulRead: known.projects.length > 0,
				owningInstanceAdvertisedAccess: nextAdvertisedAccess,
				projects: known.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary),
			});
			scheduleCatalogRetry(peerId);
			return recomputeAndNotifyIfChanged();
		}
		if (!record) return false;
		catalogByPeerId.set(peerId, {
			peer: summarizePairedPeerRecord(record),
			reachability: nextReachability,
			lastSuccessfulReadAtEpochMs: null,
			projectsAreFromLastSuccessfulRead: false,
			owningInstanceAdvertisedAccess: null,
			projects: [],
		});
		scheduleCatalogRetry(peerId);
		return recomputeAndNotifyIfChanged();
	};

	const recordTransientUnreachableFailureWithHysteresis = (
		peerId: string,
		message: string,
		reasonCode?: PeerKanbanInstanceReachabilityFailureReasonCode,
		testedEndpointId?: string | null,
		testedBaseUrl?: string,
	): boolean => {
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
		return markPeerUnreadable(peerId, {
			kind: "unreachable",
			reasonCode,
			message,
			testedEndpointId,
			testedBaseUrl,
		});
	};

	const applyReachableCatalogFromPeerStream = (
		peerId: string,
		projects: RuntimeProjectSummary[],
		advertisedAccess: PeerKanbanInstanceOwningAdvertisedAccess,
	): void => {
		if (!pairedPeerIdsInOrder.includes(peerId)) return;
		const record = pairedPeerRecordByPeerId.get(peerId);
		if (!record) return;
		const effective = resolveEffectiveEndpointOfPairedPeerRecord(record);
		clearStreamDisconnectGraceTimer(peerId);
		latestStreamDisconnectDiagnosisByPeerId.delete(peerId);
		consecutiveTransientFailureCountByPeerId.delete(peerId);
		catalogRetryByPeerId.delete(peerId);
		bumpCatalogMutationGeneration(peerId);
		ensurePrimaryEndpointRecoveryProbeRunning(peerId);
		if (catalogByPeerId.get(peerId)?.reachability.status !== "reachable") {
			bumpPeerConnectionGeneration(peerId);
		}
		const capturedAtEpochMs = Date.now();
		catalogByPeerId.set(peerId, {
			peer: summarizePairedPeerRecord(record),
			reachability: {
				status: "reachable",
				activeEndpointId: effective.id,
				activeBaseUrl: effective.baseUrl,
				transportSecurityMode: resolvePeerKanbanInstanceTransportSecurityMode(
					effective.baseUrl,
					record.tlsCertificateSha256Fingerprint,
				),
			},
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
					latestStreamDisconnectDiagnosisByPeerId.delete(peerId);
					consecutiveTransientFailureCountByPeerId.delete(peerId);
					catalogRetryByPeerId.delete(peerId);
					ensurePrimaryEndpointRecoveryProbeRunning(peerId);
					const existing = catalogByPeerId.get(peerId);
					const record = pairedPeerRecordByPeerId.get(peerId);
					const effective = record ? resolveEffectiveEndpointOfPairedPeerRecord(record) : null;
					if (existing) {
						// 宽限期闪断重连时若目录仍为 reachable 不必重复推进连接代次；从不可达恢复时在写完目录后再由 recompute 统一发一次通知。
						if (existing.reachability.status !== "reachable") {
							bumpPeerConnectionGeneration(peerId);
						}
						catalogByPeerId.set(peerId, {
							...existing,
							reachability: {
								status: "reachable",
								...(effective ? { activeEndpointId: effective.id, activeBaseUrl: effective.baseUrl } : {}),
								...(effective && record
									? {
											transportSecurityMode: resolvePeerKanbanInstanceTransportSecurityMode(
												effective.baseUrl,
												record.tlsCertificateSha256Fingerprint,
											),
										}
									: {}),
							},
							owningInstanceAdvertisedAccess: advertisedAccess,
						});
						recomputeAndNotifyIfChanged();
					} else {
						// 尚无目录记录时只推一次连接代次，等紧随其后的首帧 peer_projects_updated 写入 reachable 目录并统一广播。
						bumpPeerConnectionGeneration(peerId, { emitImmediately: true });
					}
				},
				onProjectsUpdated: (peerId, projects, advertisedAccess) => {
					applyReachableCatalogFromPeerStream(peerId, projects, advertisedAccess);
				},
				onWorkspaceStateUpdated: (peerId, qualifiedWorkspaceId, workspaceState) => {
					clearStreamDisconnectGraceTimer(peerId);
					latestStreamDisconnectDiagnosisByPeerId.delete(peerId);
					consecutiveTransientFailureCountByPeerId.delete(peerId);
					const purgeGeneration = lastReadWorkspaceBoardStore?.currentPurgeGenerationOfPeer(peerId) ?? 0;
					lastReadWorkspaceBoardStore?.record(qualifiedWorkspaceId, workspaceState, purgeGeneration);
					workspaceStateUpdatedListener?.(qualifiedWorkspaceId, workspaceState);
				},
				onTaskSessionSummariesUpdated: (_peerId, qualifiedWorkspaceId, summaries) => {
					taskSessionSummariesUpdatedListener?.(qualifiedWorkspaceId, summaries);
				},
				onTaskResourceUsageSnapshotsUpdated: (_peerId, qualifiedWorkspaceId, snapshots) => {
					taskResourceUsageSnapshotsUpdatedListener?.(qualifiedWorkspaceId, snapshots);
				},
				onQueuedTaskPromptDeliveriesUpdated: (_peerId, qualifiedWorkspaceId, projectedEntriesByTaskId) => {
					queuedTaskPromptDeliveriesUpdatedListener?.(qualifiedWorkspaceId, projectedEntriesByTaskId);
				},
				onUnreadHandoffTasksSnapshot: (peerId, qualifiedUnreadTaskIdsByWorkspaceId) => {
					const nextWorkspaceMap = new Map<string, string[]>();
					for (const [qualifiedWorkspaceId, taskIds] of Object.entries(qualifiedUnreadTaskIdsByWorkspaceId)) {
						const normalized = [...new Set(taskIds)].sort();
						if (normalized.length > 0) {
							nextWorkspaceMap.set(qualifiedWorkspaceId, normalized);
						}
					}
					if (nextWorkspaceMap.size > 0) {
						unreadHandoffTaskIdsByPeerId.set(peerId, nextWorkspaceMap);
					} else {
						unreadHandoffTaskIdsByPeerId.delete(peerId);
					}
					emitPeerUnreadHandoffTasksUpdatedIfChanged();
				},
				onUnreadHandoffTasksUpdated: (peerId, qualifiedWorkspaceId, unreadTaskIds) => {
					const normalized = [...new Set(unreadTaskIds)].sort();
					const workspaceMap = unreadHandoffTaskIdsByPeerId.get(peerId) ?? new Map<string, string[]>();
					if (normalized.length > 0) {
						workspaceMap.set(qualifiedWorkspaceId, normalized);
						unreadHandoffTaskIdsByPeerId.set(peerId, workspaceMap);
					} else {
						workspaceMap.delete(qualifiedWorkspaceId);
						if (workspaceMap.size === 0) {
							unreadHandoffTaskIdsByPeerId.delete(peerId);
						}
					}
					emitPeerUnreadHandoffTasksUpdatedIfChanged();
				},
				onWorkspaceUnavailable: () => {
					// 单项目不可用由所属实例的 peer_projects_updated 同步其 availability；不拖累整台对端的可达性。
				},
				onAccessDenied: (peerId, message) => {
					markPeerUnreadable(peerId, {
						kind: "access_denied",
						reasonCode: "access_token_rejected",
						message,
					});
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
					markPeerUnreadable(peerId, {
						kind: "peer_reported_error",
						reasonCode: "protocol_version_mismatch",
						message,
					});
				},
				onTlsCertificateMismatch: (peerId, message) => {
					markPeerUnreadable(peerId, {
						kind: "peer_reported_error",
						reasonCode: "tls_certificate_mismatch",
						message,
					});
				},
				onStreamUnsupported: () => {
					// 旧版对端返回 404：静默回退到 HTTP 轮询，不计入失败次数。
				},
				onDisconnected: (peerId, reason, wasConnected, failureReasonCode) => {
					// 无论 wasConnected 真假都刷新最新断连诊断：例如已建立的连接断掉后 1 秒重连遇到
					// local_tunnel_port_not_listening，宽限期到期时就能报告精确的「本机转发端口未监听」。
					const previousDiagnosis = latestStreamDisconnectDiagnosisByPeerId.get(peerId);
					latestStreamDisconnectDiagnosisByPeerId.set(peerId, {
						reason,
						reasonCode: failureReasonCode ?? previousDiagnosis?.reasonCode,
					});

					const record = pairedPeerRecordByPeerId.get(peerId);
					// 只有明确观察到本机转发端口未监听时才立即试探备用端点；
					// 普通跨洋网络抖动等宽限期到期仍未重连后再试探备用，避免误切高丢包直连。
					if (
						record &&
						record.endpointSelectionMode === "auto_failover" &&
						record.ingressEndpoints.length > 1 &&
						failureReasonCode === "local_tunnel_port_not_listening"
					) {
						const failedEndpoint = resolveEffectiveEndpointOfPairedPeerRecord(record);
						void tryAutoFailoverToAlternativeEndpoint(record, failedEndpoint.id).then((outcome) => {
							if (outcome === "switched") {
								void refreshCatalogOfOnePeer(record, {
									bypassRetryBackoff: true,
									forceEvenIfStreamConnected: true,
									ignoreExistingInFlight: true,
								});
							}
						});
					}
					if (!wasConnected) return;
					const existing = catalogByPeerId.get(peerId);
					if (!existing || existing.reachability.status !== "reachable") return;
					if (streamDisconnectGraceTimerByPeerId.has(peerId)) return;
					const timer = setTimeout(() => {
						streamDisconnectGraceTimerByPeerId.delete(peerId);
						if (streamClientManager?.isPeerStreamConnected(peerId)) return;
						const latestDiagnosis = latestStreamDisconnectDiagnosisByPeerId.get(peerId);
						const latestRecord = pairedPeerRecordByPeerId.get(peerId);
						if (
							latestRecord &&
							latestRecord.endpointSelectionMode === "auto_failover" &&
							latestRecord.ingressEndpoints.length > 1 &&
							latestDiagnosis?.reasonCode !== "tls_certificate_mismatch" &&
							latestDiagnosis?.reasonCode !== "access_token_rejected"
						) {
							const failedEndpoint = resolveEffectiveEndpointOfPairedPeerRecord(latestRecord);
							void tryAutoFailoverToAlternativeEndpoint(latestRecord, failedEndpoint.id).then((outcome) => {
								if (outcome === "switched") {
									void refreshCatalogOfOnePeer(latestRecord, {
										bypassRetryBackoff: true,
										forceEvenIfStreamConnected: true,
										ignoreExistingInFlight: true,
									});
									return;
								}
								if (outcome === "aborted_by_security_or_revocation") return;
								if (streamClientManager?.isPeerStreamConnected(peerId)) return;
								const refreshedDiagnosis = latestStreamDisconnectDiagnosisByPeerId.get(peerId);
								markPeerUnreadable(peerId, {
									kind: "unreachable",
									reasonCode: refreshedDiagnosis?.reasonCode ?? failureReasonCode,
									message: refreshedDiagnosis?.reason ?? reason,
								});
							});
							return;
						}
						markPeerUnreadable(peerId, {
							kind: "unreachable",
							reasonCode: latestDiagnosis?.reasonCode ?? failureReasonCode,
							message: latestDiagnosis?.reason ?? reason,
						});
					}, streamDisconnectGraceMs);
					timer.unref();
					streamDisconnectGraceTimerByPeerId.set(peerId, timer);
				},
			})
		: null;

	const refreshCatalogOfOnePeer = (
		record: NormalizedPairedPeerKanbanInstanceRecordWithAccessToken,
		refreshOptions: {
			bypassRetryBackoff?: boolean;
			forceEvenIfStreamConnected?: boolean;
			ignoreExistingInFlight?: boolean;
		} = {},
	): Promise<boolean> => {
		const peerId = record.persistentKanbanInstanceId;
		// 仅在状态流已连接且已经至少成功拿到过一次该对端目录时跳过 HTTP 目录轮询；
		// 刚收到 peer_stream_hello 尚未收到首份 peer_projects_updated（或仅有过失败空占位）的窗口不能盲跳过。
		if (
			!refreshOptions.forceEvenIfStreamConnected &&
			streamClientManager?.isPeerStreamConnected(peerId) &&
			catalogByPeerId.get(peerId)?.lastSuccessfulReadAtEpochMs != null
		) {
			return Promise.resolve(false);
		}
		if (!refreshOptions.ignoreExistingInFlight) {
			const inFlight = catalogReadInFlightByPeerId.get(peerId);
			if (inFlight) return inFlight;
		}
		const retry = catalogRetryByPeerId.get(peerId);
		if (!refreshOptions.bypassRetryBackoff && retry && Date.now() < retry.nextAttemptAtEpochMs) {
			return Promise.resolve(false);
		}
		const mutationGenerationAtRequestStart = catalogMutationGenerationByPeerId.get(peerId) ?? 0;
		const configGenerationAtRequestStart = getPeerKanbanInstanceConfigurationGeneration(peerId);
		let read: Promise<boolean> | null = null;
		read = (async () => {
			try {
				const endpointUsed = resolveEffectiveEndpointOfPairedPeerRecord(record);
				let catalog = await readPeerKanbanInstanceProjectCatalog(record, {
					requestTimeoutMs: catalogReadTimeoutMs,
					explicitEndpoint: endpointUsed,
					// 迟到的 HTTP 目录响应不得在代际已前进（如状态流先收到更新、配置变更或撤权）后覆盖磁盘上的新快照。
					shouldPersistSnapshot: () =>
						pairedPeerIdsInOrder.includes(peerId) &&
						(catalogMutationGenerationByPeerId.get(peerId) ?? 0) === mutationGenerationAtRequestStart &&
						getPeerKanbanInstanceConfigurationGeneration(peerId) === configGenerationAtRequestStart,
				});
				if (catalog.reachability.status === "reachable" && catalog.reachability.roundTripLatencyMs !== undefined) {
					lastObservedLatencyMsByPeerId.set(peerId, catalog.reachability.roundTripLatencyMs);
				}
				// 读的过程中配对被移除、用户修改了端点配置，或期间已收到更权威的撤权/状态流更新：旧 HTTP 结果作废。
				if (
					!pairedPeerIdsInOrder.includes(peerId) ||
					(catalogMutationGenerationByPeerId.get(peerId) ?? 0) !== mutationGenerationAtRequestStart ||
					getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenerationAtRequestStart
				) {
					return false;
				}
				// 读的过程中对端状态流已经连上并推来了更鲜活的数据：不拿旧的 HTTP 失败覆盖它。
				if (catalog.reachability.status !== "reachable" && streamClientManager?.isPeerStreamConnected(peerId)) {
					return false;
				}
				if (catalog.reachability.status === "reachable") {
					if (catalogByPeerId.get(peerId)?.reachability.status !== "reachable") {
						bumpPeerConnectionGeneration(peerId);
					}
					clearStreamDisconnectGraceTimer(peerId);
					latestStreamDisconnectDiagnosisByPeerId.delete(peerId);
					consecutiveTransientFailureCountByPeerId.delete(peerId);
					catalogRetryByPeerId.delete(peerId);
					ensurePrimaryEndpointRecoveryProbeRunning(peerId);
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
					const isLocalTunnelNotListening =
						catalog.reachability.failureReasonCode === "local_tunnel_port_not_listening";
					// 先应用滞回判定：已有健康记录的端点发生单次普通超时/抖动时，既不立刻判离线，也不立刻换路；
					// 但若明确是本机转发端口未监听（local_tunnel_port_not_listening），允许立即试探备用端点。
					const shouldAttemptFailover =
						record.endpointSelectionMode === "auto_failover" && record.ingressEndpoints.length > 1;
					if (previous && previous.reachability.status === "reachable") {
						const nextFailures = (consecutiveTransientFailureCountByPeerId.get(peerId) ?? 0) + 1;
						consecutiveTransientFailureCountByPeerId.set(peerId, nextFailures);
						const reachedHysteresis = nextFailures >= consecutiveTransientFailuresBeforeUnreachable;
						if (!reachedHysteresis && !isLocalTunnelNotListening) {
							return false;
						}
						if (!reachedHysteresis && isLocalTunnelNotListening) {
							// 仅当备用端点可用时立即切过去；如果备用也不可用，仍维持滞回不提前翻离线。
							if (shouldAttemptFailover) {
								const failoverOutcome = await tryAutoFailoverToAlternativeEndpoint(record, endpointUsed.id);
								if (
									failoverOutcome === "aborted_by_security_or_revocation" ||
									failoverOutcome === "stale_configuration" ||
									!pairedPeerIdsInOrder.includes(peerId) ||
									(catalogMutationGenerationByPeerId.get(peerId) ?? 0) !== mutationGenerationAtRequestStart ||
									getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenerationAtRequestStart
								) {
									return false;
								}
								if (failoverOutcome === "switched") {
									return await refreshCatalogOfOnePeer(record, {
										bypassRetryBackoff: true,
										forceEvenIfStreamConnected: true,
										ignoreExistingInFlight: true,
									});
								}
							}
							return false;
						}
					}

					if (shouldAttemptFailover) {
						const failoverOutcome = await tryAutoFailoverToAlternativeEndpoint(record, endpointUsed.id);
						// 若备用端点遇到 401/TLS 不匹配，或探测期间用户已更改端点配置/移除了配对，旧结果立即作废，绝不覆写新状态！
						if (
							failoverOutcome === "aborted_by_security_or_revocation" ||
							failoverOutcome === "stale_configuration" ||
							!pairedPeerIdsInOrder.includes(peerId) ||
							(catalogMutationGenerationByPeerId.get(peerId) ?? 0) !== mutationGenerationAtRequestStart ||
							getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenerationAtRequestStart
						) {
							return false;
						}
						if (failoverOutcome === "switched") {
							const switchedEndpoint = resolveEffectiveEndpointOfPairedPeerRecord(record);
							catalog = await readPeerKanbanInstanceProjectCatalog(record, {
								requestTimeoutMs: catalogReadTimeoutMs,
								explicitEndpoint: switchedEndpoint,
								shouldPersistSnapshot: () =>
									pairedPeerIdsInOrder.includes(peerId) &&
									(catalogMutationGenerationByPeerId.get(peerId) ?? 0) === mutationGenerationAtRequestStart &&
									getPeerKanbanInstanceConfigurationGeneration(peerId) === configGenerationAtRequestStart,
							});
							if (
								!pairedPeerIdsInOrder.includes(peerId) ||
								(catalogMutationGenerationByPeerId.get(peerId) ?? 0) !== mutationGenerationAtRequestStart ||
								getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenerationAtRequestStart
							) {
								return false;
							}
							if (catalog.reachability.status === "reachable") {
								if (catalog.reachability.roundTripLatencyMs !== undefined) {
									lastObservedLatencyMsByPeerId.set(peerId, catalog.reachability.roundTripLatencyMs);
								}
								clearStreamDisconnectGraceTimer(peerId);
								latestStreamDisconnectDiagnosisByPeerId.delete(peerId);
								consecutiveTransientFailureCountByPeerId.delete(peerId);
								catalogRetryByPeerId.delete(peerId);
								ensurePrimaryEndpointRecoveryProbeRunning(peerId);
								catalogByPeerId.set(peerId, catalog);
								lastPersistedProjectLevelSnapshotJsonByPeerId.set(
									peerId,
									JSON.stringify(catalog.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary)),
								);
								return recomputeAndNotifyIfChanged();
							}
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
				// peer_reported_error（例如协议号不兼容、TLS 证书指纹不匹配或入口 403/500）：保留已知项目壳并按退避重试。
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
				if (read && catalogReadInFlightByPeerId.get(peerId) === read) {
					catalogReadInFlightByPeerId.delete(peerId);
				}
			}
		})();
		catalogReadInFlightByPeerId.set(peerId, read);
		return read;
	};

	const syncPairedPeersList = async (): Promise<NormalizedPairedPeerKanbanInstanceRecordWithAccessToken[]> => {
		const records = await listPairedPeerKanbanInstanceRecordsWithAccessToken();
		pairedPeerIdsInOrder = records.map((record) => record.persistentKanbanInstanceId);
		pairedPeerRecordByPeerId.clear();
		for (const record of records) {
			pairedPeerRecordByPeerId.set(record.persistentKanbanInstanceId, record);
			const existingCatalog = catalogByPeerId.get(record.persistentKanbanInstanceId);
			if (existingCatalog) {
				catalogByPeerId.set(record.persistentKanbanInstanceId, {
					...existingCatalog,
					peer: summarizePairedPeerRecord(record),
				});
			}
		}
		for (const peerId of [...catalogByPeerId.keys()]) {
			if (pairedPeerIdsInOrder.includes(peerId)) continue;
			clearStreamDisconnectGraceTimer(peerId);
			clearPrimaryRecoveryTimer(peerId);
			clearRuntimePeerKanbanInstanceTracking(peerId);
			latestStreamDisconnectDiagnosisByPeerId.delete(peerId);
			bumpCatalogMutationGeneration(peerId);
			catalogByPeerId.delete(peerId);
			catalogRetryByPeerId.delete(peerId);
			consecutiveTransientFailureCountByPeerId.delete(peerId);
			lastPersistedProjectLevelSnapshotJsonByPeerId.delete(peerId);
			lastObservedLatencyMsByPeerId.delete(peerId);
			clearUnreadHandoffTasksOfPeer(peerId);
		}
		streamClientManager?.syncPairedPeers(records);
		return records;
	};

	const readWorkspaceStateViaHttpOrSyncedCache = (
		qualifiedWorkspaceId: string,
	): Promise<RuntimeWorkspaceStateResponse> => {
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
		const configGenerationAtStart = target
			? getPeerKanbanInstanceConfigurationGeneration(target.persistentKanbanInstanceId)
			: 0;
		const inFlight = workspaceStateReadInFlightByWorkspaceId.get(qualifiedWorkspaceId);
		if (inFlight && inFlight.configGeneration === configGenerationAtStart) return inFlight.promise;
		let read: Promise<RuntimeWorkspaceStateResponse> | null = null;
		read = (async () => {
			const peer = target
				? await findPairedPeerKanbanInstanceRecordWithAccessToken(target.persistentKanbanInstanceId)
				: null;
			if (!target || !peer) {
				throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
					"owning_peer_kanban_instance_unreachable",
					"这个项目所属的实例尚未与本实例配对，或配对已被移除。",
				);
			}
			const peerId = target.persistentKanbanInstanceId;
			const isStaleConfiguration = () =>
				closed || getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenerationAtStart;
			const attachConfigGuard = (endpoint: ReturnType<typeof buildOutboundEndpointFromPairedPeerRecord>) => ({
				...endpoint,
				shouldObserveAccessTokenRejection: () => !isStaleConfiguration(),
			});
			const outboundEndpoint = attachConfigGuard(buildOutboundEndpointFromPairedPeerRecord(peer));
			const purgeGenerationAtRequestStart = lastReadWorkspaceBoardStore?.currentPurgeGenerationOfPeer(peerId) ?? 0;
			const fetchAndCommitWorkspaceStateFromEndpoint = async (
				endpoint: ReturnType<typeof attachConfigGuard>,
			): Promise<RuntimeWorkspaceStateResponse> => {
				const state = await createPeerKanbanInstanceIngressTrpcClient(endpoint, {
					workspaceId: target.workspaceId,
					requestTimeoutMs: workspaceStateReadTimeoutMs,
				}).workspace.getState.query();
				const qualifiedState = qualifyBareWorkspaceIdsFromOwningKanbanInstance(state, peerId);
				// 读取期间用户修改了端点/TLS 配置、移除了配对或关闭了状态源：旧端点迟到的响应必须作废，
				// 绝不能返回给调用方或经由后台广播推送给已切到新配置（甚至已 401 撤权）的新连接。
				if (isStaleConfiguration()) {
					const latestCatalog = catalogByPeerId.get(peerId);
					if (latestCatalog && latestCatalog.reachability.status !== "reachable") {
						throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
							PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[latestCatalog.reachability.status],
							latestCatalog.reachability.message,
						);
					}
					throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
						"owning_peer_kanban_instance_unreachable",
						"所属实例的连接配置已更新，旧端点的迟到看板响应已作废。",
					);
				}
				const catalogAfterRead = catalogByPeerId.get(peerId);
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
				consecutiveTransientFailureCountByPeerId.delete(peerId);
				lastReadWorkspaceBoardStore?.record(qualifiedWorkspaceId, qualifiedState, purgeGenerationAtRequestStart);
				return qualifiedState;
			};
			try {
				return await fetchAndCommitWorkspaceStateFromEndpoint(outboundEndpoint);
			} catch (error) {
				// 内部已明确判定的撤权/不可用异常必须原样透传，绝不能被下面的故障分类器误判为网络故障而把 access_denied 退回 unreachable。
				if (error instanceof PeerKanbanInstanceWorkspaceStateUnavailableError) {
					throw error;
				}
				const failure = classifyPeerKanbanInstanceIngressRequestFailure(error, {
					ingressBaseUrl: outboundEndpoint.ingressBaseUrl,
				});
				// 若读取期间用户已修改端点/TLS 配置，旧端点的迟到 401/TLS/不可达绝不能污染新端点状态或清除离线缓存！
				if (isStaleConfiguration()) {
					throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
						PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[failure.kind],
						failure.message,
					);
				}
				if (failure.kind === "access_denied") {
					markPeerUnreadable(peerId, {
						kind: "access_denied",
						reasonCode: failure.reasonCode,
						message: failure.message,
						testedEndpointId: outboundEndpoint.endpointId,
						testedBaseUrl: outboundEndpoint.ingressBaseUrl,
					});
				} else if (failure.reasonCode === "tls_certificate_mismatch") {
					markPeerUnreadable(peerId, {
						kind: "peer_reported_error",
						reasonCode: failure.reasonCode,
						message: failure.message,
						testedEndpointId: outboundEndpoint.endpointId,
						testedBaseUrl: outboundEndpoint.ingressBaseUrl,
					});
				} else if (failure.kind === "unreachable") {
					// 大看板读取超时前先做存活复核：
					// 1) 非本地隧道端口拒绝且该对端 state_stream_ws 仍保持已连接，直接认定对端在线（免去冷 TLS 握手）；
					// 2) 否则发一次轻量握手复核，避免因单次大看板读取繁忙而把整机翻转为 unreachable。
					let peerAliveOnHandshake =
						failure.reasonCode !== "local_tunnel_port_not_listening" &&
						streamClientManager?.isPeerStreamConnected(peerId) === true;
					let handshakeDeniedMessage: string | null = null;
					if (!peerAliveOnHandshake) {
						try {
							await performPeerKanbanInstanceIngressHandshakeAsAccessor(outboundEndpoint, {
								requestTimeoutMs: handshakeProbeTimeoutMs,
							});
							peerAliveOnHandshake = true;
						} catch (handshakeError) {
							const handshakeFailure = classifyPeerKanbanInstanceIngressRequestFailure(handshakeError, {
								ingressBaseUrl: outboundEndpoint.ingressBaseUrl,
							});
							if (handshakeFailure.kind === "access_denied") {
								handshakeDeniedMessage = handshakeFailure.message;
							}
						}
					}
					if (isStaleConfiguration()) {
						throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
							PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[failure.kind],
							failure.message,
						);
					}
					if (handshakeDeniedMessage !== null) {
						markPeerUnreadable(peerId, {
							kind: "access_denied",
							reasonCode: "access_token_rejected",
							message: handshakeDeniedMessage,
							testedEndpointId: outboundEndpoint.endpointId,
							testedBaseUrl: outboundEndpoint.ingressBaseUrl,
						});
						throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
							"owning_peer_kanban_instance_access_denied",
							handshakeDeniedMessage,
						);
					}
					if (peerAliveOnHandshake) {
						consecutiveTransientFailureCountByPeerId.delete(peerId);
					} else {
						const shouldFailoverNow =
							failure.reasonCode === "local_tunnel_port_not_listening" ||
							(consecutiveTransientFailureCountByPeerId.get(peerId) ?? 0) + 1 >=
								consecutiveTransientFailuresBeforeUnreachable;
						const failoverOutcome: AutoFailoverOutcome = shouldFailoverNow
							? await tryAutoFailoverToAlternativeEndpoint(peer, outboundEndpoint.endpointId)
							: "none_available";
						if (failoverOutcome === "stale_configuration" || isStaleConfiguration()) {
							throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
								PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[failure.kind],
								failure.message,
							);
						}
						if (failoverOutcome === "aborted_by_security_or_revocation") {
							const latest = catalogByPeerId.get(peerId);
							const reason =
								latest && latest.reachability.status !== "reachable"
									? PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[latest.reachability.status]
									: PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[failure.kind];
							const msg =
								latest && latest.reachability.status !== "reachable"
									? latest.reachability.message
									: failure.message;
							throw new PeerKanbanInstanceWorkspaceStateUnavailableError(reason, msg);
						}
						if (failoverOutcome === "switched") {
							const nextEndpoint = attachConfigGuard(buildOutboundEndpointFromPairedPeerRecord(peer));
							try {
								return await fetchAndCommitWorkspaceStateFromEndpoint(nextEndpoint);
							} catch (retryError) {
								if (retryError instanceof PeerKanbanInstanceWorkspaceStateUnavailableError) {
									throw retryError;
								}
								const retryFailure = classifyPeerKanbanInstanceIngressRequestFailure(retryError, {
									ingressBaseUrl: nextEndpoint.ingressBaseUrl,
								});
								if (!isStaleConfiguration()) {
									if (
										retryFailure.kind === "access_denied" ||
										retryFailure.reasonCode === "tls_certificate_mismatch"
									) {
										markPeerUnreadable(peerId, {
											kind: retryFailure.kind,
											reasonCode: retryFailure.reasonCode,
											message: retryFailure.message,
											testedEndpointId: nextEndpoint.endpointId,
											testedBaseUrl: nextEndpoint.ingressBaseUrl,
										});
									} else if (retryFailure.kind === "unreachable") {
										recordTransientUnreachableFailureWithHysteresis(
											peerId,
											retryFailure.message,
											retryFailure.reasonCode,
											nextEndpoint.endpointId,
											nextEndpoint.ingressBaseUrl,
										);
									}
								}
								throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
									PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[retryFailure.kind],
									retryFailure.message,
								);
							}
						}
						recordTransientUnreachableFailureWithHysteresis(
							peerId,
							failure.message,
							failure.reasonCode,
							outboundEndpoint.endpointId,
							outboundEndpoint.ingressBaseUrl,
						);
					}
				}
				throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
					PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[failure.kind],
					failure.message,
				);
			}
		})().finally(() => {
			if (read && workspaceStateReadInFlightByWorkspaceId.get(qualifiedWorkspaceId)?.promise === read) {
				workspaceStateReadInFlightByWorkspaceId.delete(qualifiedWorkspaceId);
			}
		});
		workspaceStateReadInFlightByWorkspaceId.set(qualifiedWorkspaceId, {
			configGeneration: configGenerationAtStart,
			promise: read,
		});
		return read;
	};

	return {
		refreshProjectCatalogs: async (refreshOptions) => {
			const records = await syncPairedPeersList();
			const changedByRemoval = recomputeAndNotifyIfChanged();
			const targetPeerId = refreshOptions?.onlyPersistentKanbanInstanceId;
			const targetRecords = targetPeerId
				? records.filter((record) => record.persistentKanbanInstanceId === targetPeerId)
				: records;
			const changedByRead = await Promise.all(targetRecords.map((record) => refreshCatalogOfOnePeer(record)));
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
		setTaskResourceUsageSnapshotsUpdatedListener: (listener) => {
			taskResourceUsageSnapshotsUpdatedListener = listener;
		},
		setQueuedTaskPromptDeliveriesUpdatedListener: (listener) => {
			queuedTaskPromptDeliveriesUpdatedListener = listener;
		},
		setPeerUnreadHandoffTasksUpdatedListener: (listener) => {
			peerUnreadHandoffTasksUpdatedListener = listener;
		},
		setPeerReachabilityChangedListener: (listener) => {
			peerReachabilityChangedListener = listener;
		},
		getPeerUnreadHandoffTaskIdsByWorkspaceId: () => buildAggregatedPeerUnreadHandoffTaskIdsByWorkspaceId(),
		isPeerKnownUnavailable: (peerId) => {
			const catalog = catalogByPeerId.get(peerId);
			if (!catalog) return false;
			if (catalog.reachability.status !== "reachable") return true;
			return catalog.owningInstanceAdvertisedAccess?.peerProtocolVersionCompatible === false;
		},
		getPeerConnectionGeneration: (peerId) => peerConnectionGenerationByPeerId.get(peerId) ?? 0,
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
		getSyncedWorkspaceState: (qualifiedWorkspaceId) =>
			streamClientManager?.getSyncedWorkspaceState(qualifiedWorkspaceId) ?? null,
		isPeerProjectDirectoryPending: (qualifiedWorkspaceId) => {
			const target = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			if (!target) return false;
			const peerId = target.persistentKanbanInstanceId;
			// 未配对的对端不待定，允许调用方回退到其他可用项目。
			if (!pairedPeerRecordByPeerId.has(peerId)) return false;
			const catalog = catalogByPeerId.get(peerId);
			// 从未成功读取过目录（lastSuccessfulReadAtEpochMs === null，如首轮失败空记录在 WS 刚握手时被标为 reachable）
			// 同样视为目录待定，不能据此把真实远端项目误判为已删除。
			if (!catalog || catalog.lastSuccessfulReadAtEpochMs === null) return true;
			if (catalogReadInFlightByPeerId.has(peerId)) return true;
			if (catalog.reachability.status !== "reachable" || catalog.projectsAreFromLastSuccessfulRead) return true;
			return false;
		},
		forceRecheckPeer: async (peerIdOrQualifiedWorkspaceId) => {
			const records = await syncPairedPeersList();
			// 移除最后一个已配对实例后，立即重新计算并广播清空 projectSummaries。
			const changedBySync = recomputeAndNotifyIfChanged();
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
				clearPrimaryRecoveryTimer(peerId);
				latestStreamDisconnectDiagnosisByPeerId.delete(peerId);
				catalogRetryByPeerId.delete(peerId);
				consecutiveTransientFailureCountByPeerId.delete(peerId);
				bumpCatalogMutationGeneration(peerId);
				streamClientManager?.forceReconnectPeer(peerId);
			}
			const results = await Promise.all(
				targets.map((record) =>
					refreshCatalogOfOnePeer(record, {
						bypassRetryBackoff: true,
						forceEvenIfStreamConnected: true,
						ignoreExistingInFlight: true,
					}),
				),
			);
			return changedBySync || results.some(Boolean);
		},
		listPeerProjectSummaries: () => projectSummaries,
		readWorkspaceState: readWorkspaceStateViaHttpOrSyncedCache,
		readWorkspaceStatePreferringPeerStateStream: async (qualifiedWorkspaceId, readOptions) => {
			const target = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			if (target && streamClientManager?.isPeerStreamConnected(target.persistentKanbanInstanceId)) {
				const peerId = target.persistentKanbanInstanceId;
				const configGenerationAtStart = getPeerKanbanInstanceConfigurationGeneration(peerId);
				const knownCatalog = catalogByPeerId.get(peerId);
				if (knownCatalog && knownCatalog.reachability.status !== "reachable") {
					throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
						PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[knownCatalog.reachability.status],
						knownCatalog.reachability.message,
					);
				}
				const streamResult = await streamClientManager.requestWorkspaceSnapshotOverStream(
					qualifiedWorkspaceId,
					readOptions?.streamWaitTimeoutMs ?? DEFAULT_PEER_STATE_STREAM_INITIAL_SNAPSHOT_WAIT_MS,
				);
				if (closed || getPeerKanbanInstanceConfigurationGeneration(peerId) !== configGenerationAtStart) {
					const latestCatalog = catalogByPeerId.get(peerId);
					if (latestCatalog && latestCatalog.reachability.status !== "reachable") {
						throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
							PEER_KANBAN_INSTANCE_UNAVAILABLE_REASON_BY_FAILURE_KIND[latestCatalog.reachability.status],
							latestCatalog.reachability.message,
						);
					}
					throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
						"owning_peer_kanban_instance_unreachable",
						"所属实例的连接配置已更新，旧连接的状态流快照已作废。",
					);
				}
				const catalogAfterStream = catalogByPeerId.get(peerId);
				if (catalogAfterStream?.reachability.status === "access_denied") {
					throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
						"owning_peer_kanban_instance_access_denied",
						catalogAfterStream.reachability.message,
					);
				}
				if (streamResult.status === "snapshot") {
					return streamResult.workspaceState;
				}
				if (streamResult.status === "unavailable") {
					throw new PeerKanbanInstanceWorkspaceStateUnavailableError(streamResult.reason, streamResult.message);
				}
			}
			return await readWorkspaceStateViaHttpOrSyncedCache(qualifiedWorkspaceId);
		},
		close: () => {
			closed = true;
			for (const timer of streamDisconnectGraceTimerByPeerId.values()) clearTimeout(timer);
			streamDisconnectGraceTimerByPeerId.clear();
			for (const timer of primaryRecoveryTimerByPeerId.values()) clearTimeout(timer);
			primaryRecoveryTimerByPeerId.clear();
			primaryRecoveryInFlightByPeerId.clear();
			primaryRecoveryConsecutiveSuccessesByPeerAndEndpoint.clear();
			latestStreamDisconnectDiagnosisByPeerId.clear();
			for (const peerId of pairedPeerIdsInOrder) clearRuntimePeerKanbanInstanceTracking(peerId);
			streamClientManager?.close();
		},
	};
}
