import type {
	InterWorkUnitRelationLedgerEventDraft,
	KanbanBoardCardWorkUnitQualifiedReference,
} from "../core/inter-work-unit-relation-ledger-event-contract";
import {
	buildIdempotencyKeyOfTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEvent,
	type PeerInstanceTaskIncarnationReference,
	type TaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEventPayload,
} from "../core/peer-task-claim-contract";
import { startBackgroundLedgerEventRecordingBoundToActiveKanbanRuntimeLiveCaptureWithoutBlocking } from "./kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";

// ad16b M9：迁出方（A）写 released 之后，在本机账本记下「来源卡在另一实例上由哪张卡接续」。
//
// - 主语是本机已迁出的来源卡；接续卡用 10d58 的「另一实例上的工作单元」引用（所属实例 = 认领方）。
// - 行动者是迁出服务系统组件，不填 onBehalfOf：发起认领的是另一实例上的谁，本机核实不了，审计看来访记录。
// - 不阻塞：执行归属的转移不等它；记不进去只告警，runtime 启动恢复时按幂等键再写一次。

const PEER_TASK_RELEASE_SERVICE_COMPONENT_NAME = "peer_task_release_service";

export interface TaskContinuationOnOtherKanbanInstanceAfterPeerTaskRelease {
	grantId: string;
	peerTaskClaimId: string;
	subjectKanbanBoardCard: KanbanBoardCardWorkUnitQualifiedReference;
	continuingPersistentKanbanInstanceId: string;
	continuingKanbanInstanceDisplayName: string | null;
	// 接续卡在认领方实例命名空间里的身份（裸 workspaceId）。
	continuedAsTaskOnContinuingKanbanInstance: PeerInstanceTaskIncarnationReference;
	releasedAtEpochMs: number;
}

export function buildTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEventDraft(
	input: TaskContinuationOnOtherKanbanInstanceAfterPeerTaskRelease,
	capturingKanbanRuntimeInstance: InterWorkUnitRelationLedgerEventDraft["capturingKanbanRuntimeInstance"],
	occurredAt: number,
): InterWorkUnitRelationLedgerEventDraft {
	const eventPayload: TaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEventPayload = {
		subjectKanbanBoardCard: input.subjectKanbanBoardCard,
		continuedAsKanbanBoardCardOnOtherKanbanInstance: {
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: input.continuingPersistentKanbanInstanceId,
			workUnitInOwningKanbanInstanceNamespace: {
				workUnitType: "kanban_board_card",
				workspaceId: input.continuedAsTaskOnContinuingKanbanInstance.workspaceId,
				taskId: input.continuedAsTaskOnContinuingKanbanInstance.taskId,
				taskIncarnationCreatedAtEpochMs:
					input.continuedAsTaskOnContinuingKanbanInstance.taskIncarnationCreatedAtEpochMs,
			},
		},
		continuingKanbanInstanceDisplayNameAtRelease: input.continuingKanbanInstanceDisplayName,
		peerTaskClaimId: input.peerTaskClaimId,
		releasedAtEpochMs: input.releasedAtEpochMs,
	};
	return {
		eventFamily: "task_mutation_event",
		eventKind: "task_continued_on_other_kanban_instance_after_peer_task_release",
		occurredAt,
		actor: {
			kanbanActorKind: "kanban_runtime_system_component",
			kanbanRuntimeSystemComponentName: PEER_TASK_RELEASE_SERVICE_COMPONENT_NAME,
		},
		actorNativeConversationSessionIdentity: null,
		actorKanbanTaskConversationSessionId: null,
		actorRepositoryIdentityAtEventTime: null,
		onBehalfOfInitiatingWorkUnit: null,
		causedBySystemExecutedCause: null,
		recordCaptureChannel: "live_runtime_capture",
		capturingKanbanRuntimeInstance,
		invokingKanbanCliCodeVersion: null,
		occurredAtConversationTurnReference: null,
		idempotencyKey: buildIdempotencyKeyOfTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEvent({
			grantId: input.grantId,
			peerTaskClaimId: input.peerTaskClaimId,
		}),
		subjectWorkspaceId: input.subjectKanbanBoardCard.workspaceId,
		subjectTaskId: input.subjectKanbanBoardCard.taskId,
		eventPayload,
	};
}

// 写进本机账本（或确认此前已写过）之后调用 onRecorded；没有激活的 live 捕获（CLI 进程、单测）时静默跳过。
export function recordTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseWithoutBlocking(
	input: TaskContinuationOnOtherKanbanInstanceAfterPeerTaskRelease,
	onRecorded: () => Promise<void>,
): void {
	const occurredAt = Date.now();
	startBackgroundLedgerEventRecordingBoundToActiveKanbanRuntimeLiveCaptureWithoutBlocking({
		backgroundLedgerEventRecordingDescriptionForDiagnostics: `task continued on other kanban instance after peer task release ${input.peerTaskClaimId}`,
		recordIntoLedgerOfBoundLiveCapture: async (boundLiveCapture) => {
			await boundLiveCapture.appendCommittedEventsSkippingDraftsWhoseIdempotencyKeyIsAlreadyRecordedIntoLedgerOfBoundLiveCapture(
				{
					eventDrafts: [
						buildTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEventDraft(
							input,
							boundLiveCapture.capturingKanbanRuntimeInstance,
							occurredAt,
						),
					],
				},
			);
			await onRecorded();
		},
	});
}
