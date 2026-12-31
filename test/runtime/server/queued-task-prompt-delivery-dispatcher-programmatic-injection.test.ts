// 出队引擎 × 程序化排队投递（`kanban task message --deliver-when-agent-idle`）：真实 store + 真实注入账本
// （临时 home）+ 假会话摘要 + 假 transport。入队走 runtime 入口本身，于是账本记录与队列条目成对出现。
//
// 钉住的几条：
//   ① agent 已经闲着 ⇒ 入队当场交出，用的是**调用方的** key 与 source（交出之后的取消 / 回写与立即投递逐字相同）；
//   ② 「parked 等后台工作」恒算忙（RVF 需求 2：无需 flag）——停止边沿到了也不交；
//   ③ 交出之后的可重试失败一次定终身：不回队首、下一轮也不再发，账本拿到真实原因（与 RVF 的分工约定第 3 条）；
//   ④ 截止时刻兑现：agent 一直不闲 ⇒ 过了截止时刻账本落 agent_never_became_idle_before_queued_delivery_deadline。
//      两道收敛各守一条用例：④a 专用截止定时器到点自行写盘收敛（假 setTimeout 与注入时钟同步推进，不调兜底
//      sweep）；④b 兜底 sweep 越过截止时刻后同样收敛（注入时钟 + 手动 sweep）。两条都不依赖真实墙钟——
//      真实 80ms 截止期在高负载下会在「入队后仍待定」的断言之前就到点；
//   ⑤ 先来先发：排在人更早排的 prompt 后面，一轮一条。
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexNativeConversationTurn } from "../../../src/codex-native-session-protocol/codex-native-conversation-history";
import { NativeIndependentUserTurnDeliveryError } from "../../../src/codex-native-session-protocol/native-independent-user-turn-delivery-gate";
import type {
	QueuedTaskPromptDeliveryEntry,
	RuntimeTaskChatSendRequest,
	RuntimeTaskChatSendResponse,
	RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import {
	createPendingTaskMessageInjectionRecord,
	withTaskMessageInjectionLedgerLock,
} from "../../../src/core/task-message-injection-ledger";
import { type LockRequest, lockedFileSystem } from "../../../src/fs/locked-file-system";
import type { QueuedTaskPromptDeliveryDispatcherDependencies } from "../../../src/server/queued-task-prompt-delivery-dispatcher";
import { sweepQueuedTaskPromptDeliveriesAfterRuntimeRestartForAllWorkspaces } from "../../../src/server/stale-queued-task-prompt-delivery-startup-sweep";
import * as queuedTaskPromptDeliveryStore from "../../../src/state/queued-task-prompt-delivery-store";
import { createTaskConversationSessionOperationStore } from "../../../src/task-conversation-sessions/task-conversation-session-operation-store";
import type {
	TaskChatInputDeliveryOutcomeObserver,
	TerminalSessionManager,
} from "../../../src/terminal/session-manager";
import {
	type SendTaskChatMessageAcrossSessionTransportsDependencies,
	sendTaskChatMessageAcrossSessionTransports,
} from "../../../src/trpc/task-chat-message-send-across-session-transports";

const testRuntimeHome = {
	path: "",
	mainTaskConversationSessionId: "",
	sessions: {} as Record<string, RuntimeTaskSessionSummary>,
	runtimeProcessInstanceId: "isolated-runtime",
	isShelved: false,
};
vi.mock("../../../src/state/runtime-home-path", () => ({ getRuntimeHomePath: () => testRuntimeHome.path }));
vi.mock("../../../src/state/runtime-process-instance-heartbeat-registry", () => ({
	getThisRuntimeProcessInstanceId: () => testRuntimeHome.runtimeProcessInstanceId,
}));
function workspaceBoard() {
	return {
		columns: [
			{
				cards: [
					{
						id: TASK_ID,
						createdAt: NOW - 50_000,
						taskShelvingState: { isShelved: testRuntimeHome.isShelved, lastChangedAt: NOW },
						mainTaskConversationSessionId: testRuntimeHome.mainTaskConversationSessionId || undefined,
					},
				],
			},
		],
	};
}
vi.mock("../../../src/state/workspace-state", () => ({
	getRuntimeHomePath: () => testRuntimeHome.path,
	loadWorkspaceBoardById: async () => workspaceBoard(),
	loadPersistedWorkspaceStateById: async () => ({ board: workspaceBoard(), sessions: testRuntimeHome.sessions }),
	getWorkspaceDirectoryPath: (workspaceId: string) => join(testRuntimeHome.path, "workspaces", workspaceId),
	getWorkspacesRootPath: () => join(testRuntimeHome.path, "workspaces"),
}));

const {
	getWorkspaceQueuedTaskPromptDeliveriesPath,
	mutateWorkspaceQueuedTaskPromptDeliveries,
	recordQueuedProgrammaticDeliveryReclaimedAgentSessionWakeAttempt,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
	settleQueuedTaskPromptDeliveriesStrandedByRuntimeRestart,
	stampQueuedTaskPromptDeliveriesThatSurvivedRuntimeRestart,
	updateWorkspaceQueuedTaskPromptDeliveriesUnderLock,
} = await import("../../../src/state/queued-task-prompt-delivery-store");
const { createQueuedTaskPromptDeliveryDispatcher } = await import(
	"../../../src/server/queued-task-prompt-delivery-dispatcher"
);
const { enqueueAgentIdleGatedProgrammaticTaskChatMessage } = await import(
	"../../../src/trpc/agent-idle-gated-programmatic-task-chat-message-enqueue"
);
const { findTaskMessageInjectionRecord, getTaskMessageInjectionLedgerPath, readTaskMessageInjectionLedger } =
	await import("../../../src/core/task-message-injection-ledger");

const WORKSPACE_ID = "workspace-alpha";
const TASK_ID = "task-1";
const KEY = "rvf-decision-point-1";
const NOW = Date.now();

function nativeStoppedSummary() {
	return stoppedSummary(1, {
		agentId: "codex",
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: "native",
			observedAt: NOW,
			transcriptPath: "/isolated/transcript",
		},
		codexNativeSessionControlEndpoint: {
			socketPath: "/isolated/socket",
			workspaceId: WORKSPACE_ID,
			conversationSessionId: TASK_ID,
			runtimeSessionIncarnationId: "incarnation-1",
		},
	});
}

function temporaryNativeQueryFailure() {
	return new NativeIndependentUserTurnDeliveryError(
		"native_independent_user_turn_capability_unavailable",
		"原生实时查询超时：thread/turns/list",
		{ retryableQueryFailure: true },
	);
}

function stoppedSummary(
	turnSequence: number,
	overrides: Partial<RuntimeTaskSessionSummary> = {},
): RuntimeTaskSessionSummary {
	return {
		taskId: TASK_ID,
		state: "awaiting_review",
		agentId: "claude",
		workspacePath: null,
		pid: 4242,
		startedAt: NOW - 10_000,
		updatedAt: NOW + turnSequence,
		lastOutputAt: null,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		runtimeSessionIncarnationId: "incarnation-1",
		agentResponseGenerationTurnSequence: turnSequence,
		lastAgentConversationUserHandoffObservation: {
			observedAtMs: NOW + turnSequence,
			signalConfidence: "harness_turn_complete",
			turnSequence,
		},
		...overrides,
	};
}

function generatingSummary(turnSequence: number): RuntimeTaskSessionSummary {
	return stoppedSummary(turnSequence, {
		state: "running",
		reviewReason: null,
		turnOwner: "agent",
		userTurnKind: null,
		lastAgentConversationUserHandoffObservation: null,
	});
}

type SendBehavior = (
	request: RuntimeTaskChatSendRequest,
) => RuntimeTaskChatSendResponse | Promise<RuntimeTaskChatSendResponse>;

const deliveredImmediately: SendBehavior = () => ({
	ok: true,
	summary: null,
	terminalDelivery: { status: "delivered_and_submit_confirmed", reason: null },
});

const acceptedPendingPtyConfirmation: SendBehavior = () => ({
	ok: true,
	summary: null,
	terminalDelivery: { status: "accepted_pending_submit_confirmation", reason: null },
});

function createUnifiedTaskChatTransportDependencies(input: {
	transport: "pty" | "acp";
	getSummary: () => RuntimeTaskSessionSummary | null;
	registerOutcomeObserver?: (observer: TaskChatInputDeliveryOutcomeObserver) => void;
	observeTerminalSubmissionOptions?: (
		options: Parameters<TerminalSessionManager["submitTaskChatInputWhenReady"]>[2],
	) => void;
}) {
	return {
		getScopedTerminalManager: async () => ({
			getSummary: input.getSummary,
			submitTaskChatInputWhenReady: (
				_taskId: string,
				_text: string,
				options: Parameters<TerminalSessionManager["submitTaskChatInputWhenReady"]>[2],
			) => {
				input.observeTerminalSubmissionOptions?.(options);
				if (input.registerOutcomeObserver) {
					if (!options?.onDeliveryOutcome) throw new Error("缺少统一出口终态回执观察者");
					input.registerOutcomeObserver(options.onDeliveryOutcome);
				}
				return input.getSummary();
			},
		}),
		getScopedAcpTaskSessionService: async () => ({
			getSummary: () =>
				input.transport === "acp"
					? { ...input.getSummary(), agentId: "omp", sessionTransport: "acp_stdio_subprocess" }
					: null,
			sendTaskSessionInput: async (
				_taskId: string,
				_text: string,
				_images: unknown,
				onAccepted: (accepted: boolean) => void,
			) => {
				input.registerOutcomeObserver?.((outcome) =>
					onAccepted(outcome.status === "delivered_and_submit_confirmed"),
				);
				return input.getSummary();
			},
			listMessages: () => [],
		}),
		loadScopedRuntimeConfig: async () => ({ programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: true }),
	} as unknown as SendTaskChatMessageAcrossSessionTransportsDependencies;
}

function createHarness(
	options: {
		sendBehavior?: SendBehavior;
		unifiedTaskChatTransport?: "pty" | "acp";
		programmaticTerminalDeliveryOutcomeWaitBudgetMs?: number;
		readNativeConversationTurns?: () => Promise<CodexNativeConversationTurn[]>;
		validateDuringSend?: boolean;
		ensureResumedDeliveryWorkspace?: QueuedTaskPromptDeliveryDispatcherDependencies["ensureResumedDeliveryWorkspace"];
		isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch?: QueuedTaskPromptDeliveryDispatcherDependencies["isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch"];
		runtimeProcessInstanceCustody?: QueuedTaskPromptDeliveryDispatcherDependencies["runtimeProcessInstanceCustody"];
		onProjectedQueueChanged?: Parameters<
			typeof createQueuedTaskPromptDeliveryDispatcher
		>[0]["onProjectedQueueChanged"];
		wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery?: QueuedTaskPromptDeliveryDispatcherDependencies["wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery"];
		checkQuestionReply?: QueuedTaskPromptDeliveryDispatcherDependencies["checkQuestionReply"];
		isMonitoringDeliveryAuthorized?: QueuedTaskPromptDeliveryDispatcherDependencies["isMonitoringDeliveryAuthorized"];
	} = {},
) {
	testRuntimeHome.runtimeProcessInstanceId =
		options.runtimeProcessInstanceCustody?.thisRuntimeProcessInstanceId ?? "isolated-runtime";
	let currentSummary: RuntimeTaskSessionSummary | null = null;
	// 入队与出队共用一只可推进的时钟：截止时刻相关的断言不依赖真实时间流逝。
	let injectedClockOffsetMs = 0;
	const readInjectedClockNowEpochMs = () => Date.now() + injectedClockOffsetMs;
	const sendBehavior = options.sendBehavior ?? deliveredImmediately;
	const sends: {
		request: RuntimeTaskChatSendRequest;
		settlePtyDelivery: TaskChatInputDeliveryOutcomeObserver;
		validateBeforeTerminalWrite?: () => Promise<void>;
		unifiedTransportOutcomeObserverRegistered: boolean;
	}[] = [];
	const dispatcher = createQueuedTaskPromptDeliveryDispatcher({
		getTaskSessionSummary: (_workspaceId, taskId) => (taskId === currentSummary?.taskId ? currentSummary : null),
		readNativeConversationTurns: options.readNativeConversationTurns,
		ensureResumedDeliveryWorkspace: options.ensureResumedDeliveryWorkspace,
		isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch:
			options.isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch,
		runtimeProcessInstanceCustody: options.runtimeProcessInstanceCustody,
		hasPendingProgrammaticTaskChatInputDelivery: () => false,
		resolveWorkspaceScope: (workspaceId) => ({ workspaceId, workspacePath: "/repo" }),
		wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery:
			options.wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery,
		checkQuestionReply: options.checkQuestionReply,
		isMonitoringDeliveryAuthorized: options.isMonitoringDeliveryAuthorized,
		sendThroughTaskChatTransports: async (
			_scope,
			request,
			onProgrammaticTerminalDeliverySettled,
			_ledgerTaskId,
			validateBeforeTerminalWrite,
		) => {
			const sent = {
				request,
				settlePtyDelivery: onProgrammaticTerminalDeliverySettled,
				validateBeforeTerminalWrite,
				unifiedTransportOutcomeObserverRegistered: false,
			};
			sends.push(sent);
			if (options.unifiedTaskChatTransport) {
				const transportDependencies = createUnifiedTaskChatTransportDependencies({
					transport: options.unifiedTaskChatTransport,
					getSummary: () => currentSummary,
					registerOutcomeObserver: (observer) => {
						sent.settlePtyDelivery = observer;
						sent.unifiedTransportOutcomeObserverRegistered = true;
					},
				});
				return await sendTaskChatMessageAcrossSessionTransports(
					{
						...transportDependencies,
						onProgrammaticTerminalDeliverySettled,
						programmaticInjectionLedgerTaskId: _ledgerTaskId,
						programmaticTerminalDeliveryReceiptPersistenceOwner: "queued_task_prompt_delivery_store",
						validateBeforeTerminalWrite,
					},
					_scope,
					request,
				);
			}
			if (options.validateDuringSend) {
				await validateBeforeTerminalWrite?.("before_transport_acceptance");
				await validateBeforeTerminalWrite?.("before_first_transport_write");
			}
			return sendBehavior(request);
		},
		cancelProgrammaticTerminalDelivery: async () => "cancelled_before_delivery",
		readPromptLibraryEntryTextSha256ByEntryId: async () => new Map(),
		onProjectedQueueChanged: options.onProjectedQueueChanged ?? (() => {}),
		createDispatchIdempotencyKey: () => "kanban-generated-key",
		fallbackSweepIntervalMs: 60_000,
		programmaticTerminalDeliveryOutcomeWaitBudgetMs: options.programmaticTerminalDeliveryOutcomeWaitBudgetMs,
		now: readInjectedClockNowEpochMs,
	});
	return {
		dispatcher,
		sends,
		advanceInjectedClockBy(durationMs: number) {
			injectedClockOffsetMs += durationMs;
		},
		// 仅供装了假 setTimeout 的用例：注入时钟与假定时器推进同一段时长，截止定时器到点回调里读到的 now()
		// 才与「定时器已到点」一致（Date 保持真实，被推进的那一段由偏移量承担）。
		async advanceInjectedClockAndFakeTimersTogetherBy(durationMs: number) {
			injectedClockOffsetMs += durationMs;
			await vi.advanceTimersByTimeAsync(durationMs);
		},
		observe(summary: RuntimeTaskSessionSummary) {
			currentSummary = summary;
			testRuntimeHome.sessions[summary.taskId] = summary;
			dispatcher.observeTaskSessionSummary(WORKSPACE_ID, summary);
		},
		// awaitDispatcherIdle=false：PTY 分支的出队尝试会一直等回执，先等它空闲就成了自己等自己。
		async enqueueProgrammatic(
			maxWaitForAgentIdleMs = 10 * 60 * 1000,
			awaitDispatcherIdle = true,
			idempotencyKey = KEY,
			requiredNativeIndependentUserTurnSessionId?: string,
			text = "后台工作完成通知",
			source = "background-work-completion",
		) {
			const response = await enqueueAgentIdleGatedProgrammaticTaskChatMessage(
				{
					notifyQueueMutated: dispatcher.notifyQueueMutated,
					now: readInjectedClockNowEpochMs,
					getTaskSessionSummary: () => currentSummary,
				},
				WORKSPACE_ID,
				{
					taskId: TASK_ID,
					text,
					source,
					idempotencyKey,
					promptSha256: "sha-1",
					maxWaitForAgentIdleMs,
					requiredNativeIndependentUserTurnSessionId,
				},
			);
			expect(response.ok).toBe(true);
			if (awaitDispatcherIdle) {
				await dispatcher.whenIdle();
			}
		},
		async enqueueHuman(queueEntryId: string, text: string) {
			const snapshot = await mutateWorkspaceQueuedTaskPromptDeliveries(WORKSPACE_ID, {
				kind: "enqueue_prompt_for_delivery_after_current_turn",
				taskId: TASK_ID,
				queueEntryId,
				text,
			});
			await dispatcher.notifyQueueMutated(WORKSPACE_ID, TASK_ID, snapshot);
			await dispatcher.whenIdle();
		},
	};
}

