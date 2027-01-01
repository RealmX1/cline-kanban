import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
	CodexNativePromptDeliveryOperation,
	InjectionLedgerTerminalDeliveryReceipt,
	ManagedTaskPromptDeliveryMetadata,
	ManagedTaskPromptDeliveryOrigin,
	MessageProvenance,
	QueuedTaskPromptDeliveryEntry,
	RuntimeTaskImage,
	RuntimeTaskSessionSummary,
	WorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../core/api-contract";
import { injectionLedgerTerminalDeliveryReceiptSchema } from "../core/api-contract";
import {
	getMatchingCodexNativePromptHistoricalAcceptance,
	getOwnedCommandResultReadinessTimeout,
} from "../core/codex-native-prompt-delivery-journal";
import { assertNotHomeAgentSession, isHomeAgentSessionId } from "../core/home-agent-session";
import { isManagedTaskPromptDeliveryScheduledAfterAgentTurn } from "../core/managed-task-prompt-delivery";
import {
	formatQuotaBlindPromptEgressRejectionMessage,
	scanOutboundWorkingAgentPromptForQuotaLeakage,
} from "../core/quota-blind-prompt-egress-firewall";
import { isReadOnlyHistoricalQueuedDelivery } from "../core/retired-message-delivery-history";
import {
	applyTerminalDeliveryOutcomeToRecord,
	createPendingTaskMessageInjectionRecord,
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
	withTaskMessageInjectionLedgerLock,
} from "../core/task-message-injection-ledger";
import { logAgentSessionRetentionWarning } from "../diagnostics/agent-session-retention-logger";
import { recordLatency } from "../diagnostics/performance-window";
import { readTaskCommandExecutionsForObservation } from "../task-command-execution/task-command-execution-store";
import { resolveStartupRegistration, runtimeMessageProvenance } from "./message-provenance";
import {
	appendQueuedTaskPromptDeliveryHistoryRecords,
	findQueuedTaskPromptDeliveryHistoryRecord,
} from "./queued-task-prompt-delivery-history-archive";
import {
	computeQueuedTaskPromptDeliveryTextSha256,
	getTaskEntries,
	isNonTerminalQueuedTaskPromptDeliveryState,
	updateWorkspaceQueuedTaskPromptDeliveriesUnderLock,
	withExpiredAndOverflowingEntriesPruned,
	withTaskEntries,
} from "./queued-task-prompt-delivery-store";
import {
	getThisRuntimeProcessInstanceId,
	readRuntimeProcessInstanceLiveness,
} from "./runtime-process-instance-heartbeat-registry";
import { getWorkspaceDirectoryPath } from "./workspace-state";

// 即时发送的观察预算大于现有 transport 的最坏收敛预算；它不是等待空闲的期限。
export const MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS = 5 * 60_000;

interface ManagedDeliveryRecoveryEvidence {
	startupWireSha256?: string;
	ownedCommandResultReadinessTimeoutReceipt?: InjectionLedgerTerminalDeliveryReceipt;
	ownedToolOutput?: CodexNativePromptDeliveryOperation["ownedToolOutput"];
	acceptedAtEpochMs?: number;
}

function isManagedTaskPromptDeliveryAwaitingLateConfirmation(
	entry: QueuedTaskPromptDeliveryEntry,
	recovery: ManagedDeliveryRecoveryEvidence,
): boolean {
	if (entry.deliveryState !== "settled_failed") return false;
	const reason = entry.managedDelivery?.terminalDeliveryReceipt?.reason;
	return (
		reason === "runtime_restarted_before_confirmation" ||
		reason === "submit_confirmation_budget_exhausted" ||
		reason === "codex_native_prompt_delivery_unconfirmed" ||
		// 只有本次工具项的原生接受记录能推翻取代或断开，普通正文和未确认的写入意图不够。
		(!!recovery.ownedToolOutput?.accepted &&
			(reason === "superseded_by_later_delivery" || reason === "session_ended_before_delivery")) ||
		entry.managedDelivery?.terminalDeliveryReceipt == null ||
		entry.managedDelivery.terminalDeliveryReceipt.nativePromptSubmissionNotStartedEvidence != null
	);
}

