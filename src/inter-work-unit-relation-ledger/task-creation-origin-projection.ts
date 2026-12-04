import type { RecordedInterWorkUnitRelation } from "../core/inter-work-unit-recorded-relation-projection-contract";
import {
	type AgentConversationSessionIdentityKey,
	agentConversationSessionIdentityKeySchema,
	type KanbanBoardCardWorkUnitQualifiedReference,
	type RecordedInterWorkUnitRelationEndpointWorkUnitReference,
} from "../core/inter-work-unit-relation-ledger-event-contract";
import {
	liftPeerQualifiedKanbanBoardCardReferenceIntoOtherKanbanInstanceReference,
	mapKanbanActorToTaskCreator,
	PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND,
	type TaskCreationKanbanInstance,
	type TaskCreationOrigin,
	type TaskCreator,
	type TaskDerivationKind,
	type TaskDerivationSource,
	type TaskDerivationSourceConversationSession,
	type TaskMigrationHistoryEntry,
	taskCreationOriginImportedFromSourceKanbanInstanceCardEventPayloadSchema,
} from "../core/task-creation-origin-contract";
import { taskCreationSourceRequestReferenceSchema } from "../core/task-creation-record-contract";
import { listConversationSessionOwnershipPeriodsOfWorkUnit } from "./conversation-session-ownership-period-projection-from-ledger-events";
import {
	buildInterWorkUnitRelationWorkUnitKey,
	type KanbanBoardCardIdentityProjection,
} from "./kanban-board-card-identity-projection-from-ledger-events";
import {
	readDeclaredActingWorkUnitInOriginKanbanInstanceNamespace,
	readDeclaredOriginActorConversationSessionContext,
	readForwardedActorOrigin,
} from "./other-kanban-instance-declared-work-unit-reading";
import {
	findCreationTimePrimaryProvenanceRelationIdOfCard,
	type RecordedInterWorkUnitRelationProjectionState,
} from "./recorded-inter-work-unit-relation-projection-from-ledger-events";
import { computeSha256HexOfUtf8Text } from "./workspace-board-task-mutation-occurrence-diff";

// 10d58：从记录型关系投影的同一份状态组装一张卡的创始来源（读模型，契约见 src/core/task-creation-origin-contract.ts）。
// 纯函数、不读盘：显示名、本机身份等读时信息由调用方传入。只用账本已有事实，推不出来如实说「未记录」，绝不猜
//（例如激活基线里的卡不拿 createdAt 去比激活时间）。

export interface LocalKanbanInstanceIdentityForTaskCreationOrigin {
	persistentKanbanInstanceId: string;
	displayName: string;
}

export interface TaskCreationOriginAssemblyOptions {
	localKanbanInstance: LocalKanbanInstanceIdentityForTaskCreationOrigin | null;
	lookupKanbanInstanceDisplayName?: (persistentKanbanInstanceId: string) => string | null;
	describeWorkUnit?: (workUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference) => string | null;
}

function resolveKanbanInstanceDisplayName(
	persistentKanbanInstanceId: string,
	snapshotDisplayName: string | null,
	options: TaskCreationOriginAssemblyOptions,
): string | null {
	try {
		return options.lookupKanbanInstanceDisplayName?.(persistentKanbanInstanceId) ?? snapshotDisplayName;
	} catch {
		return snapshotDisplayName;
	}
}

function describeWorkUnitSafely(
	workUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
	options: TaskCreationOriginAssemblyOptions,
): string | null {
	try {
		return options.describeWorkUnit?.(workUnit) ?? null;
	} catch {
		return null;
	}
}

function buildEmptyTaskCreationOrigin(
	subjectKanbanBoardCard: KanbanBoardCardWorkUnitQualifiedReference | null,
	migrationHistory: TaskMigrationHistoryEntry[],
): TaskCreationOrigin {
	return {
		recordState: "not_recorded",
		notRecordedReason: null,
		unavailableReason: null,
		subjectKanbanBoardCard,
		createdAt: null,
		creator: null,
		creationKanbanInstance: null,
		derivationSource: null,
		derivationSourceConversationSession: null,
		creationOriginSource: null,
		migrationHistory,
		creationLedgerEventId: null,
	};
}

