import { TRPCClientError } from "@trpc/client";
import {
	type RuntimeDailyWorkProgressRequest,
	type RuntimeDailyWorkProgressTokenUsageSummary,
	runtimeDailyWorkProgressTokenUsageSummarySchema,
} from "../core/api-contract";
import { DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY } from "../core/daily-work-progress-work-day";
import {
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	aggregateDailyWorkProgressTokenUsageSummaries,
	type DailyWorkProgressTokenUsagePeerContribution,
} from "../daily-work-progress-statistics/daily-work-progress-token-usage-aggregation";
import { buildUnavailableDailyWorkProgressTokenUsageSummary } from "../daily-work-progress-statistics/daily-work-progress-token-usage-projection";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "./paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceConfigurationGeneration } from "./peer-kanban-instance-active-endpoint-registry";
import {
	createPeerKanbanInstanceIngressTrpcClient,
	PeerKanbanInstanceIngressAccessTokenRejectedError,
	type PeerKanbanInstanceIngressEndpoint,
	PeerKanbanInstanceIngressRejectedRequestError,
	PeerKanbanInstanceProtocolVersionMismatchError,
} from "./peer-kanban-instance-ingress-outbound-client";
import {
	getPeerKanbanInstanceLastReadTokenUsageStore,
	type PeerKanbanInstanceLastReadTokenUsageStore,
} from "./peer-kanban-instance-last-read-token-usage-store";

// 跨机每日 token 用量单跳扇出聚合：
// - 仅服务本机调用（对端入口请求直连本机 DailyWorkProgressStatisticsService，绝不二次转发）；
// - 全部项目（workspaceId === null）且 includePeerInstances !== false 时并行拉取本机与各已配对对端，
//   显式传入聚合方的 workDayStartMinuteOfDay / dateKey / timeZone 对齐切日边界；
// - 对端离线或超时时安全回退到本机持久化的离线快照（同日并入今日与历史，跨日仅并入历史与 24h 滚动窗口），
//   对端明确关闭（disabled）时立即清除旧快照防离线复活，401 撤权立即清缓存、进入按配置代次隔离的冷却且绝不回退旧快照；
// - 合并前与单项目返回前再次核验配置/连接/清理代次，确保撤权或移除配对后在途旧响应被彻底丢弃；
// - 老版不支持（403 / 404 / 426）按配置代次与连接代次进入 5 分钟内存冷却，升级重连后自动重探；
// - 15 秒内存短缓存 + 并发在途请求合并，避免多标签页或高频切换放大远端流量。

export const PEER_DAILY_WORK_PROGRESS_TOKEN_USAGE_FANOUT_TIMEOUT_MS = 6_000;
export const PEER_DAILY_WORK_PROGRESS_TOKEN_USAGE_UNSUPPORTED_COOLDOWN_MS = 5 * 60_000;
export const PEER_DAILY_WORK_PROGRESS_TOKEN_USAGE_UNAUTHORIZED_COOLDOWN_MS = 5 * 60_000;
export const PEER_DAILY_WORK_PROGRESS_TOKEN_USAGE_SHORT_CACHE_TTL_MS = 15_000;
const MAXIMUM_SHORT_CACHE_ENTRIES = 64;

export interface PeerKanbanInstanceDailyWorkProgressTokenUsageFanoutDependencies {
	readLocalSummary: (request: RuntimeDailyWorkProgressRequest) => Promise<RuntimeDailyWorkProgressTokenUsageSummary>;
	readLocalWorkDayStartMinuteOfDay?: () => Promise<number>;
	peekLocalWorkDayStartMinuteOfDay?: () => number | null;
	readLocalInstanceDisplayName?: () => string;
	listPairedPeers?: () => Promise<PairedPeerKanbanInstanceRecordWithAccessToken[]>;
	findPairedPeer?: (
		persistentKanbanInstanceId: string,
	) => Promise<PairedPeerKanbanInstanceRecordWithAccessToken | null>;
	getConfigurationGeneration?: (persistentKanbanInstanceId: string) => number;
	getPeerConnectionGeneration?: (persistentKanbanInstanceId: string) => number;
	isPeerKnownUnavailable?: (persistentKanbanInstanceId: string) => boolean;
	lastReadTokenUsageStore?: PeerKanbanInstanceLastReadTokenUsageStore;
	readPeerSummary?: (
		endpoint: PeerKanbanInstanceIngressEndpoint,
		request: RuntimeDailyWorkProgressRequest,
	) => Promise<RuntimeDailyWorkProgressTokenUsageSummary>;
	now?: () => number;
	unsupportedCooldownMs?: number;
	unauthorizedCooldownMs?: number;
	shortCacheTtlMs?: number;
}

