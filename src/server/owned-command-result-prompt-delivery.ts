import { stat } from "node:fs/promises";
import {
	parseTranscriptJsonRecord,
	readBoundedJsonLines,
} from "../agent-session-history/bounded-agent-transcript-reader";
import { parseNativeAgentConversationTranscriptActivity } from "../agent-session-history/native-agent-conversation-transcript-activity";
import type {
	InjectionLedgerTerminalDeliveryReceipt,
	QueuedTaskPromptDeliveryEntry,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { injectionLedgerTerminalDeliveryReceiptSchema } from "../core/api-contract";
import {
	getMatchingCodexNativePromptHistoricalAcceptance,
	getOwnedCommandResultReadinessTimeout,
	isOwnedCommandResultDefinitelyUnsubmittedAcrossTransports,
	isOwnedCommandResultInjectionBoundToExecution,
} from "../core/codex-native-prompt-delivery-journal";
import { selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance } from "../core/late-native-acceptance-of-unconfirmed-managed-prompt-delivery";
import type { TaskChatDeliveryWriteValidator } from "../core/task-chat-delivery-write-validation";
import type { TaskCommandExecutionRecord } from "../core/task-command-execution-contract";
import {
	createPendingTaskMessageInjectionRecord,
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	isTaskMessageInjectionRecordLateConfirmable,
	readTaskMessageInjectionLedger,
	recordTaskMessageLateConfirmedTerminalDeliveryOutcome,
	type TaskMessageInjectionRecord,
	withTaskMessageInjectionLedgerLock,
} from "../core/task-message-injection-ledger";
import {
	beginManagedTaskPromptDelivery,
	MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS,
	settleManagedTaskPromptDelivery,
} from "../state/managed-task-prompt-delivery-coordinator";
import { createParsedPersistedJsonFileReadCache } from "../state/parsed-persisted-json-file-read-cache";
import { findQueuedTaskPromptDeliveryHistoryRecord } from "../state/queued-task-prompt-delivery-history-archive";
import {
	getWorkspaceQueuedTaskPromptDeliveriesPath,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../state/queued-task-prompt-delivery-store";
import { getWorkspaceDirectoryPath } from "../state/workspace-state";
import type { TaskCommandExecutionDependencies } from "../task-command-execution/task-command-execution-service";
import type { RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import type { createRuntimeApi } from "../trpc/runtime-api";
import {
	type SendTaskChatMessageAcrossSessionTransportsDependencies,
	sendTaskChatMessageAcrossSessionTransports,
} from "../trpc/task-chat-message-send-across-session-transports";
import { reconcileWorkspaceCodexNativePromptDeliveryAcceptances } from "./codex-native-prompt-delivery-acceptance-reconciliation";
import { canAttributeLateClaudeInput } from "./late-native-acceptance-confirmation-of-unconfirmed-managed-prompt-deliveries";

export async function resumeOwnedCommandResultSession(
	api: Pick<
		ReturnType<typeof createRuntimeApi>,
		"buildTaskConversationSessionDurableResumeRequest" | "startTaskSession"
	>,
	scope: RuntimeTrpcWorkspaceScope,
	record: Pick<
		TaskCommandExecutionRecord,
		"taskId" | "originatingConversationSessionId" | "originatingNativeSessionId"
	>,
	summary: RuntimeTaskSessionSummary | null,
	validate: TaskChatDeliveryWriteValidator,
) {
	const identity = summary?.agentNativeConversationSessionIdentity;
	if (
		!summary ||
		summary.taskId !== record.originatingConversationSessionId ||
		!identity ||
		identity.nativeSessionId !== record.originatingNativeSessionId
	)
		throw new Error("原主会话缺少匹配的原生身份");
	const request = await api.buildTaskConversationSessionDurableResumeRequest(scope, summary);
	if (
		!request?.priorAgentConversationResumption ||
		request.workspaceTaskId !== record.taskId ||
		request.agentId !== identity.sourceAgentId
	)
		throw new Error("原主会话的恢复配置与原生身份不符");
	const reason = "task_owned_command_result_delivery_wake";
	const restored = await api.startTaskSession(
		scope,
		{ ...request, priorAgentConversationResumption: { resumptionCause: reason } },
		() => validate(),
		undefined,
		{ kind: "existing_session_resume", reason },
	);
	const active = restored.summary;
	if (
		!restored.ok ||
		!active ||
		active.taskId !== record.originatingConversationSessionId ||
		active.agentId !== request.agentId ||
		active.agentNativeConversationSessionIdentity?.sourceAgentId !== request.agentId ||
		active.agentNativeConversationSessionIdentity?.nativeSessionId !== record.originatingNativeSessionId
	)
		throw new Error("原主会话尚未通过持久恢复入口恢复到同一原生身份");
	return active;
}

// 只读恢复指纹共用解析结果；实际对账及投递仍从原件读取。
const queueObservations =
	createParsedPersistedJsonFileReadCache<Awaited<ReturnType<typeof readWorkspaceQueuedTaskPromptDeliverySnapshot>>>();
const ledgerObservations = createParsedPersistedJsonFileReadCache<TaskMessageInjectionRecord[]>();

export async function observeOwnedCommandResultSubmission(record: TaskCommandExecutionRecord, resultId: string) {
	const queue = await queueObservations.read(getWorkspaceQueuedTaskPromptDeliveriesPath(record.workspaceId), () =>
		readWorkspaceQueuedTaskPromptDeliverySnapshot(record.workspaceId),
	);
	const ledgerPath = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(record.workspaceId));
	const ledger = await ledgerObservations.read(ledgerPath, () => readTaskMessageInjectionLedger(ledgerPath));
	return {
		managed: queue.entriesByTaskId[record.originatingConversationSessionId]?.find(
			(entry) => entry.queueEntryId === resultId,
		),
		entry: findTaskMessageInjectionRecord(ledger, record.taskId, resultId),
	};
}

export async function deliverOwnedCommandResultToActiveSession(input: {
	record: TaskCommandExecutionRecord;
	scope: RuntimeTrpcWorkspaceScope;
	summary: RuntimeTaskSessionSummary | null;
	transport: Pick<
		SendTaskChatMessageAcrossSessionTransportsDependencies,
		"getScopedTerminalManager" | "getScopedAcpTaskSessionService" | "loadScopedRuntimeConfig"
	>;
	validateBeforeTerminalWrite: TaskChatDeliveryWriteValidator;
	settled: Parameters<TaskCommandExecutionDependencies["deliver"]>[2];
	warn: (message: string) => void;
}) {
	const { record, scope, summary, transport, validateBeforeTerminalWrite, settled, warn } = input;
	const result = record.resultDelivery;
	if (!result) throw new Error("所属执行缺少冻结结果");
	const ledgerPath = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(record.workspaceId));
	const ownedCommandResultReadinessTimeoutReceipt = await withTaskMessageInjectionLedgerLock(
		ledgerPath,
		async (records) => {
			const existing = findTaskMessageInjectionRecord(records, record.taskId, result.resultId);
			if (existing && !isOwnedCommandResultInjectionBoundToExecution(existing, record))
				throw new Error("所属结果的原生发送意图与冻结身份不符");
			const recordedReceipt = injectionLedgerTerminalDeliveryReceiptSchema.safeParse(result.nativeReceipt);
			const readinessTimeout =
				getOwnedCommandResultReadinessTimeout(existing)?.receipt ??
				(recordedReceipt.success &&
				recordedReceipt.data.status === "delivery_failed" &&
				recordedReceipt.data.reason === "terminal_prompt_readiness_timeout"
					? recordedReceipt.data
					: undefined);
			if (
				summary?.agentId === "codex" &&
				(readinessTimeout ||
					result.nativeReceipt?.reason === "terminal_prompt_readiness_timeout" ||
					result.readinessTimeoutRecoveryAttemptedEvidenceSha256s) &&
				(!readinessTimeout || !existing || !isOwnedCommandResultDefinitelyUnsubmittedAcrossTransports(existing))
			)
				throw new Error("所属结果的就绪超时缺少原生未写入证据，只允许补查接受回执");
			return {
				records: existing
					? undefined
					: [
							...records,
							createPendingTaskMessageInjectionRecord({
								taskId: record.taskId,
								attemptId: record.originatingConversationSessionId,
								source: "owned_command_execution_result",
								idempotencyKey: result.resultId,
								promptSha256: result.textSha256,
								nowIso: new Date().toISOString(),
							}),
						],
				result: readinessTimeout,
			};
		},
	);
	const managed = await beginManagedTaskPromptDelivery({
		workspaceId: record.workspaceId,
		taskId: record.originatingConversationSessionId,
		workspaceTaskId: record.taskId,
		text: result.text,
		deliveryRequestId: result.resultId,
		idempotencyKey: result.resultId,
		injectionLedgerTaskId: record.taskId,
		origin: { messageType: "programmatic_injection", sourceLabel: record.specification.label },
		summary,
	});
	const managedMetadata = managed.entry.managedDelivery;
	if (
		managed.entry.workspaceTaskId !== record.taskId ||
		managedMetadata?.injectionLedgerReference?.taskId !== record.taskId ||
		managedMetadata.injectionLedgerReference.idempotencyKey !== result.resultId ||
		managedMetadata.targetNativeSessionId !== record.originatingNativeSessionId ||
		managed.entry.deliveryState === "cancelled"
	)
		throw new Error("Queue 中所属结果的身份或投递资格已变化");
	const settleOwnedTransportReceipt = async (receipt: InjectionLedgerTerminalDeliveryReceipt) => {
		if (!(await settled(receipt))) return;
		await settleManagedTaskPromptDelivery({
			workspaceId: record.workspaceId,
			taskId: record.originatingConversationSessionId,
			deliveryId: managed.handle.deliveryId,
			receipt,
			ownedCommandResultReadinessTimeoutReceipt,
			expectedRegisteredEntry: managed.entry,
		});
	};
	const response = await sendTaskChatMessageAcrossSessionTransports(
		{
			...transport,
			programmaticInjectionLedgerTaskId: record.taskId,
			validateBeforeTerminalWrite,
			preserveExistingComposerDraft: true,
			owningCommandExecutionId: record.executionId,
			programmaticSubmissionAttemptId: result.attemptId ?? undefined,
			onProgrammaticTerminalDeliverySettled: (receipt) => {
				void settleOwnedTransportReceipt(receipt).catch((error: unknown) =>
					warn(`所属执行投递回执待补核 executionId=${record.executionId} reason=${String(error)}`),
				);
			},
		},
		scope,
		{
			taskId: record.originatingConversationSessionId,
			text: result.text,
			source: "owned_command_execution_result",
			idempotencyKey: result.resultId,
			deliveryRequestId: result.resultId,
			promptSha256: result.textSha256,
		},
	);
	if (response.terminalDelivery && response.terminalDelivery.status !== "accepted_pending_submit_confirmation")
		await settleOwnedTransportReceipt(response.terminalDelivery);
	return response;
}

export async function readOwnedCommandResultReadinessTimeoutObservedAtEpochMs(
	record: TaskCommandExecutionRecord,
): Promise<number | null> {
	if (!record.resultDelivery) return null;
	const ledgerPath = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(record.workspaceId));
	const entry = findTaskMessageInjectionRecord(
		await ledgerObservations.read(ledgerPath, () => readTaskMessageInjectionLedger(ledgerPath)),
		record.taskId,
		record.resultDelivery.resultId,
	);
	if (
		!isOwnedCommandResultInjectionBoundToExecution(entry, record) ||
		!isOwnedCommandResultDefinitelyUnsubmittedAcrossTransports(entry)
	)
		return null;
	const timeout = getOwnedCommandResultReadinessTimeout(entry);
	return timeout ? Date.parse(timeout.observedAtIso) : null;
}

