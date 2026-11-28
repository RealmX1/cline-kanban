import type {
	InterWorkUnitRelationLedgerEventDraft,
	KanbanActor,
	KanbanBoardCardWorkUnitQualifiedReference,
} from "../core/inter-work-unit-relation-ledger-event-contract";
import type { PeerTaskClaimInitiatorLedgerActorEnvelope } from "../core/peer-task-claim-local-contract";
import type {
	TaskCreationOrigin,
	TaskCreationOriginImportedFromSourceKanbanInstanceCardEventPayload,
} from "../core/task-creation-origin-contract";
import { startBackgroundLedgerEventRecordingBoundToActiveKanbanRuntimeLiveCaptureWithoutBlocking } from "./kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";

// ad16b：跨实例认领（或复制为独立新任务）之后，在本机账本写「来源卡的创始来源导入」（契约由 10d58 定义）。
//
// - 主语是本机新卡；行动者是认领发起人（只进迁移来历，不顶替创建者）。旧记录没存发起人的行动者时记在认领服务名下。
// - 快照已由认领作业直连来源读出并换算到本机命名空间（buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead）。
// - 不阻塞：认领的成败与执行归属都不等它；记不进去只告警，runtime 启动恢复时按幂等键再写一次。

const PEER_TASK_CLAIM_SERVICE_COMPONENT_NAME = "peer_task_claim_service";

export interface TaskCreationOriginImportAtPeerInstanceClaim {
	claimId: string;
	subjectKanbanBoardCard: KanbanBoardCardWorkUnitQualifiedReference;
	sourcePersistentKanbanInstanceId: string;
	sourceKanbanInstanceDisplayName: string | null;
	// 来源实例命名空间里的裸 workspaceId。
	sourceWorkspaceId: string;
	sourceTaskId: string;
	sourceTaskIncarnationCreatedAtEpochMs: number;
	importedTaskCreationOriginSnapshot: TaskCreationOrigin;
	claimInitiatorLedgerActorEnvelope: PeerTaskClaimInitiatorLedgerActorEnvelope | null;
}

export function buildIdempotencyKeyOfTaskCreationOriginImportedAtPeerInstanceClaimEvent(claimId: string): string {
	return `${claimId}:creation-origin-import`;
}

export function buildTaskCreationOriginImportedAtPeerInstanceClaimEventDraft(
	input: TaskCreationOriginImportAtPeerInstanceClaim,
	capturingKanbanRuntimeInstance: InterWorkUnitRelationLedgerEventDraft["capturingKanbanRuntimeInstance"],
	occurredAt: number,
): InterWorkUnitRelationLedgerEventDraft {
	const eventPayload: TaskCreationOriginImportedFromSourceKanbanInstanceCardEventPayload = {
		subjectKanbanBoardCard: input.subjectKanbanBoardCard,
		sourceKanbanBoardCardOnOtherKanbanInstance: {
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: input.sourcePersistentKanbanInstanceId,
			workUnitInOwningKanbanInstanceNamespace: {
				workUnitType: "kanban_board_card",
				workspaceId: input.sourceWorkspaceId,
				taskId: input.sourceTaskId,
				taskIncarnationCreatedAtEpochMs: input.sourceTaskIncarnationCreatedAtEpochMs,
			},
		},
		sourceKanbanInstanceDisplayNameAtClaim: input.sourceKanbanInstanceDisplayName,
		importedTaskCreationOriginSnapshot: input.importedTaskCreationOriginSnapshot,
	};
	const envelope = input.claimInitiatorLedgerActorEnvelope;
	// 行动者来自本机解析器的结果，落盘时按 passthrough 读回；这里只恢复类型。
	const actor: KanbanActor = envelope
		? (envelope.resolvedKanbanActor as KanbanActor)
		: {
				kanbanActorKind: "kanban_runtime_system_component",
				kanbanRuntimeSystemComponentName: PEER_TASK_CLAIM_SERVICE_COMPONENT_NAME,
			};
	return {
		eventFamily: "task_mutation_event",
		eventKind: "task_creation_origin_imported_from_source_kanban_instance_card",
		occurredAt,
		actor,
		actorNativeConversationSessionIdentity: envelope?.actorNativeConversationSessionIdentity ?? null,
		actorKanbanTaskConversationSessionId: envelope?.actorKanbanTaskConversationSessionId ?? null,
		actorRepositoryIdentityAtEventTime: envelope?.actorRepositoryIdentityAtEventTime ?? null,
		onBehalfOfInitiatingWorkUnit: null,
		causedBySystemExecutedCause: null,
		recordCaptureChannel: "live_runtime_capture",
		capturingKanbanRuntimeInstance,
		invokingKanbanCliCodeVersion: envelope?.invokingKanbanCliCodeVersion ?? null,
		occurredAtConversationTurnReference: null,
		idempotencyKey: buildIdempotencyKeyOfTaskCreationOriginImportedAtPeerInstanceClaimEvent(input.claimId),
		subjectWorkspaceId: input.subjectKanbanBoardCard.workspaceId,
		subjectTaskId: input.subjectKanbanBoardCard.taskId,
		eventPayload,
	};
}

// 写进本机账本（或确认此前已写过）之后调用 onRecorded；没有激活的 live 捕获（CLI 进程、单测）时静默跳过。
export function recordTaskCreationOriginImportedAtPeerInstanceClaimWithoutBlocking(
	input: TaskCreationOriginImportAtPeerInstanceClaim,
	onRecorded: () => Promise<void>,
): void {
	const occurredAt = Date.now();
	startBackgroundLedgerEventRecordingBoundToActiveKanbanRuntimeLiveCaptureWithoutBlocking({
		backgroundLedgerEventRecordingDescriptionForDiagnostics: `task creation origin imported at peer instance claim ${input.claimId}`,
		recordIntoLedgerOfBoundLiveCapture: async (boundLiveCapture) => {
			await boundLiveCapture.appendCommittedEventsSkippingDraftsWhoseIdempotencyKeyIsAlreadyRecordedIntoLedgerOfBoundLiveCapture(
				{
					eventDrafts: [
						buildTaskCreationOriginImportedAtPeerInstanceClaimEventDraft(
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
