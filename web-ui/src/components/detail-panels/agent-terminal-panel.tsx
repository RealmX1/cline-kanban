import * as Popover from "@radix-ui/react-popover";
import { isRuntimeAgentSessionSummaryRenderedAsConversationPanel } from "@runtime-agent-catalog";
import { Ellipsis, Eraser, FileText, PanelBottomOpen, Square } from "lucide-react";
import { createPortal } from "react-dom";
import { AgentConversationHeldByHarnessBackgroundSessionNotice } from "@/components/detail-panels/agent-conversation-held-by-harness-background-session-notice";
import { AgentNativeConversationPersistenceRecoveryNotice } from "@/components/detail-panels/agent-native-conversation-persistence-recovery-notice";
import { AgentSessionRestartWithAdditionalStartupArgumentsDialog } from "@/components/detail-panels/agent-session-restart-with-additional-startup-arguments-dialog";
import { AgentSessionTransportSwitchButton } from "@/components/detail-panels/agent-session-transport-switch-button";
import { TaskTerminalActionsMenu } from "@/components/detail-panels/task-terminal-actions-menu";
import { PrimaryActionButtonWithAdditionalActionMenu } from "@/components/primary-action-button-with-additional-action-menu";
import "@xterm/xterm/css/xterm.css";

import {
	isNeverStartedPlaceholderTaskSessionSummary,
	isSessionInActiveTurn,
	resolveSessionFacets,
} from "@runtime-session-activity";
import {
	AlertTriangle,
	ArrowDown,
	ArrowUp,
	CaseSensitive,
	Columns2,
	Command,
	LogOut,
	Maximize2,
	Minimize2,
	PanelLeft,
	PanelTop,
	Play,
	RefreshCw,
	RotateCcw,
	ScrollText,
	Search,
	TerminalSquare,
	Unplug,
	X,
} from "lucide-react";
import type { ChangeEvent, KeyboardEvent, MutableRefObject, ReactElement, ReactNode, Ref } from "react";
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { resolveAgentIdForProviderKey } from "@/components/agent-visual";
import type { TaskSessionContextOverviewMetadata } from "@/components/detail-panels/task-session-context-anchor-header";
import { TaskSessionContextOverviewPanel } from "@/components/detail-panels/task-session-context-overview-panel";
import {
	formatTerminalContextSoloHotkeyLabel,
	formatTerminalContextSplitHotkeyLabel,
	isTerminalContextSoloToggleKeyboardEvent,
	isTerminalContextSplitToggleKeyboardEvent,
	resolveNextViewModeForContextSoloToggle,
	resolveNextViewModeForSplitToggle,
	shouldIgnoreTerminalContextSplitHotkey,
	TERMINAL_CONTEXT_SPLIT_ARIA_KEYSHORTCUTS,
} from "@/components/detail-panels/terminal-context-split-hotkey";
import { TerminalMouseWheelScrollButtons } from "@/components/detail-panels/terminal-mouse-wheel-scroll-buttons";
import { TerminalScrollToLatestButton } from "@/components/detail-panels/terminal-scroll-to-latest-button";
import { TerminalScrollbackTranscriptReaderPanel } from "@/components/detail-panels/terminal-scrollback-transcript-reader-panel";
import { TerminalVirtualKeyInputBar } from "@/components/detail-panels/terminal-virtual-key-input-bar";
import {
	TaskMessageComposer,
	type TaskMessageComposerProps,
} from "@/components/task-message-draft/task-message-composer";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { useCodexConversationPlanModeExit } from "@/hooks/use-codex-conversation-plan-mode-exit";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { useSharedMobileFocusViewCollapsibleControls } from "@/hooks/use-mobile-focus-view-collapsible-controls";
import { ResizeHandle } from "@/resize/resize-handle";
import {
	computeRatioFromSplitPointerPosition,
	MOBILE_TERMINAL_CONTEXT_COMPACT_RATIO,
	MOBILE_TERMINAL_CONTEXT_EXPANDED_RATIO,
	resolveTerminalContextSplitLayout,
	TERMINAL_CONTEXT_SPLIT_HANDLE_SIZE_PX,
	type TerminalContextSplitViewMode,
	useTerminalContextSplitPreferences,
} from "@/resize/terminal-context-split-layout";
import { useResizeDrag } from "@/resize/use-resize-drag";
import type { RuntimeTaskAgentSessionInitialization, RuntimeTaskSessionSummary } from "@/runtime/types";
import { serializeTaskMessageDraftKey } from "@/state/task-message-draft-session";
import {
	type TaskAgentSessionStartRequestInFlightPhase,
	useTaskAgentSessionStartRequestInFlightPhase,
} from "@/stores/task-agent-session-start-request-in-flight-store";
import {
	AGENT_TERMINAL_RESTART_ARIA_KEYSHORTCUTS,
	formatAgentTerminalRestartHotkeyLabel,
	isAgentTerminalRestartKeyboardEvent,
	shouldIgnoreAgentTerminalRestartHotkey,
} from "@/terminal/agent-terminal-restart-hotkey-descriptor";
import type { TerminalSearchResultState } from "@/terminal/persistent-terminal-manager";
import { wasCurrentRuntimeSessionIncarnationEndedByKanbanInactivityReclamation } from "@/terminal/stale-agent-terminal-session-automatic-resume-eligibility";
import type { StaleAgentTerminalSessionAutomaticResumePhase } from "@/terminal/stale-agent-terminal-session-automatic-resume-scheduler";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { usePersistentTerminalSession } from "@/terminal/use-persistent-terminal-session";
import { isKeyboardEventEmittedDuringImeComposition } from "@/utils/keyboard-event-ime-composition-detection";
import type { AgentInputShortcutInsertionFocusHandle } from "@/utils/keyboard-focus-handoff-to-agent-entry";
import { isMacPlatform } from "@/utils/platform";
import type { TaskAgentSessionLaunchHistoryEvidence } from "@/utils/task-agent-session-launch-history-evidence";

interface AgentTerminalSessionControls {
	clearTerminal: () => void;
	containerRef: MutableRefObject<HTMLDivElement | null>;
	hasRenderedAnyTerminalContent: boolean;
	isStopping: boolean;
	isRefreshing: boolean;
	isResyncingTerminalView: boolean;
	automaticStaleSessionResumePhase: StaleAgentTerminalSessionAutomaticResumePhase | null;
	isSearchOpen: boolean;
	isScrolledAwayFromLatest: boolean;
	lastError: string | null;
	searchOpenRequestKey: number;
	searchResults: TerminalSearchResultState;
	stopTerminal: () => Promise<void>;
	captureAgentSessionRestartForFloatingForm?: () => (arguments_: string[]) => Promise<void>;
	refreshTerminal: (additionalAgentStartupArgumentsForThisRestart?: string[]) => Promise<void>;
	adoptExistingAgentConversationAndResume: (initialization: RuntimeTaskAgentSessionInitialization) => Promise<void>;
	forceStopHarnessBackgroundSessionAndResumeHere: () => Promise<void>;
	resyncTerminalView: () => Promise<void>;
	closeTerminalSearch: () => void;
	findNextInTerminal: (query: string, options?: { caseSensitive?: boolean }) => boolean;
	findPreviousInTerminal: (query: string, options?: { caseSensitive?: boolean }) => boolean;
	openTerminalSearch: () => void;
	scrollTerminalToLatest: () => void;
	focusTerminalInputAfterShortcutInsertion: () => boolean;
	retryConnection?: () => void;
}

export type PendingMainSessionHandoverEmptyTerminalState = "in_progress" | "failed";

export interface AgentTerminalPanelProps {
	taskId: string;
	taskIncarnationCreatedAtEpochMs?: number | null;
	workspaceId: string | null;
	terminalEnabled?: boolean;
	disableTerminalInput?: boolean;
	messageComposer?: TaskMessageComposerProps | null;
	summary: RuntimeTaskSessionSummary | null;
	onSummary?: (summary: RuntimeTaskSessionSummary) => void;
	onCommit?: () => void;
	onOpenPr?: () => void;
	isCommitLoading?: boolean;
	isOpenPrLoading?: boolean;
	taskColumnId?: string;
	isTaskShelved?: boolean;
	onMoveToTrash?: () => void;
	isMoveToTrashLoading?: boolean;
	onMoveToValidation?: () => void;
	isMoveToValidationLoading?: boolean;
	onCancelAutomaticAction?: () => void;
	cancelAutomaticActionLabel?: string | null;
	showMoveToTrash?: boolean;
	showMoveToValidation?: boolean;
	showPendingTaskActions?: boolean;
	showSessionToolbar?: boolean;
	headerInformationContent?: ReactNode;
	narrowMobileInformationContent?: ReactNode;
	mobileHeaderToolbarElement?: HTMLElement | null;
	onClose?: () => void;
	autoFocus?: boolean;
	// 由详情视图递增的「把键盘焦点接过去」请求信号，透传给终端会话；key 不变就不重复抢焦。
	agentEntryKeyboardFocusRequestKey?: number;
	shortcutInputFocusHandleRef?: Ref<AgentInputShortcutInsertionFocusHandle>;
	// 渲染本面板的视图是不是「相邻卡片导航热键（alt+↑/↓）的接管者」。只有详情视图注册了那两条
	// useHotkeys，所以也只有它该传 true；首页底部 shell 终端不传，alt+↑/↓
	// 在那里照常发给 agent，而不是被吞进两不管地带。
	isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView?: boolean;
	minimalHeaderTitle?: string;
	minimalHeaderSubtitle?: string | null;
	// 这张卡的主 agent 会话以前有没有真正启动过（三值证据，见 task-agent-session-launch-history-evidence.ts）。
	// 只有能拿到卡片的宿主（详情视图的主会话面板）才传；不传 = 本面板不承载这个问题，空态沿用「会话随运行时
	// 没了」的旧解释。占位 summary + 空终端时：never_launched → 「还没启动」+ 启动（带原 prompt）；
	// launch_history_unknown → 如实说不知道，把「启动」与「续跑」都摆出来；launched_before → 旧解释 + 续跑。
	taskAgentSessionLaunchHistoryEvidence?: TaskAgentSessionLaunchHistoryEvidence;
	pendingMainSessionHandoverTargetState?: PendingMainSessionHandoverEmptyTerminalState | null;
	onStartTaskAgentSessionWithTaskPrompt?: () => void;
	panelBackgroundColor?: string;
	terminalBackgroundColor?: string;
	cursorColor?: string;
	isVisible?: boolean;
	// 手机页签只隐藏面板；滚轮交互单独禁用，避免触发终端卸载、尺寸清除与用户打开信号。
	isMouseWheelScrollInteractionEnabled?: boolean;
	// 允许宿主在终端不可见或被全屏前景层/Git 历史/Task Lookup 遮挡时禁用重启快捷键。
	isRestartHotkeyEnabled?: boolean;
	onConnectionReady?: (taskId: string) => void;
	agentCommand?: string | null;
	onSendAgentCommand?: () => void;
	isExpanded?: boolean;
	onToggleExpand?: () => void;
	// 「对话从未建立」时的「用原 prompt 全新开局」（见 agent-native-conversation-persistence-recovery-notice.tsx）。
	// 只有能拿到卡片的宿主（卡片详情）才传；不传就不显示这条出路。
	originalTaskPromptForFreshStart?: string | null;
	onStartFreshAgentSessionWithOriginalTaskPrompt?: () => Promise<void>;
	// 任务元信息（标题、独立概况、原始 Prompt、侧会话标识），供终端内联对开对照面板顶部任务锚点卡展示。
	taskOverview?: TaskSessionContextOverviewMetadata | null;
}

// 读 facet 真相源（turnOwner/liveness），不再读 legacy `state`；标签文案与旧 state 映射逐项等价
// （agent⟺running、user+interrupted⟺interrupted、user+failed⟺failed、user 其余⟺awaiting_review、null⟺idle）。
// 活体中断按 userTurnKind 单独展示；其余 awaiting_review 的 live/exited 沿用同一待审标签。
export function describeState(summary: RuntimeTaskSessionSummary | null): string {
	if (!summary) {
		return "No session yet";
	}
	const facets = resolveSessionFacets(summary);
	if (facets.turnOwner === "agent") {
		return "Running";
	}
	if (facets.turnOwner === "user") {
		// 本轮已中断与 PTY 是否退出是两个事实；活体中断仍可继续输入。
		if (facets.liveness === "live" && facets.userTurnKind === "interrupted") {
			return "已中断";
		}
		if (facets.liveness === "interrupted") {
			return "Interrupted";
		}
		if (facets.liveness === "failed") {
			return "Failed";
		}
		return "Ready for review";
	}
	return "Idle";
}

type StatusTagStyle = "neutral" | "success" | "warning" | "danger";

// 同 describeState：读 facet 真相源；活体中断沿用中断标签的 danger 样式，其余映射保持原样。
export function getStateTagStyle(summary: RuntimeTaskSessionSummary | null): StatusTagStyle {
	if (!summary) {
		return "neutral";
	}
	const facets = resolveSessionFacets(summary);
	if (facets.turnOwner === "agent") {
		return "success";
	}
	if (facets.turnOwner === "user") {
		if (facets.liveness === "live" && facets.userTurnKind === "interrupted") {
			return "danger";
		}
		return facets.liveness === "interrupted" || facets.liveness === "failed" ? "danger" : "warning";
	}
	return "neutral";
}

