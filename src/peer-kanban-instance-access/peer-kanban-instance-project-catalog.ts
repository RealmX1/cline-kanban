import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type RuntimeProjectSummary, runtimeProjectSummarySchema } from "../core/api-contract";
import type { PeerKanbanInstanceIngressEndpointEntry } from "../core/peer-kanban-instance-access-contract";
import type { PeerKanbanInstanceProjectCatalog } from "../core/peer-kanban-instance-project-catalog-contract";
import { buildPeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
	summarizePairedPeerRecord,
} from "./paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "./peer-kanban-instance-access-json-document-store";
import {
	performPeerKanbanInstanceIngressHandshakeAsAccessor,
	resolvePeerKanbanInstanceCompatibility,
} from "./peer-kanban-instance-access-local-administration";
import { recordLastObservedOwningDisplayNameForPeer } from "./peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS,
} from "./peer-kanban-instance-ingress-outbound-client";
import { resolvePeerKanbanInstanceTransportSecurityMode } from "./peer-kanban-instance-ingress-tls-transport";

// 聚合方的对端项目目录：向每个已配对实例读取项目列表，把项目 ID 换成带实例限定的 ID。
// 每次成功读取都落盘一份快照；对端离线或拒绝访问时返回快照并标明上次读取时间——一台机器离线不影响其他实例，
// 也不让它的条目从看板上凭空消失。快照只是展示用的旧数据，任何操作仍须所属实例在线才能执行。
//
// 快照与读不到时的回落只保留项目本身（名称、路径、计数）：进行中任务的明细与跨项目切换条目只在实例在线时有用，
// 离线时这些项目已标成不可用、用不上；撤权之后更不该留着别人的任务标题。
// 移除配对时删掉快照；删除之前已经发出、之后才返回的目录读取不会把快照写回。

const catalogSnapshotSchema = z.object({
	schemaVersion: z.literal(1),
	owningPersistentKanbanInstanceId: z.string(),
	capturedAtEpochMs: z.number(),
	projects: z.array(runtimeProjectSummarySchema),
});
type CatalogSnapshot = z.infer<typeof catalogSnapshotSchema>;

function catalogSnapshotPath(persistentKanbanInstanceId: string): string {
	return join(
		getPeerKanbanInstanceAccessStorageDirectoryPath(),
		"peer-project-catalog-snapshots",
		`${persistentKanbanInstanceId}.json`,
	);
}

export function keepOnlyProjectLevelFieldsOfPeerProjectSummary(project: RuntimeProjectSummary): RuntimeProjectSummary {
	// 列车告警仅留在当前配对的内存中，避免撤权后从离线快照重新显示。
	const {
		mainlineTestTrainWarnings: _warnings,
		publicMainConfirmationRevision: _revision,
		recentPublicMainPublications: _published,
		...catalog
	} = project;
	return { ...catalog, inProgressTaskDetails: [], crossProjectTaskSwitcherEntries: [] };
}

async function readCatalogSnapshot(persistentKanbanInstanceId: string): Promise<CatalogSnapshot | null> {
	try {
		const parsed = catalogSnapshotSchema.safeParse(
			JSON.parse(await readFile(catalogSnapshotPath(persistentKanbanInstanceId), "utf8")),
		);
		// 旧版本写下、当前契约读不了的快照按没有处理，不让一份旧文件挡住目录读取。
		if (!parsed.success || parsed.data.owningPersistentKanbanInstanceId !== persistentKanbanInstanceId) return null;
		// 早先版本的快照还带着任务级明细：读出来时一并去掉。
		return { ...parsed.data, projects: parsed.data.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary) };
	} catch {
		return null;
	}
}

// 与看板缓存同一个思路：移除快照时换代，换代之前发出的目录读取读完也不写快照；并等正在写的快照写完再删。
const catalogSnapshotRemovalGenerationByPeerId = new Map<string, number>();
const catalogSnapshotWritesInFlightByPeerId = new Map<string, Set<Promise<void>>>();

// 移除配对时一并删掉这个实例的目录快照：快照是从对方读来的数据，不再有访问关系时不该留在本机磁盘上。
export async function removePeerKanbanInstanceProjectCatalogSnapshot(
	persistentKanbanInstanceId: string,
): Promise<void> {
	catalogSnapshotRemovalGenerationByPeerId.set(
		persistentKanbanInstanceId,
		(catalogSnapshotRemovalGenerationByPeerId.get(persistentKanbanInstanceId) ?? 0) + 1,
	);
	await Promise.all([...(catalogSnapshotWritesInFlightByPeerId.get(persistentKanbanInstanceId) ?? [])]);
	const path = catalogSnapshotPath(persistentKanbanInstanceId);
	await lockedFileSystem.removePath(path, { lock: { type: "file", path }, force: true });
}

