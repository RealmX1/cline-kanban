import { describe, expect, it } from "vitest";
import { buildRelationTaskCardPreviewTargetFromNeighbor } from "@/hooks/relation-task-card-preview-target";
import { buildWorkUnitRelationNeighborhoodPanelPresentation } from "@/hooks/work-unit-relation-neighborhood-panel-presentation-model";
import {
	buildOtherKanbanInstanceDisplayEntryForTest,
	buildOtherKanbanInstanceKanbanBoardCardForTest,
	buildRecordedRelationForTest,
	buildRelationNeighborhoodSummaryResponseForTest,
	CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST,
	subjectKanbanBoardCardDisplayEntryForTest,
} from "@/hooks/work-unit-relation-neighborhood-summary-response-test-fixtures";

const PEER_INSTANCE_ID = "bbbbbbbbbbbb";
const peerCard = buildOtherKanbanInstanceKanbanBoardCardForTest({
	owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
	workspaceId: "cline-kanban",
	taskId: "cc1b8",
});
const qualifiedPeerWorkspaceId = `${PEER_INSTANCE_ID}~cline-kanban`;

function buildPresentation(input: {
	recordedRelationKindSpecificAttributes?: Record<string, unknown>;
	owningKanbanInstanceDisplayName?: string | null;
	knownQualifiedPeerProject?: boolean;
}) {
	return buildWorkUnitRelationNeighborhoodPanelPresentation({
		relationNeighborhoodSummary: buildRelationNeighborhoodSummaryResponseForTest({
			subjectWorkUnit: subjectKanbanBoardCardDisplayEntryForTest,
			neighborWorkUnits: [
				buildOtherKanbanInstanceDisplayEntryForTest(
					peerCard,
					input.owningKanbanInstanceDisplayName === undefined ? "ws-b" : input.owningKanbanInstanceDisplayName,
				),
			],
			recordedRelations: [
				buildRecordedRelationForTest({
					relationId: "relation-created-by-peer-card",
					relationKind: "provenance_created_by",
					relationStatementSubjectWorkUnitRef: subjectKanbanBoardCardDisplayEntryForTest.workUnit,
					relationStatementAnchorWorkUnitRef: peerCard,
					isCreationTimePrimaryProvenanceOfSubjectCard: true,
					recordedRelationKindSpecificAttributes: input.recordedRelationKindSpecificAttributes ?? {
						anchorIdentityDeclaredByOriginKanbanInstanceUnverified: true,
					},
				}),
			],
		}),
		currentKanbanProjectWorkspaceId: CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST,
		knownKanbanProjectByWorkspaceId: new Map(
			input.knownQualifiedPeerProject === false
				? []
				: [
						[
							qualifiedPeerWorkspaceId,
							{ kanbanProjectName: "cline-kanban @ ws-b", isKanbanProjectAvailable: true },
						],
					],
		),
	});
}

function firstVisibleSentence(presentation: ReturnType<typeof buildPresentation>) {
	const sentence = presentation.visibleSections[0]?.relationSentences[0];
	if (!sentence) throw new Error("expected a visible relation sentence");
	return sentence;
}

describe("另一台设备上的关系端点（10d58）", () => {
	it("渲染成「ws-b 上的任务 cc1b8」，经统一看板的限定项目 ID 打开，并标注对方设备自述", () => {
		const sentence = firstVisibleSentence(buildPresentation({}));
		expect(sentence.isAnchorIdentityDeclaredByOtherKanbanInstanceUnverified).toBe(true);
		expect(sentence.isImportedFromSourceKanbanInstanceAtClaim).toBe(false);
		expect(sentence.counterpartNeighbor).toMatchObject({
			neighborWorkUnitType: "kanban_work_unit_on_other_kanban_instance",
			neighborWorkUnitDisplayLabel: "ws-b 上的任务 cc1b8",
			owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			owningKanbanInstanceDisplayName: "ws-b",
			neighborKanbanBoardCardOnOtherKanbanInstance: {
				workspaceId: qualifiedPeerWorkspaceId,
				taskId: "cc1b8",
				taskIncarnationCreatedAtEpochMs: 4_000,
			},
			neighborOnOtherKanbanInstanceOpenAvailability: { isNeighborKanbanBoardCardOpenable: true },
		});
	});

	it("不做原地卡片预览，并说明原因", () => {
		const target = buildRelationTaskCardPreviewTargetFromNeighbor(
			firstVisibleSentence(buildPresentation({})).counterpartNeighbor,
		);
		expect(target.task).toBeNull();
		expect(target.unavailableReason).toContain("另一台设备上的任务");
	});

	it("显示名缺失时回落到持久实例 ID；统一看板里没有那个项目时不可打开", () => {
		const sentence = firstVisibleSentence(
			buildPresentation({ owningKanbanInstanceDisplayName: null, knownQualifiedPeerProject: false }),
		);
		expect(sentence.counterpartNeighbor).toMatchObject({
			neighborWorkUnitDisplayLabel: `${PEER_INSTANCE_ID} 上的任务 cc1b8`,
			neighborOnOtherKanbanInstanceOpenAvailability: { isNeighborKanbanBoardCardOpenable: false },
		});
	});

	it("认领导入的来源关系带「认领导入」标注", () => {
		const sentence = firstVisibleSentence(
			buildPresentation({
				recordedRelationKindSpecificAttributes: { importedFromSourceKanbanInstanceAtClaim: true },
			}),
		);
		expect(sentence.isImportedFromSourceKanbanInstanceAtClaim).toBe(true);
		expect(sentence.isAnchorIdentityDeclaredByOtherKanbanInstanceUnverified).toBe(false);
	});
});
