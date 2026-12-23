import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	buildRecordedInterWorkUnitRelationEndpointWorkUnitKey,
	type CommittedInterWorkUnitRelationLedgerEvent,
	type KanbanBoardCardWorkUnitQualifiedReference,
	type KanbanWorkUnitOnOtherKanbanInstanceReference,
	normalizeWorkUnitReferenceRelativeToLocalKanbanInstance,
} from "../../../src/core/inter-work-unit-relation-ledger-event-contract";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../../../src/core/peer-kanban-instance-workspace-id-json-rewriting";
import {
	buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead,
	classifyTaskCreationSource,
	liftPeerQualifiedKanbanBoardCardReferenceIntoOtherKanbanInstanceReference,
	mapKanbanActorToTaskCreator,
	PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND,
	relocateWorkUnitReferenceFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace,
	type TaskCreationOrigin,
} from "../../../src/core/task-creation-origin-contract";
import {
	applyCommittedLedgerEventsToRecordedInterWorkUnitRelationProjection,
	createEmptyRecordedInterWorkUnitRelationProjectionState,
	listRecordedInterWorkUnitRelationsTouchingWorkUnit,
	RECORDED_INTER_WORK_UNIT_RELATION_PROJECTION_TABLE_VERSION,
	type RecordedInterWorkUnitRelationProjectionState,
} from "../../../src/inter-work-unit-relation-ledger/recorded-inter-work-unit-relation-projection-from-ledger-events";
import {
	assembleTaskCreationOriginOfKanbanBoardCardIdentity,
	findKanbanBoardCardIdentityForTaskCreationOrigin,
} from "../../../src/inter-work-unit-relation-ledger/task-creation-origin-projection";
import { renderWorkUnitRelationNeighborhoodSummaryText } from "../../../src/inter-work-unit-relation-ledger/work-unit-relation-neighborhood-summary-text-rendering";
import { createWorkUnitRelationReadApi } from "../../../src/trpc/work-unit-relation-read-api";

const LOCAL_INSTANCE = { persistentKanbanInstanceId: "aaaaaaaaaaaa", displayName: "ws-a" };
const PEER_INSTANCE_ID = "bbbbbbbbbbbb";

function card(workspaceId: string, taskId: string, incarnation = 1_000): KanbanBoardCardWorkUnitQualifiedReference {
	return { workUnitType: "kanban_board_card", workspaceId, taskId, taskIncarnationCreatedAtEpochMs: incarnation };
}

function actedByCard(actingCard: KanbanBoardCardWorkUnitQualifiedReference): Record<string, unknown> {
	return { kanbanActorKind: "kanban_board_card_work_unit", actingKanbanBoardCardWorkUnit: actingCard };
}

class SyntheticLedger {
	private nextSequence = 1;
	readonly events: CommittedInterWorkUnitRelationLedgerEvent[] = [];
	readonly retainedFieldValueCanonicalJsonBySha256 = new Map<string, string>();

	append(input: {
		eventFamily?: string;
		eventKind: string;
		actor?: Record<string, unknown>;
		subjectWorkspaceId?: string | null;
		subjectTaskId?: string | null;
		eventPayload: Record<string, unknown>;
		envelope?: Record<string, unknown>;
	}): void {
		const sequence = this.nextSequence++;
		this.events.push({
			eventId: `event-${sequence}`,
			globalCommittedEventSequence: sequence,
			recordedInSourceOfTruthEventLogAt: sequence,
			eventFamily: input.eventFamily ?? "task_mutation_event",
			eventKind: input.eventKind,
			occurredAt: sequence * 100,
			actor: (input.actor ?? {
				kanbanActorKind: "kanban_runtime_system_component",
				kanbanRuntimeSystemComponentName: "test",
			}) as { kanbanActorKind: string },
			recordCaptureChannel: "live_runtime_capture",
			subjectWorkspaceId: input.subjectWorkspaceId ?? null,
			subjectTaskId: input.subjectTaskId ?? null,
			onBehalfOfInitiatingWorkUnit: null,
			actorKanbanTaskConversationSessionId: null,
			actorNativeConversationSessionIdentity: null,
			...input.envelope,
			eventPayload: input.eventPayload,
		});
	}

	cardCreated(
		subject: KanbanBoardCardWorkUnitQualifiedReference,
		actor?: Record<string, unknown>,
		options: { envelope?: Record<string, unknown>; payload?: Record<string, unknown> } = {},
	): void {
		this.append({
			eventKind: "task_card_created_on_board",
			actor,
			subjectWorkspaceId: subject.workspaceId,
			subjectTaskId: subject.taskId,
			envelope: options.envelope,
			eventPayload: {
				subjectKanbanBoardCard: subject,
				boardColumnIdAtCreation: "backlog",
				fieldValueSha256ByFieldNameAtCreation: { title: `title-of-${subject.taskId}` },
				taskMutationOccurrenceCaptureMode: "captured_within_runtime_persistence_funnel",
				taskMutationIntentKind: "test_intent",
				...options.payload,
			},
		});
	}

	project(): RecordedInterWorkUnitRelationProjectionState {
		const state = createEmptyRecordedInterWorkUnitRelationProjectionState();
		applyCommittedLedgerEventsToRecordedInterWorkUnitRelationProjection(
			state,
			this.events,
			(sha256) => this.retainedFieldValueCanonicalJsonBySha256.get(sha256) ?? null,
		);
		return state;
	}

	originOf(subject: KanbanBoardCardWorkUnitQualifiedReference): TaskCreationOrigin {
		const state = this.project();
		return assembleTaskCreationOriginOfKanbanBoardCardIdentity(
			state,
			findKanbanBoardCardIdentityForTaskCreationOrigin(state, subject),
			{
				localKanbanInstance: LOCAL_INSTANCE,
				lookupKanbanInstanceDisplayName: (id) => (id === PEER_INSTANCE_ID ? "ws-b" : null),
			},
		);
	}
}

const SOURCE = card("ws-a", "s0001");
const CHILD = card("ws-a", "c0001", 2_000);

