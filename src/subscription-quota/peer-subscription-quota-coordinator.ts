import type {
	SubscriptionQuotaProviderId,
	SubscriptionQuotaRawAccountObservation,
	SubscriptionQuotaRawPoolObservation,
	SubscriptionQuotaSourceKind,
	SubscriptionQuotaWindowSnapshot,
} from "../core/subscription-quota-contract";

// 多设备共享订阅去重与单主轮询协调（M2 / M4 / ws-a）：
// 1. 按 (providerId, accountFingerprint) 选举字典序最小的在线持有有效凭据实例为唯一主动轮询主节点（5 分钟租约，失联自动接管）；
// 2. F08：新观测失败而旧观测成功时，保留旧成功池与原 sampledAtEpochMs（绝不推进采样时间掩盖陈旧状态），仅合入 retryAtEpochMs；
// 3. F09：区分权威全量快照（active_rpc / active_cli / active_http）与局部被动更新（statusline_stdin / passive_transcript）：
//    权威全量快照成功时可清除已使用 ResetCredit、已禁用次级窗口与已移除模型池。

const SAME_RESET_CYCLE_TOLERANCE_MS = 5 * 60_000;
const LEADER_LEASE_FRESHNESS_MS = 5 * 60_000;

export interface OnlinePeerQuotaParticipant {
	instanceId: string;
	lastSeenAtEpochMs: number;
	knownCredentialFingerprints: ReadonlyArray<{
		providerId: SubscriptionQuotaProviderId;
		accountFingerprint: string;
	}>;
}

export function resolveActivePollerLeaderInstanceId(input: {
	localInstanceId: string;
	localHasValidCredentials?: boolean;
	providerId: SubscriptionQuotaProviderId;
	accountFingerprint: string;
	onlinePeers: readonly OnlinePeerQuotaParticipant[];
	nowEpochMs: number;
	leaseTtlMs?: number;
}): { leaderInstanceId: string; isLocalLeader: boolean } {
	const leaseTtlMs = input.leaseTtlMs ?? LEADER_LEASE_FRESHNESS_MS;
	const eligibleIds = new Set<string>();
	if (input.localHasValidCredentials !== false) {
		eligibleIds.add(input.localInstanceId);
	}

	for (const peer of input.onlinePeers) {
		if (input.nowEpochMs - peer.lastSeenAtEpochMs > leaseTtlMs) {
			continue;
		}
		const hasAccount = peer.knownCredentialFingerprints.some(
			(cred) => cred.providerId === input.providerId && cred.accountFingerprint === input.accountFingerprint,
		);
		if (hasAccount) {
			eligibleIds.add(peer.instanceId);
		}
	}

	if (eligibleIds.size === 0) {
		return { leaderInstanceId: input.localInstanceId, isLocalLeader: true };
	}

	const sorted = Array.from(eligibleIds).sort((a, b) => a.localeCompare(b));
	const leaderInstanceId = sorted[0] ?? input.localInstanceId;
	return {
		leaderInstanceId,
		isLocalLeader: leaderInstanceId === input.localInstanceId,
	};
}

function isAuthoritativeFullSnapshotSource(sourceKind: SubscriptionQuotaSourceKind): boolean {
	return sourceKind === "active_rpc" || sourceKind === "active_cli" || sourceKind === "active_http";
}

function mergeMonotonicWindow(
	existing: SubscriptionQuotaWindowSnapshot | null,
	incoming: SubscriptionQuotaWindowSnapshot | null,
	existingSampledAt: number,
	incomingSampledAt: number,
	incomingIsAuthoritativeFull: boolean,
): SubscriptionQuotaWindowSnapshot | null {
	if (!incoming) {
		// F09：权威全量快照（时间戳更新）明确不再返回某窗口（如 AGY 禁用 5h 桶 / 套餐变更）时，清除旧窗口；
		// 局部被动更新（statusline / transcript）省略某窗口时保留旧值。
		if (incomingIsAuthoritativeFull && incomingSampledAt >= existingSampledAt) {
			return null;
		}
		return existing;
	}
	if (!existing) {
		return incoming;
	}
	if (existing.resetsAtEpochMs !== null && incoming.resetsAtEpochMs !== null) {
		const resetDiff = incoming.resetsAtEpochMs - existing.resetsAtEpochMs;
		if (resetDiff > SAME_RESET_CYCLE_TOLERANCE_MS) {
			return incoming;
		}
		if (resetDiff < -SAME_RESET_CYCLE_TOLERANCE_MS) {
			return existing;
		}
		if (incomingSampledAt >= existingSampledAt) {
			return incoming.usedPercent >= existing.usedPercent
				? incoming
				: {
						...incoming,
						usedPercent: existing.usedPercent,
						remainingPercent: existing.remainingPercent,
					};
		}
		return existing.usedPercent >= incoming.usedPercent
			? existing
			: {
					...existing,
					usedPercent: incoming.usedPercent,
					remainingPercent: incoming.remainingPercent,
				};
	}
	return incomingSampledAt >= existingSampledAt ? incoming : existing;
}

