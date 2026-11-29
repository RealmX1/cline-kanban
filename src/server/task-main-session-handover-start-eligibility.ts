import type { BacklogTaskStartReadinessOperation } from "../backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { resolveRuntimeAgentSessionTransportFromSummary } from "../core/agent-catalog";
import type { RuntimeBoardCard, RuntimeBoardColumnId, RuntimeTaskSessionSummary } from "../core/api-contract";
import {
	doesConversationSessionBelongToTask,
	resolveMainTaskConversationSessionId,
} from "../core/task-main-conversation-session-binding";
import {
	resolveTaskMainSessionHandoverTargetAgentId,
	type TaskMainSessionHandoverRecord,
} from "../core/task-main-session-handover-contract";
import { assertTaskCardAllowsExecutionUnderPeerInstanceOwnershipTransfer } from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { isTaskCardShelved } from "../core/task-shelving-state";
import { TaskMainSessionHandoverExecutionProhibitedError } from "./codex-main-session-handover-native-fork";

export interface TaskMainSessionHandoverStartContext {
	kind: "main_session_handover";
	taskIncarnationCreatedAtEpochMs: number;
	handoverId: string;
	targetTaskConversationSessionId: string;
	reportDeliveryAttempt: number;
}

export type TaskSessionStartAuthorization =
	| TaskMainSessionHandoverStartContext
	| { kind: "reopen_from_done"; closureOperationId: string }
	| { kind: "explicit_resume" };

export class TaskMainSessionHandoverShelvedError extends TaskMainSessionHandoverExecutionProhibitedError {}

export function isTaskMainSessionHandoverPausedByExplicitStop(record: TaskMainSessionHandoverRecord | undefined) {
	return (
		record?.automaticRecovery?.classification === "execution_prohibited" &&
		record.automaticRecovery.evidenceFingerprint === "explicit-user-stop"
	);
}

export function assertTaskMainSessionHandoverCardCanExecute(
	card: RuntimeBoardCard,
	columnId: RuntimeBoardColumnId | null,
	authorizedDoneReopen = false,
): void {
	if (columnId === "backlog")
		throw new TaskMainSessionHandoverExecutionProhibitedError("请先通过 Backlog 启动入口开启任务，再交接主会话。");
	if (
		columnId === "trash" ||
		(card.taskClosureSummary?.isCurrentlyClosed && !(authorizedDoneReopen && columnId === "review"))
	)
		throw new TaskMainSessionHandoverExecutionProhibitedError("Done 任务只允许阅读历史，不能发起主会话交接。");
	if (isTaskCardShelved(card)) throw new TaskMainSessionHandoverShelvedError("请先取消搁置，再交接主会话。");
	assertTaskCardAllowsExecutionUnderPeerInstanceOwnershipTransfer(card);
}

export function assertOriginalBacklogTaskLaunchOccurred(
	operation: BacklogTaskStartReadinessOperation | null,
	...sessionRecords: Readonly<Record<string, RuntimeTaskSessionSummary>>[]
): void {
	if (!operation || operation.review.phase === "started") return;
	const launch = operation.launchingSessionSnapshot;
	const launchBoundary = operation.agentProcessLaunchMayHaveBegunAtEpochMs;
	// ACP 在实际创建子进程之前就填 startedAt，还需要进程或原生会话证据。
	if (
		launchBoundary != null &&
		launch?.runtimeSessionIncarnationId &&
		sessionRecords.some((sessions) => {
			const original = sessions[launch.taskId];
			const nativeIdentity = original?.agentNativeConversationSessionIdentity;
			const nativeIdentityWasObservedAfterLaunch =
				nativeIdentity != null &&
				nativeIdentity.sourceAgentId === original?.agentId &&
				nativeIdentity.observedAt >= launchBoundary &&
				nativeIdentity.observedAt > (launch.agentNativeConversationSessionIdentity?.observedAt ?? -Infinity);
			return (
				original?.taskId === launch.taskId &&
				original.runtimeSessionIncarnationId === launch.runtimeSessionIncarnationId &&
				original.startedAt != null &&
				(resolveRuntimeAgentSessionTransportFromSummary(original) !== "acp_stdio_subprocess" ||
					original.pid !== null ||
					nativeIdentityWasObservedAfterLaunch) &&
				doesConversationSessionBelongToTask(original, operation.taskId)
			);
		})
	)
		return;
	throw new TaskMainSessionHandoverExecutionProhibitedError(
		"尚未确认原会话已启动，请先完成 Backlog 启动，再交接主会话。",
	);
}

export function resolveTaskMainSessionHandoverForDurableTargetResume(
	card: RuntimeBoardCard | null,
	targetSessionId: string,
	allowExplicitlyStopped = false,
): TaskMainSessionHandoverRecord | null {
	const record = card?.taskMainSessionHandover;
	return card &&
		record?.targetSessionStartupCompletedAt != null &&
		record.targetTaskConversationSessionId === targetSessionId &&
		resolveMainTaskConversationSessionId(card) === targetSessionId &&
		(record.status === "awaiting_user_message" || record.status === "completed" || record.status === "failed") &&
		(record.automaticRecovery?.classification !== "execution_prohibited" ||
			(allowExplicitlyStopped && isTaskMainSessionHandoverPausedByExplicitStop(record)))
		? record
		: null;
}

export function assertTaskMainSessionHandoverStartIsCurrent(
	card: RuntimeBoardCard | null,
	columnId: RuntimeBoardColumnId | null,
	context: TaskMainSessionHandoverStartContext,
	targetSessionId: string,
	agentId: string | undefined,
): void {
	const record = card?.taskMainSessionHandover;
	if (
		!card ||
		card.createdAt !== context.taskIncarnationCreatedAtEpochMs ||
		record?.handoverId !== context.handoverId ||
		record.status !== "report_delivery_pending" ||
		record.reportDeliveryAttempt !== context.reportDeliveryAttempt ||
		record.automaticRecovery?.classification === "execution_prohibited" ||
		targetSessionId !== context.targetTaskConversationSessionId ||
		record.targetTaskConversationSessionId !== targetSessionId ||
		resolveMainTaskConversationSessionId(card) !== targetSessionId ||
		resolveTaskMainSessionHandoverTargetAgentId(record.destination) !== agentId
	)
		throw new TaskMainSessionHandoverExecutionProhibitedError("交接已停止、任务身份或接任会话已改变，未启动。");
	assertTaskMainSessionHandoverCardCanExecute(card, columnId);
}