interface ImportedTaskCreationOrigin {
	snapshot: TaskCreationOrigin;
	sourceCardOwningPersistentKanbanInstanceId: string;
	sourceKanbanInstanceDisplayName: string | null;
}

function collectMigrationHistoryAndLatestImport(
	identity: KanbanBoardCardIdentityProjection,
	options: TaskCreationOriginAssemblyOptions,
): { migrationHistory: TaskMigrationHistoryEntry[]; latestImport: ImportedTaskCreationOrigin | null } {
	const migrationHistory: TaskMigrationHistoryEntry[] = [];
	let latestImport: ImportedTaskCreationOrigin | null = null;
	for (const migrationEvent of identity.taskCreationOriginMigrationEvents ?? []) {
		if (migrationEvent.migrationEventKind === "task_card_project_transfer_completed") {
			migrationHistory.push({
				migrationKind: "project_transfer_on_same_kanban_instance",
				fromWorkspaceId: migrationEvent.fromWorkspaceId,
				toWorkspaceId: migrationEvent.toWorkspaceId,
				migratedAt: migrationEvent.occurredAt,
				ledgerEventId: migrationEvent.ledgerEventId,
			});
			continue;
		}
		// 认领导入按契约严格校验；校验不过（例如更新的对端写了不认识的取值）就当没有导入，不让整张卡读不出来。
		const payload = taskCreationOriginImportedFromSourceKanbanInstanceCardEventPayloadSchema.safeParse(
			migrationEvent.eventPayload,
		);
		if (!payload.success) continue;
		const sourceCard = payload.data.sourceKanbanBoardCardOnOtherKanbanInstance;
		const sourceKanbanInstanceDisplayName = resolveKanbanInstanceDisplayName(
			sourceCard.owningPersistentKanbanInstanceId,
			payload.data.sourceKanbanInstanceDisplayNameAtClaim,
			options,
		);
		migrationHistory.push({
			migrationKind: "claimed_from_other_kanban_instance",
			sourceKanbanBoardCard: sourceCard,
			sourceKanbanInstanceDisplayName,
			migratedAt: migrationEvent.occurredAt,
			claimInitiator: mapKanbanActorToTaskCreator(migrationEvent.importerActor),
			ledgerEventId: migrationEvent.ledgerEventId,
		});
		latestImport = {
			snapshot: payload.data.importedTaskCreationOriginSnapshot,
			sourceCardOwningPersistentKanbanInstanceId: sourceCard.owningPersistentKanbanInstanceId,
			sourceKanbanInstanceDisplayName,
		};
	}
	return { migrationHistory, latestImport };
}

function findCreationTimePrimaryProvenanceRelation(
	state: RecordedInterWorkUnitRelationProjectionState,
	card: KanbanBoardCardWorkUnitQualifiedReference,
): RecordedInterWorkUnitRelation | null {
	const relationId = findCreationTimePrimaryProvenanceRelationIdOfCard(state, card);
	return relationId ? (state.recordedRelationsByRelationId.get(relationId) ?? null) : null;
}

function readOptionalStringAttribute(attributes: Record<string, unknown>, attributeName: string): string | null {
	const value = attributes[attributeName];
	return typeof value === "string" ? value : null;
}

function resolveDerivationKind(
	relation: RecordedInterWorkUnitRelation,
	creationActorKind: string | null,
): TaskDerivationKind | null {
	switch (relation.relationKind) {
		case "provenance_split_from_side_conversation_of":
			return "split_from_side_conversation";
		case "provenance_created_by":
			return creationActorKind === "kanban_runtime_system_component"
				? "created_by_system_component_on_behalf_of_work_unit"
				: "created_by_acting_work_unit";
		case "provenance_forked_conversation_session_of":
			return "forked_conversation_session";
		default:
			return null;
	}
}

