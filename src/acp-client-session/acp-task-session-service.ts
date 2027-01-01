// 任务级门面：runtime-api 唯一的 ACP 入口。编排「连接运行时 + 会话账本 + SessionUpdate 适配器」
// 三者。
import { randomUUID } from "node:crypto";
import { readBoundClaudeSessionForRecovery } from "../agent-conversation/claude-native-conversation-connection-runtime";
import { CodexNativeInteractionError } from "../agent-conversation/codex-native-chat-decisions";
import { readBoundCodexThreadForRecovery } from "../agent-conversation/codex-native-chat-owner";
import {
	readCodexQuestionHistory,
	saveCodexQuestionHistory,
} from "../agent-conversation/codex-native-question-history";
import type {
	StructuredAgentConversationTaskConnection as AcpTaskConnection,
	StructuredAgentConversationBackendDefinition,
	StructuredAgentConversationConnectionRuntime,
} from "../agent-conversation/structured-agent-conversation-connection-runtime";
import { createWorkspaceConversationRuntime } from "../agent-conversation/workspace-conversation-runtime";
import { submittedPromptSha256 } from "../agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import { isLocalNativeChatSession } from "../core/agent-catalog";
import { resolveCurrentAgentProcessUserTurnIdleRetentionStarted } from "../core/agent-conversation-activity-observation";
import {
	describeRefusedAmbiguousExecutionWorkingDirectoryResumeAddressing,
	resolveAgentConversationSessionResumeAddressing,
	type TaskConversationSessionSharingExecutionWorkingDirectory,
} from "../core/agent-conversation-session-resume-addressing";
import { getNativeChatTransport } from "../core/agent-session-transport-selection";
import type { SessionSystemPromptSnapshot } from "../core/agent-system-prompt-contract";
import {
	preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot,
	projectLegacyWorkPhaseGoalIntoExistingProgress,
} from "../core/agent-work-progress";
import type {
	MessageProvenance,
	NativeInputAcceptance,
	RuntimeAgentCurrentWorkPhaseGoal,
	RuntimeAgentId,
	RuntimeAgentNativeConversationSessionIdentity,
	RuntimeAgentSessionReclamationOutcome,
	RuntimeAgentWorkProgressEntry,
	RuntimeNativeChatModeRequest,
	RuntimePriorAgentConversationResumption,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskConversationMode,
	RuntimeTaskConversationSessionMetadata,
	RuntimeTaskImage,
	RuntimeTaskSessionSummary,
	RuntimeTaskTurnCheckpoint,
} from "../core/api-contract";
import { assertNotHomeAgentSession } from "../core/home-agent-session";
import {
	createPriorAgentConversationResumption,
	isPriorAgentConversationResumptionRequested,
	type ReclaimedTaskSessionDeliveryWakeCause,
} from "../core/prior-agent-conversation-resumption";
import {
	buildTaskInterruptionEvidence,
	currentTaskInterruptionEvidence,
	deriveAgentResponseGenerationStopSignalConfidence,
	isParkedAwaitingDispatchedBackgroundWork,
	isReclamationDeadlineStillCurrentForSession,
	resolveSessionFacets,
} from "../core/session-activity";
import { nativeChatLoginWarning, taskInterruptionLabels } from "../core/task-interruption";
import { classifyTaskInterruptionError } from "../core/task-interruption-message";
import {
	TaskExecutionBlockedByPeerInstanceOwnershipTransferError,
	type TaskPeerInstanceOwnershipTransferExecutionBlock,
} from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { redactSecretShapedSubstringsInCommandLineText } from "../diagnostics/process-command-line-text-truncation-and-secret-redaction";
import { appendDiagnosticEventToRotatingJsonlJournal } from "../diagnostics/rotating-jsonl-diagnostic-event-journal";
import { logTuiFreezeWarning } from "../diagnostics/tui-freeze-logger";
import {
	findInheritedSessionSystemPrompt,
	prepareSessionSystemPrompt,
	renderSessionGeneratedSystemPromptGuidance,
	renderSystemPromptTemplate,
	type SystemPromptContext,
	systemPromptHandedToHarness,
} from "../prompts/agent-system-prompt-assembly";
import { applyClaudeOrOmpSystemPromptOptions } from "../prompts/agent-system-prompt-launch";
import {
	combineAppendSystemPrompts,
	renderTaskCollaborationSessionResponsibilityGuidance,
	resolveTaskSessionAppendSystemPrompt,
} from "../prompts/append-system-prompt";
import { resolveSessionSystemPromptContext } from "../prompts/session-system-prompt-context";
import { isAgentSessionRetentionDeadlineBearing } from "../server/agent-session-response-generation-stop-observer";
import type { PersistedAgentSessionReclamationDeadlineRecord } from "../state/agent-session-reclamation-deadline-store";
import {
	beginManagedTaskPromptDelivery,
	settleManagedTaskPromptDeliveryWithoutBlocking,
} from "../state/managed-task-prompt-delivery-coordinator";
import { persistHandedToHarnessSystemPromptSnapshot } from "../state/workspace-state";
import { buildKanbanTaskAgentSessionWorkUnitIdentityEnvironment } from "../terminal/kanban-task-agent-session-work-unit-identity-environment";
import { PreLaunchGateRejectedError } from "../terminal/pty-agent-process-confirmed-not-spawned-error";
import { recordTaskInterruptionFailureMessage } from "../terminal/task-interruption-journal";
import { sanitizeTaskInterruptionMessage } from "../terminal/task-interruption-message";
import { ensureTaskScratchDirectory } from "../workspace/task-scratch-directory";
import type { AcpTaskConnectionStartInput } from "./acp-client-connection-runtime";
import {
	AcpClientConnectionRuntime,
	type AcpConnectionClosedDetail,
	type AcpConnectionRuntimeHandlers,
} from "./acp-client-connection-runtime";
import { AcpPendingUserDecisionBroker, type AcpUserDecisionResolution } from "./acp-pending-user-decision-broker";
import type {
	AcpContentBlock,
	AcpCreateElicitationRequest,
	AcpCreateElicitationResponse,
	AcpRequestPermissionRequest,
	AcpRequestPermissionResponse,
	AcpSessionNotification,
} from "./acp-protocol-boundary";
import {
	type AcpTaskMessage,
	type AcpTaskSessionEntry,
	appendAcpMessage,
	clearAcpStreamingGrouping,
	cloneAcpSummary,
	createAcpMessage,
	deriveAcpFacetPatch,
	finishAcpStreamedReasoningMessages,
	now,
	replaceAcpMessage,
	updateAcpSummary,
} from "./acp-session-state";
import {
	type AcpSessionUpdateContext,
	applyAcpConnectionClosed,
	applyAcpPromptTurnCompletion,
	applyAcpSessionUpdate,
} from "./acp-session-update-adapter";
import {
	ACP_SUMMARY_PATCH_CLEARING_PARK_AWAITING_DISPATCHED_BACKGROUND_WORK,
	type AcpTaskSessionParkAwaitingDispatchedBackgroundWorkResult,
	describeAcpTaskSessionAwaitingDispatchedBackgroundWork,
	parkAcpTaskSessionEntryAwaitingDispatchedBackgroundWork,
	unparkAcpTaskSessionEntry,
} from "./acp-task-session-park-awaiting-dispatched-background-work";
import { AcpTaskSessionRegistry } from "./acp-task-session-registry";
import { readBoundAntigravityThreadForRecovery } from "./antigravity-acp-session";

export interface StartAcpTaskSessionRequest {
	transportSwitchSource?: AcpTaskConnectionStartInput["transportSwitchSource"];
	taskCreatedAt?: number;
	modelId?: string;
	taskId: string;
	workspaceTaskId?: string;
	taskConversationSessionMetadata?: RuntimeTaskConversationSessionMetadata;
	agentId: RuntimeAgentId;
	cwd: string;
	prompt: string;
	taskTitle?: string;
	images?: RuntimeTaskImage[];
	permissionMode: RuntimeTaskAgentPermissionMode;
	startInPlanMode?: boolean;
	// 卡片声明的会话模式快照（蓝图 §A.1）：每次建会话时盖章进 summary.taskConversationMode；
	// 缺省不写字段 = operational。
	taskConversationMode?: RuntimeTaskConversationMode;
	// 「续跑既有对话、不重投 prompt」。通道切换后重开会话走它：用户已在对话中途，重投一次原始
	// prompt 等于凭空多一轮。置位时 prompt / images 一律被忽略（不落乐观 user 消息、不发 session/prompt），
	// 会话内容改由 session/load 的历史重播补齐。
	// **同时不重放 startInPlanMode**：omp 的 loadSession 会返回该会话当前的 modes，
	// 重新按 plan 起步会把用户在对话中途已经切走的模式按回去。
	// 成因只在 runtime-api 层决定附带效果；本服务只看字段是否存在。
	priorAgentConversationResumption?: RuntimePriorAgentConversationResumption;
	taskConversationSessionContextForkSourceNativeSessionId?: string;
	revalidateTaskConversationSessionMainContextForkSource?: () => Promise<void>;
	revalidateExistingMainSessionHandoverTargetBeforeLaunch?: () => Promise<void>;
	beforeAgentProcessLaunch?: (
		launchingSummary: RuntimeTaskSessionSummary,
		launchContext?: { startupPromptTextAsHandedToAgent?: string },
	) => Promise<void>;
	observedAgentNativeConversationSessionIdentity?: RuntimeAgentNativeConversationSessionIdentity | null;
	persistedTaskSessionSummaryForProgressRestoration?: RuntimeTaskSessionSummary | null;
	taskConversationSessionsSharingExecutionWorkingDirectory?: TaskConversationSessionSharingExecutionWorkingDirectory[];
}

// 等待用户决策的双向通道由外部注入（见 S5 的 broker）。默认实现保守拒绝，
// 这样即便接线漏了也不会变成「静默自动批准」。
export interface AcpUserDecisionBroker {
	requestToolPermission(taskId: string, request: AcpRequestPermissionRequest): Promise<AcpRequestPermissionResponse>;
	requestElicitation(taskId: string, request: AcpCreateElicitationRequest): Promise<AcpCreateElicitationResponse>;
	cancelPendingDecisions(taskId: string, options?: { preserveReceipts: boolean }): number;
}

const DENY_ALL_USER_DECISION_BROKER: AcpUserDecisionBroker = {
	async requestToolPermission() {
		return { outcome: { outcome: "cancelled" } };
	},
	async requestElicitation() {
		return { action: "cancel" };
	},
	cancelPendingDecisions() {
		return 0;
	},
};

const ACP_PROMPT_ACCEPTANCE_CONFIRMATION_TIMEOUT_MS = 15_000;

const ACP_USER_ACTIVITY_IDLE_RETENTION_REANCHOR_THROTTLE_MS = 60_000;
type AcceptanceListener = (accepted: boolean, nativeInput?: NativeInputAcceptance) => void;

type PromptDelivery = {
	displayText?: string;
	humanQueuedAt?: number;
	programmatic: boolean;
	approvedPlanVersion?: string;
	provenance?: MessageProvenance;
	onStartupWireSha256?: (digest: string) => void;
};
interface AcpPromptTurnAwaitingProtocolEvidence {
	connection: AcpTaskConnection;
	entry: AcpTaskSessionEntry;
	runtimeSessionIncarnationId: string;
	eventId: string;
	attemptedAtMs: number;
	originalSubmittedPromptText: string;
	displayText?: string;
	owningCommandExecutionId?: string;
	protocolRequestStarted: boolean;
	accepted: boolean;
	cancellationRequested: boolean;
	confirmationTimeout: ReturnType<typeof setTimeout> | null;
	onPromptAcceptanceSettledCallbacks: AcceptanceListener[];
	startupGuidanceSnapshot?: SessionSystemPromptSnapshot;
	acceptanceOutcomeReported: boolean;
}

