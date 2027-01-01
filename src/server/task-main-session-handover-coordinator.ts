import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";
import type { AcpTaskSessionService } from "../acp-client-session/acp-task-session-service";
import { toSessionContextCoreHarnessKind } from "../agent-session-history/session-context-core-transcript-bridge";
import {
	materializeSessionProgressiveContextBundleFromJsonl,
	readCanonicalSessionTranscriptJsonlFromPaths,
} from "../agent-session-history/session-progressive-context-bundle";
import { loadSessionProvenance } from "../agent-session-history/session-provenance";
import {
	collectTaskMainSessionHandoverMaterial,
	type TaskMainSessionHandoverUserIntentContextProvider,
} from "../agent-session-history/task-main-session-handover-material-provider";
import { readBacklogTaskStartReadinessOperation } from "../backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { resolveRecordedCodexConversationHome } from "../codex-conversation-storage/codex-conversation-storage-home";
import type { RuntimeConfigState } from "../config/runtime-config";
import {
	getRuntimeAgentCatalogEntry,
	isLocalNativeChatSession,
	resolveRuntimeAgentSessionTransportFromSummary,
} from "../core/agent-catalog";
import { splitAgentPromptImageAttachmentReferences } from "../core/agent-prompt-image-attachment-reference";
import { DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS } from "../core/agent-session-transport-selection";
import {
	type RuntimeBoardCard,
	type RuntimeBoardData,
	type RuntimeCommandRunResponse,
	type RuntimeTaskSessionSummary,
	runtimeTaskSessionSummarySchema,
} from "../core/api-contract";
import {
	isNeverStartedPlaceholderWithoutRuntimeIdentity,
	isTaskCardMainSessionNeverSuccessfullyLaunched,
	MODAL_USER_DECISION_TURN_KINDS,
	resolvePreferredTaskSessionSummary,
	resolveSessionFacets,
} from "../core/session-activity";
import {
	doesResolvedTaskAgentPermissionModeWidenPermissionsBeyondRequest,
	resolveTaskAgentPermissionModeFromLegacyAutonomousFlag,
} from "../core/task-agent-permission-mode";
import { getTaskColumnId } from "../core/task-board-mutations";
import {
	doesConversationSessionBelongToTask,
	projectTaskConversationSessionsForMainSessionBinding,
	resolveMainTaskConversationSessionId,
} from "../core/task-main-conversation-session-binding";
import {
	getTaskMainSessionHandoverNativeForkAvailability,
	isTaskMainSessionHandoverAgentSupported,
	listTaskMainSessionHandoverTargetCapabilities,
	validateTaskMainSessionHandoverModelOverride,
} from "../core/task-main-session-handover-agent-capabilities";
import type {
	TaskMainSessionHandoverCancelRequest,
	TaskMainSessionHandoverInterruptRequest,
	TaskMainSessionHandoverMaterial,
	TaskMainSessionHandoverMaterialSelection,
	TaskMainSessionHandoverPrepareResponse,
	TaskMainSessionHandoverRecord,
	TaskMainSessionHandoverRecoverWithNewCodexSessionRequest,
	TaskMainSessionHandoverRequest,
	TaskMainSessionHandoverRetryRequest,
	TaskMainSessionHandoverStatusResponse,
} from "../core/task-main-session-handover-contract";
import {
	buildDefaultTaskMainSessionHandoverReportPromptBody,
	HANDOVER_MATERIAL_FILE_PATH_PLACEHOLDER,
	isInitialPromptHandover,
	isTaskMainSessionHandoverCleanSwitchWithoutPrompt,
	isTaskMainSessionHandoverExistingTarget,
	isTaskMainSessionHandoverNativeForkRequested,
	normalizeTaskMainSessionHandoverCustomReportPromptBody,
	normalizeTaskMainSessionHandoverMaterialSelection,
	resolveTaskMainSessionHandoverTargetAgentId,
	taskMainSessionHandoverAgentIdSchema,
	taskMainSessionHandoverExistingPeerAgentIdSchema,
	taskMainSessionHandoverMaterialSchema,
	taskMainSessionHandoverRecoverWithNewCodexSessionRequestSchema,
	taskMainSessionHandoverRecoveryReceiptReferenceSchema,
	taskMainSessionHandoverRecoveryReceiptSchema,
	taskMainSessionHandoverRequestSchema,
} from "../core/task-main-session-handover-contract";
import {
	createPendingTaskMessageInjectionRecord,
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
	recordTaskMessageTerminalDeliveryOutcome,
	type TaskMessageInjectionRecord,
	withTaskMessageInjectionLedgerLock,
} from "../core/task-message-injection-ledger";
import {
	resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock,
	TaskExecutionBlockedByPeerInstanceOwnershipTransferError,
} from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { isTerminalInputBoxContention } from "../core/terminal-input-box-contention";
import { lockedFileSystem } from "../fs/locked-file-system";
import type { KanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-lookups-backed-by-workspace-state-files";
import { completeTaskMainSessionHandoverAfterUserMessage } from "../state/complete-task-main-session-handover-after-user-message";
import type { RecoverableHookReviewLifecycleEventDeliveries } from "../state/recoverable-hook-review-lifecycle-event-deliveries";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { taskMessageDraftStore } from "../state/task-message-draft-store";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	listWorkspaceIndexEntries,
	loadPersistedWorkspaceStateById,
	mutateWorkspaceState,
} from "../state/workspace-state";
import { isBinaryAvailableOnPath } from "../terminal/command-discovery";
import type { TerminalSessionManager } from "../terminal/session-manager";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import type { TaskCardActionPerTaskCommandSerializer } from "../trpc/task-card-action-per-task-command-serializer";
import { getTaskWorkspacePathInfo } from "../workspace/task-worktree";
import {
	type PreparedCodexMainSessionHandoverNativeFork,
	prepareCodexMainSessionHandoverNativeFork,
	prepareCodexMainSessionHandoverRecoveryNativeFork,
	TaskMainSessionHandoverExecutionProhibitedError,
} from "./codex-main-session-handover-native-fork";
import {
	beginTaskMainSessionHandoverMachineEvidenceAttempt,
	canRetryTaskMainSessionHandoverMachineEvidence,
	fingerprintTaskMainSessionHandoverRecoveryEvidence,
	isOriginalHandoverInterruptionProcessConfirmedAbsent,
	recordTaskMainSessionHandoverReportAcceptanceScanProgress,
} from "./task-main-session-handover-automatic-recovery";
import {
	assertTaskMainSessionHandoverExistingTargetBinding,
	captureTaskMainSessionHandoverExistingTargetBinding,
	getTaskMainSessionHandoverExistingPeerUnavailableReason,
} from "./task-main-session-handover-existing-target";
import {
	freezeInitialPrompt,
	initialPromptPermission,
	initialPromptSnapshot,
	initialPromptVersion,
	loadInitialPrompt,
} from "./task-main-session-handover-initial-prompt";
import { prepareTaskMainSessionHandoverTranscriptNativeFork } from "./task-main-session-handover-native-fork";
import {
	queryCursorMainSessionHandoverAcceptedHumanFollowup,
	queryTaskMainSessionHandoverReportAcceptance,
} from "./task-main-session-handover-report-acceptance";
import {
	assertOriginalBacklogTaskLaunchOccurred,
	assertTaskMainSessionHandoverCardCanExecute,
	assertTaskMainSessionHandoverStartIsCurrent,
	MAIN_SESSION_HANDOVER_ORIGINAL_BACKLOG_LAUNCH_UNCONFIRMED,
	TaskMainSessionHandoverShelvedError,
	type TaskMainSessionHandoverStartContext,
} from "./task-main-session-handover-start-eligibility";

function buildDurableNewHandoverTargetSummary(input: {
	taskId: string;
	card: RuntimeBoardCard;
	record: TaskMainSessionHandoverRecord;
	workspacePath: string;
	taskAgentPermissionMode: ReturnType<typeof resolveTaskAgentPermissionModeFromLegacyAutonomousFlag>;
	scopedRuntimeConfig: Pick<RuntimeConfigState, "agentAutonomousModeEnabled"> &
		Partial<Pick<RuntimeConfigState, "ompAgentSessionTransportForNewTasks">>;
	source?: RuntimeTaskSessionSummary;
	nativeFork?: {
		nativeSessionId: string;
		transcriptPath: string;
		codexConversationStorageHomeDirectoryPath?: string;
		sourceCompletedTurnCount?: number | null;
	} | null;
}): RuntimeTaskSessionSummary {
	const { taskId, card, record, workspacePath, taskAgentPermissionMode, scopedRuntimeConfig, source, nativeFork } =
		input;
	const targetAgentId = resolveTaskMainSessionHandoverTargetAgentId(record.destination);
	const targetModelOverride = validateTaskMainSessionHandoverModelOverride(record.destination, record.modelId);
	const terminalAgentModelOverrideSettings = targetModelOverride.ok ? targetModelOverride.override : undefined;
	return runtimeTaskSessionSummarySchema.parse({
		taskId: record.targetTaskConversationSessionId,
		state: "idle",
		agentId: targetAgentId,
		workspacePath,
		pid: null,
		startedAt: null,
		updatedAt: Date.now(),
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...(nativeFork
			? {
					agentNativeConversationSessionIdentity: {
						sourceAgentId: targetAgentId,
						nativeSessionId: nativeFork.nativeSessionId,
						transcriptPath: nativeFork.transcriptPath,
						observedAt: Date.now(),
					},
					codexConversationStorageHomeDirectoryPath: nativeFork.codexConversationStorageHomeDirectoryPath,
				}
			: {}),
		turnOwner: null,
		liveness: "none",
		userTurnKind: null,
		taskConversationSessionMetadata: {
			workspaceTaskId: taskId,
			taskConversationSessionRole: "main",
			taskConversationSessionRoleAtCreation: "task_collaborator",
			taskConversationSessionHasHeldMainResponsibility: true,
			taskAutomationSuspendedForMainSessionHandover: true,
			taskConversationSessionContextSource: nativeFork ? "forked_from_main_current_turn" : "started_from_scratch",
			parentTaskConversationSessionId: nativeFork ? (source?.taskId ?? null) : null,
			mainSessionOriginTurnNumber: nativeFork?.sourceCompletedTurnCount ?? null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: isInitialPromptHandover(record.destination) ? null : "读取交接材料并汇报现状",
			// 与主绑定一起落盘，冷恢复不依赖首次 start 已经写入快照。
			taskConversationSessionLaunchSettings: {
				taskAgentPermissionMode,
				...(card.codexReasoningEffortOverride
					? { codexReasoningEffortOverride: card.codexReasoningEffortOverride }
					: {}),
				...(terminalAgentModelOverrideSettings ? { terminalAgentModelOverrideSettings } : {}),
				...(record.destination.kind === "new_agent_session"
					? {
							startInPlanMode:
								record.startNewTargetInPlanMode ??
								(targetAgentId === "codex" ? (record.includeCodexPlanPrefix ?? true) : true),
						}
					: {}),
				sessionTransport:
					nativeFork && source
						? resolveRuntimeAgentSessionTransportFromSummary(source)
						: targetAgentId === "omp"
							? (scopedRuntimeConfig.ompAgentSessionTransportForNewTasks ??
								DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS)
							: "pty_terminal",
			},
		},
	});
}

export const MAIN_SESSION_HANDOVER_REPORT_SOURCE = "task_main_session_handover";
export const MAIN_SESSION_HANDOVER_REPORT_MARKER = "KANBAN_MAIN_SESSION_HANDOVER_REPORT:";

class TaskMainSessionHandoverContextChoiceRequiredError extends Error {}

interface HandoverCoordinatorDependencies {
	drafts?: Pick<typeof taskMessageDraftStore, "save">;
	getAcpTaskSessionService?: (scope: RuntimeTrpcWorkspaceScope) => Promise<AcpTaskSessionService>;
	userIntentContextProvider?: TaskMainSessionHandoverUserIntentContextProvider;
	prepareNativeFork?: typeof prepareCodexMainSessionHandoverNativeFork;
	prepareRecoveryNativeFork?: typeof prepareCodexMainSessionHandoverRecoveryNativeFork;
	prepareTranscriptNativeFork?: typeof prepareTaskMainSessionHandoverTranscriptNativeFork;
	queryReportAcceptance?: typeof queryTaskMainSessionHandoverReportAcceptance;
	hasConfirmedTurnCompletion: RecoverableHookReviewLifecycleEventDeliveries["hasConfirmedTurnCompletion"];
	now?: () => number;
	getTerminalManager: (scope: RuntimeTrpcWorkspaceScope) => Promise<TerminalSessionManager>;
	loadScopedRuntimeConfig: (
		scope: RuntimeTrpcWorkspaceScope,
	) => Promise<
		Pick<RuntimeConfigState, "agentAutonomousModeEnabled"> &
			Partial<Pick<RuntimeConfigState, "ompAgentSessionTransportForNewTasks">>
	>;
	startTaskSession: (
		scope: RuntimeTrpcWorkspaceScope,
		input: Parameters<RuntimeTrpcContext["runtimeApi"]["startTaskSession"]>[1],
		context: TaskMainSessionHandoverStartContext,
	) => ReturnType<RuntimeTrpcContext["runtimeApi"]["startTaskSession"]>;
	sendTaskChatMessage: RuntimeTrpcContext["runtimeApi"]["sendTaskChatMessage"];
	serializer: TaskCardActionPerTaskCommandSerializer;
	runCommand: (command: string, cwd: string) => Promise<RuntimeCommandRunResponse>;
	broadcastState: (workspaceId: string, workspacePath: string) => Promise<void> | void;
	warn: (message: string) => void;
}

function initialPromptUnavailableReason(agentId: string) {
	// 这些适配器通过首条用户输入携带工作区指导。空启动会漏掉指导，拼入原题则改变首发正文。
	return ["antigravity", "cursor", "kimi"].includes(agentId)
		? "当前 Agent 依靠首条输入接收工作区指导，暂不能单独发送原题。"
		: undefined;
}

function assertInitialPromptOrigin(verifiedLocalBrowser: boolean) {
	if (!verifiedLocalBrowser)
		throw new TRPCError({ code: "FORBIDDEN", message: "按原题交接需要由本实例已核验的真人网页发起。" });
}

function findCard(board: RuntimeBoardData, taskId: string): RuntimeBoardCard {
	const card = board.columns.flatMap((column) => column.cards).find((candidate) => candidate.id === taskId);
	if (!card) throw new TRPCError({ code: "NOT_FOUND", message: "任务已不存在。" });
	return card;
}

function replaceCard(board: RuntimeBoardData, taskId: string, change: (card: RuntimeBoardCard) => RuntimeBoardCard) {
	return {
		...board,
		columns: board.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) => (card.id === taskId ? change(card) : card)),
		})),
	};
}

export function isConversationSessionStillGenerating(summary: RuntimeTaskSessionSummary | null | undefined): boolean {
	if (!summary) return false;
	const facets = resolveSessionFacets(summary);
	return (
		facets.turnOwner === "agent" &&
		(facets.liveness === "live" || facets.liveness === "starting" || facets.liveness === "retrying")
	);
}

function interruptionIdentity(summary: RuntimeTaskSessionSummary) {
	return {
		taskConversationSessionId: summary.taskId,
		agentId: summary.agentId,
		nativeSessionId: summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
		workingDirectoryPath: summary.workspacePath,
		runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
		pid: summary.pid,
		startedAt: summary.startedAt,
		agentResponseGenerationTurnSequence: summary.agentResponseGenerationTurnSequence,
		promptSubmissionAttemptedAtMs: summary.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? null,
	};
}
function interruptionFingerprint(summary: RuntimeTaskSessionSummary) {
	return createHash("sha256")
		.update(JSON.stringify(interruptionIdentity(summary)))
		.digest("hex");
}

function captureInterruptions(sessions: (RuntimeTaskSessionSummary | undefined)[], confirmed?: string[]) {
	return sessions.flatMap((summary) => {
		if (!summary || !isConversationSessionWaitingBeforeHandover(summary)) return [];
		if (confirmed && !confirmed.includes(interruptionFingerprint(summary)))
			throw new TRPCError({ code: "CONFLICT", message: "阻塞会话或回合已变化，未中断，请核对最新状态。" });
		return [
			{
				...interruptionIdentity(summary),
				agentId: taskMainSessionHandoverAgentIdSchema.parse(summary.agentId),
				stopAttemptCount: 0,
				lastStopAttemptAtMs: null,
				confirmedStoppedAtMs: null,
				lastError: null,
			},
		];
	});
}

function describeConversationSessionHandoverBlock(
	summary: RuntimeTaskSessionSummary | null | undefined,
): NonNullable<TaskMainSessionHandoverPrepareResponse["blockingConversationSessions"]>[number] | null {
	if (!summary) return null;
	const facets = resolveSessionFacets(summary);
	const identity = {
		taskConversationSessionId: summary.taskId,
		interruptionFingerprint: interruptionFingerprint(summary),
	};
	if (facets.userTurnKind === "needs_input" || facets.liveness === "starting" || facets.liveness === "retrying")
		return {
			...identity,
			reason: "awaiting_state_verification",
			description: "状态待核验：正在确认原生输入状态或等待控制端点就绪。",
		};
	if (facets.userTurnKind !== null && MODAL_USER_DECISION_TURN_KINDS.has(facets.userTurnKind))
		return {
			...identity,
			reason: "awaiting_explicit_user_decision",
			description: "明确待答：仍有问题、权限请求或计划审批需要处理。",
		};
	return isConversationSessionStillGenerating(summary)
		? { ...identity, reason: "generating", description: "正在生成：Agent 回合尚未结束。" }
		: null;
}

function isConversationSessionWaitingBeforeHandover(
	summary: RuntimeTaskSessionSummary | null | undefined,
	record?: TaskMainSessionHandoverRecord,
): boolean {
	const interrupted = record?.blockingSessionInterruptionRequests?.find(
		(entry) => entry.taskConversationSessionId === summary?.taskId,
	);
	if (
		summary &&
		record?.busySessionHandoverStrategy === "interrupt_blocking_sessions" &&
		interrupted?.confirmedStoppedAtMs != null &&
		summary.pid === null &&
		["none", "exited", "failed", "interrupted"].includes(resolveSessionFacets(summary).liveness) &&
		summary.agentId === interrupted.agentId &&
		summary.workspacePath === interrupted.workingDirectoryPath &&
		summary.startedAt === interrupted.startedAt &&
		(summary.runtimeSessionIncarnationId == null ||
			summary.runtimeSessionIncarnationId === interrupted.runtimeSessionIncarnationId) &&
		(summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null) === interrupted.nativeSessionId
	)
		return false;
	return describeConversationSessionHandoverBlock(summary) !== null;
}

