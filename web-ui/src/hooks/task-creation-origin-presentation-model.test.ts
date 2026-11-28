import type { GetTaskCreationOriginResponse, TaskCreationOrigin } from "@runtime-task-creation-origin-contract";
import { describe, expect, it } from "vitest";
import { buildTaskCreationOriginPresentation } from "@/hooks/task-creation-origin-presentation-model";

const LOCAL_INSTANCE_ID = "aaaaaaaaaaaa";
const PEER_INSTANCE_ID = "bbbbbbbbbbbb";
const SOURCE_CARD = {
	workUnitType: "kanban_board_card" as const,
	workspaceId: "project-original",
	taskId: "s0001",
	taskIncarnationCreatedAtEpochMs: 10,
};

function buildOrigin(overrides: Partial<TaskCreationOrigin>): TaskCreationOrigin {
	return {
		recordState: "recorded",
		notRecordedReason: null,
		unavailableReason: null,
		subjectKanbanBoardCard: { ...SOURCE_CARD, taskId: "c0001", taskIncarnationCreatedAtEpochMs: 20 },
		createdAt: 20,
		creator: {
			creatorCategory: "agent",
			creatorKanbanActorKind: "kanban_board_card_work_unit",
			undeterminableReason: null,
			undeterminableReasonDetail: null,
			kanbanRuntimeSystemComponentName: null,
			webUiClientSideAutomationInitiator: null,
			declaredByOtherKanbanInstanceUnverified: false,
		},
		creationKanbanInstance: {
			persistentKanbanInstanceId: LOCAL_INSTANCE_ID,
			displayName: "ws-a",
			isOwningKanbanInstanceOfThisRecord: true,
			verification: "recorded_by_owning_kanban_instance_ledger",
		},
		derivationSource: null,
		derivationSourceConversationSession: null,
		creationOriginSource: "owning_kanban_instance_ledger",
		migrationHistory: [],
		creationLedgerEventId: "event-1",
		...overrides,
	};
}

function present(origin: TaskCreationOrigin, response: Partial<GetTaskCreationOriginResponse> = {}) {
	return buildTaskCreationOriginPresentation({
		taskCreationOriginReadOutcome: "read",
		response: {
			taskCreationOrigin: origin,
			owningKanbanInstance: { persistentKanbanInstanceId: LOCAL_INSTANCE_ID, displayName: "ws-a" },
			readerPersistentKanbanInstanceId: LOCAL_INSTANCE_ID,
			...response,
		},
	});
}

function expectRecorded(presentation: ReturnType<typeof present>) {
	if (presentation.taskCreationOriginPresentationState !== "recorded") {
		throw new Error(`expected recorded, got ${presentation.taskCreationOriginPresentationState}`);
	}
	return presentation;
}