// 派生那一刻来源卡的主会话：关系专有属性里记着当时卡片字段 mainTaskConversationSessionId 的指纹（主会话交接后它就不再是
// 卡 id）；字段不存在时主会话就是卡 id。跨实例时以来源实例转述的角色为准（对方自述，整条来源会话本就标未核实）。
function resolveConversationSessionRoleAtDerivation(input: {
	sourceWorkUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference;
	kanbanTaskConversationSessionId: string | null;
	sourceCardMainTaskConversationSessionIdFieldSha256AtEvent: unknown;
	declaredConversationSessionRole?: "main" | "side" | null;
}): TaskDerivationSourceConversationSession["conversationSessionRole"] {
	if (input.declaredConversationSessionRole) return input.declaredConversationSessionRole;
	const workUnit = input.sourceWorkUnit;
	const card =
		workUnit.workUnitType === "kanban_board_card"
			? workUnit
			: workUnit.workUnitType === "kanban_work_unit_on_other_kanban_instance" &&
					workUnit.workUnitInOwningKanbanInstanceNamespace.workUnitType === "kanban_board_card"
				? workUnit.workUnitInOwningKanbanInstanceNamespace
				: null;
	const sessionId = input.kanbanTaskConversationSessionId;
	if (!card || !sessionId) return "unknown";
	if (typeof input.sourceCardMainTaskConversationSessionIdFieldSha256AtEvent === "string") {
		return computeSha256HexOfUtf8Text(JSON.stringify(sessionId)) ===
			input.sourceCardMainTaskConversationSessionIdFieldSha256AtEvent
			? "main"
			: "side";
	}
	return sessionId === card.taskId ? "main" : "side";
}

function isDeclaredConversationSessionObservedInSourceWorkUnit(
	state: RecordedInterWorkUnitRelationProjectionState,
	sourceWorkUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
	kanbanTaskConversationSessionId: string | null,
	nativeConversationSessionIdentity: AgentConversationSessionIdentityKey | null,
): boolean {
	if (sourceWorkUnit.workUnitType === "kanban_work_unit_on_other_kanban_instance") return false;
	if (sourceWorkUnit.workUnitType === "kanban_unmanaged_standalone_agent_conversation_session") {
		return (
			nativeConversationSessionIdentity !== null &&
			nativeConversationSessionIdentity.conversationSessionHostKanbanAgentId ===
				sourceWorkUnit.conversationSessionHostKanbanAgentId &&
			nativeConversationSessionIdentity.nativeConversationSessionId === sourceWorkUnit.nativeConversationSessionId
		);
	}
	// 声明了的每一项都要对得上才算核对通过：只对上原生会话、kanban 会话 id 却填错（或反过来）都不算。
	// kanban 会话 id：等于卡 id（卡最初的主会话）即可核对，否则要在来源卡的会话观测里找到它；
	// 原生会话身份：要在来源卡的会话归属时段里找到它。
	const ownershipPeriods = listConversationSessionOwnershipPeriodsOfWorkUnit(
		state.conversationSessionOwnershipProjectionState,
		sourceWorkUnit,
	);
	const kanbanTaskConversationSessionIdMatches =
		kanbanTaskConversationSessionId === null ||
		kanbanTaskConversationSessionId === sourceWorkUnit.taskId ||
		ownershipPeriods.some((period) =>
			period.observedInKanbanTaskConversationSessionIds.includes(kanbanTaskConversationSessionId),
		);
	const nativeConversationSessionIdentityMatches =
		nativeConversationSessionIdentity === null ||
		ownershipPeriods.some(
			(period) =>
				period.conversationSessionIdentityKey.conversationSessionHostKanbanAgentId ===
					nativeConversationSessionIdentity.conversationSessionHostKanbanAgentId &&
				period.conversationSessionIdentityKey.nativeConversationSessionId ===
					nativeConversationSessionIdentity.nativeConversationSessionId,
		);
	return (
		(kanbanTaskConversationSessionId !== null || nativeConversationSessionIdentity !== null) &&
		kanbanTaskConversationSessionIdMatches &&
		nativeConversationSessionIdentityMatches
	);
}

