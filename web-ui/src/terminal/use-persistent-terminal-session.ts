import type { MutableRefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getTerminalThemeColors, useTheme } from "@/hooks/use-theme";
import type { RuntimeTaskAgentSessionInitialization, RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	disposePersistentTerminal,
	ensurePersistentTerminal,
	type TerminalSearchResultState,
} from "@/terminal/persistent-terminal-manager";
import type { StaleAgentTerminalSessionAutomaticResumePhase } from "@/terminal/stale-agent-terminal-session-automatic-resume-scheduler";
import { registerTerminalController } from "@/terminal/terminal-controller-registry";
import { shouldHandOffKeyboardFocusToAgentEntryNow } from "@/utils/keyboard-focus-handoff-to-agent-entry";

interface UsePersistentTerminalSessionInput {
	taskId: string;
	workspaceId: string | null;
	enabled?: boolean;
	disableTerminalInput?: boolean;
	onSummary?: (summary: RuntimeTaskSessionSummary) => void;
	onConnectionReady?: (taskId: string) => void;
	// 虚拟按键、快捷填入等绕过 xterm DOM 的输入也要露出原生输入框。
	onControllerInput?: () => void;
	onControllerFocus?: () => void;
	autoFocus?: boolean;
	// 递增即表示「请把键盘焦点接过去」。key 不变就不重跑；请求到达时终端可能还没挂上，
	// 此时请求保持挂起、待终端就绪再兑现。
	agentEntryKeyboardFocusRequestKey?: number;
	/**
	 * 调用方所在的视图是不是「相邻卡片导航热键（alt+↑/↓）的接管者」——即它自己注册了那两条 useHotkeys。
	 * 默认 false：没声明的挂载点一律把 alt+↑/↓ 留给 agent，免得按键掉进「xterm 不处理、document 也
	 * 没人接」的两不管地带。
	 */
	isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView?: boolean;
	isVisible?: boolean;
	sessionStartedAt?: number | null;
	terminalBackgroundColor: string;
	cursorColor: string;
}

export interface UsePersistentTerminalSessionResult {
	containerRef: MutableRefObject<HTMLDivElement | null>;
	lastError: string | null;
	/** 终端至今有没有渲染出过任何内容 —— 驱动「一片空白」时的可解释空态。 */
	hasRenderedAnyTerminalContent: boolean;
	isStopping: boolean;
	isRefreshing: boolean;
	/** 「重新同步画面」进行中 —— 与 isRefreshing（重启 agent 会话）是两件独立的事，各自转各自的 spinner。 */
	isResyncingTerminalView: boolean;
	/** 打开任务时的陈旧会话自动续跑进行到哪一步；null = 没有在进行。 */
	automaticStaleSessionResumePhase: StaleAgentTerminalSessionAutomaticResumePhase | null;
	isSearchOpen: boolean;
	searchOpenRequestKey: number;
	searchResults: TerminalSearchResultState;
	isScrolledAwayFromLatest: boolean;
	clearTerminal: () => void;
	closeTerminalSearch: () => void;
	findNextInTerminal: (query: string, options?: { caseSensitive?: boolean }) => boolean;
	findPreviousInTerminal: (query: string, options?: { caseSensitive?: boolean }) => boolean;
	openTerminalSearch: () => void;
	captureAgentSessionRestartForFloatingForm: () => (arguments_: string[]) => Promise<void>;
	refreshTerminal: (additionalAgentStartupArgumentsForThisRestart?: string[]) => Promise<void>;
	// 「从既有对话迁入」：把选定的那段对话迁进本会话再按 id 续跑（服务端语义见 api-contract 的
	// adoptExistingAgentConversationAsTaskSessionIdentity）。与 refreshTerminal 共用 isRefreshing / lastError。
	adoptExistingAgentConversationAndResume: (initialization: RuntimeTaskAgentSessionInitialization) => Promise<void>;
	// 「停止后台会话并在这里续跑」：对话被 Claude 后台会话占着、又不能安全收回时，用户确认后无条件接管
	// （服务端语义见 api-contract 的 forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser）。
	// 与 refreshTerminal 共用 isRefreshing / lastError。
	forceStopHarnessBackgroundSessionAndResumeHere: () => Promise<void>;
	resyncTerminalView: () => Promise<void>;
	scrollTerminalToLatest: () => void;
	focusTerminalInputAfterShortcutInsertion: () => boolean;
	retryConnection: () => void;
	stopTerminal: () => Promise<void>;
}

