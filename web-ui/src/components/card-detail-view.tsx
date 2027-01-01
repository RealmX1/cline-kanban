import { isRuntimeAgentSessionSummaryRenderedAsConversationPanel } from "@runtime-agent-catalog";
import {
	getNativeChatTransport,
	isNativeChatTransport,
	resolveAgentSessionTransportForLaunch,
} from "@runtime-agent-session-transport-selection";
import { isTaskCardMovedOutToPeerInstance } from "@runtime-contract";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import {
	isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation,
	isTaskCardMainSessionNeverSuccessfullyLaunched,
	resolveMainTaskConversationSessionId,
	resolveMainTaskConversationSessionSummary,
	resolveSessionFacets,
} from "@runtime-session-activity";
import {
	Activity,
	AlertTriangle,
	CirclePause,
	Files,
	FileText,
	GitCompareArrows,
	List,
	ListOrdered,
	Maximize2,
	MessageSquare,
	Minimize2,
	Monitor,
	SquareTerminal,
	X,
} from "lucide-react";
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { TrialTaskNotice } from "@/chief-of-staff/trial";
import { AgentSystemPromptButton } from "@/components/agent-system-prompt-editor";
import { AgentWorkProgress } from "@/components/agent-work-progress";
import { showAppToast } from "@/components/app-toaster";
import { DesktopSidebarVisibilityButton } from "@/components/desktop-sidebar-visibility-button";
import {
	AgentConversationChatPanel,
	type AgentConversationChatPanelHandle,
} from "@/components/detail-panels/agent-conversation-chat-panel";
import { AgentRaisedPendingUserDecisionPanel } from "@/components/detail-panels/agent-raised-pending-user-decision-panel";
import { AgentSessionToolbarFocusedTaskProjectNarrowingButton } from "@/components/detail-panels/agent-session-toolbar-focused-task-project-narrowing-button";
import {
	AgentTerminalPanel,
	type PendingMainSessionHandoverEmptyTerminalState,
} from "@/components/detail-panels/agent-terminal-panel";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { DeferredRestorationHarnessNotificationReleaseBanner } from "@/components/detail-panels/deferred-restoration-harness-notification-release-banner";
import { type DiffLineComment, DiffViewerPanel } from "@/components/detail-panels/diff-viewer-panel";
import { FileTreePanel } from "@/components/detail-panels/file-tree-panel";
import { MobileFocusedTaskCardHeader } from "@/components/detail-panels/mobile-focused-task-card-header";
import { NativeSessionTransportControl } from "@/components/detail-panels/native-session-transport-control";
import { PromptLibraryPanel } from "@/components/detail-panels/prompt-library-panel";
import { QueuedTaskPromptDeliveryQueuePanel } from "@/components/detail-panels/queued-task-prompt-delivery-queue-panel";
import { ReadOnlyTaskConversationHistoryPanel } from "@/components/detail-panels/read-only-task-conversation-history-panel";
import { TaskConversationSessionsPanel } from "@/components/detail-panels/task-conversation-sessions-panel";
import { TaskConversationTranscriptDocumentReaderPanel } from "@/components/detail-panels/task-conversation-transcript-document-reader-panel";
import { TaskCreationOriginSection } from "@/components/detail-panels/task-creation-origin-section";
import { TaskEditorCreationProgressNotice } from "@/components/detail-panels/task-editor-creation-progress-notice";
import { TaskEstimatedCostDetailPanel } from "@/components/detail-panels/task-estimated-cost-detail-panel";
import { TaskFileExchangePanel } from "@/components/detail-panels/task-file-exchange-panel";
import { TaskFilesPanel } from "@/components/detail-panels/task-files-panel";
import { TaskLongRunningProgressPanel } from "@/components/detail-panels/task-long-running-progress-panel";
import { TaskMainSessionPlanDownloadButton } from "@/components/detail-panels/task-main-session-plan-download-button";
import { TaskResourceUsageDetailPanel } from "@/components/detail-panels/task-resource-usage-detail-panel";
import type { TaskSessionContextOverviewMetadata } from "@/components/detail-panels/task-session-context-anchor-header";
import { TaskSessionInformationActions } from "@/components/detail-panels/task-session-information-actions";
import { TaskVisualizationArtifactsPanel } from "@/components/detail-panels/task-visualization-artifacts-panel";
import { TaskWorkbench } from "@/components/detail-panels/task-workbench";
import { TerminalMouseWheelScrollButtons } from "@/components/detail-panels/terminal-mouse-wheel-scroll-buttons";
import { ViewingSystemPanel } from "@/components/detail-panels/viewing-system-panel";
import { WorkUnitRelationNeighborhoodPanel } from "@/components/detail-panels/work-unit-relation-neighborhood-panel";
import { ExplorationThreadGraphPanel } from "@/components/exploration-thread-graph/exploration-thread-graph-panel";
import { SessionFindingsSection } from "@/components/findings/session-findings-section";
import { PostDeployVerificationEntryNavigationButton } from "@/components/post-deploy-verification/post-deploy-verification-entry-navigation-button";
import {
	queuedTaskPromptDeliveryQueueTabAnchorKey,
	taskDetailAnchorKey,
	VERIFICATION_ANCHOR_ATTR,
} from "@/components/post-deploy-verification/verification-anchor-registry";
import { TaskCardBodyVisualDensityProvider } from "@/components/task-card-body-visual-density-context";
import { buildTaskCardBusinessProps } from "@/components/task-card-business-props";
import {
	consumePendingOpenTaskProgressWorkbenchIntent,
	OPEN_TASK_PROGRESS_WORKBENCH_EVENT,
} from "@/components/task-long-running-progress-preview-button";
import { OtherSessionTaskMessageDraftNotice } from "@/components/task-message-draft/other-session-task-message-draft-notice";
import { TaskMessageComposer } from "@/components/task-message-draft/task-message-composer";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { useExpandedForegroundViewNavigation } from "@/expanded-foreground-view/expanded-foreground-view-context";
import type { ExpandedForegroundViewTarget } from "@/expanded-foreground-view/expanded-foreground-view-navigation";
import type { AgentConversationChatActionResult } from "@/hooks/use-agent-conversation-chat-runtime-actions";
import type { AgentConversationChatMessage } from "@/hooks/use-agent-conversation-chat-session";
import { useAgentRaisedPendingUserDecision } from "@/hooks/use-agent-raised-pending-user-decision";
import { useConversationSessionTurnProjection } from "@/hooks/use-conversation-session-turn-projection";
import {
	type TaskWorktreeGitMetadataPollCandidateInProject,
	useCrossProjectTaskWorktreeGitMetadataPolling,
} from "@/hooks/use-cross-project-task-worktree-git-metadata-polling";
import type { ExplorationThreadGraphData } from "@/hooks/use-exploration-thread-graph";
import { useFocusViewDesktopPanelArrangement } from "@/hooks/use-focus-view-desktop-panel-arrangement";
import { useIsMobile } from "@/hooks/use-is-mobile";
import {
	type MobileFocusViewCollapsibleControls,
	MobileFocusViewCollapsibleControlsProvider,
	useMobileFocusViewCollapsibleControls,
} from "@/hooks/use-mobile-focus-view-collapsible-controls";
import { MobileFocusViewIdleCollapseControllerProvider } from "@/hooks/use-mobile-focus-view-idle-collapse-controller";
import { usePageActive } from "@/hooks/use-page-activity";
import type { StoredPrompt } from "@/hooks/use-prompt-library";
import { useQueuedTaskPromptDeliveryQueueController } from "@/hooks/use-queued-task-prompt-delivery-queue-controller";
import { useQueuedTaskPromptDeliveryRestartReminder } from "@/hooks/use-queued-task-prompt-delivery-restart-reminder";
import type { TaskMessageDraftTarget } from "@/hooks/use-task-message-draft";
import { useTaskVisualizationArtifacts } from "@/hooks/use-task-visualization-artifacts";
import type { TaskWorkbenchModule } from "@/resize/focus-view-desktop-panel-arrangement";
import { ResizableBottomPane } from "@/resize/resizable-bottom-pane";
import { ResizeHandle } from "@/resize/resize-handle";
import { clampBetween } from "@/resize/resize-persistence";
import {
	MAX_DETAIL_TERMINAL_PANEL_WIDTH_PX,
	MIN_DETAIL_DIFF_PANEL_WIDTH_PX,
	MIN_DETAIL_TERMINAL_PANEL_WIDTH_PX,
	useCardDetailLayout,
} from "@/resize/use-card-detail-layout";
import { useResizeDrag } from "@/resize/use-resize-drag";
import {
	type QueuedTaskPromptDeliveryCountIndicator,
	summarizeQueuedTaskPromptDeliveryCountIndicator,
} from "@/runtime/queued-task-prompt-delivery-status-wording";
import { startTaskFileDownload } from "@/runtime/task-file-download-query";
import type {
	InitialPromptRecovery,
	RuntimeAgentId,
	RuntimeAgentSessionTransport,
	RuntimeConfigResponse,
	RuntimeExploratoryFindingEntry,
	RuntimeInitiative,
	RuntimeProjectSummary,
	RuntimeTaskChatMessage,
	RuntimeTaskSessionMode,
	RuntimeTaskSessionSummary,
	RuntimeTaskTerminalDeliveryContention,
	RuntimeWorkspaceChangesMode,
} from "@/runtime/types";
import { useRuntimeWorkspaceChanges } from "@/runtime/use-runtime-workspace-changes";
import { serializeTaskMessageDraftKey } from "@/state/task-message-draft-session";
import { useTaskWorkspaceInfoValue, useTaskWorkspaceStateVersionValue } from "@/stores/workspace-metadata-store";
import { describeTerminalDeliveryContention } from "@/terminal/terminal-delivery-contention-notice";
import { stashTerminalInputBoxToPromptLibrary } from "@/terminal/terminal-input-box-stash-shortcut";
import { useTerminalThemeColors } from "@/terminal/theme-colors";
import type { BoardCard, CardSelection } from "@/types";
import {
	type AgentInputShortcutInsertionFocusHandle,
	shouldHandOffKeyboardFocusToAgentEntryNow,
} from "@/utils/keyboard-focus-handoff-to-agent-entry";
import { isLocalhostAccess } from "@/utils/localhost-detection";
import { matchesMobileViewportNow } from "@/utils/mobile-viewport-breakpoint";
import { isSafePeerGrantIdFormat } from "@/utils/peer-kanban-instance-access-presentation";
import { isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer } from "@/utils/peer-task-claim-card-presentation";
import { useUnmount, useWindowEvent } from "@/utils/react-use";
import { resolveTaskAgentSessionLaunchHistoryEvidence } from "@/utils/task-agent-session-launch-history-evidence";

// We still poll the open detail diff because line content can change without changing
// the overall file or line counts that drive the shared workspace metadata stream.
// 2.5s（而非每秒）：服务端 getWorkspaceChanges* 已对三种 diff 变体做了 stateKey 缓存，空闲工作树上的
// 轮询坍缩为一次廉价的 fingerprint 比对；每秒一次的 tRPC 往返 + payload stringify 仍是纯浪费，2.5s
// 兼顾新鲜度与开销。轮询本身已受门控（仅当前选中且可见、非 git 历史面板、非 trash 列的卡片）。
const DETAIL_DIFF_POLL_INTERVAL_MS = 2_500;
const DIFF_MODE_ACTIVE_BACKGROUND = "color-mix(in srgb, var(--color-surface-3) 80%, var(--color-text-primary))";

function isTypingTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) {
		return false;
	}
	return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;
}

function isEventInsideDialog(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("[role='dialog']") !== null;
}

/** Shared factory for the three horizontal resize-drag handlers in the detail view. */
function useResizeHandler(
	containerRef: React.RefObject<HTMLDivElement | null>,
	ratio: number,
	setRatio: (r: number) => void,
	startDrag: ReturnType<typeof useResizeDrag>["startDrag"],
	invert = false,
): (event: ReactMouseEvent<HTMLDivElement>) => void {
	return useCallback(
		(event: ReactMouseEvent<HTMLDivElement>) => {
			const container = containerRef.current;
			if (!container) {
				return;
			}
			const containerWidth = Math.max(container.offsetWidth, 1);
			const startX = event.clientX;
			const sign = invert ? -1 : 1;
			const applyDelta = (pointerX: number) => {
				setRatio(ratio + sign * ((pointerX - startX) / containerWidth));
			};
			startDrag(event, { axis: "x", cursor: "ew-resize", onMove: applyDelta, onEnd: applyDelta });
		},
		[containerRef, ratio, setRatio, startDrag, invert],
	);
}

/** Vertical sibling of `useResizeHandler` for top/bottom splits (offsetHeight + clientY). */
function useVerticalResizeHandler(
	containerRef: React.RefObject<HTMLDivElement | null>,
	ratio: number,
	setRatio: (r: number) => void,
	startDrag: ReturnType<typeof useResizeDrag>["startDrag"],
): (event: ReactMouseEvent<HTMLDivElement>) => void {
	return useCallback(
		(event: ReactMouseEvent<HTMLDivElement>) => {
			const container = containerRef.current;
			if (!container) {
				return;
			}
			const containerHeight = Math.max(container.offsetHeight, 1);
			const startY = event.clientY;
			const applyDelta = (pointerY: number) => {
				setRatio(ratio + (pointerY - startY) / containerHeight);
			};
			startDrag(event, { axis: "y", cursor: "ns-resize", onMove: applyDelta, onEnd: applyDelta });
		},
		[containerRef, ratio, setRatio, startDrag],
	);
}

function clampTerminalPanelWidthToContainer(width: number, containerWidth: number): number {
	const maxWidth = Math.max(
		MIN_DETAIL_TERMINAL_PANEL_WIDTH_PX,
		Math.min(MAX_DETAIL_TERMINAL_PANEL_WIDTH_PX, containerWidth - MIN_DETAIL_DIFF_PANEL_WIDTH_PX),
	);
	return clampBetween(width, MIN_DETAIL_TERMINAL_PANEL_WIDTH_PX, maxWidth, true);
}

function usePixelResizeHandler(
	containerRef: React.RefObject<HTMLDivElement | null>,
	width: number,
	setWidth: (width: number) => void,
	startDrag: ReturnType<typeof useResizeDrag>["startDrag"],
): (event: ReactMouseEvent<HTMLDivElement>) => void {
	return useCallback(
		(event: ReactMouseEvent<HTMLDivElement>) => {
			const container = containerRef.current;
			if (!container) {
				return;
			}
			const containerWidth = Math.max(container.offsetWidth, 1);
			const startWidth = clampTerminalPanelWidthToContainer(width, containerWidth);
			const startX = event.clientX;
			const applyDelta = (pointerX: number) => {
				setWidth(clampTerminalPanelWidthToContainer(startWidth + pointerX - startX, containerWidth));
			};
			startDrag(event, { axis: "x", cursor: "ew-resize", onMove: applyDelta, onEnd: applyDelta });
		},
		[containerRef, width, setWidth, startDrag],
	);
}

function SkeletonLine({ width, mb }: { width: string; mb?: boolean }): React.ReactElement {
	return <div className={cn("kb-skeleton h-[13px] rounded-sm", mb && "mb-[7px]")} style={{ width }} />;
}

function SkeletonFileRow({ width }: { width: string }): React.ReactElement {
	return (
		<div className="mb-0.5 flex items-center gap-2 px-2 py-1.5">
			<div className="kb-skeleton h-3 w-3 rounded-sm" />
			<div className="kb-skeleton h-[13px] rounded-sm" style={{ width }} />
		</div>
	);
}

function WorkspaceChangesLoadingPanel({ panelFlex }: { panelFlex: string }): React.ReactElement {
	return (
		<div className="flex min-h-0 min-w-0 bg-surface-0" style={{ flex: "1.6 1 0" }}>
			<div className="flex flex-1 flex-col border-r border-divider">
				<div className="px-2.5 pt-2.5 pb-1.5">
					<div className="mb-2.5 flex items-center gap-2">
						<div className="kb-skeleton h-3.5 rounded-sm" style={{ width: "62%" }} />
						<div className="kb-skeleton h-4 w-[42px] rounded-full" />
					</div>
					<SkeletonLine width="92%" mb />
					<SkeletonLine width="84%" mb />
					<SkeletonLine width="95%" mb />
					<SkeletonLine width="79%" mb />
					<SkeletonLine width="88%" mb />
					<SkeletonLine width="76%" />
				</div>
				<div className="flex-1" />
			</div>
			<div className="flex flex-col px-2 py-2.5" style={{ flex: panelFlex }}>
				<SkeletonFileRow width="61%" />
				<SkeletonFileRow width="70%" />
				<SkeletonFileRow width="53%" />
				<div className="flex-1" />
			</div>
		</div>
	);
}

function BottomTerminalSection({
	taskId,
	workspaceId,
	summary,
	onSummary,
	onClose,
	subtitle,
	terminalThemeColors,
	onConnectionReady,
	agentCommand,
	onSendAgentCommand,
	paneHeight,
	onPaneHeightChange,
	onCollapse,
	isExpanded,
	onToggleExpand,
}: {
	taskId: string;
	workspaceId: string | null;
	summary: RuntimeTaskSessionSummary | null;
	onSummary: (summary: RuntimeTaskSessionSummary) => void;
	onClose: () => void;
	subtitle?: string | null;
	terminalThemeColors: { surfaceRaised: string; textPrimary: string };
	onConnectionReady?: (taskId: string) => void;
	agentCommand?: string | null;
	onSendAgentCommand?: () => void;
	paneHeight?: number;
	onPaneHeightChange?: (height: number) => void;
	onCollapse?: () => void;
	isExpanded?: boolean;
	onToggleExpand?: () => void;
}): React.ReactElement {
	return (
		<ResizableBottomPane
			minHeight={200}
			initialHeight={paneHeight}
			onHeightChange={onPaneHeightChange}
			onCollapse={onCollapse}
			isExpanded={isExpanded}
		>
			<div className="flex min-h-0 min-w-0 flex-1 flex-col px-3">
				<TerminalDeliveryContentionBanner
					taskId={taskId}
					workspaceId={workspaceId}
					contention={summary?.terminalDeliveryContention ?? null}
				/>
				<DeferredRestorationHarnessNotificationReleaseBanner
					taskId={taskId}
					workspaceId={workspaceId}
					isEnabled={summary?.agentId === "claude"}
				/>
				<AgentTerminalPanel
					taskId={taskId}
					workspaceId={workspaceId}
					summary={summary}
					onSummary={onSummary}
					showSessionToolbar={false}
					autoFocus
					// 本区块只由 CardDetailView 渲染；Focus View 打开期间组合根注册切卡热键 alt+↑/↓，故放行成立。
					isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView
					onClose={onClose}
					minimalHeaderTitle="Terminal"
					minimalHeaderSubtitle={subtitle}
					panelBackgroundColor="var(--color-surface-1)"
					terminalBackgroundColor={terminalThemeColors.surfaceRaised}
					cursorColor={terminalThemeColors.textPrimary}
					onConnectionReady={onConnectionReady}
					agentCommand={agentCommand}
					onSendAgentCommand={onSendAgentCommand}
					isExpanded={isExpanded}
					onToggleExpand={onToggleExpand}
				/>
			</div>
		</ResizableBottomPane>
	);
}