function mergeRawPoolObservation(
	existing: SubscriptionQuotaRawPoolObservation,
	incoming: SubscriptionQuotaRawPoolObservation,
	existingSampledAt: number,
	incomingSampledAt: number,
	incomingIsAuthoritativeFull: boolean,
): SubscriptionQuotaRawPoolObservation {
	if (incoming.status !== "ok" && existing.status === "ok") {
		const mergedRetryAt =
			incoming.retryAtEpochMs !== null &&
			(existing.retryAtEpochMs === null || incoming.retryAtEpochMs > existing.retryAtEpochMs)
				? incoming.retryAtEpochMs
				: existing.retryAtEpochMs;
		return {
			...existing,
			retryAtEpochMs: mergedRetryAt,
		};
	}
	if (existing.status !== "ok" && incoming.status === "ok") {
		return incoming;
	}
	if (existing.status !== "ok" && incoming.status !== "ok") {
		return incomingSampledAt >= existingSampledAt ? incoming : existing;
	}

	// F09 + R5：
	// 1. 若旧快照已权威报告重置券且时间戳更新（incomingSampledAt < existingSampledAt），绝不用较旧快照复活已用券；
	// 2. 若新快照权威报告 0 张券且时间戳不旧，立即清零；
	// 3. 若新快照仅报告数量占位（expiresAtEpochMs 全 null，如补充查询失败），但旧快照已持有对应到期时间，
	//    保留旧快照中已知到期时间的可用券（按最新数量裁剪），避免丢失到期提醒！
	let preferredCredits = existing.resetCredits;
	let preferredCreditsAuthoritative = existing.resetCreditsAuthoritativelyReported;
	const incomingIsCountOnlyPlaceholder =
		incoming.resetCredits.length > 0 && incoming.resetCredits.every((credit) => credit.expiresAtEpochMs === null);
	const existingKnownExpiryCredits = existing.resetCredits.filter(
		(credit) => credit.status.toLowerCase() === "available" && credit.expiresAtEpochMs !== null,
	);
	if (incomingSampledAt < existingSampledAt && existing.resetCreditsAuthoritativelyReported === true) {
		preferredCredits = existing.resetCredits;
		preferredCreditsAuthoritative = true;
	} else if (incoming.resetCreditsAuthoritativelyReported === true && incomingSampledAt >= existingSampledAt) {
		if (incomingIsCountOnlyPlaceholder && existingKnownExpiryCredits.length > 0) {
			const sortedKnown = [...existingKnownExpiryCredits].sort(
				(a, b) =>
					(a.expiresAtEpochMs ?? Number.POSITIVE_INFINITY) - (b.expiresAtEpochMs ?? Number.POSITIVE_INFINITY),
			);
			const preserved = sortedKnown.slice(0, incoming.resetCredits.length);
			preferredCredits =
				preserved.length < incoming.resetCredits.length
					? [...preserved, ...incoming.resetCredits.slice(preserved.length)]
					: preserved;
			preferredCreditsAuthoritative = true;
		} else {
			preferredCredits = incoming.resetCredits;
			preferredCreditsAuthoritative = true;
		}
	} else if (
		incomingSampledAt >= existingSampledAt &&
		incoming.resetCredits.length > 0 &&
		(incoming.resetCredits.some((c) => c.expiresAtEpochMs !== null) || existing.resetCredits.length === 0)
	) {
		preferredCredits = incoming.resetCredits;
		preferredCreditsAuthoritative =
			incoming.resetCreditsAuthoritativelyReported ?? existing.resetCreditsAuthoritativelyReported;
	}

	const mergedRetryAt =
		existing.retryAtEpochMs !== null && incoming.retryAtEpochMs !== null
			? Math.max(existing.retryAtEpochMs, incoming.retryAtEpochMs)
			: (incoming.retryAtEpochMs ?? existing.retryAtEpochMs);

	const effectivePoolSampledAt = Math.max(
		existing.sampledAtEpochMs ?? existingSampledAt,
		incoming.sampledAtEpochMs ?? incomingSampledAt,
	);

	return {
		poolId: existing.poolId,
		poolLabel: incomingSampledAt >= existingSampledAt ? incoming.poolLabel : existing.poolLabel,
		topWindow: mergeMonotonicWindow(
			existing.topWindow,
			incoming.topWindow,
			existing.sampledAtEpochMs ?? existingSampledAt,
			incoming.sampledAtEpochMs ?? incomingSampledAt,
			incomingIsAuthoritativeFull,
		),
		secondaryWindow: mergeMonotonicWindow(
			existing.secondaryWindow,
			incoming.secondaryWindow,
			existing.sampledAtEpochMs ?? existingSampledAt,
			incoming.sampledAtEpochMs ?? incomingSampledAt,
			incomingIsAuthoritativeFull,
		),
		intermediateWindows:
			incomingIsAuthoritativeFull && incomingSampledAt >= existingSampledAt
				? incoming.intermediateWindows
				: incoming.intermediateWindows.length > 0
					? incoming.intermediateWindows
					: existing.intermediateWindows,
		resetCredits: preferredCredits,
		...(preferredCreditsAuthoritative !== undefined
			? { resetCreditsAuthoritativelyReported: preferredCreditsAuthoritative }
			: {}),
		overflowBalance: incoming.overflowBalance ?? existing.overflowBalance,
		status: "ok",
		error: null,
		failureKind: null,
		retryAtEpochMs: mergedRetryAt,
		sampledAtEpochMs: effectivePoolSampledAt,
	};
}