function getEmptyTerminalSearchResults(): TerminalSearchResultState {
	return { resultCount: 0, resultIndex: -1 };
}

export function usePersistentTerminalSession({
	taskId,
	workspaceId,
	enabled = true,
	disableTerminalInput = false,
	onSummary,
	onConnectionReady,
	onControllerInput,
	onControllerFocus,
	autoFocus = false,
	agentEntryKeyboardFocusRequestKey,
	isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView = false,
	isVisible = true,
	sessionStartedAt = null,
	terminalBackgroundColor,
	cursorColor,
}: UsePersistentTerminalSessionInput): UsePersistentTerminalSessionResult {
	const { themeId } = useTheme();
	const themeColors = useMemo(() => getTerminalThemeColors(themeId), [themeId]);
	const containerRef = useRef<HTMLDivElement | null>(null);
	const terminalRef = useRef<ReturnType<typeof ensurePersistentTerminal> | null>(null);
	// 在途重启按终端对象和请求代际记账。切卡不能清掉这张表，否则切回来会再发一次，
	// 而先返回的那次会按同一个终端对象把后一次的等待锁清掉。
	const refreshRequestGenerationByTerminalRef = useRef(
		new WeakMap<ReturnType<typeof ensurePersistentTerminal>, number>(),
	);
	const nextRefreshRequestGenerationRef = useRef(0);
	const handledAgentEntryKeyboardFocusRequestKeyRef = useRef(agentEntryKeyboardFocusRequestKey);
	const recentlyUnmountedTerminalRef = useRef<ReturnType<typeof ensurePersistentTerminal> | null>(null);
	const callbackRef = useRef<{
		onSummary?: (summary: RuntimeTaskSessionSummary) => void;
		onConnectionReady?: (taskId: string) => void;
		onControllerInput?: () => void;
		onControllerFocus?: () => void;
	}>({
		onSummary,
		onConnectionReady,
		onControllerInput,
		onControllerFocus,
	});
	const previousSessionRef = useRef<{
		workspaceId: string;
		taskId: string;
		sessionStartedAt: number | null;
	} | null>(null);
	const [lastError, setLastError] = useState<string | null>(null);
	const [hasRenderedAnyTerminalContent, setHasRenderedAnyTerminalContent] = useState(false);
	const [isStopping, setIsStopping] = useState(false);
	const [isRefreshing, setIsRefreshing] = useState(false);
	const [isResyncingTerminalView, setIsResyncingTerminalView] = useState(false);
	const [automaticStaleSessionResumePhase, setAutomaticStaleSessionResumePhase] =
		useState<StaleAgentTerminalSessionAutomaticResumePhase | null>(null);
	const [isSearchOpen, setIsSearchOpen] = useState(false);
	const [searchOpenRequestKey, setSearchOpenRequestKey] = useState(0);
	const [searchResults, setSearchResults] = useState<TerminalSearchResultState>(getEmptyTerminalSearchResults);
	const [isScrolledAwayFromLatest, setIsScrolledAwayFromLatest] = useState(false);
	callbackRef.current = {
		onSummary,
		onConnectionReady,
		onControllerInput,
		onControllerFocus,
	};

	const resetTerminalSearchState = useCallback(() => {
		setIsSearchOpen(false);
		setSearchOpenRequestKey(0);
		setSearchResults(getEmptyTerminalSearchResults());
	}, []);

	const getSearchCleanupTerminal = useCallback(() => {
		return terminalRef.current ?? recentlyUnmountedTerminalRef.current;
	}, []);

	useEffect(() => {
		if (!enabled) {
			setIsRefreshing(false);
			const previousSession = previousSessionRef.current;
			if (previousSession) {
				disposePersistentTerminal(previousSession.workspaceId, previousSession.taskId);
			}
			getSearchCleanupTerminal()?.clearSearch();
			terminalRef.current?.unmount(containerRef.current);
			terminalRef.current = null;
			recentlyUnmountedTerminalRef.current = null;
			previousSessionRef.current = null;
			setLastError(null);
			setIsStopping(false);
			setAutomaticStaleSessionResumePhase(null);
			resetTerminalSearchState();
			return;
		}

		if (!workspaceId) {
			setIsRefreshing(false);
			const previousSession = previousSessionRef.current;
			if (previousSession) {
				disposePersistentTerminal(previousSession.workspaceId, previousSession.taskId);
			}
			getSearchCleanupTerminal()?.clearSearch();
			terminalRef.current?.unmount(containerRef.current);
			terminalRef.current = null;
			recentlyUnmountedTerminalRef.current = null;
			previousSessionRef.current = null;
			setLastError("No project selected.");
			setAutomaticStaleSessionResumePhase(null);
			resetTerminalSearchState();
			return;
		}
		const previousSession = previousSessionRef.current;
		const didSessionIdentityChange =
			previousSession !== null &&
			(previousSession.workspaceId !== workspaceId ||
				previousSession.taskId !== taskId ||
				previousSession.sessionStartedAt !== sessionStartedAt);
		const didSessionRestart =
			previousSession !== null &&
			previousSession.workspaceId === workspaceId &&
			previousSession.taskId === taskId &&
			previousSession.sessionStartedAt !== sessionStartedAt;
		if (didSessionIdentityChange && !didSessionRestart) {
			// 先按「当前面板还没挂上终端」收起等待。挂上后若该终端自己仍有在途请求，再恢复。
			setIsRefreshing(false);
		}
		if (didSessionIdentityChange) {
			getSearchCleanupTerminal()?.clearSearch();
			resetTerminalSearchState();
		}

		const container = containerRef.current;
		if (!container) {
			return;
		}

		const terminal = ensurePersistentTerminal({
			taskId,
			workspaceId,
			cursorColor,
			terminalBackgroundColor,
			themeColors,
		});
		terminal.setInputDisabled?.(disableTerminalInput);
		if (didSessionRestart) {
			// 显式重启保留原回滚与新一代的完成提示；其他换代仍重置画面并补读服务端快照。
			if (!terminal.consumeRestartResetSuppression()) {
				terminal.resetForSessionRestartAndRequestServerMirrorSnapshot();
			}
		}
		previousSessionRef.current = {
			workspaceId,
			taskId,
			sessionStartedAt,
		};
		terminalRef.current = terminal;
		setIsRefreshing(refreshRequestGenerationByTerminalRef.current.has(terminal));
		recentlyUnmountedTerminalRef.current = null;
		const unsubscribe = terminal.subscribe({
			onConnectionReady: (connectedTaskId) => {
				callbackRef.current.onConnectionReady?.(connectedTaskId);
			},
			onLastError: setLastError,
			onTerminalContentPresenceChange: setHasRenderedAnyTerminalContent,
			onSummary: (summary) => {
				callbackRef.current.onSummary?.(summary);
			},
			onSearchOpenRequested: () => {
				setIsSearchOpen(true);
				setSearchOpenRequestKey((current) => current + 1);
			},
			onSearchResults: setSearchResults,
			onScrolledAwayFromLatestChange: setIsScrolledAwayFromLatest,
			onAutomaticStaleSessionResumePhaseChange: setAutomaticStaleSessionResumePhase,
		});
		// 换任务/重挂载时用新终端的当前位置重置，避免沿用上一个终端的滚动态。
		setIsScrolledAwayFromLatest(terminal.isScrolledAwayFromLatest());
		terminal.mount(
			container,
			{
				cursorColor,
				terminalBackgroundColor,
				themeColors,
			},
			{
				autoFocus,
				isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView,
				isVisible,
			},
		);
		setLastError(null);
		setIsStopping(false);
		return () => {
			unsubscribe();
			terminal.unmount(container);
			if (terminalRef.current === terminal) {
				terminalRef.current = null;
				recentlyUnmountedTerminalRef.current = terminal;
			}
		};
	}, [
		autoFocus,
		cursorColor,
		enabled,
		isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView,
		isVisible,
		sessionStartedAt,
		taskId,
		terminalBackgroundColor,
		themeColors,
		getSearchCleanupTerminal,
		resetTerminalSearchState,
		workspaceId,
	]);

	// 详情视图切卡后的显式聚焦请求。mount 自带的 autoFocus 只覆盖「终端刚挂上」这一刻，
	// 覆盖不到「同一个终端还在、但用户重新选中了这张卡」的情形。
	useEffect(() => {
		if (agentEntryKeyboardFocusRequestKey === undefined) {
			return;
		}
		if (agentEntryKeyboardFocusRequestKey === handledAgentEntryKeyboardFocusRequestKeyRef.current) {
			return;
		}
		const terminal = terminalRef.current;
		if (!enabled || !terminal) {
			return;
		}
		handledAgentEntryKeyboardFocusRequestKeyRef.current = agentEntryKeyboardFocusRequestKey;
		// 请求发出到此刻之间用户可能已经开始拖选文字或点进了别处，兑现前再查一次守卫。
		if (!shouldHandOffKeyboardFocusToAgentEntryNow()) {
			return;
		}
		terminal.focus();
	}, [agentEntryKeyboardFocusRequestKey, enabled]);

	useEffect(() => {
		const submit = (method: "input" | "paste", text: string) => {
			const accepted = terminalRef.current?.[method](text) ?? false;
			if (accepted) callbackRef.current.onControllerInput?.();
			return accepted;
		};
		return registerTerminalController(taskId, {
			input: (text) => submit("input", text),
			paste: (text) => submit("paste", text),
			isReadyForInput: () => terminalRef.current?.isReadyForInput() ?? false,
			waitForLikelyPrompt: async (timeoutMs, acceptCurrentPrompt) =>
				await (terminalRef.current?.waitForLikelyPrompt(timeoutMs, acceptCurrentPrompt) ?? false),
			readScrollbackTranscript: () => terminalRef.current?.readScrollbackTranscript() ?? [],
			hasScrollbackTranscriptContent: () => terminalRef.current?.hasScrollbackTranscriptContent() ?? false,
			scrollToLatest: () => terminalRef.current?.scrollToLatest(),
			focus: () => {
				const onFocus = callbackRef.current.onControllerFocus;
				if (onFocus) onFocus();
				else terminalRef.current?.focus();
			},
			scrollByMouseWheelLines: (lineDelta) => terminalRef.current?.scrollByMouseWheelLines(lineDelta) ?? false,
		});
	}, [taskId]);

	const scrollTerminalToLatest = useCallback(() => {
		terminalRef.current?.scrollToLatest();
	}, []);
	const focusTerminalInputAfterShortcutInsertion = useCallback(() => {
		const terminal = terminalRef.current;
		const container = containerRef.current;
		if (!enabled || !isVisible || !terminal || !container?.isConnected) return false;
		terminal.focus();
		return container.contains(container.ownerDocument.activeElement);
	}, [enabled, isVisible]);

	const stopTerminal = useCallback(async () => {
		const terminal = terminalRef.current;
		if (!terminal) {
			return;
		}
		setIsStopping(true);
		try {
			await terminal.stop();
		} catch {
			// Keep terminal usable even if stop API fails.
		} finally {
			setIsStopping(false);
		}
	}, []);

	const refreshTerminalAdoptingOptionalExistingAgentConversation = useCallback(
		async (
			adoptExistingAgentConversationAsTaskSessionIdentity?: RuntimeTaskAgentSessionInitialization,
			forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser?: boolean,
			additionalAgentStartupArgumentsForThisRestart?: string[],
		) => {
			const terminal = terminalRef.current;
			if (!terminal) {
				if (additionalAgentStartupArgumentsForThisRestart !== undefined)
					throw new Error("终端尚未就绪，请稍后重试。");
				return;
			}
			if (refreshRequestGenerationByTerminalRef.current.has(terminal)) {
				if (additionalAgentStartupArgumentsForThisRestart !== undefined)
					throw new Error("该会话的重启请求仍在等待响应，请勿重复提交。");
				return;
			}
			const generation = nextRefreshRequestGenerationRef.current + 1;
			nextRefreshRequestGenerationRef.current = generation;
			refreshRequestGenerationByTerminalRef.current.set(terminal, generation);
			setIsRefreshing(true);
			setLastError(null);
			const isThisRequestStillCurrent = () =>
				refreshRequestGenerationByTerminalRef.current.get(terminal) === generation &&
				terminalRef.current === terminal;
			try {
				const result = await terminal.refresh(
					undefined,
					adoptExistingAgentConversationAsTaskSessionIdentity,
					forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser,
					additionalAgentStartupArgumentsForThisRestart,
				);
				if (!result.ok) {
					const message = result.error ?? "重启会话失败。";
					if (isThisRequestStillCurrent()) setLastError(message);
					if (additionalAgentStartupArgumentsForThisRestart !== undefined) throw new Error(message);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (isThisRequestStillCurrent()) setLastError(message);
				if (additionalAgentStartupArgumentsForThisRestart !== undefined) throw error;
			} finally {
				// 只结算这一代。切到别的任务，或同一终端上已有更新的请求时，不能清掉当前面板的等待。
				if (refreshRequestGenerationByTerminalRef.current.get(terminal) === generation) {
					refreshRequestGenerationByTerminalRef.current.delete(terminal);
					if (terminalRef.current === terminal) setIsRefreshing(false);
				}
			}
		},
		[],
	);

	const refreshTerminal = useCallback(
		async (additionalAgentStartupArgumentsForThisRestart?: string[]) =>
			await refreshTerminalAdoptingOptionalExistingAgentConversation(
				undefined,
				undefined,
				additionalAgentStartupArgumentsForThisRestart,
			),
		[refreshTerminalAdoptingOptionalExistingAgentConversation],
	);

	const adoptExistingAgentConversationAndResume = useCallback(
		async (initialization: RuntimeTaskAgentSessionInitialization) =>
			await refreshTerminalAdoptingOptionalExistingAgentConversation(initialization),
		[refreshTerminalAdoptingOptionalExistingAgentConversation],
	);

	const forceStopHarnessBackgroundSessionAndResumeHere = useCallback(
		async () => await refreshTerminalAdoptingOptionalExistingAgentConversation(undefined, true),
		[refreshTerminalAdoptingOptionalExistingAgentConversation],
	);

	// 与 refreshTerminal 并列的另一件事：只重画屏幕，不动 agent 进程。走同一套 lastError 出口，
	// 但状态位分开——两者可以各自独立地转 spinner。
	const resyncTerminalView = useCallback(async () => {
		const terminal = terminalRef.current;
		if (!terminal) {
			return;
		}
		setIsResyncingTerminalView(true);
		try {
			await terminal.resyncTerminalViewFromServerMirrorWithoutRestartingAgentSession();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setLastError(message);
		} finally {
			setIsResyncingTerminalView(false);
		}
	}, []);

	const clearTerminal = useCallback(() => {
		terminalRef.current?.clear();
	}, []);

	useEffect(() => {
		terminalRef.current?.setInputDisabled?.(disableTerminalInput);
	}, [disableTerminalInput]);

	const openTerminalSearch = useCallback(() => {
		setIsSearchOpen(true);
		setSearchOpenRequestKey((current) => current + 1);
	}, []);

	const closeTerminalSearch = useCallback(() => {
		const terminal = terminalRef.current;
		terminal?.clearSearch();
		terminal?.focus();
		setSearchResults(getEmptyTerminalSearchResults());
		setIsSearchOpen(false);
	}, []);

	const findNextInTerminal = useCallback((query: string, options?: { caseSensitive?: boolean }) => {
		return terminalRef.current?.searchNext(query, options) ?? false;
	}, []);

	const findPreviousInTerminal = useCallback((query: string, options?: { caseSensitive?: boolean }) => {
		return terminalRef.current?.searchPrevious(query, options) ?? false;
	}, []);

	const retryConnection = useCallback(() => {
		terminalRef.current?.retryConnectionNow();
	}, []);

	return {
		containerRef,
		lastError,
		hasRenderedAnyTerminalContent,
		isStopping,
		isRefreshing,
		isResyncingTerminalView,
		automaticStaleSessionResumePhase,
		isSearchOpen,
		searchOpenRequestKey,
		searchResults,
		isScrolledAwayFromLatest,
		clearTerminal,
		closeTerminalSearch,
		findNextInTerminal,
		findPreviousInTerminal,
		openTerminalSearch,
		retryConnection,
		captureAgentSessionRestartForFloatingForm: () => {
			const terminal = terminalRef.current;
			return terminal
				? terminal.captureAgentSessionRestartForFloatingForm()
				: async () => {
						throw new Error("原会话终端尚未就绪，参数已保留。");
					};
		},
		refreshTerminal,
		adoptExistingAgentConversationAndResume,
		forceStopHarnessBackgroundSessionAndResumeHere,
		resyncTerminalView,
		scrollTerminalToLatest,
		focusTerminalInputAfterShortcutInsertion,
		stopTerminal,
	};
}