export interface ManagedTaskPromptDeliveryRegistration {
	workspaceId: string;
	taskId: string;
	workspaceTaskId?: string;
	text: string;
	deliveryRequestId?: string;
	origin: ManagedTaskPromptDeliveryOrigin;
	provenance?: MessageProvenance;
	contextPrefix?: string;
	startupWireSha256?: string;
	targetTaskCreatedAt?: number;
	deliveryStrategy?: "immediate" | "session_startup";
	imageAttachments?: readonly Pick<RuntimeTaskImage, "data" | "mimeType">[];
	cancellationSupported?: boolean;
	idempotencyKey?: string;
	injectionLedgerTaskId?: string;
	summary?: RuntimeTaskSessionSummary | null;
}

type ManagedDeliveryChangeObserver = (workspaceId: string, taskId: string) => Promise<void>;
const managedDeliveryChangeObservers = new Set<ManagedDeliveryChangeObserver>();

export function observeManagedTaskPromptDeliveryChanges(observer: ManagedDeliveryChangeObserver): () => void {
	managedDeliveryChangeObservers.add(observer);
	return () => {
		managedDeliveryChangeObservers.delete(observer);
	};
}

async function announceManagedDeliveryChange(workspaceId: string, taskId: string): Promise<void> {
	for (const observer of managedDeliveryChangeObservers) {
		try {
			await observer(workspaceId, taskId);
		} catch (error) {
			// 记录已落盘，广播失败不是投递失败；既有 dispatcher sweep 会重新读取并广播。
			logAgentSessionRetentionWarning(
				`managed-delivery-projection-refresh-failed workspaceId=${workspaceId} reason=${String(error)}`,
			);
		}
	}
}