export interface PeerKanbanInstanceDailyWorkProgressTokenUsageFanout {
	getTokenUsageSummary: (
		request: RuntimeDailyWorkProgressRequest,
	) => Promise<RuntimeDailyWorkProgressTokenUsageSummary>;
	invalidatePeer: (persistentKanbanInstanceId: string) => void;
	recordAccessTokenRejected: (persistentKanbanInstanceId: string, configGenerationAtRejection?: number) => void;
}

interface PeerContributionOutcome {
	contribution: DailyWorkProgressTokenUsagePeerContribution;
	configGenerationAtStart: number;
	connectionGenerationAtStart: number;
	purgeGenerationAtStart: number;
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

function isUnauthorizedError(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 6 && current != null; depth += 1) {
		if (current instanceof PeerKanbanInstanceIngressAccessTokenRejectedError) {
			return true;
		}
		if (current instanceof PeerKanbanInstanceIngressRejectedRequestError && current.httpStatus === 401) {
			return true;
		}
		if (current instanceof TRPCClientError) {
			const code = (current.data as { code?: unknown } | null | undefined)?.code;
			if (code === "UNAUTHORIZED") {
				return true;
			}
		}
		current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
	}
	return false;
}

export function createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout(
	deps: PeerKanbanInstanceDailyWorkProgressTokenUsageFanoutDependencies,
): PeerKanbanInstanceDailyWorkProgressTokenUsageFanout {
	const readLocalInstanceDisplayName = deps.readLocalInstanceDisplayName ?? (() => "本机 Kanban");
	const listPairedPeers = deps.listPairedPeers ?? listPairedPeerKanbanInstanceRecordsWithAccessToken;
	const findPairedPeer = deps.findPairedPeer ?? findPairedPeerKanbanInstanceRecordWithAccessToken;
	const getConfigurationGeneration = deps.getConfigurationGeneration ?? getPeerKanbanInstanceConfigurationGeneration;
	const getPeerConnectionGeneration = deps.getPeerConnectionGeneration ?? (() => 0);
	const lastReadTokenUsageStore = deps.lastReadTokenUsageStore ?? getPeerKanbanInstanceLastReadTokenUsageStore();
	const readPeerSummary =
		deps.readPeerSummary ??
		(async (endpoint, request) =>
			await createPeerKanbanInstanceIngressTrpcClient(endpoint, {
				requestTimeoutMs: PEER_DAILY_WORK_PROGRESS_TOKEN_USAGE_FANOUT_TIMEOUT_MS,
			}).dailyWorkProgressStatistics.getTokenUsageSummary.query(request));
	const now = deps.now ?? Date.now;
	const unsupportedCooldownMs =
		deps.unsupportedCooldownMs ?? PEER_DAILY_WORK_PROGRESS_TOKEN_USAGE_UNSUPPORTED_COOLDOWN_MS;
	const unauthorizedCooldownMs =
		deps.unauthorizedCooldownMs ?? PEER_DAILY_WORK_PROGRESS_TOKEN_USAGE_UNAUTHORIZED_COOLDOWN_MS;
	const shortCacheTtlMs = deps.shortCacheTtlMs ?? PEER_DAILY_WORK_PROGRESS_TOKEN_USAGE_SHORT_CACHE_TTL_MS;

	const unsupportedCooldownByPeerId = new Map<
		string,
		{ expiresAtMs: number; configGeneration: number; connectionGeneration: number }
	>();
	const unauthorizedCooldownByPeerId = new Map<string, { expiresAtMs: number; configGeneration: number }>();
	const shortCacheByKey = new Map<
		string,
		{
			peerId: string;
			expiresAtMs: number;
			purgeGeneration: number;
			contribution: DailyWorkProgressTokenUsagePeerContribution;
		}
	>();
	const inFlightByKey = new Map<string, { peerId: string; promise: Promise<PeerContributionOutcome> }>();

	// 配对配置不变即视为同一次授权会话：connectionGeneration 仅用于让旧版不支持的冷却失效重探，
	// 不得因状态流首连/重连推进 connectionGeneration 而误杀同配对下已成功返回的 200 OK 响应。
	const isPeerConfigStillValid = (peerId: string, configGenerationAtStart: number): boolean =>
		getConfigurationGeneration(peerId) === configGenerationAtStart;

	const isPeerGenerationStillValid = (
		peerId: string,
		configGenerationAtStart: number,
		connectionGenerationAtStart: number,
	): boolean =>
		isPeerConfigStillValid(peerId, configGenerationAtStart) &&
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

	const isInUnauthorizedCooldown = (peerId: string, configGenerationAtStart: number, nowMs: number): boolean => {
		const existing = unauthorizedCooldownByPeerId.get(peerId);
		if (!existing) return false;
		if (existing.configGeneration === configGenerationAtStart && nowMs < existing.expiresAtMs) {
			return true;
		}
		unauthorizedCooldownByPeerId.delete(peerId);
		return false;
	};

	const recordUnsupportedCooldownIfStable = (
		peerId: string,
		configGenerationAtStart: number,
		connectionGenerationAtStart: number,
	): void => {
		if (isPeerGenerationStillValid(peerId, configGenerationAtStart, connectionGenerationAtStart)) {
			unsupportedCooldownByPeerId.set(peerId, {
				expiresAtMs: now() + unsupportedCooldownMs,
				configGeneration: configGenerationAtStart,
				connectionGeneration: connectionGenerationAtStart,
			});
		}
	};

	const clearPeerCaches = (peerId: string): void => {
		for (const [key, entry] of [...shortCacheByKey]) {
			if (entry.peerId === peerId) shortCacheByKey.delete(key);
		}
		for (const [key, entry] of [...inFlightByKey]) {
			if (entry.peerId === peerId) inFlightByKey.delete(key);
		}
	};

	const invalidatePeer = (peerId: string): void => {
		unsupportedCooldownByPeerId.delete(peerId);
		// 仅当配置代次已变更时清除 401 冷却，避免普通可达性抖动重新唤醒被拒令牌的无限重试。
		const unauthorized = unauthorizedCooldownByPeerId.get(peerId);
		if (unauthorized && unauthorized.configGeneration !== getConfigurationGeneration(peerId)) {
			unauthorizedCooldownByPeerId.delete(peerId);
		}
		clearPeerCaches(peerId);
	};

	const recordAccessTokenRejected = (peerId: string, configGenerationAtRejection?: number): void => {
		const currentConfigGeneration = getConfigurationGeneration(peerId);
		const targetConfigGeneration = configGenerationAtRejection ?? currentConfigGeneration;
		if (targetConfigGeneration === currentConfigGeneration) {
			unauthorizedCooldownByPeerId.set(peerId, {
				expiresAtMs: now() + unauthorizedCooldownMs,
				configGeneration: targetConfigGeneration,
			});
			clearPeerCaches(peerId);
			void lastReadTokenUsageStore.removeAllOfPeer(peerId).catch(() => undefined);
		}
	};

	const tryReadOfflineSnapshotContribution = async (input: {
		peerId: string;
		displayName: string;
		dateKey: string;
		timeZone: string;
		workDayStartMinuteOfDay: number;
		fallbackReason: string;
	}): Promise<DailyWorkProgressTokenUsagePeerContribution> => {
		const snapshot = await lastReadTokenUsageStore.read(input.peerId).catch(() => null);
		if (!snapshot) {
			return {
				persistentKanbanInstanceId: input.peerId,
				displayName: input.displayName,
				status: "unavailable",
				capturedAtEpochMs: null,
				reason: input.fallbackReason,
				summary: null,
			};
		}
		if (
			snapshot.timeZone !== input.timeZone ||
			snapshot.workDayStartMinuteOfDay !== input.workDayStartMinuteOfDay ||
			snapshot.dateKey > input.dateKey
		) {
			return {
				persistentKanbanInstanceId: input.peerId,
				displayName: input.displayName,
				status: "unavailable",
				capturedAtEpochMs: snapshot.capturedAtEpochMs,
				reason: `${input.fallbackReason}（离线缓存的统计窗口与当前不一致）`,
				summary: null,
			};
		}
		return {
			persistentKanbanInstanceId: input.peerId,
			displayName: input.displayName,
			status: "cached_offline",
			capturedAtEpochMs: snapshot.capturedAtEpochMs,
			reason: input.fallbackReason,
			summary: snapshot.summary,
			includeTodayBreakdown: snapshot.dateKey === input.dateKey,
		};
	};

	const readContributionForOnePeer = async (input: {
		peerId: string;
		displayName: string;
		dateKey: string;
		timeZone: string;
		workDayStartMinuteOfDay: number;
	}): Promise<PeerContributionOutcome> => {
		const { peerId, displayName, dateKey, timeZone, workDayStartMinuteOfDay } = input;
		const nowMs = now();
		const configGenerationAtStart = getConfigurationGeneration(peerId);
		const connectionGenerationAtStart = getPeerConnectionGeneration(peerId);
		const purgeGenerationAtStart = lastReadTokenUsageStore.currentPurgeGenerationOfPeer(peerId);
		const wrap = (contribution: DailyWorkProgressTokenUsagePeerContribution): PeerContributionOutcome => ({
			contribution,
			configGenerationAtStart,
			connectionGenerationAtStart,
			purgeGenerationAtStart,
		});

		if (isInUnauthorizedCooldown(peerId, configGenerationAtStart, nowMs)) {
			return wrap({
				persistentKanbanInstanceId: peerId,
				displayName,
				status: "unavailable",
				capturedAtEpochMs: null,
				reason: "所属实例拒绝了访问令牌，请重新配对",
				summary: null,
			});
		}

		if (deps.isPeerKnownUnavailable?.(peerId)) {
			// 对端离线时清除旧版不支持冷却，待升级重连后立即重探。
			unsupportedCooldownByPeerId.delete(peerId);
			return wrap(
				await tryReadOfflineSnapshotContribution({
					peerId,
					displayName,
					dateKey,
					timeZone,
					workDayStartMinuteOfDay,
					fallbackReason: "所属实例当前离线或不可达",
				}),
			);
		}

		if (isInUnsupportedCooldown(peerId, configGenerationAtStart, connectionGenerationAtStart, nowMs)) {
			return wrap({
				persistentKanbanInstanceId: peerId,
				displayName,
				status: "unsupported",
				capturedAtEpochMs: null,
				reason: "所属实例版本暂不支持跨机 token 汇总",
				summary: null,
			});
		}

		const cacheKey = JSON.stringify([peerId, dateKey, timeZone, workDayStartMinuteOfDay, configGenerationAtStart]);
		const cached = shortCacheByKey.get(cacheKey);
		if (cached && nowMs < cached.expiresAtMs && cached.purgeGeneration === purgeGenerationAtStart) {
			return wrap(cached.contribution);
		}
		const existingInFlight = inFlightByKey.get(cacheKey);
		if (existingInFlight) {
			return await existingInFlight.promise;
		}

		const fetchPromise = (async (): Promise<PeerContributionOutcome> => {
			try {
				const peer = await findPairedPeer(peerId);
				if (!peer) {
					invalidatePeer(peerId);
					return wrap({
						persistentKanbanInstanceId: peerId,
						displayName,
						status: "unavailable",
						capturedAtEpochMs: null,
						reason: "所属实例未配对或配对已移除",
						summary: null,
					});
				}
				const effectiveDisplayName = peer.displayName || displayName;
				if (
					!isPeerConfigStillValid(peerId, configGenerationAtStart) ||
					lastReadTokenUsageStore.currentPurgeGenerationOfPeer(peerId) !== purgeGenerationAtStart
				) {
					return wrap({
						persistentKanbanInstanceId: peerId,
						displayName: effectiveDisplayName,
						status: "unavailable",
						capturedAtEpochMs: null,
						reason: "所属实例连接或配对状态已变更，请稍后重试",
						summary: null,
					});
				}
				const outboundEndpoint: PeerKanbanInstanceIngressEndpoint = {
					...buildOutboundEndpointFromPairedPeerRecord(peer),
					shouldObserveAccessTokenRejection: () => getConfigurationGeneration(peerId) === configGenerationAtStart,
				};
				const rawResponse = await readPeerSummary(outboundEndpoint, {
					workspaceId: null,
					dateKey,
					timeZone,
					workDayStartMinuteOfDay,
				});
				if (
					!isPeerConfigStillValid(peerId, configGenerationAtStart) ||
					lastReadTokenUsageStore.currentPurgeGenerationOfPeer(peerId) !== purgeGenerationAtStart
				) {
					return wrap({
						persistentKanbanInstanceId: peerId,
						displayName: effectiveDisplayName,
						status: "unavailable",
						capturedAtEpochMs: null,
						reason: "所属实例连接或授权状态已变更，请稍后重试",
						summary: null,
					});
				}
				const parsed = runtimeDailyWorkProgressTokenUsageSummarySchema.safeParse(rawResponse);
				if (!parsed.success) {
					return wrap(
						await tryReadOfflineSnapshotContribution({
							peerId,
							displayName: effectiveDisplayName,
							dateKey,
							timeZone,
							workDayStartMinuteOfDay,
							fallbackReason: "所属实例返回的 token 用量格式无效",
						}),
					);
				}
				const summary = parsed.data;
				if (summary.status === "disabled") {
					// 仅当本机确实留存过该对端旧快照时才执行删除，避免长期 disabled 设备反复加文件锁并无谓推进 purgeGeneration。
					const existingSnapshot = await lastReadTokenUsageStore.read(peerId).catch(() => null);
					if (existingSnapshot !== null) {
						clearPeerCaches(peerId);
						await lastReadTokenUsageStore.removeAllOfPeer(peerId).catch(() => undefined);
					}
					const disabledContribution: DailyWorkProgressTokenUsagePeerContribution = {
						persistentKanbanInstanceId: peerId,
						displayName: effectiveDisplayName,
						status: "disabled",
						capturedAtEpochMs: null,
						reason: summary.unavailableReason ?? "所属实例已关闭 token 用量统计",
						summary: null,
					};
					if (shortCacheTtlMs > 0) {
						if (shortCacheByKey.size >= MAXIMUM_SHORT_CACHE_ENTRIES) {
							const oldestKey = shortCacheByKey.keys().next().value;
							if (oldestKey) shortCacheByKey.delete(oldestKey);
						}
						shortCacheByKey.set(cacheKey, {
							peerId,
							expiresAtMs: now() + shortCacheTtlMs,
							purgeGeneration: lastReadTokenUsageStore.currentPurgeGenerationOfPeer(peerId),
							contribution: disabledContribution,
						});
					}
					return wrap(disabledContribution);
				}
				if (summary.status !== "ready") {
					return wrap(
						await tryReadOfflineSnapshotContribution({
							peerId,
							displayName: effectiveDisplayName,
							dateKey,
							timeZone,
							workDayStartMinuteOfDay,
							fallbackReason: summary.unavailableReason ?? "所属实例 token 用量暂不可用",
						}),
					);
				}
				if (
					summary.dateKey !== dateKey ||
					summary.timeZone !== timeZone ||
					summary.workDayStartMinuteOfDay !== workDayStartMinuteOfDay
				) {
					return wrap(
						await tryReadOfflineSnapshotContribution({
							peerId,
							displayName: effectiveDisplayName,
							dateKey,
							timeZone,
							workDayStartMinuteOfDay,
							fallbackReason: "所属实例返回的统计窗口或日界线与请求不一致",
						}),
					);
				}
				const capturedAtEpochMs = now();
				lastReadTokenUsageStore.record(
					peerId,
					{
						dateKey,
						timeZone,
						workDayStartMinuteOfDay,
						summary,
						capturedAtEpochMs,
					},
					purgeGenerationAtStart,
				);
				const contribution: DailyWorkProgressTokenUsagePeerContribution = {
					persistentKanbanInstanceId: peerId,
					displayName: effectiveDisplayName,
					status: "live",
					capturedAtEpochMs,
					reason: null,
					summary,
					includeTodayBreakdown: true,
				};
				if (shortCacheTtlMs > 0) {
					if (shortCacheByKey.size >= MAXIMUM_SHORT_CACHE_ENTRIES) {
						const oldestKey = shortCacheByKey.keys().next().value;
						if (oldestKey) shortCacheByKey.delete(oldestKey);
					}
					shortCacheByKey.set(cacheKey, {
						peerId,
						expiresAtMs: capturedAtEpochMs + shortCacheTtlMs,
						purgeGeneration: purgeGenerationAtStart,
						contribution,
					});
				}
				return wrap(contribution);
			} catch (error) {
				if (isUnsupportedOrProtocolMismatchError(error)) {
					recordUnsupportedCooldownIfStable(peerId, configGenerationAtStart, connectionGenerationAtStart);
					return wrap({
						persistentKanbanInstanceId: peerId,
						displayName,
						status: "unsupported",
						capturedAtEpochMs: null,
						reason: "所属实例版本暂不支持跨机 token 汇总",
						summary: null,
					});
				}
				if (isUnauthorizedError(error)) {
					recordAccessTokenRejected(peerId, configGenerationAtStart);
					return wrap({
						persistentKanbanInstanceId: peerId,
						displayName,
						status: "unavailable",
						capturedAtEpochMs: null,
						reason: "所属实例拒绝了访问令牌，请重新配对",
						summary: null,
					});
				}
				// 请求期间并发发生过清理（撤权/移除配对/对端关闭）：不误报 401、不重复清库，也不回退旧快照。
				if (lastReadTokenUsageStore.currentPurgeGenerationOfPeer(peerId) !== purgeGenerationAtStart) {
					return wrap({
						persistentKanbanInstanceId: peerId,
						displayName,
						status: "unavailable",
						capturedAtEpochMs: null,
						reason: "所属实例连接或授权状态已变更，请稍后重试",
						summary: null,
					});
				}
				return wrap(
					await tryReadOfflineSnapshotContribution({
						peerId,
						displayName,
						dateKey,
						timeZone,
						workDayStartMinuteOfDay,
						fallbackReason: "所属实例当前离线或请求超时",
					}),
				);
			}
		})();

		inFlightByKey.set(cacheKey, { peerId, promise: fetchPromise });
		try {
			return await fetchPromise;
		} finally {
			if (inFlightByKey.get(cacheKey)?.promise === fetchPromise) {
				inFlightByKey.delete(cacheKey);
			}
		}
	};

	const verifyOutcomesBeforeAggregation = (
		outcomes: readonly PeerContributionOutcome[],
	): DailyWorkProgressTokenUsagePeerContribution[] => {
		const checkTimeMs = now();
		return outcomes.map((outcome) => {
			const { contribution, configGenerationAtStart, purgeGenerationAtStart } = outcome;
			if (contribution.summary === null) return contribution;
			const peerId = contribution.persistentKanbanInstanceId;
			if (
				!isPeerConfigStillValid(peerId, configGenerationAtStart) ||
				lastReadTokenUsageStore.currentPurgeGenerationOfPeer(peerId) !== purgeGenerationAtStart ||
				isInUnauthorizedCooldown(peerId, configGenerationAtStart, checkTimeMs)
			) {
				return {
					persistentKanbanInstanceId: peerId,
					displayName: contribution.displayName,
					status: "unavailable",
					capturedAtEpochMs: null,
					reason: "所属实例连接或授权状态已变更，请稍后重试",
					summary: null,
				};
			}
			return contribution;
		});
	};

	const readSinglePeerProjectSummary = async (
		request: RuntimeDailyWorkProgressRequest & { workspaceId: string },
	): Promise<RuntimeDailyWorkProgressTokenUsageSummary> => {
		const effectiveWorkDayStart =
			request.workDayStartMinuteOfDay ??
			deps.peekLocalWorkDayStartMinuteOfDay?.() ??
			(await deps.readLocalWorkDayStartMinuteOfDay?.().catch(() => null)) ??
			DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY;
		const parsedTarget = parsePeerKanbanInstanceQualifiedWorkspaceId(request.workspaceId);
		if (!parsedTarget) {
			return buildUnavailableDailyWorkProgressTokenUsageSummary({
				request,
				workDayStartMinuteOfDay: effectiveWorkDayStart,
				nowEpochMs: now(),
				status: "unavailable",
				reason: "项目 ID 的实例限定不合法。",
			});
		}
		const { persistentKanbanInstanceId: peerId, workspaceId: bareWorkspaceId } = parsedTarget;
		const configGenerationAtStart = getConfigurationGeneration(peerId);
		const connectionGenerationAtStart = getPeerConnectionGeneration(peerId);
		const purgeGenerationAtStart = lastReadTokenUsageStore.currentPurgeGenerationOfPeer(peerId);
		const nowMs = now();
		const fail = (
			reason: string,
			peerStatus: "unavailable" | "unsupported" | "disabled" = "unavailable",
			peerDisplayName = peerId,
		): RuntimeDailyWorkProgressTokenUsageSummary => ({
			...buildUnavailableDailyWorkProgressTokenUsageSummary({
				request,
				workDayStartMinuteOfDay: effectiveWorkDayStart,
				nowEpochMs: now(),
				status: peerStatus === "disabled" ? "disabled" : "unavailable",
				reason,
			}),
			peerAggregation: {
				scope: "single_peer",
				localInstanceDisplayName: readLocalInstanceDisplayName(),
				peers: [
					{
						persistentKanbanInstanceId: peerId,
						displayName: peerDisplayName,
						status: peerStatus,
						capturedAtEpochMs: null,
						priceSnapshotAsOfDate: null,
						reason,
					},
				],
			},
		});
		if (isInUnauthorizedCooldown(peerId, configGenerationAtStart, nowMs)) {
			return fail("所属实例拒绝了访问令牌，请重新配对");
		}
		const peer = await findPairedPeer(peerId).catch(() => null);
		if (!peer) {
			invalidatePeer(peerId);
			return fail("所属实例未配对或配对已移除");
		}
		if (
			!isPeerConfigStillValid(peerId, configGenerationAtStart) ||
			lastReadTokenUsageStore.currentPurgeGenerationOfPeer(peerId) !== purgeGenerationAtStart
		) {
			return fail("所属实例连接或配对状态已变更，请稍后重试", "unavailable", peer.displayName);
		}
		if (isInUnsupportedCooldown(peerId, configGenerationAtStart, connectionGenerationAtStart, nowMs)) {
			return fail("所属实例版本暂不支持跨实例 token 用量查询", "unsupported", peer.displayName);
		}
		try {
			const outboundEndpoint: PeerKanbanInstanceIngressEndpoint = {
				...buildOutboundEndpointFromPairedPeerRecord(peer),
				shouldObserveAccessTokenRejection: () => getConfigurationGeneration(peerId) === configGenerationAtStart,
			};
			const rawResponse = await readPeerSummary(outboundEndpoint, {
				workspaceId: bareWorkspaceId,
				dateKey: request.dateKey,
				timeZone: request.timeZone,
				workDayStartMinuteOfDay: effectiveWorkDayStart,
			});
			if (
				!isPeerConfigStillValid(peerId, configGenerationAtStart) ||
				lastReadTokenUsageStore.currentPurgeGenerationOfPeer(peerId) !== purgeGenerationAtStart ||
				isInUnauthorizedCooldown(peerId, configGenerationAtStart, now())
			) {
				return fail("所属实例连接或授权状态已变更，请稍后重试", "unavailable", peer.displayName);
			}
			const parsed = runtimeDailyWorkProgressTokenUsageSummarySchema.safeParse(rawResponse);
			if (!parsed.success) {
				return fail("所属实例返回的 token 用量格式无效", "unavailable", peer.displayName);
			}
			const summary = parsed.data;
			const capturedAtEpochMs = now();
			return {
				...summary,
				workspaceId: request.workspaceId,
				peerAggregation: {
					scope: "single_peer",
					localInstanceDisplayName: readLocalInstanceDisplayName(),
					peers: [
						{
							persistentKanbanInstanceId: peerId,
							displayName: peer.displayName,
							status:
								summary.status === "disabled"
									? "disabled"
									: summary.status === "ready"
										? "live"
										: "unavailable",
							capturedAtEpochMs: summary.status === "ready" ? capturedAtEpochMs : null,
							priceSnapshotAsOfDate: summary.priceSnapshot.asOfDate,
							reason: summary.unavailableReason,
						},
					],
				},
			};
		} catch (error) {
			if (isUnsupportedOrProtocolMismatchError(error)) {
				recordUnsupportedCooldownIfStable(peerId, configGenerationAtStart, connectionGenerationAtStart);
				return fail("所属实例版本暂不支持跨实例 token 用量查询", "unsupported", peer.displayName);
			}
			if (isUnauthorizedError(error)) {
				recordAccessTokenRejected(peerId, configGenerationAtStart);
				return fail("所属实例拒绝了访问令牌，请重新配对", "unavailable", peer.displayName);
			}
			return fail("所属实例 token 用量查询失败，请稍后重试", "unavailable", peer.displayName);
		}
	};

	const readLocalSummarySafely = async (
		request: RuntimeDailyWorkProgressRequest,
	): Promise<RuntimeDailyWorkProgressTokenUsageSummary> => {
		try {
			return await deps.readLocalSummary(request);
		} catch (error) {
			const fallbackWorkDayStart =
				request.workDayStartMinuteOfDay ??
				deps.peekLocalWorkDayStartMinuteOfDay?.() ??
				(await deps.readLocalWorkDayStartMinuteOfDay?.().catch(() => null)) ??
				DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY;
			return buildUnavailableDailyWorkProgressTokenUsageSummary({
				request,
				workDayStartMinuteOfDay: fallbackWorkDayStart,
				nowEpochMs: now(),
				status: "unavailable",
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	};

	return {
		getTokenUsageSummary: async (request) => {
			if (request.workspaceId !== null) {
				if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(request.workspaceId)) {
					return await readSinglePeerProjectSummary({ ...request, workspaceId: request.workspaceId });
				}
				return await deps.readLocalSummary(request);
			}

			const pairedPeers = await listPairedPeers().catch(() => [] as PairedPeerKanbanInstanceRecordWithAccessToken[]);
			const uniquePeers: PairedPeerKanbanInstanceRecordWithAccessToken[] = [];
			const seenPeerIds = new Set<string>();
			for (const peer of pairedPeers) {
				if (seenPeerIds.has(peer.persistentKanbanInstanceId)) continue;
				seenPeerIds.add(peer.persistentKanbanInstanceId);
				uniquePeers.push(peer);
			}
			if (uniquePeers.length === 0) {
				return await deps.readLocalSummary(request);
			}

			const localInstanceDisplayName = readLocalInstanceDisplayName();
			if (request.includePeerInstances === false) {
				const localSummary = await deps.readLocalSummary(request);
				return aggregateDailyWorkProgressTokenUsageSummaries({
					localSummary,
					localInstanceDisplayName,
					scope: "local_only",
					peerContributions: uniquePeers.map((peer) => ({
						persistentKanbanInstanceId: peer.persistentKanbanInstanceId,
						displayName: peer.displayName,
						status: "disabled",
						capturedAtEpochMs: null,
						reason: "已切换为仅查看本机",
						summary: null,
					})),
					nowEpochMs: now(),
				});
			}

			const queryPeersForWorkDayStart = (workDayStartMinuteOfDay: number) =>
				Promise.all(
					uniquePeers.map((peer) =>
						readContributionForOnePeer({
							peerId: peer.persistentKanbanInstanceId,
							displayName: peer.displayName,
							dateKey: request.dateKey,
							timeZone: request.timeZone,
							workDayStartMinuteOfDay,
						}),
					),
				);

			// 已知日界线时立即并行启动本机查询与全部对端查询；冷启动尚未读出日界线或读取后发生变化时再按权威日界线对齐。
			const initialWorkDayStart =
				request.workDayStartMinuteOfDay ?? deps.peekLocalWorkDayStartMinuteOfDay?.() ?? null;
			let localSummary: RuntimeDailyWorkProgressTokenUsageSummary;
			let peerOutcomes: PeerContributionOutcome[];
			if (initialWorkDayStart !== null) {
				[localSummary, peerOutcomes] = await Promise.all([
					readLocalSummarySafely(request),
					queryPeersForWorkDayStart(initialWorkDayStart),
				]);
				const authoritativeWorkDayStart = request.workDayStartMinuteOfDay ?? localSummary.workDayStartMinuteOfDay;
				if (authoritativeWorkDayStart !== initialWorkDayStart) {
					peerOutcomes = await queryPeersForWorkDayStart(authoritativeWorkDayStart);
				}
			} else {
				localSummary = await readLocalSummarySafely(request);
				const authoritativeWorkDayStart = request.workDayStartMinuteOfDay ?? localSummary.workDayStartMinuteOfDay;
				peerOutcomes = await queryPeersForWorkDayStart(authoritativeWorkDayStart);
			}

			return aggregateDailyWorkProgressTokenUsageSummaries({
				localSummary,
				localInstanceDisplayName,
				scope: "all_devices",
				peerContributions: verifyOutcomesBeforeAggregation(peerOutcomes),
				nowEpochMs: now(),
			});
		},
		invalidatePeer,
		recordAccessTokenRejected,
	};
}
