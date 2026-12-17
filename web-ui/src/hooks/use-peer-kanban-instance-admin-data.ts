import { useCallback, useEffect, useRef, useState } from "react";
import {
	fetchIssuedPeerAccessGrantsWithMetadata,
	fetchLocalInstancePeerAccessOverview,
	fetchPairedPeersWithLiveStatus,
	fetchPeerIngressAccessLog,
} from "@/runtime/peer-kanban-instance-admin-query";
import type {
	IssuedPeerAccessGrantSummary,
	LocalInstancePeerAccessOverview,
	PairedPeerLiveStatus,
	PeerIngressAccessLogEntry,
} from "@/utils/peer-kanban-instance-access-presentation";

export interface UsePeerKanbanInstanceAdminDataOptions {
	enabled: boolean;
	includeAccessLog?: boolean;
	accessLogGrantIdFilter?: string | null;
	accessLogLimit?: number;
}

export interface PeerKanbanInstanceAdminDataState {
	overview: LocalInstancePeerAccessOverview | null;
	peers: PairedPeerLiveStatus[];
	grants: IssuedPeerAccessGrantSummary[];
	latestAccessAtEpochMsByGrantId: Record<string, number>;
	accessLogEntries: PeerIngressAccessLogEntry[];
	isLoading: boolean;
	isRefreshing: boolean;
	hasRefreshedSinceOpen: boolean;
	isAccessLogLoading: boolean;
	errorMessage: string | null;
	accessLogErrorMessage: string | null;
	lastRefreshedAtEpochMs: number | null;
	refreshAll: () => Promise<void>;
	refreshOverview: () => Promise<LocalInstancePeerAccessOverview | null>;
	refreshPeers: () => Promise<PairedPeerLiveStatus[]>;
	refreshGrants: () => Promise<IssuedPeerAccessGrantSummary[]>;
	refreshAccessLog: (grantIdOverride?: string | null) => Promise<void>;
	setOverview: (overview: LocalInstancePeerAccessOverview) => void;
}

function errorMessageOf(error: unknown): string {
	return error instanceof Error && error.message.trim() ? error.message : String(error);
}