// 所有新记录都从这里登记。Queue 仍拥有等待空闲的调度，通用登记不构造第二份队列或正文账本。
export async function registerManagedTaskPromptDeliveryBeforeDispatch(
	input: ManagedTaskPromptDeliveryRegistration,
): Promise<{ entry: QueuedTaskPromptDeliveryEntry; newlyRegistered: boolean }> {
	assertNotHomeAgentSession(input.taskId, input.workspaceTaskId, input.injectionLedgerTaskId);
	// Quota-Blind 防线 L4（f5026 + R10）：所有后续程序化/自动化出站投递（含 report、后台命令结果、
	// 队列调度）在登记进入 Working Agent 投递漏斗前必须经过统一出口扫描；
	// `human_message` 为人工直输，`session_startup` 的任务初始提示词已在建卡/改卡/启动的 tRPC 入口按调用者真实身份校验
	// （放行经验证的浏览器人类 GUI 建卡，如配额调研元任务本身；拦截所有非人类/编排器/CLI 泄漏）。
	if (input.origin.messageType !== "human_message" && input.origin.messageType !== "session_startup") {
		const egressScan = scanOutboundWorkingAgentPromptForQuotaLeakage(input.text);
		if (!egressScan.allowed) {
			throw new Error(formatQuotaBlindPromptEgressRejectionMessage(egressScan.violations));
		}
	}
	const startup =
		input.origin.messageType === "session_startup" &&
		(!input.workspaceTaskId || input.workspaceTaskId === input.taskId)
			? await resolveStartupRegistration(input.workspaceId, input.taskId, input.text)
			: undefined;
	const nowEpochMs = Date.now();
	const deliveryId = input.deliveryRequestId ?? randomUUID();
	const imageAttachmentCount = input.imageAttachments?.length ?? 0;
	const imageAttachmentContentsSha256 = computeQueuedTaskPromptDeliveryTextSha256(
		JSON.stringify(input.imageAttachments?.map((image) => [image.mimeType, image.data]) ?? []),
	);
	const { result } = await updateWorkspaceQueuedTaskPromptDeliveriesUnderLock(
		input.workspaceId,
		async (current) => {
			const entries = getTaskEntries(current, input.taskId);
			const existing =
				entries.find((entry) => entry.queueEntryId === deliveryId) ??
				// 真人消息断线后可能隔很久才重试，那时原记录已离开热文件；只看热文件会把同一条再发一遍。
				// 程序化消息另有注入账本去重，不为它们逐次读归档。
				(input.deliveryRequestId && input.origin.messageType === "human_message"
					? (await findQueuedTaskPromptDeliveryHistoryRecord(input.workspaceId, input.taskId, deliveryId))?.entry
					: undefined);
			if (existing) {
				if (
					existing.text !== input.text ||
					existing.managedDelivery?.messageType !== input.origin.messageType ||
					existing.managedDelivery?.imageAttachmentCount !== imageAttachmentCount ||
					(imageAttachmentCount > 0 &&
						existing.managedDelivery?.imageAttachmentContentsSha256 !== imageAttachmentContentsSha256)
				)
					throw new Error("投递标识已用于其他消息，未再次发送。");
				return { next: current, result: { entry: existing, newlyRegistered: false } };
			}
			const entry: QueuedTaskPromptDeliveryEntry = {
				provenance: {
					...(input.provenance ??
						startup?.provenance ??
						runtimeMessageProvenance(input.origin.messageType, input.deliveryStrategy ?? "immediate")),
					transport: input.summary?.sessionTransport,
				},
				targetTaskCreatedAt: input.targetTaskCreatedAt ?? startup?.targetTaskCreatedAt,
				contextPrefix: input.contextPrefix,
				startupWireSha256: input.startupWireSha256,
				queueEntryId: deliveryId,
				taskId: input.taskId,
				workspaceTaskId: input.workspaceTaskId ?? input.taskId,
				text: input.text,
				...(input.origin.voiceInput ? { voiceInput: input.origin.voiceInput } : {}),
				deliverTogetherWithNextQueuedEntry: false,
				sourcePromptLibraryEntryId: null,
				sourcePromptLibraryEntryTextSha256: null,
				deliveryState: "handed_to_transport",
				deliveryAttemptCount: 1,
				lastAttemptedAt: nowEpochMs,
				settledAt: null,
				dispatchIdempotencyKey: input.idempotencyKey ?? deliveryId,
				claimedForSessionIncarnationId: input.summary?.runtimeSessionIncarnationId ?? null,
				claimedAtTurnSequence: null,
				enqueuedAt: nowEpochMs,
				expiresAt: nowEpochMs + MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS,
				lastDeliveryFailureNote: null,
				survivedRuntimeRestartAtEpochMs: null,
				humanReconfirmedAfterRuntimeRestartAtEpochMs: null,
				custodianRuntimeProcessInstanceId: getThisRuntimeProcessInstanceId(),
				managedDelivery: {
					messageType: input.origin.messageType,
					sourceLabel: input.origin.sourceLabel ?? null,
					deliveryStrategy: input.deliveryStrategy ?? "immediate",
					imageAttachmentCount,
					imageAttachmentContentsSha256,
					terminalDeliveryReceipt: null,
					cancellationSupported: input.cancellationSupported ?? false,
					targetRuntimeSessionIncarnationId: input.summary?.runtimeSessionIncarnationId ?? null,
					targetNativeSessionId: input.summary?.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
					...(input.idempotencyKey
						? {
								injectionLedgerReference: {
									taskId: input.injectionLedgerTaskId ?? input.taskId,
									idempotencyKey: input.idempotencyKey,
								},
							}
						: {}),
				},
			};
			return {
				next: withExpiredAndOverflowingEntriesPruned(
					withTaskEntries(current, input.taskId, [...entries, entry]),
					nowEpochMs,
				),
				result: { entry, newlyRegistered: true },
			};
		},
		nowEpochMs,
		"register-managed-delivery",
	);
	await announceManagedDeliveryChange(input.workspaceId, input.taskId);
	return result;
}