// 程序化投递正等着这个输入框腾出来时的挂起可见性（计划 §4.4）。摆在终端正上方，因为要说的正是
// 「你手上这个框」的事；`terminalDeliveryContention` 为空时整块不渲染，日常不占任何高度。
function TerminalDeliveryContentionBanner({
	taskId,
	workspaceId,
	contention,
}: {
	taskId: string;
	workspaceId: string | null;
	contention: RuntimeTaskTerminalDeliveryContention | null;
}): React.ReactElement | null {
	const [isStashInFlight, setIsStashInFlight] = useState(false);
	const notice = describeTerminalDeliveryContention(contention);
	if (!notice) {
		return null;
	}
	return (
		<div className="mb-1 flex items-start gap-2 rounded-md border border-status-orange/30 bg-status-orange/10 px-2 py-1.5 text-xs text-status-orange">
			<CirclePause size={13} className="mt-0.5 shrink-0" />
			<div className="min-w-0 flex-1">
				<div className="font-medium">{notice.headline}</div>
				<div className="mt-0.5 text-text-secondary">{notice.detail}</div>
			</div>
			{notice.shouldOfferStashAndYieldAction && workspaceId ? (
				<Button
					variant="default"
					size="xs"
					disabled={isStashInFlight}
					onClick={() => {
						setIsStashInFlight(true);
						void stashTerminalInputBoxToPromptLibrary({ workspaceId, taskId }).finally(() => {
							setIsStashInFlight(false);
						});
					}}
				>
					{isStashInFlight ? "暂存中…" : "暂存我的输入并放行"}
				</Button>
			) : null}
		</div>
	);
}

function WorkspaceChangesEmptyPanel({ title }: { title: string }): React.ReactElement {
	return (
		<div className="flex min-h-0 min-w-0 bg-surface-0" style={{ flex: "1.6 1 0" }}>
			<div className="kb-empty-state-center flex-1">
				<div className="flex flex-col items-center justify-center gap-3 py-12 text-text-tertiary">
					<GitCompareArrows size={40} />
					<h3 className="font-semibold text-text-secondary">{title}</h3>
				</div>
			</div>
		</div>
	);
}

function WorkspaceChangesErrorPanel({
	error,
	onRetry,
	isRequestInFlight,
}: {
	error: Error;
	onRetry: () => void;
	isRequestInFlight: boolean;
}): React.ReactElement {
	return (
		<div className="flex min-h-0 min-w-0 flex-1 items-center justify-center bg-surface-0 p-6">
			<div className="max-w-md text-center">
				<h3 className="font-semibold text-status-red">Could not load changes</h3>
				<p className="mt-2 text-xs text-text-secondary">{error.message}</p>
				<Button variant="default" size="sm" className="mt-3" disabled={isRequestInFlight} onClick={onRetry}>
					{isRequestInFlight ? "Retrying..." : "Retry"}
				</Button>
			</div>
		</div>
	);
}

function WorkspaceChangesUnavailablePanel({
	isDoneTaskReadOnly = false,
}: {
	isDoneTaskReadOnly?: boolean;
}): React.ReactElement {
	return (
		<div className="flex min-h-0 min-w-0 flex-1 items-center justify-center bg-surface-0 p-6">
			<div className="max-w-md text-center text-text-tertiary">
				<GitCompareArrows size={40} className="mx-auto" />
				<h3 className="mt-3 font-semibold text-text-secondary">
					{isDoneTaskReadOnly ? "任务工作树不可用" : "Workspace changes unavailable"}
				</h3>
				<p className="mt-2 text-xs text-text-tertiary">
					{isDoneTaskReadOnly
						? "工作树已删除或尚不可用，已保存的任务工作台信息仍可查看。"
						: "Select an available workspace before loading its change history."}
				</p>
			</div>
		</div>
	);
}

function WorkspaceChangesStaleDataWarning({
	error,
	onRetry,
	isRequestInFlight,
}: {
	error: Error;
	onRetry: () => void;
	isRequestInFlight: boolean;
}): React.ReactElement {
	return (
		<div
			role="status"
			className="flex shrink-0 items-center gap-2 border-b border-status-orange/40 bg-status-orange/10 px-2.5 py-1.5 text-xs"
		>
			<AlertTriangle size={14} className="shrink-0 text-status-orange" />
			<div className="min-w-0 flex-1">
				<span className="font-medium text-status-orange">Changes may be out of date.</span>{" "}
				<span className="text-text-secondary">{error.message}</span>
			</div>
			<Button variant="ghost" size="sm" className="h-6 shrink-0" disabled={isRequestInFlight} onClick={onRetry}>
				{isRequestInFlight ? "Retrying..." : "Retry"}
			</Button>
		</div>
	);
}

type MobileTab =
	| "chat"
	| "progress"
	| "sessions"
	| "prompts"
	| "commands"
	| "queue"
	| "diff"
	| "files"
	| "task_files"
	| "visualizations";

const MOBILE_DEFAULT_TABS: { id: MobileTab; label: string; icon: React.ReactElement }[] = [
	{ id: "chat", label: "Chat", icon: <MessageSquare size={14} /> },
	{ id: "progress", label: "进度", icon: <Activity size={14} /> },
	{ id: "sessions", label: "Sessions", icon: <List size={14} /> },
	{ id: "task_files", label: "任务文件", icon: <Files size={14} /> },
	{ id: "visualizations", label: "可视化", icon: <Monitor size={14} /> },
	{ id: "prompts", label: "Prompts", icon: <FileText size={14} /> },
	{ id: "commands", label: "Commands", icon: <SquareTerminal size={14} /> },
	{ id: "queue", label: "Queue", icon: <ListOrdered size={14} /> },
];

const MOBILE_WORKSPACE_CHANGES_TABS: { id: MobileTab; label: string; icon: React.ReactElement }[] = [
	{ id: "diff", label: "Diff", icon: <GitCompareArrows size={14} /> },
	{ id: "files", label: "Files", icon: <Files size={14} /> },
];

type DetailUtilityTab = "prompts" | "commands";

const DETAIL_UTILITY_TABS: { id: DetailUtilityTab; label: string; icon: React.ReactElement }[] = [
	{ id: "prompts", label: "Prompts", icon: <FileText size={14} /> },
	{ id: "commands", label: "Commands", icon: <SquareTerminal size={14} /> },
];

function isDetailUtilityTab(tab: MobileTab): tab is DetailUtilityTab {
	return tab === "prompts" || tab === "commands";
}

// Queue 模块与移动端 Queue 页签上的计数角标。有失败条目时转红；有重启后待确认或未确认送达条目时转 warning 色。
function QueuedTaskPromptDeliveryCountBadge({
	indicator,
}: {
	indicator: QueuedTaskPromptDeliveryCountIndicator;
}): React.ReactElement | null {
	if (indicator.pendingCount === 0 && !indicator.hasFailedEntries && !indicator.hasUnconfirmedEntries) {
		return null;
	}
	// 红色只给确定没送达的失败；「未确认送达」是可能已送达，转 warning 色，避免诱导重发。
	const toneClass = indicator.hasFailedEntries
		? "bg-status-red/20 text-status-red"
		: indicator.hasEntriesAwaitingReconfirmationAfterRestart || indicator.hasUnconfirmedEntries
			? "bg-status-orange/20 text-status-orange"
			: "bg-accent/20 text-accent";
	return (
		<span
			className={cn(
				"inline-flex min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-4",
				toneClass,
			)}
			title={
				indicator.hasEntriesAwaitingReconfirmationAfterRestart
					? "Queued before Kanban restarted — check whether they are still needed"
					: indicator.hasFailedEntries
						? "有消息确定未送达"
						: indicator.hasUnconfirmedEntries
							? "有消息未确认送达：请先在会话里查看，不要直接重发"
							: `${indicator.pendingCount} queued prompt${indicator.pendingCount === 1 ? "" : "s"}`
			}
		>
			{indicator.pendingCount > 0 ? indicator.pendingCount : "!"}
		</span>
	);
}