async function readLedgerRecord(idempotencyKey: string = KEY) {
	return findTaskMessageInjectionRecord(
		await readTaskMessageInjectionLedger(
			getTaskMessageInjectionLedgerPath(join(testRuntimeHome.path, "workspaces", WORKSPACE_ID)),
		),
		TASK_ID,
		idempotencyKey,
	);
}

async function readStates() {
	return ((await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID] ?? []).map(
		(entry) => entry.deliveryState,
	);
}

const harnessesToStop: ReturnType<typeof createHarness>[] = [];

beforeEach(async () => {
	testRuntimeHome.isShelved = false;
	testRuntimeHome.sessions = { [TASK_ID]: stoppedSummary(1) };
	testRuntimeHome.mainTaskConversationSessionId = "";
	testRuntimeHome.path = await mkdtemp(join(tmpdir(), "kanban-queued-programmatic-dispatch-"));
	await mkdir(join(testRuntimeHome.path, "workspaces", WORKSPACE_ID), { recursive: true });
});

afterEach(async () => {
	// 先 stop 再还原真实定时器：stop 要用（可能是假的）clearTimeout 清掉同一套定时器。
	const stoppedHarnesses = harnessesToStop.splice(0);
	for (const subject of stoppedHarnesses) subject.dispatcher.stop();
	await Promise.all(stoppedHarnesses.map((subject) => subject.dispatcher.whenIdle()));
	vi.restoreAllMocks();
	vi.useRealTimers();
	await rm(testRuntimeHome.path, { recursive: true, force: true });
});

function harness(options?: Parameters<typeof createHarness>[0]) {
	const subject = createHarness(options);
	harnessesToStop.push(subject);
	return subject;
}

function observeFileLockOperations(onLockRequested: (request: LockRequest) => void = () => {}) {
	const ledgerLockOperations: Promise<unknown>[] = [];
	const acquireOriginalLock = lockedFileSystem.withLock.bind(lockedFileSystem);
	vi.spyOn(lockedFileSystem, "withLock").mockImplementation(
		<T>(request: LockRequest, operation: () => Promise<T>): Promise<T> => {
			onLockRequested(request);
			const completion = acquireOriginalLock(request, operation);
			if (request.path.endsWith("task-message-injections.json")) ledgerLockOperations.push(completion);
			return completion;
		},
	);
	return {
		async waitForLedgerWrites() {
			await Promise.all(ledgerLockOperations);
		},
	};
}

async function transferUnsubmittedQueueEntryToCurrentRuntime() {
	await updateWorkspaceQueuedTaskPromptDeliveriesUnderLock(
		WORKSPACE_ID,
		(snapshot) => ({
			next: {
				entriesByTaskId: {
					[TASK_ID]: snapshot.entriesByTaskId[TASK_ID].map((entry) => ({
						...entry,
						deliveryState: "queued" as const,
						dispatchIdempotencyKey: null,
						claimedForSessionIncarnationId: null,
						claimedAtTurnSequence: null,
						custodianRuntimeProcessInstanceId: "current-runtime",
					})),
				},
			},
			result: null,
		}),
		Date.now(),
		"isolated-unsubmitted-transport-custody-transfer",
	);
}

describe("真实统一出口的原生 journal 绑定与终态回执归属", () => {
	it.each([false, true])("Claude 排队消息按注入归属保护草稿，程序投递=%s", async (programmatic) => {
		const observeTerminalSubmissionOptions = vi.fn();
		await sendTaskChatMessageAcrossSessionTransports(
			{
				...createUnifiedTaskChatTransportDependencies({
					transport: "pty",
					getSummary: () => stoppedSummary(1),
					observeTerminalSubmissionOptions,
				}),
				programmaticTerminalDeliveryReceiptPersistenceOwner: "queued_task_prompt_delivery_store",
				programmaticInjectionLedgerTaskId: programmatic ? TASK_ID : undefined,
			},
			{ workspaceId: WORKSPACE_ID, workspacePath: "/isolated" },
			{ taskId: TASK_ID, text: "排队正文", source: "kanban_prompt_queue", idempotencyKey: KEY },
		);
		expect(observeTerminalSubmissionOptions).toHaveBeenCalledWith(
			expect.objectContaining({ mayAutoStashAbsentHumanInputBox: !programmatic }),
		);
	});

	it.each(["task_chat_transport", "queued_task_prompt_delivery_store"] as const)(
		"%s 都按原始宿主卡绑定 journal，仅终态所有者直接回写账本",
		async (receiptPersistenceOwner) => {
			const ledgerPath = getTaskMessageInjectionLedgerPath(join(testRuntimeHome.path, "workspaces", WORKSPACE_ID));
			const ledgerWrites = observeFileLockOperations();
			await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({
				records: [
					createPendingTaskMessageInjectionRecord({
						taskId: TASK_ID,
						idempotencyKey: KEY,
						promptSha256: "sha-1",
						source: "journal 绑定回归",
						nowIso: new Date().toISOString(),
					}),
				],
				result: null,
			}));
			const conversationSessionId = "main-conversation-after-handover";
			let observedSubmissionOptions: Parameters<TerminalSessionManager["submitTaskChatInputWhenReady"]>[2];
			let outcomeObserver: TaskChatInputDeliveryOutcomeObserver = () => {
				throw new Error("原生 journal 绑定测试尚未登记回执观察者");
			};
			const onProgrammaticTerminalDeliverySettled = vi.fn();
			const response = await sendTaskChatMessageAcrossSessionTransports(
				{
					...createUnifiedTaskChatTransportDependencies({
						transport: "pty",
						getSummary: () => ({ ...nativeStoppedSummary(), taskId: conversationSessionId }),
						registerOutcomeObserver: (observer) => {
							outcomeObserver = observer;
						},
						observeTerminalSubmissionOptions: (options) => {
							observedSubmissionOptions = options;
						},
					}),
					programmaticTerminalDeliveryReceiptPersistenceOwner: receiptPersistenceOwner,
					programmaticInjectionLedgerTaskId: TASK_ID,
					onProgrammaticTerminalDeliverySettled,
				},
				{ workspaceId: WORKSPACE_ID, workspacePath: "/isolated" },
				{ taskId: conversationSessionId, text: "原生程序化投递正文", idempotencyKey: KEY },
			);
			expect(response.ok).toBe(true);
			expect(observedSubmissionOptions?.codexNativeDeliveryLedgerBinding).toEqual({
				requestOriginRuntimeProcessInstanceId: testRuntimeHome.runtimeProcessInstanceId,
				ledgerPath,
				ledgerTaskId: TASK_ID,
				idempotencyKey: KEY,
			});
			const outcome = { status: "delivered_and_submit_confirmed" as const, reason: null };
			outcomeObserver(outcome);
			await ledgerWrites.waitForLedgerWrites();
			expect(onProgrammaticTerminalDeliverySettled).toHaveBeenCalledExactlyOnceWith(outcome);
			expect((await readLedgerRecord())?.terminal_delivery_status).toBe(
				receiptPersistenceOwner === "task_chat_transport"
					? "delivered_and_submit_confirmed"
					: "accepted_pending_submit_confirmation",
			);
		},
	);

	it("无幂等键的普通人工输入不创建 journal 绑定或终态观察者", async () => {
		let observedSubmissionOptions: Parameters<TerminalSessionManager["submitTaskChatInputWhenReady"]>[2];
		const response = await sendTaskChatMessageAcrossSessionTransports(
			createUnifiedTaskChatTransportDependencies({
				transport: "pty",
				getSummary: nativeStoppedSummary,
				observeTerminalSubmissionOptions: (options) => {
					observedSubmissionOptions = options;
				},
			}),
			{ workspaceId: WORKSPACE_ID, workspacePath: "/isolated" },
			{ taskId: TASK_ID, text: "普通人工输入" },
		);
		expect(response.ok).toBe(true);
		expect(observedSubmissionOptions).toBeDefined();
		expect(observedSubmissionOptions?.codexNativeDeliveryLedgerBinding).toBeUndefined();
		expect(observedSubmissionOptions?.onDeliveryOutcome).toBeUndefined();
	});
});

describe("真实统一出口 × dispatcher 的终态托管归属", () => {
	it.each(["delivery_failed", "delivered_and_submit_confirmed"] as const)(
		"PTY 旧托管者迟到 %s 不结算新尝试，新托管者成功证据完整持久化",
		async (status) => {
			const ledgerWrites = observeFileLockOperations();
			const previous = harness({
				unifiedTaskChatTransport: "pty",
				readNativeConversationTurns: async () => [{ id: "implementation", status: "completed", items: [] }],
				runtimeProcessInstanceCustody: {
					thisRuntimeProcessInstanceId: "previous-runtime",
					runtimeProcessStartedAtEpochMs: NOW - 1000,
					readLiveRuntimeProcessInstanceIds: async () => new Set(["previous-runtime"]),
				},
			});
			previous.observe(nativeStoppedSummary());
			await previous.enqueueProgrammatic(60_000, false, KEY, "native");
			await vi.waitFor(() => expect(previous.sends[0]?.unifiedTransportOutcomeObserverRegistered).toBe(true));
			const before = await readWorkspaceQueuedTaskDeliveryEntry();
			const current = harness({
				unifiedTaskChatTransport: "pty",
				readNativeConversationTurns: async () => [{ id: "implementation", status: "completed", items: [] }],
				runtimeProcessInstanceCustody: {
					thisRuntimeProcessInstanceId: "current-runtime",
					runtimeProcessStartedAtEpochMs: NOW,
					readLiveRuntimeProcessInstanceIds: async () => new Set(["current-runtime"]),
				},
			});
			current.observe(nativeStoppedSummary());
			await current.dispatcher.runFallbackSweep();
			await vi.waitFor(() => expect(current.sends[0]?.unifiedTransportOutcomeObserverRegistered).toBe(true));
			previous.sends[0].settlePtyDelivery({
				status,
				reason: status === "delivery_failed" ? "session_ended_before_delivery" : null,
			});
			await previous.dispatcher.whenIdle();
			await ledgerWrites.waitForLedgerWrites();
			expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
				deliveryState: "handed_to_transport",
				dispatchIdempotencyKey: KEY,
				custodianRuntimeProcessInstanceId: "current-runtime",
				expiresAt: before?.expiresAt,
			});
			expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
			const evidence = {
				clientUserMessageId: "current-client-message",
				nativeSessionId: "native",
				nativeTurnId: "current-turn",
				nativeUserMessageId: "current-user-message",
			};
			current.sends[0].settlePtyDelivery({
				status: "delivered_and_submit_confirmed",
				reason: null,
				codexNativePromptDeliveryEvidence: evidence,
			});
			await current.dispatcher.whenIdle();
			expect(await readLedgerRecord()).toMatchObject({
				terminal_delivery_status: "delivered_and_submit_confirmed",
				codex_native_prompt_delivery_evidence: evidence,
			});
			expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
				deliveryState: "settled_delivered",
				programmaticInjectionLedgerReceiptLink: {
					settledTerminalDeliveryReceipt: { codexNativePromptDeliveryEvidence: evidence },
				},
			});
		},
	);

	it.each(["delivery_failed", "delivered_and_submit_confirmed"] as const)(
		"ACP 旧托管者迟到 %s 同样不能绕过队列结算",
		async (status) => {
			const ledgerWrites = observeFileLockOperations();
			const previous = harness({ unifiedTaskChatTransport: "acp" });
			previous.observe(stoppedSummary(1));
			await previous.enqueueProgrammatic(60_000, false);
			await vi.waitFor(() => expect(previous.sends[0]?.unifiedTransportOutcomeObserverRegistered).toBe(true));
			await transferUnsubmittedQueueEntryToCurrentRuntime();
			const current = harness({ unifiedTaskChatTransport: "acp" });
			current.observe(stoppedSummary(1));
			await vi.waitFor(() => expect(current.sends[0]?.unifiedTransportOutcomeObserverRegistered).toBe(true));
			previous.sends[0].settlePtyDelivery({ status, reason: null });
			await previous.dispatcher.whenIdle();
			await ledgerWrites.waitForLedgerWrites();
			expect((await readWorkspaceQueuedTaskDeliveryEntry())?.deliveryState).toBe("handed_to_transport");
			expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
			current.sends[0].settlePtyDelivery({ status: "delivered_and_submit_confirmed", reason: null });
			await current.dispatcher.whenIdle();
			expect((await readLedgerRecord())?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");
		},
	);

	it.each(["custody_transferred", "runtime_stopped"] as const)(
		"旧回执等待真实队列锁期间 %s，锁内必须复核资格",
		async (action) => {
			const previous = harness({ unifiedTaskChatTransport: "pty" });
			previous.observe(stoppedSummary(1));
			await previous.enqueueProgrammatic(60_000, false);
			await vi.waitFor(() => expect(previous.sends[0]?.unifiedTransportOutcomeObserverRegistered).toBe(true));
			const queuePath = getWorkspaceQueuedTaskPromptDeliveriesPath(WORKSPACE_ID);
			let waitingForQueueLock = false;
			let signalSettlementLockRequested = () => {};
			const settlementLockRequested = new Promise<void>((resolve) => {
				signalSettlementLockRequested = resolve;
			});
			const ledgerWrites = observeFileLockOperations((request) => {
				if (waitingForQueueLock && request.path === queuePath) signalSettlementLockRequested();
			});
			await lockedFileSystem.withLock({ path: queuePath, type: "file" }, async () => {
				waitingForQueueLock = true;
				previous.sends[0].settlePtyDelivery({ status: "delivery_failed", reason: "session_ended_before_delivery" });
				await settlementLockRequested;
				if (action === "runtime_stopped") {
					previous.dispatcher.stop();
				} else {
					const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID);
					await lockedFileSystem.writeJsonFileAtomic(
						queuePath,
						{
							entriesByTaskId: {
								[TASK_ID]: snapshot.entriesByTaskId[TASK_ID].map((entry) => ({
									...entry,
									custodianRuntimeProcessInstanceId: "current-runtime",
								})),
							},
						},
						{ lock: null },
					);
				}
			});
			await previous.dispatcher.whenIdle();
			await ledgerWrites.waitForLedgerWrites();
			expect((await readWorkspaceQueuedTaskDeliveryEntry())?.deliveryState).toBe("handed_to_transport");
			expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
		},
	);

	it("旧托管者预算耗尽的未知结果不能覆盖新尝试的后续成功", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const previous = harness({
			unifiedTaskChatTransport: "pty",
			programmaticTerminalDeliveryOutcomeWaitBudgetMs: 10_000,
		});
		previous.observe(stoppedSummary(1));
		await previous.enqueueProgrammatic(60_000, false);
		await vi.waitFor(() => expect(previous.sends[0]?.unifiedTransportOutcomeObserverRegistered).toBe(true));
		await transferUnsubmittedQueueEntryToCurrentRuntime();
		const current = harness({ unifiedTaskChatTransport: "pty" });
		current.observe(stoppedSummary(1));
		await vi.waitFor(() => expect(current.sends[0]?.unifiedTransportOutcomeObserverRegistered).toBe(true));
		await vi.advanceTimersByTimeAsync(10_001);
		await previous.dispatcher.whenIdle();
		expect((await readWorkspaceQueuedTaskDeliveryEntry())?.deliveryState).toBe("handed_to_transport");
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
		current.sends[0].settlePtyDelivery({ status: "delivered_and_submit_confirmed", reason: null });
		await current.dispatcher.whenIdle();
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");
	});

	it.each([
		{ transport: "pty", status: "delivery_failed" },
		{ transport: "pty", status: "delivered_and_submit_confirmed" },
		{ transport: "acp", status: "delivery_failed" },
		{ transport: "acp", status: "delivered_and_submit_confirmed" },
	] as const)("普通即时 $transport 投递继续直接回写 $status，并保留首个有效终态", async ({ transport, status }) => {
		const ledgerWrites = observeFileLockOperations();
		await withTaskMessageInjectionLedgerLock(
			getTaskMessageInjectionLedgerPath(join(testRuntimeHome.path, "workspaces", WORKSPACE_ID)),
			async () => ({
				records: [
					createPendingTaskMessageInjectionRecord({
						taskId: TASK_ID,
						idempotencyKey: KEY,
						promptSha256: "sha-1",
						source: "即时投递回归",
						nowIso: new Date().toISOString(),
					}),
				],
				result: null,
			}),
		);
		let outcomeObserver: TaskChatInputDeliveryOutcomeObserver = () => {
			throw new Error("即时投递尚未登记回执观察者");
		};
		const dependencies = createUnifiedTaskChatTransportDependencies({
			transport,
			getSummary: () => stoppedSummary(1),
			registerOutcomeObserver: (observer) => {
				outcomeObserver = observer;
			},
		});
		await sendTaskChatMessageAcrossSessionTransports(
			dependencies,
			{ workspaceId: WORKSPACE_ID, workspacePath: "/isolated" },
			{ taskId: TASK_ID, text: "即时投递正文", idempotencyKey: KEY },
		);
		outcomeObserver({ status, reason: status === "delivery_failed" ? "submit_confirmation_budget_exhausted" : null });
		await ledgerWrites.waitForLedgerWrites();
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe(status);
		outcomeObserver({
			status: status === "delivery_failed" ? "delivered_and_submit_confirmed" : "delivery_failed",
			reason: null,
		});
		await ledgerWrites.waitForLedgerWrites();
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe(status);
	});
});

