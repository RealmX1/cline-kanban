import { unwrapClaudeCodePastedContentWrappers } from "../agent-session-history/claude-code-pasted-content-wrapper-unwrapping";
import { isCodexConversationWithoutPersistedTranscript } from "../commands/hook-events/agent-native-conversation-session-identity-extraction";
import { resolveRuntimeAgentSessionTransportFromSummary } from "../core/agent-catalog";
import { projectUniqueNativeInProgressWorkPhaseGoal } from "../core/agent-current-work-phase-goal";
import {
	classifyAgentTurnFailureType,
	readUsageLimitFailureOfCurrentAgentProcess,
	USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS,
} from "../core/agent-turn-failure-reported-by-harness";
import type {
	RuntimeHookIngestRequest,
	RuntimeHookIngestResponse,
	RuntimeTaskSessionSummary,
	RuntimeTaskSessionUserTurnKind,
	RuntimeTaskTurnCheckpoint,
} from "../core/api-contract";
import { runtimeHookIngestResponseSchema } from "../core/api-contract";
import { parseHookIngestRequest } from "../core/api-validation";
import { isCodexNativeConversationRewindSignal } from "../core/codex-native-direct-input-readiness";
import {
	formatDeferredHarnessGeneratedPromptsAsAdditionalContext,
	isClaudeHarnessGeneratedTaskNotificationPrompt,
	isTaskNotificationOrphanedByPreviousAgentSessionIncarnation,
} from "../core/harness-generated-restoration-prompt";
import { classifyHookUserTurnKind } from "../core/harness-user-turn-kind-collection";
import { HOME_AGENT_RETIRED_EXECUTION_ERROR, isHomeAgentSessionId } from "../core/home-agent-session";
import { classifyHookEventAsMainAgentConversationModelRequestDispatch } from "../core/main-agent-conversation-model-request-dispatch-hook-event-classification";
import { resolveHookReviewLifecyclePromptSubmissionOrdering } from "../core/recoverable-hook-review-lifecycle-event";
import {
	canObserveCompletedAgentTurnForCurrentUnacceptedPromptSubmission,
	isParkedAwaitingDispatchedBackgroundWork,
	isTaskConversationSessionWithoutTaskLifecycleAuthority,
	resolveSessionFacets,
} from "../core/session-activity";
import { logAgentSessionRetentionWarning } from "../diagnostics/agent-session-retention-logger";
import { recordHookIngestToolCallAndHookCliResourceUsageToJournal } from "../diagnostics/hook-ingest-tool-call-and-hook-cli-resource-usage-journal-recorder";
import { logUserTurnKindCapture } from "../diagnostics/user-turn-kind-logger";
import type { NotificationAssessmentInput } from "../notifications/notification-assessment-service";
import { getNotificationLifecycleArchive } from "../notifications/notification-lifecycle-archive";
import {
	captureNotificationSignal,
	recordNotificationSignalDecision,
} from "../notifications/notification-signal-capture";
import type { PromptDraftUsageSubmission } from "../server/prompt-draft-usage-service";
import {
	recordAgentRaisedPendingUserDecision,
	resolveAgentRaisedUserQuestionFromAgentTerminal,
} from "../state/agent-raised-pending-user-decision-store";
import { captureTaskMainSessionHandoverReportNativeIdentity } from "../state/capture-task-main-session-handover-report-native-identity";
import { confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks } from "../state/confirm-task-main-session-handover-input-after-correlated-processing-hooks";
import { assertWorkspaceHasNotBeenConsolidated } from "../state/duplicate-project-consolidation-status";
import type {
	RecoverableHookReviewLifecycleApplication,
	RecoverableHookReviewLifecycleApplicationBoundary,
	RecoverableHookReviewLifecycleEventDeliveries,
} from "../state/recoverable-hook-review-lifecycle-event-deliveries";
import {
	consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration,
	deferHarnessGeneratedPromptDuringAgentSessionRestoration,
} from "../state/restoration-deferred-harness-generated-prompt-store";
import {
	persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId,
	resolveRegisteredWorkspaceScopeByIdWithoutGitProbe,
} from "../state/workspace-state";
import { readClaudeNativeTaskListCurrentWorkPhaseGoal } from "../terminal/claude-native-task-list-current-work-phase-goal-projection";
import { readClaudeNativeTaskListFullSnapshot } from "../terminal/claude-native-task-list-full-snapshot-reader";
import type { TerminalSessionManager } from "../terminal/session-manager";
import { captureTaskTurnCheckpoint } from "../workspace/turn-checkpoints";
import type { RuntimeTrpcContext } from "./app-router";
import { canTransitionTaskForHookEvent } from "./hook-event-task-transition-gate";

export interface CreateHooksApiDependencies {
	beforeContextCompaction?: (
		workspaceId: string,
		summary: RuntimeTaskSessionSummary,
		request: RuntimeHookIngestRequest,
		replayed: boolean,
	) => Promise<void>;
	recoverableHookReviewLifecycleEventDeliveries?: RecoverableHookReviewLifecycleEventDeliveries;
	resolveCurrentTaskConversationSessionSummaryForLifecycle?: (
		workspaceId: string,
		summary: RuntimeTaskSessionSummary,
	) => Promise<RuntimeTaskSessionSummary>;
	notifyPromptDraftUserPromptSubmitted?: (input: PromptDraftUsageSubmission) => void;
	persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId?: typeof persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId;
	getWorkspacePathById: (workspaceId: string) => string | null;
	ensureTerminalManagerForWorkspace: (workspaceId: string, repoPath: string) => Promise<TerminalSessionManager>;
	broadcastRuntimeWorkspaceStateUpdated: (workspaceId: string, workspacePath: string) => Promise<void> | void;
	broadcastTaskReadyForReview: (
		workspaceId: string,
		taskId: string,
		userTurnKind: RuntimeTaskSessionUserTurnKind,
		evidence?: Pick<
			NotificationAssessmentInput,
			"candidateId" | "summary" | "finalMessage" | "agentEventDeliveredLateToRuntimeByMilliseconds"
		>,
	) => void;
	captureTaskTurnCheckpoint?: (input: {
		cwd: string;
		taskId: string;
		turn: number;
	}) => Promise<RuntimeTaskTurnCheckpoint>;
	// exploration thread graph 维护的 Stop 边沿出口（B.2）。可选：未接线时整条链路静默缺席，
	// hook 行为零差异。绝不返回 Promise——判图会 fork 一个分身，不能压进 hook 的响应关键路径。
	notifyExplorationThreadGraphAgentTurnStopped?: (input: { workspaceId: string; explorationId: string }) => void;
	recordAgentRaisedPendingUserDecision?: typeof recordAgentRaisedPendingUserDecision;
	resolveAgentRaisedUserQuestionFromAgentTerminal?: typeof resolveAgentRaisedUserQuestionFromAgentTerminal;
	deferHarnessGeneratedPromptDuringAgentSessionRestoration?: typeof deferHarnessGeneratedPromptDuringAgentSessionRestoration;
	consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration?: typeof consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration;
	// agent session PTY host 模式：runtime 缺席期间该会话的 hook 事件存在 host 的 spool 里。直投的事件必须排在
	// 它们之后应用（否则晚到的旧 Stop 会盖掉新的 UserPromptSubmit）。spool 自身的重放实例不传它。
	drainPendingHookSpoolEntriesBeforeDirectHookIngest?: (workspaceId: string, taskId: string) => Promise<void>;
	// 只有 spool 重放实例为 true：通知候选的决策日志据此记下「这条是从 spool 排空进来的」。
	ingestsHookEventsReplayedFromAgentSessionPtyHostSpool?: boolean;
}

