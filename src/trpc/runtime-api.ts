import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	buildCodexQuestionHistoryEntries,
	readCodexQuestionHistory,
} from "../agent-conversation/codex-native-question-history";
import { disabledNativeChatReason } from "../agent-conversation/native-chat-availability";
import { currentNativeChatSwitch, runWhileTransportStable } from "../agent-conversation/native-chat-switch-guard";
import { resolveVerifiedAntigravityNativeTranscriptPath } from "../agent-session-history/antigravity-native-transcript";
import {
	recoverAntigravityUserQuestionsFromKnownConversation,
	selectActiveOrLatestAntigravityUserQuestionExchange,
} from "../agent-session-history/antigravity-user-question-transcript-recovery";
import { recoverCodexUserQuestionsFromKnownConversation } from "../agent-session-history/codex-user-question-transcript-recovery";
import {
	hasOriginalBacklogTaskLaunchOccurred,
	ORIGINAL_BACKLOG_TASK_LAUNCH_UNCONFIRMED_ERROR_MESSAGE,
} from "../backlog-task-start-readiness/backlog-task-start-readiness-launch-evidence";
import {
	type BacklogTaskStartReadinessOperation,
	readBacklogTaskStartReadinessOperation,
} from "../backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { resolveRecordedCodexConversationHome } from "../codex-conversation-storage/codex-conversation-storage-home";
import { operateCodexConversationStorage } from "../codex-conversation-storage/codex-conversation-storage-runtime-operation";
import {
	assertRuntimeAgentIsNotRetired,
	CLINE_AGENT_RETIRED_EXECUTION_ERROR,
	getRuntimeAgentRetirementError,
} from "../core/agent-catalog";
import {
	advanceAgentWorkProgress,
	findCurrentAgentWorkProgress,
	preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot,
} from "../core/agent-work-progress";
import {
	type RuntimeMutateTaskDeliveryObjectivesRequest,
	type RuntimeMutateTaskDeliveryObjectivesResponse,
	type RuntimeTaskChatMessage,
	type RuntimeTaskDeliveryObjectivePhase,
	type RuntimeTaskLongRunningProgressSnapshotRequest,
	type RuntimeTaskLongRunningProgressSnapshotResponse,
	runtimeAutomaticAgentFailureContinuationActionRequestSchema,
} from "../core/api-contract";
import { isIncompatibleGitAction, LEGACY_GIT_ACTION_MESSAGE } from "../core/retired-auto-review";
import { isRetiredRvfAutomaticMessageSource } from "../core/retired-message-delivery-history";
import { runtimeAgentIdSchema } from "../core/runtime-agent-id-schema";
import { buildRuntimeUpdateTaskInputFromThreeStateTaskCardFieldValuePatch } from "../core/task-card-field-patch-resolution";
import {
	isExtractedTaskConversationSessionContext,
	isForkedTaskConversationSessionContext,
	resolveObservedTaskConversationSessionContextSourceIdentity,
	resolveRecordedTaskConversationSessionContextSource,
} from "../core/task-conversation-session-context-source";
import {
	mutateTaskDeliveryObjectivePhases,
	preservePersistedAgentNativePlanSnapshotAgainstStaleSnapshot,
} from "../core/task-long-running-progress-projection";
import { isInitialPromptHandover } from "../core/task-main-session-handover-contract";
import {
	createPendingTaskMessageInjectionRecord,
	findTaskMessageInjectionRecord,
	readTaskMessageInjectionLedger,
	recordTaskMessageTerminalDeliveryOutcome,
	withTaskMessageInjectionLedgerLock,
} from "../core/task-message-injection-ledger";
import {
	assertTaskCardAllowsExecutionUnderPeerInstanceOwnershipTransfer,
	resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock,
} from "../core/task-peer-instance-ownership-transfer-execution-gate";
import {
	KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV,
	KANBAN_TASK_INBOX_DIR_ENV,
	KANBAN_TASK_OUTBOX_DIR_ENV,
} from "../file-exchange/file-exchange-contract";
import { ensureTaskFileExchangeDirectories } from "../file-exchange/file-exchange-storage-paths";
import { reconcileAntigravityUserQuestionTranscriptForTask } from "../server/antigravity-user-question-transcript-reconciliation";
import { reconcileCodexUserQuestionTranscriptForTask } from "../server/codex-user-question-transcript-reconciliation";
import { buildTaskLongRunningProgressSnapshot } from "../server/task-long-running-progress-aggregator";
import { assertTaskMainSessionHandoverExistingTargetBinding } from "../server/task-main-session-handover-existing-target";
import {
	assertTaskMainSessionHandoverCardCanExecute,
	assertTaskMainSessionHandoverStartIsCurrent,
	isTaskMainSessionHandoverPausedByExplicitStop,
	resolveTaskMainSessionHandoverForDurableTargetResume,
} from "../server/task-main-session-handover-start-eligibility";
import {
	assertTaskSessionIsNotPendingProjectConsolidation,
	isTaskSessionPendingProjectConsolidation,
} from "../state/duplicate-project-consolidation-status";
import { resolveValidatedExtractedContextBundleDirectoryPath } from "../state/extracted-context-bundle-path-guard";

import { requestSessionOwnedBackgroundAgentExecutionCancellation } from "../state/session-owned-background-agent-executions";
import { readTaskExecutionFenceOfSession } from "../state/workspace-task-execution-fence-registries";
import { computeAssistantMessageProvenanceSha256 } from "../task-conversation-sessions/explicit-session-report";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import {
	assertTaskAllowsExecution,
	createTaskConversationSessionService,
	isTaskConversationSessionExecutionProhibitedError,
} from "../task-conversation-sessions/task-conversation-session-service";
import {
	reconcileAutomaticTaskNameBackfills,
	requestAutomaticTaskNameBackfill,
} from "../task-name-suggestion/automatic-task-name-backfill";
import { readCodexDraftStashOperationStatus } from "../terminal/codex-draft-stash-operation";
import { exitCodexNativeConversationPlanMode } from "../terminal/codex-native-conversation-plan-mode-exit";
import { readCreationAgentDefaultModel } from "../terminal/creation-agent-default-model";
import { NonRetryableAgentSessionLaunchPreparationError } from "../terminal/non-retryable-agent-session-launch-preparation-error";
import { PtyAgentProcessConfirmedNotSpawnedError } from "../terminal/pty-agent-process-confirmed-not-spawned-error";
import { ensureTaskScratchDirectory, KANBAN_TASK_SCRATCH_DIR_ENV } from "../workspace/task-scratch-directory";
import { resolveProgressRequest } from "./agent-work-progress-request";
import { clearLocalSwitch, nativeSwitchAvailability, switchLocalConversation } from "./native-chat-transport-switch";
import type { createWorkUnitRelationReadApi } from "./work-unit-relation-read-api";
// Coordinates the runtime-side TRPC handlers used by the browser.
// This is the main backend entrypoint for sessions, settings, git, and
// workspace actions, but detailed Cline, terminal, and config behavior
// should stay in focused services instead of accumulating here.

import { rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { TRPCError } from "@trpc/server";
import type { AcpTaskSessionService } from "../acp-client-session/acp-task-session-service";
import {
	buildAgentRaisedUserDecisionHistoryEntriesFromClaudeTranscripts,
	buildAgentRaisedUserDecisionHistoryEntriesFromDecisionLedger,
	collectToolUseIdsAlreadyRecordedInDecisionLedger,
	listClaudeTranscriptFilesForTaskUserDecisionHistory,
	mergeAgentRaisedUserDecisionHistoryEntries,
} from "../agent-session-history/agent-raised-user-decision-history-builder";
import { listAvailableAgentSessions } from "../agent-session-history/available-agent-session-index";
import { encodeClaudeProjectDirectoryName } from "../agent-session-history/bounded-agent-transcript-reader";
import { nativeHistoryOwnershipFingerprint } from "../agent-session-history/legacy-native-history-source";
import { salvageLatestUnansweredClaudeUserQuestionForTask } from "../agent-session-history/pending-user-decision-transcript-salvage";
import {
	probePersistedAgentTranscriptLastConversationModelIdentity,
	probePersistedAgentTranscriptModelIdentityForAgentNativeConversationSession,
	supportsPersistedAgentTranscriptLastConversationModelProbe,
} from "../agent-session-history/persisted-agent-transcript-last-conversation-model-probe";
import { getTaskConversationHistoryCacheStore } from "../agent-session-history/task-conversation-history-cache-store";
import {
	loadTaskConversationHistoryMessageBodies,
	loadTaskConversationHistoryPage,
} from "../agent-session-history/task-conversation-history-page";
import type { RuntimeConfigState } from "../config/runtime-config";
import { updateGlobalRuntimeConfig, updateRuntimeConfig } from "../config/runtime-config";
import {
	getRuntimeAgentCatalogEntry,
	getRuntimeAgentSessionTransport,
	isLocalNativeChatSession,
	isRuntimeAgentLaunchSupported,
	isRuntimeAgentSessionDrivenByAcpProtocol,
	isStructuredConversationSession,
	resolveRuntimeAgentSessionTransportFromSummary,
	usesStructuredConversationService,
} from "../core/agent-catalog";
import {
	canAgentSessionTransportBeSwitched,
	doesAgentSupportSessionTransport,
	getNativeChatTransport,
	isNativeChatTransport,
	resolveAgentSessionTransportForLaunch,
} from "../core/agent-session-transport-selection";
import type {
	InjectionLedgerTerminalDeliveryReceipt,
	PromptLibraryScope,
	RuntimeAgentId,
	RuntimeAgentNativeConversationSessionIdentity,
	RuntimeAgentSessionTransport,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeCommandRunResponse,
	RuntimePlannedHandoverRestartRequest,
	RuntimePlannedHandoverRestartResponse,
	RuntimeRunUpdateResponse,
	RuntimeStopTerminatingHostedAgentSessionsResponse,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskChatSendRequest,
	RuntimeTaskChatSendResponse,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionSummary,
	RuntimeTaskTerminalAgentModelOverrideSettings,
	RuntimeTaskWorktreeMode,
	RuntimeTerminalInputBoxStashResponse,
	RuntimeUpdateStatusResponse,
	TerminalDeliveryStatus,
} from "../core/api-contract";
import { runtimeTaskPromptDeliveryHistoryReadRequestSchema } from "../core/api-contract";
import {
	parseAgentSessionTransportSwitchRequest,
	parseAnswerAgentRaisedPendingUserDecisionRequest,
	parseCommandRunRequest,
	parseContinueConnectionRetrySessionsRequest,
	parseDismissConnectionRetrySessionsRequest,
	parseRuntimeConfigSaveRequest,
	parseShellSessionStartRequest,
	parseTaskAgentUserDecisionResolveRequest,
	parseTaskChatAbortRequest,
	parseTaskChatCancelRequest,
	parseTaskChatMessagesRequest,
	parseTaskIsParkedAwaitingDispatchedBackgroundWorkRequest,
	parseTaskParkAwaitingDispatchedBackgroundWorkRequest,
	parseTaskSessionInputRequest,
	parseTaskSessionStartRequest,
	parseTaskSessionStopRequest,
	parseTaskSessionTransitionToReviewRequest,
	parseTaskTerminalRefreshRequest,
	parseTaskUnparkAwaitingDispatchedBackgroundWorkRequest,
	parseTerminalAgentModelSelectionOptionsRequest,
} from "../core/api-validation";
import { formatDeferredHarnessGeneratedPromptsAsExplicitUserReleasedPrompt } from "../core/harness-generated-restoration-prompt";
import {
	assertNotHomeAgentSession,
	HOME_AGENT_RETIRED_EXECUTION_ERROR,
	isHomeAgentSessionId,
	isRetiredHomeAgentLaunch,
} from "../core/home-agent-session";

import {
	createPriorAgentConversationResumption,
	isPriorAgentConversationResumptionRequested,
	type ReclaimedTaskSessionDeliveryWakeCause,
	resolvePriorAgentConversationResumptionPolicy,
} from "../core/prior-agent-conversation-resumption";
import { describeHumanMessageSessionWakeFailure } from "../core/programmatic-message-session-wake-failure-description";
import { buildQueuedProgrammaticInjectionQueueEntryId } from "../core/queued-programmatic-injection-ledger-receipt-mirroring";
import { buildRuntimeQueuedTaskPromptDeliveryProjection } from "../core/queued-task-prompt-delivery-projection";
import {
	hasAgentSessionSummaryPriorConversationEvidence,
	type InactivityReclaimedTaskSessionProgrammaticWakeOutcome,
	isAgentAwaitingModalUserDecision,
	isNeverStartedPlaceholderWithoutRuntimeIdentity,
	isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch,
	isSessionInActiveTurn,
	isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation,
	isTaskCardMainSessionNeverSuccessfullyLaunched,
	isTaskConversationSessionWithoutTaskLifecycleAuthority,
	isTaskMainSessionHandoverSuspendingAutomaticActions,
	isUnownedNeverStartedTerminalPlaceholderSummary,
	type ProgrammaticMessageDeliveryWakeSessionEligibilityMode,
	resolveInactivityReclaimedAgentSessionWakeEligibility,
	resolvePreferredTaskSessionSummary,
	resolveSessionFacets,
	resolveTaskConversationSessionMainContextForkSelection,
} from "../core/session-activity";
import { resolveTaskAgentPermissionModeFromLegacyAutonomousFlag } from "../core/task-agent-permission-mode";
import {
	applyMostRecentlyLaunchedAgentSessionAgentIdToTask,
	getTaskColumnId,
	updateTask,
} from "../core/task-board-mutations";
import { resolveTaskInterruption, unclaimedAgentTurnInterruption } from "../core/task-interruption";
import {
	doesConversationSessionBelongToTask,
	projectConversationSessionMetadataForMainSessionBinding,
	resolveMainTaskConversationSessionId,
	resolveTaskChatMessageTargetConversationSessionSummary,
} from "../core/task-main-conversation-session-binding";
import { getTaskMessageInjectionLedgerPath } from "../core/task-message-injection-ledger";
import { isTerminalInputBoxContention } from "../core/terminal-input-box-contention";
import { parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId } from "../core/user-shell-terminal-session-task-id";
import { logAgentSessionRetentionWarning } from "../diagnostics/agent-session-retention-logger";
import type { TaskSessionStartOrigin } from "../diagnostics/pty-session-spawn-attribution-probe";
import { reportSuppressedFailure } from "../diagnostics/suppressed-failure-reporter";
import { readTaskInterruptionDetails } from "../diagnostics/task-interruption-details";
import {
	measureTaskSessionStartupPhase,
	recordTaskSessionStartDiagnostic,
	type TaskSessionStartDiagnosticEvent,
} from "../diagnostics/task-session-start-diagnostics-logger";
import { assertIndependentTaskSourceLandedBeforeInitialStart } from "../independent-task-creation/source-task-landing-gate";
import { resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-lookups-backed-by-workspace-state-files";
import {
	recordAgentIdleGatedProgrammaticTaskMessageDeliveryRequestedWithoutBlocking,
	recordTaskMessageDeliveryRequestedIntoTaskConversationSessionWithoutBlocking,
	recordUserQueuedTaskPromptDeliveryRequestedWithoutBlocking,
} from "../inter-work-unit-relation-ledger/task-message-delivery-request-event-recording";
import { buildPeerKanbanInstanceOriginatedTaskMessageOriginPresentation } from "../peer-kanban-instance-access/peer-kanban-instance-originated-task-message-delivery";
import {
	type AgentRaisedPendingUserDecisionAnswerTransportReceipt,
	createAgentRaisedPendingUserDecisionAnswerDelivery,
} from "../server/agent-raised-pending-user-decision-answer-delivery";
import { reconcileAgentRaisedPendingUserDecisionAnswerDelivery } from "../server/agent-raised-pending-user-decision-answer-delivery-reconciliation";
import { openInBrowser } from "../server/browser";
import type { QueuedTaskPromptDeliveryDispatcher } from "../server/queued-task-prompt-delivery-dispatcher";
import { resolveSessionCategoryAndAttributedTaskCardId } from "../server/task-resource-usage-attribution-root-enumeration";
import {
	confirmAgentRaisedPendingUserDecisionAnswerHandled,
	dismissAgentRaisedPendingUserDecision,
	isHomeAgentUserDecision,
	isOpenAgentRaisedPendingUserDecision,
	readAgentRaisedPendingUserDecisions,
	recordAgentRaisedPendingUserDecision,
	resolveAgentRaisedPendingUserDecisionOrderedQuestions,
	resolveAgentRaisedPendingUserDecisionThroughDuplicateSupersession,
	saveAgentRaisedPendingUserDecisionAnswerDraft,
} from "../state/agent-raised-pending-user-decision-store";
import { supersedeAgentSessionRetentionDeadlinesForTask } from "../state/agent-session-reclamation-deadline-store";
import { completeTaskMainSessionHandoverAfterUserMessage } from "../state/complete-task-main-session-handover-after-user-message";
import { withMigratedTaskEditDraftsForTasksNoLongerOnBoardDropped } from "../state/discard-task-edit-drafts-for-tasks-removed-from-board";
import {
	beginManagedTaskPromptDelivery,
	buildManagedTaskPromptDeliveryOrigin,
	reconcileManagedTaskPromptDeliveryReceipts,
} from "../state/managed-task-prompt-delivery-coordinator";
import { resolveDeliveryProvenance } from "../state/message-provenance";
import { clearNotificationLog, markTaskNotificationsVisited } from "../state/notification-log-store";
import { mutateWorkspacePromptLibrary, readWorkspacePromptLibrarySnapshot } from "../state/prompt-library-store";
import { readQueuedTaskPromptDeliveryHistoryPage } from "../state/queued-task-prompt-delivery-history-archive";
import {
	getWorkspaceQueuedTaskPromptDeliveriesPath,
	isNonTerminalQueuedTaskPromptDeliveryState,
	isQueuedTaskPromptDeliveryQueueCapacityExhaustedForTask,
	isQueuedTaskPromptDeliveryWorkspaceQueueFull,
	mutateWorkspaceQueuedTaskPromptDeliveriesAndReportNewlyCreatedQueueEntries,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../state/queued-task-prompt-delivery-store";
import type { RecoverableHookReviewLifecycleEventDeliveries } from "../state/recoverable-hook-review-lifecycle-event-deliveries";
import {
	consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration,
	countHarnessGeneratedPromptsOverflowedDuringCurrentRestorationDeferral,
	listHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration,
	type RestorationDeferredHarnessGeneratedPrompt,
	restoreConsumedHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration,
} from "../state/restoration-deferred-harness-generated-prompt-store";
import { mutateWorkspaceTaskEditDrafts, readWorkspaceTaskEditDraftsSnapshot } from "../state/task-edit-draft-store";
import { removeTaskSessionSummariesOwnedByOtherWorkspaces } from "../state/task-session-summaries-owned-by-other-workspaces-removal";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	getTaskWorktreesHomePath,
	getWorkspaceDirectoryPath,
	listWorkspaceIndexEntries,
	loadPersistedWorkspaceStateById,
	loadWorkspaceBoardById,
	mutateWorkspaceState,
} from "../state/workspace-state";
import {
	isTaskClosureLifecycleCancellationRequested,
	listTaskClosureOperations,
	readTaskClosureOperation,
	requestTaskClosureLifecycleCancellation,
	withTaskClosureLifecycleLocks,
} from "../task-closure/task-closure-operation-store";
import { createTaskFileDownloadService } from "../task-file-downloads/task-file-download-service";
import { getTaskIncidentEventArchive } from "../task-incident-event-archive/task-incident-event-archive";
import { resolveTaskIncidentHistoryQueryScope } from "../task-incident-event-archive/task-incident-history-query-scope";
import {
	readRecordedCreationNameSuggestionResult,
	suggestTaskNamesFromTaskDescription,
} from "../task-name-suggestion/suggest-task-names-from-task-description";
import {
	buildRuntimeConfigResponse,
	describeUnresolvableAgentCommand,
	resolveAgentCommand,
} from "../terminal/agent-registry";
import { isAgentUserQuestionSelectorDismissedAndTerminalInputBoxVisible } from "../terminal/agent-user-question-selector-dismissal-before-programmatic-answer-delivery";
import {
	reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess,
	type TaskChatInputDeliveryOutcome,
	type TerminalSessionManager,
} from "../terminal/session-manager";
import {
	stashTaskTerminalInputBoxIntoPromptLibrary,
	type TerminalInputBoxStashInitiator,
} from "../terminal/stash-task-terminal-input-box-into-prompt-library";
import {
	getTerminalAgentModelSelectionOptions,
	isClaudeCodeCuratedTerminalAgentModelSelectionOptionId,
	isClaudeCodeLatestTrackingAliasModelSelectionOptionId,
	isClaudeCodePhaseSwitchingCompositeModelSelectionOptionId,
	resolveClaudeLaunchModelIdentityForObservedTranscriptModelIdentity,
} from "../terminal/terminal-agent-model-selection";
import { resolveTaskCwd } from "../workspace/task-worktree";
import { captureTaskTurnCheckpoint } from "../workspace/turn-checkpoints";
import {
	cancelProgrammaticTaskChatMessageStillAwaitingAgentIdle,
	enqueueAgentIdleGatedProgrammaticTaskChatMessage,
} from "./agent-idle-gated-programmatic-task-chat-message-enqueue";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "./app-router";
import { sendTaskChatMessageAcrossSessionTransports } from "./task-chat-message-send-across-session-transports";

// 列表接口只回预览：单条通知正文可以很长（子 agent 的完整 result 会整段塞在里面），把它整份搬进
// 浏览器既无必要也拖慢详情视图。放行走的是账本里的完整正文，与这份预览无关。
const DEFERRED_RESTORATION_NOTIFICATION_PREVIEW_LENGTH = 400;

// 放行只认这两个终态为「真的送到 agent 手上了」：文本已写进 PTY 且提交已确认（第二个只是写入时
// agent 正占着回合，消息排在其后，同样已被收下）。accepted_pending_submit_confirmation 是唯一的
// 非终态、delivery_failed 是失败，两者都不能当成功——那正是 2026-08-08 事故的成因。
const TERMINAL_DELIVERY_STATUSES_MEANING_RELEASED_PROMPT_REACHED_AGENT: ReadonlySet<TerminalDeliveryStatus> = new Set([
	"delivered_and_submit_confirmed",
	"delivered_queued_behind_active_agent_turn",
]);

// consume 是破坏性的：一旦取出就从账本里消失了。投递没能成功时必须原样写回，否则用户点一次放行
// 就把 agent 在等的唤醒信号永久弄丢。写回失败只记日志、不再抛——此刻已在失败路径上，二次抛出只会
// 把「投递失败」这个真正有用的原因盖掉。
// 走 store 的整批回滚入口而不是逐条 defer：defer 是「新增一条」的语义，逐条写回会占 N 次写队列操作、
// 按追加顺序裁剪，从而挤掉 consume 之后新到达的通知并打乱顺序。回滚要的是「当作没取过」。
async function restoreConsumedDeferredRestorationNotifications(
	workspaceId: string,
	consumedRecords: readonly RestorationDeferredHarnessGeneratedPrompt[],
): Promise<void> {
	if (consumedRecords.length === 0) {
		return;
	}
	try {
		await restoreConsumedHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId,
			restoredRecords: consumedRecords,
		});
	} catch (error) {
		logAgentSessionRetentionWarning(
			`restoration-deferred-notification-restore-failed workspaceId=${workspaceId} restoredNotificationCount=${
				consumedRecords.length
			} reason=${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function observedChatAgent(summary: RuntimeTaskSessionSummary | undefined) {
	const source = summary?.agentNativeConversationSessionIdentity?.sourceAgentId;
	return summary?.agentId ?? (source ? runtimeAgentIdSchema.safeParse(source).data : undefined);
}

// 老看板卡片没有 taskAgentPermissionMode。缺失时按「当时的全局 agentAutonomousModeEnabled」
// 推出等价档位，使升级前后行为不变——schema 层看不到 runtime config，兼容只能落在这里。
function resolveEffectiveTaskAgentPermissionMode(
	requestedTaskAgentPermissionMode: RuntimeTaskAgentPermissionMode | undefined,
	agentAutonomousModeEnabled: boolean,
): RuntimeTaskAgentPermissionMode {
	return (
		requestedTaskAgentPermissionMode ??
		resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(agentAutonomousModeEnabled)
	);
}

export type TaskSessionStopRequestScope = "whole_task_session" | "current_agent_turn";

export interface CreateRuntimeApiDependencies {
	requestDispatchAfterSwitch?: (workspaceId: string, taskId: string) => void;
	getActiveWorkspaceId: () => string | null;
	getActiveRuntimeConfig?: () => RuntimeConfigState;
	loadScopedRuntimeConfig: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeConfigState>;
	setActiveRuntimeConfig: (config: RuntimeConfigState) => void;
	onTaskSessionStopRequested?: (
		workspaceId: string,
		taskId: string,
		stopRequestScope?: TaskSessionStopRequestScope,
	) => Promise<void>;
	getScopedTerminalManager: (scope: RuntimeTrpcWorkspaceScope) => Promise<TerminalSessionManager>;
	getScopedAcpTaskSessionService: (scope: RuntimeTrpcWorkspaceScope) => Promise<AcpTaskSessionService>;
	peekScopedTerminalManager?: (scope: RuntimeTrpcWorkspaceScope) => TerminalSessionManager | null;
	peekScopedAcpTaskSessionService?: (scope: RuntimeTrpcWorkspaceScope) => AcpTaskSessionService | null;
	resolveInteractiveShellCommand: () => { binary: string; args: string[] };
	runCommand: (command: string, cwd: string) => Promise<RuntimeCommandRunResponse>;
	broadcastTaskChatCleared?: (workspaceId: string, taskId: string) => void;
	broadcastNotificationLogUpdated?: (workspaceId: string) => Promise<void> | void;
	broadcastRuntimeWorkspaceStateUpdated?: (workspaceId: string, workspacePath: string) => Promise<void> | void;
	onGlobalConfigSaved?: () => void;
	prepareForStateReset?: () => Promise<void>;
	getUpdateStatus: () => RuntimeUpdateStatusResponse;
	runUpdateNow: () => Promise<RuntimeRunUpdateResponse>;
	// runtime 退出类请求由 runtime server 实现（它掌握全部 workspace 的会话与关停流程）；缺席时（单测）一律报错。
	requestPlannedHandoverRestartPreservingHostedAgentSessions?: (
		input: RuntimePlannedHandoverRestartRequest,
	) => Promise<RuntimePlannedHandoverRestartResponse>;
	requestRuntimeStopTerminatingHostedAgentSessions?: () => Promise<RuntimeStopTerminatingHostedAgentSessionsResponse>;
	// 排队 prompt 的出队引擎（runtime 级单例，见 src/server/queued-task-prompt-delivery-dispatcher.ts）。
	// 缺席时（单测）队列照样可读写，只是改动后不会立刻尝试出队、投影不带阻塞原因、在途条目无法取消。
	queuedTaskPromptDeliveryDispatcher?: Pick<
		QueuedTaskPromptDeliveryDispatcher,
		"notifyQueueMutated" | "cancelInFlightQueuedPromptDelivery" | "buildProjectedEntriesByTaskId"
	>;
	hasConfirmedTurnCompletion?: RecoverableHookReviewLifecycleEventDeliveries["hasConfirmedTurnCompletion"];
	recordManagedTaskPromptDeliveries?: boolean;
}

async function resolveExistingTaskCwdOrEnsure(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
	worktreeMode?: RuntimeTaskWorktreeMode;
}): Promise<string> {
	try {
		return await resolveTaskCwd({
			cwd: options.cwd,
			taskId: options.taskId,
			baseRef: options.baseRef,
			ensure: false,
			worktreeMode: options.worktreeMode,
		});
	} catch {
		return await resolveTaskCwd({
			cwd: options.cwd,
			taskId: options.taskId,
			baseRef: options.baseRef,
			ensure: true,
			worktreeMode: options.worktreeMode,
		});
	}
}

const byTheWaySessionSupportedAgentIds: ReadonlySet<RuntimeAgentId> = new Set(["claude", "codex"]);

async function persistTaskSessionBeforeReturningLaunchResponse(
	workspacePath: string,
	summary: RuntimeTaskSessionSummary,
	readCurrentSummary: () => RuntimeTaskSessionSummary | null,
): Promise<void> {
	if (!summary.taskConversationSessionMetadata && !summary.sessionSystemPromptSnapshot) return;
	await mutateWorkspaceState(
		workspacePath,
		buildTaskMutationIntentForKanbanRuntimeSystemComponent(
			"runtime_persist_task_collaboration_session",
			"task_collaboration_session_creation",
		),
		(state) => {
			const current = summary.runtimeSessionIncarnationId ? readCurrentSummary() : summary;
			const saved = state.sessions[summary.taskId];
			const workspaceTaskId = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
			if (
				!current ||
				current.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId ||
				(saved?.startedAt != null && current.startedAt != null && saved.startedAt > current.startedAt) ||
				!findWorkspaceBoardCard(state.board, workspaceTaskId)
			)
				return { board: state.board, value: false, save: false };
			return { board: state.board, sessions: { ...state.sessions, [summary.taskId]: current }, value: true };
		},
	);
}

async function withCommittedTransport<T>(
	workspaceId: string,
	taskId: string,
	expected: RuntimeAgentSessionTransport,
	operation: () => Promise<T>,
) {
	return await runWhileTransportStable(workspaceId, taskId, async () => {
		const card = findWorkspaceBoardCard(await loadWorkspaceBoardById(workspaceId), taskId);
		const committed = card?.resumeSessionTransport ?? card?.initialSessionTransport;
		if (card?.sessionTransportSwitch || (committed && committed !== expected))
			throw new Error("会话通道已切换或正在切换，未从旧通道启动。");
		return operation();
	});
}
function findWorkspaceBoardCard(board: RuntimeBoardData, taskId: string): RuntimeBoardCard | null {
	for (const column of board.columns) {
		const found = column.cards.find((entry) => entry.id === taskId);
		if (found) {
			return found;
		}
	}
	return null;
}

// cf427 启动门：卡片会话（主会话 / By the way 侧问）的宿主卡必须已在**盘上** board 里才放行，返回缺席的那张卡的 id。
// 浏览器建卡是乐观的，卡片曾只活在浏览器内存里就照常启动了 agent；之后一次整板重水合抹掉卡片，会话就成了
// 搜不到、进不了 Focus 的孤儿。这道门对所有客户端成立，包括没刷新的旧 bundle 与其他设备。
// 不属于任何卡片的会话（shell 终端）不受影响。
async function findHostTaskCardIdNotYetPersistedOnWorkspaceBoard(
	workspaceId: string,
	startRequest: Pick<RuntimeTaskSessionStartRequest, "taskId" | "workspaceTaskId" | "taskConversationSessionMetadata">,
): Promise<string | null> {
	const { attributedTaskCardId } = resolveSessionCategoryAndAttributedTaskCardId({
		taskId: startRequest.taskId,
		taskConversationSessionMetadata: startRequest.taskConversationSessionMetadata,
	});
	if (attributedTaskCardId === null) {
		return null;
	}
	// 与下方 cwd 解析同一口径：显式的 workspaceTaskId 就是宿主卡。
	const hostTaskCardId = startRequest.workspaceTaskId ?? attributedTaskCardId;
	const persistedBoard = await loadWorkspaceBoardById(workspaceId);
	return findWorkspaceBoardCard(persistedBoard, hostTaskCardId) ? null : hostTaskCardId;
}

// 恢复既有对话（终端 agent 的「Restart terminal session」与从 trash 拖回，两者都走 `--continue`）时，
// 模型该听谁的。
//
// 答案是**听会话自己的**：`--continue` 重播的是同一段对话，用户在 TUI 里 `/model` 切过的模型才是它的真实状态。
// 卡片上的 model override 退化为「全新启动时的初始值」——它常年是新建任务时由「记住上次选择」自动回填的
// 那个模型，恢复时再施加一次，就会把跑了半天的对话无声拽回去（本模块存在的直接原因）。
// 探针问不出结论时（不支持的 agent / 没有转录 / 会话还没产出过回合）原样退回卡片值，行为与本改动前一致。
//
// 只覆盖 `--continue` 这条路：`taskAgentSessionInitialization` 的 `--resume <id>` 播种与 By the way 的
// fork 都是「基于某段历史开一段新对话」，那里卡片 override 仍是正确的意图表达。
//
// ── 别名档卡片的两条例外 ──────────────────────────────────────────────────────────
// 「跟随会话」的前提是卡片上存的是**一个具体模型**，它与会话实况可能矛盾。若卡片存的是别名档条目，
// 那它表达的是**策略**而非模型，转录读回的具体 id 并不与之矛盾，替换它只会造成单向的信息损失：
//   1. opusplan（按阶段切换 Opus/Sonnet）：连本次启动都不顶替。顶替后恢复出来的会话被钉死在某一阶段的
//      模型上，此后进入计划态也切不回 Opus，用户选的策略被静默销毁。
//   2. opus / sonnet / fable / haiku（跟随最新）：本次启动仍按转录模型走（这才是修 M2 的要点——用户在
//      TUI 里切走后不能再被卡片拽回去），但**不回写卡片**：把 `opus` 改写成 `claude-opus-5[1m]` 会
//      把「永远跟最新」降级成一个钉死的版本，且卡片上看不出发生过降级，还会波及此后的全新启动与
//      By the way fork（两者仍读卡片值）。
async function resolveResumedTerminalAgentSessionModelOverrideSettings(options: {
	agentId: RuntimeAgentId;
	taskId: string;
	taskCwd: string;
	// 这条会话自己的 harness 原生会话身份（summary sidecar）。有它就按 id 取模型，没有才退回
	// 「工作目录里最近那段对话」——后者在主会话与 By the way 侧问、或多个 inplace 任务共用 cwd 时
	// 会把**别人**的模型套过来，还会顺手写回卡片固化下来。
	agentNativeConversationSessionIdentity?: RuntimeAgentNativeConversationSessionIdentity | null;
	workspaceScope: RuntimeTrpcWorkspaceScope;
	cardTerminalAgentModelOverrideSettings: RuntimeTaskTerminalAgentModelOverrideSettings | undefined;
	broadcastRuntimeWorkspaceStateUpdated?: (workspaceId: string, workspacePath: string) => Promise<void> | void;
}): Promise<RuntimeTaskTerminalAgentModelOverrideSettings | undefined> {
	const cardModelOverrideSettings =
		options.cardTerminalAgentModelOverrideSettings?.agentId === options.agentId
			? options.cardTerminalAgentModelOverrideSettings
			: undefined;
	if (!supportsPersistedAgentTranscriptLastConversationModelProbe(options.agentId)) {
		return cardModelOverrideSettings;
	}
	if (
		cardModelOverrideSettings &&
		isClaudeCodePhaseSwitchingCompositeModelSelectionOptionId(cardModelOverrideSettings.modelId)
	) {
		// 连探针都不必跑：无论转录里是什么，答案都只能是卡片上那条策略。
		return cardModelOverrideSettings;
	}
	let observedModelId: string | null = null;
	const agentNativeConversationSessionIdentity =
		options.agentNativeConversationSessionIdentity?.sourceAgentId === options.agentId
			? options.agentNativeConversationSessionIdentity
			: null;
	try {
		observedModelId = agentNativeConversationSessionIdentity
			? await probePersistedAgentTranscriptModelIdentityForAgentNativeConversationSession({
					agentId: options.agentId,
					workspacePath: options.taskCwd,
					agentNativeConversationSessionId: agentNativeConversationSessionIdentity.nativeSessionId,
				})
			: await probePersistedAgentTranscriptLastConversationModelIdentity({
					agentId: options.agentId,
					workspacePath: options.taskCwd,
				});
	} catch {
		// 探针是「锦上添花」，读转录失败绝不能挡住会话恢复。
		return cardModelOverrideSettings;
	}
	if (!observedModelId) {
		return cardModelOverrideSettings;
	}
	const launchModelId = resolveClaudeLaunchModelIdentityForObservedTranscriptModelIdentity(observedModelId);
	if (!launchModelId) {
		return cardModelOverrideSettings;
	}
	const resolvedModelOverrideSettings: RuntimeTaskTerminalAgentModelOverrideSettings = {
		agentId: "claude",
		modelId: launchModelId,
	};
	// 卡片存的是「跟随最新」的别名档时不回写：见函数头「别名档卡片的两条例外」第 2 条。
	// 其余情况一律调用回写——**不**在这里先比一次「和卡片值一样就别写了」：这里手上的卡片值是 await 探针
	// **之前**读到的，另一标签页在这段窗口里改掉卡片、且旧值恰好等于转录模型时，那个提前返回就会让卡片
	// 与本次启动的模型分叉。唯一权威的比较在下面的写入函数里、锁内重做，值相同时它自己会 save:false 早退。
	if (
		!(
			cardModelOverrideSettings &&
			isClaudeCodeLatestTrackingAliasModelSelectionOptionId(cardModelOverrideSettings.modelId)
		)
	) {
		await persistResolvedTerminalAgentSessionModelOverrideSettingsOntoCard({
			workspaceScope: options.workspaceScope,
			taskId: options.taskId,
			resolvedTerminalAgentModelOverrideSettings: resolvedModelOverrideSettings,
			broadcastRuntimeWorkspaceStateUpdated: options.broadcastRuntimeWorkspaceStateUpdated,
		});
	}
	return resolvedModelOverrideSettings;
}

// 把恢复时解析出的真实模型同步回卡片，让 UI 上的模型 chip 与会话实际状态一致。
//
// 守卫：只回写策展表里认得的 id。目录外的 id（上游发了新模型、表还没补）交给本次启动就够了——落盘会让
// 模型选择器显示不出选中态，等于把一个用户无法通过 UI 修改的值钉在卡片上。
// 失败一律吞掉：卡片没同步只是显示滞后，不该连累会话恢复。
async function persistResolvedTerminalAgentSessionModelOverrideSettingsOntoCard(options: {
	workspaceScope: RuntimeTrpcWorkspaceScope;
	taskId: string;
	resolvedTerminalAgentModelOverrideSettings: RuntimeTaskTerminalAgentModelOverrideSettings;
	broadcastRuntimeWorkspaceStateUpdated?: (workspaceId: string, workspacePath: string) => Promise<void> | void;
}): Promise<void> {
	const { resolvedTerminalAgentModelOverrideSettings } = options;
	if (!isClaudeCodeCuratedTerminalAgentModelSelectionOptionId(resolvedTerminalAgentModelOverrideSettings.modelId)) {
		return;
	}
	try {
		const mutation = await mutateWorkspaceState(
			options.workspaceScope.workspacePath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent(
				"runtime_persist_resolved_terminal_agent_model_override_settings_onto_card",
				"task_session_start_terminal_agent_model_override_persistence",
			),
			(state) => {
				const card = findWorkspaceBoardCard(state.board, options.taskId);
				if (
					!card ||
					(card.terminalAgentModelOverrideSettings?.agentId ===
						resolvedTerminalAgentModelOverrideSettings.agentId &&
						card.terminalAgentModelOverrideSettings.modelId ===
							resolvedTerminalAgentModelOverrideSettings.modelId)
				) {
					return { board: state.board, value: false, save: false };
				}
				// updateTask 里只有 terminalAgentModelOverrideSettings 之外的三态字段会「缺省即保留」；
				// title / prompt / baseRef / startInPlanMode 不是三态，漏传就会被复位，
				// 故这几个必须从卡片原值显式回填。
				const updated = updateTask(state.board, options.taskId, {
					title: card.title,
					prompt: card.prompt,
					baseRef: card.baseRef,
					startInPlanMode: card.startInPlanMode,
					terminalAgentModelOverrideSettings: resolvedTerminalAgentModelOverrideSettings,
				});
				if (!updated.updated) {
					return { board: state.board, value: false, save: false };
				}
				return { board: updated.board, value: true };
			},
		);
		if (mutation.value) {
			void options.broadcastRuntimeWorkspaceStateUpdated?.(
				options.workspaceScope.workspaceId,
				options.workspaceScope.workspacePath,
			);
		}
	} catch (error) {
		// 看板状态没同步不影响会话本身，放过——但留痕：模型覆盖设置没写回卡片，下次启动会用错设置。
		reportSuppressedFailure("runtime-api.persist-resolved-terminal-agent-model-override-onto-card", error, {
			workspaceId: options.workspaceScope.workspaceId,
		});
	}
}

// 会话启动成功后，把「这一次用的是哪个 agent」记到卡片上。
//
// 这是「重启后 TUI 全白且无法重启会话」那条 bug 的根因修复点。sessions.json 只在 graceful shutdown 与
// 客户端 saveState 落盘，系统重启 / 本地 redeploy 这类硬中断会让首轮尚未结束的 task 在盘上**没有任何
// session 条目**；而走项目默认档的卡片上又没有 `agentId` 可回填（`addTaskToColumn` 对未显式选 agent 的
// 卡片根本不写该字段），于是新 runtime 起来后这个 task 只剩一条 agentId 为 null 的空壳 summary。
// 卡片是唯一在硬中断中幸存的载体，所以「用的是哪个 agent」必须在**启动那一刻**就写到这里。
//
// PTY 与 ACP 都要写：两者会遇到同一种中断。
// 失败一律吞掉——卡片没同步只是少一条回填源，绝不该连累会话启动本身。
async function persistMostRecentlyLaunchedAgentSessionAgentIdOntoCard(options: {
	workspaceScope: RuntimeTrpcWorkspaceScope;
	taskId: string;
	workspaceTaskId?: string;
	agentId: RuntimeAgentId;
	broadcastRuntimeWorkspaceStateUpdated?: (workspaceId: string, workspacePath: string) => Promise<void> | void;
}): Promise<void> {
	try {
		const mutation = await mutateWorkspaceState(
			options.workspaceScope.workspacePath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent(
				"runtime_record_most_recently_launched_agent_session_agent_id_onto_card",
				"task_session_start_launched_agent_id_persistence",
			),
			(state) => {
				const card = findWorkspaceBoardCard(state.board, options.workspaceTaskId ?? options.taskId);
				if (!card || resolveMainTaskConversationSessionId(card) !== options.taskId)
					return { board: state.board, value: false, save: false };
				const applied = applyMostRecentlyLaunchedAgentSessionAgentIdToTask(state.board, card.id, options.agentId);
				if (!applied.updated) {
					return { board: state.board, value: false, save: false };
				}
				return { board: applied.board, value: true };
			},
		);
		if (mutation.value) {
			void options.broadcastRuntimeWorkspaceStateUpdated?.(
				options.workspaceScope.workspaceId,
				options.workspaceScope.workspacePath,
			);
		}
	} catch (error) {
		// 看板状态没同步不影响会话本身，放过——但留痕：这一步正是「重启后 TUI 全白」那条 bug 的根因修复点，
		// 写不进去时事后必须能看出来。
		reportSuppressedFailure("runtime-api.persist-most-recently-launched-agent-id-onto-card", error, {
			workspaceId: options.workspaceScope.workspaceId,
		});
	}
}

/** 找不到 agent 命令时记一条诊断（含脱敏后的运行时 PATH），返回给界面看的说明。续接类入口的失败常被调用方忽略，只能靠诊断查。 */
function recordUnresolvableAgentCommand(input: {
	workspaceId: string;
	taskId: string;
	runtimeConfig: RuntimeConfigState;
	elapsedMs: number;
}): string {
	const { userFacingMessage, diagnosticMessage } = describeUnresolvableAgentCommand(input.runtimeConfig);
	void recordTaskSessionStartDiagnostic({
		event: "failed",
		phase: "resolve_agent_command",
		elapsedMs: input.elapsedMs,
		workspaceId: input.workspaceId,
		taskId: input.taskId,
		requestedAgentId: input.runtimeConfig.selectedAgentId,
		effectiveAgentId: input.runtimeConfig.selectedAgentId,
		error: diagnosticMessage,
		session: null,
	});
	return userFacingMessage;
}

export function createRuntimeApi(deps: CreateRuntimeApiDependencies) {
	// 原生问卷由会话持有，不经终端 hook。冷启动时只读持久身份，不能把同一转录补成 PTY 待答。
	const readQuestionContext = async (
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		terminal: RuntimeTaskSessionSummary | null,
	) => {
		const [persisted, acp] = await Promise.all([
			loadPersistedWorkspaceStateById(scope.workspaceId),
			deps.getScopedAcpTaskSessionService?.(scope),
		]);
		const card = findWorkspaceBoardCard(persisted.board, taskId);
		const active = acp?.getSummary(taskId);
		const preferred = resolvePreferredTaskSessionSummary(active, terminal, persisted.sessions[taskId]);
		const native =
			(preferred?.sessionTransport ?? card?.resumeSessionTransport ?? card?.initialSessionTransport) ===
			"codex_app_server_subprocess";
		return {
			card,
			native,
			summary: native ? (preferred ?? null) : terminal,
			nativeMessages: async () => {
				if (!native || preferred?.taskId !== taskId) return [];
				if (active === preferred) {
					const live = acp.listMessages(taskId);
					if (
						live.some((m) => m.meta?.userDecision?.questions) ||
						resolveSessionFacets(active).liveness === "live"
					)
						return live;
				}
				const owner = findWorkspaceBoardCard(
					persisted.board,
					preferred.taskConversationSessionMetadata?.workspaceTaskId ?? taskId,
				);
				return owner ? readCodexQuestionHistory(scope.workspaceId, owner.createdAt, preferred) : [];
			},
		};
	};
	const sessionOperations = createTaskConversationSessionOperationStore();
	const debugResetTargetPaths = [join(homedir(), ".cline", "kanban"), join(homedir(), ".cline", "worktrees")] as const;

	const buildConfigResponse = (runtimeConfig: RuntimeConfigState) => buildRuntimeConfigResponse(runtimeConfig);
	const hasConfirmedTurnCompletion: RecoverableHookReviewLifecycleEventDeliveries["hasConfirmedTurnCompletion"] =
		deps.hasConfirmedTurnCompletion ?? (async () => false);
	const hasVerifiedOriginalBacklogLaunchForAuthorization = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		pendingBacklogStart: BacklogTaskStartReadinessOperation | null,
		knownSessions?: Readonly<Record<string, RuntimeTaskSessionSummary>>,
	): Promise<boolean> => {
		if (!pendingBacklogStart || pendingBacklogStart.review.phase === "started") return true;
		const [persisted, terminalManager, acpService] = await Promise.all([
			loadPersistedWorkspaceStateById(workspaceScope.workspaceId),
			deps.getScopedTerminalManager(workspaceScope),
			deps.getScopedAcpTaskSessionService(workspaceScope),
		]);
		const acpLiveSessions: Record<string, RuntimeTaskSessionSummary> = {};
		const terminalLiveSessions: Record<string, RuntimeTaskSessionSummary> = {};
		const launchSessionId = pendingBacklogStart.launchingSessionSnapshot?.taskId;
		if (launchSessionId) {
			const acpSummary = acpService?.getSummary?.(launchSessionId);
			if (acpSummary) acpLiveSessions[launchSessionId] = acpSummary;
			const terminalSummary = terminalManager?.getSummary?.(launchSessionId);
			if (terminalSummary) terminalLiveSessions[launchSessionId] = terminalSummary;
		}
		return await hasOriginalBacklogTaskLaunchOccurred(
			pendingBacklogStart,
			hasConfirmedTurnCompletion,
			...(knownSessions ? [knownSessions] : []),
			persisted.sessions,
			acpLiveSessions,
			terminalLiveSessions,
		);
	};
	const serializeSessionStartupAgainstTaskClosure = async <Response>(
		workspaceScope: RuntimeTrpcWorkspaceScope,
		resolveOwningTaskCardId: () => string | null | Promise<string | null>,
		startSession: () => Promise<Response>,
		rejectSessionStart: (error: string) => Response,
	): Promise<Response> => {
		try {
			const taskCardId = await resolveOwningTaskCardId();
			if (taskCardId === null) return await startSession();
			return await withTaskClosureLifecycleLocks(workspaceScope.workspaceId, [taskCardId], async () => {
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				if (getTaskColumnId(board, taskCardId) === "trash")
					throw new Error("任务已结案，请先重新打开并恢复成果，再启动所属会话。");
				// 跨实例迁出设围栏时同样先取 closure 锁，所以「检查围栏后启动」不会与「设围栏」交错。
				const card = findWorkspaceBoardCard(board, taskCardId);
				if (card) assertTaskCardAllowsExecutionUnderPeerInstanceOwnershipTransfer(card);
				return await startSession();
			});
		} catch (error) {
			return rejectSessionStart(error instanceof Error ? error.message : String(error));
		}
	};

	// 宿主卡只提供执行目录参数；协作会话的身份、权限、模型与目标通道来自自己的 durable 快照。
	// 同时供冷恢复答案和用户明确发送使用，避免两条入口分别拼出不同的恢复配置。
	const buildTaskConversationSessionDurableResumeRequest = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		summary: RuntimeTaskSessionSummary,
	): Promise<RuntimeTaskSessionStartRequest | null> => {
		const workspaceTaskId = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
		const card = findWorkspaceBoardCard(await loadWorkspaceBoardById(workspaceScope.workspaceId), workspaceTaskId);
		if (!card || !doesConversationSessionBelongToTask(summary, workspaceTaskId)) return null;
		const metadata = projectConversationSessionMetadataForMainSessionBinding(card, summary);
		const settings = metadata?.taskConversationSessionLaunchSettings;
		const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
		const observedAgentId =
			summary.agentId ??
			getRuntimeAgentCatalogEntry(summary.agentNativeConversationSessionIdentity?.sourceAgentId as RuntimeAgentId)
				?.id;
		if (
			(metadata?.taskConversationSessionRoleAtCreation ?? metadata?.taskConversationSessionRole) ===
				"task_collaborator" &&
			(!settings || !observedAgentId)
		)
			return null;
		const agentId =
			observedAgentId ??
			card.mostRecentlyLaunchedAgentSessionAgentId ??
			card.agentId ??
			scopedRuntimeConfig.selectedAgentId;
		return {
			taskId: summary.taskId,
			workspaceTaskId,
			taskConversationSessionMetadata: metadata,
			agentId,
			prompt: "",
			baseRef: card.baseRef,
			worktreeMode: card.worktreeMode,
			taskAgentPermissionMode:
				metadata?.taskConversationSessionRole === "main" &&
				card.codexConfigurationPermissionSelectionSource === "task_local"
					? card.taskAgentPermissionMode
					: (settings?.taskAgentPermissionMode ?? card.taskAgentPermissionMode),
			codexReasoningEffortOverride: settings
				? settings.codexReasoningEffortOverride
				: card.codexReasoningEffortOverride,
			requestedAgentSessionTransport:
				(workspaceTaskId === summary.taskId ? card.resumeSessionTransport : undefined) ??
				settings?.sessionTransport ??
				resolveRuntimeAgentSessionTransportFromSummary(summary),
			// 原子切主时已预留、但从未启动的新 Codex 必须全新开局，不能误续同目录的其他 Codex。
			...(hasAgentSessionSummaryPriorConversationEvidence(summary)
				? {
						priorAgentConversationResumption: createPriorAgentConversationResumption(
							"durable_task_conversation_session_resume",
						),
					}
				: {}),
			terminalAgentModelOverrideSettings: settings
				? settings.terminalAgentModelOverrideSettings
				: card.terminalAgentModelOverrideSettings,
			taskConversationMode: summary.taskConversationMode,
		};
	};

	// 服务端内部的两种回收唤醒经 startTaskSession 启动时（durable 回退）按成因归因，与内存续跑路径的来源一致。
	const resolveReclaimedTaskSessionDeliveryWakeStartOrigin = (
		resumption: RuntimeTaskSessionStartRequest["priorAgentConversationResumption"],
	): TaskSessionStartOrigin | undefined =>
		resumption?.resumptionCause === "programmatic_task_message_delivery_wake"
			? "resume_reclaimed_task_session_for_programmatic_message_delivery"
			: resumption?.resumptionCause === "pending_user_decision_answer_delivery_wake"
				? "resume_reclaimed_task_session_for_pending_user_decision_answer_delivery"
				: undefined;

	// durable 续跑请求本身带 durable 成因；回收唤醒要换成调用方的成因，恢复守卫等附带效果与启动来源才对。
	// 从未启动过的会话（durable 请求不带续跑字段）保持全新开局，不在这里补成续跑。
	const withReclaimedTaskSessionDeliveryWakeCause = (
		request: RuntimeTaskSessionStartRequest,
		wakeCause: ReclaimedTaskSessionDeliveryWakeCause,
	): RuntimeTaskSessionStartRequest =>
		request.priorAgentConversationResumption
			? { ...request, priorAgentConversationResumption: createPriorAgentConversationResumption(wakeCause) }
			: request;

	// 答案投递与程序化消息投递共用的回收唤醒链路，成因由调用方给出：
	//   1. 内存 restartRequest 仍在 → 原样续跑；
	//   2. 协作 / 主会话有 durable 元数据 → 经 durable 续跑请求走完整的 startTaskSession；
	//   3. 否则从 durable board + runtime config 重建（Kanban 整进程重启后内存态已丢失）。
	// beforeAgentProcessLaunch 在三条路径上都于进程真正启动前调用；抛错即取消本次启动。
	const resumeTerminalTaskSessionForPendingUserDecisionAnswerDeliveryWithoutClosureLock = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		wakeCause: ReclaimedTaskSessionDeliveryWakeCause = "pending_user_decision_answer_delivery_wake",
		beforeAgentProcessLaunch?: (launchingSummary: RuntimeTaskSessionSummary) => Promise<void>,
		// durable 续跑路径经 startTaskSession 启动，失败原因（如转录预检的拒绝说明）在响应里而不是抛出来；
		// 需要如实上报的调用方（程序化消息唤醒）由此拿到原文。
		reportStartFailure?: (failureMessage: string) => void,
	): Promise<boolean> => {
		const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
		assertNotHomeAgentSession(taskId);
		if (
			currentNativeChatSwitch(workspaceScope.workspaceId, taskId) ||
			findWorkspaceBoardCard(await loadWorkspaceBoardById(workspaceScope.workspaceId), taskId)
				?.sessionTransportSwitch
		)
			return false;
		const resumedFromInMemoryRestartRequest =
			typeof terminalManager.resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery === "function"
				? await withCommittedTransport(workspaceScope.workspaceId, taskId, "pty_terminal", () =>
						terminalManager.resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery(
							taskId,
							wakeCause,
							beforeAgentProcessLaunch,
						),
					)
				: false;
		if (resumedFromInMemoryRestartRequest) {
			return true;
		}
		const persistedSummary = terminalManager.getSummary(taskId);
		if (persistedSummary?.taskConversationSessionMetadata) {
			const resumeRequest = await buildTaskConversationSessionDurableResumeRequest(workspaceScope, persistedSummary);
			if (!resumeRequest || resumeRequest.requestedAgentSessionTransport !== "pty_terminal") return false;
			const response = await runtimeApi.startTaskSession(
				workspaceScope,
				withReclaimedTaskSessionDeliveryWakeCause(resumeRequest, wakeCause),
				beforeAgentProcessLaunch,
				undefined,
				{ kind: "existing_session_resume", reason: "programmatic_or_human_message_wake" },
			);
			if (!response.ok && response.error) reportStartFailure?.(response.error);
			return response.ok && response.summary?.pid != null;
		}
		// Kanban 完整重启后 entry.restartRequest 是纯内存态、必然丢失；从 durable board + runtime config
		// 重建与 refreshTaskTerminal 相同的续跑请求，使“已保存答案”不会永久卡在 delivery_failed。
		const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
		const card = board.columns.flatMap((column) => column.cards).find((candidate) => candidate.id === taskId);
		if (!card) {
			return false;
		}
		const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
		const effectiveAgentId =
			terminalManager.getSummary(taskId)?.agentId ?? card.agentId ?? scopedRuntimeConfig.selectedAgentId;
		if (
			isNativeChatTransport(effectiveAgentId, card.resumeSessionTransport ?? card.initialSessionTransport) ||
			isRuntimeAgentSessionDrivenByAcpProtocol(effectiveAgentId)
		) {
			return false;
		}
		const resolvedConfig =
			effectiveAgentId === scopedRuntimeConfig.selectedAgentId
				? scopedRuntimeConfig
				: { ...scopedRuntimeConfig, selectedAgentId: effectiveAgentId };
		const resolved = resolveAgentCommand(resolvedConfig);
		if (!resolved) {
			const failureMessage = recordUnresolvableAgentCommand({
				workspaceId: workspaceScope.workspaceId,
				taskId,
				runtimeConfig: resolvedConfig,
				elapsedMs: 0,
			});
			reportStartFailure?.(failureMessage);
			return false;
		}
		const usesLegacyCodexProfilePermissions =
			resolved.agentId === "codex" && card.codexConfigurationPermissionSelectionSource === "profile";
		const taskCwd = await resolveExistingTaskCwdOrEnsure({
			cwd: workspaceScope.workspacePath,
			taskId,
			baseRef: card.baseRef,
			worktreeMode: card.worktreeMode,
		});
		const startedSummary = await terminalManager.startTaskSession(
			{
				taskId,
				agentId: resolved.agentId,
				binary: resolved.binary,
				args: resolved.args,
				...(usesLegacyCodexProfilePermissions ? { usesLegacyCodexProfilePermissions: true } : {}),
				taskAgentPermissionMode: resolveEffectiveTaskAgentPermissionMode(
					usesLegacyCodexProfilePermissions ? "ask_for_every_tool_use" : card.taskAgentPermissionMode,
					scopedRuntimeConfig.agentAutonomousModeEnabled,
				),
				autoContinueOnConnectionDropEnabled: scopedRuntimeConfig.autoContinueOnConnectionDropEnabled,
				codexModelCapacityErrorAutoContinuationEnabled:
					scopedRuntimeConfig.codexModelCapacityErrorAutoContinuationEnabled,
				cwd: taskCwd,
				prompt: "",
				images: undefined,
				startInPlanMode: undefined,
				priorAgentConversationResumption: createPriorAgentConversationResumption(wakeCause),
				beforeAgentProcessLaunch,
				// 会话模式的语义是「下次启动生效」——本条路径就是一次启动，从卡片原值显式回填，
				// 与通道切换后重建 startResponse 的范式一致（漏传 = 静默掉回 operational 缺省）。
				taskConversationMode: card.taskConversationMode,
				workspaceId: workspaceScope.workspaceId,
				projectPath: workspaceScope.workspacePath,
				parentSessionId: undefined,
				taskAgentSessionInitialization: undefined,
				terminalAgentModelOverrideSettings:
					card.terminalAgentModelOverrideSettings?.agentId === resolved.agentId
						? card.terminalAgentModelOverrideSettings
						: undefined,
				codexReasoningEffortOverride: card.codexReasoningEffortOverride,
				...(card.codexReasoningEffortFollowsNativeConfiguration
					? { codexReasoningEffortFollowsNativeConfiguration: true }
					: {}),
			},
			// 刻意不复用 resume_reclaimed_…：那条走的是内存里还在的 restartRequest，本条是内存态已随进程
			// 重启丢光、从 durable board 重新拼出来的。两者的成因与修法都不同，混记就白设这个枚举了。
			"durable_record_rebuilt_resume",
		);
		return startedSummary.pid != null;
	};

	// workspace 作用域的薄包装：真正的暂存链路已抽到 terminal/stash-task-terminal-input-box-into-prompt-library.ts
	// （排队投递 dispatcher 没有 TRPC 请求、拿不到这个每请求闭包，故必须共用那一份而不是复制一份）。
	const stashTaskTerminalInputBoxIntoPromptLibraryForWorkspaceScope = async (args: {
		workspaceScope: RuntimeTrpcWorkspaceScope;
		taskId: string;
		scope: PromptLibraryScope;
		initiatedBy: TerminalInputBoxStashInitiator;
		operationId?: string;
	}): Promise<RuntimeTerminalInputBoxStashResponse> => {
		if (isHomeAgentSessionId(args.taskId))
			return {
				ok: false,
				outcome: "no_active_terminal_session",
				stashedPromptId: null,
				stashedTextCharacterCount: 0,
				fidelity: null,
				error: HOME_AGENT_RETIRED_EXECUTION_ERROR,
			};
		return await stashTaskTerminalInputBoxIntoPromptLibrary(
			{
				getTerminalSessionManagerForWorkspace: async () => await deps.getScopedTerminalManager(args.workspaceScope),
			},
			{
				workspaceId: args.workspaceScope.workspaceId,
				taskId: args.taskId,
				scope: args.scope,
				initiatedBy: args.initiatedBy,
				operationId: args.operationId,
			},
		);
	};

	const resumeTerminalTaskSessionForPendingUserDecisionAnswerDelivery = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	) =>
		await serializeSessionStartupAgainstTaskClosure(
			workspaceScope,
			async () => {
				const manager = await deps.getScopedTerminalManager(workspaceScope);
				return manager.getSummary(taskId)?.taskConversationSessionMetadata?.workspaceTaskId ?? taskId;
			},
			async () =>
				await resumeTerminalTaskSessionForPendingUserDecisionAnswerDeliveryWithoutClosureLock(
					workspaceScope,
					taskId,
				),
			() => false,
		);
	const conversationSessions = createTaskConversationSessionService({
		readRecordedNameSuggestionResult: (basisText, operationId) =>
			readRecordedCreationNameSuggestionResult({
				taskDescription: basisText,
				namingTarget: "conversation_session",
				operationId,
			}),
		suggestNames: (basisText, operationId) =>
			suggestTaskNamesFromTaskDescription({
				taskDescription: basisText,
				namingTarget: "conversation_session",
				operationId,
			}),
		compareAndSetSessionName: async (scope, input, source) => {
			const terminal = await deps.getScopedTerminalManager(scope);
			const acp = await deps.getScopedAcpTaskSessionService(scope);
			const result = await mutateWorkspaceState(
				scope.workspacePath,
				buildTaskMutationIntentForKanbanRuntimeSystemComponent(
					"runtime_rename_conversation_session",
					"task_collaboration_session_creation",
				),
				(state) => {
					const card = findWorkspaceBoardCard(state.board, input.taskId);
					const session = resolvePreferredTaskSessionSummary(
						acp.getSummary(input.taskConversationSessionId),
						terminal.getSummary(input.taskConversationSessionId),
						state.sessions[input.taskConversationSessionId],
					);
					const metadata = session?.taskConversationSessionMetadata;
					if (
						!card ||
						card.createdAt !== input.expectedTaskIncarnationCreatedAtEpochMs ||
						!session ||
						metadata?.workspaceTaskId !== card.id ||
						(metadata.conversationSessionNameVersion ?? 0) !== input.expectedNameVersion
					)
						return { board: state.board, sessions: state.sessions, value: false };
					const nextMetadata = {
						...metadata,
						conversationSessionName: input.conversationSessionName,
						conversationSessionNameVersion: input.expectedNameVersion + 1,
						conversationSessionNameSource: source,
					};
					const updatedPersistedSummary: RuntimeTaskSessionSummary = {
						...session,
						taskConversationSessionMetadata: nextMetadata,
					};
					const appliedAcp = acp.applyTaskConversationSessionMetadata(
						input.taskConversationSessionId,
						nextMetadata,
					);
					let appliedTerminal: RuntimeTaskSessionSummary | null = null;
					if (!appliedAcp) {
						const existingTerminalSummary = terminal.getSummary(input.taskConversationSessionId);
						if (
							existingTerminalSummary &&
							!terminal.hasLiveTaskSession(input.taskConversationSessionId) &&
							isNeverStartedPlaceholderWithoutRuntimeIdentity(existingTerminalSummary) &&
							!isNeverStartedPlaceholderWithoutRuntimeIdentity(updatedPersistedSummary) &&
							!usesStructuredConversationService(updatedPersistedSummary.sessionTransport)
						) {
							terminal.hydrateFromRecord({ [updatedPersistedSummary.taskId]: updatedPersistedSummary });
						}
						appliedTerminal = terminal.applyTaskConversationSessionMetadata(
							input.taskConversationSessionId,
							nextMetadata,
						);
					}
					const summary =
						resolvePreferredTaskSessionSummary(appliedAcp, appliedTerminal, updatedPersistedSummary) ??
						updatedPersistedSummary;
					return { board: state.board, sessions: { ...state.sessions, [session.taskId]: summary }, value: true };
				},
			);
			if (result.value) await deps.broadcastRuntimeWorkspaceStateUpdated?.(scope.workspaceId, scope.workspacePath);
			return result.value;
		},
		readCreationDefaults: async (scope, agentId, explicitModelId) => ({
			...(await readCreationAgentDefaultModel(agentId, scope.workspacePath, explicitModelId)),
			sessionTransport:
				agentId === "omp"
					? (await deps.loadScopedRuntimeConfig(scope)).ompAgentSessionTransportForNewTasks
					: getRuntimeAgentSessionTransport(agentId),
		}),
		readDefaultTaskAgentPermissionMode: async (scope) =>
			resolveEffectiveTaskAgentPermissionMode(
				undefined,
				(await deps.loadScopedRuntimeConfig(scope)).agentAutonomousModeEnabled,
			),
		readStartupEnvironmentFingerprint: async (scope, request) => {
			const config = await deps.loadScopedRuntimeConfig(scope);
			return JSON.stringify(
				resolveAgentCommand({ ...config, selectedAgentId: request.agentId ?? config.selectedAgentId }),
			);
		},
		readState: async (scope) => {
			const state = await loadPersistedWorkspaceStateById(scope.workspaceId);
			const terminal = await deps.getScopedTerminalManager(scope);
			const acp = await deps.getScopedAcpTaskSessionService(scope);
			const sessions = { ...state.sessions };
			for (const summary of [
				...(typeof terminal.listSummaries === "function" ? terminal.listSummaries() : []),
				...acp.listSummaries(),
			]) {
				const existing = sessions[summary.taskId];
				if (
					isNeverStartedPlaceholderWithoutRuntimeIdentity(summary) &&
					existing &&
					!isNeverStartedPlaceholderWithoutRuntimeIdentity(existing)
				) {
					continue;
				}
				const card = findWorkspaceBoardCard(
					state.board,
					summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId,
				);
				sessions[summary.taskId] = card
					? {
							...summary,
							taskConversationSessionMetadata: projectConversationSessionMetadataForMainSessionBinding(
								card,
								summary,
							),
						}
					: summary;
			}
			return { board: state.board, sessions };
		},
		assertOriginalBacklogLaunchOccurred: async (scope, card, sessions) => {
			const pendingBacklogStart = await readBacklogTaskStartReadinessOperation(
				scope.workspaceId,
				card.id,
				card.createdAt,
			);
			if (
				pendingBacklogStart &&
				pendingBacklogStart.review.phase !== "started" &&
				!(await hasVerifiedOriginalBacklogLaunchForAuthorization(scope, pendingBacklogStart, sessions))
			)
				throw new Error("尚未确认原会话已启动，请先完成 Backlog 启动，再创建侧会话。");
		},
		startSession: (scope, request, beforeLaunch, authorization) =>
			runtimeApi.startTaskSession(scope, request, beforeLaunch, undefined, {
				kind: "task_conversation_session_create",
				...authorization,
			}),
		resumeSession: async (scope, summary, beforeLaunch) => {
			const request = await buildTaskConversationSessionDurableResumeRequest(scope, summary);
			if (
				!request ||
				!summary.agentNativeConversationSessionIdentity ||
				!summary.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
			)
				return { ok: false, summary: null, error: "缺少原生身份或原启动设置。" };
			return await runtimeApi.startTaskSession(
				scope,
				{
					...request,
					startInPlanMode: undefined,
					priorAgentConversationResumption: createPriorAgentConversationResumption(
						"durable_task_conversation_session_resume",
					),
				},
				beforeLaunch,
				undefined,
				{ kind: "existing_session_resume", reason: "task_conversation_session_durable_resume" },
			);
		},
		stopResumedSession: async (scope, ownedSummary) => {
			const [terminal, acp] = await Promise.all([
				deps.getScopedTerminalManager(scope),
				deps.getScopedAcpTaskSessionService(scope),
			]);
			const isOwnedGeneration = (summary: RuntimeTaskSessionSummary | null) =>
				Boolean(
					ownedSummary.runtimeSessionIncarnationId &&
						summary?.runtimeSessionIncarnationId === ownedSummary.runtimeSessionIncarnationId &&
						summary.taskId === ownedSummary.taskId,
				);
			const current = acp.getSummary(ownedSummary.taskId) ?? terminal.getSummary(ownedSummary.taskId);
			if (!isOwnedGeneration(current)) return { cancellationRequested: false, processExitConfirmed: false };
			// 补偿只撤销本次活体；跨 await 写 side Stop 会把后来启动的新代一起禁止。
			const currentAcp = acp.getSummary(ownedSummary.taskId);
			if (isOwnedGeneration(currentAcp)) {
				const stopped = await acp.stopTaskSessionForReclamation(ownedSummary.taskId);
				return { cancellationRequested: true, processExitConfirmed: stopped.rootProcessExitConfirmed };
			}
			if (!isOwnedGeneration(terminal.getSummary(ownedSummary.taskId)))
				return { cancellationRequested: false, processExitConfirmed: false };
			const stopped = await terminal.stopTaskSessionAndConfirmExit(ownedSummary.taskId);
			return {
				cancellationRequested: Boolean(stopped.summary),
				processExitConfirmed: stopped.processExitConfirmed,
			};
		},
		verifyAssistantReportOrigin: async (
			scope,
			source,
			nativeMessageIdentity,
			cursor,
			assistantMessageProvenanceSha256,
		) => {
			const metadata = source.taskConversationSessionMetadata;
			const recordedSourceContext = resolveRecordedTaskConversationSessionContextSource(metadata);
			const sourceSessionId = recordedSourceContext.taskConversationSessionId;
			if (!metadata || !sourceSessionId || !source.agentId)
				return { status: "pending", nextCursor: cursor, notice: "缺少创建时的原生来源身份，等待补证。" };
			const state = await loadPersistedWorkspaceStateById(scope.workspaceId);
			const identity = resolveObservedTaskConversationSessionContextSourceIdentity(
				metadata,
				state.sessions[sourceSessionId],
			);
			if (!identity)
				return { status: "pending", nextCursor: cursor, notice: "缺少创建时的原生来源身份，等待补证。" };
			const card = findWorkspaceBoardCard(state.board, metadata.workspaceTaskId);
			const recordedSource: RuntimeTaskSessionSummary = {
				...source,
				...(state.sessions[sourceSessionId] ?? {}),
				taskId: sourceSessionId,
				agentId: source.agentId,
				taskConversationSessionMetadata: { ...metadata, workspaceTaskId: metadata.workspaceTaskId },
				agentNativeConversationSessionIdentity: { ...identity, observedAt: metadata.sideSessionCreatedAt ?? 0 },
			};
			const history = await loadTaskConversationHistoryPage({
				card,
				sessions: { [sourceSessionId]: recordedSource },
				request: { workspaceTaskId: metadata.workspaceTaskId, taskConversationSessionId: sourceSessionId, cursor },
			});
			if (history.availability === "unavailable")
				return {
					status: "pending",
					nextCursor: null,
					notice: history.notice ?? "来源历史暂不可读，未把未知声明当作本会话回报。",
				};
			if (history.availability !== "available")
				return {
					status: "pending",
					nextCursor: cursor,
					notice: history.notice ?? "来源历史暂不可读，未把未知声明当作本会话回报。",
				};
			if (
				history.messages.some(
					(message) =>
						message.role === "assistant" &&
						(message.meta?.nativeMessageIdentity === nativeMessageIdentity ||
							(assistantMessageProvenanceSha256 &&
								computeAssistantMessageProvenanceSha256(message) === assistantMessageProvenanceSha256)),
				)
			)
				return { status: "inherited", nextCursor: null };
			if (
				!history.nextCursor ||
				history.messages.some(
					(message) => message.createdAt > 0 && message.createdAt <= (metadata.sideSessionCreatedAt ?? 0),
				)
			)
				return { status: "verified", nextCursor: null };
			return {
				status: "pending",
				nextCursor: history.nextCursor,
				notice: "正在分页核对创建时原生来源历史，未投递尚未证明归属的声明。",
			};
		},
		readHistory: (scope, request) =>
			runtimeApi.getTaskConversationHistoryPage(scope, request, { skipHistoryCacheWriteThrough: true }),
		enqueueReport: (scope, request) =>
			runtimeApi.enqueueAgentIdleGatedProgrammaticTaskChatMessage(scope, request, {
				messageInitiator: "session_report",
				decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
			}),
		cancelReport: async (scope, taskId, idempotencyKey) => {
			await runtimeApi.cancelTaskChatDelivery(scope, { taskId, idempotencyKey });
		},
		readReportAcceptance: async (scope, taskId, idempotencyKey) => {
			const record = findTaskMessageInjectionRecord(
				await readTaskMessageInjectionLedger(
					getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(scope.workspaceId)),
				),
				taskId,
				idempotencyKey,
			);
			if (!record) return null;
			if (record.codex_native_prompt_delivery_operation?.historicalAcceptanceEvidence) return "accepted";
			if (
				record.terminal_delivery_status === "delivered_and_submit_confirmed" ||
				record.terminal_delivery_status === "delivered_queued_behind_active_agent_turn"
			)
				return "accepted";
			return record.terminal_delivery_status === "delivery_failed" ? "failed" : "pending";
		},
	});
	const taskFileDownloads = createTaskFileDownloadService((scope, input) =>
		runtimeApi.getTaskConversationHistoryPage(scope, input, { skipHistoryCacheWriteThrough: true }),
	);
	// 程序化消息（空闲投递队列与即时 task message 共用）唤醒不在跑的会话。判据分两层：
	//   - 会话层：纯谓词 resolveInactivityReclaimedAgentSessionWakeEligibility。默认只认「被看板空闲回收、
	//     记录干净」；协作会话与交接后主会话的即时消息沿用该路径既有的宽口径（见 mode 的说明）。
	//   - 任务层：项目合并冻结、Done / 搁置 / 换代 / 跨实例围栏、接任暂停、显式 Stop。closure 锁内核一次
	//     （与结案、迁出互斥），进程真正启动前再核一次——准备期间到达的 Stop 或结案会取消这次启动。
	// 只有确定性的拒绝才记 ineligible；读盘等其他异常记 failed 并保留原文，便于排查。
	// 唤醒本身复用答案投递的回收唤醒链路，成因为 programmatic_task_message_delivery_wake。
	async function assertNativeChatAction(scope: RuntimeTrpcWorkspaceScope, taskId: string) {
		const card = assertTaskAllowsExecution(await loadWorkspaceBoardById(scope.workspaceId), taskId);
		if (
			card?.sessionTransportSwitch ||
			!card ||
			isTaskMainSessionHandoverSuspendingAutomaticActions(card) ||
			currentNativeChatSwitch(scope.workspaceId, taskId) ||
			(await isTaskSessionPendingProjectConsolidation(scope.workspaceId, taskId))
		)
			throw new Error("当前任务正在切换或不可写。");
		await conversationSessions.assertAutomaticSessionResumeNotExplicitlyStopped(scope, taskId);
	}
	const wakeInactivityReclaimedTaskSessionForProgrammaticMessageDelivery = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		sessionEligibilityMode: ProgrammaticMessageDeliveryWakeSessionEligibilityMode = "clean_inactivity_reclamation",
		expected?: RuntimeTaskChatSendRequest["expectedRecovery"],
	): Promise<InactivityReclaimedTaskSessionProgrammaticWakeOutcome> => {
		// 真人消息沿用答案投递的成因（人刚做出动作，可清自动重启熔断计数），与协作会话的真人消息一致。
		const wakeCause: ReclaimedTaskSessionDeliveryWakeCause =
			expected || sessionEligibilityMode === "any_non_live_session_on_human_message"
				? "pending_user_decision_answer_delivery_wake"
				: "programmatic_task_message_delivery_wake";
		const readSummary = async () => {
			const acp = await deps.getScopedAcpTaskSessionService(workspaceScope);
			const terminal = await deps.getScopedTerminalManager(workspaceScope);
			const current = acp.getSummary(taskId);
			// 冷恢复在启动闸前注册的临时项可能已带原生 ID，尚无代次和进程，不能覆盖原代的退出证明。
			const placeholder =
				expected &&
				current &&
				current.pid == null &&
				!current.runtimeSessionIncarnationId &&
				!current.startedAt &&
				resolveSessionFacets(current).liveness === "none" &&
				(!current.agentNativeConversationSessionIdentity ||
					current.agentNativeConversationSessionIdentity.nativeSessionId === expected.nativeSessionId);
			return (
				resolvePreferredTaskSessionSummary(
					placeholder ? undefined : current,
					terminal.getSummary(taskId),
					(await loadPersistedWorkspaceStateById(workspaceScope.workspaceId)).sessions[taskId],
				) ?? null
			);
		};
		const assertSameReclaimedSession = (summary: RuntimeTaskSessionSummary | null) => {
			if (!expected) return;
			if (
				!summary ||
				!isLocalNativeChatSession(summary) ||
				summary.taskId !== taskId ||
				summary.runtimeSessionIncarnationId !== expected.runtimeSessionIncarnationId ||
				summary.sessionTransport !== expected.sessionTransport ||
				summary.agentSessionRuntimeReclamationOutcome?.sessionTransport !== expected.sessionTransport ||
				summary.agentNativeConversationSessionIdentity?.nativeSessionId !== expected.nativeSessionId ||
				resolveSessionFacets(summary).liveness !== "exited" ||
				!resolveInactivityReclaimedAgentSessionWakeEligibility(summary).eligible
			)
				throw new Error("原会话的回收证据已变化，未恢复或发送。");
		};
		const resolveTaskLevelIneligibility = async (
			hostTaskId: string,
		): Promise<
			| "project_consolidation_pending"
			| "task_execution_prohibited"
			| "main_session_handover_suspending_automatic_actions"
			| "explicitly_stopped"
			| null
		> => {
			if (
				(await isTaskSessionPendingProjectConsolidation(workspaceScope.workspaceId, hostTaskId)) ||
				(hostTaskId !== taskId &&
					(await isTaskSessionPendingProjectConsolidation(workspaceScope.workspaceId, taskId)))
			)
				return "project_consolidation_pending";
			let card: ReturnType<typeof assertTaskAllowsExecution>;
			try {
				card = assertTaskAllowsExecution(await loadWorkspaceBoardById(workspaceScope.workspaceId), hostTaskId);
			} catch (error) {
				if (isTaskConversationSessionExecutionProhibitedError(error)) return "task_execution_prohibited";
				throw error;
			}
			if (isTaskMainSessionHandoverSuspendingAutomaticActions(card))
				return "main_session_handover_suspending_automatic_actions";
			for (const sessionId of new Set([hostTaskId, taskId])) {
				try {
					await conversationSessions.assertAutomaticSessionResumeNotExplicitlyStopped(workspaceScope, sessionId);
				} catch (error) {
					if (isTaskConversationSessionExecutionProhibitedError(error)) return "explicitly_stopped";
					throw error;
				}
			}
			return null;
		};
		let outcome: InactivityReclaimedTaskSessionProgrammaticWakeOutcome = {
			outcome: "ineligible",
			reason: "session_not_found",
		};
		const rejection = await serializeSessionStartupAgainstTaskClosure(
			workspaceScope,
			async () => {
				const summary = await readSummary();
				return summary ? (summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId) : null;
			},
			async () => {
				try {
					const summary = await readSummary();
					assertSameReclaimedSession(summary);
					if (!summary) return null;
					if (resolveSessionFacets(summary).liveness === "live") {
						outcome = { outcome: "already_live" };
						return null;
					}
					const hostTaskId = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
					// 认领导入、本机尚未首次启动的主会话没有本代回收记录，由卡上的认领记录作证（731ea）。
					const hostCard = findWorkspaceBoardCard(
						await loadWorkspaceBoardById(workspaceScope.workspaceId),
						hostTaskId,
					);
					if (
						currentNativeChatSwitch(workspaceScope.workspaceId, taskId) ||
						(hostCard?.id === taskId && hostCard.sessionTransportSwitch)
					)
						throw new Error("原生通道尚未确定，未自动恢复。");
					const eligibility = resolveInactivityReclaimedAgentSessionWakeEligibility(
						summary,
						sessionEligibilityMode,
						{
							peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch:
								hostCard !== null &&
								isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch(hostCard, summary),
							hostCardRecordsMainSessionLaunch:
								hostCard !== null &&
								summary.taskId === resolveMainTaskConversationSessionId(hostCard) &&
								!isTaskCardMainSessionNeverSuccessfullyLaunched(hostCard, summary),
						},
					);
					if (!eligibility.eligible) {
						outcome = { outcome: "ineligible", reason: eligibility.reason };
						return null;
					}
					const taskLevelIneligibility = await resolveTaskLevelIneligibility(hostTaskId);
					if (taskLevelIneligibility) {
						outcome = { outcome: "ineligible", reason: taskLevelIneligibility };
						return null;
					}
					const assertWakeStillAllowedBeforeAgentProcessLaunch = async () => {
						if (expected) assertSameReclaimedSession(await readSummary());
						const reason = await resolveTaskLevelIneligibility(hostTaskId);
						if (reason) throw new Error(`消息唤醒在进程启动前取消：${reason}`);
					};
					let woken = false;
					let wakeError: unknown = null;
					let wakeStartFailureMessage: string | null = null;
					try {
						if (usesStructuredConversationService(resolveRuntimeAgentSessionTransportFromSummary(summary))) {
							const acpService = await deps.getScopedAcpTaskSessionService(workspaceScope);
							woken = await withCommittedTransport(
								workspaceScope.workspaceId,
								taskId,
								resolveRuntimeAgentSessionTransportFromSummary(summary),
								() =>
									acpService.resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery(
										taskId,
										wakeCause,
										assertWakeStillAllowedBeforeAgentProcessLaunch,
									),
							);
							if (!woken) {
								// Kanban 完整重启后 ACP 的内存启动请求已丢失：与答案投递相同，经 durable 续跑请求重建。
								const resumeRequest = await buildTaskConversationSessionDurableResumeRequest(
									workspaceScope,
									summary,
								);
								if (usesStructuredConversationService(resumeRequest?.requestedAgentSessionTransport)) {
									const response = await runtimeApi.startTaskSession(
										workspaceScope,
										withReclaimedTaskSessionDeliveryWakeCause(resumeRequest, wakeCause),
										assertWakeStillAllowedBeforeAgentProcessLaunch,
										undefined,
										{ kind: "existing_session_resume", reason: "programmatic_or_human_message_wake" },
									);
									woken = response.ok;
									if (!response.ok && response.error) wakeStartFailureMessage = response.error;
								}
							}
						} else {
							woken = await resumeTerminalTaskSessionForPendingUserDecisionAnswerDeliveryWithoutClosureLock(
								workspaceScope,
								taskId,
								wakeCause,
								assertWakeStillAllowedBeforeAgentProcessLaunch,
								(failureMessage) => {
									wakeStartFailureMessage = failureMessage;
								},
							);
						}
					} catch (error) {
						wakeError = error;
					}
					if (woken) {
						outcome = { outcome: "woken" };
						return null;
					}
					// 启动被取消（准备期间到达的 Stop、结案等）时如实归为不合格，而不是笼统的失败。
					const reasonAfterFailedWake = await resolveTaskLevelIneligibility(hostTaskId).catch(() => null);
					outcome = reasonAfterFailedWake
						? { outcome: "ineligible", reason: reasonAfterFailedWake }
						: {
								outcome: "failed",
								error:
									wakeError !== null
										? wakeError instanceof Error
											? wakeError.message
											: String(wakeError)
										: (wakeStartFailureMessage ?? "续跑请求无法重建，或启动后未进入运行。"),
							};
				} catch (error) {
					outcome = { outcome: "failed", error: error instanceof Error ? error.message : String(error) };
				}
				return null;
			},
			(error) => error,
		);
		if (rejection !== null) {
			// closure 锁内拒绝：任务已结案或被跨实例迁出围栏时属于执行资格问题；取锁或读盘失败如实记 failed。
			const summary = await readSummary().catch(() => null);
			const hostTaskId = summary?.taskConversationSessionMetadata?.workspaceTaskId ?? summary?.taskId ?? taskId;
			const prohibited = await loadWorkspaceBoardById(workspaceScope.workspaceId)
				.then((board) => {
					assertTaskAllowsExecution(board, hostTaskId);
					return false;
				})
				.catch((error) => isTaskConversationSessionExecutionProhibitedError(error));
			return prohibited
				? { outcome: "ineligible", reason: "task_execution_prohibited" }
				: { outcome: "failed", error: rejection };
		}
		return outcome;
	};
	const runtimeApi: RuntimeTrpcContext["runtimeApi"] = {
		wakeInactivityReclaimedTaskSessionForProgrammaticMessageDelivery,
		listTaskDirectory: taskFileDownloads.listDirectory,
		getTaskMainSessionPlan: taskFileDownloads.getMainSessionPlan,
		openTaskFileDownload: taskFileDownloads.openDownload,
		lookupTaskConversationSessionCreation: (scope, input) => conversationSessions.lookupCreation(scope, input),
		renameTaskConversationSession: (scope, input) => conversationSessions.rename(scope, input),
		previewTaskConversationSession: (scope, input, evidence) => conversationSessions.preview(scope, input, evidence),
		createTaskConversationSession: (scope, input, evidence) => conversationSessions.create(scope, input, evidence),
		listTaskConversationSessions: (scope, input) => conversationSessions.list(scope, input.taskId),
		getTaskConversationSession: (scope, input) => conversationSessions.get(scope, input),
		resumeTaskConversationSession: (scope, input, evidence) => conversationSessions.resume(scope, input, evidence),
		reportTaskConversationSession: (scope, input, evidence) => conversationSessions.report(scope, input, evidence),
		reconcileTaskConversationSessionOperations: async () => {
			await reconcileAutomaticTaskNameBackfills(deps.broadcastRuntimeWorkspaceStateUpdated);
			await conversationSessions.reconcileAll();
		},
		closeTaskConversationSessionOperations: () => conversationSessions.close(),
		isTaskConversationSessionReportExecutionAllowed: (scope, origin) =>
			conversationSessions.isReportExecutionAllowed(scope, origin),
		recordExplicitTaskConversationSessionStart: (scope, sessionId) =>
			conversationSessions.recordExplicitSessionStart(scope, sessionId),

		loadConfig: async (workspaceScope) => {
			const activeRuntimeConfig = deps.getActiveRuntimeConfig?.();
			if (!workspaceScope && !activeRuntimeConfig) {
				throw new Error("No active runtime config provider is available.");
			}
			let scopedRuntimeConfig: RuntimeConfigState;
			if (workspaceScope) {
				scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
			} else if (activeRuntimeConfig) {
				scopedRuntimeConfig = activeRuntimeConfig;
			} else {
				throw new Error("No active runtime config provider is available.");
			}
			return buildConfigResponse(scopedRuntimeConfig);
		},
		saveConfig: async (workspaceScope, input) => {
			const parsed = parseRuntimeConfigSaveRequest(input);
			let nextRuntimeConfig: RuntimeConfigState;
			if (workspaceScope) {
				nextRuntimeConfig = await updateRuntimeConfig(workspaceScope.workspacePath, parsed);
			} else {
				const activeRuntimeConfig = deps.getActiveRuntimeConfig?.();
				if (!activeRuntimeConfig) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "No active runtime config is available.",
					});
				}
				nextRuntimeConfig = await updateGlobalRuntimeConfig(activeRuntimeConfig, parsed);
			}
			if (workspaceScope && workspaceScope.workspaceId === deps.getActiveWorkspaceId()) {
				deps.setActiveRuntimeConfig(nextRuntimeConfig);
			} else if (workspaceScope) {
				// 非活跃项目作用域保存同样会修改全局字段（如 antigravityAutoCompactOverride），
				// 需保留活跃项目自己的 projectConfigPath 与 shortcuts，同时刷新其余全局字段缓存。
				const currentActiveRuntimeConfig = deps.getActiveRuntimeConfig?.();
				if (currentActiveRuntimeConfig) {
					deps.setActiveRuntimeConfig({
						...nextRuntimeConfig,
						projectConfigPath: currentActiveRuntimeConfig.projectConfigPath,
						shortcuts: currentActiveRuntimeConfig.shortcuts,
					});
				}
			}
			if (!workspaceScope) {
				deps.setActiveRuntimeConfig(nextRuntimeConfig);
			}
			if (workspaceScope)
				(await deps.getScopedTerminalManager(workspaceScope)).reconcileAutomaticFailureContinuationSettings?.(
					nextRuntimeConfig.autoContinueOnConnectionDropEnabled,
					nextRuntimeConfig.codexModelCapacityErrorAutoContinuationEnabled ?? true,
				);
			// 只要本次保存显式携带 selectedAgentId 即失效缓存并通知状态流（hub 侧按序列化载荷去重），
			// 不依赖可能陈旧的 activeRuntimeConfig 内存副本做差值对比。
			if (parsed.selectedAgentId !== undefined) {
				deps.onGlobalConfigSaved?.();
			}
			return buildConfigResponse(nextRuntimeConfig);
		},
		// 阶段目标只允许写调用者所属的当前对话，主卡与旁支对话分别保存。
		setCurrentWorkPhaseGoal: async (workspaceScope, input, evidence) => {
			const intent = await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
				taskMutationIntentKind: "kanban_cli_task_set_current_work_phase_goal",
				kanbanRequestOriginActorEvidence: evidence,
			});
			const actor = intent.resolvedKanbanActor;
			if (
				actor.kanbanActorKind !== "kanban_board_card_work_unit" ||
				actor.actingKanbanBoardCardWorkUnit.workspaceId !== workspaceScope.workspaceId
			) {
				throw new TRPCError({ code: "FORBIDDEN", message: "当前调用环境没有可解析的 Task 身份。" });
			}
			const taskId = actor.actingKanbanBoardCardWorkUnit.taskId;
			const conversationId = intent.actorKanbanTaskConversationSessionId ?? taskId;
			const acp = await deps.getScopedAcpTaskSessionService(workspaceScope);
			const terminal = await deps.getScopedTerminalManager(workspaceScope);
			const acpSummary = acp.getSummary(conversationId);
			const summary = acpSummary ?? terminal.getSummary(conversationId);
			const nativeId = summary?.agentNativeConversationSessionIdentity?.nativeSessionId;
			if (
				!summary ||
				resolveSessionCategoryAndAttributedTaskCardId(summary).attributedTaskCardId !== taskId ||
				(intent.actorNativeConversationSessionIdentity &&
					intent.actorNativeConversationSessionIdentity.nativeConversationSessionId !== nativeId)
			) {
				throw new TRPCError({ code: "FORBIDDEN", message: "当前对话身份缺失或不属于当前 Task。" });
			}
			const goal =
				input.goal === null
					? null
					: {
							goalText: input.goal,
							source: "agent_explicit_declaration" as const,
							updatedAt: Math.max(Date.now(), (summary.agentCurrentWorkPhaseGoalInvalidatedAt ?? 0) + 1),
							owningNativeConversationSessionId: nativeId ?? null,
							owningKanbanTaskConversationSessionId: conversationId,
							owningRuntimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
						};
			const updated = acpSummary
				? acp.applyCurrentWorkPhaseGoal(conversationId, goal)
				: terminal.applyCurrentWorkPhaseGoal(conversationId, goal);
			if (updated?.agentWorkProgressEntries?.length)
				await mutateWorkspaceState(workspaceScope.workspacePath, intent, (state) => ({
					board: state.board,
					sessions: { ...state.sessions, [conversationId]: updated },
					value: true,
				}));
			return {
				ok: true,
				summary: updated,
				taskMetadataReviewReminder:
					"阶段目标兼容入口可继续使用；建议改用 record-current-task-progress 增量记录结果，发现或方案可写入 --subtitle，主标题保留原始问题。",
			};
		},

		// INTEGRATION-POINT(Task Force, REA-29)：未来由启发式触发的分身复用本接口与来源、幂等约束，不新增主会话催报回合；Rewind 独立见 REA-28。
		recordCurrentTaskProgress: async (scope, input, evidence) => {
			const intent = await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
				taskMutationIntentKind: "kanban_cli_task_record_current_task_progress",
				kanbanRequestOriginActorEvidence: evidence,
			});
			const actor = intent.resolvedKanbanActor;
			if (
				actor.kanbanActorKind !== "kanban_board_card_work_unit" ||
				actor.actingKanbanBoardCardWorkUnit.workspaceId !== scope.workspaceId
			)
				throw new TRPCError({ code: "FORBIDDEN", message: "当前调用环境没有可解析的 Task 身份。" });
			const taskIdentity = actor.actingKanbanBoardCardWorkUnit;
			const conversationId = intent.actorKanbanTaskConversationSessionId ?? taskIdentity.taskId;
			const acp = await deps.getScopedAcpTaskSessionService(scope);
			const terminal = await deps.getScopedTerminalManager(scope);
			const getSummary = () => acp.getSummary(conversationId) ?? terminal.getSummary(conversationId);
			const result = await mutateWorkspaceState(scope.workspacePath, intent, (state) => {
				const card = findWorkspaceBoardCard(state.board, taskIdentity.taskId);
				const liveSummary = getSummary();
				const summary = liveSummary
					? {
							...liveSummary,
							agentWorkProgressEntries: preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot(
								state.sessions[conversationId]?.agentWorkProgressEntries,
								liveSummary.agentWorkProgressEntries,
							),
						}
					: null;
				const nativeId = summary?.agentNativeConversationSessionIdentity?.nativeSessionId;
				if (
					!card ||
					card.createdAt !== taskIdentity.taskIncarnationCreatedAtEpochMs ||
					!summary ||
					resolveSessionCategoryAndAttributedTaskCardId(summary).attributedTaskCardId !== taskIdentity.taskId ||
					(intent.actorNativeConversationSessionIdentity &&
						(intent.actorNativeConversationSessionIdentity.nativeConversationSessionId !== nativeId ||
							intent.actorNativeConversationSessionIdentity.conversationSessionHostKanbanAgentId !==
								summary.agentNativeConversationSessionIdentity?.sourceAgentId))
				)
					throw new TRPCError({ code: "FORBIDDEN", message: "Task 或当前对话身份已失效。" });
				if (
					(input.taskTitle !== undefined ||
						input.taskSubtitle !== undefined ||
						input.taskDescription !== undefined ||
						(input.deliveryObjectiveMutations?.length ?? 0) > 0) &&
					resolveMainTaskConversationSessionId(card) !== conversationId
				)
					throw new TRPCError({
						code: "FORBIDDEN",
						message: "旁支会话只能维护自己的进展，任务概况与交付目标由主会话维护。",
					});
				const { request, fingerprint } = resolveProgressRequest(input, card, summary);
				const progressEntryId = request.progressEntryId;
				let entries: ReturnType<typeof advanceAgentWorkProgress>;
				try {
					entries = advanceAgentWorkProgress(summary, request, fingerprint, Date.now());
				} catch (error) {
					throw new TRPCError({
						code: "CONFLICT",
						message: error instanceof Error ? error.message : "进展更新冲突。",
					});
				}
				if (entries === summary.agentWorkProgressEntries)
					return { board: state.board, value: { summary, progressEntryId, replayed: true }, save: false };
				const hasCardUpdate =
					input.taskTitle !== undefined ||
					input.taskSubtitle !== undefined ||
					input.taskDescription !== undefined ||
					(input.deliveryObjectiveMutations?.length ?? 0) > 0;
				if (hasCardUpdate && input.expectedTaskCardUpdatedAt !== card.updatedAt)
					throw new TRPCError({
						code: "CONFLICT",
						message:
							"任务概况已被其他操作更新，请用 task get-current-task 读取最新 task.updatedAt，保留后来的修改后再提交。",
					});
				let nextPhases: RuntimeTaskDeliveryObjectivePhase[] | undefined;
				if (input.deliveryObjectiveMutations?.length) {
					const owningColumn = state.board.columns.find((col) => col.cards.some((c) => c.id === card.id));
					if (owningColumn?.id === "trash") {
						throw new TRPCError({ code: "FORBIDDEN", message: "Done 列任务卡为只读，不能修改跨轮交付目标。" });
					}
					try {
						assertTaskCardAllowsExecutionUnderPeerInstanceOwnershipTransfer(card);
					} catch (error) {
						throw new TRPCError({
							code: "FORBIDDEN",
							message: error instanceof Error ? error.message : "任务已迁出或处于认领围栏，拒绝修改交付目标。",
						});
					}
					try {
						nextPhases = mutateTaskDeliveryObjectivePhases(
							card.taskDeliveryObjectivePhases,
							input.deliveryObjectiveMutations,
							"worker",
							Date.now(),
						);
					} catch (error) {
						throw new TRPCError({
							code: "BAD_REQUEST",
							message: error instanceof Error ? error.message : "交付目标更新失败。",
						});
					}
				}
				const cardMutationTime = Math.max(Date.now(), card.updatedAt + 1);
				let board: RuntimeBoardData =
					input.taskTitle !== undefined || input.taskSubtitle !== undefined || input.taskDescription !== undefined
						? updateTask(
								state.board,
								card.id,
								buildRuntimeUpdateTaskInputFromThreeStateTaskCardFieldValuePatch(card, {
									title: input.taskTitle,
									taskSubtitle: input.taskSubtitle,
									taskDescription: input.taskDescription,
								}),
								cardMutationTime,
							).board
						: state.board;
				if (nextPhases !== undefined) {
					board = {
						...board,
						columns: board.columns.map((column) => ({
							...column,
							cards: column.cards.map((candidate) =>
								candidate.id === card.id
									? {
											...candidate,
											taskDeliveryObjectivePhases: nextPhases,
											updatedAt: Math.max(cardMutationTime, candidate.updatedAt),
										}
									: candidate,
							),
						})),
					};
				}
				const next = { ...summary, agentWorkProgressEntries: entries };
				return {
					board,
					sessions: { ...state.sessions, [conversationId]: next },
					value: { summary: next, progressEntryId, replayed: false },
				};
			});
			const entries = result.value.summary.agentWorkProgressEntries ?? [];
			const summary = acp.getSummary(conversationId)
				? acp.applyCurrentWorkProgress(conversationId, entries)
				: terminal.applyCurrentWorkProgress(conversationId, entries);
			if (result.saved) await deps.broadcastRuntimeWorkspaceStateUpdated?.(scope.workspaceId, scope.workspacePath);
			return {
				ok: true,
				summary: summary ?? result.value.summary,
				progressEntryId: result.value.progressEntryId,
				replayed: result.value.replayed,
				currentProgressEntryId:
					findCurrentAgentWorkProgress(summary ?? result.value.summary)?.progressEntryId ?? null,
				taskMetadataReviewReminder:
					"保留主标题中的原始问题，仅在目标变化或原名失准时改名。发现、方案或结果可随进展用 --subtitle 更新，范围变化同步独立简介。",
			};
		},
		getTaskLongRunningProgressSnapshot: async (
			scope,
			input: RuntimeTaskLongRunningProgressSnapshotRequest,
			options?: {
				workUnitRelationReadApi?: Pick<
					ReturnType<typeof createWorkUnitRelationReadApi>,
					"getDirectlyRelatedTaskPreviewPage"
				>;
			},
		): Promise<RuntimeTaskLongRunningProgressSnapshotResponse> => {
			const persistedState = await loadPersistedWorkspaceStateById(scope.workspaceId);
			const board = persistedState.board;
			const persistedSessions = persistedState.sessions;
			const card = findWorkspaceBoardCard(board, input.taskId);
			if (!card) {
				throw new TRPCError({ code: "NOT_FOUND", message: `未找到任务：${input.taskId}` });
			}
			if (
				input.expectedTaskIncarnationCreatedAtEpochMs !== undefined &&
				input.expectedTaskIncarnationCreatedAtEpochMs !== card.createdAt
			) {
				throw new TRPCError({ code: "CONFLICT", message: "任务代次已变化，请刷新后重试。" });
			}
			const mainConversationId = resolveMainTaskConversationSessionId(card);
			// 严禁在只读进度快照查询中拉起/水合未加载项目的会话管理器；仅 peek 已加载管理器，未加载项目只读持久化快照。
			const acp = deps.peekScopedAcpTaskSessionService?.(scope) ?? null;
			const terminal = deps.peekScopedTerminalManager?.(scope) ?? null;
			const liveSummary = acp?.getSummary(mainConversationId) ?? terminal?.getSummary(mainConversationId) ?? null;
			const rawPersistedSummary = persistedSessions[mainConversationId] ?? null;
			// 未加载项目无活体进程：经离线重建清除仅活进程有效的瞬态标记（输入框争用、Codex 回合核验、park 等待等），并把死进程 agent 回合降级为中断，绝不谎报仍在运行。
			const reconstructedPersistedSummary = rawPersistedSummary
				? (() => {
						const base = reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess(
							rawPersistedSummary,
							{ logsReconciliation: false },
						);
						return {
							...base,
							terminalDeliveryContention: null,
							codexNativeTurnVerificationPending: null,
							awaitingDispatchedBackgroundWork: null,
						};
					})()
				: null;
			const summary = liveSummary
				? {
						...liveSummary,
						agentWorkProgressEntries: preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot(
							rawPersistedSummary?.agentWorkProgressEntries,
							liveSummary.agentWorkProgressEntries,
						),
						agentNativePlanSnapshot: preservePersistedAgentNativePlanSnapshotAgainstStaleSnapshot(
							rawPersistedSummary?.agentNativePlanSnapshot,
							liveSummary.agentNativePlanSnapshot,
						),
					}
				: reconstructedPersistedSummary;
			const mergedSessions: Record<string, RuntimeTaskSessionSummary> = { ...persistedSessions };
			if (terminal) {
				for (const item of terminal.listSummaries()) mergedSessions[item.taskId] = item;
			}
			if (acp) {
				for (const item of acp.listSummaries()) mergedSessions[item.taskId] = item;
			}
			const snapshot = await buildTaskLongRunningProgressSnapshot({
				workspaceId: scope.workspaceId,
				board,
				summary,
				allWorkspaceSessions: mergedSessions,
				taskId: card.id,
				expectedTaskIncarnationCreatedAtEpochMs: input.expectedTaskIncarnationCreatedAtEpochMs,
				workUnitRelationReadApi: options?.workUnitRelationReadApi,
			});
			if (!snapshot) {
				throw new TRPCError({ code: "NOT_FOUND", message: `未找到任务进度快照：${input.taskId}` });
			}
			return snapshot;
		},
		mutateTaskDeliveryObjectives: async (
			scope,
			input: RuntimeMutateTaskDeliveryObjectivesRequest,
			evidence,
		): Promise<RuntimeMutateTaskDeliveryObjectivesResponse> => {
			const intent = await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
				taskMutationIntentKind: "kanban_task_mutate_delivery_objectives",
				kanbanRequestOriginActorEvidence: evidence,
			});
			const actor = intent.resolvedKanbanActor;
			const isHumanWebActor =
				actor.kanbanActorKind === "kanban_web_ui_user_gesture_with_verified_page_load_nonce" ||
				actor.kanbanActorKind ===
					"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation";
			if (
				!isHumanWebActor &&
				(actor.kanbanActorKind !== "kanban_board_card_work_unit" ||
					actor.actingKanbanBoardCardWorkUnit.workspaceId !== scope.workspaceId ||
					actor.actingKanbanBoardCardWorkUnit.taskId !== input.taskId)
			) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "仅当前任务主会话或人工用户可修改本任务的跨轮交付目标，禁止越权覆写其他活跃任务。",
				});
			}
			const effectiveWriterRole = isHumanWebActor
				? "user"
				: input.writerRole === "user"
					? "worker"
					: input.writerRole;
			const acpForAgentAuth = isHumanWebActor ? null : (deps.peekScopedAcpTaskSessionService?.(scope) ?? null);
			const terminalForAgentAuth = isHumanWebActor ? null : (deps.peekScopedTerminalManager?.(scope) ?? null);
			const mutated = await mutateWorkspaceState(scope.workspacePath, intent, (state) => {
				const owningColumn = state.board.columns.find((col) => col.cards.some((c) => c.id === input.taskId));
				const card = owningColumn?.cards.find((c) => c.id === input.taskId);
				if (!card || !owningColumn)
					throw new TRPCError({ code: "NOT_FOUND", message: `未找到任务：${input.taskId}` });
				if (owningColumn.id === "trash") {
					throw new TRPCError({ code: "FORBIDDEN", message: "Done 列任务卡为只读，不能修改跨轮交付目标。" });
				}
				try {
					assertTaskCardAllowsExecutionUnderPeerInstanceOwnershipTransfer(card);
				} catch (error) {
					throw new TRPCError({
						code: "FORBIDDEN",
						message: error instanceof Error ? error.message : "任务已迁出或处于认领围栏，拒绝修改交付目标。",
					});
				}
				if (actor.kanbanActorKind === "kanban_board_card_work_unit") {
					if (card.createdAt !== actor.actingKanbanBoardCardWorkUnit.taskIncarnationCreatedAtEpochMs) {
						throw new TRPCError({ code: "FORBIDDEN", message: "任务代次已变化，拒绝写入跨轮交付目标。" });
					}
					const mainConversationId = resolveMainTaskConversationSessionId(card);
					const callerConversationId = intent.actorKanbanTaskConversationSessionId ?? input.taskId;
					if (mainConversationId !== callerConversationId) {
						throw new TRPCError({ code: "FORBIDDEN", message: "仅当前任务主会话可修改跨轮交付目标。" });
					}
					const activeSummary =
						acpForAgentAuth?.getSummary(callerConversationId) ??
						terminalForAgentAuth?.getSummary(callerConversationId) ??
						state.sessions[callerConversationId] ??
						null;
					const nativeId = activeSummary?.agentNativeConversationSessionIdentity?.nativeSessionId;
					if (
						!activeSummary ||
						resolveSessionCategoryAndAttributedTaskCardId(activeSummary).attributedTaskCardId !== card.id ||
						(intent.actorNativeConversationSessionIdentity &&
							(intent.actorNativeConversationSessionIdentity.nativeConversationSessionId !== nativeId ||
								intent.actorNativeConversationSessionIdentity.conversationSessionHostKanbanAgentId !==
									activeSummary.agentNativeConversationSessionIdentity?.sourceAgentId))
					) {
						throw new TRPCError({
							code: "FORBIDDEN",
							message: "当前主会话或原生身份已失效，拒绝写入跨轮交付目标。",
						});
					}
				}
				if (input.expectedTaskCardUpdatedAt !== card.updatedAt) {
					throw new TRPCError({
						code: "CONFLICT",
						message: "任务概况或目标已被其他操作更新；请读取最新任务后再提交。",
					});
				}
				let nextPhases: RuntimeTaskDeliveryObjectivePhase[];
				try {
					nextPhases = mutateTaskDeliveryObjectivePhases(
						card.taskDeliveryObjectivePhases,
						input.mutations,
						effectiveWriterRole,
						Date.now(),
					);
				} catch (error) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: error instanceof Error ? error.message : "交付目标更新失败。",
					});
				}
				const nextUpdatedAt = Math.max(Date.now(), card.updatedAt + 1);
				const board: RuntimeBoardData = {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((candidate) =>
							candidate.id === card.id
								? { ...candidate, taskDeliveryObjectivePhases: nextPhases, updatedAt: nextUpdatedAt }
								: candidate,
						),
					})),
				};
				return {
					board,
					value: { taskUpdatedAt: nextUpdatedAt, phases: nextPhases },
				};
			});
			if (mutated.saved) await deps.broadcastRuntimeWorkspaceStateUpdated?.(scope.workspaceId, scope.workspacePath);
			return {
				ok: true,
				taskId: input.taskId,
				taskUpdatedAt: mutated.value.taskUpdatedAt,
				phases: mutated.value.phases,
			};
		},
		requestAutomaticTaskNameBackfill: async (scope, input) => {
			const card = findWorkspaceBoardCard(await loadWorkspaceBoardById(scope.workspaceId), input.taskId);
			if (
				!card ||
				card.createdAt !== input.expectedTaskIncarnationCreatedAtEpochMs ||
				(card.taskNameVersion ?? 0) !== input.expectedTaskNameVersion ||
				card.title !== input.expectedTitle ||
				card.prompt !== input.expectedPrompt
			)
				return { ok: false };
			await requestAutomaticTaskNameBackfill(scope, card);
			void reconcileAutomaticTaskNameBackfills(deps.broadcastRuntimeWorkspaceStateUpdated);
			return { ok: true };
		},
		suggestTaskNamesFromTaskDescription: async (_workspaceScope, input, abortSignal) => {
			return await suggestTaskNamesFromTaskDescription(input, { abortSignal });
		},
		startTaskSession: async (
			workspaceScope,
			input,
			beforeAgentProcessLaunch,
			backlogTaskStartReadinessOperationId,
			startAuthorization,
		) => {
			const mainSessionHandoverStart =
				startAuthorization?.kind === "main_session_handover" ? startAuthorization : undefined;
			const startRequestReceivedAt = Date.now();
			let diagnosticTaskId = "(unparsed)";
			let requestedAgentIdForDiagnostics: RuntimeAgentId | null = null;
			let effectiveAgentIdForDiagnostics: RuntimeAgentId | null = null;
			let requestedTerminalColumnsForDiagnostics: number | null = null;
			let requestedTerminalRowsForDiagnostics: number | null = null;
			let startFailurePhase = "parse_request";
			let latestStartedSummaryForDiagnostics: RuntimeTaskSessionSummary | null = null;
			const recordStartDiagnostic = (
				event: TaskSessionStartDiagnosticEvent,
				phase: string,
				error: string | null = null,
				phaseDurationMs?: number,
			): void => {
				const summary = latestStartedSummaryForDiagnostics;
				const facets = summary ? resolveSessionFacets(summary) : null;
				void recordTaskSessionStartDiagnostic({
					event,
					workspaceId: workspaceScope.workspaceId,
					taskId: diagnosticTaskId,
					requestedAgentId: requestedAgentIdForDiagnostics,
					effectiveAgentId: effectiveAgentIdForDiagnostics,
					requestedTerminalColumns: requestedTerminalColumnsForDiagnostics,
					requestedTerminalRows: requestedTerminalRowsForDiagnostics,
					phase,
					elapsedMs: Date.now() - startRequestReceivedAt,
					phaseDurationMs,
					error,
					session:
						summary && facets
							? {
									state: summary.state,
									turnOwner: facets.turnOwner,
									liveness: facets.liveness,
									pid: summary.pid,
									startedAt: summary.startedAt,
									updatedAt: summary.updatedAt,
								}
							: null,
				});
			};
			let currentPhaseStartedAt = Date.now();
			const enterStartPhase = (phase: string) => {
				recordStartDiagnostic("phase_completed", startFailurePhase, null, Date.now() - currentPhaseStartedAt);
				startFailurePhase = phase;
				currentPhaseStartedAt = Date.now();
			};
			try {
				let body = parseTaskSessionStartRequest(input);
				await assertTaskSessionIsNotPendingProjectConsolidation(
					workspaceScope.workspaceId,
					body.workspaceTaskId ?? body.taskId,
				);
				requestedTerminalColumnsForDiagnostics = body.cols ?? null;
				requestedTerminalRowsForDiagnostics = body.rows ?? null;
				const startBoard = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				const directCard = findWorkspaceBoardCard(startBoard, body.taskId);
				if (!mainSessionHandoverStart && !body.workspaceTaskId && directCard?.mainTaskConversationSessionId) {
					const targetId = directCard.mainTaskConversationSessionId;
					const acp = await deps.getScopedAcpTaskSessionService(workspaceScope);
					const manager = await deps.getScopedTerminalManager(workspaceScope);
					const primary = resolvePreferredTaskSessionSummary(
						acp.getSummary(targetId),
						manager.getSummary(targetId),
						(await loadPersistedWorkspaceStateById(workspaceScope.workspaceId)).sessions[targetId],
					);
					if (!primary) return { ok: false, summary: null, error: "当前主会话记录缺失，无法恢复。" };
					const resumed = await buildTaskConversationSessionDurableResumeRequest(workspaceScope, primary);
					if (!resumed) return { ok: false, summary: null, error: "当前主会话无法恢复。" };
					const forwardedStartAuthorization =
						startAuthorization?.kind === "explicit_resume" &&
						(!isPriorAgentConversationResumptionRequested(body) || Boolean(body.prompt?.trim())) &&
						!resolveTaskMainSessionHandoverForDurableTargetResume(directCard, targetId, true)
							? undefined
							: startAuthorization;
					return await runtimeApi.startTaskSession(
						workspaceScope,
						{
							...resumed,
							cols: body.cols,
							rows: body.rows,
							// 调用方给的续跑成因优先（例如 Done 重开），其附带效果与授权核对都依赖它。
							priorAgentConversationResumption:
								body.priorAgentConversationResumption ?? resumed.priorAgentConversationResumption,
							taskSessionStartOriginDeclaredByClient: body.taskSessionStartOriginDeclaredByClient,
						},
						beforeAgentProcessLaunch,
						undefined,
						forwardedStartAuthorization,
					);
				}
				const hostTaskId = body.workspaceTaskId ?? body.taskId;
				const owningCard = findWorkspaceBoardCard(startBoard, hostTaskId);
				const owningCardColumn = getTaskColumnId(startBoard, hostTaskId);
				const owningCardIsInBacklog = owningCardColumn === "backlog";
				if (body.workspaceTaskId && body.taskId !== hostTaskId) {
					if (findWorkspaceBoardCard(startBoard, body.taskId))
						return {
							ok: false,
							summary: null,
							error: "目标会话不属于当前宿主任务，未恢复。",
						};
					const [persistedForOwnership, terminalForOwnership, acpForOwnership] = await Promise.all([
						loadPersistedWorkspaceStateById(workspaceScope.workspaceId),
						deps.getScopedTerminalManager(workspaceScope),
						deps.getScopedAcpTaskSessionService(workspaceScope),
					]);
					const ownershipCandidates = [
						acpForOwnership?.getSummary?.(body.taskId),
						terminalForOwnership?.getSummary?.(body.taskId),
						persistedForOwnership.sessions[body.taskId],
					].filter((candidate): candidate is RuntimeTaskSessionSummary => candidate != null);
					const nonUnownedOwnershipCandidates = ownershipCandidates.filter(
						(candidate) => !isUnownedNeverStartedTerminalPlaceholderSummary(candidate),
					);
					const effectiveOwnershipCandidates =
						nonUnownedOwnershipCandidates.length > 0 ? nonUnownedOwnershipCandidates : ownershipCandidates;
					if (
						effectiveOwnershipCandidates.some(
							(candidate) => !doesConversationSessionBelongToTask(candidate, hostTaskId),
						) ||
						(startAuthorization?.kind === "explicit_resume" && effectiveOwnershipCandidates.length === 0)
					)
						return {
							ok: false,
							summary: null,
							error: "目标会话不属于当前宿主任务，未恢复。",
						};
				}
				const pendingBacklogStart =
					owningCard && !owningCardIsInBacklog
						? await readBacklogTaskStartReadinessOperation(
								workspaceScope.workspaceId,
								owningCard.id,
								owningCard.createdAt,
							)
						: null;
				if (mainSessionHandoverStart) {
					assertTaskMainSessionHandoverStartIsCurrent(
						owningCard,
						owningCardColumn,
						mainSessionHandoverStart,
						body.taskId,
						body.agentId,
					);
					if (
						pendingBacklogStart &&
						pendingBacklogStart.review.phase !== "started" &&
						owningCard?.taskMainSessionHandover?.verifiedBacklogLaunchOperationId !==
							pendingBacklogStart.review.operationId
					)
						throw new Error("原 Backlog 启动证据已变化，未启动接任会话。");
				}
				const reopening = startAuthorization?.kind === "reopen_from_done" ? startAuthorization : undefined;
				const checkDoneReopen = async (card: RuntimeBoardCard | null, column: RuntimeBoardColumnId | null) => {
					if (!reopening) return;
					const operation =
						card &&
						(await readTaskClosureOperation(
							{
								workspaceId: workspaceScope.workspaceId,
								taskId: card.id,
								taskIncarnationCreatedAtEpochMs: card.createdAt,
							},
							reopening.closureOperationId,
						));
					if (
						body.priorAgentConversationResumption?.resumptionCause !== "reopen_task_from_done" ||
						column !== "review" ||
						operation?.reopening?.phase !== "resuming_session" ||
						(card?.taskClosureSummary?.isCurrentlyClosed &&
							operation.closureRecord?.closureRequestId !== card.taskClosureSummary.closureRequestId) ||
						(await isTaskClosureLifecycleCancellationRequested(operation))
					)
						throw new Error("Done 重开的持久授权已变化，未恢复会话。");
					await conversationSessions.assertAutomaticSessionResumeNotExplicitlyStopped(workspaceScope, hostTaskId);
					if (hostTaskId !== body.taskId)
						await conversationSessions.assertAutomaticSessionResumeNotExplicitlyStopped(
							workspaceScope,
							body.taskId,
						);
				};
				if (reopening) await checkDoneReopen(owningCard, owningCardColumn);
				const allowsStoppedResume = Boolean(reopening || startAuthorization?.kind === "explicit_resume");
				const resumableHandover = resolveTaskMainSessionHandoverForDurableTargetResume(
					owningCard,
					body.taskId,
					allowsStoppedResume,
				);
				const isTransportSwitchAuthorization =
					startAuthorization?.kind === "existing_session_resume" &&
					startAuthorization.reason === "agent_session_transport_switch";
				const reservation = currentNativeChatSwitch(workspaceScope.workspaceId, body.taskId);
				const switchState = body.taskId === hostTaskId ? owningCard?.sessionTransportSwitch : undefined;
				if (
					(reservation || switchState) &&
					(!isTransportSwitchAuthorization ||
						!reservation ||
						reservation.id !== switchState?.id ||
						reservation.phase !== "switching" ||
						reservation.target !== body.requestedAgentSessionTransport)
				)
					throw new Error("会话正在切换或等待恢复，请先完成切换或撤销预约。");
				let revalidateHandoverResumeBeforeLaunch: (() => Promise<void>) | undefined;
				if (
					!mainSessionHandoverStart &&
					!owningCardIsInBacklog &&
					pendingBacklogStart &&
					pendingBacklogStart.review.phase !== "started" &&
					owningCard &&
					resumableHandover &&
					isPriorAgentConversationResumptionRequested(body) &&
					(isTransportSwitchAuthorization || !body.prompt?.trim())
				) {
					const targetSessionId = body.taskId;
					const persisted = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
					const target = resolveTaskChatMessageTargetConversationSessionSummary(
						owningCard,
						persisted.sessions,
						targetSessionId,
					);
					const identity = target?.agentNativeConversationSessionIdentity;
					if (target && identity && identity.sourceAgentId === target.agentId) {
						const resumed = await buildTaskConversationSessionDurableResumeRequest(workspaceScope, target);
						if (resumed) {
							assertTaskMainSessionHandoverCardCanExecute(owningCard, owningCardColumn, Boolean(reopening));
							const clearsPreviousStop =
								startAuthorization?.kind === "explicit_resume" &&
								isTaskMainSessionHandoverPausedByExplicitStop(resumableHandover);
							const stopObservation = clearsPreviousStop
								? await sessionOperations.observeExplicitStopMarkerVersion(workspaceScope)
								: null;
							body = {
								...resumed,
								cols: body.cols,
								rows: body.rows,
								...(isTransportSwitchAuthorization && body.requestedAgentSessionTransport
									? { requestedAgentSessionTransport: body.requestedAgentSessionTransport }
									: {}),
								priorAgentConversationResumption:
									body.priorAgentConversationResumption ?? resumed.priorAgentConversationResumption,
								taskSessionStartOriginDeclaredByClient: body.taskSessionStartOriginDeclaredByClient,
							};
							revalidateHandoverResumeBeforeLaunch = async () => {
								const latest = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
								const card = findWorkspaceBoardCard(latest.board, hostTaskId);
								const current = resolveTaskMainSessionHandoverForDurableTargetResume(
									card,
									targetSessionId,
									allowsStoppedResume,
								);
								const session =
									card &&
									resolveTaskChatMessageTargetConversationSessionSummary(
										card,
										latest.sessions,
										targetSessionId,
									);
								const [acpService, terminalManager] = await Promise.all([
									deps.getScopedAcpTaskSessionService(workspaceScope),
									deps.getScopedTerminalManager(workspaceScope),
								]);
								const managerSummary = isTransportSwitchAuthorization
									? (acpService.getSummary(targetSessionId) ?? terminalManager.getSummary(targetSessionId))
									: usesStructuredConversationService(resolveRuntimeAgentSessionTransportFromSummary(target))
										? acpService.getSummary(targetSessionId)
										: terminalManager.getSummary(targetSessionId);
								const managerIdentityMatches =
									isTransportSwitchAuthorization && managerSummary == null
										? true
										: managerSummary?.agentNativeConversationSessionIdentity?.nativeSessionId ===
												identity.nativeSessionId &&
											managerSummary?.agentNativeConversationSessionIdentity?.sourceAgentId ===
												identity.sourceAgentId;
								if (
									!card ||
									card.createdAt !== owningCard.createdAt ||
									current?.handoverId !== resumableHandover.handoverId ||
									(isTaskMainSessionHandoverPausedByExplicitStop(current) &&
										(!isTaskMainSessionHandoverPausedByExplicitStop(resumableHandover) ||
											current.updatedAt !== resumableHandover.updatedAt)) ||
									session?.agentNativeConversationSessionIdentity?.nativeSessionId !==
										identity.nativeSessionId ||
									session?.agentNativeConversationSessionIdentity?.sourceAgentId !== identity.sourceAgentId ||
									!managerIdentityMatches
								)
									throw new Error("接任会话的持久身份或执行资格已改变，未恢复。");
								assertTaskMainSessionHandoverCardCanExecute(
									card,
									getTaskColumnId(latest.board, hostTaskId),
									Boolean(reopening),
								);
								if (
									stopObservation !== null &&
									!(await sessionOperations.clearExplicitStopMarkersIfObservationUnchanged(
										workspaceScope,
										[hostTaskId, targetSessionId],
										stopObservation,
									))
								)
									throw new Error("已收到新的 Stop，未恢复接任会话。");
							};
						}
					}
				}
				if (owningCardIsInBacklog)
					return {
						ok: false,
						summary: null,
						error: "Backlog 必须通过 taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress 核对启动资格并保留启动记录。",
					};
				const targetBelongsToMainSessionHandover =
					owningCard?.taskMainSessionHandover?.targetTaskConversationSessionId === body.taskId &&
					owningCard.taskMainSessionHandover.status !== "cancelled";
				if (pendingBacklogStart && pendingBacklogStart.review.phase !== "started") {
					const isAuthorizedBacklogInitialLaunch = Boolean(
						beforeAgentProcessLaunch &&
							pendingBacklogStart.review.operationId === backlogTaskStartReadinessOperationId,
					);
					if (
						!isAuthorizedBacklogInitialLaunch &&
						!mainSessionHandoverStart &&
						!revalidateHandoverResumeBeforeLaunch
					) {
						if (
							startAuthorization?.kind === "task_conversation_session_create" &&
							owningCard !== null &&
							owningCard.createdAt === startAuthorization.taskIncarnationCreatedAtEpochMs &&
							body.workspaceTaskId === hostTaskId &&
							body.taskId === startAuthorization.taskConversationSessionId &&
							body.taskId !== hostTaskId &&
							beforeAgentProcessLaunch !== undefined
						) {
							if (!(await hasVerifiedOriginalBacklogLaunchForAuthorization(workspaceScope, pendingBacklogStart)))
								return {
									ok: false,
									summary: null,
									error: "尚未确认原会话已启动，请先完成 Backlog 启动，再创建侧会话。",
								};
						} else if (
							(startAuthorization?.kind === "existing_session_resume" ||
								startAuthorization?.kind === "explicit_resume" ||
								startAuthorization?.kind === "reopen_from_done") &&
							isPriorAgentConversationResumptionRequested(body) &&
							(isTransportSwitchAuthorization || !body.prompt?.trim()) &&
							!targetBelongsToMainSessionHandover
						) {
							if (!(await hasVerifiedOriginalBacklogLaunchForAuthorization(workspaceScope, pendingBacklogStart)))
								return {
									ok: false,
									summary: null,
									error: ORIGINAL_BACKLOG_TASK_LAUNCH_UNCONFIRMED_ERROR_MESSAGE,
								};
						} else {
							return {
								ok: false,
								summary: null,
								error: "Backlog 必须通过 taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress 核对启动资格并保留启动记录。",
							};
						}
					}
				}
				const revalidateHandoverBeforeLaunch = mainSessionHandoverStart
					? async () => {
							const latest = await loadWorkspaceBoardById(workspaceScope.workspaceId);
							assertTaskMainSessionHandoverStartIsCurrent(
								findWorkspaceBoardCard(latest, hostTaskId),
								getTaskColumnId(latest, hostTaskId),
								mainSessionHandoverStart,
								body.taskId,
								body.agentId,
							);
						}
					: revalidateHandoverResumeBeforeLaunch;
				const validateBeforeAgentProcessLaunch =
					revalidateHandoverBeforeLaunch || reopening
						? async (
								launchingSummary: RuntimeTaskSessionSummary,
								launchContext?: {
									startupPromptTextAsHandedToAgent?: string;
									beforeNativeForkPreparation?: boolean;
								},
							) => {
								if (reopening) {
									const latest = await loadWorkspaceBoardById(workspaceScope.workspaceId);
									await checkDoneReopen(
										findWorkspaceBoardCard(latest, hostTaskId),
										getTaskColumnId(latest, hostTaskId),
									);
								}
								await revalidateHandoverBeforeLaunch?.();
								await beforeAgentProcessLaunch?.(launchingSummary, launchContext);
							}
						: beforeAgentProcessLaunch;
				if (owningCard?.independentTaskCreationProvenance && !isPriorAgentConversationResumptionRequested(body)) {
					await assertIndependentTaskSourceLandedBeforeInitialStart({
						workspaceId: workspaceScope.workspaceId,
						repoPath: workspaceScope.workspacePath,
						card: owningCard,
					});
				}
				if (
					body.workspaceTaskId &&
					owningCard?.id === body.taskId &&
					resolveMainTaskConversationSessionId(owningCard) !== body.taskId
				) {
					// workspaceTaskId 显式寻址会话，即使前主 session ID 恰好等于宿主 Task ID 也不重定向。
					// 原主使用自己的 durable 身份与配置；当前卡片已属于接任者，不能从它借 agent/模型。
					const manager = await deps.getScopedTerminalManager(workspaceScope);
					const formerMain = manager.getSummary(body.taskId);
					const resumed = formerMain
						? await buildTaskConversationSessionDurableResumeRequest(workspaceScope, formerMain)
						: null;
					if (!resumed) return { ok: false, summary: null, error: "前主会话缺少可恢复的持久记录。" };
					body = {
						...resumed,
						cols: body.cols,
						rows: body.rows,
						// 调用方给的续跑成因优先，与上方当前主会话重定向一致。
						priorAgentConversationResumption:
							body.priorAgentConversationResumption ?? resumed.priorAgentConversationResumption,
						taskSessionStartOriginDeclaredByClient: body.taskSessionStartOriginDeclaredByClient,
					};
				}
				if (owningCard && body.taskConversationSessionMetadata) {
					body.taskConversationSessionMetadata = projectConversationSessionMetadataForMainSessionBinding(
						owningCard,
						{
							taskId: body.taskId,
							taskConversationSessionMetadata: body.taskConversationSessionMetadata,
						} as RuntimeTaskSessionSummary,
					);
				}
				diagnosticTaskId = body.taskId;
				requestedAgentIdForDiagnostics = body.agentId ?? null;
				enterStartPhase("verify_host_task_card_persisted_on_workspace_board");
				const hostTaskCardIdNotYetPersistedOnWorkspaceBoard =
					await findHostTaskCardIdNotYetPersistedOnWorkspaceBoard(workspaceScope.workspaceId, body);
				if (hostTaskCardIdNotYetPersistedOnWorkspaceBoard !== null) {
					const message = `Task card "${hostTaskCardIdNotYetPersistedOnWorkspaceBoard}" is not saved on the workspace board yet, so its agent session was not started. Wait for the card to be saved, then start it again.`;
					recordStartDiagnostic("failed", startFailurePhase, message);
					return {
						ok: false,
						summary: null,
						error: message,
						taskSessionStartRejectionReason: "task_card_not_yet_persisted_on_workspace_board",
					};
				}
				// cf427 启动门的第二道核对（会话启动之后）。上面那次读盘到真正 spawn 之间隔着配置加载、worktree 准备
				// （可能数秒）与 transport 启动；这段时间里别的客户端删卡时还看不到会话（它的 stopTaskSession 落空），
				// 会照常删掉卡片，而之后把 agentId 回写卡片的 mutate 对缺卡静默 no-op——会话又成了搜不到、进不了
				// Focus 的孤儿。所以会话登记进各自的会话管理器之后再读一次盘：此后的删卡方必能经 stopTaskSession
				// 看到并停掉它；若此刻宿主卡已不在盘上，就由本请求按 transport 停掉刚启动的会话，以同一拒绝原因回 ok:false。
				// 不属于任何卡片的会话（shell 终端）在 find… 里直接放行，不受影响。
				const stopJustStartedTaskSessionWhenHostTaskCardRemovedFromWorkspaceBoardDuringStart = async (
					stopJustStartedTaskSessionThroughItsTransport: () => Promise<unknown>,
				): Promise<RuntimeTaskSessionStartResponse | null> => {
					enterStartPhase("reverify_host_task_card_persisted_on_workspace_board_after_session_start");
					let hostTaskCardIdRemovedFromWorkspaceBoardDuringStart: string | null;
					try {
						hostTaskCardIdRemovedFromWorkspaceBoardDuringStart =
							await findHostTaskCardIdNotYetPersistedOnWorkspaceBoard(workspaceScope.workspaceId, body);
					} catch {
						// 读盘失败 = 无法确定卡片已被删：保留已启动的会话照常返回，绝不因核对本身失败误停合法会话。
						return null;
					}
					if (hostTaskCardIdRemovedFromWorkspaceBoardDuringStart === null) {
						return null;
					}
					await stopJustStartedTaskSessionThroughItsTransport();
					const message = `Task card "${hostTaskCardIdRemovedFromWorkspaceBoardDuringStart}" was removed from the workspace board while its agent session was starting, so the session was stopped.`;
					recordStartDiagnostic("failed", startFailurePhase, message);
					return {
						ok: false,
						summary: null,
						error: message,
						taskSessionStartRejectionReason: "task_card_not_yet_persisted_on_workspace_board",
					};
				};
				const priorAgentConversationResumptionPolicy = resolvePriorAgentConversationResumptionPolicy(
					body.priorAgentConversationResumption,
				);
				if (priorAgentConversationResumptionPolicy.clearsTaskChatHistoryMirror) {
					deps.broadcastTaskChatCleared?.(workspaceScope.workspaceId, body.taskId);
				}
				const workspaceTaskId = body.workspaceTaskId ?? body.taskId;
				let taskConversationSessionMetadata = body.taskConversationSessionMetadata;
				const isResumingExistingConversation = isPriorAgentConversationResumptionRequested(body);
				const creationRole =
					taskConversationSessionMetadata?.taskConversationSessionRoleAtCreation ??
					taskConversationSessionMetadata?.taskConversationSessionRole;
				const isTaskCollaborator = creationRole === "task_collaborator";
				enterStartPhase("resolve_terminal_session_manager");
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				let taskCollaboratorMainContextForkSourceBeforePreparation:
					| {
							mainTaskConversationSessionId: string;
							sourceAgentId: string | undefined;
							sourceNativeSessionId: string | undefined;
					  }
					| undefined;
				if (
					(isTaskCollaborator || taskConversationSessionMetadata?.contextSourceTaskConversationSessionId) &&
					!isResumingExistingConversation &&
					isForkedTaskConversationSessionContext(taskConversationSessionMetadata)
				) {
					const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
					const mainTaskConversationSessionId =
						taskConversationSessionMetadata?.contextSourceTaskConversationSessionId ??
						(owningCard ? resolveMainTaskConversationSessionId(owningCard) : workspaceTaskId);
					const mainSummary =
						acpTaskSessionService.getSummary(mainTaskConversationSessionId) ??
						terminalManager.getSummary(mainTaskConversationSessionId);
					// 配置加载和 worktree 准备都可能让主会话换原生身份；标量快照不能随 summary 对象一起变。
					taskCollaboratorMainContextForkSourceBeforePreparation = {
						mainTaskConversationSessionId,
						sourceAgentId: mainSummary?.agentNativeConversationSessionIdentity?.sourceAgentId,
						sourceNativeSessionId: mainSummary?.agentNativeConversationSessionIdentity?.nativeSessionId,
					};
				}
				enterStartPhase("load_scoped_runtime_config");
				const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
				assertRuntimeAgentIsNotRetired(body.agentId);
				if (priorAgentConversationResumptionPolicy.prefersPreviouslyLaunchedTerminalAgent)
					assertRuntimeAgentIsNotRetired(
						terminalManager.getSummary(body.taskId)?.agentId ??
							owningCard?.mostRecentlyLaunchedAgentSessionAgentId ??
							owningCard?.agentId,
					);
				enterStartPhase("resolve_or_ensure_task_working_directory");
				const taskCwd = await resolveExistingTaskCwdOrEnsure({
					cwd: workspaceScope.workspacePath,
					taskId: workspaceTaskId,
					baseRef: body.baseRef,
					worktreeMode: body.worktreeMode,
				});
				// 续跑不开新回合（没有新 prompt），不为它记回合检查点；所有续跑成因一致。
				const shouldCaptureTurnCheckpoint =
					!isResumingExistingConversation &&
					!isTaskConversationSessionWithoutTaskLifecycleAuthority(body) &&
					!body.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover;

				// Per-task config source-of-truth precedence:
				//
				// agentId resolution (which agent runtime to use):
				//   1. previousTerminalAgentId — persisted in the terminal session summary from
				//      the last run; ensures trash-restore resumes with the same agent runtime.
				//   2. body.agentId — the card's current per-task agent override.
				//   3. scopedRuntimeConfig.selectedAgentId — the workspace-level default.
				//
				const previousTerminalAgentId =
					priorAgentConversationResumptionPolicy.prefersPreviouslyLaunchedTerminalAgent
						? (terminalManager.getSummary(body.taskId)?.agentId ?? null)
						: null;
				const effectiveAgentId = previousTerminalAgentId ?? body.agentId ?? scopedRuntimeConfig.selectedAgentId;
				effectiveAgentIdForDiagnostics = effectiveAgentId;
				assertRuntimeAgentIsNotRetired(effectiveAgentId);
				enterStartPhase("validate_task_conversation_session_request");
				let taskConversationSessionContextForkSourceNativeSessionId: string | undefined;
				let mainContextForkSourceSummary: RuntimeTaskSessionSummary | undefined;
				let revalidateMainContextForkSourceBeforeLaunch: (() => Promise<void>) | undefined;
				const isSideConversationSession = creationRole !== undefined && creationRole !== "main";
				if (
					isSideConversationSession &&
					taskConversationSessionMetadata &&
					!taskConversationSessionMetadata.creationRequestId
				) {
					const persisted = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
					const previousMetadata = resolvePreferredTaskSessionSummary(
						terminalManager.getSummary(body.taskId),
						persisted.sessions[body.taskId],
					)?.taskConversationSessionMetadata;
					const originMainId = owningCard ? resolveMainTaskConversationSessionId(owningCard) : workspaceTaskId;
					const originMain = resolvePreferredTaskSessionSummary(
						terminalManager.getSummary(originMainId),
						persisted.sessions[originMainId],
					);
					taskConversationSessionMetadata = {
						...taskConversationSessionMetadata,
						sideSessionCreatedAt: previousMetadata?.sideSessionCreatedAt ?? Date.now(),
						sideSessionOriginMainSessionId: previousMetadata?.sideSessionOriginMainSessionId ?? originMainId,
						sideSessionOriginMainAgentId:
							previousMetadata?.sideSessionOriginMainAgentId ??
							originMain?.agentNativeConversationSessionIdentity?.sourceAgentId,
						sideSessionOriginMainNativeSessionId:
							previousMetadata?.sideSessionOriginMainNativeSessionId ??
							originMain?.agentNativeConversationSessionIdentity?.nativeSessionId,
						sideSessionOriginMainTranscriptPath:
							previousMetadata?.sideSessionOriginMainTranscriptPath ??
							originMain?.agentNativeConversationSessionIdentity?.transcriptPath ??
							undefined,
					};
				}
				const isByTheWaySession = taskConversationSessionMetadata?.taskConversationSessionRole === "by_the_way";
				const usesLegacyCodexProfilePermissions =
					effectiveAgentId === "codex" &&
					(taskConversationSessionMetadata &&
					taskConversationSessionMetadata.taskConversationSessionRole !== "main"
						? terminalManager.getSummary(body.taskId)?.codexConfigurationPermissionSelectionSource
						: owningCard?.codexConfigurationPermissionSelectionSource) === "profile";
				if (usesLegacyCodexProfilePermissions) body.taskAgentPermissionMode = "ask_for_every_tool_use";
				if (
					taskConversationSessionMetadata &&
					(creationRole === "main") !==
						(taskConversationSessionMetadata.taskConversationSessionContextSource === "main")
				) {
					throw new Error("Task conversation session role and context source are inconsistent.");
				}
				if (
					isSideConversationSession &&
					(!body.workspaceTaskId ||
						taskConversationSessionMetadata?.workspaceTaskId !== workspaceTaskId ||
						body.taskId === workspaceTaskId)
				) {
					throw new Error("侧会话需要独立的 taskId，并与宿主 workspaceTaskId 一致。");
				}
				if (
					isTaskCollaborator &&
					(!isRuntimeAgentLaunchSupported(effectiveAgentId) ||
						(taskConversationSessionMetadata?.taskConversationSessionContextSource === "started_from_scratch"
							? taskConversationSessionMetadata.parentTaskConversationSessionId !== null
							: !isForkedTaskConversationSessionContext(taskConversationSessionMetadata) &&
								!isExtractedTaskConversationSessionContext(taskConversationSessionMetadata)))
				) {
					throw new Error("协作会话需要可启动的 Agent，以及合法的全新、提取或复刻上下文。");
				}
				if (isByTheWaySession) {
					if (!byTheWaySessionSupportedAgentIds.has(effectiveAgentId)) {
						throw new Error(`Agent "${effectiveAgentId}" does not support By the way sessions.`);
					}
					if (
						taskConversationSessionMetadata?.taskConversationSessionContextSource === "started_from_scratch"
							? taskConversationSessionMetadata.parentTaskConversationSessionId !== null
							: !isForkedTaskConversationSessionContext(taskConversationSessionMetadata) &&
								!isExtractedTaskConversationSessionContext(taskConversationSessionMetadata)
					) {
						throw new Error("By the way 会话需要合法的全新、提取或复刻上下文。");
					}
				}
				const isExtractedContextSession = isExtractedTaskConversationSessionContext(
					taskConversationSessionMetadata,
				);
				if (isExtractedContextSession || taskConversationSessionMetadata?.extractedContextBundleDirectoryPath) {
					if (!isExtractedContextSession) {
						throw new Error("仅提取上下文模式的侧会话允许指定 extractedContextBundleDirectoryPath。");
					}
					if (!taskConversationSessionMetadata?.extractedContextBundleDirectoryPath?.trim()) {
						throw new Error("提取上下文模式的侧会话必须提供已落盘的 extractedContextBundleDirectoryPath。");
					}
					const validatedBundlePath = await resolveValidatedExtractedContextBundleDirectoryPath(
						taskConversationSessionMetadata.extractedContextBundleDirectoryPath,
						{
							expectedWorkspaceId: workspaceScope.workspaceId,
							expectedTaskId: workspaceTaskId,
						},
					);
					if (!validatedBundlePath) {
						throw new Error("extractedContextBundleDirectoryPath 无效、不属于当前任务或超出受控上下文包根目录。");
					}
					taskConversationSessionMetadata.extractedContextBundleDirectoryPath = validatedBundlePath;
				}
				if (
					(isByTheWaySession || isTaskCollaborator) &&
					!isResumingExistingConversation &&
					isForkedTaskConversationSessionContext(taskConversationSessionMetadata)
				) {
					enterStartPhase("inspect_existing_task_conversation_sessions");
					const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
					const existingTaskConversationSessionSummaries = [
						...(typeof terminalManager.listSummaries === "function" ? terminalManager.listSummaries() : []),
						...acpTaskSessionService.listSummaries(),
					];
					// worktree 准备可能跨数秒；按最新的主责任绑定核对客户端声明的父会话。
					const currentCard = findWorkspaceBoardCard(
						await loadWorkspaceBoardById(workspaceScope.workspaceId),
						workspaceTaskId,
					);
					const currentMainSessionId =
						taskConversationSessionMetadata?.contextSourceTaskConversationSessionId ??
						(currentCard ? resolveMainTaskConversationSessionId(currentCard) : workspaceTaskId);
					// 切入 ACP 会保留已停的 terminal summary；切回 TUI 会摘除 ACP 账本条目。
					// 与启动前重验一致，先按当前通道归属读取，不能让列表顺序选中旧 terminal 记录。
					mainContextForkSourceSummary =
						acpTaskSessionService.getSummary(currentMainSessionId) ??
						terminalManager.getSummary(currentMainSessionId) ??
						existingTaskConversationSessionSummaries.find((summary) => summary.taskId === currentMainSessionId) ??
						undefined;
					if (
						(isTaskCollaborator || taskConversationSessionMetadata?.contextSourceTaskConversationSessionId) &&
						(taskConversationSessionMetadata?.parentTaskConversationSessionId !== currentMainSessionId ||
							taskCollaboratorMainContextForkSourceBeforePreparation?.mainTaskConversationSessionId !==
								currentMainSessionId ||
							taskCollaboratorMainContextForkSourceBeforePreparation.sourceAgentId !==
								mainContextForkSourceSummary?.agentNativeConversationSessionIdentity?.sourceAgentId ||
							taskCollaboratorMainContextForkSourceBeforePreparation.sourceNativeSessionId !==
								mainContextForkSourceSummary?.agentNativeConversationSessionIdentity?.nativeSessionId)
					) {
						throw new Error("主会话绑定或原生身份已变化，或父会话不匹配，请刷新后重新创建协作会话。");
					}
					const forkSelection = resolveTaskConversationSessionMainContextForkSelection({
						workspaceTaskId,
						launchAgentId: effectiveAgentId,
						sessionRole: isTaskCollaborator ? "task_collaborator" : "by_the_way",
						mainSessionSummary: mainContextForkSourceSummary,
						mainSessionWorkingDirectoryPath: taskCwd,
						existingTaskConversationSessionSummaries,
					});
					if (forkSelection.forkRejectionReason) throw new Error(forkSelection.forkRejectionReason);
					const expectedIdentity = taskConversationSessionMetadata?.contextSourceNativeSessionIdentity;
					if (
						expectedIdentity &&
						(expectedIdentity.sourceAgentId !==
							mainContextForkSourceSummary?.agentNativeConversationSessionIdentity?.sourceAgentId ||
							expectedIdentity.nativeSessionId !== forkSelection.mainSessionNativeConversationSessionId)
					)
						throw new Error("上下文来源原生身份已变化，未重复复刻。");
					taskConversationSessionContextForkSourceNativeSessionId =
						forkSelection.mainSessionNativeConversationSessionId;
					if (isTaskCollaborator || taskConversationSessionMetadata?.contextSourceTaskConversationSessionId) {
						if (
							!mainContextForkSourceSummary ||
							!doesConversationSessionBelongToTask(mainContextForkSourceSummary, workspaceTaskId)
						) {
							throw new Error("主会话不属于当前任务，无法复刻。");
						}
						const expectedSourceNativeSessionId = forkSelection.mainSessionNativeConversationSessionId;
						revalidateMainContextForkSourceBeforeLaunch = async () => {
							const latestCard = findWorkspaceBoardCard(
								await loadWorkspaceBoardById(workspaceScope.workspaceId),
								workspaceTaskId,
							);
							const latestSummary =
								acpTaskSessionService.getSummary(currentMainSessionId) ??
								terminalManager.getSummary(currentMainSessionId);
							if (
								!latestCard ||
								((!taskConversationSessionMetadata?.contextSourceTaskConversationSessionId ||
									taskConversationSessionMetadata.contextSourceSelectionAtCreation === "current_main") &&
									resolveMainTaskConversationSessionId(latestCard) !== currentMainSessionId) ||
								latestSummary?.agentId !== effectiveAgentId ||
								latestSummary.agentNativeConversationSessionIdentity?.sourceAgentId !== effectiveAgentId ||
								latestSummary?.agentNativeConversationSessionIdentity?.nativeSessionId !==
									expectedSourceNativeSessionId
							) {
								throw new NonRetryableAgentSessionLaunchPreparationError(
									"主会话在创建期间已变化，请刷新后重新创建协作会话。",
								);
							}
						};
					}
				}
				if (
					(isTaskCollaborator || isByTheWaySession) &&
					taskConversationSessionContextForkSourceNativeSessionId &&
					!taskConversationSessionMetadata?.taskConversationSessionLaunchSettings?.resolvedSettings
				) {
					// 复刻时不用客户端的陈旧模型覆盖；读取源会话，失败则让 harness 自己继承。
					body.terminalAgentModelOverrideSettings = undefined;
					if (effectiveAgentId === "claude") {
						const observedModelId =
							await probePersistedAgentTranscriptModelIdentityForAgentNativeConversationSession({
								agentId: effectiveAgentId,
								workspacePath: taskCwd,
								agentNativeConversationSessionId: taskConversationSessionContextForkSourceNativeSessionId,
							}).catch(() => null);
						const modelId = observedModelId
							? resolveClaudeLaunchModelIdentityForObservedTranscriptModelIdentity(observedModelId)
							: null;
						if (modelId) body.terminalAgentModelOverrideSettings = { agentId: "claude", modelId };
					}
				}

				// 创建选择保留在原快照。已切换的卡片仅从最后一次成功接管的通道续接。
				enterStartPhase("resolve_agent_session_transport");
				const selected =
					body.taskId === workspaceTaskId
						? (reservation?.target ?? owningCard?.resumeSessionTransport ?? owningCard?.initialSessionTransport)
						: undefined;
				const nativeChat = isNativeChatTransport(effectiveAgentId, selected);
				const disabled =
					nativeChat && !isResumingExistingConversation ? disabledNativeChatReason(effectiveAgentId) : null;
				if (disabled) throw new Error(disabled);
				if (
					(selected && selected !== "pty_terminal" && !nativeChat) ||
					(nativeChat &&
						(isTaskCollaborator ||
							isByTheWaySession ||
							mainSessionHandoverStart ||
							owningCard?.taskAgentSessionInitialization ||
							(body.requestedAgentSessionTransport && body.requestedAgentSessionTransport !== selected)))
				)
					throw new Error("原生对话仅支持对应的本机主会话和原线程恢复。");
				// 老 OMP 卡可能还没有固化值。续跑沿用实际通道，避免新任务默认值迁移正在使用的终端。
				const previousOmpSession =
					effectiveAgentId === "omp" &&
					isResumingExistingConversation &&
					(body.taskId !== workspaceTaskId || !owningCard?.ompAgentSessionTransport)
						? resolvePreferredTaskSessionSummary(
								(await deps.getScopedAcpTaskSessionService(workspaceScope)).getSummary(body.taskId),
								terminalManager.getSummary(body.taskId),
								(await loadPersistedWorkspaceStateById(workspaceScope.workspaceId)).sessions[body.taskId],
							)
						: undefined;
				const resolvedAgentSessionTransport = resolveAgentSessionTransportForLaunch({
					agentId: effectiveAgentId,
					explicitlyRequestedSessionTransport:
						body.requestedAgentSessionTransport ??
						(isTaskCollaborator && taskConversationSessionContextForkSourceNativeSessionId
							? (mainContextForkSourceSummary?.sessionTransport ?? "pty_terminal")
							: undefined) ??
						taskConversationSessionMetadata?.taskConversationSessionLaunchSettings?.sessionTransport ??
						null,
					cardPinnedSessionTransport: selected
						? selected
						: ((body.taskId === workspaceTaskId ? owningCard?.ompAgentSessionTransport : undefined) ??
							(previousOmpSession?.agentId === "omp"
								? resolveRuntimeAgentSessionTransportFromSummary(previousOmpSession)
								: effectiveAgentId === "omp" && isResumingExistingConversation
									? "pty_terminal"
									: undefined)),
					globalDefaultSessionTransportForNewTasks:
						effectiveAgentId === "omp" ? scopedRuntimeConfig.ompAgentSessionTransportForNewTasks : undefined,
				});
				if (
					nativeChat !==
						isNativeChatTransport(effectiveAgentId, resolvedAgentSessionTransport.effectiveSessionTransport) ||
					(body.requestedAgentSessionTransport &&
						body.requestedAgentSessionTransport !== resolvedAgentSessionTransport.effectiveSessionTransport &&
						(body.requestedAgentSessionTransport === "codex_app_server_subprocess" ||
							body.requestedAgentSessionTransport === "claude_agent_sdk_subprocess"))
				)
					throw new Error("原生对话与建卡通道不一致，未启动。");
				if (!taskConversationSessionMetadata)
					taskConversationSessionMetadata = {
						workspaceTaskId,
						taskConversationSessionRole: "main",
						taskConversationSessionContextSource: "main",
						parentTaskConversationSessionId: null,
						mainSessionOriginTurnNumber: null,
						mainSessionOriginUserMessagePreview: null,
						latestUserMessagePreview: body.prompt.trim() || null,
					};
				if (taskConversationSessionMetadata) {
					taskConversationSessionMetadata = {
						...taskConversationSessionMetadata,
						taskConversationSessionLaunchSettings: {
							...taskConversationSessionMetadata.taskConversationSessionLaunchSettings,
							codexReasoningEffortOverride: body.codexReasoningEffortOverride,
							taskAgentPermissionMode: resolveEffectiveTaskAgentPermissionMode(
								body.taskAgentPermissionMode,
								scopedRuntimeConfig.agentAutonomousModeEnabled,
							),
							// 保留创建快照；续跑不传起步参数，不等于清除原有记录。
							startInPlanMode:
								mainSessionHandoverStart &&
								owningCard?.taskMainSessionHandover &&
								isInitialPromptHandover(owningCard.taskMainSessionHandover.destination)
									? owningCard.taskMainSessionHandover.startNewTargetInPlanMode
									: (body.startInPlanMode ??
										taskConversationSessionMetadata.taskConversationSessionLaunchSettings?.startInPlanMode),
							sessionTransport: resolvedAgentSessionTransport.effectiveSessionTransport,
							terminalAgentModelOverrideSettings:
								body.terminalAgentModelOverrideSettings?.agentId === effectiveAgentId
									? body.terminalAgentModelOverrideSettings
									: undefined,
						},
					};
					body.taskConversationSessionMetadata = taskConversationSessionMetadata;
				}
				const revalidateExistingMainSessionHandoverTargetBeforeLaunch =
					body.expectedExistingMainSessionHandoverTargetBinding
						? async () => {
								const latest = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
								const card = findWorkspaceBoardCard(latest.board, workspaceTaskId);
								const binding = body.expectedExistingMainSessionHandoverTargetBinding;
								if (
									!card ||
									!binding ||
									card.taskMainSessionHandover?.status !== "report_delivery_pending" ||
									card.taskMainSessionHandover.automaticRecovery?.classification === "execution_prohibited" ||
									resolveMainTaskConversationSessionId(card) !== body.taskId ||
									binding.taskConversationSessionId !== body.taskId ||
									!isDeepStrictEqual(card.taskMainSessionHandover.existingTargetSessionBinding, binding) ||
									resolve(taskCwd) !== binding.workingDirectoryPath ||
									effectiveAgentId !== binding.agentId ||
									resolvedAgentSessionTransport.effectiveSessionTransport !== binding.sessionTransport ||
									(binding.taskConversationMode !== undefined &&
										(body.taskConversationMode ?? "operational") !== binding.taskConversationMode) ||
									!isResumingExistingConversation
								)
									throw new Error("既有接任会话的固定身份、主绑定或执行资格已改变，未启动。");
								const acp = await deps.getScopedAcpTaskSessionService(workspaceScope);
								assertTaskMainSessionHandoverExistingTargetBinding({
									workspaceId: workspaceScope.workspaceId,
									card,
									binding,
									target: resolvePreferredTaskSessionSummary(
										acp.getSummary(body.taskId),
										terminalManager.getSummary(body.taskId),
										latest.sessions[body.taskId],
									),
								});
							}
						: undefined;
				await revalidateExistingMainSessionHandoverTargetBeforeLaunch?.();
				// ACP 会话（omp 切到 ACP 时）走独立的协议服务。
				if (usesStructuredConversationService(resolvedAgentSessionTransport.effectiveSessionTransport)) {
					enterStartPhase("start_acp_runtime_session");
					const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
					const hydratedTerminalTaskSessionSummary = terminalManager.getSummary(body.taskId);
					const persistedMainSessionHandoverSummary =
						(nativeChat || taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover) &&
						!hydratedTerminalTaskSessionSummary?.agentNativeConversationSessionIdentity
							? (await loadPersistedWorkspaceStateById(workspaceScope.workspaceId)).sessions[body.taskId]
							: undefined;
					const persistedTaskSessionSummaryForProgressRestoration = resolvePreferredTaskSessionSummary(
						hydratedTerminalTaskSessionSummary,
						persistedMainSessionHandoverSummary,
					);
					const previousNativeIdentity =
						acpTaskSessionService.getSummary(body.taskId)?.agentNativeConversationSessionIdentity ??
						hydratedTerminalTaskSessionSummary?.agentNativeConversationSessionIdentity ??
						persistedMainSessionHandoverSummary?.agentNativeConversationSessionIdentity;
					const sharedDirectorySessions = [
						...terminalManager.listSummaries(),
						...acpTaskSessionService.listSummaries(),
					]
						.filter(
							(summary) =>
								summary.taskId !== body.taskId &&
								summary.workspacePath &&
								resolve(summary.workspacePath) === resolve(taskCwd),
						)
						.map((summary) => ({
							taskConversationSessionId: summary.taskId,
							agentId: summary.agentId,
							taskConversationSessionRole:
								summary.taskConversationSessionMetadata?.taskConversationSessionRole ?? null,
						}));
					await revalidateMainContextForkSourceBeforeLaunch?.();
					const acpSummary = await acpTaskSessionService.startTaskSession({
						...(nativeChat
							? { taskCreatedAt: owningCard?.createdAt, transportSwitchSource: reservation?.source }
							: {}),
						taskId: body.taskId,
						beforeAgentProcessLaunch: validateBeforeAgentProcessLaunch,
						workspaceTaskId,
						taskConversationSessionMetadata,
						agentId: effectiveAgentId,
						cwd: taskCwd,
						prompt: body.prompt,
						taskTitle: body.taskTitle,
						images: body.images,
						modelId: body.terminalAgentModelOverrideSettings?.modelId,
						permissionMode: resolveEffectiveTaskAgentPermissionMode(
							body.taskAgentPermissionMode,
							scopedRuntimeConfig.agentAutonomousModeEnabled,
						),
						startInPlanMode: body.startInPlanMode,
						priorAgentConversationResumption: body.priorAgentConversationResumption,
						taskConversationSessionContextForkSourceNativeSessionId,
						revalidateTaskConversationSessionMainContextForkSource: revalidateMainContextForkSourceBeforeLaunch,
						revalidateExistingMainSessionHandoverTargetBeforeLaunch,
						observedAgentNativeConversationSessionIdentity: previousNativeIdentity,
						persistedTaskSessionSummaryForProgressRestoration,
						taskConversationSessionsSharingExecutionWorkingDirectory: sharedDirectorySessions,
						taskConversationMode: body.taskConversationMode,
					});
					latestStartedSummaryForDiagnostics = acpSummary;
					// ACP 的 startTaskSession **不抛**：session/load、认证、spawn 的异常全被它自己 catch 成一条
					// failed/error 的 summary（recordTaskFailure）之后**正常返回**。所以「这条会话到底起来了没有」
					// 只能从返回的 summary 上读，绝不能靠「没抛异常」推断——否则子进程压根没起来也会被回成 ok:true。
					//
					// 这条谎报在 switchAgentSessionTransport 上最致命：那条路径已经把旧会话停掉了，再收到 ok:true
					// 就既不弹错误也不提示重试，用户对着一张什么都没在跑的卡以为切换成功了。切换的失败口径是
					// 「停在已停止并如实报错」，这里如实回 ok:false 正是它的前提；不重试、不回滚、不降级回旧通道。
					//
					// 判据复用 facet 权威的 isSessionInActiveTurn，与 PTY 保持同一套双轴口径。
					// state 字符串比较：failed（起不来）与 interrupted（刚起就被拆）都不算「起来了」。
					if (!isSessionInActiveTurn(resolveSessionFacets(acpSummary))) {
						const acpStartFailureMessage =
							acpSummary.warningMessage ?? `The ${effectiveAgentId} ACP session could not be started.`;
						recordStartDiagnostic("failed", startFailurePhase, acpStartFailureMessage);
						// 带上那条 failed summary 一起回：它才是这条会话此刻的真相（含 warningMessage），
						// 切换路径会原样透传给前端去写提示。
						return { ok: false, summary: acpSummary, error: acpStartFailureMessage };
					}
					recordStartDiagnostic("runtime_started", startFailurePhase);
					const acpStartRejectedBecauseHostTaskCardRemovedDuringStart =
						await stopJustStartedTaskSessionWhenHostTaskCardRemovedFromWorkspaceBoardDuringStart(
							async () => await acpTaskSessionService.stopTaskSession(body.taskId),
						);
					if (acpStartRejectedBecauseHostTaskCardRemovedDuringStart) {
						return acpStartRejectedBecauseHostTaskCardRemovedDuringStart;
					}
					await persistMostRecentlyLaunchedAgentSessionAgentIdOntoCard({
						workspaceScope,
						workspaceTaskId,
						taskId: body.taskId,
						agentId: effectiveAgentId,
						broadcastRuntimeWorkspaceStateUpdated: deps.broadcastRuntimeWorkspaceStateUpdated,
					});
					let nextAcpSummary = acpSummary;
					enterStartPhase("capture_initial_turn_checkpoint");
					if (shouldCaptureTurnCheckpoint) {
						try {
							const nextTurn = (acpSummary.latestTurnCheckpoint?.turn ?? 0) + 1;
							const checkpoint = await measureTaskSessionStartupPhase(
								{
									workspaceId: workspaceScope.workspaceId,
									taskId: body.taskId,
									requestedAgentId: requestedAgentIdForDiagnostics,
									effectiveAgentId: effectiveAgentIdForDiagnostics,
									phase: "capture_initial_turn_checkpoint_execution",
								},
								() =>
									captureTaskTurnCheckpoint({
										cwd: taskCwd,
										taskId: body.taskId,
										turn: nextTurn,
									}),
							);
							nextAcpSummary = acpTaskSessionService.applyTurnCheckpoint(body.taskId, checkpoint) ?? acpSummary;
						} catch {
							// Best effort checkpointing only.
						}
					}
					// 协议返回的原生 ID 必须在启动响应前落盘，关浏览器不应影响下次寻址。
					await mutateWorkspaceState(
						workspaceScope.workspacePath,
						buildTaskMutationIntentForKanbanRuntimeSystemComponent(
							"runtime_persist_acp_protocol_native_session_identity_into_sessions",
							"acp_task_session_start_native_identity_persistence",
						),
						(state) => {
							// 首条协议请求可能在启动落盘前已确认，沿用同一代当前摘要。
							const currentAcpSummary = acpTaskSessionService.getSummary(body.taskId);
							if (
								currentAcpSummary?.runtimeSessionIncarnationId &&
								currentAcpSummary.runtimeSessionIncarnationId === nextAcpSummary.runtimeSessionIncarnationId
							)
								nextAcpSummary = currentAcpSummary;
							return {
								board: state.board,
								sessions: { ...state.sessions, [body.taskId]: nextAcpSummary },
								value: true,
							};
						},
					);
					latestStartedSummaryForDiagnostics = nextAcpSummary;
					enterStartPhase("response_ready");
					recordStartDiagnostic("response_ready", "response_ready");
					return { ok: true, summary: nextAcpSummary };
				}

				const resolvedConfig =
					effectiveAgentId !== scopedRuntimeConfig.selectedAgentId
						? { ...scopedRuntimeConfig, selectedAgentId: effectiveAgentId }
						: scopedRuntimeConfig;
				const resolved = resolveAgentCommand(resolvedConfig);
				if (!resolved) {
					const unresolvable = describeUnresolvableAgentCommand(resolvedConfig);
					recordStartDiagnostic("failed", "resolve_agent_command", unresolvable.diagnosticMessage);
					return {
						ok: false,
						summary: null,
						error: unresolvable.userFacingMessage,
					};
				}
				// 从 trash 拖回同样走 `--continue`（见 claudeAdapter），故与「Restart terminal session」同规则：
				// 恢复既有对话时听会话自己的模型。全新启动不经这里，卡片 override 在那里仍是唯一意图来源。
				enterStartPhase("resolve_resumed_terminal_agent_session_model");
				const startTerminalAgentModelOverrideSettings =
					priorAgentConversationResumptionPolicy.resolvesTerminalAgentModelFromResumedConversation
						? await resolveResumedTerminalAgentSessionModelOverrideSettings({
								agentId: resolved.agentId,
								taskId: body.taskId,
								taskCwd,
								// 与 refreshTaskTerminal 同源：这条路同样可能因寻址轴而按 `--resume <本会话 id>` 续跑，
								// 模型就必须也按同一个 id 取。少了它，主会话从垃圾桶恢复时会读到「工作目录里最近那段
								// 对话」——共用 worktree 下那多半是侧问会话——并经回写把侧问的模型固化进主卡。
								agentNativeConversationSessionIdentity: terminalManager.getSummary(body.taskId)
									?.agentNativeConversationSessionIdentity,
								workspaceScope,
								cardTerminalAgentModelOverrideSettings: body.terminalAgentModelOverrideSettings,
								broadcastRuntimeWorkspaceStateUpdated: deps.broadcastRuntimeWorkspaceStateUpdated,
							})
						: body.terminalAgentModelOverrideSettings?.agentId === resolved.agentId
							? body.terminalAgentModelOverrideSettings
							: undefined;
				enterStartPhase("start_pty_terminal_runtime_session");
				await revalidateMainContextForkSourceBeforeLaunch?.();
				const summary = await terminalManager.startTaskSession(
					{
						codexReasoningEffortOverride: body.codexReasoningEffortOverride,
						...(owningCard?.codexReasoningEffortFollowsNativeConfiguration
							? { codexReasoningEffortFollowsNativeConfiguration: true }
							: {}),
						taskId: body.taskId,
						beforeAgentProcessLaunch: validateBeforeAgentProcessLaunch,
						workspaceTaskId,
						taskConversationSessionMetadata: body.taskConversationSessionMetadata,
						taskConversationMode: body.taskConversationMode,
						agentId: resolved.agentId,
						binary: resolved.binary,
						args: resolved.args,
						...(usesLegacyCodexProfilePermissions ? { usesLegacyCodexProfilePermissions: true } : {}),
						taskAgentPermissionMode: resolveEffectiveTaskAgentPermissionMode(
							body.taskAgentPermissionMode,
							scopedRuntimeConfig.agentAutonomousModeEnabled,
						),
						autoContinueOnConnectionDropEnabled: scopedRuntimeConfig.autoContinueOnConnectionDropEnabled,
						codexModelCapacityErrorAutoContinuationEnabled:
							scopedRuntimeConfig.codexModelCapacityErrorAutoContinuationEnabled,
						cwd: taskCwd,
						prompt: body.prompt,
						images: body.images,
						startInPlanMode: body.startInPlanMode,
						priorAgentConversationResumption: body.priorAgentConversationResumption,
						cols: body.cols,
						rows: body.rows,
						workspaceId: workspaceScope.workspaceId,
						projectPath: workspaceScope.workspacePath,
						parentSessionId: body.parentSessionId,
						taskAgentSessionInitialization: body.taskAgentSessionInitialization,
						taskConversationSessionContextForkSourceNativeSessionId,
						taskConversationSessionMainContextForkSourceCodexHomeDirectoryPath: mainContextForkSourceSummary
							? resolveRecordedCodexConversationHome({
									...mainContextForkSourceSummary,
									transcriptPath:
										mainContextForkSourceSummary.agentNativeConversationSessionIdentity?.transcriptPath,
								})
							: undefined,
						revalidateTaskConversationSessionMainContextForkSource: revalidateMainContextForkSourceBeforeLaunch,
						revalidateExistingMainSessionHandoverTargetBeforeLaunch,
						terminalAgentModelOverrideSettings: startTerminalAgentModelOverrideSettings,
					},
					// 客户端未声明时：服务端内部的回收唤醒按成因归因（程序化唤醒不得清自动重启熔断计数），
					// 其余按「外部入口」记账，与本字段引入前的行为一致。
					body.taskSessionStartOriginDeclaredByClient ??
						resolveReclaimedTaskSessionDeliveryWakeStartOrigin(body.priorAgentConversationResumption) ??
						"external_entry_point",
				);
				latestStartedSummaryForDiagnostics = summary;
				if (
					(backlogTaskStartReadinessOperationId ||
						mainSessionHandoverStart ||
						revalidateHandoverResumeBeforeLaunch ||
						startAuthorization?.kind === "task_conversation_session_create" ||
						reopening) &&
					summary.pid === null &&
					summary.startedAt === null
				)
					return { ok: false, summary, error: "用户已停止待启动的会话。" };
				recordStartDiagnostic("runtime_started", startFailurePhase);
				const terminalStartRejectedBecauseHostTaskCardRemovedDuringStart =
					await stopJustStartedTaskSessionWhenHostTaskCardRemovedFromWorkspaceBoardDuringStart(async () =>
						terminalManager.stopTaskSession(body.taskId),
					);
				if (terminalStartRejectedBecauseHostTaskCardRemovedDuringStart) {
					return terminalStartRejectedBecauseHostTaskCardRemovedDuringStart;
				}
				await persistMostRecentlyLaunchedAgentSessionAgentIdOntoCard({
					workspaceScope,
					workspaceTaskId,
					taskId: body.taskId,
					agentId: resolved.agentId,
					broadcastRuntimeWorkspaceStateUpdated: deps.broadcastRuntimeWorkspaceStateUpdated,
				});

				let nextSummary = summary;
				enterStartPhase("capture_initial_turn_checkpoint");
				if (shouldCaptureTurnCheckpoint) {
					try {
						const nextTurn = (summary.latestTurnCheckpoint?.turn ?? 0) + 1;
						const checkpoint = await measureTaskSessionStartupPhase(
							{
								workspaceId: workspaceScope.workspaceId,
								taskId: body.taskId,
								requestedAgentId: requestedAgentIdForDiagnostics,
								effectiveAgentId: effectiveAgentIdForDiagnostics,
								phase: "capture_initial_turn_checkpoint_execution",
							},
							() =>
								captureTaskTurnCheckpoint({
									cwd: taskCwd,
									taskId: body.taskId,
									turn: nextTurn,
								}),
						);
						nextSummary = terminalManager.applyTurnCheckpoint(body.taskId, checkpoint) ?? summary;
					} catch {
						// Best effort checkpointing only.
					}
				}
				await persistTaskSessionBeforeReturningLaunchResponse(workspaceScope.workspacePath, nextSummary, () =>
					terminalManager.getSummary(body.taskId),
				);
				latestStartedSummaryForDiagnostics = nextSummary;
				enterStartPhase("response_ready");
				recordStartDiagnostic("response_ready", "response_ready");
				return {
					ok: true,
					summary: nextSummary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				recordStartDiagnostic("failed", startFailurePhase, message);
				return {
					ok: false,
					summary: null,
					error: message,
					...(error instanceof PtyAgentProcessConfirmedNotSpawnedError
						? { agentProcessConfirmedNotSpawned: true }
						: {}),
					...(error instanceof NonRetryableAgentSessionLaunchPreparationError
						? { nonRetryableLaunchPreparationFailure: true }
						: {}),
				};
			}
		},
		refreshTaskTerminal: async (workspaceScope, input) => {
			const receivedAtMs = Date.now();
			try {
				const body = parseTaskTerminalRefreshRequest(input);
				await assertTaskSessionIsNotPendingProjectConsolidation(workspaceScope.workspaceId, body.taskId);
				const assertAutomaticResumeNotExplicitlyStopped =
					body.taskSessionStartOriginDeclaredByClient === "stale_session_client_auto_resume"
						? async () =>
								await conversationSessions.assertAutomaticSessionResumeNotExplicitlyStopped(
									workspaceScope,
									body.taskId,
								)
						: undefined;
				await assertAutomaticResumeNotExplicitlyStopped?.();
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const persistedStateForRefresh = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
				if (
					currentNativeChatSwitch(workspaceScope.workspaceId, body.taskId) ||
					findWorkspaceBoardCard(persistedStateForRefresh.board, body.taskId)?.sessionTransportSwitch
				)
					throw new Error("切换正在进行或等待恢复，未重启终端。");
				const currentSummary =
					resolvePreferredTaskSessionSummary(
						terminalManager.getSummary(body.taskId),
						persistedStateForRefresh.sessions[body.taskId],
					) ?? null;
				// 这里刻意**不**在解析卡片之前就以「没有活体 summary」或「summary.agentId 为 null」拒绝。
				//
				// 「重启终端会话」正是给「会话已经不在了」准备的按钮：下游的 terminalManager.refreshTaskTerminal
				// 本身就是 forceStopTaskSession + startTaskSession，不要求存在活体条目。而硬中断后 agentId
				// 恰恰是最容易丢的那个字段——一旦在这里提前拒绝，用户就只剩一个既全白、又点不动的面板，
				// 也就是本 bug 的最终形态。真正该拒绝的只有「这个 agent 根本不用 PTY 终端」，那需要先把
				// 卡片解析出来、把 agentId 兜底求全之后才能判断。
				// **会话 ≠ 卡片**。By the way 侧问会话的 taskId 是 `task-conversation-session-<uuid>`，看板上
				// 根本没有这张卡；它的启动参数（baseRef / worktreeMode / 权限档 / 模型）全在**宿主任务**的卡片上，
				// 工作目录也与宿主共用。此前这里拿会话 id 去找卡片，于是侧问会话的重启按钮恒定返回
				// 「Card not found in the workspace board.」——按钮点了等于没点。
				//
				// 口径与 startTaskSession 的同名变量严格一致（那边是 `body.workspaceTaskId ?? body.taskId`），
				// 两处一眼可对齐；这里的刷新请求不带 workspaceTaskId，故从会话自己的 summary 里取。
				//
				// 划界（下面每个用点都按这条规则）：`workspaceTaskId` **只**用于「读卡片取启动参数」与
				// 「解析工作目录」；任何**写回**一律以会话自身的 body.taskId 为键，否则侧问会话会把 agent 身份
				// 与模型污染到主卡上。
				const workspaceTaskId = currentSummary?.taskConversationSessionMetadata?.workspaceTaskId ?? body.taskId;
				const sessionRole = currentSummary?.taskConversationSessionMetadata?.taskConversationSessionRole;
				const sideSessionLaunchSettings =
					sessionRole && sessionRole !== "main"
						? currentSummary?.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
						: undefined;
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				const card = findWorkspaceBoardCard(board, workspaceTaskId);
				if (!card) {
					return {
						ok: false,
						summary: null,
						error:
							workspaceTaskId === body.taskId
								? "Card not found in the workspace board."
								: "The board card hosting this conversation session no longer exists.",
					};
				}
				const cardColumn = getTaskColumnId(board, workspaceTaskId);
				if (cardColumn === "backlog") {
					return {
						ok: false,
						summary: null,
						error: "Backlog 必须通过 taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress 核对启动资格并保留启动记录。",
					};
				}
				const handover = card.taskMainSessionHandover;
				if (
					handover &&
					handover.targetTaskConversationSessionId === body.taskId &&
					["waiting_for_sessions_to_stop", "report_delivery_pending", "failed"].includes(handover.status) &&
					currentSummary?.startedAt == null &&
					currentSummary?.pid == null
				) {
					return {
						ok: false,
						summary: null,
						error: "主会话交接目标尚未完成首次启动，请在会话面板等待或重试交接，不能直接续跑。",
					};
				}
				const pendingBacklogStart = await readBacklogTaskStartReadinessOperation(
					workspaceScope.workspaceId,
					card.id,
					card.createdAt,
				);
				if (
					pendingBacklogStart &&
					pendingBacklogStart.review.phase !== "started" &&
					!(await hasVerifiedOriginalBacklogLaunchForAuthorization(workspaceScope, pendingBacklogStart))
				) {
					return {
						ok: false,
						summary: null,
						error: ORIGINAL_BACKLOG_TASK_LAUNCH_UNCONFIRMED_ERROR_MESSAGE,
					};
				}
				if (
					(!sessionRole || sessionRole === "main") &&
					isTaskCardLaunchRecordCarriedFromPeerInstanceWithoutMainSessionConversation(card) &&
					isTaskCardMainSessionNeverSuccessfullyLaunched(card, currentSummary)
				) {
					return {
						ok: false,
						summary: currentSummary ?? null,
						error: "此认领任务的主会话尚未在本机启动过，没有可续接的对话；请从看板启动新会话。",
					};
				}
				const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
				// 兜底顺序与 `backfillMissingSessionAgentIdsFromDurableSources`（src/server/workspace-registry.ts）
				// 严格同序：**运行时观测事实优先于卡片上的用户意图**。两处解析的是同一个问题——「这条**既存**
				// 会话当时到底由谁跑起来」——同问题必须同答案，否则回填与重启会在同一张卡上给出两个身份。
				//
				// 为什么这里同样是「既存会话」的问题：本 procedure 下游是续跑（priorAgentConversationResumption）→ `--continue`，
				// 续的就是那条已经存在的会话，不是新开一条。
				//
				// `card.agentId` 表达的是「下次想用谁启动」的意图，可能还没有任何会话兑现过它（用户改了卡片 agent
				// 但尚未重启，既存会话的身份仍是上一次跑起来的那个），故只作为观测值缺席时的兜底。
				const effectiveAgentId =
					currentSummary?.agentId ??
					getRuntimeAgentCatalogEntry(
						currentSummary?.agentNativeConversationSessionIdentity?.sourceAgentId as RuntimeAgentId,
					)?.id ??
					card.mostRecentlyLaunchedAgentSessionAgentId ??
					card.agentId ??
					scopedRuntimeConfig.selectedAgentId;
				// 用能力谓词而非 agentId 字面量比较：见 CLAUDE.md「分支判定一律用能力谓词」。
				// 新增非 PTY agent 时这里自动跟上，不会像硬编码那样漏改。
				//
				// 但**光看 agentId 已经不够**：omp 有 TUI / ACP 两条通道，catalog 只记得它的默认通道，
				// 于是一条被钉成 ACP 的 omp 会话会被 agentId 版谓词判成「PTY agent」而放行，然后被
				// 当作 PTY 重启掉。判据因此改读通道本身，且优先级与「这条会话到底跑在哪」一致：
				//   有活体 PTY summary ⇒ 读它盖的章（terminalManager 的 summary 理论上恒是 PTY，
				//   仍照读是为了不依赖这个隐含前提——那正是本次改动之前那批硬编码分叉的成因）；
				//   硬中断后没有活体 summary ⇒ 按「下次启动该走哪条通道」解析（卡片固化 → 全局默认 →
				//   catalog 默认），与 card-detail-view 无活会话时的面板分流同一套优先级。
				assertRuntimeAgentIsNotRetired(effectiveAgentId);
				const usesLegacyCodexProfilePermissions =
					effectiveAgentId === "codex" &&
					(sessionRole && sessionRole !== "main"
						? currentSummary?.codexConfigurationPermissionSelectionSource
						: card.codexConfigurationPermissionSelectionSource) === "profile";
				const recordedSessionPermissionMode =
					currentSummary?.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
						?.taskAgentPermissionMode;
				const effectiveSessionTransport =
					sideSessionLaunchSettings?.sessionTransport ??
					(currentSummary
						? resolveRuntimeAgentSessionTransportFromSummary({
								agentId: effectiveAgentId,
								sessionTransport: currentSummary.sessionTransport,
							})
						: resolveAgentSessionTransportForLaunch({
								agentId: effectiveAgentId,
								cardPinnedSessionTransport:
									body.taskId === card.id
										? (card.resumeSessionTransport ??
											card.initialSessionTransport ??
											card.ompAgentSessionTransport ??
											(card.mostRecentlyLaunchedAgentSessionAgentId === "omp" ? "pty_terminal" : undefined))
										: undefined,
								globalDefaultSessionTransportForNewTasks:
									scopedRuntimeConfig.ompAgentSessionTransportForNewTasks,
							}).effectiveSessionTransport);
				if (effectiveSessionTransport !== "pty_terminal") {
					return {
						ok: false,
						summary: null,
						error: "Refresh is only available for active TUI terminal agents.",
					};
				}
				const resolvedConfig =
					effectiveAgentId !== scopedRuntimeConfig.selectedAgentId
						? { ...scopedRuntimeConfig, selectedAgentId: effectiveAgentId }
						: scopedRuntimeConfig;
				const resolved = resolveAgentCommand(resolvedConfig);
				if (!resolved) {
					const error = recordUnresolvableAgentCommand({
						workspaceId: workspaceScope.workspaceId,
						taskId: body.taskId,
						runtimeConfig: resolvedConfig,
						elapsedMs: Date.now() - receivedAtMs,
					});
					return { ok: false, summary: null, error };
				}
				// 用 workspaceTaskId 解析工作目录：侧问会话与宿主任务共用同一个 worktree。用会话 id 解析会
				// 让 resolveExistingTaskCwdOrEnsure 的 ensure 以 session id 另造一个空 worktree，
				// 那才是「重启后什么上下文都没有」的实伤。
				const taskCwd = await resolveExistingTaskCwdOrEnsure({
					cwd: workspaceScope.workspacePath,
					taskId: workspaceTaskId,
					baseRef: card.baseRef,
					worktreeMode: card.worktreeMode,
				});
				// 「Restart terminal session」续的是这条会话自己的上一段对话，故模型一律以转录里读到的
				// 真实模型为准，卡片值只在探针问不出结论时兜底。带上会话的原生会话身份，让探针按 id 取，
				// 而不是按「工作目录里最近那段对话」——共用 cwd 时后者会把别人的模型套过来。
				const resumedTerminalAgentModelOverrideSettings =
					await resolveResumedTerminalAgentSessionModelOverrideSettings({
						agentId: resolved.agentId,
						// 写回以会话自身为键：侧问会话在看板上没有卡片，这次回写天然 no-op，绝不污染主卡。
						taskId: body.taskId,
						taskCwd,
						agentNativeConversationSessionIdentity: currentSummary?.agentNativeConversationSessionIdentity,
						workspaceScope,
						cardTerminalAgentModelOverrideSettings: sideSessionLaunchSettings
							? sideSessionLaunchSettings.terminalAgentModelOverrideSettings
							: card.terminalAgentModelOverrideSettings,
						broadcastRuntimeWorkspaceStateUpdated: deps.broadcastRuntimeWorkspaceStateUpdated,
					});
				const refreshTaskTerminalRequest = {
					...(assertAutomaticResumeNotExplicitlyStopped
						? {
								revalidateExistingMainSessionHandoverTargetBeforeLaunch:
									assertAutomaticResumeNotExplicitlyStopped,
							}
						: {}),
					...(card.codexReasoningEffortFollowsNativeConfiguration
						? { codexReasoningEffortFollowsNativeConfiguration: true }
						: {}),
					taskId: body.taskId,
					...(body.additionalAgentStartupArgumentsForThisRestart !== undefined
						? {
								additionalAgentStartupArgumentsForThisRestart:
									body.additionalAgentStartupArgumentsForThisRestart,
							}
						: {}),
					// 补回这两个字段（此前重建请求把它们丢了）：
					//   workspaceTaskId 决定 hook env 里的 KANBAN_TASK_ID 归属；
					//   taskConversationSessionMetadata 驱动侧问会话的只读约束（session-manager 的
					//   readOnlyQuestionSession），丢了就等于重启一次侧问会话它就能写文件了。
					// 且这份重建请求会覆盖 entry.restartRequest，残缺一次就会被此后的崩溃自动重启永久继承。
					workspaceTaskId,
					// 主会话重启采用卡片的最新模式，侧会话与交接中已固定的接任会话保留自己的模式。
					taskConversationMode:
						body.taskId !== resolveMainTaskConversationSessionId(card) ||
						(isTaskMainSessionHandoverSuspendingAutomaticActions(card) &&
							handover?.existingTargetSessionBinding?.taskConversationSessionId === body.taskId)
							? currentSummary?.taskConversationMode
							: (card.taskConversationMode ?? "operational"),
					...(currentSummary?.taskConversationSessionMetadata
						? { taskConversationSessionMetadata: currentSummary.taskConversationSessionMetadata }
						: {}),
					agentId: resolved.agentId,
					binary: resolved.binary,
					args: resolved.args,
					...(usesLegacyCodexProfilePermissions ? { usesLegacyCodexProfilePermissions: true } : {}),
					taskAgentPermissionMode: resolveEffectiveTaskAgentPermissionMode(
						usesLegacyCodexProfilePermissions
							? "ask_for_every_tool_use"
							: sessionRole === "main" && card.codexConfigurationPermissionSelectionSource === "task_local"
								? card.taskAgentPermissionMode
								: (recordedSessionPermissionMode ?? card.taskAgentPermissionMode),
						scopedRuntimeConfig.agentAutonomousModeEnabled,
					),
					autoContinueOnConnectionDropEnabled: scopedRuntimeConfig.autoContinueOnConnectionDropEnabled,
					codexModelCapacityErrorAutoContinuationEnabled:
						scopedRuntimeConfig.codexModelCapacityErrorAutoContinuationEnabled,
					codexReasoningEffortOverride: sideSessionLaunchSettings
						? sideSessionLaunchSettings.codexReasoningEffortOverride
						: card.codexReasoningEffortOverride,
					cwd: taskCwd,
					prompt: "",
					images: undefined,
					startInPlanMode: undefined,
					// 同一入口承接人点的「重启终端会话」与前端陈旧会话自动续跑，二者只靠客户端声明区分。
					priorAgentConversationResumption: createPriorAgentConversationResumption(
						body.taskSessionStartOriginDeclaredByClient === "stale_session_client_auto_resume"
							? "stale_reclaimed_session_auto_resume_on_user_visit"
							: "user_requested_agent_session_restart",
					),
					cols: body.cols,
					rows: body.rows,
					workspaceId: workspaceScope.workspaceId,
					projectPath: workspaceScope.workspacePath,
					parentSessionId: undefined,
					taskAgentSessionInitialization: undefined,
					terminalAgentModelOverrideSettings: resumedTerminalAgentModelOverrideSettings,
				};
				// 客户端未声明即按「人点的刷新」记账。前端的陈旧会话自动续跑打的是同一个入口，
				// 靠它显式声明 stale_session_client_auto_resume 才分得开。
				const refreshTaskSessionStartOrigin =
					body.taskSessionStartOriginDeclaredByClient ?? "refresh_task_terminal";
				// 「从既有对话迁入」（只有人在终端面板上选定后才会带）：先迁入、钉身份，再按 id 续跑。
				// 「从既有对话迁入」与「停止后台会话并在这里续跑」都只有人在终端面板上选定 / 确认后才会带：前者先迁入、
				// 钉身份再按 id 续跑；后者在对话被 Claude 后台会话占着又不能安全收回时，不再看是否安全，停掉后续跑。
				// 两者都没带时保持两参调用，与旧行为逐字一致。
				const refreshOptions = {
					...(body.adoptExistingAgentConversationAsTaskSessionIdentity
						? {
								adoptExistingAgentConversationAsTaskSessionIdentity:
									body.adoptExistingAgentConversationAsTaskSessionIdentity,
							}
						: {}),
					...(body.forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser
						? { forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser: true }
						: {}),
				};
				const summary = await withCommittedTransport(
					workspaceScope.workspaceId,
					body.taskId,
					"pty_terminal",
					async () => {
						return Object.keys(refreshOptions).length > 0
							? await terminalManager.refreshTaskTerminal(
									refreshTaskTerminalRequest,
									refreshTaskSessionStartOrigin,
									refreshOptions,
								)
							: await terminalManager.refreshTaskTerminal(
									refreshTaskTerminalRequest,
									refreshTaskSessionStartOrigin,
								);
					},
				);
				for (const [phase, elapsedMs] of [
					["frontend_automatic_resume_visible_dwell", body.automaticResumeFrontendVisibleDwellElapsedMs],
					["server_refresh_request_to_runtime_started", Date.now() - receivedAtMs],
				] as const) {
					if (elapsedMs === undefined) continue;
					void recordTaskSessionStartDiagnostic({
						event: "phase_completed",
						phase,
						elapsedMs,
						phaseDurationMs: elapsedMs,
						workspaceId: workspaceScope.workspaceId,
						taskId: body.taskId,
						requestedAgentId: resolved.agentId,
						effectiveAgentId: summary.agentId,
						runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? undefined,
						error: null,
						session: null,
					});
				}
				// 重启也是一次启动：把 agent 身份重新钉到卡片上，让「靠兜底才救回来的会话」在下一次硬中断时
				// 不必再靠兜底。
				//
				// 键**必须**是 body.taskId 而不是 workspaceTaskId（见上面的划界）：侧问会话在看板上没有卡片，
				// 这次写回对它天然 no-op；换成 workspaceTaskId 就会把侧问会话跑的 agent 写进主卡，
				// 主会话下一次硬中断后会被兜底解析成侧问用的那个 agent。
				await persistMostRecentlyLaunchedAgentSessionAgentIdOntoCard({
					workspaceScope,
					workspaceTaskId,
					taskId: body.taskId,
					agentId: resolved.agentId,
					broadcastRuntimeWorkspaceStateUpdated: deps.broadcastRuntimeWorkspaceStateUpdated,
				});
				if (summary.sessionSystemPromptSnapshot)
					await persistTaskSessionBeforeReturningLaunchResponse(workspaceScope.workspacePath, summary, () =>
						terminalManager.getSummary(body.taskId),
					).catch((error: unknown) =>
						reportSuppressedFailure("runtime-api.persist-refreshed-system-prompt", error),
					);
				return {
					ok: true,
					summary,
					mode: "resume",
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		stopTaskSession: async (workspaceScope, input) => {
			try {
				const body = parseTaskSessionStopRequest(input);
				assertNotHomeAgentSession(body.taskId);
				const stoppingSwitch = currentNativeChatSwitch(workspaceScope.workspaceId, body.taskId);
				stoppingSwitch?.cancel();
				let switchCard: RuntimeBoardCard | undefined;
				try {
					const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
					const card = board.columns
						.flatMap((column) => column.cards)
						.find(
							(card) => card.id === body.taskId || resolveMainTaskConversationSessionId(card) === body.taskId,
						);
					if (card?.sessionTransportSwitch && stoppingSwitch?.phase !== "switching") switchCard = card;
					if (card)
						for (const operation of await listTaskClosureOperations({
							workspaceId: workspaceScope.workspaceId,
							taskId: card.id,
							taskIncarnationCreatedAtEpochMs: card.createdAt,
						})) {
							if (operation.reopening && !["completed", "cancelled"].includes(operation.reopening.phase))
								await requestTaskClosureLifecycleCancellation(operation);
						}
				} catch (error) {
					logAgentSessionRetentionWarning(`重开操作的 Stop 撤销证据暂不可写，继续停止会话：${String(error)}`);
				}
				// 自动收尾的持久暂停或取消失败不能拦住用户停止 agent 本体。
				await deps.onTaskSessionStopRequested?.(workspaceScope.workspaceId, body.taskId).catch((error: unknown) => {
					logAgentSessionRetentionWarning(
						`显式停止的程序化工作取消证据写入失败 taskId=${body.taskId} error=${String(error)}`,
					);
				});
				const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const relatedTaskConversationSessionIds = new Set<string>([body.taskId]);
				const terminalTaskSessionSummaries =
					typeof terminalManager.listSummaries === "function" ? terminalManager.listSummaries() : [];
				for (const summary of [...terminalTaskSessionSummaries, ...acpTaskSessionService.listSummaries()]) {
					if (summary.taskConversationSessionMetadata?.workspaceTaskId === body.taskId) {
						relatedTaskConversationSessionIds.add(summary.taskId);
					}
				}
				let explicitStopRecorded = false;
				await conversationSessions
					.recordExplicitStop(workspaceScope, body.taskId, [...relatedTaskConversationSessionIds])
					.then(() => {
						explicitStopRecorded = true;
					})
					.catch((error: unknown) => {
						logAgentSessionRetentionWarning(
							`侧会话 Stop 标记补充写入失败 taskId=${body.taskId} error=${String(error)}`,
						);
					});
				let summary: RuntimeTaskSessionSummary | null = null;
				let processExitConfirmed = body.confirmProcessExit === true;
				for (const taskConversationSessionId of relatedTaskConversationSessionIds) {
					await requestSessionOwnedBackgroundAgentExecutionCancellation({
						workspaceId: workspaceScope.workspaceId,
						taskId: taskConversationSessionId,
					}).catch((error: unknown) => {
						logAgentSessionRetentionWarning(
							`后台 Agent 取消请求写入失败 taskId=${taskConversationSessionId} error=${String(error)}`,
						);
					});
					let acpSummary: RuntimeTaskSessionSummary | null;
					let terminalSummary: RuntimeTaskSessionSummary | null;
					if (body.confirmProcessExit) {
						acpSummary = acpTaskSessionService.getSummary(taskConversationSessionId);
						if (acpSummary) {
							const stoppedRuntimeSessionIncarnationId = acpSummary.runtimeSessionIncarnationId;
							const hadLiveConnection = acpTaskSessionService.hasLiveTaskSession(taskConversationSessionId);
							const hadConfirmedProcessExit = acpSummary.pid === null && acpSummary.exitCode !== null;
							const stopped =
								await acpTaskSessionService.stopTaskSessionForReclamation(taskConversationSessionId);
							processExitConfirmed &&=
								(hadLiveConnection && stopped.rootProcessExitConfirmed) || hadConfirmedProcessExit;
							acpSummary = acpTaskSessionService.getSummary(taskConversationSessionId);
							processExitConfirmed &&=
								acpSummary?.runtimeSessionIncarnationId === stoppedRuntimeSessionIncarnationId &&
								!acpTaskSessionService.hasLiveTaskSession(taskConversationSessionId);
							terminalSummary = null;
						} else {
							const stopped = await terminalManager.stopTaskSessionAndConfirmExit(taskConversationSessionId);
							terminalSummary = stopped.summary;
							processExitConfirmed &&= stopped.processExitConfirmed;
						}
					} else {
						acpSummary = await acpTaskSessionService.stopTaskSession(taskConversationSessionId);
						terminalSummary = acpSummary ? null : terminalManager.stopTaskSession(taskConversationSessionId);
					}
					if (taskConversationSessionId === body.taskId) {
						summary = acpSummary ?? terminalSummary ?? summary;
					}
				}
				if (
					switchCard &&
					!terminalManager.hasLiveTaskSession(body.taskId) &&
					!acpTaskSessionService.hasLiveTaskSession(body.taskId) &&
					(!switchCard.sessionTransportSwitch?.requiresStop || processExitConfirmed)
				) {
					await clearLocalSwitch(
						workspaceScope,
						switchCard,
						deps,
						buildTaskMutationIntentForKanbanRuntimeSystemComponent(
							"runtime_persist_conversation_session_target_transport",
							"task_conversation_session_transport_switch",
						),
					);
				}
				return {
					ok: body.confirmProcessExit
						? explicitStopRecorded && processExitConfirmed
						: relatedTaskConversationSessionIds.size > 1 || Boolean(summary),
					summary,
					...(body.confirmProcessExit ? { explicitStopRecorded, processExitConfirmed } : {}),
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		// 「agent 问了你一个问题」的 durable 账本读侧。刻意**不**读会话内存：提问它的那个进程可能
		// 早已被回收，UI 要呈现的正是「独立于会话存活」的那份记录。
		listAgentRaisedPendingUserDecisions: async (workspaceScope, input) => {
			const taskId = input.taskId?.trim();
			if (isHomeAgentSessionId(taskId)) return { decisions: [], transcriptRecoveryNotice: null };
			let decisions = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
			let transcriptRecoveryNotice: string | null = null;
			const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
			let currentCard:
				| Awaited<ReturnType<typeof loadWorkspaceBoardById>>["columns"][number]["cards"][number]
				| undefined;
			if (taskId) {
				const {
					summary: currentSummary,
					card,
					native,
				} = await readQuestionContext(workspaceScope, taskId, terminalManager.getSummary(taskId));
				currentCard = card ?? undefined;
				const initialization = currentCard?.taskAgentSessionInitialization;
				const identity = currentSummary?.agentNativeConversationSessionIdentity;
				const effectiveAgentId = currentSummary?.agentId ?? currentCard?.agentId;
				const sessionId =
					identity?.sourceAgentId === "codex"
						? identity.nativeSessionId
						: initialization?.sourceAgentId === "codex" &&
								initialization.sourceSessionReuseMode === "resume_existing_session"
							? initialization.sourceSessionId
							: null;
				const antigravitySessionId =
					identity?.sourceAgentId === "antigravity"
						? identity.nativeSessionId
						: initialization?.sourceAgentId === "antigravity" &&
								initialization.sourceSessionReuseMode === "resume_existing_session"
							? initialization.sourceSessionId
							: null;
				if (effectiveAgentId === "codex" && !native && sessionId) {
					const recovered = await reconcileCodexUserQuestionTranscriptForTask({
						workspaceId: workspaceScope.workspaceId,
						taskId,
						sessionId,
						transcriptPath: identity?.sourceAgentId === "codex" ? identity.transcriptPath : null,
						summary: currentSummary,
					});
					transcriptRecoveryNotice = recovered.transcriptRecoveryNotice;
					decisions = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
				} else if (effectiveAgentId === "codex" && !native && currentSummary) {
					transcriptRecoveryNotice = "暂时无法确认旧对话归属，旧问答记录尚未恢复。";
				} else if (effectiveAgentId === "antigravity" && antigravitySessionId) {
					const recovered = await reconcileAntigravityUserQuestionTranscriptForTask({
						workspaceId: workspaceScope.workspaceId,
						taskId,
						sessionId: antigravitySessionId,
						transcriptPath: identity?.sourceAgentId === "antigravity" ? identity.transcriptPath : null,
						summary: currentSummary,
					});
					transcriptRecoveryNotice = recovered.transcriptRecoveryNotice;
					decisions = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
				} else if (effectiveAgentId === "antigravity" && currentSummary) {
					transcriptRecoveryNotice = "暂时无法确认旧对话归属，旧问答记录尚未恢复。";
				}
			}
			const reconciliationAcpService = decisions.some(
				(decision) =>
					usesStructuredConversationService(decision.sessionTransport) && !isHomeAgentUserDecision(decision),
			)
				? await deps.getScopedAcpTaskSessionService(workspaceScope)
				: null;
			let reconciledAnyAnsweredDecision = false;
			for (const decision of decisions) {
				if (
					(!taskId || decision.taskId === taskId) &&
					!isHomeAgentUserDecision(decision) &&
					decision.status === "answered" &&
					!decision.answerHandledConfirmation &&
					decision.answerDeliveryState !== "delivered"
				) {
					reconciledAnyAnsweredDecision = true;
					await reconcileAgentRaisedPendingUserDecisionAnswerDelivery({
						workspaceId: workspaceScope.workspaceId,
						decisionId: decision.decisionId,
						getSummary: (id) => reconciliationAcpService?.getSummary(id) ?? terminalManager.getSummary(id),
					});
				}
			}
			if (reconciledAnyAnsweredDecision) {
				decisions = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
			}
			const alreadyHasOpenDecisionForTask =
				taskId !== undefined &&
				decisions.some((decision) => decision.taskId === taskId && isOpenAgentRaisedPendingUserDecision(decision));
			if (taskId && !alreadyHasOpenDecisionForTask && currentCard) {
				// 历史补录只在用户打开一个具体任务时触发。Claude 只查该 worktree 可直接寻址的目录；
				// Codex 只接受卡片已知的精确 session id，绝不为此跑全盘 rollout 内容扫描。
				const knownAgentId = terminalManager.getSummary(taskId)?.agentId ?? currentCard.agentId;
				const agentId = knownAgentId ?? (await deps.loadScopedRuntimeConfig(workspaceScope)).selectedAgentId;
				if (agentId === "claude") {
					let taskCwd: string | null = null;
					try {
						taskCwd = await resolveTaskCwd({
							cwd: workspaceScope.workspacePath,
							taskId,
							baseRef: currentCard.baseRef,
							ensure: false,
							worktreeMode: currentCard.worktreeMode,
						});
					} catch {
						// Worktree 已不存在时不为了 salvage 重建它；这是只读、按需的保守恢复。
					}
					const knownSessionInitialization = currentCard.taskAgentSessionInitialization;
					const salvaged = taskCwd
						? await salvageLatestUnansweredClaudeUserQuestionForTask({
								workspacePath: taskCwd,
								...(knownSessionInitialization?.sourceAgentId === "claude"
									? { knownSessionId: knownSessionInitialization.sourceSessionId }
									: {}),
							})
						: null;
					if (salvaged) {
						const summary = terminalManager.getSummary(taskId);
						await recordAgentRaisedPendingUserDecision(workspaceScope.workspaceId, {
							decisionId: `${taskId}:${salvaged.payload.decisionSourceId}`,
							workspaceTaskId: currentCard.id,
							nativeConversationSessionId: salvaged.payload.nativeConversationSessionId,
							taskId,
							workspaceId: workspaceScope.workspaceId,
							agentId,
							sessionTransport: getRuntimeAgentSessionTransport(agentId),
							decisionKind: "ordinary_user_question",
							questionMarkdown: salvaged.payload.questionMarkdown,
							options: salvaged.payload.options,
							allowsFreeformAnswer: salvaged.payload.allowsFreeformAnswer,
							orderedQuestions: salvaged.payload.orderedQuestions,
							askedAt: salvaged.askedAt,
							graceDeadlineAt: summary?.agentSessionRuntimeReclamationEligibleAt ?? null,
							// 补录来的问题出自某个**先前**的会话活体（转录里记着它、账本却没有），绝不能标成当前活体：
							// 那会让 UI 以为 agent 此刻正停在终端选择器上而默认折叠、投递也会去发 Esc。
							originRuntimeSessionIncarnationId: null,
							originTurnSequence: summary?.agentResponseGenerationTurnSequence ?? 0,
							sourceHarnessSignal: salvaged.sourceHarnessSignal,
						});
						decisions = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
					}
				}
			}
			return {
				transcriptRecoveryNotice,
				decisions: decisions
					.filter(
						(decision) =>
							isOpenAgentRaisedPendingUserDecision(decision) && (!taskId || decision.taskId === taskId),
					)
					.map((decision) => ({
						decisionId: decision.decisionId,
						nativeConversationSessionId: decision.nativeConversationSessionId,
						taskId: decision.taskId,
						agentId: decision.agentId,
						decisionKind: decision.decisionKind,
						questionMarkdown: decision.questionMarkdown,
						options: decision.options,
						allowsFreeformAnswer: decision.allowsFreeformAnswer,
						orderedQuestions: resolveAgentRaisedPendingUserDecisionOrderedQuestions(decision),
						askedAt: decision.askedAt,
						reclaimedAt: decision.reclaimedAt,
						answerDeliveryState: decision.answerDeliveryState,
						lastAnswerDeliveryFailureReason: decision.lastAnswerDeliveryFailureReason,
						answerDeliveryNextReconciliationAt:
							decision.answerDeliveryReconciliation?.nextReconciliationAt ??
							decision.answerDeliveryAttempts?.at(-1)?.nextReconciliationAt ??
							(decision.answerDeliveryState === "delivery_in_progress" ? Date.now() + 15_000 : null),
						originRuntimeSessionIncarnationId: decision.originRuntimeSessionIncarnationId,
						nativeToolCallOutcome: decision.nativeToolCallOutcome,
						pendingAnswerDraft: decision.status === "pending" ? (decision.pendingAnswerDraft ?? null) : null,
						recordedAnswerQuestionAnswers:
							decision.answer === null
								? null
								: (decision.answer.orderedQuestionAnswers ?? [
										{
											decisionQuestionId: "question-0",
											selectedOptionIds: decision.answer.selectedOptionIds,
											freeformText: decision.answer.freeformText,
										},
									]),
					})),
			};
		},
		reconcileAgentRaisedPendingUserDecisionAnswerDelivery: async (workspaceScope, input) => {
			const manager = await deps.getScopedTerminalManager(workspaceScope);
			const acpService = await deps.getScopedAcpTaskSessionService(workspaceScope);
			const record = await reconcileAgentRaisedPendingUserDecisionAnswerDelivery({
				workspaceId: workspaceScope.workspaceId,
				decisionId: input.decisionId,
				getSummary: (id) => acpService.getSummary(id) ?? manager.getSummary(id),
				force: true,
			});
			if (isHomeAgentUserDecision(record))
				return { ok: false, delivered: false, error: HOME_AGENT_RETIRED_EXECUTION_ERROR };
			return {
				ok: record !== null,
				delivered: record?.answerDeliveryState === "delivered",
				answerDeliveryState: record?.answerDeliveryState,
				lastAnswerDeliveryFailureReason: record?.lastAnswerDeliveryFailureReason,
			};
		},
		confirmAgentRaisedPendingUserDecisionAnswerHandled: async (workspaceScope, input) => {
			const manager = await deps.getScopedTerminalManager(workspaceScope);
			const acpService = await deps.getScopedAcpTaskSessionService(workspaceScope);
			const decision = await reconcileAgentRaisedPendingUserDecisionAnswerDelivery({
				workspaceId: workspaceScope.workspaceId,
				decisionId: input.decisionId,
				getSummary: (id) => acpService.getSummary(id) ?? manager.getSummary(id),
				force: true,
			});
			if (isHomeAgentUserDecision(decision)) return { ok: false, error: HOME_AGENT_RETIRED_EXECUTION_ERROR };
			const record = await confirmAgentRaisedPendingUserDecisionAnswerHandled(
				workspaceScope.workspaceId,
				input.decisionId,
				Date.now(),
			);
			return { ok: record !== null, ...(record ? {} : { error: "仍有发送操作未收敛，请等待后再确认处理。" }) };
		},

		saveAgentRaisedPendingUserDecisionAnswerDraft: async (workspaceScope, input) => {
			try {
				const saved = await saveAgentRaisedPendingUserDecisionAnswerDraft(workspaceScope.workspaceId, input);
				return {
					ok: saved !== null,
					pendingAnswerDraft: saved?.pendingAnswerDraft ?? null,
					decisionIsNoLongerPending: saved === null,
					...(saved === null ? { error: "问题已了结，无法保存草稿" } : {}),
				};
			} catch (error) {
				return {
					ok: false,
					pendingAnswerDraft: null,
					decisionIsNoLongerPending: false,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		answerAgentRaisedPendingUserDecision: async (workspaceScope, input, submission) => {
			try {
				const body = parseAnswerAgentRaisedPendingUserDecisionRequest(input);
				const beforeAnswerRecords = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
				const beforeAnswerDecision = beforeAnswerRecords.find(
					(decision) => decision.decisionId === body.decisionId,
				);
				if (isHomeAgentUserDecision(beforeAnswerDecision))
					return { ok: false, delivered: false, error: HOME_AGENT_RETIRED_EXECUTION_ERROR };
				const answerManager = await deps.getScopedTerminalManager(workspaceScope);
				const answerAcpService = usesStructuredConversationService(beforeAnswerDecision?.sessionTransport)
					? await deps.getScopedAcpTaskSessionService(workspaceScope)
					: null;
				if (beforeAnswerDecision?.agentId === "codex") {
					const summary = answerManager.getSummary(beforeAnswerDecision.taskId);
					const identity = summary?.agentNativeConversationSessionIdentity;
					if (
						summary?.agentId === "codex" &&
						summary.sessionTransport !== "codex_app_server_subprocess" &&
						identity?.sourceAgentId === "codex"
					) {
						if (
							beforeAnswerDecision.nativeConversationSessionId &&
							beforeAnswerDecision.nativeConversationSessionId !== identity.nativeSessionId
						)
							throw new Error("当前任务已切换原生对话，不能把旧问题答案投递给另一个对话。");
						await reconcileCodexUserQuestionTranscriptForTask({
							workspaceId: workspaceScope.workspaceId,
							taskId: beforeAnswerDecision.taskId,
							sessionId: identity.nativeSessionId,
							transcriptPath: identity.transcriptPath,
							summary,
						});
						const refreshed = (await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId)).find(
							(decision) => decision.decisionId === body.decisionId,
						);
						if (refreshed?.answer?.answerSource === "agent_terminal") return { ok: true, delivered: true };
					}
				} else if (beforeAnswerDecision?.agentId === "antigravity") {
					const summary = answerManager.getSummary(beforeAnswerDecision.taskId);
					const identity = summary?.agentNativeConversationSessionIdentity;
					if (summary?.agentId === "antigravity" && identity?.sourceAgentId === "antigravity") {
						if (
							beforeAnswerDecision.nativeConversationSessionId &&
							beforeAnswerDecision.nativeConversationSessionId !== identity.nativeSessionId
						)
							throw new Error("当前任务已切换原生对话，不能把旧问题答案投递给另一个对话。");
						await reconcileAntigravityUserQuestionTranscriptForTask({
							workspaceId: workspaceScope.workspaceId,
							taskId: beforeAnswerDecision.taskId,
							sessionId: identity.nativeSessionId,
							transcriptPath: identity.transcriptPath,
							summary,
							bypassFileChangeCache: true,
						});
						const refreshed = (await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId)).find(
							(decision) => decision.decisionId === body.decisionId,
						);
						if (refreshed?.answer?.answerSource === "agent_terminal") return { ok: true, delivered: true };
					}
				}

				const checkTarget = async (decision = beforeAnswerDecision) => {
					if (
						decision &&
						beforeAnswerDecision &&
						(decision.decisionId !== beforeAnswerDecision.decisionId ||
							decision.taskId !== beforeAnswerDecision.taskId ||
							!isDeepStrictEqual(decision.binding, beforeAnswerDecision.binding) ||
							!isDeepStrictEqual(decision.orderedQuestions, beforeAnswerDecision.orderedQuestions))
					)
						throw new Error("问题已更新");
					const binding = decision?.binding;
					if (!binding) {
						if (submission) throw new Error("问题代际未核实");
						return;
					}
					const board = await loadWorkspaceBoardById(workspaceScope.workspaceId, { requireCompleteRead: true });
					const card = assertTaskAllowsExecution(board, binding.workspaceTaskId, binding.taskCreatedAt);
					// 自动动作的交接限制不能拦住当前主会话的本人作答，旧主会话不可借此接管。
					if (
						isTaskMainSessionHandoverSuspendingAutomaticActions(card) &&
						resolveMainTaskConversationSessionId(card) !== binding.conversationSessionId
					)
						throw new Error("主会话正在交接");
					for (const sessionId of new Set([binding.workspaceTaskId, binding.conversationSessionId])) {
						await conversationSessions.assertAutomaticSessionResumeNotExplicitlyStopped(
							workspaceScope,
							sessionId,
						);
					}
					const summary =
						answerAcpService?.getSummary(binding.conversationSessionId) ??
						answerManager.getSummary(binding.conversationSessionId);
					if (
						!summary ||
						summary.agentId !== decision.agentId ||
						summary.taskId !== decision.taskId ||
						(summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId) !==
							binding.workspaceTaskId ||
						(decision.nativeConversationSessionId &&
							summary.agentNativeConversationSessionIdentity?.nativeSessionId !==
								decision.nativeConversationSessionId) ||
						(submission &&
							!decision.nativeConversationSessionId &&
							(decision.reclaimedAt != null ||
								resolveSessionFacets(summary).liveness !== "live" ||
								!decision.originRuntimeSessionIncarnationId ||
								decision.originRuntimeSessionIncarnationId !== summary.runtimeSessionIncarnationId))
					)
						throw new Error("会话归属已变或无法核实");
				};
				await checkTarget();
				const result = await createAgentRaisedPendingUserDecisionAnswerDelivery({
					submission,
					checkTarget,
					getSummary: (taskId) => answerAcpService?.getSummary(taskId) ?? answerManager.getSummary(taskId),
					ensureTaskSessionReadyForDelivery: async ({ taskId, sessionTransport }) => {
						await checkTarget();
						// 三种 transport 的「让会话回到可投递状态」手法不同；返回 false 表示恢复不了、
						// 这次投不出去（不是「答案丢了」——答案已经 durable 落库）。
						// 关键：**不能只看 summary 是否存在**。会话被回收后账本条目与 summary 原样保留
						// （回收只终止运行时），光看 summary 会得出「已就绪」的假结论，随后投递必然落空：
						// ACP 的 connection 已被摘除、终端的 entry.active 已置空、Cline 会话已 stop 且
						// 活体被写成 interrupted（sendTaskSessionInput 恰恰拒绝 interrupted）。
						// 故这里必须真的把运行时拉回来——这正是计划 §7.4 第 2 步。
						if (usesStructuredConversationService(sessionTransport)) {
							const acpService = await deps.getScopedAcpTaskSessionService(workspaceScope);
							if (acpService.hasLiveTaskSession?.(taskId)) return true;
							if (
								findWorkspaceBoardCard(await loadWorkspaceBoardById(workspaceScope.workspaceId), taskId)
									?.sessionTransportSwitch
							)
								return false;
							if (
								await withCommittedTransport(workspaceScope.workspaceId, taskId, sessionTransport, () =>
									acpService.resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery(taskId),
								)
							)
								return true;
							// 完整重启后 ACP 的内存启动请求也已丢失，summary 暂存在 terminalManager。
							const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
							const persistedSummary = acpService.getSummary(taskId) ?? terminalManager.getSummary(taskId);
							if (!persistedSummary) return false;
							const resumeRequest = await buildTaskConversationSessionDurableResumeRequest(
								workspaceScope,
								persistedSummary,
							);
							if (!resumeRequest || resumeRequest.requestedAgentSessionTransport !== sessionTransport)
								return false;
							return (
								await runtimeApi.startTaskSession(workspaceScope, resumeRequest, undefined, undefined, {
									kind: "existing_session_resume",
									reason: "programmatic_or_human_message_wake",
								})
							).ok;
						}
						if (sessionTransport === "in_process_cline_sdk") throw new Error(CLINE_AGENT_RETIRED_EXECUTION_ERROR);
						return await resumeTerminalTaskSessionForPendingUserDecisionAnswerDelivery(workspaceScope, taskId);
					},
					deliverTaskSessionInput: async ({
						taskId,
						sessionTransport,
						text,
						originRuntimeSessionIncarnationId,
						idempotencyKey,
						decisionId: answerDecisionId,
						decisionAgentId,
						attemptId,
						dispatchIdempotencyKey,
						persistSubmissionContext,
					}) => {
						const deliveryManager = await deps.getScopedTerminalManager(workspaceScope);
						const deliverySummary = answerAcpService?.getSummary(taskId) ?? deliveryManager.getSummary(taskId);
						const deliveryIdentity = deliverySummary?.agentNativeConversationSessionIdentity;
						const resolvedDeliveryTranscriptPath =
							deliveryIdentity?.transcriptPath ??
							(deliveryIdentity?.sourceAgentId === "antigravity"
								? await resolveVerifiedAntigravityNativeTranscriptPath({
										conversationId: deliveryIdentity.nativeSessionId,
									})
								: null);
						await persistSubmissionContext({
							targetNativeSessionId: deliveryIdentity?.nativeSessionId ?? null,
							targetRuntimeSessionIncarnationId: deliverySummary?.runtimeSessionIncarnationId ?? null,
							workingDirectoryPath: deliverySummary?.workspacePath ?? undefined,
							transcriptPath: resolvedDeliveryTranscriptPath,
							preSubmissionAcceptance: deliverySummary?.agentConversationPromptSubmissionAcceptance ?? null,
						});
						const deliverWithExistingQuestionConstraints = async (): Promise<
							boolean | AgentRaisedPendingUserDecisionAnswerTransportReceipt
						> => {
							try {
								await checkTarget();
							} catch {
								return {
									status: "delivery_failed",
									reason: "cancelled_before_delivery",
									submissionMayHaveStarted: false,
								};
							}
							if (usesStructuredConversationService(sessionTransport)) {
								const acpService = await deps.getScopedAcpTaskSessionService(workspaceScope);
								// ACP 的同步 summary 只代表已发出；等待有界的协议接受回执，不等待整轮结束。
								return await new Promise<InjectionLedgerTerminalDeliveryReceipt>((resolveReceipt) => {
									const resolveAcceptance = (accepted: boolean) =>
										resolveReceipt(
											accepted
												? { status: "delivered_and_submit_confirmed", reason: null }
												: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
										);
									void acpService
										.sendTaskSessionInput(
											taskId,
											text,
											undefined,
											resolveAcceptance,
											dispatchIdempotencyKey,
											(reason) =>
												resolveReceipt({
													status: "delivery_failed",
													reason: "no_active_terminal_session",
													submissionMayHaveStarted: false,
													failureNote: `ACP 在登记输入前拒绝提交：${reason}`,
												}),
										)
										.then((summary) => {
											if (!summary || !summary.agentConversationPromptSubmissionAcceptance)
												resolveAcceptance(false);
											else if (summary.agentConversationPromptSubmissionAcceptance.status !== "pending") {
												resolveAcceptance(
													summary.agentConversationPromptSubmissionAcceptance.status === "accepted",
												);
											}
										})
										.catch(() => resolveAcceptance(false));
								});
							}
							if (sessionTransport === "in_process_cline_sdk")
								throw new Error(CLINE_AGENT_RETIRED_EXECUTION_ERROR);
							// 终端 agent：submitTaskChatInputWhenReady 要求 entry.active 存在，故必须在
							// ensureTaskSessionReadyForDelivery 之后调用（见交付顺序注释）。
							// Claude 的待答投递与程序消息一样，必须保留输入框里的草稿。
							// durable 待答答案只有在 base 的诚实回执确认提交后才标 delivered；同步 summary 只代表
							// 「已受理」。任何就绪超时、会话退出、被取代或提交确认失败都会结算 false，保留重试资格。
							const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
							// 提问它的那个活体还在、且仍停在提问回合：终端里此刻显示的是交互式选择器，不是输入框。
							// 直接粘贴会被选择器吞掉、回车会替用户选中高亮项——必须先关掉选择器并读屏确认输入框出现。
							// 会话已被回收 / resume 过（活体不同）则选择器早已不在，不发任何按键。
							const liveTerminalSummary = terminalManager.getSummary(taskId);
							const liveTerminalFacets = liveTerminalSummary ? resolveSessionFacets(liveTerminalSummary) : null;
							const agentIsStoppedOnThisQuestionSelectorInLiveTerminal =
								originRuntimeSessionIncarnationId !== null &&
								liveTerminalSummary?.runtimeSessionIncarnationId === originRuntimeSessionIncarnationId &&
								liveTerminalFacets?.turnOwner === "user" &&
								liveTerminalFacets.userTurnKind === "question";
							const expectedNativeSessionId =
								liveTerminalSummary?.agentNativeConversationSessionIdentity?.nativeSessionId;
							const expectedRuntimeSessionIncarnationId = liveTerminalSummary?.runtimeSessionIncarnationId;
							let terminalWriteValidationFailure: Error | null = null;
							const validateCodexQuestionImmediatelyBeforeTerminalWrite =
								decisionAgentId === "codex" || liveTerminalSummary?.agentId === "codex"
									? async () => {
											try {
												const currentTerminalSummary = terminalManager.getSummary(taskId);
												const identity = currentTerminalSummary?.agentNativeConversationSessionIdentity;
												if (
													decisionAgentId !== "codex" ||
													currentTerminalSummary?.agentId !== "codex" ||
													identity?.sourceAgentId !== "codex" ||
													identity.nativeSessionId !== expectedNativeSessionId ||
													currentTerminalSummary?.runtimeSessionIncarnationId !==
														expectedRuntimeSessionIncarnationId
												)
													throw new Error("无法确认原问题所属的 Codex 对话，答案已保存但未投递。");
												const records = await readAgentRaisedPendingUserDecisions(
													workspaceScope.workspaceId,
												);
												const currentDecision = records.find(
													(decision) => decision.decisionId === answerDecisionId,
												);
												if (
													currentDecision?.agentId !== "codex" ||
													currentDecision.taskId !== taskId ||
													(currentDecision.nativeConversationSessionId &&
														currentDecision.nativeConversationSessionId !== identity.nativeSessionId)
												)
													throw new Error("无法确认原问题所属的 Codex 对话，答案已保存但未投递。");
												// 等账本读完再读转录，覆盖问答 hook 尚未入账的原生记录。
												const recovered = await recoverCodexUserQuestionsFromKnownConversation({
													questionHooks: { taskId, records },
													sessionId: identity.nativeSessionId,
													transcriptPath: identity.transcriptPath,
													homeDirectoryPath:
														currentTerminalSummary?.codexConversationStorageHomeDirectoryPath,
												});
												if (recovered.execQuestionUnverified)
													throw new Error(
														"无法唯一核实 Codex 嵌套提问或其作答状态，请检查终端后手动处理。",
													);
												if (recovered.coverage !== "complete")
													throw new Error("旧问答记录尚未完整读取，答案已保存；请稍后重试投递。");
												const nativeQuestion = recovered.exchanges.find(
													(exchange) =>
														`${taskId}:${exchange.payload.decisionSourceId}` === answerDecisionId ||
														`${taskId}:${exchange.callId}` === answerDecisionId,
												);
												if (!nativeQuestion)
													throw new Error("尚未核实原问题的完整记录，答案已保存但未投递。");
												if (
													currentDecision.answer?.answerSource === "agent_terminal" ||
													nativeQuestion.resolution?.resolutionKind === "answered_in_agent_terminal"
												)
													throw new Error("此问题已在 Codex 终端作答，已保存的面板答案不会再次发送。");
												if (recovered.exchanges.at(-1)?.callId !== nativeQuestion.callId)
													throw new Error("此问题已被新提问取代，已保存的面板答案不会发送给新问题。");
												// 跨盘读之后同步复查活体、对话与选择器，再允许 manager 写入。
												const currentAfterTranscriptRead = terminalManager.getSummary(taskId);
												if (
													currentAfterTranscriptRead?.agentId !== "codex" ||
													currentAfterTranscriptRead.agentNativeConversationSessionIdentity
														?.sourceAgentId !== "codex" ||
													currentAfterTranscriptRead?.runtimeSessionIncarnationId !==
														expectedRuntimeSessionIncarnationId ||
													currentAfterTranscriptRead?.agentNativeConversationSessionIdentity
														?.nativeSessionId !== expectedNativeSessionId ||
													currentAfterTranscriptRead.agentNativeConversationSessionIdentity
														.transcriptPath !== identity.transcriptPath
												)
													throw new Error("核验期间 Codex 会话已更换，答案已保存但未投递。");
												const currentTerminalFacets = resolveSessionFacets(currentAfterTranscriptRead);
												const hasLiveQuestion = records.some(
													(decision) =>
														decision.taskId === taskId &&
														decision.agentId === "codex" &&
														decision.nativeToolCallOutcome === undefined &&
														decision.originRuntimeSessionIncarnationId !== null &&
														decision.originRuntimeSessionIncarnationId ===
															currentTerminalSummary?.runtimeSessionIncarnationId &&
														(decision.status === "pending" ||
															(decision.answer?.answerSource === "kanban_panel" &&
																decision.answerDeliveryState !== "delivered")),
												);
												if (hasLiveQuestion)
													throw new Error(
														"Codex 正在等待终端选择题，请在终端作答；已保存的面板答案尚未投递。",
													);
												if (
													currentTerminalFacets.turnOwner === "user" &&
													currentTerminalFacets.userTurnKind === "question"
												)
													throw new Error(
														"正在核实 Codex 终端是否仍显示选择题。面板答案已保存，请稍后重试投递。",
													);
											} catch (error) {
												terminalWriteValidationFailure =
													error instanceof Error ? error : new Error(String(error));
												throw terminalWriteValidationFailure;
											}
										}
									: undefined;
							let selectorDismissalWasExecuted = false;
							const validateAntigravityQuestionImmediatelyBeforeTerminalWrite =
								decisionAgentId === "antigravity" || liveTerminalSummary?.agentId === "antigravity"
									? async (
											phase: "before_selector_dismissal" | "before_terminal_write",
										): Promise<{ shouldDismissLiveQuestionSelector: boolean }> => {
											try {
												const currentTerminalSummary = terminalManager.getSummary(taskId);
												const identity = currentTerminalSummary?.agentNativeConversationSessionIdentity;
												if (
													decisionAgentId !== "antigravity" ||
													currentTerminalSummary?.agentId !== "antigravity" ||
													identity?.sourceAgentId !== "antigravity" ||
													identity.nativeSessionId !== expectedNativeSessionId ||
													currentTerminalSummary?.runtimeSessionIncarnationId !==
														expectedRuntimeSessionIncarnationId
												)
													throw new Error("无法确认原问题所属的 Antigravity 对话，答案已保存但未投递。");
												const records = await readAgentRaisedPendingUserDecisions(
													workspaceScope.workspaceId,
												);
												const currentDecision = records.find(
													(decision) => decision.decisionId === answerDecisionId,
												);
												if (
													currentDecision?.agentId !== "antigravity" ||
													currentDecision.taskId !== taskId ||
													(currentDecision.nativeConversationSessionId &&
														currentDecision.nativeConversationSessionId !== identity.nativeSessionId)
												)
													throw new Error("无法确认原问题所属的 Antigravity 对话，答案已保存但未投递。");
												// 绕过查询缓存新鲜读盘，确保捕获刚落盘的终端抢答或新提问。
												const recovered = await recoverAntigravityUserQuestionsFromKnownConversation({
													sessionId: identity.nativeSessionId,
													transcriptPath: identity.transcriptPath,
												});
												if (recovered.coverage !== "complete")
													throw new Error("旧问答记录尚未完整读取，答案已保存；请稍后重试投递。");
												const nativeQuestion = recovered.exchanges.find(
													(exchange) =>
														`${taskId}:${exchange.payload.decisionSourceId}` === answerDecisionId,
												);
												if (!nativeQuestion)
													throw new Error("尚未核实原问题的完整记录，答案已保存但未投递。");
												if (
													currentDecision.answer?.answerSource === "agent_terminal" ||
													nativeQuestion.resolution?.resolutionKind === "answered_in_agent_terminal"
												)
													throw new Error(
														"此问题已在 Antigravity 终端作答，已保存的面板答案不会再次发送。",
													);
												const activeOrLatestQuestion = selectActiveOrLatestAntigravityUserQuestionExchange(
													recovered.exchanges,
												);
												if (activeOrLatestQuestion?.callId !== nativeQuestion.callId)
													throw new Error("此问题已被新提问取代，已保存的面板答案不会发送给新问题。");
												const currentAfterTranscriptRead = terminalManager.getSummary(taskId);
												if (
													currentAfterTranscriptRead?.agentId !== "antigravity" ||
													currentAfterTranscriptRead.agentNativeConversationSessionIdentity
														?.sourceAgentId !== "antigravity" ||
													currentAfterTranscriptRead.runtimeSessionIncarnationId !==
														expectedRuntimeSessionIncarnationId ||
													currentAfterTranscriptRead.agentNativeConversationSessionIdentity
														?.nativeSessionId !== expectedNativeSessionId ||
													currentAfterTranscriptRead.agentNativeConversationSessionIdentity
														.transcriptPath !== identity.transcriptPath
												)
													throw new Error("核验期间 Antigravity 会话已更换，答案已保存但未投递。");
												const currentTerminalFacets = resolveSessionFacets(currentAfterTranscriptRead);
												// 若核验期间终端切入权限确认或计划评审等非提问模态，绝不误发 Esc 或写入答案。
												if (
													currentTerminalFacets.turnOwner === "user" &&
													(currentTerminalFacets.userTurnKind === "permission" ||
														currentTerminalFacets.userTurnKind === "plan_review")
												)
													throw new Error(
														"Antigravity 终端正在等待权限或计划确认，面板答案已保存且未发送。",
													);
												const sameLiveOriginIncarnation =
													originRuntimeSessionIncarnationId !== null &&
													currentAfterTranscriptRead.runtimeSessionIncarnationId ===
														originRuntimeSessionIncarnationId &&
													currentTerminalFacets.liveness === "live";
												// 即使尾部观察器尚未把 summary 翻为 question，只要新鲜转录确认该活体提问仍未闭合，
												// 也必须走 Esc + 双信号确认，绝不跳过选择器退出直接写入 PTY。
												const shouldDismissLiveQuestionSelector =
													sameLiveOriginIncarnation &&
													(nativeQuestion.resolution === null ||
														(currentTerminalFacets.turnOwner === "user" &&
															currentTerminalFacets.userTurnKind === "question"));
												if (phase === "before_selector_dismissal") {
													if (
														!shouldDismissLiveQuestionSelector &&
														currentTerminalFacets.turnOwner === "user" &&
														currentTerminalFacets.userTurnKind === "question"
													)
														throw new Error(
															"Antigravity 终端仍停留在其他提问选择器上，面板答案已保存，请稍后重试投递。",
														);
													return { shouldDismissLiveQuestionSelector };
												}
												if (
													(currentTerminalFacets.turnOwner === "user" &&
														currentTerminalFacets.userTurnKind === "question") ||
													(!selectorDismissalWasExecuted && shouldDismissLiveQuestionSelector)
												)
													throw new Error(
														"Antigravity 终端仍停留在提问选择器上，面板答案已保存，请稍后重试投递。",
													);
												return { shouldDismissLiveQuestionSelector: false };
											} catch (error) {
												terminalWriteValidationFailure =
													error instanceof Error ? error : new Error(String(error));
												throw terminalWriteValidationFailure;
											}
										}
									: undefined;
							let shouldDismissQuestionSelector = agentIsStoppedOnThisQuestionSelectorInLiveTerminal;
							try {
								await validateCodexQuestionImmediatelyBeforeTerminalWrite?.();
								if (validateAntigravityQuestionImmediatelyBeforeTerminalWrite) {
									const antigravityPrecheck =
										await validateAntigravityQuestionImmediatelyBeforeTerminalWrite(
											"before_selector_dismissal",
										);
									shouldDismissQuestionSelector = antigravityPrecheck.shouldDismissLiveQuestionSelector;
								}
							} catch (error) {
								return {
									status: "delivery_failed",
									reason: "cancelled_before_delivery",
									submissionMayHaveStarted: false,
									failureNote: error instanceof Error ? error.message : String(error),
								};
							}
							if (shouldDismissQuestionSelector) {
								try {
									await checkTarget();
								} catch {
									return {
										status: "delivery_failed",
										reason: "cancelled_before_delivery",
										submissionMayHaveStarted: false,
									};
								}
								const selectorDismissalOutcome =
									await terminalManager.dismissAgentUserQuestionSelectorBeforeProgrammaticAnswerDelivery(
										taskId,
									);
								if (!isAgentUserQuestionSelectorDismissedAndTerminalInputBoxVisible(selectorDismissalOutcome)) {
									// 抛出而不是返回 false：失败原因要原样进账本，让面板如实告诉用户卡在哪。
									return {
										status: "delivery_failed",
										reason: "terminal_prompt_readiness_timeout",
										submissionMayHaveStarted: false,
										failureNote: `无法关闭终端里的提问选择器，答案未投递（${selectorDismissalOutcome}）`,
									};
								}
								selectorDismissalWasExecuted = true;
							}
							const contentionPolicyConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
							let settleTerminalDeliveryOutcome: (outcome: TaskChatInputDeliveryOutcome) => void = () =>
								undefined;
							const terminalDeliveryOutcome = new Promise<TaskChatInputDeliveryOutcome>((resolve) => {
								settleTerminalDeliveryOutcome = resolve;
							});
							let terminalSubmissionWasAuthorized = false;
							let capturedPreSubmissionPosition = false;
							const persistPreSubmissionPositionBeforeTerminalWrite = async () => {
								if (!capturedPreSubmissionPosition) {
									const path = resolvedDeliveryTranscriptPath;
									const metadata = path ? await stat(path).catch(() => null) : null;
									if (metadata)
										await persistSubmissionContext({
											preSubmissionTranscriptByteOffset: metadata.size,
											preSubmissionTranscriptFileIdentity: `${metadata.dev}:${metadata.ino}`,
										});
									capturedPreSubmissionPosition = true;
								}
								await validateCodexQuestionImmediatelyBeforeTerminalWrite?.();
								await validateAntigravityQuestionImmediatelyBeforeTerminalWrite?.("before_terminal_write");
								await checkTarget();
								terminalSubmissionWasAuthorized = true;
							};
							const acceptedSummary = terminalManager.submitTaskChatInputWhenReady(taskId, text, {
								idempotencyKey: dispatchIdempotencyKey,
								codexNativeDeliveryLedgerBinding: {
									ledgerPath: getTaskMessageInjectionLedgerPath(
										getWorkspaceDirectoryPath(workspaceScope.workspaceId),
									),
									ledgerTaskId: taskId,
									idempotencyKey: dispatchIdempotencyKey,
								},
								validateBeforeTerminalWrite: persistPreSubmissionPositionBeforeTerminalWrite,
								onDeliveryOutcome: settleTerminalDeliveryOutcome,
								mayAutoStashAbsentHumanInputBox:
									decisionAgentId !== "claude" &&
									liveTerminalSummary?.agentId !== "claude" &&
									contentionPolicyConfig.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
								preemptivelyStashHumanInputBox: async (contendedTaskId) => {
									const stash = await stashTaskTerminalInputBoxIntoPromptLibraryForWorkspaceScope({
										workspaceScope,
										taskId: contendedTaskId,
										scope: "task",
										initiatedBy: "programmatic_delivery_contention_preemption",
									});
									// 原样把 outcome 交回 manager：它要靠这个区分「瞬态失败，值得再等一拍」与
									// 「确定性失败，再等也是同一句话」，并把真实判据写进日志。折成布尔就把这两件事
									// 一起弄丢了（2026-08-20 事故的排查代价全压在这上面）。
									return stash.outcome;
								},
							});
							if (!acceptedSummary)
								return {
									status: "delivery_failed",
									reason: "no_active_terminal_session",
									submissionMayHaveStarted: false,
								};
							const outcome = await terminalDeliveryOutcome;
							return {
								...outcome,
								// 写入守卫放行后仍会复读输入框。争用或取消都发生在首个字节写出之前。
								submissionMayHaveStarted:
									outcome.submissionMayHaveStarted ??
									(terminalSubmissionWasAuthorized &&
										outcome.reason !== "cancelled_before_delivery" &&
										!isTerminalInputBoxContention(outcome.reason)),
								...(terminalWriteValidationFailure
									? { failureNote: (terminalWriteValidationFailure as Error).message }
									: {}),
							};
						};
						const ledgerPath = getTaskMessageInjectionLedgerPath(
							getWorkspaceDirectoryPath(workspaceScope.workspaceId),
						);
						await withTaskMessageInjectionLedgerLock(ledgerPath, async (records) => {
							const existing = findTaskMessageInjectionRecord(records, taskId, dispatchIdempotencyKey);
							if (existing) throw new Error("答案投递尝试已登记，只允许核验回执");
							return {
								records: [
									...records,
									createPendingTaskMessageInjectionRecord({
										taskId,
										attemptId: taskId,
										source: "user_decision_answer",
										idempotencyKey: dispatchIdempotencyKey,
										promptSha256: createHash("sha256").update(text).digest("hex"),
										nowIso: new Date().toISOString(),
									}),
								],
								result: undefined,
							};
						});
						const registration = deps.recordManagedTaskPromptDeliveries
							? await beginManagedTaskPromptDelivery({
									workspaceId: workspaceScope.workspaceId,
									taskId,
									text,
									deliveryRequestId: `${idempotencyKey}:attempt:${attemptId}`,
									idempotencyKey: dispatchIdempotencyKey,
									origin: { messageType: "user_decision_answer", sourceLabel: answerDecisionId },
									summary: deliverySummary,
								})
							: null;
						const receipt = await deliverWithExistingQuestionConstraints();
						const outcome: AgentRaisedPendingUserDecisionAnswerTransportReceipt =
							typeof receipt === "boolean"
								? receipt
									? { status: "delivered_and_submit_confirmed", reason: null }
									: { status: "delivery_failed", reason: "no_active_terminal_session" }
								: receipt;
						await recordTaskMessageTerminalDeliveryOutcome({
							ledgerPath,
							taskId,
							idempotencyKey: dispatchIdempotencyKey,
							status: outcome.status,
							...(outcome.reason ? { failureReason: outcome.reason } : {}),
							failureDetail: outcome.failureNote,
							submissionMayHaveStarted: outcome.submissionMayHaveStarted,
							codexNativePromptDeliveryEvidence: outcome.codexNativePromptDeliveryEvidence,
							nowIso: new Date().toISOString(),
						});
						await registration?.handle.settle(outcome, outcome.failureNote).catch(() => undefined);
						return outcome;
					},
				}).answerPendingUserDecision({
					workspaceId: workspaceScope.workspaceId,
					decisionId: body.decisionId,
					selectedOptionIds: body.selectedOptionIds,
					freeformText: body.freeformText,
					...(body.orderedQuestionAnswers ? { orderedQuestionAnswers: body.orderedQuestionAnswers } : {}),
				});
				if (!result.ok || result.delivered) return result;
				const recorded = resolveAgentRaisedPendingUserDecisionThroughDuplicateSupersession(
					await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId),
					body.decisionId,
				);
				return {
					...result,
					delivered: recorded?.answerDeliveryState === "delivered",
					answerDeliveryState: recorded?.answerDeliveryState,
					lastAnswerDeliveryFailureReason: recorded?.lastAnswerDeliveryFailureReason,
				};
			} catch (error) {
				return { ok: false, delivered: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
		// 问答记录：已了结的 agent 提问与用户答案（含终端作答时写下的备注）。按需读取——只在用户展开
		// 问答记录时调用；Claude 流式回填，Codex 按已知原生身份读取有界的分页恢复链。
		listAgentRaisedUserDecisionHistoryForTask: async (workspaceScope, input) => {
			const taskId = input.taskId.trim();
			let records = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
			let ledgerEntries = buildAgentRaisedUserDecisionHistoryEntriesFromDecisionLedger(records, taskId);
			const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
			const { summary, card, native, nativeMessages } = await readQuestionContext(
				workspaceScope,
				taskId,
				terminalManager.getSummary(taskId),
			);
			const agentId = summary?.agentId ?? card?.agentId ?? null;
			let transcriptRecoveryNotice: string | null = null;
			let transcriptEntries: Awaited<
				ReturnType<typeof buildAgentRaisedUserDecisionHistoryEntriesFromClaudeTranscripts>
			> = [];
			if (agentId === "claude") {
				let taskCwd: string | null = null;
				try {
					taskCwd = isHomeAgentSessionId(taskId)
						? workspaceScope.workspacePath
						: card
							? await resolveTaskCwd({
									cwd: workspaceScope.workspacePath,
									taskId,
									baseRef: card.baseRef,
									ensure: false,
									worktreeMode: card.worktreeMode,
								})
							: null;
				} catch {
					// worktree 已不存在：只剩显式转录可回填。
				}
				const taskOwnsItsClaudeProjectDirectory =
					taskCwd !== null &&
					!isHomeAgentSessionId(taskId) &&
					resolve(taskCwd) !== resolve(workspaceScope.workspacePath);
				const currentNativeTranscriptPath =
					summary?.agentNativeConversationSessionIdentity?.sourceAgentId === "claude"
						? summary.agentNativeConversationSessionIdentity.transcriptPath
						: null;
				const transcriptFilePaths = await listClaudeTranscriptFilesForTaskUserDecisionHistory({
					explicitTranscriptFilePaths: currentNativeTranscriptPath ? [currentNativeTranscriptPath] : [],
					claudeProjectDirectoryOwnedExclusivelyByTask:
						taskOwnsItsClaudeProjectDirectory && taskCwd !== null
							? join(homedir(), ".claude", "projects", encodeClaudeProjectDirectoryName(taskCwd))
							: null,
				});
				transcriptEntries = await buildAgentRaisedUserDecisionHistoryEntriesFromClaudeTranscripts({
					taskId,
					transcriptFilePaths,
				});
			}
			if (native) {
				transcriptEntries = buildCodexQuestionHistoryEntries(taskId, await nativeMessages());
			} else if (agentId === "codex") {
				const identity = summary?.agentNativeConversationSessionIdentity;
				const initialization = card?.taskAgentSessionInitialization;
				const sessionId =
					identity?.sourceAgentId === "codex"
						? identity.nativeSessionId
						: initialization?.sourceAgentId === "codex" &&
								initialization.sourceSessionReuseMode === "resume_existing_session"
							? initialization.sourceSessionId
							: null;
				if (sessionId) {
					const recovered = await reconcileCodexUserQuestionTranscriptForTask({
						workspaceId: workspaceScope.workspaceId,
						taskId,
						sessionId,
						transcriptPath: identity?.sourceAgentId === "codex" ? identity.transcriptPath : null,
						summary,
					});
					transcriptEntries = recovered.historyEntries;
					transcriptRecoveryNotice = recovered.transcriptRecoveryNotice;
					records = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
					ledgerEntries = buildAgentRaisedUserDecisionHistoryEntriesFromDecisionLedger(records, taskId);
				}
			} else if (agentId === "antigravity") {
				const identity = summary?.agentNativeConversationSessionIdentity;
				const initialization = card?.taskAgentSessionInitialization;
				const sessionId =
					identity?.sourceAgentId === "antigravity"
						? identity.nativeSessionId
						: initialization?.sourceAgentId === "antigravity" &&
								initialization.sourceSessionReuseMode === "resume_existing_session"
							? initialization.sourceSessionId
							: null;
				if (sessionId) {
					const recovered = await reconcileAntigravityUserQuestionTranscriptForTask({
						workspaceId: workspaceScope.workspaceId,
						taskId,
						sessionId,
						transcriptPath: identity?.sourceAgentId === "antigravity" ? identity.transcriptPath : null,
						summary,
					});
					transcriptEntries = recovered.historyEntries;
					transcriptRecoveryNotice = recovered.transcriptRecoveryNotice;
					records = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
					ledgerEntries = buildAgentRaisedUserDecisionHistoryEntriesFromDecisionLedger(records, taskId);
				}
			}

			const taskRecords = records.filter((record) => record.taskId === taskId);
			return {
				transcriptRecoveryNotice,
				historyEntries: mergeAgentRaisedUserDecisionHistoryEntries({
					ledgerEntries,
					transcriptEntries,
					toolUseIdsAlreadyRecordedInDecisionLedger: collectToolUseIdsAlreadyRecordedInDecisionLedger(
						records,
						taskId,
					),
					ledgerQuestionMarkdownsForTask: new Set(
						taskRecords.map((record) =>
							resolveAgentRaisedPendingUserDecisionOrderedQuestions(record)
								.map((question) => question.questionMarkdown)
								.join("\n"),
						),
					),
				}),
			};
		},
		dismissAgentRaisedPendingUserDecision: async (workspaceScope, input) => {
			try {
				const decisionId = input.decisionId.trim();
				if (!decisionId) {
					return { ok: false, error: "decisionId is required" };
				}
				// UI 可能还拿着同一次提问的重复记录的 id（旧版本一问两记），沿重复链找到真正在等答的那条。
				const dismissTarget = resolveAgentRaisedPendingUserDecisionThroughDuplicateSupersession(
					await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId),
					decisionId,
				);
				const dismissed = await dismissAgentRaisedPendingUserDecision(
					workspaceScope.workspaceId,
					dismissTarget?.decisionId ?? decisionId,
					Date.now(),
				);
				return dismissed
					? { ok: true }
					: { ok: false, error: `Pending decision "${decisionId}" cannot be dismissed` };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
		transitionTaskToReview: async (workspaceScope, input) => {
			try {
				const body = parseTaskSessionTransitionToReviewRequest(input);
				assertNotHomeAgentSession(body.taskId);
				// 仅终端 agent（claude/codex）会卡在 agent 回合 / 拖 Review 被打回；Cline SDK 在进程内自报完成、
				// 不经此入口。故只路由到 scoped terminal manager；非终端任务 → null summary → ok:false。
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const summary = terminalManager.transitionToReview(body.taskId, "manual_review");
				return {
					ok: Boolean(summary),
					summary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		actOnAutomaticFailureContinuation: async (workspaceScope, input) => {
			const body = runtimeAutomaticAgentFailureContinuationActionRequestSchema.parse(input);
			if (isHomeAgentSessionId(body.taskId))
				throw new TRPCError({ code: "FORBIDDEN", message: HOME_AGENT_RETIRED_EXECUTION_ERROR });
			return {
				ok: await (await deps.getScopedTerminalManager(workspaceScope)).actOnAutomaticFailureContinuation(
					body.taskId,
					body.episodeId,
					body.action,
				),
			};
		},
		continueConnectionRetrySessions: async (workspaceScope, input) => {
			try {
				const body = parseContinueConnectionRetrySessionsRequest(input);
				if (body.taskIds.some(isHomeAgentSessionId)) throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const triggeredTaskIds = terminalManager.continueConnectionRetrySessions(body.taskIds);
				return {
					ok: true,
					triggeredTaskIds,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					triggeredTaskIds: [],
					error: message,
				};
			}
		},
		dismissConnectionRetrySessions: async (workspaceScope, input) => {
			try {
				const body = parseDismissConnectionRetrySessionsRequest(input);
				if (body.taskIds.some(isHomeAgentSessionId)) throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const dismissedTaskIds = terminalManager.dismissConnectionRetrySessions(body.taskIds);
				await terminalManager.flushAutomaticFailureContinuationPersistence?.(dismissedTaskIds);
				return {
					ok: true,
					dismissedTaskIds,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					dismissedTaskIds: [],
					error: message,
				};
			}
		},
		// park 三件套按这条会话当下的 transport 分派：ACP（omp）会话由 ACP 服务持有 summary（dd2db 2x），其余走终端。
		// 同一个 sidecar、同一个谓词，下游（UI、通知、回收、排队投递）不区分 transport。
		parkTaskAwaitingDispatchedBackgroundWork: async (workspaceScope, input) => {
			try {
				const body = parseTaskParkAwaitingDispatchedBackgroundWorkRequest(input);
				assertNotHomeAgentSession(body.taskId);
				const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				const usesConversationService = isStructuredConversationSession(
					acpTaskSessionService.getSummary(body.taskId),
				);
				const parkOptions = { label: body.label };
				const result = usesConversationService
					? acpTaskSessionService.parkTaskSessionAwaitingDispatchedBackgroundWork(body.taskId, parkOptions)
					: (await deps.getScopedTerminalManager(workspaceScope)).parkTaskSessionAwaitingDispatchedBackgroundWork(
							body.taskId,
							parkOptions,
						);
				if (!result.ok) {
					return { ok: false, summary: null, error: result.error };
				}
				return { ok: true, summary: result.summary };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, summary: null, error: message };
			}
		},
		unparkTaskAwaitingDispatchedBackgroundWork: async (workspaceScope, input) => {
			try {
				const body = parseTaskUnparkAwaitingDispatchedBackgroundWorkRequest(input);
				assertNotHomeAgentSession(body.taskId);
				const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				const usesConversationService = isStructuredConversationSession(
					acpTaskSessionService.getSummary(body.taskId),
				);
				const summary = usesConversationService
					? acpTaskSessionService.unparkTaskSession(body.taskId)
					: (await deps.getScopedTerminalManager(workspaceScope)).unparkTaskSession(body.taskId);
				return { ok: Boolean(summary), summary };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, summary: null, error: message };
			}
		},
		isTaskParkedAwaitingDispatchedBackgroundWork: async (workspaceScope, input) => {
			try {
				const body = parseTaskIsParkedAwaitingDispatchedBackgroundWorkRequest(input);
				const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				const usesConversationService = isStructuredConversationSession(
					acpTaskSessionService.getSummary(body.taskId),
				);
				const state = usesConversationService
					? acpTaskSessionService.getAwaitingDispatchedBackgroundWork(body.taskId)
					: (await deps.getScopedTerminalManager(workspaceScope)).getAwaitingDispatchedBackgroundWork(body.taskId);
				return { ok: true, parked: state.parked, label: state.label, sinceMs: state.sinceMs };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, parked: false, label: null, sinceMs: null, error: message };
			}
		},
		exitCodexTaskConversationSessionPlanMode: async (workspaceScope, input) => {
			let nativeModeExitOperationStarted = false;
			try {
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				assertNotHomeAgentSession(input.taskConversationSessionId);
				const summary = terminalManager.getSummary(input.taskConversationSessionId);
				if (
					!summary ||
					summary.taskId !== input.taskConversationSessionId ||
					summary.runtimeSessionIncarnationId !== input.expectedRuntimeSessionIncarnationId ||
					summary.agentNativeConversationSessionIdentity?.nativeSessionId !==
						input.expectedNativeConversationSessionId
				)
					return { status: "rejected", error: "会话已变化，请刷新当前会话后重试。" };
				const workspaceTaskId = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
				return await withTaskClosureLifecycleLocks(workspaceScope.workspaceId, [workspaceTaskId], async () => {
					const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
					const card = findWorkspaceBoardCard(board, workspaceTaskId);
					if (!card || !doesConversationSessionBelongToTask(summary, workspaceTaskId))
						return { status: "rejected", error: "当前工作区中没有该会话所属的任务。" };
					if (getTaskColumnId(board, workspaceTaskId) === "trash")
						return { status: "rejected", error: "已结案任务为只读，无法更改会话模式。" };
					nativeModeExitOperationStarted = true;
					return await exitCodexNativeConversationPlanMode({
						workspaceId: workspaceScope.workspaceId,
						summary,
						getCurrentLiveSummary: () =>
							terminalManager.hasLiveTaskSession(input.taskConversationSessionId)
								? terminalManager.getSummary(input.taskConversationSessionId)
								: null,
					});
				});
			} catch (error) {
				return {
					status: nativeModeExitOperationStarted ? "unconfirmed" : "rejected",
					error: `${nativeModeExitOperationStarted ? "退出结果尚未确认，可重试" : "无法退出计划模式"}：${error instanceof Error ? error.message : String(error)}`,
				};
			}
		},
		sendTaskSessionInput: async (workspaceScope, input) => {
			try {
				const body = parseTaskSessionInputRequest(input);
				assertNotHomeAgentSession(body.taskId);
				const payloadText = body.appendNewline ? `${body.text}\n` : body.text;
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const currentSummary =
					terminalManager.getSummary(body.taskId) ??
					(await deps.getScopedAcpTaskSessionService(workspaceScope)).getSummary(body.taskId);
				assertRuntimeAgentIsNotRetired(currentSummary?.agentId);
				if (!currentSummary) {
					const persistedState = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
					const card = findWorkspaceBoardCard(persistedState.board, body.taskId);
					assertRuntimeAgentIsNotRetired(persistedState.sessions[body.taskId]?.agentId ?? card?.agentId);
				}
				const taskExecutionFence = readTaskExecutionFenceOfSession(
					workspaceScope.workspaceId,
					body.taskId,
					currentSummary?.taskConversationSessionMetadata?.workspaceTaskId,
				);
				if (taskExecutionFence) return { ok: false, summary: null, error: taskExecutionFence.message };
				const summary = terminalManager.writeInput(body.taskId, Buffer.from(payloadText, "utf8"));
				if (!summary) {
					return {
						ok: false,
						summary: null,
						error: "Task session is not running.",
					};
				}
				return {
					ok: true,
					summary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		getTaskConversationHistoryPage: async (workspaceScope, input, options) => {
			// 仅从持久快照读取，历史查询不取得 terminal manager。
			const readSnapshot = async () => {
				const state = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
				const sessions = removeTaskSessionSummariesOwnedByOtherWorkspaces({
					workspaceId: workspaceScope.workspaceId,
					workspaceRepositoryPath: workspaceScope.workspacePath,
					taskWorktreesHomePath: getTaskWorktreesHomePath(),
					sessions: state.sessions,
				}).sessionsWithoutSummariesOwnedByOtherWorkspaces;
				const card = findWorkspaceBoardCard(state.board, input.workspaceTaskId);
				return { card, sessions, summary: sessions[input.taskConversationSessionId] };
			};
			const historyRequestOrderWatermark = getTaskConversationHistoryCacheStore().allocateRequestOrderWatermark();
			const recordLocalHistoryPageToCache = (
				card: ReturnType<typeof findWorkspaceBoardCard>,
				page: Awaited<ReturnType<typeof loadTaskConversationHistoryPage>>,
			) => {
				if (options?.skipHistoryCacheWriteThrough || page.availability === "unavailable") return;
				getTaskConversationHistoryCacheStore().mergeHistoryPage(
					{
						workspaceId: workspaceScope.workspaceId,
						workspaceTaskId: input.workspaceTaskId,
						taskConversationSessionId: input.taskConversationSessionId,
						taskIncarnationCreatedAtEpochMs: card?.createdAt ?? null,
					},
					input,
					page,
					0,
					historyRequestOrderWatermark,
				);
			};
			const loadPage = async ({ card, sessions, summary }: Awaited<ReturnType<typeof readSnapshot>>) => {
				const owned =
					card &&
					summary &&
					summary.taskId === input.taskConversationSessionId &&
					doesConversationSessionBelongToTask(summary, card.id) &&
					isStructuredConversationSession(summary);
				const retainedMessages = owned
					? (await deps.getScopedAcpTaskSessionService(workspaceScope)).listMessages(
							input.taskConversationSessionId,
						)
					: undefined;
				let questions: RuntimeTaskChatMessage[] = [];
				if (
					owned &&
					summary.sessionTransport === "codex_app_server_subprocess" &&
					!options?.skipHistoryCacheWriteThrough
				) {
					const saved = await readCodexQuestionHistory(workspaceScope.workspaceId, card.createdAt, summary);
					const byId = new Map(saved.map((m) => [m.meta?.userDecision?.decisionId, m]));
					// 内存只覆盖本请求，尤其不能把尚在等答的磁盘题面当作旧的已结束问卷。
					for (const m of retainedMessages ?? []) {
						const decision = m.meta?.userDecision;
						if (
							m.meta?.source !== "codex_app_server" ||
							!decision?.questions ||
							m.projection?.workspaceTaskId !== card.id ||
							m.projection.conversationSessionId !== summary.taskId
						)
							continue;
						if (decision.resolvedOutcome) byId.set(decision.decisionId, m);
						else byId.delete(decision.decisionId);
					}
					questions = [...byId.values()];
				}
				return loadTaskConversationHistoryPage({
					request: input,
					card,
					sessions,
					retainedMessages,
					codexQuestions: questions,
					nativeHistoryScope: workspaceScope,
				});
			};
			const initial = await readSnapshot();
			const page = await loadPage(initial);
			if (!page.nativeHistoryLookup) {
				recordLocalHistoryPageToCache(initial.card, page);
				return page;
			}
			const current = await readSnapshot();
			const superseded =
				nativeHistoryOwnershipFingerprint(initial.card, initial.summary, initial.sessions) !==
				nativeHistoryOwnershipFingerprint(current.card, current.summary, current.sessions);
			if (!superseded) {
				recordLocalHistoryPageToCache(initial.card, page);
				return page;
			}
			// 读取期间补写身份或更换任务代次时，只以新快照及权威绑定回应。
			if (
				initial.card?.createdAt === current.card?.createdAt &&
				!input.cursor &&
				current.summary?.agentNativeConversationSessionIdentity
			) {
				const retryPage = await loadPage(current);
				recordLocalHistoryPageToCache(current.card, retryPage);
				return retryPage;
			}
			return {
				availability: "unavailable",
				messages: [],
				nextCursor: null,
				unavailabilityReason: "snapshot_invalid",
				notice: "原生会话归属在读取期间发生变化，请刷新后重试。",
			};
		},
		getTaskConversationHistoryMessageBodies: async (workspaceScope, input) => {
			const state = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
			const sessions = removeTaskSessionSummariesOwnedByOtherWorkspaces({
				workspaceId: workspaceScope.workspaceId,
				workspaceRepositoryPath: workspaceScope.workspacePath,
				taskWorktreesHomePath: getTaskWorktreesHomePath(),
				sessions: state.sessions,
			}).sessionsWithoutSummariesOwnedByOtherWorkspaces;
			const card = findWorkspaceBoardCard(state.board, input.workspaceTaskId);
			const response = await loadTaskConversationHistoryMessageBodies({
				request: input,
				card,
				sessions,
				nativeHistoryScope: workspaceScope,
			});
			if (response.availability !== "unavailable") {
				getTaskConversationHistoryCacheStore().mergeMessageBodies(
					{
						workspaceId: workspaceScope.workspaceId,
						workspaceTaskId: input.workspaceTaskId,
						taskConversationSessionId: input.taskConversationSessionId,
						taskIncarnationCreatedAtEpochMs: card?.createdAt ?? null,
					},
					input,
					response,
					0,
				);
			}
			return response;
		},
		getTaskChatMessages: async (workspaceScope, input) => {
			try {
				const body = parseTaskChatMessagesRequest(input);
				// 结构化聊天消息只由当前 ACP 会话提供。
				// 判据必须是「ACP 账本里有这条会话、且它盖的是 ACP 通道章」：omp 的 TUI 与 ACP 两条通道
				// 共用 agentId="omp"，只看账本里有没有 entry 会让一条切回 TUI 的会话继续读 ACP 的旧消息表。
				const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				if (isStructuredConversationSession(acpTaskSessionService.getSummary(body.taskId))) {
					const projection = acpTaskSessionService.getChatProjection?.(body.taskId);
					return {
						ok: true,
						messages: acpTaskSessionService.listMessages(body.taskId),
						...(projection
							? {
									projection,
									capabilities: {
										runningTurnInput: "after_agent_turn" as const,
										exactRewind: "unavailable" as const,
										runtimeRestartRecovery: "resume_history_after_confirmed_exit" as const,
										freeTextQuestionForms: true,
									},
								}
							: {}),
					};
				}
				// 冷读只从已核验的原生历史恢复显示，不启动宿主或重新开放旧审批。
				const persisted = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
				const previous = persisted.sessions[body.taskId];
				if (
					isLocalNativeChatSession(previous) ||
					(!previous && findWorkspaceBoardCard(persisted.board, body.taskId)?.initialSessionTransport)
				) {
					if (!previous?.agentNativeConversationSessionIdentity) return { ok: true, messages: [] };
					const workspaceTaskId = previous.taskConversationSessionMetadata?.workspaceTaskId ?? body.taskId;
					const history = await runtimeApi.getTaskConversationHistoryPage(workspaceScope, {
						workspaceTaskId,
						taskConversationSessionId: body.taskId,
						transcriptReadConsistency: "stable_snapshot",
					});
					const showNotice = history.nextCursor || history.availability === "partially_available";
					const generation = previous.runtimeSessionIncarnationId ?? "cold";
					const cursor = {
						workspaceTaskId,
						conversationSessionId: body.taskId,
						generation,
						sequence: history.messages.length + (showNotice ? 1 : 0),
					};
					const current = acpTaskSessionService.getChatProjection?.(body.taskId);
					if (current)
						return { ok: true, messages: acpTaskSessionService.listMessages(body.taskId), projection: current };
					if (history.availability === "unavailable")
						return { ok: false, messages: [], error: "原生对话历史尚未核验，请稍后重新核验。" };
					// 冷读仅保留已结束的问卷。旧审批、Plan、仍待答的请求均不能成为交互入口。
					const messages: RuntimeTaskChatMessage[] = history.messages.map((message) => {
						const d = message.meta?.userDecision;
						if (
							message.meta?.source === "codex_app_server" &&
							d?.kind === "elicitation_form" &&
							d.resolvedOutcome &&
							d.questions?.length
						)
							return message;
						return { ...message, meta: message.meta ? { ...message.meta, userDecision: null } : undefined };
					});
					if (showNotice) {
						messages.unshift({
							id: `history-notice-${generation}`,
							role: "system",
							content: history.notice ?? "当前只显示最近可用的记录，较早内容请在对话历史中查看。",
							createdAt: messages[0]?.createdAt ?? 0,
						});
					}
					return {
						ok: true,
						projection: cursor,
						messages: messages.map((message, index) => ({
							...message,
							projection: { ...cursor, sequence: index + 1 },
						})),
					};
				}
				return { ok: false, messages: [], error: "结构化会话消息不可用；Cline agent 已退役。" };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					messages: [],
					error: message,
				};
			}
		},
		abortTaskChatTurn: async (workspaceScope, input) => {
			try {
				const body = parseTaskChatAbortRequest(input);
				assertNotHomeAgentSession(body.taskId);
				const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				const acpSummary = await acpTaskSessionService.abortTaskSession(body.taskId);
				if (acpSummary) {
					return { ok: true, summary: acpSummary };
				}
				return { ok: false, summary: null, error: "会话未运行；Cline agent 已退役。" };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		inspectNativeChat: async (scope, { taskId }) => {
			const { sessions } = await conversationSessions.list(scope, taskId);
			const summary = sessions.find((s) => s.taskId === taskId);
			let stopped = false;
			try {
				await conversationSessions.assertAutomaticSessionResumeNotExplicitlyStopped(scope, taskId);
			} catch (error) {
				if (!isTaskConversationSessionExecutionProhibitedError(error)) throw error;
				stopped = true;
			}
			if (!summary || !isLocalNativeChatSession(summary)) throw new Error("当前会话已更换，请重新打开任务。");

			let canWake = false;
			if (
				stopped === false &&
				summary.agentSessionRuntimeReclamationOutcome?.sessionTransport === summary.sessionTransport &&
				summary.agentNativeConversationSessionIdentity?.nativeSessionId &&
				resolveSessionFacets(summary).liveness === "exited" &&
				resolveInactivityReclaimedAgentSessionWakeEligibility(summary).eligible
			) {
				try {
					await assertNativeChatAction(scope, taskId);
					canWake = true;
				} catch {
					canWake = false;
				}
			}
			return { summary, stopped, canWake };
		},
		setNativeChatMode: async (scope, input) => {
			try {
				assertNotHomeAgentSession(input.taskId);
				const service = await deps.getScopedAcpTaskSessionService(scope);
				const transport = service.getSummary(input.taskId)?.sessionTransport;
				if (!transport) throw new Error("请先恢复原会话。");
				const summary = await withCommittedTransport(scope.workspaceId, input.taskId, transport, async () => {
					await assertNativeChatAction(scope, input.taskId);
					if (
						input.mode === "act" &&
						(await readWorkspaceQueuedTaskPromptDeliverySnapshot(scope.workspaceId)).entriesByTaskId[
							input.taskId
						]?.some((item) => isNonTerminalQueuedTaskPromptDeliveryState(item.deliveryState))
					)
						throw new Error("仍有排队或待确认的消息，请先处理后再切到 Act。");
					return service.setNativeChatMode(input);
				});
				return { ok: true, summary };
			} catch (error) {
				return { ok: false, summary: null, error: error instanceof Error ? error.message : String(error) };
			}
		},
		resolveTaskAgentUserDecision: async (workspaceScope, input) => {
			try {
				const body = parseTaskAgentUserDecisionResolveRequest(input);
				assertNotHomeAgentSession(body.taskId);
				const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				const answer = () =>
					acpTaskSessionService.answerUserDecision(body.taskId, body.decisionId, {
						answers: body.answers,
						outcome: body.outcome,
						optionId: body.optionId ?? null,
					});
				const resolved =
					acpTaskSessionService.getSummary?.(body.taskId)?.nativePlanDecisionId === body.decisionId
						? await withCommittedTransport(
								workspaceScope.workspaceId,
								body.taskId,
								"codex_app_server_subprocess",
								async () => {
									await assertNativeChatAction(workspaceScope, body.taskId);
									return answer();
								},
							)
						: await answer();
				if (!resolved) {
					return { ok: false, error: "请求已失效、已由其他窗口处理或答案不完整。" };
				}
				return { ok: true };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
		cancelTaskChatTurn: async (workspaceScope, input) => {
			try {
				const body = parseTaskChatCancelRequest(input);
				assertNotHomeAgentSession(body.taskId);
				await deps.onTaskSessionStopRequested?.(workspaceScope.workspaceId, body.taskId, "current_agent_turn");
				const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				const acpSummary = await acpTaskSessionService.cancelTaskTurn(body.taskId);
				if (acpSummary) {
					return { ok: true, summary: acpSummary };
				}
				return { ok: false, summary: null, error: "会话未运行；Cline agent 已退役。" };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		getTerminalAgentModelSelectionOptions: async (workspaceScope, input) => {
			const body = parseTerminalAgentModelSelectionOptionsRequest(input);
			return await getTerminalAgentModelSelectionOptions(
				body.agentId,
				body.includeCodexStartupPreview ? workspaceScope?.workspacePath : undefined,
			);
		},
		getAvailableAgentSessions: async (workspaceScope, input) => {
			if (!workspaceScope) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Select a workspace before searching agent sessions.",
				});
			}
			return await listAvailableAgentSessions(workspaceScope.workspacePath, input);
		},
		operateCodexConversationStorage: async (workspaceScope, input) => {
			const manager = await deps.getScopedTerminalManager(workspaceScope);
			return operateCodexConversationStorage(input, {
				listKnownSummaries: async () => {
					const persisted = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
					const summaries = new Map(Object.values(persisted.sessions).map((summary) => [summary.taskId, summary]));
					for (const summary of manager.listSummaries()) summaries.set(summary.taskId, summary);
					return [...summaries.values()];
				},
				resolveMigrationOwnership: async (summary) => {
					const persisted = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
					const card = findWorkspaceBoardCard(
						persisted.board,
						summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId,
					);
					if (!card) return { rejectionReason: "没有可核验的宿主 Task，保留可能共享的来源会话。" };
					const source = card.taskAgentSessionInitialization;
					if (
						source?.sourceSessionReuseMode === "resume_existing_session" &&
						source.sourceSessionId === summary.agentNativeConversationSessionIdentity?.nativeSessionId
					)
						return { rejectionReason: "该 Task 显式复用了既有来源会话；保留来源，不自动迁移或归档。" };
					return { rejectionReason: null, taskCardCreatedAtMs: card.createdAt };
				},
			});
		},
		// ACP 与 PTY 分派的实现体在 task-chat-message-send-across-session-transports.ts。
		// 搬出去是因为排队投递 dispatcher 也要用同一条出口，而它由 turn 结束边沿驱动、手上没有请求，
		// 拿不到这个每请求新建的 runtimeApi 闭包。
		sendTaskChatMessage: async (workspaceScope, input, kanbanRequestOriginActorEvidence) => {
			if (isHomeAgentSessionId(input.taskId) || isHomeAgentSessionId(input.targetTaskConversationSessionId))
				return {
					ok: false,
					summary: null,
					error: HOME_AGENT_RETIRED_EXECUTION_ERROR,
					terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
				};
			if (isIncompatibleGitAction(input))
				return {
					ok: false,
					summary: null,
					error: LEGACY_GIT_ACTION_MESSAGE,
					terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
				};
			if (isRetiredRvfAutomaticMessageSource(input.source))
				return {
					ok: false,
					summary: null,
					error: "旧 RVF 自动投递已退役，仅保留历史读取。",
					terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
				};
			const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
			const addressedCard = findWorkspaceBoardCard(board, input.taskId);
			const addressedTaskId = input.taskId;
			// 入口层的说明：按卡片字段判定（含直接寻址会话时的宿主卡），底层写入漏斗另有同步兜底。
			const addressedTaskExecutionFence = addressedCard
				? resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(addressedCard)
				: readTaskExecutionFenceOfSession(
						workspaceScope.workspaceId,
						input.taskId,
						(await deps.getScopedTerminalManager(workspaceScope)).getSummary?.(input.taskId)
							?.taskConversationSessionMetadata?.workspaceTaskId ??
							(await deps.getScopedAcpTaskSessionService(workspaceScope)).getSummary?.(input.taskId)
								?.taskConversationSessionMetadata?.workspaceTaskId,
					);
			if (addressedTaskExecutionFence)
				return {
					ok: false,
					summary: null,
					error: addressedTaskExecutionFence.message,
					terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
				};
			const resolvedSessionId =
				input.targetTaskConversationSessionId ??
				(addressedCard ? resolveMainTaskConversationSessionId(addressedCard) : input.taskId);
			if (isHomeAgentSessionId(resolvedSessionId))
				return {
					ok: false,
					summary: null,
					error: HOME_AGENT_RETIRED_EXECUTION_ERROR,
					terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
				};
			if (input.targetTaskConversationSessionId !== undefined) {
				const [state, acpService, terminalManager] = await Promise.all([
					loadPersistedWorkspaceStateById(workspaceScope.workspaceId),
					deps.getScopedAcpTaskSessionService(workspaceScope),
					deps.getScopedTerminalManager(workspaceScope),
				]);
				const getCurrentTaskSessionSummary = (sessionId: string) =>
					resolvePreferredTaskSessionSummary(
						acpService.getSummary?.(sessionId),
						terminalManager.getSummary?.(sessionId),
						state.sessions[sessionId],
					) ?? null;
				const summary = getCurrentTaskSessionSummary(resolvedSessionId);
				const addressesConversationSessionDirectly = input.taskId === resolvedSessionId;
				const owningCard =
					addressedCard ??
					(addressesConversationSessionDirectly && summary?.taskId === resolvedSessionId
						? findWorkspaceBoardCard(board, summary.taskConversationSessionMetadata?.workspaceTaskId ?? "")
						: null);
				if (!owningCard) return { ok: false, summary: null, error: "目标任务不存在。" };
				const selected = resolveTaskChatMessageTargetConversationSessionSummary(
					owningCard,
					state.sessions,
					resolvedSessionId,
					getCurrentTaskSessionSummary,
				);
				if (!selected) {
					return { ok: false, summary: null, error: "所选会话不属于该任务。" };
				}
			}
			input = { ...input, taskId: resolvedSessionId };
			if (input.source === "task_main_session_handover") {
				const handoverCard = board.columns
					.filter((column) => column.id !== "trash")
					.flatMap((column) => column.cards)
					.find((card) => card.mainTaskConversationSessionId === resolvedSessionId);
				const handover = handoverCard?.taskMainSessionHandover;
				if (
					!handover ||
					handover.targetTaskConversationSessionId !== resolvedSessionId ||
					isInitialPromptHandover(handover.destination) ||
					handover.status !== "report_delivery_pending" ||
					handover.automaticRecovery?.classification === "execution_prohibited" ||
					input.idempotencyKey !== `${handover.handoverId}:report:${handover.reportDeliveryAttempt}`
				)
					return {
						ok: false,
						summary: null,
						error: "交接已停止、绑定已变化或投递身份不符，未提交汇报。",
						terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
					};
			}
			if (
				input.source != null &&
				input.source !== "task_main_session_handover" &&
				board.columns.some((column) =>
					column.cards.some(
						(card) =>
							(card.id === addressedTaskId ||
								card.mainTaskConversationSessionId === resolvedSessionId ||
								card.taskMainSessionHandover?.sourceTaskConversationSessionId === resolvedSessionId) &&
							isTaskMainSessionHandoverSuspendingAutomaticActions(card),
					),
				)
			) {
				return { ok: false, summary: null, error: "主会话正在交接或等待用户消息，暂不接受自动继续。" };
			}
			const humanMessageHandover =
				input.source == null
					? board.columns
							.flatMap((column) => column.cards)
							.find((card) => card.mainTaskConversationSessionId === resolvedSessionId)?.taskMainSessionHandover
					: null;
			if (
				humanMessageHandover &&
				isInitialPromptHandover(humanMessageHandover.destination) &&
				["report_delivery_pending", "failed"].includes(humanMessageHandover.status) &&
				!isTaskMainSessionHandoverPausedByExplicitStop(humanMessageHandover)
			)
				return { ok: false, summary: null, error: "请等新主会话启动并准备好草稿后再发送。" };
			const humanMessageHandoverId = humanMessageHandover?.handoverId;
			const explicitlyResumesStoppedHandover = isTaskMainSessionHandoverPausedByExplicitStop(
				humanMessageHandover ?? undefined,
			);
			const completeHandoverAfterConfirmedHumanMessage = async () => {
				if (!humanMessageHandoverId) return;
				try {
					const [manager, acpService] = await Promise.all([
						deps.getScopedTerminalManager(workspaceScope),
						deps.getScopedAcpTaskSessionService(workspaceScope),
					]);
					await completeTaskMainSessionHandoverAfterUserMessage({
						workspaceId: workspaceScope.workspaceId,
						workspacePath: workspaceScope.workspacePath,
						taskConversationSessionId: resolvedSessionId,
						promptText: input.text,
						expectedHandoverId: humanMessageHandoverId,
						hasAcceptedImages: Boolean(input.images?.length),
						explicitlyContinuesStopAt: explicitlyResumesStoppedHandover
							? humanMessageHandover?.updatedAt
							: undefined,
						onTaskConversationSessionMetadataChanged: (sessionId, metadata) => {
							manager.applyTaskConversationSessionMetadata(sessionId, metadata);
							if (acpService.getSummary(sessionId))
								acpService.applyTaskConversationSessionMetadata(sessionId, metadata);
						},
					});
				} catch (error) {
					// 消息已经提交，落库失败不能把它报成投递失败；hold 保留，原生 hook 或后续真人消息可重试。
					logAgentSessionRetentionWarning(
						`main-session-handover-user-message-completion-failed workspaceId=${workspaceScope.workspaceId} taskId=${resolvedSessionId} reason=${error instanceof Error ? error.message : String(error)}`,
					);
				}
			};
			let taskChatSendResponse: RuntimeTaskChatSendResponse | null = null;
			let programmaticMessageSessionWake: RuntimeTaskChatSendResponse["programmaticMessageSessionWake"];
			// 程序化消息的唤醒统一经受控入口：任务层执行资格（Done、搁置、合并冻结、显式 Stop、接任暂停）在 closure
			// 锁内与进程启动前各核一次。不合格时不唤醒，照旧走下方投递并如实失败。
			const wakeTaskSessionForProgrammaticMessage = async (
				sessionEligibilityMode: ProgrammaticMessageDeliveryWakeSessionEligibilityMode,
			) => {
				const wake = await wakeInactivityReclaimedTaskSessionForProgrammaticMessageDelivery(
					workspaceScope,
					input.taskId,
					sessionEligibilityMode,
				);
				programmaticMessageSessionWake = {
					outcome: wake.outcome,
					...(wake.outcome === "ineligible" ? { reason: wake.reason } : {}),
					...(wake.outcome === "failed" ? { error: wake.error } : {}),
				};
				if (wake.outcome === "failed")
					logAgentSessionRetentionWarning(
						`programmatic-task-message-session-wake-failed workspaceId=${workspaceScope.workspaceId} taskId=${input.taskId} reason=${wake.error}`,
					);
			};
			let programmaticMessageSessionWakeHandled = false;
			try {
				const acpService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const readCurrentSummary = () =>
					resolvePreferredTaskSessionSummary(
						acpService.getSummary(input.taskId),
						terminalManager.getSummary?.(input.taskId),
					);
				const previousSummary = readCurrentSummary();
				// 先核实际目标会话。冷启动时内存可能只有占位摘要，不能用卡上新选择唤醒旧身份。
				const mainCard =
					addressedCard && resolveMainTaskConversationSessionId(addressedCard) === input.taskId
						? addressedCard
						: findWorkspaceBoardCard(board, input.taskId);
				const retirementError = getRuntimeAgentRetirementError(
					observedChatAgent(previousSummary) ??
						observedChatAgent(
							(await loadPersistedWorkspaceStateById(workspaceScope.workspaceId)).sessions[input.taskId],
						) ??
						mainCard?.mostRecentlyLaunchedAgentSessionAgentId ??
						mainCard?.agentId,
				);
				if (retirementError) {
					taskChatSendResponse = {
						ok: false,
						summary: null,
						error: retirementError,
						terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
					};
					return taskChatSendResponse;
				}
				if (
					!input.expectedRecovery &&
					(input.source == null ||
						(addressedCard?.mainTaskConversationSessionId &&
							!isTaskMainSessionHandoverSuspendingAutomaticActions(addressedCard)))
				) {
					const metadata = previousSummary?.taskConversationSessionMetadata;
					const settings = metadata?.taskConversationSessionLaunchSettings;
					if (
						metadata &&
						(metadata.taskConversationSessionRole === "task_collaborator" ||
							(metadata.taskConversationSessionRole === "main" &&
								(metadata.workspaceTaskId !== previousSummary?.taskId || explicitlyResumesStoppedHandover))) &&
						settings &&
						previousSummary
					) {
						if (input.source != null) {
							// 协作会话与交接后主会话沿用这条路径一直以来的唤醒范围（不要求干净回收）。
							programmaticMessageSessionWakeHandled = true;
							await wakeTaskSessionForProgrammaticMessage("any_non_live_session");
						} else {
							// 真人消息：人刚做出动作，沿用答案投递的成因（可清熔断计数）；显式 Stop 的接任由这条消息恢复。
							const resumedFromMemory =
								!explicitlyResumesStoppedHandover &&
								(usesStructuredConversationService(settings.sessionTransport)
									? await acpService.resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery(
											input.taskId,
										)
									: await terminalManager.resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery(
											input.taskId,
										));
							if (!resumedFromMemory) {
								const resumeRequest = await buildTaskConversationSessionDurableResumeRequest(
									workspaceScope,
									previousSummary,
								);
								if (!resumeRequest) return { ok: false, summary: null, error: "协作会话的宿主任务不存在。" };
								const resumed = await runtimeApi.startTaskSession(
									workspaceScope,
									// 冷恢复也要区分真人消息唤醒与手动续接，否则复刻首发会和新消息抢同一输入框。
									resumeRequest.agentId === "antigravity"
										? withReclaimedTaskSessionDeliveryWakeCause(
												resumeRequest,
												"pending_user_decision_answer_delivery_wake",
											)
										: resumeRequest,
									undefined,
									undefined,
									explicitlyResumesStoppedHandover
										? { kind: "explicit_resume" }
										: { kind: "existing_session_resume", reason: "programmatic_or_human_message_wake" },
								);
								if (!resumed.ok) return { ok: false, summary: resumed.summary, error: resumed.error };
							}
						}
					}
				}
				// 即时程序化消息发往被看板空闲回收的会话（典型是普通主会话）：先唤醒再投递，而不是因为
				// 没有活会话直接失败。资格判定与队列唤醒同一入口。
				if (input.source != null && !programmaticMessageSessionWakeHandled) {
					const currentSummary = readCurrentSummary();
					if (currentSummary && resolveSessionFacets(currentSummary).liveness !== "live")
						await wakeTaskSessionForProgrammaticMessage("clean_inactivity_reclamation");
				}
				// 真人消息先唤醒普通主会话。唤醒失败时仍须检查同一标识是否已送达。
				let humanMessageSessionWakeFailure: string | null = null;
				let validateRecovery: (() => Promise<void>) | undefined;
				const expected = input.expectedRecovery;
				if (expected) {
					try {
						if (
							input.source != null ||
							!mainCard ||
							resolveMainTaskConversationSessionId(mainCard) !== input.taskId ||
							input.taskId !== addressedTaskId
						)
							throw new Error("只能恢复本机当前主会话。");
						const result = await wakeInactivityReclaimedTaskSessionForProgrammaticMessageDelivery(
							workspaceScope,
							input.taskId,
							"clean_inactivity_reclamation",
							expected,
						);
						if (result.outcome !== "woken")
							throw new Error(describeHumanMessageSessionWakeFailure(result) ?? "恢复资格已变化，请核对会话。");
						const resumedGeneration = acpService.getSummary(input.taskId)?.runtimeSessionIncarnationId;
						validateRecovery = async () => {
							await assertNativeChatAction(workspaceScope, input.taskId);
							const resumed = acpService.getSummary(input.taskId);
							if (
								!resumed ||
								!resumedGeneration ||
								resumedGeneration === expected.runtimeSessionIncarnationId ||
								resumed.runtimeSessionIncarnationId !== resumedGeneration ||
								resumed.agentNativeConversationSessionIdentity?.nativeSessionId !== expected.nativeSessionId ||
								resumed.sessionTransport !== expected.sessionTransport ||
								resolveSessionFacets(resumed).liveness !== "live" ||
								isAgentAwaitingModalUserDecision(resolveSessionFacets(resumed))
							)
								throw new Error("原线程尚未就绪或有待办，草稿已保留。");
						};
						await validateRecovery();
					} catch (error) {
						taskChatSendResponse = {
							ok: false,
							summary: null,
							error: error instanceof Error ? error.message : "未通过原会话核验，草稿已保留。",
							terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
						};
						return taskChatSendResponse;
					}
				} else if (input.source == null) {
					const currentSummary = readCurrentSummary();
					const hostTaskId = currentSummary?.taskConversationSessionMetadata?.workspaceTaskId ?? input.taskId;
					if (
						(!currentSummary || resolveSessionFacets(currentSummary).liveness !== "live") &&
						findWorkspaceBoardCard(board, hostTaskId)
					) {
						const wake = await wakeInactivityReclaimedTaskSessionForProgrammaticMessageDelivery(
							workspaceScope,
							input.taskId,
							"any_non_live_session_on_human_message",
						);
						humanMessageSessionWakeFailure = describeHumanMessageSessionWakeFailure(wake);
						if (wake.outcome === "failed")
							logAgentSessionRetentionWarning(
								`human-task-message-session-wake-failed workspaceId=${workspaceScope.workspaceId} taskId=${input.taskId} reason=${wake.error}`,
							);
					}
				}
				taskChatSendResponse = await sendTaskChatMessageAcrossSessionTransports(
					{
						validateBeforeTerminalWrite: validateRecovery,
						provenance: deps.recordManagedTaskPromptDeliveries
							? await resolveDeliveryProvenance(
									kanbanRequestOriginActorEvidence,
									"immediate",
									buildManagedTaskPromptDeliveryOrigin(input).messageType,
									!!input.source ||
										input.deliveryOrigin?.voiceInput?.composed ||
										input.deliveryOrigin?.sourceLabel === "评审意见",
								)
							: undefined,
						targetTaskCreatedAt:
							addressedCard?.createdAt ??
							findWorkspaceBoardCard(
								board,
								readCurrentSummary()?.taskConversationSessionMetadata?.workspaceTaskId ?? "",
							)?.createdAt,
						recordManagedTaskPromptDeliveries: deps.recordManagedTaskPromptDeliveries,
						getScopedTerminalManager: deps.getScopedTerminalManager,
						getScopedAcpTaskSessionService: deps.getScopedAcpTaskSessionService,
						loadScopedRuntimeConfig: deps.loadScopedRuntimeConfig,
						programmaticInjectionLedgerTaskId: addressedTaskId,
						// 受理或粘入输入框都不算真人已继续；PTY 必须等真实提交回执，失败仍保留交接 hold。
						...(humanMessageHandoverId
							? {
									onProgrammaticTerminalDeliverySettled: (outcome: TaskChatInputDeliveryOutcome) => {
										if (
											outcome.status === "delivered_and_submit_confirmed" ||
											outcome.status === "delivered_queued_behind_active_agent_turn"
										) {
											void completeHandoverAfterConfirmedHumanMessage();
										}
									},
								}
							: {}),
						...(deps.broadcastTaskChatCleared ? { broadcastTaskChatCleared: deps.broadcastTaskChatCleared } : {}),
					},
					workspaceScope,
					input,
				);
				if (
					taskChatSendResponse.ok &&
					(taskChatSendResponse.terminalDelivery?.status === "delivered_and_submit_confirmed" ||
						taskChatSendResponse.terminalDelivery?.status === "delivered_queued_behind_active_agent_turn")
				) {
					await completeHandoverAfterConfirmedHumanMessage();
				}
				if (programmaticMessageSessionWake)
					taskChatSendResponse = { ...taskChatSendResponse, programmaticMessageSessionWake };
				if (!taskChatSendResponse.ok && humanMessageSessionWakeFailure)
					taskChatSendResponse = { ...taskChatSendResponse, error: humanMessageSessionWakeFailure };
				return taskChatSendResponse;
			} finally {
				recordTaskMessageDeliveryRequestedIntoTaskConversationSessionWithoutBlocking({
					workspaceId: workspaceScope.workspaceId,
					taskChatSendRequest: input,
					taskChatSendResponse,
					kanbanRequestOriginActorEvidence,
				});
			}
		},
		getTaskInterruptionDetails: async (scope, input) => {
			// 悬停不能触发会话恢复。仅看已加载实例和同一次持久快照，不以调用方给的会话 ID 寻址。
			const readCurrentInterruption = async () => {
				const { board, sessions } = await loadPersistedWorkspaceStateById(scope.workspaceId);
				const card = findWorkspaceBoardCard(board, input.taskId);
				if (!card || card.createdAt !== input.createdAt) return null;
				const id = resolveMainTaskConversationSessionId(card);
				if (id !== input.conversationSessionId) return null;
				const live = resolvePreferredTaskSessionSummary(
					deps.peekScopedAcpTaskSessionService?.(scope)?.getSummary(id),
					deps.peekScopedTerminalManager?.(scope)?.getSummary(id),
				);
				const summary = resolveTaskChatMessageTargetConversationSessionSummary(
					card,
					sessions,
					id,
					() => live ?? null,
				);
				if (!summary) return null;
				const { removedTaskSessionIdsOwnedByOtherWorkspaces } = removeTaskSessionSummariesOwnedByOtherWorkspaces({
					workspaceId: scope.workspaceId,
					workspaceRepositoryPath: scope.workspacePath,
					taskWorktreesHomePath: getTaskWorktreesHomePath(),
					sessions: { [id]: summary },
				});
				if (removedTaskSessionIdsOwnedByOtherWorkspaces.length > 0) return null;
				const current =
					live ??
					reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess(summary, {
						logsReconciliation: false,
					});
				const interruption =
					!live && resolveSessionFacets(summary).turnOwner === "agent"
						? unclaimedAgentTurnInterruption(summary)
						: resolveTaskInterruption(current);
				if (
					!interruption ||
					(input.observedAtMs !== undefined && input.observedAtMs !== interruption.observedAtMs) ||
					interruption.runtimeSessionIncarnationId !== input.runtimeSessionIncarnationId ||
					interruption.turnSequence !== input.turnSequence
				)
					return null;
				return { summary: current, interruption };
			};
			const conflict = () => new TRPCError({ code: "CONFLICT", message: "任务或中断状态已变化，请刷新后重试。" });
			const current = await readCurrentInterruption();
			if (!current) throw conflict();
			const result = await readTaskInterruptionDetails(
				scope.workspaceId,
				input,
				current.summary,
				current.interruption,
			);
			// 查档期间可能换主会话、复用短 ID 或续跑，过时的原文不能交给新一轮。
			const latest = await readCurrentInterruption();
			if (
				!latest ||
				latest.interruption.kind !== current.interruption.kind ||
				latest.interruption.observedAtMs !== current.interruption.observedAtMs ||
				latest.interruption.exitCode !== current.interruption.exitCode
			)
				throw conflict();
			return result;
		},
		// 任务告警与失败档案：只读分页。档案读不出时如实报错，不伪装成「没有告警」。
		getTaskIncidentHistory: async (workspaceScope, input) => {
			try {
				const card = findWorkspaceBoardCard(await loadWorkspaceBoardById(workspaceScope.workspaceId), input.taskId);
				const scope = await resolveTaskIncidentHistoryQueryScope({
					workspaceId: workspaceScope.workspaceId,
					taskCardCreatedAt: card?.createdAt ?? null,
				});
				const page = await getTaskIncidentEventArchive().list({
					workspaceIds: scope.workspaceIds,
					taskId: input.taskId,
					occurredAtOrAfter: scope.occurredAtOrAfter,
					beforeSequence: input.beforeSequence,
					limit: input.limit ?? 50,
				});
				return { ok: true, ...page };
			} catch (error) {
				return {
					ok: false,
					entries: [],
					nextBeforeSequence: null,
					totalCount: 0,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		// 恢复期被暂存的 harness 通知：只读列出。UI 据此决定要不要渲染一键放行入口。
		getDeferredRestorationHarnessNotifications: async (workspaceScope, input) => {
			try {
				const deferredRecords = await listHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
					workspaceId: workspaceScope.workspaceId,
					taskId: input.taskId,
				});
				const overflowedNotificationCount =
					await countHarnessGeneratedPromptsOverflowedDuringCurrentRestorationDeferral({
						workspaceId: workspaceScope.workspaceId,
						taskId: input.taskId,
					});
				return {
					ok: true,
					overflowedNotificationCount,
					notifications: deferredRecords.map((record) => ({
						sourceHarness: record.sourceHarness,
						receivedAt: record.receivedAt,
						promptTextPreview: record.promptText.slice(0, DEFERRED_RESTORATION_NOTIFICATION_PREVIEW_LENGTH),
					})),
				};
			} catch (error) {
				return {
					ok: false,
					notifications: [],
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		// 一键放行：消费账本 → 组装成一条 prompt → 经既有 sendTaskChatMessage 出口投递 → 解除恢复守卫。
		// 解除守卫是必须的：用户点放行就是最明确不过的「显式用户输入」，不解除的话下一条通知照样被拦回去，
		// 用户得一条一条点，等于没修。
		releaseDeferredRestorationHarnessNotificationsIntoTaskSession: async (workspaceScope, input) => {
			let consumedRecords: RestorationDeferredHarnessGeneratedPrompt[] = [];
			try {
				assertNotHomeAgentSession(input.taskId);
				consumedRecords = await consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
					workspaceId: workspaceScope.workspaceId,
					taskId: input.taskId,
				});
				const releasedPromptText =
					formatDeferredHarnessGeneratedPromptsAsExplicitUserReleasedPrompt(consumedRecords);
				if (releasedPromptText === undefined) {
					return { ok: true, releasedNotificationCount: 0 };
				}
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				terminalManager.disarmRestorationContinuationGuard?.(input.taskId);
				terminalManager.completeRestorationHarnessGeneratedTaskNotificationInterceptionAfterExplicitUserTurn?.(
					input.taskId,
				);
				// 终端通道是「先受理、后落定」：同步返回最多到 accepted_pending_submit_confirmation，
				// 而那**不表示成功**（见 task-message-injection-ledger.ts）。账本此刻已经被 consume 掉，
				// 拿「受理了」当成功，等于在投递其实失败时把 agent 在等的唤醒信号永久弄丢。
				// 因此这里登记回执并等它落定，据实回报——放行要么真送达，要么如实失败且通知回到账本可重试。
				let settleTerminalDeliveryOutcome: (outcome: TaskChatInputDeliveryOutcome) => void = () => {};
				const terminalDeliveryOutcome = new Promise<TaskChatInputDeliveryOutcome>((resolve) => {
					settleTerminalDeliveryOutcome = resolve;
				});
				const sendResponse = await sendTaskChatMessageAcrossSessionTransports(
					{
						recordManagedTaskPromptDeliveries: deps.recordManagedTaskPromptDeliveries,
						getScopedTerminalManager: deps.getScopedTerminalManager,
						getScopedAcpTaskSessionService: deps.getScopedAcpTaskSessionService,
						loadScopedRuntimeConfig: deps.loadScopedRuntimeConfig,
						...(deps.broadcastTaskChatCleared ? { broadcastTaskChatCleared: deps.broadcastTaskChatCleared } : {}),
						onProgrammaticTerminalDeliverySettled: (outcome) => {
							settleTerminalDeliveryOutcome(outcome);
						},
					},
					workspaceScope,
					{
						taskId: input.taskId,
						text: releasedPromptText,
						deliveryOrigin: { messageType: "system_continuation", sourceLabel: "恢复通知显式放行" },
						// 刻意**不带** source：统一发送出口把「带 source」判成后台自动注入
						// （deferWhileUserTurn=true），于是遇上恢复出来那种正等用户拍板的会话就一路让位到
						// 预算耗尽、终态 agent_awaiting_user_decision_timeout，放行永远送不出去。
						// 而放行是用户显式点的按钮，按真人输入投递才是实情。
					},
				);
				if (!sendResponse.ok) {
					// consume 是破坏性的。投递没成功就必须把通知原样放回账本，否则用户点一次按钮就把
					// 唤醒信号永久弄丢了——那比一开始被拦住还糟。
					await restoreConsumedDeferredRestorationNotifications(workspaceScope.workspaceId, consumedRecords);
					return {
						ok: false,
						releasedNotificationCount: 0,
						error: sendResponse.error ?? "投递失败，已把通知放回暂存账本",
					};
				}
				if (sendResponse.terminalDelivery?.status === "accepted_pending_submit_confirmation") {
					const settledDeliveryOutcome = await terminalDeliveryOutcome;
					if (
						!TERMINAL_DELIVERY_STATUSES_MEANING_RELEASED_PROMPT_REACHED_AGENT.has(settledDeliveryOutcome.status)
					) {
						await restoreConsumedDeferredRestorationNotifications(workspaceScope.workspaceId, consumedRecords);
						return {
							ok: false,
							releasedNotificationCount: 0,
							error: `终端投递未送达（${settledDeliveryOutcome.status}${
								settledDeliveryOutcome.reason === null ? "" : `:${settledDeliveryOutcome.reason}`
							}），已把通知放回暂存账本`,
						};
					}
				}
				return { ok: true, releasedNotificationCount: consumedRecords.length };
			} catch (error) {
				await restoreConsumedDeferredRestorationNotifications(workspaceScope.workspaceId, consumedRecords);
				return {
					ok: false,
					releasedNotificationCount: 0,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		// 取消一条在途程序化投递。账本的终态改写不在这里做——取消成功时 session-manager 会经
		// 投递登记的 observer 触发同一条回写路径（delivery_failed{cancelled_before_delivery}），
		// 与「确认落定」共用那一把写一次即定的锁，取消与确认的竞争因此是确定性的。
		cancelTaskChatDelivery: async (workspaceScope, input) => {
			try {
				assertNotHomeAgentSession(input.taskId);
				// 还在等 agent 空闲的程序化排队投递不在 PTY 单飞槽里，PTY 取消对它无效——先在队列里撤下它。
				const cancelledWhileAwaitingAgentIdle = await cancelProgrammaticTaskChatMessageStillAwaitingAgentIdle(
					{
						notifyQueueMutated: deps.queuedTaskPromptDeliveryDispatcher?.notifyQueueMutated,
					},
					workspaceScope.workspaceId,
					input.taskId,
					input.idempotencyKey,
				);
				if (cancelledWhileAwaitingAgentIdle !== null) {
					return { ok: true, cancelResult: cancelledWhileAwaitingAgentIdle };
				}
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				let cancelResult = terminalManager.cancelTaskChatInputDelivery(input.taskId, input.idempotencyKey);
				if (cancelResult === "no_pending_delivery") {
					// 回执按 Task 寻址，终端投递按固定 session 寻址；先试原 ID，再找同任务持有该 key 的会话。
					for (const summary of terminalManager.listSummaries()) {
						if (summary.taskId === input.taskId || !doesConversationSessionBelongToTask(summary, input.taskId))
							continue;
						cancelResult = terminalManager.cancelTaskChatInputDelivery(summary.taskId, input.idempotencyKey);
						if (cancelResult !== "no_pending_delivery") break;
					}
				}
				return { ok: true, cancelResult };
			} catch (error) {
				return {
					ok: false,
					cancelResult: "no_pending_delivery" as const,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		getWorkspacePromptLibrary: async (workspaceScope) => {
			try {
				return { ok: true, library: await readWorkspacePromptLibrarySnapshot(workspaceScope.workspaceId) };
			} catch (error) {
				return {
					ok: false,
					library: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		mutateWorkspacePromptLibrary: async (workspaceScope, input) => {
			try {
				return {
					ok: true,
					library: await mutateWorkspacePromptLibrary(workspaceScope.workspaceId, input.mutation),
				};
			} catch (error) {
				// library 返回 null 而不是「变更前的快照」：写失败时前端必须知道自己手上的那份不再可信，
				// 拿一份看起来正常的旧快照回去会让用户以为改动生效了。
				return {
					ok: false,
					library: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		getTaskPromptDeliveryQueue: async (workspaceScope) => {
			try {
				let queue = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceScope.workspaceId);
				if (deps.recordManagedTaskPromptDeliveries)
					queue = await reconcileManagedTaskPromptDeliveryReceipts(workspaceScope.workspaceId, queue);
				return {
					ok: true,
					queue,
					queuedTaskPromptDeliveryDebugReferenceContext: {
						workspaceId: workspaceScope.workspaceId,
						workspaceProjectPath: workspaceScope.workspacePath,
						queuedTaskPromptDeliveriesFilePath: getWorkspaceQueuedTaskPromptDeliveriesPath(
							workspaceScope.workspaceId,
						),
						taskMessageInjectionLedgerFilePath: getTaskMessageInjectionLedgerPath(
							getWorkspaceDirectoryPath(workspaceScope.workspaceId),
						),
					},
					projectedEntriesByTaskId:
						(await deps.queuedTaskPromptDeliveryDispatcher?.buildProjectedEntriesByTaskId(
							workspaceScope.workspaceId,
							queue,
						)) ?? null,
				};
			} catch (error) {
				return {
					ok: false,
					queue: null,
					projectedEntriesByTaskId: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		getTaskPromptDeliveryHistory: async (workspaceScope, input) => {
			try {
				const request = runtimeTaskPromptDeliveryHistoryReadRequestSchema.parse(input);
				const page = await readQueuedTaskPromptDeliveryHistoryPage({
					workspaceId: workspaceScope.workspaceId,
					taskId: request.taskId,
					limit: request.limit,
					cursor: request.cursor ?? null,
				});
				const nowEpochMs = Date.now();
				return {
					ok: true,
					entries: page.records.map((record) => ({
						archivedAt: record.archivedAt,
						archiveReason: record.archiveReason,
						// 归档条目都已离开调度：不算阻塞原因，也不再比对 Prompt Library 是否改过。
						projection: buildRuntimeQueuedTaskPromptDeliveryProjection(record.entry, {
							resolveDispatchBlockReasonForQueuedEntry: () => null,
							currentPromptLibraryEntryTextSha256ByEntryId: null,
							nowEpochMs,
						}),
						text: record.entry.text,
					})),
					nextCursor: page.nextCursor,
				};
			} catch (error) {
				return {
					ok: false,
					entries: [],
					nextCursor: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		mutateTaskPromptDeliveryQueue: async (workspaceScope, input, kanbanRequestOriginActorEvidence) => {
			const { mutation } = input;
			const workspaceId = workspaceScope.workspaceId;
			try {
				assertNotHomeAgentSession(
					mutation.taskId,
					"workspaceTaskId" in mutation ? mutation.workspaceTaskId : undefined,
				);
				if (
					mutation.kind === "enqueue_prompt_for_delivery_after_current_turn" &&
					mutation.text.trim().length === 0
				) {
					return {
						ok: false,
						queue: null,
						projectedEntriesByTaskId: null,
						error: "A queued prompt cannot be empty.",
					};
				}
				// 已经交给 transport 的条目 store 的 cancel 意图动不了它（那是「可能已经发出去了」的状态），
				// 得先走既有 cancelTaskChatDelivery；拦下之后由投递那条路径把它结算成 cancelled。
				// 其余状态（queued / claimed_for_dispatch）由下面的 store 意图就地取消。
				const inFlightDeliveryCancelResult =
					mutation.kind === "cancel_queued_prompt_delivery"
						? ((await deps.queuedTaskPromptDeliveryDispatcher?.cancelInFlightQueuedPromptDelivery(
								workspaceId,
								mutation.taskId,
								mutation.queueEntryId,
							)) ?? null)
						: null;
				const enqueueOrigin =
					mutation.kind === "enqueue_prompt_for_delivery_after_current_turn" ||
					mutation.kind === "retry_settled_failed_queued_prompt_delivery"
						? await resolveDeliveryProvenance(
								kanbanRequestOriginActorEvidence,
								"after_agent_turn",
								mutation.kind === "enqueue_prompt_for_delivery_after_current_turn" &&
									mutation.sourcePromptLibraryEntryId
									? "prompt_library"
									: "human_message",
								mutation.kind === "enqueue_prompt_for_delivery_after_current_turn" &&
									mutation.voiceInput?.composed,
							)
						: undefined;
				const targetTaskCreatedAt = enqueueOrigin
					? findWorkspaceBoardCard(
							await loadWorkspaceBoardById(workspaceId),
							("workspaceTaskId" in mutation ? mutation.workspaceTaskId : null) ?? mutation.taskId,
						)?.createdAt
					: undefined;
				const {
					snapshot: queue,
					newlyCreatedQueueEntries,
					isReplayOfArchivedQueueEntry,
				} = await mutateWorkspaceQueuedTaskPromptDeliveriesAndReportNewlyCreatedQueueEntries(
					workspaceId,
					mutation,
					Date.now(),
					enqueueOrigin,
					targetTaskCreatedAt,
				);
				const taskEntries = queue.entriesByTaskId[mutation.taskId] ?? [];
				// 入队 / 重排被拒与幂等重发在快照上长得一样（都是原样返回），只能事后按「那条在不在」+「满没满」分辨。
				const expectedNewQueueEntryId =
					mutation.kind === "enqueue_prompt_for_delivery_after_current_turn"
						? mutation.queueEntryId
						: mutation.kind === "retry_settled_failed_queued_prompt_delivery"
							? mutation.replacementQueueEntryId
							: null;
				const enqueueRefusedBecauseQueueCapacityIsExhausted =
					expectedNewQueueEntryId !== null &&
					!isReplayOfArchivedQueueEntry &&
					!taskEntries.some((entry) => entry.queueEntryId === expectedNewQueueEntryId) &&
					isQueuedTaskPromptDeliveryQueueCapacityExhaustedForTask(queue, mutation.taskId);
				// dd2db T2：人排条目也是一次投递请求。只有锁内真的新建了条目才是新意图（同 id 重发、满额被拒都不算）。
				for (const newlyCreatedQueueEntry of newlyCreatedQueueEntries) {
					recordUserQueuedTaskPromptDeliveryRequestedWithoutBlocking({
						workspaceId,
						newlyCreatedQueueEntry,
						retriedFromSettledFailedQueueEntryId:
							mutation.kind === "retry_settled_failed_queued_prompt_delivery" ? mutation.queueEntryId : null,
						kanbanRequestOriginActorEvidence,
					});
				}
				await deps.queuedTaskPromptDeliveryDispatcher?.notifyQueueMutated(workspaceId, mutation.taskId, queue);
				return {
					ok: !enqueueRefusedBecauseQueueCapacityIsExhausted,
					queue,
					projectedEntriesByTaskId:
						(await deps.queuedTaskPromptDeliveryDispatcher?.buildProjectedEntriesByTaskId(workspaceId, queue)) ??
						null,
					...(enqueueRefusedBecauseQueueCapacityIsExhausted
						? {
								enqueueRefusedBecauseQueueCapacityIsExhausted: true,
								error: isQueuedTaskPromptDeliveryWorkspaceQueueFull(queue)
									? "This project already has the maximum number of queued prompts across all tasks."
									: "This task already has the maximum number of queued prompts.",
							}
						: {}),
					inFlightDeliveryCancelResult,
				};
			} catch (error) {
				// 与 prompt library 同理：写失败时 queue 返回 null 而不是「变更前的快照」，前端必须知道手上那份不再可信。
				return {
					ok: false,
					queue: null,
					projectedEntriesByTaskId: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		enqueueAgentIdleGatedProgrammaticTaskChatMessage: async (
			workspaceScope,
			input,
			kanbanRequestOriginActorEvidence,
		) => {
			try {
				const [terminalManager, acpService] = await Promise.all([
					deps.getScopedTerminalManager(workspaceScope),
					deps.getScopedAcpTaskSessionService(workspaceScope),
				]);
				const enqueueResponse = await enqueueAgentIdleGatedProgrammaticTaskChatMessage(
					{
						notifyQueueMutated: deps.queuedTaskPromptDeliveryDispatcher?.notifyQueueMutated,
						getTaskSessionSummary: (taskId) =>
							acpService.getSummary?.(taskId) ?? terminalManager.getSummary(taskId),
					},
					workspaceScope.workspaceId,
					input,
					{
						provenance: await resolveDeliveryProvenance(
							kanbanRequestOriginActorEvidence,
							"after_agent_turn",
							"programmatic_injection",
						),
						sessionReport: kanbanRequestOriginActorEvidence.messageInitiator === "session_report",
						queueDisplaySourceLabel: kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin
							? buildPeerKanbanInstanceOriginatedTaskMessageOriginPresentation(
									kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin,
								).queueSourceLabel
							: undefined,
					},
				);
				if (enqueueResponse.ok && enqueueResponse.injectionLedgerRecordDisposition === "created") {
					recordAgentIdleGatedProgrammaticTaskMessageDeliveryRequestedWithoutBlocking({
						workspaceId: workspaceScope.workspaceId,
						taskId: input.taskId.trim(),
						messageBodyText: input.text,
						taskMessageDeliveryIdempotencyKey: input.idempotencyKey.trim(),
						declaredMessageSourceLabel: input.source.trim(),
						queuedPromptDeliveryQueueEntryId: buildQueuedProgrammaticInjectionQueueEntryId(
							input.idempotencyKey.trim(),
						),
						maxWaitForAgentIdleMs: input.maxWaitForAgentIdleMs,
						kanbanRequestOriginActorEvidence,
					});
				}
				return enqueueResponse;
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
		getWorkspaceTaskEditDrafts: async (workspaceScope) => {
			try {
				return { ok: true, drafts: await readWorkspaceTaskEditDraftsSnapshot(workspaceScope.workspaceId) };
			} catch (error) {
				return {
					ok: false,
					drafts: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		mutateWorkspaceTaskEditDrafts: async (workspaceScope, input) => {
			try {
				// 浏览器镜像是迁移的种子且刻意不删，于是每次页面加载都会整份重发；任务被删掉之后镜像里那条仍在。
				// 不在入口拦掉，saveState 的差集清理刚清掉的草稿下一次加载就被原样迁回来（见
				// discard-task-edit-drafts-for-tasks-removed-from-board.ts）。
				const mutation = await withMigratedTaskEditDraftsForTasksNoLongerOnBoardDropped(
					workspaceScope.workspaceId,
					input.mutation,
				);
				return {
					ok: true,
					drafts: await mutateWorkspaceTaskEditDrafts(workspaceScope.workspaceId, mutation),
				};
			} catch (error) {
				// 同 prompt library：写失败时回 null 而不是变更前的快照。拿一份看起来正常的旧快照回去，
				// 会让用户以为草稿已经存下了。
				return {
					ok: false,
					drafts: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		// W2 Ctrl+S 暂存：读框 → 回填折叠粘贴 → 写库 → 转发 Ctrl+S 清框。
		//
		// 顺序不可交换：**先写库、后清框**。反过来一旦写库失败，用户打了一半的字既不在库里、又已被清出框，
		// 只剩 agent 自己的暂存区里一份用户未必知道存在的副本。按现在的顺序，任何一步失败都保证「库里没有
		// ⇒ 框里还在」。
		//
		// 整条链路跑在 manager 的 per-task 独占闸门里（串行化的真实落点在那边：manager 是 per-workspace
		// 长驻单例，这个 handler 是每次请求新建的无状态闭包，把在途集合放这里既会随作用域丢失、也拦不住
		// 多标签页）。清框那一步回传取文时的 incarnation 令牌，并且**必须看它的返回值**——写库跨文件锁与
		// 落盘期间用户可能已经 refresh 了终端。
		stashTerminalInputBoxToPromptLibrary: async (workspaceScope, input) =>
			await stashTaskTerminalInputBoxIntoPromptLibraryForWorkspaceScope({
				workspaceScope,
				taskId: input.taskId,
				scope: input.scope ?? "task",
				initiatedBy: "human_pressed_stash_key_in_terminal",
				operationId: input.operationId,
			}),
		getTerminalInputBoxStashOperationStatus: async (workspaceScope, input) =>
			readCodexDraftStashOperationStatus(workspaceScope.workspaceId, input.taskId, input.operationId),
		startShellSession: async (workspaceScope, input) => {
			try {
				const body = parseShellSessionStartRequest(input);
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const shell = deps.resolveInteractiveShellCommand();
				const shellCwd = body.workspaceTaskId
					? await resolveTaskCwd({
							cwd: workspaceScope.workspacePath,
							taskId: body.workspaceTaskId,
							baseRef: body.baseRef,
							ensure: true,
							...(body.worktreeMode ? { worktreeMode: body.worktreeMode } : {}),
						})
					: workspaceScope.workspacePath;
				const scratchDirectoryPath = body.workspaceTaskId
					? await ensureTaskScratchDirectory({
							workspaceId: workspaceScope.workspaceId,
							taskId: body.workspaceTaskId,
						}).catch(() => null)
					: null;
				const fileExchangeDirs = body.workspaceTaskId
					? await ensureTaskFileExchangeDirectories({
							workspaceId: workspaceScope.workspaceId,
							taskId: body.workspaceTaskId,
						}).catch(() => null)
					: null;
				const shellEnv: Record<string, string> = {
					...(scratchDirectoryPath ? { [KANBAN_TASK_SCRATCH_DIR_ENV]: scratchDirectoryPath } : {}),
					...(fileExchangeDirs
						? {
								[KANBAN_TASK_INBOX_DIR_ENV]: fileExchangeDirs.inboxDir,
								[KANBAN_TASK_OUTBOX_DIR_ENV]: fileExchangeDirs.outboxDir,
								[KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV]: fileExchangeDirs.outboxDir,
							}
						: {}),
				};
				const summary = await terminalManager.startShellSession({
					taskId: body.taskId,
					cwd: shellCwd,
					cols: body.cols,
					rows: body.rows,
					binary: shell.binary,
					args: shell.args,
					...(Object.keys(shellEnv).length > 0 ? { env: shellEnv } : {}),
				});
				return {
					ok: true,
					summary,
					shellBinary: shell.binary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					shellBinary: null,
					error: message,
				};
			}
		},
		runCommand: async (workspaceScope, input) => {
			try {
				const body = parseCommandRunRequest(input);
				return await deps.runCommand(body.command, workspaceScope.workspacePath);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message,
				});
			}
		},
		resetAllState: async (_workspaceScope) => {
			await deps.prepareForStateReset?.();
			await Promise.all(
				debugResetTargetPaths.map(async (path) => {
					await rm(path, { recursive: true, force: true });
				}),
			);
			return {
				ok: true,
				clearedPaths: [...debugResetTargetPaths],
			};
		},
		openFile: async (input) => {
			const filePath = input.filePath.trim();
			if (!filePath) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "File path cannot be empty.",
				});
			}
			openInBrowser(filePath);
			return { ok: true };
		},
		getUpdateStatus: async () => {
			return deps.getUpdateStatus();
		},
		runUpdateNow: async () => {
			return await deps.runUpdateNow();
		},
		requestPlannedHandoverRestartPreservingHostedAgentSessions: async (input) => {
			if (!deps.requestPlannedHandoverRestartPreservingHostedAgentSessions) {
				throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Runtime handover restart is not available." });
			}
			return await deps.requestPlannedHandoverRestartPreservingHostedAgentSessions(input);
		},
		requestRuntimeStopTerminatingHostedAgentSessions: async () => {
			if (!deps.requestRuntimeStopTerminatingHostedAgentSessions) {
				throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Runtime stop is not available." });
			}
			return await deps.requestRuntimeStopTerminatingHostedAgentSessions();
		},
		// 通知中心 mutation：跨 repo，用 input.workspaceId（非连接 scope）。落库后重建 feed 全局广播。
		broadcastNotificationArchiveChanged: async () => {
			for (const workspace of await listWorkspaceIndexEntries())
				await deps.broadcastNotificationLogUpdated?.(workspace.workspaceId);
		},
		markTaskNotificationsVisited: async (_workspaceScope, input) => {
			await markTaskNotificationsVisited(input.workspaceId, input.taskId, Date.now());
			await deps.broadcastNotificationLogUpdated?.(input.workspaceId);
			return { ok: true };
		},
		clearNotificationLog: async (_workspaceScope, input) => {
			await clearNotificationLog(input.workspaceId);
			await deps.broadcastNotificationLogUpdated?.(input.workspaceId);
			return { ok: true };
		},
		// 把一条已存在的 agent 会话从当前通话通道切到另一条，服务端一次做完。
		//
		// 为什么是一条 procedure 而不是前端 stop→save→start 三连：三连的任何中途失败都会留下
		// 半切状态（卡片字段已改、会话仍在旧通道上，或反之），而用户在 UI 上看到的是一个原子动作。
		//
		// 失败口径：**停在已停止并如实报错**。不自动回滚到旧通道、不降级——静默回滚会让用户以为切成功了，
		// 降级会让他在错误的通道上继续干活。卡片的下次启动通道保持用户选的那条，修好后点 Start 即可。
		getAgentSessionTransportSwitchAvailability: async (scope, request) =>
			nativeSwitchAvailability(scope, request.taskId, request.agentId),
		switchAgentSessionTransport: async (
			workspaceScope,
			input,
			kanbanRequestOriginActorEvidence,
			localBrowser = false,
		) => {
			const body = parseAgentSessionTransportSwitchRequest(input);
			let priorAgentSessionStopped = false;
			try {
				assertNotHomeAgentSession(body.taskId);
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
				const currentSummary =
					acpTaskSessionService.getSummary(body.taskId) ?? terminalManager.getSummary(body.taskId) ?? null;
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				const workspaceTaskId = currentSummary?.taskConversationSessionMetadata?.workspaceTaskId ?? body.taskId;
				const isSideConversationSession = currentSummary
					? isTaskConversationSessionWithoutTaskLifecycleAuthority(currentSummary)
					: false;
				const sideSessionLaunchSettings =
					currentSummary?.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings;
				const card = findWorkspaceBoardCard(board, workspaceTaskId);
				const agentId = currentSummary?.agentId ?? card?.agentId ?? null;
				if (!agentId) {
					return {
						ok: false,
						summary: null,
						priorAgentSessionStopped,
						error: "This task has no agent session to switch.",
					};
				}
				if (
					card &&
					getNativeChatTransport(card.mostRecentlyLaunchedAgentSessionAgentId ?? card.agentId ?? agentId)
				) {
					if (!localBrowser) throw new Error("仅允许本机桌面接管原生会话。");
					if (isSideConversationSession || workspaceTaskId !== body.taskId)
						throw new Error("当前仅支持本机主会话切换。");
					const pending = await readBacklogTaskStartReadinessOperation(
						workspaceScope.workspaceId,
						card.id,
						card.createdAt,
					);
					if (
						pending &&
						pending.review.phase !== "started" &&
						!(await hasVerifiedOriginalBacklogLaunchForAuthorization(workspaceScope, pending))
					)
						throw new Error(ORIGINAL_BACKLOG_TASK_LAUNCH_UNCONFIRMED_ERROR_MESSAGE);
					return await switchLocalConversation({
						scope: workspaceScope,
						card,
						agentId,
						body,
						terminal: terminalManager,
						chat: acpTaskSessionService,
						runtimeApi,
						deps,
						intent: await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
							taskMutationIntentKind: "runtime_trpc_switch_agent_session_transport_persist_onto_card",
							kanbanRequestOriginActorEvidence,
						}),
					});
				}
				if (body.action === "cancel") throw new Error("没有可撤销的预约。");
				if (!canAgentSessionTransportBeSwitched(agentId)) {
					return {
						ok: false,
						summary: null,
						priorAgentSessionStopped,
						error: `Agent "${agentId}" has only one session transport, so there is nothing to switch to.`,
					};
				}
				if (!doesAgentSupportSessionTransport(agentId, body.targetSessionTransport)) {
					return {
						ok: false,
						summary: null,
						priorAgentSessionStopped,
						error: `Agent "${agentId}" cannot run over ${body.targetSessionTransport}.`,
					};
				}
				if (!card) {
					return {
						ok: false,
						summary: null,
						priorAgentSessionStopped,
						error: "Card not found in the workspace board.",
					};
				}
				const cardColumn = getTaskColumnId(board, workspaceTaskId);
				if (cardColumn === "backlog") {
					return {
						ok: false,
						summary: null,
						priorAgentSessionStopped,
						error: "Backlog 必须通过 taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress 核对启动资格并保留启动记录。",
					};
				}
				if (
					card.taskMainSessionHandover?.targetTaskConversationSessionId === body.taskId &&
					card.taskMainSessionHandover.status !== "cancelled" &&
					!resolveTaskMainSessionHandoverForDurableTargetResume(card, body.taskId, false)
				) {
					return {
						ok: false,
						summary: null,
						priorAgentSessionStopped,
						error: "主会话交接当前不允许切换通道。",
					};
				}
				const pendingBacklogStart = await readBacklogTaskStartReadinessOperation(
					workspaceScope.workspaceId,
					card.id,
					card.createdAt,
				);
				if (
					pendingBacklogStart &&
					pendingBacklogStart.review.phase !== "started" &&
					!(await hasVerifiedOriginalBacklogLaunchForAuthorization(workspaceScope, pendingBacklogStart))
				) {
					return {
						ok: false,
						summary: null,
						priorAgentSessionStopped,
						error: ORIGINAL_BACKLOG_TASK_LAUNCH_UNCONFIRMED_ERROR_MESSAGE,
					};
				}

				// 1) 停当前会话。ACP 侧的 stopTaskSession 自己会回掉 pending 授权（cancelPendingDecisions）；
				//    PTY 侧没有等人拍板的进程内决策，杀进程即终态。两边都对不存在的会话返回 null / no-op，
				//    故「本来就没跑」不算失败——切换的语义只关心「切完之后跑在新通道上」。
				//
				//    PTY 侧刻意走 forceStopTaskSession（等进程真的退出、超时升级到 SIGKILL），而不是只发信号的
				//    stopTaskSession：stopTaskSession 发完信号就返回，且刻意不清 entry.active（清空是 onExit
				//    自己的活），于是旧 PTY 迟到的 onExit 照样会给同一个 taskId 写一条 sessionTransport=
				//    pty_terminal 的终态 summary——session-manager 的 onExit 只检查 entry.active 还在不在，
				//    没有活体身份守卫。而 runtime-state-hub 的广播队列按 taskId 后写覆盖先写，这条迟到 summary
				//    只要落在第 4 步建立的新 ACP summary 之后，就把详情面板翻回终端。等它真的退出即从根上关掉
				//    这个窗口，顺带也不让旧 TUI 与新 omp 进程在重叠期同时写同一份按 cwd 建的 omp 会话存储
				//    ——第 4 步的续跑（ACP 取 session/list 最近一条、TUI 用 --continue 落到该 cwd 最近 session）
				//    正建立在这份存储的单写者假设上。超时仍杀不掉时 forceStopTaskSession 会自己把 entry.active
				//    置空，故既不会无限等，那种极端情况下迟到的 exit 也已无处可写。
				//
				//    ACP 侧不需要对称的等待来防覆盖：它迟到的 exit 走 onConnectionClosed，那里已被
				//    closeIntent === "disposed_by_kanban" 守住（拆连接前先落意图），不会再写第二条 summary；
				//    且 disposeTaskConnection 除 SIGTERM 外还 close 掉 stdio，headless 子进程随即收到 EOF。
				const acpStoppedSummary = await acpTaskSessionService.stopTaskSession(body.taskId);
				// getSummary 与 stopTaskSession 判「有没有这条会话」的口径一致（都只看账本里有无 entry），
				// 故先取一次 summary 再等停，priorAgentSessionStopped 的语义与只发信号那版完全相同。
				const terminalSummaryBeforeStop = acpStoppedSummary ? null : terminalManager.getSummary(body.taskId);
				if (terminalSummaryBeforeStop) {
					await terminalManager.forceStopTaskSession(body.taskId);
				}
				priorAgentSessionStopped = Boolean(acpStoppedSummary ?? terminalSummaryBeforeStop);
				let targetSessionMetadata = currentSummary?.taskConversationSessionMetadata;
				if (isSideConversationSession && sideSessionLaunchSettings && currentSummary && targetSessionMetadata) {
					if (!terminalManager.getSummary(body.taskId)) {
						terminalManager.hydrateFromRecord({ [body.taskId]: acpStoppedSummary ?? currentSummary });
					}
					if (acpStoppedSummary?.agentNativeConversationSessionIdentity) {
						terminalManager.applyAgentNativeConversationSessionIdentity(
							body.taskId,
							acpStoppedSummary.agentNativeConversationSessionIdentity,
						);
					}
					targetSessionMetadata =
						terminalManager.applyTaskConversationSessionTargetTransport(
							body.taskId,
							body.targetSessionTransport,
							targetSessionMetadata,
						)?.taskConversationSessionMetadata ?? targetSessionMetadata;
					// summary 广播是异步的；目标快照必须在尝试新通道前 durable 落盘。
					const targetSummary = terminalManager.getSummary(body.taskId);
					if (targetSummary) {
						await mutateWorkspaceState(
							workspaceScope.workspacePath,
							buildTaskMutationIntentForKanbanRuntimeSystemComponent(
								"runtime_persist_conversation_session_target_transport",
								"task_conversation_session_transport_switch",
							),
							(state) => ({
								board: state.board,
								sessions: { ...state.sessions, [body.taskId]: targetSummary },
								value: true,
							}),
						);
					}
				}
				// 切离 ACP 时必须把 ACP 账本条目彻底摘掉。stopTaskSession 只是把 summary 写成 interrupted、
				// 刻意保留条目（UI 还要显示那个终态），但 getTaskChatMessages / sendTaskChatMessage 是按
				// 「ACP 账本里有没有这条会话」分派的——留着条目，切回 TUI 的会话就会继续被 ACP 劫持这两个端点，
				// 聊天面板永远读 ACP 的旧消息表。这一步就是那条既有 bug 的根治点。
				if (body.targetSessionTransport !== "acp_stdio_subprocess") {
					// 先移交身份再摘除 ACP 账本；PTY 的恢复解析器只读自己的 summary。
					if (acpStoppedSummary?.agentNativeConversationSessionIdentity) {
						if (!terminalManager.getSummary(body.taskId))
							terminalManager.hydrateFromRecord({ [body.taskId]: acpStoppedSummary });
						terminalManager.applyAgentNativeConversationSessionIdentity(
							body.taskId,
							acpStoppedSummary.agentNativeConversationSessionIdentity,
						);
					}
					acpTaskSessionService.discardTaskSessionLedgerEntry(body.taskId);
				}

				// 2) 作废两类**已落盘的 transport 快照**。它们记的是「当时那条会话走哪条通道」，
				//    切换后按旧通道投递必然落空（去写一个不存在的 PTY / 去 prompt 一条已拆的 ACP 连接）。
				//    等人拍板的问题在上一步已被 cancelled 回给 agent，这里把账本记录一并收口。
				const supersededAt = Date.now();
				await supersedeAgentSessionRetentionDeadlinesForTask(workspaceScope.workspaceId, body.taskId, supersededAt);
				const pendingDecisions = await readAgentRaisedPendingUserDecisions(workspaceScope.workspaceId);
				for (const decision of pendingDecisions) {
					if (decision.taskId === body.taskId && isOpenAgentRaisedPendingUserDecision(decision)) {
						await dismissAgentRaisedPendingUserDecision(
							workspaceScope.workspaceId,
							decision.decisionId,
							supersededAt,
							"agent_session_transport_switch",
						);
					}
				}

				// 3) 把新通道固化到卡上，使「下次启动」（含崩溃后自动续跑、从垃圾桶拖回）也走新通道。
				//    updateTask 里非三态的字段漏传会被复位，故必须从卡片原值显式回填——与
				//    persistResolvedTerminalAgentSessionModelOverrideSettingsOntoCard 同一注意事项。
				//    行动者按请求发起方证据解析（Web UI 目前无 nonce → direct_runtime_trpc_caller，1a.3 接 nonce）；
				//    必须在 board 锁之外解析，lookups 会读 board.json。
				const cardMutation = isSideConversationSession
					? { value: false }
					: await mutateWorkspaceState(
							workspaceScope.workspacePath,
							await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
								taskMutationIntentKind: "runtime_trpc_switch_agent_session_transport_persist_onto_card",
								kanbanRequestOriginActorEvidence,
							}),
							(state) => {
								const currentCard = findWorkspaceBoardCard(state.board, body.taskId);
								if (!currentCard) {
									return { board: state.board, value: false, save: false };
								}
								const updated = updateTask(state.board, body.taskId, {
									title: currentCard.title,
									prompt: currentCard.prompt,
									baseRef: currentCard.baseRef,
									startInPlanMode: currentCard.startInPlanMode,
									taskAgentPermissionMode: currentCard.taskAgentPermissionMode,
									ompAgentSessionTransport: body.targetSessionTransport,
								});
								if (!updated.updated) {
									return { board: state.board, value: false, save: false };
								}
								return { board: updated.board, value: true };
							},
						);
				if (cardMutation.value) {
					void deps.broadcastRuntimeWorkspaceStateUpdated?.(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
				}

				// 4) 用新通道以「续跑既有对话、不重投 prompt」形态重开。
				//    不重投 prompt：用户已在对话中途，重投原始 prompt 等于凭空多一轮。
				//    不重放 startInPlanMode：同理，模式该由 agent 自己的会话记录说了算。
				//
				//    这里之所以敢只看 startResponse.ok：startTaskSession 的 ACP 分支已经不再无条件回 ok:true
				//    ——ACP service 把 spawn / 认证 / session/load 的异常吞成一条 failed summary 后正常返回，
				//    那条分支现在按 facet 判活性再决定 ok（见该分支注释）。少了那一步，本判据对「切到 ACP」
				//    恒真，切换就会在旧会话已停的情况下谎报成功。
				const startResponse = await runtimeApi.startTaskSession(
					workspaceScope,
					{
						taskId: body.taskId,
						workspaceTaskId,
						taskConversationSessionMetadata: targetSessionMetadata,
						prompt: card.prompt,
						taskTitle: card.title,
						baseRef: card.baseRef,
						agentId,
						taskAgentPermissionMode:
							sideSessionLaunchSettings?.taskAgentPermissionMode ?? card.taskAgentPermissionMode,
						codexReasoningEffortOverride: sideSessionLaunchSettings
							? sideSessionLaunchSettings.codexReasoningEffortOverride
							: card.codexReasoningEffortOverride,
						terminalAgentModelOverrideSettings: sideSessionLaunchSettings?.terminalAgentModelOverrideSettings,
						worktreeMode: card.worktreeMode,
						requestedAgentSessionTransport: body.targetSessionTransport,
						priorAgentConversationResumption: createPriorAgentConversationResumption(
							"agent_session_transport_channel_switch",
						),
						// 会话模式同样是「下次启动生效」的卡字段（与上方「不重放 startInPlanMode」无关——
						// 那条说的是会话内 plan/act 模式），本次重开就是下次启动，从卡片原值显式回填。
						taskConversationMode: card.taskConversationMode,
					},
					undefined,
					undefined,
					{ kind: "existing_session_resume", reason: "agent_session_transport_switch" },
				);
				if (!startResponse.ok) {
					return {
						ok: false,
						summary: startResponse.summary,
						priorAgentSessionStopped,
						error:
							startResponse.error ??
							`Could not start the ${body.targetSessionTransport} session after stopping the previous one.`,
					};
				}
				return { ok: true, summary: startResponse.summary, priorAgentSessionStopped };
			} catch (error) {
				return {
					ok: false,
					summary: null,
					priorAgentSessionStopped,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
	};
	const startTaskSessionWithoutClosureLock = runtimeApi.startTaskSession;
	runtimeApi.startTaskSession = async (
		scope,
		input,
		beforeAgentProcessLaunch,
		backlogTaskStartReadinessOperationId,
		startAuthorization,
	) =>
		await serializeSessionStartupAgainstTaskClosure(
			scope,
			() => {
				if (isRetiredHomeAgentLaunch(input, input.taskSessionStartOriginDeclaredByClient))
					throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
				return input.workspaceTaskId ?? resolveSessionCategoryAndAttributedTaskCardId(input).attributedTaskCardId;
			},
			async () =>
				await startTaskSessionWithoutClosureLock(
					scope,
					input,
					beforeAgentProcessLaunch,
					backlogTaskStartReadinessOperationId,
					startAuthorization,
				),
			(error) => ({ ok: false, summary: null, error }),
		);
	const refreshTaskTerminalWithoutClosureLock = runtimeApi.refreshTaskTerminal;
	runtimeApi.refreshTaskTerminal = async (scope, input) =>
		await serializeSessionStartupAgainstTaskClosure(
			scope,
			async () => {
				if (isRetiredHomeAgentLaunch(input, input.taskSessionStartOriginDeclaredByClient))
					throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
				const manager = await deps.getScopedTerminalManager(scope);
				const owner = manager.getSummary(input.taskId)?.taskConversationSessionMetadata?.workspaceTaskId;
				assertNotHomeAgentSession(owner);
				return owner ?? input.taskId;
			},
			async () => await refreshTaskTerminalWithoutClosureLock(scope, input),
			(error) => ({ ok: false, summary: null, error }),
		);
	const startShellSessionWithoutClosureLock = runtimeApi.startShellSession;
	runtimeApi.startShellSession = async (scope, input) =>
		await serializeSessionStartupAgainstTaskClosure(
			scope,
			() => {
				const detailTaskCardId = parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId(input.taskId);
				assertNotHomeAgentSession(input.taskId, input.workspaceTaskId, detailTaskCardId);
				if (input.workspaceTaskId && input.workspaceTaskId !== detailTaskCardId)
					throw new Error("任务详情终端 ID 必须与所属任务一致。");
				return detailTaskCardId;
			},
			async () => await startShellSessionWithoutClosureLock(scope, input),
			(error) => ({ ok: false, summary: null, shellBinary: null, error }),
		);
	return Object.assign(runtimeApi, { buildTaskConversationSessionDurableResumeRequest });
}
