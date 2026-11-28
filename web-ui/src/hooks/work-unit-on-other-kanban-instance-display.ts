// 10d58：「另一实例上的工作单元」（跨设备建卡、认领的来源）在界面上的公共展示规则。
// 关系面板、关联预览、关系图与创始来源共用这一份，免得各处各自拼标签、各自判断能不能打开。
// 只有记录型关系的端点会是这一型；写入面（断言参照、建模草稿）一律不接受它。

import type {
	KanbanBoardCardWorkUnitQualifiedReference,
	KanbanWorkUnitOnOtherKanbanInstanceReference,
	RecordedInterWorkUnitRelationEndpointWorkUnitReference,
} from "@runtime-inter-work-unit-relation-ledger-event-contract";
import { buildPeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";

export const WORK_UNIT_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON =
	"另一台设备上的任务，不在本机预览；能打开时请在所属设备的项目里查看。";
export const STANDALONE_SESSION_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON =
	"另一台设备上的独立会话，没有对应的任务卡片。";

// 判别联合穷尽检查：新增端点类型时编译期报错，而不是被悄悄当成某个已有类型。
export function assertNeverRecordedRelationEndpointWorkUnitType(value: never): never {
	throw new Error(`未知的工作单元引用类型：${JSON.stringify(value)}`);
}

export function resolveOtherKanbanInstanceDisplayName(
	workUnit: KanbanWorkUnitOnOtherKanbanInstanceReference,
	owningKanbanInstanceDisplayName: string | null | undefined,
): string {
	return owningKanbanInstanceDisplayName?.trim() || workUnit.owningPersistentKanbanInstanceId || "另一台设备";
}

// 标签形如「ws-b 上的任务 cc1b8」「ws-b 上的独立会话 abc」。
// 只是展示：内层引用缺失或形状不对（版本错配的对端）时给一个笼统标签，绝不抛错。
export function describeWorkUnitOnOtherKanbanInstance(
	workUnit: KanbanWorkUnitOnOtherKanbanInstanceReference,
	owningKanbanInstanceDisplayName: string | null | undefined,
): string {
	const instanceName = resolveOtherKanbanInstanceDisplayName(workUnit, owningKanbanInstanceDisplayName);
	const inner = workUnit.workUnitInOwningKanbanInstanceNamespace as
		| Partial<KanbanWorkUnitOnOtherKanbanInstanceReference["workUnitInOwningKanbanInstanceNamespace"]>
		| null
		| undefined;
	if (inner?.workUnitType === "kanban_board_card" && typeof inner.taskId === "string") {
		return `${instanceName} 上的任务 ${inner.taskId}`;
	}
	if (
		inner?.workUnitType === "kanban_unmanaged_standalone_agent_conversation_session" &&
		typeof inner.nativeConversationSessionId === "string"
	) {
		return `${instanceName} 上的独立会话 ${inner.nativeConversationSessionId}`;
	}
	return `${instanceName} 上的工作单元`;
}

// 内层是卡时，给出它在本机统一看板里的寻址（限定项目 ID `<实例>~<workspaceId>`）；内层是独立会话、或 ID 形状不合法时为 null。
export function buildPeerQualifiedKanbanBoardCardReferenceOfWorkUnitOnOtherKanbanInstance(
	workUnit: KanbanWorkUnitOnOtherKanbanInstanceReference,
): KanbanBoardCardWorkUnitQualifiedReference | null {
	const inner = workUnit.workUnitInOwningKanbanInstanceNamespace as
		| KanbanWorkUnitOnOtherKanbanInstanceReference["workUnitInOwningKanbanInstanceNamespace"]
		| null
		| undefined;
	if (inner?.workUnitType !== "kanban_board_card" || typeof inner.taskId !== "string") return null;
	try {
		return {
			...inner,
			workspaceId: buildPeerKanbanInstanceQualifiedWorkspaceId({
				persistentKanbanInstanceId: workUnit.owningPersistentKanbanInstanceId,
				workspaceId: inner.workspaceId,
			}),
		};
	} catch {
		return null;
	}
}

export function buildRecordedRelationEndpointWorkUnitKeyForDisplay(
	workUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
): string {
	switch (workUnit.workUnitType) {
		case "kanban_board_card":
			return `kanban_board_card:${workUnit.workspaceId}:${workUnit.taskId}:${workUnit.taskIncarnationCreatedAtEpochMs}`;
		case "kanban_unmanaged_standalone_agent_conversation_session":
			return `kanban_unmanaged_standalone_agent_conversation_session:${workUnit.conversationSessionHostKanbanAgentId}:${workUnit.nativeConversationSessionId}`;
		case "kanban_work_unit_on_other_kanban_instance":
			return `other_kanban_instance:${workUnit.owningPersistentKanbanInstanceId}:${buildRecordedRelationEndpointWorkUnitKeyForDisplay(workUnit.workUnitInOwningKanbanInstanceNamespace)}`;
		default:
			return assertNeverRecordedRelationEndpointWorkUnitType(workUnit);
	}
}

export function areRecordedRelationEndpointWorkUnitReferencesSameWorkUnit(
	left: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
	right: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
): boolean {
	return (
		buildRecordedRelationEndpointWorkUnitKeyForDisplay(left) ===
		buildRecordedRelationEndpointWorkUnitKeyForDisplay(right)
	);
}

// 记录型关系专有属性里的跨实例标注（runtime 投影 v7 写入）。
export function readOtherKanbanInstanceRelationAnnotations(
	recordedRelationKindSpecificAttributes: Record<string, unknown>,
): {
	isAnchorIdentityDeclaredByOtherKanbanInstanceUnverified: boolean;
	isImportedFromSourceKanbanInstanceAtClaim: boolean;
} {
	return {
		isAnchorIdentityDeclaredByOtherKanbanInstanceUnverified:
			recordedRelationKindSpecificAttributes.anchorIdentityDeclaredByOriginKanbanInstanceUnverified === true,
		isImportedFromSourceKanbanInstanceAtClaim:
			recordedRelationKindSpecificAttributes.importedFromSourceKanbanInstanceAtClaim === true,
	};
}