function currentHandoverStatus(
	record: TaskMainSessionHandoverRecord | null,
	sessions: Record<string, RuntimeTaskSessionSummary>,
) {
	if (record?.status !== "waiting_for_sessions_to_stop") return { record };
	const blockingConversationSessions = [
		record.sourceTaskConversationSessionId,
		record.targetTaskConversationSessionId,
	].flatMap((id) => {
		const summary = sessions[id];
		const block = isConversationSessionWaitingBeforeHandover(summary, record)
			? describeConversationSessionHandoverBlock(summary)
			: null;
		return block ? [block] : [];
	});
	return { record, blockingConversationSessions };
}

const systemIntent = () =>
	buildTaskMutationIntentForKanbanRuntimeSystemComponent(
		"runtime_task_main_session_handover",
		"task_main_session_handover_coordinator",
	);
const reportDeliveryKey = (record: TaskMainSessionHandoverRecord) =>
	`${record.handoverId}:report:${record.reportDeliveryAttempt}`;

function isHandoverPendingProgress(record: TaskMainSessionHandoverRecord | undefined): boolean {
	return Boolean(
		record &&
			(["waiting_for_sessions_to_stop", "report_delivery_pending"].includes(record.status) ||
				(record.status === "awaiting_user_message" &&
					resolveTaskMainSessionHandoverTargetAgentId(record.destination) === "cursor" &&
					record.automaticRecovery?.classification !== "execution_prohibited") ||
				(record.status === "failed" &&
					record.automaticRecovery?.classification === "waiting_for_machine_evidence")),
	);
}

function isReportDefinitelyUndelivered(
	record: TaskMainSessionHandoverRecord,
	delivery: TaskMessageInjectionRecord | null | undefined,
): boolean {
	if (!delivery) return record.reportDeliveryStartedAt === null;
	return (
		delivery.terminal_delivery_status === "delivery_failed" &&
		[
			"no_active_terminal_session",
			"terminal_prompt_readiness_timeout",
			"human_terminal_contention_timeout",
			"terminal_input_box_contended_but_unstashable",
			"agent_awaiting_user_decision_timeout",
			"cancelled_before_delivery",
		].includes(delivery.terminal_delivery_failure_reason ?? "")
	);
}

function assertHandoverReportTargetExecutionEligibility(input: {
	workspaceId: string;
	card: RuntimeBoardCard;
	record: TaskMainSessionHandoverRecord;
	summary: RuntimeTaskSessionSummary | undefined;
}) {
	const { card, record, summary } = input;
	if (record.existingTargetSessionBinding)
		assertTaskMainSessionHandoverExistingTargetBinding({
			workspaceId: input.workspaceId,
			card,
			binding: record.existingTargetSessionBinding,
			target: summary,
		});
	const expectedWorkingDirectoryPath =
		record.reportAcceptanceProbe?.workingDirectoryPath ??
		record.reportNativeIdentityCaptureBinding?.workingDirectoryPath;
	if (
		resolveMainTaskConversationSessionId(card) !== record.targetTaskConversationSessionId ||
		!summary ||
		summary.agentId !== resolveTaskMainSessionHandoverTargetAgentId(record.destination) ||
		!doesConversationSessionBelongToTask(summary, card.id) ||
		(record.reportAcceptanceProbe?.targetAgentId && record.reportAcceptanceProbe.targetAgentId !== summary.agentId) ||
		(!summary.agentNativeConversationSessionIdentity &&
			record.reportNativeIdentityCaptureBinding &&
			record.reportNativeIdentityCaptureBinding.runtimeSessionIncarnationId !==
				summary.runtimeSessionIncarnationId) ||
		(expectedWorkingDirectoryPath &&
			(!summary.workspacePath || resolve(summary.workspacePath) !== resolve(expectedWorkingDirectoryPath))) ||
		(record.reportAcceptanceProbe &&
			(summary.agentNativeConversationSessionIdentity?.sourceAgentId !==
				resolveTaskMainSessionHandoverTargetAgentId(record.destination) ||
				summary.agentNativeConversationSessionIdentity.nativeSessionId !==
					record.reportAcceptanceProbe.nativeSessionId))
	)
		throw new TaskMainSessionHandoverExecutionProhibitedError(
			"报告接受事实与当前执行资格分开核验：当前主绑定、原生身份或工作目录归属已经变化，未继续执行。",
		);
}

const REDACTED_TRANSCRIPT_REFERENCE_LABEL = "已隐藏原会话 transcript 路径";

export function applyTaskMainSessionHandoverMaterialSelection(
	material: TaskMainSessionHandoverMaterial,
	selectionInput?: Partial<TaskMainSessionHandoverMaterialSelection> | null,
): TaskMainSessionHandoverMaterial {
	const selection = normalizeTaskMainSessionHandoverMaterialSelection(selectionInput);
	const excludedPlanPathSet = new Set(
		selection.excludedPlanReferencePaths.map((entry) => resolve(material.workspacePath, entry)),
	);
	const redactTranscriptPaths = (text: string): string => {
		if (selection.includeTranscriptReferences) return text;
		let redacted = text;
		for (const transcriptPath of material.transcriptReferences) {
			if (transcriptPath) {
				redacted = redacted.replaceAll(transcriptPath, () => REDACTED_TRANSCRIPT_REFERENCE_LABEL);
			}
		}
		return redacted;
	};
	const planReferences = selection.includePlanReferences
		? material.planReferences
				.filter((plan) => !excludedPlanPathSet.has(resolve(material.workspacePath, plan.absolutePath)))
				.map((plan) =>
					selection.includeTranscriptReferences
						? plan
						: { ...plan, evidenceDescription: redactTranscriptPaths(plan.evidenceDescription) },
				)
		: [];
	const embeddedPlanReferences = selection.includeEmbeddedPlanReferences
		? material.embeddedPlanReferences?.map((plan) =>
				selection.includeTranscriptReferences
					? plan
					: { ...plan, sourceReference: redactTranscriptPaths(plan.sourceReference) },
			)
		: [];
	const lastAgentMessage =
		selection.includeLastAgentMessage && material.lastAgentMessage
			? selection.includeTranscriptReferences
				? material.lastAgentMessage
				: {
						...material.lastAgentMessage,
						sourceReference:
							material.transcriptReferences.includes(material.lastAgentMessage.sourceReference) ||
							/\.jsonl$/u.test(material.lastAgentMessage.sourceReference)
								? REDACTED_TRANSCRIPT_REFERENCE_LABEL
								: redactTranscriptPaths(material.lastAgentMessage.sourceReference),
					}
			: null;
	const intentMissingSet = new Set(material.userIntentContext?.missingContextParts ?? []);
	const missingMaterialDescriptions = !selection.includeMissingMaterialDescriptions
		? []
		: material.missingMaterialDescriptions.filter((entry) => {
				if (!selection.includeUserIntentContext && intentMissingSet.has(entry)) return false;
				if (
					!selection.includeWorkspaceGitState &&
					(/^无法读取任务工作目录的 git 状态/u.test(entry) || /^无法确认任务工作目录的 HEAD/u.test(entry))
				)
					return false;
				if (!selection.includePlanReferences) {
					if (
						/^计划引用不可读取：/u.test(entry) ||
						/^尚未找到明确关联的可读计划/u.test(entry) ||
						/^尚未找到可确认关联的计划/u.test(entry)
					)
						return false;
					if (!selection.includeEmbeddedPlanReferences && /计划正文与历史用户消息已保留/u.test(entry))
						return false;
				} else if (/^计划引用不可读取：/u.test(entry)) {
					const unreadablePath = entry.slice("计划引用不可读取：".length).trim();
					if (excludedPlanPathSet.has(resolve(material.workspacePath, unreadablePath))) return false;
				}
				if (
					!selection.includeTranscriptReferences &&
					(/^无法读取已确认的 transcript：/u.test(entry) ||
						/^缺少可读取的精确 transcript/u.test(entry) ||
						/^预览只扫描 transcript 头尾/u.test(entry) ||
						(/^交接预览达到读取预算/u.test(entry) && /transcript/u.test(entry)))
				)
					return false;
				if (!selection.includeLastAgentMessage && /^缺少可确认的最后(一条|连续) agent 正文/u.test(entry))
					return false;
				return true;
			});
	return {
		...material,
		taskPrompt: selection.includeTaskPrompt ? material.taskPrompt : "",
		currentWorkPhaseGoal: selection.includeCurrentWorkPhaseGoal ? material.currentWorkPhaseGoal : null,
		planReferences,
		embeddedPlanReferences,
		transcriptReferences: selection.includeTranscriptReferences ? material.transcriptReferences : [],
		lastAgentMessage,
		workspaceGitStatus: selection.includeWorkspaceGitState ? material.workspaceGitStatus : null,
		workspaceHeadCommit: selection.includeWorkspaceGitState ? material.workspaceHeadCommit : null,
		userIntentContext: selection.includeUserIntentContext ? material.userIntentContext : undefined,
		missingMaterialDescriptions,
	};
}

export function renderTaskMainSessionHandoverReportPrompt(record: TaskMainSessionHandoverRecord): string {
	const targetAgentId = resolveTaskMainSessionHandoverTargetAgentId(record.destination);
	const codexPlanPrefix = targetAgentId === "codex" && (record.includeCodexPlanPrefix ?? true) ? "/plan " : "";
	const handoverMdPath = join(record.materialDirectoryPath ?? "", "HANDOVER.md");
	const normalizedCustomBody = record.customReportPromptBody
		? normalizeTaskMainSessionHandoverCustomReportPromptBody(record.customReportPromptBody)
		: "";
	const bodyTemplate = normalizedCustomBody.trim()
		? normalizedCustomBody
		: buildDefaultTaskMainSessionHandoverReportPromptBody(record.materialSelection);
	const renderedBody = bodyTemplate
		.replaceAll(HANDOVER_MATERIAL_FILE_PATH_PLACEHOLDER, () => handoverMdPath)
		.trimEnd();
	return `${codexPlanPrefix}${MAIN_SESSION_HANDOVER_REPORT_MARKER}${record.handoverId}:report:${record.reportDeliveryAttempt}\n${renderedBody}`;
}

function resolveHandoverSourceSummary(
	card: RuntimeBoardCard,
	sessions: Record<string, RuntimeTaskSessionSummary>,
): RuntimeTaskSessionSummary {
	const sessionId = resolveMainTaskConversationSessionId(card);
	const existing = sessions[sessionId];
	// 原生对话宿主与原任务 ID 绑定，尚不能降为可恢复的前主会话。须在停止或更换绑定前拒绝。
	if (
		(sessionId === card.id &&
			(card.initialSessionTransport || card.resumeSessionTransport || card.sessionTransportSwitch)) ||
		isLocalNativeChatSession(existing)
	) {
		throw new TRPCError({
			code: "PRECONDITION_FAILED",
			message: "原生对话暂不支持交接主会话。可用全新上下文创建协作会话。",
		});
	}
	if (existing && isTaskMainSessionHandoverAgentSupported(existing.agentId)) {
		if (!doesConversationSessionBelongToTask(existing, card.id))
			throw new TRPCError({ code: "BAD_REQUEST", message: "来源会话不属于当前任务。" });
		return existing;
	}
	const declaredAgentId = existing?.agentId ?? card.mostRecentlyLaunchedAgentSessionAgentId ?? card.agentId;
	if (!isTaskMainSessionHandoverAgentSupported(declaredAgentId))
		throw new TRPCError({ code: "BAD_REQUEST", message: "当前 Agent 不在维护中的可启动交接能力范围内。" });
	if (existing) return { ...existing, agentId: declaredAgentId };
	// 旧任务可能只剩启动设置；保留确切 session ID，缺失身份与历史由材料层明确列出。
	return runtimeTaskSessionSummarySchema.parse({
		taskId: sessionId,
		workspacePath: null,
		agentId: declaredAgentId,
		state: "idle",
		pid: null,
		startedAt: null,
		updatedAt: Date.now(),
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	});
}

function validateExistingAgentTarget(
	card: RuntimeBoardCard,
	target: RuntimeTaskSessionSummary | undefined,
	expectedAgentId: string,
): asserts target is RuntimeTaskSessionSummary {
	const reason = target ? getTaskMainSessionHandoverExistingPeerUnavailableReason(card, target) : "所选会话已不存在。";
	if (!target || target.agentId !== expectedAgentId || reason) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: reason ?? "所选会话的 Agent 与请求不符。",
		});
	}
}