describe("行动者 → 创建者类别", () => {
	it.each([
		[{ kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" }, "human_user", null],
		[actedByCard(SOURCE), "agent", null],
		[
			{
				kanbanActorKind: "kanban_unmanaged_standalone_agent_conversation_session_work_unit",
				actingStandaloneAgentConversationSession: {},
			},
			"agent",
			null,
		],
		[
			{ kanbanActorKind: "kanban_home_sidebar_agent_session_not_a_work_unit", homeSidebarAgentSessionId: "home" },
			"agent",
			null,
		],
		[
			{ kanbanActorKind: "kanban_runtime_system_component", kanbanRuntimeSystemComponentName: "triage" },
			"kanban_system_on_behalf",
			null,
		],
		[
			{
				kanbanActorKind: "kanban_web_ui_client_side_automation_with_verified_page_load_nonce",
				boardMutationInitiator: "x",
			},
			"kanban_system_on_behalf",
			null,
		],
		[
			{
				kanbanActorKind:
					"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
			},
			"undeterminable",
			"web_ui_request_without_board_mutation_initiator_annotation",
		],
		[
			{ kanbanActorKind: "kanban_cli_invocation_without_task_or_session_environment" },
			"undeterminable",
			"kanban_cli_invocation_without_task_or_session_environment",
		],
		[
			{ kanbanActorKind: "direct_runtime_trpc_caller_without_cli_actor_header_or_web_ui_page_load_nonce" },
			"undeterminable",
			"direct_runtime_trpc_caller_without_actor_evidence",
		],
		[{ kanbanActorKind: "unresolved_actor", unresolvedActorReason: "r" }, "undeterminable", "unresolved_actor"],
		[{ kanbanActorKind: "some_future_actor" }, "undeterminable", "unknown_actor_kind"],
	])("%j → %s", (actor, category, reason) => {
		const creator = mapKanbanActorToTaskCreator(actor);
		expect(creator.creatorCategory).toBe(category);
		expect(creator.undeterminableReason).toBe(reason);
		expect(creator.declaredByOtherKanbanInstanceUnverified).toBe(false);
	});

	it("转发行动者按来源实例自述的内层行动者再映射一次，并标注未核实", () => {
		expect(
			mapKanbanActorToTaskCreator({
				kanbanActorKind: "kanban_peer_instance_forwarded_actor",
				actorAsResolvedByOriginKanbanInstance: {
					kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce",
				},
			}),
		).toMatchObject({ creatorCategory: "human_user", declaredByOtherKanbanInstanceUnverified: true });
		expect(
			mapKanbanActorToTaskCreator({
				kanbanActorKind: "kanban_peer_instance_forwarded_actor",
				actorAsResolvedByOriginKanbanInstance: null,
			}),
		).toMatchObject({
			creatorCategory: "undeterminable",
			undeterminableReason: "other_kanban_instance_did_not_declare_actor",
		});
		// 自述链只信一层。
		expect(
			mapKanbanActorToTaskCreator({
				kanbanActorKind: "kanban_peer_instance_forwarded_actor",
				actorAsResolvedByOriginKanbanInstance: { kanbanActorKind: "kanban_peer_instance_forwarded_actor" },
			}),
		).toMatchObject({
			creatorCategory: "undeterminable",
			undeterminableReason: "other_kanban_instance_declared_actor_unreadable",
		});
	});
});

describe("任务创始来源的推导", () => {
	it("按项目和代次批量读取创建来源，只读一次投影并兼容旧版手动筛选", async () => {
		const ledger = new SyntheticLedger();
		const human = { kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" };
		ledger.cardCreated(card("a", "manual"), human);
		ledger.cardCreated(card("a", "agent"), actedByCard(card("a", "manual")));
		ledger.cardCreated(card("b", "agent"), human);
		ledger.cardCreated(card("a", "auto"));
		ledger.cardCreated(card("a", "browser"), {
			kanbanActorKind: "kanban_web_ui_client_side_automation_with_verified_page_load_nonce",
			boardMutationInitiator: "x",
		});
		ledger.cardCreated(card("a", "standalone"), {
			kanbanActorKind: "kanban_unmanaged_standalone_agent_conversation_session_work_unit",
			actingStandaloneAgentConversationSession: {},
		});
		ledger.cardCreated(card("a", "sidebar"), {
			kanbanActorKind: "kanban_home_sidebar_agent_session_not_a_work_unit",
			homeSidebarAgentSessionId: "home",
		});
		ledger.cardCreated(card("a", "cli"), {
			kanbanActorKind: "kanban_cli_invocation_without_task_or_session_environment",
		});
		ledger.cardCreated(card("a", "peer"), {
			kanbanActorKind: "kanban_peer_instance_forwarded_actor",
			originPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			originKanbanInstanceDisplayName: "ws-b",
			peerKanbanInstanceAccessGrantId: "grant-1",
			actorAsResolvedByOriginKanbanInstance: human,
		});
		ledger.cardCreated(card("a", "claim"), human, {
			payload: { taskMutationIntentKind: "peer_instance_task_claimed" },
		});
		ledger.append({
			eventFamily: "fact_observed_by_kanban_runtime_event",
			eventKind: "board_state_baseline_observed_at_live_task_mutation_capture_activation",
			subjectWorkspaceId: "a",
			eventPayload: { baselineTaskCards: [{ kanbanBoardCard: card("a", "old"), boardColumnId: "backlog" }] },
		});
		ledger.cardCreated(card("b", "moved"), human);
		ledger.append({
			eventKind: "task_card_project_transfer_completed",
			subjectWorkspaceId: "b",
			subjectTaskId: "moved",
			eventPayload: { subjectKanbanBoardCard: card("b", "moved"), targetWorkspaceId: "a" },
		});
		let reads = 0;
		const api = createWorkUnitRelationReadApi({
			readRecordedInterWorkUnitRelationProjection: async (read) => {
				reads++;
				return read({
					projectionState: ledger.project(),
					readRetainedTaskCardFieldValuesBySha256: async () => new Map(),
					findRetainedTaskCardFieldKeywordMatchesBySha256: async () => new Map(),
				});
			},
			getWorkspacePathById: () => null,
			readLatestNotificationSummaryTextOfTaskCard: async () => null,
		});
		expect(
			await api.getTaskCreatorCategories(
				{ workspaceId: "a", workspacePath: "/repos/a" },
				{
					includeSources: true,
					tasks: [
						{ taskId: "manual", createdAt: 1000 },
						{ taskId: "agent", createdAt: 1000 },
						{ taskId: "auto", createdAt: 1000 },
						{ taskId: "manual", createdAt: 999 },
						{ taskId: "peer", createdAt: 1000 },
						{ taskId: "claim", createdAt: 1000 },
						...["browser", "standalone", "sidebar", "cli", "old", "moved"].map((taskId) => ({
							taskId,
							createdAt: 1000,
						})),
					],
				},
			),
		).toEqual({
			matches: [true, false, false, null, true, null, false, false, false, false, false, true],
			sources: [
				"manual",
				"task_agent",
				"system",
				null,
				"manual",
				null,
				"browser_automation",
				"standalone_agent",
				"sidebar_agent",
				"unknown",
				"unknown",
				"manual",
			],
		});
		expect(reads).toBe(1);
	});
	it("界面手势建卡：人工、本机，没有派生来源", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(CHILD, { kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" });
		expect(ledger.originOf(CHILD)).toMatchObject({
			recordState: "recorded",
			creator: { creatorCategory: "human_user" },
			creationKanbanInstance: {
				persistentKanbanInstanceId: LOCAL_INSTANCE.persistentKanbanInstanceId,
				isOwningKanbanInstanceOfThisRecord: true,
				verification: "recorded_by_owning_kanban_instance_ledger",
			},
			derivationSource: null,
			derivationSourceConversationSession: null,
			creationOriginSource: "owning_kanban_instance_ledger",
			creationLedgerEventId: "event-1",
		});
	});

	it("agent 经 CLI 建卡：派生来源就是行动的卡，主会话可由会话 id 等于卡 id 核对", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(SOURCE);
		// 来源卡主会话的原生身份已被观测到：声明的两项都对得上。
		ledger.append({
			eventFamily: "agent_conversation_session_identity_event",
			eventKind: "new_native_conversation_session_identity_observed_for_kanban_task_conversation_session",
			subjectWorkspaceId: SOURCE.workspaceId,
			subjectTaskId: SOURCE.taskId,
			eventPayload: {
				kanbanTaskConversationSessionId: SOURCE.taskId,
				conversationSessionIdentityKey: {
					conversationSessionHostKanbanAgentId: "claude",
					nativeConversationSessionId: "native-1",
				},
			},
		});
		ledger.cardCreated(CHILD, actedByCard(SOURCE), {
			envelope: {
				actorKanbanTaskConversationSessionId: SOURCE.taskId,
				actorNativeConversationSessionIdentity: {
					conversationSessionHostKanbanAgentId: "claude",
					nativeConversationSessionId: "native-1",
				},
			},
		});
		const origin = ledger.originOf(CHILD);
		expect(origin).toMatchObject({
			creator: { creatorCategory: "agent", creatorKanbanActorKind: "kanban_board_card_work_unit" },
			derivationSource: {
				derivedFromWorkUnit: SOURCE,
				derivationKind: "created_by_acting_work_unit",
				declaredByOtherKanbanInstanceUnverified: false,
			},
			derivationSourceConversationSession: {
				kanbanTaskConversationSessionId: SOURCE.taskId,
				conversationSessionRole: "main",
				verification: "declared_session_observed_in_source_work_unit",
			},
		});
		expect(origin.derivationSource?.provenanceRelationId).toMatch(/^recorded-relation-/u);
	});

	it("侧会话声明的会话 id：没被观测到时标未核实，观测到之后核对通过", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(SOURCE);
		ledger.cardCreated(CHILD, actedByCard(SOURCE), {
			envelope: { actorKanbanTaskConversationSessionId: "side-session-1" },
		});
		expect(ledger.originOf(CHILD).derivationSourceConversationSession).toMatchObject({
			kanbanTaskConversationSessionId: "side-session-1",
			conversationSessionRole: "side",
			verification: "declared_unverified",
		});
		ledger.append({
			eventFamily: "agent_conversation_session_identity_event",
			eventKind: "new_native_conversation_session_identity_observed_for_kanban_task_conversation_session",
			subjectWorkspaceId: SOURCE.workspaceId,
			subjectTaskId: "side-session-1",
			eventPayload: {
				kanbanTaskConversationSessionId: "side-session-1",
				conversationSessionIdentityKey: {
					conversationSessionHostKanbanAgentId: "claude",
					nativeConversationSessionId: "side-native",
				},
				taskConversationSessionMetadata: {
					workspaceTaskId: SOURCE.taskId,
					taskConversationSessionRole: "by_the_way",
				},
			},
		});
		expect(ledger.originOf(CHILD).derivationSourceConversationSession?.verification).toBe(
			"declared_session_observed_in_source_work_unit",
		);
	});

	it("从侧会话分出独立任务：人工也有派生来源，来源会话由 runtime 记下", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(SOURCE);
		ledger.retainedFieldValueCanonicalJsonBySha256.set(
			"side-origin",
			JSON.stringify({
				creationRequestId: "11111111-1111-4111-8111-111111111111",
				sourceWorkspaceId: SOURCE.workspaceId,
				sourceTaskId: SOURCE.taskId,
				sourceTaskConversationSessionId: "peer-session",
				sourceNativeSessionId: "original-native",
				sourceContextCapturedAt: 1,
				contextInheritance: "fork_source_conversation",
				worktreeSource: "copy_source_git_working_state_immediately",
				contextArtifactDirectory: "/persistent/source",
			}),
		);
		ledger.cardCreated(
			CHILD,
			{ kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" },
			{ payload: { fieldValueSha256ByFieldNameAtCreation: { independentTaskCreationProvenance: "side-origin" } } },
		);
		expect(ledger.originOf(CHILD)).toMatchObject({
			creator: { creatorCategory: "human_user" },
			derivationSource: { derivedFromWorkUnit: SOURCE, derivationKind: "split_from_side_conversation" },
			derivationSourceConversationSession: {
				kanbanTaskConversationSessionId: "peer-session",
				conversationSessionRole: "side",
				verification: "recorded_by_kanban_runtime",
			},
		});
	});

	it("系统组件按某张卡的请求代建：系统代为执行，派生来源是 onBehalfOf", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(SOURCE);
		ledger.cardCreated(
			CHILD,
			{ kanbanActorKind: "kanban_runtime_system_component", kanbanRuntimeSystemComponentName: "support_triage" },
			{ envelope: { onBehalfOfInitiatingWorkUnit: SOURCE } },
		);
		expect(ledger.originOf(CHILD)).toMatchObject({
			creator: { creatorCategory: "kanban_system_on_behalf", kanbanRuntimeSystemComponentName: "support_triage" },
			derivationSource: {
				derivedFromWorkUnit: SOURCE,
				derivationKind: "created_by_system_component_on_behalf_of_work_unit",
			},
			derivationSourceConversationSession: null,
		});
	});

	it("账本启用前就有的卡、只见到修改的卡、不认识的卡：如实说未记录，不猜", () => {
		const ledger = new SyntheticLedger();
		ledger.append({
			eventFamily: "fact_observed_by_kanban_runtime_event",
			eventKind: "board_state_baseline_observed_at_live_task_mutation_capture_activation",
			subjectWorkspaceId: "ws-a",
			eventPayload: { baselineTaskCards: [{ kanbanBoardCard: SOURCE, boardColumnId: "backlog" }] },
		});
		ledger.append({
			eventKind: "task_card_field_value_changed",
			subjectWorkspaceId: CHILD.workspaceId,
			subjectTaskId: CHILD.taskId,
			eventPayload: { subjectKanbanBoardCard: CHILD, changedTaskCardFieldName: "title" },
		});
		expect(ledger.originOf(SOURCE)).toMatchObject({
			recordState: "not_recorded",
			notRecordedReason: "card_predates_relation_ledger_live_capture",
			creator: null,
		});
		expect(ledger.originOf(CHILD)).toMatchObject({
			recordState: "not_recorded",
			notRecordedReason: "creation_not_captured_by_ledger",
		});
		expect(ledger.originOf(card("ws-a", "zzzzz"))).toMatchObject({
			recordState: "not_recorded",
			notRecordedReason: "card_unknown_to_relation_ledger",
		});
	});

	it("同机项目迁移只进迁移来历，不改变创始来源", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(SOURCE);
		ledger.cardCreated(CHILD, actedByCard(SOURCE));
		ledger.append({
			eventKind: "task_card_project_transfer_completed",
			subjectWorkspaceId: CHILD.workspaceId,
			subjectTaskId: CHILD.taskId,
			eventPayload: { subjectKanbanBoardCard: CHILD, targetWorkspaceId: "ws-z" },
		});
		const origin = ledger.originOf({ ...CHILD, workspaceId: "ws-z" });
		expect(origin.derivationSource?.derivedFromWorkUnit).toEqual(SOURCE);
		expect(origin.migrationHistory).toEqual([
			expect.objectContaining({
				migrationKind: "project_transfer_on_same_kanban_instance",
				fromWorkspaceId: "ws-a",
				toWorkspaceId: "ws-z",
			}),
		]);
	});
});

