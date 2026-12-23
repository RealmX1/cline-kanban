// 10d58：任务「创始来源」的展示模型（纯函数）。输入是 `workUnit.getTaskCreationOrigin` 的应答（或读失败），
// 输出详情浮层与手机卡头共用的几行文字：创建者、所在实例、派生自、来源会话、迁移来历。
// 只读展示，任何状态都不拦其他界面；读不到就如实说「暂不可读」，没记录就说「未记录」及原因，绝不猜。

import type { RecordedInterWorkUnitRelationEndpointWorkUnitReference } from "@runtime-inter-work-unit-relation-ledger-event-contract";
import type {
	GetTaskCreationOriginResponse,
	TaskCreationOrigin,
	TaskCreator,
	TaskMigrationHistoryEntry,
} from "@runtime-task-creation-origin-contract";
import {
	assertNeverRecordedRelationEndpointWorkUnitType,
	buildPeerQualifiedKanbanBoardCardReferenceOfWorkUnitOnOtherKanbanInstance,
	describeWorkUnitOnOtherKanbanInstance,
} from "@/hooks/work-unit-on-other-kanban-instance-display";
import type { TaskCreationOriginReadResult } from "@/runtime/task-creation-origin-query";

export interface TaskCreationOriginOpenTarget {
	projectId: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
}

export interface TaskCreationOriginMigrationHistoryRow {
	migrationHistoryRowKey: string;
	migrationDescriptionText: string;
	migratedAt: number;
}

export type TaskCreationOriginPresentation =
	| { taskCreationOriginPresentationState: "loading" }
	| { taskCreationOriginPresentationState: "unavailable"; unavailableReasonDetail: string | null }
	| {
			taskCreationOriginPresentationState: "not_recorded";
			notRecordedReasonText: string;
			migrationHistoryRows: TaskCreationOriginMigrationHistoryRow[];
	  }
	| {
			taskCreationOriginPresentationState: "recorded";
			// 认领导入时给出说明：四个维度取自来源设备的记载。
			creationOriginSourceNote: string | null;
			creatorCategory: TaskCreator["creatorCategory"];
			creatorText: string;
			isCreatorDeclaredByOtherKanbanInstanceUnverified: boolean;
			creationKanbanInstanceText: string;
			creationKanbanInstanceVerificationText: string;
			derivedFrom: {
				derivedFromLabel: string;
				derivationKindText: string;
				isDeclaredByOtherKanbanInstanceUnverified: boolean;
				openTarget: TaskCreationOriginOpenTarget | null;
			} | null;
			// derivedFrom 为 null 时的说明（见 TASK_DERIVATION_SOURCE_ABSENCE_TEXT_BY_ABSENCE）。
			derivedFromAbsenceText: string | null;
			sourceConversationSession: {
				sourceConversationSessionText: string;
				hostKanbanAgentId?: string | null;
				isUnverified: boolean;
			} | null;
			createdAt: number | null;
			migrationHistoryRows: TaskCreationOriginMigrationHistoryRow[];
	  };

export const TASK_CREATION_ORIGIN_NOT_RECORDED_REASON_TEXT_BY_REASON: Record<string, string> = {
	card_predates_relation_ledger_live_capture: "未记录：这张卡早于关系账本启用。",
	creation_not_captured_by_ledger: "未记录：关系账本没有捕获到这张卡的建卡。",
	card_unknown_to_relation_ledger: "未记录：关系账本不认识这张卡。",
	claimed_from_other_kanban_instance_without_imported_creation_origin:
		"未记录：这张卡从另一台设备认领而来，没有导入它的创始来源。",
};

// 没有派生来源时的说法：只有 runtime 明确判定「不是派生的」才这么说；旧 runtime 不给判定，只说未记录。
export const TASK_DERIVATION_SOURCE_ABSENCE_TEXT_BY_ABSENCE: Record<string, string> = {
	not_derived_from_a_work_unit: "无（不是从其他工作单元派生的）",
	not_determinable: "未能判定（证据不足，不确定是否派生自其他任务）",
};
export const TASK_DERIVATION_SOURCE_ABSENCE_UNKNOWN_TEXT = "未记录派生来源";

