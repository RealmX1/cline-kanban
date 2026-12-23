import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
	readDailyWorkProgressStatisticsUpdateSnapshot,
	subscribeToDailyWorkProgressStatisticsUpdates,
} from "@/runtime/daily-work-progress-statistics-invalidation-events";
import { readDailyWorkProgressTokenUsageSummary } from "@/runtime/daily-work-progress-statistics-query";
import type {
	RuntimeDailyWorkProgressRequest,
	RuntimeDailyWorkProgressTokenUsageBreakdown,
	RuntimeDailyWorkProgressTokenUsageProviderBreakdown,
	RuntimeDailyWorkProgressTokenUsageSummary,
} from "@/runtime/types";
import { LocalStorageKey, readLocalStorageItem, writeLocalStorageItem } from "@/storage/local-storage-store";

export type DailyWorkProgressTokenUsageWindow = "today" | "24h" | "6h" | "1h";
export type DailyWorkProgressTokenUsageHeatmapMeasure = "cost" | "total" | "input_output";
export type DailyWorkProgressTokenUsageDeviceScope = "all_devices" | "local_only";
const WINDOW_DURATION_MS: Record<Exclude<DailyWorkProgressTokenUsageWindow, "today">, number> = {
	"24h": 24 * 3_600_000,
	"6h": 6 * 3_600_000,
	"1h": 3_600_000,
};
const WINDOWS: readonly DailyWorkProgressTokenUsageWindow[] = ["today", "24h", "6h", "1h"];
const HEATMAP_MEASURES: readonly DailyWorkProgressTokenUsageHeatmapMeasure[] = ["cost", "total", "input_output"];
const DEVICE_SCOPES: readonly DailyWorkProgressTokenUsageDeviceScope[] = ["all_devices", "local_only"];
const PEER_AGGREGATION_BACKGROUND_REFRESH_INTERVAL_MS = 60_000;

function createEmptyBreakdown(): RuntimeDailyWorkProgressTokenUsageBreakdown {
	return {
		inputTokens: 0,
		cacheWriteInputTokens: 0,
		cacheReadInputTokens: 0,
		outputTokens: 0,
		reasoningOutputTokens: 0,
		totalTokens: 0,
		requestCount: 0,
		estimatedCostUsd: 0,
		unpricedTokens: 0,
	};
}
function addBreakdown(
	target: RuntimeDailyWorkProgressTokenUsageBreakdown,
	source: RuntimeDailyWorkProgressTokenUsageBreakdown,
): void {
	target.inputTokens += source.inputTokens;
	target.cacheWriteInputTokens += source.cacheWriteInputTokens;
	target.cacheReadInputTokens += source.cacheReadInputTokens;
	target.outputTokens += source.outputTokens;
	target.reasoningOutputTokens += source.reasoningOutputTokens;
	target.totalTokens += source.totalTokens;
	target.requestCount += source.requestCount;
	target.estimatedCostUsd += source.estimatedCostUsd;
	target.unpricedTokens += source.unpricedTokens;
}

function resolveRollingWindowProviderDisplayName(
	providerId: string,
	providerDisplayNames: ReadonlyMap<string, string>,
): string {
	const direct = providerDisplayNames.get(providerId);
	if (direct) return direct;
	if (providerId === "antigravity") return providerDisplayNames.get("google") ?? "Google";
	if (providerId === "kimi-code") return providerDisplayNames.get("moonshot") ?? "Moonshot";
	if (providerId === "kimi-custom") return "Kimi 自定义";
	if (providerId.startsWith("kimi-custom:")) return providerId.slice("kimi-custom:".length);
	if (providerId === "omp") return "oh-my-pi";
	if (providerId.startsWith("omp:")) {
		const innerProviderId = providerId.slice(4);
		return providerDisplayNames.get(innerProviderId) ?? innerProviderId;
	}
	return providerId;
}