function resolveDerivationSourceConversationSession(
	state: RecordedInterWorkUnitRelationProjectionState,
	identity: KanbanBoardCardIdentityProjection,
	relation: RecordedInterWorkUnitRelation,
	derivationKind: TaskDerivationKind,
): TaskDerivationSourceConversationSession | null {
	const sourceWorkUnit = relation.relationStatementAnchorWorkUnitRef;
	const attributes = relation.recordedRelationKindSpecificAttributes;
	switch (derivationKind) {
		case "split_from_side_conversation": {
			const kanbanTaskConversationSessionId = readOptionalStringAttribute(
				attributes,
				"sourceTaskConversationSessionId",
			);
			return kanbanTaskConversationSessionId === null
				? null
				: {
						kanbanTaskConversationSessionId,
						nativeConversationSessionIdentity: null,
						conversationSessionRole: resolveConversationSessionRoleAtDerivation({
							sourceWorkUnit,
							kanbanTaskConversationSessionId,
							sourceCardMainTaskConversationSessionIdFieldSha256AtEvent:
								attributes.sourceCardMainTaskConversationSessionIdFieldSha256AtEvent,
						}),
						verification: "recorded_by_kanban_runtime",
					};
		}
		case "forked_conversation_session": {
			const forkedFrom = agentConversationSessionIdentityKeySchema.safeParse(
				attributes.forkedFromNativeConversationSessionIdentity,
			);
			return forkedFrom.success
				? {
						kanbanTaskConversationSessionId: null,
						nativeConversationSessionIdentity: forkedFrom.data,
						conversationSessionRole: "unknown",
						verification: "recorded_by_kanban_runtime",
					}
				: null;
		}
		case "created_by_system_component_on_behalf_of_work_unit":
			return null;
		case "created_by_acting_work_unit": {
			if (sourceWorkUnit.workUnitType === "kanban_work_unit_on_other_kanban_instance") {
				const origin = readForwardedActorOrigin(identity.creationActor);
				const declaredContext = readDeclaredOriginActorConversationSessionContext(origin?.declaredActor ?? null);
				return declaredContext
					? {
							kanbanTaskConversationSessionId: declaredContext.kanbanTaskConversationSessionId,
							nativeConversationSessionIdentity: declaredContext.nativeConversationSessionIdentity,
							conversationSessionRole: resolveConversationSessionRoleAtDerivation({
								sourceWorkUnit,
								kanbanTaskConversationSessionId: declaredContext.kanbanTaskConversationSessionId,
								sourceCardMainTaskConversationSessionIdFieldSha256AtEvent: undefined,
								declaredConversationSessionRole: declaredContext.kanbanTaskConversationSessionRole,
							}),
							verification: "declared_by_other_kanban_instance_unverified",
						}
					: null;
			}
			const envelope = identity.creationEventEnvelope;
			const kanbanTaskConversationSessionId = envelope?.actorKanbanTaskConversationSessionId ?? null;
			const nativeConversationSessionIdentity = envelope?.actorNativeConversationSessionIdentity ?? null;
			if (kanbanTaskConversationSessionId === null && nativeConversationSessionIdentity === null) return null;
			return {
				kanbanTaskConversationSessionId,
				nativeConversationSessionIdentity,
				conversationSessionRole: resolveConversationSessionRoleAtDerivation({
					sourceWorkUnit,
					kanbanTaskConversationSessionId,
					sourceCardMainTaskConversationSessionIdFieldSha256AtEvent:
						attributes.sourceCardMainTaskConversationSessionIdFieldSha256AtEvent,
				}),
				verification: isDeclaredConversationSessionObservedInSourceWorkUnit(
					state,
					sourceWorkUnit,
					kanbanTaskConversationSessionId,
					nativeConversationSessionIdentity,
				)
					? "declared_session_observed_in_source_work_unit"
					: "declared_unverified",
			};
		}
		default:
			return null;
	}
}