function MobileDetailTabBar({
	activeTab,
	onTabChange,
	showWorkspaceChangesTabs,
	queuedPromptTaskId,
	queuedPromptCountIndicator,
}: {
	activeTab: MobileTab;
	onTabChange: (tab: MobileTab) => void;
	showWorkspaceChangesTabs: boolean;
	queuedPromptTaskId: string;
	queuedPromptCountIndicator: QueuedTaskPromptDeliveryCountIndicator;
}): React.ReactElement {
	const tabs = showWorkspaceChangesTabs
		? [...MOBILE_DEFAULT_TABS, ...MOBILE_WORKSPACE_CHANGES_TABS]
		: MOBILE_DEFAULT_TABS;
	return (
		<div className="flex items-center overflow-x-auto border-b border-border" style={{ minHeight: 36 }}>
			{tabs.map((tab) => (
				<button
					key={tab.id}
					type="button"
					className={cn(
						"relative flex flex-1 shrink-0 items-center justify-center gap-1.5 px-2 py-2 text-xs font-medium transition-colors",
						activeTab === tab.id ? "text-accent" : "text-text-secondary",
					)}
					onClick={() => onTabChange(tab.id)}
					{...(tab.id === "queue"
						? { [VERIFICATION_ANCHOR_ATTR]: queuedTaskPromptDeliveryQueueTabAnchorKey(queuedPromptTaskId) }
						: {})}
				>
					{tab.icon}
					{tab.label}
					{tab.id === "queue" ? (
						<QueuedTaskPromptDeliveryCountBadge indicator={queuedPromptCountIndicator} />
					) : null}
					{activeTab === tab.id ? <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-accent" /> : null}
				</button>
			))}
		</div>
	);
}

function DetailUtilityTabList({
	activeTab,
	onTabChange,
	compact = false,
}: {
	activeTab: DetailUtilityTab;
	onTabChange: (tab: DetailUtilityTab) => void;
	compact?: boolean;
}): React.ReactElement {
	if (compact)
		return (
			<div
				role="tablist"
				aria-label="工具内部导航"
				className="inline-flex shrink-0 items-center gap-0.5 rounded-sm border border-border bg-surface-0 p-0.5"
			>
				{DETAIL_UTILITY_TABS.map((tab) => (
					<button
						key={tab.id}
						type="button"
						role="tab"
						aria-selected={activeTab === tab.id}
						className={cn(
							"inline-flex h-5 shrink-0 items-center rounded-sm px-1.5 text-[11px] font-medium transition-colors",
							activeTab === tab.id
								? "bg-surface-3 text-text-primary"
								: "text-text-secondary hover:text-text-primary",
						)}
						onClick={() => onTabChange(tab.id)}
					>
						{tab.label}
					</button>
				))}
			</div>
		);
	return (
		<div
			role="tablist"
			aria-label="Task detail utility panel"
			className="flex min-w-0 items-center gap-0.5 overflow-x-auto"
		>
			{DETAIL_UTILITY_TABS.map((tab) => (
				<button
					key={tab.id}
					type="button"
					role="tab"
					aria-selected={activeTab === tab.id}
					className={cn(
						"inline-flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-sm px-2 text-xs font-medium transition-colors",
						activeTab === tab.id
							? "bg-surface-3 text-text-primary"
							: "text-text-secondary hover:bg-surface-3 hover:text-text-primary",
					)}
					onClick={() => onTabChange(tab.id)}
				>
					{tab.icon}
					<span className="truncate">{tab.label}</span>
				</button>
			))}
		</div>
	);
}

function DiffModeButton({
	active,
	onClick,
	children,
}: {
	active: boolean;
	onClick: () => void;
	children: React.ReactNode;
}): React.ReactElement {
	return (
		<Button
			variant="ghost"
			size="sm"
			onClick={onClick}
			aria-pressed={active}
			className="h-5 rounded-sm text-xs"
			style={
				active
					? {
							backgroundColor: DIFF_MODE_ACTIVE_BACKGROUND,
							color: "var(--color-text-primary)",
						}
					: undefined
			}
		>
			{children}
		</Button>
	);
}

function DiffToolbar({
	headerEndActions,
	mode,
	onModeChange,
	isExpanded,
	onToggleExpand,
	hideExpand,
}: {
	headerEndActions?: ReactNode;
	mode: RuntimeWorkspaceChangesMode;
	onModeChange: (mode: RuntimeWorkspaceChangesMode) => void;
	isExpanded: boolean;
	onToggleExpand: () => void;
	hideExpand?: boolean;
}): React.ReactElement {
	return (
		<div className="flex items-center gap-1 border-b border-divider px-2 py-1">
			{isExpanded ? (
				<Button
					variant="ghost"
					size="sm"
					icon={<X size={14} />}
					onClick={onToggleExpand}
					className="h-5"
					aria-label="Collapse expanded diff view"
				/>
			) : null}
			<div className="inline-flex items-center gap-0.5 rounded-md p-0.5">
				<DiffModeButton active={mode === "working_copy"} onClick={() => onModeChange("working_copy")}>
					All Changes
				</DiffModeButton>
				<DiffModeButton active={mode === "last_turn"} onClick={() => onModeChange("last_turn")}>
					Last Turn
				</DiffModeButton>
			</div>
			{!hideExpand ? (
				<Button
					variant="ghost"
					size="sm"
					icon={isExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
					onClick={onToggleExpand}
					className="ml-auto h-5"
					aria-label={isExpanded ? "Collapse split diff view" : "Expand split diff view"}
				/>
			) : null}
			{headerEndActions}
		</div>
	);
}

export function CardDetailView({
	taskLookupWorkbenchContent,
	mobileFocusViewControls,
	onOpenPermanentlyDeletedTaskHistory,
	onBackToBoard,
	selection,
	currentProjectId,
	boardScopeFocusedTaskProject,
	onNarrowToFocusedTaskProject,
	workspacePath,
	resolveTaskWorkspaceAbsoluteDirectoryPath,
	taskIdsOnBoard,
	selectedAgentId = null,
	runtimeConfig = null,
	sessionSummary,
	taskSessions,
	onSessionSummary,
	onStartTask,
	onEditTask,
	onSaveTaskTitle,
	onAgentCommitTask,
	onAgentOpenPrTask,
	onMoveReviewCardToTrash,
	onMoveReviewCardToValidation,
	onMoveCardToReview,
	onRestoreTaskFromTrash,
	onStartFreshTaskSessionWithOriginalPrompt,
	onDeleteTask,
	onRequestPinToTaskPinboard,
	onUnpinFromTaskPinboard,
	initiatives,
	onSetTaskInitiative,
	onSetTaskShelvingState,
	agentCommitTaskLoadingById,
	agentOpenPrTaskLoadingById,
	moveToTrashLoadingById,
	moveToReviewLoadingById,
	onAddReviewComments,
	onSendReviewComments,
	onSendAgentConversationChatMessage,
	onCancelAgentConversationChatTurn,
	onControlNativeChatSession,
	onResolveTaskAgentUserDecision,
	onLoadAgentConversationChatMessages,
	latestAgentConversationChatMessage,
	streamedAgentConversationChatMessages,
	onMoveToTrash,
	isMoveToTrashLoading,
	onMoveToValidation,
	isMoveToValidationLoading,
	gitHistoryPanel,
	onCloseGitHistory,
	bottomTerminalOpen,
	bottomTerminalTaskId,
	bottomTerminalSummary,
	bottomTerminalSubtitle,
	onBottomTerminalClose,
	onBottomTerminalCollapse,
	bottomTerminalPaneHeight,
	onBottomTerminalPaneHeightChange,
	onBottomTerminalConnectionReady,
	bottomTerminalAgentCommand,
	onBottomTerminalSendAgentCommand,
	isBottomTerminalExpanded,
	onBottomTerminalToggleExpand,
	isDocumentVisible = true,
	taskFilesRequest,
	isTaskChangesSidebarOpen = false,
	isFocusViewTaskListSidebarHidden = false,
	onToggleFocusViewTaskListSidebar,
	isFocusViewWorkbenchSidebarHidden = false,
	onFocusViewWorkbenchSidebarHiddenChange,
	isDiffExpanded: controlledIsDiffExpanded,
	onDiffExpandedChange,
	onCreateTaskConversationSession,
	taskChatMessagesByTaskId,
	taskChatGapRevisionByTaskId,
	isRuntimeDisconnected = false,
	exploratoryFindings,
	explorationThreadGraph,
	runtimeStreamSnapshotGeneration = 0,
	owningPeerKanbanInstance = null,
	isPeerInstanceTemporarilyDisconnected = false,
	onForceRecheckPeerConnection,
	onOpenPeerKanbanInstanceManagement,
}: {
	taskLookupWorkbenchContent?: React.ReactNode;
	isFocusViewTaskListSidebarHidden?: boolean;
	onToggleFocusViewTaskListSidebar?: () => void;
	isFocusViewWorkbenchSidebarHidden?: boolean;
	onFocusViewWorkbenchSidebarHiddenChange?: (hidden: boolean) => void;
	isDiffExpanded?: boolean;
	onDiffExpandedChange?: (expanded: boolean) => void;
	mobileFocusViewControls?: MobileFocusViewCollapsibleControls;
	onOpenPermanentlyDeletedTaskHistory?: () => void;
	onBackToBoard?: () => void;
	selection: CardSelection;
	currentProjectId: string | null;
	boardScopeFocusedTaskProject?: RuntimeProjectSummary | null;
	onNarrowToFocusedTaskProject?: () => void;
	workspacePath?: string | null;
	resolveTaskWorkspaceAbsoluteDirectoryPath?: (task: BoardCard) => Promise<string | null>;
	/** 看板上此刻存在的任务 id。Prompt Library 靠它认出「归属任务已被删掉」的孤儿条目。 */
	taskIdsOnBoard?: ReadonlySet<string> | null;
	selectedAgentId?: RuntimeAgentId | null;
	runtimeConfig?: RuntimeConfigResponse | null;
	sessionSummary: RuntimeTaskSessionSummary | null;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	onSessionSummary: (summary: RuntimeTaskSessionSummary) => void;
	onStartTask?: (taskId: string) => void;
	onEditTask?: (card: BoardCard) => void;
	onSaveTaskTitle?: (taskId: string, title: string | undefined, taskSubtitle?: string) => void;
	onAgentCommitTask?: (taskId: string) => void;
	onAgentOpenPrTask?: (taskId: string) => void;
	onMoveReviewCardToTrash?: (taskId: string) => void;
	onMoveReviewCardToValidation?: (taskId: string) => void;
	// 手动把 In Progress 卡翻入 Review（仅终端 agent；by-id，路由到 column-context-panel 的 in_progress section）。
	onMoveCardToReview?: (taskId: string) => void;
	onRestoreTaskFromTrash?: (taskId: string) => void;
	// 「对话从未建立」时以卡片原 prompt 全新开局（终端面板的恢复提示条调用；面板负责先让人确认 prompt）。
	onStartFreshTaskSessionWithOriginalPrompt?: (taskId: string, confirmation?: InitialPromptRecovery) => Promise<void>;
	onDeleteTask?: (taskId: string) => void;
	// Task Pinboard：Focus View 主卡上的置顶 / 取消置顶与搁置。
	onRequestPinToTaskPinboard?: (taskId: string) => void;
	onUnpinFromTaskPinboard?: (taskId: string) => void;
	initiatives?: readonly RuntimeInitiative[];
	onSetTaskInitiative?: (taskId: string, initiativeId: string | null) => void;
	onSetTaskShelvingState?: (taskId: string, isShelved: boolean) => void;
	agentCommitTaskLoadingById?: Record<string, boolean>;
	agentOpenPrTaskLoadingById?: Record<string, boolean>;
	moveToTrashLoadingById?: Record<string, boolean>;
	moveToReviewLoadingById?: Record<string, boolean>;
	onAddReviewComments?: (taskId: string, text: string) => void;
	onSendReviewComments?: (taskId: string, text: string) => void;
	onSendAgentConversationChatMessage?: (
		taskId: string,
		text: string,
		options?: { mode?: RuntimeTaskSessionMode },
	) => Promise<AgentConversationChatActionResult>;
	onCancelAgentConversationChatTurn?: (taskId: string) => Promise<{ ok: boolean; message?: string }>;
	onControlNativeChatSession?: (action: "stop" | "restart") => Promise<AgentConversationChatActionResult>;
	onResolveTaskAgentUserDecision?: (
		taskId: string,
		decisionId: string,
		optionId: string | null,
		answers?: Record<string, string[]>,
	) => Promise<{ ok: boolean; message?: string }>;
	onLoadAgentConversationChatMessages?: (taskId: string) => Promise<AgentConversationChatMessage[] | null>;
	latestAgentConversationChatMessage?: AgentConversationChatMessage | null;
	streamedAgentConversationChatMessages?: AgentConversationChatMessage[] | null;
	onMoveToTrash: () => void;
	isMoveToTrashLoading?: boolean;
	onMoveToValidation?: () => void;
	isMoveToValidationLoading?: boolean;
	gitHistoryPanel?: ReactNode;
	onCloseGitHistory?: () => void;
	bottomTerminalOpen: boolean;
	bottomTerminalTaskId: string | null;
	bottomTerminalSummary: RuntimeTaskSessionSummary | null;
	bottomTerminalSubtitle?: string | null;
	onBottomTerminalClose: () => void;
	onBottomTerminalCollapse?: () => void;
	bottomTerminalPaneHeight?: number;
	onBottomTerminalPaneHeightChange?: (height: number) => void;
	onBottomTerminalConnectionReady?: (taskId: string) => void;
	bottomTerminalAgentCommand?: string | null;
	onBottomTerminalSendAgentCommand?: () => void;
	isBottomTerminalExpanded?: boolean;
	onBottomTerminalToggleExpand?: () => void;
	isDocumentVisible?: boolean;
	taskFilesRequest?: { identity: string };
	isTaskChangesSidebarOpen?: boolean;
	onCreateTaskConversationSession?: (input: {
		agentId: RuntimeAgentId;
		sessionRole?: "by_the_way" | "task_collaborator";
		initialUserQuestion: string;
		contextSource: "started_from_scratch" | "forked_from_main_current_turn";
		expectedTaskIncarnationCreatedAtEpochMs?: number;
		contextSourceTaskConversationSessionId?: string;
		mainSessionOriginTurnNumber: number;
		mainSessionOriginUserMessagePreview: string | null;
	}) => Promise<{ ok: boolean; message?: string; taskConversationSessionId?: string }>;
	taskChatMessagesByTaskId?: Record<string, RuntimeTaskChatMessage[]>;
	taskChatGapRevisionByTaskId?: Record<string, number>;
	isRuntimeDisconnected?: boolean;
	// Exploratory findings 的 workspace 级集合（M2，App 侧 use-exploratory-findings 归并结果）：
	// 「本会话 findings」切片与聊天消息「存为 finding」查重共用同一份；undefined =
	// 无 findings 上下文（两者都不渲染 affordance），null = 尚未加载。
	exploratoryFindings?: RuntimeExploratoryFindingEntry[] | null;
	// exploration thread graph（B.2）：当前卡片那张图的编排结果（App 侧 use-exploration-thread-graph）。
	// undefined = 无图上下文，面板不渲染。
	explorationThreadGraph?: ExplorationThreadGraphData;
	// 流（重）连握手代数：每次快照递增。断连窗口的变更不补发，拼进 turn 投影的 refreshKey
	// 让重连后重拉一次对齐。
	runtimeStreamSnapshotGeneration?: number;
	// 跨实例项目归属与临时断连状态：用于只读/非 act_as_user 档位默认进入文档阅读模式，以及断连期禁用写操作。
	owningPeerKanbanInstance?: RuntimeProjectSummary["owningPeerKanbanInstance"] | null;
	isPeerInstanceTemporarilyDisconnected?: boolean;
	onForceRecheckPeerConnection?: () => void;
	onOpenPeerKanbanInstanceManagement?: (
		peerId: string,
		options?: {
			expandEndpoints?: boolean;
			highlightReason?: "permission_upgrade" | "disconnected" | "access_denied" | null;
		},
	) => void;
}): React.ReactElement {
	const isMobile = useIsMobile();
	// 统一任务视图的宿主（App 提供；单测里独立挂载时没有，左栏留空）。
	const viewingSystemHost = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const foregroundView = useExpandedForegroundViewNavigation();
	const foregroundBelongsToThisTask =
		foregroundView?.ownerSurfaceId !== null &&
		foregroundView?.target?.workspaceId === currentProjectId &&
		foregroundView.target.taskId === selection.card.id &&
		foregroundView.target.taskIncarnationCreatedAtEpochMs === selection.card.createdAt;
	const isMovedOutTaskReadOnly = isTaskCardMovedOutToPeerInstance(selection.card);
	const isDoneTaskReadOnly = selection.column.id === "trash" || isMovedOutTaskReadOnly;
	// 失败关闭：远端项目只有在明确拿到 act_as_user 权限档位且协议版本兼容时才开放实时交互终端；
	// read、operate、协议版本不兼容或权限档位未知（null）均默认走文档阅读模式，绝不在临时断连时卸载文档面板去盲连终端。
	const isPeerInstanceProtocolVersionIncompatible =
		owningPeerKanbanInstance != null && owningPeerKanbanInstance.peerProtocolVersionCompatible === false;
	const isPeerInstanceReadOnlyGrant =
		owningPeerKanbanInstance != null &&
		(owningPeerKanbanInstance.grantedPermissionLevel === "read" ||
			owningPeerKanbanInstance.grantedPermissionLevel == null ||
			isPeerInstanceProtocolVersionIncompatible);
	const isPeerInstanceTerminalAccessWithheld =
		owningPeerKanbanInstance != null &&
		(owningPeerKanbanInstance.grantedPermissionLevel !== "act_as_user" || isPeerInstanceProtocolVersionIncompatible);
	const isPeerInstanceWriteDisabled = isPeerInstanceReadOnlyGrant || isPeerInstanceTemporarilyDisconnected;
	const taskFilesUnavailable = looksLikePeerKanbanInstanceQualifiedWorkspaceId(currentProjectId ?? "")
		? !owningPeerKanbanInstance || isPeerInstanceTemporarilyDisconnected
			? "所属设备暂时断开连接，请重新连接后重试。"
			: isPeerInstanceProtocolVersionIncompatible || !owningPeerKanbanInstance.supportsTaskWorkspaceFiles
				? "请升级任务所属设备的看板以使用任务文件。"
				: owningPeerKanbanInstance.grantedPermissionLevel !== "act_as_user"
					? "查看任务文件需要所属设备授予「视同本人」权限。"
					: null
		: null;
	const isTaskExecutionWriteDisabled = isDoneTaskReadOnly || isPeerInstanceWriteDisabled;
	const peerTranscriptReaderScrollContainerRef = useRef<HTMLElement | null>(null);
	const desktopArrangement = useFocusViewDesktopPanelArrangement();
	const isWorkbenchBelowAgent = desktopArrangement.arrangement === "agent_above_workbench_below";
	const mobileFocusedTaskIdentity = JSON.stringify([currentProjectId, selection.card.id]);
	// 移动端详情页会卸载左栏 ViewingSystemPanel，远端项目又不走本机 workspaceMetadata 推流；
	// 针对当前聚焦的远端非 Backlog 任务保留单条目轻量轮询，保证移动端卡头展示完整 Git 摘要。
	const mobilePeerFocusedTaskGitMetadataPollEntries = useMemo<
		readonly TaskWorktreeGitMetadataPollCandidateInProject[]
	>(
		() =>
			isMobile && owningPeerKanbanInstance !== null && currentProjectId !== null && selection.column.id !== "backlog"
				? [
						{
							workspaceId: currentProjectId,
							entry: { taskId: selection.card.id, columnId: selection.column.id },
						},
					]
				: [],
		[isMobile, owningPeerKanbanInstance, currentProjectId, selection.card.id, selection.column.id],
	);
	useCrossProjectTaskWorktreeGitMetadataPolling({
		entriesInProjects: mobilePeerFocusedTaskGitMetadataPollEntries,
		currentProjectId,
	});
	const localMobileFocusViewControls = useMobileFocusViewCollapsibleControls({
		enabled: mobileFocusViewControls === undefined && isMobile,
		focusedTaskIdentity: mobileFocusedTaskIdentity,
		isDocumentVisible,
	});
	const mobileControls = mobileFocusViewControls ?? localMobileFocusViewControls;
	const mobileFocusViewIdleCollapseController = mobileControls.idleCollapseController;
	const mobileFocusViewRootRef = mobileFocusViewControls ? undefined : mobileControls.focusViewRootRef;
	const [mobileHeaderToolbarElement, setMobileHeaderToolbarElement] = useState<HTMLDivElement | null>(null);
	const [mobileTab, setMobileTab] = useState<MobileTab>("chat");
	const [detailUtilityTab, setDetailUtilityTab] = useState<DetailUtilityTab>("prompts");
	const [workbenchModuleSelectionRequest, setWorkbenchModuleSelectionRequest] = useState<{
		slot: 0 | 1;
		module: TaskWorkbenchModule;
		requestKey: number;
		persistSelection: boolean;
	}>();
	const [visualizationOverridesWorkspaceChanges, setVisualizationOverridesWorkspaceChanges] = useState(false);
	const focusedTaskIdentityForSessionCreation = JSON.stringify([
		currentProjectId,
		selection.card.id,
		selection.card.createdAt,
	]);
	const latestFocusedTaskIdentityForSessionCreation = useRef(focusedTaskIdentityForSessionCreation);
	latestFocusedTaskIdentityForSessionCreation.current = focusedTaskIdentityForSessionCreation;
	const workbenchModuleSelectionRequestSequence = useRef(0);
	const foregroundResponsiveLayoutHandoff = useRef<{
		viewKind: ExpandedForegroundViewTarget["viewKind"];
		isMobile: boolean;
	} | null>(null);
	useEffect(() => {
		const previousForegroundLayout = foregroundResponsiveLayoutHandoff.current;
		// 后退可能先于 useIsMobile 的媒体事件到达，按当前视口补齐最后一次布局交接。
		const viewportIsMobile = matchesMobileViewportNow();
		const currentForegroundKind = foregroundBelongsToThisTask ? foregroundView?.target?.viewKind : undefined;
		foregroundResponsiveLayoutHandoff.current = currentForegroundKind
			? { viewKind: currentForegroundKind, isMobile: viewportIsMobile }
			: null;
		if (!previousForegroundLayout || previousForegroundLayout.isMobile === viewportIsMobile) return;
		const foregroundKind = currentForegroundKind ?? previousForegroundLayout.viewKind;
		if (viewportIsMobile) setMobileTab(foregroundKind === "task_visualization" ? "visualizations" : "sessions");
		else
			setWorkbenchModuleSelectionRequest({
				slot: 1,
				module:
					foregroundKind === "task_visualization"
						? "task_visualizations"
						: foregroundKind === "task_relations"
							? "cross_task_relations"
							: "exploration_map",
				requestKey: ++workbenchModuleSelectionRequestSequence.current,
				persistSelection: false,
			});
	}, [isMobile, foregroundBelongsToThisTask, foregroundView?.target]);
	const showAutomaticVisualizationPreview = useCallback(() => {
		if (!isMobile) onFocusViewWorkbenchSidebarHiddenChange?.(false);
		setMobileTab("visualizations");
		setVisualizationOverridesWorkspaceChanges(true);
		setWorkbenchModuleSelectionRequest({
			slot: 1,
			module: "task_visualizations",
			requestKey: ++workbenchModuleSelectionRequestSequence.current,
			persistSelection: false,
		});
	}, [isMobile, onFocusViewWorkbenchSidebarHiddenChange]);
	const openTaskProgressWorkbench = useCallback(() => {
		if (!isMobile) onFocusViewWorkbenchSidebarHiddenChange?.(false);
		setMobileTab("progress");
		setWorkbenchModuleSelectionRequest({
			slot: 0,
			module: "task_progress",
			requestKey: ++workbenchModuleSelectionRequestSequence.current,
			persistSelection: true,
		});
	}, [isMobile, onFocusViewWorkbenchSidebarHiddenChange]);
	useEffect(() => {
		if (
			consumePendingOpenTaskProgressWorkbenchIntent({
				workspaceId: currentProjectId,
				taskId: selection.card.id,
			})
		) {
			openTaskProgressWorkbench();
		}
		const handler = (event: Event) => {
			const detail = (event as CustomEvent<{ workspaceId?: string | null; taskId?: string }>).detail;
			if (!detail || (detail.taskId && detail.taskId !== selection.card.id)) return;
			if (detail.workspaceId && currentProjectId && detail.workspaceId !== currentProjectId) return;
			consumePendingOpenTaskProgressWorkbenchIntent({
				workspaceId: currentProjectId,
				taskId: selection.card.id,
			});
			openTaskProgressWorkbench();
		};
		window.addEventListener(OPEN_TASK_PROGRESS_WORKBENCH_EVENT, handler);
		return () => window.removeEventListener(OPEN_TASK_PROGRESS_WORKBENCH_EVENT, handler);
	}, [openTaskProgressWorkbench, currentProjectId, selection.card.id]);
	const boardActive = usePageActive();
	const taskVisualizations = useTaskVisualizationArtifacts({
		peerDisconnected: isPeerInstanceTemporarilyDisconnected,
		onPeerRecheck: onForceRecheckPeerConnection,
		peerSupportsRead: owningPeerKanbanInstance?.supportsTaskVisualizationRead,
		workspaceId: currentProjectId,
		taskId: selection.card.id,
		observeBrowser: boardActive && !taskLookupWorkbenchContent && !isDoneTaskReadOnly,
		isAutomaticPreviewForegroundEligible:
			boardActive &&
			(!foregroundView?.target ||
				(foregroundBelongsToThisTask && foregroundView.target.viewKind === "task_visualization")),
		onAutomaticPreview: showAutomaticVisualizationPreview,
	});
	const taskVisualizationPanel = (headerNavigationContent?: ReactNode, headerEndActions?: ReactNode) => (
		<TaskVisualizationArtifactsPanel
			headerNavigationContent={headerNavigationContent}
			headerEndActions={headerEndActions}
			workspaceId={currentProjectId}
			taskId={selection.card.id}
			taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
			controller={taskVisualizations}
			onClosePreview={() => {
				taskVisualizations.dismissAutomaticPreview();
				setMobileTab("chat");
				setVisualizationOverridesWorkspaceChanges(false);
				setWorkbenchModuleSelectionRequest({
					slot: 1,
					module: "prompt_queue",
					requestKey: ++workbenchModuleSelectionRequestSequence.current,
					persistSelection: false,
				});
			}}
		/>
	);
	useEffect(() => {
		setVisualizationOverridesWorkspaceChanges(false);
	}, [currentProjectId, selection.card.id]);
	const terminalThemeColors = useTerminalThemeColors();
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	// 每次「显式选中」（文件树点击 / 父级主动设置）递增，作为告知 DiffViewerPanel 应展开+滚动的信号。
	// 滚动联动只走 setSelectedPath、不动此令牌，因此重复点击已高亮但折叠的文件也能可靠展开。
	const [selectedPathExpandToken, setSelectedPathExpandToken] = useState(0);
	const handleExplicitSelectPath = useCallback((path: string) => {
		setSelectedPath(path);
		setSelectedPathExpandToken((token) => token + 1);
	}, []);
	const [diffComments, setDiffComments] = useState<Map<string, DiffLineComment>>(new Map());
	const [diffMode, setDiffMode] = useState<RuntimeWorkspaceChangesMode>("working_copy");
	const [uncontrolledIsDiffExpanded, setUncontrolledIsDiffExpanded] = useState(false);
	const isDiffExpanded =
		(controlledIsDiffExpanded ?? uncontrolledIsDiffExpanded) && (isMobile || !isFocusViewWorkbenchSidebarHidden);
	const setIsDiffExpanded = onDiffExpandedChange ?? setUncontrolledIsDiffExpanded;
	// 跨项目过渡会卸载详情，但保留 App 与顶栏；最大化只属于本次详情挂载。
	useUnmount(() => onDiffExpandedChange?.(false));
	const mainSessionId = resolveMainTaskConversationSessionId(selection.card);
	const initialSessionSelection = () => {
		const requestedSessionId =
			typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("conversationSession");
		const requestedSession = requestedSessionId ? taskSessions[requestedSessionId] : null;
		return {
			taskIdentity: focusedTaskIdentityForSessionCreation,
			mainSessionId,
			id:
				requestedSession?.taskConversationSessionMetadata?.workspaceTaskId === selection.card.id
					? requestedSession.taskId
					: mainSessionId,
		};
	};
	const [sessionSelection, setSessionSelection] = useState(initialSessionSelection);
	// 详情视图在切卡时复用。首帧就切换会话归属，避免拿新卡和旧会话挂载只读面板、读取历史。
	let currentSession = sessionSelection;
	if (
		sessionSelection.taskIdentity !== focusedTaskIdentityForSessionCreation ||
		sessionSelection.mainSessionId !== mainSessionId
	) {
		currentSession = initialSessionSelection();
		setSessionSelection(currentSession);
	}
	const selectedTaskConversationSessionId = currentSession.id;
	// 新建侧会话浮窗归属于打开时的任务。期间交接主会话，仍可选中同一张卡刚创建的侧会话。
	const setSelectedTaskConversationSessionId = useCallback(
		(id: string) =>
			setSessionSelection((current) =>
				current.taskIdentity === focusedTaskIdentityForSessionCreation && current.id !== id
					? { ...current, id }
					: current,
			),
		[focusedTaskIdentityForSessionCreation],
	);
	// 递增的请求 key 是发给两条 agent 通道的「把键盘焦点接过去」信号：key 不变就不重跑，
	// 所以不会重复抢焦，也不需要下游回执（对照 `use-persistent-terminal-session` 的 searchOpenRequestKey）。
	const [agentEntryKeyboardFocusRequestKey, setAgentEntryKeyboardFocusRequestKey] = useState(0);
	const {
		taskCardsPanelRatio,
		setTaskCardsPanelRatio,
		stackedAgentPanelHeightRatio,
		setStackedAgentPanelHeightRatio,
		workbenchSideBySideSlotRatio,
		setWorkbenchSideBySideSlotRatio,
		agentPanelRatio,
		setAgentPanelRatio,
		detailTerminalPanelWidth,
		setDetailTerminalPanelWidth,
		detailDiffFileTreeRatio,
		setDetailDiffFileTreeRatio,
		detailRightPromptRatio,
		setDetailRightPromptRatio,
	} = useCardDetailLayout({
		isDiffExpanded,
	});
	const { startDrag: startTaskCardsPanelResize } = useResizeDrag();
	const { startDrag: startAgentPanelResize } = useResizeDrag();
	const { startDrag: startDetailDiffResize } = useResizeDrag();
	const { startDrag: startRightPromptResize } = useResizeDrag();
	const detailLayoutRef = useRef<HTMLDivElement | null>(null);

	const mainRowRef = useRef<HTMLDivElement | null>(null);
	const detailDiffRowRef = useRef<HTMLDivElement | null>(null);
	const agentConversationChatPanelRef = useRef<AgentConversationChatPanelHandle | null>(null);
	const terminalShortcutInputFocusHandleRef = useRef<AgentInputShortcutInsertionFocusHandle>(null);

	const handleSeparatorMouseDown = useResizeHandler(
		detailLayoutRef,
		taskCardsPanelRatio,
		setTaskCardsPanelRatio,
		startTaskCardsPanelResize,
	);
	const handleAgentDiffSeparatorMouseDown = useResizeHandler(
		mainRowRef,
		agentPanelRatio,
		setAgentPanelRatio,
		startAgentPanelResize,
	);
	const handleTerminalDiffSeparatorMouseDown = usePixelResizeHandler(
		mainRowRef,
		detailTerminalPanelWidth,
		setDetailTerminalPanelWidth,
		startAgentPanelResize,
	);
	const handleDetailDiffSeparatorMouseDown = useResizeHandler(
		detailDiffRowRef,
		detailDiffFileTreeRatio,
		setDetailDiffFileTreeRatio,
		startDetailDiffResize,
		true,
	);
	const handleStackedAgentSeparatorMouseDown = useVerticalResizeHandler(
		mainRowRef,
		stackedAgentPanelHeightRatio,
		setStackedAgentPanelHeightRatio,
		startRightPromptResize,
	);

	const taskWorkspaceStateVersion = useTaskWorkspaceStateVersionValue(selection.card.id);
	const mainTaskWorkspaceInfo = useTaskWorkspaceInfoValue(selection.card.id, selection.card.baseRef);
	const mainTaskSessionSummaryForLaunchHistory =
		resolveMainTaskConversationSessionSummary(selection.card, taskSessions) ?? sessionSummary ?? null;
	const mainTaskAgentSessionLaunchHistoryEvidence = resolveTaskAgentSessionLaunchHistoryEvidence({
		mostRecentlyLaunchedAgentSessionAgentId: selection.card.mostRecentlyLaunchedAgentSessionAgentId,
		taskWorktreeExists: mainTaskWorkspaceInfo?.exists,
		taskPeerInstanceOwnershipTransfer: selection.card.taskPeerInstanceOwnershipTransfer,
		mainSessionSummary: mainTaskSessionSummaryForLaunchHistory,
	});
	const messageDraftTarget = useMemo<TaskMessageDraftTarget | null>(
		() =>
			currentProjectId
				? {
						workspaceId: currentProjectId,
						taskId: selection.card.id,
						taskCreatedAtEpochMs: selection.card.createdAt,
						conversationSessionId: selectedTaskConversationSessionId,
						taskTitle: selection.card.title,
					}
				: null,
		[
			currentProjectId,
			selection.card.id,
			selection.card.createdAt,
			selection.card.title,
			selectedTaskConversationSessionId,
		],
	);
	const isMainTaskConversationSessionSelected = selectedTaskConversationSessionId === mainSessionId;
	const selectedCardMain =
		isMainTaskConversationSessionSelected && selectedTaskConversationSessionId === selection.card.id;
	const transportSwitch = selectedCardMain ? selection.card.sessionTransportSwitch : undefined;
	const observedConversation = isMainTaskConversationSessionSelected
		? (resolveMainTaskConversationSessionSummary(selection.card, taskSessions) ?? sessionSummary ?? null)
		: (taskSessions[selectedTaskConversationSessionId] ?? null);
	// 目标进程的首帧可能早于接管确认。保留来源界面，等运行时提交完成，再接受新进程的摘要、消息和操作。
	const provisionalTarget =
		!!transportSwitch && observedConversation?.sessionTransport === transportSwitch.targetSessionTransport;
	const activeTaskConversationSessionSummary = provisionalTarget ? null : observedConversation;
	const switchPending =
		provisionalTarget ||
		transportSwitch?.requiresStop === true ||
		transportSwitch?.phase === "switching" ||
		transportSwitch?.phase === "failed";
	const pendingUserDecisionSessionFacets = activeTaskConversationSessionSummary
		? resolveSessionFacets(activeTaskConversationSessionSummary)
		: null;
	const pendingUserDecision = useAgentRaisedPendingUserDecision({
		workspaceId: isDoneTaskReadOnly ? null : currentProjectId,
		taskId: selectedTaskConversationSessionId,
		runtimeSessionLatestHookActivity: activeTaskConversationSessionSummary?.latestHookActivity ?? null,
		runtimeSessionPromptSubmissionAcceptance:
			activeTaskConversationSessionSummary?.agentConversationPromptSubmissionAcceptance,
		runtimeSessionTurnOwner: pendingUserDecisionSessionFacets?.turnOwner ?? null,
		runtimeSessionLiveness: pendingUserDecisionSessionFacets?.liveness ?? null,
		runtimeSessionUserTurnKind: pendingUserDecisionSessionFacets?.userTurnKind ?? null,
		runtimeSessionIncarnationId: activeTaskConversationSessionSummary?.runtimeSessionIncarnationId ?? null,
		runtimeSessionNativeSessionId:
			activeTaskConversationSessionSummary?.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
		runtimeSessionUserQuestionLedgerRevision:
			activeTaskConversationSessionSummary?.agentRaisedUserQuestionLedgerRevision ?? null,
	});
	const lastTurnViewKey =
		diffMode === "last_turn"
			? [
					sessionSummary?.state ?? "none",
					sessionSummary?.latestTurnCheckpoint?.commit ?? "none",
					sessionSummary?.previousTurnCheckpoint?.commit ?? "none",
				].join(":")
			: null;
	const {
		changes: workspaceChanges,
		error: workspaceChangesError,
		queryPhase: workspaceChangesQueryPhase,
		isRequestInFlight: isWorkspaceChangesRequestInFlight,
		refresh: refreshWorkspaceChanges,
	} = useRuntimeWorkspaceChanges(
		isTaskChangesSidebarOpen && (!isDoneTaskReadOnly || mainTaskWorkspaceInfo?.exists === true)
			? selection.card.id
			: null,
		currentProjectId,
		selection.card.baseRef,
		selection.card.worktreeMode ?? null,
		diffMode,
		taskWorkspaceStateVersion,
		isTaskChangesSidebarOpen && isDocumentVisible && !gitHistoryPanel && selection.column.id !== "trash"
			? DETAIL_DIFF_POLL_INTERVAL_MS
			: null,
		lastTurnViewKey,
		true,
	);
	const runtimeFiles = workspaceChanges?.files ?? null;
	const isWorkspaceChangesMissingScope =
		workspaceChangesQueryPhase === "missing_workspace_scope" ||
		(isDoneTaskReadOnly && mainTaskWorkspaceInfo?.exists !== true);
	const isWorkspaceChangesInitialLoading = workspaceChangesQueryPhase === "initial_loading";
	const isWorkspaceChangesInitialError = workspaceChangesQueryPhase === "initial_error";
	const isWorkspaceChangesStaleAfterRefreshError = workspaceChangesQueryPhase === "stale_after_refresh_error";
	const hasNoWorkspaceFileChanges = workspaceChanges !== null && runtimeFiles !== null && runtimeFiles.length === 0;
	const emptyDiffTitle = diffMode === "last_turn" ? "No changes since last turn" : "No working changes";
	const taskCardsPanelPercent = `${(taskCardsPanelRatio * 100).toFixed(1)}%`;
	const detailContentPanelPercent = `${((1 - taskCardsPanelRatio) * 100).toFixed(1)}%`;
	const agentPanelPercent = `${(agentPanelRatio * 100).toFixed(1)}%`;
	const diffPanelPercent = `${((1 - agentPanelRatio) * 100).toFixed(1)}%`;
	const detailDiffFileTreePanelPercent = `${(detailDiffFileTreeRatio * 100).toFixed(1)}%`;
	const detailDiffContentPanelPercent = `${((1 - detailDiffFileTreeRatio) * 100).toFixed(1)}%`;
	const detailDiffFileTreePanelFlex = `0 0 ${detailDiffFileTreePanelPercent}`;

	// In Progress no longer offers Move to Validation / Move to Done from the agent TUI — those
	// shortcuts only make sense once a task is in Review (or, for Done, already in Validation).
	// 搁置、迁移进行中与已迁出的卡不给移列入口。
	const isMovementWithheldForSelectedCard =
		isTaskExecutionWriteDisabled ||
		!!selection.card.taskShelvingState?.isShelved ||
		isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(selection.card);
	const showMoveToTrashActions =
		!isMovementWithheldForSelectedCard && (selection.column.id === "review" || selection.column.id === "validation");
	const showMoveToValidationActions = !isMovementWithheldForSelectedCard && selection.column.id === "review";
	const isTaskTerminalEnabled =
		!switchPending &&
		!isPeerInstanceTerminalAccessWithheld &&
		(selection.column.id === "in_progress" ||
			selection.column.id === "review" ||
			selection.column.id === "validation");
	// 详情页分流回答的是「这个**既存**会话该渲染成什么面板」，所以兜底顺序是「运行时观测事实 → 用户意图」，
	// 与服务端的 `backfillMissingSessionAgentIdsFromDurableSources`、`refreshTaskTerminal` 严格同序：
	//
	// 1. `sessionSummary?.agentId` —— 活体会话自己报告的身份，最硬的事实。
	// 2. `selection.card.mostRecentlyLaunchedAgentSessionAgentId` —— runtime 在上一次会话**启动成功那一刻**记下的
	//    观测值，说的正是「这条会话当时真的由谁跑起来」，与第 1 级同指一个会话。
	// 3. `selection.card.agentId` —— 用户为这张卡做的 per-task 覆盖，表达的是「**下次**想用谁启动」的意图，可能
	//    还没有任何会话兑现过它（改了卡片 agent 但尚未重启时，既存会话的身份仍是上一次跑起来的那个），故必须
	//    排在观测值之后，只在观测值缺席（本字段上线前的存量卡片）时兜底。
	// 4. `selectedAgentId` —— 项目默认档。
	//
	// 第 1 级为什么会失效（本 bug 的成因）：硬中断后盘上没有该 task 条目时，前端会用 `createIdleTaskSession`
	// （web-ui/src/hooks/app-utils.tsx）合成一条 summary，其 `agentId` 恒为 null；那是纯前端合成的对象，服务端
	// hydrate 时的 agentId 回填够不到它——于是分流只能靠第 2 级往后的卡片字段兜底。
	// 远端项目未指定卡片级 Agent 且尚未启动会话时，只取所属设备通告的默认 Agent（未知或目录瞬态缺失则为 null），
	// 绝不把本机默认 Agent 套在远端卡片上。
	const isCurrentProjectRemoteByIdentity =
		Boolean(owningPeerKanbanInstance) ||
		(currentProjectId !== null && looksLikePeerKanbanInstanceQualifiedWorkspaceId(currentProjectId));
	const focusedCardDefaultAgentId: RuntimeAgentId | null = isCurrentProjectRemoteByIdentity
		? (owningPeerKanbanInstance?.defaultAgentId ?? null)
		: selectedAgentId;
	const effectiveTaskAgentId =
		sessionSummary?.agentId ??
		selection.card.mostRecentlyLaunchedAgentSessionAgentId ??
		selection.card.agentId ??
		focusedCardDefaultAgentId;
	const effectiveTaskConversationSessionAgentId =
		activeTaskConversationSessionSummary?.agentId ?? effectiveTaskAgentId;
	// 没有活会话（新卡、会话已被回收 / 停止）时，面板要按「这张卡下次启动会走哪条通道」预判，
	// 而不是按 agentId 取 catalog 默认——omp 的 catalog 默认是 TUI，但卡上可能固化着 ACP，
	// 只看 agentId 会给一张下次必走 ACP 的卡渲染 xterm。这里复用启动侧那份解析（卡片固化值 →
	// 全局默认 → catalog 默认），与服务端 spawn 时的判断同源，避免两边各算一套。
	const nativeChatTransport = getNativeChatTransport(effectiveTaskConversationSessionAgentId);
	const nextLaunchAgentSessionTransport: RuntimeAgentSessionTransport | null = effectiveTaskConversationSessionAgentId
		? resolveAgentSessionTransportForLaunch({
				agentId: effectiveTaskConversationSessionAgentId,
				cardPinnedSessionTransport: nativeChatTransport
					? selectedCardMain
						? (selection.card.resumeSessionTransport ?? selection.card.initialSessionTransport)
						: null
					: effectiveTaskConversationSessionAgentId === "omp" &&
							selectedTaskConversationSessionId === selection.card.id
						? (selection.card.ompAgentSessionTransport ??
							(selection.card.mostRecentlyLaunchedAgentSessionAgentId === "omp" ? "pty_terminal" : null))
						: null,
				globalDefaultSessionTransportForNewTasks: runtimeConfig?.ompAgentSessionTransportForNewTasks ?? null,
			}).effectiveSessionTransport
		: null;
	// 分流依据是「会话传输形态」而不是「是不是 Cline」：Cline SDK 与 ACP（omp）都由 Kanban
	// 直接持有结构化消息，渲染成会话面板；只有 PTY 终端 agent 才渲染 xterm。
	// 有活会话时读会话自己盖的通道章（omp 可在 TUI ⇄ ACP 之间切换，agentId 判不出来）。
	const isNativeChat = transportSwitch
		? transportSwitch.targetSessionTransport === "pty_terminal"
		: isNativeChatTransport(
				effectiveTaskConversationSessionAgentId,
				activeTaskConversationSessionSummary?.sessionTransport ?? nextLaunchAgentSessionTransport,
			);
	const showAgentConversationChatPanel =
		isNativeChat ||
		(!transportSwitch &&
			(activeTaskConversationSessionSummary
				? isRuntimeAgentSessionSummaryRenderedAsConversationPanel(activeTaskConversationSessionSummary)
				: nextLaunchAgentSessionTransport !== null && nextLaunchAgentSessionTransport !== "pty_terminal"));
	// ── 会话 turn 投影（姊妹蓝图 §2.2）──────────────────────────────────
	// 只对「渲染为 conversation 面板」的会话拉取（Cline SDK 与 ACP；PTY 终端会话不拉）。消费者：
	// 聊天面板「存为 finding」的锚三元 commit 解析；B.2 的 exploration thread graph 面板复用同一份。
	// 投影层不新增 WS 事件，搭 summary 广播边沿重拉。重拉信号 = 低频精确边沿（姊妹蓝图 §2.3）：
	// 新 turn 开始 / 回合结束（turnOwner 翻转——投影的 in-progress 判定与它同源）、
	// checkpoint 异步落地（latestTurnCheckpoint.turn/commit 变化）、存活度翻转（liveness，
	// 如 agent 回合中崩溃退出后投影的 liveSummary 消失、spinner 必须停）。facet 一律经
	// resolveSessionFacets 读（铁律：consumer 不直接读裸 facet 字段做决策）。
	// 绝不许把 summary.updatedAt 拼回来：updateSummary 漏斗每次写都推进 updatedAt，
	// Cline 流式期间经 ~150ms 批次广播（TASK_SESSION_STREAM_BATCH_MS），含它会让 hook
	// 每个批次都重发 query——服务端 Cline 路径每次克隆/遍历全量消息并跑
	// git for-each-ref（listTaskTurnCheckpointRefs），长会话/多标签页下形成无界历史
	// 重算与 git 子进程轮询（本仓 AGENTS.md 记载过同类事件循环停摆事故）。上述三类
	// 边沿与 updatedAt 在同一个广播批次里到达，去掉它不引入任何可感知延迟。
	const localPrimarySession =
		selectedCardMain &&
		!isCurrentProjectRemoteByIdentity &&
		isLocalhostAccess() &&
		!isMobile &&
		!isMovementWithheldForSelectedCard;
	const protectedTerminal =
		selectedCardMain &&
		!!(
			selection.card.resumeSessionTransport ||
			selection.card.sessionTransportSwitch ||
			selection.card.initialSessionTransport
		) &&
		!showAgentConversationChatPanel;
	const nativeChatReadOnly = (isNativeChat || protectedTerminal) && !localPrimarySession;
	const sessionInputDisabled = isTaskExecutionWriteDisabled || nativeChatReadOnly || switchPending;
	const isPeerTranscriptDocumentReaderDefaultMode =
		!isDoneTaskReadOnly &&
		effectiveTaskConversationSessionAgentId !== "cline" &&
		!showAgentConversationChatPanel &&
		(isPeerInstanceTerminalAccessWithheld || nativeChatReadOnly);
	const scrollPeerTranscriptReaderByMouseWheelLines = useCallback((lineDelta: number) => {
		peerTranscriptReaderScrollContainerRef.current?.scrollBy({ top: lineDelta * 20, behavior: "instant" });
	}, []);
	const peerGrantIdForUpgradeCommand = isSafePeerGrantIdFormat(owningPeerKanbanInstance?.grantId)
		? owningPeerKanbanInstance.grantId
		: "<grantId>";
	const peerPermissionModeNoticeText = nativeChatReadOnly
		? "本机订阅会话仅可在运行设备的桌面操作。当前显示只读历史。"
		: owningPeerKanbanInstance && isPeerInstanceTerminalAccessWithheld
			? isPeerInstanceProtocolVersionIncompatible
				? `与「${owningPeerKanbanInstance.displayName}」的跨实例协议版本不兼容，已按只读模式停用写操作与实时交互终端，并默认以文档阅读模式展示会话记录。请将两台设备升级到兼容版本。`
				: owningPeerKanbanInstance.grantedPermissionLevel === "read"
					? `「${owningPeerKanbanInstance.displayName}」授给本机的连接档位当前为只读（read），已默认以文档阅读模式展示会话记录。如需交互式终端或操作权限，请在「${owningPeerKanbanInstance.displayName}」执行：kanban instance grant set-permission --grant-id ${peerGrantIdForUpgradeCommand} --permission act_as_user`
					: owningPeerKanbanInstance.grantedPermissionLevel === "operate"
						? `「${owningPeerKanbanInstance.displayName}」授给本机的连接档位当前为操作（operate）（未开启交互式终端），已默认以文档阅读模式展示会话记录。如需实时终端，请在「${owningPeerKanbanInstance.displayName}」执行：kanban instance grant set-permission --grant-id ${peerGrantIdForUpgradeCommand} --permission act_as_user`
						: isPeerInstanceTemporarilyDisconnected
							? `与「${owningPeerKanbanInstance.displayName}」的连接暂时中断，已保留文档阅读模式（只读）。`
							: `暂未确认「${owningPeerKanbanInstance.displayName}」授给本机的交互式终端权限，已默认以文档阅读模式展示会话记录。如需实时终端，请在「${owningPeerKanbanInstance.displayName}」执行：kanban instance grant set-permission --grant-id ${peerGrantIdForUpgradeCommand} --permission act_as_user`
			: isPeerInstanceTemporarilyDisconnected && owningPeerKanbanInstance
				? `与「${owningPeerKanbanInstance.displayName}」的连接暂时中断，已保留当前画面（只读）。`
				: null;
	const turnProjectionConversationSessionTaskId =
		showAgentConversationChatPanel && !isDoneTaskReadOnly ? selectedTaskConversationSessionId : null;
	const turnProjectionRefreshFacets = activeTaskConversationSessionSummary
		? resolveSessionFacets(activeTaskConversationSessionSummary)
		: null;
	const turnProjectionRefreshKey = turnProjectionConversationSessionTaskId
		? [
				activeTaskConversationSessionSummary?.latestTurnCheckpoint?.turn ?? 0,
				activeTaskConversationSessionSummary?.latestTurnCheckpoint?.commit ?? "",
				turnProjectionRefreshFacets?.turnOwner ?? "none",
				turnProjectionRefreshFacets?.liveness ?? "none",
				// 流重连代数：断连窗口的变更不补发，靠这次重拉对齐。
				runtimeStreamSnapshotGeneration,
			].join(":")
		: null;
	const conversationSessionTurnProjection = useConversationSessionTurnProjection({
		workspaceId: currentProjectId,
		conversationSessionTaskId: turnProjectionConversationSessionTaskId,
		refreshKey: turnProjectionRefreshKey,
	});
	const agentPanelStyle: CSSProperties = isFocusViewWorkbenchSidebarHidden
		? { flex: "1 1 0", width: "100%", minWidth: 0 }
		: isWorkbenchBelowAgent
			? {
					display: isDiffExpanded ? "none" : "flex",
					width: "100%",
					flex: `0 0 ${stackedAgentPanelHeightRatio * 100}%`,
				}
			: showAgentConversationChatPanel
				? { display: isDiffExpanded ? "none" : "flex", width: agentPanelPercent }
				: {
						display: isDiffExpanded ? "none" : "flex",
						flex: "0 0 auto",
						maxWidth: `calc(100% - ${MIN_DETAIL_DIFF_PANEL_WIDTH_PX}px)`,
						width: detailTerminalPanelWidth,
					};
	const diffPanelStyle: CSSProperties = isFocusViewWorkbenchSidebarHidden
		? {
				// 隐藏时保留离屏布局，避免响应式重排把 iframe 的内部滚动范围归零。
				position: "absolute",
				left: "100%",
				top: 0,
				visibility: "hidden",
				width: isWorkbenchBelowAgent
					? "100%"
					: showAgentConversationChatPanel
						? diffPanelPercent
						: `max(${MIN_DETAIL_DIFF_PANEL_WIDTH_PX}px, calc(100% - ${detailTerminalPanelWidth}px - 1px))`,
				height: isWorkbenchBelowAgent ? `calc(${(1 - stackedAgentPanelHeightRatio) * 100}% - 1px)` : "100%",
			}
		: isWorkbenchBelowAgent
			? { flex: "1 1 0", width: "100%", minHeight: 0 }
			: showAgentConversationChatPanel
				? { width: isDiffExpanded ? "100%" : diffPanelPercent }
				: { flex: "1 1 0", minWidth: MIN_DETAIL_DIFF_PANEL_WIDTH_PX };
	const availablePaths = useMemo(() => {
		if (!runtimeFiles || runtimeFiles.length === 0) {
			return [];
		}
		return runtimeFiles.map((file) => file.path);
	}, [runtimeFiles]);

	useWindowEvent(
		"keydown",
		useCallback(
			(event: KeyboardEvent) => {
				if (event.key !== "Escape" || event.defaultPrevented || isEventInsideDialog(event.target)) {
					return;
				}
				if (gitHistoryPanel && onCloseGitHistory) {
					event.preventDefault();
					onCloseGitHistory();
					return;
				}
				if (isTypingTarget(event.target)) {
					return;
				}
				if (isDiffExpanded) {
					event.preventDefault();
					setIsDiffExpanded(false);
				}
			},
			[gitHistoryPanel, isDiffExpanded, onCloseGitHistory],
		),
	);

	useEffect(() => {
		// 默认不自动选中任何文件（即默认不展开、不渲染任何 diff）；
		// 仅当此前选中的文件已不在当前改动列表中时，清空选中。
		if (selectedPath && !availablePaths.includes(selectedPath)) {
			setSelectedPath(null);
		}
	}, [availablePaths, selectedPath]);

	useEffect(() => {
		setDiffComments(new Map());
		setDiffMode("working_copy");
	}, [currentProjectId, selection.card.id, selection.card.mainTaskConversationSessionId]);

	// 选中新卡（或切到该卡的另一个子会话）后，键盘焦点应当自动落进该卡的 agent 输入入口，
	// 否则焦点会滞留在左栏被点的那一行上，用户接着敲的键就全都打进了全局热键而不是 agent。
	useEffect(() => {
		if (!shouldHandOffKeyboardFocusToAgentEntryNow()) {
			return;
		}
		setAgentEntryKeyboardFocusRequestKey((requestKey) => requestKey + 1);
	}, [selectedTaskConversationSessionId]);

	useEffect(() => {
		if (!isTaskChangesSidebarOpen && (mobileTab === "diff" || mobileTab === "files")) {
			setMobileTab("chat");
		}
	}, [isTaskChangesSidebarOpen, mobileTab]);

	const handleToggleDiffExpand = useCallback(() => {
		if (!isDiffExpanded && bottomTerminalOpen) {
			onBottomTerminalClose();
		}
		setIsDiffExpanded(!isDiffExpanded);
	}, [bottomTerminalOpen, isDiffExpanded, onBottomTerminalClose, setIsDiffExpanded]);

	// 填入当前会话草稿或终端输入框；终端使用粘贴，不追加提交用的回车。
	const injectTextIntoActiveInput = useCallback(
		(formatted: string) => {
			if (sessionInputDisabled || isPeerTranscriptDocumentReaderDefaultMode) return;
			if (showAgentConversationChatPanel) {
				agentConversationChatPanelRef.current?.appendToDraft(formatted);
				setIsDiffExpanded(false);
				return;
			}
			onAddReviewComments?.(selectedTaskConversationSessionId, formatted);
		},
		[
			onAddReviewComments,
			selectedTaskConversationSessionId,
			showAgentConversationChatPanel,
			sessionInputDisabled,
			isPeerTranscriptDocumentReaderDefaultMode,
		],
	);
	const handleFillPromptIntoActiveInput = useCallback(
		(text: string) => {
			if (sessionInputDisabled || isPeerTranscriptDocumentReaderDefaultMode) return;
			// 先同步显示目标并提交草稿，再在本次用户点击内聚焦；不经异步 effect 或计时器交接。
			flushSync(() => {
				setIsDiffExpanded(false);
				if (isMobile) setMobileTab("chat");
				if (showAgentConversationChatPanel) {
					agentConversationChatPanelRef.current?.appendToDraft(text, {
						preserveInsertedTextBoundaryWhitespace: true,
					});
				} else {
					injectTextIntoActiveInput(text);
				}
			});
			if (showAgentConversationChatPanel) {
				agentConversationChatPanelRef.current?.focusAgentInputAfterShortcutInsertion();
			} else {
				terminalShortcutInputFocusHandleRef.current?.focusAgentInputAfterShortcutInsertion();
			}
		},
		[
			injectTextIntoActiveInput,
			showAgentConversationChatPanel,
			sessionInputDisabled,
			isPeerTranscriptDocumentReaderDefaultMode,
			isMobile,
		],
	);

	const handleSendDiffComments = useCallback(
		(formatted: string) => {
			if (sessionInputDisabled) return;
			if (showAgentConversationChatPanel) {
				void agentConversationChatPanelRef.current?.sendText(formatted);
				setIsDiffExpanded(false);
				return;
			}
			onSendReviewComments?.(selection.card.id, formatted);
			setIsDiffExpanded(false);
		},
		[onSendReviewComments, selection.card.id, showAgentConversationChatPanel, sessionInputDisabled],
	);

	const promptLibraryProjectId = currentProjectId ?? "__unknown_project__";
	// Prompts 按会话存放；主会话交接和侧会话并不代表宿主任务已被删除。
	const promptLibraryIdentifiersStillOwnedByBoardTasks = useMemo(() => {
		if (taskIdsOnBoard == null) return null;
		const identifiers = new Set(taskIdsOnBoard);
		for (const summary of Object.values(taskSessions)) {
			const ownerTaskId = summary.taskConversationSessionMetadata?.workspaceTaskId;
			if (ownerTaskId && taskIdsOnBoard.has(ownerTaskId)) identifiers.add(summary.taskId);
		}
		for (const column of selection.allColumns)
			for (const card of column.cards) {
				if (taskIdsOnBoard.has(card.id)) identifiers.add(resolveMainTaskConversationSessionId(card));
			}
		return identifiers;
	}, [taskIdsOnBoard, taskSessions, selection.allColumns]);
	const handleDetailUtilityTabChange = useCallback(
		(tab: DetailUtilityTab) => {
			setDetailUtilityTab(tab);
			if (isMobile) {
				setMobileTab(tab);
			}
		},
		[isMobile],
	);
	// 排队 prompt：按**会话 id** 取队列（by-the-way 子会话有自己独立的队列），与 Prompt Library 同一口径。
	const queuedPromptQueueController = useQueuedTaskPromptDeliveryQueueController(
		currentProjectId,
		selectedTaskConversationSessionId,
		selection.card.id,
	);
	const queuedPromptCountIndicator = useMemo(
		() => summarizeQueuedTaskPromptDeliveryCountIndicator(queuedPromptQueueController.projections),
		[queuedPromptQueueController.projections],
	);
	// kanban 重启后聚焦这个任务：Queue 页签闪 5 秒 + 同时确认「人看见了」（见 hook 头注）。
	const { restartReminderAnnouncement: queuedPromptRestartReminderAnnouncement } =
		useQueuedTaskPromptDeliveryRestartReminder({
			enabled: !sessionInputDisabled,
			taskId: selectedTaskConversationSessionId,
			projections: queuedPromptQueueController.projections,
			reconfirmQueuedPromptDeliveriesAfterRuntimeRestart:
				queuedPromptQueueController.reconfirmQueuedPromptDeliveriesAfterRuntimeRestart,
		});
	const { enqueuePromptForDeliveryAfterCurrentTurn } = queuedPromptQueueController;
	const handleQueuePromptForAfterCurrentTurn = useCallback(
		(prompt: StoredPrompt) => {
			void enqueuePromptForDeliveryAfterCurrentTurn({
				text: prompt.text,
				sourcePromptLibraryEntryId: prompt.id,
			}).then((queued) => {
				if (queued) {
					showAppToast({
						intent: "success",
						message: "Queued — it will be sent after the agent finishes its current turn.",
					});
				}
			});
		},
		[enqueuePromptForDeliveryAfterCurrentTurn],
	);
	const detailUtilityTabs = (compact = false) => (
		<>
			{!compact ? <PostDeployVerificationEntryNavigationButton taskId={selection.card.id} /> : null}
			<DetailUtilityTabList
				compact={compact}
				activeTab={detailUtilityTab}
				onTabChange={handleDetailUtilityTabChange}
			/>
		</>
	);
	const detailUtilityPanel = (headerNavigationContent?: ReactNode, headerEndActions?: ReactNode) => (
		<PromptLibraryPanel
			headerNavigationContent={headerNavigationContent}
			headerEndActions={headerEndActions}
			isTaskAgentExecutionDisabled={sessionInputDisabled}
			targetAgentId={effectiveTaskConversationSessionAgentId}
			entryKind={detailUtilityTab === "commands" ? "reusable_command" : "draft_prompt"}
			taskId={selectedTaskConversationSessionId}
			projectId={promptLibraryProjectId}
			onFillInput={handleFillPromptIntoActiveInput}
			onQueuePromptForAfterCurrentTurn={
				currentProjectId && !sessionInputDisabled ? handleQueuePromptForAfterCurrentTurn : undefined
			}
			headerContent={detailUtilityTabs(Boolean(headerNavigationContent))}
			taskIdsOnBoard={promptLibraryIdentifiersStillOwnedByBoardTasks}
		/>
	);
	const handledFileRequest = useRef(taskFilesRequest);
	useEffect(() => {
		if (!taskFilesRequest || handledFileRequest.current === taskFilesRequest) return;
		handledFileRequest.current = taskFilesRequest;
		if (taskFilesRequest.identity !== focusedTaskIdentityForSessionCreation) return;
		if (gitHistoryPanel) onCloseGitHistory?.();
		onFocusViewWorkbenchSidebarHiddenChange?.(false);
		taskVisualizations.dismissAutomaticPreview();
		setVisualizationOverridesWorkspaceChanges(false);
		setWorkbenchModuleSelectionRequest({
			slot: 1,
			module: "task_files",
			requestKey: ++workbenchModuleSelectionRequestSequence.current,
			persistSelection: false,
		});
	}, [
		taskFilesRequest,
		focusedTaskIdentityForSessionCreation,
		gitHistoryPanel,
		onCloseGitHistory,
		onFocusViewWorkbenchSidebarHiddenChange,
		taskVisualizations,
	]);
	const isWorkbenchContainerVisible =
		!taskLookupWorkbenchContent &&
		(isMobile ||
			(!gitHistoryPanel &&
				!isFocusViewWorkbenchSidebarHidden &&
				!(isTaskChangesSidebarOpen && !visualizationOverridesWorkspaceChanges)));
	const queuedTaskPromptDeliveryQueuePanel = (
		headerNavigationContent?: ReactNode,
		headerEndActions?: ReactNode,
		isModuleVisible = true,
	) => (
		<QueuedTaskPromptDeliveryQueuePanel
			headerNavigationContent={headerNavigationContent}
			headerEndActions={headerEndActions}
			isTaskAgentExecutionDisabled={sessionInputDisabled}
			isPanelVisible={isWorkbenchContainerVisible && isModuleVisible}
			controller={queuedPromptQueueController}
			headerContent={
				<div className="flex min-w-0 flex-1 items-center gap-1.5">
					{!headerNavigationContent ? (
						<>
							<PostDeployVerificationEntryNavigationButton taskId={selection.card.id} />
							<span className="text-xs font-medium text-text-primary">Queue</span>
						</>
					) : null}
					<QueuedTaskPromptDeliveryCountBadge indicator={queuedPromptCountIndicator} />
				</div>
			}
		/>
	);

	const showBottomTerminal =
		bottomTerminalOpen && !!bottomTerminalTaskId && !sessionInputDisabled && !isPeerInstanceTerminalAccessWithheld;
	// 某些旧任务只剩主卡启动声明；入口仍可提供交接预览，服务端会再次确认 Claude 来源并列出材料缺失。
	const mainSessionSummaryForSessionsPanel: RuntimeTaskSessionSummary | null =
		sessionSummary ??
		((selection.card.mostRecentlyLaunchedAgentSessionAgentId ?? selection.card.agentId) === "claude" ||
		isDoneTaskReadOnly
			? {
					taskId: resolveMainTaskConversationSessionId(selection.card),
					agentId: selection.card.mostRecentlyLaunchedAgentSessionAgentId ?? selection.card.agentId ?? null,
					state: "idle",
					workspacePath: null,
					pid: null,
					startedAt: null,
					updatedAt: selection.card.updatedAt,
					lastOutputAt: null,
					reviewReason: null,
					exitCode: null,
					lastHookAt: null,
					latestHookActivity: null,
					turnOwner: null,
					liveness: "none",
					userTurnKind: null,
				}
			: null);
	const taskConversationSessionsPanel = (headerNavigationContent?: ReactNode, headerEndActions?: ReactNode) =>
		mainSessionSummaryForSessionsPanel ? (
			<TaskConversationSessionsPanel
				headerNavigationContent={headerNavigationContent}
				headerEndActions={headerEndActions}
				isTaskAgentExecutionDisabled={isTaskExecutionWriteDisabled || !onCreateTaskConversationSession}
				key={JSON.stringify([currentProjectId, selection.card.id])}
				workspaceId={currentProjectId}
				taskCard={selection.card}
				workspaceTaskId={selection.card.id}
				mainSessionSummary={mainSessionSummaryForSessionsPanel}
				mainSessionUserMessagePreview={selection.card.prompt}
				mainSessionOriginalPromptCard={selection.card}
				effectiveAgentId={effectiveTaskAgentId ?? effectiveTaskConversationSessionAgentId ?? "codex"}
				agents={runtimeConfig?.agents}
				taskSessions={taskSessions}
				selectedTaskConversationSessionId={selectedTaskConversationSessionId}
				onSelectTaskConversationSession={setSelectedTaskConversationSessionId}
				onCreateTaskConversationSession={async ({
					agentId,
					sessionRole,
					initialUserQuestion,
					contextSource,
					expectedTaskIncarnationCreatedAtEpochMs,
					contextSourceTaskConversationSessionId,
				}) => {
					if (isTaskExecutionWriteDisabled || !onCreateTaskConversationSession)
						return {
							ok: false,
							message: isMovedOutTaskReadOnly
								? "任务已迁到另一台设备，本机仅支持只读查看。"
								: isDoneTaskReadOnly
									? "请先恢复任务，再创建会话。"
									: "当前为只读或暂断连状态，不能创建会话。",
						};
					const result = await onCreateTaskConversationSession({
						agentId,
						sessionRole,
						initialUserQuestion,
						contextSource,
						...(expectedTaskIncarnationCreatedAtEpochMs !== undefined
							? { expectedTaskIncarnationCreatedAtEpochMs }
							: {}),
						...(contextSourceTaskConversationSessionId ? { contextSourceTaskConversationSessionId } : {}),
						mainSessionOriginTurnNumber: mainSessionSummaryForSessionsPanel.latestTurnCheckpoint?.turn ?? 1,
						mainSessionOriginUserMessagePreview: selection.card.prompt,
					});
					if (
						result.ok &&
						result.taskConversationSessionId &&
						latestFocusedTaskIdentityForSessionCreation.current === focusedTaskIdentityForSessionCreation
					) {
						setSelectedTaskConversationSessionId(result.taskConversationSessionId);
					}
					return result;
				}}
			/>
		) : null;
	const selectedConversationSessionMeta = activeTaskConversationSessionSummary?.taskConversationSessionMetadata;
	const taskContextOverviewMetadata = useMemo<TaskSessionContextOverviewMetadata>(
		() => ({
			title: selection.card.title,
			taskSubtitle: selection.card.taskSubtitle ?? null,
			taskDescription: selection.card.taskDescription ?? null,
			initialPrompt: selection.card.prompt,
			isSideSession: !isMainTaskConversationSessionSelected,
			sessionDisplayName:
				selectedConversationSessionMeta?.conversationSessionName ??
				(selectedConversationSessionMeta?.taskConversationSessionRole === "by_the_way"
					? "By the way"
					: selectedConversationSessionMeta?.taskConversationSessionRole === "task_collaborator"
						? "Peer"
						: null),
			agentId: effectiveTaskConversationSessionAgentId,
		}),
		[
			effectiveTaskConversationSessionAgentId,
			isMainTaskConversationSessionSelected,
			selectedConversationSessionMeta?.conversationSessionName,
			selectedConversationSessionMeta?.taskConversationSessionRole,
			selection.card.prompt,
			selection.card.taskSubtitle,
			selection.card.taskDescription,
			selection.card.title,
		],
	);
	// 探索地图与本会话 Findings 使用现有工作台模块；Done 也展示持久资产，不依赖实时聊天投影。
	// 「本会话 findings」section（蓝图 §G.2）：复用同一份 workspace 级 findings 集合，只在调用方传了
	// findings 上下文时出现（exploratoryFindings !== undefined）。旧 session map 面板退役后独立挂在
	// sessions 面板同位下方；B.2 的 exploration thread graph 面板落地后迁入其底部。
	// exploration thread graph 面板（B.2）：挂在 sessions 面板与「本会话 findings」之间——
	// 图在上、从图里长出来的结论在下。explorationId 恒取**卡片 id**（不是当前选中的会话 id）：
	// 图挂在探索场次上，by-the-way 会话的轮次也归进同一张图。
	const explorationThreadGraphPanel = (headerNavigationContent?: ReactNode, headerEndActions?: ReactNode) =>
		explorationThreadGraph !== undefined && currentProjectId ? (
			<ExplorationThreadGraphPanel
				headerNavigationContent={headerNavigationContent}
				headerEndActions={headerEndActions}
				initiallyExpanded={!isMobile}
				isTaskAgentExecutionDisabled={isTaskExecutionWriteDisabled}
				workspaceId={currentProjectId}
				explorationId={selection.card.id}
				taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
				data={explorationThreadGraph}
				onRefresh={explorationThreadGraph.refresh}
			/>
		) : null;
	const sessionFindingsSection =
		(isDoneTaskReadOnly || turnProjectionConversationSessionTaskId) &&
		exploratoryFindings !== undefined &&
		currentProjectId ? (
			<SessionFindingsSection
				workspaceId={currentProjectId}
				conversationSessionTaskId={selectedTaskConversationSessionId}
				findings={exploratoryFindings}
			/>
		) : null;
	// dd2db 1b Relations（只读邻域 + 静音切换）：与探索线 / findings 同位的独立可折叠 section，主体恒为**卡片**
	// （关系挂在卡上，不随选中的 by-the-way 会话变）。只放在详情视图里，不在 BoardCard 上加入口。
	const workUnitRelationNeighborhoodPanel = (
		headerNavigationContent?: ReactNode,
		headerEndActions?: ReactNode,
		isModuleVisible = true,
	) => (
		<WorkUnitRelationNeighborhoodPanel
			key={JSON.stringify([currentProjectId, selection.card.id, selection.card.createdAt])}
			headerNavigationContent={headerNavigationContent}
			headerEndActions={headerEndActions}
			initiallyExpanded={!isMobile}
			narrowPreviewLayoutMode={!isMobile ? "floating_left_when_space_available" : "stacked"}
			isPanelVisible={isWorkbenchContainerVisible && isModuleVisible}
			workspaceId={currentProjectId}
			kanbanBoardCardTaskId={selection.card.id}
			taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
		/>
	);
	const activeTaskConversationSessionMessages =
		taskChatMessagesByTaskId?.[selectedTaskConversationSessionId] ??
		(isMainTaskConversationSessionSelected ? streamedAgentConversationChatMessages : null);
	// 原生问卷不进入终端待答账本。任一问卷结算时刷新已展开的问答记录。
	const settledQuestionIds = activeTaskConversationSessionMessages?.flatMap(({ meta }) =>
		meta?.userDecision?.questions && meta.userDecision.resolvedOutcome ? [meta.userDecision.decisionId] : [],
	);

	const handleDownloadTaskFile = async (path: string) => {
		if (!currentProjectId) return;
		try {
			await startTaskFileDownload(currentProjectId, {
				taskId: selection.card.id,
				expectedTaskIncarnationCreatedAtEpochMs: selection.card.createdAt,
				source: "task_file",
				path,
			});
		} catch (error) {
			showAppToast({ intent: "danger", message: error instanceof Error ? error.message : "文件下载失败，请重试。" });
		}
	};
	const systemPromptDisabledReason = !currentProjectId
		? "当前任务工作区不可用"
		: looksLikePeerKanbanInstanceQualifiedWorkspaceId(currentProjectId)
			? "跨实例任务暂不支持配置系统提示词"
			: !isMainTaskConversationSessionSelected
				? "仅主会话支持查看与配置系统提示词"
				: null;
	const sessionIdentityKeySuffix = JSON.stringify([
		currentProjectId,
		selection.card.id,
		selection.card.createdAt,
		selectedTaskConversationSessionId,
	]);
	const sessionInformationActions = (
		<>
			{!isMobile ? (
				<>
					<AgentSystemPromptButton
						key={`system-prompt:${sessionIdentityKeySuffix}`}
						workspaceId={currentProjectId}
						agentId={effectiveTaskConversationSessionAgentId ?? null}
						task={{
							taskId: selection.card.id,
							createdAt: selection.card.createdAt,
							conversationSessionId: selectedTaskConversationSessionId,
						}}
						compact
						disabledReason={systemPromptDisabledReason}
					/>
					<TaskMainSessionPlanDownloadButton
						workspaceId={currentProjectId}
						taskId={selection.card.id}
						taskCreatedAtEpochMs={selection.card.createdAt}
					/>
				</>
			) : null}
			{boardScopeFocusedTaskProject && onNarrowToFocusedTaskProject ? (
				<AgentSessionToolbarFocusedTaskProjectNarrowingButton
					project={boardScopeFocusedTaskProject}
					isMobile={isMobile}
					onNarrowToFocusedTaskProject={onNarrowToFocusedTaskProject}
				/>
			) : null}
			<TaskSessionInformationActions
				key={`session-info:${sessionIdentityKeySuffix}`}
				workspaceId={currentProjectId}
				taskId={selection.card.id}
				taskConversationSessionId={selectedTaskConversationSessionId}
				taskCreatedAtEpochMs={selection.card.createdAt}
				summary={activeTaskConversationSessionSummary}
				hasNarrowMobileResourceDetailsInTerminalTools={
					!isDoneTaskReadOnly && !showAgentConversationChatPanel && !isPeerTranscriptDocumentReaderDefaultMode
				}
				pendingUserDecisionIdentityForRefresh={
					pendingUserDecision.decision
						? `${pendingUserDecision.decision.decisionId}:${pendingUserDecision.decision.answerDeliveryState}:${settledQuestionIds?.join(",") ?? ""}`
						: settledQuestionIds?.join(",") || null
				}
			/>
		</>
	);
	const handoverRecord = selection.card.taskMainSessionHandover;
	const pendingMainSessionHandoverTargetState: PendingMainSessionHandoverEmptyTerminalState | null =
		handoverRecord &&
		handoverRecord.targetTaskConversationSessionId === selectedTaskConversationSessionId &&
		handoverRecord.status !== "completed" &&
		handoverRecord.status !== "cancelled"
			? handoverRecord.status === "failed"
				? "failed"
				: "in_progress"
			: null;
	const visibleMobileTab = foregroundBelongsToThisTask
		? foregroundView?.target?.viewKind === "task_visualization"
			? "visualizations"
			: "sessions"
		: mobileTab;
	const isAgentTerminalRestartHotkeyEnabled =
		!sessionInputDisabled &&
		!taskLookupWorkbenchContent &&
		!foregroundView?.target &&
		!(gitHistoryPanel && !isMobile) &&
		!(isMobile && visibleMobileTab !== "chat") &&
		!(!isMobile && isDiffExpanded);
	const isTaskMessageComposerColumn =
		selection.column.id === "in_progress" || selection.column.id === "review" || selection.column.id === "validation";
	// 未开始的卡上也可能有侧会话在跑，那个会话照常能收消息。
	const isSelectedConversationSessionLive =
		activeTaskConversationSessionSummary !== null &&
		resolveSessionFacets(activeTaskConversationSessionSummary).liveness === "live";

	const nativeChatNeedsFirstStart =
		isNativeChat &&
		!isSelectedConversationSessionLive &&
		isTaskCardMainSessionNeverSuccessfullyLaunched(selection.card, activeTaskConversationSessionSummary);
	const nativeChatAction = isSelectedConversationSessionLive ? "stop" : "restart";
	const nativeChatStartUnconfirmed =
		nativeChatNeedsFirstStart &&
		!selection.card.mainTaskConversationSessionId &&
		!selection.card.taskShelvingState?.isShelved &&
		!isTaskExecutionWriteDisabled &&
		Boolean(selection.card.prompt.trim()) &&
		(selection.card.backlogTaskStartReadinessReview?.phase === "waiting_for_evidence" ||
			selection.card.backlogTaskStartReadinessReview?.phase === "start_failed" ||
			Boolean(activeTaskConversationSessionSummary?.warningMessage));
	const messageSendBlockedReason = isMovedOutTaskReadOnly
		? "任务已迁到另一台设备，请在那边发送"
		: isDoneTaskReadOnly
			? "任务已结案，重新打开后才能发送"
			: isPeerInstanceReadOnlyGrant
				? "这台设备只给了只读权限，不能发送"
				: nativeChatReadOnly
					? "请在本机桌面打开主会话后发送"
					: switchPending
						? transportSwitch?.requiresStop
							? "请先停止任务。草稿会保留。"
							: transportSwitch?.phase === "failed"
								? "请先重试切换或返回原界面。草稿会保留。"
								: "正在切换界面，草稿会保留。"
						: isTaskMessageComposerColumn || isSelectedConversationSessionLive
							? null
							: "任务还没开始，启动后才能发送";
	// ACP 直接使用聊天面板的输入框。可写 TUI 的草稿覆盖实时终端，其他面板保持行内找回入口。
	const messageComposer =
		messageDraftTarget &&
		effectiveTaskConversationSessionAgentId !== "cline" &&
		(sessionInputDisabled || !showAgentConversationChatPanel)
			? {
					target: messageDraftTarget,
					sendBlockedReason: messageSendBlockedReason,
					isShownOnlyWithUnsentContent:
						isDoneTaskReadOnly || nativeChatReadOnly || switchPending || !isTaskMessageComposerColumn,
					isAgentTurnRunning:
						owningPeerKanbanInstance === null &&
						activeTaskConversationSessionSummary !== null &&
						resolveSessionFacets(activeTaskConversationSessionSummary).turnOwner === "agent" &&
						resolveSessionFacets(activeTaskConversationSessionSummary).liveness === "live",
					terminalInputBoxOccupiedNotice: activeTaskConversationSessionSummary?.terminalDeliveryContention
						?.inputBoxHasUncommittedText
						? "终端输入框里有还没提交的内容，先不写入，免得混在一起。可以在终端里发出它，或按 Ctrl+C 清掉"
						: null,
				}
			: null;
	const showsTerminalOverlay =
		isTaskTerminalEnabled && !isTaskExecutionWriteDisabled && !showAgentConversationChatPanel && !nativeChatReadOnly;
	const isAgentPanelVisible =
		!taskLookupWorkbenchContent &&
		(isMobile
			? visibleMobileTab === "chat"
			: !gitHistoryPanel && (!isDiffExpanded || isFocusViewWorkbenchSidebarHidden));
	const agentSessionContent = isDoneTaskReadOnly ? (
		<ReadOnlyTaskConversationHistoryPanel
			key={JSON.stringify([
				currentProjectId,
				selection.card.id,
				selectedTaskConversationSessionId,
				selection.card.createdAt,
			])}
			workspaceId={currentProjectId}
			workspaceTaskId={selection.card.id}
			taskConversationSessionId={selectedTaskConversationSessionId}
			taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
			onRestoreTask={
				!isPeerInstanceWriteDisabled && onRestoreTaskFromTrash
					? () => onRestoreTaskFromTrash(selection.card.id)
					: undefined
			}
		/>
	) : effectiveTaskConversationSessionAgentId === "cline" ? (
		<div role="status" className="flex items-center gap-2 p-4 text-sm text-text-secondary">
			<AgentBrandIcon agentId="cline" size={16} muted />
			<span>Cline agent 已退役。旧卡片和会话数据仍保留；请选择其他 Agent 开始新会话。</span>
		</div>
	) : showAgentConversationChatPanel ? (
		<AgentConversationChatPanel
			isPanelVisible={boardActive && isAgentPanelVisible}
			ref={agentConversationChatPanelRef}
			key={isNativeChat ? `agent-chat:${sessionIdentityKeySuffix}` : undefined}
			refreshKey={
				isNativeChat
					? `${runtimeStreamSnapshotGeneration}:${taskChatGapRevisionByTaskId?.[selectedTaskConversationSessionId] ?? 0}`
					: undefined
			}
			isRuntimeDisconnected={isRuntimeDisconnected}
			sessionControl={
				!isNativeChat || sessionInputDisabled
					? undefined
					: nativeChatNeedsFirstStart &&
							onStartTask &&
							(selection.column.id === "backlog" || selection.column.id === "in_progress")
						? nativeChatStartUnconfirmed && onStartFreshTaskSessionWithOriginalPrompt
							? {
									action: "start",
									originalPromptToResend: selection.card.prompt,
									run: async () => {
										await onStartFreshTaskSessionWithOriginalPrompt(selection.card.id);
										return { ok: true };
									},
								}
							: {
									action: "start",
									run: async () => {
										onStartTask(selection.card.id);
										return { ok: true };
									},
								}
						: !nativeChatNeedsFirstStart && isTaskMessageComposerColumn && onControlNativeChatSession
							? { action: nativeChatAction, run: () => onControlNativeChatSession(nativeChatAction) }
							: undefined
			}
			taskId={selectedTaskConversationSessionId}
			messageDraftTarget={messageDraftTarget}
			agentEntryKeyboardFocusRequestKey={agentEntryKeyboardFocusRequestKey}
			summary={activeTaskConversationSessionSummary}
			// 会话面板由多种传输形态共用，面板内部据此决定是否显示 Cline 专属的 provider/模型控件。
			agentId={effectiveTaskConversationSessionAgentId ?? undefined}
			taskColumnId={selection.column.id}
			defaultMode={
				activeTaskConversationSessionSummary?.taskConversationSessionMetadata?.taskConversationSessionRole ===
				"by_the_way"
					? "plan"
					: "act"
			}
			showComposerModeToggle={false}
			onNativeSummary={
				isNativeChat &&
				(!nativeChatNeedsFirstStart ||
					(activeTaskConversationSessionSummary &&
						resolveSessionFacets(activeTaskConversationSessionSummary).liveness === "failed"))
					? onSessionSummary
					: undefined
			}
			workspaceId={currentProjectId}
			onSendMessage={sessionInputDisabled ? undefined : onSendAgentConversationChatMessage}
			onCancelTurn={sessionInputDisabled ? undefined : onCancelAgentConversationChatTurn}
			onResolveUserDecision={
				sessionInputDisabled || isPeerInstanceTerminalAccessWithheld ? undefined : onResolveTaskAgentUserDecision
			}
			onLoadMessages={
				provisionalTarget || (nativeChatNeedsFirstStart && !activeTaskConversationSessionSummary)
					? undefined
					: onLoadAgentConversationChatMessages
			}
			incomingMessages={provisionalTarget ? null : activeTaskConversationSessionMessages}
			incomingMessage={
				isMainTaskConversationSessionSelected && !provisionalTarget ? latestAgentConversationChatMessage : null
			}
			onCommit={
				!sessionInputDisabled && isMainTaskConversationSessionSelected && onAgentCommitTask
					? () => onAgentCommitTask(selection.card.id)
					: undefined
			}
			onOpenPr={
				!sessionInputDisabled && isMainTaskConversationSessionSelected && onAgentOpenPrTask
					? () => onAgentOpenPrTask(selection.card.id)
					: undefined
			}
			isCommitLoading={agentCommitTaskLoadingById?.[selection.card.id] ?? false}
			isOpenPrLoading={agentOpenPrTaskLoadingById?.[selection.card.id] ?? false}
			showMoveToTrash={isMainTaskConversationSessionSelected && showMoveToTrashActions}
			onMoveToTrash={onMoveToTrash}
			isMoveToTrashLoading={isMoveToTrashLoading}
			showMoveToValidation={isMainTaskConversationSessionSelected && showMoveToValidationActions}
			onMoveToValidation={onMoveToValidation}
			isMoveToValidationLoading={isMoveToValidationLoading}
			// 「存为 finding」（蓝图 §D.2.1）：查重集合 + turn 投影（锚三元 commit 解析）；
			// 不传 exploratoryFindings 时消息项不出该 affordance。聊天内锚 chip 已休眠：不传 resolver。
			exploratoryFindings={exploratoryFindings}
			turnProjection={conversationSessionTurnProjection.projection}
			sendBlockedReason={
				messageSendBlockedReason ?? (nativeChatNeedsFirstStart ? "请先启动对话，草稿会保留。" : null)
			}
			isReadOnly={sessionInputDisabled}
			readOnlyNotice={
				nativeChatReadOnly
					? "仅可在本机桌面操作可执行任务的主会话。"
					: isPeerInstanceWriteDisabled
						? peerPermissionModeNoticeText
						: null
			}
			readOnlyNoticeAction={
				isPeerInstanceWriteDisabled && owningPeerKanbanInstance && onOpenPeerKanbanInstanceManagement ? (
					<Button
						size="sm"
						variant="default"
						data-testid="peer-readonly-notice-open-management-button"
						onClick={(event) => {
							event.currentTarget.focus({ preventScroll: true });
							onOpenPeerKanbanInstanceManagement(owningPeerKanbanInstance.persistentKanbanInstanceId, {
								expandEndpoints: isPeerInstanceTemporarilyDisconnected,
								highlightReason: isPeerInstanceTemporarilyDisconnected
									? "disconnected"
									: isPeerInstanceProtocolVersionIncompatible
										? null
										: "permission_upgrade",
							});
						}}
					>
						管理连接与权限
					</Button>
				) : null
			}
		/>
	) : isPeerTranscriptDocumentReaderDefaultMode ? (
		<div
			className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0"
			data-peer-transcript-document-reader-default-mode=""
		>
			{peerPermissionModeNoticeText ? (
				<div
					role="status"
					data-peer-permission-mode-notice=""
					className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-2 px-3 py-2 text-xs text-text-secondary"
				>
					<span className="min-w-0 flex-1">{peerPermissionModeNoticeText}</span>
					<div className="flex shrink-0 items-center gap-1.5">
						{isPeerInstanceTemporarilyDisconnected && onForceRecheckPeerConnection ? (
							<Button size="sm" variant="default" onClick={onForceRecheckPeerConnection}>
								立即重试
							</Button>
						) : null}
						{owningPeerKanbanInstance && onOpenPeerKanbanInstanceManagement ? (
							<Button
								size="sm"
								variant="default"
								data-testid="peer-permission-notice-open-management-button"
								onClick={(event) => {
									event.currentTarget.focus({ preventScroll: true });
									onOpenPeerKanbanInstanceManagement(owningPeerKanbanInstance.persistentKanbanInstanceId, {
										expandEndpoints: isPeerInstanceTemporarilyDisconnected,
										highlightReason: isPeerInstanceTemporarilyDisconnected
											? "disconnected"
											: isPeerInstanceProtocolVersionIncompatible
												? null
												: "permission_upgrade",
									});
								}}
							>
								管理连接与权限
							</Button>
						) : null}
					</div>
				</div>
			) : null}
			<TaskConversationTranscriptDocumentReaderPanel
				answerStreaming={turnProjectionRefreshFacets?.turnOwner === "agent"}
				key={JSON.stringify([
					currentProjectId,
					selection.card.id,
					selectedTaskConversationSessionId,
					selection.card.createdAt,
				])}
				workspaceId={currentProjectId}
				workspaceTaskId={selection.card.id}
				taskConversationSessionId={selectedTaskConversationSessionId}
				taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
				nativeTranscriptBindingKey={JSON.stringify([
					activeTaskConversationSessionSummary?.agentId,
					activeTaskConversationSessionSummary?.workspacePath,
					activeTaskConversationSessionSummary?.agentNativeConversationSessionIdentity?.sourceAgentId,
					activeTaskConversationSessionSummary?.agentNativeConversationSessionIdentity?.nativeSessionId,
					activeTaskConversationSessionSummary?.agentNativeConversationSessionIdentity?.transcriptPath,
				])}
				isVisible={boardActive && isAgentPanelVisible}
				scrollContainerRef={peerTranscriptReaderScrollContainerRef}
			/>
			{isMobile && !taskLookupWorkbenchContent && mobileTab === "chat" ? (
				<div className="absolute bottom-[max(0.5rem,env(safe-area-inset-bottom))] right-[max(0.5rem,env(safe-area-inset-right))] z-20 flex flex-col items-end gap-1">
					<TerminalMouseWheelScrollButtons
						interactionIdentity={JSON.stringify([
							currentProjectId,
							selection.card.id,
							selectedTaskConversationSessionId,
							"peer-transcript-reader",
						])}
						onScrollByMouseWheelLines={scrollPeerTranscriptReaderByMouseWheelLines}
						isFloating
					/>
				</div>
			) : null}
		</div>
	) : (
		<AgentTerminalPanel
			taskId={selectedTaskConversationSessionId}
			taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
			shortcutInputFocusHandleRef={terminalShortcutInputFocusHandleRef}
			workspaceId={currentProjectId}
			terminalEnabled={isTaskTerminalEnabled}
			messageComposer={showsTerminalOverlay ? messageComposer : null}
			isVisible={isAgentPanelVisible}
			disableTerminalInput={sessionInputDisabled}
			isMouseWheelScrollInteractionEnabled={!taskLookupWorkbenchContent && (!isMobile || mobileTab === "chat")}
			isRestartHotkeyEnabled={isAgentTerminalRestartHotkeyEnabled}
			agentEntryKeyboardFocusRequestKey={agentEntryKeyboardFocusRequestKey}
			// Focus View 打开期间组合根注册切卡热键 alt+↑/↓，所以这个终端可以把它放行给 document。
			isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView
			summary={activeTaskConversationSessionSummary}
			onSummary={onSessionSummary}
			// 启动史证据只对主会话成立（卡片字段与任务 worktree 描述的都是主会话）；侧问会话不传，沿用旧解释。
			taskAgentSessionLaunchHistoryEvidence={
				isMainTaskConversationSessionSelected ? mainTaskAgentSessionLaunchHistoryEvidence : undefined
			}
			pendingMainSessionHandoverTargetState={pendingMainSessionHandoverTargetState}
			// In Progress 可就地启动；跨实例认领且主会话降级为 fresh_session/no_session 停在 Review/Validation 时也允许就地启动新主会话。
			onStartTaskAgentSessionWithTaskPrompt={
				!sessionInputDisabled &&
				isMainTaskConversationSessionSelected &&
				(selection.column.id === "in_progress" ||
					((selection.column.id === "review" || selection.column.id === "validation") &&
						isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation(selection.card))) &&
				onStartTask
					? () => onStartTask(selection.card.id)
					: undefined
			}
			onCommit={
				!sessionInputDisabled && isMainTaskConversationSessionSelected && onAgentCommitTask
					? () => onAgentCommitTask(selection.card.id)
					: undefined
			}
			onOpenPr={
				!sessionInputDisabled && isMainTaskConversationSessionSelected && onAgentOpenPrTask
					? () => onAgentOpenPrTask(selection.card.id)
					: undefined
			}
			isCommitLoading={agentCommitTaskLoadingById?.[selection.card.id] ?? false}
			isOpenPrLoading={agentOpenPrTaskLoadingById?.[selection.card.id] ?? false}
			showSessionToolbar={false}
			mobileHeaderToolbarElement={mobileHeaderToolbarElement}
			headerInformationContent={sessionInformationActions}
			narrowMobileInformationContent={
				<div
					key={JSON.stringify([currentProjectId, selection.card.id, selectedTaskConversationSessionId])}
					className="flex flex-col gap-1"
				>
					<TaskEstimatedCostDetailPanel
						workspaceId={currentProjectId}
						taskCardId={selection.card.id}
						taskCreatedAtEpochMs={selection.card.createdAt}
					/>
					<TaskResourceUsageDetailPanel taskCardId={selection.card.id} presentation="toolbar_popover" />
				</div>
			}
			autoFocus={!taskLookupWorkbenchContent}
			showPendingTaskActions={
				isMainTaskConversationSessionSelected &&
				!isMovementWithheldForSelectedCard &&
				selection.column.id === "in_progress" &&
				Boolean(onMoveToTrash || onMoveToValidation)
			}
			showMoveToTrash={
				!isTaskExecutionWriteDisabled && isMainTaskConversationSessionSelected && showMoveToTrashActions
			}
			onMoveToTrash={isTaskExecutionWriteDisabled ? undefined : onMoveToTrash}
			isMoveToTrashLoading={isMoveToTrashLoading}
			showMoveToValidation={
				!isTaskExecutionWriteDisabled && isMainTaskConversationSessionSelected && showMoveToValidationActions
			}
			onMoveToValidation={isTaskExecutionWriteDisabled ? undefined : onMoveToValidation}
			isMoveToValidationLoading={isMoveToValidationLoading}
			panelBackgroundColor="var(--color-surface-0)"
			terminalBackgroundColor={terminalThemeColors.surfacePrimary}
			cursorColor={terminalThemeColors.textPrimary}
			taskColumnId={selection.column.id}
			isTaskShelved={selection.card.taskShelvingState?.isShelved === true}
			// 「用原 prompt 全新开局」只给未交接过主会话的主会话：侧问会话的 prompt 不在卡片上，
			// 已交接过主会话的卡（如 77040）再按卡片 ID 启动会被重定向，不应提供全新开局按钮。
			originalTaskPromptForFreshStart={
				!sessionInputDisabled &&
				!transportSwitch &&
				isMainTaskConversationSessionSelected &&
				!selection.card.mainTaskConversationSessionId
					? selection.card.prompt
					: null
			}
			onStartFreshAgentSessionWithOriginalTaskPrompt={
				!sessionInputDisabled &&
				!transportSwitch &&
				isMainTaskConversationSessionSelected &&
				!selection.card.mainTaskConversationSessionId &&
				onStartFreshTaskSessionWithOriginalPrompt
					? (confirmation) => onStartFreshTaskSessionWithOriginalPrompt(selection.card.id, confirmation)
					: undefined
			}
			taskOverview={taskContextOverviewMetadata}
		/>
	);
	// 提问它的那个会话活体仍在跑、且仍停在提问回合 ⇒ 终端里此刻显示的就是这道题的交互式选择器。
	// 活体不同（Kanban / 系统重启后 resume、会话被回收后重建）或来源不明（转录补录）⇒ 选择器早已不在。
	const isAgentStoppedOnPendingQuestionSelectorInLiveTerminal =
		pendingUserDecision.decision !== null &&
		pendingUserDecision.decision.originRuntimeSessionIncarnationId !== null &&
		pendingUserDecision.decision.originRuntimeSessionIncarnationId ===
			(activeTaskConversationSessionSummary?.runtimeSessionIncarnationId ?? null) &&
		pendingUserDecision.decision.nativeToolCallOutcome === undefined &&
		(pendingUserDecision.decision.agentId === "codex" || pendingUserDecisionSessionFacets?.turnOwner === "user") &&
		pendingUserDecisionSessionFacets?.liveness === "live" &&
		(pendingUserDecision.decision.agentId === "codex" ||
			pendingUserDecisionSessionFacets.userTurnKind === "question");
	const isSameLiveIncarnationRunningNewTurn =
		pendingUserDecision.decision !== null &&
		pendingUserDecision.decision.originRuntimeSessionIncarnationId !== null &&
		pendingUserDecision.decision.originRuntimeSessionIncarnationId ===
			(activeTaskConversationSessionSummary?.runtimeSessionIncarnationId ?? null) &&
		pendingUserDecisionSessionFacets?.liveness === "live" &&
		pendingUserDecisionSessionFacets.turnOwner === "agent";
	const isPendingQuestionRaisedByEarlierAgentSessionIncarnation =
		pendingUserDecision.decision !== null &&
		((pendingUserDecision.decision.nativeToolCallOutcome !== undefined && !isSameLiveIncarnationRunningNewTurn) ||
			pendingUserDecision.decision.originRuntimeSessionIncarnationId === null ||
			pendingUserDecision.decision.originRuntimeSessionIncarnationId !==
				(activeTaskConversationSessionSummary?.runtimeSessionIncarnationId ?? null) ||
			(pendingUserDecision.decision.agentId === "antigravity" &&
				pendingUserDecisionSessionFacets?.liveness !== "live"));
	const canOperateQuestion = !sessionInputDisabled && !isPeerInstanceTerminalAccessWithheld;
	const agentChatPanel = (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			{(isDoneTaskReadOnly || showAgentConversationChatPanel || isPeerTranscriptDocumentReaderDefaultMode) &&
			!isMobile ? (
				<div className="flex h-8 min-w-0 shrink-0 items-center gap-1 border-b border-border px-2">
					{sessionInformationActions}
				</div>
			) : null}
			{localPrimarySession &&
				currentProjectId &&
				nativeChatTransport &&
				effectiveTaskConversationSessionAgentId &&
				!isTaskExecutionWriteDisabled &&
				isTaskMessageComposerColumn &&
				!selection.card.taskShelvingState?.isShelved &&
				(selection.card.sessionTransportSwitch ||
					!isTaskCardMainSessionNeverSuccessfullyLaunched(
						selection.card,
						activeTaskConversationSessionSummary,
					)) && (
					<NativeSessionTransportControl
						key={JSON.stringify([
							currentProjectId,
							selection.card.id,
							selection.card.createdAt,
							effectiveTaskConversationSessionAgentId,
						])}
						workspaceId={currentProjectId}
						taskId={selection.card.id}
						createdAt={selection.card.createdAt}
						agentId={effectiveTaskConversationSessionAgentId}
						summary={activeTaskConversationSessionSummary}
						activeChat={isNativeChat}
						pending={selection.card.sessionTransportSwitch}
						disconnected={isRuntimeDisconnected}
						hasPendingDecision={!!pendingUserDecision.decision}
					/>
				)}
			{pendingUserDecision.transcriptRecoveryNotice ? (
				<p role="status" className="px-3 py-2 text-xs text-text-secondary">
					{pendingUserDecision.transcriptRecoveryNotice}
				</p>
			) : null}
			{pendingUserDecision.decision &&
			(canOperateQuestion || (!isDoneTaskReadOnly && pendingUserDecision.decision.recordedAnswerQuestionAnswers)) ? (
				<AgentRaisedPendingUserDecisionPanel
					key={JSON.stringify([
						currentProjectId,
						selectedTaskConversationSessionId,
						pendingUserDecision.decision.decisionId,
					])}
					workspaceId={currentProjectId}
					decision={pendingUserDecision.decision}
					isSubmitting={!canOperateQuestion || pendingUserDecision.isSubmitting}
					onAnswer={pendingUserDecision.answer}
					onDismiss={pendingUserDecision.dismiss}
					onReconcileDelivery={pendingUserDecision.reconcileDelivery}
					onConfirmHandled={pendingUserDecision.confirmHandled}
					onFillAnswer={
						canOperateQuestion &&
						pendingUserDecision.decision.taskId === selectedTaskConversationSessionId &&
						(!pendingUserDecision.decision.nativeConversationSessionId ||
							pendingUserDecision.decision.nativeConversationSessionId ===
								activeTaskConversationSessionSummary?.agentNativeConversationSessionIdentity
									?.nativeSessionId) &&
						pendingUserDecisionSessionFacets?.liveness === "live" &&
						(!pendingUserDecisionSessionFacets.userTurnKind ||
							pendingUserDecisionSessionFacets.userTurnKind === "review") &&
						!isPeerTranscriptDocumentReaderDefaultMode &&
						(showAgentConversationChatPanel || (isTaskTerminalEnabled && onAddReviewComments))
							? handleFillPromptIntoActiveInput
							: undefined
					}
					onDecisionNoLongerPending={() => void pendingUserDecision.refresh()}
					agentResponseGenerationTurnSequence={
						activeTaskConversationSessionSummary?.agentResponseGenerationTurnSequence ?? 0
					}
					isAgentStoppedOnThisQuestionSelectorInLiveTerminal={
						isAgentStoppedOnPendingQuestionSelectorInLiveTerminal
					}
					isQuestionRaisedByEarlierAgentSessionIncarnation={
						isPendingQuestionRaisedByEarlierAgentSessionIncarnation
					}
				/>
			) : null}
			{agentSessionContent}
			{messageDraftTarget ? (
				<OtherSessionTaskMessageDraftNotice
					target={messageDraftTarget}
					onSelectConversationSession={setSelectedTaskConversationSessionId}
				/>
			) : null}
			{messageComposer && !showsTerminalOverlay ? (
				<TaskMessageComposer
					key={`task-message-composer:${serializeTaskMessageDraftKey(messageComposer.target)}`}
					{...messageComposer}
				/>
			) : null}
		</div>
	);

	const handleMobileTabChange = (tab: MobileTab) => {
		if (tab !== "visualizations") taskVisualizations.dismissAutomaticPreview();
		setMobileTab(tab);
		if (isDetailUtilityTab(tab)) setDetailUtilityTab(tab);
	};
	const mobileVisibleWorkbenchModules: TaskWorkbenchModule[] =
		visibleMobileTab === "task_files"
			? ["task_files"]
			: visibleMobileTab === "progress"
				? ["task_progress"]
				: visibleMobileTab === "visualizations"
					? ["task_visualizations"]
					: visibleMobileTab === "sessions"
						? ["task_sessions", "file_exchange", "exploration_map", "cross_task_relations"]
						: visibleMobileTab === "queue"
							? ["prompt_queue"]
							: isDetailUtilityTab(visibleMobileTab)
								? ["prompt_tools"]
								: [];

	// 断点只改变布局与可见性；Agent、工作台模块和 iframe 始终留在同一棵内容树。
	const isTaskListSidebarEffectivelyHidden =
		isFocusViewTaskListSidebarHidden || (isDiffExpanded && !taskLookupWorkbenchContent);
	const taskListSidebarHideButton =
		!isMobile && onToggleFocusViewTaskListSidebar ? (
			<DesktopSidebarVisibilityButton
				side="left"
				label="任务列表"
				isHidden={false}
				compact
				onToggle={onToggleFocusViewTaskListSidebar}
			/>
		) : undefined;
	const toggleWorkbenchSidebar = () => {
		onFocusViewWorkbenchSidebarHiddenChange?.(!isFocusViewWorkbenchSidebarHidden);
		setIsDiffExpanded(false);
	};
	const workbenchSidebarHideButton =
		!isMobile && onFocusViewWorkbenchSidebarHiddenChange ? (
			<DesktopSidebarVisibilityButton
				side={isWorkbenchBelowAgent ? "bottom" : "right"}
				label="任务工作台"
				isHidden={false}
				onToggle={toggleWorkbenchSidebar}
			/>
		) : undefined;
	return (
		<MobileFocusViewIdleCollapseControllerProvider value={isMobile ? mobileFocusViewIdleCollapseController : null}>
			<MobileFocusViewCollapsibleControlsProvider value={isMobile ? mobileControls : null}>
				<div
					ref={mobileFocusViewRootRef}
					className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface-0"
					data-verification-anchor={taskDetailAnchorKey(selection.card.id)}
				>
					{messageDraftTarget && !messageComposer ? (
						<TrialTaskNotice key={serializeTaskMessageDraftKey(messageDraftTarget)} target={messageDraftTarget} />
					) : null}
					{currentProjectId ? (
						<TaskEditorCreationProgressNotice
							key={`${currentProjectId}:${selection.card.id}:${selection.card.createdAt}`}
							workspaceId={currentProjectId}
							taskId={selection.card.id}
							taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
							readOnly={isTaskExecutionWriteDisabled}
						/>
					) : null}
					{isMobile && !taskLookupWorkbenchContent ? (
						<>
							<MobileFocusedTaskCardHeader
								terminalToolbarHostRef={
									showAgentConversationChatPanel ||
									isDoneTaskReadOnly ||
									isPeerTranscriptDocumentReaderDefaultMode
										? undefined
										: setMobileHeaderToolbarElement
								}
								sessionInformationContent={
									showAgentConversationChatPanel ||
									isDoneTaskReadOnly ||
									isPeerTranscriptDocumentReaderDefaultMode
										? sessionInformationActions
										: undefined
								}
								expandedSessionActionsContent={
									<>
										<AgentSystemPromptButton
											key={`mobile-system-prompt:${sessionIdentityKeySuffix}`}
											workspaceId={currentProjectId}
											agentId={effectiveTaskConversationSessionAgentId ?? null}
											task={{
												taskId: selection.card.id,
												createdAt: selection.card.createdAt,
												conversationSessionId: selectedTaskConversationSessionId,
											}}
											compact
											buttonClassName="h-11 w-11 shrink-0"
											disabledReason={systemPromptDisabledReason}
										/>
										<TaskMainSessionPlanDownloadButton
											workspaceId={currentProjectId}
											taskId={selection.card.id}
											taskCreatedAtEpochMs={selection.card.createdAt}
											buttonClassName="h-11 w-11 shrink-0"
										/>
									</>
								}
								currentWorkPhaseGoalContent={
									<div className="space-y-1">
										<AgentWorkProgress
											summary={activeTaskConversationSessionSummary}
											isProgressHistoryVisible
										/>
										<button
											type="button"
											onClick={() => handleMobileTabChange("progress")}
											className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline"
										>
											<Activity size={11} />
											<span>查看实时进度、阻塞与证据</span>
										</button>
									</div>
								}
								taskCreationOriginContent={
									<TaskCreationOriginSection
										projectId={currentProjectId}
										taskId={selection.card.id}
										taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
									/>
								}
								onBackToBoard={onBackToBoard}
								navigationAndToolsControls={mobileControls}
								key={mobileFocusedTaskIdentity}
								stageDisplayName={selection.column.title}
								idleCollapseController={mobileFocusViewIdleCollapseController}
								taskCardWorkspaceIdForCrossProjectGitMetadataPolling={currentProjectId}
								cardBusinessProps={buildTaskCardBusinessProps({
									card: selection.card,
									taskSessions,
									columnId: selection.column.id,
									sessionSummary:
										resolveMainTaskConversationSessionSummary(selection.card, taskSessions) ??
										sessionSummary ??
										undefined,
									selected: true,
									workspacePath,
									defaultAgentId: focusedCardDefaultAgentId,
									handlers: {
										onStartTask: isPeerInstanceWriteDisabled ? undefined : onStartTask,
										onEditTask: isPeerInstanceWriteDisabled ? undefined : onEditTask,
										onSaveTitle: isPeerInstanceWriteDisabled ? undefined : onSaveTaskTitle,
										onMoveToTrashTask: isPeerInstanceWriteDisabled ? undefined : onMoveReviewCardToTrash,
										onMoveToValidationTask: isPeerInstanceWriteDisabled
											? undefined
											: onMoveReviewCardToValidation,
										onMoveToReviewTask: isPeerInstanceWriteDisabled ? undefined : onMoveCardToReview,
										onRestoreFromTrashTask: isPeerInstanceWriteDisabled ? undefined : onRestoreTaskFromTrash,
										onDeleteTask: isPeerInstanceWriteDisabled ? undefined : onDeleteTask,
										onRequestPinToTaskPinboard: isPeerInstanceWriteDisabled
											? undefined
											: onRequestPinToTaskPinboard,
										onUnpinFromTaskPinboard: isPeerInstanceWriteDisabled
											? undefined
											: onUnpinFromTaskPinboard,
										initiatives,
										onSetTaskInitiative:
											owningPeerKanbanInstance !== null || isPeerInstanceWriteDisabled
												? undefined
												: onSetTaskInitiative,
										onSetTaskShelvingState: isPeerInstanceWriteDisabled ? undefined : onSetTaskShelvingState,
										resolveTaskWorkspaceAbsoluteDirectoryPath,
										moveToTrashLoadingById: moveToTrashLoadingById ?? {
											[selection.card.id]: isMoveToTrashLoading ?? false,
										},
										moveToValidationLoadingById: { [selection.card.id]: isMoveToValidationLoading ?? false },
										moveToReviewLoadingById,
									},
								})}
							/>
							<div
								hidden={!mobileControls.upperNavigationAndToolsExpanded}
								className="shrink-0"
								data-mobile-focus-view-detail-tabs=""
							>
								{viewingSystemHost?.viewingSystemModel?.topicMap && (
									<button
										type="button"
										className="px-3 py-1 text-sm text-accent"
										onClick={() => viewingSystemHost.viewingSystemModel?.topicMap?.show()}
									>
										话题地图
									</button>
								)}
								<MobileDetailTabBar
									activeTab={mobileTab}
									onTabChange={handleMobileTabChange}
									showWorkspaceChangesTabs={isTaskChangesSidebarOpen}
									queuedPromptTaskId={selectedTaskConversationSessionId}
									queuedPromptCountIndicator={queuedPromptCountIndicator}
								/>
							</div>
						</>
					) : null}
					<div ref={detailLayoutRef} className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
						{!isMobile && isTaskListSidebarEffectivelyHidden && onToggleFocusViewTaskListSidebar ? (
							<DesktopSidebarVisibilityButton
								side="left"
								label="任务列表"
								isHidden
								onToggle={onToggleFocusViewTaskListSidebar}
							/>
						) : null}
						{!isMobile && isFocusViewWorkbenchSidebarHidden && onFocusViewWorkbenchSidebarHiddenChange ? (
							<DesktopSidebarVisibilityButton
								side={isWorkbenchBelowAgent ? "bottom" : "right"}
								label="任务工作台"
								isHidden
								onToggle={toggleWorkbenchSidebar}
							/>
						) : null}
						{!isMobile ? (
							<>
								<div
									data-focus-view-task-list-sidebar=""
									className="flex min-h-0 min-w-0"
									style={{
										width: taskCardsPanelPercent,
										display:
											isFocusViewTaskListSidebarHidden || (isDiffExpanded && !taskLookupWorkbenchContent)
												? "none"
												: undefined,
									}}
								>
									{viewingSystemHost?.viewingSystemModel ? (
										// 左栏卡片渲染角色（精简行、rail 焦点行克隆、hover 展开卡）都在这棵子树里，一处提供紧凑密度即全覆盖。
										<TaskCardBodyVisualDensityProvider value="compact_row_in_focus_view_left_column">
											<div className="flex min-h-0 w-full flex-col overflow-hidden bg-surface-0">
												<ViewingSystemPanel
													sidebarVisibilityButton={taskListSidebarHideButton}
													host={viewingSystemHost}
													currentProjectTaskCards={
														viewingSystemHost.currentProjectTaskCardsForRowExpansion ?? null
													}
													defaultAgentId={
														viewingSystemHost.defaultAgentId ??
														(isCurrentProjectRemoteByIdentity ? null : selectedAgentId)
													}
													onOpenPermanentlyDeletedTaskHistory={onOpenPermanentlyDeletedTaskHistory}
												/>
											</div>
										</TaskCardBodyVisualDensityProvider>
									) : null}
								</div>
								{!isMobile &&
								!isFocusViewTaskListSidebarHidden &&
								(!isDiffExpanded || taskLookupWorkbenchContent) ? (
									<ResizeHandle
										orientation="vertical"
										ariaLabel="Resize task cards and detail panels"
										onMouseDown={handleSeparatorMouseDown}
										className="z-10"
									/>
								) : null}
							</>
						) : null}
						<div
							className="relative flex min-h-0 min-w-0 flex-col overflow-hidden"
							style={{
								width:
									isMobile ||
									isFocusViewTaskListSidebarHidden ||
									(isDiffExpanded && !taskLookupWorkbenchContent)
										? "100%"
										: detailContentPanelPercent,
							}}
						>
							{taskLookupWorkbenchContent}
							<div style={{ display: taskLookupWorkbenchContent ? "none" : "contents" }}>
								{gitHistoryPanel && !isMobile ? (
									<div className="flex min-h-0 flex-1 overflow-hidden">{gitHistoryPanel}</div>
								) : null}
								<div
									ref={mainRowRef}
									data-focus-view-panel-arrangement={isMobile ? undefined : desktopArrangement.arrangement}
									className={cn(
										"relative flex min-h-0 flex-1 overflow-hidden",
										(isMobile || isWorkbenchBelowAgent) && "flex-col",
									)}
									style={{ display: gitHistoryPanel && !isMobile ? "none" : undefined }}
								>
									<div
										data-focus-view-agent-panel=""
										className="flex min-h-0 min-w-0 flex-col"
										style={
											isMobile
												? { flex: "1 1 0", display: visibleMobileTab === "chat" ? "flex" : "none" }
												: agentPanelStyle
										}
									>
										{agentChatPanel}
									</div>
									{!isMobile && !isDiffExpanded && !isFocusViewWorkbenchSidebarHidden ? (
										<ResizeHandle
											orientation={isWorkbenchBelowAgent ? "horizontal" : "vertical"}
											ariaLabel="Resize agent and diff panels"
											onMouseDown={
												isWorkbenchBelowAgent
													? handleStackedAgentSeparatorMouseDown
													: showAgentConversationChatPanel
														? handleAgentDiffSeparatorMouseDown
														: handleTerminalDiffSeparatorMouseDown
											}
											className="z-10"
										/>
									) : null}
									<div
										data-focus-view-workbench-sidebar=""
										aria-hidden={!isMobile && isFocusViewWorkbenchSidebarHidden ? true : undefined}
										className="flex min-h-0 min-w-0 flex-col"
										style={
											isMobile
												? { flex: "1 1 0", display: visibleMobileTab === "chat" ? "none" : "flex" }
												: diffPanelStyle
										}
									>
										{isMobile ? (
											<>
												{/* Diff panel */}
												{isTaskChangesSidebarOpen ? (
													<div
														className="min-h-0 min-w-0 flex-1 flex-col"
														style={{ display: mobileTab === "diff" ? "flex" : "none" }}
													>
														<DiffToolbar
															mode={diffMode}
															onModeChange={setDiffMode}
															isExpanded={false}
															onToggleExpand={handleToggleDiffExpand}
															hideExpand
														/>
														{isWorkspaceChangesStaleAfterRefreshError && workspaceChangesError ? (
															<WorkspaceChangesStaleDataWarning
																error={workspaceChangesError}
																onRetry={() => void refreshWorkspaceChanges()}
																isRequestInFlight={isWorkspaceChangesRequestInFlight}
															/>
														) : null}
														<div className="flex min-h-0 flex-1">
															{isWorkspaceChangesMissingScope ? (
																<WorkspaceChangesUnavailablePanel
																	isDoneTaskReadOnly={isDoneTaskReadOnly}
																/>
															) : isWorkspaceChangesInitialError && workspaceChangesError ? (
																<WorkspaceChangesErrorPanel
																	error={workspaceChangesError}
																	onRetry={() => void refreshWorkspaceChanges()}
																	isRequestInFlight={isWorkspaceChangesRequestInFlight}
																/>
															) : isWorkspaceChangesInitialLoading ? (
																<WorkspaceChangesLoadingPanel panelFlex="1 1 0" />
															) : hasNoWorkspaceFileChanges ? (
																<WorkspaceChangesEmptyPanel title={emptyDiffTitle} />
															) : workspaceChanges !== null ? (
																<DiffViewerPanel
																	workspaceFiles={runtimeFiles}
																	selectedPath={selectedPath}
																	selectedPathExpandToken={selectedPathExpandToken}
																	onSelectedPathChange={setSelectedPath}
																	viewMode="unified"
																	onAddToTerminal={
																		!isTaskExecutionWriteDisabled &&
																		!isPeerTranscriptDocumentReaderDefaultMode &&
																		(onAddReviewComments || showAgentConversationChatPanel)
																			? injectTextIntoActiveInput
																			: undefined
																	}
																	onSendToTerminal={
																		!isTaskExecutionWriteDisabled &&
																		(onSendReviewComments || showAgentConversationChatPanel)
																			? handleSendDiffComments
																			: undefined
																	}
																	comments={diffComments}
																	onCommentsChange={setDiffComments}
																/>
															) : (
																<WorkspaceChangesLoadingPanel panelFlex="1 1 0" />
															)}
														</div>
													</div>
												) : null}
												{/* Files panel */}
												{isTaskChangesSidebarOpen ? (
													<div
														className="min-h-0 min-w-0 flex-1 flex-col"
														style={{ display: mobileTab === "files" ? "flex" : "none" }}
													>
														{isWorkspaceChangesStaleAfterRefreshError && workspaceChangesError ? (
															<WorkspaceChangesStaleDataWarning
																error={workspaceChangesError}
																onRetry={() => void refreshWorkspaceChanges()}
																isRequestInFlight={isWorkspaceChangesRequestInFlight}
															/>
														) : null}
														<div className="flex min-h-0 flex-1">
															{isWorkspaceChangesMissingScope ? (
																<WorkspaceChangesUnavailablePanel
																	isDoneTaskReadOnly={isDoneTaskReadOnly}
																/>
															) : isWorkspaceChangesInitialError && workspaceChangesError ? (
																<WorkspaceChangesErrorPanel
																	error={workspaceChangesError}
																	onRetry={() => void refreshWorkspaceChanges()}
																	isRequestInFlight={isWorkspaceChangesRequestInFlight}
																/>
															) : isWorkspaceChangesInitialLoading ? (
																<WorkspaceChangesLoadingPanel panelFlex="1 1 0" />
															) : workspaceChanges !== null ? (
																<FileTreePanel
																	workspaceFiles={runtimeFiles}
																	selectedPath={selectedPath}
																	onSelectPath={(path: string) => {
																		handleExplicitSelectPath(path);
																		setMobileTab("diff");
																	}}
																	panelFlex="1 1 0"
																/>
															) : (
																<WorkspaceChangesLoadingPanel panelFlex="1 1 0" />
															)}
														</div>
													</div>
												) : null}
											</>
										) : (
											<>
												{isTaskChangesSidebarOpen && !visualizationOverridesWorkspaceChanges ? (
													<div className="flex min-h-0 flex-1 flex-col">
														<div className="flex min-h-0 flex-1 flex-col">
															<DiffToolbar
																mode={diffMode}
																onModeChange={setDiffMode}
																isExpanded={isDiffExpanded}
																onToggleExpand={handleToggleDiffExpand}
																headerEndActions={workbenchSidebarHideButton}
															/>
															{isWorkspaceChangesStaleAfterRefreshError && workspaceChangesError ? (
																<WorkspaceChangesStaleDataWarning
																	error={workspaceChangesError}
																	onRetry={() => void refreshWorkspaceChanges()}
																	isRequestInFlight={isWorkspaceChangesRequestInFlight}
																/>
															) : null}
															<div className="flex min-h-0 flex-1">
																{isWorkspaceChangesMissingScope ? (
																	<WorkspaceChangesUnavailablePanel
																		isDoneTaskReadOnly={isDoneTaskReadOnly}
																	/>
																) : isWorkspaceChangesInitialError && workspaceChangesError ? (
																	<WorkspaceChangesErrorPanel
																		error={workspaceChangesError}
																		onRetry={() => void refreshWorkspaceChanges()}
																		isRequestInFlight={isWorkspaceChangesRequestInFlight}
																	/>
																) : isWorkspaceChangesInitialLoading ? (
																	<WorkspaceChangesLoadingPanel
																		panelFlex={detailDiffFileTreePanelFlex}
																	/>
																) : hasNoWorkspaceFileChanges ? (
																	<WorkspaceChangesEmptyPanel title={emptyDiffTitle} />
																) : workspaceChanges !== null ? (
																	<div ref={detailDiffRowRef} className="flex min-w-0 flex-1">
																		<div
																			className="flex min-h-0 min-w-0"
																			style={{ flex: `0 0 ${detailDiffContentPanelPercent}` }}
																		>
																			<DiffViewerPanel
																				workspaceFiles={runtimeFiles}
																				selectedPath={selectedPath}
																				selectedPathExpandToken={selectedPathExpandToken}
																				onSelectedPathChange={setSelectedPath}
																				viewMode={isDiffExpanded ? "split" : "unified"}
																				onAddToTerminal={
																					!isTaskExecutionWriteDisabled &&
																					!isPeerTranscriptDocumentReaderDefaultMode &&
																					(onAddReviewComments || showAgentConversationChatPanel)
																						? injectTextIntoActiveInput
																						: undefined
																				}
																				onSendToTerminal={
																					!isTaskExecutionWriteDisabled &&
																					(onSendReviewComments || showAgentConversationChatPanel)
																						? handleSendDiffComments
																						: undefined
																				}
																				comments={diffComments}
																				onCommentsChange={setDiffComments}
																			/>
																		</div>
																		<ResizeHandle
																			orientation="vertical"
																			ariaLabel="Resize detail diff panels"
																			onMouseDown={handleDetailDiffSeparatorMouseDown}
																			className="z-10"
																		/>
																		<div
																			className="flex min-h-0 min-w-0"
																			style={{ flex: `0 0 ${detailDiffFileTreePanelPercent}` }}
																		>
																			<FileTreePanel
																				workspaceFiles={runtimeFiles}
																				selectedPath={selectedPath}
																				onSelectPath={handleExplicitSelectPath}
																				onDownloadFile={
																					taskFilesUnavailable
																						? undefined
																						: (path) => void handleDownloadTaskFile(path)
																				}
																				panelFlex="1 1 0"
																			/>
																		</div>
																	</div>
																) : (
																	<WorkspaceChangesLoadingPanel
																		panelFlex={detailDiffFileTreePanelFlex}
																	/>
																)}
															</div>
														</div>
													</div>
												) : null}
											</>
										)}
										<div
											className="min-h-0 min-w-0 flex-1 flex-col"
											style={{
												display: isMobile
													? mobileVisibleWorkbenchModules.length > 0
														? "flex"
														: "none"
													: isTaskChangesSidebarOpen && !visualizationOverridesWorkspaceChanges
														? "none"
														: "flex",
											}}
										>
											<TaskWorkbench
												firstModuleHeaderEndActions={
													<>
														<PostDeployVerificationEntryNavigationButton taskId={selection.card.id} />
														{workbenchSidebarHideButton}
													</>
												}
												mobileModuleLayout={
													isMobile
														? {
																visibleModules: mobileVisibleWorkbenchModules,
																heightFillingModule: mobileVisibleWorkbenchModules[0] ?? null,
															}
														: undefined
												}
												moduleSelectionResetKey={mobileFocusedTaskIdentity}
												moduleSelectionRequest={workbenchModuleSelectionRequest}
												onModuleSelectionChange={(module) => {
													if (module !== "task_visualizations") {
														taskVisualizations.dismissAutomaticPreview();
														setVisualizationOverridesWorkspaceChanges(false);
													}
												}}
												queueAnnouncement={queuedPromptRestartReminderAnnouncement}
												queueVerificationAnchorKey={
													!isMobile
														? queuedTaskPromptDeliveryQueueTabAnchorKey(selectedTaskConversationSessionId)
														: undefined
												}
												isBelowAgent={isWorkbenchBelowAgent}
												arrangementPreference={desktopArrangement.preference}
												onArrangementPreferenceChange={desktopArrangement.setPreference}
												slotRatio={
													isWorkbenchBelowAgent ? workbenchSideBySideSlotRatio : detailRightPromptRatio
												}
												onSlotRatioChange={
													isWorkbenchBelowAgent
														? setWorkbenchSideBySideSlotRatio
														: setDetailRightPromptRatio
												}
												queueNotice={
													queuedPromptCountIndicator.pendingCount > 0 ||
													queuedPromptCountIndicator.hasFailedEntries ||
													queuedPromptCountIndicator.hasUnconfirmedEntries ? (
														<span className="inline-flex items-center gap-1">
															<ListOrdered size={12} className="shrink-0" aria-hidden="true" />
															<QueuedTaskPromptDeliveryCountBadge
																indicator={queuedPromptCountIndicator}
															/>
														</span>
													) : undefined
												}
												modules={{
													cross_task_relations: workUnitRelationNeighborhoodPanel,
													prompt_queue: queuedTaskPromptDeliveryQueuePanel,
													task_progress: (headerNavigationContent, headerEndActions, isModuleVisible) => (
														<TaskLongRunningProgressPanel
															key={JSON.stringify([
																currentProjectId,
																selection.card.id,
																selection.card.createdAt,
															])}
															workspaceId={currentProjectId}
															taskId={selection.card.id}
															taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
															taskCardUpdatedAt={selection.card.updatedAt}
															surface={isMobile ? "mobile_tab" : "workbench"}
															isVisible={
																isModuleVisible && (isMobile || !isFocusViewWorkbenchSidebarHidden)
															}
															canMutateObjectives={
																!isPeerInstanceWriteDisabled &&
																!looksLikePeerKanbanInstanceQualifiedWorkspaceId(
																	currentProjectId ?? "",
																) &&
																!isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(
																	selection.card,
																) &&
																!isDoneTaskReadOnly &&
																selection.column.id !== "trash"
															}
															refreshSignal={`${activeTaskConversationSessionSummary?.updatedAt ?? 0}:${selection.card.updatedAt}`}
															headerNavigationContent={headerNavigationContent}
															headerEndActions={headerEndActions}
														/>
													),
													task_sessions: taskConversationSessionsPanel,
													prompt_tools: detailUtilityPanel,
													task_files: (headerNavigationContent, headerEndActions, visible) => (
														<TaskFilesPanel
															isVisible={visible && boardActive && isWorkbenchContainerVisible}
															unavailable={taskFilesUnavailable}
															key={JSON.stringify([
																currentProjectId,
																selection.card.id,
																selection.card.createdAt,
															])}
															workspaceId={currentProjectId}
															taskId={selection.card.id}
															taskCreatedAtEpochMs={selection.card.createdAt}
															headerNavigationContent={headerNavigationContent}
															headerEndActions={headerEndActions}
														/>
													),
													exploration_map: (headerNavigationContent, headerEndActions) => (
														<>
															{explorationThreadGraph !== undefined && currentProjectId ? (
																explorationThreadGraphPanel(headerNavigationContent, headerEndActions)
															) : (
																<div className="flex h-8 shrink-0 items-center border-b border-border px-2">
																	{headerNavigationContent ?? "探索地图"}
																	{headerEndActions}
																</div>
															)}
															{sessionFindingsSection}
														</>
													),
													file_exchange: (headerNavigationContent, headerEndActions, isModuleVisible) => {
														const isRemoteProject = looksLikePeerKanbanInstanceQualifiedWorkspaceId(
															currentProjectId ?? "",
														);
														const isTaskOwnershipWithheld =
															isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(selection.card);
														const isTaskDone = isDoneTaskReadOnly || selection.column.id === "trash";
														const isRemoteFileTransferSwitchDisabled =
															isRemoteProject &&
															owningPeerKanbanInstance?.acceptsPeerFileTransfers !== true;
														const isRemoteUploadBlocked =
															isPeerInstanceWriteDisabled || isRemoteFileTransferSwitchDisabled;
														const canUploadToTask =
															!isTaskDone && !isTaskOwnershipWithheld && !isRemoteUploadBlocked;
														const canUploadToWs = !isRemoteUploadBlocked;
														const uploadDisabledReason = isPeerInstanceWriteDisabled
															? "当前远端项目为只读或离线状态，暂不支持上传文件（仍可浏览与下载已发布文件）。"
															: isRemoteFileTransferSwitchDisabled
																? `所属设备「${owningPeerKanbanInstance?.displayName ?? "远端实例"}」未开启「允许其他设备向本机推送文件」（acceptsPeerFileTransfers）开关，当前仅支持浏览与下载。`
																: isTaskOwnershipWithheld
																	? "当前任务受跨实例认领单活围栏保护（已迁出或流转中），不允许向本实例任务 Inbox 写入文件（仍可下载或上传至 Workspace Inbox）。"
																	: isTaskDone
																		? "当前任务处于只读状态（Done），不允许继续向任务 Inbox 写入文件（仍可下载或上传至 Workspace Inbox）。"
																		: null;
														return (
															<TaskFileExchangePanel
																key={`${currentProjectId ?? ""}:${selection.card.id}:${selection.card.createdAt}`}
																workspaceId={currentProjectId}
																taskId={selection.card.id}
																taskIncarnationCreatedAtEpochMs={selection.card.createdAt}
																isRemotePeerProject={isRemoteProject}
																isVisible={
																	isModuleVisible && (isMobile || !isFocusViewWorkbenchSidebarHidden)
																}
																canUploadToTaskInbox={canUploadToTask}
																canUploadToWorkspaceInbox={canUploadToWs}
																uploadDisabledReason={uploadDisabledReason}
																headerNavigationContent={headerNavigationContent}
																headerEndActions={headerEndActions}
															/>
														);
													},
													task_visualizations: taskVisualizationPanel,
												}}
											/>
										</div>
									</div>
								</div>
								{bottomTerminalTaskId && (isMobile ? showBottomTerminal : bottomTerminalOpen) ? (
									<div className={isMobile ? "absolute bottom-0 left-0 right-0 z-20" : "contents"}>
										<BottomTerminalSection
											taskId={bottomTerminalTaskId}
											workspaceId={currentProjectId}
											summary={bottomTerminalSummary}
											onSummary={onSessionSummary}
											onClose={onBottomTerminalClose}
											subtitle={bottomTerminalSubtitle}
											terminalThemeColors={terminalThemeColors}
											onConnectionReady={onBottomTerminalConnectionReady}
											agentCommand={bottomTerminalAgentCommand}
											onSendAgentCommand={onBottomTerminalSendAgentCommand}
											paneHeight={bottomTerminalPaneHeight}
											onPaneHeightChange={onBottomTerminalPaneHeightChange}
											onCollapse={onBottomTerminalCollapse}
											isExpanded={isBottomTerminalExpanded}
											onToggleExpand={onBottomTerminalToggleExpand}
										/>
									</div>
								) : null}
							</div>
						</div>
					</div>
				</div>
			</MobileFocusViewCollapsibleControlsProvider>
		</MobileFocusViewIdleCollapseControllerProvider>
	);
}
