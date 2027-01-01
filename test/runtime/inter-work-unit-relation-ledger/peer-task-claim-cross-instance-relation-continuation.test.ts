import { describe, expect, it } from "vitest";
import {
	type AssertedInterWorkUnitRelation,
	isAssertedRelationPresentedAsAssertedByReaderOrConfirmed,
} from "../../../src/core/inter-work-unit-asserted-relation-kind-registry-contract";
import type {
	CommittedInterWorkUnitRelationLedgerEvent,
	InterWorkUnitRelationLedgerEventDraft,
	KanbanBoardCardWorkUnitQualifiedReference,
} from "../../../src/core/inter-work-unit-relation-ledger-event-contract";
import { renderAssertedRelationNeighborhoodSummarySections } from "../../../src/inter-work-unit-relation-ledger/asserted-relation-neighborhood-summary-text-rendering";
import { buildInterWorkUnitRelationWorkUnitKey } from "../../../src/inter-work-unit-relation-ledger/kanban-board-card-identity-projection-from-ledger-events";
import {
	applyCommittedLedgerEventsToRecordedInterWorkUnitRelationProjection,
	createEmptyRecordedInterWorkUnitRelationProjectionState,
	listRecordedInterWorkUnitRelationsTouchingWorkUnit,
	RECORDED_INTER_WORK_UNIT_RELATION_PROJECTION_TABLE_VERSION,
} from "../../../src/inter-work-unit-relation-ledger/recorded-inter-work-unit-relation-projection-from-ledger-events";
import type { RecordedInterWorkUnitRelationProjectionReader } from "../../../src/inter-work-unit-relation-ledger/recorded-inter-work-unit-relation-projection-kept-caught-up-with-ledger";
import {
	classifyPeerInstanceClaimImportOfSourceEffectiveAssertionIntoConfirmationMatrixRows,
	routeRelationAffectingConfirmableChangeThroughConfirmationAuthorityRows,
} from "../../../src/inter-work-unit-relation-ledger/relation-affecting-confirmable-change-confirmation-matrix-routing";
import { buildTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEventDraft } from "../../../src/inter-work-unit-relation-ledger/task-continued-on-other-kanban-instance-after-peer-task-release-event-recording";
import { assembleRecordedRelationNeighborhoodSummaryOfWorkUnit } from "../../../src/inter-work-unit-relation-ledger/work-unit-relation-neighborhood-summary-assembly";
import { buildIdempotencyKeyOfPeerInstanceClaimImportOfSourceEffectiveReferenceRelation } from "../../../src/trpc/work-unit-relation-assertion-write-api";

// ad16b M9：跨实例关系接续。迁出方记「由另一实例接续」，认领方导入两端都已认领到本机的断言型关系。

const CLAIMING_INSTANCE_ID = "bbbbbbbbbbbb";
const CLAIM_ID = "0f6a3c1e-2b7d-4c55-9a10-7e2f3b4c5d6e";

function card(workspaceId: string, taskId: string, incarnation = 1_000): KanbanBoardCardWorkUnitQualifiedReference {
	return { workUnitType: "kanban_board_card", workspaceId, taskId, taskIncarnationCreatedAtEpochMs: incarnation };
}

class SyntheticLedger {
	private nextSequence = 1;
	readonly events: CommittedInterWorkUnitRelationLedgerEvent[] = [];

	appendDraft(draft: InterWorkUnitRelationLedgerEventDraft): void {
		const sequence = this.nextSequence++;
		this.events.push({
			...draft,
			eventId: `event-${sequence}`,
			globalCommittedEventSequence: sequence,
			recordedInSourceOfTruthEventLogAt: sequence,
		} as CommittedInterWorkUnitRelationLedgerEvent);
	}