/**
 * 合并来自同一 (providerId, accountFingerprint) 的两份观测快照（本地或跨设备复制）。
 */
export function mergeSubscriptionQuotaAccountObservations(
	existing: SubscriptionQuotaRawAccountObservation | null,
	incoming: SubscriptionQuotaRawAccountObservation,
): SubscriptionQuotaRawAccountObservation {
	if (!existing) {
		return incoming;
	}
	if (existing.providerId !== incoming.providerId || existing.accountFingerprint !== incoming.accountFingerprint) {
		return incoming;
	}

	const existingHasOkPool = existing.pools.some((pool) => pool.status === "ok");
	const incomingHasOkPool = incoming.pools.some((pool) => pool.status === "ok");

	// F08：当旧观测成功而新观测全部失败时，绝不推进 sampledAtEpochMs，仅合并 retryAtEpochMs！
	// 避免持续探针失败掩盖数据陈旧并破坏 30m/2h 陈旧降级策略。
	if (existingHasOkPool && !incomingHasOkPool) {
		const retryByPoolId = new Map<string, number>();
		for (const pool of incoming.pools) {
			if (pool.retryAtEpochMs !== null) {
				retryByPoolId.set(pool.poolId, pool.retryAtEpochMs);
			}
		}
		if (retryByPoolId.size === 0) {
			return existing;
		}
		return {
			...existing,
			pools: existing.pools.map((pool) => {
				const nextRetry = retryByPoolId.get(pool.poolId);
				if (nextRetry === undefined) {
					return pool;
				}
				return {
					...pool,
					retryAtEpochMs: pool.retryAtEpochMs !== null ? Math.max(pool.retryAtEpochMs, nextRetry) : nextRetry,
				};
			}),
		};
	}

	// R9：局部快照（含经对端复制来的局部快照，isPartialSnapshot=true）绝不视作权威全量，避免误删 Fable 等未出现池。
	const incomingIsAuthoritativeFull =
		incoming.isPartialSnapshot !== true &&
		(isAuthoritativeFullSnapshotSource(incoming.sourceKind) || incoming.sourceKind === "peer_replicated");
	const newerIsIncoming = incoming.sampledAtEpochMs >= existing.sampledAtEpochMs;
	const existingPoolById = new Map(existing.pools.map((pool) => [pool.poolId, pool]));
	const mergedPools: SubscriptionQuotaRawPoolObservation[] = [];
	const seenPoolIds = new Set<string>();

	for (const incomingPool of incoming.pools) {
		seenPoolIds.add(incomingPool.poolId);
		const prev = existingPoolById.get(incomingPool.poolId);
		if (!prev) {
			mergedPools.push({
				...incomingPool,
				sampledAtEpochMs: incomingPool.sampledAtEpochMs ?? incoming.sampledAtEpochMs,
			});
		} else {
			mergedPools.push(
				mergeRawPoolObservation(
					prev,
					incomingPool,
					existing.sampledAtEpochMs,
					incoming.sampledAtEpochMs,
					incomingIsAuthoritativeFull,
				),
			);
		}
	}

	// F09 + R9：仅当新观测不是权威全量成功快照（或时间更早）时，保留未出现在新快照中的历史池及其原始 sampledAtEpochMs！
	const shouldRetainUnmentionedPools = !(incomingIsAuthoritativeFull && incomingHasOkPool && newerIsIncoming);
	if (shouldRetainUnmentionedPools) {
		for (const prevPool of existing.pools) {
			if (!seenPoolIds.has(prevPool.poolId)) {
				mergedPools.push({
					...prevPool,
					sampledAtEpochMs: prevPool.sampledAtEpochMs ?? existing.sampledAtEpochMs,
				});
			}
		}
	}

	const mergedIsPartial =
		existing.isPartialSnapshot === true && incoming.isPartialSnapshot === true
			? true
			: incomingIsAuthoritativeFull
				? false
				: existing.isPartialSnapshot;

	return {
		providerId: existing.providerId,
		accountFingerprint: existing.accountFingerprint,
		planTierLabel:
			(newerIsIncoming ? incoming.planTierLabel : existing.planTierLabel) ??
			existing.planTierLabel ??
			incoming.planTierLabel,
		sampledAtEpochMs: Math.max(existing.sampledAtEpochMs, incoming.sampledAtEpochMs),
		sourceKind: newerIsIncoming ? incoming.sourceKind : existing.sourceKind,
		samplingInstanceId: newerIsIncoming ? incoming.samplingInstanceId : existing.samplingInstanceId,
		...(mergedIsPartial !== undefined ? { isPartialSnapshot: mergedIsPartial } : {}),
		pools: mergedPools,
	};
}
