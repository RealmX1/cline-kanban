import { buildAgentConversationTimelineNodes } from "@runtime-agent-conversation-timeline-grouping";
import { ArrowDownToLine, CloudOff, Download, RotateCcw, Search, X } from "lucide-react";
import { type MutableRefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatCompactByteLength } from "@/components/detail-panels/agent-conversation-chat-message-item";
import { AgentConversationTimeline } from "@/components/detail-panels/agent-conversation-timeline";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { useSharedMobileFocusViewCollapsibleControls } from "@/hooks/use-mobile-focus-view-collapsible-controls";
import {
	type TaskConversationHistoryController,
	useTaskConversationHistory,
} from "@/hooks/use-task-conversation-history";
import {
	buildTaskConversationHistoryClientCacheKey,
	getTaskConversationHistoryClientCacheEntry,
	updateTaskConversationHistoryClientCacheUiState,
} from "@/runtime/task-conversation-history-client-cache";
import type { RuntimeTaskConversationHistoryBodyLocator } from "@/runtime/types";
import {
	useTaskConversationTranscriptDocumentVisibilityPreference,
	useTaskConversationTranscriptKeepSubstantiveAnalysisInLevel0Preference,
} from "@/runtime/use-user-interface-preferences-shared-across-browser-origins";

function formatShortTimestamp(epochMs: number | null): string {
	if (!epochMs) return "";
	const date = new Date(epochMs);
	const hours = String(date.getHours()).padStart(2, "0");
	const minutes = String(date.getMinutes()).padStart(2, "0");
	return `${hours}:${minutes}`;
}