// 把 hook 携带的白名单决策 payload 投影成 durable 记录。二者互斥，且**没有 plan_review**——
// 计划审批不做 carry-forward，它在 store 的 decisionKind 枚举里根本不存在（类型层面杜绝冒充）。
async function recordAgentRaisedPendingUserDecisionFromHookIngest(input: {
	workspaceId: string;
	taskId: string;
	summary: RuntimeTaskSessionSummary;
	body: RuntimeHookIngestRequest;
	recordDecision: typeof recordAgentRaisedPendingUserDecision;
	// 提问真实发生的时刻：hook 的捕获时刻（spool 晚送达时早于此刻）。
	askedAt: number;
}): Promise<void> {
	const { workspaceId, taskId, summary, body, recordDecision } = input;
	const agentId = summary.agentId;
	if (agentId === null) {
		return;
	}
	const shared = {
		workspaceTaskId: summary.taskConversationSessionMetadata?.workspaceTaskId,
		taskId,
		workspaceId,
		agentId,
		// 快照的是**这条会话当刻在用的通道**，不是该 agent 的默认通道：omp 可在 TUI ⇄ ACP 之间切换，
		// 按 agentId 派生会把决策按错误的通道投递回去。
		sessionTransport: resolveRuntimeAgentSessionTransportFromSummary(summary),
		askedAt: input.askedAt,
		graceDeadlineAt: summary.agentSessionRuntimeReclamationEligibleAt ?? null,
		originRuntimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
		originTurnSequence: summary.agentResponseGenerationTurnSequence ?? 0,
	};
	const question = body.agentRaisedUserQuestion;
	if (question) {
		await recordDecision(workspaceId, {
			...shared,
			decisionId: `${taskId}:${question.decisionSourceId}`,
			decisionKind: "ordinary_user_question",
			questionMarkdown: question.questionMarkdown,
			options: question.options,
			allowsFreeformAnswer: question.allowsFreeformAnswer,
			orderedQuestions: question.orderedQuestions,
			nativeConversationSessionId:
				question.nativeConversationSessionId ??
				(summary.agentNativeConversationSessionIdentity?.sourceAgentId === agentId
					? summary.agentNativeConversationSessionIdentity.nativeSessionId
					: undefined),
			sourceHarnessSignal:
				body.metadata?.source === "codex"
					? "codex:request_user_input"
					: `${body.metadata?.source ?? "unknown"}:AskUserQuestion`,
		});
		return;
	}
	const permission = body.agentRaisedToolPermission;
	if (permission) {
		await recordDecision(workspaceId, {
			...shared,
			decisionId: `${taskId}:${permission.decisionSourceId}`,
			decisionKind: "tool_permission_request",
			// 只渲染工具名与参数摘要——参数正文可能含命令行 / 路径 / 密钥，绝不落盘。
			questionMarkdown: permission.toolInputSummary
				? `agent 请求使用工具 \`${permission.toolName}\`\n\n${permission.toolInputSummary}`
				: `agent 请求使用工具 \`${permission.toolName}\``,
			options: [
				{ optionId: "allow", label: "允许" },
				{ optionId: "deny", label: "拒绝" },
			],
			allowsFreeformAnswer: true,
			orderedQuestions: [
				{
					decisionQuestionId: "question-0",
					headerMarkdown: "工具授权",
					questionMarkdown: permission.toolInputSummary
						? `agent 请求使用工具 \`${permission.toolName}\`\n\n${permission.toolInputSummary}`
						: `agent 请求使用工具 \`${permission.toolName}\``,
					selectionMode: "single",
					options: [
						{ optionId: "allow", label: "允许" },
						{ optionId: "deny", label: "拒绝" },
					],
					allowsFreeformAnswer: true,
				},
			],
			sourceHarnessSignal: `${body.metadata?.source ?? "unknown"}:PermissionRequest`,
		});
	}
}

// 同一幂等 key 的投递正在处理中（CLI 超时后的重试赶上了首投、或 spool 重放赶上了直投）：后到的等先到的结果，
// 绝不并行应用两次。key 是每次 hooks CLI 调用生成的 uuid，跨 workspace 也不会撞。
const hookIngestResponsesInFlightByDeliveryIdempotencyKey = new Map<string, Promise<RuntimeHookIngestResponse>>();

// 触限已经通知过、之后还没有正常完成过一轮的会话进程。等待恢复期间，后台任务的完成通知会一次次唤醒 Claude、每次都立刻
// 再触限，用户只需要知道一次。必须放在模块级：运行时为每个请求新建一个 hooksApi。
const usageLimitNotifiedAtMsBySessionProcess = new Map<string, number>();

// 事件真实发生的时刻：hooks CLI 带来的捕获时刻，晚于送达时刻的按送达时刻截断（不信任跑到未来的时钟）。
// 旧 CLI 不带时返回 null，各写点退回各自的「此刻」，行为与之前一致。
function resolveHookEventObservedAtEpochMs(
	body: RuntimeHookIngestRequest,
	hookIngestReceivedAtEpochMs: number,
): number | null {
	if (body.hookEventCapturedAtEpochMs === undefined) {
		return null;
	}
	return Math.min(body.hookEventCapturedAtEpochMs, hookIngestReceivedAtEpochMs);
}

// Claude 的 UserPromptSubmit `prompt` 与转录 user 记录带同一层粘贴包装；两侧必须同口径还原，
// 否则 hook 候选的 sha 与程序化回执、转录接受证据各说各话（卡片显示已接受、Queue 却记失败）。
// 在入口处一次还原，下游的通知判断、暂存、候选登记都只看见用户实际提交的文字。
function withClaudeCodePastedContentWrappersRemovedFromSubmittedPrompt(
	body: RuntimeHookIngestRequest,
): RuntimeHookIngestRequest {
	if (body.submittedPromptText === undefined || body.metadata?.source?.trim().toLowerCase() !== "claude") return body;
	const submittedPromptText = unwrapClaudeCodePastedContentWrappers(body.submittedPromptText);
	return submittedPromptText === body.submittedPromptText ? body : { ...body, submittedPromptText };
}

