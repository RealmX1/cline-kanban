import { dispatchUnlessSwitching } from "../agent-conversation/native-chat-switch-guard";
import {
	isNativeIndependentUserTurnSubmissionKnownNotStarted,
	resolveNativeIndependentUserTurnQueryRetryNotBeforeEpochMs,
} from "../core/queued-task-prompt-native-independent-user-turn-query-recovery";
import { isReadOnlyHistoricalQueuedDelivery } from "../core/retired-message-delivery-history";
import type { TaskChatDeliveryWriteValidator } from "../core/task-chat-delivery-write-validation";
import { getWorkspaceTaskExecutionFenceRegistry } from "../state/workspace-task-execution-fence-registries";
// 排队 prompt 的出队引擎：agent 这一轮停下来 → 从该任务的 durable 队列里认领队首（及被合并开关链住的
// 那一串）→ 经既有三 transport 统一发送出口发出去 → 按回执结算。
//
// 「能不能发」的判据全在 src/core/queued-task-prompt-delivery-dispatch-eligibility.ts（纯谓词），
// 「回执 → 去向」全在 src/core/queued-task-prompt-delivery-outcome-routing.ts（纯函数），
// 持久化与并发互斥全在 src/state/queued-task-prompt-delivery-store.ts。本模块只做编排与副作用。
//
// ## 三条触发源，缺一不可
//
//   (a) 停止边沿 —— 主路径。挂在 runtime-state-hub 的 summary 汇聚点上（三 transport 唯一交汇处），
//       且位于「0 客户端提前返回」**之前**：关掉浏览器标签页，队列照样在 agent 停下时排空。
//   (b) 队列被改动之后立刻尝试一次 —— 覆盖「用户在 agent 已经闲着的时候排了一条」。那时根本不存在
//       未来的边沿，只靠 (a) 会永远躺着。语义也对：当前这一轮已经结束了。
//   (c) 60s 兜底 sweep —— 覆盖「阻塞条件自行解除却没有新边沿」（恢复守卫 30 分钟兜底过期、PTY 单飞槽
//       里那条程序化投递失败了没开新一轮）以及「别的进程改了队列文件」（CLI 删任务 / 并存实例）。
//
// ## 一轮至多交出一次
//
// 每次真正交给 transport（无论结果）都记下当时的轮次键（incarnation + turnSequence），同一轮内不再出队，
// 直到 agent 开始新的一轮。两个理由：
//   ① 可重试失败（人正在框里打字 → 让位到超时）如果能在 sweep 里立刻重投，就会把人的输入框一次次让位
//      到超时，三次之后把一条完全正常的排队意图判死。等下一轮才是「排队」的语义。
//   ② Cline SDK / ACP 是同步确认的，确认之后 summary 翻成 generating 之前有几十毫秒的空档；没有这条，
//      sweep 或另一条边沿会把第二条也塞进同一轮，破坏用户选定的「一轮一条」。
// 轮次记账只在进程内。跨进程防重投依赖持久认领、交付状态和托管权复核。
//
// ## 重启盖章是持续屏障，不是启动时的一次性动作
//
// 启动清扫只在进程起来那一刻看一眼心跳。上一个实例崩溃（或整机快速重启）后心跳文件还新鲜，要等满宽限期
// 才判死——新实例若在这 2 分钟内起来，启动清扫会以为旧托管者还活着而跳过盖章，之后就再也没人盖了，
// 旧 prompt 会在下一次恢复会话后不经提醒直接发出。所以：
//   - 每次尝试出队前，队首条目的托管者若不是本实例，先重读心跳、把托管者已死的条目盖章并接管；
//   - 60s 兜底 sweep 对每个 workspace 做同一件事；
//   - 托管者仍活着的条目由门控 -1（queued_under_another_live_kanban_runtime_instance）挡住：只有托管者发它。
//
// ## 与其他程序化投递共用出口
//
// 队列位于统一发送出口之上。PTY 单飞槽被其他投递占用时让路，剩余 TOCTOU 窗口被替代的投递
// 按真实回执决定是否可重试。人排的条目不写程序化注入账本；无截止时刻的长期等待不适用该账本的有界收敛约定。
// 已退役的 RVF 自动条目只用于历史读取，不参与认领、调度、计时或重启恢复。
//
// ## 程序化条目（`kanban task message --deliver-when-agent-idle`）
//
// 普通后台调用方可以把一条投递排进来，等 agent 空闲再交出。它与人排的条目走同一套门控与触发源，只差四处：
//   - 交给终端投递时用**调用方的** idempotency key 与 source：交出之后的取消、账本回写与不带 flag 的
//     `kanban task message` 逐字相同；
//   - 回执一次定终身，绝不回队首（store 的 settleQueuedTaskPromptDelivery 执行）；每个落定点都把真实终端回执
//     随结算带进 store，由 store 镜像进账本；
//   - 截止时刻（expiresAt）由精确定时器执行写盘收敛，账本回执不必等 60s sweep；
//   - 兜底 sweep 额外对一次账：已落定的程序化条目，账本却还 pending 的，补写。

