import {
	buildAgentConversationTimelineNodes,
	coalesceDecisionAndPlanMessages,
} from "@runtime-agent-conversation-timeline-grouping";
import { resolveSessionFacets } from "@runtime-session-activity";
import {
	ArrowDownToLine,
	ChevronsDownUp,
	ChevronsUpDown,
	CloudOff,
	Columns2,
	Layers,
	Maximize2,
	MessageSquareOff,
	PanelLeft,
	PanelTop,
	RefreshCw,
	RotateCcw,
	Search,
	ShieldAlert,
	Sparkles,
	Terminal,
	X,
} from "lucide-react";
import {
	type MutableRefObject,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import { AgentConversationTimeline } from "@/components/detail-panels/agent-conversation-timeline";
import {
	extractIntentEvidenceEntries,
	TaskConversationIntentEvidenceView,
} from "@/components/detail-panels/task-conversation-intent-evidence-view";
import { TaskConversationTranscriptDocumentReaderPanel } from "@/components/detail-panels/task-conversation-transcript-document-reader-panel";
import {
	TaskSessionContextAnchorHeader,
	type TaskSessionContextOverviewMetadata,
} from "@/components/detail-panels/task-session-context-anchor-header";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { useIsMobile } from "@/hooks/use-is-mobile";
import {
	type TaskConversationHistoryController,
	useTaskConversationHistory,
} from "@/hooks/use-task-conversation-history";
import {
	DEFAULT_TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED,
	DEFAULT_TERMINAL_CONTEXT_OVERVIEW_LENS,
	type ResolvedTerminalContextSplitOrientation,
	type TerminalContextOverviewLens,
	type TerminalContextSplitViewMode,
} from "@/resize/terminal-context-split-layout";
import {
	buildTaskConversationHistoryClientCacheKey,
	getTaskConversationHistoryClientCacheEntry,
	updateTaskConversationHistoryClientCacheUiState,
} from "@/runtime/task-conversation-history-client-cache";
import type {
	RuntimeTaskChatMessage,
	RuntimeTaskConversationHistoryBodyLocator,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import { useTaskConversationTranscriptKeepSubstantiveAnalysisInLevel0Preference } from "@/runtime/use-user-interface-preferences-shared-across-browser-origins";

const LIVE_FRESHNESS_DEBOUNCE_MS = 2000;
const NEAR_BOTTOM_THRESHOLD_PX = 48;
const SPOTLIGHT_CLEAR_DELAY_MS = 3600;

const PURE_ACK_FALLBACK_PATTERN =
	/^(?:ok|okay|sure|yes|yep|yeah|yup|go|go ahead|lgtm|proceed|continue|sounds good|good|great|thanks|thank you|thx|好的?|行|可以|可|确认|同意|继续|开始|没问题|就这样|收到|嗯|哦)[!！。.,，\s]*$/i;

function formatShortTimestamp(epochMs: number | null): string {
	if (!epochMs) return "";
	const date = new Date(epochMs);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function escapeAttributeSelectorValue(value: string): string {
	if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
		return CSS.escape(value);
	}
	return value.replace(/["\\]/g, "\\$&");
}

function hasFirstClassUserInteractionMeta(message: RuntimeTaskChatMessage): boolean {
	return Boolean(
		message.meta?.structuredDecisionDisplay ||
			message.meta?.planLifecycle ||
			message.meta?.toolRejection ||
			message.meta?.userDecision,
	);
}

function isProgrammaticNoiseMessage(message: RuntimeTaskChatMessage): boolean {
	if (hasFirstClassUserInteractionMeta(message)) {
		return false;
	}
	if (message.meta?.provenance?.author === "programmatic" && message.role === "user") return true;
	if (message.meta?.messageAuthorship === "programmatic_injection") {
		return true;
	}
	return Boolean(message.meta?.noiseFlags?.some((flag) => flag.recommendedForRemovalByDefault));
}

function isPureAcknowledgementUserMessage(message: RuntimeTaskChatMessage): boolean {
	if (message.role !== "user" || hasFirstClassUserInteractionMeta(message)) {
		return false;
	}
	const signals = message.meta?.intentEvidenceSignals;
	if (signals && signals.length > 0) {
		return signals.every((signal) => signal.isPureAcknowledgement);
	}
	const trimmed = message.content.trim();
	return trimmed.length > 0 && PURE_ACK_FALLBACK_PATTERN.test(trimmed);
}

export interface CondensedMessagesFilterResult {
	messages: RuntimeTaskChatMessage[];
	hiddenProgrammaticNoiseCount: number;
	hiddenPureAcknowledgementCount: number;
}

export function filterMessagesForCondensedLens(
	messages: readonly RuntimeTaskChatMessage[],
	options: {
		hideProgrammaticNoise: boolean;
		hidePureAcknowledgements: boolean;
	},
): CondensedMessagesFilterResult {
	const kept: RuntimeTaskChatMessage[] = [];
	let hiddenProgrammaticNoiseCount = 0;
	let hiddenPureAcknowledgementCount = 0;

	for (const message of messages) {
		if (options.hideProgrammaticNoise && isProgrammaticNoiseMessage(message)) {
			hiddenProgrammaticNoiseCount += 1;
			continue;
		}
		if (options.hidePureAcknowledgements && isPureAcknowledgementUserMessage(message)) {
			hiddenPureAcknowledgementCount += 1;
			continue;
		}
		kept.push(message);
	}

	return {
		messages: kept,
		hiddenProgrammaticNoiseCount,
		hiddenPureAcknowledgementCount,
	};
}

export interface TaskSessionContextOverviewPanelProps {
	taskActions?: ReactNode;
	workspaceId: string | null;
	workspaceTaskId: string;
	taskConversationSessionId: string;
	taskIncarnationCreatedAtEpochMs?: number | null;
	nativeTranscriptBindingKey?: string;
	taskOverview?: TaskSessionContextOverviewMetadata | null;
	summary?: RuntimeTaskSessionSummary | null;
	isVisible?: boolean;
	enabled?: boolean;
	offlineOnly?: boolean;
	offlineBannerTitle?: string;
	onBackToOfflineBoard?: () => void;
	onRetryOnlineConnection?: () => void;
	scrollContainerRef?: MutableRefObject<HTMLElement | null>;
	externalHistory?: TaskConversationHistoryController;
	// 面板内三态对开控制（可选：在独立只读上下文下省略时不渲染对开按钮）
	viewMode?: TerminalContextSplitViewMode;
	onViewModeChange?: (mode: TerminalContextSplitViewMode) => void;
	resolvedSplitOrientation?: ResolvedTerminalContextSplitOrientation;
	canUseHorizontalSplit?: boolean;
	didAutoFallbackToVertical?: boolean;
	onToggleSplitOrientation?: () => void;
	mobileDrawerHeightPreset?: "compact" | "expanded";
	onToggleMobileDrawerHeightPreset?: () => void;
	activeLens?: TerminalContextOverviewLens;
	onActiveLensChange?: (lens: TerminalContextOverviewLens) => void;
	anchorCardCollapsed?: boolean;
	onToggleAnchorCardCollapsed?: () => void;
	isCompact?: boolean;
}

export function TaskSessionContextOverviewPanel({
	taskActions,
	workspaceId,
	workspaceTaskId,
	taskConversationSessionId,
	taskIncarnationCreatedAtEpochMs,
	nativeTranscriptBindingKey,
	taskOverview,
	summary,
	isVisible = true,
	enabled = true,
	offlineOnly = false,
	offlineBannerTitle,
	onBackToOfflineBoard,
	onRetryOnlineConnection,
	scrollContainerRef,
	externalHistory,
	viewMode,
	onViewModeChange,
	resolvedSplitOrientation,
	canUseHorizontalSplit = false,
	didAutoFallbackToVertical = false,
	onToggleSplitOrientation,
	mobileDrawerHeightPreset,
	onToggleMobileDrawerHeightPreset,
	activeLens: controlledActiveLens,
	onActiveLensChange,
	anchorCardCollapsed: controlledAnchorCardCollapsed,
	onToggleAnchorCardCollapsed,
	isCompact = false,
}: TaskSessionContextOverviewPanelProps) {
	const isMobile = useIsMobile();
	const [uncontrolledActiveLens, setUncontrolledActiveLens] = useState<TerminalContextOverviewLens>(
		DEFAULT_TERMINAL_CONTEXT_OVERVIEW_LENS,
	);
	const [uncontrolledAnchorCollapsed, setUncontrolledAnchorCollapsed] = useState<boolean>(
		DEFAULT_TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED,
	);

	const activeLens = controlledActiveLens ?? uncontrolledActiveLens;
	const setActiveLens = useCallback(
		(nextLens: TerminalContextOverviewLens) => {
			if (onActiveLensChange) {
				onActiveLensChange(nextLens);
			} else {
				setUncontrolledActiveLens(nextLens);
			}
		},
		[onActiveLensChange],
	);

	const anchorCardCollapsed = controlledAnchorCardCollapsed ?? uncontrolledAnchorCollapsed;
	const toggleAnchorCardCollapsed = useCallback(() => {
		if (onToggleAnchorCardCollapsed) {
			onToggleAnchorCardCollapsed();
		} else {
			setUncontrolledAnchorCollapsed((current) => !current);
		}
	}, [onToggleAnchorCardCollapsed]);

	const cacheKey = workspaceId
		? buildTaskConversationHistoryClientCacheKey(
				workspaceId,
				workspaceTaskId,
				taskConversationSessionId,
				taskIncarnationCreatedAtEpochMs ?? null,
			)
		: null;
	const initialCacheEntry = cacheKey ? getTaskConversationHistoryClientCacheEntry(cacheKey) : null;

	// 面板级单一历史状态控制器：三视角共享同一份分页与 L1/L2 缓存，零重复拉取。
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
		enabled: enabled && !externalHistory,
	});
	const history = externalHistory ?? internalHistory;

	const [hasVisitedFullDocumentLens, setHasVisitedFullDocumentLens] = useState(
		() => (controlledActiveLens ?? DEFAULT_TERMINAL_CONTEXT_OVERVIEW_LENS) === "full_document",
	);
	useEffect(() => {
		if (activeLens === "full_document") {
			setHasVisitedFullDocumentLens(true);
		}
	}, [activeLens]);

	const [keepSubstantiveMidTurnInLevel0, setKeepSubstantiveMidTurnInLevel0] =
		useTaskConversationTranscriptKeepSubstantiveAnalysisInLevel0Preference();
	const [hideProgrammaticNoise, setHideProgrammaticNoise] = useState(true);
	const [hidePureAcknowledgements, setHidePureAcknowledgements] = useState(true);
	const [condensedSearchQuery, setCondensedSearchQuery] = useState("");
	const [expandedGroupKeys, setExpandedGroupKeys] = useState<ReadonlySet<string>>(
		() => new Set(initialCacheEntry?.expandedGroupKeys ?? []),
	);
	const [expandedItemIds, setExpandedItemIds] = useState<ReadonlySet<string>>(
		() => new Set(initialCacheEntry?.expandedItemIds ?? []),
	);
	const [isCondensedScrolledAwayFromLatest, setIsCondensedScrolledAwayFromLatest] = useState(false);
	const [hasPendingFreshOutput, setHasPendingFreshOutput] = useState(false);
	const [spotlightMessageId, setSpotlightMessageId] = useState<string | null>(null);
	const [fullDocumentScrollToLatestNonce, setFullDocumentScrollToLatestNonce] = useState(0);

	const condensedScrollContainerRef = useRef<HTMLDivElement | null>(null);
	const intentScrollContainerRef = useRef<HTMLDivElement | null>(null);
	const documentReaderScrollContainerRef = useRef<HTMLElement | null>(null);
	const condensedSavedScrollTopRef = useRef<number>(initialCacheEntry?.scrollTop ?? 0);
	const condensedOlderPageAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
	const condensedScrollToLatestAfterReadRef = useRef(
		initialCacheEntry === null || initialCacheEntry.scrollTop === null,
	);
	const intentScrollToLatestAfterReadRef = useRef(false);
	const activeLensRef = useRef<TerminalContextOverviewLens>(activeLens);
	activeLensRef.current = activeLens;

	// 同步当前激活视角的滚动容器引用（供移动端悬浮滚轮按钮按活跃窗格路由）。
	const getActiveScrollContainer = useCallback((): HTMLElement | null => {
		const lens = activeLensRef.current;
		if (lens === "condensed") {
			return condensedScrollContainerRef.current;
		}
		if (lens === "intent_evidence") {
			return intentScrollContainerRef.current;
		}
		return documentReaderScrollContainerRef.current;
	}, []);

	useLayoutEffect(() => {
		if (!scrollContainerRef) {
			return;
		}
		scrollContainerRef.current = getActiveScrollContainer();
	}, [activeLens, getActiveScrollContainer, scrollContainerRef]);

	// 切换会话时重置本地瞬时状态并从 L1 恢复展开态。
	const previousCacheKeyRef = useRef<string | null>(cacheKey);
	useEffect(() => {
		if (previousCacheKeyRef.current === cacheKey) return;
		previousCacheKeyRef.current = cacheKey;
		const cached = cacheKey ? getTaskConversationHistoryClientCacheEntry(cacheKey) : null;
		setExpandedGroupKeys(new Set(cached?.expandedGroupKeys ?? []));
		setExpandedItemIds(new Set(cached?.expandedItemIds ?? []));
		condensedSavedScrollTopRef.current = cached?.scrollTop ?? 0;
		condensedScrollToLatestAfterReadRef.current = !cached || cached.scrollTop === null;
		setHasPendingFreshOutput(false);
		setSpotlightMessageId(null);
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

	const handleLoadDeferredBodies = useCallback(
		(locators: readonly RuntimeTaskConversationHistoryBodyLocator[]) => {
			void history.loadMessageBodies(locators);
		},
		[history.loadMessageBodies],
	);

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

	// 从 terminal_only 重新切回可见时触发一次静默后台增量同步。
	const previousIsVisibleRef = useRef(isVisible);
	useEffect(() => {
		const wasVisible = previousIsVisibleRef.current;
		previousIsVisibleRef.current = isVisible;
		if (!wasVisible && isVisible && enabled && !offlineOnly) {
			const { isLoading, isRefreshing, refresh } = historyRefreshMetaRef.current;
			if (!isLoading && !isRefreshing) {
				void refresh({ backgroundRefresh: true }).then((ok) => {
					if (ok) setHasPendingFreshOutput(false);
				});
			}
		}
	}, [enabled, isVisible, offlineOnly]);

	// 对开态实时新鲜度（2s 防抖）：底部静默增量刷新，上方阅读时不抢滚动锚点仅显示同步胶囊。
	// 计时器独立于视角切换（getActiveScrollContainer 不随 activeLens 重建），且遇到在途请求时登记补跑，
	// 确保最后一段回复或交棒既不会因切视角/在途刷新丢失，也不会误动其它视角的滚动位置。
	const summaryTurnOwner = summary ? resolveSessionFacets(summary).turnOwner : null;
	const summaryLastOutputAt = summary?.lastOutputAt ?? null;
	const previousActivitySignalRef = useRef<{
		cacheKey: string | null;
		lastOutputAt: number | null;
		turnOwner: string | null;
	}>({
		cacheKey,
		lastOutputAt: summaryLastOutputAt,
		turnOwner: summaryTurnOwner,
	});
	const freshnessTimerRef = useRef<number | null>(null);
	const pendingCatchupSyncModeRef = useRef<"none" | "auto" | "explicit_user">("none");
	const freshActivityGenerationRef = useRef(0);

	const clearFreshnessTimer = useCallback(() => {
		if (freshnessTimerRef.current !== null) {
			window.clearTimeout(freshnessTimerRef.current);
			freshnessTimerRef.current = null;
		}
	}, []);

	const triggerBackgroundSyncForActiveLens = useCallback((source: "auto" | "explicit_user" = "auto") => {
		const lens = activeLensRef.current;
		const { isLoading, isRefreshing, refresh } = historyRefreshMetaRef.current;
		if (isLoading || isRefreshing) {
			pendingCatchupSyncModeRef.current =
				source === "explicit_user" || pendingCatchupSyncModeRef.current === "explicit_user"
					? "explicit_user"
					: "auto";
			return;
		}
		pendingCatchupSyncModeRef.current = "none";
		const startedActivityGeneration = freshActivityGenerationRef.current;
		if (lens === "condensed") {
			condensedScrollToLatestAfterReadRef.current = true;
		} else if (lens === "full_document") {
			setFullDocumentScrollToLatestNonce((current) => current + 1);
		} else {
			intentScrollToLatestAfterReadRef.current = true;
		}
		void refresh({ backgroundRefresh: true }).then((ok) => {
			if (ok) {
				// 只有本轮刷新发起后没有再出现更新的输出时，才清掉同步胶囊；否则保留提示避免吞掉更新输出。
				if (freshActivityGenerationRef.current === startedActivityGeneration) {
					setHasPendingFreshOutput(false);
				}
			} else {
				if (lens === "condensed") {
					condensedScrollToLatestAfterReadRef.current = false;
				}
				intentScrollToLatestAfterReadRef.current = false;
				setHasPendingFreshOutput(true);
			}
		});
	}, []);

	const evaluateAndRunFreshnessSync = useCallback(() => {
		const scrollElement = getActiveScrollContainer();
		const isNearBottom =
			!scrollElement ||
			scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight <= NEAR_BOTTOM_THRESHOLD_PX;
		if (isNearBottom) {
			triggerBackgroundSyncForActiveLens("auto");
		} else {
			if (pendingCatchupSyncModeRef.current !== "explicit_user") {
				pendingCatchupSyncModeRef.current = "none";
			}
			setHasPendingFreshOutput(true);
		}
	}, [getActiveScrollContainer, triggerBackgroundSyncForActiveLens]);

	useEffect(() => {
		if (!enabled || !isVisible || offlineOnly) {
			clearFreshnessTimer();
			pendingCatchupSyncModeRef.current = "none";
		}
	}, [clearFreshnessTimer, enabled, isVisible, offlineOnly]);

	useEffect(() => {
		const prev = previousActivitySignalRef.current;
		previousActivitySignalRef.current = {
			cacheKey,
			lastOutputAt: summaryLastOutputAt,
			turnOwner: summaryTurnOwner,
		};
		if (prev.cacheKey !== cacheKey) {
			clearFreshnessTimer();
			pendingCatchupSyncModeRef.current = "none";
			freshActivityGenerationRef.current += 1;
			return;
		}
		if (!enabled || !isVisible || offlineOnly) {
			return;
		}
		const outputAdvanced =
			summaryLastOutputAt !== null && (prev.lastOutputAt === null || summaryLastOutputAt > prev.lastOutputAt);
		const handedOffToUser = prev.turnOwner !== "user" && summaryTurnOwner === "user";
		if (!outputAdvanced && !handedOffToUser) {
			return;
		}

		freshActivityGenerationRef.current += 1;
		clearFreshnessTimer();
		freshnessTimerRef.current = window.setTimeout(() => {
			freshnessTimerRef.current = null;
			evaluateAndRunFreshnessSync();
		}, LIVE_FRESHNESS_DEBOUNCE_MS);
	}, [
		cacheKey,
		clearFreshnessTimer,
		enabled,
		evaluateAndRunFreshnessSync,
		isVisible,
		offlineOnly,
		summaryLastOutputAt,
		summaryTurnOwner,
	]);

	useEffect(() => () => clearFreshnessTimer(), [clearFreshnessTimer]);

	// 若防抖到期或用户点击同步时恰逢历史请求在途，等在途请求落定后立刻执行补偿同步：
	// 用户显式点击优先直发刷新，避免分页结束后还要再点一次。
	useEffect(() => {
		const pendingMode = pendingCatchupSyncModeRef.current;
		if (
			pendingMode === "none" ||
			!enabled ||
			!isVisible ||
			offlineOnly ||
			history.isLoading ||
			history.isRefreshing
		) {
			return;
		}
		if (pendingMode === "explicit_user") {
			triggerBackgroundSyncForActiveLens("explicit_user");
		} else {
			evaluateAndRunFreshnessSync();
		}
	}, [
		enabled,
		evaluateAndRunFreshnessSync,
		history.isLoading,
		history.isRefreshing,
		isVisible,
		offlineOnly,
		triggerBackgroundSyncForActiveLens,
	]);

	const messages = history.page?.messages ?? [];
	const coalescedMessages = useMemo(() => coalesceDecisionAndPlanMessages(messages), [messages]);
	// 意图提取传入原始 messages（内部先索引每条信号的原始发生时间/顺序，再执行同一套合并与纠错逻辑），
	// 既保持跨页问答/计划合并后的定位 ID，又保留较晚批准/答复的真实时间与时序位置。
	const intentEvidenceSummary = useMemo(() => extractIntentEvidenceEntries(messages), [messages]);
	const condensedFilterResult = useMemo(
		() =>
			filterMessagesForCondensedLens(coalescedMessages, {
				hideProgrammaticNoise,
				hidePureAcknowledgements,
			}),
		[coalescedMessages, hideProgrammaticNoise, hidePureAcknowledgements],
	);
	const condensedTimeline = useMemo(
		() =>
			buildAgentConversationTimelineNodes({
				messages: condensedFilterResult.messages,
				visibility: "conversation_and_tools",
				searchQuery: condensedSearchQuery,
				keepSubstantiveMidTurnInLevel0,
			}),
		[condensedFilterResult.messages, condensedSearchQuery, keepSubstantiveMidTurnInLevel0],
	);

	// 意图视角在底部自动同步或点击同步后滚至最新。
	useLayoutEffect(() => {
		if (
			!intentScrollToLatestAfterReadRef.current ||
			activeLens !== "intent_evidence" ||
			!isVisible ||
			history.isLoading ||
			history.isRefreshing
		) {
			return;
		}
		const container = intentScrollContainerRef.current;
		if (container) {
			container.scrollTop = container.scrollHeight;
		}
		intentScrollToLatestAfterReadRef.current = false;
	}, [activeLens, history.isLoading, history.isRefreshing, history.page, isVisible]);

	// 缩略视角滚动恢复与锚点保持。
	useLayoutEffect(() => {
		const container = condensedScrollContainerRef.current;
		if (!container || !isVisible || activeLens !== "condensed" || !history.page) {
			return;
		}
		if (spotlightMessageId) {
			return;
		}
		if (condensedOlderPageAnchorRef.current && !history.isLoading && !history.isRefreshing) {
			const anchor = condensedOlderPageAnchorRef.current;
			container.scrollTop = anchor.scrollTop + container.scrollHeight - anchor.scrollHeight;
			condensedOlderPageAnchorRef.current = null;
		} else if (
			condensedScrollToLatestAfterReadRef.current &&
			history.page.availability !== "unavailable" &&
			!history.isLoading &&
			!history.isRefreshing &&
			!history.error
		) {
			container.scrollTop = container.scrollHeight;
			condensedScrollToLatestAfterReadRef.current = false;
		} else {
			container.scrollTop = condensedSavedScrollTopRef.current;
		}
		condensedSavedScrollTopRef.current = container.scrollTop;
		setIsCondensedScrolledAwayFromLatest(
			container.scrollHeight - container.scrollTop - container.clientHeight > NEAR_BOTTOM_THRESHOLD_PX,
		);
	}, [
		activeLens,
		history.error,
		history.isLoading,
		history.isRefreshing,
		history.page,
		isVisible,
		spotlightMessageId,
	]);

	// 证据跳转定位：切至对应视角后滚入目标节点并短暂高亮。
	const handleLocateMessageFromIntent = useCallback(
		(messageId: string) => {
			const presentInCondensed = condensedFilterResult.messages.some((msg) => msg.id === messageId);
			if (presentInCondensed) {
				if (condensedSearchQuery.trim()) {
					setCondensedSearchQuery("");
				}
				setActiveLens("condensed");
			} else {
				setActiveLens("full_document");
			}
			setSpotlightMessageId(messageId);
		},
		[condensedFilterResult.messages, condensedSearchQuery, setActiveLens],
	);

	useEffect(() => {
		if (!spotlightMessageId || !isVisible) {
			return;
		}
		if (activeLens === "intent_evidence") {
			return;
		}
		let cancelled = false;
		const frameId = window.requestAnimationFrame(() => {
			if (cancelled) return;
			const container = getActiveScrollContainer();
			if (!container) return;
			const target = container.querySelector(
				`[data-history-message-id="${escapeAttributeSelectorValue(spotlightMessageId)}"]`,
			);
			if (target && typeof target.scrollIntoView === "function") {
				target.scrollIntoView({ block: "center", behavior: "smooth" });
			}
		});
		const clearTimer = window.setTimeout(() => {
			setSpotlightMessageId((current) => (current === spotlightMessageId ? null : current));
		}, SPOTLIGHT_CLEAR_DELAY_MS);
		return () => {
			cancelled = true;
			window.cancelAnimationFrame(frameId);
			window.clearTimeout(clearTimer);
		};
	}, [activeLens, getActiveScrollContainer, isVisible, spotlightMessageId]);

	const handleSyncFreshOutput = useCallback(() => {
		setHasPendingFreshOutput(false);
		triggerBackgroundSyncForActiveLens("explicit_user");
	}, [triggerBackgroundSyncForActiveLens]);

	const isOfflineCacheMode = offlineOnly || history.cacheFallbackMode === "offline_cache";
	const showSplitViewModeControls = Boolean(viewMode && onViewModeChange);

	return (
		<section
			aria-label="任务意图与会话缩略对照面板"
			data-task-session-context-overview-panel=""
			data-active-context-lens={activeLens}
			data-cache-mode={isOfflineCacheMode ? "offline_cache" : "live"}
			className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0 text-text-primary"
		>
			{isOfflineCacheMode && (offlineBannerTitle || onBackToOfflineBoard || onRetryOnlineConnection) ? (
				<div
					role="status"
					data-offline-cache-banner=""
					className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-surface-2 px-3 py-1.5 text-xs text-text-secondary"
				>
					<CloudOff size={13} className="shrink-0 text-text-secondary" />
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

			{/* 顶部三视角切换 + 实时同步胶囊 + 面板内独显/恢复对开控制（与宿主全屏正交） */}
			<div
				data-context-overview-header=""
				className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-surface-1 px-2.5 py-1.5"
			>
				<div
					role="tablist"
					aria-label="上下文对照视角"
					className="inline-flex items-center rounded-md border border-border bg-surface-0 p-0.5"
				>
					{(
						[
							{ id: "condensed", label: "会话缩略" },
							{ id: "intent_evidence", label: "用户意图" },
							{ id: "full_document", label: "全量文档" },
						] as const
					).map((tab) => {
						const isSelected = activeLens === tab.id;
						return (
							<button
								key={tab.id}
								type="button"
								role="tab"
								aria-selected={isSelected}
								data-context-lens-tab={tab.id}
								onClick={() => setActiveLens(tab.id)}
								className={cn(
									"inline-flex cursor-pointer items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
									isSelected
										? "bg-surface-3 text-text-primary shadow-xs"
										: "text-text-secondary hover:bg-surface-2 hover:text-text-primary",
								)}
							>
								<span>{tab.label}</span>
								{tab.id === "intent_evidence" && intentEvidenceSummary.entries.length > 0 ? (
									<span className="rounded bg-surface-2 px-1 font-mono text-[10px] text-text-tertiary">
										{intentEvidenceSummary.entries.length}
									</span>
								) : null}
							</button>
						);
					})}
				</div>

				{hasPendingFreshOutput && !offlineOnly ? (
					<button
						type="button"
						data-context-fresh-output-pill=""
						onClick={handleSyncFreshOutput}
						className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-accent/50 bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent/25"
					>
						<RefreshCw size={11} aria-hidden />
						<span>有新对话 · 同步</span>
					</button>
				) : null}

				{didAutoFallbackToVertical && viewMode === "split" && !isMobile ? (
					<span
						data-context-auto-vertical-hint=""
						className="rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[10px] text-text-tertiary"
						title="当前面板较窄，为保证终端最小列宽已自动切换为上下对照"
					>
						窄屏自动上下对照
					</span>
				) : null}

				<div className="ml-auto flex flex-wrap items-center gap-1">
					{taskActions}
					{viewMode === "split" && isMobile && onToggleMobileDrawerHeightPreset ? (
						<button
							type="button"
							data-mobile-drawer-height-toggle=""
							onClick={onToggleMobileDrawerHeightPreset}
							aria-label={mobileDrawerHeightPreset === "expanded" ? "切换为紧凑摘要抽屉" : "展开更高摘要抽屉"}
							title={mobileDrawerHeightPreset === "expanded" ? "切换为紧凑高度" : "切换为展开高度"}
							className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface-2/80 px-1.5 py-0.5 text-[11px] text-text-secondary hover:bg-surface-2 hover:text-text-primary"
						>
							{mobileDrawerHeightPreset === "expanded" ? (
								<ChevronsDownUp size={11} aria-hidden />
							) : (
								<ChevronsUpDown size={11} aria-hidden />
							)}
							<span>{mobileDrawerHeightPreset === "expanded" ? "紧凑" : "加高"}</span>
						</button>
					) : null}

					{viewMode === "split" && onToggleSplitOrientation && canUseHorizontalSplit && !isMobile ? (
						<button
							type="button"
							data-context-toggle-orientation=""
							onClick={onToggleSplitOrientation}
							aria-label={resolvedSplitOrientation === "top_bottom" ? "切换为左右对照" : "切换为上下对照"}
							title={resolvedSplitOrientation === "top_bottom" ? "切换为左右对照" : "切换为上下对照"}
							className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded text-text-secondary hover:bg-surface-2 hover:text-text-primary"
						>
							{resolvedSplitOrientation === "top_bottom" ? <PanelLeft size={13} /> : <PanelTop size={13} />}
						</button>
					) : null}

					{showSplitViewModeControls && viewMode === "split" ? (
						<>
							<button
								type="button"
								data-context-pane-solo-button=""
								onClick={() => onViewModeChange?.("context_only")}
								aria-label="在面板内只显示摘要对照"
								title="在当前面板内只显示摘要/文档（保留 Focus View 左右栏，非全屏）"
								className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface-2/80 px-1.5 py-0.5 text-[11px] text-text-secondary hover:bg-surface-2 hover:text-text-primary"
							>
								<Maximize2 size={11} aria-hidden />
								<span>只显示此面板</span>
							</button>
							<button
								type="button"
								data-context-pane-close-button=""
								onClick={() => onViewModeChange?.("terminal_only")}
								aria-label="收起摘要对照，回到仅终端"
								title="收起摘要对照，回到仅终端"
								className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded text-text-secondary hover:bg-surface-2 hover:text-text-primary"
							>
								<X size={13} />
							</button>
						</>
					) : null}

					{showSplitViewModeControls && viewMode === "context_only" ? (
						<>
							<button
								type="button"
								data-context-pane-restore-split-button=""
								onClick={() => onViewModeChange?.("split")}
								aria-label="恢复对开对照"
								title="恢复 GUI 摘要与 Terminal 对开对照"
								className="inline-flex cursor-pointer items-center gap-1 rounded border border-accent/50 bg-accent/10 px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent/20"
							>
								<Columns2 size={11} aria-hidden />
								<span>恢复对开</span>
							</button>
							<button
								type="button"
								data-context-pane-switch-terminal-button=""
								onClick={() => onViewModeChange?.("terminal_only")}
								aria-label="切回仅终端"
								title="切回仅显示终端"
								className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface-2/80 px-1.5 py-0.5 text-[11px] text-text-secondary hover:bg-surface-2 hover:text-text-primary"
							>
								<Terminal size={11} aria-hidden />
								<span>切回终端</span>
							</button>
						</>
					) : null}
				</div>
			</div>

			{/* 顶部可折叠任务锚点卡：标题 / 独立概况 / 阶段进展 / 折叠原始 Prompt */}
			<TaskSessionContextAnchorHeader
				taskOverview={taskOverview}
				summary={summary}
				collapsed={anchorCardCollapsed}
				onToggleCollapsed={toggleAnchorCardCollapsed}
				isCompact={isCompact || isMobile}
			/>

			{/* 视角 1：会话缩略（Condensed，保活不卸载以保留滚动位与搜索词） */}
			<div className={cn("relative min-h-0 flex-1 flex-col", activeLens === "condensed" ? "flex" : "hidden")}>
				<div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/80 bg-surface-0 px-2.5 py-1.5">
					<div className="relative flex min-w-28 flex-1 items-center">
						<Search size={13} aria-hidden className="pointer-events-none absolute left-2 text-text-tertiary" />
						<input
							type="search"
							aria-label="在缩略流中搜索"
							placeholder="搜索已加载缩略记录"
							value={condensedSearchQuery}
							onChange={(event) => setCondensedSearchQuery(event.target.value)}
							data-mobile-focus-view-idle-collapse-suspension=""
							className="w-full rounded border border-border bg-surface-2 py-1 pl-6 pr-2 text-xs text-text-primary placeholder:text-text-tertiary focus-visible:outline-2 focus-visible:outline-accent"
						/>
					</div>
					<button
						type="button"
						data-condensed-toggle-substantive=""
						aria-pressed={!keepSubstantiveMidTurnInLevel0}
						aria-label={keepSubstantiveMidTurnInLevel0 ? "分析：顶层" : "分析：过程组"}
						onClick={() => setKeepSubstantiveMidTurnInLevel0((current) => !current)}
						title={
							keepSubstantiveMidTurnInLevel0
								? "当前：实质性分析留在顶层；点击收进过程组 Level 1"
								: "当前：实质性分析收进过程组 Level 1；点击恢复顶层"
						}
						className={cn(
							"inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 text-[11px]",
							keepSubstantiveMidTurnInLevel0
								? "border-border bg-surface-1 text-text-secondary hover:bg-surface-2 hover:text-text-primary"
								: "border-accent/40 bg-accent/10 text-text-primary",
						)}
					>
						<Layers size={11} className="shrink-0" aria-hidden="true" />
						<span className="hidden sm:inline">{keepSubstantiveMidTurnInLevel0 ? "顶层" : "过程组"}</span>
					</button>
					<button
						type="button"
						data-condensed-toggle-pure-ack=""
						aria-pressed={hidePureAcknowledgements}
						aria-label={
							hidePureAcknowledgements
								? condensedFilterResult.hiddenPureAcknowledgementCount > 0
									? `隐藏 ${condensedFilterResult.hiddenPureAcknowledgementCount} 条纯确认`
									: "隐藏纯确认"
								: "含纯确认"
						}
						title={
							hidePureAcknowledgements
								? condensedFilterResult.hiddenPureAcknowledgementCount > 0
									? `已隐藏 ${condensedFilterResult.hiddenPureAcknowledgementCount} 条纯确认（点击显示）`
									: "隐藏纯确认（点击显示）"
								: "当前包含纯确认（点击隐藏）"
						}
						onClick={() => setHidePureAcknowledgements((current) => !current)}
						className={cn(
							"inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] tabular-nums",
							hidePureAcknowledgements
								? "border-border bg-surface-1 text-text-secondary hover:bg-surface-2 hover:text-text-primary"
								: "border-accent/40 bg-accent/10 text-text-primary",
						)}
					>
						<MessageSquareOff size={11} className="shrink-0" aria-hidden="true" />
						{hidePureAcknowledgements && condensedFilterResult.hiddenPureAcknowledgementCount > 0 ? (
							<span>{condensedFilterResult.hiddenPureAcknowledgementCount}</span>
						) : null}
					</button>
					{condensedFilterResult.hiddenProgrammaticNoiseCount > 0 || !hideProgrammaticNoise ? (
						<button
							type="button"
							data-condensed-toggle-noise=""
							aria-pressed={hideProgrammaticNoise}
							aria-label={
								hideProgrammaticNoise
									? `已过滤 ${condensedFilterResult.hiddenProgrammaticNoiseCount} 条注入噪声`
									: "含程序注入"
							}
							title={
								hideProgrammaticNoise
									? `已过滤 ${condensedFilterResult.hiddenProgrammaticNoiseCount} 条注入噪声（点击显示）`
									: "当前包含程序注入噪声（点击过滤）"
							}
							onClick={() => setHideProgrammaticNoise((current) => !current)}
							className={cn(
								"inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] tabular-nums",
								hideProgrammaticNoise
									? "border-border bg-surface-1 text-text-tertiary hover:text-text-primary"
									: "border-accent/40 bg-accent/10 text-text-primary",
							)}
						>
							<ShieldAlert size={11} className="shrink-0" aria-hidden="true" />
							{hideProgrammaticNoise ? <span>{condensedFilterResult.hiddenProgrammaticNoiseCount}</span> : null}
						</button>
					) : null}
					{!offlineOnly ? (
						<Button
							size="sm"
							variant="ghost"
							icon={history.isRefreshing ? <Spinner size={12} /> : <RotateCcw size={13} />}
							disabled={history.isLoading || history.isRefreshing}
							aria-label="刷新会话缩略"
							title="刷新到最新"
							onClick={() => {
								setHasPendingFreshOutput(false);
								condensedScrollToLatestAfterReadRef.current = true;
								void history.refresh().then((ok) => {
									if (!ok) condensedScrollToLatestAfterReadRef.current = false;
								});
							}}
						/>
					) : null}
				</div>

				<div
					ref={(element) => {
						condensedScrollContainerRef.current = element;
						if (scrollContainerRef && activeLens === "condensed") {
							scrollContainerRef.current = element;
						}
					}}
					data-context-condensed-scroll-container=""
					className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
					onScroll={(event) => {
						if (!isVisible) return;
						const container = event.currentTarget;
						condensedSavedScrollTopRef.current = container.scrollTop;
						if (cacheKey) {
							updateTaskConversationHistoryClientCacheUiState(cacheKey, {
								scrollTop: container.scrollTop,
							});
						}
						if (condensedOlderPageAnchorRef.current) {
							condensedOlderPageAnchorRef.current.scrollTop = container.scrollTop;
						}
						const scrolledAway =
							container.scrollHeight - container.scrollTop - container.clientHeight > NEAR_BOTTOM_THRESHOLD_PX;
						if (scrolledAway) {
							condensedScrollToLatestAfterReadRef.current = false;
						}
						setIsCondensedScrolledAwayFromLatest(scrolledAway);
					}}
				>
					<div className="mx-auto max-w-[75ch] space-y-3 px-3 py-3">
						{history.page?.nextCursor && !isOfflineCacheMode ? (
							<Button
								size="sm"
								variant="ghost"
								disabled={history.isLoading || history.isRefreshing}
								onClick={() => {
									const container = condensedScrollContainerRef.current;
									if (container) {
										condensedOlderPageAnchorRef.current = {
											scrollHeight: container.scrollHeight,
											scrollTop: container.scrollTop,
										};
									}
									void history.loadOlder();
								}}
							>
								加载更早记录
							</Button>
						) : null}

						{history.isLoading && messages.length === 0 ? (
							<p role="status" className="text-xs text-text-secondary">
								正在加载会话缩略记录…
							</p>
						) : null}

						{history.error || history.page?.notice ? (
							<p role="status" className="whitespace-pre-wrap text-xs text-text-secondary">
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
						condensedTimeline.nodes.length === 0 ? (
							<div className="rounded-md border border-border/80 bg-surface-1/60 px-3 py-4 text-center text-xs text-text-secondary">
								<Sparkles size={15} className="mx-auto mb-1 text-text-tertiary" aria-hidden />
								<p>
									{messages.length > 0
										? "当前缩略过滤与搜索条件下没有记录，可切换至「全量文档」或放宽过滤。"
										: "这条会话尚无已持久化的可读记录。落盘后可刷新到最新。"}
								</p>
							</div>
						) : null}

						{condensedTimeline.nodes.length > 0 ? (
							<AgentConversationTimeline
								voiceSession={taskConversationSessionId}
								autoReadBlocked={!enabled || !isVisible || activeLens !== "condensed"}
								answerStreaming={summaryTurnOwner === "agent"}
								manualSpeechOnly={offlineOnly}
								messages={condensedFilterResult.messages}
								visibility="conversation_and_tools"
								searchQuery={condensedSearchQuery}
								keepSubstantiveMidTurnInLevel0={keepSubstantiveMidTurnInLevel0}
								precomputedTimeline={condensedTimeline}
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

				{isCondensedScrolledAwayFromLatest ? (
					<Button
						size="sm"
						variant="default"
						icon={<ArrowDownToLine size={13} />}
						aria-label="返回最新"
						onClick={() => {
							const container = condensedScrollContainerRef.current;
							if (container) container.scrollTop = container.scrollHeight;
						}}
						className={cn("absolute right-3 bottom-3 z-10 shadow-md", isMobile && "min-h-11")}
					>
						最新
					</Button>
				) : null}
			</div>

			{/* 视角 2：11 通道用户意图证据（保活不卸载以保留筛选状态） */}
			<div
				ref={(element) => {
					intentScrollContainerRef.current = element;
					if (scrollContainerRef && activeLens === "intent_evidence") {
						scrollContainerRef.current = element;
					}
				}}
				data-context-intent-scroll-container=""
				onScroll={(event) => {
					if (!isVisible) return;
					const container = event.currentTarget;
					if (container.scrollHeight - container.scrollTop - container.clientHeight > NEAR_BOTTOM_THRESHOLD_PX) {
						intentScrollToLatestAfterReadRef.current = false;
					}
				}}
				className={cn(
					"min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3",
					activeLens === "intent_evidence" ? "block" : "hidden",
				)}
			>
				<div className="mx-auto max-w-[75ch]">
					<TaskConversationIntentEvidenceView
						messages={messages}
						agentId={taskOverview?.agentId ?? summary?.agentId}
						isLoading={history.isLoading}
						onLocateMessage={handleLocateMessageFromIntent}
						hasOlderPages={Boolean(history.page?.nextCursor) && !isOfflineCacheMode}
						onLoadOlder={() => {
							void history.loadOlder();
						}}
						isLoadingOlder={history.isLoading || history.isRefreshing}
					/>
				</div>
			</div>

			{/* 视角 3：全量文档阅读（首次访问后懒挂载并保活，共享同一 history 实例，零重复拉取） */}
			{hasVisitedFullDocumentLens || activeLens === "full_document" ? (
				<div className={cn("min-h-0 flex-1 flex-col", activeLens === "full_document" ? "flex" : "hidden")}>
					<TaskConversationTranscriptDocumentReaderPanel
						answerStreaming={summaryTurnOwner === "agent"}
						workspaceId={workspaceId}
						workspaceTaskId={workspaceTaskId}
						taskConversationSessionId={taskConversationSessionId}
						taskIncarnationCreatedAtEpochMs={taskIncarnationCreatedAtEpochMs}
						nativeTranscriptBindingKey={nativeTranscriptBindingKey}
						isVisible={isVisible && activeLens === "full_document"}
						scrollContainerRef={documentReaderScrollContainerRef}
						offlineOnly={offlineOnly}
						externalHistory={history}
						embeddedMode
						spotlightMessageId={spotlightMessageId}
						scrollToLatestRequestNonce={fullDocumentScrollToLatestNonce}
					/>
				</div>
			) : null}
		</section>
	);
}