function createManuallyResolvedTestPromise<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

function stoppedCodexSummaryForIndependentNativeTurn(): RuntimeTaskSessionSummary {
	return stoppedSummary(1, {
		agentId: "codex",
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: "native",
			observedAt: NOW,
			transcriptPath: "/isolated/transcript",
		},
	});
}

describe("runtime handover 暂停新出队并排空已开始的投递", () => {
	it("认领 IO 跨过暂停才返回时释放 queued，排空仍等释放写盘完成", async () => {
		const claimHasCommitted = createManuallyResolvedTestPromise<void>();
		const claimMayReturn = createManuallyResolvedTestPromise<void>();
		const originalClaimNextQueuedTaskPromptDeliveryRunForDispatch =
			queuedTaskPromptDeliveryStore.claimNextQueuedTaskPromptDeliveryRunForDispatch;
		const claimSpy = vi
			.spyOn(queuedTaskPromptDeliveryStore, "claimNextQueuedTaskPromptDeliveryRunForDispatch")
			.mockImplementation(async (input) => {
				const claimed = await originalClaimNextQueuedTaskPromptDeliveryRunForDispatch(input);
				claimHasCommitted.resolve(undefined);
				await claimMayReturn.promise;
				return claimed;
			});
		const subject = harness();
		try {
			subject.observe(stoppedSummary(1));
			await subject.enqueueProgrammatic(60_000, false);
			await claimHasCommitted.promise;
			expect(await readStates()).toEqual(["claimed_for_dispatch"]);

			subject.dispatcher.pauseNewDispatchAttemptsForRuntimeHandover();
			let handoverDrainFinished = false;
			const handoverDrain = subject.dispatcher
				.waitForAlreadyStartedDispatchAttemptsToSettleForRuntimeHandover()
				.then(() => {
					handoverDrainFinished = true;
				});
			await Promise.resolve();
			expect(handoverDrainFinished).toBe(false);
			claimMayReturn.resolve(undefined);
			await handoverDrain;

			expect(subject.sends).toHaveLength(0);
			expect(
				(await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0],
			).toMatchObject({ deliveryState: "queued", deliveryAttemptCount: 0, dispatchIdempotencyKey: null });
		} finally {
			subject.dispatcher.stop();
			claimMayReturn.resolve(undefined);
			await subject.dispatcher.whenIdle();
			claimSpy.mockRestore();
		}
	});

	it("原生查询还没认领时暂停：排空等查询退出，条目留在 queued 且不消耗投递次数", async () => {
		const nativeQueryEntered = createManuallyResolvedTestPromise<void>();
		const nativeQueryMayFinish = createManuallyResolvedTestPromise<CodexNativeConversationTurn[]>();
		const readNativeConversationTurns = vi.fn(async () => {
			nativeQueryEntered.resolve(undefined);
			return await nativeQueryMayFinish.promise;
		});
		const subject = harness({ readNativeConversationTurns });
		subject.observe(stoppedCodexSummaryForIndependentNativeTurn());
		await subject.enqueueProgrammatic(60_000, false, KEY, "native");
		await nativeQueryEntered.promise;

		subject.dispatcher.pauseNewDispatchAttemptsForRuntimeHandover();
		let handoverDrainFinished = false;
		const handoverDrain = subject.dispatcher
			.waitForAlreadyStartedDispatchAttemptsToSettleForRuntimeHandover()
			.then(() => {
				handoverDrainFinished = true;
			});
		await Promise.resolve();
		expect(handoverDrainFinished).toBe(false);
		nativeQueryMayFinish.resolve([{ id: "implementation", status: "completed", items: [] }]);
		await handoverDrain;

		expect(subject.sends).toHaveLength(0);
		expect(
			(await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0],
		).toMatchObject({ deliveryState: "queued", deliveryAttemptCount: 0 });
		subject.dispatcher.requestDispatchAttempt(WORKSPACE_ID, TASK_ID);
		await subject.dispatcher.runFallbackSweep();
		await subject.dispatcher.whenIdle();
		expect(readNativeConversationTurns).toHaveBeenCalledOnce();
	});

	it("已认领但 transport 尚未返回 receipt 时暂停：保留写前核验并等真实回执写盘，后续触发不再出队", async () => {
		const transportMayReturn = createManuallyResolvedTestPromise<RuntimeTaskChatSendResponse>();
		const readNativeConversationTurns = vi.fn(async () => [{ id: "implementation", status: "completed", items: [] }]);
		const subject = harness({
			sendBehavior: async () => await transportMayReturn.promise,
			readNativeConversationTurns,
		});
		subject.observe(stoppedCodexSummaryForIndependentNativeTurn());
		await subject.enqueueProgrammatic(60_000, false, KEY, "native");
		await vi.waitFor(() => expect(subject.sends).toHaveLength(1));
		const sent = subject.sends[0];

		subject.dispatcher.pauseNewDispatchAttemptsForRuntimeHandover();
		let handoverDrainFinished = false;
		const handoverDrain = subject.dispatcher
			.waitForAlreadyStartedDispatchAttemptsToSettleForRuntimeHandover()
			.then(() => {
				handoverDrainFinished = true;
			});
		await Promise.resolve();
		expect(handoverDrainFinished).toBe(false);
		await expect(sent.validateBeforeTerminalWrite?.()).resolves.toBeUndefined();
		expect(readNativeConversationTurns).toHaveBeenCalledTimes(2);
		transportMayReturn.resolve(await acceptedPendingPtyConfirmation(sent.request));
		sent.settlePtyDelivery({ status: "delivered_and_submit_confirmed", reason: null });
		await handoverDrain;
		expect(await readStates()).toEqual(["settled_delivered"]);
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");

		subject.observe(stoppedSummary(2));
		await subject.enqueueHuman("after-handover-pause", "暂停后继续排队");
		subject.dispatcher.requestDispatchAttempt(WORKSPACE_ID, TASK_ID);
		await subject.dispatcher.runFallbackSweep();
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(1);
		expect(await readStates()).toEqual(["settled_delivered", "queued"]);
	});

	it.each(["hard_stop", "session_replaced"] as const)(
		"写前原生查询期间发生 %s：await 返回后仍必须拒绝",
		async (reason) => {
			const terminalWriteNativeQueryEntered = createManuallyResolvedTestPromise<void>();
			const terminalWriteNativeQueryMayFinish = createManuallyResolvedTestPromise<CodexNativeConversationTurn[]>();
			let nativeQueryCount = 0;
			const subject = harness({
				sendBehavior: acceptedPendingPtyConfirmation,
				readNativeConversationTurns: async () => {
					if (++nativeQueryCount === 1) return [{ id: "implementation", status: "completed", items: [] }];
					terminalWriteNativeQueryEntered.resolve(undefined);
					return await terminalWriteNativeQueryMayFinish.promise;
				},
			});
			subject.observe(stoppedCodexSummaryForIndependentNativeTurn());
			await subject.enqueueProgrammatic(60_000, false, KEY, "native");
			await vi.waitFor(() => expect(subject.sends).toHaveLength(1));
			subject.dispatcher.pauseNewDispatchAttemptsForRuntimeHandover();
			const sent = subject.sends[0];
			const terminalWriteValidation = sent.validateBeforeTerminalWrite?.();
			const rejection = expect(terminalWriteValidation).rejects.toThrow();
			await terminalWriteNativeQueryEntered.promise;
			if (reason === "hard_stop") subject.dispatcher.stop();
			else
				subject.observe({
					...stoppedCodexSummaryForIndependentNativeTurn(),
					runtimeSessionIncarnationId: "replacement",
				});
			terminalWriteNativeQueryMayFinish.resolve([{ id: "implementation", status: "completed", items: [] }]);
			await rejection;
			sent.settlePtyDelivery({ status: "delivery_failed", reason: "native_independent_user_turn_session_replaced" });
			await subject.dispatcher.waitForAlreadyStartedDispatchAttemptsToSettleForRuntimeHandover();
			if (reason === "hard_stop") {
				// 已停止的旧托管者不能再结算迟到回执；保留持久状态，交给后继 runtime 补证。
				expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
				expect(await readStates()).toEqual(["handed_to_transport"]);
			} else {
				expect((await readLedgerRecord())?.terminal_delivery_status).toBe("delivery_failed");
				expect(await readStates()).toEqual(["settled_failed"]);
			}
		},
	);

	it("普通 transport 的 durable handed 标记落盘后 hard stop：发送入口也必须被拦住", async () => {
		const subject = harness({
			onProjectedQueueChanged: (_workspaceId, projected) => {
				if (projected[TASK_ID]?.[0]?.deliveryState === "handed_to_transport") subject.dispatcher.stop();
			},
		});
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic();

		expect(subject.sends).toHaveLength(0);
		expect((await readLedgerRecord())?.terminal_delivery_failure_reason).toBe("session_ended_before_delivery");
	});
});

