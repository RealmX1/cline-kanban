import type { KanbanBoardCardWorkUnitQualifiedReference } from "@runtime-inter-work-unit-relation-ledger-event-contract";
import type { WorkUnitDisplayEntry } from "@runtime-work-unit-relation-read-api-contract";
import {
	assertNeverRecordedRelationEndpointWorkUnitType,
	STANDALONE_SESSION_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON,
	WORK_UNIT_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON,
} from "@/hooks/work-unit-on-other-kanban-instance-display";
import type { WorkUnitRelationNeighborPresentation } from "@/hooks/work-unit-relation-neighborhood-panel-presentation-model";

const STANDALONE_SESSION_PREVIEW_UNAVAILABLE_REASON = "这是独立会话，没有对应的任务卡片。";

function describeWhyDisplayEntryCannotBePreviewedAsLocalTaskCard(entry: WorkUnitDisplayEntry): string | null {
	const workUnit = entry.workUnit;
	switch (workUnit.workUnitType) {
		case "kanban_board_card":
			return entry.kanbanBoardCardIdentity?.permanentlyRemovedFromBoardAt != null
				? "这张卡已被永久删除，只剩关系账本里的墓碑记录。"
				: null;
		case "kanban_unmanaged_standalone_agent_conversation_session":
			return STANDALONE_SESSION_PREVIEW_UNAVAILABLE_REASON;
		case "kanban_work_unit_on_other_kanban_instance":
			return workUnit.workUnitInOwningKanbanInstanceNamespace.workUnitType === "kanban_board_card"
				? WORK_UNIT_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON
				: STANDALONE_SESSION_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON;
		default:
			return assertNeverRecordedRelationEndpointWorkUnitType(workUnit);
	}
}

export interface RelationTaskCardPreviewTarget {
	workUnitKey: string;
	title: string;
	task: KanbanBoardCardWorkUnitQualifiedReference | null;
	workspaceRepositoryPath: string | null;
	unavailableReason: string | null;
}

export function buildRelationTaskCardPreviewTargetFromDisplayEntry(
	entry: WorkUnitDisplayEntry | undefined,
	workUnitKey: string,
	title: string,
): RelationTaskCardPreviewTarget {
	return {
		workUnitKey,
		title,
		task:
			entry?.workUnit.workUnitType === "kanban_board_card"
				? (entry.kanbanBoardCardIdentity?.kanbanBoardCard ?? entry.workUnit)
				: null,
		workspaceRepositoryPath: entry?.kanbanBoardCardIdentity?.workspaceRepositoryPath ?? null,
		unavailableReason: !entry
			? workUnitKey === "pending-task-creation"
				? "任务尚未创建，创建后才能预览完整卡片。"
				: "尚未取得这项工作单元的完整身份，无法预览任务卡片。"
			: describeWhyDisplayEntryCannotBePreviewedAsLocalTaskCard(entry),
	};
}

export function buildRelationTaskCardPreviewTargetFromNeighbor(
	neighbor: WorkUnitRelationNeighborPresentation,
): RelationTaskCardPreviewTarget {
	switch (neighbor.neighborWorkUnitType) {
		case "kanban_unmanaged_standalone_agent_conversation_session":
			return {
				workUnitKey: neighbor.neighborWorkUnitKey,
				title: neighbor.neighborWorkUnitDisplayLabel,
				task: null,
				workspaceRepositoryPath: null,
				unavailableReason: STANDALONE_SESSION_PREVIEW_UNAVAILABLE_REASON,
			};
		case "kanban_work_unit_on_other_kanban_instance":
			return {
				workUnitKey: neighbor.neighborWorkUnitKey,
				title: neighbor.neighborWorkUnitDisplayLabel,
				task: null,
				workspaceRepositoryPath: null,
				unavailableReason: neighbor.neighborKanbanBoardCardOnOtherKanbanInstance
					? WORK_UNIT_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON
					: STANDALONE_SESSION_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON,
			};
		case "kanban_board_card":
			break;
		default:
			return assertNeverRecordedRelationEndpointWorkUnitType(neighbor);
	}
	return {
		workUnitKey: neighbor.neighborWorkUnitKey,
		title: neighbor.neighborKanbanBoardCardCurrentTitle ?? neighbor.neighborWorkUnitDisplayLabel,
		task: {
			workUnitType: "kanban_board_card",
			workspaceId: neighbor.neighborKanbanBoardCardWorkspaceId,
			taskId: neighbor.neighborKanbanBoardCardTaskId,
			taskIncarnationCreatedAtEpochMs: neighbor.neighborKanbanBoardCardTaskIncarnationCreatedAtEpochMs,
		},
		workspaceRepositoryPath: neighbor.neighborKanbanBoardCardWorkspaceRepositoryPath,
		// 项目可用性随宿主广播变化，由布局在读取时判断；这里只保留不会自行恢复的墓碑状态。
		unavailableReason:
			neighbor.neighborKanbanBoardCardPresenceOnBoardStatus === "permanently_removed_from_kanban_board_tombstone"
				? "这张卡已被永久删除，只剩关系账本里的墓碑记录。"
				: null,
	};
}