function writeCatalogSnapshotUnlessRemovedSince(snapshot: CatalogSnapshot, removalGenerationAtRequestStart: number) {
	const peerId = snapshot.owningPersistentKanbanInstanceId;
	if ((catalogSnapshotRemovalGenerationByPeerId.get(peerId) ?? 0) !== removalGenerationAtRequestStart) {
		return Promise.resolve();
	}
	// 快照写不进去不影响这次读到的结果，只是下次离线时没有旧数据可展示。
	const write = lockedFileSystem
		.writeJsonFileAtomic(catalogSnapshotPath(peerId), snapshot, { fileMode: 0o600 })
		.catch(() => undefined)
		.finally(() => catalogSnapshotWritesInFlightByPeerId.get(peerId)?.delete(write));
	const writes = catalogSnapshotWritesInFlightByPeerId.get(peerId) ?? new Set<Promise<void>>();
	writes.add(write);
	catalogSnapshotWritesInFlightByPeerId.set(peerId, writes);
	return write;
}

export function qualifyProjectSummariesFromOwningKanbanInstance(
	projects: readonly RuntimeProjectSummary[],
	owningPersistentKanbanInstanceId: string,
): RuntimeProjectSummary[] {
	return projects.map((project) => ({
		...qualifyBareWorkspaceIdsFromOwningKanbanInstance(project, owningPersistentKanbanInstanceId),
		...(project.mainlineTestTrainWarnings !== undefined
			? {
					mainlineTestTrainWarnings: runtimeProjectSummarySchema.shape.mainlineTestTrainWarnings.safeParse(
						project.mainlineTestTrainWarnings,
					).data,
				}
			: {}),
		id: buildPeerKanbanInstanceQualifiedWorkspaceId({
			persistentKanbanInstanceId: owningPersistentKanbanInstanceId,
			workspaceId: project.id,
		}),
	}));
}

export async function persistPeerKanbanInstanceProjectCatalogSnapshot(input: {
	owningPersistentKanbanInstanceId: string;
	capturedAtEpochMs: number;
	projects: readonly RuntimeProjectSummary[];
}): Promise<void> {
	const removalGenerationAtStart =
		catalogSnapshotRemovalGenerationByPeerId.get(input.owningPersistentKanbanInstanceId) ?? 0;
	await writeCatalogSnapshotUnlessRemovedSince(
		{
			schemaVersion: 1,
			owningPersistentKanbanInstanceId: input.owningPersistentKanbanInstanceId,
			capturedAtEpochMs: input.capturedAtEpochMs,
			projects: input.projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary),
		},
		removalGenerationAtStart,
	);
}