describe("出队引擎 × 程序化排队投递", () => {
	it.each(["cancel", "expire", "restart", "restart_after_submission", "restart_without_progress"] as const)(
		"二次校验等待期间 %s 保留真实状态与原截止，绝不重复提交",
		async (action) => {
			let queryCount = 0;
			const submitBeforeRestart = vi.fn(deliveredImmediately);
			const previous = harness({
				validateDuringSend: true,
				sendBehavior: submitBeforeRestart,
				readNativeConversationTurns: async () => {
					if (++queryCount === 1) return [{ id: "implementation-turn", status: "completed", items: [] }];
					throw temporaryNativeQueryFailure();
				},
				runtimeProcessInstanceCustody: {
					thisRuntimeProcessInstanceId: "previous-runtime",
					runtimeProcessStartedAtEpochMs: NOW - 1000,
					readLiveRuntimeProcessInstanceIds: async () => new Set(["previous-runtime"]),
				},
			});
			previous.observe(nativeStoppedSummary());
			await previous.enqueueProgrammatic(60_000, false, KEY, "native");
			await vi.waitFor(async () =>
				expect(
					(await readWorkspaceQueuedTaskDeliveryEntry())?.nativeIndependentUserTurnBeforeSubmissionQueryRecovery,
				).toBeDefined(),
			);
			const before = await readWorkspaceQueuedTaskDeliveryEntry();
			if (action === "cancel") {
				expect(
					await previous.dispatcher.cancelInFlightQueuedPromptDelivery(
						WORKSPACE_ID,
						TASK_ID,
						before?.queueEntryId ?? "",
					),
				).toBe("cancelled_before_delivery");
				await previous.dispatcher.whenIdle();
				expect((await readWorkspaceQueuedTaskDeliveryEntry())?.deliveryState).toBe("cancelled");
				expect((await readLedgerRecord())?.terminal_delivery_failure_reason).toBe("cancelled_before_delivery");
			} else if (action === "expire") {
				previous.advanceInjectedClockBy(60_001);
				await previous.dispatcher.runFallbackSweep();
				await previous.dispatcher.whenIdle();
				expect((await readWorkspaceQueuedTaskDeliveryEntry())?.deliveryState).toBe("expired");
				expect(await readLedgerRecord()).toMatchObject({
					terminal_delivery_failure_reason: "native_independent_user_turn_capability_unavailable",
					terminal_delivery_failure_detail: expect.stringContaining("thread/turns/list"),
				});
			} else {
				previous.dispatcher.stop();
				await previous.dispatcher.whenIdle();
				if (action !== "restart") {
					await updateWorkspaceQueuedTaskPromptDeliveriesUnderLock(
						WORKSPACE_ID,
						(snapshot) => ({
							next: {
								entriesByTaskId: {
									...snapshot.entriesByTaskId,
									[TASK_ID]: snapshot.entriesByTaskId[TASK_ID].map((entry) => ({
										...entry,
										nativeIndependentUserTurnSubmissionProgress:
											action === "restart_without_progress"
												? undefined
												: {
														predecessorNativeTurnId: "implementation-turn",
														submissionMayHaveStartedAtEpochMs: Date.now(),
													},
									})),
								},
							},
							result: null,
						}),
						Date.now(),
						"isolated-submission-boundary-fixture",
					);
				}
				const swept = await settleQueuedTaskPromptDeliveriesStrandedByRuntimeRestart({
					workspaceId: WORKSPACE_ID,
					inFlightSettlementBudgetMs: 1,
					strandedDeliveryFailureNote: "不应覆盖安全查询等待",
					nowEpochMs: Date.now() + 500,
				});
				expect(swept.failedStrandedDeliveryCount).toBe(action === "restart" ? 0 : 1);
				const current = harness({
					validateDuringSend: true,
					readNativeConversationTurns: async () => [{ id: "implementation-turn", status: "completed", items: [] }],
					runtimeProcessInstanceCustody: {
						thisRuntimeProcessInstanceId: "current-runtime",
						runtimeProcessStartedAtEpochMs: NOW,
						readLiveRuntimeProcessInstanceIds: async () => new Set(["current-runtime"]),
					},
				});
				current.advanceInjectedClockBy(2000);
				current.observe(nativeStoppedSummary());
				await current.dispatcher.runFallbackSweep();
				await current.dispatcher.whenIdle();
				if (action === "restart") {
					expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
						deliveryState: "settled_delivered",
						expiresAt: before?.expiresAt,
						dispatchIdempotencyKey: KEY,
						custodianRuntimeProcessInstanceId: "current-runtime",
					});
					expect(current.sends).toHaveLength(1);
				} else {
					expect((await readWorkspaceQueuedTaskDeliveryEntry())?.deliveryState).toBe("settled_failed");
					expect((await readLedgerRecord())?.terminal_delivery_failure_reason).toBe(
						"runtime_restarted_before_confirmation",
					);
					expect(current.sends).toHaveLength(0);
				}
			}
			expect(submitBeforeRestart).not.toHaveBeenCalled();
		},
	);
	it("首次预检成功、二次查询超时后持久等待，同 key 恢复且仅开始一次提交", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		let nativeQueryCount = 0;
		const submit = vi.fn(deliveredImmediately);
		const subject = harness({
			validateDuringSend: true,
			sendBehavior: submit,
			readNativeConversationTurns: async () => {
				nativeQueryCount += 1;
				if (nativeQueryCount === 2) throw temporaryNativeQueryFailure();
				return [{ id: "implementation-turn", status: "completed", items: [] }];
			},
		});
		subject.observe(nativeStoppedSummary());
		await subject.enqueueProgrammatic(60_000, false, KEY, "native");
		await vi.waitFor(async () => {
			const entry = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[
				TASK_ID
			]?.[0];
			expect(entry?.nativeIndependentUserTurnBeforeSubmissionQueryRecovery).toMatchObject({
				consecutiveQueryFailureCount: 1,
				lastQueryFailureReason: "原生实时查询超时：thread/turns/list",
			});
		});
		expect(submit).not.toHaveBeenCalled();
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
		await subject.advanceInjectedClockAndFakeTimersTogetherBy(1000);
		await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
		await subject.dispatcher.whenIdle();
		const entry = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0];
		expect(entry?.deliveryState).toBe("settled_delivered");
		expect(entry?.dispatchIdempotencyKey).toBe(KEY);
		expect(entry?.nativeIndependentUserTurnSubmissionProgress?.submissionMayHaveStartedAtEpochMs).toEqual(
			expect.any(Number),
		);
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");
	});
	it("① agent 已经闲着 ⇒ 入队当场交出，用调用方的 key 与 source；账本记下通过空闲门、落定送达", async () => {
		const subject = harness();
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic();
		expect(subject.sends.map((send) => send.request)).toEqual([
			{
				taskId: TASK_ID,
				text: "后台工作完成通知",
				source: "background-work-completion",
				idempotencyKey: KEY,
			},
		]);
		expect(await readStates()).toEqual(["settled_delivered"]);
		const record = await readLedgerRecord();
		expect(record?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");
		expect(record?.agent_idle_gate_passed_at).toEqual(expect.any(String));
	});

	it("agent 在生成 ⇒ 不交；停止边沿到了才交", async () => {
		const subject = harness();
		subject.observe(generatingSummary(1));
		await subject.enqueueProgrammatic();
		expect(subject.sends).toHaveLength(0);
		expect((await readLedgerRecord())?.agent_idle_gate_passed_at).toBeUndefined();
		subject.observe(stoppedSummary(1));
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(1);
	});

	it("原生异步回执的消息身份经队列落盘后完整镜像进注入账本", async () => {
		const subject = harness({ sendBehavior: acceptedPendingPtyConfirmation });
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic(10 * 60 * 1000, false);
		await vi.waitFor(() => expect(subject.sends).toHaveLength(1));
		const evidence = {
			clientUserMessageId: "client-message-1",
			nativeSessionId: "thread-1",
			nativeTurnId: "turn-2",
			nativeUserMessageId: "user-2",
		};
		subject.sends[0]?.settlePtyDelivery({
			status: "delivered_and_submit_confirmed",
			reason: null,
			codexNativePromptDeliveryEvidence: evidence,
		});
		await subject.dispatcher.whenIdle();
		expect((await readLedgerRecord())?.codex_native_prompt_delivery_evidence).toEqual(evidence);
		const entry = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0];
		expect(entry?.programmaticInjectionLedgerReceiptLink?.settledTerminalDeliveryReceipt).toMatchObject({
			codexNativePromptDeliveryEvidence: evidence,
		});
	});

	it("② parked 等后台工作 ⇒ 停止边沿到了也不交，账本仍 pending、仍卡在空闲门", async () => {
		const subject = harness();
		subject.observe(
			stoppedSummary(1, { awaitingDispatchedBackgroundWork: { sinceMs: NOW, label: "background reviewers" } }),
		);
		await subject.enqueueProgrammatic();
		await subject.dispatcher.runFallbackSweep();
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(0);
		expect(await readLedgerRecord()).toMatchObject({
			terminal_delivery_status: "accepted_pending_submit_confirmation",
		});
		expect((await readLedgerRecord())?.agent_idle_gate_passed_at).toBeUndefined();
	});

	it.each([
		"human_terminal_contention_timeout",
		"terminal_input_box_contended_but_unstashable",
		"terminal_prompt_readiness_timeout",
		"agent_awaiting_user_decision_timeout",
		"cancelled_before_delivery",
		"submit_confirmation_budget_exhausted",
	] as const)("无浏览器交棒后，队首 %s 只有单条写前取消才立即让位", async (reason) => {
		const subject = harness({
			sendBehavior: (request) =>
				request.idempotencyKey === KEY
					? { ok: true, summary: null, terminalDelivery: { status: "delivery_failed", reason } }
					: deliveredImmediately(request),
		});
		subject.observe(generatingSummary(1));
		await subject.enqueueProgrammatic();
		await subject.enqueueProgrammatic(60000, true, "second-key", undefined, "第二条消息");
		expect(subject.sends).toHaveLength(0);
		subject.observe(stoppedSummary(1));
		await subject.dispatcher.whenIdle();
		await subject.dispatcher.runFallbackSweep();
		await subject.dispatcher.whenIdle();
		if (reason !== "cancelled_before_delivery") {
			expect(subject.sends.map((s) => s.request.idempotencyKey)).toEqual([KEY]);
			expect(await readStates()).toEqual(["settled_failed", "queued"]);
			// 会话没有阻塞，等的是下一轮：必须说得出原因，不能显示成「即将发出」。
			const waiting = (await subject.dispatcher.buildProjectedEntriesByTaskId(WORKSPACE_ID))[TASK_ID]?.[1];
			expect(waiting).toMatchObject({
				dispatchBlockReason: null,
				waitsForNextAgentTurnAfterEarlierDeliveryAttempt: true,
			});
			subject.observe(generatingSummary(2));
			expect(
				(await subject.dispatcher.buildProjectedEntriesByTaskId(WORKSPACE_ID))[TASK_ID]?.[1],
			).not.toHaveProperty("waitsForNextAgentTurnAfterEarlierDeliveryAttempt");
			subject.observe(stoppedSummary(2));
			await subject.dispatcher.whenIdle();
		}
		expect(subject.sends.map((s) => s.request.idempotencyKey)).toEqual([KEY, "second-key"]);
	});

	it("Claude 输入来源存疑时发送方账本与收件队列保留同一原因和原消息", async () => {
		const failureNote = "无法区分终端界面提示和未发送的草稿，消息没有写入。";
		const subject = harness({
			sendBehavior: () => ({
				ok: true,
				summary: null,
				terminalDelivery: {
					status: "delivery_failed",
					reason: "terminal_input_box_contended_but_unstashable",
					failureNote,
				},
			}),
		});
		subject.observe(generatingSummary(1));
		await subject.enqueueProgrammatic(60000, true, KEY, undefined, "交接材料");
		subject.observe(stoppedSummary(1));
		await subject.dispatcher.whenIdle();
		expect(await readLedgerRecord()).toMatchObject({
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_detail: failureNote,
		});
		expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
			deliveryState: "settled_failed",
			lastDeliveryFailureNote: failureNote,
			text: "交接材料",
		});
	});

	it("没有浏览器时按交棒边沿发送，含空格与换行的程序正文逐字保留", async () => {
		const subject = harness();
		subject.observe(generatingSummary(1));
		const text = "  审阅结果\r\n请核对。\n";
		await subject.enqueueProgrammatic(60000, true, KEY, undefined, text);
		expect(subject.sends).toHaveLength(0);
		subject.observe(stoppedSummary(1));
		await subject.dispatcher.whenIdle();
		expect(subject.sends.map((s) => s.request.text)).toEqual([text]);
		expect(await readStates()).toEqual(["settled_delivered"]);
	});

	it("③ 交出之后终端门判了可重试失败 ⇒ 一次定终身：不回队首、下一轮不再发，账本拿到真实原因", async () => {
		const subject = harness({ sendBehavior: acceptedPendingPtyConfirmation });
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic(10 * 60 * 1000, false);
		await vi.waitFor(() => expect(subject.sends).toHaveLength(1));
		subject.sends[0]?.settlePtyDelivery({ status: "delivery_failed", reason: "human_terminal_contention_timeout" });
		await subject.dispatcher.whenIdle();
		expect(await readStates()).toEqual(["settled_failed"]);
		expect(await readLedgerRecord()).toMatchObject({
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "human_terminal_contention_timeout",
		});

		subject.observe(generatingSummary(2));
		subject.observe(stoppedSummary(2));
		await subject.dispatcher.whenIdle();
		await subject.dispatcher.runFallbackSweep();
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(1);
	});

	for (const terminalDeliveryOutcomeTiming of ["immediate_receipt", "deferred_receipt"] as const) {
		it.each([
			{
				terminalDeliveryFailureReason: "native_independent_user_turn_capability_unavailable",
				expectedDeliveryFailureNoteFragment: "独立回合控制能力",
			},
			{
				terminalDeliveryFailureReason: "native_independent_user_turn_session_replaced",
				expectedDeliveryFailureNoteFragment: "原生会话、代次或回合已改变",
			},
		] as const)(
			`${terminalDeliveryOutcomeTiming}：$terminalDeliveryFailureReason 保留真实回执与明确说明，后续回合不重投`,
			async ({ terminalDeliveryFailureReason, expectedDeliveryFailureNoteFragment }) => {
				const requiredNativeConversationSessionIdentity = {
					sourceAgentId: "codex",
					nativeSessionId: "native",
					observedAt: NOW,
					transcriptPath: "/isolated/transcript",
				};
				const dispatcherHarness = harness({
					readNativeConversationTurns: async () => [{ id: "implementation-turn", status: "completed", items: [] }],
					sendBehavior:
						terminalDeliveryOutcomeTiming === "deferred_receipt"
							? acceptedPendingPtyConfirmation
							: () => ({
									ok: false,
									summary: null,
									terminalDelivery: { status: "delivery_failed", reason: terminalDeliveryFailureReason },
								}),
				});
				dispatcherHarness.observe(
					stoppedSummary(1, {
						agentId: "codex",
						agentNativeConversationSessionIdentity: requiredNativeConversationSessionIdentity,
					}),
				);
				await dispatcherHarness.enqueueProgrammatic(
					60_000,
					terminalDeliveryOutcomeTiming === "immediate_receipt",
					KEY,
					"native",
				);
				if (terminalDeliveryOutcomeTiming === "deferred_receipt") {
					await vi.waitFor(() => expect(dispatcherHarness.sends).toHaveLength(1));
					dispatcherHarness.sends[0]?.settlePtyDelivery({
						status: "delivery_failed",
						reason: terminalDeliveryFailureReason,
					});
				}
				await dispatcherHarness.dispatcher.whenIdle();

				const [settledProgrammaticInjectionQueueEntry] =
					(await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID] ?? [];
				expect(settledProgrammaticInjectionQueueEntry).toMatchObject({
					deliveryState: "settled_failed",
					deliveryAttemptCount: 1,
					programmaticInjectionLedgerReceiptLink: {
						settledTerminalDeliveryReceipt: { status: "delivery_failed", reason: terminalDeliveryFailureReason },
					},
				});
				expect(settledProgrammaticInjectionQueueEntry?.lastDeliveryFailureNote).toContain(
					expectedDeliveryFailureNoteFragment,
				);
				expect(settledProgrammaticInjectionQueueEntry?.lastDeliveryFailureNote).not.toContain(
					"it is unclear whether",
				);
				expect(await readLedgerRecord()).toMatchObject({
					terminal_delivery_status: "delivery_failed",
					terminal_delivery_failure_reason: terminalDeliveryFailureReason,
				});

				dispatcherHarness.observe({
					...generatingSummary(2),
					agentId: "codex",
					agentNativeConversationSessionIdentity: requiredNativeConversationSessionIdentity,
				});
				dispatcherHarness.observe(
					stoppedSummary(2, {
						agentId: "codex",
						agentNativeConversationSessionIdentity: requiredNativeConversationSessionIdentity,
					}),
				);
				await dispatcherHarness.dispatcher.whenIdle();
				await dispatcherHarness.dispatcher.runFallbackSweep();
				await dispatcherHarness.dispatcher.whenIdle();
				await dispatcherHarness.enqueueProgrammatic(60_000, true, KEY, "native");
				expect(dispatcherHarness.sends).toHaveLength(1);
				expect(await readStates()).toEqual(["settled_failed"]);
				expect(await readLedgerRecord()).toMatchObject({
					terminal_delivery_status: "delivery_failed",
					terminal_delivery_failure_reason: terminalDeliveryFailureReason,
				});
			},
		);
	}

	it("④a agent 一直不闲 ⇒ 专用截止定时器到点自行落 agent_never_became_idle_before_queued_delivery_deadline（不靠兜底 sweep）", async () => {
		// 只假 setTimeout / clearTimeout，截止定时器才能被确定性地推到点。shouldAdvanceTime：假时钟仍随真实时间
		// 前进——proper-lockfile 的取锁重试与 mtime 刷新也走 setTimeout，同进程争用同一把文件锁时冻住它们，
		// 写盘就永远等不到锁。Date 保持真实（锁的陈旧判据读 Date.now），被推进的那一段由注入时钟的偏移量承担。
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		const subject = harness();
		subject.observe(generatingSummary(1));
		const maxWaitForAgentIdleMs = 60_000;
		await subject.enqueueProgrammatic(maxWaitForAgentIdleMs);
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
		// 越过截止时刻（定时器在截止后还会多等一小段收敛余量，1s 足以覆盖）。只推进时钟、不调用 runFallbackSweep：
		// 能写盘收敛的只有入队时武装的那只截止定时器的到点回调。
		await subject.advanceInjectedClockAndFakeTimersTogetherBy(maxWaitForAgentIdleMs + 1_000);
		await subject.dispatcher.whenIdle();
		expect(await readStates()).toEqual(["expired"]);
		expect(await readLedgerRecord()).toMatchObject({
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "agent_never_became_idle_before_queued_delivery_deadline",
		});
		expect((await readLedgerRecord())?.terminal_delivery_failure_detail).toContain("agent_still_generating");
		// 过期之后 agent 再停下也不会发——不是「到点照粘」。
		subject.observe(stoppedSummary(1));
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(0);
	});

	it("④b 截止定时器之外的第二道：兜底 sweep 越过截止时刻后同样落 agent_never_became_idle_before_queued_delivery_deadline", async () => {
		const subject = harness();
		subject.observe(generatingSummary(1));
		const maxWaitForAgentIdleMs = 60_000;
		await subject.enqueueProgrammatic(maxWaitForAgentIdleMs);
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
		// 截止定时器按真实时间武装（此处约 60s，不会在用例内触发）；推进注入时钟越过截止时刻后，
		// 由兜底 sweep——截止定时器之外的第二道——写盘收敛。定时器自身的到点路径由 ④a 守。
		subject.advanceInjectedClockBy(maxWaitForAgentIdleMs + 1);
		await subject.dispatcher.runFallbackSweep();
		await subject.dispatcher.whenIdle();
		expect(await readStates()).toEqual(["expired"]);
		expect(await readLedgerRecord()).toMatchObject({
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "agent_never_became_idle_before_queued_delivery_deadline",
		});
		// 过期之后 agent 再停下也不会发——不是「到点照粘」。
		subject.observe(stoppedSummary(1));
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(0);
	});

	it("⑤ 先来先发：排在人更早排的 prompt 后面，一轮一条", async () => {
		const subject = harness();
		subject.observe(generatingSummary(1));
		await subject.enqueueHuman("human-1", "人排的下一步");
		await subject.enqueueProgrammatic();
		subject.observe(stoppedSummary(1));
		await subject.dispatcher.whenIdle();
		expect(subject.sends.map((send) => send.request.text)).toEqual(["人排的下一步"]);
		subject.observe(generatingSummary(2));
		subject.observe(stoppedSummary(2));
		await subject.dispatcher.whenIdle();
		expect(subject.sends.map((send) => send.request.text)).toEqual(["人排的下一步", "后台工作完成通知"]);
	});
});