function applyManagedTaskPromptDeliveryTerminalReceipt(
	entry: QueuedTaskPromptDeliveryEntry,
	receipt: InjectionLedgerTerminalDeliveryReceipt,
	nowEpochMs: number,
	failureNote: string | undefined,
	recovery: ManagedDeliveryRecoveryEvidence,
): QueuedTaskPromptDeliveryEntry {
	const { ownedCommandResultReadinessTimeoutReceipt, acceptedAtEpochMs } = recovery;
	const managedDelivery = entry.managedDelivery;
	if (!managedDelivery) return entry;
	const delivered = receipt.status !== "delivery_failed";
	const cancelled = receipt.reason === "cancelled_before_delivery";
	const previousReceipt = managedDelivery.terminalDeliveryReceipt;
	// ACP 同步返回与接受回调可能乱序。相同成功状态下只补原生身份，绝不改动已结算的时间或结果。
	if (
		entry.deliveryState === "settled_delivered" &&
		previousReceipt?.status === receipt.status &&
		receipt.nativeInputAcceptance &&
		!previousReceipt.nativeInputAcceptance &&
		(!managedDelivery.targetNativeSessionId ||
			managedDelivery.targetNativeSessionId === receipt.nativeInputAcceptance.nativeSessionId)
	) {
		return {
			...entry,
			managedDelivery: {
				...managedDelivery,
				terminalDeliveryReceipt: {
					...previousReceipt,
					nativeInputAcceptance: receipt.nativeInputAcceptance,
				},
			},
		};
	}
	const nonTerminal = isNonTerminalQueuedTaskPromptDeliveryState(entry.deliveryState);
	const awaitingLateConfirmation = isManagedTaskPromptDeliveryAwaitingLateConfirmation(entry, recovery);
	const recoversOwnedReadinessTimeout =
		ownedCommandResultReadinessTimeoutReceipt &&
		(delivered || cancelled) &&
		(nonTerminal || entry.deliveryState === "settled_failed");
	const recoversPreviousReceipt = recoversOwnedReadinessTimeout || (delivered && awaitingLateConfirmation);
	if (!nonTerminal && !recoversPreviousReceipt) return entry;
	const recoveredFromReceipt =
		recoversOwnedReadinessTimeout && previousReceipt?.reason !== "terminal_prompt_readiness_timeout"
			? ownedCommandResultReadinessTimeoutReceipt
			: previousReceipt;
	const programmaticInjectionLedgerReceiptLink = entry.programmaticInjectionLedgerReceiptLink;
	return {
		...entry,
		// 程序化条目的账本镜像读这里的回执；迟到改判必须同步，否则账本仍按旧失败回执镜像。
		...(recoversPreviousReceipt && programmaticInjectionLedgerReceiptLink
			? {
					programmaticInjectionLedgerReceiptLink: {
						...programmaticInjectionLedgerReceiptLink,
						settledTerminalDeliveryReceipt: receipt,
					},
				}
			: {}),
		...(recovery.startupWireSha256 ? { startupWireSha256: recovery.startupWireSha256 } : {}),
		deliveryState: delivered ? "settled_delivered" : cancelled ? "cancelled" : "settled_failed",
		settledAt: nowEpochMs,
		lastDeliveryFailureNote: delivered
			? null
			: (receipt.failureNote ?? failureNote ?? receipt.reason ?? "未能确认消息已送达。"),
		managedDelivery: {
			...managedDelivery,
			terminalDeliveryReceipt: receipt,
			...(recoversPreviousReceipt
				? {
						recoveredTerminalReceiptAtEpochMs: acceptedAtEpochMs ?? nowEpochMs,
						previousUnconfirmedTerminalDeliveryReceipt: recoveredFromReceipt,
						previousUnconfirmedDeliveryFailureNote:
							recoveredFromReceipt === previousReceipt
								? entry.lastDeliveryFailureNote
								: (recoveredFromReceipt?.failureNote ?? recoveredFromReceipt?.reason ?? null),
					}
				: {}),
		},
	};
}