export class AcpTaskSessionService {
	private readonly connectionsWithStartupGuidanceAlreadyAccepted = new WeakSet<AcpTaskConnection>();
	private readonly pendingStartupGuidanceByConnection = new WeakMap<
		AcpTaskConnection,
		{
			context: SystemPromptContext;
			commitRelations: (() => void) | null | undefined;
		}
	>();
	private readonly inFlightPromptCancellationNotificationCountByConnection = new WeakMap<AcpTaskConnection, number>();
	private readonly promptTurnAwaitingProtocolEvidenceByTaskId = new Map<
		string,
		AcpPromptTurnAwaitingProtocolEvidence
	>();
	private userPromptSubmittedListener: ((taskId: string, text: string) => void) | null = null;
	setUserPromptSubmittedListener(listener: (taskId: string, text: string) => void): void {
		this.userPromptSubmittedListener = listener;
	}
	// 跨实例认领的执行围栏（同步读）：与终端会话 manager 同一份登记，由 runtime server 注入；缺省不围栏。
	private readTaskExecutionFence: (workspaceTaskId: string) => TaskPeerInstanceOwnershipTransferExecutionBlock | null =
		() => null;
	setTaskExecutionFenceReader(
		reader: (workspaceTaskId: string) => TaskPeerInstanceOwnershipTransferExecutionBlock | null,
	): void {
		this.readTaskExecutionFence = reader;
	}
	private assertTaskSessionAdmittedUnderExecutionFence(taskId: string, workspaceTaskId?: string | null): void {
		assertNotHomeAgentSession(taskId, workspaceTaskId);
		const fence = this.readTaskExecutionFence(
			workspaceTaskId ??
				this.registry.getEntry(taskId)?.summary.taskConversationSessionMetadata?.workspaceTaskId ??
				taskId,
		);
		if (fence) throw new TaskExecutionBlockedByPeerInstanceOwnershipTransferError(fence);
	}
	private readonly registry = new AcpTaskSessionRegistry();
	private readonly lastUserPresenceAtByTaskId = new Map<string, number>();
	private readonly connectionRuntime: StructuredAgentConversationConnectionRuntime;
	// 决策以聊天消息承载：presentDecision 落一条带 meta.userDecision 的消息，
	// settleDecision 回写同一条，使前端把按钮换成「已选 X」。
	private readonly planPreviews = new WeakMap<AcpTaskSessionEntry, string>();
	private readonly pendingUserDecisionBroker = new AcpPendingUserDecisionBroker({
		presentDecision: ({ taskId, decision, promptMarkdown }) => {
			const entry = this.registry.getEntry(taskId);
			if (!entry) {
				return;
			}
			const previousId = decision.nativePlan?.approved
				? [...entry.messages]
						.reverse()
						.find((m) => m.meta?.userDecision?.nativePlan?.version === decision.nativePlan?.version)?.id
				: decision.nativePlan
					? this.planPreviews.get(entry)
					: undefined;
			const updated = previousId
				? replaceAcpMessage(entry, previousId, (m) => ({
						...m,
						role: "status",
						content: promptMarkdown,
						meta: { source: "acp", messageKind: "acp_elicitation_request", userDecision: decision },
					}))
				: null;
			const message =
				updated ??
				appendAcpMessage(
					entry,
					createAcpMessage(taskId, "status", promptMarkdown, {
						messageKind:
							decision.kind === "tool_permission" ? "acp_permission_request" : "acp_elicitation_request",
						source: "acp",
						userDecision: decision,
					}),
				);
			this.decisionMessageIdByDecisionId.set(decision.decisionId, message.id);
			this.emitMessage(taskId, message);
			if (decision.questions) this.saveNativeQuestions(entry);
			// 只有已核实的正式计划阻塞队列，普通 Plan 回复保持 review。
			const local = this.pendingUserDecisionBroker.isLocal(decision.decisionId);

			// agent 停下来等人了：把卡片翻成「等你处理」，人轴按决策类型区分
			// （plan 审批 → plan_review，工具授权 → permission）。
			this.emitSummary(
				updateAcpSummary(entry, {
					...deriveAcpFacetPatch(
						"awaiting_review",
						"hook",
						{ pid: entry.summary.pid, agentId: entry.summary.agentId ?? "omp" },
						decision.nativePlan
							? "plan_review"
							: decision.questions
								? "question"
								: local
									? "needs_input"
									: decision.kind === "elicitation_form"
										? "plan_review"
										: "permission",
					),
					nativePlanDecisionId: decision.nativePlan ? decision.decisionId : null,
					...(decision.nativePlan?.approved ? { agentConversationPromptSubmissionAcceptance: null } : {}),
					reviewReason: "hook",
				}),
			);
		},
		settleDecision: (taskId, decisionId, resolution) => {
			const entry = this.registry.getEntry(taskId);
			const messageId = this.decisionMessageIdByDecisionId.get(decisionId);
			this.decisionMessageIdByDecisionId.delete(decisionId);
			if (!entry || !messageId) {
				return;
			}
			if (entry.summary.nativePlanDecisionId === decisionId)
				this.emitSummary(updateAcpSummary(entry, { nativePlanDecisionId: null }));
			const updated = replaceAcpMessage(entry, messageId, (message) => ({
				...message,
				meta: {
					...(message.meta ?? {}),
					userDecision: message.meta?.userDecision
						? {
								...message.meta.userDecision,
								resolvedOutcome: resolution.outcome,
								...(message.meta.userDecision.questions ? { resolvedAt: now() } : {}),
								resolvedOptionId: resolution.optionId,
								...(resolution.answers ? { resolvedAnswers: resolution.answers } : {}),
							}
						: null,
				},
			}));
			if (updated) {
				this.emitMessage(taskId, updated);
				if (updated.meta?.userDecision?.questions) this.saveNativeQuestions(entry);
			}
		},
	});
	private readonly decisionMessageIdByDecisionId = new Map<string, string>();
	// 最近一次启动该任务 ACP 会话时用的完整参数。会话被回收后要重新拉起连接，必须复用同一套
	// （cwd / 权限档 / plan 起步），否则等于拿默认档悄悄换了一个语义不同的会话跑下去。
	// 与终端侧的 entry.restartRequest 对位：纯内存，Kanban 进程重启后不复存在（届时如实报「起不来」）。
	private readonly latestStartRequestByTaskId = new Map<string, StartAcpTaskSessionRequest>();
	// 追踪带有 beforeAgentProcessLaunch 门禁、尚未跨过门禁的启动代次，供并发 stopTaskSession 取消识别。
	private readonly activePreLaunchTokenByTaskId = new Map<string, string>();
	private userDecisionBroker: AcpUserDecisionBroker = DENY_ALL_USER_DECISION_BROKER;

	private saveNativeQuestions(entry: AcpTaskSessionEntry) {
		const { taskId, sessionTransport, agentNativeConversationSessionIdentity: identity } = entry.summary;
		const workspaceId = this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment?.workspaceId;
		const createdAt = this.latestStartRequestByTaskId.get(taskId)?.taskCreatedAt;
		if (
			workspaceId &&
			createdAt != null &&
			sessionTransport === "codex_app_server_subprocess" &&
			identity?.sourceAgentId === "codex"
		) {
			entry.questionWrite = saveCodexQuestionHistory(
				workspaceId,
				taskId,
				createdAt,
				identity.nativeSessionId,
				entry.messages,
			);
		}
	}

	// 三个原生适配器各自确认接受。Codex 必须等 turn/start 返回且线程回执落盘。
	// 比较宿主中的 Codex ACP 桥与 OMP 仍通过协议事件确认。
	private requiresExplicitPromptReceipt(agentId: RuntimeAgentId | null | undefined) {
		return (
			agentId === "claude" ||
			agentId === "antigravity" ||
			(agentId === "codex" && this.structuredConversationBackend?.sessionTransport !== "acp_stdio_subprocess")
		);
	}