const statusTagColors: Record<StatusTagStyle, string> = {
	neutral: "bg-surface-3 text-text-secondary",
	success: "bg-status-green/15 text-status-green",
	warning: "bg-status-orange/15 text-status-orange",
	danger: "bg-status-red/15 text-status-red",
};

// 终端一片空白时的可解释空态。
//
// 这块 UI 存在的直接原因：会话在首轮结束前被系统重启 / 本地 redeploy 打断后，新运行时既没有快照可发、
// 也不会再有输出，用户拿到的是一块**纯白无字**的 div —— 分不清是加载慢、是坏了、还是该做点什么。
// 契约层早就要求把回收结果讲给用户听（api-contract 的 agentSessionRuntimeReclamationOutcome 注释：
// 「用户重进任务时必须看到明确说明，而不是一个空终端让人误以为只是加载慢」），但前端一直没实现。
//
// 但「空终端 + 没有活跃回合」不只有「随运行时没了」这一种来历。一张刚进 In Progress 的新卡在整个启动窗口里
// 也长这样（高负载下实测 20s～56s），此前一律被说成「随上一个运行时没了」，还递出一个续跑式重启按钮——
// 在启动窗口里点它会和真正的启动抢同一把 per-task 闸门，把一次慢启动变成真失败。所以先分清来历，
// 再决定说什么、给什么动作。判定顺序即优先级：
//   1. 本标签页的启动请求还在路上 → 正在启动，不给任何会干扰启动的动作；
//   1b. 打开任务时的陈旧会话自动续跑正在进行 → 说明正在续跑，同样不给会和它抢 per-task 闸门的动作；
//   2. 会话以 spawn/准备失败告终（liveness=failed）→ 启动失败（原因由服务端写进终端，到了就会盖掉本空态）；
//   3. 被回收（reclamation outcome）→ 说明回收原因；
//   4. summary 仍是占位、且宿主有正面证据「这张卡从没启动过」（任务 worktree 不存在）→ 尚未启动，
//      动作是「启动」而不是续跑；
//   5. summary 仍是占位、宿主说不清有没有启动过（卡片缺启动记录但 worktree 在）→ 如实说不知道，
//      「启动」与「续跑」都给：把未知压成任何一边都会在另一边造成实伤（重发 prompt 起新对话 / 空 prompt 续跑）；
//   6. 其余 → 确有启动史、会话随运行时没了（原解释）。
type EmptyTerminalSessionCause =
	| { kind: "agent_session_start_request_in_flight"; phase: TaskAgentSessionStartRequestInFlightPhase }
	| { kind: "agent_session_automatic_resume_in_flight" }
	| { kind: "agent_session_failed_to_start" }
	| {
			kind: "agent_session_reclaimed";
			reclamationTrigger: NonNullable<
				RuntimeTaskSessionSummary["agentSessionRuntimeReclamationOutcome"]
			>["reclamationTrigger"];
	  }
	| { kind: "agent_session_awaiting_main_session_handover"; state: PendingMainSessionHandoverEmptyTerminalState }
	| { kind: "agent_session_never_launched" }
	| { kind: "agent_session_not_running_with_unknown_launch_history" }
	| { kind: "agent_session_ended_with_previous_runtime" };

export function classifyEmptyTerminalSessionCause({
	summary,
	startRequestInFlightPhase,
	taskAgentSessionLaunchHistoryEvidence,
	automaticStaleSessionResumePhase = null,
	pendingMainSessionHandoverTargetState = null,
}: {
	summary: RuntimeTaskSessionSummary | null;
	startRequestInFlightPhase: TaskAgentSessionStartRequestInFlightPhase | null;
	taskAgentSessionLaunchHistoryEvidence: TaskAgentSessionLaunchHistoryEvidence | undefined;
	automaticStaleSessionResumePhase?: StaleAgentTerminalSessionAutomaticResumePhase | null;
	pendingMainSessionHandoverTargetState?: PendingMainSessionHandoverEmptyTerminalState | null;
}): EmptyTerminalSessionCause {
	if (startRequestInFlightPhase !== null) {
		return { kind: "agent_session_start_request_in_flight", phase: startRequestInFlightPhase };
	}
	if (summary && resolveSessionFacets(summary).liveness === "failed") {
		return { kind: "agent_session_failed_to_start" };
	}
	const hasLaunchedAgentProcess = summary !== null && (summary.startedAt !== null || summary.pid !== null);
	if (pendingMainSessionHandoverTargetState != null && !hasLaunchedAgentProcess) {
		return {
			kind: "agent_session_awaiting_main_session_handover",
			state: pendingMainSessionHandoverTargetState,
		};
	}
	if (automaticStaleSessionResumePhase !== null) {
		return { kind: "agent_session_automatic_resume_in_flight" };
	}
	const reclamationOutcome = summary?.agentSessionRuntimeReclamationOutcome;
	if (reclamationOutcome) {
		return { kind: "agent_session_reclaimed", reclamationTrigger: reclamationOutcome.reclamationTrigger };
	}
	const isSummaryNeverStartedPlaceholder = summary === null || isNeverStartedPlaceholderTaskSessionSummary(summary);
	if (isSummaryNeverStartedPlaceholder && taskAgentSessionLaunchHistoryEvidence === "never_launched") {
		return { kind: "agent_session_never_launched" };
	}
	if (isSummaryNeverStartedPlaceholder && taskAgentSessionLaunchHistoryEvidence === "launch_history_unknown") {
		return { kind: "agent_session_not_running_with_unknown_launch_history" };
	}
	return { kind: "agent_session_ended_with_previous_runtime" };
}

function describeEmptyTerminalSessionCause(cause: EmptyTerminalSessionCause): {
	headline: string;
	detail: string;
} {
	switch (cause.kind) {
		case "agent_session_start_request_in_flight":
			return {
				headline:
					cause.phase === "preparing_task_worktree"
						? "Preparing the task worktree…"
						: "Launching the agent session…",
				detail: "This can take a while when the machine is under heavy load. The agent's output will appear here.",
			};
		case "agent_session_automatic_resume_in_flight":
			return {
				headline: "Resuming the previous conversation…",
				detail:
					"This task's agent session had stopped — reclaimed after sitting idle, or ended with the previous runtime. " +
					"Kanban is resuming its conversation from disk in the same worktree.",
			};
		case "agent_session_failed_to_start":
			return {
				headline: "This agent session failed to start.",
				detail: "Restarting launches it again in the same worktree.",
			};
		case "agent_session_reclaimed":
			return {
				headline:
					cause.reclamationTrigger === "park_abandoned"
						? "This session was reclaimed after waiting too long on dispatched background work."
						: "This session was reclaimed after sitting idle past its retention window.",
				detail: "Its conversation is still on disk. Restarting resumes it in the same worktree.",
			};
		case "agent_session_awaiting_main_session_handover":
			return cause.state === "failed"
				? {
						headline: "主会话交接暂未完成。",
						detail: "接任会话尚未启动。请在会话面板查看交接状态并重试交接。",
					}
				: {
						headline: "正在等待主会话交接启动新会话…",
						detail: "接任会话启动完成后会自动显示在这里，无需手动重启。",
					};
		case "agent_session_never_launched":
			return {
				headline: "This task's agent session hasn't started.",
				detail: "Starting it sets up the worktree if needed and sends the task prompt to the agent.",
			};
		case "agent_session_not_running_with_unknown_launch_history":
			return {
				headline: "This task's agent session isn't running.",
				detail:
					"If it never started, Start sends the task prompt to a new agent session. " +
					"If it ran before, Restart resumes its previous conversation from disk instead.",
			};
		case "agent_session_ended_with_previous_runtime":
			return {
				headline: "This session is no longer running.",
				detail:
					"It most likely ended with the previous runtime — a machine restart or a local redeploy. " +
					"Its conversation is still on disk. Restarting resumes it in the same worktree.",
			};
	}
}

// 进程已退、屏幕上还留着旧输出时的那条横幅。被 Kanban 空闲回收结束的会话不是「到此为止」：打开任务就会
// 自动续跑（见 stale-agent-terminal-session-automatic-resume-eligibility.ts），措辞要说清这一点。
// 判据直接复用资格模块的同一个函数：回收失败 / 演练记录不触发自动续跑，横幅也就不能承诺。
function describeTerminalStreamClosedBanner(summary: RuntimeTaskSessionSummary | null): string {
	if (summary && wasCurrentRuntimeSessionIncarnationEndedByKanbanInactivityReclamation(summary)) {
		return "This session was reclaimed after sitting idle. It resumes when you open the task; Restart resumes it now.";
	}
	return "Terminal stream closed — the agent process has exited. The output above is final.";
}

function AgentTerminalEmptySessionRecoveryNotice({
	cause,
	canRefresh,
	isRefreshing,
	onRefreshTerminal,
	onStartTaskAgentSessionWithTaskPrompt,
}: {
	cause: EmptyTerminalSessionCause;
	canRefresh: boolean;
	isRefreshing: boolean;
	onRefreshTerminal: () => Promise<void>;
	onStartTaskAgentSessionWithTaskPrompt: (() => void) | undefined;
}): ReactElement {
	const { headline, detail } = describeEmptyTerminalSessionCause(cause);
	const icon =
		cause.kind === "agent_session_start_request_in_flight" ||
		cause.kind === "agent_session_automatic_resume_in_flight" ||
		(cause.kind === "agent_session_awaiting_main_session_handover" && cause.state === "in_progress") ? (
			<Spinner size={18} />
		) : cause.kind === "agent_session_failed_to_start" ||
			(cause.kind === "agent_session_awaiting_main_session_handover" && cause.state === "failed") ? (
			<AlertTriangle size={18} className="text-status-red" />
		) : (
			<Unplug size={18} className="text-text-secondary" />
		);
	// 「启动」= 走正常启动、把卡片上的原 prompt 发给一段新对话；「续跑」= 对磁盘上的旧对话 --continue、空 prompt。
	// 启动请求或自动续跑在路上时两者都不给（都会和它抢 per-task 闸门）；从没启动过只给启动（没有旧对话可续）；
	// 说不清时两者都给；其余只给续跑。
	const offersStartWithTaskPrompt =
		(cause.kind === "agent_session_never_launched" ||
			cause.kind === "agent_session_not_running_with_unknown_launch_history") &&
		onStartTaskAgentSessionWithTaskPrompt !== undefined;
	const offersResumeOfPreviousConversation =
		cause.kind !== "agent_session_start_request_in_flight" &&
		cause.kind !== "agent_session_automatic_resume_in_flight" &&
		cause.kind !== "agent_session_awaiting_main_session_handover" &&
		cause.kind !== "agent_session_never_launched" &&
		canRefresh;
	return (
		<div className="flex max-w-md select-none flex-col items-center gap-3 rounded-md border border-border-subtle bg-surface-2 p-5 text-center">
			{icon}
			<div className="text-[13px] font-medium text-text-primary">{headline}</div>
			<div className="text-[12px] leading-relaxed text-text-secondary">{detail}</div>
			{offersStartWithTaskPrompt || offersResumeOfPreviousConversation ? (
				<div className="flex flex-wrap items-center justify-center gap-2">
					{offersStartWithTaskPrompt ? (
						<Button size="sm" variant="primary" onClick={onStartTaskAgentSessionWithTaskPrompt}>
							<Play size={12} />
							<span className="ml-1.5">Start agent session</span>
						</Button>
					) : null}
					{offersResumeOfPreviousConversation ? (
						<Button
							size="sm"
							variant="default"
							disabled={isRefreshing}
							onClick={() => {
								void onRefreshTerminal();
							}}
						>
							{isRefreshing ? <Spinner size={12} /> : <RotateCcw size={12} />}
							<span className="ml-1.5">Restart terminal session</span>
						</Button>
					) : null}
				</div>
			) : null}
		</div>
	);
}

// 工具条上那两个长得很像、语义却天差地别的按钮，拆成独立组件供三套头部按布局组合。
//
// 两个动作的分工：
// - Resync：只把画面从服务端 mirror 重画一遍，**不碰 agent 进程**。TUI 冻住绝大多数时候坏的是 viewer 这条
//   通路，不是 agent，所以它排在前面，是「屏幕不动了」的第一顺位解法。
// - Restart：杀掉 agent 进程再从磁盘 transcript 续跑。它会丢掉当前这一轮（还没落盘），所以在活跃回合里
//   先弹确认。Focus View 里它移出「…」更多菜单直接暴露在工具栏上，并共享同一快捷键与确认弹窗生命周期。
function TerminalViewResyncButton({
	isResyncingTerminalView,
	onResyncTerminalView,
	iconSize,
	variant,
}: {
	isResyncingTerminalView: boolean;
	onResyncTerminalView: () => Promise<void>;
	iconSize: number;
	variant: "default" | "ghost";
}): ReactElement {
	return (
		/* 门控**刻意**与重启按钮不同：resync 不需要看板卡片、不调 tRPC、纯 WebSocket，所以合成 shell
		   会话（__home_ / __detail_terminal__）同样能用——那边一样会遇到「屏幕冻住」。 */
		<Tooltip side="top" content="Resync the terminal view from the server (does not touch the agent process)">
			<Button
				icon={isResyncingTerminalView ? <Spinner size={iconSize} /> : <RefreshCw size={iconSize} />}
				variant={variant}
				size="sm"
				onClick={() => {
					void onResyncTerminalView();
				}}
				disabled={isResyncingTerminalView}
				aria-label="Resync terminal view"
			/>
		</Tooltip>
	);
}

