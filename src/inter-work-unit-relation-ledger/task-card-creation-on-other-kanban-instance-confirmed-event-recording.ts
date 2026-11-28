import type { InterWorkUnitRelationLedgerEventDraft } from "../core/inter-work-unit-relation-ledger-event-contract";
import {
	buildIdempotencyKeyOfTaskCardCreationOnOtherKanbanInstanceConfirmedEvent,
	type TaskCardCreationOnOtherKanbanInstanceConfirmedEventPayload,
} from "../core/task-creation-origin-contract";
import type { ResolvedKanbanActorWithEventEnvelopeContext } from "./kanban-actor-resolution-from-request-origin-evidence";
import { startBackgroundLedgerEventRecordingBoundToActiveKanbanRuntimeLiveCaptureWithoutBlocking } from "./kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";

// 10d58：发起方（来访实例）在跨实例建卡得到确认后，在本机账本补记「本机的谁在另一实例上建了哪张卡」，
// 本机的来源卡因此能看到它派生出的、属于另一实例的卡。
//
// - 不阻塞：建卡应答原样交还调用方之后才在后台记；记不进去只告警，不改变建卡结果。
// - 幂等：键 = 所属实例 + workspace + taskId + 代次，回执丢失后重试、按原键查到同一张卡，都只有一条。
// - 主语是另一实例上的卡：subjectWorkspaceId / subjectTaskId 留 null，限定 ID 与对方的裸 ID 都不进本机索引；
//   payload 用 subjectKanbanBoardCardOnOtherKanbanInstance 这个键，身份投影不会把它当本机卡。
export interface TaskCardCreationOnOtherKanbanInstanceConfirmation {
	owningPersistentKanbanInstanceId: string;
	owningKanbanInstanceDisplayName: string | null;
	// 所属实例命名空间里的裸 workspaceId。
	workspaceIdOnOwningKanbanInstance: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
	peerInstanceOriginatedBacklogTaskCreationIdempotencyKey: string | null;
	confirmedByProcedurePath: string;
	localRequestOriginActor: ResolvedKanbanActorWithEventEnvelopeContext;
}

export function buildTaskCardCreationOnOtherKanbanInstanceConfirmedEventDraft(
	confirmation: TaskCardCreationOnOtherKanbanInstanceConfirmation,
	capturingKanbanRuntimeInstance: InterWorkUnitRelationLedgerEventDraft["capturingKanbanRuntimeInstance"],
	occurredAt: number,
): InterWorkUnitRelationLedgerEventDraft {
	const eventPayload: TaskCardCreationOnOtherKanbanInstanceConfirmedEventPayload = {
		subjectKanbanBoardCardOnOtherKanbanInstance: {
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: confirmation.owningPersistentKanbanInstanceId,
			workUnitInOwningKanbanInstanceNamespace: {
				workUnitType: "kanban_board_card",
				workspaceId: confirmation.workspaceIdOnOwningKanbanInstance,
				taskId: confirmation.taskId,
				taskIncarnationCreatedAtEpochMs: confirmation.taskIncarnationCreatedAtEpochMs,
			},
		},
		owningKanbanInstanceDisplayNameAtConfirmation: confirmation.owningKanbanInstanceDisplayName,
		peerInstanceOriginatedBacklogTaskCreationIdempotencyKey:
			confirmation.peerInstanceOriginatedBacklogTaskCreationIdempotencyKey,
		confirmedByProcedurePath: confirmation.confirmedByProcedurePath,
	};
	const actor = confirmation.localRequestOriginActor;
	return {
		eventFamily: "task_mutation_event",
		eventKind: "task_card_creation_on_other_kanban_instance_confirmed",
		occurredAt,
		actor: actor.resolvedKanbanActor,
		actorNativeConversationSessionIdentity: actor.actorNativeConversationSessionIdentity,
		actorKanbanTaskConversationSessionId: actor.actorKanbanTaskConversationSessionId,
		actorRepositoryIdentityAtEventTime: actor.actorRepositoryIdentityAtEventTime,
		onBehalfOfInitiatingWorkUnit: null,
		causedBySystemExecutedCause: null,
		recordCaptureChannel: "live_runtime_capture",
		capturingKanbanRuntimeInstance,
		invokingKanbanCliCodeVersion: actor.invokingKanbanCliCodeVersion,
		occurredAtConversationTurnReference: null,
		idempotencyKey: buildIdempotencyKeyOfTaskCardCreationOnOtherKanbanInstanceConfirmedEvent({
			owningPersistentKanbanInstanceId: confirmation.owningPersistentKanbanInstanceId,
			workspaceId: confirmation.workspaceIdOnOwningKanbanInstance,
			taskId: confirmation.taskId,
			taskIncarnationCreatedAtEpochMs: confirmation.taskIncarnationCreatedAtEpochMs,
		}),
		subjectWorkspaceId: null,
		subjectTaskId: null,
		eventPayload,
	};
}

export function recordTaskCardCreationOnOtherKanbanInstanceConfirmedWithoutBlocking(
	confirmation: TaskCardCreationOnOtherKanbanInstanceConfirmation,
): void {
	const occurredAt = Date.now();
	startBackgroundLedgerEventRecordingBoundToActiveKanbanRuntimeLiveCaptureWithoutBlocking({
		backgroundLedgerEventRecordingDescriptionForDiagnostics: `task card ${confirmation.taskId} created on other Kanban instance ${confirmation.owningPersistentKanbanInstanceId}`,
		recordIntoLedgerOfBoundLiveCapture: async (boundLiveCapture) => {
			await boundLiveCapture.appendCommittedEventsSkippingDraftsWhoseIdempotencyKeyIsAlreadyRecordedIntoLedgerOfBoundLiveCapture(
				{
					eventDrafts: [
						buildTaskCardCreationOnOtherKanbanInstanceConfirmedEventDraft(
							confirmation,
							boundLiveCapture.capturingKanbanRuntimeInstance,
							occurredAt,
						),
					],
				},
			);
		},
	});
}
