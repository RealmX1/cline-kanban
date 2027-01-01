import { createHash } from "node:crypto";
import type {
	CodexNativePromptAcceptanceHistoryQueryProgress,
	CodexNativePromptDeliveryEvidence,
	CodexNativePromptDeliveryOperation,
	InjectionLedgerTerminalDeliveryReceipt,
} from "./api-contract";
import type { TaskCommandExecutionRecord } from "./task-command-execution-contract";
import {
	findTaskMessageInjectionRecord,
	type TaskMessageInjectionRecord,
	withTaskMessageInjectionLedgerLock,
} from "./task-message-injection-ledger";

export interface CodexNativePromptDeliveryLedgerBinding {
	// 只接受进程内登记时冻结的来源行。外部请求不能自报前缀。
	contextPrefix?: string;
	requestOriginRuntimeProcessInstanceId?: string;
	ledgerPath: string;
	ledgerTaskId: string;
	idempotencyKey: string;
}

export interface CodexNativePromptDeliveryJournalState {
	clientUserMessageId: string;
	requestMayHaveBeenSent: boolean;
	ownedToolOutputNamespace?: string;
	previousTurnId: string | null;
	returnedTurnId: string | null;
	acceptanceHistoryQueryProgress?: CodexNativePromptAcceptanceHistoryQueryProgress;
}

export interface CodexNativePromptDeliveryJournal {
	prepare: (identity: {
		clientUserMessageId: string;
		workspaceId: string;
		conversationSessionId: string;
		nativeSessionId: string;
		workingDirectoryPath: string;
		text: string;
		historicalPromptSha256?: string;
	}) => Promise<CodexNativePromptDeliveryJournalState>;
	recordRequestIntent: (previousTurnId: string | null, ownedToolOutputNamespace?: string) => Promise<void>;
	recordToolOutputAcceptance?: (namespace: string, nativeTurnId: string, nativeItemId: string) => Promise<void>;
	recordTerminalPtyWriteIntent: () => Promise<void>;
	recordRequestInvoked: () => Promise<void>;
	recordRequestNotInvoked?: () => Promise<void>;
	recordReturnedTurn: (returnedTurnId: string) => Promise<void>;
	recordAcceptanceHistoryQueryProgress: (progress: CodexNativePromptAcceptanceHistoryQueryProgress) => Promise<void>;
	recordAcceptance: (evidence: CodexNativePromptDeliveryEvidence) => Promise<void>;
}

function isOwnedCommandResultTerminalContentionTimeout(record: TaskMessageInjectionRecord): boolean {
	return (
		record.source === "owned_command_execution_result" &&
		record.terminal_delivery_status === "delivery_failed" &&
		(record.terminal_delivery_failure_reason === "human_terminal_contention_timeout" ||
			record.terminal_delivery_failure_reason === "terminal_input_box_contended_but_unstashable")
	);
}

export function isOwnedCommandResultDefinitelyUnsubmittedAcrossTransports(record: TaskMessageInjectionRecord): boolean {
	const operation = record.codex_native_prompt_delivery_operation;
	return (
		record.source === "owned_command_execution_result" &&
		record.terminal_delivery_status === "delivery_failed" &&
		(isOwnedCommandResultTerminalContentionTimeout(record) ||
			record.terminal_delivery_failure_reason === "no_active_terminal_session" ||
			record.terminal_delivery_failure_reason === "terminal_prompt_readiness_timeout" ||
			record.terminal_delivery_failure_reason === "agent_awaiting_user_decision_timeout") &&
		operation?.sendPhase === "registered" &&
		operation.actualSendAttemptCount === 0 &&
		!operation.historicalAcceptanceEvidence
	);
}

export function getOwnedCommandResultReadinessTimeout(
	record: TaskMessageInjectionRecord | null | undefined,
): { observedAtIso: string; receipt: InjectionLedgerTerminalDeliveryReceipt } | undefined {
	const laterTimeout = record?.codex_native_prompt_delivery_operation?.firstTerminalPromptReadinessTimeout;
	if (
		record?.source === "owned_command_execution_result" &&
		record.terminal_delivery_status === "delivery_failed" &&
		(record.terminal_delivery_failure_reason === "terminal_prompt_readiness_timeout" || laterTimeout)
	)
		return {
			observedAtIso: laterTimeout?.observedAtIso ?? record.terminal_delivery_status_updated_at,
			receipt: {
				status: "delivery_failed",
				reason: "terminal_prompt_readiness_timeout",
				failureNote: laterTimeout ? laterTimeout.failureNote : record.terminal_delivery_failure_detail,
			},
		};
}