export async function settleManagedTaskPromptDelivery(
	input: {
		workspaceId: string;
		taskId: string;
		deliveryId: string;
		receipt: InjectionLedgerTerminalDeliveryReceipt;
		failureNote?: string;
		expectedRegisteredEntry?: QueuedTaskPromptDeliveryEntry;
	} & ManagedDeliveryRecoveryEvidence,
): Promise<boolean> {
	if (isHomeAgentSessionId(input.taskId)) return false;
	if (input.receipt.status === "accepted_pending_submit_confirmation") return false;
	const nowEpochMs = Date.now();
	const expectedIdentity = input.expectedRegisteredEntry
		? buildManagedTaskPromptDeliveryReceiptReconciliationIdentity(input.expectedRegisteredEntry)
		: null;
	let elapsedMs: number | undefined;
	const { result: changedAnyEntry } = await updateWorkspaceQueuedTaskPromptDeliveriesUnderLock(
		input.workspaceId,
		async (current) => {
			elapsedMs = undefined;
			// 迟到证据可能在热记录已归档后才到。仍在同一把锁下核对原意图，只追加改判，不复活条目。
			if (
				expectedIdentity &&
				input.receipt.status.startsWith("delivered_") &&
				!getTaskEntries(current, input.taskId).some((entry) => entry.queueEntryId === input.deliveryId)
			) {
				const archived = await findQueuedTaskPromptDeliveryHistoryRecord(
					input.workspaceId,
					input.taskId,
					input.deliveryId,
				);
				if (
					!archived ||
					archived.archiveReason === "discarded_with_task" ||
					archived.entry.deliveryState !== "settled_failed" ||
					buildManagedTaskPromptDeliveryReceiptReconciliationIdentity(archived.entry) !== expectedIdentity
				)
					return { next: current, result: false };
				const entry = applyManagedTaskPromptDeliveryTerminalReceipt(
					archived.entry,
					input.receipt,
					nowEpochMs,
					input.failureNote,
					input,
				);
				// 与热队列共用同一补证判据，拒绝时不追加空更正。
				if (entry === archived.entry) return { next: current, result: false };
				await appendQueuedTaskPromptDeliveryHistoryRecords(input.workspaceId, [
					{ ...archived, archivedAt: nowEpochMs, entry },
				]);
				return { next: current, result: true };
			}
			let changed = false;
			const entries = getTaskEntries(current, input.taskId).map((entry) => {
				if (
					entry.queueEntryId !== input.deliveryId ||
					(expectedIdentity &&
						expectedIdentity !== buildManagedTaskPromptDeliveryReceiptReconciliationIdentity(entry))
				)
					return entry;
				const updated = applyManagedTaskPromptDeliveryTerminalReceipt(
					entry,
					input.receipt,
					nowEpochMs,
					input.failureNote,
					input,
				);
				if (updated !== entry) {
					changed = true;
					// 用持久入队时刻覆盖幂等重入，历史补证和迟到改判不产生第二个实时样本。
					if (
						isNonTerminalQueuedTaskPromptDeliveryState(entry.deliveryState) &&
						!isNonTerminalQueuedTaskPromptDeliveryState(updated.deliveryState) &&
						!input.expectedRegisteredEntry &&
						input.acceptedAtEpochMs === undefined &&
						!input.ownedCommandResultReadinessTimeoutReceipt
					)
						elapsedMs = nowEpochMs - entry.enqueuedAt;
				}
				return updated;
			});
			return {
				next: changed
					? withExpiredAndOverflowingEntriesPruned(withTaskEntries(current, input.taskId, entries), nowEpochMs)
					: current,
				result: changed,
			};
		},
		nowEpochMs,
		"settle-managed-delivery",
	);
	if (changedAnyEntry && elapsedMs !== undefined) {
		if (input.receipt.status === "delivered_and_submit_confirmed") recordLatency("deliveryConfirmed", elapsedMs);
		else if (input.receipt.status === "delivery_failed" && input.receipt.reason !== "cancelled_before_delivery")
			recordLatency("deliveryFailed", elapsedMs);
	}
	await announceManagedDeliveryChange(input.workspaceId, input.taskId);
	return changedAnyEntry;
}

export interface ManagedTaskPromptDeliveryHandle {
	onStartupWireSha256?: (digest: string) => void;
	deliveryId: string;
	settle: (receipt: InjectionLedgerTerminalDeliveryReceipt, failureNote?: string) => Promise<void>;
}

export async function beginManagedTaskPromptDelivery(input: ManagedTaskPromptDeliveryRegistration): Promise<{
	handle: ManagedTaskPromptDeliveryHandle;
	entry: QueuedTaskPromptDeliveryEntry;
	newlyRegistered: boolean;
}> {
	// CLI 既有幂等键按 workspace + 目标会话 + key 隔离，不向注入账本制造人工记录。
	const registration = await registerManagedTaskPromptDeliveryBeforeDispatch({
		...input,
		deliveryRequestId:
			input.deliveryRequestId ??
			(input.idempotencyKey
				? `managed-delivery-${computeQueuedTaskPromptDeliveryTextSha256(`${input.taskId}\0${input.idempotencyKey}`)}`
				: undefined),
	});
	let startupWireSha256: string | undefined;
	const handle: ManagedTaskPromptDeliveryHandle = {
		onStartupWireSha256: (digest) => {
			startupWireSha256 = digest;
		},
		deliveryId: registration.entry.queueEntryId,
		settle: async (receipt, failureNote) => {
			await settleManagedTaskPromptDelivery({
				workspaceId: input.workspaceId,
				taskId: input.taskId,
				deliveryId: registration.entry.queueEntryId,
				startupWireSha256,
				receipt,
				failureNote,
			});
		},
	};
	return { ...registration, handle };
}

