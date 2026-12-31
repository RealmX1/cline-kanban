import { DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS } from "@runtime-agent-session-transport-selection";
import {
	buildCrossProjectTaskSwitcherEntryKey,
	formatTaskIncarnationKeyInUnifiedBoard,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import {
	isTaskCardMainSessionNeverSuccessfullyLaunched,
	resolveMainTaskConversationSessionSummary,
} from "@runtime-session-activity";
import { FolderOpen } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AddProjectDialog } from "@/components/add-project-dialog";
import { notifyError, showAppToast } from "@/components/app-toaster";
import {
	BacklogTaskCardBatchStartConfirmDialog,
	BacklogTaskCardBatchStartSelectionProvider,
} from "@/components/backlog-task-card-batch-start-selection";
import { BugReportTriggerButton } from "@/components/bug-report/bug-report-trigger-button";
import { CardDetailView } from "@/components/card-detail-view";
import type { ConnectionRetrySessionView } from "@/components/connection-retry-indicator";
import {
	DailyWorkProgressExpandedRegion,
	DailyWorkProgressSummaryButton,
} from "@/components/daily-work-progress-statistics";
import { DebugDialog } from "@/components/debug-dialog";
import { DeleteTaskDialog } from "@/components/delete-task-dialog";
import { DesktopSidebarVisibilityButton } from "@/components/desktop-sidebar-visibility-button";
import { AgentTerminalPanel } from "@/components/detail-panels/agent-terminal-panel";
import { CrossProjectRecentlyActiveTaskSwitcherHostContextProvider } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { FocusViewCrossProjectTaskOpenInTransitShell } from "@/components/detail-panels/focus-view-cross-project-task-open-in-transit-shell";
import { FindingsView } from "@/components/findings/findings-view";
import { GitHistoryView } from "@/components/git-history-view";
import {
	KanbanInstanceDeviceLabelProvider,
	useLocalKanbanInstanceDisplayName,
} from "@/components/kanban-instance-device-label";
import { LocalDeploymentStatus } from "@/components/local-deployment-status";
import { MainlineTestTrainWarningBanner } from "@/components/mainline-test-train-warning-banner";
import {
	type NonModalFloatingFormWindowHost,
	useNonModalFloatingFormWindowHost,
} from "@/components/non-modal-floating-form-window-host-provider";
import { NotificationCenter } from "@/components/notification-center";
import { DevicePaceIndicator } from "@/components/peer-kanban-instance-management/device-pace-indicator";
import { PeerKanbanInstanceManagementDialog } from "@/components/peer-kanban-instance-management/peer-kanban-instance-management-dialog";
import { TopBarPeerKanbanInstanceStatusControl } from "@/components/peer-kanban-instance-management/top-bar-peer-kanban-instance-status-control";
import { PeerTaskClaimDialogHostProvider } from "@/components/peer-task-claim/peer-task-claim-dialog-host";
import { PermanentlyDeletedTaskHistoryDialog } from "@/components/permanently-deleted-task-history-dialog";
import { PostDeployVerificationController } from "@/components/post-deploy-verification/post-deploy-verification-controller";
import { PostDeployVerificationEntryNavigationHostProvider } from "@/components/post-deploy-verification/post-deploy-verification-entry-navigation-host-context";
import { PostDeployVerificationReviewBeforeMoveIntoDoneForWorkspace } from "@/components/post-deploy-verification/post-deploy-verification-review-before-move-into-done-dialog";
import { PostDeployVerificationTaskClosureFormHost } from "@/components/post-deploy-verification-task-closure-form-host";
import { ProjectNavigationPanel } from "@/components/project-navigation-panel";
import { ProjectVisualIdentityProvider } from "@/components/project-visual-identity";
import { RecentlyCreatedTaskMenu } from "@/components/recently-created-task-menu";
import { RuntimeSettingsDialog, type RuntimeSettingsSection } from "@/components/runtime-settings-dialog";
import { SideSessionCreationWorkbench } from "@/components/side-session-creation-workbench";
import { SkipValidationConfirmDialog } from "@/components/skip-validation-confirm-dialog";
import { StartupOnboardingDialog } from "@/components/startup-onboarding-dialog";
import { IdleCompactionConfigContext } from "@/components/task-card-context-usage-pill";
import { TaskCommentBeforeMoveIntoDoneDialog } from "@/components/task-comment-before-move-into-done-dialog";
import { TaskCommentsDialogProvider } from "@/components/task-comments-dialog-provider";
import type { TaskCreationDraftSeed } from "@/components/task-creation-draft-seed";
import { TaskCreationTargetLiveAvailabilityProvider } from "@/components/task-creation-target-live-availability";
import type { TaskCreationTargetProjectField } from "@/components/task-creation-target-project-field";
import { TaskEditorDialog } from "@/components/task-editor-dialog";
import { TaskLookupWorkbenchView } from "@/components/task-lookup-workbench-view";
import { TaskPinboardPinReasonDialog } from "@/components/task-pinboard-pin-reason-dialog";
import { TaskProjectAssignmentPreflightHost } from "@/components/task-project-assignment-preflight-host";
import { TaskSpotlightSearchDialog } from "@/components/task-spotlight-search-dialog";
import { TopBar } from "@/components/top-bar";
import type { TopBarProjectSwitcherState } from "@/components/top-bar-project-switcher/top-bar-project-switcher";
import { TopicMap } from "@/components/topic-map/map";
import { Button } from "@/components/ui/button";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { UnavailableProjectRuntimeState } from "@/components/unavailable-project-runtime-state";
import { UpdateNotificationController } from "@/components/update-notification-controller";
import { ViewingSystemHomePage } from "@/components/viewing-system-home-page";
import { VisitedTaskNavigationControls } from "@/components/visited-task-navigation-controls";
import { createInitialBoardData } from "@/data/board-data";
import { useExpandedForegroundViewNavigation } from "@/expanded-foreground-view/expanded-foreground-view-context";
import { createIdleTaskSession } from "@/hooks/app-utils";
import { RuntimeDisconnectedFallback } from "@/hooks/runtime-disconnected-fallback";
import { useAppHotkeys } from "@/hooks/use-app-hotkeys";
import { useBacklogTaskCardBatchStartSelectionState } from "@/hooks/use-backlog-task-card-batch-start-selection-state";
import { useBoardInteractions } from "@/hooks/use-board-interactions";
import { useCreatePostDeployVerificationFollowUpTask } from "@/hooks/use-create-post-deploy-verification-follow-up-task";
import { useCreateRelatedTaskFromSourceTask } from "@/hooks/use-create-related-task-from-source-task";
import { useCrossProjectRecentlyActiveTaskSwitcherHost } from "@/hooks/use-cross-project-recently-active-task-switcher-host";
import { useCrossProjectTaskOpenInProject } from "@/hooks/use-cross-project-task-open-in-project";
import { useCurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansionOnBoardScopeHomePage } from "@/hooks/use-current-project-task-cards-for-cross-project-task-switcher-row-expansion-on-board-scope-home-page";
import { useDailyWorkProgressStatistics } from "@/hooks/use-daily-work-progress-statistics";
import { useDebugTools } from "@/hooks/use-debug-tools";
import { useDetailTaskNavigation } from "@/hooks/use-detail-task-navigation";
import { useDocumentVisibility } from "@/hooks/use-document-visibility";
import { useExplorationThreadGraph } from "@/hooks/use-exploration-thread-graph";
import { useExploratoryFindings } from "@/hooks/use-exploratory-findings";
import { useGitActions } from "@/hooks/use-git-actions";
import { useInitiatives } from "@/hooks/use-initiatives";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { useLocalPersistentKanbanInstanceId } from "@/hooks/use-local-persistent-kanban-instance-id";
import { useMobileFocusViewCollapsibleControls } from "@/hooks/use-mobile-focus-view-collapsible-controls";
import { useNotificationCenter } from "@/hooks/use-notification-center";
import { useNotificationTaskFocus } from "@/hooks/use-notification-task-focus";
import { useNotificationTaskFocusRouting } from "@/hooks/use-notification-task-focus-routing";
import { useOpenWorkspace } from "@/hooks/use-open-workspace";
import { usePageActive } from "@/hooks/use-page-activity";
import { usePeerKanbanInstanceManagementPanel } from "@/hooks/use-peer-kanban-instance-management-panel";
import { usePostDeployVerificationControllerInputsForBoardOrSingleProjectScope } from "@/hooks/use-post-deploy-verification-controller-inputs-for-board-or-single-project-scope";
import { usePostDeployVerificationEntryNavigation } from "@/hooks/use-post-deploy-verification-entry-navigation";
import { usePostDeployVerificationForBoardOrSingleProjectScope } from "@/hooks/use-post-deploy-verification-for-board-or-single-project-scope";
import { useProjectNavigation } from "@/hooks/use-project-navigation";
import { useProjectNumericSlotGroupHotkeys } from "@/hooks/use-project-numeric-slot-group-hotkeys";
import { useProjectUiState } from "@/hooks/use-project-ui-state";
import { useQueuedTaskPromptDeliveryProjectionSync } from "@/hooks/use-queued-task-prompt-delivery-projection-sync";
import { useRecordTaskOpenedByUserOnRuntime } from "@/hooks/use-record-task-opened-by-user-on-runtime";
import { useReviewReadyNotifications } from "@/hooks/use-review-ready-notifications";
import { useSelectedBoardOrSingleProjectScope } from "@/hooks/use-selected-board-or-single-project-scope";
import { useShortcutActions } from "@/hooks/use-shortcut-actions";
import { useStartupOnboarding } from "@/hooks/use-startup-onboarding";
import { useTaskBranchOptions } from "@/hooks/use-task-branch-options";
import { useTaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher } from "@/hooks/use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher";
import { useTaskEditor } from "@/hooks/use-task-editor";
import { useTaskEstimatedCostSync } from "@/hooks/use-task-estimated-cost-sync";
import { useTaskLookupWorkbench } from "@/hooks/use-task-lookup-workbench";
import { useTaskSessions } from "@/hooks/use-task-sessions";
import { useTaskSpotlightSearchController } from "@/hooks/use-task-spotlight-search-controller";
import { useTaskStartActions } from "@/hooks/use-task-start-actions";
import { useTerminalPanels } from "@/hooks/use-terminal-panels";
import { useViewingSystemEntriesProjectedFromBoardsHeldInBrowser } from "@/hooks/use-viewing-system-entry-source";
import { useViewingSystemFocusViewAdjacentTaskKeyboardNavigation } from "@/hooks/use-viewing-system-focus-view-adjacent-task-keyboard-navigation";
import { useViewingSystemModel } from "@/hooks/use-viewing-system-model";
import { useViewingSystemSameSectionNeighborFocusNavigationAfterValidationMove } from "@/hooks/use-viewing-system-same-section-neighbor-focus-navigation-after-validation-move";
import { useVisitedTaskNavigationHistoryController } from "@/hooks/use-visited-task-navigation-history-controller";
import { useWorkspaceSync } from "@/hooks/use-workspace-sync";
import { LayoutCustomizationsProvider } from "@/resize/layout-customizations";
import { ResizableBottomPane } from "@/resize/resizable-bottom-pane";
import { useProjectNavigationLayout } from "@/resize/use-project-navigation-layout";
import { useSidebarVisibilityLayout } from "@/resize/use-sidebar-visibility-layout";
import { recordTaskOpenedByUserOnRuntime } from "@/runtime/cross-project-recently-active-task-switcher-query";
import { KANBAN_RUNTIME_HOT_RESTART_RECONNECTING_MESSAGE } from "@/runtime/kanban-runtime-hot-restart-websocket-close";
import {
	getTaskAgentNavbarHint,
	isTaskAgentSetupSatisfied,
	selectLatestTaskChatMessageForTask,
	selectTaskChatMessagesForTask,
} from "@/runtime/native-agent";
import { readTaskCardWithBoardColumnInWorkspace } from "@/runtime/task-card-action-query";
import { purgeTaskConversationHistoryClientCacheForPeerInstance } from "@/runtime/task-conversation-history-client-cache";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { InitialPromptRecovery, RuntimeAgentId, RuntimeTaskSessionSummary } from "@/runtime/types";
import { useRuntimeProjectConfig } from "@/runtime/use-runtime-project-config";
import type { StreamedTaskSessionSummariesApplier } from "@/runtime/use-runtime-state-stream";
import { useTerminalConnectionReady } from "@/runtime/use-terminal-connection-ready";
import { useMostRecentlyUsedTaskCreateBaseRefByProjectIdPreference } from "@/runtime/use-user-interface-preferences-shared-across-browser-origins";
import { useWorkspacePersistence } from "@/runtime/use-workspace-persistence";
import { fetchTaskWorkspaceInfoForWorkspace, saveWorkspaceState } from "@/runtime/workspace-state-query";
import { findCardSelection } from "@/state/board-state";
import { globalMarkdownDraftBrowserSession } from "@/state/global-markdown-draft-browser-session";
import { applyPendingTaskCardCommandBoardOverlay } from "@/state/pending-task-card-command-board-overlay";
import { isTaskCardDisplayedOutsideItsStage } from "@/state/task-board-display-groups";
import { startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime } from "@/state/task-card-action-commands-for-any-workspace";
import { taskMessageDraftDelivery } from "@/state/task-message-draft-delivery";
import { taskMessageDraftSession } from "@/state/task-message-draft-session";
import {
	prunePendingTaskCardCommandBoardOverlayEntriesSatisfiedByBoard,
	usePendingTaskCardCommandBoardOverlayEntries,
} from "@/stores/pending-task-card-command-board-overlay-store";
import { beginTaskAgentSessionStartRequestInFlight } from "@/stores/task-agent-session-start-request-in-flight-store";
import { writeWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab } from "@/stores/workspace-metadata-probe-scope-declaration-inputs-of-browser-tab-store";
import {
	getTaskWorkspaceInfo,
	getTaskWorkspaceSnapshot,
	replaceWorkspaceMetadata,
	resetWorkspaceMetadataStore,
} from "@/stores/workspace-metadata-store";
import { resolveAgentTerminalGeometryForTaskSessionSpawn } from "@/terminal/agent-terminal-geometry-for-task-session-spawn";
import { useTerminalThemeColors } from "@/terminal/theme-colors";
import type { BoardCard, BoardData } from "@/types";
import {
	canOperateProjectTasks,
	collectPeerClaimEvidenceInProjectCatalog,
	isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer,
} from "@/utils/peer-task-claim-card-presentation";
import {
	buildTaskCreationTargetSelectableProjects,
	resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository,
	resolveTaskEditorSessionAndTargetForBoardScopeCreation,
} from "@/utils/task-creation-target-selectable-projects";

function BindTaskNavigationToFloatingFormWindowHost({
	onHostChanged,
}: {
	onHostChanged: (host: NonModalFloatingFormWindowHost | null) => void;
}) {
	const host = useNonModalFloatingFormWindowHost();
	useEffect(() => {
		onHostChanged(host);
	}, [host, onHostChanged]);
	return null;
}

