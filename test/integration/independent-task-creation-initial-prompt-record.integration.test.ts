import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runtimeTaskSessionSummarySchema } from "../../src/core/api-contract";
import {
	independentTaskCreationDraftEditSchema,
	independentTaskCreationDraftSchema,
} from "../../src/core/independent-task-creation-contract";
import { createIndependentTaskCreationService } from "../../src/independent-task-creation/independent-task-creation-service";
import { writeIndependentTaskCreationDraft } from "../../src/independent-task-creation/persisted-creation-draft";
import {
	activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture,
	readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
} from "../../src/inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import { registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture } from "../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadWorkspaceBoardById, loadWorkspaceContext, saveWorkspaceState } from "../../src/state/workspace-state";
import { createWorkUnitRelationReadApi } from "../../src/trpc/work-unit-relation-read-api";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";

it("独立任务保存手改正文和原文证据，重试复用同一次建卡", async () => {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv(
		"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
		join(fixture.fixtureRootDirectoryPath, "isolated-ledger"),
	);
	const repository = fixture.createNonBareRepository({
		repositoryDirectoryName: "initial-prompt",
		initialBranchName: "main",
	});
	writeFileSync(join(repository.repositoryPath, "fixture"), "initial-prompt");
	repository.commitAllRepositoryFilesAtDate({ message: "fixture", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });
	const { workspaceId, repoPath } = await loadWorkspaceContext(repository.repositoryPath);
	const scope = { workspaceId, workspacePath: repoPath };
	const sourceTaskId = "source";
	const sourceTaskConversationSessionId = "source-side";
	const sourceCard = {
		id: sourceTaskId,
		title: "source",
		prompt: "source",
		baseRef: "main",
		startInPlanMode: false,
		createdAt: 1,
		updatedAt: 1,
	};
	const sourceSummary = runtimeTaskSessionSummarySchema.parse({
		taskId: sourceTaskConversationSessionId,
		agentId: "codex",
		workspacePath: repoPath,
		pid: null,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		taskConversationSessionMetadata: {
			workspaceTaskId: sourceTaskId,
			taskConversationSessionRole: "task_collaborator",
			taskConversationSessionContextSource: "started_from_scratch",
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
		},
	});
	await saveWorkspaceState(repoPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
		board: { columns: [{ id: "backlog", title: "Backlog", cards: [sourceCard] }] },
		sessions: { [sourceTaskConversationSessionId]: sourceSummary },
	});
	const capture = activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture();
	try {
		await capture.eagerBoardStateBaselineEstablishmentForEveryIndexedWorkspaceCompletion;
		const requestId = randomUUID();
		const draft = independentTaskCreationDraftSchema.parse({
			requestId,
			sourceTaskId,
			sourceTaskConversationSessionId,
			revision: 0,
			status: "ready",
			userTaskDescription: "模型生成的占位",
			suggestedTaskDescription: "模型生成的占位",
			title: "[TEST]来源记录",
			initialPrompt: "旧建议",
			titleWasEditedByUser: false,
			initialPromptWasEditedByUser: false,
			contextInheritance: "fresh_conversation",
			worktreeSource: "local_main_after_source_task_landed",
			generatedFromDescription: "模型生成的占位",
			contextCapturedAt: 1,
			contextWarnings: [],
			forkUnavailableReason: null,
			sourceGitStatus: "",
			sourceCommitsNotInLocalMain: 0,
			errorMessage: null,
			createdTaskId: null,
		});
		await writeIndependentTaskCreationDraft(workspaceId, {
			draft,
			sourceSummary,
			sourceTaskIncarnationCreatedAtEpochMs: 1,
			contextBeforeSideSession: "",
			contextAfterSideSession: "",
			nativeConversationSeed: null,
			reservedTaskId: null,
			generationAttemptId: null,
		});
		const evidence = {
			decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" as const },
			webUiPageLoadRequestOriginNonceVerificationStatus: "verified" as const,
		};
		const input = independentTaskCreationDraftEditSchema.parse({
			...draft,
			expectedRevision: draft.revision,
			userTaskDescriptionWasEditedByUser: true,
			userTaskDescription: "原始说明\n  下一句",
			initialPrompt: "## 目标\n\n手改任务正文。",
			initialPromptWasEditedByUser: true,
		});
		const service = createIndependentTaskCreationService();
		await service.saveDraft(scope, input, evidence);
		const execution = { taskCardActionApi: {} } as Parameters<typeof service.create>[2];
		const created = await service.create(scope, { requestId }, execution, evidence);
		const repeated = await service.create(scope, { requestId }, execution, evidence);
		expect(repeated.createdTaskId).toBe(created.createdTaskId);
		const card = (await loadWorkspaceBoardById(workspaceId)).columns
			.flatMap(({ cards }) => cards)
			.find(({ id }) => id === created.createdTaskId);
		expect(card?.prompt).toBe(input.initialPrompt);
		expect(card?.independentTaskCreationProvenance).toMatchObject({
			worktreeSource: "local_main_after_source_task_landed",
			contextArtifactDirectory: expect.any(String),
		});
		if (!created.createdTaskId) throw new Error("No task was created");
		const readApi = createWorkUnitRelationReadApi({
			readRecordedInterWorkUnitRelationProjection:
				readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
			getWorkspacePathById: () => repoPath,
			readLatestNotificationSummaryTextOfTaskCard: async () => null,
		});
		await expect(
			readApi.getTaskCreationOrigin(scope, { taskId: created.createdTaskId, includeSourceRequest: true }),
		).resolves.toMatchObject({
			taskCreationOrigin: { resolvedStartupSettings: { startInPlanMode: { source: "workspace_config_default" } } },
			sourceRequest: { kind: "independent_task_form_input", text: input.userTaskDescription },
		});
	} finally {
		await capture.deactivate();
		registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture(null);
		vi.unstubAllEnvs();
	}
});
