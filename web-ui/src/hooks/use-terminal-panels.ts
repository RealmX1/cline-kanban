import { useCallback, useEffect, useRef, useState } from "react";

import { notifyError } from "@/components/app-toaster";
import {
	clampAtLeast,
	readOptionalPersistedResizeNumber,
	writePersistedResizeNumber,
} from "@/resize/resize-persistence";
import { SHELL_SESSION_TERMINAL_COLS } from "@/runtime/task-session-geometry";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeGitRepositoryInfo, RuntimeTaskSessionSummary } from "@/runtime/types";
import type { UseTerminalConnectionReadyResult } from "@/runtime/use-terminal-connection-ready";
import { LocalStorageKey, removeLocalStorageItem } from "@/storage/local-storage-store";
import { getTerminalGeometry, prepareWaitForTerminalGeometry } from "@/terminal/terminal-geometry-registry";
import type { SendTerminalInputOptions } from "@/terminal/terminal-input";
import type { BoardCard, CardSelection } from "@/types";

const HOME_TERMINAL_TASK_ID = "__home_terminal__";
const HOME_TERMINAL_ROWS = 16;
const DETAIL_TERMINAL_TASK_PREFIX = "__detail_terminal__:";
const MIN_BOTTOM_TERMINAL_PANE_HEIGHT = 200;
const EXPANDED_TERMINAL_PANE_HEIGHT = 99999;

function loadBottomTerminalPaneHeight(): number | undefined {
	return readOptionalPersistedResizeNumber({
		key: LocalStorageKey.BottomTerminalPaneHeight,
		normalize: (value) => clampAtLeast(value, MIN_BOTTOM_TERMINAL_PANE_HEIGHT),
	});
}

export function getDetailTerminalTaskId(taskId: string): string {
	return `${DETAIL_TERMINAL_TASK_PREFIX}${taskId}`;
}

async function resolveShellTerminalGeometry(taskId: string): Promise<{ cols: number; rows: number }> {
	const existingGeometry = getTerminalGeometry(taskId);
	if (existingGeometry) {
		return existingGeometry;
	}
	await prepareWaitForTerminalGeometry(taskId)();
	return (
		getTerminalGeometry(taskId) ?? {
			cols: SHELL_SESSION_TERMINAL_COLS,
			rows: HOME_TERMINAL_ROWS,
		}
	);
}

interface StartTerminalOptions {
	signal?: AbortSignal;
	onError?: (message: string) => void;
}

interface UseTerminalPanelsInput {
	currentProjectId: string | null;
	selectedCard: CardSelection | null;
	workspaceGit: RuntimeGitRepositoryInfo | null;
	agentCommand: string | null;
	upsertSession: (summary: RuntimeTaskSessionSummary) => void;
	sendTaskSessionInput: (
		taskId: string,
		text: string,
		options?: SendTerminalInputOptions,
	) => Promise<{ ok: boolean; message?: string }>;
}

export interface PrepareTerminalForShortcutInput {
	prepareWaitForTerminalConnectionReady: UseTerminalConnectionReadyResult["prepareWaitForConnection"];
	onConnecting: () => void;
	signal: AbortSignal;
}

export interface PrepareTerminalForShortcutResult {
	hadExistingOpenTerminal?: boolean;
	ok: boolean;
	targetTaskId?: string;
	message?: string;
}

interface DetailTerminalPanelState {
	isExpanded: boolean;
	isOpen: boolean;
}

const DEFAULT_DETAIL_TERMINAL_PANEL_STATE: DetailTerminalPanelState = {
	isExpanded: false,
	isOpen: false,
};

export interface UseTerminalPanelsResult {
	homeTerminalTaskId: string;
	isHomeTerminalOpen: boolean;
	isHomeTerminalStarting: boolean;
	homeTerminalShellBinary: string | null;
	homeTerminalPaneHeight: number | undefined;
	isDetailTerminalOpen: boolean;
	detailTerminalTaskId: string | null;
	isDetailTerminalStarting: boolean;
	detailTerminalPaneHeight: number | undefined;
	isHomeTerminalExpanded: boolean;
	isDetailTerminalExpanded: boolean;
	setHomeTerminalPaneHeight: (height: number | undefined) => void;
	setDetailTerminalPaneHeight: (height: number | undefined) => void;
	handleToggleExpandHomeTerminal: () => void;
	handleToggleExpandDetailTerminal: () => void;
	handleToggleHomeTerminal: () => void;
	handleToggleDetailTerminal: () => void;
	handleSendAgentCommandToHomeTerminal: () => void;
	handleSendAgentCommandToDetailTerminal: () => void;
	prepareTerminalForShortcut: (input: PrepareTerminalForShortcutInput) => Promise<PrepareTerminalForShortcutResult>;
	resetBottomTerminalLayoutCustomizations: () => void;
	collapseHomeTerminal: () => void;
	collapseDetailTerminal: () => void;
	closeHomeTerminal: () => void;
	closeDetailTerminal: () => void;
	resetTerminalPanelsState: () => void;
}

