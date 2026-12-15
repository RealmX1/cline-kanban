import type { KanbanBoardCardWorkUnitQualifiedReference } from "@runtime-inter-work-unit-relation-ledger-event-contract";
import type { ReferenceRelationModelingDraft } from "@runtime-work-unit-relation-modeling-api-contract";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

/**
 * 打开新建任务浮窗时注入的初始草稿种子（PDV 续接任务、卡片关联任务浮层快捷新建等入口共用）。
 */
export interface TaskCreationDraftSeed {
	initializationId: string;
	workspaceId: string;
	title: string;
	prompt: string;
	referenceRelationDrafts: ReferenceRelationModelingDraft[];
}

/**
 * 基于既有本机任务卡片构造一条预挂「泛相关」关系的建卡种子；标题与正文留空供用户输入，
 * 关系类型与方向可在新建浮窗默认展开的「任务关系」区块中随时切换或移除。
 */
export function buildRelatedTaskCreationDraftSeed(
	sourceTask: KanbanBoardCardWorkUnitQualifiedReference,
): TaskCreationDraftSeed {
	return {
		initializationId: createRandomUuidV4WithInsecureContextFallback(),
		workspaceId: sourceTask.workspaceId,
		title: "",
		prompt: "",
		referenceRelationDrafts: [
			{
				draftId: createRandomUuidV4WithInsecureContextFallback(),
				replacesRelationId: null,
				expectedAssertedRelationStateVersion: null,
				counterpartWorkUnit: {
					workUnitType: "kanban_board_card",
					workspaceId: sourceTask.workspaceId,
					taskId: sourceTask.taskId,
					taskIncarnationCreatedAtEpochMs: sourceTask.taskIncarnationCreatedAtEpochMs,
				},
				relationKind: "reference_is_generally_related_with",
				currentTaskIsStatementSubject: true,
				relationAssertionRationaleOneSentence: "",
				relationAssertionEvidencePointers: [],
				assertedRelationKindSpecificAttributes: {},
			},
		],
	};
}