function AgentSessionRestartButton({
	supportsAdditionalStartupArgumentsForRestart,
	canRestartAgentSession,
	isRestartingAgentSession,
	onRequestQuickRestart,
	onOpenRestartWithArguments,
	iconSize,
	variant,
	buttonClassName,
	enforceCoarsePointerMinimumTouchTarget = true,
	touchAdditionalActionTrigger = "separate_menu_button",
}: {
	supportsAdditionalStartupArgumentsForRestart: boolean;
	canRestartAgentSession: boolean;
	isRestartingAgentSession: boolean;
	onRequestQuickRestart: () => void;
	onOpenRestartWithArguments: () => void;
	iconSize: number;
	variant: "default" | "ghost";
	buttonClassName?: string;
	enforceCoarsePointerMinimumTouchTarget?: boolean;
	touchAdditionalActionTrigger?: "separate_menu_button" | "long_press_primary_button";
}): ReactElement {
	const [isAdditionalRestartActionMenuOpen, setIsAdditionalRestartActionMenuOpen] = useState(false);
	const restartHotkeyLabel = formatAgentTerminalRestartHotkeyLabel();
	if (supportsAdditionalStartupArgumentsForRestart) {
		return (
			<PrimaryActionButtonWithAdditionalActionMenu
				open={isAdditionalRestartActionMenuOpen}
				onOpenChange={setIsAdditionalRestartActionMenuOpen}
				icon={isRestartingAgentSession ? <Spinner size={iconSize} /> : <RotateCcw size={iconSize} />}
				variant={variant}
				size="sm"
				buttonClassName={buttonClassName}
				enforceCoarsePointerMinimumTouchTarget={enforceCoarsePointerMinimumTouchTarget}
				primaryLabel="快捷重启"
				primaryTooltipContent={`快捷重启 (${restartHotkeyLabel})`}
				primaryAccessibleLabel="Restart agent session"
				primaryAriaKeyShortcuts={AGENT_TERMINAL_RESTART_ARIA_KEYSHORTCUTS}
				onPrimaryAction={onRequestQuickRestart}
				additionalAction={{
					label: "带参数重启…",
					onSelect: onOpenRestartWithArguments,
				}}
				disabled={!canRestartAgentSession || isRestartingAgentSession}
				touchAdditionalActionTrigger={touchAdditionalActionTrigger}
			/>
		);
	}
	return (
		<Tooltip
			side="top"
			content={`Restart this agent session (${restartHotkeyLabel}) — kills the agent process and resumes it from its transcript`}
		>
			<Button
				icon={isRestartingAgentSession ? <Spinner size={iconSize} /> : <RotateCcw size={iconSize} />}
				variant={variant}
				size="sm"
				className={buttonClassName}
				onClick={onRequestQuickRestart}
				disabled={!canRestartAgentSession || isRestartingAgentSession}
				aria-label="Restart agent session"
				aria-keyshortcuts={AGENT_TERMINAL_RESTART_ARIA_KEYSHORTCUTS}
			/>
		</Tooltip>
	);
}

// Mirror the backend stall probe threshold (src/terminal/session-manager.ts).
// We don't take an action — just surface the dwell time so users can decide.
const STALL_HINT_THRESHOLD_MS = 45_000;
const STALL_HINT_TICK_MS = 5_000;

function useStallElapsedMs(summary: RuntimeTaskSessionSummary | null): number | null {
	const [now, setNow] = useState<number>(() => Date.now());
	// 门控由 legacy `state==="running"` 翻为 facet `turnOwner==="agent"`（二者等价）；stall 仅在 agent 回合计时。
	const isAgentTurn = summary ? resolveSessionFacets(summary).turnOwner === "agent" : false;
	useEffect(() => {
		if (!isAgentTurn) {
			return;
		}
		const timer = window.setInterval(() => {
			setNow(Date.now());
		}, STALL_HINT_TICK_MS);
		return () => {
			window.clearInterval(timer);
		};
	}, [isAgentTurn]);
	if (!isAgentTurn || !summary) {
		return null;
	}
	const baseline = summary.lastOutputAt ?? summary.startedAt;
	if (!baseline) {
		return null;
	}
	const elapsed = now - baseline;
	return elapsed >= STALL_HINT_THRESHOLD_MS ? elapsed : null;
}

function formatSearchResultLabel(query: string, results: TerminalSearchResultState): string {
	if (!query.trim()) {
		return "";
	}
	if (results.resultCount === 0) {
		return "No results";
	}
	if (results.resultIndex < 0) {
		return `${results.resultCount}+`;
	}
	return `${results.resultIndex + 1}/${results.resultCount}`;
}

function isTerminalFindShortcut(event: KeyboardEvent<HTMLInputElement>): boolean {
	const isFindModifier = isMacPlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
	return isFindModifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f";
}

/**
 * 「阅读模式」开关。桌面与移动端共用同一个入口 —— 长 transcript 在宽屏上同样值得用可选中、
 * 可按屏宽重排的文档视图来读，而不是只在小屏才有价值。
 */
function TerminalTranscriptReaderToggleButton({
	isOpen,
	onToggle,
	iconSize,
	variant,
}: {
	isOpen: boolean;
	onToggle: () => void;
	iconSize: number;
	variant: "default" | "ghost";
}): ReactElement {
	return (
		<Tooltip side="top" content={isOpen ? "返回实时终端" : "以文档阅读会话记录"}>
			<Button
				icon={isOpen ? <TerminalSquare size={iconSize} /> : <ScrollText size={iconSize} />}
				variant={isOpen ? "primary" : variant}
				size="sm"
				onClick={onToggle}
				aria-label={isOpen ? "返回实时终端" : "以文档阅读会话记录"}
				aria-pressed={isOpen}
			/>
		</Tooltip>
	);
}

/**
 * 终端内联三态对开对照一级入口：在 terminal_only ↔ split 间快速切换（context_only 时恢复 split）。
 * 与宿主级全屏（isExpanded）严格正交，仅在当前 AgentTerminalPanel 边界内展开任务意图与缩略对照。
 */
function TerminalContextSplitToggleButton({
	viewMode,
	onToggleSplit,
	iconSize,
	variant,
	buttonClassName,
}: {
	viewMode: TerminalContextSplitViewMode;
	onToggleSplit: () => void;
	iconSize: number;
	variant: "default" | "ghost";
	buttonClassName?: string;
}): ReactElement {
	const splitShortcutLabel = formatTerminalContextSplitHotkeyLabel();
	const soloShortcutLabel = formatTerminalContextSoloHotkeyLabel();
	const isActive = viewMode !== "terminal_only";
	const ariaLabel =
		viewMode === "split"
			? "收起对开对照，返回仅终端"
			: viewMode === "context_only"
				? "恢复终端与摘要对开对照"
				: "展开任务意图与终端对开对照";
	const tooltipText =
		viewMode === "split"
			? `收起对开对照（${splitShortcutLabel}） · 仅看摘要（${soloShortcutLabel}）`
			: viewMode === "context_only"
				? `恢复终端与摘要对开对照（${splitShortcutLabel}）`
				: `展开任务意图缩略与终端对开对照（${splitShortcutLabel}）`;

	return (
		<Tooltip side="top" content={tooltipText}>
			<Button
				icon={<Columns2 size={iconSize} />}
				variant={isActive ? "primary" : variant}
				size="sm"
				onClick={onToggleSplit}
				aria-label={ariaLabel}
				aria-pressed={isActive}
				aria-keyshortcuts={TERMINAL_CONTEXT_SPLIT_ARIA_KEYSHORTCUTS}
				data-terminal-context-split-toggle=""
				className={buttonClassName}
			/>
		</Tooltip>
	);
}

function TerminalSearchBar({
	isOpen,
	openRequestKey,
	results,
	onClose,
	onNext,
	onPrevious,
}: {
	isOpen: boolean;
	openRequestKey: number;
	results: TerminalSearchResultState;
	onClose: () => void;
	onNext: (query: string, options?: { caseSensitive?: boolean }) => boolean;
	onPrevious: (query: string, options?: { caseSensitive?: boolean }) => boolean;
}): ReactElement | null {
	const inputRef = useRef<HTMLInputElement | null>(null);
	const [query, setQuery] = useState("");
	const [caseSensitive, setCaseSensitive] = useState(false);
	const trimmedQuery = query.trim();
	const resultLabel = formatSearchResultLabel(query, results);
	const hasQuery = trimmedQuery.length > 0;

	useEffect(() => {
		if (!isOpen) {
			return;
		}
		window.requestAnimationFrame(() => {
			inputRef.current?.focus();
			inputRef.current?.select();
		});
	}, [isOpen, openRequestKey]);

	useEffect(() => {
		if (!isOpen) {
			return;
		}
		onNext(query, { caseSensitive });
	}, [caseSensitive, isOpen, onNext, query]);

	if (!isOpen) {
		return null;
	}

	const handleQueryChange = (event: ChangeEvent<HTMLInputElement>) => {
		const nextQuery = event.target.value;
		setQuery(nextQuery);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		// 输入法组字期间，按键属于输入法本身（上屏字符原文、翻候选页、取消组字），处理器必须整体让开。
		if (isKeyboardEventEmittedDuringImeComposition(event)) {
			return;
		}
		if (isTerminalFindShortcut(event)) {
			event.preventDefault();
			event.stopPropagation();
			inputRef.current?.focus();
			inputRef.current?.select();
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onClose();
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
			if (event.shiftKey) {
				onPrevious(query, { caseSensitive });
				return;
			}
			onNext(query, { caseSensitive });
		}
	};

	return (
		<div className="flex h-9 shrink-0 items-center gap-1 border-b border-border bg-surface-1 px-2">
			<Search size={14} className="shrink-0 text-text-tertiary" />
			<input
				ref={inputRef}
				value={query}
				onChange={handleQueryChange}
				onKeyDown={handleKeyDown}
				placeholder="Find in terminal"
				className="h-7 min-w-0 flex-1 rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary outline-none placeholder:text-text-tertiary focus:border-border-focus"
				aria-label="Find in terminal"
			/>
			<span className="w-16 shrink-0 text-right text-[11px] text-text-secondary" aria-live="polite">
				{resultLabel}
			</span>
			<Tooltip content="Match case">
				<Button
					icon={<CaseSensitive size={14} />}
					variant="ghost"
					size="sm"
					className={cn(caseSensitive && "bg-surface-3 text-text-primary")}
					onClick={() => {
						setCaseSensitive((current) => !current);
					}}
					aria-label="Match case"
					aria-pressed={caseSensitive}
				/>
			</Tooltip>
			<Tooltip content="Previous match">
				<Button
					icon={<ArrowUp size={14} />}
					variant="ghost"
					size="sm"
					onClick={() => onPrevious(query, { caseSensitive })}
					disabled={!hasQuery}
					aria-label="Previous match"
				/>
			</Tooltip>
			<Tooltip content="Next match">
				<Button
					icon={<ArrowDown size={14} />}
					variant="ghost"
					size="sm"
					onClick={() => onNext(query, { caseSensitive })}
					disabled={!hasQuery}
					aria-label="Next match"
				/>
			</Tooltip>
			<Tooltip content="Close search">
				<Button icon={<X size={14} />} variant="ghost" size="sm" onClick={onClose} aria-label="Close search" />
			</Tooltip>
		</div>
	);
}