const TASK_CREATOR_UNDETERMINABLE_REASON_TEXT_BY_REASON: Record<string, string> = {
	web_ui_request_without_board_mutation_initiator_annotation: "界面请求缺少手势标注",
	kanban_cli_invocation_without_task_or_session_environment: "CLI 不在任务环境里，分不清是人还是 agent",
	direct_runtime_trpc_caller_without_actor_evidence: "直接调用 runtime，缺少来源证据",
	unresolved_actor: "行动者未能解析",
	other_kanban_instance_did_not_declare_actor: "另一台设备没有转述发起方",
	other_kanban_instance_declared_actor_unreadable: "另一台设备转述的发起方无法识别",
	unknown_actor_kind: "未知的行动者种类",
};

const TASK_DERIVATION_KIND_TEXT_BY_KIND: Record<string, string> = {
	created_by_acting_work_unit: "由它直接创建",
	created_by_system_component_on_behalf_of_work_unit: "系统按它的请求代建",
	split_from_side_conversation: "从它的侧会话分出",
	forked_conversation_session: "fork 了它的会话",
};

const TASK_CREATION_KANBAN_INSTANCE_VERIFICATION_TEXT_BY_VERIFICATION: Record<string, string> = {
	recorded_by_owning_kanban_instance_ledger: "所属设备账本记录",
	verified_by_peer_kanban_instance_access_grant_binding: "经授权核实",
	recorded_by_source_kanban_instance_before_claim: "来源设备记载",
};

const UNVERIFIED_SOURCE_CONVERSATION_SESSION_VERIFICATIONS = new Set([
	"declared_unverified",
	"declared_by_other_kanban_instance_unverified",
]);

export function describeTaskCreator(creator: TaskCreator): string {
	switch (creator.creatorCategory) {
		case "human_user":
			return "人工";
		case "agent":
			return creator.creatorKanbanActorKind === "kanban_home_sidebar_agent_session_not_a_work_unit"
				? "Agent（侧边栏）"
				: creator.creatorKanbanActorKind === "kanban_unmanaged_standalone_agent_conversation_session_work_unit"
					? "Agent（看板外独立会话）"
					: "Agent";
		case "kanban_system_on_behalf":
			return `系统代为执行（${creator.kanbanRuntimeSystemComponentName ?? creator.webUiClientSideAutomationInitiator ?? "未知组件"}）`;
		case "undeterminable": {
			const reasonText =
				(creator.undeterminableReason &&
					TASK_CREATOR_UNDETERMINABLE_REASON_TEXT_BY_REASON[creator.undeterminableReason]) ??
				creator.undeterminableReason ??
				"原因未知";
			return `无法判定（${reasonText}）`;
		}
		default:
			return creator.creatorCategory satisfies never;
	}
}

// owningKanbanInstance：这条记录的所属实例。经转发读另一台设备上的卡时，派生来源若是那台设备自己的卡，
// 会以「另一实例上的工作单元」到达，显示名就取它。
function describeDerivedFromWorkUnitFallbackLabel(
	workUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
	owningKanbanInstance: GetTaskCreationOriginResponse["owningKanbanInstance"],
): string {
	switch (workUnit.workUnitType) {
		case "kanban_board_card":
			return `任务 ${workUnit.taskId}（${workUnit.workspaceId}）`;
		case "kanban_unmanaged_standalone_agent_conversation_session":
			return `看板外独立会话 ${workUnit.nativeConversationSessionId}`;
		case "kanban_work_unit_on_other_kanban_instance":
			return describeWorkUnitOnOtherKanbanInstance(
				workUnit,
				owningKanbanInstance?.persistentKanbanInstanceId === workUnit.owningPersistentKanbanInstanceId
					? owningKanbanInstance.displayName
					: null,
			);
		default:
			return assertNeverRecordedRelationEndpointWorkUnitType(workUnit);
	}
}

