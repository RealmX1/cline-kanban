import { TRPCClientError } from "@trpc/client";
import {
	type RuntimeCrossProjectTaskWorktreeGitMetadata,
	type RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesRequest,
	type RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesResponse,
	runtimeCrossProjectTaskWorktreeGitMetadataSchema,
} from "../core/api-contract";
import { buildCrossProjectTaskSwitcherEntryKey } from "../core/cross-project-recently-active-task-switcher-section-assignment";
import {
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "./paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceConfigurationGeneration } from "./peer-kanban-instance-active-endpoint-registry";
import {
	createPeerKanbanInstanceIngressTrpcClient,
	type PeerKanbanInstanceIngressEndpoint,
	PeerKanbanInstanceIngressRejectedRequestError,
	PeerKanbanInstanceProtocolVersionMismatchError,
} from "./peer-kanban-instance-ingress-outbound-client";

// 跨实例统一看板 Worktree / Git 摘要遥测扇出：
// 浏览器轮询的批量任务列表可能混有本机项目与多个已配对对端实例的项目（<peerId>~<workspaceId>）。
// 这里将批次拆分为「本机」与「按 peerId 分组的远端」并行读取：
// - 本机任务直接走本机 crossProjectTaskWorktreeGitMetadataCache；
// - 非法限定 ID 绝不进入本机注册表或路径拼接，直接标为 project_not_registered；
// - 每个在线对端并发调用其只读入口 projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries
//   （有界 6 秒超时），单对端离线、超时或为老版不支持（403 / NOT_FOUND / 426）时仅该对端降级，绝不拖垮本机或其他对端；
// - 老版不支持的对端按配置代次做内存冷却，避免每 5 秒轮询反复撞 403，配置更新或重连后自动失效重探；
// - 仅 HTTP 401 走标准撤权观察路径（带 configurationGeneration 防迟到 401 误伤新端点）。

export const PEER_WORKTREE_GIT_METADATA_FANOUT_REQUEST_TIMEOUT_MS = 6_000;
export const PEER_WORKTREE_GIT_METADATA_UNSUPPORTED_COOLDOWN_MS = 5 * 60_000;

export interface PeerKanbanInstanceCrossProjectWorktreeGitMetadataFanoutDependencies {
	readLocalMetadata: (
		request: RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesRequest,
	) => Promise<RuntimeCrossProjectTaskWorktreeGitMetadata[]>;
	findPairedPeer?: (
		persistentKanbanInstanceId: string,
	) => Promise<PairedPeerKanbanInstanceRecordWithAccessToken | null>;
	getConfigurationGeneration?: (persistentKanbanInstanceId: string) => number;
	// 对端连接代次（每次 WS 重连或目录从非 reachable 恢复时递增）：即使断连与升级重连发生在两次轮询之间，也能立即令旧冷却失效重探。
	getPeerConnectionGeneration?: (persistentKanbanInstanceId: string) => number;
	// 可选的快速离线感知：已知处于离线 / 撤权 / 协议不兼容状态时跳过本轮网络探测，并清除旧冷却以便重连后重探。
	isPeerKnownUnavailable?: (persistentKanbanInstanceId: string) => boolean;
	readPeerMetadata?: (
		endpoint: PeerKanbanInstanceIngressEndpoint,
		request: RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesRequest,
	) => Promise<RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesResponse>;
	now?: () => number;
	unsupportedCooldownMs?: number;
}

export interface PeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout {
	readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries: (
		request: RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesRequest,
	) => Promise<RuntimeCrossProjectTaskWorktreeGitMetadata[]>;
	clearUnsupportedCooldownForPeer: (persistentKanbanInstanceId: string) => void;
}

type UnavailableReason = Extract<
	RuntimeCrossProjectTaskWorktreeGitMetadata,
	{ availability: "unavailable" }
>["unavailableReason"];

function buildUnavailableMetadata(
	workspaceId: string,
	taskId: string,
	unavailableReason: UnavailableReason,
): RuntimeCrossProjectTaskWorktreeGitMetadata {
	return {
		workspaceId,
		taskId,
		availability: "unavailable",
		unavailableReason,
	};
}

function isUnsupportedOrProtocolMismatchError(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 6 && current != null; depth += 1) {
		if (current instanceof PeerKanbanInstanceProtocolVersionMismatchError) {
			return true;
		}
		if (current instanceof PeerKanbanInstanceIngressRejectedRequestError) {
			if (current.httpStatus === 403 || current.httpStatus === 404) {
				return true;
			}
		}
		if (current instanceof TRPCClientError) {
			const code = (current.data as { code?: unknown } | null | undefined)?.code;
			if (code === "FORBIDDEN" || code === "NOT_FOUND") {
				return true;
			}
		}
		current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
	}
	return false;
}