function AgentTerminalPanelLayout({
	messageComposer,
	composerCollapseRef,
	taskId,
	taskIncarnationCreatedAtEpochMs = null,
	workspaceId,
	summary,
	onSummary: _onSummary,
	onCommit,
	onOpenPr,
	isCommitLoading = false,
	isOpenPrLoading = false,
	taskColumnId = "in_progress",
	isTaskShelved = false,
	onMoveToTrash,
	isMoveToTrashLoading = false,
	onMoveToValidation,
	isMoveToValidationLoading = false,
	onCancelAutomaticAction,
	cancelAutomaticActionLabel,
	showMoveToTrash,
	showMoveToValidation,
	showPendingTaskActions,
	showSessionToolbar = true,
	headerInformationContent,
	narrowMobileInformationContent,
	mobileHeaderToolbarElement,
	onClose,
	autoFocus: _autoFocus = false,
	agentEntryKeyboardFocusRequestKey: _agentEntryKeyboardFocusRequestKey,
	shortcutInputFocusHandleRef,
	isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView:
		_isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView = false,
	minimalHeaderTitle = "Terminal",
	minimalHeaderSubtitle = null,
	taskAgentSessionLaunchHistoryEvidence,
	pendingMainSessionHandoverTargetState = null,
	onStartTaskAgentSessionWithTaskPrompt,
	panelBackgroundColor = "var(--color-surface-1)",
	terminalBackgroundColor = "var(--color-surface-1)",
	cursorColor: _cursorColor = "var(--color-text-primary)",
	isVisible = true,
	terminalEnabled = true,
	disableTerminalInput = false,
	isMouseWheelScrollInteractionEnabled = true,
	isRestartHotkeyEnabled = true,
	onConnectionReady: _onConnectionReady,
	agentCommand,
	onSendAgentCommand,
	isExpanded = false,
	onToggleExpand,
	originalTaskPromptForFreshStart = null,
	onStartFreshAgentSessionWithOriginalTaskPrompt,
	taskOverview = null,
	sessionControls,
}: AgentTerminalPanelProps & {
	sessionControls: AgentTerminalSessionControls;
	composerCollapseRef: MutableRefObject<(() => void) | null>;
}): ReactElement {
	// 仅摘要模式会卸载浮层。收起选择归当前任务视图，切换阅读模式保留，切卡后清掉。
	const composerTaskKey = messageComposer
		? JSON.stringify([workspaceId, messageComposer.target.taskId, messageComposer.target.taskCreatedAtEpochMs])
		: null;
	const [collapsedComposerTaskKey, setCollapsedComposerTaskKey] = useState<string | null>(null);
	if (collapsedComposerTaskKey !== null && collapsedComposerTaskKey !== composerTaskKey) {
		setCollapsedComposerTaskKey(null);
	}
	const [voiceBusy, setVoiceBusy] = useState(false);
	const revealTerminalInput = useCallback(() => {
		if (!voiceBusy) setCollapsedComposerTaskKey(composerTaskKey);
	}, [composerTaskKey, voiceBusy]);
	useImperativeHandle(composerCollapseRef, () => revealTerminalInput, [revealTerminalInput]);
	const {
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
		clearTerminal,
		closeTerminalSearch,
		findNextInTerminal,
		findPreviousInTerminal,
		openTerminalSearch,
		refreshTerminal,
		captureAgentSessionRestartForFloatingForm,
		adoptExistingAgentConversationAndResume,
		forceStopHarnessBackgroundSessionAndResumeHere,
		resyncTerminalView,
		scrollTerminalToLatest,
		focusTerminalInputAfterShortcutInsertion,
		retryConnection,
		stopTerminal,
		isScrolledAwayFromLatest,
	} = sessionControls;
	// canStop 由 legacy `state∈{running,awaiting_review}` 翻为 facet 活跃回合判据（isSessionInActiveTurn 与之等价）。
	const sessionFacets = summary ? resolveSessionFacets(summary) : null;
	const canStop = sessionFacets ? isSessionInActiveTurn(sessionFacets) : false;
	// channel B（distinction ②）：终端 agent 进程已退、任务仍等你审 → liveness==="exited"。面板顶端给一条
	// muted 提示，解释「终端为何不再更新/冻结」。Cline SDK 在进程内运行、恒 live，永不进此分支。
	const isStreamClosed = sessionFacets?.liveness === "exited";
	const isSyntheticHomeSession = taskId.startsWith("__home_");
	// 合成 shell 终端（home / detail shell）不是 agent TUI，不需要代按 Ctrl+C / 方向键 / double-ESC。
	const isSyntheticShellSession = isSyntheticHomeSession || taskId.startsWith("__detail_terminal__:");
	// detail shell 同样不是 agent 会话，「重启 agent 会话」对它没有意义（服务端也会以「找不到卡片」拒绝）。
	// 只挡重启：旁边那个「重新同步画面」纯走 WebSocket、不需要卡片，合成 shell 冻住时照样要能救。
	const showRefreshButton = !isSyntheticShellSession;
	// **不**要求 summary.agentId 已知。渲染到这个面板本身就已经由 card-detail-view 判定过「这是个 PTY
	// agent 会话」，而 agentId 恰恰是硬中断后最容易丢的字段——一旦把「不知道用的哪个 agent」当成禁用理由，
	// 用户拿到的就是一个既全白、又点不动的面板，也就是这个按钮本该解决的那个故障本身。
	// 只在这条会话**确实跑在非 PTY 通道**上时才禁用；与服务端 refreshTaskTerminal 的判据对齐。
	// 判据读会话盖的通道章而不是 agentId：omp 有 TUI / ACP 两条通道，agentId 版谓词只认得它的
	// catalog 默认，会把一条 ACP 会话当成可刷新的 PTY 会话。summary 缺席（会话已经没了）时按
	// 「不知道 ⇒ 不禁用」放行，正是这个按钮存在的场景。
	// 本标签页对这张卡的启动请求还在路上（建 worktree / 启动 RPC）。此时「重启 agent 会话」会和这次启动抢
	// 同一把 per-task 闸门：refresh 先进闸就把原 prompt 折叠掉永不送达，启动先进闸就被 refresh 当场杀掉。
	const startRequestInFlightPhase = useTaskAgentSessionStartRequestInFlightPhase(workspaceId, taskId);
	// 同理，打开任务时的陈旧会话自动续跑在路上（等停留时长 / 请求在途）时也不给重启：日志里有过续跑 6 秒后
	// 用户点重启、把刚起的进程杀掉重来的实例——那几秒里屏幕上没有任何迹象表明续跑已经在路上。
	const isAutomaticStaleSessionResumeInProgress = automaticStaleSessionResumePhase !== null;
	const [restartResponseWaitElapsedSeconds, setRestartResponseWaitElapsedSeconds] = useState(0);
	useEffect(() => {
		setRestartResponseWaitElapsedSeconds(0);
		if (!isRefreshing) return;
		const restartRequestedAt = Date.now();
		const timer = window.setInterval(() => {
			setRestartResponseWaitElapsedSeconds(Math.floor((Date.now() - restartRequestedAt) / 1_000));
		}, 1_000);
		return () => window.clearInterval(timer);
	}, [isRefreshing, taskId, workspaceId]);
	const isAwaitingInitialMainSessionHandoverLaunch =
		pendingMainSessionHandoverTargetState != null &&
		!(summary !== null && (summary.startedAt !== null || summary.pid !== null));
	const isNeverLaunchedPlaceholderSession =
		(summary === null || isNeverStartedPlaceholderTaskSessionSummary(summary)) &&
		taskAgentSessionLaunchHistoryEvidence === "never_launched";
	const canRefresh =
		showRefreshButton &&
		!isRuntimeAgentSessionSummaryRenderedAsConversationPanel(summary) &&
		startRequestInFlightPhase === null &&
		!isAutomaticStaleSessionResumeInProgress &&
		!isAwaitingInitialMainSessionHandoverLaunch &&
		!isNeverLaunchedPlaceholderSession;
	const showCompactHeader = !showSessionToolbar;
	const isMobile = useIsMobile();
	const panelRootRef = useRef<HTMLDivElement | null>(null);
	const splitBodyContainerRef = useRef<HTMLDivElement | null>(null);
	const splitPreferences = useTerminalContextSplitPreferences();
	const transcriptReaderIdentity = JSON.stringify([workspaceId, taskId, taskIncarnationCreatedAtEpochMs ?? null]);
	// 视图模式与激活状态同步绑定当前会话 identity，切卡/切换主侧会话首帧即归位 terminal_only，
	// 杜绝旧会话 split 态泄漏一帧提前触发新会话 L2 缓存或增量请求。
	const [syntheticTranscriptReaderOpenRecord, setSyntheticTranscriptReaderOpenRecord] = useState<{
		identity: string;
		open: boolean;
	}>(() => ({ identity: transcriptReaderIdentity, open: false }));
	const [terminalPaneViewModeRecord, setTerminalPaneViewModeRecord] = useState<{
		identity: string;
		mode: TerminalContextSplitViewMode;
	}>(() => ({ identity: transcriptReaderIdentity, mode: "terminal_only" }));
	const [openedTranscriptReaderIdentity, setOpenedTranscriptReaderIdentity] = useState<string | null>(null);
	const previousNonContextOnlyModeRef = useRef<{
		identity: string;
		mode: Exclude<TerminalContextSplitViewMode, "context_only">;
	}>({ identity: transcriptReaderIdentity, mode: "terminal_only" });
	const [lastTouchedSplitPane, setLastTouchedSplitPane] = useState<"terminal" | "context">("terminal");
	const [splitContainerSize, setSplitContainerSize] = useState<{ width: number; height: number }>({
		width: 0,
		height: 0,
	});
	const [dragPreviewRatio, setDragPreviewRatio] = useState<number | null>(null);
	const { startDrag: startSplitResizeDrag, startTouchDrag: startSplitResizeTouchDrag } = useResizeDrag();

	const isSyntheticTranscriptReaderOpen =
		syntheticTranscriptReaderOpenRecord.identity === transcriptReaderIdentity
			? syntheticTranscriptReaderOpenRecord.open
			: false;
	const terminalPaneViewMode: TerminalContextSplitViewMode =
		terminalPaneViewModeRecord.identity === transcriptReaderIdentity
			? terminalPaneViewModeRecord.mode
			: "terminal_only";

	const setIsSyntheticTranscriptReaderOpen = useCallback(
		(next: boolean | ((current: boolean) => boolean)) => {
			setSyntheticTranscriptReaderOpenRecord((prev) => {
				const currentOpen = prev.identity === transcriptReaderIdentity ? prev.open : false;
				const resolved = typeof next === "function" ? next(currentOpen) : next;
				return { identity: transcriptReaderIdentity, open: resolved };
			});
		},
		[transcriptReaderIdentity],
	);

	const setTerminalPaneViewMode = useCallback(
		(
			next: TerminalContextSplitViewMode | ((current: TerminalContextSplitViewMode) => TerminalContextSplitViewMode),
		) => {
			setTerminalPaneViewModeRecord((prev) => {
				const current = prev.identity === transcriptReaderIdentity ? prev.mode : "terminal_only";
				const resolved = typeof next === "function" ? next(current) : next;
				if (current !== "context_only" && resolved === "context_only") {
					previousNonContextOnlyModeRef.current = { identity: transcriptReaderIdentity, mode: current };
				} else if (resolved !== "context_only") {
					previousNonContextOnlyModeRef.current = { identity: transcriptReaderIdentity, mode: resolved };
				}
				if (resolved === "split" && current !== "split") {
					setLastTouchedSplitPane("terminal");
				}
				return { identity: transcriptReaderIdentity, mode: resolved };
			});
		},
		[transcriptReaderIdentity],
	);

	const isTranscriptReaderOpen = isSyntheticShellSession
		? isSyntheticTranscriptReaderOpen
		: terminalPaneViewMode !== "terminal_only";
	const previousTranscriptReaderIdentityRef = useRef(transcriptReaderIdentity);
	useEffect(() => {
		if (previousTranscriptReaderIdentityRef.current !== transcriptReaderIdentity) {
			previousTranscriptReaderIdentityRef.current = transcriptReaderIdentity;
			setSyntheticTranscriptReaderOpenRecord({ identity: transcriptReaderIdentity, open: false });
			setTerminalPaneViewModeRecord({ identity: transcriptReaderIdentity, mode: "terminal_only" });
			previousNonContextOnlyModeRef.current = { identity: transcriptReaderIdentity, mode: "terminal_only" };
			setOpenedTranscriptReaderIdentity(null);
			setDragPreviewRatio(null);
			return;
		}
		if (isTranscriptReaderOpen && isVisible) {
			setOpenedTranscriptReaderIdentity(transcriptReaderIdentity);
		}
	}, [isTranscriptReaderOpen, isVisible, transcriptReaderIdentity]);

	useEffect(() => {
		if (isSyntheticShellSession || terminalPaneViewMode !== "split" || !isVisible) {
			return;
		}
		const element = splitBodyContainerRef.current;
		if (!element) {
			return;
		}
		const updateSize = (width: number, height: number) => {
			const roundedWidth = Math.round(width);
			const roundedHeight = Math.round(height);
			setSplitContainerSize((current) =>
				current.width === roundedWidth && current.height === roundedHeight
					? current
					: { width: roundedWidth, height: roundedHeight },
			);
		};
		const rect = element.getBoundingClientRect();
		updateSize(rect.width, rect.height);
		if (typeof ResizeObserver === "undefined") {
			return;
		}
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0];
			if (!entry) return;
			updateSize(entry.contentRect.width, entry.contentRect.height);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [isSyntheticShellSession, isVisible, terminalPaneViewMode]);

	const resolvedSplitLayout = useMemo(
		() =>
			resolveTerminalContextSplitLayout({
				containerWidth: splitContainerSize.width,
				containerHeight: splitContainerSize.height,
				isMobile,
				orientationPreference: splitPreferences.orientationPreference,
				ratio: splitPreferences.splitRatio,
			}),
		[
			isMobile,
			splitContainerSize.height,
			splitContainerSize.width,
			splitPreferences.orientationPreference,
			splitPreferences.splitRatio,
		],
	);

	const handleToggleSplitOrientation = useCallback(() => {
		splitPreferences.setOrientationPreference(
			resolvedSplitLayout.orientation === "left_right" ? "top_bottom" : "left_right",
		);
	}, [resolvedSplitLayout.orientation, splitPreferences]);

	const handleToggleTranscriptDocumentReader = useCallback(() => {
		if (isSyntheticShellSession) {
			setIsSyntheticTranscriptReaderOpen((current) => !current);
			return;
		}
		if (terminalPaneViewMode === "context_only") {
			setTerminalPaneViewMode("terminal_only");
			return;
		}
		splitPreferences.setActiveContextLens("full_document");
		setTerminalPaneViewMode("context_only");
	}, [isSyntheticShellSession, setTerminalPaneViewMode, splitPreferences, terminalPaneViewMode]);

	const handleSplitResizeHandleMouseDown = useCallback(
		(event: React.MouseEvent<HTMLDivElement>) => {
			const element = splitBodyContainerRef.current;
			if (!element) {
				return;
			}
			const rect = element.getBoundingClientRect();
			const isHorizontal = resolvedSplitLayout.orientation === "left_right";
			const containerStartPx = isHorizontal ? rect.left : rect.top;
			const containerSizePx = isHorizontal ? rect.width : rect.height;
			const computeNextRatio = (pointerCoordinatePx: number) =>
				computeRatioFromSplitPointerPosition({
					pointerCoordinatePx,
					containerStartPx,
					containerSizePx,
					minAllowedRatio: resolvedSplitLayout.minAllowedRatio,
					maxAllowedRatio: resolvedSplitLayout.maxAllowedRatio,
				});
			setDragPreviewRatio(resolvedSplitLayout.clampedRatio);
			startSplitResizeDrag(event, {
				axis: isHorizontal ? "x" : "y",
				cursor: isHorizontal ? "ew-resize" : "ns-resize",
				onMove: (pointerCoordinatePx) => {
					setDragPreviewRatio(computeNextRatio(pointerCoordinatePx));
				},
				onEnd: (pointerCoordinatePx) => {
					const finalRatio = computeNextRatio(pointerCoordinatePx);
					setDragPreviewRatio(null);
					splitPreferences.setSplitRatio(finalRatio);
				},
			});
		},
		[
			resolvedSplitLayout.clampedRatio,
			resolvedSplitLayout.maxAllowedRatio,
			resolvedSplitLayout.minAllowedRatio,
			resolvedSplitLayout.orientation,
			splitPreferences,
			startSplitResizeDrag,
		],
	);

	const mobileDrawerHeightPreset: "compact" | "expanded" =
		splitPreferences.splitRatio >= 0.45 ? "expanded" : "compact";
	const handleToggleMobileDrawerHeightPreset = useCallback(() => {
		splitPreferences.setSplitRatio(
			mobileDrawerHeightPreset === "expanded"
				? MOBILE_TERMINAL_CONTEXT_COMPACT_RATIO
				: MOBILE_TERMINAL_CONTEXT_EXPANDED_RATIO,
		);
	}, [mobileDrawerHeightPreset, splitPreferences]);

	const handleSplitResizeHandleTouchStart = useCallback(
		(event: React.TouchEvent<HTMLDivElement>) => {
			const element = splitBodyContainerRef.current;
			if (!element) {
				return;
			}
			const rect = element.getBoundingClientRect();
			const isHorizontal = resolvedSplitLayout.orientation === "left_right";
			const containerStartPx = isHorizontal ? rect.left : rect.top;
			const containerSizePx = isHorizontal ? rect.width : rect.height;
			const computeNextRatio = (pointerCoordinatePx: number) =>
				computeRatioFromSplitPointerPosition({
					pointerCoordinatePx,
					containerStartPx,
					containerSizePx,
					minAllowedRatio: resolvedSplitLayout.minAllowedRatio,
					maxAllowedRatio: resolvedSplitLayout.maxAllowedRatio,
				});
			setDragPreviewRatio(resolvedSplitLayout.clampedRatio);
			startSplitResizeTouchDrag(event, {
				axis: isHorizontal ? "x" : "y",
				onMove: (pointerCoordinatePx) => {
					setDragPreviewRatio(computeNextRatio(pointerCoordinatePx));
				},
				onEnd: (pointerCoordinatePx) => {
					const finalRatio = computeNextRatio(pointerCoordinatePx);
					setDragPreviewRatio(null);
					splitPreferences.setSplitRatio(finalRatio);
				},
				onCancel: () => {
					setDragPreviewRatio(null);
				},
			});
		},
		[
			resolvedSplitLayout.clampedRatio,
			resolvedSplitLayout.maxAllowedRatio,
			resolvedSplitLayout.minAllowedRatio,
			resolvedSplitLayout.orientation,
			splitPreferences,
			startSplitResizeTouchDrag,
		],
	);

	const handleSplitResizeHandleKeyDown = useCallback(
		(event: KeyboardEvent<HTMLDivElement>) => {
			const isHorizontal = resolvedSplitLayout.orientation === "left_right";
			const decreaseKey = isHorizontal ? "ArrowLeft" : "ArrowUp";
			const increaseKey = isHorizontal ? "ArrowRight" : "ArrowDown";
			if (event.key === "Home") {
				event.preventDefault();
				splitPreferences.resetSplitRatio();
				return;
			}
			if (event.key === decreaseKey) {
				event.preventDefault();
				splitPreferences.setSplitRatio(
					Math.max(resolvedSplitLayout.minAllowedRatio, resolvedSplitLayout.clampedRatio - 0.04),
				);
			} else if (event.key === increaseKey) {
				event.preventDefault();
				splitPreferences.setSplitRatio(
					Math.min(resolvedSplitLayout.maxAllowedRatio, resolvedSplitLayout.clampedRatio + 0.04),
				);
			}
		},
		[
			resolvedSplitLayout.clampedRatio,
			resolvedSplitLayout.maxAllowedRatio,
			resolvedSplitLayout.minAllowedRatio,
			resolvedSplitLayout.orientation,
			splitPreferences,
		],
	);

	useImperativeHandle(
		shortcutInputFocusHandleRef,
		() => ({
			focusAgentInputAfterShortcutInsertion: () => {
				if (isSyntheticShellSession) {
					flushSync(() => setIsSyntheticTranscriptReaderOpen(false));
				} else {
					// 快捷填入 Prompt 时：仅在 context_only（遮挡终端输入）下自动退回 split 露出终端输入；
					// 若已处于 split 态则直接保持分栏对照不强制关闭。
					flushSync(() => {
						setTerminalPaneViewMode((current) => (current === "context_only" ? "split" : current));
					});
				}
				revealTerminalInput();
				return focusTerminalInputAfterShortcutInsertion();
			},
		}),
		[focusTerminalInputAfterShortcutInsertion, isSyntheticShellSession, setTerminalPaneViewMode, revealTerminalInput],
	);
	const showVirtualKeyInputBar = isMobile && !isSyntheticShellSession;
	const mobileControls = useSharedMobileFocusViewCollapsibleControls();
	const upperToolsExpanded = !mobileControls?.isEnabled || mobileControls.upperNavigationAndToolsExpanded;
	const lowerKeysExpanded = !mobileControls?.isEnabled || mobileControls.lowerVirtualKeyBarExpanded;
	const readerScrollContainerRef = useRef<HTMLElement | null>(null);
	const areMouseWheelScrollControlsInteractive = isVisible && isMouseWheelScrollInteractionEnabled;
	const effectiveMobileScrollTarget: "context" | "terminal" = isSyntheticShellSession
		? isSyntheticTranscriptReaderOpen
			? "context"
			: "terminal"
		: terminalPaneViewMode === "context_only"
			? "context"
			: terminalPaneViewMode === "terminal_only"
				? "terminal"
				: lastTouchedSplitPane;
	const scrollInteractionIdentity = JSON.stringify([
		workspaceId,
		taskId,
		isSyntheticShellSession ? isSyntheticTranscriptReaderOpen : terminalPaneViewMode,
		effectiveMobileScrollTarget,
		areMouseWheelScrollControlsInteractive,
	]);
	const scrollByMouseWheelLines = useCallback(
		(lineDelta: number) => {
			if (!areMouseWheelScrollControlsInteractive) return;
			if (effectiveMobileScrollTarget === "context") {
				readerScrollContainerRef.current?.scrollBy({ top: lineDelta * 20, behavior: "instant" });
				return;
			}
			getTerminalController(taskId)?.scrollByMouseWheelLines?.(lineDelta);
		},
		[areMouseWheelScrollControlsInteractive, effectiveMobileScrollTarget, taskId],
	);
	// 终端一片空白且没有任何回合在跑：给出解释与出路，而不是留一块纯白的 div 让用户猜是加载慢还是坏了。
	// 来历不止一种（正在启动 / 启动失败 / 被回收 / 从没启动过 / 随运行时没了），见 classifyEmptyTerminalSessionCause。
	// 合成 shell 排除在外：它本来就可能长时间没有输出，且没有「agent 会话」可重启。
	const showEmptyTerminalRecoveryState =
		!hasRenderedAnyTerminalContent && !isSyntheticShellSession && terminalPaneViewMode !== "context_only" && !canStop;
	const emptyTerminalSessionCause = useMemo(
		() =>
			classifyEmptyTerminalSessionCause({
				summary,
				startRequestInFlightPhase,
				taskAgentSessionLaunchHistoryEvidence,
				automaticStaleSessionResumePhase,
				pendingMainSessionHandoverTargetState,
			}),
		[
			summary,
			startRequestInFlightPhase,
			taskAgentSessionLaunchHistoryEvidence,
			automaticStaleSessionResumePhase,
			pendingMainSessionHandoverTargetState,
		],
	);
	const statusLabel = useMemo(() => describeState(summary), [summary]);
	const statusTagStyle = useMemo(() => getStateTagStyle(summary), [summary]);
	const stallElapsedMs = useStallElapsedMs(summary);
	const agentLabel = useMemo(() => {
		const normalizedCommand = agentCommand?.trim();
		if (!normalizedCommand) {
			return null;
		}
		return normalizedCommand.split(/\s+/)[0] ?? null;
	}, [agentCommand]);

	const codexPlanModeExit = useCodexConversationPlanModeExit({
		workspaceId,
		taskConversationSessionId: taskId,
		summary,
		isSessionReadOnly: taskColumnId === "trash",
	});
	const codexPlanModeExitButton = codexPlanModeExit.isAvailable ? (
		<Tooltip content={codexPlanModeExit.disabledReason ?? "切换至默认模式，保留草稿；此操作不会发送消息或开始实施。"}>
			<span>
				<Button
					variant="ghost"
					size="sm"
					icon={codexPlanModeExit.isExiting ? <Spinner size={12} /> : <LogOut size={12} />}
					disabled={codexPlanModeExit.isExiting || codexPlanModeExit.disabledReason !== null}
					onClick={() => {
						void codexPlanModeExit.exitPlanMode();
					}}
					data-verification-anchor={`codex-plan-mode-exit:${taskId}`}
				>
					{codexPlanModeExit.isExiting ? "正在退出计划模式…" : "退出计划模式"}
				</Button>
			</span>
		</Tooltip>
	) : null;
	const resolvedRestartAgentId =
		summary?.agentId ?? summary?.agentNativeConversationSessionIdentity?.sourceAgentId ?? null;
	const supportsAdditionalStartupArgumentsForRestart =
		resolvedRestartAgentId === "codex" || resolvedRestartAgentId === "antigravity";
	const [restartBoundToOpenedForm, setRestartBoundToOpenedForm] = useState<
		((arguments_: string[]) => Promise<void>) | null
	>(null);
	const [isRestartConfirmOpen, setIsRestartConfirmOpen] = useState(false);
	const restartConfirmReturnFocusElementRef = useRef<HTMLElement | null>(null);
	const shouldRestoreFocusOnRestartConfirmCloseRef = useRef(false);
	const [isRestartWithArgumentsDialogOpen, setIsRestartWithArgumentsDialogOpen] = useState(false);
	const [restartWithArgumentsOpeningRequestSequence, setRestartWithArgumentsOpeningRequestSequence] = useState(0);
	const restartConfirmSessionIdentity = JSON.stringify([workspaceId, taskId]);
	const previousRestartConfirmSessionIdentityRef = useRef(restartConfirmSessionIdentity);
	useEffect(() => {
		if (previousRestartConfirmSessionIdentityRef.current !== restartConfirmSessionIdentity) {
			previousRestartConfirmSessionIdentityRef.current = restartConfirmSessionIdentity;
			shouldRestoreFocusOnRestartConfirmCloseRef.current = false;
			restartConfirmReturnFocusElementRef.current = null;
			setIsRestartConfirmOpen(false);
		}
	}, [restartConfirmSessionIdentity]);
	const closeRestartConfirmDialog = useCallback((options: { restoreFocus: boolean }) => {
		if (!options.restoreFocus) {
			shouldRestoreFocusOnRestartConfirmCloseRef.current = false;
			restartConfirmReturnFocusElementRef.current = null;
		}
		setIsRestartConfirmOpen(false);
	}, []);
	useEffect(() => {
		if (isRestartConfirmOpen || !shouldRestoreFocusOnRestartConfirmCloseRef.current) return;
		shouldRestoreFocusOnRestartConfirmCloseRef.current = false;
		const previousFocusTarget = restartConfirmReturnFocusElementRef.current;
		restartConfirmReturnFocusElementRef.current = null;
		if (previousFocusTarget?.isConnected) {
			previousFocusTarget.focus({ preventScroll: true });
		}
	}, [isRestartConfirmOpen]);
	const requestQuickRestart = useCallback(() => {
		if (!canRefresh || isRefreshing) return;
		if (canStop) {
			restartConfirmReturnFocusElementRef.current =
				document.activeElement instanceof HTMLElement ? document.activeElement : null;
			shouldRestoreFocusOnRestartConfirmCloseRef.current = true;
			setIsRestartConfirmOpen(true);
		} else {
			void refreshTerminal();
		}
	}, [canRefresh, canStop, isRefreshing, refreshTerminal]);
	const openRestartWithArgumentsDialog = useCallback(() => {
		setRestartWithArgumentsOpeningRequestSequence((sequence) => sequence + 1);
		setRestartBoundToOpenedForm(() => captureAgentSessionRestartForFloatingForm?.() ?? refreshTerminal);
		setIsRestartWithArgumentsDialogOpen(true);
	}, [captureAgentSessionRestartForFloatingForm, refreshTerminal]);
	const isRestartHotkeyActive =
		isRestartHotkeyEnabled && terminalEnabled && isVisible && showRefreshButton && !disableTerminalInput;
	useEffect(() => {
		if (!isRestartHotkeyActive) return;
		const handleRestartHotkeyKeyDown = (event: globalThis.KeyboardEvent) => {
			if (!isAgentTerminalRestartKeyboardEvent(event)) return;
			if (shouldIgnoreAgentTerminalRestartHotkey(event, containerRef.current)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			if (!event.repeat) requestQuickRestart();
		};
		window.addEventListener("keydown", handleRestartHotkeyKeyDown, true);
		return () => window.removeEventListener("keydown", handleRestartHotkeyKeyDown, true);
	}, [containerRef, isRestartHotkeyActive, requestQuickRestart]);
	const isContextSplitHotkeyActive = !isSyntheticShellSession && terminalEnabled && isVisible;
	useEffect(() => {
		if (!isContextSplitHotkeyActive) return;
		const handleContextSplitHotkeyKeyDown = (event: globalThis.KeyboardEvent) => {
			const isSplitToggle = isTerminalContextSplitToggleKeyboardEvent(event);
			const isSoloToggle = !isSplitToggle && isTerminalContextSoloToggleKeyboardEvent(event);
			if (!isSplitToggle && !isSoloToggle) return;
			if (shouldIgnoreTerminalContextSplitHotkey(event, containerRef.current, panelRootRef.current)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			if (event.repeat) return;
			if (isSplitToggle) {
				setTerminalPaneViewMode((current) => resolveNextViewModeForSplitToggle(current));
			} else {
				const previousModeForIdentity =
					previousNonContextOnlyModeRef.current.identity === transcriptReaderIdentity
						? previousNonContextOnlyModeRef.current.mode
						: "terminal_only";
				setTerminalPaneViewMode((current) =>
					resolveNextViewModeForContextSoloToggle(current, previousModeForIdentity),
				);
			}
		};
		window.addEventListener("keydown", handleContextSplitHotkeyKeyDown, true);
		return () => window.removeEventListener("keydown", handleContextSplitHotkeyKeyDown, true);
	}, [containerRef, isContextSplitHotkeyActive, setTerminalPaneViewMode, transcriptReaderIdentity]);
	const renderCompactTerminalToolsContent = ({
		includeRestartButton,
		narrowMobileOnlyRestartButton = false,
	}: {
		includeRestartButton: boolean;
		narrowMobileOnlyRestartButton?: boolean;
	}) => (
		<div className="flex flex-wrap items-center gap-1 p-1">
			{codexPlanModeExitButton}
			<TerminalTranscriptReaderToggleButton
				isOpen={isSyntheticShellSession ? isSyntheticTranscriptReaderOpen : terminalPaneViewMode === "context_only"}
				onToggle={handleToggleTranscriptDocumentReader}
				iconSize={12}
				variant="ghost"
			/>
			<Tooltip side="top" content="Find in terminal">
				<Button
					icon={<Search size={12} />}
					variant="ghost"
					size="sm"
					onClick={openTerminalSearch}
					aria-label="Find in terminal"
				/>
			</Tooltip>
			<TerminalViewResyncButton
				isResyncingTerminalView={isResyncingTerminalView}
				onResyncTerminalView={resyncTerminalView}
				iconSize={12}
				variant="ghost"
			/>
			{showRefreshButton && includeRestartButton ? (
				<div
					className={
						narrowMobileOnlyRestartButton
							? "inline-flex items-center min-[600px]:hidden"
							: "inline-flex items-center"
					}
				>
					<AgentSessionRestartButton
						supportsAdditionalStartupArgumentsForRestart={supportsAdditionalStartupArgumentsForRestart}
						canRestartAgentSession={canRefresh}
						isRestartingAgentSession={isRefreshing}
						onRequestQuickRestart={requestQuickRestart}
						onOpenRestartWithArguments={openRestartWithArgumentsDialog}
						iconSize={12}
						variant="ghost"
					/>
				</div>
			) : null}
			{agentLabel && onSendAgentCommand ? (
				<Tooltip side="top" content={`Run ${agentLabel}`}>
					<Button
						icon={
							<AgentBrandIcon
								agentId={resolveAgentIdForProviderKey(agentLabel) ?? summary?.agentId ?? agentLabel}
								size={12}
							/>
						}
						variant="ghost"
						size="sm"
						onClick={onSendAgentCommand}
						aria-label={`Run ${agentLabel}`}
					/>
				</Tooltip>
			) : null}
			{onToggleExpand ? (
				<Tooltip
					side="top"
					content={
						<span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
							<span>{isExpanded ? "Collapse" : "Expand"}</span>
							<span
								style={{
									display: "inline-flex",
									alignItems: "center",
									gap: 2,
									whiteSpace: "nowrap",
								}}
							>
								<span>(</span>
								{isMacPlatform ? <Command size={11} /> : <span style={{ fontSize: 11 }}>Ctrl</span>}
								<span>+ M)</span>
							</span>
						</span>
					}
				>
					<Button
						icon={isExpanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
						variant="ghost"
						size="sm"
						onClick={onToggleExpand}
						aria-label={isExpanded ? "Collapse terminal" : "Expand terminal"}
					/>
				</Tooltip>
			) : null}
			{onClose ? (
				<Button icon={<X size={14} />} variant="ghost" size="sm" onClick={onClose} aria-label="Close terminal" />
			) : null}
		</div>
	);
	const taskActionsMenu = (
		<TaskTerminalActionsMenu
			key={JSON.stringify([workspaceId, taskId, taskColumnId, summary?.runtimeSessionIncarnationId])}
			taskId={taskId}
			taskColumnId={taskColumnId}
			showWhileInProgress={showPendingTaskActions}
			onCommit={onCommit}
			onOpenPr={onOpenPr}
			isCommitLoading={isCommitLoading}
			isOpenPrLoading={isOpenPrLoading}
			onMoveToTrash={showMoveToTrash ? onMoveToTrash : undefined}
			onMoveToValidation={showMoveToValidation ? onMoveToValidation : undefined}
			isMoveToTrashLoading={isMoveToTrashLoading}
			isMoveToValidationLoading={isMoveToValidationLoading}
		/>
	);
	const actionsOutsideToolbar = !headerInformationContent || isMobile;
	const compactFocusViewToolbar = (
		<div
			data-focus-view-session-information-toolbar=""
			className="flex h-8 min-w-0 shrink-0 items-center gap-1 border-b border-border px-2 max-[769px]:h-11 max-[769px]:shrink max-[769px]:border-0 max-[769px]:px-0"
		>
			{headerInformationContent}
			{!isMobile && taskActionsMenu}
			{!isSyntheticShellSession ? (
				<TerminalContextSplitToggleButton
					viewMode={terminalPaneViewMode}
					onToggleSplit={() => setTerminalPaneViewMode((current) => resolveNextViewModeForSplitToggle(current))}
					iconSize={14}
					variant="ghost"
					buttonClassName="h-7 w-7 shrink-0 px-0! max-[769px]:h-11 max-[769px]:w-11"
				/>
			) : null}
			<Popover.Root key={JSON.stringify([workspaceId, taskId])}>
				<Popover.Trigger asChild>
					<button
						type="button"
						aria-label="终端工具与更多信息"
						className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-text-secondary hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent max-[769px]:h-11 max-[769px]:w-11"
					>
						<Ellipsis size={16} />
					</button>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content
						aria-label="终端工具与更多信息"
						align="end"
						sideOffset={4}
						data-mobile-focus-view-idle-collapse-suspension=""
						className="z-50 max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-md border border-border-bright bg-surface-1 text-text-primary max-[769px]:[&_button]:min-h-11 max-[769px]:[&_button]:min-w-11"
					>
						<div className="hidden max-[359px]:block">{narrowMobileInformationContent}</div>
						{renderCompactTerminalToolsContent({
							includeRestartButton: isMobile,
							narrowMobileOnlyRestartButton: true,
						})}
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
			{showRefreshButton ? (
				<div
					className={
						isMobile
							? "hidden shrink-0 items-center min-[600px]:inline-flex"
							: "inline-flex shrink-0 items-center"
					}
				>
					<AgentSessionRestartButton
						supportsAdditionalStartupArgumentsForRestart={supportsAdditionalStartupArgumentsForRestart}
						canRestartAgentSession={canRefresh}
						isRestartingAgentSession={isRefreshing}
						onRequestQuickRestart={requestQuickRestart}
						onOpenRestartWithArguments={openRestartWithArgumentsDialog}
						iconSize={14}
						variant="ghost"
						buttonClassName="h-7 w-7 px-0! text-text-secondary hover:text-text-primary max-[769px]:h-11 max-[769px]:w-11"
						enforceCoarsePointerMinimumTouchTarget={false}
						touchAdditionalActionTrigger="long_press_primary_button"
					/>
				</div>
			) : null}
			<button
				type="button"
				aria-label="停止当前会话"
				disabled={!canStop || isStopping}
				onClick={() => {
					void stopTerminal();
				}}
				className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-status-red hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50 max-[769px]:h-11 max-[769px]:w-11"
			>
				{isStopping ? <Spinner size={14} /> : <Square size={14} />}
			</button>
			{cancelAutomaticActionLabel && onCancelAutomaticAction ? (
				<button
					type="button"
					aria-label={cancelAutomaticActionLabel}
					title={cancelAutomaticActionLabel}
					onClick={onCancelAutomaticAction}
					className="inline-flex h-7 max-w-32 shrink-0 items-center justify-center gap-1 rounded-sm px-1 text-xs text-text-secondary hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent max-[769px]:hidden"
				>
					<X size={14} className="shrink-0" />
					<span className="truncate max-[769px]:hidden">{cancelAutomaticActionLabel}</span>
				</button>
			) : null}
		</div>
	);
	return (
		<div
			ref={panelRootRef}
			style={{
				display: "flex",
				flex: "1 1 0",
				flexDirection: "column",
				minWidth: 0,
				minHeight: 0,
				background: panelBackgroundColor,
			}}
		>
			{headerInformationContent
				? isMobile && mobileHeaderToolbarElement
					? createPortal(compactFocusViewToolbar, mobileHeaderToolbarElement)
					: !isMobile
						? compactFocusViewToolbar
						: null
				: null}
			<div
				hidden={!upperToolsExpanded}
				className="shrink-0"
				data-mobile-focus-view-terminal-toolbar=""
				data-mobile-focus-view-collapsible-region=""
			>
				{headerInformationContent ? null : showSessionToolbar ? (
					<>
						<div
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								gap: 8,
								padding: "8px 12px",
							}}
						>
							<div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
								<span
									className={`inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium ${statusTagColors[statusTagStyle]}`}
								>
									{statusLabel}
								</span>
								{stallElapsedMs !== null ? (
									<span className="text-xs text-text-tertiary">
										No output for {Math.round(stallElapsedMs / 1000)}s
									</span>
								) : null}
							</div>
							<div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
								{summary?.agentId === "codex" && taskColumnId !== "trash" ? (
									<Popover.Root key={JSON.stringify([workspaceId, taskId])}>
										<Popover.Trigger asChild>
											<Button
												variant="default"
												size="sm"
												icon={<Ellipsis size={16} />}
												aria-label="终端工具与更多信息"
											/>
										</Popover.Trigger>
										<Popover.Portal>
											<Popover.Content
												align="end"
												sideOffset={4}
												aria-label="终端工具与更多信息"
												className="z-50 rounded-md border border-border-bright bg-surface-1 p-1 text-text-primary"
											>
												{codexPlanModeExitButton}
											</Popover.Content>
										</Popover.Portal>
									</Popover.Root>
								) : null}
								{!isSyntheticShellSession ? (
									<TerminalContextSplitToggleButton
										viewMode={terminalPaneViewMode}
										onToggleSplit={() =>
											setTerminalPaneViewMode((current) => resolveNextViewModeForSplitToggle(current))
										}
										iconSize={14}
										variant="default"
									/>
								) : null}
								<TerminalTranscriptReaderToggleButton
									isOpen={
										isSyntheticShellSession
											? isSyntheticTranscriptReaderOpen
											: terminalPaneViewMode === "context_only"
									}
									onToggle={handleToggleTranscriptDocumentReader}
									iconSize={14}
									variant="default"
								/>
								<Tooltip side="top" content="Find in terminal">
									<Button
										icon={<Search size={14} />}
										variant="default"
										size="sm"
										onClick={openTerminalSearch}
										aria-label="Find in terminal"
									/>
								</Tooltip>
								<TerminalViewResyncButton
									isResyncingTerminalView={isResyncingTerminalView}
									onResyncTerminalView={resyncTerminalView}
									iconSize={14}
									variant="default"
								/>
								{showRefreshButton ? (
									<AgentSessionRestartButton
										supportsAdditionalStartupArgumentsForRestart={
											supportsAdditionalStartupArgumentsForRestart
										}
										canRestartAgentSession={canRefresh}
										isRestartingAgentSession={isRefreshing}
										onRequestQuickRestart={requestQuickRestart}
										onOpenRestartWithArguments={openRestartWithArgumentsDialog}
										iconSize={14}
										variant="default"
									/>
								) : null}
								<AgentSessionTransportSwitchButton
									workspaceId={workspaceId}
									taskId={taskId}
									agentId={summary?.agentId ?? null}
									currentSessionTransport="pty_terminal"
									iconSize={14}
									variant="default"
								/>
								<Tooltip side="top" content="Clear terminal">
									<Button
										variant="default"
										size="sm"
										icon={<Eraser size={14} />}
										onClick={clearTerminal}
										aria-label="Clear terminal"
									/>
								</Tooltip>
								<Tooltip side="top" content="Stop session">
									<Button
										variant="default"
										size="sm"
										icon={isStopping ? <Spinner size={14} /> : <Square size={14} />}
										onClick={() => {
											void stopTerminal();
										}}
										disabled={!canStop || isStopping}
										aria-label="Stop session"
									/>
								</Tooltip>
							</div>
						</div>
						<div className="h-px bg-border" />
					</>
				) : showCompactHeader ? (
					<div
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							gap: 8,
							padding: "6px 0 0 3px",
						}}
					>
						<div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
							<span className="text-text-secondary" style={{ fontSize: 12 }}>
								{minimalHeaderTitle}
							</span>
							{minimalHeaderSubtitle ? (
								<span
									className="truncate font-mono text-text-secondary"
									style={{ fontSize: 10 }}
									title={minimalHeaderSubtitle}
								>
									{minimalHeaderSubtitle}
								</span>
							) : null}
							{stallElapsedMs !== null ? (
								<span className="whitespace-nowrap text-text-tertiary" style={{ fontSize: 10 }}>
									No output for {Math.round(stallElapsedMs / 1000)}s
								</span>
							) : null}
						</div>
						<div style={{ display: "flex", alignItems: "center", gap: 2, marginRight: "-6px" }}>
							{renderCompactTerminalToolsContent({ includeRestartButton: true })}
						</div>
					</div>
				) : null}
			</div>
			<TerminalSearchBar
				isOpen={isSearchOpen}
				openRequestKey={searchOpenRequestKey}
				results={searchResults}
				onClose={closeTerminalSearch}
				onNext={findNextInTerminal}
				onPrevious={findPreviousInTerminal}
			/>
			{isAutomaticStaleSessionResumeInProgress ? (
				<div className="flex items-center gap-1.5 border-t border-border bg-surface-2 px-3 py-1.5 text-xs text-text-tertiary">
					<Spinner size={12} />
					<span>Resuming the previous conversation…</span>
				</div>
			) : isStreamClosed ? (
				<div className="flex items-center gap-1.5 border-t border-border bg-surface-2 px-3 py-1.5 text-xs text-text-tertiary">
					<Unplug size={12} className="shrink-0" />
					<span>{describeTerminalStreamClosedBanner(summary)}</span>
				</div>
			) : null}
			{canRefresh ? (
				<AgentNativeConversationPersistenceRecoveryNotice
					summary={summary}
					workspaceId={workspaceId}
					taskColumnId={taskColumnId}
					isTaskShelved={isTaskShelved}
					originalTaskPromptForFreshStart={originalTaskPromptForFreshStart}
					isRestartingAgentSession={isRefreshing}
					onStartFreshAgentSessionWithOriginalTaskPrompt={onStartFreshAgentSessionWithOriginalTaskPrompt}
					onAdoptExistingAgentConversationAndResume={adoptExistingAgentConversationAndResume}
				/>
			) : null}
			{canRefresh ? (
				<AgentConversationHeldByHarnessBackgroundSessionNotice
					workspaceId={workspaceId}
					summary={summary}
					isRestartingAgentSession={isRefreshing}
					onForceStopHarnessBackgroundSessionAndResumeHere={forceStopHarnessBackgroundSessionAndResumeHere}
				/>
			) : null}
			{/* 阅读模式是叠加而非替换：xterm 始终挂载、PTY 继续跑、输出继续进 buffer（xterm 的渲染
			    挂起只由整个浏览器标签页的 visibilitychange 驱动，不看元素是否可见），所以两种模式
			    可以随时来回切且切回时没有积压回放。阅读视图读的也正是这同一个 buffer。 */}
			{isRefreshing ? (
				<div
					role="status"
					className="flex shrink-0 items-center gap-2 border-b border-border bg-surface-2 px-3 py-2 text-xs text-text-secondary"
					data-verification-anchor={`agent-session-restart-progress:${taskId}`}
				>
					<Spinner size={12} />
					<span>
						{restartResponseWaitElapsedSeconds >= 15
							? `响应较慢，重启请求仍在等待确认（已等待 ${restartResponseWaitElapsedSeconds} 秒）。`
							: "正在重启会话，等待运行时响应…"}
					</span>
				</div>
			) : null}
			<div
				ref={splitBodyContainerRef}
				data-terminal-pane-view-mode={isSyntheticShellSession ? "synthetic_shell" : terminalPaneViewMode}
				data-terminal-split-orientation={
					!isSyntheticShellSession && terminalPaneViewMode === "split"
						? resolvedSplitLayout.orientation
						: undefined
				}
				className={cn(
					"relative flex min-h-0 flex-1 overflow-hidden",
					!isSyntheticShellSession &&
						terminalPaneViewMode === "split" &&
						resolvedSplitLayout.orientation === "left_right"
						? "flex-row"
						: "flex-col",
				)}
			>
				{!isSyntheticShellSession &&
				(terminalPaneViewMode !== "terminal_only" ||
					openedTranscriptReaderIdentity === transcriptReaderIdentity) ? (
					<div
						data-terminal-context-split-pane=""
						onPointerDownCapture={() => setLastTouchedSplitPane("context")}
						className={cn(
							"min-h-0 min-w-0 overflow-hidden",
							terminalPaneViewMode === "terminal_only" && "hidden",
							terminalPaneViewMode === "context_only" && "flex flex-1 flex-col",
							terminalPaneViewMode === "split" && "flex shrink-0 flex-col",
							terminalPaneViewMode === "split" &&
								(resolvedSplitLayout.orientation === "left_right"
									? "border-r border-border"
									: "border-b border-border"),
						)}
						style={
							terminalPaneViewMode === "split"
								? resolvedSplitLayout.orientation === "left_right"
									? {
											width:
												resolvedSplitLayout.contextSizePx !== null
													? `${resolvedSplitLayout.contextSizePx}px`
													: `${Math.round(resolvedSplitLayout.clampedRatio * 100)}%`,
										}
									: {
											height:
												resolvedSplitLayout.contextSizePx !== null
													? `${resolvedSplitLayout.contextSizePx}px`
													: `${Math.round(resolvedSplitLayout.clampedRatio * 100)}%`,
										}
								: undefined
						}
					>
						<TaskSessionContextOverviewPanel
							taskActions={
								actionsOutsideToolbar && terminalPaneViewMode !== "terminal_only" ? taskActionsMenu : null
							}
							key={transcriptReaderIdentity}
							workspaceId={workspaceId}
							workspaceTaskId={summary?.taskConversationSessionMetadata?.workspaceTaskId ?? taskId}
							taskConversationSessionId={taskId}
							taskIncarnationCreatedAtEpochMs={taskIncarnationCreatedAtEpochMs}
							nativeTranscriptBindingKey={JSON.stringify([
								summary?.agentId,
								summary?.workspacePath,
								summary?.agentNativeConversationSessionIdentity?.sourceAgentId,
								summary?.agentNativeConversationSessionIdentity?.nativeSessionId,
								summary?.agentNativeConversationSessionIdentity?.transcriptPath,
							])}
							taskOverview={taskOverview}
							summary={summary}
							isVisible={isVisible && terminalPaneViewMode !== "terminal_only"}
							enabled={
								terminalPaneViewMode !== "terminal_only" ||
								openedTranscriptReaderIdentity === transcriptReaderIdentity
							}
							scrollContainerRef={readerScrollContainerRef}
							viewMode={terminalPaneViewMode}
							onViewModeChange={setTerminalPaneViewMode}
							resolvedSplitOrientation={resolvedSplitLayout.orientation}
							canUseHorizontalSplit={resolvedSplitLayout.canUseHorizontalSplit}
							didAutoFallbackToVertical={resolvedSplitLayout.didAutoFallbackToVertical}
							onToggleSplitOrientation={handleToggleSplitOrientation}
							mobileDrawerHeightPreset={mobileDrawerHeightPreset}
							onToggleMobileDrawerHeightPreset={handleToggleMobileDrawerHeightPreset}
							activeLens={splitPreferences.activeContextLens}
							onActiveLensChange={splitPreferences.setActiveContextLens}
							anchorCardCollapsed={splitPreferences.anchorCardCollapsed}
							onToggleAnchorCardCollapsed={() =>
								splitPreferences.setAnchorCardCollapsed(!splitPreferences.anchorCardCollapsed)
							}
							isCompact={
								isMobile ||
								(terminalPaneViewMode === "split" && resolvedSplitLayout.orientation === "top_bottom")
							}
						/>
					</div>
				) : null}

				{!isSyntheticShellSession && terminalPaneViewMode === "split" ? (
					<ResizeHandle
						orientation={resolvedSplitLayout.orientation === "left_right" ? "vertical" : "horizontal"}
						ariaLabel="调整摘要对照与终端分栏比例"
						hitArea={isMobile ? 12 : TERMINAL_CONTEXT_SPLIT_HANDLE_SIZE_PX}
						onMouseDown={handleSplitResizeHandleMouseDown}
						onTouchStart={handleSplitResizeHandleTouchStart}
						onDoubleClick={splitPreferences.resetSplitRatio}
						onKeyDown={handleSplitResizeHandleKeyDown}
						tabIndex={0}
						ariaValueNow={Math.round(resolvedSplitLayout.clampedRatio * 100)}
						ariaValueMin={Math.round(resolvedSplitLayout.minAllowedRatio * 100)}
						ariaValueMax={Math.round(resolvedSplitLayout.maxAllowedRatio * 100)}
						ariaValueText={`摘要面板占 ${Math.round(resolvedSplitLayout.clampedRatio * 100)}%`}
						title="拖拽调整比例（松手生效，双击恢复 42%）"
					/>
				) : null}

				{!isSyntheticShellSession && terminalPaneViewMode === "split" && dragPreviewRatio !== null ? (
					<div
						aria-hidden
						data-terminal-split-drag-preview-guide=""
						className={cn(
							"pointer-events-none absolute z-30 bg-accent",
							resolvedSplitLayout.orientation === "left_right" ? "top-0 bottom-0 w-0.5" : "right-0 left-0 h-0.5",
						)}
						style={
							resolvedSplitLayout.orientation === "left_right"
								? { left: `${dragPreviewRatio * 100}%` }
								: { top: `${dragPreviewRatio * 100}%` }
						}
					/>
				) : null}

				<div
					data-terminal-live-split-pane=""
					onPointerDownCapture={() => setLastTouchedSplitPane("terminal")}
					className={cn(
						"relative min-h-0 min-w-0 flex-col overflow-hidden",
						!isSyntheticShellSession && terminalPaneViewMode === "context_only" ? "hidden" : "flex flex-1",
					)}
				>
					{!isSyntheticShellSession && terminalPaneViewMode === "split" ? (
						<div
							data-terminal-split-subpane-header=""
							className="flex h-6 shrink-0 items-center justify-between gap-1.5 border-b border-border bg-surface-1 px-2 text-[11px] text-text-secondary"
						>
							<span className="inline-flex min-w-0 items-center gap-1 font-medium text-text-primary">
								<TerminalSquare size={11} className="shrink-0 text-text-tertiary" aria-hidden />
								<span className="truncate">实时终端</span>
							</span>
							<div className="flex shrink-0 items-center gap-1">
								{resolvedSplitLayout.canUseHorizontalSplit && !isMobile ? (
									<button
										type="button"
										onClick={handleToggleSplitOrientation}
										aria-label={
											resolvedSplitLayout.orientation === "top_bottom" ? "切换为左右对照" : "切换为上下对照"
										}
										title={
											resolvedSplitLayout.orientation === "top_bottom" ? "切换为左右对照" : "切换为上下对照"
										}
										className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-text-secondary hover:bg-surface-2 hover:text-text-primary"
									>
										{resolvedSplitLayout.orientation === "top_bottom" ? (
											<PanelLeft size={12} />
										) : (
											<PanelTop size={12} />
										)}
									</button>
								) : null}
								<button
									type="button"
									data-terminal-pane-solo-button=""
									onClick={() => setTerminalPaneViewMode("terminal_only")}
									aria-label="在面板内只显示终端"
									title="在当前面板内只显示实时终端（保留 Focus View 左右栏，非全屏）"
									className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface-2/80 px-1.5 py-0 text-[10px] leading-4 text-text-secondary hover:bg-surface-2 hover:text-text-primary"
								>
									<Maximize2 size={10} aria-hidden />
									<span>只显示终端</span>
								</button>
							</div>
						</div>
					) : null}

					<div
						style={{
							position: "relative",
							flex: "1 1 0",
							minHeight: 0,
							overflow: "hidden",
							padding: "3px 1.5px 3px 3px",
						}}
					>
						<div
							ref={containerRef}
							className="kb-terminal-container"
							onKeyDownCapture={(event) => {
								if (!event.altKey && !event.metaKey && !["Shift", "Control"].includes(event.key))
									revealTerminalInput();
							}}
							onPasteCapture={revealTerminalInput}
							onCompositionStartCapture={revealTerminalInput}
							style={{ height: "100%", width: "100%", background: terminalBackgroundColor }}
						/>
						{isSyntheticShellSession &&
						(isSyntheticTranscriptReaderOpen || openedTranscriptReaderIdentity === transcriptReaderIdentity) ? (
							<div className={cn("absolute inset-0 z-10", isSyntheticTranscriptReaderOpen ? "flex" : "hidden")}>
								<TerminalScrollbackTranscriptReaderPanel
									taskId={taskId}
									isVisible={isVisible && isSyntheticTranscriptReaderOpen}
									scrollContainerRef={readerScrollContainerRef}
								/>
							</div>
						) : null}
						{!isSyntheticTranscriptReaderOpen && terminalPaneViewMode !== "context_only" ? (
							// 挂在实时终端的视口内，绝对定位的内容不参与 xterm 尺寸计算，分屏时也不会覆盖摘要。
							<div
								className={cn(
									"pointer-events-none absolute z-10 flex flex-col justify-end",
									showEmptyTerminalRecoveryState
										? "top-0"
										: messageComposer
											? isScrolledAwayFromLatest && collapsedComposerTaskKey !== composerTaskKey
												? "max-h-[min(85%,calc(100%-max(1.5rem,env(safe-area-inset-bottom))-4.75rem))] max-[769px]:max-h-[min(85%,calc(100%-max(1.5rem,env(safe-area-inset-bottom))-7rem))]"
												: "max-h-[min(85%,calc(100%-max(1.5rem,env(safe-area-inset-bottom))-2.5rem))] max-[769px]:max-h-[min(85%,calc(100%-max(1.5rem,env(safe-area-inset-bottom))-3.5rem))]"
											: "max-h-[85%]",
									messageComposer
										? "bottom-[max(1.5rem,env(safe-area-inset-bottom))] left-1"
										: "bottom-0 inset-x-0",
									messageComposer && "right-1",
									messageComposer &&
										((showVirtualKeyInputBar && !lowerKeysExpanded) ||
											Boolean(
												headerInformationContent && cancelAutomaticActionLabel && onCancelAutomaticAction,
											)) &&
										(terminalPaneViewMode === "split" && !lowerKeysExpanded
											? "max-[769px]:right-[calc(4.25rem+env(safe-area-inset-right))]"
											: "max-[769px]:right-[calc(3.5rem+env(safe-area-inset-right))]"),
								)}
							>
								{showEmptyTerminalRecoveryState ? (
									// 空终端操作和编辑框共享浮层高度，矮屏或放大编辑时可单独滚动到恢复按钮。
									<div
										className={cn(
											"pointer-events-auto min-h-[40%] flex-1 overflow-y-auto p-2",
											messageComposer &&
												collapsedComposerTaskKey !== composerTaskKey &&
												"mb-9 max-[769px]:mb-14",
										)}
									>
										<div className="flex min-h-full items-center justify-center">
											<AgentTerminalEmptySessionRecoveryNotice
												cause={emptyTerminalSessionCause}
												canRefresh={canRefresh}
												isRefreshing={isRefreshing}
												onRefreshTerminal={refreshTerminal}
												onStartTaskAgentSessionWithTaskPrompt={onStartTaskAgentSessionWithTaskPrompt}
											/>
										</div>
									</div>
								) : null}
								<div
									className={cn(
										"relative shrink-0",
										messageComposer &&
											collapsedComposerTaskKey !== composerTaskKey &&
											"bottom-9 max-[769px]:bottom-14",
									)}
								>
									<TerminalScrollToLatestButton
										isScrolledAwayFromLatest={isScrolledAwayFromLatest}
										onScrollToLatest={scrollTerminalToLatest}
									/>
								</div>
								{messageComposer ? (
									<TaskMessageComposer
										key={serializeTaskMessageDraftKey(messageComposer.target)}
										{...messageComposer}
										terminalOverlay={{
											isExpanded: collapsedComposerTaskKey !== composerTaskKey,
											voiceBusy,
											onVoiceBusyChange: setVoiceBusy,
											onExpandedChange: (expanded) =>
												setCollapsedComposerTaskKey(expanded ? null : composerTaskKey),
										}}
									/>
								) : null}
							</div>
						) : null}
					</div>
				</div>

				{actionsOutsideToolbar && (terminalPaneViewMode === "terminal_only" || isSyntheticShellSession) && (
					<div className="absolute right-[max(0.5rem,env(safe-area-inset-right))] top-1 z-20 empty:hidden">
						{taskActionsMenu}
					</div>
				)}
				<div
					className="absolute bottom-[max(1.5rem,env(safe-area-inset-bottom))] right-[max(0.5rem,env(safe-area-inset-right))] z-20 flex flex-col items-end gap-1"
					data-mobile-terminal-floating-scroll-controls={
						showVirtualKeyInputBar && !lowerKeysExpanded ? "" : undefined
					}
				>
					{headerInformationContent && cancelAutomaticActionLabel && onCancelAutomaticAction ? (
						<button
							type="button"
							aria-label={cancelAutomaticActionLabel}
							title={cancelAutomaticActionLabel}
							onClick={onCancelAutomaticAction}
							className="hidden h-11 w-11 shrink-0 items-center justify-center rounded-md border border-border-bright bg-surface-2/80 text-text-primary hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent max-[769px]:inline-flex"
						>
							<X size={16} />
						</button>
					) : null}
					{showVirtualKeyInputBar && !lowerKeysExpanded ? (
						<>
							{terminalPaneViewMode === "split" ? (
								<button
									type="button"
									data-mobile-split-scroll-target-toggle=""
									aria-label={
										effectiveMobileScrollTarget === "context"
											? "当前滚轮控制摘要区，点击切换为控制终端"
											: "当前滚轮控制终端区，点击切换为控制摘要"
									}
									title={
										effectiveMobileScrollTarget === "context"
											? "当前滚轮控制摘要区，点击切换为控制终端"
											: "当前滚轮控制终端区，点击切换为控制摘要"
									}
									onClick={() =>
										setLastTouchedSplitPane((current) => (current === "context" ? "terminal" : "context"))
									}
									className="inline-flex h-8 w-9 items-center justify-center rounded-md border border-border-bright bg-surface-2/90 text-text-primary hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
								>
									{effectiveMobileScrollTarget === "context" ? (
										<FileText size={15} aria-hidden="true" />
									) : (
										<TerminalSquare size={15} aria-hidden="true" />
									)}
								</button>
							) : null}
							<TerminalMouseWheelScrollButtons
								interactionIdentity={scrollInteractionIdentity}
								onScrollByMouseWheelLines={scrollByMouseWheelLines}
								isFloating
							/>
							<button
								type="button"
								aria-label="展开下方按键栏"
								onClick={mobileControls?.expandLowerVirtualKeyBar}
								className="inline-flex h-11 w-11 items-center justify-center rounded-md border border-border-bright bg-surface-2/80 text-text-primary hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
							>
								<PanelBottomOpen size={16} />
							</button>
						</>
					) : null}
				</div>
			</div>
			{showVirtualKeyInputBar && lowerKeysExpanded ? (
				<TerminalVirtualKeyInputBar
					taskId={taskId}
					agentId={summary?.agentId ?? summary?.agentNativeConversationSessionIdentity?.sourceAgentId ?? null}
					terminalInputTargetIdentity={JSON.stringify([
						workspaceId,
						taskId,
						summary?.runtimeSessionIncarnationId ?? summary?.startedAt ?? null,
						isSyntheticShellSession ? isSyntheticTranscriptReaderOpen : terminalPaneViewMode === "context_only",
					])}
					isTerminalKeyInputInteractive={isVisible && !disableTerminalInput}
					onScrollByMouseWheelLines={scrollByMouseWheelLines}
					scrollInteractionIdentity={scrollInteractionIdentity}
				/>
			) : null}
			{messageComposer && terminalPaneViewMode === "context_only" ? (
				<TaskMessageComposer key={serializeTaskMessageDraftKey(messageComposer.target)} {...messageComposer} />
			) : null}
			{!headerInformationContent && cancelAutomaticActionLabel && onCancelAutomaticAction ? (
				<Button variant="default" onClick={onCancelAutomaticAction}>
					{cancelAutomaticActionLabel}
				</Button>
			) : null}
			{lastError ? (
				<div
					role="alert"
					className="flex flex-wrap items-center justify-between gap-2 rounded-none border-t border-status-red/30 bg-status-red/10 p-3 text-[13px] text-status-red"
				>
					<span className="min-w-0 flex-1">{lastError}</span>
					{retryConnection ? (
						<Button size="sm" variant="default" onClick={retryConnection}>
							重试连接
						</Button>
					) : null}
				</div>
			) : null}
			{isRestartWithArgumentsDialogOpen ? (
				<AgentSessionRestartWithAdditionalStartupArgumentsDialog
					agentId={resolvedRestartAgentId}
					openingRequestSequence={restartWithArgumentsOpeningRequestSequence}
					workspaceId={workspaceId}
					conversationSessionId={taskId}
					runtimeSessionIncarnationId={summary?.runtimeSessionIncarnationId}
					open
					onOpenChange={setIsRestartWithArgumentsDialogOpen}
					isAgentSessionInActiveTurn={canStop}
					onRestartAgentSession={restartBoundToOpenedForm ?? refreshTerminal}
					disabled={!canRefresh}
				/>
			) : null}
			<AlertDialog
				open={isRestartConfirmOpen}
				onOpenChange={(isOpen) => {
					if (!isOpen) {
						closeRestartConfirmDialog({ restoreFocus: true });
					}
				}}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
				}}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>Restart this agent session?</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						The agent process will be killed and immediately restarted, resuming the conversation from its on-disk
						transcript. Whatever it is working on right now is lost — the in-flight turn has not been written to
						that transcript yet. If the terminal is merely frozen, use “Resync terminal view” instead: it repaints
						the screen without touching the agent.
					</AlertDialogDescription>
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button variant="default" onClick={() => closeRestartConfirmDialog({ restoreFocus: true })}>
							Cancel
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							variant="danger"
							onClick={() => {
								closeRestartConfirmDialog({ restoreFocus: false });
								void refreshTerminal();
							}}
						>
							Restart session
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</div>
	);
}