export function TaskConversationTranscriptDocumentReaderPanel({
	workspaceId,
	workspaceTaskId,
	taskConversationSessionId,
	taskIncarnationCreatedAtEpochMs,
	nativeTranscriptBindingKey,
	isVisible = true,
	answerStreaming = false,
	scrollContainerRef,
	offlineOnly = false,
	manualSpeechOnly = false,
	reserveCorner = 0,
	offlineBannerTitle,
	onBackToOfflineBoard,
	onRetryOnlineConnection,
	externalHistory,
	embeddedMode = false,
	spotlightMessageId = null,
	scrollToLatestRequestNonce = 0,
}: {
	workspaceId: string | null;
	workspaceTaskId: string;
	taskConversationSessionId: string;
	taskIncarnationCreatedAtEpochMs?: number | null;
	nativeTranscriptBindingKey?: string;
	isVisible?: boolean;
	answerStreaming?: boolean;
	scrollContainerRef?: MutableRefObject<HTMLElement | null>;
	offlineOnly?: boolean;
	manualSpeechOnly?: boolean;
	reserveCorner?: number;
	offlineBannerTitle?: string;
	onBackToOfflineBoard?: () => void;
	onRetryOnlineConnection?: () => void;
	externalHistory?: TaskConversationHistoryController;
	embeddedMode?: boolean;
	spotlightMessageId?: string | null;
	scrollToLatestRequestNonce?: number;
}) {
	const cacheKey = workspaceId
		? buildTaskConversationHistoryClientCacheKey(
				workspaceId,
				workspaceTaskId,
				taskConversationSessionId,
				taskIncarnationCreatedAtEpochMs ?? null,
			)
		: null;
	const initialCacheEntry = cacheKey ? getTaskConversationHistoryClientCacheEntry(cacheKey) : null;

	const internalHistory = useTaskConversationHistory({
		workspaceId,
		workspaceTaskId,
		taskConversationSessionId,
		taskIncarnationCreatedAtEpochMs,
		nativeTranscriptBindingKey,
		transcriptReadConsistency: "stable_snapshot",
		detailLevel: "skeleton",
		primaryMessageLimit: 20,
		offlineOnly,
		enabled: !externalHistory,
	});
	const history = externalHistory ?? internalHistory;

	const [visibility, setVisibility] = useTaskConversationTranscriptDocumentVisibilityPreference();
	const [keepSubstantiveMidTurnInLevel0, setKeepSubstantiveMidTurnInLevel0] =
		useTaskConversationTranscriptKeepSubstantiveAnalysisInLevel0Preference();
	const [searchQuery, setSearchQuery] = useState("");
	const [expandedGroupKeys, setExpandedGroupKeys] = useState<ReadonlySet<string>>(
		() => new Set(initialCacheEntry?.expandedGroupKeys ?? []),
	);
	const [expandedItemIds, setExpandedItemIds] = useState<ReadonlySet<string>>(
		() => new Set(initialCacheEntry?.expandedItemIds ?? []),
	);
	const [isScrolledAwayFromLatest, setIsScrolledAwayFromLatest] = useState(false);
	const documentScrollContainerRef = useRef<HTMLDivElement | null>(null);
	const savedScrollTopRef = useRef<number>(initialCacheEntry?.scrollTop ?? 0);
	const olderPageAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
	const scrollToLatestAfterReadRef = useRef(initialCacheEntry?.scrollTop === null || initialCacheEntry === null);
	const isMobile = useIsMobile();
	const controls = useSharedMobileFocusViewCollapsibleControls();
	const upperToolsExpanded = !controls?.isEnabled || controls.upperNavigationAndToolsExpanded;

	// Restore cached expansion & scroll state when switching session
	const previousCacheKeyRef = useRef<string | null>(cacheKey);
	useEffect(() => {
		if (previousCacheKeyRef.current === cacheKey) return;
		previousCacheKeyRef.current = cacheKey;
		const cached = cacheKey ? getTaskConversationHistoryClientCacheEntry(cacheKey) : null;
		setExpandedGroupKeys(new Set(cached?.expandedGroupKeys ?? []));
		setExpandedItemIds(new Set(cached?.expandedItemIds ?? []));
		savedScrollTopRef.current = cached?.scrollTop ?? 0;
		scrollToLatestAfterReadRef.current = !cached || cached.scrollTop === null;
	}, [cacheKey]);

	const handleExpandedGroupKeysChange = useCallback(
		(next: ReadonlySet<string>) => {
			setExpandedGroupKeys(next);
			if (cacheKey) {
				updateTaskConversationHistoryClientCacheUiState(cacheKey, {
					expandedGroupKeys: Array.from(next),
				});
			}
		},
		[cacheKey],
	);

	const handleExpandedItemIdsChange = useCallback(
		(next: ReadonlySet<string>) => {
			setExpandedItemIds(next);
			if (cacheKey) {
				updateTaskConversationHistoryClientCacheUiState(cacheKey, {
					expandedItemIds: Array.from(next),
				});
			}
		},
		[cacheKey],
	);

	// 同一任务切回终端后再次打开文档阅读器时，触发静默后台增量同步（保留当前滚动位置、筛选与展开态）。
	const previousIsVisibleRef = useRef(isVisible);
	const historyRefreshMetaRef = useRef({
		isLoading: history.isLoading,
		isRefreshing: history.isRefreshing,
		refresh: history.refresh,
	});
	historyRefreshMetaRef.current = {
		isLoading: history.isLoading,
		isRefreshing: history.isRefreshing,
		refresh: history.refresh,
	};
	const isUsingExternalHistory = Boolean(externalHistory);
	useEffect(() => {
		const wasVisible = previousIsVisibleRef.current;
		previousIsVisibleRef.current = isVisible;
		if (!wasVisible && isVisible && !offlineOnly && !isUsingExternalHistory) {
			const { isLoading, isRefreshing, refresh } = historyRefreshMetaRef.current;
			if (!isLoading && !isRefreshing) {
				void refresh({ backgroundRefresh: true });
			}
		}
	}, [isUsingExternalHistory, isVisible, offlineOnly]);

	const handleLoadDeferredBodies = useCallback(
		(locators: readonly RuntimeTaskConversationHistoryBodyLocator[]) => {
			void history.loadMessageBodies(locators);
		},
		[history.loadMessageBodies],
	);

	const messages = history.page?.messages ?? [];
	const timelineSummary = useMemo(
		() =>
			buildAgentConversationTimelineNodes({
				messages,
				visibility,
				searchQuery,
				keepSubstantiveMidTurnInLevel0,
			}),
		[keepSubstantiveMidTurnInLevel0, messages, searchQuery, visibility],
	);

	const lastHandledScrollToLatestNonceRef = useRef(scrollToLatestRequestNonce);
	useEffect(() => {
		if (scrollToLatestRequestNonce !== lastHandledScrollToLatestNonceRef.current) {
			lastHandledScrollToLatestNonceRef.current = scrollToLatestRequestNonce;
			scrollToLatestAfterReadRef.current = true;
			const container = documentScrollContainerRef.current;
			if (container && isVisible && !history.isLoading && !history.isRefreshing) {
				container.scrollTop = container.scrollHeight;
				savedScrollTopRef.current = container.scrollTop;
			}
		}
	}, [history.isLoading, history.isRefreshing, isVisible, scrollToLatestRequestNonce]);

	useLayoutEffect(() => {
		const container = documentScrollContainerRef.current;
		if (!container || !isVisible || !history.page) return;
		if (olderPageAnchorRef.current && !history.isLoading && !history.isRefreshing) {
			const anchor = olderPageAnchorRef.current;
			container.scrollTop = anchor.scrollTop + container.scrollHeight - anchor.scrollHeight;
			olderPageAnchorRef.current = null;
		} else if (
			scrollToLatestAfterReadRef.current &&
			history.page.availability !== "unavailable" &&
			!history.isLoading &&
			!history.isRefreshing &&
			!history.error
		) {
			container.scrollTop = container.scrollHeight;
			scrollToLatestAfterReadRef.current = false;
		} else {
			container.scrollTop = savedScrollTopRef.current;
		}
		savedScrollTopRef.current = container.scrollTop;
		const away = container.scrollHeight - container.scrollTop - container.clientHeight > 40;
		if (away !== isScrolledAwayFromLatest) setIsScrolledAwayFromLatest(away);
	}, [history.page, history.isLoading, history.isRefreshing, history.error, isVisible, isScrolledAwayFromLatest]);

	const isOfflineCacheMode = offlineOnly || history.cacheFallbackMode === "offline_cache";
	const isDownloadingOfflineCache =
		history.offlineDownloadState.status === "fetching_skeleton" ||
		history.offlineDownloadState.status === "fetching_bodies";
	const canTriggerOfflineDownload =
		!isOfflineCacheMode &&
		!isDownloadingOfflineCache &&
		Boolean(history.page && history.page.availability !== "unavailable") &&
		!history.deferredSummary.isFullyCached;

	const downloadButtonLabel = useMemo(() => {
		const { remainingCount, estimatedRemainingBytes, hasOlderPages } = history.deferredSummary;
		const verb = history.cachedDeferredBodyCount > 0 ? "补齐离线缓存" : "下载完整离线缓存";
		if (remainingCount > 0 && estimatedRemainingBytes > 0) {
			return `${verb}（约 ${formatCompactByteLength(estimatedRemainingBytes)}${hasOlderPages ? "+" : ""}）`;
		}
		return hasOlderPages ? `${verb}（含更早页）` : verb;
	}, [history.cachedDeferredBodyCount, history.deferredSummary]);

	const syncStatusText = useMemo(() => {
		if (isOfflineCacheMode) {
			const captured = formatShortTimestamp(history.capturedAtEpochMs);
			return captured ? `离线缓存（读取于 ${captured}）` : "离线缓存模式";
		}
		if (history.isRefreshing && !history.isLoading) {
			return "已展示本地缓存 · 正在后台增量同步…";
		}
		if (history.deferredSummary.isFullyCached) {
			return "已完整离线缓存";
		}
		if (history.deferredSummary.remainingCount > 0) {
			return `骨架模式 · ${history.deferredSummary.remainingCount} 项折叠正文按需加载（约 ${formatCompactByteLength(history.deferredSummary.estimatedRemainingBytes)}）`;
		}
		return "稳定快照";
	}, [
		history.capturedAtEpochMs,
		history.deferredSummary.estimatedRemainingBytes,
		history.deferredSummary.isFullyCached,
		history.deferredSummary.remainingCount,
		history.isLoading,
		history.isRefreshing,
		isOfflineCacheMode,
	]);

	return (
		<section
			aria-label="会话转录文档"
			data-task-conversation-transcript-document-reader=""
			data-embedded-mode={embeddedMode ? "true" : undefined}
			data-cache-mode={isOfflineCacheMode ? "offline_cache" : "live"}
			className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0 text-text-primary"
		>
			{!embeddedMode &&
			isOfflineCacheMode &&
			(offlineBannerTitle || onBackToOfflineBoard || onRetryOnlineConnection) ? (
				<div
					role="status"
					data-offline-cache-banner=""
					className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-surface-2 px-3 py-2 text-xs text-text-secondary"
				>
					<CloudOff size={14} className="shrink-0 text-text-secondary" />
					<span className="font-medium text-text-primary">
						{offlineBannerTitle ?? "所属实例当前离线 · 展示本机离线缓存"}
					</span>
					{history.capturedAtEpochMs ? (
						<span>（读取于 {formatShortTimestamp(history.capturedAtEpochMs)}）</span>
					) : null}
					<div className="ml-auto flex items-center gap-1.5">
						{onRetryOnlineConnection ? (
							<Button size="sm" variant="ghost" onClick={onRetryOnlineConnection}>
								重新检查连接
							</Button>
						) : null}
						{onBackToOfflineBoard ? (
							<Button size="sm" variant="ghost" onClick={onBackToOfflineBoard}>
								返回离线看板
							</Button>
						) : null}
					</div>
				</div>
			) : null}

			<div
				className={cn(
					"shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2",
					upperToolsExpanded ? "flex" : "hidden",
				)}
			>
				<NativeSelect
					aria-label="阅读内容可见度"
					size="sm"
					value={visibility}
					className={cn(isMobile && "min-h-11")}
					onChange={(event) => {
						const value = event.target.value;
						if (value === "conversation_only" || value === "conversation_and_tools" || value === "all_records")
							setVisibility(value);
					}}
				>
					<option value="conversation_only">仅对话</option>
					<option value="conversation_and_tools">对话与工具</option>
					<option value="all_records">全部记录</option>
				</NativeSelect>
				<Button
					size={isMobile ? "md" : "sm"}
					variant="ghost"
					aria-pressed={!keepSubstantiveMidTurnInLevel0}
					title={
						keepSubstantiveMidTurnInLevel0
							? "当前：实质性分析段落在顶层展示；点击可收进过程组 Level 1"
							: "当前：实质性分析段落收进过程组 Level 1；点击恢复顶层展示"
					}
					onClick={() => setKeepSubstantiveMidTurnInLevel0((current) => !current)}
					className={cn("shrink-0 text-xs", isMobile && "min-h-11")}
				>
					{keepSubstantiveMidTurnInLevel0 ? "实质性分析：顶层" : "实质性分析：过程组"}
				</Button>
				<div className="relative flex min-w-32 flex-1 items-center">
					<Search size={14} aria-hidden className="pointer-events-none absolute left-2 text-text-secondary" />
					<input
						type="search"
						aria-label="搜索已加载记录"
						placeholder="搜索已加载记录"
						value={searchQuery}
						onChange={(event) => setSearchQuery(event.target.value)}
						data-mobile-focus-view-idle-collapse-suspension=""
						className={cn(
							"w-full rounded-md border border-border bg-surface-2 py-1 pl-7 pr-2 text-xs text-text-primary placeholder:text-text-primary focus-visible:outline-2 focus-visible:outline-accent",
							isMobile && "min-h-11",
						)}
					/>
				</div>
				{!offlineOnly ? (
					<Button
						size={isMobile ? "md" : "sm"}
						variant="ghost"
						icon={history.isRefreshing ? <Spinner size={13} /> : <RotateCcw size={14} />}
						disabled={history.isLoading || history.isRefreshing}
						onClick={() => {
							scrollToLatestAfterReadRef.current = true;
							void history.refresh().then((success) => {
								if (!success) scrollToLatestAfterReadRef.current = false;
							});
						}}
						className={cn(isMobile && "min-h-11")}
					>
						刷新到最新
					</Button>
				) : null}
				{canTriggerOfflineDownload ? (
					<Button
						size={isMobile ? "md" : "sm"}
						variant="ghost"
						icon={<Download size={14} />}
						onClick={() => {
							void history.downloadFullOfflineCache();
						}}
						className={cn(isMobile && "min-h-11")}
					>
						{downloadButtonLabel}
					</Button>
				) : null}
				{isDownloadingOfflineCache ? (
					<div className="flex items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2 py-1 text-xs text-text-secondary">
						<Spinner size={12} />
						<span>
							{history.offlineDownloadState.status === "fetching_skeleton"
								? "正在补齐历史骨架页…"
								: `正在下载正文 ${history.offlineDownloadState.completedBodies}/${history.offlineDownloadState.totalBodies}`}
						</span>
						<button
							type="button"
							aria-label="取消离线下载"
							onClick={history.cancelOfflineDownload}
							className="rounded p-0.5 text-text-tertiary hover:bg-surface-2 hover:text-text-primary"
						>
							<X size={13} />
						</button>
					</div>
				) : null}
				<p className="w-full text-xs text-text-secondary">
					{syncStatusText} · 已加载 {messages.length} 条，当前可见 {timelineSummary.visibleMessageCount} 条
					{searchQuery.trim() ? `（匹配 ${timelineSummary.matchingItemCount} 处）` : ""}。仅搜索已加载记录。
				</p>
				{history.offlineDownloadState.status === "error" && history.offlineDownloadState.error ? (
					<p role="status" className="w-full text-xs text-status-red">
						离线下载中断：{history.offlineDownloadState.error}
					</p>
				) : null}
			</div>

			<div
				ref={(element) => {
					documentScrollContainerRef.current = element;
					if (scrollContainerRef) scrollContainerRef.current = element;
				}}
				data-transcript-document-scroll-container=""
				className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
				style={reserveCorner ? { paddingBottom: reserveCorner, scrollPaddingBottom: reserveCorner } : undefined}
				onScroll={(event) => {
					if (!isVisible) return;
					const container = event.currentTarget;
					savedScrollTopRef.current = container.scrollTop;
					if (cacheKey) {
						updateTaskConversationHistoryClientCacheUiState(cacheKey, {
							scrollTop: container.scrollTop,
						});
					}
					if (olderPageAnchorRef.current) olderPageAnchorRef.current.scrollTop = container.scrollTop;
					const scrolledAway = container.scrollHeight - container.scrollTop - container.clientHeight > 40;
					if (scrolledAway) {
						// 用户在自动刷新在途期间主动上翻阅读时，立即撤销待执行的滚底标记，不把视口强拉回底部。
						scrollToLatestAfterReadRef.current = false;
					}
					setIsScrolledAwayFromLatest(scrolledAway);
				}}
			>
				<div className="mx-auto max-w-[75ch] space-y-4 px-3 py-4 sm:px-5">
					{history.page?.nextCursor && !isOfflineCacheMode ? (
						<Button
							size={isMobile ? "md" : "sm"}
							variant="ghost"
							disabled={history.isLoading || history.isRefreshing}
							onClick={() => {
								const container = documentScrollContainerRef.current;
								if (container)
									olderPageAnchorRef.current = {
										scrollHeight: container.scrollHeight,
										scrollTop: container.scrollTop,
									};
								void history.loadOlder();
							}}
						>
							加载更早记录
						</Button>
					) : null}
					{history.isLoading ? (
						<p role="status" className="text-sm text-text-secondary">
							正在读取持久会话记录…
						</p>
					) : null}
					{history.error || history.page?.notice ? (
						<p role="status" className="whitespace-pre-wrap text-sm text-text-secondary">
							{history.error
								? isOfflineCacheMode && messages.length > 0
									? `同步失败（${history.error}），当前展示本机离线缓存。`
									: history.error
								: history.page?.notice}
						</p>
					) : null}
					{history.page &&
					history.page.availability !== "unavailable" &&
					!history.isLoading &&
					timelineSummary.nodes.length === 0 ? (
						<p className="text-sm text-text-secondary">
							{messages.length > 0
								? "当前可见度与搜索条件下没有记录。"
								: "这条会话尚无已持久化的可读记录。落盘后可刷新到最新。"}
						</p>
					) : null}
					{timelineSummary.nodes.length > 0 ? (
						<AgentConversationTimeline
							voiceSession={taskConversationSessionId}
							autoReadBlocked={!isVisible}
							answerStreaming={answerStreaming}
							manualSpeechOnly={manualSpeechOnly || offlineOnly}
							messages={messages}
							visibility={visibility}
							searchQuery={searchQuery}
							keepSubstantiveMidTurnInLevel0={keepSubstantiveMidTurnInLevel0}
							precomputedTimeline={timelineSummary}
							expandedGroupKeys={expandedGroupKeys}
							onExpandedGroupKeysChange={handleExpandedGroupKeysChange}
							expandedItemIds={expandedItemIds}
							onExpandedItemIdsChange={handleExpandedItemIdsChange}
							reasoningLabel="可读推理"
							onLoadDeferredBodies={handleLoadDeferredBodies}
							loadingBodyMessageIds={history.loadingBodyMessageIds}
							bodyErrorByMessageId={history.bodyErrorByMessageId}
							isOfflineCacheMode={isOfflineCacheMode}
							spotlightMessageId={spotlightMessageId}
						/>
					) : null}
				</div>
			</div>
			{isScrolledAwayFromLatest ? (
				<Button
					size="sm"
					variant="default"
					icon={<ArrowDownToLine size={14} />}
					aria-label="返回最新"
					onClick={() => {
						const container = documentScrollContainerRef.current;
						if (container) container.scrollTop = container.scrollHeight;
					}}
					className={cn(
						"absolute bottom-3 z-10 shadow-md",
						reserveCorner && !isMobile ? "right-20" : "right-3",
						isMobile && "min-h-11",
					)}
				>
					返回最新
				</Button>
			) : null}
		</section>
	);
}