import { randomUUID } from "node:crypto";
import { readClaudeCodeUsageLimitResetsAtMs } from "../agent-session-history/claude-code-usage-limit-reset-time-reader";
import {
	NativeIndependentUserTurnDeliveryError,
	readCurrentTuiNativeConversationTurns,
} from "../codex-native-session-protocol/native-independent-user-turn-delivery-gate";
import { isStructuredConversationSession } from "../core/agent-catalog";
import { classifyAgentTurnFailureType } from "../core/agent-turn-failure-reported-by-harness";
import type {
	MessageProvenance,
	QueuedTaskPromptDeliveryEntry,
	QueuedTaskPromptDispatchBlockReason,
	QueuedTaskPromptInFlightDeliveryCancelResult,
	RuntimeAgentId,
	RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	RuntimeTaskChatSendRequest,
	RuntimeTaskChatSendResponse,
	RuntimeTaskSessionSummary,
	WorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../core/api-contract";
import { deliveredMessageText, queuedMessagePresentation } from "../core/managed-task-prompt-delivery";
import { normalizePromptTextForUsageMatching } from "../core/prompt-draft-user-prompt-matching";
import {
	buildAgentResponseGenerationStopEdgeDedupeKey,
	buildAgentResponseGenerationStopEventIdentity,
	isQueuedTaskPromptDeliveryAwaitingDispatch,
	isQueuedTaskPromptDeliveryClaimStillCurrentForSession,
	resolveQueuedPromptDispatchBlockReason,
	resolveQueuedTaskPromptAgentTurnFailureDeliveryHold,
	resolveReclaimedAgentSessionWakeAttemptKey,
	shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead,
} from "../core/queued-task-prompt-delivery-dispatch-eligibility";
import { buildMergedQueuedTaskPromptDeliveryText } from "../core/queued-task-prompt-delivery-merge";
import {
	type QueuedTaskPromptDeliverySettlement,
	routeQueuedTaskPromptDeliveryRejectedBeforeTransportAccepted,
	routeQueuedTaskPromptDeliveryTerminalOutcome,
} from "../core/queued-task-prompt-delivery-outcome-routing";
import { buildRuntimeQueuedTaskPromptDeliveryProjectionsByTaskId } from "../core/queued-task-prompt-delivery-projection";
import {
	type InactivityReclaimedTaskSessionProgrammaticWakeOutcome,
	resolveSessionFacets,
} from "../core/session-activity";
import {
	MONITORING_NOTIFICATION_SOURCE,
	MONITORING_UNSUBSCRIBED_CANCELLATION_FAILURE_NOTE,
	type MonitoringDeliveryAuthorizationVerdict,
} from "../dispatched-work-monitoring/observation";
import { reconcileManagedTaskPromptDeliveryReceipts } from "../state/managed-task-prompt-delivery-coordinator";
import { reconcileInjectionLedgerWithSettledProgrammaticInjections } from "../state/mirror-queued-programmatic-injection-outcomes-into-injection-ledger";
import {
	claimNextQueuedTaskPromptDeliveryRunForDispatch,
	isQueuedTaskPromptDeliveryProgrammaticInjection,
	markQueuedTaskPromptDeliveryHandedToTransport,
	mutateWorkspaceQueuedTaskPromptDeliveries,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
	recordQueuedProgrammaticDeliveryReclaimedAgentSessionWakeAttempt,
	releaseQueuedTaskPromptDeliveryClaim,
	settleExpiredQueuedTaskPromptDeliveries,
	settleQueuedProgrammaticDeliveryReclaimedAgentSessionWakeAttempt,
	settleQueuedTaskPromptDelivery,
	stampQueuedTaskPromptDeliveriesThatSurvivedRuntimeRestart,
} from "../state/queued-task-prompt-delivery-store";
import { updateQueuedTaskPromptNativeIndependentUserTurnQueryRecovery } from "../state/queued-task-prompt-native-independent-user-turn-query-recovery";
import { loadPersistedWorkspaceStateById } from "../state/workspace-state";
import { CLAUDE_INBOX_DELIVERY_ENABLED } from "../terminal/claude-inbox-delivery";
import {
	TASK_CHAT_INPUT_DELIVERY_WORST_CASE_SETTLEMENT_BUDGET_MS,
	type TaskChatInputDeliveryOutcome,
	type TaskChatInputDeliveryOutcomeObserver,
} from "../terminal/session-manager";
import type { RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import { reconcileLateClaudeInboxDeliveries } from "./late-native-acceptance-confirmation-of-unconfirmed-managed-prompt-deliveries";
import { createNativeIndependentUserTurnBeforeSubmissionValidator } from "./native-independent-user-turn-before-submission-validator";
import { checkResumedProgrammaticDeliveryTarget } from "./resumed-programmatic-delivery-target";

// 发送出口的 source 标记。带 source 即被统一发送出口判为「后台自动注入」（deferWhileUserTurn=true），
// 于是 agent 停在模态待答时 PTY 侧会让位——这是门控 3 之外的**第二道**保险。
export const QUEUED_TASK_PROMPT_DELIVERY_CHAT_MESSAGE_SOURCE = "kanban_prompt_queue";

export const QUEUED_TASK_PROMPT_DELIVERY_FALLBACK_SWEEP_INTERVAL_MS = 60_000;

// PTY 回执的等待上限：契约保证的最坏收敛预算 + 余量。超过它还没回执，说明内存登记已经丢了
// （换代竞态 / teardown 漏报）——按「语义暧昧」落终态交给人，绝不无限挂着把整条队列堵死。
const PROGRAMMATIC_TERMINAL_DELIVERY_OUTCOME_WAIT_MARGIN_MS = 30_000;

// 会话状态变化导致阻塞原因变化时重发投影的去抖窗口：agent 回合期间 summary 以 50ms 攒批刷新。
const PROJECTION_REBROADCAST_DEBOUNCE_MS = 150;

function isMonitoringNotificationEntry(entry: QueuedTaskPromptDeliveryEntry): boolean {
	return entry.programmaticInjectionLedgerReceiptLink?.injectionSource === MONITORING_NOTIFICATION_SOURCE;
}

function isQuestionReply(entry: QueuedTaskPromptDeliveryEntry) {
	return entry.programmaticInjectionLedgerReceiptLink?.injectionSource === "question-reply";
}
const invalidQuestionSettlement: QueuedTaskPromptDeliverySettlement = {
	outcome: "cancelled",
	failureNote: "提问会话已变或暂不可接收，处理记录已保留。",
	terminalDeliveryReceiptForInjectionLedger: {
		status: "delivery_failed",
		reason: "cancelled_before_delivery",
		failureNote: "原提问会话无法核实。",
	},
};
function isChairEntry(entry: QueuedTaskPromptDeliveryEntry) {
	return entry.programmaticInjectionLedgerReceiptLink?.injectionSource === "chief_of_staff";
}
const invalidChairSettlement: QueuedTaskPromptDeliverySettlement = {
	outcome: "cancelled",
	failureNote: "主持任期、委托或依据已变，投递已取消。",
	terminalDeliveryReceiptForInjectionLedger: {
		status: "delivery_failed",
		reason: "cancelled_before_delivery",
		failureNote: "主持授权已失效。",
	},
};
function isOfflineMonitoringRecipient(entry: QueuedTaskPromptDeliveryEntry, summary: RuntimeTaskSessionSummary | null) {
	return isMonitoringNotificationEntry(entry) && (!summary || resolveSessionFacets(summary).liveness !== "live");
}

const offlineMonitoringSettlement: QueuedTaskPromptDeliverySettlement = {
	outcome: "terminal_failure",
	failureNote: "监督会话已不在线，工作监控不会唤醒它。",
	terminalDeliveryReceiptForInjectionLedger: {
		status: "delivery_failed",
		reason: "session_ended_before_delivery",
		submissionMayHaveStarted: false,
	},
};

const deferredMonitoringSettlement: QueuedTaskPromptDeliverySettlement = {
	outcome: "terminal_failure",
	failureNote: "监督会话当前处于暂停或暂不可核验状态，工作监控已暂缓本次投递。",
	terminalDeliveryReceiptForInjectionLedger: {
		status: "delivery_failed",
		reason: "session_ended_before_delivery",
		submissionMayHaveStarted: false,
	},
};

const unsubscribedMonitoringSettlement: QueuedTaskPromptDeliverySettlement = {
	outcome: "cancelled",
	failureNote: MONITORING_UNSUBSCRIBED_CANCELLATION_FAILURE_NOTE,
	terminalDeliveryReceiptForInjectionLedger: {
		status: "delivery_failed",
		reason: "cancelled_before_delivery",
		failureNote: MONITORING_UNSUBSCRIBED_CANCELLATION_FAILURE_NOTE,
	},
};

// 程序化条目截止定时器在截止时刻之后再多等这一点才去收敛：过期判据是 `now >= expiresAt`，定时器偶尔会早到
// 一两毫秒，早到的那一次什么都收敛不了、又不会再有下一次。
const PROGRAMMATIC_INJECTION_DEADLINE_SETTLEMENT_MARGIN_MS = 25;

// 「交出去了，但不知道有没有送到」时写进账本的原因。两处走得到：出口之外的包装层抛错（出口自己兜住一切
// 异常，实际走不到）、PTY 在最坏预算 + 余量之后仍没回执（内存登记丢了）。契约里没有一个原因的字面恰好是
// 「不知道」；选它是因为它的处置——「谨慎：文本可能残留，重投前宜人工确认」——正是此时调用方该做的事，
// 而任何「确定没送到」的原因都会诱导调用方立刻重投、把同一段话送两遍。
const INJECTION_LEDGER_RECEIPT_WHEN_DELIVERY_OUTCOME_IS_UNKNOWN = {
	status: "delivery_failed",
	reason: "submit_confirmation_budget_exhausted",
} as const;

export interface QueuedTaskPromptDeliveryDispatcherDependencies {
	isTaskConversationSessionReportExecutionAllowed?: (
		workspaceId: string,
		origin: NonNullable<QueuedTaskPromptDeliveryEntry["taskConversationSessionReportOrigin"]>,
	) => Promise<boolean>;
	// 三 transport 合并后的会话摘要（runtime-server 的 findRuntimeSessionSummary）。
	getTaskSessionSummary: (workspaceId: string, taskId: string) => RuntimeTaskSessionSummary | null;
	// 仅 PTY 有意义；没有终端会话的 task 恒返回 false。
	hasPendingProgrammaticTaskChatInputDelivery: (workspaceId: string, taskId: string) => boolean;
	// 人工补投去重（见 isQueuedProgrammaticPromptEligibleForHumanDeliveryDedupe）：入队之后同一会话里已由人工送达的
	// 同一内容。缺省（单测或无终端会话）时不去重。
	findHumanNativeInputAlreadyDeliveringQueuedProgrammaticPrompt?: (
		workspaceId: string,
		taskId: string,
		input: {
			text: string;
			acceptedNotBeforeMs: number;
			runtimeSessionIncarnationId: string;
			otherKanbanDeliveryTexts: readonly string[];
		},
	) => NonNullable<QueuedTaskPromptDeliverySettlement["matchedHumanNativeInput"]> | null;
	ensureResumedDeliveryWorkspace?: (workspaceId: string) => Promise<void>;
	resolveWorkspaceScope: (workspaceId: string) => RuntimeTrpcWorkspaceScope | null;
	// 队首是程序化条目、会话被看板空闲回收且记录干净时，唤醒它以便投递（runtime-api 的同名入口，含任务层执行
	// 资格核对）。缺省（单测或旧装配）时不唤醒，条目照旧等待 session_not_live。
	wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery?: (
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	) => Promise<InactivityReclaimedTaskSessionProgrammaticWakeOutcome>;
	// 跨实例认领导入、本机尚未首次启动的主会话（读卡判定，见 core 同名判据）：它还没有运行代际，也就没有「轮」，
	// 程序化队首要先唤醒它。缺省时按 false，这类条目照旧等待 session_not_live。
	isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch?: (
		workspaceId: string,
		summary: RuntimeTaskSessionSummary,
	) => Promise<boolean>;
	// 工作监控摘要写入前复核监督订阅资格：退订或资格失效在写入前取消并放行后续队列；暂时不可读则只暂缓不取消。
	checkQuestionReply?: (
		workspaceId: string,
		sessionId: string,
		taskId: string,
		key: string,
		final: boolean,
	) => Promise<boolean>;
	checkChairDelivery?: (
		workspace: string,
		taskId: string,
		key: string,
		text: string,
	) => Promise<null | ((() => () => void) & { trial?: boolean })>;
	isMonitoringDeliveryAuthorized?: (input: {
		workspaceId: string;
		conversationSessionId: string;
		idempotencyKey: string;
	}) => Promise<MonitoringDeliveryAuthorizationVerdict | boolean> | MonitoringDeliveryAuthorizationVerdict | boolean;
	// 既有三 transport 统一发送出口。observer 只在 PTY 分支返回 accepted_pending_submit_confirmation 时
	// 才会被调用，且恰好一次。
	sendThroughTaskChatTransports: (
		scope: RuntimeTrpcWorkspaceScope,
		request: RuntimeTaskChatSendRequest,
		onProgrammaticTerminalDeliverySettled: TaskChatInputDeliveryOutcomeObserver,
		injectionLedgerTaskId?: string,
		validateBeforeTerminalWrite?: TaskChatDeliveryWriteValidator,
		humanQueuedAt?: number,
		metadata?: {
			contextPrefix?: string;
			displayText?: string;
			provenance: MessageProvenance;
			onStartupWireSha256?: (digest: string) => void;
		},
	) => Promise<RuntimeTaskChatSendResponse>;
	// 既有 cancelTaskChatDelivery（PTY 单飞槽的取消）。
	cancelProgrammaticTerminalDelivery: (
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		idempotencyKey: string,
	) => Promise<QueuedTaskPromptInFlightDeliveryCancelResult>;
	// prompt library 每条条目此刻正文的 sha256；读不到返回 null。
	isSessionTransportSwitchPending?: (workspaceId: string, taskId: string) => Promise<boolean>;
	readPromptLibraryEntryTextSha256ByEntryId: (workspaceId: string) => Promise<ReadonlyMap<string, string> | null>;
	onProjectedQueueChanged: (
		workspaceId: string,
		projectedEntriesByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	) => void;
	readNativeConversationTurns?: typeof readCurrentTuiNativeConversationTurns;
	readClaudeCodeUsageLimitResetsAtMs?: typeof readClaudeCodeUsageLimitResetsAtMs;
	nativeTurnCompletionPollIntervalMs?: number;
	now?: () => number;
	createDispatchIdempotencyKey?: () => string;
	fallbackSweepIntervalMs?: number;
	programmaticTerminalDeliveryOutcomeWaitBudgetMs?: number;
	warn?: (message: string) => void;
	// 本实例的进程身份与活性来源（见 runtime-process-instance-heartbeat-registry.ts）。三者齐备才启用托管门与
	// 持续盖章屏障；缺省（单测）时两者都不启用。
	runtimeProcessInstanceCustody?: {
		thisRuntimeProcessInstanceId: string;
		runtimeProcessStartedAtEpochMs: number;
		readLiveRuntimeProcessInstanceIds: () => Promise<ReadonlySet<string>>;
		readCustodianLiveness?: (id: string) => Promise<"live" | "dead" | "unknown">;
	};
}

export interface QueuedTaskPromptDeliveryDispatcher {
	// 触发源 (a)：由 runtime-state-hub 在 summary 汇聚点上逐条喂入。
	observeTaskSessionSummary(workspaceId: string, summary: RuntimeTaskSessionSummary): void;
	// 触发源 (b)：队列被 API 改过之后调用。刷新缓存、重发投影、并对该 task 尝试一次出队。
	notifyQueueMutated(
		workspaceId: string,
		taskId: string,
		snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot,
	): Promise<void>;
	// 队列文件被旁路改过后刷新缓存与投影。首次接回的程序等待补一次出队检查。
	notifyQueueRewrittenOutsideDispatcher(
		workspaceId: string,
		snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot,
	): Promise<void>;
	// 取消一条**已经交给 transport** 的条目。不是 handed_to_transport 的返回 null（由 store 的 cancel 意图处理）。
	cancelInFlightQueuedPromptDelivery(
		workspaceId: string,
		taskId: string,
		queueEntryId: string,
	): Promise<QueuedTaskPromptInFlightDeliveryCancelResult | null>;
	buildProjectedEntriesByTaskId(
		workspaceId: string,
		snapshot?: WorkspaceQueuedTaskPromptDeliverySnapshot,
	): Promise<RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId>;
	requestDispatchAttempt(workspaceId: string, taskId: string): void;
	runFallbackSweep(): Promise<void>;
	forgetWorkspace(workspaceId: string): void;
	start(): void;
	// handover 只停止新认领和后继重试；已经认领并进入投递链的工作仍可在完整写前核验下收尾。
	pauseNewDispatchAttemptsForRuntimeHandover(): void;
	// 先 pause 再等待。覆盖认领前的异步查询、认领 IO、transport 受理与回执写盘；退出流程统一裁定预算。
	waitForAlreadyStartedDispatchAttemptsToSettleForRuntimeHandover(): Promise<void>;
	stop(): void;
	// 测试用：等所有已排上的出队尝试与投影广播落定。
	whenIdle(): Promise<void>;
}

// 去重只针对程序化长消息（用户决定）：短消息（「继续」「好的」）重复出现是正常对话，不能据此吞掉投递。
const MINIMUM_PROGRAMMATIC_PROMPT_NORMALIZED_CHARACTER_COUNT_FOR_HUMAN_DELIVERY_DEDUPE = 80;

function isQueuedProgrammaticPromptEligibleForHumanDeliveryDedupe(entry: QueuedTaskPromptDeliveryEntry): boolean {
	return (
		// 要求独立原生回合的条目必须作为一次独立回合送达，人工粘贴不能替代它。
		!entry.requiredNativeIndependentUserTurnSessionId &&
		(entry.programmaticInjectionLedgerReceiptLink != null ||
			entry.managedDelivery?.messageType === "programmatic_injection") &&
		normalizePromptTextForUsageMatching(entry.text).length >=
			MINIMUM_PROGRAMMATIC_PROMPT_NORMALIZED_CHARACTER_COUNT_FOR_HUMAN_DELIVERY_DEDUPE
	);
}

function buildTaskKey(workspaceId: string, taskId: string): string {
	return `${workspaceId}::${taskId}`;
}

function listAwaitingDispatchEntries(
	snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot,
	taskId: string,
	nowEpochMs: number,
): QueuedTaskPromptDeliveryEntry[] {
	return (snapshot.entriesByTaskId[taskId] ?? []).filter((entry) =>
		isQueuedTaskPromptDeliveryAwaitingDispatch(entry, nowEpochMs),
	);
}

export function createQueuedTaskPromptDeliveryDispatcher(
	deps: QueuedTaskPromptDeliveryDispatcherDependencies,
): QueuedTaskPromptDeliveryDispatcher {
	const now = deps.now ?? (() => Date.now());
	const createDispatchIdempotencyKey =
		deps.createDispatchIdempotencyKey ?? (() => `kanban-prompt-queue:${randomUUID()}`);
	const fallbackSweepIntervalMs =
		deps.fallbackSweepIntervalMs ?? QUEUED_TASK_PROMPT_DELIVERY_FALLBACK_SWEEP_INTERVAL_MS;
	const programmaticTerminalDeliveryOutcomeWaitBudgetMs =
		deps.programmaticTerminalDeliveryOutcomeWaitBudgetMs ??
		TASK_CHAT_INPUT_DELIVERY_WORST_CASE_SETTLEMENT_BUDGET_MS + PROGRAMMATIC_TERMINAL_DELIVERY_OUTCOME_WAIT_MARGIN_MS;
	const warn = deps.warn ?? (() => {});
	const custody = deps.runtimeProcessInstanceCustody ?? null;

	const knownWorkspaceIds = new Set<string>();
	const cachedSnapshotByWorkspaceId = new Map<string, WorkspaceQueuedTaskPromptDeliverySnapshot>();
	const reportExecutionQualificationByWorkspaceAndEntryId = new Map<string, Map<string, boolean>>();
	const refreshReportExecutionQualification = async (
		workspaceId: string,
		entry: QueuedTaskPromptDeliveryEntry,
	): Promise<boolean> => {
		if (!entry.taskConversationSessionReportOrigin) return true;
		const allowed =
			(await deps
				.isTaskConversationSessionReportExecutionAllowed?.(workspaceId, entry.taskConversationSessionReportOrigin)
				.catch(() => false)) ?? false;
		let qualifications = reportExecutionQualificationByWorkspaceAndEntryId.get(workspaceId);
		if (!qualifications) {
			qualifications = new Map();
			reportExecutionQualificationByWorkspaceAndEntryId.set(workspaceId, qualifications);
		}
		qualifications.set(entry.queueEntryId, allowed);
		return allowed;
	};
	const snapshotLoadByWorkspaceId = new Map<string, Promise<WorkspaceQueuedTaskPromptDeliverySnapshot>>();
	const previousStopEventIdentityByTaskKey = new Map<string, string | null>();
	const handedOffAtTurnKeyByTaskKey = new Map<string, string>();
	const inFlightAttemptByTaskKey = new Map<string, Promise<void>>();
	const rerunRequestedTaskKeys = new Set<string>();
	// 队首「为什么还没发」的上一次观察：阻塞原因，加上暂扣的错误类型（暂扣借用 agent_still_generating，只比原因看不出变化）。
	const lastObservedHeadWaitByTaskKey = new Map<string, string>();
	// 触限的恢复时刻是账号级配额信息，不进会话摘要、投影与推流；只在这里按需从 agent 自己的转录读，留在内存。
	const usageLimitResetByTaskKey = new Map<string, { failureObservedAtMs: number; resetsAtMs: number | null }>();
	const lastBroadcastProjectionFingerprintByWorkspaceId = new Map<string, string>();
	let projectionBroadcastSequence = 0;
	const lastCompletedProjectionBroadcastSequenceByWorkspaceId = new Map<string, number>();
	const projectionRebroadcastTimerByWorkspaceId = new Map<string, NodeJS.Timeout>();
	const programmaticInjectionDeadlineTimerByWorkspaceId = new Map<
		string,
		{ timer: NodeJS.Timeout; firesForDeadlineAtEpochMs: number }
	>();
	const nativeTurnPollTimerByTaskKey = new Map<string, NodeJS.Timeout>();
	const pendingOperations = new Set<Promise<unknown>>();
	let fallbackSweepTimer: NodeJS.Timeout | null = null;
	let stopped = false;
	let resolveStopped: () => void = () => {};
	const whenStopped = new Promise<void>((resolve) => {
		resolveStopped = resolve;
	});
	let newDispatchAttemptsArePausedForRuntimeHandover = false;

	const track = <T>(operation: Promise<T>): Promise<T> => {
		pendingOperations.add(operation);
		void operation
			.catch(() => undefined)
			.finally(() => {
				pendingOperations.delete(operation);
			});
		return operation;
	};

	const clearProgrammaticInjectionDeadlineTimer = (workspaceId: string): void => {
		const armed = programmaticInjectionDeadlineTimerByWorkspaceId.get(workspaceId);
		if (armed) {
			clearTimeout(armed.timer);
			programmaticInjectionDeadlineTimerByWorkspaceId.delete(workspaceId);
		}
	};

	// 每个 workspace 一个定时器，对准「还在等空闲的程序化条目里最早的截止时刻」。到点写盘收敛成 expired，
	// store 随即把 agent_never_became_idle_before_queued_delivery_deadline 镜像进账本——调用方给的上限因此是
	// 毫秒级兑现，而不是「上限 + 至多 60s」。人排的条目不进这里：它们过期不需要回执，投影就地显示即可。
	const armProgrammaticInjectionDeadlineTimer = (
		workspaceId: string,
		snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot,
	): void => {
		if (stopped || newDispatchAttemptsArePausedForRuntimeHandover) {
			return;
		}
		let earliestDeadlineAtEpochMs: number | null = null;
		for (const entries of Object.values(snapshot.entriesByTaskId)) {
			for (const entry of entries) {
				if (isReadOnlyHistoricalQueuedDelivery(entry)) continue;
				if (
					entry.deliveryState === "queued" &&
					isQueuedTaskPromptDeliveryProgrammaticInjection(entry) &&
					(!custody ||
						!entry.custodianRuntimeProcessInstanceId ||
						entry.custodianRuntimeProcessInstanceId === custody.thisRuntimeProcessInstanceId)
				) {
					earliestDeadlineAtEpochMs =
						earliestDeadlineAtEpochMs === null
							? entry.expiresAt
							: Math.min(earliestDeadlineAtEpochMs, entry.expiresAt);
				}
			}
		}
		const armed = programmaticInjectionDeadlineTimerByWorkspaceId.get(workspaceId);
		if (earliestDeadlineAtEpochMs === null) {
			clearProgrammaticInjectionDeadlineTimer(workspaceId);
			return;
		}
		if (armed?.firesForDeadlineAtEpochMs === earliestDeadlineAtEpochMs) {
			return;
		}
		clearProgrammaticInjectionDeadlineTimer(workspaceId);
		const timer = setTimeout(
			() => {
				programmaticInjectionDeadlineTimerByWorkspaceId.delete(workspaceId);
				void track(
					(async () => {
						const settled = await expireWaitingEntries(workspaceId, now());
						await commitSnapshotAndBroadcast(workspaceId, settled);
					})(),
				).catch((error: unknown) => {
					warn(
						`[queued-prompt] programmatic-deadline-settlement-failed workspaceId=${workspaceId} reason=${String(error)}`,
					);
				});
			},
			Math.max(0, earliestDeadlineAtEpochMs - now()) + PROGRAMMATIC_INJECTION_DEADLINE_SETTLEMENT_MARGIN_MS,
		);
		timer.unref?.();
		programmaticInjectionDeadlineTimerByWorkspaceId.set(workspaceId, {
			timer,
			firesForDeadlineAtEpochMs: earliestDeadlineAtEpochMs,
		});
	};

	const rememberSnapshot = (workspaceId: string, snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot): void => {
		knownWorkspaceIds.add(workspaceId);
		cachedSnapshotByWorkspaceId.set(workspaceId, snapshot);
		const reportIds = new Set(
			Object.values(snapshot.entriesByTaskId)
				.flat()
				.filter((entry) => entry.taskConversationSessionReportOrigin)
				.map((entry) => entry.queueEntryId),
		);
		for (const id of reportExecutionQualificationByWorkspaceAndEntryId.get(workspaceId)?.keys() ?? [])
			if (!reportIds.has(id)) reportExecutionQualificationByWorkspaceAndEntryId.get(workspaceId)?.delete(id);
		armProgrammaticInjectionDeadlineTimer(workspaceId, snapshot);
		if (stopped) return;
		for (const [taskId, entries] of Object.entries(snapshot.entriesByTaskId)) {
			const head = entries.find((entry) => isQueuedTaskPromptDeliveryAwaitingDispatch(entry, now()));
			const retryAt = head ? resolveNativeIndependentUserTurnQueryRetryNotBeforeEpochMs(head) : null;
			if (
				retryAt == null ||
				head?.deliveryState !== "queued" ||
				(custody && head.custodianRuntimeProcessInstanceId !== custody.thisRuntimeProcessInstanceId)
			)
				continue;
			const key = buildTaskKey(workspaceId, taskId);
			const priorTimer = nativeTurnPollTimerByTaskKey.get(key);
			if (priorTimer) clearTimeout(priorTimer);
			const timer = setTimeout(
				() => {
					nativeTurnPollTimerByTaskKey.delete(key);
					requestDispatchAttempt(workspaceId, taskId);
				},
				Math.max(1, retryAt - now()),
			);
			timer.unref?.();
			nativeTurnPollTimerByTaskKey.set(key, timer);
		}
	};

	// 单飞读取：一次 runtime 启动会水合几百个会话，每个都会喂一条 summary 进来；缓存没建好之前
	// 让它们共用同一次文件读，而不是各读一遍。
	const loadSnapshot = async (workspaceId: string): Promise<WorkspaceQueuedTaskPromptDeliverySnapshot> => {
		const cached = cachedSnapshotByWorkspaceId.get(workspaceId);
		if (cached) {
			return cached;
		}
		const inFlight = snapshotLoadByWorkspaceId.get(workspaceId);
		if (inFlight) {
			return await inFlight;
		}
		const load = readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId).finally(() => {
			snapshotLoadByWorkspaceId.delete(workspaceId);
		});
		snapshotLoadByWorkspaceId.set(workspaceId, load);
		const snapshot = await load;
		rememberSnapshot(workspaceId, snapshot);
		return snapshot;
	};

	const readKnownUsageLimitResetsAtMs = (
		workspaceId: string,
		summary: RuntimeTaskSessionSummary | null,
	): number | null => {
		const known = summary && usageLimitResetByTaskKey.get(buildTaskKey(workspaceId, summary.taskId));
		return known && known.failureObservedAtMs === summary.agentTurnFailureReportedByHarness?.observedAtMs
			? known.resetsAtMs
			: null;
	};

	// 每次失败只读一回（读取方自己会等转录落盘）。读到之前、读不到时都按固定上限暂扣。
	const readUsageLimitResetTimeOnce = (workspaceId: string, summary: RuntimeTaskSessionSummary): void => {
		const taskKey = buildTaskKey(workspaceId, summary.taskId);
		const failure = summary.agentTurnFailureReportedByHarness;
		if (!failure || classifyAgentTurnFailureType(failure.failureType) !== "usage_limit") {
			usageLimitResetByTaskKey.delete(taskKey);
			return;
		}
		const failureObservedAtMs = failure.observedAtMs;
		const transcriptPath = summary.agentNativeConversationSessionIdentity?.transcriptPath;
		if (!transcriptPath || usageLimitResetByTaskKey.get(taskKey)?.failureObservedAtMs === failureObservedAtMs) return;
		usageLimitResetByTaskKey.set(taskKey, { failureObservedAtMs, resetsAtMs: null });
		void track(
			(deps.readClaudeCodeUsageLimitResetsAtMs ?? readClaudeCodeUsageLimitResetsAtMs)({
				transcriptPath,
				failureObservedAtMs,
			}).then((resetsAtMs) => {
				if (
					resetsAtMs === null ||
					usageLimitResetByTaskKey.get(taskKey)?.failureObservedAtMs !== failureObservedAtMs
				)
					return;
				usageLimitResetByTaskKey.set(taskKey, { failureObservedAtMs, resetsAtMs });
				requestDispatchAttempt(workspaceId, summary.taskId);
				// 恢复时刻可能已经过了：队首若又被别的原因挡住，投递尝试不会广播，界面会一直说触限。
				scheduleProjectionRebroadcast(workspaceId);
			}),
		).catch((error: unknown) => {
			warn(`[queued-prompt] usage-limit-reset-time-read-failed workspaceId=${workspaceId} reason=${String(error)}`);
		});
	};

	const resolveSessionBlockReasonForEntry = (
		workspaceId: string,
		entry: QueuedTaskPromptDeliveryEntry,
		summary: RuntimeTaskSessionSummary | null,
		persistedAgentId?: RuntimeAgentId,
	): QueuedTaskPromptDispatchBlockReason | null =>
		resolveQueuedPromptDispatchBlockReason({
			headEntry: entry,
			sessionSummary: summary,
			persistedAgentId,
			hasPendingProgrammaticTaskChatInputDelivery: deps.hasPendingProgrammaticTaskChatInputDelivery(
				workspaceId,
				entry.taskId,
			),
			nowEpochMs: now(),
			usageLimitResetsAtMs: readKnownUsageLimitResetsAtMs(workspaceId, summary),
			thisRuntimeProcessInstanceId: custody?.thisRuntimeProcessInstanceId ?? null,
			isTaskExecutionFencedByPeerInstanceOwnershipTransfer:
				getWorkspaceTaskExecutionFenceRegistry(workspaceId).readTaskExecutionFence(
					summary?.taskConversationSessionMetadata?.workspaceTaskId ?? entry.workspaceTaskId ?? entry.taskId,
				) !== null,
		});

	const resolveFailureHoldForEntry = (
		workspaceId: string,
		entry: QueuedTaskPromptDeliveryEntry,
		summary: RuntimeTaskSessionSummary | null,
	) =>
		resolveQueuedTaskPromptAgentTurnFailureDeliveryHold(
			entry,
			summary,
			now(),
			readKnownUsageLimitResetsAtMs(workspaceId, summary),
		);

	const resolveBlockReasonForEntry = (
		workspaceId: string,
		entry: QueuedTaskPromptDeliveryEntry,
		summary: RuntimeTaskSessionSummary | null,
		persistedAgentId?: RuntimeAgentId,
	): QueuedTaskPromptDispatchBlockReason | null =>
		resolveSessionBlockReasonForEntry(workspaceId, entry, summary, persistedAgentId) ??
		(entry.taskConversationSessionReportOrigin &&
		reportExecutionQualificationByWorkspaceAndEntryId.get(workspaceId)?.get(entry.queueEntryId) !== true
			? "session_report_execution_qualification_pending"
			: null);

	const hasHandedOffDeliveryInTurn = (workspaceId: string, taskId: string, turnKey: string | null): boolean =>
		turnKey !== null && handedOffAtTurnKeyByTaskKey.get(buildTaskKey(workspaceId, taskId)) === turnKey;

	const expireWaitingEntries = (workspaceId: string, nowEpochMs: number) =>
		settleExpiredQueuedTaskPromptDeliveries({
			custodianId: custody?.thisRuntimeProcessInstanceId,
			workspaceId,
			nowEpochMs,
			describeDispatchBlock: (entry) => {
				const summary = deps.getTaskSessionSummary(workspaceId, entry.taskId);
				const reason = resolveBlockReasonForEntry(workspaceId, entry, summary);
				if (reason) return reason;
				const turnKey = buildAgentResponseGenerationStopEdgeDedupeKey(summary);
				if (!turnKey) return "no_turn_boundary";
				return hasHandedOffDeliveryInTurn(workspaceId, entry.taskId, turnKey)
					? "already_dispatched_this_turn"
					: null;
			},
		});

	const buildProjectedEntriesByTaskId = async (
		workspaceId: string,
		snapshotOverride?: WorkspaceQueuedTaskPromptDeliverySnapshot,
	): Promise<RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId> => {
		const snapshot = snapshotOverride ?? (await loadSnapshot(workspaceId));
		const persistedState = Object.keys(snapshot.entriesByTaskId).some(
			(taskId) => deps.getTaskSessionSummary(workspaceId, taskId) === null,
		)
			? await loadPersistedWorkspaceStateById(workspaceId)
			: null;
		let promptLibraryShaByEntryId: ReadonlyMap<string, string> | null = null;
		try {
			promptLibraryShaByEntryId = await deps.readPromptLibraryEntryTextSha256ByEntryId(workspaceId);
		} catch {
			// 读不到库只影响「来源条目改过没有」这一个提示，退化成「不知道」。
		}
		return buildRuntimeQueuedTaskPromptDeliveryProjectionsByTaskId({
			snapshot,
			resolveDispatchBlockReasonForQueuedEntry: (entry) =>
				resolveBlockReasonForEntry(
					workspaceId,
					entry,
					deps.getTaskSessionSummary(workspaceId, entry.taskId),
					persistedState?.sessions[entry.taskId]?.agentId ??
						persistedState?.board.columns
							.flatMap((column) => column.cards)
							.find((card) => card.id === (entry.workspaceTaskId ?? entry.taskId))?.agentId,
				),
			resolveAgentTurnFailureDeliveryHoldForQueuedEntry: (entry) =>
				resolveFailureHoldForEntry(workspaceId, entry, deps.getTaskSessionSummary(workspaceId, entry.taskId)),
			hasTaskAlreadyHandedOffDeliveryInCurrentAgentTurn: (entry) =>
				hasHandedOffDeliveryInTurn(
					workspaceId,
					entry.taskId,
					buildAgentResponseGenerationStopEdgeDedupeKey(deps.getTaskSessionSummary(workspaceId, entry.taskId)),
				),
			currentPromptLibraryEntryTextSha256ByEntryId: promptLibraryShaByEntryId,
			nowEpochMs: now(),
		});
	};

	// 投影没变就不发：会话状态的每一次 50ms 刷新都走到这里，绝大多数时候什么都没变。
	const broadcastProjectionIfChanged = async (workspaceId: string): Promise<void> => {
		projectionBroadcastSequence += 1;
		const sequence = projectionBroadcastSequence;
		const projected = await buildProjectedEntriesByTaskId(workspaceId);
		// 构建含异步读取，并发时先开始的可能后完成；后开始的已经发出，就不能再用旧快照盖回去。
		if ((lastCompletedProjectionBroadcastSequenceByWorkspaceId.get(workspaceId) ?? 0) > sequence) return;
		lastCompletedProjectionBroadcastSequenceByWorkspaceId.set(workspaceId, sequence);
		const fingerprint = JSON.stringify(projected);
		if (lastBroadcastProjectionFingerprintByWorkspaceId.get(workspaceId) === fingerprint) {
			return;
		}
		lastBroadcastProjectionFingerprintByWorkspaceId.set(workspaceId, fingerprint);
		deps.onProjectedQueueChanged(workspaceId, projected);
	};

	const broadcastProjectionInBackground = (workspaceId: string): void => {
		void track(broadcastProjectionIfChanged(workspaceId)).catch((error: unknown) => {
			warn(`[queued-prompt] projection-broadcast-failed workspaceId=${workspaceId} reason=${String(error)}`);
		});
	};

	const scheduleProjectionRebroadcast = (workspaceId: string): void => {
		if (
			stopped ||
			newDispatchAttemptsArePausedForRuntimeHandover ||
			projectionRebroadcastTimerByWorkspaceId.has(workspaceId)
		) {
			return;
		}
		const timer = setTimeout(() => {
			projectionRebroadcastTimerByWorkspaceId.delete(workspaceId);
			broadcastProjectionInBackground(workspaceId);
		}, PROJECTION_REBROADCAST_DEBOUNCE_MS);
		timer.unref?.();
		projectionRebroadcastTimerByWorkspaceId.set(workspaceId, timer);
	};

	// 队首过期或被外部撤下时可能没有新的交棒事件。用旧快照的持久状态识别换头，
	// 避免按当前时间先过滤掉旧队首，导致下一条等到兜底扫描时也已过期。
	const commitSnapshotAndBroadcast = async (
		workspaceId: string,
		snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot,
	): Promise<void> => {
		const previous = cachedSnapshotByWorkspaceId.get(workspaceId);
		rememberSnapshot(workspaceId, snapshot);
		if (previous && previous !== snapshot) {
			for (const [taskId, entries] of Object.entries(previous.entriesByTaskId)) {
				const oldHead = entries.find((entry) => isQueuedTaskPromptDeliveryAwaitingDispatch(entry, -Infinity));
				if (!oldHead) continue;
				if (
					oldHead.expiresAt > now() &&
					snapshot.entriesByTaskId[taskId]?.some(
						(entry) => entry.queueEntryId === oldHead.queueEntryId && entry.deliveryState !== "cancelled",
					)
				)
					continue;
				const next = listAwaitingDispatchEntries(snapshot, taskId, now())[0];
				if (next && next.queueEntryId !== oldHead.queueEntryId) requestDispatchAttempt(workspaceId, taskId);
			}
		}
		await broadcastProjectionIfChanged(workspaceId);
	};

	// 持续盖章屏障（见文件头「重启盖章是持续屏障」）：重读心跳，给托管者已不在的非终态条目盖 restart-crossing
	// 章并把托管权交给本实例。本实例自己恒算活着——自己的心跳续期失败不该让自己排的队被当成重启残骸。
	const stampEntriesWhoseCustodianIsGone = async (workspaceId: string): Promise<void> => {
		if (custody === null) {
			return;
		}
		let liveRuntimeProcessInstanceIds: ReadonlySet<string>;
		let custodianLivenessObservationAvailable = true;
		try {
			liveRuntimeProcessInstanceIds = await custody.readLiveRuntimeProcessInstanceIds();
		} catch {
			// 读不到心跳按「谁都不活」：多盖章 = 多让人确认一次（安全），漏盖 = 重启后不提醒直接发（事故）。
			liveRuntimeProcessInstanceIds = new Set();
			custodianLivenessObservationAvailable = false;
		}
		const stamped = await stampQueuedTaskPromptDeliveriesThatSurvivedRuntimeRestart({
			workspaceId,
			runtimeProcessStartedAtEpochMs: custody.runtimeProcessStartedAtEpochMs,
			sweepingRuntimeProcessInstanceId: custody.thisRuntimeProcessInstanceId,
			liveRuntimeProcessInstanceIds: new Set([
				...liveRuntimeProcessInstanceIds,
				custody.thisRuntimeProcessInstanceId,
			]),
			nowEpochMs: now(),
			custodianLivenessObservationAvailable,
			readCustodianLiveness: custody.readCustodianLiveness,
			currentTaskSessionSummariesByTaskId: new Map(
				Object.keys((await loadSnapshot(workspaceId)).entriesByTaskId).map((taskId) => [
					taskId,
					deps.getTaskSessionSummary(workspaceId, taskId),
				]),
			),
		});
		if (
			stamped.stampedCount > 0 ||
			stamped.settledProgrammaticInjectionCount > 0 ||
			stamped.recoveredProgrammaticInjectionCount > 0
		) {
			await commitSnapshotAndBroadcast(workspaceId, stamped.snapshot);
		}
	};

	// 等 PTY 回执落定。PTY 分支同步只返回 accepted_pending_submit_confirmation，真实终态只经 observer 回来。
	const createProgrammaticTerminalDeliveryOutcomeWaiter = () => {
		let resolveOutcome: (outcome: TaskChatInputDeliveryOutcome | null) => void = () => {};
		const outcome = new Promise<TaskChatInputDeliveryOutcome | null>((resolve) => {
			resolveOutcome = resolve;
		});
		return {
			observer: ((settledOutcome) => {
				resolveOutcome(settledOutcome);
			}) satisfies TaskChatInputDeliveryOutcomeObserver,
			waitWithinBudget: async (minimumBudgetMs = 0): Promise<TaskChatInputDeliveryOutcome | null> => {
				let budgetTimer: NodeJS.Timeout | null = null;
				const budgetExhausted = new Promise<null>((resolve) => {
					budgetTimer = setTimeout(
						() => resolve(null),
						Math.max(minimumBudgetMs, programmaticTerminalDeliveryOutcomeWaitBudgetMs),
					);
					budgetTimer.unref?.();
				});
				try {
					return await Promise.race([outcome, budgetExhausted, whenStopped.then(() => null)]);
				} finally {
					if (budgetTimer !== null) {
						clearTimeout(budgetTimer);
					}
				}
			},
		};
	};

	const settleHandedOffRun = async (
		workspaceId: string,
		taskId: string,
		queueEntryIds: readonly string[],
		settlement: QueuedTaskPromptDeliverySettlement,
		isCurrentTransportAttemptActive?: (entry: QueuedTaskPromptDeliveryEntry) => boolean,
	) => {
		const snapshot = await settleQueuedTaskPromptDelivery({
			workspaceId,
			taskId,
			queueEntryIds,
			settlement,
			isCurrentTransportAttemptActive,
			nowEpochMs: now(),
		});
		await commitSnapshotAndBroadcast(workspaceId, snapshot);
		return snapshot;
	};

	// 在单飞尝试内执行：先落盘一次尝试（锁内复核预算），再经 runtime-api 唤醒，最后补写结果。唤醒成功后新活体
	// summary 的广播会触发下一次出队尝试；这里再请求一次，覆盖广播早于本次尝试结束的情形（单飞会合并）。
	const wakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead = async (
		workspaceId: string,
		taskId: string,
		headEntry: QueuedTaskPromptDeliveryEntry,
		summary: RuntimeTaskSessionSummary,
		peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch = false,
	): Promise<void> => {
		const wake = deps.wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery;
		const reclaimedRuntimeSessionIncarnationId = resolveReclaimedAgentSessionWakeAttemptKey(
			summary,
			peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch,
		);
		const scope = deps.resolveWorkspaceScope(workspaceId);
		if (!wake || !reclaimedRuntimeSessionIncarnationId || !scope) return;
		const attemptIdentity = {
			workspaceId,
			taskId,
			queueEntryId: headEntry.queueEntryId,
			reclaimedRuntimeSessionIncarnationId,
		};
		const recorded = await recordQueuedProgrammaticDeliveryReclaimedAgentSessionWakeAttempt({
			...attemptIdentity,
			nowEpochMs: now(),
		});
		await commitSnapshotAndBroadcast(workspaceId, recorded.snapshot);
		if (!recorded.recorded || stopped || newDispatchAttemptsArePausedForRuntimeHandover) return;
		let outcome: InactivityReclaimedTaskSessionProgrammaticWakeOutcome;
		try {
			outcome = await wake(scope, taskId);
		} catch (error) {
			outcome = { outcome: "failed", error: error instanceof Error ? error.message : String(error) };
		}
		if (outcome.outcome === "failed" || outcome.outcome === "ineligible")
			warn(
				`[queued-prompt] reclaimed-session-wake-${outcome.outcome} workspaceId=${workspaceId} taskId=${taskId} queueEntryId=${headEntry.queueEntryId} reason=${
					outcome.outcome === "failed" ? outcome.error : outcome.reason
				}`,
			);
		const settled = await settleQueuedProgrammaticDeliveryReclaimedAgentSessionWakeAttempt({
			...attemptIdentity,
			outcome: outcome.outcome,
			wokenSummary: outcome.outcome === "woken" ? deps.getTaskSessionSummary(workspaceId, taskId) : null,
			nowEpochMs: now(),
		});
		await commitSnapshotAndBroadcast(workspaceId, settled);
		if (outcome.outcome === "woken" || outcome.outcome === "already_live")
			requestDispatchAttempt(workspaceId, taskId);
	};

	const runDispatchAttempt = async (workspaceId: string, taskId: string): Promise<void> => {
		const taskKey = buildTaskKey(workspaceId, taskId);
		let awaitingEntries = listAwaitingDispatchEntries(await loadSnapshot(workspaceId), taskId, now());
		if (stopped || newDispatchAttemptsArePausedForRuntimeHandover || awaitingEntries.length === 0) {
			return;
		}
		// 重启后内存预约已丢失。未完成的持久切换仍须阻止自动唤醒和认领。
		if (await deps.isSessionTransportSwitchPending?.(workspaceId, taskId)) return;
		// 队首不归本实例托管：先过一遍持续盖章屏障（托管者死了就盖章并接管），再按刷新后的快照判断。
		const headCustodianRuntimeProcessInstanceId = awaitingEntries[0]?.custodianRuntimeProcessInstanceId ?? null;
		if (
			custody !== null &&
			headCustodianRuntimeProcessInstanceId !== null &&
			headCustodianRuntimeProcessInstanceId !== custody.thisRuntimeProcessInstanceId
		) {
			await stampEntriesWhoseCustodianIsGone(workspaceId);
			if (stopped || newDispatchAttemptsArePausedForRuntimeHandover) return;
			awaitingEntries = listAwaitingDispatchEntries(await loadSnapshot(workspaceId), taskId, now());
			if (stopped || newDispatchAttemptsArePausedForRuntimeHandover || awaitingEntries.length === 0) {
				return;
			}
		}
		const headEntry = awaitingEntries[0];
		if (
			custody &&
			headEntry?.custodianRuntimeProcessInstanceId &&
			headEntry.custodianRuntimeProcessInstanceId !== custody.thisRuntimeProcessInstanceId
		)
			return;
		const resumed = headEntry?.programmaticInjectionLedgerReceiptLink?.resumedAfterRuntimeRestartAt !== undefined;
		if (resumed && (!deps.resolveWorkspaceScope(workspaceId) || !deps.getTaskSessionSummary(workspaceId, taskId))) {
			await deps.ensureResumedDeliveryWorkspace?.(workspaceId);
			if (stopped || newDispatchAttemptsArePausedForRuntimeHandover) return;
		}
		const summary = deps.getTaskSessionSummary(workspaceId, taskId);
		if (summary) readUsageLimitResetTimeOnce(workspaceId, summary);
		const turnKey = buildAgentResponseGenerationStopEdgeDedupeKey(summary);
		let deliveryLock: (() => void) | undefined;
		let deliveryFinished = false;
		let trialDelivery = false;
		const checkMonitoringEntryAuthorization = async (
			entry: QueuedTaskPromptDeliveryEntry,
			final = false,
		): Promise<MonitoringDeliveryAuthorizationVerdict> => {
			if (isQuestionReply(entry)) {
				const link = entry.programmaticInjectionLedgerReceiptLink;
				if (!link || !deps.checkQuestionReply) return "unauthorized";
				const snapshot = deps.getTaskSessionSummary(workspaceId, taskId);
				const liveness = snapshot && resolveSessionFacets(snapshot).liveness;
				if (!final && (liveness === "starting" || liveness === "retrying")) return "indeterminate";
				try {
					return (await deps.checkQuestionReply(
						workspaceId,
						taskId,
						link.injectionLedgerTaskId ?? taskId,
						link.injectionLedgerIdempotencyKey,
						final,
					))
						? "authorized"
						: "unauthorized";
				} catch {
					return "indeterminate";
				}
			}
			if (isChairEntry(entry)) {
				const link = entry.programmaticInjectionLedgerReceiptLink;
				const owner =
					deps.getTaskSessionSummary(workspaceId, taskId)?.taskConversationSessionMetadata?.workspaceTaskId ??
					taskId;
				if (!link || !deps.checkChairDelivery || (link.injectionLedgerTaskId ?? taskId) !== owner)
					return "unauthorized";
				try {
					const acquire = await deps.checkChairDelivery(
						workspaceId,
						owner,
						link.injectionLedgerIdempotencyKey,
						entry.text,
					);
					if (!acquire || deliveryFinished) return "unauthorized";
					trialDelivery = acquire.trial === true;
					if (final && !deliveryLock) deliveryLock = acquire();
					return "authorized";
				} catch {
					return "indeterminate";
				}
			}
			if (!isMonitoringNotificationEntry(entry) || !deps.isMonitoringDeliveryAuthorized) return "authorized";
			const idempotencyKey = entry.programmaticInjectionLedgerReceiptLink?.injectionLedgerIdempotencyKey;
			if (!idempotencyKey) return "unauthorized";
			try {
				const verdict = await deps.isMonitoringDeliveryAuthorized({
					workspaceId,
					conversationSessionId: taskId,
					idempotencyKey,
				});
				if (typeof verdict === "boolean") return verdict ? "authorized" : "unauthorized";
				return verdict;
			} catch {
				return "indeterminate";
			}
		};
		// 观察之后、排队期间都可能退订、搁置、Stop 或回收：
		// - unauthorized（退订或永久身份失效）：写前取消并放行后续普通消息；
		// - deferred（订阅有效但监督卡搁置/Stop/暂移出列）：按未写入退回监控保留跨日恢复与合批，并放行后续普通消息；
		// - indeterminate（状态暂时不可读）：只暂缓不写入、也不取消；
		// - 离线会话：不唤醒，按未写入退回监控等待恢复。
		if (
			headEntry &&
			(isQuestionReply(headEntry) || isMonitoringNotificationEntry(headEntry) || isChairEntry(headEntry))
		) {
			const authVerdict = await checkMonitoringEntryAuthorization(headEntry);
			if (authVerdict === "unauthorized" || authVerdict === "deferred") {
				const reason = resolveBlockReasonForEntry(workspaceId, headEntry, summary);
				if (
					reason === "queued_under_another_live_kanban_runtime_instance" ||
					reason === "task_execution_fenced_by_peer_instance_ownership_transfer" ||
					reason === "awaiting_human_reconfirmation_after_runtime_restart"
				)
					return;
				const settled = await settleHandedOffRun(
					workspaceId,
					taskId,
					[headEntry.queueEntryId],
					isQuestionReply(headEntry)
						? invalidQuestionSettlement
						: isChairEntry(headEntry)
							? invalidChairSettlement
							: authVerdict === "unauthorized"
								? unsubscribedMonitoringSettlement
								: deferredMonitoringSettlement,
					(entry) =>
						!stopped &&
						!newDispatchAttemptsArePausedForRuntimeHandover &&
						entry.deliveryState === "queued" &&
						entry.custodianRuntimeProcessInstanceId === headEntry.custodianRuntimeProcessInstanceId,
				);
				const next = listAwaitingDispatchEntries(settled, taskId, now())[0];
				if (next && next.queueEntryId !== headEntry.queueEntryId) requestDispatchAttempt(workspaceId, taskId);
				return;
			}
			if (authVerdict === "indeterminate") {
				return;
			}
		}
		if (headEntry && isOfflineMonitoringRecipient(headEntry, summary)) {
			// 待答、交接等阻塞原因可能遮住退出。仍须尊重托管归属、迁移围栏与重启确认。
			const reason = resolveBlockReasonForEntry(workspaceId, headEntry, summary);
			const liveness = summary && resolveSessionFacets(summary).liveness;
			if (
				reason === "queued_under_another_live_kanban_runtime_instance" ||
				reason === "task_execution_fenced_by_peer_instance_ownership_transfer" ||
				reason === "awaiting_human_reconfirmation_after_runtime_restart" ||
				liveness === "starting" ||
				liveness === "retrying"
			)
				return;
			const settled = await settleHandedOffRun(
				workspaceId,
				taskId,
				[headEntry.queueEntryId],
				offlineMonitoringSettlement,
				(entry) =>
					!stopped &&
					!newDispatchAttemptsArePausedForRuntimeHandover &&
					entry.deliveryState === "queued" &&
					entry.custodianRuntimeProcessInstanceId === headEntry.custodianRuntimeProcessInstanceId,
			);
			const next = listAwaitingDispatchEntries(settled, taskId, now())[0];
			if (next && next.queueEntryId !== headEntry.queueEntryId) requestDispatchAttempt(workspaceId, taskId);
			return;
		}
		// 无运行代次时只有卡上确有认领导入记录，才能按本机首次启动唤醒。目标核验和唤醒共用结论。
		const mayWakeImportedSession = !!(
			summary &&
			turnKey === null &&
			headEntry &&
			deps.wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery &&
			deps.isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch &&
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry,
				sessionSummary: summary,
				dispatchBlockReason: resolveBlockReasonForEntry(workspaceId, headEntry, summary),
				peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch: true,
			}) &&
			(await deps.isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch(workspaceId, summary))
		);
		if (resumed && headEntry) {
			const block = resolveSessionBlockReasonForEntry(workspaceId, headEntry, summary);
			if (
				block === "agent_still_generating" ||
				block === "waking_inactivity_reclaimed_agent_session" ||
				block === "agent_awaiting_modal_user_decision" ||
				block === "session_parked_awaiting_dispatched_background_work"
			)
				return;
			const scope = deps.resolveWorkspaceScope(workspaceId);
			if (!scope || block === "task_execution_fenced_by_peer_instance_ownership_transfer") return;
			const mayWake =
				!!deps.wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery &&
				shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
					headEntry,
					sessionSummary: summary,
					dispatchBlockReason: block,
					peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch: mayWakeImportedSession,
				});
			const target = await checkResumedProgrammaticDeliveryTarget(
				scope,
				headEntry,
				() => deps.getTaskSessionSummary(workspaceId, taskId),
				mayWake,
			);
			if (target === "waiting") return;
			if (target !== "ready") {
				const settled = await settleHandedOffRun(
					workspaceId,
					taskId,
					[headEntry.queueEntryId],
					{
						outcome: "terminal_failure",
						failureNote: target.failureNote,
						terminalDeliveryReceiptForInjectionLedger: {
							status: "delivery_failed",
							reason: "session_ended_before_delivery",
							failureNote: target.failureNote,
							submissionMayHaveStarted: false,
						},
					},
					(entry) =>
						!stopped &&
						!newDispatchAttemptsArePausedForRuntimeHandover &&
						entry.deliveryState === "queued" &&
						entry.custodianRuntimeProcessInstanceId === headEntry.custodianRuntimeProcessInstanceId,
				);
				const next = listAwaitingDispatchEntries(settled, taskId, now())[0];
				if (next && next.queueEntryId !== headEntry.queueEntryId) requestDispatchAttempt(workspaceId, taskId);
				return;
			}
		}
		if (summary !== null && turnKey === null && headEntry !== undefined) {
			if (mayWakeImportedSession && !stopped && !newDispatchAttemptsArePausedForRuntimeHandover) {
				if (
					headEntry.taskConversationSessionReportOrigin &&
					!(await refreshReportExecutionQualification(workspaceId, headEntry))
				) {
					await broadcastProjectionIfChanged(workspaceId);
					return;
				}
				await wakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead(
					workspaceId,
					taskId,
					headEntry,
					summary,
					true,
				);
			}
			return;
		}
		if (summary === null || turnKey === null) {
			return;
		}
		// 被看板空闲回收的会话没有「下一轮」可等：程序化队首先唤醒它。放在「一轮至多交出一次」之前——
		// 被回收的活体停在它最后一轮的 turnKey 上，那一轮若已交出过别的条目，后到的条目就永远等不到唤醒。
		if (
			headEntry !== undefined &&
			deps.wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery &&
			shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead({
				headEntry,
				sessionSummary: summary,
				dispatchBlockReason: resolveBlockReasonForEntry(workspaceId, headEntry, summary),
			})
		) {
			// 侧会话回报另有执行资格（任务换代、回报被撤销等）：资格不成立时唤醒也投不出去，先核再唤醒。
			if (
				headEntry.taskConversationSessionReportOrigin &&
				!(await refreshReportExecutionQualification(workspaceId, headEntry))
			) {
				await broadcastProjectionIfChanged(workspaceId);
				return;
			}
			await wakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead(workspaceId, taskId, headEntry, summary);
			return;
		}
		// 一轮至多交出一次（见文件头）。
		if (hasHandedOffDeliveryInTurn(workspaceId, taskId, turnKey)) {
			return;
		}
		// 锁外的廉价预判：绝大多数触发都会在这里被挡下（agent 还在干活），不值得为它抢文件锁。
		if (
			headEntry?.taskConversationSessionReportOrigin &&
			resolveSessionBlockReasonForEntry(workspaceId, headEntry, summary) === null
		) {
			await refreshReportExecutionQualification(workspaceId, headEntry);
			await broadcastProjectionIfChanged(workspaceId);
		}
		if (headEntry === undefined || resolveBlockReasonForEntry(workspaceId, headEntry, summary) !== null) {
			return;
		}
		const sessionIncarnationId = summary.runtimeSessionIncarnationId;
		if (sessionIncarnationId == null) {
			return;
		}

		let nativePredecessorTurnId: string | null = null;
		if (headEntry.requiredNativeIndependentUserTurnSessionId) {
			try {
				const turns = await (deps.readNativeConversationTurns ?? readCurrentTuiNativeConversationTurns)({
					workspaceId,
					entry: headEntry,
					getSummary: () => deps.getTaskSessionSummary(workspaceId, taskId),
				});
				if (stopped || newDispatchAttemptsArePausedForRuntimeHandover) return;
				// 查询跨 await；取消、到期或队首变化后绝不可继续认领。
				let fresh = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
				rememberSnapshot(workspaceId, fresh);
				if (listAwaitingDispatchEntries(fresh, taskId, now())[0]?.queueEntryId !== headEntry.queueEntryId) return;
				if (headEntry.nativeIndependentUserTurnPreflightQueryRecovery?.recoveredAtEpochMs === null) {
					fresh = await updateQueuedTaskPromptNativeIndependentUserTurnQueryRecovery({
						workspaceId,
						expectedEntry: headEntry,
						failureReason: null,
						nowEpochMs: now(),
					});
					await commitSnapshotAndBroadcast(workspaceId, fresh);
					if (listAwaitingDispatchEntries(fresh, taskId, now())[0]?.queueEntryId !== headEntry.queueEntryId)
						return;
				}
				if (turns.at(-1)?.status !== "completed") {
					if (
						!stopped &&
						!newDispatchAttemptsArePausedForRuntimeHandover &&
						!nativeTurnPollTimerByTaskKey.has(taskKey)
					) {
						const timer = setTimeout(
							() => {
								nativeTurnPollTimerByTaskKey.delete(taskKey);
								requestDispatchAttempt(workspaceId, taskId);
							},
							Math.min(deps.nativeTurnCompletionPollIntervalMs ?? 500, Math.max(1, headEntry.expiresAt - now())),
						);
						timer.unref?.();
						nativeTurnPollTimerByTaskKey.set(taskKey, timer);
					}
					return;
				}
				nativePredecessorTurnId =
					headEntry.nativeIndependentUserTurnSubmissionProgress?.predecessorNativeTurnId ??
					turns.at(-1)?.id ??
					null;
			} catch (error) {
				if (!(error instanceof NativeIndependentUserTurnDeliveryError)) throw error;
				if (error.recovery.retryableQueryFailure) {
					const waiting = await updateQueuedTaskPromptNativeIndependentUserTurnQueryRecovery({
						workspaceId,
						expectedEntry: headEntry,
						failureReason: error.message,
						nowEpochMs: now(),
					});
					await commitSnapshotAndBroadcast(workspaceId, waiting);
					return;
				}
				await settleHandedOffRun(workspaceId, taskId, [headEntry.queueEntryId], {
					outcome: "terminal_failure",
					failureNote: error.message,
					terminalDeliveryReceiptForInjectionLedger: { status: "delivery_failed", reason: error.reason },
				});
				return;
			}
		}

		if (stopped || newDispatchAttemptsArePausedForRuntimeHandover) return;
		const claimed = await claimNextQueuedTaskPromptDeliveryRunForDispatch({
			expectedCustodianRuntimeProcessInstanceId: headEntry.custodianRuntimeProcessInstanceId ?? null,
			expectedQueueHeadEntryId: headEntry.queueEntryId,
			workspaceId,
			taskId,
			sessionIncarnationId,
			turnSequence: summary.agentResponseGenerationTurnSequence ?? 0,
			nowEpochMs: now(),
		});
		if (claimed === null) {
			const fresh = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
			rememberSnapshot(workspaceId, fresh);
			if (listAwaitingDispatchEntries(fresh, taskId, now())[0]?.queueEntryId !== headEntry.queueEntryId)
				requestDispatchAttempt(workspaceId, taskId);
			return;
		}
		const claimedQueueEntryIds = claimed.claimedEntries.map((entry) => entry.queueEntryId);
		const claimedHead = claimed.claimedEntries[0];
		// 认领 IO 可能跨过 pause：尚未进入投递链，一个字节都没发，释放回 queued，不能拿迟到的认领继续 send。
		if (stopped || newDispatchAttemptsArePausedForRuntimeHandover) {
			const released = await releaseQueuedTaskPromptDeliveryClaim({
				expectedCustodianRuntimeProcessInstanceId: claimedHead.custodianRuntimeProcessInstanceId ?? null,
				workspaceId,
				taskId,
				queueEntryIds: claimedQueueEntryIds,
				nowEpochMs: now(),
			});
			await commitSnapshotAndBroadcast(workspaceId, released);
			return;
		}
		await commitSnapshotAndBroadcast(workspaceId, claimed.snapshot);

		// 人工补投去重：门控卡住期间人可能已经手动粘贴过同一段话（ad16b 实测重复）。认领之后、一个字节都没写之前
		// 比对，命中就记为「已由人工送达」，不再发送；只看程序化长消息，人排条目与即时消息不受影响。
		const humanDelivery =
			claimed.claimedEntries.length === 1 &&
			claimedHead &&
			isQueuedProgrammaticPromptEligibleForHumanDeliveryDedupe(claimedHead)
				? deps.findHumanNativeInputAlreadyDeliveringQueuedProgrammaticPrompt?.(workspaceId, taskId, {
						text: claimedHead.text,
						acceptedNotBeforeMs: claimedHead.enqueuedAt,
						runtimeSessionIncarnationId: sessionIncarnationId,
						otherKanbanDeliveryTexts: (claimed.snapshot.entriesByTaskId[taskId] ?? [])
							.filter(
								(entry) =>
									entry.queueEntryId !== claimedHead.queueEntryId &&
									entry.lastAttemptedAt !== null &&
									entry.lastAttemptedAt >= claimedHead.enqueuedAt,
							)
							.map(deliveredMessageText),
					})
				: null;
		if (humanDelivery) {
			await settleHandedOffRun(workspaceId, taskId, claimedQueueEntryIds, {
				outcome: "delivered",
				failureNote: null,
				terminalDeliveryReceiptForInjectionLedger: {
					status: "delivered_and_submit_confirmed",
					reason: null,
					// 账本没有专门的字段；说明随回执写进 detail，调用方据此分辨「人工已送达、Kanban 未再发」。
					failureNote: `已由同会话里的人工输入送达（${humanDelivery.matchKind}），Kanban 未再次发送。`,
				},
				matchedHumanNativeInput: humanDelivery,
			});
			// 什么都没写进终端，这一轮仍可交出下一条。
			requestDispatchAttempt(workspaceId, taskId);
			return;
		}

		// 认领之后、send 之前的陈旧复核：重读 summary，认领说的还是不是这个活体的这一轮、门控是否仍放行。
		const scope = deps.resolveWorkspaceScope(workspaceId);
		const claimedTarget =
			resumed && scope
				? await checkResumedProgrammaticDeliveryTarget(scope, claimedHead, () =>
						deps.getTaskSessionSummary(workspaceId, taskId),
					).catch(() => "waiting" as const)
				: "ready";
		const summaryAtSend = deps.getTaskSessionSummary(workspaceId, taskId);
		const claimedMonitoringAuth =
			isQuestionReply(claimedHead) || isMonitoringNotificationEntry(claimedHead) || isChairEntry(claimedHead)
				? await checkMonitoringEntryAuthorization(claimedHead)
				: "authorized";
		if (
			scope === null ||
			stopped ||
			claimedTarget !== "ready" ||
			summaryAtSend === null ||
			!isQueuedTaskPromptDeliveryClaimStillCurrentForSession(claimedHead, summaryAtSend) ||
			resolveBlockReasonForEntry(workspaceId, claimedHead, summaryAtSend) !== null ||
			claimedMonitoringAuth !== "authorized"
		) {
			const released = await releaseQueuedTaskPromptDeliveryClaim({
				expectedCustodianRuntimeProcessInstanceId: claimedHead.custodianRuntimeProcessInstanceId ?? null,
				workspaceId,
				taskId,
				queueEntryIds: claimedQueueEntryIds,
				nowEpochMs: now(),
			});
			await commitSnapshotAndBroadcast(workspaceId, released);
			if (
				isOfflineMonitoringRecipient(claimedHead, deps.getTaskSessionSummary(workspaceId, taskId)) ||
				typeof claimedTarget === "object" ||
				claimedMonitoringAuth === "unauthorized" ||
				claimedMonitoringAuth === "deferred"
			)
				requestDispatchAttempt(workspaceId, taskId);
			return;
		}

		// 程序化条目用调用方的 key 与 source 交出；终态只经下方受托管归属保护的结算写入，再由 store 镜像账本。
		const programmaticInjectionLink = claimedHead.programmaticInjectionLedgerReceiptLink ?? null;
		const dispatchIdempotencyKey =
			programmaticInjectionLink?.injectionLedgerIdempotencyKey ?? createDispatchIdempotencyKey();
		const handedOff = await markQueuedTaskPromptDeliveryHandedToTransport({
			transport: summaryAtSend?.sessionTransport,
			targetNativeSessionId: summaryAtSend?.agentNativeConversationSessionIdentity?.nativeSessionId,
			expectedCustodianRuntimeProcessInstanceId: claimedHead.custodianRuntimeProcessInstanceId ?? null,
			workspaceId,
			taskId,
			queueEntryIds: claimedQueueEntryIds,
			dispatchIdempotencyKey,
			predecessorNativeTurnId: nativePredecessorTurnId ?? undefined,
			nowEpochMs: now(),
		});
		await commitSnapshotAndBroadcast(workspaceId, handedOff);
		// 写盘后复核：认领与交付之间，用户可能取消了其中一条，或并存实例的启动清扫把它释放了。
		// 此时 mark 只会动那些仍是 claimed 的条目——发出去的正文就会与队列里记着的对不上。整串放弃，
		// 仍被本次标成 handed_to_transport 的那几条按「确定没发」回队首（不计入尝试预算之外的任何东西）。
		const handedOffEntries = (handedOff.entriesByTaskId[taskId] ?? []).filter(
			(entry) =>
				claimedQueueEntryIds.includes(entry.queueEntryId) &&
				entry.custodianRuntimeProcessInstanceId === claimedHead.custodianRuntimeProcessInstanceId &&
				entry.deliveryState === "handed_to_transport" &&
				entry.dispatchIdempotencyKey === dispatchIdempotencyKey,
		);
		if (handedOffEntries.length !== claimedQueueEntryIds.length) {
			if (handedOffEntries.length > 0) {
				await settleHandedOffRun(
					workspaceId,
					taskId,
					handedOffEntries.map((entry) => entry.queueEntryId),
					{
						outcome: "retryable_failure",
						failureNote: "Part of this merged message changed just before sending, so nothing was sent.",
					},
				);
			}
			return;
		}
		// 所有 transport 都过这道门；mark / 广播都是异步边界，hard stop 不能只靠严格 native 分支的 validator。
		if (stopped) {
			const receipt = {
				status: "delivery_failed",
				reason: "session_ended_before_delivery",
				submissionMayHaveStarted: false,
			} as const;
			await settleHandedOffRun(workspaceId, taskId, claimedQueueEntryIds, {
				...routeQueuedTaskPromptDeliveryTerminalOutcome(receipt),
				terminalDeliveryReceiptForInjectionLedger: receipt,
			});
			return;
		}

		let resumedDeliveryBlockedBeforeWrite: string | undefined;
		let blockedOfflineBeforeWrite = false;
		let blockedUnsubscribedBeforeWrite = false;
		let blockedDeferredBeforeWrite = false;
		const validateHandedOffQueueEntryAndSessionBindingBeforeTerminalWrite: TaskChatDeliveryWriteValidator = async (
			phase,
		) => {
			if (!(await refreshReportExecutionQualification(workspaceId, claimedHead)))
				throw new Error("侧会话回报目标的任务执行资格已改变，未写入。");
			if (stopped) throw new Error("运行时已停止投递，未继续写入终端。");
			const fresh = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
			const current = fresh.entriesByTaskId[taskId]?.find(
				(entry) => entry.queueEntryId === claimedHead.queueEntryId,
			);
			if (
				stopped ||
				!current ||
				current.deliveryState !== "handed_to_transport" ||
				current.custodianRuntimeProcessInstanceId !== claimedHead.custodianRuntimeProcessInstanceId ||
				current.dispatchIdempotencyKey !== dispatchIdempotencyKey
			)
				throw new Error("排队投递已取消或失效，未继续写入终端。");
			if (isQuestionReply(claimedHead) && phase !== "after_transport_write") {
				const verdict = await checkMonitoringEntryAuthorization(current, true);
				if (verdict === "indeterminate") throw new Error("暂时无法核验提问会话，未继续写入。");
				if (!isQuestionReply(current) || verdict !== "authorized") {
					blockedUnsubscribedBeforeWrite = true;
					throw new Error("原提问会话不可核实，未继续投递。");
				}
			}
			if (isChairEntry(claimedHead) && phase !== "after_transport_write") {
				const verdict = await checkMonitoringEntryAuthorization(current, phase === "before_first_transport_write");
				if (!isChairEntry(current) || verdict !== "authorized") {
					if (verdict === "indeterminate") throw new Error("主持授权暂不可核实，未投递。");
					blockedUnsubscribedBeforeWrite = true;
					throw new Error("主持授权或依据已失效，未继续投递。");
				}
			}
			if (phase !== "after_transport_write" && isMonitoringNotificationEntry(claimedHead)) {
				const preWriteAuth = await checkMonitoringEntryAuthorization(claimedHead);
				if (preWriteAuth === "unauthorized") {
					blockedUnsubscribedBeforeWrite = true;
					throw new Error("监控摘要写入前监督订阅已取消或失效。");
				}
				if (preWriteAuth === "deferred" || preWriteAuth === "indeterminate") {
					blockedDeferredBeforeWrite = true;
					throw new Error("监控摘要写入前监督会话暂停或订阅状态暂不可读，已暂缓写入终端。");
				}
			}
			if (phase !== "after_transport_write" && resumed) {
				const target = await checkResumedProgrammaticDeliveryTarget(scope, current, () =>
					deps.getTaskSessionSummary(workspaceId, taskId),
				).catch(() => "waiting" as const);
				if (target !== "ready") {
					resumedDeliveryBlockedBeforeWrite =
						target === "waiting" ? "写入前暂时无法核实目标资格，未继续投递。" : target.failureNote;
					throw new Error(resumedDeliveryBlockedBeforeWrite);
				}
			}
			const latest = deps.getTaskSessionSummary(workspaceId, taskId);
			if (phase !== "after_transport_write" && isOfflineMonitoringRecipient(claimedHead, latest)) {
				blockedOfflineBeforeWrite = true;
				throw new Error("监控摘要写入前创建会话已退出。");
			}
			if (
				!latest ||
				latest.runtimeSessionIncarnationId !== summaryAtSend.runtimeSessionIncarnationId ||
				latest.startedAt !== summaryAtSend.startedAt ||
				latest.agentId !== summaryAtSend.agentId ||
				latest.pid !== summaryAtSend.pid ||
				(nativePredecessorTurnId !== null &&
					latest.agentNativeConversationSessionIdentity?.nativeSessionId !==
						claimedHead.requiredNativeIndependentUserTurnSessionId)
			) {
				if (nativePredecessorTurnId !== null)
					throw new NativeIndependentUserTurnDeliveryError(
						"native_independent_user_turn_session_replaced",
						"写入前会话绑定已改变，未继续投递。",
					);
				throw new Error("写入前会话绑定已改变，未继续投递。");
			}
		};

		let startupWireSha256: string | undefined;
		const settleCurrentTransportAttempt = async (outcome: QueuedTaskPromptDeliverySettlement) => {
			// PTY 将写前校验拦截记为取消，ACP 可能只回未受理。人工取消和可能已写入的回执不能重投。
			const result = outcome.terminalDeliveryReceiptForInjectionLedger;
			const unsubscribedBlocked =
				blockedUnsubscribedBeforeWrite &&
				result?.status === "delivery_failed" &&
				!result.submissionMayHaveStarted &&
				(result.reason === "cancelled_before_delivery" || result.reason === "no_active_terminal_session");
			const deferredByAuth =
				!unsubscribedBlocked &&
				blockedDeferredBeforeWrite &&
				result?.status === "delivery_failed" &&
				!result.submissionMayHaveStarted &&
				(result.reason === "cancelled_before_delivery" || result.reason === "no_active_terminal_session");
			const deferred =
				!unsubscribedBlocked &&
				(deferredByAuth ||
					(result?.status === "delivery_failed" &&
						!result.submissionMayHaveStarted &&
						((result.reason === "cancelled_before_delivery" && blockedOfflineBeforeWrite) ||
							(result.reason === "no_active_terminal_session" &&
								(blockedOfflineBeforeWrite ||
									isOfflineMonitoringRecipient(
										claimedHead,
										deps.getTaskSessionSummary(workspaceId, taskId),
									))))));
			const settlement: QueuedTaskPromptDeliverySettlement =
				resumedDeliveryBlockedBeforeWrite &&
				result?.status === "delivery_failed" &&
				!result.submissionMayHaveStarted &&
				(result.reason === "cancelled_before_delivery" || result.reason === "no_active_terminal_session")
					? {
							outcome: "terminal_failure",
							failureNote: resumedDeliveryBlockedBeforeWrite,
							terminalDeliveryReceiptForInjectionLedger: {
								...result,
								reason: "session_ended_before_delivery",
								failureNote: resumedDeliveryBlockedBeforeWrite,
								submissionMayHaveStarted: false,
							},
						}
					: unsubscribedBlocked && isQuestionReply(claimedHead)
						? invalidQuestionSettlement
						: unsubscribedBlocked
							? isChairEntry(claimedHead)
								? invalidChairSettlement
								: unsubscribedMonitoringSettlement
							: deferredByAuth
								? deferredMonitoringSettlement
								: deferred
									? offlineMonitoringSettlement
									: outcome;
			const settled = await settleHandedOffRun(
				workspaceId,
				taskId,
				claimedQueueEntryIds,
				{
					...settlement,
					...(startupWireSha256 ? { startupWireSha256 } : {}),
					expectedHandedToTransportAttemptOwnership: {
						dispatchIdempotencyKey,
						custodianRuntimeProcessInstanceId: handedOffEntries[0].custodianRuntimeProcessInstanceId,
						claimedForSessionIncarnationId: handedOffEntries[0].claimedForSessionIncarnationId,
					},
				},
				() => !stopped,
			);
			// 草稿争用、模态待答和就绪超时可能持续影响整队。单条写前取消或监控离线退回可以让位。
			const receipt = settlement.terminalDeliveryReceiptForInjectionLedger;
			const final = settled.entriesByTaskId[taskId]?.find(
				(entry) => entry.queueEntryId === claimedHead.queueEntryId,
			);
			if (
				!stopped &&
				claimedQueueEntryIds.length === 1 &&
				isQueuedTaskPromptDeliveryProgrammaticInjection(claimedHead) &&
				final?.dispatchIdempotencyKey === dispatchIdempotencyKey &&
				final.claimedForSessionIncarnationId === sessionIncarnationId &&
				(final.deliveryState === "settled_failed" || final.deliveryState === "cancelled") &&
				receipt?.status === "delivery_failed" &&
				receipt.submissionMayHaveStarted !== true &&
				final.programmaticInjectionLedgerReceiptLink?.settledTerminalDeliveryReceipt?.reason === receipt.reason &&
				(receipt.reason === "cancelled_before_delivery" || deferred) &&
				handedOffAtTurnKeyByTaskKey.get(taskKey) === turnKey
			) {
				handedOffAtTurnKeyByTaskKey.delete(taskKey);
				broadcastProjectionInBackground(workspaceId);
				requestDispatchAttempt(workspaceId, taskId);
			}
		};
		handedOffAtTurnKeyByTaskKey.set(taskKey, turnKey);
		// 记账晚于交付广播：补一次，后面的条目才会说明在等下一轮。
		broadcastProjectionInBackground(workspaceId);
		const waiter = createProgrammaticTerminalDeliveryOutcomeWaiter();
		const contextPrefix = claimed.claimedEntries.length === 1 ? claimedHead.contextPrefix : undefined;
		const dispatchedText = buildMergedQueuedTaskPromptDeliveryText(claimed.claimedEntries);
		const validateNativeIndependentUserTurnBeforeTerminalWrite = nativePredecessorTurnId
			? createNativeIndependentUserTurnBeforeSubmissionValidator({
					workspaceId,
					entry: handedOffEntries[0],
					predecessorNativeTurnId: nativePredecessorTurnId,
					text: dispatchedText,
					now,
					isStopped: () => stopped,
					whenStopped,
					readNativeConversationTurns: () =>
						(deps.readNativeConversationTurns ?? readCurrentTuiNativeConversationTurns)({
							workspaceId,
							entry: claimedHead,
							getSummary: () => deps.getTaskSessionSummary(workspaceId, taskId),
						}),
					onSnapshotChanged: (snapshot) => commitSnapshotAndBroadcast(workspaceId, snapshot),
				})
			: undefined;
		// 主持派送等到真实写入前才占用目标锁。首次提交后释放；异常或超时由 finally 兜底。
		const validate: TaskChatDeliveryWriteValidator = async (phase) => {
			await validateHandedOffQueueEntryAndSessionBindingBeforeTerminalWrite(phase);
			await validateNativeIndependentUserTurnBeforeTerminalWrite?.(phase);
			await validateHandedOffQueueEntryAndSessionBindingBeforeTerminalWrite(phase);
		};
		if (isChairEntry(claimedHead)) {
			validate.trial = trialDelivery;
			validate.submitted = () => {
				deliveryLock?.();
				deliveryLock = undefined;
			};
		}
		try {
			let response: RuntimeTaskChatSendResponse;
			try {
				response = await deps.sendThroughTaskChatTransports(
					scope,
					{
						taskId,
						text: dispatchedText,
						source: programmaticInjectionLink?.injectionSource ?? QUEUED_TASK_PROMPT_DELIVERY_CHAT_MESSAGE_SOURCE,
						idempotencyKey: dispatchIdempotencyKey,
					},
					waiter.observer,
					// 旧的程序队列有 link 但未单列账本任务 ID，仍须用原任务查证；人工队列才没有 link。
					programmaticInjectionLink ? (programmaticInjectionLink.injectionLedgerTaskId ?? taskId) : undefined,
					validate,
					programmaticInjectionLink ? undefined : claimedHead.enqueuedAt,
					...(claimed.claimedEntries.some((entry) => entry.provenance) ||
					isStructuredConversationSession(summaryAtSend)
						? [
								{
									contextPrefix,
									...queuedMessagePresentation(handedOffEntries, dispatchedText),
									onStartupWireSha256: (digest: string) => {
										startupWireSha256 = digest;
									},
								},
							]
						: []),
				);
			} catch (error) {
				if (stopped) return;
				// 统一出口自己兜住了异常并返回 ok:false；能走到这里说明是出口之外的东西抛了（例：依赖注入的包装层）。
				// 不知道字节有没有出去 ⇒ 交给人。
				await settleCurrentTransportAttempt({
					outcome: "terminal_failure",
					failureNote: `Sending the queued prompt failed unexpectedly: ${
						error instanceof Error ? error.message : String(error)
					}`,
					terminalDeliveryReceiptForInjectionLedger: INJECTION_LEDGER_RECEIPT_WHEN_DELIVERY_OUTCOME_IS_UNKNOWN,
				});
				return;
			}

			// 每一个落定点都把「这次投递真实的终端回执」随结算带进 store：程序化条目据此镜像进账本，人排的条目忽略它。
			if (stopped) return;
			const terminalDelivery = response.terminalDelivery ?? null;
			if (terminalDelivery === null) {
				// 出口在受理之前就回了：ok 只可能是 Cline SDK 的 /clear 这类不走投递的分支；不 ok 则一个字节都没进 agent
				// ——与 `kanban task message` 在同一情形下落的原因相同（它回退到 no_active_terminal_session）。
				await settleCurrentTransportAttempt(
					response.ok
						? {
								outcome: "delivered",
								failureNote: null,
								terminalDeliveryReceiptForInjectionLedger: {
									status: "delivered_and_submit_confirmed",
									reason: null,
								},
							}
						: {
								...routeQueuedTaskPromptDeliveryRejectedBeforeTransportAccepted(response.error),
								terminalDeliveryReceiptForInjectionLedger: {
									status: "delivery_failed",
									reason: "no_active_terminal_session",
								},
							},
				);
				return;
			}
			if (terminalDelivery.status !== "accepted_pending_submit_confirmation") {
				await settleCurrentTransportAttempt({
					...routeQueuedTaskPromptDeliveryTerminalOutcome(terminalDelivery),
					terminalDeliveryReceiptForInjectionLedger: terminalDelivery,
				});
				return;
			}
			const settledOutcome = await waiter.waitWithinBudget(
				nativePredecessorTurnId ? Math.max(0, claimedHead.expiresAt - now()) : 0,
			);
			if (stopped) return;
			await settleCurrentTransportAttempt(
				settledOutcome === null
					? {
							outcome: "terminal_failure",
							failureNote:
								"No delivery confirmation arrived within the settlement budget, so the prompt may or may not have been sent.",
							terminalDeliveryReceiptForInjectionLedger:
								INJECTION_LEDGER_RECEIPT_WHEN_DELIVERY_OUTCOME_IS_UNKNOWN,
						}
					: {
							...routeQueuedTaskPromptDeliveryTerminalOutcome(settledOutcome),
							terminalDeliveryReceiptForInjectionLedger: {
								status: settledOutcome.status,
								reason: settledOutcome.reason,
								submissionMayHaveStarted: settledOutcome.submissionMayHaveStarted,
								...(settledOutcome.failureNote ? { failureNote: settledOutcome.failureNote } : {}),
								...(settledOutcome.nativeInputAcceptance
									? { nativeInputAcceptance: settledOutcome.nativeInputAcceptance }
									: {}),
								...(settledOutcome.codexNativePromptDeliveryEvidence
									? { codexNativePromptDeliveryEvidence: settledOutcome.codexNativePromptDeliveryEvidence }
									: {}),
							},
						},
			);
		} finally {
			deliveryFinished = true;
			deliveryLock?.();
		}
	};

	// 每个 task 同一时刻至多一次尝试在跑（内存互斥，与 store 的 durable 认领互斥并联——后者拦得住第二个
	// runtime，拦不住同进程重入时的重复读写）。在跑期间来的请求折叠成「跑完再来一次」。
	const requestDispatchAttempt = (workspaceId: string, taskId: string): void => {
		if (stopped || newDispatchAttemptsArePausedForRuntimeHandover) {
			return;
		}
		knownWorkspaceIds.add(workspaceId);
		const taskKey = buildTaskKey(workspaceId, taskId);
		if (inFlightAttemptByTaskKey.has(taskKey)) {
			rerunRequestedTaskKeys.add(taskKey);
			return;
		}
		const attempt = (async () => {
			try {
				do {
					rerunRequestedTaskKeys.delete(taskKey);
					try {
						await dispatchUnlessSwitching(
							workspaceId,
							taskId,
							() => runDispatchAttempt(workspaceId, taskId),
							runDispatchAttempt,
						);
					} catch (error) {
						warn(
							`[queued-prompt] dispatch-attempt-failed workspaceId=${workspaceId} taskId=${taskId} reason=${
								error instanceof Error ? error.message : String(error)
							}`,
						);
					}
				} while (
					rerunRequestedTaskKeys.has(taskKey) &&
					!stopped &&
					!newDispatchAttemptsArePausedForRuntimeHandover
				);
			} finally {
				inFlightAttemptByTaskKey.delete(taskKey);
			}
		})();
		inFlightAttemptByTaskKey.set(taskKey, attempt);
		void track(attempt);
	};

	const observeTaskSessionSummary = (workspaceId: string, summary: RuntimeTaskSessionSummary): void => {
		if (stopped || newDispatchAttemptsArePausedForRuntimeHandover) {
			return;
		}
		knownWorkspaceIds.add(workspaceId);
		const taskKey = buildTaskKey(workspaceId, summary.taskId);
		const stopEventIdentity = buildAgentResponseGenerationStopEventIdentity(summary);
		const previousStopEventIdentity = previousStopEventIdentityByTaskKey.get(taskKey) ?? null;
		previousStopEventIdentityByTaskKey.set(taskKey, stopEventIdentity);
		if (stopEventIdentity !== null && stopEventIdentity !== previousStopEventIdentity) {
			requestDispatchAttempt(workspaceId, summary.taskId);
		}
		// 阻塞原因跟着会话状态变（agent 开工 / 停下 / 开始问问题），面板上那一行「为什么还没发」得跟上。
		// 只在该 task 真有等发条目、且队首的阻塞原因确实变了的时候才重发投影。
		const cached = cachedSnapshotByWorkspaceId.get(workspaceId);
		if (!cached) {
			return;
		}
		const head = listAwaitingDispatchEntries(cached, summary.taskId, now())[0];
		if (!head) {
			lastObservedHeadWaitByTaskKey.delete(taskKey);
			return;
		}
		const headBlockReason = resolveBlockReasonForEntry(workspaceId, head, summary);
		// 用户回合内被回收时没有新的交棒，模态待答甚至不会改变阻塞原因。
		if (isOfflineMonitoringRecipient(head, summary)) requestDispatchAttempt(workspaceId, summary.taskId);
		const headWait = `${headBlockReason}:${
			headBlockReason === "agent_still_generating"
				? resolveFailureHoldForEntry(workspaceId, head, summary)?.failureType
				: undefined
		}`;
		if (lastObservedHeadWaitByTaskKey.get(taskKey) !== headWait) {
			lastObservedHeadWaitByTaskKey.set(taskKey, headWait);
			scheduleProjectionRebroadcast(workspaceId);
			// 同一用户回合内阻塞解除（例：Claude 中断后模态待答被交还为普通用户回合）没有新的停止边沿，
			// 这里补一次出队尝试，不必等兜底巡检；「一轮至多交出一次」仍由 runDispatchAttempt 把关。
			// 上一次没有观察记录（例：入队时就已阻塞、阻塞原因从未在这里记下）同样算「刚解除」；重复请求会合并。
			if (headBlockReason === null) requestDispatchAttempt(workspaceId, summary.taskId);
		}
	};

	const runFallbackSweep = async (): Promise<void> => {
		for (const workspaceId of knownWorkspaceIds) {
			if (stopped || newDispatchAttemptsArePausedForRuntimeHandover) {
				return;
			}
			try {
				// 持续盖章屏障：托管者在上一次 sweep 之后才判死的条目，在这里被盖章接管。
				await stampEntriesWhoseCustodianIsGone(workspaceId);
				// 绕过缓存重读：兜底 sweep 的另一半职责就是捡回别的进程对队列文件的改动。
				let snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
				snapshot = await reconcileManagedTaskPromptDeliveryReceipts(workspaceId, snapshot, now());
				if (CLAUDE_INBOX_DELIVERY_ENABLED) {
					snapshot = await reconcileLateClaudeInboxDeliveries(
						workspaceId,
						snapshot,
						(taskId) => deps.getTaskSessionSummary(workspaceId, taskId),
						now(),
					);
				}
				// 截止定时器之外的第二道：别的进程排进来、本进程没机会对准定时器的程序化条目，到点在这里写盘收敛。
				const sweepNowEpochMs = now();
				const hasProgrammaticInjectionPastDeadline = Object.values(snapshot.entriesByTaskId).some((entries) =>
					entries.some(
						(entry) =>
							!isReadOnlyHistoricalQueuedDelivery(entry) &&
							entry.deliveryState === "queued" &&
							isQueuedTaskPromptDeliveryProgrammaticInjection(entry) &&
							(!custody ||
								!entry.custodianRuntimeProcessInstanceId ||
								entry.custodianRuntimeProcessInstanceId === custody.thisRuntimeProcessInstanceId) &&
							sweepNowEpochMs >= entry.expiresAt,
					),
				);
				if (hasProgrammaticInjectionPastDeadline) {
					snapshot = await expireWaitingEntries(workspaceId, sweepNowEpochMs);
				}
				await commitSnapshotAndBroadcast(workspaceId, snapshot);
				await reconcileInjectionLedgerWithSettledProgrammaticInjections({ workspaceId, snapshot });
				for (const taskId of Object.keys(snapshot.entriesByTaskId)) {
					if (listAwaitingDispatchEntries(snapshot, taskId, now()).length > 0) {
						requestDispatchAttempt(workspaceId, taskId);
					}
				}
			} catch (error) {
				warn(
					`[queued-prompt] fallback-sweep-failed workspaceId=${workspaceId} reason=${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
	};

	// 接回时可能已经空闲，不能等下一次交棒或一分钟巡检才发现。启动清扫和 start() 谁先完成都要覆盖。
	const requestResumedDeliveries = (
		workspaceId: string,
		snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot,
		previous?: WorkspaceQueuedTaskPromptDeliverySnapshot,
	) => {
		for (const taskId of Object.keys(snapshot.entriesByTaskId)) {
			const head = listAwaitingDispatchEntries(snapshot, taskId, now())[0];
			if (
				head?.programmaticInjectionLedgerReceiptLink?.resumedAfterRuntimeRestartAt === undefined ||
				head.custodianRuntimeProcessInstanceId !== custody?.thisRuntimeProcessInstanceId
			)
				continue;
			const prior = previous && listAwaitingDispatchEntries(previous, taskId, now())[0];
			if (
				prior?.queueEntryId !== head.queueEntryId ||
				prior.custodianRuntimeProcessInstanceId !== head.custodianRuntimeProcessInstanceId
			)
				requestDispatchAttempt(workspaceId, taskId);
		}
	};

	const clearScheduledDispatchAndProjectionWork = (): void => {
		rerunRequestedTaskKeys.clear();
		for (const timer of nativeTurnPollTimerByTaskKey.values()) clearTimeout(timer);
		nativeTurnPollTimerByTaskKey.clear();
		if (fallbackSweepTimer !== null) {
			clearInterval(fallbackSweepTimer);
			fallbackSweepTimer = null;
		}
		for (const timer of projectionRebroadcastTimerByWorkspaceId.values()) clearTimeout(timer);
		projectionRebroadcastTimerByWorkspaceId.clear();
		for (const armed of programmaticInjectionDeadlineTimerByWorkspaceId.values()) clearTimeout(armed.timer);
		programmaticInjectionDeadlineTimerByWorkspaceId.clear();
	};

	return {
		observeTaskSessionSummary,
		notifyQueueMutated: async (workspaceId, taskId, snapshot) => {
			await commitSnapshotAndBroadcast(workspaceId, snapshot);
			requestDispatchAttempt(workspaceId, taskId);
		},
		notifyQueueRewrittenOutsideDispatcher: async (workspaceId, snapshot) => {
			const previous = cachedSnapshotByWorkspaceId.get(workspaceId);
			await commitSnapshotAndBroadcast(workspaceId, snapshot);
			if (fallbackSweepTimer) requestResumedDeliveries(workspaceId, snapshot, previous);
		},
		cancelInFlightQueuedPromptDelivery: async (workspaceId, taskId, queueEntryId) => {
			const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
			rememberSnapshot(workspaceId, snapshot);
			const entry = (snapshot.entriesByTaskId[taskId] ?? []).find(
				(candidate) => candidate.queueEntryId === queueEntryId,
			);
			if (entry && isReadOnlyHistoricalQueuedDelivery(entry)) return null;
			if (entry?.deliveryState !== "handed_to_transport" || entry.dispatchIdempotencyKey === null) {
				return null;
			}
			if (isNativeIndependentUserTurnSubmissionKnownNotStarted(entry)) {
				const cancelled = await mutateWorkspaceQueuedTaskPromptDeliveries(
					workspaceId,
					{
						kind: "cancel_queued_prompt_delivery",
						taskId,
						queueEntryId,
					},
					now(),
				);
				await commitSnapshotAndBroadcast(workspaceId, cancelled);
				if (
					cancelled.entriesByTaskId[taskId]?.find((candidate) => candidate.queueEntryId === queueEntryId)
						?.deliveryState === "cancelled"
				)
					return "cancelled_before_delivery";
			}
			const scope = deps.resolveWorkspaceScope(workspaceId);
			if (scope === null) {
				return "no_pending_delivery";
			}
			// 拦下时 PTY 侧会经本次投递登记的 observer 回报 delivery_failed{cancelled_before_delivery}，
			// 结算（→ cancelled）走的是投递那条既有路径，这里不重复写。合并串里的其余条目共用同一个 key，
			// 一起被取消——它们本来就是同一条消息。
			return await deps.cancelProgrammaticTerminalDelivery(scope, taskId, entry.dispatchIdempotencyKey);
		},
		buildProjectedEntriesByTaskId,
		requestDispatchAttempt,
		runFallbackSweep,
		forgetWorkspace: (workspaceId) => {
			knownWorkspaceIds.delete(workspaceId);
			clearProgrammaticInjectionDeadlineTimer(workspaceId);
			cachedSnapshotByWorkspaceId.delete(workspaceId);
			lastBroadcastProjectionFingerprintByWorkspaceId.delete(workspaceId);
			const timer = projectionRebroadcastTimerByWorkspaceId.get(workspaceId);
			if (timer) {
				clearTimeout(timer);
				projectionRebroadcastTimerByWorkspaceId.delete(workspaceId);
			}
			const prefix = `${workspaceId}::`;
			for (const [key, nativeTimer] of nativeTurnPollTimerByTaskKey) {
				if (key.startsWith(prefix)) {
					clearTimeout(nativeTimer);
					nativeTurnPollTimerByTaskKey.delete(key);
				}
			}
			for (const map of [
				previousStopEventIdentityByTaskKey,
				lastObservedHeadWaitByTaskKey,
				usageLimitResetByTaskKey,
			]) {
				for (const key of map.keys()) {
					if (key.startsWith(prefix)) {
						map.delete(key);
					}
				}
			}
		},
		start: () => {
			if (fallbackSweepTimer !== null || stopped || newDispatchAttemptsArePausedForRuntimeHandover) {
				return;
			}
			fallbackSweepTimer = setInterval(() => {
				void track(runFallbackSweep());
			}, fallbackSweepIntervalMs);
			fallbackSweepTimer.unref?.();
			for (const [workspaceId, snapshot] of cachedSnapshotByWorkspaceId)
				requestResumedDeliveries(workspaceId, snapshot);
		},
		pauseNewDispatchAttemptsForRuntimeHandover: () => {
			newDispatchAttemptsArePausedForRuntimeHandover = true;
			clearScheduledDispatchAndProjectionWork();
		},
		waitForAlreadyStartedDispatchAttemptsToSettleForRuntimeHandover: async () => {
			await Promise.allSettled([...inFlightAttemptByTaskKey.values()]);
		},
		stop: () => {
			stopped = true;
			resolveStopped();
			clearScheduledDispatchAndProjectionWork();
		},
		whenIdle: async () => {
			while (pendingOperations.size > 0 || projectionRebroadcastTimerByWorkspaceId.size > 0) {
				if (pendingOperations.size > 0) {
					await Promise.allSettled([...pendingOperations]);
				} else {
					await new Promise((resolve) => setTimeout(resolve, PROJECTION_REBROADCAST_DEBOUNCE_MS + 10));
				}
			}
		},
	};
}