// 仅在弹窗 / 管理面板打开（enabled=true）时按需拉取本机控制面数据，
// 保持单机用户零后台轮询、且不在用户主动打开管理界面前提前创建本机身份文件。
// 日志筛选与切页只局部刷新 accessLog，不再触发整页全量重载或重复请求。
export function usePeerKanbanInstanceAdminData({
	enabled,
	includeAccessLog = true,
	accessLogGrantIdFilter = null,
	accessLogLimit = 50,
}: UsePeerKanbanInstanceAdminDataOptions): PeerKanbanInstanceAdminDataState {
	const [overview, setOverviewState] = useState<LocalInstancePeerAccessOverview | null>(null);
	const [peers, setPeers] = useState<PairedPeerLiveStatus[]>([]);
	const [grants, setGrants] = useState<IssuedPeerAccessGrantSummary[]>([]);
	const [latestAccessAtEpochMsByGrantId, setLatestAccessAtEpochMsByGrantId] = useState<Record<string, number>>({});
	const [accessLogEntries, setAccessLogEntries] = useState<PeerIngressAccessLogEntry[]>([]);
	const [isLoading, setIsLoading] = useState(false);
	const [hasRefreshedSinceOpen, setHasRefreshedSinceOpen] = useState(false);
	const [isRefreshing, setIsRefreshing] = useState(false);
	const [isAccessLogLoading, setIsAccessLogLoading] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [accessLogErrorMessage, setAccessLogErrorMessage] = useState<string | null>(null);
	const [lastRefreshedAtEpochMs, setLastRefreshedAtEpochMs] = useState<number | null>(null);

	const hasLoadedOnceRef = useRef(false);
	const requestGenerationRef = useRef(0);
	const accessLogGenerationRef = useRef(0);
	const includeAccessLogRef = useRef(includeAccessLog);
	const accessLogGrantIdFilterRef = useRef(accessLogGrantIdFilter);
	const accessLogLimitRef = useRef(accessLogLimit);
	includeAccessLogRef.current = includeAccessLog;
	accessLogGrantIdFilterRef.current = accessLogGrantIdFilter;
	accessLogLimitRef.current = accessLogLimit;

	const setOverview = useCallback((nextOverview: LocalInstancePeerAccessOverview) => {
		setOverviewState(nextOverview);
	}, []);

	const refreshOverview = useCallback(async (): Promise<LocalInstancePeerAccessOverview | null> => {
		try {
			const nextOverview = await fetchLocalInstancePeerAccessOverview();
			setOverviewState(nextOverview);
			return nextOverview;
		} catch (error) {
			setErrorMessage(errorMessageOf(error));
			return null;
		}
	}, []);

	const refreshPeers = useCallback(async (): Promise<PairedPeerLiveStatus[]> => {
		const nextPeers = await fetchPairedPeersWithLiveStatus();
		setPeers(nextPeers);
		return nextPeers;
	}, []);

	const refreshGrants = useCallback(async (): Promise<IssuedPeerAccessGrantSummary[]> => {
		const result = await fetchIssuedPeerAccessGrantsWithMetadata();
		setGrants(result.grants);
		setLatestAccessAtEpochMsByGrantId(result.latestAccessAtEpochMsByGrantId);
		return result.grants;
	}, []);

	const refreshAccessLog = useCallback(async (grantIdOverride?: string | null): Promise<void> => {
		const generation = ++accessLogGenerationRef.current;
		const effectiveGrantId = grantIdOverride === undefined ? accessLogGrantIdFilterRef.current : grantIdOverride;
		const effectiveLimit = accessLogLimitRef.current;
		setIsAccessLogLoading(true);
		setAccessLogErrorMessage(null);
		try {
			const entries = await fetchPeerIngressAccessLog({
				limit: effectiveLimit,
				...(effectiveGrantId ? { grantId: effectiveGrantId } : {}),
			});
			if (generation !== accessLogGenerationRef.current) return;
			setAccessLogEntries(entries);
		} catch (error) {
			if (generation !== accessLogGenerationRef.current) return;
			setAccessLogErrorMessage(errorMessageOf(error));
		} finally {
			if (generation === accessLogGenerationRef.current) {
				setIsAccessLogLoading(false);
			}
		}
	}, []);

	const refreshAll = useCallback(async (): Promise<void> => {
		const generation = ++requestGenerationRef.current;
		const shouldFetchAccessLogAtStart = includeAccessLogRef.current;
		const accessLogGenerationAtStart = accessLogGenerationRef.current;
		const accessLogKeyAtStart = `${accessLogGrantIdFilterRef.current ?? "__all__"}:${accessLogLimitRef.current}`;
		if (!hasLoadedOnceRef.current) {
			setIsLoading(true);
		} else {
			setIsRefreshing(true);
		}
		setErrorMessage(null);
		try {
			const [nextOverview, nextPeers, nextGrantsResult] = await Promise.all([
				fetchLocalInstancePeerAccessOverview(),
				fetchPairedPeersWithLiveStatus(),
				fetchIssuedPeerAccessGrantsWithMetadata(),
			]);
			if (generation !== requestGenerationRef.current) return;
			setOverviewState(nextOverview);
			setPeers(nextPeers);
			setGrants(nextGrantsResult.grants);
			setLatestAccessAtEpochMsByGrantId(nextGrantsResult.latestAccessAtEpochMsByGrantId);
			hasLoadedOnceRef.current = true;
			setLastRefreshedAtEpochMs(Date.now());
			const currentAccessLogKey = `${accessLogGrantIdFilterRef.current ?? "__all__"}:${accessLogLimitRef.current}`;
			// 若整页刷新在途期间筛选已切换并已独立触发局部拉取，则跳过旧次补拉，避免对同一筛选重复扫描日志。
			if (
				shouldFetchAccessLogAtStart &&
				includeAccessLogRef.current &&
				accessLogGenerationRef.current === accessLogGenerationAtStart &&
				currentAccessLogKey === accessLogKeyAtStart
			) {
				await refreshAccessLog();
			}
		} catch (error) {
			if (generation !== requestGenerationRef.current) return;
			setErrorMessage(errorMessageOf(error));
		} finally {
			if (generation === requestGenerationRef.current) {
				setIsLoading(false);
				setIsRefreshing(false);
				setHasRefreshedSinceOpen(true);
			}
		}
	}, [refreshAccessLog]);

	const wasEnabledRef = useRef(false);
	const lastFetchedAccessLogKeyRef = useRef<string | null>(null);
	useEffect(() => {
		const justOpened = enabled && !wasEnabledRef.current;
		wasEnabledRef.current = enabled;
		if (!enabled) {
			requestGenerationRef.current++;
			setIsLoading(false);
			setIsRefreshing(false);
			setHasRefreshedSinceOpen(false);
		}
		if (justOpened) {
			if (includeAccessLogRef.current) {
				lastFetchedAccessLogKeyRef.current = `${accessLogGrantIdFilterRef.current ?? "__all__"}:${accessLogLimitRef.current}`;
			}
			void refreshAll();
		}
	}, [enabled, refreshAll]);

	useEffect(() => {
		if (!enabled || !includeAccessLog) {
			lastFetchedAccessLogKeyRef.current = null;
			return;
		}
		const key = `${accessLogGrantIdFilter ?? "__all__"}:${accessLogLimit}`;
		if (lastFetchedAccessLogKeyRef.current === key) return;
		lastFetchedAccessLogKeyRef.current = key;
		void refreshAccessLog();
	}, [enabled, includeAccessLog, accessLogGrantIdFilter, accessLogLimit, refreshAccessLog]);

	return {
		overview,
		peers,
		grants,
		latestAccessAtEpochMsByGrantId,
		accessLogEntries,
		isLoading,
		isRefreshing,
		hasRefreshedSinceOpen,
		isAccessLogLoading,
		errorMessage,
		accessLogErrorMessage,
		lastRefreshedAtEpochMs,
		refreshAll,
		refreshOverview,
		refreshPeers,
		refreshGrants,
		refreshAccessLog,
		setOverview,
	};
}