export function createHooksApi(deps: CreateHooksApiDependencies): RuntimeTrpcContext["hooksApi"] & {
	ingestRecoverableLifecycleEvent: RecoverableHookReviewLifecycleApplication;
} {
	const latestClaudeNativeTaskListProjectionRequestByConversation = new Map<
		string,
		{ observedAt: number; token: symbol }
	>();
	const persistNativeConversationIdentity =
		deps.persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId ??
		persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId;
	const checkpointCapture = deps.captureTaskTurnCheckpoint ?? captureTaskTurnCheckpoint;
	const pendingUserDecisionRecord = deps.recordAgentRaisedPendingUserDecision ?? recordAgentRaisedPendingUserDecision;
	const pendingUserDecisionResolveFromAgentTerminal =
		deps.resolveAgentRaisedUserQuestionFromAgentTerminal ?? resolveAgentRaisedUserQuestionFromAgentTerminal;
	const restorationHarnessPromptDefer =
		deps.deferHarnessGeneratedPromptDuringAgentSessionRestoration ??
		deferHarnessGeneratedPromptDuringAgentSessionRestoration;
	const restorationHarnessPromptsConsume =
		deps.consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration ??
		consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration;

	const ingestHookEventOnce = async (
		input: RuntimeHookIngestRequest,
		recoverableApplicationBoundary?: RecoverableHookReviewLifecycleApplicationBoundary,
	): Promise<RuntimeHookIngestResponse> => {
		const hookIngestReceivedAtEpochMs = Date.now();
		let notificationCandidateId: string | null = null;
		// 资源占用采集（工具调用结果 + hooks CLI 开销）在所有出口统一写 journal（见 finally）；
		// 唯一例外是「通知已处理的重试投递」：首投已在它自己的 finally 里记过（哪怕客户端因超时没收到
		// 响应），重试无论从哪个出口离开都不再记——带原生身份的重试会越过下方的早退、走到更后面的出口。
		let hookIngestResourceUsageJournalContext: {
			body: RuntimeHookIngestRequest;
			summary: RuntimeTaskSessionSummary | null;
		} | null = null;
		let hookNotificationAlreadyProcessed = false;
		try {
			const body = withClaudeCodePastedContentWrappersRemovedFromSubmittedPrompt(parseHookIngestRequest(input));
			if (isHomeAgentSessionId(body.taskId))
				return {
					ok: false,
					failureKind: "permanent_business_rejection",
					error: HOME_AGENT_RETIRED_EXECUTION_ERROR,
				};
			// 旧 CLI 与 host spool 也可能送来污染事件；必须先于通知归档、身份持久化与任何主会话写入。
			if (
				body.agentNativeConversationSessionIdentity &&
				isCodexConversationWithoutPersistedTranscript(body.agentNativeConversationSessionIdentity)
			) {
				logAgentSessionRetentionWarning(
					`codex-nonpersistent-hook-excluded workspaceId=${body.workspaceId} taskId=${body.taskId} event=${body.event}`,
				);
				return { ok: true } satisfies RuntimeHookIngestResponse;
			}
			const subagentLifecycleHookEventName = body.metadata?.hookEventName?.trim().toLowerCase() ?? "";
			const isSubagentLifecycleHookEvent =
				subagentLifecycleHookEventName === "subagentstart" || subagentLifecycleHookEventName === "subagentstop";
			if (body.hookEventFiredInsideSubagentContext === true && !isSubagentLifecycleHookEvent)
				return { ok: true } satisfies RuntimeHookIngestResponse;

			hookIngestResourceUsageJournalContext = { body, summary: null };
			const taskId = body.taskId;
			const workspaceId = body.workspaceId;
			const event = body.event;
			if (event === "to_review" || body.notificationCandidateId)
				notificationCandidateId = await captureNotificationSignal({
					candidateId: body.notificationCandidateId,
					workspaceId,
					taskId,
					sourceKind: "hook_runtime_received",
					rawPayload: body,
				});
			await recordNotificationSignalDecision(notificationCandidateId, "hook_ingest_received", { event });
			if (deps.ingestsHookEventsReplayedFromAgentSessionPtyHostSpool === true) {
				await recordNotificationSignalDecision(notificationCandidateId, "hook_spool_drained_into_runtime", {
					hookEventCapturedAtEpochMs: body.hookEventCapturedAtEpochMs ?? null,
				});
			}
			if (notificationCandidateId) {
				const lifecycle = await getNotificationLifecycleArchive().get(notificationCandidateId);
				if (
					lifecycle &&
					["eligible", "evaluating", "deferred", "published", "superseded"].includes(
						lifecycle.candidate.notificationProcessingStatus,
					)
				) {
					hookNotificationAlreadyProcessed = true;
					if (!body.agentNativeConversationSessionIdentity) {
						await recordNotificationSignalDecision(notificationCandidateId, "hook_retry_deduplicated", {});
						return { ok: true } satisfies RuntimeHookIngestResponse;
					}
				}
			}
			await assertWorkspaceHasNotBeenConsolidated(workspaceId);
			const knownWorkspacePath = deps.getWorkspacePathById(workspaceId);
			const workspaceContext = knownWorkspacePath
				? null
				: await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId);
			const workspacePath = knownWorkspacePath ?? workspaceContext?.repoPath ?? null;
			if (!workspacePath) {
				await recordNotificationSignalDecision(notificationCandidateId, "workspace_not_found", {}, true);
				return {
					ok: false,
					error: `Workspace "${workspaceId}" not found`,
					failureKind: "target_identity_not_verified",
				} satisfies RuntimeHookIngestResponse;
			}

			const manager = await deps.ensureTerminalManagerForWorkspace(workspaceId, workspacePath);
			const summary = manager.getSummary(taskId);
			// 独立 App Server 的生命周期只能由所属连接更新，冷水合的终端记录只供历史查询。
			if (summary?.sessionTransport === "codex_app_server_subprocess")
				return { ok: true } satisfies RuntimeHookIngestResponse;
			hookIngestResourceUsageJournalContext = { body, summary };
			if (!summary) {
				await recordNotificationSignalDecision(notificationCandidateId, "session_not_found", {}, true);
				return {
					ok: false,
					error: `Task "${taskId}" not found in workspace "${workspaceId}"`,
					failureKind: "target_identity_not_verified",
				} satisfies RuntimeHookIngestResponse;
			}
			if (
				recoverableApplicationBoundary &&
				resolveHookReviewLifecyclePromptSubmissionOrdering(
					summary,
					body.hookEventCapturedAtEpochMs ?? 0,
					recoverableApplicationBoundary.unacceptedPromptSubmissionIdObservedBeforeAdmission,
				) !== "compatible"
			)
				return {
					ok: false,
					failureKind: "target_identity_not_verified",
					error: "生命周期事件尚未取得当前输入的顺序证据。",
				};

			// 摘要里已有触限记录，说明那一次通知过。看板重启后上面那张表是空的，靠它补上。
			const usageLimitNotificationKey = `${workspaceId}:${taskId}:${summary.runtimeSessionIncarnationId}`;
			const earlierFailure = readUsageLimitFailureOfCurrentAgentProcess(summary);
			if (earlierFailure && !usageLimitNotifiedAtMsBySessionProcess.has(usageLimitNotificationKey))
				usageLimitNotifiedAtMsBySessionProcess.set(usageLimitNotificationKey, earlierFailure.observedAtMs);

			// 同一事件第二次送达（CLI 重试、或旧 runtime 已应用却没回响应、CLI 随后 spool 了它）：确认、不再应用。
			// 第二次拿不到第一次的 harness 指令（例如恢复守卫的 block），只能 fail-open。
			const hookEventDeliveryIdempotencyKey = body.hookEventDeliveryIdempotencyKey;
			if (
				hookEventDeliveryIdempotencyKey !== undefined &&
				manager.hasAppliedHookEventDeliveryIdempotencyKey?.(taskId, hookEventDeliveryIdempotencyKey) === true
			) {
				await recordNotificationSignalDecision(
					notificationCandidateId,
					"hook_delivery_idempotency_key_already_applied",
					{},
				);
				return { ok: true } satisfies RuntimeHookIngestResponse;
			}
			// 成功应用后记下 key；失败响应不记，让重试 / 重放还能再应用一次。
			const respondAfterRememberingAppliedHookDelivery = (
				response: RuntimeHookIngestResponse,
			): RuntimeHookIngestResponse => {
				if (response.ok && hookEventDeliveryIdempotencyKey !== undefined) {
					manager.rememberAppliedHookEventDeliveryIdempotencyKey?.(taskId, hookEventDeliveryIdempotencyKey, {
						publishAdoptionRecordImmediately: event !== "activity",
					});
				}
				return response;
			};
			const hookEventObservedAtEpochMs = resolveHookEventObservedAtEpochMs(body, hookIngestReceivedAtEpochMs);
			const hookEventDomainEventTiming =
				hookEventObservedAtEpochMs !== null
					? { domainEventObservedAtEpochMs: hookEventObservedAtEpochMs, hookEventDeliveryIdempotencyKey }
					: undefined;

			if (isSubagentLifecycleHookEvent) {
				if (
					body.hookRuntimeSessionIncarnationId &&
					summary.runtimeSessionIncarnationId &&
					body.hookRuntimeSessionIncarnationId !== summary.runtimeSessionIncarnationId
				) {
					return respondAfterRememberingAppliedHookDelivery({ ok: true });
				}
				manager.recordHookSubagentLifecycle?.(
					taskId,
					subagentLifecycleHookEventName === "subagentstart" ? "started" : "stopped",
					body.hookRuntimeSessionIncarnationId ?? null,
				);
				return respondAfterRememberingAppliedHookDelivery({ ok: true });
			}
			const isCompactionPhaseEvent =
				event === "main_agent_conversation_context_compaction_started" ||
				event === "main_agent_conversation_context_compaction_completed";
			// 阶段 hook 不能把旧会话或子代理的身份写进当前主会话。接受事实仍走独立的原生核验链。
			if (
				isCompactionPhaseEvent &&
				body.agentNativeConversationSessionIdentity &&
				(summary.agentNativeConversationSessionIdentity?.nativeSessionId !==
					body.agentNativeConversationSessionIdentity.nativeSessionId ||
					summary.agentNativeConversationSessionIdentity?.sourceAgentId !==
						body.agentNativeConversationSessionIdentity.sourceAgentId ||
					summary.agentNativeConversationSessionIdentity?.transcriptPath !==
						body.agentNativeConversationSessionIdentity.transcriptPath)
			)
				return respondAfterRememberingAppliedHookDelivery({ ok: true });
			if (event === "main_agent_conversation_context_compaction_started") {
				try {
					await deps.beforeContextCompaction?.(
						workspaceId,
						summary,
						body,
						deps.ingestsHookEventsReplayedFromAgentSessionPtyHostSpool === true,
					);
				} catch {
					/* 反思与主会话的压缩决策无关。 */
				}
				return respondAfterRememberingAppliedHookDelivery({ ok: true });
			}

			const normalizedHookEventName = body.metadata?.hookEventName?.trim().toLowerCase() ?? "";
			const agentTurnFailureType =
				event === "to_review" && normalizedHookEventName === "stopfailure"
					? body.agentTurnFailureTypeReportedByHarness
					: undefined;

			// 身份先落盘再确认 hook；内存已更新但保存失败时，下次仍须比较磁盘并重试。
			// StopFailure 不参与：它可能是上一个进程补送的，而本进程的身份早由 SessionStart、UserPromptSubmit 报过。
			let nativeIdentityPersistenceError: Error | null = null;
			if (body.agentNativeConversationSessionIdentity && agentTurnFailureType === undefined) {
				try {
					if (body.agentNativeConversationSessionIdentity.sourceAgentId !== summary.agentId) {
						throw new Error(`Native conversation identity does not match session "${taskId}".`);
					}
					manager.applyAgentNativeConversationSessionIdentity(taskId, body.agentNativeConversationSessionIdentity);
					const identityPersistenceOutcome = await persistNativeConversationIdentity(workspaceId, taskId, () =>
						manager.getSummary(taskId),
					);
					const summaryWithCapturedIdentity = manager.getSummary(taskId);
					if (summaryWithCapturedIdentity)
						await captureTaskMainSessionHandoverReportNativeIdentity({
							workspacePath,
							summary: summaryWithCapturedIdentity,
							identity: body.agentNativeConversationSessionIdentity,
							hookRuntimeSessionIncarnationId: body.hookRuntimeSessionIncarnationId,
						});
					// 只有 revision 推进了才需要让客户端换新快照；再确认的 observedAt 由 task_sessions_updated 送达，
					// 每个 hook 都广播整份快照会让所有客户端反复整板重水合。
					if (identityPersistenceOutcome === "persisted_new_identity_and_invalidated_stale_snapshot_revision") {
						void deps.broadcastRuntimeWorkspaceStateUpdated(workspaceId, workspacePath);
					}
				} catch (error) {
					nativeIdentityPersistenceError = error instanceof Error ? error : new Error(String(error));
					logAgentSessionRetentionWarning(
						`native-conversation-identity-persist-failed workspaceId=${workspaceId} taskId=${taskId} reason=${nativeIdentityPersistenceError.message}`,
					);
				}
			}
			// 持久化失败也不能绕过恢复通知的 block；失败响应必须保留原有的 harness 指令。
			const identityPersistenceResponse = nativeIdentityPersistenceError
				? { ok: false, error: nativeIdentityPersistenceError.message }
				: { ok: true };

			// 身份确认不代表对话继续，不触碰恢复守卫、活动时间或通知。
			if (event === "agent_conversation_session_identity_observed")
				return respondAfterRememberingAppliedHookDelivery(identityPersistenceResponse);

			if (recoverableApplicationBoundary?.canRecordHistoricalAgentTurnCompletion) {
				if (nativeIdentityPersistenceError) throw nativeIdentityPersistenceError;
				if (
					!body.hookRuntimeSessionIncarnationId ||
					!hookEventDeliveryIdempotencyKey ||
					hookEventObservedAtEpochMs === null
				)
					throw new Error("历史完成事件缺少原始身份或捕获时刻。");
				const recovered = manager.recordRecoveredHistoricalHookReviewLifecycleEvent(taskId, {
					runtimeSessionIncarnationId: body.hookRuntimeSessionIncarnationId,
					agentTurnSequence: summary.agentResponseGenerationTurnSequence ?? 0,
					capturedAtEpochMs: hookEventObservedAtEpochMs,
					deliveryIdempotencyKey: hookEventDeliveryIdempotencyKey,
				});
				if (!recovered)
					return {
						ok: false,
						failureKind: "target_identity_not_verified",
						error: "历史完成事件尚未取得同代会话证据。",
					};
				await recoverableApplicationBoundary.confirmApplication();
				void deps.broadcastRuntimeWorkspaceStateUpdated(workspaceId, workspacePath);
				return { ok: true };
			}

			// 回退只是核验候选：更新 hook 元数据会唤醒原生观察器，不能当作主对话产出或新的用户回合。
			if (event === "activity" && isCodexNativeConversationRewindSignal(body.metadata)) {
				manager.applyHookActivity(taskId, body.metadata ?? {});
				return respondAfterRememberingAppliedHookDelivery(identityPersistenceResponse);
			}

			// 压缩完成（PostCompact）只推进 Cache warm 起点：不触碰恢复守卫、对话推进、通知或回合转移。
			if (event === "main_agent_conversation_context_compaction_completed") {
				const compactionEvidenceKind = classifyHookEventAsMainAgentConversationModelRequestDispatch({
					event,
					normalizedHookEventName,
					hookEventFiredInsideSubagentContext: false,
					sessionFacetsBeforeTransition: resolveSessionFacets(summary),
					mainAgentConversationContextCompactionTriggerReportedByHarness:
						body.mainAgentConversationContextCompactionTriggerReportedByHarness,
				});
				if (compactionEvidenceKind !== null) {
					manager.recordMainAgentConversationModelRequestDispatch(
						taskId,
						compactionEvidenceKind,
						compactionEvidenceKind ===
							"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request"
							? body.mainAgentConversationContextTokenCountAfterCompactionReportedByHarness
							: undefined,
						...(hookEventObservedAtEpochMs !== null ? ([hookEventObservedAtEpochMs] as const) : ([] as const)),
					);
				}
				manager.recordEffectiveAgentConversationActivity?.(taskId, {
					observedAtMs: hookEventObservedAtEpochMs ?? hookIngestReceivedAtEpochMs,
					evidenceKind: "agent_lifecycle_hook_event",
					activityKind: "context_compaction",
					eventId: body.hookEventDeliveryIdempotencyKey,
				});
				return respondAfterRememberingAppliedHookDelivery(identityPersistenceResponse);
			}

			const processedHandoverInput = await confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks({
				workspacePath,
				summary: manager.getSummary(taskId) ?? summary,
				hook: body,
			});
			if (processedHandoverInput?.metadata)
				manager.applyTaskConversationSessionMetadata(taskId, processedHandoverInput.metadata);
			if (processedHandoverInput?.acceptedPromptSha256 && body.hookRuntimeSessionIncarnationId)
				manager.confirmHandoverInputAcceptedFromCorrelatedProcessingHooks?.(taskId, {
					runtimeSessionIncarnationId: body.hookRuntimeSessionIncarnationId,
					promptSha256: processedHandoverInput.acceptedPromptSha256,
				});
			const isClaudeUserPromptSubmit =
				event === "to_in_progress" &&
				body.metadata?.source?.trim().toLowerCase() === "claude" &&
				normalizedHookEventName === "userpromptsubmit";
			// 两档判定，别混为一谈：
			//   - isClaudeHarnessGeneratedTaskNotification：任何 <task-notification> 包裹都**不是真人提交**，
			//     故它既不解除恢复守卫、也不消费暂存账本（否则 harness 自己的通知就能把守卫顶开）。
			//   - isRestorationOrphanTaskNotification：其中只有「上一活体遗留的孤儿」才真的拦下来暂存。
			//     本活体自己 dispatch 的子 agent / 后台命令完成通知照常放行——那是 agent 在等的唤醒信号。
			const isClaudeHarnessGeneratedTaskNotification =
				isClaudeUserPromptSubmit && isClaudeHarnessGeneratedTaskNotificationPrompt(body.submittedPromptText);
			const isRestorationOrphanTaskNotification =
				isClaudeUserPromptSubmit &&
				isTaskNotificationOrphanedByPreviousAgentSessionIncarnation(body.submittedPromptText);
			let deferredHarnessNotificationsAdditionalContext: string | undefined;
			const isRestorationHarnessGeneratedTaskNotificationInterceptionActive =
				isClaudeUserPromptSubmit &&
				(manager.isRestorationHarnessGeneratedTaskNotificationInterceptionActive?.(taskId) ??
					manager.isRestorationContinuationGuardArmed?.(taskId)) === true;
			if (isRestorationHarnessGeneratedTaskNotificationInterceptionActive && isRestorationOrphanTaskNotification) {
				try {
					// 同步 durable 写成功之后才准许 hook 返回 block；先回响应再 fire-and-forget 会在 daemon
					// 随即退出/重启时永久丢通知。正文只进专用账本，不进 summary/activity/诊断日志。
					await restorationHarnessPromptDefer({
						workspaceId,
						taskId,
						sourceHarness: "claude:UserPromptSubmit:task-notification",
						promptText: body.submittedPromptText ?? "",
						receivedAt: hookEventObservedAtEpochMs ?? Date.now(),
					});
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					logAgentSessionRetentionWarning(
						`restoration-harness-prompt-persist-failed workspaceId=${workspaceId} taskId=${taskId} reason=${reason}`,
					);
					// Claude 对普通非 2 退出码会 fail-open。身份落盘失败时可返回 ok:false，但仍携带 block；
					// CLI 保留指令并退出 0，拦截已确认的 harness 通知；只牺牲这条无法安全持久化的通知，
					// 绝不把它放进模型并意外启动新回合。
					return {
						...identityPersistenceResponse,
						harnessUserPromptProcessingDirective: {
							processingDecision: "block_and_defer_until_explicit_user_input",
							userVisibleReason:
								"Kanban 正在恢复旧会话；系统任务通知暂存失败，已安全拦截，未启动新的 agent 回合。",
						},
					} satisfies RuntimeHookIngestResponse;
				}
				return respondAfterRememberingAppliedHookDelivery({
					...identityPersistenceResponse,
					harnessUserPromptProcessingDirective: {
						processingDecision: "block_and_defer_until_explicit_user_input",
						userVisibleReason: "Kanban 正在恢复旧会话；这条系统任务通知已暂存，不会自动启动新的 agent 回合。",
					},
				} satisfies RuntimeHookIngestResponse);
			}
			if (
				isRestorationHarnessGeneratedTaskNotificationInterceptionActive &&
				(body.submittedPromptText === undefined || body.submittedPromptText.trim().length === 0)
			) {
				// Claude 官方 UserPromptSubmit 输入必带 prompt。恢复窗口里若字段缺失，就无法证明它是
				// 真人输入；只拦这条畸形事件并保留守卫，普通非空真人 prompt 继续走下方 allow 路径。
				return {
					...identityPersistenceResponse,
					harnessUserPromptProcessingDirective: {
						processingDecision: "block_and_defer_until_explicit_user_input",
						userVisibleReason: "Kanban 正在恢复旧会话；无法确认这条空输入是否来自用户，已保留恢复守卫。",
					},
				} satisfies RuntimeHookIngestResponse;
			}
			if (nativeIdentityPersistenceError) {
				throw nativeIdentityPersistenceError;
			}
			if (hookNotificationAlreadyProcessed) {
				await recordNotificationSignalDecision(notificationCandidateId, "hook_retry_deduplicated", {});
				return { ok: true } satisfies RuntimeHookIngestResponse;
			}
			// 恢复守卫的解除**必须**在 canTransitionTaskForHookEvent 之前完成。历史上它只挂在下方
			// transitionToRunning(userInitiatedResume) 上，而那一步位于转移闸之后：会话一旦被任意一次
			// PostToolUse 推进 running（Claude 以 --continue 接回后自己继续干活就会发），后续真人
			// UserPromptSubmit 的 to_in_progress 便再也过不了闸（闸要求 awaiting_review + reviewReason
			// 落在放行集），守卫从此永久武装。B 档拦截随之一起卡死——completeRestoration…() 见主守卫仍
			// 武装就 no-op。实测 2026-08 有 79/185 条会话记录停在武装态、其中 38 条已无任何解除路径，
			// agent 自己 dispatch 的后台工作唤醒信号被无限期吞掉。闸后解除是这个死锁的唯一成因。
			const isExplicitUserTurnStartHookEvent =
				event === "to_in_progress" &&
				(normalizedHookEventName === "userpromptsubmit" || normalizedHookEventName === "beforeagent");
			if (isClaudeUserPromptSubmit && !isClaudeHarnessGeneratedTaskNotification) {
				try {
					// 迟到通知可能在真人恢复首轮进行期间才被拦截；因此每个真人 Claude prompt 都尝试
					// 原子取出 durable 通知，而不只限于广义恢复守卫仍武装的那一瞬间。
					const deferredHarnessNotifications = await restorationHarnessPromptsConsume({ workspaceId, taskId });
					deferredHarnessNotificationsAdditionalContext =
						formatDeferredHarnessGeneratedPromptsAsAdditionalContext(deferredHarnessNotifications);
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					logAgentSessionRetentionWarning(
						`restoration-harness-prompts-consume-failed workspaceId=${workspaceId} taskId=${taskId} reason=${reason}`,
					);
					// 读取暂存上下文失败不能阻塞真人输入；账本未消费，下一次真人 prompt 会重试。
				}
			}

			if (isExplicitUserTurnStartHookEvent && !isClaudeHarnessGeneratedTaskNotification) {
				manager.markAgentConversationPromptSubmissionPending?.(
					taskId,
					hookEventObservedAtEpochMs ?? hookIngestReceivedAtEpochMs,
					{
						source: "harness_submit_hook",
						submittedPromptText: body.submittedPromptText,
						submittedPromptTextNormalization: body.submittedPromptTextNormalization ?? "collapse_all_whitespace",
					},
				);
				if (body.metadata) manager.applyHookActivity(taskId, body.metadata);
				return respondAfterRememberingAppliedHookDelivery({
					...identityPersistenceResponse,
					...(deferredHarnessNotificationsAdditionalContext
						? {
								harnessUserPromptProcessingDirective: {
									processingDecision: "allow" as const,
									additionalContextMarkdown: deferredHarnessNotificationsAdditionalContext,
								},
							}
						: {}),
				});
			}

			// Claude（终端 agent）采集增强：必须在 parked gate **之前**完成分类。parked 只抑制裸
			// Stop；AskUserQuestion / ExitPlanMode / PermissionRequest 都是明确的人轴边界，不能随裸 Stop
			// 一起被吞掉，否则重启后既没有 userTurnKind，也没有 durable decision 可以阻止误续跑。
			let userTurnKindOverride: RuntimeTaskSessionUserTurnKind | null = null;
			// 传输重试或看板重启后补送的 StopFailure、限额恢复通知，说的可能是上一个进程或上一轮：进程要对得上，StopFailure
			// 捕获之后还不能有过新的提交或新的一轮（后台任务唤醒的那一轮不登记提交）。对不上就整条忽略，连活动文案也不写。
			// 前面有异步步骤，所以重读一次摘要。
			if (
				agentTurnFailureType !== undefined ||
				body.metadata?.notificationType?.trim().toLowerCase() === "quota_auto_resume_fired"
			) {
				const current = manager.getSummary(taskId) ?? summary;
				const belongsToAnotherProcess =
					body.hookRuntimeSessionIncarnationId !== undefined &&
					current.runtimeSessionIncarnationId != null &&
					body.hookRuntimeSessionIncarnationId !== current.runtimeSessionIncarnationId;
				const failureBelongsToEarlierTurn =
					agentTurnFailureType !== undefined &&
					hookEventObservedAtEpochMs !== null &&
					(hookEventObservedAtEpochMs <
						Math.max(current.startedAt ?? 0, current.agentResponseGenerationTurnStarted?.startedAt ?? 0) ||
						resolveHookReviewLifecyclePromptSubmissionOrdering(current, hookEventObservedAtEpochMs, undefined) ===
							"superseded");
				if (belongsToAnotherProcess || failureBelongsToEarlierTurn) {
					await recordNotificationSignalDecision(
						notificationCandidateId,
						"hook_belongs_to_superseded_process_or_turn",
						{},
						true,
					);
					return respondAfterRememberingAppliedHookDelivery(identityPersistenceResponse);
				}
			}
			if (event === "to_review") {
				userTurnKindOverride = classifyHookUserTurnKind(body.metadata);
				if (
					userTurnKindOverride === "question" ||
					userTurnKindOverride === "plan_review" ||
					userTurnKindOverride === "permission"
				) {
					logUserTurnKindCapture({
						taskId,
						agentId: summary.agentId,
						source: body.metadata?.source ?? null,
						rawSignal:
							body.metadata?.toolName ?? body.metadata?.hookEventName ?? body.metadata?.notificationType ?? null,
						resolvedKind: userTurnKindOverride,
					});
				}
			}

			// 决策记录同样先于 gate 且同步完成；hook 进程只有在 durable 写成功后才收到成功响应。
			// 失败返回可重试错误，避免 daemon 在 fire-and-forget 写入前退出造成永久丢题。
			// 只认 to_review：提问 / 请求授权是「agent 停下来等人」的边界。别的事件即使带着同样的工具名
			// （PostToolUse 恰恰表示用户已经答完），也绝不能再落一条待答记录。
			if (event === "to_review" && (body.agentRaisedUserQuestion || body.agentRaisedToolPermission)) {
				try {
					await recordAgentRaisedPendingUserDecisionFromHookIngest({
						workspaceId,
						taskId,
						summary,
						body,
						recordDecision: pendingUserDecisionRecord,
						askedAt: hookEventObservedAtEpochMs ?? Date.now(),
					});
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					logAgentSessionRetentionWarning(
						`pending-user-decision-persist-failed workspaceId=${workspaceId} taskId=${taskId} reason=${reason}`,
					);
					return { ok: false, error: reason } satisfies RuntimeHookIngestResponse;
				}
			}
			// 用户在终端里直接作答 / 拒答：了结账本里对应的待答记录，并把答案（含备注）留作问答记录。
			// 了结失败只记日志——它不影响 agent 继续跑，下一次打开任务时面板会按账本如实呈现。
			if (body.agentRaisedUserQuestionResolvedInAgentTerminal) {
				try {
					await pendingUserDecisionResolveFromAgentTerminal(workspaceId, {
						taskId,
						resolution: body.agentRaisedUserQuestionResolvedInAgentTerminal,
						resolvedAt: hookEventObservedAtEpochMs ?? Date.now(),
					});
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					logAgentSessionRetentionWarning(
						`pending-user-decision-agent-terminal-resolution-failed workspaceId=${workspaceId} taskId=${taskId} reason=${reason}`,
					);
				}
			}

			if (
				body.claudeNativeTaskListIdForPhaseGoalProjection !== undefined &&
				body.metadata?.source?.toLowerCase() === "claude" &&
				normalizedHookEventName === "posttooluse" &&
				/^task(create|update|list|get)$/iu.test(body.metadata?.toolName ?? "")
			) {
				const current = manager.getSummary(taskId);
				const nativeId = current?.agentNativeConversationSessionIdentity?.nativeSessionId;
				if (
					current &&
					nativeId &&
					resolveSessionFacets(current).turnOwner === "agent" &&
					(hookEventObservedAtEpochMs ?? Date.now()) > (current.agentCurrentWorkPhaseGoalInvalidatedAt ?? -1)
				) {
					const projectionKey = `${workspaceId}:${taskId}`;
					const observedAt = hookEventObservedAtEpochMs ?? Date.now();
					const previousRequest = latestClaudeNativeTaskListProjectionRequestByConversation.get(projectionKey);
					if (!previousRequest || previousRequest.observedAt <= observedAt) {
						const requestToken = Symbol();
						latestClaudeNativeTaskListProjectionRequestByConversation.set(projectionKey, {
							observedAt,
							token: requestToken,
						});
						const reportedClaudeNativeTaskListIdForPhaseGoalProjection =
							body.claudeNativeTaskListIdForPhaseGoalProjection;
						// 原生清单仅补充阶段目标；慢盘读取不应占用 hook 响应窗口或阻塞活动/facet 处理。
						void (async () => {
							try {
								const readInput = {
									nativeConversationSessionId: nativeId,
									reportedTaskListId: reportedClaudeNativeTaskListIdForPhaseGoalProjection,
									userPromptDeliveredAt: current.agentCurrentWorkPhaseGoalInvalidatedAt,
								};
								const projection = await readClaudeNativeTaskListCurrentWorkPhaseGoal(readInput);
								const afterRead = manager.getSummary(taskId);
								if (
									afterRead &&
									latestClaudeNativeTaskListProjectionRequestByConversation.get(projectionKey)?.token ===
										requestToken &&
									afterRead.runtimeSessionIncarnationId === current.runtimeSessionIncarnationId &&
									afterRead.agentNativeConversationSessionIdentity?.nativeSessionId === nativeId &&
									afterRead.agentCurrentWorkPhaseGoalInvalidatedAt ===
										current.agentCurrentWorkPhaseGoalInvalidatedAt &&
									resolveSessionFacets(afterRead).turnOwner === "agent"
								) {
									manager.applyCurrentWorkPhaseGoal(
										taskId,
										projection?.goalText
											? {
													goalText: projection.goalText,
													updatedAt: projection.updatedAt,
													source: "claude_native_task_list",
													owningNativeConversationSessionId: nativeId,
													owningKanbanTaskConversationSessionId: taskId,
													owningRuntimeSessionIncarnationId: current.runtimeSessionIncarnationId ?? null,
												}
											: null,
										true,
									);
									if (typeof manager.applyNativePlanSnapshot === "function") {
										const fullSnapshot = await readClaudeNativeTaskListFullSnapshot(readInput).catch(
											() => null,
										);
										const afterFullRead = manager.getSummary(taskId);
										if (
											fullSnapshot &&
											afterFullRead &&
											latestClaudeNativeTaskListProjectionRequestByConversation.get(projectionKey)?.token ===
												requestToken &&
											afterFullRead.runtimeSessionIncarnationId === current.runtimeSessionIncarnationId &&
											afterFullRead.agentNativeConversationSessionIdentity?.nativeSessionId === nativeId &&
											afterFullRead.agentCurrentWorkPhaseGoalInvalidatedAt ===
												current.agentCurrentWorkPhaseGoalInvalidatedAt &&
											resolveSessionFacets(afterFullRead).turnOwner === "agent"
										) {
											manager.applyNativePlanSnapshot(taskId, {
												source: "claude_native_task_list",
												entries: fullSnapshot.entries,
												observedAt: fullSnapshot.updatedAt,
												owningKanbanTaskConversationSessionId: taskId,
												owningNativeConversationSessionId: nativeId,
												owningRuntimeSessionIncarnationId: current.runtimeSessionIncarnationId ?? null,
												turnSequence: afterFullRead.agentResponseGenerationTurnSequence,
											});
										}
									}
								}
							} catch (error) {
								const reason = error instanceof Error ? error.message : String(error);
								logAgentSessionRetentionWarning(
									`claude-native-task-list-current-work-phase-goal-projection-failed workspaceId=${workspaceId} taskId=${taskId} reason=${reason}`,
								);
							}
						})();
					}
				}
			}

			if (
				body.claudeTodoWriteEntriesForNativePlanProjection !== undefined &&
				body.metadata?.source?.toLowerCase() === "claude" &&
				normalizedHookEventName === "posttooluse" &&
				/^todowrite$/iu.test(body.metadata?.toolName ?? "")
			) {
				const current = manager.getSummary(taskId);
				const nativeId = current?.agentNativeConversationSessionIdentity?.nativeSessionId;
				const reportedNativeId = body.agentNativeConversationSessionIdentity?.nativeSessionId ?? nativeId;
				const observedAt = hookEventObservedAtEpochMs ?? Date.now();
				const existingPlan = current?.agentNativePlanSnapshot;
				const isStaleComparedToExistingPlan = Boolean(
					existingPlan &&
						existingPlan.owningKanbanTaskConversationSessionId === taskId &&
						existingPlan.owningNativeConversationSessionId === nativeId &&
						observedAt < existingPlan.observedAt,
				);
				if (
					current &&
					nativeId &&
					reportedNativeId === nativeId &&
					resolveSessionFacets(current).turnOwner === "agent" &&
					observedAt > (current.agentCurrentWorkPhaseGoalInvalidatedAt ?? -1) &&
					!isStaleComparedToExistingPlan
				) {
					const entries = body.claudeTodoWriteEntriesForNativePlanProjection;
					const goalText = projectUniqueNativeInProgressWorkPhaseGoal(entries);
					manager.applyCurrentWorkPhaseGoal(
						taskId,
						goalText
							? {
									goalText,
									updatedAt: observedAt,
									source: "claude_native_task_list",
									owningNativeConversationSessionId: nativeId,
									owningKanbanTaskConversationSessionId: taskId,
									owningRuntimeSessionIncarnationId: current.runtimeSessionIncarnationId ?? null,
								}
							: null,
						true,
					);
					manager.applyNativePlanSnapshot?.(taskId, {
						source: "claude_todo_write_tool",
						entries,
						observedAt,
						owningKanbanTaskConversationSessionId: taskId,
						owningNativeConversationSessionId: nativeId,
						owningRuntimeSessionIncarnationId: current.runtimeSessionIncarnationId ?? null,
						turnSequence: current.agentResponseGenerationTurnSequence,
					});
				}
			}

			// parked 会话收到「用户重新提交了一个 prompt」（UserPromptSubmit → to_in_progress）即视为恢复：清 park。
			// 仅认 UserPromptSubmit（真·新一轮提交），不认 PostToolUse / PostToolUseFailure 等同样映射到 to_in_progress
			// 的中途活动——否则 parked 父在结束本轮前的任意工具调用会把 park 误清、随后的裸 Stop 又误报。
			// submitTaskChatInputWhenReady 已覆盖 程序化 resume；本路径额外覆盖人工在终端手敲 followup 的恢复
			// （hookEventName 由 `kanban hooks` CLI 从 hook stdin 的 hook_event_name 抽出，见 normalizeHookMetadata）。
			if (
				event === "to_in_progress" &&
				isParkedAwaitingDispatchedBackgroundWork(summary) &&
				body.metadata?.hookEventName?.trim().toLowerCase() === "userpromptsubmit"
			) {
				manager.unparkTaskSession(taskId);
			}
			if (
				event === "to_review" &&
				userTurnKindOverride !== null &&
				isParkedAwaitingDispatchedBackgroundWork(summary)
			) {
				manager.unparkTaskSession(taskId);
			}

			// 缺接受ACK的harness仍可凭本代主工具执行证明已在工作，但不会宣称具体输入已被接受。
			const pendingSubmission = summary.agentConversationPromptSubmissionAcceptance;
			const isKimiForegroundModalToolUse =
				summary.agentId === "kimi" &&
				body.metadata?.source?.trim().toLowerCase() === "kimi" &&
				event === "to_review" &&
				normalizedHookEventName === "pretooluse" &&
				(userTurnKindOverride === "question" || userTurnKindOverride === "plan_review");
			let summaryForHookTransition = summary;
			if (
				(event === "activity" || isKimiForegroundModalToolUse) &&
				/^(pretooluse|posttooluse|posttoolusefailure|beforetool|aftertool)$/u.test(normalizedHookEventName) &&
				resolveSessionFacets(summary).turnOwner === "user" &&
				pendingSubmission &&
				pendingSubmission.status !== "accepted" &&
				pendingSubmission?.runtimeSessionIncarnationId === summary.runtimeSessionIncarnationId &&
				(hookEventObservedAtEpochMs ?? hookIngestReceivedAtEpochMs) >= pendingSubmission.attemptedAtMs &&
				// Kimi 已经交回用户的本轮不能被后台问题或其他工具用同一 pending 再次打开。
				(summary.agentId !== "kimi" ||
					(summary.lastAgentConversationUserHandoffObservation?.observedAtMs ?? 0) <
						pendingSubmission.attemptedAtMs)
			) {
				// 前台提问也证明本轮已工作；先走真实工作边沿，再让 gate/reducer 记录模态交棒。
				// 交棒使用 hook 捕获时刻，迟到接受可据此保留当前模态，而非伪造接受或历史。
				summaryForHookTransition =
					manager.transitionToRunning(taskId, { domainEventTiming: hookEventDomainEventTiming }) ?? summary;
			}
			// 无工具回合可能先完成、后被原生读取确认接受。只放行明确主回合完成信号，泛 to_review、
			// question/permission 和旧 Stop 不会据此创造回合；重复完成也由已有交棒锚点排除。
			const completedCurrentUnacceptedPromptSubmission =
				event === "to_review" &&
				(agentTurnFailureType !== undefined ||
					(userTurnKindOverride === null &&
						/^(stop|afteragent|agent-turn-complete)$/u.test(normalizedHookEventName))) &&
				canObserveCompletedAgentTurnForCurrentUnacceptedPromptSubmission(
					summary,
					hookEventObservedAtEpochMs ?? hookIngestReceivedAtEpochMs,
				);

			// 「对话上次推进」的低延迟前进信号。**只认 agent 侧事件**：
			//   - activity（PostToolUse 等中途活动）与 to_review（Stop / 回合结束）⇒ agent 确实又往前走了一步。
			//   - to_in_progress（UserPromptSubmit / BeforeAgent）⇒ 说话的是**用户**，绝不推进；把它算进来
			//     就等于让用户自己的输入刷新「agent 上次回复」，正是本次要根治的那类错误。
			// 放在转移门之前：activity 事件通常过不了 canTransitionTaskForHookEvent（它不改变列状态），
			// 但它同样是货真价实的 agent 推进证据，不能因为「没换列」就丢掉。
			const isAgentSideConversationProgressHookEvent =
				(event === "activity" || event === "to_review") &&
				(resolveSessionFacets(manager.getSummary(taskId) ?? summary).turnOwner === "agent" ||
					completedCurrentUnacceptedPromptSubmission);
			if (isAgentSideConversationProgressHookEvent) {
				if (manager.recordEffectiveAgentConversationActivity) {
					manager.recordEffectiveAgentConversationActivity(taskId, {
						observedAtMs: hookEventObservedAtEpochMs ?? hookIngestReceivedAtEpochMs,
						evidenceKind: "agent_lifecycle_hook_event",
						activityKind: event === "to_review" ? "agent_turn_boundary" : "tool_activity",
						eventId: body.hookEventDeliveryIdempotencyKey,
					});
				} else
					manager.recordAgentLifecycleHookConversationProgress(
						taskId,
						hookEventObservedAtEpochMs ?? hookIngestReceivedAtEpochMs,
					);
			}
			// Cache warm 倒计时起点：「harness 紧接着要向主对话模型发请求」的事件（判据见分类函数）。
			// 同样放在转移门之前——Codex 的 PostToolUse 是 activity，过不了闸，但它确实触发了一次请求。
			// 用转移前的 facet 判定「用户回合冻结」：Stop 之后到来的工具事件属于后台子代理。
			const mainAgentConversationModelRequestDispatchEvidenceKind =
				classifyHookEventAsMainAgentConversationModelRequestDispatch({
					event,
					normalizedHookEventName,
					hookEventFiredInsideSubagentContext: false,
					sessionFacetsBeforeTransition: resolveSessionFacets(summary),
				});
			if (mainAgentConversationModelRequestDispatchEvidenceKind !== null) {
				manager.recordMainAgentConversationModelRequestDispatch(
					taskId,
					mainAgentConversationModelRequestDispatchEvidenceKind,
					...(hookEventObservedAtEpochMs !== null
						? ([undefined, hookEventObservedAtEpochMs] as const)
						: ([] as const)),
				);
			}
			if (
				event === "to_review" &&
				body.metadata?.source?.trim().toLowerCase() === "claude" &&
				normalizedHookEventName === "stop"
			) {
				// 仅自然 Stop 证明真人恢复后的首轮已经结束；PermissionRequest / AskUserQuestion 等
				// 中途人轴事件不能提前放掉迟到通知拦截。主守卫（A 档）仍武装即「显式用户回合尚未开始」，
				// 这条 Stop 只可能来自恢复过程自身，方法会保持 no-op——否则真人 prompt 随后在转移闸前
				// 解除 A 时两档全空，「真人首轮已开始、尚未 Stop」那段窗口的迟到孤儿会直接穿透。
				manager.completeRestorationHarnessGeneratedTaskNotificationInterceptionAfterExplicitUserTurn?.(taskId);
			}

			// 若后台静默空闲压缩期间收到真实的模态待答（提问/权限/计划审批）或错误事件，
			// 在常规状态转换门之前立即解除静默并允许进入对应待答态，避免因会话仍停在 user/review 被转换门吞掉。
			const realModalOrErrorArrivedDuringMaintenanceCompaction =
				manager.isMaintenanceIdleCompactionInFlight?.(taskId) === true &&
				(Boolean(body.agentRaisedUserQuestion) ||
					Boolean(body.agentRaisedToolPermission) ||
					(event === "to_review" && userTurnKindOverride !== null));
			if (realModalOrErrorArrivedDuringMaintenanceCompaction) {
				manager.setMaintenanceIdleCompactionInFlight?.(taskId, false);
			}

			if (
				!realModalOrErrorArrivedDuringMaintenanceCompaction &&
				!canTransitionTaskForHookEvent(
					summaryForHookTransition,
					event,
					userTurnKindOverride,
					body.metadata,
					hookEventObservedAtEpochMs,
				) &&
				!completedCurrentUnacceptedPromptSubmission
			) {
				await recordNotificationSignalDecision(
					notificationCandidateId,
					"hook_transition_gate_excluded",
					{ summary: summaryForHookTransition, event, userTurnKindOverride },
					true,
				);
				if (body.metadata) {
					manager.applyHookActivity(taskId, body.metadata);
				}
				return respondAfterRememberingAppliedHookDelivery({
					ok: true,
					...(deferredHarnessNotificationsAdditionalContext
						? {
								harnessUserPromptProcessingDirective: {
									processingDecision: "allow" as const,
									additionalContextMarkdown: deferredHarnessNotificationsAdditionalContext,
								},
							}
						: {}),
				} satisfies RuntimeHookIngestResponse);
			}

			if (event === "to_review" && userTurnKindOverride === null) {
				// expected-but-absent：识别到 claude 的更细人轴信号（permission 字样，或带 toolName 的工具驱动
				// to_review——如 Claude 改名后的 plan/question 工具仍被未锚定的 matcher 部分命中）却未精确匹配
				// 已知模式 → 记 unclassified，让线上数据暴露 harness 信号漂移。不刷普适四种（Stop 等无
				// toolName、无 permission 字样的常规 to_review 不触发）。
				const sourceLc = body.metadata?.source?.trim().toLowerCase() ?? null;
				const rawHook = body.metadata?.hookEventName?.trim().toLowerCase() ?? null;
				const rawNotif = body.metadata?.notificationType?.trim().toLowerCase() ?? null;
				const rawTool = body.metadata?.toolName?.trim() ?? "";
				if (
					sourceLc === "claude" &&
					(rawHook?.includes("permission") || rawNotif?.includes("permission") || rawTool.length > 0)
				) {
					logUserTurnKindCapture({
						taskId,
						agentId: summary.agentId,
						source: body.metadata?.source ?? null,
						rawSignal:
							body.metadata?.toolName ?? body.metadata?.hookEventName ?? body.metadata?.notificationType ?? null,
						resolvedKind: "unclassified",
					});
				}
			}

			// resume substantive guard 只认「一轮用户提交」驱动的 to_in_progress 作为解除信号：
			// Claude/Codex/Droid 的 UserPromptSubmit + Gemini 的 BeforeAgent（二者在 hooks.ts inferActivityText
			// 与 mapGeminiHookEvent 里等价视为「用户提交、agent 开始新一轮」）。不认 PostToolUse / PostToolUseFailure
			// 等自动续跑中途活动（与上方 park 解除同一区分）。Gemini 经 task-chat 恢复走 paste 路径不过 writeInput，
			// 故必须靠本 hook 信号解除 guard，否则全 TUI 武装后 Gemini 的 lastSubstantiveOutputAt 会永久冻结。
			const resumeContinueHookEventName = normalizedHookEventName;
			const userInitiatedResume =
				event === "to_in_progress" &&
				(resumeContinueHookEventName === "userpromptsubmit" || resumeContinueHookEventName === "beforeagent");
			if (recoverableApplicationBoundary) {
				const current = manager.getSummary(taskId);
				if (
					!current ||
					current.runtimeSessionIncarnationId !== body.hookRuntimeSessionIncarnationId ||
					current.agentResponseGenerationTurnSequence !== summary.agentResponseGenerationTurnSequence ||
					resolveHookReviewLifecyclePromptSubmissionOrdering(
						current,
						body.hookEventCapturedAtEpochMs ?? 0,
						recoverableApplicationBoundary.unacceptedPromptSubmissionIdObservedBeforeAdmission,
					) !== "compatible"
				) {
					return {
						ok: false,
						failureKind: "target_identity_not_verified",
						error: "生命周期事件应用前会话归属已变化。",
					};
				}
			}
			// 仅在后台静默空闲压缩期间抑制无模态待答/无错误的常规回合边界事件；
			// 若压缩期间出现真实提问、权限确认、计划审批或错误，则解除静默标记并按正常路径持久化与展示。
			if (manager.isMaintenanceIdleCompactionInFlight?.(taskId)) {
				const isBenignMaintenanceHookTransition =
					(event === "to_in_progress" || (event === "to_review" && userTurnKindOverride === null)) &&
					!body.agentRaisedUserQuestion &&
					!body.agentRaisedToolPermission;
				if (isBenignMaintenanceHookTransition) {
					await recordNotificationSignalDecision(
						notificationCandidateId,
						"suppressed_during_maintenance_idle_compaction",
						{},
						true,
					);
					return respondAfterRememberingAppliedHookDelivery(identityPersistenceResponse);
				}
				manager.setMaintenanceIdleCompactionInFlight?.(taskId, false);
			}
			let transitionedSummary =
				agentTurnFailureType !== undefined
					? manager.transitionToReview(taskId, "hook", "error", hookEventDomainEventTiming, agentTurnFailureType)
					: event === "to_review"
						? manager.transitionToReview(
								taskId,
								"hook",
								userTurnKindOverride ?? undefined,
								...(hookEventDomainEventTiming !== undefined
									? ([hookEventDomainEventTiming] as const)
									: ([] as const)),
							)
						: manager.transitionToRunning(taskId, {
								userInitiatedResume,
								...(hookEventDomainEventTiming !== undefined
									? { domainEventTiming: hookEventDomainEventTiming }
									: {}),
							});
			if (!transitionedSummary) {
				await recordNotificationSignalDecision(notificationCandidateId, "hook_transition_failed", {}, true);
				return {
					ok: false,
					error: `Task "${taskId}" transition failed`,
				} satisfies RuntimeHookIngestResponse;
			}
			// 领域投影和投递标识先在同一个工作区快照提交中落盘，再发出后续效果。
			await recoverableApplicationBoundary?.confirmApplication();

			if (body.metadata) {
				manager.applyHookActivity(taskId, body.metadata);
			}

			let repeatsAlreadyNotifiedUsageLimit = false;
			if (
				agentTurnFailureType !== undefined &&
				classifyAgentTurnFailureType(agentTurnFailureType) === "usage_limit"
			) {
				const observedAtMs = hookEventObservedAtEpochMs ?? hookIngestReceivedAtEpochMs;
				const notifiedAtMs = usageLimitNotifiedAtMsBySessionProcess.get(usageLimitNotificationKey);
				repeatsAlreadyNotifiedUsageLimit =
					notifiedAtMs !== undefined && observedAtMs - notifiedAtMs < USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS;
				if (!repeatsAlreadyNotifiedUsageLimit) {
					// 会话可能在恢复之前就被停掉或换代，等不到下面的清除；过期的顺手清掉，免得越积越多。
					for (const [key, expiredCandidateAtMs] of usageLimitNotifiedAtMsBySessionProcess)
						if (observedAtMs - expiredCandidateAtMs >= USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS)
							usageLimitNotifiedAtMsBySessionProcess.delete(key);
					usageLimitNotifiedAtMsBySessionProcess.set(usageLimitNotificationKey, observedAtMs);
				}
			} else if (event === "to_review" && userTurnKindOverride === null)
				usageLimitNotifiedAtMsBySessionProcess.delete(usageLimitNotificationKey);

			if (deps.resolveCurrentTaskConversationSessionSummaryForLifecycle) {
				transitionedSummary = await deps.resolveCurrentTaskConversationSessionSummaryForLifecycle(
					workspaceId,
					transitionedSummary,
				);
			}
			void deps.broadcastRuntimeWorkspaceStateUpdated(workspaceId, workspacePath);

			if (
				!recoverableApplicationBoundary?.isRecovery &&
				event === "to_review" &&
				body.metadata?.source?.trim().toLowerCase() === "claude" &&
				normalizedHookEventName === "stop"
			) {
				// exploration thread graph 维护的 Stop 边沿（B.2）。判据与上面「迟到通知拦截解除」同源
				// （source=claude + hookEventName=stop），**只认自然 Stop**：`to_review` 同样承载
				// PermissionRequest / AskUserQuestion / ExitPlanMode 这类「agent 停下来等人拍板」的中途
				// 人轴信号，那一刻这一轮根本还没结束。用户在权限框/提问框上想得比防抖窗口（45s）久，
				// 光判 event 就会让触发器拿 treatFinalTurnAsCompleted:true 的 turn 源去 fork：既白烧一次
				// 判定（≈$4.5，成因见 docs/exploratory-mode-host-integration.md §3b），又把半截 turn 当作
				// 已完成轮次归位进图。图只对 Claude 终端会话建模（turn 源与分身执行器都是 Claude Code
				// 专用），故 source 闸不是额外收紧，而是本来的适用域。
				// **by-the-way 会话同样要触发**——它的 turn 一样要归位，只是 explorationId 要解析回主任务
				// 卡片（图挂在卡片上，不挂在单条会话上）。所以这一块刻意放在下面那道 by_the_way 守卫
				// **之外**：那道守卫是给「转审通知 + checkpoint」用的，与图无关。
				// 触发器自带四道闸（模式 / 防抖 / 单飞 / 节流），这里只负责把「刚有一个 turn 结束了」
				// 这个事实交出去，不判断、不等待。
				const explorationId = transitionedSummary.taskConversationSessionMetadata?.workspaceTaskId ?? taskId;
				deps.notifyExplorationThreadGraphAgentTurnStopped?.({ workspaceId, explorationId });
			}

			if (isTaskConversationSessionWithoutTaskLifecycleAuthority(transitionedSummary))
				await recordNotificationSignalDecision(
					notificationCandidateId,
					"by_the_way_notification_excluded",
					{},
					true,
				);
			if (
				event === "to_review" &&
				!isTaskConversationSessionWithoutTaskLifecycleAuthority(transitionedSummary) &&
				!transitionedSummary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover
			) {
				// hook 终端路径恒广播。userTurnKind 取自刚落定的 transitionedSummary facet（经漏斗自洽，
				// hook 转审 reviewReason="hook" → review），随事件 payload 内联下发给前端通知标题（③(b)）。
				if (repeatsAlreadyNotifiedUsageLimit)
					await recordNotificationSignalDecision(
						notificationCandidateId,
						"usage_limit_already_notified_and_not_yet_recovered",
						{},
						true,
					);
				else if (!recoverableApplicationBoundary)
					deps.broadcastTaskReadyForReview(
						workspaceId,
						transitionedSummary.taskConversationSessionMetadata?.workspaceTaskId ?? taskId,
						resolveSessionFacets(transitionedSummary).userTurnKind,
						{
							candidateId: notificationCandidateId ?? undefined,
							summary: manager.getSummary(taskId) ?? transitionedSummary,
							finalMessage: body.metadata?.finalMessage ?? undefined,
							...(hookEventObservedAtEpochMs !== null
								? {
										agentEventDeliveredLateToRuntimeByMilliseconds:
											hookIngestReceivedAtEpochMs - hookEventObservedAtEpochMs,
									}
								: {}),
						},
					);

				// F1：把 turn-checkpoint 的 git 工作移出 hook 客户端的响应关键路径。
				// 看板列状态在 transitionToReview 时即已落定、并随上面两条广播即时下发；checkpoint 仅为
				// UI 的 base-commit（fork-point）服务，对列状态毫无必要。旧版同步 await 它，会把 7 个 git
				// 子进程的耗时（大仓 / 慢盘 / 与 agent 抢 .git/index.lock 时轻松破 3s）整段压进 hook 客户端
				// 的硬超时窗口，触发误判超时 → fail-open 静默丢投。改为不 await 的后台任务：完成后
				// applyTurnCheckpoint 再补发一次 workspace-state 广播把 base-commit 推给 UI。沿用既有
				// best-effort try/catch——checkpoint 失败绝不回滚已落定的转审。
				// turn ref 保留策略（姊妹蓝图 §1.4）：任务存续期全量保留，这里只做捕获、不再轮换删旧
				// ref；批删挂在任务删除 / trash 清空路径（deleteAllTaskTurnCheckpointRefs）。
				const nextTurn = (transitionedSummary.latestTurnCheckpoint?.turn ?? 0) + 1;
				const checkpointCwd = transitionedSummary.workspacePath ?? workspacePath;
				void (async () => {
					try {
						const checkpoint = await checkpointCapture({
							cwd: checkpointCwd,
							taskId,
							turn: nextTurn,
						});
						manager.applyTurnCheckpoint(taskId, checkpoint);
						await deps.broadcastRuntimeWorkspaceStateUpdated(workspaceId, workspacePath);
					} catch {
						// Best effort checkpointing only.
					}
				})();
			}

			return respondAfterRememberingAppliedHookDelivery({
				ok: true,
				...(deferredHarnessNotificationsAdditionalContext
					? {
							harnessUserPromptProcessingDirective: {
								processingDecision: "allow" as const,
								additionalContextMarkdown: deferredHarnessNotificationsAdditionalContext,
							},
						}
					: {}),
			} satisfies RuntimeHookIngestResponse);
		} catch (error) {
			await recordNotificationSignalDecision(notificationCandidateId, "hook_runtime_processing_failed", {}, true);
			const message = error instanceof Error ? error.message : String(error);
			const failureCode = runtimeHookIngestResponseSchema.shape.retryableRuntimeDependencyFailureCode.safeParse(
				error && typeof error === "object" && "code" in error ? error.code : undefined,
			);
			return {
				ok: false,
				error: message,
				failureKind: "runtime_dependency_unavailable",
				...(failureCode.success && failureCode.data
					? { retryableRuntimeDependencyFailureCode: failureCode.data }
					: {}),
			} satisfies RuntimeHookIngestResponse;
		} finally {
			if (hookIngestResourceUsageJournalContext && !hookNotificationAlreadyProcessed) {
				recordHookIngestToolCallAndHookCliResourceUsageToJournal(hookIngestResourceUsageJournalContext);
			}
		}
	};

	return {
		ingestRecoverableLifecycleEvent: ingestHookEventOnce,
		ingest: async (input) => {
			const looselyReadHookIngestRequest = input as Partial<RuntimeHookIngestRequest> | null;
			// 在排空 spool 和持久受理前走同一拒绝路径，避免为已退役会话生成新事件。
			if (typeof looselyReadHookIngestRequest?.taskId === "string" && isHomeAgentSessionId(input.taskId))
				return ingestHookEventOnce(input);
			if (
				deps.drainPendingHookSpoolEntriesBeforeDirectHookIngest &&
				typeof looselyReadHookIngestRequest?.workspaceId === "string" &&
				typeof looselyReadHookIngestRequest.taskId === "string"
			) {
				await deps.drainPendingHookSpoolEntriesBeforeDirectHookIngest(
					looselyReadHookIngestRequest.workspaceId.trim(),
					looselyReadHookIngestRequest.taskId.trim(),
				);
			}
			const hookEventDeliveryIdempotencyKey = looselyReadHookIngestRequest?.hookEventDeliveryIdempotencyKey;
			if (typeof hookEventDeliveryIdempotencyKey !== "string") {
				return await ingestHookEventOnce(input);
			}
			const scopedHookDeliveryKey = JSON.stringify([
				input.workspaceId,
				input.taskId,
				input.hookRuntimeSessionIncarnationId ?? null,
				hookEventDeliveryIdempotencyKey,
			]);
			const inFlightResponse = hookIngestResponsesInFlightByDeliveryIdempotencyKey.get(scopedHookDeliveryKey);
			if (inFlightResponse !== undefined) {
				return await inFlightResponse;
			}
			const response = deps.recoverableHookReviewLifecycleEventDeliveries
				? deps.recoverableHookReviewLifecycleEventDeliveries.ingest(
						input,
						ingestHookEventOnce,
						deps.ingestsHookEventsReplayedFromAgentSessionPtyHostSpool === true,
					)
				: ingestHookEventOnce(input);
			hookIngestResponsesInFlightByDeliveryIdempotencyKey.set(scopedHookDeliveryKey, response);
			try {
				return await response;
			} finally {
				hookIngestResponsesInFlightByDeliveryIdempotencyKey.delete(scopedHookDeliveryKey);
			}
		},
	};
}