it("交接前队列固定原 session；新消息固定新主会话，等待用户期间暂停，回执仍记宿主 Task", async () => {
	const harness = createHarness();
	harnessesToStop.push(harness);
	harness.observe(generatingSummary(1));
	await harness.enqueueProgrammatic();
	testRuntimeHome.mainTaskConversationSessionId = "promoted-codex";
	const promoted = stoppedSummary(2, {
		taskId: "promoted-codex",
		agentId: "codex",
		taskConversationSessionMetadata: {
			workspaceTaskId: TASK_ID,
			taskConversationSessionRole: "main",
			taskConversationSessionContextSource: "started_from_scratch",
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
			taskAutomationSuspendedForMainSessionHandover: true,
		},
	});
	harness.observe(promoted);
	await harness.enqueueProgrammatic(10 * 60 * 1000, true, "new-main-message");
	const queued = await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID);
	expect(queued.entriesByTaskId[TASK_ID][0].deliveryState).toBe("queued");
	expect(
		queued.entriesByTaskId["promoted-codex"][0].programmaticInjectionLedgerReceiptLink?.injectionLedgerTaskId,
	).toBe(TASK_ID);
	expect(harness.sends).toHaveLength(0);
	harness.observe({
		...promoted,
		taskConversationSessionMetadata: {
			...(promoted.taskConversationSessionMetadata as NonNullable<
				RuntimeTaskSessionSummary["taskConversationSessionMetadata"]
			>),
			taskAutomationSuspendedForMainSessionHandover: false,
		},
	});
	harness.dispatcher.requestDispatchAttempt(WORKSPACE_ID, "promoted-codex");
	await harness.dispatcher.whenIdle();
	expect(harness.sends[0].request.taskId).toBe("promoted-codex");
	const records = await readTaskMessageInjectionLedger(
		getTaskMessageInjectionLedgerPath(join(testRuntimeHome.path, "workspaces", WORKSPACE_ID)),
	);
	expect(findTaskMessageInjectionRecord(records, TASK_ID, "new-main-message")?.terminal_delivery_status).toBe(
		"delivered_and_submit_confirmed",
	);
	expect(
		(await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID][0].deliveryState,
	).toBe("queued");
});
it("summary 已空闲但原生仍 inProgress 时不认领；完成后才交出，截止不延长", async () => {
	let nativeCompleted = false;
	const readNative = vi.fn(async () => [
		{ id: "implementation-turn", status: nativeCompleted ? "completed" : "inProgress", items: [] },
	]);
	const harness = createHarness({ readNativeConversationTurns: readNative });
	harness.observe(
		stoppedSummary(1, {
			agentId: "codex",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: "native",
				observedAt: NOW,
				transcriptPath: "/isolated/transcript",
			},
		}),
	);
	await harness.enqueueProgrammatic(60_000, true, KEY, "native");
	const before = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0];
	expect(before).toMatchObject({
		deliveryState: "queued",
		deliveryAttemptCount: 0,
		requiredNativeIndependentUserTurnSessionId: "native",
		requiredNativeIndependentUserTurnSessionIncarnationId: "incarnation-1",
	});
	expect(harness.sends).toHaveLength(0);
	nativeCompleted = true;
	harness.dispatcher.requestDispatchAttempt(WORKSPACE_ID, TASK_ID);
	await harness.dispatcher.whenIdle();
	expect(harness.sends).toHaveLength(1);
	const after = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0];
	expect(after?.expiresAt).toBe(before?.expiresAt);
	harness.dispatcher.stop();
});

it("当前 TUI 缺少控制能力时明确失败，绝不退回普通投递", async () => {
	const harness = createHarness({
		readNativeConversationTurns: async () => {
			throw new NativeIndependentUserTurnDeliveryError(
				"native_independent_user_turn_capability_unavailable",
				"测试缺少当前控制面",
			);
		},
	});
	harness.observe(
		stoppedSummary(1, {
			agentId: "codex",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: "native",
				observedAt: NOW,
				transcriptPath: "/isolated/transcript",
			},
		}),
	);
	await harness.enqueueProgrammatic(60_000, true, KEY, "native");
	expect(harness.sends).toHaveLength(0);
	expect(await readLedgerRecord()).toMatchObject({
		terminal_delivery_status: "delivery_failed",
		terminal_delivery_failure_reason: "native_independent_user_turn_capability_unavailable",
	});
	harness.dispatcher.stop();
});

it("投递前查询超时持久等待；恢复后同 key 只发送一次且不延长 TTL", async () => {
	const readNative = vi
		.fn()
		.mockRejectedValueOnce(temporaryNativeQueryFailure())
		.mockResolvedValue([{ id: "implementation", status: "completed", items: [] }]);
	const subject = harness({ readNativeConversationTurns: readNative });
	subject.observe(nativeStoppedSummary());
	await subject.enqueueProgrammatic(60_000, true, KEY, "native");
	const before = await readWorkspaceQueuedTaskDeliveryEntry();
	expect(before).toMatchObject({
		deliveryState: "queued",
		deliveryAttemptCount: 0,
		nativeIndependentUserTurnPreflightQueryRecovery: {
			consecutiveQueryFailureCount: 1,
			lastQueryFailureReason: "原生实时查询超时：thread/turns/list",
			recoveredAtEpochMs: null,
		},
	});
	expect(subject.sends).toHaveLength(0);
	expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
	const projected = await subject.dispatcher.buildProjectedEntriesByTaskId(WORKSPACE_ID);
	expect(projected[TASK_ID]?.[0].dispatchBlockReason).toBe("awaiting_native_independent_user_turn_query_retry");
	subject.advanceInjectedClockBy(1_001);
	await subject.dispatcher.runFallbackSweep();
	await subject.dispatcher.whenIdle();
	const after = await readWorkspaceQueuedTaskDeliveryEntry();
	expect(after).toMatchObject({
		deliveryState: "settled_delivered",
		deliveryAttemptCount: 1,
		expiresAt: before?.expiresAt,
		nativeIndependentUserTurnPreflightQueryRecovery: { recoveredAtEpochMs: expect.any(Number) },
	});
	await subject.dispatcher.runFallbackSweep();
	await subject.dispatcher.whenIdle();
	expect(subject.sends).toHaveLength(1);
});

it("投递前查询一直超时仍受原 TTL 约束，并保留真实能力查询失败原因", async () => {
	const subject = harness({
		readNativeConversationTurns: async () => {
			throw temporaryNativeQueryFailure();
		},
	});
	subject.observe(nativeStoppedSummary());
	await subject.enqueueProgrammatic(60_000, true, KEY, "native");
	subject.advanceInjectedClockBy(60_001);
	await subject.dispatcher.runFallbackSweep();
	await subject.dispatcher.whenIdle();
	expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
		deliveryState: "expired",
		deliveryAttemptCount: 0,
	});
	expect(await readLedgerRecord()).toMatchObject({
		terminal_delivery_status: "delivery_failed",
		terminal_delivery_failure_reason: "native_independent_user_turn_capability_unavailable",
	});
	expect(subject.sends).toHaveLength(0);
});

function restartCustody(instanceId: string, live = [instanceId]) {
	return {
		thisRuntimeProcessInstanceId: instanceId,
		runtimeProcessStartedAtEpochMs: NOW,
		readLiveRuntimeProcessInstanceIds: async () => new Set(live),
	};
}

it("等空闲时重启，保留原截止和账本，交棒后只发一次", async () => {
	const previous = harness({ runtimeProcessInstanceCustody: restartCustody("previous") });
	previous.observe(generatingSummary(1));
	await previous.enqueueProgrammatic();
	const before = await readWorkspaceQueuedTaskDeliveryEntry();
	if (!before) throw new Error("未入队");
	previous.dispatcher.stop();
	const current = harness({ runtimeProcessInstanceCustody: restartCustody("current"), validateDuringSend: true });
	current.observe(generatingSummary(1));
	let startupSnapshot: ReturnType<typeof current.dispatcher.notifyQueueRewrittenOutsideDispatcher> | undefined;
	await sweepQueuedTaskPromptDeliveriesAfterRuntimeRestartForAllWorkspaces({
		onWorkspaceQueueRewritten: (workspaceId, snapshot) => {
			startupSnapshot = current.dispatcher.notifyQueueRewrittenOutsideDispatcher(workspaceId, snapshot);
		},
		runtimeProcessStartedAtEpochMs: NOW,
		sweepingRuntimeProcessInstanceId: "current",
		listWorkspaceIds: async () => [WORKSPACE_ID],
		stampEntriesThatSurvivedRuntimeRestart: true,
		readLiveRuntimeProcessInstanceIds: async () => new Set(["current"]),
	});
	await startupSnapshot;
	current.dispatcher.start();
	await current.dispatcher.whenIdle();
	expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
		custodianRuntimeProcessInstanceId: "current",
		deliveryState: "queued",
		expiresAt: before?.expiresAt,
		deliveryAttemptCount: 0,
		survivedRuntimeRestartAtEpochMs: null,
	});
	expect(await readLedgerRecord()).toMatchObject({
		terminal_delivery_status: "accepted_pending_submit_confirmation",
		agent_idle_wait_deadline_at: new Date(before.expiresAt).toISOString(),
	});
	expect((await readLedgerRecord())?.agent_idle_gate_passed_at).toBeUndefined();
	current.observe(stoppedSummary(1));
	await current.dispatcher.whenIdle();
	current.observe(stoppedSummary(2));
	await current.dispatcher.runFallbackSweep();
	await current.dispatcher.whenIdle();
	expect(previous.sends).toHaveLength(0);
	expect(current.sends).toHaveLength(1);
	expect(current.sends[0].request).toMatchObject({ idempotencyKey: KEY, text: "后台工作完成通知" });
	expect((await readLedgerRecord())?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");
});

it.each(["换代", "原生对话", "搁置", "Stop", "已结束", "不存在", "切换主会话"])(
	"重启后目标%s，未写入并给出具体原因",
	async (change) => {
		const previous = harness({ runtimeProcessInstanceCustody: restartCustody("previous") });
		const identity = nativeStoppedSummary().agentNativeConversationSessionIdentity;
		if (!identity) throw new Error("缺少原生身份");
		previous.observe({
			...generatingSummary(1),
			agentId: "codex",
			agentNativeConversationSessionIdentity: change === "换代" ? undefined : identity,
		});
		await previous.enqueueProgrammatic();
		previous.dispatcher.stop();
		const current = harness({ runtimeProcessInstanceCustody: restartCustody("current") });
		if (change === "Stop") {
			await createTaskConversationSessionOperationStore().recordExplicitStopMarkers(
				{ workspaceId: WORKSPACE_ID, workspacePath: "/repo" },
				[TASK_ID],
			);
		}
		if (change === "搁置") testRuntimeHome.isShelved = true;
		if (change === "切换主会话") testRuntimeHome.mainTaskConversationSessionId = "another-session";
		if (change === "不存在") {
			delete testRuntimeHome.sessions[TASK_ID];
			current.dispatcher.requestDispatchAttempt(WORKSPACE_ID, TASK_ID);
		} else {
			current.observe({
				...nativeStoppedSummary(),
				...(change === "换代" ? { runtimeSessionIncarnationId: "replacement" } : {}),
				...(change === "原生对话"
					? { agentNativeConversationSessionIdentity: { ...identity, nativeSessionId: "replacement" } }
					: {}),
				...(change === "已结束" ? { liveness: "exited" as const } : {}),
			});
		}
		await current.dispatcher.whenIdle();
		await current.dispatcher.runFallbackSweep();
		await current.dispatcher.whenIdle();
		expect(current.sends).toHaveLength(0);
		expect(await readLedgerRecord()).toMatchObject({
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_detail: expect.stringContaining(change),
			submission_may_have_started: false,
		});
	},
);

it.each(["live", "unknown"] as const)("批量心跳漏掉常驻实例，锁内复核为 %s 时不能接管或判失败", async (liveness) => {
	const previous = harness({ runtimeProcessInstanceCustody: restartCustody("owner") });
	previous.observe(generatingSummary(1));
	await previous.enqueueProgrammatic();
	const current = harness({
		runtimeProcessInstanceCustody: {
			...restartCustody("other"),
			readCustodianLiveness: async () => liveness,
		},
	});
	current.observe(stoppedSummary(1, { runtimeSessionIncarnationId: "other-session" }));
	await current.dispatcher.whenIdle();
	expect(current.sends).toHaveLength(0);
	expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
		deliveryState: "queued",
		custodianRuntimeProcessInstanceId: "owner",
	});
	previous.observe(stoppedSummary(1));
	await previous.dispatcher.whenIdle();
	expect(previous.sends).toHaveLength(1);
});

it("无人打开工作区时先接回会话，暂时不可读的旧摘要不判死", async () => {
	const previous = harness({ runtimeProcessInstanceCustody: restartCustody("previous") });
	previous.observe(generatingSummary(1));
	await previous.enqueueProgrammatic();
	previous.dispatcher.stop();
	delete testRuntimeHome.sessions[TASK_ID];
	let ready = false;
	const current = harness({
		runtimeProcessInstanceCustody: restartCustody("current"),
		ensureResumedDeliveryWorkspace: async () => {
			if (!ready) throw new Error("暂时无法加载");
			current.observe(stoppedSummary(1));
		},
	});
	current.dispatcher.requestDispatchAttempt(WORKSPACE_ID, TASK_ID);
	await current.dispatcher.whenIdle();
	expect(await readStates()).toEqual(["queued"]);
	ready = true;
	await current.dispatcher.runFallbackSweep();
	await current.dispatcher.whenIdle();
	expect(current.sends).toHaveLength(1);
});

it("并存实例不能抢先用自己的阻塞原因结算常驻实例的队列", async () => {
	const previous = harness({ runtimeProcessInstanceCustody: restartCustody("owner") });
	previous.observe(generatingSummary(1));
	await previous.enqueueProgrammatic(60_000);
	const current = harness({ runtimeProcessInstanceCustody: restartCustody("other", ["owner", "other"]) });
	current.observe(stoppedSummary(1));
	await current.dispatcher.whenIdle();
	current.advanceInjectedClockBy(61_000);
	await current.dispatcher.runFallbackSweep();
	expect(await readStates()).toEqual(["queued"]);
	previous.advanceInjectedClockBy(61_000);
	await previous.dispatcher.runFallbackSweep();
	expect((await readLedgerRecord())?.terminal_delivery_failure_detail).toContain("agent_still_generating");
});