function resolveCreationKanbanInstance(
	identity: KanbanBoardCardIdentityProjection,
	options: TaskCreationOriginAssemblyOptions,
): TaskCreationKanbanInstance {
	const origin = readForwardedActorOrigin(identity.creationActor);
	if (origin) {
		return {
			persistentKanbanInstanceId: origin.originPersistentKanbanInstanceId,
			displayName: resolveKanbanInstanceDisplayName(
				origin.originPersistentKanbanInstanceId,
				origin.originKanbanInstanceDisplayName,
				options,
			),
			isOwningKanbanInstanceOfThisRecord: false,
			verification: "verified_by_peer_kanban_instance_access_grant_binding",
		};
	}
	return {
		persistentKanbanInstanceId: options.localKanbanInstance?.persistentKanbanInstanceId ?? null,
		displayName: options.localKanbanInstance?.displayName ?? null,
		isOwningKanbanInstanceOfThisRecord: true,
		verification: "recorded_by_owning_kanban_instance_ledger",
	};
}

// 认领导入：四个维度取自来源实例的记载；本机关系树上导入的那条 created_by 若在，就把它的 id 挂上。
function assembleImportedTaskCreationOrigin(
	state: RecordedInterWorkUnitRelationProjectionState,
	identity: KanbanBoardCardIdentityProjection,
	imported: ImportedTaskCreationOrigin,
	migrationHistory: TaskMigrationHistoryEntry[],
	options: TaskCreationOriginAssemblyOptions,
): TaskCreationOrigin {
	const snapshot = imported.snapshot;
	const localPersistentKanbanInstanceId = options.localKanbanInstance?.persistentKanbanInstanceId ?? null;
	const snapshotCreationInstance = snapshot.creationKanbanInstance;
	// 快照里「就是所属实例」指的是来源实例自己；搬到本机后要换成来源实例的身份。
	const creationPersistentKanbanInstanceId =
		snapshotCreationInstance === null
			? null
			: snapshotCreationInstance.isOwningKanbanInstanceOfThisRecord
				? imported.sourceCardOwningPersistentKanbanInstanceId
				: snapshotCreationInstance.persistentKanbanInstanceId;
	const creationKanbanInstance: TaskCreationKanbanInstance | null =
		snapshotCreationInstance === null
			? null
			: {
					persistentKanbanInstanceId: creationPersistentKanbanInstanceId,
					displayName:
						creationPersistentKanbanInstanceId === null
							? snapshotCreationInstance.displayName
							: creationPersistentKanbanInstanceId === localPersistentKanbanInstanceId
								? (options.localKanbanInstance?.displayName ?? snapshotCreationInstance.displayName)
								: resolveKanbanInstanceDisplayName(
										creationPersistentKanbanInstanceId,
										snapshotCreationInstance.isOwningKanbanInstanceOfThisRecord
											? (imported.sourceKanbanInstanceDisplayName ?? snapshotCreationInstance.displayName)
											: snapshotCreationInstance.displayName,
										options,
									),
					isOwningKanbanInstanceOfThisRecord:
						creationPersistentKanbanInstanceId !== null &&
						creationPersistentKanbanInstanceId === localPersistentKanbanInstanceId,
					verification: "recorded_by_source_kanban_instance_before_claim",
				};
	const primaryRelation = findCreationTimePrimaryProvenanceRelation(state, identity.kanbanBoardCard);
	// 写入方本应已换算到本机命名空间；这里再兜一次底，限定项目 ID 不作为本机卡片引用展示（与投影入口同一规则）。
	const importedDerivedFromWorkUnit = snapshot.derivationSource
		? liftPeerQualifiedKanbanBoardCardReferenceIntoOtherKanbanInstanceReference(
				snapshot.derivationSource.derivedFromWorkUnit,
			)
		: null;
	const derivationSource: TaskDerivationSource | null =
		snapshot.derivationSource && importedDerivedFromWorkUnit
			? {
					...snapshot.derivationSource,
					derivedFromWorkUnit: importedDerivedFromWorkUnit,
					derivedFromWorkUnitDisplayLabel:
						describeWorkUnitSafely(importedDerivedFromWorkUnit, options) ??
						snapshot.derivationSource.derivedFromWorkUnitDisplayLabel,
					derivedFromKanbanBoardCardCurrentWorkspaceId: null,
					provenanceRelationId:
						primaryRelation?.recordedRelationKindSpecificAttributes.importedFromSourceKanbanInstanceAtClaim ===
						true
							? primaryRelation.relationId
							: null,
				}
			: null;
	return {
		...snapshot,
		subjectKanbanBoardCard: identity.kanbanBoardCard,
		creationKanbanInstance,
		derivationSource,
		derivationSourceAbsence:
			snapshot.recordState === "recorded" && derivationSource === null
				? (snapshot.derivationSourceAbsence ??
					(snapshot.creator ? resolveDerivationSourceAbsence(snapshot.creator) : "not_determinable"))
				: null,
		creationOriginSource: "imported_from_source_kanban_instance_at_claim",
		migrationHistory: [...snapshot.migrationHistory, ...migrationHistory],
	};
}