// 回执先反馈业务调用方，存储异常独立记录；不能把已发送的消息反报成失败诱导重发。
export function settleManagedTaskPromptDeliveryWithoutBlocking(
	handle: ManagedTaskPromptDeliveryHandle,
	receipt: InjectionLedgerTerminalDeliveryReceipt & { failureNote?: string },
): void {
	void (async () => {
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				await handle.settle(receipt, receipt.failureNote);
				return;
			} catch (error) {
				logAgentSessionRetentionWarning(
					`managed-delivery-receipt-persistence-failed deliveryId=${handle.deliveryId} attempt=${attempt + 1} reason=${String(error)}`,
				);
				if (attempt < 2) await new Promise((resolveWait) => setTimeout(resolveWait, 100 * (attempt + 1)));
			}
		}
	})();
}

function buildManagedTaskPromptDeliveryReceiptReconciliationIdentity(entry: QueuedTaskPromptDeliveryEntry): string {
	return JSON.stringify([
		entry.taskId,
		entry.workspaceTaskId,
		entry.targetTaskCreatedAt,
		entry.targetNativeSessionId,
		entry.contextPrefix,
		entry.startupWireSha256,
		entry.mergedDeliveryIds,
		entry.queueEntryId,
		computeQueuedTaskPromptDeliveryTextSha256(entry.text),
		entry.dispatchIdempotencyKey,
		entry.managedDelivery?.messageType,
		entry.managedDelivery?.imageAttachmentCount,
		entry.managedDelivery?.imageAttachmentContentsSha256,
		entry.managedDelivery?.injectionLedgerReference?.taskId,
		entry.managedDelivery?.injectionLedgerReference?.idempotencyKey,
		entry.managedDelivery?.targetRuntimeSessionIncarnationId,
		entry.managedDelivery?.targetNativeSessionId,
	]);
}

