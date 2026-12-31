import { submittedPromptSha256 } from "../agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import type {
	InitialPromptRecovery,
	QueuedTaskPromptDeliveryEntry,
	RuntimeBoardCard,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import {
	isNeverStartedPlaceholderWithoutRuntimeIdentity,
	resolvePreferredTaskSessionSummary,
	resolveSessionFacets,
} from "../core/session-activity";
import { buildTaskSessionStartRequestFromBoardCard } from "../core/task-session-start-request-from-board-card";
import { isTaskCardShelved } from "../core/task-shelving-state";
import { doesSubmittedPromptTextMatchInitialLaunchPrompt } from "./backlog-task-initial-launch-receipt-reconciliation";
import {
	backlogTaskStartReadinessFingerprint,
	fingerprintBacklogTaskUnconditionedDirectStartInput,
} from "./backlog-task-start-readiness-evidence";
import type { BacklogTaskStartReadinessOperation } from "./backlog-task-start-readiness-operation-store";

// 读提示、受理和 spawn 前共用。缺失回执不能推断为写入前取消。任一来源已有身份或接受事实都撤销入口。
export function resolveInitialPromptRecovery(
	record: BacklogTaskStartReadinessOperation,
	card: RuntimeBoardCard,
	inMemory: RuntimeTaskSessionSummary | null,
	persisted: RuntimeTaskSessionSummary | undefined,
	entries: readonly QueuedTaskPromptDeliveryEntry[],
): InitialPromptRecovery | undefined {
	const prepared = record.launchingSessionSnapshot;
	const generation = prepared?.runtimeSessionIncarnationId;
	const promptHash = record.initialPromptSha256;
	// 旧版显式重开可能只发送了原文。仅在本次首发确实附加了复核提示时恢复同一段程序文本。
	const prompt =
		submittedPromptSha256(card.prompt) === promptHash
			? card.prompt.trim()
			: (buildTaskSessionStartRequestFromBoardCard(card, { currentReadinessOperationId: record.review.operationId })
					.prompt ?? "");
	if (
		!generation ||
		prepared.agentId !== "codex" ||
		prepared.taskId !== card.id ||
		!record.agentProcessLaunchMayHaveBegunAtEpochMs ||
		record.launchedWithoutInitialPrompt ||
		record.laterGenerationWithoutStartObserved ||
		record.acceptedRequestOriginEvidence.verifiedChairOperation ||
		!["waiting_for_evidence", "launching"].includes(record.review.phase) ||
		card.mainTaskConversationSessionId ||
		card.taskAgentSessionInitialization ||
		card.parentSessionId ||
		(card.agentId && card.agentId !== "codex") ||
		isTaskCardShelved(card) ||
		!card.prompt.trim() ||
		!promptHash ||
		submittedPromptSha256(prompt) !== promptHash
	)
		return;

	const current = resolvePreferredTaskSessionSummary(inMemory, persisted);
	if (
		!current ||
		current.startedAt == null ||
		current.pid !== null ||
		resolveSessionFacets(current).liveness !== "exited" ||
		current.agentSessionRuntimeReclamationOutcome?.runtimeSessionIncarnationId === generation
	)
		return;

	for (const session of [prepared, persisted, inMemory]) {
		if (!session || isNeverStartedPlaceholderWithoutRuntimeIdentity(session)) continue;
		// 首发/重开后的磁盘摘要可能仍是上一代。只忽略有明确时间边界且无身份或接受事实的旧副本。
		if (
			session === persisted &&
			current === inMemory &&
			current.runtimeSessionIncarnationId === generation &&
			session.runtimeSessionIncarnationId !== generation &&
			session.startedAt != null &&
			session.startedAt < record.agentProcessLaunchMayHaveBegunAtEpochMs &&
			!session.agentNativeConversationSessionIdentity &&
			!session.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover &&
			!session.agentConversationPromptSubmissionAcceptance?.nativeSessionId &&
			session.agentConversationPromptSubmissionAcceptance?.status !== "accepted"
		)
			continue;
		const acceptance = session.agentConversationPromptSubmissionAcceptance;
		if (
			session.taskId !== card.id ||
			session.agentId !== "codex" ||
			session.runtimeSessionIncarnationId !== generation ||
			session.agentNativeConversationSessionIdentity ||
			session.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover ||
			(acceptance?.runtimeSessionIncarnationId === generation &&
				(acceptance.status === "accepted" || acceptance.nativeSessionId))
		)
			return;
	}

	const startup = entries.filter(
		(entry) =>
			entry.managedDelivery?.messageType === "session_startup" &&
			entry.managedDelivery.targetRuntimeSessionIncarnationId === generation,
	);
	if (
		startup.some(
			(entry) =>
				entry.deliveryState === "settled_delivered" ||
				entry.managedDelivery?.targetNativeSessionId ||
				entry.managedDelivery?.terminalDeliveryReceipt?.status === "delivered_and_submit_confirmed" ||
				entry.managedDelivery?.terminalDeliveryReceipt?.codexNativePromptDeliveryEvidence,
		)
	)
		return;
	const notDelivered =
		startup.length > 0 &&
		startup.every((entry) => {
			const receipt = entry.managedDelivery?.terminalDeliveryReceipt;
			return (
				receipt?.status === "delivery_failed" &&
				!receipt.submissionMayHaveStarted &&
				(receipt.reason === "cancelled_before_delivery" || receipt.submissionMayHaveStarted === false) &&
				doesSubmittedPromptTextMatchInitialLaunchPrompt(entry.text, promptHash, record.handedInitialPromptSha256)
			);
		});
	return {
		runtimeSessionIncarnationId: generation,
		...(prompt !== card.prompt.trim() ? { appendedReadinessNotice: prompt.slice(card.prompt.trim().length) } : {}),
		delivery: notDelivered ? "not_delivered" : "unknown",
		startFingerprint: backlogTaskStartReadinessFingerprint([
			record.workspaceId,
			record.review.operationId,
			record.agentProcessLaunchMayHaveBegunAtEpochMs,
			promptHash,
			fingerprintBacklogTaskUnconditionedDirectStartInput(card),
		]),
	};
}
