import { homedir } from "node:os";
import { prepareCodexPersistentDirectoryIdentity } from "../codex-conversation-storage/codex-persistent-directory-identity";
import { readLegacyCodexWriterResumeSettings } from "../codex-conversation-storage/legacy-codex-configuration-writer-binding";
import { preserveRetiredCodexWriterInputForSession } from "../codex-conversation-storage/legacy-codex-retained-terminal-input";
import type { RuntimePtySessionProcessOwnership } from "../core/agent-session-pty-host-diagnostics-contract";
import {
	preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot,
	projectLegacyWorkPhaseGoalIntoExistingProgress,
} from "../core/agent-work-progress";
import type { RuntimeAutomaticAgentFailureContinuation } from "../core/api-contract";
import {
	assertNotHomeAgentSession,
	HOME_AGENT_RETIRED_EXECUTION_ERROR,
	isHomeAgentSessionId,
	isRetiredHomeAgentLaunch,
} from "../core/home-agent-session";
import { recordTaskSessionStartDiagnostic } from "../diagnostics/task-session-start-diagnostics-logger";
import {
	KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV,
	KANBAN_TASK_INBOX_DIR_ENV,
	KANBAN_TASK_OUTBOX_DIR_ENV,
} from "../file-exchange/file-exchange-contract";
import { ensureTaskFileExchangeDirectories } from "../file-exchange/file-exchange-storage-paths";
import { captureClaudeTaskLaunch } from "../hot-fork/claude-launch";
import {
	persistAutomaticAgentFailureContinuation,
	readAutomaticAgentFailureContinuations,
} from "../state/automatic-agent-failure-continuation-store";
import { hasSessionOwnedBackgroundAgentExecutionRequiringRetention } from "../state/session-owned-background-agent-executions";
import { ensureTaskScratchDirectory, KANBAN_TASK_SCRATCH_DIR_ENV } from "../workspace/task-scratch-directory";
import { readAntigravityLaunchVersion } from "./antigravity-auto-compact-override-env";
import {
	type AutomaticFailureContinuationAttemptResult,
	claudeAutomaticFailureContinuationMayStartWrite,
	createAutomaticAgentFailureContinuationCoordinator,
	hasCompletionReviewForSubmittedAutomaticFailureContinuation,
	isAutomaticAgentFailureContinuationActive,
} from "./automatic-agent-failure-continuation-coordinator";
import {
	buildAutomaticAgentFailureContinuationPrompt,
	classifyCodexNativeTurnRetryableFailureReason,
	deliverAutomaticAgentFailureContinuationNativePrompt,
} from "./automatic-agent-failure-continuation-native-delivery";
import {
	createCodexCapturedDraftPromptRecoveryCoordinator,
	runCodexDraftStashOperation,
} from "./codex-draft-stash-operation";
import { persistHostedSessionRuntimeAdoptionAcceptanceReceipt } from "./hosted-session-runtime-adoption-acceptance-receipt";
// PTY-backed runtime for non-Cline task sessions and the workspace shell terminal.
// It owns process lifecycle, terminal protocol filtering, and summary updates
// for command-driven agents such as Claude Code, Codex, Gemini, and shell sessions.

import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	type AntigravityPendingAskQuestionStep,
	type AntigravityTranscriptTailStepObservation,
	alignEpochMsFloorToAntigravitySecondPrecision,
	buildAntigravityNativeTranscriptPath,
	getAntigravityUserHomeDirectoryPath,
} from "../agent-session-history/antigravity-native-transcript";
import { readCodexNativeAgentTurnExecution } from "../agent-session-history/codex-native-agent-turn-execution-reader";
import { inspectCodexNativeConversationTranscriptBeforeResume } from "../agent-session-history/codex-native-conversation-transcript-location-for-resume";
import {
	type CodexPromptSubmissionAcceptanceReconciliation,
	reconcileCodexPromptSubmissionAcceptance,
	requiresLegacyHookPromptTextNormalizationReconciliation,
	submittedPromptSha256,
} from "../agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import { readNativeAgentConversationActivity } from "../agent-session-history/native-agent-conversation-activity-reader";
import { AgentSessionPtyHostUnreachableError } from "../agent-session-pty-host/runtime-client/agent-session-pty-host-controller-connection";
import { serializeHostedSessionTerminalModes } from "../agent-session-pty-host/wire-protocol/hosted-session-terminal-mode-checkpoint";

import {
	buildCodexConversationStorageEnvironment,
	getManagedCodexConversationStorageHomeDirectoryPath,
	prepareManagedCodexConversationStorageHome,
	resolveMigratedCodexConversationHome,
	resolveRecordedCodexConversationHome,
	resolveUserCodexHomeDirectoryPath,
	withCodexConversationStorageOperationLock,
} from "../codex-conversation-storage/codex-conversation-storage-home";
import type {
	prepareCodexNativeSessionControlHostLaunch,
	restoreCodexNativeSessionControlHostCleanupAfterRuntimeRestart,
} from "../codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import { readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification } from "../codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import {
	NativeIndependentUserTurnDeliveryError,
	NativeIndependentUserTurnMessageAlreadyAccepted,
	NativeIndependentUserTurnSubmissionRecoverySuspended,
} from "../codex-native-session-protocol/native-independent-user-turn-delivery-gate";
import { isSameAgentNativeConversationSessionIdentity } from "../commands/hook-events/agent-native-conversation-session-identity-extraction";
import {
	assertRuntimeAgentIsNotRetired,
	canAgentResumeByRecordedNativeConversationSessionId,
	isAgentNativeConversationHoldableByHarnessBackgroundSessionDaemon,
	isAgentNativeConversationSessionIdAssignedByKanbanBeforeLaunch,
	isRestorationContinuationGuardDisarmedOnTerminalSubmissionEdge,
	resolveRuntimeAgentSessionTransportFromSummary,
} from "../core/agent-catalog";
import {
	recordEffectiveAgentConversationActivityPatch,
	resolveCurrentAgentProcessUserTurnIdleRetentionStarted,
	resolveLastEffectiveAgentConversationActivityObservation,
	selectLatestAntigravityNativePromptCacheReference,
} from "../core/agent-conversation-activity-observation";
import {
	type AgentConversationSessionResumeAddressing,
	describeRefusedAmbiguousExecutionWorkingDirectoryResumeAddressing,
	resolveAgentConversationSessionResumeAddressing,
	type TaskConversationSessionSharingExecutionWorkingDirectory,
} from "../core/agent-conversation-session-resume-addressing";
import type {
	CodexNativePromptDeliveryEvidence,
	RuntimeActiveBackgroundWorkSummary,
	RuntimeAgentCurrentWorkPhaseGoal,
	RuntimeAgentId,
	RuntimeAgentNativeConversationHeldByHarnessBackgroundSessionObservation,
	RuntimeAgentNativeConversationPersistenceObservation,
	RuntimeAgentNativeConversationSessionIdentity,
	RuntimeAgentSessionReclamationOutcome,
	RuntimeAgentSessionTransport,
	RuntimeAgentWorkProgressEntry,
	RuntimeAgentWorkspaceTrustPolicy,
	RuntimeLastAgentConversationPromptCacheReferenceObservation,
	RuntimeLastConversationProgressObservation,
	RuntimeLastEffectiveAgentConversationActivityObservation,
	RuntimeMainAgentConversationModelRequestDispatchEvidenceKind,
	RuntimeSubmittedPromptTextNormalization,
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskConnectionRetry,
	RuntimeTaskConversationMode,
	RuntimeTaskConversationSessionMetadata,
	RuntimeTaskHookActivity,
	RuntimeTaskImage,
	RuntimeTaskInterruptionEvidence,
	RuntimeTaskInterruptionKind,
	RuntimeTaskSessionLiveness,
	RuntimeTaskSessionReviewReason,
	RuntimeTaskSessionState,
	RuntimeTaskSessionSummary,
	RuntimeTaskSessionUserTurnKind,
	RuntimeTaskTerminalDeliveryContention,
	RuntimeTaskTurnCheckpoint,
	RuntimeTerminalInputBoxStashResponse,
	RuntimeTerminalWsExitReason,
	TerminalDeliveryFailureReason,
	TerminalDeliveryStatus,
	TerminalInputBoxStashFidelity,
	TerminalInputBoxStashOutcome,
} from "../core/api-contract";
import { DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY, runtimeTaskSessionSummarySchema } from "../core/api-contract";
import {
	buildCodexNativeAgentTurnExecutionIdentity,
	buildCodexNativeAgentTurnExecutionSemanticGuard,
	type CodexNativeAgentTurnExecutionObservation,
	canCorrectCodexReviewMisclassificationForSameNativeTurn,
	isCodexNativeTerminalOutcomeForCurrentTurn,
	isCodexReviewMisclassificationNativeReconciliationCandidate,
	isCurrentCodexNativeAgentTurnExecutionObservation,
} from "../core/codex-native-agent-turn-execution-observation";
import {
	type CodexNativeDirectInputReadinessObservation,
	canReconcileCodexAwaitingInputWithNativeDirectInputReadiness,
	isUnchangedCodexAwaitingInputNativeReconciliationCandidate,
} from "../core/codex-native-direct-input-readiness";
import {
	type CodexNativePromptDeliveryLedgerBinding,
	createCodexNativePromptDeliveryJournal,
} from "../core/codex-native-prompt-delivery-journal";
import { resolveKanbanCommandParts } from "../core/kanban-command";
import {
	createPriorAgentConversationResumption,
	isPriorAgentConversationResumptionRequested,
	type ReclaimedTaskSessionDeliveryWakeCause,
	resolvePriorAgentConversationResumptionPolicy,
} from "../core/prior-agent-conversation-resumption";
import {
	matchPromptDraftAgainstSubmittedUserPrompt,
	normalizePromptTextForUsageMatching,
	type PromptDraftUserPromptMatchKind,
} from "../core/prompt-draft-user-prompt-matching";
import {
	applySessionFacets,
	buildTaskInterruptionEvidence,
	canObserveCompletedAgentTurnForCurrentUnacceptedPromptSubmission,
	currentTaskInterruptionEvidence,
	deriveAgentResponseGenerationStopSignalConfidence,
	deriveSessionFacetsFromLegacyState,
	isAgentOutputQuiet as evaluateAgentOutputQuiet,
	hasActiveBackgroundWorkEvidence,
	hasRestorationContinuationGuardOutlivedItsMaximumArmedDuration,
	isAwaitingUserReviewTurn,
	isNeverStartedPlaceholderWithoutRuntimeIdentity,
	isParkedAwaitingDispatchedBackgroundWork,
	isReclamationDeadlineStillCurrentForSession,
	isRestorationContinuationGuardArmed,
	isRestorationContinuationGuardDeclaredArmedIgnoringMaximumArmedDuration,
	isSessionInActiveTurn,
	isSessionInterruptedMidWork,
	MODAL_USER_DECISION_TURN_KINDS,
	mergeSummaryWithFacets,
	resolveSessionFacets,
	type SummaryWriteDomainEventTiming,
	VALIDATION_KEEP_WHILE_AGENT_OUTPUT_QUIET_MS,
} from "../core/session-activity";
import {
	areSubmittedPromptTextsEqualForReceiptConfirmation,
	listNormalizedSubmittedPromptTextCandidatesForAgentReceiptMatching,
} from "../core/submitted-prompt-text-receipt-equality";
import { classifyTaskInterruptionError } from "../core/task-interruption-message";

function doesNativeSubmittedPromptTextMatchExpectedSha256(
	nativeSubmittedPromptText: string,
	expectedSha256: string,
	options: {
		agentId?: string | null;
		normalization?: RuntimeSubmittedPromptTextNormalization;
	},
): boolean {
	const normalization = options.normalization ?? "preserve_internal_whitespace";
	return listNormalizedSubmittedPromptTextCandidatesForAgentReceiptMatching(nativeSubmittedPromptText, {
		agentId: options.agentId,
	}).some((candidateText) => submittedPromptSha256(candidateText, normalization) === expectedSha256);
}

import type { TaskChatDeliveryWriteValidator } from "../core/task-chat-delivery-write-validation";
import {
	TaskExecutionBlockedByPeerInstanceOwnershipTransferError,
	type TaskPeerInstanceOwnershipTransferExecutionBlock,
} from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { TERMINAL_INPUT_BOX_FAILURE_NOTES } from "../core/terminal-input-box-contention";
import { parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId } from "../core/user-shell-terminal-session-task-id";
import {
	logAgentSessionRetentionInfo,
	logAgentSessionRetentionWarning,
} from "../diagnostics/agent-session-retention-logger";
import {
	recordTaskSessionAutoRestartDecision,
	recordTaskSessionStartRequestFoldedIntoRunningSession,
	type TaskSessionStartOrigin,
} from "../diagnostics/pty-session-spawn-attribution-probe";
import { appendDiagnosticEventToRotatingJsonlJournal } from "../diagnostics/rotating-jsonl-diagnostic-event-journal";
import { reportSuppressedFailure } from "../diagnostics/suppressed-failure-reporter";
import { logTuiFreezeError, logTuiFreezeWarning } from "../diagnostics/tui-freeze-logger";
import {
	isProcessAlive,
	trySnapshotDescendantPids,
	trySnapshotShellToolCommandDescendantPids,
} from "../server/agent-session-descendant-process-inspection";
import { isAgentSessionRetentionDeadlineBearing } from "../server/agent-session-response-generation-stop-observer";
import type { PersistedAgentSessionReclamationDeadlineRecord } from "../state/agent-session-reclamation-deadline-store";
import {
	ANTIGRAVITY_FORK_PROMPT_MISSING_HINT,
	consumeAntigravityForkPrompt,
	type PendingAntigravityForkPrompt,
	pendingForkPromptHint,
	restoreAntigravityForkPrompt,
	retainAntigravityForkPrompt,
} from "../state/antigravity-pending-fork-prompt";
import {
	beginManagedTaskPromptDelivery,
	type ManagedTaskPromptDeliveryHandle,
	settleManagedTaskPromptDeliveryWithoutBlocking,
} from "../state/managed-task-prompt-delivery-coordinator";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../state/queued-task-prompt-delivery-store";
import { persistHandedToHarnessSystemPromptSnapshot } from "../state/workspace-state";
import { buildRedactedAbnormalExitTerminalTailText } from "./abnormal-exit-terminal-tail-text";
import {
	createAgentOutputSubstanceMemory,
	detectFreshSubstantiveAgentOutputFromStripped,
} from "./agent-output-substance";
import {
	type AgentAdapterLaunchInput,
	type AntigravityAutoCompactOverridePolicy,
	BRACKETED_PASTE_TRAILING_SUBMIT_CARRIAGE_RETURN,
	type ClaudeAutoCompactWindowPolicy,
	type CodexContextWindowAutoCompactPolicy,
	type PreparedAgentLaunch,
	prepareAgentLaunch,
	resolveAgentOutputTransitionDetectionForAgentId,
	toBracketedPasteFramingWithoutTrailingSubmit,
} from "./agent-session-adapters";
import { captureAgentSessionForkReplayLaunchArguments } from "./agent-session-fork-replay-launch-arguments-capture";
import { materializeTaskAgentSessionForExecutionWorkingDirectory } from "./agent-session-materialization";
import {
	type AgentUserQuestionSelectorDismissalOutcome,
	dismissAgentUserQuestionSelectorUntilTerminalInputBoxVisible,
} from "./agent-user-question-selector-dismissal-before-programmatic-answer-delivery";
import {
	hasExplicitAntigravityConversationSelectionForRestart,
	readExplicitAntigravityConversationSelection,
	removeAntigravityConversationSelectionAndPromptFromStartupArguments,
	removeAntigravityConversationSelectionPromptAndModeFromStartupArguments,
	validateAndMergeAntigravityStartupArguments,
} from "./antigravity-additional-startup-arguments";
import { readAntigravityStartupPromptEvidence } from "./antigravity-startup-prompt-evidence";
import { readAntigravityTerminalComposerOccupancy } from "./antigravity-terminal-composer-occupancy";
import {
	type AntigravityTerminalStatus,
	hasActiveAntigravityNativeBackgroundWork,
	isAntigravityActiveProcessEligibleForIdleStallAutoReview,
	isAntigravityConversationId,
	isAntigravityTerminalStateActiveExecution,
	readAntigravityTerminalStatus,
} from "./antigravity-terminal-status";
import { hasAntigravityWorkspaceTrustPrompt } from "./antigravity-workspace-trust";
import {
	type ClaudeCodeBackgroundSessionDaemonClient,
	describeClaudeCodeResumeTargetHeldByBackgroundSessionRefusal,
	followClaudeCodeConversationContinuedInChainFromTranscript,
	inspectClaudeCodeResumeTargetBackgroundSessionReclaimability,
	runClaudeCodeResumeTargetBackgroundSessionOwnershipPreflight,
} from "./claude-code-background-session-ownership-preflight-before-resume";
import {
	describeClaudeCodeResumeTargetTranscriptMissingRefusal,
	type inspectClaudeCodeResumeTargetTranscriptPresence,
} from "./claude-code-resume-target-transcript-presence-preflight";
import { CLAUDE_INBOX_DELIVERY_ENABLED, deliverClaudeInboxMessage } from "./claude-inbox-delivery";
import {
	hasClaudeInteractivePrompt,
	hasClaudeStartupUiRendered,
	// startup readiness 的 wall-clock 兜底超时值。source-of-truth 常量名在 claude-readiness.ts
	// 仍为 claude 前缀（该文件超出本 issue 的改动范围），但该机制现由 claude 与 kimi 共用，
	// 故在此以 agent-generic 别名引入，使共享使用点读起来不含歧义。
	CLAUDE_STARTUP_READINESS_TIMEOUT_MS as STARTUP_READINESS_TIMEOUT_MS,
} from "./claude-readiness";
import {
	hasClaudeTrustStartupEvidence,
	isClaudeOutputPastWorkspaceTrustPrompt,
	isClaudeTrustMenuVisible,
	isSelectedClaudeTrustOption,
	readClaudeTrustSelection,
	shouldAutoConfirmClaudeWorkspaceTrust,
	stopWorkspaceTrustTimers,
	WORKSPACE_TRUST_CONFIRM_DELAY_MS,
} from "./claude-workspace-trust";
import {
	hasExplicitCodexConversationSelectionForRestart,
	hasExplicitCodexRemoteConnectionForRestart,
	mergeCodexAdditionalStartupArgumentsForRestart,
	removeCodexConversationSelectionAndPromptFromStartupArguments,
} from "./codex-additional-startup-arguments-for-restart";
import {
	type CodexDraftStashEditorBridge,
	getCodexDraftStashOperationDirectory,
	prepareCodexDraftStashEditorBridge,
	readCodexDraftEditorReservation,
	readCodexDraftStashEditorBridge,
	readCodexDraftStashJson,
	releaseCodexDraftEditorReservation,
	reserveCodexDraftEditorInvocation,
	writeCodexDraftStashJsonDurably,
} from "./codex-draft-stash-editor-bridge";
import {
	buildCodexModelCapacityErrorDetectionTurnIdentity,
	createCodexModelCapacityErrorDetector,
} from "./codex-model-capacity-error-detection";
import { deliverCodexNativePromptWithoutChangingComposer } from "./codex-native-prompt-delivery";
import {
	hasCodexInteractivePrompt,
	hasCodexStartupPromptReady,
	hasCodexUnsubmittedProgrammaticPrompt,
} from "./codex-readiness";
import { resolveResumedCodexReasoningEffortOverride } from "./codex-reasoning-effort-resume-selection";
import { readCodexTerminalComposerOccupancy } from "./codex-terminal-composer-occupancy";
import { hasCodexWorkspaceTrustPrompt, shouldAutoConfirmCodexWorkspaceTrust } from "./codex-workspace-trust";
import {
	assignCursorAgentChatIdBeforeLaunch,
	buildKanbanEstablishedAgentNativeConversationSessionIdentity,
	describeCursorAgentConversationNeverEstablishedResumeRefusal,
} from "./cursor-agent-chat-id-assignment-and-resume-preflight-before-launch";
import {
	inspectKanbanAssignedCursorAgentChatFirstPromptPersistence,
	type KanbanAssignedCursorAgentChatFirstPromptPersistenceWatch,
	pickCursorAgentChatStoreEnvironmentOverrides,
	runCursorAgentChatResumeTargetPreflight,
	wasKanbanAssignedCursorAgentChatConversationEstablishedAtExit,
} from "./cursor-agent-chat-launch-identity-orchestration";
import {
	armHarnessBackgroundSessionReclaimWatch,
	cancelHarnessBackgroundSessionReclaimWatch,
	createIdleHarnessBackgroundSessionReclaimWatchState,
	type HarnessBackgroundSessionReclaimWatchState,
} from "./harness-background-session-reclaim-watch-after-unsafe-resume-refusal";
import { KANBAN_HOOK_TASK_ID_ENV, KANBAN_HOOK_WORKSPACE_ID_ENV } from "./hook-runtime-context";
import { buildTerminalEnvironment } from "./kanban-pty-child-process-terminal-environment";
import {
	evaluateKanbanWorkspaceTrustDecisionSync,
	type KanbanWorkspaceTrustDecision,
	loadRegisteredProjectPathsSafely,
} from "./kanban-workspace-trust-policy";
import {
	hasKimiInteractivePrompt,
	hasKimiStartupPromptReady,
	hasKimiStartupUiRendered,
	hasKimiWorkspaceTrustAwaitingConfirmation,
	isKimiWorkspaceTrustNavigationOrConfirmationInput,
} from "./kimi-readiness";
import { NonRetryableAgentSessionLaunchPreparationError } from "./non-retryable-agent-session-launch-preparation-error";
import {
	getDefaultOutputReactionEngine,
	type OutputReactionActions,
	type OutputReactionContext,
	type OutputReactionEngine,
} from "./output-reactions";
import { ensureNetworkInterruptionResumeInstructionsFile } from "./output-reactions/network-interruption-continuation-instructions";
import {
	PreLaunchGateRejectedError,
	PtyAgentProcessConfirmedNotSpawnedError,
} from "./pty-agent-process-confirmed-not-spawned-error";
import type { PtyMaintenanceCompactionHost } from "./pty-idle-compaction-executor";
import { type PtyExitEvent, PtySession } from "./pty-session";
import { reduceSessionTransition, type SessionTransitionEvent } from "./session-state-machine";
import type { StashTaskTerminalInputBoxIntoPromptLibraryRequest } from "./stash-task-terminal-input-box-into-prompt-library";
import { recordTaskInterruptionFailureMessage } from "./task-interruption-journal";
import { extractTaskInterruptionErrorLine } from "./task-interruption-message";
import {
	deriveTaskSessionAutoRestartDecision,
	describeTaskSessionAutoRestartCircuitBreak,
	doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak,
	isImmediateStartupErrorExitCode,
	MINIMUM_PTY_LIFETIME_TO_COUNT_AS_HEALTHY_TASK_SESSION_START_MS,
	pruneAutoRestartTimestampsToRollingHour,
	selectLastNonEmptyAgentTerminalOutputLine,
	type TaskSessionAutoRestartCircuitBreakReason,
} from "./task-session-auto-restart-policy";
import {
	areTaskConversationSessionMetadataEqualForNativeIdentityRecovery,
	persistTaskSessionResumeRequestWaitingForNativeConversationIdentity,
	readTaskSessionNativeConversationIdentityEvidenceFingerprint,
	readTaskSessionNativeConversationIdentityFromOwnedCodexControl,
	readTaskSessionResumeRequestWaitingForNativeConversationIdentity,
} from "./task-session-native-conversation-identity-recovery";
import { backfillFoldedPastePlaceholdersFromPasteLedger } from "./terminal-input-box-folded-paste-placeholder-backfill";
import {
	CONSECUTIVE_CONFIRMED_EMPTY_SCREEN_READINGS_REQUIRED_TO_RECONCILE_INPUT_SIDE_LATCH,
	createTerminalInputBoxOccupancyTrackerState,
	isClaudeFrameProofOfEmptyInputBox,
	type ProgrammaticDeliveryInputBoxContentionVerdict,
	reconcileInputSideOccupancyLatchAgainstConfirmedEmptyScreenReading,
	recordMouseReportThatMayMoveInputBoxCursor,
	recordTerminalInputBytesIntoOccupancyTracker,
	resetTerminalInputBoxOccupancyTrackerComposition,
	resolveProgrammaticDeliveryInputBoxContention,
	resolveTerminalInputBoxOccupancy,
	type TerminalInputBoxOccupancy,
} from "./terminal-input-box-occupancy";
import {
	CLAUDE_TERMINAL_INPUT_BOX_GRAMMAR,
	hasNonDimmedTerminalInputBoxContent,
	locateTerminalInputBox,
	readClaudeComposerForDelivery,
	readTerminalInputBox,
	type TerminalInputBoxGrammar,
	type TerminalScreenSnapshot,
} from "./terminal-input-box-reader";
import { buildTerminalNativeConversationIdentityForAsynchronousWriteValidation } from "./terminal-native-conversation-write-target-identity";
import { stripAnsiAndControl } from "./terminal-output-normalization";
import {
	createTerminalProtocolFilterState,
	disableOscColorQueryIntercept,
	filterTerminalProtocolOutput,
} from "./terminal-protocol-filter";
import type {
	HostedTerminalPtyProcessSpawner,
	HostedTerminalPtySessionAdoptionCandidate,
	TerminalPtyProcessHandle,
} from "./terminal-pty-process-handle";
import type {
	ActiveProcessState,
	PendingProgrammaticDeliveryReceipt,
	TaskChatInputDeliveryOutcome,
	TaskChatInputDeliveryOutcomeObserver,
} from "./terminal-session-active-process-state";
import {
	buildTerminalSessionAdoptionRecord,
	type ParsedTerminalSessionAdoptionRecord,
	parseTerminalSessionAdoptionRecord,
	readAntigravityNativeBackgroundWorkObservationFromCarriedFields,
	readRecentlyAppliedHookEventDeliveryIdempotencyKeysFromCarriedFields,
} from "./terminal-session-adoption-record-for-runtime-restart";
import {
	capturePlannedHandoverTerminalMirrorCheckpoint,
	resolvePlannedHandoverTerminalMirrorCheckpointUsableForAdoption,
} from "./terminal-session-planned-handover-terminal-mirror-checkpoint";
import type { TerminalSessionListener, TerminalSessionService } from "./terminal-session-service";
import {
	type TerminalRestoreSnapshot,
	type TerminalRestoreSnapshotRead,
	type TerminalRestoreSnapshotRequest,
	TerminalStateMirror,
} from "./terminal-state-mirror";

// 环境构造与投递回执类型已迁到独立模块；从这里继续导出，保持既有调用方与测试的导入路径不变。
export { buildTerminalEnvironment };
export type { TaskChatInputDeliveryOutcome, TaskChatInputDeliveryOutcomeObserver };

const MAX_WORKSPACE_TRUST_BUFFER_CHARS = 16_384;
// EXPERIMENT_NODE: 接管记录推送去抖窗口；越长 host 侧记录越可能落后于 kill -9 前的最后状态，越短 socket 上越频繁。
const TERMINAL_SESSION_ADOPTION_RECORD_PUBLICATION_DEBOUNCE_MS = 250;
// EXPERIMENT_NODE: 接管后的 resize nudge 两步之间的间隔；TUI 需要看到一次真实的尺寸变化才会整屏重绘。
const POST_ADOPTION_RESIZE_NUDGE_RESTORE_DELAY_MS = 150;
// Antigravity 原生后台保活诊断节流窗口：首次推迟立即可观测，此后按 15 分钟节流记录，避免 60 秒 sweep 刷屏。
const ANTIGRAVITY_BACKGROUND_RECLAMATION_DEFERRAL_LOG_INTERVAL_MS = 15 * 60_000;
const ANTIGRAVITY_STALE_BACKGROUND_TASK_WARNING_MIN_WAIT_MS = 60 * 60_000;
const ANTIGRAVITY_STALE_BACKGROUND_TASK_WARNING_MIN_QUIET_MS = 15 * 60_000;
const ANTIGRAVITY_FORK_OPEN_FAILED_WARNING =
	"无法打开复刻后的 Antigravity 子会话，已停止自动投递新会话提示词以避免在空白对话中运行。";
// 同一事件的两次送达之间最多隔着多少条别的已应用 hook：CLI 重试在秒级，spool 重放发生在 runtime 回来之后、
// 期间 agent 被串行的同步 hook 卡住发不出几条新事件。
const MAX_RECENTLY_APPLIED_HOOK_EVENT_DELIVERY_IDEMPOTENCY_KEYS = 32;
const MAX_RECENTLY_ACCEPTED_AGENT_CONVERSATION_INPUT_EVENT_IDENTITIES_PER_ACTIVE_PROCESS = 128;
// 按键后请求转录读取的两拍：第一拍覆盖 Claude 写入中断标记的常见延迟，第二拍兜住观察器冷却与慢盘。
const CLAUDE_CODE_USER_INTERRUPTION_PROBE_DELAYS_MS = [1_500, 6_000] as const;
// Claude 中断可交还用户的模态待答：拒绝问题 / 计划 / 授权后按 Esc，TUI 回到空输入框而 hook 不报。
// needs_input（Notification 兜底的「待输入」）不在此列：它不表示 agent 停在某个具体决定上，中断不改变它。
const CLAUDE_CODE_MODAL_USER_TURN_KINDS_CLEARED_BY_USER_INTERRUPTION: ReadonlySet<RuntimeTaskSessionUserTurnKind | null> =
	new Set(["question", "plan_review", "permission"]);
// 去重只需覆盖「排队等待期间」的人工输入；排队条目最多等到 agent 结束一轮，近期几十条足够。
const MAX_RECENTLY_ACCEPTED_NATIVE_INPUTS_FOR_PROGRAMMATIC_DELIVERY_DEDUPE = 32;
const MAX_LIVE_OUTPUT_CHUNKS_BUFFERED_BEFORE_ADOPTED_SESSION_INSTALL = 256;
// 输出反应（output-reactions）扫描缓冲上限：镜像 workspace-trust 缓冲，约 16KB。
const MAX_OUTPUT_REACTION_SCAN_BUFFER_CHARS = 16_384;
// 用户近期手动输入抑制窗口：这段时间内不自动注入续跑，避免打断正在打字的用户。
const OUTPUT_REACTION_USER_INPUT_SUPPRESS_MS = 8_000;
// 后台任务消息 等「程序化已提交用户轮」投递（submitTaskChatInputWhenReady）：终端 agent（Claude/Codex）
// 刚在 Stop 后、TUI 仍处于重绘/过渡态时，立即写 bracketed paste 会出现「粘贴进输入框但末尾 CR 被吞、
// 不发送」的竞态（实测 后台任务消息 间歇性卡住）。故投递必须门控到提示符就绪，与
// submitConnectionDropContinuation / deferred-startup 同范式：先沉降、就绪轮询、deadline 兜底。
// 首次就绪探测前的沉降延时（给 Stop 后的 TUI 把提示符框重绘完整）。
const TASK_CHAT_INPUT_DELIVERY_SETTLE_MS = 1_000;
// 未就绪时的就绪轮询间隔。
const TASK_CHAT_INPUT_DELIVERY_RECHECK_MS = 1_500;
// 就绪轮询总时长上限：到点仍未就绪即转终态 delivery_failed{terminal_prompt_readiness_timeout}。
// 这里曾经是「尽力强制写一次」，形态 3 把它换成了诚实失败——TUI 从没就绪过时硬写，只是把文本泼进一个
// 未知形态的界面，而回执还说送达了。结构判定命中通常只要 1–3s，等满整个 deadline 意味着这个终端确实
// 不在能收消息的状态。仍远小于 调用方任务等待预算，
// 故调用方拿到失败后换新 key 重投时 prep 仍然有效。
const TASK_CHAT_INPUT_DELIVERY_DEADLINE_MS = 60_000;
// 人类争用输入框时的让路预算：deadline 之后至多再为人类让路这么久，到点转终态
// delivery_failed{human_terminal_contention_timeout}。
//
// 旧实现在这里做的是「到点**无条件保底强写**」，理由是旧不变量「投递绝不丢」。那条不变量已被替换：
// 把 paste 插进人类打了一半的那一行，是比丢一条投递更坏的结果——它会把两段互不相干的文本拼成一条
// 消息提交给 agent，而人类那半句再也拿不回来。新不变量是「投递结果绝不撒谎 + 可重投」：到点诚实
// 失败，RVF 拿到 human_terminal_contention_timeout 自行择机重投（那也正是「人在改这个仓库时，
// 这一轮评审本就不该跑」的语义）。
const TASK_CHAT_INPUT_DELIVERY_MAX_HUMAN_CONTENTION_YIELD_MS = 15_000;
// 「人此刻在不在这个终端跟前」的判据窗：距上次向**这个终端**手敲已超过它，就按人不在场处理。
// 取分钟量级而不是 OUTPUT_REACTION_USER_INPUT_SUPPRESS_MS 那 8 秒：8 秒判的是「正在打字」，
// 这里判的是「人还在不在」——打字停顿几十秒的人显然还在，只是在想。
//
// 判据对争用分层的两个分支恰好都对：框非空 + 刚敲过 = 人正在打，绝不动他的框；
// 框非空 + 很久没敲 = 人走开了、留了半句残字在框里，此时自动暂存抢占才是对他有利的处理。
const HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS = 5 * 60_000;
// 人类打开任务、切回可见终端或持续打字时，每 60 秒至多推进一次持久化的待命起点，避免逐键触发 summary/账本写入风暴；
// 节流窗口内的新活动保存在内存 lastUserInputAt / lastUserPresenceAt 中，并在回收前预检与同步门禁中实时生效。
const USER_ACTIVITY_IDLE_RETENTION_REANCHOR_THROTTLE_MS = 60_000;
const HUMAN_ACTIVITY_RECLAMATION_DEFERRAL_LOG_INTERVAL_MS = 10 * 60_000;
// 争用抢占连续被**同一个** outcome 拒绝多少次之后当场收尾（转终态
// delivery_failed{terminal_input_box_contended_but_unstashable}），而不是继续把让路预算耗满。
//
// 为什么需要它：抢占的失败里有一整类是**确定性**的——比如「输入侧确知框里有未提交内容、读屏却拿不到
// 正文」（input_box_content_unreadable_and_left_untouched）。它不会因为再等 1.5 秒而变，重试只是把
// 同一句话再说 49 遍。2026-08-20 那次事故里，一条投递就这样被拒了约 50 次、烧完 60s+15s 预算才收尾，
// 期间 RVF 那侧的 Stop hook 早已退出，没有任何人还在等这个结论。
//
// 为什么用**连续同一 outcome 计数**而不是枚举一张「确定性 outcome」白名单：白名单要求每新增一个
// outcome 都记得回来加一行，漏掉的那个会默认落进「无限重试到预算耗尽」——也就是这次事故的形态。
// 计数则相反，任何新 outcome 只要连着出现这么多次都会被判成「撞的是同一堵墙」而快速收尾；真正的瞬态
// （库锁竞争、换代）不会连续这么多拍都给出同一个 outcome，仍然走满预算。
//
// 唯一的例外在 holdOrPreemptContendedTerminalInputBox 里就地处理，且**不是**白名单式的「这个 outcome
// 算瞬态」，而是语义上的一整类：`another_terminal_input_box_stash_attempt_already_in_flight_for_this_task`
// 说的是「这次抢占没轮到执行」——它对「框拿没拿下来」一个字都没回答，因此按「这一拍没发生」处理、
// 不推进计数。把「没伸手」和「伸手没够到」混为一谈，会在另一次暂存耗时超过本阈值时把投递永久判死。
//
// **取值必须严格大于输入侧闩自愈所需的连拍数**，否则快速收尾会把自愈窗口整个掐掉：两者跑在同一条
// 1.5s 重探节拍上，若阈值相同，自愈只有唯一一次机会、且不容许任何一帧读不到框（TUI 重绘中、框被
// 全屏输出盖住都会读不到，是常态而非例外），实际等于自愈永不发生——2026-08-21 的真机复现里就是
// 这样：3 拍全部 located=false，收尾照常，自愈一次都没轮到。取 2 倍即给自愈留出「错过几帧也还能
// 重新攒满一轮」的余量。
//
// 由被除数一侧的常量**算**出来而不是各写一个数字：谁调大自愈连拍数却漏改这里，就会静默退回上面那种
// 「自愈永不发生」的形态，而那正是这条约束存在的理由。
// 当前取值 6：重探节拍 1.5s，故最快 ~9s 落终态（相对原先的 75s）。调用方带
// --wait-for-terminal-status 时这个量级才真正等得到真相。
const MAX_CONSECUTIVE_IDENTICAL_PREEMPTION_DECLINES_BEFORE_SETTLING =
	CONSECUTIVE_CONFIRMED_EMPTY_SCREEN_READINGS_REQUIRED_TO_RECONCILE_INPUT_SIDE_LATCH * 2;
// Fix B 让位（agent 停在模态待答，见 runTaskChatInputDeliveryAttempt）的**饿死上限**。
// 没有它就是 2026-08-08 那 49 分钟事故的第三条根因：让位分支置于 deadline 判定之前且无上限，
// 于是 deadline 强写永远够不到，投递每 RECHECK_MS 空探一次、既不落地也不报错、无限挂起。
// 到点转终态 delivery_failed{agent_awaiting_user_decision_timeout}——诚实失败远好于永远沉默。
const TASK_CHAT_INPUT_DELIVERY_MAX_USER_TURN_YIELD_MS = 120_000;
// 基线补证接受「原生记录比候选登记略早」的余量：前置 hook 与 PTY 回执的登记都可能晚于转录写入数秒。
const ACCEPTED_INPUT_BASELINE_EVIDENCE_PRECEDING_CANDIDATE_TOLERANCE_MS = 5_000;
// 写后确认（CR-swallow 闭环）：两处程序化 paste 注入（后台任务消息 与连接中断续跑）写完 bracketed paste 后，
// 隔这么久起一个确认 tick，检查输出是否在 paste 回显后重新流动。须 ≥ AGENT_OUTPUT_QUIET_THRESHOLD_MS（2s），
// 使被吞 CR 的 paste 在首个 tick 即读到「输出静默」；留 ~0.5s 余量避免边界抖动。
const SUBMIT_CONFIRM_DELAY_MS = 2_500;
// 未确认（输出仍静默 = CR 被吞、框卡 idle）时至多补发这么多次裸回车 `\r`；耗尽仍静默则打醒目 unconfirmed 日志收尾。
const SUBMIT_CONFIRM_MAX_RESENDS = 3;
// 整条确认链（含「用户正在手敲」让位重排）自**提交 CR 写入**起算的绝对收敛上界（等摄入证据那一段在它之前，
// 单独计入最坏预算，见下）。
// 单靠补发预算兜不住：让位重排刻意不消耗预算（用户停手后仍要留着预算把被吞的回车补上），
// 于是用户持续打字即可让确认链无限重排，回执永远停在 accepted_pending_submit_confirmation——
// 这是 2026-08-08「永远没有结论」那类缺陷在确认链上的残余形态。到点无论卡在哪一支都诚实收尾。
// 取值与投递阶段的人类打字让路预算 TASK_CHAT_INPUT_DELIVERY_MAX_DEADLINE_INPUT_YIELD_MS 一致（同为
// 跨仓契约里「人类打字让路」那一档），且 > 补发预算 SUBMIT_CONFIRM_DELAY_MS × (MAX_RESENDS + 1) = 10s，
// 故纯静默路径的收尾时机不变，本上界只对被让位拖长的链生效。
const SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS = 15_000;
// 普通确认预算不变；每条消息使用通用有界确认预算。
// 形态 2（粘贴进框但回车被吞）的**根治**：bracketed paste 的框架与提交用的 CR 分两次写，第二次以
// 「TUI 已摄入这段 paste」为门。旧实现把 `ESC[200~…ESC[201~CR` 拼在同一次 write 里，TUI 在重绘中途
// 一次性收到整串时会把末尾 CR 连同 `ESC[201~` 一起吞掉。补发裸 CR 的确认链自此退居真正的 backstop：
// 它兜的是「摄入证据出现了、CR 也发了、但 TUI 仍没提交」这类残余，而不再是主机制。
//
// 摄入证据取「PTY 有新输出到达」（TUI 收下 paste 必然回显或重绘），**不做文本匹配**：≥4 行的粘贴会被
// 折叠成 `[Pasted text #N +M lines]`，屏上根本没有原文可比对。
const PASTE_INGESTION_EVIDENCE_POLL_BEFORE_SUBMIT_MS = 60;
// agy redraws while the paste is still being ingested. Its first redraw does
// not mean it can accept Enter yet, especially when a prompt spans PTY chunks.
const ANTIGRAVITY_PASTE_SETTLE_MS = 750;
const ANTIGRAVITY_STARTUP_EVIDENCE_RETRY_DELAYS_MS = [0, 100, 250, 500, 1000, 2000, 4000, 8000];
// 等摄入证据的预算。到点仍无证据也照发 CR：那时的行为不劣于旧实现（旧实现连等都不等），且确认链仍在
// 后面兜底。故本门只消掉「同 chunk 到达即被吞」这一确定条件，不引入新的挂起点。
const PASTE_INGESTION_EVIDENCE_MAX_WAIT_BEFORE_SUBMIT_MS = 1_500;
// 一条程序化投递从受理到必然落定的最坏预算：就绪等待 deadline + 二选一让路里更长的那条 +
// 等 paste 摄入证据的预算（分离写引入，确认链自 CR 写入才起算，故这一段要单独计入）+
// 确认链真正的收敛上界（补发预算与绝对收敛上界取大者——后者正是为「让位重排不消耗补发预算」补的兜底，
// 只看补发预算会低估）。导出是给 runtime 启动清扫当「这条 pending 还可能有人在正常投递吗」的判据用的。
//
// 必须由上面这些常量**算**出来而不是写死一个数字：谁调大让路预算或收敛上界却漏改它，清扫就会开始把
// 并存实例的在途投递判成 delivery_failed，而终态写一次即定 —— 那种假失败事后不可纠正。
// 当前取值 196.5s，= 60s 就绪 + 120s 模态待答让位 + 1.5s 等摄入证据 + 15s 确认链收敛上界。
// 清扫阈值只能往保守（更大）一侧偏：早判一秒就是假失败，晚判一秒只是回执慢一秒。
export const TASK_CHAT_INPUT_DELIVERY_WORST_CASE_SETTLEMENT_BUDGET_MS =
	TASK_CHAT_INPUT_DELIVERY_DEADLINE_MS +
	Math.max(TASK_CHAT_INPUT_DELIVERY_MAX_USER_TURN_YIELD_MS, TASK_CHAT_INPUT_DELIVERY_MAX_HUMAN_CONTENTION_YIELD_MS) +
	PASTE_INGESTION_EVIDENCE_MAX_WAIT_BEFORE_SUBMIT_MS +
	Math.max(SUBMIT_CONFIRM_DELAY_MS * (SUBMIT_CONFIRM_MAX_RESENDS + 1), SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS);
// spawn 返回到 entry.active 装载完成之间到达的输出，先攒在这里、装完再补排空。此前无上限 push：
// 只要有任何一条路径让装载迟迟不发生（换代竞态、或将来在这段之间插进 await 后启动失败），这个数组
// 就会随 agent 输出一直涨。超限丢**最旧**的：终端回滚本就是「保留最近」的语义，丢开头的启动横幅
// 远比丢掉刚刚发生的那几屏可接受。
const MAX_PRE_ACTIVE_OUTPUT_CHUNKS_BUFFERED_BEFORE_SESSION_INSTALL = 512;
const DEFAULT_STALL_THRESHOLD_MS = 45_000;
const STALL_SCAN_INTERVAL_MS = 15_000;
// idle-live 自愈进 Review 的阈值：终端 agent 完工却不退出、turnOwner 卡在 agent 时，scanForStalls 观测到
// 「停在交互提示符 + 距最近实质产出（lastSubstantiveOutputAt，非 lastOutputAt——光标重绘会一直刷新它）超过
// 本阈值」即主动 transitionToReview 自愈。远大于 45s 日志阈值，取保守 5 分钟：主护栏是「停在交互提示符」这一
// 强信号（agent 确已空闲、非 mid-tool / 长构建），阈值只作次要防抖，宁可晚翻也不误翻正在干活的会话。
const IDLE_STALL_AUTO_REVIEW_THRESHOLD_MS = 5 * 60_000;

// 空闲自愈从「最近有效活动」与「本回合开始时刻」中较晚的一个起算：闲置很久后刚提交的新一轮还没有任何活动时，
// 只看前者会拿上一轮的旧时刻，一开工就判成空闲。两者都没有时退回会话启动时刻。
function resolveIdleStallAutoReviewBaselineAtMs(summary: RuntimeTaskSessionSummary): number | null {
	const latestObservedAtMs = Math.max(
		resolveLastEffectiveAgentConversationActivityObservation(summary)?.observedAtMs ?? 0,
		summary.agentResponseGenerationTurnStarted?.startedAt ?? 0,
	);
	return latestObservedAtMs > 0 ? latestObservedAtMs : summary.startedAt;
}
// 主会话有效对话静默达到 4 分钟（早于 5 分钟 idle_stall 自动交棒与 15 分钟 Running 静默分层阈值）时，
// 按 60 秒节流探查独立 pgid 的 shell 工具子进程，避免长跑测试/脚本/构建被误交棒 Review 或误标为静默。
const SHELL_TOOL_PROCESS_PROBE_QUIET_THRESHOLD_MS = 4 * 60_000;
const SHELL_TOOL_PROCESS_PROBE_MIN_INTERVAL_MS = 60_000;
const HOOK_USER_DECISION_MODAL_TOOL_NAMES = new Set([
	"askuserquestion",
	"ask_user_question",
	"exitplanmode",
	"exit_plan_mode",
]);
const MIRROR_VIEWPORT_READ_WARN_THRESHOLD_MS = 50;
// 重分析攒批窗口：首个待分析字节起 50ms 后统一执行 strip + 实质输出检测 + 输出转移检测 +
// output-reaction 扫描。检测延迟上限 50ms，对下游时间常数（连接错误退避首档 4s、输出静默阈值 2s、
// 状态机翻面为人类时间尺度）可忽略；收益是 spinner 高频重绘期分析频率从每 chunk（每秒可达数十次）
// 降到 ≤20 次/秒且多 chunk 摊薄。攒批还把跨 chunk 断裂的行拼回完整行，行级签名与连接错误检测更准。
// 置 0 = 紧急逃生阀：退回逐 chunk 同步分析语义。
const OUTPUT_ANALYSIS_BATCH_WINDOW_MS = 50;
// 攒批文本上限：达到即立即 flush，封顶单窗口内存与检测延迟（洪水输出时窗口内可积累的量）。
const MAX_PENDING_OUTPUT_ANALYSIS_CHARS = 64 * 1024;
// 实质输出分类器（agent-output-substance 的 strip + 行级签名比对）在 agent 回合的**额外**节流窗口：
// 攒批已把频率压到 ≤20 次/秒，但重绘密集的 TUI 下这仍是 flush 里最贵的一项，而 lastSubstantiveOutputAt
// 的两个消费者都不需要 50ms 精度（卡片展示是分钟尺度；Validation 停留判据只问「是否落在 5s 窗口内」）。
// 故按本窗口节流实质检测＋打戳，adapter 输出转移检测与 output-reaction 扫描仍留在 50ms 攒批上（二者延迟敏感）。
//
// 取值**结构性**绑定 Validation 活跃窗口减 1s 安全余量，而非硬编码 4000：只要节流窗口 < 该活跃窗口，
// 真正持续产出的会话每轮打戳间隔就必然短于窗口，isAgentActivelyProducingOutput 绝不会读到虚假的 >5s 空档。
// 若日后有人调大 VALIDATION_KEEP_WHILE_AGENT_OUTPUT_QUIET_MS，本值自动跟随，不会悄悄破坏该不变量。
const SUBSTANTIVE_OUTPUT_ANALYSIS_THROTTLE_MS = VALIDATION_KEEP_WHILE_AGENT_OUTPUT_QUIET_MS - 1_000;
// 落在节流空档里的攒批**不被丢弃**，而是原样挂进「待分析尾巴」，等窗口末尾的补分析一并判定
// （见 flushPendingOutputAnalysis 的 leading + trailing 双边节流）。本上限是该尾巴的字符封顶：
// 超限丢最旧、保留最新（真实回复总在尾部，且尾巴只服务「这段窗口里有没有新内容」这一问）。
// 它同时是节流真正的 CPU 收益来源——洪水输出下单个节流窗口能喂给分类器的字符数被钳成常数，
// 而不是「按 50ms 逐批分析全部字节」。
const MAX_DEFERRED_SUBSTANTIVE_OUTPUT_ANALYSIS_CHARS = 64 * 1024;
// Ctrl+S 暂存前的镜像沉降窗。击键 → PTY → TUI 重绘 → 输出 → 服务端镜像这条链上有几十毫秒延迟，
// 用户敲完最后一个字符立刻按 Ctrl+S 时，那几个字符可能还没画进镜像。读框前先等**终端输出**与
// **人类击键**双双静默这么久，让重绘落定（两条都要，理由见
// waitForTerminalMirrorToSettleBeforeInputBoxRead）。取值远小于 AGENT_OUTPUT_QUIET_THRESHOLD_MS
// （2s，那是「agent 是否在干活」的尺度）——这里问的只是「上一次重绘画完了没有」，是按键响应的尺度。
const TERMINAL_INPUT_BOX_STASH_MIRROR_SETTLE_QUIET_MS = 150;
// 沉降等待的总预算。agent 正在刷 spinner 时字节永远不会静默，等不到就按现状读——**绝不**因为等不到
// 静默就拒绝暂存：那等于把用户打了一半的输入扣在框里不给存，而 Ctrl+S 是用户主动按下的。
const TERMINAL_INPUT_BOX_STASH_MIRROR_SETTLE_MAX_WAIT_MS = 750;
const TERMINAL_INPUT_BOX_STASH_MIRROR_SETTLE_POLL_MS = 50;
// Ctrl+S（DC3）。写成转义：这个字节在编辑器里不可见，字面量形式极易在复制粘贴中被悄悄弄丢。
const TERMINAL_STASH_KEY_SEQUENCE = "\u0013";

function readStallThresholdMs(): number {
	const raw = process.env.CLINE_TUI_STALL_MS;
	if (!raw) {
		return DEFAULT_STALL_THRESHOLD_MS;
	}
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_STALL_THRESHOLD_MS;
	}
	return Math.floor(parsed);
}
// TUI apps (Codex, OpenCode) can query OSC 10/11 before the browser terminal is attached
// and ready to answer. We intercept those startup probes during early PTY output, synthesize
// foreground/background color replies, then disable the filter once a live terminal listener
// has attached.
const OSC_FOREGROUND_QUERY_REPLY = "\u001b]10;rgb:e6e6/eded/f3f3\u001b\\";
const OSC_BACKGROUND_QUERY_REPLY = "\u001b]11;rgb:1717/1717/2121\u001b\\";

type RestartableSessionRequest =
	| { kind: "task"; request: StartTaskSessionRequest }
	| { kind: "shell"; request: StartShellSessionRequest };

// 争用抢占的执行者：把人类未提交的输入无损暂存进 Prompt Library，并清空输入框。
//
// 由调用方（runtime-api）注入而不是 manager 自己实现：写库要 workspace 作用域与跨进程文件锁，
// 那是 manager 够不到、也不该够到的层。manager 只负责判定「此刻该不该抢占」，不负责怎么存。
//
// 返回值必须诚实：只有 stashed_into_prompt_library（正文确实入库**且**框确实被清）算抢占成功。
// 其余一切（库写失败 / 同一 task 上已有一次暂存在跑 / 读框到清框之间会话已换代 / 屏上文本无法被击键
// 跟踪佐证）都是失败——投递退回挂起继续等，绝不把「没存成」当作已放行而照写，那正是这条工作流要
// 根除的撒谎。
//
// 为什么回的是**整个 outcome 而不是一个 boolean**：折成布尔之后，「这次为什么没抢占成」这句话在
// manager 里就再也说不出口了。2026-08-20 那次事故的排查代价全部压在这上面——日志只写了「被拒」，
// 到底是「库写失败」（瞬态，等一等真有可能成）还是「读屏拿不到正文」（确定性，等到天荒地老都一样）
// 只能靠回读源码推。manager 拿到 outcome 才做得成两件事：把真实判据写进日志（A4），以及对
// **连续同一 outcome** 的拒绝当场收尾而不是耗满整个让路预算（见
// MAX_CONSECUTIVE_IDENTICAL_PREEMPTION_DECLINES_BEFORE_SETTLING）。
export type ProgrammaticDeliveryPreemptiveInputBoxStashHandler = (
	taskId: string,
) => Promise<TerminalInputBoxStashOutcome>;

// 一次读框得到的争用结论 + 抢占前置条件。unrecoverablePasteCount 必须与 verdict 同批取回：
// 分两次读会读到两个时刻的框，可能出现「按 A 时刻判定可抢占、却把 B 时刻多出来的一段不可还原粘贴
// 一起清掉」。
interface ProgrammaticDeliveryInputBoxContentionReading {
	verdict: ProgrammaticDeliveryInputBoxContentionVerdict;
	unrecoverablePasteCount: number;
	// Claude 同一帧的读屏分类，只进日志：闩与屏幕不一致时，事后才分得清是真草稿还是闩没复位。
	claudeComposer?: TerminalInputBoxOccupancy["claudeComposerForDelivery"];
}

function describeClaudeComposerForLog(reading: ProgrammaticDeliveryInputBoxContentionReading): string {
	return reading.claudeComposer ? `composer=${reading.claudeComposer} ` : "";
}

// 一次投递 attempt 跨重探必须原样带走的全部输入。攒成一个对象而不是继续加参数：这些值一旦在某条
// 重探路径上漏传（历史上 deferWhileUserTurn 就险些如此），语义会在重探时悄悄退化成另一种策略。
interface TaskChatInputDeliveryAttemptPlan {
	taskId: string;
	text: string;
	allowClaudeInbox: boolean;
	codexNativeClientUserMessageId: string;
	codexNativeDeliveryLedgerBinding: CodexNativePromptDeliveryLedgerBinding | null;
	// 等 TUI 就绪的绝对截止时刻；两条让路预算都以它为起点再加各自的上限。
	deadlineAt: number;
	// 调度时捕获的投递代际；写入 / 重排前复查，被更晚的投递取代者直接放弃。
	generation: number;
	// 后台自动注入（后台任务消息 等）遇 agent 模态待答时让位，见 Fix B 让位守卫。
	deferWhileUserTurn: boolean;
	// 首次交接必须等原生启动完成，不能把 loading 界面的提示符当作可提交输入框。
	requiresCodexStartupPromptReady: boolean;
	// 调用方的领域核验；每次实际粘贴或提交前重读，不缓存入队时结论。
	validateBeforeTerminalWrite: TaskChatDeliveryWriteValidator | null;
	owningCommandExecutionId: string | null;
	// 争用策略：人不在场时是否允许自动暂存抢占（计划里的 auto / never_preempt 两档）。
	// 在受理时捕获而不是每次重探重读配置：一条投递最多活 ~196s，用同一份策略走完全程，
	// 好过让它在半途因为用户改了设置而换一套语义。
	mayAutoStashAbsentHumanInputBox: boolean;
	// 抢占执行者；null = 本次投递不具备抢占能力（调用方没给），此时恒定停在挂起可见。
	preemptivelyStashHumanInputBox: ProgrammaticDeliveryPreemptiveInputBoxStashHandler | null;
	// 本条投递连续被**同一个** outcome 拒绝抢占的次数，与那个 outcome 本身。跨重探累计，
	// 见 MAX_CONSECUTIVE_IDENTICAL_PREEMPTION_DECLINES_BEFORE_SETTLING。
	//
	// 为什么挂在 plan 而不是 active：这是「这一条投递撞上的是不是同一堵墙」，随投递生死，
	// 不该被同一条 PTY 上下一条投递继承——那会让新投递一上来就带着两次别人的拒绝记录，
	// 只差一拍就被判成确定性失败。
	consecutivePreemptionDeclineCount: number;
	lastPreemptionDeclineOutcome: TerminalInputBoxStashOutcome | null;
}

// 一次争用抢占在**授权那一刻**捕获的全部前提。清框（forwardStashKeyToClearTaskTerminalInputBox）
// 是在这些前提成立时才被批准的动作，而批准与执行之间隔着一整条跨进程链路，所以每一项都要带到执行点
// 去复查一遍。详见 taskTerminalInputBoxPreemptionHumanAbsencePremises 的注释。
interface TaskTerminalInputBoxPreemptionAuthorizationPremises {
	// 授权时的 PTY「代」本体。换代（refresh / 重启）之后这次授权就属于上一条命，不能再兑现。
	activeWhenPreemptionWasAuthorized: ActiveProcessState;
	// 授权时的人类击键时钟。推进过 ⇒ 人在抢占在途期间回到了终端，「人不在场」这个前提被推翻。
	lastUserInputAtWhenPreemptionWasAuthorized: number | null;
	// 授权这次抢占的那条投递的代际。取消（cancelTaskChatInputDelivery）与被更晚的投递取代
	// （submitTaskChatInputWhenReady）都会自增它——两者都意味着「这次抢占是替一条已经作废的投递
	// 腾框」，那条投递再也不会写进这个框，凭它清掉人类的输入就是纯粹的破坏。
	taskChatInputDeliveryGenerationWhenPreemptionWasAuthorized: number;
}

// Ctrl+S 暂存链路第一步「取文」的结果。正文与保真度分开返回：调用方先看 status 决定这次能不能写库，
// 再看 fidelity 决定要不要在条目上挂「有 N 段粘贴还原不了」的警告。
export interface TaskTerminalInputBoxStashCapture {
	// captured_stashable_text                            框里有可暂存的正文（text 非空）。
	// input_box_empty                                    两路判据都说框是空的。
	// input_box_content_unreadable                       输入侧说有内容，但读屏拿不到正文
	//                                                    （该 agent 的输入框语法未建模 / 当前屏定位不到框）。
	// screen_text_not_corroborated_by_keystroke_tracking 读屏有文字、输入侧却没见过任何字节。
	status:
		| "captured_stashable_text"
		| "input_box_empty"
		| "input_box_content_unreadable"
		| "screen_text_not_corroborated_by_keystroke_tracking";
	text: string;
	fidelity: TerminalInputBoxStashFidelity;
	// 这份读数取自哪一条 PTY「代」。调用方写完库之后必须把它原样回传给
	// forwardStashKeyToClearTaskTerminalInputBox：写库要跨文件锁与落盘，期间用户完全可能 refresh
	// 终端换掉 active，只按 taskId 重查会把清框字节打到一条与本次暂存毫无关系的新会话上。
	terminalSessionIncarnationToken: string;
}

// 上报一条投递结论并注销登记。写一次即定：已 settled 的登记再来一次是 no-op（不是错误——
// 多个出口可能同时判定，比如 teardown 与确认 tick 撞上）。
function settleProgrammaticDeliveryReceipt(
	receipt: PendingProgrammaticDeliveryReceipt | null,
	status: TerminalDeliveryStatus,
	reason: TerminalDeliveryFailureReason | null,
	codexNativePromptDeliveryEvidence?: CodexNativePromptDeliveryEvidence,
	failureNote?: string,
): void {
	if (!receipt || receipt.settled) {
		return;
	}
	receipt.settled = true;
	receipt.observer({
		...(receipt.nativeInputAcceptance && status.startsWith("delivered_")
			? { nativeInputAcceptance: receipt.nativeInputAcceptance }
			: {}),
		status,
		reason,
		...(failureNote ? { failureNote } : {}),
		...(codexNativePromptDeliveryEvidence ? { codexNativePromptDeliveryEvidence } : {}),
	});
}

// 会话已经不在了 / 这条投递再也不会去争那个框了：挂起可见性必须跟着消失，否则卡片与终端上方会一直
// 挂着「有投递在等你的输入框」，而实际上再没有人在等——那正是这条工作流要根除的那种不诚实。
// 只改 summary、不自己 emit：调用点随后都会走各自的 emit（teardown 的 applySessionEvent / 落定后的
// 显式 emit），合并后的那一份自然带着清空后的值。
function clearTaskChatInputDeliveryContentionVisibility(entry: SessionEntry): boolean {
	if ((entry.summary.terminalDeliveryContention ?? null) === null) {
		return false;
	}
	updateSummary(entry, { terminalDeliveryContention: null });
	return true;
}

type ProgrammaticDeliveryReceiptOwner = Pick<ActiveProcessState, "programmaticDeliveryReceipt">;

// 自动首发必须先于已登记的 task-chat 写入，但不能夺走其尚未写出的 intent 与回执。
// 自动 writer 只持有本次 PTY 确认；task-chat 的单飞槽与投递代际保持原样。
const automaticPasteSubmissionReceiptByActiveProcess = new WeakMap<
	ProgrammaticDeliveryReceiptOwner,
	PendingProgrammaticDeliveryReceipt
>();

function resolveTerminalSubmissionProgrammaticDeliveryReceipt(
	active: ProgrammaticDeliveryReceiptOwner,
): PendingProgrammaticDeliveryReceipt | null {
	return automaticPasteSubmissionReceiptByActiveProcess.get(active) ?? active.programmaticDeliveryReceipt;
}

function settleOwnedProgrammaticDeliveryReceipt(
	active: ProgrammaticDeliveryReceiptOwner,
	receipt: PendingProgrammaticDeliveryReceipt | null,
	status: TerminalDeliveryStatus,
	reason: TerminalDeliveryFailureReason | null,
	codexNativePromptDeliveryEvidence?: CodexNativePromptDeliveryEvidence,
	failureNote?: string,
): void {
	if (!receipt) return;
	if (active.programmaticDeliveryReceipt === receipt) active.programmaticDeliveryReceipt = null;
	if (automaticPasteSubmissionReceiptByActiveProcess.get(active) === receipt)
		automaticPasteSubmissionReceiptByActiveProcess.delete(active);
	settleProgrammaticDeliveryReceipt(receipt, status, reason, codexNativePromptDeliveryEvidence, failureNote);
}

// 会话侧统一注销入口：把 active 上的登记结掉并清空槽位。
function settleActiveProgrammaticDelivery(
	active: { programmaticDeliveryReceipt: PendingProgrammaticDeliveryReceipt | null },
	status: TerminalDeliveryStatus,
	reason: TerminalDeliveryFailureReason | null,
	codexNativePromptDeliveryEvidence?: CodexNativePromptDeliveryEvidence,
	failureNote?: string,
): void {
	settleOwnedProgrammaticDeliveryReceipt(
		active,
		active.programmaticDeliveryReceipt,
		status,
		reason,
		codexNativePromptDeliveryEvidence,
		failureNote,
	);
	// 会话结束或新 intent 取代确认链时，自动 writer 也已失去继续提交的资格。
	if (reason === "session_ended_before_delivery" || reason === "superseded_by_later_delivery")
		settleOwnedProgrammaticDeliveryReceipt(
			active,
			automaticPasteSubmissionReceiptByActiveProcess.get(active) ?? null,
			status,
			reason,
		);
}

// 「提交确认」这一族出口的专用注销入口：只对**已经写进 PTY、正在等确认**的那条投递下结论。
// 登记仍停在 awaiting_readiness 时，当前在跑的确认链必然属于别人的写入（连接中断自动续跑抢走了
// 确认通道），那条链的成败与这条尚未写入的投递毫无关系——替它落定就是撒谎，而且是双向的：
// 判成功则「回执说送达、文本从没写过」，判失败则「回执说失败、文本随后照样送达并被重复投递」。
// 这条投递此刻还活着（定时器与代际都没动），它自己的出口稍后会给出真正的结论。
// Codex 原生接受确认也不属于 PTY 确认链，不能在这里提前结算或丢掉其原生证据。
function settleActiveProgrammaticDeliveryOnlyWhenAwaitingSubmitConfirmation(
	active: { programmaticDeliveryReceipt: PendingProgrammaticDeliveryReceipt | null },
	status: TerminalDeliveryStatus,
	reason: TerminalDeliveryFailureReason | null,
): void {
	const receipt = resolveTerminalSubmissionProgrammaticDeliveryReceipt(active);
	if (receipt?.phase !== "awaiting_submit_confirmation") {
		return;
	}
	settleOwnedProgrammaticDeliveryReceipt(active, receipt, status, reason);
}

interface SessionEntry {
	summary: RuntimeTaskSessionSummary;
	// 重试期间仍处于 agent 回合，仅暂存已归属的分类。重试换轮或出现下一次故障后失效。
	retryingFailure?: { episodeId: string; lastErrorAtMs: number; evidence: RuntimeTaskInterruptionEvidence };
	active: ActiveProcessState | null;
	terminalStateMirror: TerminalStateMirror | null;
	terminalStateMirrorRetirementCount: number;
	listenerIdCounter: number;
	listeners: Map<number, TerminalSessionListener>;
	restartRequest: RestartableSessionRequest | null;
	suppressAutoRestartOnExit: boolean;
	// 连续「快退后重启」的次数。健康存活衰减一格、快退加一；越过阈值即熔断。
	// 人因入口（刷新 / 手动启动 / 回收会话恢复）会把它连同下面那个小时窗一起清账——熔断必须解得开。
	consecutiveFailedFastExitAutoRestartCount: number;
	// 本任务在滚动一小时内的自动重启时刻，**与存活时长无关**。它是慢环（每代都活得够久、连续计数
	// 永远不增长）唯一的兜底。
	recentAutoRestartTimestampsWithinRollingHour: number[];
	// 退避计时器。必须可取消：人工 start / stop / refresh 与 manager dispose 都要能掐掉它，
	// 否则一个已被人接管的会话还会在几秒后被机器再拉起一次。
	pendingAutoRestartBackoffTimer: NodeJS.Timeout | null;
	pendingAutoRestart: Promise<void> | null;
	// 自动重启的作废代际。**只取消计时器是不够的**：首次退避是 0ms，此时 pendingAutoRestart 已经在跑、
	// 正排队等启动闸门，手上没有任何计时器可掐；而那段时间里 entry.active 恰恰是 null，
	// stop / forceStop 都会在自己的空守卫处早退，于是「用户按了停止、机器照样把会话拉起来」。
	// 每个取消点推进这个代际，在途的自动重启拿到闸门后复查代际不符即自行放弃。
	autoRestartCancellationGeneration: number;
	// Antigravity 复刻/播种会话若在首条延迟消息尚未写入 PTY 前即崩溃，暂存待续投正文供本次自动重启携带。
	pendingAntigravitySeededStartupPromptForAutoRestart: {
		conversationId: string;
		purpose: "initialization" | "fork";
		promptText: string;
		startInPlanMode: boolean;
	} | null;
	// 复刻首发按子 ID 留给下一次续接。刷新会取消自动重启，不能一起清掉首条待发消息。
	pendingAntigravityForkPromptForResume?: PendingAntigravityForkPrompt;
	// 盯梢：续跑因对话被 harness 后台会话占着、不能安全收回而被拒后，等它能安全收回时自动再续一次
	// （见 harness-background-session-reclaim-watch-after-unsafe-resume-refusal.ts）。
	harnessBackgroundSessionReclaimWatchState: HarnessBackgroundSessionReclaimWatchState<StartTaskSessionRequest>;
	// Reference timestamp for the most recent stall window we have already logged.
	// Reset to null when output advances, so each new silent window gets exactly one log line.
	lastStallLoggedAt: number | null;
}

export interface StartTaskSessionRequest {
	codexReasoningEffortOverride?: string;
	codexReasoningEffortFollowsNativeConfiguration?: boolean;
	taskId: string;
	automaticFailureContinuationEpisodeId?: string;
	workspaceTaskId?: string;
	taskConversationSessionMetadata?: RuntimeTaskConversationSessionMetadata;
	agentId: AgentAdapterLaunchInput["agentId"];
	binary: string;
	codexRetiredWriterResumeSettings?: NonNullable<RuntimeTaskSessionSummary["codexRetiredWriterResumeSettings"]>;
	usesLegacyCodexProfilePermissions?: boolean;
	args: string[];
	additionalAgentStartupArgumentsForThisRestart?: string[];
	taskAgentPermissionMode?: AgentAdapterLaunchInput["taskAgentPermissionMode"];
	autoContinueOnConnectionDropEnabled?: boolean;
	codexModelCapacityErrorAutoContinuationEnabled?: boolean;
	cwd: string;
	prompt: string;
	images?: RuntimeTaskImage[];
	startInPlanMode?: boolean;
	// 续跑既有对话、不重投 prompt；缺省 = 全新开局。成因决定的附带效果见
	// core/prior-agent-conversation-resumption.ts。会话开局停在「回合已交还用户」，没有新 prompt 被发出去。
	priorAgentConversationResumption?: AgentAdapterLaunchInput["priorAgentConversationResumption"];
	// 卡片声明的会话模式快照（蓝图 §A.1）：建会话时盖章进 summary.taskConversationMode；
	// 缺省不写字段 = operational。exploratory 时经 adapter 组合点注入 Kanban 托管指令文件（§A.2）。
	taskConversationMode?: RuntimeTaskConversationMode;
	cols?: number;
	rows?: number;
	env?: Record<string, string | undefined>;
	workspaceId?: string;
	projectPath?: string;
	parentSessionId?: string;
	taskAgentSessionInitialization?: AgentAdapterLaunchInput["taskAgentSessionInitialization"];
	taskConversationSessionContextForkSourceNativeSessionId?: string;
	taskConversationSessionMainContextForkSourceCodexHomeDirectoryPath?: string;
	antigravityCarryForwardUndispatchedSeededStartupPrompt?: AgentAdapterLaunchInput["antigravityCarryForwardUndispatchedSeededStartupPrompt"];
	revalidateTaskConversationSessionMainContextForkSource?: () => Promise<void>;
	revalidateExistingMainSessionHandoverTargetBeforeLaunch?: () => Promise<void>;
	beforeAgentProcessLaunch?: (
		launchingSummary: RuntimeTaskSessionSummary,
		launchContext?: {
			startupPromptTextAsHandedToAgent?: string;
			// true 表示位于 Antigravity 原生 ACP session/fork 写盘前的资格复核，尚未进入 PTY spawn 提交边界。
			beforeNativeForkPreparation?: boolean;
		},
	) => Promise<void>;
	terminalAgentModelOverrideSettings?: AgentAdapterLaunchInput["terminalAgentModelOverrideSettings"];
}

export interface StartShellSessionRequest {
	taskId: string;
	cwd: string;
	cols?: number;
	rows?: number;
	binary: string;
	args?: string[];
	env?: Record<string, string | undefined>;
}

function now(): number {
	return Date.now();
}

// 一次会话启动请求「到达」的标识与时刻，在 per-task 启动互斥闸门**之外**取。
//
// 必须在闸门外取：在闸门内取的话，排队等待过的并发请求会被记成「更晚才开始」，区间自然不重叠——
// 于是复发现场会拿到一个「请求没有并发」的错误证据，而这条证据恰恰是归因通道存在的理由之一。
interface TaskSessionStartRequestArrival {
	codexRoutingRetryNativeId?: string;
	taskSessionStartRequestId: string;
	taskSessionStartRequestStartedAtIso: string;
}

function createTaskSessionStartRequestArrival(): TaskSessionStartRequestArrival {
	return {
		taskSessionStartRequestId: randomUUID(),
		taskSessionStartRequestStartedAtIso: new Date().toISOString(),
	};
}

function createDefaultSummary(taskId: string): RuntimeTaskSessionSummary {
	// 初始 idle summary 即带上 idle facet，使「直接发出未经 updateSummary 的默认 summary」也自洽。
	return applySessionFacets({
		taskId,
		state: "idle",
		agentId: null,
		// 通道盖章：terminalManager 持有的会话恒是 PTY 的。omp 的 agentId 在 TUI 与 ACP 两条通道上
		// 是同一个，故一切「这条会话长什么样」的判断都必须读它，不能再从 agentId 派生。
		sessionTransport: "pty_terminal",
		workspacePath: null,
		pid: null,
		startedAt: null,
		updatedAt: now(),
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		connectionRetry: null,
		restorationContinuationGuardState: "inactive",
	});
}

function cloneSummary(summary: RuntimeTaskSessionSummary): RuntimeTaskSessionSummary {
	return {
		...summary,
	};
}

function classifyUnexpectedPtyExit(
	active: ActiveProcessState,
	exitCode: number | null,
	lifetimeMs: number,
): RuntimeTaskInterruptionKind {
	// 信号退出不能用来推断发起者。已有对话进展后，屏幕可能在展示用户的原话或旧报错。
	if (active.establishedProgressInThisIncarnation || !isImmediateStartupErrorExitCode(exitCode)) return "process_exit";
	// 仅复用该代启动输出，覆盖尚未 flush 就退出的最后一批。摘要不携带终端正文。
	const output =
		active.workspaceTrustBuffer || (active.outputReactionScanBuffer ?? "") + active.pendingOutputAnalysisText;
	const error = extractTaskInterruptionErrorLine(output, { lastLineOnly: true });
	const cause = error && classifyTaskInterruptionError(error);
	if (cause) return cause;
	return lifetimeMs < MINIMUM_PTY_LIFETIME_TO_COUNT_AS_HEALTHY_TASK_SESSION_START_MS ? "startup_exit" : "process_exit";
}

function automaticContinuationFailureEvidence(
	entry: SessionEntry,
	record: RuntimeAutomaticAgentFailureContinuation,
): RuntimeTaskInterruptionEvidence {
	const previous = currentTaskInterruptionEvidence(entry.summary);
	if (previous && previous.kind !== "process_exit" && previous.kind !== "turn_failed") return previous;
	const failure = entry.retryingFailure;
	if (
		failure?.episodeId === record.episodeId &&
		failure.lastErrorAtMs === record.lastErrorAtMs &&
		failure.evidence.runtimeSessionIncarnationId === record.runtimeSessionIncarnationId &&
		failure.evidence.turnSequence === (entry.summary.agentResponseGenerationTurnSequence ?? 0)
	)
		return failure.evidence;
	return buildTaskInterruptionEvidence(
		entry.summary,
		record.reason === "model_capacity" ? "model_capacity" : "connection_lost",
		record.lastErrorAtMs,
	);
}

function showForkPromptHint(entry: SessionEntry, hint: string): void {
	const output = Buffer.from(`\r\n[kanban] ${hint}\r\n`, "utf8");
	entry.terminalStateMirror ??= new TerminalStateMirror(120, 40);
	entry.terminalStateMirror.applyOutput(output);
	for (const listener of entry.listeners.values()) listener.onOutput?.(output);
}

function updateSummary(
	entry: SessionEntry,
	patch: Partial<RuntimeTaskSessionSummary>,
	summaryUpdatedAt = now(),
	domainEventTiming?: SummaryWriteDomainEventTiming,
): RuntimeTaskSessionSummary {
	// 单一写侧漏斗：经 mergeSummaryWithFacets 派发（facet 写时主真相源，详见该函数）。
	entry.summary = mergeSummaryWithFacets(entry.summary, { ...patch, updatedAt: summaryUpdatedAt }, domainEventTiming);
	return entry.summary;
}

// Stage 4 全写侧反转：终端/PTY agent 写点经此从「目标 legacy state + 当刻覆写上下文」产出完整三 facet
// 写侧补丁（facet 写时主真相源；state 由 mergeSummaryWithFacets 投影回填）。connectionRetryActive 取自
// prev（写点不改 connectionRetry，故与 mergeSummaryWithFacets 合并后取值一致），agentId/pid 取本次覆写值
// （launch 设新 pid/agentId、exit/fail 设 pid:null）——使终端 agent awaiting 的 live↔exited 区分正确。
function buildTerminalFacetPatch(
	prev: RuntimeTaskSessionSummary,
	state: RuntimeTaskSessionState,
	overrides: { reviewReason: RuntimeTaskSessionReviewReason; pid: number | null; agentId: RuntimeAgentId | null },
): Partial<RuntimeTaskSessionSummary> {
	const facets = deriveSessionFacetsFromLegacyState(state, {
		reviewReason: overrides.reviewReason,
		pid: overrides.pid,
		connectionRetryActive: prev.connectionRetry != null,
		agentId: overrides.agentId,
	});
	return { turnOwner: facets.turnOwner, liveness: facets.liveness, userTurnKind: facets.userTurnKind };
}

// 「该磁盘记录声称仍有一个正在运行的、OS 级的 agent 进程」。
//   - pid 非空：终端/PTY agent 在 launch 时记录真实 pid，exit/fail 写点一律把 pid 置回 null，故「pid 非空」
//     正是「这条记录声称自己还挂着一个 OS 进程」的标记。Cline SDK 在进程内跑、pid 恒 null，天然被排除在外
//     （它的 awaiting 是 pid=null + liveness=live，属跨重启保留的合法状态，绝不能被本对账波及）。
//   - liveness 属 starting/live/retrying：agent 进程侧仍被声称在跑。`exited`/`interrupted`/`failed`/`none`
//     都表示进程侧已终结，一律不参与对账（`exited` + 等人审是设计上要跨重启保留的状态）。
const LIVENESS_VALUES_CLAIMING_RUNNING_AGENT_PROCESS: readonly RuntimeTaskSessionLiveness[] = [
	"starting",
	"live",
	"retrying",
];

function summaryClaimsRunningAgentProcess(summary: RuntimeTaskSessionSummary): boolean {
	if (summary.pid === null || summary.pid <= 0) {
		return false;
	}
	return LIVENESS_VALUES_CLAIMING_RUNNING_AGENT_PROCESS.includes(resolveSessionFacets(summary).liveness);
}

// 从磁盘重建时，把「声称仍挂着一个正在运行的 agent 进程」的会话无条件对账为 idle。
//
// 背景：`sessions.json` 只在 graceful shutdown 落盘，且落盘的 liveness/pid 是写入那一刻的快照。
// 运行时重启会带走全部子进程，但没有任何一方观察到它们的 exit 事件，于是磁盘上的 `live` 会永久留存
// （实测曾累积到 88 条声称 live、仅 5 条进程真实存在）。这些僵尸会让卡片徽章与会话面板显示成活跃。
//
// 为什么**不**去探测那个 pid 是否还在（`process.kill(pid, 0)`）：hydrateFromRecord 重建的条目恒为
// `active: null`，而本 manager 只能通过自己 spawn 的 node-pty 会话操作 agent——writeInput / stopTaskSession /
// forceStopTaskSession / refreshTaskTerminal 全部以 `entry.active` 为前置，没有任何路径能把一个外部 pid
// 认领回来。也就是说，只要是重建出来的条目，其「进程仍在跑」的声称就**按构造不可恢复**，那个 pid 究竟
// 是否还活着与本会话能否继续毫无关系。何况 pid 存在性本身也是弱判据：重启后 pid 会被复用，探测成功只能
// 证明「此刻有某个进程占着这个数字」，不能证明它还是本会话的 agent（EPERM 判活更是直接把别人的进程认成
// 自己的）。因此判据取「不可恢复即归零」，与 recoverStaleSession 的 `active === null` 判据同源，只是把
// 它从「用户碰到该任务时按需修正」提前到磁盘重载这一单一 chokepoint。
//
// 归零后 pid 变 null，正好让 web-ui persistent-terminal-manager 的 maybeAutoResumeStaleSession 判据
// （`pid !== null` 视为「已有活 PTY、无需续跑」）恢复成立：聚焦该任务时可经 --continue 真正接回会话。
//
// 对账只改会话 facet，不碰 board 列归属：turnOwner 由 `user` 归零为 null 会让 isAwaitingUserReviewTurn
// 转假，方向是**取消** project-task-counts-live-session-overlay 的 in_progress→review 计入，不会制造它。
// 字段清空与 recoverStaleSession 保持一致（agentId 有意保留，供 canRefresh / 恢复路径路由 agent 类型），
// 额外多清一个 connectionRetry：进程都不在了，不该继续渲染重连中。
function reconcileSummaryWithUnrecoverableRunningAgentProcessClaim(
	summary: RuntimeTaskSessionSummary,
	logsReconciliation: boolean,
	runtimeLossObservedAtMs?: number,
): RuntimeTaskSessionSummary {
	if (!summaryClaimsRunningAgentProcess(summary)) {
		return summary;
	}
	const facets = resolveSessionFacets(summary);
	const trustLost = summary.startupBlocker === "claude_workspace_trust";
	if (facets.turnOwner === "agent" || trustLost) {
		if (logsReconciliation) {
			logTuiFreezeWarning(
				`[session-hydrate-reconcile] taskId=${summary.taskId} agentId=${summary.agentId ?? "unknown"} pid=${summary.pid} 重建会话无法认领活跃 agent 进程，标记为 interrupted`,
			);
		}
		return mergeSummaryWithFacets(summary, {
			...buildTerminalFacetPatch(summary, "interrupted", {
				reviewReason: "interrupted",
				pid: null,
				agentId: summary.agentId,
			}),
			pid: null,
			reviewReason: "interrupted",
			// 只有实际加载时确认本进程无法认领，跨项目只读投影不能制造新的中断时刻。
			...(runtimeLossObservedAtMs !== undefined
				? {
						interruptionEvidence: buildTaskInterruptionEvidence(
							summary,
							trustLost ? "startup_exit" : "runtime_lost",
							runtimeLossObservedAtMs,
						),
					}
				: {}),
			exitCode: null,
			connectionRetry: null,
			activeBackgroundWork: null,
		});
	}
	if (facets.turnOwner === "user") {
		if (logsReconciliation) {
			logTuiFreezeWarning(
				`[session-hydrate-reconcile] taskId=${summary.taskId} agentId=${summary.agentId ?? "unknown"} pid=${summary.pid} 重建会话无法认领用户回合进程，降级为 exited`,
			);
		}
		return mergeSummaryWithFacets(summary, {
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: facets.userTurnKind,
			pid: null,
			reviewReason: summary.reviewReason,
			connectionRetry: null,
			activeBackgroundWork: null,
		});
	}
	if (logsReconciliation) {
		logTuiFreezeWarning(
			`[session-hydrate-reconcile] taskId=${summary.taskId} agentId=${summary.agentId ?? "unknown"} pid=${summary.pid} 重建会话无法认领该进程，重置为 idle`,
		);
	}
	return mergeSummaryWithFacets(summary, {
		...buildTerminalFacetPatch(summary, "idle", {
			reviewReason: null,
			pid: null,
			agentId: summary.agentId,
		}),
		// 交接冻结的目录与代际用于续跑核验；归零活性不能抹去已持久化的执行归属。
		...(summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover
			? {}
			: {
					workspacePath: summary.taskConversationSessionMetadata?.creationRequestId ? summary.workspacePath : null,
					startedAt: null,
				}),
		pid: null,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		connectionRetry: null,
		activeBackgroundWork: null,
	});
}

// 热重启接管时选用哪份 summary：接管记录（host 保管、随状态变化推送，崩溃后仍新鲜）→ 同一活体且更新的
// sessions.json（graceful shutdown 才落盘，可能比最后一次推送更晚）→ 按 host 上报的 pid 合成完整三元组。
// 任何一级都必须过 runtimeTaskSessionSummarySchema（含三元组完整性校验）；pid 与 host 上报不符时拒绝接管——
// host 是这些进程的父进程，未 reap 之前 pid 不会被复用，所以不符只能说明记录不属于这个进程。
export type HostedTerminalPtySessionAdoptionSummarySource =
	| "adoption_record"
	| "persisted_sessions_json_of_same_incarnation"
	| "synthesized_from_host_reported_pid";

export type HostedTerminalPtySessionAdoptionSummaryChoice =
	| {
			kind: "chosen";
			summarySource: HostedTerminalPtySessionAdoptionSummarySource;
			summary: RuntimeTaskSessionSummary;
	  }
	| { kind: "refused"; refusalReason: string };

export type HostedTerminalPtySessionAdoptionOutcome =
	| {
			taskId: string;
			adoptionOutcome: "adopted_running_session" | "adopted_session_that_exited_while_runtime_was_absent";
			summarySource: HostedTerminalPtySessionAdoptionSummarySource;
	  }
	// 「terminated」= 已交给候选去终止。该 generation 的 host 连接已断开、stop 发不出去时，
	// facade 会把这条会话如实留在未接管告警名单里（warnAboutHostedSessionsNotAdoptedDuringStartup）。
	| { taskId: string; adoptionOutcome: "refused_and_terminated"; refusalReason: string };

export interface TerminalSessionsDetachedForRuntimeHandoverRestart {
	// 留在 agent session PTY host 里、等下一个 runtime 接管的会话（summary 原样持久化：仍是活着的）。
	detachedHostedSessionSummaries: RuntimeTaskSessionSummary[];
	// 进程内 PTY 会话（host 拉不起来时的降级）：活不过 runtime 退出，已按中断停止。
	interruptedInProcessSessionSummaries: RuntimeTaskSessionSummary[];
}

export interface ActiveTerminalSessionCountsByPtyOwnership {
	hostedInAgentSessionPtyHost: number;
	inProcessPtyOwnedByRuntime: number;
}

export function chooseTaskSessionSummaryForHostedSessionAdoption(input: {
	parsedAdoptionRecord: ParsedTerminalSessionAdoptionRecord;
	persistedSummary: RuntimeTaskSessionSummary | null;
	summaryOfHydratedEntry: RuntimeTaskSessionSummary;
	hostReportedPid: number;
	hostReportedSpawnedAtEpochMs: number;
}): HostedTerminalPtySessionAdoptionSummaryChoice {
	const { parsedAdoptionRecord, persistedSummary, hostReportedPid } = input;
	const persistedSummaryClaimsThisProcess =
		persistedSummary !== null &&
		persistedSummary.pid === hostReportedPid &&
		summaryClaimsRunningAgentProcess(persistedSummary) &&
		runtimeTaskSessionSummarySchema.safeParse(persistedSummary).success;
	if (parsedAdoptionRecord.kind === "usable_adoption_record") {
		const adoptionRecordSummary = parsedAdoptionRecord.adoptionRecord.summary;
		if (adoptionRecordSummary.pid !== hostReportedPid) {
			return {
				kind: "refused",
				refusalReason: `adoption record pid ${adoptionRecordSummary.pid} differs from host reported pid ${hostReportedPid}`,
			};
		}
		if (
			persistedSummaryClaimsThisProcess &&
			persistedSummary !== null &&
			persistedSummary.taskId === adoptionRecordSummary.taskId &&
			Boolean(persistedSummary.runtimeSessionIncarnationId?.trim()) &&
			persistedSummary.runtimeSessionIncarnationId === adoptionRecordSummary.runtimeSessionIncarnationId &&
			persistedSummary.agentId === adoptionRecordSummary.agentId &&
			persistedSummary.startedAt !== null &&
			persistedSummary.startedAt === adoptionRecordSummary.startedAt
		) {
			const persistedActivityIsNewer = persistedSummary.updatedAt > adoptionRecordSummary.updatedAt;
			const activitySummary = persistedActivityIsNewer ? persistedSummary : adoptionRecordSummary;
			// 原生身份的确认水位独立于 activity：hook 可先把身份持久化，而 host 的 debounce 记录尚未追上；
			// 反过来 disk activity 较新也不能把 host 已确认的较新身份倒退。只在同一活体绑定内挑选身份 sidecar。
			const hostNativeIdentity = adoptionRecordSummary.agentNativeConversationSessionIdentity;
			const persistedNativeIdentity = persistedSummary.agentNativeConversationSessionIdentity;
			const nativeIdentity =
				persistedNativeIdentity?.sourceAgentId === adoptionRecordSummary.agentId &&
				(!hostNativeIdentity || persistedNativeIdentity.observedAt > hostNativeIdentity.observedAt)
					? persistedNativeIdentity
					: hostNativeIdentity;
			const targetAntigravitySessionId =
				adoptionRecordSummary.agentId === "antigravity" && nativeIdentity?.sourceAgentId === "antigravity"
					? nativeIdentity.nativeSessionId
					: null;
			const hostObservedCycleMode =
				targetAntigravitySessionId &&
				adoptionRecordSummary.antigravityObservedCycleMode?.nativeSessionId === targetAntigravitySessionId
					? adoptionRecordSummary.antigravityObservedCycleMode
					: null;
			const persistedObservedCycleMode =
				targetAntigravitySessionId &&
				persistedSummary.antigravityObservedCycleMode?.nativeSessionId === targetAntigravitySessionId
					? persistedSummary.antigravityObservedCycleMode
					: null;
			const observedCycleMode =
				persistedObservedCycleMode &&
				(!hostObservedCycleMode || persistedObservedCycleMode.observedAtMs > hostObservedCycleMode.observedAtMs)
					? persistedObservedCycleMode
					: hostObservedCycleMode;
			const shouldUpdateNativeIdentity = activitySummary.agentNativeConversationSessionIdentity !== nativeIdentity;
			const shouldUpdateObservedCycleMode =
				(activitySummary.antigravityObservedCycleMode ?? null) !== observedCycleMode &&
				(observedCycleMode !== null || activitySummary.antigravityObservedCycleMode !== undefined);
			return {
				kind: "chosen",
				summarySource: persistedActivityIsNewer ? "persisted_sessions_json_of_same_incarnation" : "adoption_record",
				summary:
					!shouldUpdateNativeIdentity && !shouldUpdateObservedCycleMode
						? activitySummary
						: {
								...activitySummary,
								...(shouldUpdateNativeIdentity
									? { agentNativeConversationSessionIdentity: nativeIdentity }
									: {}),
								...(shouldUpdateObservedCycleMode ? { antigravityObservedCycleMode: observedCycleMode } : {}),
							},
			};
		}
		return { kind: "chosen", summarySource: "adoption_record", summary: adoptionRecordSummary };
	}
	if (persistedSummaryClaimsThisProcess && persistedSummary !== null) {
		return {
			kind: "chosen",
			summarySource: "persisted_sessions_json_of_same_incarnation",
			summary: persistedSummary,
		};
	}
	// 没有可用记录：以重建后的条目为底，按 host 上报的 pid 合成「运行中」的完整三元组。
	const synthesizedBase = input.summaryOfHydratedEntry;
	const synthesizedSummary = mergeSummaryWithFacets(synthesizedBase, {
		...buildTerminalFacetPatch(synthesizedBase, "running", {
			reviewReason: null,
			pid: hostReportedPid,
			agentId: synthesizedBase.agentId,
		}),
		pid: hostReportedPid,
		startedAt: input.hostReportedSpawnedAtEpochMs,
		reviewReason: null,
		exitCode: null,
	});
	if (!runtimeTaskSessionSummarySchema.safeParse(synthesizedSummary).success) {
		return { kind: "refused", refusalReason: "synthesized summary failed schema validation" };
	}
	return { kind: "chosen", summarySource: "synthesized_from_host_reported_pid", summary: synthesizedSummary };
}

// 从磁盘记录重建一条「本进程不持有活 agent 进程」的 summary。hydrateFromRecord 的唯一 chokepoint，
// 也被跨项目视图拿来读未加载项目的 sessions.json（见 persisted-task-session-facts-cache-for-unloaded-projects.ts）——
// 两边对「盘上那条记录在本 runtime 里到底算什么状态」必须是同一个答案。
//
// park 是「活进程作用域」的运行时状态：从磁盘重建出来、active 为 null 的会话按定义不是「当前正在 park」。
// graceful shutdown 经 listSummaries() 落盘的 summary 可能仍带 park sidecar（onExit 的对称清理未必在 persist
// 前 flush），而后续重建（recoverStaleSession / startTaskSession）都走 facet-only 的 buildTerminalFacetPatch，
// 其 mergeSummaryWithFacets 的 {...prev,...patch} 合并会保留这个 stale sidecar，使全新 agent run 恒被
// isParkedAwaitingDispatchedBackgroundWork 误判为 parked → 真实 Stop 在 to_review 闸被误抑制、漏发一次通知。
// 在磁盘重载这一单一 chokepoint 清掉该 optional sidecar，任何内存条目都不再带 stale marker 诞生。
//
// 同一 chokepoint 顺带做运行态对账：磁盘记录里声称仍挂着活 agent 进程的会话，在重建条目
// （恒 active: null）里按构造已不可认领，故在这里就归零为 idle，而不是等用户碰到该任务时
// 才由 recoverStaleSession 按需修正。
//
// options.logsReconciliation：只有真正重建内存条目（hydrateFromRecord）时才记「无法认领」告警；跨项目视图只是
// 只读投影，每次 sessions.json 变化都会重读，记下来只会在诊断日志里刷出大量与 TUI 冻结无关的条目。
export function reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess(
	summary: RuntimeTaskSessionSummary,
	options: { logsReconciliation: boolean; runtimeLossObservedAtMs?: number },
): RuntimeTaskSessionSummary {
	return reconcileSummaryWithUnrecoverableRunningAgentProcessClaim(
		{
			...summary,
			awaitingDispatchedBackgroundWork: null,
			parkedMainAgentTurnCompletion: null,
			codexNativeTurnVerificationPending: null,
			// 投递挂起可见性同理，且更窄：它是「活 active 上此刻真有一条投递在等这个输入框」的派生读数，
			// 登记本体（单飞槽、重探定时器、回执 observer）全挂在 active 上，而重建条目恒 active: null，
			// 按构造不可能有任何在途投递。但它照样会上盘：完整 summary 经 listSummaries() 进 saveState /
			// shutdown 持久化，这个 sidecar 一起写下去。不在这里清，重启后就会广播一条「有 1 条程序化投递
			// 在等这个输入框」的假挂起，并在终端上方摆出「暂存我的输入并放行」，用户还可能对一条根本不
			// 存在的投递执行暂存——正是本轮工作要根除的那种不诚实。
			terminalDeliveryContention: null,
			// 「首轮未在启动窗口内落盘」是活进程作用域的读数（看门狗挂在 active 上），重建条目按构造没有活进程，
			// 留着它卡片就一直告警。「从未建立 / 已建立」是跨重启成立的事实，保留。
			...(summary.agentNativeConversationPersistenceObservation?.persistenceStatus ===
			"first_prompt_not_persisted_within_startup_window"
				? { agentNativeConversationPersistenceObservation: null }
				: {}),
			// 盯梢计时器活在内存里，运行时重启后就没了：留着「正在盯」会让终端面板说谎。观测本身（被谁占着、
			// 为什么没收回）保留，下次续跑时预检会重新核对、必要时重新武装。
			...(summary.agentNativeConversationHeldByHarnessBackgroundSessionObservation?.automaticReclaimWatchActive
				? {
						agentNativeConversationHeldByHarnessBackgroundSessionObservation: {
							...summary.agentNativeConversationHeldByHarnessBackgroundSessionObservation,
							automaticReclaimWatchActive: false,
						},
					}
				: {}),
			// 此处也重建 ACP 的持久化记录，不能把「由 terminalManager 暂存」等同于 PTY。
			// 旧记录缺章时沿用 catalog 默认；已有通道与侧会话的启动快照必须保留。
			sessionTransport:
				summary.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings?.sessionTransport ??
				resolveRuntimeAgentSessionTransportFromSummary(summary),
		},
		options.logsReconciliation,
		options.runtimeLossObservedAtMs,
	);
}

// 「会话处于活跃回合」判据（Stage 3 余区：legacy `state` 读 → 双轴 facet 真相源）。
// 经 resolveSessionFacets 读 facet、复用共享 isSessionInActiveTurn，严格等价旧
// `state ∈ {running, awaiting_review}`（全表等价见 session-facets.test.ts），且对 live↔exited
// 折叠不敏感（exited 仍判活跃）——故迁移为纯重构、零行为漂移，不偷渡 distinction ②。
function isSummaryInActiveTurn(summary: RuntimeTaskSessionSummary): boolean {
	return isSessionInActiveTurn(resolveSessionFacets(summary));
}

function isForkChildIdentityMissing(request: StartTaskSessionRequest, summary: RuntimeTaskSessionSummary): boolean {
	const parentId = request.taskConversationSessionContextForkSourceNativeSessionId;
	if (!parentId) return false;
	const identity = summary.agentNativeConversationSessionIdentity;
	return !identity || identity.sourceAgentId !== request.agentId || identity.nativeSessionId === parentId;
}

function cloneStartTaskSessionRequest(request: StartTaskSessionRequest): StartTaskSessionRequest {
	return {
		...request,
		args: [...request.args],
		...(request.additionalAgentStartupArgumentsForThisRestart !== undefined
			? { additionalAgentStartupArgumentsForThisRestart: [...request.additionalAgentStartupArgumentsForThisRestart] }
			: {}),
		images: request.images ? request.images.map((image) => ({ ...image })) : undefined,
		env: request.env ? { ...request.env } : undefined,
		projectPath: request.projectPath,
	};
}

function sanitizeStartTaskSessionRequestForAutomaticResume(request: StartTaskSessionRequest): StartTaskSessionRequest {
	const cloned = { ...cloneStartTaskSessionRequest(request), prompt: "" };
	if (cloned.agentId === "antigravity" && cloned.additionalAgentStartupArgumentsForThisRestart) {
		try {
			cloned.additionalAgentStartupArgumentsForThisRestart =
				removeAntigravityConversationSelectionPromptAndModeFromStartupArguments(
					cloned.additionalAgentStartupArgumentsForThisRestart,
					cloned.cwd,
				);
		} catch {
			cloned.additionalAgentStartupArgumentsForThisRestart = undefined;
		}
	}
	return cloned;
}

function cloneStartShellSessionRequest(request: StartShellSessionRequest): StartShellSessionRequest {
	return {
		...request,
		args: request.args ? [...request.args] : undefined,
		env: request.env ? { ...request.env } : undefined,
	};
}

function isAgentSessionPtyHostLaunchOrOwnershipMessage(message: string): boolean {
	return (
		message.includes("could not launch agent session pty host") ||
		message.includes("agent session pty host did not start listening") ||
		message.includes("host 归属未知，拒绝降级后重复启动")
	);
}

// 宿主失败有时是直接的 UnreachableError，有时被包进普通 Error 或 cause。
// 文案里的 ENOENT 属于宿主 Node / socket，不能再走 agent CLI 缺失那条分支。
function agentSessionPtyHostCommunicationFailureMessage(error: unknown): string | null {
	const seen = new Set<unknown>();
	let current: unknown = error;
	let hostLaunchOrOwnershipMessage: string | null = null;
	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		if (current instanceof AgentSessionPtyHostUnreachableError) return current.message;
		if (hostLaunchOrOwnershipMessage === null && isAgentSessionPtyHostLaunchOrOwnershipMessage(current.message)) {
			hostLaunchOrOwnershipMessage = current.message;
		}
		current = current.cause;
	}
	return hostLaunchOrOwnershipMessage;
}

function formatSpawnFailure(binary: string, error: unknown): string {
	const hostCommunicationFailureMessage = agentSessionPtyHostCommunicationFailureMessage(error);
	if (hostCommunicationFailureMessage !== null) return `会话宿主通信失败：${hostCommunicationFailureMessage}`;
	const message = error instanceof Error ? error.message : String(error);
	const normalized = message.toLowerCase();
	if (normalized.includes("posix_spawnp failed") || normalized.includes("enoent")) {
		return `Failed to launch "${binary}". Command not found. Install a supported agent CLI and select it in Settings.`;
	}
	return `Failed to launch "${binary}": ${message}`;
}

function formatShellSpawnFailure(binary: string, error: unknown): string {
	const hostCommunicationFailureMessage = agentSessionPtyHostCommunicationFailureMessage(error);
	if (hostCommunicationFailureMessage !== null) return `会话宿主通信失败：${hostCommunicationFailureMessage}`;
	const message = error instanceof Error ? error.message : String(error);
	const normalized = message.toLowerCase();
	if (normalized.includes("posix_spawnp failed") || normalized.includes("enoent")) {
		return `Failed to launch "${binary}". Command not found on this system.`;
	}
	return `Failed to launch "${binary}": ${message}`;
}

// Kimi regular TUI 与显式 --no-alt-screen 的 Codex 用清历史后重印来刷新。
// 这两条路径必须放行 CSI 3 J，否则整段重印会堆叠旧历史；其余 agent 保持既有历史保护。
export function shouldSuppressTerminalScrollbackErasureForAgentLaunch(
	agentId: RuntimeAgentId,
	commandArgs: readonly string[],
): boolean {
	if (agentId === "kimi") return false;
	if (agentId === "codex" && commandArgs.includes("--no-alt-screen")) {
		return false;
	}
	return true;
}

const TERMINAL_PROTOCOL_FRAME =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: 终端协议包含 ESC 和 BEL。
	/\u001b\[(?:\??\d+;\d+R|[?>][\d;]*c|\??[\d;]+n|\?[\d;]+\$y|\d+;[0-4]\$y|[\d;]+t|[IO]|<[\d;]+[Mm]|M[\x20-\xff]{3})|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001bP[^\u001b]*\u001b\\/;
const TERMINAL_PROTOCOL_ONLY = new RegExp(`^(?:${TERMINAL_PROTOCOL_FRAME.source})+(?![\\s\\S])`);
// 只允许完整的 Shift+Tab（CSI Z 或 Kitty 9;2u）与协议应答混排，不能夹带其他按键。
const BACK_TAB = String.raw`\u001b\[Z|\u001b\[9;2(?:[:;][0-9:]*)?u`;
const STARTUP_MODE_TOGGLE = new RegExp(`^(?:${BACK_TAB}|${TERMINAL_PROTOCOL_FRAME.source})+(?![\\s\\S])`);

// Claude 与 Kimi 的启动信号可能被 PTY 分块拆开；一次性 deadline 会补做就绪检查。
// Kimi 最终仍须通过完整镜像与信任门禁，不能因计时结束而强行输入。Codex 保留既有信号路径。
const AGENT_IDS_WITH_STARTUP_READINESS_DEADLINE_FALLBACK: ReadonlySet<AgentAdapterLaunchInput["agentId"]> = new Set([
	"claude",
	"kimi",
]);

function clearStartupReadinessTimer(state: { startupReadinessTimer: NodeJS.Timeout | null }): void {
	if (state.startupReadinessTimer) {
		clearTimeout(state.startupReadinessTimer);
		state.startupReadinessTimer = null;
	}
}

function clearOutputReactionTimer(state: { outputReactionAttemptTimer: NodeJS.Timeout | null }): void {
	if (state.outputReactionAttemptTimer) {
		clearTimeout(state.outputReactionAttemptTimer);
		state.outputReactionAttemptTimer = null;
	}
}

function clearTaskChatInputDeliveryTimer(state: { taskChatInputDeliveryTimer: NodeJS.Timeout | null }): void {
	if (state.taskChatInputDeliveryTimer) {
		clearTimeout(state.taskChatInputDeliveryTimer);
		state.taskChatInputDeliveryTimer = null;
	}
}

function clearSubmitConfirmTimer(state: { submitConfirmTimer: NodeJS.Timeout | null }): void {
	if (state.submitConfirmTimer) {
		clearTimeout(state.submitConfirmTimer);
		state.submitConfirmTimer = null;
	}
}

// 只清攒批 flush 定时器、保留 pending 文本——供「容量触顶 / 逃生阀走同步 flush」路径使用，
// 避免已排定的定时器对同一批文本二次 flush。
function discardPendingOutputAnalysisTimerOnly(state: { outputAnalysisFlushTimer: NodeJS.Timeout | null }): void {
	if (state.outputAnalysisFlushTimer) {
		clearTimeout(state.outputAnalysisFlushTimer);
		state.outputAnalysisFlushTimer = null;
	}
}

// 清空「节流空档待分析尾巴」及其窗口末尾补分析定时器。两处调用：分析器真正执行时（尾巴已被消费）、
// 以及会话 teardown（死会话的尾巴没有消费者）。
function discardDeferredSubstantiveOutputAnalysis(state: {
	deferredSubstantiveOutputAnalysisText: string;
	deferredSubstantiveOutputAnalysisTimer: NodeJS.Timeout | null;
}): void {
	if (state.deferredSubstantiveOutputAnalysisTimer) {
		clearTimeout(state.deferredSubstantiveOutputAnalysisTimer);
		state.deferredSubstantiveOutputAnalysisTimer = null;
	}
	state.deferredSubstantiveOutputAnalysisText = "";
}

// 会话 teardown（替换 / 停止 / 退出 / 强停 / 全体中断）时丢弃攒批中的输出分析：清 flush 定时器 +
// 清 pending 文本 + 清节流空档的待分析尾巴。死会话的分析尾巴没有消费者，绝不能套在后继会话的状态上。
function discardPendingOutputAnalysis(state: {
	outputAnalysisFlushTimer: NodeJS.Timeout | null;
	pendingOutputAnalysisText: string;
	deferredSubstantiveOutputAnalysisText: string;
	deferredSubstantiveOutputAnalysisTimer: NodeJS.Timeout | null;
}): void {
	discardPendingOutputAnalysisTimerOnly(state);
	state.pendingOutputAnalysisText = "";
	discardDeferredSubstantiveOutputAnalysis(state);
}

function clearResumeSubstantiveGuard(active: ActiveProcessState): void {
	active.suppressSubstantiveOutputUntilContinues = false;
}

// 程序化「已提交用户轮」投递的就绪判别式（替代裸 boolean，使兜底写的 via= 日志能区分命中哪条通道，
// 等于免费内建复现打点）：
// - "prompt"    交互提示符框 / `>` 标记已渲染（快路径扫描缓冲或镜像快照命中）。
// - "quiet"     提示符正则整窗不命中，但 agent 已让出回合且终端字节静默 → idle 稳健兜底放行。
// - "immediate" 该终端 agent 无可门控就绪信号（droid / kiro），维持立即投递语义。
// - null        尚未就绪（继续轮询或最终走 deadline 兜底）。
type TaskChatInputDeliveryReadiness = "prompt" | "quiet" | "immediate" | null;

// 把就绪判别式翻成 [tui-freeze] task-chat-input-delivered 的 via= 标签。readiness===null 只可能
// 因 deadline 兜底走到写入，故记 deadline-fallback；其余直接映射命中的通道（免费内建复现打点）。
function resolveTaskChatInputDeliveryVia(readiness: TaskChatInputDeliveryReadiness): string {
	switch (readiness) {
		case "prompt":
			return "prompt-ready";
		case "quiet":
			return "output-quiet";
		case "immediate":
			return "immediate";
		default:
			return "deadline-fallback";
	}
}

// 内联模式下旧标题可能仍在输入框上方。带序号的用户正文也能出现在框里，菜单选项本身不能证明就绪。
function hasClaudeComposerAfterTrust(screen: TerminalScreenSnapshot): boolean {
	const box = locateTerminalInputBox(screen, CLAUDE_TERMINAL_INPUT_BOX_GRAMMAR);
	if (!box) return false;
	const first = screen.lines[box.topBoundaryLineIndex + 1];
	return !!first && !isSelectedClaudeTrustOption(first.text);
}

// 取某 agent 的输入框结构语法。返回 null 表示该 agent 尚未建模输入框结构，
// 调用方回退到基于字符串正则的就绪预测。
function resolveTerminalInputBoxGrammar(agentId: RuntimeAgentId | null): TerminalInputBoxGrammar | null {
	if (agentId === "claude") {
		return CLAUDE_TERMINAL_INPUT_BOX_GRAMMAR;
	}
	return null;
}

// 取某 agent 的 TUI 提示符就绪预测（仅 claude / codex 有交互式输入框可探测）。返回 null 表示
// 该终端 agent 没有可门控的就绪信号——调用方据此选择「立即投递」而非拖到 deadline 兜底。
function resolveTuiInteractivePromptPredicate(agentId: RuntimeAgentId | null): ((scan: string) => boolean) | null {
	if (agentId === "claude") {
		return hasClaudeInteractivePrompt;
	}
	if (agentId === "codex") {
		return hasCodexInteractivePrompt;
	}
	if (agentId === "kimi") {
		return hasKimiInteractivePrompt;
	}
	return null;
}

// 取文本最后 lineCount 行（用于把就绪判定限定在终端当前视口，排除 scrollback 历史）。
function takeLastLines(text: string, lineCount: number): string {
	if (lineCount <= 0) {
		return text;
	}
	const lines = text.split("\n");
	if (lines.length <= lineCount) {
		return text;
	}
	return lines.slice(lines.length - lineCount).join("\n");
}

export interface TerminalSessionManagerOptions {
	automaticFailureContinuationWorkspaceId?: string;
	readAutomaticFailureContinuationEligibility?: (conversationSessionId: string) => Promise<{
		eligible: boolean;
		taskIncarnationCreatedAtEpochMs: number | null;
		connectionEnabled: boolean;
		capacityEnabled: boolean;
	}>;
	readAntigravityAutoCompactOverridePolicy?: () => Promise<AntigravityAutoCompactOverridePolicy>;
	readCodexContextWindowAutoCompactPolicy?: () => Promise<CodexContextWindowAutoCompactPolicy>;
	readClaudeAutoCompactWindowPolicy?: () => Promise<ClaudeAutoCompactWindowPolicy>;
	readAgentWorkspaceTrustPolicy?: () => Promise<RuntimeAgentWorkspaceTrustPolicy>;
	listRegisteredProjectPaths?: () => Promise<readonly string[]>;

	enableManagedTaskPromptDeliveryRecording?: boolean;
	deliverCodexNativePromptWithoutChangingComposer?: typeof deliverCodexNativePromptWithoutChangingComposer;
	// 真实运行时由 workspace registry 启用；裸 manager 可继续作为不访问用户配置的进程编排器使用。
	enableManagedCodexConversationStorageForNewSessions?: boolean;
	// 由 runtime composition 注入；受控宿主与 TUI 一起交给既有 PTY host，跨 runtime 重启继续存活。
	prepareCodexNativeSessionControlHostLaunch?: typeof prepareCodexNativeSessionControlHostLaunch;
	restoreCodexNativeSessionControlHostCleanupAfterRuntimeRestart?: typeof restoreCodexNativeSessionControlHostCleanupAfterRuntimeRestart;
	// agent session PTY host 模式启用时由 workspace registry 注入：新会话的 PTY 交给独立长驻的 host 进程持有，
	// runtime 重启不打断会话。缺省（未启用）时照旧在本进程内同步 PtySession.spawn。
	hostedTerminalPtyProcessSpawner?: HostedTerminalPtyProcessSpawner;
	// 用户在终端里提交了一次输入（dd2db 1a 终端输入观测）。由 workspace registry 接到关系账本；缺省不观测。
	onUserTerminalInputSubmissionObservedForSession?: (kanbanTaskConversationSessionId: string) => void;
	beforeUserTerminalInterrupt?: (kanbanTaskConversationSessionId: string) => Promise<void>;
	// 把 summary 上刚确定的原生会话身份**立即**落盘（不等浏览器保存 board / 正常关机）。kanban 在 spawn 前为
	// Cursor 分配 chat id 时用：spawn 之后运行时若崩溃，没落盘的 id 就丢了，下次只能退回 cwd-latest。
	// 由 workspace registry 接到 persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId；缺省不落盘。
	persistAgentNativeConversationSessionIdentityImmediately?: (
		kanbanTaskConversationSessionId: string,
		readCurrentSessionSummary: () => RuntimeTaskSessionSummary | null,
	) => Promise<void>;
	// 当本轮 spawn 前刚落盘的预分配/播种原生身份在真正 spawn 前被并发 Stop 取消时，回滚盘上记录。
	rollbackUnspawnedKanbanAssignedAgentNativeConversationSessionIdentityImmediately?: (
		kanbanTaskConversationSessionId: string,
		expectedAssignedNativeSessionId: string,
		readCurrentSessionSummary: () => RuntimeTaskSessionSummary | null,
	) => Promise<void>;
	// 按 id 续跑 Claude 前，核对对话是不是正被 Claude Code 自己的后台会话守护进程占着（`/background` 之后），
	// 空闲就 `claude stop` 收回，回合中就拒绝。由 workspace registry 注入 CLI 实现；缺省不核对（行为与修复前相同）。
	claudeCodeBackgroundSessionDaemonClient?: ClaudeCodeBackgroundSessionDaemonClient;
	// 按 id 续跑 Claude 前核对要续的转录是否还在（claude-code-resume-target-transcript-presence-preflight.ts）。
	// 由 workspace registry 注入真实实现；缺省不核对（行为与修复前相同，单测按需注入）。
	inspectClaudeCodeResumeTargetTranscriptPresence?: typeof inspectClaudeCodeResumeTargetTranscriptPresence;
	// 跨实例认领的执行围栏（同步读，见 task-peer-instance-ownership-transfer-execution-gate.ts）。由 workspace registry
	// 注入；缺省不围栏。进程启动闸与 PTY 写入漏斗都读它：围栏中的任务不启动进程、不接受新输入。
	readTaskExecutionFence?: (workspaceTaskId: string) => TaskPeerInstanceOwnershipTransferExecutionBlock | null;
	// 回收推迟诊断的可选后代进程只读探针（仅用于结构化日志与疑似陈旧后台计数告警，绝不驱动强杀）。
	readDescendantPidsForRetentionDiagnostics?: (pid: number) => Promise<number[] | null>;
}

// 写进任务 PTY 的字节分三类，只有第三类受执行围栏约束：
// - terminal_protocol_reply：替 TUI 应答终端查询（OSC 前景 / 背景色、xterm 报告），不是输入；
// - admitted_operation_continuation：已受理操作的后续字节（受理时已过围栏判定的投递的提交回车、启动时的信任确认、
//   已预留令牌的草稿导出键）。中途截断只会把一条已受理的投递卡在输入框里；
// - new_task_input：人手敲、新的程序化投递、清框与关选择器等会改变 agent 输入的字节。
export type TaskTerminalWriteKind = "terminal_protocol_reply" | "admitted_operation_continuation" | "new_task_input";

export type CodexReviewMisclassificationPersistenceHandler = (
	summaryBeforeRead: RuntimeTaskSessionSummary,
	observation: CodexNativeAgentTurnExecutionObservation,
	applyCorrectionAfterPersistence: () => RuntimeTaskSessionSummary | null,
) => Promise<RuntimeTaskSessionSummary | null>;

export class TerminalSessionManager implements TerminalSessionService {
	private readonly claudeLaunches = new WeakMap<
		ActiveProcessState,
		{ incarnation: string; launch: ReturnType<typeof captureClaudeTaskLaunch> }
	>();
	private readonly pendingUserTerminalWritesAfterStopByActiveProcess = new WeakMap<
		ActiveProcessState,
		Promise<void>
	>();
	private readonly codexDraftStashRecoveryTaskIds = new Set<string>();
	private readonly codexDraftStashRecoveryInFlightTaskIds = new Set<string>();
	private readonly codexCapturedDraftPromptRecoveryCoordinator: ReturnType<
		typeof createCodexCapturedDraftPromptRecoveryCoordinator
	> | null;
	private humanTerminalInputMutationSequenceNumber = 0;
	private readonly humanTerminalInputMutationSequenceNumbersByActiveProcess = new WeakMap<
		ActiveProcessState,
		number
	>();
	private readonly automaticFailureContinuationCoordinators = new Map<
		string,
		ReturnType<typeof createAutomaticAgentFailureContinuationCoordinator>
	>();
	private automaticFailureContinuationRestoreRetryTimer: NodeJS.Timeout | null = null;
	private automaticFailureContinuationRestoreFailureCount = 0;
	private automaticFailureContinuationConfiguredSettings: {
		connectionEnabled: boolean;
		capacityEnabled: boolean;
	} | null = null;
	private readonly automaticFailureContinuationTimers = new Map<string, NodeJS.Timeout>();
	private readonly automaticFailureContinuationPersistence = new Map<string, Promise<void>>();
	private readonly automaticFailureContinuationPendingInspection = new Set<string>();
	private readonly automaticFailureContinuationClaudeResults = new Map<
		string,
		AutomaticFailureContinuationAttemptResult
	>();
	private readonly connectionRetryEpisodeGenerationByActiveProcess = new WeakMap<ActiveProcessState, number>();
	constructor(private readonly terminalSessionManagerOptions: TerminalSessionManagerOptions = {}) {
		const workspaceId = terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId;
		this.codexCapturedDraftPromptRecoveryCoordinator = workspaceId
			? createCodexCapturedDraftPromptRecoveryCoordinator(workspaceId)
			: null;
	}

	private readonly activeProcessesToldAboutTaskExecutionFence = new WeakSet<ActiveProcessState>();
	private readonly maintenanceIdleCompactionInFlightByActiveProcess = new WeakSet<ActiveProcessState>();

	// 会话所属的看板任务：协作会话取元数据里的宿主卡，卡片详情 shell 取前缀后的卡片 ID，其余就是会话 ID 本身。
	private resolveTaskExecutionFenceOfSession(
		sessionTaskId: string,
		workspaceTaskId?: string | null,
	): TaskPeerInstanceOwnershipTransferExecutionBlock | null {
		const read = this.terminalSessionManagerOptions.readTaskExecutionFence;
		if (!read) return null;
		return read(
			workspaceTaskId ??
				parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId(sessionTaskId) ??
				this.entries.get(sessionTaskId)?.summary.taskConversationSessionMetadata?.workspaceTaskId ??
				sessionTaskId,
		);
	}

	// 启动进程的最底层闸：任务会话与 shell 的每一次启动（含自动续跑、崩溃自动重启、待答问题的内存恢复）都经过这里。
	// 托管会话在 runtime 重启后的接回不经过这里：进程本来就活着，接回后的输入照样受写入漏斗约束。
	private admitTaskProcessLaunch(sessionTaskId: string, workspaceTaskId?: string | null): void {
		assertNotHomeAgentSession(sessionTaskId, workspaceTaskId);
		const fence = this.resolveTaskExecutionFenceOfSession(sessionTaskId, workspaceTaskId);
		if (fence) throw new TaskExecutionBlockedByPeerInstanceOwnershipTransferError(fence);
	}

	// 程序化投递在围栏中一律结算为「投递前取消」：不写 PTY，也不走 Codex 原生 turn/start（那条路不经过写入漏斗）。
	// 设围栏之前已受理、还在等就绪或重试的投递，靠这里在下一次尝试时收口。
	private settleProgrammaticDeliveryRefusedByTaskExecutionFence(taskId: string, active: ActiveProcessState): boolean {
		const fence = this.resolveTaskExecutionFenceOfSession(taskId);
		if (!fence) return false;
		settleActiveProgrammaticDelivery(
			active,
			"delivery_failed",
			"cancelled_before_delivery",
			undefined,
			fence.message,
		);
		return true;
	}

	// 写进任务 PTY 的唯一出口（策略测试守着：本文件其余位置不得直接调用 PTY 句柄的 write）。
	private writeAdmittedTaskTerminalBytes(
		sessionTaskId: string,
		active: ActiveProcessState,
		kind: TaskTerminalWriteKind,
		data: string | Buffer,
	): boolean {
		if (kind === "new_task_input" && this.resolveTaskExecutionFenceOfSession(sessionTaskId)) return false;
		active.session.write(data);
		return true;
	}

	// 围栏中人手敲进终端的字节不写进 PTY；每代进程只在终端里说明一次，免得每次击键都刷一行。
	private explainTerminalInputRefusedByTaskExecutionFence(
		entry: SessionEntry,
		fence: TaskPeerInstanceOwnershipTransferExecutionBlock,
	): void {
		if (!entry.active || this.activeProcessesToldAboutTaskExecutionFence.has(entry.active)) return;
		this.activeProcessesToldAboutTaskExecutionFence.add(entry.active);
		const explanation = Buffer.from(`\r\n[kanban] ${fence.message}\r\n`, "utf8");
		entry.terminalStateMirror?.applyOutput(explanation);
		for (const listener of entry.listeners.values()) listener.onOutput?.(explanation);
	}

	private readonly entries = new Map<string, SessionEntry>();
	// 旧侧栏仅供历史查询。与可执行条目分开，避免扫描、接管和 fork 待发恢复重新激活它。
	private readonly retiredHomeAgentSummaries = new Map<string, RuntimeTaskSessionSummary>();
	private readonly explicitStopGenerationBySessionEntry = new WeakMap<SessionEntry, number>();
	private readonly nativeInputReadyStartupDiagnosticContextByActiveProcess = new WeakMap<
		ActiveProcessState,
		{ workspaceId: string; runtimeSessionIncarnationId: string }
	>();
	private readonly nativeInputReadyStartupDiagnosticInspectionsInFlight = new WeakSet<ActiveProcessState>();
	private readonly deferredSystemPromptByActiveProcess = new WeakMap<
		ActiveProcessState,
		{ promptText: string; firstSubmitAtMs: number | null; commitRelationReceipt?: () => void }
	>();
	// 首发登记到首次回车之间，登记和读取原生基线时都没有确认定时器。人工接管或新粘贴会更换代际。
	private readonly startupPasteGeneration = new WeakMap<ActiveProcessState, number>();
	private readonly startupDeliveryRegistrationFailureCountByActiveProcess = new WeakMap<ActiveProcessState, number>();
	private readonly managedArgumentStartupDeliveryByTaskId = new Map<
		string,
		{ handle: ManagedTaskPromptDeliveryHandle; text: string; runtimeSessionIncarnationId: string }
	>();
	// 近期已应用的原生接受输入（正文已还原 harness 包装），只供「人工补投与排队程序化消息撞车」去重：
	// 内存证据有上限，随活体释放。跨重启恢复的等待只能匹配本实例已观察到的人工输入。
	private readonly recentlyAcceptedNativeInputsForProgrammaticDeliveryDedupeByActiveProcess = new WeakMap<
		ActiveProcessState,
		{ eventId: string; observedAtMs: number; submittedPromptText: string }[]
	>();
	// 已被 Kanban 投递回执（实时回执、启动首发或迟到改判）认领的原生接受事件。迟到改判与人工补投去重都必须
	// 排除它们：同一条原生输入只能证明一次投递，也不能被当作「人手动送过同样的话」。
	// Codex 原生确认可能早于转录回读。展示原文只暂存到同一事件被观察，随后仅保留认领标记。
	private readonly acceptedInputEventIdsAttributedToKanbanDeliveryReceiptsByActiveProcess = new WeakMap<
		ActiveProcessState,
		Map<string, string | undefined>
	>();
	// 接受事件去重独立于最新提交 marker；弱引用随活体释放，完整身份隔离原生会话与进程代际。
	private readonly recentlyAcceptedAgentConversationInputEventIdentitiesByActiveProcess = new WeakMap<
		ActiveProcessState,
		Set<string>
	>();
	// 仅本进程新开的空会话有一次机会证明转录尚未创建。接管、续跑和已有输入都不能继承。
	private readonly freshClaudeSessionsBeforeFirstSubmission = new WeakSet<ActiveProcessState>();
	// Codex 计划首发可能在 CR 后才绑定原生会话。只跟踪本次受管粘贴，转录游标不与卡片提交标记共享。
	private readonly codexPlanStartupReceipts = new WeakMap<
		PendingProgrammaticDeliveryReceipt,
		{
			submissionId?: string;
			readOnly?: boolean;
			firstModalInputAtMs?: number;
			verification?: CodexPromptSubmissionAcceptanceReconciliation["verification"];
		}
	>();
	// 写前游标、正文与完整身份确认后的原提交时间；只在对应原生输入已有真实响应时估计缓存。
	private readonly promptCacheRequestSubmissionReferenceByActiveProcess = new WeakMap<
		ActiveProcessState,
		{
			attemptedAtMs: number;
			nativeConversationIdentity: string;
			acceptedNativeUserInputEventId: string;
		}
	>();
	private readonly summaryListeners = new Set<(summary: RuntimeTaskSessionSummary) => void>();
	private readonly claudeCodeUserInterruptionProbeListeners = new Set<(summary: RuntimeTaskSessionSummary) => void>();
	private readonly claudeCodeUserInterruptionProbeTimersByTaskId = new Map<string, ReturnType<typeof setTimeout>[]>();
	private readonly terminalProcessesWithStopRequested = new WeakMap<
		ActiveProcessState,
		"interrupted" | "system_stopped"
	>();
	private readonly terminalProcessesStoppedForInactivityReclamation = new WeakSet<ActiveProcessState>();
	private readonly humanActivityReclamationDeferralLastLoggedAtByActiveProcess = new WeakMap<
		ActiveProcessState,
		number
	>();
	private readonly antigravityBackgroundReclamationDeferralLastLoggedAtByActiveProcess = new WeakMap<
		ActiveProcessState,
		number
	>();
	private codexReviewMisclassificationPersistenceHandler: CodexReviewMisclassificationPersistenceHandler | null = null;
	private readonly stallThresholdMs = readStallThresholdMs();
	private stallScanInterval: NodeJS.Timeout | null = null;
	private stallScanInFlight: Promise<void> | null = null;
	private readonly nativeExecutionReadAbortController = new AbortController();
	private readonly nativeExecutionReadRetriesByConversationSessionId = new Map<
		string,
		{
			identity: string;
			consecutiveUnknownReadCount: number;
			nextReadAtMs: number;
		}
	>();
	// 进程级的 fast-exit 自动重启时刻窗（滚动一小时）。刻意是 manager 级而不是 per-task：
	// 「每轮换一个新 taskId」的成环形态（journal 里 task-conversation-session-<uuid> 这类会话 id
	// 每次都是新 UUID）会让任何 per-task 计数器恒为 0——每一轮都是全新 SessionEntry、计数从头开始，
	// 何况 this.entries 全仓没有 delete/clear，条目只增不减。进程级兜底在这种形态下不可替代。
	private recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour: number[] = [];
	// 热重启接管用：hydrate 时留存的盘上 summary 原文（重建会把「仍在运行」归零，接管需要原文来挑选）。
	private readonly persistedSummariesOfTaskIdsAwaitingHostedSessionAdoption = new Map<
		string,
		RuntimeTaskSessionSummary
	>();
	// hosted 会话的接管记录推送去抖：summary 每次变化都推会太频繁（lastOutputAt 逐 chunk 变化）。
	private readonly pendingTerminalSessionAdoptionRecordPublicationTimersByTaskId = new Map<string, NodeJS.Timeout>();
	private readonly kimiStartupWaitingReasonByActiveProcess = new WeakMap<ActiveProcessState, string>();
	private readonly agentOutputUtf8StreamDecoderByActiveProcess = new WeakMap<ActiveProcessState, StringDecoder>();
	private readonly antigravityStartupPasteReceipts = new WeakMap<
		ActiveProcessState,
		PendingProgrammaticDeliveryReceipt
	>();
	private readonly antigravityStartupEvidenceScheduled = new WeakSet<ActiveProcessState>();
	private readonly antigravityWorkspaceTrustAttentionReported = new WeakSet<ActiveProcessState>();
	// 每代最多一次方向键和一次回车。接管时沿用已尝试标记，不能重放不确定的按键。
	private readonly claudeTrustStep = new WeakMap<ActiveProcessState, "inspect" | "navigate" | "confirm" | "manual">();
	private readonly claudeInboxByProcess = new WeakMap<
		ActiveProcessState,
		{ nativeSessionId: string; inbox: NonNullable<RuntimeAgentNativeConversationSessionIdentity["claudeInbox"]> }
	>();
	private readonly pendingTaskChatInputDeliveryPlanByActiveProcess = new WeakMap<
		ActiveProcessState,
		TaskChatInputDeliveryAttemptPlan
	>();
	private readonly codexModelCapacityErrorDetectorByActiveProcess = new WeakMap<
		ActiveProcessState,
		ReturnType<typeof createCodexModelCapacityErrorDetector>
	>();
	private readonly codexOutputAnalysisTurnIdentityByActiveProcess = new WeakMap<ActiveProcessState, string | null>();
	private readonly codexModelCapacityErrorAcceptedTurnEventIdByActiveProcess = new WeakMap<
		ActiveProcessState,
		string
	>();
	private readonly codexModelCapacityErrorInspectionInFlightByActiveProcess = new WeakMap<
		ActiveProcessState,
		{ turnIdentity: string; reinspectionRequested: boolean }
	>();
	private readonly taskSessionNativeConversationIdentityRecoveryInFlightByTaskId = new Map<string, Promise<void>>();
	private readonly pendingAbnormalExitEvidenceCaptureByTaskId = new Map<string, Promise<void>>();
	private taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown = false;
	private programmaticInputDeliveryEligibilityRevokedForRuntimeHandover = false;

	private hasIndependentTaskNativeConversationIdentity(entry: SessionEntry): boolean {
		const identity = entry.summary.agentNativeConversationSessionIdentity;
		return Boolean(
			identity &&
				identity.sourceAgentId === entry.summary.agentId &&
				identity.nativeSessionId !==
					entry.summary.taskConversationSessionNativeIdentityRecovery?.forkSourceNativeSessionId,
		);
	}

	private async deferTaskSessionResumeWaitingForNativeConversationIdentity(
		entry: SessionEntry,
		request: StartTaskSessionRequest,
		persistResumeIntentEvenWhenIdentityIsKnown = false,
	): Promise<boolean> {
		if (
			(request.agentId === "codex" &&
				hasExplicitCodexConversationSelectionForRestart(
					request.additionalAgentStartupArgumentsForThisRestart ?? [],
				)) ||
			(request.agentId === "antigravity" &&
				hasExplicitAntigravityConversationSelectionForRestart(
					request.additionalAgentStartupArgumentsForThisRestart ?? [],
					request.cwd,
				))
		)
			return false;
		const metadata = entry.summary.taskConversationSessionMetadata;
		const isCodexSessionResume = request.agentId === "codex";
		if (
			!isPriorAgentConversationResumptionRequested(request) ||
			(!isCodexSessionResume &&
				(!metadata ||
					metadata.taskConversationSessionRole === "main" ||
					!entry.summary.taskConversationSessionNativeIdentityRecovery ||
					metadata.latestUserMessagePreview !== null)) ||
			!entry.summary.runtimeSessionIncarnationId ||
			!canAgentResumeByRecordedNativeConversationSessionId(request.agentId)
		)
			return false;
		const cancellationGenerationBeforePersistence = entry.autoRestartCancellationGeneration;
		const incarnationBeforePersistence = entry.summary.runtimeSessionIncarnationId;
		const activeBeforePersistence = entry.active;
		const humanInputBeforePersistence = activeBeforePersistence?.lastUserInputAt;
		const identityBeforePersistence = entry.summary.agentNativeConversationSessionIdentity;
		if (this.hasIndependentTaskNativeConversationIdentity(entry) && !persistResumeIntentEvenWhenIdentityIsKnown) {
			// 已登记的恢复由停止前预检报告转录缺证，让同一持久预算继续累计。
			if (
				!isCodexSessionResume ||
				entry.summary.taskConversationSessionNativeIdentityRecovery?.resumeRequestedAtMs != null
			)
				return false;
			if (!identityBeforePersistence) return false;
			const resolvedRequest = await this.resolveTaskSessionRequestWithCodexConversationStorageHome(request, entry);
			const inspection = await inspectCodexNativeConversationTranscriptBeforeResume({
				nativeSessionId: identityBeforePersistence.nativeSessionId,
				transcriptPath: identityBeforePersistence.transcriptPath,
				agentExecutionWorkingDirectoryPath: resolvedRequest.cwd,
				environmentOverrides: resolvedRequest.env,
			});
			if (
				entry.autoRestartCancellationGeneration !== cancellationGenerationBeforePersistence ||
				entry.summary.runtimeSessionIncarnationId !== incarnationBeforePersistence ||
				entry.summary.taskConversationSessionMetadata !== metadata ||
				entry.active !== activeBeforePersistence ||
				entry.active?.lastUserInputAt !== humanInputBeforePersistence
			)
				return true;
			if (
				inspection.persistedTranscriptPath &&
				entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId ===
					identityBeforePersistence.nativeSessionId
			)
				return false;
		}
		await persistTaskSessionResumeRequestWaitingForNativeConversationIdentity(entry.summary, request);
		if (
			this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown ||
			entry.autoRestartCancellationGeneration !== cancellationGenerationBeforePersistence ||
			entry.summary.runtimeSessionIncarnationId !== incarnationBeforePersistence ||
			entry.summary.taskConversationSessionMetadata !== metadata ||
			entry.active !== activeBeforePersistence ||
			entry.active?.lastUserInputAt !== humanInputBeforePersistence
		)
			return true;
		const previous = entry.summary.taskConversationSessionNativeIdentityRecovery;
		this.emitSummary(
			updateSummary(entry, {
				taskConversationSessionNativeIdentityRecovery: previous
					? { ...previous, resumeRequestedAtMs: previous.resumeRequestedAtMs ?? now() }
					: {
							runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId,
							forkSourceNativeSessionId: request.taskConversationSessionContextForkSourceNativeSessionId ?? null,
							resumeRequestedAtMs: now(),
							consecutiveUnchangedProbeCount: 0,
							lastEvidenceFingerprint: null,
							nextProbeAtMs: now(),
						},
				warningMessage:
					"正在等待本会话的原生身份或转录；仅暂停恢复操作，可信启动 hook 或独享原生控制面补证后会自动接续，无需发送占位消息。",
			}),
		);
		this.ensureStallScanRunning();
		void this.advanceTaskSessionNativeConversationIdentityRecovery(entry).catch(() => {});
		return true;
	}

	private advanceTaskSessionNativeConversationIdentityRecovery(entry: SessionEntry): Promise<void> {
		const taskId = entry.summary.taskId;
		const existing = this.taskSessionNativeConversationIdentityRecoveryInFlightByTaskId.get(taskId);
		if (existing) return existing;
		const operation = this.advanceTaskSessionNativeConversationIdentityRecoveryOnce(entry).finally(() => {
			if (this.taskSessionNativeConversationIdentityRecoveryInFlightByTaskId.get(taskId) === operation)
				this.taskSessionNativeConversationIdentityRecoveryInFlightByTaskId.delete(taskId);
		});
		this.taskSessionNativeConversationIdentityRecoveryInFlightByTaskId.set(taskId, operation);
		return operation;
	}

	private async advanceTaskSessionNativeConversationIdentityRecoveryOnce(entry: SessionEntry): Promise<void> {
		const recovery = entry.summary.taskConversationSessionNativeIdentityRecovery;
		if (!recovery || recovery.runtimeSessionIncarnationId !== entry.summary.runtimeSessionIncarnationId) return;
		const metadata = entry.summary.taskConversationSessionMetadata;
		let expectedNativeSessionId = entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
		const stillCurrent = () =>
			!this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown &&
			this.entries.get(entry.summary.taskId) === entry &&
			entry.summary.runtimeSessionIncarnationId === recovery.runtimeSessionIncarnationId &&
			entry.summary.taskConversationSessionMetadata === metadata &&
			(entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null) === expectedNativeSessionId &&
			entry.summary.taskConversationSessionNativeIdentityRecovery === recovery;
		const fingerprint = await readTaskSessionNativeConversationIdentityEvidenceFingerprint(entry.summary, (request) =>
			this.resolveTaskSessionRequestWithCodexConversationStorageHome(request, entry),
		);
		if (!stillCurrent()) return;
		const evidenceChanged = fingerprint !== recovery.lastEvidenceFingerprint;
		if (
			!evidenceChanged &&
			(recovery.consecutiveUnchangedProbeCount >= 3 ||
				(recovery.nextProbeAtMs !== null && now() < recovery.nextProbeAtMs))
		)
			return;
		if (!this.hasIndependentTaskNativeConversationIdentity(entry)) {
			const identity = await readTaskSessionNativeConversationIdentityFromOwnedCodexControl(entry.summary);
			if (!stillCurrent()) return;
			if (identity) {
				this.applyAgentNativeConversationSessionIdentity(entry.summary.taskId, identity);
				expectedNativeSessionId = entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
			}
			if (!this.hasIndependentTaskNativeConversationIdentity(entry)) {
				const count = evidenceChanged ? 1 : recovery.consecutiveUnchangedProbeCount + 1;
				this.emitSummary(
					updateSummary(entry, {
						taskConversationSessionNativeIdentityRecovery: {
							...recovery,
							lastEvidenceFingerprint: fingerprint,
							consecutiveUnchangedProbeCount: count,
							nextProbeAtMs: count >= 3 ? null : now() + 15_000,
						},
					}),
				);
				return;
			}
		}
		if (!stillCurrent()) return;
		if (recovery.resumeRequestedAtMs === null) {
			this.emitSummary(updateSummary(entry, { taskConversationSessionNativeIdentityRecovery: null }));
			return;
		}
		try {
			const request = await readTaskSessionResumeRequestWaitingForNativeConversationIdentity(entry.summary);
			if (!stillCurrent()) return;
			if (!request) throw new Error("等待与当前身份及启动快照匹配的恢复请求文件");
			await this.runTaskSessionStartExclusivelyPerTask(request.taskId, async () => {
				if (!stillCurrent() || resolveSessionFacets(entry.summary).turnOwner === "agent") return;
				// 与正常刷新共用停止前预检；取消资格继续贯穿准备、spawn 和装载。
				await this.refreshTaskTerminalHoldingPerTaskStartExclusivity(
					request,
					"durable_record_rebuilt_resume",
					createTaskSessionStartRequestArrival(),
					false,
					stillCurrent,
				);
			});
		} catch (error) {
			if (!stillCurrent()) return;
			const count = evidenceChanged ? 1 : Math.min(3, recovery.consecutiveUnchangedProbeCount + 1);
			this.emitSummary(
				updateSummary(entry, {
					taskConversationSessionNativeIdentityRecovery: {
						...recovery,
						lastEvidenceFingerprint: fingerprint,
						consecutiveUnchangedProbeCount: count,
						nextProbeAtMs: count >= 3 ? null : now() + 15_000,
					},
					warningMessage: `会话恢复等待机器补证：${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		}
	}

	private async trySubmitDeferredStartupPrompt(taskId: string): Promise<boolean> {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) {
			return false;
		}
		if (active.deferredStartupPromptText === null) {
			return false;
		}
		if (entry.summary.agentId === "antigravity" && !active.antigravityStartupContext?.composerReady) return false;
		const isCodexPlanModeInitialization =
			entry.summary.agentId === "codex" && active.deferredStartupPromptText === "/plan";
		if (isCodexPlanModeInitialization && active.submitConfirmTimer !== null) return false;
		if (isCodexPlanModeInitialization && active.startupReadinessTimer === null) {
			// 模式命令不进入消息接受链。沿用启动 timer 槽位有界重查就绪与输入争用。
			active.startupReadinessDeadlineAt ??= now() + TASK_CHAT_INPUT_DELIVERY_DEADLINE_MS;
			if (now() >= active.startupReadinessDeadlineAt) {
				active.deferredStartupPromptText = null;
				this.emitSummary(
					updateSummary(entry, {
						warningMessage: "Plan 模式初始化等待就绪或空输入框超时，可在原生界面手动切换模式。",
					}),
				);
				return false;
			}
			active.startupReadinessTimer = setTimeout(() => {
				active.startupReadinessTimer = null;
				if (this.entries.get(taskId)?.active === active)
					void this.trySubmitDeferredStartupPrompt(taskId).catch(() => {});
			}, TASK_CHAT_INPUT_DELIVERY_RECHECK_MS);
			active.startupReadinessTimer.unref?.();
		}
		if ((this.startupDeliveryRegistrationFailureCountByActiveProcess.get(active) ?? 0) >= 3) return false;
		const trustPromptVisible =
			active.workspaceTrustBuffer !== null &&
			((entry.summary.agentId === "codex" && hasCodexWorkspaceTrustPrompt(active.workspaceTrustBuffer)) ||
				(entry.summary.agentId === "claude" && hasClaudeTrustStartupEvidence(active.workspaceTrustBuffer)));
		if (trustPromptVisible || this.claudeTrustStep.has(active)) {
			return false;
		}
		if (entry.summary.agentId === "codex") {
			const snapshot = await entry.terminalStateMirror?.getScreenSnapshot();
			if (
				!snapshot ||
				!hasCodexStartupPromptReady(snapshot.lines.map((line) => line.text).join("\n")) ||
				this.entries.get(taskId)?.active !== active ||
				active.deferredStartupPromptText === null
			) {
				return false;
			}
		}
		if (entry.summary.agentId === "kimi") {
			const snapshot = await entry.terminalStateMirror?.getScreenSnapshot();
			if (this.entries.get(taskId)?.active !== active || active.deferredStartupPromptText === null) return false;
			const screenText = snapshot?.lines.map((line) => line.text).join("\n") ?? "";
			const startupOutputText = active.workspaceTrustBuffer ?? "";
			if (!hasKimiStartupPromptReady(screenText, startupOutputText)) {
				const waitingReason =
					hasKimiWorkspaceTrustAwaitingConfirmation(startupOutputText) ||
					hasKimiWorkspaceTrustAwaitingConfirmation(screenText)
						? "workspace-trust-confirmation"
						: "interactive-input-readiness";
				if (this.kimiStartupWaitingReasonByActiveProcess.get(active) !== waitingReason) {
					this.kimiStartupWaitingReasonByActiveProcess.set(active, waitingReason);
					logTuiFreezeWarning(
						`[tui-freeze] startup-prompt-waiting taskId=${taskId} agentId=kimi reason=${waitingReason}`,
					);
				}
				return false;
			}
			this.kimiStartupWaitingReasonByActiveProcess.delete(active);
		}
		if (isCodexPlanModeInitialization) {
			const humanInputAtRead = active.lastUserInputAt;
			const contention = await this.resolveProgrammaticDeliveryInputBoxContentionForTask(taskId, active);
			if (
				this.entries.get(taskId)?.active !== active ||
				active.deferredStartupPromptText !== "/plan" ||
				active.lastUserInputAt !== humanInputAtRead ||
				active.submitConfirmTimer !== null ||
				contention?.verdict !== "input_box_clear_for_programmatic_delivery" ||
				automaticPasteSubmissionReceiptByActiveProcess.has(active) ||
				(active.programmaticDeliveryReceipt !== null &&
					active.programmaticDeliveryReceipt.phase !== "awaiting_readiness") ||
				resolveSessionFacets(entry.summary).turnOwner !== "user"
			)
				return false;
			clearStartupReadinessTimer(active);
			// 原生纯斜杠命令只改变模式，没有用户 prompt、模型回合或提交确认回执。
			return this.writePasteSubmissionWithConfirm(taskId, active, "/plan", { isNativeModeInitializationOnly: true });
		}
		const deferredStartupPromptText = active.deferredStartupPromptText;
		active.deferredStartupPromptText = null;
		clearStartupReadinessTimer(active);
		this.startupPasteGeneration.set(active, active.submitConfirmGeneration);
		let written = false;
		try {
			written = await this.writePasteSubmissionWithConfirm(taskId, active, deferredStartupPromptText, {
				waitsForStartupCompletion: true,
				onFirstSubmitCarriageReturnWritten: (submittedAtMs) => {
					const deferred = this.deferredSystemPromptByActiveProcess.get(active);
					if (entry.active === active && deferred?.promptText === deferredStartupPromptText) {
						deferred.firstSubmitAtMs ??= submittedAtMs;
					}
				},
			});
		} finally {
			if (!written && this.startupPasteGeneration.get(active) === active.submitConfirmGeneration) {
				this.startupPasteGeneration.delete(active);
				if (entry.active === active && active.deferredStartupPromptText === null)
					this.reconcileCancelledStartup(entry, active);
			}
		}
		if (!written) return false;
		if (active.antigravityStartupContext?.seededConversationId) {
			// 保留 seededConversationId 作为本代不可变启动事实（确保后续 working <seedId> 不会触发查 steps[0]）；
			// 仅标记已派发并清掉 awaitingInitialConversation。
			active.antigravityStartupContext.seededStartupPromptDispatched = true;
			active.antigravityStartupContext.awaitingInitialConversation = false;
			this.scheduleTerminalSessionAdoptionRecordPublication(taskId);
		}
		this.startupDeliveryRegistrationFailureCountByActiveProcess.delete(active);
		logTuiFreezeWarning(
			`[tui-freeze] startup-prompt-flushed taskId=${taskId} agentId=${entry.summary.agentId} chars=${deferredStartupPromptText.length}`,
		);
		return true;
	}

	private automaticFailureContinuationFaultIdentity(summary: RuntimeTaskSessionSummary): string {
		return JSON.stringify([
			summary.runtimeSessionIncarnationId,
			summary.agentResponseGenerationTurnSequence,
			summary.agentConversationPromptSubmissionAcceptance?.eventId ?? null,
		]);
	}

	private getAutomaticFailureContinuationCoordinator(taskId: string) {
		const existing = this.automaticFailureContinuationCoordinators.get(taskId);
		if (existing) return existing;
		const coordinator = createAutomaticAgentFailureContinuationCoordinator({
			now,
			target: () => {
				const entry = this.entries.get(taskId);
				const summary = entry?.summary;
				return {
					workspaceId:
						this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId ??
						(entry?.restartRequest?.kind === "task" ? entry.restartRequest.request.workspaceId : null) ??
						summary?.codexNativeSessionControlEndpoint?.workspaceId ??
						"unmanaged",
					taskId: summary?.taskConversationSessionMetadata?.workspaceTaskId ?? taskId,
					conversationSessionId: taskId,
					taskIncarnationCreatedAtEpochMs:
						summary?.automaticAgentFailureContinuation?.taskIncarnationCreatedAtEpochMs ?? null,
					runtimeSessionIncarnationId: summary?.runtimeSessionIncarnationId ?? null,
					nativeSessionId: summary?.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
					agentId: summary?.agentId === "claude" ? "claude" : "codex",
					nativeTranscriptPath: summary?.agentNativeConversationSessionIdentity?.transcriptPath ?? null,
					executionWorkingDirectoryPath: summary?.workspacePath ?? null,
					ownerProcessId: summary?.pid ?? null,
					faultTurnIdentity: summary ? this.automaticFailureContinuationFaultIdentity(summary) : "unavailable",
				};
			},
			publish: (record) => {
				const entry = this.entries.get(taskId);
				if (!entry) return;
				const previous = entry.summary.automaticAgentFailureContinuation;
				const phaseChanged = previous?.episodeId !== record.episodeId || previous.phase !== record.phase;
				// harness 自己报告了这一轮的错误后，旧续跑记录不再代表这个会话：留在摘要里会盖住真正的原因，还会给出「重新开启恢复」。
				const ownsCurrentSession =
					!(record.phase === "cancelled" && record.blockingReason === "agent_turn_failure_reported_by_harness") &&
					entry.summary.runtimeSessionIncarnationId === record.runtimeSessionIncarnationId &&
					(record.nativeSessionId === null ||
						entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId === record.nativeSessionId);
				const modalHeld = MODAL_USER_DECISION_TURN_KINDS.has(resolveSessionFacets(entry.summary).userTurnKind);
				updateSummary(entry, {
					automaticAgentFailureContinuation: ownsCurrentSession ? record : null,
					...(ownsCurrentSession &&
					phaseChanged &&
					["cancelled", "expired", "failed"].includes(record.phase) &&
					!modalHeld
						? {
								turnOwner: "user" as const,
								liveness: entry.active ? ("live" as const) : ("exited" as const),
								userTurnKind: "error" as const,
								reviewReason: "error" as const,
								interruptionEvidence: automaticContinuationFailureEvidence(entry, record),
							}
						: {}),
					...(ownsCurrentSession && record.phase === "executing" && !modalHeld
						? { turnOwner: "agent" as const, liveness: "live" as const, userTurnKind: null, reviewReason: null }
						: {}),
				});
				if (
					!ownsCurrentSession ||
					!isAutomaticAgentFailureContinuationActive(record) ||
					record.phase === "executing" ||
					record.episodeId !== entry.retryingFailure?.episodeId
				)
					delete entry.retryingFailure;
				this.applyConnectionRetryState(
					taskId,
					ownsCurrentSession &&
						isAutomaticAgentFailureContinuationActive(record) &&
						record.phase !== "executing" &&
						record.blockingReason !== "waiting_for_user_decision"
						? {
								status: "retrying",
								retryCount: record.attemptCount,
								firstErrorAt: record.firstErrorAtMs,
								lastAttemptAt: record.lastAttemptAtMs,
								nextAttemptAt: record.nextCheckAtMs,
							}
						: null,
				);
				this.emitSummary(entry.summary);
				if (this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId) {
					const previous = this.automaticFailureContinuationPersistence.get(taskId) ?? Promise.resolve();
					const pending = previous.catch(() => {}).then(() => persistAutomaticAgentFailureContinuation(record));
					this.automaticFailureContinuationPersistence.set(taskId, pending);
					void pending.catch((error) =>
						logTuiFreezeWarning(`自动恢复意图持久化暂时失败 taskId=${taskId}：${String(error)}`),
					);
				}
				if (
					ownsCurrentSession &&
					phaseChanged &&
					record.phase === "recovered" &&
					(record.blockingReason === "native_turn_completed" ||
						(record.agentId === "claude" && hasCompletionReviewForSubmittedAutomaticFailureContinuation(record)))
				)
					this.transitionToReview(
						taskId,
						record.pendingCompletionReview?.reason ?? "hook",
						undefined,
						record.pendingCompletionReview
							? { domainEventObservedAtEpochMs: record.pendingCompletionReview.observedAtMs }
							: undefined,
					);
			},
			clearScheduled: () => {
				const timer = this.automaticFailureContinuationTimers.get(taskId);
				if (timer) clearTimeout(timer);
				this.automaticFailureContinuationTimers.delete(taskId);
			},
			schedule: (delay) => {
				const previous = this.automaticFailureContinuationTimers.get(taskId);
				if (previous) clearTimeout(previous);
				const timer = setTimeout(() => {
					this.automaticFailureContinuationTimers.delete(taskId);
					void coordinator.attempt();
				}, delay);
				timer.unref?.();
				this.automaticFailureContinuationTimers.set(taskId, timer);
			},
			canAttempt: () => {
				const entry = this.entries.get(taskId);
				if (!entry || entry.suppressAutoRestartOnExit) return false;
				return (
					!isParkedAwaitingDispatchedBackgroundWork(entry.summary) &&
					!entry.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover
				);
			},
			softDeferralReason: () => this.automaticFailureContinuationSoftDeferral(taskId),
			submit: (record) => this.submitAutomaticFailureContinuation(taskId, record),
		});
		this.automaticFailureContinuationCoordinators.set(taskId, coordinator);
		return coordinator;
	}

	private async beginAutomaticFailureContinuation(
		taskId: string,
		reason: "connection" | "model_capacity",
		nativeTurnId: string | null = null,
		observedTargetIsStillCurrent?: () => boolean,
	): Promise<boolean> {
		const entry = this.entries.get(taskId);
		if (!entry?.active || this.automaticFailureContinuationPendingInspection.has(taskId)) return false;
		const active = entry.active;
		const faultIdentity = this.automaticFailureContinuationFaultIdentity(entry.summary);
		const request = entry.restartRequest?.kind === "task" ? entry.restartRequest.request : null;
		this.automaticFailureContinuationPendingInspection.add(taskId);
		try {
			const eligibility =
				await this.terminalSessionManagerOptions.readAutomaticFailureContinuationEligibility?.(taskId);
			if (
				this.entries.get(taskId) !== entry ||
				entry.active !== active ||
				this.automaticFailureContinuationFaultIdentity(entry.summary) !== faultIdentity ||
				observedTargetIsStillCurrent?.() === false
			)
				return false;
			if (eligibility && !eligibility.eligible) return false;
			const automaticRecoveryEnabled = eligibility
				? reason === "connection"
					? eligibility.connectionEnabled
					: eligibility.capacityEnabled
				: reason === "connection"
					? (this.automaticFailureContinuationConfiguredSettings?.connectionEnabled ??
						request?.autoContinueOnConnectionDropEnabled !== false)
					: (this.automaticFailureContinuationConfiguredSettings?.capacityEnabled ??
						request?.codexModelCapacityErrorAutoContinuationEnabled !== false);
			if (!automaticRecoveryEnabled && reason === "connection") return false;
			if (request && this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId)
				await persistTaskSessionResumeRequestWaitingForNativeConversationIdentity(
					entry.summary,
					sanitizeStartTaskSessionRequestForAutomaticResume(request),
				);
			if (
				entry.active !== active ||
				this.automaticFailureContinuationFaultIdentity(entry.summary) !== faultIdentity ||
				entry.suppressAutoRestartOnExit ||
				observedTargetIsStillCurrent?.() === false
			)
				return false;
			const coordinator = this.getAutomaticFailureContinuationCoordinator(taskId);
			const previous = coordinator.snapshot();
			coordinator.observeFailure(reason, nativeTurnId);
			if (
				eligibility &&
				(coordinator.snapshot()?.taskIncarnationCreatedAtEpochMs == null ||
					coordinator.snapshot()?.episodeId !== previous?.episodeId)
			)
				coordinator.bindTaskIncarnation(eligibility.taskIncarnationCreatedAtEpochMs);
			if (!automaticRecoveryEnabled) {
				coordinator.cancel("automatic_recovery_setting_disabled");
				return false;
			}
			return (
				isAutomaticAgentFailureContinuationActive(coordinator.snapshot()) ||
				previous?.phase === "cancelled" ||
				previous?.phase === "expired"
			);
		} catch (error) {
			if (
				this.entries.get(taskId) !== entry ||
				entry.active !== active ||
				entry.suppressAutoRestartOnExit ||
				this.automaticFailureContinuationFaultIdentity(entry.summary) !== faultIdentity ||
				observedTargetIsStillCurrent?.() === false
			)
				return false;
			const switchStillEnabled =
				reason === "connection"
					? (this.automaticFailureContinuationConfiguredSettings?.connectionEnabled ??
						request?.autoContinueOnConnectionDropEnabled !== false)
					: (this.automaticFailureContinuationConfiguredSettings?.capacityEnabled ??
						request?.codexModelCapacityErrorAutoContinuationEnabled !== false);
			if (!switchStillEnabled) return false;
			logTuiFreezeWarning(`自动恢复资格查询暂时失败 taskId=${taskId}：${String(error)}`);
			const coordinator = this.getAutomaticFailureContinuationCoordinator(taskId);
			coordinator.observeFailure(reason, nativeTurnId);
			return true;
		} finally {
			this.automaticFailureContinuationPendingInspection.delete(taskId);
		}
	}

	private async submitAutomaticFailureContinuation(
		taskId: string,
		record: RuntimeAutomaticAgentFailureContinuation,
	): Promise<AutomaticFailureContinuationAttemptResult> {
		await this.automaticFailureContinuationPersistence.get(taskId);
		const eligibility =
			await this.terminalSessionManagerOptions.readAutomaticFailureContinuationEligibility?.(taskId);
		if (this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown)
			return { outcome: "deferred", blockingReason: "runtime_shutting_down" };
		if (eligibility && record.taskIncarnationCreatedAtEpochMs === null && eligibility.eligible) {
			this.getAutomaticFailureContinuationCoordinator(taskId).bindTaskIncarnation(
				eligibility.taskIncarnationCreatedAtEpochMs,
			);
			return { outcome: "deferred", blockingReason: "task_identity_reconciled" };
		}
		if (
			eligibility &&
			(!eligibility.eligible ||
				eligibility.taskIncarnationCreatedAtEpochMs !== record.taskIncarnationCreatedAtEpochMs ||
				!(record.reason === "connection" ? eligibility.connectionEnabled : eligibility.capacityEnabled))
		)
			return { outcome: "invalidated", blockingReason: "task_or_setting_qualification_revoked" };
		let entry = this.entries.get(taskId);
		if (!entry) return { outcome: "invalidated" };
		if (
			record.nativeSessionId === null &&
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId &&
			entry.summary.runtimeSessionIncarnationId === record.runtimeSessionIncarnationId
		) {
			this.getAutomaticFailureContinuationCoordinator(taskId).bindNativeSession(
				entry.summary.agentNativeConversationSessionIdentity.nativeSessionId,
				entry.summary.agentNativeConversationSessionIdentity.transcriptPath ?? null,
			);
			return { outcome: "deferred", blockingReason: "native_identity_reconciled" };
		}
		if (
			entry.active &&
			entry.restartRequest?.kind === "task" &&
			this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId
		)
			await persistTaskSessionResumeRequestWaitingForNativeConversationIdentity(
				entry.summary,
				sanitizeStartTaskSessionRequestForAutomaticResume(entry.restartRequest.request),
			);
		if (!entry.active) {
			if (record.ownerProcessId === null)
				return { outcome: "deferred", blockingReason: "previous_owner_exit_unknown" };
			if (record.ownerProcessId !== null) {
				try {
					process.kill(record.ownerProcessId, 0);
					return { outcome: "deferred", blockingReason: "waiting_for_previous_owner_exit_evidence" };
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH")
						return { outcome: "deferred", blockingReason: "previous_owner_exit_unknown" };
				}
			}
			const generation = entry.autoRestartCancellationGeneration;
			const resumeRequest = await readTaskSessionResumeRequestWaitingForNativeConversationIdentity(
				{
					...entry.summary,
					workspacePath: record.executionWorkingDirectoryPath,
					runtimeSessionIncarnationId: record.runtimeSessionIncarnationId,
				},
				{ rebuildAutomaticRecoveryMetadataForWorkspaceTaskId: record.taskId },
			);
			if (!resumeRequest || !record.nativeSessionId)
				return { outcome: "deferred", blockingReason: "waiting_for_durable_native_resume_binding" };
			if (
				entry.autoRestartCancellationGeneration !== generation ||
				entry.summary.automaticAgentFailureContinuation?.episodeId !== record.episodeId
			)
				return { outcome: "invalidated" };
			await this.startTaskSession(
				{
					...sanitizeStartTaskSessionRequestForAutomaticResume(resumeRequest),
					automaticFailureContinuationEpisodeId: record.episodeId,
					prompt: "",
					priorAgentConversationResumption: createPriorAgentConversationResumption(
						"automatic_agent_failure_continuation",
					),
				},
				"durable_record_rebuilt_resume",
			);
			entry = this.entries.get(taskId);
			if (!entry?.active) return { outcome: "deferred", blockingReason: "waiting_for_native_process_resume" };
			if (entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== record.nativeSessionId)
				return { outcome: "invalidated" };
			this.getAutomaticFailureContinuationCoordinator(taskId).bindCurrentProcess(
				entry.summary.runtimeSessionIncarnationId ?? null,
				entry.summary.pid,
			);
			return { outcome: "deferred", blockingReason: "checking_resumed_native_conversation" };
		}
		if (
			entry.summary.runtimeSessionIncarnationId !== record.runtimeSessionIncarnationId &&
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId === record.nativeSessionId
		) {
			if (record.ownerProcessId === null)
				return { outcome: "deferred", blockingReason: "previous_owner_exit_unknown" };
			try {
				process.kill(record.ownerProcessId, 0);
				return { outcome: "deferred", blockingReason: "waiting_for_previous_owner_exit_evidence" };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH")
					return { outcome: "deferred", blockingReason: "previous_owner_exit_unknown" };
			}
			this.getAutomaticFailureContinuationCoordinator(taskId).bindCurrentProcess(
				entry.summary.runtimeSessionIncarnationId ?? null,
				entry.summary.pid,
			);
			return { outcome: "deferred", blockingReason: "checking_resumed_native_conversation" };
		}
		const active = entry.active;
		const originalIdentity = buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entry.summary);
		const humanSequence = this.humanTerminalInputMutationSequenceNumbersByActiveProcess.get(active);
		const deliveryGeneration = active.taskChatInputDeliveryGeneration;
		const isCurrent = () => {
			const current = this.entries.get(taskId);
			const episode = current?.summary.automaticAgentFailureContinuation;
			return (
				current?.active === active &&
				!this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown &&
				!current.suppressAutoRestartOnExit &&
				episode?.episodeId === record.episodeId &&
				isAutomaticAgentFailureContinuationActive(episode) &&
				current.summary.runtimeSessionIncarnationId === record.runtimeSessionIncarnationId &&
				(record.nativeSessionId === null ||
					current.summary.agentNativeConversationSessionIdentity?.nativeSessionId === record.nativeSessionId) &&
				this.humanTerminalInputMutationSequenceNumbersByActiveProcess.get(active) === humanSequence &&
				active.taskChatInputDeliveryGeneration === deliveryGeneration &&
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(current.summary) ===
					originalIdentity &&
				!current.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover
			);
		};
		if (!isCurrent()) return { outcome: "invalidated" };
		if (active.programmaticDeliveryReceipt || active.taskChatInputDeliveryTimer)
			return { outcome: "deferred", blockingReason: "another_programmatic_delivery_in_flight" };
		if (!this.canInjectIntoTerminalNow(active))
			return { outcome: "deferred", blockingReason: "waiting_for_startup_or_human_input" };
		if (entry.summary.agentId === "codex") {
			if (!entry.summary.codexNativeSessionControlEndpoint && entry.summary.runtimeSessionIncarnationId) {
				const endpoint = await readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification({
					workspaceId: record.workspaceId,
					conversationSessionId: taskId,
					runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId,
				});
				if (!isCurrent()) return { outcome: "invalidated" };
				if (endpoint) {
					updateSummary(entry, { codexNativeSessionControlEndpoint: endpoint });
					this.emitSummary(entry.summary);
				}
				return {
					outcome: "deferred",
					blockingReason: endpoint
						? "native_control_endpoint_reconciled"
						: "waiting_for_native_identity_and_control_endpoint",
				};
			}
			if (!entry.summary.agentNativeConversationSessionIdentity) {
				const identity = await readTaskSessionNativeConversationIdentityFromOwnedCodexControl(entry.summary);
				if (identity && this.entries.get(taskId)?.active === active) {
					this.applyAgentNativeConversationSessionIdentity(taskId, identity);
					this.getAutomaticFailureContinuationCoordinator(taskId).bindNativeSession(
						identity.nativeSessionId,
						identity.transcriptPath ?? null,
					);
				}
				return { outcome: "deferred", blockingReason: "waiting_for_native_identity_and_control_endpoint" };
			}
			const result = await deliverAutomaticAgentFailureContinuationNativePrompt({
				record,
				onSubmissionStarted: () =>
					this.getAutomaticFailureContinuationCoordinator(taskId).markActiveDeliverySubmissionStarted(
						record.activeDeliveryId ?? "",
					),
				onRequestInvoked: () =>
					this.getAutomaticFailureContinuationCoordinator(taskId).recordNativeRequestInvoked(
						record.activeDeliveryId ?? "",
						record.reason,
					),
				onAcceptanceConfirmed: () =>
					this.getAutomaticFailureContinuationCoordinator(taskId).recordNativeAcceptanceConfirmed(
						record.activeDeliveryId ?? "",
					),
				summary: cloneSummary(entry.summary),
				getCurrentSummary: () => (isCurrent() ? (this.entries.get(taskId)?.summary ?? null) : null),
				readSoftDeferral: () => this.automaticFailureContinuationSoftDeferral(taskId),
				beforeSubmit: async () => {
					await this.automaticFailureContinuationPersistence.get(taskId);
					const currentEligibility =
						await this.terminalSessionManagerOptions.readAutomaticFailureContinuationEligibility?.(taskId);
					return (
						isCurrent() &&
						!this.isCodexDraftStashBlockingProgrammaticDelivery(taskId) &&
						!this.resolveTaskExecutionFenceOfSession(taskId) &&
						(!currentEligibility ||
							(currentEligibility.eligible &&
								currentEligibility.taskIncarnationCreatedAtEpochMs === record.taskIncarnationCreatedAtEpochMs &&
								(record.reason === "connection"
									? currentEligibility.connectionEnabled
									: currentEligibility.capacityEnabled)))
					);
				},
				sender: this.terminalSessionManagerOptions.deliverCodexNativePromptWithoutChangingComposer,
			});
			if (!isCurrent()) return { outcome: "invalidated" };
			if (result.retryableFailureReason && result.retryableFailureReason !== record.reason) {
				if (
					!(await this.beginAutomaticFailureContinuation(
						taskId,
						result.retryableFailureReason,
						result.nativeTurnId ?? null,
					))
				)
					return { outcome: "invalidated", blockingReason: "automatic_recovery_setting_disabled" };
			}
			return result;
		}
		const deliveryId = record.activeDeliveryId;
		if (!deliveryId) return { outcome: "invalidated" };
		const cachedResult = this.automaticFailureContinuationClaudeResults.get(deliveryId);
		const managedEntry =
			record.workspaceId === "unmanaged"
				? undefined
				: (await readWorkspaceQueuedTaskPromptDeliverySnapshot(record.workspaceId)).entriesByTaskId[taskId]?.find(
						(candidate) => candidate.queueEntryId === deliveryId,
					);
		if (!isCurrent()) return { outcome: "invalidated" };
		let accepted =
			record.activeDeliveryWasAccepted ||
			cachedResult?.nativeAcceptanceConfirmed ||
			managedEntry?.managedDelivery?.terminalDeliveryReceipt?.status === "delivered_and_submit_confirmed";
		if (managedEntry && record.terminalSubmissionTranscriptReadCursor) {
			const activity = await readNativeAgentConversationActivity({
				workspaceId: record.workspaceId,
				summary: entry.summary,
				observedAtMs: now(),
				cursor: { transport: "transcript", ...record.terminalSubmissionTranscriptReadCursor, seenEventIds: [] },
			});
			if (!isCurrent()) return { outcome: "invalidated" };
			const acceptance = activity?.events.find(
				(event) =>
					event.activityKind === "accepted_user_input" &&
					areSubmittedPromptTextsEqualForReceiptConfirmation(event.submittedPromptText, managedEntry.text, {
						agentId: entry.summary.agentId,
					}) &&
					event.observedAtMs >= managedEntry.enqueuedAt,
			);
			if (acceptance) {
				const { handle } = await beginManagedTaskPromptDelivery({
					workspaceId: record.workspaceId,
					taskId,
					workspaceTaskId: record.taskId,
					deliveryRequestId: deliveryId,
					text: managedEntry.text,
					origin: { messageType: "system_continuation", sourceLabel: "网络中断自动恢复" },
					summary: entry.summary,
				});
				await handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
				accepted = true;
			}
			if (
				accepted &&
				activity?.events.some(
					(event) =>
						["agent_output", "tool_activity", "context_compaction"].includes(event.activityKind) &&
						event.observedAtMs >
							Math.max(record.lastErrorAtMs, acceptance?.observedAtMs ?? managedEntry.enqueuedAt),
				)
			)
				return { outcome: "accepted_progressed" };
			if (activity?.cursor?.transport === "transcript") {
				const { fileIdentity, nextByteOffset, baselineAtMs } = activity.cursor;
				this.getAutomaticFailureContinuationCoordinator(taskId).markTerminalRequestMayHaveBeenSent(deliveryId, {
					fileIdentity,
					nextByteOffset,
					baselineAtMs,
				});
				await this.automaticFailureContinuationPersistence.get(taskId);
			}
		}
		const currentRecord = this.automaticFailureContinuationCoordinators.get(taskId)?.snapshot();
		if (accepted && currentRecord?.activeDeliveryObservedFailure?.reason === "connection")
			return { outcome: "accepted_failed", nativeAcceptanceConfirmed: true };
		if (
			accepted &&
			currentRecord &&
			hasCompletionReviewForSubmittedAutomaticFailureContinuation(currentRecord) &&
			!this.automaticFailureContinuationPendingInspection.has(taskId)
		)
			return { outcome: "accepted_finished" };

		if (accepted) {
			const facets = resolveSessionFacets(entry.summary);
			return facets.turnOwner === "agent" && facets.liveness === "live"
				? { outcome: "accepted_running" }
				: {
						outcome: "unconfirmed",
						nativeAcceptanceConfirmed: true,
						blockingReason: "waiting_for_accepted_turn_execution",
						requestWasInvoked: true,
					};
		}
		const receipt = managedEntry?.managedDelivery?.terminalDeliveryReceipt;
		if (
			!claudeAutomaticFailureContinuationMayStartWrite({
				activeDeliveryAttemptCounted: record.activeDeliveryAttemptCounted,
				activeDeliveryRequestMayHaveBeenSent: record.activeDeliveryRequestMayHaveBeenSent,
				hasManagedEntry: !!managedEntry,
				managedReceiptStatus: receipt?.status,
				managedReceiptReason: receipt?.reason,
			})
		)
			return {
				outcome: "unconfirmed",
				blockingReason: "checking_original_terminal_submission",
				requestWasInvoked: record.activeDeliveryAttemptCounted,
			};
		if (this.automaticFailureContinuationModalDeferral(taskId))
			return { outcome: "deferred", blockingReason: "waiting_for_user_decision" };
		if (!this.isAtInteractivePromptForReaction(entry)) {
			// 默认已停用 PTY 文本反应引擎，无扫描缓冲时回落到始终在线的全屏镜像提示符判定，
			// 避免升级前遗留的恢复记录在 waiting_for_interactive_prompt 上永久卡死。
			const mirrorReadiness = await this.resolveInteractivePromptReadiness(entry);
			if (!isCurrent()) return { outcome: "invalidated" };
			if (mirrorReadiness !== "prompt")
				return { outcome: "deferred", blockingReason: "waiting_for_interactive_prompt" };
		}
		const occupancy = await this.resolveTaskTerminalInputBoxOccupancy(taskId);
		if (!isCurrent()) return { outcome: "invalidated" };
		if (
			!occupancy ||
			occupancy.hasUncommittedInput ||
			(!occupancy.inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition &&
				occupancy.screenReadingSaysNonEmpty !== false)
		)
			return { outcome: "deferred", blockingReason: "waiting_for_confirmed_empty_terminal_composer" };
		const written = await this.writePasteSubmissionWithConfirm(
			taskId,
			active,
			buildAutomaticAgentFailureContinuationPrompt(record.reason),
			{
				automaticFailureContinuationDeliveryId: deliveryId,
				onFirstSubmitCarriageReturnWritten: () =>
					this.getAutomaticFailureContinuationCoordinator(taskId).markActiveDeliverySubmissionStarted(deliveryId),
				validateBeforeTerminalWrite: async () => {
					if (!isCurrent() || this.automaticFailureContinuationModalDeferral(taskId))
						throw new Error("自动恢复已取消、会话已替换或正在等待用户决定。");
					const coordinator = this.getAutomaticFailureContinuationCoordinator(taskId);
					let transcriptCursor = coordinator.snapshot()?.terminalSubmissionTranscriptReadCursor;
					if (!transcriptCursor && entry.summary.agentNativeConversationSessionIdentity?.transcriptPath) {
						const baseline = await readNativeAgentConversationActivity({
							workspaceId: record.workspaceId,
							summary: entry.summary,
							cursor: null,
							observedAtMs: now(),
						});
						if (baseline?.cursor?.transport !== "transcript") throw new Error("原生转录基线暂不可用。");
						const { fileIdentity, nextByteOffset, baselineAtMs } = baseline.cursor;
						transcriptCursor = { fileIdentity, nextByteOffset, baselineAtMs };
					}
					if (!isCurrent() || !coordinator.markTerminalRequestMayHaveBeenSent(deliveryId, transcriptCursor))
						throw new Error("自动恢复投递已作废。");
					await this.automaticFailureContinuationPersistence.get(taskId);
					if (!isCurrent() || this.automaticFailureContinuationModalDeferral(taskId))
						throw new Error("自动恢复在持久登记期间已取消或正在等待用户决定。");
				},
				onAutomaticFailureContinuationReceipt: (outcome) => {
					this.automaticFailureContinuationClaudeResults.set(deliveryId, {
						outcome: "unconfirmed",
						nativeAcceptanceConfirmed: outcome.status === "delivered_and_submit_confirmed",
						blockingReason: "checking_original_terminal_submission",
					});
				},
			},
		);
		return written
			? { outcome: "unconfirmed", blockingReason: "checking_original_terminal_submission", requestWasInvoked: true }
			: { outcome: "deferred", blockingReason: "terminal_submission_not_written", requestWasInvoked: false };
	}

	async restoreAutomaticFailureContinuationsAfterRuntimeRestart(): Promise<void> {
		const workspaceId = this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId;
		if (!workspaceId || this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown) return;
		let needsAnotherRead = false;
		try {
			const records = await readAutomaticAgentFailureContinuations(workspaceId, () => {
				needsAnotherRead = true;
			});
			for (const record of records) {
				// restore 也会重新发布终态记录。历史侧栏既不调度恢复，也不重写摘要和续跑记录。
				if (isHomeAgentSessionId(record.conversationSessionId) || isHomeAgentSessionId(record.taskId)) continue;
				if (this.automaticFailureContinuationCoordinators.has(record.conversationSessionId)) continue;
				const existingEntry = this.entries.get(record.conversationSessionId);
				const entry = existingEntry ?? this.ensureEntry(record.conversationSessionId);
				if (
					!existingEntry ||
					(!entry.summary.agentNativeConversationSessionIdentity &&
						entry.summary.runtimeSessionIncarnationId === record.runtimeSessionIncarnationId)
				)
					updateSummary(entry, {
						agentId: record.agentId,
						workspacePath: record.executionWorkingDirectoryPath,
						runtimeSessionIncarnationId: record.runtimeSessionIncarnationId,
						agentNativeConversationSessionIdentity: record.nativeSessionId
							? {
									sourceAgentId: record.agentId,
									nativeSessionId: record.nativeSessionId,
									transcriptPath: record.nativeTranscriptPath,
									observedAt: record.firstErrorAtMs,
								}
							: undefined,
					});
				if (
					(entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null) !==
					record.nativeSessionId
				)
					continue;
				updateSummary(entry, { automaticAgentFailureContinuation: record });
				this.getAutomaticFailureContinuationCoordinator(record.conversationSessionId).restore(record);
			}
		} catch (error) {
			needsAnotherRead = true;
			logTuiFreezeWarning(`恢复意图暂时不可读，将自动重验 workspaceId=${workspaceId} reason=${String(error)}`);
		}
		if (this.automaticFailureContinuationRestoreRetryTimer)
			clearTimeout(this.automaticFailureContinuationRestoreRetryTimer);
		this.automaticFailureContinuationRestoreRetryTimer = null;
		if (needsAnotherRead && !this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown) {
			const delay = Math.min(
				5_000 * 2 ** Math.min(this.automaticFailureContinuationRestoreFailureCount++, 4),
				60_000,
			);
			this.automaticFailureContinuationRestoreRetryTimer = setTimeout(() => {
				this.automaticFailureContinuationRestoreRetryTimer = null;
				void this.restoreAutomaticFailureContinuationsAfterRuntimeRestart();
			}, delay);
			this.automaticFailureContinuationRestoreRetryTimer.unref?.();
		} else this.automaticFailureContinuationRestoreFailureCount = 0;
	}

	async flushAutomaticFailureContinuationPersistence(taskIds?: readonly string[]): Promise<void> {
		await Promise.all(
			taskIds
				? taskIds.map((taskId) => this.automaticFailureContinuationPersistence.get(taskId))
				: this.automaticFailureContinuationPersistence.values(),
		);
	}

	reconcileAutomaticFailureContinuationSettings(connectionEnabled: boolean, capacityEnabled: boolean): void {
		this.automaticFailureContinuationConfiguredSettings = { connectionEnabled, capacityEnabled };
		for (const coordinator of this.automaticFailureContinuationCoordinators.values()) {
			const record = coordinator.snapshot();
			if (record && !(record.reason === "connection" ? connectionEnabled : capacityEnabled))
				coordinator.cancel("automatic_recovery_setting_disabled");
		}
	}

	reconcileHistoricalAutomaticFailureContinuationDelivery(
		taskId: string,
		deliveryId: string,
		requestWasInvoked: boolean,
		acceptanceConfirmed: boolean,
	): void {
		const coordinator = this.automaticFailureContinuationCoordinators.get(taskId);
		const record = coordinator?.snapshot();
		if (!record || record.activeDeliveryId !== deliveryId) return;
		// 账本补证只补历史计数，不重新取得发送资格，也不制造执行或交棒。
		if (requestWasInvoked) coordinator?.recordNativeRequestInvoked(deliveryId, record.reason);
		if (acceptanceConfirmed) coordinator?.recordNativeAcceptanceConfirmed(deliveryId);
	}

	async actOnAutomaticFailureContinuation(
		taskId: string,
		episodeId: string,
		action: "retry_now" | "cancel",
	): Promise<boolean> {
		assertNotHomeAgentSession(taskId);
		const coordinator = this.automaticFailureContinuationCoordinators.get(taskId);
		if (!coordinator || coordinator.snapshot()?.episodeId !== episodeId) return false;
		if (action === "cancel") coordinator.cancel("user_stopped");
		else void coordinator.attempt(true);
		await this.automaticFailureContinuationPersistence.get(taskId);
		return true;
	}

	// 是否为该任务挂载输出反应引擎：开关开启（默认开）且有 reaction 适用于该 agent。
	private settleUnconfirmedManagedArgumentStartupDelivery(entry: SessionEntry): void {
		const startup = this.managedArgumentStartupDeliveryByTaskId.get(entry.summary.taskId);
		if (!startup || startup.runtimeSessionIncarnationId !== entry.summary.runtimeSessionIncarnationId) return;
		this.managedArgumentStartupDeliveryByTaskId.delete(entry.summary.taskId);
		settleManagedTaskPromptDeliveryWithoutBlocking(startup.handle, {
			status: "delivery_failed",
			reason: "submit_confirmation_budget_exhausted",
		});
	}

	private resolveOutputReactionEngine(request: StartTaskSessionRequest): OutputReactionEngine | null {
		if (
			request.autoContinueOnConnectionDropEnabled === false &&
			(request.agentId !== "codex" || request.codexModelCapacityErrorAutoContinuationEnabled === false)
		) {
			return null;
		}
		const engine = getDefaultOutputReactionEngine();
		return engine.isActiveFor(request.agentId) ? engine : null;
	}

	private buildOutputReactionContext(entry: SessionEntry, chunkText: string): OutputReactionContext | null {
		const active = entry.active;
		if (!active) {
			return null;
		}
		const agentId = entry.summary.agentId;
		if (agentId === null) {
			return null;
		}
		return {
			agentId,
			now: now(),
			chunkText,
			scanText: active.outputReactionScanBuffer ?? "",
		};
	}

	// 把一段 decoded 输出文本并入该会话的重分析攒批。窗口首字节起 OUTPUT_ANALYSIS_BATCH_WINDOW_MS
	// 后由定时器统一 flush；累计达 MAX_PENDING_OUTPUT_ANALYSIS_CHARS 立即 flush（封顶内存与检测延迟）。
	// 窗口常量 ≤0 时同步 flush＝逐 chunk 旧语义（紧急逃生阀）。
	private appendPendingOutputAnalysisText(taskId: string, entry: SessionEntry, decodedChunk: string): void {
		const active = entry.active;
		if (!active) {
			return;
		}
		if (entry.summary.agentId === "codex") {
			const turnIdentity = buildCodexModelCapacityErrorDetectionTurnIdentity(
				entry.summary,
				active.suppressSubstantiveOutputUntilContinues,
				this.codexModelCapacityErrorAcceptedTurnEventIdByActiveProcess.get(active) ?? null,
			);
			if (
				active.pendingOutputAnalysisText.length > 0 &&
				this.codexOutputAnalysisTurnIdentityByActiveProcess.get(active) !== turnIdentity
			) {
				this.flushPendingOutputAnalysis(taskId);
			}
			this.codexOutputAnalysisTurnIdentityByActiveProcess.set(active, turnIdentity);
		}
		active.pendingOutputAnalysisText += decodedChunk;
		if (
			OUTPUT_ANALYSIS_BATCH_WINDOW_MS <= 0 ||
			active.pendingOutputAnalysisText.length >= MAX_PENDING_OUTPUT_ANALYSIS_CHARS
		) {
			discardPendingOutputAnalysisTimerOnly(active);
			this.flushPendingOutputAnalysis(taskId);
			return;
		}
		if (active.outputAnalysisFlushTimer !== null) {
			return;
		}
		active.outputAnalysisFlushTimer = setTimeout(() => {
			active.outputAnalysisFlushTimer = null;
			// 会话在窗口内被替换 / 停止：pending 文本属于旧 active，绝不把旧会话的输出分析
			// 套在新会话状态上（teardown 已 discard，此处按 active 身份再兜底一层）。
			if (this.entries.get(taskId)?.active !== active) {
				return;
			}
			this.flushPendingOutputAnalysis(taskId);
		}, OUTPUT_ANALYSIS_BATCH_WINDOW_MS);
	}

	// 攒批重分析统一执行点：单次 strip 共享给实质输出检测与 output-reaction 扫描，随后跑
	// adapter 输出转移检测。agent 回合与 suppress guard 都按 flush 时刻评估——窗口 ≤50ms，
	// 与「PTY 输出先于 hook 落地」的既有竞态同量级，且由 facet 门控 / standDown 边兜底。
	private flushPendingOutputAnalysis(taskId: string): void {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) {
			return;
		}
		const batchText = active.pendingOutputAnalysisText;
		active.pendingOutputAnalysisText = "";
		if (batchText.length === 0) {
			return;
		}

		// lastSubstantiveOutputAt 仅在「agent 回合且本批带来新实质内容」时推进——Validation 列
		// 自动打回判据读它，从而 spinner 空转不再误判为「仍在产出」。
		// 门控 ①② 决定「本批是否算 agent 产出」（依次短路，越靠前越省）：① agent 回合；
		// ② guard 未武装（re-spawn 重播期整段跳过，连分类器都不跑、也不留尾巴）。
		// 门控 ③ 是节流，它只决定「现在判还是待会儿一起判」，**不**决定「判不判」：落在空档里的攒批
		// 挂进有上限的待分析尾巴并排定窗口末尾补分析，故真实内容绝不会因节流而被永久丢弃。
		const inAgentTurn = entry.summary.agentId !== null && resolveSessionFacets(entry.summary).turnOwner === "agent";
		const flushedAt = now();
		const batchCarriesAgentOutput = inAgentTurn && !active.suppressSubstantiveOutputUntilContinues;
		const throttleWindowElapsed =
			active.lastSubstantiveOutputAnalysisAt === null ||
			flushedAt - active.lastSubstantiveOutputAnalysisAt >= SUBSTANTIVE_OUTPUT_ANALYSIS_THROTTLE_MS;
		const shouldAnalyzeSubstance = batchCarriesAgentOutput && throttleWindowElapsed;
		const needsReactionScan = active.outputReactionEngine !== null;
		// strip 是本 flush 最贵的单项：仅在真有消费者时才做。节流空档 / guard 武装期且未挂 reaction 引擎
		// 的攒批直接跳过 strip（空档里只做常数级字符串拼接），这正是节流的主要收益来源。
		const strippedBatchText = shouldAnalyzeSubstance || needsReactionScan ? stripAnsiAndControl(batchText) : "";
		if (shouldAnalyzeSubstance) {
			this.analyzeSubstantiveOutput(entry, active, strippedBatchText, flushedAt);
		} else if (batchCarriesAgentOutput) {
			this.deferSubstantiveOutputAnalysisUntilThrottleWindowEnds(taskId, active, batchText, flushedAt);
		}

		if (entry.summary.agentId === "codex") {
			const turnIdentity = buildCodexModelCapacityErrorDetectionTurnIdentity(
				entry.summary,
				active.suppressSubstantiveOutputUntilContinues,
				this.codexModelCapacityErrorAcceptedTurnEventIdByActiveProcess.get(active) ?? null,
			);
			if (!turnIdentity || this.codexOutputAnalysisTurnIdentityByActiveProcess.get(active) !== turnIdentity) {
				this.codexModelCapacityErrorDetectorByActiveProcess.delete(active);
			} else {
				let detector = this.codexModelCapacityErrorDetectorByActiveProcess.get(active);
				if (!detector) {
					detector = createCodexModelCapacityErrorDetector();
					this.codexModelCapacityErrorDetectorByActiveProcess.set(active, detector);
				}
				if (detector(batchText, turnIdentity)) void this.handleCodexModelCapacityError(entry, active, turnIdentity);
			}
		}

		const adapterEvent = active.detectOutputTransition?.(batchText, entry.summary) ?? null;
		if (adapterEvent && adapterEvent.type !== "agent.prompt-ready" && adapterEvent.type !== "hook.to_in_progress") {
			const summary = this.applySessionEvent(entry, adapterEvent);
			for (const taskListener of entry.listeners.values()) taskListener.onState?.(cloneSummary(summary));
			this.emitSummary(summary);
		}

		if (active.outputReactionEngine !== null) {
			this.processOutputReactionChunk(taskId, entry, strippedBatchText);
		}
	}

	private async handleCodexModelCapacityError(
		entry: SessionEntry,
		active: ActiveProcessState,
		turnIdentity: string,
	): Promise<void> {
		const existingInspection = this.codexModelCapacityErrorInspectionInFlightByActiveProcess.get(active);
		if (existingInspection?.turnIdentity === turnIdentity) {
			existingInspection.reinspectionRequested = true;
			return;
		}
		const inspection = { turnIdentity, reinspectionRequested: false };
		this.codexModelCapacityErrorInspectionInFlightByActiveProcess.set(active, inspection);
		const before = cloneSummary(entry.summary);
		const capacityErrorDetectedAtMs = now();
		try {
			let observation: CodexNativeAgentTurnExecutionObservation | null = null;
			try {
				// 共享在途查询可能早于本次错误；只补读一次，不把旧完成态当作当前回合的状态。
				for (
					let nativeExecutionReadAttemptIndex = 0;
					nativeExecutionReadAttemptIndex < 2;
					nativeExecutionReadAttemptIndex++
				) {
					const nativeExecutionReadSummary = cloneSummary(entry.summary);
					observation = await readCodexNativeAgentTurnExecution({
						workspaceId: nativeExecutionReadSummary.codexNativeSessionControlEndpoint?.workspaceId ?? "",
						summary: nativeExecutionReadSummary,
						observedAtMs: now(),
						signal: this.nativeExecutionReadAbortController.signal,
					});
					// 首次身份补证后再读一次，让新获得的原生运行态仍能否决旧错误重绘。
					if (
						!nativeExecutionReadSummary.agentNativeConversationSessionIdentity &&
						entry.summary.agentNativeConversationSessionIdentity
					)
						continue;
					if (!observation || observation.observedAtMs >= capacityErrorDetectedAtMs) break;
				}
			} catch {
				observation = null;
				// 控制端点不可用时，完整且属于当前回合的终端错误横幅是替代证据。
			}
			if (
				this.entries.get(before.taskId) !== entry ||
				entry.active !== active ||
				buildCodexNativeAgentTurnExecutionIdentity({
					...before,
					agentNativeConversationSessionIdentity:
						before.agentNativeConversationSessionIdentity ?? entry.summary.agentNativeConversationSessionIdentity,
				}) !== buildCodexNativeAgentTurnExecutionIdentity(entry.summary) ||
				buildCodexModelCapacityErrorDetectionTurnIdentity(
					entry.summary,
					active.suppressSubstantiveOutputUntilContinues,
					this.codexModelCapacityErrorAcceptedTurnEventIdByActiveProcess.get(active) ?? null,
				) !== turnIdentity ||
				(observation &&
					observation.observedAtMs >= capacityErrorDetectedAtMs &&
					isCurrentCodexNativeAgentTurnExecutionObservation(entry.summary, entry.summary, observation) &&
					(observation.executionStatus === "running" || observation.executionStatus === "waiting_for_user"))
			)
				return;
			if (
				await this.beginAutomaticFailureContinuation(
					before.taskId,
					"model_capacity",
					observation?.nativeTurnId ?? null,
				)
			)
				return;
			this.endActiveOutputReactionEpisode(entry, before.taskId);
			clearOutputReactionTimer(active);
			this.applyConnectionRetryState(before.taskId, null);
			const summary = this.applySessionEvent(entry, { type: "hook.to_review", reviewReason: "error" });
			for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(summary));
			this.emitSummary(summary);
		} catch (error) {
			logTuiFreezeError(`Codex 容量错误交棒失败 taskId=${before.taskId}：${String(error)}`);
		} finally {
			if (this.codexModelCapacityErrorInspectionInFlightByActiveProcess.get(active) === inspection) {
				this.codexModelCapacityErrorInspectionInFlightByActiveProcess.delete(active);
				if (
					inspection.reinspectionRequested &&
					this.entries.get(before.taskId) === entry &&
					entry.active === active &&
					buildCodexModelCapacityErrorDetectionTurnIdentity(
						entry.summary,
						active.suppressSubstantiveOutputUntilContinues,
						this.codexModelCapacityErrorAcceptedTurnEventIdByActiveProcess.get(active) ?? null,
					) === turnIdentity
				)
					void this.handleCodexModelCapacityError(entry, active, turnIdentity);
			}
		}
	}

	private cancelRequestedTaskSessionResumeWaitingForNativeConversationIdentity(entry: SessionEntry): void {
		const recovery = entry.summary.taskConversationSessionNativeIdentityRecovery;
		if (recovery?.resumeRequestedAtMs == null) return;
		this.emitSummary(
			updateSummary(entry, {
				taskConversationSessionNativeIdentityRecovery: { ...recovery, resumeRequestedAtMs: null },
				warningMessage: null,
			}),
		);
	}

	// 实质输出分类器的唯一执行点（节流的 leading 边＝新攒批，trailing 边＝窗口末尾补分析，都走这里）。
	// 把节流空档里攒下的待分析尾巴与本批合并判定，命中即推进 lastSubstantiveOutputAt，
	// 并把节流计时器重置到本次分析时刻。
	private analyzeSubstantiveOutput(
		entry: SessionEntry,
		active: ActiveProcessState,
		strippedBatchText: string,
		analyzedAt: number,
	): void {
		const deferredText = active.deferredSubstantiveOutputAnalysisText;
		discardDeferredSubstantiveOutputAnalysis(active);
		active.lastSubstantiveOutputAnalysisAt = analyzedAt;
		// 尾巴与本批各自 strip 后拼接，而非把尾巴混进本批一起 strip：本批的 strip 结果要共享给
		// output-reaction 扫描，而尾巴的原文早已作为它自己的攒批喂过那条扫描，重喂会污染其滚动缓冲。
		// 尾巴的边界正是既有的攒批边界，故分段 strip 与逐批 strip 的行切分完全一致。
		const analyzedText =
			deferredText.length > 0 ? stripAnsiAndControl(deferredText) + strippedBatchText : strippedBatchText;
		if (!detectFreshSubstantiveAgentOutputFromStripped(active.agentOutputSubstanceMemory, analyzedText)) {
			return;
		}
		// TUI 新内容不再证明会话推进。Cursor 缺原生请求遥测时，仅保留明确标注的缓存估计。
		if (entry.summary.agentId === "cursor") {
			updateSummary(entry, {
				lastAgentConversationPromptCacheReferenceObservation: {
					observedAtMs: entry.summary.lastOutputAt ?? analyzedAt,
					evidenceKind: "cursor_agent_output_cache_reference_estimate",
				},
			});
		}
	}

	// 节流空档内的攒批：不跑分类器，只把原始文本挂进有上限的待分析尾巴，并排定「窗口末尾补分析」。
	// 这条 trailing 边是本设计的承重件——回合最后一段落在空档里的真实回复之后不会再有任何输出触发
	// flush，没有它就永远无人分析（曾经的丢弃语义正是这个 bug）。
	private deferSubstantiveOutputAnalysisUntilThrottleWindowEnds(
		taskId: string,
		active: ActiveProcessState,
		batchText: string,
		deferredAt: number,
	): void {
		const appendedText = active.deferredSubstantiveOutputAnalysisText + batchText;
		active.deferredSubstantiveOutputAnalysisText =
			appendedText.length > MAX_DEFERRED_SUBSTANTIVE_OUTPUT_ANALYSIS_CHARS
				? appendedText.slice(-MAX_DEFERRED_SUBSTANTIVE_OUTPUT_ANALYSIS_CHARS)
				: appendedText;
		if (active.deferredSubstantiveOutputAnalysisTimer !== null) {
			return;
		}
		const lastAnalyzedAt = active.lastSubstantiveOutputAnalysisAt ?? deferredAt;
		const remainingThrottleMs = Math.max(0, lastAnalyzedAt + SUBSTANTIVE_OUTPUT_ANALYSIS_THROTTLE_MS - deferredAt);
		active.deferredSubstantiveOutputAnalysisTimer = setTimeout(() => {
			active.deferredSubstantiveOutputAnalysisTimer = null;
			const currentEntry = this.entries.get(taskId);
			// 会话在窗口内被替换 / 停止：尾巴属于旧 active，绝不把旧会话的分析套在新会话状态上
			//（teardown 已 discard，此处按 active 身份再兜底一层，与攒批 flush 定时器同构）。
			if (!currentEntry || currentEntry.active !== active) {
				return;
			}
			// 刻意**不**复查「是否仍在 agent 回合」：入队时已确认这段文本是 agent 产出，而回合最后一段
			// 真实回复恰恰常在 turnOwner 翻回 user 之后才轮到补分析——复查会把要修的 bug 原样修回来。
			this.analyzeSubstantiveOutput(currentEntry, active, "", now());
		}, remainingThrottleMs);
	}

	// 每个新 chunk：维护滚动扫描缓冲并驱动引擎。入参已由调用方 stripAnsiAndControl
	// （保留换行）——strip 一次、与实质输出检测共享,不在此重复 strip。
	private processOutputReactionChunk(taskId: string, entry: SessionEntry, strippedChunkText: string): void {
		const active = entry.active;
		if (!active || active.outputReactionEngine === null || active.outputReactionSession === null) {
			return;
		}
		const previousBuffer = active.outputReactionScanBuffer ?? "";
		let nextBuffer = previousBuffer + strippedChunkText;
		if (nextBuffer.length > MAX_OUTPUT_REACTION_SCAN_BUFFER_CHARS) {
			nextBuffer = nextBuffer.slice(-MAX_OUTPUT_REACTION_SCAN_BUFFER_CHARS);
		}
		active.outputReactionScanBuffer = nextBuffer;

		const ctx = this.buildOutputReactionContext(entry, strippedChunkText);
		if (ctx === null) {
			return;
		}
		active.outputReactionEngine.onOutput(ctx, active.outputReactionSession, this.buildOutputReactionActions(taskId));
	}

	// 退避 / 兜底定时器触发：让引擎尝试注入续跑（或判定已恢复）。
	private runOutputReactionAttempt(taskId: string): void {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active || active.outputReactionEngine === null || active.outputReactionSession === null) {
			return;
		}
		active.outputReactionAttemptTimer = null;
		const ctx = this.buildOutputReactionContext(entry, "");
		if (ctx === null) {
			return;
		}
		active.outputReactionEngine.onAttempt(ctx, active.outputReactionSession, this.buildOutputReactionActions(taskId));
	}

	// 判断当前输出是否停在可注入的交互提示符（按 agent 选预测函数）。
	private isAtInteractivePromptForReaction(entry: SessionEntry): boolean {
		const active = entry.active;
		if (!active || active.outputReactionScanBuffer === null) {
			return false;
		}
		const scan = active.outputReactionScanBuffer;
		if (entry.summary.agentId === "codex") {
			return hasCodexInteractivePrompt(scan);
		}
		if (entry.summary.agentId === "claude") {
			return hasClaudeInteractivePrompt(scan);
		}
		if (entry.summary.agentId === "kimi") {
			return hasKimiInteractivePrompt(scan);
		}
		return false;
	}

	// 构造注入 / 调度 / 状态更新等副作用入口，交给 reaction 调用。
	private buildOutputReactionActions(taskId: string): OutputReactionActions {
		return {
			// 已停用基于 PTY 原始输出正则的故障触发（见 output-reactions/index.ts）；原生 Codex 故障由结构化控制面直接触发。
			onAutomaticFailureDetected: () => {},
			submitContinuationReference: () => {
				return (
					this.automaticFailureContinuationCoordinators
						.get(taskId)
						?.attempt(true)
						.then(() => ({ outcome: "deferred_before_terminal_write" as const })) ?? {
						outcome: "target_invalidated",
					}
				);
			},
			schedule: (delayMs: number) => {
				const active = this.entries.get(taskId)?.active;
				if (!active) {
					return;
				}
				clearOutputReactionTimer(active);
				const timer = setTimeout(
					() => {
						this.runOutputReactionAttempt(taskId);
					},
					Math.max(0, Math.floor(delayMs)),
				);
				timer.unref?.();
				active.outputReactionAttemptTimer = timer;
			},
			clearScheduledAttempts: () => {
				const active = this.entries.get(taskId)?.active;
				if (active) {
					clearOutputReactionTimer(active);
				}
			},
			setConnectionRetryState: (patch: RuntimeTaskConnectionRetry) => {
				this.applyConnectionRetryState(taskId, patch);
			},
			clearConnectionRetryState: () => {
				this.applyConnectionRetryState(taskId, null);
			},
			isAtInteractivePrompt: () => {
				const entry = this.entries.get(taskId);
				return entry ? this.isAtInteractivePromptForReaction(entry) : false;
			},
			canInjectNow: () => {
				const active = this.entries.get(taskId)?.active;
				if (!active) {
					return false;
				}
				return this.canInjectIntoTerminalNow(active);
			},
			isEffectiveAgentConversationActivityQuiet: () => {
				const entry = this.entries.get(taskId);
				// 静默判定（含「从未产出 → 视为静默」）统一走 src/core/session-activity.ts 的共享原语，
				// 默认阈值 AGENT_OUTPUT_QUIET_THRESHOLD_MS（2s）。
				return evaluateAgentOutputQuiet(
					resolveLastEffectiveAgentConversationActivityObservation(entry?.summary)?.observedAtMs ?? null,
					now(),
				);
			},
			isAgentTurnActive: () => {
				const entry = this.entries.get(taskId);
				if (!entry) {
					return false;
				}
				// parked（已派发后台工作、等自行恢复）时返回 false：parked 主 agent 是 {agent,live,null} 且空闲在
				// prompt，若仍判活跃，connection-drop 检测器会把「续跑」注入到一个正在等后台的会话里。这是
				// 自动续跑的 master gate（connection-drop-auto-continue 消费），故在此短路即足够拦住 parked 误注入；
				// canInjectNow 等下游守卫只在本判据放行后才可达，无需重复加 parked 检查（park 入口另会结束已开 episode）。
				if (isParkedAwaitingDispatchedBackgroundWork(entry.summary)) {
					return false;
				}
				if (entry.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover)
					return false;
				if (isRestorationContinuationGuardArmed(entry.summary, now())) {
					return false;
				}
				// dual-axis facet 真相源：仅 turnOwner==="agent" 才算活跃 agent 回合（与 connection-drop
				// 检测器的主门控对齐）。会话不存在 / 已翻入 user 回合（agent 提问 / 计划评审 / 权限确认）
				// 时返回 false，让检测器让位、绝不把续跑注入到等待用户的对话框里。
				return resolveSessionFacets(entry.summary).turnOwner === "agent";
			},
			log: (message: string) => {
				logTuiFreezeWarning(`${message} taskId=${taskId}`);
			},
		};
	}

	// 当前是否可向终端注入程序化输入：deferred-startup 仍待发、或用户近 OUTPUT_REACTION_USER_INPUT_SUPPRESS_MS（8s）
	// 内手敲过，都视为不可注入（避免抢在启动 prompt 之前 / 打断正在打字的用户）。
	// 现在的消费者是 output-reaction 的 canInjectNow 动作（连接中断自动续跑）与**写后确认链的补发让位**。
	// task-chat-input 投递的让路已改用读输入框的争用判据（框空即放行，见 runTaskChatInputDeliveryAttempt）：
	// 时间戳窗口分不出「刚敲完回车提交了」与「打了一半」，而那正是形态 3 要解决的问题。
	private canInjectIntoTerminalNow(active: ActiveProcessState): boolean {
		if (active.deferredStartupPromptText !== null) {
			return false;
		}
		if (active.lastUserInputAt !== null && now() - active.lastUserInputAt < OUTPUT_REACTION_USER_INPUT_SUPPRESS_MS) {
			return false;
		}
		return true;
	}

	// 把 text 作为一条「已提交的用户轮」投递进活跃 terminal agent 的输入框，在 TUI 提示符就绪时
	// （带沉降 + 有界轮询 + deadline 兜底）再真正写入 PTY 并提交。同步返回当前 summary（= 已受理投递，
	// 保持调用方的 synthetic 回执契约）；无活跃 session 时返回 null。实际 PTY 写入异步发生。
	// 专用于 后台任务消息 等程序化注入：Stop 刚结束、TUI 仍在重绘时立即写会出现「粘贴了但 CR 被吞、
	// 不发送」的间歇竞态，故必须门控到提示符就绪——与 submitConnectionDropContinuation / deferred-startup 同范式。
	// 注意：与 writeInput（人类手敲终端）不同，这里不记 lastUserInputAt，避免把程序化投递当成「用户正在打字」而自我抑制。
	// options.deferWhileUserTurn（默认 false）：后台自动注入（后台任务消息 等，请求体带 source）置 true——遇会话处于
	// 非 agent 回合（agent 正用 AskUserQuestion / 计划评审 / 权限确认等待用户）时让位、挂起延迟，直到 turnOwner 回到
	// agent 才投递（见 runTaskChatInputDeliveryAttempt）。用户发起的发送（人类聊天 / commit·openPR 按钮，无 source）
	// 保持 false，任何回合都照常送达（含 deadline 强写）——这两个本就是故意向 review 态会话发指令。
	// options.idempotencyKey / options.onDeliveryOutcome：程序化投递的诚实回执登记。传了就意味着
	// 「有人在等这条投递的真实结论」——链路上每个出口都会经 settleProgrammaticDeliveryReceipt 上报一次。
	submitTaskChatInputWhenReady(
		taskId: string,
		text: string,
		options?: {
			deferWhileUserTurn?: boolean;
			owningCommandExecutionId?: string;
			requiresCodexStartupPromptReady?: boolean;
			validateBeforeTerminalWrite?: TaskChatDeliveryWriteValidator;
			idempotencyKey?: string | null;
			allowClaudeInbox?: boolean;
			codexNativeDeliveryLedgerBinding?: CodexNativePromptDeliveryLedgerBinding;
			displayText?: string;
			onDeliveryOutcome?: TaskChatInputDeliveryOutcomeObserver;
			// 争用策略与抢占执行者，见 TaskChatInputDeliveryAttemptPlan。默认不抢占：
			// 缺省即最保守的一档，调用方必须显式把能力交进来才可能动人类的框。
			mayAutoStashAbsentHumanInputBox?: boolean;
			preemptivelyStashHumanInputBox?: ProgrammaticDeliveryPreemptiveInputBoxStashHandler;
		},
	): RuntimeTaskSessionSummary | null {
		assertNotHomeAgentSession(taskId);
		if (this.programmaticInputDeliveryEligibilityRevokedForRuntimeHandover) return null;
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) {
			return null;
		}
		if (options?.owningCommandExecutionId) {
			const park = entry.summary.awaitingDispatchedBackgroundWork;
			if (
				this.hasPendingProgrammaticTaskChatInputDelivery(taskId) ||
				(park && (park.hasUnownedBackgroundWorkWait || !park.owningCommandExecutionIds))
			)
				return null;
		}
		if (text.trim()) {
			this.automaticFailureContinuationCoordinators.get(taskId)?.cancel("new_task_message_superseded_recovery");
			this.cancelRequestedTaskSessionResumeWaitingForNativeConversationIdentity(entry);
		}
		const deferWhileUserTurn = options?.deferWhileUserTurn ?? false;
		// last-write-wins：清掉该 task 上一个未决投递的定时器，并自增代际令本次成为唯一有效投递——
		// 把已过定时器、正 await 就绪判定的在途 attempt 也一并作废（见 taskChatInputDeliveryGeneration）。
		clearTaskChatInputDeliveryTimer(active);
		this.pendingTaskChatInputDeliveryPlanByActiveProcess.delete(active);
		// 新投递取代任何上一条 paste 提交的待决确认链（其自身写入后会再起一条新的）。
		clearSubmitConfirmTimer(active);
		// 清定时器拦不住已进入异步核验的确认 tick，必须同步作废它捕获的代际。
		active.submitConfirmGeneration++;
		// 单飞槽被抢占：上一条投递从此再无人推进，必须当场给它一个诚实结论，
		// 否则它的等待者（RVF）会永远停在 pending——这正是契约里 superseded_by_later_delivery 的用途。
		settleActiveProgrammaticDelivery(active, "delivery_failed", "superseded_by_later_delivery");
		// 排队不撤销其他所属等待。没有执行身份且没有剩余 owner 时，才清除无归属等待。
		// 所属结果只在真实接受回执中按捕获的执行 ID 解除自身等待；失败和未知回执不清理。
		if (
			!options?.owningCommandExecutionId &&
			!(entry.summary.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds?.length ?? 0)
		)
			this.unparkTaskSession(taskId);
		if (options?.onDeliveryOutcome || options?.owningCommandExecutionId) {
			const rechecksClaudeInputAfterValidation =
				entry.summary.agentId === "claude" && !!options.validateBeforeTerminalWrite;
			const receipt: PendingProgrammaticDeliveryReceipt = {
				idempotencyKey: options.idempotencyKey ?? null,
				phase: "awaiting_readiness",
				promptText: text,
				displayText: options.displayText,
				outputChunkArrivalSequenceNumberAtSubmitCarriageReturn: null,
				queuedBehindActiveAgentTurn: false,
				settled: false,
				observer: (outcome) => {
					if (
						outcome.status === "delivered_and_submit_confirmed" ||
						outcome.status === "delivered_queued_behind_active_agent_turn"
					) {
						if (this.entries.get(taskId)?.active === active) {
							if (options.owningCommandExecutionId)
								this.unparkTaskSession(taskId, options.owningCommandExecutionId);
							this.invalidateCurrentWorkPhaseGoalAfterDeliveredUserPrompt(
								taskId,
								receipt.firstSubmitCarriageReturnAtEpochMs ?? now(),
							);
						}
					}
					// 写前验证通过后可能因复读争用而重排。只有本次回执知道是否仍停在首写之前。
					options.onDeliveryOutcome?.(
						rechecksClaudeInputAfterValidation &&
							receipt.phase === "awaiting_readiness" &&
							outcome.status === "delivery_failed"
							? { ...outcome, submissionMayHaveStarted: false }
							: outcome,
					);
				},
			};
			active.programmaticDeliveryReceipt = receipt;
		}
		const generation = ++active.taskChatInputDeliveryGeneration;
		const deadlineAt = now() + TASK_CHAT_INPUT_DELIVERY_DEADLINE_MS;
		const plan: TaskChatInputDeliveryAttemptPlan = {
			taskId,
			text,
			allowClaudeInbox: CLAUDE_INBOX_DELIVERY_ENABLED && options?.allowClaudeInbox === true,
			codexNativeClientUserMessageId: randomUUID(),
			codexNativeDeliveryLedgerBinding: options?.codexNativeDeliveryLedgerBinding ?? null,
			owningCommandExecutionId: options?.owningCommandExecutionId ?? null,
			deadlineAt,
			generation,
			deferWhileUserTurn,
			requiresCodexStartupPromptReady: options?.requiresCodexStartupPromptReady ?? false,
			validateBeforeTerminalWrite: options?.validateBeforeTerminalWrite ?? null,
			mayAutoStashAbsentHumanInputBox: options?.mayAutoStashAbsentHumanInputBox ?? false,
			preemptivelyStashHumanInputBox: options?.preemptivelyStashHumanInputBox ?? null,
			consecutivePreemptionDeclineCount: 0,
			lastPreemptionDeclineOutcome: null,
		};
		// 上一条投递留下的挂起可见性属于上一条投递，本次受理即作废（新投递会自己重新算一份）。
		this.publishTaskChatInputDeliveryContentionVisibility(taskId, null);
		this.pendingTaskChatInputDeliveryPlanByActiveProcess.set(active, plan);
		const timer = setTimeout(() => {
			void this.runTaskChatInputDeliveryAttempt(plan);
		}, TASK_CHAT_INPUT_DELIVERY_SETTLE_MS);
		timer.unref?.();
		active.taskChatInputDeliveryTimer = timer;
		return cloneSummary(entry.summary);
	}

	// 取消一条在途程序化投递。按 RVF 的建议复用既有代际计数（自增即令在途 attempt 在写入前自行放弃），
	// 不新建取消状态机——这样「取消」与「被更晚投递取代」走的是同一条作废路径，不会出现两套竞争语义。
	//
	// 三个返回值对应契约里的 cancel_result：
	//   cancelled_before_delivery —— 确实拦下了，文本没有进入终端。
	//   already_delivered —— 已经写进 PTY、正在等提交确认，取消晚了（真实终态稍后由确认链落定）。
	//   no_pending_delivery —— runtime 内存里没有这条在途投递（从未到达、已落定、或已被取代）。
	//
	// 竞争安全性来自「同步 + 单事件循环」：本方法全程无 await，与确认链、投递 attempt 天然序列化，
	// 不存在「既取消又送达」的中间态。
	cancelTaskChatInputDelivery(
		taskId: string,
		idempotencyKey: string,
	): "cancelled_before_delivery" | "already_delivered" | "no_pending_delivery" {
		const entry = this.entries.get(taskId);
		const active = entry?.active ?? null;
		const receipt = active?.programmaticDeliveryReceipt ?? null;
		if (!active || !receipt || receipt.idempotencyKey !== idempotencyKey) {
			return "no_pending_delivery";
		}
		if (receipt.phase !== "awaiting_readiness") {
			return "already_delivered";
		}
		clearTaskChatInputDeliveryTimer(active);
		this.pendingTaskChatInputDeliveryPlanByActiveProcess.delete(active);
		// 自增代际：正 await 就绪判定的在途 attempt 返回后会复查代际、发现已过时而放弃写入。
		active.taskChatInputDeliveryGeneration += 1;
		settleActiveProgrammaticDelivery(active, "delivery_failed", "cancelled_before_delivery");
		// 取消掉的投递不再挂在这个终端上等框，挂起可见性必须随之消失，否则 UI 会一直摆着一条
		// 「有投递在等你让路」而实际上再没有人在等。
		this.publishTaskChatInputDeliveryContentionVisibility(taskId, null);
		this.replayDeferredAntigravityPendingAskQuestionIfReady(taskId);
		return "cancelled_before_delivery";
	}

	// 这个 task 的终端上此刻是否压着一条尚未落定的程序化投递（后台任务消息 / 待答答案 / 排队 prompt）。
	//
	// 存在的唯一理由是**排队投递出队前的门控**：submitTaskChatInputWhenReady 是**单飞槽**，新投递会
	// 直接 settle 掉旧的那条（superseded_by_later_delivery）。排队 prompt 是最低优先级的那类投递——
	// 它可以等下一个 turn 边沿，而 RVF 的收敛承诺等不了。所以由排队侧读这个访问器主动避让，而不是
	// 反过来把单飞槽改成 FIFO（那要动代际语义、确认链提升时机与全部 teardown 点）。
	//
	// 三个 phase 都算「在途」：awaiting_readiness 尚未交给执行通道，另两个分别等待 PTY 提交确认
	// 或 Codex 原生接受确认；单飞槽在确认完成前均不能被排队 prompt 抢走。
	hasPendingProgrammaticTaskChatInputDelivery(taskId: string, excludingIdempotencyKey?: string): boolean {
		const active = this.entries.get(taskId)?.active;
		return (
			active !== null &&
			active !== undefined &&
			[active.programmaticDeliveryReceipt, automaticPasteSubmissionReceiptByActiveProcess.get(active)].some(
				(receipt) =>
					receipt != null &&
					!receipt.settled &&
					(!excludingIdempotencyKey || receipt.idempotencyKey !== excludingIdempotencyKey),
			)
		);
	}

	// 一次投递 attempt：就绪 ∧ 输入框空 才写 PTY；未就绪或框被人占着则隔 RECHECK_MS 再探，两条预算各自到点
	// 转终态（terminal_prompt_readiness_timeout / human_terminal_contention_timeout）。**没有任何一条路径会
	// 无条件强写**——那是形态 3 移除掉的东西。
	// plan.generation 为调度时捕获的代际；写入/重排前复查，被后续投递取代（代际不再相等）者直接放弃。
	private async runTaskChatInputDeliveryAttempt(plan: TaskChatInputDeliveryAttemptPlan): Promise<void> {
		const { taskId, text, deadlineAt, generation, deferWhileUserTurn } = plan;
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) {
			// session 已结束：放弃投递（timer 已随 teardown 清除）。回执由 teardown 侧上报——
			// 这里已经够不到那份 active，拿不到登记。
			return;
		}
		// 进入 await 前先校验代际：已被更晚的投递取代则不再触发就绪判定（避免无谓 await 后写旧文本）。
		// 结论已由抢占方在自增代际时上报（superseded_by_later_delivery），此处不重复上报。
		if (active.taskChatInputDeliveryGeneration !== generation) {
			return;
		}
		active.taskChatInputDeliveryTimer = null;
		if (this.settleProgrammaticDeliveryRefusedByTaskExecutionFence(taskId, active)) return;
		if (automaticPasteSubmissionReceiptByActiveProcess.has(active)) {
			this.scheduleTaskChatInputDeliveryRecheck(plan, active);
			return;
		}
		if (this.isCodexDraftStashBlockingProgrammaticDelivery(taskId)) {
			this.scheduleTaskChatInputDeliveryRecheck(plan, active);
			return;
		}
		const readiness = await this.resolveInteractivePromptReadiness(entry, plan.requiresCodexStartupPromptReady);
		// await 期间 session 可能已被替换/结束：复查同一 active 仍在。
		const currentEntry = this.entries.get(taskId);
		const currentActive = currentEntry?.active;
		if (!currentEntry || !currentActive || currentActive !== active) {
			// await 期间会话被替换/结束：这条投递永远到不了 PTY 了。捕获的 active 仍在手上，就地上报。
			settleActiveProgrammaticDelivery(active, "delivery_failed", "session_ended_before_delivery");
			return;
		}
		// await 期间可能有更晚的投递（submitTaskChatInputWhenReady）已自增代际：本 attempt 已过时，
		// 直接放弃——既不写旧文本也不重排，保证 last-write-wins 跨越 await 仍成立。
		if (currentActive.taskChatInputDeliveryGeneration !== generation) {
			return;
		}
		if (automaticPasteSubmissionReceiptByActiveProcess.has(currentActive)) {
			this.scheduleTaskChatInputDeliveryRecheck(plan, currentActive);
			return;
		}
		if (this.isCodexDraftStashBlockingProgrammaticDelivery(taskId)) {
			this.scheduleTaskChatInputDeliveryRecheck(plan, currentActive);
			return;
		}
		// Fix B 让位守卫：后台自动注入（deferWhileUserTurn=true）遇 agent **正在等用户拍板**（AskUserQuestion /
		// 计划评审 / 权限确认 / 兜底待输入）时，不写 PTY、不走下面的 deadline 强写，改排一次重探，直到该模态解除
		// 才真正投递。等价把 connection-drop 注入路径的让位不变量（绝不打进正等用户的对话框、以免 UserPromptSubmit
		// 把会话翻回 agent 回合）补到本路径——但仅对后台注入生效。须置于 pastDeadline 判定之前才能盖过 deadline 兜底。
		// 用户发起的发送（deferWhileUserTurn=false）不经此分支，任何回合照常送达。
		//
		// 判据用 userTurnKind ∈ 模态待答集合，**不是** turnOwner !== "agent"：后者把 `review`（agent 自然完工、
		// 输入框空闲）也算成「等用户」，而 review 恰恰是 后台任务消息 的目标态，于是每次都让位、永不投递——
		// 这是 2026-08-08 事故的第二条根因。收窄回 Fix B commit 正文原本描述的那几种模态。
		//
		// 让位有硬预算（MAX_USER_TURN_YIELD_MS）：到点转终态失败而不是继续空探。旧实现无上限，
		// 是事故的第三条根因。语义仍是「延迟而非丢弃」，只是延迟现在有尽头、且尽头处会诚实报错。
		const currentUserTurnKind = resolveSessionFacets(currentEntry.summary).userTurnKind;
		if (
			deferWhileUserTurn &&
			currentUserTurnKind !== null &&
			MODAL_USER_DECISION_TURN_KINDS.has(currentUserTurnKind)
		) {
			if (now() >= deadlineAt + TASK_CHAT_INPUT_DELIVERY_MAX_USER_TURN_YIELD_MS) {
				settleActiveProgrammaticDelivery(currentActive, "delivery_failed", "agent_awaiting_user_decision_timeout");
				this.publishTaskChatInputDeliveryContentionVisibility(taskId, null);
				logTuiFreezeError(
					`[tui-freeze] task-chat-input-delivery-abandoned taskId=${taskId} ` +
						`agentId=${currentEntry.summary.agentId} reason=agent_awaiting_user_decision_timeout ` +
						`userTurnKind=${currentUserTurnKind}`,
				);
				return;
			}
			this.scheduleTaskChatInputDeliveryRecheck(plan, currentActive);
			return;
		}
		if (this.settleProgrammaticDeliveryRefusedByTaskExecutionFence(taskId, currentActive)) return;
		if (
			currentEntry.summary.agentId === "claude" &&
			!this.claudeTrustStep.has(currentActive) &&
			plan.allowClaudeInbox &&
			deferWhileUserTurn &&
			currentActive.deferredStartupPromptText === null &&
			!text.trimStart().startsWith("/") &&
			(await this.tryDeliverClaudeInbox(plan, currentEntry, currentActive))
		)
			return;
		if (
			currentEntry.summary.agentId === "codex" &&
			!plan.requiresCodexStartupPromptReady &&
			currentActive.deferredStartupPromptText === null &&
			!text.trimStart().startsWith("/") &&
			(await this.tryDeliverCodexNativePromptPreservingComposer(plan, currentEntry, currentActive))
		)
			return;
		// deferred-startup 仍待发 ⇒ 这条会话连启动 prompt 都还没送出去，绝不能插到它前面：与「尚未就绪」
		// 同等对待（旧实现把它混在 A1 让路里，语义上一直是「还不能写」而不是「在给人让路」）。
		const readyToWriteIntoInputBox =
			readiness !== null &&
			currentActive.deferredStartupPromptText === null &&
			!this.claudeTrustStep.has(currentActive);
		const pastDeadline = now() >= deadlineAt;
		if (!readyToWriteIntoInputBox && !pastDeadline) {
			// 尚未就绪且未过 deadline：隔 RECHECK_MS 再探（纯轮询，不消耗额外语义）。
			this.scheduleTaskChatInputDeliveryRecheck(plan, currentActive);
			return;
		}
		if (!readyToWriteIntoInputBox) {
			// 就绪等待预算耗尽。旧实现在这里**无条件强写**（best-effort），于是「TUI 从没就绪过」这件事
			// 永远不会成为失败，调用方拿到的回执与真实情况脱节。契约里 terminal_prompt_readiness_timeout
			// 就是为这一刻留的：结构判定命中通常只要 1–3s，等满整个 deadline 仍不就绪意味着这个终端确实
			// 不在能收消息的状态，硬写只会把文本泼进一个未知形态的界面。
			settleActiveProgrammaticDelivery(currentActive, "delivery_failed", "terminal_prompt_readiness_timeout");
			this.publishTaskChatInputDeliveryContentionVisibility(taskId, null);
			logTuiFreezeError(
				`[tui-freeze] task-chat-input-delivery-abandoned taskId=${taskId} ` +
					`agentId=${currentEntry.summary.agentId} reason=terminal_prompt_readiness_timeout`,
			);
			return;
		}
		// 让路判据：**框空即放行**，框非空才进入争用分层。
		//
		// 判据从「距上次击键不足 8 秒」换成读框，是因为时间戳窗口区分不了两件语义完全不同的事：
		// 「刚敲完回车把消息提交了」（框已空，此刻正是最该投的时机）与「打了一半停下来想」（框非空，
		// 一个字节都不能写进去）。旧判据把前者也当成让路对象，白等 8 秒；又在预算耗尽后对后者强写，
		// 把 paste 插进人类没写完的那一行。
		const isClaude = currentEntry.summary.agentId === "claude";
		const humanInputAtRead = this.humanTerminalInputMutationSequenceNumbersByActiveProcess.get(currentActive);
		const contention = await this.resolveProgrammaticDeliveryInputBoxContentionForTask(taskId, currentActive);
		// 读框要排进镜像 operationQueue，这段 await 同样跨宏任务：与上面的就绪判定 await 一样复查会话与代际。
		const entryAfterContentionRead = this.entries.get(taskId);
		const activeAfterContentionRead = entryAfterContentionRead?.active;
		if (!entryAfterContentionRead || !activeAfterContentionRead || activeAfterContentionRead !== currentActive) {
			// 只结算这条投递自己的回执，**不碰**挂起可见性：清空 helper 按 taskId 查的是**当前** entry，
			// 而换代只替换 entry.active、entry 与 summary 仍是同一份。若新 incarnation 上已经有一条新投递
			// 发布了争用 sidecar，这里按 taskId 清就会把它抹掉，那条真在等框的投递从此毫无可见性——
			// 又变回「机器在等、屏幕不说」的静默挂起。属于旧 incarnation 的那份可见性无需在此补清：
			// 每一条 teardown / 换代路径（startTaskSession / onExit / stopTaskSession / forceStopTaskSession /
			// markInterruptedAndStopAll）都已在 settle 旁边配了 clearTaskChatInputDeliveryContentionVisibility(entry)。
			settleActiveProgrammaticDelivery(currentActive, "delivery_failed", "session_ended_before_delivery");
			return;
		}
		if (activeAfterContentionRead.taskChatInputDeliveryGeneration !== generation) {
			return;
		}
		if (automaticPasteSubmissionReceiptByActiveProcess.has(currentActive)) {
			this.scheduleTaskChatInputDeliveryRecheck(plan, currentActive);
			return;
		}
		if (
			(isClaude || entryAfterContentionRead.summary.agentId === "codex") &&
			contention?.verdict !== "input_box_clear_for_programmatic_delivery"
		) {
			// 缺少可信读数时只能等待。Claude 的主动程序消息在 transport 入口禁用自动暂存。
			await this.holdOrPreemptContendedTerminalInputBox(
				isClaude ? plan : { ...plan, mayAutoStashAbsentHumanInputBox: false },
				entryAfterContentionRead,
				currentActive,
				contention ?? {
					verdict: "input_box_unreadable_while_input_side_tracking_is_blind",
					unrecoverablePasteCount: 0,
				},
			);
			return;
		}
		if (contention !== null && contention.verdict !== "input_box_clear_for_programmatic_delivery") {
			await this.holdOrPreemptContendedTerminalInputBox(plan, entryAfterContentionRead, currentActive, contention);
			return;
		}
		if (
			plan.validateBeforeTerminalWrite &&
			!(await this.validateProgrammaticDeliveryImmediatelyBeforeTerminalWrite(
				taskId,
				currentActive,
				plan.validateBeforeTerminalWrite,
				() => currentActive.taskChatInputDeliveryGeneration === generation,
			))
		)
			return;
		// 外部校验可能跨磁盘 IO。再读一帧拦下直连输入，序号补上尚未回显的按键。
		const latest =
			isClaude && plan.validateBeforeTerminalWrite
				? await this.resolveProgrammaticDeliveryInputBoxContentionForTask(taskId, currentActive)
				: contention;
		if (
			this.entries.get(taskId)?.active !== currentActive ||
			currentActive.taskChatInputDeliveryGeneration !== generation
		)
			return;
		if (automaticPasteSubmissionReceiptByActiveProcess.has(currentActive)) {
			this.scheduleTaskChatInputDeliveryRecheck(plan, currentActive);
			return;
		}
		if (
			isClaude &&
			(latest?.verdict !== "input_box_clear_for_programmatic_delivery" ||
				this.humanTerminalInputMutationSequenceNumbersByActiveProcess.get(currentActive) !== humanInputAtRead)
		) {
			await this.holdOrPreemptContendedTerminalInputBox(
				plan,
				currentEntry,
				currentActive,
				latest && latest.verdict !== "input_box_clear_for_programmatic_delivery"
					? latest
					: { verdict: "input_box_unreadable_while_input_side_tracking_is_blind", unrecoverablePasteCount: 0 },
			);
			return;
		}
		this.publishTaskChatInputDeliveryContentionVisibility(taskId, null);
		// 程序化投递的是一条**已提交的用户轮**（task-chat 手动发送 / 后台任务消息），语义上等价于用户在
		// 终端里手敲提交，故与 writeInput 一样解除 resume substantive guard——此后 agent 的新产出才重新
		// 推进 lastSubstantiveOutputAt。刻意不下沉进 writePasteSubmissionWithConfirm：那个 writer 同时
		// 服务连接中断自动续跑（submitConnectionDropContinuation），自动恢复不是用户继续、绝不可解除 guard。
		clearResumeSubstantiveGuard(currentActive);
		// Codex / Cursor 没有可供 Kanban 识别真人提交的可靠 UserPromptSubmit hook，故在这个明确的程序化提交
		// 边沿解除（不解除的话守卫要挂满 30 分钟兜底，期间排队投递一直被挡）。Claude 必须把守卫保留到其
		// UserPromptSubmit hook：那条同步 hook 还要原子取出恢复期暂存的 task-notification，并作为
		// additionalContext 附到本次用户提交；在这里提前解除会漏掉它。
		if (isRestorationContinuationGuardDisarmedOnTerminalSubmissionEdge(currentEntry.summary.agentId)) {
			this.disarmRestorationContinuationGuard(taskId);
		}
		// 就绪命中 或 deadline 兜底：经写后确认闭环写 PTY（不走 writeInput，避免把程序化投递记成 lastUserInputAt
		// 而自我抑制——与 submitConnectionDropContinuation 一致）。writePasteSubmissionWithConfirm 把 paste 框架与
		// 提交 CR 分两次写（第二次以摄入证据为门）；若 CR 仍被吞掉（粘贴进框但不发送），其确认 tick 会补发裸 CR；
		// Codex 置位 awaitingCodexPromptAfterEnter 亦由其统一处理，且跟着第二次写（提交 CR）而非框架。
		// 回执推进到「已写入、等确认」。queuedBehindActiveAgentTurn 必须在**此刻**捕获：确认 tick 在
		// 2.5s 之后才跑，那时 turnOwner 早就被这次投递本身翻成 agent 了，届时再读一律是 agent，
		// 就再也分不出「排在既有回合之后」与「agent 因这条消息才开始干活」。
		if (
			this.entries.get(taskId)?.active !== currentActive ||
			currentActive.taskChatInputDeliveryGeneration !== generation
		)
			return;
		const deliveryReceipt = currentActive.programmaticDeliveryReceipt;
		if (currentEntry.summary.agentId === "codex" && plan.codexNativeDeliveryLedgerBinding) {
			const inputMutationSequence =
				this.humanTerminalInputMutationSequenceNumbersByActiveProcess.get(currentActive) ?? 0;
			const nativeIdentity = buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(
				currentEntry.summary,
			);
			const stillOwnsPtyAttempt = () =>
				this.entries.get(taskId)?.active === currentActive &&
				currentActive.taskChatInputDeliveryGeneration === generation &&
				currentActive.programmaticDeliveryReceipt === deliveryReceipt &&
				!deliveryReceipt?.settled;
			try {
				await createCodexNativePromptDeliveryJournal(
					plan.codexNativeDeliveryLedgerBinding,
				).recordTerminalPtyWriteIntent();
			} catch {
				if (stillOwnsPtyAttempt())
					settleOwnedProgrammaticDeliveryReceipt(
						currentActive,
						deliveryReceipt,
						"delivery_failed",
						"codex_native_prompt_delivery_unconfirmed",
					);
				return;
			}
			if (!stillOwnsPtyAttempt()) return;
			if (
				plan.validateBeforeTerminalWrite &&
				!(await this.validateProgrammaticDeliveryImmediatelyBeforeTerminalWrite(
					taskId,
					currentActive,
					plan.validateBeforeTerminalWrite,
					stillOwnsPtyAttempt,
					deliveryReceipt,
				))
			)
				return;
			if (!stillOwnsPtyAttempt()) return;
			const entryAfterJournalWrite = this.entries.get(taskId);
			if (
				!entryAfterJournalWrite ||
				(this.humanTerminalInputMutationSequenceNumbersByActiveProcess.get(currentActive) ?? 0) !==
					inputMutationSequence ||
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entryAfterJournalWrite.summary) !==
					nativeIdentity
			) {
				settleOwnedProgrammaticDeliveryReceipt(
					currentActive,
					deliveryReceipt,
					"delivery_failed",
					"codex_native_prompt_delivery_unconfirmed",
				);
				return;
			}
		}
		if (deliveryReceipt) {
			deliveryReceipt.phase = "awaiting_submit_confirmation";
			deliveryReceipt.queuedBehindActiveAgentTurn = resolveSessionFacets(currentEntry.summary).turnOwner === "agent";
		}
		await this.writePasteSubmissionWithConfirm(taskId, currentActive, text, {
			retainsProgrammaticDeliveryReceipt: true,
			onFirstSubmitCarriageReturnWritten: plan.validateBeforeTerminalWrite?.submitted,
			validateBeforeTerminalWrite: plan.validateBeforeTerminalWrite,
		});
		logTuiFreezeWarning(
			`[tui-freeze] task-chat-input-delivered taskId=${taskId} agentId=${currentEntry.summary.agentId} ` +
				`via=${resolveTaskChatInputDeliveryVia(readiness)} chars=${text.length}`,
		);
	}

	// 排一次 RECHECK_MS 后的投递重试（未就绪轮询 / 争用挂起 / Fix B 让位重探共用）。整份 plan 原样带走，
	// 任何一项（尤其让位标记与抢占能力）在某条重探路径上漏传，都会让语义在半途悄悄换成另一种策略。
	private scheduleTaskChatInputDeliveryRecheck(
		plan: TaskChatInputDeliveryAttemptPlan,
		active: ActiveProcessState,
	): void {
		this.pendingTaskChatInputDeliveryPlanByActiveProcess.set(active, plan);
		const timer = setTimeout(() => {
			void this.runTaskChatInputDeliveryAttempt(plan);
		}, TASK_CHAT_INPUT_DELIVERY_RECHECK_MS);
		timer.unref?.();
		active.taskChatInputDeliveryTimer = timer;
	}

	private async tryDeliverClaudeInbox(
		plan: TaskChatInputDeliveryAttemptPlan,
		entry: SessionEntry,
		active: ActiveProcessState,
	): Promise<boolean> {
		const endpoint = this.claudeInboxByProcess.get(active);
		const identity = entry.summary.agentNativeConversationSessionIdentity;
		const receipt = active.programmaticDeliveryReceipt;
		const binding = plan.codexNativeDeliveryLedgerBinding;
		const request = entry.restartRequest?.kind === "task" ? entry.restartRequest.request : null;
		// 未知权限与绕过审批模式都会有暂扣风险。保持原策略，不改用户的 crossSessionInbound。
		if (
			!endpoint ||
			!receipt ||
			!binding ||
			!request?.workspaceId ||
			!identity?.transcriptPath ||
			identity.nativeSessionId !== endpoint.nativeSessionId ||
			identity.sourceAgentId !== "claude" ||
			(request.taskAgentPermissionMode !== "ask_for_every_tool_use" &&
				request.taskAgentPermissionMode !== "auto_approve_file_edits_only") ||
			plan.owningCommandExecutionId ||
			entry.summary.awaitingDispatchedBackgroundWork ||
			entry.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover
		)
			return false;
		const isCurrent = () =>
			this.entries.get(plan.taskId)?.active === active &&
			active.programmaticDeliveryReceipt === receipt &&
			active.taskChatInputDeliveryGeneration === plan.generation &&
			this.claudeInboxByProcess.get(active) === endpoint &&
			entry.summary.runtimeSessionIncarnationId === endpoint.inbox.incarnation &&
			entry.summary.pid === endpoint.inbox.pid &&
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId === identity.nativeSessionId &&
			entry.summary.agentNativeConversationSessionIdentity.transcriptPath === identity.transcriptPath;
		const result = await deliverClaudeInboxMessage({
			onAccepted: (eventId) => {
				receipt.nativeInputAcceptance = { eventId, nativeSessionId: endpoint.nativeSessionId };
			},
			binding,
			inbox: endpoint.inbox,
			taskId: plan.taskId,
			nativeSessionId: identity.nativeSessionId,
			transcriptPath: identity.transcriptPath,
			text: plan.text,
			isCurrent,
			validate: async () => {
				if (
					plan.validateBeforeTerminalWrite &&
					!(await this.validateProgrammaticDeliveryImmediatelyBeforeTerminalWrite(
						plan.taskId,
						active,
						plan.validateBeforeTerminalWrite,
						isCurrent,
					))
				)
					return false;
				const kind = resolveSessionFacets(entry.summary).userTurnKind;
				return (
					!this.programmaticInputDeliveryEligibilityRevokedForRuntimeHandover &&
					!this.resolveTaskExecutionFenceOfSession(plan.taskId) &&
					(!kind || !MODAL_USER_DECISION_TURN_KINDS.has(kind)) &&
					!entry.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover &&
					!entry.summary.awaitingDispatchedBackgroundWork
				);
			},
			onWrite: () => {
				receipt.phase = "awaiting_claude_inbox_confirmation";
			},
		});
		if (active.programmaticDeliveryReceipt !== receipt) return true;
		if (result === "unavailable" && isCurrent()) return false;
		if (result === "accepted" || result === "queued") {
			settleOwnedProgrammaticDeliveryReceipt(
				active,
				receipt,
				result === "queued" ? "delivered_queued_behind_active_agent_turn" : "delivered_and_submit_confirmed",
				null,
			);
		} else {
			settleOwnedProgrammaticDeliveryReceipt(
				active,
				receipt,
				"delivery_failed",
				result === "cancelled" ? "cancelled_before_delivery" : "submit_confirmation_budget_exhausted",
				undefined,
				result === "cancelled"
					? "Claude 收件前资格已变更。"
					: "Claude 原生收件未获接受证据，可能被暂扣，请勿重发。",
			);
		}
		this.publishTaskChatInputDeliveryContentionVisibility(plan.taskId, null);
		return true;
	}

	private async tryDeliverCodexNativePromptPreservingComposer(
		plan: TaskChatInputDeliveryAttemptPlan,
		entry: SessionEntry,
		active: ActiveProcessState,
	): Promise<boolean> {
		const occupancy = await this.resolveTaskTerminalInputBoxOccupancy(plan.taskId);
		const isCurrent = () =>
			this.entries.get(plan.taskId)?.active === active && active.taskChatInputDeliveryGeneration === plan.generation;
		if (!isCurrent()) return true;
		const humanIsPresent =
			active.lastUserInputAt !== null && now() - active.lastUserInputAt < HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS;
		if (humanIsPresent && occupancy?.screenReadingSaysNonEmpty !== false && occupancy?.hasUncommittedInput) {
			await this.holdOrPreemptContendedTerminalInputBox(
				{ ...plan, mayAutoStashAbsentHumanInputBox: false },
				entry,
				active,
				{ verdict: "human_uncommitted_input_present", unrecoverablePasteCount: occupancy.unrecoverablePasteCount },
			);
			return true;
		}
		const workspaceId = entry.restartRequest?.kind === "task" ? entry.restartRequest.request.workspaceId : null;
		if (!workspaceId) return false;
		const capturedSummary = cloneSummary(entry.summary);
		const capturedNativeIdentity =
			buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(capturedSummary);
		const bindingStillMatches = () => {
			const currentEntry = this.entries.get(plan.taskId);
			return (
				isCurrent() &&
				currentEntry !== undefined &&
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(currentEntry.summary) ===
					capturedNativeIdentity
			);
		};
		const capturedHumanInputAt = active.lastUserInputAt;
		const receipt = active.programmaticDeliveryReceipt;
		const ownedResultWriteValidator = plan.owningCommandExecutionId ? plan.validateBeforeTerminalWrite : null;
		// 持有投递互斥的请求应在原生意图落盘后再复核一次。不能当作后台命令结果改变消息语义。
		const trialValidator = plan.validateBeforeTerminalWrite?.trial ? plan.validateBeforeTerminalWrite : null;
		const trialFirstWrite = trialValidator && receipt?.phase === "awaiting_readiness";
		const previousSubmitAt = receipt?.firstSubmitCarriageReturnAtEpochMs;
		const nativeWriteValidator = ownedResultWriteValidator ?? trialValidator;
		let releaseTrial = trialValidator?.submitted;
		const releaseTrialLock = () => {
			releaseTrial?.();
			releaseTrial = undefined;
		};
		let handoffAtRequest: number | null | undefined;
		const composerStillAllowsSubmission = () =>
			active.lastUserInputAt === capturedHumanInputAt &&
			!this.isCodexDraftStashBlockingProgrammaticDelivery(plan.taskId) &&
			!this.resolveTaskExecutionFenceOfSession(plan.taskId);
		let ownedResultWriteRejection: string | undefined;
		const sender =
			this.terminalSessionManagerOptions.deliverCodexNativePromptWithoutChangingComposer ??
			deliverCodexNativePromptWithoutChangingComposer;
		const result = await sender({
			summary: capturedSummary,
			workspaceId,
			text: plan.text,
			clientUserMessageId: plan.codexNativeClientUserMessageId,
			...(ownedResultWriteValidator ? { ownedCommandResult: true } : {}),
			...(plan.codexNativeDeliveryLedgerBinding
				? { deliveryJournal: createCodexNativePromptDeliveryJournal(plan.codexNativeDeliveryLedgerBinding) }
				: { clientUserMessageIdIsFresh: true }),
			isCurrent: bindingStillMatches,
			beforeSubmit: async () => {
				// 尚未提交的原生注入让暂存先完成；不得因这段短暂互斥把待发消息结算成失败。
				while (
					bindingStillMatches() &&
					this.isCodexDraftStashBlockingProgrammaticDelivery(plan.taskId) &&
					now() < plan.deadlineAt
				)
					await new Promise<void>((resolve) => setTimeout(resolve, 50));
				if (!bindingStillMatches() || !composerStillAllowsSubmission()) return false;
				if (
					!ownedResultWriteValidator &&
					plan.validateBeforeTerminalWrite &&
					!(await this.validateProgrammaticDeliveryImmediatelyBeforeTerminalWrite(
						plan.taskId,
						active,
						plan.validateBeforeTerminalWrite,
						bindingStillMatches,
					))
				)
					return false;
				return bindingStillMatches() && composerStillAllowsSubmission();
			},
			...(nativeWriteValidator
				? {
						validateImmediatelyBeforeNativeTurnStartRequest: async () => {
							if (!bindingStillMatches() || !composerStillAllowsSubmission()) return false;
							try {
								await nativeWriteValidator("before_first_transport_write");
								return true;
							} catch (error) {
								ownedResultWriteRejection = error instanceof Error ? error.message : String(error);
								return false;
							}
						},
						mayInvokeNativeTurnStartRequest: () => {
							if (!composerStillAllowsSubmission()) return false;
							// 预检期间上一轮也可能交棒，只比较实际发出请求后的变化。
							handoffAtRequest = entry.summary.lastAgentConversationUserHandoffObservation?.observedAtMs ?? null;
							return true;
						},
					}
				: {}),
			onRequestInvoked: trialValidator ? releaseTrialLock : undefined,
			onRequestNotInvoked: trialFirstWrite
				? () => {
						// 用户输入或草稿暂存可以在写前意图落盘后到来。只有原生端已确认撤回才恢复首写校验。
						if (
							!bindingStillMatches() ||
							active.programmaticDeliveryReceipt !== receipt ||
							receipt.phase !== "awaiting_codex_native_acceptance_confirmation"
						)
							return;
						receipt.phase = "awaiting_readiness";
						receipt.firstSubmitCarriageReturnAtEpochMs = previousSubmitAt;
					}
				: undefined,
			onRequestAttempted: async (_observation) => {
				if (!trialValidator) plan.validateBeforeTerminalWrite?.submitted?.();
				if (!bindingStillMatches()) return;
				if (receipt) {
					receipt.phase = "awaiting_codex_native_acceptance_confirmation";
					receipt.firstSubmitCarriageReturnAtEpochMs = now();
				}
				this.publishTaskChatInputDeliveryContentionVisibility(plan.taskId, null);
			},
		}).finally(releaseTrialLock);
		if (!isCurrent() || active.programmaticDeliveryReceipt !== receipt) return true;
		if (!bindingStillMatches()) {
			settleActiveProgrammaticDelivery(active, "delivery_failed", "codex_native_prompt_delivery_unconfirmed");
			this.publishTaskChatInputDeliveryContentionVisibility(plan.taskId, null);
			return true;
		}
		if (result.status === "unavailable") return false;
		if (result.status === "cancelled" && ownedResultWriteRejection !== undefined) {
			settleActiveProgrammaticDelivery(
				active,
				"delivery_failed",
				"cancelled_before_delivery",
				undefined,
				ownedResultWriteRejection,
			);
			this.publishTaskChatInputDeliveryContentionVisibility(plan.taskId, null);
			return true;
		}
		if (result.status === "tool_output_confirmed" && ownedResultWriteValidator) {
			// 独立工具结果不触发 UserPromptSubmit。本次新发被接受即已续跑，快速完成也解除守卫。
			// 是否仍在运行单独判断。其他执行的等待由回执按执行 ID 保留。
			const facets = resolveSessionFacets(entry.summary);
			if (
				handoffAtRequest !== undefined &&
				receipt?.phase === "awaiting_codex_native_acceptance_confirmation" &&
				bindingStillMatches() &&
				facets.liveness === "live"
			) {
				clearResumeSubstantiveGuard(active);
				if (
					result.currentTurnInProgress &&
					facets.turnOwner === "user" &&
					facets.userTurnKind === "review" &&
					!entry.summary.awaitingDispatchedBackgroundWork?.hasUnownedBackgroundWorkWait &&
					(entry.summary.lastAgentConversationUserHandoffObservation?.observedAtMs ?? null) === handoffAtRequest
				)
					this.transitionToRunning(plan.taskId);
				this.disarmRestorationContinuationGuard(plan.taskId);
			}
			settleOwnedProgrammaticDeliveryReceipt(active, receipt, "delivered_and_submit_confirmed", null);
			this.publishTaskChatInputDeliveryContentionVisibility(plan.taskId, null);
			return true;
		}
		if (result.status === "confirmed") {
			clearResumeSubstantiveGuard(active);
			this.disarmRestorationContinuationGuard(plan.taskId);
			// 协议确认的投递之后仍会以原生用户消息被观察到；记为 Kanban 回执认领，不能被当作人工补投。
			const eventId = `codex:${result.evidence.nativeSessionId}:${result.evidence.nativeTurnId}:${result.evidence.nativeUserMessageId}`;
			const accepted = entry.summary.agentConversationPromptSubmissionAcceptance;
			const metadata = entry.summary.taskConversationSessionMetadata;
			const displayText = metadata && receipt?.displayText;
			const observed =
				accepted?.status === "accepted" &&
				accepted.eventId === eventId &&
				accepted.nativeSessionId === result.evidence.nativeSessionId &&
				accepted.runtimeSessionIncarnationId === entry.summary.runtimeSessionIncarnationId;
			this.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(
				plan.taskId,
				eventId,
				observed ? undefined : displayText,
			);
			if (observed && displayText && metadata && metadata.latestUserMessagePreview === plan.text.trim())
				this.emitSummary(
					updateSummary(entry, {
						taskConversationSessionMetadata: { ...metadata, latestUserMessagePreview: displayText.trim() },
					}),
				);
			settleActiveProgrammaticDelivery(active, "delivered_and_submit_confirmed", null, result.evidence);
			this.publishTaskChatInputDeliveryContentionVisibility(plan.taskId, null);
			logTuiFreezeWarning(
				`[tui-freeze] codex-native-prompt-delivered taskId=${plan.taskId} nativeTurnId=${result.evidence.nativeTurnId}`,
			);
			return true;
		}
		if (result.status === "unconfirmed") {
			settleActiveProgrammaticDelivery(active, "delivery_failed", "codex_native_prompt_delivery_unconfirmed");
			this.publishTaskChatInputDeliveryContentionVisibility(plan.taskId, null);
			return true;
		}
		if (now() >= plan.deadlineAt) {
			settleActiveProgrammaticDelivery(active, "delivery_failed", "terminal_prompt_readiness_timeout");
			this.publishTaskChatInputDeliveryContentionVisibility(plan.taskId, null);
		} else this.scheduleTaskChatInputDeliveryRecheck(plan, active);
		return true;
	}

	// 争用分层：框非空时决定挂起或无损暂存，预算耗尽后落失败终态。Codex 调用方恒禁自动暂存。
	// 人在场、正文读不全、无法佐证正文属于人类或缺少暂存执行者时，都只挂起，不修改输入框。
	// 预算耗尽按人在不在场分别报 human_terminal_contention_timeout / terminal_input_box_contended_but_unstashable；
	// 连续遇到同一确定性暂存失败时提前收尾，避免重复撞同一堵墙。
	private async holdOrPreemptContendedTerminalInputBox(
		plan: TaskChatInputDeliveryAttemptPlan,
		entry: SessionEntry,
		active: ActiveProcessState,
		contention: ProgrammaticDeliveryInputBoxContentionReading,
	): Promise<void> {
		const { taskId, deadlineAt, generation } = plan;
		const humanIsPresentAtThisTerminal =
			active.lastUserInputAt !== null && now() - active.lastUserInputAt < HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS;
		const mayPreemptRightNow =
			plan.mayAutoStashAbsentHumanInputBox &&
			plan.preemptivelyStashHumanInputBox !== null &&
			!humanIsPresentAtThisTerminal &&
			contention.verdict === "human_uncommitted_input_present" &&
			contention.unrecoverablePasteCount === 0;
		this.publishTaskChatInputDeliveryContentionVisibility(taskId, {
			pendingProgrammaticDeliveryCount: 1,
			// 没有输入侧证据时，不把来源不明的界面文字说成用户草稿。
			inputBoxHasUncommittedText: contention.verdict === "human_uncommitted_input_present",
			waitingForHumanBecauseAutomaticPreemptionIsUnavailable: !mayPreemptRightNow,
		});
		if (now() >= deadlineAt + TASK_CHAT_INPUT_DELIVERY_MAX_HUMAN_CONTENTION_YIELD_MS) {
			// 原因码按「人到底在不在」二选一，不再一律报 human_terminal_contention_timeout。
			//
			// 契约把 human_terminal_contention_timeout 的语义定成「人**在场**、框里有他未提交的内容 ⇒
			// 本轮别重投」，RVF 据此主动放弃重投。而 2026-08-20 那次事故的现场恰恰是 humanPresent=false：
			// 人根本不在，框是被输入侧的闩咬住的，回执却拿着一个写着「人在场」的原因码把 RVF 劝退了——
			// 同一行日志里既写着 reason=human_terminal_contention_timeout 又写着 humanPresent=false。
			// 一个自相矛盾的回执比没有回执更坏：它让下游做出了错误但「有依据」的决定。
			const contentionTimeoutReason: TerminalDeliveryFailureReason = humanIsPresentAtThisTerminal
				? "human_terminal_contention_timeout"
				: "terminal_input_box_contended_but_unstashable";
			const failureNote =
				contention.verdict === "human_uncommitted_input_present"
					? TERMINAL_INPUT_BOX_FAILURE_NOTES.draft
					: contention.verdict === "screen_text_uncorroborated_while_input_side_tracking_is_blind"
						? TERMINAL_INPUT_BOX_FAILURE_NOTES.unverified
						: TERMINAL_INPUT_BOX_FAILURE_NOTES.unreadable;
			settleActiveProgrammaticDelivery(active, "delivery_failed", contentionTimeoutReason, undefined, failureNote);
			this.publishTaskChatInputDeliveryContentionVisibility(taskId, null);
			logTuiFreezeError(
				`[tui-freeze] task-chat-input-delivery-abandoned taskId=${taskId} ` +
					`agentId=${entry.summary.agentId} reason=${contentionTimeoutReason} ` +
					`verdict=${contention.verdict} ${describeClaudeComposerForLog(contention)}` +
					`humanPresent=${humanIsPresentAtThisTerminal} ` +
					`lastPreemptionDeclineOutcome=${plan.lastPreemptionDeclineOutcome ?? "none"}`,
			);
			return;
		}
		if (!mayPreemptRightNow) {
			// 这一拍压根没调抢占执行者（人回来了 / 策略关了 / 有还原不了的粘贴 / 读不出框），
			// 连续拒绝计数就此作废：它数的是「连续撞上同一堵墙」，中间隔了一拍不同性质的挂起，
			// 那就不是同一段连续了。不清零的话，人短暂回来一趟再离开，会让计数带着两次旧拒绝续上，
			// 只差一拍就把一条本该继续等的投递判成确定性失败。
			plan.consecutivePreemptionDeclineCount = 0;
			plan.lastPreemptionDeclineOutcome = null;
			this.scheduleTaskChatInputDeliveryRecheck(plan, active);
			return;
		}
		const preemptivelyStashHumanInputBox = plan.preemptivelyStashHumanInputBox;
		if (preemptivelyStashHumanInputBox === null) {
			plan.consecutivePreemptionDeclineCount = 0;
			plan.lastPreemptionDeclineOutcome = null;
			this.scheduleTaskChatInputDeliveryRecheck(plan, active);
			return;
		}
		// 进抢占前武装授权前提闩：上面那次 humanIsPresentAtThisTerminal 是**此刻**的读数，而抢占
		// 执行者返回时框已经被清掉了，回来再复查一遍人类活动也来不及。真正的复查必须发生在链路上最后一个
		// 由 manager 说了算的点（forwardStashKeyToClearTaskTerminalInputBox），闩就是把这里的授权前提带
		// 到那里去的载体。详见 taskTerminalInputBoxPreemptionHumanAbsencePremises。
		//
		// 代际一并存进闩：本方法之前的每一处跨 await 复查（runTaskChatInputDeliveryAttempt 的三处）都只
		// 能保证「进抢占的这一刻这条投递还是最新的」。抢占本身又是一段长 await，期间这条投递可能被取消或
		// 被更晚的投递取代，而那两条路径都无法把已经进了执行者的抢占叫回来——它们能做的只有自增代际。
		// 于是「这次清框还属不属于一条活着的投递」也必须在兑现点复查，与「人是否仍不在场」同一条理由。
		const premisesThisPreemptionWasAuthorizedOn: TaskTerminalInputBoxPreemptionAuthorizationPremises = {
			activeWhenPreemptionWasAuthorized: active,
			lastUserInputAtWhenPreemptionWasAuthorized: active.lastUserInputAt,
			taskChatInputDeliveryGenerationWhenPreemptionWasAuthorized: generation,
		};
		this.armTaskTerminalInputBoxPreemptionAuthorizationPremises(taskId, premisesThisPreemptionWasAuthorizedOn);
		let preemptiveStashOutcome: TerminalInputBoxStashOutcome;
		try {
			preemptiveStashOutcome = await preemptivelyStashHumanInputBox(taskId);
		} finally {
			// 只撤自己那一份（见 arm/disarm 两个 helper 与闩本身的注释）：同一 task 上可能同时挂着别的
			// 在途抢占的前提，撤错人等于把它们的清框复查一起拆掉。
			this.disarmTaskTerminalInputBoxPreemptionAuthorizationPremises(taskId, premisesThisPreemptionWasAuthorizedOn);
		}
		// 抢占跨了文件锁与落盘：与其余每一处 await 同理，回来必须复查这条会话与代际还是不是原来那条。
		const entryAfterStash = this.entries.get(taskId);
		const activeAfterStash = entryAfterStash?.active;
		if (!entryAfterStash || !activeAfterStash || activeAfterStash !== active) {
			// 同上：换代之后按 taskId 清可见性会误伤新 incarnation 上另一条投递刚发布的 sidecar。
			// 本条投递在本方法开头挂起时发布的那一份，已由换代/结束路径自己的 clear 收走。
			settleActiveProgrammaticDelivery(active, "delivery_failed", "session_ended_before_delivery");
			return;
		}
		if (activeAfterStash.taskChatInputDeliveryGeneration !== generation) {
			return;
		}
		if (preemptiveStashOutcome === "another_terminal_input_box_stash_attempt_already_in_flight_for_this_task") {
			// 这一格与其余的失败**不同类**：它说的是「这次抢占压根没轮到执行」——同一个 task 上另一次暂存
			// 正拿着 per-task 独占闸门（用户刚按了 Ctrl+S、或另一条投递的抢占在跑）。框有没有拿下来这件事
			// 它一个字都没回答。
			//
			// 连续拒绝计数数的是「连续撞上同一堵墙」，也就是**真的伸手去够了框却没够到**；把「没轮到」
			// 也算进去，就会在另一次暂存跨过文件锁与落盘、耗时超过 6 拍（≈9s）时把本条投递永久判死——
			// 即便那次暂存随后成功清了框，这条消息也再不会投出去。所以按「这一拍没发生」处理：与
			// !mayPreemptRightNow 同一条路径，计数清零、下一拍重探，让路预算照常走完。
			plan.consecutivePreemptionDeclineCount = 0;
			plan.lastPreemptionDeclineOutcome = null;
			this.scheduleTaskChatInputDeliveryRecheck(plan, active);
			return;
		}
		if (preemptiveStashOutcome !== "stashed_into_prompt_library") {
			// 没存成就退回挂起：让路预算继续走。
			// 「人在抢占在途期间回来打字、清框被前提闩拒掉」也走这一条：拒清 ⇒ 执行者报非成功 ⇒ 挂起。
			// 挂起可见性无需在此重写——下一拍重探会再读一次框，届时人已在场、框又非空，
			// mayPreemptRightNow 恒为 false，可见性自然翻回「等人处理」。
			if (plan.lastPreemptionDeclineOutcome === preemptiveStashOutcome) {
				plan.consecutivePreemptionDeclineCount += 1;
			} else {
				plan.lastPreemptionDeclineOutcome = preemptiveStashOutcome;
				plan.consecutivePreemptionDeclineCount = 1;
			}
			if (plan.consecutivePreemptionDeclineCount >= MAX_CONSECUTIVE_IDENTICAL_PREEMPTION_DECLINES_BEFORE_SETTLING) {
				// 连续同一 outcome ⇒ 撞的是同一堵墙，再等下去不会有别的结果。当场诚实收尾，
				// 把剩下的几十秒预算还给调用方（它可能正带着 --wait-for-terminal-status 在等）。
				settleActiveProgrammaticDelivery(
					active,
					"delivery_failed",
					"terminal_input_box_contended_but_unstashable",
					undefined,
					TERMINAL_INPUT_BOX_FAILURE_NOTES.draft,
				);
				this.publishTaskChatInputDeliveryContentionVisibility(taskId, null);
				logTuiFreezeError(
					`[tui-freeze] task-chat-input-delivery-abandoned taskId=${taskId} ` +
						`agentId=${entryAfterStash.summary.agentId} reason=terminal_input_box_contended_but_unstashable ` +
						`outcome=${preemptiveStashOutcome} verdict=${contention.verdict} ` +
						describeClaudeComposerForLog(contention) +
						`humanPresent=${humanIsPresentAtThisTerminal} ` +
						`consecutive=${plan.consecutivePreemptionDeclineCount}`,
				);
				return;
			}
			// 折叠：只在一段连续拒绝的**第一拍**出声。同一句话连打 49 遍是纯噪音，而 outcome 一变（说明
			// 撞的是另一堵墙）计数归 1、这里又会出声，真正有信息量的那几拍一条都不会漏。
			if (plan.consecutivePreemptionDeclineCount === 1) {
				logTuiFreezeWarning(
					`[tui-freeze] task-chat-input-contention-preemption-declined taskId=${taskId} ` +
						`agentId=${entryAfterStash.summary.agentId} outcome=${preemptiveStashOutcome} ` +
						`verdict=${contention.verdict} humanPresent=${humanIsPresentAtThisTerminal} ` +
						`consecutive=${plan.consecutivePreemptionDeclineCount}`,
				);
			}
			this.scheduleTaskChatInputDeliveryRecheck(plan, active);
			return;
		}
		plan.consecutivePreemptionDeclineCount = 0;
		plan.lastPreemptionDeclineOutcome = null;
		logTuiFreezeWarning(
			`[tui-freeze] task-chat-input-contention-preempted taskId=${taskId} ` +
				`agentId=${entryAfterStash.summary.agentId} stashedIntoPromptLibrary=1`,
		);
		// 框已清空，但不在这里直接写：下一拍重新走完整判定（就绪 + 读框）再写，既复用同一条路径，
		// 也让「清框之后 TUI 还没重绘完」这种瞬态自然被下一次读框吸收。
		this.scheduleTaskChatInputDeliveryRecheck(plan, active);
	}

	// 读一次「这个终端的输入框此刻被谁占着」并给出争用结论。null = 拿不到关于当前这条 PTY 的可信读数
	// （无 active / 读屏期间会话换代），调用方按「无争用」处理——此时继续挂起没有意义，真正的会话
	// 换代会在调用方的跨 await 复查里被判成 session_ended_before_delivery。
	private async resolveProgrammaticDeliveryInputBoxContentionForTask(
		taskId: string,
		active: ActiveProcessState,
	): Promise<ProgrammaticDeliveryInputBoxContentionReading | null> {
		const occupancy = await this.resolveTaskTerminalInputBoxOccupancy(taskId);
		if (!occupancy) {
			return null;
		}
		const inputSideByteTrackingHasEverObservedHumanBytes =
			active.inputBoxOccupancyTracker.hasEverObservedHumanInputBytesFromWriteInput;
		if (
			this.entries.get(taskId)?.summary.agentId === "codex" &&
			!occupancy.inputSideByteTrackingSaysNonEmpty &&
			occupancy.screenReadingSaysNonEmpty !== false
		) {
			return {
				verdict:
					occupancy.screenReadingSaysNonEmpty === true
						? "screen_text_uncorroborated_while_input_side_tracking_is_blind"
						: "input_box_unreadable_while_input_side_tracking_is_blind",
				unrecoverablePasteCount: occupancy.unrecoverablePasteCount,
			};
		}
		// Claude 由本帧结构和样式判定。其他终端保持原有的不可读保护。
		if (
			!occupancy.inputSideByteTrackingSaysNonEmpty &&
			occupancy.claudeComposerForDelivery === undefined &&
			occupancy.screenReadingSaysNonEmpty === null &&
			active.hasEverLocatedTerminalInputBoxOnScreen &&
			!inputSideByteTrackingHasEverObservedHumanBytes
		) {
			return {
				verdict: "input_box_unreadable_while_input_side_tracking_is_blind",
				unrecoverablePasteCount: occupancy.unrecoverablePasteCount,
			};
		}
		return {
			verdict: resolveProgrammaticDeliveryInputBoxContention({
				occupancy,
				inputSideByteTrackingHasEverObservedHumanBytes,
			}),
			unrecoverablePasteCount: occupancy.unrecoverablePasteCount,
			claudeComposer: occupancy.claudeComposerForDelivery,
		};
	}

	// 挂起可见性的唯一写点。派生 + 去重：值没变就不写，于是这条**会话广播**热链路只在争用状态真的
	// 翻转时才多一次扇出（最快也就投递重探的节拍，1.5s 一次）。输入框内容本身永远不上这条链路。
	private publishTaskChatInputDeliveryContentionVisibility(
		taskId: string,
		contention: RuntimeTaskTerminalDeliveryContention | null,
	): void {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return;
		}
		if (contention === null) {
			// 清空走共享的那条（teardown 也用它），但这里要把清空的结果广播出去：挂起提示消失得让 UI 知道。
			if (clearTaskChatInputDeliveryContentionVisibility(entry)) {
				this.emitSummary(entry.summary);
			}
			return;
		}
		const current = entry.summary.terminalDeliveryContention ?? null;
		if (
			current !== null &&
			current.pendingProgrammaticDeliveryCount === contention.pendingProgrammaticDeliveryCount &&
			current.inputBoxHasUncommittedText === contention.inputBoxHasUncommittedText &&
			current.waitingForHumanBecauseAutomaticPreemptionIsUnavailable ===
				contention.waitingForHumanBecauseAutomaticPreemptionIsUnavailable
		) {
			return;
		}
		this.emitSummary(updateSummary(entry, { terminalDeliveryContention: contention }));
	}

	private async validateProgrammaticDeliveryImmediatelyBeforeTerminalWrite(
		taskId: string,
		active: ActiveProcessState,
		validateBeforeTerminalWrite: TaskChatDeliveryWriteValidator,
		isCurrentGeneration: () => boolean,
		originalReceipt: PendingProgrammaticDeliveryReceipt | null = active.programmaticDeliveryReceipt,
	): Promise<boolean> {
		const originalEntry = this.entries.get(taskId);
		if (!originalEntry || originalEntry.active !== active || !isCurrentGeneration()) return false;
		const originalIdentity = buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(
			originalEntry.summary,
		);
		const stillOwnsOriginalReceipt = () =>
			active.programmaticDeliveryReceipt === originalReceipt ||
			automaticPasteSubmissionReceiptByActiveProcess.get(active) === originalReceipt;
		const hasSameNativeIdentity = () => {
			const currentEntry = this.entries.get(taskId);
			return (
				currentEntry?.active === active &&
				isCurrentGeneration() &&
				stillOwnsOriginalReceipt() &&
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(currentEntry.summary) ===
					originalIdentity
			);
		};
		const settleOriginalReceiptAfterNativeIdentityChanged = () => {
			if (stillOwnsOriginalReceipt() && originalReceipt) {
				settleOwnedProgrammaticDeliveryReceipt(
					active,
					originalReceipt,
					"delivery_failed",
					"session_ended_before_delivery",
				);
			}
		};
		try {
			await validateBeforeTerminalWrite(
				originalReceipt?.phase === "awaiting_readiness" ? "before_first_transport_write" : "after_transport_write",
			);
		} catch (error) {
			if (error instanceof NativeIndependentUserTurnSubmissionRecoverySuspended) return false;
			if (!hasSameNativeIdentity()) {
				settleOriginalReceiptAfterNativeIdentityChanged();
				return false;
			}
			if (error instanceof NativeIndependentUserTurnMessageAlreadyAccepted) {
				if (this.entries.get(taskId)?.active === active && isCurrentGeneration())
					settleOwnedProgrammaticDeliveryReceipt(active, originalReceipt, "delivered_and_submit_confirmed", null);
				return false;
			}
			// 核验期间可能已被另一条投递取代；只结算仍属于本次的回执与可见性。
			if (this.entries.get(taskId)?.active !== active || !isCurrentGeneration()) return false;
			settleOwnedProgrammaticDeliveryReceipt(
				active,
				originalReceipt,
				"delivery_failed",
				error instanceof NativeIndependentUserTurnDeliveryError
					? error.reason
					: originalReceipt?.phase === "awaiting_readiness"
						? "cancelled_before_delivery"
						: "submit_confirmation_budget_exhausted",
				undefined,
				error instanceof NativeIndependentUserTurnDeliveryError || originalReceipt?.phase === "awaiting_readiness"
					? error instanceof Error
						? error.message
						: String(error)
					: undefined,
			);
			this.publishTaskChatInputDeliveryContentionVisibility(taskId, null);
			logTuiFreezeWarning(`[tui-freeze] terminal-write-validation-rejected taskId=${taskId} error=${String(error)}`);
			return false;
		}
		// 领域核验可能读转录或账本，跨 await 后必须再次确认实际写入目标与代际。
		if (!hasSameNativeIdentity()) {
			settleOriginalReceiptAfterNativeIdentityChanged();
			return false;
		}
		return true;
	}

	// 启动首发、后台任务消息 与连接中断续跑的程序化 paste 注入的统一写入入口 + 写后确认闭环。先写 bracketed paste
	// 框架、待 TUI 摄入后再单独写提交用的 CR（Codex 的 awaitingCodexPromptAfterEnter 跟着那次 CR 置位，
	// 理由见 runSubmitCarriageReturnAfterPasteIngestionAttempt），然后起一个确认 tick：隔 SUBMIT_CONFIRM_DELAY_MS
	// 检查输出是否在 paste 回显后重新流动——未恢复（CR 被吞、框卡 idle）且用户未在打字时补发裸 `\r`（绝不重 paste）。
	// Codex 会在空闲输入框绘制背景动画：先排除本次文本仍在 composer 的情况，再沿用输出静默判据。
	// 启动忙碌时只等待，真正补发仍至多三次；首发等待预算复用投递就绪的 60s，覆盖 MCP 等原生初始化。
	// options.retainsProgrammaticDeliveryReceipt：本次写入是否就是那条待回执投递自己的写入。
	// 只有 task-chat 投递路径传 true。连接中断自动续跑（submitConnectionDropContinuation）不传——
	// 它会夺走确认通道，被夺走的那条投递从此确认不到提交，只能诚实报 submit_confirmation_budget_exhausted
	// （契约里这条 reason 的含义正是「写进去了但确认不到，文本可能残留在框里，重投前宜人工确认」）。
	// 但「被夺走」只对**已写进 PTY、正在等确认**的投递成立：仍停在 awaiting_readiness 的投递一个字节都还没写，
	// 那条 reason 对它是假的，而且这里既不清投递定时器也不自增投递代际，判它失败之后它照样会写入并提交——
	// 「回执说失败、文本其实送达」，调用方按契约换新 key 重投就把同一段文本送进终端两次。故按 phase 分流。
	// 不收 entry：本步只写框架，agent 形态（Codex enter 守卫）与它无关；需要 entry 的那一步在
	// runSubmitCarriageReturnAfterPasteIngestionAttempt 里按 taskId 重新取，取到的才是写 CR 那一刻的会话。
	private async writePasteSubmissionWithConfirm(
		taskId: string,
		active: ActiveProcessState,
		text: string,
		options?: {
			retainsProgrammaticDeliveryReceipt?: boolean;
			waitsForStartupCompletion?: boolean;
			isNativeModeInitializationOnly?: boolean;
			validateBeforeTerminalWrite?: TaskChatDeliveryWriteValidator | null;
			onFirstSubmitCarriageReturnWritten?: (submittedAtMs: number) => void;
			automaticFailureContinuationDeliveryId?: string;
			onAutomaticFailureContinuationReceipt?: (outcome: TaskChatInputDeliveryOutcome) => void;
		},
	): Promise<boolean> {
		if (this.isCodexDraftStashBlockingProgrammaticDelivery(taskId)) return false;
		if (this.resolveTaskExecutionFenceOfSession(taskId)) return false;
		const entry = this.entries.get(taskId);
		const workspaceId = this.deliveryWorkspaceId(entry, options?.waitsForStartupCompletion ? active : undefined);
		let automaticPasteSubmissionReceipt: PendingProgrammaticDeliveryReceipt | null = null;
		if (
			!options?.isNativeModeInitializationOnly &&
			!options?.retainsProgrammaticDeliveryReceipt &&
			this.terminalSessionManagerOptions.enableManagedTaskPromptDeliveryRecording &&
			workspaceId
		) {
			const expectedGeneration = active.submitConfirmGeneration;
			const expectedHumanInputAt = active.lastUserInputAt;
			const expectedDeliveryGeneration = active.taskChatInputDeliveryGeneration;
			const expectedNativeIdentity = entry
				? buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entry.summary)
				: null;
			let handle: ManagedTaskPromptDeliveryHandle;
			try {
				({ handle } = await beginManagedTaskPromptDelivery({
					workspaceId,
					taskId,
					deliveryRequestId: options?.automaticFailureContinuationDeliveryId,
					text,
					workspaceTaskId: entry?.summary.taskConversationSessionMetadata?.workspaceTaskId,
					origin: {
						messageType: options?.waitsForStartupCompletion ? "session_startup" : "system_continuation",
						sourceLabel: options?.waitsForStartupCompletion ? "初始提示" : "连接恢复续接",
					},
					deliveryStrategy: options?.waitsForStartupCompletion ? "session_startup" : "immediate",
					summary: entry?.summary,
				}));
			} catch (error) {
				// 这里只覆盖登记阶段，尚未写出任何字节，才允许恢复首发并有界重试。
				if (
					options?.waitsForStartupCompletion &&
					this.entries.get(taskId)?.active === active &&
					active.lastUserInputAt === expectedHumanInputAt &&
					active.submitConfirmGeneration === expectedGeneration
				) {
					active.deferredStartupPromptText = text;
					const failedCount = (this.startupDeliveryRegistrationFailureCountByActiveProcess.get(active) ?? 0) + 1;
					this.startupDeliveryRegistrationFailureCountByActiveProcess.set(active, failedCount);
					if (failedCount < 3) {
						active.startupReadinessTimer = setTimeout(() => {
							active.startupReadinessTimer = null;
							void this.trySubmitDeferredStartupPrompt(taskId).catch((retryError) =>
								logTuiFreezeWarning(
									`managed-startup-registration-retry-failed taskId=${taskId} reason=${String(retryError)}`,
								),
							);
						}, failedCount * 1000);
						active.startupReadinessTimer.unref?.();
					}
				}
				throw error;
			}
			const stillOwnsInputBeforePaste = () => {
				const current = this.entries.get(taskId);
				return (
					current?.active === active &&
					(!options?.waitsForStartupCompletion ||
						current.summary.agentId !== "antigravity" ||
						active.antigravityStartupContext?.composerReady) &&
					active.submitConfirmGeneration === expectedGeneration &&
					active.lastUserInputAt === expectedHumanInputAt &&
					active.taskChatInputDeliveryGeneration === expectedDeliveryGeneration &&
					expectedNativeIdentity ===
						buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(current.summary)
				);
			};
			if (stillOwnsInputBeforePaste()) {
				try {
					await options?.validateBeforeTerminalWrite?.();
				} catch (error) {
					await handle.settle({ status: "delivery_failed", reason: "cancelled_before_delivery" }, String(error));
					return false;
				}
			}
			// 登记与写前校验都跨 await：期间任务可能进了跨实例认领围栏，最后一次同步判定之后到写入之间不再让出。
			if (!stillOwnsInputBeforePaste() || this.resolveTaskExecutionFenceOfSession(taskId)) {
				await handle.settle({ status: "delivery_failed", reason: "cancelled_before_delivery" });
				return false;
			}
			automaticPasteSubmissionReceipt = {
				idempotencyKey: handle.deliveryId,
				phase: "awaiting_submit_confirmation",
				promptText: text,
				outputChunkArrivalSequenceNumberAtSubmitCarriageReturn: null,
				queuedBehindActiveAgentTurn: false,
				settled: false,
				observer: (outcome) => {
					settleManagedTaskPromptDeliveryWithoutBlocking(handle, outcome);
					options?.onAutomaticFailureContinuationReceipt?.(outcome);
				},
			};
		}
		if (!options?.retainsProgrammaticDeliveryReceipt) {
			settleActiveProgrammaticDeliveryOnlyWhenAwaitingSubmitConfirmation(
				active,
				"delivery_failed",
				"submit_confirmation_budget_exhausted",
			);
		}
		if (automaticPasteSubmissionReceipt) {
			automaticPasteSubmissionReceiptByActiveProcess.set(active, automaticPasteSubmissionReceipt);
			if (entry?.summary.agentId === "codex" && options?.waitsForStartupCompletion && text.startsWith("/plan ")) {
				// 从粘贴起钉住写入目标，覆盖异步读取首个 CR 的前驱期间到达的身份更新。
				automaticPasteSubmissionReceipt.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn =
					buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entry.summary);
				this.codexPlanStartupReceipts.set(automaticPasteSubmissionReceipt, {});
			}
			if (entry?.summary.agentId === "antigravity" && options?.waitsForStartupCompletion)
				this.antigravityStartupPasteReceipts.set(active, automaticPasteSubmissionReceipt);
		}
		// 分离写第一步：只写 bracketed paste 框架，**不带**提交用的 CR。
		// 刻意**不**在这里置 awaitingCodexPromptAfterEnter：那个标志的语义是「回车刚发出去」，
		// 必须跟着 CR（见 runSubmitCarriageReturnAfterPasteIngestionAttempt），不能跟着框架。
		// Codex 会折叠长粘贴；若 /plan 也在占位符里，原生 composer 会把它当普通正文。
		// 分开粘贴命令前缀与参数，保留原生斜杠解析，仍只在摄入后写一次提交 CR。
		const shouldKeepCodexPlanCommandOutsideFoldedPaste =
			this.entries.get(taskId)?.summary.agentId === "codex" && text.startsWith("/plan ");
		if (
			!this.writeAdmittedTaskTerminalBytes(
				taskId,
				active,
				"new_task_input",
				shouldKeepCodexPlanCommandOutsideFoldedPaste
					? toBracketedPasteFramingWithoutTrailingSubmit("/plan ") +
							toBracketedPasteFramingWithoutTrailingSubmit(text.slice(6))
					: toBracketedPasteFramingWithoutTrailingSubmit(text),
			)
		)
			return false;
		// last-write-wins：清掉上一条 paste 提交的待决确认链（含它可能还停在「等摄入证据」那一步的定时器），
		// 自增代际令本次成为唯一有效确认。
		clearSubmitConfirmTimer(active);
		const generation = ++active.submitConfirmGeneration;
		if (options?.waitsForStartupCompletion) this.startupPasteGeneration.set(active, generation);
		const waitsForAntigravityPaste = entry?.summary.agentId === "antigravity";
		this.scheduleSubmitCarriageReturnAfterPasteIngestionPoll(taskId, active, generation, {
			nativeModeInitialization: options?.isNativeModeInitializationOnly
				? {
						lastHumanInputAt: active.lastUserInputAt,
					}
				: undefined,
			promptText: text,
			validateBeforeTerminalWrite: options?.validateBeforeTerminalWrite ?? null,
			onFirstSubmitCarriageReturnWritten: options?.onFirstSubmitCarriageReturnWritten ?? null,
			confirmationBudgetMs: options?.waitsForStartupCompletion
				? TASK_CHAT_INPUT_DELIVERY_DEADLINE_MS
				: SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS,
			outputChunkArrivalSequenceNumberAtPasteWrite: active.ptyOutputChunkArrivalSequenceNumber,
			earliestSubmitAt: waitsForAntigravityPaste ? now() + ANTIGRAVITY_PASTE_SETTLE_MS : 0,
			ingestionEvidenceDeadlineAt: now() + PASTE_INGESTION_EVIDENCE_MAX_WAIT_BEFORE_SUBMIT_MS,
		});
		return true;
	}

	// 排一次「TUI 摄入了没有」的探测。定时器仍占用 submitConfirmTimer 槽位：确认链与本探测在时间上首尾相接、
	// 同属一条 paste 提交，共用一个槽位才能让 last-write-wins 与 teardown 一次清干净。
	private scheduleSubmitCarriageReturnAfterPasteIngestionPoll(
		taskId: string,
		active: ActiveProcessState,
		generation: number,
		ingestionWatch: {
			nativeModeInitialization?: { lastHumanInputAt: number | null };
			promptText: string;
			validateBeforeTerminalWrite: TaskChatDeliveryWriteValidator | null;
			onFirstSubmitCarriageReturnWritten: ((submittedAtMs: number) => void) | null;
			confirmationBudgetMs: number;
			outputChunkArrivalSequenceNumberAtPasteWrite: number;
			earliestSubmitAt: number;
			ingestionEvidenceDeadlineAt: number;
		},
	): void {
		const timer = setTimeout(() => {
			void this.runSubmitCarriageReturnAfterPasteIngestionAttempt(taskId, generation, ingestionWatch);
		}, PASTE_INGESTION_EVIDENCE_POLL_BEFORE_SUBMIT_MS);
		timer.unref?.();
		active.submitConfirmTimer = timer;
	}

	// 分离写第二步：摄入证据出现（或等到预算上限）后单独写提交用的 CR，随即起确认链。
	private async runSubmitCarriageReturnAfterPasteIngestionAttempt(
		taskId: string,
		generation: number,
		ingestionWatch: {
			nativeModeInitialization?: { lastHumanInputAt: number | null };
			promptText: string;
			validateBeforeTerminalWrite: TaskChatDeliveryWriteValidator | null;
			onFirstSubmitCarriageReturnWritten: ((submittedAtMs: number) => void) | null;
			confirmationBudgetMs: number;
			outputChunkArrivalSequenceNumberAtPasteWrite: number;
			earliestSubmitAt: number;
			ingestionEvidenceDeadlineAt: number;
		},
	): Promise<void> {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) {
			// session 已结束：CR 无处可发（teardown 已清定时器）。这条投递的结论由 teardown 侧上报。
			return;
		}
		if (active.submitConfirmGeneration !== generation) {
			// 被更晚的 paste 提交取代：绝不再补发本次的 CR，否则它会提交别人刚粘进去的内容。
			return;
		}
		active.submitConfirmTimer = null;
		const pasteIngestionWitnessed =
			active.ptyOutputChunkArrivalSequenceNumber !== ingestionWatch.outputChunkArrivalSequenceNumberAtPasteWrite;
		const checkedAt = now();
		if (
			checkedAt < ingestionWatch.earliestSubmitAt ||
			(!pasteIngestionWitnessed && checkedAt < ingestionWatch.ingestionEvidenceDeadlineAt)
		) {
			this.scheduleSubmitCarriageReturnAfterPasteIngestionPoll(taskId, active, generation, ingestionWatch);
			return;
		}
		if (ingestionWatch.nativeModeInitialization) {
			if (
				active.lastUserInputAt !== ingestionWatch.nativeModeInitialization.lastHumanInputAt ||
				active.deferredStartupPromptText !== "/plan" ||
				automaticPasteSubmissionReceiptByActiveProcess.has(active) ||
				(active.programmaticDeliveryReceipt !== null &&
					active.programmaticDeliveryReceipt.phase !== "awaiting_readiness")
			)
				return;
			this.writeAdmittedTaskTerminalBytes(
				taskId,
				active,
				"admitted_operation_continuation",
				BRACKETED_PASTE_TRAILING_SUBMIT_CARRIAGE_RETURN,
			);
			active.deferredStartupPromptText = null;
			return;
		}
		const receiptBeforeSubmit = resolveTerminalSubmissionProgrammaticDeliveryReceipt(active);
		const planStartup = receiptBeforeSubmit && this.codexPlanStartupReceipts.get(receiptBeforeSubmit);
		const firstClaudeSubmission = this.freshClaudeSessionsBeforeFirstSubmission.delete(active);
		const nativeIdentityBeforeSubmit = buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(
			entry.summary,
		);
		const isOriginalSubmitTargetStillCurrent = () => {
			const current = this.entries.get(taskId);
			return (
				current?.active === active &&
				active.submitConfirmGeneration === generation &&
				resolveTerminalSubmissionProgrammaticDeliveryReceipt(active) === receiptBeforeSubmit &&
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(current.summary) ===
					(planStartup
						? receiptBeforeSubmit?.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn
						: nativeIdentityBeforeSubmit)
			);
		};
		const rejectObsoleteSubmitTarget = () => {
			if (this.startupPasteGeneration.get(active) === generation) this.startupPasteGeneration.delete(active);
			if (
				receiptBeforeSubmit &&
				resolveTerminalSubmissionProgrammaticDeliveryReceipt(active) === receiptBeforeSubmit
			) {
				settleOwnedProgrammaticDeliveryReceipt(
					active,
					receiptBeforeSubmit,
					"delivery_failed",
					"session_ended_before_delivery",
				);
			}
		};
		if (
			receiptBeforeSubmit?.phase === "awaiting_submit_confirmation" &&
			receiptBeforeSubmit.nativeConversationActivityCursorImmediatelyBeforeSubmit === undefined
		) {
			try {
				const baseline = await readNativeAgentConversationActivity({
					workspaceId: entry.summary.codexNativeSessionControlEndpoint?.workspaceId ?? "",
					summary: entry.summary,
					cursor: null,
					observedAtMs: now(),
				});
				if (!isOriginalSubmitTargetStillCurrent()) {
					rejectObsoleteSubmitTarget();
					return;
				}
				receiptBeforeSubmit.nativeConversationActivityCursorImmediatelyBeforeSubmit = baseline?.cursor ?? null;
			} catch (error) {
				if (!isOriginalSubmitTargetStillCurrent()) {
					rejectObsoleteSubmitTarget();
					return;
				}
				receiptBeforeSubmit.nativeConversationActivityCursorImmediatelyBeforeSubmit = null;
				// 2.1.353 在首条输入落盘前只有 SessionStart 绑定。仅 stat 本身报告该文件不存在
				// 能证明没有旧前驱；打开失败、读到半截、路径或原生身份不明都不能作此推断。
				const identity = entry.summary.agentNativeConversationSessionIdentity;
				const fileError = error as NodeJS.ErrnoException;
				if (
					firstClaudeSubmission &&
					!active.inputBoxOccupancyTracker.hasEverObservedHumanInputBytesFromWriteInput &&
					identity?.sourceAgentId === "claude" &&
					identity.nativeSessionId &&
					identity.transcriptPath &&
					(identity.identityEstablishmentMethod === undefined ||
						identity.identityEstablishmentMethod === "observed_from_agent_hook_extension_or_acp_handshake") &&
					identity.observedAt >= (entry.summary.startedAt ?? Number.POSITIVE_INFINITY) &&
					fileError?.code === "ENOENT" &&
					fileError.syscall === "stat" &&
					fileError.path === identity.transcriptPath
				)
					receiptBeforeSubmit.claudeTranscriptAbsentBeforeFirstSubmit = true;
			}
		}

		if (
			ingestionWatch.validateBeforeTerminalWrite &&
			!(await this.validateProgrammaticDeliveryImmediatelyBeforeTerminalWrite(
				taskId,
				active,
				ingestionWatch.validateBeforeTerminalWrite,
				isOriginalSubmitTargetStillCurrent,
				receiptBeforeSubmit,
			))
		)
			return;
		if (!isOriginalSubmitTargetStillCurrent()) {
			rejectObsoleteSubmitTarget();
			return;
		}
		if (receiptBeforeSubmit?.phase === "awaiting_submit_confirmation") {
			receiptBeforeSubmit.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn ??=
				nativeIdentityBeforeSubmit;
			receiptBeforeSubmit.firstSubmitCarriageReturnAtEpochMs ??= now();
			receiptBeforeSubmit.outputChunkArrivalSequenceNumberAtSubmitCarriageReturn =
				active.ptyOutputChunkArrivalSequenceNumber;
		}
		const marked = this.markAgentConversationPromptSubmissionPending(
			taskId,
			receiptBeforeSubmit?.firstSubmitCarriageReturnAtEpochMs ?? now(),
			{
				source: "programmatic_submission",
				submittedPromptText: receiptBeforeSubmit?.promptText,
			},
		);
		if (planStartup) planStartup.submissionId = marked?.agentConversationPromptSubmissionAcceptance?.submissionId;
		if (!isOriginalSubmitTargetStillCurrent()) {
			rejectObsoleteSubmitTarget();
			return;
		}
		const submittedAtMs = now();
		this.writeAdmittedTaskTerminalBytes(
			taskId,
			active,
			"admitted_operation_continuation",
			BRACKETED_PASTE_TRAILING_SUBMIT_CARRIAGE_RETURN,
		);
		if (this.startupPasteGeneration.get(active) === generation) this.startupPasteGeneration.delete(active);
		ingestionWatch.onFirstSubmitCarriageReturnWritten?.(submittedAtMs);
		// awaitingCodexPromptAfterEnter 必须在**这里**置位，与 writeInput 只在 data 含 CR/LF 时置位同形：
		// 该标志的语义是「回车刚发出去、下一个 agent.prompt-ready 才该被消费」，flushPendingOutputAnalysis
		// 用它当 enter 守卫（未置位则丢弃 prompt-ready、维持 awaiting_review）。分离写把框架与 CR 拆成两次写后，
		// 两者之间隔着最长 PASTE_INGESTION_EVIDENCE_MAX_WAIT_BEFORE_SUBMIT_MS 的摄入等待窗；若跟着框架置位，
		// 窗内 paste 回显（codexPromptDetector 认的正是行首 `›`，粘贴重绘必然产出）就会被当成「回车已发」，
		// 把 awaiting_review 误翻成 running 并清掉守卫——此后 CR 若被吞或确认失败，会话卡在假 running，
		// 而输入框里仍挂着未提交的文本。跟着 CR 置位才恢复分离写之前「置位与 CR 同刻」的时序前提。
		if (entry.summary.agentId === "codex") {
			active.awaitingCodexPromptAfterEnter = true;
		}
		if (!pasteIngestionWitnessed) {
			// 预算耗尽仍无回显：照发 CR（不劣于旧实现的同 chunk 写），并留一条可检索的日志——
			// 若这条日志开始批量出现，说明该 agent 的 TUI 不回显 paste，摄入门控对它形同虚设。
			logTuiFreezeWarning(
				`[tui-freeze] paste-ingestion-unwitnessed taskId=${taskId} agentId=${entry.summary.agentId} ` +
					`waitedMs=${PASTE_INGESTION_EVIDENCE_MAX_WAIT_BEFORE_SUBMIT_MS}`,
			);
		}
		this.scheduleSubmitConfirmTick(
			taskId,
			active,
			generation,
			SUBMIT_CONFIRM_MAX_RESENDS,
			now() + ingestionWatch.confirmationBudgetMs,
			ingestionWatch.promptText,
			ingestionWatch.validateBeforeTerminalWrite,
		);
	}

	// 排一个 SUBMIT_CONFIRM_DELAY_MS 后的确认/补发 tick，沿用捕获的代际、剩余补发预算与本链的收敛上界时刻。
	private scheduleSubmitConfirmTick(
		taskId: string,
		active: ActiveProcessState,
		generation: number,
		resendsLeft: number,
		convergenceDeadlineAt: number,
		promptText: string,
		validateBeforeTerminalWrite: TaskChatDeliveryWriteValidator | null = null,
	): void {
		const timer = setTimeout(() => {
			void this.runSubmitConfirmAttempt(
				taskId,
				generation,
				resendsLeft,
				convergenceDeadlineAt,
				promptText,
				validateBeforeTerminalWrite,
			).catch((error: unknown) => {
				logTuiFreezeError(`[tui-freeze] submit-confirmation-failed taskId=${taskId} error=${String(error)}`);
				if (this.entries.get(taskId)?.active === active && active.submitConfirmGeneration === generation) {
					settleActiveProgrammaticDeliveryOnlyWhenAwaitingSubmitConfirmation(
						active,
						"delivery_failed",
						"submit_confirmation_budget_exhausted",
					);
				}
			});
		}, SUBMIT_CONFIRM_DELAY_MS);
		timer.unref?.();
		active.submitConfirmTimer = timer;
	}

	// 一次确认/补发 attempt：read 输出是否恢复流动决定 confirmed / 补发裸 `\r` / 让位 / 收尾。
	// generation 为 writePasteSubmissionWithConfirm 调度时捕获的代际；被更晚的 paste 提交取代（代际不再相等）者放弃。
	// convergenceDeadlineAt 为整条链的绝对收敛上界（见 SUBMIT_CONFIRM_CHAIN_MAX_CONVERGENCE_MS）。
	private async runSubmitConfirmAttempt(
		taskId: string,
		generation: number,
		resendsLeft: number,
		convergenceDeadlineAt: number,
		promptText: string,
		validateBeforeTerminalWrite: TaskChatDeliveryWriteValidator | null = null,
	): Promise<void> {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) {
			// session 已结束：放弃（teardown 已清定时器）。
			return;
		}
		if (active.submitConfirmGeneration !== generation) {
			// 被更晚的 paste 提交取代：放弃本确认链。
			return;
		}
		active.submitConfirmTimer = null;
		const nativeIdentityBeforeConfirmation = buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(
			entry.summary,
		);
		const confirmationReceipt = resolveTerminalSubmissionProgrammaticDeliveryReceipt(active);
		const planStartup = confirmationReceipt && this.codexPlanStartupReceipts.get(confirmationReceipt);
		const isOriginalConfirmationTargetStillCurrent = () => {
			const current = this.entries.get(taskId);
			// 只有绑定入口能给本条计划首发补齐原先缺失的 ID 或路径，跨 await 也要核对最新绑定。
			if (current?.active !== active) return false;
			const currentIdentity = buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(current.summary);
			return (
				active.submitConfirmGeneration === generation &&
				resolveTerminalSubmissionProgrammaticDeliveryReceipt(active) === confirmationReceipt &&
				(Boolean(planStartup) || currentIdentity === nativeIdentityBeforeConfirmation) &&
				(confirmationReceipt?.phase !== "awaiting_submit_confirmation" ||
					confirmationReceipt.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn ===
						currentIdentity)
			);
		};
		const rejectObsoleteConfirmationTarget = () => {
			if (
				confirmationReceipt &&
				resolveTerminalSubmissionProgrammaticDeliveryReceipt(active) === confirmationReceipt
			) {
				settleOwnedProgrammaticDeliveryReceipt(
					active,
					confirmationReceipt,
					"delivery_failed",
					"session_ended_before_delivery",
				);
			}
		};
		if (!isOriginalConfirmationTargetStillCurrent()) {
			rejectObsoleteConfirmationTarget();
			return;
		}
		// 首次读取 Codex 原生回合只建基线，不回放已有输入。用本次 CR 之后、同一转录内唯一的
		// UserMessage 补证；不把身份、hook 或卡片上的 accepted 标记本身当作送达。
		if (
			planStartup &&
			confirmationReceipt?.firstSubmitCarriageReturnAtEpochMs !== undefined &&
			entry.summary.runtimeSessionIncarnationId &&
			entry.summary.agentNativeConversationSessionIdentity?.sourceAgentId === "codex" &&
			entry.summary.agentNativeConversationSessionIdentity.transcriptPath
		) {
			const result = await reconcileCodexPromptSubmissionAcceptance({
				summary: {
					...entry.summary,
					agentConversationPromptSubmissionAcceptance: {
						status: "pending",
						attemptedAtMs: confirmationReceipt.firstSubmitCarriageReturnAtEpochMs,
						submissionId: planStartup.submissionId,
						runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId,
						submittedPromptSha256: submittedPromptSha256(confirmationReceipt.promptText),
						verification: planStartup.verification,
					},
				},
				additionalSubmittedPromptSha256s: [
					submittedPromptSha256(confirmationReceipt.promptText.slice("/plan ".length)),
				],
				observedAtMs: now(),
				// 确认拍间隔 2.5 秒，单拍有界读取，给长首帧及已有父历史留出追平文件尾的预算。
				maximumReadBytes: 2 * 1024 * 1024,
				exclusiveAcceptedBeforeMs: planStartup.firstModalInputAtMs,
				force: true,
			});
			if (!isOriginalConfirmationTargetStillCurrent()) {
				rejectObsoleteConfirmationTarget();
				return;
			}
			planStartup.verification = result?.verification;
			const accepted = result?.accepted;
			if (
				accepted &&
				accepted.acceptedAtMs < (planStartup.firstModalInputAtMs ?? Number.POSITIVE_INFINITY) &&
				!confirmationReceipt.nativeConversationActivityCursorImmediatelyBeforeSubmit?.seenEventIds.includes(
					accepted.eventId,
				) &&
				!this.isAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, accepted.eventId)
			) {
				confirmationReceipt.nativeInputAcceptance = {
					nativeSessionId: result.nativeSessionId,
					eventId: accepted.eventId,
				};
				this.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, accepted.eventId);
				active.submitConfirmGeneration += 1;
				settleOwnedProgrammaticDeliveryReceipt(active, confirmationReceipt, "delivered_and_submit_confirmed", null);
				// 只补证此次 CR 登记的候选，不覆盖后来的 hook 或人工提交，也不重开回合。
				if (planStartup.submissionId && result)
					this.reconcileAgentConversationPromptSubmissionAcceptance(taskId, result);
				return;
			}
		}
		let codexPromptStillInComposer = false;
		let codexSubmissionBlockedByStartup = false;
		if (entry.summary.agentId === "codex" && entry.terminalStateMirror) {
			const screen = await entry.terminalStateMirror.getScreenSnapshot();
			if (!isOriginalConfirmationTargetStillCurrent()) {
				rejectObsoleteConfirmationTarget();
				return;
			}
			const viewportText = screen.lines.map((line) => line.text).join("\n");
			codexPromptStillInComposer = hasCodexUnsubmittedProgrammaticPrompt(viewportText, promptText);
			codexSubmissionBlockedByStartup = codexPromptStillInComposer && !hasCodexStartupPromptReady(viewportText);
		}
		if (
			validateBeforeTerminalWrite &&
			!(await this.validateProgrammaticDeliveryImmediatelyBeforeTerminalWrite(
				taskId,
				active,
				validateBeforeTerminalWrite,
				isOriginalConfirmationTargetStillCurrent,
				confirmationReceipt,
			))
		)
			return;
		if (!isOriginalConfirmationTargetStillCurrent()) {
			rejectObsoleteConfirmationTarget();
			return;
		}
		if (
			entry.summary.agentConversationPromptSubmissionAcceptance?.status === "accepted" &&
			resolveTerminalSubmissionProgrammaticDeliveryReceipt(active) === null
		)
			return;

		if ((planStartup?.readOnly || !codexPromptStillInComposer) && now() < convergenceDeadlineAt) {
			this.scheduleSubmitConfirmTick(
				taskId,
				active,
				generation,
				resendsLeft,
				convergenceDeadlineAt,
				promptText,
				validateBeforeTerminalWrite,
			);
			return;
		}

		// 仍静默且本链已到绝对收敛上界：无论卡在补发还是让位，都必须就此给出结论。旧实现里让位那一支
		// 在预算耗尽时直接 return——不再排 tick、也不 settle，于是这条 receipt 从此无人推进，账本永远停在
		// accepted_pending_submit_confirmation（只能等会话 teardown 或 runtime 重启兜底），
		// 正是「投递链路上每个出口都要给出一次结论」这条不变量在确认链上的破口。
		// 文本此刻已经粘进输入框、只是确认不到提交，契约里 submit_confirmation_budget_exhausted 的含义
		// （「写进去了但确认不到、可能残留在输入框里，重投前宜人工确认」）正好覆盖这种收尾。
		// 与本函数其余出口同理，只认自己那条投递：本链可能属于连接中断自动续跑的写入，而在途投递
		// 可能还停在 awaiting_readiness——它一个字节都没写，本链到没到上界与它无关；替它判失败之后
		// 它照样会写入并提交，就成了「回执说失败、文本其实送达」，调用方换新 key 重投还会重复送达。
		if (now() >= convergenceDeadlineAt) {
			logTuiFreezeError(
				`[tui-freeze] submit-unconfirmed taskId=${taskId} agentId=${entry.summary.agentId} ` +
					`reason=confirm-chain-convergence-deadline`,
			);
			settleActiveProgrammaticDeliveryOnlyWhenAwaitingSubmitConfirmation(
				active,
				"delivery_failed",
				"submit_confirmation_budget_exhausted",
			);
			return;
		}
		// 仍静默但用户近 OUTPUT_REACTION_USER_INPUT_SUPPRESS_MS（8s）内手敲过 → 让位、绝不替他提交（保护 stashed/在打的
		// prompt）；预算还在则再排一拍等待（不消耗预算），用户停手越过抑制窗后的下一拍才可能补发。
		// 让位本身要保留，但它必须有尽头：上界由 convergenceDeadlineAt 兜住（上面那一支），
		// 补发预算已耗尽时更是再等也无事可做——继续排 tick 只会让回执一直没有结论，故当场诚实收尾。
		if (codexSubmissionBlockedByStartup || !this.canInjectIntoTerminalNow(active)) {
			if (resendsLeft > 0) {
				this.scheduleSubmitConfirmTick(
					taskId,
					active,
					generation,
					resendsLeft,
					convergenceDeadlineAt,
					promptText,
					validateBeforeTerminalWrite,
				);
				return;
			}
			logTuiFreezeError(
				`[tui-freeze] submit-unconfirmed taskId=${taskId} agentId=${entry.summary.agentId} ` +
					`reason=user-input-yield-with-resends-exhausted`,
			);
			// 同样只认自己那条投递：仍停在 awaiting_readiness 的在途投递不受本确认链成败牵连。
			settleActiveProgrammaticDeliveryOnlyWhenAwaitingSubmitConfirmation(
				active,
				"delivery_failed",
				"submit_confirmation_budget_exhausted",
			);
			return;
		}
		// 仍静默且可注入 → CR 被吞、框卡 idle：补发裸回车（绝不重 paste；空/已提交框上是 no-op，故万一误判已提交也无害）。
		if (resendsLeft <= 0) {
			// 预算耗尽仍未确认 → 醒目收尾日志（RVF 的 unconfirmed 仍如实反映，且有打点可查）。
			logTuiFreezeError(
				`[tui-freeze] submit-unconfirmed taskId=${taskId} agentId=${entry.summary.agentId} ` +
					`after ${SUBMIT_CONFIRM_MAX_RESENDS} resends`,
			);
			// 补发预算耗尽仍确认不到提交：文本很可能还躺在输入框里。这条必须诚实报失败——
			// 旧实现只打一行日志就收尾，调用方拿到的仍是「成功」，正是事故里 RVF 被误导的那一环。
			// 同样只认自己那条投递：仍停在 awaiting_readiness 的在途投递不受本确认链成败牵连。
			settleActiveProgrammaticDeliveryOnlyWhenAwaitingSubmitConfirmation(
				active,
				"delivery_failed",
				"submit_confirmation_budget_exhausted",
			);
			return;
		}
		if (!isOriginalConfirmationTargetStillCurrent()) {
			rejectObsoleteConfirmationTarget();
			return;
		}
		this.writeAdmittedTaskTerminalBytes(taskId, active, "admitted_operation_continuation", "\r");
		logTuiFreezeWarning(
			`[tui-freeze] submit-resend-cr taskId=${taskId} agentId=${entry.summary.agentId} remaining=${resendsLeft - 1}`,
		);
		this.scheduleSubmitConfirmTick(
			taskId,
			active,
			generation,
			resendsLeft - 1,
			convergenceDeadlineAt,
			promptText,
			validateBeforeTerminalWrite,
		);
	}

	async observeCodexProgrammaticWriteReadinessForOwnedResultRecovery(taskId: string): Promise<{
		terminalPromptReady: boolean;
		terminalComposerClearForProgrammaticDelivery: boolean;
	} | null> {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active || entry.summary.agentId !== "codex") return null;
		const readiness = await this.resolveInteractivePromptReadiness(entry, true);
		const contention = await this.resolveProgrammaticDeliveryInputBoxContentionForTask(taskId, active);
		return this.entries.get(taskId)?.active === active
			? {
					terminalPromptReady: readiness !== null && active.deferredStartupPromptText === null,
					terminalComposerClearForProgrammaticDelivery:
						contention?.verdict === "input_box_clear_for_programmatic_delivery",
				}
			: null;
	}

	// 提示符就绪判定（多通道）：① 快路径——尚未建模输入框结构的 agent，在输出反应扫描缓冲在线时复用同步的
	// isAtInteractivePromptForReaction（便宜、可测）；② 结构判定——读镜像 buffer 行判输入框形状；
	// ③ 兜底——永远在线的全屏镜像快照（即便反应引擎关闭，也已捕获 Stop 后的最终提示符渲染），
	// 去 ANSI 后跑同一组提示符就绪预测。任一命中即就绪。
	private async resolveInteractivePromptReadiness(
		entry: SessionEntry,
		requiresCodexStartupPromptReady = false,
	): Promise<TaskChatInputDeliveryReadiness> {
		const active = entry.active;
		if (!active) {
			return null;
		}
		if (requiresCodexStartupPromptReady && entry.summary.agentId === "codex") {
			// 首次交接不能走历史缓冲或静默兜底；初始化未结束时它们都可能产生假就绪。
			const screen = await entry.terminalStateMirror?.getScreenSnapshot();
			return screen && hasCodexStartupPromptReady(screen.lines.map((line) => line.text).join("\n"))
				? "prompt"
				: null;
		}
		if (this.claudeTrustStep.has(active)) return null;
		if (entry.summary.agentId === "antigravity") {
			return this.isAntigravityActiveProcessReadyForInteractiveInput(active) ? "prompt" : null;
		}
		const predicate = resolveTuiInteractivePromptPredicate(entry.summary.agentId);
		// 无 TUI 就绪预测的终端 agent（droid / kiro 等）：没有可门控的提示符信号，
		// 维持「立即投递」语义——否则会一律拖到 deadline 兜底才写，相对就绪门控前的即时写是回归。
		if (predicate === null) {
			return "immediate";
		}
		const boxGrammar = resolveTerminalInputBoxGrammar(entry.summary.agentId);
		// ① 快路径**只给尚未建模输入框结构的 agent**（codex / kimi）。
		//
		// 它读的是 outputReactionScanBuffer——一个 MAX_OUTPUT_REACTION_SCAN_BUFFER_CHARS 的滚动窗口，
		// processOutputReactionChunk 只追加、只从左截断，**从不按回合清空**。因此它是 scrollback 形状的
		// 证据、不是「当前屏」：一次真实 idle 提示符进了窗口后，只要后续输出还没把它挤出去，agent 正在
		// 输出 / 重绘期间也会被判成就绪，投递因而写进正在重绘的 TUI——正是本特性要消除的「粘贴了但 CR
		// 被吞、不发送」竞态（与下面视口通道刻意不看 scrollback 是同一条理由）。
		// 已建模输入框语法的 agent（claude）改由下面的结构判定负责：它读当前活动屏，天然没有这个陈旧窗口。
		// 结构判定不命中时仍有视口正则通道与 quiet / deadline 兜底，不会退化成永不投递。
		if (
			boxGrammar === null &&
			active.outputReactionScanBuffer !== null &&
			this.isAtInteractivePromptForReaction(entry)
		) {
			return "prompt";
		}
		const mirror = entry.terminalStateMirror;
		// ② 结构判定（对已建模输入框语法的 agent 优先于下面的正则通道）：直接读镜像 buffer，判「屏上
		// 存在一个被两条边界线夹住、且首行以提示符开头的区域」。
		//
		// 它买到的**不是**「字形无关」——语法里同样写死了 `❯`，Claude 再换提示符字符仍要改。买到的是：
		//   ① 精度：要求整个框的形状，而不是「屏上任何位置出现一个提示符字符」。正则通道会被
		//      agent 输出里偶然出现的提示符字符钓中，把投递写进正在出输出的非就绪窗口。
		//   ② 单点：同一份语法被就绪判定 / 让路判定 / Ctrl+S 取文共用，换版本时只改一处、且有测试钉住；
		//      旧结构下这套画法知识散在正则里，2026-08-08 的事故就是它悄悄失效了没人知道。
		//   ③ 成本：只遍历 rows 行，不走 serialize（后者同步阻塞整个事件循环）。
		// 正则通道保留在下面：对尚未建模输入框的 agent 仍是唯一判据。
		if (mirror && boxGrammar) {
			const screenSnapshot = await mirror.getScreenSnapshot();
			if (locateTerminalInputBox(screenSnapshot, boxGrammar) !== null) {
				// 读屏这只眼睛对这条会话管用——单调置位（见字段注释）。就绪判定与紧随其后的让路判定读的是
				// **两次**快照，中间 TUI 可能重绘掉整个框；这个置位正是让后者能把「这一帧读不出框」认成
				// 瞬态异常而不是结构性缺席的唯一依据。
				active.hasEverLocatedTerminalInputBoxOnScreen = true;
				return "prompt";
			}
		}
		if (mirror) {
			const serializeStartedAtMs = now();
			// 仅按当前视口（最后 rows 行）判定就绪——历史里早先出现过的提示符框会误判「当前屏」就绪，
			// 把投递写进正处于重绘/出输出的非就绪窗口，正是本特性要消除的「粘贴了但 CR 被吞、不发送」
			// 竞态。取 viewport 快照（scrollback: 0）而非全量 getSnapshot()：serialize 是同步阻塞整个
			// 事件循环的，全量最坏 2 万行，而本判定语义上只需要活动屏；stall 扫描每 15s 对每个长思考
			// 会话走到这里，全量序列化曾是低负载 TUI 卡顿的周期性尖峰来源。
			const snapshot = await mirror.getViewportSnapshot();
			const durationMs = now() - serializeStartedAtMs;
			if (durationMs >= MIRROR_VIEWPORT_READ_WARN_THRESHOLD_MS) {
				logTuiFreezeWarning(
					`[tui-freeze] mirror-serialize taskId=${entry.summary.taskId} kind=viewport durationMs=${durationMs} snapshotChars=${snapshot.snapshot.length}`,
				);
			}
			// takeLastLines + strip 对 viewport 快照是防御性 no-op 级处理，保持既有判定管线不变。
			const scan = stripAnsiAndControl(takeLastLines(snapshot.snapshot, snapshot.rows));
			if (predicate(scan)) {
				return "prompt";
			}
		}
		return null;
	}

	// 更新 summary.connectionRetry 并广播（驱动看板徽标 / 顶栏重试列表）。
	private applyConnectionRetryState(taskId: string, patch: RuntimeTaskConnectionRetry | null): void {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return;
		}
		const current = entry.summary.connectionRetry ?? null;
		if (current === null && patch === null) {
			return;
		}
		if (entry.active && (current === null) !== (patch === null)) {
			this.connectionRetryEpisodeGenerationByActiveProcess.set(
				entry.active,
				(this.connectionRetryEpisodeGenerationByActiveProcess.get(entry.active) ?? 0) + 1,
			);
		}
		const summary = updateSummary(entry, { connectionRetry: patch });
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
	}

	// 结束当前已开的 connection-drop reaction episode（清「重连中」徽标、停退避定时器、顺带清残留 connectionRetry）。
	// 翻入 user 回合（transitionToReview）与 park（parkTaskSessionAwaitingDispatchedBackgroundWork）共用：转换闸 /
	// isAgentTurnActive 只挡「新 episode 起不起」，对一个已 active 的 episode 必须显式 teardown 才会让位——否则
	// parked / 等审会话里仍跑着的 episode 会继续把续跑注入进去。engine 的 onUserTurnStart 即其 episode teardown 入口。
	private automaticFailureContinuationModalDeferral(taskId: string): string | null {
		const entry = this.entries.get(taskId);
		if (!entry) return null;
		return MODAL_USER_DECISION_TURN_KINDS.has(resolveSessionFacets(entry.summary).userTurnKind)
			? "waiting_for_user_decision"
			: null;
	}

	private automaticFailureContinuationSoftDeferral(taskId: string): string | null {
		return (
			this.automaticFailureContinuationModalDeferral(taskId) ??
			(this.isCodexDraftStashBlockingProgrammaticDelivery(taskId) ? "codex_draft_stash_in_progress" : null)
		);
	}

	private endActiveOutputReactionEpisode(
		entry: SessionEntry,
		taskId: string,
		preserveAutomaticRecoveryForModal = false,
	): void {
		// 提问、计划评审、权限和补充输入只暂停这一次发送。用户停止、交接和搁置仍取消整段恢复。
		if (preserveAutomaticRecoveryForModal) this.applyConnectionRetryState(taskId, null);
		else this.automaticFailureContinuationCoordinators.get(taskId)?.cancel("user_turn_or_session_handover");
		const active = entry.active;
		if (!active || active.outputReactionEngine === null || active.outputReactionSession === null) {
			return;
		}
		const ctx = this.buildOutputReactionContext(entry, "");
		if (ctx === null) {
			return;
		}
		active.outputReactionEngine.onUserTurnStart(
			ctx,
			active.outputReactionSession,
			this.buildOutputReactionActions(taskId),
		);
	}

	// 外部编排（RVF / 自研 Kanban）置 park：标记主 agent 正在等待自己以非 native 方式派发的后台工作完成、会被外部
	// 恢复，从而在它结束本轮发出裸 Stop 时结构性抑制误发的 ready-for-review 通知。同步顺序：①校验任务存在、有活跃
	// 会话且处于 agent 回合；②经 updateSummary metadata-only 写 sidecar（不携带 facet / state → {agent,live,null}
	// 三元组与 superRefine 护栏从不被触碰）；③设 suppressAutoRestartOnExit（park 中途真退出不自动重启、免丢上下文）；
	// ④结束已开的 reaction episode（闸只挡新 episode）；⑤emit 广播（sidecar 经现有 mergeTaskSessionSummaries 到 UI）。
	// 时序保证：编排层须 await 本调用 OK 再让 agent 结束这一轮——sidecar 同步写内存 entry.summary，hooks-api 在转换
	// 前读内存 getSummary，故随后的裸 Stop 必见 parked、被单一 to_review 闸抑制。幂等：已 parked 时刷新 label 但保留
	// 原 sinceMs（重复 park 不报错，便于编排重试）。
	parkTaskSessionAwaitingDispatchedBackgroundWork(
		taskId: string,
		options: { label?: string; owningCommandExecutionId?: string } = {},
	): { ok: true; summary: RuntimeTaskSessionSummary } | { ok: false; error: string } {
		const entry = this.entries.get(taskId);
		if (!entry || !entry.active) {
			return { ok: false, error: `Task "${taskId}" has no active agent session to park.` };
		}
		if (resolveSessionFacets(entry.summary).turnOwner !== "agent") {
			return { ok: false, error: `Task "${taskId}" is not in an agent turn and cannot be parked.` };
		}
		const label = options.label?.trim() || undefined;
		const previousPark = entry.summary.awaitingDispatchedBackgroundWork;
		if (options.owningCommandExecutionId && previousPark && !previousPark.owningCommandExecutionIds)
			return { ok: false, error: "会话已有其他后台等待，不能转移其所有权。" };
		const owningCommandExecutionIds = options.owningCommandExecutionId
			? [...new Set([...(previousPark?.owningCommandExecutionIds ?? []), options.owningCommandExecutionId])]
			: previousPark?.owningCommandExecutionIds;
		const sinceMs = entry.summary.awaitingDispatchedBackgroundWork?.sinceMs ?? now();
		const summary = updateSummary(entry, {
			...(!previousPark ? { parkedMainAgentTurnCompletion: null } : {}),
			awaitingDispatchedBackgroundWork: {
				sinceMs,
				...((!options.owningCommandExecutionId && previousPark?.owningCommandExecutionIds?.length) ||
				previousPark?.hasUnownedBackgroundWorkWait
					? { hasUnownedBackgroundWorkWait: true }
					: {}),
				...(label ? { label } : {}),
				...(owningCommandExecutionIds ? { owningCommandExecutionIds } : {}),
			},
		});
		entry.suppressAutoRestartOnExit = true;
		this.endActiveOutputReactionEpisode(entry, taskId);
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		return { ok: true, summary: cloneSummary(summary) };
	}

	// 清 park（resume / 显式兜底 / onExit 对称清理共用，单一幂等 sink）。未 parked 即 no-op、返回当前 summary。
	// 清标经 updateSummary metadata-only 写 null（同 connectionRetry 清标，facet 三元组不变），并复位
	// suppressAutoRestartOnExit=false 恢复正常重启语义（park 期的真退出已在 onExit 的 shouldAutoRestart 处被
	// parked / wasSuppressed 守卫拦下，此处复位只影响 resume 后的后续退出）。
	unparkTaskSession(taskId: string, owningCommandExecutionId?: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		if (!isParkedAwaitingDispatchedBackgroundWork(entry.summary)) {
			return cloneSummary(entry.summary);
		}
		const previousPark = entry.summary.awaitingDispatchedBackgroundWork;
		if (owningCommandExecutionId && !previousPark?.owningCommandExecutionIds?.includes(owningCommandExecutionId))
			return cloneSummary(entry.summary);
		const remainingOwners = previousPark?.owningCommandExecutionIds?.filter((id) => id !== owningCommandExecutionId);
		const summary = updateSummary(entry, {
			awaitingDispatchedBackgroundWork:
				previousPark &&
				owningCommandExecutionId &&
				(remainingOwners?.length || previousPark.hasUnownedBackgroundWorkWait)
					? { ...previousPark, owningCommandExecutionIds: remainingOwners }
					: null,
		});
		entry.suppressAutoRestartOnExit = summary.awaitingDispatchedBackgroundWork != null;
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	// 把一次会话回收的可审计结果写回 summary sidecar。UI 的「会话已被回收」标注读它——用户重进任务
	// 时必须看到明确说明（含 worktree / 提交 / 消息历史均保留），而不是一个空终端让人误以为只是加载慢。
	// metadata-only 补丁：不携带 facet / state，回收本身造成的活性变化由各自的停止路径写。
	applyAgentSessionReclamationOutcome(
		taskId: string,
		outcome: RuntimeAgentSessionReclamationOutcome,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		const summary = updateSummary(entry, { agentSessionRuntimeReclamationOutcome: outcome });
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	// 某任务当前是否 parked + park 元数据（源自内存 entry.summary 的 sidecar）。RVF is-parked 查询用。
	getAwaitingDispatchedBackgroundWork(taskId: string): {
		parked: boolean;
		label: string | null;
		sinceMs: number | null;
	} {
		const entry = this.entries.get(taskId);
		const sidecar = entry?.summary.awaitingDispatchedBackgroundWork ?? null;
		if (sidecar == null) {
			return { parked: false, label: null, sinceMs: null };
		}
		return { parked: true, label: sidecar.label ?? null, sinceMs: sidecar.sinceMs };
	}

	// 手动「立即续跑」：对指定任务（若仍在连接重试）强制注入一次续跑。
	// 返回实际触发的任务 id（命中且正在重试的）。
	continueConnectionRetrySessions(taskIds: readonly string[]): string[] {
		const triggered: string[] = [];
		for (const taskId of taskIds) {
			const coordinator = this.automaticFailureContinuationCoordinators.get(taskId);
			if (coordinator && isAutomaticAgentFailureContinuationActive(coordinator.snapshot())) {
				void coordinator.attempt(true);
				triggered.push(taskId);
				continue;
			}
			const entry = this.entries.get(taskId);
			const active = entry?.active;
			if (!entry || !active || active.outputReactionEngine === null || active.outputReactionSession === null) {
				continue;
			}
			if ((entry.summary.connectionRetry ?? null) === null) {
				continue;
			}
			const ctx = this.buildOutputReactionContext(entry, "");
			if (ctx === null) {
				continue;
			}
			active.outputReactionEngine.triggerContinueNow(
				ctx,
				active.outputReactionSession,
				this.buildOutputReactionActions(taskId),
			);
			triggered.push(taskId);
		}
		return triggered;
	}

	// 手动「移出列表 / 停止重试」：对指定任务（若仍在连接重试）结束 episode、清除重连状态。
	// 软移除——之后若再检测到新的瞬时连接错误，仍会重新进入一次新 episode。
	// 返回实际被移出的任务 id（命中且正在重试的）。
	dismissConnectionRetrySessions(taskIds: readonly string[]): string[] {
		const dismissed: string[] = [];
		for (const taskId of taskIds) {
			const coordinator = this.automaticFailureContinuationCoordinators.get(taskId);
			if (coordinator && isAutomaticAgentFailureContinuationActive(coordinator.snapshot())) {
				coordinator.cancel("user_stopped");
				dismissed.push(taskId);
				continue;
			}
			const entry = this.entries.get(taskId);
			const active = entry?.active;
			if (!entry || !active || active.outputReactionEngine === null || active.outputReactionSession === null) {
				continue;
			}
			if ((entry.summary.connectionRetry ?? null) === null) {
				continue;
			}
			const ctx = this.buildOutputReactionContext(entry, "");
			if (ctx === null) {
				continue;
			}
			active.outputReactionEngine.triggerDismiss(
				ctx,
				active.outputReactionSession,
				this.buildOutputReactionActions(taskId),
			);
			dismissed.push(taskId);
		}
		return dismissed;
	}

	// 当前正处于连接重试的任务 id 列表（summary.connectionRetry 非空）。
	listConnectionRetryTaskIds(): string[] {
		const ids: string[] = [];
		for (const [taskId, entry] of this.entries.entries()) {
			if ((entry.summary.connectionRetry ?? null) !== null) {
				ids.push(taskId);
			}
		}
		return ids;
	}

	private hasLiveOutputListener(entry: SessionEntry): boolean {
		for (const listener of entry.listeners.values()) {
			if (listener.onOutput) {
				return true;
			}
		}
		return false;
	}

	onSummary(listener: (summary: RuntimeTaskSessionSummary) => void): () => void {
		this.summaryListeners.add(listener);
		return () => {
			this.summaryListeners.delete(listener);
		};
	}

	// Claude 的 Esc 中断（含拒绝模态后中断）不发 hook、也不广播 summary，观察器没有理由去读转录，中断标记就会
	// 一直躺在那里直到下一次真实输入（届时已过时）。人在 Claude 的 agent 回合或模态待答中按键时，按固定的两拍
	// 请求一次转录读取；读取本身只看新追加的字节，判据仍是转录里的中断标记，按键只是唤醒。
	onClaudeCodeUserInterruptionProbeRequested(listener: (summary: RuntimeTaskSessionSummary) => void): () => void {
		this.claudeCodeUserInterruptionProbeListeners.add(listener);
		return () => {
			this.claudeCodeUserInterruptionProbeListeners.delete(listener);
		};
	}

	private scheduleClaudeCodeUserInterruptionProbes(entry: SessionEntry): void {
		const taskId = entry.summary.taskId;
		const facets = resolveSessionFacets(entry.summary);
		if (
			entry.summary.agentId !== "claude" ||
			!(
				facets.turnOwner === "agent" ||
				CLAUDE_CODE_MODAL_USER_TURN_KINDS_CLEARED_BY_USER_INTERRUPTION.has(facets.userTurnKind)
			)
		)
			return;
		for (const timer of this.claudeCodeUserInterruptionProbeTimersByTaskId.get(taskId) ?? []) clearTimeout(timer);
		const active = entry.active;
		const timers = CLAUDE_CODE_USER_INTERRUPTION_PROBE_DELAYS_MS.map((delayMs) => {
			const timer = setTimeout(() => {
				const current = this.entries.get(taskId);
				if (!current?.active || current.active !== active) return;
				for (const listener of this.claudeCodeUserInterruptionProbeListeners)
					listener(cloneSummary(current.summary));
			}, delayMs);
			timer.unref?.();
			return timer;
		});
		this.claudeCodeUserInterruptionProbeTimersByTaskId.set(taskId, timers);
	}

	// taskIdsAwaitingHostedSessionAdoption：agent session PTY host 里仍有会话、随后将由
	// adoptHostedTerminalPtySessionsAfterRuntimeRestart 尝试接管的 taskId。它们照常重建（接管失败时就是这份归零结果），
	// 只是不记「无法认领」告警，并留存盘上原文供接管时挑选 summary。
	hydrateFromRecord(
		record: Record<string, RuntimeTaskSessionSummary>,
		taskIdsAwaitingHostedSessionAdoption: ReadonlySet<string> = new Set(),
	): void {
		for (const [taskId, summary] of Object.entries(record)) {
			const retired = isHomeAgentSessionId(taskId);
			const awaitsHostedSessionAdoption = taskIdsAwaitingHostedSessionAdoption.has(taskId);
			const hydratedSummary = reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess(summary, {
				logsReconciliation: !retired && !awaitsHostedSessionAdoption,
				runtimeLossObservedAtMs: !retired && !awaitsHostedSessionAdoption ? now() : undefined,
			});
			if (retired) {
				const stored = this.retiredHomeAgentSummaries.get(taskId);
				if (!stored || stored.updatedAt <= summary.updatedAt)
					this.retiredHomeAgentSummaries.set(taskId, hydratedSummary);
				continue;
			}
			if (awaitsHostedSessionAdoption) {
				this.persistedSummariesOfTaskIdsAwaitingHostedSessionAdoption.set(taskId, cloneSummary(summary));
			}
			// 已有条目但没有活进程（例如用户先打开过这个会话的终端面板）：沿用它的订阅者与终端镜像，
			// 否则已连上的面板挂在被替换掉的旧条目上，收不到之后的状态与输出。
			const previous = this.entries.get(taskId);
			const carried = previous && previous.active === null ? previous : null;
			const entry: SessionEntry = {
				summary: cloneSummary(hydratedSummary),
				active: null,
				terminalStateMirror: carried?.terminalStateMirror ?? null,
				terminalStateMirrorRetirementCount:
					(previous?.terminalStateMirrorRetirementCount ?? 0) +
					(previous?.terminalStateMirror && !carried ? 1 : 0),
				listenerIdCounter: carried?.listenerIdCounter ?? 1,
				listeners: carried?.listeners ?? new Map(),
				restartRequest: null,
				suppressAutoRestartOnExit: false,
				consecutiveFailedFastExitAutoRestartCount: 0,
				recentAutoRestartTimestampsWithinRollingHour: [],
				pendingAutoRestartBackoffTimer: null,
				pendingAutoRestart: null,
				autoRestartCancellationGeneration: 0,
				pendingAntigravitySeededStartupPromptForAutoRestart: null,
				harnessBackgroundSessionReclaimWatchState: createIdleHarnessBackgroundSessionReclaimWatchState(),
				lastStallLoggedAt: null,
			};
			this.entries.set(taskId, entry);
			if (!awaitsHostedSessionAdoption && taskId === summary.taskId)
				this.restorePendingForkPrompt(entry, carried?.summary.warningMessage);
		}
		for (const taskId of Object.keys(record)) {
			const entry = this.entries.get(taskId);
			if (entry) for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(entry.summary));
		}
		if (
			Object.keys(record).some(
				(taskId) => this.entries.get(taskId)?.summary.taskConversationSessionNativeIdentityRecovery,
			)
		)
			this.ensureStallScanRunning();
	}

	private restorePendingForkPrompt(entry: SessionEntry, previousWarning?: string | null) {
		const fork = restoreAntigravityForkPrompt(
			this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId,
			entry.summary,
		);
		if (!fork) return;
		entry.pendingAntigravityForkPromptForResume = fork.pending;
		entry.summary.warningMessage = fork.warningMessage;
		// PTY 面板不渲染摘要告警。恢复固定提示，避免空快照触发访问时静默续跑。
		if (!entry.terminalStateMirror || previousWarning !== fork.warningMessage) showForkPromptHint(entry, fork.hint);
	}

	// 热重启接管：把 agent session PTY host 里仍在跑（或在 runtime 缺席期间刚退出）的会话装回本 manager。
	// 调用方必须在 runtime listen 之前完成：浏览器先连上会看到「无活进程」的卡片并触发前端自动续跑，起出第二个 agent。
	async adoptHostedTerminalPtySessionsAfterRuntimeRestart(
		adoptionCandidates: readonly HostedTerminalPtySessionAdoptionCandidate[],
	): Promise<HostedTerminalPtySessionAdoptionOutcome[]> {
		const adoptionOutcomes: HostedTerminalPtySessionAdoptionOutcome[] = [];
		for (const adoptionCandidate of adoptionCandidates) {
			adoptionOutcomes.push(await this.adoptOneHostedTerminalPtySessionAfterRuntimeRestart(adoptionCandidate));
		}
		return adoptionOutcomes;
	}

	private refuseHostedTerminalPtySessionAdoption(
		adoptionCandidate: HostedTerminalPtySessionAdoptionCandidate,
		refusalReason: string,
	): HostedTerminalPtySessionAdoptionOutcome {
		adoptionCandidate.terminateHostedTerminalPtyProcessAfterRefusedAdoption();
		// 拒绝接管时只恢复独立落盘的待发记录，不能从被拒的接管快照推断尚未投递。
		const entry = this.entries.get(adoptionCandidate.taskId);
		if (entry && !entry.active && entry.summary.taskId === adoptionCandidate.taskId)
			this.restorePendingForkPrompt(entry);
		logTuiFreezeWarning(
			`[hosted-session-adoption] refused taskId=${adoptionCandidate.taskId} pid=${adoptionCandidate.pid} reason=${refusalReason}`,
		);
		return { taskId: adoptionCandidate.taskId, adoptionOutcome: "refused_and_terminated", refusalReason };
	}

	private async adoptOneHostedTerminalPtySessionAfterRuntimeRestart(
		adoptionCandidate: HostedTerminalPtySessionAdoptionCandidate,
	): Promise<HostedTerminalPtySessionAdoptionOutcome> {
		const taskId = adoptionCandidate.taskId;
		if (isHomeAgentSessionId(taskId))
			return this.refuseHostedTerminalPtySessionAdoption(adoptionCandidate, HOME_AGENT_RETIRED_EXECUTION_ERROR);
		const entry = this.ensureEntry(taskId);
		const persistedSummary = this.persistedSummariesOfTaskIdsAwaitingHostedSessionAdoption.get(taskId) ?? null;
		this.persistedSummariesOfTaskIdsAwaitingHostedSessionAdoption.delete(taskId);
		if (entry.active !== null) {
			return this.refuseHostedTerminalPtySessionAdoption(adoptionCandidate, "task already has an active session");
		}
		const parsedAdoptionRecord = parseTerminalSessionAdoptionRecord(adoptionCandidate.terminalSessionAdoptionRecord);
		const summaryChoice = chooseTaskSessionSummaryForHostedSessionAdoption({
			parsedAdoptionRecord,
			persistedSummary,
			summaryOfHydratedEntry: entry.summary,
			hostReportedPid: adoptionCandidate.pid,
			hostReportedSpawnedAtEpochMs: adoptionCandidate.spawnedAtEpochMs,
		});
		if (summaryChoice.kind === "refused") {
			return this.refuseHostedTerminalPtySessionAdoption(adoptionCandidate, summaryChoice.refusalReason);
		}
		const adoptionRecord =
			parsedAdoptionRecord.kind === "usable_adoption_record" ? parsedAdoptionRecord.adoptionRecord : null;
		const carriedFields = adoptionRecord?.carriedActiveProcessStateFields ?? null;
		const agentId = summaryChoice.summary.agentId;
		const adoptsTaskAgentSession = adoptionCandidate.hostedSessionKind === "task_agent_session" && agentId !== null;
		const antigravityIncarnation =
			adoptsTaskAgentSession && agentId === "antigravity" ? summaryChoice.summary.runtimeSessionIncarnationId : null;
		const antigravityCatchUp: {
			latestStatus?: AntigravityTerminalStatus;
			sawConversation: boolean;
			sawExplicitCycleModeSignal: boolean;
		} = {
			sawConversation: false,
			sawExplicitCycleModeSignal: false,
		};
		const terminalProtocolFilterOptions = {
			interceptOscColorQueries: true,
			suppressScrollbackErasure:
				// 旧 runtime 留下的 Kimi 抑制策略也要纠正，追赶与实时输出共用此选项。
				agentId === "kimi"
					? false
					: (adoptionRecord?.rederivationInputs.suppressScrollbackErasure ?? adoptsTaskAgentSession),
			suppressDeviceAttributeQueries:
				adoptionRecord?.rederivationInputs.suppressDeviceAttributeQueries ?? agentId === "droid",
		};
		// 计划内 handover 留下的屏幕 checkpoint：可用时 mirror 从它起步、只追赶 checkpoint 之后的字节（屏幕与 scrollback
		// 原样延续，不必让 TUI 重绘）；不可用（崩溃路径、或缺席期间输出超过了环形缓冲容量）时从环形缓冲起点重放。
		let plannedHandoverTerminalMirrorCheckpoint = resolvePlannedHandoverTerminalMirrorCheckpointUsableForAdoption({
			adoptionRecord,
			retainedOutputStartByteOffset: adoptionCandidate.retainedOutputStartByteOffset,
			outputEndByteOffset: adoptionCandidate.outputEndByteOffset,
		});
		let terminalModeRestoreSource = plannedHandoverTerminalMirrorCheckpoint
			? "planned_handover_checkpoint"
			: "unknown";
		// 追赶字节是历史输出：mirror 照常吃下以还原屏幕，但其中的终端查询（DA / CPR / OSC10/11）绝不能再应答给 agent。
		// mirror 的写入是异步排队的，所以应答开关要等追赶字节全部应用完才打开。
		let terminalStateMirrorMayAnswerTerminalQueries = false;
		const createAdoptedTerminalStateMirror = (cols: number, rows: number) =>
			new TerminalStateMirror(cols, rows, {
				onTerminalModesRecovered: () => {
					terminalModeRestoreSource = "native_mode_initialization";
					logTuiFreezeWarning(
						`[hosted-session-adoption] terminal-modes-recovered taskId=${taskId} source=${terminalModeRestoreSource}`,
					);
					if (adoptedSessionInstalled) this.publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId);
				},
				onInputResponse: (data) => {
					if (!terminalStateMirrorMayAnswerTerminalQueries || !entry.active || this.hasLiveOutputListener(entry)) {
						return;
					}
					this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "terminal_protocol_reply", data);
				},
			});
		let terminalStateMirror = createAdoptedTerminalStateMirror(
			plannedHandoverTerminalMirrorCheckpoint?.cols ?? adoptionCandidate.cols,
			plannedHandoverTerminalMirrorCheckpoint?.rows ?? adoptionCandidate.rows,
		);
		if (plannedHandoverTerminalMirrorCheckpoint !== null) {
			terminalStateMirror.applyOutput(
				Buffer.from(plannedHandoverTerminalMirrorCheckpoint.serializedTerminalMirrorSnapshot, "utf8"),
			);
			terminalStateMirror.resize(adoptionCandidate.cols, adoptionCandidate.rows);
		}
		const catchUpTerminalProtocolFilter = createTerminalProtocolFilterState(terminalProtocolFilterOptions);
		const liveOutputChunksArrivedBeforeInstall: Buffer[] = [];
		let exitEventArrivedBeforeInstall: PtyExitEvent | null = null;
		let adoptedSessionInstalled = false;
		let adoptedHandle: TerminalPtyProcessHandle | null = null;
		let kimiStartupCatchUpOutputText = "";
		const kimiCatchUpOutputUtf8StreamDecoder = new StringDecoder("utf8");
		const handleAdoptedLiveOutput = (chunk: Buffer): void => {
			if (!adoptedSessionInstalled) {
				liveOutputChunksArrivedBeforeInstall.push(chunk);
				if (
					liveOutputChunksArrivedBeforeInstall.length >
					MAX_LIVE_OUTPUT_CHUNKS_BUFFERED_BEFORE_ADOPTED_SESSION_INSTALL
				) {
					liveOutputChunksArrivedBeforeInstall.shift();
				}
				return;
			}
			if (adoptsTaskAgentSession) {
				this.processTaskAgentPtyOutputChunk(taskId, entry, chunk);
				if (this.codexDraftStashRecoveryTaskIds.has(taskId)) void this.resumeCodexDraftStashRetainedInput(taskId);
			} else {
				this.processShellPtyOutputChunk(entry, chunk);
			}
		};
		const handleAdoptedExit = (event: PtyExitEvent): void => {
			if (!adoptedSessionInstalled) {
				exitEventArrivedBeforeInstall = event;
				return;
			}
			const currentEntry = this.entries.get(taskId);
			const currentActive = currentEntry?.active;
			// 换代身份守卫，同 startTaskSession。
			if (!currentEntry || !currentActive || currentActive.session !== adoptedHandle) {
				return;
			}
			if (adoptsTaskAgentSession) {
				this.finalizeTaskAgentPtyProcessExit(taskId, currentEntry, currentActive, event);
			} else {
				this.finalizeShellPtyProcessExit(currentEntry, currentActive, event);
			}
		};
		try {
			adoptedHandle = await adoptionCandidate.adoptHostedTerminalPtyProcess({
				...(plannedHandoverTerminalMirrorCheckpoint !== null
					? { fromOutputByteOffset: plannedHandoverTerminalMirrorCheckpoint.outputByteOffsetCoveredBySnapshot }
					: {}),
				onCatchUpOutputGap: async () => {
					// listing 只用于预判；attach 的真实偏移才决定能否续流。缺段时清空旧屏幕并启用既有重绘路径。
					antigravityCatchUp.latestStatus = undefined;
					antigravityCatchUp.sawConversation = false;
					antigravityCatchUp.sawExplicitCycleModeSignal = false;
					await terminalStateMirror.getScreenSnapshot();
					terminalStateMirror.dispose();
					terminalStateMirror = createAdoptedTerminalStateMirror(adoptionCandidate.cols, adoptionCandidate.rows);
					plannedHandoverTerminalMirrorCheckpoint = null;
				},
				onCatchUpOutputStart: ({ startByteOffset, terminalModeReplayState }) => {
					if (plannedHandoverTerminalMirrorCheckpoint !== null) return;
					if (terminalModeReplayState !== undefined) {
						terminalStateMirror.applyOutput(
							serializeHostedSessionTerminalModes(terminalModeReplayState.terminalModes),
						);
						const continuation = filterTerminalProtocolOutput(
							catchUpTerminalProtocolFilter,
							Buffer.from(terminalModeReplayState.parserContinuationHex, "hex"),
							{},
						);
						if (continuation.length > 0) terminalStateMirror.applyOutput(continuation);
						terminalModeRestoreSource = "host_terminal_mode_checkpoint";
					} else if (startByteOffset === 0) {
						terminalModeRestoreSource = "complete_output_replay";
					} else {
						terminalStateMirror.markTerminalModesUnknownUntilReinitialized();
						terminalModeRestoreSource = "unknown_awaiting_native_initialization_or_checkpoint";
					}
				},
				onCatchUpOutput: (bytes) => {
					const filteredCatchUpBytes = filterTerminalProtocolOutput(catchUpTerminalProtocolFilter, bytes, {
						consumeTerminalTitle: antigravityIncarnation
							? (title) => {
									const status = readAntigravityTerminalStatus(title, antigravityIncarnation);
									if (!status) return false;
									const previousStatus = antigravityCatchUp.latestStatus;
									const resolvedNativeSessionId =
										status.nativeSessionId === undefined
											? previousStatus?.nativeSessionId
											: status.nativeSessionId;
									const resolvedCycleMode =
										typeof status.nativeSessionId === "string"
											? status.nativeSessionId === previousStatus?.nativeSessionId
												? (status.cycleMode ?? previousStatus?.cycleMode ?? null)
												: status.cycleMode
											: status.nativeSessionId === null
												? null
												: (previousStatus?.cycleMode ?? null);
									// event 与 nativeSessionId 沿用最近明确上报值（避免 authenticating 丢掉前序 idle - 的 null），
									// terminalState 始终取最新帧（确保 idle <old> 后紧接 initializing <new> 保持未就绪）；
									// cycleMode 仅在携带明确会话 ID 的帧上推进，避免无身份帧把旧会话模式错拼改写。
									antigravityCatchUp.latestStatus = {
										event: status.event ?? previousStatus?.event ?? null,
										terminalState: status.terminalState,
										nativeSessionId: resolvedNativeSessionId,
										backgroundWork: status.backgroundWork ?? previousStatus?.backgroundWork ?? null,
										cycleMode: resolvedCycleMode,
									};
									antigravityCatchUp.sawConversation ||= typeof status.nativeSessionId === "string";
									antigravityCatchUp.sawExplicitCycleModeSignal ||=
										status.cycleMode !== null && status.cycleMode !== "default";
									return true;
								}
							: undefined,
					});
					if (filteredCatchUpBytes.byteLength > 0) {
						terminalStateMirror.applyOutput(filteredCatchUpBytes);
						if (agentId === "kimi") {
							kimiStartupCatchUpOutputText =
								`${kimiStartupCatchUpOutputText}${kimiCatchUpOutputUtf8StreamDecoder.write(filteredCatchUpBytes)}`.slice(
									-MAX_WORKSPACE_TRUST_BUFFER_CHARS,
								);
						}
					}
				},
				onData: handleAdoptedLiveOutput,
				onExit: handleAdoptedExit,
			});
		} catch (error) {
			terminalStateMirror.dispose();
			return this.refuseHostedTerminalPtySessionAdoption(
				adoptionCandidate,
				`output stream attach failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const caughtUpScreen = await terminalStateMirror.getScreenSnapshot();
		const screenTextAfterCatchUp = caughtUpScreen.lines
			.map((line, index) => (index === 0 || (agentId === "claude" && line.isWrapped) ? "" : "\n") + line.text)
			.join("");
		terminalStateMirrorMayAnswerTerminalQueries = true;
		let adoptedCodexControlHostCleanup: (() => Promise<void>) | null = null;
		const adoptedCodexControlEndpoint = summaryChoice.summary.codexNativeSessionControlEndpoint;
		if (adoptedCodexControlEndpoint) {
			try {
				adoptedCodexControlHostCleanup =
					(await this.terminalSessionManagerOptions.restoreCodexNativeSessionControlHostCleanupAfterRuntimeRestart?.(
						adoptedCodexControlEndpoint,
					)) ?? null;
			} catch (error) {
				logTuiFreezeWarning(`接管原生控制宿主清理失败 taskId=${taskId}：${String(error)}`);
			}
		}
		if (this.entries.get(taskId)?.active != null) {
			adoptedHandle.stop({ force: true });
			terminalStateMirror.dispose();
			return {
				taskId,
				adoptionOutcome: "refused_and_terminated",
				refusalReason: "task got an active session during adoption",
			};
		}
		const outputReactionEngine =
			adoptsTaskAgentSession &&
			agentId !== null &&
			(adoptionRecord?.rederivationInputs.outputReactionEngineWasActive ?? true)
				? (() => {
						const engine = getDefaultOutputReactionEngine();
						return engine.isActiveFor(agentId) ? engine : null;
					})()
				: null;
		// 用追赶后的屏幕预热实质输出记忆：接管后的 resize 重绘与追赶重放里的旧内容都不是「agent 刚刚产出」，
		// 守住 lastSubstantiveOutputAt「默认不推进」。
		const agentOutputSubstanceMemory = createAgentOutputSubstanceMemory();
		detectFreshSubstantiveAgentOutputFromStripped(agentOutputSubstanceMemory, screenTextAfterCatchUp);
		const outputTransitionDetection =
			adoptsTaskAgentSession && agentId !== null ? resolveAgentOutputTransitionDetectionForAgentId(agentId) : {};
		const carriedUncommittedInputTurnSequence =
			typeof carriedFields?.lastUncommittedInputTurnSequence === "number"
				? carriedFields.lastUncommittedInputTurnSequence
				: null;
		const adoptedInputBoxOccupancyTracker = createTerminalInputBoxOccupancyTrackerState("unknown");
		if (
			carriedUncommittedInputTurnSequence !== null &&
			carriedUncommittedInputTurnSequence === (summaryChoice.summary.agentResponseGenerationTurnSequence ?? 0)
		) {
			// 热接管保留旧运行时已确认的本回合未发草稿保护，同时维持 unknown 空基线语义；
			// 置位非空白标记以便 Claude / Codex / Antigravity 在用户清框后仍可经 3 拍读屏空框自愈。
			adoptedInputBoxOccupancyTracker.hasUncommittedInputFromInputSideByteTracking = true;
			adoptedInputBoxOccupancyTracker.compositionHasEverContainedNonWhitespaceCharacterFromInputSideByteTracking = true;
			// 接管前按过什么键已不可知，按光标移动过处理；接管后的第一块输出必然晚于那次输入。
			adoptedInputBoxOccupancyTracker.cursorMayHaveLeftEndWithinCurrentComposition = true;
			adoptedInputBoxOccupancyTracker.lastInputAtEpochMs = carriedFields?.lastUserInputAt ?? null;
			adoptedInputBoxOccupancyTracker.outputChunkArrivalSequenceNumberAtLastContentInput = 0;
		}
		const active: ActiveProcessState = {
			session: adoptedHandle,
			workspaceTrustBuffer:
				agentId === "kimi"
					? `${carriedFields?.workspaceTrustBuffer ?? ""}${kimiStartupCatchUpOutputText}`.slice(
							-MAX_WORKSPACE_TRUST_BUFFER_CHARS,
						)
					: (carriedFields?.workspaceTrustBuffer ??
						(agentId === "claude" &&
						(summaryChoice.summary.startupBlocker ||
							(!carriedFields &&
								hasClaudeTrustStartupEvidence(screenTextAfterCatchUp) &&
								isClaudeTrustMenuVisible(screenTextAfterCatchUp)))
							? ""
							: null)),
			cols: adoptionCandidate.cols,
			rows: adoptionCandidate.rows,
			// 追赶末尾的未完成序列必须由实时输出续接。
			terminalProtocolFilter: catchUpTerminalProtocolFilter,
			onSessionCleanup: adoptedCodexControlHostCleanup,
			deferredStartupPromptText: carriedFields?.deferredStartupPromptText ?? null,
			detectOutputTransition: outputTransitionDetection.detectOutputTransition ?? null,
			shouldInspectOutputForTransition: outputTransitionDetection.shouldInspectOutputForTransition ?? null,
			awaitingCodexPromptAfterEnter: carriedFields?.awaitingCodexPromptAfterEnter ?? false,
			autoConfirmedWorkspaceTrust: carriedFields?.autoConfirmedWorkspaceTrust ?? false,
			// 热接管严格继承接管记录中已冻结的授权决定，缺省（旧版记录）保守按 false 处理，
			// 绝不拿 summary.workspacePath 重算（避免 --cd 覆盖到外部目录时被误授权自动回车）。
			autoConfirmWorkspaceTrustAllowed: carriedFields?.autoConfirmWorkspaceTrustAllowed === true,
			workspaceTrustConfirmTimer: null,
			startupReadinessDeadlineAt: carriedFields?.startupReadinessDeadlineAt ?? null,
			startupReadinessTimer: null,
			outputReactionEngine,
			outputReactionSession:
				outputReactionEngine !== null && agentId !== null ? outputReactionEngine.createSessionState(agentId) : null,
			outputReactionScanBuffer: outputReactionEngine !== null ? "" : null,
			outputReactionAttemptTimer: null,
			pendingOutputAnalysisText: "",
			outputAnalysisFlushTimer: null,
			lastUserInputAt: carriedFields?.lastUserInputAt ?? null,
			lastUserPresenceAt: carriedFields?.lastUserPresenceAt ?? null,
			lastUncommittedInputTurnSequence:
				carriedUncommittedInputTurnSequence !== null &&
				carriedUncommittedInputTurnSequence === (summaryChoice.summary.agentResponseGenerationTurnSequence ?? 0)
					? carriedUncommittedInputTurnSequence
					: null,
			agentOutputSubstanceMemory,
			lastSubstantiveOutputAnalysisAt: null,
			deferredSubstantiveOutputAnalysisText: "",
			deferredSubstantiveOutputAnalysisTimer: null,
			suppressSubstantiveOutputUntilContinues: carriedFields?.suppressSubstantiveOutputUntilContinues ?? false,
			taskChatInputDeliveryTimer: null,
			interceptRestorationHarnessGeneratedTaskNotificationsUntilFirstExplicitUserTurnEnds:
				carriedFields?.interceptRestorationHarnessGeneratedTaskNotificationsUntilFirstExplicitUserTurnEnds ?? false,
			taskChatInputDeliveryGeneration: 0,
			submitConfirmTimer: null,
			submitConfirmGeneration: 0,
			ptyOutputChunkArrivalSequenceNumber: 0,
			programmaticDeliveryReceipt: null,
			// 接管前的输入字节没有重放进账本；必须保留未知态，直到观察到明确提交或清空（已确认的本回合草稿闩随上文恢复）。
			inputBoxOccupancyTracker: adoptedInputBoxOccupancyTracker,
			hasEverLocatedTerminalInputBoxOnScreen: carriedFields?.hasEverLocatedTerminalInputBoxOnScreen ?? false,
			terminalSessionIncarnationToken: randomUUID(),
			terminalSessionIncarnationSpawnedAtEpochMs: adoptionCandidate.spawnedAtEpochMs,
			establishedProgressInThisIncarnation: carriedFields?.establishedProgressInThisIncarnation === true,
			...(antigravityIncarnation
				? {
						antigravityNativeConversationObserved:
							carriedFields?.antigravityNativeConversationObserved === true ||
							antigravityCatchUp.sawConversation,
						antigravityLastTerminalState:
							carriedFields?.antigravityLastTerminalState ??
							(carriedFields?.antigravityNativeConversationObserved === true ||
							antigravityCatchUp.sawConversation ||
							summaryChoice.summary.agentNativeConversationSessionIdentity?.nativeSessionId
								? resolveSessionFacets(summaryChoice.summary).turnOwner === "user"
									? "idle"
									: null
								: null),
						antigravityNativeBackgroundWorkObservation:
							readAntigravityNativeBackgroundWorkObservationFromCarriedFields(carriedFields),
						antigravityPendingAskQuestionAnchor: null,
						antigravityHighestObservedStepIndex: undefined,
						antigravityHighestTurnProgressionStepIndex: undefined,
						antigravityObservedTailStepIndices: undefined,
						deferredAntigravityPendingAskQuestion: null,
						antigravityStartupContext: carriedFields?.antigravityStartupContext && {
							...carriedFields.antigravityStartupContext,
							...(antigravityCatchUp.sawExplicitCycleModeSignal
								? { observedExplicitCycleModeSignal: true }
								: {}),
						},
					}
				: {}),
			inFlightHookToolCallCount:
				resolveSessionFacets(summaryChoice.summary).turnOwner === "agent"
					? (summaryChoice.summary.activeBackgroundWork?.inFlightToolCallCount ?? 0)
					: 0,
			// Antigravity 的副代理计数来自原生 antigravityNativeBackgroundWorkObservation（已由 carriedFields 恢复），
			// 不再反填进 hook 计数，避免接管后原生计数与 hook 计数双计并在归零后残留幽灵 1。
			activeHookSubagentCount:
				agentId !== "antigravity" && resolveSessionFacets(summaryChoice.summary).turnOwner === "agent"
					? (summaryChoice.summary.activeBackgroundWork?.runningSubagentCount ?? 0)
					: 0,
			hasLiveShellToolProcess:
				resolveSessionFacets(summaryChoice.summary).turnOwner === "agent"
					? Boolean(summaryChoice.summary.activeBackgroundWork?.hasLiveShellToolProcess)
					: false,
			lastShellToolProcessProbeAtMs: null,
			kanbanAssignedCursorAgentChatFirstPromptPersistenceWatch:
				carriedFields?.kanbanAssignedCursorAgentChatFirstPromptPersistenceWatch ?? null,
			recentlyAppliedHookEventDeliveryIdempotencyKeys:
				readRecentlyAppliedHookEventDeliveryIdempotencyKeysFromCarriedFields(carriedFields),
		};
		entry.summary = cloneSummary(summaryChoice.summary);
		entry.active = active;
		if (agentId === "claude" && entry.summary.startupBlocker) {
			this.claudeTrustStep.set(active, "manual");
			active.autoConfirmWorkspaceTrustAllowed = false;
		}
		if (agentId === "kimi") {
			// 追赶末尾可能只有省略号的前几个字节，必须由实时输出接续同一个解码器。
			this.agentOutputUtf8StreamDecoderByActiveProcess.set(active, kimiCatchUpOutputUtf8StreamDecoder);
		}
		this.setTerminalStateMirror(entry, terminalStateMirror);
		entry.restartRequest = null;
		if (antigravityCatchUp.latestStatus) {
			this.applyAntigravityTerminalStatus(entry, antigravityCatchUp.latestStatus, true);
		}
		this.syncActiveBackgroundWorkSummary(entry, false);
		void this.resumeCodexDraftStashRetainedInput(taskId);
		// EXPERIMENT_NODE: 接管后的会话暂不恢复自动重启（restartRequest 跨重启持久化之后再恢复，计划 P5）。
		entry.suppressAutoRestartOnExit = false;
		entry.lastStallLoggedAt = null;
		adoptedSessionInstalled = true;
		this.ensureStallScanRunning();
		this.emitSummary(entry.summary);
		this.publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId);
		try {
			const workspaceId = this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId;
			if (workspaceId)
				await persistHostedSessionRuntimeAdoptionAcceptanceReceipt({
					workspaceId,
					conversationSessionId: taskId,
					runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId ?? null,
					nativeConversationSessionId:
						entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
					hostSocketPath: active.session.agentSessionPtyHostBinding?.socketPath ?? "",
					hostedSessionKey: active.session.agentSessionPtyHostBinding?.hostedSessionKey ?? "",
					sessionProcessId: adoptionCandidate.pid,
					sessionProcessStartedAtEpochMs: adoptionCandidate.spawnedAtEpochMs,
					summarySource: summaryChoice.summarySource,
				});
		} catch (error) {
			logTuiFreezeWarning(
				`[hosted-session-adoption] acceptance_receipt_pending taskId=${taskId} reason=${String(error)}`,
			);
		}
		logTuiFreezeWarning(
			`[hosted-session-adoption] adopted taskId=${taskId} pid=${adoptionCandidate.pid} kind=${adoptionCandidate.hostedSessionKind} summarySource=${summaryChoice.summarySource} adoptionRecord=${parsedAdoptionRecord.kind} screenRestoredFrom=${plannedHandoverTerminalMirrorCheckpoint !== null ? "planned_handover_checkpoint" : "output_ring_buffer_replay"} terminalModesRestoredFrom=${terminalModeRestoreSource}`,
		);
		for (const chunk of liveOutputChunksArrivedBeforeInstall.splice(0)) {
			handleAdoptedLiveOutput(chunk);
		}
		const deferredExitEvent = exitEventArrivedBeforeInstall;
		if (deferredExitEvent !== null) {
			if (
				agentId === "claude" &&
				active.workspaceTrustBuffer !== null &&
				!hasClaudeComposerAfterTrust(caughtUpScreen) &&
				((hasClaudeTrustStartupEvidence(screenTextAfterCatchUp) &&
					isClaudeTrustMenuVisible(screenTextAfterCatchUp)) ||
					(active.autoConfirmedWorkspaceTrust && !isClaudeOutputPastWorkspaceTrustPrompt(screenTextAfterCatchUp)))
			) {
				this.claudeTrustStep.set(active, "manual");
			}
			handleAdoptedExit(deferredExitEvent);
			return {
				taskId,
				adoptionOutcome: "adopted_session_that_exited_while_runtime_was_absent",
				summarySource: summaryChoice.summarySource,
			};
		}
		if (adoptsTaskAgentSession) {
			// 独占接管后恢复观测；已有完整 checkpoint 时沿用屏幕，绝不重发输入。
			// checkpoint 还原的屏幕是完整的，不必让 TUI 重绘；环形缓冲重放可能缺了开头，要重绘。
			if (plannedHandoverTerminalMirrorCheckpoint === null) {
				this.nudgeAdoptedTerminalUserInterfaceToRedrawFullScreen(taskId, active);
			}
			this.reevaluateScreenDependentEdgesAfterHostedSessionAdoption(taskId, active, screenTextAfterCatchUp);
		}
		return { taskId, adoptionOutcome: "adopted_running_session", summarySource: summaryChoice.summarySource };
	}

	// 崩溃路径从环形缓冲起点重放，缓冲可能缺了开头，mirror 里的屏幕不完整；让 TUI 自己整屏重绘一次。
	// 同尺寸的 TIOCSWINSZ 不发 SIGWINCH，所以先缩一行、稍后再还原。
	private nudgeAdoptedTerminalUserInterfaceToRedrawFullScreen(taskId: string, active: ActiveProcessState): void {
		active.session.resize(active.cols, Math.max(1, active.rows - 1));
		const restoreTimer = setTimeout(() => {
			if (this.entries.get(taskId)?.active !== active) {
				return;
			}
			active.session.resize(active.cols, active.rows);
		}, POST_ADOPTION_RESIZE_NUDGE_RESTORE_DELAY_MS);
		restoreTimer.unref?.();
	}

	// 追赶字节只喂 mirror、不走字节流检测，所以重启窗口里出现的边沿会漏掉。对追赶完的屏幕补判一次：
	// 工作区信任提示的自动确认、挂起的启动 prompt 的就绪投递（及其 wall-clock 兜底）。
	// 只依赖字节流的实质输出检测刻意不补（「默认不推进」）。
	// 输出反应、输入框占用、omp 标题状态的读屏补判尚未接入（计划 P2 余项）。
	private reevaluateScreenDependentEdgesAfterHostedSessionAdoption(
		taskId: string,
		active: ActiveProcessState,
		screenTextAfterCatchUp: string,
	): void {
		const entry = this.entries.get(taskId);
		if (!entry || entry.active !== active) {
			return;
		}
		// Kimi 已从追赶字节重建信任历史；插入屏幕文本会截断追赶末尾尚未解码完的横幅。
		if (entry.summary.agentId !== "kimi") {
			this.appendWorkspaceTrustBufferAndArmAutoConfirmationWhenTrustPromptIsVisible(
				taskId,
				active,
				screenTextAfterCatchUp,
			);
		}
		if (active.deferredStartupPromptText === null) {
			return;
		}
		const agentId = entry.summary.agentId;
		if (agentId === "antigravity") {
			this.scheduleAntigravityDeferredStartupPrompt(entry, active);
			return;
		}
		const readyBySignal =
			agentId === "codex" ||
			(agentId === "claude" &&
				(hasClaudeInteractivePrompt(screenTextAfterCatchUp) ||
					hasClaudeStartupUiRendered(screenTextAfterCatchUp))) ||
			(agentId === "kimi" &&
				(hasKimiInteractivePrompt(screenTextAfterCatchUp) || hasKimiStartupUiRendered(screenTextAfterCatchUp)));
		const readinessDeadlineAt = active.startupReadinessDeadlineAt;
		const readyByDeadline = readinessDeadlineAt !== null && now() >= readinessDeadlineAt;
		if (readyBySignal || readyByDeadline) {
			void this.trySubmitDeferredStartupPrompt(taskId).catch((error: unknown) => {
				logTuiFreezeError(`[tui-freeze] startup-readiness-failed taskId=${taskId} error=${String(error)}`);
			});
			return;
		}
		if (readinessDeadlineAt !== null) {
			active.startupReadinessTimer = setTimeout(
				() => {
					const activeAtTimeout = this.entries.get(taskId)?.active;
					if (!activeAtTimeout) {
						return;
					}
					activeAtTimeout.startupReadinessTimer = null;
					void this.trySubmitDeferredStartupPrompt(taskId).catch((error: unknown) => {
						logTuiFreezeError(`[tui-freeze] startup-readiness-failed taskId=${taskId} error=${String(error)}`);
					});
				},
				Math.max(0, readinessDeadlineAt - now()),
			);
		}
	}

	getSummary(taskId: string): RuntimeTaskSessionSummary | null {
		const summary = this.entries.get(taskId)?.summary ?? this.retiredHomeAgentSummaries.get(taskId);
		return summary ? cloneSummary(summary) : null;
	}

	// 仅供服务端取证。重启后接回的存量进程没有启动快照，不能按新配置代填。
	getClaudeTaskLaunch(taskId: string) {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (
			!active ||
			active.session.hasExited() ||
			entry?.summary.agentId !== "claude" ||
			active.session.pid !== entry.summary.pid
		)
			return null;
		const binding = this.claudeLaunches.get(active);
		return binding && binding.incarnation === entry.summary.runtimeSessionIncarnationId
			? {
					summary: cloneSummary(entry.summary),
					launch: binding.launch,
					spawnedAt: active.terminalSessionIncarnationSpawnedAtEpochMs,
				}
			: null;
	}

	hasLiveTaskSession(taskId: string): boolean {
		const active = this.entries.get(taskId)?.active;
		return Boolean(active && !active.session.hasExited());
	}

	listLivePtySessionProcessOwnership(): Omit<RuntimePtySessionProcessOwnership, "workspaceId">[] {
		return Array.from(this.entries.entries()).flatMap(([conversationSessionId, entry]) => {
			const active = entry.active;
			if (!active || active.session.hasExited()) return [];
			const binding = active.session.agentSessionPtyHostBinding;
			const acceptance = entry.summary.agentConversationPromptSubmissionAcceptance;
			const acceptanceBelongsToCurrentNativeSession =
				acceptance?.nativeSessionId === entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId &&
				acceptance?.runtimeSessionIncarnationId === entry.summary.runtimeSessionIncarnationId;
			return [
				{
					conversationSessionId,
					processId: active.session.pid,
					processStartedAtEpochMs: active.terminalSessionIncarnationSpawnedAtEpochMs,
					currentRuntimeDeliveredHostedOutputEndByteOffset: binding
						? (active.session.outputByteOffsetAfterLastDeliveredChunk ?? null)
						: null,
					runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId ?? null,
					nativeConversationSessionId:
						entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
					mostRecentPromptSubmissionId: acceptanceBelongsToCurrentNativeSession
						? (acceptance?.submissionId ?? acceptance?.eventId ?? null)
						: null,
					mostRecentNativePromptAcceptedAtEpochMs:
						acceptanceBelongsToCurrentNativeSession &&
						acceptance?.status === "accepted" &&
						acceptance.acceptedByHistoricalReconciliation !== true
							? (acceptance.confirmedAtMs ?? null)
							: null,
					ownership: binding
						? ("independent_host" as const)
						: active.session.publishTerminalSessionAdoptionRecordForRuntimeRestart
							? ("ownership_unknown" as const)
							: ("runtime_process" as const),
					hostSocketPath: binding?.socketPath ?? null,
					hostedSessionKey: binding?.hostedSessionKey ?? null,
				},
			];
		});
	}

	listSummaries(): RuntimeTaskSessionSummary[] {
		const summaries = Array.from(this.entries.values(), (entry) => cloneSummary(entry.summary));
		for (const summary of this.retiredHomeAgentSummaries.values()) summaries.push(cloneSummary(summary));
		return summaries;
	}

	attach(taskId: string, listener: TerminalSessionListener): (() => void) | null {
		const entry = this.ensureEntry(taskId);

		// 退避期间最后一个监听者离开，自动重启可能已经取消，回到终端时仍要看得到首发。
		if (
			!entry.active &&
			entry.pendingAntigravityForkPromptForResume &&
			!entry.pendingAutoRestart &&
			!entry.pendingAutoRestartBackoffTimer
		) {
			const hint = pendingForkPromptHint(entry.pendingAntigravityForkPromptForResume);
			if (!entry.summary.warningMessage?.endsWith(hint)) {
				showForkPromptHint(entry, hint);
				this.emitSummary(updateSummary(entry, { warningMessage: (entry.summary.warningMessage ?? "") + hint }));
			}
		}
		listener.onState?.(cloneSummary(entry.summary));
		if (entry.active && listener.onOutput) {
			disableOscColorQueryIntercept(entry.active.terminalProtocolFilter);
		}

		const listenerId = entry.listenerIdCounter;
		entry.listenerIdCounter += 1;
		entry.listeners.set(listenerId, listener);

		return () => {
			entry.listeners.delete(listenerId);
		};
	}

	getRestoreSnapshot(taskId: string): Promise<TerminalRestoreSnapshot | null>;
	getRestoreSnapshot(taskId: string, request: TerminalRestoreSnapshotRequest): Promise<TerminalRestoreSnapshotRead>;
	async getRestoreSnapshot(
		taskId: string,
		request?: TerminalRestoreSnapshotRequest,
	): Promise<TerminalRestoreSnapshot | null | TerminalRestoreSnapshotRead> {
		const entry = this.entries.get(taskId);
		const mirror = entry?.terminalStateMirror ?? null;
		if (!request) return (await mirror?.getSnapshot()) ?? null;
		if (!mirror) {
			// 连接可以先于首次启动，初次装载的输出应从空屏继续。其间若有镜像退役，
			// 即使当前又为空，缓冲中的字节也可能属于已退役的会话。
			const retirementCount = entry?.terminalStateMirrorRetirementCount ?? 0;
			return {
				kind: "ready",
				snapshot: null,
				isMirrorCurrent: () =>
					(this.entries.get(taskId)?.terminalStateMirrorRetirementCount ?? 0) === retirementCount,
			};
		}
		const isMirrorCurrent = () => (this.entries.get(taskId)?.terminalStateMirror ?? null) === mirror;
		const isCurrent = () => request.isCurrent() && isMirrorCurrent();
		const result = await mirror.getSnapshotForRestore({ isCurrent, timing: request.timing });
		if (result.kind === "obsolete" || !isCurrent()) return { kind: "obsolete" };
		return { ...result, isMirrorCurrent: () => isMirrorCurrent() && result.isMirrorCurrent() };
	}

	// taskSessionStartOrigin 只服务归因，不参与任何业务判定：内部三个调用点（终端刷新、回收会话恢复、
	// PTY 退出后自动重启）与外部入口原本在日志里完全无法区分，而「会话是自己起来的还是人点出来的」
	// 恰是排查会话反复重建时的第一个问题。可选参数，默认外部入口，不影响任何既有调用点。
	// per-task 会话启动互斥闸门：同一 taskId 的启动一次只跑一条，后到的排队等前一条跑完。
	//
	// 拦的是这条竞态：startTaskSession 在**两次 await 之前**就把 entry.active 置了 null（换代块），
	// 而唯一的去重判据 `entry.active && isSummaryInActiveTurn(...)` 恰恰读的就是它——于是同一 task 上
	// 两个并发请求会双双穿过去、各 spawn 一条 PTY，后装载的那条把先装载的那条从 entry.active 上盖掉。
	// 被盖掉的 PTY 此后再没有任何引用能停它，也不会被 stop / force-stop / dispose 碰到：孤儿由此产生。
	// 而孤儿死亡时 onExit 打掉的是**当前**那条 active，随后自动重启再起一条——环就是这么转起来的。
	//
	// 为什么落在 manager：manager 是 per-workspace 且长驻的，trpc handler 是每次请求新建的无状态闭包，
	// 把在途集合放进后者拦不住两个浏览器标签页各发一份请求。与
	// taskIdsWithTerminalInputBoxStashAttemptInFlight 同理，见其注释。
	//
	// 为什么排队而不是像 Ctrl+S 暂存那样当场拒绝：那条链路的第二次请求醒来时框已被清空，回执必然错位，
	// 所以只能拒。启动没有这个问题——排队的第二次醒来时若已有活会话，会在既有的
	// `entry.active && isSummaryInActiveTurn(...)` 判据上正常早退，与「两次请求本来就先后到达」完全同形。
	// 也就是说排队没有引入任何新语义，只是把并发折叠回串行。
	//
	// 为什么覆盖 startShellSession：它写的是同一个 entry.active，与 task 会话竞争的是同一个槽位。
	// refreshTaskTerminal 不单独加闸门而是靠内部的 startTaskSession 传递性覆盖——它自己包一层会与内层
	// 撞成自死锁，而真正的竞态窗口整个落在 startTaskSession 内部，包在外面并不多防住什么。
	private readonly taskSessionStartExclusiveChainsByTaskId = new Map<string, Promise<void>>();

	private async runTaskSessionStartExclusivelyPerTask<StartResult>(
		taskId: string,
		runStart: () => Promise<StartResult>,
	): Promise<StartResult> {
		const previousStartInChain = this.taskSessionStartExclusiveChainsByTaskId.get(taskId) ?? Promise.resolve();
		const thisStart = previousStartInChain.then(runStart);
		// 链上只记「跑完了没有」，既不带结果也不传播拒绝：前一次启动失败不该让排在后面的那次跟着失败，
		// 而链本身若被拒绝会变成一个没人处理的 rejection。
		const chainAfterThisStart = thisStart.then(
			() => undefined,
			() => undefined,
		);
		this.taskSessionStartExclusiveChainsByTaskId.set(taskId, chainAfterThisStart);
		try {
			return await thisStart;
		} finally {
			// 身份判等后再删：本次跑完时若已有更晚的启动接在链尾，删掉的会是它的链，闸门当场失效。
			if (this.taskSessionStartExclusiveChainsByTaskId.get(taskId) === chainAfterThisStart) {
				this.taskSessionStartExclusiveChainsByTaskId.delete(taskId);
			}
		}
	}

	async startTaskSession(
		request: StartTaskSessionRequest,
		taskSessionStartOrigin: TaskSessionStartOrigin = "external_entry_point",
	): Promise<RuntimeTaskSessionSummary> {
		if (isRetiredHomeAgentLaunch(request, taskSessionStartOrigin))
			throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
		assertRuntimeAgentIsNotRetired(request.agentId);
		if (!["durable_record_rebuilt_resume", "auto_restart_after_pty_exit"].includes(taskSessionStartOrigin)) {
			this.automaticFailureContinuationCoordinators.get(request.taskId)?.cancel("session_replaced");
			const entry = this.entries.get(request.taskId);
			if (entry) {
				// 到达即取消，避免旧恢复持锁准备或 spawn 后把新请求折叠掉。
				this.cancelPendingAutoRestart(entry);
				this.cancelRequestedTaskSessionResumeWaitingForNativeConversationIdentity(entry);
			}
		}
		const arrival = createTaskSessionStartRequestArrival();
		return await this.runTaskSessionStartExclusivelyPerTask(request.taskId, () =>
			this.startTaskSessionHoldingPerTaskStartExclusivity(request, taskSessionStartOrigin, arrival),
		);
	}

	// 「同一个执行工作目录里还住着哪些会话」——续跑寻址歧义闸门的输入。
	//
	// 覆盖面与诚实边界：本 manager 手上没有「每条会话的 cwd」的持久账本（summary.workspacePath 在会话
	// 不再运行时会被清空，见 hydrate 侧的对账），所以这里取两条互补线索的并集：
	//   ① **会话对话族**（按构造成立）：主会话与它的全部 By the way 侧问共用同一个 worktree，这条关系
	//      记在 taskConversationSessionMetadata 里、跨运行时重启依然可读；与 stopTaskSession 的扇出同源。
	//   ② **已解析的 cwd 相等**：本进程内起过的会话读 restartRequest 里的启动请求，仍在跑的读
	//      summary.workspacePath。它也覆盖同仓库下多个 inplace 任务共用目录的情况。
	// 两条线索都够不着的会话一律**不**算竞争者：漏判只会退回今天的 cwd-latest 行为（不比现状更糟），
	// 而误判会把一条本来能正常续跑的会话拒之门外。方向刻意偏向前者。
	private collectTaskConversationSessionsSharingExecutionWorkingDirectory(
		request: StartTaskSessionRequest,
	): TaskConversationSessionSharingExecutionWorkingDirectory[] {
		const hostWorkspaceTaskId =
			request.workspaceTaskId ?? request.taskConversationSessionMetadata?.workspaceTaskId ?? request.taskId;
		const sharing: TaskConversationSessionSharingExecutionWorkingDirectory[] = [];
		for (const [taskConversationSessionId, entry] of this.entries) {
			if (taskConversationSessionId === request.taskId) {
				continue;
			}
			const metadata = entry.summary.taskConversationSessionMetadata;
			const belongsToSameTaskConversationFamily =
				taskConversationSessionId === hostWorkspaceTaskId || metadata?.workspaceTaskId === hostWorkspaceTaskId;
			const knownExecutionWorkingDirectoryPath =
				entry.restartRequest?.kind === "task" ? entry.restartRequest.request.cwd : entry.summary.workspacePath;
			const sharesExecutionWorkingDirectory =
				knownExecutionWorkingDirectoryPath !== null &&
				knownExecutionWorkingDirectoryPath !== undefined &&
				knownExecutionWorkingDirectoryPath === request.cwd;
			if (!belongsToSameTaskConversationFamily && !sharesExecutionWorkingDirectory) {
				continue;
			}
			sharing.push({
				taskConversationSessionId,
				agentId: entry.summary.agentId ?? null,
				taskConversationSessionRole: metadata?.taskConversationSessionRole ?? null,
			});
		}
		return sharing;
	}

	// 拒绝态的统一出口：**绝不破坏现有会话**，只把原因写进已有镜像 + warningMessage，然后抛。
	//
	// 为什么必须「不破坏」：本方法的两个调用点都在**销毁动作之前**——refreshTaskTerminal 的
	// forceStopTaskSession 之前、startTaskSession 的换代块（停旧 active + dispose 旧镜像）之前。
	// 早先版本把拒绝丢给下游那个 catch 的失败出口（installFailureExplainingTerminalStateMirrorAndMark…），
	// 于是「拒绝重启」实际会先**杀掉一条还活着的会话**、再把它标成 failed；前端的陈旧会话自动续跑
	// （maybeAutoResumeStaleSession）打的是同一个入口，等于每次运行时重启后聚焦这张卡都把一条本来
	// 只是 idle 的会话推成 failed。拒绝的语义是「这次不动它」，就必须真的一动不动。
	//
	// facet 三元组一律不写：会话状态确实没有变化，只是这次没能续上。
	private refuseResumeAddressingWithoutDisturbingExistingSession(
		entry: SessionEntry,
		request: StartTaskSessionRequest,
		refusal: Extract<
			AgentConversationSessionResumeAddressing,
			{ kind: "refused_ambiguous_execution_working_directory" }
		>,
	): never {
		const message = describeRefusedAmbiguousExecutionWorkingDirectoryResumeAddressing({
			launchAgentId: request.agentId,
			competingTaskConversationSessions: refusal.competingTaskConversationSessions,
		});
		const explanation = Buffer.from(`\r\n[kanban] ${message}\r\n`, "utf8");
		// 写进**已有**镜像（不新建、不替换）：一块沉默的空终端比报错更难懂，而重建镜像会丢掉现有 scrollback。
		entry.terminalStateMirror?.applyOutput(explanation);
		const summary = updateSummary(entry, { warningMessage: message });
		for (const listener of entry.listeners.values()) {
			listener.onOutput?.(explanation);
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		throw new Error(message);
	}

	private async refuseCodexResumeWithoutPersistedConversationBeforeAnyDestructiveStep(
		entry: SessionEntry,
		request: StartTaskSessionRequest,
	): Promise<void> {
		// 显式选择与远程连接由原生 CLI 核验，旧本地转录不能证明新目标是否存在。
		const additionalArguments = request.additionalAgentStartupArgumentsForThisRestart ?? [];
		if (
			request.agentId === "codex" &&
			(hasExplicitCodexConversationSelectionForRestart(additionalArguments) ||
				hasExplicitCodexRemoteConnectionForRestart(additionalArguments))
		)
			return;
		const identity = entry.summary.agentNativeConversationSessionIdentity;
		if (request.agentId !== "codex" || !isPriorAgentConversationResumptionRequested(request)) return;
		if (identity?.sourceAgentId !== "codex") {
			if (entry.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover) {
				this.refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(
					entry,
					request,
					"交接目标尚未保存可续接的 Codex 原生身份。请在 Sessions 中选择「新建 Codex 并重新交接」；已在启动前停止，保留原会话和投递记录。",
				);
			}
			return;
		}
		const inspection = await inspectCodexNativeConversationTranscriptBeforeResume({
			nativeSessionId: identity.nativeSessionId,
			transcriptPath: identity.transcriptPath,
			agentExecutionWorkingDirectoryPath: request.cwd,
			environmentOverrides: request.env,
		});
		if (inspection.persistedTranscriptPath) return;
		this.refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(
			entry,
			request,
			`无法续接 Codex 会话 ${identity.nativeSessionId}：在 ${inspection.codexSessionsDirectoryPath} 中未找到可读且身份匹配的主会话转录。请检查 CODEX_HOME，或核实后修复任务保存的原生会话身份。已在启动前停止，不会改接其它对话。`,
		);
	}

	// 续跑前的 Cursor 预检（「kanban 分配身份」的 agent 才有，判定见 cursor-agent-chat-launch-identity-orchestration.ts）。
	// 只在续跑时生效：全新开局不寻址，没有什么可预检的。三种结局：
	//   - 能按记录的 id 接上 / 桶里有 ≥2 段已建立对话（维持 `--continue`）⇒ 放行；
	//   - 没记录 id、桶里恰好一段已建立对话 ⇒ 把它钉成身份并立即落盘，下游解析器随后按 id 续跑；
	//   - 接不上任何已建立的对话 ⇒ 在这里拒绝，**不 spawn**：旧版会起一个注定秒退的
	//     `cursor-agent --continue`（"No previous chats found." exit 1），连撞 5 次熔断，熔断文案又让人刷新，
	//     刷新走的是同一条续跑。拒绝不经 PTY 退出，自然也不计入熔断。
	private async refuseOrPinKanbanAssignedAgentNativeConversationResumeTargetBeforeAnyDestructiveStep(
		entry: SessionEntry,
		request: StartTaskSessionRequest,
	): Promise<void> {
		if (
			!isAgentNativeConversationSessionIdAssignedByKanbanBeforeLaunch(request.agentId) ||
			!isPriorAgentConversationResumptionRequested(request)
		) {
			return;
		}
		const decision = await runCursorAgentChatResumeTargetPreflight({
			workingDirectoryPath: request.cwd,
			environmentOverrides: pickCursorAgentChatStoreEnvironmentOverrides(request.env),
			recordedIdentity: entry.summary.agentNativeConversationSessionIdentity,
			hasCompetingCursorSessionInWorkingDirectory:
				this.collectTaskConversationSessionsSharingExecutionWorkingDirectory(request).some(
					(sharingSession) => sharingSession.agentId === request.agentId,
				),
		});
		switch (decision.kind) {
			case "resume_by_recorded_chat_id":
			case "resume_latest_established_chat_in_working_directory_bucket":
				return;
			case "pin_unique_established_chat_then_resume_by_id":
				await this.establishAgentNativeConversationSessionIdentityAndPersistImmediately(
					entry,
					request,
					buildKanbanEstablishedAgentNativeConversationSessionIdentity({
						agentId: request.agentId,
						nativeSessionId: decision.chatId,
						observedAt: now(),
						identityEstablishmentMethod: "unique_established_chat_in_working_directory_bucket_backfill",
					}),
				);
				return;
			case "refuse_conversation_never_established_in_working_directory": {
				const message = describeCursorAgentConversationNeverEstablishedResumeRefusal({
					refusalCause: decision.refusalCause,
					recordedChatId: decision.recordedChatId,
					workingDirectoryPath: request.cwd,
				});
				this.refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(entry, request, message, {
					agentNativeConversationPersistenceObservation: {
						persistenceStatus: "conversation_never_established_in_agent_native_store",
						nativeSessionId: decision.recordedChatId,
						workingDirectoryPath: request.cwd,
						// 上一代看门狗若认出过阻塞成因（信任对话框），沿用；判不出就是 null。
						suspectedBlockingCause:
							entry.summary.agentNativeConversationPersistenceObservation?.suspectedBlockingCause ?? null,
						observedAt: now(),
					},
				});
			}
		}
	}

	// 续跑前预检的拒绝出口（Cursor 对话从未建立、Claude 对话被回合中的后台会话占着）：不 spawn、不经 PTY 退出，
	// 自然也不计入熔断。已有镜像就写进去（不替换，保住 scrollback）。没有镜像（运行时重启后第一次打开）就装一份
	// 只写着原因的：空快照会被前端当成「镜像丢了」去自动续跑，而续跑正是这里要拦下的动作；何况用户得看得见原因。
	private refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(
		entry: SessionEntry,
		request: StartTaskSessionRequest,
		message: string,
		additionalSummaryPatch: Partial<RuntimeTaskSessionSummary> = {},
	): never {
		const explanation = Buffer.from(`\r\n[kanban] ${message}\r\n`, "utf8");
		let mirror = entry.terminalStateMirror;
		if (!mirror) {
			const cols = Number.isFinite(request.cols) && (request.cols ?? 0) > 0 ? Math.floor(request.cols ?? 0) : 120;
			const rows = Number.isFinite(request.rows) && (request.rows ?? 0) > 0 ? Math.floor(request.rows ?? 0) : 40;
			mirror = new TerminalStateMirror(cols, rows);
			this.setTerminalStateMirror(entry, mirror);
		}
		mirror.applyOutput(explanation);
		const summary = updateSummary(entry, { warningMessage: message, ...additionalSummaryPatch });
		for (const listener of entry.listeners.values()) {
			listener.onOutput?.(explanation);
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		throw new Error(message);
	}

	// 续跑前的 Claude 后台会话预检（判定与理由见 claude-code-background-session-ownership-preflight-before-resume.ts）。
	// 只在「按已记录的原生 id 续跑」时生效，且必须站在任何销毁动作之前（与 Cursor 预检同一道闸门位置）：
	//   1. 沿转录的 `continued-in` 链走到对话最新所在的 id，有更新就改钉身份并落盘，下游寻址随之按新 id 续跑；
	//   2. 新 id 正被后台会话占着：能安全收回（idle 且输入框为空）⇒ `claude stop` 后放行；不能 ⇒ 拒绝并武装盯梢，
	//      等它能安全收回时自动再续一次。用户在终端面板上确认了接管 ⇒ 不看是否安全，停掉后放行。
	private async reclaimOrRefuseHarnessBackgroundSessionHoldingResumeTargetBeforeAnyDestructiveStep(
		entry: SessionEntry,
		request: StartTaskSessionRequest,
		options: { stopEvenIfReclaimIsUnsafeBecauseUserConfirmedTakeover?: boolean } = {},
	): Promise<void> {
		if (
			!isAgentNativeConversationHoldableByHarnessBackgroundSessionDaemon(request.agentId) ||
			!isPriorAgentConversationResumptionRequested(request)
		) {
			return;
		}
		const recordedIdentity = entry.summary.agentNativeConversationSessionIdentity;
		if (!recordedIdentity || recordedIdentity.sourceAgentId !== request.agentId) {
			return;
		}
		let resumeTargetNativeSessionId = recordedIdentity.nativeSessionId;
		const continuation = recordedIdentity.transcriptPath
			? await followClaudeCodeConversationContinuedInChainFromTranscript({
					transcriptPath: recordedIdentity.transcriptPath,
				})
			: null;
		if (continuation && continuation.nativeSessionId !== recordedIdentity.nativeSessionId) {
			await this.establishAgentNativeConversationSessionIdentityAndPersistImmediately(entry, request, {
				sourceAgentId: recordedIdentity.sourceAgentId,
				nativeSessionId: continuation.nativeSessionId,
				transcriptPath: continuation.transcriptPath,
				observedAt: now(),
				identityEstablishmentMethod:
					"followed_claude_code_transcript_continued_in_record_to_conversation_continuation",
			});
			resumeTargetNativeSessionId = continuation.nativeSessionId;
		} else {
			// 转录不在就别拉起注定秒退的进程（判据与理由见 claude-code-resume-target-transcript-presence-preflight.ts）。
			const transcriptPresence =
				await this.terminalSessionManagerOptions.inspectClaudeCodeResumeTargetTranscriptPresence?.({
					nativeSessionId: recordedIdentity.nativeSessionId,
					recordedTranscriptPath: recordedIdentity.transcriptPath,
					workingDirectoryPath: request.cwd,
				});
			if (transcriptPresence && !transcriptPresence.present)
				this.refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(
					entry,
					request,
					describeClaudeCodeResumeTargetTranscriptMissingRefusal({
						nativeSessionId: recordedIdentity.nativeSessionId,
						searchedTranscriptPaths: transcriptPresence.searchedTranscriptPaths,
					}),
				);
		}
		const daemonClient = this.terminalSessionManagerOptions.claudeCodeBackgroundSessionDaemonClient;
		if (!daemonClient) {
			return;
		}
		const outcome = await runClaudeCodeResumeTargetBackgroundSessionOwnershipPreflight({
			daemonClient,
			claudeBinary: request.binary,
			workingDirectoryPath: request.cwd,
			resumeTargetNativeSessionId,
			stopEvenIfReclaimIsUnsafeBecauseUserConfirmedTakeover:
				options.stopEvenIfReclaimIsUnsafeBecauseUserConfirmedTakeover === true,
		});
		if (outcome.kind === "refuse_resume_target_held_by_background_session_not_safe_to_reclaim") {
			this.armHarnessBackgroundSessionReclaimWatch(entry, request);
			this.refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(
				entry,
				request,
				describeClaudeCodeResumeTargetHeldByBackgroundSessionRefusal(outcome),
				{
					agentNativeConversationHeldByHarnessBackgroundSessionObservation: {
						harnessBackgroundSessionShortId: outcome.claudeCodeSessionShortId,
						nativeSessionId: resumeTargetNativeSessionId,
						reclaimBlockedReason: outcome.reclaimBlockedReason,
						automaticReclaimWatchActive: true,
						observedAt: now(),
					},
				},
			);
		}
		// 以下都是放行：盯梢到此为止，残留的观测也不再成立（spawn 时还会再清一次，这里先清是为了 spawn 失败时
		// 终端面板不继续挂着一条过时的「被后台会话占着」）。
		this.cancelPendingHarnessBackgroundSessionReclaimWatch(entry);
		this.publishAgentNativeConversationHeldByHarnessBackgroundSessionObservation(entry, null);
		if (outcome.kind === "proceed_because_background_session_ownership_inspection_failed") {
			logTuiFreezeWarning(
				`[tui-freeze] claude-code-background-session-ownership-inspection-failed taskId=${request.taskId} error=${outcome.failureMessage}`,
			);
		} else if (outcome.kind === "proceed_after_stopping_background_session") {
			logTuiFreezeWarning(
				`[tui-freeze] claude-code-background-session-stopped-before-resume taskId=${request.taskId} claudeCodeSessionShortId=${outcome.claudeCodeSessionShortId} nativeSessionId=${resumeTargetNativeSessionId} stoppedDespiteUnsafeReclaimBecauseUserConfirmedTakeover=${outcome.stoppedDespiteUnsafeReclaimBecauseUserConfirmedTakeover}`,
			);
		}
	}

	private publishAgentNativeConversationHeldByHarnessBackgroundSessionObservation(
		entry: SessionEntry,
		observation: RuntimeAgentNativeConversationHeldByHarnessBackgroundSessionObservation | null,
	): void {
		if (observation === null && !entry.summary.agentNativeConversationHeldByHarnessBackgroundSessionObservation) {
			return;
		}
		const summary = updateSummary(entry, {
			agentNativeConversationHeldByHarnessBackgroundSessionObservation: observation,
		});
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
	}

	private armHarnessBackgroundSessionReclaimWatch(entry: SessionEntry, request: StartTaskSessionRequest): void {
		armHarnessBackgroundSessionReclaimWatch(
			entry.harnessBackgroundSessionReclaimWatchState,
			cloneStartTaskSessionRequest(request),
			{
				readCurrentObservation: () =>
					entry.summary.agentNativeConversationHeldByHarnessBackgroundSessionObservation,
				publishObservation: (observation) =>
					this.publishAgentNativeConversationHeldByHarnessBackgroundSessionObservation(entry, observation),
				inspectReclaimability: ({ watchedTaskSessionStartRequest, resumeTargetNativeSessionId }) => {
					const daemonClient = this.terminalSessionManagerOptions.claudeCodeBackgroundSessionDaemonClient;
					return daemonClient
						? inspectClaudeCodeResumeTargetBackgroundSessionReclaimability({
								daemonClient,
								claudeBinary: watchedTaskSessionStartRequest.binary,
								workingDirectoryPath: watchedTaskSessionStartRequest.cwd,
								resumeTargetNativeSessionId,
							})
						: null;
				},
				// 自己拿闸门、拿到之后**再复查一次**，而不是直接调 startTaskSession（同 runAutoRestartNow）：排队等
				// 闸门的这段时间里用户可能已经停掉了会话、或 manager 已关停，盯梢状态虽已清空，排进链里的这一次
				// 却照样会进启动体——预检会 `claude stop` 后台会话再 spawn，人工停止就成了摆设。
				startWatchedTaskSession: (watchedTaskSessionStartRequest, isWatchStillNotCancelledSinceHandoff) => {
					const arrival = createTaskSessionStartRequestArrival();
					return this.runTaskSessionStartExclusivelyPerTask(watchedTaskSessionStartRequest.taskId, async () => {
						if (!isWatchStillNotCancelledSinceHandoff()) {
							return null;
						}
						return await this.startTaskSessionHoldingPerTaskStartExclusivity(
							watchedTaskSessionStartRequest,
							"harness_background_session_reclaim_watch_auto_resume",
							arrival,
						);
					});
				},
				logWarning: (message) => logTuiFreezeWarning(`${message} taskId=${request.taskId}`),
				now,
			},
		);
	}

	private cancelPendingHarnessBackgroundSessionReclaimWatch(entry: SessionEntry): void {
		cancelHarnessBackgroundSessionReclaimWatch(entry.harnessBackgroundSessionReclaimWatchState);
		// 盯梢一停，观测就不能再说「正在盯」：人工 stop / forceStop / shell 启动 / 关停都会走到这里，不复位的话
		// 终端面板会一直挂着「Kanban 正在盯着它」，还会被持久化。观测本身（被谁占着、为什么）保留，与 2h 超时、
		// hydrate 复位同形。预检放行也先经过这里，随后观测被清为 null；再被拒则由拒绝路径重新写回 true。
		const heldObservation = entry.summary.agentNativeConversationHeldByHarnessBackgroundSessionObservation;
		if (heldObservation?.automaticReclaimWatchActive) {
			this.publishAgentNativeConversationHeldByHarnessBackgroundSessionObservation(entry, {
				...heldObservation,
				automaticReclaimWatchActive: false,
				observedAt: now(),
			});
		}
	}

	// 全新开局 / 建卡播种时，先纯计算要预分配/沿用的原生会话身份，绝不在 `beforeAgentProcessLaunch`
	// 门禁与取消检查通过前写入内存、广播前端或落盘 `sessions.json`；真正落盘推迟到紧贴 spawn 之前执行，
	// 从根源避免门禁拒绝或并发 Stop 在未 spawn 时残留虚假既往对话记录。
	private preparePendingKanbanAssignedAgentNativeConversationSessionIdentity(request: StartTaskSessionRequest): {
		nativeSessionIdForFreshStart: string | undefined;
		identityToEstablishBeforeSpawn: RuntimeAgentNativeConversationSessionIdentity;
	} | null {
		if (
			!isAgentNativeConversationSessionIdAssignedByKanbanBeforeLaunch(request.agentId) ||
			isPriorAgentConversationResumptionRequested(request)
		) {
			return null;
		}
		const seededChatId =
			request.taskAgentSessionInitialization?.sourceAgentId === request.agentId
				? request.taskAgentSessionInitialization.sourceSessionId
				: null;
		// 每次全新开局（含崩溃后从原始 prompt 重跑的 auto-restart）都换新 id，与 Claude「新会话新 id」同义；
		// 播种则沿用种子 id——源对话已被物化进本会话的执行工作目录。
		const nativeSessionId = seededChatId ?? assignCursorAgentChatIdBeforeLaunch();
		return {
			nativeSessionIdForFreshStart: seededChatId === null ? nativeSessionId : undefined,
			identityToEstablishBeforeSpawn: buildKanbanEstablishedAgentNativeConversationSessionIdentity({
				agentId: request.agentId,
				nativeSessionId,
				observedAt: now(),
				identityEstablishmentMethod:
					seededChatId === null
						? "kanban_assigned_before_agent_launch"
						: "task_agent_session_initialization_seed_materialized_into_working_directory",
			}),
		};
	}

	private async establishAgentNativeConversationSessionIdentityAndPersistImmediately(
		entry: SessionEntry,
		request: StartTaskSessionRequest,
		identity: RuntimeAgentNativeConversationSessionIdentity,
	): Promise<void> {
		// agentId 一并写：落盘侧要求身份的 sourceAgentId 与 summary.agentId 一致，而全新任务此刻 agentId 还是 null。
		// 启动已经越过了换代块，这条会话就是 request.agentId 的会话（失败出口写的也是它）。
		const summary = updateSummary(entry, {
			agentId: request.agentId,
			agentNativeConversationSessionIdentity: identity,
		});
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		const persistAgentNativeConversationSessionIdentityImmediately =
			this.terminalSessionManagerOptions.persistAgentNativeConversationSessionIdentityImmediately;
		if (!persistAgentNativeConversationSessionIdentityImmediately) {
			return;
		}
		try {
			await persistAgentNativeConversationSessionIdentityImmediately(request.taskId, () => {
				const currentEntry = this.entries.get(request.taskId);
				return currentEntry ? cloneSummary(currentEntry.summary) : null;
			});
		} catch (error) {
			// 落盘失败不拦启动：身份已在内存 summary 上，常规持久化（board 保存 / 正常关机）仍会带上它。代价只是
			// 这段窗口里运行时若崩溃会丢 id，下次续跑退回预检的 cwd 桶判定——不比修之前更糟。
			logTuiFreezeWarning(
				`[tui-freeze] agent-native-identity-persist-before-launch-failed taskId=${request.taskId} agentId=${request.agentId} error=${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private publishAgentNativeConversationPersistenceObservation(
		entry: SessionEntry,
		observation: RuntimeAgentNativeConversationPersistenceObservation | null,
	): void {
		const summary = updateSummary(entry, { agentNativeConversationPersistenceObservation: observation });
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
	}

	// 首轮落盘看门狗的一步（卡顿扫描每 15s 调一次）。只在结论变化时写 summary。
	private async advanceKanbanAssignedCursorAgentChatFirstPromptPersistenceWatch(
		entry: SessionEntry,
		currentTime: number,
	): Promise<void> {
		const active = entry.active;
		const watch = active?.kanbanAssignedCursorAgentChatFirstPromptPersistenceWatch;
		if (!active || !watch) {
			return;
		}
		const verdict = await inspectKanbanAssignedCursorAgentChatFirstPromptPersistence({
			watch,
			currentTimeEpochMs: currentTime,
			readTerminalScreenText: async () => {
				const snapshot = await entry.terminalStateMirror?.getScreenSnapshot();
				return snapshot ? snapshot.lines.map((line) => line.text).join("\n") : null;
			},
		});
		// await 期间这一代可能已经退出 / 被换代：结论只属于发起检查的那一代。
		if (entry.active !== active || active.kanbanAssignedCursorAgentChatFirstPromptPersistenceWatch !== watch) {
			return;
		}
		switch (verdict.kind) {
			case "still_within_startup_window":
				return;
			case "conversation_established_in_agent_native_store":
				active.kanbanAssignedCursorAgentChatFirstPromptPersistenceWatch = null;
				this.publishAgentNativeConversationPersistenceObservation(entry, {
					persistenceStatus: "conversation_established_in_agent_native_store",
					nativeSessionId: watch.nativeSessionId,
					workingDirectoryPath: watch.workingDirectoryPath,
					suspectedBlockingCause: null,
					observedAt: currentTime,
				});
				return;
			case "first_prompt_submitted_awaiting_first_checkpoint":
				// prompt 已提交（例如用户在终端里应答了信任对话框）：撤掉先前的告警，继续等首个检查点。
				if (watch.lastPublishedPersistenceStatus === "first_prompt_not_persisted_within_startup_window") {
					watch.lastPublishedPersistenceStatus = null;
					this.publishAgentNativeConversationPersistenceObservation(entry, null);
				}
				return;
			case "first_prompt_not_persisted_within_startup_window": {
				const previousObservation = entry.summary.agentNativeConversationPersistenceObservation;
				if (
					watch.lastPublishedPersistenceStatus === verdict.kind &&
					previousObservation?.suspectedBlockingCause === verdict.suspectedBlockingCause
				) {
					return;
				}
				watch.lastPublishedPersistenceStatus = verdict.kind;
				logTuiFreezeWarning(
					`[tui-freeze] agent-first-prompt-not-persisted taskId=${entry.summary.taskId} agentId=${entry.summary.agentId ?? "(none)"} nativeSessionId=${watch.nativeSessionId} suspectedBlockingCause=${verdict.suspectedBlockingCause ?? "(unknown)"}`,
				);
				this.publishAgentNativeConversationPersistenceObservation(entry, {
					persistenceStatus: "first_prompt_not_persisted_within_startup_window",
					nativeSessionId: watch.nativeSessionId,
					workingDirectoryPath: watch.workingDirectoryPath,
					suspectedBlockingCause: verdict.suspectedBlockingCause,
					observedAt: currentTime,
				});
				return;
			}
		}
	}

	private async recordKanbanAssignedCursorAgentChatConversationNeverEstablishedAtExit(
		entry: SessionEntry,
		watch: KanbanAssignedCursorAgentChatFirstPromptPersistenceWatch,
		exitedRuntimeSessionIncarnationId: string | null,
	): Promise<void> {
		if (await wasKanbanAssignedCursorAgentChatConversationEstablishedAtExit(watch)) {
			return;
		}
		// 核对期间若已有新一代起来（auto-restart 的退避可以是 0ms），结论不再属于当前 summary，丢弃。
		if (entry.active !== null || entry.summary.runtimeSessionIncarnationId !== exitedRuntimeSessionIncarnationId) {
			return;
		}
		this.publishAgentNativeConversationPersistenceObservation(entry, {
			persistenceStatus: "conversation_never_established_in_agent_native_store",
			nativeSessionId: watch.nativeSessionId,
			workingDirectoryPath: watch.workingDirectoryPath,
			suspectedBlockingCause:
				entry.summary.agentNativeConversationPersistenceObservation?.suspectedBlockingCause ?? null,
			observedAt: now(),
		});
	}

	// 每次启动**现算**续跑寻址，刻意不进 StartTaskSessionRequest：entry.restartRequest 是一份长期存活的
	// 内存快照，把 session id 烘焙进去必然陈旧（会话每被 fork / 重开一次，harness 侧的 id 就换一个）。
	// 现算的另一层收益是三条重放入口——手动 refreshTaskTerminal、崩溃后 auto-restart、会话回收后为投递
	// 答案而恢复——自动共享同一份真相，不必各自接线。
	private resolveResumeAddressingForTaskSessionStart(
		request: StartTaskSessionRequest,
		entry: SessionEntry,
	): AgentConversationSessionResumeAddressing {
		if (
			(request.agentId === "codex" &&
				hasExplicitCodexConversationSelectionForRestart(
					request.additionalAgentStartupArgumentsForThisRestart ?? [],
				)) ||
			(request.agentId === "antigravity" &&
				hasExplicitAntigravityConversationSelectionForRestart(
					request.additionalAgentStartupArgumentsForThisRestart ?? [],
					request.cwd,
				))
		)
			return { kind: "addressed_by_explicit_restart_arguments" };
		if (request.agentId === "antigravity" && isPriorAgentConversationResumptionRequested(request)) {
			const identity = entry.summary.agentNativeConversationSessionIdentity;
			if (identity?.sourceAgentId !== "antigravity" || !isAntigravityConversationId(identity.nativeSessionId)) {
				if (entry.active !== null) {
					this.refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(
						entry,
						request,
						"无法续接 Antigravity：当前会话仍在运行，但尚未建立原生会话 ID。请先在终端完成登录或等待对话建立后再刷新。",
					);
				}
				const metadata = entry.summary.taskConversationSessionMetadata;
				const workspaceTaskId = metadata?.workspaceTaskId ?? request.workspaceTaskId ?? request.taskId;
				const isTaskPrimarySession =
					workspaceTaskId === request.taskId &&
					metadata?.taskConversationSessionRole !== "task_collaborator" &&
					metadata?.taskConversationSessionRole !== "by_the_way" &&
					!metadata?.taskAutomationSuspendedForMainSessionHandover;
				const message = isTaskPrimarySession
					? `无法续接 Antigravity：此任务尚无可用的原生会话 ID（上次启动可能未完成登录或未建立对话，刷新终端也无法续接）。请先确认原启动未实际执行，再在 In Progress 列的终端上方提示条点「用原 prompt 全新开局」，或在命令行确认后于 In Progress 列执行 \`kanban task start --task-id ${workspaceTaskId} --discard-prior-conversation\`。`
					: "无法续接 Antigravity：此会话尚无可用的原生会话 ID（上次启动可能未建立对话，刷新终端也无法续接）。请核查原生会话，或在看板新建协作会话。";
				this.refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(entry, request, message, {
					agentNativeConversationPersistenceObservation: {
						persistenceStatus: "conversation_never_established_in_agent_native_store",
						nativeSessionId: null,
						workingDirectoryPath: request.cwd,
						suspectedBlockingCause:
							entry.summary.agentNativeConversationPersistenceObservation?.suspectedBlockingCause ?? null,
						observedAt: now(),
					},
				});
			}
		}
		return resolveAgentConversationSessionResumeAddressing({
			resumesPriorAgentConversation: isPriorAgentConversationResumptionRequested(request),
			launchAgentId: request.agentId,
			// 上一代 summary 上由 hook 落下的原生会话身份。此刻尚未被本次启动的 facet patch 覆盖，
			// 且该 sidecar 本来就不在启动侧的重置字段里，故跨 incarnation 稳定可读。
			observedAgentNativeConversationSessionIdentity: entry.summary.agentNativeConversationSessionIdentity,
			taskConversationSessionsSharingExecutionWorkingDirectory:
				this.collectTaskConversationSessionsSharingExecutionWorkingDirectory(request),
		});
	}

	private async runTaskSessionOperationHoldingCodexConversationStorageExclusivity<OperationResult>(
		request: StartTaskSessionRequest,
		runTaskSessionOperation: () => Promise<OperationResult>,
	): Promise<OperationResult> {
		const entry = this.ensureEntry(request.taskId);
		const resumesExistingConversation = isPriorAgentConversationResumptionRequested(request);
		const sourceNativeConversationSessionId = resumesExistingConversation
			? entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId
			: (request.taskAgentSessionInitialization?.sourceSessionId ??
				request.taskConversationSessionContextForkSourceNativeSessionId ??
				request.parentSessionId);
		if (
			!this.terminalSessionManagerOptions.enableManagedCodexConversationStorageForNewSessions ||
			request.agentId !== "codex" ||
			!request.workspaceId ||
			!sourceNativeConversationSessionId
		)
			return runTaskSessionOperation();
		const recordedCodexConversationStorageHomeDirectoryPath = resolveRecordedCodexConversationHome({
			codexConversationStorageHomeDirectoryPath: resumesExistingConversation
				? entry.summary.codexConversationStorageHomeDirectoryPath
				: (request.taskAgentSessionInitialization?.codexConversationStorageHomeDirectoryPath ??
					request.taskConversationSessionMainContextForkSourceCodexHomeDirectoryPath),
			transcriptPath: resumesExistingConversation
				? entry.summary.agentNativeConversationSessionIdentity?.transcriptPath
				: undefined,
			environment: { ...process.env, ...request.env },
			workingDirectoryPath: request.cwd,
		});
		return withCodexConversationStorageOperationLock(
			recordedCodexConversationStorageHomeDirectoryPath,
			sourceNativeConversationSessionId,
			runTaskSessionOperation,
		);
	}

	private async startTaskSessionHoldingPerTaskStartExclusivity(
		request: StartTaskSessionRequest,
		taskSessionStartOrigin: TaskSessionStartOrigin,
		arrival: TaskSessionStartRequestArrival,
		pendingUserDecisionKindBeforeProcessRestart?: RuntimeTaskSessionUserTurnKind | null,
		isTaskSessionStartStillRequested?: () => boolean,
	): Promise<RuntimeTaskSessionSummary> {
		const run = () =>
			this.startTaskSessionHoldingPerTaskStartAndCodexStorageExclusivity(
				request,
				taskSessionStartOrigin,
				arrival,
				pendingUserDecisionKindBeforeProcessRestart,
				isTaskSessionStartStillRequested,
			);
		if (this.entries.get(request.taskId)?.active) return run();
		return this.runTaskSessionOperationHoldingCodexConversationStorageExclusivity(request, run);
	}

	private async resolveTaskSessionRequestWithCodexConversationStorageHome(
		request: StartTaskSessionRequest,
		entry: SessionEntry,
	): Promise<StartTaskSessionRequest> {
		if (
			this.terminalSessionManagerOptions.enableManagedCodexConversationStorageForNewSessions &&
			request.agentId === "codex" &&
			request.workspaceId
		) {
			const resumesExistingConversation = isPriorAgentConversationResumptionRequested(request);
			const sourceId = resumesExistingConversation
				? entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId
				: (request.taskAgentSessionInitialization?.sourceSessionId ??
					request.taskConversationSessionContextForkSourceNativeSessionId ??
					request.parentSessionId);
			const environment = { ...process.env, ...request.env };
			let storageHome =
				sourceId || resumesExistingConversation || request.taskAgentSessionInitialization || request.parentSessionId
					? resolveRecordedCodexConversationHome({
							codexConversationStorageHomeDirectoryPath: resumesExistingConversation
								? entry.summary.codexConversationStorageHomeDirectoryPath
								: (request.taskAgentSessionInitialization?.codexConversationStorageHomeDirectoryPath ??
									request.taskConversationSessionMainContextForkSourceCodexHomeDirectoryPath),
							transcriptPath:
								resumesExistingConversation &&
								!(entry.active && entry.summary.codexConversationStorageHomeDirectoryPath)
									? entry.summary.agentNativeConversationSessionIdentity?.transcriptPath
									: undefined,
							environment,
							workingDirectoryPath: request.cwd,
						})
					: await prepareManagedCodexConversationStorageHome(
							resolveUserCodexHomeDirectoryPath(environment, request.cwd),
						);
			// 已运行的宿主继续持有它原来的目录；迁移不会调用本启动入口或强停活体。
			if (
				sourceId &&
				!resumesExistingConversation &&
				!request.taskAgentSessionInitialization?.codexConversationStorageHomeDirectoryPath &&
				!request.taskConversationSessionMainContextForkSourceCodexHomeDirectoryPath
			) {
				const candidates = [...new Set([storageHome, getManagedCodexConversationStorageHomeDirectoryPath()])];
				const found = await Promise.all(
					candidates.map(async (home) => ({
						home,
						inspection: await inspectCodexNativeConversationTranscriptBeforeResume({
							nativeSessionId: sourceId,
							transcriptPath: undefined,
							agentExecutionWorkingDirectoryPath: request.cwd,
							environmentOverrides: { ...environment, CODEX_HOME: home },
						}),
					})),
				);
				const matching = found.filter((candidate) => candidate.inspection.persistedTranscriptPath);
				if (matching.length === 1) storageHome = matching[0].home;
				else if (matching.length > 1) {
					const migrated = await resolveMigratedCodexConversationHome(storageHome, sourceId);
					if (migrated === storageHome)
						throw new Error("两个 Codex 目录存在同一原生 ID，请在历史选择器中明确选择会话来源。");
					storageHome = migrated;
				} else throw new Error("未在用户目录或看板专用目录找到指定 Codex 会话，未改接其它对话。");
			}
			const storageHomeBeforeNativeMigration = storageHome;
			if (sourceId && !entry.active) storageHome = await resolveMigratedCodexConversationHome(storageHome, sourceId);
			const legacyBinding = resumesExistingConversation ? entry.summary.codexConfigurationWriterBinding : null;
			const previousRetiredWriterSettings = resumesExistingConversation
				? (entry.summary.codexRetiredWriterResumeSettings ??
					(legacyBinding
						? await readLegacyCodexWriterResumeSettings({
								binding: legacyBinding,
								workspaceId: request.workspaceId,
								conversationSessionId: request.taskId,
								runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId ?? undefined,
								storageHome: storageHomeBeforeNativeMigration,
								preserveProfilePermissions:
									request.usesLegacyCodexProfilePermissions === true &&
									entry.summary.codexConfigurationPermissionSelectionSource !== "task_local",
							})
						: undefined))
				: undefined;
			let retiredWriterSettings = previousRetiredWriterSettings;
			if (previousRetiredWriterSettings && storageHome !== storageHomeBeforeNativeMigration) {
				retiredWriterSettings = {
					...previousRetiredWriterSettings,
					sqliteHomeDirectoryPath: storageHome,
					sqliteDirectoryIdentity: await prepareCodexPersistentDirectoryIdentity(storageHome),
				};
			} else if (resumesExistingConversation && entry.summary.codexRetiredWriterResumeSettings) {
				const { sqliteHomeDirectoryPath, sqliteDirectoryIdentity } = entry.summary.codexRetiredWriterResumeSettings;
				await prepareCodexPersistentDirectoryIdentity(sqliteHomeDirectoryPath, {
					expectedIdentity: sqliteDirectoryIdentity,
				});
			}
			request = {
				...request,
				env: {
					...request.env,
					...buildCodexConversationStorageEnvironment(storageHome),
					...(retiredWriterSettings ? { CODEX_SQLITE_HOME: retiredWriterSettings.sqliteHomeDirectoryPath } : {}),
				},
				codexRetiredWriterResumeSettings: retiredWriterSettings,
				codexReasoningEffortOverride: resolveResumedCodexReasoningEffortOverride({
					requestedOverride: request.codexReasoningEffortOverride,
					followsNativeConfiguration: request.codexReasoningEffortFollowsNativeConfiguration,
					retiredWriterEffort: retiredWriterSettings?.reasoningEffort,
				}),
				terminalAgentModelOverrideSettings:
					request.terminalAgentModelOverrideSettings ??
					(retiredWriterSettings?.model ? { agentId: "codex", modelId: retiredWriterSettings.model } : undefined),
			};
		}
		return request;
	}

	private async resolveWorkspaceTrustPreflightForStartRequest(
		request: Pick<StartTaskSessionRequest, "cwd" | "projectPath">,
	): Promise<{
		policy: RuntimeAgentWorkspaceTrustPolicy;
		registeredProjectPaths: readonly string[];
		decision: KanbanWorkspaceTrustDecision;
	}> {
		const policy =
			(await this.terminalSessionManagerOptions.readAgentWorkspaceTrustPolicy?.()) ??
			DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY;
		const registeredProjectPaths =
			policy === "allow_all"
				? []
				: await loadRegisteredProjectPathsSafely(this.terminalSessionManagerOptions.listRegisteredProjectPaths);
		const decision = evaluateKanbanWorkspaceTrustDecisionSync({
			cwd: request.cwd,
			policy,
			projectPath: request.projectPath,
			registeredProjectPaths,
		});
		return {
			policy,
			registeredProjectPaths,
			decision,
		};
	}

	private async startTaskSessionHoldingPerTaskStartAndCodexStorageExclusivity(
		request: StartTaskSessionRequest,
		taskSessionStartOrigin: TaskSessionStartOrigin,
		arrival: TaskSessionStartRequestArrival,
		pendingUserDecisionKindBeforeProcessRestart?: RuntimeTaskSessionUserTurnKind | null,
		isTaskSessionStartStillRequested?: () => boolean,
		preflightAntigravityAutoCompactOverridePolicy?: AntigravityAutoCompactOverridePolicy,
		preflightWorkspaceTrustResolution?: {
			policy: RuntimeAgentWorkspaceTrustPolicy;
			registeredProjectPaths: readonly string[];
			decision: KanbanWorkspaceTrustDecision;
		},
		preflightCodexContextWindowAutoCompactPolicy?: CodexContextWindowAutoCompactPolicy,
		preflightClaudeAutoCompactWindowPolicy?: ClaudeAutoCompactWindowPolicy,
	): Promise<RuntimeTaskSessionSummary> {
		const { taskSessionStartRequestId, taskSessionStartRequestStartedAtIso } = arrival;
		this.admitTaskProcessLaunch(
			request.taskId,
			request.workspaceTaskId ?? request.taskConversationSessionMetadata?.workspaceTaskId,
		);
		// 拿到闸门的时刻。与「请求到达时刻」分开记是有意的，见 PtySessionSpawnAttribution 上的注释：
		// 到达时刻在闸门**之外**取，才看得见排队并发；闸门时刻在闸门**之内**取，才判得出互斥是否失效。
		const taskSessionStartExclusivityAcquiredAtIso = new Date().toISOString();
		const entry = this.ensureEntry(request.taskId);
		const explicitStopGenerationAtStart = this.explicitStopGenerationBySessionEntry.get(entry) ?? 0;
		const isTaskSessionStartCancelled = () =>
			isTaskSessionStartStillRequested?.() === false ||
			(request.beforeAgentProcessLaunch !== undefined &&
				explicitStopGenerationAtStart !== (this.explicitStopGenerationBySessionEntry.get(entry) ?? 0)) ||
			(request.automaticFailureContinuationEpisodeId !== undefined &&
				(this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown ||
					entry.summary.automaticAgentFailureContinuation?.episodeId !==
						request.automaticFailureContinuationEpisodeId ||
					!isAutomaticAgentFailureContinuationActive(entry.summary.automaticAgentFailureContinuation)));
		if (isTaskSessionStartCancelled()) return cloneSummary(entry.summary);
		// 有别的路径要起会话了，在途的自动重启就没有意义了：让它跑完只会把刚起的会话顶掉。
		// 自动重启自己走的是同一个私有方法，故按来源排除，否则它会把自己作废掉。
		if (taskSessionStartOrigin !== "auto_restart_after_pty_exit") {
			this.cancelPendingAutoRestart(entry);
		}
		// 同理，别的路径要起会话了，盯梢就该停；盯梢自己发起的这次除外（它的时限要跨过「再被拒一次」延续下去）。
		if (taskSessionStartOrigin !== "harness_background_session_reclaim_watch_auto_resume") {
			this.cancelPendingHarnessBackgroundSessionReclaimWatch(entry);
		}
		// 熔断的解除点。挂在 startTaskSession 而不是 refreshTaskTerminal，是因为它是所有人因入口的
		// 公共下游，一次覆盖三条、更难漏；且必须放在下面那道「已在活跃回合就早退」之前，否则用户在
		// 一个还活着的会话上点刷新时清不掉账。
		if (doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak(taskSessionStartOrigin)) {
			this.clearAutoRestartCircuitBreakStateOnHumanInitiatedStart(entry);
		}
		const previousRestartRequest = entry.restartRequest;
		entry.restartRequest = {
			kind: "task",
			request: {
				...cloneStartTaskSessionRequest(request),
				antigravityCarryForwardUndispatchedSeededStartupPrompt: undefined,
				revalidateExistingMainSessionHandoverTargetBeforeLaunch: undefined,
				beforeAgentProcessLaunch: undefined,
			},
		};
		if (entry.active && isSummaryInActiveTurn(entry.summary)) {
			// 这次启动被折叠进了已经在跑的那条会话。它不产生 pty，此前在归因通道里没有任何痕迹——
			// 而两个并发请求里被折叠的那个恰恰是并发的最强证据，不记的话剩下那个看起来就像一次
			// 孤零零的正常启动。
			recordTaskSessionStartRequestFoldedIntoRunningSession({
				taskId: request.taskId,
				taskSessionStartOrigin,
				taskSessionStartRequestId,
				taskSessionStartRequestStartedAtIso,
				taskSessionStartExclusivityAcquiredAtIso,
			});
			// 盯梢发起的这次被折叠：它没走到预检，而盯梢把「下一拍 / 清观测」全交给了预检，不在这里收尾就会停摆——
			// 计时器为空、观测却一直说「正在盯」，连 2h 时限都不会再执行。
			//
			// 选「明确结束盯梢」而不是「重新武装继续盯」：能走到这里，说明这个任务上有一条活着且在回合中
			// （running / awaiting_review）的 kanban 会话（refresh 被拒时不会停掉它；例如用户正在 kanban 终端里经
			// agent view attach 着那条后台会话）。继续盯只会每 5s 白问一次守护进程，等这条会话一离开回合，
			// 就由自动路径把它换代掉（停掉活会话 + `claude stop` 后台会话）——而「能安全收回」只判了后台会话，
			// 没判这条活会话能不能拆。
			// 自动路径只收紧不放宽：交还给人，面板改为「已停止自动等待」（取消 helper 负责复位观测），接管按钮照常可用。
			if (taskSessionStartOrigin === "harness_background_session_reclaim_watch_auto_resume") {
				this.cancelPendingHarnessBackgroundSessionReclaimWatch(entry);
			}
			return cloneSummary(entry.summary);
		}

		// 拒绝闸门必须站在换代块**之前**：下面那段会停掉旧 active 并 dispose 旧镜像，一旦先拆再拒，
		// 「不给续跑」就变成了「顺手把会话拆了」。放在折叠早退之后，是因为那条路上根本没有要续的东西
		// （会话正活着且在回合中），此时谈寻址没有意义。
		//
		// Cursor 续跑预检排在寻址解析之前：它可能把桶里唯一那段已建立的对话钉成身份，解析器随后就按 id 续跑。
		request = await this.resolveTaskSessionRequestWithCodexConversationStorageHome(request, entry);
		if (isTaskSessionStartCancelled()) return cloneSummary(entry.summary);
		// 路由退避只允许尝试已记录的原 ID。缺少转录时由下方预检拒绝，不能另存恢复意图。
		const routingRetry = arrival.codexRoutingRetryNativeId;
		if (!routingRetry && (await this.deferTaskSessionResumeWaitingForNativeConversationIdentity(entry, request)))
			return cloneSummary(entry.summary);
		if (isTaskSessionStartCancelled()) return cloneSummary(entry.summary);
		await this.refuseCodexResumeWithoutPersistedConversationBeforeAnyDestructiveStep(entry, request);
		if (isTaskSessionStartCancelled()) return cloneSummary(entry.summary);
		await this.refuseOrPinKanbanAssignedAgentNativeConversationResumeTargetBeforeAnyDestructiveStep(entry, request);
		if (isTaskSessionStartCancelled()) return cloneSummary(entry.summary);
		// Claude 后台会话预检同样排在寻址解析之前：它可能沿 `continued-in` 链改钉身份。
		await this.reclaimOrRefuseHarnessBackgroundSessionHoldingResumeTargetBeforeAnyDestructiveStep(entry, request);
		if (isTaskSessionStartCancelled()) return cloneSummary(entry.summary);
		const resumeAddressingResolvedBeforeAnyDestructiveStep = this.resolveResumeAddressingForTaskSessionStart(
			request,
			entry,
		);
		if (
			routingRetry &&
			(resumeAddressingResolvedBeforeAnyDestructiveStep.kind !== "addressed_by_observed_agent_native_session_id" ||
				resumeAddressingResolvedBeforeAnyDestructiveStep.taskAgentSessionInitialization.sourceSessionId !==
					routingRetry)
		)
			this.refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(
				entry,
				request,
				"原生会话寻址已变化，已停止路由重试。请核对会话身份后手动续接。",
			);
		if (resumeAddressingResolvedBeforeAnyDestructiveStep.kind === "refused_ambiguous_execution_working_directory") {
			this.refuseResumeAddressingWithoutDisturbingExistingSession(
				entry,
				request,
				resumeAddressingResolvedBeforeAnyDestructiveStep,
			);
		}

		const stoppedPriorActiveProcess = Boolean(entry.active);
		// Antigravity / Codex / Claude 的上下文窗口与自动压缩策略以及跨 Harness 工作区信任策略属于只读全局配置，
		// 须在停掉旧 PTY 之前完成读取：若全局 config.json 损坏，重启应原样失败而不误杀仍在运行的旧会话。
		const antigravityAutoCompactOverridePolicy =
			request.agentId === "antigravity"
				? (preflightAntigravityAutoCompactOverridePolicy ??
					(await this.terminalSessionManagerOptions.readAntigravityAutoCompactOverridePolicy?.()))
				: undefined;
		const codexContextWindowAutoCompactPolicy =
			request.agentId === "codex"
				? (preflightCodexContextWindowAutoCompactPolicy ??
					(await this.terminalSessionManagerOptions.readCodexContextWindowAutoCompactPolicy?.()))
				: undefined;
		const claudeAutoCompactWindowPolicy =
			request.agentId === "claude"
				? (preflightClaudeAutoCompactWindowPolicy ??
					(await this.terminalSessionManagerOptions.readClaudeAutoCompactWindowPolicy?.()))
				: undefined;
		if (isTaskSessionStartCancelled()) return cloneSummary(entry.summary);
		const workspaceTrustResolution =
			preflightWorkspaceTrustResolution ?? (await this.resolveWorkspaceTrustPreflightForStartRequest(request));
		if (isTaskSessionStartCancelled()) return cloneSummary(entry.summary);
		const evaluateWorkspaceTrustForDirectory = (effectiveDirectoryPath: string): KanbanWorkspaceTrustDecision =>
			evaluateKanbanWorkspaceTrustDecisionSync({
				cwd: effectiveDirectoryPath,
				policy: workspaceTrustResolution.policy,
				projectPath: request.projectPath,
				registeredProjectPaths: workspaceTrustResolution.registeredProjectPaths,
			});

		if (entry.active) {
			stopWorkspaceTrustTimers(entry.active);
			clearStartupReadinessTimer(entry.active);
			clearOutputReactionTimer(entry.active);
			settleActiveProgrammaticDelivery(entry.active, "delivery_failed", "session_ended_before_delivery");
			clearTaskChatInputDeliveryContentionVisibility(entry);
			clearTaskChatInputDeliveryTimer(entry.active);
			clearSubmitConfirmTimer(entry.active);
			discardPendingOutputAnalysis(entry.active);
			// 摘跑上一代的 cleanup。形态照抄 stopTaskSession：先摘走、再置 null、再执行，保证恰好跑一次。
			//
			// 换代块此前全程不碰 onSessionCleanup，于是错在两头：被换掉的那一代的清理**永远不会**被执行；
			// 而它迟到的 onExit 读到的已是新代的 active，摘走并提前跑掉的反倒是**新代**那一份。
			// Codex 控制宿主的 spawn 失败与强杀兜底也经 launch.cleanup；监督进程同时负责自己的退出清理。
			const supersededSessionCleanup = entry.active.onSessionCleanup;
			entry.active.onSessionCleanup = null;
			const supersededPtySession = entry.active.session;
			supersededPtySession.stop();
			const supersededHostedPtyExit = supersededPtySession.waitForHostedPtyExitAfterStopRequest?.();
			entry.active = null;
			if (supersededSessionCleanup) {
				supersededSessionCleanup().catch(() => {
					// Best effort: cleanup failure is non-critical.
				});
			}
			if (supersededHostedPtyExit) await supersededHostedPtyExit;
			if (isTaskSessionStartCancelled()) return cloneSummary(entry.summary);
		}
		entry.terminalStateMirror?.dispose();
		this.setTerminalStateMirror(entry, null);
		// 闸门的第二道保险（见 runTaskSessionStartExclusivelyPerTask 上方）：记下走到这一步时 active 槽位
		// 的样子（此处必为 null——要么本来就是，要么刚被上面的换代块置空），下面装载前再核对一次。
		const activeSlotObservedBeforeSpawn = entry.active;
		const cols = Number.isFinite(request.cols) && (request.cols ?? 0) > 0 ? Math.floor(request.cols ?? 0) : 120;
		const rows = Number.isFinite(request.rows) && (request.rows ?? 0) > 0 ? Math.floor(request.rows ?? 0) : 40;
		const terminalStateMirror = new TerminalStateMirror(cols, rows, {
			onInputResponse: (data) => {
				if (!entry.active || this.hasLiveOutputListener(entry)) {
					return;
				}
				this.writeAdmittedTaskTerminalBytes(request.taskId, entry.active, "terminal_protocol_reply", data);
			},
		});

		// 准备阶段（工作目录物化 + adapter 启动准备）与 spawn 在「失败时留下什么」上必须一致。
		// 此前这两次 await 抛出时：新建的镜像既没被 dispose（纯泄漏），也没被装载，而
		// entry.terminalStateMirror 在上面的换代块里已经置空 —— 于是这个 task 的 restore 快照永久为空，
		// 前端把空快照当作自动续跑的权威信号，反复重挂反复续跑。这条路径漏掉的话，
		// 「切断实例 churn 放大环」这件事只做了 spawn 那一半。
		// 会话自身的元数据兜底：即便调用方漏传（refreshTaskTerminal 历史上就重建过一份不带 metadata 的
		// 启动请求），只读约束与「从主会话当前回合分叉」这两件事也必须按会话真实身份来，不能在重启后丢掉。
		// 方向恒为「只收紧不放宽」：request 缺席时读 summary 上一代盖的章。
		const taskConversationSessionMetadataForLaunch =
			request.taskConversationSessionMetadata ?? entry.summary.taskConversationSessionMetadata;
		// 上面那道前置闸门已经把拒绝态排除干净，这里只剩「按 id」与「cwd-latest」两种。
		const resumeAddressing = resumeAddressingResolvedBeforeAnyDestructiveStep;
		const pendingForkPrompt = entry.pendingAntigravityForkPromptForResume?.prompt;
		// 仅由手动续接带回首发。消息唤醒已有独立的投递请求，不能向同一输入框再写入旧消息。
		const resumeCause = request.priorAgentConversationResumption?.resumptionCause;
		const manualResume =
			resumeCause === "user_requested_agent_session_restart" ||
			resumeCause === "explicit_task_main_agent_session_resume" ||
			(resumeCause === "durable_task_conversation_session_resume" &&
				taskSessionStartOrigin === "external_entry_point");
		const carriedAntigravityPrompt =
			request.antigravityCarryForwardUndispatchedSeededStartupPrompt ??
			(request.agentId === "antigravity" &&
			manualResume &&
			resumeAddressing.kind === "addressed_by_observed_agent_native_session_id" &&
			resumeAddressing.taskAgentSessionInitialization.sourceSessionId === pendingForkPrompt?.conversationId
				? pendingForkPrompt
				: undefined);
		let launch: PreparedAgentLaunch | undefined;
		const throwIfTaskSessionStartWasCancelled = () => {
			if (isTaskSessionStartCancelled()) throw new Error("侧会话恢复请求已取消");
		};
		const runtimeSessionIncarnationId = randomUUID();
		const codexConversationStorageHomeDirectoryPath =
			request.agentId === "codex" ? request.env?.CODEX_HOME : undefined;
		let pendingKanbanAssignedNativeIdentity: ReturnType<
			TerminalSessionManager["preparePendingKanbanAssignedAgentNativeConversationSessionIdentity"]
		> = null;
		const committedKanbanAssignedNativeIdentityRef: {
			current: {
				previousAgentId: RuntimeAgentId | null;
				previousNativeConversationSessionIdentity: RuntimeAgentNativeConversationSessionIdentity | null | undefined;
				assignedNativeSessionId: string;
			} | null;
		} = { current: null };
		let antigravityForkSideEffectInvokedPreLaunchGate = false;
		const invokeBeforeAgentProcessLaunch = async (
			handedStartupPromptText: string,
			options?: { beforeNativeForkPreparation?: boolean },
		) => {
			if (!request.beforeAgentProcessLaunch) return;
			try {
				await request.beforeAgentProcessLaunch(
					{
						...cloneSummary(entry.summary),
						agentId: request.agentId,
						runtimeSessionIncarnationId,
						workspacePath: request.cwd,
					},
					{
						startupPromptTextAsHandedToAgent: handedStartupPromptText,
						...(options?.beforeNativeForkPreparation ? { beforeNativeForkPreparation: true } : {}),
					},
				);
			} catch (error) {
				if (error instanceof PreLaunchGateRejectedError) {
					throw error;
				}
				throw new PreLaunchGateRejectedError(error instanceof Error ? error.message : String(error), {
					cause: error,
				});
			}
			throwIfTaskSessionStartWasCancelled();
		};
		try {
			await materializeTaskAgentSessionForExecutionWorkingDirectory({
				initialization:
					request.agentId === "antigravity" && isPriorAgentConversationResumptionRequested(request)
						? undefined
						: request.taskAgentSessionInitialization,
				executionWorkingDirectoryPath: request.cwd,
				cursorAgentChatStoreEnvironmentOverrides: pickCursorAgentChatStoreEnvironmentOverrides(request.env),
				homeDirectoryPath: process.platform === "win32" ? request.env?.USERPROFILE : request.env?.HOME,
			});
			throwIfTaskSessionStartWasCancelled();
			pendingKanbanAssignedNativeIdentity =
				this.preparePendingKanbanAssignedAgentNativeConversationSessionIdentity(request);
			throwIfTaskSessionStartWasCancelled();
			if (
				!isPriorAgentConversationResumptionRequested(request) &&
				resumeAddressing.kind !== "addressed_by_observed_agent_native_session_id"
			) {
				await request.revalidateTaskConversationSessionMainContextForkSource?.();
				throwIfTaskSessionStartWasCancelled();
			}
			launch = await prepareAgentLaunch({
				priorTaskSessionSummary: entry.summary,
				taskId: request.taskId,
				runtimeSessionIncarnationId,
				taskConversationSessionMetadata: taskConversationSessionMetadataForLaunch,
				agentId: request.agentId,
				binary: request.binary,
				args: request.args,
				additionalAgentStartupArgumentsForThisRestart: request.additionalAgentStartupArgumentsForThisRestart,
				taskAgentPermissionMode: request.taskAgentPermissionMode,
				cwd: request.cwd,
				prompt: request.prompt,
				images: request.images,
				startInPlanMode: request.startInPlanMode,
				priorAgentConversationResumption: request.priorAgentConversationResumption,
				taskConversationMode: request.taskConversationMode,
				env: request.env,
				antigravityAutoCompactOverridePolicy,
				codexContextWindowAutoCompactPolicy,
				claudeAutoCompactWindowPolicy,
				shouldAutoTrustWorkspaceDirectory: workspaceTrustResolution.decision.trusted,
				resolveShouldAutoTrustWorkspaceDirectory: (effectiveDirectoryPath) =>
					evaluateWorkspaceTrustForDirectory(effectiveDirectoryPath).trusted,
				codexConversationStorageHomeDirectoryPath:
					request.agentId === "codex" ? request.env?.CODEX_HOME : undefined,
				workspaceId: request.workspaceId,
				parentSessionId: request.parentSessionId,
				taskAgentSessionInitialization: request.taskAgentSessionInitialization,
				taskConversationSessionContextForkSourceNativeSessionId:
					request.taskConversationSessionContextForkSourceNativeSessionId,
				isLaunchCancelled: isTaskSessionStartCancelled,
				beforeAntigravityNativeForkSideEffect: async (handedStartupPromptText) => {
					throwIfTaskSessionStartWasCancelled();
					await request.revalidateExistingMainSessionHandoverTargetBeforeLaunch?.();
					throwIfTaskSessionStartWasCancelled();
					if (
						!isPriorAgentConversationResumptionRequested(request) &&
						resumeAddressing.kind !== "addressed_by_observed_agent_native_session_id"
					) {
						await request.revalidateTaskConversationSessionMainContextForkSource?.();
						throwIfTaskSessionStartWasCancelled();
					}
					await invokeBeforeAgentProcessLaunch(handedStartupPromptText, {
						beforeNativeForkPreparation: true,
					});
					antigravityForkSideEffectInvokedPreLaunchGate = true;
				},
				antigravityCarryForwardUndispatchedSeededStartupPrompt: carriedAntigravityPrompt,
				// 按-id 重启寻址。刻意**不**经 materializeTaskAgentSessionForExecutionWorkingDirectory：
				// 那个函数是给「从别人的历史会话播种一张新卡」用的，源转录不存在时会 throw；而这里的转录
				// 本来就在这个 cwd 里，让它把一次刷新变成硬失败没有任何道理。
				observedAgentNativeConversationSessionResumeAddressing:
					resumeAddressing.kind === "addressed_by_observed_agent_native_session_id"
						? resumeAddressing.taskAgentSessionInitialization
						: undefined,
				kanbanAssignedAgentNativeConversationSessionIdForFreshStart:
					pendingKanbanAssignedNativeIdentity?.nativeSessionIdForFreshStart,
				readOnlyQuestionSession:
					taskConversationSessionMetadataForLaunch?.taskConversationSessionRole === "by_the_way",
				forkLatestWorkingDirectorySession:
					taskConversationSessionMetadataForLaunch?.taskConversationSessionContextSource ===
						"forked_from_main_current_turn" ||
					taskConversationSessionMetadataForLaunch?.taskConversationSessionContextSource ===
						"forked_from_conversation_session",
				terminalAgentModelOverrideSettings: request.terminalAgentModelOverrideSettings,
				codexReasoningEffortOverride: request.codexReasoningEffortOverride,
				codexRetiredWriterPermissionArguments: request.usesLegacyCodexProfilePermissions
					? request.codexRetiredWriterResumeSettings?.permissionArguments
					: undefined,
				codexRetiredWriterSqliteHomeDirectoryPath:
					request.codexRetiredWriterResumeSettings?.sqliteHomeDirectoryPath,
			});
			throwIfTaskSessionStartWasCancelled();
			// adapter 可能等待信任配置与启动扩展准备；真正 spawn 前再核对来源。
			await request.revalidateExistingMainSessionHandoverTargetBeforeLaunch?.();
			throwIfTaskSessionStartWasCancelled();
			if (
				!isPriorAgentConversationResumptionRequested(request) &&
				resumeAddressing.kind !== "addressed_by_observed_agent_native_session_id"
			) {
				await request.revalidateTaskConversationSessionMainContextForkSource?.();
				throwIfTaskSessionStartWasCancelled();
			}
		} catch (error) {
			if (isTaskSessionStartCancelled()) {
				entry.restartRequest = previousRestartRequest;
				terminalStateMirror.dispose();
				await launch?.cleanup?.();
				return cloneSummary(entry.summary);
			}
			if (error instanceof PreLaunchGateRejectedError) {
				await launch?.cleanup?.();
				entry.restartRequest = previousRestartRequest;
				this.installPreLaunchGateRejectionTerminalStateMirror({
					entry,
					terminalStateMirror,
					rejectionMessage: error.message,
					stoppedPriorActiveProcess,
				});
				throw error;
			}
			const prepareFailureMessage = error instanceof Error ? error.message : String(error);
			this.installFailureExplainingTerminalStateMirrorAndMarkTaskSessionFailed(
				entry,
				request,
				terminalStateMirror,
				prepareFailureMessage,
			);
			// 若在 Antigravity 原生 session/fork 前置回调已放行后、准备阶段在真正 spawn PTY 之前失败，
			// 则明确告知调用方进程未启动，避免上游把未 spawn 的启动尝试卡在 waiting_for_evidence。
			if (
				antigravityForkSideEffectInvokedPreLaunchGate &&
				!(error instanceof PtyAgentProcessConfirmedNotSpawnedError) &&
				!(error instanceof NonRetryableAgentSessionLaunchPreparationError)
			) {
				throw new PtyAgentProcessConfirmedNotSpawnedError(prepareFailureMessage, { cause: error });
			}
			throw error;
		}

		void recordTaskSessionStartDiagnostic({
			event: "phase_completed",
			phase: "server_session_preparation",
			workspaceId: request.workspaceId ?? "(unknown)",
			taskId: request.taskId,
			requestedAgentId: request.agentId,
			effectiveAgentId: request.agentId,
			runtimeSessionIncarnationId,
			elapsedMs: Math.max(0, now() - Date.parse(taskSessionStartRequestStartedAtIso)),
			error: null,
			session: null,
		});
		const scratchDirectoryPath = request.workspaceId
			? await ensureTaskScratchDirectory({
					workspaceId: request.workspaceId,
					taskId: request.workspaceTaskId ?? request.taskId,
				}).catch(() => null)
			: null;
		const fileExchangeDirs = request.workspaceId
			? await ensureTaskFileExchangeDirectories({
					workspaceId: request.workspaceId,
					taskId: request.workspaceTaskId ?? request.taskId,
				}).catch(() => null)
			: null;
		const taskContextEnv = {
			...(process.env.KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH
				? { KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH: process.env.KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH }
				: {}),
			KANBAN_VISUALIZATION_PUBLISH_COMMAND_JSON: JSON.stringify(resolveKanbanCommandParts()),
			KANBAN_TASK_ID: request.workspaceTaskId ?? request.taskId,
			KANBAN_ATTEMPT_ID: request.taskId,
			CLINE_KANBAN_TASK_ID: request.workspaceTaskId ?? request.taskId,
			CLINE_KANBAN_ATTEMPT_ID: request.taskId,
			KANBAN_TASK_CONVERSATION_SESSION_ID: request.taskId,
			KANBAN_PROJECT_PATH: request.projectPath ?? request.cwd,
			CLINE_KANBAN_PROJECT_PATH: request.projectPath ?? request.cwd,
			...(request.workspaceId
				? {
						[KANBAN_HOOK_TASK_ID_ENV]: request.taskId,
						[KANBAN_HOOK_WORKSPACE_ID_ENV]: request.workspaceId,
					}
				: {}),
			...(scratchDirectoryPath ? { [KANBAN_TASK_SCRATCH_DIR_ENV]: scratchDirectoryPath } : {}),
			...(fileExchangeDirs
				? {
						[KANBAN_TASK_INBOX_DIR_ENV]: fileExchangeDirs.inboxDir,
						[KANBAN_TASK_OUTBOX_DIR_ENV]: fileExchangeDirs.outboxDir,
						[KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV]: fileExchangeDirs.outboxDir,
					}
				: {}),
		};
		const env = buildTerminalEnvironment({ forceColor: true }, request.env, launch.env, taskContextEnv);
		const antigravityCliVersionAtLaunch =
			request.agentId === "antigravity"
				? await readAntigravityLaunchVersion(launch.binary ?? request.binary, env, request.cwd)
				: undefined;
		if (isTaskSessionStartCancelled()) {
			entry.restartRequest = previousRestartRequest;
			terminalStateMirror.dispose();
			await launch.cleanup?.();
			return cloneSummary(entry.summary);
		}
		env.KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID = runtimeSessionIncarnationId;
		let codexControlHost: Awaited<ReturnType<typeof prepareCodexNativeSessionControlHostLaunch>> = null;
		try {
			if (request.agentId === "codex" && request.workspaceId) {
				codexControlHost =
					(await this.terminalSessionManagerOptions.prepareCodexNativeSessionControlHostLaunch?.({
						binary: launch.binary ?? request.binary,
						arguments: launch.args,
						workingDirectoryPath: request.cwd,
						environment: env,
						workspaceId: request.workspaceId,
						conversationSessionId: request.taskId,
						runtimeSessionIncarnationId,
					})) ?? null;
			}
			if (request.agentId === "codex" && request.workspaceId && process.platform !== "win32") {
				const editorBridge = await prepareCodexDraftStashEditorBridge({
					workspaceId: request.workspaceId,
					conversationSessionId: request.taskId,
					runtimeSessionIncarnationId,
					environment: env,
				});
				Object.assign(env, editorBridge.environmentOverrides);
			}
		} catch (error) {
			await codexControlHost?.cleanup();
			await launch.cleanup?.();
			if (isTaskSessionStartCancelled()) {
				terminalStateMirror.dispose();
				return cloneSummary(entry.summary);
			}
			this.installFailureExplainingTerminalStateMirrorAndMarkTaskSessionFailed(
				entry,
				request,
				terminalStateMirror,
				error instanceof Error ? error.message : String(error),
			);
			throw error;
		}
		if (codexControlHost) {
			const adapterCleanup = launch.cleanup;
			const hostCleanup = codexControlHost.cleanup;
			launch.cleanup = async () => {
				await hostCleanup();
				await adapterCleanup?.();
			};
		}
		if (isTaskSessionStartCancelled()) {
			terminalStateMirror.dispose();
			await launch.cleanup?.();
			return cloneSummary(entry.summary);
		}

		// Adapters can wrap the configured agent binary when they need extra runtime wiring
		// (for example, Codex uses a wrapper script to watch session logs for hook transitions).
		const commandBinary = codexControlHost?.binary ?? launch.binary ?? request.binary;
		const commandArgs = codexControlHost?.args ?? [...launch.args];
		// 取证与启动并行。不要在重启退避、Stop 和安装进程的路径上等待文件系统。
		const claudeLaunch =
			request.agentId === "claude"
				? captureClaudeTaskLaunch(commandBinary, commandArgs.slice(0, launch.claudeOptionCount), {
						env,
						cwd: request.cwd,
					})
				: undefined;
		const hasCodexLaunchSignature = [commandBinary, ...commandArgs].some((part) =>
			part.toLowerCase().includes("codex"),
		);
		const preActiveOutputChunks: Buffer[] = [];
		const handleTaskOutput = (chunk: Buffer): void => {
			if (!entry.active) {
				preActiveOutputChunks.push(chunk);
				if (preActiveOutputChunks.length > MAX_PRE_ACTIVE_OUTPUT_CHUNKS_BUFFERED_BEFORE_SESSION_INSTALL) {
					preActiveOutputChunks.shift();
				}
				return;
			}

			this.processTaskAgentPtyOutputChunk(request.taskId, entry, chunk);
			if (this.codexDraftStashRecoveryTaskIds.has(request.taskId))
				void this.resumeCodexDraftStashRetainedInput(request.taskId);
		};
		// 必须紧贴 spawn 且位于它之前武装：Claude 子进程一启动就可能恢复后台 task notification，
		// 继而同步触发 UserPromptSubmit hook。放在 prepareAgentLaunch 之后可避免 launch 准备失败留下假守卫；
		// 若等 spawn 返回后才写，通知又可能在守卫落定前穿过去并启动新一轮生成。
		const armsRestorationContinuationGuard = resolvePriorAgentConversationResumptionPolicy(
			request.priorAgentConversationResumption,
		).armsRestorationContinuationGuard;
		if (armsRestorationContinuationGuard) {
			const restoringSummary = updateSummary(entry, {
				restorationContinuationGuardState: "restoring_agent_conversation_without_starting_new_turn",
			});
			this.emitSummary(restoringSummary);
		}
		let managedArgumentStartupRegistration: Awaited<ReturnType<typeof beginManagedTaskPromptDelivery>> | null = null;
		let session: TerminalPtyProcessHandle;
		// 「这条 PTY 在 entry.active 装载完成之前就退出了」的挂起事件。此刻还没有任何状态可更新，
		// 直接丢弃会留下一条已死却仍标 running、且**永远等不到第二次退出事件**的会话。与输出侧的
		// preActiveOutputChunks 是同一个道理：先挂起，装载完成后立刻补投。
		//
		// 装载点消费一次之后本变量再无读者，因此「正常退出后（active 已被置空）又写进来一次」是死写，
		// 不会造成重复补投。
		let ptyExitEventArrivedBeforeActiveWasInstalled: PtyExitEvent | null = null;
		let hasInstalledActiveForThisSpawn = false;
		// 提成具名闭包而不是内联在 onExit 里，是为了让装载点能复用同一条退出链路补投挂起事件——
		// 状态迁移、监听者通知、自动重启判定、cleanup 摘跑，一步都不能少，抄第二份必然走样。
		const handleTaskPtySessionExit = (event: PtyExitEvent): void => {
			const currentEntry = this.entries.get(request.taskId);
			if (!currentEntry) {
				return;
			}
			const currentActive = currentEntry.active;
			if (!currentActive) {
				// 装载尚未发生 ⇒ 这条 PTY 死得比装载还早。挂起，等装载完成后补投（见下方消费点）。
				// 装载之后再走到这里，说明会话是被 stop / force-stop / 换代按既定路径拆掉的，
				// 那些路径已各自把状态收好，不该再补投任何东西。
				if (!hasInstalledActiveForThisSpawn) {
					ptyExitEventArrivedBeforeActiveWasInstalled = event;
				}
				return;
			}
			// 换代身份守卫。没有它，一条**上一代**的迟到退出事件会把当前这条活着的会话整个拆掉：
			// 打掉 entry.active、把 summary 迁成已退出、通知所有监听者、再触发一次自动重启。
			// 换代块先 stop()（只是 SIGTERM）再置空 active，而真正的 exit 事件只能异步投递，
			// 进程内 shell 从 stop() 到装载新代之间没有 await，也就是说那条路径上的错配是确定的、
			// 不是罕见竞态。
			//
			// 判据取对象身份而不是 terminalSessionIncarnationToken：manager 内部已有 7 处同形先例
			// （`currentActive !== active`），token 的既有职责是跨 manager 边界给 runtime-api 用，
			// 那是另一个场景。对象身份还天生唯一、不可能与手写的令牌字面量失同步。
			if (currentActive.session !== session) {
				return;
			}
			this.settleUnconfirmedManagedArgumentStartupDelivery(currentEntry);
			this.finalizeTaskAgentPtyProcessExit(request.taskId, currentEntry, currentActive, event);
		};
		const hostedTerminalPtyProcessSpawner = this.terminalSessionManagerOptions.hostedTerminalPtyProcessSpawner;
		try {
			managedArgumentStartupRegistration =
				this.terminalSessionManagerOptions.enableManagedTaskPromptDeliveryRecording &&
				request.workspaceId &&
				request.prompt?.trim() &&
				!isPriorAgentConversationResumptionRequested(request) &&
				!launch.deferredStartupPromptText
					? await beginManagedTaskPromptDelivery({
							workspaceId: request.workspaceId,
							taskId: request.taskId,
							workspaceTaskId: request.workspaceTaskId,
							text: request.prompt,
							origin: { messageType: "session_startup", sourceLabel: "启动参数提交" },
							deliveryStrategy: "session_startup",
							imageAttachments: request.images,
							summary: { ...entry.summary, runtimeSessionIncarnationId },
						})
					: null;
			if (managedArgumentStartupRegistration)
				this.managedArgumentStartupDeliveryByTaskId.set(request.taskId, {
					handle: managedArgumentStartupRegistration.handle,
					// 与原生转录比对的是实际交给 agent 的正文（带图时含图片路径），Queue 条目仍记用户原文。
					text: launch.startupPromptTextAsHandedToAgent ?? request.prompt ?? "",
					runtimeSessionIncarnationId,
				});
			throwIfTaskSessionStartWasCancelled();
			const handedStartupPromptText =
				launch.deferredStartupPromptText ?? launch.startupPromptTextAsHandedToAgent ?? request.prompt;
			const beforeAgentProcessLaunch =
				request.beforeAgentProcessLaunch || pendingKanbanAssignedNativeIdentity
					? async () => {
							await invokeBeforeAgentProcessLaunch(handedStartupPromptText);
							throwIfTaskSessionStartWasCancelled();
							if (pendingKanbanAssignedNativeIdentity) {
								// 仅在调用方门禁与取消检查均通过后、真正 spawn 之前写入内存、广播并落盘预分配/播种身份。
								committedKanbanAssignedNativeIdentityRef.current = {
									previousAgentId: entry.summary.agentId,
									previousNativeConversationSessionIdentity:
										entry.summary.agentNativeConversationSessionIdentity,
									assignedNativeSessionId:
										pendingKanbanAssignedNativeIdentity.identityToEstablishBeforeSpawn.nativeSessionId,
								};
								await this.establishAgentNativeConversationSessionIdentityAndPersistImmediately(
									entry,
									request,
									pendingKanbanAssignedNativeIdentity.identityToEstablishBeforeSpawn,
								);
							}
							throwIfTaskSessionStartWasCancelled();
						}
					: undefined;
			if (!hostedTerminalPtyProcessSpawner) await beforeAgentProcessLaunch?.();
			throwIfTaskSessionStartWasCancelled();
			// host 模式下 spawn 是异步的：await 期间到达的输出与退出由上面的装载前缓存兜住（preActiveOutputChunks /
			// ptyExitEventArrivedBeforeActiveWasInstalled）。非 host 模式保持同步 spawn，时序与以往完全一致。
			session = hostedTerminalPtyProcessSpawner
				? await hostedTerminalPtyProcessSpawner.spawnHostedTerminalPtyProcess({
						taskId: request.taskId,
						hostedSessionKind: "task_agent_session",
						beforeAgentProcessLaunch,
						binary: commandBinary,
						args: commandArgs,
						cwd: request.cwd,
						env,
						cols,
						rows,
						onData: (chunk) => {
							handleTaskOutput(chunk);
						},
						onExit: (event) => {
							handleTaskPtySessionExit(event);
						},
					})
				: PtySession.spawn({
						binary: commandBinary,
						args: commandArgs,
						cwd: request.cwd,
						env,
						cols,
						rows,
						spawnAttribution: {
							reason: "task_agent_session",
							taskId: request.taskId,
							taskSessionStartOrigin,
							taskSessionStartRequestId,
							taskSessionStartRequestStartedAtIso,
							taskSessionStartExclusivityAcquiredAtIso,
						},
						onData: (chunk) => {
							handleTaskOutput(chunk);
						},
						onExit: (event) => {
							handleTaskPtySessionExit(event);
						},
					});
		} catch (error) {
			if (launch.cleanup) {
				void launch.cleanup().catch(() => {
					// Best effort: cleanup failure is non-critical.
				});
			}
			if (isTaskSessionStartCancelled()) {
				if (managedArgumentStartupRegistration) {
					this.managedArgumentStartupDeliveryByTaskId.delete(request.taskId);
					settleManagedTaskPromptDeliveryWithoutBlocking(managedArgumentStartupRegistration.handle, {
						status: "delivery_failed",
						reason: "cancelled_before_delivery",
					});
				}
				entry.restartRequest = previousRestartRequest;
				if (committedKanbanAssignedNativeIdentityRef.current) {
					const rollbackSnapshot = committedKanbanAssignedNativeIdentityRef.current;
					const rolledBackSummary = updateSummary(entry, {
						agentId: rollbackSnapshot.previousAgentId,
						agentNativeConversationSessionIdentity: rollbackSnapshot.previousNativeConversationSessionIdentity,
						...(armsRestorationContinuationGuard ? { restorationContinuationGuardState: "inactive" } : {}),
					});
					for (const listener of entry.listeners.values()) {
						listener.onState?.(cloneSummary(rolledBackSummary));
					}
					this.emitSummary(rolledBackSummary);
					await this.rollbackUnspawnedKanbanAssignedAgentNativeConversationSessionIdentityAfterPreSpawnCancellation(
						request.taskId,
						rollbackSnapshot.assignedNativeSessionId,
					);
				} else if (
					armsRestorationContinuationGuard &&
					entry.summary.restorationContinuationGuardState ===
						"restoring_agent_conversation_without_starting_new_turn"
				) {
					const disarmedSummary = updateSummary(entry, {
						restorationContinuationGuardState: "inactive",
					});
					this.emitSummary(disarmedSummary);
				}
				terminalStateMirror.dispose();
				return cloneSummary(entry.summary);
			}
			// 调用方 `beforeAgentProcessLaunch` 门禁主动拦截且 100% 确认未 spawn：
			// 不套用 `Failed to launch "<bin>":` 前缀，不将未起过的会话标成 failed/error，
			// 还原未获准的 restartRequest，仍装载非空镜像防止前端空镜像自动续跑环。
			if (error instanceof PreLaunchGateRejectedError) {
				if (managedArgumentStartupRegistration) {
					this.managedArgumentStartupDeliveryByTaskId.delete(request.taskId);
					settleManagedTaskPromptDeliveryWithoutBlocking(managedArgumentStartupRegistration.handle, {
						status: "delivery_failed",
						reason: "cancelled_before_delivery",
					});
				}
				entry.restartRequest = previousRestartRequest;
				this.installPreLaunchGateRejectionTerminalStateMirror({
					entry,
					terminalStateMirror,
					rejectionMessage: error.message,
					stoppedPriorActiveProcess,
				});
				throw error;
			}
			// 把失败原因写进这份新镜像并**装载**它，而不是 dispose 掉。
			//
			// 此前这里 dispose 掉新镜像、又不回填 entry.terminalStateMirror（它在换代块里已被置空），
			// 于是一次启动失败就让这个 task 的 restore 快照**永久**为空。而前端把「空快照 + pid 为空」
			// 当作「服务器死过一次、镜像已丢」的权威信号去自动续跑，那道守卫又是 per-终端实例的——
			// 换标签页、切卡片、被 LRU 驱逐后重挂，全都重置。空快照永久化 ⇒ 每一个挂到这个 task 上的
			// 终端实例都会自动续跑一次，而每次续跑失败又把空快照续上，环就是这么闭合的。
			// 装一份写着失败原因的镜像同时解决两件事：环断了，用户也终于看得见为什么起不来。
			const spawnFailureMessage = formatSpawnFailure(commandBinary, error);
			if (managedArgumentStartupRegistration) {
				this.managedArgumentStartupDeliveryByTaskId.delete(request.taskId);
				settleManagedTaskPromptDeliveryWithoutBlocking(managedArgumentStartupRegistration.handle, {
					status: "delivery_failed",
					reason: "no_active_terminal_session",
				});
			}
			this.installFailureExplainingTerminalStateMirrorAndMarkTaskSessionFailed(
				entry,
				request,
				terminalStateMirror,
				spawnFailureMessage,
			);
			if (error instanceof PtyAgentProcessConfirmedNotSpawnedError)
				throw new PtyAgentProcessConfirmedNotSpawnedError(spawnFailureMessage, { cause: error });
			throw new Error(spawnFailureMessage);
		}
		if (isTaskSessionStartCancelled()) {
			session.stop();
			terminalStateMirror.dispose();
			if (managedArgumentStartupRegistration) {
				this.managedArgumentStartupDeliveryByTaskId.delete(request.taskId);
				settleManagedTaskPromptDeliveryWithoutBlocking(managedArgumentStartupRegistration.handle, {
					status: "delivery_failed",
					reason: "cancelled_before_delivery",
				});
			}
			void launch.cleanup?.().catch(() => {});
			return cloneSummary(entry.summary);
		}

		// 输出反应框架：仅当「连接中断自动续跑」开关开启、且有 reaction 适用于该 agent
		// （第一版为 Claude / Codex）时才挂载。挂载即异步幂等落盘续跑指令文件，确保
		// 注入时文件已存在可被 agent 读取。
		const outputReactionEngine = this.resolveOutputReactionEngine(request);
		const outputReactionSession = outputReactionEngine?.createSessionState(request.agentId) ?? null;
		const hasInitialUserContent = Boolean(
			request.prompt.trim() || request.images?.some((image) => image.data.trim()),
		);
		if (outputReactionEngine !== null) {
			void ensureNetworkInterruptionResumeInstructionsFile().catch(() => {
				// 落盘失败不阻断续跑：注入体仍引用确定性路径，文件稍后可补写。
			});
		}

		const effectiveWorkspaceTrustCwd = launch.effectiveWorkingDirectoryPath ?? request.cwd;
		const effectiveWorkspaceTrustDecision =
			effectiveWorkspaceTrustCwd === request.cwd
				? workspaceTrustResolution.decision
				: evaluateWorkspaceTrustForDirectory(effectiveWorkspaceTrustCwd);
		const shouldAutoConfirmWorkspaceTrust =
			shouldAutoConfirmClaudeWorkspaceTrust(
				request.agentId,
				effectiveWorkspaceTrustCwd,
				effectiveWorkspaceTrustDecision.trusted,
			) ||
			shouldAutoConfirmCodexWorkspaceTrust(
				request.agentId,
				effectiveWorkspaceTrustCwd,
				effectiveWorkspaceTrustDecision.trusted,
			) ||
			(hasCodexLaunchSignature && effectiveWorkspaceTrustDecision.trusted);
		const active: ActiveProcessState = {
			session,
			isCodexRoutingRetry: Boolean(routingRetry),
			workspaceTrustBuffer:
				shouldAutoConfirmWorkspaceTrust ||
				request.agentId === "codex" ||
				hasCodexLaunchSignature ||
				request.agentId === "claude" ||
				request.agentId === "kimi" ||
				(request.agentId === "antigravity" && !effectiveWorkspaceTrustDecision.trusted)
					? ""
					: null,
			cols,
			rows,
			terminalProtocolFilter: createTerminalProtocolFilterState({
				interceptOscColorQueries: true,
				// 默认抑制终端主动清 scrollback（保护 Kanban 历史）；仅当 Codex 显式 --no-alt-screen 走
				// inline transcript opt-in 时放行 CSI 3 J（该模式靠整屏重印替换旧内容，见 helper 注释）。
				suppressScrollbackErasure: shouldSuppressTerminalScrollbackErasureForAgentLaunch(
					request.agentId,
					launch.args,
				),
				suppressDeviceAttributeQueries: request.agentId === "droid",
			}),
			onSessionCleanup: launch.cleanup ?? null,
			deferredStartupPromptText: launch.deferredStartupPromptText ?? null,
			detectOutputTransition: launch.detectOutputTransition ?? null,
			shouldInspectOutputForTransition: launch.shouldInspectOutputForTransition ?? null,
			awaitingCodexPromptAfterEnter: false,
			autoConfirmedWorkspaceTrust: false,
			autoConfirmWorkspaceTrustAllowed: shouldAutoConfirmWorkspaceTrust,
			workspaceTrustConfirmTimer: null,
			startupReadinessDeadlineAt:
				AGENT_IDS_WITH_STARTUP_READINESS_DEADLINE_FALLBACK.has(request.agentId) && launch.deferredStartupPromptText
					? now() + STARTUP_READINESS_TIMEOUT_MS
					: null,
			startupReadinessTimer: null,
			outputReactionEngine,
			outputReactionSession,
			outputReactionScanBuffer: outputReactionEngine !== null ? "" : null,
			outputReactionAttemptTimer: null,
			pendingOutputAnalysisText: "",
			outputAnalysisFlushTimer: null,
			lastUserInputAt: null,
			lastUserPresenceAt: null,
			lastUncommittedInputTurnSequence: null,
			agentOutputSubstanceMemory: createAgentOutputSubstanceMemory(),
			lastSubstantiveOutputAnalysisAt: null,
			deferredSubstantiveOutputAnalysisText: "",
			deferredSubstantiveOutputAnalysisTimer: null,
			// 凡是会重播既有对话的启动都武装。priorAgentConversationResumption 是全 adapter 共同的续跑触发器，
			// 故在此兜底；launch.resumesPriorAgentConversation 覆盖请求字段之外的续跑路径（Claude/Cursor 的
			// `--resume <sessionId>`、Claude/Codex 的 fork），那些路径若漏武装，重播的旧 transcript 会把卡片
			// 刷成「刚刚响应」。反过来，崩溃后从原始 prompt 全新重跑的 auto-restart 不带续跑字段 → 不武装，
			// 其真实新产出照常推进时间戳。
			suppressSubstantiveOutputUntilContinues:
				!hasInitialUserContent ||
				isPriorAgentConversationResumptionRequested(request) ||
				launch.resumesPriorAgentConversation === true,
			taskChatInputDeliveryTimer: null,
			interceptRestorationHarnessGeneratedTaskNotificationsUntilFirstExplicitUserTurnEnds:
				request.agentId === "claude" && armsRestorationContinuationGuard,
			taskChatInputDeliveryGeneration: 0,
			submitConfirmTimer: null,
			submitConfirmGeneration: 0,
			ptyOutputChunkArrivalSequenceNumber: 0,
			programmaticDeliveryReceipt: null,
			inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
			hasEverLocatedTerminalInputBoxOnScreen: false,
			terminalSessionIncarnationToken: randomUUID(),
			terminalSessionIncarnationSpawnedAtEpochMs: session.hostedTerminalPtySessionSpawnedAtEpochMs ?? now(),
			antigravityLastTerminalState: request.agentId === "antigravity" ? null : undefined,
			antigravityNativeBackgroundWorkObservation: request.agentId === "antigravity" ? null : undefined,
			antigravityPendingAskQuestionAnchor: request.agentId === "antigravity" ? null : undefined,
			antigravityHighestObservedStepIndex: undefined,
			antigravityHighestTurnProgressionStepIndex: undefined,
			antigravityObservedTailStepIndices: undefined,
			deferredAntigravityPendingAskQuestion: request.agentId === "antigravity" ? null : undefined,
			inFlightHookToolCallCount: 0,
			activeHookSubagentCount: 0,
			hasLiveShellToolProcess: false,
			lastShellToolProcessProbeAtMs: null,
			antigravityStartupContext:
				request.agentId === "antigravity"
					? {
							workspaceId: request.workspaceId,
							homeDirectory: (process.platform === "win32" ? env.USERPROFILE : env.HOME) ?? homedir(),
							composerReady: false,
							awaitingInitialConversation: Boolean(
								launch.startupPromptTextAsHandedToAgent || launch.deferredStartupPromptText,
							),
							...(launch.antigravityLaunchedInPlanMode ? { launchedInPlanMode: true } : {}),
							...(launch.antigravitySeededConversationId
								? {
										seededConversationId: launch.antigravitySeededConversationId,
										...(launch.antigravitySeededConversationPurpose
											? { seededConversationPurpose: launch.antigravitySeededConversationPurpose }
											: {}),
										seededStartInPlanMode: Boolean(
											request.startInPlanMode || carriedAntigravityPrompt?.startInPlanMode,
										),
									}
								: {}),
						}
					: undefined,
			kanbanAssignedCursorAgentChatFirstPromptPersistenceWatch:
				pendingKanbanAssignedNativeIdentity?.nativeSessionIdForFreshStart === undefined
					? null
					: {
							nativeSessionId: pendingKanbanAssignedNativeIdentity.nativeSessionIdForFreshStart,
							workingDirectoryPath: request.cwd,
							environmentOverrides: pickCursorAgentChatStoreEnvironmentOverrides(request.env),
							watchStartedAtEpochMs: now(),
							lastPublishedPersistenceStatus: null,
						},
			recentlyAppliedHookEventDeliveryIdempotencyKeys: [],
		};
		// 有别人在这期间把一条会话装进了同一个槽位 ⇒ 绝不能拿自己这条盖上去。被盖掉的那条 PTY 此后
		// 再没有任何引用能停它，也不会被 stop / force-stop / dispose 碰到——那正是孤儿的成因。宁可丢掉
		// 自己刚 spawn 的这条：它还在手里，停得掉。
		//
		// 闸门就位之后这一格打不中（唯二写这个槽位的就是 startTaskSession 与 startShellSession，两者
		// 都排在同一条链上）。留着它是因为「静默产生一个再也停不掉的进程」这种缺陷，事后从现场倒推回
		// 这里的代价极高，而 fail-closed 的成本只有一次对象比较。
		if (entry.active !== activeSlotObservedBeforeSpawn || isTaskSessionStartCancelled()) {
			// hosted spawn 的 await 期间可能已 Stop、变更责任或关停；迟到活体不能再装载。
			session.stop({ force: true });
			terminalStateMirror.dispose();
			if (launch.cleanup) {
				void launch.cleanup().catch(() => {
					// Best effort: cleanup failure is non-critical.
				});
			}
			return cloneSummary(entry.summary);
		}
		// 已经通过启动门禁、即将把延迟首发交给新 PTY。旧记录只允许一代取走。
		let skippedForkPromptWarning: string | null = null;
		const pending = entry.pendingAntigravityForkPromptForResume;
		if (pending) {
			const claimed = consumeAntigravityForkPrompt(pending);
			if (!claimed && launch.antigravitySeededConversationPurpose === "fork" && carriedAntigravityPrompt) {
				entry.pendingAntigravityForkPromptForResume = undefined;
				session.stop({ force: true });
				void launch.cleanup?.().catch(() => {});
				const message = "无法确认复刻首条消息是否已被取走，已停止本次投递。请核对子会话，再次手动续接将不补发。";
				this.installFailureExplainingTerminalStateMirrorAndMarkTaskSessionFailed(
					entry,
					request,
					terminalStateMirror,
					message,
					message,
				);
				throw new Error(message);
			}
			if (!carriedAntigravityPrompt)
				skippedForkPromptWarning = "复刻首条消息尚未投递，本次启动未携带旧消息。请核对原来的子会话，按需手动补发。";
		}
		if (claudeLaunch)
			this.claudeLaunches.set(active, {
				incarnation: runtimeSessionIncarnationId,
				launch: claudeLaunch,
			});
		entry.active = active;
		if (
			request.agentId === "claude" &&
			!hasInitialUserContent &&
			!isPriorAgentConversationResumptionRequested(request) &&
			!launch.resumesPriorAgentConversation &&
			!request.taskAgentSessionInitialization &&
			!request.taskConversationSessionContextForkSourceNativeSessionId
		)
			this.freshClaudeSessionsBeforeFirstSubmission.add(active);
		this.nativeInputReadyStartupDiagnosticContextByActiveProcess.set(active, {
			workspaceId: request.workspaceId ?? "(unknown)",
			runtimeSessionIncarnationId,
		});
		// 新的一代上来就把 suppress 闩清账。它是一次性闩（shouldAutoRestart 读后即置 false），而有两条
		// 路径会置了闩却永远没人来消费：① forceStopTaskSession 的强杀超时分支直接置空 entry.active，
		// 随后真正的 onExit 在空守卫处提前返回；② 加了换代身份守卫之后，迟到的上一代退出事件同样被挡在
		// shouldAutoRestart 之前。闩残留为 true ⇒ 刷新后新会话的第一次崩溃被静默吞掉一次自愈。
		// 闩的语义是「这一次退出别自动重启」，它属于上一条命，装载新代时理应归零。
		entry.suppressAutoRestartOnExit = false;
		entry.pendingAntigravitySeededStartupPromptForAutoRestart = null;
		entry.pendingAntigravityForkPromptForResume = undefined;
		hasInstalledActiveForThisSpawn = true;
		this.setTerminalStateMirror(entry, terminalStateMirror);
		entry.lastStallLoggedAt = null;
		this.ensureStallScanRunning();
		// argv / 文件随 PTY 启动交付；延迟首发要等到原生用户记录确认同一份正文。
		if (
			launch.sessionSystemPromptSnapshot?.append.status === "awaiting_user_prompt" &&
			launch.deferredStartupPromptText
		)
			this.deferredSystemPromptByActiveProcess.set(active, {
				promptText: launch.deferredStartupPromptText,
				firstSubmitAtMs: null,
				commitRelationReceipt: launch.commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded,
			});
		else launch.commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded?.();

		// 独立的 wall-clock 兜底：claude / kimi 可能在一个 chunk 里渲染完启动 UI，而 readiness
		// predicate 漏识别（例如 TUI 文案改写、边框 / 输入框被切分到两块 chunk 里），此后不会
		// 再有 output 触发 handleTaskOutput 里的 deadline 检查。注册一次性 timer 强制
		// 在 timeout 时调用 trySubmitDeferredStartupPrompt 重新核验；Kimi 仍须通过当前输入框与信任门禁。
		if (AGENT_IDS_WITH_STARTUP_READINESS_DEADLINE_FALLBACK.has(request.agentId) && launch.deferredStartupPromptText) {
			active.startupReadinessTimer = setTimeout(() => {
				const entryAtTimeout = this.entries.get(request.taskId);
				const activeAtTimeout = entryAtTimeout?.active;
				if (!activeAtTimeout) {
					return;
				}
				activeAtTimeout.startupReadinessTimer = null;
				void this.trySubmitDeferredStartupPrompt(request.taskId).catch((error: unknown) => {
					logTuiFreezeError(
						`[tui-freeze] startup-readiness-failed taskId=${request.taskId} error=${String(error)}`,
					);
				});
			}, STARTUP_READINESS_TIMEOUT_MS);
		}

		// 「本次启动没有新 prompt 被投出去」⇒ 开局回合归用户。所有续跑成因都属此列。
		const startsWithoutSendingNewPrompt = Boolean(
			!hasInitialUserContent ||
				isPriorAgentConversationResumptionRequested(request) ||
				launch.resumesPriorAgentConversation === true,
		);
		const startedAt = now();
		// Codex 续跑会保留问题历史，但 request_user_input 选择器属于已经退出的进程。
		const userTurnKindBeforeAgentConversationRestoration =
			pendingUserDecisionKindBeforeProcessRestart ?? resolveSessionFacets(entry.summary).userTurnKind;
		// 开局人轴默认 "hook"（userTurnKind=review）：agent 只是把回合交回来了，**没有任何东西在等你拍板**。
		// 历史上 resumeFromTrash 开局一律用 "attention"（needs_input），而 needs_input 落在
		// MODAL_USER_DECISION_TURN_KINDS 里，于是 RVF / task message 这类后台投递会对刚恢复的空闲会话一直
		// 让位，直到预算耗尽（agent_awaiting_user_decision_timeout）；被看板回收后经陈旧会话自动续跑接回的
		// 会话也因此永远等不到排队消息。ACP 侧续跑开局同样是 "hook"，两条通道一致。
		// 真正在等人拍板的情形另行保留：question / plan_review / permission 由下方 carry-forward 跨恢复保留。
		// Codex 与 Antigravity 的 question 选择器随旧进程消失、不能原样保留。带恢复效果的续跑（原 resumeFromTrash 一族：
		// 用户重启、Done 重开、陈旧会话自动续跑、回收唤醒）沿用旧行为降为 "attention"（needs_input）——问题仍在
		// 对话历史里等人回答，不能让一条后台消息被 agent 当成对它提问的答复；其余续跑与旧行为一致，开局 review。
		const questionSelectorDoesNotSurviveProcessRestart =
			request.agentId === "codex" || request.agentId === "antigravity";
		const startsWithNonSurvivingQuestionDowngradedToNeedsInput =
			startsWithoutSendingNewPrompt &&
			armsRestorationContinuationGuard &&
			questionSelectorDoesNotSurviveProcessRestart &&
			userTurnKindBeforeAgentConversationRestoration === "question";
		const startWithoutPromptReviewReason: RuntimeTaskSessionReviewReason =
			startsWithNonSurvivingQuestionDowngradedToNeedsInput ? "attention" : "hook";
		const pendingUserDecisionKindPreservedAcrossRestoration =
			startsWithoutSendingNewPrompt &&
			((userTurnKindBeforeAgentConversationRestoration === "question" &&
				!questionSelectorDoesNotSurviveProcessRestart) ||
				userTurnKindBeforeAgentConversationRestoration === "plan_review" ||
				userTurnKindBeforeAgentConversationRestoration === "permission")
				? userTurnKindBeforeAgentConversationRestoration
				: undefined;
		const explicitlyRestartsSameAntigravityConversation =
			resumeAddressing.kind === "addressed_by_explicit_restart_arguments" &&
			request.agentId === "antigravity" &&
			entry.summary.agentNativeConversationSessionIdentity?.sourceAgentId === "antigravity" &&
			readExplicitAntigravityConversationSelection(launch.args, request.cwd)?.nativeSessionId ===
				entry.summary.agentNativeConversationSessionIdentity.nativeSessionId;
		const clearsRecordedNativeConversationIdentityForLaunch =
			(resumeAddressing.kind === "addressed_by_explicit_restart_arguments" &&
				!explicitlyRestartsSameAntigravityConversation) ||
			(request.agentId === "antigravity" && !launch.resumesPriorAgentConversation) ||
			(request.agentId === "codex" &&
				hasExplicitCodexRemoteConnectionForRestart(request.additionalAgentStartupArgumentsForThisRestart ?? []));
		const stampedAntigravityForkedIdentity =
			request.agentId === "antigravity" && launch.antigravityForkedChildConversationId
				? {
						sourceAgentId: "antigravity" as const,
						nativeSessionId: launch.antigravityForkedChildConversationId,
						transcriptPath: buildAntigravityNativeTranscriptPath(
							active.antigravityStartupContext?.homeDirectory ?? getAntigravityUserHomeDirectoryPath(),
							launch.antigravityForkedChildConversationId,
						),
						observedAt: startedAt,
					}
				: null;
		// 只有本次 ACP 复刻实际创建了独立子会话。续接已有子 ID 时，待发首条消息不算本代进展。
		if (stampedAntigravityForkedIdentity) active.establishedProgressInThisIncarnation = true;
		const existingAntigravityIdentity =
			entry.summary.agentNativeConversationSessionIdentity?.sourceAgentId === "antigravity"
				? entry.summary.agentNativeConversationSessionIdentity
				: null;
		const stampedExplicitOverrideAntigravityCycleMode =
			request.agentId === "antigravity" &&
			!stampedAntigravityForkedIdentity &&
			!clearsRecordedNativeConversationIdentityForLaunch &&
			launch.antigravityExplicitCycleModeOverrideOnLaunch !== undefined &&
			existingAntigravityIdentity?.nativeSessionId
				? {
						nativeSessionId: existingAntigravityIdentity.nativeSessionId,
						cycleMode: launch.antigravityExplicitCycleModeOverrideOnLaunch,
						observedAtMs: Math.max(
							startedAt,
							entry.summary.antigravityObservedCycleMode?.nativeSessionId ===
								existingAntigravityIdentity.nativeSessionId
								? entry.summary.antigravityObservedCycleMode.observedAtMs
								: 0,
						),
					}
				: null;
		updateSummary(entry, {
			...buildTerminalFacetPatch(entry.summary, startsWithoutSendingNewPrompt ? "awaiting_review" : "running", {
				reviewReason: startsWithoutSendingNewPrompt ? startWithoutPromptReviewReason : null,
				pid: session.pid,
				agentId: request.agentId,
			}),
			// buildTerminalFacetPatch 仍提供完整三元组；这里只在同一个 facet patch 内替换人轴种类，
			// 不会产生裸写单 facet 的中间态。
			...(pendingUserDecisionKindPreservedAcrossRestoration === undefined
				? {}
				: { userTurnKind: pendingUserDecisionKindPreservedAcrossRestoration }),
			// 新活体：每次真实 spawn 换一个 id。回收调度器据此判断「已落盘的期限说的还是不是同一个
			// 活体」——同 taskId 重启出来的新会话绝不会被上一个活体留下的陈旧期限误杀。
			runtimeSessionIncarnationId,
			sessionTransport: "pty_terminal",
			codexNativeSessionControlEndpoint: codexControlHost?.endpoint ?? null,
			antigravityCliVersionAtLaunch,
			taskConversationSessionNativeIdentityRecovery:
				((startsWithoutSendingNewPrompt && request.agentId === "codex") ||
					(!hasInitialUserContent &&
						taskConversationSessionMetadataForLaunch &&
						taskConversationSessionMetadataForLaunch.taskConversationSessionRole !== "main")) &&
				canAgentResumeByRecordedNativeConversationSessionId(request.agentId) &&
				!stampedAntigravityForkedIdentity &&
				(!entry.summary.agentNativeConversationSessionIdentity || clearsRecordedNativeConversationIdentityForLaunch)
					? {
							runtimeSessionIncarnationId,
							forkSourceNativeSessionId: request.taskConversationSessionContextForkSourceNativeSessionId ?? null,
							resumeRequestedAtMs: null,
							consecutiveUnchangedProbeCount: 0,
							lastEvidenceFingerprint: null,
							nextProbeAtMs: now(),
						}
					: null,
			codexConfigurationWriterBinding: null,
			codexRetiredWriterResumeSettings: request.codexRetiredWriterResumeSettings ?? null,
			agentConversationPromptSubmissionAcceptance: null,
			codexNativeDirectInputReadinessReconciliation: null,
			// 限额与登录跟着原 agent 的账号走；换了 agent 就不该再扣着排队消息。
			...(entry.summary.agentTurnFailureReportedByHarness && entry.summary.agentId !== request.agentId
				? { agentTurnFailureReportedByHarness: null }
				: {}),
			...(request.agentId === "codex" ? { codexConversationStorageHomeDirectoryPath } : {}),
			// 本次启动 argv 的 fork 重放快照：与新活体 id 同一批写入，因此天然「每个活体一份、换 agent
			// 或换模型后整体替换」。未接入的 agent 返回 null——必须显式写 null 而不是省略，否则同一任务
			// 从 claude 换成别的 agent 后，旧快照会留在 summary 里被误当成当前会话的启动参数。
			sessionSystemPromptSnapshot: launch.sessionSystemPromptSnapshot ?? null,
			agentSessionForkReplayLaunchArguments: captureAgentSessionForkReplayLaunchArguments({
				agentId: request.agentId,
				launchArguments: launch.args,
				capturedAt: startedAt,
			}),
			agentId: request.agentId,
			workspacePath: request.cwd,
			pid: session.pid,
			...(stampedAntigravityForkedIdentity
				? {
						agentNativeConversationSessionIdentity: stampedAntigravityForkedIdentity,
						antigravityObservedCycleMode: null,
					}
				: clearsRecordedNativeConversationIdentityForLaunch
					? {
							agentNativeConversationSessionIdentity: null,
							antigravityObservedCycleMode: null,
						}
					: stampedExplicitOverrideAntigravityCycleMode
						? { antigravityObservedCycleMode: stampedExplicitOverrideAntigravityCycleMode }
						: {}),
			startedAt,
			// 新活体从「没有需要提示的情况」开始；看门狗 / 退出核对会按本代的事实重新写。
			agentNativeConversationPersistenceObservation: null,
			// 能 spawn 就说明后台会话已不再占着这段对话。
			agentNativeConversationHeldByHarnessBackgroundSessionObservation: null,
			lastOutputAt: null,
			reviewReason: startsWithoutSendingNewPrompt ? startWithoutPromptReviewReason : null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			warningMessage: skippedForkPromptWarning,
			latestTurnCheckpoint: null,
			previousTurnCheckpoint: null,
			restorationContinuationGuardState: armsRestorationContinuationGuard
				? "restored_agent_conversation_waiting_for_explicit_user_input"
				: "inactive",
			...(request.taskConversationSessionMetadata
				? { taskConversationSessionMetadata: request.taskConversationSessionMetadata }
				: {}),
			// 会话模式盖章：每次建会话都从启动请求快照一次；缺省不物化默认值。
			...(request.taskConversationMode !== undefined ? { taskConversationMode: request.taskConversationMode } : {}),
		});
		if (skippedForkPromptWarning) showForkPromptHint(entry, skippedForkPromptWarning);
		// 已挂接终端靠任务监听者接收状态；先公布新活体，再排空输出，避免输入门控保留旧的无进程摘要。
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(entry.summary));
		}
		this.emitSummary(entry.summary);
		const nativeSessionIdForRetiredInput = entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId;
		if (
			request.agentId === "codex" &&
			request.workspaceId &&
			nativeSessionIdForRetiredInput &&
			request.codexRetiredWriterResumeSettings
		) {
			void preserveRetiredCodexWriterInputForSession({
				workspaceId: request.workspaceId,
				taskId:
					request.workspaceTaskId ?? taskConversationSessionMetadataForLaunch?.workspaceTaskId ?? request.taskId,
				conversationSessionId: request.taskId,
				nativeSessionId: nativeSessionIdForRetiredInput,
			})
				.then((recovery) => {
					if (recovery && entry.summary.runtimeSessionIncarnationId === runtimeSessionIncarnationId)
						this.emitSummary(updateSummary(entry, { codexConfigurationProfileRetainedInputRecovery: recovery }));
				})
				.catch(() => {
					logTuiFreezeWarning("Codex 旧续接草稿保存待补证，下次续跑自动重验，原始记录仍保留。");
				});
		}
		// hosted 会话一装载就推一份接管记录，不等去抖：runtime 若在这之后立刻崩溃，新 runtime 仍有记录可用。
		this.publishTerminalSessionAdoptionRecordForRuntimeRestart(request.taskId);
		for (const chunk of preActiveOutputChunks) {
			handleTaskOutput(chunk);
		}
		// 装载完成前就退出的那条 PTY：此刻 active 与 summary 都已就位，补投一次退出事件走完整条常规退出
		// 链路（状态迁移、监听者通知、自动重启判定、cleanup 摘跑）。位置与上面的输出补排空对称，且必须
		// 排在 summary 落成 running 之后——否则退出迁移会打在一份还没开始的 summary 上。
		//
		// 真实 node-pty 下这一格打不中：spawn 返回到装载之间逐行无 await，而退出事件走 libuv 宏任务。
		// 留着它是因为一旦将来有人在这段之间插进一个 await，症状会是会话永久卡在 running、且没有任何
		// 日志解释得了——那种缺陷极难从现场倒推回这里。
		const deferredPtyExitEvent = ptyExitEventArrivedBeforeActiveWasInstalled;
		if (deferredPtyExitEvent !== null) {
			ptyExitEventArrivedBeforeActiveWasInstalled = null;
			handleTaskPtySessionExit(deferredPtyExitEvent);
		}

		return cloneSummary(entry.summary);
	}

	private finishClaudeWorkspaceTrust(active: ActiveProcessState): void {
		stopWorkspaceTrustTimers(active);
		this.claudeTrustStep.delete(active);
		active.workspaceTrustBuffer = null;
		active.autoConfirmWorkspaceTrustAllowed = false;
	}

	private inspectClaudeWorkspaceTrust(entry: SessionEntry, active: ActiveProcessState, retries = 2): void {
		if (active.workspaceTrustConfirmTimer !== null || active.workspaceTrustBuffer === null) return;
		const taskId = entry.summary.taskId;
		const step = this.claudeTrustStep.get(active) ?? (active.autoConfirmedWorkspaceTrust ? "manual" : "inspect");
		this.claudeTrustStep.set(active, step);
		// 只重试读屏，绝不重发按键。允许首屏分段和方向键后延迟重绘。
		const delay =
			retries < 2 ? 200 : step === "confirm" ? 1200 : step === "navigate" ? 350 : WORKSPACE_TRUST_CONFIRM_DELAY_MS;
		const timer = setTimeout(async () => {
			const sequence = active.ptyOutputChunkArrivalSequenceNumber;
			const screen = await entry.terminalStateMirror?.getScreenSnapshot().catch(() => null);
			if (
				this.entries.get(taskId)?.active !== active ||
				active.workspaceTrustConfirmTimer !== timer ||
				active.workspaceTrustBuffer === null
			)
				return;
			active.workspaceTrustConfirmTimer = null;
			const text = screen?.lines.map((line) => (line.isWrapped ? "" : "\n") + line.text).join("");
			const stable = sequence === active.ptyOutputChunkArrivalSequenceNumber;
			const hasComposer = screen && hasClaudeComposerAfterTrust(screen);
			const menu = text !== undefined && !hasComposer && isClaudeTrustMenuVisible(text);
			if (text !== undefined && stable && !menu) {
				// 手动按键和回车后也会先清屏再重绘。中间帧只等后续输出，不能撤防或据此报待答。
				if (!hasComposer && !isClaudeOutputPastWorkspaceTrustPrompt(text)) {
					if (retries > 0) return this.inspectClaudeWorkspaceTrust(entry, active, retries - 1);
					return;
				}
				this.finishClaudeWorkspaceTrust(active);
				if (entry.summary.startupBlocker) {
					// 空首发和续跑在真正提交前仍归用户。信任按键不解除这条跨热接管保留的启动保护。
					this.applySessionEvent(
						entry,
						active.suppressSubstantiveOutputUntilContinues
							? { type: "agent.terminal-status-user-turn", reviewReason: "hook" }
							: { type: "agent.prompt-ready" },
					);
					for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(entry.summary));
					this.emitSummary(entry.summary);
				}
				this.publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId);
				if (active.deferredStartupPromptText !== null)
					void this.trySubmitDeferredStartupPrompt(taskId).catch(() => {});
				return;
			}
			const selection =
				text && active.autoConfirmWorkspaceTrustAllowed && stable && (step === "inspect" || step === "navigate")
					? readClaudeTrustSelection(text)
					: "unknown";
			if (selection === "yes" || (step === "inspect" && selection !== "unknown")) {
				const confirm = selection === "yes";
				active.autoConfirmedWorkspaceTrust = true;
				this.claudeTrustStep.set(active, confirm ? "confirm" : "navigate");
				this.publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId);
				this.writeAdmittedTaskTerminalBytes(
					taskId,
					active,
					"admitted_operation_continuation",
					confirm ? "\r" : selection === "up" ? "\u001b[A" : "\u001b[B",
				);
				this.inspectClaudeWorkspaceTrust(entry, active);
				return;
			}
			if (
				retries > 0 &&
				(!stable ||
					!screen ||
					(active.autoConfirmWorkspaceTrustAllowed && (step === "inspect" || step === "navigate")))
			) {
				this.inspectClaudeWorkspaceTrust(entry, active, retries - 1);
				return;
			}
			this.claudeTrustStep.set(active, "manual");
			active.autoConfirmWorkspaceTrustAllowed = false;
			const facets = resolveSessionFacets(entry.summary);
			if (
				(facets.turnOwner !== "agent" && !(facets.liveness === "live" && facets.userTurnKind === "review")) ||
				isParkedAwaitingDispatchedBackgroundWork(entry.summary)
			)
				return;
			const pending = active.deferredStartupPromptText;
			this.applySessionEvent(entry, {
				type: "agent.terminal-status-user-turn",
				reviewReason: "attention",
				startupBlocker: "claude_workspace_trust",
			});
			active.deferredStartupPromptText = pending;
			this.publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId);
			for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(entry.summary));
			this.emitSummary(entry.summary);
		}, delay);
		active.workspaceTrustConfirmTimer = timer;
	}

	// 工作区信任提示的观察与自动确认。
	// 输出链路每段输出调用一次；热重启接管后对追赶完的屏幕补判一次（窗口内出现的提示不经过字节流检测）。
	private appendWorkspaceTrustBufferAndArmAutoConfirmationWhenTrustPromptIsVisible(
		taskId: string,
		active: ActiveProcessState,
		decodedOutputText: string,
	): void {
		if (active.workspaceTrustBuffer === null) {
			return;
		}
		active.workspaceTrustBuffer += decodedOutputText;
		if (active.workspaceTrustBuffer.length > MAX_WORKSPACE_TRUST_BUFFER_CHARS) {
			active.workspaceTrustBuffer = active.workspaceTrustBuffer.slice(-MAX_WORKSPACE_TRUST_BUFFER_CHARS);
		}
		// Kimi 的工作树信任通过原生进程环境声明；其他目录只观察，不能替用户确认原生模态。
		const entry = this.entries.get(taskId);
		if (entry?.summary.agentId === "kimi") return;
		if (entry?.summary.agentId === "claude") {
			if (this.claudeTrustStep.has(active) || hasClaudeTrustStartupEvidence(active.workspaceTrustBuffer)) {
				this.inspectClaudeWorkspaceTrust(entry, active);
			} else if (isClaudeOutputPastWorkspaceTrustPrompt(active.workspaceTrustBuffer)) {
				this.finishClaudeWorkspaceTrust(active);
			}
			return;
		}
		if (entry?.summary.agentId === "antigravity") {
			// Antigravity 受信任目录已通过单次 --settings trustedWorkspaces 跳过信任弹窗；
			// 未受信任目录绝不自动确认，但出现信任弹窗时标为 attention 提醒用户操作。
			if (
				!active.antigravityNativeConversationObserved &&
				!active.antigravityStartupContext?.composerReady &&
				!this.antigravityWorkspaceTrustAttentionReported.has(active) &&
				!isParkedAwaitingDispatchedBackgroundWork(entry.summary) &&
				hasAntigravityWorkspaceTrustPrompt(active.workspaceTrustBuffer)
			) {
				this.antigravityWorkspaceTrustAttentionReported.add(active);
				const before = entry.summary;
				// 信任弹窗触发的 needs_input 模态不能清空待发的延迟启动提示词（同 authenticating 保护）。
				const preservedDeferredStartupPromptText = active.deferredStartupPromptText;
				this.applySessionEvent(entry, { type: "agent.terminal-status-user-turn", reviewReason: "attention" });
				if (preservedDeferredStartupPromptText !== null) {
					active.deferredStartupPromptText = preservedDeferredStartupPromptText;
				}
				if (entry.summary !== before) {
					for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(entry.summary));
					this.emitSummary(entry.summary);
				}
			}
			return;
		}
		if (active.autoConfirmedWorkspaceTrust || active.workspaceTrustConfirmTimer !== null) {
			return;
		}
		const hasCodexPrompt = hasCodexWorkspaceTrustPrompt(active.workspaceTrustBuffer);
		if (!hasCodexPrompt) {
			// Codex 必须检查当前新输出块，不能用含已清屏旧 model: loading 的累积缓冲。
			if (entry?.summary.agentId === "codex" && hasCodexStartupPromptReady(decodedOutputText)) {
				active.workspaceTrustBuffer = null;
				active.autoConfirmWorkspaceTrustAllowed = false;
			}
			return;
		}
		if (active.autoConfirmWorkspaceTrustAllowed !== true) {
			// 未受信任目录保留 workspaceTrustBuffer 以阻断窄屏折行下的延迟首发误投递，但绝不自动发送回车。
			return;
		}
		active.autoConfirmedWorkspaceTrust = true;
		const trustConfirmDelayMs = WORKSPACE_TRUST_CONFIRM_DELAY_MS;
		active.workspaceTrustConfirmTimer = setTimeout(() => {
			const activeEntry = this.entries.get(taskId)?.active;
			if (!activeEntry || !activeEntry.autoConfirmedWorkspaceTrust) {
				return;
			}
			this.writeAdmittedTaskTerminalBytes(taskId, activeEntry, "admitted_operation_continuation", "\r");
			// Trust text can remain in the rolling buffer after we auto-confirm.
			// Clear it so later startup/prompt checks do not match stale trust output.
			if (activeEntry.workspaceTrustBuffer !== null) {
				activeEntry.workspaceTrustBuffer = "";
			}
			activeEntry.workspaceTrustConfirmTimer = null;
		}, trustConfirmDelayMs);
	}

	private recordNativeInputReadyStartupDiagnosticAfterOutput(entry: SessionEntry): void {
		const active = entry.active;
		if (!active || this.nativeInputReadyStartupDiagnosticInspectionsInFlight.has(active)) return;
		if (
			entry.summary.agentId !== "codex" &&
			entry.summary.agentId !== "kimi" &&
			resolveTerminalInputBoxGrammar(entry.summary.agentId) === null
		) {
			this.nativeInputReadyStartupDiagnosticContextByActiveProcess.delete(active);
			return;
		}
		const context = this.nativeInputReadyStartupDiagnosticContextByActiveProcess.get(active);
		if (!context || !entry.terminalStateMirror) return;
		this.nativeInputReadyStartupDiagnosticInspectionsInFlight.add(active);
		void entry.terminalStateMirror
			.getScreenSnapshot({ includeDimmedTextColumnRanges: entry.summary.agentId === "codex" })
			.then((screen) => {
				if (entry.active !== active) return;
				const text = screen.lines.map((line) => line.text).join("\n");
				const grammar = resolveTerminalInputBoxGrammar(entry.summary.agentId);
				const ready =
					entry.summary.agentId === "codex"
						? hasCodexStartupPromptReady(text) && readCodexTerminalComposerOccupancy(screen) !== "unreadable"
						: entry.summary.agentId === "kimi"
							? hasKimiStartupPromptReady(text, "")
							: grammar !== null && locateTerminalInputBox(screen, grammar) !== null;
				if (!ready) return;
				if (
					entry.summary.agentId === "claude" &&
					(this.claudeTrustStep.has(active) || isClaudeTrustMenuVisible(text))
				)
					return;
				if (entry.summary.agentId === "codex" || entry.summary.agentId === "claude") {
					active.workspaceTrustBuffer = null;
					active.autoConfirmWorkspaceTrustAllowed = false;
				}
				this.nativeInputReadyStartupDiagnosticContextByActiveProcess.delete(active);
				void recordTaskSessionStartDiagnostic({
					...context,
					event: "native_input_ready",
					phase: "native_input_ready_after_spawn",
					taskId: entry.summary.taskId,
					requestedAgentId: entry.summary.agentId,
					effectiveAgentId: entry.summary.agentId,
					elapsedMs: Math.max(0, now() - active.terminalSessionIncarnationSpawnedAtEpochMs),
					error: null,
					session: null,
				});
			})
			.catch(() => undefined)
			.finally(() => this.nativeInputReadyStartupDiagnosticInspectionsInFlight.delete(active));
	}

	// 任务 agent PTY 一段输出的完整处理链：协议过滤与查询应答 → mirror → 监听者 fan-out → 工作区信任 /
	// 启动就绪 / 攒批分析。从 startTaskSession 的闭包里原样提出，使「被接管的会话」（热重启后由 PTY host
	// 继续持有的进程）与新 spawn 的会话走同一条链路。装载前到达的输出由调用方先缓存、装载后补投。
	private processTaskAgentPtyOutputChunk(taskId: string, entry: SessionEntry, chunk: Buffer): void {
		if (!entry.active) {
			return;
		}

		const antigravityIncarnation =
			entry.summary.agentId === "antigravity" ? entry.summary.runtimeSessionIncarnationId : null;
		const terminalStatuses: AntigravityTerminalStatus[] = [];
		const filteredChunk = filterTerminalProtocolOutput(entry.active.terminalProtocolFilter, chunk, {
			consumeTerminalTitle: antigravityIncarnation
				? (title) => {
						const status = readAntigravityTerminalStatus(title, antigravityIncarnation);
						if (!status) return false;
						terminalStatuses.push(status);
						return true;
					}
				: undefined,
			onOsc10ForegroundQuery: () => {
				if (entry.active)
					this.writeAdmittedTaskTerminalBytes(
						entry.summary.taskId,
						entry.active,
						"terminal_protocol_reply",
						OSC_FOREGROUND_QUERY_REPLY,
					);
			},
			onOsc11BackgroundQuery: () => {
				if (entry.active)
					this.writeAdmittedTaskTerminalBytes(
						entry.summary.taskId,
						entry.active,
						"terminal_protocol_reply",
						OSC_BACKGROUND_QUERY_REPLY,
					);
			},
		});
		if (filteredChunk.byteLength === 0) {
			this.applyAntigravityTerminalStatusesAfterOutput(taskId, entry, terminalStatuses);
			return;
		}
		entry.terminalStateMirror?.applyOutput(filteredChunk);

		// 回显 fan-out 必须先于下面的输出分析管线:分析(实质输出检测、连接错误分类等)是
		// 每 chunk 的同步 CPU 开销,排在前面会把键盘回显整体推迟——正是「低负载下 TUI 输入
		// 卡顿」的主因之一。顺序约束:filterTerminalProtocolOutput 必须最先(跨 chunk 协议
		// 状态 + OSC 应答);mirror.applyOutput 保持先于 fan-out 且同一同步 tick 内完成,
		// restore 快照握手依赖「mirror 已见到该 chunk」的不变量。分析代码不修改 filteredChunk。
		for (const taskListener of entry.listeners.values()) {
			taskListener.onOutput?.(filteredChunk);
		}

		this.recordNativeInputReadyStartupDiagnosticAfterOutput(entry);
		const inAgentTurnAtChunkTime =
			entry.summary.agentId !== null &&
			(resolveSessionFacets(entry.summary).turnOwner === "agent" ||
				terminalStatuses.some((status) => status.event?.type === "hook.to_in_progress"));
		// 攒批重分析的消费者（实质输出检测 / 输出转移检测 / output-reaction 扫描）——命中任一
		// 即把本 chunk 的 decoded 文本并入攒批；shouldInspectOutputForTransition 与既有语义一致，
		// 是解码成本门，不是检测语义门。
		const hasBatchedOutputAnalysisConsumer =
			inAgentTurnAtChunkTime ||
			entry.active.outputReactionEngine !== null ||
			(entry.active.detectOutputTransition !== null &&
				(entry.active.shouldInspectOutputForTransition?.(entry.summary) ?? true));
		const needsDecodedOutput =
			entry.active.workspaceTrustBuffer !== null ||
			entry.active.deferredStartupPromptText !== null ||
			hasBatchedOutputAnalysisConsumer;
		let data = "";
		if (needsDecodedOutput) {
			if (entry.summary.agentId === "kimi" || entry.summary.agentId === "codex") {
				// 横幅符号可能跨 PTY 字节边界，不能把半个 Unicode 字符替换后交给输出检测。
				let agentOutputUtf8StreamDecoder = this.agentOutputUtf8StreamDecoderByActiveProcess.get(entry.active);
				if (!agentOutputUtf8StreamDecoder) {
					agentOutputUtf8StreamDecoder = new StringDecoder("utf8");
					this.agentOutputUtf8StreamDecoderByActiveProcess.set(entry.active, agentOutputUtf8StreamDecoder);
				}
				data = agentOutputUtf8StreamDecoder.write(filteredChunk);
			} else {
				data = filteredChunk.toString("utf8");
			}
		}

		const previousWorkspaceTrustBuffer = entry.active.workspaceTrustBuffer;
		if (entry.active.workspaceTrustBuffer !== null) {
			this.appendWorkspaceTrustBufferAndArmAutoConfirmationWhenTrustPromptIsVisible(taskId, entry.active, data);
		}
		// lastOutputAt 每段非空 chunk 都刷新（spinner 重绘亦然）——供自动续跑静默门控 / 卡顿探针 /
		// 卡片 computing 展示读取，保持每 chunk 一次 metadata-only updateSummary。重分析
		// （实质输出检测 → lastSubstantiveOutputAt、输出转移检测、output-reaction 扫描）不在
		// 每 chunk 执行——decoded 文本并入攒批，由 flushPendingOutputAnalysis 统一处理。
		// paste 摄入证据的唯一来源（见 ptyOutputChunkArrivalSequenceNumber）。放在 lastOutputAt 之前，
		// 两者同批推进，读者拿到序号变化时镜像也已 applyOutput 完毕。
		entry.active.ptyOutputChunkArrivalSequenceNumber += 1;
		updateSummary(entry, { lastOutputAt: now() });

		// Startup input is deferred until the TUI is alive so the task prompt creates a
		// persisted interactive session instead of a short-lived argv prompt run.
		//
		// 信号或 deadline 触发重新核验。Kimi 只能在完整镜像显示输入框就绪、信任已完成时首发，
		// 不能把时间经过或启动横幅当成可以粘贴的证明。
		if (entry.active.deferredStartupPromptText !== null && data.length > 0) {
			const claudeBuffer =
				entry.active.workspaceTrustBuffer ??
				(previousWorkspaceTrustBuffer !== null ? `${previousWorkspaceTrustBuffer}${data}` : "");
			const codexReady = entry.summary.agentId === "codex";
			const claudeReadyBySignal =
				entry.summary.agentId === "claude" &&
				(hasClaudeInteractivePrompt(data) ||
					hasClaudeStartupUiRendered(data) ||
					hasClaudeInteractivePrompt(claudeBuffer) ||
					hasClaudeStartupUiRendered(claudeBuffer));
			// Kimi 与 codex 同为信号驱动就绪（启动横幅 / 输入提示符重现）。
			const kimiReady =
				entry.summary.agentId === "kimi" &&
				(hasKimiInteractivePrompt(data) || hasKimiStartupUiRendered(entry.active.workspaceTrustBuffer ?? ""));
			// wall-clock 兜底：deadline 仅对 claude/kimi 非 null（见启动处 gating），故这里无需
			// 再按 agentId 判定——deadline 是否存在本身即把兜底钳定在 claude+kimi，codex 不受影响。
			// kimi 启动横幅 / Unicode 输入框 `│ >` 可能被 chunk 边界拆分，signal-only 判定漏识别时，
			// 该兜底在 timeout 后按完整镜像重查，不能绕过 trySubmitDeferredStartupPrompt 的门禁。
			const readyByDeadline =
				entry.active.startupReadinessDeadlineAt !== null && now() >= entry.active.startupReadinessDeadlineAt;
			if (codexReady || claudeReadyBySignal || kimiReady || readyByDeadline) {
				void this.trySubmitDeferredStartupPrompt(taskId).catch((error: unknown) => {
					logTuiFreezeError(`[tui-freeze] startup-readiness-failed taskId=${taskId} error=${String(error)}`);
				});
			}
		}

		if (hasBatchedOutputAnalysisConsumer && data.length > 0) {
			this.appendPendingOutputAnalysisText(taskId, entry, data);
		}
		this.applyAntigravityTerminalStatusesAfterOutput(taskId, entry, terminalStatuses);
	}

	private applyAntigravityTerminalStatusesAfterOutput(
		taskId: string,
		entry: SessionEntry,
		statuses: AntigravityTerminalStatus[],
	): void {
		if (statuses.length === 0) return;
		this.flushPendingOutputAnalysis(taskId);
		for (const status of statuses) this.applyAntigravityTerminalStatus(entry, status);
	}

	private isAntigravityActiveProcessReadyForInteractiveInput(active: ActiveProcessState): boolean {
		if (active.workspaceTrustBuffer !== null && hasAntigravityWorkspaceTrustPrompt(active.workspaceTrustBuffer)) {
			return false;
		}
		if (active.antigravityPendingAskQuestionAnchor != null) {
			return false;
		}
		if (!active.antigravityNativeConversationObserved) {
			return active.antigravityStartupContext?.composerReady === true;
		}
		// 仅允许明确不在初始化或模态确认（permission / authenticating / reviewing）中的稳定交互状态。
		return (
			active.antigravityLastTerminalState === "idle" ||
			active.antigravityLastTerminalState === "working" ||
			active.antigravityLastTerminalState === "tool_use" ||
			active.antigravityLastTerminalState === "error"
		);
	}

	private applyAntigravityTerminalStatus(
		entry: SessionEntry,
		status: AntigravityTerminalStatus,
		fromCatchUp = false,
	): void {
		const active = entry.active;
		if (!active) return;
		const before = entry.summary;
		const previousIdentity = before.agentNativeConversationSessionIdentity;
		const previousNativeSessionId = previousIdentity?.nativeSessionId ?? null;
		const wasReadyForTaskChatInput = this.isAntigravityActiveProcessReadyForInteractiveInput(active);
		const wasUserTurnBeforeStatus = resolveSessionFacets(before).turnOwner === "user";
		const terminalStateChanged = status.terminalState !== active.antigravityLastTerminalState;
		if (terminalStateChanged) {
			active.antigravityLastTerminalState = status.terminalState;
			this.scheduleTerminalSessionAdoptionRecordPublication(before.taskId);
		}
		let backgroundWorkClearedAtMs: number | null = null;
		if (status.backgroundWork !== null) {
			const previousObservation = active.antigravityNativeBackgroundWorkObservation ?? null;
			const observedAtMs = now();
			const countsChanged =
				previousObservation === null ||
				previousObservation.runningTaskCount !== status.backgroundWork.runningTaskCount ||
				previousObservation.runningSubagentCount !== status.backgroundWork.runningSubagentCount ||
				previousObservation.pendingInputCount !== status.backgroundWork.pendingInputCount;
			const isActiveNow = hasActiveAntigravityNativeBackgroundWork(status.backgroundWork);
			const wasActiveBefore = hasActiveAntigravityNativeBackgroundWork(previousObservation);
			if (wasActiveBefore && !isActiveNow) {
				backgroundWorkClearedAtMs = observedAtMs;
			}
			active.antigravityNativeBackgroundWorkObservation = {
				...status.backgroundWork,
				observedAtMs,
				lastChangedAtMs:
					countsChanged || terminalStateChanged
						? observedAtMs
						: (previousObservation?.lastChangedAtMs ?? previousObservation?.observedAtMs ?? observedAtMs),
				activeSinceMs: isActiveNow
					? wasActiveBefore && previousObservation?.activeSinceMs != null
						? previousObservation.activeSinceMs
						: observedAtMs
					: null,
			};
			if (countsChanged) {
				this.scheduleTerminalSessionAdoptionRecordPublication(before.taskId);
			}
		}
		const startup = active.antigravityStartupContext;
		if (
			status.cycleMode !== null &&
			status.cycleMode !== "default" &&
			startup &&
			!startup.observedExplicitCycleModeSignal
		) {
			startup.observedExplicitCycleModeSignal = true;
			this.scheduleTerminalSessionAdoptionRecordPublication(before.taskId);
		}
		const emptyComposerReady =
			status.nativeSessionId === null &&
			status.event?.type === "agent.terminal-status-user-turn" &&
			status.event.reviewReason === "hook";
		const seededConversationId = startup?.seededConversationId ?? null;
		const isFailedSeededConversationOpen = Boolean(
			seededConversationId && emptyComposerReady && !active.antigravityNativeConversationObserved,
		);
		if (status.nativeSessionId) {
			const isResumedSession =
				entry.restartRequest?.kind === "task" &&
				isPriorAgentConversationResumptionRequested(entry.restartRequest.request);
			if (previousNativeSessionId === null && !isResumedSession) {
				active.establishedProgressInThisIncarnation = true;
			}
			if (!active.antigravityNativeConversationObserved) {
				active.antigravityNativeConversationObserved = true;
				this.scheduleTerminalSessionAdoptionRecordPublication(before.taskId);
			}
			const nextTranscriptPath = buildAntigravityNativeTranscriptPath(
				active.antigravityStartupContext?.homeDirectory ?? getAntigravityUserHomeDirectoryPath(),
				status.nativeSessionId,
			);
			if (
				previousIdentity?.nativeSessionId !== status.nativeSessionId ||
				previousIdentity.sourceAgentId !== "antigravity" ||
				previousIdentity.transcriptPath !== nextTranscriptPath ||
				before.agentNativeConversationPersistenceObservation !== null
			) {
				updateSummary(entry, {
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "antigravity",
						nativeSessionId: status.nativeSessionId,
						transcriptPath: nextTranscriptPath,
						observedAt: now(),
					},
					...(before.agentNativeConversationPersistenceObservation
						? { agentNativeConversationPersistenceObservation: null }
						: {}),
				});
			}
			// 空输入框首次发出粘贴提交后，agy 才会分配 conversation_id。把等待确认的回执重绑到这个新分配的
			// 原生会话上，避免 runSubmitConfirmAttempt 把 null -> <uuid> 误判为会话切换失败，并允许实时/基线
			// 观察器确认这条首发消息（含主会话交接报告和聊天消息）。
			const pendingReceipt = resolveTerminalSubmissionProgrammaticDeliveryReceipt(active);
			if (
				previousNativeSessionId === null &&
				pendingReceipt?.phase === "awaiting_submit_confirmation" &&
				pendingReceipt.firstSubmitCarriageReturnAtEpochMs !== undefined
			) {
				pendingReceipt.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn =
					buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entry.summary);
				pendingReceipt.attachedToFirstObservedAntigravityConversation = true;
			}
		} else if (
			status.nativeSessionId === null &&
			previousIdentity?.sourceAgentId === "antigravity" &&
			!(isFailedSeededConversationOpen && startup?.seededConversationPurpose === "fork")
		) {
			// /new and a failed native resume can both return to an empty composer.
			// 复刻子会话刚落盘但本次 PTY 首次打开失败回落空输入框时，保留已落盘的子 ID，以便后续按原子 ID 重试续接。
			updateSummary(entry, { agentNativeConversationSessionIdentity: null });
		}
		const suppressUnconfirmedDefaultCycleModeOnPlanLaunch =
			status.cycleMode === "default" &&
			startup?.launchedInPlanMode === true &&
			startup.observedExplicitCycleModeSignal !== true;
		if (
			status.cycleMode !== null &&
			!suppressUnconfirmedDefaultCycleModeOnPlanLaunch &&
			typeof status.nativeSessionId === "string"
		) {
			const previousObservedCycleMode = entry.summary.antigravityObservedCycleMode ?? null;
			const cycleModeChanged =
				previousObservedCycleMode === null ||
				previousObservedCycleMode.nativeSessionId !== status.nativeSessionId ||
				previousObservedCycleMode.cycleMode !== status.cycleMode;
			const shouldUpdateObservedCycleMode = fromCatchUp
				? cycleModeChanged
				: cycleModeChanged || terminalStateChanged;
			if (shouldUpdateObservedCycleMode) {
				updateSummary(entry, {
					antigravityObservedCycleMode: {
						nativeSessionId: status.nativeSessionId,
						cycleMode: status.cycleMode,
						observedAtMs: now(),
					},
				});
				if (cycleModeChanged) {
					this.scheduleTerminalSessionAdoptionRecordPublication(before.taskId);
				}
			}
		}
		// 带历史种子起步时绝不把回落到空输入框的 idle - 视为就绪，防止把新任务正文发进空白会话。
		const seededComposerReady = Boolean(
			seededConversationId &&
				status.nativeSessionId === seededConversationId &&
				status.terminalState === "idle" &&
				!hasActiveAntigravityNativeBackgroundWork(status.backgroundWork),
		);
		if (startup && status.event) {
			if (isFailedSeededConversationOpen) {
				// 明确回落到空输入框，不能再凭启动前复刻出的 ID 自动重启并覆盖打开失败的提示。
				if (startup.seededConversationPurpose === "fork") active.establishedProgressInThisIncarnation = false;
				active.deferredStartupPromptText = null;
				startup.awaitingInitialConversation = false;
				startup.composerReady = false;
				this.scheduleTerminalSessionAdoptionRecordPublication(before.taskId);
				updateSummary(entry, {
					warningMessage:
						startup.seededConversationPurpose === "fork"
							? ANTIGRAVITY_FORK_OPEN_FAILED_WARNING
							: "无法打开选定的 Antigravity 历史会话，已停止自动投递新任务提示词以避免在空白对话中运行。",
				});
			} else {
				const composerReady = seededConversationId
					? seededComposerReady
					: emptyComposerReady && !active.antigravityNativeConversationObserved;
				if (composerReady !== startup.composerReady) {
					startup.composerReady = composerReady;
					this.scheduleTerminalSessionAdoptionRecordPublication(before.taskId);
				}
			}
		}
		if (status.nativeSessionId !== undefined && status.nativeSessionId !== previousNativeSessionId) {
			active.antigravityHighestObservedStepIndex = undefined;
			active.antigravityHighestTurnProgressionStepIndex = undefined;
			active.antigravityObservedTailStepIndices = undefined;
		}
		if (
			(status.nativeSessionId !== undefined && status.nativeSessionId !== previousNativeSessionId) ||
			status.terminalState === "idle" ||
			status.terminalState === "error" ||
			status.terminalState === "permission" ||
			status.terminalState === "authenticating" ||
			status.terminalState === "reviewing"
		) {
			active.antigravityPendingAskQuestionAnchor = null;
			active.deferredAntigravityPendingAskQuestion = null;
		}
		if (status.event && !isParkedAwaitingDispatchedBackgroundWork(entry.summary)) {
			if (active.workspaceTrustBuffer !== null) {
				active.workspaceTrustBuffer = null;
				this.antigravityWorkspaceTrustAttentionReported.delete(active);
			}
			if (status.nativeSessionId)
				this.scheduleAntigravityStartupPromptConfirmation(entry, active, status.nativeSessionId);
			const startupPromptWaitingForAuthentication =
				status.nativeSessionId === undefined &&
				!active.antigravityNativeConversationObserved &&
				status.event.type === "agent.terminal-status-user-turn" &&
				status.event.reviewReason === "attention"
					? active.deferredStartupPromptText
					: null;
			const suppressManualReviewBounceFromPassiveIdleBackgroundWork =
				status.terminalState === "idle" &&
				status.event.type === "hook.to_in_progress" &&
				hasActiveAntigravityNativeBackgroundWork(status.backgroundWork) &&
				entry.summary.reviewReason === "manual_review";
			const suppressAskQuestionBounceToRunning =
				active.antigravityPendingAskQuestionAnchor !== null &&
				status.event.type === "hook.to_in_progress" &&
				resolveSessionFacets(entry.summary).userTurnKind === "question";
			const isBenignMaintenanceStatus =
				status.terminalState === "working" ||
				status.terminalState === "tool_use" ||
				status.terminalState === "initializing" ||
				(status.terminalState === "idle" &&
					status.event.type === "agent.terminal-status-user-turn" &&
					status.event.reviewReason === "hook");
			const maintenanceInFlight = this.maintenanceIdleCompactionInFlightByActiveProcess.has(active);
			if (maintenanceInFlight && !isBenignMaintenanceStatus) {
				// 压缩期间若出现真实的权限确认、提问、认证或错误态，立即解除静默抑制，避免吞掉需用户介入的事件。
				this.maintenanceIdleCompactionInFlightByActiveProcess.delete(active);
			}
			const suppressStateTransitionDuringMaintenanceIdleCompaction =
				maintenanceInFlight && isBenignMaintenanceStatus;
			if (
				startup?.composerReady &&
				((startup.awaitingInitialConversation && active.deferredStartupPromptText !== null) ||
					(status.terminalState === "idle" &&
						this.startupPasteGeneration.get(active) === active.submitConfirmGeneration))
			) {
				// A fresh empty composer (or newly opened seeded session) is a launch signal while the initial prompt is on its way.
				this.applySessionEvent(entry, { type: "hook.to_in_progress" });
			} else if (
				!suppressManualReviewBounceFromPassiveIdleBackgroundWork &&
				!suppressAskQuestionBounceToRunning &&
				!suppressStateTransitionDuringMaintenanceIdleCompaction
			) {
				this.applySessionEvent(entry, status.event, undefined, fromCatchUp);
			}
			if (startupPromptWaitingForAuthentication !== null)
				active.deferredStartupPromptText = startupPromptWaitingForAuthentication;
			this.scheduleAntigravityDeferredStartupPrompt(entry, active);
		} else if (
			isParkedAwaitingDispatchedBackgroundWork(entry.summary) &&
			status.terminalState === "idle" &&
			!hasActiveAntigravityNativeBackgroundWork(status.backgroundWork)
		) {
			this.recordOwnedParkedMainAgentTurnCompletion(entry.summary, now());
		}
		// 若会话在 permission / reviewing / error / manual_review 等用户回合中携带原生后台任务等待，
		// 当后台任务归零后仍停留在用户回合，重新锚定本代进程待命起点，保证从后台全部完成后才起算完整 1 小时宽限
		// （不修改 lastEffectiveAgentConversationActivityObservation 与 lastAgentConversationUserHandoffObservation）。
		if (
			backgroundWorkClearedAtMs !== null &&
			wasUserTurnBeforeStatus &&
			resolveSessionFacets(entry.summary).turnOwner === "user" &&
			!isParkedAwaitingDispatchedBackgroundWork(entry.summary) &&
			!this.maintenanceIdleCompactionInFlightByActiveProcess.has(active)
		) {
			const previousIdleRetentionStarted = entry.summary.currentAgentProcessUserTurnIdleRetentionStarted ?? null;
			updateSummary(entry, {
				currentAgentProcessUserTurnIdleRetentionStarted: {
					...(previousIdleRetentionStarted ?? {}),
					stoppedAt: backgroundWorkClearedAtMs,
					...(previousIdleRetentionStarted
						? {
								initialStoppedAt:
									previousIdleRetentionStarted.initialStoppedAt ?? previousIdleRetentionStarted.stoppedAt,
							}
						: {}),
					signalConfidence:
						previousIdleRetentionStarted?.signalConfidence ??
						deriveAgentResponseGenerationStopSignalConfidence(entry.summary),
					turnSequence: entry.summary.agentResponseGenerationTurnSequence ?? 0,
				},
			});
		}
		const isReadyForTaskChatInput = this.isAntigravityActiveProcessReadyForInteractiveInput(active);
		if (!fromCatchUp && !wasReadyForTaskChatInput && isReadyForTaskChatInput && active.taskChatInputDeliveryTimer) {
			const pendingPlan = this.pendingTaskChatInputDeliveryPlanByActiveProcess.get(active);
			if (pendingPlan && pendingPlan.generation === active.taskChatInputDeliveryGeneration) {
				clearTaskChatInputDeliveryTimer(active);
				const fastTimer = setTimeout(() => {
					void this.runTaskChatInputDeliveryAttempt(pendingPlan);
				}, 50);
				fastTimer.unref?.();
				active.taskChatInputDeliveryTimer = fastTimer;
			}
		}
		this.syncActiveBackgroundWorkSummary(entry, false);
		if (!fromCatchUp) {
			this.replayDeferredAntigravityPendingAskQuestionIfReady(entry.summary.taskId);
		}
		if (!fromCatchUp && entry.summary !== before) {
			for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(entry.summary));
			this.emitSummary(entry.summary);
		}
	}

	private scheduleAntigravityDeferredStartupPrompt(entry: SessionEntry, active: ActiveProcessState): void {
		const startup = active.antigravityStartupContext;
		const isSeededStartup = Boolean(startup?.seededConversationId);
		if (
			!startup?.composerReady ||
			startup.seededStartupPromptDispatched === true ||
			(!isSeededStartup && active.antigravityNativeConversationObserved) ||
			active.deferredStartupPromptText === null ||
			active.startupReadinessTimer !== null
		)
			return;
		const { taskId } = entry.summary;
		// The title can precede the first composer render. The normal startup path still validates input ownership.
		active.startupReadinessTimer = setTimeout(() => {
			active.startupReadinessTimer = null;
			if (
				entry.active !== active ||
				!active.antigravityStartupContext?.composerReady ||
				isParkedAwaitingDispatchedBackgroundWork(entry.summary)
			)
				return;
			void this.trySubmitDeferredStartupPrompt(taskId).catch((error: unknown) => {
				logTuiFreezeError(`[tui-freeze] antigravity-startup-prompt-failed taskId=${taskId} error=${String(error)}`);
			});
		}, 500);
		active.startupReadinessTimer.unref?.();
	}

	private scheduleAntigravityStartupPromptConfirmation(
		entry: SessionEntry,
		active: ActiveProcessState,
		nativeSessionId: string,
	): void {
		const { taskId, runtimeSessionIncarnationId } = entry.summary;
		const startup = active.antigravityStartupContext;
		if (
			!runtimeSessionIncarnationId ||
			!startup ||
			startup.seededConversationId ||
			this.antigravityStartupEvidenceScheduled.has(active)
		)
			return;
		const argumentStartup = this.managedArgumentStartupDeliveryByTaskId.get(taskId);
		const pasteStartup = this.antigravityStartupPasteReceipts.get(active);
		const awaitingStartupPasteConfirmation =
			pasteStartup?.firstSubmitCarriageReturnAtEpochMs != null &&
			resolveTerminalSubmissionProgrammaticDeliveryReceipt(active) === pasteStartup;
		const expectedPrompt =
			argumentStartup?.runtimeSessionIncarnationId === runtimeSessionIncarnationId
				? argumentStartup.text
				: awaitingStartupPasteConfirmation
					? pasteStartup.promptText
					: null;
		if (!expectedPrompt) return;
		this.antigravityStartupEvidenceScheduled.add(active);
		if (awaitingStartupPasteConfirmation) {
			// The first paste starts without an ID. Keep its confirmation chain
			// attached to the same PTY as agy allocates the conversation.
			pasteStartup.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn =
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entry.summary);
		}
		// The native store can lag behind the final title. Keep the bounded read off the PTY output path.
		const scheduleProbe = (attempt: number): void => {
			const delay = ANTIGRAVITY_STARTUP_EVIDENCE_RETRY_DELAYS_MS[attempt];
			if (delay === undefined) return;
			setTimeout(() => {
				const stillOwnsReceipt = awaitingStartupPasteConfirmation
					? resolveTerminalSubmissionProgrammaticDeliveryReceipt(active) === pasteStartup
					: this.managedArgumentStartupDeliveryByTaskId.get(taskId) === argumentStartup;
				if (
					!stillOwnsReceipt ||
					entry.active !== active ||
					entry.summary.runtimeSessionIncarnationId !== runtimeSessionIncarnationId ||
					entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== nativeSessionId ||
					isParkedAwaitingDispatchedBackgroundWork(entry.summary)
				)
					return;
				if (
					!readAntigravityStartupPromptEvidence({
						homeDirectory: startup.homeDirectory,
						conversationId: nativeSessionId,
						processSpawnedAtMs: active.terminalSessionIncarnationSpawnedAtEpochMs,
						expectedPrompt,
					})
				) {
					scheduleProbe(attempt + 1);
					return;
				}
				const eventId = `antigravity:${nativeSessionId}:steps:0`;
				this.reconcileAcceptedAgentConversationInputsAlreadyPresentWhenActivityBaselineWasEstablished(taskId, {
					runtimeSessionIncarnationId,
					nativeSessionId,
					acceptedUserInputs: [{ eventId, observedAtMs: now(), submittedPromptText: expectedPrompt }],
					baselineCoversWholeIncarnation: awaitingStartupPasteConfirmation,
				});
				if (awaitingStartupPasteConfirmation) {
					this.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, eventId);
					pasteStartup.nativeInputAcceptance = { nativeSessionId, eventId };
					clearSubmitConfirmTimer(active);
					active.submitConfirmGeneration++;
					settleOwnedProgrammaticDeliveryReceipt(active, pasteStartup, "delivered_and_submit_confirmed", null);
				}
			}, delay).unref?.();
		};
		scheduleProbe(0);
	}

	private captureAntigravityStartupAtExit(entry: SessionEntry, active: ActiveProcessState, stopWasRequested: boolean) {
		const startup = active.antigravityStartupContext;
		if (
			entry.summary.agentId !== "antigravity" ||
			!startup?.seededConversationId ||
			startup.seededStartupPromptDispatched ||
			active.deferredStartupPromptText === null ||
			active.session.wasInterrupted()
		)
			return null;
		const prompt = {
			conversationId: startup.seededConversationId,
			purpose: startup.seededConversationPurpose ?? "initialization",
			promptText: active.deferredStartupPromptText,
			startInPlanMode: Boolean(
				startup.seededStartInPlanMode ??
					(entry.restartRequest?.kind === "task" && entry.restartRequest.request.startInPlanMode),
			),
		};
		const identity = entry.summary.agentNativeConversationSessionIdentity;
		if (
			!stopWasRequested &&
			prompt.purpose === "fork" &&
			identity?.sourceAgentId === "antigravity" &&
			identity.nativeSessionId === prompt.conversationId
		) {
			entry.pendingAntigravityForkPromptForResume = retainAntigravityForkPrompt(
				this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId,
				entry.summary,
				{ ...prompt, purpose: "fork" },
			);
		}
		return prompt;
	}

	// 任务 agent PTY 退出后的完整收尾：停定时器、结算在途投递、迁移状态、通知监听者、判定自动重启、
	// 摘跑 cleanup。调用方必须先做完换代身份守卫（只处理当前这一代的退出）。与输出链路同理，从闭包里
	// 原样提出以便接管后的会话复用。
	private finalizeTaskAgentPtyProcessExit(
		taskId: string,
		currentEntry: SessionEntry,
		currentActive: ActiveProcessState,
		event: PtyExitEvent,
	): void {
		stopWorkspaceTrustTimers(currentActive);
		clearStartupReadinessTimer(currentActive);
		clearOutputReactionTimer(currentActive);
		settleActiveProgrammaticDelivery(currentActive, "delivery_failed", "session_ended_before_delivery");
		clearTaskChatInputDeliveryContentionVisibility(currentEntry);
		clearTaskChatInputDeliveryTimer(currentActive);
		clearSubmitConfirmTimer(currentActive);
		const observedAtMs = now();
		const requestedStop = this.terminalProcessesWithStopRequested.get(currentActive);
		const stopWasRequested = requestedStop !== undefined;
		// 回车后核验窗口内的异常退出仍须展示真实错误。只有清洁退出或尚在处理的菜单归入信任中断。
		const trustStep = this.claudeTrustStep.get(currentActive);
		const trustExit =
			currentEntry.summary.startupBlocker === "claude_workspace_trust" ||
			(trustStep !== undefined &&
				!(currentActive.autoConfirmedWorkspaceTrust && isImmediateStartupErrorExitCode(event.exitCode)));
		const interrupted = currentActive.session.wasInterrupted() || trustExit;
		const priorInterruption = currentTaskInterruptionEvidence(currentEntry.summary);
		const interruptionKind = trustExit
			? "startup_exit"
			: interrupted
				? (requestedStop ?? "interrupted")
				: event.exitCode !== 0 && !stopWasRequested
					? classifyUnexpectedPtyExit(
							currentActive,
							event.exitCode,
							observedAtMs - currentActive.terminalSessionIncarnationSpawnedAtEpochMs,
						)
					: null;
		discardPendingOutputAnalysis(currentActive);
		const summary = this.applySessionEvent(currentEntry, {
			type: "process.exit",
			exitCode: event.exitCode,
			interrupted,
			...(trustExit ? { startupBlocker: "claude_workspace_trust" as const } : {}),
			preserveExistingUserTurn: stopWasRequested,
			...(interruptionKind && (interrupted || !priorInterruption)
				? {
						interruptionEvidence: buildTaskInterruptionEvidence(
							currentEntry.summary,
							interruptionKind,
							observedAtMs,
						),
					}
				: {}),
		});
		// 任何 agent 的非零退出都留下退出前最后一屏（此前只有 Codex 有，Claude 等崩溃前屏幕上显示了什么事后无从得知）。
		// 屏幕可能含 prompt 片段或命令里的凭据：截尾、逐行限长，再经同一套密钥脱敏，随 journal 的保留窗口老化。
		if (
			summary.agentId !== null &&
			event.exitCode !== 0 &&
			!currentActive.session.wasInterrupted() &&
			!stopWasRequested
		) {
			const identityAtExit = summary.agentNativeConversationSessionIdentity;
			const exitEvidence = {
				taskId,
				agentId: summary.agentId,
				observedAtMs,
				// 等待续跑时失败证据暂存在进程条目中，续跑终止后才会回到摘要。
				priorInterruptionObservedAtMs:
					priorInterruption?.observedAtMs ?? currentEntry.retryingFailure?.evidence.observedAtMs ?? null,
				workspaceId:
					summary.codexNativeSessionControlEndpoint?.workspaceId ??
					(currentEntry.restartRequest?.kind === "task"
						? currentEntry.restartRequest.request.workspaceId
						: null) ??
					this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId ??
					null,
				workspacePath: summary.workspacePath ?? null,
				runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
				agentNativeConversationSessionIdentity: identityAtExit ? { ...identityAtExit } : null,
				codexNativeSessionControlEndpoint: summary.codexNativeSessionControlEndpoint ?? null,
				pid: currentActive.session.pid,
				exitCode: event.exitCode,
				signal: event.signal ?? null,
			};
			// 读取必须排在换代销毁镜像之前；持久日志继续复用有界轮转通道。
			const capture = Promise.resolve(currentEntry.terminalStateMirror?.getScreenSnapshot())
				.then((screen) => (screen ? buildRedactedAbnormalExitTerminalTailText(screen.lines) : null))
				.catch(() => null)
				.then((terminalTailText) => {
					appendDiagnosticEventToRotatingJsonlJournal("task-session-abnormal-exit", {
						...exitEvidence,
						terminalTailText,
					});
					// 没有信任/自动恢复缓冲的会话仍有终端镜像。只补本次退出末行的分类，
					// 不保留额外正文，不改自动重启、facet 或时间，晚到的镜像不得影响另一代。
					const evidence = summary.interruptionEvidence;
					if (
						!terminalTailText ||
						!evidence ||
						trustExit ||
						(evidence.kind !== "startup_exit" && evidence.kind !== "process_exit") ||
						currentActive.establishedProgressInThisIncarnation ||
						!isImmediateStartupErrorExitCode(event.exitCode) ||
						this.entries.get(taskId) !== currentEntry ||
						currentEntry.active ||
						currentEntry.summary.interruptionEvidence !== evidence
					)
						return;
					const line = extractTaskInterruptionErrorLine(terminalTailText, { lastLineOnly: true });
					const kind = line && classifyTaskInterruptionError(line);
					if (!kind) return;
					const refined = updateSummary(
						currentEntry,
						{ interruptionEvidence: { ...evidence, kind } },
						currentEntry.summary.updatedAt,
					);
					for (const listener of currentEntry.listeners.values()) listener.onState?.(cloneSummary(refined));
					this.emitSummary(refined);
				})
				.catch(() => {
					// 退出后的展示补证不影响进程退出收尾，个别终端监听者可能已断开。
				});
			this.pendingAbnormalExitEvidenceCaptureByTaskId.set(taskId, capture);
			void capture.finally(() => {
				if (this.pendingAbnormalExitEvidenceCaptureByTaskId.get(taskId) === capture)
					this.pendingAbnormalExitEvidenceCaptureByTaskId.delete(taskId);
			});
		}
		const firstPromptPersistenceWatchAtExit = currentActive.kanbanAssignedCursorAgentChatFirstPromptPersistenceWatch;
		if (firstPromptPersistenceWatchAtExit !== null) {
			// 看门狗没等到对话建立，进程就没了：当场核对一次，没建立就标出来，不等下次打开时撞拒绝才知道。
			void this.recordKanbanAssignedCursorAgentChatConversationNeverEstablishedAtExit(
				currentEntry,
				firstPromptPersistenceWatchAtExit,
				summary.runtimeSessionIncarnationId ?? null,
			).catch(() => {});
		}
		// 本代活了多久——熔断器判「健康启动 vs 秒退」的唯一依据，必须在 currentActive 被置空之前算出来。
		const previousIncarnationLifetimeMs = now() - currentActive.terminalSessionIncarnationSpawnedAtEpochMs;
		const isEligibleForAutoRestart = !trustExit && this.isTaskSessionEligibleForAutoRestart(currentEntry);
		const undispatchedAntigravitySeededStartup = this.captureAntigravityStartupAtExit(
			currentEntry,
			currentActive,
			stopWasRequested,
		);
		currentEntry.pendingAntigravitySeededStartupPromptForAutoRestart = isEligibleForAutoRestart
			? undispatchedAntigravitySeededStartup
			: null;
		const summaryAtExit =
			undispatchedAntigravitySeededStartup && !isEligibleForAutoRestart
				? updateSummary(currentEntry, {
						warningMessage: currentEntry.pendingAntigravityForkPromptForResume
							? pendingForkPromptHint(currentEntry.pendingAntigravityForkPromptForResume)
							: "Antigravity 会话在就绪前退出，首条消息尚未投递；请重启会话后继续发送。",
					})
				: summary;

		if (!isEligibleForAutoRestart && currentEntry.pendingAntigravityForkPromptForResume)
			showForkPromptHint(currentEntry, pendingForkPromptHint(currentEntry.pendingAntigravityForkPromptForResume));
		const exitReason: RuntimeTerminalWsExitReason | undefined =
			this.terminalProcessesStoppedForInactivityReclamation.has(currentActive)
				? "inactivity_reclamation"
				: undefined;
		for (const taskListener of currentEntry.listeners.values()) {
			taskListener.onState?.(cloneSummary(summaryAtExit));
			taskListener.onExit?.(event.exitCode, exitReason ? { reason: exitReason } : undefined);
		}
		currentEntry.active = null;
		this.emitSummary(summaryAtExit);
		// 进程退出即结束任何「连接重试」状态，避免顶栏 / 看板把已死的 session 仍标为重连中。
		this.applyConnectionRetryState(taskId, null);
		// 对称清 park：parked 主 agent 的 PTY 若真的退出（崩溃 / 用户 kill），清掉残留 sidecar，避免一个已死
		// 会话仍被标为 parked。auto-restart 已在上方的门禁处被 parked / wasSuppressed 守卫拦下。
		this.unparkTaskSession(taskId);
		if (isEligibleForAutoRestart) {
			this.scheduleAutoRestart(
				currentEntry,
				previousIncarnationLifetimeMs,
				event.exitCode,
				currentActive.establishedProgressInThisIncarnation === true,
				interruptionKind,
				currentActive.isCodexRoutingRetry,
			);
		}

		const cleanupFn = currentActive.onSessionCleanup;
		currentActive.onSessionCleanup = null;
		if (cleanupFn) {
			cleanupFn().catch(() => {
				// Best effort: cleanup failure is non-critical.
			});
		}
	}

	// shell 终端 PTY 一段输出的处理链，与 processTaskAgentPtyOutputChunk 同理，从 startShellSession 提出。
	private processShellPtyOutputChunk(entry: SessionEntry, chunk: Buffer): void {
		if (!entry.active) {
			return;
		}

		const filteredChunk = filterTerminalProtocolOutput(entry.active.terminalProtocolFilter, chunk, {
			onOsc10ForegroundQuery: () => {
				if (entry.active)
					this.writeAdmittedTaskTerminalBytes(
						entry.summary.taskId,
						entry.active,
						"terminal_protocol_reply",
						OSC_FOREGROUND_QUERY_REPLY,
					);
			},
			onOsc11BackgroundQuery: () => {
				if (entry.active)
					this.writeAdmittedTaskTerminalBytes(
						entry.summary.taskId,
						entry.active,
						"terminal_protocol_reply",
						OSC_BACKGROUND_QUERY_REPLY,
					);
			},
		});
		if (filteredChunk.byteLength === 0) {
			return;
		}
		entry.terminalStateMirror?.applyOutput(filteredChunk);

		if (entry.active.workspaceTrustBuffer !== null) {
			entry.active.workspaceTrustBuffer += filteredChunk.toString("utf8");
			if (entry.active.workspaceTrustBuffer.length > MAX_WORKSPACE_TRUST_BUFFER_CHARS) {
				entry.active.workspaceTrustBuffer = entry.active.workspaceTrustBuffer.slice(
					-MAX_WORKSPACE_TRUST_BUFFER_CHARS,
				);
			}
		}
		// paste 摄入证据的唯一来源（见 ptyOutputChunkArrivalSequenceNumber）。放在 lastOutputAt 之前，
		// 两者同批推进，读者拿到序号变化时镜像也已 applyOutput 完毕。
		entry.active.ptyOutputChunkArrivalSequenceNumber += 1;
		updateSummary(entry, { lastOutputAt: now() });

		for (const taskListener of entry.listeners.values()) {
			taskListener.onOutput?.(filteredChunk);
		}
	}

	// shell 终端 PTY 退出后的收尾，与 finalizeTaskAgentPtyProcessExit 同理；调用方先做换代身份守卫。
	private finalizeShellPtyProcessExit(
		currentEntry: SessionEntry,
		currentActive: ActiveProcessState,
		event: PtyExitEvent,
	): void {
		stopWorkspaceTrustTimers(currentActive);
		clearStartupReadinessTimer(currentActive);
		clearOutputReactionTimer(currentActive);
		settleActiveProgrammaticDelivery(currentActive, "delivery_failed", "session_ended_before_delivery");
		clearTaskChatInputDeliveryContentionVisibility(currentEntry);
		clearTaskChatInputDeliveryTimer(currentActive);
		clearSubmitConfirmTimer(currentActive);
		discardPendingOutputAnalysis(currentActive);

		const shellExitInterrupted = currentActive.session.wasInterrupted();
		const summary = updateSummary(currentEntry, {
			...buildTerminalFacetPatch(currentEntry.summary, shellExitInterrupted ? "interrupted" : "idle", {
				reviewReason: shellExitInterrupted ? "interrupted" : null,
				pid: null,
				agentId: currentEntry.summary.agentId,
			}),
			reviewReason: shellExitInterrupted ? "interrupted" : null,
			exitCode: event.exitCode,
			pid: null,
		});

		for (const taskListener of currentEntry.listeners.values()) {
			taskListener.onState?.(cloneSummary(summary));
			taskListener.onExit?.(event.exitCode);
		}
		currentEntry.active = null;
		this.emitSummary(summary);
	}

	async startShellSession(request: StartShellSessionRequest): Promise<RuntimeTaskSessionSummary> {
		const arrival = createTaskSessionStartRequestArrival();
		return await this.runTaskSessionStartExclusivelyPerTask(request.taskId, () =>
			this.startShellSessionHoldingPerTaskStartExclusivity(request, arrival),
		);
	}

	private async startShellSessionHoldingPerTaskStartExclusivity(
		request: StartShellSessionRequest,
		arrival: TaskSessionStartRequestArrival,
	): Promise<RuntimeTaskSessionSummary> {
		// 与 startTaskSession 同源的到达 / 闸门两段时刻，理由见那边的注释。
		const { taskSessionStartRequestId, taskSessionStartRequestStartedAtIso } = arrival;
		this.admitTaskProcessLaunch(request.taskId);
		const taskSessionStartExclusivityAcquiredAtIso = new Date().toISOString();
		const entry = this.ensureEntry(request.taskId);
		// shell 启动同样意味着有人接管了这个槽位，在途的自动重启必须作废。
		this.cancelPendingAutoRestart(entry);
		this.cancelPendingHarnessBackgroundSessionReclaimWatch(entry);
		entry.restartRequest = {
			kind: "shell",
			request: cloneStartShellSessionRequest(request),
		};
		if (entry.active && resolveSessionFacets(entry.summary).turnOwner === "agent") {
			return cloneSummary(entry.summary);
		}

		if (entry.active) {
			stopWorkspaceTrustTimers(entry.active);
			clearStartupReadinessTimer(entry.active);
			clearOutputReactionTimer(entry.active);
			settleActiveProgrammaticDelivery(entry.active, "delivery_failed", "session_ended_before_delivery");
			clearTaskChatInputDeliveryContentionVisibility(entry);
			clearTaskChatInputDeliveryTimer(entry.active);
			clearSubmitConfirmTimer(entry.active);
			discardPendingOutputAnalysis(entry.active);
			// 摘跑上一代的 cleanup，理由与 startTaskSession 的换代块相同（见那边的注释）。这里不是死代码：
			// shell 会话与 task 会话共用同一个 entry.active 槽位，被这里换掉的完全可能是一条 agent 会话。
			const supersededSessionCleanup = entry.active.onSessionCleanup;
			entry.active.onSessionCleanup = null;
			const supersededPtySession = entry.active.session;
			supersededPtySession.stop();
			const supersededHostedPtyExit = supersededPtySession.waitForHostedPtyExitAfterStopRequest?.();
			entry.active = null;
			if (supersededSessionCleanup) {
				supersededSessionCleanup().catch(() => {
					// Best effort: cleanup failure is non-critical.
				});
			}
			if (supersededHostedPtyExit) await supersededHostedPtyExit;
		}
		entry.terminalStateMirror?.dispose();
		this.setTerminalStateMirror(entry, null);
		// 同 startTaskSession，见那边的注释。
		const activeSlotObservedBeforeSpawn = entry.active;

		const cols = Number.isFinite(request.cols) && (request.cols ?? 0) > 0 ? Math.floor(request.cols ?? 0) : 120;
		const rows = Number.isFinite(request.rows) && (request.rows ?? 0) > 0 ? Math.floor(request.rows ?? 0) : 40;
		const terminalStateMirror = new TerminalStateMirror(cols, rows, {
			onInputResponse: (data) => {
				if (!entry.active || this.hasLiveOutputListener(entry)) {
					return;
				}
				this.writeAdmittedTaskTerminalBytes(request.taskId, entry.active, "terminal_protocol_reply", data);
			},
		});
		const env = buildTerminalEnvironment({ forceColor: false }, request.env);

		let session: TerminalPtyProcessHandle;
		// 与 startTaskSession 同理：host 模式下 spawn 是异步的，await 期间到达的输出与退出先挂起，装载后补投。
		// 同步 spawn（非 host 模式）时两者都不可能在装载前到达，这两个缓存恒为空。
		const preActiveShellOutputChunks: Buffer[] = [];
		let shellPtyExitEventArrivedBeforeActiveWasInstalled: PtyExitEvent | null = null;
		let hasInstalledActiveForThisShellSpawn = false;
		const handleShellOutput = (chunk: Buffer): void => {
			if (!entry.active) {
				if (!hasInstalledActiveForThisShellSpawn) {
					preActiveShellOutputChunks.push(chunk);
					if (preActiveShellOutputChunks.length > MAX_PRE_ACTIVE_OUTPUT_CHUNKS_BUFFERED_BEFORE_SESSION_INSTALL) {
						preActiveShellOutputChunks.shift();
					}
				}
				return;
			}
			this.processShellPtyOutputChunk(entry, chunk);
		};
		const handleShellPtySessionExit = (event: PtyExitEvent): void => {
			const currentEntry = this.entries.get(request.taskId);
			if (!currentEntry) {
				return;
			}
			const currentActive = currentEntry.active;
			if (!currentActive) {
				if (!hasInstalledActiveForThisShellSpawn) {
					shellPtyExitEventArrivedBeforeActiveWasInstalled = event;
				}
				return;
			}
			// 换代身份守卫，与 startTaskSession 那侧同形、同理由（见那边的长注释）。
			// 进程内 shell 尤其要紧：从换代块的 stop() 到装载新代之间没有 await，而 pty 的
			// 退出事件只能异步投递——也就是说「在活体上重开 shell」时的错配是确定发生的，
			// 不是罕见竞态。没有这道守卫，每一次重开都会让上一代的退出事件把刚起来的这条拆掉。
			if (currentActive.session !== session) {
				return;
			}
			this.finalizeShellPtyProcessExit(currentEntry, currentActive, event);
		};
		const hostedTerminalPtyProcessSpawner = this.terminalSessionManagerOptions.hostedTerminalPtyProcessSpawner;
		try {
			session = hostedTerminalPtyProcessSpawner
				? await hostedTerminalPtyProcessSpawner.spawnHostedTerminalPtyProcess({
						taskId: request.taskId,
						hostedSessionKind: "shell_session",
						binary: request.binary,
						args: request.args ?? [],
						cwd: request.cwd,
						env,
						cols,
						rows,
						onData: handleShellOutput,
						onExit: handleShellPtySessionExit,
					})
				: PtySession.spawn({
						binary: request.binary,
						args: request.args ?? [],
						cwd: request.cwd,
						env,
						cols,
						rows,
						spawnAttribution: {
							reason: "shell_session",
							taskId: request.taskId,
							taskSessionStartRequestId,
							taskSessionStartRequestStartedAtIso,
							taskSessionStartExclusivityAcquiredAtIso,
						},
						onData: handleShellOutput,
						onExit: handleShellPtySessionExit,
					});
		} catch (error) {
			// 同 startTaskSession 的失败分支，见那边的注释。shell 侧不喂前端那条自动续跑环
			// （它要求 summary.agentId 非空），但「启动失败后终端一片空白、什么都不说」是一样的。
			const shellSpawnFailureMessage = formatShellSpawnFailure(request.binary, error);
			const failureExplanation = Buffer.from(`\r\n[kanban] ${shellSpawnFailureMessage}\r\n`, "utf8");
			terminalStateMirror.applyOutput(failureExplanation);
			this.setTerminalStateMirror(entry, terminalStateMirror);
			const summary = updateSummary(entry, {
				...buildTerminalFacetPatch(entry.summary, "failed", {
					reviewReason: "error",
					pid: null,
					agentId: null,
				}),
				agentId: null,
				workspacePath: request.cwd,
				pid: null,
				startedAt: null,
				lastOutputAt: null,
				reviewReason: "error",
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
				latestTurnCheckpoint: null,
				previousTurnCheckpoint: null,
			});
			// 已连接的观看者可能正确认空快照，这份说明必须作为边界后的实时输出送达。
			for (const listener of entry.listeners.values()) listener.onOutput?.(failureExplanation);
			this.emitSummary(summary);
			throw new Error(shellSpawnFailureMessage);
		}

		const active: ActiveProcessState = {
			session,
			workspaceTrustBuffer: null,
			cols,
			rows,
			terminalProtocolFilter: createTerminalProtocolFilterState({
				interceptOscColorQueries: true,
			}),
			onSessionCleanup: null,
			deferredStartupPromptText: null,
			detectOutputTransition: null,
			shouldInspectOutputForTransition: null,
			awaitingCodexPromptAfterEnter: false,
			autoConfirmedWorkspaceTrust: false,
			autoConfirmWorkspaceTrustAllowed: false,
			workspaceTrustConfirmTimer: null,
			startupReadinessDeadlineAt: null,
			startupReadinessTimer: null,
			outputReactionEngine: null,
			outputReactionSession: null,
			outputReactionScanBuffer: null,
			outputReactionAttemptTimer: null,
			pendingOutputAnalysisText: "",
			outputAnalysisFlushTimer: null,
			lastUserInputAt: null,
			lastUserPresenceAt: null,
			lastUncommittedInputTurnSequence: null,
			agentOutputSubstanceMemory: createAgentOutputSubstanceMemory(),
			lastSubstantiveOutputAnalysisAt: null,
			deferredSubstantiveOutputAnalysisText: "",
			deferredSubstantiveOutputAnalysisTimer: null,
			suppressSubstantiveOutputUntilContinues: false,
			taskChatInputDeliveryTimer: null,
			interceptRestorationHarnessGeneratedTaskNotificationsUntilFirstExplicitUserTurnEnds: false,
			taskChatInputDeliveryGeneration: 0,
			submitConfirmTimer: null,
			submitConfirmGeneration: 0,
			ptyOutputChunkArrivalSequenceNumber: 0,
			programmaticDeliveryReceipt: null,
			inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
			hasEverLocatedTerminalInputBoxOnScreen: false,
			terminalSessionIncarnationToken: randomUUID(),
			terminalSessionIncarnationSpawnedAtEpochMs: session.hostedTerminalPtySessionSpawnedAtEpochMs ?? now(),
			inFlightHookToolCallCount: 0,
			activeHookSubagentCount: 0,
			hasLiveShellToolProcess: false,
			lastShellToolProcessProbeAtMs: null,
			kanbanAssignedCursorAgentChatFirstPromptPersistenceWatch: null,
			recentlyAppliedHookEventDeliveryIdempotencyKeys: [],
		};
		// 同 startTaskSession 的装载前核对，见那边的注释。
		if (entry.active !== activeSlotObservedBeforeSpawn) {
			session.stop();
			terminalStateMirror.dispose();
			return cloneSummary(entry.summary);
		}
		entry.active = active;
		hasInstalledActiveForThisShellSpawn = true;
		this.setTerminalStateMirror(entry, terminalStateMirror);

		updateSummary(entry, {
			...buildTerminalFacetPatch(entry.summary, "running", {
				reviewReason: null,
				pid: session.pid,
				agentId: null,
			}),
			agentId: null,
			workspacePath: request.cwd,
			pid: session.pid,
			startedAt: now(),
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			warningMessage: null,
			latestTurnCheckpoint: null,
			previousTurnCheckpoint: null,
		});
		// shell 没有后续 agent hook，启动成功时必须主动解除已挂接终端的无进程输入门控。
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(entry.summary));
		}
		this.emitSummary(entry.summary);
		this.publishTerminalSessionAdoptionRecordForRuntimeRestart(request.taskId);
		for (const chunk of preActiveShellOutputChunks.splice(0)) {
			handleShellOutput(chunk);
		}
		const deferredShellPtyExitEvent = shellPtyExitEventArrivedBeforeActiveWasInstalled;
		if (deferredShellPtyExitEvent !== null) {
			shellPtyExitEventArrivedBeforeActiveWasInstalled = null;
			handleShellPtySessionExit(deferredShellPtyExitEvent);
		}

		return cloneSummary(entry.summary);
	}

	recoverStaleSession(taskId: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		// 终端重连不能把异常退出、熔断或等待重启的会话当作空闲回收。
		if (
			entry.active ||
			entry.pendingAutoRestart !== null ||
			entry.pendingAutoRestartBackoffTimer !== null ||
			isSessionInterruptedMidWork(resolveSessionFacets(entry.summary)) ||
			!isSummaryInActiveTurn(entry.summary)
		) {
			return cloneSummary(entry.summary);
		}

		// Preserve agentId so the server can route to the correct agent type
		// (Cline SDK vs terminal PTY) when a task is restored from trash.
		const summary = updateSummary(entry, {
			...buildTerminalFacetPatch(entry.summary, "idle", {
				reviewReason: null,
				pid: null,
				agentId: entry.summary.agentId,
			}),
			...(entry.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover
				? {}
				: {
						workspacePath: entry.summary.taskConversationSessionMetadata?.creationRequestId
							? entry.summary.workspacePath
							: null,
						startedAt: null,
					}),
			pid: null,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			latestTurnCheckpoint: null,
			previousTurnCheckpoint: null,
		});

		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	// 人类接管和模态出现都永久停止 PTY 自动回车，其未确认回执诚实失败；原生请求继续独立只读核对。
	private stopAutomaticSubmissionAndSettleInterruptedDelivery(
		entry: SessionEntry,
		modalDecisionObserved: boolean,
	): void {
		// argv 启动首发不在此结算：正文在进程启动时已交给 agent、不在输入框里，人工按键碰不到它；
		// 模态出现反而说明 prompt 已被处理。它只由原生接受证据（含基线补证）确认，或在进程退出时落定。
		const active = entry.active;
		if (!active) return;
		const antigravityStartup = this.antigravityStartupPasteReceipts.get(active);
		const userTurnKind = resolveSessionFacets(entry.summary).userTurnKind;
		const receipt = resolveTerminalSubmissionProgrammaticDeliveryReceipt(active);
		const planStartup = receipt && this.codexPlanStartupReceipts.get(receipt);
		const answeringModal = userTurnKind && MODAL_USER_DECISION_TURN_KINDS.has(userTurnKind);
		if (
			(modalDecisionObserved || answeringModal) &&
			planStartup &&
			receipt?.firstSubmitCarriageReturnAtEpochMs !== undefined
		) {
			// 首发刚提交就出现待答时，保留只读核验，绝不能补回车替用户作答。
			planStartup.readOnly = true;
			if (!modalDecisionObserved) planStartup.firstModalInputAtMs ??= now();
			return;
		}
		if (
			antigravityStartup?.firstSubmitCarriageReturnAtEpochMs != null &&
			resolveTerminalSubmissionProgrammaticDeliveryReceipt(active) === antigravityStartup &&
			(modalDecisionObserved || answeringModal)
		)
			return;
		const prompt = active.deferredStartupPromptText;
		const pasting = this.startupPasteGeneration.get(active) === active.submitConfirmGeneration;
		clearSubmitConfirmTimer(active);
		active.submitConfirmGeneration += 1;
		active.deferredStartupPromptText = null;
		clearStartupReadinessTimer(active);
		// 同步摘下原回执，后续击键/新投递不能用其新输出再次确认这条已被接管的投递。
		settleActiveProgrammaticDeliveryOnlyWhenAwaitingSubmitConfirmation(
			active,
			"delivery_failed",
			"submit_confirmation_budget_exhausted",
		);
		if (!modalDecisionObserved && (prompt != null || pasting)) this.reconcileCancelledStartup(entry, active, prompt);
	}

	private deliveryWorkspaceId(entry: SessionEntry | undefined, startup?: ActiveProcessState) {
		if (entry?.restartRequest?.kind === "task") return entry.restartRequest.request.workspaceId;
		if (!startup) return undefined;
		return (
			startup.antigravityStartupContext?.workspaceId ??
			entry?.summary.codexNativeSessionControlEndpoint?.workspaceId ??
			this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId
		);
	}

	private reconcileCancelledStartup(entry: SessionEntry, active: ActiveProcessState, prompt: string | null = null) {
		const { taskId, agentId } = entry.summary;
		const startup = active.antigravityStartupContext;
		// 登记开始时正文已摘下，在途回执由原链路结算。不为历史及复刻会话补记取消。
		if (prompt?.trim() && !startup?.seededConversationId && !(agentId === "codex" && prompt === "/plan")) {
			const workspaceId = this.deliveryWorkspaceId(entry, active);
			if (workspaceId && this.terminalSessionManagerOptions.enableManagedTaskPromptDeliveryRecording) {
				const receipt = { status: "delivery_failed", reason: "cancelled_before_delivery" } as const;
				void beginManagedTaskPromptDelivery({
					workspaceId,
					taskId,
					workspaceTaskId: entry.summary.taskConversationSessionMetadata?.workspaceTaskId,
					text: prompt,
					origin: { messageType: "session_startup", sourceLabel: "初始提示" },
					deliveryStrategy: "session_startup",
					summary: cloneSummary(entry.summary),
				})
					.then(({ handle }) => handle.settle(receipt, "初始提示词在自动粘贴前因人工终端输入而取消。"))
					.catch((error) => logTuiFreezeWarning(`startup-cancel-failed taskId=${taskId} ${error}`));
			}
		}
		// 之前的 idle 标题被首发压住，取消后 agy 未必再次上报。
		if (!startup) return;
		startup.awaitingInitialConversation = false;
		if (
			startup.composerReady &&
			active.antigravityLastTerminalState === "idle" &&
			!hasActiveAntigravityNativeBackgroundWork(active.antigravityNativeBackgroundWorkObservation) &&
			!isParkedAwaitingDispatchedBackgroundWork(entry.summary) &&
			resolveSessionFacets(entry.summary).turnOwner === "agent"
		) {
			this.applySessionEvent(entry, { type: "agent.terminal-status-user-turn", reviewReason: "hook" });
			for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(entry.summary));
			this.emitSummary(entry.summary);
		}
	}

	writeInput(taskId: string, data: Buffer, codexDraftExportOperationId?: string): RuntimeTaskSessionSummary | null {
		assertNotHomeAgentSession(taskId);
		const entry = this.entries.get(taskId);
		const raw = data.toString("latin1");
		if (!entry?.active) {
			return null;
		}
		// xterm 的查询应答、焦点和鼠标报告也经 io WebSocket 到这里；它们不是人工接管。
		// onData/onBinary 每次 send 保留完整消息边界；只豁免整条协议报告，混入按键仍走人工输入。
		// ponytail: 按当前 xterm 协议识别；若增加新的报告类型，在这里补协议及回归，不泛化豁免所有 ESC。

		if (data.length === 0 || TERMINAL_PROTOCOL_ONLY.test(raw)) {
			recordMouseReportThatMayMoveInputBoxCursor(entry.active.inputBoxOccupancyTracker, raw);
			this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "terminal_protocol_reply", data);
			return cloneSummary(entry.summary);
		}
		const editorBridge = this.readCodexDraftStashBridgeForTask(taskId);
		if (codexDraftExportOperationId !== undefined) {
			const reservation = editorBridge ? readCodexDraftEditorReservation(editorBridge) : null;
			if (
				reservation?.origin !== "stash" ||
				reservation.operation.operationId !== codexDraftExportOperationId ||
				data.length !== 1 ||
				data[0] !== 0x07
			)
				throw new Error("草稿自动导出缺少匹配的输入漏斗令牌。");
			this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "admitted_operation_continuation", data);
			return cloneSummary(entry.summary);
		}
		const taskExecutionFence = this.resolveTaskExecutionFenceOfSession(taskId);
		if (taskExecutionFence) {
			this.explainTerminalInputRefusedByTaskExecutionFence(entry, taskExecutionFence);
			return cloneSummary(entry.summary);
		}
		if (this.isCodexDraftStashBlockingTerminalInput(taskId)) {
			// 前端会锁定输入；已在 WebSocket 路上的字节仍须持久保留，不能静默吞掉。
			this.retainTerminalInputDuringCodexDraftStash(taskId, data);
			return cloneSummary(entry.summary);
		}
		this.maintenanceIdleCompactionInFlightByActiveProcess.delete(entry.active);
		this.cancelRequestedTaskSessionResumeWaitingForNativeConversationIdentity(entry);
		if (entry.summary.agentId === "claude" && entry.active.workspaceTrustBuffer !== null) {
			entry.active.autoConfirmWorkspaceTrustAllowed = false;
			this.publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId);
			if (this.claudeTrustStep.has(entry.active)) {
				stopWorkspaceTrustTimers(entry.active);
				this.claudeTrustStep.set(entry.active, "manual");
				this.inspectClaudeWorkspaceTrust(entry, entry.active);
				entry.active.lastUserInputAt = now();
				entry.active.lastUserPresenceAt = entry.active.lastUserInputAt;
				this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "new_task_input", data);
				return cloneSummary(entry.summary);
			}
		}
		const { deferredStartupPromptText: pending, submitConfirmGeneration } = entry.active;
		if (
			((pending != null && !(entry.summary.agentId === "codex" && pending === "/plan")) ||
				this.startupPasteGeneration.get(entry.active) === submitConfirmGeneration) &&
			STARTUP_MODE_TOGGLE.test(raw)
		) {
			entry.active.lastUserPresenceAt = Math.max(entry.active.lastUserPresenceAt ?? 0, now());
			this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "new_task_input", data);
			return cloneSummary(entry.summary);
		}
		if (
			entry.summary.agentId === "antigravity" &&
			entry.active.deferredStartupPromptText !== null &&
			!entry.active.antigravityNativeConversationObserved &&
			!entry.active.antigravityStartupContext?.composerReady
		) {
			// Login and first-run workspace trust run before agy reports an idle composer.
			this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "new_task_input", data);
			return cloneSummary(entry.summary);
		}
		if (
			entry.summary.agentId === "kimi" &&
			entry.active.deferredStartupPromptText !== null &&
			hasKimiWorkspaceTrustAwaitingConfirmation(entry.active.workspaceTrustBuffer ?? "") &&
			isKimiWorkspaceTrustNavigationOrConfirmationInput(data.toString("utf8"))
		) {
			// 信任确认不是替代正文，也不是一条用户消息。等原生横幅和 composer 真正就绪后续发待发正文。
			const inputAtMs = now();
			entry.active.lastUserInputAt = inputAtMs;
			entry.active.lastUserPresenceAt = Math.max(entry.active.lastUserPresenceAt ?? 0, inputAtMs);
			this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "new_task_input", data);
			return cloneSummary(entry.summary);
		}
		if (
			entry.summary.agentId === "codex" &&
			typeof entry.active.workspaceTrustBuffer === "string" &&
			entry.active.workspaceTrustBuffer.length > 0 &&
			hasCodexWorkspaceTrustPrompt(entry.active.workspaceTrustBuffer) &&
			isKimiWorkspaceTrustNavigationOrConfirmationInput(data.toString("utf8"))
		) {
			// 人工在未受信任目录确认信任弹窗时保留 deferredStartupPromptText，并在确认回车后清掉旧弹窗文本。
			const inputText = data.toString("utf8");
			if (inputText.includes("\r") || inputText.includes("\n")) {
				entry.active.workspaceTrustBuffer = "";
			}
			const inputAtMs = now();
			entry.active.lastUserInputAt = inputAtMs;
			entry.active.lastUserPresenceAt = Math.max(entry.active.lastUserPresenceAt ?? 0, inputAtMs);
			this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "new_task_input", data);
			return cloneSummary(entry.summary);
		}
		this.automaticFailureContinuationCoordinators.get(taskId)?.cancel("human_terminal_input");
		this.stopAutomaticSubmissionAndSettleInterruptedDelivery(entry, false);
		this.scheduleClaudeCodeUserInterruptionProbes(entry);
		// 单调序号覆盖同毫秒内的输入与清空，不能靠 lastUserInputAt 的墙钟区分竞争输入。
		this.humanTerminalInputMutationSequenceNumbersByActiveProcess.set(
			entry.active,
			++this.humanTerminalInputMutationSequenceNumber,
		);
		// 记录用户手动输入时刻，用于抑制自动续跑注入打断正在打字的用户及延展空闲保留窗口。
		const inputAtMs = now();
		entry.active.lastUserInputAt = inputAtMs;
		entry.active.lastUserPresenceAt = Math.max(entry.active.lastUserPresenceAt ?? 0, inputAtMs);
		// 输入侧字节跟踪：维护「框里有没有未提交内容」并给被 TUI 折叠掉的粘贴留原文账本。
		// 必须在 session.write 之前记：这是纯内存计算，放前面才能保证「字节已进 PTY 但账没记上」
		// 这个窗口不存在——争用判定与 Ctrl+S 取文都读这本账，漏一段就是把人类内容判丢。
		const wasInputBoxNonEmptyBefore =
			entry.active.inputBoxOccupancyTracker.hasUncommittedInputFromInputSideByteTracking;
		const inputObservation = recordTerminalInputBytesIntoOccupancyTracker(
			entry.active.inputBoxOccupancyTracker,
			data,
			entry.active.lastUserInputAt,
			{
				outputChunkArrivalSequenceNumber: entry.active.ptyOutputChunkArrivalSequenceNumber,
				...(entry.summary.agentId === "antigravity" ? { additionalSubmissionEscapeSequences: ["\u001bm"] } : {}),
			},
		);
		if (!entry.active.inputBoxOccupancyTracker.hasUncommittedInputFromInputSideByteTracking) {
			entry.active.lastUncommittedInputTurnSequence = null;
		} else if (inputObservation.contentInputObserved || !wasInputBoxNonEmptyBefore) {
			// 仅当本次输入确实产生了正文/换行/粘贴或首次置位非空时才归属到当前回合；
			// 导航键/退格/普通转义序列不得把旧回合单键模态确认的残留闩提拔为本回合草稿。
			entry.active.lastUncommittedInputTurnSequence = entry.summary.agentResponseGenerationTurnSequence ?? 0;
		}
		this.reanchorCurrentProcessIdleRetentionForUserActivity(entry, inputAtMs);
		if (editorBridge && inputObservation.externalEditorShortcutObserved)
			reserveCodexDraftEditorInvocation(editorBridge, { origin: "manual", invocationId: randomUUID() });
		// 原始 Enter 只唤醒读取；空输入、菜单确认与换行不创建可见的提交候选。
		if (inputObservation.submissionCarriageReturnObserved)
			this.terminalSessionManagerOptions.onUserTerminalInputSubmissionObservedForSession?.(taskId);
		// 人工手敲（含在 Claude resume 三选一菜单里选 1/2/3、或提交新消息）是「用户真·继续」的
		// agent 无关信号：解除 resume substantive guard，此后 agent 的新产出才推进 lastSubstantiveOutputAt。
		clearResumeSubstantiveGuard(entry.active);
		// PTY 字节可能只是仍在编辑，真正的 Claude/Kimi 用户提交由 hook 解除；Codex / Cursor 当前没有可靠的
		// UserPromptSubmit hook，因此只在粘贴之外的提交 CR 边沿解除恢复续跑守卫。
		if (
			isRestorationContinuationGuardDisarmedOnTerminalSubmissionEdge(entry.summary.agentId) &&
			inputObservation.submissionCarriageReturnObserved
		) {
			this.disarmRestorationContinuationGuard(taskId);
		}
		// 旧门控 `state==="awaiting_review"` → facet 真相源 isAwaitingUserReviewTurn（涵盖 live↔exited
		// 折叠、零行为漂移）。reviewReason∈{hook,attention,error} 读保留——deriveUserTurnKind 非 1:1
		// （attention→needs_input 而 needs_input 亦覆盖 null），换 userTurnKind 会改行为，留 channel-C 批次。
		if (
			entry.summary.agentId === "codex" &&
			isAwaitingUserReviewTurn(resolveSessionFacets(entry.summary)) &&
			(entry.summary.reviewReason === "hook" ||
				entry.summary.reviewReason === "attention" ||
				entry.summary.reviewReason === "error") &&
			inputObservation.submissionCarriageReturnObserved
		) {
			entry.active.awaitingCodexPromptAfterEnter = true;
		}
		const isExplicitInterrupt =
			data.includes(0x03) ||
			(data.length === 1 && data[0] === 0x1b && resolveSessionFacets(entry.summary).turnOwner === "agent");
		const pendingWrite = this.pendingUserTerminalWritesAfterStopByActiveProcess.get(entry.active);
		if ((isExplicitInterrupt && this.terminalSessionManagerOptions.beforeUserTerminalInterrupt) || pendingWrite) {
			const activeAtWrite = entry.active;
			const barrier = (pendingWrite ?? Promise.resolve()).then(async () => {
				if (isExplicitInterrupt)
					await this.terminalSessionManagerOptions
						.beforeUserTerminalInterrupt?.(taskId)
						.catch((error: unknown) => {
							logTuiFreezeWarning(`用户停止的所属执行撤销待补证 taskId=${taskId} reason=${String(error)}`);
						});
				if (entry.active === activeAtWrite)
					this.writeAdmittedTaskTerminalBytes(taskId, activeAtWrite, "new_task_input", data);
			});
			this.pendingUserTerminalWritesAfterStopByActiveProcess.set(activeAtWrite, barrier);
			void barrier
				.finally(() => {
					if (this.pendingUserTerminalWritesAfterStopByActiveProcess.get(activeAtWrite) === barrier)
						this.pendingUserTerminalWritesAfterStopByActiveProcess.delete(activeAtWrite);
				})
				.catch((error) => logTuiFreezeWarning(String(error)));
		} else this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "new_task_input", data);
		// 信任确认、菜单选择与换行都不是接受证据；侧会话预览只随原生接受的正文推进。
		return cloneSummary(entry.summary);
	}

	private readCodexDraftStashBridgeForTask(taskId: string): CodexDraftStashEditorBridge | null {
		const entry = this.entries.get(taskId);
		if (entry?.summary.agentId !== "codex" || !entry.summary.runtimeSessionIncarnationId) return null;
		const workspaceId =
			(entry.restartRequest?.kind === "task" ? entry.restartRequest.request.workspaceId : null) ??
			entry.summary.codexNativeSessionControlEndpoint?.workspaceId ??
			this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId;
		return workspaceId
			? readCodexDraftStashEditorBridge({
					workspaceId,
					conversationSessionId: taskId,
					runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId,
				})
			: null;
	}

	private isCodexDraftStashBlockingProgrammaticDelivery(taskId: string): boolean {
		return (
			(this.entries.get(taskId)?.summary.agentId === "codex" &&
				this.taskIdsWithTerminalInputBoxStashAttemptInFlight.has(taskId)) ||
			this.isCodexDraftStashBlockingTerminalInput(taskId)
		);
	}

	private isCodexDraftStashBlockingTerminalInput(taskId: string): boolean {
		const bridge = this.readCodexDraftStashBridgeForTask(taskId);
		const reservation = bridge ? readCodexDraftEditorReservation(bridge) : null;
		if (reservation?.origin !== "stash") return false;
		const operationDirectoryPath = getCodexDraftStashOperationDirectory(
			bridge?.workspaceId ?? "",
			reservation.operation.operationId,
		);
		const finished = readCodexDraftStashJson(join(operationDirectoryPath, "editor-finished.json")) as {
			exitCode: number;
		} | null;
		return (
			this.taskIdsWithTerminalInputBoxStashAttemptInFlight.has(taskId) ||
			(finished !== null &&
				!existsSync(
					join(
						operationDirectoryPath,
						finished.exitCode === 0
							? "input-box-clear-confirmed.json"
							: "input-box-restored-after-editor-failure.json",
					),
				)) ||
			Date.now() <= reservation.operation.writeDeadlineAtMs + 3_000
		);
	}

	private retainTerminalInputDuringCodexDraftStash(taskId: string, data: Buffer): void {
		const bridge = this.readCodexDraftStashBridgeForTask(taskId);
		const reservation = bridge ? readCodexDraftEditorReservation(bridge) : null;
		if (!bridge || reservation?.origin !== "stash") throw new Error("无法确认输入暂存归属。");
		const path = join(
			getCodexDraftStashOperationDirectory(bridge.workspaceId, reservation.operation.operationId),
			"terminal-input-retained.bin",
		);
		const descriptor = openSync(path, "a", 0o600);
		try {
			appendFileSync(descriptor, data);
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
		this.codexDraftStashRecoveryTaskIds.add(taskId);
	}

	private requestCapturedCodexDraftPromptRecoveryOnce(operationDirectoryPath: string): void {
		const operation = readCodexDraftStashJson(join(operationDirectoryPath, "operation.json")) as {
			purpose?: string;
		} | null;
		if (operation?.purpose === "profile_adoption_capture") return;
		if (
			!this.codexCapturedDraftPromptRecoveryCoordinator ||
			!existsSync(join(operationDirectoryPath, "captured-draft.json")) ||
			existsSync(join(operationDirectoryPath, "prompt-saved.json")) ||
			existsSync(join(operationDirectoryPath, "captured-prompt-recovery-requested.json"))
		)
			return;
		writeCodexDraftStashJsonDurably(join(operationDirectoryPath, "captured-prompt-recovery-requested.json"), {
			requestedAtMs: Date.now(),
		});
		this.codexCapturedDraftPromptRecoveryCoordinator.recover();
	}

	private async resumeCodexDraftStashRetainedInput(taskId: string): Promise<void> {
		if (
			this.codexDraftStashRecoveryInFlightTaskIds.has(taskId) ||
			this.taskIdsWithTerminalInputBoxStashAttemptInFlight.has(taskId)
		)
			return;
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) return;
		this.codexDraftStashRecoveryInFlightTaskIds.add(taskId);
		try {
			const bridge = this.readCodexDraftStashBridgeForTask(taskId);
			if (!bridge) return;
			const operation = readCodexDraftStashJson(join(bridge.directoryPath, "most-recent-stash-operation.json")) as {
				operationId: string;
			} | null;
			if (!operation) return;
			this.codexDraftStashRecoveryTaskIds.add(taskId);
			const directoryPath = getCodexDraftStashOperationDirectory(bridge.workspaceId, operation.operationId);
			const finished = readCodexDraftStashJson(join(directoryPath, "editor-finished.json")) as {
				exitCode: number;
				finishedAtMs: number;
			} | null;
			const operationSpecification = readCodexDraftStashJson(join(directoryPath, "operation.json")) as {
				purpose?: string;
			} | null;
			const reservation = readCodexDraftEditorReservation(bridge);
			const profileCaptureAbandoned =
				operationSpecification?.purpose === "profile_adoption_capture" &&
				!(reservation?.origin === "stash" && reservation.operation.operationId === operation.operationId);
			if (!finished && !profileCaptureAbandoned) return;
			if (finished) {
				this.requestCapturedCodexDraftPromptRecoveryOnce(directoryPath);
			}
			if (finished?.exitCode === 0) {
				if (!existsSync(join(directoryPath, "input-box-clear-confirmed.json"))) {
					const snapshot = await entry.terminalStateMirror?.getScreenSnapshot({
						includeDimmedTextColumnRanges: true,
					});
					if (entry.active !== active || !snapshot || readCodexTerminalComposerOccupancy(snapshot) !== "empty")
						return;
					writeCodexDraftStashJsonDurably(join(directoryPath, "input-box-clear-confirmed.json"), {
						confirmedAtMs: Date.now(),
					});
					resetTerminalInputBoxOccupancyTrackerComposition(active.inputBoxOccupancyTracker);
					active.lastUncommittedInputTurnSequence = null;
				}
				releaseCodexDraftEditorReservation(bridge, operation.operationId);
			}
			if (finished?.exitCode !== 0 && finished) {
				if (!existsSync(join(directoryPath, "input-box-restored-after-editor-failure.json"))) {
					const snapshot = await entry.terminalStateMirror?.getScreenSnapshot();
					const editorStillOpen = snapshot?.lines.some((line) =>
						line.text.includes("Save and close external editor"),
					);
					const restored =
						entry.active === active &&
						Boolean(snapshot) &&
						(entry.summary.lastOutputAt ?? 0) >= finished.finishedAtMs &&
						Boolean(snapshot?.lines.some((line) => /^›(?: |$)/u.test(line.text))) &&
						!editorStillOpen;
					if (!restored) {
						if (!profileCaptureAbandoned || editorStillOpen) return;
					} else {
						writeCodexDraftStashJsonDurably(join(directoryPath, "input-box-restored-after-editor-failure.json"), {
							confirmedAtMs: Date.now(),
						});
					}
				}
				releaseCodexDraftEditorReservation(bridge, operation.operationId);
			}
			const replayStartedPath = join(directoryPath, "terminal-input-replay-may-have-started.bin");
			if (existsSync(replayStartedPath)) {
				this.emitSummary(
					updateSummary(entry, {
						warningMessage: `暂存期间的输入仍有待核对的回放，原文保留于 ${replayStartedPath}`,
					}),
				);
				return;
			}
			const retainedInputPath = join(directoryPath, "terminal-input-retained.bin");
			if (existsSync(retainedInputPath)) {
				// 先固定回放可能开始的边界；重启后不凭缺失回执重复写入用户按键。
				renameSync(retainedInputPath, replayStartedPath);
				const bytes = readFileSync(replayStartedPath);
				this.writeInput(taskId, bytes);
				await this.pendingUserTerminalWritesAfterStopByActiveProcess.get(active);
				if (entry.active !== active) return;
				renameSync(replayStartedPath, join(directoryPath, "terminal-input-replayed.bin"));
			}
			this.codexDraftStashRecoveryTaskIds.delete(taskId);
		} catch (error) {
			logTuiFreezeWarning(`Codex 暂存期间输入恢复待重验 taskId=${taskId} reason=${String(error)}`);
		} finally {
			this.codexDraftStashRecoveryInFlightTaskIds.delete(taskId);
		}
	}

	async stashCodexTaskTerminalInputBoxIntoPromptLibrary(
		request: StashTaskTerminalInputBoxIntoPromptLibraryRequest,
	): Promise<RuntimeTerminalInputBoxStashResponse | null> {
		const entry = this.entries.get(request.taskId);
		if (entry?.summary.agentId !== "codex") return null;
		const active = entry.active;
		const bridge = this.readCodexDraftStashBridgeForTask(request.taskId);
		const unavailable = (
			outcome: "codex_draft_stash_capability_not_ready" | "input_box_contains_unsupported_attachments",
			error: string,
		) => ({
			ok: false,
			outcome,
			stashedPromptId: null,
			stashedTextCharacterCount: 0,
			fidelity: null,
			error,
		});
		if (
			!active ||
			!bridge ||
			request.scope !== "task" ||
			request.initiatedBy !== "human_pressed_stash_key_in_terminal"
		)
			return unavailable(
				"codex_draft_stash_capability_not_ready",
				"当前 Codex 会话尚未具备草稿暂存能力；新建或正常重启后生效，原稿保留。",
			);
		const facets = resolveSessionFacets(entry.summary);
		if (
			(facets.userTurnKind && MODAL_USER_DECISION_TURN_KINDS.has(facets.userTurnKind)) ||
			active.submitConfirmTimer ||
			this.pendingUserTerminalWritesAfterStopByActiveProcess.has(active)
		)
			return unavailable(
				"codex_draft_stash_capability_not_ready",
				"当前会话正在处理待答或输入提交，请稍后暂存；原稿保留。",
			);
		const snapshot = await entry.terminalStateMirror?.getScreenSnapshot();
		if (!snapshot || !snapshot.lines.some((line) => /^›(?: |$)/u.test(line.text)))
			return unavailable("codex_draft_stash_capability_not_ready", "当前原生输入框尚未就绪，原稿保留。");
		if (snapshot.lines.some((line) => /\[Image #\d+\]/u.test(line.text)))
			return unavailable(
				"input_box_contains_unsupported_attachments",
				"当前草稿可能带有附件，尚不支持完整暂存；原稿保留。",
			);
		const operationId = request.operationId ?? randomUUID();
		let outputSequenceNumberWhenClearWasAuthorized = active.ptyOutputChunkArrivalSequenceNumber;
		const result = await runCodexDraftStashOperation({
			bridge,
			taskId: request.taskId,
			operationId,
			isCurrent: () => this.entries.get(request.taskId)?.active === active,
			onClearAuthorized: () => {
				outputSequenceNumberWhenClearWasAuthorized = active.ptyOutputChunkArrivalSequenceNumber;
			},
			triggerExport: () => {
				this.writeInput(request.taskId, Buffer.from([0x07]), operationId);
			},
			confirmInputBoxEmpty: async () => {
				if (
					this.entries.get(request.taskId)?.active !== active ||
					active.ptyOutputChunkArrivalSequenceNumber <= outputSequenceNumberWhenClearWasAuthorized
				)
					return false;
				const currentSnapshot = await entry.terminalStateMirror?.getScreenSnapshot({
					includeDimmedTextColumnRanges: true,
				});
				return currentSnapshot !== undefined && readCodexTerminalComposerOccupancy(currentSnapshot) === "empty";
			},
			confirmInputBoxRestoredAfterFailure: async () => {
				if (this.entries.get(request.taskId)?.active !== active) return true;
				const finished = readCodexDraftStashJson(
					join(getCodexDraftStashOperationDirectory(bridge.workspaceId, operationId), "editor-finished.json"),
				) as { finishedAtMs: number } | null;
				const currentSnapshot = await entry.terminalStateMirror?.getScreenSnapshot();
				return (
					finished !== null &&
					(entry.summary.lastOutputAt ?? 0) >= finished.finishedAtMs &&
					currentSnapshot !== undefined &&
					currentSnapshot.lines.some((line) => /^›(?: |$)/u.test(line.text)) &&
					!currentSnapshot.lines.some((line) => line.text.includes("Save and close external editor"))
				);
			},
		});
		if (this.entries.get(request.taskId)?.active === active && result.outcome === "stashed_into_prompt_library") {
			resetTerminalInputBoxOccupancyTrackerComposition(active.inputBoxOccupancyTracker);
			active.lastUncommittedInputTurnSequence = null;
		}
		this.codexDraftStashRecoveryTaskIds.add(request.taskId);
		if (result.outcome === "prompt_library_write_failed")
			this.requestCapturedCodexDraftPromptRecoveryOnce(
				getCodexDraftStashOperationDirectory(bridge.workspaceId, operationId),
			);
		return result;
	}

	getTaskHumanTerminalInputMutationSequenceNumber(taskId: string): number | null {
		const active = this.entries.get(taskId)?.active;
		return active ? (this.humanTerminalInputMutationSequenceNumbersByActiveProcess.get(active) ?? 0) : null;
	}

	// 原生动作前同步重验本代输入，不读屏、不清草稿、不刷新 summary；空值表示本代已无活体 tracker。
	getTaskTerminalInputSideMutationSnapshot(taskId: string) {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) return null;
		return {
			runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId ?? null,
			humanTerminalInputMutationSequenceNumber:
				this.humanTerminalInputMutationSequenceNumbersByActiveProcess.get(active) ?? 0,
			hasUncommittedInput: active.inputBoxOccupancyTracker.hasUncommittedInputFromInputSideByteTracking,
			inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition:
				active.inputBoxOccupancyTracker.inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition,
		};
	}

	// 「这个终端的输入框此刻被人类占着吗」——输入侧字节跟踪与读屏两路的保守并集。
	// 返回 null 表示「拿不到关于当前这条 PTY 会话的可信结论」：要么该任务此刻没有 active PTY 会话
	// （也就无框可争），要么读屏期间这条会话已经退出 / 被 refresh 换成了新 incarnation（见下方复查）。
	//
	// 两路各自的盲区互补，所以必须都要：输入侧看不见经 tmux / 原生终端直连同一 PTY 敲进去的字，
	// 也看不见 runtime 重启前敲下的内容；读屏看不出空框与占位提示的区别、且对未建模输入框语法的
	// agent 直接失效。调用方若要按场景取舍，读返回值里两路分开的结论字段，别只看合并后的布尔。
	async resolveTaskTerminalInputBoxOccupancy(taskId: string): Promise<TerminalInputBoxOccupancy | null> {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active || !active.inputBoxOccupancyTracker) {
			return null;
		}
		const boxGrammar = resolveTerminalInputBoxGrammar(entry.summary.agentId);
		const mirror = entry.terminalStateMirror;
		const readsDimmedComposer = entry.summary.agentId === "codex" || entry.summary.agentId === "antigravity";
		const screen =
			mirror && (boxGrammar || readsDimmedComposer)
				? await mirror.getScreenSnapshot({ includeDimmedTextColumnRanges: true })
				: null;
		const inputBoxReading = screen && boxGrammar ? readTerminalInputBox(screen, boxGrammar) : null;
		const claudeComposerForDelivery =
			entry.summary.agentId === "claude" ? readClaudeComposerForDelivery(screen, inputBoxReading) : undefined;
		const composerOccupancy =
			screen && entry.summary.agentId === "codex"
				? readCodexTerminalComposerOccupancy(screen)
				: screen && entry.summary.agentId === "antigravity"
					? readAntigravityTerminalComposerOccupancy(screen)
					: "unreadable";
		// 读屏要排进镜像的 operationQueue，这段 await 会跨越宏任务边界：期间 PTY 可能退出（exit handler
		// 把 entry.active 置 null）、或被用户 refresh 换成新 incarnation（startTaskSession 把 active 与
		// terminalStateMirror 一起换新）。所以在 await 前捕获 active，await 后复查它仍是当前这条命——
		// 否则既会解引用已被置空的 active，又会把**上一条会话**的读屏结论和新会话的输入侧账本拼成一个
		// 占用结论。换代即返回 null（无结论）而不是拿旧屏硬答，与程序化投递链路
		// （runTaskChatInputDeliveryAttempt）跨 await 复查 active 的写法一致。
		const currentActive = this.entries.get(taskId)?.active;
		if (!currentActive || currentActive !== active) {
			return null;
		}
		if (inputBoxReading !== null) {
			active.hasEverLocatedTerminalInputBoxOnScreen = true;
		}
		// 输入侧闩与读屏对账：闩咬住不放、而读屏连续多拍确证「框在屏上且是空的」时复位它。
		// 放在这里而不是争用判据里，是因为这是**唯一**一处同时拿得到读屏原始读数（定位到没有 / 框里
		// 是什么）与这条 PTY 的输入侧账本的地方；放下游就只剩合并后的布尔，分不出「读不到框」与
		// 「框是空的」，而这两者恰恰是对账最不能混的一对。见
		// reconcileInputSideOccupancyLatchAgainstConfirmedEmptyScreenReading 的注释。
		const humanIsAbsentFromThisTerminal =
			active.lastUserInputAt === null ||
			now() - active.lastUserInputAt >= HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS;
		// 删空后仍停留在终端前的人会让「不在场」在 5 分钟内都不成立，而投递等不了那么久。
		const claudeFrameProvesInputBoxIsEmpty =
			claudeComposerForDelivery !== undefined &&
			isClaudeFrameProofOfEmptyInputBox({
				trackerState: active.inputBoxOccupancyTracker,
				composer: claudeComposerForDelivery,
				outputChunkArrivalSequenceNumber: active.ptyOutputChunkArrivalSequenceNumber,
				nowEpochMs: now(),
			});
		if (
			reconcileInputSideOccupancyLatchAgainstConfirmedEmptyScreenReading(active.inputBoxOccupancyTracker, {
				screenReadingLocatedInputBox: inputBoxReading !== null || composerOccupancy !== "unreadable",
				// 判据是**一个字符都没有**，不是 trim 之后为空。读屏侧已经剥掉行尾空白、并丢掉尾部空逻辑行，
				// 所以再 trim 一次等于把「用户只敲了空格 / 只按了几下 Shift+Enter」也认成空框——而那两种
				// 情况下输入侧闩是对的（框里确实有他未提交的组合），复位之后程序化投递会把 paste 接在
				// 那段空白后面一并提交掉。真正空的框读回来就是空串（terminal-input-box-reader 的
				// 「空框读成空文本」用例钉着这一点，真机探针也复核过 textLength=0）。
				screenReadingSaysInputBoxIsEmpty:
					claudeFrameProvesInputBoxIsEmpty ||
					claudeComposerForDelivery === "empty" ||
					composerOccupancy === "empty",
				screenReadingReflectsLatestHumanInput: humanIsAbsentFromThisTerminal || claudeFrameProvesInputBoxIsEmpty,
				screenReadingDistinguishesWhitespaceFromEmpty: readsDimmedComposer || claudeFrameProvesInputBoxIsEmpty,
			})
		) {
			active.lastUncommittedInputTurnSequence = null;
			// 这条日志是这次自愈的唯一痕迹，必须留：它同时说明「之前那些争用判定是闩死造成的」。
			logTuiFreezeWarning(
				`[tui-freeze] terminal-input-box-occupancy-latch-reconciled taskId=${taskId} ` +
					`agentId=${entry.summary.agentId} reason=screen_reading_confirmed_empty_input_box`,
			);
		}
		const occupancy = resolveTerminalInputBoxOccupancy({
			trackerState: active.inputBoxOccupancyTracker,
			inputBoxReading,
		});
		if (!readsDimmedComposer) {
			return {
				...occupancy,
				claudeComposerForDelivery,
				screenReadingHasNonDimmedContent:
					screen && inputBoxReading && boxGrammar
						? hasNonDimmedTerminalInputBoxContent(screen, inputBoxReading, boxGrammar)
						: null,
			};
		}
		const screenReadingSaysNonEmpty = composerOccupancy === "unreadable" ? null : composerOccupancy === "nonempty";
		return {
			...occupancy,
			screenReadingSaysNonEmpty,
			screenReadingHasNonDimmedContent: screenReadingSaysNonEmpty,
			hasUncommittedInput: occupancy.inputSideByteTrackingSaysNonEmpty || screenReadingSaysNonEmpty === true,
		};
	}

	// 等终端字节短暂静默，好让最后几次 TUI 重绘落进镜像再读框。等不到就返回，调用方照常读——
	// 沉降是提高保真度的尽力而为，不是暂存的前置条件。
	//
	// 判据是两条静默的**合取**，缺一不可：
	//   - 输出侧（summary.lastOutputAt）：距最近一次 PTY 输出已过沉降窗 ⇒ 上一轮重绘已经画完并进了镜像。
	//   - 输入侧（active.lastUserInputAt，由 writeInput 维护，只记人类手敲）：距最近一次人类击键也已过
	//     沉降窗 ⇒ 那几个字符的回显要么已经回来（回来时会推进 lastOutputAt，于是被上一条接手继续等），
	//     要么至少已给它一个沉降窗的时间。
	// 只看输出侧不成立（这正是本条判据曾经的形态）：evaluateAgentOutputQuiet 对 lastOutputAt 为 null
	// （会话尚未产出过）或已陈旧（上一次重绘发生在 500ms 前、而刚敲下那几个字符的回显还在路上）**都**
	// 直接返回 true，循环立即退出，读到的是缺了最后几个字符的框——库里存进截断文本，随后转发的
	// Ctrl+S 又把完整输入清掉。普通击键走 IO WebSocket、暂存走 HTTP tRPC，两条通道之间无序，这个
	// 窗口是真实存在的，不是理论推演。
	// lastUserInputAt 为 null（本会话还没有人手敲过）不构成阻塞：那种情形下不存在「在路上的回显」。
	//
	// 残留窗口（**没有**被这条判据关掉，别当成已解决）：
	//   - 读框发生在某个时刻，此后到 Ctrl+S 字节被转发之间用户仍可能继续敲字；
	//   - 击键字节本身还没到达服务端（writeInput 尚未被调用，lastUserInputAt 还是旧值）时，本判据同样
	//     拦不住——跨通道无序无法靠单侧时间戳彻底消除。
	// 两者的代价都是「那几个字符没进库」，而不是「丢失」：转发的 Ctrl+S 交给 agent 自己清框，agent 的
	// 原生 stash 会把框里当时的全部内容接住，用户始终能拿回来。
	private async waitForTerminalMirrorToSettleBeforeInputBoxRead(taskId: string): Promise<void> {
		const waitStartedAtMs = now();
		while (now() - waitStartedAtMs < TERMINAL_INPUT_BOX_STASH_MIRROR_SETTLE_MAX_WAIT_MS) {
			const entry = this.entries.get(taskId);
			if (!entry?.active) {
				return;
			}
			const nowMs = now();
			const terminalOutputHasBeenQuietForSettleWindow = evaluateAgentOutputQuiet(
				entry.summary.lastOutputAt ?? null,
				nowMs,
				TERMINAL_INPUT_BOX_STASH_MIRROR_SETTLE_QUIET_MS,
			);
			// 与 isAgentOutputWithinActiveWindow 的边界语义保持一致：恰好等于窗口视为「已静默」。
			const humanKeystrokesHaveBeenQuietForSettleWindow =
				entry.active.lastUserInputAt === null ||
				nowMs - entry.active.lastUserInputAt >= TERMINAL_INPUT_BOX_STASH_MIRROR_SETTLE_QUIET_MS;
			if (terminalOutputHasBeenQuietForSettleWindow && humanKeystrokesHaveBeenQuietForSettleWindow) {
				return;
			}
			await new Promise<void>((resolve) => setTimeout(resolve, TERMINAL_INPUT_BOX_STASH_MIRROR_SETTLE_POLL_MS));
		}
	}

	// Ctrl+S 暂存链路的第一步：把框里那段未提交的正文取出来（含把折叠占位符换回粘贴原文）。
	// **只读**，绝不动框——清框要等写库成功之后才由 forwardStashKeyToClearTaskTerminalInputBox 做。
	// 这个顺序保证任何一步失败时「库里没有 ⇒ 框里还在」，用户的字始终看得见。
	// 返回 null 表示该任务此刻没有可信的 PTY 会话（没有 active，或读取期间换了 incarnation）。
	async captureTaskTerminalInputBoxContentForPromptLibraryStash(
		taskId: string,
	): Promise<TaskTerminalInputBoxStashCapture | null> {
		if (!this.entries.get(taskId)?.active) {
			return null;
		}
		await this.waitForTerminalMirrorToSettleBeforeInputBoxRead(taskId);
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) {
			return null;
		}
		const boxGrammar = resolveTerminalInputBoxGrammar(entry.summary.agentId);
		const mirror = entry.terminalStateMirror;
		const inputBoxReading =
			mirror && boxGrammar ? readTerminalInputBox(await mirror.getScreenSnapshot(), boxGrammar) : null;
		// 与 resolveTaskTerminalInputBoxOccupancy 同一条理由：上面两处 await 都跨宏任务边界，期间 PTY 可能
		// 退出、或被 refresh 换成新 incarnation。换代即返回 null，绝不把上一条会话读到的正文写进库、
		// 再把清框字节发给新会话——那会同时污染库和清掉新会话里别的东西。
		const currentActive = this.entries.get(taskId)?.active;
		if (!currentActive || currentActive !== active) {
			return null;
		}
		if (inputBoxReading !== null) {
			active.hasEverLocatedTerminalInputBoxOnScreen = true;
		}
		const occupancy = resolveTerminalInputBoxOccupancy({
			trackerState: active.inputBoxOccupancyTracker,
			inputBoxReading,
		});
		const backfill = backfillFoldedPastePlaceholdersFromPasteLedger({
			inputBoxText: inputBoxReading?.text ?? "",
			pasteLedger: active.inputBoxOccupancyTracker.pasteLedger,
		});
		const fidelity: TerminalInputBoxStashFidelity = {
			softWrapJoinCount: inputBoxReading?.softWrapJoinCount ?? 0,
			foldedPastePlaceholderCount: backfill.foldedPastePlaceholderCount,
			backfilledPlaceholderCount: backfill.backfilledPlaceholderCount,
			placeholdersLeftUnbackfilledBecausePayloadWasDropped:
				backfill.placeholdersLeftUnbackfilledBecausePayloadWasDropped,
			placeholdersLeftUnbackfilledBecauseNoLedgerEntryMatched:
				backfill.placeholdersLeftUnbackfilledBecauseNoLedgerEntryMatched,
			placeholdersLeftUnbackfilledBecausePlaceholderSelfConsistencyCheckFailed:
				backfill.placeholdersLeftUnbackfilledBecausePlaceholderSelfConsistencyCheckFailed,
			unrecoverablePasteCount: occupancy.unrecoverablePasteCount,
		};
		// 判空以**输入侧字节跟踪**为准，读屏只提供正文——这正是两个模块分工的定义（见
		// terminal-input-box-reader.ts 文件头 3）。屏上有字、输入侧却一个字节都没见过，最常见的解释是
		// Claude 在空框里渲染了占位提示（`Try "..."`，7 次探针里出现过 1 次），把那段 UI 文案当成用户资产
		// 存进库是纯污染。代价是输入侧的两处盲区（经 tmux / 原生终端直连同一 PTY 敲入、runtime 重启前
		// 敲下的内容）在这里也存不进库；但 Ctrl+S 字节照常转发，agent 的原生暂存仍然接得住，没有内容丢失。
		if (!occupancy.inputSideByteTrackingSaysNonEmpty) {
			return {
				status:
					backfill.text.trim().length > 0
						? "screen_text_not_corroborated_by_keystroke_tracking"
						: "input_box_empty",
				text: "",
				fidelity,
				terminalSessionIncarnationToken: active.terminalSessionIncarnationToken,
			};
		}
		if (backfill.text.trim().length === 0) {
			// 输入侧确知有内容，读屏却拿不到正文。报「读不到」而不是「空」——两者是不同的事实，
			// 把前者说成后者就是 2026-08-08 那类反向撒谎的同一种形态。
			return {
				status: "input_box_content_unreadable",
				text: "",
				fidelity,
				terminalSessionIncarnationToken: active.terminalSessionIncarnationToken,
			};
		}
		return {
			status: "captured_stashable_text",
			text: backfill.text,
			fidelity,
			terminalSessionIncarnationToken: active.terminalSessionIncarnationToken,
		};
	}

	// Ctrl+S 暂存的 per-task 独占闸门。
	//
	// 为什么落在 manager 而不是 runtime-api：manager 是 per-workspace 且长驻的，runtime-api 的 handler
	// 是每次请求新建的无状态闭包——把在途集合放进后者，作用域一散就没了，也拦不住两个浏览器标签页
	// 各发一份请求。放这里才是同一进程里唯一那份真相。
	//
	// 拦的是这条竞态：取文只读、不动框，写库又要跨文件锁与落盘（数十毫秒）。同一 taskId 上连按
	// Ctrl+S、或多标签页同时触发，两次取文会读到**同一份**正文，各自以不同 promptId 入库（库里凭空
	// 多出一条重复），然后各清一次框。
	//
	// 刻意**不**排队等前一次做完：排队的第二次醒来时框已被第一次清空，它只能报「框是空的」——用户按
	// 了两次却只有一次回执解释得通。当场如实回一句「已有一次暂存在进行中」，比一个语义已经错位的
	// 成功/空框回执诚实。代价是第二次按键不转发 Ctrl+S（agent 的原生 stash 这一次不参与），但框里的
	// 内容一个字都没少，用户可以再按。
	private readonly taskIdsWithTerminalInputBoxStashAttemptInFlight = new Set<string>();

	// 争用抢占的授权前提闩：只在 holdOrPreemptContendedTerminalInputBox 调用注入的抢占执行者期间武装，
	// 键为 taskId，值是**授权那一刻**的全部前提（见 TaskTerminalInputBoxPreemptionAuthorizationPremises）。
	//
	// 为什么值是 Set 而不是单份记录：武装发生在 per-task 独占闸门
	// （runTaskTerminalInputBoxStashAttemptExclusivelyPerTask）**之外**——闸门在抢占执行者内部才关上，
	// 而武装必须在把控制权交给执行者之前完成。于是同一 task 上完全可以有两条抢占同时挂着前提：先来的 A
	// 正拿着闸门做写库，更晚的投递 B 走到抢占点、武装、被闸门当场拒掉。旧实现用 `Map<taskId, 单份记录>`
	// + 「身份判等后再删」，在这个交错下会：B 的 set 静默盖掉 A 的记录，B 被拒后判等成立又把它删掉，
	// 于是 A 的清框回到「无闩」——也就是下面兑现点的默认放行分支，等同于「人手按了 Ctrl+S」，
	// 人已经回到终端在打字也照清不误。Set + 各撤各的，才让「谁武装的谁负责」这句话在重叠时仍然成立。
	//
	// 为什么需要它：抢占许可是在进入抢占**之前**读一次 lastUserInputAt 得出的（人已 5 分钟没敲过），
	// 而从那一刻到 Ctrl+S 真正被转发之间隔着一整条链路——per-task 独占闸门、读框沉降（最长
	// TERMINAL_INPUT_BOX_STASH_MIRROR_SETTLE_MAX_WAIT_MS=750ms）、镜像快照排队、prompt library 的
	// 跨进程文件锁与落盘（数十至数百毫秒）。这段窗口里人完全可能回到终端开始打字，而抢占执行者返回时
	// 框**已经被清掉了**：manager 在 await 之后只复查 active 身份与投递代际，救不回来。所以「人是否
	// 仍不在场」的复查必须下沉到链路上最后一个由 manager 说了算的点，也就是清框本身。
	//
	// 为什么挂在 manager 而不是 ActiveProcessState：闩必须能在「武装时的 active 已经被换掉」之后仍然
	// 判定得出「那次授权属于上一条命」——存进 active 就随 refresh 一起没了，正好在最需要它的换代情形下
	// 失效。manager 是 per-workspace 长驻的同一份真相，与 taskIdsWithTerminalInputBoxStashAttemptInFlight
	// 同理（见其注释）。
	//
	// 沉降判据（waitForTerminalMirrorToSettleBeforeInputBoxRead 里的击键静默合取）**不能**替代本闩：
	// 那条判据最多把读框推迟 750ms，等满就照读照清；且它只覆盖到读框那一刻，读框之后的写库与转发全程
	// 无人看守。
	private readonly taskTerminalInputBoxPreemptionHumanAbsencePremises = new Map<
		string,
		Set<TaskTerminalInputBoxPreemptionAuthorizationPremises>
	>();

	private armTaskTerminalInputBoxPreemptionAuthorizationPremises(
		taskId: string,
		premises: TaskTerminalInputBoxPreemptionAuthorizationPremises,
	): void {
		const premisesAlreadyArmedForThisTask = this.taskTerminalInputBoxPreemptionHumanAbsencePremises.get(taskId);
		if (premisesAlreadyArmedForThisTask) {
			premisesAlreadyArmedForThisTask.add(premises);
			return;
		}
		this.taskTerminalInputBoxPreemptionHumanAbsencePremises.set(taskId, new Set([premises]));
	}

	private disarmTaskTerminalInputBoxPreemptionAuthorizationPremises(
		taskId: string,
		premises: TaskTerminalInputBoxPreemptionAuthorizationPremises,
	): void {
		const premisesArmedForThisTask = this.taskTerminalInputBoxPreemptionHumanAbsencePremises.get(taskId);
		if (!premisesArmedForThisTask) {
			return;
		}
		premisesArmedForThisTask.delete(premises);
		// 空 Set 要连键一起删：兑现点用「这个 task 有没有挂着前提」区分 W1 抢占与 W2 手按 Ctrl+S，
		// 留一个空壳会把此后每一次手按 Ctrl+S 都错判成机器抢占（虽然空集合的全称判定恒真、目前放行，
		// 但那是靠巧合成立的，不该留给下一个人）。
		if (premisesArmedForThisTask.size === 0) {
			this.taskTerminalInputBoxPreemptionHumanAbsencePremises.delete(taskId);
		}
	}

	// 一次抢占授权在兑现那一刻是否仍然成立。三项全中才算成立，任一被推翻即不许清框。
	private taskTerminalInputBoxPreemptionAuthorizationPremisesStillHold(
		premises: TaskTerminalInputBoxPreemptionAuthorizationPremises,
		active: ActiveProcessState,
	): boolean {
		// 换代：这次授权属于上一条 PTY 命。通常在兑现点的 incarnation 令牌复查处就被挡下，但那道复查用的是
		// **取文那一刻**的令牌——若换代发生在武装之后、取文之前，令牌是新的、对得上，闩却是旧的。
		// 这一格补的就是那个错位：授权不是给这条 active 的，一律不兑现。
		if (premises.activeWhenPreemptionWasAuthorized !== active) {
			return false;
		}
		// 人在抢占在途期间回到了这个终端敲字（lastUserInputAt 只由 writeInput 推进，程序化投递直写
		// session.write 不会污染它，所以推进过就一定是人）。
		if (active.lastUserInputAt !== premises.lastUserInputAtWhenPreemptionWasAuthorized) {
			return false;
		}
		// 授权这次抢占的那条投递已被取消或被更晚的投递取代：这个框腾出来也没人写了。
		if (
			active.taskChatInputDeliveryGeneration !== premises.taskChatInputDeliveryGenerationWhenPreemptionWasAuthorized
		) {
			return false;
		}
		return true;
	}

	async runTaskTerminalInputBoxStashAttemptExclusivelyPerTask<AttemptResult>(
		taskId: string,
		runAttempt: () => Promise<AttemptResult>,
		buildResultWhenAnotherAttemptIsAlreadyInFlight: () => AttemptResult,
	): Promise<AttemptResult> {
		if (this.taskIdsWithTerminalInputBoxStashAttemptInFlight.has(taskId)) {
			return buildResultWhenAnotherAttemptIsAlreadyInFlight();
		}
		this.taskIdsWithTerminalInputBoxStashAttemptInFlight.add(taskId);
		try {
			return await runAttempt();
		} finally {
			// finally 而不是成功路径末尾：闸门泄漏一次，这个 task 此后再也暂存不了任何东西。
			this.taskIdsWithTerminalInputBoxStashAttemptInFlight.delete(taskId);
			void this.resumeCodexDraftStashRetainedInput(taskId);
		}
	}

	// Ctrl+S 暂存链路的最后一步：把 Ctrl+S 字节转发给 agent，由它自己清框。
	//
	// 为什么是转发而不是我们自己发 Ctrl+C 清框：实测 Ctrl+U 只杀行、清不掉整框，Ctrl+C 才能清，而
	// Ctrl+C 在 agent 正生成回合时会打断回合。转发还顺带消解了「覆盖 Ctrl+S」与「另起一个快捷键」的
	// 取舍——agent 侧仍留一份原生 stash 作兜底，一个键做两件事，用户什么都没失去。
	//
	// 走 session.write 直写 PTY（不过 writeInput）：这不是人类击键，不该记 lastUserInputAt、更不该进
	// 粘贴账本。代价是跟踪器看不见这个字节，所以必须在这里显式把当前组合归零。
	//
	// expectedTerminalSessionIncarnationToken 必传，取自本次取文返回的 capture。取文只在自己内部复查过
	// incarnation，而**取文返回之后**调用方还要跨过写库（文件锁 + 落盘，数十毫秒）；这段时间里用户
	// refresh 终端就会整体换掉 entry.active，只按 taskId 重查会把清框字节打到新 PTY 上，清掉一段与本次
	// 暂存毫无关系的输入。令牌对不上一律返回 false，绝不「反正有个 active 就照打」。
	//
	// 返回值是这条链路的最后一个事实来源，调用方**不许吞**：false = 框没被清，回执必须如实反映
	// 「已入库但框还在」，不能继续报纯成功。
	//
	// 这里同时是抢占授权前提闩的兑现点（见 taskTerminalInputBoxPreemptionHumanAbsencePremises）。
	// 守卫**只在这个 task 此刻挂着抢占授权时生效**：W2 用户自己按下 Ctrl+S 那条路径从不武装闩，于是恒定
	// 放行——那条路径上人当然在场（他刚按了这个键），若按「人在场就不清」一刀切，等于把这个快捷键整个废掉。
	// 所以判据不是「人在不在」，而是「本次清框所依据的授权前提是不是已经被推翻」。
	//
	// 已知残留：本方法的签名里没有「这次清框属于哪条抢占 / 哪个投递代际」的身份，身份只能由 manager 从
	// 闩反推。签名归 W1 抢占与 W2 手按 Ctrl+S 共用，加必填参数要改到 src/trpc/runtime-api.ts 的两个调用
	// 点，故本轮维持现签名。可观察后果只有一种：W2 的转发恰好落在某条 W1 抢占「已武装、尚未撤闩」的窗口
	// 里（抢占武装后被 per-task 独占闸门当场拒掉的那一两个微任务）时，会跟着 W1 的前提一起被判——那一刻
	// 若前提已被推翻，用户这次 Ctrl+S 会拿到「已入库但框没清」。窗口是微任务量级、且退化方向安全（框里
	// 内容一个字不少、用户可再按一次）。
	forwardStashKeyToClearTaskTerminalInputBox(
		taskId: string,
		expectedTerminalSessionIncarnationToken: string,
	): boolean {
		const entry = this.entries.get(taskId);
		// Codex 没有 Claude 的原生 stash；导出与清框必须走本代编辑器桥接。
		if (entry?.summary.agentId === "codex") return false;
		if (!entry?.active) {
			return false;
		}
		if (entry.active.terminalSessionIncarnationToken !== expectedTerminalSessionIncarnationToken) {
			return false;
		}
		const activeThisClearWouldRideOn = entry.active;
		const premisesThisClearWouldRideOn = this.taskTerminalInputBoxPreemptionHumanAbsencePremises.get(taskId) ?? null;
		if (
			premisesThisClearWouldRideOn !== null &&
			![...premisesThisClearWouldRideOn].every((premises) =>
				this.taskTerminalInputBoxPreemptionAuthorizationPremisesStillHold(premises, activeThisClearWouldRideOn),
			)
		) {
			// 授权这次抢占的前提已经不成立（人回来打字 / 换代 / 投递被取消或被取代），不清框。
			//
			// 为什么是「所有挂着的前提都要成立」而不是挑一份：转发调用里没有任何「这次清框属于哪条抢占」
			// 的身份（forwardStashKeyToClearTaskTerminalInputBox 的签名归 W2 那条路径共用，加必填参数会
			// 改到 src/trpc/runtime-api.ts 的调用点），manager 只能从「此刻这个 task 上还挂着谁的授权」
			// 反推。全称判定是这里唯一守得住的读法：真正在兑现的那条抢占一定在集合里，只要它已失效就必被
			// 拦下；集合里另有一条尚未失效的抢占也不会把它放行。代价是「另一条抢占已失效、正在兑现的这条
			// 还有效」时也一并拒清——那是保守方向的误拒，框里内容一个字不少，可接受。
			//
			// 此刻正文**已经**进了 Prompt Library（写库在前、清框在后，这个次序本身是为「库里没有 ⇒ 框里
			// 还在」的安全性设的，不能倒过来）。于是留下的残留是：库里多一条与框里内容重复的条目，用户看得见、
			// 可删。用这条重复换掉「人正打字时框被清」，方向明确——本轮的核心不变量是「人在场时机器绝不动框」。
			// 调用方拿到 false ⇒ 回执落在既有的 stashed_into_prompt_library_but_input_box_not_cleared，
			// 抢占执行者据此返回 false，投递退回挂起等人处理。
			//
			// 这个窗口**没有被关死**，剩下的残留有多大：
			//   - 击键字节还在路上（人已经在敲，但 writeInput 尚未在服务端执行，lastUserInputAt 还是旧值）时，
			//     本守卫与沉降判据一样看不见——普通击键走 IO WebSocket、抢占走 HTTP tRPC，两条通道之间无序，
			//     单侧时间戳无法彻底消除这个错位；
			//   - 经 tmux / 原生终端直连同一条 PTY 敲入的字节根本不过 writeInput，输入侧账本全程是盲的；
			//   - 人恰好在清框字节写出去之后的下一毫秒才回来打字：那已经不在任何守卫能覆盖的范围内。
			// 三者的代价都是「那半句被 agent 自己的原生 stash 接住 / 已在库里」，不是丢失；剩余窗口从
			// 「整条抢占链路（可达数百毫秒至 1s+）」收窄到「转发那一刻的单次同步判定」。
			//
			// 代际这一格另有一条残留：被更晚的投递取代时这次清框被拒，那条更晚的投递下一拍重探仍会看见
			// 非空的框，于是**再**抢占一次、库里再多一条同样内容的条目。宁可留下这条可见可删的重复，
			// 也不能凭一条已经作废的投递去清框——它的抢占许可是按当时的争用策略与人类在场读数批的，
			// 取代它的那条投递必须自己重新过一遍那两道判定。
			return false;
		}
		if (!this.writeAdmittedTaskTerminalBytes(taskId, entry.active, "new_task_input", TERMINAL_STASH_KEY_SEQUENCE))
			return false;
		resetTerminalInputBoxOccupancyTrackerComposition(entry.active.inputBoxOccupancyTracker);
		entry.active.lastUncommittedInputTurnSequence = null;
		return true;
	}

	resize(taskId: string, cols: number, rows: number, pixelWidth?: number, pixelHeight?: number): boolean {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return false;
		}
		const safeCols = Math.max(1, Math.floor(cols));
		const safeRows = Math.max(1, Math.floor(rows));
		const safePixelWidth = Number.isFinite(pixelWidth ?? Number.NaN) ? Math.floor(pixelWidth as number) : undefined;
		const safePixelHeight = Number.isFinite(pixelHeight ?? Number.NaN)
			? Math.floor(pixelHeight as number)
			: undefined;
		const normalizedPixelWidth = safePixelWidth !== undefined && safePixelWidth > 0 ? safePixelWidth : undefined;
		const normalizedPixelHeight = safePixelHeight !== undefined && safePixelHeight > 0 ? safePixelHeight : undefined;
		entry.active.session.resize(safeCols, safeRows, normalizedPixelWidth, normalizedPixelHeight);
		entry.terminalStateMirror?.resize(safeCols, safeRows);
		entry.active.cols = safeCols;
		entry.active.rows = safeRows;
		return true;
	}

	pauseOutput(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return false;
		}
		entry.active.session.pause();
		return true;
	}

	resumeOutput(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return false;
		}
		entry.active.session.resume();
		return true;
	}

	setCodexReviewMisclassificationPersistenceHandler(
		handler: CodexReviewMisclassificationPersistenceHandler | null,
	): void {
		this.codexReviewMisclassificationPersistenceHandler = handler;
	}

	async reconcileCodexReviewMisclassificationWithNativeAgentTurnExecution(
		taskId: string,
		summaryBeforeRead: RuntimeTaskSessionSummary,
		observation: CodexNativeAgentTurnExecutionObservation,
	): Promise<RuntimeTaskSessionSummary | null> {
		const applyCorrectionAfterPersistence = () =>
			this.applyCodexReviewMisclassificationCorrection(taskId, summaryBeforeRead, observation);
		const entry = this.entries.get(taskId);
		if (
			entry?.active &&
			(entry.summary.parkedMainAgentTurnCompletion ||
				entry.summary.codexNativeTurnVerificationPending?.reason === "native_failure_reason_unavailable") &&
			(observation.executionStatus === "running" || observation.executionStatus === "waiting_for_user") &&
			isCurrentCodexNativeAgentTurnExecutionObservation(summaryBeforeRead, entry.summary, observation)
		) {
			this.emitSummary(
				updateSummary(entry, {
					parkedMainAgentTurnCompletion: null,
					codexNativeTurnVerificationPending: null,
				}),
			);
		}
		if (
			entry?.active &&
			isCurrentCodexNativeAgentTurnExecutionObservation(summaryBeforeRead, entry.summary, observation) &&
			canCorrectCodexReviewMisclassificationForSameNativeTurn(entry.summary, observation) &&
			this.codexReviewMisclassificationPersistenceHandler
		)
			return this.codexReviewMisclassificationPersistenceHandler(
				summaryBeforeRead,
				observation,
				applyCorrectionAfterPersistence,
			);
		return applyCorrectionAfterPersistence();
	}

	recordCodexNativeTurnVerificationPending(
		summaryBeforeRead: RuntimeTaskSessionSummary,
		nextCheckAtMs: number | null,
		reason: NonNullable<
			RuntimeTaskSessionSummary["codexNativeTurnVerificationPending"]
		>["reason"] = "native_execution_unavailable",
	): void {
		const entry = this.entries.get(summaryBeforeRead.taskId);
		if (
			!entry?.active ||
			buildCodexNativeAgentTurnExecutionSemanticGuard(entry.summary) !==
				buildCodexNativeAgentTurnExecutionSemanticGuard(summaryBeforeRead)
		)
			return;
		const previous = entry.summary.codexNativeTurnVerificationPending;
		const incarnationId = entry.summary.runtimeSessionIncarnationId;
		const turnSequence = entry.summary.agentResponseGenerationTurnSequence ?? 0;
		if (!incarnationId) return;
		if (nextCheckAtMs === null) {
			if (previous?.reason === reason)
				this.emitSummary(updateSummary(entry, { codexNativeTurnVerificationPending: null }));
			return;
		}
		const sameTurn =
			previous?.runtimeSessionIncarnationId === incarnationId &&
			previous.turnSequence === turnSequence &&
			previous.firstObservedAtMs >= (entry.summary.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? 0);
		if (sameTurn && previous.reason === reason && previous.nextCheckAtMs > now()) return;
		this.emitSummary(
			updateSummary(entry, {
				codexNativeTurnVerificationPending: {
					reason,
					runtimeSessionIncarnationId: incarnationId,
					turnSequence,
					firstObservedAtMs: sameTurn && previous.reason === reason ? previous.firstObservedAtMs : now(),
					nextCheckAtMs,
				},
			}),
		);
	}

	recordOwnedParkedMainAgentTurnCompletion(summaryBeforeRead: RuntimeTaskSessionSummary, observedAtMs: number): void {
		const entry = this.entries.get(summaryBeforeRead.taskId);
		const incarnationId = summaryBeforeRead.runtimeSessionIncarnationId;
		const turnSequence = summaryBeforeRead.agentResponseGenerationTurnSequence ?? 0;
		if (
			!entry?.active ||
			!incarnationId ||
			!entry.summary.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds?.length ||
			buildCodexNativeAgentTurnExecutionSemanticGuard(summaryBeforeRead) !==
				buildCodexNativeAgentTurnExecutionSemanticGuard(entry.summary) ||
			observedAtMs <
				Math.max(
					entry.summary.startedAt ?? 0,
					entry.summary.agentResponseGenerationTurnStarted?.startedAt ?? 0,
					entry.summary.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? 0,
				)
		)
			return;
		const previous = entry.summary.parkedMainAgentTurnCompletion;
		if (
			previous?.runtimeSessionIncarnationId === incarnationId &&
			previous.turnSequence === turnSequence &&
			previous.observedAtMs >= (entry.summary.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? 0)
		)
			return;
		this.emitSummary(
			updateSummary(entry, {
				parkedMainAgentTurnCompletion: { runtimeSessionIncarnationId: incarnationId, turnSequence, observedAtMs },
			}),
		);
	}

	async reconcileCodexNativeTurnTerminalOutcome(
		taskId: string,
		summaryBeforeRead: RuntimeTaskSessionSummary,
		observation: CodexNativeAgentTurnExecutionObservation,
	): Promise<void> {
		const entry = this.entries.get(taskId);
		if (
			!entry?.active ||
			this.terminalProcessesWithStopRequested.has(entry.active) ||
			!isCurrentCodexNativeAgentTurnExecutionObservation(summaryBeforeRead, entry.summary, observation) ||
			!isCodexNativeTerminalOutcomeForCurrentTurn(entry.summary, observation) ||
			entry.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover ||
			this.hasPendingProgrammaticTaskChatInputDelivery(taskId)
		)
			return;
		const facets = resolveSessionFacets(entry.summary);
		if (facets.liveness !== "live" && facets.liveness !== "retrying") return;
		const hasBackgroundWait = isParkedAwaitingDispatchedBackgroundWork(entry.summary);
		if (hasBackgroundWait && observation.nativeTurnStatus !== "failed") {
			if (observation.nativeTurnStatus === "completed" || observation.nativeTurnStatus === "interrupted")
				this.recordOwnedParkedMainAgentTurnCompletion(
					summaryBeforeRead,
					observation.nativeTurnFinishedAtMs ?? observation.observedAtMs,
				);
			return;
		}
		if (entry.suppressAutoRestartOnExit && !hasBackgroundWait) return;
		const coordinator = this.automaticFailureContinuationCoordinators.get(taskId);
		const episode = coordinator?.snapshot();
		if (observation.nativeTurnStatus === "completed") {
			// 已发送的恢复请求仍须按其投递身份核对接受。
			if (
				episode &&
				isAutomaticAgentFailureContinuationActive(episode) &&
				!episode.activeDeliveryId &&
				observation.nativeTurnId === episode.faultNativeTurnId
			)
				coordinator?.finishRecovered("native_turn_completed");
			else if (
				!isAutomaticAgentFailureContinuationActive(episode) &&
				facets.turnOwner === "agent" &&
				observation.source === "persisted_codex_turn_completion" &&
				observation.nativeTurnFinishedAtMs !== undefined
			)
				this.transitionToReview(taskId, "idle_stall", undefined, {
					domainEventObservedAtEpochMs: observation.nativeTurnFinishedAtMs,
				});
			return;
		}
		if (observation.nativeTurnStatus === "interrupted") {
			// Codex 原生回合被中断（Esc / 外部中止）：非 park 活跃回合标记为工作中途被打断（user/live/interrupted），
			// 绝不静默留给 5 分钟后的 idle_stall 误翻成正常待审 Review。
			if (
				!hasBackgroundWait &&
				!isAutomaticAgentFailureContinuationActive(episode) &&
				facets.turnOwner === "agent"
			) {
				this.endActiveOutputReactionEpisode(entry, taskId);
				clearOutputReactionTimer(entry.active);
				this.applyConnectionRetryState(taskId, null);
				const summary = this.applySessionEvent(
					entry,
					{ type: "hook.to_review", reviewReason: "interrupted" },
					observation.nativeTurnFinishedAtMs !== undefined
						? { domainEventObservedAtEpochMs: observation.nativeTurnFinishedAtMs }
						: undefined,
				);
				for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(summary));
				this.emitSummary(summary);
			}
			return;
		}
		if (
			observation.nativeTurnStatus !== "failed" ||
			(facets.turnOwner !== "agent" &&
				!isCodexReviewMisclassificationNativeReconciliationCandidate(entry.summary)) ||
			this.automaticFailureContinuationPendingInspection.has(taskId)
		)
			return;
		if (
			episode &&
			isAutomaticAgentFailureContinuationActive(episode) &&
			(episode.faultNativeTurnId === observation.nativeTurnId || episode.activeDeliveryId)
		)
			return;
		if (!observation.nativeTurnErrorMessage) {
			const pending = entry.summary.codexNativeTurnVerificationPending;
			if (
				pending?.reason !== "native_failure_reason_unavailable" ||
				pending.runtimeSessionIncarnationId !== entry.summary.runtimeSessionIncarnationId ||
				pending.turnSequence !== (entry.summary.agentResponseGenerationTurnSequence ?? 0) ||
				pending.firstObservedAtMs <
					(entry.summary.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? 0) ||
				now() - pending.firstObservedAtMs < 60_000
			) {
				this.recordCodexNativeTurnVerificationPending(
					summaryBeforeRead,
					now() + 15_000,
					"native_failure_reason_unavailable",
				);
				return;
			}
		} else {
			this.recordCodexNativeTurnVerificationPending(summaryBeforeRead, null, "native_failure_reason_unavailable");
		}
		const reason = classifyCodexNativeTurnRetryableFailureReason(observation.nativeTurnErrorMessage ?? "");
		const evidence = buildTaskInterruptionEvidence(
			entry.summary,
			classifyTaskInterruptionError(observation.nativeTurnErrorMessage ?? "") ??
				(reason === "model_capacity"
					? "model_capacity"
					: reason === "connection"
						? "connection_lost"
						: "turn_failed"),
			observation.nativeTurnFinishedAtMs ?? observation.observedAtMs,
		);
		recordTaskInterruptionFailureMessage(
			observation.workspaceId,
			entry.summary,
			observation.nativeTurnErrorMessage,
			evidence,
		);
		const episodeOwnsObservedFailure =
			episode &&
			(episode.faultNativeTurnId === observation.nativeTurnId ||
				episode.faultTurnIdentity === this.automaticFailureContinuationFaultIdentity(entry.summary));
		// park 保留所属任务的投递门禁，原生失败仍须作为失败交棒。
		if (reason && !hasBackgroundWait && !episodeOwnsObservedFailure) {
			await this.beginAutomaticFailureContinuation(
				taskId,
				reason,
				observation.nativeTurnId,
				() =>
					this.entries.get(taskId) === entry &&
					!this.hasPendingProgrammaticTaskChatInputDelivery(taskId) &&
					isCurrentCodexNativeAgentTurnExecutionObservation(summaryBeforeRead, entry.summary, observation),
			);
			const retrying = this.automaticFailureContinuationCoordinators.get(taskId)?.snapshot();
			if (retrying && isAutomaticAgentFailureContinuationActive(retrying)) {
				if (
					retrying.faultNativeTurnId === observation.nativeTurnId &&
					retrying.runtimeSessionIncarnationId === evidence.runtimeSessionIncarnationId
				)
					entry.retryingFailure = {
						episodeId: retrying.episodeId,
						lastErrorAtMs: retrying.lastErrorAtMs,
						evidence,
					};
				return;
			}
		}
		if (
			this.entries.get(taskId) !== entry ||
			!entry.active ||
			this.terminalProcessesWithStopRequested.has(entry.active) ||
			(entry.suppressAutoRestartOnExit && !hasBackgroundWait) ||
			!isCurrentCodexNativeAgentTurnExecutionObservation(summaryBeforeRead, entry.summary, observation)
		)
			return;
		const summary = updateSummary(entry, {
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "error",
			reviewReason: "error",
			interruptionEvidence: evidence,
			codexNativeTurnVerificationPending: null,
			parkedMainAgentTurnCompletion: null,
		});
		for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(summary));
		this.emitSummary(summary);
	}

	private applyCodexReviewMisclassificationCorrection(
		taskId: string,
		summaryBeforeRead: RuntimeTaskSessionSummary,
		observation: CodexNativeAgentTurnExecutionObservation,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (
			!entry?.active ||
			!isCurrentCodexNativeAgentTurnExecutionObservation(summaryBeforeRead, entry.summary, observation) ||
			!canCorrectCodexReviewMisclassificationForSameNativeTurn(entry.summary, observation)
		)
			return entry ? cloneSummary(entry.summary) : null;
		const previous = entry.summary;
		const retention = resolveCurrentAgentProcessUserTurnIdleRetentionStarted(previous);
		const handoff = previous.lastAgentConversationUserHandoffObservation;
		const isMatchingFalseHandoff =
			retention != null &&
			handoff?.signalConfidence === retention.signalConfidence &&
			handoff.turnSequence === retention?.turnSequence &&
			handoff.observedAtMs === retention.stoppedAt;
		const summary = updateSummary(entry, {
			...buildTerminalFacetPatch(previous, "running", { reviewReason: null, pid: previous.pid, agentId: "codex" }),
			reviewReason: null,
			// 这是撤销误判，不是新回合；显式保留序号让共用漏斗不制造新的开始边沿。
			agentResponseGenerationTurnSequence: previous.agentResponseGenerationTurnSequence ?? 0,
			...(previous.agentResponseGenerationTurnStarted
				? { agentResponseGenerationTurnStarted: previous.agentResponseGenerationTurnStarted }
				: {}),
			currentAgentProcessUserTurnIdleRetentionStarted: null,
			...(isMatchingFalseHandoff ? { lastAgentConversationUserHandoffObservation: null } : {}),
		});
		for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(summary));
		this.emitSummary(summary);
		logTuiFreezeWarning(
			`[tui-freeze] codex-review-misclassification-corrected taskId=${taskId} previousReviewReason=${previous.reviewReason} nativeTurnId=${observation.nativeTurnId} turnSequence=${summary.agentResponseGenerationTurnSequence}`,
		);
		return cloneSummary(summary);
	}

	private async readCurrentCodexNativeTurnExecution(entry: SessionEntry): Promise<{
		summaryBeforeRead: RuntimeTaskSessionSummary;
		observation: CodexNativeAgentTurnExecutionObservation;
	} | null> {
		const summaryBeforeRead = cloneSummary(entry.summary);
		const identity = buildCodexNativeAgentTurnExecutionIdentity(summaryBeforeRead);
		const previous = this.nativeExecutionReadRetriesByConversationSessionId.get(summaryBeforeRead.taskId);
		if (previous?.identity === identity && now() < previous.nextReadAtMs) return null;
		let observation: CodexNativeAgentTurnExecutionObservation | null = null;
		try {
			observation = await readCodexNativeAgentTurnExecution({
				workspaceId: summaryBeforeRead.codexNativeSessionControlEndpoint?.workspaceId ?? "",
				summary: summaryBeforeRead,
				observedAtMs: now(),
				signal: this.nativeExecutionReadAbortController.signal,
			});
		} catch (error) {
			logTuiFreezeWarning(
				`[tui-freeze] codex-native-execution-unverified taskId=${summaryBeforeRead.taskId} reason=${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!observation || observation.executionStatus === "unknown") {
			const consecutiveUnknownReadCount =
				(previous?.identity === identity ? previous.consecutiveUnknownReadCount : 0) + 1;
			this.nativeExecutionReadRetriesByConversationSessionId.set(summaryBeforeRead.taskId, {
				identity,
				consecutiveUnknownReadCount,
				nextReadAtMs: now() + Math.min(15_000 * 2 ** (consecutiveUnknownReadCount - 1), 60_000),
			});
			return null;
		}
		this.nativeExecutionReadRetriesByConversationSessionId.delete(summaryBeforeRead.taskId);
		if (
			!entry.active ||
			!isCurrentCodexNativeAgentTurnExecutionObservation(summaryBeforeRead, entry.summary, observation)
		)
			return null;
		return { summaryBeforeRead, observation };
	}

	noteUserActivityForIdleRetention(
		taskId: string,
		_source: "task_opened" | "terminal_viewer_visible",
		observedAtMs = now(),
	): void {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) return;
		active.lastUserPresenceAt = Math.max(active.lastUserPresenceAt ?? 0, observedAtMs);
		this.reanchorCurrentProcessIdleRetentionForUserActivity(entry, active.lastUserPresenceAt);
	}

	private resolveLatestHumanActivityAt(active: ActiveProcessState): number | null {
		const lastInputAt = typeof active.lastUserInputAt === "number" ? active.lastUserInputAt : null;
		const lastPresenceAt = typeof active.lastUserPresenceAt === "number" ? active.lastUserPresenceAt : null;
		if (lastInputAt === null) return lastPresenceAt;
		if (lastPresenceAt === null) return lastInputAt;
		return Math.max(lastInputAt, lastPresenceAt);
	}

	private hasCurrentTurnUncommittedInputFromInputSideByteTracking(
		entry: SessionEntry,
		active: ActiveProcessState,
	): boolean {
		return (
			active.inputBoxOccupancyTracker?.hasUncommittedInputFromInputSideByteTracking === true &&
			active.lastUncommittedInputTurnSequence === (entry.summary.agentResponseGenerationTurnSequence ?? 0)
		);
	}

	// 只推进本代进程的待命保留起点（currentAgentProcessUserTurnIdleRetentionStarted.stoppedAt），
	// 绝不篡改 lastEffectiveAgentConversationActivityObservation 或 lastAgentConversationUserHandoffObservation。
	private reanchorCurrentProcessIdleRetentionForUserActivity(
		entry: SessionEntry,
		observedAtMs: number,
		options?: { force?: boolean },
	): boolean {
		if (
			!entry.active ||
			!isAgentSessionRetentionDeadlineBearing(entry.summary) ||
			isParkedAwaitingDispatchedBackgroundWork(entry.summary)
		) {
			return false;
		}
		const currentStarted = resolveCurrentAgentProcessUserTurnIdleRetentionStarted(entry.summary) ?? null;
		if (currentStarted !== null && observedAtMs <= currentStarted.stoppedAt) {
			return false;
		}
		if (
			!options?.force &&
			currentStarted !== null &&
			observedAtMs - currentStarted.stoppedAt < USER_ACTIVITY_IDLE_RETENTION_REANCHOR_THROTTLE_MS
		) {
			return false;
		}
		const summary = updateSummary(entry, {
			currentAgentProcessUserTurnIdleRetentionStarted: {
				...(currentStarted ?? {}),
				stoppedAt: observedAtMs,
				...(currentStarted
					? { initialStoppedAt: currentStarted.initialStoppedAt ?? currentStarted.stoppedAt }
					: {}),
				signalConfidence:
					currentStarted?.signalConfidence ?? deriveAgentResponseGenerationStopSignalConfidence(entry.summary),
				turnSequence: entry.summary.agentResponseGenerationTurnSequence ?? 0,
			},
		});
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		return true;
	}

	private logHumanActivityReclamationDeferral(
		taskId: string,
		entry: SessionEntry,
		active: ActiveProcessState,
		eventName: "human-activity-reclamation-deferred" | "human-uncommitted-input-reclamation-deferred",
		reason: string,
	): void {
		const nowMs = now();
		const lastLoggedAt = this.humanActivityReclamationDeferralLastLoggedAtByActiveProcess.get(active);
		if (lastLoggedAt !== undefined && nowMs - lastLoggedAt < HUMAN_ACTIVITY_RECLAMATION_DEFERRAL_LOG_INTERVAL_MS) {
			return;
		}
		this.humanActivityReclamationDeferralLastLoggedAtByActiveProcess.set(active, nowMs);
		logTuiFreezeWarning(
			`[tui-freeze] ${eventName} taskId=${taskId} agentId=${entry.summary.agentId ?? "unknown"} reason=${reason}`,
		);
	}

	async inspectNativeExecutionBeforeReviewSessionReclamation(
		taskId: string,
		options?: { mode?: "reclamation_sweep" | "handover_orphan_deadline" },
	): Promise<"allow_reclamation" | "defer_reclamation"> {
		const mode = options?.mode ?? "reclamation_sweep";
		const workspaceId = this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId;
		if (workspaceId && (await hasSessionOwnedBackgroundAgentExecutionRequiringRetention({ workspaceId, taskId }))) {
			return "defer_reclamation";
		}
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) return "allow_reclamation";
		// 全 PTY agent 共用的人类活动与未发草稿保护（位于 agent 专属分支之前）：
		// 1) 把节流窗口内尚未刷盘的人类打开/键入重锚立即落进 summary；
		// 2) 最近 5 分钟内刚敲过键盘绝不在线回收（热交接模式下改为下界钳制，不永久清除孤儿期限）；
		// 3) 框内仍有未提交草稿绝不回收（Claude / Codex / Antigravity 同步运行读屏空框自愈与非 dim 真草稿识别）。
		const latestHumanActivityAt = this.resolveLatestHumanActivityAt(active);
		const currentIdleRetentionStarted = resolveCurrentAgentProcessUserTurnIdleRetentionStarted(entry.summary) ?? null;
		if (
			!isParkedAwaitingDispatchedBackgroundWork(entry.summary) &&
			latestHumanActivityAt !== null &&
			(currentIdleRetentionStarted === null || latestHumanActivityAt > currentIdleRetentionStarted.stoppedAt)
		) {
			if (this.reanchorCurrentProcessIdleRetentionForUserActivity(entry, latestHumanActivityAt, { force: true })) {
				if (mode === "reclamation_sweep") {
					this.logHumanActivityReclamationDeferral(
						taskId,
						entry,
						active,
						"human-activity-reclamation-deferred",
						"flushed_pending_user_activity_reanchor",
					);
					return "defer_reclamation";
				}
			}
		}
		if (
			mode === "reclamation_sweep" &&
			typeof active.lastUserInputAt === "number" &&
			now() - active.lastUserInputAt < HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS
		) {
			this.logHumanActivityReclamationDeferral(
				taskId,
				entry,
				active,
				"human-activity-reclamation-deferred",
				"recent_terminal_keyboard_input",
			);
			return "defer_reclamation";
		}
		const occupancy = await this.resolveTaskTerminalInputBoxOccupancy(taskId);
		if (entry.active !== active) return "defer_reclamation";
		const hasCurrentTurnInputSideDraft = this.hasCurrentTurnUncommittedInputFromInputSideByteTracking(entry, active);
		const hasVerifiedComposerScreenDraft = occupancy?.screenReadingHasNonDimmedContent === true;
		if (hasCurrentTurnInputSideDraft || hasVerifiedComposerScreenDraft) {
			this.logHumanActivityReclamationDeferral(
				taskId,
				entry,
				active,
				"human-uncommitted-input-reclamation-deferred",
				hasCurrentTurnInputSideDraft ? "input_side_uncommitted_draft" : "screen_verified_uncommitted_draft",
			);
			return "defer_reclamation";
		}
		switch (entry.summary.agentId) {
			case "codex":
				return await this.inspectCodexNativeTurnForActiveEntry(taskId, entry);
			case "antigravity":
				return await this.inspectAntigravityNativeExecutionForActiveEntry(taskId, entry);
			default:
				return "allow_reclamation";
		}
	}

	async inspectCodexNativeTurnBeforeReviewSessionReclamation(
		taskId: string,
	): Promise<"allow_reclamation" | "defer_reclamation"> {
		const workspaceId = this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId;
		if (workspaceId && (await hasSessionOwnedBackgroundAgentExecutionRequiringRetention({ workspaceId, taskId }))) {
			return "defer_reclamation";
		}
		const entry = this.entries.get(taskId);
		if (!entry?.active) return "allow_reclamation";
		return await this.inspectCodexNativeTurnForActiveEntry(taskId, entry);
	}

	private async inspectCodexNativeTurnForActiveEntry(
		taskId: string,
		entry: SessionEntry,
	): Promise<"allow_reclamation" | "defer_reclamation"> {
		if (!entry.active || !isCodexReviewMisclassificationNativeReconciliationCandidate(entry.summary))
			return "allow_reclamation";
		const result = await this.readCurrentCodexNativeTurnExecution(entry);
		if (!result) return "defer_reclamation";
		if (result.observation.executionStatus === "running") {
			try {
				await this.reconcileCodexReviewMisclassificationWithNativeAgentTurnExecution(
					taskId,
					result.summaryBeforeRead,
					result.observation,
				);
			} catch (error) {
				logTuiFreezeWarning(
					`[tui-freeze] codex-review-correction-persistence-deferred taskId=${taskId} reason=${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return "defer_reclamation";
		}
		return "allow_reclamation";
	}

	isSessionStillEligibleForScheduledReclamationSynchronously(
		record: Pick<
			PersistedAgentSessionReclamationDeadlineRecord,
			| "taskId"
			| "runtimeSessionIncarnationId"
			| "agentResponseGenerationTurnSequence"
			| "retentionAnchorKind"
			| "retentionAnchorAt"
		>,
	): boolean {
		const entry = this.entries.get(record.taskId);
		if (!entry) return true;
		if (!isReclamationDeadlineStillCurrentForSession(record, entry.summary)) return false;
		if (!isAgentSessionRetentionDeadlineBearing(entry.summary)) return false;
		const active = entry.active;
		if (!active) return true;
		// 静默维护型空闲压缩正在执行时，禁止回收执行器在最后一道同步闸门强杀进程。
		if (this.maintenanceIdleCompactionInFlightByActiveProcess.has(active)) {
			return false;
		}
		if (record.retentionAnchorKind === "agent_response_generation_stopped") {
			const latestHumanActivityAt = this.resolveLatestHumanActivityAt(active);
			if (latestHumanActivityAt !== null && latestHumanActivityAt > record.retentionAnchorAt) {
				return false;
			}
		}
		if (
			typeof active.lastUserInputAt === "number" &&
			now() - active.lastUserInputAt < HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS
		) {
			return false;
		}
		if (this.hasCurrentTurnUncommittedInputFromInputSideByteTracking(entry, active)) {
			return false;
		}
		if (entry.summary.agentId === "antigravity") {
			if (
				isAntigravityTerminalStateActiveExecution(active.antigravityLastTerminalState) ||
				hasActiveAntigravityNativeBackgroundWork(active.antigravityNativeBackgroundWorkObservation)
			) {
				return false;
			}
		}
		return true;
	}

	private async readLiveDescendantPidsForAntigravityRetentionDiagnostics(
		entry: SessionEntry,
		active: ActiveProcessState,
		scope: "all_descendants" | "shell_tool_commands_only" = "all_descendants",
	): Promise<number[] | null> {
		const pid = entry.summary.pid ?? active.session.pid;
		if (typeof pid !== "number" || pid <= 0) return null;
		try {
			const readDescendants =
				this.terminalSessionManagerOptions.readDescendantPidsForRetentionDiagnostics ??
				(async (rootPid: number) =>
					isProcessAlive(rootPid)
						? scope === "shell_tool_commands_only"
							? await trySnapshotShellToolCommandDescendantPids(rootPid)
							: await trySnapshotDescendantPids(rootPid)
						: null);
			return await readDescendants(pid);
		} catch {
			return null;
		}
	}

	private async maybeEmitAntigravityBackgroundWorkRetentionDiagnostic(
		taskId: string,
		entry: SessionEntry,
		options: {
			reason: "reclamation_deferred" | "background_wait_health_check" | "legacy_title_protocol_live_descendants";
			precomputedLiveDescendantProcessCount?: number | null;
		},
	): Promise<void> {
		const active = entry.active;
		if (!active) return;
		const nowMs = now();
		const lastLoggedAt = this.antigravityBackgroundReclamationDeferralLastLoggedAtByActiveProcess.get(active);
		if (
			lastLoggedAt !== undefined &&
			nowMs - lastLoggedAt < ANTIGRAVITY_BACKGROUND_RECLAMATION_DEFERRAL_LOG_INTERVAL_MS
		) {
			return;
		}
		const terminalState = active.antigravityLastTerminalState ?? null;
		const backgroundWork = active.antigravityNativeBackgroundWorkObservation ?? null;
		const isActiveExecutionState = isAntigravityTerminalStateActiveExecution(terminalState);
		const backgroundWaitElapsedMs =
			backgroundWork?.activeSinceMs != null ? Math.max(0, nowMs - backgroundWork.activeSinceMs) : null;
		const lastChangedAtMs = backgroundWork?.lastChangedAtMs ?? backgroundWork?.observedAtMs ?? null;
		const observationQuietMs = lastChangedAtMs != null ? Math.max(0, nowMs - lastChangedAtMs) : null;
		// 正常处于 agent 回合健康检查时，仅在达到可疑陈旧窗口后再采集进程树并告警，避免无谓的周期 ps 开销。
		if (
			options.reason === "background_wait_health_check" &&
			(isActiveExecutionState ||
				backgroundWork === null ||
				backgroundWork.runningTaskCount <= 0 ||
				backgroundWork.runningSubagentCount > 0 ||
				backgroundWork.pendingInputCount > 0 ||
				backgroundWaitElapsedMs === null ||
				backgroundWaitElapsedMs < ANTIGRAVITY_STALE_BACKGROUND_TASK_WARNING_MIN_WAIT_MS ||
				observationQuietMs === null ||
				observationQuietMs < ANTIGRAVITY_STALE_BACKGROUND_TASK_WARNING_MIN_QUIET_MS)
		) {
			return;
		}
		this.antigravityBackgroundReclamationDeferralLastLoggedAtByActiveProcess.set(active, nowMs);
		const liveDescendantProcessCount =
			options.precomputedLiveDescendantProcessCount !== undefined
				? options.precomputedLiveDescendantProcessCount
				: ((await this.readLiveDescendantPidsForAntigravityRetentionDiagnostics(entry, active))?.length ?? null);
		const suspectedStaleBackgroundTaskCount =
			!isActiveExecutionState &&
			backgroundWork !== null &&
			backgroundWork.runningTaskCount > 0 &&
			backgroundWork.runningSubagentCount === 0 &&
			backgroundWork.pendingInputCount === 0 &&
			liveDescendantProcessCount === 0 &&
			backgroundWaitElapsedMs !== null &&
			backgroundWaitElapsedMs >= ANTIGRAVITY_STALE_BACKGROUND_TASK_WARNING_MIN_WAIT_MS &&
			observationQuietMs !== null &&
			observationQuietMs >= ANTIGRAVITY_STALE_BACKGROUND_TASK_WARNING_MIN_QUIET_MS;
		if (options.reason === "background_wait_health_check" && !suspectedStaleBackgroundTaskCount) {
			return;
		}
		const workspaceId = this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId ?? "(none)";
		const diagnosticLine =
			`antigravity-native-execution-deferred workspaceId=${workspaceId} taskId=${taskId} reason=${options.reason} ` +
			`terminalState=${terminalState ?? "(none)"} runningTaskCount=${backgroundWork?.runningTaskCount ?? 0} ` +
			`runningSubagentCount=${backgroundWork?.runningSubagentCount ?? 0} ` +
			`pendingInputCount=${backgroundWork?.pendingInputCount ?? 0} ` +
			`backgroundWaitElapsedMs=${backgroundWaitElapsedMs ?? "none"} ` +
			`liveDescendantProcessCount=${liveDescendantProcessCount ?? "unknown"}` +
			(suspectedStaleBackgroundTaskCount ? " suspected_stale_background_task_count=true" : "");
		if (suspectedStaleBackgroundTaskCount) {
			logAgentSessionRetentionWarning(diagnosticLine);
		} else {
			logAgentSessionRetentionInfo(diagnosticLine);
		}
	}

	private async inspectAntigravityNativeExecutionForActiveEntry(
		taskId: string,
		entry: SessionEntry,
	): Promise<"allow_reclamation" | "defer_reclamation"> {
		const active = entry.active;
		if (!active) return "allow_reclamation";
		const terminalState = active.antigravityLastTerminalState ?? null;
		const backgroundWork = active.antigravityNativeBackgroundWorkObservation ?? null;
		const isActiveExecutionState = isAntigravityTerminalStateActiveExecution(terminalState);
		const hasActiveBackgroundWork = hasActiveAntigravityNativeBackgroundWork(backgroundWork);
		if (isActiveExecutionState || hasActiveBackgroundWork) {
			await this.maybeEmitAntigravityBackgroundWorkRetentionDiagnostic(taskId, entry, {
				reason: "reclamation_deferred",
			});
			return "defer_reclamation";
		}
		// 热重启接管升级前启动的旧版 4 段标题 Antigravity 进程（backgroundWork === null）：
		// 无法通过标题获取 task_count，改用只读 shell 工具命令后代探针兜底——仅识别独立 pgid 的 shell 工具命令
		// （排除同 pgid 的常驻 MCP server 与 harness helper），避免既误杀存量 run_command 又卡死含 MCP 的空闲会话。
		if (backgroundWork === null) {
			const shellToolDescendants = await this.readLiveDescendantPidsForAntigravityRetentionDiagnostics(
				entry,
				active,
				"shell_tool_commands_only",
			);
			if (shellToolDescendants !== null && shellToolDescendants.length > 0) {
				await this.maybeEmitAntigravityBackgroundWorkRetentionDiagnostic(taskId, entry, {
					reason: "legacy_title_protocol_live_descendants",
					precomputedLiveDescendantProcessCount: shellToolDescendants.length,
				});
				return "defer_reclamation";
			}
		}
		return "allow_reclamation";
	}

	reconcileCodexAwaitingInputWithNativeDirectInputReadiness(
		taskId: string,
		summaryBeforeRead: RuntimeTaskSessionSummary,
		observation: CodexNativeDirectInputReadinessObservation,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (
			!entry?.active ||
			!canReconcileCodexAwaitingInputWithNativeDirectInputReadiness(summaryBeforeRead, entry.summary, observation)
		) {
			return entry ? cloneSummary(entry.summary) : null;
		}
		const summary = updateSummary(entry, {
			...buildTerminalFacetPatch(entry.summary, "awaiting_review", {
				reviewReason: "hook",
				pid: entry.summary.pid,
				agentId: entry.summary.agentId,
			}),
			reviewReason: "hook",
			codexNativeDirectInputReadinessReconciliation: null,
		});
		// user→user 的分类修正不制造回合或接受证据；历史、回收锚点及恢复守卫由原漏斗保留。
		for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(summary));
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	recordCodexNativeDirectInputReadinessReconciliation(
		taskId: string,
		summaryBeforeRead: RuntimeTaskSessionSummary,
		progress: NonNullable<RuntimeTaskSessionSummary["codexNativeDirectInputReadinessReconciliation"]>,
	): void {
		const entry = this.entries.get(taskId);
		if (
			!entry?.active ||
			!isUnchangedCodexAwaitingInputNativeReconciliationCandidate(summaryBeforeRead, entry.summary)
		)
			return;
		const summary = updateSummary(entry, { codexNativeDirectInputReadinessReconciliation: progress });
		this.emitSummary(summary);
	}

	transitionToReview(
		taskId: string,
		reason: RuntimeTaskSessionReviewReason,
		userTurnKindOverride?: RuntimeTaskSessionUserTurnKind,
		// hook 驱动时传入事件的捕获时刻（spool 晚送达时停止时刻按它记，见 SummaryWriteDomainEventTiming）。
		domainEventTiming?: SummaryWriteDomainEventTiming & { hookEventDeliveryIdempotencyKey?: string },
		// harness 明确报告本轮因错误结束时的错误类型原文（Claude 的 StopFailure）。
		agentTurnFailureType?: string,
	): RuntimeTaskSessionSummary | null {
		assertNotHomeAgentSession(taskId);
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		// "hook"=agent 自然完成（Stop hook）；"manual_review"=用户经卡片悬浮按钮手动翻入审查回合；
		// "idle_stall"=scanForStalls 观测到「完工不退出的空闲 agent 回合会话」主动自愈翻入。其余成因
		// （exit/error/interrupted/attention/null）不经此入口转 review，原样返回当前 summary（no-op）。
		if (reason !== "hook" && reason !== "manual_review" && reason !== "idle_stall") {
			return cloneSummary(entry.summary);
		}
		const recovery = this.automaticFailureContinuationCoordinators.get(taskId);
		const recoveryRecord = recovery?.snapshot() ?? null;
		if (
			recovery &&
			recoveryRecord &&
			agentTurnFailureType === undefined &&
			isAutomaticAgentFailureContinuationActive(recoveryRecord) &&
			reason !== "manual_review" &&
			!MODAL_USER_DECISION_TURN_KINDS.has(userTurnKindOverride ?? null)
		) {
			this.flushPendingOutputAnalysis(taskId);
			recovery.requestCompletionReview(
				reason,
				Math.min(domainEventTiming?.domainEventObservedAtEpochMs ?? now(), now()),
			);
			// Codex 必须由原生 completed 补证；failed 的 Stop 可能先于错误输出攒批到达。
			if (
				entry.summary.agentId === "claude" &&
				recovery.snapshot()?.phase === "executing" &&
				hasCompletionReviewForSubmittedAutomaticFailureContinuation(recovery.snapshot() ?? recoveryRecord) &&
				!this.automaticFailureContinuationPendingInspection.has(taskId) &&
				(userTurnKindOverride === undefined || userTurnKindOverride === "review")
			)
				recovery.finishRecovered("trusted_conversation_completion");
			else void recovery.attempt();
			return cloneSummary(entry.summary);
		}
		const before = entry.summary;
		const beforeFacets = resolveSessionFacets(before);
		if (
			before.agentId === "codex" &&
			reason === "manual_review" &&
			beforeFacets.turnOwner === "user" &&
			beforeFacets.userTurnKind === "review"
		) {
			const summary = updateSummary(entry, { ...beforeFacets, reviewReason: reason }, undefined, domainEventTiming);
			for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(summary));
			this.emitSummary(summary);
			return cloneSummary(summary);
		}
		if (before.agentId === "kimi" && reason === "hook" && beforeFacets.turnOwner === "user") {
			const userTurnKind = userTurnKindOverride ?? "review";
			// 存活终端的原生中断与 agent 回合一样使用 hook 成因；中断语义由 userTurnKind 保留，
			// 避免套用进程中断退出后不能通过真实工作 hook 恢复的 interrupted 成因。
			const reviewReason = userTurnKind === "error" ? "error" : "hook";
			if (beforeFacets.userTurnKind === userTurnKind && before.reviewReason === reviewReason)
				return cloneSummary(before);
			const summary = updateSummary(
				entry,
				{
					turnOwner: "user",
					liveness: beforeFacets.liveness,
					userTurnKind,
					reviewReason,
					...(userTurnKind === "interrupted" || userTurnKind === "error"
						? {
								interruptionEvidence: buildTaskInterruptionEvidence(
									before,
									userTurnKind === "interrupted" ? "interrupted" : "turn_failed",
									domainEventTiming?.domainEventObservedAtEpochMs,
								),
							}
						: {}),
				},
				undefined,
				domainEventTiming,
			);
			// 用户回合内只校正模态，不虚构新回合、输入接受或新的历史交棒。
			for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(summary));
			this.emitSummary(summary);
			return cloneSummary(summary);
		}
		if (
			entry.active &&
			reason === "hook" &&
			(((userTurnKindOverride === undefined || agentTurnFailureType !== undefined) &&
				canObserveCompletedAgentTurnForCurrentUnacceptedPromptSubmission(
					before,
					Math.min(domainEventTiming?.domainEventObservedAtEpochMs ?? now(), now()),
				)) ||
				// 空闲自愈误判在先、本轮随后才因错误结束：先回到这一轮，再按错误交棒。
				(agentTurnFailureType !== undefined && before.reviewReason === "idle_stall"))
		) {
			// 只在真实完成边沿补齐漏观测的一轮，经同一漏斗记录序号、交棒及待命；不广播中间 Agent 态，
			// 也不把前置提交提升为 accepted。开始时刻取首次可信工作证据，而非猜测提交已被接受的时刻。
			this.applySessionEvent(entry, { type: "hook.to_in_progress" }, domainEventTiming);
		}
		// reviewReason 透传进 hook.to_review 事件 → 既 stamp 进 summary、又驱动 userTurnKind 派生。
		// userTurnKindOverride（B3 Claude permission 采集）随同事件下发，由 reducer 在 user 回合覆写人轴
		// （经完整 facet 三元组，不裸写单字段）。
		let summary = this.applySessionEvent(
			entry,
			{
				type: "hook.to_review",
				reviewReason: reason,
				userTurnKindOverride,
				...(agentTurnFailureType !== undefined
					? {
							agentTurnFailure: {
								failureType: agentTurnFailureType,
								observedAtMs: Math.min(domainEventTiming?.domainEventObservedAtEpochMs ?? now(), now()),
							},
						}
					: {}),
			},
			domainEventTiming,
		);
		// harness 已明说这一轮以错误结束：看板不续跑，旧版本留下、重启后恢复的续跑记录到此为止。在失败记录落定之后取消。
		if (agentTurnFailureType !== undefined && recovery) {
			recovery.cancel("agent_turn_failure_reported_by_harness");
			summary = entry.summary;
		}
		const retention = resolveCurrentAgentProcessUserTurnIdleRetentionStarted(summary);
		const nativeIdentity = summary.agentNativeConversationSessionIdentity;
		const stopObservedAtMs = Math.min(domainEventTiming?.domainEventObservedAtEpochMs ?? now(), now());
		if (
			summary.agentId === "codex" &&
			reason === "hook" &&
			(userTurnKindOverride === undefined || userTurnKindOverride === "review") &&
			resolveSessionFacets(summary).userTurnKind === "review" &&
			(summary.reviewReason === "hook" || summary.reviewReason === "idle_stall") &&
			retention &&
			nativeIdentity?.sourceAgentId === "codex" &&
			summary.runtimeSessionIncarnationId &&
			Number.isFinite(stopObservedAtMs) &&
			stopObservedAtMs >= (summary.startedAt ?? 0) &&
			stopObservedAtMs >=
				(retention.latestCodexStopHookBoundary?.observedAtMs ?? retention.initialStoppedAt ?? retention.stoppedAt)
		) {
			summary = updateSummary(entry, {
				currentAgentProcessUserTurnIdleRetentionStarted: {
					...retention,
					latestCodexStopHookBoundary: {
						observedAtMs: stopObservedAtMs,
						hookEventDeliveryIdempotencyKey: domainEventTiming?.hookEventDeliveryIdempotencyKey ?? null,
						nativeSessionId: nativeIdentity.nativeSessionId,
						runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId,
					},
				},
			});
		}
		if (summary !== before && entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
			this.emitSummary(summary);
			// 翻入 user 回合（agent 向用户提问 / 计划评审 / 权限确认）：让 connection-drop 检测器即时
			// 让位（结束残留 episode、清「重连中」徽标、停退避定时器）。这是「facet→检测器」的事件
			// 驱动输入边，兜住「PTY 输出先于 hook 落地、误起 episode」的竞态；并顺带清掉 to_review 后
			// 残留的 connectionRetry（episode 仍 active 时 endEpisode 会一并 clearConnectionRetryState），
			// 否则会话再回到 running 会让陈旧值复活成 retrying。
			this.endActiveOutputReactionEpisode(
				entry,
				taskId,
				MODAL_USER_DECISION_TURN_KINDS.has(userTurnKindOverride ?? null) && reason !== "manual_review",
			);
		}
		return cloneSummary(summary);
	}

	// Claude 的 Esc 中断（含拒绝 ExitPlanMode 等模态后中断）不发任何 hook，会话会一直停在 agent 回合或模态待答，
	// 空闲门控因此不放行（ad16b 实测：用户只好手动粘贴，随后的 Stop 又放出同一条排队消息）。转录里的中断标记是
	// 唯一语义证据：标记之后没有任何 hook 或有效活动时，把回合交还用户。沿用存活终端原生中断的既有表示
	// （reviewReason=hook + userTurnKind=interrupted，同 Kimi）：不触发完成通知，真实 UserPromptSubmit 仍可恢复回合；
	// 人工在场防护（输入抑制、输入框占用）照常生效。只作用于 Claude。
	returnTurnToUserAfterClaudeCodeUserInterruption(
		taskId: string,
		input: { runtimeSessionIncarnationId: string; nativeSessionId: string; interruptedAtMs: number },
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (
			!entry?.active ||
			entry.summary.agentId !== "claude" ||
			entry.summary.runtimeSessionIncarnationId !== input.runtimeSessionIncarnationId ||
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== input.nativeSessionId ||
			!Number.isFinite(input.interruptedAtMs) ||
			input.interruptedAtMs < (entry.summary.startedAt ?? 0) ||
			input.interruptedAtMs > now() + 60_000
		)
			return null;
		// 中断之后已有新的 hook、有效活动或新回合：会话已被后续事实推进，标记已过时。
		const latestEvidenceAtMs = Math.max(
			entry.summary.lastHookAt ?? 0,
			entry.summary.lastEffectiveAgentConversationActivityObservation?.observedAtMs ?? 0,
			entry.summary.agentResponseGenerationTurnStarted?.startedAt ?? 0,
		);
		if (latestEvidenceAtMs > input.interruptedAtMs) return null;
		const facets = resolveSessionFacets(entry.summary);
		const domainEventTiming = { domainEventObservedAtEpochMs: input.interruptedAtMs };
		if (facets.turnOwner === "agent")
			return this.transitionToReview(taskId, "hook", "interrupted", domainEventTiming);
		if (
			facets.turnOwner !== "user" ||
			facets.liveness !== "live" ||
			!CLAUDE_CODE_MODAL_USER_TURN_KINDS_CLEARED_BY_USER_INTERRUPTION.has(facets.userTurnKind)
		)
			return null;
		// 模态已被用户拒绝或中断：只改写人轴种类，不虚构新回合、输入接受或新的历史交棒。
		const summary = updateSummary(
			entry,
			{
				turnOwner: "user",
				liveness: facets.liveness,
				userTurnKind: "interrupted",
				reviewReason: "hook",
				interruptionEvidence: buildTaskInterruptionEvidence(
					entry.summary,
					"user_interrupted",
					input.interruptedAtMs,
				),
			},
			undefined,
			domainEventTiming,
		);
		for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(summary));
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	private isAntigravityAskQuestionAlreadyClosedByObservedSteps(
		active: ActiveProcessState,
		askQuestion: AntigravityPendingAskQuestionStep,
	): boolean {
		const observed = active.antigravityObservedTailStepIndices ?? [];
		const highestStep = active.antigravityHighestObservedStepIndex ?? -1;
		const highestProgression = active.antigravityHighestTurnProgressionStepIndex ?? null;
		return (
			observed.includes(askQuestion.expectedAnswerStepIndex) ||
			highestStep > askQuestion.lastToolStepIndex ||
			(highestProgression !== null && highestProgression > askQuestion.stepIndex)
		);
	}

	private applyObservedAntigravityPendingAskQuestionIfEligible(
		entry: SessionEntry,
		active: ActiveProcessState,
		nativeSessionId: string,
		pendingAskQuestion: AntigravityPendingAskQuestionStep,
	): void {
		if (
			entry.summary.agentId !== "antigravity" ||
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== nativeSessionId ||
			isParkedAwaitingDispatchedBackgroundWork(entry.summary)
		) {
			return;
		}
		if (this.isAntigravityAskQuestionAlreadyClosedByObservedSteps(active, pendingAskQuestion)) {
			if (active.deferredAntigravityPendingAskQuestion?.step.stepIndex === pendingAskQuestion.stepIndex) {
				active.deferredAntigravityPendingAskQuestion = null;
			}
			return;
		}
		const lowerBoundMs = alignEpochMsFloorToAntigravitySecondPrecision(
			Math.max(
				entry.summary.startedAt ?? 0,
				entry.summary.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? 0,
			),
		);
		const explicitlyIdleWithoutBackgroundWork =
			active.antigravityLastTerminalState === "idle" &&
			!hasActiveAntigravityNativeBackgroundWork(active.antigravityNativeBackgroundWorkObservation);
		if (
			pendingAskQuestion.observedAtMs < lowerBoundMs ||
			pendingAskQuestion.observedAtMs > now() + 60_000 ||
			explicitlyIdleWithoutBackgroundWork
		) {
			return;
		}
		if (this.hasPendingProgrammaticTaskChatInputDelivery(entry.summary.taskId)) {
			// 程序化投递在途时先暂存问题锚点，避免转录游标推进后投递失败/取消导致该提问被永久漏认。
			if (
				!active.deferredAntigravityPendingAskQuestion ||
				pendingAskQuestion.stepIndex >= active.deferredAntigravityPendingAskQuestion.step.stepIndex
			) {
				active.deferredAntigravityPendingAskQuestion = { nativeSessionId, step: pendingAskQuestion };
			}
			return;
		}
		active.deferredAntigravityPendingAskQuestion = null;
		active.antigravityPendingAskQuestionAnchor = pendingAskQuestion;
		const currentFacets = resolveSessionFacets(entry.summary);
		if (currentFacets.turnOwner === "agent" && currentFacets.liveness === "live") {
			this.applySessionEvent(
				entry,
				{
					type: "agent.terminal-status-user-turn",
					reviewReason: "attention",
					userTurnKindOverride: "question",
				},
				{ domainEventObservedAtEpochMs: pendingAskQuestion.observedAtMs },
			);
		}
	}

	private replayDeferredAntigravityPendingAskQuestionIfReady(taskId: string): void {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		const deferred = active?.deferredAntigravityPendingAskQuestion ?? null;
		if (!entry || !active || !deferred || this.hasPendingProgrammaticTaskChatInputDelivery(taskId)) {
			return;
		}
		const before = entry.summary;
		this.applyObservedAntigravityPendingAskQuestionIfEligible(entry, active, deferred.nativeSessionId, deferred.step);
		if (entry.summary !== before) {
			for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(entry.summary));
			this.emitSummary(entry.summary);
		}
	}

	// 根据 Antigravity 原生转录尾部步骤识别未闭合的 ask_question（agy 标题此时仍停在 tool_use/working），
	// 将被误判为 Running 的会话准确翻入 user/live/question，并在用户作答写出对应步骤后恢复 running。
	reconcileAntigravityTranscriptTailStep(
		taskId: string,
		input: {
			runtimeSessionIncarnationId: string | null;
			nativeSessionId: string;
			tailStep: AntigravityTranscriptTailStepObservation;
		},
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (
			!entry ||
			!active ||
			entry.summary.agentId !== "antigravity" ||
			!input.runtimeSessionIncarnationId ||
			entry.summary.runtimeSessionIncarnationId !== input.runtimeSessionIncarnationId ||
			!input.nativeSessionId ||
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== input.nativeSessionId ||
			isParkedAwaitingDispatchedBackgroundWork(entry.summary)
		) {
			return null;
		}
		const before = entry.summary;
		if (input.tailStep.observedStepIndexRewind) {
			// agy rewind 会复用较小 step_index：必须重置单调水位与旧问题锚点，否则新提问会被旧水位误判已闭合。
			active.antigravityHighestObservedStepIndex = input.tailStep.highestStepIndex;
			active.antigravityHighestTurnProgressionStepIndex = input.tailStep.highestTurnProgressionStepIndex;
			active.antigravityObservedTailStepIndices = [...input.tailStep.observedStepIndices].slice(-64);
			active.antigravityPendingAskQuestionAnchor = null;
			active.deferredAntigravityPendingAskQuestion = null;
		} else {
			// 单调累积已观测步骤与推进水位，防止跨批乱序或重复补写把已作答的 ask_question 重新打开。
			active.antigravityHighestObservedStepIndex = Math.max(
				active.antigravityHighestObservedStepIndex ?? -1,
				input.tailStep.highestStepIndex,
			);
			if (input.tailStep.highestTurnProgressionStepIndex !== null) {
				active.antigravityHighestTurnProgressionStepIndex =
					active.antigravityHighestTurnProgressionStepIndex != null
						? Math.max(
								active.antigravityHighestTurnProgressionStepIndex,
								input.tailStep.highestTurnProgressionStepIndex,
							)
						: input.tailStep.highestTurnProgressionStepIndex;
			}
			const mergedSteps = new Set<number>(active.antigravityObservedTailStepIndices ?? []);
			for (const stepIndex of input.tailStep.observedStepIndices) mergedSteps.add(stepIndex);
			active.antigravityObservedTailStepIndices = Array.from(mergedSteps)
				.sort((left, right) => left - right)
				.slice(-64);
		}

		if (
			active.deferredAntigravityPendingAskQuestion &&
			this.isAntigravityAskQuestionAlreadyClosedByObservedSteps(
				active,
				active.deferredAntigravityPendingAskQuestion.step,
			)
		) {
			active.deferredAntigravityPendingAskQuestion = null;
		}

		const existingAnchor = active.antigravityPendingAskQuestionAnchor ?? null;
		if (existingAnchor) {
			const answerObserved = this.isAntigravityAskQuestionAlreadyClosedByObservedSteps(active, existingAnchor);
			if (answerObserved) {
				active.antigravityPendingAskQuestionAnchor = null;
				const currentFacets = resolveSessionFacets(entry.summary);
				if (
					currentFacets.turnOwner === "user" &&
					currentFacets.liveness === "live" &&
					currentFacets.userTurnKind === "question" &&
					(isAntigravityTerminalStateActiveExecution(active.antigravityLastTerminalState) ||
						hasActiveAntigravityNativeBackgroundWork(active.antigravityNativeBackgroundWorkObservation))
				) {
					this.applySessionEvent(entry, { type: "hook.to_in_progress" });
					this.syncActiveBackgroundWorkSummary(entry, false);
				}
			}
		}

		const pendingAskQuestion = input.tailStep.pendingAskQuestion;
		if (pendingAskQuestion) {
			this.applyObservedAntigravityPendingAskQuestionIfEligible(
				entry,
				active,
				input.nativeSessionId,
				pendingAskQuestion,
			);
		} else if (active.deferredAntigravityPendingAskQuestion) {
			this.applyObservedAntigravityPendingAskQuestionIfEligible(
				entry,
				active,
				active.deferredAntigravityPendingAskQuestion.nativeSessionId,
				active.deferredAntigravityPendingAskQuestion.step,
			);
		}

		if (entry.summary !== before) {
			for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(entry.summary));
			this.emitSummary(entry.summary);
			return cloneSummary(entry.summary);
		}
		return null;
	}

	// 无 command hook 的 harness（如 Antigravity）在后台对账改写待答账本后同步非敏感状态摘要，
	// 使前端在同态切换新提问或转录延迟刷盘 CANCELED 时立即刷新待答面板。
	recordAgentRaisedUserQuestionLedgerRevision(
		taskId: string,
		revision: string | null,
		expectedRuntimeSessionIncarnationId?: string | null,
	): void {
		const entry = this.entries.get(taskId);
		if (!entry) return;
		if (
			expectedRuntimeSessionIncarnationId &&
			entry.summary.runtimeSessionIncarnationId !== expectedRuntimeSessionIncarnationId
		) {
			return;
		}
		const currentRevision = entry.summary.agentRaisedUserQuestionLedgerRevision ?? null;
		if (currentRevision === revision) return;
		updateSummary(entry, { agentRaisedUserQuestionLedgerRevision: revision });
		for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(entry.summary));
		this.emitSummary(entry.summary);
	}

	recordHookSubagentLifecycle(
		taskId: string,
		phase: "started" | "stopped",
		hookRuntimeSessionIncarnationId?: string | null,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry?.active) return null;
		if (
			hookRuntimeSessionIncarnationId &&
			entry.summary.runtimeSessionIncarnationId &&
			hookRuntimeSessionIncarnationId !== entry.summary.runtimeSessionIncarnationId
		) {
			return cloneSummary(entry.summary);
		}
		const previousCount = entry.active.activeHookSubagentCount;
		entry.active.activeHookSubagentCount = phase === "started" ? previousCount + 1 : Math.max(0, previousCount - 1);
		if (entry.active.activeHookSubagentCount === previousCount) {
			return cloneSummary(entry.summary);
		}
		this.syncActiveBackgroundWorkSummary(entry, true);
		return cloneSummary(entry.summary);
	}

	private computeActiveBackgroundWorkSummary(entry: SessionEntry): RuntimeActiveBackgroundWorkSummary | null {
		const active = entry.active;
		if (!active) return null;
		const facets = resolveSessionFacets(entry.summary);
		if (
			facets.turnOwner !== "agent" ||
			(facets.liveness !== "live" && facets.liveness !== "starting" && facets.liveness !== "retrying")
		) {
			return null;
		}
		const agyBg = active.antigravityNativeBackgroundWorkObservation ?? null;
		const candidate: RuntimeActiveBackgroundWorkSummary = {
			runningTaskCount: agyBg?.runningTaskCount ?? 0,
			runningSubagentCount: (agyBg?.runningSubagentCount ?? 0) + active.activeHookSubagentCount,
			pendingInputCount: agyBg?.pendingInputCount ?? 0,
			inFlightToolCallCount: active.inFlightHookToolCallCount,
			hasLiveShellToolProcess: active.hasLiveShellToolProcess,
		};
		return hasActiveBackgroundWorkEvidence(candidate) ? candidate : null;
	}

	private syncActiveBackgroundWorkSummary(entry: SessionEntry, emitIfChanged: boolean): boolean {
		const next = this.computeActiveBackgroundWorkSummary(entry);
		const previous = entry.summary.activeBackgroundWork ?? null;
		const unchanged =
			previous === null && next === null
				? true
				: previous !== null &&
					next !== null &&
					previous.runningTaskCount === next.runningTaskCount &&
					previous.runningSubagentCount === next.runningSubagentCount &&
					previous.pendingInputCount === next.pendingInputCount &&
					previous.inFlightToolCallCount === next.inFlightToolCallCount &&
					previous.hasLiveShellToolProcess === next.hasLiveShellToolProcess;
		if (unchanged) return false;
		const summary = updateSummary(entry, { activeBackgroundWork: next });
		if (emitIfChanged) {
			if (entry.active) {
				for (const listener of entry.listeners.values()) {
					listener.onState?.(cloneSummary(summary));
				}
			}
			this.emitSummary(summary);
		}
		return true;
	}

	recordRecoveredHistoricalHookReviewLifecycleEvent(
		taskId: string,
		evidence: {
			runtimeSessionIncarnationId: string;
			agentTurnSequence: number;
			capturedAtEpochMs: number;
			deliveryIdempotencyKey: string;
		},
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		const currentFacets = entry ? resolveSessionFacets(entry.summary) : null;
		const eligibleForHistoricalRecovery =
			currentFacets !== null &&
			((currentFacets.turnOwner === null && ["none", "exited"].includes(currentFacets.liveness)) ||
				(currentFacets.turnOwner === "user" &&
					currentFacets.liveness === "interrupted" &&
					currentFacets.userTurnKind === "interrupted"));
		if (
			!entry ||
			entry.active ||
			entry.summary.runtimeSessionIncarnationId !== evidence.runtimeSessionIncarnationId ||
			(entry.summary.agentResponseGenerationTurnSequence ?? 0) !== evidence.agentTurnSequence ||
			evidence.agentTurnSequence <= 0 ||
			!eligibleForHistoricalRecovery ||
			(entry.summary.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? 0) > evidence.capturedAtEpochMs ||
			(entry.summary.agentResponseGenerationTurnStarted?.startedAt ?? 0) > evidence.capturedAtEpochMs
		)
			return null;
		// 只补历史交棒；已退出的旧进程不获得新的待命锚点，也不启动或续跑 agent。
		const summary = updateSummary(
			entry,
			{
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				reviewReason: "hook",
				currentAgentProcessUserTurnIdleRetentionStarted: null,
				lastAgentConversationUserHandoffObservation: {
					observedAtMs: evidence.capturedAtEpochMs,
					signalConfidence: "harness_turn_complete",
					turnSequence: evidence.agentTurnSequence,
				},
				lastAppliedHookReviewLifecycleEventDelivery: {
					deliveryIdempotencyKey: evidence.deliveryIdempotencyKey,
					capturedAtEpochMs: evidence.capturedAtEpochMs,
					runtimeSessionIncarnationId: evidence.runtimeSessionIncarnationId,
				},
			},
			now(),
			{ domainEventObservedAtEpochMs: evidence.capturedAtEpochMs },
		);
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	// 切换前先保存协作会话的目标通道。启动失败仍保留新意图，后续明确发送不得复活旧 ACP。
	applyTaskConversationSessionTargetTransport(
		taskId: string,
		targetSessionTransport: RuntimeAgentSessionTransport,
		metadata: RuntimeTaskConversationSessionMetadata,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		const launchSettings = metadata?.taskConversationSessionLaunchSettings;
		if (!entry || !metadata || !launchSettings) return null;
		const summary = updateSummary(entry, {
			sessionTransport: targetSessionTransport,
			taskConversationSessionMetadata: {
				...metadata,
				taskConversationSessionLaunchSettings: { ...launchSettings, sessionTransport: targetSessionTransport },
			},
		});
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	applyCurrentWorkProgress(
		taskId: string,
		entries: RuntimeAgentWorkProgressEntry[],
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		const latest = entries.at(-1);
		if (
			!entry ||
			!latest ||
			latest.owningKanbanTaskConversationSessionId !== taskId ||
			latest.owningNativeConversationSessionId !==
				(entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null) ||
			latest.owningRuntimeSessionIncarnationId !== (entry.summary.runtimeSessionIncarnationId ?? null)
		)
			return null;
		const summary = updateSummary(entry, {
			agentWorkProgressEntries: preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot(
				entry.summary.agentWorkProgressEntries,
				entries,
			),
		});
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	applyCurrentWorkPhaseGoal(
		taskId: string,
		goal: RuntimeAgentCurrentWorkPhaseGoal | null,
		nativeProjection = false,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) return null;
		if (
			goal &&
			(goal.owningKanbanTaskConversationSessionId !== taskId ||
				(goal.owningRuntimeSessionIncarnationId != null &&
					goal.owningRuntimeSessionIncarnationId !== entry.summary.runtimeSessionIncarnationId) ||
				(goal.owningNativeConversationSessionId !== null &&
					goal.owningNativeConversationSessionId !==
						entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId))
		)
			return null;
		const summary = updateSummary(
			entry,
			nativeProjection
				? { agentNativeCurrentWorkPhaseGoal: goal }
				: {
						agentCurrentWorkPhaseGoal: goal,
						agentWorkProgressEntries:
							projectLegacyWorkPhaseGoalIntoExistingProgress(entry.summary, goal, now()) ??
							entry.summary.agentWorkProgressEntries,
					},
		);
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	applyNativePlanSnapshot(
		taskId: string,
		snapshot: RuntimeTaskSessionSummary["agentNativePlanSnapshot"],
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) return null;
		if (
			snapshot &&
			(snapshot.owningKanbanTaskConversationSessionId !== taskId ||
				(snapshot.owningRuntimeSessionIncarnationId != null &&
					snapshot.owningRuntimeSessionIncarnationId !== entry.summary.runtimeSessionIncarnationId) ||
				(snapshot.owningNativeConversationSessionId !== null &&
					snapshot.owningNativeConversationSessionId !==
						entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId))
		)
			return null;
		const existing = entry.summary.agentNativePlanSnapshot;
		// 单调水位保护：同原生会话内迟到的旧事件（observedAt 更小）不得覆盖已保存的新计划。
		if (
			snapshot &&
			existing &&
			existing.owningKanbanTaskConversationSessionId === snapshot.owningKanbanTaskConversationSessionId &&
			existing.owningNativeConversationSessionId === snapshot.owningNativeConversationSessionId &&
			snapshot.observedAt < existing.observedAt
		) {
			return cloneSummary(entry.summary);
		}
		const summary = updateSummary(entry, { agentNativePlanSnapshot: snapshot ?? null });
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	invalidateCurrentWorkPhaseGoalAfterDeliveredUserPrompt(
		taskId: string,
		deliveredAt = now(),
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) return null;
		const summary = updateSummary(entry, {
			agentCurrentWorkPhaseGoalInvalidatedAt: Math.max(
				deliveredAt,
				entry.summary.agentCurrentWorkPhaseGoalInvalidatedAt ?? 0,
			),
		});
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	applyHookActivity(taskId: string, activity: Partial<RuntimeTaskHookActivity>): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}

		const hasActivityUpdate =
			typeof activity.activityText === "string" ||
			typeof activity.toolName === "string" ||
			typeof activity.toolInputSummary === "string" ||
			typeof activity.finalMessage === "string" ||
			typeof activity.hookEventName === "string" ||
			typeof activity.notificationType === "string" ||
			typeof activity.source === "string";
		if (!hasActivityUpdate) {
			return cloneSummary(entry.summary);
		}

		// 在 didChange 幂等早退之前先维护 hook 工具调用在途计数：连续两次同名工具调用虽可能产生相同
		// activityText，但 PreToolUse / PostToolUse 计数仍必须准确增减，确保长跑命令豁免静默分层。
		let backgroundWorkSynced = false;
		if (entry.active) {
			const normalizedHookEventName = activity.hookEventName?.trim().toLowerCase() ?? "";
			const normalizedToolName = activity.toolName?.trim().toLowerCase() ?? "";
			const facets = resolveSessionFacets(entry.summary);
			if (
				normalizedHookEventName === "pretooluse" &&
				facets.turnOwner === "agent" &&
				!HOOK_USER_DECISION_MODAL_TOOL_NAMES.has(normalizedToolName)
			) {
				entry.active.inFlightHookToolCallCount += 1;
				backgroundWorkSynced = this.syncActiveBackgroundWorkSummary(entry, false);
			} else if (normalizedHookEventName === "posttooluse" || normalizedHookEventName === "posttoolusefailure") {
				entry.active.inFlightHookToolCallCount = Math.max(0, entry.active.inFlightHookToolCallCount - 1);
				backgroundWorkSynced = this.syncActiveBackgroundWorkSummary(entry, false);
			} else if (
				normalizedHookEventName === "userpromptsubmit" ||
				normalizedHookEventName === "beforeagent" ||
				normalizedHookEventName === "stop" ||
				normalizedHookEventName === "stopfailure" ||
				normalizedHookEventName === "afteragent"
			) {
				entry.active.inFlightHookToolCallCount = 0;
				entry.active.hasLiveShellToolProcess = false;
				if (
					normalizedHookEventName === "stop" ||
					normalizedHookEventName === "stopfailure" ||
					normalizedHookEventName === "afteragent"
				) {
					entry.active.activeHookSubagentCount = 0;
				}
				backgroundWorkSynced = this.syncActiveBackgroundWorkSummary(entry, false);
			}
		}

		const previous = entry.summary.latestHookActivity;
		const next: RuntimeTaskHookActivity = {
			activityText:
				typeof activity.activityText === "string" ? activity.activityText : (previous?.activityText ?? null),
			toolName: typeof activity.toolName === "string" ? activity.toolName : (previous?.toolName ?? null),
			toolInputSummary:
				typeof activity.toolInputSummary === "string"
					? activity.toolInputSummary
					: (previous?.toolInputSummary ?? null),
			finalMessage:
				typeof activity.finalMessage === "string" ? activity.finalMessage : (previous?.finalMessage ?? null),
			hookEventName:
				typeof activity.hookEventName === "string" ? activity.hookEventName : (previous?.hookEventName ?? null),
			notificationType:
				typeof activity.notificationType === "string"
					? activity.notificationType
					: (previous?.notificationType ?? null),
			source: typeof activity.source === "string" ? activity.source : (previous?.source ?? null),
		};

		const didChange =
			next.activityText !== (previous?.activityText ?? null) ||
			next.toolName !== (previous?.toolName ?? null) ||
			next.toolInputSummary !== (previous?.toolInputSummary ?? null) ||
			next.finalMessage !== (previous?.finalMessage ?? null) ||
			next.hookEventName !== (previous?.hookEventName ?? null) ||
			next.notificationType !== (previous?.notificationType ?? null) ||
			next.source !== (previous?.source ?? null);
		if (!didChange) {
			if (backgroundWorkSynced) {
				if (entry.active) {
					for (const listener of entry.listeners.values()) {
						listener.onState?.(cloneSummary(entry.summary));
					}
				}
				this.emitSummary(entry.summary);
			}
			return cloneSummary(entry.summary);
		}

		const summary = updateSummary(entry, {
			lastHookAt: now(),
			latestHookActivity: next,
		});
		if (entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	// 记一条来自 agent 生命周期 hook 的「对话上次推进」观测（Claude Stop / PostToolUse 等，经
	// `kanban hooks ingest` 投递）。
	//
	// 它的角色是**低延迟前进**，不是权威：hook 会丢投（证据在 ~/.cline/kanban/agent-hook-delivery-failures/），
	// 所以它只被允许把值往前推，纠偏留给持久转录探针。合并规则（单调、拒收未来时刻）由
	// mergeSummaryWithFacets 统一执行，本方法只如实上报。
	//
	// **绝不可**在 to_in_progress（UserPromptSubmit）上调用：那一刻说话的是用户，不是 agent；
	// 把它算作「对话推进」就等于让用户自己的输入刷新「agent 上次回复」——正是本次要根治的那类错误。
	//
	// observedAtMs：hook 的捕获时刻（spool 晚送达时早于此刻）；单调 reducer 会拒收比已存值更旧的观测。
	recordAgentLifecycleHookConversationProgress(
		taskId: string,
		observedAtMs: number = now(),
	): RuntimeTaskSessionSummary | null {
		return this.recordLastConversationProgressObservation(taskId, {
			observedAtMs: Math.min(observedAtMs, now()),
			evidenceKind: "agent_lifecycle_hook_event",
		});
	}

	// 记一条来自**持久转录**的观测（最高置信、唯一跨会话重开仍成立的证据）。
	// 观测由 persisted-agent-transcript-last-conversation-progress-probe 读盘得出，本方法只负责写回。
	// 它是唯一能把「被重播刷到刚刚」的低置信值拉回真相的路径，纠偏授权在合并 reducer 里判定。
	recordPersistedAgentTranscriptConversationProgress(
		taskId: string,
		observation: RuntimeLastConversationProgressObservation,
	): RuntimeTaskSessionSummary | null {
		return this.recordLastConversationProgressObservation(taskId, observation);
	}

	// 记一次「主对话向模型发出请求」（Cache warm 倒计时起点）。判定由 hooks-api 经
	// classifyHookEventAsMainAgentConversationModelRequestDispatch 做完，本方法只如实落值；单调性由
	// mergeSummaryWithFacets 里的 reducer 保证。值没变（同一毫秒重复投递）就不广播。
	isMaintenanceIdleCompactionInFlight(taskId: string): boolean {
		const active = this.entries.get(taskId)?.active;
		return Boolean(active && this.maintenanceIdleCompactionInFlightByActiveProcess.has(active));
	}

	setMaintenanceIdleCompactionInFlight(taskId: string, inFlight: boolean): void {
		const active = this.entries.get(taskId)?.active;
		if (!active) return;
		if (inFlight) {
			this.maintenanceIdleCompactionInFlightByActiveProcess.add(active);
		} else {
			this.maintenanceIdleCompactionInFlightByActiveProcess.delete(active);
		}
	}

	createPtyMaintenanceCompactionHost(): PtyMaintenanceCompactionHost {
		return {
			isSessionEligibleAndComposerEmptyForSilentCompaction: async (taskId) => {
				const entry = this.entries.get(taskId);
				const active = entry?.active;
				if (!entry || !active) {
					return { eligible: false, reason: "session_not_live", detail: "Active PTY session is not present." };
				}
				const facets = resolveSessionFacets(entry.summary);
				if (facets.liveness !== "live" || facets.turnOwner !== "user" || facets.userTurnKind !== "review") {
					return {
						eligible: false,
						reason: "native_execution_still_active",
						detail: "Session is no longer in live review user turn.",
					};
				}
				if (entry.summary.agentId === "antigravity") {
					if (
						active.antigravityLastTerminalState !== "idle" ||
						hasActiveAntigravityNativeBackgroundWork(active.antigravityNativeBackgroundWorkObservation)
					) {
						return {
							eligible: false,
							reason: "native_execution_still_active",
							detail: `Antigravity terminal state is ${active.antigravityLastTerminalState ?? "unknown"}.`,
						};
					}
				}
				if (
					active.lastUserInputAt !== null &&
					now() - active.lastUserInputAt < HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS
				) {
					return {
						eligible: false,
						reason: "composer_occupied",
						detail: "Human recently typed in terminal; skipping silent idle compaction.",
					};
				}
				const occupancy = await this.resolveTaskTerminalInputBoxOccupancy(taskId);
				// 严格 fail-closed：必须明确确认输入框为空（读屏确证空框，或输入侧跟踪具备已知空框基线且无未提交输入）。
				// Antigravity 尚无独立读屏语法，若重启接管导致输入侧基线未知，绝不盲注 `/compact` 以免误发人类草稿。
				const composerConfirmedEmpty =
					occupancy !== null &&
					!occupancy.hasUncommittedInput &&
					occupancy.screenReadingSaysNonEmpty !== true &&
					(occupancy.screenReadingSaysNonEmpty === false ||
						occupancy.inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition === true);
				if (!composerConfirmedEmpty) {
					return {
						eligible: false,
						reason: "composer_occupied",
						detail:
							"Terminal composer is non-empty or empty baseline is unknown; refusing to disturb potential human draft.",
					};
				}
				return { eligible: true };
			},
			setMaintenanceIdleCompactionInFlight: (taskId, inFlight) => {
				this.setMaintenanceIdleCompactionInFlight(taskId, inFlight);
			},
			isMaintenanceIdleCompactionStillInFlight: (taskId) => this.isMaintenanceIdleCompactionInFlight(taskId),
			markComposerUnknownAfterInterruptedMaintenancePaste: (taskId) => {
				const active = this.entries.get(taskId)?.active;
				if (!active) return;
				active.inputBoxOccupancyTracker.inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition = false;
			},
			writeRawMaintenanceTerminalBytes: (taskId, bytes) => {
				const active = this.entries.get(taskId)?.active;
				if (!active) return false;
				return this.writeAdmittedTaskTerminalBytes(taskId, active, "new_task_input", bytes);
			},
			isAntigravityTerminalIdleWithNoBackgroundWork: (taskId) => {
				const active = this.entries.get(taskId)?.active;
				if (!active) return false;
				return (
					active.antigravityLastTerminalState === "idle" &&
					!hasActiveAntigravityNativeBackgroundWork(active.antigravityNativeBackgroundWorkObservation)
				);
			},
			recordSilentIdleCompactionCompleted: (taskId, contextTokensAfter, observedAtMs) => {
				this.recordMainAgentConversationModelRequestDispatch(
					taskId,
					"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
					contextTokensAfter ?? undefined,
					observedAtMs,
				);
				this.recordEffectiveAgentConversationActivity(taskId, {
					observedAtMs,
					evidenceKind: "agent_lifecycle_hook_event",
					activityKind: "context_compaction",
					eventId: `idle-compaction:${taskId}:${observedAtMs}`,
				});
			},
		};
	}

	// 压缩完成（PostCompact）的观测入口
	recordMainAgentConversationModelRequestDispatch(
		taskId: string,
		evidenceKind: RuntimeMainAgentConversationModelRequestDispatchEvidenceKind,
		// 仅手动压缩完成且 harness 报了压缩后上下文大小时传（见 schema 注释）。
		mainAgentConversationContextTokenCountAfterCompactionReportedByHarness?: number,
		// hook 的捕获时刻（spool 晚送达时早于此刻）。
		observedAtMs: number = now(),
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		const previousObservation = entry.summary.lastAgentConversationPromptCacheReferenceObservation ?? null;
		const summary = updateSummary(entry, {
			lastAgentConversationPromptCacheReferenceObservation: {
				observedAtMs: Math.min(observedAtMs, now()),
				evidenceKind,
				...(mainAgentConversationContextTokenCountAfterCompactionReportedByHarness !== undefined
					? { mainAgentConversationContextTokenCountAfterCompactionReportedByHarness }
					: {}),
			},
		});
		if (summary.lastAgentConversationPromptCacheReferenceObservation === previousObservation) {
			return cloneSummary(summary);
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	private recordLastConversationProgressObservation(
		taskId: string,
		observation: RuntimeLastConversationProgressObservation,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		return this.recordEffectiveAgentConversationActivity(taskId, {
			...observation,
			activityKind: "agent_output",
		});
	}

	// 回退可复用较小的步号，旧分支的缓存水位和用量均不再适用。
	invalidateContextAfterRewind(taskId: string, incarnation: string | null, nativeSessionId: string): void {
		const entry = this.entries.get(taskId);
		if (
			!entry ||
			(entry.summary.runtimeSessionIncarnationId ?? null) !== incarnation ||
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== nativeSessionId
		)
			return;
		if (!entry.summary.contextUsage && !entry.summary.lastAgentConversationPromptCacheReferenceObservation) return;
		this.emitSummary(
			updateSummary(
				entry,
				{ contextUsage: undefined, lastAgentConversationPromptCacheReferenceObservation: null },
				entry.summary.updatedAt,
			),
		);
	}

	recordContextUsage(
		taskId: string,
		incarnation: string | null,
		nativeSessionId: string,
		usage: RuntimeTaskSessionSummary["contextUsage"],
	): void {
		const entry = this.entries.get(taskId);
		if (
			!entry ||
			(entry.summary.runtimeSessionIncarnationId ?? null) !== incarnation ||
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== nativeSessionId ||
			(entry.summary.taskConversationSessionMetadata?.taskConversationSessionRole ?? "main") !== "main"
		)
			return;
		const previous = entry.summary.contextUsage;
		if (
			previous?.usedTokens === usage?.usedTokens &&
			previous?.windowTokens === usage?.windowTokens &&
			previous?.recovery === usage?.recovery &&
			previous?.source === usage?.source
		)
			return;
		this.emitSummary(updateSummary(entry, { contextUsage: usage }, entry.summary.updatedAt));
	}

	// 原生转录基线与增量共用此入口，只更新缓存参考，不重放历史活动或改变回合。
	recordAntigravityPromptCacheReference(
		taskId: string,
		runtimeSessionIncarnationId: string | null,
		reference: RuntimeLastAgentConversationPromptCacheReferenceObservation,
	): void {
		const entry = this.entries.get(taskId);
		if (
			!entry ||
			(entry.summary.runtimeSessionIncarnationId ?? null) !== runtimeSessionIncarnationId ||
			entry.summary.agentId !== "antigravity" ||
			entry.summary.agentNativeConversationSessionIdentity?.sourceAgentId !== "antigravity" ||
			entry.summary.agentNativeConversationSessionIdentity.nativeSessionId !==
				reference.antigravityNativeResponse?.nativeSessionId
		)
			return;
		const previous = entry.summary.lastAgentConversationPromptCacheReferenceObservation ?? null;
		const next = selectLatestAntigravityNativePromptCacheReference(previous, reference);
		if (next === previous) return;
		const updated = updateSummary(entry, { lastAgentConversationPromptCacheReferenceObservation: next });
		if (updated.lastAgentConversationPromptCacheReferenceObservation !== previous) this.emitSummary(updated);
	}

	// 各证据适配器汇入同一活动字段；原生观察器在调用前、这里在落定前分别核对会话身份。
	recordEffectiveAgentConversationActivity(
		taskId: string,
		observation: RuntimeLastEffectiveAgentConversationActivityObservation,
		nativeAgentResponse?: {
			nativeAgentResponsePromptCacheReferenceObservation?: RuntimeLastAgentConversationPromptCacheReferenceObservation;
			nativeAgentResponseAcceptedUserInputEventId?: string;
		},
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) return null;
		if (
			observation.nativeSessionId &&
			observation.nativeSessionId !== entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId
		)
			return cloneSummary(entry.summary);
		const previousObservation = entry.summary.lastEffectiveAgentConversationActivityObservation;
		const previousCacheReference = entry.summary.lastAgentConversationPromptCacheReferenceObservation;
		const submittedRequest = entry.active
			? this.promptCacheRequestSubmissionReferenceByActiveProcess.get(entry.active)
			: undefined;
		const correlatedRequestAtMs =
			submittedRequest?.acceptedNativeUserInputEventId !== undefined &&
			submittedRequest.acceptedNativeUserInputEventId ===
				nativeAgentResponse?.nativeAgentResponseAcceptedUserInputEventId &&
			submittedRequest.nativeConversationIdentity ===
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entry.summary)
				? submittedRequest.attemptedAtMs
				: undefined;
		const cacheReference =
			correlatedRequestAtMs !== undefined
				? {
						observedAtMs: correlatedRequestAtMs,
						evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate" as const,
					}
				: nativeAgentResponse?.nativeAgentResponsePromptCacheReferenceObservation;
		if (entry.active && observation.observedAtMs >= entry.active.terminalSessionIncarnationSpawnedAtEpochMs) {
			entry.active.establishedProgressInThisIncarnation = true;
		}
		const summary = updateSummary(
			entry,
			recordEffectiveAgentConversationActivityPatch(
				{
					observedAtMs: observation.observedAtMs,
					activityKind: observation.activityKind,
					evidenceKind: observation.evidenceKind,
					...(observation.eventId ? { eventId: observation.eventId } : {}),
					...(observation.nativeSessionId ? { nativeSessionId: observation.nativeSessionId } : {}),
				},
				cacheReference,
			),
		);
		if (
			summary.lastEffectiveAgentConversationActivityObservation === previousObservation &&
			summary.lastAgentConversationPromptCacheReferenceObservation === previousCacheReference
		)
			return cloneSummary(summary);
		this.emitSummary(summary);
		const coordinator = this.automaticFailureContinuationCoordinators.get(taskId);
		const acceptedActivity = summary.lastEffectiveAgentConversationActivityObservation;
		if (
			coordinator &&
			acceptedActivity &&
			acceptedActivity !== previousObservation &&
			["agent_output", "tool_activity", "context_compaction"].includes(acceptedActivity.activityKind) &&
			["agent_lifecycle_hook_event", "structured_agent_session_event", "persisted_agent_transcript"].includes(
				acceptedActivity.evidenceKind,
			)
		)
			coordinator.observeProgress(acceptedActivity.observedAtMs);
		const retry = coordinator ? null : entry.summary.connectionRetry;
		if (
			retry &&
			acceptedActivity &&
			acceptedActivity !== previousObservation &&
			acceptedActivity.observedAtMs > retry.firstErrorAt &&
			["agent_output", "tool_activity", "context_compaction"].includes(acceptedActivity.activityKind) &&
			["agent_lifecycle_hook_event", "structured_agent_session_event", "persisted_agent_transcript"].includes(
				acceptedActivity.evidenceKind,
			)
		) {
			const active = entry.active;
			const ctx = this.buildOutputReactionContext(entry, "");
			if (active?.outputReactionEngine && active.outputReactionSession && ctx) {
				active.outputReactionEngine.onEffectiveAgentConversationActivity(
					ctx,
					active.outputReactionSession,
					this.buildOutputReactionActions(taskId),
					acceptedActivity,
				);
			} else this.applyConnectionRetryState(taskId, null);
		}
		return cloneSummary(entry.summary);
	}

	markAgentConversationPromptSubmissionPending(
		taskId: string,
		attemptedAtMs: number = now(),
		context: {
			source: "harness_submit_hook" | "programmatic_submission";
			submittedPromptText?: string;
			submittedPromptTextNormalization?: RuntimeSubmittedPromptTextNormalization;
		} = {
			source: "harness_submit_hook",
		},
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		const incarnation = entry?.summary.runtimeSessionIncarnationId;
		if (!entry || !incarnation) return entry ? cloneSummary(entry.summary) : null;
		if (!Number.isFinite(attemptedAtMs) || attemptedAtMs < (entry.summary.startedAt ?? 0))
			return cloneSummary(entry.summary);
		const current = entry.summary.agentConversationPromptSubmissionAcceptance;
		const submittedPromptTextNormalization =
			context.source === "harness_submit_hook"
				? (context.submittedPromptTextNormalization ?? "collapse_all_whitespace")
				: "preserve_internal_whitespace";
		const automatic = entry.active && automaticPasteSubmissionReceiptByActiveProcess.get(entry.active);
		const receipt =
			automatic && this.codexPlanStartupReceipts.has(automatic)
				? automatic
				: entry.active?.programmaticDeliveryReceipt;
		if (
			current?.status !== "accepted" &&
			current?.submissionSource === "programmatic_submission" &&
			context.source === "harness_submit_hook" &&
			receipt?.phase === "awaiting_submit_confirmation" &&
			(context.submittedPromptText !== undefined
				? doesNativeSubmittedPromptTextMatchExpectedSha256(
						context.submittedPromptText,
						submittedPromptSha256(receipt.promptText, submittedPromptTextNormalization),
						{
							agentId: entry.summary.agentId,
							normalization: submittedPromptTextNormalization,
						},
					)
				: (entry.active?.lastUserInputAt ?? 0) < current.attemptedAtMs)
		)
			return cloneSummary(entry.summary);

		if (
			current?.runtimeSessionIncarnationId === incarnation &&
			(attemptedAtMs <= current.attemptedAtMs ||
				(current.status === "accepted" && attemptedAtMs <= (current.confirmedAtMs ?? current.attemptedAtMs)))
		)
			return cloneSummary(entry.summary);
		if (
			entry.active &&
			current?.status === "accepted" &&
			current.eventId &&
			current.nativeSessionId &&
			current.runtimeSessionIncarnationId === incarnation
		) {
			// 接管时内存集合可能尚未建立；替换已持久化的 marker 前保留其接受身份。
			this.rememberAcceptedAgentConversationInputEventIdentity(entry.active, {
				eventId: current.eventId,
				nativeSessionId: current.nativeSessionId,
				runtimeSessionIncarnationId: current.runtimeSessionIncarnationId,
			});
		}
		const summary = updateSummary(entry, {
			agentConversationPromptSubmissionAcceptance: {
				status: "pending",
				attemptedAtMs,
				submissionId: randomUUID(),
				submissionSource: context.source,
				submittedPromptTextNormalization,
				...(context.submittedPromptText !== undefined
					? {
							submittedPromptSha256: submittedPromptSha256(
								context.submittedPromptText,
								submittedPromptTextNormalization,
							),
						}
					: {}),
				...(entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId
					? { nativeSessionId: entry.summary.agentNativeConversationSessionIdentity.nativeSessionId }
					: {}),
				...(current?.status === "accepted" && current.eventId
					? { predecessorAcceptedEventId: current.eventId }
					: {}),
				runtimeSessionIncarnationId: incarnation,
			},
		});
		this.emitSummary(summary);
		// 超时仅改变可见确认状态，不重投输入，不宣称 harness 拒绝了输入。
		const timer = setTimeout(() => {
			const currentEntry = this.entries.get(taskId);
			const acceptance = currentEntry?.summary.agentConversationPromptSubmissionAcceptance;
			if (
				currentEntry?.summary.runtimeSessionIncarnationId !== incarnation ||
				acceptance?.status !== "pending" ||
				acceptance.attemptedAtMs !== attemptedAtMs
			)
				return;
			this.emitSummary(
				updateSummary(currentEntry, {
					agentConversationPromptSubmissionAcceptance: { ...acceptance, status: "unconfirmed" },
				}),
			);
		}, 15_000);
		timer.unref();
		return cloneSummary(summary);
	}

	// 历史补证只更新接受事实；不结算 Queue 回执、不交接主会话、不改变回合/活动/缓存计时。
	reconcileAgentConversationPromptSubmissionAcceptance(
		taskId: string,
		result: CodexPromptSubmissionAcceptanceReconciliation,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		const current = entry?.summary.agentConversationPromptSubmissionAcceptance;
		if (
			!entry ||
			!current ||
			current.status === "accepted" ||
			current.attemptedAtMs !== result.attemptedAtMs ||
			current.submissionId !== result.submissionId ||
			current.runtimeSessionIncarnationId !== result.runtimeSessionIncarnationId ||
			entry.summary.runtimeSessionIncarnationId !== result.runtimeSessionIncarnationId ||
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== result.nativeSessionId
		)
			return null;
		const summary = updateSummary(entry, {
			agentConversationPromptSubmissionAcceptance: {
				...current,
				status: result.accepted ? "accepted" : now() >= current.attemptedAtMs + 15_000 ? "unconfirmed" : "pending",
				verification: result.verification,
				...(result.accepted
					? {
							acceptedByHistoricalReconciliation: true,
							eventId: result.accepted.eventId,
							confirmedAtMs: result.accepted.acceptedAtMs,
							nativeSessionId: result.nativeSessionId,
						}
					: {}),
			},
		});
		if (result.accepted && entry.active)
			this.rememberAcceptedAgentConversationInputEventIdentity(entry.active, {
				eventId: result.accepted.eventId,
				nativeSessionId: result.nativeSessionId,
				runtimeSessionIncarnationId: result.runtimeSessionIncarnationId,
			});
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	private recordDeferredSystemPromptAcceptance(
		entry: SessionEntry,
		accepted: { observedAtMs: number; submittedPromptText?: string },
	): boolean {
		const active = entry.active;
		if (!active) return false;
		const deferred = this.deferredSystemPromptByActiveProcess.get(active);
		if (!deferred) return false;
		const snapshot = entry.summary.sessionSystemPromptSnapshot;
		const effectiveFirstSubmitAtMs =
			deferred.firstSubmitAtMs == null
				? null
				: entry.summary.agentId === "antigravity"
					? alignEpochMsFloorToAntigravitySecondPrecision(deferred.firstSubmitAtMs)
					: deferred.firstSubmitAtMs;
		if (
			effectiveFirstSubmitAtMs == null ||
			accepted.observedAtMs < effectiveFirstSubmitAtMs ||
			snapshot?.append.status !== "awaiting_user_prompt" ||
			!areSubmittedPromptTextsEqualForReceiptConfirmation(accepted.submittedPromptText, deferred.promptText, {
				agentId: entry.summary.agentId,
			})
		)
			return false;
		this.deferredSystemPromptByActiveProcess.delete(active);
		const summary = updateSummary(entry, {
			sessionSystemPromptSnapshot: { ...snapshot, append: { ...snapshot.append, status: "handed_to_harness" } },
		});
		const workspaceId = entry.restartRequest?.kind === "task" ? entry.restartRequest.request.workspaceId : undefined;
		if (workspaceId)
			void persistHandedToHarnessSystemPromptSnapshot(workspaceId, summary).catch((error: unknown) =>
				reportSuppressedFailure("session-manager.persist-system-prompt-acceptance", error),
			);
		deferred.commitRelationReceipt?.();
		return true;
	}

	// 观察器首次建立转录基线时，argv 首发（或刚登记的卡片候选）往往已经写进转录——基线只记位置不发事件，
	// 这些接受事实于是永远等不到实时边沿（实测 Claude 启动首发全部记为 5 分钟后过期）。这里只做事实补证：
	// 结算本代启动首发回执、按唯一正文补证当前卡片候选；不发布接受边沿、不改回合、不动 Queue 调度。
	reconcileAcceptedAgentConversationInputsAlreadyPresentWhenActivityBaselineWasEstablished(
		taskId: string,
		input: {
			runtimeSessionIncarnationId: string;
			nativeSessionId: string;
			acceptedUserInputs: readonly {
				eventId?: string;
				observedAtMs: number;
				submittedPromptText?: string;
				acceptedNativeAgentTurnIsInProgress?: boolean;
			}[];
			// 基线窗口未覆盖本代全部记录时，只能证明「存在」（启动首发），不能证明「唯一」（卡片候选）。
			baselineCoversWholeIncarnation?: boolean;
		},
	): void {
		const entry = this.entries.get(taskId);
		if (
			!entry?.active ||
			entry.summary.runtimeSessionIncarnationId !== input.runtimeSessionIncarnationId ||
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== input.nativeSessionId
		)
			return;
		const rawIncarnationStartedAtMs = entry.summary.startedAt ?? Number.POSITIVE_INFINITY;
		const incarnationStartedAtMs =
			entry.summary.agentId === "antigravity" && Number.isFinite(rawIncarnationStartedAtMs)
				? alignEpochMsFloorToAntigravitySecondPrecision(rawIncarnationStartedAtMs)
				: rawIncarnationStartedAtMs;
		const acceptedUserInputs = input.acceptedUserInputs.filter(
			(
				accepted,
			): accepted is {
				eventId: string;
				observedAtMs: number;
				submittedPromptText?: string;
				acceptedNativeAgentTurnIsInProgress?: boolean;
			} => typeof accepted.eventId === "string" && accepted.observedAtMs >= incarnationStartedAtMs,
		);
		if (acceptedUserInputs.some((accepted) => this.recordDeferredSystemPromptAcceptance(entry, accepted)))
			this.emitSummary(entry.summary);
		const managedStartup = this.managedArgumentStartupDeliveryByTaskId.get(taskId);
		if (
			managedStartup &&
			managedStartup.runtimeSessionIncarnationId === input.runtimeSessionIncarnationId &&
			acceptedUserInputs.some((accepted) =>
				areSubmittedPromptTextsEqualForReceiptConfirmation(accepted.submittedPromptText, managedStartup.text, {
					agentId: entry.summary.agentId,
				}),
			)
		) {
			const startupAcceptance = acceptedUserInputs.find((accepted) =>
				areSubmittedPromptTextsEqualForReceiptConfirmation(accepted.submittedPromptText, managedStartup.text, {
					agentId: entry.summary.agentId,
				}),
			);
			if (startupAcceptance)
				this.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(
					taskId,
					startupAcceptance.eventId,
				);
			this.managedArgumentStartupDeliveryByTaskId.delete(taskId);
			settleManagedTaskPromptDeliveryWithoutBlocking(managedStartup.handle, {
				...(startupAcceptance
					? {
							nativeInputAcceptance: {
								nativeSessionId: input.nativeSessionId,
								eventId: startupAcceptance.eventId,
							},
						}
					: {}),
				status: "delivered_and_submit_confirmed",
				reason: null,
			});
		}
		const pendingReceipt = resolveTerminalSubmissionProgrammaticDeliveryReceipt(entry.active);
		if (
			pendingReceipt?.phase === "awaiting_submit_confirmation" &&
			pendingReceipt.firstSubmitCarriageReturnAtEpochMs !== undefined &&
			pendingReceipt.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn ===
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entry.summary)
		) {
			// 与实时确认路径保持同一前驱不变量：必须排除写 CR 前已见过的旧消息与已认领/已消费事件；
			// Claude 首次提交才建转录时，要求基线覆盖整代且仅有这一条原生输入。
			const capturedNativeCursor = pendingReceipt.nativeConversationActivityCursorImmediatelyBeforeSubmit;
			const hasTrustedPredecessorCursor = capturedNativeCursor !== null && capturedNativeCursor !== undefined;
			const allowsEmptyComposerFirstConversation =
				pendingReceipt.attachedToFirstObservedAntigravityConversation === true;
			const firstClaudeInput =
				pendingReceipt.claudeTranscriptAbsentBeforeFirstSubmit &&
				input.baselineCoversWholeIncarnation === true &&
				input.acceptedUserInputs.length === 1 &&
				!this.recentlyAcceptedAgentConversationInputEventIdentitiesByActiveProcess.has(entry.active);
			// 有了首批输入，缺失文件这份证据便已用过，即使它们与投递不匹配也不能让后来的同文输入冒领。
			if (pendingReceipt.claudeTranscriptAbsentBeforeFirstSubmit && input.acceptedUserInputs.length)
				pendingReceipt.claudeTranscriptAbsentBeforeFirstSubmit = false;
			if (hasTrustedPredecessorCursor || allowsEmptyComposerFirstConversation || firstClaudeInput) {
				const rawSubmittedAtMs = pendingReceipt.firstSubmitCarriageReturnAtEpochMs;
				const effectiveSubmittedAtMs =
					entry.summary.agentId === "antigravity"
						? alignEpochMsFloorToAntigravitySecondPrecision(rawSubmittedAtMs)
						: rawSubmittedAtMs;
				const recentAcceptedKeys = this.recentlyAcceptedAgentConversationInputEventIdentitiesByActiveProcess.get(
					entry.active,
				);
				const matchingReceiptAcceptance = acceptedUserInputs.find((accepted) => {
					if (accepted.observedAtMs < effectiveSubmittedAtMs) return false;
					if (hasTrustedPredecessorCursor && capturedNativeCursor.seenEventIds.includes(accepted.eventId))
						return false;
					if (this.isAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, accepted.eventId))
						return false;
					const acceptedEventIdentityKey = JSON.stringify([
						input.runtimeSessionIncarnationId,
						input.nativeSessionId,
						accepted.eventId,
					]);
					if (recentAcceptedKeys?.has(acceptedEventIdentityKey)) return false;
					return areSubmittedPromptTextsEqualForReceiptConfirmation(
						accepted.submittedPromptText,
						pendingReceipt.promptText,
						{ agentId: entry.summary.agentId },
					);
				});
				if (matchingReceiptAcceptance) {
					pendingReceipt.nativeInputAcceptance = {
						nativeSessionId: input.nativeSessionId,
						eventId: matchingReceiptAcceptance.eventId,
					};
					this.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(
						taskId,
						matchingReceiptAcceptance.eventId,
					);
					this.rememberAcceptedAgentConversationInputEventIdentity(entry.active, {
						eventId: matchingReceiptAcceptance.eventId,
						nativeSessionId: input.nativeSessionId,
						runtimeSessionIncarnationId: input.runtimeSessionIncarnationId,
					});
					clearSubmitConfirmTimer(entry.active);
					entry.active.submitConfirmGeneration += 1;
					settleOwnedProgrammaticDeliveryReceipt(
						entry.active,
						pendingReceipt,
						pendingReceipt.queuedBehindActiveAgentTurn ||
							(entry.summary.agentId === "claude" &&
								matchingReceiptAcceptance.acceptedNativeAgentTurnIsInProgress)
							? "delivered_queued_behind_active_agent_turn"
							: "delivered_and_submit_confirmed",
						null,
					);
				}
			}
		}
		const candidate = entry.summary.agentConversationPromptSubmissionAcceptance;
		if (
			input.baselineCoversWholeIncarnation !== true ||
			!candidate ||
			candidate.status === "accepted" ||
			!candidate.submittedPromptSha256 ||
			candidate.runtimeSessionIncarnationId !== input.runtimeSessionIncarnationId
		)
			return;
		const expectedPromptSha256 = candidate.submittedPromptSha256;
		const normalization = candidate.submittedPromptTextNormalization ?? "preserve_internal_whitespace";
		const matches = acceptedUserInputs.filter(
			(accepted) =>
				accepted.submittedPromptText !== undefined &&
				// 前置 hook 可能晚于原生记录登记候选；给几秒余量，但不接受明显更早的同正文旧输入。
				accepted.observedAtMs >=
					candidate.attemptedAtMs - ACCEPTED_INPUT_BASELINE_EVIDENCE_PRECEDING_CANDIDATE_TOLERANCE_MS &&
				doesNativeSubmittedPromptTextMatchExpectedSha256(accepted.submittedPromptText, expectedPromptSha256, {
					agentId: entry.summary.agentId,
					normalization,
				}),
		);
		// 多条同正文无法分辨哪条对应本候选：保持未知，交给既有的 15 秒提示。
		const [accepted] = matches;
		if (matches.length !== 1 || !accepted) return;
		this.reconcileAgentConversationPromptSubmissionAcceptance(taskId, {
			attemptedAtMs: candidate.attemptedAtMs,
			...(candidate.submissionId ? { submissionId: candidate.submissionId } : {}),
			nativeSessionId: input.nativeSessionId,
			runtimeSessionIncarnationId: input.runtimeSessionIncarnationId,
			verification: {
				checkedAtMs: now(),
				submittedPromptTextNormalization: normalization,
				nextCheckAtMs: null,
				consecutiveUnchangedCheckCount: 0,
				reason: "native_acceptance_verified",
			},
			accepted: { eventId: accepted.eventId, acceptedAtMs: accepted.observedAtMs },
		});
	}

	// 由投递回执认领的原生接受事件（见 acceptedInputEventIdsAttributedToKanbanDeliveryReceiptsByActiveProcess）。
	rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(
		taskId: string,
		eventId: string,
		displayText?: string,
	): void {
		const active = this.entries.get(taskId)?.active;
		if (!active) return;
		let attributed = this.acceptedInputEventIdsAttributedToKanbanDeliveryReceiptsByActiveProcess.get(active);
		if (!attributed) {
			attributed = new Map();
			this.acceptedInputEventIdsAttributedToKanbanDeliveryReceiptsByActiveProcess.set(active, attributed);
		}
		attributed.set(eventId, displayText ?? attributed.get(eventId));
		if (attributed.size > MAX_RECENTLY_ACCEPTED_AGENT_CONVERSATION_INPUT_EVENT_IDENTITIES_PER_ACTIVE_PROCESS) {
			const oldest = attributed.keys().next().value;
			if (oldest !== undefined) attributed.delete(oldest);
		}
	}

	// 排队的程序化长消息投递前：入队之后同一会话里是否已有人工送达了同一内容（全文、子串或近似匹配）。
	// 已被 Kanban 回执认领的输入不算——那是 Kanban 自己的投递，不是人工补投。
	findHumanNativeInputAlreadyDeliveringQueuedProgrammaticPrompt(
		taskId: string,
		input: {
			text: string;
			acceptedNotBeforeMs: number;
			runtimeSessionIncarnationId: string;
			// 同会话里其他 Kanban 投递的正文：与之全文相同的原生输入多半是 Kanban 自己送的（归属标记漏标时的兜底）。
			otherKanbanDeliveryTexts?: readonly string[];
		},
	): { eventId: string; observedAtMs: number; matchKind: PromptDraftUserPromptMatchKind } | null {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!active || entry.summary.runtimeSessionIncarnationId !== input.runtimeSessionIncarnationId) return null;
		const recent = this.recentlyAcceptedNativeInputsForProgrammaticDeliveryDedupeByActiveProcess.get(active) ?? [];
		const otherKanbanDeliveryTexts = new Set(
			(input.otherKanbanDeliveryTexts ?? []).map((text) => normalizePromptTextForUsageMatching(text)),
		);
		for (const accepted of [...recent].reverse()) {
			if (
				accepted.observedAtMs < input.acceptedNotBeforeMs ||
				this.isAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, accepted.eventId) ||
				otherKanbanDeliveryTexts.has(normalizePromptTextForUsageMatching(accepted.submittedPromptText))
			)
				continue;
			const matchKind = matchPromptDraftAgainstSubmittedUserPrompt(input.text, accepted.submittedPromptText);
			if (matchKind) return { eventId: accepted.eventId, observedAtMs: accepted.observedAtMs, matchKind };
		}
		return null;
	}

	isAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId: string, eventId: string): boolean {
		const active = this.entries.get(taskId)?.active;
		return active
			? this.acceptedInputEventIdsAttributedToKanbanDeliveryReceiptsByActiveProcess.get(active)?.has(eventId) ===
					true
			: false;
	}

	private rememberAcceptedAgentConversationInputEventIdentity(
		active: ActiveProcessState,
		identity: { eventId: string; nativeSessionId: string; runtimeSessionIncarnationId: string },
	): void {
		let acceptedEventIdentities =
			this.recentlyAcceptedAgentConversationInputEventIdentitiesByActiveProcess.get(active);
		if (!acceptedEventIdentities) {
			acceptedEventIdentities = new Set<string>();
			this.recentlyAcceptedAgentConversationInputEventIdentitiesByActiveProcess.set(active, acceptedEventIdentities);
		}
		acceptedEventIdentities.add(
			JSON.stringify([identity.runtimeSessionIncarnationId, identity.nativeSessionId, identity.eventId]),
		);
		if (
			acceptedEventIdentities.size >
			MAX_RECENTLY_ACCEPTED_AGENT_CONVERSATION_INPUT_EVENT_IDENTITIES_PER_ACTIVE_PROCESS
		) {
			const oldestIdentity = acceptedEventIdentities.values().next().value;
			if (oldestIdentity !== undefined) acceptedEventIdentities.delete(oldestIdentity);
		}
	}

	// 调用方已经持久核验完整输入 hook 与同代际后续处理事件；这里只结算完全相同正文的在途回执。
	confirmHandoverInputAcceptedFromCorrelatedProcessingHooks(
		taskId: string,
		evidence: { runtimeSessionIncarnationId: string; promptSha256: string },
	): void {
		const entry = this.entries.get(taskId);
		if (
			!entry?.active ||
			(entry.summary.agentId !== "droid" && entry.summary.agentId !== "kiro") ||
			entry.summary.runtimeSessionIncarnationId !== evidence.runtimeSessionIncarnationId
		)
			return;
		const receipt = resolveTerminalSubmissionProgrammaticDeliveryReceipt(entry.active);
		if (
			receipt?.phase !== "awaiting_submit_confirmation" ||
			createHash("sha256").update(receipt.promptText).digest("hex") !== evidence.promptSha256
		)
			return;
		clearSubmitConfirmTimer(entry.active);
		entry.active.submitConfirmGeneration++;
		settleActiveProgrammaticDeliveryOnlyWhenAwaitingSubmitConfirmation(
			entry.active,
			receipt.queuedBehindActiveAgentTurn
				? "delivered_queued_behind_active_agent_turn"
				: "delivered_and_submit_confirmed",
			null,
		);
	}

	confirmAcceptedAgentConversationInput(
		taskId: string,
		input: {
			observedAtMs: number;
			eventId: string;
			nativeSessionId: string;
			runtimeSessionIncarnationId: string;
			submittedPromptText?: string;
			acceptedNativeAgentTurnIsInProgress?: boolean;
			acceptedNativeAgentTurnHasModelResponse?: boolean;
			acceptanceEvidenceKind?: "native_user_prompt_acceptance" | "agent_lifecycle_hook_event";
			observedSubmissionAttemptedAtMs?: number | null;
			observedSubmissionId?: string;
		},
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (
			!entry?.active ||
			entry.summary.runtimeSessionIncarnationId !== input.runtimeSessionIncarnationId ||
			entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== input.nativeSessionId
		)
			return null;
		const effectiveSessionStartedAtMs =
			entry.summary.agentId === "antigravity" && typeof entry.summary.startedAt === "number"
				? alignEpochMsFloorToAntigravitySecondPrecision(entry.summary.startedAt)
				: (entry.summary.startedAt ?? 0);
		if (
			!Number.isFinite(input.observedAtMs) ||
			input.observedAtMs < effectiveSessionStartedAtMs ||
			input.observedAtMs > now() + 60_000
		)
			return null;
		const candidate = entry.summary.agentConversationPromptSubmissionAcceptance;
		if (
			input.observedSubmissionAttemptedAtMs !== undefined &&
			candidate?.status !== "accepted" &&
			candidate &&
			(candidate.attemptedAtMs !== input.observedSubmissionAttemptedAtMs ||
				candidate.submissionId !== input.observedSubmissionId)
		)
			return null;

		// 有损摘要必须先扫描历史证明唯一，不能由单个实时事件冒领空白不同的输入。
		const nativeInputMatchesPendingSubmission =
			!(entry.summary.agentId === "codex" && requiresLegacyHookPromptTextNormalizationReconciliation(candidate)) &&
			!(
				candidate &&
				candidate.status !== "accepted" &&
				candidate.submittedPromptSha256 &&
				(input.submittedPromptText === undefined ||
					!doesNativeSubmittedPromptTextMatchExpectedSha256(
						input.submittedPromptText,
						candidate.submittedPromptSha256,
						{
							agentId: entry.summary.agentId,
							normalization: candidate.submittedPromptTextNormalization ?? "preserve_internal_whitespace",
						},
					))
			);

		const managedStartup = this.managedArgumentStartupDeliveryByTaskId.get(taskId);
		if (
			managedStartup &&
			managedStartup.runtimeSessionIncarnationId === input.runtimeSessionIncarnationId &&
			areSubmittedPromptTextsEqualForReceiptConfirmation(input.submittedPromptText, managedStartup.text, {
				agentId: entry.summary.agentId,
			})
		) {
			this.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, input.eventId);
			this.managedArgumentStartupDeliveryByTaskId.delete(taskId);
			settleManagedTaskPromptDeliveryWithoutBlocking(managedStartup.handle, {
				nativeInputAcceptance: { nativeSessionId: input.nativeSessionId, eventId: input.eventId },
				status: "delivered_and_submit_confirmed",
				reason: null,
			});
		}
		const previous = entry.summary.agentConversationPromptSubmissionAcceptance;
		const acceptedEventIdentityKey = JSON.stringify([
			input.runtimeSessionIncarnationId,
			input.nativeSessionId,
			input.eventId,
		]);
		if (
			this.recentlyAcceptedAgentConversationInputEventIdentitiesByActiveProcess
				.get(entry.active)
				?.has(acceptedEventIdentityKey) ||
			(previous?.status === "accepted" &&
				previous.eventId === input.eventId &&
				previous.nativeSessionId === input.nativeSessionId &&
				previous.runtimeSessionIncarnationId === input.runtimeSessionIncarnationId)
		)
			return cloneSummary(entry.summary);
		this.recordDeferredSystemPromptAcceptance(entry, input);
		this.cancelRequestedTaskSessionResumeWaitingForNativeConversationIdentity(entry);
		const receipt = resolveTerminalSubmissionProgrammaticDeliveryReceipt(entry.active);
		const capturedNativeCursor = receipt?.nativeConversationActivityCursorImmediatelyBeforeSubmit;
		const isNewMessageAfterCapturedNativePredecessor =
			(capturedNativeCursor !== null &&
				capturedNativeCursor !== undefined &&
				!capturedNativeCursor.seenEventIds.includes(input.eventId)) ||
			receipt?.attachedToFirstObservedAntigravityConversation === true ||
			// 观察器有时先读到只有元数据的转录，第一条输入会走实时路径。
			(receipt?.claudeTranscriptAbsentBeforeFirstSubmit === true &&
				input.acceptanceEvidenceKind !== "agent_lifecycle_hook_event" &&
				!this.recentlyAcceptedAgentConversationInputEventIdentitiesByActiveProcess.has(entry.active) &&
				!this.isAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, input.eventId));
		const nativePromptMatchesReceipt = areSubmittedPromptTextsEqualForReceiptConfirmation(
			input.submittedPromptText,
			receipt?.promptText,
			{ agentId: entry.summary.agentId },
		);
		const effectiveReceiptSubmitAtMs =
			receipt?.firstSubmitCarriageReturnAtEpochMs === undefined
				? Number.POSITIVE_INFINITY
				: entry.summary.agentId === "antigravity"
					? alignEpochMsFloorToAntigravitySecondPrecision(receipt.firstSubmitCarriageReturnAtEpochMs)
					: receipt.firstSubmitCarriageReturnAtEpochMs;
		const inputMatchesPendingProgrammaticReceipt =
			receipt?.phase === "awaiting_submit_confirmation" &&
			this.codexPlanStartupReceipts.get(receipt)?.firstModalInputAtMs === undefined &&
			receipt.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn ===
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entry.summary) &&
			input.observedAtMs >= effectiveReceiptSubmitAtMs &&
			nativePromptMatchesReceipt &&
			isNewMessageAfterCapturedNativePredecessor;
		const correlatedRequestAtMs = inputMatchesPendingProgrammaticReceipt
			? receipt.firstSubmitCarriageReturnAtEpochMs
			: undefined;
		if (correlatedRequestAtMs !== undefined)
			this.promptCacheRequestSubmissionReferenceByActiveProcess.set(entry.active, {
				attemptedAtMs: correlatedRequestAtMs,
				nativeConversationIdentity: buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(
					entry.summary,
				),
				acceptedNativeUserInputEventId: input.eventId,
			});
		// 原生接受记录可能晚于本轮 Stop 或后续 park 才被读到：保存事实与回执，已结束/未知回合不能重开当前回合。
		// Antigravity 的 created_at 仅精确到整秒：同秒内仅当存在晚于交棒时间的毫秒级程序化提交证据才视为新回合，
		// 否则按保守口径保留当前用户回合，防止 working → idle → 同秒迟到 USER_INPUT 把已结束卡片错误重开为 running。
		const userHandoff = entry.summary.lastAgentConversationUserHandoffObservation;
		const userHandoffPostdatesInput =
			userHandoff !== null &&
			userHandoff !== undefined &&
			(entry.summary.agentId === "antigravity"
				? (() => {
						const handoffSecondFloorMs = alignEpochMsFloorToAntigravitySecondPrecision(userHandoff.observedAtMs);
						if (handoffSecondFloorMs > input.observedAtMs) return true;
						if (input.observedAtMs > userHandoff.observedAtMs) return false;
						return !(correlatedRequestAtMs !== undefined && correlatedRequestAtMs > userHandoff.observedAtMs);
					})()
				: userHandoff.observedAtMs >= input.observedAtMs);
		const shouldPreserveCurrentTurnAfterAcceptedInput =
			input.acceptedNativeAgentTurnIsInProgress === false ||
			(resolveSessionFacets(entry.summary).turnOwner === "user" &&
				userHandoff !== null &&
				userHandoff !== undefined &&
				userHandoff.observedAtMs >= (entry.summary.startedAt ?? 0) &&
				userHandoffPostdatesInput);
		// 已结束回合的迟到接受只补证；真实新输入接受才使旧批次与在途错误核验失效。
		if (entry.summary.agentId === "codex" && !shouldPreserveCurrentTurnAfterAcceptedInput)
			this.codexModelCapacityErrorAcceptedTurnEventIdByActiveProcess.set(entry.active, input.eventId);
		const acceptedClaudeStartup =
			entry.summary.agentId === "claude" &&
			!shouldPreserveCurrentTurnAfterAcceptedInput &&
			entry.active.workspaceTrustBuffer !== null;
		if (acceptedClaudeStartup) this.finishClaudeWorkspaceTrust(entry.active);
		if (
			!shouldPreserveCurrentTurnAfterAcceptedInput &&
			entry.summary.awaitingDispatchedBackgroundWork &&
			(entry.summary.awaitingDispatchedBackgroundWork.owningCommandExecutionIds?.length ?? 0) === 0
		)
			this.unparkTaskSession(taskId);
		const attributed = this.acceptedInputEventIdsAttributedToKanbanDeliveryReceiptsByActiveProcess.get(entry.active);
		const confirmedDisplayText = attributed?.get(input.eventId);
		if (confirmedDisplayText !== undefined) attributed?.set(input.eventId, undefined);
		const submittedUserMessagePreview = (
			confirmedDisplayText ??
			(inputMatchesPendingProgrammaticReceipt ? receipt.displayText : undefined) ??
			input.submittedPromptText
		)?.trim();
		const summary = updateSummary(
			entry,
			{
				...(submittedUserMessagePreview && entry.summary.taskConversationSessionMetadata
					? {
							taskConversationSessionMetadata: {
								...entry.summary.taskConversationSessionMetadata,
								latestUserMessagePreview: submittedUserMessagePreview,
							},
						}
					: {}),
				...(!shouldPreserveCurrentTurnAfterAcceptedInput
					? {
							...buildTerminalFacetPatch(entry.summary, "running", {
								reviewReason: null,
								pid: entry.summary.pid,
								agentId: entry.summary.agentId,
							}),
							// 所属接受只解除本执行。没有剩余 owner 时，空数组不能再挡住无归属等待的清除。
							awaitingDispatchedBackgroundWork: entry.summary.awaitingDispatchedBackgroundWork ?? null,
							reviewReason: null,
						}
					: {}),
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: input.observedAtMs,
					eventId: input.eventId,
					nativeSessionId: input.nativeSessionId,
					evidenceKind: input.acceptanceEvidenceKind ?? "native_user_prompt_acceptance",
					activityKind: "accepted_user_input",
				},
				agentConversationPromptSubmissionAcceptance: !nativeInputMatchesPendingSubmission
					? previous
					: {
							...(previous && previous.status !== "accepted"
								? {
										submissionId: previous.submissionId,
										submissionSource: previous.submissionSource,
										submittedPromptSha256: previous.submittedPromptSha256,
										submittedPromptTextNormalization: previous.submittedPromptTextNormalization,
									}
								: {}),
							...(input.submittedPromptText &&
							!(previous && previous.status !== "accepted" && previous.submittedPromptSha256)
								? { submittedPromptSha256: submittedPromptSha256(input.submittedPromptText) }
								: {}),
							status: "accepted",
							attemptedAtMs:
								previous && previous.status !== "accepted" ? previous.attemptedAtMs : input.observedAtMs,
							confirmedAtMs: input.observedAtMs,
							eventId: input.eventId,
							nativeSessionId: input.nativeSessionId,
							runtimeSessionIncarnationId: input.runtimeSessionIncarnationId,
						},
				...(input.acceptedNativeAgentTurnHasModelResponse === true && correlatedRequestAtMs !== undefined
					? {
							lastAgentConversationPromptCacheReferenceObservation: {
								observedAtMs: correlatedRequestAtMs,
								evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate" as const,
							},
						}
					: {}),
			},
			now(),
			{ domainEventObservedAtEpochMs: input.observedAtMs },
		);
		if (acceptedClaudeStartup) this.publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId);
		this.rememberAcceptedAgentConversationInputEventIdentity(entry.active, input);
		if (input.submittedPromptText?.trim()) {
			const recent =
				this.recentlyAcceptedNativeInputsForProgrammaticDeliveryDedupeByActiveProcess.get(entry.active) ?? [];
			recent.push({
				eventId: input.eventId,
				observedAtMs: input.observedAtMs,
				submittedPromptText: input.submittedPromptText,
			});
			if (recent.length > MAX_RECENTLY_ACCEPTED_NATIVE_INPUTS_FOR_PROGRAMMATIC_DELIVERY_DEDUPE)
				recent.splice(0, recent.length - MAX_RECENTLY_ACCEPTED_NATIVE_INPUTS_FOR_PROGRAMMATIC_DELIVERY_DEDUPE);
			this.recentlyAcceptedNativeInputsForProgrammaticDeliveryDedupeByActiveProcess.set(entry.active, recent);
		}
		if (input.acceptedNativeAgentTurnIsInProgress !== false) {
			clearResumeSubstantiveGuard(entry.active);
			this.disarmRestorationContinuationGuard(taskId);
			this.invalidateCurrentWorkPhaseGoalAfterDeliveredUserPrompt(taskId, input.observedAtMs);
		}
		if (inputMatchesPendingProgrammaticReceipt && receipt) {
			receipt.nativeInputAcceptance = { nativeSessionId: input.nativeSessionId, eventId: input.eventId };
			this.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt(taskId, input.eventId);
			clearSubmitConfirmTimer(entry.active);
			entry.active.submitConfirmGeneration += 1;
			// Claude 的 queued_command 是「接收时 agent 正在回合中」的原生证据，比写入时的快照更准。
			const acceptedBehindActiveClaudeTurn =
				entry.summary.agentId === "claude" && input.acceptedNativeAgentTurnIsInProgress === true;
			settleActiveProgrammaticDeliveryOnlyWhenAwaitingSubmitConfirmation(
				entry.active,
				receipt.queuedBehindActiveAgentTurn || acceptedBehindActiveClaudeTurn
					? "delivered_queued_behind_active_agent_turn"
					: "delivered_and_submit_confirmed",
				null,
			);
		}
		this.emitSummary(entry.summary);
		return cloneSummary(summary);
	}

	// 这条 hook 投递是否已被本会话应用过（见 ActiveProcessState.recentlyAppliedHookEventDeliveryIdempotencyKeys）。
	// 会话不在运行（无 active）时没有记忆，一律视为未应用——那时也不会有 spool 重放。
	hasAppliedHookEventDeliveryIdempotencyKey(taskId: string, hookEventDeliveryIdempotencyKey: string): boolean {
		return (
			this.entries
				.get(taskId)
				?.active?.recentlyAppliedHookEventDeliveryIdempotencyKeys.includes(hookEventDeliveryIdempotencyKey) === true
		);
	}

	// 记下一条已应用的 hook 投递。publishImmediately：生命周期事件立即推接管记录，把「已应用却没来得及告诉 host」
	// 的窗口压到一次 socket 写；高频的 activity 走去抖推送（重复应用一次 activity 只是元数据被同值覆盖）。
	rememberAppliedHookEventDeliveryIdempotencyKey(
		taskId: string,
		hookEventDeliveryIdempotencyKey: string,
		options: { publishAdoptionRecordImmediately: boolean },
	): void {
		const active = this.entries.get(taskId)?.active;
		if (!active || active.recentlyAppliedHookEventDeliveryIdempotencyKeys.includes(hookEventDeliveryIdempotencyKey)) {
			return;
		}
		active.recentlyAppliedHookEventDeliveryIdempotencyKeys.push(hookEventDeliveryIdempotencyKey);
		if (
			active.recentlyAppliedHookEventDeliveryIdempotencyKeys.length >
			MAX_RECENTLY_APPLIED_HOOK_EVENT_DELIVERY_IDEMPOTENCY_KEYS
		) {
			active.recentlyAppliedHookEventDeliveryIdempotencyKeys.shift();
		}
		if (options.publishAdoptionRecordImmediately) {
			this.publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId);
		} else {
			this.scheduleTerminalSessionAdoptionRecordPublication(taskId);
		}
	}

	transitionToRunning(
		taskId: string,
		options?: { userInitiatedResume?: boolean; domainEventTiming?: SummaryWriteDomainEventTiming },
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		const before = entry.summary;
		let summary = this.applySessionEvent(entry, { type: "hook.to_in_progress" }, options?.domainEventTiming);
		// 状态机翻 running 无条件；但 resume substantive guard 只在「用户真·继续」时解除——
		// 仅源自 UserPromptSubmit 的 to_in_progress 才算，PostToolUse 等自动续跑旧回合的中途活动不算，
		// 否则 Claude --continue 自动续跑一次工具调用就会误解除 guard、让重播刷 lastSubstantiveOutputAt。
		if (options?.userInitiatedResume === true) {
			this.invalidateCurrentWorkPhaseGoalAfterDeliveredUserPrompt(
				taskId,
				options.domainEventTiming?.domainEventObservedAtEpochMs ?? now(),
			);
			summary = entry.summary;
		}
		if (entry.active && options?.userInitiatedResume === true) {
			clearResumeSubstantiveGuard(entry.active);
		}
		// 恢复守卫刻意**不在这里**解除，只走 disarmRestorationContinuationGuard 这一个漏斗：真人提交由 hooks-api
		// 在转移闸之前调它。Claude 的 harness <task-notification> 也会带着 userInitiatedResume=true 走到这里——
		// 30 分钟兜底过期后读侧拦截放行的上一活体孤儿通知就是这样进来的；在这里解除，等于让它替用户打开排队
		// 投递的门控 5（「人没继续就等」，见 session-activity.ts 的声明态谓词）。
		if (summary !== before && entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
			this.emitSummary(summary);
		}
		return cloneSummary(summary);
	}

	isRestorationContinuationGuardArmed(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		return entry ? isRestorationContinuationGuardArmed(entry.summary, now()) : false;
	}

	isRestorationHarnessGeneratedTaskNotificationInterceptionActive(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		if (entry === undefined) {
			return false;
		}
		// 兜底对 A / B 两档一视同仁：B 挂在 entry.active 上、只由自然 Stop 解除，同样可能因为 Stop never
		// arrives 而无限期悬挂，不能只给 A 上保险。
		if (hasRestorationContinuationGuardOutlivedItsMaximumArmedDuration(entry.summary, now())) {
			return false;
		}
		return (
			isRestorationContinuationGuardArmed(entry.summary, now()) ||
			entry.active?.interceptRestorationHarnessGeneratedTaskNotificationsUntilFirstExplicitUserTurnEnds === true
		);
	}

	completeRestorationHarnessGeneratedTaskNotificationInterceptionAfterExplicitUserTurn(taskId: string): void {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return;
		}
		// 主守卫（A 档）仍武装 ⇔ 恢复之后的**显式用户回合尚未开始**：A 的每一个解除点都是显式用户轮的
		// 起点（hooks-api 转移闸之前的真人 UserPromptSubmit / BeforeAgent、Codex 的提交边沿、前端一键放行）。
		// 此刻到达的 Stop 只可能来自恢复过程自身跑的那一轮，不构成「首个显式用户回合已结束」，于是 no-op。
		//
		// 别被「拦截判据是 A || B，A 还兜着，放掉 B 无害」骗过去：那只在这一瞬成立。紧随其后的真人 prompt
		// 会在转移闸前解除 A，于是「A 已解除、真人首轮尚未 Stop」那段窗口两档全空——迟到的孤儿通知直接
		// 穿透给 agent，而覆盖这段迟到窗口正是 B 存在的全部理由。
		//
		// 这道短路一度因死锁被删除，但死锁的真正成因是 A 的解除挂在 canTransitionTaskForHookEvent 之后，
		// 导致 A 永久武装、连带把本短路变成永久 no-op。A 的解除已前移到转移闸之前，短路不再会被焊死；
		// 另有 30 分钟兜底：超时后 isRestorationContinuationGuardArmed 恒 false，短路自行失效。
		if (isRestorationContinuationGuardArmed(entry.summary, now())) {
			return;
		}
		entry.active.interceptRestorationHarnessGeneratedTaskNotificationsUntilFirstExplicitUserTurnEnds = false;
	}

	// 恢复守卫的唯一解除漏斗（hooks-api 的真人 UserPromptSubmit / BeforeAgent、一键放行、Codex / Cursor 的提交
	// 边沿都只调它）。判据必须是**声明态**、不看 30 分钟兜底：兜底只管读侧（别永久吞掉 harness 唤醒通知），
	// 排队投递的门控 5 读的却是声明态。这里一度读带兜底的谓词，于是首个真人提交晚于恢复启动 30 分钟的会话
	// 在这里直接返回、声明态永久残留，排队条目被门控 5 挡到过期（2026-10-11 a768a）。
	disarmRestorationContinuationGuard(taskId: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		if (!isRestorationContinuationGuardDeclaredArmedIgnoringMaximumArmedDuration(entry.summary)) {
			return cloneSummary(entry.summary);
		}
		const summary = updateSummary(entry, { restorationContinuationGuardState: "inactive" });
		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	// N0a：身份及其最新确认水位独立于对话进展，同身份的新观察也必须写入以拒绝迟到的旧身份。
	// 经 updateSummary 漏斗写入，不碰 facet 三元组；写入即向监听者与 summary 流广播（与 applyTurnCheckpoint 同形）。
	applyAgentNativeConversationSessionIdentity(
		taskId: string,
		identity: RuntimeAgentNativeConversationSessionIdentity,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		const previousIdentity = entry.summary.agentNativeConversationSessionIdentity;
		if (identity.claudeInbox) {
			const { claudeInbox, ...publicIdentity } = identity;
			if (
				CLAUDE_INBOX_DELIVERY_ENABLED &&
				entry.active &&
				entry.summary.agentId === "claude" &&
				identity.sourceAgentId === "claude" &&
				claudeInbox.pid === entry.active.session.pid &&
				claudeInbox.incarnation === entry.summary.runtimeSessionIncarnationId
			)
				this.claudeInboxByProcess.set(entry.active, {
					nativeSessionId: identity.nativeSessionId,
					inbox: claudeInbox,
				});
			identity = publicIdentity;
		}
		if (
			previousIdentity?.sourceAgentId === identity.sourceAgentId &&
			identity.observedAt < previousIdentity.observedAt
		) {
			return cloneSummary(entry.summary);
		}
		if (
			isSameAgentNativeConversationSessionIdentity(previousIdentity, identity) &&
			previousIdentity?.observedAt === identity.observedAt
		) {
			return cloneSummary(entry.summary);
		}
		if (
			entry.summary.agentId === "antigravity" &&
			entry.active &&
			previousIdentity &&
			previousIdentity.nativeSessionId !== identity.nativeSessionId
		) {
			entry.active.antigravityPendingAskQuestionAnchor = null;
			entry.active.deferredAntigravityPendingAskQuestion = null;
			entry.active.antigravityHighestObservedStepIndex = undefined;
			entry.active.antigravityHighestTurnProgressionStepIndex = undefined;
			entry.active.antigravityObservedTailStepIndices = undefined;
		}
		if (
			entry.summary.agentId === "codex" &&
			entry.active &&
			previousIdentity &&
			previousIdentity.nativeSessionId !== identity.nativeSessionId
		) {
			const active = entry.active;
			this.flushPendingOutputAnalysis(taskId);
			this.codexModelCapacityErrorDetectorByActiveProcess.delete(active);
			this.codexModelCapacityErrorInspectionInFlightByActiveProcess.delete(active);
		}
		const isResumedSession =
			entry.restartRequest?.kind === "task" &&
			isPriorAgentConversationResumptionRequested(entry.restartRequest.request);
		const isNewlyEstablishedIdentityInThisNonResumedIncarnation =
			entry.active !== null &&
			!isResumedSession &&
			identity.observedAt >= entry.active.terminalSessionIncarnationSpawnedAtEpochMs &&
			identity.identityEstablishmentMethod !== "kanban_assigned_before_agent_launch" &&
			(!previousIdentity || previousIdentity.nativeSessionId !== identity.nativeSessionId);
		if (isNewlyEstablishedIdentityInThisNonResumedIncarnation && entry.active) {
			entry.active.establishedProgressInThisIncarnation = true;
		}
		const receipt = entry.active && resolveTerminalSubmissionProgrammaticDeliveryReceipt(entry.active);
		if (
			receipt?.phase === "awaiting_submit_confirmation" &&
			this.codexPlanStartupReceipts.has(receipt) &&
			receipt.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn ===
				buildTerminalNativeConversationIdentityForAsynchronousWriteValidation(entry.summary)
		) {
			// 只允许未绑定 → 首个本代 ID、同 ID → 首次补路径。真换目标后即使切回也不能再认领。
			const sameTarget =
				identity.sourceAgentId === "codex" &&
				identity.nativeSessionId &&
				identity.observedAt >= (entry.summary.startedAt ?? Number.POSITIVE_INFINITY) &&
				(!previousIdentity ||
					(previousIdentity.sourceAgentId === identity.sourceAgentId &&
						previousIdentity.nativeSessionId === identity.nativeSessionId &&
						(!previousIdentity.transcriptPath || previousIdentity.transcriptPath === identity.transcriptPath)));
			receipt.nativeConversationIdentityImmediatelyBeforeFirstSubmitCarriageReturn = sameTarget
				? buildTerminalNativeConversationIdentityForAsynchronousWriteValidation({
						...entry.summary,
						agentNativeConversationSessionIdentity: identity,
					})
				: undefined;
		}
		const summary = updateSummary(
			entry,
			{
				agentNativeConversationSessionIdentity: identity,
				...(entry.summary.agentNativeConversationPersistenceObservation
					? { agentNativeConversationPersistenceObservation: null }
					: {}),
			},
			entry.summary.updatedAt,
		);
		if (entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
		}
		this.emitSummary(summary);
		if (entry.summary.taskConversationSessionNativeIdentityRecovery)
			void this.advanceTaskSessionNativeConversationIdentityRecovery(entry).catch(() => {});
		return cloneSummary(summary);
	}

	applyTaskConversationSessionMetadata(
		taskId: string,
		metadata: RuntimeTaskSessionSummary["taskConversationSessionMetadata"],
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) return null;
		// 绝不把归属元数据单独贴到未水合的 `ensureEntry` 空白壳上：那会造出无 agentId/原生身份却带归属的半残壳，
		// 进而遮蔽磁盘真实记录或导致改名落盘被占位守卫丢弃。调用方应先 hydrate 完整记录或直接更新磁盘记录。
		if (entry.active === null && isNeverStartedPlaceholderWithoutRuntimeIdentity(entry.summary)) return null;
		if (JSON.stringify(entry.summary.taskConversationSessionMetadata) === JSON.stringify(metadata))
			return cloneSummary(entry.summary);
		// 名称回填不改变恢复身份，不能取消正在等待原生身份的启动。
		if (
			!areTaskConversationSessionMetadataEqualForNativeIdentityRecovery(
				metadata,
				entry.summary.taskConversationSessionMetadata,
			)
		)
			this.cancelRequestedTaskSessionResumeWaitingForNativeConversationIdentity(entry);
		if (entry.restartRequest?.kind === "task") {
			entry.restartRequest = {
				...entry.restartRequest,
				request: {
					...entry.restartRequest.request,
					taskConversationSessionMetadata: metadata,
					workspaceTaskId: metadata?.workspaceTaskId,
				},
			};
		}
		updateSummary(entry, { taskConversationSessionMetadata: metadata });
		if (metadata?.taskAutomationSuspendedForMainSessionHandover) {
			this.cancelPendingAutoRestart(entry);
			this.endActiveOutputReactionEpisode(entry, taskId);
		}
		const summary = entry.summary;
		for (const listener of entry.listeners.values()) listener.onState?.(cloneSummary(summary));
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	applyTurnCheckpoint(taskId: string, checkpoint: RuntimeTaskTurnCheckpoint): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}

		const latestCheckpoint = entry.summary.latestTurnCheckpoint ?? null;
		if (latestCheckpoint?.ref === checkpoint.ref && latestCheckpoint.commit === checkpoint.commit) {
			return cloneSummary(entry.summary);
		}

		const summary = updateSummary(entry, {
			previousTurnCheckpoint: latestCheckpoint,
			latestTurnCheckpoint: checkpoint,
		});
		if (entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	isTaskSessionAutomaticContinuationSuppressed(taskId: string): boolean {
		return this.entries.get(taskId)?.suppressAutoRestartOnExit ?? false;
	}

	stopTaskSession(taskId: string): RuntimeTaskSessionSummary | null {
		this.automaticFailureContinuationCoordinators.get(taskId)?.cancel("user_stopped");
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		this.explicitStopGenerationBySessionEntry.set(
			entry,
			(this.explicitStopGenerationBySessionEntry.get(entry) ?? 0) + 1,
		);
		this.cancelRequestedTaskSessionResumeWaitingForNativeConversationIdentity(entry);
		// 掐在早退**之前**：退避在途时 entry.active 恰恰是 null（上一条 PTY 已经死了、新的还没起），
		// 放在早退之后等于这条路径永远碰不到它——用户按了停止，几秒后机器照样把会话拉起来，
		// 那是最刺眼的一种不听话。
		this.cancelPendingAutoRestart(entry);
		this.cancelPendingHarnessBackgroundSessionReclaimWatch(entry);
		if (!entry.active) {
			return cloneSummary(entry.summary);
		}
		entry.suppressAutoRestartOnExit = true;
		const cleanupFn = entry.active.onSessionCleanup;
		entry.active.onSessionCleanup = null;
		stopWorkspaceTrustTimers(entry.active);
		clearStartupReadinessTimer(entry.active);
		clearOutputReactionTimer(entry.active);
		settleActiveProgrammaticDelivery(entry.active, "delivery_failed", "session_ended_before_delivery");
		clearTaskChatInputDeliveryContentionVisibility(entry);
		clearTaskChatInputDeliveryTimer(entry.active);
		clearSubmitConfirmTimer(entry.active);
		discardPendingOutputAnalysis(entry.active);
		// 同一入口也供交接等内部调用，不能断言是用户按了停止。
		this.terminalProcessesWithStopRequested.set(entry.active, "interrupted");
		const interruptedMidWork =
			entry.restartRequest?.kind !== "shell" &&
			entry.summary.agentId !== null &&
			resolveSessionFacets(entry.summary).turnOwner === "agent";
		entry.active.session.stop(interruptedMidWork ? { interrupted: true } : undefined);
		if (cleanupFn) {
			cleanupFn().catch(() => {
				// Best effort: cleanup failure is non-critical.
			});
		}
		return cloneSummary(entry.summary);
	}

	async stopTaskSessionAndConfirmExit(
		taskId: string,
	): Promise<{ summary: RuntimeTaskSessionSummary | null; processExitConfirmed: boolean }> {
		const active = this.entries.get(taskId)?.active;
		const stoppedRuntimeSessionIncarnationId = this.getSummary(taskId)?.runtimeSessionIncarnationId;
		if (active) await this.forceStopTaskSession(taskId, 2000, false, { awaitCleanup: true });
		else this.stopTaskSession(taskId);
		const summary = this.getSummary(taskId);
		return {
			summary,
			processExitConfirmed: active
				? active.session.hasExited() &&
					summary?.runtimeSessionIncarnationId === stoppedRuntimeSessionIncarnationId &&
					!this.entries.get(taskId)?.active
				: Boolean(summary && summary.exitCode !== null),
		};
	}

	// Stop the PTY and wait until the process group has actually exited.
	// Tries SIGTERM first; escalates to SIGKILL after the graceful window so
	// a wedged TUI cannot block a user-initiated refresh.
	async forceStopTaskSession(
		taskId: string,
		gracefulTimeoutMs = 2_000,
		preservesPendingNativeIdentityRecovery = false,
		options?: { exitReason?: RuntimeTerminalWsExitReason; awaitCleanup?: boolean },
	): Promise<void> {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return;
		}
		if (!preservesPendingNativeIdentityRecovery)
			this.cancelRequestedTaskSessionResumeWaitingForNativeConversationIdentity(entry);
		// 同 stopTaskSession：必须掐在早退之前，理由见那边的注释。
		this.automaticFailureContinuationCoordinators.get(taskId)?.cancel("session_replaced");
		this.cancelPendingAutoRestart(entry);
		this.cancelPendingHarnessBackgroundSessionReclaimWatch(entry);
		if (!entry.active) {
			return;
		}
		const active = entry.active;
		entry.suppressAutoRestartOnExit = true;
		const cleanupFn = active.onSessionCleanup;
		active.onSessionCleanup = null;
		stopWorkspaceTrustTimers(active);
		clearStartupReadinessTimer(active);
		clearOutputReactionTimer(active);
		settleActiveProgrammaticDelivery(active, "delivery_failed", "session_ended_before_delivery");
		clearTaskChatInputDeliveryContentionVisibility(entry);
		clearTaskChatInputDeliveryTimer(active);
		this.pendingTaskChatInputDeliveryPlanByActiveProcess.delete(active);
		clearSubmitConfirmTimer(active);
		discardPendingOutputAnalysis(active);
		this.terminalProcessesWithStopRequested.set(
			active,
			options?.exitReason === "inactivity_reclamation" ? "system_stopped" : "interrupted",
		);
		if (options?.exitReason === "inactivity_reclamation") {
			this.terminalProcessesStoppedForInactivityReclamation.add(active);
		}
		const interruptedMidWork =
			entry.restartRequest?.kind !== "shell" &&
			entry.summary.agentId !== null &&
			resolveSessionFacets(entry.summary).turnOwner === "agent";
		active.session.stop(interruptedMidWork ? { interrupted: true } : undefined);
		const gracefulDeadline = now() + gracefulTimeoutMs;
		while (now() < gracefulDeadline) {
			if (active.session.hasExited()) {
				if (cleanupFn) {
					if (options?.awaitCleanup) await cleanupFn();
					else cleanupFn().catch(() => undefined);
				}
				return;
			}
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
		}
		if (!active.session.hasExited()) {
			active.session.stop({ force: true, ...(interruptedMidWork ? { interrupted: true } : {}) });
			const forceDeadline = now() + 500;
			while (now() < forceDeadline && !active.session.hasExited()) {
				await new Promise<void>((resolve) => setTimeout(resolve, 25));
			}
		}
		if (!active.session.hasExited()) {
			// PTY 在 SIGKILL + 500ms 轮询后仍未退出（zombie / 容器 PID 1 等罕见场景）。
			// 记录 tui-freeze 错误，并显式释放 entry.active，让后续 startTaskSession
			// 进入 fresh-spawn 分支恢复任务，旧 PTY 进程交由 OS 回收。
			logTuiFreezeError(
				`[tui-freeze] force-kill-timeout taskId=${taskId} agentId=${entry.summary.agentId ?? "(none)"} pid=${entry.summary.pid ?? "(none)"}`,
			);
			if (entry.active === active) {
				entry.active = null;
				this.applyConnectionRetryState(taskId, null);
			}
		}
		if (cleanupFn) {
			if (options?.awaitCleanup) await cleanupFn();
			else cleanupFn().catch(() => undefined);
		}
	}

	// User-initiated terminal refresh. Caller resolves the agent command, cwd, and
	// the card-derived prompt; we handle the stop/wait/respawn dance and emit a
	// visible scrollback banner so the user can see the refresh moment.
	// taskSessionStartOrigin 默认「人点的刷新」，但前端的自动续跑打的也是这个入口，故允许调用方细化。
	// 只影响归因记账，不改变刷新本身的任何行为。
	async refreshTaskTerminal(
		request: StartTaskSessionRequest,
		taskSessionStartOrigin: TaskSessionStartOrigin = "refresh_task_terminal",
		refreshOptions: {
			// 见 runtimeTaskTerminalRefreshRequestSchema 的同名字段：先迁入、钉身份，再按 id 续跑。
			adoptExistingAgentConversationAsTaskSessionIdentity?: RuntimeTaskAgentSessionInitialization;
			// 见 runtimeTaskTerminalRefreshRequestSchema 的同名字段：用户确认接管被 harness 后台会话占着的对话。
			forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser?: boolean;
		} = {},
	): Promise<RuntimeTaskSessionSummary> {
		if (isRetiredHomeAgentLaunch(request, taskSessionStartOrigin))
			throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
		const additionalArguments = request.additionalAgentStartupArgumentsForThisRestart ?? [];
		if (additionalArguments.length > 0 && request.agentId !== "codex" && request.agentId !== "antigravity")
			throw new Error("单次补传启动参数目前仅支持 Codex 和 Google Antigravity。");
		if (request.agentId === "codex")
			mergeCodexAdditionalStartupArgumentsForRestart(request.args, additionalArguments);
		if (request.agentId === "antigravity")
			validateAndMergeAntigravityStartupArguments({
				defaultArguments: request.args,
				additionalArguments,
				workingDirectoryPath: request.cwd,
			});
		const arrival = createTaskSessionStartRequestArrival();
		const {
			adoptExistingAgentConversationAsTaskSessionIdentity,
			forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser = false,
		} = refreshOptions;
		if (adoptExistingAgentConversationAsTaskSessionIdentity) {
			return await this.runTaskSessionStartExclusivelyPerTask(request.taskId, async () => {
				await this.adoptExistingAgentConversationAsTaskSessionIdentityHoldingPerTaskStartExclusivity(
					request,
					adoptExistingAgentConversationAsTaskSessionIdentity,
				);
				return await this.refreshTaskTerminalHoldingPerTaskStartExclusivity(
					request,
					taskSessionStartOrigin,
					arrival,
					forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser,
				);
			});
		}
		// 「停掉旧的 + 起一条新的」必须整体在同一把闸门里，不能只把后半段关进去。
		//
		// 只关后半段时：第二个刷新的 forceStop 会在第一个刷新刚装载好新代之后把它杀掉，然后排队再起一条。
		// 结果不是孤儿（闸门仍拦住了并发覆盖），但每多一个标签页就多一轮「杀掉再重建」——多标签页下
		// 自动续跑同一个任务时，这条串行 churn 正是要消灭的东西。
		//
		// 内部调私有的启动体而不是公开的 startTaskSession：后者会再抢一次同一把闸门，当场自死锁。
		// forceStopTaskSession 自己不抢闸门，可以安全地在闸门内调用。
		return await this.runTaskSessionStartExclusivelyPerTask(request.taskId, async () => {
			// 前端的陈旧会话自动续跑**永远不杀活会话**：它的立论是「这条会话已经不在了」，而这个结论是客户端用
			// 自己手里的 summary 下的——多标签页同时打开同一张卡（第二个请求排在第一个之后进闸）、或客户端
			// summary 已经陈旧时，进闸这一刻会话可能早就活着。此时照常「停掉再起」就是把刚接回来的会话杀掉重来。
			// 判定放在闸门内，与先进闸的那次续跑严格串行，看到的一定是它装载完成后的状态。人点的重启不受影响。
			const entryAtExclusivityAcquisition = this.entries.get(request.taskId);
			if (
				taskSessionStartOrigin === "stale_session_client_auto_resume" &&
				(entryAtExclusivityAcquisition?.active ||
					entryAtExclusivityAcquisition?.pendingAntigravityForkPromptForResume)
			) {
				return cloneSummary(entryAtExclusivityAcquisition.summary);
			}
			return await this.refreshTaskTerminalHoldingPerTaskStartExclusivity(
				request,
				taskSessionStartOrigin,
				arrival,
				forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser,
			);
		});
	}

	// 迁入既有对话：复制进本会话的执行工作目录（源对话不动，见 agent-session-materialization.ts）、钉成身份并
	// 立即落盘，随后的 refresh 走续跑预检 → 按 id 续跑。持闸门执行：迁入与续跑之间不能插进别的启动。
	private async adoptExistingAgentConversationAsTaskSessionIdentityHoldingPerTaskStartExclusivity(
		request: StartTaskSessionRequest,
		initialization: RuntimeTaskAgentSessionInitialization,
	): Promise<void> {
		if (
			!isAgentNativeConversationSessionIdAssignedByKanbanBeforeLaunch(request.agentId) ||
			initialization.sourceAgentId !== request.agentId
		) {
			throw new Error(
				`Adopting an existing conversation is only supported for agents whose session id Kanban assigns (Cursor), and the source conversation must belong to the same agent (requested ${initialization.sourceAgentId} for a ${request.agentId} session).`,
			);
		}
		await materializeTaskAgentSessionForExecutionWorkingDirectory({
			initialization,
			executionWorkingDirectoryPath: request.cwd,
			cursorAgentChatStoreEnvironmentOverrides: pickCursorAgentChatStoreEnvironmentOverrides(request.env),
		});
		const entry = this.ensureEntry(request.taskId);
		await this.establishAgentNativeConversationSessionIdentityAndPersistImmediately(
			entry,
			request,
			buildKanbanEstablishedAgentNativeConversationSessionIdentity({
				agentId: request.agentId,
				nativeSessionId: initialization.sourceSessionId,
				observedAt: now(),
				identityEstablishmentMethod: "task_agent_session_initialization_seed_materialized_into_working_directory",
			}),
		);
		// 「从未建立」说的是被替换掉的那段对话，迁入之后不再成立。
		this.publishAgentNativeConversationPersistenceObservation(entry, null);
	}

	private async refreshTaskTerminalHoldingPerTaskStartExclusivity(
		request: StartTaskSessionRequest,
		taskSessionStartOrigin: TaskSessionStartOrigin,
		arrival: TaskSessionStartRequestArrival,
		forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser: boolean,
		isPendingNativeIdentityRecoveryStillCurrent?: () => boolean,
	): Promise<RuntimeTaskSessionSummary> {
		// 目录迁移与「预检、停旧、启动」共用同一把锁，避免预检通过后绑定再次变化。
		return this.runTaskSessionOperationHoldingCodexConversationStorageExclusivity(request, () =>
			this.refreshTaskTerminalHoldingPerTaskStartAndCodexStorageExclusivity(
				request,
				taskSessionStartOrigin,
				arrival,
				forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser,
				isPendingNativeIdentityRecoveryStillCurrent,
			),
		);
	}

	private async refreshTaskTerminalHoldingPerTaskStartAndCodexStorageExclusivity(
		request: StartTaskSessionRequest,
		taskSessionStartOrigin: TaskSessionStartOrigin,
		arrival: TaskSessionStartRequestArrival,
		forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser: boolean,
		isPendingNativeIdentityRecoveryStillCurrent?: () => boolean,
	): Promise<RuntimeTaskSessionSummary> {
		// 预检必须在 forceStopTaskSession **之前**：本方法是「停掉再起一条」，而拒绝的语义是「这次不动它」。
		// 先停再让下游拒绝，等于用户点一次重启就把一条还活着的会话杀掉、还什么都没续上。
		// 判据与启动漏斗里那道闸门同源（同一份 entry.summary + 同一批 entries），故结论必然一致。
		const entryBeforeDestructiveRestart = this.entries.get(request.taskId);
		const reclaimedOutcome = entryBeforeDestructiveRestart?.summary.agentSessionRuntimeReclamationOutcome;
		const canRunOnlySharedResumePreflight = Boolean(
			entryBeforeDestructiveRestart &&
				!entryBeforeDestructiveRestart.active &&
				entryBeforeDestructiveRestart.summary.pid === null &&
				resolveSessionFacets(entryBeforeDestructiveRestart.summary).liveness === "exited" &&
				reclaimedOutcome?.runtimeSessionIncarnationId ===
					entryBeforeDestructiveRestart.summary.runtimeSessionIncarnationId &&
				reclaimedOutcome?.rootProcessExitConfirmed &&
				reclaimedOutcome.descendantProcessesExitConfirmed &&
				reclaimedOutcome.survivingDescendantPids.length === 0 &&
				isPriorAgentConversationResumptionRequested(request) &&
				reclaimedOutcome.failureReason === null &&
				!forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser &&
				(request.additionalAgentStartupArgumentsForThisRestart?.length ?? 0) === 0,
		);
		let preflightAntigravityAutoCompactOverridePolicy: AntigravityAutoCompactOverridePolicy | undefined;
		let preflightCodexContextWindowAutoCompactPolicy: CodexContextWindowAutoCompactPolicy | undefined;
		let preflightClaudeAutoCompactWindowPolicy: ClaudeAutoCompactWindowPolicy | undefined;
		let preflightWorkspaceTrustResolution:
			| {
					policy: RuntimeAgentWorkspaceTrustPolicy;
					registeredProjectPaths: readonly string[];
					decision: KanbanWorkspaceTrustDecision;
			  }
			| undefined;
		// 已确认没有旧进程可拆时，完整预检统一由共享启动入口执行一次。
		if (entryBeforeDestructiveRestart && !canRunOnlySharedResumePreflight) {
			const recoveryWasCancelled = () => isPendingNativeIdentityRecoveryStillCurrent?.() === false;
			if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
			if (
				await this.deferTaskSessionResumeWaitingForNativeConversationIdentity(
					entryBeforeDestructiveRestart,
					request,
				)
			)
				return cloneSummary(entryBeforeDestructiveRestart.summary);
			if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
			request = await this.resolveTaskSessionRequestWithCodexConversationStorageHome(
				request,
				entryBeforeDestructiveRestart,
			);
			if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
			await this.refuseCodexResumeWithoutPersistedConversationBeforeAnyDestructiveStep(
				entryBeforeDestructiveRestart,
				request,
			);
			if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
			await this.refuseOrPinKanbanAssignedAgentNativeConversationResumeTargetBeforeAnyDestructiveStep(
				entryBeforeDestructiveRestart,
				request,
			);
			if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
			await this.reclaimOrRefuseHarnessBackgroundSessionHoldingResumeTargetBeforeAnyDestructiveStep(
				entryBeforeDestructiveRestart,
				request,
				{
					stopEvenIfReclaimIsUnsafeBecauseUserConfirmedTakeover:
						forceStopHarnessBackgroundSessionHoldingResumeTargetConfirmedByUser,
				},
			);
			if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
			const resumeAddressing = this.resolveResumeAddressingForTaskSessionStart(
				request,
				entryBeforeDestructiveRestart,
			);
			if (resumeAddressing.kind === "refused_ambiguous_execution_working_directory") {
				this.refuseResumeAddressingWithoutDisturbingExistingSession(
					entryBeforeDestructiveRestart,
					request,
					resumeAddressing,
				);
			}
			if (request.agentId === "antigravity") {
				preflightAntigravityAutoCompactOverridePolicy =
					await this.terminalSessionManagerOptions.readAntigravityAutoCompactOverridePolicy?.();
				if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
			} else if (request.agentId === "codex") {
				preflightCodexContextWindowAutoCompactPolicy =
					await this.terminalSessionManagerOptions.readCodexContextWindowAutoCompactPolicy?.();
				if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
			} else if (request.agentId === "claude") {
				preflightClaudeAutoCompactWindowPolicy =
					await this.terminalSessionManagerOptions.readClaudeAutoCompactWindowPolicy?.();
				if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
			}
			preflightWorkspaceTrustResolution = await this.resolveWorkspaceTrustPreflightForStartRequest(request);
			if (recoveryWasCancelled()) return cloneSummary(entryBeforeDestructiveRestart.summary);
		}
		const summaryBeforeProcessStop = this.entries.get(request.taskId)?.summary;
		const pendingUserDecisionKindBeforeProcessRestart = summaryBeforeProcessStop
			? resolveSessionFacets(summaryBeforeProcessStop).userTurnKind
			: undefined;
		const isTaskSessionRefreshStillRequested = () => isPendingNativeIdentityRecoveryStillCurrent?.() !== false;
		await this.forceStopTaskSession(request.taskId, 2_000, isPendingNativeIdentityRecoveryStillCurrent !== undefined);
		if (!isTaskSessionRefreshStillRequested()) return cloneSummary(this.ensureEntry(request.taskId).summary);
		const summary = await this.startTaskSessionHoldingPerTaskStartAndCodexStorageExclusivity(
			request,
			taskSessionStartOrigin,
			arrival,
			pendingUserDecisionKindBeforeProcessRestart,
			isTaskSessionRefreshStillRequested,
			preflightAntigravityAutoCompactOverridePolicy,
			preflightWorkspaceTrustResolution,
			preflightCodexContextWindowAutoCompactPolicy,
			preflightClaudeAutoCompactWindowPolicy,
		);
		// startTaskSession disposes the old terminal state mirror and creates a fresh one,
		// so the banner must be written AFTER the new mirror exists. Otherwise late-attach
		// viewers reattaching via the control socket would receive a restore snapshot from
		// the new mirror that never saw the banner.
		const entry = this.entries.get(request.taskId);
		if (
			entry?.active &&
			entry.summary.runtimeSessionIncarnationId !== summaryBeforeProcessStop?.runtimeSessionIncarnationId
		) {
			const banner = Buffer.from("\r\n[kanban] 终端会话已重新启动。\r\n", "utf8");
			entry.terminalStateMirror?.applyOutput(banner);
			for (const listener of entry.listeners.values()) {
				listener.onOutput?.(banner);
			}
		}
		return summary;
	}

	// Kanban 面板上的答案要投递给**仍活着、正停在提问选择器上**的 agent 时，先用 Esc 关掉选择器，并读屏
	// 确认输入框已出现（理由与约束见 agent-user-question-selector-dismissal-before-programmatic-answer-delivery.ts）。
	// Esc 直接写 PTY、不走 writeInput：这不是人在敲键盘，不能记 lastUserInputAt 或动输入框占用账本。
	async dismissAgentUserQuestionSelectorBeforeProgrammaticAnswerDelivery(
		taskId: string,
	): Promise<AgentUserQuestionSelectorDismissalOutcome> {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active) {
			return "no_active_agent_terminal_session";
		}
		const mirror = entry.terminalStateMirror;
		// 每次读屏都跨 await：期间会话可能退出或被 refresh 换代，结论必须作废而不是拿旧屏硬答。
		const isStillSameActiveSession = () => this.entries.get(taskId)?.active === active;
		if (entry.summary.agentId === "antigravity") {
			if (!mirror) {
				return "agent_terminal_input_box_structure_not_modeled";
			}
			const isInNonQuestionModalConfirmation = () =>
				active.antigravityLastTerminalState === "permission" ||
				active.antigravityLastTerminalState === "authenticating" ||
				active.antigravityLastTerminalState === "reviewing";
			// Antigravity 不加入通用 boxGrammar；双重确证「标题已回到 idle 且无活跃 ask_question 锚点」
			// 与「光标严格位于边框输入框内部」，防止把选择器里的 > 选项行误判为空输入框；
			// 若会话已切入 permission / authenticating / reviewing，则立刻中止、绝不误发 Esc。
			return await dismissAgentUserQuestionSelectorUntilTerminalInputBoxVisible({
				isTerminalInputBoxVisibleOnScreen: async () => {
					if (!isStillSameActiveSession() || isInNonQuestionModalConfirmation()) {
						return null;
					}
					if (
						active.antigravityLastTerminalState !== "idle" ||
						active.antigravityPendingAskQuestionAnchor != null
					) {
						return false;
					}
					const screenSnapshot = await mirror.getScreenSnapshot({ includeDimmedTextColumnRanges: true });
					if (!isStillSameActiveSession() || isInNonQuestionModalConfirmation()) {
						return null;
					}
					if (
						active.antigravityLastTerminalState !== "idle" ||
						active.antigravityPendingAskQuestionAnchor != null
					) {
						return false;
					}
					return readAntigravityTerminalComposerOccupancy(screenSnapshot) !== "unreadable";
				},
				writeEscapeKeyIntoAgentTerminal: () => {
					if (!isStillSameActiveSession() || isInNonQuestionModalConfirmation()) {
						return false;
					}
					return this.writeAdmittedTaskTerminalBytes(taskId, active, "new_task_input", "\u001b");
				},
				waitMilliseconds: (milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
				now,
			});
		}
		const boxGrammar = resolveTerminalInputBoxGrammar(entry.summary.agentId);
		if (!boxGrammar || !mirror) {
			return "agent_terminal_input_box_structure_not_modeled";
		}
		return await dismissAgentUserQuestionSelectorUntilTerminalInputBoxVisible({
			isTerminalInputBoxVisibleOnScreen: async () => {
				if (!isStillSameActiveSession()) {
					return null;
				}
				const screenSnapshot = await mirror.getScreenSnapshot();
				if (!isStillSameActiveSession()) {
					return null;
				}
				return locateTerminalInputBox(screenSnapshot, boxGrammar) !== null;
			},
			writeEscapeKeyIntoAgentTerminal: () => {
				if (!isStillSameActiveSession()) {
					return false;
				}
				return this.writeAdmittedTaskTerminalBytes(taskId, active, "new_task_input", "\u001b");
			},
			waitMilliseconds: (milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
			now,
		});
	}

	// 会话被回收（或进程自行退出）之后，账本条目与 summary 仍然在——回收只终止运行时、不删账本——
	// 但 entry.active 已被置空，于是 submitTaskChatInputWhenReady 无处可写、只会返回 null。
	// 「agent 提问 → 会话被回收 → 用户回来作答」这条 carry-forward 闭环要成立，必须先真的把 PTY 拉回来。
	// 复用 startTaskSession 时已存下的完整启动参数（entry.restartRequest，与崩溃自动重启同一份），
	// 并刻意覆盖两个字段：
	//   - prompt / images 清空：这是「续跑一个已有任务好投递给它」，不是把原始任务 prompt 再跑一遍；
	//   - priorAgentConversationResumption：走各 adapter 既有的续跑分支（--continue / --resume），同时让
	//     session-manager 武装 suppressSubstantiveOutputUntilContinues，避免整段重播的旧 transcript
	//     被误判成刚刚产出的实质输出。成因由调用方给出（答案投递 / 程序化消息投递），其附带效果见策略表。
	// 返回「现在是否真的有活体可投」。没有账本条目、或没有可复用的启动参数（例如 Kanban 进程重启后
	// restartRequest 这份纯内存态尚未重建）时如实返回 false，绝不假装就绪。
	// beforeAgentProcessLaunch：调用方在进程真正启动前的复核（例如程序化唤醒复核持久 Stop 与任务执行资格）。
	// 带上它也会让启动期间到达的显式 Stop 取消本次启动（见 startTaskSession 的 Stop 代次比对）。
	async resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery(
		taskId: string,
		wakeCause: ReclaimedTaskSessionDeliveryWakeCause = "pending_user_decision_answer_delivery_wake",
		beforeAgentProcessLaunch?: StartTaskSessionRequest["beforeAgentProcessLaunch"],
	): Promise<boolean> {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return false;
		}
		if (entry.active) {
			return true;
		}
		const restartRequest = entry.restartRequest;
		if (!restartRequest || restartRequest.kind !== "task") {
			return false;
		}
		await this.startTaskSession(
			{
				...cloneStartTaskSessionRequest(restartRequest.request),
				additionalAgentStartupArgumentsForThisRestart: undefined,
				prompt: "",
				images: undefined,
				priorAgentConversationResumption: createPriorAgentConversationResumption(wakeCause),
				beforeAgentProcessLaunch,
			},
			wakeCause === "programmatic_task_message_delivery_wake"
				? "resume_reclaimed_task_session_for_programmatic_message_delivery"
				: "resume_reclaimed_task_session_for_pending_user_decision_answer_delivery",
		);
		return this.entries.get(taskId)?.active != null;
	}

	markInterruptedAndStopAll(): RuntimeTaskSessionSummary[] {
		for (const coordinator of this.automaticFailureContinuationCoordinators.values())
			coordinator.suspendForRuntimeShutdown();
		this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown = true;
		// 先把**每一个** entry 的自动重启掐掉，再处理活会话——顺序与范围都要紧。
		//
		// 范围：在途的自动重启恰恰挂在 active 为 null 的 entry 上（上一条 PTY 已死、新的还没起），
		// 只遍历活会话会把它们整个漏掉。而本方法的两个调用方是 runtime 关停与 workspace 移除，
		// 之后 manager 就被丢弃了——漏掉一个就等于在一个已被移除的 workspace 上留下一条没人管的 PTY。
		//
		// suppress：此前这条路径不设闩，被它停掉的会话退出时会走进自动重启判定并真的重启一条。
		for (const entry of this.entries.values()) {
			entry.suppressAutoRestartOnExit = true;
			this.cancelPendingAutoRestart(entry);
			this.cancelPendingHarnessBackgroundSessionReclaimWatch(entry);
		}
		const activeEntries = Array.from(this.entries.values()).filter((entry) => entry.active != null);
		for (const entry of activeEntries) {
			this.interruptAndStopActiveSessionForRuntimeShutdown(entry);
		}
		return activeEntries.map((entry) => cloneSummary(entry.summary));
	}

	// hard stop 与 detach 共同使用的同步门禁：必须在任何 checkpoint / hook drain 的 await 前撤销所有在途资格。
	// 不结算旧 receipt，也不撤销持久的「可能已发送」标记；后继只能补证，不能盲目重发。
	revokeProgrammaticInputDeliveryEligibilityForRuntimeHandover(): void {
		if (this.programmaticInputDeliveryEligibilityRevokedForRuntimeHandover) return;
		this.programmaticInputDeliveryEligibilityRevokedForRuntimeHandover = true;
		for (const entry of this.entries.values()) {
			if (!entry.active) continue;
			clearTaskChatInputDeliveryTimer(entry.active);
			clearSubmitConfirmTimer(entry.active);
			entry.active.taskChatInputDeliveryGeneration++;
			entry.active.submitConfirmGeneration++;
		}
	}

	// 计划内 handover，以及信号触发的保活停止：hosted 会话留在 agent session PTY host 里由下一个 runtime 接管——
	// 绝不发信号、不跑 cleanup；进程内 PTY（host 拉不起来时降级出的会话）活不过 runtime 退出，照旧按中断停止。
	// 调用方必须先冻结 host 链路（facade.freezeHostedSessionEventRoutingAndStopHookSpoolDrainsForRuntimeHandover）：
	// 此后句柄的输出偏移不再变化，checkpoint 才对得齐。
	async detachHostedPtySessionsForRuntimeHandover(input: {
		readHostedSessionOrphanReclamationEligibleAtEpochMs: (summary: RuntimeTaskSessionSummary) => number | null;
	}): Promise<TerminalSessionsDetachedForRuntimeHandoverRestart> {
		this.revokeProgrammaticInputDeliveryEligibilityForRuntimeHandover();
		for (const entry of this.entries.values()) {
			entry.suppressAutoRestartOnExit = true;
			this.cancelPendingAutoRestart(entry);
			this.cancelPendingHarnessBackgroundSessionReclaimWatch(entry);
		}
		const detachedHostedSessionSummaries: RuntimeTaskSessionSummary[] = [];
		const interruptedInProcessSessionSummaries: RuntimeTaskSessionSummary[] = [];
		for (const [taskId, entry] of Array.from(this.entries.entries())) {
			const active = entry.active;
			if (!active) {
				continue;
			}
			if (!active.session.detachFromRuntimeForHandoverRestartWithoutSignallingProcess) {
				this.interruptAndStopActiveSessionForRuntimeShutdown(entry);
				interruptedInProcessSessionSummaries.push(cloneSummary(entry.summary));
				continue;
			}
			// 会往 PTY 里写字节、或改 summary 的定时器先停掉：进程归下一个 runtime 了，它会按接管记录重新武装。
			stopWorkspaceTrustTimers(active);
			clearStartupReadinessTimer(active);
			clearOutputReactionTimer(active);
			clearTaskChatInputDeliveryTimer(active);
			this.pendingTaskChatInputDeliveryPlanByActiveProcess.delete(active);
			clearSubmitConfirmTimer(active);
			discardPendingOutputAnalysis(active);
			const pendingPublicationTimer = this.pendingTerminalSessionAdoptionRecordPublicationTimersByTaskId.get(taskId);
			if (pendingPublicationTimer !== undefined) {
				clearTimeout(pendingPublicationTimer);
				this.pendingTerminalSessionAdoptionRecordPublicationTimersByTaskId.delete(taskId);
			}
			const checkpointCapture = await capturePlannedHandoverTerminalMirrorCheckpoint({
				terminalStateMirror: entry.terminalStateMirror,
				active,
			});
			if (entry.active !== active) {
				continue;
			}
			let orphanReclamationEligibleAt = input.readHostedSessionOrphanReclamationEligibleAtEpochMs(entry.summary);
			if (orphanReclamationEligibleAt !== null) {
				const initialOrphanReclamationEligibleAt = orphanReclamationEligibleAt;
				const initialRetentionStarted =
					resolveCurrentAgentProcessUserTurnIdleRetentionStarted(entry.summary) ?? null;
				const initialIncarnationId = entry.summary.runtimeSessionIncarnationId;
				const initialTurnSequence = entry.summary.agentResponseGenerationTurnSequence ?? 0;
				try {
					const eligibility = await this.inspectNativeExecutionBeforeReviewSessionReclamation(taskId, {
						mode: "handover_orphan_deadline",
					});
					// 原生补证可能纠正误判、换代或推进回合；必须重新核对同一条 live 账本。
					if (eligibility !== "allow_reclamation") {
						orphanReclamationEligibleAt = null;
					} else {
						const refreshedEligibleAt = input.readHostedSessionOrphanReclamationEligibleAtEpochMs(entry.summary);
						if (refreshedEligibleAt !== null) {
							orphanReclamationEligibleAt = refreshedEligibleAt;
						} else {
							const updatedRetentionStarted =
								resolveCurrentAgentProcessUserTurnIdleRetentionStarted(entry.summary) ?? null;
							const shiftedBySameTurnReanchor =
								initialRetentionStarted !== null &&
								updatedRetentionStarted !== null &&
								entry.summary.runtimeSessionIncarnationId === initialIncarnationId &&
								(entry.summary.agentResponseGenerationTurnSequence ?? 0) === initialTurnSequence &&
								updatedRetentionStarted.stoppedAt > initialRetentionStarted.stoppedAt &&
								isAgentSessionRetentionDeadlineBearing(entry.summary) &&
								!isParkedAwaitingDispatchedBackgroundWork(entry.summary);
							orphanReclamationEligibleAt = shiftedBySameTurnReanchor
								? initialOrphanReclamationEligibleAt +
									(updatedRetentionStarted.stoppedAt - initialRetentionStarted.stoppedAt)
								: null;
						}
						if (orphanReclamationEligibleAt !== null && typeof active.lastUserInputAt === "number") {
							orphanReclamationEligibleAt = Math.max(
								orphanReclamationEligibleAt,
								active.lastUserInputAt + HUMAN_PRESENT_AT_TERMINAL_ACTIVE_WINDOW_MS,
							);
						}
					}
				} catch (error) {
					orphanReclamationEligibleAt = null;
					logTuiFreezeWarning(
						`[runtime-handover] native-turn-recheck-deferred taskId=${taskId} reason=${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			if (entry.active !== active) continue;
			const summary = cloneSummary(entry.summary);
			active.session.publishTerminalSessionAdoptionRecordForRuntimeRestart?.(
				buildTerminalSessionAdoptionRecord({
					summary,
					active,
					recordedAtEpochMs: now(),
					terminalModesAreKnown: entry.terminalStateMirror?.terminalModesAreKnown,
					...(checkpointCapture.kind === "captured"
						? { plannedHandoverTerminalMirrorCheckpoint: checkpointCapture.checkpoint }
						: {}),
				}),
				orphanReclamationEligibleAt,
			);
			active.session.detachFromRuntimeForHandoverRestartWithoutSignallingProcess();
			logTuiFreezeWarning(
				`[runtime-handover] detached hosted session taskId=${taskId} pid=${active.session.pid} terminalMirrorCheckpoint=${checkpointCapture.kind === "captured" ? "captured" : checkpointCapture.reason}`,
			);
			detachedHostedSessionSummaries.push(summary);
		}
		return { detachedHostedSessionSummaries, interruptedInProcessSessionSummaries };
	}

	// handover 等这些投递走完再 detach：paste + 延迟回车、先关后答之类的多段序列被腰斩，会在 agent 输入框里留下半截输入。
	listTaskIdsWithUnsettledProgrammaticTaskChatInputDelivery(): string[] {
		const taskIds: string[] = [];
		for (const [taskId, entry] of this.entries) {
			if (entry.active?.programmaticDeliveryReceipt != null && !entry.active.programmaticDeliveryReceipt.settled) {
				taskIds.push(taskId);
			}
		}
		return taskIds;
	}

	// handover 据此等刚 spawn 的会话度过启动期：agent 启动时发出的终端查询（DA / CPR / OSC10/11）在 runtime 缺席的窗口里没人应答。
	listSpawnedAtEpochMsOfActiveHostedPtySessions(): number[] {
		const spawnedAtEpochMsList: number[] = [];
		for (const entry of this.entries.values()) {
			if (entry.active?.session.detachFromRuntimeForHandoverRestartWithoutSignallingProcess) {
				spawnedAtEpochMsList.push(entry.active.terminalSessionIncarnationSpawnedAtEpochMs);
			}
		}
		return spawnedAtEpochMsList;
	}

	countActiveTerminalSessionsByPtyOwnership(): ActiveTerminalSessionCountsByPtyOwnership {
		let hostedInAgentSessionPtyHost = 0;
		let inProcessPtyOwnedByRuntime = 0;
		for (const entry of this.entries.values()) {
			if (!entry.active) {
				continue;
			}
			if (entry.active.session.detachFromRuntimeForHandoverRestartWithoutSignallingProcess) {
				hostedInAgentSessionPtyHost += 1;
			} else {
				inProcessPtyOwnedByRuntime += 1;
			}
		}
		return { hostedInAgentSessionPtyHost, inProcessPtyOwnedByRuntime };
	}

	private interruptAndStopActiveSessionForRuntimeShutdown(entry: SessionEntry): void {
		if (!entry.active) {
			return;
		}
		stopWorkspaceTrustTimers(entry.active);
		clearStartupReadinessTimer(entry.active);
		clearOutputReactionTimer(entry.active);
		settleActiveProgrammaticDelivery(entry.active, "delivery_failed", "session_ended_before_delivery");
		clearTaskChatInputDeliveryContentionVisibility(entry);
		clearTaskChatInputDeliveryTimer(entry.active);
		clearSubmitConfirmTimer(entry.active);
		discardPendingOutputAnalysis(entry.active);
		// 同样摘跑 cleanup：这条路径（runtime 关停时批量硬中断）此前也全程不碰 onSessionCleanup，
		// 而它之后进程就要退出了，没有任何后续路径能补上这一跑。
		const interruptedSessionCleanup = entry.active.onSessionCleanup;
		entry.active.onSessionCleanup = null;
		// 手动续接已取走首发、尚未就绪时又遇到停机。托管 PTY 走接管记录，进程内 PTY 在此保全。
		if (
			entry.active.antigravityStartupContext?.seededConversationPurpose === "fork" &&
			!this.terminalProcessesWithStopRequested.has(entry.active)
		)
			this.captureAntigravityStartupAtExit(entry, entry.active, false);
		this.terminalProcessesWithStopRequested.set(entry.active, "system_stopped");
		const interruptedMidWork =
			entry.restartRequest?.kind !== "shell" &&
			entry.summary.agentId !== null &&
			resolveSessionFacets(entry.summary).turnOwner === "agent";
		entry.active.session.stop(interruptedMidWork ? { interrupted: true } : undefined);
		if (entry.pendingAntigravityForkPromptForResume?.filePath === null)
			updateSummary(entry, { warningMessage: ANTIGRAVITY_FORK_PROMPT_MISSING_HINT });
		if (interruptedSessionCleanup) {
			interruptedSessionCleanup().catch(() => {
				// Best effort: cleanup failure is non-critical.
			});
		}
	}

	private applySessionEvent(
		entry: SessionEntry,
		event: SessionTransitionEvent,
		domainEventTiming?: SummaryWriteDomainEventTiming,
		preserveHistoricalUserHandoff = false,
	): RuntimeTaskSessionSummary {
		let completedClaudeTrust = false;
		if (entry.active && entry.summary.agentId === "claude") {
			if (event.type === "agent.prompt-ready" && this.claudeTrustStep.has(entry.active)) return entry.summary;
			if (event.type === "hook.to_in_progress" || event.type === "hook.to_review") {
				completedClaudeTrust = this.claudeTrustStep.has(entry.active);
				this.finishClaudeWorkspaceTrust(entry.active);
			}
		}
		const transition = reduceSessionTransition(entry.summary, event);
		if (!transition.changed) {
			if (completedClaudeTrust) this.publishTerminalSessionAdoptionRecordForRuntimeRestart(entry.summary.taskId);
			return entry.summary;
		}
		if (transition.clearAttentionBuffer && entry.active && !this.claudeTrustStep.has(entry.active)) {
			if (entry.active.workspaceTrustBuffer !== null) {
				entry.active.workspaceTrustBuffer = "";
			}
		}
		// Stage 4 反转后 reducer patch 直接携带 facet（不再写 legacy state）→ 解阻塞此处旧的瞬态 patch.state
		// 读。改读 patch 的 facet：`isAwaitingUserReviewTurn(patchFacets)` 与旧 `patch.state==="awaiting_review"`
		// 逐项等价（hook.to_review + 非中断 exit → true；prompt-ready/to_in_progress 回 running 与中断 exit → false）。
		if (
			entry.active &&
			transition.changed &&
			isAwaitingUserReviewTurn({
				turnOwner: transition.patch.turnOwner ?? null,
				liveness: transition.patch.liveness ?? "none",
				userTurnKind: transition.patch.userTurnKind ?? null,
			})
		) {
			entry.active.awaitingCodexPromptAfterEnter = false;
		}
		if (
			entry.active &&
			transition.patch.userTurnKind &&
			MODAL_USER_DECISION_TURN_KINDS.has(transition.patch.userTurnKind)
		) {
			this.stopAutomaticSubmissionAndSettleInterruptedDelivery(entry, true);
		}
		if (entry.active && transition.patch.turnOwner !== "agent") {
			entry.active.inFlightHookToolCallCount = 0;
			entry.active.hasLiveShellToolProcess = false;
			if (transition.patch.liveness !== "live") {
				entry.active.activeHookSubagentCount = 0;
			}
		}
		if (event.type === "hook.to_review" || event.type === "agent.terminal-status-user-turn") {
			const { userTurnKind } = transition.patch;
			const observedAtMs = domainEventTiming?.domainEventObservedAtEpochMs;
			if (userTurnKind === "interrupted") {
				// Claude 的转录中断标记明确来自用户。Codex 的 interrupted 也可能由外部中止。
				const byUser = entry.summary.agentId === "claude" && event.reviewReason === "hook";
				transition.patch.interruptionEvidence = buildTaskInterruptionEvidence(
					entry.summary,
					byUser ? "user_interrupted" : "interrupted",
					observedAtMs,
				);
			} else if (userTurnKind === "error" && !transition.patch.agentTurnFailureReportedByHarness) {
				transition.patch.interruptionEvidence = buildTaskInterruptionEvidence(
					entry.summary,
					"turn_failed",
					observedAtMs,
				);
			}
		}
		const updatedSummary = updateSummary(
			entry,
			{
				...transition.patch,
				...(preserveHistoricalUserHandoff && transition.patch.turnOwner === "user"
					? {
							lastAgentConversationUserHandoffObservation:
								entry.summary.lastAgentConversationUserHandoffObservation ?? null,
						}
					: {}),
				...(event.type === "hook.to_review" &&
				domainEventTiming?.hookEventDeliveryIdempotencyKey &&
				entry.summary.runtimeSessionIncarnationId
					? {
							lastAppliedHookReviewLifecycleEventDelivery: {
								deliveryIdempotencyKey: domainEventTiming.hookEventDeliveryIdempotencyKey,
								capturedAtEpochMs: Math.min(domainEventTiming.domainEventObservedAtEpochMs ?? now(), now()),
								runtimeSessionIncarnationId: entry.summary.runtimeSessionIncarnationId,
							},
						}
					: {}),
			},
			now(),
			domainEventTiming,
		);
		if (entry.active && transition.patch.turnOwner === "agent") {
			this.syncActiveBackgroundWorkSummary(entry, false);
		}
		if (completedClaudeTrust) this.publishTerminalSessionAdoptionRecordForRuntimeRestart(entry.summary.taskId);
		return updatedSummary;
	}

	private ensureStallScanRunning(): void {
		if (this.stallScanInterval !== null) {
			return;
		}
		const interval = setInterval(() => {
			// scanForStalls 现为 async（idle-live 自愈需读全屏镜像快照）；吞掉 rejection，绝不让一次扫描异常掀翻 interval。
			// 但必须留痕：日志里没有 stall-detected 本应说明「没卡住」，扫描整轮失败时同样一行都没有，两者要能区分。
			void this.scanForStalls().catch((error: unknown) =>
				reportSuppressedFailure("session-manager.scan-for-stalls", error),
			);
		}, STALL_SCAN_INTERVAL_MS);
		// Don't keep Node alive just for this probe; production has other refs.
		interval.unref?.();
		this.stallScanInterval = interval;
	}

	private scanForStalls(): Promise<void> {
		if (this.stallScanInFlight) return this.stallScanInFlight;
		const scan = this.scanEntriesForStalls().finally(() => {
			this.stallScanInFlight = null;
		});
		this.stallScanInFlight = scan;
		return scan;
	}

	private async scanEntriesForStalls(): Promise<void> {
		const currentTime = now();
		for (const [taskId, entry] of this.entries.entries()) {
			if (entry.summary.taskConversationSessionNativeIdentityRecovery)
				void this.advanceTaskSessionNativeConversationIdentityRecovery(entry).catch(() => {});
			if (entry.active && isCodexReviewMisclassificationNativeReconciliationCandidate(entry.summary)) {
				await this.inspectCodexNativeTurnBeforeReviewSessionReclamation(taskId);
			}
			// 首轮落盘看门狗与回合无关（卡在信任对话框时 turnOwner 仍是 agent，但也可能已被翻成 user），
			// 所以排在下面的回合门控之前。
			if (entry.active?.kanbanAssignedCursorAgentChatFirstPromptPersistenceWatch) {
				await this.advanceKanbanAssignedCursorAgentChatFirstPromptPersistenceWatch(entry, currentTime);
			}
			// parked（已派发后台工作、等自行恢复）跳过卡顿扫描：parked 主 agent 是 {agent,live,null}（active turn）
			// 且空闲在 prompt，输出基线很快过 stall 阈值，不跳过会误报 [tui-freeze] stall-detected。
			if (
				!entry.active ||
				!isSummaryInActiveTurn(entry.summary) ||
				isParkedAwaitingDispatchedBackgroundWork(entry.summary)
			) {
				entry.lastStallLoggedAt = null;
				continue;
			}
			if (entry.summary.agentId === null) {
				// Skip raw shell sessions; the stall probe is scoped to agent TUIs.
				continue;
			}
			// 针对处于 agent 回合且对话静默接近 Running 静默分层阈值的非 Codex 会话，按 60 秒节流探查
			// 独立 pgid 的 shell 工具命令子进程（排除 MCP/harness 常驻辅助进程），避免长跑脚本/测试被误标为静默。
			// Codex 已有更精确的原生后台终端执行读数（readCurrentCodexNativeTurnExecution），跳过通用 ps 探测以免干扰单飞扫描与原生完工判定。
			if (resolveSessionFacets(entry.summary).turnOwner === "agent" && entry.summary.agentId !== "codex") {
				const capturedActive = entry.active;
				const effBaseline =
					resolveLastEffectiveAgentConversationActivityObservation(entry.summary)?.observedAtMs ??
					entry.summary.agentResponseGenerationTurnStarted?.startedAt ??
					entry.summary.startedAt;
				const effQuietMs = effBaseline ? currentTime - effBaseline : 0;
				if (effQuietMs < SHELL_TOOL_PROCESS_PROBE_QUIET_THRESHOLD_MS) {
					if (capturedActive.hasLiveShellToolProcess) {
						capturedActive.hasLiveShellToolProcess = false;
						this.syncActiveBackgroundWorkSummary(entry, true);
					}
				} else if (
					currentTime - (capturedActive.lastShellToolProcessProbeAtMs ?? 0) >=
					SHELL_TOOL_PROCESS_PROBE_MIN_INTERVAL_MS
				) {
					const alreadyHasNativeOrHookBg =
						hasActiveAntigravityNativeBackgroundWork(capturedActive.antigravityNativeBackgroundWorkObservation) ||
						capturedActive.inFlightHookToolCallCount > 0 ||
						capturedActive.activeHookSubagentCount > 0;
					if (capturedActive.hasLiveShellToolProcess || !alreadyHasNativeOrHookBg) {
						capturedActive.lastShellToolProcessProbeAtMs = currentTime;
						const shellPids = await this.readLiveDescendantPidsForAntigravityRetentionDiagnostics(
							entry,
							capturedActive,
							"shell_tool_commands_only",
						);
						if (entry.active !== capturedActive) {
							continue;
						}
						if (shellPids !== null) {
							const nextHasLiveShellToolProcess = shellPids.length > 0;
							if (capturedActive.hasLiveShellToolProcess !== nextHasLiveShellToolProcess) {
								capturedActive.hasLiveShellToolProcess = nextHasLiveShellToolProcess;
								this.syncActiveBackgroundWorkSummary(entry, true);
							}
						}
					}
				}
			}
			// 复查活性：异步探活期间 PTY 若已退出，跳过后续读取避免空指针中断整轮扫描。
			if (!entry.active) {
				continue;
			}
			// 周期补判在途投递结束后暂存的 Antigravity 未闭合 ask_question。
			this.replayDeferredAntigravityPendingAskQuestionIfReady(taskId);
			if (!entry.active) {
				continue;
			}
			// Antigravity 正在等待原生后台任务/子代理时跳过 [tui-freeze] stall-detected 误报，
			// 同时复用卡顿扫描周期执行节流的疑似陈旧后台计数健康检查（主路径 idle + bg>0 不会进回收扫描器）。
			if (
				entry.summary.agentId === "antigravity" &&
				hasActiveAntigravityNativeBackgroundWork(entry.active.antigravityNativeBackgroundWorkObservation)
			) {
				await this.maybeEmitAntigravityBackgroundWorkRetentionDiagnostic(taskId, entry, {
					reason: "background_wait_health_check",
				});
				entry.lastStallLoggedAt = null;
				continue;
			}
			// 任何代理正在合法等待后台任务、活跃子代理、在途工具或存活 shell 工具子进程时，
			// 必须维持正常 Running，绝不触发 stall 告警或 idle_stall 自动交棒 Review。
			if (
				resolveSessionFacets(entry.summary).turnOwner === "agent" &&
				(isParkedAwaitingDispatchedBackgroundWork(entry.summary) ||
					hasActiveBackgroundWorkEvidence(entry.summary.activeBackgroundWork))
			) {
				entry.lastStallLoggedAt = null;
				continue;
			}
			// idle-live 自愈：完工却不退出、turnOwner 卡在 agent 的会话，距最近实质产出超阈值 + 确停在交互提示符 →
			// 主动 transitionToReview 翻入 user 回合（现有客户端 effect 随即把卡物理搬进 Review）。必须先于下方
			// lastOutputAt 基线的 log 逻辑——光标重绘让 lastOutputAt 恒新鲜，log 分支会在 elapsed<阈值处提前 continue，
			// 永远够不到这条自愈（正是本 bug 的病灶）。
			if (await this.attemptIdleStallAutoReview(taskId, entry, currentTime)) {
				entry.lastStallLoggedAt = null;
				continue;
			}
			const baseline = entry.summary.lastOutputAt ?? entry.summary.startedAt;
			if (!baseline) {
				continue;
			}
			const elapsed = currentTime - baseline;
			if (elapsed < this.stallThresholdMs) {
				entry.lastStallLoggedAt = null;
				continue;
			}
			if (entry.lastStallLoggedAt !== null && entry.lastStallLoggedAt >= baseline) {
				continue;
			}
			logTuiFreezeWarning(
				`[tui-freeze] stall-detected taskId=${taskId} agentId=${entry.summary.agentId} pid=${entry.summary.pid ?? "(none)"} state=${entry.summary.state} elapsedMs=${elapsed} thresholdMs=${this.stallThresholdMs}`,
			);
			entry.lastStallLoggedAt = baseline;
		}
	}

	// 空闲自愈要求有效活动静默超阈值及当前提示符就绪；Codex 还必须有同代原生回合已经结束的证明。
	// 输入框可用不证明回合结束，历史缓冲中的提示符也不能压过原生 inProgress。
	// 查询未知只推迟本次自动交棒，下一轮有界补证；真实 Stop、退出和模态待答仍走各自的领域事件。
	// 返回是否已翻转，翻转后的 user 回合由下方 owner 守卫阻止重复动作。
	private async attemptIdleStallAutoReview(
		taskId: string,
		entry: SessionEntry,
		currentTime: number,
	): Promise<boolean> {
		// agent 回合专属：scanForStalls 顶部 gate 用的 isSummaryInActiveTurn 等价旧 state∈{running,awaiting_review}，
		// 对 user 回合（awaiting_review）也为 true——若不在此另加 turnOwner==="agent" 强门控，翻入 review 后每轮扫描
		// 都会再次进来、重复打 stall-auto-review 日志并空跑镜像读（transitionToReview 的 reducer 虽会空转、状态不变，
		// 但日志刷屏 + 无谓 IO）。此守卫即自限的真正闸门：翻转后 turnOwner=user，下轮在此直接返回。
		if (resolveSessionFacets(entry.summary).turnOwner !== "agent") {
			return false;
		}
		// 在途投递或合法后台等待（park / 活跃子代理 / 在途工具 / 存活 shell 进程）一律挡住空闲自愈。
		if (
			this.hasPendingProgrammaticTaskChatInputDelivery(taskId) ||
			isParkedAwaitingDispatchedBackgroundWork(entry.summary) ||
			hasActiveBackgroundWorkEvidence(entry.summary.activeBackgroundWork)
		)
			return false;
		const substantiveBaseline = resolveIdleStallAutoReviewBaselineAtMs(entry.summary);
		if (!substantiveBaseline || currentTime - substantiveBaseline <= IDLE_STALL_AUTO_REVIEW_THRESHOLD_MS) {
			return false;
		}
		const summaryBeforeRead = cloneSummary(entry.summary);
		if (entry.summary.agentId === "codex") {
			const result = await this.readCurrentCodexNativeTurnExecution(entry);
			// 原生输入框在执行中也可使用。只有明确结束的当前原生回合才允许提示符兜底交棒。
			// 容量失败与原生中断也是 finished，但不能当成正常完工交棒。
			if (!result || result.observation.executionStatus !== "finished") return false;
			if (
				result.observation.nativeTurnStatus === "failed" ||
				result.observation.nativeTurnStatus === "interrupted" ||
				result.observation.threadStatus === "systemError"
			)
				return false;
		}
		if (entry.summary.agentId === "antigravity") {
			// Antigravity 在 working / tool_use 或等待原生后台任务/子代理期间输入框仍允许排队输入；
			// 只有明确处于 idle 且无在途后台工作时才允许 idle_stall 兜底。
			if (
				!entry.active ||
				!isAntigravityActiveProcessEligibleForIdleStallAutoReview({
					terminalState: entry.active.antigravityLastTerminalState,
					backgroundWork: entry.active.antigravityNativeBackgroundWorkObservation,
				})
			) {
				return false;
			}
		}
		let readiness: TaskChatInputDeliveryReadiness;
		try {
			readiness = await this.resolveInteractivePromptReadiness(entry);
		} catch {
			// 镜像快照读取抖动不应打断整轮 stall 扫描：本轮跳过自愈，下轮再判。
			return false;
		}
		if (readiness !== "prompt") {
			return false;
		}
		// await 期间会话可能已结束 / 已被别的路径翻出 agent 回合：翻转前复查仍是活跃 agent 回合，避免误翻。
		const current = this.entries.get(taskId);
		if (
			!current ||
			current !== entry ||
			!current.active ||
			this.claudeTrustStep.has(current.active) ||
			resolveSessionFacets(current.summary).turnOwner !== "agent" ||
			isParkedAwaitingDispatchedBackgroundWork(current.summary) ||
			hasActiveBackgroundWorkEvidence(current.summary.activeBackgroundWork) ||
			(current.summary.agentId === "antigravity" &&
				!isAntigravityActiveProcessEligibleForIdleStallAutoReview({
					terminalState: current.active.antigravityLastTerminalState,
					backgroundWork: current.active.antigravityNativeBackgroundWorkObservation,
				})) ||
			buildCodexNativeAgentTurnExecutionSemanticGuard(current.summary) !==
				buildCodexNativeAgentTurnExecutionSemanticGuard(summaryBeforeRead) ||
			resolveIdleStallAutoReviewBaselineAtMs(current.summary) !== substantiveBaseline
		) {
			return false;
		}
		const idleMs = currentTime - substantiveBaseline;
		logTuiFreezeWarning(
			`[tui-freeze] stall-auto-review taskId=${taskId} agentId=${current.summary.agentId} pid=${current.summary.pid ?? "(none)"} idleMs=${idleMs} reason=idle_stall`,
		);
		this.transitionToReview(taskId, "idle_stall");
		return true;
	}

	dispose(): void {
		this.codexCapturedDraftPromptRecoveryCoordinator?.dispose();
		for (const coordinator of this.automaticFailureContinuationCoordinators.values())
			coordinator.suspendForRuntimeShutdown();
		if (this.automaticFailureContinuationRestoreRetryTimer)
			clearTimeout(this.automaticFailureContinuationRestoreRetryTimer);
		this.automaticFailureContinuationRestoreRetryTimer = null;
		for (const timer of this.automaticFailureContinuationTimers.values()) clearTimeout(timer);
		this.automaticFailureContinuationTimers.clear();
		this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown = true;
		this.nativeExecutionReadAbortController.abort();
		this.nativeExecutionReadRetriesByConversationSessionId.clear();
		if (this.stallScanInterval !== null) {
			clearInterval(this.stallScanInterval);
			this.stallScanInterval = null;
		}
		// 在途的退避计时器必须一并掐掉：manager 都要没了，几秒后再把一个会话拉起来只会留下一条
		// 没人管的 PTY。此前这里只清 stallScanInterval，是因为当时自动重启路径上根本没有计时器。
		for (const entry of this.entries.values()) {
			this.cancelPendingAutoRestart(entry);
			this.cancelPendingHarnessBackgroundSessionReclaimWatch(entry);
		}
	}

	private setTerminalStateMirror(entry: SessionEntry, mirror: TerminalStateMirror | null): void {
		if (entry.terminalStateMirror && entry.terminalStateMirror !== mirror) {
			entry.terminalStateMirrorRetirementCount = (entry.terminalStateMirrorRetirementCount ?? 0) + 1;
		}
		entry.terminalStateMirror = mirror;
	}

	private ensureEntry(taskId: string): SessionEntry {
		assertNotHomeAgentSession(taskId);
		const existing = this.entries.get(taskId);
		if (existing) {
			return existing;
		}
		const created: SessionEntry = {
			summary: createDefaultSummary(taskId),
			active: null,
			terminalStateMirror: null,
			terminalStateMirrorRetirementCount: 0,
			listenerIdCounter: 1,
			listeners: new Map(),
			restartRequest: null,
			suppressAutoRestartOnExit: false,
			consecutiveFailedFastExitAutoRestartCount: 0,
			recentAutoRestartTimestampsWithinRollingHour: [],
			pendingAutoRestartBackoffTimer: null,
			pendingAutoRestart: null,
			autoRestartCancellationGeneration: 0,
			pendingAntigravitySeededStartupPromptForAutoRestart: null,
			harnessBackgroundSessionReclaimWatchState: createIdleHarnessBackgroundSessionReclaimWatchState(),
			lastStallLoggedAt: null,
		};
		this.entries.set(taskId, created);
		return created;
	}

	// 「这条会话此刻允不允许被自动重启」的门禁。刻意只做门禁、不碰任何计数：真正的判定（退避多久、
	// 该不该熔断）与随之而来的状态变更全部落在 scheduleAutoRestart 里。
	//
	// 原实现把「消耗一格重启配额」写在这里，于是调用方一旦在拿到 true 之后因别的原因没有真的重启
	// （scheduleAutoRestart 的 pendingAutoRestart 早退就是现成的一条），配额就白白少一格——留下的是
	// 一类「计了但没发生」的账，事后没人推得回来。
	private isTaskSessionEligibleForAutoRestart(entry: SessionEntry): boolean {
		if (entry.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover) return false;
		const wasSuppressed = entry.suppressAutoRestartOnExit;
		entry.suppressAutoRestartOnExit = false;
		if (wasSuppressed) {
			return false;
		}
		// parked 会话的 PTY 退出不自动重启：重启会拿原始 prompt 起一个全新 agent，丢掉「我派发了后台、正在等」的
		// 上下文。park 入口已设 suppressAutoRestartOnExit=true（上面的 wasSuppressed 通常已拦下），此处再读 parked
		// 作 belt-and-suspenders，覆盖 suppress 因故被提前消费却仍 parked 的情形。
		if (isParkedAwaitingDispatchedBackgroundWork(entry.summary)) {
			return false;
		}
		if (entry.listeners.size === 0 || entry.restartRequest?.kind !== "task") {
			return false;
		}
		return true;
	}

	// 人因入口（手动启动 / 刷新 / 回收会话恢复）落地时给熔断计数清账。
	//
	// 这一条不能省：三条人因入口此前一条都不复位计数，而 this.entries 全仓没有任何 delete/clear——
	// 熔断态会一直挂到进程重启，用户按刷新按不动它。复位点挂在 startTaskSession 而不是
	// refreshTaskTerminal，是因为前者是所有人因入口的公共下游，一次覆盖三条，更难漏；判据用
	// 「本次启动的来源不是自动重启」，否则 scheduleAutoRestart 调的也是 startTaskSession，
	// 熔断器会自我赦免、永不触发。
	//
	// 进程级的 fast-exit 小时窗**不**在这里清：那是全进程共享的读数，一个任务上的人工干预
	// 没有理由替别的任务解禁。
	private clearAutoRestartCircuitBreakStateOnHumanInitiatedStart(entry: SessionEntry): void {
		entry.consecutiveFailedFastExitAutoRestartCount = 0;
		entry.recentAutoRestartTimestampsWithinRollingHour = [];
	}

	// 作废这个 task 上一切在途的自动重启：既掐退避计时器，也让**已经在跑、正排队等启动闸门**的那一次
	// 在拿到闸门后自行放弃。后者不能靠计时器解决——首次退避是 0ms，那一次压根没有计时器。
	private cancelPendingAutoRestart(entry: SessionEntry): void {
		entry.autoRestartCancellationGeneration += 1;
		entry.pendingAntigravitySeededStartupPromptForAutoRestart = null;
		if (entry.pendingAutoRestartBackoffTimer === null) {
			return;
		}
		clearTimeout(entry.pendingAutoRestartBackoffTimer);
		entry.pendingAutoRestartBackoffTimer = null;
	}

	private scheduleAutoRestart(
		entry: SessionEntry,
		previousIncarnationLifetimeMs: number | null,
		exitCode: number | null = null,
		previousIncarnationEstablishedProgressBeforeExit = false,
		interruptionKind?: RuntimeTaskInterruptionKind | null,
		isCodexRoutingRetry = false,
	): void {
		if ((entry.pendingAutoRestart && !isCodexRoutingRetry) || entry.pendingAutoRestartBackoffTimer) {
			return;
		}
		const restartRequest = entry.restartRequest;
		if (!restartRequest || restartRequest.kind !== "task") {
			return;
		}
		const currentTime = now();
		entry.recentAutoRestartTimestampsWithinRollingHour = pruneAutoRestartTimestampsToRollingHour(
			entry.recentAutoRestartTimestampsWithinRollingHour,
			currentTime,
		);
		this.recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour = pruneAutoRestartTimestampsToRollingHour(
			this.recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour,
			currentTime,
		);

		const isRoutingFailure =
			restartRequest.request.agentId === "codex" &&
			entry.summary.agentId === "codex" &&
			(interruptionKind === "routing_failed" || interruptionKind === "routing_timeout");
		const generation = entry.summary.runtimeSessionIncarnationId;
		const nativeId = entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId;
		const routingRetryId =
			isRoutingFailure &&
			generation &&
			nativeId?.trim() &&
			this.hasIndependentTaskNativeConversationIdentity(entry) &&
			!isForkChildIdentityMissing(restartRequest.request, entry.summary) &&
			!isCodexRoutingRetry
				? nativeId
				: undefined;
		const decision = deriveTaskSessionAutoRestartDecision({
			codexRoutingFailure: routingRetryId
				? "retry"
				: isRoutingFailure
					? "stop"
					: isCodexRoutingRetry &&
							!previousIncarnationEstablishedProgressBeforeExit &&
							isImmediateStartupErrorExitCode(exitCode)
						? "retry_startup_error"
						: undefined,
			previousIncarnationLifetimeMs,
			exitCode,
			previousIncarnationEstablishedProgressBeforeExit,
			forkChildIdentityMissing: isForkChildIdentityMissing(restartRequest.request, entry.summary),
			consecutiveFailedFastExitAutoRestartCount: entry.consecutiveFailedFastExitAutoRestartCount,
			recentAutoRestartTimestampsForThisTaskWithinRollingHour: entry.recentAutoRestartTimestampsWithinRollingHour,
			recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour:
				this.recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour,
		});
		entry.consecutiveFailedFastExitAutoRestartCount = decision.nextConsecutiveFailedFastExitAutoRestartCount;

		recordTaskSessionAutoRestartDecision({
			taskId: entry.summary.taskId,
			decisionKind: decision.kind,
			circuitBreakReason: decision.kind === "circuit_broken" ? decision.circuitBreakReason : null,
			backoffMs: decision.kind === "restart_after_backoff" ? decision.backoffMs : null,
			previousIncarnationLifetimeMs,
			previousIncarnationCountsAsHealthy: decision.previousIncarnationCountsAsHealthy,
			consecutiveFailedFastExitAutoRestartCount: decision.nextConsecutiveFailedFastExitAutoRestartCount,
			autoRestartCountForThisTaskWithinRollingHour: entry.recentAutoRestartTimestampsWithinRollingHour.length,
			fastExitAutoRestartCountAcrossAllTasksWithinRollingHour:
				this.recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour.length,
			// 决定循环能否持续的门控：降到 0 就停，这解释了成环为何往往自行终止而不留痕迹。
			listenerCount: entry.listeners.size,
		});

		if (decision.kind === "circuit_broken") {
			const pending = entry.pendingAntigravitySeededStartupPromptForAutoRestart;
			entry.pendingAntigravitySeededStartupPromptForAutoRestart = null;
			logTuiFreezeError(
				`[tui-freeze] auto-restart-circuit-broken taskId=${entry.summary.taskId} agentId=${entry.summary.agentId ?? "(none)"} reason=${decision.circuitBreakReason} exitCode=${exitCode ?? "null"} consecutiveFastExits=${decision.nextConsecutiveFailedFastExitAutoRestartCount} perTaskRestartsThisHour=${entry.recentAutoRestartTimestampsWithinRollingHour.length}`,
			);
			void this.publishAutoRestartCircuitBreak(entry, decision.circuitBreakReason, exitCode, pending !== null).catch(
				() => {},
			);
			return;
		}

		entry.recentAutoRestartTimestampsWithinRollingHour.push(currentTime);
		if (!decision.previousIncarnationCountsAsHealthy) {
			this.recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour.push(currentTime);
		}

		if (decision.backoffMs === 0) {
			this.runAutoRestartNow(entry, restartRequest.request);
			return;
		}
		const retryStillTargetsOriginalSession = routingRetryId
			? () =>
					entry.summary.runtimeSessionIncarnationId === generation &&
					entry.summary.agentId === "codex" &&
					entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId === routingRetryId &&
					this.hasIndependentTaskNativeConversationIdentity(entry) &&
					!entry.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover &&
					!isParkedAwaitingDispatchedBackgroundWork(entry.summary)
			: undefined;
		entry.pendingAutoRestartBackoffTimer = setTimeout(() => {
			entry.pendingAutoRestartBackoffTimer = null;
			// 醒来后重新校验，而不是照着当初的判断硬跑：退避这几秒里用户完全可能已经自己把会话拉起来
			// （active 非空）、或者关掉了终端面板（没有监听者了）、或者会话已被切成别的通道（restartRequest
			// 不再是 task）。任何一条成立都意味着这次重启已经没有意义，甚至会把人刚起的会话顶掉。
			if (entry.active !== null || entry.listeners.size === 0 || entry.restartRequest?.kind !== "task") {
				return;
			}
			if (routingRetryId) {
				if (entry.restartRequest !== restartRequest || !retryStillTargetsOriginalSession?.()) return;
			}
			this.runAutoRestartNow(entry, entry.restartRequest.request, retryStillTargetsOriginalSession);
		}, decision.backoffMs);
	}

	// 熔断是**用户可见**的终态，不是静默放弃：会话会一直停在这里直到有人手动刷新，
	// 不说清楚的话表现就是「任务莫名其妙不动了」。异步只是为了先读一眼上一代留在镜像里的最后一行输出——熔断后
	// 不会再有新一代，晚几个微任务写不会和谁竞争。
	private async publishAutoRestartCircuitBreak(
		entry: SessionEntry,
		circuitBreakReason: TaskSessionAutoRestartCircuitBreakReason,
		exitCode: number | null = null,
		hasUndispatchedAntigravitySeededStartupPrompt = false,
	): Promise<void> {
		const expectedMirror = entry.terminalStateMirror;
		const expectedIncarnationId = entry.summary.runtimeSessionIncarnationId;
		const screenSnapshot = await expectedMirror?.getScreenSnapshot().catch(() => null);
		// await 期间若已有并发手动刷新/重启拉起新一代或替换了镜像，绝不把旧一代的熔断警告写到新会话上。
		if (
			entry.active !== null ||
			entry.terminalStateMirror !== expectedMirror ||
			entry.summary.runtimeSessionIncarnationId !== expectedIncarnationId
		) {
			return;
		}
		const circuitBreakMessage = describeTaskSessionAutoRestartCircuitBreak(
			circuitBreakReason,
			screenSnapshot
				? selectLastNonEmptyAgentTerminalOutputLine(screenSnapshot.lines.map((line) => line.text))
				: null,
			exitCode,
			hasUndispatchedAntigravitySeededStartupPrompt && !entry.pendingAntigravityForkPromptForResume,
		);
		// 只保留打开复刻子会话失败的提示，其他告警可能在退出后已经过时。
		const message =
			(entry.summary.warningMessage === ANTIGRAVITY_FORK_OPEN_FAILED_WARNING
				? ANTIGRAVITY_FORK_OPEN_FAILED_WARNING
				: "") +
			circuitBreakMessage +
			(entry.pendingAntigravityForkPromptForResume
				? pendingForkPromptHint(entry.pendingAntigravityForkPromptForResume)
				: "");
		const summary = updateSummary(entry, { warningMessage: message });
		const output = Buffer.from(`\r\n[kanban] ${message}\r\n`, "utf8");
		// 也写进镜像：只发给当前监听者的话，之后才挂上来的终端（换标签页、重新打开面板）拿到的
		// restore 快照里没有这句话，用户看到的就是「会话停在这儿、屏幕上什么都没说」。
		entry.terminalStateMirror?.applyOutput(output);
		for (const listener of entry.listeners.values()) {
			listener.onOutput?.(output);
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
	}

	private runAutoRestartNow(
		entry: SessionEntry,
		request: StartTaskSessionRequest,
		retryStillTargetsOriginalSession?: () => boolean,
	): void {
		const cancellationGenerationWhenScheduled = entry.autoRestartCancellationGeneration;
		const metadataWhenScheduled = entry.summary.taskConversationSessionMetadata;
		const isAutoRestartStillRequested = () =>
			retryStillTargetsOriginalSession?.() !== false &&
			!this.taskSessionNativeConversationIdentityRecoveryStoppedForRuntimeShutdown &&
			this.entries.get(request.taskId) === entry &&
			entry.autoRestartCancellationGeneration === cancellationGenerationWhenScheduled &&
			entry.summary.taskConversationSessionMetadata === metadataWhenScheduled &&
			!entry.suppressAutoRestartOnExit &&
			entry.listeners.size > 0;
		const arrival = createTaskSessionStartRequestArrival();
		if (retryStillTargetsOriginalSession)
			arrival.codexRoutingRetryNativeId = entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId;
		let pendingAutoRestart: Promise<void> | null = null;
		pendingAutoRestart = (async () => {
			try {
				await this.pendingAbnormalExitEvidenceCaptureByTaskId.get(request.taskId);
				// 自己拿闸门、拿到之后**再复查一次**，而不是直接调 startTaskSession：排队等闸门的这段时间里
				// 用户完全可能已经把会话停掉、或自己重新起了一条。等待期间 entry.active 是 null，
				// 停止入口会在各自的空守卫处早退，唯一能拦住这一次的就是这里的复查。
				await this.runTaskSessionStartExclusivelyPerTask(request.taskId, async () => {
					if (!isAutoRestartStillRequested()) {
						return;
					}
					if (entry.active !== null || entry.listeners.size === 0 || entry.restartRequest?.kind !== "task") {
						return;
					}
					const requestForRestart = cloneStartTaskSessionRequest(request);
					if (requestForRestart.agentId === "antigravity") {
						requestForRestart.prompt = "";
						requestForRestart.images = undefined;
						requestForRestart.startInPlanMode = undefined;
						requestForRestart.antigravityCarryForwardUndispatchedSeededStartupPrompt = undefined;
						const pendingSeededStartup = entry.pendingAntigravitySeededStartupPromptForAutoRestart;
						if (
							pendingSeededStartup &&
							entry.summary.agentNativeConversationSessionIdentity?.sourceAgentId === "antigravity" &&
							entry.summary.agentNativeConversationSessionIdentity.nativeSessionId ===
								pendingSeededStartup.conversationId
						) {
							requestForRestart.antigravityCarryForwardUndispatchedSeededStartupPrompt = pendingSeededStartup;
						}
						requestForRestart.priorAgentConversationResumption ??= createPriorAgentConversationResumption(
							"automatic_restart_after_agent_process_exit",
						);
						requestForRestart.args = removeAntigravityConversationSelectionAndPromptFromStartupArguments(
							requestForRestart.args,
							requestForRestart.cwd,
						);
						if (requestForRestart.additionalAgentStartupArgumentsForThisRestart) {
							try {
								requestForRestart.additionalAgentStartupArgumentsForThisRestart =
									removeAntigravityConversationSelectionPromptAndModeFromStartupArguments(
										requestForRestart.additionalAgentStartupArgumentsForThisRestart,
										requestForRestart.cwd,
									);
							} catch {
								requestForRestart.additionalAgentStartupArgumentsForThisRestart = undefined;
							}
						}
					}
					if (requestForRestart.agentId === "codex") {
						if (retryStillTargetsOriginalSession) {
							requestForRestart.taskAgentSessionInitialization = undefined;
							requestForRestart.taskConversationSessionContextForkSourceNativeSessionId = undefined;
						}
						// 异常恢复接回当前原生对话；原始需求与 Plan 起步只属于首次启动。
						requestForRestart.prompt = "";
						requestForRestart.images = undefined;
						requestForRestart.startInPlanMode = undefined;
						requestForRestart.priorAgentConversationResumption ??= createPriorAgentConversationResumption(
							"automatic_restart_after_agent_process_exit",
						);
						requestForRestart.args = removeCodexConversationSelectionAndPromptFromStartupArguments(
							requestForRestart.args,
						);
						if (requestForRestart.additionalAgentStartupArgumentsForThisRestart)
							requestForRestart.additionalAgentStartupArgumentsForThisRestart =
								removeCodexConversationSelectionAndPromptFromStartupArguments(
									requestForRestart.additionalAgentStartupArgumentsForThisRestart,
								);
						// 路由重试只跟随本次退避和原 ID，不创建可在监听者离开或身份改变后另行执行的持久意图。
						if (
							!retryStillTargetsOriginalSession &&
							(await this.deferTaskSessionResumeWaitingForNativeConversationIdentity(
								entry,
								requestForRestart,
								true,
							))
						)
							return;
					}
					if (requestForRestart.taskConversationSessionContextForkSourceNativeSessionId) {
						if (
							await this.deferTaskSessionResumeWaitingForNativeConversationIdentity(entry, {
								...requestForRestart,
								priorAgentConversationResumption:
									requestForRestart.priorAgentConversationResumption ??
									createPriorAgentConversationResumption("automatic_restart_after_agent_process_exit"),
							})
						)
							return;
						if (isForkChildIdentityMissing(requestForRestart, entry.summary)) {
							this.refuseResumeBeforeSpawnWithExplanationInTerminalStateMirror(
								entry,
								requestForRestart,
								"协作 fork 会话崩溃后尚未记录独立子会话原生 ID，已停止自动重启，避免重新 fork 主会话或重复投递首条消息。请检查原生会话后重新创建协作会话。",
							);
						}
						// 首次 fork 请求只负责创建子会话；崩溃后必须按最新 child 身份续跑，不能再重放来源与首条消息。
						requestForRestart.priorAgentConversationResumption ??= createPriorAgentConversationResumption(
							"automatic_restart_after_agent_process_exit",
						);
					}
					await this.startTaskSessionHoldingPerTaskStartExclusivity(
						requestForRestart,
						"auto_restart_after_pty_exit",
						arrival,
						undefined,
						isAutoRestartStillRequested,
					);
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (retryStillTargetsOriginalSession && entry.summary.warningMessage === message) return;
				const summary = updateSummary(entry, {
					warningMessage: message,
				});
				const output = Buffer.from(`\r\n[kanban] ${message}\r\n`, "utf8");
				for (const listener of entry.listeners.values()) {
					listener.onOutput?.(output);
					listener.onState?.(cloneSummary(summary));
				}
				this.emitSummary(summary);
			} finally {
				if (entry.pendingAutoRestart === pendingAutoRestart) {
					entry.pendingAutoRestart = null;
				}
			}
		})();
		entry.pendingAutoRestart = pendingAutoRestart;
	}

	// 任务会话启动失败的统一收尾：把失败原因写进这份新镜像并**装载**它，再把会话标成 failed 并广播。
	//
	// 「装载而不是 dispose」是本方法存在的全部理由：换代块已经把 entry.terminalStateMirror 置空，
	// 失败时若不回填，这个 task 的 restore 快照就永久为空——而前端把「空快照 + pid 为空」当作
	// 「服务器死过一次、镜像已丢」的权威信号去自动续跑，且那道守卫是 per-终端实例的。
	// 空快照永久化 ⇒ 每个挂上来的终端实例都续跑一次，每次续跑失败又把空快照续上。
	//
	// 抽成一处是因为**每一条**启动失败路径都必须这样收尾。历史上只有 spawn 那一条做了，
	// 准备阶段（工作目录物化 / adapter 准备）抛出时既漏装载又漏 dispose，环照转不误。
	private async rollbackUnspawnedKanbanAssignedAgentNativeConversationSessionIdentityAfterPreSpawnCancellation(
		taskId: string,
		expectedAssignedNativeSessionId: string,
	): Promise<void> {
		const rollback =
			this.terminalSessionManagerOptions
				.rollbackUnspawnedKanbanAssignedAgentNativeConversationSessionIdentityImmediately;
		if (!rollback) {
			return;
		}
		try {
			await rollback(taskId, expectedAssignedNativeSessionId, () => {
				const currentEntry = this.entries.get(taskId);
				return currentEntry ? cloneSummary(currentEntry.summary) : null;
			});
		} catch (error) {
			logTuiFreezeWarning(
				`[tui-freeze] agent-native-identity-rollback-after-prespawn-cancel-failed taskId=${taskId} error=${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private installPreLaunchGateRejectionTerminalStateMirror(input: {
		entry: SessionEntry;
		terminalStateMirror: TerminalStateMirror;
		rejectionMessage: string;
		stoppedPriorActiveProcess: boolean;
	}): void {
		const { entry, terminalStateMirror, rejectionMessage, stoppedPriorActiveProcess } = input;
		const rejectionBanner = Buffer.from(`\r\n[kanban] ${rejectionMessage}\r\n`, "utf8");
		terminalStateMirror.applyOutput(rejectionBanner);
		this.setTerminalStateMirror(entry, terminalStateMirror);
		const targetAgentId = entry.summary.agentId;
		const priorFacets = resolveSessionFacets(entry.summary);
		let summaryPatch: Partial<RuntimeTaskSessionSummary>;
		if (stoppedPriorActiveProcess) {
			const keepUserTurnAfterPriorProcessStopped =
				priorFacets.turnOwner === "user" && entry.summary.reviewReason !== "error";
			const targetReviewReason = keepUserTurnAfterPriorProcessStopped ? entry.summary.reviewReason : null;
			// 保留 user 回合时直接写完整三元组、保留原有 userTurnKind（含 question/plan_review/permission 模态待答），
			// 绝不经 buildTerminalFacetPatch("awaiting_review") 重算冲写。
			summaryPatch = {
				...(keepUserTurnAfterPriorProcessStopped
					? {
							turnOwner: "user" as const,
							liveness: "exited" as const,
							userTurnKind: priorFacets.userTurnKind,
						}
					: buildTerminalFacetPatch(entry.summary, "idle", {
							reviewReason: null,
							pid: null,
							agentId: targetAgentId,
						})),
				pid: null,
				reviewReason: targetReviewReason,
				restorationContinuationGuardState: "inactive",
			};
		} else if (entry.summary.startedAt === null) {
			summaryPatch = {
				...buildTerminalFacetPatch(entry.summary, "idle", {
					reviewReason: null,
					pid: null,
					agentId: targetAgentId,
				}),
				pid: null,
				reviewReason: null,
				restorationContinuationGuardState: "inactive",
			};
		} else {
			const preserveNonLiveUserTurn = priorFacets.turnOwner === "user" && entry.summary.reviewReason !== "error";
			const targetReviewReason = preserveNonLiveUserTurn ? entry.summary.reviewReason : null;
			if (LIVENESS_VALUES_CLAIMING_RUNNING_AGENT_PROCESS.includes(priorFacets.liveness)) {
				summaryPatch = {
					...(preserveNonLiveUserTurn
						? {
								turnOwner: "user" as const,
								liveness: "exited" as const,
								userTurnKind: priorFacets.userTurnKind,
							}
						: buildTerminalFacetPatch(entry.summary, "idle", {
								reviewReason: null,
								pid: null,
								agentId: targetAgentId,
							})),
					pid: null,
					reviewReason: targetReviewReason,
					restorationContinuationGuardState: "inactive",
				};
			} else {
				summaryPatch = {
					turnOwner: priorFacets.turnOwner,
					liveness: priorFacets.liveness,
					userTurnKind: priorFacets.userTurnKind,
					pid: null,
					restorationContinuationGuardState: "inactive",
				};
			}
		}
		const summary = updateSummary(entry, summaryPatch);
		for (const listener of entry.listeners.values()) {
			listener.onOutput?.(rejectionBanner);
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
	}

	private installFailureExplainingTerminalStateMirrorAndMarkTaskSessionFailed(
		entry: SessionEntry,
		request: StartTaskSessionRequest,
		terminalStateMirror: TerminalStateMirror,
		failureMessage: string,
		warningMessage: string | null = null,
	): void {
		const failureExplanation = Buffer.from(`\r\n[kanban] ${failureMessage}\r\n`, "utf8");
		terminalStateMirror.applyOutput(failureExplanation);
		this.setTerminalStateMirror(entry, terminalStateMirror);
		const summary = updateSummary(entry, {
			...buildTerminalFacetPatch(entry.summary, "failed", {
				reviewReason: "error",
				pid: null,
				agentId: request.agentId,
			}),
			interruptionEvidence: buildTaskInterruptionEvidence(
				entry.summary,
				classifyTaskInterruptionError(failureMessage) ?? "startup_failed",
			),
			agentId: request.agentId,
			workspacePath: request.cwd,
			pid: null,
			startedAt: null,
			lastOutputAt: null,
			reviewReason: "error",
			exitCode: null,
			warningMessage,
			lastHookAt: null,
			latestHookActivity: null,
			// 现在的错误是没启动成功，不再是上一轮的触限等错误。
			...(entry.summary.agentTurnFailureReportedByHarness ? { agentTurnFailureReportedByHarness: null } : {}),
			latestTurnCheckpoint: null,
			previousTurnCheckpoint: null,
			restorationContinuationGuardState: "inactive",
			...(request.taskConversationSessionMetadata
				? { taskConversationSessionMetadata: request.taskConversationSessionMetadata }
				: {}),
		});
		recordTaskInterruptionFailureMessage(
			request.workspaceId ?? this.terminalSessionManagerOptions.automaticFailureContinuationWorkspaceId,
			summary,
			failureMessage,
		);
		// 只写镜像不够：镜像只服务**之后**才挂上来的 viewer（restore 快照）。启动那一刻已经开着面板的人
		// （新任务恰恰如此——卡片一进 In Progress 面板就挂上了）收不到这句话，看到的是一块空终端，
		// 面板只能猜成「会话随上一个运行时没了」。与 refresh banner / 熔断说明同一做法：镜像 + 当前监听者都给。
		for (const listener of entry.listeners.values()) {
			listener.onOutput?.(failureExplanation);
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
	}

	private emitSummary(summary: RuntimeTaskSessionSummary): void {
		const snapshot = cloneSummary(summary);
		for (const listener of this.summaryListeners) {
			listener(snapshot);
		}
		this.scheduleTerminalSessionAdoptionRecordPublication(summary.taskId);
	}

	// 只对 hosted 会话生效（句柄实现了推送方法）；进程内 PtySession 下什么都不做，既有时序不受影响。
	private scheduleTerminalSessionAdoptionRecordPublication(taskId: string): void {
		const active = this.entries.get(taskId)?.active;
		if (!active?.session.publishTerminalSessionAdoptionRecordForRuntimeRestart) {
			return;
		}
		if (this.pendingTerminalSessionAdoptionRecordPublicationTimersByTaskId.has(taskId)) {
			return;
		}
		const publicationTimer = setTimeout(() => {
			this.pendingTerminalSessionAdoptionRecordPublicationTimersByTaskId.delete(taskId);
			this.publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId);
		}, TERMINAL_SESSION_ADOPTION_RECORD_PUBLICATION_DEBOUNCE_MS);
		publicationTimer.unref?.();
		this.pendingTerminalSessionAdoptionRecordPublicationTimersByTaskId.set(taskId, publicationTimer);
	}

	private publishTerminalSessionAdoptionRecordForRuntimeRestart(taskId: string): void {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active?.session.publishTerminalSessionAdoptionRecordForRuntimeRestart) {
			return;
		}
		active.session.publishTerminalSessionAdoptionRecordForRuntimeRestart(
			buildTerminalSessionAdoptionRecord({
				summary: cloneSummary(entry.summary),
				active,
				recordedAtEpochMs: now(),
				terminalModesAreKnown: entry.terminalStateMirror?.terminalModesAreKnown,
			}),
		);
	}
}
