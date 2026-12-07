import { resolveRuntimeAgentSessionTransportFromSummary } from "../core/agent-catalog";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { doesConversationSessionBelongToTask } from "../core/task-main-conversation-session-binding";
import type { RecoverableHookReviewLifecycleEventDeliveries } from "../state/recoverable-hook-review-lifecycle-event-deliveries";
import type { BacklogTaskStartReadinessOperation } from "./backlog-task-start-readiness-operation-store";

export const ORIGINAL_BACKLOG_TASK_LAUNCH_UNCONFIRMED_ERROR_MESSAGE = "尚未确认原会话已启动，请先完成 Backlog 启动。";

export interface TaskMainSessionHandoverStartContext {
	kind: "main_session_handover";
	taskIncarnationCreatedAtEpochMs: number;
	handoverId: string;
	targetTaskConversationSessionId: string;
	reportDeliveryAttempt: number;
}

export interface TaskConversationSessionCreateStartAuthorization {
	kind: "task_conversation_session_create";
	requestId: string;
	taskConversationSessionId: string;
	taskIncarnationCreatedAtEpochMs: number;
}

export type ExistingTaskSessionResumeAuthorizationReason =
	| "task_conversation_session_durable_resume"
	| "task_card_main_session_resume"
	| "programmatic_or_human_message_wake"
	| "task_owned_command_result_delivery_wake"
	| "agent_session_transport_switch";

export type TaskSessionStartAuthorization =
	| TaskMainSessionHandoverStartContext
	| { kind: "reopen_from_done"; closureOperationId: string }
	| { kind: "explicit_resume" }
	| TaskConversationSessionCreateStartAuthorization
	| { kind: "existing_session_resume"; reason: ExistingTaskSessionResumeAuthorizationReason };

export async function hasOriginalBacklogTaskLaunchOccurred(
	operation: BacklogTaskStartReadinessOperation | null,
	hasConfirmedTurnCompletion: RecoverableHookReviewLifecycleEventDeliveries["hasConfirmedTurnCompletion"],
	...sessionRecords: Readonly<Record<string, RuntimeTaskSessionSummary>>[]
): Promise<boolean> {
	if (!operation || operation.review.phase === "started") return true;
	const launch = operation.launchingSessionSnapshot;
	const launchBoundary = operation.agentProcessLaunchMayHaveBegunAtEpochMs;
	if (
		launchBoundary != null &&
		launch?.runtimeSessionIncarnationId &&
		doesConversationSessionBelongToTask(launch, operation.taskId) &&
		(operation.agentProcessLaunchConfirmedAtEpochMs ?? -Infinity) >= launchBoundary
	)
		return true;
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
		return true;
	// 重启会覆盖原进程摘要，已应用的原代回合仍能证明实际启动。
	if (
		launchBoundary != null &&
		launch?.runtimeSessionIncarnationId &&
		launch.agentId != null &&
		doesConversationSessionBelongToTask(launch, operation.taskId) &&
		(await hasConfirmedTurnCompletion({
			workspaceId: operation.workspaceId,
			taskIncarnationCreatedAtEpochMs: operation.taskIncarnationCreatedAtEpochMs,
			taskConversationSessionId: launch.taskId,
			runtimeSessionIncarnationId: launch.runtimeSessionIncarnationId,
			agentId: launch.agentId,
			capturedAtOrAfterEpochMs: launchBoundary,
		}))
	)
		return true;
	return false;
}