/** 滚动窗口在浏览器端从分钟桶求和；anchor 取运行时生成时刻加本地经过时间，不读设备时钟。 */
export function summarizeDailyWorkProgressTokenUsageWindow(
	summary: RuntimeDailyWorkProgressTokenUsageSummary,
	window: DailyWorkProgressTokenUsageWindow,
	anchorEpochMs: number,
): {
	total: RuntimeDailyWorkProgressTokenUsageBreakdown;
	providers: RuntimeDailyWorkProgressTokenUsageProviderBreakdown[];
} {
	if (window === "today") return { total: summary.today, providers: summary.todayByProvider };
	const windowStartEpochMs = anchorEpochMs - WINDOW_DURATION_MS[window];
	const total = createEmptyBreakdown();
	const providers = new Map<string, RuntimeDailyWorkProgressTokenUsageProviderBreakdown>();
	const providerDisplayNames = new Map(
		summary.priceSnapshot.sources.map((source) => [source.providerId, source.displayName]),
	);
	for (const bucket of summary.recentMinuteBuckets) {
		// 分钟桶只要有一部分落在窗口内就整桶计入：窗口边界的误差不超过一分钟。
		if (bucket.minuteStartEpochMs + 60_000 <= windowStartEpochMs || bucket.minuteStartEpochMs > anchorEpochMs)
			continue;
		addBreakdown(total, bucket);
		const key = JSON.stringify([bucket.providerId, bucket.planLabel]);
		let provider = providers.get(key);
		if (!provider) {
			provider = {
				...createEmptyBreakdown(),
				providerId: bucket.providerId,
				providerDisplayName: resolveRollingWindowProviderDisplayName(bucket.providerId, providerDisplayNames),
				planLabel: bucket.planLabel,
			};
			providers.set(key, provider);
		}
		addBreakdown(provider, bucket);
	}
	return {
		total,
		providers: [...providers.values()].sort(
			(a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens,
		),
	};
}

function readStoredChoice<T extends string>(key: LocalStorageKey, choices: readonly T[], fallback: T): T {
	const stored = readLocalStorageItem(key);
	return choices.includes(stored as T) ? (stored as T) : fallback;
}

export function useDailyWorkProgressTokenUsage(input: {
	request: RuntimeDailyWorkProgressRequest;
	workDayStartMinuteOfDay: number;
	isExpanded: boolean;
	refreshGeneration?: number;
}) {
	const updates = useSyncExternalStore(
		subscribeToDailyWorkProgressStatisticsUpdates,
		readDailyWorkProgressStatisticsUpdateSnapshot,
	);
	// 摘要带上它所属的请求：切换项目、日期、日界线或设备范围后，旧摘要不再显示，失败时显示错误而不是上一范围的数字。
	const [loaded, setLoaded] = useState<{
		requestKey: string;
		summary: RuntimeDailyWorkProgressTokenUsageSummary;
		receivedAtPerformanceMs: number;
	} | null>(null);
	const [error, setError] = useState<{ requestKey: string; message: string } | null>(null);
	const [nowPerformanceMs, setNowPerformanceMs] = useState(() => performance.now());
	const [peerRefreshTick, setPeerRefreshTick] = useState(0);
	const [selectedWindow, setSelectedWindow] = useState<DailyWorkProgressTokenUsageWindow>(() =>
		readStoredChoice(LocalStorageKey.DailyWorkProgressTokenUsageWindow, WINDOWS, "today"),
	);
	const [heatmapMeasure, setHeatmapMeasure] = useState<DailyWorkProgressTokenUsageHeatmapMeasure>(() =>
		readStoredChoice(LocalStorageKey.DailyWorkProgressTokenUsageHeatmapMeasure, HEATMAP_MEASURES, "cost"),
	);
	const [deviceScope, setDeviceScope] = useState<DailyWorkProgressTokenUsageDeviceScope>(() =>
		readStoredChoice(LocalStorageKey.DailyWorkProgressTokenUsageDeviceScope, DEVICE_SCOPES, "all_devices"),
	);
	const requestGenerationRef = useRef(0);
	const { workspaceId, dateKey, timeZone } = input.request;
	const includePeerInstances = workspaceId === null ? deviceScope === "all_devices" : undefined;
	const requestKey = JSON.stringify([
		workspaceId,
		dateKey,
		timeZone,
		input.workDayStartMinuteOfDay,
		includePeerInstances ?? null,
	]);
	useEffect(() => {
		const request: RuntimeDailyWorkProgressRequest = {
			workspaceId,
			dateKey,
			timeZone,
			...(includePeerInstances !== undefined ? { includePeerInstances } : {}),
		};
		const generation = ++requestGenerationRef.current;
		let cancelled = false;
		void readDailyWorkProgressTokenUsageSummary(request)
			.then((next) => {
				if (cancelled || generation !== requestGenerationRef.current) return;
				// 日界线未对齐时由进展 hook 采用新设置并重算 dateKey，这里等下一次请求。
				if (next.workDayStartMinuteOfDay !== input.workDayStartMinuteOfDay) return;
				const receivedAt = performance.now();
				setLoaded({
					requestKey: JSON.stringify([
						workspaceId,
						dateKey,
						timeZone,
						next.workDayStartMinuteOfDay,
						includePeerInstances ?? null,
					]),
					summary: next,
					receivedAtPerformanceMs: receivedAt,
				});
				setNowPerformanceMs(receivedAt);
				setError(null);
			})
			.catch(() => {
				if (cancelled || generation !== requestGenerationRef.current) return;
				setError({
					requestKey: JSON.stringify([
						workspaceId,
						dateKey,
						timeZone,
						input.workDayStartMinuteOfDay,
						includePeerInstances ?? null,
					]),
					message: "token 用量暂时无法读取。",
				});
			});
		return () => {
			cancelled = true;
		};
	}, [
		workspaceId,
		dateKey,
		timeZone,
		input.workDayStartMinuteOfDay,
		includePeerInstances,
		input.refreshGeneration,
		peerRefreshTick,
		updates.tokenUsageGeneration,
		updates.quietGeneration,
	]);
	const summary = loaded?.requestKey === requestKey ? loaded.summary : null;
	const hasActivePeerAggregation =
		summary?.peerAggregation?.scope === "all_devices" && summary.peerAggregation.peers.length > 0;
	useEffect(() => {
		// 展开且页面可见时每分钟重算滚动窗口；若已启用跨机汇总且存在对端，同时低频刷新远端设备用量，
		// 避免本机空闲而对端活跃时顶栏与面板数字停滞（服务端带 15s 短缓存与在途合并）。
		if (!input.isExpanded && !hasActivePeerAggregation) return;
		const tick = () => {
			if (document.visibilityState !== "visible") return;
			if (input.isExpanded) setNowPerformanceMs(performance.now());
			if (hasActivePeerAggregation) setPeerRefreshTick((count) => count + 1);
		};
		if (input.isExpanded && document.visibilityState === "visible") setNowPerformanceMs(performance.now());
		const timer = window.setInterval(tick, PEER_AGGREGATION_BACKGROUND_REFRESH_INTERVAL_MS);
		document.addEventListener("visibilitychange", tick);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", tick);
		};
	}, [input.isExpanded, hasActivePeerAggregation]);
	const selectWindow = useCallback((window: DailyWorkProgressTokenUsageWindow) => {
		setSelectedWindow(window);
		writeLocalStorageItem(LocalStorageKey.DailyWorkProgressTokenUsageWindow, window);
	}, []);
	const selectHeatmapMeasure = useCallback((measure: DailyWorkProgressTokenUsageHeatmapMeasure) => {
		setHeatmapMeasure(measure);
		writeLocalStorageItem(LocalStorageKey.DailyWorkProgressTokenUsageHeatmapMeasure, measure);
	}, []);
	const selectDeviceScope = useCallback((scope: DailyWorkProgressTokenUsageDeviceScope) => {
		setDeviceScope(scope);
		writeLocalStorageItem(LocalStorageKey.DailyWorkProgressTokenUsageDeviceScope, scope);
	}, []);
	const anchorEpochMs =
		summary && loaded
			? summary.generatedAtEpochMs + Math.max(0, nowPerformanceMs - loaded.receivedAtPerformanceMs)
			: null;
	const displayed =
		summary && anchorEpochMs !== null
			? summarizeDailyWorkProgressTokenUsageWindow(summary, selectedWindow, anchorEpochMs)
			: null;
	return {
		summary,
		error: error?.requestKey === requestKey ? error.message : null,
		selectedWindow,
		selectWindow,
		heatmapMeasure,
		selectHeatmapMeasure,
		deviceScope,
		selectDeviceScope,
		displayed,
	};
}
export type DailyWorkProgressTokenUsageController = ReturnType<typeof useDailyWorkProgressTokenUsage>;