// 本机卡按它当前所在的项目打开（同机迁移后锚点仍是最初的 workspaceId，runtime 另给当前项目）；
// 另一实例上的卡按限定项目 ID 打开；独立会话不可打开。
function resolveDerivedFromOpenTarget(
	workUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
	derivedFromKanbanBoardCardCurrentWorkspaceId: string | null | undefined,
): TaskCreationOriginOpenTarget | null {
	switch (workUnit.workUnitType) {
		case "kanban_board_card":
			return {
				projectId: derivedFromKanbanBoardCardCurrentWorkspaceId || workUnit.workspaceId,
				taskId: workUnit.taskId,
				taskIncarnationCreatedAtEpochMs: workUnit.taskIncarnationCreatedAtEpochMs,
			};
		case "kanban_unmanaged_standalone_agent_conversation_session":
			return null;
		case "kanban_work_unit_on_other_kanban_instance": {
			const qualifiedCard = buildPeerQualifiedKanbanBoardCardReferenceOfWorkUnitOnOtherKanbanInstance(workUnit);
			return qualifiedCard
				? {
						projectId: qualifiedCard.workspaceId,
						taskId: qualifiedCard.taskId,
						taskIncarnationCreatedAtEpochMs: qualifiedCard.taskIncarnationCreatedAtEpochMs,
					}
				: null;
		}
		default:
			return assertNeverRecordedRelationEndpointWorkUnitType(workUnit);
	}
}

function describeMigrationHistoryEntry(entry: TaskMigrationHistoryEntry): string {
	switch (entry.migrationKind) {
		case "project_transfer_on_same_kanban_instance":
			return `同机项目迁移：${entry.fromWorkspaceId} → ${entry.toWorkspaceId}`;
		case "claimed_from_other_kanban_instance":
			return `自 ${describeWorkUnitOnOtherKanbanInstance(entry.sourceKanbanBoardCard, entry.sourceKanbanInstanceDisplayName)} 认领${entry.claimInitiator ? `（发起：${describeTaskCreator(entry.claimInitiator)}）` : ""}`;
		default:
			return entry satisfies never;
	}
}

function buildMigrationHistoryRows(origin: TaskCreationOrigin): TaskCreationOriginMigrationHistoryRow[] {
	return origin.migrationHistory.map((entry, index) => ({
		migrationHistoryRowKey: `${entry.ledgerEventId}:${index}`,
		migrationDescriptionText: describeMigrationHistoryEntry(entry),
		migratedAt: entry.migratedAt,
	}));
}

function describeCreationKanbanInstance(response: GetTaskCreationOriginResponse): {
	text: string;
	verificationText: string;
} | null {
	const instance = response.taskCreationOrigin.creationKanbanInstance;
	if (!instance) return null;
	const reader = response.readerPersistentKanbanInstanceId;
	const isReader =
		instance.persistentKanbanInstanceId !== null
			? instance.persistentKanbanInstanceId === reader
			: // 本机身份读不到时，「就是所属实例」且没有改写过读取方，说明是在本机读本机的卡。
				instance.isOwningKanbanInstanceOfThisRecord && reader === null;
	return {
		text: isReader ? "本机" : (instance.displayName ?? instance.persistentKanbanInstanceId ?? "未知设备"),
		verificationText:
			TASK_CREATION_KANBAN_INSTANCE_VERIFICATION_TEXT_BY_VERIFICATION[instance.verification] ??
			instance.verification,
	};
}

function describeSourceConversationSession(
	origin: TaskCreationOrigin,
): { sourceConversationSessionText: string; hostKanbanAgentId?: string | null; isUnverified: boolean } | null {
	const session = origin.derivationSourceConversationSession;
	if (!session) return null;
	const roleText =
		session.conversationSessionRole === "main"
			? "主会话"
			: session.conversationSessionRole === "side"
				? "侧会话"
				: "会话";
	const sessionId =
		session.kanbanTaskConversationSessionId ??
		(session.nativeConversationSessionIdentity
			? `${session.nativeConversationSessionIdentity.conversationSessionHostKanbanAgentId} ${session.nativeConversationSessionIdentity.nativeConversationSessionId}`
			: null);
	return {
		sourceConversationSessionText: sessionId ? `${roleText} ${sessionId}` : roleText,
		hostKanbanAgentId: session.nativeConversationSessionIdentity?.conversationSessionHostKanbanAgentId ?? null,
		isUnverified: UNVERIFIED_SOURCE_CONVERSATION_SESSION_VERIFICATIONS.has(session.verification),
	};
}