	constructor(
		// 所在 workspace 的身份，用于给 omp 进程注入工作单元身份变量（dd2db 1a）；缺省时不注入（单测）。
		private readonly kanbanWorkspaceIdentityForTaskAgentSessionEnvironment: {
			workspaceId: string;
			workspaceRepositoryPath: string;
		} | null = null,
		private readonly structuredConversationBackend?: StructuredAgentConversationBackendDefinition,
	) {
		this.userDecisionBroker = this.pendingUserDecisionBroker;
		const handlers = {
			onSessionUpdate: (taskId, notification) => {
				const context = this.buildUpdateContext(taskId);
				if (!context) {
					return;
				}
				if (
					!this.requiresExplicitPromptReceipt(context.entry.summary.agentId) &&
					!context.isReplayingPersistedConversationHistory &&
					isAcpProtocolUpdateEvidenceOfPromptProcessing(notification, context.entry)
				) {
					if (notification.sessionId === this.connectionRuntime.getConnection(taskId)?.sessionId)
						this.confirmPromptAcceptedFromProtocolEvidence(taskId);
				}
				if (
					(context.entry.projection || this.requiresExplicitPromptReceipt(context.entry.summary.agentId)) &&
					this.promptTurnAwaitingProtocolEvidenceByTaskId.get(taskId)?.cancellationRequested
				)
					return;
				applyAcpSessionUpdate(context, notification);
			},
			onNativeQuestionReplay: (taskId, message) => {
				const entry = this.registry.getEntry(taskId);
				if (entry?.projection && message.meta?.userDecision?.resolvedOutcome)
					this.emitMessage(taskId, appendAcpMessage(entry, message));
			},
			onNativeDecision: (taskId, request) => this.pendingUserDecisionBroker.requestNative(taskId, request),
			onNativePlanPreview: (taskId, itemId, text, final) => {
				const context = this.buildUpdateContext(taskId);
				const turn = this.promptTurnAwaitingProtocolEvidenceByTaskId.get(taskId);
				if (!context?.entry.projection || !turn || turn.cancellationRequested) return;
				const { entry } = context;
				const messageId = `plan:${itemId}`;
				const old = entry.assistantMessageIdByAcpMessageId.get(messageId);
				if (final && old) {
					const updated = replaceAcpMessage(entry, old, (m) => ({ ...m, content: text }));
					if (updated) this.emitMessage(taskId, updated);
				} else {
					applyAcpSessionUpdate(context, {
						sessionId: turn.connection.sessionId,
						update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } },
					});
				}
				const id = entry.assistantMessageIdByAcpMessageId.get(messageId);
				if (id) this.planPreviews.set(entry, id);
			},
			onNativeMode: (taskId, mode) => {
				const entry = this.registry.getEntry(taskId);
				if (entry?.projection)
					this.emitSummary(updateAcpSummary(entry, { mode: mode === "plan" ? "plan" : "act" }));
			},
			onNativeReceipt: (taskId, eventId, sessionId) => {
				const entry = this.registry.getEntry(taskId);
				const acceptance = entry?.summary.agentConversationPromptSubmissionAcceptance;
				if (
					!entry ||
					!acceptance ||
					acceptance.status === "accepted" ||
					acceptance.eventId !== eventId ||
					acceptance.nativeSessionId !== sessionId
				)
					return;
				this.emitSummary(
					updateAcpSummary(entry, {
						agentConversationPromptSubmissionAcceptance: {
							...acceptance,
							status: "accepted",
							confirmedAtMs: now(),
							acceptedByHistoricalReconciliation: true,
						},
					}),
				);
			},
			onNativeReceiptAbandoned: (taskId, eventId, sessionId) => {
				const entry = this.registry.getEntry(taskId);
				const acceptance = entry?.summary.agentConversationPromptSubmissionAcceptance;
				if (
					entry &&
					acceptance?.eventId === eventId &&
					acceptance.nativeSessionId === sessionId &&
					acceptance.status !== "accepted"
				)
					this.emitSummary(updateAcpSummary(entry, { agentConversationPromptSubmissionAcceptance: null }));
			},
			onNativeRequestExpired: (taskId, id) => this.pendingUserDecisionBroker.expireNative(taskId, id),
			onPermissionRequest: async (taskId, request) => {
				if (
					!this.requiresExplicitPromptReceipt(this.connectionRuntime.getConnection(taskId)?.agentId) &&
					!this.connectionRuntime.isReplayingPersistedConversationHistory(taskId)
				)
					this.confirmPromptAcceptedFromProtocolEvidence(taskId);
				return await this.userDecisionBroker.requestToolPermission(taskId, request);
			},
			onElicitationRequest: async (taskId, request) => {
				if (
					!this.requiresExplicitPromptReceipt(this.connectionRuntime.getConnection(taskId)?.agentId) &&
					!this.connectionRuntime.isReplayingPersistedConversationHistory(taskId)
				)
					this.confirmPromptAcceptedFromProtocolEvidence(taskId);
				return await this.userDecisionBroker.requestElicitation(taskId, request);
			},
			onConnectionClosed: (taskId, detail) => {
				this.finishTrackingPromptTurn(taskId);
				this.userDecisionBroker.cancelPendingDecisions(taskId);
				if (detail.closeIntent === "disposed_by_kanban") {
					// stop / clear / 关服拆掉的连接：终态（interrupted，或 clear 后的全新空会话）已由
					// 发起方写定。这里再写一次会把 Stop 改写成「回合正常收束」，或把消息与 summary
					// 复活到刚重建的空会话上。
					return;
				}
				const context = this.buildUpdateContext(taskId);
				if (!context) {
					return;
				}
				const stderr = sanitizeTaskInterruptionMessage(detail.stderrDiagnostics, "stderr");
				this.recordAbnormalSelfExitDiagnosticEvidence(taskId, context, detail, stderr);
				this.registry.emitSummary(
					applyAcpConnectionClosed(context, {
						exitCode: detail.exitCode,
						errorMessage: buildAgentTerminationDiagnostic(detail, stderr ?? ""),
					}),
				);
			},
		} satisfies AcpConnectionRuntimeHandlers;
		this.connectionRuntime = structuredConversationBackend
			? structuredConversationBackend.createConnectionRuntime(handlers)
			: kanbanWorkspaceIdentityForTaskAgentSessionEnvironment
				? createWorkspaceConversationRuntime(
						handlers,
						kanbanWorkspaceIdentityForTaskAgentSessionEnvironment.workspaceId,
					)
				: new AcpClientConnectionRuntime(handlers);
	}

	// 测试可以换掉决策通道；生产路径用内建的 pendingUserDecisionBroker。
	setUserDecisionBroker(broker: AcpUserDecisionBroker): void {
		this.userDecisionBroker = broker;
	}

	// 用户在会话面板上点了某个决策按钮。返回 false 表示该决策已不在等待中（重复点击或已取消）。
	private readonly modeChanges = new Set<string>();

	async setNativeChatMode(input: RuntimeNativeChatModeRequest) {
		const { taskId, mode } = input;
		const entry = this.registry.getEntry(taskId);
		const connection = this.connectionRuntime.getConnection(taskId);
		if (
			!entry ||
			!connection ||
			!isLocalNativeChatSession(entry.summary) ||
			(connection.agentId !== "codex" && connection.agentId !== "antigravity")
		)
			throw new Error("当前会话不支持在输入区切换模式。");
		const check = () => {
			this.assertTaskSessionAdmittedUnderExecutionFence(taskId);
			const summary = entry.summary;
			const facets = resolveSessionFacets(summary);
			if (
				this.registry.getEntry(taskId) !== entry ||
				this.connectionRuntime.getConnection(taskId) !== connection ||
				connection.sessionId !== input.nativeSessionId ||
				summary.agentNativeConversationSessionIdentity?.nativeSessionId !== input.nativeSessionId ||
				summary.runtimeSessionIncarnationId !== input.runtimeSessionIncarnationId ||
				summary.mode !== input.currentMode ||
				facets.liveness !== "live" ||
				facets.turnOwner !== "user" ||
				(facets.userTurnKind !== "review" &&
					facets.userTurnKind !== "interrupted" &&
					facets.userTurnKind !== "error") ||
				this.pendingUserDecisionBroker.hasPending(taskId) ||
				this.promptTurnAwaitingProtocolEvidenceByTaskId.has(taskId) ||
				this.inFlightPromptCancellationNotificationCountByConnection.has(connection) ||
				isParkedAwaitingDispatchedBackgroundWork(summary)
			)
				throw new Error("会话已变化或尚未空闲，请先核对状态及待办。");
		};
		check();
		if (this.modeChanges.has(taskId)) throw new Error("正在切换模式。");
		this.modeChanges.add(taskId);
		try {
			await connection.assertCanSubmit?.();
			check();
			await connection.setSessionMode(mode === "plan" ? "plan" : "default");
			this.assertTaskSessionAdmittedUnderExecutionFence(taskId);
			if (this.connectionRuntime.getConnection(taskId) !== connection || entry.summary.mode !== mode)
				throw new Error("模式待核实，请重新检查会话。");
			return cloneAcpSummary(entry.summary);
		} finally {
			this.modeChanges.delete(taskId);
		}
	}

	private async executeApprovedPlan(
		taskId: string,
		decisionId: string,
		version: string,
		resolution: AcpUserDecisionResolution,
	) {
		const entry = this.registry.getEntry(taskId);
		const connection = this.connectionRuntime.getConnection(taskId);
		const workspaceId = this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment?.workspaceId;
		if (!entry || !connection || !workspaceId) throw new Error("无法确认原对话归属。");
		const check = () => {
			this.assertTaskSessionAdmittedUnderExecutionFence(taskId);
			if (
				this.connectionRuntime.getConnection(taskId) !== connection ||
				entry.summary.nativePlanDecisionId !== decisionId ||
				entry.summary.mode !== "act" ||
				this.getTaskSessionInputSubmissionReadiness(taskId).isBusy ||
				resolveSessionFacets(entry.summary).liveness !== "live"
			)
				throw new Error("原会话已变化。");
		};
		// 一个决定只对应一次尝试。只有原生明确拒收或尚未写出才会为同一版签发新的重试决定。
		const eventId = `plan-execution-${decisionId}`;
		const text = "请执行刚刚批准的这份计划。";
		const provenance: MessageProvenance = {
			author: "programmatic",
			initiator: "human",
			method: "immediate",
			purpose: "system_continuation",
			evidence: "runtime",
		};
		check();
		const { handle, newlyRegistered } = await beginManagedTaskPromptDelivery({
			workspaceId,
			taskId,
			workspaceTaskId: entry.summary.taskConversationSessionMetadata?.workspaceTaskId,
			text,
			summary: entry.summary,
			origin: { messageType: "system_continuation", sourceLabel: "批准并执行" },
			deliveryRequestId: eventId,
			provenance,
		});
		if (!newlyRegistered) throw new Error("投递已登记，请核对执行记录。");
		let settle!: (ok: boolean) => void;
		const receipt = new Promise<boolean>((resolve) => {
			settle = resolve;
		});
		try {
			await connection.assertCanSubmit?.(version);
			check();
			if (!this.pendingUserDecisionBroker.resolvePendingDecision(taskId, decisionId, resolution))
				throw new Error("审批已失效。");
			// 保持 plan_review 直至原生接受，避免先让出队列。系统动作不写作用户键入。
			void this.runPromptTurn(
				taskId,
				connection,
				buildAcpPromptBlocks(text),
				text,
				(accepted, nativeInputAcceptance) => {
					settle(accepted);
					settleManagedTaskPromptDeliveryWithoutBlocking(
						handle,
						accepted
							? {
									status: "delivered_and_submit_confirmed",
									reason: null,
									...(nativeInputAcceptance ? { nativeInputAcceptance } : {}),
								}
							: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
					);
				},
				eventId,
				undefined,
				{
					programmatic: true,
					approvedPlanVersion: version,
					provenance,
					onStartupWireSha256: handle.onStartupWireSha256,
				},
			);
			return receipt;
		} catch (error) {
			settleManagedTaskPromptDeliveryWithoutBlocking(handle, {
				status: "delivery_failed",
				reason: "cancelled_before_delivery",
			});
			throw error;
		}
	}

	async answerUserDecision(taskId: string, decisionId: string, resolution: AcpUserDecisionResolution) {
		const plan = this.pendingUserDecisionBroker.plan(taskId, decisionId);
		if (
			plan &&
			(this.registry.getEntry(taskId)?.summary.nativePlanDecisionId !== decisionId || this.modeChanges.has(taskId))
		)
			return false;
		this.assertTaskSessionAdmittedUnderExecutionFence(taskId);
		if (!(await this.pendingUserDecisionBroker.claimNative(taskId, decisionId, resolution))) return false;
		try {
			this.assertTaskSessionAdmittedUnderExecutionFence(taskId);
			if (plan && resolution.optionId === "act") {
				try {
					const accepted = await this.executeApprovedPlan(taskId, decisionId, plan.version, resolution);
					if (!accepted) throw new Error("计划执行未确认");
					return true;
				} catch {
					if (!this.pendingUserDecisionBroker.plan(taskId, decisionId)) {
						throw new Error(
							this.connectionRuntime.getConnection(taskId)?.hasPendingPlanExecution?.()
								? "已切换，未开始执行。请核对计划后重试。"
								: "已批准，执行结果待核实。请检查原生记录，不要重复提交。",
						);
					}
					this.pendingUserDecisionBroker.resolvePendingDecision(taskId, decisionId, {
						outcome: "cancelled",
						optionId: null,
					});
					await Promise.resolve();
					this.connectionRuntime.getConnection(taskId)?.notifyReadyForInput?.();
					throw new Error("已切换，未开始执行。请检查当前计划后重试。");
				}
			}
			const written = this.pendingUserDecisionBroker.submitClaimedReply(taskId, decisionId, resolution);
			if (written && !(await written))
				throw new CodexNativeInteractionError("原生交互答复写入未确认，请核验后恢复。");
			const resolved = this.resolveUserDecision(taskId, decisionId, resolution);
			if (resolved && resolution.answers) await this.registry.getEntry(taskId)?.questionWrite;
			return resolved;
		} catch (error) {
			// 已认领但执行资格或写出结果无法核验。结束待答，不能显示为已回答。
			if (this.registry.getEntry(taskId)?.projection && !this.pendingUserDecisionBroker.isLocal(decisionId))
				this.pendingUserDecisionBroker.resolvePendingDecision(taskId, decisionId, {
					outcome: "cancelled",
					optionId: null,
				});
			throw error;
		} finally {
			this.pendingUserDecisionBroker.releaseClaim(decisionId);
		}
	}
	resolveUserDecision(taskId: string, decisionId: string, resolution: AcpUserDecisionResolution): boolean {
		const local = this.pendingUserDecisionBroker.isLocal(decisionId);
		const resolved = this.pendingUserDecisionBroker.resolvePendingDecision(taskId, decisionId, resolution);
		if (!resolved) {
			return false;
		}
		const entry = this.registry.getEntry(taskId);
		const connection = this.connectionRuntime.getConnection(taskId);
		if (local && entry && connection && !this.pendingUserDecisionBroker.hasPending(taskId)) {
			this.emitSummary(
				updateAcpSummary(entry, {
					...deriveAcpFacetPatch("awaiting_review", "hook", { pid: connection.pid, agentId: connection.agentId }),
					reviewReason: "hook",
				}),
			);
		} else if (entry && connection && !this.pendingUserDecisionBroker.hasPending(taskId)) {
			// 决策已回给 agent，回合重新归 agent。
			this.emitSummary(
				updateAcpSummary(entry, {
					...deriveAcpFacetPatch("running", null, { pid: connection.pid, agentId: connection.agentId }),
					reviewReason: null,
				}),
			);
		}
		return true;
	}

	getSummary(taskId: string): RuntimeTaskSessionSummary | null {
		return this.registry.getSummary(taskId);
	}

	getChatProjection(taskId: string) {
		const projection = this.registry.getEntry(taskId)?.projection;
		return projection ? { ...projection } : undefined;
	}
	ownsNativeSession(taskId: string) {
		return (
			!this.structuredConversationBackend &&
			isLocalNativeChatSession(this.getSummary(taskId)) &&
			this.hasLiveTaskSession(taskId)
		);
	}
	getExecutionBackendCapabilities(): StructuredAgentConversationBackendDefinition["capabilities"] | null {
		return this.structuredConversationBackend?.capabilities ?? null;
	}

	hasLiveTaskSession(taskId: string): boolean {
		return this.connectionRuntime.getConnection(taskId) !== null;
	}

	getStartingTaskSessionProcessOwnership(taskId: string) {
		return this.connectionRuntime.getStartingTaskSessionProcessOwnership?.(taskId) ?? null;
	}

	listSummaries(): RuntimeTaskSessionSummary[] {
		return this.registry.listSummaries();
	}

	listPendingCodexQuestions(taskId: string) {
		const entry = this.registry.getEntry(taskId);
		if (!entry || !this.pendingUserDecisionBroker.hasPending(taskId)) return [];
		return entry.messages.filter(
			(m) => m.meta?.userDecision?.questions && m.meta.userDecision.resolvedOutcome === null,
		);
	}

	listMessages(taskId: string): AcpTaskMessage[] {
		return this.registry.listMessages(taskId);
	}

	onSummary(listener: (summary: RuntimeTaskSessionSummary) => void): () => void {
		return this.registry.onSummary(listener);
	}

	onMessage(listener: (taskId: string, message: AcpTaskMessage) => void): () => void {
		return this.registry.onMessage(listener);
	}

	async startTaskSession(request: StartAcpTaskSessionRequest): Promise<RuntimeTaskSessionSummary> {
		assertNotHomeAgentSession(request.taskConversationSessionMetadata?.workspaceTaskId);
		const owner = this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment;
		if (
			owner &&
			!this.structuredConversationBackend &&
			(request.agentId === "codex" || request.agentId === "claude" || request.agentId === "antigravity") &&
			request.taskCreatedAt != null &&
			request.workspaceTaskId === request.taskId &&
			!request.observedAgentNativeConversationSessionIdentity &&
			!this.registry.getEntry(request.taskId)?.summary.agentNativeConversationSessionIdentity
		) {
			const readBinding =
				request.agentId === "antigravity"
					? readBoundAntigravityThreadForRecovery
					: request.agentId === "claude"
						? readBoundClaudeSessionForRecovery
						: readBoundCodexThreadForRecovery;
			const thread = await readBinding(owner.workspaceId, request.taskId, request.taskCreatedAt);
			if (thread) {
				request = {
					...request,
					prompt: "",
					images: undefined,
					priorAgentConversationResumption:
						request.priorAgentConversationResumption ??
						createPriorAgentConversationResumption("durable_task_conversation_session_resume"),
					observedAgentNativeConversationSessionIdentity: {
						sourceAgentId: request.agentId,
						nativeSessionId: thread,
						transcriptPath: null,
						observedAt: now(),
					},
				};
			}
		}
		// 进程启动的最底层闸，与终端侧 admitTaskProcessLaunch 对位：回收后重新拉起、待答问题答复前的恢复都经过这里。
		this.assertTaskSessionAdmittedUnderExecutionFence(
			request.taskId,
			request.workspaceTaskId ?? request.taskConversationSessionMetadata?.workspaceTaskId,
		);
		const priorEntry = this.registry.getEntry(request.taskId);
		const entry = priorEntry ?? this.registry.ensureEntry(request.taskId, request.agentId);
		if (this.connectionRuntime.getConnection(request.taskId)) return cloneAcpSummary(entry.summary);
		const hadPreviousStartRequest = this.latestStartRequestByTaskId.has(request.taskId);
		const previousStartRequest = this.latestStartRequestByTaskId.get(request.taskId);
		const storedStartRequest: StartAcpTaskSessionRequest = {
			...request,
			revalidateExistingMainSessionHandoverTargetBeforeLaunch: undefined,
			beforeAgentProcessLaunch: undefined,
		};
		const restorePreviousStartRequest = () => {
			// 仅当缓存槽位仍归属于本轮启动时才还原，绝不覆盖后续新一代启动或复活 /clear 已清空的记录。
			if (this.latestStartRequestByTaskId.get(request.taskId) !== storedStartRequest) {
				return;
			}
			if (hadPreviousStartRequest && previousStartRequest) {
				this.latestStartRequestByTaskId.set(request.taskId, previousStartRequest);
			} else {
				this.latestStartRequestByTaskId.delete(request.taskId);
			}
		};
		this.latestStartRequestByTaskId.set(request.taskId, storedStartRequest);
		const startedAt = now();
		const runtimeSessionIncarnationId = randomUUID();
		const nativeChat =
			!this.structuredConversationBackend &&
			getNativeChatTransport(request.agentId) !== null &&
			this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment !== null;
		const sessionTransportForLaunch =
			this.structuredConversationBackend?.sessionTransport ??
			(nativeChat ? getNativeChatTransport(request.agentId) : null) ??
			"acp_stdio_subprocess";
		const persistedProgressSummary = request.persistedTaskSessionSummaryForProgressRestoration;
		const priorSummary = entry.summary.sessionSystemPromptSnapshot ? entry.summary : persistedProgressSummary;
		const shouldResumeWithoutResendingPrompt = isPriorAgentConversationResumptionRequested(request);
		// 冷启动时旧 ACP 摘要由终端管理器水合。交接接任者在启动门禁内还需按原生身份复核，
		// 只恢复已核对的旧归属，不提前发布新进程、代际或回合。
		let provisionalSummary = priorEntry ? undefined : entry.summary;
		const identity = request.observedAgentNativeConversationSessionIdentity;
		// 普通主会话冷水合时终端管理器会清空目录，老摘要还可能没有角色元数据。
		// 仅允许所属结果唤醒按原任务与原生身份预填，工作树实体仍由启动前门禁核实。
		const ownedResultWake =
			request.priorAgentConversationResumption?.resumptionCause === "task_owned_command_result_delivery_wake";
		if (
			!priorEntry &&
			request.beforeAgentProcessLaunch &&
			shouldResumeWithoutResendingPrompt &&
			persistedProgressSummary?.taskId === request.taskId &&
			persistedProgressSummary.sessionTransport === sessionTransportForLaunch &&
			persistedProgressSummary.agentId === request.agentId &&
			(persistedProgressSummary.workspacePath === request.cwd ||
				(ownedResultWake && persistedProgressSummary.workspacePath === null)) &&
			identity?.sourceAgentId === request.agentId &&
			persistedProgressSummary.agentNativeConversationSessionIdentity?.sourceAgentId === identity.sourceAgentId &&
			persistedProgressSummary.agentNativeConversationSessionIdentity.nativeSessionId === identity.nativeSessionId &&
			request.workspaceTaskId &&
			(persistedProgressSummary.taskConversationSessionMetadata
				? persistedProgressSummary.taskConversationSessionMetadata.taskConversationSessionRole === "main" &&
					persistedProgressSummary.taskConversationSessionMetadata.workspaceTaskId === request.workspaceTaskId
				: ownedResultWake && request.taskId === request.workspaceTaskId)
		) {
			entry.summary = {
				...entry.summary,
				...(ownedResultWake
					? {
							runtimeSessionIncarnationId: persistedProgressSummary.runtimeSessionIncarnationId,
							awaitingDispatchedBackgroundWork: persistedProgressSummary.awaitingDispatchedBackgroundWork,
						}
					: {}),
				workspacePath: persistedProgressSummary.workspacePath,
				agentNativeConversationSessionIdentity: persistedProgressSummary.agentNativeConversationSessionIdentity,
				taskConversationSessionMetadata: persistedProgressSummary.taskConversationSessionMetadata,
				taskConversationMode: persistedProgressSummary.taskConversationMode,
			};
			provisionalSummary = entry.summary;
		}

		const isForkingMainContext =
			!shouldResumeWithoutResendingPrompt &&
			Boolean(request.taskConversationSessionContextForkSourceNativeSessionId);

		// 乐观消息只表示发送尝试；在协议证明接受之前不将回合交给 Agent。
		const promptText = shouldResumeWithoutResendingPrompt ? "" : request.prompt.trim();
		const sessionStateWhileConnectionIsBeingEstablished = "awaiting_review";
		const reviewReasonWhileConnectionIsBeingEstablished = "hook";

		let hasCommittedOptimisticLaunchState = false;
		const commitOptimisticLaunchState = (): void => {
			if (hasCommittedOptimisticLaunchState) return;
			hasCommittedOptimisticLaunchState = true;
			if (nativeChat) {
				const priorAcceptance = persistedProgressSummary?.agentConversationPromptSubmissionAcceptance;
				if (
					shouldResumeWithoutResendingPrompt &&
					persistedProgressSummary?.taskId === request.taskId &&
					persistedProgressSummary.sessionTransport === sessionTransportForLaunch &&
					identity?.sourceAgentId === request.agentId &&
					priorAcceptance?.nativeSessionId === identity.nativeSessionId &&
					!entry.summary.agentConversationPromptSubmissionAcceptance
				) {
					updateAcpSummary(entry, { agentConversationPromptSubmissionAcceptance: priorAcceptance });
				}
				clearAcpStreamingGrouping(entry);
				entry.messages = [];
				entry.toolMessageIdByToolCallId.clear();
				entry.inFlightToolCallIds.clear();
				entry.planMessageId = null;
				entry.projection = {
					workspaceTaskId: request.workspaceTaskId ?? request.taskId,
					conversationSessionId: request.taskId,
					generation: runtimeSessionIncarnationId,
					sequence: 0,
				};
			}
			if (
				!isForkingMainContext &&
				(promptText || (!shouldResumeWithoutResendingPrompt && (request.images?.length ?? 0) > 0))
			) {
				this.emitMessage(
					request.taskId,
					appendAcpMessage(
						entry,
						createAcpMessage(request.taskId, "user", request.prompt, { source: "acp" }, request.images),
					),
				);
			}
			// 新建、重开及 session/load 期间均等待真实接受证据，不能用进程就绪冒充开工。
			this.emitSummary(
				updateAcpSummary(entry, {
					...deriveAcpFacetPatch(
						sessionStateWhileConnectionIsBeingEstablished,
						reviewReasonWhileConnectionIsBeingEstablished,
						{ pid: null, agentId: request.agentId },
					),
					// 新活体不继承上一个活体的 park（park 只描述某次回合在等什么）。
					...ACP_SUMMARY_PATCH_CLEARING_PARK_AWAITING_DISPATCHED_BACKGROUND_WORK,
					agentId: request.agentId,
					sessionTransport: sessionTransportForLaunch,
					workspacePath: request.cwd,
					...(persistedProgressSummary?.taskId === request.taskId
						? {
								agentWorkProgressEntries: preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot(
									persistedProgressSummary.agentWorkProgressEntries,
									entry.summary.agentWorkProgressEntries,
								),
								...(entry.summary.agentCurrentWorkPhaseGoal === undefined &&
								persistedProgressSummary.agentCurrentWorkPhaseGoal !== undefined
									? { agentCurrentWorkPhaseGoal: persistedProgressSummary.agentCurrentWorkPhaseGoal }
									: {}),
								...(persistedProgressSummary.agentCurrentWorkPhaseGoalInvalidatedAt !== undefined
									? {
											agentCurrentWorkPhaseGoalInvalidatedAt: Math.max(
												entry.summary.agentCurrentWorkPhaseGoalInvalidatedAt ?? 0,
												persistedProgressSummary.agentCurrentWorkPhaseGoalInvalidatedAt,
											),
										}
									: {}),
							}
						: {}),
					...(request.observedAgentNativeConversationSessionIdentity
						? { agentNativeConversationSessionIdentity: request.observedAgentNativeConversationSessionIdentity }
						: {}),
					...(request.taskConversationSessionMetadata
						? {
								taskConversationSessionMetadata: (() => {
									const currentMetadata = entry.summary.taskConversationSessionMetadata;
									if (
										currentMetadata &&
										(currentMetadata.conversationSessionNameVersion ?? 0) >=
											(request.taskConversationSessionMetadata.conversationSessionNameVersion ?? 0) &&
										(currentMetadata.conversationSessionName !== undefined ||
											currentMetadata.conversationSessionNameVersion !== undefined)
									) {
										return {
											...request.taskConversationSessionMetadata,
											conversationSessionName: currentMetadata.conversationSessionName,
											conversationSessionNameVersion: currentMetadata.conversationSessionNameVersion,
										};
									}
									return request.taskConversationSessionMetadata;
								})(),
							}
						: {}),
					reviewReason: reviewReasonWhileConnectionIsBeingEstablished,
					startedAt,
					runtimeSessionIncarnationId,
					sessionSystemPromptSnapshot: null,
					exitCode: null,
					warningMessage: null,
					// 会话模式盖章：每次建会话（含续跑重开 / 回收后重建）都从启动请求快照一次；缺省不物化。
					...(request.taskConversationMode !== undefined
						? { taskConversationMode: request.taskConversationMode }
						: {}),
				}),
			);
		};

		// 若调用方传入了 beforeAgentProcessLaunch 门禁，则把乐观用户消息与启动中摘要（含 startedAt / awaiting_review）
		// 推迟到门禁与并发 Stop 校验通过之后再提交，从根源避免门禁拒绝或并发 Stop 留下幽灵消息、虚假 startedAt、
		// 覆盖门禁期间并发改名或重试误发 Ready-for-Review 通知。
		let processLaunchSummary: RuntimeTaskSessionSummary;
		if (request.beforeAgentProcessLaunch) {
			this.activePreLaunchTokenByTaskId.set(request.taskId, runtimeSessionIncarnationId);
			processLaunchSummary = {
				...cloneAcpSummary(entry.summary),
				agentId: request.agentId,
				sessionTransport: sessionTransportForLaunch,
				workspacePath: request.cwd,
				runtimeSessionIncarnationId,
				...(request.taskConversationSessionMetadata
					? { taskConversationSessionMetadata: request.taskConversationSessionMetadata }
					: {}),
			};
		} else {
			commitOptimisticLaunchState();
			processLaunchSummary = cloneAcpSummary(entry.summary);
		}
		const isCurrentLaunch = () =>
			this.registry.getEntry(request.taskId) === entry &&
			(hasCommittedOptimisticLaunchState
				? entry.summary.runtimeSessionIncarnationId === runtimeSessionIncarnationId
				: this.activePreLaunchTokenByTaskId.get(request.taskId) === runtimeSessionIncarnationId);
		try {
			const resumeAddressing = resolveAgentConversationSessionResumeAddressing({
				resumesPriorAgentConversation: shouldResumeWithoutResendingPrompt,
				launchAgentId: request.agentId,
				observedAgentNativeConversationSessionIdentity:
					request.observedAgentNativeConversationSessionIdentity ??
					entry.summary.agentNativeConversationSessionIdentity ??
					persistedProgressSummary?.agentNativeConversationSessionIdentity,
				taskConversationSessionsSharingExecutionWorkingDirectory:
					request.taskConversationSessionsSharingExecutionWorkingDirectory ?? [],
			});
			if (resumeAddressing.kind === "refused_ambiguous_execution_working_directory") {
				throw new Error(
					describeRefusedAmbiguousExecutionWorkingDirectoryResumeAddressing({
						launchAgentId: request.agentId,
						competingTaskConversationSessions: resumeAddressing.competingTaskConversationSessions,
					}),
				);
			}
			const workspaceId = this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment?.workspaceId;
			const workspaceTaskId =
				request.workspaceTaskId ?? entry.summary.taskConversationSessionMetadata?.workspaceTaskId;
			const observedNativeSessionId =
				resumeAddressing.kind === "addressed_by_observed_agent_native_session_id"
					? resumeAddressing.taskAgentSessionInitialization.sourceSessionId
					: undefined;
			const inheritsHistory = shouldResumeWithoutResendingPrompt || isForkingMainContext;
			// 生产通道沿用会话级指导和关联卡来源。独立协议比较保持隔离。
			const resolvedSystemPromptContext =
				request.agentId === "omp" || nativeChat
					? await resolveSessionSystemPromptContext({
							taskId: request.taskId,
							agentId: request.agentId,
							cwd: request.cwd,
							taskConversationSessionMetadata:
								request.taskConversationSessionMetadata ?? entry.summary.taskConversationSessionMetadata,
							workspaceId,
							taskConversationMode: request.taskConversationMode,
							launchResumesRecordedNativeConversation: observedNativeSessionId !== undefined,
							launchStartsFreshConversation: !inheritsHistory,
						})
					: null;
			const inheritedSnapshot =
				inheritsHistory && resolvedSystemPromptContext
					? await findInheritedSessionSystemPrompt({
							harness:
								request.agentId === "claude" || request.agentId === "antigravity" || request.agentId === "codex"
									? request.agentId
									: "omp",
							workspaceId,
							workspaceTaskId,
							ownSummary: priorSummary,
							sourceNativeSessionId: isForkingMainContext
								? request.taskConversationSessionContextForkSourceNativeSessionId
								: observedNativeSessionId,
						})
					: null;
			const systemPrompt = resolvedSystemPromptContext
				? await prepareSessionSystemPrompt(resolvedSystemPromptContext.context, {
						inheritsHistory,
						inheritedSnapshot,
					})
				: null;
			const systemPromptArguments: string[] = [];
			const usesNativeAppend =
				!nativeChat &&
				systemPrompt !== null &&
				(await applyClaudeOrOmpSystemPromptOptions("omp", systemPromptArguments, systemPrompt, {
					cwd: request.cwd,
					environment: process.env,
				}));
			if (!usesNativeAppend && systemPrompt?.guidance && systemPrompt.snapshot)
				systemPrompt.snapshot.append = {
					status: "awaiting_user_prompt",
					source: "ACP 首条用户请求",
					text: systemPrompt.guidance,
				};
			if (!isCurrentLaunch()) {
				restorePreviousStartRequest();
				return this.getSummary(request.taskId) ?? cloneAcpSummary(entry.summary);
			}
			if (this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment) {
				await ensureTaskScratchDirectory({
					workspaceId: this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment.workspaceId,
					taskId: request.workspaceTaskId ?? request.taskId,
				}).catch(() => undefined);
			}
			const connection = await this.connectionRuntime.startTaskConnection({
				taskCreatedAt: request.taskCreatedAt,
				transportSwitchSource: request.transportSwitchSource,
				beforeAgentProcessLaunch: request.beforeAgentProcessLaunch
					? async () => {
							try {
								await request.beforeAgentProcessLaunch?.(processLaunchSummary, {
									startupPromptTextAsHandedToAgent: promptText || undefined,
								});
							} catch (error) {
								if (error instanceof PreLaunchGateRejectedError) {
									throw error;
								}
								throw new PreLaunchGateRejectedError(error instanceof Error ? error.message : String(error), {
									cause: error,
								});
							}
							if (!isCurrentLaunch()) {
								return;
							}
							commitOptimisticLaunchState();
						}
					: undefined,
				revalidateExistingMainSessionHandoverTargetBeforeLaunch:
					request.revalidateExistingMainSessionHandoverTargetBeforeLaunch
						? async () => {
								// 同一回调也会在进程已创建后、session/load 之前调用。只给启动前拒绝附加未启动证明。
								try {
									await request.revalidateExistingMainSessionHandoverTargetBeforeLaunch?.();
								} catch (error) {
									if (hasCommittedOptimisticLaunchState) throw error;
									throw new PreLaunchGateRejectedError(
										error instanceof Error ? error.message : String(error),
										{ cause: error },
									);
								}
							}
						: undefined,
				isRuntimeSessionIncarnationCurrent: isCurrentLaunch,
				assertWriteAllowed: () =>
					this.assertTaskSessionAdmittedUnderExecutionFence(request.taskId, request.workspaceTaskId),
				reasoningEffort:
					request.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
						?.codexReasoningEffortOverride,
				taskId: request.taskId,
				runtimeSessionIncarnationId,
				agentId: request.agentId,
				cwd: request.cwd,
				permissionMode: request.permissionMode,
				systemPromptArguments,
				observedAgentNativeSessionId: observedNativeSessionId,
				// 续跑重开一律不重放 plan 起步（理由见 StartAcpTaskSessionRequest 的字段注释）；
				// 新建主会话交接的原生复刻目标虽以 main_session_handover_existing_target_resume 装载已复刻的子原生会话，
				// 但调用方若显式覆盖了 modelId，必须在首条交接汇报前经 session_set_config_option(model) 应用。
				modelId:
					nativeChat ||
					!shouldResumeWithoutResendingPrompt ||
					(request.priorAgentConversationResumption?.resumptionCause ===
						"main_session_handover_existing_target_resume" &&
						!request.revalidateExistingMainSessionHandoverTargetBeforeLaunch)
						? request.modelId
						: undefined,
				startInPlanMode: shouldResumeWithoutResendingPrompt && !nativeChat ? false : request.startInPlanMode,
				priorAgentConversationResumption: request.priorAgentConversationResumption,
				taskConversationSessionContextForkSourceNativeSessionId: isForkingMainContext
					? request.taskConversationSessionContextForkSourceNativeSessionId
					: undefined,
				revalidateTaskConversationSessionMainContextForkSource: isForkingMainContext
					? request.revalidateTaskConversationSessionMainContextForkSource
					: undefined,
				// 工作单元身份写进每条会话的进程 env，工具 shell 中的 kanban CLI 才能声明宿主与行动者。
				// 宿主任务与会话分别寻址：协作会话共用任务目录，但 hook 与原生身份归各自会话。
				env: this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment
					? buildKanbanTaskAgentSessionWorkUnitIdentityEnvironment({
							workspaceTaskId: request.workspaceTaskId ?? request.taskId,
							kanbanTaskConversationSessionId: request.taskId,
							workspaceId: this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment.workspaceId,
							workspaceRepositoryPath:
								this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment.workspaceRepositoryPath,
						})
					: undefined,
			});
			if (!isCurrentLaunch()) {
				connection.close();
				return this.getSummary(request.taskId) ?? cloneAcpSummary(entry.summary);
			}

			if (resolvedSystemPromptContext && systemPrompt?.snapshot) {
				if (!usesNativeAppend) this.pendingStartupGuidanceByConnection.set(connection, resolvedSystemPromptContext);
				else if (systemPrompt.guidance && systemPrompt.snapshot.append.text === systemPrompt.guidance)
					resolvedSystemPromptContext.commitRelations?.();
			}

			this.lastUserPresenceAtByTaskId.delete(request.taskId);
			this.emitSummary(
				updateAcpSummary(entry, {
					...deriveAcpFacetPatch("awaiting_review", "hook", { pid: connection.pid, agentId: request.agentId }),
					reviewReason: "hook",
					currentAgentProcessUserTurnIdleRetentionStarted: {
						stoppedAt: now(),
						signalConfidence: "session_ready_never_prompted",
						turnSequence: entry.summary.agentResponseGenerationTurnSequence ?? 0,
					},
					pid: connection.pid,
					// 新活体：ACP 侧的活体就是这个刚 spawn 出来的子进程 + 握手完成的连接。回收调度器据此
					// 判断「已落盘的期限说的还是不是同一个活体」，重连出来的新会话不会被陈旧期限误杀。
					runtimeSessionIncarnationId,
					sessionSystemPromptSnapshot: systemPrompt?.snapshot ?? null,
					agentNativeConversationSessionIdentity: {
						sourceAgentId: request.agentId,
						nativeSessionId: connection.sessionId,
						transcriptPath: connection.transcriptPath ?? null,
						observedAt: now(),
					},
				}),
			);
			if (isForkingMainContext) {
				for (const message of finishAcpStreamedReasoningMessages(entry)) this.emitMessage(request.taskId, message);
				clearAcpStreamingGrouping(entry);
				if (promptText || (request.images?.length ?? 0) > 0) {
					this.emitMessage(
						request.taskId,
						appendAcpMessage(
							entry,
							createAcpMessage(request.taskId, "user", request.prompt, { source: "acp" }, request.images),
						),
					);
				}
			}
			if (shouldResumeWithoutResendingPrompt) {
				// session/load 的历史在 startTaskConnection 返回前就已推完，所以这里是这条分支唯一的**回合边界**
				// ——它不发 session/prompt，永远走不到 applyAcpPromptTurnCompletion 那个收尾点。不收尾会留下两笔
				// 烂账：重播回来的 reasoning 永远停在「仍在流」（面板据此保持自动展开一段早就写完的思考），
				// 且分组表里残留的历史 messageId 会把这条会话下一回合的 chunk 追加到历史消息上而不是新建消息。
				// 顺序承重：先 finish（读的正是分组表）再 clear，与 applyAcpPromptTurnCompletion 同构。
				for (const finishedReasoningMessage of finishAcpStreamedReasoningMessages(entry)) {
					this.emitMessage(request.taskId, finishedReasoningMessage);
				}
				clearAcpStreamingGrouping(entry);
				// 续跑重开没有要发的 prompt：回合归用户，卡片停在「等你说话」而不是假装 agent 在跑。
				// 重播出来的历史已由重播守卫挡在时间戳与回合归属之外，这里是唯一给出终态的地方。
				this.emitSummary(
					updateAcpSummary(entry, {
						...deriveAcpFacetPatch("awaiting_review", "hook", { pid: connection.pid, agentId: request.agentId }),
						reviewReason: "hook",
					}),
				);
				connection.notifyReadyForInput?.();
			} else if (promptText || (request.images?.length ?? 0) > 0) {
				void this.runPromptTurn(
					request.taskId,
					connection,
					buildAcpPromptBlocks(request.prompt, request.images),
					request.prompt,
				);
			}
		} catch (error) {
			if (!isCurrentLaunch()) {
				if (!hasCommittedOptimisticLaunchState) {
					restorePreviousStartRequest();
				}
				return this.getSummary(request.taskId) ?? cloneAcpSummary(entry.summary);
			}
			// 启动前门禁拦截且 100% 确认未创建 ACP 子进程：未曾写入乐观消息与启动中摘要，
			// 仅还原 latestStartRequestByTaskId 并原样重抛，不标 failed/error 也不覆盖并发改名。
			if (error instanceof PreLaunchGateRejectedError) {
				if (entry.summary === provisionalSummary && !hasCommittedOptimisticLaunchState)
					this.registry.deleteEntry(request.taskId);
				restorePreviousStartRequest();
				throw error;
			}
			if (nativeChat && !hasCommittedOptimisticLaunchState)
				updateAcpSummary(entry, { sessionTransport: sessionTransportForLaunch });
			if (
				owner &&
				shouldResumeWithoutResendingPrompt &&
				request.taskCreatedAt != null &&
				sessionTransportForLaunch === "codex_app_server_subprocess" &&
				identity?.sourceAgentId === "codex" &&
				!entry.messages.some((m) => m.meta?.userDecision?.questions)
			) {
				// 失败摘要仍会接管会话查询。保留同一绑定的只读问卷，不能让空的启动记录遮住历史。
				const history = await readCodexQuestionHistory(owner.workspaceId, request.taskCreatedAt, {
					...entry.summary,
					agentNativeConversationSessionIdentity: identity,
				});
				if (!isCurrentLaunch()) return this.getSummary(request.taskId) ?? cloneAcpSummary(entry.summary);
				entry.projection ??= {
					workspaceTaskId: request.workspaceTaskId ?? request.taskId,
					conversationSessionId: request.taskId,
					generation: entry.summary.runtimeSessionIncarnationId ?? "cold",
					sequence: 0,
				};
				for (const message of history) this.emitMessage(request.taskId, appendAcpMessage(entry, message));
			}
			this.emitSummary(this.recordTaskFailure(request.taskId, request.agentId, error, "startup_failed"));
		} finally {
			if (this.activePreLaunchTokenByTaskId.get(request.taskId) === runtimeSessionIncarnationId) {
				this.activePreLaunchTokenByTaskId.delete(request.taskId);
			}
		}

		return cloneAcpSummary(entry.summary);
	}

	private readonly inputSubmissionReadinessObservationsByTaskId = new Map<
		string,
		{ isBusy: boolean; observationSequenceNumber: number }
	>();

	getTaskSessionInputSubmissionReadiness(taskId: string): { isBusy: boolean; observationSequenceNumber: number } {
		const connection = this.connectionRuntime.getConnection(taskId);
		const isBusy =
			this.modeChanges.has(taskId) ||
			this.promptTurnAwaitingProtocolEvidenceByTaskId.has(taskId) ||
			Boolean(connection && this.inFlightPromptCancellationNotificationCountByConnection.has(connection));
		const previous = this.inputSubmissionReadinessObservationsByTaskId.get(taskId);
		const observation = {
			isBusy,
			observationSequenceNumber:
				(previous?.observationSequenceNumber ?? 0) + (previous && previous.isBusy !== isBusy ? 1 : 0),
		};
		this.inputSubmissionReadinessObservationsByTaskId.set(taskId, observation);
		return observation;
	}

	async sendTaskSessionInput(
		taskId: string,
		text: string,
		images?: RuntimeTaskImage[],
		onPromptAcceptanceSettled?: AcceptanceListener,
		programmaticPromptSubmissionIdempotencyKey?: string,
		onPromptSubmissionNotStarted?: (reason: "connection_unavailable" | "request_busy") => void,
		owningCommandExecutionId?: string,
		delivery?: PromptDelivery,
	): Promise<RuntimeTaskSessionSummary | null> {
		// 输入侧的最底层闸：在登记任何提交之前拒绝，入口层会先给出更易懂的说明。
		this.assertTaskSessionAdmittedUnderExecutionFence(taskId);
		const entry = this.registry.getEntry(taskId);
		const connection = this.connectionRuntime.getConnection(taskId);
		if (!entry || !connection) {
			onPromptSubmissionNotStarted?.("connection_unavailable");
			return null;
		}
		if (this.modeChanges.has(taskId)) throw new Error("正在切换模式。");
		if (connection.assertCanSubmit) {
			await connection.assertCanSubmit(undefined, delivery?.humanQueuedAt, delivery?.programmatic);
			this.assertTaskSessionAdmittedUnderExecutionFence(taskId);
			if (this.connectionRuntime.getConnection(taskId) !== connection || this.modeChanges.has(taskId))
				throw new Error("原生会话已更换或正在切换模式，请核对后再提交。");
		}
		const previousAcceptance = entry.summary.agentConversationPromptSubmissionAcceptance;
		if (
			programmaticPromptSubmissionIdempotencyKey &&
			previousAcceptance?.eventId === programmaticPromptSubmissionIdempotencyKey
		) {
			const existingRequest = this.promptTurnAwaitingProtocolEvidenceByTaskId.get(taskId);
			if (previousAcceptance.status === "pending" && existingRequest && !existingRequest.acceptanceOutcomeReported) {
				if (onPromptAcceptanceSettled)
					existingRequest.onPromptAcceptanceSettledCallbacks.push(onPromptAcceptanceSettled);
			} else onPromptAcceptanceSettled?.(previousAcceptance.status === "accepted");
			return cloneAcpSummary(entry.summary);
		}
		if (
			this.promptTurnAwaitingProtocolEvidenceByTaskId.has(taskId) ||
			this.inFlightPromptCancellationNotificationCountByConnection.has(connection)
		) {
			onPromptSubmissionNotStarted?.("request_busy");
			throw new Error("当前 ACP 请求正在处理，无法同时提交另一条输入。");
		}
		this.emitMessage(
			taskId,
			appendAcpMessage(
				entry,
				createAcpMessage(
					taskId,
					"user",
					delivery?.displayText ?? text,
					{ source: "acp", ...(delivery?.provenance ? { provenance: delivery.provenance } : {}) },
					images,
				),
			),
		);
		void this.runPromptTurn(
			taskId,
			connection,
			buildAcpPromptBlocks(text, images),
			text,
			onPromptAcceptanceSettled,
			programmaticPromptSubmissionIdempotencyKey,
			owningCommandExecutionId,
			delivery,
		);
		return cloneAcpSummary(entry.summary);
	}

	// dd2db 2x：与 TerminalSessionManager 同名同义的 park 三件套（见 acp-task-session-park-awaiting-dispatched-background-work.ts）。
	// 编排方须 await park 成功再让 agent 结束这一轮：回合收束读的是此刻内存里的 summary。
	parkTaskSessionAwaitingDispatchedBackgroundWork(
		taskId: string,
		options: { label?: string; owningCommandExecutionId?: string } = {},
	): AcpTaskSessionParkAwaitingDispatchedBackgroundWorkResult {
		const result = parkAcpTaskSessionEntryAwaitingDispatchedBackgroundWork({
			taskId,
			entry: this.registry.getEntry(taskId),
			hasLiveAcpConnection: this.connectionRuntime.getConnection(taskId) !== null,
			label: options.label,
			owningCommandExecutionId: options.owningCommandExecutionId,
		});
		if (result.ok) {
			this.emitSummary(result.summary);
		}
		return result;
	}

	unparkTaskSession(taskId: string, owningCommandExecutionId?: string): RuntimeTaskSessionSummary | null {
		const entry = this.registry.getEntry(taskId);
		if (!entry) {
			return null;
		}
		const unparkedSummary = unparkAcpTaskSessionEntry(entry, owningCommandExecutionId);
		if (unparkedSummary) {
			this.emitSummary(unparkedSummary);
			return unparkedSummary;
		}
		return cloneAcpSummary(entry.summary);
	}

	// 没有执行身份的接受不能清掉其他所属等待；没有剩余 owner 时才恢复无归属等待的清除语义。
	private releaseParkAfterAcceptedPrompt(taskId: string, owningCommandExecutionId?: string): void {
		if (owningCommandExecutionId) {
			this.unparkTaskSession(taskId, owningCommandExecutionId);
			return;
		}
		const remainingOwningCommandExecutionIds =
			this.registry.getEntry(taskId)?.summary.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds;
		if ((remainingOwningCommandExecutionIds?.length ?? 0) > 0) return;
		this.unparkTaskSession(taskId);
	}

	getAwaitingDispatchedBackgroundWork(
		taskId: string,
	): ReturnType<typeof describeAcpTaskSessionAwaitingDispatchedBackgroundWork> {
		return describeAcpTaskSessionAwaitingDispatchedBackgroundWork(this.registry.getEntry(taskId));
	}

	// 会话被回收之后，registry 里的 entry / summary 仍在（回收只拆连接与子进程、不删账本），
	// 但 connectionRuntime 里那条连接已经没了——此时 sendTaskSessionInput 只会返回 null。
	// 「agent 提问 → 会话被回收 → 用户回来作答」这条 carry-forward 闭环要成立，必须先真的重建连接。
	// 新建连接并按 summary 中的原生身份 session/load；不能为一次答复凭空创建新对话。
	// prompt / images 清空：只重建连接，答案随后由调用方经 sendTaskSessionInput 投递。
	// 没有账本条目、或没有可复用的启动参数时如实返回 false，绝不假装就绪。
	async resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery(
		taskId: string,
		wakeCause: ReclaimedTaskSessionDeliveryWakeCause = "pending_user_decision_answer_delivery_wake",
		beforeAgentProcessLaunch?: StartAcpTaskSessionRequest["beforeAgentProcessLaunch"],
	): Promise<boolean> {
		if (!this.registry.getEntry(taskId)) {
			return false;
		}
		if (this.connectionRuntime.getConnection(taskId)) {
			return true;
		}
		const latestStartRequest = this.latestStartRequestByTaskId.get(taskId);
		if (!latestStartRequest) {
			return false;
		}
		await this.startTaskSession({
			...latestStartRequest,
			prompt: "",
			images: undefined,
			priorAgentConversationResumption: createPriorAgentConversationResumption(wakeCause),
			observedAgentNativeConversationSessionIdentity:
				this.getSummary(taskId)?.agentNativeConversationSessionIdentity,
			beforeAgentProcessLaunch,
		});
		return this.connectionRuntime.getConnection(taskId) !== null;
	}

	async cancelTaskTurn(taskId: string): Promise<RuntimeTaskSessionSummary | null> {
		this.markPromptTurnCancellationRequested(taskId);
		const entry = this.registry.getEntry(taskId);
		const connection = this.connectionRuntime.getConnection(taskId);
		if (!entry || !connection) {
			return null;
		}
		// 铁律（ACP 规范）：发出 session/cancel 后必须把所有 pending 的 requestPermission
		// 用 cancelled outcome 回掉，否则 agent 侧会一直挂着等回复。
		this.userDecisionBroker.cancelPendingDecisions(taskId, { preserveReceipts: true });
		if (this.pendingUserDecisionBroker.hasPendingReceipt(taskId)) return this.getSummary(taskId);
		const incarnationId = entry.summary.runtimeSessionIncarnationId;
		const releaseCancellationNotification = this.trackPromptCancellationNotificationInFlight(connection);
		try {
			await connection.cancel().catch(() => null);
		} finally {
			releaseCancellationNotification();
			if (this.registry.getEntry(taskId) === entry && entry.summary.runtimeSessionIncarnationId === incarnationId) {
				if (entry.inFlightToolCallIds.size > 0 || entry.summary.activeBackgroundWork !== null) {
					entry.inFlightToolCallIds.clear();
					if (entry.summary.activeBackgroundWork) {
						this.emitSummary(updateAcpSummary(entry, { activeBackgroundWork: null }));
					}
				}
			}
		}
		if (
			this.registry.getEntry(taskId) !== entry ||
			this.connectionRuntime.getConnection(taskId) !== connection ||
			entry.summary.runtimeSessionIncarnationId !== incarnationId ||
			this.pendingUserDecisionBroker.hasPendingReceipt(taskId)
		)
			return this.getSummary(taskId);
		const summary = updateAcpSummary(entry, {
			...deriveAcpFacetPatch(
				entry.projection ? "awaiting_review" : "interrupted",
				null,
				{ pid: connection.pid, agentId: connection.agentId },
				"interrupted",
			),
			interruptionEvidence: buildTaskInterruptionEvidence(entry.summary, "interrupted"),
			...ACP_SUMMARY_PATCH_CLEARING_PARK_AWAITING_DISPATCHED_BACKGROUND_WORK,
			reviewReason: null,
		});
		this.emitSummary(summary);
		return summary;
	}

	async abortTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null> {
		this.markPromptTurnCancellationRequested(taskId);
		const entry = this.registry.getEntry(taskId);
		const connection = this.connectionRuntime.getConnection(taskId);
		if (!entry || !connection) {
			return null;
		}
		this.userDecisionBroker.cancelPendingDecisions(taskId, { preserveReceipts: true });
		if (this.pendingUserDecisionBroker.hasPendingReceipt(taskId)) return this.getSummary(taskId);
		const incarnationId = entry.summary.runtimeSessionIncarnationId;
		const releaseCancellationNotification = this.trackPromptCancellationNotificationInFlight(connection);
		try {
			await connection.cancel().catch(() => null);
		} finally {
			releaseCancellationNotification();
			if (this.registry.getEntry(taskId) === entry && entry.summary.runtimeSessionIncarnationId === incarnationId) {
				if (entry.inFlightToolCallIds.size > 0 || entry.summary.activeBackgroundWork !== null) {
					entry.inFlightToolCallIds.clear();
					if (entry.summary.activeBackgroundWork) {
						this.emitSummary(updateAcpSummary(entry, { activeBackgroundWork: null }));
					}
				}
			}
		}
		if (
			this.registry.getEntry(taskId) !== entry ||
			this.connectionRuntime.getConnection(taskId) !== connection ||
			entry.summary.runtimeSessionIncarnationId !== incarnationId ||
			this.pendingUserDecisionBroker.hasPendingReceipt(taskId)
		)
			return this.getSummary(taskId);
		const summary = updateAcpSummary(entry, {
			...deriveAcpFacetPatch(
				entry.projection ? "awaiting_review" : "interrupted",
				null,
				{ pid: connection.pid, agentId: connection.agentId },
				"interrupted",
			),
			interruptionEvidence: buildTaskInterruptionEvidence(entry.summary, "interrupted"),
			...ACP_SUMMARY_PATCH_CLEARING_PARK_AWAITING_DISPATCHED_BACKGROUND_WORK,
			reviewReason: null,
		});
		this.emitSummary(summary);
		return summary;
	}

	async stopTaskSession(taskId: string, requireConfirmedExit = false): Promise<RuntimeTaskSessionSummary | null> {
		this.activePreLaunchTokenByTaskId.delete(taskId);
		this.finishTrackingPromptTurn(taskId);
		const entry = this.registry.getEntry(taskId);
		if (!entry) {
			return null;
		}
		this.userDecisionBroker.cancelPendingDecisions(taskId);
		const stoppedGeneration = entry.summary.runtimeSessionIncarnationId;
		if (entry.projection || (isLocalNativeChatSession(entry.summary) && !this.structuredConversationBackend)) {
			const result = await this.connectionRuntime.stopTaskConnectionAndConfirmExit(taskId);
			if (entry.questionWrite) await entry.questionWrite;
			if (requireConfirmedExit && !result.rootProcessExitConfirmed) throw new Error("旧对话进程尚未确认退出。");
		} else this.connectionRuntime.disposeTaskConnection(taskId);
		if (this.registry.getEntry(taskId) !== entry || entry.summary.runtimeSessionIncarnationId !== stoppedGeneration)
			return this.getSummary(taskId);
		// 停止清空进程代次。与冷读快照使用同一代次，保留消息顺序和已结算的待答。
		if (entry.projection) {
			entry.projection.generation = "cold";
			entry.messages = entry.messages.map((message) =>
				message.projection ? { ...message, projection: { ...message.projection, generation: "cold" } } : message,
			);
		}
		const summary = updateAcpSummary(entry, {
			...deriveAcpFacetPatch("interrupted", null, { pid: null, agentId: entry.summary.agentId ?? "omp" }),
			interruptionEvidence: buildTaskInterruptionEvidence(
				{
					runtimeSessionIncarnationId: null,
					agentResponseGenerationTurnSequence: entry.summary.agentResponseGenerationTurnSequence,
				},
				"interrupted",
			),
			...ACP_SUMMARY_PATCH_CLEARING_PARK_AWAITING_DISPATCHED_BACKGROUND_WORK,
			pid: null,
			runtimeSessionIncarnationId: null,
			reviewReason: null,
		});
		this.emitSummary(summary);
		return summary;
	}

	// 会话回收专用的停止路径。与 stopTaskSession 的差别有三处，缺一不可：
	//   ① 先发 session/cancel 让 agent 有机会自己收束（stopTaskSession 直接拆连接）；
	//   ② 等待子进程真的退出并在超时后升级到 SIGKILL（整个进程组），而不是发完 SIGTERM 就返回；
	//   ③ 返回退出确认，供回收审计结果如实填写。
	// 「发出 cancel 后必须把 pending 的 requestPermission 用 cancelled 回掉」是 ACP 规范的硬要求，
	// 漏掉会让 agent 侧永远挂着等回复——故 cancelPendingDecisions 放在最前面。
	noteUserActivityForIdleRetention(taskId: string, observedAtMs = now()): void {
		const entry = this.registry.getEntry(taskId);
		if (!entry || !this.connectionRuntime.getConnection(taskId)) return;
		const nextPresenceAt = Math.max(this.lastUserPresenceAtByTaskId.get(taskId) ?? 0, observedAtMs);
		this.lastUserPresenceAtByTaskId.set(taskId, nextPresenceAt);
		this.reanchorCurrentProcessIdleRetentionForUserActivity(entry, nextPresenceAt);
	}

	private reanchorCurrentProcessIdleRetentionForUserActivity(
		entry: AcpTaskSessionEntry,
		observedAtMs: number,
		options?: { force?: boolean },
	): boolean {
		if (
			!this.connectionRuntime.getConnection(entry.summary.taskId) ||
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
			observedAtMs - currentStarted.stoppedAt < ACP_USER_ACTIVITY_IDLE_RETENTION_REANCHOR_THROTTLE_MS
		) {
			return false;
		}
		this.emitSummary(
			updateAcpSummary(entry, {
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
			}),
		);
		return true;
	}

	inspectUserActivityBeforeReviewSessionReclamation(taskId: string): "allow_reclamation" | "defer_reclamation" {
		const entry = this.registry.getEntry(taskId);
		if (!entry || !this.connectionRuntime.getConnection(taskId)) return "allow_reclamation";
		if (isParkedAwaitingDispatchedBackgroundWork(entry.summary)) return "allow_reclamation";
		const lastPresenceAt = this.lastUserPresenceAtByTaskId.get(taskId) ?? null;
		const currentStarted = resolveCurrentAgentProcessUserTurnIdleRetentionStarted(entry.summary) ?? null;
		if (lastPresenceAt !== null && (currentStarted === null || lastPresenceAt > currentStarted.stoppedAt)) {
			if (this.reanchorCurrentProcessIdleRetentionForUserActivity(entry, lastPresenceAt, { force: true })) {
				return "defer_reclamation";
			}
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
		const entry = this.registry.getEntry(record.taskId);
		if (!entry) return true;
		if (!isReclamationDeadlineStillCurrentForSession(record, entry.summary)) return false;
		if (!isAgentSessionRetentionDeadlineBearing(entry.summary)) return false;
		if (record.retentionAnchorKind === "agent_response_generation_stopped") {
			const lastPresenceAt = this.lastUserPresenceAtByTaskId.get(record.taskId) ?? null;
			if (lastPresenceAt !== null && lastPresenceAt > record.retentionAnchorAt) {
				return false;
			}
		}
		return true;
	}

	async stopTaskSessionForReclamation(
		taskId: string,
		options: {
			gracefulTimeoutMs?: number;
			forcefulTimeoutMs?: number;
			recheckEligibilityBeforeProcessTermination?: () => boolean;
		} = {},
	): Promise<{
		rootPid: number | null;
		rootProcessExitConfirmed: boolean;
		usedForcefulEscalation: boolean;
		abortedBeforeTermination?: boolean;
	}> {
		this.finishTrackingPromptTurn(taskId);
		const entry = this.registry.getEntry(taskId);
		const incarnationId = entry?.summary.runtimeSessionIncarnationId;
		const connection = this.connectionRuntime.getConnection(taskId);
		if (options.recheckEligibilityBeforeProcessTermination?.() === false) {
			return {
				rootPid: connection?.pid ?? null,
				rootProcessExitConfirmed: false,
				usedForcefulEscalation: false,
				abortedBeforeTermination: true,
			};
		}
		const cancelledDecisionCount = this.userDecisionBroker.cancelPendingDecisions(taskId);
		const releaseCancellationNotification = connection
			? this.trackPromptCancellationNotificationInFlight(connection)
			: () => {};
		try {
			if (connection) await connection.cancel().catch(() => null);
			if (
				this.registry.getEntry(taskId) !== entry ||
				this.connectionRuntime.getConnection(taskId) !== connection ||
				entry?.summary.runtimeSessionIncarnationId !== incarnationId
			) {
				return { rootPid: connection?.pid ?? null, rootProcessExitConfirmed: false, usedForcefulEscalation: false };
			}
			// cancel 通知跨越 await 期间用户可能已打开会话或延展待命起点：
			// 仅在尚未取消任何待答审批时才中止终止，避免留下「进程活着但原审批已被结算为 cancelled」的残缺会话。
			if (cancelledDecisionCount === 0 && options.recheckEligibilityBeforeProcessTermination?.() === false) {
				return {
					rootPid: connection?.pid ?? null,
					rootProcessExitConfirmed: false,
					usedForcefulEscalation: false,
					abortedBeforeTermination: true,
				};
			}
			const exitConfirmation = await this.connectionRuntime.stopTaskConnectionAndConfirmExit(taskId, options);
			if (entry?.questionWrite) await entry.questionWrite;
			if (
				entry &&
				this.registry.getEntry(taskId) === entry &&
				entry.summary.runtimeSessionIncarnationId === incarnationId
			) {
				this.lastUserPresenceAtByTaskId.delete(taskId);
				const facetsBeforeReclaim = resolveSessionFacets(entry.summary);
				const questionEnded =
					entry.summary.sessionTransport === "codex_app_server_subprocess" &&
					facetsBeforeReclaim.userTurnKind === "question" &&
					!this.pendingUserDecisionBroker.hasPending(taskId);
				if (facetsBeforeReclaim.turnOwner === "user") {
					const preservedLiveness =
						facetsBeforeReclaim.liveness === "interrupted" || facetsBeforeReclaim.liveness === "failed"
							? facetsBeforeReclaim.liveness
							: "exited";
					this.emitSummary(
						updateAcpSummary(entry, {
							turnOwner: "user",
							liveness: preservedLiveness,
							userTurnKind: questionEnded ? "review" : facetsBeforeReclaim.userTurnKind,
							...ACP_SUMMARY_PATCH_CLEARING_PARK_AWAITING_DISPATCHED_BACKGROUND_WORK,
							pid: null,
							reviewReason: questionEnded ? "interrupted" : entry.summary.reviewReason,
						}),
					);
				} else {
					this.emitSummary(
						updateAcpSummary(entry, {
							...deriveAcpFacetPatch("interrupted", "interrupted", {
								pid: null,
								agentId: entry.summary.agentId ?? "omp",
							}),
							...ACP_SUMMARY_PATCH_CLEARING_PARK_AWAITING_DISPATCHED_BACKGROUND_WORK,
							pid: null,
							reviewReason: "interrupted",
							interruptionEvidence: buildTaskInterruptionEvidence(entry.summary, "system_stopped"),
						}),
					);
				}
			}
			return exitConfirmation;
		} finally {
			releaseCancellationNotification();
		}
	}

	// 把一次会话回收的可审计结果写回 summary sidecar（与终端 / Cline 侧同名同义）。
	applyAgentSessionReclamationOutcome(
		taskId: string,
		outcome: RuntimeAgentSessionReclamationOutcome,
	): RuntimeTaskSessionSummary | null {
		const entry = this.registry.getEntry(taskId);
		if (!entry) {
			return null;
		}
		const summary = updateAcpSummary(entry, { agentSessionRuntimeReclamationOutcome: outcome });
		this.emitSummary(summary);
		return summary;
	}

	async clearTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null> {
		this.finishTrackingPromptTurn(taskId);
		const entry = this.registry.getEntry(taskId);
		if (!entry) {
			return null;
		}
		const agentId = entry.summary.agentId ?? "omp";
		// 与 stop 同理：清空会话前先把等人拍板的决策回掉，免得 agent 侧挂着等一个永远不会来的答复。
		this.userDecisionBroker.cancelPendingDecisions(taskId);
		this.connectionRuntime.disposeTaskConnection(taskId);
		// 会话被清空 ⇒ 旧启动参数连同旧对话一起作废，绝不能被后续的「恢复投递」拿去复活。
		this.activePreLaunchTokenByTaskId.delete(taskId);
		this.latestStartRequestByTaskId.delete(taskId);
		this.lastUserPresenceAtByTaskId.delete(taskId);
		this.registry.deleteEntry(taskId);
		// 重建一条空 entry：`/clear` 只是清空对话，这**仍然是一条 ACP 会话**，下一条消息还得走 ACP。
		// 不重建的话 getSummary 变 null，聊天端点会回落到 Cline，给一个 omp 任务起 Cline 会话。
		//
		// 代价是「账本里有 entry」不等于「这个 task 现在归 ACP 管」——通道切换必须**显式**把条目弃置，
		// 见 discardTaskSessionLedgerEntry。历史上正是漏了那一步，才让一个跑过 ACP 的 task
		// 被永久劫持 getTaskChatMessages / sendTaskChatMessage 两个端点。
		const freshEntry = this.registry.ensureEntry(taskId, agentId);
		const summary = cloneAcpSummary(freshEntry.summary);
		this.emitSummary(summary);
		return summary;
	}

	// 把这条 task 从 ACP 账本里彻底摘掉。**只**该在会话已经不归 ACP 管的时候调用——目前唯一的
	// 调用方是通道切换（omp 从 ACP 切到 TUI）。与 clearTaskSession 的区别是承重的：
	// clear 后这仍是一条 ACP 会话（重建空 entry），而切换之后它已经是一条 PTY 会话了，
	// 账本里再留着条目就会让 chat 端点继续把它当 ACP 任务分派。
	discardTaskSessionLedgerEntry(taskId: string): void {
		this.finishTrackingPromptTurn(taskId);
		this.userDecisionBroker.cancelPendingDecisions(taskId);
		this.connectionRuntime.disposeTaskConnection(taskId);
		this.activePreLaunchTokenByTaskId.delete(taskId);
		this.latestStartRequestByTaskId.delete(taskId);
		this.lastUserPresenceAtByTaskId.delete(taskId);
		this.registry.deleteEntry(taskId);
	}

	applyTaskConversationSessionMetadata(
		taskId: string,
		metadata: RuntimeTaskSessionSummary["taskConversationSessionMetadata"],
	): RuntimeTaskSessionSummary | null {
		const entry = this.registry.getEntry(taskId);
		if (!entry) return null;
		if (JSON.stringify(entry.summary.taskConversationSessionMetadata) === JSON.stringify(metadata))
			return cloneAcpSummary(entry.summary);
		const latestStartRequest = this.latestStartRequestByTaskId.get(taskId);
		if (latestStartRequest)
			this.latestStartRequestByTaskId.set(taskId, {
				...latestStartRequest,
				taskConversationSessionMetadata: metadata,
				workspaceTaskId: metadata?.workspaceTaskId,
			});
		const summary = updateAcpSummary(entry, { taskConversationSessionMetadata: metadata });
		this.emitSummary(summary);
		return summary;
	}

	applyCurrentWorkProgress(
		taskId: string,
		entries: RuntimeAgentWorkProgressEntry[],
	): RuntimeTaskSessionSummary | null {
		const entry = this.registry.getEntry(taskId);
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
		const summary = updateAcpSummary(entry, {
			agentWorkProgressEntries: preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot(
				entry.summary.agentWorkProgressEntries,
				entries,
			),
		});
		this.emitSummary(summary);
		return summary;
	}

	applyCurrentWorkPhaseGoal(
		taskId: string,
		goal: RuntimeAgentCurrentWorkPhaseGoal | null,
	): RuntimeTaskSessionSummary | null {
		const entry = this.registry.getEntry(taskId);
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
		const summary = updateAcpSummary(entry, {
			agentCurrentWorkPhaseGoal: goal,
			agentWorkProgressEntries:
				projectLegacyWorkPhaseGoalIntoExistingProgress(entry.summary, goal, Date.now()) ??
				entry.summary.agentWorkProgressEntries,
		});
		this.emitSummary(summary);
		return summary;
	}

	applyTurnCheckpoint(taskId: string, checkpoint: RuntimeTaskTurnCheckpoint): RuntimeTaskSessionSummary | null {
		const entry = this.registry.getEntry(taskId);
		if (!entry) {
			return null;
		}
		const summary = updateAcpSummary(entry, {
			previousTurnCheckpoint: entry.summary.latestTurnCheckpoint,
			latestTurnCheckpoint: checkpoint,
		});
		this.emitSummary(summary);
		return summary;
	}

	disposeAllTaskSessions(): void {
		for (const taskId of this.promptTurnAwaitingProtocolEvidenceByTaskId.keys())
			this.finishTrackingPromptTurn(taskId);
		this.connectionRuntime.disposeAllTaskConnections();
		this.inputSubmissionReadinessObservationsByTaskId.clear();
	}

	private async runPromptTurn(
		taskId: string,
		connection: AcpTaskConnection,
		promptBlocks: AcpContentBlock[],
		originalSubmittedPromptText: string,
		onPromptAcceptanceSettled?: AcceptanceListener,
		programmaticPromptSubmissionIdempotencyKey?: string,
		owningCommandExecutionId?: string,
		delivery?: PromptDelivery,
	): Promise<void> {
		const entry = this.registry.getEntry(taskId);
		const runtimeSessionIncarnationId = entry?.summary.runtimeSessionIncarnationId;
		if (!entry || !runtimeSessionIncarnationId || this.promptTurnAwaitingProtocolEvidenceByTaskId.has(taskId)) {
			onPromptAcceptanceSettled?.(false);
			return;
		}
		const pending: AcpPromptTurnAwaitingProtocolEvidence = {
			connection,
			entry,
			runtimeSessionIncarnationId,
			eventId: programmaticPromptSubmissionIdempotencyKey ?? `acp-prompt:${randomUUID()}`,
			attemptedAtMs: now(),
			originalSubmittedPromptText,
			displayText: delivery?.displayText,
			owningCommandExecutionId,
			protocolRequestStarted: false,
			accepted: false,
			cancellationRequested: false,
			confirmationTimeout: null,
			onPromptAcceptanceSettledCallbacks: onPromptAcceptanceSettled ? [onPromptAcceptanceSettled] : [],
			acceptanceOutcomeReported: false,
		};
		this.planPreviews.delete(entry);
		this.promptTurnAwaitingProtocolEvidenceByTaskId.set(taskId, pending);
		const submittedSha256 = pending.originalSubmittedPromptText
			? submittedPromptSha256(pending.originalSubmittedPromptText)
			: undefined;
		this.emitSummary(
			updateAcpSummary(entry, {
				agentConversationPromptSubmissionAcceptance: {
					status: "pending",
					attemptedAtMs: pending.attemptedAtMs,
					eventId: pending.eventId,
					nativeSessionId: connection.sessionId,
					runtimeSessionIncarnationId,
					...(submittedSha256 ? { submittedPromptSha256: submittedSha256 } : {}),
				},
			}),
		);
		pending.confirmationTimeout = setTimeout(() => {
			if (!pending.accepted && this.isPromptTurnStillCurrent(taskId, pending)) {
				this.reportPromptAcceptanceOutcome(pending, false);
				this.emitSummary(
					updateAcpSummary(entry, {
						agentConversationPromptSubmissionAcceptance: {
							status: "unconfirmed",
							attemptedAtMs: pending.attemptedAtMs,
							eventId: pending.eventId,
							nativeSessionId: connection.sessionId,
							runtimeSessionIncarnationId,
							...(submittedSha256 ? { submittedPromptSha256: submittedSha256 } : {}),
						},
					}),
				);
			}
		}, ACP_PROMPT_ACCEPTANCE_CONFIRMATION_TIMEOUT_MS);
		pending.confirmationTimeout.unref();
		try {
			let startupGuidance: string | null = null;
			const pendingStartup = this.pendingStartupGuidanceByConnection.get(connection);
			const snapshot = entry.summary.sessionSystemPromptSnapshot;
			if (pendingStartup && snapshot) {
				// 原生通道与 ACP 都在接受回执后提交启动指导的来源。
				// 角色可在连接建立后、首个真实请求前更新。模板与额外追加仍取启动时的配置。
				const context = {
					...pendingStartup.context,
					taskConversationSessionMetadata: entry.summary.taskConversationSessionMetadata,
				};
				const kanbanGuidance =
					snapshot.guidanceTemplate === null
						? null
						: renderSystemPromptTemplate(snapshot.guidanceTemplate, context);
				const generatedGuidance = renderSessionGeneratedSystemPromptGuidance(context);
				startupGuidance = combineAppendSystemPrompts(
					kanbanGuidance,
					...generatedGuidance.map(({ text }) => text),
					snapshot.extraAppend,
				);
				if (startupGuidance) {
					pending.startupGuidanceSnapshot = {
						...snapshot,
						kanbanGuidance,
						generatedGuidance,
						append: systemPromptHandedToHarness("ACP 首条用户请求", startupGuidance),
					};
				}
			} else if (
				connection.agentId !== "omp" &&
				!this.connectionsWithStartupGuidanceAlreadyAccepted.has(connection)
			) {
				const workspaceTaskId = entry.summary.taskConversationSessionMetadata?.workspaceTaskId ?? taskId;
				startupGuidance = combineAppendSystemPrompts(
					resolveTaskSessionAppendSystemPrompt(workspaceTaskId, entry.summary.workspacePath ?? ""),
					entry.summary.taskConversationSessionMetadata?.taskConversationSessionRole === "task_collaborator"
						? renderTaskCollaborationSessionResponsibilityGuidance(workspaceTaskId, taskId)
						: null,
				);
			}
			let blocksForProtocolRequest = promptBlocks;
			if (startupGuidance) {
				const [firstBlock, ...remainingBlocks] = promptBlocks;
				blocksForProtocolRequest =
					firstBlock?.type === "text"
						? [{ ...firstBlock, text: `${startupGuidance}\n\n${firstBlock.text}` }, ...remainingBlocks]
						: [{ type: "text", text: startupGuidance }, ...promptBlocks];
			}
			// 空会话的首条普通、排队或程序消息也可能携带启动指导。把摘要交回原登记者，不能重复建单。
			const startupWireSha256 =
				startupGuidance && blocksForProtocolRequest[0]?.type === "text"
					? submittedPromptSha256(blocksForProtocolRequest[0].text.replace(/\r\n?/gu, "\n"))
					: undefined;
			if (startupWireSha256) delivery?.onStartupWireSha256?.(startupWireSha256);
			// 其余消息已由统一出口或问答协调器登记；无 observer 的首发在协议调用前登记。
			if (
				!onPromptAcceptanceSettled &&
				!programmaticPromptSubmissionIdempotencyKey &&
				this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment
			) {
				const { handle } = await beginManagedTaskPromptDelivery({
					workspaceId: this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment.workspaceId,
					taskId,
					workspaceTaskId: entry.summary.taskConversationSessionMetadata?.workspaceTaskId,
					text: originalSubmittedPromptText,
					startupWireSha256,
					origin: { messageType: "session_startup", sourceLabel: "ACP 初始提示" },
					deliveryStrategy: "session_startup",
					summary: entry.summary,
					imageAttachments: promptBlocks.filter((block) => block.type === "image"),
				});
				// 登记跨越 await；取消或失效时只结算明确取消，不再挂通用结束回调。
				if (pending.cancellationRequested || !this.isPromptTurnStillCurrent(taskId, pending)) {
					settleManagedTaskPromptDeliveryWithoutBlocking(handle, {
						status: "delivery_failed",
						reason: "cancelled_before_delivery",
					});
					return;
				}
				pending.onPromptAcceptanceSettledCallbacks.push((accepted, nativeInputAcceptance) =>
					settleManagedTaskPromptDeliveryWithoutBlocking(
						handle,
						accepted
							? {
									status: "delivered_and_submit_confirmed",
									reason: null,
									...(nativeInputAcceptance ? { nativeInputAcceptance } : {}),
								}
							: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
					),
				);
			}
			// 开启新一轮 prompt 前清理上一轮残留的已取消工具 ID，避免误带入新回合的 activeBackgroundWork。
			if (entry.inFlightToolCallIds.size > 0) {
				entry.inFlightToolCallIds.clear();
			}
			pending.protocolRequestStarted = true;
			const response =
				getNativeChatTransport(connection.agentId) !== null
					? await connection.prompt(blocksForProtocolRequest, {
							eventId: pending.eventId,
							approvedPlanVersion: delivery?.approvedPlanVersion,
							queued: delivery
								? delivery.programmatic || delivery.humanQueuedAt !== undefined
								: !!programmaticPromptSubmissionIdempotencyKey,
							humanQueuedAt: delivery?.humanQueuedAt,
							assertCurrent: () => {
								if (pending.cancellationRequested || !this.isPromptTurnStillCurrent(taskId, pending))
									throw new Error("原生投递已取消或失效。");
							},
							accepted: (nativeUserMessageId) => {
								if (this.isPromptTurnStillCurrent(taskId, pending))
									this.confirmPromptAcceptedFromProtocolEvidence(taskId, nativeUserMessageId);
							},
						})
					: await connection.prompt(blocksForProtocolRequest);
			if (pending.cancellationRequested || !this.isPromptTurnStillCurrent(taskId, pending)) {
				// 仅在仍属当前同一连接与代次的显式取消请求收尾时清理工具 ID；旧连接的迟到响应绝不抹掉新连接在途工具。
				if (
					pending.cancellationRequested &&
					this.registry.getEntry(taskId) === entry &&
					entry.summary.runtimeSessionIncarnationId === pending.runtimeSessionIncarnationId &&
					this.connectionRuntime.getConnection(taskId) === pending.connection &&
					(entry.inFlightToolCallIds.size > 0 || entry.summary.activeBackgroundWork !== null)
				) {
					entry.inFlightToolCallIds.clear();
					if (entry.summary.activeBackgroundWork) {
						this.emitSummary(updateAcpSummary(entry, { activeBackgroundWork: null }));
					}
				}
				return;
			}
			if (!this.requiresExplicitPromptReceipt(connection.agentId))
				this.confirmPromptAcceptedFromProtocolEvidence(taskId);
			if (!this.isPromptTurnStillCurrent(taskId, pending)) return;
			const context = this.buildUpdateContextForStillLiveConnection(taskId, connection);
			if (context) this.emitSummary(applyAcpPromptTurnCompletion(context, response.stopReason));
		} catch (error) {
			if (pending.cancellationRequested || !this.isPromptTurnStillCurrent(taskId, pending)) {
				if (
					pending.cancellationRequested &&
					this.registry.getEntry(taskId) === entry &&
					entry.summary.runtimeSessionIncarnationId === pending.runtimeSessionIncarnationId &&
					this.connectionRuntime.getConnection(taskId) === pending.connection &&
					(entry.inFlightToolCallIds.size > 0 || entry.summary.activeBackgroundWork !== null)
				) {
					entry.inFlightToolCallIds.clear();
					if (entry.summary.activeBackgroundWork) {
						this.emitSummary(updateAcpSummary(entry, { activeBackgroundWork: null }));
					}
				}
				return;
			}
			if (!pending.accepted && !connection.hasPendingPlanExecution?.())
				this.emitSummary(
					updateAcpSummary(entry, {
						agentConversationPromptSubmissionAcceptance: {
							status: "unconfirmed",
							attemptedAtMs: pending.attemptedAtMs,
							eventId: pending.eventId,
							nativeSessionId: connection.sessionId,
							runtimeSessionIncarnationId,
						},
					}),
				);
			this.emitSummary(this.recordTaskFailure(taskId, connection.agentId, error, "turn_failed"));
		} finally {
			if (this.promptTurnAwaitingProtocolEvidenceByTaskId.get(taskId) === pending) {
				const offerReceipt =
					this.requiresExplicitPromptReceipt(connection.agentId) && this.isPromptTurnStillCurrent(taskId, pending);
				this.finishTrackingPromptTurn(taskId);
				if (
					this.connectionRuntime.getConnection(taskId) === connection &&
					(!pending.cancellationRequested || offerReceipt)
				)
					connection.notifyReadyForInput?.();
			}
		}
	}

	private isPromptTurnStillCurrent(taskId: string, pending: AcpPromptTurnAwaitingProtocolEvidence): boolean {
		return (
			this.promptTurnAwaitingProtocolEvidenceByTaskId.get(taskId) === pending &&
			this.registry.getEntry(taskId) === pending.entry &&
			pending.entry.summary.runtimeSessionIncarnationId === pending.runtimeSessionIncarnationId &&
			this.connectionRuntime.getConnection(taskId) === pending.connection &&
			pending.entry.summary.agentNativeConversationSessionIdentity?.nativeSessionId === pending.connection.sessionId
		);
	}

	private confirmPromptAcceptedFromProtocolEvidence(taskId: string, nativeUserMessageId?: string): void {
		const pending = this.promptTurnAwaitingProtocolEvidenceByTaskId.get(taskId);
		if (
			!pending ||
			!pending.protocolRequestStarted ||
			pending.accepted ||
			pending.cancellationRequested ||
			!this.isPromptTurnStillCurrent(taskId, pending)
		)
			return;
		pending.accepted = true;
		this.connectionsWithStartupGuidanceAlreadyAccepted.add(pending.connection);
		const startupGuidance = this.pendingStartupGuidanceByConnection.get(pending.connection);
		this.pendingStartupGuidanceByConnection.delete(pending.connection);
		const startupSnapshot = pending.startupGuidanceSnapshot;
		if (startupSnapshot) startupGuidance?.commitRelations?.();

		if (pending.confirmationTimeout) clearTimeout(pending.confirmationTimeout);
		pending.confirmationTimeout = null;
		const confirmedAtMs = now();
		this.releaseParkAfterAcceptedPrompt(taskId, pending.owningCommandExecutionId);
		// Codex 的问题可在 turn/start 回执落盘期间到达。补记接受证据不能覆盖已交给用户的回合。
		const kind = resolveSessionFacets(pending.entry.summary).userTurnKind;
		const awaitingNativeDecision =
			pending.entry.summary.sessionTransport === "codex_app_server_subprocess" &&
			this.pendingUserDecisionBroker.hasPending(taskId) &&
			(kind === "question" || kind === "permission");
		this.emitSummary(
			updateAcpSummary(pending.entry, {
				...(awaitingNativeDecision
					? {}
					: deriveAcpFacetPatch("running", null, {
							pid: pending.connection.pid,
							agentId: pending.connection.agentId,
						})),
				...(pending.entry.projection ? { warningMessage: null, interruptionEvidence: null } : {}),
				...(startupSnapshot ? { sessionSystemPromptSnapshot: startupSnapshot } : {}),
				reviewReason: awaitingNativeDecision ? pending.entry.summary.reviewReason : null,
				agentCurrentWorkPhaseGoalInvalidatedAt: confirmedAtMs,
				...(pending.entry.summary.taskConversationSessionMetadata
					? {
							taskConversationSessionMetadata: {
								...pending.entry.summary.taskConversationSessionMetadata,
								latestUserMessagePreview:
									(pending.displayText ?? pending.originalSubmittedPromptText).trim() || null,
							},
						}
					: {}),
				agentConversationPromptSubmissionAcceptance: {
					status: "accepted",
					attemptedAtMs: pending.attemptedAtMs,
					confirmedAtMs,
					eventId: pending.eventId,
					nativeSessionId: pending.connection.sessionId,
					runtimeSessionIncarnationId: pending.runtimeSessionIncarnationId,
					...(pending.originalSubmittedPromptText
						? { submittedPromptSha256: submittedPromptSha256(pending.originalSubmittedPromptText) }
						: {}),
				},
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: confirmedAtMs,
					activityKind: "accepted_user_input",
					evidenceKind: "native_user_prompt_acceptance",
					eventId: pending.eventId,
					nativeSessionId: pending.connection.sessionId,
				},
				lastAgentConversationPromptCacheReferenceObservation: {
					observedAtMs: pending.attemptedAtMs,
					evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
				},
			}),
		);
		const workspaceId = this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment?.workspaceId;
		if (workspaceId && startupSnapshot) {
			void persistHandedToHarnessSystemPromptSnapshot(workspaceId, pending.entry.summary).catch((error: unknown) =>
				logTuiFreezeWarning(
					`ACP 启动提示词证据持久化失败 taskId=${taskId}：${redactSecretShapedSubstringsInCommandLineText(String(error))}`,
				),
			);
		}
		this.reportPromptAcceptanceOutcome(pending, true, nativeUserMessageId);
		this.userPromptSubmittedListener?.(taskId, pending.originalSubmittedPromptText);
	}

	private trackPromptCancellationNotificationInFlight(connection: AcpTaskConnection): () => void {
		this.inFlightPromptCancellationNotificationCountByConnection.set(
			connection,
			(this.inFlightPromptCancellationNotificationCountByConnection.get(connection) ?? 0) + 1,
		);
		return () => {
			const remainingNotifications =
				(this.inFlightPromptCancellationNotificationCountByConnection.get(connection) ?? 1) - 1;
			if (remainingNotifications === 0)
				this.inFlightPromptCancellationNotificationCountByConnection.delete(connection);
			else this.inFlightPromptCancellationNotificationCountByConnection.set(connection, remainingNotifications);
		};
	}

	private markPromptTurnCancellationRequested(taskId: string): void {
		const pending = this.promptTurnAwaitingProtocolEvidenceByTaskId.get(taskId);
		if (!pending) return;
		// session/cancel 只是一条通知：保留旧 prompt 的唯一归属，直到请求结算或连接关闭。
		// 取消后的输出和迟到成功响应也不能把已报未知的投递重新确认成已接受。
		pending.cancellationRequested = true;
		this.settleUnconfirmedPromptAcceptance(taskId, pending);
	}

	private finishTrackingPromptTurn(taskId: string): void {
		const pending = this.promptTurnAwaitingProtocolEvidenceByTaskId.get(taskId);
		this.promptTurnAwaitingProtocolEvidenceByTaskId.delete(taskId);
		if (pending) this.settleUnconfirmedPromptAcceptance(taskId, pending);
	}

	private settleUnconfirmedPromptAcceptance(taskId: string, pending: AcpPromptTurnAwaitingProtocolEvidence): void {
		if (pending.confirmationTimeout) clearTimeout(pending.confirmationTimeout);
		pending.confirmationTimeout = null;
		if (!pending.accepted) this.reportPromptAcceptanceOutcome(pending, false);
		if (pending.connection.hasPendingPlanExecution?.()) return;
		if (
			!pending.accepted &&
			this.registry.getEntry(taskId) === pending.entry &&
			pending.entry.summary.runtimeSessionIncarnationId === pending.runtimeSessionIncarnationId &&
			pending.entry.summary.agentConversationPromptSubmissionAcceptance?.status === "pending"
		) {
			this.emitSummary(
				updateAcpSummary(pending.entry, {
					agentConversationPromptSubmissionAcceptance: {
						status: "unconfirmed",
						attemptedAtMs: pending.attemptedAtMs,
						eventId: pending.eventId,
						nativeSessionId: pending.connection.sessionId,
						runtimeSessionIncarnationId: pending.runtimeSessionIncarnationId,
					},
				}),
			);
		}
	}

	private reportPromptAcceptanceOutcome(
		pending: AcpPromptTurnAwaitingProtocolEvidence,
		accepted: boolean,
		nativeUserMessageId?: string,
	): void {
		if (pending.acceptanceOutcomeReported) return;
		pending.acceptanceOutcomeReported = true;
		for (const listener of pending.onPromptAcceptanceSettledCallbacks) {
			if (accepted && nativeUserMessageId)
				listener(true, { nativeSessionId: pending.connection.sessionId, eventId: nativeUserMessageId });
			else listener(accepted);
		}
	}

	// 仅当账本里那条连接仍是发起本回合的同一条时才给出上下文。
	private buildUpdateContextForStillLiveConnection(
		taskId: string,
		connection: AcpTaskConnection,
	): AcpSessionUpdateContext | null {
		if (this.connectionRuntime.getConnection(taskId) !== connection) {
			return null;
		}
		return this.buildUpdateContext(taskId);
	}

	private recordTaskFailure(
		taskId: string,
		agentId: RuntimeAgentId,
		error: unknown,
		fallback: "startup_failed" | "turn_failed",
	): RuntimeTaskSessionSummary {
		const entry = this.registry.ensureEntry(taskId, agentId);
		const message = error instanceof Error ? error.message : String(error);
		// enrichAcpStartupError 会在固定的启动说明后附上累计 stderr。不要把无关日志当作启动原因。
		const requiresLogin =
			fallback === "startup_failed" &&
			/^[\w./-]+ requires authentication before it can start an ACP session\./u.test(message);
		const reason = requiresLogin
			? message.split("\n\n", 1)[0]
			: fallback === "startup_failed" && /^Failed to start the [\w./-]+ ACP session:/u.test(message)
				? message.split(/\n\n[\w./-]+ stderr:\n/u, 1)[0]
				: message;
		const kind = requiresLogin ? "authentication" : (classifyTaskInterruptionError(reason) ?? fallback);
		// 失败可能附带整个请求。告警槽会随摘要广播，错误正文只允许在单卡详情中按需查证。
		const warningMessage =
			error instanceof CodexNativeInteractionError
				? error.message
				: isLocalNativeChatSession(entry.summary)
					? /登录|订阅|路由|API Key|账号/.test(message)
						? (nativeChatLoginWarning(entry.summary.agentId) ?? "请在运行设备核验本人订阅。")
						: `${entry.summary.agentId === "codex" ? "Codex" : entry.summary.agentId === "claude" ? "Claude Code" : "Antigravity"} 对话 ${taskInterruptionLabels[kind]}`
					: `ACP ${taskInterruptionLabels[kind]}`;
		this.emitMessage(
			taskId,
			appendAcpMessage(
				entry,
				createAcpMessage(taskId, "system", warningMessage, { messageKind: "error", source: "acp" }),
			),
		);
		// 原生回合失败不等于宿主已退出。保留连接与停止入口，真正关闭时另由 onConnectionClosed 交还。
		const connectedPid =
			fallback === "turn_failed" && entry.projection
				? (this.connectionRuntime.getConnection(taskId)?.pid ?? null)
				: null;
		const summary = updateAcpSummary(entry, {
			...deriveAcpFacetPatch(
				connectedPid === null ? "failed" : "awaiting_review",
				"error",
				{ pid: connectedPid, agentId },
				"error",
			),
			...(isLocalNativeChatSession(entry.summary) &&
			fallback === "startup_failed" &&
			!entry.summary.agentNativeConversationSessionIdentity
				? { startedAt: null }
				: {}),
			interruptionEvidence: buildTaskInterruptionEvidence(entry.summary, kind),
			...ACP_SUMMARY_PATCH_CLEARING_PARK_AWAITING_DISPATCHED_BACKGROUND_WORK,
			agentId,
			exitCode: null,
			agentTurnFailureReportedByHarness: null,
			pid: connectedPid,
			reviewReason: "error",
			warningMessage,
		});
		recordTaskInterruptionFailureMessage(
			this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment?.workspaceId,
			summary,
			reason,
		);
		return summary;
	}

	// ACP 子进程自己退出（非零退出码或被信号杀死）时，把 stderr 尾部写进与 PTY 会话同一个 journal 通道。
	// 此前它只作为 system 消息追加进内存里的聊天记录，runtime 一重启就没了。
	private recordAbnormalSelfExitDiagnosticEvidence(
		taskId: string,
		context: AcpSessionUpdateContext,
		detail: AcpConnectionClosedDetail,
		stderr: string | null,
	): void {
		if (detail.exitCode === 0 && detail.terminationSignal === null) return;
		const summary = context.entry.summary;
		appendDiagnosticEventToRotatingJsonlJournal("task-session-abnormal-exit", {
			taskId,
			agentId: context.agentId,
			priorInterruptionObservedAtMs: currentTaskInterruptionEvidence(summary)?.observedAtMs ?? null,
			sessionTransport: summary.sessionTransport ?? "acp_stdio_subprocess",
			workspaceId: this.kanbanWorkspaceIdentityForTaskAgentSessionEnvironment?.workspaceId ?? null,
			workspacePath: summary.workspacePath ?? null,
			runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
			agentNativeConversationSessionIdentity: summary.agentNativeConversationSessionIdentity
				? { ...summary.agentNativeConversationSessionIdentity }
				: null,
			pid: context.pid ?? null,
			exitCode: detail.exitCode,
			signal: detail.terminationSignal,
			stderrTailText: stderr?.slice(-16_000) ?? null,
		});
	}

	private buildUpdateContext(taskId: string): AcpSessionUpdateContext | null {
		const entry = this.registry.getEntry(taskId);
		if (!entry) {
			return null;
		}
		const connection = this.connectionRuntime.getConnection(taskId);
		return {
			taskId,
			agentId: connection?.agentId ?? entry.summary.agentId ?? "omp",
			pid: connection?.pid ?? entry.summary.pid,
			entry,
			isReplayingPersistedConversationHistory:
				this.connectionRuntime.isReplayingPersistedConversationHistory(taskId),
			emitSummary: (summary) => {
				this.emitSummary(summary);
			},
			emitMessage: (message) => {
				this.emitMessage(taskId, message);
			},
		};
	}

	private emitSummary(summary: RuntimeTaskSessionSummary): void {
		this.registry.emitSummary(summary);
	}

	private emitMessage(taskId: string, message: AcpTaskMessage): void {
		const current = this.registry.getEntry(taskId);
		if (current?.projection) current.projection.sequence++;
		if (current?.projection || isLocalNativeChatSession(current?.summary)) {
			const entry = this.registry.getEntry(taskId);
			if (entry)
				message =
					replaceAcpMessage(entry, message.id, (stored) => ({
						...stored,
						...(entry.projection ? { projection: { ...entry.projection } } : {}),
						meta: {
							...stored.meta,
							source:
								current?.summary.agentId === "claude"
									? "claude_agent_sdk"
									: current?.summary.agentId === "antigravity"
										? "acp"
										: "codex_app_server",
						},
					})) ?? message;
		}
		this.registry.emitMessage(taskId, message);
	}
}