// 旧的已确认输入可能早于观察器基线，也可能已离开尾窗。仅在所属执行的有界恢复轮次读取，
// 严格限制原生会话、投递代际和实际接受时间。截断或同文歧义时不以“最后一次”猜测。
// 不调用实时输入漏斗，绝不触发新回合、交接或其它执行的等待解除。
export async function readOwnedClaudeResultAcceptance(
	entry: QueuedTaskPromptDeliveryEntry,
	summary: RuntimeTaskSessionSummary,
) {
	const identity = summary.agentNativeConversationSessionIdentity;
	const incarnation = summary.runtimeSessionIncarnationId;
	if (
		summary.agentId !== "claude" ||
		identity?.sourceAgentId !== "claude" ||
		!identity.transcriptPath ||
		!incarnation ||
		entry.managedDelivery?.targetRuntimeSessionIncarnationId !== incarnation ||
		entry.managedDelivery.targetNativeSessionId !== identity.nativeSessionId ||
		entry.deliveryState !== "settled_failed"
	)
		return null;
	const path = identity.transcriptPath;
	const before = await stat(path);
	const budget = 32 * 1024 * 1024;
	if (!before.isFile() || before.size > budget) return null;
	const { lines, transcriptWasTruncated } = await readBoundedJsonLines(path, before.size, budget, "claude");
	if (transcriptWasTruncated) return null;
	let match = null;
	for (const line of lines) {
		const record = parseTranscriptJsonRecord(line);
		if (
			!record ||
			record.sessionId !== identity.nativeSessionId ||
			(record.type !== "user" && record.type !== "attachment")
		)
			continue;
		const event = parseNativeAgentConversationTranscriptActivity({ identity, record, serializedRecord: line });
		if (
			!event?.submittedPromptText ||
			event.activityKind !== "accepted_user_input" ||
			!selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance(
				[entry],
				{
					runtimeSessionIncarnationId: incarnation,
					nativeSessionId: identity.nativeSessionId,
					acceptedAtMs: event.observedAtMs,
					submittedPromptText: event.submittedPromptText,
					agentId: "claude",
				},
				MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS,
			)
		)
			continue;
		if (match) return null;
		match = event;
	}
	const after = await stat(path);
	return before.dev === after.dev &&
		before.ino === after.ino &&
		before.size === after.size &&
		before.mtimeMs === after.mtimeMs
		? match
		: null;
}