// 60s sweep 与重启后首次读取均可调用：只补核回执，不触发任何发送。身份、正文、目标和 key 同时匹配。
export async function reconcileManagedTaskPromptDeliveryReceipts(
	workspaceId: string,
	snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot,
	nowEpochMs = Date.now(),
): Promise<WorkspaceQueuedTaskPromptDeliverySnapshot> {
	const candidates = Object.values(snapshot.entriesByTaskId)
		.flat()
		.filter(
			(entry) =>
				!isReadOnlyHistoricalQueuedDelivery(entry) &&
				!isManagedTaskPromptDeliveryScheduledAfterAgentTurn(entry) &&
				(isNonTerminalQueuedTaskPromptDeliveryState(entry.deliveryState) ||
					entry.deliveryState === "settled_failed"),
		);
	if (candidates.length === 0) return snapshot;
	const records = candidates.some((entry) => entry.managedDelivery?.injectionLedgerReference)
		? await readTaskMessageInjectionLedger(
				getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceId)),
			).catch(() => [])
		: [];
	const receiptsByDeliveryIdentity = new Map<
		string,
		ManagedDeliveryRecoveryEvidence & { receipt: InjectionLedgerTerminalDeliveryReceipt }
	>();
	let ownedCommandExecutions: ReturnType<typeof readTaskCommandExecutionsForObservation> | undefined;
	for (const entry of candidates) {
		const reference = entry.managedDelivery?.injectionLedgerReference;
		// 注入账本只有正文摘要，不能据此证明附件内容；有图请求保留 transport 的直接确认。
		const promptSha256 =
			reference && entry.managedDelivery?.imageAttachmentCount === 0
				? computeQueuedTaskPromptDeliveryTextSha256(entry.text)
				: null;
		const record =
			reference && promptSha256
				? records.find(
						(candidate) =>
							candidate.task_id === reference.taskId &&
							candidate.idempotency_key === reference.idempotencyKey &&
							candidate.attempt_id === entry.taskId &&
							candidate.prompt_sha256 === promptSha256,
					)
				: null;
		const operation = record?.codex_native_prompt_delivery_operation;
		const matchesOwnedResult =
			record?.source === "owned_command_execution_result" &&
			operation?.workspaceId === workspaceId &&
			operation.conversationSessionId === entry.taskId &&
			operation.nativeSessionId === entry.managedDelivery?.targetNativeSessionId &&
			operation.promptSha256 === promptSha256 &&
			reference !== undefined &&
			entry.workspaceTaskId === reference.taskId &&
			entry.queueEntryId === reference.idempotencyKey &&
			entry.dispatchIdempotencyKey === reference.idempotencyKey;
		const ownedCommandResultReadinessTimeoutReceipt = matchesOwnedResult
			? getOwnedCommandResultReadinessTimeout(record)?.receipt
			: undefined;
		// 工具项由原生 journal 核实。先前未经历终端就绪超时的发送也可能在确认窗后才取得证据。
		if (matchesOwnedResult && operation.sendPhase === "native_accepted" && operation.ownedToolOutput?.accepted) {
			receiptsByDeliveryIdentity.set(buildManagedTaskPromptDeliveryReceiptReconciliationIdentity(entry), {
				receipt: { status: "delivered_and_submit_confirmed", reason: null },
				ownedCommandResultReadinessTimeoutReceipt,
				ownedToolOutput: operation.ownedToolOutput,
			});
			continue;
		}
		if (ownedCommandResultReadinessTimeoutReceipt && operation) {
			const nativeAcceptance = getMatchingCodexNativePromptHistoricalAcceptance(operation);
			let receipt: InjectionLedgerTerminalDeliveryReceipt | undefined;
			if (nativeAcceptance) {
				receipt = {
					status: "delivered_and_submit_confirmed",
					reason: null,
					codexNativePromptDeliveryEvidence: nativeAcceptance,
				};
			} else {
				// 所属执行先持久保存真实接受或撤下回执，重启后的 Queue 可补核同一结果。
				ownedCommandExecutions ??= readTaskCommandExecutionsForObservation(workspaceId).catch(() => []);
				const execution = (await ownedCommandExecutions).find(
					(execution) =>
						execution.taskId === entry.workspaceTaskId &&
						execution.originatingConversationSessionId === entry.taskId &&
						execution.originatingNativeSessionId === operation.nativeSessionId &&
						execution.worktreeIdentity.realPath === operation.workingDirectoryPath &&
						[execution.resultDelivery, ...execution.resultDeliveryHistory].some(
							(delivery) => delivery?.resultId === entry.queueEntryId,
						),
				);
				const delivery =
					execution &&
					[execution.resultDelivery, ...execution.resultDeliveryHistory].find(
						(delivery) => delivery?.resultId === entry.queueEntryId && delivery.textSha256 === promptSha256,
					);
				const parsedReceipt = injectionLedgerTerminalDeliveryReceiptSchema.safeParse(delivery?.nativeReceipt);
				if (
					parsedReceipt.success &&
					((parsedReceipt.data.status === "delivery_failed" &&
						parsedReceipt.data.reason === "cancelled_before_delivery") ||
						(delivery?.state === "native_accepted" &&
							operation.sendPhase !== "registered" &&
							(parsedReceipt.data.status === "delivered_and_submit_confirmed" ||
								parsedReceipt.data.status === "delivered_queued_behind_active_agent_turn")))
				)
					receipt = parsedReceipt.data;
			}
			if (receipt) {
				receiptsByDeliveryIdentity.set(buildManagedTaskPromptDeliveryReceiptReconciliationIdentity(entry), {
					receipt,
					ownedCommandResultReadinessTimeoutReceipt,
				});
				continue;
			}
		}
		if (record && record.terminal_delivery_status !== "accepted_pending_submit_confirmation")
			receiptsByDeliveryIdentity.set(buildManagedTaskPromptDeliveryReceiptReconciliationIdentity(entry), {
				receipt: {
					status: record.terminal_delivery_status,
					reason: record.terminal_delivery_failure_reason ?? null,
					failureNote: record.terminal_delivery_failure_detail,
					...(record.codex_native_prompt_delivery_evidence
						? { codexNativePromptDeliveryEvidence: record.codex_native_prompt_delivery_evidence }
						: {}),
				},
			});
		else if (isNonTerminalQueuedTaskPromptDeliveryState(entry.deliveryState) && nowEpochMs >= entry.expiresAt) {
			// 观察期到点时托管者仍是本进程 ⇒ 期间并无重启，只是没取得接收证据；托管者是另一个仍在运行的实例 ⇒
			// 交给它自己落定，本进程不替它下「已重启」的结论；只有托管者已退出（或无从核实）才记重启。
			// 这几种都是「可能已送达」，迟到的原生接受仍可改判（见 isManagedTaskPromptDeliveryAwaitingLateConfirmation）。
			const custodianRuntimeProcessInstanceId = entry.custodianRuntimeProcessInstanceId ?? null;
			const custodianIsThisProcess = custodianRuntimeProcessInstanceId === getThisRuntimeProcessInstanceId();
			if (
				!custodianIsThisProcess &&
				custodianRuntimeProcessInstanceId !== null &&
				(await readRuntimeProcessInstanceLiveness(custodianRuntimeProcessInstanceId)) === "live"
			)
				continue;
			receiptsByDeliveryIdentity.set(buildManagedTaskPromptDeliveryReceiptReconciliationIdentity(entry), {
				receipt: custodianIsThisProcess
					? {
							status: "delivery_failed",
							reason: "submit_confirmation_budget_exhausted",
							failureNote: "观察期内未取得 agent 接收证据，消息可能已送达。",
						}
					: { status: "delivery_failed", reason: "runtime_restarted_before_confirmation" },
			});
		}
	}
	if (receiptsByDeliveryIdentity.size === 0) return snapshot;
	const { snapshot: reconciled } = await updateWorkspaceQueuedTaskPromptDeliveriesUnderLock(
		workspaceId,
		(current) => {
			let changed = false;
			const entriesByTaskId = Object.fromEntries(
				Object.entries(current.entriesByTaskId).map(([taskId, entries]) => [
					taskId,
					entries.map((entry) => {
						const recovered = receiptsByDeliveryIdentity.get(
							buildManagedTaskPromptDeliveryReceiptReconciliationIdentity(entry),
						);
						if (!recovered) return entry;
						const updated = applyManagedTaskPromptDeliveryTerminalReceipt(
							entry,
							recovered.receipt,
							nowEpochMs,
							recovered.receipt.reason === "cancelled_before_delivery"
								? undefined
								: "未能核实消息送达，保留原始记录。",
							recovered,
						);
						if (updated !== entry) changed = true;
						return updated;
					}),
				]),
			);
			return {
				next: changed ? withExpiredAndOverflowingEntriesPruned({ entriesByTaskId }, nowEpochMs) : current,
				result: null,
			};
		},
		nowEpochMs,
		"reconcile-managed-delivery-receipts",
	);
	return reconciled;
}