export function buildAcpPromptBlocks(text: string, images?: RuntimeTaskImage[]): AcpContentBlock[] {
	const blocks: AcpContentBlock[] = [];
	const trimmed = text.trim();
	if (trimmed) {
		blocks.push({ type: "text", text });
	}
	for (const image of images ?? []) {
		blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
	}
	if (blocks.length === 0) {
		blocks.push({ type: "text", text: "" });
	}
	return blocks;
}

// 只有「退出码 0 且没被信号杀掉」才算正常收场。被信号杀死时退出码是 null，
// 若只看退出码就会把「进程被外部干掉」读成「agent 正常干完了」。
function buildAgentTerminationDiagnostic(
	detail: AcpConnectionClosedDetail,
	trimmedStderrDiagnostics: string,
): string | null {
	if (detail.terminationSignal !== null) {
		return appendStderrDiagnostics(
			`The agent process was terminated by signal ${detail.terminationSignal}.`,
			trimmedStderrDiagnostics,
		);
	}
	if (detail.exitCode === 0) {
		return null;
	}
	if (detail.exitCode === null) {
		return appendStderrDiagnostics("The agent process exited unexpectedly.", trimmedStderrDiagnostics);
	}
	return appendStderrDiagnostics(`The agent process exited with code ${detail.exitCode}.`, trimmedStderrDiagnostics);
}

function appendStderrDiagnostics(baseMessage: string, trimmedStderrDiagnostics: string): string {
	return trimmedStderrDiagnostics ? `${baseMessage}\n\n${trimmedStderrDiagnostics}` : baseMessage;
}

export function createAcpTaskSessionService(
	kanbanWorkspaceIdentityForTaskAgentSessionEnvironment: {
		workspaceId: string;
		workspaceRepositoryPath: string;
	} | null = null,
): AcpTaskSessionService {
	return new AcpTaskSessionService(kanbanWorkspaceIdentityForTaskAgentSessionEnvironment);
}

export type { AcpTaskSessionEntry };

// 只接受真正处理当前 prompt 的协议活动；模式、usage、plan 元数据及 user 历史回声均不构成证明。
function isAcpProtocolUpdateEvidenceOfPromptProcessing(
	notification: AcpSessionNotification,
	entry: AcpTaskSessionEntry,
): boolean {
	const update = notification.update;
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
		case "agent_thought_chunk":
			return update.content.type === "text" ? update.content.text.length > 0 : true;
		case "tool_call":
		case "tool_call_update":
			return Boolean(update.toolCallId) && !entry.toolMessageIdByToolCallId.has(update.toolCallId);
		default:
			return false;
	}
}
