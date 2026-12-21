import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { RuntimeBoardCard, RuntimeBoardData } from "../../src/core/api-contract";
import {
	activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture,
	readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
	runInterWorkUnitRelationLedgerClientOperationOfActiveKanbanRuntimeLiveCapture,
} from "../../src/inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import { registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture } from "../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadWorkspaceContext, mutateWorkspaceState } from "../../src/state/workspace-state";
import { readLocalTopics } from "../../src/task-topics/material";
import { command, startTopicUpdates, topicView } from "../../src/task-topics/runtime";
import { createWorkUnitRelationAssertionWriteApi } from "../../src/trpc/work-unit-relation-assertion-write-api";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";

it("真实账本、历史任务、话题纠正与本地重读保持一致", async () => {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const home = fixture.isolatedHomeDirectoryPath;
	vi.stubEnv("HOME", home);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "ledger"));
	const projectPath = join(fixture.ownedIntegrationProjectsDirectoryPath, "topic-board");
	mkdirSync(projectPath, { recursive: true });
	fixture.createNonBareRepositoryAtOwnedPath({ repositoryPath: projectPath, initialBranchName: "main" });
	const card = (id: string, title: string): RuntimeBoardCard => ({
		id,
		title,
		taskDescription: "短".repeat(180),
		prompt: "私密正文",
		createdAt: Date.now(),
		updatedAt: Date.now(),
		baseRef: "main",
		startInPlanMode: true,
	});
	const board: RuntimeBoardData = {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [card("abc01", "测试列车红灯归因")] },
			{ id: "in_progress", title: "In Progress", cards: [card("abc02", "测试列车重试")] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [card("abc03", "设备掉线")] },
		],
	};
	await mutateWorkspaceState(projectPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, () => ({
		board,
		sessions: {},
		value: null,
	}));
	const { workspaceId } = await loadWorkspaceContext(projectPath, { autoCreateIfMissing: false });
	const capture = activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture();
	const close = startTopicUpdates();
	try {
		await capture.eagerBoardStateBaselineEstablishmentForEveryIndexedWorkspaceCompletion;
		const write = createWorkUnitRelationAssertionWriteApi({
			readRecordedInterWorkUnitRelationProjection:
				readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
			runInterWorkUnitRelationLedgerClientOperation:
				runInterWorkUnitRelationLedgerClientOperationOfActiveKanbanRuntimeLiveCapture,
			getWorkspacePathById: (id) => (id === workspaceId ? projectPath : null),
		});
		const selector = (bareTaskId: string) => ({
			workUnitSelectorKind: "kanban_board_card_by_bare_task_id" as const,
			bareTaskId,
			workspaceId,
		});
		await write.assertReferenceRelationDirectlyAsWebUiUser(
			{
				subjectWorkUnit: selector("abc01"),
				counterpartWorkUnit: selector("abc02"),
				relationKind: "reference_is_generally_related_with",
				relationAssertionRationaleOneSentence: "共同验证",
				relationAssertionEvidencePointers: ["test/sample.ts:1"],
				assertedRelationKindSpecificAttributes: {},
				webUiUserDecisionClientCharacteristics: {
					triggeringDomEventIsTrusted: true,
					navigatorWebdriver: false,
					navigatorUserAgent: "isolated-test",
				},
			},
			{
				decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
				webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
			},
		);
		const source = await readLocalTopics("aaaaaaaaaaaa");
		expect(source.cards.map((c) => c.taskId).sort()).toEqual(["abc01", "abc02", "abc03"]);
		expect(source.cards[0]?.summary).toHaveLength(120);
		expect(JSON.stringify(source)).not.toContain("私密正文");
		expect(source.edges.some((e) => e.symmetric && e.kind === "reference_is_generally_related_with")).toBe(true);
		await vi.waitFor(async () => expect((await topicView()).busy).toBe(false), { timeout: 10000 });
		const snapshot = await topicView();
		expect(snapshot.warning).toBeNull();
		expect(snapshot.enabled).toBe(false);
		expect(snapshot.members).toHaveLength(3);
		const member = snapshot.members.find((m) => m.taskId === "abc01");
		if (!member) throw new Error("未收录任务");
		const correction = {
			kind: "correct" as const,
			correction: {
				revision: snapshot.revision,
				requestId: randomUUID(),
				change: { kind: "create" as const, key: member.key, name: "重试策略" },
			},
		};
		await command(correction);
		await command(correction);
		expect((await topicView()).revision).toBe(snapshot.revision + 1);
		await command({ kind: "configure", settings: { host: null, participants: [] } });
		await vi.waitFor(async () => expect((await topicView()).busy).toBe(false), { timeout: 10000 });
		const updated = await topicView();
		expect(updated.members.find((m) => m.key === member.key)?.source).toBe("manual");
		expect(updated.topics.some((t) => t.name === "重试策略")).toBe(true);
	} finally {
		await close();
		await capture.deactivate();
		registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture(null);
		vi.unstubAllEnvs();
	}
}, 30000);
