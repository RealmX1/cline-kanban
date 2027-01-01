import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";
import { TRPCError } from "@trpc/server";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { ClaudeCodeTranscriptCompletedTurnSource } from "agent-conversation-exploration-thread-graph/harness-claude-code";
import {
	type AcpTaskSessionService,
	createAcpTaskSessionService,
} from "../acp-client-session/acp-task-session-service";
import { getNativeChatAvailability } from "../agent-conversation/native-chat-availability";

import { createDeterministicHandoverUserIntentContextProvider } from "../agent-session-history/deterministic-handover-user-intent-context-provider";
import { getTaskConversationHistoryCacheStore } from "../agent-session-history/task-conversation-history-cache-store";
import { collectTaskMainSessionHandoverMaterial } from "../agent-session-history/task-main-session-handover-material-provider";
import { createBacklogTaskStartReadinessRecovery } from "../backlog-task-start-readiness/backlog-task-start-readiness-recovery";
import { transferBacklogTaskStartReadinessIntentAfterMigration } from "../backlog-task-start-readiness/backlog-task-start-readiness-service";
import { allowChairTransport, type ChairInstallation, chairHeader, installChair } from "../chair/owner";
import { Trial } from "../chair/trial";
import { findTrial } from "../chair/trial-config";
import type { ConversationConnection } from "../chief-of-staff/connection";
import { createClaudeAccountUsageMonitorService } from "../claude-account-usage-monitor/claude-account-usage-monitor-service";
import { recoverHandlingRecords, refreshArchivedReceipt } from "../cockpit/handling";
import { prepareNativeReturn, queuedReplyOwner, taskQuestion, verifyQuestionOwner } from "../cockpit/questions";
import { type CockpitProviders, type CockpitWriteGrant, registerSource } from "../cockpit/registry";
import { collectItems, createCockpitService } from "../cockpit/service";
import {
	getRuntimeAgentCatalogEntry,
	isStructuredConversationSession,
	usesStructuredConversationService,
} from "../core/agent-catalog";
import { IDLE_CONTEXT_COMPACTION_HARNESS_CAPABILITIES } from "../core/agent-idle-context-compaction-policy";
import type {
	RuntimeAgentSessionCountsAffectedByRuntimeExit,
	RuntimeCommandRunResponse,
	RuntimeHookIngestRequest,
	RuntimeHookIngestResponse,
	RuntimeIngestExploratoryFindingCandidateRequest,
	RuntimePlannedHandoverRestartRequest,
	RuntimePlannedHandoverRestartResponse,
	RuntimeRunUpdateResponse,
	RuntimeStopTerminatingHostedAgentSessionsResponse,
	RuntimeSystemLoadAndRuntimeStatusSnapshot,
	RuntimeTaskSessionSummary,
	RuntimeUpdateStatusResponse,
} from "../core/api-contract";
import type { QuestionOwner } from "../core/cockpit-contract";
import { MAX_LOCAL_DEVICE_USAGE_ROWS } from "../core/device-account-usage-contract";
import {
	decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME,
} from "../core/kanban-cli-invocation-environment-actor-claims";
import { resolveKanbanCommandParts } from "../core/kanban-command";
import { KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME } from "../core/kanban-web-ui-page-load-request-origin-nonce";
import type { PeerKanbanInstanceAccessorPrincipal } from "../core/peer-kanban-instance-access-contract";
import {
	decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue,
	KANBAN_PEER_INSTANCE_FORWARDED_REQUEST_ORIGIN_ACTOR_REQUEST_HEADER_NAME,
} from "../core/peer-kanban-instance-forwarded-request-origin-actor";
import {
	PEER_COCKPIT_BROWSER_HEADER,
	PEER_HANDOVER_BROWSER_HEADER,
	PEER_PUBLIC_MAIN_BROWSER_HEADER,
} from "../core/peer-kanban-instance-ingress-procedure-classification";
import {
	BROWSER_VIEWING_PEER_KANBAN_INSTANCE_PROJECT_REQUEST_HEADER_NAME,
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import { KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME } from "../core/quota-blind-environment-scrubbing";
import { resolveHookReviewLifecyclePromptSubmissionOrdering } from "../core/recoverable-hook-review-lifecycle-event";
import { ensureRuntimeBoundKanbanCliExecutable } from "../core/runtime-bound-kanban-cli-executable";
import {
	buildKanbanRuntimeUrl,
	getKanbanAdditionalTrustedBrowserOrigins,
	getKanbanRuntimeHost,
	getKanbanRuntimeOrigin,
	getKanbanRuntimePort,
	getKanbanRuntimeTls,
	isKanbanRemoteHost,
} from "../core/runtime-endpoint";
import type {
	HostedAgentSessionDispositionForRuntimeShutdown,
	RuntimeShutdownTrigger,
} from "../core/runtime-shutdown-trigger";
import {
	isNeverStartedPlaceholderWithoutRuntimeIdentity,
	isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch,
	resolveSessionFacets,
} from "../core/session-activity";
import { KANBAN_QUOTA_OBSERVER_CAPABILITY_TOKEN_HEADER_NAME } from "../core/subscription-quota-contract";
import { TaskIncarnationIdentityConflictError } from "../core/task-incarnation-identity-conflict-error";
import {
	projectConversationSessionMetadataForMainSessionBinding,
	resolveMainTaskConversationSessionId,
} from "../core/task-main-conversation-session-binding";
import { isTaskMainSessionHandoverSuspendingAutomaticActions } from "../core/task-main-session-handover-contract";
import { resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock } from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { isTaskCardShelved } from "../core/task-shelving-state";
import { refreshConfiguration } from "../cross-device-sync/configuration-delivery";
import { maintainDeployedRepository } from "../cross-device-sync/dependency-maintenance";
import { createKanbanCliDeployFollowTaskDispatcher } from "../cross-device-sync/deploy-follow-cli-dispatch";
import { createCrossDevicePeriodicRefreshService } from "../cross-device-sync/periodic-refresh";
import { createDailyWorkProgressStatisticsCollector } from "../daily-work-progress-statistics/daily-work-progress-statistics-collector";
import { createDailyWorkProgressStatisticsService } from "../daily-work-progress-statistics/daily-work-progress-statistics-service";
import { createVerificationBoardReader } from "../deployment/post-deploy-verification-board-history";
import {
	authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone,
	finalizePostDeployVerificationClosureAfterTaskCardMovedIntoDone,
	listTaskIdsBlockedFromEnteringDoneWithoutPostDeployVerificationClosure,
	revokePostDeployVerificationDoneEntryAuthorizationAfterMoveIntoDoneFailed,
} from "../deployment/post-deploy-verification-done-entry-gate";
import { startPostDeployVerificationRecovery } from "../deployment/post-deploy-verification-recovery";
import { readCurrentDeployedSourceCommitOfWorkspace } from "../deployment/task-commit-coverage-in-current-deployment";
import { readDeploymentEvidence } from "../deployment/task-deployment-evidence";
import { queryTaskDeployment } from "../deployment/task-deployment-query";
import { startVerificationExecutionRecoveryLifecycle } from "../deployment/verification-execution-recovery";
import { startEventLoopDelayMonitor } from "../diagnostics/event-loop-delay-monitor";
import { startExternallyAppendedDiagnosticLogRotation } from "../diagnostics/externally-appended-diagnostic-log-rotation";
import { startKanbanRuntimeProcessSelfResourceSampleMonitor } from "../diagnostics/kanban-runtime-process-self-resource-sample-monitor";
import { createNetworkProcessSampler } from "../diagnostics/network-process-sampler";
import { observeNetworkServer } from "../diagnostics/network-usage";
import { readPosixProcessResourceTable } from "../diagnostics/posix-process-table-with-resource-columns-reader";
import { startProcessFileDescriptorWatermarkMonitor } from "../diagnostics/process-file-descriptor-watermark-monitor";
import { createTaskAgentConversationModelTokenUsageJournalMonitor } from "../diagnostics/task-agent-conversation-model-token-usage-journal-monitor";
import { createTaskAttributedProcessTreeResourceSampler } from "../diagnostics/task-attributed-process-tree-resource-sampler";
import { createTaskWorktreeDiskUsageMeasurementMonitor } from "../diagnostics/task-worktree-disk-usage-measurement-monitor";
import { logTuiFreezeError } from "../diagnostics/tui-freeze-logger";
import { createDispatchedWorkMonitoringService } from "../dispatched-work-monitoring/monitoring-service";
import { translateExplorationThreadGraphMaintenanceOutcome } from "../exploration-thread-graph/exploration-thread-graph-maintenance-outcome-translation";
import { createExplorationThreadGraphMaintenanceTrigger } from "../exploration-thread-graph/exploration-thread-graph-maintenance-trigger";
import { loadExplorationThreadGraphProjection } from "../exploration-thread-graph/exploration-thread-graph-projection-loader";
import { assembleExplorationThreadGraphSessionRefs } from "../exploration-thread-graph/exploration-thread-graph-session-refs";
import { resolveWorkspaceExplorationThreadGraphStoreRoot } from "../exploration-thread-graph/exploration-thread-graph-store-location";
import {
	BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH,
	BROWSER_FILE_EXCHANGE_UPLOAD_PATH,
	handleBrowserFileExchangeDownloadHttpRequest,
	handleBrowserFileExchangeUploadHttpRequest,
} from "../file-exchange/browser-file-exchange-http-handler";
import { FileExchangeService } from "../file-exchange/file-exchange-service";
import { createIndependentTaskCreationService } from "../independent-task-creation/independent-task-creation-service";
import { resolveLocalRequestOriginActorForwardedToOwningPeerKanbanInstance } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-lookups-backed-by-workspace-state-files";
import { buildInterWorkUnitRelationWorkUnitKey } from "../inter-work-unit-relation-ledger/kanban-board-card-identity-projection-from-ledger-events";
import {
	activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture,
	appendCommittedEventsIntoLedgerOfActiveKanbanRuntimeLiveCaptureAndWaitForCommit,
	readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
	runInterWorkUnitRelationLedgerClientOperationOfActiveKanbanRuntimeLiveCapture,
} from "../inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import {
	isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound,
	verifyKanbanWebUiPageLoadRequestOriginNonceRequestHeaderValue,
} from "../inter-work-unit-relation-ledger/kanban-web-ui-page-load-request-origin-nonce-registry";
import { recordTaskCardCreationOnOtherKanbanInstanceConfirmedWithoutBlocking } from "../inter-work-unit-relation-ledger/task-card-creation-on-other-kanban-instance-confirmed-event-recording";
import {
	readTaskAssistanceModelProviderRoutingSettings,
	reconcilePersistedAuxiliaryAiSharedRoute,
} from "../model-provider-access/kanban-model-provider-settings";
import {
	checkPeerClaudeActivity,
	getDeviceUsageOverview,
	readLocalDeviceUsage,
} from "../peer-kanban-instance-access/device-account-usage";
import { readKanbanInstanceIdentitiesForRelationPresentation } from "../peer-kanban-instance-access/kanban-instance-identities-for-relation-presentation";
import { startOutboundMessageChecks } from "../peer-kanban-instance-access/outbound-task-message-reconciliation";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	listPairedPeerKanbanInstances,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { invalidateLocalKanbanInstanceAdvertisedAgentSettingsCache } from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import { onPeerKanbanInstanceAccessTokenRejected } from "../peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import { getPeerKanbanInstanceConfigurationGeneration } from "../peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import { createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout } from "../peer-kanban-instance-access/peer-kanban-instance-cross-project-worktree-git-metadata-fanout";
import { createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout } from "../peer-kanban-instance-access/peer-kanban-instance-daily-work-progress-token-usage-fanout";
import {
	getActivePeerKanbanInstanceIngressListener,
	registerPeerKanbanInstanceActiveIncomingConnectionsReader,
	registerPeerKanbanInstanceIngressListenerReconciliation,
	registerPeerKanbanInstanceLiveConnectionGrantEnforcement,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-listener-status";
import { createPeerKanbanInstanceIngressTrpcClient } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { getPeerKanbanInstanceLastReadTokenUsageStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-token-usage-store";
import { getPeerKanbanInstanceLastReadWorkspaceBoardStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import { createPeerKanbanInstanceTaskEstimatedCostFanout } from "../peer-kanban-instance-access/peer-kanban-instance-task-estimated-cost-fanout";
import { createPeerTaskClaimService } from "../peer-kanban-instance-access/peer-task-claim/peer-task-claim-service";
import { createPeerTaskReleaseService } from "../peer-kanban-instance-access/peer-task-release/peer-task-release-service";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { providerSync } from "../provider-sync/service";
import {
	checkRateLimit,
	clearRateLimit,
	extractBearerToken,
	extractSessionTokenFromCookie,
	isPasscodeEnabled,
	issueSession,
	recordFailedAttempt,
	validateInternalToken,
	validatePasscode,
	validateSession,
} from "../security/passcode-manager";
import { codexReflectionProvider } from "../self-reflection/codex";
import { ReflectionService } from "../self-reflection/service";
import { observePendingUserDecisionAnswerDeliveryStateChanges } from "../state/agent-raised-pending-user-decision-store";
import {
	isLiveAgentSessionReclamationState,
	readAgentSessionReclamationDeadlineRecords,
} from "../state/agent-session-reclamation-deadline-store";
import { initiativeStore } from "../state/initiative-store";
import { observeManagedTaskPromptDeliveryChanges } from "../state/managed-task-prompt-delivery-coordinator";
import {
	hasExplicitUserStopObservationForSession,
	recordProgrammaticReviewExplicitUserStopObservations,
} from "../state/programmatic-review-explicit-user-stop-observations";
import { readWorkspacePromptLibrarySnapshot } from "../state/prompt-library-store";
import {
	computeQueuedTaskPromptDeliveryTextSha256,
	getTaskEntries,
	isNonTerminalQueuedTaskPromptDeliveryState,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
	readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus,
} from "../state/queued-task-prompt-delivery-store";
import { RecoverableHookReviewLifecycleEventDeliveries } from "../state/recoverable-hook-review-lifecycle-event-deliveries";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import {
	readLiveRuntimeProcessInstanceIds,
	readRuntimeProcessInstanceLiveness,
	startRuntimeProcessInstanceHeartbeat,
} from "../state/runtime-process-instance-heartbeat-registry";
import { hasSessionOwnedBackgroundAgentExecutionRequiringRetention } from "../state/session-owned-background-agent-executions";
import { registerWorkspaceBoardSaveStatePostDeployVerificationDoneEntryGuard } from "../state/workspace-board-save-state-post-deploy-verification-done-entry-guard-port";
import {
	getTaskWorktreesHomePath,
	getWorkspaceDirectoryPath,
	getWorkspaceStateSnapshotReadFingerprintById,
	getWorkspacesRootPath,
	listWorkspaceIndexEntries,
	loadPersistedWorkspaceSessionsById,
	loadWorkspaceBoardById,
	persistHookReviewLifecycleApplicationInWorkspaceSnapshot,
	probeHookReviewLifecycleWorkspaceSnapshotCommitReadiness,
	resolveRegisteredWorkspaceScopeByIdWithoutGitProbe,
} from "../state/workspace-state";
import { ensureWorkspaceTaskExecutionFenceRegistryInitializedFromBoard } from "../state/workspace-task-execution-fence-registries";
import { createAntigravityDeviceUsageReader } from "../subscription-quota/antigravity-device-account-usage";
import { createDeviceUsagePaceReader } from "../subscription-quota/device-usage-pace";
import { probeAntigravityQuotaReadOnly } from "../subscription-quota/probes/antigravity-quota-probe";
import { resolveSubscriptionQuotaControlPlaneRootPath } from "../subscription-quota/quota-control-plane-storage";
import { SubscriptionQuotaForecastService } from "../subscription-quota/subscription-quota-forecast-service";
import { completeTaskClosureAutomaticSideEffect } from "../task-closure/task-closure-automatic-recovery-policy";
import {
	readTaskClosureOperation,
	withTaskClosureLifecycleCancellationGuards,
	withTaskClosureLifecycleLocks,
	writeTaskClosureHistoryRecord,
	writeTaskClosureOperation,
} from "../task-closure/task-closure-operation-store";
import { createTaskClosureRecoveryMonitor } from "../task-closure/task-closure-recovery-monitor";
import { observeOwnerSessionInterruptBeforeOwnedCommandExecutionTerminalInterrupt } from "../task-command-execution/task-command-execution-owner-session-interrupt-port";
import { createTaskCommandExecutionService } from "../task-command-execution/task-command-execution-service";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import { isTaskConversationSessionExecutionProhibitedError } from "../task-conversation-sessions/task-conversation-session-service";
import { resolveWebTaskCreationSettings } from "../task-editor-creation/resolve-web-task-creation-settings";
import { createTaskEditorCreationSubmissionService } from "../task-editor-creation/task-editor-creation-submission-service";
import { recordTaskEditorCreationExplicitStop } from "../task-editor-creation/task-editor-creation-submission-store";
import { proxyTaskFileDownload } from "../task-file-downloads/proxy-task-file-download";
import { handleTaskFileDownloadHttpRequest } from "../task-file-downloads/task-file-download-http-handler";
import { closeDefaultTaskIncidentEventArchive } from "../task-incident-event-archive/task-incident-event-archive";
import { collectTaskIndexingMaterials } from "../task-indexing-support/collect-task-indexing-materials";
import { createHotTaskLookup } from "../task-indexing-support/hot-task-lookup";
import { readTaskSessionIntentMaterial } from "../task-indexing-support/read-task-session-intent-material";
import { executeTaskAnalysisApi } from "../task-indexing-support/task-analysis-api-executor";
import { searchTaskEvidence } from "../task-indexing-support/task-evidence-search";
import { createTaskIndexingSupportRuntimeService } from "../task-indexing-support/task-indexing-support-runtime-service";
import { createTaskLookupConversationService } from "../task-indexing-support/task-lookup-conversation-service";
import { buildTaskLookupCurrentContextMetadata } from "../task-indexing-support/task-lookup-progressive-context";
import { createWorkspaceEvidenceSearch } from "../task-indexing-support/workspace-evidence-search";
import { purgePeer as purgeTopicPeer } from "../task-topics/peers";
import { startTopicUpdates } from "../task-topics/runtime";
import { PeerVisualizationContent } from "../task-visualization-artifacts/peer-visualization-content";
import { TaskVisualizationArtifactService } from "../task-visualization-artifacts/task-visualization-artifact-service";
import { handleTaskVisualizationContentHttpRequest } from "../task-visualization-artifacts/task-visualization-content-http-handler";
import { isAgentUserQuestionSelectorDismissedAndTerminalInputBoxVisible } from "../terminal/agent-user-question-selector-dismissal-before-programmatic-answer-delivery";
import { executeCodexSilentIdleCompaction } from "../terminal/codex-native-thread-compaction";
import { executeAntigravityPtySilentIdleCompaction } from "../terminal/pty-idle-compaction-executor";
import type { TerminalSessionManager } from "../terminal/session-manager";
import { createTerminalWebSocketBridge } from "../terminal/ws-server";
import {
	isVerifiedHumanBrowserSession,
	type RuntimeTrpcContext,
	type RuntimeTrpcWorkspaceScope,
	runtimeAppRouter,
} from "../trpc/app-router";
import { createConversationTreeApi } from "../trpc/conversation-tree-api";
import { createDeploymentApi } from "../trpc/deployment-api";
import { createExploratoryApi } from "../trpc/exploratory-api";
import { createHooksApi } from "../trpc/hooks-api";
import { isLocalChatRequest, targetsNativeChat } from "../trpc/native-chat-access";
import { createProjectsApi } from "../trpc/projects-api";
import { createRuntimeApi, type TaskSessionStopRequestScope } from "../trpc/runtime-api";
import { createTaskCardActionApi } from "../trpc/task-card-action-api";
import { createTaskCardActionPerTaskCommandSerializer } from "../trpc/task-card-action-per-task-command-serializer";
import { sendTaskChatMessageAcrossSessionTransports } from "../trpc/task-chat-message-send-across-session-transports";
import { createWorkUnitRelationAssertionWriteApi } from "../trpc/work-unit-relation-assertion-write-api";
import { applyReferenceRelationModelingChanges } from "../trpc/work-unit-relation-modeling-write-api";
import { createWorkUnitRelationPresentationPreferenceApi } from "../trpc/work-unit-relation-presentation-preference-api";
import {
	createWorkUnitRelationReadApi,
	readLatestNotificationSummaryTextOfTaskCardFromNotificationLifecycleArchive,
} from "../trpc/work-unit-relation-read-api";
import { createWorkspaceApi } from "../trpc/workspace-api";
import { createBackupScheduler } from "../user-intent-backup/service";
import { createCockpitBackfill } from "../user-intent-records/cockpit-backfill";
import {
	type ActiveRuntimeSessionShutdownResult,
	countAcpTaskSessionsInterruptedByRuntimeExit,
	listConversationSessionsInterruptedByRuntimeExit,
	stopActiveTerminalAndAcpRuntimeSessionsForWorkspace,
} from "./active-runtime-session-shutdown";
import { reconcilePendingUserDecisionAnswerDeliveriesForWorkspace } from "./agent-raised-pending-user-decision-answer-delivery-reconciliation";
import { createAgentSessionIdleCompactionScheduler } from "./agent-session-idle-compaction-scheduler";
import { createAgentSessionInactivityReclamationScheduler } from "./agent-session-inactivity-reclamation-scheduler";
import { getRuntimeAssetCacheControl, getWebUiDir, normalizeRequestPath, readAsset } from "./assets";
import { plannedHandoverInterruptionDecision } from "./authorized-unretainable-session-handover";
import { hasBrowserRequestOriginHeaders } from "./browser-request-origin-headers";
import { createCrossProjectTaskWorktreeGitMetadataCache } from "./cross-project-task-worktree-git-metadata-cache";
import { readDeviceActivity } from "./device-activity";
import { createDuplicateProjectConsolidationService } from "./duplicate-project-consolidation";
import { loadHostedSessionOrphanReclamationEligibleAtReaderForWorkspace } from "./hosted-agent-session-orphan-reclamation-deadline-at-runtime-detach";
import { withCompressedHttpResponses } from "./http-response-compression";
import { handleHttpRequest, handleSocketUpgrade } from "./middleware";
import {
	deliverOwnedCommandResultToActiveSession,
	observeOwnedCommandResultSubmission,
	readOwnedCommandResultReadinessTimeoutObservedAtEpochMs,
	reconcileOwnedCommandResultPromptDelivery,
	resumeOwnedCommandResultSession,
} from "./owned-command-result-prompt-delivery";
import { readOwnedCommandWorkspaceState } from "./owned-command-workspace-state";
import {
	createPeerKanbanInstanceIngressServerManager,
	type PeerKanbanInstanceIngressServerManager,
} from "./peer-kanban-instance-ingress-server";
import { forwardTerminalWebSocketUpgradeToOwningPeerKanbanInstance } from "./peer-kanban-instance-terminal-websocket-forwarder";
import { forwardTrpcHttpRequestToOwningPeerKanbanInstanceWhenWorkspaceIdIsQualified } from "./peer-kanban-instance-trpc-request-forwarder";
import {
	startStalePendingTaskMessageInjectionSweepsForRuntimeLifetime,
	sweepStalePendingTaskMessageInjectionsForAllWorkspaces,
} from "./pending-task-message-injection-startup-sweep";
import { createPromptDraftUsageService } from "./prompt-draft-usage-service";
import { createQueuedTaskPromptDeliveryDispatcher } from "./queued-task-prompt-delivery-dispatcher";
import type { RuntimeStateHub } from "./runtime-state-hub";
import { parseWorkspaceMetadataProbeScopeFromRuntimeStateStreamUrl } from "./runtime-state-stream-workspace-metadata-probe-scope-url-parameter";
import { startRuntimeSystemLoadAndRuntimeStatusSampler } from "./runtime-system-load-and-runtime-status-sampler";
import { createSessionColumnAutoflow, resolveColumnSessionSummary } from "./session-column-autoflow";
import { scheduleQueuedTaskPromptDeliverySweepsAfterRuntimeRestart } from "./stale-queued-task-prompt-delivery-startup-sweep";
import { createTaskMainSessionHandoverCoordinator } from "./task-main-session-handover-coordinator";
import {
	enumerateTaskResourceUsageAttributionRoots,
	type TaskResourceUsageAttributionSessionSource,
} from "./task-resource-usage-attribution-root-enumeration";
import { createLiveTaskResourceUsageSnapshotPublisher } from "./task-resource-usage-live-snapshot-publication";
import { createTransportAwareAgentSessionReclamationExecutor } from "./transport-aware-agent-session-reclamation";
import { createTrpcInternalServerErrorDiagnosticLogger } from "./trpc-internal-server-error-diagnostic-logging";
import type { WorkspaceRegistry } from "./workspace-registry";

interface DisposeTrackedWorkspaceResult {
	terminalManager: TerminalSessionManager | null;
	workspacePath: string | null;
}

export interface CreateRuntimeServerDependencies {
	/** 仅由本机入口读取私有选卡文件，不授予写权。 */
	readPrivateTrial?: boolean;
	/** 隔离测试直接注入。 */
	chair?: ChairInstallation;
	/** 隔离实例把对话连接交给运行时托管，随运行时关闭。 */
	chiefConversation?: ConversationConnection;
	cockpitProviders?: CockpitProviders;
	cockpitWriteGrant?: (request: IncomingMessage) => CockpitWriteGrant | undefined;
	workspaceRegistry: WorkspaceRegistry;
	runtimeStateHub: RuntimeStateHub;
	warn: (message: string) => void;
	ensureTerminalManagerForWorkspace: (workspaceId: string, repoPath: string) => Promise<TerminalSessionManager>;
	resolveInteractiveShellCommand: () => { binary: string; args: string[] };
	runCommand: (command: string, cwd: string) => Promise<RuntimeCommandRunResponse>;
	resolveProjectInputPath: (inputPath: string, basePath: string) => string;
	assertPathIsDirectory: (targetPath: string) => Promise<void>;
	hasGitRepository: (path: string) => boolean;
	disposeWorkspace: (
		workspaceId: string,
		options?: {
			stopTerminalSessions?: boolean;
		},
	) => DisposeTrackedWorkspaceResult;
	pickDirectoryPathFromSystemDialog: () => string | null;
	getUpdateStatus: () => RuntimeUpdateStatusResponse;
	runUpdateNow: () => Promise<RuntimeRunUpdateResponse>;
	// agent session PTY host 模式才有：runtime 缺席期间存进 host 的 hook 事件，由这里的 hooks ingest 按序应用。
	agentSessionPtyHostHookSpool?: {
		bindSpooledHookIngestRequestApplier: (
			spooledHookIngestRequestApplier: (spooledHookIngestRequest: unknown) => Promise<RuntimeHookIngestResponse>,
		) => void;
		drainPendingHookSpoolEntriesBeforeDirectHookIngest: (workspaceId: string, taskId: string) => Promise<void>;
		retryRetainedLifecycleEventsAfterAdmissionEvidenceChanges?: (
			workspaceId: string,
			evidenceFingerprint: string,
		) => Promise<void>;
	};
	// runtime 退出类请求（`kanban runtime handover-restart` / `stop --terminate-hosted-agent-sessions`）的执行方：
	// cli.ts 装好 graceful shutdown 之后才能执行，所以这里只给读取函数。缺席或尚未就绪时 procedure 报错。
	readRuntimeExitRequestHandler?: () => RuntimeExitRequestHandler | null;
}

export interface RuntimeExitRequestHandler {
	agentSessionPtyHostModeEnabled: boolean;
	isRuntimeShutdownInProgress: () => boolean;
	// 同步置位「退出已开始」，实际流程延后一拍再跑：先让 tRPC 响应发出去。
	startRuntimeShutdownAfterResponseIsSent: (trigger: RuntimeShutdownTrigger) => void;
}

export interface RuntimeServer {
	url: string;
	stopAllActiveRuntimeSessionsForShutdown: (
		hostedAgentSessionDisposition: HostedAgentSessionDispositionForRuntimeShutdown,
	) => Promise<
		Array<
			ActiveRuntimeSessionShutdownResult & {
				workspaceId: string;
				workspacePath: string | null;
			}
		>
	>;
	// runtime 退出流程的第一步：不再起新工作（会话回收调度、排队 prompt 出队、陈旧清扫），HTTP 停止接受新连接
	// （新到的 hook 走 spool、CLI 写动词进入重启等待）。handover 时以 1012 关闭浏览器连接，web-ui 据此提示「正在热重启」。
	stopAcceptingNewWorkBeforeRuntimeExit: (input: { closeBrowserConnectionsBecauseRuntimeIsRestarting: boolean }) => {
		waitForRuntimeOwnedBackgroundServicesToStopBeforeSessionDetach: () => Promise<void>;
		waitForAlreadyStartedQueuedPromptDispatchAttemptsToSettle: () => Promise<void>;
		stopRemainingQueuedPromptDispatchAttemptsBeforeSessionDetach: () => void;
	};
	countAgentSessionsAffectedByRuntimeExit: () => RuntimeAgentSessionCountsAffectedByRuntimeExit;
	close: () => Promise<void>;
}

function readWorkspaceIdFromRequest(request: IncomingMessage, requestUrl: URL): string | null {
	const headerValue = request.headers["x-kanban-workspace-id"];
	const headerWorkspaceId = Array.isArray(headerValue) ? headerValue[0] : headerValue;
	if (typeof headerWorkspaceId === "string") {
		const normalized = headerWorkspaceId.trim();
		if (normalized) {
			return normalized;
		}
	}
	const queryWorkspaceId = requestUrl.searchParams.get("workspaceId");
	if (typeof queryWorkspaceId === "string") {
		const normalized = queryWorkspaceId.trim();
		if (normalized) {
			return normalized;
		}
	}
	return null;
}

export async function createRuntimeServer(deps: CreateRuntimeServerDependencies): Promise<RuntimeServer> {
	const webUiDir = getWebUiDir();
	// R1：本机无口令模式下的每启动独立 HttpOnly SameSite=Strict 浏览器会话 Cookie，随 index.html 与
	// /api/runtime/ws 下发；远程口令模式下则强制要求经口令验证签发的 kanban_session Cookie。
	const localBrowserUiSessionToken = randomBytes(32).toString("hex");
	const localBrowserUiSessionCookieName = "kanban_local_ui_session";
	const buildLocalBrowserUiSessionSetCookieHeader = (isTls: boolean): string =>
		[
			`${localBrowserUiSessionCookieName}=${localBrowserUiSessionToken}`,
			"HttpOnly",
			"SameSite=Strict",
			"Path=/",
			...(isTls ? ["Secure"] : []),
		].join("; ");
	const hasValidLocalBrowserUiSessionCookie = (cookieHeader: string | undefined): boolean => {
		if (!cookieHeader) {
			return false;
		}
		for (const part of cookieHeader.split(";")) {
			const trimmed = part.trim();
			const eqIdx = trimmed.indexOf("=");
			if (eqIdx <= 0) {
				continue;
			}
			const name = trimmed.slice(0, eqIdx).trim();
			if (name !== localBrowserUiSessionCookieName) {
				continue;
			}
			const value = trimmed.slice(eqIdx + 1).trim();
			const expectedBuf = Buffer.from(localBrowserUiSessionToken, "utf8");
			const actualBuf = Buffer.from(value, "utf8");
			if (expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf)) {
				return true;
			}
		}
		return false;
	};
	const isTrustedBrowserOriginForQuotaControlPlane = (req: IncomingMessage): boolean => {
		const rawOrigin =
			typeof req.headers.origin === "string" && req.headers.origin.trim().length > 0
				? req.headers.origin.trim()
				: typeof req.headers.referer === "string" && req.headers.referer.trim().length > 0
					? req.headers.referer.trim()
					: null;
		if (!rawOrigin || rawOrigin.toLowerCase() === "null") {
			return false;
		}
		try {
			const parsed = new URL(rawOrigin);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				return false;
			}
			const host = parsed.hostname.toLowerCase();
			if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
				return true;
			}
			const runtimeOrigin = new URL(getKanbanRuntimeOrigin());
			if (parsed.origin === runtimeOrigin.origin) {
				return true;
			}
			return getKanbanAdditionalTrustedBrowserOrigins().some((entry) => entry.browserOrigin === parsed.origin);
		} catch {
			return false;
		}
	};
	let postDeployVerificationRecovery: ReturnType<typeof startPostDeployVerificationRecovery> | undefined;
	let verificationExecutionRecoveryLifecycle: ReturnType<typeof startVerificationExecutionRecoveryLifecycle> | null =
		null;
	// ACP 的接受证据由所属服务持有；启动补证也必须读实际 transport。
	const acpTaskSessionServiceByWorkspaceId = new Map<string, AcpTaskSessionService>();

	try {
		await readFile(join(webUiDir, "index.html"));
	} catch {
		throw new Error("Could not find web UI assets. Run `npm run build` to generate and package the web UI.");
	}

	// 启动清扫：上一次 runtime 生命周期里没落定的程序化投递，其收敛完全依赖已经消失的内存态，
	// 不清扫就会永远停在 pending。只清扫**超期**的那些——账本是全机共享的，同机并存的另一个实例
	// 此刻可能正有在途投递，全扫会把它们判成不可纠正的假失败（见清扫模块头注）。
	// 不 await 阻塞启动——清扫是纠偏动作，不是服务可用性的前置条件。启动之后仍按超期判据持续清扫：
	// runtime 活着期间也会冒出没人收敛的 pending（见清扫模块头注）。
	const stopOutboundMessageChecks = startOutboundMessageChecks();
	const stalePendingTaskMessageInjectionSweepsForRuntimeLifetime =
		startStalePendingTaskMessageInjectionSweepsForRuntimeLifetime({
			sweepAllWorkspacesOnce: () =>
				sweepStalePendingTaskMessageInjectionsForAllWorkspaces({
					getSummary: (workspaceId, conversationSessionId) =>
						acpTaskSessionServiceByWorkspaceId.get(workspaceId)?.getSummary(conversationSessionId) ??
						deps.workspaceRegistry
							.getTerminalManagerForWorkspace(workspaceId)
							?.getSummary(conversationSessionId) ??
						null,
					onAutomaticFailureContinuationDeliveryObserved: (workspaceId, conversationSessionId, ...observation) =>
						deps.workspaceRegistry
							.getTerminalManagerForWorkspace(workspaceId)
							?.reconcileHistoricalAutomaticFailureContinuationDelivery(conversationSessionId, ...observation),
				}),
		});

	const stopObservingPendingUserDecisionAnswerDeliveryChanges = observePendingUserDecisionAnswerDeliveryStateChanges(
		(_workspaceId, records) => {
			for (const record of records) {
				if (record.answerHandledConfirmation || record.answerDeliveryState === "delivered") continue;
				const next =
					record.answerDeliveryReconciliation?.nextReconciliationAt ??
					record.answerDeliveryAttempts?.at(-1)?.nextReconciliationAt;
				if (typeof next === "number") stalePendingTaskMessageInjectionSweepsForRuntimeLifetime.requestSweepAt(next);
			}
		},
	);

	// 本实例的活性心跳。必须在任何启动清扫**之前**起：清扫要按「归属实例此刻还活不活着」判定该不该
	// 收拾一条记录，而同刻启动的另一个实例读到的心跳目录里必须已经有我——否则它会在那一拍里把我
	// 刚接手的东西当成上一次生命周期的残骸。
	//
	// await 它（不像下面的清扫那样放飞）：它很便宜（一次 mkdir + 一次 writeFile），而「先写下自己
	// 再开始服务」正是这套判据的前提。
	const runtimeProcessInstanceHeartbeat = await startRuntimeProcessInstanceHeartbeat();

	// 工作单元间关系账本：注册后本进程每一次 board 写入先过账本（dd2db 1a）。账本打不开时 board 只读。
	const activatedInterWorkUnitRelationLedgerLiveCapture =
		await activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture();
	const readVerificationBoard = createVerificationBoardReader(
		activatedInterWorkUnitRelationLedgerLiveCapture.ledgerClient,
	);
	if (process.platform !== "win32") {
		try {
			process.env.KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH = ensureRuntimeBoundKanbanCliExecutable({
				commandParts: resolveKanbanCommandParts(),
				executableStorageDirectoryPath: join(getRuntimeHomePath(), "runtime-bound-cli-executables"),
			});
		} catch (error) {
			deps.warn(
				`运行时绑定 CLI 入口暂不可用，保留完整启动前缀：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	const resolveWorkspaceScopeFromRequest = async (
		request: IncomingMessage,
		requestUrl: URL,
	): Promise<{
		requestedWorkspaceId: string | null;
		workspaceScope: RuntimeTrpcWorkspaceScope | null;
	}> => {
		const requestedWorkspaceId = readWorkspaceIdFromRequest(request, requestUrl);
		if (!requestedWorkspaceId) {
			return {
				requestedWorkspaceId: null,
				workspaceScope: null,
			};
		}
		// 带实例限定的项目 ID 属于别的实例：绝不进入本机 scope 解析（以 workspaceId 拼路径的断言会抛错），
		// 也不会被当成同名的本机项目。走到这里说明请求没有被聚合转发接走，按未知项目处理。
		if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(requestedWorkspaceId)) {
			return { requestedWorkspaceId, workspaceScope: null };
		}
		const requestedWorkspaceContext = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(requestedWorkspaceId);
		if (!requestedWorkspaceContext) {
			return {
				requestedWorkspaceId,
				workspaceScope: null,
			};
		}
		return {
			requestedWorkspaceId,
			workspaceScope: {
				workspaceId: requestedWorkspaceContext.workspaceId,
				workspacePath: requestedWorkspaceContext.repoPath,
			},
		};
	};

	const getScopedTerminalManager = async (scope: RuntimeTrpcWorkspaceScope): Promise<TerminalSessionManager> =>
		await deps.ensureTerminalManagerForWorkspace(scope.workspaceId, scope.workspacePath);
	const promptDraftUsageService = createPromptDraftUsageService({ warn: deps.warn });
	const dailyWorkProgressStatisticsService = createDailyWorkProgressStatisticsService({
		readCostRecorderRuntimeIdentity: () => ({
			runtimeProcessInstanceId: runtimeProcessInstanceHeartbeat.runtimeProcessInstanceId,
			runtimeOrigin: getKanbanRuntimeOrigin(),
		}),
		storageFilePath: join(
			getRuntimeHomePath(),
			"daily-work-progress-statistics",
			"confirmed-work-progress-statistics.json",
		),
		collect: createDailyWorkProgressStatisticsCollector(),
		onUpdated: (revision) => deps.runtimeStateHub.broadcastDailyWorkProgressStatisticsUpdated?.(revision),
		onTokenUsageUpdated: (tokenUsageRevision) =>
			deps.runtimeStateHub.broadcastDailyWorkProgressStatisticsUpdated?.(tokenUsageRevision, ["token_usage"]),
		warn: deps.warn,
	});
	// 跨设备同步：定时把各已登记项目的本机 base ff-only 追到主线远端（见 src/cross-device-sync/）。
	const crossDevicePeriodicRefreshService = createCrossDevicePeriodicRefreshService({
		listRepositories: () => listWorkspaceIndexEntries(),
		readDeployedOid: readCurrentDeployedSourceCommitOfWorkspace,
		checkDependencies: maintainDeployedRepository,
		checkConfiguration: async (repo, workspaceId, groupIds) => {
			const state = await refreshConfiguration(repo, workspaceId, groupIds);
			return state
				? [state.coordination, state.autoDeploy]
						.filter((item) => item.gap || item.status === "unreachable")
						.map((item) => item.reason)
						.join("；") || null
				: null;
		},
		dispatchDeployFollowTask: createKanbanCliDeployFollowTaskDispatcher(),
		warn: deps.warn,
	});
	const monitorOverride = process.env.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_STORAGE_ROOT?.trim();
	const claudeAccountUsageMonitorStorageRoot =
		monitorOverride ||
		join(
			resolveSubscriptionQuotaControlPlaneRootPath(),
			"claude-account-usage-monitor",
			createHash("sha256").update(getRuntimeHomePath()).digest("hex").slice(0, 16),
		);
	const claudeAccountUsageMonitorService = createClaudeAccountUsageMonitorService({
		checkPeerActivity: checkPeerClaudeActivity,
		previousDatabasePath: monitorOverride
			? undefined
			: join(getRuntimeHomePath(), "claude-account-usage-monitor", "monitor-v1.sqlite3"),
		storageDatabasePath: join(claudeAccountUsageMonitorStorageRoot, "monitor-v1.sqlite3"),
		probeWorkingDirectoryPath: join(claudeAccountUsageMonitorStorageRoot, "probe-cwd"),
		listKanbanSessionSummaries: () =>
			Array.from(
				new Set([
					...deps.workspaceRegistry.listManagedWorkspaces().map(({ workspaceId }) => workspaceId),
					...acpTaskSessionServiceByWorkspaceId.keys(),
				]),
			).flatMap((workspaceId) =>
				listProjectRuntimeSessionSummaries(workspaceId).map((summary) => ({ workspaceId, summary })),
			),
		onSnapshotUpdated: () => deps.runtimeStateHub.broadcastClaudeAccountUsageMonitorUpdated?.(),
		warn: deps.warn,
	});
	const unregisterClaudeAccountUsageMonitorSessionSummaryObserver =
		deps.runtimeStateHub.registerTaskSessionSummaryObserver?.((workspaceId, summary) => {
			claudeAccountUsageMonitorService.observeKanbanSessionSummaries([{ workspaceId, summary }]);
		});
	const visualizationContent = new PeerVisualizationContent();
	const stopTopicUpdates = startTopicUpdates();
	const stopObservingVisualizationAccess = onPeerKanbanInstanceAccessTokenRejected((instanceId) => {
		visualizationContent.forget(instanceId);
		void purgeTopicPeer(instanceId).catch(() => deps.warn("无法清除话题缓存"));
	});
	const taskVisualizationArtifactApi = new TaskVisualizationArtifactService({
		resolveWorkspaceScope: async (workspaceId) => {
			const workspace = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId);
			return workspace ? { workspaceId, workspacePath: workspace.repoPath } : null;
		},
		assertTaskMayPublish: async (scope, taskId) => {
			const board = await loadWorkspaceBoardById(scope.workspaceId);
			const column = board.columns.find((entry) => entry.cards.some((card) => card.id === taskId));
			if (!column) throw new TRPCError({ code: "NOT_FOUND", message: "任务不存在，只允许读取已有可视化。" });
			if (column.id === "trash")
				throw new TRPCError({ code: "FORBIDDEN", message: "任务已结束，只允许读取已有可视化。" });
		},
		resolveTaskTitle: async (scope, taskId) => {
			const board = await loadWorkspaceBoardById(scope.workspaceId);
			return board.columns.flatMap((column) => column.cards).find((card) => card.id === taskId)?.title ?? null;
		},
		onArtifactsUpdated: (workspaceId, taskId) =>
			deps.runtimeStateHub.broadcastTaskVisualizationArtifactsUpdated?.(workspaceId, taskId),
		warn: deps.warn,
	});
	deps.runtimeStateHub.attachTaskVisualizationArtifactService?.(taskVisualizationArtifactApi);
	const fileExchangeApi = new FileExchangeService({
		resolveWorkspaceById: async (workspaceId) => {
			const workspace = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId);
			return workspace ? { workspaceId, workspacePath: workspace.repoPath } : null;
		},
		resolveTaskSnapshot: async ({ workspaceId, taskId }) => {
			const board = await loadWorkspaceBoardById(workspaceId);
			for (const column of board.columns) {
				const card = column.cards.find((entry) => entry.id === taskId);
				if (card) {
					const ownershipBlock = resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card);
					return {
						workspaceId,
						taskId: card.id,
						columnId: column.id,
						createdAtEpochMs: card.createdAt,
						peerOwnershipTransferBlockReason: ownershipBlock?.message ?? null,
					};
				}
			}
			return null;
		},
		resolveLocalInstanceIdentity: async () => {
			const identity = await readPersistentKanbanInstanceIdentityIfAlreadyCreated().catch(() => null);
			return {
				instanceId: identity?.persistentKanbanInstanceId ?? null,
				displayName: identity?.displayName ?? null,
			};
		},
	});
	deps.runtimeStateHub.registerAgentConversationInputAcceptedListener?.(
		({ workspaceId, summary, submittedPromptText }) => {
			void reconcilePendingUserDecisionAnswerDeliveriesForWorkspace({
				workspaceId,
				taskId: summary.taskId,
				getSummary: (id) =>
					deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId)?.getSummary(id) ?? null,
			}).catch((error) => deps.warn(String(error)));
			promptDraftUsageService.notifyUserPromptSubmitted({
				workspaceId,
				taskId: summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId,
				submittedAtEpochMs: summary.agentConversationPromptSubmissionAcceptance?.confirmedAtMs ?? Date.now(),
				submittedPromptText,
				currentIdentity: summary.agentNativeConversationSessionIdentity,
				sourceAgentId: summary.agentId ?? undefined,
			});
		},
	);

	// exploration thread graph（B.2）。
	//
	// 维护触发器是**整个运行时一个单例**：防抖窗口与单飞账本都挂在它身上，每次请求重建等于四道闸
	// 全部失效——而漏掉单飞闸的代价是同一个 exploration 并发 fork 两个分身，重型会话上一次 ≈ $4.5。
	// 图只对终端 agent 有意义（v1 只有 claude 的 fork 语义已核实），所以会话清单只取终端管理器的。
	// 触发器与 exploratoryApi 互为依赖：api 的手动维护要调触发器，触发器转投 finding_candidate 又要调
	// api 的 ingest。用 late binding 打破——触发器先建好，ingest 出口在 api 工厂就位后再绑上。
	// 绑定前触发的作业只是不转投标注（标注仍在图上，下一次作业会用同样的确定性 id 补投）。
	let relayFindingCandidatesThroughExploratoryApi:
		| ((workspaceId: string, requests: RuntimeIngestExploratoryFindingCandidateRequest[]) => Promise<void>)
		| null = null;
	const explorationThreadGraphMaintenanceTrigger = createExplorationThreadGraphMaintenanceTrigger({
		relayFindingCandidates: async (workspaceId, requests) => {
			await relayFindingCandidatesThroughExploratoryApi?.(workspaceId, requests);
		},
		listWorkspaceSessionSummaries: async (workspaceId) => {
			const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
			if (workspacePath === null) {
				return [];
			}
			const manager = await deps.ensureTerminalManagerForWorkspace(workspaceId, workspacePath);
			return manager.listSummaries();
		},
		onExplorationThreadGraphUpdated: (workspaceId, explorationId, view) => {
			deps.runtimeStateHub.broadcastExplorationThreadGraphUpdated(workspaceId, explorationId, view);
		},
	});
	// 读图专用的 turn 源，与触发器内部那两个各自独立：它服务的是「打开面板看图」，末 turn 可能正在
	// 进行中，必须保持 treatFinalTurnAsCompleted 的默认 false。实例长活是为了复用增量读偏移——
	// 每次请求新建会让每次看图都从头重读整份 transcript。
	const explorationThreadGraphReadOnlyTurnSource = new ClaudeCodeTranscriptCompletedTurnSource();
	// ACP（omp 等）会话按 workspace 作用域持有。
	// 关服 / 重置时也要遍历「只跑过 ACP 会话」的 workspace，
	// 它们未必在 workspaceRegistry 中出现过。
	const acpWorkspacePathByWorkspaceId = new Map<string, string>();
	const getScopedAcpTaskSessionService = async (scope: RuntimeTrpcWorkspaceScope): Promise<AcpTaskSessionService> => {
		let service = acpTaskSessionServiceByWorkspaceId.get(scope.workspaceId);
		if (!service) {
			const taskExecutionFenceRegistry = await ensureWorkspaceTaskExecutionFenceRegistryInitializedFromBoard(
				scope.workspaceId,
				() => loadWorkspaceBoardById(scope.workspaceId),
			);
			// 跨 await 之后再查一次：并发请求可能已经建好了。
			service = acpTaskSessionServiceByWorkspaceId.get(scope.workspaceId);
			if (service) return service;
			service = createAcpTaskSessionService({
				workspaceId: scope.workspaceId,
				workspaceRepositoryPath: scope.workspacePath,
			});
			service.setTaskExecutionFenceReader((workspaceTaskId) =>
				taskExecutionFenceRegistry.readTaskExecutionFence(workspaceTaskId),
			);
			service.setUserPromptSubmittedListener((taskId, text) => {
				const summary = service?.getSummary(taskId);
				if (summary)
					void reconcilePendingUserDecisionAnswerDeliveriesForWorkspace({
						workspaceId: scope.workspaceId,
						taskId,
						getSummary: (id) => (id === taskId ? summary : null),
					}).catch((error) => deps.warn(String(error)));
				promptDraftUsageService.notifyUserPromptSubmitted({
					workspaceId: scope.workspaceId,
					taskId: summary?.taskConversationSessionMetadata?.workspaceTaskId ?? taskId,
					submittedAtEpochMs: Date.now(),
					submittedPromptText: text,
					sourceAgentId: summary?.agentId ?? "omp",
					currentIdentity: summary?.agentNativeConversationSessionIdentity,
				});
			});
			// 并发问卷增减时回合归属可保持不变，单靠摘要订阅不足以刷新驾驶舱。
			service.onMessage((_taskId, message) => {
				if (message.meta?.source === "codex_app_server" && message.meta.userDecision?.questions)
					cockpit.invalidate();
			});
			acpTaskSessionServiceByWorkspaceId.set(scope.workspaceId, service);
			acpWorkspacePathByWorkspaceId.set(scope.workspaceId, scope.workspacePath);
			deps.runtimeStateHub.trackAcpTaskSessionService(scope.workspaceId, scope.workspacePath, service);
		}
		return service;
	};
	const disposeAcpTaskSessionService = (workspaceId: string): void => {
		const service = acpTaskSessionServiceByWorkspaceId.get(workspaceId);
		if (!service) {
			return;
		}
		acpTaskSessionServiceByWorkspaceId.delete(workspaceId);
		acpWorkspacePathByWorkspaceId.delete(workspaceId);
		service.disposeAllTaskSessions();
	};
	const listProjectRuntimeSessionSummaries = (workspaceId: string): RuntimeTaskSessionSummary[] => {
		const summariesByTaskId = new Map<string, RuntimeTaskSessionSummary>();
		const terminalManager = deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId);
		for (const summary of terminalManager?.listSummaries() ?? []) {
			summariesByTaskId.set(summary.taskId, summary);
		}
		const acpTaskSessionService = acpTaskSessionServiceByWorkspaceId.get(workspaceId);
		for (const summary of acpTaskSessionService?.listSummaries() ?? []) {
			summariesByTaskId.set(summary.taskId, summary);
		}
		return Array.from(summariesByTaskId.values());
	};
	// 派出工作的监控：规则循环与通知，随运行时启动，不依赖浏览器，也不活在任何 agent 会话里。
	let authenticateChair: Awaited<ReturnType<typeof installChair>> | undefined;
	let trial: Trial | undefined;
	let trialClose: Promise<void> | undefined;
	const cockpitBackfill = createCockpitBackfill(deps.warn);
	const backupScheduler = createBackupScheduler(deps.warn);
	const managedQuestion = async (workspaceId: string, taskId: string) =>
		(await authenticateChair?.isManaged(workspaceId, taskId)) ?? false;
	// 只解析已登记的项目。未打开的项目先恢复本机摘要，真正唤醒仍由原队列负责。
	const resolveReplyTarget = async (owner: QuestionOwner, final = false) => {
		const { workspaceId, taskId, sessionId } = owner;
		const path =
			deps.workspaceRegistry.getWorkspacePathById(workspaceId) ??
			(await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId))?.repoPath;
		if (!path) throw new Error("提问项目暂不可读");
		const summary = () => listProjectRuntimeSessionSummaries(workspaceId).find((s) => s.taskId === sessionId);
		if (!final && !summary()) await deps.ensureTerminalManagerForWorkspace(workspaceId, path);
		const current = summary();
		if (!current || (await managedQuestion(workspaceId, taskId))) return null;
		try {
			await verifyQuestionOwner(owner, path, current, !final);
			return path;
		} catch (error) {
			if (
				(error instanceof TRPCError && error.code === "FORBIDDEN") ||
				isTaskConversationSessionExecutionProhibitedError(error)
			)
				return null;
			throw error;
		}
	};
	const cockpit = createCockpitService(
		(target) =>
			collectItems(
				listProjectRuntimeSessionSummaries,
				deps.cockpitProviders,
				target,
				managedQuestion,
				(workspaceId, sessionId) =>
					acpTaskSessionServiceByWorkspaceId.get(workspaceId)?.listPendingCodexQuestions(sessionId) ?? [],
			),
		async (workspaceId, input, submission) => {
			const scope = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId);
			if (!scope) throw new Error("项目不可用");
			return runtimeApi.answerAgentRaisedPendingUserDecision(
				{ workspaceId: scope.workspaceId, workspacePath: scope.repoPath },
				input,
				submission,
			);
		},
		deps.cockpitProviders,
		cockpitBackfill.request,
		async (owner, message, nativeReturnRecordId) => {
			const workspacePath = await resolveReplyTarget(owner);
			if (!workspacePath) return false;
			const latest = () =>
				listProjectRuntimeSessionSummaries(owner.workspaceId).find((s) => s.taskId === owner.sessionId);
			if (
				nativeReturnRecordId &&
				!(await prepareNativeReturn(owner, nativeReturnRecordId, latest, async () => {
					const manager = deps.workspaceRegistry.getTerminalManagerForWorkspace(owner.workspaceId);
					return (
						!!manager &&
						isAgentUserQuestionSelectorDismissedAndTerminalInputBoxVisible(
							await manager.dismissAgentUserQuestionSelectorBeforeProgrammaticAnswerDelivery(owner.sessionId),
						)
					);
				}).catch(() => false))
			)
				return false;
			const result = await runtimeApi.enqueueAgentIdleGatedProgrammaticTaskChatMessage(
				{ workspaceId: owner.workspaceId, workspacePath },
				message,
				{
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					messageInitiator: "cockpit_reply",
				},
			);
			return result.ok;
		},
	);
	const recentAnswerStates = new Map<string, string>();
	let recoveredCockpitAnswers: Promise<void> | undefined;
	const stopCockpitObserver = observePendingUserDecisionAnswerDeliveryStateChanges((_workspaceId, records) => {
		for (const record of records) {
			const id = record.cockpitAnswer?.receipt.recordId;
			if (!id) continue;
			const fingerprint = JSON.stringify([
				record.answer?.answerSource,
				record.answerDeliveryState,
				record.updatedAt,
			]);
			if (recentAnswerStates.get(id) === fingerprint) continue;
			try {
				refreshArchivedReceipt(record);
				cockpitBackfill.request();
				recentAnswerStates.set(id, fingerprint);
			} catch {
				deps.warn("驾驶舱回执暂不可更新");
			}
		}
		cockpit.invalidate();
	});
	// 卡片生命周期、普通自动落位与原生纠偏必须共用同一按卡队列。
	const taskCardActionPerTaskCommandSerializer =
		deps.runtimeStateHub.taskCardActionSerializer ?? createTaskCardActionPerTaskCommandSerializer();
	const columnAutoflow = createSessionColumnAutoflow({
		serializer: taskCardActionPerTaskCommandSerializer,
		live: (workspaceId, id) =>
			resolveColumnSessionSummary(
				id,
				acpTaskSessionServiceByWorkspaceId.get(workspaceId),
				deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId),
			),
		broadcast: async (workspaceId, repoPath) => {
			await deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated(workspaceId, repoPath);
			await deps.runtimeStateHub.broadcastRuntimeProjectsUpdated(null);
		},
		warn: deps.warn,
	});
	const stopColumnObserver = deps.runtimeStateHub.registerTaskSessionSummaryObserver?.(columnAutoflow.observe);
	const stopColumnLifecycleObserver = deps.runtimeStateHub.registerWorkspaceSessionLifecycleObserver?.(columnAutoflow);
	let columnShutdown: Promise<void> | undefined;
	function stopColumnAutoflow() {
		stopColumnObserver?.();
		stopColumnLifecycleObserver?.();
		columnShutdown ??= columnAutoflow.stop();
		return columnShutdown;
	}
	const reviewStates = new Map<string, string>();
	const stopReviewObserver = deps.runtimeStateHub.registerTaskSessionSummaryObserver?.((workspaceId, summary) => {
		const observed = trial?.installation.trial?.task;
		if (
			observed?.workspaceId === workspaceId &&
			(summary.taskId === observed.taskId ||
				summary.taskConversationSessionMetadata?.workspaceTaskId === observed.taskId)
		)
			trial?.wake();
		const key = JSON.stringify([workspaceId, summary.taskId]);
		const fingerprint = JSON.stringify(resolveSessionFacets(summary));
		if (reviewStates.get(key) !== fingerprint) {
			reviewStates.set(key, fingerprint);
			cockpit.invalidate();
		}
	});
	const dispatchedWorkMonitoringService = createDispatchedWorkMonitoringService({
		observeDeployFollow: crossDevicePeriodicRefreshService.observeDeployFollow,
		onItemsChanged: () => {
			cockpit.invalidate();
			trial?.wake();
		},
		listLiveSessionSummaries: listProjectRuntimeSessionSummaries,
		enqueue: async ({ workspaceId, createdAt, ...message }) => {
			const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
			if (!workspacePath) throw new Error("创建方项目不可用");
			const result = await runtimeApi.enqueueAgentIdleGatedProgrammaticTaskChatMessage(
				{ workspaceId, workspacePath },
				{ ...message, expectedTaskCreatedAt: createdAt },
				{
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					messageInitiator: "runtime",
				},
			);
			if (!result.ok) throw new Error("创建方通知未确认入队");
		},
		readHistory: (scope, input) =>
			runtimeApi.getTaskConversationHistoryPage(scope, input, { skipHistoryCacheWriteThrough: true }),
		readGit: (scope, taskIds) => createWorkspaceControlApi().loadTaskWorkspaceGitStatuses(scope, { taskIds }),
		getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
		listPublicationConfirmationsAwaitingClick: (workspaceId) =>
			deps.workspaceRegistry.publicMainConfirmations?.list(workspaceId) ?? [],
		onSubscriptionsRemoved: (recipients) => {
			for (const recipient of recipients) {
				queuedTaskPromptDeliveryDispatcher.requestDispatchAttempt(
					recipient.workspaceId,
					recipient.conversationSessionId,
				);
			}
		},
		warn: deps.warn,
	});
	let resources: RuntimeSystemLoadAndRuntimeStatusSnapshot | null = null;
	let stopSystemLoadAndRuntimeStatusSampler: (() => void) | undefined;
	// 「停止生成响应后固定宽限期」回收调度器。放在这里是因为三种 transport 的服务持有者都在本作用域：
	// listProjectRuntimeSessionSummaries 已经把三条 summary 流合并成一个查询面，正是陈旧定时器防护
	// 需要的「当前这个 task 的 summary 到底长什么样」。
	//
	// 回收是**真实生效**的：到期会真的终止进程 / 连接 / SDK 会话。安全性由三重防护保证——agent 回合
	// 永不计时、动手前双重比对（活体 id + 回合序号）、只回收 liveness==="live" 的会话；且回收只终止
	// 运行时，worktree / 未提交改动 / 提交 / 消息历史一律不动。
	const findRuntimeSessionSummary = (workspaceId: string, taskId: string): RuntimeTaskSessionSummary | null =>
		listProjectRuntimeSessionSummaries(workspaceId).find((summary) => summary.taskId === taskId) ?? null;
	const latestIdleCompactionCandidateContextByKey = new Map<
		string,
		{
			taskTitle: string | null;
			cardContext: {
				column: string | null;
				isShelved: boolean;
				isStopped: boolean;
				isPeerTransferBlocked: boolean;
				hasActiveMainSessionHandover: boolean;
				hasQueuedPromptDelivery: boolean;
				hasBackgroundAgentExecutionRequiringRetention: boolean;
			};
			reclamationEligibleAtEpochMs: number | null;
		}
	>();
	const idleCompactionConversationSessionStopStore = createTaskConversationSessionOperationStore();
	const buildFreshIdleCompactionCandidateForSession = async (
		workspaceId: string,
		summary: RuntimeTaskSessionSummary,
		preloaded?: {
			forReflection?: boolean;
			board?: Awaited<ReturnType<typeof loadWorkspaceBoardById>> | null;
			queuedSnapshotRead?: Awaited<
				ReturnType<typeof readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus>
			> | null;
			explicitStopSessionIds?: ReadonlySet<string> | null;
			liveReclamationEligibleAtByTaskId?: Map<string, number>;
		},
	) => {
		const board =
			preloaded?.board !== undefined ? preloaded.board : await loadWorkspaceBoardById(workspaceId).catch(() => null);
		const queuedSnapshotRead =
			preloaded?.queuedSnapshotRead !== undefined
				? preloaded.queuedSnapshotRead
				: await readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus(workspaceId).catch(() => null);
		let explicitStopSessionIds: ReadonlySet<string> | null = preloaded?.explicitStopSessionIds ?? null;
		if (preloaded?.explicitStopSessionIds === undefined) {
			const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
			explicitStopSessionIds = workspacePath
				? await idleCompactionConversationSessionStopStore
						.read({ workspaceId, workspacePath })
						.then((doc) => new Set(doc.explicitlyStoppedSessionIds))
						.catch(() => null)
				: null;
		}
		let reclamationEligibleAtEpochMs: number | null = null;
		if (preloaded?.liveReclamationEligibleAtByTaskId) {
			reclamationEligibleAtEpochMs = preloaded.liveReclamationEligibleAtByTaskId.get(summary.taskId) ?? null;
		} else {
			const reclamationRecords = await readAgentSessionReclamationDeadlineRecords(workspaceId).catch(() => []);
			for (const record of reclamationRecords) {
				if (
					record.taskId === summary.taskId &&
					record.retentionAnchorKind === "agent_response_generation_stopped" &&
					isLiveAgentSessionReclamationState(record.reclamationState) &&
					record.reclamationEligibleAt !== null
				) {
					reclamationEligibleAtEpochMs = record.reclamationEligibleAt;
					break;
				}
			}
		}
		let hostColumnId: string | null = null;
		let card: NonNullable<typeof board>["columns"][number]["cards"][number] | null = null;
		if (board) {
			for (const column of board.columns) {
				const matched = column.cards.find(
					(candidateCard) => (candidateCard.mainTaskConversationSessionId ?? candidateCard.id) === summary.taskId,
				);
				if (matched) {
					hostColumnId = column.id;
					card = matched;
					break;
				}
			}
		}
		// 严格 fail-closed：队列文件损坏/不可读、显式 Stop（正式标记或程序化观察）或后台工作读取失败时一律阻拦。
		const hasQueuedPromptDelivery =
			queuedSnapshotRead === null || queuedSnapshotRead.filePresentButUnreadable
				? true
				: getTaskEntries(queuedSnapshotRead.snapshot, summary.taskId).some((entry) =>
						isNonTerminalQueuedTaskPromptDeliveryState(entry.deliveryState),
					);
		const hasFormalExplicitStop =
			explicitStopSessionIds === null
				? true
				: explicitStopSessionIds.has(summary.taskId) || (card !== null && explicitStopSessionIds.has(card.id));
		const isStopped =
			hasFormalExplicitStop ||
			(await hasExplicitUserStopObservationForSession({
				workspaceId,
				summary,
			}).catch(() => true));
		const hasBackgroundAgentExecutionRequiringRetention =
			await hasSessionOwnedBackgroundAgentExecutionRequiringRetention({
				workspaceId,
				taskId: summary.taskId,
			}).catch(() => true);
		const cardContext = {
			column: hostColumnId,
			isShelved: card ? isTaskCardShelved(card) : false,
			isStopped,
			isPeerTransferBlocked: card
				? resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card) !== null
				: false,
			hasActiveMainSessionHandover: card ? isTaskMainSessionHandoverSuspendingAutomaticActions(card) : false,
			hasQueuedPromptDelivery,
			hasBackgroundAgentExecutionRequiringRetention,
		};
		const taskTitle = card?.title?.trim() || null;
		if (!preloaded?.forReflection)
			latestIdleCompactionCandidateContextByKey.set(`${workspaceId}:${summary.taskId}`, {
				taskTitle,
				cardContext,
				reclamationEligibleAtEpochMs,
			});
		return {
			workspaceId,
			taskId: summary.taskId,
			taskTitle,
			cardId: card?.id ?? null,
			createdAt: card?.createdAt ?? null,
			summary,
			cardContext,
			reclamationEligibleAtEpochMs,
		};
	};
	const liveReclamationDeadlines = async (workspaceId: string) => {
		const deadlines = new Map<string, number>();
		for (const record of await readAgentSessionReclamationDeadlineRecords(workspaceId)) {
			if (
				record.retentionAnchorKind === "agent_response_generation_stopped" &&
				isLiveAgentSessionReclamationState(record.reclamationState) &&
				record.reclamationEligibleAt !== null
			)
				deadlines.set(record.taskId, record.reclamationEligibleAt);
		}
		return deadlines;
	};
	const reflection = new ReflectionService({
		deadlines: liveReclamationDeadlines,
		list: listProjectRuntimeSessionSummaries,
		current: findRuntimeSessionSummary,
		inspect: (workspaceId, summary) =>
			buildFreshIdleCompactionCandidateForSession(workspaceId, summary, { forReflection: true }),
		provider: codexReflectionProvider(findRuntimeSessionSummary),
	});
	const agentSessionIdleCompactionScheduler = createAgentSessionIdleCompactionScheduler({
		listCandidateSessions: async () => {
			const candidates = [];
			for (const { workspaceId } of deps.workspaceRegistry.listManagedWorkspaces()) {
				// 先按内存轻量条件过滤（仅活体、支持 harness、主会话、review 用户回合），避免每分钟对历史会话触发 N×M 磁盘读取。
				const eligibleSummaries = listProjectRuntimeSessionSummaries(workspaceId).filter((summary) => {
					if (!summary.agentId || !IDLE_CONTEXT_COMPACTION_HARNESS_CAPABILITIES[summary.agentId].supported) {
						return false;
					}
					if ((summary.taskConversationSessionMetadata?.taskConversationSessionRole ?? "main") !== "main") {
						return false;
					}
					const facets = resolveSessionFacets(summary);
					return facets.liveness === "live" && facets.turnOwner === "user" && facets.userTurnKind === "review";
				});
				if (eligibleSummaries.length === 0) continue;
				const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
				const [board, queuedSnapshotRead, reclamationRecords, explicitStopSessionIds] = await Promise.all([
					loadWorkspaceBoardById(workspaceId).catch(() => null),
					readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus(workspaceId).catch(() => null),
					readAgentSessionReclamationDeadlineRecords(workspaceId).catch(() => []),
					workspacePath
						? idleCompactionConversationSessionStopStore
								.read({ workspaceId, workspacePath })
								.then((doc) => new Set(doc.explicitlyStoppedSessionIds))
								.catch(() => null)
						: Promise.resolve(null),
				]);
				const liveReclamationEligibleAtByTaskId = new Map<string, number>();
				for (const record of reclamationRecords) {
					if (
						record.retentionAnchorKind === "agent_response_generation_stopped" &&
						isLiveAgentSessionReclamationState(record.reclamationState) &&
						record.reclamationEligibleAt !== null
					) {
						liveReclamationEligibleAtByTaskId.set(record.taskId, record.reclamationEligibleAt);
					}
				}
				for (const summary of eligibleSummaries) {
					candidates.push(
						await buildFreshIdleCompactionCandidateForSession(workspaceId, summary, {
							board,
							queuedSnapshotRead,
							explicitStopSessionIds,
							liveReclamationEligibleAtByTaskId,
						}),
					);
				}
			}
			return candidates;
		},
		refreshCandidateBeforeAction: async (workspaceId, taskId) => {
			const summary = findRuntimeSessionSummary(workspaceId, taskId);
			if (!summary) return null;
			return await buildFreshIdleCompactionCandidateForSession(workspaceId, summary);
		},
		preflightExecutionBeforeAction: async ({ workspaceId, taskId, executionChannel, summary }) => {
			if (executionChannel === "pty_slash_compact") {
				const terminalManager = deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId);
				if (!terminalManager) {
					return {
						eligible: false,
						reason: "session_not_live",
						detail: `Terminal manager unavailable for workspace ${workspaceId}.`,
					};
				}
				return await terminalManager
					.createPtyMaintenanceCompactionHost()
					.isSessionEligibleAndComposerEmptyForSilentCompaction(taskId);
			}
			if (executionChannel === "codex_app_server_thread_compact_start") {
				const endpoint = summary.codexNativeSessionControlEndpoint;
				const identity = summary.agentNativeConversationSessionIdentity;
				if (
					summary.agentId !== "codex" ||
					identity?.sourceAgentId !== "codex" ||
					!identity.nativeSessionId ||
					!endpoint ||
					endpoint.workspaceId !== workspaceId ||
					endpoint.conversationSessionId !== summary.taskId ||
					endpoint.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId
				) {
					return {
						eligible: false,
						reason: "session_not_live",
						detail: "Codex native control socket endpoint or thread identity is unavailable.",
					};
				}
			}
			return { eligible: true };
		},
		getLiveCandidateSynchronously: (workspaceId, taskId) => {
			const summary = findRuntimeSessionSummary(workspaceId, taskId);
			const cached = latestIdleCompactionCandidateContextByKey.get(`${workspaceId}:${taskId}`);
			if (!summary || !cached) return null;
			return {
				workspaceId,
				taskId,
				taskTitle: cached.taskTitle,
				summary,
				cardContext: cached.cardContext,
				reclamationEligibleAtEpochMs: cached.reclamationEligibleAtEpochMs,
			};
		},
		inspectNativeExecutionBeforeIdleCompaction: async (workspaceId, taskId) => {
			const decision = await deps.workspaceRegistry
				.getTerminalManagerForWorkspace(workspaceId)
				?.inspectNativeExecutionBeforeReviewSessionReclamation(taskId);
			return decision === "defer_reclamation" ? "defer_compaction" : "allow_compaction";
		},
		executeSilentCompaction: async (request) => {
			const terminalManager = deps.workspaceRegistry.getTerminalManagerForWorkspace(request.workspaceId);
			if (!terminalManager) {
				return {
					status: "failed",
					reason: "terminal_manager_unavailable",
					detail: `Terminal manager unavailable for workspace ${request.workspaceId}.`,
				};
			}
			await reflection.beforeCompact(request.workspaceId, request.summary);
			if (request.executionChannel === "codex_app_server_thread_compact_start") {
				const expectedIncarnationId = request.summary.runtimeSessionIncarnationId;
				const expectedThreadId = request.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
				terminalManager.setMaintenanceIdleCompactionInFlight(request.taskId, true);
				try {
					return await executeCodexSilentIdleCompaction({
						workspaceId: request.workspaceId,
						summary: request.summary,
						contextSnapshot: request.contextSnapshot,
						timeoutMs: request.timeoutMs,
						signal: request.signal,
						getLatestSummary: () => findRuntimeSessionSummary(request.workspaceId, request.taskId),
						onCompactionCompleted: (contextTokensAfter) => {
							const latest = findRuntimeSessionSummary(request.workspaceId, request.taskId);
							if (
								!latest ||
								latest.runtimeSessionIncarnationId !== expectedIncarnationId ||
								(expectedThreadId &&
									latest.agentNativeConversationSessionIdentity?.nativeSessionId !== expectedThreadId)
							) {
								return;
							}
							terminalManager
								.createPtyMaintenanceCompactionHost()
								.recordSilentIdleCompactionCompleted(request.taskId, contextTokensAfter, Date.now());
						},
					});
				} finally {
					terminalManager.setMaintenanceIdleCompactionInFlight(request.taskId, false);
				}
			}
			if (request.executionChannel === "pty_slash_compact") {
				return await executeAntigravityPtySilentIdleCompaction({
					taskId: request.taskId,
					summary: request.summary,
					contextSnapshot: request.contextSnapshot,
					timeoutMs: request.timeoutMs,
					signal: request.signal,
					host: terminalManager.createPtyMaintenanceCompactionHost(),
				});
			}
			return {
				status: "failed",
				reason: "unsupported_execution_channel",
				detail: `Unsupported idle compaction channel: ${request.executionChannel}`,
			};
		},
	});
	const agentSessionInactivityReclamationScheduler = createAgentSessionInactivityReclamationScheduler({
		getTaskSessionSummary: findRuntimeSessionSummary,
		isIdleContextCompactionInFlight: (workspaceId, taskId) =>
			agentSessionIdleCompactionScheduler.isIdleContextCompactionInFlight(workspaceId, taskId),
		inspectNativeTurnExecutionBeforeReviewReclamation: async (workspaceId, taskId) => {
			const terminalEligibility =
				(await deps.workspaceRegistry
					.getTerminalManagerForWorkspace(workspaceId)
					?.inspectNativeExecutionBeforeReviewSessionReclamation(taskId)) ?? "allow_reclamation";
			if (terminalEligibility === "defer_reclamation") {
				return "defer_reclamation";
			}
			return (
				acpTaskSessionServiceByWorkspaceId
					.get(workspaceId)
					?.inspectUserActivityBeforeReviewSessionReclamation(taskId) ?? "allow_reclamation"
			);
		},
		isSessionStillEligibleForScheduledReclamationSynchronously: (workspaceId, record) => {
			if (usesStructuredConversationService(record.sessionTransport)) {
				return (
					acpTaskSessionServiceByWorkspaceId
						.get(workspaceId)
						?.isSessionStillEligibleForScheduledReclamationSynchronously(record) ?? true
				);
			}
			return (
				deps.workspaceRegistry
					.getTerminalManagerForWorkspace(workspaceId)
					?.isSessionStillEligibleForScheduledReclamationSynchronously(record) ?? true
			);
		},
		reclaimAgentSession: createTransportAwareAgentSessionReclamationExecutor({
			getTerminalManager: (workspaceId) => deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId),
			getAcpTaskSessionService: (workspaceId) => acpTaskSessionServiceByWorkspaceId.get(workspaceId) ?? null,
			isIdleContextCompactionInFlight: (workspaceId, taskId) =>
				agentSessionIdleCompactionScheduler.isIdleContextCompactionInFlight(workspaceId, taskId),
		}),
		// 审计结果写回 summary sidecar，供卡片 / Focus View 显示「会话已被回收」。
		// 用户重进任务时必须看到明确说明（worktree、未提交改动、提交、消息历史均保留），
		// 而不是一个空终端让人误以为只是加载慢。
		onReclamationOutcome: ({ workspaceId, record, outcome }) => {
			switch (record.sessionTransport) {
				case "pty_terminal":
					deps.workspaceRegistry
						.getTerminalManagerForWorkspace(workspaceId)
						?.applyAgentSessionReclamationOutcome(record.taskId, outcome);
					return;
				case "claude_agent_sdk_subprocess":
				case "codex_app_server_subprocess":
				case "acp_stdio_subprocess":
					acpTaskSessionServiceByWorkspaceId
						.get(workspaceId)
						?.applyAgentSessionReclamationOutcome(record.taskId, outcome);
					return;
			}
		},
	});
	const queuedTaskPromptDeliveryDispatcher = createQueuedTaskPromptDeliveryDispatcher({
		isSessionTransportSwitchPending: async (workspaceId, taskId) =>
			(await loadWorkspaceBoardById(workspaceId)).columns.some((c) =>
				c.cards.some((card) => card.id === taskId && card.sessionTransportSwitch),
			),
		// 没有浏览器打开的项目也要完成会话水合，才能区分接回中和确已结束。只使用已登记的归属。
		ensureResumedDeliveryWorkspace: async (workspaceId) => {
			if (deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId)) return;
			const path =
				deps.workspaceRegistry.getWorkspacePathById(workspaceId) ??
				(await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId))?.repoPath;
			if (!path) throw new Error("程序消息所属项目暂不可读。");
			await deps.ensureTerminalManagerForWorkspace(workspaceId, path);
		},
		checkQuestionReply: async (workspaceId, sessionId, taskId, key, final) => {
			const owner = queuedReplyOwner(workspaceId, sessionId, taskId, key);
			return !!owner && !!(await resolveReplyTarget(owner, final));
		},
		checkChairDelivery: async (...args) => authenticateChair?.checkDelivery(...args) ?? null,
		isMonitoringDeliveryAuthorized: (input) => dispatchedWorkMonitoringService.isDeliveryAuthorized(input),
		isTaskConversationSessionReportExecutionAllowed: async (workspaceId, origin) => {
			const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
			return workspacePath
				? runtimeApi.isTaskConversationSessionReportExecutionAllowed({ workspaceId, workspacePath }, origin)
				: false;
		},
		getTaskSessionSummary: findRuntimeSessionSummary,
		hasPendingProgrammaticTaskChatInputDelivery: (workspaceId, taskId) =>
			deps.workspaceRegistry
				.getTerminalManagerForWorkspace(workspaceId)
				?.hasPendingProgrammaticTaskChatInputDelivery(taskId) ?? false,
		findHumanNativeInputAlreadyDeliveringQueuedProgrammaticPrompt: (workspaceId, taskId, input) =>
			deps.workspaceRegistry
				.getTerminalManagerForWorkspace(workspaceId)
				?.findHumanNativeInputAlreadyDeliveringQueuedProgrammaticPrompt(taskId, input) ?? null,
		resolveWorkspaceScope: (workspaceId) => {
			const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
			return workspacePath === null ? null : { workspaceId, workspacePath };
		},
		wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: async (scope, taskId) =>
			await runtimeApi.wakeInactivityReclaimedTaskSessionForProgrammaticMessageDelivery(scope, taskId),
		isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch: async (workspaceId, summary) => {
			const hostTaskId = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
			const card = (await loadWorkspaceBoardById(workspaceId)).columns
				.flatMap((column) => column.cards)
				.find((candidate) => candidate.id === hostTaskId);
			return card !== undefined && isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch(card, summary);
		},
		sendThroughTaskChatTransports: async (
			scope,
			request,
			onProgrammaticTerminalDeliverySettled,
			injectionLedgerTaskId,
			validateBeforeTerminalWrite,
			humanQueuedAt,
			deliveryMetadata,
		) =>
			await sendTaskChatMessageAcrossSessionTransports(
				{
					getScopedTerminalManager,
					getScopedAcpTaskSessionService,
					loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
					broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
					onProgrammaticTerminalDeliverySettled,
					programmaticTerminalDeliveryReceiptPersistenceOwner: "queued_task_prompt_delivery_store",
					programmaticInjectionLedgerTaskId: injectionLedgerTaskId,
					validateBeforeTerminalWrite,
					humanQueuedAt,
					...deliveryMetadata,
				},
				scope,
				request,
			),
		cancelProgrammaticTerminalDelivery: async (scope, taskId, idempotencyKey) =>
			(await getScopedTerminalManager(scope)).cancelTaskChatInputDelivery(taskId, idempotencyKey),
		readPromptLibraryEntryTextSha256ByEntryId: async (workspaceId) => {
			const library = await readWorkspacePromptLibrarySnapshot(workspaceId);
			const shaByEntryId = new Map<string, string>();
			for (const entry of [
				...library.globalScopedPrompts,
				...library.repoScopedPrompts,
				...Object.values(library.taskScopedPromptsByTaskId).flat(),
			]) {
				shaByEntryId.set(entry.id, computeQueuedTaskPromptDeliveryTextSha256(entry.text));
			}
			return shaByEntryId;
		},
		onProjectedQueueChanged: deps.runtimeStateHub.broadcastQueuedTaskPromptDeliveriesUpdated,
		warn: deps.warn,
		// 只发本实例托管的条目。接管程序化等待时逐个核验旧托管者的心跳。
		runtimeProcessInstanceCustody: {
			thisRuntimeProcessInstanceId: runtimeProcessInstanceHeartbeat.runtimeProcessInstanceId,
			runtimeProcessStartedAtEpochMs: runtimeProcessInstanceHeartbeat.startedAtEpochMs,
			readLiveRuntimeProcessInstanceIds: async () => await readLiveRuntimeProcessInstanceIds(),
			readCustodianLiveness: readRuntimeProcessInstanceLiveness,
		},
	});
	const unregisterQueuedTaskPromptDeliveryDispatchObserver =
		deps.runtimeStateHub.registerQueuedTaskPromptDeliveryDispatchObserver(queuedTaskPromptDeliveryDispatcher);
	const stopObservingManagedTaskPromptDeliveries = observeManagedTaskPromptDeliveryChanges(async (workspaceId) => {
		await queuedTaskPromptDeliveryDispatcher.notifyQueueRewrittenOutsideDispatcher(
			workspaceId,
			await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId),
		);
	});
	// 排队 prompt 的启动清扫：收敛被上一次生命周期撂在半路的在途投递，并给跨过这次重启的条目盖章
	// （门控 0 据此等人看见再发）。必须在心跳写下之后——盖章按「托管实例此刻不在心跳里」判，同刻启动的
	// 另一个实例得先看得见我。不 await：纠偏动作，不是服务可用性的前置条件。
	void scheduleQueuedTaskPromptDeliverySweepsAfterRuntimeRestart({
		readCustodianLiveness: readRuntimeProcessInstanceLiveness,
		runtimeProcessStartedAtEpochMs: runtimeProcessInstanceHeartbeat.startedAtEpochMs,
		sweepingRuntimeProcessInstanceId: runtimeProcessInstanceHeartbeat.runtimeProcessInstanceId,
		onWorkspaceQueueRewritten: (workspaceId, snapshot) => {
			void queuedTaskPromptDeliveryDispatcher.notifyQueueRewrittenOutsideDispatcher(workspaceId, snapshot);
		},
	});

	const publishLiveTaskResourceUsageSnapshots = createLiveTaskResourceUsageSnapshotPublisher(
		(workspaceId, snapshots) => {
			deps.runtimeStateHub.broadcastTaskResourceUsageSnapshotsUpdated(workspaceId, snapshots);
		},
	);
	// 按 task 归因的资源占用采集的会话源。按 transport 分别列出、不做 taskId 合并：
	// listProjectRuntimeSessionSummaries 的「后写覆盖先写」会吞掉 PTY 会话的 pid。
	const listTerminalTaskResourceUsageAttributionSessionSources = (): TaskResourceUsageAttributionSessionSource[] =>
		deps.workspaceRegistry.listManagedWorkspaces().map(({ workspaceId, workspacePath, terminalManager }) => ({
			workspaceId,
			workspacePath,
			listSummaries: () => terminalManager.listSummaries(),
		}));
	const listAcpTaskResourceUsageAttributionSessionSources = (): TaskResourceUsageAttributionSessionSource[] =>
		Array.from(acpTaskSessionServiceByWorkspaceId, ([workspaceId, service]) => ({
			workspaceId,
			workspacePath: acpWorkspacePathByWorkspaceId.get(workspaceId) ?? null,
			listSummaries: () => service.listSummaries(),
		}));
	const enumerateCurrentTaskResourceUsageAttributionRoots = () =>
		enumerateTaskResourceUsageAttributionRoots({
			listTerminalSessionSources: listTerminalTaskResourceUsageAttributionSessionSources,
			listAcpSessionSources: listAcpTaskResourceUsageAttributionSessionSources,
		});
	// harness 根进程、MCP、agent 命令、残留孤儿、用户 shell / dev server 的内存与 CPU，按 task 归因后写 journal。
	const networkSampler = createNetworkProcessSampler({
		ui: getKanbanRuntimePort,
		ingress: () => getActivePeerKanbanInstanceIngressListener()?.port,
		peers: listPairedPeerKanbanInstances,
	});
	const taskAttributedProcessTreeResourceSampler = createTaskAttributedProcessTreeResourceSampler({
		onNetworkOwners: networkSampler.observe,
		enumerateAttributionRoots: enumerateCurrentTaskResourceUsageAttributionRoots,
		// 卡片上的实时内存 / CPU 药丸：独立推流消息，不进 session summary。
		onLiveTaskResourceUsageSnapshotsUpdated: (snapshots) => {
			// 附上 token 用量与 worktree 磁盘体积（各自的监视器低频刷新），详情面板一并展示。
			publishLiveTaskResourceUsageSnapshots(
				snapshots.map((snapshot) =>
					snapshot.attributedTaskCardId === null
						? snapshot
						: {
								...snapshot,
								modelTokenUsageAcrossTaskSessions:
									taskAgentConversationModelTokenUsageJournalMonitor.summarizeLatestModelTokenUsageForTaskCard(
										snapshot.workspaceId,
										snapshot.attributedTaskCardId,
									),
								latestWorktreeDiskUsageBytes:
									taskWorktreeDiskUsageMeasurementMonitor.getLatestWorktreeDiskUsageBytesForTaskCard(
										snapshot.workspaceId,
										snapshot.attributedTaskCardId,
									),
							},
				),
			);
		},
	});
	// 订阅配额速率预测控制面（f5026）：确定性零 LLM 引擎，独立存储于 ~/.cline/kanban-quota-control-plane/（0700），
	// 严禁向 Working Agent 暴露；通过 peer_runtime_direct 与已配对实例去重协调。
	const persistentLocalInstanceIdentity = await readPersistentKanbanInstanceIdentityIfAlreadyCreated().catch(
		() => null,
	);
	const readAntigravityUsage = createAntigravityDeviceUsageReader({
		samplingInstanceId: persistentLocalInstanceIdentity?.persistentKanbanInstanceId ?? "local-kanban-instance",
	});
	const subscriptionQuotaForecastService = new SubscriptionQuotaForecastService({
		probes: {
			probeAntigravity: (options) =>
				probeAntigravityQuotaReadOnly({ ...options, onDeviceObservation: readAntigravityUsage.observe }),
		},
		localInstanceId: persistentLocalInstanceIdentity?.persistentKanbanInstanceId ?? "local-kanban-instance",
		localInstanceDisplayName: persistentLocalInstanceIdentity?.displayName ?? "本机 Kanban",
		disableAutomaticBackgroundPolling:
			process.env[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME] === "1",
		onGatedForecastRevisionUpdated: (revision) => {
			deps.runtimeStateHub.broadcastSubscriptionQuotaForecastUpdated?.(revision);
		},
		fetchPeerReplications: async () => {
			const pairedRecords = await listPairedPeerKanbanInstanceRecordsWithAccessToken().catch(() => []);
			const settled = await Promise.all(
				pairedRecords.map(async (record) => {
					try {
						const outboundEndpoint = buildOutboundEndpointFromPairedPeerRecord(record);
						return await createPeerKanbanInstanceIngressTrpcClient(outboundEndpoint, {
							requestTimeoutMs: 5_000,
						}).subscriptionQuotaPeer.readLocalObservations.query();
					} catch {
						return null;
					}
				}),
			);
			return settled.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
		},
		warn: deps.warn,
	});

	// 展示请求允许按需采样。新旧版 Claude 活动核对均只读已有快照。
	const readDeviceUsage = async (input?: { sampleOnDemand?: boolean }) =>
		[
			...readLocalDeviceUsage(
				claudeAccountUsageMonitorService,
				subscriptionQuotaForecastService.codexDeviceUsage.read,
			),
			...(await readAntigravityUsage(input?.sampleOnDemand === true)),
		].slice(0, MAX_LOCAL_DEVICE_USAGE_ROWS);
	const readUsageOverview = createDeviceUsagePaceReader((sampleOnDemand) => {
		if (!sampleOnDemand) {
			return getDeviceUsageOverview(() => readDeviceUsage({ sampleOnDemand: false }), false);
		}
		const beforeAntigravityStamp = readAntigravityUsage.identityStamp();
		return getDeviceUsageOverview(
			() => readDeviceUsage({ sampleOnDemand: true }),
			true,
			async (initialLocal) => {
				const latestNonAntigravity = readLocalDeviceUsage(
					claudeAccountUsageMonitorService,
					subscriptionQuotaForecastService.codexDeviceUsage.read,
				);
				const initialAntigravity = initialLocal.filter((row) => row.providerId === "antigravity");
				const latestAntigravity = await readAntigravityUsage.reconcileAfterWait(
					beforeAntigravityStamp,
					initialAntigravity,
				);
				return [...latestNonAntigravity, ...latestAntigravity].slice(0, MAX_LOCAL_DEVICE_USAGE_ROWS);
			},
		);
	});

	// Claude Code / Codex 的模型 token 用量：每 5 分钟增量读 transcript / rollout，写累计快照进 journal。
	// Codex rollout 里的 rate_limits 通过内存回调直通独立的订阅配额控制面，不再写入通用诊断日志。
	const taskAgentConversationModelTokenUsageJournalMonitor = createTaskAgentConversationModelTokenUsageJournalMonitor({
		listSessionSummariesWithWorkspace: () =>
			listTerminalTaskResourceUsageAttributionSessionSources().flatMap(({ workspaceId, listSummaries }) =>
				listSummaries().map((summary) => ({ workspaceId, summary })),
			),
		onCodexRateLimitsObserved: (observation) => {
			subscriptionQuotaForecastService.ingestPassiveCodexRolloutRateLimits({
				rateLimitsPayload: observation.rateLimitsPayload,
				observedAtEpochMs: observation.observedAtEpochMs,
				rolloutPath: observation.rolloutPath,
			});
		},
	});
	// task worktree 的实体磁盘体积：每个活跃 worktree 最多 24 小时量一次。
	const taskWorktreeDiskUsageMeasurementMonitor = createTaskWorktreeDiskUsageMeasurementMonitor({
		listTaskWorkingDirectoryAttributions: () =>
			enumerateCurrentTaskResourceUsageAttributionRoots().taskWorkingDirectoryAttributions,
		isKanbanManagedTaskWorktreePath: (workingDirectoryPath) =>
			workingDirectoryPath.startsWith(`${getTaskWorktreesHomePath()}/`),
	});

	// 缺省终止 hosted 会话：删项目等路径（worktree 都要删了）必须停掉会话。只有 runtime 退出才传 detach。
	const stopAndCollectProjectRuntimeSessionsForSafePersistence = async (
		workspaceId: string,
		hostedAgentSessionDisposition: HostedAgentSessionDispositionForRuntimeShutdown = "terminate_hosted_agent_sessions",
	): Promise<ActiveRuntimeSessionShutdownResult> => {
		const terminalManager = deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId);
		const acpTaskSessionService = acpTaskSessionServiceByWorkspaceId.get(workspaceId);
		const detachesHostedAgentSessions =
			hostedAgentSessionDisposition === "detach_hosted_agent_sessions_for_successor_runtime";
		return await stopActiveTerminalAndAcpRuntimeSessionsForWorkspace({
			terminalManager,
			acpTaskSessionService: acpTaskSessionService ?? null,
			hostedAgentSessionDisposition,
			...(detachesHostedAgentSessions && terminalManager
				? {
						readHostedSessionOrphanReclamationEligibleAtEpochMs:
							await loadHostedSessionOrphanReclamationEligibleAtReaderForWorkspace(workspaceId, deps.warn),
					}
				: {}),
		});
	};
	const disposeProjectRuntime = async (workspaceId: string) => {
		reflection.cancelWorkspace(workspaceId);
		const disposalFailureMessages: string[] = [];
		try {
			disposeAcpTaskSessionService(workspaceId);
		} catch (error) {
			disposalFailureMessages.push(error instanceof Error ? error.message : String(error));
		}
		try {
			deps.disposeWorkspace(workspaceId, { stopTerminalSessions: false });
		} catch (error) {
			disposalFailureMessages.push(error instanceof Error ? error.message : String(error));
		}
		if (disposalFailureMessages.length > 0) {
			throw new Error(disposalFailureMessages.join(" "));
		}
	};
	const confirmLoadedProjectRuntimeSessionsHaveExited = async (workspaceId: string) => {
		const terminalManager = deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId);
		if (!terminalManager) return;
		for (const summary of terminalManager.listSummaries()) {
			const confirmed = await terminalManager.stopTaskSessionAndConfirmExit(summary.taskId);
			if (confirmed.processExitConfirmed) continue;
			if (typeof summary.pid === "number") {
				try {
					process.kill(summary.pid, 0);
				} catch (error) {
					if (error && typeof error === "object" && "code" in error && error.code === "ESRCH") continue;
					throw error;
				}
				throw new Error(`来源进程 ${summary.pid} 仍存在，不能迁移。`);
			}
			const liveness = resolveSessionFacets(summary).liveness;
			if (liveness === "starting" || liveness === "live" || liveness === "retrying")
				throw new Error("来源项目的会话尚未确证停止。");
		}
	};
	const hydrateTransferredTaskSessions = async (
		workspaceId: string,
		repoPath: string,
		sessions: Record<string, RuntimeTaskSessionSummary>,
	) => {
		const manager = await deps.ensureTerminalManagerForWorkspace(workspaceId, repoPath);
		manager.hydrateFromRecord(
			Object.fromEntries(
				Object.entries(sessions).filter(([id]) => {
					const existing = manager.getSummary(id);
					return (
						!existing ||
						(!manager.hasLiveTaskSession(id) && isNeverStartedPlaceholderWithoutRuntimeIdentity(existing))
					);
				}),
			),
		);
	};
	const duplicateProjectConsolidationService = createDuplicateProjectConsolidationService({
		runtimeProcessInstanceId: runtimeProcessInstanceHeartbeat.runtimeProcessInstanceId,
		getActiveWorkspaceId: deps.workspaceRegistry.getActiveWorkspaceId,
		setActiveWorkspace: deps.workspaceRegistry.setActiveWorkspace,
		listProjectRuntimeSessionSummaries,
		stopAndCollectProjectRuntimeSessionsForSafePersistence,
		confirmLoadedProjectRuntimeSessionsHaveExited,
		disposeProjectRuntime,
		hydrateTransferredTaskSessions,
		observeTransferredTaskSessionHydrationGate: (workspaceId) => ({
			terminalManagerLoaded: deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId) !== null,
		}),
		broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
		warn: deps.warn,
	});
	const stopAllActiveRuntimeSessionsForShutdown = async (
		hostedAgentSessionDisposition: HostedAgentSessionDispositionForRuntimeShutdown,
	) => {
		await stopColumnAutoflow();
		const workspacePathByWorkspaceId = new Map<string, string | null>();
		for (const { workspaceId, workspacePath } of deps.workspaceRegistry.listManagedWorkspaces()) {
			workspacePathByWorkspaceId.set(workspaceId, workspacePath);
		}
		for (const [workspaceId, workspacePath] of acpWorkspacePathByWorkspaceId) {
			workspacePathByWorkspaceId.set(workspaceId, workspacePath);
		}

		const results: Array<ActiveRuntimeSessionShutdownResult & { workspaceId: string; workspacePath: string | null }> =
			[];
		for (const [workspaceId, workspacePath] of workspacePathByWorkspaceId) {
			try {
				results.push({
					workspaceId,
					workspacePath,
					...(await stopAndCollectProjectRuntimeSessionsForSafePersistence(
						workspaceId,
						hostedAgentSessionDisposition,
					)),
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				deps.warn(`Could not safely stop runtime sessions for ${workspacePath ?? workspaceId}. ${message}`);
			}
		}
		return results;
	};
	const countAgentSessionsAffectedByRuntimeExit = (): RuntimeAgentSessionCountsAffectedByRuntimeExit => {
		let agentSessionsHostedByAgentSessionPtyHost = 0;
		let agentSessionsWithPtyOwnedByRuntimeProcess = 0;
		for (const { workspaceId } of deps.workspaceRegistry.listManagedWorkspaces()) {
			const counts = deps.workspaceRegistry
				.getTerminalManagerForWorkspace(workspaceId)
				?.countActiveTerminalSessionsByPtyOwnership();
			agentSessionsHostedByAgentSessionPtyHost += counts?.hostedInAgentSessionPtyHost ?? 0;
			agentSessionsWithPtyOwnedByRuntimeProcess += counts?.inProcessPtyOwnedByRuntime ?? 0;
		}
		const conversationAgentSessionsRunningInsideRuntimeProcess = countAcpTaskSessionsInterruptedByRuntimeExit(
			acpTaskSessionServiceByWorkspaceId.values(),
		);
		return {
			agentSessionsHostedByAgentSessionPtyHost,
			agentSessionsWithPtyOwnedByRuntimeProcess,
			conversationAgentSessionsRunningInsideRuntimeProcess,
			inFlightExplorationThreadGraphMaintenanceJobs:
				explorationThreadGraphMaintenanceTrigger.countInFlightMaintenanceJobs(),
		};
	};
	const requireRuntimeExitRequestHandler = (): RuntimeExitRequestHandler => {
		const runtimeExitRequestHandler = deps.readRuntimeExitRequestHandler?.() ?? null;
		if (runtimeExitRequestHandler === null) {
			throw new TRPCError({
				code: "PRECONDITION_FAILED",
				message: "This Kanban runtime cannot be restarted or stopped over the API yet.",
			});
		}
		return runtimeExitRequestHandler;
	};
	const listSessionsThatPlannedHandoverWouldInterrupt = () => {
		const ptySessions = deps.workspaceRegistry.listManagedWorkspaces().flatMap(({ workspaceId, terminalManager }) =>
			terminalManager.listLivePtySessionProcessOwnership().flatMap((session) => {
				if (session.ownership === "independent_host") return [];
				if (!Number.isInteger(session.processId) || session.processId <= 0) {
					throw new Error("runtime 自有 PTY 会话缺少可核对的进程身份，拒绝按中断授权重启");
				}
				return [
					{
						workspaceId,
						conversationSessionId: session.conversationSessionId,
						processId: session.processId,
						nativeConversationSessionId: session.nativeConversationSessionId,
						runtimeSessionIncarnationId: session.runtimeSessionIncarnationId,
						sessionKind:
							session.ownership === "runtime_process"
								? ("runtime_process_pty" as const)
								: ("ownership_unknown_pty" as const),
					},
				];
			}),
		);
		const nonPtySessions = Array.from(acpTaskSessionServiceByWorkspaceId).flatMap(([workspaceId, service]) =>
			listConversationSessionsInterruptedByRuntimeExit(workspaceId, service),
		);
		if (
			nonPtySessions.some(({ processId }) => processId !== null && (!Number.isInteger(processId) || processId <= 0))
		) {
			throw new Error("非 PTY 会话缺少可核对的进程身份，拒绝按中断授权重启");
		}
		return [...ptySessions, ...nonPtySessions];
	};
	const requestPlannedHandoverRestartPreservingHostedAgentSessions = async (
		input: RuntimePlannedHandoverRestartRequest,
	): Promise<RuntimePlannedHandoverRestartResponse> => {
		const runtimeExitRequestHandler = requireRuntimeExitRequestHandler();
		let currentProcessStartTimeText: string | null = null;
		if (input.authorizedUnretainableSessionHandover) {
			try {
				currentProcessStartTimeText =
					(await readPosixProcessResourceTable()).find((entry) => entry.processId === process.pid)
						?.processStartTimeText ?? null;
			} catch {
				currentProcessStartTimeText = null;
			}
		}
		const agentSessionCountsAffectedByRuntimeExit = countAgentSessionsAffectedByRuntimeExit();
		const responseFacts = {
			runtimeProcessId: process.pid,
			agentSessionPtyHostModeEnabled: runtimeExitRequestHandler.agentSessionPtyHostModeEnabled,
			agentSessionCountsAffectedByRuntimeExit,
		};
		if (runtimeExitRequestHandler.isRuntimeShutdownInProgress()) {
			return { outcome: "runtime_shutdown_already_in_progress", ...responseFacts };
		}
		const allowInterruption = input.allowInterruptingAgentSessionsNotPreservedByAgentSessionPtyHost === true;
		const agentSessionsThatHandoverWouldInterrupt =
			agentSessionCountsAffectedByRuntimeExit.agentSessionsWithPtyOwnedByRuntimeProcess +
			agentSessionCountsAffectedByRuntimeExit.conversationAgentSessionsRunningInsideRuntimeProcess;
		const currentSessions = input.authorizedUnretainableSessionHandover
			? listSessionsThatPlannedHandoverWouldInterrupt()
			: [];
		const interruption = plannedHandoverInterruptionDecision({
			allowInterruption,
			binding: input.authorizedUnretainableSessionHandover,
			currentProcessId: process.pid,
			currentProcessStartTimeText,
			currentSessions,
			countedSessionsThatWouldEnd: agentSessionsThatHandoverWouldInterrupt,
		});
		if (interruption.outcome === "refuse") {
			return {
				outcome: "refused_because_agent_sessions_not_preserved_by_agent_session_pty_host_would_be_interrupted",
				...responseFacts,
			};
		}
		runtimeExitRequestHandler.startRuntimeShutdownAfterResponseIsSent({
			kind: "planned_handover_restart_preserving_hosted_agent_sessions",
			requestedVia: "runtime_trpc_procedure",
		});
		return {
			outcome: "handover_restart_started",
			...responseFacts,
			...(interruption.outcome === "start_bound"
				? {
						runtimeProcessStartTimeText: interruption.runtimeProcessStartTimeText,
						authorizedUnretainableSessionHandoverBound: true as const,
						authorizedUnretainableSessionsAtHandoverAcceptance: currentSessions,
					}
				: {}),
		};
	};
	const requestRuntimeStopTerminatingHostedAgentSessions =
		async (): Promise<RuntimeStopTerminatingHostedAgentSessionsResponse> => {
			const runtimeExitRequestHandler = requireRuntimeExitRequestHandler();
			const responseFacts = {
				runtimeProcessId: process.pid,
				agentSessionCountsAffectedByRuntimeExit: countAgentSessionsAffectedByRuntimeExit(),
			};
			if (runtimeExitRequestHandler.isRuntimeShutdownInProgress()) {
				return { outcome: "runtime_shutdown_already_in_progress", ...responseFacts };
			}
			runtimeExitRequestHandler.startRuntimeShutdownAfterResponseIsSent({
				kind: "explicit_stop_terminating_hosted_agent_sessions",
				requestedVia: "runtime_trpc_procedure",
			});
			return { outcome: "stop_started", ...responseFacts };
		};
	const prepareForStateReset = async (): Promise<void> => {
		const workspaceIds = new Set<string>();
		for (const { workspaceId } of deps.workspaceRegistry.listManagedWorkspaces()) {
			workspaceIds.add(workspaceId);
		}
		for (const workspaceId of acpTaskSessionServiceByWorkspaceId.keys()) {
			workspaceIds.add(workspaceId);
		}
		const activeWorkspaceId = deps.workspaceRegistry.getActiveWorkspaceId();
		if (activeWorkspaceId) {
			workspaceIds.add(activeWorkspaceId);
		}
		for (const workspaceId of workspaceIds) {
			reflection.cancelWorkspace(workspaceId);
			disposeAcpTaskSessionService(workspaceId);
			deps.disposeWorkspace(workspaceId, {
				stopTerminalSessions: true,
			});
		}
		deps.workspaceRegistry.clearActiveWorkspace();
	};

	// exploratoryApi 是**无状态**的：它返回的每个方法都自带 scope 参数，所以整个运行时一个实例即可
	// （此前每次请求新建一个，纯属浪费）。提成单例还解开了 finding_candidate 转投的循环依赖——
	// 维护触发器要调它的 ingest，而它的手动维护又要调触发器。
	const exploratoryApi = createExploratoryApi({
		onExploratoryFindingsUpdated: (workspaceId, findings) => {
			deps.runtimeStateHub.broadcastExploratoryFindingsUpdated(workspaceId, findings);
		},
		// 读图：只合成投影，绝不触发 fork。会话清单缺 sidecar 时得到一张空图而不是错误——
		// 「还没有图」与「读不出图」对用户是两回事。
		loadExplorationThreadGraphProjection: async (scope, explorationId) => {
			const manager = await getScopedTerminalManager(scope);
			const { sessionRefs } = assembleExplorationThreadGraphSessionRefs({
				explorationId,
				sessionSummaries: manager.listSummaries(),
			});
			const loaded = await loadExplorationThreadGraphProjection({
				explorationId,
				storeRoot: resolveWorkspaceExplorationThreadGraphStoreRoot(scope.workspaceId),
				sessionRefs,
				turnSource: explorationThreadGraphReadOnlyTurnSource,
			});
			return {
				view: loaded.view,
				turnSourceUnavailableSessionIds: loaded.turnSourceUnavailableSessionIds,
			};
		},
		requestExplorationThreadGraphMaintenance: async (scope, explorationId) => {
			return translateExplorationThreadGraphMaintenanceOutcome(
				await explorationThreadGraphMaintenanceTrigger.requestImmediateMaintenance({
					workspaceId: scope.workspaceId,
					explorationId,
				}),
			);
		},
	});
	// late binding 的另一半（声明见上面触发器处）：到这里 exploratoryApi 已就位，把转投出口接上。
	// 逐条 try/catch：一条建议因容量上限等原因被拒，不该让同一批里其余的也落不进去。
	relayFindingCandidatesThroughExploratoryApi = async (workspaceId, requests) => {
		const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
		if (workspacePath === null) {
			return;
		}
		const workspaceScope: RuntimeTrpcWorkspaceScope = { workspaceId, workspacePath };
		for (const request of requests) {
			try {
				await exploratoryApi.ingestFindingCandidate(workspaceScope, request);
			} catch {
				// 转投是附加动作：标注仍在图上，下一次作业会用同样的确定性 id 再试。
			}
		}
	};

	// 整板保存的 Post-Deploy Verification 门禁兜底（浏览器 / 旧 bundle 的 saveState 不能把受门禁、未结案的卡带进 Done）。
	registerWorkspaceBoardSaveStatePostDeployVerificationDoneEntryGuard((input) =>
		listTaskIdsBlockedFromEnteringDoneWithoutPostDeployVerificationClosure({
			...input,
			loadCurrentBoardTasks: () => readVerificationBoard(input.workspaceId),
		}),
	);
	// 跨项目切换面板「其他项目」行的 git 元数据缓存：同理必须是 runtime 级单例，多个标签页的轮询才能在这里去重。
	const crossProjectTaskWorktreeGitMetadataCache = createCrossProjectTaskWorktreeGitMetadataCache({
		listRegisteredWorkspacePathsById: async () =>
			new Map((await listWorkspaceIndexEntries()).map((entry) => [entry.workspaceId, entry.repoPath])),
		loadWorkspaceBoardById,
	});
	// 跨实例统一看板 Worktree / Git 遥测扇出：仅服务本机请求（对端入口进来的请求只查本机 cache，绝不二次转发）。
	const crossProjectTaskWorktreeGitMetadataFanout = createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout({
		readLocalMetadata:
			crossProjectTaskWorktreeGitMetadataCache.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries,
		isPeerKnownUnavailable: (peerId) => deps.runtimeStateHub.isPeerKanbanInstanceKnownUnavailable?.(peerId) ?? false,
		getPeerConnectionGeneration: (peerId) =>
			deps.runtimeStateHub.getPeerKanbanInstanceConnectionGeneration?.(peerId) ?? 0,
	});
	// 跨实例统一看板任务与会话估算成本扇出：仅服务本机请求（对端入口进来的请求只查本机服务，绝不二次转发）。
	const taskEstimatedCostFanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
		readLocalBatch: (request) => dailyWorkProgressStatisticsService.getTaskEstimatedCostBatch(request),
		readLocalDetail: (request) => dailyWorkProgressStatisticsService.getTaskEstimatedCostDetail(request),
		isPeerKnownUnavailable: (peerId) => deps.runtimeStateHub.isPeerKanbanInstanceKnownUnavailable?.(peerId) ?? false,
		getPeerConnectionGeneration: (peerId) =>
			deps.runtimeStateHub.getPeerKanbanInstanceConnectionGeneration?.(peerId) ?? 0,
	});
	// 跨机每日 token 用量单跳扇出：仅服务本机请求（对端入口进来的请求只查本机服务，绝不二次转发）。
	const peerLastReadTokenUsageStore = getPeerKanbanInstanceLastReadTokenUsageStore();
	const dailyWorkProgressTokenUsageFanout = createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout({
		readLocalSummary: (request) => dailyWorkProgressStatisticsService.getTokenUsageSummary(request),
		readLocalWorkDayStartMinuteOfDay: () => dailyWorkProgressStatisticsService.getWorkDayStartMinuteOfDay(),
		peekLocalWorkDayStartMinuteOfDay: () => dailyWorkProgressStatisticsService.peekWorkDayStartMinuteOfDay(),
		readLocalInstanceDisplayName: () => persistentLocalInstanceIdentity?.displayName ?? "本机 Kanban",
		isPeerKnownUnavailable: (peerId) => deps.runtimeStateHub.isPeerKanbanInstanceKnownUnavailable?.(peerId) ?? false,
		getPeerConnectionGeneration: (peerId) =>
			deps.runtimeStateHub.getPeerKanbanInstanceConnectionGeneration?.(peerId) ?? 0,
		lastReadTokenUsageStore: peerLastReadTokenUsageStore,
	});
	let peerTokenUsageInvalidationRevision = 1;
	const lastBroadcastedAccessRejectionConfigGenerationByPeerId = new Map<string, number>();
	const notifyPeerTokenUsageChanged = (peerIds: readonly string[]) => {
		for (const peerId of peerIds) {
			dailyWorkProgressTokenUsageFanout.invalidatePeer(peerId);
		}
		deps.runtimeStateHub.broadcastDailyWorkProgressStatisticsUpdated?.(peerTokenUsageInvalidationRevision++, [
			"token_usage",
		]);
	};
	const unregisterPeerTokenUsageReachabilityObserver =
		deps.runtimeStateHub.registerPeerKanbanInstanceReachabilityObserver?.((changedPeerIds) => {
			notifyPeerTokenUsageChanged(changedPeerIds);
		});
	const stopObservingPeerTokenUsageAccessRejection = onPeerKanbanInstanceAccessTokenRejected((instanceId) => {
		const configGeneration = getPeerKanbanInstanceConfigurationGeneration(instanceId);
		dailyWorkProgressTokenUsageFanout.recordAccessTokenRejected(instanceId, configGeneration);
		// 同一配置代次下的 401 仅向浏览器广播一次，避免与前端重拉形成「401 → 广播 → 重拉 → 401」自激循环。
		if (lastBroadcastedAccessRejectionConfigGenerationByPeerId.get(instanceId) === configGeneration) {
			return;
		}
		lastBroadcastedAccessRejectionConfigGenerationByPeerId.set(instanceId, configGeneration);
		deps.runtimeStateHub.broadcastDailyWorkProgressStatisticsUpdated?.(peerTokenUsageInvalidationRevision++, [
			"token_usage",
		]);
	});
	const localCallerDailyWorkProgressStatisticsApi = {
		getSummary: dailyWorkProgressStatisticsService.getSummary,
		getTokenUsageSummary: dailyWorkProgressTokenUsageFanout.getTokenUsageSummary,
		getTaskEstimatedCostBatch: taskEstimatedCostFanout.getTaskEstimatedCostBatch,
		getTaskEstimatedCostDetail: taskEstimatedCostFanout.getTaskEstimatedCostDetail,
		claimCelebrations: dailyWorkProgressStatisticsService.claimCelebrations,
		setWorkDayStart: dailyWorkProgressStatisticsService.setWorkDayStart,
	};

	const hookReviewSnapshotReadinessProbesByWorkspaceId = new Map<
		string,
		{ observedAtMs: number; evidence: Promise<string> }
	>();
	const recoverableHookReviewLifecycleEventDeliveries = new RecoverableHookReviewLifecycleEventDeliveries({
		runtimeProcessInstanceId: runtimeProcessInstanceHeartbeat.runtimeProcessInstanceId,
		probeSnapshotCommitReadiness: async (request) => {
			const previous = hookReviewSnapshotReadinessProbesByWorkspaceId.get(request.workspaceId);
			if (previous && Date.now() - previous.observedAtMs < 15_000) return await previous.evidence;
			const evidence = probeHookReviewLifecycleWorkspaceSnapshotCommitReadiness(request.workspaceId);
			hookReviewSnapshotReadinessProbesByWorkspaceId.set(request.workspaceId, {
				observedAtMs: Date.now(),
				evidence,
			});
			return await evidence;
		},
		isMainTaskConversationSession: async (request) => {
			const board = await loadWorkspaceBoardById(request.workspaceId, { requireCompleteRead: true });
			return board.columns.some((column) =>
				column.cards.some((card) => (card.mainTaskConversationSessionId ?? card.id) === request.taskId),
			);
		},
		getWorkspaceDeliveryFilePath: (workspaceId) => {
			const workspaceDirectory = resolve(getWorkspaceDirectoryPath(workspaceId));
			if (dirname(workspaceDirectory) !== resolve(getWorkspacesRootPath()))
				throw new Error("生命周期恢复目录超出工作区范围。");
			return join(workspaceDirectory, "recoverable-hook-lifecycle-event-deliveries.json");
		},
		readTarget: async (request) => {
			const workspacePath =
				deps.workspaceRegistry.getWorkspacePathById(request.workspaceId) ??
				(await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(request.workspaceId))?.repoPath;
			if (!workspacePath) throw new Error("生命周期事件的工作区身份尚未核验。");
			const board = await loadWorkspaceBoardById(request.workspaceId, { requireCompleteRead: true });
			const manager = await deps.ensureTerminalManagerForWorkspace(request.workspaceId, workspacePath);
			const summary = manager.getSummary(request.taskId);
			const ownerTaskId = summary?.taskConversationSessionMetadata?.workspaceTaskId ?? request.taskId;
			const column = board.columns.find((entry) => entry.cards.some((card) => card.id === ownerTaskId));
			const card = column?.cards.find((entry) => entry.id === ownerTaskId);
			const persistedSummary = (
				await loadPersistedWorkspaceSessionsById(request.workspaceId, { requireCompleteRead: true })
			)[request.taskId];
			const isColdReconstructedLostProcessInterrupted =
				summary?.pid === null &&
				summary.liveness === "interrupted" &&
				Boolean(persistedSummary && resolveSessionFacets(persistedSummary).turnOwner === "agent");
			return {
				taskIncarnationCreatedAtEpochMs: card?.createdAt ?? null,
				isTaskExecutionAllowed: Boolean(
					card &&
						column?.id !== "trash" &&
						!isTaskCardShelved(card) &&
						!summary?.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover &&
						(card.mainTaskConversationSessionId
							? card.mainTaskConversationSessionId === request.taskId
							: request.taskId === card.id) &&
						(summary?.liveness !== "interrupted" || isColdReconstructedLostProcessInterrupted) &&
						summary?.liveness !== "failed",
				),
				summary,
				persistedSummary,
				recoveryEvidenceFingerprint: createHash("sha256")
					.update(
						JSON.stringify([
							card?.createdAt,
							card?.mainTaskConversationSessionId,
							column?.id,
							card?.taskShelvingState,
							summary?.runtimeSessionIncarnationId,
							summary?.pid,
							summary ? resolveSessionFacets(summary) : null,
							summary?.agentNativeConversationSessionIdentity?.nativeSessionId,
							summary?.agentResponseGenerationTurnSequence,
							summary?.agentConversationPromptSubmissionAcceptance?.attemptedAtMs,
							summary?.automaticAgentFailureContinuation?.phase,
						]),
					)
					.digest("hex"),
			};
		},
		onParkedMainAgentTurnCompletion: (request, summary) => {
			deps.workspaceRegistry
				.getTerminalManagerForWorkspace(request.workspaceId)
				?.recordOwnedParkedMainAgentTurnCompletion(summary, request.hookEventCapturedAtEpochMs);
		},
		persistApplicationConfirmation: async (request, taskIncarnationCreatedAtEpochMs) => {
			const workspacePath =
				deps.workspaceRegistry.getWorkspacePathById(request.workspaceId) ??
				(await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(request.workspaceId))?.repoPath;
			if (!workspacePath) throw new Error("生命周期确认的工作区暂不可读。");
			const manager = await deps.ensureTerminalManagerForWorkspace(request.workspaceId, workspacePath);
			await persistHookReviewLifecycleApplicationInWorkspaceSnapshot({
				workspaceId: request.workspaceId,
				taskId: request.taskId,
				taskIncarnationCreatedAtEpochMs,
				deliveryIdempotencyKey: request.hookEventDeliveryIdempotencyKey,
				runtimeSessionIncarnationId: request.hookRuntimeSessionIncarnationId,
				readCurrentSummary: () => manager.getSummary(request.taskId),
			});
		},
		onApplicationConfirmed: async (
			request,
			notificationCandidateId,
			unacceptedPromptSubmissionIdObservedBeforeAdmission,
		) => {
			const board = await loadWorkspaceBoardById(request.workspaceId, { requireCompleteRead: true });
			if (
				!board.columns.some(
					(column) =>
						column.id !== "trash" &&
						column.cards.some(
							(card) =>
								!isTaskCardShelved(card) && (card.mainTaskConversationSessionId ?? card.id) === request.taskId,
						),
				)
			)
				return;
			const summary =
				findRuntimeSessionSummary(request.workspaceId, request.taskId) ??
				(await loadPersistedWorkspaceSessionsById(request.workspaceId, { requireCompleteRead: true }))[
					request.taskId
				];
			if (
				!summary ||
				summary.runtimeSessionIncarnationId !== request.hookRuntimeSessionIncarnationId ||
				summary.lastAppliedHookReviewLifecycleEventDelivery?.deliveryIdempotencyKey !==
					request.hookEventDeliveryIdempotencyKey ||
				(summary.agentResponseGenerationTurnStarted?.startedAt ?? 0) > request.hookEventCapturedAtEpochMs ||
				resolveSessionFacets(summary).userTurnKind !== "review" ||
				summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover
			)
				return;
			const promptSubmissionOrdering = resolveHookReviewLifecyclePromptSubmissionOrdering(
				summary,
				request.hookEventCapturedAtEpochMs,
				unacceptedPromptSubmissionIdObservedBeforeAdmission,
			);
			if (promptSubmissionOrdering === "unknown") throw new Error("同毫秒输入缺少受理前身份，通知对账保留待补证。");
			if (promptSubmissionOrdering === "superseded") return;
			await deps.runtimeStateHub.broadcastTaskReadyForReview(
				request.workspaceId,
				summary.taskConversationSessionMetadata?.workspaceTaskId ?? request.taskId,
				"review",
				{
					candidateId: notificationCandidateId,
					summary,
					finalMessage: request.metadata?.finalMessage ?? undefined,
					agentEventDeliveredLateToRuntimeByMilliseconds: Math.max(
						0,
						Date.now() - (request.hookEventCapturedAtEpochMs ?? Date.now()),
					),
				},
				{ requireDurableRegistration: true },
			);
		},
		warn: deps.warn,
	});
	const hooksApiDependenciesSharedByDirectAndSpooledHookIngest = {
		recoverableHookReviewLifecycleEventDeliveries,
		resolveCurrentTaskConversationSessionSummaryForLifecycle: async (
			workspaceId: string,
			summary: RuntimeTaskSessionSummary,
		) => {
			const board = await loadWorkspaceBoardById(workspaceId);
			const taskId = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
			const card = board.columns.flatMap((column) => column.cards).find((entry) => entry.id === taskId);
			return card
				? {
						...summary,
						taskConversationSessionMetadata: projectConversationSessionMetadataForMainSessionBinding(
							card,
							summary,
						),
					}
				: summary;
		},
		notifyPromptDraftUserPromptSubmitted: promptDraftUsageService.notifyUserPromptSubmitted,
		getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
		ensureTerminalManagerForWorkspace: deps.ensureTerminalManagerForWorkspace,
		broadcastRuntimeWorkspaceStateUpdated: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
		broadcastTaskReadyForReview: deps.runtimeStateHub.broadcastTaskReadyForReview,
		// Stop 边沿 → exploration thread graph 维护（B.2）。触发器自带四道闸，这里只交出边沿事实；
		// 绝不 await，判图要 fork 一个分身，压进 hook 响应路径会触发客户端硬超时。
		notifyExplorationThreadGraphAgentTurnStopped: explorationThreadGraphMaintenanceTrigger.notifyAgentTurnStopped,
		beforeContextCompaction: reflection.beforeHook.bind(reflection),
	};
	// spool 重放走同一套 hooks ingest，只是不再「先排空 spool」（它自己就是排空）。
	const hooksApiForHookEventsSpooledInAgentSessionPtyHost = createHooksApi({
		...hooksApiDependenciesSharedByDirectAndSpooledHookIngest,
		ingestsHookEventsReplayedFromAgentSessionPtyHostSpool: true,
	});
	deps.agentSessionPtyHostHookSpool?.bindSpooledHookIngestRequestApplier((spooledHookIngestRequest) =>
		hooksApiForHookEventsSpooledInAgentSessionPtyHost.ingest(spooledHookIngestRequest as RuntimeHookIngestRequest),
	);
	let recoveringWorkspaceLifecycleOperations = false;
	const recoverPendingWorkspaceLifecycleOperations = async () => {
		if (recoveringWorkspaceLifecycleOperations) return;
		recoveringWorkspaceLifecycleOperations = true;
		try {
			try {
				await duplicateProjectConsolidationService.recoverPending();
			} catch (error) {
				deps.warn(`重复项目合并恢复保留待查状态：${error instanceof Error ? error.message : String(error)}`);
			}
			for (const workspace of await listWorkspaceIndexEntries()) {
				try {
					await recoverableHookReviewLifecycleEventDeliveries.reconcileWorkspace(
						workspace.workspaceId,
						(request, boundary) =>
							hooksApiForHookEventsSpooledInAgentSessionPtyHost.ingestRecoverableLifecycleEvent(
								request,
								boundary,
							),
					);
					const directory = getWorkspaceDirectoryPath(workspace.workspaceId);
					const admissionStorageEvidence = await Promise.all(
						[directory, join(directory, "recoverable-hook-lifecycle-event-deliveries.json")].map(async (path) => {
							try {
								const entry = await stat(path);
								return [entry.dev, entry.ino, entry.mode, entry.size, entry.mtimeMs, entry.ctimeMs];
							} catch (error) {
								return (error as NodeJS.ErrnoException).code ?? "unreadable";
							}
						}),
					);
					await deps.agentSessionPtyHostHookSpool?.retryRetainedLifecycleEventsAfterAdmissionEvidenceChanges?.(
						workspace.workspaceId,
						createHash("sha256")
							.update(
								JSON.stringify([
									await getWorkspaceStateSnapshotReadFingerprintById(workspace.workspaceId),
									admissionStorageEvidence,
									await recoverableHookReviewLifecycleEventDeliveries.probeWorkspaceHookReviewLifecycleEventDeliveryAdmissionLockReadiness(
										workspace.workspaceId,
									),
								]),
							)
							.digest("hex"),
					);
				} catch (error) {
					deps.warn(
						`工作区 ${workspace.workspaceId} 的生命周期恢复等待补证：${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		} catch (error) {
			deps.warn(`生命周期事件恢复保留待查状态：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			recoveringWorkspaceLifecycleOperations = false;
		}
	};
	const workspaceLifecycleOperationRecoveryTimer = setInterval(
		() => void recoverPendingWorkspaceLifecycleOperations(),
		15_000,
	);
	workspaceLifecycleOperationRecoveryTimer.unref();
	void recoverPendingWorkspaceLifecycleOperations();

	let pauseAutomaticMainSessionHandoverForStoppedTask:
		| ((workspaceId: string, taskId: string) => Promise<void>)
		| undefined;
	let recordTaskEditorCreationStop: ((workspaceId: string, taskId: string) => Promise<void>) | undefined;
	let applyOwnedCommandExecutionPolicyForSessionStopRequest:
		| ((workspaceId: string, taskId: string, stopRequestScope?: TaskSessionStopRequestScope) => Promise<void>)
		| undefined;
	const runtimeApi = createRuntimeApi({
		requestDispatchAfterSwitch: (workspaceId, taskId) =>
			queuedTaskPromptDeliveryDispatcher.requestDispatchAttempt(workspaceId, taskId),
		recordManagedTaskPromptDeliveries: true,
		onTaskSessionStopRequested: async (workspaceId, taskId, stopRequestScope) => {
			try {
				await applyOwnedCommandExecutionPolicyForSessionStopRequest?.(workspaceId, taskId, stopRequestScope);
				await recordProgrammaticReviewExplicitUserStopObservations({
					workspaceId,
					workspaceTaskId: taskId,
					summaries: listProjectRuntimeSessionSummaries(workspaceId).filter(
						(summary) =>
							summary.taskId === taskId || summary.taskConversationSessionMetadata?.workspaceTaskId === taskId,
					),
				});
			} finally {
				await Promise.all([
					pauseAutomaticMainSessionHandoverForStoppedTask?.(workspaceId, taskId),
					recordTaskEditorCreationStop?.(workspaceId, taskId),
				]);
			}
		},
		getActiveWorkspaceId: deps.workspaceRegistry.getActiveWorkspaceId,
		getActiveRuntimeConfig: deps.workspaceRegistry.getActiveRuntimeConfig,
		loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
		setActiveRuntimeConfig: deps.workspaceRegistry.setActiveRuntimeConfig,
		getScopedTerminalManager,
		getScopedAcpTaskSessionService,
		peekScopedTerminalManager: (scope) => deps.workspaceRegistry.getTerminalManagerForWorkspace(scope.workspaceId),
		peekScopedAcpTaskSessionService: (scope) => acpTaskSessionServiceByWorkspaceId.get(scope.workspaceId) ?? null,
		resolveInteractiveShellCommand: deps.resolveInteractiveShellCommand,
		runCommand: deps.runCommand,
		broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
		broadcastNotificationLogUpdated: deps.runtimeStateHub.broadcastNotificationLogUpdated,
		broadcastRuntimeWorkspaceStateUpdated: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
		onGlobalConfigSaved: () => {
			invalidateLocalKanbanInstanceAdvertisedAgentSettingsCache();
			deps.runtimeStateHub.notifyPeerAccessSettingsChanged?.();
		},
		prepareForStateReset,
		getUpdateStatus: deps.getUpdateStatus,
		runUpdateNow: deps.runUpdateNow,
		requestPlannedHandoverRestartPreservingHostedAgentSessions,
		requestRuntimeStopTerminatingHostedAgentSessions,
		queuedTaskPromptDeliveryDispatcher,
		hasConfirmedTurnCompletion: (input) =>
			recoverableHookReviewLifecycleEventDeliveries.hasConfirmedTurnCompletion(input),
	});
	// 单飞恢复扫描只处理已登记的会话操作；无需浏览器保持打开。
	const reconcileConversationSessions = () => {
		void reflection.sweep(deps.workspaceRegistry.listManagedWorkspaces()).catch(() => undefined);
		void runtimeApi
			.reconcileTaskConversationSessionOperations()
			.catch((error: unknown) => logTuiFreezeError("侧会话恢复扫描失败", error));
	};
	const conversationSessionRecoveryTimer = setInterval(reconcileConversationSessions, 15_000);
	conversationSessionRecoveryTimer.unref();
	reconcileConversationSessions();
	const taskCommandExecutionApi = createTaskCommandExecutionService({
		onOwnedBackgroundWorkWaitingProjectionChanged: (workspaceId, taskId) => {
			columnAutoflow.reconsider(workspaceId, taskId);
			void deps.runtimeStateHub.broadcastRuntimeProjectsUpdated(null);
		},
		readOwner: async (workspaceId, taskId, execution, observationOnly) => {
			const workspacePath =
				deps.workspaceRegistry.getWorkspacePathById(workspaceId) ??
				(await listWorkspaceIndexEntries()).find((entry) => entry.workspaceId === workspaceId)?.repoPath;
			if (!workspacePath) return null;
			const state = await readOwnedCommandWorkspaceState(workspaceId, workspacePath, observationOnly);
			const card = state.board.columns.flatMap((column) => column.cards).find((item) => item.id === taskId);
			if (
				!card ||
				isTaskCardShelved(card) ||
				state.board.columns.find((column) => column.cards.some((item) => item.id === taskId))?.id === "trash"
			)
				return null;
			const conversationSessionId = resolveMainTaskConversationSessionId(card);
			if (
				(
					await createTaskConversationSessionOperationStore().read({ workspaceId, workspacePath })
				).explicitlyStoppedSessionIds.includes(conversationSessionId)
			)
				return null;
			const summary =
				findRuntimeSessionSummary(workspaceId, conversationSessionId) ?? state.sessions[conversationSessionId];
			const nativeSessionId = summary?.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
			const worktreePath = summary?.workspacePath ?? execution?.worktreeIdentity.realPath;
			if (!worktreePath) return null;
			return {
				taskId,
				taskIncarnationCreatedAtEpochMs: card.createdAt,
				conversationSessionId,
				nativeSessionId,
				worktreePath,
				summary: summary ?? null,
				isNativeInputSubmissionBusy: isStructuredConversationSession(summary)
					? (
							await getScopedAcpTaskSessionService({ workspaceId, workspacePath })
						).getTaskSessionInputSubmissionReadiness(conversationSessionId).isBusy
					: (deps.workspaceRegistry
							.getTerminalManagerForWorkspace(workspaceId)
							?.hasPendingProgrammaticTaskChatInputDelivery(
								conversationSessionId,
								execution?.resultDelivery?.resultId,
							) ?? false),
			};
		},
		park: async (record) => {
			const scope = {
				workspaceId: record.workspaceId,
				workspacePath:
					deps.workspaceRegistry.getWorkspacePathById(record.workspaceId) ?? record.worktreeIdentity.realPath,
			};
			const acp = await getScopedAcpTaskSessionService(scope);
			const conversationSessionId = record.originatingConversationSessionId;
			const service = isStructuredConversationSession(acp.getSummary(conversationSessionId))
				? acp
				: await getScopedTerminalManager(scope);
			const summary = service.getSummary(conversationSessionId);
			if (
				!summary ||
				summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover ||
				summary.agentNativeConversationSessionIdentity?.nativeSessionId !== record.originatingNativeSessionId ||
				(record.requiresOriginatingSessionBinding &&
					(summary.runtimeSessionIncarnationId ?? null) !== record.originatingRuntimeSessionIncarnationId)
			)
				return false;
			return service.parkTaskSessionAwaitingDispatchedBackgroundWork(conversationSessionId, {
				label: record.specification.label,
				owningCommandExecutionId: record.executionId,
			}).ok;
		},
		unpark: async (record) => {
			const scope = {
				workspaceId: record.workspaceId,
				workspacePath:
					deps.workspaceRegistry.getWorkspacePathById(record.workspaceId) ?? record.worktreeIdentity.realPath,
			};
			const acp = await getScopedAcpTaskSessionService(scope);
			if (isStructuredConversationSession(acp.getSummary(record.originatingConversationSessionId)))
				acp.unparkTaskSession(record.originatingConversationSessionId, record.executionId);
			else
				(await getScopedTerminalManager(scope)).unparkTaskSession(
					record.originatingConversationSessionId,
					record.executionId,
				);
		},
		deliver: async (record, validateBeforeTerminalWrite, settled) => {
			const workspacePath =
				deps.workspaceRegistry.getWorkspacePathById(record.workspaceId) ??
				(await listWorkspaceIndexEntries()).find((entry) => entry.workspaceId === record.workspaceId)?.repoPath;
			if (!workspacePath || !record.resultDelivery) throw new Error("所属执行缺少原工作区或冻结结果");
			const scope = { workspaceId: record.workspaceId, workspacePath };
			let summary = findRuntimeSessionSummary(record.workspaceId, record.originatingConversationSessionId);
			if (!summary || resolveSessionFacets(summary).liveness !== "live") {
				await validateBeforeTerminalWrite();
				summary ??=
					(await readOwnedCommandWorkspaceState(record.workspaceId, workspacePath)).sessions[
						record.originatingConversationSessionId
					] ?? null;
				summary = await resumeOwnedCommandResultSession(
					runtimeApi,
					scope,
					record,
					summary,
					validateBeforeTerminalWrite,
				);
			}
			return deliverOwnedCommandResultToActiveSession({
				record,
				scope,
				summary,
				transport: {
					getScopedTerminalManager,
					getScopedAcpTaskSessionService,
					loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
				},
				validateBeforeTerminalWrite,
				settled,
				warn: deps.warn,
			});
		},
		reconcileDelivery: (record) => {
			const manager = deps.workspaceRegistry.getTerminalManagerForWorkspace(record.workspaceId);
			const sessionId = record.originatingConversationSessionId;
			return reconcileOwnedCommandResultPromptDelivery(
				record,
				(id) => findRuntimeSessionSummary(record.workspaceId, id),
				{
					mayAttribute: (eventId) =>
						manager?.isAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(sessionId, eventId) ===
						false,
					remember: (eventId) =>
						manager?.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(sessionId, eventId),
				},
			);
		},
		readReadinessTimeoutObservedAtEpochMs: readOwnedCommandResultReadinessTimeoutObservedAtEpochMs,
		readDeliveryRecoveryEvidenceSha256: async (record, purpose) => {
			const summary = findRuntimeSessionSummary(record.workspaceId, record.originatingConversationSessionId);
			const terminalManager = deps.workspaceRegistry.getTerminalManagerForWorkspace(record.workspaceId);
			const observesCodexPromptReadiness = purpose === "retry_before_write" && summary?.agentId === "codex";
			const codexProgrammaticWriteReadiness = observesCodexPromptReadiness
				? ((await terminalManager?.observeCodexProgrammaticWriteReadinessForOwnedResultRecovery(
						record.originatingConversationSessionId,
					)) ?? null)
				: undefined;
			const workspacePath =
				deps.workspaceRegistry.getWorkspacePathById(record.workspaceId) ??
				(await listWorkspaceIndexEntries()).find((entry) => entry.workspaceId === record.workspaceId)?.repoPath;
			const acpInputSubmissionReadiness =
				workspacePath && isStructuredConversationSession(summary)
					? (
							await getScopedAcpTaskSessionService({ workspaceId: record.workspaceId, workspacePath })
						).getTaskSessionInputSubmissionReadiness(record.originatingConversationSessionId)
					: null;
			let submissionEvidence: unknown = null;
			if (purpose === "reconcile_submission" && record.resultDelivery) {
				const { managed, entry } = await observeOwnedCommandResultSubmission(
					record,
					record.resultDelivery.resultId,
				);
				submissionEvidence = {
					// 老版本从未查过完整 Claude 结果。即使转录静止也给未知结果一次补证机会。
					...(summary?.agentId === "claude" ? { ownedResultTranscriptReconciliationVersion: 1 } : {}),
					sendPhase: entry?.codex_native_prompt_delivery_operation?.sendPhase,
					acceptance: entry?.codex_native_prompt_delivery_operation?.historicalAcceptanceEvidence,
					receipt: entry?.terminal_delivery_status,
					managedReceipt: managed?.managedDelivery?.terminalDeliveryReceipt,
				};
			}
			const transcriptPath = summary?.agentNativeConversationSessionIdentity?.transcriptPath;
			let transcriptObservation: { size: number; modifiedAtEpochMs: number } | null = null;
			if (transcriptPath) {
				try {
					const metadata = await stat(transcriptPath);
					transcriptObservation = { size: metadata.size, modifiedAtEpochMs: metadata.mtimeMs };
				} catch {
					/* 读取缺证仍保留 unknown。 */
				}
			}
			return createHash("sha256")
				.update(
					JSON.stringify({
						nativeSessionId: summary?.agentNativeConversationSessionIdentity?.nativeSessionId,
						// Codex 使用当前可写状态，管理器重建不会因输入计数重置而补发预算。
						...(observesCodexPromptReadiness
							? {
									codexProgrammaticWriteReadiness,
									nativeControlAvailable: summary.codexNativeSessionControlEndpoint != null,
								}
							: {
									humanInputMutationSequence: terminalManager?.getTaskHumanTerminalInputMutationSequenceNumber(
										record.originatingConversationSessionId,
									),
									runtimeSessionIncarnationId: summary?.runtimeSessionIncarnationId,
									endpoint: summary?.codexNativeSessionControlEndpoint,
								}),
						sessionFacets: summary ? resolveSessionFacets(summary) : null,
						acpInputSubmissionReadiness,
						transcriptObservation,
						acceptedPrompt: observesCodexPromptReadiness
							? summary.agentConversationPromptSubmissionAcceptance?.eventId
							: summary?.agentConversationPromptSubmissionAcceptance,
						submissionEvidence,
					}),
				)
				.digest("hex");
		},
		listWorkspaceIds: async () => (await listWorkspaceIndexEntries()).map((entry) => entry.workspaceId),
		warn: deps.warn,
	});
	applyOwnedCommandExecutionPolicyForSessionStopRequest = (workspaceId, taskId, stopRequestScope) =>
		stopRequestScope === "current_agent_turn"
			? taskCommandExecutionApi.handleOwnerSessionInterrupt(workspaceId, taskId)
			: taskCommandExecutionApi.cancelForTask(workspaceId, taskId);
	const stopObservingOwnedCommandExecutionOwnerSessionInterrupts =
		observeOwnerSessionInterruptBeforeOwnedCommandExecutionTerminalInterrupt(
			taskCommandExecutionApi.handleOwnerSessionInterrupt,
		);

	// 跨实例认领：所属实例侧的迁出服务与来访实例侧的认领作业。两者都在 runtime 启动监听后恢复未结束的记录。
	const peerTaskReleaseApi = createPeerTaskReleaseService({
		listTaskSessionSummariesLiveInRuntimeProcessMemory: listProjectRuntimeSessionSummaries,
		stopTaskConversationSession: async (scope, taskConversationSessionId) => {
			// 等进程确实退出（托管会话同样经这条路径），再由迁出服务按进程代次复核。
			const hadLiveProcessInThisRuntime = listProjectRuntimeSessionSummaries(scope.workspaceId).some(
				(summary) => summary.taskId === taskConversationSessionId && summary.pid !== null,
			);
			const stopped = await runtimeApi.stopTaskSession(scope, {
				taskId: taskConversationSessionId,
				confirmProcessExit: true,
			});
			if (stopped.ok) return { error: null };
			if (stopped.error) return { error: stopped.error };
			// ok:false 不一定带 error：本 runtime 里有这条会话的进程、却没拿到退出证据，按失败处理，冻结不能继续。
			// 本 runtime 里根本没有它的进程（从没启动过、早已退出）时没有可停的东西；别处（另一个 runtime、
			// 还没接回的托管会话）的进程由迁出服务按持久化摘要里的 pid 逐个复核退出。
			if (hadLiveProcessInThisRuntime) return { error: "没能确认会话进程已经退出。" };
			return { error: null };
		},
		resolveWorkspacePathById: async (workspaceId) =>
			(await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId))?.repoPath ?? null,
		readQueuedTaskPromptDeliveryStatesBySessionId: async (workspaceId) =>
			(await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId)).entriesByTaskId,
		broadcastRuntimeWorkspaceStateUpdated: (workspaceId, workspacePath) =>
			deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated(workspaceId, workspacePath),
		warn: deps.warn,
		// 冻结时取主会话的计划正文与最后一条回复，认领方的主会话 fallback 成全新会话时交给新会话。
		collectTaskMainSessionHandoverMaterial,
		// 冻结时随材料带上来源卡的一度关系邻域（只读快照）。
		readSourceTaskRelationNeighborhood: async (task) =>
			await createWorkUnitRelationReadApi({
				readRecordedInterWorkUnitRelationProjection:
					readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
				getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
				readLatestNotificationSummaryTextOfTaskCard:
					readLatestNotificationSummaryTextOfTaskCardFromNotificationLifecycleArchive,
				readKanbanInstanceIdentitiesForRelationPresentation,
			}).getRelationNeighborhoodSummary({
				workUnit: {
					workUnitSelectorKind: "kanban_board_card_by_qualified_reference",
					kanbanBoardCard: { workUnitType: "kanban_board_card", ...task },
				},
			}),
	});
	const workUnitRelationAssertionWriteApi = createWorkUnitRelationAssertionWriteApi({
		readRecordedInterWorkUnitRelationProjection:
			readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
		runInterWorkUnitRelationLedgerClientOperation:
			runInterWorkUnitRelationLedgerClientOperationOfActiveKanbanRuntimeLiveCapture,
		getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
	});
	const peerTaskClaimApi = createPeerTaskClaimService({
		broadcastRuntimeWorkspaceStateUpdated: (workspaceId, workspacePath) =>
			deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated(workspaceId, workspacePath),
		warn: deps.warn,
		// 认领来的卡在激活前一直被围栏，本机不可能有它的活进程；内存里若已有同号的空条目（例如打开过卡片详情），
		// 用导入的摘要覆盖，否则下次整体落盘会把导入的会话冲掉。仍有活进程的条目保留不动。
		hydrateImportedTaskSessionSummaries: async (workspaceId, workspacePath, sessions) => {
			const manager = await deps.ensureTerminalManagerForWorkspace(workspaceId, workspacePath);
			manager.hydrateFromRecord(
				Object.fromEntries(
					Object.entries(sessions).filter(([taskId]) => {
						const existing = manager.getSummary(taskId);
						return !existing || existing.pid === null;
					}),
				),
			);
		},
		// findings 只能经 exploratory-api 的写点写入（第七个写点：跨实例认领导入）。
		importExploratoryFindingsFromPeerInstanceClaim: (workspaceId, input) =>
			exploratoryApi.importFindingsFromPeerInstanceClaim(workspaceId, input),
		// 来源上已生效、两端都认领到本机的断言型关系经认领导入写入方路径（确认矩阵 M29）重建。
		importSourceEffectiveReferenceRelationAtPeerTaskClaim: (input) =>
			workUnitRelationAssertionWriteApi.importSourceEffectiveReferenceRelationAtPeerTaskClaim(input),
		// 导出 Task Capsule v1 时复用本机交接材料、关系邻域与创始来源读取器。
		collectTaskMainSessionHandoverMaterial,
		readSourceTaskRelationNeighborhood: async (task) =>
			await createWorkUnitRelationReadApi({
				readRecordedInterWorkUnitRelationProjection:
					readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
				getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
				readLatestNotificationSummaryTextOfTaskCard:
					readLatestNotificationSummaryTextOfTaskCardFromNotificationLifecycleArchive,
				readKanbanInstanceIdentitiesForRelationPresentation,
			}).getRelationNeighborhoodSummary({
				workUnit: {
					workUnitSelectorKind: "kanban_board_card_by_qualified_reference",
					kanbanBoardCard: { workUnitType: "kanban_board_card", ...task },
				},
			}),
		readSourceTaskCreationOrigin: async (task) => {
			const workspacePath =
				(await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(task.workspaceId))?.repoPath ??
				deps.workspaceRegistry.getWorkspacePathById(task.workspaceId);
			if (!workspacePath) return null;
			const result = await createWorkUnitRelationReadApi({
				readRecordedInterWorkUnitRelationProjection:
					readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
				getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
				readLatestNotificationSummaryTextOfTaskCard:
					readLatestNotificationSummaryTextOfTaskCardFromNotificationLifecycleArchive,
				readKanbanInstanceIdentitiesForRelationPresentation,
			}).getTaskCreationOrigin(
				{ workspaceId: task.workspaceId, workspacePath },
				{
					taskId: task.taskId,
					taskIncarnationCreatedAtEpochMs: task.taskIncarnationCreatedAtEpochMs,
				},
			);
			return result.taskCreationOrigin;
		},
	});
	const taskMainSessionHandoverApi = createTaskMainSessionHandoverCoordinator({
		getAcpTaskSessionService: getScopedAcpTaskSessionService,
		getTerminalManager: getScopedTerminalManager,
		hasConfirmedTurnCompletion: (input) =>
			recoverableHookReviewLifecycleEventDeliveries.hasConfirmedTurnCompletion(input),
		loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
		startTaskSession: (scope, input, context) =>
			runtimeApi.startTaskSession(scope, input, undefined, undefined, context),
		sendTaskChatMessage: (scope, input, evidence) => runtimeApi.sendTaskChatMessage(scope, input, evidence),
		serializer: taskCardActionPerTaskCommandSerializer,
		runCommand: deps.runCommand,
		warn: deps.warn,
		broadcastState: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
		userIntentContextProvider: createDeterministicHandoverUserIntentContextProvider({
			listProjectSessions: async (workspaceId) => {
				const persistedSessions = await loadPersistedWorkspaceSessionsById(workspaceId).catch(() => ({}));
				const merged: Record<string, RuntimeTaskSessionSummary> = { ...persistedSessions };
				for (const liveSummary of listProjectRuntimeSessionSummaries(workspaceId)) {
					const persisted = merged[liveSummary.taskId];
					if (
						persisted?.agentNativeConversationSessionIdentity &&
						!liveSummary.agentNativeConversationSessionIdentity &&
						liveSummary.startedAt === null
					) {
						continue;
					}
					merged[liveSummary.taskId] = liveSummary;
				}
				return merged;
			},
		}),
	});
	pauseAutomaticMainSessionHandoverForStoppedTask = taskMainSessionHandoverApi.pauseForExplicitStop;

	const independentTaskCreationApi = createIndependentTaskCreationService({
		findSession: findRuntimeSessionSummary,
		listSessions: listProjectRuntimeSessionSummaries,
		broadcastState: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
	});
	const taskIndexingSupportApi = createTaskIndexingSupportRuntimeService({
		listLiveSessionSummaries: listProjectRuntimeSessionSummaries,
		loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
		broadcastState: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
		referenceAssertionWritePort: workUnitRelationAssertionWriteApi,
	});
	const searchWorkspaceEvidence = createWorkspaceEvidenceSearch(listProjectRuntimeSessionSummaries);
	const taskLookupConversationApi = createTaskLookupConversationService({
		hotLookup:
			persistentLocalInstanceIdentity &&
			process.env.KANBAN_HOT_LOOKUP_INSTANCE_ID === persistentLocalInstanceIdentity.persistentKanbanInstanceId
				? createHotTaskLookup()
				: undefined,
		storageDirectoryPath: join(getRuntimeHomePath(), "task-lookup-conversations"),
		runtimeProcessInstanceId: runtimeProcessInstanceHeartbeat.runtimeProcessInstanceId,
		readRuntimeOwnerLiveness: readRuntimeProcessInstanceLiveness,
		collectMaterials: (workspaceId, options) =>
			collectTaskIndexingMaterials({
				workspaceId,
				listLiveSessionSummaries: listProjectRuntimeSessionSummaries,
				...options,
				readSessionIntentMaterial: readTaskSessionIntentMaterial,
			}),
		getExecutorSettings: readTaskAssistanceModelProviderRoutingSettings,
		getContext: async (workspaceId, materials) =>
			buildTaskLookupCurrentContextMetadata(workspaceId, materials, Date.now()),
		executeAgent: executeTaskAnalysisApi,
		onConversationUpdated: deps.runtimeStateHub.broadcastTaskLookupConversationUpdated,
	});
	const createWorkspaceControlApi = () =>
		createWorkspaceApi({
			ensureTerminalManagerForWorkspace: deps.ensureTerminalManagerForWorkspace,
			loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
			broadcastRuntimeWorkspaceStateUpdated: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
			broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
			buildWorkspaceStateSnapshot: deps.workspaceRegistry.buildWorkspaceStateSnapshot,
			listProjectRuntimeSessionSummaries,
			onQueuedTaskPromptDeliveriesRewrittenForTasksRemovedFromBoard: (workspaceId, snapshot) => {
				void queuedTaskPromptDeliveryDispatcher.notifyQueueRewrittenOutsideDispatcher(workspaceId, snapshot);
			},
		});
	const createTaskCardActions = (workspaceApi: RuntimeTrpcContext["workspaceApi"]) =>
		createTaskCardActionApi({
			assertTrialStart: (workspace, id, op, card) => authenticateChair?.trial?.assertStart(workspace, id, op, card),
			runtimeApi,
			loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
			workspaceApi,
			broadcastRuntimeWorkspaceStateUpdated: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
			broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
			findInitiativeById: initiativeStore.readById,
			findTaskSessionSummaryLiveInRuntimeProcessMemory: findRuntimeSessionSummary,
			listTaskSessionSummariesLiveInRuntimeProcessMemory: listProjectRuntimeSessionSummaries,
			taskCardActionPerTaskCommandSerializer,
			// 永久删除丢掉排队 prompt 后立刻让出队引擎重读，不等兜底 sweep（与 saveState 差集清理同一个钩子）。
			onQueuedTaskPromptDeliveriesDiscardedForPermanentlyDeletedTaskCards: (workspaceId, snapshot) => {
				void queuedTaskPromptDeliveryDispatcher.notifyQueueRewrittenOutsideDispatcher(workspaceId, snapshot);
			},
			// 所有进 Done 的入口共用的 Post-Deploy Verification 门禁（未勾项必须带原因）。
			postDeployVerificationDoneEntryGate: {
				authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone: (input) =>
					authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone({
						...input,
						loadCurrentBoardTasks: () => readVerificationBoard(input.workspaceId),
					}),
				finalizePostDeployVerificationClosureAfterTaskCardMovedIntoDone,
				revokePostDeployVerificationDoneEntryAuthorizationAfterMoveIntoDoneFailed,
			},
			// 跨实例认领而来的卡在本机移入 Done 或永久删除时，异步同步终态给来源实例 A（D3 推荐方案）。
			onClaimedTaskCardReachedTerminalState: (event) =>
				peerTaskClaimApi.notifyClaimedTaskReachedTerminalState(event),
		});

	const backlogTaskStartReadinessRecovery = createBacklogTaskStartReadinessRecovery({
		resolveScope: async (record) => {
			const { kanbanBoardCardIdentityCandidates } =
				await taskEditorCreationRelationReadApi.resolveKanbanBoardCardIdentityByBareTaskId({
					bareTaskId: record.taskId,
				});
			const matches = kanbanBoardCardIdentityCandidates.filter(
				(candidate) =>
					candidate.kanbanBoardCard.taskIncarnationCreatedAtEpochMs === record.taskIncarnationCreatedAtEpochMs &&
					(candidate.workspaceIdsUsedByTaskIncarnation?.includes(record.workspaceId) ||
						candidate.kanbanBoardCard.workspaceId === record.workspaceId) &&
					candidate.permanentlyRemovedFromBoardAt === null,
			);
			if (matches.length !== 1) return null;
			const workspaceId = matches[0]?.kanbanBoardCard.workspaceId;
			const workspacePath = workspaceId ? deps.workspaceRegistry.getWorkspacePathById(workspaceId) : null;
			return workspaceId && workspacePath ? { workspaceId, workspacePath } : null;
		},
		resume: async (scope, record, assertStillOpen) => {
			if (scope.workspaceId !== record.workspaceId) {
				const migrated = await taskCardActionPerTaskCommandSerializer.runTaskCardActionCommandSeriallyForTaskCards(
					scope.workspaceId,
					[record.taskId],
					() => transferBacklogTaskStartReadinessIntentAfterMigration(scope, record),
				);
				if (!migrated) return;
				record = migrated;
			}
			return await createTaskCardActions(
				createWorkspaceControlApi(),
			).startTaskCardAgentSessionMovingItIntoInProgress(
				scope,
				{
					...record.acceptedStartRequest,
					confirmInitialPromptRecovery: undefined,
					discardPriorAgentConversationAndStartFresh: undefined,
					overrideUnmetBacklogTaskStartConditions: record.previousWorkspaceIds.length
						? undefined
						: record.acceptedStartRequest.overrideUnmetBacklogTaskStartConditions,
					resumeBacklogTaskStartReadinessOperationId: record.review.operationId,
				},
				record.acceptedRequestOriginEvidence,
				assertStillOpen,
			);
		},
		warn: deps.warn,
	});

	const taskEditorCreationRelationReadApi = createWorkUnitRelationReadApi({
		readRecordedInterWorkUnitRelationProjection:
			readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
		getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
		readLatestNotificationSummaryTextOfTaskCard:
			readLatestNotificationSummaryTextOfTaskCardFromNotificationLifecycleArchive,
	});
	const taskEditorCreationSubmissionApi = createTaskEditorCreationSubmissionService({
		onStatusChanged: () => {
			void deps.runtimeStateHub.broadcastRuntimeProjectsUpdated(null);
		},
		resolveCreationSettings: async (scope, card) =>
			resolveWebTaskCreationSettings(
				scope.workspacePath,
				card,
				await deps.workspaceRegistry.loadScopedRuntimeConfig(scope),
			),
		findSession: findRuntimeSessionSummary,
		resolveIdentity: async (workspaceId, card) => {
			const { kanbanBoardCardIdentityCandidates } =
				await taskEditorCreationRelationReadApi.resolveKanbanBoardCardIdentityByBareTaskId({ bareTaskId: card.id });
			const matches = kanbanBoardCardIdentityCandidates.filter((candidate) => {
				const canonical = candidate.canonicalKanbanBoardCard ?? candidate.kanbanBoardCard;
				const originalProjectPath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
				return (
					canonical.workspaceId === workspaceId ||
					candidate.kanbanBoardCard.workspaceId === workspaceId ||
					(originalProjectPath !== null &&
						candidate.previousWorkspaceRepositoryPaths?.includes(originalProjectPath))
				);
			});
			if (matches.length > 1) throw new TaskIncarnationIdentityConflictError("任务身份不唯一，未执行旧创建提交。");
			const identity = matches[0];
			return identity
				? {
						workspaceId: identity.kanbanBoardCard.workspaceId,
						taskIncarnationCreatedAtEpochMs: identity.kanbanBoardCard.taskIncarnationCreatedAtEpochMs,
						permanentlyRemoved: identity.permanentlyRemovedFromBoardAt !== null,
						workspaceIdsUsedByTaskIncarnation: identity.workspaceIdsUsedByTaskIncarnation,
					}
				: null;
		},
		persistCard: (scope, card, evidence, resolvedStartupSettings) =>
			createWorkspaceControlApi().persistNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart(
				scope,
				{
					newBacklogTaskCardsCreatedFromWebUi: [card],
					boardMutationInitiatorOfNewBacklogTaskCards: "web_ui_user_gesture",
				},
				evidence,
				resolvedStartupSettings,
			),
		applyAcceptedRelations: (input, acceptedAuthorization) =>
			applyReferenceRelationModelingChanges(
				{
					readRecordedInterWorkUnitRelationProjection:
						readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
					runInterWorkUnitRelationLedgerClientOperation:
						runInterWorkUnitRelationLedgerClientOperationOfActiveKanbanRuntimeLiveCapture,
					getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
				},
				input,
				acceptedAuthorization,
			),
		startAgent: (scope, card, record, beforeAgentProcessLaunch) =>
			createTaskCardActions(createWorkspaceControlApi()).startTaskCardAgentSessionMovingItIntoInProgress(
				scope,
				{
					taskId: card.id,
					expectedTaskIncarnationCreatedAtEpochMs: card.createdAt,
					boardMutationInitiator: "web_ui_user_gesture",
					agentTerminalGeometryForTaskSessionSpawn: record.request.agentTerminalGeometryForTaskSessionSpawn,
				},
				record.acceptedUserAuthorization?.requestOriginActorEvidence ?? {
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
				},
				beforeAgentProcessLaunch,
				record.status.acceptedAtEpochMs,
			),
		readDependencyFingerprint: async (record) => {
			const [config, identities, executableDirectories] = await Promise.all([
				deps.workspaceRegistry.loadScopedRuntimeConfig({
					workspaceId: record.status.workspaceId,
					workspacePath: record.workspacePath,
				}),
				Promise.all(
					[
						record.request.newTaskCard.id,
						...record.request.referenceRelationDrafts.flatMap((draft) =>
							draft.counterpartWorkUnit.workUnitType === "kanban_board_card"
								? [draft.counterpartWorkUnit.taskId]
								: [],
						),
					].map((bareTaskId) =>
						taskEditorCreationRelationReadApi.resolveKanbanBoardCardIdentityByBareTaskId({ bareTaskId }),
					),
				),
				Promise.all(
					(process.env.PATH ?? "")
						.split(delimiter)
						.filter(Boolean)
						.map(async (path) => {
							try {
								const info = await stat(path);
								return [path, info.mtimeMs];
							} catch {
								return [path, "不可读"];
							}
						}),
				),
			]);
			const agentBinary = getRuntimeAgentCatalogEntry(
				record.request.newTaskCard.agentId ?? config.selectedAgentId ?? "codex",
			)?.binary;
			const executableFiles = agentBinary
				? await Promise.all(
						(process.env.PATH ?? "")
							.split(delimiter)
							.filter(Boolean)
							.map(async (path) => {
								try {
									const info = await stat(join(path, agentBinary));
									return [path, info.mtimeMs, info.mode, info.size];
								} catch {
									return [path, "不可用"];
								}
							}),
					)
				: [];
			const liveSession = findRuntimeSessionSummary(
				record.status.workspaceId,
				resolveMainTaskConversationSessionId(record.request.newTaskCard),
			);
			return [
				{
					selectedAgentId: config.selectedAgentId,
					selectedShortcutLabel: config.selectedShortcutLabel,
					agentAutonomousModeEnabled: config.agentAutonomousModeEnabled,
					ompAgentSessionTransportForNewTasks: config.ompAgentSessionTransportForNewTasks,
					shortcuts: config.shortcuts,
				},
				identities,
				executableDirectories,
				executableFiles,
				liveSession,
			];
		},
		warn: deps.warn,
	});
	recordTaskEditorCreationStop = async (workspaceId, taskId) => {
		const board = await loadWorkspaceBoardById(workspaceId);
		const card = board.columns
			.flatMap((column) => column.cards)
			.find((entry) => entry.id === taskId || resolveMainTaskConversationSessionId(entry) === taskId);
		if (card) await recordTaskEditorCreationExplicitStop(workspaceId, card.id, card.createdAt);
	};
	const taskForTrial = async (workspace: string, id: string) => {
		const selected = trial?.installation.trial?.task;
		const live = findRuntimeSessionSummary(workspace, id);
		if (
			!selected ||
			workspace !== selected.workspaceId ||
			id === selected.taskId ||
			live?.taskConversationSessionMetadata?.workspaceTaskId
		)
			return live?.taskConversationSessionMetadata?.workspaceTaskId ?? id;
		const sessions = await loadPersistedWorkspaceSessionsById(workspace, { requireCompleteRead: true });
		return sessions[id]?.taskConversationSessionMetadata?.workspaceTaskId ?? id;
	};
	const createTrpcContext = async (
		req: IncomingMessage,
		peerKanbanInstanceAccessorPrincipal: PeerKanbanInstanceAccessorPrincipal | null = null,
	): Promise<RuntimeTrpcContext> => {
		const requestUrl = new URL(req.url ?? "/", "http://localhost");
		const marked = req.headers[chairHeader] !== undefined;
		if (marked && (!authenticateChair || peerKanbanInstanceAccessorPrincipal || !allowChairTransport(req)))
			throw new TRPCError({ code: "FORBIDDEN" });
		const scope = await resolveWorkspaceScopeFromRequest(req, requestUrl);
		// taskCardActionApi 与自动收尾复用同一份 runtimeApi 的起停和投递漏斗。
		const workspaceApi = createWorkspaceControlApi();
		const browserViewingPeerKanbanInstanceProjectHeader =
			req.headers[BROWSER_VIEWING_PEER_KANBAN_INSTANCE_PROJECT_REQUEST_HEADER_NAME];
		const quotaObserverTokenHeaderRaw = req.headers[KANBAN_QUOTA_OBSERVER_CAPABILITY_TOKEN_HEADER_NAME];
		const quotaObserverTokenFromHeader =
			typeof quotaObserverTokenHeaderRaw === "string"
				? quotaObserverTokenHeaderRaw
				: Array.isArray(quotaObserverTokenHeaderRaw)
					? quotaObserverTokenHeaderRaw[0]
					: undefined;
		const quotaObserverTokenFromBearer = extractBearerToken(req.headers.authorization);
		const quotaObserverCapabilityTokenAuthorized =
			!peerKanbanInstanceAccessorPrincipal &&
			(subscriptionQuotaForecastService.validateObserverCapabilityToken(quotaObserverTokenFromHeader) ||
				subscriptionQuotaForecastService.validateObserverCapabilityToken(quotaObserverTokenFromBearer));
		const requestPasscodeSessionCookieToken = extractSessionTokenFromCookie(req.headers.cookie);
		const authenticatedViaBrowserPasscodeSession =
			requestPasscodeSessionCookieToken !== null && validateSession(requestPasscodeSessionCookieToken);
		// R1：无论本机还是远程，凡仅携内部 CLI bearer token（且非浏览器会话 Cookie）均判定为 CLI 身份。
		const authenticatedViaInternalCliTokenOnly =
			!authenticatedViaBrowserPasscodeSession &&
			quotaObserverTokenFromBearer !== null &&
			validateInternalToken(quotaObserverTokenFromBearer);
		const hasVerifiedBrowserUiSessionCookie =
			isRemoteMode && isPasscodeEnabled()
				? authenticatedViaBrowserPasscodeSession
				: hasValidLocalBrowserUiSessionCookie(req.headers.cookie);
		const requestHasBrowserOriginHeaders = hasBrowserRequestOriginHeaders(req.headers);
		const hasTrustedBrowserOriginForQuota =
			requestHasBrowserOriginHeaders && isTrustedBrowserOriginForQuotaControlPlane(req);
		const webUiPageLoadRequestOriginNonceBrowserSessionBound =
			!peerKanbanInstanceAccessorPrincipal &&
			isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound(
				req.headers[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME],
			);
		if (
			marked &&
			(!authenticatedViaInternalCliTokenOnly ||
				requestHasBrowserOriginHeaders ||
				hasVerifiedBrowserUiSessionCookie ||
				req.headers.cookie !== undefined ||
				req.headers[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME] !== undefined ||
				req.headers[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME] !== undefined ||
				browserViewingPeerKanbanInstanceProjectHeader !== undefined)
		)
			throw new TRPCError({ code: "FORBIDDEN" });
		const chair = marked ? authenticateChair?.authenticate(req.headers[chairHeader]) : undefined;
		return {
			chair,
			isLoopbackRequest: isLocalChatRequest(req),
			getNativeChatAvailability,
			getCodexNativeChatAvailability: (cwd) => getNativeChatAvailability("codex", cwd),
			targetsNativeChat: (workspaceId, target) =>
				targetsNativeChat(workspaceId, target, (id) =>
					acpTaskSessionServiceByWorkspaceId.get(workspaceId)?.getSummary(id),
				),
			isManagedTask: authenticateChair
				? async (workspace, id) =>
						authenticateChair?.isManaged(workspace, await taskForTrial(workspace, id)) ?? true
				: undefined,
			requestedWorkspaceId: scope.requestedWorkspaceId,
			browserViewingPeerKanbanInstanceProjectId:
				!peerKanbanInstanceAccessorPrincipal &&
				typeof browserViewingPeerKanbanInstanceProjectHeader === "string" &&
				looksLikePeerKanbanInstanceQualifiedWorkspaceId(browserViewingPeerKanbanInstanceProjectHeader)
					? browserViewingPeerKanbanInstanceProjectHeader
					: null,
			taskCommandExecutionApi,
			dailyWorkProgressStatisticsApi: peerKanbanInstanceAccessorPrincipal
				? dailyWorkProgressStatisticsService
				: localCallerDailyWorkProgressStatisticsApi,
			claudeAccountUsageMonitorApi: claudeAccountUsageMonitorService,
			reflection,
			cockpit,
			registerCockpitSource:
				(chair || deps.cockpitWriteGrant) && deps.cockpitProviders
					? async (input) => {
							const producer = chair && !("producer" in input) ? undefined : deps.cockpitWriteGrant?.(req);
							const grant = chair ? chair.cockpit(producer) : producer;
							if (!grant || !deps.cockpitProviders || (deps.chair && !chair && grant.role === "chair"))
								throw new TRPCError({ code: "FORBIDDEN" });
							return registerSource(input, grant, deps.cockpitProviders);
						}
					: undefined,
			onCockpitSourceChange: cockpit.invalidate,
			askTaskQuestion: (scope, caller, input) =>
				taskQuestion(
					scope,
					caller,
					input,
					listProjectRuntimeSessionSummaries(scope.workspaceId).find(
						(s) => s.taskId === caller.actorKanbanTaskConversationSessionId,
					) ?? null,
				),
			chiefConversation: trial?.connection ?? deps.chiefConversation,
			trial,
			checkTrialMessage: authenticateChair?.trial
				? async (workspace, id, text) =>
						authenticateChair?.trial?.assertMessage(workspace, await taskForTrial(workspace, id), text)
				: undefined,
			checkTrialRetry: authenticateChair?.trial
				? (workspace, id, entry) => authenticateChair?.trial?.assertRetry(workspace, id, entry) ?? Promise.resolve()
				: undefined,
			cockpitSessionId: webUiPageLoadRequestOriginNonceBrowserSessionBound
				? createHash("sha256")
						.update(String(req.headers[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]))
						.digest("hex")
				: undefined,
			dispatchedWorkMonitoringApi: dispatchedWorkMonitoringService.api,
			readDeviceActivity: (query) => readDeviceActivity(query, resources),
			deviceUsageApi: {
				getOverview: readUsageOverview,
				readLocal: readDeviceUsage,
				checkClaudeActivity: claudeAccountUsageMonitorService.checkLocalActivity,
			},
			taskIndexingSupportApi,
			taskLookupConversationApi,
			searchWorkspaceEvidence,
			readDeploymentEvidence,
			queryTaskDeployment: (input, signal) =>
				queryTaskDeployment(
					input,
					async () =>
						(await deps.workspaceRegistry.buildProjectsPayloadWithTtlCachedRuntimeProjectAvailability(null))
							.projects,
					signal,
				),
			searchTaskEvidence: async (input, signal) =>
				searchTaskEvidence(
					input,
					(await deps.workspaceRegistry.buildProjectsPayloadWithTtlCachedRuntimeProjectAvailability(null))
						.projects,
					searchWorkspaceEvidence,
					signal,
				),
			workspaceScope: scope.workspaceScope,
			peerKanbanInstanceAccessorPrincipal,
			emptyHttpPost:
				req.method === "POST" && req.headers["content-length"] === "0" && !req.headers["transfer-encoding"],
			peerCockpitBrowserSession:
				peerKanbanInstanceAccessorPrincipal && typeof req.headers[PEER_COCKPIT_BROWSER_HEADER] === "string"
					? req.headers[PEER_COCKPIT_BROWSER_HEADER]
					: undefined,
			peerVerifiedPublicMainBrowser:
				peerKanbanInstanceAccessorPrincipal?.permissionLevel === "act_as_user" &&
				req.headers[PEER_PUBLIC_MAIN_BROWSER_HEADER] === "1",
			peerVerifiedHandoverBrowser:
				peerKanbanInstanceAccessorPrincipal?.permissionLevel === "act_as_user" &&
				req.headers[PEER_HANDOVER_BROWSER_HEADER] === "1",
			quotaObserverCapabilityTokenAuthorized,
			webUiPageLoadRequestOriginNonceBrowserSessionBound,
			hasVerifiedBrowserUiSessionCookie,
			hasTrustedBrowserOriginForQuotaControlPlane: hasTrustedBrowserOriginForQuota,
			authenticatedViaInternalCliTokenOnly,
			hasBrowserRequestOriginHeaders: requestHasBrowserOriginHeaders,
			// 来访实例的页面 nonce 与 CLI 声明头指向它自己的本地状态，在本机解析会误归到撞号的卡：一律不采信。
			kanbanRequestOriginActorEvidence: peerKanbanInstanceAccessorPrincipal
				? {
						decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
						webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
						// 握手前（未绑定来访实例）只有握手本身能通过基座守卫，那时没有可记录的来源。
						...(peerKanbanInstanceAccessorPrincipal.accessorPersistentKanbanInstanceId === null
							? {}
							: {
									peerKanbanInstanceRequestOrigin: {
										originPersistentKanbanInstanceId:
											peerKanbanInstanceAccessorPrincipal.accessorPersistentKanbanInstanceId,
										originKanbanInstanceDisplayName: peerKanbanInstanceAccessorPrincipal.accessorDisplayName,
										peerKanbanInstanceAccessGrantId: peerKanbanInstanceAccessorPrincipal.grantId,
										actorAsResolvedByOriginKanbanInstance:
											decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
												req.headers[
													KANBAN_PEER_INSTANCE_FORWARDED_REQUEST_ORIGIN_ACTOR_REQUEST_HEADER_NAME
												],
											),
									},
								}),
					}
				: {
						decodedCliActorClaimsRequestHeader: decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
							req.headers[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME],
						),
						webUiPageLoadRequestOriginNonceVerificationStatus:
							verifyKanbanWebUiPageLoadRequestOriginNonceRequestHeaderValue(
								req.headers[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME],
							),
					},
			runtimeApi,
			taskMainSessionHandoverApi,
			independentTaskCreationApi,
			taskEditorCreationSubmissionApi,
			workspaceApi,
			taskCardActionApi: createTaskCardActions(workspaceApi),
			projectsApi: createProjectsApi({
				getActiveWorkspacePath: deps.workspaceRegistry.getActiveWorkspacePath,
				getActiveWorkspaceId: deps.workspaceRegistry.getActiveWorkspaceId,
				rememberWorkspace: deps.workspaceRegistry.rememberWorkspace,
				setActiveWorkspace: deps.workspaceRegistry.setActiveWorkspace,
				clearActiveWorkspace: deps.workspaceRegistry.clearActiveWorkspace,
				resolveProjectInputPath: deps.resolveProjectInputPath,
				assertPathIsDirectory: deps.assertPathIsDirectory,
				hasGitRepository: deps.hasGitRepository,
				summarizeProjectTaskCounts: deps.workspaceRegistry.summarizeProjectTaskCounts,
				createProjectSummary: deps.workspaceRegistry.createProjectSummary,
				broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
				listProjectRuntimeSessionSummaries,
				stopAndCollectProjectRuntimeSessionsForSafePersistence,
				disposeProjectRuntime,
				duplicateProjectConsolidationService,
				warn: deps.warn,
				buildProjectsPayload: deps.workspaceRegistry.buildProjectsPayloadWithTtlCachedRuntimeProjectAvailability,
				getAllProjectsTaskGroupQuerySnapshot: deps.workspaceRegistry.getAllProjectsTaskGroupQuerySnapshot,
				listCrossProjectTaskSwitcherEntriesForAllProjectsWithinActivityHorizon:
					deps.workspaceRegistry.listCrossProjectTaskSwitcherEntriesForAllProjectsWithinActivityHorizon,
				readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries: peerKanbanInstanceAccessorPrincipal
					? crossProjectTaskWorktreeGitMetadataCache.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries
					: crossProjectTaskWorktreeGitMetadataFanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries,
				onTaskOpenedByUser: (workspaceId, taskId, openedAtMs) => {
					// 主会话发生交接后，仅给当前权威主会话续期，不给降级为协作会话的原卡 ID 续期。
					const authoritativeMainSessionIds = new Set<string>();
					for (const summary of listProjectRuntimeSessionSummaries(workspaceId)) {
						if (
							summary.taskConversationSessionMetadata?.workspaceTaskId === taskId &&
							summary.taskConversationSessionMetadata.taskConversationSessionRole === "main"
						) {
							authoritativeMainSessionIds.add(summary.taskId);
						}
					}
					const sessionIds =
						authoritativeMainSessionIds.size > 0 ? authoritativeMainSessionIds : new Set<string>([taskId]);
					const terminalManager = deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId);
					const acpTaskSessionService = acpTaskSessionServiceByWorkspaceId.get(workspaceId);
					for (const sessionId of sessionIds) {
						terminalManager?.noteUserActivityForIdleRetention(sessionId, "task_opened", openedAtMs);
						acpTaskSessionService?.noteUserActivityForIdleRetention(sessionId, openedAtMs);
					}
				},
				pickDirectoryPathFromSystemDialog: deps.pickDirectoryPathFromSystemDialog,
				serverCwd: process.cwd(),
			}),
			hooksApi: createHooksApi({
				...hooksApiDependenciesSharedByDirectAndSpooledHookIngest,
				drainPendingHookSpoolEntriesBeforeDirectHookIngest:
					deps.agentSessionPtyHostHookSpool?.drainPendingHookSpoolEntriesBeforeDirectHookIngest,
			}),
			deploymentApi: createDeploymentApi({
				taskAccess: persistentLocalInstanceIdentity
					? {
							localInstanceId: persistentLocalInstanceIdentity.persistentKanbanInstanceId,
							readDirectory: async (instanceId, workspaceId) => {
								if (instanceId !== persistentLocalInstanceIdentity.persistentKanbanInstanceId)
									return deps.runtimeStateHub.readDeploymentPeerTasks?.(instanceId, workspaceId) ?? null;
								const board = await loadWorkspaceBoardById(workspaceId, { requireCompleteRead: true });
								return {
									device: persistentLocalInstanceIdentity.displayName,
									stillAuthorized: () => true,
									titles: new Map(
										board.columns.flatMap((column) =>
											column.cards.map((card) => [card.id, card.title] as const),
										),
									),
								};
							},
						}
					: undefined,
				loadBoardTasksForWorkspace: (scope) => readVerificationBoard(scope.workspaceId),
				// 确认框 agent response 按 agent 类型分源（plan Grilling #5）。
				loadTaskAgentResponsePreview: async (scope, taskId) => {
					const board = await loadWorkspaceBoardById(scope.workspaceId);
					const card = board.columns.flatMap((column) => column.cards).find((entry) => entry.id === taskId);
					const conversationSessionId = card ? resolveMainTaskConversationSessionId(card) : taskId;
					const acpTaskSessionService = await getScopedAcpTaskSessionService(scope);
					const isAcpTask = isStructuredConversationSession(
						acpTaskSessionService.getSummary(conversationSessionId),
					);
					if (isAcpTask) {
						let lastAcpAssistantMessageContent: string | null = null;
						for (const message of acpTaskSessionService.listMessages(conversationSessionId)) {
							if (message.role === "assistant") {
								lastAcpAssistantMessageContent = message.content;
							}
						}
						return lastAcpAssistantMessageContent;
					}
					// 终端 agent（Claude 等）：取 hook 采集的最近 finalMessage；无则优雅降级为 null。
					const manager = await getScopedTerminalManager(scope);
					return manager.getSummary(conversationSessionId)?.latestHookActivity?.finalMessage ?? null;
				},
			}),
			workUnitRelationReadApi: createWorkUnitRelationReadApi({
				suggestReferenceRelationsForTaskModeling: scope.workspaceScope
					? (input) =>
							taskIndexingSupportApi.suggestReferenceRelationsForTaskModeling(
								scope.workspaceScope as RuntimeTrpcWorkspaceScope,
								input,
							)
					: undefined,
				readRecordedInterWorkUnitRelationProjection:
					readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
				getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
				readLatestNotificationSummaryTextOfTaskCard:
					readLatestNotificationSummaryTextOfTaskCardFromNotificationLifecycleArchive,
				readKanbanInstanceIdentitiesForRelationPresentation,
			}),
			workUnitRelationPresentationPreferenceApi: createWorkUnitRelationPresentationPreferenceApi({
				readRecordedInterWorkUnitRelationProjection:
					readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
				appendCommittedEventsIntoLedgerAndWaitForCommit:
					appendCommittedEventsIntoLedgerOfActiveKanbanRuntimeLiveCaptureAndWaitForCommit,
			}),
			workUnitRelationAssertionWriteApi,
			conversationTreeApi: createConversationTreeApi(),
			exploratoryApi,
			taskVisualizationArtifactApi,
			forgetPeerVisualizationContent: (peerId, keep) => visualizationContent.forget(peerId, keep),
			fileExchangeApi,
			publicMainConfirmations: deps.workspaceRegistry.publicMainConfirmations,
			broadcastPublicMainConfirmations: () => {
				void deps.runtimeStateHub.broadcastRuntimeProjectsUpdated(null).catch(() => undefined);
			},
			peerTaskReleaseApi,
			peerTaskClaimApi,
			subscriptionQuotaApi: {
				getGatedForecast: () => subscriptionQuotaForecastService.getGatedForecastSnapshot(),
				getDiagnosticsSnapshot: () => subscriptionQuotaForecastService.getDiagnosticsRawSnapshot(),
				refreshNow: (options) => subscriptionQuotaForecastService.refreshNow(options),
				getSettings: () => subscriptionQuotaForecastService.getSettings(),
				saveSettings: (settings) => subscriptionQuotaForecastService.saveSettings(settings),
				listNotificationChannels: () => subscriptionQuotaForecastService.listNotificationChannels(),
				saveNotificationChannel: (input) => subscriptionQuotaForecastService.saveNotificationChannel(input),
				deleteNotificationChannel: (channelId) =>
					subscriptionQuotaForecastService.deleteNotificationChannel(channelId),
				testNotificationChannel: (channelId) => subscriptionQuotaForecastService.testNotificationChannel(channelId),
				ingestClaudeStatusLineRateLimits: (input) =>
					subscriptionQuotaForecastService.ingestClaudeStatusLineRateLimits(input),
				buildLocalPeerReplicationResponse: () =>
					subscriptionQuotaForecastService.buildLocalPeerReplicationResponse(),
			},
		};
	};

	const taskClosureRecoveryMonitor = createTaskClosureRecoveryMonitor(
		async (staleOperation) => {
			const identity = staleOperation.taskIdentity;
			const scope = { workspaceId: identity.workspaceId, workspacePath: staleOperation.workspacePath };
			const board = await loadWorkspaceBoardById(identity.workspaceId);
			const column = board.columns.find((entry) => entry.cards.some((card) => card.id === identity.taskId));
			const card = column?.cards.find((entry) => entry.id === identity.taskId);
			if (staleOperation.reopening && !["completed", "cancelled"].includes(staleOperation.reopening.phase)) {
				if (
					card?.createdAt === identity.taskIncarnationCreatedAtEpochMs &&
					card.taskClosureSummary?.eventKind === "reopened" &&
					card.taskClosureSummary.closureRequestId === staleOperation.reopening.reopeningRequestId
				) {
					await withTaskClosureLifecycleLocks(identity.workspaceId, [identity.taskId], async () => {
						const current = await readTaskClosureOperation(identity, staleOperation.progress.closureRequestId);
						if (
							current?.reopening &&
							!["completed", "cancelled"].includes(current.reopening.phase) &&
							(current.reopening.reopeningRequestId ?? current.progress.closureRequestId) ===
								(staleOperation.reopening?.reopeningRequestId ?? staleOperation.progress.closureRequestId)
						)
							await withTaskClosureLifecycleCancellationGuards([current], async () => {
								if (card.taskClosureSummary) await writeTaskClosureHistoryRecord(card.taskClosureSummary);
								await completeTaskClosureAutomaticSideEffect(current);
								if (current.reopening) current.reopening.phase = "completed";
								await writeTaskClosureOperation(current);
							});
					});
				} else if (
					card?.createdAt === identity.taskIncarnationCreatedAtEpochMs &&
					((column?.id === "trash" && card.updatedAt === staleOperation.reopening.sourceTaskUpdatedAtEpochMs) ||
						(column?.id === "review" && card.updatedAt === staleOperation.reopening.startedAtEpochMs))
				) {
					await createTaskCardActions(
						createWorkspaceControlApi(),
					).restoreTaskCardFromDoneIntoReviewResumingAgentSession(
						scope,
						{
							...staleOperation.reopening.request,
							reopeningRequestId:
								staleOperation.reopening.reopeningRequestId ?? staleOperation.progress.closureRequestId,
						},
						{
							decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
						},
					);
				} else {
					await withTaskClosureLifecycleLocks(identity.workspaceId, [identity.taskId], async () => {
						const current = await readTaskClosureOperation(identity, staleOperation.progress.closureRequestId);
						if (current?.reopening) {
							current.reopening.phase = "cancelled";
							current.reopening.lastError = "任务身份已变化或卡片已删除";
							await writeTaskClosureOperation(current);
						}
					});
				}
				return;
			}
			if (
				card &&
				(card.createdAt !== identity.taskIncarnationCreatedAtEpochMs ||
					(card.updatedAt !== staleOperation.sourceTaskUpdatedAtEpochMs && column?.id !== "trash"))
			) {
				await withTaskClosureLifecycleLocks(identity.workspaceId, [identity.taskId], async () => {
					const current = await readTaskClosureOperation(identity, staleOperation.progress.closureRequestId);
					if (!current || current.progress.phase === "completed") return;
					current.progress.phase = "cancelled";
					current.progress.lastError = "任务已更改或重开，旧操作清理资格失效";
					await writeTaskClosureOperation(current);
				});
				return;
			}
			const workspaceApi = createWorkspaceControlApi();
			if (!card && staleOperation.progress.phase === "closed_cleanup_pending") {
				await withTaskClosureLifecycleLocks(identity.workspaceId, [identity.taskId], async () => {
					const current = await readTaskClosureOperation(identity, staleOperation.progress.closureRequestId);
					if (!current || current.progress.phase !== "closed_cleanup_pending") return;
					const result = await workspaceApi.deleteWorktree(scope, {
						taskId: identity.taskId,
						taskClosureArchiveCleanupCredential: {
							taskIncarnationCreatedAtEpochMs: identity.taskIncarnationCreatedAtEpochMs,
							closureRequestId: current.progress.closureRequestId,
						},
					});
					const latest = await readTaskClosureOperation(identity, current.progress.closureRequestId);
					if (latest) Object.assign(current, latest);
					current.progress.phase = result.ok ? "completed" : "closed_cleanup_pending";
					current.progress.lastError = result.error ?? null;
					await writeTaskClosureOperation(current);
				});
			} else if (card && staleOperation.preservationPurpose === "permanently_delete_task") {
				await createTaskCardActions(workspaceApi).permanentlyDeleteTaskCardsWithFullResourceCleanup(
					scope,
					{
						expectedTaskIncarnationCreatedAtEpochMsByTaskId: {
							[identity.taskId]: identity.taskIncarnationCreatedAtEpochMs,
						},
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: [identity.taskId],
						},
					},
					{ decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" } },
				);
			} else if (card) {
				await createTaskCardActions(workspaceApi).moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
					scope,
					staleOperation.request,
					{ decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" } },
				);
			}
		},
		deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
		(operation, card) => {
			const summary = findRuntimeSessionSummary(
				operation.taskIdentity.workspaceId,
				resolveMainTaskConversationSessionId(card),
			);
			return (
				!!summary &&
				resolveSessionFacets(summary).liveness === "live" &&
				(summary.startedAt ?? 0) >= (operation.reopening?.startedAtEpochMs ?? Infinity)
			);
		},
	);

	const trpcHttpHandler = createHTTPHandler({
		basePath: "/api/trpc/",
		router: runtimeAppRouter,
		createContext: async ({ req }) => await createTrpcContext(req),
		onError: createTrpcInternalServerErrorDiagnosticLogger("runtime"),
	});
	let peerKanbanInstanceIngressServerManager: PeerKanbanInstanceIngressServerManager | null = null;

	const isRemoteMode = isKanbanRemoteHost();

	const readRequestBody = (req: IncomingMessage, maxBytes = 4096): Promise<string> =>
		new Promise((resolve, reject) => {
			let body = "";
			let size = 0;
			req.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > maxBytes) {
					reject(new Error("Request body too large"));
					return;
				}
				body += chunk.toString("utf8");
			});
			req.on("end", () => resolve(body));
			req.on("error", reject);
		});

	const getRemoteIp = (req: IncomingMessage): string => req.socket.remoteAddress ?? "unknown";

	const tlsConfig = getKanbanRuntimeTls();
	const requestHandler = withCompressedHttpResponses(async (req: IncomingMessage, res: ServerResponse) => {
		try {
			// 专属凭证不能经普通过程、批请求或跨实例转发。即使目标未启用也不能回落到 CLI。
			if (req.headers[chairHeader] !== undefined && (!authenticateChair || !allowChairTransport(req))) {
				res.writeHead(403, { "Cache-Control": "no-store" });
				res.end();
				return;
			}
			// 内容仅凭单产物只读 capability 访问；opaque sandbox 的 Origin:null 不进入控制面门禁。
			if (
				await handleTaskVisualizationContentHttpRequest(
					req,
					res,
					taskVisualizationArtifactApi,
					visualizationContent,
				)
			)
				return;
			if (handleHttpRequest(req, res).end) {
				return;
			}

			const requestUrl = new URL(req.url ?? "/", "http://localhost");
			const pathname = normalizeRequestPath(requestUrl.pathname);

			// ── Passcode gate (remote mode only) ──────────────────────────────
			const passcodeActive = isRemoteMode && isPasscodeEnabled();
			if (pathname === "/api/passcode/status") {
				// 独立页面不连接全量状态流。Vite 直达和运行时重启后，也经原有浏览器来源检查恢复本机页面会话。
				if (
					!passcodeActive &&
					req.method === "GET" &&
					hasBrowserRequestOriginHeaders(req.headers) &&
					isTrustedBrowserOriginForQuotaControlPlane(req) &&
					!hasValidLocalBrowserUiSessionCookie(req.headers.cookie)
				)
					res.appendHeader("Set-Cookie", buildLocalBrowserUiSessionSetCookieHeader(tlsConfig !== null));
				if (passcodeActive) {
					const token = extractSessionTokenFromCookie(req.headers.cookie);
					const authenticated = token !== null && validateSession(token);
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ required: true, authenticated }));
				} else {
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ required: false, authenticated: true }));
				}
				return;
			}
			if (passcodeActive && req.method === "POST" && pathname === "/api/passcode/verify") {
				const ip = getRemoteIp(req);
				const rateLimit = checkRateLimit(ip);
				if (!rateLimit.allowed) {
					const retryAfterSec = rateLimit.lockedUntilMs
						? Math.ceil((rateLimit.lockedUntilMs - Date.now()) / 1000)
						: 30;
					res.writeHead(429, {
						"Content-Type": "application/json; charset=utf-8",
						"Cache-Control": "no-store",
						"Retry-After": String(retryAfterSec),
					});
					res.end(JSON.stringify({ error: "Too many attempts. Please wait before trying again." }));
					return;
				}
				let body: string;
				try {
					body = await readRequestBody(req);
				} catch {
					res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: "Invalid request body." }));
					return;
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(body);
				} catch {
					res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: "Invalid JSON." }));
					return;
				}
				const submitted =
					parsed !== null &&
					typeof parsed === "object" &&
					"passcode" in parsed &&
					typeof (parsed as Record<string, unknown>).passcode === "string"
						? ((parsed as Record<string, unknown>).passcode as string)
						: "";
				if (!validatePasscode(submitted)) {
					recordFailedAttempt(ip);
					res.writeHead(401, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ error: "Invalid passcode." }));
					return;
				}
				clearRateLimit(ip);
				const token = issueSession();
				const cookieFlags = [
					`kanban_session=${token}`,
					"HttpOnly",
					"SameSite=Strict",
					"Path=/",
					`Max-Age=${24 * 60 * 60}`,
					...(tlsConfig !== null ? ["Secure"] : []),
				].join("; ");
				res.writeHead(200, {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
					"Set-Cookie": cookieFlags,
				});
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			if (passcodeActive) {
				// Check session cookie (browser flow) first, then internal bearer token (CLI flow).
				// F01：配额观测能力令牌绝不提升为全局认证，仅精确放行只读门控过程 `/api/trpc/subscriptionQuota.getGatedForecast`！
				const sessionToken = extractSessionTokenFromCookie(req.headers.cookie);
				const sessionAuth = sessionToken !== null && validateSession(sessionToken);
				const bearerToken = extractBearerToken(req.headers.authorization);
				const internalAuth = bearerToken !== null && validateInternalToken(bearerToken);
				const quotaObserverHeaderRaw = req.headers[KANBAN_QUOTA_OBSERVER_CAPABILITY_TOKEN_HEADER_NAME];
				const quotaObserverHeader =
					typeof quotaObserverHeaderRaw === "string"
						? quotaObserverHeaderRaw
						: Array.isArray(quotaObserverHeaderRaw)
							? quotaObserverHeaderRaw[0]
							: undefined;
				const quotaObserverAuth =
					subscriptionQuotaForecastService.validateObserverCapabilityToken(quotaObserverHeader) ||
					subscriptionQuotaForecastService.validateObserverCapabilityToken(bearerToken);
				const isScopedReadOnlyQuotaGatedRequest =
					req.method === "GET" && pathname === "/api/trpc/subscriptionQuota.getGatedForecast";
				const authenticated =
					sessionAuth || internalAuth || (quotaObserverAuth && isScopedReadOnlyQuotaGatedRequest);
				if (!authenticated) {
					// Static assets (JS, CSS, images, fonts, icons, manifest) are served
					// freely even when unauthenticated. They contain no user data and are
					// required for the React app to boot and render the passcode gate.
					// Only API routes are hard-blocked; index.html is served normally so
					// PasscodeGateProvider in React can intercept before any API calls.
					if (pathname.startsWith("/api/")) {
						res.writeHead(quotaObserverAuth ? 403 : 401, {
							"Content-Type": "application/json; charset=utf-8",
							"Cache-Control": "no-store",
						});
						res.end(
							JSON.stringify({
								error: quotaObserverAuth
									? "Quota observer capability token is restricted strictly to subscriptionQuota.getGatedForecast."
									: "Authentication required.",
							}),
						);
						return;
					}
					// Fall through — let the normal asset/index.html serving below handle it.
					// PasscodeGateProvider in main.tsx will render the gate before any
					// authenticated API calls are made.
				}
			}
			if (pathname === "/api/task-file-download") {
				const id = readWorkspaceIdFromRequest(req, requestUrl);
				if (id && looksLikePeerKanbanInstanceQualifiedWorkspaceId(id)) {
					await proxyTaskFileDownload(req, res, requestUrl, id);
					return;
				}
				const { workspaceScope } = await resolveWorkspaceScopeFromRequest(req, requestUrl);
				if (!workspaceScope) {
					res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: "指定项目不存在。" }));
					return;
				}
				await handleTaskFileDownloadHttpRequest(req, res, (input) =>
					runtimeApi.openTaskFileDownload(workspaceScope, input),
				);
				return;
			}
			if (pathname === BROWSER_FILE_EXCHANGE_UPLOAD_PATH) {
				await handleBrowserFileExchangeUploadHttpRequest(req, res, requestUrl, {
					fileExchangeApi,
					resolveLocalWorkspaceScopeById: async (workspaceId) => {
						const workspace = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId);
						return workspace ? { workspaceId, workspacePath: workspace.repoPath } : null;
					},
					verifyWebUiPageLoadRequestOriginNonce: (request) =>
						verifyKanbanWebUiPageLoadRequestOriginNonceRequestHeaderValue(
							request.headers[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME],
						),
					warn: deps.warn,
				});
				return;
			}
			if (pathname === BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH) {
				await handleBrowserFileExchangeDownloadHttpRequest(req, res, requestUrl, {
					fileExchangeApi,
					resolveLocalWorkspaceScopeById: async (workspaceId) => {
						const workspace = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId);
						return workspace ? { workspaceId, workspacePath: workspace.repoPath } : null;
					},
					warn: deps.warn,
				});
				return;
			}
			if (pathname.startsWith("/api/trpc")) {
				// 带实例限定的项目 ID：由本机代为发往所属实例的对端入口；其余请求照常在本机处理。
				if (
					await forwardTrpcHttpRequestToOwningPeerKanbanInstanceWhenWorkspaceIdIsQualified(
						{
							visualizationContent,
							isVerifiedBrowserForPublicMainConfirmation: async (request) =>
								isVerifiedHumanBrowserSession(await createTrpcContext(request)),
							isVerifiedBrowserForHandover: async (request) =>
								isVerifiedHumanBrowserSession(await createTrpcContext(request)),
							verifyWebUiPageLoadRequestOriginNonce: (request) =>
								verifyKanbanWebUiPageLoadRequestOriginNonceRequestHeaderValue(
									request.headers[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME],
								),
							// 10d58：带信封里的会话上下文一起转述（所属实例的创始来源据此给出「来源会话」）。
							resolveLocalRequestOriginActor: async (request) =>
								await resolveLocalRequestOriginActorForwardedToOwningPeerKanbanInstance({
									decodedCliActorClaimsRequestHeader:
										decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
											request.headers[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME],
										),
									webUiPageLoadRequestOriginNonceVerificationStatus:
										verifyKanbanWebUiPageLoadRequestOriginNonceRequestHeaderValue(
											request.headers[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME],
										),
								}),
							recordTaskCardCreationOnOtherKanbanInstanceConfirmed:
								recordTaskCardCreationOnOtherKanbanInstanceConfirmedWithoutBlocking,
							readLocalPersistentKanbanInstanceId: async () =>
								(await readKanbanInstanceIdentitiesForRelationPresentation()).localKanbanInstance
									?.persistentKanbanInstanceId ?? null,
							resolveLocalKanbanBoardCardPreviewMetadataBatch: async (cardRefs, options) => {
								const result = new Map<
									string,
									{
										currentWorkspaceId: string;
										title: string | null;
										workspaceRepositoryPath: string | null;
										lastKnownBoardColumnId: string | null;
										permanentlyRemovedFromBoardAt: number | null;
										identityKnownToLedger: boolean;
									}
								>();
								await readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture(
									async (reader) => {
										const identities = reader.projectionState.kanbanBoardCardIdentityProjectionState;
										const uniqueRefs = new Map<string, (typeof cardRefs)[number]>();
										for (const cardRef of cardRefs) {
											const rawKey = `${cardRef.workspaceId}\0${cardRef.taskId}\0${cardRef.taskIncarnationCreatedAtEpochMs}`;
											if (!uniqueRefs.has(rawKey)) uniqueRefs.set(rawKey, cardRef);
										}
										const identityByRawKey = new Map<
											string,
											ReturnType<typeof identities.projectionsByKanbanBoardCardWorkUnitKey.get>
										>();
										const titleHashes: string[] = [];
										for (const [rawKey, cardRef] of uniqueRefs) {
											const identity = identities.projectionsByKanbanBoardCardWorkUnitKey.get(
												buildInterWorkUnitRelationWorkUnitKey(cardRef),
											);
											identityByRawKey.set(rawKey, identity);
											const titleHash = identity?.currentFieldValueSha256ByFieldName.title;
											if (options.includeDisplayFields && titleHash) titleHashes.push(titleHash);
										}
										const [titleValues, registeredWorkspaces] = options.includeDisplayFields
											? await Promise.all([
													titleHashes.length > 0
														? reader.readRetainedTaskCardFieldValuesBySha256([...new Set(titleHashes)])
														: Promise.resolve(new Map<string, unknown>()),
													listWorkspaceIndexEntries().catch(() => []),
												])
											: [new Map<string, unknown>(), []];
										const registeredPathByWorkspaceId = new Map(
											registeredWorkspaces.map((entry) => [entry.workspaceId, entry.repoPath]),
										);
										for (const [rawKey, cardRef] of uniqueRefs) {
											const identity = identityByRawKey.get(rawKey);
											if (!identity) {
												result.set(rawKey, {
													currentWorkspaceId: cardRef.workspaceId,
													title: null,
													workspaceRepositoryPath: null,
													lastKnownBoardColumnId: null,
													permanentlyRemovedFromBoardAt: null,
													identityKnownToLedger: false,
												});
												continue;
											}
											const currentWorkspaceId = identity.currentWorkspaceId ?? cardRef.workspaceId;
											const titleHash = identity.currentFieldValueSha256ByFieldName.title;
											const titleValue =
												options.includeDisplayFields && titleHash ? titleValues.get(titleHash) : null;
											result.set(rawKey, {
												currentWorkspaceId,
												title: typeof titleValue === "string" ? titleValue : null,
												workspaceRepositoryPath: options.includeDisplayFields
													? (registeredPathByWorkspaceId.get(currentWorkspaceId) ??
														identities.workspaceRepositoryPathByWorkspaceIdObservedAtBaseline.get(
															currentWorkspaceId,
														) ??
														null)
													: null,
												lastKnownBoardColumnId: identity.lastKnownBoardColumnId,
												permanentlyRemovedFromBoardAt: identity.permanentlyRemovedFromBoardAt,
												identityKnownToLedger: true,
											});
										}
									},
								).catch(() => undefined);
								return result;
							},
							lastReadWorkspaceBoardStore: getPeerKanbanInstanceLastReadWorkspaceBoardStore(),
							lastReadTokenUsageStore: peerLastReadTokenUsageStore,
							taskConversationHistoryCacheStore: getTaskConversationHistoryCacheStore(),
						},
						{
							request: req,
							response: res,
							requestUrl,
							requestedWorkspaceId: readWorkspaceIdFromRequest(req, requestUrl),
						},
					)
				) {
					return;
				}
				await trpcHttpHandler(req, res);
				return;
			}
			if (pathname.startsWith("/api/")) {
				res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
				res.end('{"error":"Not found"}');
				return;
			}

			const asset = await readAsset(webUiDir, pathname);
			const etag = `W/"${createHash("sha256").update(asset.content).digest("hex")}"`;
			res.setHeader("Cache-Control", getRuntimeAssetCacheControl(pathname, asset.contentType));
			res.setHeader("ETag", etag);
			res.appendHeader("Vary", "Accept-Encoding");
			// R1：向加载 Web UI HTML 壳的真实浏览器下发每启动随机 HttpOnly SameSite=Strict 会话 Cookie。
			if (asset.contentType.startsWith("text/html")) {
				res.appendHeader("Set-Cookie", buildLocalBrowserUiSessionSetCookieHeader(tlsConfig !== null));
			}
			if (
				req.headers["if-none-match"]
					?.split(/,\s*/)
					.some((candidate) => candidate.replace(/^W\//, "") === etag.replace(/^W\//, "") || candidate === "*")
			) {
				res.writeHead(304);
				res.end();
				return;
			}
			res.writeHead(200, {
				"Content-Type": asset.contentType,
				"Content-Length": asset.content.length,
			});
			res.end(asset.content);
		} catch {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not Found");
		}
	});
	const server = tlsConfig
		? createHttpsServer({ key: tlsConfig.key, cert: tlsConfig.cert }, requestHandler)
		: createServer(requestHandler);
	observeNetworkServer(server, Boolean(tlsConfig), false, runtimeAppRouter._def.procedures);
	server.on("upgrade", (request, socket, head) => {
		if (handleSocketUpgrade(request, socket).end) {
			return;
		}

		let requestUrl: URL;
		try {
			requestUrl = new URL(request.url ?? "/", getKanbanRuntimeOrigin());
			const upgradePathname = normalizeRequestPath(requestUrl.pathname);
			if (upgradePathname === "/api/terminal/io" || upgradePathname === "/api/terminal/control") {
				// 远端项目里的任务终端：本机没有这个终端，转接到所属实例的对端入口。本机项目的终端照旧由终端桥处理。
				const terminalTarget = parsePeerKanbanInstanceQualifiedWorkspaceId(
					requestUrl.searchParams.get("workspaceId")?.trim() ?? "",
				);
				if (!terminalTarget) return;
				// 与本机终端同一道口令闸：终端升级只认浏览器的会话 cookie。
				if (isRemoteMode && isPasscodeEnabled()) {
					const sessionToken = extractSessionTokenFromCookie(request.headers.cookie);
					if (sessionToken === null || !validateSession(sessionToken)) {
						socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
						socket.destroy();
						return;
					}
				}
				(request as IncomingMessage & { __kanbanUpgradeHandled?: boolean }).__kanbanUpgradeHandled = true;
				void forwardTerminalWebSocketUpgradeToOwningPeerKanbanInstance({
					request,
					socket: socket as Socket,
					head,
					requestUrl,
					target: terminalTarget,
				}).catch(() => socket.destroy());
				return;
			}
			if (upgradePathname !== "/api/runtime/ws") {
				return;
			}
		} catch {
			socket.destroy();
			return;
		}
		// ── Passcode gate for WebSocket upgrades (remote mode only) ──────────
		const passcodeActive = isRemoteMode && isPasscodeEnabled();
		if (passcodeActive) {
			const sessionToken = extractSessionTokenFromCookie(request.headers.cookie);
			const sessionAuth = sessionToken !== null && validateSession(sessionToken);
			const bearerToken = extractBearerToken(request.headers.authorization);
			const internalAuth = bearerToken !== null && validateInternalToken(bearerToken);
			if (!sessionAuth && !internalAuth) {
				socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
		}
		// ── End passcode gate ─────────────────────────────────────────────────
		(request as IncomingMessage & { __kanbanUpgradeHandled?: boolean }).__kanbanUpgradeHandled = true;
		const requestedWorkspaceId = requestUrl.searchParams.get("workspaceId")?.trim() || null;
		const forceRecheckPeerAvailability = requestUrl.searchParams.get("forceRecheck") === "1";
		deps.runtimeStateHub.handleUpgrade(request, socket, head, {
			requestedWorkspaceId,
			initialWorkspaceMetadataProbeScope: parseWorkspaceMetadataProbeScopeFromRuntimeStateStreamUrl(requestUrl),
			forceRecheckPeerAvailability,
			setCookieHeader: buildLocalBrowserUiSessionSetCookieHeader(tlsConfig !== null),
		});
	});
	// [tui-freeze] 诊断:终端回显链路与所有任务的输入处理共享这个 Node 事件循环,
	// 循环被同步重活占据时键盘输入会整体延迟——在 bridge 生命周期内持续采样延迟直方图。
	const stopEventLoopDelayMonitor = startEventLoopDelayMonitor();
	// fd 泄漏曾一路无声地越过 Darwin OPEN_MAX(10240)，才以「所有 git 调用 EBADF」的形式在一个毫不相干
	// 的子系统里间接显形；这条探针让 fd 水位在爆炸前就可见，对任何一类 fd 泄漏回归都同样有效。
	const stopProcessFileDescriptorWatermarkMonitor = startProcessFileDescriptorWatermarkMonitor();
	// Kanban 进程自身的内存 / CPU 基线，用于区分固定服务器成本与独立 Agent 进程成本。
	// 别的进程按路径追加的诊断日志（PTY host、hook 投递失败、会话启动诊断）没有各自的轮转，由运行时单点负责。
	const stopExternallyAppendedDiagnosticLogRotation = startExternallyAppendedDiagnosticLogRotation({
		runtimeHomeDirectoryPath: getRuntimeHomePath(),
	});
	const stopKanbanRuntimeProcessSelfResourceSampleMonitor = startKanbanRuntimeProcessSelfResourceSampleMonitor({
		countLiveSessionsWithOsProcess: () => enumerateCurrentTaskResourceUsageAttributionRoots().roots.length,
	});
	const terminalWebSocketBridge = createTerminalWebSocketBridge({
		server,
		resolveTerminalManager: async (workspaceId) => {
			const existing = deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId);
			if (existing) return existing;
			const registeredScope = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId).catch(
				() => null,
			);
			if (!registeredScope) return null;
			return await deps.workspaceRegistry.ensureTerminalManagerForWorkspace(
				registeredScope.workspaceId,
				registeredScope.repoPath,
			);
		},
		isTerminalIoWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/io",
		isTerminalControlWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/control",
		validateUpgradeSession:
			isRemoteMode && isPasscodeEnabled()
				? (cookieHeader) => {
						const token = extractSessionTokenFromCookie(cookieHeader);
						return token !== null && validateSession(token);
					}
				: undefined,
	});
	server.on("upgrade", (request, socket) => {
		const handled = (request as IncomingMessage & { __kanbanUpgradeHandled?: boolean }).__kanbanUpgradeHandled;
		if (handled) {
			return;
		}
		socket.destroy();
	});

	// 退出流程里 HTTP 监听可能先于 close 停掉（stopAcceptingNewWorkBeforeRuntimeExit）；两处共用同一次 server.close。
	let httpServerStoppedAcceptingConnections: Promise<void> | null = null;
	const stopHttpServerFromAcceptingConnections = (): Promise<void> => {
		if (httpServerStoppedAcceptingConnections !== null) return httpServerStoppedAcceptingConnections;
		// 监听失败时也走统一资源释放；此时没有成功监听的 HTTP server 可供关闭。
		if (!server.listening) return Promise.resolve();
		httpServerStoppedAcceptingConnections = new Promise<void>((resolveClose, rejectClose) => {
			server.close((error) => {
				if (error) {
					rejectClose(error);
					return;
				}
				resolveClose();
			});
		});
		return httpServerStoppedAcceptingConnections;
	};
	const stopStartingNewBackgroundWork = (preserveAlreadyStartedQueueDispatches = false) => {
		void stopColumnAutoflow();
		trialClose ??= trial?.close();
		clearInterval(workspaceLifecycleOperationRecoveryTimer);
		clearInterval(conversationSessionRecoveryTimer);
		stopOutboundMessageChecks();
		stalePendingTaskMessageInjectionSweepsForRuntimeLifetime.stop();
		stopObservingPendingUserDecisionAnswerDeliveryChanges();
		agentSessionIdleCompactionScheduler.stop();
		reflection.stop();
		agentSessionInactivityReclamationScheduler.stop();
		// 计划内 handover 先停止新认领，给已进入写链的投递保留同一个有界排空窗口。
		// 窗口结束后必须硬停，防止尚在 await 身份复核的操作在 detach 后写入。
		if (preserveAlreadyStartedQueueDispatches) {
			queuedTaskPromptDeliveryDispatcher.pauseNewDispatchAttemptsForRuntimeHandover();
		} else {
			queuedTaskPromptDeliveryDispatcher.stop();
		}
		taskCommandExecutionApi.stop();
		stopObservingOwnedCommandExecutionOwnerSessionInterrupts();
		unregisterQueuedTaskPromptDeliveryDispatchObserver();
		stopObservingManagedTaskPromptDeliveries();
	};
	let runtimeOwnedBackgroundServicesShutdown: Promise<void> | null = null;
	const beginRuntimeOwnedBackgroundServicesShutdown = (): Promise<void> => {
		// 同时调用各关闭入口：同步部分先关准入闸，不让排空期间又起创建、交接、结案恢复或查卡作业。
		runtimeOwnedBackgroundServicesShutdown ??= Promise.all([
			stopColumnAutoflow(),
			recoverableHookReviewLifecycleEventDeliveries.close(),
			postDeployVerificationRecovery?.stop() ?? Promise.resolve(),
			verificationExecutionRecoveryLifecycle?.stop() ?? Promise.resolve(),
			runtimeApi.closeTaskConversationSessionOperations(),
			reflection.drain(),
			taskClosureRecoveryMonitor.close(),
			taskEditorCreationSubmissionApi.close(),
			backlogTaskStartReadinessRecovery.close(),
			stopTopicUpdates(),
			stopObservingVisualizationAccess(),
			stopObservingPeerTokenUsageAccessRejection(),
			unregisterPeerTokenUsageReachabilityObserver?.(),
			taskVisualizationArtifactApi.stop(),
			Promise.resolve().then(() => fileExchangeApi.stop()),
			taskLookupConversationApi.close(),
			searchWorkspaceEvidence.close(),
			dailyWorkProgressStatisticsService.close(),
			peerLastReadTokenUsageStore.flush().catch(() => undefined),
			crossDevicePeriodicRefreshService.close(),
			dispatchedWorkMonitoringService.stop(),
			cockpitBackfill.stop(),
			backupScheduler.stop(),
			providerSync.stop(),
			deps.chiefConversation?.close(),
			trialClose ?? trial?.close(),
			recoveredCockpitAnswers,
			Promise.resolve().then(() => {
				stopReviewObserver?.();
				stopCockpitObserver();
				cockpit.dispose();
				unregisterClaudeAccountUsageMonitorSessionSummaryObserver?.();
				return claudeAccountUsageMonitorService.close();
			}),
			taskIndexingSupportApi.close(),
			taskMainSessionHandoverApi.close(),
			promptDraftUsageService.close(),
			peerTaskReleaseApi.close(),
			peerTaskClaimApi.close(),
		]).then(() => undefined);
		return runtimeOwnedBackgroundServicesShutdown;
	};
	const closeRuntimeServerResources = async (): Promise<void> => {
		stopStartingNewBackgroundWork();
		await beginRuntimeOwnedBackgroundServicesShutdown();
		// 先于会话拆除停止：把此刻仍存活进程的生命周期冲刷成 episode，而不是记成「进程退出」。
		taskAttributedProcessTreeResourceSampler.stop();
		networkSampler.stop();
		stopSystemLoadAndRuntimeStatusSampler?.();
		await subscriptionQuotaForecastService.stop();
		taskAgentConversationModelTokenUsageJournalMonitor.stop();
		taskWorktreeDiskUsageMeasurementMonitor.stop();
		stopKanbanRuntimeProcessSelfResourceSampleMonitor();
		// ACP agent 是持有 stdio 的真子进程：不在这里拆掉，关服后它还活着、还能改仓库，
		// 而且它占着的 stdio 管道会把 Kanban 进程本身的退出一起拖住。
		for (const service of acpTaskSessionServiceByWorkspaceId.values()) {
			service.disposeAllTaskSessions();
		}
		acpTaskSessionServiceByWorkspaceId.clear();
		acpWorkspacePathByWorkspaceId.clear();
		// 优雅退出主动销号，于是下一个实例不必等满宽限期才敢判本实例已死——重启后的排队 prompt
		// 提醒因此立刻生效，而不是迟到一个宽限期。非优雅退出没有这一步，靠宽限期兜底。
		await runtimeProcessInstanceHeartbeat.stop();
		await deps.runtimeStateHub.close();
		stopEventLoopDelayMonitor();
		stopProcessFileDescriptorWatermarkMonitor();
		stopExternallyAppendedDiagnosticLogRotation();
		await terminalWebSocketBridge.close();
		registerPeerKanbanInstanceIngressListenerReconciliation(null);
		registerPeerKanbanInstanceLiveConnectionGrantEnforcement(null);
		registerPeerKanbanInstanceActiveIncomingConnectionsReader(null);
		await peerKanbanInstanceIngressServerManager?.close();
		peerKanbanInstanceIngressServerManager = null;
		await activatedInterWorkUnitRelationLedgerLiveCapture.deactivate();
		await stopHttpServerFromAcceptingConnections();
		// 告警档案 worker 里可能还排着关停过程中批量产生的事件（会话中断等）：有界等它落盘并关闭，
		// 否则会随 process.exit 一起丢掉。等不到也不拖住退出。
		await Promise.race([
			closeDefaultTaskIncidentEventArchive().catch(() => undefined),
			new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 3_000).unref()),
		]);
	};

	try {
		// 监听前先接管已有记录。重启默认没有有效主持，不能让恢复器看见前一任的写权。
		try {
			const store = deps.readPrivateTrial && !deps.chair && !deps.chiefConversation ? await findTrial() : undefined;
			if (store) {
				const { workspaceId, taskId } = store.selected.task;
				trial = new Trial(store, {
					serialize: (run) =>
						taskCardActionPerTaskCommandSerializer.runTaskCardActionCommandSeriallyForTaskCards(
							workspaceId,
							[taskId],
							run,
						),
					live: () => findRuntimeSessionSummary(workspaceId, taskId),
					liveSummary: (id) => findRuntimeSessionSummary(workspaceId, id),
					workspacePath: () => deps.workspaceRegistry.getWorkspacePathById(workspaceId),
					context: () => ({
						runtimeApi,
						taskCardActionApi: createTaskCardActions(createWorkspaceControlApi()),
						kanbanRequestOriginActorEvidence: {
							decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
						},
					}),
				});
			}
			const configuredChair = trial?.installation ?? deps.chair;
			if (configuredChair) {
				authenticateChair = await installChair(
					configuredChair,
					async (task, text, idempotencyKey) => {
						const workspacePath = deps.workspaceRegistry.getWorkspacePathById(task.workspaceId);
						if (!workspacePath) return false as const;
						const result = await runtimeApi.enqueueAgentIdleGatedProgrammaticTaskChatMessage(
							{ workspaceId: task.workspaceId, workspacePath },
							{
								taskId: task.taskId,
								expectedTaskCreatedAt: task.taskCreatedAt,
								text,
								idempotencyKey,
								source: trial ? "chief_of_staff" : "user-intent",
								maxWaitForAgentIdleMs: 3600000,
								promptSha256: createHash("sha256").update(text).digest("hex"),
							},
							{
								decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
								verifiedChairOperation: idempotencyKey,
							},
						);
						if (!result.ok) {
							if (!result.idempotencyConflict) return false as const;
							throw new Error("改口通知未确认入队");
						}
					},
					{ notifyQueueMutated: queuedTaskPromptDeliveryDispatcher.notifyQueueMutated },
				);
				await trial?.installed(authenticateChair);
			}
		} catch (error) {
			if (deps.chair || !deps.readPrivateTrial) throw error;
			// 可选试用的私有状态不得阻断普通看板。保留已接通的所属端写保护，绝不复活旧任。
			trial?.unavailable();
			deps.warn("全局 Agent 试用状态暂不可用，已停止试用写入。普通看板继续运行。");
		}
		await new Promise<void>((resolveListen, rejectListen) => {
			networkSampler.start();
			server.once("error", rejectListen);
			server.listen(getKanbanRuntimePort(), getKanbanRuntimeHost(), () => {
				server.off("error", rejectListen);
				taskVisualizationArtifactApi.startRecovery();
				fileExchangeApi.startPeriodicGarbageCollection();
				peerTaskReleaseApi.startRecovery();
				peerTaskClaimApi.startRecovery();
				resolveListen();
			});
		});
	} catch (error) {
		await closeRuntimeServerResources().catch((cleanupError: unknown) => {
			deps.warn(
				`启动失败后的资源释放失败：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
			);
		});
		throw error;
	}

	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Failed to start local server.");
	}
	peerKanbanInstanceIngressServerManager = createPeerKanbanInstanceIngressServerManager({
		acceptAuthenticatedTerminalWebSocketUpgrade:
			terminalWebSocketBridge.acceptAuthenticatedUpgradeFromPeerKanbanInstanceIngress,
		acceptAuthenticatedPeerStateStreamWebSocketUpgrade: deps.runtimeStateHub.handlePeerInstanceStateStreamUpgrade,
		onPeerAccessSettingsChanged: deps.runtimeStateHub.notifyPeerAccessSettingsChanged,
		createTrpcContextForPeerKanbanInstanceAccessor: createTrpcContext,
		warn: deps.warn,
	});
	registerPeerKanbanInstanceIngressListenerReconciliation(
		peerKanbanInstanceIngressServerManager.reconcileWithPersistedSettings,
	);
	registerPeerKanbanInstanceLiveConnectionGrantEnforcement(
		peerKanbanInstanceIngressServerManager.disconnectLiveConnectionsNoLongerPermittedByTheirGrant,
	);
	registerPeerKanbanInstanceActiveIncomingConnectionsReader(
		peerKanbanInstanceIngressServerManager.getActiveIncomingConnections,
	);
	// 对端入口是可选能力：它起不来（设置损坏、地址未就绪等）只意味着其他实例暂时访问不了本实例，
	// 绝不能让本机看板的启动失败。
	await peerKanbanInstanceIngressServerManager.reconcileWithPersistedSettings().catch((error: unknown) => {
		deps.warn(`对端入口启动失败，本机看板不受影响：${error instanceof Error ? error.message : String(error)}`);
	});
	const activeWorkspaceId = deps.workspaceRegistry.getActiveWorkspaceId();
	const url = activeWorkspaceId
		? buildKanbanRuntimeUrl(`/${encodeURIComponent(activeWorkspaceId)}`)
		: getKanbanRuntimeOrigin();

	backupScheduler.start();
	providerSync.start();
	recoveredCockpitAnswers = recoverHandlingRecords()
		.catch(() => deps.warn("驾驶舱回答索引暂不可核对"))
		.finally(cockpitBackfill.request);

	await reconcilePersistedAuxiliaryAiSharedRoute().catch(() => deps.warn("辅助 AI 共享首选补选失败，保留原配置。"));
	// 启动即扫一次：账本里存的是绝对到期时刻，故 Kanban 停机期间流逝的时间自然计入，
	// 重启后能直接把「停机时早就到期」的记录处理掉，不需要任何补偿逻辑。
	taskClosureRecoveryMonitor.start();
	taskEditorCreationSubmissionApi.start();
	backlogTaskStartReadinessRecovery.start();
	agentSessionIdleCompactionScheduler.start();
	agentSessionInactivityReclamationScheduler.start();
	taskLookupConversationApi.start();
	queuedTaskPromptDeliveryDispatcher.start();
	taskCommandExecutionApi.startRecovery();
	columnAutoflow.start();
	postDeployVerificationRecovery = startPostDeployVerificationRecovery(readVerificationBoard);
	verificationExecutionRecoveryLifecycle = startVerificationExecutionRecoveryLifecycle({
		readCurrentTaskIncarnationCreatedAtEpochMs: async (workspaceId, taskId) => {
			const board = await loadWorkspaceBoardById(workspaceId, {
				requireCompleteRead: true,
				requireExistingBoard: true,
			});
			return board.columns.flatMap((column) => column.cards).find((card) => card.id === taskId)?.createdAt ?? null;
		},
	});
	taskMainSessionHandoverApi.start();
	// 与回收调度器同在 listen 之后启动：它要读三种 transport 的会话 summary 作为归因根。
	taskAttributedProcessTreeResourceSampler.start();
	stopSystemLoadAndRuntimeStatusSampler = startRuntimeSystemLoadAndRuntimeStatusSampler({
		dataDirectoryPath: getRuntimeHomePath(),
		listAgentSessionSummaries: () =>
			Array.from(
				new Set([
					...deps.workspaceRegistry.listManagedWorkspaces().map(({ workspaceId }) => workspaceId),
					...acpTaskSessionServiceByWorkspaceId.keys(),
				]),
			).flatMap((workspaceId) => listProjectRuntimeSessionSummaries(workspaceId)),
		onSnapshot: (snapshot) => {
			resources = snapshot;
			deps.runtimeStateHub.broadcastSystemLoadAndRuntimeStatusUpdated(snapshot);
		},
	});
	taskAgentConversationModelTokenUsageJournalMonitor.start();
	subscriptionQuotaForecastService.start();
	taskWorktreeDiskUsageMeasurementMonitor.start();
	promptDraftUsageService.startInitialHistoricalBackfill();
	dailyWorkProgressStatisticsService.start();
	crossDevicePeriodicRefreshService.start();
	claudeAccountUsageMonitorService.start();
	dispatchedWorkMonitoringService.start();

	return {
		url,
		stopAllActiveRuntimeSessionsForShutdown,
		stopAcceptingNewWorkBeforeRuntimeExit: ({ closeBrowserConnectionsBecauseRuntimeIsRestarting }) => {
			stopStartingNewBackgroundWork(closeBrowserConnectionsBecauseRuntimeIsRestarting);
			void beginRuntimeOwnedBackgroundServicesShutdown().catch((error: unknown) => {
				deps.warn(`运行时后台服务关闭失败：${error instanceof Error ? error.message : String(error)}`);
			});
			if (closeBrowserConnectionsBecauseRuntimeIsRestarting) {
				deps.runtimeStateHub.closeBrowserConnectionsBecauseRuntimeIsRestarting();
				terminalWebSocketBridge.closeBrowserConnectionsBecauseRuntimeIsRestarting();
			}
			// 不在这里等：在途请求（含触发 handover 的那条 tRPC 响应）照常完成，close 时再等它们收尾。
			void stopHttpServerFromAcceptingConnections().catch(() => undefined);
			// 对端入口与主端口同时停止受理：否则来访实例的写请求会落到一个后台服务正在拆除的 runtime 上。
			void peerKanbanInstanceIngressServerManager?.close().catch(() => undefined);
			return {
				waitForRuntimeOwnedBackgroundServicesToStopBeforeSessionDetach: beginRuntimeOwnedBackgroundServicesShutdown,
				waitForAlreadyStartedQueuedPromptDispatchAttemptsToSettle:
					queuedTaskPromptDeliveryDispatcher.waitForAlreadyStartedDispatchAttemptsToSettleForRuntimeHandover,
				stopRemainingQueuedPromptDispatchAttemptsBeforeSessionDetach: () => {
					queuedTaskPromptDeliveryDispatcher.stop();
					for (const { terminalManager } of deps.workspaceRegistry.listManagedWorkspaces()) {
						terminalManager.revokeProgrammaticInputDeliveryEligibilityForRuntimeHandover();
					}
				},
			};
		},
		countAgentSessionsAffectedByRuntimeExit,
		close: closeRuntimeServerResources,
	};
}