it.each(["question-reply", "dispatched_work_monitor"] as const)("重启后重新核验 %s 的投递资格", async (source) => {
	const previous = harness({
		runtimeProcessInstanceCustody: restartCustody("previous"),
		checkQuestionReply: async () => true,
		isMonitoringDeliveryAuthorized: () => true,
	});
	previous.observe(generatingSummary(1));
	await previous.enqueueProgrammatic(60_000, true, KEY, undefined, "通知", source);
	previous.dispatcher.stop();
	const current = harness({
		runtimeProcessInstanceCustody: restartCustody("current"),
		checkQuestionReply: async () => false,
		isMonitoringDeliveryAuthorized: () => false,
	});
	current.observe(stoppedSummary(1, { liveness: "exited" }));
	await current.dispatcher.whenIdle();
	expect(current.sends).toHaveLength(0);
	expect((await readLedgerRecord())?.terminal_delivery_failure_reason).toBe("cancelled_before_delivery");
});

it("runtime 重启后同一活体 incarnation 的零投递查询等待可以自动接续", async () => {
	const previous = harness({
		readNativeConversationTurns: async () => {
			throw temporaryNativeQueryFailure();
		},
		runtimeProcessInstanceCustody: {
			thisRuntimeProcessInstanceId: "previous-runtime",
			runtimeProcessStartedAtEpochMs: NOW - 1_000,
			readLiveRuntimeProcessInstanceIds: async () => new Set(["previous-runtime"]),
		},
	});
	previous.observe(nativeStoppedSummary());
	await previous.enqueueProgrammatic(60_000, true, KEY, "native");
	previous.dispatcher.stop();
	const before = await readWorkspaceQueuedTaskDeliveryEntry();
	const current = harness({
		readNativeConversationTurns: async () => [{ id: "implementation", status: "completed", items: [] }],
		runtimeProcessInstanceCustody: {
			thisRuntimeProcessInstanceId: "current-runtime",
			runtimeProcessStartedAtEpochMs: NOW,
			readLiveRuntimeProcessInstanceIds: async () => new Set(["current-runtime"]),
		},
	});
	current.advanceInjectedClockBy(2_000);
	current.observe(nativeStoppedSummary());
	await current.dispatcher.runFallbackSweep();
	await current.dispatcher.whenIdle();
	expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
		deliveryState: "settled_delivered",
		expiresAt: before?.expiresAt,
		custodianRuntimeProcessInstanceId: "current-runtime",
	});
	expect(current.sends).toHaveLength(1);
	expect(previous.sends).toHaveLength(0);
});

it.each([
	{ identityDescription: "null", missingNativeIdentity: null, heartbeatInitiallyReadable: true },
	{ identityDescription: "undefined", missingNativeIdentity: undefined, heartbeatInitiallyReadable: true },
	{ identityDescription: "null", missingNativeIdentity: null, heartbeatInitiallyReadable: false },
	{ identityDescription: "undefined", missingNativeIdentity: undefined, heartbeatInitiallyReadable: false },
])(
	"重启后原生身份暂为 $identityDescription、心跳可读为 $heartbeatInitiallyReadable 时保留等待，补证后仅接续一次",
	async ({ missingNativeIdentity, heartbeatInitiallyReadable }) => {
		const previous = harness({
			readNativeConversationTurns: async () => {
				throw temporaryNativeQueryFailure();
			},
			runtimeProcessInstanceCustody: {
				thisRuntimeProcessInstanceId: "previous-runtime",
				runtimeProcessStartedAtEpochMs: NOW - 1_000,
				readLiveRuntimeProcessInstanceIds: async () => new Set(["previous-runtime"]),
			},
		});
		previous.observe(nativeStoppedSummary());
		await previous.enqueueProgrammatic(60_000, true, KEY, "native");
		previous.dispatcher.stop();
		const before = await readWorkspaceQueuedTaskDeliveryEntry();
		let heartbeatReadable = heartbeatInitiallyReadable;
		const readNative = vi.fn(async () => [{ id: "implementation", status: "completed", items: [] }]);
		const current = harness({
			readNativeConversationTurns: readNative,
			runtimeProcessInstanceCustody: {
				thisRuntimeProcessInstanceId: "current-runtime",
				runtimeProcessStartedAtEpochMs: NOW,
				readLiveRuntimeProcessInstanceIds: async () => {
					if (!heartbeatReadable) throw new Error("心跳暂不可读");
					return new Set(["current-runtime"]);
				},
			},
		});
		current.advanceInjectedClockBy(2_000);
		current.observe({
			...nativeStoppedSummary(),
			agentNativeConversationSessionIdentity: missingNativeIdentity,
		});
		await current.dispatcher.runFallbackSweep();
		await current.dispatcher.whenIdle();
		expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
			deliveryState: "queued",
			deliveryAttemptCount: 0,
			claimedForSessionIncarnationId: null,
			dispatchIdempotencyKey: null,
			expiresAt: before?.expiresAt,
			custodianRuntimeProcessInstanceId: "previous-runtime",
			nativeIndependentUserTurnPreflightQueryRecovery: before?.nativeIndependentUserTurnPreflightQueryRecovery,
		});
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("accepted_pending_submit_confirmation");
		expect(readNative).not.toHaveBeenCalled();
		expect(current.sends).toHaveLength(0);
		current.observe(nativeStoppedSummary());
		if (!heartbeatReadable) {
			// 原生身份补齐仍不足以证明旧托管者退出：心跳未知期间不接管、不投递。
			await current.dispatcher.runFallbackSweep();
			await current.dispatcher.whenIdle();
			expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
				deliveryState: "queued",
				deliveryAttemptCount: 0,
				expiresAt: before?.expiresAt,
				custodianRuntimeProcessInstanceId: "previous-runtime",
			});
			expect(readNative).not.toHaveBeenCalled();
			heartbeatReadable = true;
		}
		await current.dispatcher.runFallbackSweep();
		await current.dispatcher.whenIdle();
		expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
			deliveryState: "settled_delivered",
			deliveryAttemptCount: 1,
			expiresAt: before?.expiresAt,
			custodianRuntimeProcessInstanceId: "current-runtime",
		});
		expect(await readLedgerRecord()).toMatchObject({ terminal_delivery_status: "delivered_and_submit_confirmed" });
		await current.dispatcher.runFallbackSweep();
		await current.dispatcher.whenIdle();
		expect(readNative).toHaveBeenCalledTimes(1);
		expect(current.sends).toHaveLength(1);
		expect(previous.sends).toHaveLength(0);
	},
);

async function readWorkspaceQueuedTaskDeliveryEntry() {
	return (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0];
}

it("查询失败无需新 summary 边沿即可按定时器恢复，取消后不再发送", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
	let healthy = false;
	const subject = harness({
		readNativeConversationTurns: async () => {
			if (!healthy) throw temporaryNativeQueryFailure();
			return [{ id: "implementation", status: "completed", items: [] }];
		},
	});
	subject.observe(nativeStoppedSummary());
	await subject.enqueueProgrammatic(60_000, true, KEY, "native");
	healthy = true;
	await subject.advanceInjectedClockAndFakeTimersTogetherBy(1_100);
	await subject.dispatcher.whenIdle();
	expect(subject.sends).toHaveLength(1);
});

function buildPersistedNativeQueryRecovery(nextQueryRetryAtEpochMs: number | null) {
	return {
		consecutiveQueryFailureCount: 1,
		waitingStartedAtEpochMs: NOW,
		lastQueryFailureAtEpochMs: NOW,
		lastQueryFailureReason: "持久原生查询超时",
		nextQueryRetryAtEpochMs,
		recoveredAtEpochMs: nextQueryRetryAtEpochMs === null ? NOW : null,
	};
}

async function persistNativeQueryRecoveryTestEntry(patch: Partial<QueuedTaskPromptDeliveryEntry>): Promise<void> {
	await updateWorkspaceQueuedTaskPromptDeliveriesUnderLock(
		WORKSPACE_ID,
		(snapshot) => ({
			next: {
				entriesByTaskId: {
					[TASK_ID]: snapshot.entriesByTaskId[TASK_ID].map((entry) => ({ ...entry, ...patch })),
				},
			},
			result: null,
		}),
		Date.now(),
		"isolated-persisted-native-query-retry-scheduling",
	);
}

describe("持久原生查询重试的定时器与门禁一致", () => {
	it("重启接管后旧提交前时间已过，新预检失败仍按更晚时间自行恢复", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		vi.setSystemTime(NOW);
		const previous = harness({
			runtimeProcessInstanceCustody: {
				thisRuntimeProcessInstanceId: "previous-runtime",
				runtimeProcessStartedAtEpochMs: NOW - 1_000,
				readLiveRuntimeProcessInstanceIds: async () => new Set(["previous-runtime"]),
			},
		});
		previous.observe({ ...nativeStoppedSummary(), turnOwner: "agent", userTurnKind: null });
		await previous.enqueueProgrammatic(60_000, true, KEY, "native");
		previous.dispatcher.stop();
		await persistNativeQueryRecoveryTestEntry({
			deliveryState: "handed_to_transport",
			dispatchIdempotencyKey: KEY,
			claimedForSessionIncarnationId: "incarnation-1",
			claimedAtTurnSequence: 1,
			deliveryAttemptCount: 1,
			lastAttemptedAt: NOW,
			nativeIndependentUserTurnSubmissionProgress: {
				predecessorNativeTurnId: "implementation",
				submissionMayHaveStartedAtEpochMs: null,
			},
			nativeIndependentUserTurnBeforeSubmissionQueryRecovery: buildPersistedNativeQueryRecovery(NOW + 1_000),
		});
		const original = await readWorkspaceQueuedTaskDeliveryEntry();
		await vi.advanceTimersByTimeAsync(2_000);
		// 模拟启动清扫接管已确认尚未写入的条目；后续恢复只允许由持久重试定时器推动。
		const takeover = await stampQueuedTaskPromptDeliveriesThatSurvivedRuntimeRestart({
			workspaceId: WORKSPACE_ID,
			runtimeProcessStartedAtEpochMs: NOW + 2_000,
			sweepingRuntimeProcessInstanceId: "current-runtime",
			liveRuntimeProcessInstanceIds: new Set(["current-runtime"]),
			currentTaskSessionSummariesByTaskId: new Map([[TASK_ID, nativeStoppedSummary()]]),
			nowEpochMs: Date.now(),
		});
		expect(takeover.recoveredProgrammaticInjectionCount).toBe(1);
		const readNative = vi
			.fn()
			.mockRejectedValueOnce(temporaryNativeQueryFailure())
			.mockResolvedValue([{ id: "implementation", status: "completed", items: [] }]);
		const current = harness({
			readNativeConversationTurns: readNative,
			validateDuringSend: true,
			runtimeProcessInstanceCustody: {
				thisRuntimeProcessInstanceId: "current-runtime",
				runtimeProcessStartedAtEpochMs: NOW + 2_000,
				readLiveRuntimeProcessInstanceIds: async () => new Set(["current-runtime"]),
			},
		});
		current.observe(nativeStoppedSummary());
		await current.dispatcher.whenIdle();
		expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
			deliveryState: "queued",
			custodianRuntimeProcessInstanceId: "current-runtime",
			expiresAt: original?.expiresAt,
			nativeIndependentUserTurnBeforeSubmissionQueryRecovery: { nextQueryRetryAtEpochMs: NOW + 1_000 },
			nativeIndependentUserTurnPreflightQueryRecovery: { nextQueryRetryAtEpochMs: NOW + 3_000 },
		});
		expect(readNative).toHaveBeenCalledTimes(1);
		// 不再喂 summary，不运行 fallback；先越过旧时间触发的 1ms 定时器，再到新的合法重试时刻。
		await vi.advanceTimersByTimeAsync(1);
		await current.dispatcher.whenIdle();
		expect(current.sends).toHaveLength(0);
		expect(readNative).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(999);
		await current.dispatcher.whenIdle();
		expect(current.sends).toHaveLength(1);
		expect(current.sends[0].request.idempotencyKey).toBe(KEY);
		expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
			deliveryState: "settled_delivered",
			expiresAt: original?.expiresAt,
			dispatchIdempotencyKey: KEY,
		});
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");
		await vi.advanceTimersByTimeAsync(5_000);
		await current.dispatcher.whenIdle();
		expect(current.sends).toHaveLength(1);
	});

	it.each([
		{
			scenario: "只有预检时间",
			beforeSubmissionRetryAt: undefined,
			preflightRetryAt: NOW + 2_000,
			retryDelayMs: 2_000,
		},
		{
			scenario: "只有提交前时间",
			beforeSubmissionRetryAt: NOW + 2_000,
			preflightRetryAt: undefined,
			retryDelayMs: 2_000,
		},
		{
			scenario: "预检时间更晚",
			beforeSubmissionRetryAt: NOW + 1_000,
			preflightRetryAt: NOW + 2_000,
			retryDelayMs: 2_000,
		},
		{
			scenario: "提交前时间更晚",
			beforeSubmissionRetryAt: NOW + 2_000,
			preflightRetryAt: NOW + 1_000,
			retryDelayMs: 2_000,
		},
		{
			scenario: "旧时间已经过去",
			beforeSubmissionRetryAt: NOW - 1_000,
			preflightRetryAt: NOW + 2_000,
			retryDelayMs: 2_000,
		},
		{ scenario: "两个时间都是 null", beforeSubmissionRetryAt: null, preflightRetryAt: null, retryDelayMs: 0 },
		{
			scenario: "两个恢复记录都缺省",
			beforeSubmissionRetryAt: undefined,
			preflightRetryAt: undefined,
			retryDelayMs: 0,
		},
		{
			scenario: "预检 null、提交前缺省",
			beforeSubmissionRetryAt: undefined,
			preflightRetryAt: null,
			retryDelayMs: 0,
		},
	])(
		"$scenario 时自动在最早合法时刻重试，保持原 key 与 TTL",
		async ({ beforeSubmissionRetryAt, preflightRetryAt, retryDelayMs }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			vi.setSystemTime(NOW);
			const readNative = vi.fn(async () => [{ id: "implementation", status: "completed", items: [] }]);
			const previous = harness();
			previous.observe({ ...nativeStoppedSummary(), turnOwner: "agent", userTurnKind: null });
			await previous.enqueueProgrammatic(60_000, true, KEY, "native");
			previous.dispatcher.stop();
			await persistNativeQueryRecoveryTestEntry({
				nativeIndependentUserTurnBeforeSubmissionQueryRecovery:
					beforeSubmissionRetryAt === undefined
						? undefined
						: buildPersistedNativeQueryRecovery(beforeSubmissionRetryAt),
				nativeIndependentUserTurnPreflightQueryRecovery:
					preflightRetryAt === undefined ? undefined : buildPersistedNativeQueryRecovery(preflightRetryAt),
			});
			const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID);
			const original = snapshot.entriesByTaskId[TASK_ID][0];
			const subject = harness({ readNativeConversationTurns: readNative });
			subject.observe(nativeStoppedSummary());
			await subject.dispatcher.whenIdle();
			if (retryDelayMs > 0) {
				expect(subject.sends).toHaveLength(0);
				await vi.advanceTimersByTimeAsync(retryDelayMs - 1);
				await subject.dispatcher.whenIdle();
				expect(subject.sends).toHaveLength(0);
				expect(readNative).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
				await subject.dispatcher.whenIdle();
			}
			expect(subject.sends).toHaveLength(1);
			expect(subject.sends[0].request.idempotencyKey).toBe(KEY);
			expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
				deliveryState: "settled_delivered",
				expiresAt: original.expiresAt,
				dispatchIdempotencyKey: KEY,
			});
		},
	);

	it("两个持久退避时间不会续期，原 TTL 到达后未查询或投递即过期", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		vi.setSystemTime(NOW);
		const readNative = vi.fn(async () => [{ id: "implementation", status: "completed", items: [] }]);
		const previous = harness();
		previous.observe({ ...nativeStoppedSummary(), turnOwner: "agent", userTurnKind: null });
		await previous.enqueueProgrammatic(2_000, true, KEY, "native");
		previous.dispatcher.stop();
		await persistNativeQueryRecoveryTestEntry({
			nativeIndependentUserTurnBeforeSubmissionQueryRecovery: buildPersistedNativeQueryRecovery(NOW + 1_000),
			nativeIndependentUserTurnPreflightQueryRecovery: buildPersistedNativeQueryRecovery(NOW + 2_000),
		});
		const subject = harness({ readNativeConversationTurns: readNative });
		subject.observe(nativeStoppedSummary());
		await subject.dispatcher.whenIdle();
		await vi.advanceTimersByTimeAsync(2_026);
		await subject.dispatcher.whenIdle();
		expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
			deliveryState: "expired",
			expiresAt: NOW + 2_000,
		});
		expect(subject.sends).toHaveLength(0);
		expect(readNative).not.toHaveBeenCalled();
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("delivery_failed");
	});
});