export async function reconcileOwnedCommandResultPromptDelivery(
	record: TaskCommandExecutionRecord,
	getSummary: (conversationSessionId: string) => RuntimeTaskSessionSummary | null,
	attribution?: { mayAttribute: (eventId: string) => boolean; remember: (eventId: string) => void },
): Promise<"native_accepted" | "known_not_submitted" | "unknown"> {
	if (!record.resultDelivery) return "unknown";
	const summary = getSummary(record.originatingConversationSessionId);
	const acceptance = summary?.agentConversationPromptSubmissionAcceptance;
	if (
		acceptance?.status === "accepted" &&
		acceptance.eventId === record.resultDelivery.resultId &&
		acceptance.nativeSessionId === record.originatingNativeSessionId &&
		(acceptance.submittedPromptSha256 == null ||
			acceptance.submittedPromptSha256 === record.resultDelivery.textSha256)
	)
		return "native_accepted";
	const hot =
		(await readWorkspaceQueuedTaskPromptDeliverySnapshot(record.workspaceId)).entriesByTaskId[
			record.originatingConversationSessionId
		] ?? [];
	const managed =
		hot.find((entry) => entry.queueEntryId === record.resultDelivery?.resultId) ??
		(
			await findQueuedTaskPromptDeliveryHistoryRecord(
				record.workspaceId,
				record.originatingConversationSessionId,
				record.resultDelivery.resultId,
			)
		)?.entry;
	const managedReceipt =
		managed?.text === record.resultDelivery.text &&
		managed.workspaceTaskId === record.taskId &&
		managed.managedDelivery?.targetNativeSessionId === record.originatingNativeSessionId &&
		managed.managedDelivery.injectionLedgerReference?.taskId === record.taskId &&
		managed.managedDelivery.injectionLedgerReference.idempotencyKey === record.resultDelivery.resultId
			? managed.managedDelivery.terminalDeliveryReceipt
			: null;
	const recoveredAt = managed?.managedDelivery?.recoveredTerminalReceiptAtEpochMs;
	const managedAcceptedStatus =
		managedReceipt?.status === "delivered_and_submit_confirmed" ||
		managedReceipt?.status === "delivered_queued_behind_active_agent_turn"
			? managedReceipt.status
			: undefined;
	if (managedAcceptedStatus && recoveredAt === undefined) return "native_accepted";
	const notStarted = managedReceipt?.nativePromptSubmissionNotStartedEvidence;
	if (
		notStarted?.clientUserMessageId === record.resultDelivery.resultId &&
		notStarted.submissionAttemptId === record.resultDelivery.attemptId &&
		notStarted.nativeSessionId === record.originatingNativeSessionId
	)
		return "known_not_submitted";
	const ledgerPath = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(record.workspaceId));
	const resultId = record.resultDelivery.resultId;
	const readInjection = async () =>
		findTaskMessageInjectionRecord(await readTaskMessageInjectionLedger(ledgerPath), record.taskId, resultId);
	let entry = await readInjection();
	if (!isOwnedCommandResultInjectionBoundToExecution(entry, record)) return "unknown";
	// 后台结果可能已从热队列移出。仅处理已按执行归属核对的工具项，不把它转为用户输入。
	const reconcileAcceptedToolOutput = async (injection: TaskMessageInjectionRecord) => {
		const operation = injection.codex_native_prompt_delivery_operation;
		if (operation?.sendPhase !== "native_accepted" || !operation.ownedToolOutput?.accepted) return false;
		if (managed && managedReceipt?.status === "delivery_failed") {
			await settleManagedTaskPromptDelivery({
				workspaceId: record.workspaceId,
				taskId: record.originatingConversationSessionId,
				deliveryId: resultId,
				expectedRegisteredEntry: managed,
				receipt: { status: "delivered_and_submit_confirmed", reason: null },
				ownedCommandResultReadinessTimeoutReceipt: getOwnedCommandResultReadinessTimeout(injection)?.receipt,
				ownedToolOutput: operation.ownedToolOutput,
			});
		}
		return true;
	};
	const persistLateAcceptance = async (
		status: "delivered_and_submit_confirmed" | "delivered_queued_behind_active_agent_turn",
		acceptedAt: number,
	) => {
		const result = await recordTaskMessageLateConfirmedTerminalDeliveryOutcome({
			ledgerPath,
			taskId: record.taskId,
			idempotencyKey: resultId,
			status,
			confirmedAtIso: new Date(acceptedAt).toISOString(),
			nowIso: new Date().toISOString(),
		}).catch(() => null);
		// 热队列的镜像可能已写入，归档补证则需要在这里写。重入仍以原执行的实际账本为准。
		return (
			result !== null &&
			result.outcome !== "unknown_idempotency_key" &&
			isOwnedCommandResultInjectionBoundToExecution(result.record, record) &&
			result.record.terminal_delivery_status === status
		);
	};
	if (
		(await reconcileAcceptedToolOutput(entry)) ||
		entry.terminal_delivery_status === "delivered_and_submit_confirmed" ||
		entry.terminal_delivery_status === "delivered_queued_behind_active_agent_turn" ||
		getMatchingCodexNativePromptHistoricalAcceptance(entry.codex_native_prompt_delivery_operation)
	)
		return "native_accepted";
	if (isOwnedCommandResultDefinitelyUnsubmittedAcrossTransports(entry)) return "known_not_submitted";
	// Codex 退回 PTY 也会持久化写入意图。仅允许已核对归属的 Queue 迟到回执补齐镜像，
	// 工具项或已调用的原生请求仍须核对自己的原生证据。
	const operation = entry.codex_native_prompt_delivery_operation;
	const mayBeTerminalWrite =
		!operation ||
		(operation.sendPhase === "request_intent_persisted" &&
			operation.actualSendAttemptCount === 0 &&
			operation.previousTurnId === null &&
			operation.returnedTurnId === null &&
			!operation.ownedToolOutput);
	if (
		managedAcceptedStatus &&
		recoveredAt !== undefined &&
		mayBeTerminalWrite &&
		record.revokedAtEpochMs === null &&
		isTaskMessageInjectionRecordLateConfirmable(entry)
	) {
		if (summary?.agentId === "claude" && managed && !(await canAttributeLateClaudeInput(record.workspaceId, managed)))
			return "unknown";
		return (await persistLateAcceptance(managedAcceptedStatus, recoveredAt)) ? "native_accepted" : "unknown";
	}
	if (
		summary?.agentId === "claude" &&
		managed &&
		managedReceipt?.status === "delivery_failed" &&
		record.revokedAtEpochMs === null &&
		record.resultDelivery.state === "submission_unknown" &&
		isTaskMessageInjectionRecordLateConfirmable(entry) &&
		managed.taskId === record.originatingConversationSessionId
	) {
		const observed = await readOwnedClaudeResultAcceptance(managed, summary).catch(() => null);
		if (
			!observed?.eventId ||
			!(await canAttributeLateClaudeInput(record.workspaceId, managed)) ||
			(attribution && !attribution.mayAttribute(observed.eventId))
		)
			return "unknown";
		const current = getSummary(record.originatingConversationSessionId);
		if (
			current?.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId ||
			current?.agentNativeConversationSessionIdentity?.nativeSessionId !== record.originatingNativeSessionId ||
			current.agentNativeConversationSessionIdentity.transcriptPath !==
				summary.agentNativeConversationSessionIdentity?.transcriptPath
		)
			return "unknown";
		const status = observed.acceptedNativeAgentTurnIsInProgress
			? "delivered_queued_behind_active_agent_turn"
			: "delivered_and_submit_confirmed";
		const settled = await settleManagedTaskPromptDelivery({
			workspaceId: record.workspaceId,
			taskId: record.originatingConversationSessionId,
			deliveryId: resultId,
			expectedRegisteredEntry: managed,
			acceptedAtEpochMs: observed.observedAtMs,
			receipt: { status, reason: null },
		}).catch(() => false);
		if (!settled) return "unknown";
		attribution?.remember(observed.eventId);
		return (await persistLateAcceptance(status, observed.observedAtMs)) ? "native_accepted" : "unknown";
	}
	if (
		entry.codex_native_prompt_delivery_operation &&
		entry.codex_native_prompt_delivery_operation.sendPhase !== "registered"
	) {
		await reconcileWorkspaceCodexNativePromptDeliveryAcceptances({
			workspaceId: record.workspaceId,
			ledgerPath,
			idempotencyKey: resultId,
			getSummary,
		});
		entry = await readInjection();
		if (
			isOwnedCommandResultInjectionBoundToExecution(entry, record) &&
			(getMatchingCodexNativePromptHistoricalAcceptance(entry.codex_native_prompt_delivery_operation) ||
				(await reconcileAcceptedToolOutput(entry)))
		)
			return "native_accepted";
	}
	return "unknown";
}