describe("RVF 第一轮修复（10d58）", () => {
	const sha256OfCanonicalJsonString = (value: string) =>
		createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

	it("主会话交接后：按派生那一刻来源卡的主会话绑定判主 / 侧会话，而不是按会话 id 是否等于卡 id", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(SOURCE);
		ledger.append({
			eventKind: "task_card_field_value_changed",
			actor: { kanbanActorKind: "kanban_runtime_system_component", kanbanRuntimeSystemComponentName: "handover" },
			subjectWorkspaceId: SOURCE.workspaceId,
			subjectTaskId: SOURCE.taskId,
			eventPayload: {
				subjectKanbanBoardCard: SOURCE,
				changedTaskCardFieldName: "mainTaskConversationSessionId",
				fieldValueAfterSha256: sha256OfCanonicalJsonString("collaborator-1"),
			},
		});
		const createdByCollaborator = card("ws-a", "c0002", 3_000);
		const createdByFormerMain = card("ws-a", "c0003", 4_000);
		ledger.cardCreated(createdByCollaborator, actedByCard(SOURCE), {
			envelope: { actorKanbanTaskConversationSessionId: "collaborator-1" },
		});
		ledger.cardCreated(createdByFormerMain, actedByCard(SOURCE), {
			envelope: { actorKanbanTaskConversationSessionId: SOURCE.taskId },
		});
		expect(ledger.originOf(createdByCollaborator).derivationSourceConversationSession?.conversationSessionRole).toBe(
			"main",
		);
		expect(ledger.originOf(createdByFormerMain).derivationSourceConversationSession?.conversationSessionRole).toBe(
			"side",
		);
	});

	it("声明了的会话标识每一项都要对上：原生会话对上、kanban 会话 id 对不上仍是未核实", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(SOURCE);
		ledger.append({
			eventFamily: "agent_conversation_session_identity_event",
			eventKind: "new_native_conversation_session_identity_observed_for_kanban_task_conversation_session",
			subjectWorkspaceId: SOURCE.workspaceId,
			subjectTaskId: SOURCE.taskId,
			eventPayload: {
				kanbanTaskConversationSessionId: SOURCE.taskId,
				conversationSessionIdentityKey: {
					conversationSessionHostKanbanAgentId: "claude",
					nativeConversationSessionId: "native-real",
				},
			},
		});
		const nativeIdentity = {
			conversationSessionHostKanbanAgentId: "claude",
			nativeConversationSessionId: "native-real",
		};
		ledger.cardCreated(CHILD, actedByCard(SOURCE), {
			envelope: {
				actorKanbanTaskConversationSessionId: "stale-side-session",
				actorNativeConversationSessionIdentity: nativeIdentity,
			},
		});
		expect(ledger.originOf(CHILD).derivationSourceConversationSession?.verification).toBe("declared_unverified");
		const both = card("ws-a", "c0009", 9_000);
		ledger.cardCreated(both, actedByCard(SOURCE), {
			envelope: {
				actorKanbanTaskConversationSessionId: SOURCE.taskId,
				actorNativeConversationSessionIdentity: nativeIdentity,
			},
		});
		expect(ledger.originOf(both).derivationSourceConversationSession?.verification).toBe(
			"declared_session_observed_in_source_work_unit",
		);
	});

	it("认领建卡没有合规导入：创始来源是未记录，认领发起人不投影 created_by", () => {
		const ledger = new SyntheticLedger();
		const claimingAgentCard = card("ws-a", "a0001");
		ledger.cardCreated(claimingAgentCard);
		ledger.cardCreated(CHILD, actedByCard(claimingAgentCard), {
			payload: { taskMutationIntentKind: PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND },
		});
		expect(listRecordedInterWorkUnitRelationsTouchingWorkUnit(ledger.project(), CHILD)).toEqual([]);
		expect(ledger.originOf(CHILD)).toMatchObject({
			recordState: "not_recorded",
			notRecordedReason: "claimed_from_other_kanban_instance_without_imported_creation_origin",
			creator: null,
		});
	});

	it("派生来源为空时说清原因：人工直接新建是「不是派生的」，创建者无法判定时是「无法判定」", () => {
		const ledger = new SyntheticLedger();
		const undeterminedCard = card("ws-a", "u0001", 7_000);
		ledger.cardCreated(CHILD, { kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" });
		ledger.cardCreated(undeterminedCard, {
			kanbanActorKind: "kanban_cli_invocation_without_task_or_session_environment",
		});
		expect(ledger.originOf(CHILD).derivationSourceAbsence).toBe("not_derived_from_a_work_unit");
		expect(ledger.originOf(undeterminedCard).derivationSourceAbsence).toBe("not_determinable");
		ledger.cardCreated(SOURCE);
		const derived = card("ws-a", "d0001", 8_000);
		ledger.cardCreated(derived, actedByCard(SOURCE));
		expect(ledger.originOf(derived).derivationSourceAbsence).toBeNull();
	});

	it("导入快照的锚点若带限定项目 ID，投影与读模型都换成另一实例上的工作单元，不当本机卡", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(
			CHILD,
			{
				kanbanActorKind: "kanban_runtime_system_component",
				kanbanRuntimeSystemComponentName: "peer_instance_task_claim",
			},
			{ payload: { taskMutationIntentKind: PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND } },
		);
		const qualifiedAnchor = {
			...card("cline-kanban", "ee111", 6_000),
			workspaceId: `${PEER_INSTANCE_ID}~cline-kanban`,
		};
		ledger.append({
			eventKind: "task_creation_origin_imported_from_source_kanban_instance_card",
			actor: { kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" },
			subjectWorkspaceId: CHILD.workspaceId,
			subjectTaskId: CHILD.taskId,
			eventPayload: {
				subjectKanbanBoardCard: CHILD,
				sourceKanbanBoardCardOnOtherKanbanInstance: {
					workUnitType: "kanban_work_unit_on_other_kanban_instance",
					owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
					workUnitInOwningKanbanInstanceNamespace: card("cline-kanban", "ee999", 5_000),
				},
				sourceKanbanInstanceDisplayNameAtClaim: "ws-b",
				importedTaskCreationOriginSnapshot: {
					recordState: "recorded",
					notRecordedReason: null,
					unavailableReason: null,
					subjectKanbanBoardCard: null,
					createdAt: 50,
					creator: mapKanbanActorToTaskCreator(actedByCard(SOURCE)),
					creationKanbanInstance: null,
					derivationSource: {
						derivedFromWorkUnit: qualifiedAnchor,
						derivedFromWorkUnitDisplayLabel: null,
						derivationKind: "created_by_acting_work_unit",
						provenanceRelationId: null,
						declaredByOtherKanbanInstanceUnverified: false,
					},
					derivationSourceConversationSession: null,
					creationOriginSource: "owning_kanban_instance_ledger",
					migrationHistory: [],
					creationLedgerEventId: null,
				},
			},
		});
		const expectedAnchor = {
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			workUnitInOwningKanbanInstanceNamespace: card("cline-kanban", "ee111", 6_000),
		};
		const [relation] = listRecordedInterWorkUnitRelationsTouchingWorkUnit(ledger.project(), CHILD);
		expect(relation?.relationStatementAnchorWorkUnitRef).toEqual(expectedAnchor);
		expect(ledger.originOf(CHILD).derivationSource?.derivedFromWorkUnit).toEqual(expectedAnchor);
	});

	it("直连读到的创始来源换算成导入快照：派生来源换算一次，subjectKanbanBoardCard 清空", () => {
		const origin: TaskCreationOrigin = {
			recordState: "recorded",
			notRecordedReason: null,
			unavailableReason: null,
			subjectKanbanBoardCard: card("cline-kanban", "ee999", 5_000),
			createdAt: 1,
			creator: null,
			creationKanbanInstance: null,
			derivationSource: {
				derivedFromWorkUnit: card("cline-kanban", "p0001", 1),
				derivedFromWorkUnitDisplayLabel: "task p0001",
				derivationKind: "created_by_acting_work_unit",
				provenanceRelationId: "r",
				declaredByOtherKanbanInstanceUnverified: false,
			},
			derivationSourceConversationSession: null,
			creationOriginSource: "owning_kanban_instance_ledger",
			migrationHistory: [],
			creationLedgerEventId: null,
		};
		const snapshot = buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead(origin, {
			sourcePersistentKanbanInstanceId: PEER_INSTANCE_ID,
			localPersistentKanbanInstanceId: LOCAL_INSTANCE.persistentKanbanInstanceId,
		});
		expect(snapshot.subjectKanbanBoardCard).toBeNull();
		expect(snapshot.derivationSource?.derivedFromWorkUnit).toEqual({
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			workUnitInOwningKanbanInstanceNamespace: card("cline-kanban", "p0001", 1),
		});
	});
});