async function persistHandoverMaterial(
	workspaceId: string,
	taskId: string,
	record: TaskMainSessionHandoverRecord,
	material: TaskMainSessionHandoverMaterial,
): Promise<string> {
	const selection = normalizeTaskMainSessionHandoverMaterialSelection(record.materialSelection);
	const filteredMaterial = applyTaskMainSessionHandoverMaterialSelection(material, selection);
	const directory = join(
		getRuntimeHomePath(),
		"cross-task-handoff-artifacts",
		workspaceId,
		`task-${taskId}-main-session-handover`,
		record.handoverId,
	);
	await mkdir(directory, { recursive: true });
	const snapshots: string[] = [];
	const copyDurableSnapshot = async (source: string, destination: string) => {
		await copyFile(source, destination);
		const handle = await open(destination, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	};
	for (const [index, plan] of filteredMaterial.planReferences.entries()) {
		const path = join(directory, `source-plan-reference-${index + 1}.md`);
		await copyDurableSnapshot(plan.absolutePath, path);
		snapshots.push(`- 计划快照：${path}（原位置：${plan.absolutePath}；批准状态：${plan.approvalStatus}）`);
	}
	const copiedTranscriptSnapshotPaths: string[] = [];
	for (const [index, transcriptPath] of filteredMaterial.transcriptReferences.entries()) {
		const path = join(directory, `source-agent-transcript-${index + 1}.jsonl`);
		await copyDurableSnapshot(transcriptPath, path);
		copiedTranscriptSnapshotPaths.push(path);
		snapshots.push(`- transcript 快照：${path}（原位置：${transcriptPath}）`);
	}
	let materializedBundleSummary: {
		condensedPath: string;
		intentEvidencePath: string;
		groupCount: number;
		itemCount: number;
		truncated: boolean;
		omittedPrefixBytes: number;
	} | null = null;
	if (copiedTranscriptSnapshotPaths.length > 0 && toSessionContextCoreHarnessKind(filteredMaterial.sourceAgentId)) {
		try {
			const transcript = await readCanonicalSessionTranscriptJsonlFromPaths({
				transcriptPaths: copiedTranscriptSnapshotPaths,
				originalPaths: filteredMaterial.transcriptReferences,
				agentId: filteredMaterial.sourceAgentId,
				nativeSessionId: filteredMaterial.sourceNativeConversationSessionId,
			});
			if (transcript) {
				const bundle = await materializeSessionProgressiveContextBundleFromJsonl({
					provenance: await loadSessionProvenance({
						workspaceId,
						taskId,
						sessionId: record.sourceTaskConversationSessionId,
						taskCreatedAt: material.userIntentContext?.workUnitReference.taskIncarnationCreatedAtEpochMs,
						agentId: transcript.agentId,
						nativeSessionId: transcript.nativeSessionId ?? undefined,
					}),
					jsonlText: transcript.jsonlText,
					inheritedLineCount: transcript.inheritedLineCount,
					agentId: transcript.agentId,
					sourceFile: copiedTranscriptSnapshotPaths[0],
					outputDirectoryPath: directory,
					makeReadOnly: false,
					truncated: transcript.truncated,
					omittedPrefixBytes: transcript.omittedPrefixBytes,
				});
				if (!selection.includeUserIntentContext) {
					// 用户取消勾选「意图材料来源」时，删除落盘的意图证据文件并清除 manifest 引用，避免未勾选内容落盘。
					await rm(bundle.intentEvidenceFilePath, { force: true }).catch(() => undefined);
					const manifestPath = join(directory, "manifest.json");
					const rawManifest = await readFile(manifestPath, "utf8").catch(() => null);
					if (rawManifest) {
						try {
							const parsedManifest = JSON.parse(rawManifest) as Record<string, unknown>;
							if (typeof parsedManifest.files === "object" && parsedManifest.files !== null) {
								(parsedManifest.files as Record<string, unknown>).intentEvidencePath = null;
							}
							await writeFile(manifestPath, `${JSON.stringify(parsedManifest, null, 2)}\n`, "utf8");
						} catch {
							// ignore manifest cleanup errors
						}
					}
				}
				materializedBundleSummary = {
					condensedPath: bundle.condensedContextFilePath,
					intentEvidencePath: bundle.intentEvidenceFilePath,
					groupCount: bundle.manifest.groupIndex.length,
					itemCount: bundle.manifest.itemIndex.length,
					truncated: bundle.truncated,
					omittedPrefixBytes: bundle.omittedPrefixBytes,
				};
				if (bundle.truncated && selection.includeMissingMaterialDescriptions) {
					filteredMaterial.missingMaterialDescriptions.push(
						`分层上下文包超过单次读取上限，已保留尾部最新记录并省略较早前约 ${bundle.omittedPrefixBytes} 字节。`,
					);
				}
				if (selection.includeMissingMaterialDescriptions) {
					for (const notice of transcript.missingHistoryNotices) {
						filteredMaterial.missingMaterialDescriptions.push(notice);
					}
				}
			}
		} catch (error) {
			if (selection.includeMissingMaterialDescriptions) {
				filteredMaterial.missingMaterialDescriptions.push(
					`分层上下文包落盘跳过：${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}
	await lockedFileSystem.writeJsonFileAtomic(join(directory, "handover-material.json"), filteredMaterial, {
		durable: true,
	});
	const targetAgentId = resolveTaskMainSessionHandoverTargetAgentId(record.destination);
	const targetAgentDescriptor = record.modelId ? `${targetAgentId} / ${record.modelId}` : targetAgentId;
	const markdownLines: string[] = [
		`# 主会话交接：${filteredMaterial.taskTitle}`,
		"",
		`交接 ID：${record.handoverId}`,
		`来源：${record.sourceTaskConversationSessionId}（${filteredMaterial.sourceAgentId} ${filteredMaterial.sourceNativeConversationSessionId ?? "原生身份未知"}）`,
		`接收方：${record.targetTaskConversationSessionId}（${targetAgentDescriptor}）`,
	];
	if (selection.includeTaskPrompt) {
		markdownLines.push("", "## 原任务需求与用户约束", filteredMaterial.taskPrompt);
	}
	if (selection.includeCurrentWorkPhaseGoal) {
		markdownLines.push("", "## 当前阶段目标", filteredMaterial.currentWorkPhaseGoal ?? "未知");
	}
	const hasPlanOrTranscriptContent =
		snapshots.length > 0 || (filteredMaterial.embeddedPlanReferences?.length ?? 0) > 0;
	if (
		hasPlanOrTranscriptContent ||
		(selection.includePlanReferences &&
			selection.includeTranscriptReferences &&
			selection.excludedPlanReferencePaths.length === 0)
	) {
		markdownLines.push(
			"",
			"## 计划与 transcript 引用",
			...snapshots,
			...(filteredMaterial.embeddedPlanReferences ?? []).flatMap((plan) => [
				"",
				`内嵌计划（批准状态待确认；来源：${plan.sourceReference}）：`,
				plan.text,
			]),
		);
	}
	if (selection.includeUserIntentContext) {
		markdownLines.push(
			"",
			"## 意图材料来源",
			`提供方：${filteredMaterial.userIntentContext?.providerName ?? "原始材料（旧版本）"}；材料时间：${filteredMaterial.userIntentContext?.asOf ?? "未知"}`,
			filteredMaterial.userIntentContext?.userIntentContextText ?? "工作单元意图卷宗不可用，以上是未分类原始材料。",
			...(filteredMaterial.userIntentContext?.sourceReferences ?? []).map((reference) => `- 来源：${reference}`),
		);
	}
	if (materializedBundleSummary) {
		markdownLines.push(
			"",
			"## 分层上下文包（3 级只读下探）",
			`同目录已落盘脱敏 3 级分层上下文包（共 ${materializedBundleSummary.groupCount} 组过程、${materializedBundleSummary.itemCount} 项 L2 原文），可直接用 Read / Grep 按需下探：`,
			`- Level 0 缩略总览：${materializedBundleSummary.condensedPath}`,
			...(selection.includeUserIntentContext
				? [`- 11 通道意图证据：${materializedBundleSummary.intentEvidencePath}`]
				: []),
			`- Level 1 过程组目录：${join(directory, "groups")}（如 \`ag-001.md\`）`,
			`- Level 2 重负载原文目录：${join(directory, "items")}（如 \`item-001.txt\`）`,
			...(materializedBundleSummary.truncated
				? [
						`- 注意：来源转录超出单次读取预算，本分层包仅保留尾部最新记录，已省略较早前约 ${materializedBundleSummary.omittedPrefixBytes} 字节。`,
					]
				: []),
		);
	}
	if (selection.includeLastAgentMessage) {
		markdownLines.push(
			"",
			"## 最后一条可确认的 agent 正文",
			filteredMaterial.lastAgentMessage?.text ?? "缺失",
			`来源：${filteredMaterial.lastAgentMessage?.sourceReference ?? "未知"}`,
		);
	}
	if (selection.includeWorkspaceGitState) {
		markdownLines.push(
			"",
			"## 工作区当前状态",
			`目录：${filteredMaterial.workspacePath}`,
			`HEAD：${filteredMaterial.workspaceHeadCommit ?? "未知"}`,
			filteredMaterial.workspaceGitStatus ?? "读取失败",
		);
	}
	markdownLines.push("", "## 用户补充", filteredMaterial.userContextNotes || "无");
	if (selection.includeMissingMaterialDescriptions) {
		markdownLines.push(
			"",
			"## 材料缺失与证据限制",
			...filteredMaterial.missingMaterialDescriptions.map((description) => `- ${description}`),
		);
	}
	if (!record.customReportPromptBody?.trim()) {
		markdownLines.push(
			"",
			"## 接任要求",
			"只读核对后汇报「计划总览、已经实现、有待进行」，然后等待用户消息。",
			"历史编辑归属与已有 RVF 证据保持原样；需要承接的既有改动应显式纳入后续审阅范围，不冒称为本会话的新编辑。",
			"Agent 叙述、投递角色和未知批准状态不等于人类逐字要求或新的实施授权；须结合原始来源核对。",
		);
	}
	markdownLines.push("");
	await lockedFileSystem.writeTextFileAtomic(join(directory, "HANDOVER.md"), markdownLines.join("\n"), {
		durable: true,
	});
	return directory;
}

export function createTaskMainSessionHandoverCoordinator(deps: HandoverCoordinatorDependencies) {
	const pendingScopes = new Map<string, RuntimeTrpcWorkspaceScope>();
	let timer: ReturnType<typeof setInterval> | null = null;
	let sweeping: Promise<void> | null = null;
	let recovering: Promise<void> | null = null;
	let closed = false;
	const liveDeliveryKeys = new Set<string>();
	const cursorFollowupEvidenceFingerprintByTask = new Map<string, string>();

	async function loadState(scope: RuntimeTrpcWorkspaceScope) {
		const state = await loadPersistedWorkspaceStateById(scope.workspaceId);
		const terminalManager = await deps.getTerminalManager(scope);
		const acp = await deps.getAcpTaskSessionService?.(scope);
		const manager = {
			hasLiveTaskSession: (id: string) =>
				acp?.getSummary(id)
					? (acp.hasLiveTaskSession?.(id) ?? false)
					: (terminalManager.hasLiveTaskSession?.(id) ?? false),
			getSummary: (id: string) => acp?.getSummary(id) ?? terminalManager.getSummary(id),
			listSummaries: () => [...terminalManager.listSummaries(), ...(acp?.listSummaries() ?? [])],
			applyTaskConversationSessionMetadata: (
				id: string,
				metadata: RuntimeTaskSessionSummary["taskConversationSessionMetadata"],
			) =>
				acp?.getSummary(id)
					? acp.applyTaskConversationSessionMetadata(id, metadata)
					: terminalManager.applyTaskConversationSessionMetadata(id, metadata),
			hydrateFromRecord: (summaries: Record<string, RuntimeTaskSessionSummary>) =>
				terminalManager.hydrateFromRecord(
					Object.fromEntries(
						Object.entries(summaries).filter(
							([, summary]) => summary.sessionTransport !== "acp_stdio_subprocess",
						),
					),
				),
			stopTaskSession: async (id: string) =>
				acp?.getSummary(id) ? await acp.stopTaskSession(id) : terminalManager.stopTaskSession(id),
			stopBlockingTaskSession: async (id: string) => {
				if (acp?.getSummary(id)) return await acp.stopTaskSessionForReclamation(id);
				if (terminalManager.forceStopTaskSession) await terminalManager.forceStopTaskSession(id);
				else terminalManager.stopTaskSession(id);
				return null;
			},
			hasPendingProgrammaticTaskChatInputDelivery: (id: string) =>
				terminalManager.hasPendingProgrammaticTaskChatInputDelivery?.(id) ?? false,
		};
		const mergedSessions = { ...state.sessions };
		for (const summary of manager.listSummaries()) {
			const persisted = mergedSessions[summary.taskId];
			if (
				isNeverStartedPlaceholderWithoutRuntimeIdentity(summary) &&
				persisted &&
				!isNeverStartedPlaceholderWithoutRuntimeIdentity(persisted)
			) {
				continue;
			}
			mergedSessions[summary.taskId] = summary;
		}
		return {
			...state,
			persistedSessions: state.sessions,
			sessions: projectTaskConversationSessionsForMainSessionBinding(state.board, mergedSessions),
			manager,
		};
	}
	async function assertTaskCanProceedWithMainSessionHandover(
		scope: RuntimeTrpcWorkspaceScope,
		state: Awaited<ReturnType<typeof loadState>>,
		card: RuntimeBoardCard,
	) {
		assertTaskMainSessionHandoverCardCanExecute(card, getTaskColumnId(state.board, card.id));
		const operation = await readBacklogTaskStartReadinessOperation(scope.workspaceId, card.id, card.createdAt);
		const operationId = operation?.review.operationId;
		if (operationId !== card.taskMainSessionHandover?.verifiedBacklogLaunchOperationId)
			await assertOriginalBacklogTaskLaunchOccurred(
				operation,
				deps.hasConfirmedTurnCompletion,
				state.persistedSessions,
				state.sessions,
			);
		return operationId;
	}

	async function getExecutionProhibitionForRetry(
		scope: RuntimeTrpcWorkspaceScope,
		state: Awaited<ReturnType<typeof loadState>>,
		card: RuntimeBoardCard,
	) {
		const recovery = card.taskMainSessionHandover?.automaticRecovery;
		if (recovery?.classification !== "execution_prohibited") return null;
		// 已部署版本把缺少原启动证据也标成 execution_prohibited。仅重新核验这一种失败。
		if (recovery.reason !== MAIN_SESSION_HANDOVER_ORIGINAL_BACKLOG_LAUNCH_UNCONFIRMED) return recovery.reason;
		try {
			await assertTaskCanProceedWithMainSessionHandover(scope, state, card);
			return null;
		} catch (error) {
			if (
				!(error instanceof TaskMainSessionHandoverExecutionProhibitedError) &&
				!(error instanceof TaskExecutionBlockedByPeerInstanceOwnershipTransferError)
			)
				throw error;
			return error.message;
		}
	}

	async function syncManager(scope: RuntimeTrpcWorkspaceScope) {
		const state = await loadState(scope);
		for (const summary of Object.values(state.sessions)) {
			const existing = state.manager.getSummary(summary.taskId);
			if (!existing) continue;
			if (
				!state.manager.hasLiveTaskSession(summary.taskId) &&
				isNeverStartedPlaceholderWithoutRuntimeIdentity(existing) &&
				!isNeverStartedPlaceholderWithoutRuntimeIdentity(summary)
			) {
				state.manager.hydrateFromRecord({ [summary.taskId]: summary });
				continue;
			}
			state.manager.applyTaskConversationSessionMetadata(summary.taskId, summary.taskConversationSessionMetadata);
		}
		// 观察者故障不能阻断已落盘的交接或把成功投递改写为失败。
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				deps.broadcastState(scope.workspaceId, scope.workspacePath),
				new Promise<void>((resolve) => {
					timer = setTimeout(() => {
						deps.warn("交接状态广播超时，将继续核验实际会话状态。");
						resolve();
					}, 1000);
				}),
			]);
		} catch (error) {
			deps.warn(`交接状态广播失败：${String(error)}`);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
	async function setRecord(
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		handoverId: string,
		change: (
			record: TaskMainSessionHandoverRecord,
			card: RuntimeBoardCard,
			board: RuntimeBoardData,
		) => TaskMainSessionHandoverRecord,
		expectedReportDeliveryAttempt?: number,
		readConfirmedStoppedSessionForPersistence?: () => RuntimeTaskSessionSummary | null,
		retryAfterVerifiedBacklogLaunch = false,
		intent: ReturnType<typeof systemIntent> = systemIntent(),
	) {
		await mutateWorkspaceState(scope.workspacePath, intent, (state) => {
			const card = state.board.columns
				.flatMap((column) => column.cards)
				.find((candidate) => candidate.id === taskId);
			if (card?.taskMainSessionHandover?.handoverId !== handoverId)
				return { board: state.board, value: null, save: false };
			if (
				expectedReportDeliveryAttempt !== undefined &&
				card.taskMainSessionHandover.reportDeliveryAttempt !== expectedReportDeliveryAttempt
			)
				return { board: state.board, value: null, save: false };
			if (
				card.taskMainSessionHandover.status === "completed" ||
				card.taskMainSessionHandover.status === "cancelled"
			) {
				return { board: state.board, value: null, save: false };
			}
			const nextRecord = change(card.taskMainSessionHandover, card, state.board);
			// 指纹计算、退出补证及启动失败的异步回写都不得覆盖随后落盘的 Stop。
			if (
				isInitialPromptHandover(card.taskMainSessionHandover.destination) &&
				card.taskMainSessionHandover.automaticRecovery?.evidenceFingerprint === "explicit-user-stop" &&
				nextRecord.status !== "cancelled"
			)
				return { board: state.board, value: null, save: false };
			const stoppedSession = readConfirmedStoppedSessionForPersistence?.();
			if (readConfirmedStoppedSessionForPersistence && !stoppedSession)
				return { board: state.board, value: null, save: false };
			const recovery = card.taskMainSessionHandover.automaticRecovery;
			if (
				recovery?.classification === "execution_prohibited" &&
				!["failed", "cancelled"].includes(nextRecord.status)
			) {
				if (
					!retryAfterVerifiedBacklogLaunch ||
					recovery.reason !== MAIN_SESSION_HANDOVER_ORIGINAL_BACKLOG_LAUNCH_UNCONFIRMED
				)
					return { board: state.board, value: null, save: false };
				assertTaskMainSessionHandoverCardCanExecute(card, getTaskColumnId(state.board, taskId));
			}
			return {
				board: replaceCard(state.board, taskId, (current) => ({
					...current,
					taskMainSessionHandover: nextRecord,
				})),
				...(stoppedSession ? { sessions: { ...state.sessions, [stoppedSession.taskId]: stoppedSession } } : {}),
				value: null,
			};
		});
		await syncManager(scope);
	}
	async function handoverWorkspace(
		scope: RuntimeTrpcWorkspaceScope,
		card: RuntimeBoardCard,
		source: RuntimeTaskSessionSummary,
	) {
		return (
			source.workspacePath ??
			(
				await getTaskWorkspacePathInfo({
					cwd: scope.workspacePath,
					taskId: card.id,
					baseRef: card.baseRef,
					worktreeMode: card.worktreeMode,
				})
			).path
		);
	}
	async function collect(
		scope: RuntimeTrpcWorkspaceScope,
		card: RuntimeBoardCard,
		source: RuntimeTaskSessionSummary,
		record?: TaskMainSessionHandoverRecord,
	) {
		const cwd = await handoverWorkspace(scope, card, source);
		const selection = record ? normalizeTaskMainSessionHandoverMaterialSelection(record.materialSelection) : null;
		const [status, head] =
			selection && !selection.includeWorkspaceGitState
				? [null, null]
				: await Promise.all([
						deps.runCommand("git status --short", cwd).catch(() => null),
						deps.runCommand("git rev-parse HEAD", cwd).catch(() => null),
					]);
		const sessions = Object.values((await loadState(scope)).sessions).filter((summary) =>
			doesConversationSessionBelongToTask(summary, card.id),
		);
		const acp = await deps.getAcpTaskSessionService?.(scope);
		const rawMaterial = await collectTaskMainSessionHandoverMaterial({
			workspaceId: scope.workspaceId,
			card,
			sourceSummary: source,
			workspacePath: cwd,
			conversationSessions: sessions,
			userIntentContextProvider:
				selection && !selection.includeUserIntentContext ? undefined : deps.userIntentContextProvider,
			retainedMessages: acp?.listMessages(source.taskId),
			userContextNotes: record?.userContextNotes,
			additionalPlanReferencePaths:
				selection && !selection.includePlanReferences ? [] : record?.additionalPlanReferencePaths,
			workspaceGitStatus: status?.exitCode === 0 ? status.stdout.trim() : null,
			workspaceHeadCommit: head?.exitCode === 0 ? head.stdout.trim() : null,
		});
		return selection ? applyTaskMainSessionHandoverMaterialSelection(rawMaterial, selection) : rawMaterial;
	}
	async function prepare(
		scope: RuntimeTrpcWorkspaceScope,
		input: { taskId: string },
		verifiedLocalBrowser = false,
	): Promise<TaskMainSessionHandoverPrepareResponse> {
		const state = await loadState(scope);
		const card = findCard(state.board, input.taskId);
		const sourceId = resolveMainTaskConversationSessionId(card);
		const source = resolveHandoverSourceSummary(card, state.sessions);
		const snapshot =
			verifiedLocalBrowser && !isTaskCardMainSessionNeverSuccessfullyLaunched(card, source)
				? initialPromptSnapshot(
						card,
						resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(
							(await deps.loadScopedRuntimeConfig(scope)).agentAutonomousModeEnabled,
						),
					)
				: undefined;
		return {
			material: await collect(scope, card, source),
			initialPromptPreview: snapshot
				? {
						version: initialPromptVersion(snapshot),
						taskCreatedAt: card.createdAt,
						startInPlanMode: snapshot.startInPlanMode,
						imageNames: [
							...splitAgentPromptImageAttachmentReferences(snapshot.prompt).imageAttachmentReferences.map(
								(ref) => ref.imageDisplayName,
							),
							...snapshot.images.map((image) => image.name ?? "参考图片"),
						],
					}
				: undefined,
			targetAgentCapabilities: listTaskMainSessionHandoverTargetCapabilities(source).map((capability) => ({
				...capability,
				initialPromptPermissionMode: snapshot ? initialPromptPermission(snapshot, capability.agentId) : undefined,
				initialPromptUnavailableReason: snapshot ? initialPromptUnavailableReason(capability.agentId) : undefined,
				installationStatus: isBinaryAvailableOnPath(
					getRuntimeAgentCatalogEntry(capability.agentId)?.binary ?? capability.agentId,
				)
					? "installed"
					: "not_installed",
			})),
			completeNativeConversationForkAvailability: getTaskMainSessionHandoverNativeForkAvailability(source, "codex"),
			mainTaskConversationSessionId: sourceId,
			codexPeerTaskConversationSessionIds: Object.values(state.sessions)
				.filter(
					(summary) =>
						summary.agentId === "codex" &&
						doesConversationSessionBelongToTask(summary, card.id) &&
						summary.taskConversationSessionMetadata?.taskConversationSessionRole === "task_collaborator" &&
						summary.agentNativeConversationSessionIdentity?.sourceAgentId === "codex" &&
						getTaskMainSessionHandoverExistingPeerUnavailableReason(card, summary) === null,
				)
				.map((summary) => summary.taskId),
			existingPeerCandidates: Object.values(state.sessions).flatMap((summary) => {
				const parsed = taskMainSessionHandoverExistingPeerAgentIdSchema.safeParse(summary.agentId);
				if (
					!parsed.success ||
					!doesConversationSessionBelongToTask(summary, card.id) ||
					summary.taskId === sourceId ||
					summary.taskConversationSessionMetadata?.taskConversationSessionRole !== "task_collaborator" ||
					summary.taskConversationSessionMetadata.taskConversationSessionRoleAtCreation === "by_the_way"
				)
					return [];
				const unavailableReason = getTaskMainSessionHandoverExistingPeerUnavailableReason(card, summary);
				return [
					{
						taskConversationSessionId: summary.taskId,
						agentId: parsed.data,
						displayName: summary.taskConversationSessionMetadata.latestUserMessagePreview ?? summary.taskId,
						available: unavailableReason === null,
						unavailableReason,
					},
				];
			}),
			busyTaskConversationSessionIds: Object.values(state.sessions)
				.filter(
					(summary) =>
						doesConversationSessionBelongToTask(summary, card.id) &&
						isConversationSessionWaitingBeforeHandover(summary),
				)
				.map((summary) => summary.taskId),
			blockingConversationSessions: Object.values(state.sessions).flatMap((summary) => {
				if (!doesConversationSessionBelongToTask(summary, card.id)) return [];
				const block = describeConversationSessionHandoverBlock(summary);
				return block ? [block] : [];
			}),
		};
	}

	async function interruptBlockingSessions(
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		record: TaskMainSessionHandoverRecord,
	) {
		let pendingStopEvidence = false;
		for (const interruption of record.blockingSessionInterruptionRequests ?? []) {
			let state = await loadState(scope);
			const card = findCard(state.board, taskId);
			const currentRecord = card.taskMainSessionHandover;
			// 运行时关闭只暂停本轮中断，保留已经受理的原题交接给下一次启动扫描。
			if (closed && isInitialPromptHandover(record.destination)) return;
			if (
				closed ||
				currentRecord?.handoverId !== record.handoverId ||
				currentRecord.status !== "waiting_for_sessions_to_stop" ||
				currentRecord.automaticRecovery?.classification === "execution_prohibited" ||
				resolveMainTaskConversationSessionId(card) !== record.sourceTaskConversationSessionId
			)
				throw new TaskMainSessionHandoverExecutionProhibitedError("交接已停止或主绑定改变，未继续中断会话。");
			const sessionId = interruption.taskConversationSessionId;
			const summary = state.sessions[sessionId];
			if (sessionId === record.targetTaskConversationSessionId && record.existingTargetSessionBinding)
				assertTaskMainSessionHandoverExistingTargetBinding({
					workspaceId: scope.workspaceId,
					card,
					target: summary,
					binding: record.existingTargetSessionBinding,
				});
			if (
				!summary ||
				!doesConversationSessionBelongToTask(summary, taskId) ||
				summary.agentId !== interruption.agentId ||
				summary.workspacePath !== interruption.workingDirectoryPath ||
				(summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null) !== interruption.nativeSessionId
			)
				throw new TaskMainSessionHandoverExecutionProhibitedError(
					"待中断会话的原生身份或工作目录已经变化，未停止其它会话。",
				);
			let originalAcpProcessExitConfirmed = false;
			const stopped = () => {
				const current = resolvePreferredTaskSessionSummary(
					state.manager.getSummary(sessionId),
					state.sessions[sessionId],
				);
				if (
					!current ||
					current.agentId !== interruption.agentId ||
					current.workspacePath !== interruption.workingDirectoryPath ||
					(current.agentNativeConversationSessionIdentity?.nativeSessionId ?? null) !==
						interruption.nativeSessionId ||
					current.startedAt !== interruption.startedAt ||
					(current.runtimeSessionIncarnationId != null &&
						current.runtimeSessionIncarnationId !== interruption.runtimeSessionIncarnationId)
				)
					throw new TaskMainSessionHandoverExecutionProhibitedError(
						"停止核验期间会话身份或代际变化，未继续切主。",
					);
				return (
					current != null &&
					!state.manager.hasLiveTaskSession(sessionId) &&
					current.pid === null &&
					(current.sessionTransport !== "acp_stdio_subprocess" ||
						originalAcpProcessExitConfirmed ||
						interruption.confirmedStoppedAtMs !== null ||
						isOriginalHandoverInterruptionProcessConfirmedAbsent(interruption.pid)) &&
					(["exited", "failed", "interrupted"].includes(resolveSessionFacets(current).liveness) ||
						(resolveSessionFacets(current).liveness === "none" &&
							(interruption.confirmedStoppedAtMs !== null ||
								isOriginalHandoverInterruptionProcessConfirmedAbsent(interruption.pid))))
				);
			};
			const updateInterruption = async (patch: Partial<typeof interruption>) => {
				await setRecord(
					scope,
					taskId,
					record.handoverId,
					(current) => ({
						...current,
						blockingSessionInterruptionRequests: current.blockingSessionInterruptionRequests?.map((entry) =>
							entry.taskConversationSessionId === sessionId ? { ...entry, ...patch } : entry,
						),
					}),
					undefined,
					patch.confirmedStoppedAtMs != null
						? () =>
								stopped()
									? (resolvePreferredTaskSessionSummary(
											state.manager.getSummary(sessionId),
											state.sessions[sessionId],
										) ?? null)
									: null
						: undefined,
				);
			};
			if (!stopped() && !state.manager.hasLiveTaskSession(sessionId) && summary.pid === null) {
				pendingStopEvidence = true;
				continue;
			}
			if (!stopped() && !isConversationSessionWaitingBeforeHandover(summary)) continue;
			if (!stopped()) {
				await updateInterruption({
					lastStopAttemptAtMs: (deps.now ?? Date.now)(),
					stopAttemptCount: interruption.stopAttemptCount + 1,
				});
				// 副作用前再检查外部 Stop；本协调器内部停止不走用户 Stop 的禁止恢复入口。
				state = await loadState(scope);
				const beforeStop = findCard(state.board, taskId).taskMainSessionHandover;
				if (
					beforeStop?.handoverId !== record.handoverId ||
					beforeStop.status !== "waiting_for_sessions_to_stop" ||
					beforeStop.automaticRecovery?.classification === "execution_prohibited"
				)
					throw new TaskMainSessionHandoverExecutionProhibitedError("交接已停止，未继续中断会话。");
				const beforeStopSummary = resolvePreferredTaskSessionSummary(
					state.manager.getSummary(sessionId),
					state.sessions[sessionId],
				);
				if (!stopped() && !state.manager.hasLiveTaskSession(sessionId) && beforeStopSummary?.pid === null) {
					pendingStopEvidence = true;
					continue;
				}
				if (!stopped() && !isConversationSessionWaitingBeforeHandover(beforeStopSummary)) continue;
				if (
					!stopped() &&
					((beforeStopSummary?.runtimeSessionIncarnationId ?? null) !== interruption.runtimeSessionIncarnationId ||
						beforeStopSummary?.pid !== interruption.pid ||
						beforeStopSummary?.agentResponseGenerationTurnSequence !==
							interruption.agentResponseGenerationTurnSequence ||
						(beforeStopSummary?.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? null) !==
							(interruption.promptSubmissionAttemptedAtMs ?? null))
				)
					throw new TaskMainSessionHandoverExecutionProhibitedError(
						"待中断会话已换代或收到新输入，原交接不授权停止新回合。",
					);
				try {
					if (!stopped()) {
						const exitConfirmation = await state.manager.stopBlockingTaskSession(sessionId);
						originalAcpProcessExitConfirmed =
							exitConfirmation?.rootProcessExitConfirmed === true &&
							exitConfirmation.rootPid !== null &&
							exitConfirmation.rootPid === interruption.pid;
					}
				} catch (error) {
					await updateInterruption({ lastError: error instanceof Error ? error.message : String(error) });
				}
			}
			if (stopped())
				await updateInterruption({
					confirmedStoppedAtMs: interruption.confirmedStoppedAtMs ?? (deps.now ?? Date.now)(),
					lastError: null,
				});
			else pendingStopEvidence = true;
		}
		if (pendingStopEvidence) throw new Error("停止结果尚未确认，保留原主绑定；系统将自动补查退出证据。");
	}

	async function progress(scope: RuntimeTrpcWorkspaceScope, taskId: string) {
		await deps.serializer.runTaskCardActionCommandSeriallyForTaskCards(scope.workspaceId, [taskId], async () => {
			const state = await loadState(scope);
			const card = findCard(state.board, taskId);
			let record = card.taskMainSessionHandover;
			if (record?.automaticRecovery?.classification === "execution_prohibited") return;
			if (
				record?.status === "awaiting_user_message" &&
				resolveTaskMainSessionHandoverTargetAgentId(record.destination) === "cursor"
			) {
				const target = state.sessions[record.targetTaskConversationSessionId];
				assertHandoverReportTargetExecutionEligibility({
					workspaceId: scope.workspaceId,
					card,
					record,
					summary: target,
				});
				if (!target) return;
				const fingerprint = await fingerprintTaskMainSessionHandoverRecoveryEvidence({ record, target });
				const key = `${scope.workspaceId}:${taskId}`;
				if (cursorFollowupEvidenceFingerprintByTask.get(key) === fingerprint) return;
				const promptText = await queryCursorMainSessionHandoverAcceptedHumanFollowup({ card, summary: target });
				cursorFollowupEvidenceFingerprintByTask.set(key, fingerprint);
				if (cursorFollowupEvidenceFingerprintByTask.size > 1_000) {
					const oldestKey = cursorFollowupEvidenceFingerprintByTask.keys().next().value;
					if (oldestKey !== undefined) cursorFollowupEvidenceFingerprintByTask.delete(oldestKey);
				}
				if (promptText)
					await completeTaskMainSessionHandoverAfterUserMessage({
						...scope,
						taskConversationSessionId: target.taskId,
						expectedHandoverId: record.handoverId,
						promptText,
						isAcceptedConversationIdentityStillCurrent: () => {
							const current = state.manager.getSummary(target.taskId);
							return (
								current?.runtimeSessionIncarnationId === target.runtimeSessionIncarnationId &&
								current?.agentNativeConversationSessionIdentity?.nativeSessionId ===
									target.agentNativeConversationSessionIdentity?.nativeSessionId
							);
						},
						onTaskConversationSessionMetadataChanged: (id, metadata) =>
							state.manager.applyTaskConversationSessionMetadata(id, metadata),
					});
				return;
			}
			if (!record || !["waiting_for_sessions_to_stop", "report_delivery_pending", "failed"].includes(record.status))
				return;
			const byInitialPrompt = isInitialPromptHandover(record.destination);
			if (byInitialPrompt && record.initialPromptSnapshot?.taskCreatedAt !== card.createdAt)
				throw new TaskMainSessionHandoverExecutionProhibitedError("原题交接身份已失效。");
			const isCardInTrash = state.board.columns.some(
				(column) => column.id === "trash" && column.cards.some((entry) => entry.id === taskId),
			);
			const existingTargetForRepair = state.sessions[record.targetTaskConversationSessionId];
			// 历史缺陷曾让 WS `ensureEntry` 空白占位经安全停机持久化把未启动的新交接目标记录盖成无归属空壳；
			// 仅对非原生复刻的全新目标（排除 existing target 与 fork_complete_native_conversation，避免把原生复刻降级为空白会话）
			// 在主绑定已切向该目标且尚未发起汇报投递时重建启动前摘要并水合，使其可自愈。
			if (
				!isCardInTrash &&
				!card.taskShelvingState?.isShelved &&
				!card.taskClosureSummary?.isCurrentlyClosed &&
				resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card) === null &&
				!isTaskMainSessionHandoverExistingTarget(record.destination) &&
				!isTaskMainSessionHandoverNativeForkRequested(record.destination) &&
				record.reportDeliveryStartedAt === null &&
				resolveMainTaskConversationSessionId(card) === record.targetTaskConversationSessionId &&
				(!existingTargetForRepair || isNeverStartedPlaceholderWithoutRuntimeIdentity(existingTargetForRepair))
			) {
				const recordForRepair = record;
				const sourceForRepair = state.sessions[recordForRepair.sourceTaskConversationSessionId];
				const frozenPermission = byInitialPrompt
					? (await loadInitialPrompt(recordForRepair)).permission
					: undefined;
				const workspacePath =
					recordForRepair.initialPromptSnapshot?.workspacePath ??
					sourceForRepair?.workspacePath ??
					(
						await getTaskWorkspacePathInfo({
							cwd: scope.workspacePath,
							taskId: card.id,
							baseRef: card.baseRef,
							worktreeMode: card.worktreeMode,
						})
					).path;
				const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(scope);
				const repaired = await mutateWorkspaceState(scope.workspacePath, systemIntent(), (latest) => {
					const currentCard = findCard(latest.board, taskId);
					const currentRecord = currentCard.taskMainSessionHandover;
					const latestCardInTrash = latest.board.columns.some(
						(column) => column.id === "trash" && column.cards.some((entry) => entry.id === taskId),
					);
					if (
						latestCardInTrash ||
						currentCard.taskShelvingState?.isShelved ||
						currentCard.taskClosureSummary?.isCurrentlyClosed ||
						resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(currentCard) !== null ||
						currentCard.createdAt !== card.createdAt ||
						currentRecord?.handoverId !== recordForRepair.handoverId ||
						!["report_delivery_pending", "failed"].includes(currentRecord.status) ||
						isTaskMainSessionHandoverExistingTarget(currentRecord.destination) ||
						isTaskMainSessionHandoverNativeForkRequested(currentRecord.destination) ||
						currentRecord.reportDeliveryStartedAt !== null ||
						resolveMainTaskConversationSessionId(currentCard) !== currentRecord.targetTaskConversationSessionId
					) {
						return { board: latest.board, value: null, save: false };
					}
					const latestTarget = latest.sessions[currentRecord.targetTaskConversationSessionId];
					if (latestTarget && !isNeverStartedPlaceholderWithoutRuntimeIdentity(latestTarget)) {
						return { board: latest.board, value: latestTarget, save: false };
					}
					const taskAgentPermissionMode =
						currentCard.taskAgentPermissionMode ??
						resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(
							scopedRuntimeConfig.agentAutonomousModeEnabled,
						);
					const repairedTarget = buildDurableNewHandoverTargetSummary({
						taskId: currentCard.id,
						card: currentCard,
						record: currentRecord,
						workspacePath,
						taskAgentPermissionMode: frozenPermission ?? taskAgentPermissionMode,
						scopedRuntimeConfig,
					});
					return {
						board: latest.board,
						sessions: {
							...latest.sessions,
							[currentRecord.targetTaskConversationSessionId]: repairedTarget,
						},
						value: repairedTarget,
					};
				});
				if (repaired.value) {
					if (!state.manager.hasLiveTaskSession(repaired.value.taskId)) {
						state.manager.hydrateFromRecord({ [repaired.value.taskId]: repaired.value });
					}
					state.sessions[repaired.value.taskId] = repaired.value;
					if (repaired.saved) await syncManager(scope);
				}
			}
			const resumingFailedRecord = record.status === "failed";
			// 旧主退出仍可补证。已切主且尚未投递的启动失败必须等真人明确重试。
			if (
				resumingFailedRecord &&
				byInitialPrompt &&
				record.reportDeliveryStartedAt === null &&
				(record.automaticRecovery?.stage !== "stopping_blocking_sessions" ||
					resolveMainTaskConversationSessionId(card) !== record.sourceTaskConversationSessionId)
			)
				return;
			if (resumingFailedRecord) {
				if (!record.automaticRecovery) return;
				const fingerprint = await fingerprintTaskMainSessionHandoverRecoveryEvidence({
					record,
					source: state.sessions[record.sourceTaskConversationSessionId],
					target: state.sessions[record.targetTaskConversationSessionId],
				});
				if (
					!canRetryTaskMainSessionHandoverMachineEvidence({
						previous: record.automaticRecovery,
						evidenceFingerprint: fingerprint,
						now: (deps.now ?? Date.now)(),
					})
				)
					return;
				const status =
					resolveMainTaskConversationSessionId(card) === record.sourceTaskConversationSessionId
						? ("waiting_for_sessions_to_stop" as const)
						: ("report_delivery_pending" as const);
				const automaticRecovery = beginTaskMainSessionHandoverMachineEvidenceAttempt({
					previous: record.automaticRecovery,
					evidenceFingerprint: fingerprint,
					stage: record.automaticRecovery.stage,
					now: (deps.now ?? Date.now)(),
					reason: "正在自动补查原交接证据。",
				});
				await setRecord(scope, taskId, record.handoverId, (current) => ({ ...current, status, automaticRecovery }));
				record = { ...record, status, automaticRecovery };
				const previousDelivery = findTaskMessageInjectionRecord(
					await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath)),
					record.targetTaskConversationSessionId,
					reportDeliveryKey(record),
				);
				if (status === "report_delivery_pending" && isReportDefinitelyUndelivered(record, previousDelivery)) {
					record = {
						...record,
						reportDeliveryStartedAt: null,
						reportDeliveryAttempt: record.reportDeliveryAttempt + 1,
						reportNativeIdentityCaptureBinding: undefined,
						reportAcceptanceProbe: undefined,
						inputAwaitingCorrelatedProcessingHook: undefined,
						reportCorrelatedProcessingAcceptanceEvidence: undefined,
					};
					const retried = record;
					await setRecord(scope, taskId, record.handoverId, () => retried);
				}
			}
			if (
				state.board.columns.some(
					(column) => column.id === "trash" && column.cards.some((entry) => entry.id === taskId),
				)
			) {
				await setRecord(scope, taskId, record.handoverId, (current) => ({
					...current,
					status: "cancelled",
					updatedAt: Date.now(),
					errorMessage: "任务已经结案，交接已取消。",
				}));
				return;
			}
			if (record.status === "waiting_for_sessions_to_stop") {
				const verifiedBacklogLaunchOperationId = await assertTaskCanProceedWithMainSessionHandover(
					scope,
					state,
					card,
				);
				if (resolveMainTaskConversationSessionId(card) !== record.sourceTaskConversationSessionId) {
					await setRecord(scope, taskId, record.handoverId, (current) => ({
						...current,
						status: "cancelled",
						updatedAt: Date.now(),
						errorMessage: "主会话绑定已改变，交接已取消。",
					}));
					return;
				}
				if (record.busySessionHandoverStrategy === "interrupt_blocking_sessions") {
					await interruptBlockingSessions(scope, taskId, record);
					if (closed && byInitialPrompt) return;
					const afterInterruptions = await loadState(scope);
					state.sessions = afterInterruptions.sessions;
					record = findCard(afterInterruptions.board, taskId).taskMainSessionHandover;
					if (
						!record ||
						record.status !== "waiting_for_sessions_to_stop" ||
						record.automaticRecovery?.classification === "execution_prohibited"
					)
						return;
				}
				const source = resolveHandoverSourceSummary(card, state.sessions);
				const target = state.sessions[record.targetTaskConversationSessionId];
				if (isTaskMainSessionHandoverExistingTarget(record.destination)) {
					if (!record.existingTargetSessionBinding) {
						validateExistingAgentTarget(
							card,
							target,
							resolveTaskMainSessionHandoverTargetAgentId(record.destination),
						);
						const binding = captureTaskMainSessionHandoverExistingTargetBinding(scope.workspaceId, card, target);
						await setRecord(scope, taskId, record.handoverId, (current) => ({
							...current,
							existingTargetSessionBinding: binding,
						}));
						record = { ...record, existingTargetSessionBinding: binding };
					}
					assertTaskMainSessionHandoverExistingTargetBinding({
						workspaceId: scope.workspaceId,
						card,
						target,
						binding: record.existingTargetSessionBinding as NonNullable<
							TaskMainSessionHandoverRecord["existingTargetSessionBinding"]
						>,
					});
				}
				if (
					isConversationSessionWaitingBeforeHandover(source, record) ||
					isConversationSessionWaitingBeforeHandover(target, record)
				)
					return;
				const cleanSwitchWithoutPrompt = isTaskMainSessionHandoverCleanSwitchWithoutPrompt(record);
				if (cleanSwitchWithoutPrompt && !isTaskMainSessionHandoverExistingTarget(record.destination)) {
					throw new TaskMainSessionHandoverExecutionProhibitedError(
						"仅交接给已有会话时允许无提示词直接切换主会话。",
					);
				}
				let frozenPermission: RuntimeBoardCard["taskAgentPermissionMode"];
				let material: TaskMainSessionHandoverMaterial | undefined;
				let directory: string | null = null;
				let nativeFork:
					| PreparedCodexMainSessionHandoverNativeFork
					| Awaited<ReturnType<typeof prepareTaskMainSessionHandoverTranscriptNativeFork>>
					| undefined;
				if (byInitialPrompt) {
					if ((await handoverWorkspace(scope, card, source)) !== record.initialPromptSnapshot?.workspacePath)
						throw new TaskMainSessionHandoverExecutionProhibitedError("原题交接工作区已变化，未切换主会话。");
					frozenPermission = (await loadInitialPrompt(record)).permission;
				} else if (!cleanSwitchWithoutPrompt) {
					material =
						record.nativeForkPreparationReceiptPath && record.materialDirectoryPath
							? taskMainSessionHandoverMaterialSchema.parse(
									JSON.parse(
										await readFile(join(record.materialDirectoryPath, "handover-material.json"), "utf8"),
									),
								)
							: await collect(scope, card, source, record);
					if (
						record.nativeForkPreparationReceiptPath &&
						material.sourceNativeConversationSessionId !==
							source.agentNativeConversationSessionIdentity?.nativeSessionId
					)
						throw new TaskMainSessionHandoverExecutionProhibitedError(
							"原生来源已改变，保留原交接材料，未覆盖固定快照。",
						);
					directory =
						record.nativeForkPreparationReceiptPath && record.materialDirectoryPath
							? record.materialDirectoryPath
							: await persistHandoverMaterial(scope.workspaceId, taskId, record, material);
					if (isTaskMainSessionHandoverNativeForkRequested(record.destination)) {
						if (
							source.agentId !== "codex" &&
							record.blockingSessionInterruptionRequests?.some(
								(entry) =>
									entry.taskConversationSessionId === source.taskId &&
									entry.stopAttemptCount > 0 &&
									entry.confirmedStoppedAtMs !== null,
							)
						)
							throw new TaskMainSessionHandoverContextChoiceRequiredError(
								"来源已中断，缺少可验证的原生完成边界，未创建不完整分支。",
							);
						const selectionForFork = normalizeTaskMainSessionHandoverMaterialSelection(record.materialSelection);
						let receiptFilePath = record.nativeForkPreparationReceiptPath;
						if (!receiptFilePath) {
							if (selectionForFork.includeTranscriptReferences) {
								receiptFilePath = join(directory, "native-fork-preparation.json");
							} else {
								// 用户取消在交接材料中包含 transcript 时，把原生复刻内部冻结凭据与快照存放在独立内部目录，避免落入 HANDOVER.md 所在目录。
								const internalForkDirectory = join(
									getRuntimeHomePath(),
									"cross-task-handoff-artifacts",
									scope.workspaceId,
									`task-${taskId}-main-session-handover-native-fork`,
									record.handoverId,
								);
								await mkdir(internalForkDirectory, { recursive: true });
								receiptFilePath = join(internalForkDirectory, "native-fork-preparation.json");
							}
						}
						await setRecord(scope, taskId, record.handoverId, (current) => ({
							...current,
							materialDirectoryPath: directory,
							nativeForkPreparationReceiptPath: receiptFilePath,
						}));
						const beforeFork = findCard((await loadState(scope)).board, taskId);
						if (
							beforeFork.taskMainSessionHandover?.handoverId !== record.handoverId ||
							beforeFork.taskMainSessionHandover.status !== "waiting_for_sessions_to_stop" ||
							resolveMainTaskConversationSessionId(beforeFork) !== source.taskId
						)
							throw new TaskMainSessionHandoverExecutionProhibitedError(
								"交接已停止或来源主绑定改变，未继续原生准备。",
							);
						if (source.agentId === "codex") {
							nativeFork = await (deps.prepareNativeFork ?? prepareCodexMainSessionHandoverNativeFork)({
								handoverId: record.handoverId,
								sourceSummary: source,
								receiptFilePath,
							});
						} else {
							const identity = source.agentNativeConversationSessionIdentity;
							if (
								(source.agentId !== "claude" && source.agentId !== "omp") ||
								!identity?.transcriptPath ||
								!source.workspacePath
							)
								throw new TaskMainSessionHandoverExecutionProhibitedError(
									"等待同 harness 的可靠原生身份与固定历史。",
								);
							nativeFork = await (
								deps.prepareTranscriptNativeFork ?? prepareTaskMainSessionHandoverTranscriptNativeFork
							)({
								handoverId: record.handoverId,
								sourceAgentId: source.agentId,
								sourceTaskConversationSessionId: source.taskId,
								sourceNativeSessionId: identity.nativeSessionId,
								sourceTranscriptPath: identity.transcriptPath,
								sourceTranscriptSnapshotPath: material.transcriptReferences.includes(identity.transcriptPath)
									? join(
											directory,
											`source-agent-transcript-${material.transcriptReferences.indexOf(identity.transcriptPath) + 1}.jsonl`,
										)
									: undefined,
								workingDirectoryPath: source.workspacePath,
								receiptFilePath,
								startInPlanMode: record.startNewTargetInPlanMode ?? true,
							});
						}
						record = { ...record, nativeForkPreparationReceiptPath: receiptFilePath };
						const latestSource = (await loadState(scope)).sessions[source.taskId];
						if (
							latestSource?.agentNativeConversationSessionIdentity?.nativeSessionId !==
							source.agentNativeConversationSessionIdentity?.nativeSessionId
						)
							throw new TaskMainSessionHandoverExecutionProhibitedError("来源原生身份已改变，未切换主会话。");
					}
				}
				// 材料读取期间可能又开始一轮；在改绑定前重新核对，保持原主责任直到真正空闲。
				if (
					isConversationSessionWaitingBeforeHandover(state.manager.getSummary(source.taskId), record) ||
					isConversationSessionWaitingBeforeHandover(
						state.manager.getSummary(record.targetTaskConversationSessionId),
						record,
					)
				)
					return;
				const selectedRecord = record;
				const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(scope);
				const switched = await mutateWorkspaceState(scope.workspacePath, systemIntent(), (latest) => {
					const current = findCard(latest.board, taskId);
					assertTaskMainSessionHandoverCardCanExecute(current, getTaskColumnId(latest.board, taskId));
					const interruptedSource = selectedRecord.blockingSessionInterruptionRequests?.find(
						(entry) => entry.taskConversationSessionId === source.taskId,
					);
					const currentSource = resolvePreferredTaskSessionSummary(
						state.manager.getSummary(source.taskId),
						latest.sessions[source.taskId],
					);
					if (
						interruptedSource &&
						(currentSource?.agentNativeConversationSessionIdentity?.nativeSessionId !==
							(interruptedSource.nativeSessionId ?? undefined) ||
							currentSource?.workspacePath !== interruptedSource.workingDirectoryPath ||
							currentSource?.startedAt !== interruptedSource.startedAt)
					)
						throw new TaskMainSessionHandoverExecutionProhibitedError(
							"原主会话身份或代际已经变化，未采用旧的中断证明。",
						);
					if (
						latest.board.columns.some(
							(column) => column.id === "trash" && column.cards.some((entry) => entry.id === taskId),
						) ||
						isConversationSessionWaitingBeforeHandover(state.manager.getSummary(source.taskId), selectedRecord) ||
						isConversationSessionWaitingBeforeHandover(
							state.manager.getSummary(selectedRecord.targetTaskConversationSessionId),
							selectedRecord,
						) ||
						current.createdAt !== card.createdAt ||
						resolveMainTaskConversationSessionId(current) !== selectedRecord.sourceTaskConversationSessionId ||
						current.taskMainSessionHandover?.handoverId !== selectedRecord.handoverId ||
						current.taskMainSessionHandover.status !== "waiting_for_sessions_to_stop"
					) {
						return { board: latest.board, value: false, save: false };
					}
					const taskAgentPermissionMode =
						current.taskAgentPermissionMode ??
						resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(
							scopedRuntimeConfig.agentAutonomousModeEnabled,
						);
					const resolvedExistingTarget = resolvePreferredTaskSessionSummary(
						state.manager.getSummary(selectedRecord.targetTaskConversationSessionId),
						latest.sessions[selectedRecord.targetTaskConversationSessionId],
					);
					const latestExistingTarget =
						!isTaskMainSessionHandoverExistingTarget(selectedRecord.destination) &&
						resolvedExistingTarget &&
						isNeverStartedPlaceholderWithoutRuntimeIdentity(resolvedExistingTarget)
							? undefined
							: resolvedExistingTarget;
					if (selectedRecord.existingTargetSessionBinding)
						assertTaskMainSessionHandoverExistingTargetBinding({
							workspaceId: scope.workspaceId,
							card: current,
							target: latestExistingTarget,
							binding: selectedRecord.existingTargetSessionBinding,
						});
					if (byInitialPrompt && latestExistingTarget)
						throw new TaskMainSessionHandoverExecutionProhibitedError("预留会话已有对话，已停止原题交接。");
					if (cleanSwitchWithoutPrompt && !latestExistingTarget) {
						throw new TaskMainSessionHandoverExecutionProhibitedError("所选已有会话已不存在，未切换主会话。");
					}
					const now = (deps.now ?? Date.now)();
					const nextRecord: TaskMainSessionHandoverRecord = cleanSwitchWithoutPrompt
						? {
								...selectedRecord,
								previousInitialPromptWait: undefined,
								verifiedBacklogLaunchOperationId,
								status: "completed" as const,
								materialDirectoryPath: null,
								targetSessionStartupCompletedAt:
									selectedRecord.targetSessionStartupCompletedAt ?? latestExistingTarget?.startedAt ?? now,
								errorMessage: null,
								updatedAt: now,
								automaticRecovery: undefined,
							}
						: {
								...selectedRecord,
								previousInitialPromptWait: undefined,
								verifiedBacklogLaunchOperationId,
								status: "report_delivery_pending" as const,
								materialDirectoryPath: directory,
								updatedAt: now,
								automaticRecovery: undefined,
							};
					const targetSummary =
						latestExistingTarget ??
						buildDurableNewHandoverTargetSummary({
							taskId,
							card: current,
							record: selectedRecord,
							workspacePath:
								selectedRecord.initialPromptSnapshot?.workspacePath ??
								material?.workspacePath ??
								source.workspacePath ??
								scope.workspacePath,
							taskAgentPermissionMode: frozenPermission ?? taskAgentPermissionMode,
							scopedRuntimeConfig,
							source,
							nativeFork,
						});
					const nextCardModelOverride =
						targetSummary.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
							?.terminalAgentModelOverrideSettings;
					const nextBoard = replaceCard(latest.board, taskId, (entry) => ({
						...entry,
						agentId: resolveTaskMainSessionHandoverTargetAgentId(selectedRecord.destination),
						mainTaskConversationSessionId: selectedRecord.targetTaskConversationSessionId,
						// 同步新主会话模型覆盖到卡片（无覆盖时清除旧主会话遗留的模型覆盖），
						// 确保后续 Restart、闲置回收自动续跑、task resume 与 Done 重开沿用正确模型。
						terminalAgentModelOverrideSettings: nextCardModelOverride,
						taskMainSessionHandover: nextRecord,
					}));
					const sourceSummary =
						resolvePreferredTaskSessionSummary(
							state.manager.getSummary(source.taskId),
							latest.sessions[source.taskId],
							source,
						) ?? source;
					const sourceMetadata = sourceSummary.taskConversationSessionMetadata;
					// 原主会话的配置可能只存在卡片上；切主前留下其独立启动快照。
					const durableSourceSummary = {
						...sourceSummary,
						taskConversationSessionMetadata: {
							workspaceTaskId: taskId,
							taskConversationSessionRole: "main" as const,
							taskConversationSessionRoleAtCreation: "main" as const,
							taskConversationSessionContextSource: "main" as const,
							parentTaskConversationSessionId: null,
							mainSessionOriginTurnNumber: null,
							mainSessionOriginUserMessagePreview: null,
							latestUserMessagePreview: null,
							...sourceMetadata,
							taskConversationSessionHasHeldMainResponsibility: true,
							taskConversationSessionLaunchSettings: sourceMetadata?.taskConversationSessionLaunchSettings ??
								latest.sessions[source.taskId]?.taskConversationSessionMetadata
									?.taskConversationSessionLaunchSettings ?? {
									taskAgentPermissionMode,
									...(current.codexReasoningEffortOverride
										? { codexReasoningEffortOverride: current.codexReasoningEffortOverride }
										: {}),
									...(selectedRecord.destination.kind === "new_agent_session"
										? { startInPlanMode: byInitialPrompt ? current.startInPlanMode : true }
										: {}),
									sessionTransport: resolveRuntimeAgentSessionTransportFromSummary(sourceSummary),
									terminalAgentModelOverrideSettings:
										current.terminalAgentModelOverrideSettings?.agentId === sourceSummary.agentId
											? current.terminalAgentModelOverrideSettings
											: undefined,
								},
						},
					};
					return {
						board: nextBoard,
						sessions: {
							...latest.sessions,
							[source.taskId]: durableSourceSummary,
							[selectedRecord.targetTaskConversationSessionId]: targetSummary,
						},
						value: true,
					};
				});
				if (!switched.value) return;
				const switchedTargetSummary = switched.state.sessions[selectedRecord.targetTaskConversationSessionId];
				if (switchedTargetSummary && !state.manager.hasLiveTaskSession(switchedTargetSummary.taskId)) {
					state.manager.hydrateFromRecord({ [switchedTargetSummary.taskId]: switchedTargetSummary });
				}
				const switchedSourceSummary = switched.state.sessions[source.taskId];
				const existingSourceInManager = state.manager.getSummary(source.taskId);
				if (
					switchedSourceSummary &&
					existingSourceInManager &&
					!state.manager.hasLiveTaskSession(source.taskId) &&
					isNeverStartedPlaceholderWithoutRuntimeIdentity(existingSourceInManager) &&
					!isNeverStartedPlaceholderWithoutRuntimeIdentity(switchedSourceSummary)
				) {
					state.manager.hydrateFromRecord({ [source.taskId]: switchedSourceSummary });
				} else {
					state.manager.applyTaskConversationSessionMetadata(
						source.taskId,
						switchedSourceSummary?.taskConversationSessionMetadata,
					);
				}
				await syncManager(scope);
				record = findCard(switched.state.board, taskId).taskMainSessionHandover;
			}
			if (!record || record.status !== "report_delivery_pending") return;
			if (
				resolveMainTaskConversationSessionId(findCard((await loadState(scope)).board, taskId)) !==
				record.targetTaskConversationSessionId
			)
				throw new TaskMainSessionHandoverExecutionProhibitedError("当前主会话绑定已经改变，停止后续投递。");
			const existingReportDelivery = byInitialPrompt
				? undefined
				: findTaskMessageInjectionRecord(
						await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath)),
						record.targetTaskConversationSessionId,
						reportDeliveryKey(record),
					);
			if (!byInitialPrompt && (record.reportDeliveryStartedAt !== null || existingReportDelivery)) {
				const ledger = await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath));
				const delivery = findTaskMessageInjectionRecord(
					ledger,
					record.targetTaskConversationSessionId,
					reportDeliveryKey(record),
				);
				if (delivery?.terminal_delivery_status === "delivered_and_submit_confirmed") {
					const current = await loadState(scope);
					assertHandoverReportTargetExecutionEligibility({
						workspaceId: scope.workspaceId,
						card: findCard(current.board, taskId),
						record,
						summary: current.sessions[record.targetTaskConversationSessionId],
					});
					await setRecord(scope, taskId, record.handoverId, (current) => ({
						...current,
						status: "awaiting_user_message",
						errorMessage: null,
						automaticRecovery: undefined,
						updatedAt: Date.now(),
					}));
				} else if (
					delivery?.terminal_delivery_status === "delivery_failed" ||
					!liveDeliveryKeys.has(reportDeliveryKey(record)) ||
					record.reportAcceptanceProbe !== undefined
				) {
					if (
						delivery?.terminal_delivery_status === "delivery_failed" &&
						isTerminalInputBoxContention(delivery.terminal_delivery_failure_reason) &&
						delivery.terminal_delivery_failure_detail
					)
						throw new Error(delivery.terminal_delivery_failure_detail);
					const target = (await loadState(scope)).sessions[record.targetTaskConversationSessionId];
					if (record.reportAcceptanceProbe && target) {
						if (!resumingFailedRecord) {
							const fingerprint = await fingerprintTaskMainSessionHandoverRecoveryEvidence({
								record,
								target,
								source: state.sessions[record.sourceTaskConversationSessionId],
							});
							if (
								record.automaticRecovery &&
								!canRetryTaskMainSessionHandoverMachineEvidence({
									previous: record.automaticRecovery,
									evidenceFingerprint: fingerprint,
									now: (deps.now ?? Date.now)(),
								})
							) {
								if (delivery?.terminal_delivery_status === "delivery_failed")
									throw new Error("报告接受仍待机器补证；等待有界重验条件，不自动重发。");
								return;
							}
							await setRecord(scope, taskId, record.handoverId, (current) => ({
								...current,
								automaticRecovery: beginTaskMainSessionHandoverMachineEvidenceAttempt({
									previous: current.automaticRecovery,
									evidenceFingerprint: fingerprint,
									stage: "confirming_report_acceptance",
									now: (deps.now ?? Date.now)(),
									reason: "正在只读补查报告的原生接受证据。",
								}),
							}));
						}
						const probe = await (deps.queryReportAcceptance ?? queryTaskMainSessionHandoverReportAcceptance)({
							workspaceId: scope.workspaceId,
							card,
							summary: target,
							probe: record.reportAcceptanceProbe,
							prompt: renderTaskMainSessionHandoverReportPrompt(record),
							expectedReportDeliveryKey: reportDeliveryKey(record),
						});
						await setRecord(scope, taskId, record.handoverId, (current) => ({
							...current,
							reportAcceptanceProbe: probe,
							automaticRecovery:
								current.automaticRecovery && current.reportAcceptanceProbe
									? recordTaskMainSessionHandoverReportAcceptanceScanProgress({
											previous: current.automaticRecovery,
											before: current.reportAcceptanceProbe,
											after: probe,
										})
									: current.automaticRecovery,
						}));
						if (probe.historicalAcceptanceEvidence) {
							const latest = await loadState(scope);
							assertHandoverReportTargetExecutionEligibility({
								workspaceId: scope.workspaceId,
								card: findCard(latest.board, taskId),
								record: { ...record, reportAcceptanceProbe: probe },
								summary: latest.sessions[record.targetTaskConversationSessionId],
							});
							await setRecord(scope, taskId, record.handoverId, (current) => ({
								...current,
								status: "awaiting_user_message",
								errorMessage: null,
								automaticRecovery: undefined,
								updatedAt: Date.now(),
							}));
							return;
						}
					}
					if (
						delivery?.terminal_delivery_status === "delivered_queued_behind_active_agent_turn" ||
						(delivery?.terminal_delivery_status === "accepted_pending_submit_confirmation" &&
							liveDeliveryKeys.has(reportDeliveryKey(record)))
					)
						return;
					throw new Error("交接汇报接受结果尚未确认；系统继续沿原投递身份只读补证，不自动重发。");
				}
				return;
			}
			const startupContext: TaskMainSessionHandoverStartContext = {
				kind: "main_session_handover",
				taskIncarnationCreatedAtEpochMs: card.createdAt,
				handoverId: record.handoverId,
				targetTaskConversationSessionId: record.targetTaskConversationSessionId,
				reportDeliveryAttempt: record.reportDeliveryAttempt,
			};
			const targetAgentId = resolveTaskMainSessionHandoverTargetAgentId(record.destination);
			const getCurrentHandoverCard = (board: RuntimeBoardData) => {
				const current = findCard(board, taskId);
				assertTaskMainSessionHandoverStartIsCurrent(
					current,
					getTaskColumnId(board, taskId),
					startupContext,
					startupContext.targetTaskConversationSessionId,
					targetAgentId,
				);
				return current;
			};
			const evidenceState = await loadState(scope);
			const evidenceCard = getCurrentHandoverCard(evidenceState.board);
			const verifiedBacklogLaunchOperationId = await assertTaskCanProceedWithMainSessionHandover(
				scope,
				evidenceState,
				evidenceCard,
			);
			if (
				verifiedBacklogLaunchOperationId !== evidenceCard.taskMainSessionHandover?.verifiedBacklogLaunchOperationId
			) {
				await mutateWorkspaceState(scope.workspacePath, systemIntent(), (latest) => {
					getCurrentHandoverCard(latest.board);
					return {
						board: replaceCard(latest.board, taskId, (entry) => ({
							...entry,
							taskMainSessionHandover: entry.taskMainSessionHandover && {
								...entry.taskMainSessionHandover,
								verifiedBacklogLaunchOperationId,
							},
						})),
						value: null,
					};
				});
			}
			const beforeStart = await loadState(scope);
			const latestBeforeStart = getCurrentHandoverCard(beforeStart.board);
			const target = beforeStart.sessions[record.targetTaskConversationSessionId];
			if (target && !state.manager.hasLiveTaskSession(target.taskId)) {
				const existingManagerTarget = state.manager.getSummary(target.taskId);
				if (!existingManagerTarget || isNeverStartedPlaceholderWithoutRuntimeIdentity(existingManagerTarget)) {
					state.manager.hydrateFromRecord({ [target.taskId]: target });
				}
			}
			const canReuseStartedTarget =
				target &&
				state.manager.hasLiveTaskSession(target.taskId) &&
				(record.targetSessionStartupCompletedAt !== undefined ||
					isTaskMainSessionHandoverExistingTarget(record.destination));
			if (
				isConversationSessionWaitingBeforeHandover(target, record) &&
				(!canReuseStartedTarget || isTaskMainSessionHandoverExistingTarget(record.destination))
			)
				return;
			if (
				!isTaskMainSessionHandoverExistingTarget(record.destination) &&
				!canReuseStartedTarget &&
				target?.startedAt != null
			)
				await state.manager.stopTaskSession(target.taskId);
			const metadata = target?.taskConversationSessionMetadata ?? {
				workspaceTaskId: taskId,
				taskConversationSessionRole: "main" as const,
				taskConversationSessionRoleAtCreation: "task_collaborator" as const,
				taskConversationSessionContextSource: "started_from_scratch" as const,
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: isInitialPromptHandover(record.destination) ? null : "读取交接材料并汇报现状",
			};
			if (record.existingTargetSessionBinding)
				assertTaskMainSessionHandoverExistingTargetBinding({
					workspaceId: scope.workspaceId,
					card: latestBeforeStart,
					target,
					binding: record.existingTargetSessionBinding,
				});
			if (
				!canReuseStartedTarget &&
				isTaskMainSessionHandoverNativeForkRequested(record.destination) &&
				!target?.agentNativeConversationSessionIdentity
			) {
				throw new TaskMainSessionHandoverExecutionProhibitedError(
					"完整原生复刻目标缺少已准备的原生会话身份，未降级为全新空白上下文。",
				);
			}
			const original = byInitialPrompt ? await loadInitialPrompt(record) : undefined;
			const currentPermission =
				latestBeforeStart.codexConfigurationPermissionSelectionSource === "profile"
					? "ask_for_every_tool_use"
					: (latestBeforeStart.taskAgentPermissionMode ??
						(original
							? resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(
									(await deps.loadScopedRuntimeConfig(scope)).agentAutonomousModeEnabled,
								)
							: undefined));
			if (
				original &&
				currentPermission &&
				doesResolvedTaskAgentPermissionModeWidenPermissionsBeyondRequest({
					requestedPermissionMode: currentPermission,
					effectivePermissionMode: original.permission,
					degradedBecauseAgentCannotExpressRequestedMode: false,
				})
			)
				throw new TaskMainSessionHandoverExecutionProhibitedError("任务权限已收紧，未按旧权限启动原题交接。");
			const startup = canReuseStartedTarget
				? { ok: true, summary: target }
				: await deps.startTaskSession(
						scope,
						{
							taskId: record.targetTaskConversationSessionId,
							workspaceTaskId: taskId,
							taskConversationSessionMetadata: {
								...metadata,
								taskConversationSessionRole: "main",
								taskAutomationSuspendedForMainSessionHandover: true,
							},
							agentId: targetAgentId,
							prompt: "",
							baseRef: card.baseRef,
							worktreeMode: card.worktreeMode,
							taskConversationMode: isTaskMainSessionHandoverExistingTarget(record.destination)
								? (record.existingTargetSessionBinding?.taskConversationMode ??
									target?.taskConversationMode ??
									"operational")
								: undefined,
							taskAgentPermissionMode:
								original?.permission ??
								metadata.taskConversationSessionLaunchSettings?.taskAgentPermissionMode ??
								card.taskAgentPermissionMode,
							codexReasoningEffortOverride: metadata.taskConversationSessionLaunchSettings
								? metadata.taskConversationSessionLaunchSettings.codexReasoningEffortOverride
								: latestBeforeStart.codexReasoningEffortOverride,
							terminalAgentModelOverrideSettings:
								metadata.taskConversationSessionLaunchSettings?.terminalAgentModelOverrideSettings,
							...(!byInitialPrompt &&
							target?.agentNativeConversationSessionIdentity?.sourceAgentId ===
								resolveTaskMainSessionHandoverTargetAgentId(record.destination)
								? {
										priorAgentConversationResumption: {
											resumptionCause: "main_session_handover_existing_target_resume" as const,
										},
									}
								: {}),
							startInPlanMode: isTaskMainSessionHandoverExistingTarget(record.destination)
								? metadata.taskConversationSessionLaunchSettings?.startInPlanMode
								: resolveTaskMainSessionHandoverTargetAgentId(record.destination) !== "codex" &&
									(record.startNewTargetInPlanMode ?? true),
							expectedExistingMainSessionHandoverTargetBinding: record.existingTargetSessionBinding,
							requestedAgentSessionTransport: metadata.taskConversationSessionLaunchSettings?.sessionTransport,
						},
						startupContext,
					);
			if (!startup.ok) {
				getCurrentHandoverCard((await loadState(scope)).board);
				throw new Error(startup.error ?? "接任 Agent 启动失败。");
			}
			await setRecord(scope, taskId, record.handoverId, (current) => ({
				...current,
				targetSessionStartupCompletedAt: current.targetSessionStartupCompletedAt ?? Date.now(),
			}));
			const deliveryTarget =
				(await loadState(scope)).sessions[record.targetTaskConversationSessionId] ?? startup.summary;
			if (record.existingTargetSessionBinding)
				assertTaskMainSessionHandoverExistingTargetBinding({
					workspaceId: scope.workspaceId,
					card: latestBeforeStart,
					target: deliveryTarget,
					binding: record.existingTargetSessionBinding,
				});
			const nativeIdentity = deliveryTarget?.agentNativeConversationSessionIdentity;
			const reportRuntimeSessionIncarnationId = deliveryTarget?.runtimeSessionIncarnationId;
			const reportWorkingDirectoryPath = deliveryTarget?.workspacePath;
			if (reportRuntimeSessionIncarnationId && reportWorkingDirectoryPath)
				await setRecord(scope, taskId, record.handoverId, (current) => ({
					...current,
					reportNativeIdentityCaptureBinding: {
						targetAgentId: resolveTaskMainSessionHandoverTargetAgentId(current.destination),
						runtimeSessionIncarnationId: reportRuntimeSessionIncarnationId,
						workingDirectoryPath: reportWorkingDirectoryPath,
						codexConversationStorageHomeDirectoryPath:
							deliveryTarget?.agentId === "codex"
								? resolveRecordedCodexConversationHome({
										...deliveryTarget,
										transcriptPath: nativeIdentity?.transcriptPath,
									})
								: undefined,
						preparedAt: Date.now(),
					},
				}));
			if (original) {
				// 只初始化这次新主的普通草稿。重复恢复和多端编辑都不能覆盖已有内容或用户的清空操作。
				getCurrentHandoverCard((await loadState(scope)).board);
				await (deps.drafts ?? taskMessageDraftStore).save({
					key: {
						workspaceId: scope.workspaceId,
						taskId,
						taskCreatedAtEpochMs: card.createdAt,
						conversationSessionId: record.targetTaskConversationSessionId,
					},
					content: { taskTitle: card.title, text: original.text, outgoingMessages: [], lastDispatch: null },
					expectedVersion: 0,
					saveId: record.handoverId,
				});
				await setRecord(
					scope,
					taskId,
					record.handoverId,
					(current) => ({
						...current,
						status: "awaiting_user_message",
						automaticRecovery: undefined,
						errorMessage: null,
						updatedAt: Date.now(),
					}),
					record.reportDeliveryAttempt,
				);
				return;
			}
			if (
				nativeIdentity?.sourceAgentId !== resolveTaskMainSessionHandoverTargetAgentId(record.destination) &&
				!deliveryTarget?.runtimeSessionIncarnationId
			)
				throw new Error("接任会话尚无可靠原生身份或进程代际，等待机器证据后再提交汇报。");
			if (
				nativeIdentity?.sourceAgentId === resolveTaskMainSessionHandoverTargetAgentId(record.destination) &&
				deliveryTarget?.workspacePath
			) {
				const probe = {
					targetAgentId: resolveTaskMainSessionHandoverTargetAgentId(record.destination),
					nativeSessionId: nativeIdentity.nativeSessionId,
					workingDirectoryPath: deliveryTarget.workspacePath,
					transcriptPath: nativeIdentity.transcriptPath,
					codexConversationStorageHomeDirectoryPath:
						deliveryTarget.agentId === "codex"
							? resolveRecordedCodexConversationHome({
									...deliveryTarget,
									transcriptPath: nativeIdentity.transcriptPath,
								})
							: undefined,
					nativeHistoryCursor: null,
					transcriptHistoryCursor: null,
					seenNativeHistoryCursors: [],
					historicalAcceptanceEvidence: null,
				};
				await setRecord(scope, taskId, record.handoverId, (current) => ({
					...current,
					reportAcceptanceProbe: probe,
				}));
			}
			if (
				isConversationSessionWaitingBeforeHandover(deliveryTarget) &&
				isTaskMainSessionHandoverExistingTarget(record.destination)
			)
				return;
			const prompt = renderTaskMainSessionHandoverReportPrompt(record);
			const hash = createHash("sha256").update(prompt).digest("hex");
			const ledgerPath = getTaskMessageInjectionLedgerPath(state.statePath);
			const claimed = await withTaskMessageInjectionLedgerLock(ledgerPath, async (records) => {
				if (
					findTaskMessageInjectionRecord(
						records,
						record.targetTaskConversationSessionId,
						reportDeliveryKey(record),
					)
				)
					return { result: false };
				return {
					records: [
						...records,
						createPendingTaskMessageInjectionRecord({
							taskId: record.targetTaskConversationSessionId,
							source: MAIN_SESSION_HANDOVER_REPORT_SOURCE,
							idempotencyKey: reportDeliveryKey(record),
							promptSha256: hash,
							nowIso: new Date().toISOString(),
						}),
					],
					result: true,
				};
			});
			if (!claimed) throw new Error("本次交接已有投递记录，未重复投递。请检查原回执。");
			let reportDefinitelyNotSubmitted = true;
			try {
				const beforeReportState = await loadState(scope);
				const beforeReport = findCard(beforeReportState.board, taskId);
				assertHandoverReportTargetExecutionEligibility({
					workspaceId: scope.workspaceId,
					card: beforeReport,
					record,
					summary: beforeReportState.sessions[record.targetTaskConversationSessionId],
				});
				assertTaskMainSessionHandoverStartIsCurrent(
					beforeReport,
					getTaskColumnId(beforeReportState.board, taskId),
					startupContext,
					record.targetTaskConversationSessionId,
					targetAgentId,
				);
				if (
					isConversationSessionWaitingBeforeHandover(
						beforeReportState.sessions[record.targetTaskConversationSessionId],
					) &&
					isTaskMainSessionHandoverExistingTarget(record.destination)
				)
					throw new Error("接任会话正在生成或等待未决交互，汇报未提交，稍后自动重验。");
				await setRecord(scope, taskId, record.handoverId, (current) => ({
					...current,
					reportDeliveryStartedAt: Date.now(),
					updatedAt: Date.now(),
				}));
				liveDeliveryKeys.add(reportDeliveryKey(record));
				// 进入发送调用后，异常与缺失回执都可能已有副作用，只允许沿原身份只读补证。
				reportDefinitelyNotSubmitted = false;
				const sent = await deps.sendTaskChatMessage(
					scope,
					{
						taskId: record.targetTaskConversationSessionId,
						text: prompt,
						source: MAIN_SESSION_HANDOVER_REPORT_SOURCE,
						idempotencyKey: reportDeliveryKey(record),
						promptSha256: hash,
					},
					{
						decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
						messageInitiator: "runtime",
					},
				);
				if (sent.terminalDelivery)
					await recordTaskMessageTerminalDeliveryOutcome({
						ledgerPath,
						taskId: record.targetTaskConversationSessionId,
						idempotencyKey: reportDeliveryKey(record),
						status: sent.terminalDelivery.status,
						failureReason: sent.terminalDelivery.reason ?? undefined,
						failureDetail: sent.terminalDelivery.failureNote,
						nowIso: new Date().toISOString(),
					});
				if (!sent.ok) throw new Error(sent.error ?? "交接汇报投递失败。");
			} catch (error) {
				if (reportDefinitelyNotSubmitted)
					await recordTaskMessageTerminalDeliveryOutcome({
						ledgerPath,
						taskId: record.targetTaskConversationSessionId,
						idempotencyKey: reportDeliveryKey(record),
						status: "delivery_failed",
						failureReason: "cancelled_before_delivery",
						failureDetail: error instanceof Error ? error.message : String(error),
						nowIso: new Date().toISOString(),
					});
				throw error;
			} finally {
				liveDeliveryKeys.delete(reportDeliveryKey(record));
			}
		});
	}

	async function sweep() {
		if (sweeping) return await sweeping;
		sweeping = (async () => {
			for (const [workspaceId, scope] of pendingScopes) {
				const state = await loadPersistedWorkspaceStateById(workspaceId);
				const cards = state.board.columns
					.flatMap((column) => column.cards)
					.filter((card) => isHandoverPendingProgress(card.taskMainSessionHandover));
				if (cards.length === 0) {
					if (pendingScopes.get(workspaceId) === scope) pendingScopes.delete(workspaceId);
					continue;
				}
				for (const card of cards) {
					try {
						await progress(scope, card.id);
					} catch (error) {
						const latest = await loadState(scope);
						const current = findCard(latest.board, card.id).taskMainSessionHandover;
						if (
							!current ||
							current.handoverId !== card.taskMainSessionHandover?.handoverId ||
							current.status === "cancelled" ||
							current.status === "completed" ||
							current.automaticRecovery?.classification === "execution_prohibited"
						)
							continue;
						const originalMessage = error instanceof Error ? error.message : String(error);
						const requiresContextChoice =
							error instanceof TaskMainSessionHandoverContextChoiceRequiredError ||
							(current.busySessionHandoverStrategy === "interrupt_blocking_sessions" &&
								isTaskMainSessionHandoverNativeForkRequested(current.destination) &&
								current.blockingSessionInterruptionRequests?.some(
									(entry) =>
										entry.taskConversationSessionId === current.sourceTaskConversationSessionId &&
										entry.stopAttemptCount > 0 &&
										entry.confirmedStoppedAtMs !== null,
								) &&
								/来源最后一个原生回合完整结束|不完整记录/.test(originalMessage));
						const message = requiresContextChoice
							? "中断后无法验证完整对话的完成边界。请取消本次交接，改选全新上下文＋交接材料；原历史与失败记录已保留。"
							: originalMessage;
						const fingerprint = await fingerprintTaskMainSessionHandoverRecoveryEvidence({
							record: current,
							source: latest.sessions[current.sourceTaskConversationSessionId],
							target: latest.sessions[current.targetTaskConversationSessionId],
						});
						const recovery =
							(current.automaticRecovery?.evidenceFingerprint === fingerprint
								? current.automaticRecovery
								: undefined) ??
							beginTaskMainSessionHandoverMachineEvidenceAttempt({
								evidenceFingerprint: fingerprint,
								now: (deps.now ?? Date.now)(),
								reason: message,
								stage:
									(!isInitialPromptHandover(current.destination) ||
										resolveMainTaskConversationSessionId(findCard(latest.board, card.id)) ===
											current.sourceTaskConversationSessionId) &&
									current.busySessionHandoverStrategy === "interrupt_blocking_sessions" &&
									current.blockingSessionInterruptionRequests?.some(
										(entry) => entry.confirmedStoppedAtMs === null,
									)
										? "stopping_blocking_sessions"
										: current.reportDeliveryStartedAt === null
											? "preparing_target_session"
											: "confirming_report_acceptance",
							});
						const requiresManualRetry =
							isInitialPromptHandover(current.destination) && recovery.stage !== "stopping_blocking_sessions";
						const temporarilyShelved = error instanceof TaskMainSessionHandoverShelvedError;
						const prohibited =
							error instanceof TaskMainSessionHandoverExecutionProhibitedError && !temporarilyShelved;
						await setRecord(
							scope,
							card.id,
							card.taskMainSessionHandover?.handoverId ?? "",
							(record) => ({
								...record,
								status: "failed",
								updatedAt: Date.now(),
								errorMessage: message,
								failureHistory: [
									...(record.failureHistory ?? []),
									{ occurredAt: Date.now(), message: originalMessage },
								],
								automaticRecovery: {
									...recovery,
									reason: message,
									evidenceFingerprint: fingerprint,
									classification:
										requiresContextChoice || temporarilyShelved || (requiresManualRetry && !prohibited)
											? "human_decision_required"
											: prohibited
												? "execution_prohibited"
												: "waiting_for_machine_evidence",
									nextAttemptAt:
										prohibited || requiresContextChoice || temporarilyShelved || requiresManualRetry
											? null
											: recovery.nextAttemptAt,
								},
							}),
							current.reportDeliveryAttempt,
						);
					}
				}
			}
		})().finally(() => {
			sweeping = null;
		});
		await sweeping;
	}

	async function getStatus(
		scope: RuntimeTrpcWorkspaceScope,
		input: { taskId: string },
	): Promise<TaskMainSessionHandoverStatusResponse> {
		const state = await loadState(scope);
		const card = findCard(state.board, input.taskId);
		const record = card.taskMainSessionHandover ?? null;
		const delivery = record
			? findTaskMessageInjectionRecord(
					await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath)),
					record.targetTaskConversationSessionId,
					reportDeliveryKey(record),
				)
			: undefined;
		const target = record ? state.sessions[record.targetTaskConversationSessionId] : undefined;
		const executionProhibition =
			record?.status === "failed" ? await getExecutionProhibitionForRetry(scope, state, card) : null;
		const canRetryUndeliveredReport =
			record?.status === "failed" &&
			executionProhibition === null &&
			isReportDefinitelyUndelivered(record, delivery);
		const blockReason =
			!record || record.status !== "failed"
				? "当前没有失败的交接。"
				: executionProhibition !== null
					? executionProhibition
					: record.automaticRecovery?.classification === "execution_prohibited"
						? canRetryUndeliveredReport
							? "已核对原启动，可重试原交接。"
							: "上次投递可能已经发生，请打开接任会话检查。"
						: resolveMainTaskConversationSessionId(card) !== record.targetTaskConversationSessionId
							? "主会话绑定已经改变。"
							: isConversationSessionStillGenerating(target)
								? "原接任会话仍在生成，请等它停下后重试。"
								: state.manager.hasPendingProgrammaticTaskChatInputDelivery?.(
											record.targetTaskConversationSessionId,
										)
									? "原交接投递仍在处理中，请等待回执。"
									: isInitialPromptHandover(record.destination)
										? "重试只准备新主会话和草稿，不会自动发送。"
										: !record.materialDirectoryPath
											? "原交接材料缺失，无法重新交接。"
											: null;
		return {
			...currentHandoverStatus(record, state.sessions),
			recoveryAvailability: {
				canRetryUndeliveredReport,
				canRecreateCodexSession:
					blockReason === null &&
					(!record || resolveTaskMainSessionHandoverTargetAgentId(record.destination) === "codex"),
				canRecreateAgentSession: blockReason === null,
				terminalDeliveryFailureReason: delivery?.terminal_delivery_failure_reason ?? null,
				blockReason,
			},
		};
	}

	async function recoverWithNewAgentSession(
		scope: RuntimeTrpcWorkspaceScope,
		input: TaskMainSessionHandoverRecoverWithNewCodexSessionRequest,
		evidence?: KanbanRequestOriginActorEvidence,
	) {
		// 协调器也是内部调用入口；在拼持久路径之前再次校验 UUID 与显式确认。
		taskMainSessionHandoverRecoverWithNewCodexSessionRequestSchema.parse(input);
		const intent = evidence
			? await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
					taskMutationIntentKind: "runtime_recover_task_main_session_handover",
					kanbanRequestOriginActorEvidence: evidence,
				})
			: systemIntent();
		await deps.serializer.runTaskCardActionCommandSeriallyForTaskCards(
			scope.workspaceId,
			[input.taskId],
			async () => {
				const state = await loadState(scope);
				const card = findCard(state.board, input.taskId);
				const record = card.taskMainSessionHandover;
				if (
					record?.handoverId === input.expectedHandoverId &&
					record.recoveryReceipts?.some(
						(receipt) =>
							receipt.requestId === input.requestId &&
							receipt.previousReportDeliveryAttempt === input.expectedReportDeliveryAttempt,
					)
				)
					return;
				if (
					!record ||
					record.handoverId !== input.expectedHandoverId ||
					record.reportDeliveryAttempt !== input.expectedReportDeliveryAttempt ||
					record.status !== "failed"
				) {
					throw new TRPCError({ code: "CONFLICT", message: "交接状态已经变化，请重新检查后确认恢复。" });
				}
				const availability = (await getStatus(scope, input)).recoveryAvailability;
				if (!availability?.canRecreateAgentSession) {
					throw new TRPCError({ code: "CONFLICT", message: availability?.blockReason ?? "当前不能重新交接。" });
				}
				const verifiedBacklogLaunchOperationId = await assertTaskCanProceedWithMainSessionHandover(
					scope,
					state,
					card,
				);
				const directory = join(record.materialDirectoryPath as string, "recovery-attempts");
				await readFile(join(record.materialDirectoryPath as string, "HANDOVER.md"), "utf8");
				await mkdir(directory, { recursive: true, mode: 0o700 });
				const receiptFilePath = join(directory, `${input.requestId}.json`);
				const existingReceipt = await readFile(receiptFilePath, "utf8").catch((error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
					return null;
				});
				const receipt = taskMainSessionHandoverRecoveryReceiptSchema.parse(
					existingReceipt
						? JSON.parse(existingReceipt)
						: {
								taskId: input.taskId,
								requestId: input.requestId,
								replacedTargetTaskConversationSessionId: record.targetTaskConversationSessionId,
								replacementTargetTaskConversationSessionId: `task-conversation-session-${randomUUID()}`,
								previousReportDeliveryAttempt: record.reportDeliveryAttempt,
								receiptFilePath,
								createdAt: Date.now(),
								previousHandoverRecord: record,
							},
				);
				if (
					receipt.taskId !== input.taskId ||
					receipt.requestId !== input.requestId ||
					receipt.receiptFilePath !== receiptFilePath ||
					!isDeepStrictEqual(receipt.previousHandoverRecord, record)
				) {
					throw new TRPCError({ code: "CONFLICT", message: "恢复凭据与当前交接不符，保留现场并停止。" });
				}
				// 先固定失败现场和预留目标。此后崩溃可按同一 requestId 继续，不另选会话。
				if (!existingReceipt) {
					const receiptHandle = await open(receiptFilePath, "wx", 0o600);
					try {
						await receiptHandle.writeFile(JSON.stringify(receipt));
						await receiptHandle.sync();
					} finally {
						await receiptHandle.close();
					}
				}
				const previousTarget = state.sessions[record.targetTaskConversationSessionId];
				let recoveryNativeFork:
					| PreparedCodexMainSessionHandoverNativeFork
					| Awaited<ReturnType<typeof prepareTaskMainSessionHandoverTranscriptNativeFork>>
					| undefined;
				if (isTaskMainSessionHandoverNativeForkRequested(record.destination)) {
					if (!previousTarget || !record.nativeForkPreparationReceiptPath)
						throw new TRPCError({
							code: "CONFLICT",
							message: "等待原接任身份与固定历史凭据，未改成全新上下文。",
						});
					const targetAgentId = resolveTaskMainSessionHandoverTargetAgentId(record.destination);
					if (targetAgentId === "codex") {
						recoveryNativeFork = await (
							deps.prepareRecoveryNativeFork ?? prepareCodexMainSessionHandoverRecoveryNativeFork
						)({
							handoverId: record.handoverId,
							sourceSummary: previousTarget,
							frozenReceiptFilePath: record.nativeForkPreparationReceiptPath,
							receiptFilePath: join(directory, `${input.requestId}-native-fork-preparation.json`),
						});
					} else {
						const identity = previousTarget.agentNativeConversationSessionIdentity;
						if (
							(targetAgentId !== "claude" && targetAgentId !== "omp") ||
							!identity?.transcriptPath ||
							!previousTarget.workspacePath
						)
							throw new TaskMainSessionHandoverExecutionProhibitedError(
								"等待原生固定历史，未降级为空白上下文。",
							);
						recoveryNativeFork = await (
							deps.prepareTranscriptNativeFork ?? prepareTaskMainSessionHandoverTranscriptNativeFork
						)({
							handoverId: record.handoverId,
							sourceAgentId: targetAgentId,
							sourceTaskConversationSessionId: previousTarget.taskId,
							sourceNativeSessionId: identity.nativeSessionId,
							sourceTranscriptPath: identity.transcriptPath,
							workingDirectoryPath: previousTarget.workspacePath,
							frozenReceiptFilePath: record.nativeForkPreparationReceiptPath,
							receiptFilePath: join(
								dirname(record.nativeForkPreparationReceiptPath),
								`${input.requestId}-native-fork-preparation.json`,
							),
							startInPlanMode: record.startNewTargetInPlanMode ?? true,
						});
					}
				}
				const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(scope);
				const recovered = await mutateWorkspaceState(scope.workspacePath, intent, (latest) => {
					const current = findCard(latest.board, input.taskId);
					if (
						current.taskMainSessionHandover?.handoverId !== record.handoverId ||
						current.taskMainSessionHandover.status !== "failed" ||
						current.taskMainSessionHandover.reportDeliveryAttempt !== record.reportDeliveryAttempt ||
						resolveMainTaskConversationSessionId(current) !== record.targetTaskConversationSessionId ||
						isConversationSessionStillGenerating(
							state.manager.getSummary(record.targetTaskConversationSessionId),
						) ||
						state.manager.hasPendingProgrammaticTaskChatInputDelivery?.(record.targetTaskConversationSessionId)
					) {
						throw new TRPCError({ code: "CONFLICT", message: "交接状态已经变化，未创建新的接任会话。" });
					}
					const targetId = receipt.replacementTargetTaskConversationSessionId;
					// 材料和配置读取期间仍可能收到旧会话的身份 hook；切主只改角色，不能回写早先快照。
					const latestPreviousTarget = resolvePreferredTaskSessionSummary(
						state.manager.getSummary(record.targetTaskConversationSessionId),
						latest.sessions[record.targetTaskConversationSessionId],
						previousTarget,
					);
					const existingReplacement = resolvePreferredTaskSessionSummary(
						state.manager.getSummary(targetId),
						latest.sessions[targetId],
					);
					if (existingReplacement && !isNeverStartedPlaceholderWithoutRuntimeIdentity(existingReplacement)) {
						throw new TRPCError({ code: "CONFLICT", message: "预留接任会话 ID 已被占用，未覆盖任何会话。" });
					}
					const replacement = runtimeTaskSessionSummarySchema.parse({
						taskId: targetId,
						agentId: resolveTaskMainSessionHandoverTargetAgentId(record.destination),
						workspacePath: latestPreviousTarget?.workspacePath ?? null,
						pid: null,
						startedAt: null,
						updatedAt: Date.now(),
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						lastHookAt: null,
						latestHookActivity: null,
						...(recoveryNativeFork
							? {
									agentNativeConversationSessionIdentity: {
										sourceAgentId: resolveTaskMainSessionHandoverTargetAgentId(record.destination),
										nativeSessionId: recoveryNativeFork.nativeSessionId,
										transcriptPath: recoveryNativeFork.transcriptPath,
										observedAt: Date.now(),
									},
									codexConversationStorageHomeDirectoryPath:
										recoveryNativeFork.codexConversationStorageHomeDirectoryPath,
								}
							: {}),
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
						taskConversationSessionMetadata: {
							workspaceTaskId: input.taskId,
							taskConversationSessionRole: "main",
							taskConversationSessionRoleAtCreation: "task_collaborator",
							taskConversationSessionContextSource: recoveryNativeFork
								? "forked_from_main_current_turn"
								: "started_from_scratch",
							taskConversationSessionHasHeldMainResponsibility: true,
							taskAutomationSuspendedForMainSessionHandover: true,
							parentTaskConversationSessionId: recoveryNativeFork ? (previousTarget?.taskId ?? null) : null,
							mainSessionOriginTurnNumber: recoveryNativeFork?.sourceCompletedTurnCount ?? null,
							mainSessionOriginUserMessagePreview: null,
							latestUserMessagePreview: "重新读取交接材料并汇报现状",
							taskConversationSessionLaunchSettings: latestPreviousTarget?.taskConversationSessionMetadata
								?.taskConversationSessionLaunchSettings ?? {
								taskAgentPermissionMode:
									current.taskAgentPermissionMode ??
									resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(
										scopedRuntimeConfig.agentAutonomousModeEnabled,
									),
								...(current.codexReasoningEffortOverride
									? { codexReasoningEffortOverride: current.codexReasoningEffortOverride }
									: {}),
								...(() => {
									const fallbackModelOverride = validateTaskMainSessionHandoverModelOverride(
										!isTaskMainSessionHandoverExistingTarget(record.destination)
											? record.destination
											: {
													kind: "new_agent_session",
													agentId: resolveTaskMainSessionHandoverTargetAgentId(record.destination),
												},
										record.modelId,
									);
									return fallbackModelOverride.ok && fallbackModelOverride.override
										? { terminalAgentModelOverrideSettings: fallbackModelOverride.override }
										: {};
								})(),
								sessionTransport: "pty_terminal",
							},
						},
					});
					return {
						board: replaceCard(latest.board, input.taskId, (entry) => ({
							...entry,
							agentId: resolveTaskMainSessionHandoverTargetAgentId(record.destination),
							mainTaskConversationSessionId: targetId,
							terminalAgentModelOverrideSettings:
								replacement.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
									?.terminalAgentModelOverrideSettings,
							taskMainSessionHandover: {
								...record,
								verifiedBacklogLaunchOperationId,
								targetTaskConversationSessionId: targetId,
								destination: !isTaskMainSessionHandoverExistingTarget(record.destination)
									? record.destination
									: {
											kind: "new_agent_session",
											agentId: resolveTaskMainSessionHandoverTargetAgentId(record.destination),
										},
								existingTargetSessionBinding: undefined,
								status: "report_delivery_pending",
								reportDeliveryStartedAt: null,
								reportDeliveryAttempt: record.reportDeliveryAttempt + 1,
								errorMessage: null,
								automaticRecovery: undefined,
								reportNativeIdentityCaptureBinding: undefined,
								reportAcceptanceProbe: undefined,
								inputAwaitingCorrelatedProcessingHook: undefined,
								reportCorrelatedProcessingAcceptanceEvidence: undefined,
								targetSessionStartupCompletedAt: undefined,
								updatedAt: Date.now(),
								recoveryReceipts: [
									...(record.recoveryReceipts ?? []),
									taskMainSessionHandoverRecoveryReceiptReferenceSchema.parse(receipt),
								],
							},
						})),
						sessions: {
							...latest.sessions,
							...(latestPreviousTarget ? { [latestPreviousTarget.taskId]: latestPreviousTarget } : {}),
							[targetId]: replacement,
						},
						value: replacement,
					};
				});
				if (recovered.value && !state.manager.hasLiveTaskSession(recovered.value.taskId)) {
					state.manager.hydrateFromRecord({ [recovered.value.taskId]: recovered.value });
				}
				await syncManager(scope);
			},
		);
		pendingScopes.set(scope.workspaceId, { ...scope });
		void sweep().catch((error) => deps.warn(`主会话恢复调度失败：${String(error)}`));
		return await getStatus(scope, input);
	}

	return {
		prepare,
		getStatus,
		recoverWithNewAgentSession,
		recoverWithNewCodexSession: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: TaskMainSessionHandoverRecoverWithNewCodexSessionRequest,
			evidence?: KanbanRequestOriginActorEvidence,
		) => {
			const record = findCard((await loadState(scope)).board, input.taskId).taskMainSessionHandover;
			if (record && resolveTaskMainSessionHandoverTargetAgentId(record.destination) !== "codex")
				throw new TRPCError({ code: "BAD_REQUEST", message: "旧 Codex 恢复入口不能改变目标 Agent。" });
			return await recoverWithNewAgentSession(scope, input, evidence);
		},
		pauseForExplicitStop: async (workspaceId: string, conversationSessionId: string) => {
			const entry = (await listWorkspaceIndexEntries()).find((candidate) => candidate.workspaceId === workspaceId);
			if (!entry) return;
			const scope = { workspaceId, workspacePath: entry.repoPath };
			await mutateWorkspaceState(entry.repoPath, systemIntent(), (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((card) => {
							const record = card.taskMainSessionHandover;
							if (
								!record ||
								["cancelled", "completed"].includes(record.status) ||
								![
									card.id,
									record.sourceTaskConversationSessionId,
									record.targetTaskConversationSessionId,
								].includes(conversationSessionId)
							)
								return card;
							return {
								...card,
								taskMainSessionHandover: {
									...record,
									status: "failed" as const,
									errorMessage: "用户已 Stop，自动交接已停止。",
									updatedAt: Date.now(),
									automaticRecovery: {
										classification: "execution_prohibited" as const,
										stage: "preparing_target_session" as const,
										reason: "用户已 Stop；只有后续明确操作才能重新交接。",
										evidenceFingerprint: "explicit-user-stop",
										attemptCount: record.automaticRecovery?.attemptCount ?? 0,
										lastAttemptAt: (deps.now ?? Date.now)(),
										nextAttemptAt: null,
										recheckCondition: "等待用户明确发起新的交接或直接继续当前主会话。",
									},
								},
							};
						}),
					})),
				},
				value: null,
			}));
			await syncManager(scope);
		},
		request: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: TaskMainSessionHandoverRequest,
			evidence?: KanbanRequestOriginActorEvidence,
			verifiedLocalBrowser = false,
		) => {
			input = taskMainSessionHandoverRequestSchema.parse(input);
			const byInitialPrompt = isInitialPromptHandover(input.destination);
			if (byInitialPrompt) {
				assertInitialPromptOrigin(verifiedLocalBrowser);
				const reason = initialPromptUnavailableReason(
					resolveTaskMainSessionHandoverTargetAgentId(input.destination),
				);
				if (reason) throw new TRPCError({ code: "BAD_REQUEST", message: reason });
			}
			const modelOverrideValidation = validateTaskMainSessionHandoverModelOverride(input.destination, input.modelId);
			if (!modelOverrideValidation.ok) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: modelOverrideValidation.error,
				});
			}
			const cleanSwitchWithoutPrompt = isTaskMainSessionHandoverCleanSwitchWithoutPrompt(input);
			if (cleanSwitchWithoutPrompt && !isTaskMainSessionHandoverExistingTarget(input.destination)) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "仅交接给已有会话时允许无提示词直接切换主会话。",
				});
			}
			const normalizedCustomReportPromptBody =
				!cleanSwitchWithoutPrompt && input.customReportPromptBody !== undefined
					? normalizeTaskMainSessionHandoverCustomReportPromptBody(input.customReportPromptBody)
					: undefined;
			if (normalizedCustomReportPromptBody !== undefined && !normalizedCustomReportPromptBody.trim()) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "交接提示词正文不能为空。",
				});
			}
			const intent = evidence
				? await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
						taskMutationIntentKind: "runtime_request_task_main_session_handover",
						kanbanRequestOriginActorEvidence: evidence,
					})
				: systemIntent();
			const accepted = await deps.serializer.runTaskCardActionCommandSeriallyForTaskCards(
				scope.workspaceId,
				[input.taskId],
				async () => {
					const current = await loadState(scope);
					const card = findCard(current.board, input.taskId);

					if (
						input.expectedTaskIncarnationCreatedAtEpochMs !== undefined &&
						card.createdAt !== input.expectedTaskIncarnationCreatedAtEpochMs
					)
						throw new TRPCError({ code: "CONFLICT", message: "原任务身份已变化，请重新打开交接预览。" });
					if (card.taskMainSessionHandover?.handoverId === input.requestId)
						return currentHandoverStatus(card.taskMainSessionHandover, current.sessions);
					if (resolveMainTaskConversationSessionId(card) !== input.expectedMainTaskConversationSessionId)
						throw new TRPCError({ code: "CONFLICT", message: "主会话已经变化，请重新打开交接预览。" });
					const source = resolveHandoverSourceSummary(card, current.sessions);
					let verifiedBacklogLaunchOperationId: string | undefined;
					try {
						verifiedBacklogLaunchOperationId = await assertTaskCanProceedWithMainSessionHandover(
							scope,
							current,
							card,
						);
					} catch (error) {
						if (
							!(error instanceof TaskMainSessionHandoverExecutionProhibitedError) &&
							!(error instanceof TaskExecutionBlockedByPeerInstanceOwnershipTransferError)
						)
							throw error;
						throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
					}
					if (
						isTaskMainSessionHandoverNativeForkRequested(input.destination) &&
						!getTaskMainSessionHandoverNativeForkAvailability(
							source,
							resolveTaskMainSessionHandoverTargetAgentId(input.destination),
						).available
					)
						throw new TRPCError({
							code: "BAD_REQUEST",
							message: "完整原生复刻需要同一 Agent 的原生能力和可靠身份。",
						});
					if (isTaskMainSessionHandoverExistingTarget(input.destination))
						validateExistingAgentTarget(
							card,
							current.sessions[input.destination.taskConversationSessionId],
							resolveTaskMainSessionHandoverTargetAgentId(input.destination),
						);
					if (
						card.taskMainSessionHandover &&
						["waiting_for_sessions_to_stop", "report_delivery_pending"].includes(
							card.taskMainSessionHandover.status,
						)
					)
						throw new TRPCError({ code: "CONFLICT", message: "该任务已有进行中的交接。" });
					const prior = card.taskMainSessionHandover;
					const previousInitialPromptWait =
						prior?.status === "awaiting_user_message" && isInitialPromptHandover(prior.destination)
							? prior
							: prior?.previousInitialPromptWait;
					if (previousInitialPromptWait) assertInitialPromptOrigin(verifiedLocalBrowser);
					let frozen: TaskMainSessionHandoverRecord["initialPromptSnapshot"];
					let fallbackPermission: RuntimeBoardCard["taskAgentPermissionMode"];
					if (byInitialPrompt) {
						if (isTaskCardMainSessionNeverSuccessfullyLaunched(card, source))
							throw new TRPCError({ code: "PRECONDITION_FAILED", message: "任务尚未启动，不能按原题交接。" });
						fallbackPermission = resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(
							(await deps.loadScopedRuntimeConfig(scope)).agentAutonomousModeEnabled,
						);
						const snapshot = initialPromptSnapshot(card, fallbackPermission);
						frozen = {
							taskCreatedAt: card.createdAt,
							workspacePath: await handoverWorkspace(scope, card, source),
							version: await freezeInitialPrompt(
								snapshot,
								input.expectedInitialPromptVersion,
								resolveTaskMainSessionHandoverTargetAgentId(input.destination),
								input.startNewTargetInPlanMode,
							),
						};
					}
					const targetId = !isTaskMainSessionHandoverExistingTarget(input.destination)
						? `task-conversation-session-${randomUUID()}`
						: input.destination.taskConversationSessionId;
					if (card.taskMainSessionHandover?.materialDirectoryPath)
						await lockedFileSystem.writeJsonFileAtomic(
							join(
								card.taskMainSessionHandover.materialDirectoryPath,
								"superseded-handover-control-record.json",
							),
							card.taskMainSessionHandover,
							{ durable: true },
						);
					const record: TaskMainSessionHandoverRecord = {
						handoverId: input.requestId,
						initialPromptSnapshot: frozen,
						previousInitialPromptWait,
						sourceTaskConversationSessionId: input.expectedMainTaskConversationSessionId,
						targetTaskConversationSessionId: targetId,
						destination: input.destination,
						busySessionHandoverStrategy: input.busySessionHandoverStrategy ?? "wait_until_ready",
						blockingSessionInterruptionRequests:
							input.busySessionHandoverStrategy === "interrupt_blocking_sessions"
								? captureInterruptions(
										[source, current.sessions[targetId]],
										input.confirmedInterruptionFingerprints,
									)
								: undefined,
						existingTargetSessionBinding: isTaskMainSessionHandoverExistingTarget(input.destination)
							? captureTaskMainSessionHandoverExistingTargetBinding(
									scope.workspaceId,
									card,
									current.sessions[targetId],
								)
							: undefined,
						status: "waiting_for_sessions_to_stop",
						createdAt: Date.now(),
						updatedAt: Date.now(),
						userContextNotes: cleanSwitchWithoutPrompt ? "" : input.userContextNotes,
						additionalPlanReferencePaths: cleanSwitchWithoutPrompt ? [] : input.additionalPlanReferencePaths,
						handoverPromptMode: input.handoverPromptMode,
						materialSelection:
							cleanSwitchWithoutPrompt || !input.materialSelection
								? undefined
								: normalizeTaskMainSessionHandoverMaterialSelection(input.materialSelection),
						customReportPromptBody: cleanSwitchWithoutPrompt ? undefined : normalizedCustomReportPromptBody,
						includeCodexPlanPrefix: cleanSwitchWithoutPrompt ? undefined : input.includeCodexPlanPrefix,
						startNewTargetInPlanMode: cleanSwitchWithoutPrompt
							? undefined
							: (input.startNewTargetInPlanMode ?? (byInitialPrompt ? card.startInPlanMode : undefined)),
						modelId: modelOverrideValidation.override?.modelId,
						materialDirectoryPath: null,
						errorMessage: null,
						reportDeliveryStartedAt: null,
						reportDeliveryAttempt: 0,
						verifiedBacklogLaunchOperationId,
					};
					await mutateWorkspaceState(scope.workspacePath, intent, (state) => ({
						board: replaceCard(state.board, input.taskId, (entry) => {
							if (
								previousInitialPromptWait &&
								(entry.taskMainSessionHandover?.handoverId !== prior?.handoverId ||
									entry.taskMainSessionHandover?.status !== prior?.status ||
									entry.taskMainSessionHandover?.updatedAt !== prior?.updatedAt ||
									previousInitialPromptWait.targetTaskConversationSessionId !==
										resolveMainTaskConversationSessionId(entry))
							)
								throw new TRPCError({ code: "CONFLICT", message: "原题交接已变化，请重新预览。" });
							if (
								frozen &&
								(entry.createdAt !== frozen.taskCreatedAt ||
									resolveMainTaskConversationSessionId(entry) !== record.sourceTaskConversationSessionId ||
									!fallbackPermission ||
									initialPromptVersion(initialPromptSnapshot(entry, fallbackPermission)) !== frozen.version)
							)
								throw new TRPCError({ code: "CONFLICT", message: "原题或会话已变化，请重新预览。" });
							return { ...entry, taskMainSessionHandover: record };
						}),
						sessions: isTaskMainSessionHandoverExistingTarget(input.destination)
							? { ...state.sessions, [targetId]: current.sessions[targetId] }
							: state.sessions,
						value: null,
					}));
					return currentHandoverStatus(record, current.sessions);
				},
			);
			pendingScopes.set(scope.workspaceId, { ...scope });
			// 同一张卡先同步暂停元数据，再核对中断条件。受理回执不依赖广播完成。
			void deps.serializer
				.runTaskCardActionCommandSeriallyForTaskCards(scope.workspaceId, [input.taskId], () => syncManager(scope))
				.catch((error) => deps.warn(`交接会话同步失败：${String(error)}`));
			void sweep().catch((error) => deps.warn(`主会话交接调度失败：${String(error)}`));
			return accepted;
		},
		interrupt: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: TaskMainSessionHandoverInterruptRequest,
			evidence?: KanbanRequestOriginActorEvidence,
			verifiedLocalBrowser = false,
		) => {
			const intent = evidence
				? await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
						taskMutationIntentKind: "runtime_request_task_main_session_handover",
						kanbanRequestOriginActorEvidence: evidence,
					})
				: systemIntent();
			const result = await deps.serializer
				.runTaskCardActionCommandSeriallyForTaskCards(scope.workspaceId, [input.taskId], async () => {
					const state = await loadState(scope);
					const card = findCard(state.board, input.taskId);
					const record = card.taskMainSessionHandover;
					if (
						card.createdAt !== input.expectedTaskIncarnationCreatedAtEpochMs ||
						!record ||
						record.handoverId !== input.expectedHandoverId
					)
						throw new TRPCError({ code: "CONFLICT", message: "原任务或交接已变化，未中断会话。" });
					if (isInitialPromptHandover(record.destination)) assertInitialPromptOrigin(verifiedLocalBrowser);
					if (record.status !== "waiting_for_sessions_to_stop")
						return currentHandoverStatus(record, state.sessions);
					if (
						resolveMainTaskConversationSessionId(card) !== record.sourceTaskConversationSessionId ||
						record.automaticRecovery?.classification === "execution_prohibited"
					)
						throw new TRPCError({ code: "CONFLICT", message: "主会话已变化或交接已停止。" });
					await assertTaskCanProceedWithMainSessionHandover(scope, state, card);
					// 原授权按会话及回合冻结，后续确认只能补充尚未授权的另一方，不能重置已执行的停止。
					const previous = record.blockingSessionInterruptionRequests ?? [];
					const interruptions = captureInterruptions(
						[
							state.sessions[record.sourceTaskConversationSessionId],
							state.sessions[record.targetTaskConversationSessionId],
						].filter(
							(summary) =>
								summary && !previous.some((item) => item.taskConversationSessionId === summary.taskId),
						),
						input.confirmedInterruptionFingerprints,
					);
					if (!interruptions.length) return currentHandoverStatus(record, state.sessions);
					const saved = await mutateWorkspaceState(scope.workspacePath, intent, (latest) => {
						const current = findCard(latest.board, input.taskId);
						if (
							current.createdAt !== card.createdAt ||
							resolveMainTaskConversationSessionId(current) !== record.sourceTaskConversationSessionId ||
							current.taskMainSessionHandover?.handoverId !== record.handoverId ||
							current.taskMainSessionHandover.status !== "waiting_for_sessions_to_stop" ||
							current.taskMainSessionHandover.automaticRecovery?.classification === "execution_prohibited"
						)
							throw new TRPCError({ code: "CONFLICT", message: "交接已变化，未中断会话。" });
						assertTaskMainSessionHandoverCardCanExecute(current, getTaskColumnId(latest.board, input.taskId));
						const next: TaskMainSessionHandoverRecord = {
							...current.taskMainSessionHandover,
							busySessionHandoverStrategy: "interrupt_blocking_sessions",
							blockingSessionInterruptionRequests: [...previous, ...interruptions],
							updatedAt: Date.now(),
						};
						return {
							board: replaceCard(latest.board, input.taskId, (entry) => ({
								...entry,
								taskMainSessionHandover: next,
							})),
							value: next,
						};
					});
					return currentHandoverStatus(saved.value, state.sessions);
				})
				.catch((error: unknown) => {
					if (
						error instanceof TaskMainSessionHandoverExecutionProhibitedError ||
						error instanceof TaskExecutionBlockedByPeerInstanceOwnershipTransferError
					)
						throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
					throw error;
				});
			pendingScopes.set(scope.workspaceId, { ...scope });
			void sweep().catch((error) => deps.warn(`强制交接调度失败：${String(error)}`));
			return result;
		},
		retry: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: TaskMainSessionHandoverRetryRequest,
			evidence?: KanbanRequestOriginActorEvidence,
			verifiedLocalBrowser = false,
		) => {
			const intent = evidence
				? await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
						taskMutationIntentKind: "runtime_retry_task_main_session_handover",
						kanbanRequestOriginActorEvidence: evidence,
					})
				: systemIntent();
			await deps.serializer.runTaskCardActionCommandSeriallyForTaskCards(
				scope.workspaceId,
				[input.taskId],
				async () => {
					const state = await loadState(scope);
					const card = findCard(state.board, input.taskId);
					const record = card.taskMainSessionHandover;
					if (!record || record.status !== "failed")
						throw new TRPCError({ code: "CONFLICT", message: "当前没有可重试的失败交接。" });
					if (isInitialPromptHandover(record.destination)) {
						assertInitialPromptOrigin(verifiedLocalBrowser);
						if (!input.expectedHandoverId || record.initialPromptSnapshot?.taskCreatedAt !== card.createdAt)
							throw new TRPCError({ code: "CONFLICT", message: "请重新核对原题交接身份。" });
					}
					if (input.expectedHandoverId && record.handoverId !== input.expectedHandoverId) {
						throw new TRPCError({ code: "CONFLICT", message: "当前交接 ID 已变化，未重试另一笔交接。" });
					}
					if (
						input.forbidInterruptBlockingSessions &&
						record.busySessionHandoverStrategy === "interrupt_blocking_sessions"
					) {
						throw new TRPCError({
							code: "CONFLICT",
							message:
								"该失败交接记录包含强制中断活跃会话策略（interrupt_blocking_sessions），安全护栏禁止自动重试；请在 Web UI 确认或取消后以 wait_until_ready 重新发起。",
						});
					}
					const executionProhibition = await getExecutionProhibitionForRetry(scope, state, card);
					if (executionProhibition !== null)
						throw new TRPCError({ code: "CONFLICT", message: executionProhibition });
					const previous = findTaskMessageInjectionRecord(
						await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath)),
						record.targetTaskConversationSessionId,
						reportDeliveryKey(record),
					);
					if (!isReportDefinitelyUndelivered(record, previous)) {
						throw new TRPCError({
							code: "CONFLICT",
							message: "上次投递可能已经发生，未重复发送。请打开接任会话检查并直接发消息继续。",
						});
					}
					await setRecord(
						scope,
						input.taskId,
						record.handoverId,
						(current) => ({
							...current,
							status:
								resolveMainTaskConversationSessionId(card) === record.sourceTaskConversationSessionId
									? "waiting_for_sessions_to_stop"
									: "report_delivery_pending",
							errorMessage: null,
							automaticRecovery: undefined,
							reportNativeIdentityCaptureBinding: undefined,
							reportAcceptanceProbe: undefined,
							inputAwaitingCorrelatedProcessingHook: undefined,
							reportCorrelatedProcessingAcceptanceEvidence: undefined,
							reportDeliveryStartedAt: null,
							reportDeliveryAttempt: current.reportDeliveryAttempt + 1,
							updatedAt: Date.now(),
						}),
						record.reportDeliveryAttempt,
						undefined,
						record.automaticRecovery?.classification === "execution_prohibited",
						intent,
					);
				},
			);
			pendingScopes.set(scope.workspaceId, { ...scope });
			void sweep().catch((error) => deps.warn(`主会话交接重试失败：${String(error)}`));
			return {
				record:
					findCard((await loadPersistedWorkspaceStateById(scope.workspaceId)).board, input.taskId)
						.taskMainSessionHandover ?? null,
			};
		},
		cancel: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: TaskMainSessionHandoverCancelRequest,
			evidence?: KanbanRequestOriginActorEvidence,
			verifiedLocalBrowser = false,
		) => {
			const intent = evidence
				? await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
						taskMutationIntentKind: "runtime_cancel_task_main_session_handover",
						kanbanRequestOriginActorEvidence: evidence,
					})
				: systemIntent();
			await deps.serializer.runTaskCardActionCommandSeriallyForTaskCards(
				scope.workspaceId,
				[input.taskId],
				async () => {
					const card = findCard((await loadPersistedWorkspaceStateById(scope.workspaceId)).board, input.taskId);
					if (input.finishInitialPromptWait) {
						assertInitialPromptOrigin(verifiedLocalBrowser);
						const current = card.taskMainSessionHandover;
						if (!current || current.handoverId !== input.expectedHandoverId)
							throw new TRPCError({ code: "CONFLICT", message: "原题交接已变化，请刷新后核对。" });
						await setRecord(
							scope,
							input.taskId,
							current.handoverId,
							(record, latest, board) => {
								assertTaskMainSessionHandoverCardCanExecute(latest, getTaskColumnId(board, latest.id));
								if (
									record.status !== "awaiting_user_message" ||
									!isInitialPromptHandover(record.destination) ||
									record.initialPromptSnapshot?.taskCreatedAt !== latest.createdAt ||
									resolveMainTaskConversationSessionId(latest) !== record.targetTaskConversationSessionId
								)
									throw new TRPCError({ code: "CONFLICT", message: "交接已停止或发生变化。" });
								return { ...record, status: "completed", updatedAt: Date.now() };
							},
							current.reportDeliveryAttempt,
							undefined,
							false,
							intent,
						);
						return;
					}
					if (input.expectedHandoverId && card.taskMainSessionHandover?.handoverId !== input.expectedHandoverId) {
						throw new TRPCError({ code: "CONFLICT", message: "当前交接 ID 已变化，未取消另一笔交接。" });
					}
					if (
						card.taskMainSessionHandover &&
						(card.taskMainSessionHandover.status === "waiting_for_sessions_to_stop" ||
							(card.taskMainSessionHandover.status === "failed" &&
								resolveMainTaskConversationSessionId(card) ===
									card.taskMainSessionHandover.sourceTaskConversationSessionId))
					)
						await setRecord(
							scope,
							input.taskId,
							card.taskMainSessionHandover.handoverId,
							(record, latest) => {
								const previous = record.previousInitialPromptWait;
								if (
									previous &&
									previous.targetTaskConversationSessionId === resolveMainTaskConversationSessionId(latest) &&
									previous.initialPromptSnapshot?.taskCreatedAt === latest.createdAt
								)
									return previous;
								return {
									...record,
									status: "cancelled",
									automaticRecovery: undefined,
									errorMessage: null,
									updatedAt: Date.now(),
								};
							},
							undefined,
							undefined,
							false,
							intent,
						);
				},
			);
			return {
				record:
					findCard((await loadPersistedWorkspaceStateById(scope.workspaceId)).board, input.taskId)
						.taskMainSessionHandover ?? null,
			};
		},
		sweep,
		start: () => {
			if (timer) return;
			closed = false;
			timer = setInterval(() => {
				void sweep().catch((error) => deps.warn(`主会话交接调度失败：${String(error)}`));
			}, 1000);
			timer.unref();
			recovering = (async () => {
				for (const entry of await listWorkspaceIndexEntries()) {
					if (closed) return;
					const state = await loadPersistedWorkspaceStateById(entry.workspaceId);
					if (
						state.board.columns.some((column) =>
							column.cards.some((card) => isHandoverPendingProgress(card.taskMainSessionHandover)),
						)
					) {
						pendingScopes.set(entry.workspaceId, {
							workspaceId: entry.workspaceId,
							workspacePath: entry.repoPath,
						});
					}
				}
				if (!closed) await sweep();
			})().catch((error) => deps.warn(`主会话交接恢复失败：${String(error)}`));
		},
		close: async () => {
			closed = true;
			if (timer) clearInterval(timer);
			timer = null;
			await recovering;
			await sweeping;
		},
	};
}

export type TaskMainSessionHandoverCoordinator = ReturnType<typeof createTaskMainSessionHandoverCoordinator>;