export default function App(): ReactElement {
	useEffect(globalMarkdownDraftBrowserSession.start, []);
	useEffect(() => {
		taskMessageDraftSession.start();
		taskMessageDraftDelivery.start();
	}, []);
	const [floatingFormWindowHost, setFloatingFormWindowHost] = useState<NonModalFloatingFormWindowHost | null>(null);
	const expandedForegroundView = useExpandedForegroundViewNavigation();
	const terminalThemeColors = useTerminalThemeColors();
	const [board, setBoard] = useState<BoardData>(() => createInitialBoardData());
	const [sessions, setSessions] = useState<Record<string, RuntimeTaskSessionSummary>>({});
	const [canPersistWorkspaceState, setCanPersistWorkspaceState] = useState(false);
	const [isSettingsOpen, setIsSettingsOpen] = useState(false);
	const [settingsOpeningRequestSequence, setSettingsOpeningRequestSequence] = useState(0);
	const [settingsInitialSection, setSettingsInitialSection] = useState<RuntimeSettingsSection | null>(null);
	const sidebarLayout = useProjectNavigationLayout();
	const sidebarVisibility = useSidebarVisibilityLayout();
	const isMobile = useIsMobile();
	const [isFocusViewDiffExpanded, setIsFocusViewDiffExpanded] = useState(false);
	const [isGitHistoryOpen, setIsGitHistoryOpen] = useState(false);
	// Exploratory findings 浏览器开关（蓝图 §G.2）：isGitHistoryOpen 同款形态——
	// 开启时置换 home 主视图，非 overlay；与 git history / All projects 首页互斥。
	const [isFindingsOpen, setIsFindingsOpen] = useState(false);
	const [taskFilesRequest, setTaskFilesRequest] = useState<{ identity: string }>();
	const [isTaskChangesSidebarOpen, setIsTaskChangesSidebarOpen] = useState(false);
	const [pendingEditedTaskCardAgentSessionStart, setPendingEditedTaskCardAgentSessionStart] = useState<{
		taskId: string;
		expectedTaskIncarnationCreatedAtEpochMs?: number;
	} | null>(null);
	// useWorkspacePersistence 在本组件更下方才调用；切项目入口经这个 ref 先把旧项目防抖中的整板保存立刻发出。
	const flushPendingWorkspaceStatePersistImmediatelyRef = useRef<() => void>(() => {});
	const handleProjectSwitchStart = useCallback(() => {
		flushPendingWorkspaceStatePersistImmediatelyRef.current();
		setCanPersistWorkspaceState(false);
		setIsGitHistoryOpen(false);
		setIsFindingsOpen(false);
		setPendingEditedTaskCardAgentSessionStart(null);
	}, []);
	// task_sessions_updated（150ms 一批的最高频推流）旁路的中转 ref：useWorkspaceSync 往里注册
	// 「summaries → 一次 setSessions」的 applier，useRuntimeStateStream 收到批次经回调直接调用。
	// 这样该消息不再经 stream reducer 新建 workspaceState，App 每批只渲染一次而不是两次。
	const streamedTaskSessionSummariesApplierRef = useRef<StreamedTaskSessionSummariesApplier | null>(null);
	const handleStreamedTaskSessionSummaries = useCallback<StreamedTaskSessionSummariesApplier>(
		(...sessionSummariesApplicationArguments) => {
			streamedTaskSessionSummariesApplierRef.current?.(...sessionSummariesApplicationArguments);
		},
		[],
	);
	// 只在本地未保存的改动与远端改了同一张卡的同一个面、被以远端为准丢弃时提示；能逐卡合并的（含本地新建的卡）不提示。
	const handleLocalUnsavedBoardChangesDiscardedByRemoteBoardChange = useCallback(() => {
		showAppToast(
			{
				intent: "warning",
				icon: "warning-sign",
				message: "Workspace changed elsewhere. Synced latest state. Retry your last edit if needed.",
				timeout: 5000,
			},
			"workspace-state-conflict",
		);
	}, []);
	const {
		currentProjectId,
		projects,
		initiatives: streamedInitiatives,
		hasAuthoritativeInitiativeSnapshot,
		workspaceState: streamedWorkspaceState,
		workspaceMetadata,
		latestTaskChatMessage,
		taskChatMessagesByTaskId,
		taskChatGapRevisionByTaskId,
		latestTaskReadyForReview,
		taskReadyForReviewEvents,
		exploratoryFindings: pushedExploratoryFindings,
		latestExplorationThreadGraphUpdate,
		queuedTaskPromptDeliveryProjectionsByTaskId: pushedQueuedTaskPromptDeliveryProjectionsByTaskId,
		streamSnapshotGeneration,
		notificationLogByWorkspaceId,
		peerUnreadHandoffTaskIdsByWorkspaceId,
		streamError,
		streamServerError,
		isRuntimeDisconnected,
		hasReceivedSnapshot,
		initialSnapshotRecoveryFailed,
		recheckProjectAvailability,
		navigationCurrentProjectId,
		permanentlyDeletingProjectId,
		hasNoProjects,
		isProjectSwitching,
		lastVisitedEpochMsByProjectId,
		numericSlotGroupAssignments,
		numericSlotGroupNumberByProjectId,
		assignProjectToNumericSlotGroupNumber,
		clearNumericSlotGroupNumber,
		handleSelectProject,
		handleAddProject,
		handleAddProjectSuccess,
		handleGetPermanentDeletionPreview,
		handlePermanentlyDeleteProjectData,
		isAddProjectDialogOpen,
		addProjectOpeningRequestSequence,
		setIsAddProjectDialogOpen,
		resetProjectNavigationState,
	} = useProjectNavigation({
		onProjectSwitchStart: handleProjectSwitchStart,
		onTaskSessionSummaries: handleStreamedTaskSessionSummaries,
	});
	useEffect(() => {
		if (isRuntimeDisconnected) return;
		globalMarkdownDraftBrowserSession.retry();
		taskMessageDraftSession.reconnect();
	}, [isRuntimeDisconnected]);
	const currentProjectSummary = projects.find((project) => project.id === currentProjectId) ?? null;
	const currentUnavailableProject =
		currentProjectSummary?.availability.status === "unavailable"
			? {
					...currentProjectSummary,
					availability: currentProjectSummary.availability,
				}
			: null;
	const isCurrentProjectRuntimeUnavailable = currentUnavailableProject !== null;
	// 仅对所属实例临时不可达（owning_peer_kanban_instance_unreachable）走断连原地保活；
	// 单个项目路径丢失、非 git 仓或协议版本错误仍按正常不可用提示处理。
	const isCurrentPeerProjectTemporarilyDisconnected =
		currentUnavailableProject?.owningPeerKanbanInstance !== undefined &&
		currentUnavailableProject.availability.reason === "owning_peer_kanban_instance_unreachable";
	const isCurrentPeerProjectWriteDisabled =
		currentProjectId !== null && !canOperateProjectTasks(currentProjectId, currentProjectSummary);
	// 已水合的远端项目遇到临时断连（非 401 撤权）时原地保留当前看板与 Focus View，不清空 selectedTaskId / ?task=，
	// 避免对端几秒抖动把用户甩回 Projects Kanban View。
	const shouldRetainHydratedPeerProjectInPlace =
		isCurrentPeerProjectTemporarilyDisconnected && currentProjectId !== null && streamedWorkspaceState !== null;
	const isCurrentProjectBlockingUnavailable =
		isCurrentProjectRuntimeUnavailable && !shouldRetainHydratedPeerProjectInPlace;
	// 跨实例撤权或取消配对时立即清空浏览器 L1 内存中的会话历史缓存，防止残留展示。
	const previousPairedPeerIdsRef = useRef<Set<string>>(new Set());
	useEffect(() => {
		const activePeerIds = new Set<string>();
		for (const project of projects) {
			const peerId = project.owningPeerKanbanInstance?.persistentKanbanInstanceId;
			if (!peerId) continue;
			if (
				project.availability.status === "unavailable" &&
				project.availability.reason === "owning_peer_kanban_instance_access_denied"
			) {
				purgeTaskConversationHistoryClientCacheForPeerInstance(peerId);
			} else {
				activePeerIds.add(peerId);
			}
		}
		for (const prevPeerId of previousPairedPeerIdsRef.current) {
			if (!activePeerIds.has(prevPeerId)) {
				purgeTaskConversationHistoryClientCacheForPeerInstance(prevPeerId);
			}
		}
		previousPairedPeerIdsRef.current = activePeerIds;
	}, [projects]);
	// 跨实例统一看板：当前项目在另一个已配对实例上。它的看板由所属实例保存，本页不做整板保存；
	// 只在本机有意义的功能据此关闭；终端、打开编辑器等按各自所属的项目 ID 判断，不读这个值。
	const currentProjectBelongsToAnotherKanbanInstance = Boolean(currentProjectSummary?.owningPeerKanbanInstance);
	const projectRuntimeWorkspaceId = isCurrentProjectBlockingUnavailable ? null : currentProjectId;
	const activeNotificationWorkspaceId = isCurrentProjectBlockingUnavailable ? null : navigationCurrentProjectId;
	// 实时快照与持久化仍关心整个标签页。
	const isDocumentVisible = useDocumentVisibility({ includeInactivePage: true });
	const boardActive = usePageActive();
	const {
		config: runtimeProjectConfig,
		isLoading: isRuntimeProjectConfigLoading,
		refresh: refreshRuntimeProjectConfig,
	} = useRuntimeProjectConfig(projectRuntimeWorkspaceId);
	// 当前项目的默认 Agent：远端项目（含 currentProjectSummary 瞬态缺失但项目 ID 已带对端前缀时）
	// 只取所属设备通告的 defaultAgentId（未知为 null，绝不拿本机默认顶替），
	// 本机项目仍用本机 runtimeProjectConfig.selectedAgentId。
	const isCurrentProjectRemoteByIdentity =
		currentProjectBelongsToAnotherKanbanInstance ||
		(currentProjectId !== null && looksLikePeerKanbanInstanceQualifiedWorkspaceId(currentProjectId));
	const currentProjectDefaultAgentId: RuntimeAgentId | null = isCurrentProjectRemoteByIdentity
		? (currentProjectSummary?.owningPeerKanbanInstance?.defaultAgentId ?? null)
		: (runtimeProjectConfig?.selectedAgentId ?? null);
	// Exploratory findings（M2）：workspace 级集合的单一真相——初始 getFindings 查询 +
	// exploratory_findings_updated 推送归并；findings 浏览器 / map 面板切片 / 「存为 finding」
	// 查重共用这一份（不重连快照代数做断连窗口的重拉对齐信号）。远端项目不转发该端点，传入 null。
	const exploratoryFindingsData = useExploratoryFindings({
		workspaceId: isCurrentProjectRemoteByIdentity ? null : projectRuntimeWorkspaceId,
		refreshKey: streamSnapshotGeneration,
		pushedFindings: pushedExploratoryFindings,
	});
	// 排队 prompt 投影：首屏拉取 + 推送归并 + 重连重拉，写进 per-task store（详情视图与看板卡片按 taskId 订阅）。
	useQueuedTaskPromptDeliveryProjectionSync({
		workspaceId: projectRuntimeWorkspaceId,
		refreshKey: streamSnapshotGeneration,
		pushedProjectedEntriesByTaskId: pushedQueuedTaskPromptDeliveryProjectionsByTaskId,
		// 远端项目的队列变化不推流（本机 hub 只轮询转发它的看板）。看板每变一次（hub 只在内容变化时下发）
		// 就重拉一次队列：投递状态的变化总是伴随会话摘要的变化，不会长时间停在旧状态。
		pullAgainWhenThisChanges: currentProjectBelongsToAnotherKanbanInstance ? streamedWorkspaceState : null,
	});
	const isTaskAgentReady = isTaskAgentSetupSatisfied(runtimeProjectConfig);
	const settingsWorkspaceId = isCurrentProjectBlockingUnavailable
		? null
		: (navigationCurrentProjectId ?? currentProjectId);
	const { config: settingsRuntimeProjectConfig, refresh: refreshSettingsRuntimeProjectConfig } =
		useRuntimeProjectConfig(settingsWorkspaceId);
	const {
		isStartupOnboardingDialogOpen,
		handleOpenStartupOnboardingDialog,
		handleCloseStartupOnboardingDialog,
		handleSelectOnboardingAgent,
	} = useStartupOnboarding({
		currentProjectId: projectRuntimeWorkspaceId,
		runtimeProjectConfig,
		isRuntimeProjectConfigLoading,
		isTaskAgentReady,
		refreshRuntimeProjectConfig,
		refreshSettingsRuntimeProjectConfig,
	});
	const {
		debugModeEnabled,
		isDebugDialogOpen,
		isResetAllStatePending,
		handleOpenDebugDialog,
		handleShowStartupOnboardingDialog,
		handleDebugDialogOpenChange,
		handleResetAllState,
	} = useDebugTools({
		runtimeProjectConfig,
		settingsRuntimeProjectConfig,
		onOpenStartupOnboardingDialog: handleOpenStartupOnboardingDialog,
	});
	const {
		markConnectionReady: markTerminalConnectionReady,
		prepareWaitForConnection: prepareWaitForTerminalConnectionReady,
	} = useTerminalConnectionReady();
	const readyForReviewNotificationsEnabled = runtimeProjectConfig?.readyForReviewNotificationsEnabled ?? true;
	const notificationSoundEnabled = runtimeProjectConfig?.notificationSoundEnabled ?? true;
	const shortcuts = runtimeProjectConfig?.shortcuts ?? [];
	const selectedShortcutLabel = useMemo(() => {
		if (shortcuts.length === 0) {
			return null;
		}
		const configured = runtimeProjectConfig?.selectedShortcutLabel ?? null;
		if (configured && shortcuts.some((shortcut) => shortcut.label === configured)) {
			return configured;
		}
		return shortcuts[0]?.label ?? null;
	}, [runtimeProjectConfig?.selectedShortcutLabel, shortcuts]);
	const {
		upsertSession,
		startTaskSession,
		stopTaskSession,
		createTaskConversationSession,
		actOnAutomaticFailureContinuation,
		continueConnectionRetrySessions,
		dismissConnectionRetrySessions,
		sendTaskSessionInput,
		sendTaskChatMessage,
		cancelTaskChatTurn,
		resolveTaskAgentUserDecision,
		fetchTaskChatMessages,
		fetchTaskWorkspaceInfo,
	} = useTaskSessions({
		currentProjectId: projectRuntimeWorkspaceId,
		setSessions,
	});
	const resolveTaskWorkspaceAbsoluteDirectoryPath = useCallback(
		async (card: BoardCard) =>
			projectRuntimeWorkspaceId
				? (
						await fetchTaskWorkspaceInfoForWorkspace(projectRuntimeWorkspaceId, {
							taskId: card.id,
							baseRef: card.baseRef,
							worktreeMode: card.worktreeMode,
						})
					).path
				: null,
		[projectRuntimeWorkspaceId],
	);

	const {
		projectIdOwningHydratedBoard,
		workspacePath,
		workspaceGit,
		workspaceRevision,
		workspaceHydrationNonce,
		latestWorkspaceBoardHydrationFromRuntime,
		recordWorkspaceBoardSavedByRuntime,
		isWorkspaceStateRefreshing,
		workspaceRefreshFailed,
		isWorkspaceMetadataPending,
		refreshWorkspaceState,
		resetWorkspaceSyncState,
	} = useWorkspaceSync({
		currentProjectId: projectRuntimeWorkspaceId,
		board,
		streamedWorkspaceState,
		streamedTaskSessionSummariesApplierRef,
		hasNoProjects,
		hasReceivedSnapshot,
		isDocumentVisible,
		setBoard,
		setSessions,
		setCanPersistWorkspaceState,
		onLocalUnsavedBoardChangesDiscardedByRemoteBoardChange:
			handleLocalUnsavedBoardChangesDiscardedByRemoteBoardChange,
	});
	// 本地 board / sessions 此刻是否真正属于当前项目：切项目过渡或停在阻塞不可用项目时为 false，
	// 凡消费 board + currentProjectId 的逻辑均须核验它，禁止把旧项目的卡片冠名到新项目。
	const isCurrentProjectBoardHydrated =
		projectRuntimeWorkspaceId !== null && projectIdOwningHydratedBoard === projectRuntimeWorkspaceId;
	const hasUsableBoard = isCurrentProjectBoardHydrated && !isProjectSwitching && !isWorkspaceMetadataPending;
	const isInitialRuntimeLoad = !hasReceivedSnapshot && !hasUsableBoard;
	const isAwaitingWorkspaceSnapshot =
		projectRuntimeWorkspaceId !== null && streamedWorkspaceState === null && !hasUsableBoard;

	// 当前 workspace 内正处于连接重试的会话视图（驱动顶栏「重连中」指示器）。
	const connectionRetrySessions = useMemo<ConnectionRetrySessionView[]>(() => {
		if (!isCurrentProjectBoardHydrated) {
			return [];
		}
		const titleByTaskId = new Map<string, string>();
		for (const column of board.columns) {
			for (const card of column.cards) {
				titleByTaskId.set(card.id, card.title);
			}
		}
		const views: ConnectionRetrySessionView[] = [];
		for (const summary of Object.values(sessions)) {
			const retry = summary.connectionRetry;
			if (!retry || retry.status !== "retrying") {
				continue;
			}
			views.push({
				taskId: summary.taskId,
				taskTitle: titleByTaskId.get(summary.taskId) ?? summary.taskId,
				retryCount: retry.retryCount,
				nextAttemptAt: retry.nextAttemptAt,
				recovery: summary.automaticAgentFailureContinuation,
			});
		}
		return views;
	}, [board, isCurrentProjectBoardHydrated, sessions]);

	const handleContinueConnectionRetrySessions = useCallback(
		(taskIds: string[]) => {
			for (const taskId of taskIds) {
				const episodeId = connectionRetrySessions.find((view) => view.taskId === taskId)?.recovery?.episodeId;
				if (episodeId) void actOnAutomaticFailureContinuation(taskId, episodeId, "retry_now");
				else void continueConnectionRetrySessions([taskId]);
			}
		},
		[continueConnectionRetrySessions, actOnAutomaticFailureContinuation, connectionRetrySessions],
	);

	const handleDismissConnectionRetrySessions = useCallback(
		(taskIds: string[]) => {
			for (const taskId of taskIds) {
				const episodeId = connectionRetrySessions.find((view) => view.taskId === taskId)?.recovery?.episodeId;
				if (episodeId) void actOnAutomaticFailureContinuation(taskId, episodeId, "cancel");
				else void dismissConnectionRetrySessions([taskId]);
			}
		},
		[dismissConnectionRetrySessions, actOnAutomaticFailureContinuation, connectionRetrySessions],
	);
	// 卡片动作命令（taskCardAction.*）在途期间的显示层，见 pending-task-card-command-board-overlay.ts：看板、Focus View
	// 与导航读 displayedBoard；会被整板保存的 board 不受影响（否则浏览器抢先保存的乐观结果会让服务端命令误判
	// 「已完成」而跳过停会话 / 删 worktree）。没有在途命令时二者是同一引用。
	const pendingTaskCardCommandBoardOverlayEntries =
		usePendingTaskCardCommandBoardOverlayEntries(projectRuntimeWorkspaceId);
	const displayedBoard = useMemo(
		() => applyPendingTaskCardCommandBoardOverlay(board, pendingTaskCardCommandBoardOverlayEntries),
		[board, pendingTaskCardCommandBoardOverlayEntries],
	);
	useEffect(() => {
		if (projectRuntimeWorkspaceId) {
			prunePendingTaskCardCommandBoardOverlayEntriesSatisfiedByBoard(projectRuntimeWorkspaceId, board);
		}
	}, [board, projectRuntimeWorkspaceId]);
	// 看板上此刻存在的任务 id。Prompt Library 靠它认出归属任务已被删掉的孤儿条目——判据必须是**当下**
	// 的看板，不能存进库里：trash 里的任务还能恢复，把一个会过期的判断固化进用户资产，任务一恢复它
	// 就开始撒谎。
	const taskIdsOnBoard = useMemo(
		() =>
			isCurrentProjectBoardHydrated
				? new Set(board.columns.flatMap((column) => column.cards.map((card) => card.id)))
				: new Set<string>(),
		[board, isCurrentProjectBoardHydrated],
	);

	const isCurrentProjectBoardSettled =
		!isInitialRuntimeLoad &&
		!isProjectSwitching &&
		!isAwaitingWorkspaceSnapshot &&
		!isWorkspaceMetadataPending &&
		!isCurrentProjectBlockingUnavailable;
	const { selectedTaskId, selectedCard, setSelectedTaskId, handleBack } = useDetailTaskNavigation({
		board: displayedBoard,
		currentProjectId: projectRuntimeWorkspaceId,
		isCurrentProjectBoardSettled,
		onDetailClosed: () => {
			setIsGitHistoryOpen(false);
		},
	});

	useEffect(() => {
		setIsTaskChangesSidebarOpen(false);
	}, [selectedCard?.card.id]);
	// exploration thread graph（B.2）：与 findings 不同，它是**按 exploration 分**的——作用域跟着
	// 当前选中的卡片走，所以必须放在 selectedCard 之后。读图免费（服务端不 fork），重连重拉无成本顾虑。
	// 远端项目不转发该端点，传入 null 避免 Focus View 持续打 400 BAD_REQUEST。
	const explorationThreadGraphData = useExplorationThreadGraph({
		workspaceId: isCurrentProjectRemoteByIdentity ? null : projectRuntimeWorkspaceId,
		explorationId: selectedCard?.card.id ?? null,
		refreshKey: streamSnapshotGeneration,
		pushedUpdate: latestExplorationThreadGraphUpdate,
	});

	// 范围（顶栏项目切换器首行 All projects = Board Scope，见 docs/context-board-scope-all-projects-and-single-project-scope.md）：
	// 看板页据此在 All projects 首页（跨项目切换面板的分区横排成列）与当前项目看板之间切换，Focus View 左栏据此在
	// 跨项目切换面板与 stage 列表之间切换。下面还有跨-workspace 打开某 task 的待定跳转。
	const { selectedBoardOrSingleProjectScope, setSelectedBoardOrSingleProjectScope } =
		useSelectedBoardOrSingleProjectScope();
	const isBoardScopeAllProjectsSelected = selectedBoardOrSingleProjectScope === "board_scope_all_projects";
	const [permanentlyDeletedTaskHistoryScope, setPermanentlyDeletedTaskHistoryScope] = useState<{
		workspaceId: string | null;
	} | null>(null);
	const openPermanentlyDeletedTaskHistory = useCallback(() => {
		setPermanentlyDeletedTaskHistoryScope({ workspaceId: isBoardScopeAllProjectsSelected ? null : currentProjectId });
	}, [isBoardScopeAllProjectsSelected, currentProjectId]);

	const selectBoardScopeAllProjects = useCallback(() => {
		cancelVisitedTaskHistoryNavigationRef.current();
		setSelectedBoardOrSingleProjectScope("board_scope_all_projects");
		setIsGitHistoryOpen(false);
		setIsFindingsOpen(false);
	}, [setSelectedBoardOrSingleProjectScope]);
	// 用户明确选了某个项目（顶栏切换器、数字槽热键、首页侧栏）：范围收窄到它。
	// 跨项目打开任务（面板、Spotlight、通知）不走这里——Board Scope 下点别的项目的任务，范围不变。
	const handleSelectProjectNarrowingToSingleProjectScope = useCallback(
		(projectId: string) => {
			cancelVisitedTaskHistoryNavigationRef.current();
			setSelectedBoardOrSingleProjectScope("single_project_scope");
			handleSelectProject(projectId);
		},
		[handleSelectProject, setSelectedBoardOrSingleProjectScope],
	);
	// 后绑定：编辑对话框的打开函数在下方 useBoardInteractions 之后才有。
	const openBacklogTaskEditorForCrossProjectTaskOpenRef = useRef<(workspaceId: string, card: BoardCard) => void>(
		() => {},
	);
	const cancelVisitedTaskHistoryNavigationRef = useRef<() => void>(() => {});
	const closeTaskLookupWorkbenchForHistoryNavigationRef = useRef<() => void>(() => {});
	// 只以「已迁出」出现的来源卡（含由接续卡推断、卡上还没写 released 的）：任何入口打开它们都是只读详情，不开
	// Backlog 编辑器。集合在下方算出（依赖统一任务视图的条目），这里经 ref 读取最新值。
	const taskIncarnationKeysShownOnlyAsMovedOutToPeerInstanceRef = useRef<ReadonlySet<string>>(new Set());
	const isTaskCardShownOnlyAsMovedOutToPeerInstance = useCallback(
		(workspaceId: string, card: BoardCard) =>
			taskIncarnationKeysShownOnlyAsMovedOutToPeerInstanceRef.current.has(
				formatTaskIncarnationKeyInUnifiedBoard(workspaceId, card.id, card.createdAt),
			),
		[],
	);
	const canPrewarmTerminalForProject = useCallback(
		(repoId: string) => {
			const targetProject = projects.find((project) => project.id === repoId);
			const owningPeer = targetProject?.owningPeerKanbanInstance;
			if (!owningPeer) return true;
			return owningPeer.reachabilityStatus === "reachable" && owningPeer.grantedPermissionLevel === "act_as_user";
		},
		[projects],
	);
	const hideTopicMapRef = useRef<() => void>();
	const {
		pendingCrossProjectTaskOpen,
		handleOpenTaskInProject,
		handleOpenBacklogTaskEditorInProject,
		handleNavigateToProjectBoard,
		cancelPendingCrossProjectTaskOpenReturningToOriginTask,
		dismissPendingCrossProjectTaskOpen,
		openTaskInProjectWithResult,
	} = useCrossProjectTaskOpenInProject({
		board: displayedBoard,
		currentProjectId,
		projectIdOwningHydratedBoard,
		selectedTaskId,
		isDetailViewOpen: selectedCard !== null,
		isCurrentProjectBoardSettled,
		setSelectedTaskId,
		handleSelectProject,
		navigationCurrentProjectId,
		openBacklogTaskEditor: (workspaceId, card) =>
			openBacklogTaskEditorForCrossProjectTaskOpenRef.current(workspaceId, card),
		onOrdinaryTaskOpenRequested: () => {
			hideTopicMapRef.current?.();
			cancelVisitedTaskHistoryNavigationRef.current();
		},
		floatingFormWindowHost,
		isTaskCardShownOnlyAsMovedOutToPeerInstance,
		canEditBacklogTask: (workspaceId, card) =>
			canOperateProjectTasks(
				workspaceId,
				projects.find((project) => project.id === workspaceId),
			) &&
			(workspaceId !== projectIdOwningHydratedBoard ||
				isTaskCardMainSessionNeverSuccessfullyLaunched(
					card,
					resolveMainTaskConversationSessionSummary(card, sessions),
				)),
		canPrewarmTerminalForProject,
	});
	const handleOpenTaskAgentStartupDetail = useCallback(
		(workspaceId: string, taskId: string, taskIncarnationCreatedAtEpochMs: number) =>
			handleOpenTaskInProject(workspaceId, taskId, taskIncarnationCreatedAtEpochMs, "agent_startup_detail"),
		[handleOpenTaskInProject],
	);
	const visitedTaskNavigation = useVisitedTaskNavigationHistoryController({
		displayedTask:
			boardActive &&
			selectedCard &&
			projectRuntimeWorkspaceId &&
			projectIdOwningHydratedBoard === projectRuntimeWorkspaceId &&
			isCurrentProjectBoardSettled &&
			!pendingCrossProjectTaskOpen
				? {
						workspaceId: projectRuntimeWorkspaceId,
						taskId: selectedCard.card.id,
						taskIncarnationCreatedAtEpochMs: selectedCard.card.createdAt,
						titleSnapshot: selectedCard.card.title ?? selectedCard.card.id,
						projectNameSnapshot: currentProjectSummary?.name ?? projectRuntimeWorkspaceId,
						lastVisitedAtEpochMs: 0,
						unavailable: false,
					}
				: null,
		projects,
		isRuntimeConnected: !isRuntimeDisconnected,
		openTaskInProjectWithResult: (workspaceId, taskId, createdAt, signal, workspaceIdsUsedByTaskIncarnation) => {
			closeTaskLookupWorkbenchForHistoryNavigationRef.current();
			hideTopicMapRef.current?.();
			return openTaskInProjectWithResult(workspaceId, taskId, createdAt, signal, workspaceIdsUsedByTaskIncarnation);
		},
		floatingFormWindowHost,
	});
	cancelVisitedTaskHistoryNavigationRef.current = visitedTaskNavigation.cancelNavigation;
	const selectedCardTaskId = selectedCard?.card.id ?? null;
	// Spotlight 全局任务搜索（mod+k 呼出的纯结果列表弹层）。跨项目结果剔除：已水合的当前项目（实时 board 流更新鲜）
	// 与不可用项目（读盘/连接不可靠）。未水合时不误排除，同时 controller 也不输出旧 board 文档。
	const crossProjectTaskSearchExcludeProjectIds = useMemo(() => {
		const excludeProjectIds = new Set<string>();
		if (currentProjectId && isCurrentProjectBoardHydrated) {
			excludeProjectIds.add(currentProjectId);
		}
		for (const project of projects) {
			if (project.availability.status === "unavailable") {
				excludeProjectIds.add(project.id);
			}
		}
		return excludeProjectIds;
	}, [currentProjectId, isCurrentProjectBoardHydrated, projects]);
	const taskLookupWorkbench = useTaskLookupWorkbench({
		workspaceId: currentProjectId,
		includeAllProjectsByDefault: isBoardScopeAllProjectsSelected,
		streamSnapshotGeneration,
	});
	closeTaskLookupWorkbenchForHistoryNavigationRef.current = () => {
		if (taskLookupWorkbench.isOpen) taskLookupWorkbench.close();
	};
	const taskLookupWorkbenchContent = taskLookupWorkbench.isOpen ? (
		<TaskLookupWorkbenchView
			workspaceId={currentProjectId}
			includeAllProjectsByDefault={isBoardScopeAllProjectsSelected}
			controller={taskLookupWorkbench}
			projects={projects}
			onOpenTask={handleOpenTaskInProject}
			returnLabel={selectedCard ? "返回任务" : "返回看板"}
		/>
	) : undefined;
	// 应用内通知中心（跨 repo 铃铛）。mark/clear 是跨 repo mutation：用 notification 的 workspaceId 起 tRPC 客户端，
	// input 显式携带同一 workspaceId（服务端 t.procedure 忽略连接 scope，按 input.workspaceId 操作）。
	const handleMarkTaskNotificationsVisited = useCallback((workspaceId: string, taskId: string): Promise<boolean> => {
		return getRuntimeTrpcClient(workspaceId)
			.runtime.markTaskNotificationsVisited.mutate({ workspaceId, taskId })
			.then(() => true)
			.catch(() => {
				// 标记已读失败可忽略：下次快照/广播或重新打开时会重试纠正。
				return false;
			});
	}, []);
	const handleClearWorkspaceNotifications = useCallback((workspaceId: string) => {
		void getRuntimeTrpcClient(workspaceId)
			.runtime.clearNotificationLog.mutate({ workspaceId })
			.catch(() => {
				// 清空失败可忽略：下次快照/广播会纠正。
			});
	}, []);
	// 只读权限 / 临时离线远端任务在当前浏览器会话内的本地临时已读遮罩（不向远端发写请求）：
	// 记录被遮罩时的最新交棒观察时间戳（entryKey -> dismissedAtHandoffMs）；
	// 归属端红点熄灭或同一任务产生更新的交棒（latestHandoffAtMs > dismissedAtHandoffMs）时自动解除遮罩。
	const [locallyDismissedPeerUnreadHandoffAtMsByKey, setLocallyDismissedPeerUnreadHandoffAtMsByKey] = useState<
		ReadonlyMap<string, number>
	>(() => new Map());
	const lastAutoMarkedPeerUnreadHandoffKeysRef = useRef<Set<string>>(new Set());
	const lastFailedAutoMarkAttemptKeyRef = useRef<string | null>(null);
	const latestObservedHandoffAtMsByPeerTaskKey = useMemo(() => {
		const map = new Map<string, number>();
		for (const project of projects) {
			if (!project.owningPeerKanbanInstance) continue;
			for (const entry of project.crossProjectTaskSwitcherEntries ?? []) {
				const observedAt = entry.lastAgentConversationUserHandoffObservation?.observedAtMs ?? 0;
				if (observedAt > 0) {
					map.set(buildCrossProjectTaskSwitcherEntryKey(project.id, entry.taskId), observedAt);
				}
			}
		}
		if (
			currentProjectId &&
			projectIdOwningHydratedBoard === currentProjectId &&
			currentProjectSummary?.owningPeerKanbanInstance
		) {
			// 只采集每张卡片当前主会话的交棒时间，严格排除主会话交接后退居协作会话的旧键误解除遮罩。
			for (const column of displayedBoard.columns) {
				for (const card of column.cards) {
					const mainSummary = resolveMainTaskConversationSessionSummary(card, sessions);
					const observedAt = mainSummary?.lastAgentConversationUserHandoffObservation?.observedAtMs ?? 0;
					if (observedAt > 0) {
						const key = buildCrossProjectTaskSwitcherEntryKey(currentProjectId, card.id);
						map.set(key, Math.max(map.get(key) ?? 0, observedAt));
					}
				}
			}
		}
		return map;
	}, [projects, currentProjectId, projectIdOwningHydratedBoard, currentProjectSummary, displayedBoard, sessions]);
	const latestObservedHandoffAtMsByPeerTaskKeyRef = useRef(latestObservedHandoffAtMsByPeerTaskKey);
	latestObservedHandoffAtMsByPeerTaskKeyRef.current = latestObservedHandoffAtMsByPeerTaskKey;
	useEffect(() => {
		const activePeerUnreadKeys = new Set<string>();
		for (const [workspaceId, taskIds] of Object.entries(peerUnreadHandoffTaskIdsByWorkspaceId)) {
			for (const taskId of taskIds) {
				activePeerUnreadKeys.add(buildCrossProjectTaskSwitcherEntryKey(workspaceId, taskId));
			}
		}
		for (const key of [...lastAutoMarkedPeerUnreadHandoffKeysRef.current]) {
			if (!activePeerUnreadKeys.has(key)) {
				lastAutoMarkedPeerUnreadHandoffKeysRef.current.delete(key);
			}
		}
		setLocallyDismissedPeerUnreadHandoffAtMsByKey((previous) => {
			if (previous.size === 0) return previous;
			let changed = false;
			const next = new Map<string, number>();
			for (const [key, dismissedAtMs] of previous) {
				const latestObservedAtMs = latestObservedHandoffAtMsByPeerTaskKey.get(key) ?? 0;
				if (activePeerUnreadKeys.has(key) && latestObservedAtMs <= dismissedAtMs) {
					next.set(key, dismissedAtMs);
				} else {
					changed = true;
				}
			}
			return changed ? next : previous;
		});
	}, [peerUnreadHandoffTaskIdsByWorkspaceId, latestObservedHandoffAtMsByPeerTaskKey]);
	const effectivePeerUnreadHandoffTaskIdsByWorkspaceId = useMemo(() => {
		if (locallyDismissedPeerUnreadHandoffAtMsByKey.size === 0) {
			return peerUnreadHandoffTaskIdsByWorkspaceId;
		}
		const filtered: Record<string, string[]> = {};
		for (const [workspaceId, taskIds] of Object.entries(peerUnreadHandoffTaskIdsByWorkspaceId)) {
			const remaining = taskIds.filter((taskId) => {
				const key = buildCrossProjectTaskSwitcherEntryKey(workspaceId, taskId);
				const dismissedAtMs = locallyDismissedPeerUnreadHandoffAtMsByKey.get(key);
				if (dismissedAtMs === undefined) return true;
				const latestObservedAtMs = latestObservedHandoffAtMsByPeerTaskKey.get(key) ?? 0;
				return latestObservedAtMs > dismissedAtMs;
			});
			if (remaining.length > 0) {
				filtered[workspaceId] = remaining;
			}
		}
		return filtered;
	}, [
		peerUnreadHandoffTaskIdsByWorkspaceId,
		locallyDismissedPeerUnreadHandoffAtMsByKey,
		latestObservedHandoffAtMsByPeerTaskKey,
	]);
	const openedHydratedPeerTaskId =
		boardActive &&
		currentProjectId !== null &&
		projectIdOwningHydratedBoard === currentProjectId &&
		pendingCrossProjectTaskOpen === null &&
		currentProjectSummary?.owningPeerKanbanInstance !== undefined &&
		selectedCard !== null
			? selectedCard.card.id
			: null;
	// 切离当前任务或重新打开任务时清除上次失败抑制，使再次打开时能正常重试而不因无关会话推流产生写请求风暴。
	useEffect(() => {
		lastFailedAutoMarkAttemptKeyRef.current = null;
	}, [currentProjectId, openedHydratedPeerTaskId]);
	useEffect(() => {
		if (!currentProjectId || !openedHydratedPeerTaskId) {
			return;
		}
		const unreadTaskIds = peerUnreadHandoffTaskIdsByWorkspaceId[currentProjectId];
		if (!unreadTaskIds?.includes(openedHydratedPeerTaskId)) {
			return;
		}
		const entryKey = buildCrossProjectTaskSwitcherEntryKey(currentProjectId, openedHydratedPeerTaskId);
		if (isCurrentPeerProjectWriteDisabled) {
			const observedHandoffAtMs = latestObservedHandoffAtMsByPeerTaskKeyRef.current.get(entryKey) ?? 0;
			setLocallyDismissedPeerUnreadHandoffAtMsByKey((previous) => {
				if (previous.get(entryKey) === observedHandoffAtMs) return previous;
				const next = new Map(previous);
				next.set(entryKey, observedHandoffAtMs);
				return next;
			});
			return;
		}
		if (
			lastAutoMarkedPeerUnreadHandoffKeysRef.current.has(entryKey) ||
			lastFailedAutoMarkAttemptKeyRef.current === entryKey
		) {
			return;
		}
		lastAutoMarkedPeerUnreadHandoffKeysRef.current.add(entryKey);
		void handleMarkTaskNotificationsVisited(currentProjectId, openedHydratedPeerTaskId).then((succeeded) => {
			if (!succeeded) {
				lastAutoMarkedPeerUnreadHandoffKeysRef.current.delete(entryKey);
				lastFailedAutoMarkAttemptKeyRef.current = entryKey;
			}
		});
	}, [
		currentProjectId,
		openedHydratedPeerTaskId,
		peerUnreadHandoffTaskIdsByWorkspaceId,
		isCurrentPeerProjectWriteDisabled,
		handleMarkTaskNotificationsVisited,
	]);
	const notificationCenter = useNotificationCenter({
		permanentArchiveEnabled: true,
		selectedWorkspaceId: currentProjectId,
		notificationLogByWorkspaceId,
		selectedTaskId: boardActive ? selectedTaskId : null,
		onMarkTaskVisited: handleMarkTaskNotificationsVisited,
		onClearWorkspace: handleClearWorkspaceNotifications,
	});

	// 跨 repo 点击通知定位 task：同项目经统一入口选中（找不到卡时提示、不关 Focus）；跨项目经 SW 中转定位既有
	// 目标项目标签页，本 tab 保持不动；没有开着目标项目的标签页、或机制不可用时，本 tab 原地切项目。见 hook 内注释。
	const { focusNotificationTask } = useNotificationTaskFocusRouting({
		currentProjectId,
		isProjectSwitching,
		navigationCurrentProjectId,
		openTaskInProjectInPlace: handleOpenTaskInProject,
	});
	const dailyWorkProgressStatistics = useDailyWorkProgressStatistics();
	const estimatedCostVisibleWorkspaceIds = useMemo(
		() =>
			isBoardScopeAllProjectsSelected ? undefined : projectRuntimeWorkspaceId ? [projectRuntimeWorkspaceId] : [],
		[isBoardScopeAllProjectsSelected, projectRuntimeWorkspaceId],
	);
	useTaskEstimatedCostSync(estimatedCostVisibleWorkspaceIds);
	const peerKanbanInstanceManagement = usePeerKanbanInstanceManagementPanel(projects);
	useNotificationTaskFocus({ openTaskInProjectInPlace: handleOpenTaskInProject });

	useEffect(() => {
		replaceWorkspaceMetadata(workspaceMetadata);
	}, [workspaceMetadata]);

	useEffect(() => {
		if (!isProjectSwitching) {
			return;
		}
		resetWorkspaceMetadataStore();
	}, [isProjectSwitching]);

	const {
		displayedProjects,
		navigationProjectPath,
		shouldShowProjectLoadingState,
		isProjectListLoading,
		shouldUseNavigationPath,
	} = useProjectUiState({
		board,
		canPersistWorkspaceState,
		currentProjectId,
		projects,
		navigationCurrentProjectId,
		initialSnapshotRecoveryFailed,
		isProjectSwitching,
		isInitialRuntimeLoad,
		isAwaitingWorkspaceSnapshot,
		isWorkspaceMetadataPending,
		hasReceivedSnapshot,
	});
	const isTaskLoadFailureShown = shouldShowProjectLoadingState && initialSnapshotRecoveryFailed;
	const showBoardConnectionStatus = hasUsableBoard && (streamError !== null || workspaceRefreshFailed);
	const boardConnectionStatus =
		streamError === KANBAN_RUNTIME_HOT_RESTART_RECONNECTING_MESSAGE
			? "Kanban 正在热重启，会话继续运行。正在重连。"
			: isRuntimeDisconnected && !initialSnapshotRecoveryFailed
				? "Kanban 连接已断开，正在自动重连"
				: "后台同步暂未完成，已保留当前内容";

	useReviewReadyNotifications({
		activeWorkspaceId: activeNotificationWorkspaceId,
		board,
		isDocumentVisible,
		latestTaskReadyForReview,
		taskReadyForReviewEvents,
		taskSessions: sessions,
		readyForReviewNotificationsEnabled,
		notificationSoundEnabled,
		workspacePath,
		projects,
	});

	const [mostRecentlyUsedTaskCreateBaseRefByProjectId] = useMostRecentlyUsedTaskCreateBaseRefByProjectIdPreference();
	const rememberedTaskCreateBaseRefForCurrentProject = projectRuntimeWorkspaceId
		? (mostRecentlyUsedTaskCreateBaseRefByProjectId[projectRuntimeWorkspaceId] ?? null)
		: null;
	const {
		createTaskBranchOptions,
		editTaskBranchOptions,
		defaultTaskBranchRef,
		defaultCreateTaskBranchRef,
		rememberedTaskCreateBaseRefDiscardedBecauseBranchNoLongerExists,
	} = useTaskBranchOptions({
		workspaceGit,
		rememberedTaskCreateBaseRefForCurrentProject,
	});
	const queueTaskStartAfterEdit = useCallback((taskId: string, expectedTaskIncarnationCreatedAtEpochMs?: number) => {
		setPendingEditedTaskCardAgentSessionStart({ taskId, expectedTaskIncarnationCreatedAtEpochMs });
	}, []);
	// Board Scope 往其他项目建卡不切项目：提示建到了哪里，新卡随 projects 广播出现在 All projects 面板。
	const handleTaskCardsCreatedInOtherProject = useCallback(
		(workspaceId: string, createdTaskCardCount: number) => {
			const projectName = projects.find((project) => project.id === workspaceId)?.name ?? "another project";
			showAppToast({
				intent: "success",
				message:
					createdTaskCardCount === 1
						? `Created the task in ${projectName}`
						: `Created ${createdTaskCardCount} tasks in ${projectName}`,
				timeout: 4000,
			});
		},
		[projects],
	);

	const {
		isInlineTaskCreateOpen,
		editingTaskSnapshot,
		taskEditorOpeningRequestIdentity,
		taskEditorSessionWorkspaceId,
		taskEditorDefaultAgentId,
		newTaskName,
		setNewTaskSubtitle,
		newTaskSubtitle,
		setNewTaskName,
		newTaskPrompt,
		setNewTaskPrompt,
		newTaskImages,
		setNewTaskImages,
		newTaskStartInPlanMode,
		setNewTaskStartInPlanMode,
		newTaskCodexReasoningEffortOverride,
		setNewTaskCodexReasoningEffortOverride,
		newTaskAgentPermissionMode,
		setNewTaskAgentPermissionMode,
		newTaskUsesNativeChat,
		setNewTaskUsesNativeChat,
		newTaskConversationMode,
		setNewTaskConversationMode,
		isNewTaskStartInPlanModeDisabled,
		newTaskBranchRef,
		setNewTaskBranchRef,
		newTaskWorktreeMode,
		setNewTaskWorktreeMode,
		newTaskAgentId,
		setNewTaskAgentId,
		newTaskTerminalAgentModelOverrideSettings,
		setNewTaskTerminalAgentModelOverrideSettings,
		newTaskAgentSessionInitialization,
		setNewTaskAgentSessionInitialization,
		editingTaskId,
		editTaskName,
		setEditTaskSubtitle,
		editTaskSubtitle,
		setEditTaskName,
		editTaskPrompt,
		setEditTaskPrompt,
		editTaskImages,
		setEditTaskImages,
		editTaskStartInPlanMode,
		setEditTaskStartInPlanMode,
		editTaskCodexReasoningEffortOverride,
		setEditTaskCodexReasoningEffortOverride,
		editTaskAgentPermissionMode,
		setEditTaskAgentPermissionMode,
		editTaskConversationMode,
		setEditTaskConversationMode,
		isEditTaskStartInPlanModeDisabled,
		editTaskBranchRef,
		setEditTaskBranchRef,
		editTaskWorktreeMode,
		setEditTaskWorktreeMode,
		editTaskAgentId,
		setEditTaskAgentId,
		editTaskTerminalAgentModelOverrideSettings,
		setEditTaskTerminalAgentModelOverrideSettings,
		editTaskAgentSessionInitialization,
		setEditTaskAgentSessionInitialization,
		suspendedTaskEditorTitle,
		handleResumeSuspendedTaskEditor,
		handleOpenCreateTask,
		handleCancelCreateTask,
		handleOpenEditTask,
		handleOpenEditTaskCardInOtherProject,
		editTaskWorkspaceId,
		editTaskTargetWorkspaceId,
		handleSelectEditTaskTargetProject,
		editTaskBranchOptionsForEditTarget,
		taskCreationTargetWorkspaceId,
		taskCreationTargetOtherProjectWorkspaceId,
		handleOpenCreateTaskInBoardScope,
		handleSelectTaskCreationTargetProject,
		createTaskBranchOptionsForCreationTarget,
		creationTargetBranchLoad,
		resolvedDefaultCreateTaskBranchRefForCreationTarget,
		rememberedTaskCreateBaseRefForCreationTargetOtherProject,
		repositoryDefaultBranchRefOfCreationTargetOtherProject,
		handleCreateAndStartTaskInOtherProject,
		handleCreateAndStartTasksInOtherProject,
		handleCreateStartAndOpenTaskInOtherProject,
		editTaskFormSeededFromSavedDraftAt,
		handleRevertEditTaskFormToSavedTaskContent,
		handleAdoptPromotedTaskEditDraft,
		handleCancelEditTask,
		handleSaveEditedTask,
		handleSaveAndStartEditedTask,
		handleSaveTaskTitle,
		handleCreateTask,
		handleCreateTasks,
		handleTaskEditorCreationCardPersisted,
		resetTaskEditorState,
	} = useTaskEditor({
		isTaskEditorOpeningRequestOnlyController: true,
		board,
		setBoard,
		createTaskBranchOptions,
		editTaskBranchOptions,
		defaultTaskBranchRef,
		defaultCreateTaskBranchRef,
		currentProjectId: projectRuntimeWorkspaceId,
		selectedAgentId: runtimeProjectConfig?.selectedAgentId ?? null,
		newTaskStartInPlanModeByDefault: runtimeProjectConfig?.newTaskStartInPlanModeByDefault ?? true,
		ompAgentSessionTransportForNewTasks:
			runtimeProjectConfig?.ompAgentSessionTransportForNewTasks ?? DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS,
		isNewTaskStartInPlanModeDefaultLoaded: runtimeProjectConfig !== null,
		// 全局那个旧开关如今只决定「新任务的默认权限档」，不再直接作用于会话启动。
		newTaskAgentPermissionModeByDefault: "bypass_all_permission_prompts",
		queueTaskStartAfterEdit,
		onTaskCardsCreatedInOtherProject: handleTaskCardsCreatedInOtherProject,
		openTaskInOtherProjectAfterStart: handleOpenTaskAgentStartupDetail,
	});

	useRecordTaskOpenedByUserOnRuntime({
		workspaceId: projectRuntimeWorkspaceId,
		openedTaskId: selectedCardTaskId,
		isCurrentProjectBoardSettled,
	});
	useEffect(
		() =>
			floatingFormWindowHost?.subscribeToRevealedTaskEditors((ownership) => {
				if (!boardActive || !ownership.workspaceId || !ownership.taskId) return;
				void recordTaskOpenedByUserOnRuntime(
					ownership.workspaceId,
					ownership.taskId,
					ownership.taskIncarnationCreatedAtEpochMs,
				).catch(() => undefined);
			}),
		[boardActive, floatingFormWindowHost],
	);

	const [taskCreationDraftSeed, setTaskCreationDraftSeed] = useState<TaskCreationDraftSeed | null>(null);
	useEffect(() => {
		if (!isInlineTaskCreateOpen) setTaskCreationDraftSeed(null);
	}, [isInlineTaskCreateOpen]);

	useEffect(() => {
		if (!isProjectSwitching) {
			return;
		}
		resetWorkspaceSyncState();
	}, [isProjectSwitching, resetWorkspaceSyncState]);

	// 活跃编辑会话已经固定来源与卡片快照；背景导航只切换看板，不关闭或重铺编辑器。

	// 跨实例统一看板：在其他已配对设备的项目里建卡由所属实例受理（编辑器把字段交给它，它分配任务号、解析自己的默认设置，
	// 并按幂等键只建一次）。所属实例读不到、只给了只读权限、或关着「接收新任务」时只拦这个远端目标：编辑器照常打开，
	// 目标字段下说明原因并禁止提交，用户随时可以改选本机项目。不在打开编辑器之前整个拒绝——上下文项目恰好是这样的
	// 远端项目时，那会连本机建卡也一起挡掉（9256f）。

	// Board Scope 建卡：默认目标此刻不可用（例如读不到的远端项目）时，编辑器会话放到可用的项目上、远端目标仍预选并
	// 说明原因——会话项目不可用的编辑器不打开，否则连改选本机项目的机会都没有。
	const handleOpenCreateTaskInBoardScopeOnAvailableEditorSession = useCallback(
		(defaultTargetWorkspaceId: string) => {
			setTaskCreationDraftSeed(null);
			const resolved = resolveTaskEditorSessionAndTargetForBoardScopeCreation(projects, defaultTargetWorkspaceId);
			if (!resolved) {
				notifyError("没有可用的项目可以建卡：所有项目此刻都不可用。");
				return;
			}
			handleOpenCreateTaskInBoardScope(resolved.editorSessionWorkspaceId);
			if (resolved.targetWorkspaceId !== resolved.editorSessionWorkspaceId) {
				handleSelectTaskCreationTargetProject(resolved.targetWorkspaceId);
			}
		},
		[handleOpenCreateTaskInBoardScope, handleSelectTaskCreationTargetProject, projects],
	);

	// 单项目范围的建卡入口（看板与 Focus View 的 Create task、Backlog 的 +、热键 c）：默认建在本机（9256f 第二轮）。
	// 当前项目是另一台设备上的项目、而本机恰有同一仓库的可用项目时，默认目标改为本机那个（走「往其他项目建卡」的
	// 同一条路径，卡不进本页 board）；其余情况与以前一样建在当前项目。编辑器里仍可改选设备。
	// 当前项目此刻不可用（例如读不到的远端项目）、本机又没有同仓库的项目时：编辑器放到可用的项目上、当前项目仍预选
	// 并说明原因，而不是在不可用的当前项目上开一个打不开的编辑器。
	const handleOpenCreateTaskPreferringLocalDevice = useCallback(() => {
		const defaultTargetWorkspaceId = currentProjectId
			? resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository(projects, currentProjectId)
			: null;
		if (!defaultTargetWorkspaceId || defaultTargetWorkspaceId === currentProjectId) {
			const currentProject = projects.find((project) => project.id === currentProjectId);
			if (currentProjectId && currentProject && currentProject.availability.status !== "available") {
				handleOpenCreateTaskInBoardScopeOnAvailableEditorSession(currentProjectId);
				return;
			}
			handleOpenCreateTask();
			return;
		}
		handleOpenCreateTaskInBoardScopeOnAvailableEditorSession(defaultTargetWorkspaceId);
	}, [currentProjectId, handleOpenCreateTask, handleOpenCreateTaskInBoardScopeOnAvailableEditorSession, projects]);

	// Board Scope 建卡入口（热键 c、跨项目面板与 All projects 首页的 Create task）：默认目标取上下文项目——
	// 跨项目打开在途时是目标项目，否则是当前项目（Focus View 的焦点任务总在当前项目里）；上下文是另一台设备上的
	// 项目时同样优先本机的同仓库项目。
	// EXPERIMENT_NODE: Board Scope 建卡默认目标项目取上下文项目，还是跨次记忆的上次所用项目
	const handleOpenCreateTaskInCurrentScope = useCallback(() => {
		setTaskCreationDraftSeed(null);
		if (!isBoardScopeAllProjectsSelected) {
			handleOpenCreateTaskPreferringLocalDevice();
			return;
		}
		// 没有上下文项目时兜底取可用项目，本机的优先（默认建在本机）。
		const contextWorkspaceId =
			pendingCrossProjectTaskOpen?.repoId ??
			currentProjectId ??
			projects.find((project) => project.availability.status === "available" && !project.owningPeerKanbanInstance)
				?.id ??
			projects.find((project) => project.availability.status === "available")?.id ??
			null;
		if (contextWorkspaceId) {
			handleOpenCreateTaskInBoardScopeOnAvailableEditorSession(
				resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository(
					projects,
					contextWorkspaceId,
				),
			);
		}
	}, [
		currentProjectId,
		handleOpenCreateTaskInBoardScopeOnAvailableEditorSession,
		handleOpenCreateTaskPreferringLocalDevice,
		isBoardScopeAllProjectsSelected,
		pendingCrossProjectTaskOpen?.repoId,
		projects,
	]);

	const localKanbanInstanceDisplayName = useLocalKanbanInstanceDisplayName(
		projects.some((project) => project.owningPeerKanbanInstance),
		// 读失败（runtime 暂未就绪）时随项目目录更新重读；读到后不再读。
		projects,
	);
	// 创建与 Backlog 编辑共用项目选择，迁移在运行时校验未启动身份。
	const taskCreationTargetProjectFieldOfTaskEditorDialog = useMemo((): TaskCreationTargetProjectField | undefined => {
		return {
			taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
			selectableProjects: buildTaskCreationTargetSelectableProjects({
				projects,
				editingTaskId,
				editTaskWorkspaceId,
				localKanbanInstanceDisplayName,
			}),
			selectedTargetWorkspaceId: editingTaskId ? editTaskTargetWorkspaceId : taskCreationTargetWorkspaceId,
			onSelectTargetWorkspaceId: editingTaskId
				? handleSelectEditTaskTargetProject
				: handleSelectTaskCreationTargetProject,
		};
	}, [
		editTaskTargetWorkspaceId,
		editTaskWorkspaceId,
		editingTaskId,
		handleSelectEditTaskTargetProject,
		handleSelectTaskCreationTargetProject,
		isBoardScopeAllProjectsSelected,
		localKanbanInstanceDisplayName,
		projectRuntimeWorkspaceId,
		projects,
		taskCreationTargetWorkspaceId,
	]);

	openBacklogTaskEditorForCrossProjectTaskOpenRef.current = handleOpenEditTaskCardInOtherProject;

	const {
		runningGitAction,
		agentCommitTaskLoadingById,
		agentOpenPrTaskLoadingById,
		isDiscardingHomeWorkingChanges,
		gitActionError,
		gitActionErrorTitle,
		clearGitActionError,
		gitHistory,
		runGitAction,
		switchHomeBranch,
		discardHomeWorkingChanges,
		handleAgentCommitTask,
		handleAgentOpenPrTask,
		resetGitActionState,
	} = useGitActions({
		currentProjectId: projectRuntimeWorkspaceId,
		board,
		selectedCard,
		runtimeProjectConfig,
		sendTaskSessionInput,
		sendTaskChatMessage,
		fetchTaskWorkspaceInfo,
		taskConversationSessionSummariesByTaskId: sessions,
		isGitHistoryOpen,
		refreshWorkspaceState,
	});
	const agentCommand = runtimeProjectConfig?.effectiveCommand ?? null;
	const {
		homeTerminalTaskId,
		isHomeTerminalOpen,
		isHomeTerminalStarting,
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
	} = useTerminalPanels({
		currentProjectId: projectRuntimeWorkspaceId,
		selectedCard,
		workspaceGit,
		agentCommand,
		upsertSession,
		sendTaskSessionInput,
	});
	const homeTerminalSummary = sessions[homeTerminalTaskId] ?? null;
	// Findings 仅服务本机项目。
	useEffect(() => {
		if (!isCurrentProjectRemoteByIdentity) {
			return;
		}
		if (isFindingsOpen) {
			setIsFindingsOpen(false);
		}
	}, [isCurrentProjectRemoteByIdentity, isFindingsOpen]);
	const { runningShortcutStage, handleSelectShortcutLabel, handleRunShortcut, handleCreateShortcut } =
		useShortcutActions({
			currentProjectId: projectRuntimeWorkspaceId,
			selectedTaskId: selectedCard?.card.id,
			reopenTerminal: selectedCard
				? isDetailTerminalOpen
					? undefined
					: handleToggleDetailTerminal
				: isHomeTerminalOpen
					? undefined
					: handleToggleHomeTerminal,
			selectedShortcutLabel: runtimeProjectConfig?.selectedShortcutLabel,
			shortcuts,
			refreshRuntimeProjectConfig,
			prepareTerminalForShortcut,
			prepareWaitForTerminalConnectionReady,
			sendTaskSessionInput,
		});

	const persistWorkspaceStateAsync = useCallback(
		async (input: { workspaceId: string; payload: Parameters<typeof saveWorkspaceState>[1] }) =>
			await saveWorkspaceState(input.workspaceId, input.payload),
		[],
	);

	// 终端面板上「对话从未建立」的出路之一：以卡片原 prompt 全新开局（走 taskCardAction 并显式带
	// 该代首发恢复条件。原有 Cursor / Antigravity 路径沿用显式放弃旧对话。
	// 面板只在人确认过 prompt 预览之后才调到这里。
	const handleStartFreshTaskSessionWithOriginalPrompt = useCallback(
		async (taskId: string, confirmation?: InitialPromptRecovery) => {
			if (!projectRuntimeWorkspaceId) {
				notifyError("No active project workspace.");
				return;
			}
			const selection = findCardSelection(board, taskId);
			if (!selection) {
				notifyError("Card not found in the workspace board.");
				return;
			}
			if (selection.column.id !== "backlog" && selection.column.id !== "in_progress") {
				notifyError(
					"全新开局只在 In Progress 列执行；请先将此任务移回 In Progress，再点「用原 prompt 全新开局」。",
				);
				return;
			}
			const startRequestInFlight = beginTaskAgentSessionStartRequestInFlight(
				projectRuntimeWorkspaceId,
				selection.card.id,
			);
			try {
				const result = await startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime({
					workspaceId: projectRuntimeWorkspaceId,
					taskId: selection.card.id,
					expectedTaskIncarnationCreatedAtEpochMs: selection.card.createdAt,
					agentTerminalGeometryForTaskSessionSpawn: resolveAgentTerminalGeometryForTaskSessionSpawn(
						selection.card.id,
					),
					...(confirmation
						? { confirmInitialPromptRecovery: confirmation }
						: { discardPriorAgentConversationAndStartFresh: true as const }),
					skipTaskProjectAssignmentPreflight: true,
					currentProjectBoardForOptimisticOverlay: board,
				});
				if (
					result.taskCardActionCommandExecutionOutcome ===
					"rejected_because_another_command_is_in_flight_for_task_card"
				) {
					return;
				}
				if (result.taskCardActionCommandExecutionOutcome === "command_failed") {
					notifyError(result.commandFailureMessage);
					return;
				}
				const { response } = result;
				if (response.ensuredTaskWorktreeWarningMessage) {
					showAppToast({
						intent: "warning",
						icon: "warning-sign",
						message: response.ensuredTaskWorktreeWarningMessage,
						timeout: 7000,
					});
				}
				if (
					response.agentSessionStartOutcome === "backlog_task_start_readiness_review_pending" ||
					response.agentSessionStartOutcome === "task_worktree_ensure_failed" ||
					response.agentSessionStartOutcome === "agent_session_start_failed" ||
					response.agentSessionStartOutcome === "agent_session_has_prior_conversation_so_fresh_start_was_refused"
				) {
					notifyError(response.agentSessionStartFailureMessage ?? "Could not start task session.");
				}
			} finally {
				startRequestInFlight.finish();
			}
		},
		[board, projectRuntimeWorkspaceId],
	);

	const { flushPendingWorkspaceStatePersistImmediately } = useWorkspacePersistence({
		board,
		sessions,
		currentProjectId: projectRuntimeWorkspaceId,
		workspaceRevision,
		hydrationNonce: workspaceHydrationNonce,
		latestWorkspaceBoardHydrationFromRuntime,
		canPersistWorkspaceState:
			canPersistWorkspaceState &&
			!isRuntimeDisconnected &&
			!isCurrentProjectRuntimeUnavailable &&
			// 整板保存只对本机项目开放：远端项目的每个卡片动作都经所属实例的 per-card 动作执行。
			!currentProjectBelongsToAnotherKanbanInstance,
		isDocumentVisible,
		isWorkspaceStateRefreshing,
		persistWorkspaceState: persistWorkspaceStateAsync,
		refetchWorkspaceState: refreshWorkspaceState,
		onWorkspaceBoardSavedByRuntime: recordWorkspaceBoardSavedByRuntime,
	});
	flushPendingWorkspaceStatePersistImmediatelyRef.current = flushPendingWorkspaceStatePersistImmediately;

	useEffect(() => {
		if (!hasReceivedSnapshot || isProjectSwitching || !isCurrentProjectBlockingUnavailable) {
			return;
		}
		setCanPersistWorkspaceState(false);
		setIsGitHistoryOpen(false);
		setIsFindingsOpen(false);
		if (taskEditorSessionWorkspaceId === currentProjectId) resetTaskEditorState();
		resetTerminalPanelsState();
	}, [
		currentProjectId,
		hasReceivedSnapshot,
		isProjectSwitching,
		taskEditorSessionWorkspaceId,
		isCurrentProjectBlockingUnavailable,
		resetTaskEditorState,
		resetTerminalPanelsState,
	]);

	useEffect(() => {
		resetGitActionState();
		resetProjectNavigationState();
		resetTerminalPanelsState();
	}, [currentProjectId, resetGitActionState, resetProjectNavigationState, resetTerminalPanelsState]);

	useEffect(() => {
		if (selectedCard) {
			return;
		}
		if (hasNoProjects || !currentProjectId) {
			if (isHomeTerminalOpen) {
				closeHomeTerminal();
			}
			return;
		}
	}, [closeHomeTerminal, currentProjectId, hasNoProjects, isHomeTerminalOpen, selectedCard]);
	const showHomeBottomTerminal = !selectedCard && !hasNoProjects && isHomeTerminalOpen;
	const homeTerminalSubtitle = useMemo(
		() => workspacePath ?? navigationProjectPath ?? null,
		[navigationProjectPath, workspacePath],
	);

	const handleOpenSettings = useCallback((section?: RuntimeSettingsSection) => {
		setSettingsOpeningRequestSequence((sequence) => sequence + 1);
		setSettingsInitialSection(section ?? null);
		setIsSettingsOpen(true);
	}, []);
	const handleToggleGitHistory = useCallback(() => {
		if (hasNoProjects) {
			return;
		}
		setIsGitHistoryOpen((current) => {
			const next = !current;
			if (next) {
				setSelectedBoardOrSingleProjectScope("single_project_scope");
				setIsFindingsOpen(false);
			}
			return next;
		});
	}, [hasNoProjects, setSelectedBoardOrSingleProjectScope]);
	const handleCloseGitHistory = useCallback(() => {
		setIsGitHistoryOpen(false);
	}, []);
	const handleToggleFindings = useCallback(() => {
		if (hasNoProjects) {
			return;
		}
		setIsFindingsOpen((current) => {
			const next = !current;
			if (next) {
				setSelectedBoardOrSingleProjectScope("single_project_scope");
				setIsGitHistoryOpen(false);
			}
			return next;
		});
	}, [hasNoProjects, setSelectedBoardOrSingleProjectScope]);

	// Post-Deploy Verification：App.tsx 持有唯一一份 usePostDeployVerification 实例（在下面这个 hook 里），同时供顶栏 badge
	// 派生待核对数、并作为 prop 下传给 PostDeployVerificationController（controller 消费该结果，不再自持第二份实例）。
	// 单实例即消除了双实例各自 30s 轮询同一 endpoint、以及新部署时重复弹「检测到新部署」toast 的根因。
	// 单项目范围绑定当前项目；All projects 下不跟随当前项目，绑定有部署组的项目（见 hook）。
	// 它也是看板「结案」门禁预检的数据源（useBoardInteractions 读活跃组），所以必须在 useBoardInteractions 之前。
	const postDeployVerificationEntryNavigation = usePostDeployVerificationEntryNavigation({
		projects,
		currentWorkspaceId: projectRuntimeWorkspaceId,
		selectedBoardOrSingleProjectScope,
	});
	const postDeployVerificationForBoardOrSingleProjectScope = usePostDeployVerificationForBoardOrSingleProjectScope({
		selectedBoardOrSingleProjectScope,
		currentProjectRuntimeWorkspaceId: projectRuntimeWorkspaceId,
		projectIdOwningHydratedBoard,
		projects,
		currentProjectDisplayedBoard: displayedBoard,
		currentProjectTaskSessions: sessions,
		currentProjectWorkspacePath: workspacePath ?? null,
		explicitEntryNavigationWorkspaceId: postDeployVerificationEntryNavigation.explicitEntryNavigationWorkspaceId,
	});
	const { postDeployVerification } = postDeployVerificationForBoardOrSingleProjectScope;
	// 本机的持久实例 ID：跨实例认领的接续关系里认出「来源就是本机项目」（All projects 分区与同源合成看板共用）。
	const localPersistentKanbanInstanceId = useLocalPersistentKanbanInstanceId();
	// 统一任务视图（docs/viewing-system-scope-grouping-and-activity-window.md）：首页、Focus View 左栏、手机首页与跨项目
	// 打开在途的过渡外壳共用这一份模型。项目范围只做过滤、分组只做分区、时间窗只作用于取景，四种组合没有专属代码。
	const { entriesOverridingProjectSummaryByWorkspaceId, memberBoardReadStatusByWorkspaceId } =
		useViewingSystemEntriesProjectedFromBoardsHeldInBrowser({
			isEnabled: !isRuntimeDisconnected,
			selectedScope: selectedBoardOrSingleProjectScope,
			projects,
			currentProjectId: projectRuntimeWorkspaceId,
			currentProjectBoard: displayedBoard,
			currentProjectSessions: sessions,
			isCurrentProjectBoardHydrated:
				projectRuntimeWorkspaceId !== null && projectIdOwningHydratedBoard === projectRuntimeWorkspaceId,
		});
	const viewingSystemModel = useViewingSystemModel({
		isActive: !isRuntimeDisconnected,
		selectedScope: selectedBoardOrSingleProjectScope,
		projects,
		notificationLogByWorkspaceId,
		peerUnreadHandoffTaskIdsByWorkspaceId: effectivePeerUnreadHandoffTaskIdsByWorkspaceId,
		currentProjectId,
		localPersistentKanbanInstanceId,
		entriesOverridingProjectSummaryByWorkspaceId,
		memberBoardReadStatusByWorkspaceId,
	});
	hideTopicMapRef.current = viewingSystemModel.topicMap?.hide;
	useLayoutEffect(() => {
		hideTopicMapRef.current?.();
	}, [selectedTaskId, currentProjectId]);
	const captureSameSectionNeighborFocusNavigationAfterValidationMove =
		useViewingSystemSameSectionNeighborFocusNavigationAfterValidationMove({
			currentProjectId,
			selectedTaskId,
			isCrossProjectTaskOpenPending: pendingCrossProjectTaskOpen !== null,
			sections: viewingSystemModel.sections,
			onOpenTaskInProject: handleOpenTaskInProject,
		});

	const initiativeModel = useInitiatives({
		projects,
		initiativeSnapshot: streamedInitiatives,
		initiativeSnapshotIsAuthoritative: hasAuthoritativeInitiativeSnapshot,
	});
	const {
		handleStartTask,
		handleStartAllBacklogTasks,
		handleCardSelect,
		handleMoveToTrash,
		handleMoveReviewCardToTrash,
		taskCommentBeforeMoveIntoDone,
		confirmTaskCommentBeforeMoveIntoDone,
		completePostDeployVerificationMoveToDone,
		postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone,
		isPostDeployVerificationDoneEntryClosureForBoardMoveIntoDoneSubmitting,
		confirmPostDeployVerificationDoneEntryClosureForBoardMoveIntoDone,
		cancelPostDeployVerificationDoneEntryClosureForBoardMoveIntoDone,
		isMoveToDoneConfirmOpen,
		confirmMoveToDone,
		cancelMoveToDone,
		handleMoveCardToValidation,
		handleMoveSelectedCardToValidation,
		handleMoveCardToReview,
		moveToReviewLoadingById,
		handleRestoreTaskFromTrash,
		handleOpenDeleteTask,
		handleCancelDeleteTask,
		handleConfirmDeleteTask,
		deleteTaskTarget,
		handleRequestPinTaskToTaskPinboard,
		handleRequestEditTaskPinboardPinReason,
		handleCancelTaskPinboardPinReason,
		handleConfirmTaskPinboardPinReason,
		handleUnpinTaskFromTaskPinboard,
		handleSetTaskInitiative,
		handleSetTaskShelvingState,
		taskPinboardPinReasonRequest,
		handleAddReviewComments,
		handleSendReviewComments,
		moveToTrashLoadingById,
	} = useBoardInteractions({
		captureSameSectionNeighborFocusNavigationAfterValidationMove,
		board,
		sessions,
		setSessions,
		selectedCard,
		selectedTaskId,
		currentProjectId,
		setSelectedTaskId,
		setIsGitHistoryOpen,
		fetchTaskWorkspaceInfo,
		sendTaskSessionInput,
		sendTaskChatMessage,
		readyForReviewNotificationsEnabled,
		postDeployVerificationActiveDeploymentGroupForDoneEntryGatePrecheck:
			postDeployVerificationForBoardOrSingleProjectScope.postDeployVerificationActiveDeploymentGroupForCurrentProjectDoneEntryGatePrecheck,
		refreshPostDeployVerificationReadModelAfterDoneEntryGateRejection:
			postDeployVerificationForBoardOrSingleProjectScope.refreshPostDeployVerificationReadModelAfterCurrentProjectDoneEntryGateRejection,
	});
	const boardMoveIntoDoneReviewRequest =
		postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone?.dialogRequest;
	const boardMoveIntoDoneReviewBinding =
		boardMoveIntoDoneReviewRequest?.workspaceIdAtOpening && boardMoveIntoDoneReviewRequest.boardSnapshotAtOpening
			? {
					workspaceId: boardMoveIntoDoneReviewRequest.workspaceIdAtOpening,
					board: boardMoveIntoDoneReviewRequest.boardSnapshotAtOpening,
				}
			: null;

	const {
		handleCreateAndStartTask,
		handleCreateAndStartTasks,
		handleCreateStartAndOpenTask,
		handleStartTaskFromBoard,
		handleStartBacklogTaskCardsOfSelectedIncarnations,
	} = useTaskStartActions({
		board,
		handleCreateTask,
		handleCreateTasks,
		handleStartTask,
		handleStartAllBacklogTasks,
		setSelectedTaskId,
	});

	const { setCollapsed: setPostDeployVerificationCollapsed } = postDeployVerification;
	const postDeployVerificationPendingCount = postDeployVerification.pendingVerificationTaskCount;
	// 顶栏 badge 与 controller 面板共用同一实例，setCollapsed(false) 直接展开面板，无需强制 remount。
	const handleOpenPostDeployVerification = useCallback(() => {
		postDeployVerificationEntryNavigation.clearNavigation();
		setPostDeployVerificationCollapsed(false);
	}, [setPostDeployVerificationCollapsed, postDeployVerificationEntryNavigation.clearNavigation]);
	const handleNavigateToPostDeployVerificationEntry = useCallback(
		(
			target: Parameters<typeof postDeployVerificationEntryNavigation.requestNavigation>[0],
			navigationIntent: AbortSignal,
		) => {
			if (postDeployVerificationEntryNavigation.requestNavigation(target, navigationIntent))
				setPostDeployVerificationCollapsed(false);
		},
		[postDeployVerificationEntryNavigation.requestNavigation, setPostDeployVerificationCollapsed],
	);
	useLayoutEffect(() => {
		if (postDeployVerification.collapsed) postDeployVerificationEntryNavigation.clearNavigation();
	}, [postDeployVerification.collapsed, postDeployVerificationEntryNavigation.clearNavigation]);
	// PDV 面板条目上半部分是真实任务卡体：面板读浏览器里当前项目的 board 时，数据与动作和主看板同一份（条目上的
	// 「结案」因此同样过门禁）；All projects 下读 runtime 快照时卡体只做展示（见 hook）。
	const {
		boardShownInPostDeployVerificationPanel,
		completePostDeployVerificationMoveToDone: completePostDeployVerificationMoveToDoneForPanelBoardSource,
		onSelectTaskInPostDeployVerificationPanel,
		realTaskCardRenderingInputsForPostDeployVerificationPanelEntries,
		postDeployVerificationWorkspaceProjectNameShownInPanelHeader,
	} = usePostDeployVerificationControllerInputsForBoardOrSingleProjectScope({
		selectedBoardOrSingleProjectScope,
		postDeployVerificationForBoardOrSingleProjectScope,
		projects,
		currentProjectDisplayedBoard: displayedBoard,
		currentProjectTaskSessions: sessions,
		currentProjectWorkspacePath: workspacePath ?? null,
		completeCurrentProjectPostDeployVerificationMoveToDone: completePostDeployVerificationMoveToDone,
		setSelectedTaskId,
		handleCardSelect,
		handleOpenTaskInProject,
		defaultAgentIdOfCurrentProject: currentProjectDefaultAgentId,
		resolveTaskWorkspaceAbsoluteDirectoryPath,
		onStartTask: handleStartTaskFromBoard,
		onMoveToTrashTask: handleMoveReviewCardToTrash,
		onMoveToValidationTask: handleMoveCardToValidation,
		onMoveToReviewTask: handleMoveCardToReview,
		onRestoreFromTrashTask: handleRestoreTaskFromTrash,
		onDeleteTask: handleOpenDeleteTask,
		onSaveTitle: handleSaveTaskTitle,
		onEditTask: handleOpenEditTask,
		onRequestPinToTaskPinboard: handleRequestPinTaskToTaskPinboard,
		onUnpinFromTaskPinboard: handleUnpinTaskFromTaskPinboard,
		initiatives: initiativeModel.initiatives,
		onSetTaskInitiative: handleSetTaskInitiative,
		onSetTaskShelvingState: handleSetTaskShelvingState,
		moveToTrashLoadingById,
		moveToReviewLoadingById,
	});
	// 预填只与仍可填写的创建窗冲突，不能用入口的 open 状态推断提交是否结束。
	const isTaskCreationEditorOpenNow = () =>
		floatingFormWindowHost?.getTaskCreationSessions?.().some((session) => !session.isSubmitting()) ??
		(isInlineTaskCreateOpen || editingTaskId !== null);
	const handleCreateFollowUpTaskFromPostDeployVerificationChecklistItems = useCreatePostDeployVerificationFollowUpTask(
		{
			activeGroup: postDeployVerification.activeGroup,
			historyGroups: postDeployVerification.historyGroups,
			board: boardShownInPostDeployVerificationPanel,
			projects,
			isTaskEditorOpen: isTaskCreationEditorOpenNow,
			canOpenTaskEditor: runtimeProjectConfig !== null,
			openTaskEditor: handleOpenCreateTaskInBoardScopeOnAvailableEditorSession,
			initializeFollowUpDraft: setTaskCreationDraftSeed,
		},
	);
	const handleRequestCreateRelatedTask = useCreateRelatedTaskFromSourceTask({
		projects,
		isTaskEditorOpen: isTaskCreationEditorOpenNow,
		canOpenTaskEditor: runtimeProjectConfig !== null,
		openTaskEditor: handleOpenCreateTaskInBoardScopeOnAvailableEditorSession,
		initializeTaskCreationDraft: setTaskCreationDraftSeed,
	});
	const postDeployVerificationEntryNavigationHost = useMemo(
		() => ({
			workspaceIdOwningHydratedBoard: projectIdOwningHydratedBoard ?? projectRuntimeWorkspaceId,
			beginNavigationIntent: postDeployVerificationEntryNavigation.beginNavigationIntent,
			navigateToEntry: handleNavigateToPostDeployVerificationEntry,
		}),
		[
			projectIdOwningHydratedBoard,
			projectRuntimeWorkspaceId,
			handleNavigateToPostDeployVerificationEntry,
			postDeployVerificationEntryNavigation.beginNavigationIntent,
		],
	);

	// Board Scope 的 Focus View（含跨项目打开在途）里焦点任务所属的项目：在途时是目标项目。
	const boardScopeFocusViewFocusedTaskProjectId =
		pendingCrossProjectTaskOpen?.originatedFromFocusView === true
			? pendingCrossProjectTaskOpen.repoId
			: selectedCard
				? currentProjectId
				: null;
	// 状态流据此向服务端声明要哪些任务的 git 元数据：All projects 下只要焦点任务（跨项目打开在途时是目标任务）。
	const workspaceMetadataProbeFocusedTaskWorkspaceId = pendingCrossProjectTaskOpen
		? pendingCrossProjectTaskOpen.repoId
		: selectedCard
			? currentProjectId
			: null;
	const workspaceMetadataProbeFocusedTaskId = pendingCrossProjectTaskOpen
		? pendingCrossProjectTaskOpen.taskId
		: (selectedCard?.card.id ?? null);
	useEffect(() => {
		writeWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab({
			focusedTaskInProject:
				workspaceMetadataProbeFocusedTaskWorkspaceId && workspaceMetadataProbeFocusedTaskId
					? {
							workspaceId: workspaceMetadataProbeFocusedTaskWorkspaceId,
							taskId: workspaceMetadataProbeFocusedTaskId,
						}
					: null,
		});
	}, [workspaceMetadataProbeFocusedTaskId, workspaceMetadataProbeFocusedTaskWorkspaceId]);
	// 范围切换快捷键与顶栏 All projects 按钮：Board Scope ⇄ 焦点任务所属的项目（看板页没有焦点任务时是当前项目）。
	const handleToggleBetweenBoardScopeAndFocusedTaskProjectScope = useCallback(() => {
		if (!isBoardScopeAllProjectsSelected) {
			selectBoardScopeAllProjects();
			return;
		}
		const projectIdToNarrowTo =
			boardScopeFocusViewFocusedTaskProjectId ?? navigationCurrentProjectId ?? currentProjectId;
		if (!projectIdToNarrowTo) {
			return;
		}
		handleSelectProjectNarrowingToSingleProjectScope(projectIdToNarrowTo);
	}, [
		boardScopeFocusViewFocusedTaskProjectId,
		currentProjectId,
		handleSelectProjectNarrowingToSingleProjectScope,
		isBoardScopeAllProjectsSelected,
		navigationCurrentProjectId,
		selectBoardScopeAllProjects,
	]);

	useProjectNumericSlotGroupHotkeys({
		projects,
		currentProjectId,
		isBoardScopeAllProjectsSelected,
		numericSlotGroupAssignments,
		onSelectProject: handleSelectProjectNarrowingToSingleProjectScope,
		onAssignProjectToNumericSlotGroupNumber: assignProjectToNumericSlotGroupNumber,
	});

	useEffect(() => {
		if (!pendingEditedTaskCardAgentSessionStart) {
			return;
		}
		const selection = findCardSelection(board, pendingEditedTaskCardAgentSessionStart.taskId);
		if (!selection || selection.column.id !== "backlog") {
			return;
		}
		if (
			pendingEditedTaskCardAgentSessionStart.expectedTaskIncarnationCreatedAtEpochMs !== undefined &&
			selection.card.createdAt !== pendingEditedTaskCardAgentSessionStart.expectedTaskIncarnationCreatedAtEpochMs
		) {
			setPendingEditedTaskCardAgentSessionStart(null);
			showAppToast({ intent: "warning", message: "编辑的任务已被删除并重建，未启动同 ID 的新任务。" });
			return;
		}
		handleStartTaskFromBoard(pendingEditedTaskCardAgentSessionStart.taskId);
		setPendingEditedTaskCardAgentSessionStart(null);
	}, [board, handleStartTaskFromBoard, pendingEditedTaskCardAgentSessionStart]);

	const detailSession = selectedCard
		? (resolveMainTaskConversationSessionSummary(selectedCard.card, sessions) ??
			createIdleTaskSession(selectedCard.card.mainTaskConversationSessionId ?? selectedCard.card.id))
		: null;
	const detailTerminalSummary = detailTerminalTaskId ? (sessions[detailTerminalTaskId] ?? null) : null;
	const detailTerminalSubtitle = useMemo(() => {
		if (!selectedCard) {
			return null;
		}
		return (
			getTaskWorkspaceInfo(selectedCard.card.id, selectedCard.card.baseRef)?.path ??
			getTaskWorkspaceSnapshot(selectedCard.card.id)?.path ??
			null
		);
	}, [selectedCard]);

	const runtimeHint = useMemo(() => {
		return getTaskAgentNavbarHint(runtimeProjectConfig, {
			shouldUseNavigationPath,
		});
	}, [runtimeProjectConfig, shouldUseNavigationPath]);

	const activeWorkspacePath = selectedCard
		? (getTaskWorkspaceInfo(selectedCard.card.id, selectedCard.card.baseRef)?.path ??
			getTaskWorkspaceSnapshot(selectedCard.card.id)?.path ??
			workspacePath ??
			undefined)
		: shouldUseNavigationPath
			? (navigationProjectPath ?? undefined)
			: (workspacePath ?? undefined);

	const activeWorkspaceHint = useMemo(() => {
		if (!selectedCard) {
			return undefined;
		}
		const activeSelectedTaskWorkspaceInfo = getTaskWorkspaceInfo(selectedCard.card.id, selectedCard.card.baseRef);
		if (!activeSelectedTaskWorkspaceInfo) {
			return undefined;
		}
		if (!activeSelectedTaskWorkspaceInfo.exists) {
			return selectedCard.column.id === "trash" ? "Task worktree deleted" : "Task worktree not created yet";
		}
		return undefined;
	}, [selectedCard]);

	const handleToggleSidebar = useCallback(() => {
		sidebarLayout.setSidebarCollapsed(!sidebarLayout.isCollapsed);
	}, [sidebarLayout]);

	const navbarWorkspacePath = hasNoProjects ? undefined : activeWorkspacePath;
	const navbarWorkspaceHint = hasNoProjects ? undefined : activeWorkspaceHint;
	const navbarRuntimeHint = hasNoProjects ? undefined : runtimeHint;
	const shouldHideProjectDependentTopBarActions =
		isCurrentProjectBlockingUnavailable ||
		// 跨项目打开在途：屏幕上是过渡外壳，顶栏不该还挂着上一个任务的工作区路径、提示和运行动作。
		pendingCrossProjectTaskOpen?.originatedFromFocusView === true ||
		(!selectedCard && (isProjectSwitching || isAwaitingWorkspaceSnapshot || isWorkspaceMetadataPending));

	// 顶栏最左侧的项目快速切换器。用 displayedProjects 而非 projects：前者把当前项目的 taskCounts
	// 换成了本地 board 的实时计数，切换器里的数字才与主看板一致。
	const topBarProjectSwitcherState = useMemo<TopBarProjectSwitcherState>(
		() => ({
			projects: displayedProjects,
			currentProjectId,
			navigationCurrentProjectId,
			lastVisitedEpochMsByProjectId,
			numericSlotGroupNumberByProjectId,
			isProjectListLoading,
			isProjectSwitching,
			onSelectProject: handleSelectProjectNarrowingToSingleProjectScope,
			onAddProject: handleAddProject,
			onAssignProjectToNumericSlotGroupNumber: assignProjectToNumericSlotGroupNumber,
			onClearNumericSlotGroupNumber: clearNumericSlotGroupNumber,
			selectedBoardOrSingleProjectScope,
			onSelectBoardScopeAllProjects: selectBoardScopeAllProjects,
			viewingSystemLiveRunningTaskCount: viewingSystemModel.liveRunningTaskSummary.totalCount,
		}),
		[
			selectBoardScopeAllProjects,
			selectedBoardOrSingleProjectScope,
			viewingSystemModel.liveRunningTaskSummary.totalCount,
			assignProjectToNumericSlotGroupNumber,
			clearNumericSlotGroupNumber,
			currentProjectId,
			displayedProjects,
			handleAddProject,
			handleSelectProjectNarrowingToSingleProjectScope,
			isProjectListLoading,
			isProjectSwitching,
			lastVisitedEpochMsByProjectId,
			navigationCurrentProjectId,
			numericSlotGroupNumberByProjectId,
		],
	);

	const {
		openTargetOptions,
		openTargetOptionsFootnote,
		selectedOpenTargetId,
		onSelectOpenTarget,
		onOpenWorkspace,
		canOpenWorkspace,
		isOpeningWorkspace,
	} = useOpenWorkspace({
		currentProjectId: projectRuntimeWorkspaceId,
		workspacePath: activeWorkspacePath,
		runtimeHostRemoteEditorAccessIdentity: runtimeProjectConfig?.runtimeHostRemoteEditorAccessIdentity ?? null,
	});
	const selectedTaskChatMessages = selectTaskChatMessagesForTask(selectedCard?.card.id, taskChatMessagesByTaskId);

	// 动作控制器跨首页、Focus View 与单项目看板存活，导航不会丢掉核对流程。
	const navigateToProjectBoardForVerification = useCallback(
		async (workspaceId: string) => {
			setSelectedBoardOrSingleProjectScope("single_project_scope");
			await handleNavigateToProjectBoard(workspaceId);
		},
		[handleNavigateToProjectBoard, setSelectedBoardOrSingleProjectScope],
	);
	const otherProjectTaskCardActionHandlers = useTaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher({
		projects,
		initiativeSnapshot: streamedInitiatives,
		initiativeSnapshotIsAuthoritative: hasAuthoritativeInitiativeSnapshot,
		onRequestEditBacklogTaskCardInOtherProject: handleOpenEditTaskCardInOtherProject,
		onOpenTaskInProject: handleOpenTaskInProject,
		onNavigateToProjectBoard: navigateToProjectBoardForVerification,
	});
	// 已有认领接续卡的来源卡（还没显示成已迁出的旧快照，或迁出前读到的跨项目索引）只在「已迁出」入口出现，不进
	// 普通搜索。接续卡从各项目的跨项目条目、当前项目的卡，以及统一任务视图数据源层的条目（远端成员整板投影、
	// 扩展快照，不受目录 7 天取景限制）里找。
	const viewingSystemEntriesInProjects = viewingSystemModel.entriesInProjects;
	const peerClaimEvidence = useMemo(
		() =>
			collectPeerClaimEvidenceInProjectCatalog({
				currentProjectId: isCurrentProjectBoardHydrated ? currentProjectId : null,
				currentProjectBoard: board,
				projects,
				localPersistentKanbanInstanceId,
				additionalEntriesInProjects: viewingSystemEntriesInProjects,
			}),
		[
			board,
			currentProjectId,
			isCurrentProjectBoardHydrated,
			localPersistentKanbanInstanceId,
			projects,
			viewingSystemEntriesInProjects,
		],
	);
	taskIncarnationKeysShownOnlyAsMovedOutToPeerInstanceRef.current = peerClaimEvidence.sourceKeys;
	const taskSpotlightSearch = useTaskSpotlightSearchController({
		board,
		currentProjectId,
		currentProjectName: currentProjectSummary?.name ?? null,
		isCurrentProjectBoardHydrated,
		currentProjectDefaultAgentId,
		// 会话摘要只作为「搜索之后叠加」的展示/过滤/排序素材传入。**绝不能进 documents**——
		// 它每 tick 换引用，会把语义索引反复重建（见 controller 里叠加层那一段）。
		taskSessionSummariesByTaskId: sessions,
		canOpen: !hasNoProjects,
		isBoardScopeAllProjectsSelected,
		crossProjectWorkspaceId: currentProjectId,
		crossProjectExcludeProjectIds: crossProjectTaskSearchExcludeProjectIds,
		onOpenTaskInProject: handleOpenTaskInProject,
		projects,
		entriesInProjects: viewingSystemEntriesInProjects,
		localPersistentKanbanInstanceId,
		peerClaimEvidence,
	});
	// 其他项目（含其他设备）的卡：与卡上的 Start 按钮同一条按卡命令，由所属项目执行。
	const startOtherProjectBacklogTaskCardFromBatchSelection = useCallback(
		(workspaceId: string, taskId: string, expectedTaskIncarnationCreatedAtEpochMs: number) => {
			void (async () => {
				// 列表条目可能比所属项目旧：确认期间这张卡可能已被搁置、移走或进入迁移围栏，而单卡启动会解除 Backlog
				// 卡的搁置。启动前读一次所属项目里的卡复核（服务端没有「搁置则拒绝」的启动条件，窗口只能缩到一次往返）。
				try {
					const read = await readTaskCardWithBoardColumnInWorkspace(
						workspaceId,
						taskId,
						expectedTaskIncarnationCreatedAtEpochMs,
					);
					if (
						read.taskCardLookupOutcome !== "task_card_found_on_workspace_board" ||
						read.taskCardSnapshot.boardColumnIdContainingTaskCard !== "backlog" ||
						read.taskCardSnapshot.taskCard.createdAt !== expectedTaskIncarnationCreatedAtEpochMs ||
						!isTaskCardMainSessionNeverSuccessfullyLaunched(
							read.taskCardSnapshot.taskCard,
							read.taskCardSnapshot.taskSessionSummaryLiveInRuntimeProcessMemory,
						) ||
						!isTaskCardMainSessionNeverSuccessfullyLaunched(
							read.taskCardSnapshot.taskCard,
							read.taskCardSnapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile,
						) ||
						isTaskCardDisplayedOutsideItsStage(read.taskCardSnapshot.taskCard) ||
						isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(read.taskCardSnapshot.taskCard)
					) {
						showAppToast({ intent: "warning", message: "有任务已启动、搁置、移走或正在迁移，未发起。" });
						return;
					}
				} catch (error) {
					notifyError(`Could not start the task: ${error instanceof Error ? error.message : String(error)}`);
					return;
				}
				const result = await startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime({
					workspaceId,
					taskId,
					expectedTaskIncarnationCreatedAtEpochMs,
					agentTerminalGeometryForTaskSessionSpawn: resolveAgentTerminalGeometryForTaskSessionSpawn(taskId),
				});
				if (result.taskCardActionCommandExecutionOutcome === "command_failed") {
					notifyError(`Could not start the task: ${result.commandFailureMessage}`);
				}
			})();
		},
		[],
	);
	// 多选发起（9256f 第二轮，移植到统一任务视图）：在 Backlog 行上勾选几张卡一同发起；范围内可跨项目、跨设备，
	// 各卡由所属项目启动。
	const backlogTaskCardBatchStartSelection = useBacklogTaskCardBatchStartSelectionState({
		isEnabled: !isRuntimeDisconnected,
		// 范围身份不随成员可用性变化：无关设备上下线不清空勾选（不再可选的卡由选择状态自己剔除）。
		selectionScopeKey: viewingSystemModel.scopeIdentity,
		sections: viewingSystemModel.sections,
		projects,
		currentProjectId,
		startCurrentProjectBacklogTasks: handleStartBacklogTaskCardsOfSelectedIncarnations,
		startOtherProjectBacklogTask: startOtherProjectBacklogTaskCardFromBatchSelection,
	});
	// 当前项目的行展开成完整卡片时与 Focus View 同数据、同动作（带 overlay 的 board、推流 session、当前项目的卡片动作）。
	// 单点组装，经宿主 context 给首页与 Focus View 共用。
	const currentProjectTaskCardsForViewingSystemRowExpansion =
		useCurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansionOnBoardScopeHomePage({
			isDisplayedBoardHydratedForCurrentProject:
				projectRuntimeWorkspaceId !== null && projectIdOwningHydratedBoard === projectRuntimeWorkspaceId,
			currentProjectDisplayedBoard: displayedBoard,
			currentProjectTaskSessions: sessions,
			currentProjectWorkspacePath: workspacePath ?? null,
			resolveTaskWorkspaceAbsoluteDirectoryPath,
			onStartTask: isCurrentPeerProjectWriteDisabled ? undefined : handleStartTaskFromBoard,
			onMoveToTrashTask: isCurrentPeerProjectWriteDisabled ? undefined : handleMoveReviewCardToTrash,
			onMoveToValidationTask: isCurrentPeerProjectWriteDisabled ? undefined : handleMoveCardToValidation,
			onMoveToReviewTask: isCurrentPeerProjectWriteDisabled ? undefined : handleMoveCardToReview,
			onRestoreFromTrashTask: isCurrentPeerProjectWriteDisabled ? undefined : handleRestoreTaskFromTrash,
			onDeleteTask: isCurrentPeerProjectWriteDisabled ? undefined : handleOpenDeleteTask,
			onSaveTitle: isCurrentPeerProjectWriteDisabled ? undefined : handleSaveTaskTitle,
			onEditTask: isCurrentPeerProjectWriteDisabled ? undefined : handleOpenEditTask,
			onRequestPinToTaskPinboard: isCurrentPeerProjectWriteDisabled ? undefined : handleRequestPinTaskToTaskPinboard,
			onUnpinFromTaskPinboard: isCurrentPeerProjectWriteDisabled ? undefined : handleUnpinTaskFromTaskPinboard,
			initiatives: initiativeModel.initiatives,
			onSetTaskInitiative:
				currentProjectBelongsToAnotherKanbanInstance || isCurrentPeerProjectWriteDisabled
					? undefined
					: handleSetTaskInitiative,
			onSetTaskShelvingState: isCurrentPeerProjectWriteDisabled ? undefined : handleSetTaskShelvingState,
			moveToTrashLoadingById,
			moveToReviewLoadingById,
		});
	// 统一任务视图各呈现面的宿主数据与动作。
	// defaultAgentId 传本机默认 Agent 供本机项目卡片兜底；远端项目卡片在展开组件里按所属设备的 defaultAgentId 独立解析。
	const {
		crossProjectRecentlyActiveTaskSwitcherHost,
		isFocusViewCrossProjectTaskOpenInTransit,
		crossProjectTaskOpenInTransitTarget,
	} = useCrossProjectRecentlyActiveTaskSwitcherHost({
		defaultAgentId: runtimeProjectConfig?.selectedAgentId ?? null,
		otherProjectTaskCardActionHandlers,
		viewingSystemModel,
		currentProjectTaskCardsForRowExpansion: currentProjectTaskCardsForViewingSystemRowExpansion,
		projects,
		notificationLogByWorkspaceId,
		peerUnreadHandoffTaskIdsByWorkspaceId: effectivePeerUnreadHandoffTaskIdsByWorkspaceId,
		currentProjectId,
		isBoardScopeAllProjectsSelected,
		selectedCardTaskId,
		pendingCrossProjectTaskOpen,
		onOpenTaskInProject: handleOpenTaskInProject,
		onOpenBacklogTaskEditorInProject: handleOpenBacklogTaskEditorInProject,
		onRequestCreateTaskInBoardScope: handleOpenCreateTaskInCurrentScope,
		onRequestPinCurrentProjectTaskToTaskPinboard: handleRequestPinTaskToTaskPinboard,
		onUnpinCurrentProjectTaskFromTaskPinboard: handleUnpinTaskFromTaskPinboard,
		onEditCurrentProjectTaskPinboardPinReason: handleRequestEditTaskPinboardPinReason,
		onOpenRelationsVisualizationForTask: (task) =>
			expandedForegroundView?.open({ ...task, viewKind: "task_relations" }),
		onRequestCreateRelatedTask: handleRequestCreateRelatedTask,
	});
	useViewingSystemFocusViewAdjacentTaskKeyboardNavigation({
		host: crossProjectRecentlyActiveTaskSwitcherHost,
		isFocusViewActive:
			!isRuntimeDisconnected &&
			(selectedTaskId !== null || pendingCrossProjectTaskOpen?.originatedFromFocusView === true),
	});
	// Focus View 的外观（顶栏详情模式、隐藏首页布局与左侧项目栏、看板不挂载）在跨项目打开在途期间保持不变——
	// 否则一次跨项目打开会画出「旧详情 → 首页 / 看板 → 外壳 → 新详情」四个全屏状态。
	const isFocusViewChromeShown =
		!isTaskLoadFailureShown &&
		(selectedCard !== null || isFocusViewCrossProjectTaskOpenInTransit || taskLookupWorkbench.isOpen);
	const canToggleFocusViewTaskSidebars = selectedCard !== null || isFocusViewCrossProjectTaskOpenInTransit;
	const handleToggleCurrentPageLeftSidebar = useCallback(() => {
		if (isMobile) {
			handleToggleSidebar();
		} else if (isFocusViewChromeShown) {
			sidebarVisibility.setFocusViewTaskListSidebarHidden(
				isFocusViewDiffExpanded && !taskLookupWorkbench.isOpen
					? false
					: !sidebarVisibility.isFocusViewTaskListSidebarHidden,
			);
			setIsFocusViewDiffExpanded(false);
		} else {
			sidebarVisibility.setHomeProjectSidebarHidden(!sidebarVisibility.isHomeProjectSidebarHidden);
		}
	}, [
		isMobile,
		isFocusViewChromeShown,
		isFocusViewDiffExpanded,
		taskLookupWorkbench.isOpen,
		handleToggleSidebar,
		sidebarVisibility,
	]);
	const handleToggleFocusViewWorkbenchSidebar = useCallback(() => {
		sidebarVisibility.setFocusViewWorkbenchSidebarHidden(!sidebarVisibility.isFocusViewWorkbenchSidebarHidden);
		setIsFocusViewDiffExpanded(false);
	}, [sidebarVisibility]);
	useEffect(() => {
		if (!isFocusViewChromeShown) setIsFocusViewDiffExpanded(false);
	}, [isFocusViewChromeShown]);

	// 远端项目不支持用户本地 shell 终端（startShellSession 永远不对其他实例开放），顶栏按钮与 Cmd/Ctrl+J 均禁用。
	const canToggleBottomShellTerminal =
		!hasNoProjects &&
		!taskLookupWorkbench.isOpen &&
		!isCurrentProjectRuntimeUnavailable &&
		!isFocusViewCrossProjectTaskOpenInTransit &&
		!currentProjectBelongsToAnotherKanbanInstance;
	useAppHotkeys({
		selectedCard,
		handleToggleCurrentPageLeftSidebar:
			(isMobile && isFocusViewChromeShown) || (isFocusViewChromeShown && !canToggleFocusViewTaskSidebars)
				? null
				: handleToggleCurrentPageLeftSidebar,
		handleToggleFocusViewWorkbenchSidebar:
			!isMobile && canToggleFocusViewTaskSidebars ? handleToggleFocusViewWorkbenchSidebar : null,
		isDetailTerminalOpen,
		isHomeTerminalOpen: showHomeBottomTerminal,
		isHomeGitHistoryOpen: !selectedCard && isGitHistoryOpen,
		// Board Scope 下 c 打开带目标项目字段的建卡框（以前会悄悄建到当前项目）。
		canUseCreateTaskShortcut:
			!hasNoProjects && (projectRuntimeWorkspaceId !== null || isBoardScopeAllProjectsSelected),
		canUseTaskSpotlightSearch: taskSpotlightSearch.canOpen,
		handleToggleDetailTerminal: canToggleBottomShellTerminal ? handleToggleDetailTerminal : () => {},
		handleToggleHomeTerminal: canToggleBottomShellTerminal ? handleToggleHomeTerminal : () => {},
		handleToggleExpandDetailTerminal,
		handleToggleExpandHomeTerminal: handleToggleExpandHomeTerminal,
		handleOpenCreateTask: handleOpenCreateTaskInCurrentScope,
		handleToggleTaskSpotlightSearch: taskSpotlightSearch.toggle,
		handleOpenSettings,
		handleToggleGitHistory,
		handleCloseGitHistory,
		handleToggleBetweenBoardScopeAndFocusedTaskProjectScope: hasNoProjects
			? null
			: handleToggleBetweenBoardScopeAndFocusedTaskProjectScope,
	});
	// 详情页（含 agent 终端）真正渲染的那张卡：在途期间不渲染；board 装的还不是当前项目的数据时也不渲染——
	// 快照到达那一帧 currentProjectId 已是新项目、board 仍是旧项目的，拿旧卡配新 workspaceId 挂终端会在新项目里
	// 给同号任务建出一个幽灵终端，还可能把终端 LRU 里新项目已停放的热终端挤出去。
	// 顶栏「返回」：在途期间先丢掉在途态（导航照常落到目标项目、显示它的看板），再关详情。
	const handleBackFromFocusView = useCallback(() => {
		cancelVisitedTaskHistoryNavigationRef.current();
		dismissPendingCrossProjectTaskOpen();
		handleBack();
	}, [dismissPendingCrossProjectTaskOpen, handleBack]);
	const selectedCardRenderedInFocusView =
		!isFocusViewCrossProjectTaskOpenInTransit && projectIdOwningHydratedBoard === projectRuntimeWorkspaceId
			? selectedCard
			: null;
	const mobileFocusViewControls = useMobileFocusViewCollapsibleControls({
		enabled: selectedCardRenderedInFocusView !== null,
		focusedTaskIdentity: JSON.stringify([currentProjectId, selectedCardRenderedInFocusView?.card.id ?? null]),
		isDocumentVisible: boardActive && isDocumentVisible,
	});
	const latestSelectedTaskChatMessage = selectLatestTaskChatMessageForTask(
		selectedCard?.card.id,
		latestTaskChatMessage,
	);

	useEffect(() => {
		const openAnalysisSettings = () => {
			setIsSettingsOpen(true);
		};
		window.addEventListener("kanban-open-task-analysis-settings", openAnalysisSettings);
		return () => window.removeEventListener("kanban-open-task-analysis-settings", openAnalysisSettings);
	}, []);

	const handleCreateDialogOpenChange = useCallback(
		(open: boolean) => {
			if (!open) {
				if (editingTaskId) {
					handleCancelEditTask();
				} else {
					handleCancelCreateTask();
				}
			}
		},
		[editingTaskId, handleCancelCreateTask, handleCancelEditTask],
	);

	const renderedApplicationView = (
		<>
			<div
				ref={mobileFocusViewControls.focusViewRootRef}
				style={{ height: mobileFocusViewControls.visibleViewportHeightPx }}
				className="flex h-[100svh] min-w-0 overflow-hidden"
			>
				{!isFocusViewChromeShown ? (
					<ProjectNavigationPanel
						projects={displayedProjects}
						isLoadingProjects={isProjectListLoading}
						currentProjectId={navigationCurrentProjectId}
						permanentlyDeletingProjectId={permanentlyDeletingProjectId}
						onSelectProject={(projectId) => {
							handleSelectProjectNarrowingToSingleProjectScope(projectId);
						}}
						onGetPermanentDeletionPreview={handleGetPermanentDeletionPreview}
						onPermanentlyDeleteProjectData={handlePermanentlyDeleteProjectData}
						onAddProject={() => {
							void handleAddProject();
						}}
						sidebarWidth={sidebarLayout.sidebarWidth}
						setExpandedSidebarWidth={sidebarLayout.setExpandedSidebarWidth}
						isCollapsed={sidebarLayout.isCollapsed}
						isDesktopSidebarHidden={sidebarVisibility.isHomeProjectSidebarHidden}
						desktopSidebarVisibilityButton={
							!isMobile ? (
								<DesktopSidebarVisibilityButton
									side="left"
									label="项目栏"
									isHidden={false}
									onToggle={handleToggleCurrentPageLeftSidebar}
								/>
							) : undefined
						}
						setSidebarCollapsed={sidebarLayout.setSidebarCollapsed}
					/>
				) : null}
				<div className="flex flex-col flex-1 min-w-0 overflow-hidden">
					<div
						hidden={mobileFocusViewControls.isEnabled && !mobileFocusViewControls.upperNavigationAndToolsExpanded}
						className="shrink-0"
						data-mobile-focus-view-global-navigation=""
						data-mobile-focus-view-collapsible-region=""
					>
						<TopBar
							workspaceId={projectRuntimeWorkspaceId}
							localDeploymentStatus={<LocalDeploymentStatus projects={projects} />}
							dailyWorkProgressSummaryControl={
								<DailyWorkProgressSummaryButton progress={dailyWorkProgressStatistics} />
							}
							onOpenPermanentlyDeletedTaskHistory={
								!isFocusViewChromeShown || mobileFocusViewControls.isEnabled
									? openPermanentlyDeletedTaskHistory
									: undefined
							}
							onToggleSidebar={!isFocusViewChromeShown ? handleToggleSidebar : undefined}
							projectSwitcher={topBarProjectSwitcherState}
							taskNavigationControls={
								<>
									<VisitedTaskNavigationControls controller={visitedTaskNavigation} />
									<RecentlyCreatedTaskMenu
										entriesInProjects={viewingSystemEntriesInProjects}
										projects={projects}
										movedOutSourceKeys={peerClaimEvidence.sourceKeys}
										currentBoard={
											isCurrentProjectBoardHydrated && projectRuntimeWorkspaceId
												? { workspaceId: projectRuntimeWorkspaceId, board: displayedBoard, sessions }
												: undefined
										}
										onOpenTaskInProject={(...args) => {
											if (taskLookupWorkbench.isOpen) taskLookupWorkbench.close();
											handleCloseGitHistory();
											handleOpenTaskInProject(...args);
										}}
									/>
								</>
							}
							onOpenTaskSpotlightSearch={taskSpotlightSearch.canOpen ? taskSpotlightSearch.open : undefined}
							onToggleTaskLookupWorkbench={
								!hasNoProjects
									? () => {
											if (taskLookupWorkbench.isOpen) taskLookupWorkbench.close();
											else taskLookupWorkbench.open();
										}
									: undefined
							}
							isTaskLookupWorkbenchOpen={taskLookupWorkbench.isOpen}
							onToggleBetweenBoardScopeAllProjectsAndSingleProjectScope={
								!isFocusViewChromeShown && !hasNoProjects && !isCurrentProjectRuntimeUnavailable
									? handleToggleBetweenBoardScopeAndFocusedTaskProjectScope
									: undefined
							}
							isBoardScopeAllProjectsSelected={isBoardScopeAllProjectsSelected}
							onBack={
								taskLookupWorkbench.isOpen
									? taskLookupWorkbench.close
									: isFocusViewChromeShown
										? handleBackFromFocusView
										: undefined
							}
							workspacePath={isFocusViewCrossProjectTaskOpenInTransit ? undefined : navbarWorkspacePath}
							isWorkspacePathLoading={shouldShowProjectLoadingState}
							workspaceHint={navbarWorkspaceHint}
							runtimeHint={navbarRuntimeHint}
							selectedTaskId={selectedCardRenderedInFocusView?.card.id ?? null}
							selectedTaskBaseRef={selectedCardRenderedInFocusView?.card.baseRef ?? null}
							showHomeGitSummary={
								!hasNoProjects && !isFocusViewChromeShown && !isCurrentProjectRuntimeUnavailable
							}
							runningGitAction={
								isFocusViewChromeShown || hasNoProjects || isCurrentProjectRuntimeUnavailable
									? null
									: runningGitAction
							}
							onGitFetch={
								isFocusViewChromeShown || isCurrentProjectRuntimeUnavailable
									? undefined
									: () => {
											void runGitAction("fetch");
										}
							}
							onGitPull={
								isFocusViewChromeShown || isCurrentProjectRuntimeUnavailable
									? undefined
									: () => {
											void runGitAction("pull");
										}
							}
							onGitPush={
								isFocusViewChromeShown || isCurrentProjectRuntimeUnavailable
									? undefined
									: () => {
											void runGitAction("push");
										}
							}
							onToggleTerminal={
								!canToggleBottomShellTerminal
									? undefined
									: selectedCard
										? handleToggleDetailTerminal
										: handleToggleHomeTerminal
							}
							isTerminalOpen={
								isFocusViewCrossProjectTaskOpenInTransit
									? false
									: selectedCard
										? isDetailTerminalOpen
										: showHomeBottomTerminal
							}
							isTerminalLoading={
								isFocusViewCrossProjectTaskOpenInTransit
									? false
									: selectedCard
										? isDetailTerminalStarting
										: isHomeTerminalStarting
							}
							onOpenSettings={handleOpenSettings}
							showDebugButton={debugModeEnabled}
							onOpenDebugDialog={debugModeEnabled ? handleOpenDebugDialog : undefined}
							shortcuts={shortcuts}
							selectedShortcutLabel={selectedShortcutLabel}
							onSelectShortcutLabel={handleSelectShortcutLabel}
							runningShortcutStage={runningShortcutStage}
							onRunShortcut={handleRunShortcut}
							onCreateFirstShortcut={projectRuntimeWorkspaceId ? handleCreateShortcut : undefined}
							openTargetOptions={openTargetOptions}
							openTargetOptionsFootnote={openTargetOptionsFootnote}
							selectedOpenTargetId={selectedOpenTargetId}
							onSelectOpenTarget={onSelectOpenTarget}
							onOpenWorkspace={onOpenWorkspace}
							canOpenWorkspace={canOpenWorkspace}
							isOpeningWorkspace={isOpeningWorkspace}
							onToggleGitHistory={
								hasNoProjects || isCurrentProjectRuntimeUnavailable || taskLookupWorkbench.isOpen
									? undefined
									: handleToggleGitHistory
							}
							isGitHistoryOpen={isGitHistoryOpen}
							onToggleFindings={
								!isFocusViewChromeShown &&
								!hasNoProjects &&
								!isCurrentProjectRuntimeUnavailable &&
								!isCurrentProjectRemoteByIdentity
									? handleToggleFindings
									: undefined
							}
							isFindingsOpen={isFindingsOpen}
							onOpenTaskFiles={
								selectedCardRenderedInFocusView &&
								detailSession &&
								!taskLookupWorkbench.isOpen &&
								!viewingSystemModel.topicMap?.open &&
								!expandedForegroundView?.target
									? () => {
											setIsTaskChangesSidebarOpen(false);
											setIsFocusViewDiffExpanded(false);
											setTaskFilesRequest({
												identity: JSON.stringify([
													currentProjectId,
													selectedCardRenderedInFocusView.card.id,
													selectedCardRenderedInFocusView.card.createdAt,
												]),
											});
										}
									: undefined
							}
							onToggleTaskChangesSidebar={
								selectedCardRenderedInFocusView && !taskLookupWorkbench.isOpen
									? () => setIsTaskChangesSidebarOpen((open) => !open)
									: undefined
							}
							isTaskChangesSidebarOpen={selectedCardRenderedInFocusView ? isTaskChangesSidebarOpen : false}
							hideProjectDependentActions={shouldHideProjectDependentTopBarActions || taskLookupWorkbench.isOpen}
							connectionRetrySessions={connectionRetrySessions}
							onContinueConnectionRetrySessions={handleContinueConnectionRetrySessions}
							onDismissConnectionRetrySessions={handleDismissConnectionRetrySessions}
							notificationCenter={
								<NotificationCenter
									projects={isRuntimeDisconnected || initialSnapshotRecoveryFailed ? [] : projects}
									panelGroups={notificationCenter.panelGroups}
									onLoadMorePanelGroups={notificationCenter.loadMorePanelGroups}
									hasMorePanelGroups={notificationCenter.hasMorePanelGroups}
									archiveReadError={notificationCenter.archiveReadError}
									allGroups={notificationCenter.allGroups}
									allEntriesSortedByTriggeredAtDescending={
										notificationCenter.allEntriesSortedByTriggeredAtDescending
									}
									unreadCount={notificationCenter.unreadCount}
									onFocusTask={focusNotificationTask}
									onMarkGroupVisited={handleMarkTaskNotificationsVisited}
									onMarkAllPanelGroupsVisited={notificationCenter.markAllPanelGroupsVisited}
									onMarkAllHistoryGroupsVisited={notificationCenter.markAllHistoryGroupsVisited}
									onClearAll={notificationCenter.clearAll}
								/>
							}
							postDeployVerificationPendingCount={postDeployVerificationPendingCount}
							onOpenPostDeployVerification={handleOpenPostDeployVerification}
							devicePaceControl={
								<DevicePaceIndicator controller={peerKanbanInstanceManagement} isMobile={isMobile} />
							}
							peerInstanceStatusControl={
								<TopBarPeerKanbanInstanceStatusControl
									controller={peerKanbanInstanceManagement}
									isMobile={isMobile}
								/>
							}
							bugReportTriggerButton={
								<BugReportTriggerButton
									projects={projects}
									currentProjectId={currentProjectId}
									activeView={selectedTaskId ? `task:${selectedTaskId}` : "board"}
								/>
							}
						/>
					</div>
					<MainlineTestTrainWarningBanner projects={projects} currentProjectId={currentProjectId} />
					{showBoardConnectionStatus ? (
						<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-surface-2 px-3 py-2 text-sm text-text-primary">
							<span role="status" className="min-w-0 truncate" title={streamServerError ?? undefined}>
								{boardConnectionStatus}
								{streamServerError ? `（${streamServerError}）` : null}
							</span>
							<Button
								size="sm"
								onClick={streamError !== null ? recheckProjectAvailability : refreshWorkspaceState}
							>
								重试
							</Button>
						</div>
					) : null}
					{!showBoardConnectionStatus &&
					shouldRetainHydratedPeerProjectInPlace &&
					currentUnavailableProject?.owningPeerKanbanInstance ? (
						<div
							role="status"
							data-testid="peer-project-temporary-disconnect-banner"
							className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-amber/40 bg-status-amber/10 px-3 py-1.5 text-xs text-text-primary"
						>
							<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
								<span>
									{currentUnavailableProject.owningPeerKanbanInstance.reachabilityFailureReasonCode ===
									"local_tunnel_port_not_listening"
										? `访问「${currentUnavailableProject.owningPeerKanbanInstance.displayName}」的本机转发端口未监听（本地隧道未启动），已保留当前画面（暂不可写入），正在自动重连…`
										: currentUnavailableProject.owningPeerKanbanInstance.reachabilityFailureReasonCode ===
												"tunnel_upstream_unreachable"
											? `访问「${currentUnavailableProject.owningPeerKanbanInstance.displayName}」的本机隧道已监听，但远端所属实例不可达，已保留当前画面（暂不可写入），正在自动重连…`
											: `与「${currentUnavailableProject.owningPeerKanbanInstance.displayName}」的连接暂时中断，已保留当前画面（暂不可写入），正在自动重连…`}
								</span>
								{currentUnavailableProject.owningPeerKanbanInstance.lastSuccessfulReadAtEpochMs ? (
									<span className="text-text-secondary">
										上次同步：
										{new Date(
											currentUnavailableProject.owningPeerKanbanInstance.lastSuccessfulReadAtEpochMs,
										).toLocaleTimeString()}
									</span>
								) : null}
							</div>
							<div className="flex shrink-0 items-center gap-1.5">
								<Button
									size="sm"
									variant="default"
									data-testid="peer-temporary-disconnect-open-management-button"
									onClick={(event) => {
										event.currentTarget.focus({ preventScroll: true });
										const peerId =
											currentUnavailableProject.owningPeerKanbanInstance?.persistentKanbanInstanceId;
										if (peerId) {
											peerKanbanInstanceManagement.openPeerDetails(peerId, {
												expandEndpoints: true,
												highlightReason: "disconnected",
											});
										}
									}}
								>
									管理连接与端点
								</Button>
								<Button size="sm" variant="default" onClick={recheckProjectAvailability}>
									立即重试
								</Button>
							</div>
						</div>
					) : null}
					<div className="relative flex flex-1 min-h-0 min-w-0 overflow-hidden">
						{!isMobile && !isFocusViewChromeShown && sidebarVisibility.isHomeProjectSidebarHidden ? (
							<DesktopSidebarVisibilityButton
								side="left"
								label="项目栏"
								isHidden
								onToggle={handleToggleCurrentPageLeftSidebar}
							/>
						) : null}
						<DailyWorkProgressExpandedRegion
							progress={dailyWorkProgressStatistics}
							onOpenTask={handleOpenTaskInProject}
						/>
						<div
							className="kb-home-layout"
							aria-hidden={isFocusViewChromeShown ? true : undefined}
							style={isFocusViewChromeShown ? { visibility: "hidden" } : undefined}
						>
							{shouldShowProjectLoadingState ? (
								<div className="flex flex-1 min-h-0 flex-col items-center justify-center gap-3 bg-surface-0 p-6">
									{isTaskLoadFailureShown ? (
										<>
											<p className="text-sm font-semibold text-text-primary" role="alert">
												任务加载失败
											</p>
											<Button onClick={recheckProjectAvailability}>重试</Button>
										</>
									) : (
										<div
											className="flex flex-col items-center gap-3 text-sm text-text-secondary"
											role="status"
										>
											<Spinner size={30} />
											正在加载任务
										</div>
									)}
								</div>
							) : hasNoProjects ? (
								<div className="flex flex-1 min-h-0 items-center justify-center bg-surface-0 p-6">
									<div className="flex flex-col items-center justify-center gap-3 text-text-tertiary">
										<FolderOpen size={48} strokeWidth={1} />
										<h3 className="text-sm font-semibold text-text-primary">No projects yet</h3>
										<p className="text-[13px] text-text-secondary">
											Add a git repository to start using Kanban.
										</p>
										<Button
											variant="primary"
											onClick={() => {
												void handleAddProject();
											}}
										>
											Add Project
										</Button>
									</div>
								</div>
							) : isCurrentProjectBlockingUnavailable && currentUnavailableProject ? (
								<UnavailableProjectRuntimeState
									project={currentUnavailableProject}
									initialTaskId={
										selectedTaskId ??
										(typeof window !== "undefined"
											? new URLSearchParams(window.location.search).get("task")
											: null)
									}
									onRecheck={recheckProjectAvailability}
									onOpenPeerKanbanInstanceManagement={peerKanbanInstanceManagement.openPeerDetails}
								/>
							) : (
								<div className="flex flex-1 flex-col min-h-0 min-w-0">
									<div className="flex flex-1 min-h-0 min-w-0">
										{/* Focus View 打开时真正卸载首页视图，而不是只让外层 `visibility: hidden`：隐藏会保留布局盒，
										    首页与 Focus View 左栏的统一任务视图会同时挂载。只卸载这一层：外层 wrapper 与底部 home
										    终端保持挂载——隐藏的 xterm 本就已暂停渲染，卸载它只会换来一次多余的重连 + 快照恢复。
										    首页各分区列的滚动位置由面板视图连续性存储补回。 */}
										{isFocusViewChromeShown ? null : isGitHistoryOpen ? (
											<GitHistoryView
												workspaceId={currentProjectId}
												gitHistory={gitHistory}
												onCheckoutBranch={(branch) => {
													void switchHomeBranch(branch);
												}}
												onDiscardWorkingChanges={() => {
													void discardHomeWorkingChanges();
												}}
												isDiscardWorkingChangesPending={isDiscardingHomeWorkingChanges}
											/>
										) : isFindingsOpen && currentProjectId && !isCurrentProjectRemoteByIdentity ? (
											<FindingsView
												workspaceId={currentProjectId}
												findings={exploratoryFindingsData.findings}
												queryPhase={exploratoryFindingsData.queryPhase}
											/>
										) : (
											<ViewingSystemHomePage
												host={crossProjectRecentlyActiveTaskSwitcherHost}
												currentProjectTaskCards={currentProjectTaskCardsForViewingSystemRowExpansion}
												defaultAgentId={runtimeProjectConfig?.selectedAgentId ?? null}
											/>
										)}
									</div>
									{showHomeBottomTerminal ? (
										<ResizableBottomPane
											minHeight={200}
											initialHeight={homeTerminalPaneHeight}
											onHeightChange={setHomeTerminalPaneHeight}
											onCollapse={collapseHomeTerminal}
											isExpanded={isHomeTerminalExpanded}
										>
											<div
												style={{
													display: "flex",
													flex: "1 1 0",
													minWidth: 0,
													paddingLeft: 12,
													paddingRight: 12,
												}}
											>
												<AgentTerminalPanel
													key={`home-shell-${homeTerminalTaskId}`}
													taskId={homeTerminalTaskId}
													workspaceId={currentProjectId}
													summary={homeTerminalSummary}
													onSummary={upsertSession}
													showSessionToolbar={false}
													autoFocus
													onClose={closeHomeTerminal}
													minimalHeaderTitle="Terminal"
													minimalHeaderSubtitle={homeTerminalSubtitle}
													panelBackgroundColor="var(--color-surface-1)"
													terminalBackgroundColor={terminalThemeColors.surfaceRaised}
													cursorColor={terminalThemeColors.textPrimary}
													onConnectionReady={markTerminalConnectionReady}
													agentCommand={agentCommand}
													onSendAgentCommand={handleSendAgentCommandToHomeTerminal}
													isExpanded={isHomeTerminalExpanded}
													onToggleExpand={handleToggleExpandHomeTerminal}
												/>
											</div>
										</ResizableBottomPane>
									) : null}
								</div>
							)}
						</div>
						{isTaskLoadFailureShown ? null : isFocusViewCrossProjectTaskOpenInTransit ? (
							<div className="absolute inset-0 flex min-h-0 min-w-0">
								<FocusViewCrossProjectTaskOpenInTransitShell
									isFocusViewTaskListSidebarHidden={sidebarVisibility.isFocusViewTaskListSidebarHidden}
									onToggleFocusViewTaskListSidebar={handleToggleCurrentPageLeftSidebar}
									host={crossProjectRecentlyActiveTaskSwitcherHost}
									targetProjectName={crossProjectTaskOpenInTransitTarget?.projectName ?? null}
									targetTaskTitle={crossProjectTaskOpenInTransitTarget?.taskTitle ?? null}
									onCancel={cancelPendingCrossProjectTaskOpenReturningToOriginTask}
								/>
							</div>
						) : taskLookupWorkbench.isOpen && (!selectedCardRenderedInFocusView || !detailSession) ? (
							<div className="absolute inset-0 flex min-h-0 min-w-0">{taskLookupWorkbenchContent}</div>
						) : selectedCardRenderedInFocusView && detailSession ? (
							<div className="absolute inset-0 flex min-h-0 min-w-0">
								<CardDetailView
									taskFilesRequest={taskFilesRequest}
									isFocusViewTaskListSidebarHidden={sidebarVisibility.isFocusViewTaskListSidebarHidden}
									onToggleFocusViewTaskListSidebar={handleToggleCurrentPageLeftSidebar}
									isFocusViewWorkbenchSidebarHidden={sidebarVisibility.isFocusViewWorkbenchSidebarHidden}
									onFocusViewWorkbenchSidebarHiddenChange={
										sidebarVisibility.setFocusViewWorkbenchSidebarHidden
									}
									isDiffExpanded={isFocusViewDiffExpanded}
									onDiffExpandedChange={setIsFocusViewDiffExpanded}
									taskLookupWorkbenchContent={
										taskLookupWorkbenchContent ??
										(viewingSystemModel.topicMap?.open ? (
											<TopicMap
												map={viewingSystemModel.topicMap}
												host={crossProjectRecentlyActiveTaskSwitcherHost}
												back="工作台"
											/>
										) : null)
									}
									onOpenPermanentlyDeletedTaskHistory={openPermanentlyDeletedTaskHistory}
									mobileFocusViewControls={mobileFocusViewControls}
									onBackToBoard={handleBackFromFocusView}
									selection={selectedCardRenderedInFocusView}
									currentProjectId={currentProjectId}
									boardScopeFocusedTaskProject={
										isBoardScopeAllProjectsSelected && !pendingCrossProjectTaskOpen && !isProjectSwitching
											? (displayedProjects.find(
													(project) => project.id === boardScopeFocusViewFocusedTaskProjectId,
												) ?? null)
											: null
									}
									onNarrowToFocusedTaskProject={handleToggleBetweenBoardScopeAndFocusedTaskProjectScope}
									taskIdsOnBoard={taskIdsOnBoard}
									workspacePath={workspacePath}
									resolveTaskWorkspaceAbsoluteDirectoryPath={resolveTaskWorkspaceAbsoluteDirectoryPath}
									selectedAgentId={currentProjectDefaultAgentId}
									runtimeConfig={runtimeProjectConfig ?? null}
									sessionSummary={detailSession}
									taskSessions={sessions}
									taskChatMessagesByTaskId={taskChatMessagesByTaskId}
									taskChatGapRevisionByTaskId={taskChatGapRevisionByTaskId}
									isRuntimeDisconnected={isRuntimeDisconnected || !hasReceivedSnapshot}
									exploratoryFindings={exploratoryFindingsData.findings}
									explorationThreadGraph={explorationThreadGraphData}
									runtimeStreamSnapshotGeneration={streamSnapshotGeneration}
									owningPeerKanbanInstance={currentProjectSummary?.owningPeerKanbanInstance ?? null}
									isPeerInstanceTemporarilyDisconnected={isCurrentPeerProjectTemporarilyDisconnected}
									onForceRecheckPeerConnection={recheckProjectAvailability}
									onOpenPeerKanbanInstanceManagement={peerKanbanInstanceManagement.openPeerDetails}
									isTaskChangesSidebarOpen={isTaskChangesSidebarOpen}
									onCreateTaskConversationSession={async (input) =>
										await createTaskConversationSession({
											task: selectedCardRenderedInFocusView.card,
											...input,
										})
									}
									onSessionSummary={upsertSession}
									onStartTask={isCurrentPeerProjectWriteDisabled ? undefined : handleStartTaskFromBoard}
									onEditTask={isCurrentPeerProjectWriteDisabled ? undefined : handleOpenEditTask}
									onSaveTaskTitle={handleSaveTaskTitle}
									onAgentCommitTask={handleAgentCommitTask}
									onAgentOpenPrTask={handleAgentOpenPrTask}
									agentCommitTaskLoadingById={agentCommitTaskLoadingById}
									agentOpenPrTaskLoadingById={agentOpenPrTaskLoadingById}
									moveToTrashLoadingById={moveToTrashLoadingById}
									onMoveReviewCardToTrash={handleMoveReviewCardToTrash}
									onMoveReviewCardToValidation={handleMoveCardToValidation}
									onMoveCardToReview={handleMoveCardToReview}
									moveToReviewLoadingById={moveToReviewLoadingById}
									onRestoreTaskFromTrash={handleRestoreTaskFromTrash}
									onStartFreshTaskSessionWithOriginalPrompt={handleStartFreshTaskSessionWithOriginalPrompt}
									onDeleteTask={handleOpenDeleteTask}
									onRequestPinToTaskPinboard={handleRequestPinTaskToTaskPinboard}
									onUnpinFromTaskPinboard={handleUnpinTaskFromTaskPinboard}
									initiatives={initiativeModel.initiatives}
									onSetTaskInitiative={handleSetTaskInitiative}
									onSetTaskShelvingState={handleSetTaskShelvingState}
									onAddReviewComments={(taskId: string, text: string) => {
										void handleAddReviewComments(taskId, text);
									}}
									onSendReviewComments={(taskId: string, text: string) => {
										void handleSendReviewComments(taskId, text);
									}}
									onSendAgentConversationChatMessage={sendTaskChatMessage}
									onCancelAgentConversationChatTurn={cancelTaskChatTurn}
									onControlNativeChatSession={(action) =>
										action === "stop"
											? stopTaskSession(selectedCardRenderedInFocusView.card.id)
											: startTaskSession(selectedCardRenderedInFocusView.card, "restart_native_chat")
									}
									onResolveTaskAgentUserDecision={resolveTaskAgentUserDecision}
									onLoadAgentConversationChatMessages={fetchTaskChatMessages}
									latestAgentConversationChatMessage={latestSelectedTaskChatMessage}
									streamedAgentConversationChatMessages={selectedTaskChatMessages}
									onMoveToTrash={handleMoveToTrash}
									isMoveToTrashLoading={
										moveToTrashLoadingById[selectedCardRenderedInFocusView.card.id] ?? false
									}
									onMoveToValidation={handleMoveSelectedCardToValidation}
									gitHistoryPanel={
										isGitHistoryOpen ? (
											<GitHistoryView workspaceId={currentProjectId} gitHistory={gitHistory} />
										) : undefined
									}
									onCloseGitHistory={handleCloseGitHistory}
									bottomTerminalOpen={isDetailTerminalOpen}
									bottomTerminalTaskId={detailTerminalTaskId}
									bottomTerminalSummary={detailTerminalSummary}
									bottomTerminalSubtitle={detailTerminalSubtitle}
									onBottomTerminalClose={closeDetailTerminal}
									onBottomTerminalCollapse={collapseDetailTerminal}
									bottomTerminalPaneHeight={detailTerminalPaneHeight}
									onBottomTerminalPaneHeightChange={setDetailTerminalPaneHeight}
									onBottomTerminalConnectionReady={markTerminalConnectionReady}
									bottomTerminalAgentCommand={agentCommand}
									onBottomTerminalSendAgentCommand={handleSendAgentCommandToDetailTerminal}
									isBottomTerminalExpanded={isDetailTerminalExpanded}
									onBottomTerminalToggleExpand={handleToggleExpandDetailTerminal}
									isDocumentVisible={boardActive && isDocumentVisible}
								/>
							</div>
						) : null}
					</div>
				</div>
				<TaskProjectAssignmentPreflightHost />
				<RuntimeSettingsDialog
					open={isSettingsOpen}
					workspaceId={settingsWorkspaceId}
					initialConfig={settingsRuntimeProjectConfig}
					initialSection={settingsInitialSection}
					openingRequestSequence={settingsOpeningRequestSequence}
					onOpenChange={(nextOpen) => {
						setIsSettingsOpen(nextOpen);
						if (!nextOpen) {
							setSettingsInitialSection(null);
						}
					}}
					onSaved={() => {
						refreshRuntimeProjectConfig();
						refreshSettingsRuntimeProjectConfig();
					}}
					onOpenPeerKanbanInstanceManagement={() => peerKanbanInstanceManagement.openManagementDialog()}
				/>
				<PeerKanbanInstanceManagementDialog controller={peerKanbanInstanceManagement} />
				<DebugDialog
					open={isDebugDialogOpen}
					onOpenChange={handleDebugDialogOpenChange}
					isResetAllStatePending={isResetAllStatePending}
					onShowStartupOnboardingDialog={handleShowStartupOnboardingDialog}
					onResetAllState={handleResetAllState}
				/>
				<TaskEditorDialog
					codexReasoningEffortOverride={
						editingTaskId ? editTaskCodexReasoningEffortOverride : newTaskCodexReasoningEffortOverride
					}
					onCodexReasoningEffortOverrideChange={
						editingTaskId ? setEditTaskCodexReasoningEffortOverride : setNewTaskCodexReasoningEffortOverride
					}
					editingTaskSnapshot={editingTaskSnapshot}
					openingRequestIdentity={taskEditorOpeningRequestIdentity}
					ompAgentSessionTransportForNewTasks={runtimeProjectConfig?.ompAgentSessionTransportForNewTasks}
					suspendedTaskEditorTitle={suspendedTaskEditorTitle}
					onResumeSuspendedTaskEditor={handleResumeSuspendedTaskEditor}
					open={
						!projects.some(
							(project) =>
								project.id === taskEditorSessionWorkspaceId && project.availability.status === "unavailable",
						) &&
						(isInlineTaskCreateOpen || editingTaskId !== null)
					}
					onOpenChange={handleCreateDialogOpenChange}
					taskEditorMode={editingTaskId ? "edit" : "create"}
					creatingTaskName={newTaskName}
					taskSubtitle={editingTaskId ? editTaskSubtitle : newTaskSubtitle}
					onTaskSubtitleChange={editingTaskId ? setEditTaskSubtitle : setNewTaskSubtitle}
					onCreatingTaskNameChange={setNewTaskName}
					editorSessionWorkspaceId={taskEditorSessionWorkspaceId}
					editingTaskName={editTaskName}
					onEditingTaskNameChange={setEditTaskName}
					editingTaskId={editingTaskId}
					editTaskFormSeededFromSavedDraftAt={editTaskFormSeededFromSavedDraftAt}
					onRevertEditTaskFormToSavedTaskContent={handleRevertEditTaskFormToSavedTaskContent}
					onAdoptPromotedTaskEditDraft={handleAdoptPromotedTaskEditDraft}
					prompt={editingTaskId ? editTaskPrompt : newTaskPrompt}
					onPromptChange={editingTaskId ? setEditTaskPrompt : setNewTaskPrompt}
					images={editingTaskId ? editTaskImages : newTaskImages}
					onImagesChange={editingTaskId ? setEditTaskImages : setNewTaskImages}
					onOpenCreatedTaskWithRelations={handleOpenTaskAgentStartupDetail}
					onTaskCreationCardPersisted={handleTaskEditorCreationCardPersisted}
					onCreate={editingTaskId ? handleSaveEditedTask : handleCreateTask}
					onCreateAndStart={
						editingTaskId
							? (options) => {
									// options 必须原样转交：里面携带对话框本地草稿的 promptOverride，
									// 丢掉它会让「保存并启动」写回上一次上抛的旧文本。
									handleSaveAndStartEditedTask(options);
									return editingTaskId;
								}
							: taskCreationTargetOtherProjectWorkspaceId
								? handleCreateAndStartTaskInOtherProject
								: handleCreateAndStartTask
					}
					onCreateStartAndOpen={
						editingTaskId
							? () => editingTaskId
							: taskCreationTargetOtherProjectWorkspaceId
								? handleCreateStartAndOpenTaskInOtherProject
								: handleCreateStartAndOpenTask
					}
					onCreateMultiple={handleCreateTasks}
					onCreateAndStartMultiple={
						taskCreationTargetOtherProjectWorkspaceId
							? handleCreateAndStartTasksInOtherProject
							: handleCreateAndStartTasks
					}
					startInPlanMode={editingTaskId ? editTaskStartInPlanMode : newTaskStartInPlanMode}
					onStartInPlanModeChange={editingTaskId ? setEditTaskStartInPlanMode : setNewTaskStartInPlanMode}
					taskAgentPermissionMode={editingTaskId ? editTaskAgentPermissionMode : newTaskAgentPermissionMode}
					usesNativeChat={editingTaskId ? undefined : newTaskUsesNativeChat}
					onUsesNativeChatChange={editingTaskId ? undefined : setNewTaskUsesNativeChat}
					onTaskAgentPermissionModeChange={
						editingTaskId ? setEditTaskAgentPermissionMode : setNewTaskAgentPermissionMode
					}
					taskConversationMode={editingTaskId ? editTaskConversationMode : newTaskConversationMode}
					onTaskConversationModeChange={editingTaskId ? setEditTaskConversationMode : setNewTaskConversationMode}
					startInPlanModeDisabled={
						editingTaskId ? isEditTaskStartInPlanModeDisabled : isNewTaskStartInPlanModeDisabled
					}
					// 编辑其他项目的卡（All projects 面板原地编辑）时，@file 搜索、会话起步列表、分支都按那个项目取。
					workspaceId={editingTaskId ? editTaskWorkspaceId : taskCreationTargetWorkspaceId}
					branchRef={editingTaskId ? editTaskBranchRef : newTaskBranchRef}
					branchLoad={editingTaskId ? null : creationTargetBranchLoad}
					branchOptions={
						editingTaskId ? editTaskBranchOptionsForEditTarget : createTaskBranchOptionsForCreationTarget
					}
					onBranchRefChange={editingTaskId ? setEditTaskBranchRef : setNewTaskBranchRef}
					taskCreateBaseRefRememberedForCurrentProject={
						taskCreationTargetOtherProjectWorkspaceId
							? rememberedTaskCreateBaseRefForCreationTargetOtherProject
							: rememberedTaskCreateBaseRefForCurrentProject
					}
					repositoryDefaultBranchRef={
						taskCreationTargetOtherProjectWorkspaceId
							? repositoryDefaultBranchRefOfCreationTargetOtherProject
							: (workspaceGit?.defaultBranch ?? null)
					}
					rememberedTaskCreateBaseRefDiscardedBecauseBranchNoLongerExists={
						taskCreationTargetOtherProjectWorkspaceId
							? null
							: rememberedTaskCreateBaseRefDiscardedBecauseBranchNoLongerExists
					}
					resolvedDefaultTaskCreateBaseRef={resolvedDefaultCreateTaskBranchRefForCreationTarget}
					taskCreationTargetProjectField={taskCreationTargetProjectFieldOfTaskEditorDialog}
					taskCreationDraftSeed={taskCreationDraftSeed}
					worktreeMode={editingTaskId ? editTaskWorktreeMode : newTaskWorktreeMode}
					onWorktreeModeChange={editingTaskId ? setEditTaskWorktreeMode : setNewTaskWorktreeMode}
					agentId={editingTaskId ? editTaskAgentId : newTaskAgentId}
					onAgentIdChange={editingTaskId ? setEditTaskAgentId : setNewTaskAgentId}
					terminalAgentModelOverrideSettings={
						editingTaskId ? editTaskTerminalAgentModelOverrideSettings : newTaskTerminalAgentModelOverrideSettings
					}
					onTerminalAgentModelOverrideSettingsChange={
						editingTaskId
							? setEditTaskTerminalAgentModelOverrideSettings
							: setNewTaskTerminalAgentModelOverrideSettings
					}
					taskAgentSessionInitialization={
						editingTaskId ? editTaskAgentSessionInitialization : newTaskAgentSessionInitialization
					}
					onTaskAgentSessionInitializationChange={
						editingTaskId ? setEditTaskAgentSessionInitialization : setNewTaskAgentSessionInitialization
					}
					agents={
						editingTaskId && taskEditorSessionWorkspaceId !== currentProjectId
							? undefined
							: (runtimeProjectConfig?.agents ?? [])
					}
					defaultAgentId={taskEditorDefaultAgentId}
				/>
				<DeleteTaskDialog
					task={deleteTaskTarget}
					owningPeerInstanceDisplayName={currentProjectSummary?.owningPeerKanbanInstance?.displayName ?? null}
					onCancel={handleCancelDeleteTask}
					onConfirm={handleConfirmDeleteTask}
				/>
				<TaskPinboardPinReasonDialog
					request={taskPinboardPinReasonRequest}
					onCancel={handleCancelTaskPinboardPinReason}
					onConfirm={handleConfirmTaskPinboardPinReason}
				/>
				<StartupOnboardingDialog
					open={isStartupOnboardingDialogOpen}
					onClose={handleCloseStartupOnboardingDialog}
					selectedAgentId={runtimeProjectConfig?.selectedAgentId ?? null}
					agents={runtimeProjectConfig?.agents ?? []}
					workspaceId={currentProjectId}
					onSelectAgent={handleSelectOnboardingAgent}
				/>

				<AddProjectDialog
					openingRequestSequence={addProjectOpeningRequestSequence}
					open={isAddProjectDialogOpen}
					onOpenChange={setIsAddProjectDialogOpen}
					onProjectAdded={handleAddProjectSuccess}
					currentProjectId={currentProjectId}
				/>

				<UpdateNotificationController />

				<TaskCommentBeforeMoveIntoDoneDialog
					controller={taskCommentBeforeMoveIntoDone}
					onSubmit={confirmTaskCommentBeforeMoveIntoDone}
				/>
				<SkipValidationConfirmDialog
					open={isMoveToDoneConfirmOpen}
					onCancel={cancelMoveToDone}
					onConfirm={confirmMoveToDone}
				/>
				{boardMoveIntoDoneReviewBinding && postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone ? (
					<PostDeployVerificationReviewBeforeMoveIntoDoneForWorkspace
						openingRequestIdentity={boardMoveIntoDoneReviewRequest?.openingRequestIdentity}
						key={`board-move-into-done:${postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone.dialogRequest.taskId}`}
						onOpenTaskInProject={handleOpenTaskInProject}
						taskCommentToAppendWhenMovingIntoDone={
							postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone.dialogRequest
								.taskCommentToAppendWhenMovingIntoDone
						}
						onNavigateToProjectBoard={navigateToProjectBoardForVerification}
						workspaceId={boardMoveIntoDoneReviewBinding.workspaceId}
						taskId={postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone.dialogRequest.taskId}
						board={boardMoveIntoDoneReviewBinding.board}
						verification={
							postDeployVerificationForBoardOrSingleProjectScope.postDeployVerificationWorkspaceId ===
							boardMoveIntoDoneReviewBinding.workspaceId
								? postDeployVerification
								: undefined
						}
						runtimeRejectionRevision={
							postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone.dialogRequest
								.runtimeRejectionRevision
						}
						realTaskCardRenderingInputs={{
							realTaskCardRenderingInputsBoardSourceKind: "current_project_board_hydrated_in_browser",
							currentProjectTaskSessions: sessions,
							currentProjectWorkspacePath: workspacePath ?? null,
							currentProjectTaskCardActionHandlers: {
								onMoveToTrashTask: handleMoveReviewCardToTrash,
								onStartTask: handleStartTaskFromBoard,
								onMoveToValidationTask: handleMoveCardToValidation,
								onMoveToReviewTask: handleMoveCardToReview,
								onRestoreFromTrashTask: handleRestoreTaskFromTrash,
							},
							onActivateTaskCardOpeningTaskDetail: (card) => handleCardSelect(card.id),
							defaultAgentId: currentProjectDefaultAgentId,
						}}
						onSelectTask={() =>
							setSelectedTaskId(
								postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone.dialogRequest.taskId,
							)
						}
						onNavigateToBoard={() => setSelectedTaskId(null)}
						onRequestTaskCommentBeforeMovingIntoDone={() => {
							const taskId =
								postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone.dialogRequest.taskId;
							cancelPostDeployVerificationDoneEntryClosureForBoardMoveIntoDone();
							handleMoveReviewCardToTrash(taskId, { requestTaskCommentBeforeMovingIntoDone: true });
						}}
						isSubmittingClosure={isPostDeployVerificationDoneEntryClosureForBoardMoveIntoDoneSubmitting}
						onCancel={cancelPostDeployVerificationDoneEntryClosureForBoardMoveIntoDone}
						onConfirmClosureRequestsBySelectedTaskId={
							confirmPostDeployVerificationDoneEntryClosureForBoardMoveIntoDone
						}
					/>
				) : null}

				{otherProjectTaskCardActionHandlers.otherProjectTaskCardActionConfirmationDialogs}
				<TaskSpotlightSearchDialog
					controller={taskSpotlightSearch}
					onSearchEvidence={(evidenceQuery) => {
						const projects = taskSpotlightSearch.filterSelection.selectedProjectIds;
						taskLookupWorkbench.open({
							evidenceQuery,
							workspaceIds: [...projects],
							allProjects: !projects.size && taskSpotlightSearch.includeOtherProjects,
						});
						taskSpotlightSearch.close();
					}}
					onAskTaskLookupAgent={(questionText) => {
						if (taskSpotlightSearch.isTaskLookupUnavailable) return;
						const filters = taskSpotlightSearch.filterSelection;
						taskLookupWorkbench.open({
							questionText,
							scope: {
								projectIds: filters.selectedProjectIds.size
									? [...filters.selectedProjectIds]
									: taskSpotlightSearch.includeOtherProjects
										? []
										: currentProjectId
											? [currentProjectId]
											: [],
								columnIds: [...filters.selectedStageColumnIds],
							},
						});
						taskSpotlightSearch.close();
					}}
				/>
				{permanentlyDeletedTaskHistoryScope ? (
					<PermanentlyDeletedTaskHistoryDialog
						defaultWorkspaceId={permanentlyDeletedTaskHistoryScope.workspaceId}
						currentProjectId={currentProjectId}
						projects={projects}
						onClose={() => setPermanentlyDeletedTaskHistoryScope(null)}
					/>
				) : null}
				<BacklogTaskCardBatchStartConfirmDialog
					groups={backlogTaskCardBatchStartSelection.pendingConfirmationGroups}
					onCancel={backlogTaskCardBatchStartSelection.cancelStartSelectedTaskCards}
					onConfirm={backlogTaskCardBatchStartSelection.confirmStartSelectedTaskCards}
				/>

				<AlertDialog
					open={gitActionError !== null}
					onOpenChange={(open) => {
						if (!open) {
							clearGitActionError();
						}
					}}
				>
					<AlertDialogHeader>
						<AlertDialogTitle>{gitActionErrorTitle}</AlertDialogTitle>
					</AlertDialogHeader>
					<AlertDialogBody>
						<p>{gitActionError?.message}</p>
						{gitActionError?.output ? (
							<pre className="max-h-[220px] overflow-auto rounded-md bg-surface-0 p-3 font-mono text-xs text-text-secondary whitespace-pre-wrap">
								{gitActionError.output}
							</pre>
						) : null}
					</AlertDialogBody>
					<AlertDialogFooter className="justify-end">
						<AlertDialogAction asChild>
							<Button variant="default" onClick={clearGitActionError}>
								Close
							</Button>
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialog>

				{/* 面板该读的 board 还没到（快照未读到）时不挂，免得条目全显示「已从看板删除」；换绑 workspace 时重挂，
					    丢掉上一个 workspace 的在途完成流程。 */}
				{boardShownInPostDeployVerificationPanel ? (
					<PostDeployVerificationController
						key={
							postDeployVerificationForBoardOrSingleProjectScope.postDeployVerificationWorkspaceId ??
							"no-post-deploy-verification-workspace"
						}
						verification={postDeployVerification}
						entryNavigationRequest={postDeployVerificationEntryNavigation.entryNavigationRequest}
						onEntryNavigationFinished={postDeployVerificationEntryNavigation.finishNavigation}
						board={boardShownInPostDeployVerificationPanel}
						completePostDeployVerificationMoveToDone={completePostDeployVerificationMoveToDoneForPanelBoardSource}
						onSelectTask={onSelectTaskInPostDeployVerificationPanel}
						onNavigateToBoard={() => setSelectedTaskId(null)}
						onCreateFollowUpTaskFromChecklistItems={
							handleCreateFollowUpTaskFromPostDeployVerificationChecklistItems
						}
						realTaskCardRenderingInputsForPostDeployVerificationPanelEntries={
							realTaskCardRenderingInputsForPostDeployVerificationPanelEntries
						}
						isBoardLevelDialogOpenThatMustCoverPostDeployVerificationPanel={
							taskCommentBeforeMoveIntoDone.request !== null ||
							postDeployVerificationDoneEntryClosureDialogForBoardMoveIntoDone !== null ||
							isMoveToDoneConfirmOpen ||
							deleteTaskTarget !== null ||
							taskPinboardPinReasonRequest !== null ||
							editingTaskId !== null ||
							isInlineTaskCreateOpen
						}
						postDeployVerificationWorkspaceProjectNameShownInPanelHeader={
							postDeployVerificationWorkspaceProjectNameShownInPanelHeader
						}
					/>
				) : null}
			</div>
		</>
	);
	return (
		<ProjectVisualIdentityProvider projects={projects}>
			<KanbanInstanceDeviceLabelProvider projects={projects}>
				<TaskCreationTargetLiveAvailabilityProvider projects={projects}>
					<PostDeployVerificationEntryNavigationHostProvider value={postDeployVerificationEntryNavigationHost}>
						<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider
							value={crossProjectRecentlyActiveTaskSwitcherHost}
						>
							<LayoutCustomizationsProvider
								onResetBottomTerminalLayoutCustomizations={resetBottomTerminalLayoutCustomizations}
								onResetSidebarVisibilityLayoutCustomizations={() => {
									sidebarVisibility.resetSidebarVisibilityLayoutCustomizations();
									setIsFocusViewDiffExpanded(false);
								}}
							>
								<TaskCommentsDialogProvider currentWorkspaceId={currentProjectId}>
									<IdleCompactionConfigContext.Provider value={runtimeProjectConfig?.idleContextCompaction}>
										<PeerTaskClaimDialogHostProvider>
											<BindTaskNavigationToFloatingFormWindowHost
												onHostChanged={setFloatingFormWindowHost}
											/>
											<PostDeployVerificationTaskClosureFormHost />
											<SideSessionCreationWorkbench />
											<BacklogTaskCardBatchStartSelectionProvider
												value={backlogTaskCardBatchStartSelection.contextValue}
											>
												{isRuntimeDisconnected &&
												!showBoardConnectionStatus &&
												!initialSnapshotRecoveryFailed ? (
													<RuntimeDisconnectedFallback />
												) : (
													renderedApplicationView
												)}
											</BacklogTaskCardBatchStartSelectionProvider>
										</PeerTaskClaimDialogHostProvider>
									</IdleCompactionConfigContext.Provider>
								</TaskCommentsDialogProvider>
							</LayoutCustomizationsProvider>
						</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
					</PostDeployVerificationEntryNavigationHostProvider>
				</TaskCreationTargetLiveAvailabilityProvider>
			</KanbanInstanceDeviceLabelProvider>
		</ProjectVisualIdentityProvider>
	);
}