// 派生来源为 null 时说清是哪一种：创建者无法判定时，派生来源同样无从判定；其余（人工直接新建、侧边栏 agent、
// 不代表任何工作单元的系统动作）确实不是从工作单元派生的。
function resolveDerivationSourceAbsence(creator: TaskCreator): "not_derived_from_a_work_unit" | "not_determinable" {
	return creator.creatorCategory === "undeterminable" ? "not_determinable" : "not_derived_from_a_work_unit";
}

// 来访实例自述的发起方是卡或独立会话、但形状不合法（坏 ID、卡缺代次……）时，连类别也不采信：降为无法判定。
function resolveTaskCreatorOfCreationActor(identity: KanbanBoardCardIdentityProjection): TaskCreator {
	const creator = mapKanbanActorToTaskCreator(identity.creationActor);
	const origin = readForwardedActorOrigin(identity.creationActor);
	const declaredKind = origin?.declaredActor?.kanbanActorKind;
	if (
		origin &&
		(declaredKind === "kanban_board_card_work_unit" ||
			declaredKind === "kanban_unmanaged_standalone_agent_conversation_session_work_unit") &&
		readDeclaredActingWorkUnitInOriginKanbanInstanceNamespace(origin.declaredActor) === null
	) {
		return {
			...creator,
			creatorCategory: "undeterminable",
			undeterminableReason: "other_kanban_instance_declared_actor_unreadable",
		};
	}
	return creator;
}