it("查询等待被取消后不重试或写入终端", async () => {
	const subject = harness({
		readNativeConversationTurns: async () => {
			throw temporaryNativeQueryFailure();
		},
	});
	subject.observe(nativeStoppedSummary());
	await subject.enqueueProgrammatic(60_000, true, KEY, "native");
	const waiting = await readWorkspaceQueuedTaskDeliveryEntry();
	if (!waiting) throw new Error("缺少查询等待条目");
	await mutateWorkspaceQueuedTaskPromptDeliveries(WORKSPACE_ID, {
		kind: "cancel_queued_prompt_delivery",
		taskId: TASK_ID,
		queueEntryId: waiting.queueEntryId,
	});
	subject.advanceInjectedClockBy(10_000);
	await subject.dispatcher.runFallbackSweep();
	await subject.dispatcher.whenIdle();
	expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
		deliveryState: "cancelled",
		deliveryAttemptCount: 0,
	});
	expect(subject.sends).toHaveLength(0);
});

it.each(["代次", "原生身份"])("重启接管等待会话证据，%s 明确改变时保留失败且不认领", async (changedEvidence) => {
	const previous = harness({
		readNativeConversationTurns: async () => {
			throw temporaryNativeQueryFailure();
		},
		runtimeProcessInstanceCustody: {
			thisRuntimeProcessInstanceId: "previous-runtime",
			runtimeProcessStartedAtEpochMs: NOW - 1_000,
			readLiveRuntimeProcessInstanceIds: async () => new Set(["previous-runtime"]),
		},
	});
	previous.observe(nativeStoppedSummary());
	await previous.enqueueProgrammatic(60_000, true, KEY, "native");
	previous.dispatcher.stop();
	const readNative = vi.fn(async () => [{ id: "implementation", status: "completed", items: [] }]);
	const current = harness({
		readNativeConversationTurns: readNative,
		runtimeProcessInstanceCustody: {
			thisRuntimeProcessInstanceId: "current-runtime",
			runtimeProcessStartedAtEpochMs: NOW,
			readLiveRuntimeProcessInstanceIds: async () => new Set(["current-runtime"]),
		},
	});
	await current.dispatcher.buildProjectedEntriesByTaskId(WORKSPACE_ID);
	await current.dispatcher.runFallbackSweep();
	await current.dispatcher.whenIdle();
	expect(await readWorkspaceQueuedTaskDeliveryEntry()).toMatchObject({
		deliveryState: "queued",
		custodianRuntimeProcessInstanceId: "previous-runtime",
	});
	current.observe({
		...nativeStoppedSummary(),
		...(changedEvidence === "代次"
			? { runtimeSessionIncarnationId: "replacement-incarnation", agentNativeConversationSessionIdentity: null }
			: {
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: "replacement-native-session",
						observedAt: NOW,
						transcriptPath: "/isolated/replacement-transcript",
					},
				}),
	});
	await current.dispatcher.runFallbackSweep();
	await current.dispatcher.whenIdle();
	expect(await readLedgerRecord()).toMatchObject({
		terminal_delivery_failure_reason: "native_independent_user_turn_session_replaced",
	});
	expect(current.sends).toHaveLength(0);
	expect(readNative).not.toHaveBeenCalled();
});

it("原生查询期间取消后不认领，不消耗投递次数", async () => {
	let release!: () => void;
	let started!: () => void;
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	const begun = new Promise<void>((resolve) => {
		started = resolve;
	});
	const harness = createHarness({
		readNativeConversationTurns: async () => {
			started();
			await waiting;
			return [{ id: "predecessor", status: "completed", items: [] }];
		},
	});
	harness.observe(
		stoppedSummary(1, {
			agentId: "codex",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: "native",
				observedAt: NOW,
				transcriptPath: "/isolated/transcript",
			},
		}),
	);
	await harness.enqueueProgrammatic(60_000, false, KEY, "native");
	await begun;
	const entry = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0];
	if (!entry) throw new Error("缺少隔离测试条目");
	await mutateWorkspaceQueuedTaskPromptDeliveries(WORKSPACE_ID, {
		kind: "cancel_queued_prompt_delivery",
		taskId: TASK_ID,
		queueEntryId: entry.queueEntryId,
	});
	release();
	await harness.dispatcher.whenIdle();
	expect(harness.sends).toHaveLength(0);
	expect(
		(await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0],
	).toMatchObject({ deliveryState: "cancelled", deliveryAttemptCount: 0 });
	harness.dispatcher.stop();
});

it("锁外普通队首被取消后，不会以旧核验认领后继的严格原生消息", async () => {
	const readNative = vi.fn(async () => [{ id: "implementation", status: "inProgress", items: [] }]);
	const harness = createHarness({ readNativeConversationTurns: readNative });
	const nativeIdentity = {
		sourceAgentId: "codex",
		nativeSessionId: "native",
		observedAt: NOW,
		transcriptPath: "/isolated/transcript",
	};
	harness.observe({
		...generatingSummary(1),
		agentId: "codex",
		agentNativeConversationSessionIdentity: nativeIdentity,
	});
	await harness.enqueueHuman("ordinary-head", "普通队首");
	await harness.enqueueProgrammatic(60_000, true, KEY, "native");
	await mutateWorkspaceQueuedTaskPromptDeliveries(WORKSPACE_ID, {
		kind: "cancel_queued_prompt_delivery",
		taskId: TASK_ID,
		queueEntryId: "ordinary-head",
	});
	harness.observe(stoppedSummary(1, { agentId: "codex", agentNativeConversationSessionIdentity: nativeIdentity }));
	await harness.dispatcher.whenIdle();
	expect(harness.sends).toHaveLength(0);
	expect(readNative).toHaveBeenCalled();
	const strict = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.find(
		(entry) => entry.requiredNativeIndependentUserTurnSessionId,
	);
	expect(strict).toMatchObject({ deliveryState: "queued", deliveryAttemptCount: 0 });
	harness.dispatcher.stop();
});

it("pending严格消息遇同native会话新incarnation时失败，保留首次绑定不重排", async () => {
	const harness = createHarness();
	const nativeIdentity = {
		sourceAgentId: "codex",
		nativeSessionId: "native",
		observedAt: NOW,
		transcriptPath: "/isolated/transcript",
	};
	harness.observe({
		...generatingSummary(1),
		agentId: "codex",
		agentNativeConversationSessionIdentity: nativeIdentity,
	});
	await harness.enqueueProgrammatic(60_000, true, KEY, "native");
	harness.observe(
		stoppedSummary(1, {
			agentId: "codex",
			runtimeSessionIncarnationId: "replacement-incarnation",
			agentNativeConversationSessionIdentity: nativeIdentity,
		}),
	);
	await harness.dispatcher.whenIdle();
	expect(harness.sends).toHaveLength(0);
	expect(await readLedgerRecord()).toMatchObject({
		terminal_delivery_status: "delivery_failed",
		terminal_delivery_failure_reason: "native_independent_user_turn_session_replaced",
		required_native_independent_user_turn_session_incarnation_id: "incarnation-1",
	});
	await harness.enqueueProgrammatic(60_000, true, KEY, "native");
	expect((await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]).toHaveLength(1);
	expect(harness.sends).toHaveLength(0);
	harness.dispatcher.stop();
});

it("没有summary新边沿也轮询原生完成；停止后清理轮询", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
	let completed = false;
	const readNative = vi.fn(async () => [
		{ id: "implementation", status: completed ? "completed" : "inProgress", items: [] },
	]);
	const harness = createHarness({ readNativeConversationTurns: readNative });
	harness.observe(
		stoppedSummary(1, {
			agentId: "codex",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: "native",
				observedAt: NOW,
				transcriptPath: "/isolated/transcript",
			},
		}),
	);
	await harness.enqueueProgrammatic(60_000, true, KEY, "native");
	expect(harness.sends).toHaveLength(0);
	completed = true;
	await harness.advanceInjectedClockAndFakeTimersTogetherBy(550);
	await harness.dispatcher.whenIdle();
	expect(harness.sends).toHaveLength(1);
	harness.dispatcher.stop();
	const calls = readNative.mock.calls.length;
	await harness.advanceInjectedClockAndFakeTimersTogetherBy(1000);
	expect(readNative).toHaveBeenCalledTimes(calls);
});

it("文件尾换行与首尾空白的投递，用实际发送正文识别已摄入消息", async () => {
	let turns: CodexNativeConversationTurn[] = [{ id: "implementation", status: "completed", items: [] }];
	const harness = createHarness({
		sendBehavior: acceptedPendingPtyConfirmation,
		readNativeConversationTurns: async () => turns,
	});
	harness.observe(
		stoppedSummary(1, {
			agentId: "codex",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: "native",
				observedAt: NOW,
				transcriptPath: "/isolated/transcript",
			},
		}),
	);
	await harness.enqueueProgrammatic(60_000, false, KEY, "native", "  \n边界正文\n  ");
	await vi.waitFor(() => expect(harness.sends).toHaveLength(1));
	const sent = harness.sends[0];
	// 日志按未裁剪的输入计算摘要，校验与实际发送必须逐字一致。
	expect(sent.request.text).toBe("  \n边界正文\n  ");
	turns = [
		...turns,
		{
			id: "boundary",
			status: "inProgress",
			items: [
				{ id: "native-message", type: "userMessage", content: [{ type: "input_text", text: sent.request.text }] },
			],
		},
	];
	await expect(sent.validateBeforeTerminalWrite?.()).rejects.toMatchObject({
		message: "本条消息已进入后继原生回合，停止补发回车。",
	});
	sent.settlePtyDelivery({ status: "delivered_and_submit_confirmed", reason: null });
	await harness.dispatcher.whenIdle();
	harness.dispatcher.stop();
});