describe("跨实例建卡的创始来源", () => {
	const PEER_SOURCE_CARD = card("cline-kanban", "cc1b8", 3_000);

	function forwardedActor(declaredActor: Record<string, unknown> | null): Record<string, unknown> {
		return {
			kanbanActorKind: "kanban_peer_instance_forwarded_actor",
			originPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			originKanbanInstanceDisplayName: "ws-b (grant)",
			peerKanbanInstanceAccessGrantId: "grant-1",
			actorAsResolvedByOriginKanbanInstance: declaredActor,
		};
	}

	it("所属实例：按来访实例自述的发起方投影 created_by，锚点是另一实例上的卡，标注未核实", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(
			CHILD,
			forwardedActor({
				...actedByCard(PEER_SOURCE_CARD),
				originActorConversationSessionContext: {
					kanbanTaskConversationSessionId: PEER_SOURCE_CARD.taskId,
					nativeConversationSessionIdentity: null,
				},
			}),
		);
		const expectedAnchor: KanbanWorkUnitOnOtherKanbanInstanceReference = {
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			workUnitInOwningKanbanInstanceNamespace: PEER_SOURCE_CARD,
		};
		expect(ledger.originOf(CHILD)).toMatchObject({
			creator: { creatorCategory: "agent", declaredByOtherKanbanInstanceUnverified: true },
			creationKanbanInstance: {
				persistentKanbanInstanceId: PEER_INSTANCE_ID,
				displayName: "ws-b",
				isOwningKanbanInstanceOfThisRecord: false,
				verification: "verified_by_peer_kanban_instance_access_grant_binding",
			},
			derivationSource: {
				derivedFromWorkUnit: expectedAnchor,
				derivationKind: "created_by_acting_work_unit",
				declaredByOtherKanbanInstanceUnverified: true,
			},
			derivationSourceConversationSession: {
				kanbanTaskConversationSessionId: PEER_SOURCE_CARD.taskId,
				conversationSessionRole: "main",
				verification: "declared_by_other_kanban_instance_unverified",
			},
		});
		const [relation] = listRecordedInterWorkUnitRelationsTouchingWorkUnit(ledger.project(), CHILD);
		expect(relation).toMatchObject({
			relationKind: "provenance_created_by",
			relationStatementAnchorWorkUnitRef: expectedAnchor,
			isCreationTimePrimaryProvenanceOfSubjectCard: true,
			recordedRelationKindSpecificAttributes: {
				anchorIdentityDeclaredByOriginKanbanInstanceUnverified: true,
				originKanbanInstanceDisplayNameAtEvent: "ws-b (grant)",
			},
		});
	});

	it.each([
		["带实例限定的项目 ID", { ...PEER_SOURCE_CARD, workspaceId: `${PEER_INSTANCE_ID}~cline-kanban` }],
		["缺代次", { workUnitType: "kanban_board_card", workspaceId: "cline-kanban", taskId: "cc1b8" }],
		["坏任务 ID", { ...PEER_SOURCE_CARD, taskId: "../etc" }],
	])("自述的卡形状不合法（%s）：不投影关系，创建者降为无法判定", (_label, actingCard) => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(
			CHILD,
			forwardedActor({ kanbanActorKind: "kanban_board_card_work_unit", actingKanbanBoardCardWorkUnit: actingCard }),
		);
		expect(listRecordedInterWorkUnitRelationsTouchingWorkUnit(ledger.project(), CHILD)).toEqual([]);
		expect(classifyTaskCreationSource(ledger.originOf(CHILD).creator)).toBe("unknown");
		expect(ledger.originOf(CHILD)).toMatchObject({
			creator: {
				creatorCategory: "undeterminable",
				undeterminableReason: "other_kanban_instance_declared_actor_unreadable",
			},
			creationKanbanInstance: { persistentKanbanInstanceId: PEER_INSTANCE_ID },
			derivationSource: null,
		});
	});

	it("发起方：反向确认事件让本机来源卡看到「在另一实例上建了 X」；同一键重放只有一条", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(SOURCE);
		const subjectOnOtherInstance: KanbanWorkUnitOnOtherKanbanInstanceReference = {
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			workUnitInOwningKanbanInstanceNamespace: card("cline-kanban", "dd123", 4_000),
		};
		for (let attempt = 0; attempt < 2; attempt += 1) {
			ledger.append({
				eventKind: "task_card_creation_on_other_kanban_instance_confirmed",
				actor: actedByCard(SOURCE),
				eventPayload: {
					subjectKanbanBoardCardOnOtherKanbanInstance: subjectOnOtherInstance,
					owningKanbanInstanceDisplayNameAtConfirmation: "ws-b",
					peerInstanceOriginatedBacklogTaskCreationIdempotencyKey: "key-1",
					confirmedByProcedurePath: "workspace.createBacklogTaskCardForPeerInstance",
				},
			});
		}
		const state = ledger.project();
		const relations = listRecordedInterWorkUnitRelationsTouchingWorkUnit(state, SOURCE);
		expect(relations).toHaveLength(1);
		expect(relations[0]).toMatchObject({
			relationKind: "provenance_created_by",
			relationStatementSubjectWorkUnitRef: subjectOnOtherInstance,
			relationStatementAnchorWorkUnitRef: SOURCE,
			// 主来源规则只用于本机卡。
			isCreationTimePrimaryProvenanceOfSubjectCard: false,
		});
		const subjectKey = buildRecordedInterWorkUnitRelationEndpointWorkUnitKey(subjectOnOtherInstance);
		expect(subjectKey).toBe(`other_kanban_instance:${PEER_INSTANCE_ID}:kanban_board_card:cline-kanban:dd123:4000`);
		const rendered = renderWorkUnitRelationNeighborhoodSummaryText({
			subjectWorkUnit: {
				workUnitKey: buildRecordedInterWorkUnitRelationEndpointWorkUnitKey(SOURCE),
				workUnit: SOURCE,
				workUnitDisplayLabel: "task s0001 [ws-a]",
				kanbanBoardCardIdentity: null,
			},
			recordedRelations: relations,
			workUnitDisplayLabelByWorkUnitKey: new Map([
				[subjectKey, "task dd123 [cline-kanban] on Kanban instance ws-b"],
			]),
			conversationSessionOwnershipConflictDiagnosticCount: 0,
		});
		expect(rendered.renderedNeighborhoodSummaryText).toContain(
			"- This task created task dd123 [cline-kanban] on Kanban instance ws-b",
		);
		expect(rendered.hasAnyRelationVisibleByDefault).toBe(true);
	});

	it("认领导入：创始来源取自来源实例的记载，created_by 按快照锚点投影成主来源，迁移来历加一条认领", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(SOURCE);
		// 认领建卡本身：系统组件、不填 onBehalfOf，不顶替创建者。
		ledger.cardCreated(CHILD, {
			kanbanActorKind: "kanban_runtime_system_component",
			kanbanRuntimeSystemComponentName: "peer_instance_task_claim",
		});
		const sourceCardOnPeer: KanbanWorkUnitOnOtherKanbanInstanceReference = {
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			workUnitInOwningKanbanInstanceNamespace: card("cline-kanban", "ee999", 5_000),
		};
		const snapshot: TaskCreationOrigin = {
			recordState: "recorded",
			notRecordedReason: null,
			unavailableReason: null,
			subjectKanbanBoardCard: card("cline-kanban", "ee999", 5_000),
			createdAt: 50,
			creator: mapKanbanActorToTaskCreator(actedByCard(SOURCE)),
			creationKanbanInstance: {
				persistentKanbanInstanceId: PEER_INSTANCE_ID,
				displayName: "ws-b",
				isOwningKanbanInstanceOfThisRecord: true,
				verification: "recorded_by_owning_kanban_instance_ledger",
			},
			// 已换算到本机命名空间：来源卡在本机。
			derivationSource: {
				derivedFromWorkUnit: SOURCE,
				derivedFromWorkUnitDisplayLabel: null,
				derivationKind: "created_by_acting_work_unit",
				provenanceRelationId: "recorded-relation-on-peer",
				declaredByOtherKanbanInstanceUnverified: true,
			},
			derivationSourceConversationSession: null,
			creationOriginSource: "owning_kanban_instance_ledger",
			migrationHistory: [],
			creationLedgerEventId: "peer-event",
		};
		ledger.append({
			eventKind: "task_creation_origin_imported_from_source_kanban_instance_card",
			actor: { kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" },
			subjectWorkspaceId: CHILD.workspaceId,
			subjectTaskId: CHILD.taskId,
			eventPayload: {
				subjectKanbanBoardCard: CHILD,
				sourceKanbanBoardCardOnOtherKanbanInstance: sourceCardOnPeer,
				sourceKanbanInstanceDisplayNameAtClaim: "ws-b",
				importedTaskCreationOriginSnapshot: snapshot,
			},
		});
		const origin = ledger.originOf(CHILD);
		expect(classifyTaskCreationSource(origin.creator)).toBe("task_agent");
		expect(origin).toMatchObject({
			creationOriginSource: "imported_from_source_kanban_instance_at_claim",
			subjectKanbanBoardCard: CHILD,
			creator: { creatorCategory: "agent" },
			creationKanbanInstance: {
				persistentKanbanInstanceId: PEER_INSTANCE_ID,
				isOwningKanbanInstanceOfThisRecord: false,
				verification: "recorded_by_source_kanban_instance_before_claim",
			},
			derivationSource: { derivedFromWorkUnit: SOURCE },
			migrationHistory: [
				expect.objectContaining({
					migrationKind: "claimed_from_other_kanban_instance",
					sourceKanbanBoardCard: sourceCardOnPeer,
					claimInitiator: expect.objectContaining({ creatorCategory: "human_user" }),
				}),
			],
		});
		const [relation] = listRecordedInterWorkUnitRelationsTouchingWorkUnit(ledger.project(), CHILD);
		expect(relation).toMatchObject({
			relationKind: "provenance_created_by",
			relationStatementAnchorWorkUnitRef: SOURCE,
			isCreationTimePrimaryProvenanceOfSubjectCard: true,
			recordedRelationKindSpecificAttributes: { importedFromSourceKanbanInstanceAtClaim: true },
		});
		expect(origin.derivationSource?.provenanceRelationId).toBe(relation?.relationId);
	});

	it("认领由某张卡的 agent 发起时，导入的 created_by 仍是创建时主来源", () => {
		const ledger = new SyntheticLedger();
		const claimingAgentCard = card("ws-a", "a0001");
		ledger.cardCreated(SOURCE);
		ledger.cardCreated(claimingAgentCard);
		ledger.cardCreated(CHILD, actedByCard(claimingAgentCard));
		ledger.append({
			eventKind: "task_creation_origin_imported_from_source_kanban_instance_card",
			actor: actedByCard(claimingAgentCard),
			subjectWorkspaceId: CHILD.workspaceId,
			subjectTaskId: CHILD.taskId,
			eventPayload: {
				subjectKanbanBoardCard: CHILD,
				sourceKanbanBoardCardOnOtherKanbanInstance: {
					workUnitType: "kanban_work_unit_on_other_kanban_instance",
					owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
					workUnitInOwningKanbanInstanceNamespace: card("cline-kanban", "ee999", 5_000),
				},
				sourceKanbanInstanceDisplayNameAtClaim: "ws-b",
				importedTaskCreationOriginSnapshot: {
					recordState: "recorded",
					notRecordedReason: null,
					unavailableReason: null,
					subjectKanbanBoardCard: card("cline-kanban", "ee999", 5_000),
					createdAt: 50,
					creator: mapKanbanActorToTaskCreator({
						kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce",
					}),
					creationKanbanInstance: null,
					derivationSource: {
						derivedFromWorkUnit: SOURCE,
						derivedFromWorkUnitDisplayLabel: null,
						derivationKind: "split_from_side_conversation",
						provenanceRelationId: null,
						declaredByOtherKanbanInstanceUnverified: false,
					},
					derivationSourceConversationSession: null,
					creationOriginSource: "owning_kanban_instance_ledger",
					migrationHistory: [],
					creationLedgerEventId: null,
				},
			},
		});
		const primary = listRecordedInterWorkUnitRelationsTouchingWorkUnit(ledger.project(), CHILD).filter(
			(relation) => relation.isCreationTimePrimaryProvenanceOfSubjectCard,
		);
		expect(primary).toHaveLength(1);
		expect(primary[0]?.relationStatementAnchorWorkUnitRef).toEqual(SOURCE);
		expect(ledger.originOf(CHILD)).toMatchObject({
			creator: { creatorCategory: "human_user" },
			derivationSource: { derivedFromWorkUnit: SOURCE, provenanceRelationId: primary[0]?.relationId },
		});
	});

	it("快照不合契约的导入不生效，卡仍按本机账本给出创始来源", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(CHILD, { kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" });
		ledger.append({
			eventKind: "task_creation_origin_imported_from_source_kanban_instance_card",
			subjectWorkspaceId: CHILD.workspaceId,
			subjectTaskId: CHILD.taskId,
			eventPayload: { subjectKanbanBoardCard: CHILD, importedTaskCreationOriginSnapshot: { recordState: "?" } },
		});
		expect(ledger.originOf(CHILD)).toMatchObject({
			creationOriginSource: "owning_kanban_instance_ledger",
			creator: { creatorCategory: "human_user" },
			migrationHistory: [],
		});
	});
});

