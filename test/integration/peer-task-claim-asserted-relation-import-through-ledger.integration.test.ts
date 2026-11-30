import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeBoardCard, RuntimeBoardData } from "../../src/core/api-contract";
import type { AssertedRelationImportedFromSourceKanbanInstanceAtPeerTaskClaim } from "../../src/core/inter-work-unit-asserted-relation-kind-registry-contract";
import { CONFIRMATION_STRATEGY_NOT_YET_AVAILABLE_IN_THIS_RUNTIME_ERROR_CODE } from "../../src/core/inter-work-unit-relation-assertion-lifecycle-event-contract";
import type { KanbanBoardCardWorkUnitQualifiedReference } from "../../src/core/inter-work-unit-relation-ledger-event-contract";
import type { WebUiUserDecisionClientCharacteristics } from "../../src/core/work-unit-relation-assertion-write-api-contract";
import { findAssertedInterWorkUnitRelationByRelationId } from "../../src/inter-work-unit-relation-ledger/asserted-inter-work-unit-relation-projection-from-ledger-events";
import type { KanbanRequestOriginActorEvidence } from "../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import {
	activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture,
	readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
	runInterWorkUnitRelationLedgerClientOperationOfActiveKanbanRuntimeLiveCapture,
} from "../../src/inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import { registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture } from "../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadWorkspaceContext, saveWorkspaceState } from "../../src/state/workspace-state";
import { createWorkUnitRelationAssertionWriteApi } from "../../src/trpc/work-unit-relation-assertion-write-api";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";

// ad16b M9 ②：来源上已生效的断言随认领导入，经真实账本 worker 走写入方路径 peer_instance_claim_import（确认矩阵 M29）。
// HOME 与关系账本存储根都指向隔离目录：账本只追加、删不掉，绝不写进真实账本。

const EVENTUALLY_HAPPENS_WAIT_TIMEOUT_MS = 15_000;
const INTEGRATION_TEST_TIMEOUT_MS = 90_000;

function createCard(taskId: string, prompt: string, createdAt: number): RuntimeBoardCard {
	return {
		id: taskId,
		title: prompt,
		prompt,
		startInPlanMode: false,
		baseRef: "main",
		createdAt,
		updatedAt: createdAt,
	};
}

function boardWithBacklogCards(backlogCards: RuntimeBoardCard[]): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: backlogCards },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
}

function kanbanCliEvidenceOfCardSession(input: {
	workspaceId: string;
	taskId: string;
}): KanbanRequestOriginActorEvidence {
	return {
		decodedCliActorClaimsRequestHeader: {
			cliActorClaimsRequestHeaderStatus: "present",
			claims: {
				claimedEnvironmentVariableValuesByName: {
					KANBAN_TASK_ID: input.taskId,
					KANBAN_HOOK_WORKSPACE_ID: input.workspaceId,
					KANBAN_TASK_CONVERSATION_SESSION_ID: input.taskId,
					CLAUDE_CODE_SESSION_ID: `session-of-${input.taskId}`,
				},
				invokingKanbanCliCodeVersion: "test",
				invokingProcessWorkingDirectory: null,
			},
		},
	};
}

const WEB_UI_USER_EVIDENCE: KanbanRequestOriginActorEvidence = {
	decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
	webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
};

const TRUSTED_USER_GESTURE: WebUiUserDecisionClientCharacteristics = {
	triggeringDomEventIsTrusted: true,
	navigatorWebdriver: false,
	navigatorUserAgent: "integration-test-browser",
};

afterEach(() => {
	registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture(null);
	vi.unstubAllEnvs();
});