export function assembleTaskCreationOriginOfKanbanBoardCardIdentity(
	state: RecordedInterWorkUnitRelationProjectionState,
	identity: KanbanBoardCardIdentityProjection | null,
	options: TaskCreationOriginAssemblyOptions,
): TaskCreationOrigin {
	if (!identity) {
		return { ...buildEmptyTaskCreationOrigin(null, []), notRecordedReason: "card_unknown_to_relation_ledger" };
	}
	const { migrationHistory, latestImport } = collectMigrationHistoryAndLatestImport(identity, options);
	if (latestImport) {
		return assembleImportedTaskCreationOrigin(state, identity, latestImport, migrationHistory, options);
	}
	// 认领来的卡（ad16b）没有合规的创始来源导入：认领动作不是创建，如实说未记录，不把认领发起人当创建者。
	if (identity.creationEventEnvelope?.taskMutationIntentKind === PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND) {
		return {
			...buildEmptyTaskCreationOrigin(identity.kanbanBoardCard, migrationHistory),
			notRecordedReason: "claimed_from_other_kanban_instance_without_imported_creation_origin",
		};
	}
	if (identity.kanbanBoardCardFirstObservationRoute !== "task_card_created_on_board_within_live_capture") {
		return {
			...buildEmptyTaskCreationOrigin(identity.kanbanBoardCard, migrationHistory),
			notRecordedReason:
				identity.kanbanBoardCardFirstObservationRoute === "board_state_baseline_at_live_capture_activation"
					? "card_predates_relation_ledger_live_capture"
					: "creation_not_captured_by_ledger",
		};
	}
	const creationActorKind =
		typeof identity.creationActor?.kanbanActorKind === "string" ? identity.creationActor.kanbanActorKind : null;
	const primaryRelation = findCreationTimePrimaryProvenanceRelation(state, identity.kanbanBoardCard);
	const derivationKind = primaryRelation ? resolveDerivationKind(primaryRelation, creationActorKind) : null;
	const derivationSource: TaskDerivationSource | null =
		primaryRelation && derivationKind
			? {
					derivedFromWorkUnit: primaryRelation.relationStatementAnchorWorkUnitRef,
					derivedFromWorkUnitDisplayLabel: describeWorkUnitSafely(
						primaryRelation.relationStatementAnchorWorkUnitRef,
						options,
					),
					derivationKind,
					provenanceRelationId: primaryRelation.relationId,
					declaredByOtherKanbanInstanceUnverified:
						primaryRelation.recordedRelationKindSpecificAttributes
							.anchorIdentityDeclaredByOriginKanbanInstanceUnverified === true,
				}
			: null;
	const creator = resolveTaskCreatorOfCreationActor(identity);
	const creationRecord = identity.creationEventEnvelope?.taskCreationRecord;
	return {
		recordState: "recorded",
		notRecordedReason: null,
		unavailableReason: null,
		subjectKanbanBoardCard: identity.kanbanBoardCard,
		createdAt: identity.creationEventEnvelope?.createdAt ?? identity.firstObservedAt,
		creator,
		creationKanbanInstance: resolveCreationKanbanInstance(identity, options),
		derivationSource,
		derivationSourceAbsence: derivationSource === null ? resolveDerivationSourceAbsence(creator) : null,
		derivationSourceConversationSession:
			primaryRelation && derivationKind
				? resolveDerivationSourceConversationSession(state, identity, primaryRelation, derivationKind)
				: null,
		creationOriginSource: "owning_kanban_instance_ledger",
		migrationHistory,
		creationLedgerEventId: identity.creationEventEnvelope?.creationLedgerEventId ?? null,
		...(creationRecord?.resolvedStartupSettings
			? { resolvedStartupSettings: creationRecord.resolvedStartupSettings }
			: {}),
		...(creationRecord?.sourceRequest
			? { sourceRequestReference: taskCreationSourceRequestReferenceSchema.parse(creationRecord.sourceRequest) }
			: creationRecord?.codexSource
				? {
						sourceRequestReference: {
							kind: "codex_native_tool_call",
							sourceReference: `codex-tool:${computeSha256HexOfUtf8Text(
								JSON.stringify([
									creationRecord.codexSource.nativeSessionId,
									creationRecord.codexSource.toolCallId,
								]),
							)}`,
						},
					}
				: {}),
	};
}

export function findKanbanBoardCardIdentityForTaskCreationOrigin(
	state: RecordedInterWorkUnitRelationProjectionState,
	card: KanbanBoardCardWorkUnitQualifiedReference,
): KanbanBoardCardIdentityProjection | null {
	return (
		state.kanbanBoardCardIdentityProjectionState.projectionsByKanbanBoardCardWorkUnitKey.get(
			buildInterWorkUnitRelationWorkUnitKey(card),
		) ?? null
	);
}
