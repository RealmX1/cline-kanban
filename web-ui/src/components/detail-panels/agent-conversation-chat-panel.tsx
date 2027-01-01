import { AgentConversationThinkingIndicator } from "@/components/detail-panels/agent-conversation-thinking-indicator";
// 结构化会话的共享聊天面板，状态和操作由 controller hook 提供。

import { getRuntimeAgentCatalogEntry, resolveRuntimeAgentSessionTransportFromSummary } from "@runtime-agent-catalog";
import { canAgentSessionTransportBeSwitched, isNativeChatTransport } from "@runtime-agent-session-transport-selection";
import { BookmarkPlus, Play, RotateCw, Square } from "lucide-react";
import React, {
	type ReactElement,
	useCallback,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";

// 距顶多少像素以内算「滚到顶了」，触发回填。留一点余量：滚动惯性与子像素误差常让 scrollTop 停在 0 之上。
const OLDER_MESSAGE_BACKFILL_SCROLL_TOP_THRESHOLD_PX = 48;

import { notifyError } from "@/components/app-toaster";
import type { ResolveConversationAnchor } from "@/components/conversation-anchor/conversation-anchor-chip";
import {
	buildTurnBoundaryDerivationMemoKey,
	deriveTurnBoundariesFromChatMessages,
} from "@/components/conversation-tree/conversation-tree-model";
import { AgentConversationChatComposer } from "@/components/detail-panels/agent-conversation-chat-composer";
import { AgentConversationTimeline } from "@/components/detail-panels/agent-conversation-timeline";
import { AgentSessionTransportSwitchButton } from "@/components/detail-panels/agent-session-transport-switch-button";
import { TaskTerminalActionsMenu } from "@/components/detail-panels/task-terminal-actions-menu";
import { buildSaveFindingBodyPrefill, resolveSaveFindingTurnAnchor } from "@/components/findings/findings-model";
import { SaveFindingDialog } from "@/components/findings/save-finding-dialog";
import { TaskMessageDraftStatus } from "@/components/task-message-draft/task-message-draft-status";
import { Button } from "@/components/ui/button";
import { useAgentConversationChatPanelController } from "@/hooks/use-agent-conversation-chat-panel-controller";
import type { AgentConversationChatActionResult } from "@/hooks/use-agent-conversation-chat-runtime-actions";
import type { AgentConversationChatMessage } from "@/hooks/use-agent-conversation-chat-session";
import { useSharedMobileFocusViewCollapsibleControls } from "@/hooks/use-mobile-focus-view-collapsible-controls";
import { useNativeChatControls } from "@/hooks/use-native-chat-controls";
import type { TaskMessageDraftTarget } from "@/hooks/use-task-message-draft";
import { useWindowedAgentChatMessageList } from "@/hooks/use-windowed-agent-chat-message-list";
import type {
	RuntimeAgentId,
	RuntimeConversationSessionTurnProjectionResponse,
	RuntimeExploratoryFindingEntry,
	RuntimeTaskSessionMode,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import type { TaskImage } from "@/types";
import type { AgentInputShortcutInsertionFocusHandle } from "@/utils/keyboard-focus-handoff-to-agent-entry";

const BOTTOM_LOCK_THRESHOLD_PX = 24;
export interface AgentConversationChatPanelHandle extends AgentInputShortcutInsertionFocusHandle {
	appendToDraft: (text: string, options?: { preserveInsertedTextBoundaryWhitespace?: boolean }) => void;
	sendText: (text: string) => Promise<void>;
}

export interface AgentConversationChatPanelProps {
	taskId: string;
	// 给出时，输入框里的文字按卡和会话保存，并经共享发送模块送达；没有任务卡的宿主不传。
	messageDraftTarget?: TaskMessageDraftTarget | null;
	summary: RuntimeTaskSessionSummary | null;
	// 当前结构化会话所属的 Agent，用于占位文案与通道切换。
	agentId?: RuntimeAgentId;
	taskColumnId?: string;
	defaultMode?: RuntimeTaskSessionMode;
	composerPlaceholder?: string;
	showComposerModeToggle?: boolean;
	workspaceId?: string | null;
	onSendMessage?: (
		taskId: string,
		text: string,
		options?: { mode?: RuntimeTaskSessionMode; images?: TaskImage[] },
	) => Promise<AgentConversationChatActionResult>;
	onCancelTurn?: (taskId: string) => Promise<{ ok: boolean; message?: string }>;
	refreshKey?: number | string;
	isRuntimeDisconnected?: boolean;
	onNativeSummary?: (summary: RuntimeTaskSessionSummary) => void;
	sessionControl?: {
		action: "stop" | "restart" | "start";
		originalPromptToResend?: string;
		run: () => Promise<AgentConversationChatActionResult>;
	};
	onResolveUserDecision?: (
		taskId: string,
		decisionId: string,
		optionId: string | null,
		answers?: Record<string, string[]>,
	) => Promise<{ ok: boolean; message?: string }>;
	onLoadMessages?: (taskId: string) => Promise<AgentConversationChatMessage[] | null>;
	incomingMessages?: AgentConversationChatMessage[] | null;
	incomingMessage?: AgentConversationChatMessage | null;
	onCommit?: () => void;
	onOpenPr?: () => void;
	isCommitLoading?: boolean;
	isOpenPrLoading?: boolean;
	onMoveToTrash?: () => void;
	isMoveToTrashLoading?: boolean;
	onMoveToValidation?: () => void;
	isMoveToValidationLoading?: boolean;
	showMoveToTrash?: boolean;
	showMoveToValidation?: boolean;
	// 由详情视图递增的「把键盘焦点接过去」请求信号，透传给 composer；key 不变就不重复抢焦。
	agentEntryKeyboardFocusRequestKey?: number;
	// Session Map 聊天内锚（蓝图 §C.2）：按 id 查服务端 map 集合的解析器与 chip 点击回调。
	// 不传则 marker 段不渲 chip。
	resolveConversationAnchor?: ResolveConversationAnchor | null;
	onConversationAnchorClick?: (anchorId: string) => void;
	// Exploratory findings（蓝图 §D.2.1）：workspace 级集合（查重提示用）+ 服务端 turn 投影
	// （锚三元 commit 解析用）。undefined = 无 findings 上下文，消息项不出
	// 「存为 finding」affordance；PTY 终端会话没有结构化消息项，本面板本就不渲染。
	exploratoryFindings?: RuntimeExploratoryFindingEntry[] | null;
	turnProjection?: RuntimeConversationSessionTurnProjectionResponse | null;
	// 只读模式（如跨实例 read 档位或临时断连）：保留结构化消息渲染，禁用输入框与写按钮。
	isReadOnly?: boolean;
	isPanelVisible?: boolean;
	readOnlyNotice?: string | null;
	readOnlyNoticeAction?: React.ReactNode;
	// 非空时仍可写草稿，只是不能发送（例如任务还没开始）。
	sendBlockedReason?: string | null;
}

export const AgentConversationChatPanel = React.forwardRef<
	AgentConversationChatPanelHandle,
	AgentConversationChatPanelProps
>(function AgentConversationChatPanel(
	{
		taskId,
		messageDraftTarget = null,
		summary,
		agentId = "omp",
		taskColumnId = "in_progress",
		defaultMode = "act",
		composerPlaceholder,
		showComposerModeToggle = true,
		agentEntryKeyboardFocusRequestKey,
		workspaceId = null,
		onSendMessage,
		onCancelTurn,
		refreshKey,
		isRuntimeDisconnected = false,
		onNativeSummary,
		sessionControl,
		onResolveUserDecision,
		onLoadMessages,
		incomingMessages,
		incomingMessage,
		onCommit,
		onOpenPr,
		isCommitLoading = false,
		isOpenPrLoading = false,
		onMoveToTrash,
		isMoveToTrashLoading = false,
		onMoveToValidation,
		isMoveToValidationLoading = false,
		showMoveToTrash = false,
		showMoveToValidation = false,
		resolveConversationAnchor = null,
		onConversationAnchorClick,
		exploratoryFindings,
		turnProjection = null,
		isReadOnly = false,
		isPanelVisible = true,
		readOnlyNotice = null,
		readOnlyNoticeAction = null,
		sendBlockedReason: externalSendBlockedReason = null,
	},
	ref,
): ReactElement {
	const disconnectedKey = useRef<number | string | undefined>(undefined);
	useEffect(() => {
		if (isRuntimeDisconnected) disconnectedKey.current = refreshKey;
	}, [isRuntimeDisconnected, refreshKey]);
	const offline = isRuntimeDisconnected || (refreshKey !== undefined && disconnectedKey.current === refreshKey);
	const controls = useNativeChatControls({
		taskId,
		workspaceId,
		summary,
		onSummary: onNativeSummary,
		readOnly: isReadOnly,
		offline,
		refreshKey,
	});
	const native = controls.status;
	const [focusRevision, setFocusRevision] = useState(0);
	useEffect(() => {
		if (!workspaceId || !onNativeSummary || isReadOnly) return;
		const focus = (event: Event) => {
			if (
				event instanceof CustomEvent &&
				event.detail?.workspaceId === workspaceId &&
				event.detail?.taskId === taskId
			)
				setFocusRevision((n) => n + 1);
		};
		window.addEventListener("kanban:edit-native-plan", focus);
		return () => window.removeEventListener("kanban:edit-native-plan", focus);
	}, [workspaceId, onNativeSummary, isReadOnly, taskId]);
	const composerShortcutInputFocusHandleRef = useRef<AgentInputShortcutInsertionFocusHandle>(null);
	const {
		draft,
		setDraft,
		messageDraft,
		canEdit,
		handleSendDraftAfterAgentTurn,
		messages,
		error,
		isSending,
		isSnapshotVerified,
		retrySnapshot,
		canSend,
		canCancel,
		showReviewActions,
		showAgentProgressIndicator,
		showActionFooter,
		handleSendText,
		handleSendDraft,
		handleCancelTurn,
	} = useAgentConversationChatPanelController({
		refreshKey: controls.revision ? JSON.stringify([refreshKey, controls.revision]) : refreshKey,
		taskId,
		messageDraftTarget,
		summary,
		taskColumnId,
		onSendMessage,
		onCancelTurn,
		onLoadMessages,
		incomingMessages,
		incomingMessage,
		onCommit,
		onOpenPr,
		onMoveToTrash,
		onMoveToValidation,
		showMoveToTrash,
		showMoveToValidation,
	});
	const mobileControls = useSharedMobileFocusViewCollapsibleControls();
	const scrollContainerRef = useRef<HTMLDivElement | null>(null);
	// 只渲染最近一屏消息；滚到顶再回填。回填期间存住回填前的 scrollHeight 用于补偿滚动位置。
	const { visibleMessages, hiddenOlderMessageCount, revealOlderMessages } = useWindowedAgentChatMessageList({
		messages,
		resetWindowKey: taskId,
	});
	// turn → 消息的位置性定位锚（姊妹蓝图 §5.5 / exploratory 蓝图 §C.3）：每条消息所属的
	// 服务端投影 turn 号，渲染时挂成 DOM 锚 data-turn-anchor="T{n}"，供 map 面板远期
	// reveal-to-index 滚动定位。编号权威在服务端投影层，这里只做位置性映射；绝不用消息
	// id 做锚（id 重启即变），id 只在当次渲染期内查表。memo 键是粗粒度的（消息数,
	// 末条 id, 末条 content 长度）——reducer 每次 upsert 都换数组引用，不能按引用 memo。
	const turnBoundaryMemoKey = buildTurnBoundaryDerivationMemoKey(messages);
	const turnNumberByMessageId = useMemo(() => deriveTurnBoundariesFromChatMessages(messages), [turnBoundaryMemoKey]);
	// 「存为 finding」（蓝图 §D.2.1）：affordance 只出现在有 findings 上下文的宿主
	// （detail 视图传 exploratoryFindings）。选区在 mousedown 时捕获
	// ——click 时浏览器已把选区坍缩掉；只有选区落在该消息元素内才作预填来源。
	const canSaveMessageAsFinding = !isReadOnly && Boolean(workspaceId) && exploratoryFindings !== undefined;
	const [saveFindingDraft, setSaveFindingDraft] = useState<{
		bodyMarkdown: string;
		turnNumber: number | undefined;
	} | null>(null);
	const pendingFindingSelectionTextRef = useRef<string | null>(null);
	const handleSaveFindingButtonMouseDown = (event: React.MouseEvent<HTMLButtonElement>) => {
		const wrapperElement = event.currentTarget.parentElement;
		const selection = window.getSelection();
		const selectionText = selection && !selection.isCollapsed ? selection.toString() : "";
		const isSelectionInsideMessage =
			selection !== null &&
			wrapperElement !== null &&
			selection.anchorNode !== null &&
			selection.focusNode !== null &&
			wrapperElement.contains(selection.anchorNode) &&
			wrapperElement.contains(selection.focusNode);
		pendingFindingSelectionTextRef.current = isSelectionInsideMessage ? selectionText : null;
	};
	const handleOpenSaveFinding = (message: AgentConversationChatMessage, turnNumber: number | undefined) => {
		const bodyMarkdown = buildSaveFindingBodyPrefill({
			selectedText: pendingFindingSelectionTextRef.current,
			messageContent: message.content,
		});
		pendingFindingSelectionTextRef.current = null;
		if (bodyMarkdown.length === 0) {
			return;
		}
		setSaveFindingDraft({ bodyMarkdown, turnNumber });
	};
	const pendingOlderMessageBackfillScrollHeightRef = useRef<number | null>(null);
	// TODO: Persist per-task mode immediately when toggled so page refresh restores unsent mode changes.
	const modeByTaskIdRef = useRef<Map<string, RuntimeTaskSessionMode>>(new Map());
	const [composerError, setComposerError] = useState<string | null>(null);
	const [isAutoScrollEnabled, setIsAutoScrollEnabled] = useState(true);
	const [draftMode, setMode] = useState<RuntimeTaskSessionMode>(() => {
		const persistedMode = modeByTaskIdRef.current.get(taskId);
		return persistedMode ?? summary?.mode ?? defaultMode;
	});
	const mode = native ? (summary?.mode ?? defaultMode) : draftMode;
	const [draftImages, setDraftImages] = useState<TaskImage[]>([]);
	const [isControlling, setIsControlling] = useState(false);
	const [promptPreview, setPromptPreview] = useState<string | null>(null);
	const originalPrompt = sessionControl?.originalPromptToResend;
	useEffect(() => setPromptPreview(null), [originalPrompt, summary?.runtimeSessionIncarnationId]);
	const decisionDisabledReason = offline
		? "连接恢复后重新核验"
		: isControlling || controls.pending
			? "正在更新会话状态"
			: retrySnapshot
				? "核验失败，暂不能发送或答复。"
				: !isSnapshotVerified
					? "正在重新核验待答请求"
					: (externalSendBlockedReason ?? (native && !native.live ? (native.block ?? native.label) : undefined));
	const canChooseMode = native && (summary?.agentId === "codex" || summary?.agentId === "antigravity");
	const modeBlocked =
		controls.error ??
		decisionDisabledReason ??
		native?.block ??
		(showAgentProgressIndicator
			? "回合结束后可切换模式"
			: isSending
				? "正在发送"
				: !summary?.mode
					? "模式待核实"
					: null);
	const [recoveryUncertain, setRecoveryUncertain] = useState(false);
	const sendBlockedReason =
		decisionDisabledReason ??
		controls.error ??
		(recoveryUncertain ? "已保留草稿，请核对原生消息和队列回执，再点击重新检查。" : null) ??
		native?.block ??
		(isNativeChatTransport(summary?.agentId, summary?.sessionTransport) &&
		showAgentProgressIndicator &&
		draftImages.length > 0
			? "带图片的消息暂不支持排队，请等待本回合结束后发送。"
			: null);
	const controlSession = async () => {
		if (!sessionControl || isReadOnly || offline || isControlling) return;
		setIsControlling(true);
		try {
			const result = await sessionControl.run();
			if (!result.ok) notifyError(result.message ?? "会话操作失败。");
		} catch (error) {
			notifyError(error instanceof Error ? error.message : String(error));
		} finally {
			setIsControlling(false);
		}
	};
	const agentLabel = agentId === "codex" ? "Codex" : (getRuntimeAgentCatalogEntry(agentId)?.label ?? "Agent");
	const composerPlaceholderText =
		composerPlaceholder ?? `向 ${getRuntimeAgentCatalogEntry(agentId)?.label ?? "Agent"} 发送消息`;
	const panelError = composerError ?? error;
	const isPinnedToBottom = useCallback((container: HTMLDivElement): boolean => {
		const remainingDistance = container.scrollHeight - container.scrollTop - container.clientHeight;
		return remainingDistance <= BOTTOM_LOCK_THRESHOLD_PX;
	}, []);

	const handleMessageListScroll = useCallback(() => {
		const container = scrollContainerRef.current;
		if (!container) {
			return;
		}
		const nextIsAutoScrollEnabled = isPinnedToBottom(container);
		setIsAutoScrollEnabled((currentValue) =>
			currentValue === nextIsAutoScrollEnabled ? currentValue : nextIsAutoScrollEnabled,
		);
		// 滚到顶部即回填一屏更早的消息。记下回填前的 scrollHeight，下一次布局里按增量把 scrollTop 顶回去，
		// 否则新插入的内容会把用户正在看的那段推走（视觉上是「自己往下跳了一屏」）。
		if (
			hiddenOlderMessageCount > 0 &&
			container.scrollTop <= OLDER_MESSAGE_BACKFILL_SCROLL_TOP_THRESHOLD_PX &&
			pendingOlderMessageBackfillScrollHeightRef.current === null
		) {
			pendingOlderMessageBackfillScrollHeightRef.current = container.scrollHeight;
			revealOlderMessages();
		}
	}, [hiddenOlderMessageCount, isPinnedToBottom, revealOlderMessages]);

	// 回填后按 scrollHeight 增量补偿滚动位置。放在 layout effect 里，用户看不到中间帧。
	useLayoutEffect(() => {
		const container = scrollContainerRef.current;
		const scrollHeightBeforeBackfill = pendingOlderMessageBackfillScrollHeightRef.current;
		if (!container || scrollHeightBeforeBackfill === null) {
			return;
		}
		pendingOlderMessageBackfillScrollHeightRef.current = null;
		container.scrollTop += container.scrollHeight - scrollHeightBeforeBackfill;
	}, [visibleMessages]);

	useLayoutEffect(() => {
		const container = scrollContainerRef.current;
		if (!container || !isAutoScrollEnabled) {
			return;
		}
		container.scrollTop = container.scrollHeight;
	}, [isAutoScrollEnabled, visibleMessages, showAgentProgressIndicator, showActionFooter, showReviewActions]);

	useEffect(() => {
		setComposerError(null);
	}, [taskId]);

	useEffect(() => {
		setIsAutoScrollEnabled(true);
	}, [taskId]);

	useEffect(() => {
		const persistedMode = modeByTaskIdRef.current.get(taskId);
		const nextMode = persistedMode ?? summary?.mode ?? defaultMode;
		modeByTaskIdRef.current.set(taskId, nextMode);
		setMode(nextMode);
	}, [defaultMode, summary?.mode, taskId]);

	useEffect(() => {
		setDraftImages([]);
	}, [taskId]);
	const handleModeChange = useCallback(
		(nextMode: RuntimeTaskSessionMode) => {
			modeByTaskIdRef.current.set(taskId, nextMode);
			setMode(nextMode);
		},
		[taskId],
	);

	const handleAppendToDraft = useCallback(
		(text: string, options?: { preserveInsertedTextBoundaryWhitespace?: boolean }) => {
			if (isReadOnly) return;
			// Prompts 已补好前后换行，逐字追加才能保留边界和已有草稿。
			if (options?.preserveInsertedTextBoundaryWhitespace) {
				setDraft(`${draft}${text}`);
				return;
			}
			const trimmed = text.trim();
			if (trimmed.length === 0) {
				return;
			}
			if (draft.trim().length === 0) {
				setDraft(trimmed);
				return;
			}
			setDraft(`${draft.trimEnd()}\n\n${trimmed}`);
		},
		[draft, isReadOnly, setDraft],
	);

	const handleSendComposerText = useCallback(
		async (text: string): Promise<void> => {
			if (isReadOnly || sendBlockedReason) return;
			await handleSendText(text, mode);
		},
		[handleSendText, isReadOnly, mode, sendBlockedReason],
	);

	useImperativeHandle(
		ref,
		() => ({
			appendToDraft: handleAppendToDraft,
			sendText: handleSendComposerText,
			focusAgentInputAfterShortcutInsertion: () =>
				isReadOnly
					? false
					: (composerShortcutInputFocusHandleRef.current?.focusAgentInputAfterShortcutInsertion() ?? false),
		}),
		[handleAppendToDraft, handleSendComposerText, isReadOnly],
	);

	const handleComposerSend = useCallback(async () => {
		if (isReadOnly || sendBlockedReason) return;
		const sent = await handleSendDraft(mode, draftImages);
		if (sent) {
			setDraftImages([]);
		}
	}, [draftImages, handleSendDraft, isReadOnly, mode, sendBlockedReason]);

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			{native && (isReadOnly || !sessionControl || originalPrompt) && (
				<div role="status" className="border-b border-border px-3 py-1 text-xs text-text-secondary">
					{native.label} · {native.detail}
				</div>
			)}
			{isReadOnly && readOnlyNotice ? (
				<div
					role="status"
					data-agent-conversation-chat-readonly-notice=""
					className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-2 px-3 py-2 text-xs text-text-secondary"
				>
					<span className="min-w-0 flex-1">{readOnlyNotice}</span>
					{readOnlyNoticeAction ? (
						<div className="flex shrink-0 items-center gap-1.5">{readOnlyNoticeAction}</div>
					) : null}
				</div>
			) : null}
			{!isReadOnly && originalPrompt ? (
				<div className="border-b border-border p-3 text-xs text-text-secondary">
					<p>未确认 {agentLabel} 对话是否已建立。请先核对本机登录与原生历史，确认原任务未执行后再重发。</p>
					{promptPreview === originalPrompt ? (
						<>
							<p className="mt-2 text-status-orange">
								若找到原线程的输入记录，仅恢复对话。否则会重新发送下面的原题，里面的操作可能再次执行。
							</p>
							<pre className="my-2 max-h-48 overflow-auto whitespace-pre-wrap">{promptPreview}</pre>
							<div className="flex gap-2">
								<Button size="sm" onClick={() => setPromptPreview(null)}>
									取消
								</Button>
								<Button
									size="sm"
									variant="primary"
									disabled={offline || isControlling}
									onClick={() => {
										setPromptPreview(null);
										void controlSession();
									}}
								>
									全新开局
								</Button>
							</div>
						</>
					) : (
						<Button
							size="sm"
							className="mt-2"
							disabled={offline || isControlling}
							onClick={() => setPromptPreview(originalPrompt)}
						>
							用原 prompt 全新开局
						</Button>
					)}
				</div>
			) : (
				!isReadOnly &&
				sessionControl && (
					<div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-xs text-text-secondary">
						<span>
							{agentLabel} · {native ? native.label : summary?.mode === "plan" ? "计划" : "对话"}
							{native && <span className="ml-2 text-text-secondary">{native.detail}</span>}
						</span>
						<Button
							size="sm"
							disabled={
								offline ||
								isControlling ||
								controls.pending ||
								(sessionControl.action === "restart" && native != null && !native.canResume)
							}
							onClick={() => void controlSession()}
							icon={
								sessionControl.action === "stop" ? (
									<Square size={12} />
								) : sessionControl.action === "restart" ? (
									<RotateCw size={13} />
								) : (
									<Play size={13} />
								)
							}
						>
							{sessionControl.action === "stop"
								? "停止任务（含侧会话）"
								: sessionControl.action === "restart"
									? isControlling
										? "正在恢复…"
										: "恢复原会话"
									: "启动任务"}
						</Button>
					</div>
				)
			)}
			{!isReadOnly &&
			summary &&
			canAgentSessionTransportBeSwitched(agentId ?? null) &&
			(!mobileControls?.isEnabled || mobileControls.upperNavigationAndToolsExpanded) ? (
				<div className="flex items-center justify-end gap-1 px-2 pt-2">
					<AgentSessionTransportSwitchButton
						workspaceId={workspaceId}
						taskId={taskId}
						agentId={agentId ?? null}
						currentSessionTransport={resolveRuntimeAgentSessionTransportFromSummary(summary)}
						iconSize={12}
						variant="ghost"
					/>
				</div>
			) : null}
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
				<div
					ref={scrollContainerRef}
					className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-x-hidden overflow-y-auto px-2 py-3"
					onScroll={handleMessageListScroll}
				>
					{hiddenOlderMessageCount > 0 ? (
						<button
							type="button"
							onClick={() => {
								const container = scrollContainerRef.current;
								if (container && pendingOlderMessageBackfillScrollHeightRef.current === null) {
									pendingOlderMessageBackfillScrollHeightRef.current = container.scrollHeight;
								}
								revealOlderMessages();
							}}
							className="mx-auto rounded px-2 py-1 text-center text-xs text-fg-muted hover:text-fg-default"
						>
							{`Show ${hiddenOlderMessageCount} earlier message${hiddenOlderMessageCount === 1 ? "" : "s"}`}
						</button>
					) : null}
					<AgentConversationTimeline
						answerStreaming={showAgentProgressIndicator}
						manualSpeechOnly={isReadOnly}
						autoReadBlocked={!isPanelVisible}
						messages={visibleMessages}
						className="space-y-2"
						reasoningLabel="Reasoning"
						taskId={taskId}
						onResolveUserDecision={
							isReadOnly
								? undefined
								: !native || !onResolveUserDecision
									? onResolveUserDecision
									: async (id, decisionId, option, answers) => {
											const result = await onResolveUserDecision(id, decisionId, option, answers);
											if (result.ok && option === "plan" && summary?.nativePlanDecisionId === decisionId)
												setFocusRevision((n) => n + 1);
											return result;
										}
						}
						userDecisionDisabledReason={decisionDisabledReason}
						resolveConversationAnchor={resolveConversationAnchor}
						onConversationAnchorClick={onConversationAnchorClick}
						turnNumberByMessageId={turnNumberByMessageId}
						renderPrimaryMessageOverlay={(message, turnNumber) => {
							const isSaveableMessage =
								(message.role === "assistant" || message.role === "user") && message.content.trim().length > 0;
							if (!canSaveMessageAsFinding || !isSaveableMessage) return null;
							return (
								<button
									type="button"
									title="Save as finding"
									aria-label="Save as finding"
									onMouseDown={handleSaveFindingButtonMouseDown}
									onClick={() => handleOpenSaveFinding(message, turnNumber)}
									className="absolute top-1 right-1 z-10 flex h-6 w-6 items-center justify-center rounded-md border border-border bg-surface-2 text-text-tertiary opacity-0 transition-opacity group-hover:opacity-100 hover:text-text-primary focus-visible:opacity-100 max-md:opacity-100"
								>
									<BookmarkPlus size={13} />
								</button>
							);
						}}
					/>
					{showAgentProgressIndicator ? <AgentConversationThinkingIndicator /> : null}
				</div>
				{!isReadOnly && showActionFooter ? (
					<div className="absolute bottom-[max(0.5rem,env(safe-area-inset-bottom))] right-[max(0.5rem,env(safe-area-inset-right))] z-20 flex flex-col items-end gap-1">
						<TaskTerminalActionsMenu
							key={JSON.stringify([workspaceId, taskId, taskColumnId, summary?.runtimeSessionIncarnationId])}
							taskId={taskId}
							taskColumnId={taskColumnId}
							onCommit={showReviewActions ? onCommit : undefined}
							onOpenPr={showReviewActions ? onOpenPr : undefined}
							isCommitLoading={isCommitLoading}
							isOpenPrLoading={isOpenPrLoading}
							onMoveToTrash={showMoveToTrash ? onMoveToTrash : undefined}
							onMoveToValidation={showMoveToValidation ? onMoveToValidation : undefined}
							isMoveToTrashLoading={isMoveToTrashLoading}
							isMoveToValidationLoading={isMoveToValidationLoading}
						/>
					</div>
				) : null}
			</div>
			{panelError ? (
				<div className="border-t border-status-red/30 bg-status-red/10 px-2 py-2 text-xs text-status-red">
					{panelError}
					{retrySnapshot && (
						<Button className="ml-2" size="sm" disabled={offline || isControlling} onClick={retrySnapshot}>
							重新核验
						</Button>
					)}
				</div>
			) : null}
			{isReadOnly && messageDraftTarget ? null : isReadOnly ? ( // 有任务卡时，宿主在下方给出仍可写草稿的输入栏。
				<div
					role="status"
					data-agent-conversation-chat-readonly=""
					className="shrink-0 border-t border-border bg-surface-1 px-3 py-2 text-xs text-text-secondary"
				>
					当前连接为只读模式，已禁用消息输入。
				</div>
			) : (
				<div className="px-2 py-3">
					{native && (
						<div className="mb-1 flex flex-wrap items-center gap-2 px-1 text-xs text-text-secondary">
							<span>{isControlling ? "正在更新会话…" : controls.pending ? "正在核验…" : native.label}</span>
							{showAgentProgressIndicator && native.live && <span>文字消息将排队</span>}
							{native.live && summary?.mode === "act" && summary.nativePlanDecisionId && (
								<span>已切换，未开始执行</span>
							)}
							{native.live &&
								summary?.mode === "act" &&
								summary.agentConversationPromptSubmissionAcceptance?.runtimeSessionIncarnationId ===
									summary.runtimeSessionIncarnationId &&
								summary.agentConversationPromptSubmissionAcceptance?.eventId?.startsWith("plan-execution-") && (
									<span>
										{summary.agentConversationPromptSubmissionAcceptance.status === "accepted"
											? "已批准 · 原生已接受执行"
											: summary.agentConversationPromptSubmissionAcceptance.status === "pending"
												? "已批准 · 等待原生接收"
												: "已批准 · 执行待核实"}
									</span>
								)}
							{summary?.agentId === "claude" && (
								<span>{summary.mode === "plan" ? "Plan" : "Act"} · 模式由 Claude SDK 控制</span>
							)}
							{controls.error && <span role="alert">{controls.error}</span>}
							{native.modal && native.live && (
								<Button
									size="sm"
									onClick={() =>
										scrollContainerRef.current
											?.querySelector<HTMLElement>("[data-pending-decision]")
											?.scrollIntoView({ block: "nearest" })
									}
								>
									查看待办
								</Button>
							)}
							{controls.canWake && (draft.trim() || draftImages.length > 0) && (
								<Button
									size="sm"
									disabled={
										recoveryUncertain ||
										!!controls.error ||
										!!externalSendBlockedReason ||
										isSending ||
										isControlling ||
										controls.pending ||
										offline ||
										!isSnapshotVerified ||
										messageDraft.conflictingText !== null
									}
									onClick={async () => {
										setIsControlling(true);
										try {
											if (!(await controls.inspect())?.canWake)
												throw new Error("恢复资格已变化，请重新检查。");
											if (await handleSendDraft(mode, draftImages, true)) setDraftImages([]);
											else setRecoveryUncertain(true);
										} catch (e) {
											notifyError(e instanceof Error ? e.message : "恢复失败，草稿已保留。");
										} finally {
											setIsControlling(false);
										}
									}}
								>
									恢复并发送
								</Button>
							)}
							<Button
								size="sm"
								variant="ghost"
								disabled={offline || isControlling || controls.pending}
								onClick={async () => {
									if (await controls.recheck()) setRecoveryUncertain(false);
								}}
							>
								重新检查
							</Button>
							{modeBlocked && !sendBlockedReason && <span>{modeBlocked}</span>}
						</div>
					)}
					<TaskMessageDraftStatus
						draft={messageDraft}
						sendBlockedReason={sendBlockedReason}
						showsSyncWarning
						className="mb-2 px-1"
					/>
					{sendBlockedReason ? (
						<p role="status" className="m-0 mb-2 px-1 text-[11px] leading-snug text-status-orange">
							{sendBlockedReason}
						</p>
					) : null}
					<AgentConversationChatComposer
						voiceTarget={messageDraftTarget}
						originalLength={messageDraft.voiceInput?.original.length}
						onVoiceChange={messageDraft.setText}
						taskId={taskId}
						shortcutInputFocusHandleRef={composerShortcutInputFocusHandleRef}
						agentEntryKeyboardFocusRequestKey={
							focusRevision
								? (agentEntryKeyboardFocusRequestKey ?? 0) + focusRevision
								: agentEntryKeyboardFocusRequestKey
						}
						draft={draft}
						onDraftChange={setDraft}
						images={draftImages}
						onImagesChange={setDraftImages}
						placeholder={composerPlaceholderText}
						mode={mode}
						onModeChange={
							native
								? (next) => {
										if (!modeBlocked) void controls.changeMode(next);
									}
								: handleModeChange
						}
						modeDisabledReason={native ? modeBlocked : null}
						showModeToggle={native ? !!canChooseMode && Boolean(summary?.mode) : showComposerModeToggle}
						canSend={canSend && sendBlockedReason === null && messageDraft.conflictingText === null}
						canEdit={canEdit && !isControlling}
						onSendAfterAgentTurn={
							sendBlockedReason === null && messageDraft.conflictingText === null
								? handleSendDraftAfterAgentTurn
								: undefined
						}
						canCancel={canCancel && !offline && !isControlling && (!native || native.live)}
						onSend={handleComposerSend}
						onCancel={handleCancelTurn}
						isSending={isSending}
						warningMessage={summary?.warningMessage ?? null}
						workspaceId={workspaceId}
						targetAgentId={summary?.agentId ?? null}
					/>
				</div>
			)}
			{saveFindingDraft && workspaceId ? (
				<SaveFindingDialog
					openingRequestIdentity={saveFindingDraft}
					workspaceId={workspaceId}
					conversationSessionTaskId={taskId}
					// 锚三元在打开那一刻解析：turn 号来自位置性映射，commit 查投影 entries；
					// 映射不到 turn / 投影不可用 → null → 对话框按 freeform 降级（绝不伪造锚）。
					anchor={resolveSaveFindingTurnAnchor({
						turnNumber: saveFindingDraft.turnNumber,
						projection: turnProjection,
					})}
					initialBodyMarkdown={saveFindingDraft.bodyMarkdown}
					existingFindings={exploratoryFindings ?? []}
					onClose={() => setSaveFindingDraft(null)}
				/>
			) : null}
		</div>
	);
});

AgentConversationChatPanel.displayName = "AgentConversationChatPanel";
