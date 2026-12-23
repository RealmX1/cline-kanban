import type { QueuedTaskPromptDeliveryEntry, RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolveSessionFacets } from "../core/session-activity";
import {
	doesConversationSessionBelongToTask,
	resolveMainTaskConversationSessionId,
} from "../core/task-main-conversation-session-binding";
import { isTaskMainSessionHandoverSuspendingAutomaticActions } from "../core/task-main-session-handover-contract";
import { resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock } from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { isTaskCardShelved } from "../core/task-shelving-state";
import { hasExplicitUserStopObservationForSession } from "../state/programmatic-review-explicit-user-stop-observations";
import { loadPersistedWorkspaceStateById } from "../state/workspace-state";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import type { RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import { createRecordsStorage, resolveUserIntentRecordsRootDirectory } from "../user-intent-records/records-storage";
import { isRevisionNotificationStillPending } from "../user-intent-records/revision-patrol";

// 启动清扫时会话可能还没有接回。只有核实目标仍是入队时的会话，才让它重新走原出队门。
// 读取失败向上传播，留待巡检重查，不能当作会话已消失。
export async function checkResumedProgrammaticDeliveryTarget(
	scope: RuntimeTrpcWorkspaceScope,
	entry: QueuedTaskPromptDeliveryEntry,
	getSummary: () => RuntimeTaskSessionSummary | null,
	mayWake = false,
): Promise<"ready" | "waiting" | { failureNote: string }> {
	const link = entry.programmaticInjectionLedgerReceiptLink;
	if (link?.resumedAfterRuntimeRestartAt === undefined) return "ready";
	const target = link.waitTarget;
	const { workspaceId } = scope;
	const hostId = entry.workspaceTaskId ?? entry.taskId;
	const { board, sessions } = await loadPersistedWorkspaceStateById(workspaceId);
	const column = board.columns.find((item) => item.cards.some((card) => card.id === hostId));
	const card = column?.cards.find((item) => item.id === hostId);
	if (!card || (target?.taskCreatedAt !== undefined && card.createdAt !== target.taskCreatedAt))
		return { failureNote: "目标任务已删除或换代。" };
	if (isTaskCardShelved(card)) return { failureNote: "目标任务已搁置。" };
	if (column?.id === "trash" || column?.id === "backlog") return { failureNote: "目标任务已结案或尚未启动。" };
	if (resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card)) return "waiting";
	const { explicitlyStoppedSessionIds } = await createTaskConversationSessionOperationStore().read(scope);
	if (explicitlyStoppedSessionIds.includes(hostId) || explicitlyStoppedSessionIds.includes(entry.taskId))
		return { failureNote: "用户已对目标任务或会话执行 Stop。" };
	if (isTaskMainSessionHandoverSuspendingAutomaticActions(card)) return "waiting";
	if (
		(target?.addressedMainSession ?? entry.taskId === hostId) &&
		resolveMainTaskConversationSessionId(card) !== entry.taskId
	)
		return { failureNote: "目标任务已切换主会话。" };
	const live = getSummary();
	const summary = live ?? sessions[entry.taskId];
	if (!summary || summary.taskId !== entry.taskId || !doesConversationSessionBelongToTask(summary, hostId))
		return { failureNote: "目标会话不存在或归属已变。" };
	if (await hasExplicitUserStopObservationForSession({ workspaceId, summary }))
		return { failureNote: "用户已对目标会话执行 Stop。" };
	const { liveness } = resolveSessionFacets(summary);
	if (liveness === "starting" || liveness === "retrying") return "waiting";
	if (liveness !== "live" && !mayWake) return { failureNote: "目标会话已结束。" };
	if (!live) return "waiting";
	const incarnation = summary.runtimeSessionIncarnationId;
	const nativeId = summary.agentNativeConversationSessionIdentity?.nativeSessionId;
	// 空闲回收后唤醒会换运行代次。普通消息可以凭同一原生对话确认，独立原生回合还须同代。
	if (
		(target?.runtimeSessionIncarnationId &&
			incarnation &&
			target.runtimeSessionIncarnationId !== incarnation &&
			(entry.requiredNativeIndependentUserTurnSessionId || !target.nativeSessionId)) ||
		(target?.nativeSessionId && nativeId && target.nativeSessionId !== nativeId) ||
		(!target?.runtimeSessionIncarnationId &&
			!target?.nativeSessionId &&
			summary.startedAt != null &&
			summary.startedAt > entry.enqueuedAt)
	)
		return { failureNote: "目标会话已换代或切换了原生对话。" };
	if (
		(!incarnation && !mayWake) ||
		(target?.nativeSessionId && !nativeId) ||
		(!target?.runtimeSessionIncarnationId && !target?.nativeSessionId && summary.startedAt == null)
	)
		return "waiting";
	if (link.injectionSource === "user-intent" || link.injectionSource === "user-intent-records") {
		const pending = await isRevisionNotificationStillPending(
			createRecordsStorage(resolveUserIntentRecordsRootDirectory()),
			{ workspaceId, taskId: hostId, taskCreatedAt: card.createdAt },
			link.injectionLedgerIdempotencyKey,
			entry.text,
		);
		if (!pending) return { failureNote: "改口通知的决定或任务依赖已变。" };
	}
	return "ready";
}