	cardCreated(
		subject: KanbanBoardCardWorkUnitQualifiedReference,
		actingCard?: KanbanBoardCardWorkUnitQualifiedReference,
	) {
		const sequence = this.nextSequence++;
		this.events.push({
			eventId: `event-${sequence}`,
			globalCommittedEventSequence: sequence,
			recordedInSourceOfTruthEventLogAt: sequence,
			eventFamily: "task_mutation_event",
			eventKind: "task_card_created_on_board",
			occurredAt: sequence * 100,
			actor: (actingCard
				? { kanbanActorKind: "kanban_board_card_work_unit", actingKanbanBoardCardWorkUnit: actingCard }
				: { kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" }) as {
				kanbanActorKind: string;
			},
			recordCaptureChannel: "live_runtime_capture",
			subjectWorkspaceId: subject.workspaceId,
			subjectTaskId: subject.taskId,
			onBehalfOfInitiatingWorkUnit: null,
			actorKanbanTaskConversationSessionId: null,
			actorNativeConversationSessionIdentity: null,
			eventPayload: {
				subjectKanbanBoardCard: subject,
				boardColumnIdAtCreation: "backlog",
				fieldValueSha256ByFieldNameAtCreation: {},
				taskMutationOccurrenceCaptureMode: "captured_within_runtime_persistence_funnel",
				taskMutationIntentKind: "test_intent",
			},
		} as CommittedInterWorkUnitRelationLedgerEvent);
	}

	reader(): RecordedInterWorkUnitRelationProjectionReader {
		const projectionState = createEmptyRecordedInterWorkUnitRelationProjectionState();
		applyCommittedLedgerEventsToRecordedInterWorkUnitRelationProjection(projectionState, this.events, () => null);
		return {
			projectionState,
			readRetainedTaskCardFieldValuesBySha256: async () => new Map(),
			findRetainedTaskCardFieldKeywordMatchesBySha256: async () => new Map(),
		};
	}
}

const CAPTURING_INSTANCE = {
	persistentKanbanInstanceId: "aaaaaaaaaaaa",
} as unknown as InterWorkUnitRelationLedgerEventDraft["capturingKanbanRuntimeInstance"];

describe("迁出方：由另一实例接续（M9 ①）", () => {
	const PARENT = card("ws-a", "par01", 500);
	const MOVED_OUT = card("ws-a", "rel01", 1_000);
	const continuation = buildTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEventDraft(
		{
			grantId: "grant-1",
			peerTaskClaimId: CLAIM_ID,
			subjectKanbanBoardCard: MOVED_OUT,
			continuingPersistentKanbanInstanceId: CLAIMING_INSTANCE_ID,
			continuingKanbanInstanceDisplayName: "M2",
			continuedAsTaskOnContinuingKanbanInstance: {
				workspaceId: "ws-b",
				taskId: "rel01",
				taskIncarnationCreatedAtEpochMs: 9_000,
			},
			releasedAtEpochMs: 8_000,
		},
		CAPTURING_INSTANCE,
		8_000,
	);

	function ledgerWithMovedOutCard(): SyntheticLedger {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(PARENT);
		ledger.cardCreated(MOVED_OUT, PARENT);
		ledger.appendDraft(continuation);
		return ledger;
	}

	it("事件由迁出服务系统组件记、不填 onBehalfOf，幂等键按 grant 与 claimId", () => {
		expect(continuation).toMatchObject({
			eventFamily: "task_mutation_event",
			eventKind: "task_continued_on_other_kanban_instance_after_peer_task_release",
			actor: {
				kanbanActorKind: "kanban_runtime_system_component",
				kanbanRuntimeSystemComponentName: "peer_task_release_service",
			},
			onBehalfOfInitiatingWorkUnit: null,
			idempotencyKey: `peer-task-release:grant-1:${CLAIM_ID}:continued-on-other-kanban-instance`,
			subjectWorkspaceId: "ws-a",
			subjectTaskId: "rel01",
		});
		// 版本 9 引入跨实例认领接续，后续扩展投影规则仍须保留这一能力。
		expect(RECORDED_INTER_WORK_UNIT_RELATION_PROJECTION_TABLE_VERSION).toBeGreaterThanOrEqual(9);
	});

	it("投影成跨设备认领接续：主语是另一实例上的接续卡，锚点是本机已迁出的卡；来源卡的摘要写明迁到哪里", async () => {
		const reader = ledgerWithMovedOutCard().reader();
		const relations = listRecordedInterWorkUnitRelationsTouchingWorkUnit(reader.projectionState, MOVED_OUT).filter(
			(relation) => relation.relationKind === "provenance_claimed_across_kanban_instances_from",
		);
		expect(relations).toHaveLength(1);
		expect(relations[0]).toMatchObject({
			relationStatementSubjectWorkUnitRef: {
				workUnitType: "kanban_work_unit_on_other_kanban_instance",
				owningPersistentKanbanInstanceId: CLAIMING_INSTANCE_ID,
				workUnitInOwningKanbanInstanceNamespace: card("ws-b", "rel01", 9_000),
			},
			relationStatementAnchorWorkUnitRef: MOVED_OUT,
			relationFirstEstablishedAt: 8_000,
			isCreationTimePrimaryProvenanceOfSubjectCard: false,
			recordedRelationKindSpecificAttributes: {
				peerTaskClaimId: CLAIM_ID,
				owningKanbanInstanceDisplayNameAtEvent: "M2",
			},
		});
		const summary = await assembleRecordedRelationNeighborhoodSummaryOfWorkUnit(reader, MOVED_OUT, () => null);
		expect(summary.renderedNeighborhoodSummaryText).toContain(
			`This task was claimed across Kanban instances as task rel01 [ws-b] on Kanban instance M2`,
		);
	});

	it("A 上其他卡的邻域里，已迁出的卡带着接续去向（标签与结构化字段的显示名都优先取本机配对记录）", async () => {
		const reader = ledgerWithMovedOutCard().reader();
		const summary = await assembleRecordedRelationNeighborhoodSummaryOfWorkUnit(reader, PARENT, () => null, 1, {
			lookupKanbanInstanceDisplayName: (id) => (id === CLAIMING_INSTANCE_ID ? "ws-b 笔记本" : null),
		});
		const movedOutNeighbor = summary.neighborWorkUnits.find(
			(entry) => entry.workUnitKey === buildInterWorkUnitRelationWorkUnitKey(MOVED_OUT),
		);
		expect(movedOutNeighbor?.workUnitDisplayLabel).toBe(
			"task rel01 [ws-a] (moved out; claimed across Kanban instances as task rel01 [ws-b] on Kanban instance ws-b 笔记本)",
		);
		expect(movedOutNeighbor?.kanbanBoardCardIdentity?.continuedOnOtherKanbanInstanceAfterPeerTaskRelease).toEqual({
			continuedAsKanbanBoardCardOnOtherKanbanInstance: {
				workUnitType: "kanban_work_unit_on_other_kanban_instance",
				owningPersistentKanbanInstanceId: CLAIMING_INSTANCE_ID,
				workUnitInOwningKanbanInstanceNamespace: card("ws-b", "rel01", 9_000),
			},
			continuingKanbanInstanceDisplayName: "ws-b 笔记本",
			releasedAt: 8_000,
		});
		expect(summary.renderedNeighborhoodSummaryText).toContain(
			"moved out; claimed across Kanban instances as task rel01",
		);
	});

	it("已迁出的卡之后在 A 上被永久删除：标签里接续去向与「已永久删除」都在", async () => {
		const ledger = ledgerWithMovedOutCard();
		ledger.appendDraft({
			...continuation,
			eventKind: "task_card_permanently_removed_from_board",
			idempotencyKey: null,
			eventPayload: { subjectKanbanBoardCard: MOVED_OUT, lastBoardColumnIdBeforeRemoval: "in_progress" },
		} as InterWorkUnitRelationLedgerEventDraft);
		const summary = await assembleRecordedRelationNeighborhoodSummaryOfWorkUnit(ledger.reader(), PARENT, () => null);
		expect(
			summary.neighborWorkUnits.find(
				(entry) => entry.workUnitKey === buildInterWorkUnitRelationWorkUnitKey(MOVED_OUT),
			)?.workUnitDisplayLabel,
		).toBe(
			"task rel01 [ws-a] (moved out; claimed across Kanban instances as task rel01 [ws-b] on Kanban instance M2) (permanently removed)",
		);
	});

	it("payload 读不懂的事件不投影、不抛错", () => {
		const ledger = new SyntheticLedger();
		ledger.cardCreated(MOVED_OUT);
		ledger.appendDraft({
			...continuation,
			eventPayload: { subjectKanbanBoardCard: MOVED_OUT, continuedAsKanbanBoardCardOnOtherKanbanInstance: "坏的" },
		});
		const reader = ledger.reader();
		expect(
			listRecordedInterWorkUnitRelationsTouchingWorkUnit(reader.projectionState, MOVED_OUT).some(
				(relation) => relation.relationKind === "provenance_claimed_across_kanban_instances_from",
			),
		).toBe(false);
	});
});

describe("认领方：来源上已生效的断言随认领导入（M9 ②）", () => {
	it("确认矩阵 M29：默认 S1，策略版本 3", () => {
		const routing = routeRelationAffectingConfirmableChangeThroughConfirmationAuthorityRows({
			matchedConfirmationAuthorityRowIds:
				classifyPeerInstanceClaimImportOfSourceEffectiveAssertionIntoConfirmationMatrixRows(),
			agentSelectedConfirmationStrategy: null,
			strategySelectionRationale: null,
		});
		expect(routing).toMatchObject({
			routingSucceeded: true,
			routingDecision: {
				matchedConfirmationAuthorityRowIds: ["M29"],
				effectiveConfirmationStrategy: "applied_immediately_without_user_review",
				confirmationPolicyVersion: 3,
			},
		});
	});

	it("幂等键与两端认领的先后无关", () => {
		const base = { sourcePersistentKanbanInstanceId: "aaaaaaaaaaaa", sourceRelationId: "asserted-relation-1" };
		expect(
			buildIdempotencyKeyOfPeerInstanceClaimImportOfSourceEffectiveReferenceRelation({
				...base,
				peerTaskClaimIdsOfRelationEndpoints: ["claim-b", "claim-a"],
			}),
		).toBe(
			buildIdempotencyKeyOfPeerInstanceClaimImportOfSourceEffectiveReferenceRelation({
				...base,
				peerTaskClaimIdsOfRelationEndpoints: ["claim-a", "claim-b"],
			}),
		);
	});

	const SUBJECT = card("ws-b", "sub01", 9_000);
	const ANCHOR = card("ws-b", "anc01", 9_100);
	function importedRelation(
		sourceDecisionSources: string[],
		asserter: KanbanBoardCardWorkUnitQualifiedReference | null,
		options: { sourceContributingAgentCountNotClaimedToThisInstance?: number; localDecisionSources?: string[] } = {},
	) {
		return {
			relationId: "asserted-relation-imported",
			relationKind: "reference_fixes_defects_in_produced_outputs_of",
			relationStatementSubjectWorkUnitRef: SUBJECT,
			relationStatementAnchorWorkUnitRef: ANCHOR,
			relationAssertionNaturalKey: "natural-key",
			assertionEffectivenessState: "applied_and_effective",
			assertedRelationStateVersion: 1,
			relationFirstEstablishedAt: 9_500,
			relationLastUpdatedAt: 9_500,
			relationAsserterActorKind: "kanban_runtime_system_component",
			relationAsserterWorkUnitRef: asserter,
			relationAsserterPolicyIdentityKey: "peer_instance_claim_import",
			relationContributingAgentWorkUnitRefs: asserter ? [asserter] : [],
			relationAssertionRationaleOneSentence: "修复来源上的交付物",
			relationAssertionEvidencePointers: [],
			assertedRelationKindSpecificAttributes: {},
			effectiveConfirmableChangeIdForCurrentAssertionState: "change-1",
			effectiveConfirmableChangeDecisionSource:
				"already_effective_on_source_kanban_instance_imported_at_peer_task_claim",
			effectiveConfirmableChangeAppliedAt: 9_500,
			decisionSourcesOfEffectiveAssertion: [
				"already_effective_on_source_kanban_instance_imported_at_peer_task_claim",
				...(options.localDecisionSources ?? []),
			],
			reassertingActorKinds: [],
			revokedAt: null,
			relationAssertionRevocationReason: null,
			revokedByActorKind: null,
			importedFromSourceKanbanInstanceAtPeerTaskClaim: {
				sourcePersistentKanbanInstanceId: "aaaaaaaaaaaa",
				sourceKanbanInstanceDisplayNameAtImport: "ws-a",
				sourceRelationId: "asserted-relation-1",
				sourceAssertedRelationStateVersion: 2,
				sourceRelationFirstEstablishedAt: 100,
				sourceRelationAsserterActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce",
				sourceDecisionSourcesOfEffectiveAssertion: sourceDecisionSources,
				peerTaskClaimIdsOfRelationEndpoints: ["claim-sub", "claim-anc"],
				sourceContributingAgentWorkUnitRefsClaimedToThisInstance: asserter ? [asserter] : [],
				sourceContributingAgentCountNotClaimedToThisInstance:
					options.sourceContributingAgentCountNotClaimedToThisInstance ?? 0,
			},
		} satisfies AssertedInterWorkUnitRelation;
	}

	it("来源上用户直接断言的：本机按已确认呈现，并写明从哪台导入、来源上怎么定的", () => {
		const relation = importedRelation(
			["asserted_directly_by_user_in_web_ui_with_verified_user_decision_nonce"],
			null,
		);
		expect(
			isAssertedRelationPresentedAsAssertedByReaderOrConfirmed({
				relation,
				isReaderWorkUnit: (workUnit) =>
					buildInterWorkUnitRelationWorkUnitKey(workUnit) === buildInterWorkUnitRelationWorkUnitKey(ANCHOR),
			}),
		).toBe(true);
		const rendered = renderAssertedRelationNeighborhoodSummarySections({
			subjectWorkUnitKey: buildInterWorkUnitRelationWorkUnitKey(SUBJECT),
			subjectSelfReference: "This task",
			assertedRelations: [relation],
			labelOf: (workUnit) => (workUnit.workUnitType === "kanban_board_card" ? `task ${workUnit.taskId}` : "?"),
		});
		expect(rendered.renderedLines.join("\n")).toContain(
			"imported from Kanban instance ws-a when the tasks were claimed (there: asserted by the user)",
		);
	});

	it("来源上 agent 单方面断言、断言方也认领到了本机：读者是断言方时按本方断言，另一端看到的是单方面声明", () => {
		const relation = importedRelation(["strategy_requires_no_user_review"], SUBJECT);
		const renderFor = (reader: KanbanBoardCardWorkUnitQualifiedReference) =>
			renderAssertedRelationNeighborhoodSummarySections({
				subjectWorkUnitKey: buildInterWorkUnitRelationWorkUnitKey(reader),
				subjectSelfReference: "This task",
				assertedRelations: [relation],
				labelOf: (workUnit) => (workUnit.workUnitType === "kanban_board_card" ? `task ${workUnit.taskId}` : "?"),
			}).renderedLines.join("\n");
		expect(renderFor(SUBJECT)).toContain("## References (asserted)");
		const fromAnchor = renderFor(ANCHOR);
		expect(fromAnchor).toContain("## Declared unilaterally by another work unit");
		expect(fromAnchor).toContain(
			"declared by task sub01 (imported from Kanban instance ws-a when the tasks were claimed)",
		);
	});

	it("来源上的断言方没有认领到本机：单方面声明写明来自来源实例", () => {
		const rendered = renderAssertedRelationNeighborhoodSummarySections({
			subjectWorkUnitKey: buildInterWorkUnitRelationWorkUnitKey(ANCHOR),
			subjectSelfReference: "This task",
			assertedRelations: [importedRelation(["strategy_requires_no_user_review"], null)],
			labelOf: (workUnit) => (workUnit.workUnitType === "kanban_board_card" ? `task ${workUnit.taskId}` : "?"),
		});
		expect(rendered.renderedLines.join("\n")).toContain(
			"declared by a work unit on Kanban instance ws-a (imported when the tasks were claimed)",
		);
	});

	it("来源上还有映射不到本机的贡献方：连断言方自己读也按单方面声明呈现，并写明来源上还有几个贡献方", () => {
		const relation = importedRelation(["strategy_requires_no_user_review"], SUBJECT, {
			sourceContributingAgentCountNotClaimedToThisInstance: 1,
		});
		expect(
			isAssertedRelationPresentedAsAssertedByReaderOrConfirmed({
				relation,
				isReaderWorkUnit: (workUnit) =>
					buildInterWorkUnitRelationWorkUnitKey(workUnit) === buildInterWorkUnitRelationWorkUnitKey(SUBJECT),
			}),
		).toBe(false);
		const rendered = renderAssertedRelationNeighborhoodSummarySections({
			subjectWorkUnitKey: buildInterWorkUnitRelationWorkUnitKey(SUBJECT),
			subjectSelfReference: "This task",
			assertedRelations: [relation],
			labelOf: (workUnit) => (workUnit.workUnitType === "kanban_board_card" ? `task ${workUnit.taskId}` : "?"),
		}).renderedLines.join("\n");
		expect(rendered).toContain("## Declared unilaterally by another work unit");
		expect(rendered).toContain(
			"declared by a work unit on Kanban instance ws-a (imported from Kanban instance ws-a when the tasks were claimed) (merged into an assertion this side also made)",
		);
	});

	it("本机事后的用户确认单独写，不算到来源实例头上", () => {
		const rendered = renderAssertedRelationNeighborhoodSummarySections({
			subjectWorkUnitKey: buildInterWorkUnitRelationWorkUnitKey(SUBJECT),
			subjectSelfReference: "This task",
			assertedRelations: [
				importedRelation(["strategy_requires_no_user_review"], SUBJECT, {
					localDecisionSources: ["user_decided_in_web_ui_with_verified_user_decision_nonce"],
				}),
			],
			labelOf: (workUnit) => (workUnit.workUnitType === "kanban_board_card" ? `task ${workUnit.taskId}` : "?"),
		}).renderedLines.join("\n");
		expect(rendered).toContain(
			"imported from Kanban instance ws-a when the tasks were claimed (there: agent assertion, not reviewed by the user; here: confirmed by the user)",
		);
	});
});