describe("另一实例上的工作单元引用", () => {
	const peerCard: KanbanWorkUnitOnOtherKanbanInstanceReference = {
		workUnitType: "kanban_work_unit_on_other_kanban_instance",
		owningPersistentKanbanInstanceId: LOCAL_INSTANCE.persistentKanbanInstanceId,
		workUnitInOwningKanbanInstanceNamespace: SOURCE,
	};

	it("内层实例就是本机时还原成本机引用，否则原样返回", () => {
		expect(
			normalizeWorkUnitReferenceRelativeToLocalKanbanInstance(peerCard, LOCAL_INSTANCE.persistentKanbanInstanceId),
		).toEqual(SOURCE);
		expect(normalizeWorkUnitReferenceRelativeToLocalKanbanInstance(peerCard, PEER_INSTANCE_ID)).toEqual(peerCard);
		expect(normalizeWorkUnitReferenceRelativeToLocalKanbanInstance(peerCard, null)).toEqual(peerCard);
	});

	it("转发改写器不进入内层引用：它的项目 ID 属于内层写明的实例", () => {
		const response = { derivedFromWorkUnit: peerCard, subjectKanbanBoardCard: SOURCE };
		expect(qualifyBareWorkspaceIdsFromOwningKanbanInstance(response, PEER_INSTANCE_ID)).toEqual({
			derivedFromWorkUnit: peerCard,
			subjectKanbanBoardCard: { ...SOURCE, workspaceId: `${PEER_INSTANCE_ID}~ws-a` },
		});
	});

	it("经转发读到的限定卡片引用可换算成另一实例上的工作单元", () => {
		expect(
			liftPeerQualifiedKanbanBoardCardReferenceIntoOtherKanbanInstanceReference({
				...SOURCE,
				workspaceId: `${PEER_INSTANCE_ID}~ws-a`,
			}),
		).toEqual({
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			workUnitInOwningKanbanInstanceNamespace: SOURCE,
		});
		expect(liftPeerQualifiedKanbanBoardCardReferenceIntoOtherKanbanInstanceReference(SOURCE)).toEqual(SOURCE);
	});

	it("认领导入的换算：来源实例的本机引用包成另一实例上的工作单元，指向本机的还原，直连与经转发两种应答结果相同", () => {
		const relocationInput = {
			sourcePersistentKanbanInstanceId: PEER_INSTANCE_ID,
			localPersistentKanbanInstanceId: LOCAL_INSTANCE.persistentKanbanInstanceId,
		};
		const sourceInstanceCard = card("cline-kanban", "ee999", 5_000);
		const expectedWrapped = {
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
			workUnitInOwningKanbanInstanceNamespace: sourceInstanceCard,
		};
		// 直连：裸 workspaceId。
		expect(
			relocateWorkUnitReferenceFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(
				sourceInstanceCard,
				relocationInput,
			),
		).toEqual(expectedWrapped);
		// 经本机转发：限定 workspaceId。
		expect(
			relocateWorkUnitReferenceFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(
				{ ...sourceInstanceCard, workspaceId: `${PEER_INSTANCE_ID}~cline-kanban` },
				relocationInput,
			),
		).toEqual(expectedWrapped);
		// 指向本机的另一实例引用还原成本机引用，不被误包成来源实例的。
		expect(
			relocateWorkUnitReferenceFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(peerCard, relocationInput),
		).toEqual(SOURCE);
		// 指向第三台实例的保持不动。
		const thirdInstanceCard = { ...peerCard, owningPersistentKanbanInstanceId: "cccccccccccc" };
		expect(
			relocateWorkUnitReferenceFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(
				thirdInstanceCard,
				relocationInput,
			),
		).toEqual(thirdInstanceCard);
		const standalone = {
			workUnitType: "kanban_unmanaged_standalone_agent_conversation_session" as const,
			conversationSessionHostKanbanAgentId: "claude",
			nativeConversationSessionId: "native-9",
		};
		expect(
			relocateWorkUnitReferenceFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(standalone, relocationInput),
		).toEqual({ ...expectedWrapped, workUnitInOwningKanbanInstanceNamespace: standalone });
	});

	it("投影表版本不低于 7（10d58 起；当前值由最近一次改投影规则的测试钉住）", () => {
		expect(RECORDED_INTER_WORK_UNIT_RELATION_PROJECTION_TABLE_VERSION).toBeGreaterThanOrEqual(7);
	});
});