export function AgentTerminalPanel(props: AgentTerminalPanelProps): ReactElement {
	const composerCollapseRef = useRef<(() => void) | null>(null);
	const focusHandle = useRef<AgentInputShortcutInsertionFocusHandle>(null);
	// 快捷命令「查看输出」与 Prompt 填入共用布局层的焦点交接，先关闭遮挡终端的阅读层。
	useImperativeHandle(
		props.shortcutInputFocusHandleRef,
		() => ({
			focusAgentInputAfterShortcutInsertion: () =>
				focusHandle.current?.focusAgentInputAfterShortcutInsertion() ?? false,
		}),
		[],
	);
	// enabled gates whether this panel should keep a live persistent terminal connection.
	// We disable it for non-active task contexts so backlog and trash views do not keep extra websocket sockets open.
	const sessionControls = usePersistentTerminalSession({
		taskId: props.taskId,
		workspaceId: props.workspaceId,
		enabled: props.terminalEnabled ?? true,
		disableTerminalInput: props.disableTerminalInput ?? false,
		onSummary: props.onSummary,
		onConnectionReady: props.onConnectionReady,
		onControllerInput: () => composerCollapseRef.current?.(),
		onControllerFocus: () => focusHandle.current?.focusAgentInputAfterShortcutInsertion(),
		autoFocus: props.autoFocus,
		agentEntryKeyboardFocusRequestKey: props.agentEntryKeyboardFocusRequestKey,
		isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView:
			props.isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView,
		isVisible: props.isVisible,
		sessionStartedAt: props.summary?.startedAt ?? null,
		terminalBackgroundColor: props.terminalBackgroundColor ?? "var(--color-surface-1)",
		cursorColor: props.cursorColor ?? "var(--color-text-primary)",
	});

	return (
		<AgentTerminalPanelLayout
			{...props}
			shortcutInputFocusHandleRef={focusHandle}
			sessionControls={sessionControls}
			composerCollapseRef={composerCollapseRef}
		/>
	);
}