describe("跨实例认领：来源上已生效的断言经账本导入", () => {
	it(
		"导入一次、本机已有时不重写、撤销后不复活；来源上含用户同意的，本机 agent 撤销照样要过用户；本机不成立的报导不了",
		async () => {
			const gitFixture = createIsolatedGitTestWorkspaceFixture();
			vi.stubEnv("HOME", gitFixture.isolatedHomeDirectoryPath);
			vi.stubEnv(
				"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
				join(gitFixture.isolatedHomeDirectoryPath, "isolated-inter-work-unit-relation-ledger"),
			);
			const repositoryPath = join(gitFixture.ownedIntegrationProjectsDirectoryPath, "project-claim-relation-import");
			mkdirSync(repositoryPath, { recursive: true });
			gitFixture.createNonBareRepositoryAtOwnedPath({ repositoryPath, initialBranchName: "main" });
			await saveWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: boardWithBacklogCards([
					createCard("cls01", "认领来的修复任务", 1_000),
					createCard("cla02", "认领来的交付任务", 2_000),
				]),
				sessions: {},
			});
			const { workspaceId, repoPath } = await loadWorkspaceContext(repositoryPath, { autoCreateIfMissing: false });
			const subject: KanbanBoardCardWorkUnitQualifiedReference = {
				workUnitType: "kanban_board_card",
				workspaceId,
				taskId: "cls01",
				taskIncarnationCreatedAtEpochMs: 1_000,
			};
			const anchor: KanbanBoardCardWorkUnitQualifiedReference = {
				...subject,
				taskId: "cla02",
				taskIncarnationCreatedAtEpochMs: 2_000,
			};
			const importedFrom = (
				sourceRelationId: string,
				sourceDecisionSourcesOfEffectiveAssertion: string[],
			): AssertedRelationImportedFromSourceKanbanInstanceAtPeerTaskClaim => ({
				sourcePersistentKanbanInstanceId: "aaaaaaaaaaaa",
				sourceKanbanInstanceDisplayNameAtImport: "ws-a",
				sourceRelationId,
				sourceAssertedRelationStateVersion: 2,
				sourceRelationFirstEstablishedAt: 100,
				sourceRelationAsserterActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce",
				sourceDecisionSourcesOfEffectiveAssertion,
				peerTaskClaimIdsOfRelationEndpoints: ["claim-subject", "claim-anchor"],
				sourceContributingAgentWorkUnitRefsClaimedToThisInstance: [subject],
				sourceContributingAgentCountNotClaimedToThisInstance: 0,
			});

			const capture = activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture();
			try {
				await capture.eagerBoardStateBaselineEstablishmentForEveryIndexedWorkspaceCompletion;
				const api = createWorkUnitRelationAssertionWriteApi({
					readRecordedInterWorkUnitRelationProjection:
						readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
					runInterWorkUnitRelationLedgerClientOperation:
						runInterWorkUnitRelationLedgerClientOperationOfActiveKanbanRuntimeLiveCapture,
					getWorkspacePathById: (id) => (id === workspaceId ? repoPath : null),
				});
				const importFixes = (sourceRelationId: string, sourceDecisionSources: string[]) =>
					api.importSourceEffectiveReferenceRelationAtPeerTaskClaim({
						subject,
						anchor,
						relationKind: "reference_fixes_defects_in_produced_outputs_of",
						relationAssertionRationaleOneSentence: "",
						relationAssertionEvidencePointers: ["commit:abc"],
						assertedRelationKindSpecificAttributes: {},
						importedFromSourceKanbanInstanceAtPeerTaskClaim: importedFrom(
							sourceRelationId,
							sourceDecisionSources,
						),
						// 来源上的断言方是主语那张卡，它也认领到了本机。
						sourceAsserterWorkUnitClaimedToThisInstance: subject,
					});

				// 来源上 agent 断言、经用户确认的关系：理由为空也照导（来源上已经按那边的规则校验过）。
				const imported = await vi.waitFor(
					async () => {
						const outcome = await importFixes("source-relation-1", [
							"user_decided_in_web_ui_with_verified_user_decision_nonce",
						]);
						if (outcome.importOutcome !== "imported") throw new Error(JSON.stringify(outcome));
						return outcome;
					},
					{ timeout: EVENTUALLY_HAPPENS_WAIT_TIMEOUT_MS },
				);
				const relation = await readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture(
					async (reader) =>
						findAssertedInterWorkUnitRelationByRelationId(
							reader.projectionState.assertedInterWorkUnitRelationProjectionState,
							imported.relationId,
						),
				);
				expect(relation).toMatchObject({
					relationStatementSubjectWorkUnitRef: subject,
					relationStatementAnchorWorkUnitRef: anchor,
					relationAsserterActorKind: "kanban_runtime_system_component",
					relationAsserterWorkUnitRef: subject,
					relationAsserterPolicyIdentityKey: "peer_instance_claim_import",
					decisionSourcesOfEffectiveAssertion: [
						"already_effective_on_source_kanban_instance_imported_at_peer_task_claim",
					],
					importedFromSourceKanbanInstanceAtPeerTaskClaim: importedFrom("source-relation-1", [
						"user_decided_in_web_ui_with_verified_user_decision_nonce",
					]),
				});

				// 同一条再导一次（另一端的认领激活也会触发）：本机已有，不重写。
				expect(
					await importFixes("source-relation-1", ["user_decided_in_web_ui_with_verified_user_decision_nonce"]),
				).toEqual({ importOutcome: "already_effective_on_this_instance", relationId: imported.relationId });

				// 来源上含用户显式同意：即使是原断言方那张卡，本机的 agent 也不能不经用户就撤销（只剩 S6）。
				await expect(
					api.revokeEffectiveRelationAssertionAsActingWorkUnit(
						{
							relationId: imported.relationId,
							relationAssertionRevocationReason: "relation_ended_naturally",
							dryRunWithoutWritingIntoLedger: false,
						},
						kanbanCliEvidenceOfCardSession({ workspaceId, taskId: "cls01" }),
					),
				).rejects.toThrow(CONFIRMATION_STRATEGY_NOT_YET_AVAILABLE_IN_THIS_RUNTIME_ERROR_CODE);
				// 对照：来源上没有用户同意的导入关系，原断言方那张卡可以直接撤销；以「有误」撤销时墓碑抑制的是它自己，
				// 它随后无新证据的重断言被挡住。
				const importedWithoutConsent = await api.importSourceEffectiveReferenceRelationAtPeerTaskClaim({
					subject,
					anchor,
					relationKind: "reference_reuses_produced_outputs_of",
					relationAssertionRationaleOneSentence: "复用对方的产物",
					relationAssertionEvidencePointers: [],
					assertedRelationKindSpecificAttributes: {},
					importedFromSourceKanbanInstanceAtPeerTaskClaim: importedFrom("source-relation-3", [
						"strategy_requires_no_user_review",
					]),
					sourceAsserterWorkUnitClaimedToThisInstance: subject,
				});
				if (importedWithoutConsent.importOutcome !== "imported")
					throw new Error(JSON.stringify(importedWithoutConsent));
				expect(
					(
						await api.revokeEffectiveRelationAssertionAsActingWorkUnit(
							{
								relationId: importedWithoutConsent.relationId,
								relationAssertionRevocationReason: "relation_was_incorrect",
								dryRunWithoutWritingIntoLedger: false,
							},
							kanbanCliEvidenceOfCardSession({ workspaceId, taskId: "cls01" }),
						)
					).relationAssertionWriteOutcome,
				).toBe("effective_relation_assertion_revoked");
				await expect(
					api.assertReferenceRelationAsActingWorkUnit(
						{
							relationKind: "reference_reuses_produced_outputs_of",
							counterpartWorkUnit: {
								workUnitSelectorKind: "kanban_board_card_by_bare_task_id",
								bareTaskId: "cla02",
							},
							relationAssertionRationaleOneSentence: "复用对方的产物",
							relationAssertionEvidencePointers: [],
							assertedRelationKindSpecificAttributes: { reusedOutputSummary: "对方的产物" },
							dryRunWithoutWritingIntoLedger: false,
						},
						kanbanCliEvidenceOfCardSession({ workspaceId, taskId: "cls01" }),
					),
				).rejects.toMatchObject({
					code: "PRECONDITION_FAILED",
					message: expect.stringContaining("relation_assertion_suppressed_by_user_rejection_tombstone"),
				});

				// 本机用户撤销之后，再次扫描不会让它复活（幂等键已记过）。
				await api.revokeEffectiveRelationAssertionDirectlyAsWebUiUser(
					{
						relationId: imported.relationId,
						relationAssertionRevocationReason: "relation_ended_naturally",
						webUiUserDecisionClientCharacteristics: TRUSTED_USER_GESTURE,
					},
					WEB_UI_USER_EVIDENCE,
				);
				expect(
					await importFixes("source-relation-1", ["user_decided_in_web_ui_with_verified_user_decision_nonce"]),
				).toEqual({ importOutcome: "already_imported" });

				// 跨 project 对应的两端落在本机同一项目：本机不成立，报导不了（不抛、不重试）。
				expect(
					await api.importSourceEffectiveReferenceRelationAtPeerTaskClaim({
						subject,
						anchor,
						relationKind: "reference_is_cross_repository_counterpart_with",
						relationAssertionRationaleOneSentence: "两个仓库的对应改动",
						relationAssertionEvidencePointers: [],
						assertedRelationKindSpecificAttributes: {},
						importedFromSourceKanbanInstanceAtPeerTaskClaim: importedFrom("source-relation-2", [
							"strategy_requires_no_user_review",
						]),
						sourceAsserterWorkUnitClaimedToThisInstance: subject,
					}),
				).toMatchObject({ importOutcome: "not_importable" });
			} finally {
				await capture.deactivate();
			}
		},
		INTEGRATION_TEST_TIMEOUT_MS,
	);
});