interface GroupedPeerTaskRequestEntry {
	qualifiedWorkspaceId: string;
	bareWorkspaceId: string;
	taskId: string;
}

export function createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout(
	deps: PeerKanbanInstanceCrossProjectWorktreeGitMetadataFanoutDependencies,
): PeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout {
	const findPairedPeer = deps.findPairedPeer ?? findPairedPeerKanbanInstanceRecordWithAccessToken;
	const getConfigurationGeneration = deps.getConfigurationGeneration ?? getPeerKanbanInstanceConfigurationGeneration;
	const getPeerConnectionGeneration = deps.getPeerConnectionGeneration ?? (() => 0);
	const readPeerMetadata =
		deps.readPeerMetadata ??
		(async (endpoint, request) =>
			await createPeerKanbanInstanceIngressTrpcClient(endpoint, {
				requestTimeoutMs: PEER_WORKTREE_GIT_METADATA_FANOUT_REQUEST_TIMEOUT_MS,
			}).projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.query(request));
	const now = deps.now ?? Date.now;
	const unsupportedCooldownMs = deps.unsupportedCooldownMs ?? PEER_WORKTREE_GIT_METADATA_UNSUPPORTED_COOLDOWN_MS;
	const unsupportedCooldownByPeerId = new Map<
		string,
		{ expiresAtMs: number; configGeneration: number; connectionGeneration: number }
	>();

	const readForOnePeer = async (
		peerId: string,
		entries: GroupedPeerTaskRequestEntry[],
		nowMs: number,
	): Promise<{
		peerId: string;
		configGenerationAtStart: number;
		entries: GroupedPeerTaskRequestEntry[];
		results: RuntimeCrossProjectTaskWorktreeGitMetadata[];
	}> => {
		// 必须在异步读取配对记录之前捕获配置代次与连接代次，防止读取期间发生重新配对后旧令牌配上新代次误伤新端点缓存。
		const configGenerationAtStart = getConfigurationGeneration(peerId);
		const connectionGenerationAtStart = getPeerConnectionGeneration(peerId);
		const wrap = (results: RuntimeCrossProjectTaskWorktreeGitMetadata[]) => ({
			peerId,
			configGenerationAtStart,
			entries,
			results,
		});
		try {
			if (deps.isPeerKnownUnavailable?.(peerId)) {
				// 对端离线/不可用时清除旧版不支持冷却，确保其升级重连后能立即重探。
				unsupportedCooldownByPeerId.delete(peerId);
				return wrap(
					entries.map((entry) =>
						buildUnavailableMetadata(entry.qualifiedWorkspaceId, entry.taskId, "git_metadata_probe_failed"),
					),
				);
			}
			const peer = await findPairedPeer(peerId);
			if (!peer) {
				unsupportedCooldownByPeerId.delete(peerId);
				return wrap(
					entries.map((entry) =>
						buildUnavailableMetadata(entry.qualifiedWorkspaceId, entry.taskId, "project_not_registered"),
					),
				);
			}
			if (getConfigurationGeneration(peerId) !== configGenerationAtStart) {
				return wrap(
					entries.map((entry) =>
						buildUnavailableMetadata(entry.qualifiedWorkspaceId, entry.taskId, "git_metadata_probe_failed"),
					),
				);
			}
			const existingCooldown = unsupportedCooldownByPeerId.get(peerId);
			if (existingCooldown) {
				if (
					existingCooldown.configGeneration === configGenerationAtStart &&
					existingCooldown.connectionGeneration === connectionGenerationAtStart &&
					nowMs < existingCooldown.expiresAtMs
				) {
					return wrap(
						entries.map((entry) =>
							buildUnavailableMetadata(entry.qualifiedWorkspaceId, entry.taskId, "git_metadata_probe_failed"),
						),
					);
				}
				unsupportedCooldownByPeerId.delete(peerId);
			}
			const outboundEndpoint: PeerKanbanInstanceIngressEndpoint = {
				...buildOutboundEndpointFromPairedPeerRecord(peer),
				shouldObserveAccessTokenRejection: () => getConfigurationGeneration(peerId) === configGenerationAtStart,
			};
			const response = await readPeerMetadata(outboundEndpoint, {
				tasks: entries.map((entry) => ({
					workspaceId: entry.bareWorkspaceId,
					taskId: entry.taskId,
				})),
			});
			if (getConfigurationGeneration(peerId) !== configGenerationAtStart) {
				return wrap(
					entries.map((entry) =>
						buildUnavailableMetadata(entry.qualifiedWorkspaceId, entry.taskId, "git_metadata_probe_failed"),
					),
				);
			}
			const qualifiedTasks = qualifyBareWorkspaceIdsFromOwningKanbanInstance(response.tasks ?? [], peerId);
			const resultByKey = new Map<string, RuntimeCrossProjectTaskWorktreeGitMetadata>();
			for (const candidate of qualifiedTasks) {
				const parsed = runtimeCrossProjectTaskWorktreeGitMetadataSchema.safeParse(candidate);
				if (!parsed.success) continue;
				resultByKey.set(
					buildCrossProjectTaskSwitcherEntryKey(parsed.data.workspaceId, parsed.data.taskId),
					parsed.data,
				);
			}
			return wrap(
				entries.map(
					(entry) =>
						resultByKey.get(buildCrossProjectTaskSwitcherEntryKey(entry.qualifiedWorkspaceId, entry.taskId)) ??
						buildUnavailableMetadata(entry.qualifiedWorkspaceId, entry.taskId, "git_metadata_probe_failed"),
				),
			);
		} catch (error) {
			if (
				isUnsupportedOrProtocolMismatchError(error) &&
				getConfigurationGeneration(peerId) === configGenerationAtStart &&
				getPeerConnectionGeneration(peerId) === connectionGenerationAtStart
			) {
				unsupportedCooldownByPeerId.set(peerId, {
					expiresAtMs: now() + unsupportedCooldownMs,
					configGeneration: configGenerationAtStart,
					connectionGeneration: connectionGenerationAtStart,
				});
			}
			return wrap(
				entries.map((entry) =>
					buildUnavailableMetadata(entry.qualifiedWorkspaceId, entry.taskId, "git_metadata_probe_failed"),
				),
			);
		}
	};

	return {
		readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries: async (request) => {
			if (request.tasks.length === 0) {
				return [];
			}
			const nowMs = now();
			const seenKeys = new Set<string>();
			const localTasks: Array<{ workspaceId: string; taskId: string }> = [];
			const invalidQualifiedResults: RuntimeCrossProjectTaskWorktreeGitMetadata[] = [];
			const peerEntriesByPeerId = new Map<string, GroupedPeerTaskRequestEntry[]>();

			for (const task of request.tasks) {
				const key = buildCrossProjectTaskSwitcherEntryKey(task.workspaceId, task.taskId);
				if (seenKeys.has(key)) {
					continue;
				}
				seenKeys.add(key);
				if (!looksLikePeerKanbanInstanceQualifiedWorkspaceId(task.workspaceId)) {
					localTasks.push(task);
					continue;
				}
				const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(task.workspaceId);
				if (!parsed) {
					invalidQualifiedResults.push(
						buildUnavailableMetadata(task.workspaceId, task.taskId, "project_not_registered"),
					);
					continue;
				}
				const grouped = peerEntriesByPeerId.get(parsed.persistentKanbanInstanceId) ?? [];
				grouped.push({
					qualifiedWorkspaceId: task.workspaceId,
					bareWorkspaceId: parsed.workspaceId,
					taskId: task.taskId,
				});
				peerEntriesByPeerId.set(parsed.persistentKanbanInstanceId, grouped);
			}

			const [localResults, peerBatches] = await Promise.all([
				localTasks.length > 0 ? deps.readLocalMetadata({ tasks: localTasks }) : Promise.resolve([]),
				Promise.all([...peerEntriesByPeerId].map(([peerId, entries]) => readForOnePeer(peerId, entries, nowMs))),
			]);
			// 最终交付前再次核验各对端配置代次，防止在等待慢对端期间已返回对端被重新配对或移除后仍交付旧数据。
			const verifiedPeerResults = peerBatches.flatMap((batch) =>
				getConfigurationGeneration(batch.peerId) !== batch.configGenerationAtStart
					? batch.entries.map((entry) =>
							buildUnavailableMetadata(entry.qualifiedWorkspaceId, entry.taskId, "git_metadata_probe_failed"),
						)
					: batch.results,
			);
			return [...localResults, ...invalidQualifiedResults, ...verifiedPeerResults];
		},
		clearUnsupportedCooldownForPeer: (persistentKanbanInstanceId) => {
			unsupportedCooldownByPeerId.delete(persistentKanbanInstanceId);
		},
	};
}