export function isOwnedCommandResultInjectionBoundToExecution(
	record: TaskMessageInjectionRecord | null,
	execution: TaskCommandExecutionRecord,
): record is TaskMessageInjectionRecord {
	const operation = record?.codex_native_prompt_delivery_operation;
	return (
		record?.source === "owned_command_execution_result" &&
		record.task_id === execution.taskId &&
		record.idempotency_key === execution.resultDelivery?.resultId &&
		record.attempt_id === execution.originatingConversationSessionId &&
		record.prompt_sha256 === execution.resultDelivery?.textSha256 &&
		(!operation ||
			(operation.workspaceId === execution.workspaceId &&
				operation.conversationSessionId === execution.originatingConversationSessionId &&
				operation.nativeSessionId === execution.originatingNativeSessionId &&
				operation.workingDirectoryPath === execution.worktreeIdentity.realPath &&
				operation.promptSha256 === record.prompt_sha256))
	);
}

export function getMatchingCodexNativePromptHistoricalAcceptance(
	operation: CodexNativePromptDeliveryOperation | undefined,
) {
	const acceptance = operation?.historicalAcceptanceEvidence;
	if (
		operation?.sendPhase === "native_accepted" &&
		acceptance?.clientUserMessageId === operation.clientUserMessageId &&
		acceptance.nativeSessionId === operation.nativeSessionId
	)
		return acceptance;
}

