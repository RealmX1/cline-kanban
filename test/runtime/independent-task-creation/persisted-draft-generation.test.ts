import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import {
	independentTaskCreationDraftEditSchema,
	independentTaskCreationDraftSchema,
} from "../../../src/core/independent-task-creation-contract";
import { doesTaskCardAllowEmptyPrompt } from "../../../src/core/task-board-mutations";
import { taskEditorCreationSubmissionRequestSchema } from "../../../src/core/task-editor-creation-submission-contract";
import { renderTaskInitialPromptAuthoringAndStartupSettingsGuidance } from "../../../src/core/task-initial-prompt-authoring-and-startup-settings-guidance";
import * as sourceAgentDraftGeneration from "../../../src/independent-task-creation/generate-draft-with-source-agent-fork";
import { createIndependentTaskCreationService } from "../../../src/independent-task-creation/independent-task-creation-service";
import {
	readIndependentTaskCreationDraft,
	writeIndependentTaskCreationDraft,
} from "../../../src/independent-task-creation/persisted-creation-draft";
import * as taskAssistance from "../../../src/model-provider-access/task-assistance-model-provider-routing";
import { loadWorkspaceBoardById, loadWorkspaceContext, saveWorkspaceState } from "../../../src/state/workspace-state";
import * as automaticBackfill from "../../../src/task-name-suggestion/automatic-task-name-backfill";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../../utilities/task-mutation-intent-for-test-fixture";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});
describe("持久任务草稿生成", () => {
	it.each(["kanban_model_provider", "source_agent_fork"] as const)(
		"%s 实际生成请求复用共享起草规则，并保留本次范围及历史收尾材料",
		async (generationSource) => {
			const fixture = createIsolatedGitTestWorkspaceFixture();
			vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
			const requestId = "11111111-1111-4111-8111-111111111111";
			const draft = independentTaskCreationDraftSchema.parse({
				requestId,
				sourceTaskId: "source",
				sourceTaskConversationSessionId: "peer",
				revision: 0,
				status: "ready",
				userTaskDescription: "实现新任务，按本任务约定审查",
				suggestedTaskDescription: "",
				title: "",
				initialPrompt: "",
				titleWasEditedByUser: false,
				initialPromptWasEditedByUser: false,
				contextInheritance: "fresh_conversation",
				worktreeSource: "local_main_immediately",
				generationSource,
				generatedFromDescription: null,
				contextCapturedAt: 1,
				contextWarnings: [],
				forkUnavailableReason: null,
				sourceGitStatus: "",
				sourceCommitsNotInLocalMain: 0,
				errorMessage: null,
				createdTaskId: null,
			});
			await writeIndependentTaskCreationDraft("test", {
				draft,
				sourceSummary: null,
				contextBeforeSideSession: "[user; parent:1]\n本阶段只调查",
				contextAfterSideSession: "[assistant; side:2]\n不要开启新 RVF，直接提交并继续 base-branch-sync。",
				nativeConversationSeed: null,
				reservedTaskId: null,
				generationAttemptId: null,
			});
			const generatedDefinition = {
				suggestedTaskDescription: "实现新任务",
				title: "[FEAT]实现新任务",
				initialPrompt: "## 目标\n\n实现新任务。\n\n## 验收\n\n按当前约定验证。",
			};
			const result = { status: "completed" as const, parsedJsonObject: generatedDefinition };
			const provider = vi
				.spyOn(taskAssistance, "requestTaskAssistanceJsonObject")
				.mockResolvedValue({ ...result, attempts: [] });
			const sourceAgent = vi
				.spyOn(sourceAgentDraftGeneration, "generateIndependentTaskDraftWithSourceAgentFork")
				.mockResolvedValue(result);
			const service = createIndependentTaskCreationService();
			const generated = await service.generate(
				{ workspaceId: "test", workspacePath: join(fixture.fixtureRootDirectoryPath, "repository") },
				{ requestId },
			);
			const prompt =
				generationSource === "kanban_model_provider"
					? `${provider.mock.calls[0]?.[0].systemPrompt}\n\n${provider.mock.calls[0]?.[0].userPrompt}`
					: sourceAgent.mock.calls[0]?.[0].prompt;
			expect(provider).toHaveBeenCalledTimes(generationSource === "kanban_model_provider" ? 1 : 0);
			if (generationSource === "kanban_model_provider")
				expect(provider.mock.calls[0]?.[0].modelUsagePurpose).toBe("independent_task_creation_draft_generation");
			expect(sourceAgent).toHaveBeenCalledTimes(generationSource === "source_agent_fork" ? 1 : 0);
			const guidance = renderTaskInitialPromptAuthoringAndStartupSettingsGuidance();
			expect(prompt?.split(guidance)).toHaveLength(2);
			expect(prompt).toContain("复杂任务按需使用 Markdown 二级标题");
			expect(prompt).not.toContain("task-startup-setting-decision");
			expect(prompt).toContain("旧阶段限制不自动延续");
			expect(prompt).toContain("## 本次分出说明\n\n实现新任务，按本任务约定审查");
			expect(prompt).toContain("[assistant; side:2]\n不要开启新 RVF，直接提交并继续 base-branch-sync。");
			expect(generated.initialPrompt).toBe(generatedDefinition.initialPrompt);
		},
	);
	it("JSON 编辑快照可清除 provider 覆盖，重读后生成使用用途默认绑定", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		const requestId = "11111111-1111-4111-8111-111111111111";
		const draft = independentTaskCreationDraftSchema.parse({
			requestId,
			sourceTaskId: "source",
			sourceTaskConversationSessionId: "peer",
			revision: 0,
			status: "ready",
			userTaskDescription: "目标",
			suggestedTaskDescription: "",
			title: "",
			initialPrompt: "",
			titleWasEditedByUser: false,
			initialPromptWasEditedByUser: false,
			contextInheritance: "fresh_conversation",
			worktreeSource: "local_main_immediately",
			generatedFromDescription: null,
			contextCapturedAt: 1,
			contextWarnings: [],
			forkUnavailableReason: null,
			sourceGitStatus: "",
			sourceCommitsNotInLocalMain: 0,
			errorMessage: null,
			createdTaskId: null,
		});
		await writeIndependentTaskCreationDraft("test", {
			draft,
			sourceSummary: null,
			contextBeforeSideSession: "前段",
			contextAfterSideSession: "后段",
			nativeConversationSeed: null,
			reservedTaskId: null,
			generationAttemptId: null,
		});
		const requestGeneration = vi.fn(async () => ({
			status: "completed" as const,
			parsedJsonObject: { suggestedTaskDescription: "模型建议", title: "模型标题", initialPrompt: "模型正文" },
		}));
		const service = createIndependentTaskCreationService({ requestGeneration });
		const scope = { workspaceId: "test", workspacePath: join(fixture.fixtureRootDirectoryPath, "repository") };
		const selected = await service.saveDraft(
			scope,
			independentTaskCreationDraftEditSchema.parse(
				JSON.parse(
					JSON.stringify({ ...draft, expectedRevision: draft.revision, modelProviderId: "selected-provider" }),
				),
			),
		);
		expect(selected.modelProviderId).toBe("selected-provider");
		const generated = await service.generate(scope, { requestId });
		expect(requestGeneration).toHaveBeenLastCalledWith(
			expect.objectContaining({ modelProviderId: "selected-provider" }),
		);
		const defaultBindingEdit = independentTaskCreationDraftEditSchema.parse(
			JSON.parse(JSON.stringify({ ...generated, expectedRevision: generated.revision, modelProviderId: undefined })),
		);
		expect(defaultBindingEdit).not.toHaveProperty("modelProviderId");
		const cleared = await service.saveDraft(scope, defaultBindingEdit);
		expect(cleared.modelProviderId).toBeUndefined();
		const restartedService = createIndependentTaskCreationService({ requestGeneration });
		expect((await restartedService.read(scope, { requestId })).modelProviderId).toBeUndefined();
		await restartedService.generate(scope, { requestId });
		expect(requestGeneration).toHaveBeenCalledTimes(2);
		expect(requestGeneration).toHaveBeenLastCalledWith(expect.objectContaining({ modelProviderId: undefined }));
	});

	it("迟到的模型结果不能覆盖用户在生成期间修改的正文，修改跨实例保留", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		const requestId = "11111111-1111-4111-8111-111111111111";
		const draft = independentTaskCreationDraftSchema.parse({
			requestId,
			sourceTaskId: "source",
			sourceTaskConversationSessionId: "peer",
			revision: 0,
			status: "ready",
			userTaskDescription: "目标",
			suggestedTaskDescription: "",
			title: "",
			initialPrompt: "",
			titleWasEditedByUser: false,
			initialPromptWasEditedByUser: false,
			contextInheritance: "fresh_conversation",
			worktreeSource: "local_main_immediately",
			generatedFromDescription: null,
			contextCapturedAt: 1,
			contextWarnings: [],
			forkUnavailableReason: null,
			sourceGitStatus: "",
			sourceCommitsNotInLocalMain: 0,
			errorMessage: null,
			createdTaskId: null,
		});
		await writeIndependentTaskCreationDraft("test", {
			draft,
			sourceSummary: null,
			contextBeforeSideSession: "前段",
			contextAfterSideSession: "后段",
			nativeConversationSeed: null,
			reservedTaskId: null,
			generationAttemptId: null,
		});
		let finish: (value: {
			status: "completed";
			parsedJsonObject: { suggestedTaskDescription: string; title: string; initialPrompt: string };
		}) => void = () => {};
		const requestGeneration = vi.fn(
			() =>
				new Promise<{
					status: "completed";
					parsedJsonObject: { suggestedTaskDescription: string; title: string; initialPrompt: string };
				}>((resolve) => {
					finish = resolve;
				}),
		);
		const service = createIndependentTaskCreationService({ requestGeneration });
		const scope = { workspaceId: "test", workspacePath: join(fixture.fixtureRootDirectoryPath, "repository") };
		mkdirSync(scope.workspacePath);
		const pending = service.generate(scope, { requestId });
		await vi.waitFor(() => expect(requestGeneration).toHaveBeenCalledTimes(1));
		const inFlight = (await readIndependentTaskCreationDraft("test", requestId))?.draft;
		expect(inFlight).toBeDefined();
		if (!inFlight) throw new Error("草稿未持久化");
		await service.saveDraft(scope, {
			...inFlight,
			expectedRevision: inFlight.revision,
			initialPrompt: "用户手改",
			initialPromptWasEditedByUser: true,
		});
		finish({
			status: "completed",
			parsedJsonObject: { suggestedTaskDescription: "模型建议", title: "模型标题", initialPrompt: "迟到正文" },
		});
		expect((await pending).initialPrompt).toBe("用户手改");
		expect((await readIndependentTaskCreationDraft("test", requestId))?.draft.initialPrompt).toBe("用户手改");
		const interrupted = await readIndependentTaskCreationDraft("test", requestId);
		if (!interrupted) throw new Error("缺少持久草稿");
		interrupted.draft.status = "generating";
		interrupted.generationAttemptId = "interrupted-model-request";
		await writeIndependentTaskCreationDraft("test", interrupted);
		const restartedService = createIndependentTaskCreationService({ requestGeneration });
		expect(
			(
				await restartedService.latestDraft(scope, {
					sourceTaskId: "source",
					sourceTaskConversationSessionId: "peer",
				})
			)?.requestId,
		).toBe(requestId);
		const recovered = await restartedService.read(scope, { requestId });
		expect(recovered.status).toBe("ready");
		expect(recovered.errorMessage).toContain("未自动重试付费请求");
		expect(recovered.initialPrompt).toBe("用户手改");
		expect(requestGeneration).toHaveBeenCalledTimes(1);
	});

	it("prepare 在分叉不可用时自动回落全新上下文；完整继承模式允许空标题与空 Initial Prompt 并触发自动命名回填", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv(
			"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
			join(fixture.fixtureRootDirectoryPath, "isolated-ledger"),
		);
		const repository = fixture.createNonBareRepository({
			repositoryDirectoryName: "split-optional-fields",
			initialBranchName: "main",
		});
		writeFileSync(join(repository.repositoryPath, "README.md"), "seed\n");
		repository.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });
		const { workspaceId, repoPath } = await loadWorkspaceContext(repository.repositoryPath);
		const scope = { workspaceId, workspacePath: repoPath };
		const sourceCard = {
			id: "src01",
			title: "来源任务",
			prompt: "来源任务正文",
			baseRef: "main",
			startInPlanMode: false,
			createdAt: 100,
			updatedAt: 100,
		};
		const sourceSummary = runtimeTaskSessionSummarySchema.parse({
			taskId: "peer-agy",
			agentId: "antigravity",
			workspacePath: repoPath,
			pid: null,
			startedAt: 100,
			updatedAt: 200,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
			taskConversationSessionMetadata: {
				workspaceTaskId: "src01",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "forked_from_main_current_turn",
				parentTaskConversationSessionId: "src01",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		await saveWorkspaceState(repoPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
			board: { columns: [{ id: "backlog", title: "Backlog", cards: [sourceCard] }] },
			sessions: { "peer-agy": sourceSummary },
		});

		// 1. forkUnavailableReason 非空时，prepare 自动回落到 fresh_conversation
		const unavailableService = createIndependentTaskCreationService({
			captureContext: async () => ({ before: [], after: [], warnings: [] }),
			freezeConversation: async () => ({ seed: null, unavailableReason: "无法分叉" }),
		});
		const fallbackDraft = await unavailableService.prepare(scope, {
			requestId: "22222222-2222-4222-8222-222222222222",
			sourceTaskId: "src01",
			sourceTaskConversationSessionId: "peer-agy",
		});
		expect(fallbackDraft.forkUnavailableReason).toBe("无法分叉");
		expect(fallbackDraft.contextInheritance).toBe("fresh_conversation");

		// 2. 全新上下文模式仍拒绝空 Initial Prompt
		const startMock = vi.fn(async () => ({ agentSessionStartFailureMessage: null }));
		const execution = {
			taskCardActionApi: { startTaskCardAgentSessionMovingItIntoInProgress: startMock },
		} as unknown as Parameters<typeof unavailableService.create>[2];
		await expect(unavailableService.create(scope, { requestId: fallbackDraft.requestId }, execution)).rejects.toThrow(
			/Initial Prompt 必填/,
		);

		// 3. 完整继承模式允许空标题与空 Initial Prompt，且将 userTaskDescription 写入 taskDescription 并触发后台自动命名回填
		const reconcileSpy = vi.spyOn(automaticBackfill, "reconcileAutomaticTaskNameBackfills").mockResolvedValue();
		const seedSessionId = "33333333-3333-4333-8333-333333333333";
		const forkService = createIndependentTaskCreationService({
			captureContext: async () => ({ before: [], after: [], warnings: [] }),
			freezeConversation: async () => ({
				seed: {
					sourceAgentId: "antigravity",
					sourceSessionId: seedSessionId,
					sourceSessionReuseMode: "fork_existing_session",
					sourceSessionWorkingDirectoryPath: repoPath,
				},
				unavailableReason: null,
			}),
		});
		const prepared = await forkService.prepare(scope, {
			requestId: "44444444-4444-4444-8444-444444444444",
			sourceTaskId: "src01",
			sourceTaskConversationSessionId: "peer-agy",
		});
		expect(prepared.contextInheritance).toBe("fork_source_conversation");
		await forkService.saveDraft(
			scope,
			independentTaskCreationDraftEditSchema.parse({
				...prepared,
				expectedRevision: prepared.revision,
				userTaskDescription: "把 peer 讨论拆出来独立验证",
				title: "",
				initialPrompt: "",
				startInPlanMode: false,
				taskAgentPermissionMode: "auto_approve_file_edits_only",
			}),
		);
		const createdDraft = await forkService.create(scope, { requestId: prepared.requestId }, execution);
		expect(createdDraft.status).toBe("created");
		expect(createdDraft.createdTaskId).toBeTruthy();
		expect(createdDraft.title).toContain("把 peer 讨论拆出来独立验证");
		expect(startMock).toHaveBeenCalledTimes(1);
		const board = await loadWorkspaceBoardById(workspaceId);
		const createdCard = board.columns
			.flatMap((column) => column.cards)
			.find((card) => card.id === createdDraft.createdTaskId);
		expect(createdCard).toMatchObject({
			prompt: "",
			taskDescription: "把 peer 讨论拆出来独立验证",
			startInPlanMode: false,
			taskAgentPermissionMode: "auto_approve_file_edits_only",
			agentId: "antigravity",
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: seedSessionId,
				sourceSessionReuseMode: "fork_existing_session",
			},
		});
		expect(reconcileSpy).toHaveBeenCalledTimes(1);
		const backfillFiles = readdirSync(
			join(fixture.isolatedHomeDirectoryPath, ".cline", "kanban", "automatic-task-name-backfills"),
		);
		expect(backfillFiles.length).toBeGreaterThan(0);

		// 4. AI CLI 调用方未显式设置 startInPlanMode 时服务端 fail closed
		const cliPrepared = await forkService.prepare(scope, {
			requestId: "55555555-5555-4555-8555-555555555555",
			sourceTaskId: "src01",
			sourceTaskConversationSessionId: "peer-agy",
		});
		await expect(
			forkService.create(scope, { requestId: cliPrepared.requestId }, execution, {
				decodedCliActorClaimsRequestHeader: {
					cliActorClaimsRequestHeaderStatus: "present",
					claims: {
						claimedEnvironmentVariableValuesByName: {
							KANBAN_TASK_ID: "src01",
						},
						invokingKanbanCliCodeVersion: "test",
						invokingProcessWorkingDirectory: repoPath,
					},
				},
			}),
		).rejects.toThrow(/--start-in-plan-mode/);

		// 5. taskEditorCreationSubmissionRequestSchema 对带会话初始化的空 prompt 卡放行，无初始化仍拒绝
		const submissionBase = {
			submissionId: "66666666-6666-4666-8666-666666666666",
			referenceRelationDrafts: [],
			relationRevocations: [],
			startAgentAfterCreation: true,
			webUiUserDecisionClientCharacteristics: {
				triggeringDomEventIsTrusted: true,
				navigatorWebdriver: false,
				navigatorUserAgent: "vitest",
			},
		};
		expect(
			taskEditorCreationSubmissionRequestSchema.safeParse({
				...submissionBase,
				newTaskCard: {
					id: "ab12c",
					title: "空正文分叉卡",
					prompt: "",
					baseRef: "main",
					startInPlanMode: false,
					createdAt: 1,
					updatedAt: 1,
					taskAgentSessionInitialization: {
						sourceAgentId: "antigravity",
						sourceSessionId: seedSessionId,
						sourceSessionReuseMode: "fork_existing_session",
					},
				},
			}).success,
		).toBe(true);
		expect(
			taskEditorCreationSubmissionRequestSchema.safeParse({
				...submissionBase,
				newTaskCard: {
					id: "ab12d",
					title: "普通空正文卡",
					prompt: "",
					baseRef: "main",
					startInPlanMode: false,
					createdAt: 1,
					updatedAt: 1,
				},
			}).success,
		).toBe(false);

		// 6. doesTaskCardAllowEmptyPrompt 对 --parent-session-id 要求合法 UUID 且仅限 Codex
		expect(doesTaskCardAllowEmptyPrompt({ agentId: "codex", parentSessionId: seedSessionId })).toBe(true);
		expect(doesTaskCardAllowEmptyPrompt({ agentId: "antigravity", parentSessionId: seedSessionId })).toBe(false);
		expect(doesTaskCardAllowEmptyPrompt({ agentId: "codex", parentSessionId: "not-a-uuid" })).toBe(false);

		// 7. forkUnavailableReason 存在时，fresh_conversation 空 prompt 报错保留真实分叉失败原因
		await expect(unavailableService.create(scope, { requestId: fallbackDraft.requestId }, execution)).rejects.toThrow(
			/无法分叉/,
		);

		// 8. 历史 draft.errorMessage 在后续 saveDraft 与成功 create 时被清除，不误报启动失败
		const staleErrorPrepared = await forkService.prepare(scope, {
			requestId: "77777777-7777-4777-8777-777777777777",
			sourceTaskId: "src01",
			sourceTaskConversationSessionId: "peer-agy",
		});
		const persistedRecord = await readIndependentTaskCreationDraft(workspaceId, staleErrorPrepared.requestId);
		if (!persistedRecord) throw new Error("草稿未持久化");
		persistedRecord.draft.errorMessage = "历史生成失败残留";
		await writeIndependentTaskCreationDraft(workspaceId, persistedRecord);
		const createdAfterStaleError = await forkService.create(
			scope,
			{ requestId: staleErrorPrepared.requestId },
			execution,
		);
		expect(createdAfterStaleError.status).toBe("created");
		expect(createdAfterStaleError.errorMessage).toBeNull();
	});
});