export function useTerminalPanels({
	currentProjectId,
	selectedCard,
	workspaceGit,
	agentCommand,
	upsertSession,
	sendTaskSessionInput,
}: UseTerminalPanelsInput): UseTerminalPanelsResult {
	const homeTerminalProjectIdRef = useRef<string | null>(null);
	const detailTerminalSelectionKeyRef = useRef<string | null>(null);
	const [isHomeTerminalOpen, setIsHomeTerminalOpen] = useState(false);
	const [isHomeTerminalStarting, setIsHomeTerminalStarting] = useState(false);
	const [homeTerminalShellBinary, setHomeTerminalShellBinary] = useState<string | null>(null);
	const [lastBottomTerminalPaneHeight, setLastBottomTerminalPaneHeight] = useState<number | undefined>(
		loadBottomTerminalPaneHeight,
	);
	const [detailTerminalPanelStateByTaskId, setDetailTerminalPanelStateByTaskId] = useState<
		Record<string, DetailTerminalPanelState>
	>({});
	const [isDetailTerminalStarting, setIsDetailTerminalStarting] = useState(false);
	const [isHomeTerminalExpanded, setIsHomeTerminalExpanded] = useState(false);
	const detailTerminalTaskId = selectedCard ? getDetailTerminalTaskId(selectedCard.card.id) : null;
	const currentDetailTerminalPanelState = detailTerminalTaskId
		? (detailTerminalPanelStateByTaskId[detailTerminalTaskId] ?? DEFAULT_DETAIL_TERMINAL_PANEL_STATE)
		: DEFAULT_DETAIL_TERMINAL_PANEL_STATE;
	const isDetailTerminalOpen = currentDetailTerminalPanelState.isOpen && selectedCard?.column.id !== "trash";
	const isDetailTerminalExpanded = currentDetailTerminalPanelState.isExpanded;
	const homeTerminalPaneHeight = isHomeTerminalExpanded ? EXPANDED_TERMINAL_PANE_HEIGHT : lastBottomTerminalPaneHeight;
	const detailTerminalPaneHeight = isDetailTerminalExpanded
		? EXPANDED_TERMINAL_PANE_HEIGHT
		: lastBottomTerminalPaneHeight;

	const updateDetailTerminalPanelState = useCallback(
		(taskId: string, updater: (previous: DetailTerminalPanelState) => DetailTerminalPanelState) => {
			setDetailTerminalPanelStateByTaskId((previous) => ({
				...previous,
				[taskId]: updater(previous[taskId] ?? DEFAULT_DETAIL_TERMINAL_PANEL_STATE),
			}));
		},
		[],
	);

	const persistBottomTerminalPaneHeight = useCallback((height: number | undefined) => {
		if (typeof height !== "number" || !Number.isFinite(height)) {
			return;
		}
		const normalizedHeight = writePersistedResizeNumber({
			key: LocalStorageKey.BottomTerminalPaneHeight,
			value: height,
			normalize: (value) => clampAtLeast(value, MIN_BOTTOM_TERMINAL_PANE_HEIGHT),
		});
		setLastBottomTerminalPaneHeight(normalizedHeight);
	}, []);

	const resetBottomTerminalPaneHeight = useCallback(() => {
		setLastBottomTerminalPaneHeight(undefined);
		removeLocalStorageItem(LocalStorageKey.BottomTerminalPaneHeight);
	}, []);

	const resetBottomTerminalLayoutCustomizations = useCallback(() => {
		resetBottomTerminalPaneHeight();
		setIsHomeTerminalExpanded(false);
		setDetailTerminalPanelStateByTaskId((previous) =>
			Object.fromEntries(
				Object.entries(previous).map(([taskId, panelState]) => [
					taskId,
					{
						...panelState,
						isExpanded: false,
					},
				]),
			),
		);
	}, [resetBottomTerminalPaneHeight]);

	const closeHomeTerminal = useCallback(() => {
		setIsHomeTerminalOpen(false);
		setIsHomeTerminalExpanded(false);
		homeTerminalProjectIdRef.current = null;
	}, []);

	const closeDetailTerminal = useCallback(() => {
		if (detailTerminalTaskId) {
			updateDetailTerminalPanelState(detailTerminalTaskId, () => DEFAULT_DETAIL_TERMINAL_PANEL_STATE);
		}
		detailTerminalSelectionKeyRef.current = null;
	}, [detailTerminalTaskId, updateDetailTerminalPanelState]);

	const collapseHomeTerminal = useCallback(() => {
		resetBottomTerminalPaneHeight();
		closeHomeTerminal();
	}, [closeHomeTerminal, resetBottomTerminalPaneHeight]);

	const collapseDetailTerminal = useCallback(() => {
		resetBottomTerminalPaneHeight();
		closeDetailTerminal();
	}, [closeDetailTerminal, resetBottomTerminalPaneHeight]);

	const setHomeTerminalPaneHeight = useCallback(
		(height: number | undefined) => {
			if (isHomeTerminalExpanded) {
				return;
			}
			persistBottomTerminalPaneHeight(height);
		},
		[isHomeTerminalExpanded, persistBottomTerminalPaneHeight],
	);

	const setDetailTerminalPaneHeight = useCallback(
		(height: number | undefined) => {
			if (isDetailTerminalExpanded) {
				return;
			}
			persistBottomTerminalPaneHeight(height);
		},
		[isDetailTerminalExpanded, persistBottomTerminalPaneHeight],
	);

	const handleToggleExpandHomeTerminal = useCallback(() => {
		setIsHomeTerminalExpanded((previous) => !previous);
	}, []);

	const handleToggleExpandDetailTerminal = useCallback(() => {
		if (!detailTerminalTaskId) {
			return;
		}
		updateDetailTerminalPanelState(detailTerminalTaskId, (previous) => ({
			...previous,
			isExpanded: !previous.isExpanded,
		}));
	}, [detailTerminalTaskId, updateDetailTerminalPanelState]);

	const startHomeTerminalSession = useCallback(
		async ({ signal, onError = notifyError }: StartTerminalOptions = {}): Promise<boolean> => {
			if (!currentProjectId) {
				return false;
			}
			setIsHomeTerminalStarting(true);
			try {
				const geometry = await resolveShellTerminalGeometry(HOME_TERMINAL_TASK_ID);
				signal?.throwIfAborted();
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.runtime.startShellSession.mutate(
					{
						taskId: HOME_TERMINAL_TASK_ID,
						cols: geometry.cols,
						rows: geometry.rows,
						baseRef: workspaceGit?.currentBranch ?? workspaceGit?.defaultBranch ?? "HEAD",
					},
					...(signal ? [{ signal }] : []),
				);
				signal?.throwIfAborted();
				if (!payload.ok || !payload.summary) {
					throw new Error(payload.error ?? "Could not start terminal session.");
				}
				upsertSession(payload.summary);
				setHomeTerminalShellBinary(
					typeof payload.shellBinary === "string" && payload.shellBinary.trim() ? payload.shellBinary : null,
				);
				return true;
			} catch (error) {
				if (signal?.aborted) return false;
				const message = error instanceof Error ? error.message : String(error);
				onError(message);
				return false;
			} finally {
				if (!signal?.aborted) setIsHomeTerminalStarting(false);
			}
		},
		[currentProjectId, upsertSession, workspaceGit?.currentBranch, workspaceGit?.defaultBranch],
	);

	const handleToggleHomeTerminal = useCallback(() => {
		if (isHomeTerminalOpen) {
			closeHomeTerminal();
			return;
		}
		if (!currentProjectId) {
			return;
		}
		homeTerminalProjectIdRef.current = currentProjectId;
		setIsHomeTerminalOpen(true);
		void startHomeTerminalSession();
	}, [closeHomeTerminal, currentProjectId, isHomeTerminalOpen, startHomeTerminalSession]);

	const startDetailTerminalForCard = useCallback(
		async (card: BoardCard, options?: StartTerminalOptions & { showLoading?: boolean }): Promise<boolean> => {
			if (!currentProjectId) {
				return false;
			}
			const showLoading = options?.showLoading ?? false;
			if (showLoading) {
				setIsDetailTerminalStarting(true);
			}
			try {
				const targetTaskId = getDetailTerminalTaskId(card.id);
				const geometry = await resolveShellTerminalGeometry(targetTaskId);
				options?.signal?.throwIfAborted();
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.runtime.startShellSession.mutate(
					{
						taskId: targetTaskId,
						cols: geometry.cols,
						rows: geometry.rows,
						workspaceTaskId: card.id,
						baseRef: card.baseRef,
					},
					...(options?.signal ? [{ signal: options.signal }] : []),
				);
				options?.signal?.throwIfAborted();
				if (!payload.ok || !payload.summary) {
					throw new Error(payload.error ?? "Could not start detail terminal session.");
				}
				upsertSession(payload.summary);
				return true;
			} catch (error) {
				if (options?.signal?.aborted) return false;
				const message = error instanceof Error ? error.message : String(error);
				(options?.onError ?? notifyError)(message);
				return false;
			} finally {
				if (showLoading && !options?.signal?.aborted) {
					setIsDetailTerminalStarting(false);
				}
			}
		},
		[currentProjectId, upsertSession],
	);

	const handleToggleDetailTerminal = useCallback(() => {
		if (!selectedCard || selectedCard.column.id === "trash") {
			return;
		}
		const targetTaskId = getDetailTerminalTaskId(selectedCard.card.id);
		if (isDetailTerminalOpen) {
			closeDetailTerminal();
			return;
		}
		updateDetailTerminalPanelState(targetTaskId, (previous) => ({
			...previous,
			isOpen: true,
		}));
		void (async () => {
			const selectionKey = `${selectedCard.card.id}:${selectedCard.card.baseRef}`;
			detailTerminalSelectionKeyRef.current = selectionKey;
			const started = await startDetailTerminalForCard(selectedCard.card, { showLoading: true });
			if (!started && detailTerminalSelectionKeyRef.current === selectionKey) {
				detailTerminalSelectionKeyRef.current = null;
			}
		})();
	}, [
		closeDetailTerminal,
		isDetailTerminalOpen,
		selectedCard,
		startDetailTerminalForCard,
		updateDetailTerminalPanelState,
	]);

	useEffect(() => {
		if (!isDetailTerminalOpen || !selectedCard) {
			detailTerminalSelectionKeyRef.current = null;
			return;
		}
		const selectionKey = `${selectedCard.card.id}:${selectedCard.card.baseRef}`;
		if (detailTerminalSelectionKeyRef.current === selectionKey) {
			return;
		}
		detailTerminalSelectionKeyRef.current = selectionKey;
		void startDetailTerminalForCard(selectedCard.card);
	}, [isDetailTerminalOpen, selectedCard?.card.baseRef, selectedCard?.card.id, startDetailTerminalForCard]);

	useEffect(() => {
		if (!isHomeTerminalOpen) {
			homeTerminalProjectIdRef.current = null;
			return;
		}
		if (!currentProjectId || homeTerminalProjectIdRef.current === currentProjectId) {
			return;
		}
		homeTerminalProjectIdRef.current = currentProjectId;
		void (async () => {
			const started = await startHomeTerminalSession();
			if (!started) {
				closeHomeTerminal();
			}
		})();
	}, [closeHomeTerminal, currentProjectId, isHomeTerminalOpen, startHomeTerminalSession]);

	const handleSendAgentCommandToHomeTerminal = useCallback(() => {
		if (!agentCommand) {
			return;
		}
		void sendTaskSessionInput(HOME_TERMINAL_TASK_ID, agentCommand, { appendNewline: true });
	}, [agentCommand, sendTaskSessionInput]);

	const handleSendAgentCommandToDetailTerminal = useCallback(() => {
		if (!agentCommand || !selectedCard) {
			return;
		}
		const terminalTaskId = getDetailTerminalTaskId(selectedCard.card.id);
		void sendTaskSessionInput(terminalTaskId, agentCommand, { appendNewline: true });
	}, [agentCommand, selectedCard, sendTaskSessionInput]);

	const prepareTerminalForShortcut = useCallback(
		async ({ prepareWaitForTerminalConnectionReady, onConnecting, signal }: PrepareTerminalForShortcutInput) => {
			if (selectedCard?.column.id === "trash") return { ok: false, message: "请先恢复任务，再打开任务终端。" };
			signal.throwIfAborted();
			const card = selectedCard?.card;
			const targetTaskId = card ? getDetailTerminalTaskId(card.id) : HOME_TERMINAL_TASK_ID;
			const selectionKey = card ? `${card.id}:${card.baseRef}` : null;
			const hadExistingOpenTerminal = card
				? isDetailTerminalOpen && detailTerminalSelectionKeyRef.current === selectionKey
				: isHomeTerminalOpen && homeTerminalProjectIdRef.current === currentProjectId;
			const waitForConnection = hadExistingOpenTerminal ? null : prepareWaitForTerminalConnectionReady(targetTaskId);
			let failure = "无法打开终端。";
			const onError = (message: string) => {
				failure = message;
			};
			// 只撤回这次准备打开的面板。取消时同步执行，避免迟来的启动响应关闭新面板。
			const rollback = () => {
				if (card) {
					setIsDetailTerminalStarting(false);
					if (!hadExistingOpenTerminal && detailTerminalSelectionKeyRef.current === selectionKey) {
						detailTerminalSelectionKeyRef.current = null;
						updateDetailTerminalPanelState(targetTaskId, () => DEFAULT_DETAIL_TERMINAL_PANEL_STATE);
					}
				} else {
					setIsHomeTerminalStarting(false);
					if (!hadExistingOpenTerminal && homeTerminalProjectIdRef.current === currentProjectId)
						closeHomeTerminal();
				}
			};
			signal.addEventListener("abort", rollback, { once: true });
			let ready = false;
			try {
				if (card) {
					detailTerminalSelectionKeyRef.current = selectionKey;
					updateDetailTerminalPanelState(targetTaskId, (previous) => ({ ...previous, isOpen: true }));
				} else {
					homeTerminalProjectIdRef.current = currentProjectId;
					setIsHomeTerminalOpen(true);
				}
				const started = card
					? await startDetailTerminalForCard(card, { showLoading: true, signal, onError })
					: await startHomeTerminalSession({ signal, onError });
				signal.throwIfAborted();
				if (!started) return { ok: false, message: failure };
				if (waitForConnection) {
					onConnecting();
					const connected = await waitForConnection(signal);
					signal.throwIfAborted();
					if (!connected) return { ok: false, message: "等待终端连接超时，未发送命令。" };
				}
				ready = true;
				return { hadExistingOpenTerminal, ok: true, targetTaskId };
			} finally {
				signal.removeEventListener("abort", rollback);
				if (!ready && !signal.aborted) rollback();
			}
		},
		[
			closeHomeTerminal,
			currentProjectId,
			isDetailTerminalOpen,
			isHomeTerminalOpen,
			selectedCard,
			startDetailTerminalForCard,
			startHomeTerminalSession,
			updateDetailTerminalPanelState,
		],
	);

	const resetTerminalPanelsState = useCallback(() => {
		closeHomeTerminal();
		setIsHomeTerminalStarting(false);
		setHomeTerminalShellBinary(null);
		setDetailTerminalPanelStateByTaskId({});
		detailTerminalSelectionKeyRef.current = null;
		setIsDetailTerminalStarting(false);
	}, [closeHomeTerminal]);

	return {
		homeTerminalTaskId: HOME_TERMINAL_TASK_ID,
		isHomeTerminalOpen,
		isHomeTerminalStarting,
		homeTerminalShellBinary,
		homeTerminalPaneHeight,
		isDetailTerminalOpen,
		detailTerminalTaskId,
		isDetailTerminalStarting,
		detailTerminalPaneHeight,
		isHomeTerminalExpanded,
		isDetailTerminalExpanded,
		setHomeTerminalPaneHeight,
		setDetailTerminalPaneHeight,
		handleToggleExpandHomeTerminal,
		handleToggleExpandDetailTerminal,
		handleToggleHomeTerminal,
		handleToggleDetailTerminal,
		handleSendAgentCommandToHomeTerminal,
		handleSendAgentCommandToDetailTerminal,
		prepareTerminalForShortcut,
		resetBottomTerminalLayoutCustomizations,
		collapseHomeTerminal,
		collapseDetailTerminal,
		closeHomeTerminal,
		closeDetailTerminal,
		resetTerminalPanelsState,
	};
}