export async function readPeerKanbanInstanceProjectCatalog(
	record: PairedPeerKanbanInstanceRecordWithAccessToken,
	options: {
		requestTimeoutMs?: number;
		signal?: AbortSignal;
		shouldPersistSnapshot?: () => boolean;
		shouldObserveAccessTokenRejection?: () => boolean;
		explicitEndpoint?: PeerKanbanInstanceIngressEndpointEntry;
	} = {},
): Promise<PeerKanbanInstanceProjectCatalog> {
	const peer = summarizePairedPeerRecord(record);
	const baseOutboundEndpoint = buildOutboundEndpointFromPairedPeerRecord(record, options.explicitEndpoint);
	const shouldObserveRejection = options.shouldObserveAccessTokenRejection ?? options.shouldPersistSnapshot;
	const outboundEndpoint = shouldObserveRejection
		? { ...baseOutboundEndpoint, shouldObserveAccessTokenRejection: shouldObserveRejection }
		: baseOutboundEndpoint;
	const requestTimeoutMs = options.requestTimeoutMs ?? PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS;
	const removalGenerationAtRequestStart =
		catalogSnapshotRemovalGenerationByPeerId.get(record.persistentKanbanInstanceId) ?? 0;
	const startedAt = Date.now();
	// 与目录同时握手一次，拿所属实例此刻给的档位、「接收新任务」开关与协议号（界面据此决定能不能在它的项目里建卡）。
	// 握手在所属实例那边不写盘（绑定关系不变时）；握手失败不影响目录本身。
	options.signal?.throwIfAborted();
	const handshake = performPeerKanbanInstanceIngressHandshakeAsAccessor(outboundEndpoint, {
		requestTimeoutMs,
		signal: options.signal,
	}).catch(() => null);
	try {
		const response = await createPeerKanbanInstanceIngressTrpcClient(outboundEndpoint, {
			requestTimeoutMs,
		}).projects.list.query(undefined, options.signal ? { signal: options.signal } : undefined);
		const handshakeResponse = await handshake;
		options.signal?.throwIfAborted();
		if (
			handshakeResponse &&
			handshakeResponse.owningPersistentKanbanInstanceId === record.persistentKanbanInstanceId
		) {
			recordLastObservedOwningDisplayNameForPeer(
				record.persistentKanbanInstanceId,
				handshakeResponse.owningDisplayName,
			);
		}
		const roundTripLatencyMs = Math.max(0, Date.now() - startedAt);
		const projects = qualifyProjectSummariesFromOwningKanbanInstance(
			response.projects,
			record.persistentKanbanInstanceId,
		);
		const capturedAtEpochMs = Date.now();
		if (!options.shouldPersistSnapshot || options.shouldPersistSnapshot()) {
			await writeCatalogSnapshotUnlessRemovedSince(
				{
					schemaVersion: 1,
					owningPersistentKanbanInstanceId: record.persistentKanbanInstanceId,
					capturedAtEpochMs,
					projects: projects.map(keepOnlyProjectLevelFieldsOfPeerProjectSummary),
				},
				removalGenerationAtRequestStart,
			);
		}
		return {
			peer,
			reachability: {
				status: "reachable",
				activeEndpointId: outboundEndpoint.endpointId,
				activeBaseUrl: outboundEndpoint.ingressBaseUrl,
				roundTripLatencyMs,
				transportSecurityMode: resolvePeerKanbanInstanceTransportSecurityMode(
					outboundEndpoint.ingressBaseUrl,
					outboundEndpoint.tlsCertificateSha256Fingerprint,
				),
			},
			lastSuccessfulReadAtEpochMs: capturedAtEpochMs,
			projectsAreFromLastSuccessfulRead: false,
			owningInstanceAdvertisedAccess: handshakeResponse
				? {
						grantedPermissionLevel: handshakeResponse.grantedPermissionLevel,
						supportsTaskVisualizationRead: handshakeResponse.supportsTaskVisualizationRead,
						supportsTaskWorkspaceFiles: handshakeResponse.supportsTaskWorkspaceFiles,
						supportsTaskInterruptionDetails: handshakeResponse.supportsTaskInterruptionDetails,
						supportsTaskEvidenceSearch: handshakeResponse.supportsTaskEvidenceSearch,
						supportsTaskSubtitle: handshakeResponse.supportsTaskSubtitle,
						supportsGitRepositoryInfo: handshakeResponse.supportsGitRepositoryInfo,
						supportsTaskEvidenceFilter: handshakeResponse.supportsTaskEvidenceFilter,
						supportsTaskDeployment:
							handshakeResponse.owningPersistentKanbanInstanceId === record.persistentKanbanInstanceId &&
							handshakeResponse.grantId === record.grantId
								? handshakeResponse.supportsTaskDeployment
								: undefined,
						acceptsNewTasksFromPeerInstances: handshakeResponse.acceptsNewTasksFromPeerInstances,
						releasesTasksToPeerInstances: handshakeResponse.releasesTasksToPeerInstances,
						acceptsPeerFileTransfers: handshakeResponse.acceptsPeerFileTransfers,
						peerProtocolVersionCompatible:
							resolvePeerKanbanInstanceCompatibility(handshakeResponse) === "compatible",
						...(handshakeResponse.defaultAgentId !== undefined
							? { defaultAgentId: handshakeResponse.defaultAgentId }
							: {}),
						...(handshakeResponse.installedAgentIds !== undefined
							? { installedAgentIds: handshakeResponse.installedAgentIds }
							: {}),
					}
				: null,
			projects,
		};
	} catch (error) {
		await handshake;
		options.signal?.throwIfAborted();
		const failure = classifyPeerKanbanInstanceIngressRequestFailure(error, {
			ingressBaseUrl: outboundEndpoint.ingressBaseUrl,
		});
		const snapshot = await readCatalogSnapshot(record.persistentKanbanInstanceId);
		return {
			peer,
			reachability: {
				status: failure.kind,
				failureReasonCode: failure.reasonCode,
				testedEndpointId: outboundEndpoint.endpointId,
				testedBaseUrl: outboundEndpoint.ingressBaseUrl,
				message: failure.message,
			},
			lastSuccessfulReadAtEpochMs: snapshot?.capturedAtEpochMs ?? null,
			projectsAreFromLastSuccessfulRead: snapshot !== null,
			owningInstanceAdvertisedAccess: null,
			projects: snapshot?.projects ?? [],
		};
	}
}

// 各实例并行读取、互不拖累：一个实例超时只影响它自己那一项。
export async function readPeerKanbanInstanceProjectCatalogs(
	options: { onlyPersistentKanbanInstanceId?: string } = {},
): Promise<PeerKanbanInstanceProjectCatalog[]> {
	const records = (await listPairedPeerKanbanInstanceRecordsWithAccessToken()).filter(
		(record) =>
			!options.onlyPersistentKanbanInstanceId ||
			record.persistentKanbanInstanceId === options.onlyPersistentKanbanInstanceId,
	);
	return await Promise.all(records.map((record) => readPeerKanbanInstanceProjectCatalog(record)));
}
