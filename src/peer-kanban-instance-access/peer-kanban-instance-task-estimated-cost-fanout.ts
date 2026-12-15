import { TRPCClientError } from "@trpc/client";
import {
	type RuntimeTaskEstimatedCostBatchRequest,
	type RuntimeTaskEstimatedCostBatchResponse,
	type RuntimeTaskEstimatedCostDetailRequest,
	type RuntimeTaskEstimatedCostDetailResponse,
	type RuntimeTaskEstimatedCostSummary,
	runtimeTaskEstimatedCostSummarySchema,
} from "../core/api-contract";
import {
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import { DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE } from "../daily-work-progress-statistics/daily-work-progress-token-usage-pricing";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "./paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceConfigurationGeneration } from "./peer-kanban-instance-active-endpoint-registry";
import {
	createPeerKanbanInstanceIngressTrpcClient,
	type PeerKanbanInstanceIngressEndpoint,
	PeerKanbanInstanceIngressRejectedRequestError,
	PeerKanbanInstanceProtocolVersionMismatchError,
} from "./peer-kanban-instance-ingress-outbound-client";

// 跨实例统一看板任务与会话估算成本扇出：
// - 仅服务本机请求（对端入口进来的请求只查本机服务，绝不二次转发）；
// - 批量查询按「本机裸项目 ID」与「按 peerId 分组的远端裸项目 ID」真正并行拆包；未指定 workspaceIds（如全部项目视图）时
//   同时并行启动本机查询与全部已配对对端查询，且始终在捕获配置/连接代次之后再经 findPairedPeer 读取最新配对令牌；
// - 详情查询遇到 `<peerId>~<workspaceId>` 时派发到所属对端并重写响应中的 `workspaceId`，核对任务代次与统计窗口；
// - 每个对端受有界超时（6 秒）保护，本机与各对端异常相互隔离；单对端离线、超时或老版不支持（403 / 404 / 426）仅该对端降级，
//   并通过 `preservedUnavailablePeerInstanceIds` / `clearedPeerInstanceIds` 通知前端区分「瞬断保留旧快照」与「显式关闭清缓存」；
// - 老版不支持的对端按配置代次与连接代次进入内存冷却（5 分钟），重连或配置变更后自动失效重探；
// - 仅 HTTP 401 走标准撤权观察路径（带 configurationGeneration 防迟到 401 误伤新端点）。

export const PEER_TASK_ESTIMATED_COST_FANOUT_REQUEST_TIMEOUT_MS = 6_000;
export const PEER_TASK_ESTIMATED_COST_UNSUPPORTED_COOLDOWN_MS = 5 * 60_000;

export interface PeerKanbanInstanceTaskEstimatedCostFanoutDependencies {
	readLocalBatch: (request: RuntimeTaskEstimatedCostBatchRequest) => Promise<RuntimeTaskEstimatedCostBatchResponse>;
	readLocalDetail: (request: RuntimeTaskEstimatedCostDetailRequest) => Promise<RuntimeTaskEstimatedCostDetailResponse>;
	listPairedPeers?: () => Promise<PairedPeerKanbanInstanceRecordWithAccessToken[]>;
	findPairedPeer?: (
		persistentKanbanInstanceId: string,
	) => Promise<PairedPeerKanbanInstanceRecordWithAccessToken | null>;
	getConfigurationGeneration?: (persistentKanbanInstanceId: string) => number;
	getPeerConnectionGeneration?: (persistentKanbanInstanceId: string) => number;
	isPeerKnownUnavailable?: (persistentKanbanInstanceId: string) => boolean;
	readPeerBatch?: (
		endpoint: PeerKanbanInstanceIngressEndpoint,
		request: RuntimeTaskEstimatedCostBatchRequest,
	) => Promise<RuntimeTaskEstimatedCostBatchResponse>;
	readPeerDetail?: (
		endpoint: PeerKanbanInstanceIngressEndpoint,
		request: RuntimeTaskEstimatedCostDetailRequest,
	) => Promise<RuntimeTaskEstimatedCostDetailResponse>;
	now?: () => number;
	unsupportedCooldownMs?: number;
}

export interface PeerKanbanInstanceTaskEstimatedCostFanout {
	getTaskEstimatedCostBatch: (
		request: RuntimeTaskEstimatedCostBatchRequest,
	) => Promise<RuntimeTaskEstimatedCostBatchResponse>;
	getTaskEstimatedCostDetail: (
		request: RuntimeTaskEstimatedCostDetailRequest,
	) => Promise<RuntimeTaskEstimatedCostDetailResponse>;
	clearUnsupportedCooldownForPeer: (persistentKanbanInstanceId: string) => void;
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

type PeerBatchOutcome = "ready" | "disabled" | "unavailable";

interface PeerBatchAttemptResult {
	peerId: string;
	configGenerationAtStart: number;
	connectionGenerationAtStart: number;
	outcome: PeerBatchOutcome;
	items: RuntimeTaskEstimatedCostSummary[];
	unavailableReason: string | null;
	pricingSnapshotAsOfDate: string | null;
	generatedAtEpochMs: number | null;
}

export function createPeerKanbanInstanceTaskEstimatedCostFanout(
	deps: PeerKanbanInstanceTaskEstimatedCostFanoutDependencies,
): PeerKanbanInstanceTaskEstimatedCostFanout {
	const listPairedPeers = deps.listPairedPeers ?? listPairedPeerKanbanInstanceRecordsWithAccessToken;
	const findPairedPeer = deps.findPairedPeer ?? findPairedPeerKanbanInstanceRecordWithAccessToken;
	const getConfigurationGeneration = deps.getConfigurationGeneration ?? getPeerKanbanInstanceConfigurationGeneration;
	const getPeerConnectionGeneration = deps.getPeerConnectionGeneration ?? (() => 0);
	const readPeerBatch =
		deps.readPeerBatch ??
		(async (endpoint, request) =>
			await createPeerKanbanInstanceIngressTrpcClient(endpoint, {
				requestTimeoutMs: PEER_TASK_ESTIMATED_COST_FANOUT_REQUEST_TIMEOUT_MS,
			}).dailyWorkProgressStatistics.getTaskEstimatedCostBatch.query(request));
	const readPeerDetail =
		deps.readPeerDetail ??
		(async (endpoint, request) =>
			await createPeerKanbanInstanceIngressTrpcClient(endpoint, {
				requestTimeoutMs: PEER_TASK_ESTIMATED_COST_FANOUT_REQUEST_TIMEOUT_MS,
			}).dailyWorkProgressStatistics.getTaskEstimatedCostDetail.query(request));
	const now = deps.now ?? Date.now;
	const unsupportedCooldownMs = deps.unsupportedCooldownMs ?? PEER_TASK_ESTIMATED_COST_UNSUPPORTED_COOLDOWN_MS;
	const unsupportedCooldownByPeerId = new Map<
		string,
		{ expiresAtMs: number; configGeneration: number; connectionGeneration: number }
	>();

	const isPeerGenerationStillValid = (
		peerId: string,
		configGenerationAtStart: number,
		connectionGenerationAtStart: number,
	): boolean =>
		getConfigurationGeneration(peerId) === configGenerationAtStart &&
		getPeerConnectionGeneration(peerId) === connectionGenerationAtStart;

	const isInUnsupportedCooldown = (
		peerId: string,
		configGenerationAtStart: number,
		connectionGenerationAtStart: number,
		nowMs: number,
	): boolean => {
		const existing = unsupportedCooldownByPeerId.get(peerId);
		if (!existing) return false;
		if (
			existing.configGeneration === configGenerationAtStart &&
			existing.connectionGeneration === connectionGenerationAtStart &&
			nowMs < existing.expiresAtMs
		) {
			return true;
		}
		unsupportedCooldownByPeerId.delete(peerId);
		return false;
	};

	const recordUnsupportedCooldownIfStable = (
		peerId: string,
		configGenerationAtStart: number,
		connectionGenerationAtStart: number,
	): void => {
		if (
			getConfigurationGeneration(peerId) === configGenerationAtStart &&
			getPeerConnectionGeneration(peerId) === connectionGenerationAtStart
		) {
			unsupportedCooldownByPeerId.set(peerId, {
				expiresAtMs: now() + unsupportedCooldownMs,
				configGeneration: configGenerationAtStart,
				connectionGeneration: connectionGenerationAtStart,
			});
		}
	};

	const buildUnavailableDetailResponse = (
		recentWindowMinutes: number,
		unavailableReason: string,
	): RuntimeTaskEstimatedCostDetailResponse => ({
		status: "unavailable",
		unavailableReason,
		generatedAtEpochMs: now(),
		recentWindowMinutes,
		pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
		summary: null,
	});

	const readLocalBatchSafely = async (
		request: RuntimeTaskEstimatedCostBatchRequest,
	): Promise<RuntimeTaskEstimatedCostBatchResponse> => {
		try {
			return await deps.readLocalBatch(request);
		} catch (error) {
			return {
				status: "unavailable",
				unavailableReason: error instanceof Error ? error.message : String(error),
				generatedAtEpochMs: now(),
				recentWindowMinutes: request.recentWindowMinutes,
				pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
				items: [],
			};
		}
	};

	const readBatchForOnePeer = async (input: {
		peerId: string;
		bareWorkspaceIds?: string[];
		allowedQualifiedWorkspaceIds?: ReadonlySet<string>;
		allowFastSkipWhenKnownUnavailable: boolean;
		recentWindowMinutes: number;
		nowMs: number;
	}): Promise<PeerBatchAttemptResult> => {
		const {
			peerId,
			bareWorkspaceIds,
			allowedQualifiedWorkspaceIds,
			allowFastSkipWhenKnownUnavailable,
			recentWindowMinutes,
			nowMs,
		} = input;
		// 必须在异步读取配对记录之前捕获配置与连接代次，防止旧配对令牌与新代次错误绑定。
		const configGenerationAtStart = getConfigurationGeneration(peerId);
		const connectionGenerationAtStart = getPeerConnectionGeneration(peerId);
		const fail = (
			outcome: Exclude<PeerBatchOutcome, "ready">,
			unavailableReason: string,
		): PeerBatchAttemptResult => ({
			peerId,
			configGenerationAtStart,
			connectionGenerationAtStart,
			outcome,
			items: [],
			unavailableReason,
			pricingSnapshotAsOfDate: null,
			generatedAtEpochMs: null,
		});
		try {
			// 仅后台全项目扇出允许依据目录状态快跳离线对端；显式指定对端项目的查询始终直探，避免无浏览器或退避期内误杀已恢复对端。
			if (allowFastSkipWhenKnownUnavailable && deps.isPeerKnownUnavailable?.(peerId)) {
				// 对端离线或不可用时清除旧版不支持冷却，待升级重连后立即重探。
				unsupportedCooldownByPeerId.delete(peerId);
				return fail("unavailable", "所属实例当前离线或不可达");
			}
			const peer = await findPairedPeer(peerId);
			if (!peer) {
				unsupportedCooldownByPeerId.delete(peerId);
				// 配对已移除时归为 disabled 语义，触发前端清理该对端残留旧缓存。
				return fail("disabled", "所属实例未配对或配对已移除");
			}
			if (!isPeerGenerationStillValid(peerId, configGenerationAtStart, connectionGenerationAtStart)) {
				return fail("unavailable", "所属实例连接或配对状态已变更，请稍后重试");
			}
			if (isInUnsupportedCooldown(peerId, configGenerationAtStart, connectionGenerationAtStart, nowMs)) {
				return fail("unavailable", "所属实例版本暂不支持跨实例估算成本查询");
			}
			const outboundEndpoint: PeerKanbanInstanceIngressEndpoint = {
				...buildOutboundEndpointFromPairedPeerRecord(peer),
				shouldObserveAccessTokenRejection: () => getConfigurationGeneration(peerId) === configGenerationAtStart,
			};
			const response = await readPeerBatch(outboundEndpoint, {
				...(bareWorkspaceIds ? { workspaceIds: bareWorkspaceIds } : {}),
				recentWindowMinutes,
			});
			if (!isPeerGenerationStillValid(peerId, configGenerationAtStart, connectionGenerationAtStart)) {
				return fail("unavailable", "所属实例连接或配对状态已变更，请稍后重试");
			}
			if (response.status === "disabled") {
				return fail("disabled", response.unavailableReason ?? "所属实例已关闭估算成本统计");
			}
			if (response.status !== "ready") {
				return fail("unavailable", response.unavailableReason ?? "所属实例估算成本暂不可用");
			}
			const qualifiedCandidates = qualifyBareWorkspaceIdsFromOwningKanbanInstance(response.items ?? [], peerId);
			const items: RuntimeTaskEstimatedCostSummary[] = [];
			for (const candidate of qualifiedCandidates) {
				const parsed = runtimeTaskEstimatedCostSummarySchema.safeParse(candidate);
				if (!parsed.success) continue;
				const parsedQualified = parsePeerKanbanInstanceQualifiedWorkspaceId(parsed.data.workspaceId);
				if (!parsedQualified || parsedQualified.persistentKanbanInstanceId !== peerId) continue;
				if (allowedQualifiedWorkspaceIds && !allowedQualifiedWorkspaceIds.has(parsed.data.workspaceId)) continue;
				items.push(parsed.data);
			}
			return {
				peerId,
				configGenerationAtStart,
				connectionGenerationAtStart,
				outcome: "ready",
				items,
				unavailableReason: null,
				pricingSnapshotAsOfDate: response.pricingSnapshotAsOfDate,
				generatedAtEpochMs: response.generatedAtEpochMs,
			};
		} catch (error) {
			if (isUnsupportedOrProtocolMismatchError(error)) {
				recordUnsupportedCooldownIfStable(peerId, configGenerationAtStart, connectionGenerationAtStart);
				return fail("unavailable", "所属实例版本暂不支持跨实例估算成本查询");
			}
			return fail("unavailable", "所属实例估算成本查询失败，请稍后重试");
		}
	};

	const verifyAndMergeBatchResults = (input: {
		localResponse: RuntimeTaskEstimatedCostBatchResponse | null;
		peerBatches: PeerBatchAttemptResult[];
		recentWindowMinutes: number;
		hasInvalidQualifiedWorkspaceId: boolean;
	}): RuntimeTaskEstimatedCostBatchResponse => {
		const { localResponse, peerBatches, recentWindowMinutes, hasInvalidQualifiedWorkspaceId } = input;
		const verifiedPeerBatches = peerBatches.map((batch) =>
			!isPeerGenerationStillValid(batch.peerId, batch.configGenerationAtStart, batch.connectionGenerationAtStart)
				? {
						...batch,
						outcome: "unavailable" as const,
						items: [] as RuntimeTaskEstimatedCostSummary[],
						unavailableReason: "所属实例连接或配对状态已变更，请稍后重试",
						pricingSnapshotAsOfDate: null,
						generatedAtEpochMs: null,
					}
				: batch,
		);
		const readyPeerBatches = verifiedPeerBatches.filter((batch) => batch.outcome === "ready");
		const disabledPeerIds = verifiedPeerBatches
			.filter((batch) => batch.outcome === "disabled")
			.map((batch) => batch.peerId);
		const unavailablePeerIds = verifiedPeerBatches
			.filter((batch) => batch.outcome === "unavailable")
			.map((batch) => batch.peerId);
		const verifiedPeerItems = readyPeerBatches.flatMap((batch) => batch.items);

		const partialHints = {
			...(unavailablePeerIds.length > 0 ? { preservedUnavailablePeerInstanceIds: unavailablePeerIds } : {}),
			...(disabledPeerIds.length > 0 ? { clearedPeerInstanceIds: disabledPeerIds } : {}),
		};

		if (localResponse) {
			if (localResponse.status === "ready") {
				return {
					...localResponse,
					items: [...localResponse.items, ...verifiedPeerItems],
					...partialHints,
				};
			}
			const localIsDisabled = localResponse.status === "disabled";
			// 存在任何对端参与本次多源查询时，不以本机 disabled 清空整个前端 store：
			// 若有健康对端或待保留对端则以 ready + 作用域提示交付，仅在无任何对端时透传本机状态。
			if (verifiedPeerBatches.length > 0) {
				if (readyPeerBatches.length > 0) {
					return {
						...localResponse,
						status: "ready",
						unavailableReason: null,
						items: verifiedPeerItems,
						...partialHints,
						...(localIsDisabled ? { localScopeCleared: true } : { preservedUnavailableLocalScope: true }),
					};
				}
				const allSourcesExplicitlyDisabled =
					localIsDisabled &&
					unavailablePeerIds.length === 0 &&
					disabledPeerIds.length === verifiedPeerBatches.length;
				return {
					...localResponse,
					status: allSourcesExplicitlyDisabled ? "disabled" : "unavailable",
					unavailableReason:
						localResponse.unavailableReason ??
						verifiedPeerBatches.find((batch) => batch.unavailableReason)?.unavailableReason ??
						"估算成本暂不可用",
					items: [],
					...partialHints,
					...(localIsDisabled ? { localScopeCleared: true } : { preservedUnavailableLocalScope: true }),
				};
			}
			return localResponse;
		}

		// 纯远端项目请求：
		if (verifiedPeerBatches.length === 0) {
			return {
				status: hasInvalidQualifiedWorkspaceId ? "unavailable" : "ready",
				unavailableReason: hasInvalidQualifiedWorkspaceId ? "项目 ID 的实例限定不合法。" : null,
				generatedAtEpochMs: now(),
				recentWindowMinutes,
				pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
				items: [],
			};
		}
		if (readyPeerBatches.length > 0) {
			const singleReadyPeer =
				readyPeerBatches.length === 1 && verifiedPeerBatches.length === 1 ? readyPeerBatches[0] : null;
			return {
				status: "ready",
				unavailableReason: null,
				generatedAtEpochMs: singleReadyPeer?.generatedAtEpochMs ?? now(),
				recentWindowMinutes,
				pricingSnapshotAsOfDate:
					singleReadyPeer?.pricingSnapshotAsOfDate ?? DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
				items: verifiedPeerItems,
				...partialHints,
			};
		}
		return {
			status: "unavailable",
			unavailableReason:
				verifiedPeerBatches.find((batch) => batch.unavailableReason)?.unavailableReason ??
				"所属实例估算成本暂不可用",
			generatedAtEpochMs: now(),
			recentWindowMinutes,
			pricingSnapshotAsOfDate: DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE,
			items: [],
			...partialHints,
		};
	};

	return {
		getTaskEstimatedCostBatch: async (request) => {
			const nowMs = now();
			const recentWindowMinutes = request.recentWindowMinutes;

			// 未指定 workspaceIds（如全部项目视图）：真正并行启动本机查询与全部已配对对端查询。
			if (request.workspaceIds === undefined) {
				const localPromise = readLocalBatchSafely(request);
				const peersPromise = listPairedPeers()
					.catch(() => [] as PairedPeerKanbanInstanceRecordWithAccessToken[])
					.then((pairedPeers) =>
						Promise.all(
							[...new Set(pairedPeers.map((peer) => peer.persistentKanbanInstanceId))].map((peerId) =>
								readBatchForOnePeer({
									peerId,
									allowFastSkipWhenKnownUnavailable: true,
									recentWindowMinutes,
									nowMs,
								}),
							),
						),
					);
				const [localResponse, peerBatches] = await Promise.all([localPromise, peersPromise]);
				return verifyAndMergeBatchResults({
					localResponse,
					peerBatches,
					recentWindowMinutes,
					hasInvalidQualifiedWorkspaceId: false,
				});
			}

			const localWorkspaceIds: string[] = [];
			const seenLocal = new Set<string>();
			const peerWorkspaceMap = new Map<
				string,
				{ bareWorkspaceIds: string[]; seenBare: Set<string>; qualifiedWorkspaceIds: Set<string> }
			>();
			let hasInvalidQualifiedWorkspaceId = false;

			for (const workspaceId of request.workspaceIds) {
				if (!looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)) {
					if (!seenLocal.has(workspaceId)) {
						seenLocal.add(workspaceId);
						localWorkspaceIds.push(workspaceId);
					}
					continue;
				}
				const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
				if (!parsed) {
					hasInvalidQualifiedWorkspaceId = true;
					continue;
				}
				let group = peerWorkspaceMap.get(parsed.persistentKanbanInstanceId);
				if (!group) {
					group = { bareWorkspaceIds: [], seenBare: new Set(), qualifiedWorkspaceIds: new Set() };
					peerWorkspaceMap.set(parsed.persistentKanbanInstanceId, group);
				}
				if (!group.seenBare.has(parsed.workspaceId)) {
					group.seenBare.add(parsed.workspaceId);
					group.bareWorkspaceIds.push(parsed.workspaceId);
				}
				group.qualifiedWorkspaceIds.add(workspaceId);
			}

			// 空列表显式请求（如本机无注册项目时的全项目快照）：仅走本机以准确反映本机 disabled/ready，不触发对端请求。
			if (localWorkspaceIds.length === 0 && peerWorkspaceMap.size === 0 && !hasInvalidQualifiedWorkspaceId) {
				return await readLocalBatchSafely({ workspaceIds: [], recentWindowMinutes });
			}

			const [localResponse, peerBatches] = await Promise.all([
				localWorkspaceIds.length > 0
					? readLocalBatchSafely({ workspaceIds: localWorkspaceIds, recentWindowMinutes })
					: Promise.resolve(null),
				Promise.all(
					[...peerWorkspaceMap.entries()].map(([peerId, group]) =>
						readBatchForOnePeer({
							peerId,
							bareWorkspaceIds: group.bareWorkspaceIds,
							allowedQualifiedWorkspaceIds: group.qualifiedWorkspaceIds,
							allowFastSkipWhenKnownUnavailable: false,
							recentWindowMinutes,
							nowMs,
						}),
					),
				),
			]);

			return verifyAndMergeBatchResults({
				localResponse,
				peerBatches,
				recentWindowMinutes,
				hasInvalidQualifiedWorkspaceId,
			});
		},

		getTaskEstimatedCostDetail: async (request) => {
			if (!looksLikePeerKanbanInstanceQualifiedWorkspaceId(request.workspaceId)) {
				return await deps.readLocalDetail(request);
			}
			const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(request.workspaceId);
			if (!parsed) {
				return buildUnavailableDetailResponse(request.recentWindowMinutes, "项目 ID 的实例限定不合法。");
			}
			const peerId = parsed.persistentKanbanInstanceId;
			const nowMs = now();
			const configGenerationAtStart = getConfigurationGeneration(peerId);
			const connectionGenerationAtStart = getPeerConnectionGeneration(peerId);

			try {
				// 详情查询（CLI task get / conversation-session / 浏览器弹窗直查）始终直探对端，不因陈旧离线目录缓存短路。
				const peer = await findPairedPeer(peerId);
				if (!peer) {
					unsupportedCooldownByPeerId.delete(peerId);
					return buildUnavailableDetailResponse(request.recentWindowMinutes, "所属实例未配对或配对已移除");
				}
				if (!isPeerGenerationStillValid(peerId, configGenerationAtStart, connectionGenerationAtStart)) {
					return buildUnavailableDetailResponse(
						request.recentWindowMinutes,
						"所属实例连接或配对状态已变更，请稍后重试",
					);
				}
				if (isInUnsupportedCooldown(peerId, configGenerationAtStart, connectionGenerationAtStart, nowMs)) {
					return buildUnavailableDetailResponse(
						request.recentWindowMinutes,
						"所属实例版本暂不支持跨实例估算成本查询",
					);
				}
				const outboundEndpoint: PeerKanbanInstanceIngressEndpoint = {
					...buildOutboundEndpointFromPairedPeerRecord(peer),
					shouldObserveAccessTokenRejection: () => getConfigurationGeneration(peerId) === configGenerationAtStart,
				};
				const response = await readPeerDetail(outboundEndpoint, {
					...request,
					workspaceId: parsed.workspaceId,
				});
				if (!isPeerGenerationStillValid(peerId, configGenerationAtStart, connectionGenerationAtStart)) {
					return buildUnavailableDetailResponse(
						request.recentWindowMinutes,
						"所属实例连接或配对状态已变更，请稍后重试",
					);
				}
				if (response.status !== "ready") {
					return {
						...response,
						status: response.status === "disabled" ? "unavailable" : response.status,
						unavailableReason:
							response.unavailableReason ??
							(response.status === "disabled" ? "所属实例已关闭估算成本统计" : "所属实例估算成本暂不可用"),
						summary: null,
					};
				}
				if (response.summary === null) {
					return {
						...response,
						summary: null,
					};
				}
				const qualifiedCandidate = qualifyBareWorkspaceIdsFromOwningKanbanInstance(response.summary, peerId);
				const parsedSummary = runtimeTaskEstimatedCostSummarySchema.safeParse(qualifiedCandidate);
				if (
					!parsedSummary.success ||
					parsedSummary.data.workspaceId !== request.workspaceId ||
					parsedSummary.data.taskId !== request.taskId ||
					parsedSummary.data.recentWindowMinutes !== request.recentWindowMinutes ||
					(request.taskIncarnationCreatedAtEpochMs !== undefined &&
						parsedSummary.data.taskIncarnationCreatedAtEpochMs !== request.taskIncarnationCreatedAtEpochMs)
				) {
					return buildUnavailableDetailResponse(request.recentWindowMinutes, "所属实例返回的估算成本摘要校验失败");
				}
				return {
					...response,
					summary: parsedSummary.data,
				};
			} catch (error) {
				if (isUnsupportedOrProtocolMismatchError(error)) {
					recordUnsupportedCooldownIfStable(peerId, configGenerationAtStart, connectionGenerationAtStart);
					return buildUnavailableDetailResponse(
						request.recentWindowMinutes,
						"所属实例版本暂不支持跨实例估算成本查询",
					);
				}
				return buildUnavailableDetailResponse(request.recentWindowMinutes, "所属实例估算成本查询失败，请稍后重试");
			}
		},

		clearUnsupportedCooldownForPeer: (persistentKanbanInstanceId) => {
			unsupportedCooldownByPeerId.delete(persistentKanbanInstanceId);
		},
	};
}