// 元数据只是展示：组装中任何意外（版本错配的应答、未预料的取值）都收成「暂不可读」，绝不让所在的浮层崩掉。
export function buildTaskCreationOriginPresentation(
	readResult: TaskCreationOriginReadResult | null,
): TaskCreationOriginPresentation {
	if (readResult === null) return { taskCreationOriginPresentationState: "loading" };
	if (readResult.taskCreationOriginReadOutcome === "read_failed") {
		return { taskCreationOriginPresentationState: "unavailable", unavailableReasonDetail: readResult.failureMessage };
	}
	try {
		return buildTaskCreationOriginPresentationFromResponse(readResult.response);
	} catch (error) {
		return {
			taskCreationOriginPresentationState: "unavailable",
			unavailableReasonDetail: `创始来源无法展示：${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

function buildTaskCreationOriginPresentationFromResponse(
	response: GetTaskCreationOriginResponse,
): TaskCreationOriginPresentation {
	const origin = response.taskCreationOrigin;
	if (origin.recordState === "unavailable") {
		return { taskCreationOriginPresentationState: "unavailable", unavailableReasonDetail: origin.unavailableReason };
	}
	if (origin.recordState === "not_recorded" || !origin.creator) {
		return {
			taskCreationOriginPresentationState: "not_recorded",
			notRecordedReasonText:
				(origin.notRecordedReason &&
					TASK_CREATION_ORIGIN_NOT_RECORDED_REASON_TEXT_BY_REASON[origin.notRecordedReason]) ??
				"未记录。",
			migrationHistoryRows: buildMigrationHistoryRows(origin),
		};
	}
	const creationKanbanInstance = describeCreationKanbanInstance(response);
	const derivationSource = origin.derivationSource;
	return {
		taskCreationOriginPresentationState: "recorded",
		creationOriginSourceNote:
			origin.creationOriginSource === "imported_from_source_kanban_instance_at_claim"
				? "认领时从来源设备导入：以下来源取自来源设备的记载。"
				: null,
		creatorCategory: origin.creator.creatorCategory,
		creatorText: describeTaskCreator(origin.creator),
		isCreatorDeclaredByOtherKanbanInstanceUnverified: origin.creator.declaredByOtherKanbanInstanceUnverified,
		creationKanbanInstanceText: creationKanbanInstance?.text ?? "未知",
		creationKanbanInstanceVerificationText: creationKanbanInstance?.verificationText ?? "",
		derivedFrom: derivationSource
			? {
					derivedFromLabel:
						derivationSource.derivedFromWorkUnitDisplayLabel ??
						describeDerivedFromWorkUnitFallbackLabel(
							derivationSource.derivedFromWorkUnit,
							response.owningKanbanInstance,
						),
					derivationKindText:
						TASK_DERIVATION_KIND_TEXT_BY_KIND[derivationSource.derivationKind] ?? derivationSource.derivationKind,
					isDeclaredByOtherKanbanInstanceUnverified: derivationSource.declaredByOtherKanbanInstanceUnverified,
					openTarget: resolveDerivedFromOpenTarget(
						derivationSource.derivedFromWorkUnit,
						derivationSource.derivedFromKanbanBoardCardCurrentWorkspaceId,
					),
				}
			: null,
		derivedFromAbsenceText: derivationSource
			? null
			: ((origin.derivationSourceAbsence &&
					TASK_DERIVATION_SOURCE_ABSENCE_TEXT_BY_ABSENCE[origin.derivationSourceAbsence]) ??
				TASK_DERIVATION_SOURCE_ABSENCE_UNKNOWN_TEXT),
		sourceConversationSession: describeSourceConversationSession(origin),
		createdAt: origin.createdAt,
		migrationHistoryRows: buildMigrationHistoryRows(origin),
	};
}