// 被看板空闲回收的会话收到空闲投递的程序化消息：唤醒并投递（2026-12-01 e4ed7：M2 发来的两条交接消息
// 一直卡在「等待投递」，因为会话被回收后门控 4 只等不唤醒）。
describe("被看板空闲回收的会话：程序化队首唤醒后投递", () => {
	function cleanlyReclaimedSummary(): RuntimeTaskSessionSummary {
		return stoppedSummary(1, {
			pid: null,
			liveness: "exited",
			agentSessionRuntimeReclamationOutcome: {
				runtimeSessionIncarnationId: "incarnation-1",
				sessionTransport: "pty_terminal",
				reclamationTrigger: "response_generation_grace_period_expired",
				attemptedAt: NOW - 60_000,
				completedAt: NOW - 59_000,
				rootProcessExitConfirmed: true,
				descendantProcessesExitConfirmed: true,
				survivingDescendantPids: [],
				usedForcefulEscalation: false,
				releasedResources: ["pty"],
				failureReason: null,
				nextRetryAt: null,
			},
		});
	}

	// 回收唤醒走带恢复效果的续跑：新活体开局 review，恢复守卫停在 restored_…_waiting。
	function restoredAfterWakeSummary(): RuntimeTaskSessionSummary {
		return stoppedSummary(1, {
			runtimeSessionIncarnationId: "incarnation-2",
			restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
		});
	}

	async function readWakeAttempts() {
		return (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0]
			?.reclaimedAgentSessionWakeAttempts;
	}

	it("监控摘要入队后被回收：不唤醒，记未投递，后续普通消息仍可唤醒", async () => {
		const wake = vi.fn(async () => ({ outcome: "woken" as const }));
		const subject = harness({ wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: wake });
		subject.observe(generatingSummary(1));
		await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "工作监控", "dispatched_work_monitor");
		expect(await readStates()).toEqual(["queued"]);
		subject.observe(cleanlyReclaimedSummary());
		await subject.dispatcher.whenIdle();
		expect(wake).not.toHaveBeenCalled();
		expect(subject.sends).toHaveLength(0);
		expect(await readLedgerRecord()).toMatchObject({
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "session_ended_before_delivery",
		});
		await subject.enqueueProgrammatic(60_000, true, "ordinary");
		expect(wake).toHaveBeenCalledOnce();
	});

	it("模态待答回收没有新的交棒，监控队首也要立即让位", async () => {
		const subject = harness();
		const question = stoppedSummary(1, { userTurnKind: "question" });
		subject.observe(question);
		await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "工作监控", "dispatched_work_monitor");
		subject.observe(question);
		await subject.dispatcher.whenIdle();
		expect(await readStates()).toEqual(["queued"]);
		subject.observe({ ...cleanlyReclaimedSummary(), userTurnKind: "question" });
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(0);
		expect((await readLedgerRecord())?.terminal_delivery_failure_reason).toBe("session_ended_before_delivery");
	});

	it("认领监控摘要后发前复核发现回收，立即退场", async () => {
		const subject = harness({
			onProjectedQueueChanged: (_workspaceId, projected) => {
				if (projected[TASK_ID]?.[0]?.deliveryState === "claimed_for_dispatch")
					subject.observe(cleanlyReclaimedSummary());
			},
		});
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "工作监控", "dispatched_work_monitor");
		expect(subject.sends).toHaveLength(0);
		expect((await readLedgerRecord())?.terminal_delivery_failure_reason).toBe("session_ended_before_delivery");
	});

	it.each(["pty", "acp"] as const)("%s 接手监控摘要后，实际写入前退出也按离线退回", async (transport) => {
		const subject = harness({
			unifiedTaskChatTransport: transport,
			onProjectedQueueChanged: (_workspaceId, projected) => {
				if (projected[TASK_ID]?.[0]?.deliveryState === "handed_to_transport")
					subject.observe(cleanlyReclaimedSummary());
			},
		});
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "工作监控", "dispatched_work_monitor");
		expect((await readLedgerRecord())?.terminal_delivery_failure_reason).toBe("session_ended_before_delivery");
	});

	it("创建会话活着时，监控摘要照常等到空闲投递", async () => {
		const subject = harness();
		subject.observe(generatingSummary(1));
		await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "工作监控", "dispatched_work_monitor");
		expect(subject.sends).toHaveLength(0);
		subject.observe(stoppedSummary(1));
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(1);
		expect((await readLedgerRecord())?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");
	});

	it.each(["pty", "acp"] as const)(
		"%s 驾驶舱回复在实际写入前复查，提问会话变更则取消并保留记录",
		async (transport) => {
			const checks: boolean[] = [];
			const subject = harness({
				unifiedTaskChatTransport: transport,
				checkQuestionReply: async (workspace, session, task, key, final) => {
					if (workspace !== WORKSPACE_ID || task !== TASK_ID || session !== TASK_ID || key !== KEY) return false;
					checks.push(final);
					return !final;
				},
			});
			subject.observe(stoppedSummary(1));
			await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "印刷问题回复", "question-reply");
			expect(checks).toContain(false);
			expect(checks).toContain(true);
			expect(await readLedgerRecord(KEY)).toMatchObject({
				terminal_delivery_status: "delivery_failed",
				terminal_delivery_failure_reason: "cancelled_before_delivery",
				terminal_delivery_failure_detail: "原提问会话无法核实。",
			});
		},
	);
	it("提问归属短暂不可读时保留队首，恢复后只投一次", async () => {
		let readable = false;
		const subject = harness({
			checkQuestionReply: async () => {
				if (!readable) throw new Error("read unavailable");
				return true;
			},
		});
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "问题标注", "question-reply");
		expect(subject.sends).toHaveLength(0);
		expect(await readStates()).toEqual(["queued"]);
		readable = true;
		subject.dispatcher.requestDispatchAttempt(WORKSPACE_ID, TASK_ID);
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(1);
		expect((await readLedgerRecord(KEY))?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");
	});
	it("监控摘要排队等待期间退订：写前立即取消不落终端，后续普通消息照常投递", async () => {
		let authorized = true;
		const subject = harness({
			isMonitoringDeliveryAuthorized: () => authorized,
		});
		subject.observe(generatingSummary(1));
		await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "工作监控", "dispatched_work_monitor");
		await subject.enqueueProgrammatic(60_000, true, "ordinary-after-unsub", undefined, "普通跨任务消息");
		expect(await readStates()).toEqual(["queued", "queued"]);
		// 退订发生在代理仍忙时：主动清扫会在写入前取消监控条目，不阻塞后续普通消息。
		authorized = false;
		subject.dispatcher.requestDispatchAttempt(WORKSPACE_ID, TASK_ID);
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(0);
		expect(await readLedgerRecord(KEY)).toMatchObject({
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "cancelled_before_delivery",
		});
		subject.observe(stoppedSummary(1));
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(1);
		expect(subject.sends[0]?.request.idempotencyKey).toBe("ordinary-after-unsub");
		expect((await readLedgerRecord("ordinary-after-unsub"))?.terminal_delivery_status).toBe(
			"delivered_and_submit_confirmed",
		);
	});

	it.each(["pty", "acp"] as const)("%s 接手监控摘要后，实际写入前退订也会取消且不写入", async (transport) => {
		let authorized = true;
		const subject = harness({
			unifiedTaskChatTransport: transport,
			isMonitoringDeliveryAuthorized: () => authorized,
			onProjectedQueueChanged: (_workspaceId, projected) => {
				if (projected[TASK_ID]?.[0]?.deliveryState === "handed_to_transport") {
					authorized = false;
				}
			},
		});
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "工作监控", "dispatched_work_monitor");
		expect(await readLedgerRecord(KEY)).toMatchObject({
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "cancelled_before_delivery",
			terminal_delivery_failure_detail: "工作监控监督订阅已取消或资格失效，未投递该摘要。",
		});
	});

	it("监控摘要写前核对暂时不可读（indeterminate）时只暂缓不误取消，恢复可读后照常投递（RVF F11）", async () => {
		let verdict: "authorized" | "unauthorized" | "deferred" | "indeterminate" = "indeterminate";
		const subject = harness({
			isMonitoringDeliveryAuthorized: () => verdict,
		});
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic(60_000, true, KEY, undefined, "工作监控", "dispatched_work_monitor");
		expect(subject.sends).toHaveLength(0);
		expect(await readStates()).toEqual(["queued"]);
		verdict = "authorized";
		subject.dispatcher.requestDispatchAttempt(WORKSPACE_ID, TASK_ID);
		await subject.dispatcher.whenIdle();
		expect(subject.sends).toHaveLength(1);
		expect((await readLedgerRecord(KEY))?.terminal_delivery_status).toBe("delivered_and_submit_confirmed");
	});

	it.each(["pty", "acp"] as const)(
		"%s 接手监控摘要后，实际写入前遇 indeterminate 或 deferred（搁置/Stop）均按 session_ended_before_delivery 退回而不误判为人工取消（FR1 & FR2）",
		async (transport) => {
			for (const transition of ["indeterminate", "deferred"] as const) {
				let verdict: "authorized" | "unauthorized" | "deferred" | "indeterminate" = "authorized";
				const key = `${KEY}-${transport}-${transition}`;
				const subject = harness({
					unifiedTaskChatTransport: transport,
					isMonitoringDeliveryAuthorized: () => verdict,
					onProjectedQueueChanged: (_workspaceId, projected) => {
						if (projected[TASK_ID]?.some((e) => e.deliveryState === "handed_to_transport")) {
							verdict = transition;
						}
					},
				});
				subject.observe(stoppedSummary(1));
				await subject.enqueueProgrammatic(60_000, true, key, undefined, "工作监控", "dispatched_work_monitor");
				expect(await readLedgerRecord(key)).toMatchObject({
					terminal_delivery_status: "delivery_failed",
					terminal_delivery_failure_reason: "session_ended_before_delivery",
					submission_may_have_started: false,
				});
			}
		},
	);

	it("PTY 异步回执明确未写入时保留证据", async () => {
		const subject = harness({ sendBehavior: acceptedPendingPtyConfirmation });
		subject.observe(stoppedSummary(1));
		await subject.enqueueProgrammatic(60_000, false);
		await vi.waitFor(() => expect(subject.sends).toHaveLength(1));
		subject.sends[0].settlePtyDelivery({
			status: "delivery_failed",
			reason: "session_ended_before_delivery",
			submissionMayHaveStarted: false,
		});
		await subject.dispatcher.whenIdle();
		expect((await readLedgerRecord())?.submission_may_have_started).toBe(false);
	});

	it("无代次且并非认领导入的已退出会话不进入首启唤醒", async () => {
		const previous = harness({ runtimeProcessInstanceCustody: restartCustody("previous") });
		previous.observe(generatingSummary(1));
		await previous.enqueueProgrammatic();
		previous.dispatcher.stop();
		const wake = vi.fn(async () => ({ outcome: "woken" as const }));
		const current = harness({
			runtimeProcessInstanceCustody: restartCustody("current"),
			wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: wake,
			isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch: async () => false,
		});
		current.observe({ ...nativeStoppedSummary(), liveness: "exited", pid: null, runtimeSessionIncarnationId: null });
		await current.dispatcher.runFallbackSweep();
		await current.dispatcher.whenIdle();
		expect(wake).not.toHaveBeenCalled();
		expect((await readLedgerRecord())?.terminal_delivery_failure_detail).toContain("已结束");
	});

	it("唤醒成功早于摘要更新时保留等待，接回同一原生会话后再发", async () => {
		const original = nativeStoppedSummary();
		const previous = harness({ runtimeProcessInstanceCustody: restartCustody("previous") });
		previous.observe({
			...generatingSummary(1),
			agentId: original.agentId,
			agentNativeConversationSessionIdentity: original.agentNativeConversationSessionIdentity,
		});
		await previous.enqueueProgrammatic();
		previous.dispatcher.stop();
		const current = harness({
			runtimeProcessInstanceCustody: restartCustody("current"),
			wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: async () => ({ outcome: "woken" }),
		});
		current.observe({
			...cleanlyReclaimedSummary(),
			agentId: original.agentId,
			agentNativeConversationSessionIdentity: original.agentNativeConversationSessionIdentity,
		});
		await current.dispatcher.runFallbackSweep();
		await current.dispatcher.whenIdle();
		expect(await readStates()).toEqual(["queued"]);
		current.observe({ ...original, runtimeSessionIncarnationId: "woken" });
		await current.dispatcher.whenIdle();
		expect(current.sends).toHaveLength(1);
	});

	it("重启时会话已被干净回收，同代队列只唤醒一次并逐轮各发一次", async () => {
		const previous = harness({ runtimeProcessInstanceCustody: restartCustody("previous") });
		previous.observe(generatingSummary(1));
		await previous.enqueueProgrammatic();
		await previous.enqueueProgrammatic(60_000, true, "second");
		previous.dispatcher.stop();
		const wake = vi.fn(async () => {
			current.observe(restoredAfterWakeSummary());
			return { outcome: "woken" as const };
		});
		const current = harness({
			runtimeProcessInstanceCustody: restartCustody("current"),
			wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: wake,
		});
		current.observe(cleanlyReclaimedSummary());
		await current.dispatcher.runFallbackSweep();
		await current.dispatcher.whenIdle();
		expect(wake).toHaveBeenCalledOnce();
		expect(current.sends).toHaveLength(1);
		current.observe(stoppedSummary(2, { runtimeSessionIncarnationId: "incarnation-2" }));
		await current.dispatcher.whenIdle();
		expect(current.sends.map(({ request }) => request.idempotencyKey)).toEqual([KEY, "second"]);
	});

	it("唤醒一次，新活体恢复后不等真人开口即投递，用的是调用方的 key", async () => {
		let subject: ReturnType<typeof harness> | null = null;
		const wake = vi.fn(async () => {
			subject?.observe(restoredAfterWakeSummary());
			return { outcome: "woken" as const };
		});
		subject = harness({ wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: wake });
		subject.observe(cleanlyReclaimedSummary());

		await subject.enqueueProgrammatic();
		await subject.dispatcher.whenIdle();

		expect(wake).toHaveBeenCalledOnce();
		expect(wake).toHaveBeenCalledWith({ workspaceId: WORKSPACE_ID, workspacePath: "/repo" }, TASK_ID);
		expect(subject.sends).toHaveLength(1);
		expect(subject.sends[0]?.request).toMatchObject({ taskId: TASK_ID, idempotencyKey: KEY });
		expect(await readWakeAttempts()).toEqual([
			expect.objectContaining({ reclaimedRuntimeSessionIncarnationId: "incarnation-1", outcome: "woken" }),
		]);
	});

	it("唤醒被拒（例如显式 Stop、Done）时不投递，同一个被回收的活体不再重试", async () => {
		const wake = vi.fn(async () => ({ outcome: "ineligible" as const, reason: "explicitly_stopped" as const }));
		const subject = harness({ wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: wake });
		subject.observe(cleanlyReclaimedSummary());

		await subject.enqueueProgrammatic();
		// 后续的重复触发（同一份 summary 再次广播、兜底巡检）不得再唤醒同一个活体。
		subject.observe({ ...cleanlyReclaimedSummary(), updatedAt: NOW + 50 });
		await subject.dispatcher.runFallbackSweep();
		await subject.dispatcher.whenIdle();

		expect(wake).toHaveBeenCalledOnce();
		expect(subject.sends).toHaveLength(0);
		expect(await readStates()).toEqual(["queued"]);
		expect(await readWakeAttempts()).toEqual([
			expect.objectContaining({ reclaimedRuntimeSessionIncarnationId: "incarnation-1", outcome: "ineligible" }),
		]);
	});

	it("崩溃退出（没有本代回收记录）不唤醒", async () => {
		const wake = vi.fn(async () => ({ outcome: "woken" as const }));
		const subject = harness({ wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: wake });
		subject.observe({ ...cleanlyReclaimedSummary(), agentSessionRuntimeReclamationOutcome: null, exitCode: 1 });

		await subject.enqueueProgrammatic();

		expect(wake).not.toHaveBeenCalled();
		expect(subject.sends).toHaveLength(0);
		expect(await readStates()).toEqual(["queued"]);
	});

	// 2026-12-01 RVF：dispatcher 在锁外选出候选，持锁登记时条目可能已过期，或被人排的条目插到前面。
	it("持锁登记唤醒时复核：已过期或已不是队首的条目不登记、不唤醒", async () => {
		const subject = harness();
		subject.observe(cleanlyReclaimedSummary());
		await subject.enqueueProgrammatic(60_000, false);
		const programmatic = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[
			TASK_ID
		]?.[0];
		if (!programmatic) throw new Error("缺少程序化条目");
		const attempt = {
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
			queueEntryId: programmatic.queueEntryId,
			reclaimedRuntimeSessionIncarnationId: "incarnation-1",
		};
		expect(
			(
				await recordQueuedProgrammaticDeliveryReclaimedAgentSessionWakeAttempt({
					...attempt,
					nowEpochMs: programmatic.expiresAt + 1,
				})
			).recorded,
		).toBe(false);
		// 人排的条目插到队首（重排后程序化条目落到第二位）。
		await mutateWorkspaceQueuedTaskPromptDeliveries(WORKSPACE_ID, {
			kind: "enqueue_prompt_for_delivery_after_current_turn",
			taskId: TASK_ID,
			queueEntryId: "human-jumped-ahead",
			text: "人插到前面",
		});
		await updateWorkspaceQueuedTaskPromptDeliveriesUnderLock(
			WORKSPACE_ID,
			(current) => ({
				next: {
					entriesByTaskId: {
						[TASK_ID]: [...(current.entriesByTaskId[TASK_ID] ?? [])].reverse(),
					},
				},
				result: null,
			}),
			Date.now(),
			"isolated-human-entry-moved-ahead",
		);
		expect((await recordQueuedProgrammaticDeliveryReclaimedAgentSessionWakeAttempt(attempt)).recorded).toBe(false);
		expect(
			(await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.find(
				(entry) => entry.queueEntryId === programmatic.queueEntryId,
			)?.reclaimedAgentSessionWakeAttempts,
		).toBeUndefined();
	});

	it("侧会话回报在回报资格不成立时不唤醒", async () => {
		const wake = vi.fn(async () => ({ outcome: "woken" as const }));
		const subject = harness({ wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: wake });
		subject.observe({ ...generatingSummary(1) });
		await subject.enqueueProgrammatic(10 * 60 * 1000, false);
		const { snapshot } = await updateWorkspaceQueuedTaskPromptDeliveriesUnderLock(
			WORKSPACE_ID,
			(current) => ({
				next: {
					entriesByTaskId: {
						[TASK_ID]: (current.entriesByTaskId[TASK_ID] ?? []).map((entry) => ({
							...entry,
							taskConversationSessionReportOrigin: {
								workspaceTaskId: TASK_ID,
								taskIncarnationCreatedAt: 1,
								sourceTaskConversationSessionId: "peer",
								targetTaskConversationSessionId: TASK_ID,
							},
						})),
					},
				},
				result: null,
			}),
			Date.now(),
			"isolated-report-origin-fixture",
		);
		await subject.dispatcher.notifyQueueMutated(WORKSPACE_ID, TASK_ID, snapshot);
		// 依赖里没有回报资格判定 → 一律视为不合格（任务换代、回报被撤销等）。
		subject.observe(cleanlyReclaimedSummary());
		await subject.dispatcher.runFallbackSweep();
		await subject.dispatcher.whenIdle();

		expect(wake).not.toHaveBeenCalled();
		expect(subject.sends).toHaveLength(0);
	});

	it("人排的条目在队首时不唤醒，后面的程序化条目照旧等待（FIFO 不变）", async () => {
		const wake = vi.fn(async () => ({ outcome: "woken" as const }));
		const subject = harness({ wakeInactivityReclaimedTaskSessionForQueuedProgrammaticDelivery: wake });
		subject.observe(cleanlyReclaimedSummary());

		await subject.enqueueHuman("human-first", "人先排的一句");
		await subject.enqueueProgrammatic();

		expect(wake).not.toHaveBeenCalled();
		expect(subject.sends).toHaveLength(0);
	});
});