export function createCodexNativePromptDeliveryJournal(
	binding: CodexNativePromptDeliveryLedgerBinding,
): CodexNativePromptDeliveryJournal {
	const mutate = async <T>(
		operation: (
			current: CodexNativePromptDeliveryOperation | undefined,
			settled: boolean,
			record: TaskMessageInjectionRecord,
		) => { next: CodexNativePromptDeliveryOperation; result: T },
	): Promise<T> =>
		withTaskMessageInjectionLedgerLock(binding.ledgerPath, async (records) => {
			const record = findTaskMessageInjectionRecord(records, binding.ledgerTaskId, binding.idempotencyKey);
			if (!record) throw new Error("原生发送缺少已登记的程序化投递意图");
			const current = record.codex_native_prompt_delivery_operation;
			// 所属执行在每次写前重验授权；未发送的登记可恢复，原失败终态仍保留。
			const ownedResultKnownNotSubmitted = isOwnedCommandResultDefinitelyUnsubmittedAcrossTransports(record);
			const update = operation(
				current,
				record.terminal_delivery_status !== "accepted_pending_submit_confirmation" && !ownedResultKnownNotSubmitted,
				record,
			);
			return {
				records: records.map((item) =>
					item === record ? { ...record, codex_native_prompt_delivery_operation: update.next } : item,
				),
				result: update.result,
			};
		});
	const updateExisting = async (
		change: (
			current: CodexNativePromptDeliveryOperation,
			settled: boolean,
			record: TaskMessageInjectionRecord,
		) => CodexNativePromptDeliveryOperation,
	): Promise<void> => {
		await mutate((current, settled, record) => {
			if (!current) throw new Error("原生发送尚未持久登记");
			return {
				next: { ...change(current, settled, record), updatedAtIso: new Date().toISOString() },
				result: undefined,
			};
		});
	};
	return {
		recordTerminalPtyWriteIntent: async () => {
			await withTaskMessageInjectionLedgerLock(binding.ledgerPath, async (records) => {
				const record = findTaskMessageInjectionRecord(records, binding.ledgerTaskId, binding.idempotencyKey);
				const current = record?.codex_native_prompt_delivery_operation;
				if (!record || record.source !== "owned_command_execution_result" || !current) return { result: undefined };
				if (
					current.sendPhase !== "registered" ||
					current.actualSendAttemptCount !== 0 ||
					(record.terminal_delivery_status !== "accepted_pending_submit_confirmation" &&
						!isOwnedCommandResultDefinitelyUnsubmittedAcrossTransports(record))
				)
					throw new Error("已有可能写入的原生或 PTY 意图，只允许补证");
				return {
					records: records.map((value) =>
						value === record
							? {
									...value,
									codex_native_prompt_delivery_operation: {
										...current,
										sendPhase: "request_intent_persisted" as const,
										updatedAtIso: new Date().toISOString(),
									},
								}
							: value,
					),
					result: undefined,
				};
			});
		},
		prepare: async (identity) =>
			mutate((current, settled, record) => {
				const promptSha256 =
					identity.historicalPromptSha256 ?? createHash("sha256").update(identity.text).digest("hex");
				const originalPromptSha256 = identity.historicalPromptSha256
					? current?.originalPromptSha256
					: binding.contextPrefix && identity.text.startsWith(binding.contextPrefix)
						? createHash("sha256").update(identity.text.slice(binding.contextPrefix.length)).digest("hex")
						: undefined;
				if (
					record.prompt_sha256 !== (originalPromptSha256 ?? promptSha256) ||
					(identity.historicalPromptSha256 !== undefined && !current) ||
					(record.attempt_id ?? record.task_id) !== identity.conversationSessionId
				)
					throw new Error("原生投递正文或目标会话与原始意图不一致");
				if (
					current &&
					(current.promptSha256 !== promptSha256 ||
						current.originalPromptSha256 !== originalPromptSha256 ||
						current.nativeSessionId !== identity.nativeSessionId ||
						current.workspaceId !== identity.workspaceId ||
						current.conversationSessionId !== identity.conversationSessionId ||
						current.workingDirectoryPath !== identity.workingDirectoryPath)
				)
					throw new Error("持久原生发送身份或正文已改变");
				// 首次争用可发生在 Codex 登记前。此回执仅允许补登记原身份，写入仍须通过所属资格核验。
				const mayRegisterAfterInitialContention = !current && isOwnedCommandResultTerminalContentionTimeout(record);
				if (!current && settled && !mayRegisterAfterInitialContention)
					throw new Error("已终结的历史投递不能重新登记发送");
				const next: CodexNativePromptDeliveryOperation = current ?? {
					...(binding.requestOriginRuntimeProcessInstanceId
						? { requestOriginRuntimeProcessInstanceId: binding.requestOriginRuntimeProcessInstanceId }
						: {}),
					clientUserMessageId: identity.clientUserMessageId,
					workspaceId: identity.workspaceId,
					conversationSessionId: identity.conversationSessionId,
					nativeSessionId: identity.nativeSessionId,
					workingDirectoryPath: identity.workingDirectoryPath,
					promptSha256,
					...(originalPromptSha256 ? { originalPromptSha256 } : {}),
					sendPhase: "registered",
					actualSendAttemptCount: 0,
					previousTurnId: null,
					returnedTurnId: null,
					updatedAtIso: new Date().toISOString(),
				};
				return {
					next,
					result: {
						clientUserMessageId: next.clientUserMessageId,
						...(next.ownedToolOutput ? { ownedToolOutputNamespace: next.ownedToolOutput.namespace } : {}),
						requestMayHaveBeenSent:
							next.sendPhase !== "registered" || (settled && !mayRegisterAfterInitialContention),
						previousTurnId: next.previousTurnId,
						returnedTurnId: next.returnedTurnId,
						...(next.acceptanceHistoryQueryProgress
							? { acceptanceHistoryQueryProgress: next.acceptanceHistoryQueryProgress }
							: {}),
					},
				};
			}),
		recordRequestIntent: async (previousTurnId, namespace) =>
			updateExisting((current, settled, record) => {
				if (namespace && record.source !== "owned_command_execution_result")
					throw new Error("只有所属命令结果可发送工具输出");
				if (settled || current.sendPhase !== "registered" || current.actualSendAttemptCount >= 3)
					throw new Error("原生发送已尝试或执行资格已终止，只允许补证");
				return {
					...current,
					sendPhase: "request_intent_persisted",
					previousTurnId,
					...(namespace ? { ownedToolOutput: { namespace } } : {}),
				};
			}),
		recordRequestInvoked: async () =>
			updateExisting((current) => {
				if (current.sendPhase === "registered") throw new Error("原生发送必须先持久记录意图");
				return {
					...current,
					sendPhase: current.sendPhase === "native_accepted" ? "native_accepted" : "request_invoked",
					actualSendAttemptCount: Math.max(current.actualSendAttemptCount, 1),
				};
			}),
		recordRequestNotInvoked: async () =>
			updateExisting((current) => {
				if (current.sendPhase !== "request_intent_persisted" || current.actualSendAttemptCount !== 0)
					throw new Error("原生请求可能已发出，不能恢复发送资格");
				return { ...current, sendPhase: "registered", previousTurnId: null, ownedToolOutput: undefined };
			}),
		recordReturnedTurn: async (returnedTurnId) => updateExisting((current) => ({ ...current, returnedTurnId })),
		recordAcceptanceHistoryQueryProgress: async (acceptanceHistoryQueryProgress) =>
			updateExisting((current) => ({ ...current, acceptanceHistoryQueryProgress })),
		recordToolOutputAcceptance: async (namespace, nativeTurnId, nativeItemId) =>
			updateExisting((current, _settled, record) => {
				if (
					record.source !== "owned_command_execution_result" ||
					current.ownedToolOutput?.namespace !== namespace ||
					current.sendPhase === "registered" ||
					(current.returnedTurnId && current.returnedTurnId !== nativeTurnId)
				)
					throw new Error("工具输出未匹配本次原生发送身份");
				return {
					...current,
					sendPhase: "native_accepted",
					acceptanceHistoryQueryProgress: undefined,
					ownedToolOutput: { namespace, accepted: { nativeItemId, nativeTurnId } },
				};
			}),
		recordAcceptance: async (evidence) =>
			updateExisting((current) => {
				if (
					current.ownedToolOutput ||
					evidence.nativeSessionId !== current.nativeSessionId ||
					evidence.clientUserMessageId !== current.clientUserMessageId
				)
					throw new Error("原生接受证据与持久发送身份不一致");
				return {
					...current,
					sendPhase: "native_accepted",
					acceptanceHistoryQueryProgress: undefined,
					historicalAcceptanceEvidence: evidence,
				};
			}),
	};
}