export function buildManagedTaskPromptDeliveryOrigin(input: {
	source?: string;
	deliveryOrigin?: ManagedTaskPromptDeliveryOrigin;
}): ManagedTaskPromptDeliveryOrigin {
	return (
		input.deliveryOrigin ?? {
			messageType:
				input.source === "task_main_session_handover"
					? "system_continuation"
					: input.source
						? "programmatic_injection"
						: "human_message",
			...(input.source ? { sourceLabel: input.source } : {}),
		}
	);
}

export type { ManagedTaskPromptDeliveryMetadata };

/** 本机角色回报只存来源引用。账本目录按实例和角色分隔，task_id 始终记录真实发送卡。
 * 调用方先在所属端锁定委托，校验收件任期后写入。只有接收线程的回读证据才能确认送达。
 */
export function deliverLocalRoleReport(input: {
	root: string;
	target: { kind: "role"; instanceId: string; role: "chief_of_staff" };
	sender: { workspaceId: string; taskId: string; taskCreatedAt: number };
	delegationId: string;
	requestId: string;
	source: string;
	kind: string;
	accept: (repeat: boolean) => Promise<void>;
	readBack: () => Promise<string | null>;
}) {
	const { target, sender, delegationId, requestId, source, kind } = input;
	if (!scanOutboundWorkingAgentPromptForQuotaLeakage(source).allowed) throw new Error("来源不可投递");
	const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
	const path = join(input.root, `role-${hash(target)}.json`);
	const key = hash([sender, delegationId, requestId]);
	const digest = hash([sender, delegationId, kind, source]);
	return withTaskMessageInjectionLedgerLock(path, async (records) => {
		const old = findTaskMessageInjectionRecord(records, sender.taskId, key);
		if (old && old.prompt_sha256 !== digest) throw new Error("回报内容不一致");
		await input.accept(!!old);
		if (old && old.terminal_delivery_status !== "accepted_pending_submit_confirmation") return { result: old };
		const nowIso = new Date().toISOString();
		const pending =
			old ??
			createPendingTaskMessageInjectionRecord({
				taskId: sender.taskId,
				idempotencyKey: key,
				source: "delegation_report",
				promptSha256: digest,
				nowIso,
			});
		const turnId = await input.readBack();
		const result = turnId
			? applyTerminalDeliveryOutcomeToRecord(pending, { status: "delivered_and_submit_confirmed", turnId, nowIso })
			: pending;
		return { records: old ? records.map((r) => (r === old ? result : r)) : [...records, result], result };
	});
}