describe("任务创始来源展示模型（10d58）", () => {
	it("派生来源是同机迁移过的本机卡：按它当前所在的项目打开，而不是锚点里最初的项目", () => {
		const presentation = expectRecorded(
			present(
				buildOrigin({
					derivationSource: {
						derivedFromWorkUnit: SOURCE_CARD,
						derivedFromWorkUnitDisplayLabel: null,
						derivedFromKanbanBoardCardCurrentWorkspaceId: "project-moved",
						derivationKind: "created_by_acting_work_unit",
						provenanceRelationId: "recorded-relation-1",
						declaredByOtherKanbanInstanceUnverified: false,
					},
				}),
			),
		);
		expect(presentation.derivedFrom?.openTarget).toEqual({
			projectId: "project-moved",
			taskId: "s0001",
			taskIncarnationCreatedAtEpochMs: 10,
		});
		// 没给当前项目（旧 runtime / null）时回落到锚点的项目。
		const withoutCurrentWorkspace = expectRecorded(
			present(
				buildOrigin({
					derivationSource: {
						derivedFromWorkUnit: SOURCE_CARD,
						derivedFromWorkUnitDisplayLabel: null,
						derivedFromKanbanBoardCardCurrentWorkspaceId: null,
						derivationKind: "created_by_acting_work_unit",
						provenanceRelationId: null,
						declaredByOtherKanbanInstanceUnverified: false,
					},
				}),
			),
		);
		expect(withoutCurrentWorkspace.derivedFrom?.openTarget?.projectId).toBe("project-original");
	});

	it("经转发读另一台设备上的卡：派生自那台设备自己的卡时按限定项目 ID 打开，标签用所属设备的名字", () => {
		const presentation = expectRecorded(
			present(
				buildOrigin({
					derivationSource: {
						derivedFromWorkUnit: {
							workUnitType: "kanban_work_unit_on_other_kanban_instance",
							owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
							workUnitInOwningKanbanInstanceNamespace: SOURCE_CARD,
						},
						derivedFromWorkUnitDisplayLabel: null,
						derivationKind: "created_by_acting_work_unit",
						provenanceRelationId: "recorded-relation-1",
						declaredByOtherKanbanInstanceUnverified: false,
					},
				}),
				{
					owningKanbanInstance: { persistentKanbanInstanceId: PEER_INSTANCE_ID, displayName: "ws-b" },
					readerPersistentKanbanInstanceId: LOCAL_INSTANCE_ID,
				},
			),
		);
		expect(presentation.derivedFrom).toMatchObject({
			derivedFromLabel: "ws-b 上的任务 s0001",
			openTarget: {
				projectId: `${PEER_INSTANCE_ID}~project-original`,
				taskId: "s0001",
				taskIncarnationCreatedAtEpochMs: 10,
			},
		});
	});

	it.each([
		["not_derived_from_a_work_unit", "无（不是从其他工作单元派生的）"],
		["not_determinable", "未能判定（证据不足，不确定是否派生自其他任务）"],
		[undefined, "未记录派生来源"],
		[null, "未记录派生来源"],
	] as const)("没有派生来源：derivationSourceAbsence=%s → %s", (derivationSourceAbsence, expectedText) => {
		const origin = buildOrigin({});
		if (derivationSourceAbsence !== undefined) origin.derivationSourceAbsence = derivationSourceAbsence;
		const presentation = expectRecorded(present(origin));
		expect(presentation.derivedFrom).toBeNull();
		expect(presentation.derivedFromAbsenceText).toBe(expectedText);
	});

	it("从另一台设备认领、没导入创始来源：未记录及原因", () => {
		const presentation = present(
			buildOrigin({
				recordState: "not_recorded",
				notRecordedReason: "claimed_from_other_kanban_instance_without_imported_creation_origin",
				creator: null,
				creationKanbanInstance: null,
			}),
		);
		expect(presentation).toMatchObject({
			taskCreationOriginPresentationState: "not_recorded",
			notRecordedReasonText: "未记录：这张卡从另一台设备认领而来，没有导入它的创始来源。",
		});
	});

	it("应答形状出乎意料时不抛错，只给「暂不可读」", () => {
		const malformed = buildOrigin({}) as unknown as Record<string, unknown>;
		malformed.migrationHistory = null;
		const presentation = buildTaskCreationOriginPresentation({
			taskCreationOriginReadOutcome: "read",
			response: {
				taskCreationOrigin: malformed as unknown as TaskCreationOrigin,
				owningKanbanInstance: null,
				readerPersistentKanbanInstanceId: null,
			},
		});
		expect(presentation.taskCreationOriginPresentationState).toBe("unavailable");
	});

	it("另一实例引用的内层缺失时标签仍能生成，不抛错", () => {
		const presentation = expectRecorded(
			present(
				buildOrigin({
					derivationSource: {
						derivedFromWorkUnit: {
							workUnitType: "kanban_work_unit_on_other_kanban_instance",
							owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
						} as unknown as NonNullable<TaskCreationOrigin["derivationSource"]>["derivedFromWorkUnit"],
						derivedFromWorkUnitDisplayLabel: null,
						derivationKind: "created_by_acting_work_unit",
						provenanceRelationId: null,
						declaredByOtherKanbanInstanceUnverified: true,
					},
				}),
			),
		);
		expect(presentation.derivedFrom).toMatchObject({
			derivedFromLabel: `${PEER_INSTANCE_ID} 上的工作单元`,
			openTarget: null,
		});
	});
});
