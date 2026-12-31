import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import {
	omitNullishFields,
	projectCompactDeploymentAnalyzeOutput,
	projectCompactProgressMutationOutput,
	projectCompactTaskCreateOutput,
	projectCompactTaskGetOutput,
	projectCompactTaskListOutput,
	projectCompactWorkUnitAssertionJson,
} from "../../../src/commands/cli-compact-output-projection";
import { registerAllProjectsTaskGroupQueryCommands } from "../../../src/commands/task-all-projects-group-query";
import { runtimeTaskWorkspaceGitStatusSchema } from "../../../src/core/api-contract";
import { resolveSessionFacets } from "../../../src/core/session-activity";

describe("cli-compact-output-projection", () => {
	it("omits nullish keys recursively while preserving non-empty, preserved-null, and non-whitelisted arrays", () => {
		const input = {
			ok: true,
			emptyNote: null,
			keptNull: null,
			undef: undefined,
			taskCommentEntries: [],
			warnings: [],
			nested: {
				kept: "value",
				dropped: null,
				items: [{ a: 1, b: null }],
			},
		};
		expect(
			omitNullishFields(input, {
				omitEmptyArrayKeys: new Set(["taskCommentEntries"]),
				preserveNullKeys: new Set(["keptNull"]),
			}),
		).toEqual({
			ok: true,
			keptNull: null,
			warnings: [],
			nested: {
				kept: "value",
				items: [{ a: 1 }],
			},
		});
	});

	it("compacts realistic record-current-task-progress output by >80% UTF-8 bytes while keeping --verbose lossless", () => {
		const rawSummary = {
			ok: true,
			summary: {
				taskId: "c72f7",
				state: "running",
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
				agentId: "antigravity",
				workspacePath: "/Users/realmx/.cline/worktrees/c72f7/cline-kanban",
				pid: 12345,
				startedAt: 1797108959061,
				updatedAt: 1797110622879,
				lastOutputAt: 1797110622811,
				agentCurrentWorkPhaseGoal: {
					goalText: "精简 CLI 输出",
					source: "agent_explicit_declaration",
					updatedAt: 1797110622100,
					owningKanbanTaskConversationSessionId: "c72f7",
					owningNativeConversationSessionId: "05a05e45-3b41-4fbe-b1cb-cc8fc831bba0",
					owningRuntimeSessionIncarnationId: "c7592b1c-23f1-4774-b5ef-986942b14983",
				},
				agentWorkProgressEntries: [
					{
						progressEntryId: "step-1",
						progressText: "开始实现紧凑投影模块",
						outcome: "in_progress",
						recordedAt: 1797110622124,
						updatedAt: 1797110622124,
						owningKanbanTaskConversationSessionId: "c72f7",
						owningNativeConversationSessionId: "05a05e45-3b41-4fbe-b1cb-cc8fc831bba0",
						owningRuntimeSessionIncarnationId: "c7592b1c-23f1-4774-b5ef-986942b14983",
						progressMutationFingerprint: "f8cfe74f8cfdcc7d2de57e8b3693139706ef771918f222018a505f63541a3f1b",
					},
				],
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: 1797110617000,
					evidenceKind: "persisted_agent_transcript",
					activityKind: "tool_activity",
					eventId: "antigravity:05a05e45-3b41-4fbe-b1cb-cc8fc831bba0:c5b2f411",
					nativeSessionId: "05a05e45-3b41-4fbe-b1cb-cc8fc831bba0",
				},
				lastAgentConversationUserHandoffObservation: {
					observedAtMs: 1797110219073,
					signalConfidence: "structured_user_turn",
					turnSequence: 3,
				},
				lastAgentConversationPromptCacheReferenceObservation: {
					observedAtMs: 1797110611000,
					evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
					antigravityNativeResponse: {
						nativeSessionId: "05a05e45-3b41-4fbe-b1cb-cc8fc831bba0",
						stepIndex: 125,
						modelId: "gemini-4-neon-high",
					},
				},
				agentConversationPromptSubmissionAcceptance: {
					status: "accepted",
					attemptedAtMs: 1797110603000,
					confirmedAtMs: 1797110603000,
					eventId: "antigravity:05a05e45:23ecf4b2",
					nativeSessionId: "05a05e45-3b41-4fbe-b1cb-cc8fc831bba0",
					runtimeSessionIncarnationId: "c7592b1c-23f1-4774-b5ef-986942b14983",
					submittedPromptSha256: "04a85811e60d537e15f65089863ade50dca6085cd889f46946436e1a5a230828",
				},
				latestTurnCheckpoint: {
					turn: 1,
					ref: "refs/kanban/checkpoints/YzcyZjc/turn/1",
					commit: "3affb7754b54b61abc27af20154ae9b06918b9ac",
					createdAt: 1797108961346,
				},
				taskConversationSessionMetadata: {
					workspaceTaskId: "c72f7",
					taskConversationSessionRole: "main",
					taskConversationSessionContextSource: "main",
					parentTaskConversationSessionId: null,
					latestUserMessagePreview: "/plan start",
					taskConversationSessionLaunchSettings: {
						taskAgentPermissionMode: "bypass_all_permission_prompts",
						startInPlanMode: true,
						sessionTransport: "pty_terminal",
					},
				},
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: "05a05e45-3b41-4fbe-b1cb-cc8fc831bba0",
					transcriptPath:
						"/Users/realmx/.gemini/antigravity-cli/brain/05a05e45-3b41-4fbe-b1cb-cc8fc831bba0/.system_generated/logs/transcript_full.jsonl",
					observedAt: 1797108962856,
				},
				codexNativeSessionControlEndpoint: null,
				codexConfigurationWriterBinding: null,
				codexRetiredWriterResumeSettings: null,
				runtimeSessionIncarnationId: "c7592b1c-23f1-4774-b5ef-986942b14983",
				schemaVersion: 1,
			},
			taskMetadataReviewReminder: "若已批准目标、范围或方案有变化，请按需同步。",
		};

		const compact = projectCompactProgressMutationOutput(rawSummary, {
			taskId: "c72f7",
			conversationSessionId: "c72f7",
		});
		expect(compact).toEqual({
			ok: true,
			taskId: "c72f7",
			conversationSessionId: "c72f7",
			agentCurrentWorkPhaseGoal: {
				goalText: "精简 CLI 输出",
				source: "agent_explicit_declaration",
				updatedAt: 1797110622100,
			},
			latestProgressEntry: {
				progressEntryId: "step-1",
				progressText: "开始实现紧凑投影模块",
				outcome: "in_progress",
				recordedAt: 1797110622124,
				updatedAt: 1797110622124,
			},
			totalProgressEntries: 1,
			taskMetadataReviewReminder: "若已批准目标、范围或方案有变化，请按需同步。",
		});
		const rawBytes = Buffer.byteLength(JSON.stringify(rawSummary, null, 2), "utf8");
		const compactBytes = Buffer.byteLength(JSON.stringify(compact, null, 2), "utf8");
		const reductionRatio = 1 - compactBytes / rawBytes;
		expect(reductionRatio).toBeGreaterThan(0.8);
		expect(projectCompactProgressMutationOutput(rawSummary, { verbose: true })).toBe(rawSummary);
	});

	it("preserves host taskId separately from peer conversationSessionId and forwards error on progress mutation", () => {
		const peerResult = {
			ok: true,
			summary: {
				taskId: "peer-1",
				taskConversationSessionMetadata: {
					workspaceTaskId: "card-1",
					taskConversationSessionRole: "task_collaborator",
				},
				agentCurrentWorkPhaseGoal: null,
				agentWorkProgressEntries: [
					{
						progressEntryId: "peer-step-1",
						progressText: "协助复核边界条件",
						outcome: "in_progress",
						recordedAt: 100,
						updatedAt: 100,
					},
				],
			},
		};
		expect(
			projectCompactProgressMutationOutput(peerResult, {
				taskId: "card-1",
				conversationSessionId: "peer-1",
			}),
		).toEqual({
			ok: true,
			taskId: "card-1",
			conversationSessionId: "peer-1",
			agentCurrentWorkPhaseGoal: null,
			latestProgressEntry: {
				progressEntryId: "peer-step-1",
				progressText: "协助复核边界条件",
				outcome: "in_progress",
				recordedAt: 100,
				updatedAt: 100,
			},
			totalProgressEntries: 1,
		});

		const errored = projectCompactProgressMutationOutput(
			{ ok: false, error: "session locked", summary: null },
			{ taskId: "card-1", conversationSessionId: "peer-1" },
		);
		expect(errored).toEqual({
			ok: false,
			error: "session locked",
			taskId: "card-1",
			conversationSessionId: "peer-1",
			summary: null,
		});
	});

	it("compacts task get while keeping peer origin, neighborhood, explicit null taskWorkspace/sourceRequest/promptStructure, and session facet triplets", () => {
		const rawGet = {
			ok: true,
			workspacePath: "/repo",
			task: {
				id: "11ab7",
				title: "[FIX]示例任务",
				prompt: "## 目标\n修复上下文膨胀\n## 交付\n补单测",
				column: "in_progress",
				updatedAt: 1797110567007,
				createdAt: 1797108955282,
				taskShelvingState: null,
				taskCommentEntries: [],
				backlogTaskCreationRepositoryBaseline: {
					workspaceId: "cline-kanban",
					commit: "da63e07",
				},
				session: {
					state: "running",
					turnOwner: "agent",
					liveness: "retrying",
					userTurnKind: null,
					conversationSessionId: "11ab7",
					runtimeSessionIncarnationId: "inc-1",
					codexNativeSessionControlEndpoint: { socket: "/tmp/x" },
					agentWorkProgressEntries: [],
					reviewReason: null,
				},
			},
			taskWorkspace: {
				taskId: "11ab7",
				path: "/worktrees/11ab7",
				exists: true,
				branch: null,
			},
			initialPromptStructure: {
				sections: [
					{ heading: "目标", body: "修复上下文膨胀" },
					{ heading: "交付", body: "补单测" },
				],
			},
			sourceRequest: null,
			taskCreationOrigin: {
				recordState: "recorded",
				notRecordedReason: null,
				unavailableReason: null,
				subjectKanbanBoardCard: { taskId: "11ab7" },
				creationLedgerEventId: "evt-1",
				creator: {
					creatorCategory: "agent",
					undeterminableReason: null,
					declaredByOtherKanbanInstanceUnverified: true,
				},
				creationKanbanInstance: {
					persistentKanbanInstanceId: "peer-1",
					isOwningKanbanInstanceOfThisRecord: false,
					verification: "verified_by_peer_kanban_instance_access_grant_binding",
				},
				derivationSource: {
					derivationKind: "created_by_acting_work_unit",
				},
				derivationSourceConversationSession: {
					kanbanTaskConversationSessionId: "src-1",
					conversationSessionRole: "main",
				},
				creationOriginSource: "imported_from_source_kanban_instance_at_claim",
				migrationHistory: [{ migrationKind: "claimed_from_other_kanban_instance" }],
				resolvedStartupSettings: {
					effectiveAgentId: { value: "antigravity", source: "workspace_config_default" },
					startInPlanMode: { value: true, source: "unknown" },
				},
				owningKanbanInstance: { persistentKanbanInstanceId: "own-1" },
				readerPersistentKanbanInstanceId: "own-1",
			},
			workUnitRelationNeighborhood: {
				recordedRelationCount: 1,
				renderedNeighborhoodSummaryText: "summary text",
			},
		};

		const compact = projectCompactTaskGetOutput(rawGet);
		expect(compact).not.toHaveProperty("initialPromptStructure");
		expect(compact).toHaveProperty("sourceRequest", null);
		expect(compact.task).not.toHaveProperty("backlogTaskCreationRepositoryBaseline");
		expect(compact.task).not.toHaveProperty("taskShelvingState");
		expect(compact.task).not.toHaveProperty("taskCommentEntries");
		const compactSession = (compact.task as Record<string, unknown>).session as Record<string, unknown>;
		expect(compactSession).not.toHaveProperty("codexNativeSessionControlEndpoint");
		expect(compactSession).not.toHaveProperty("runtimeSessionIncarnationId");
		// facet 三元组必须完整保留，确保 resolveSessionFacets 不丢失 retrying 态。
		expect(compactSession).toMatchObject({
			turnOwner: "agent",
			liveness: "retrying",
			userTurnKind: null,
		});
		expect(resolveSessionFacets(compactSession as unknown as Parameters<typeof resolveSessionFacets>[0])).toEqual({
			turnOwner: "agent",
			liveness: "retrying",
			userTurnKind: null,
		});
		expect(compact.taskCreationOrigin).not.toHaveProperty("resolvedStartupSettings");
		expect(compact.taskCreationOrigin).not.toHaveProperty("subjectKanbanBoardCard");
		expect(compact.taskCreationOrigin).not.toHaveProperty("creationLedgerEventId");
		expect(compact.taskCreationOrigin).toMatchObject({
			recordState: "recorded",
			creator: { creatorCategory: "agent", declaredByOtherKanbanInstanceUnverified: true },
			creationKanbanInstance: { persistentKanbanInstanceId: "peer-1" },
			derivationSource: { derivationKind: "created_by_acting_work_unit" },
			derivationSourceConversationSession: { kanbanTaskConversationSessionId: "src-1" },
			creationOriginSource: "imported_from_source_kanban_instance_at_claim",
			migrationHistory: [{ migrationKind: "claimed_from_other_kanban_instance" }],
			owningKanbanInstance: { persistentKanbanInstanceId: "own-1" },
			readerPersistentKanbanInstanceId: "own-1",
		});
		expect(compact.workUnitRelationNeighborhood).toEqual(rawGet.workUnitRelationNeighborhood);

		const withPromptStructure = projectCompactTaskGetOutput(rawGet, { includePromptStructure: true });
		expect(withPromptStructure.initialPromptStructure).toEqual(rawGet.initialPromptStructure);
		expect(projectCompactTaskGetOutput(rawGet, { verbose: true })).toBe(rawGet);

		// 跨实例离线回落时 taskWorkspace: null 必须保留；显式请求 --include-prompt-structure 时 null 也须保留。
		const offlineFallback = projectCompactTaskGetOutput(
			{
				ok: true,
				taskWorkspace: null,
				initialPromptStructure: null,
				task: {
					id: "offline-1",
					session: {
						state: "idle",
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
					},
				},
			},
			{ includePromptStructure: true },
		);
		expect(offlineFallback.taskWorkspace).toBeNull();
		expect(offlineFallback.initialPromptStructure).toBeNull();
		expect((offlineFallback.task as Record<string, unknown>).session).toEqual({
			state: "idle",
			turnOwner: null,
			liveness: "none",
			userTurnKind: null,
		});
	});

	it("preserves non-empty agentWorkProgressEntries items and permanentlyRemovedTaskIdentityTombstones intact", () => {
		const tombstonePayload = {
			ok: true,
			taskPermanentlyRemovedFromBoard: true,
			permanentlyRemovedTaskIdentityTombstones: [
				{
					creationActorKind: null,
					movedToTrashColumnAt: null,
					permanentlyRemovedFromBoardAt: 5,
				},
			],
		};
		expect(projectCompactTaskGetOutput(tombstonePayload)).toEqual(tombstonePayload);

		const progressPayload = {
			ok: true,
			task: {
				id: "t1",
				session: {
					state: "running",
					agentWorkProgressEntries: [
						{
							progressEntryId: "plan",
							progressText: "方案已确认",
							owningNativeConversationSessionId: null,
						},
					],
				},
			},
		};
		expect(projectCompactTaskGetOutput(progressPayload)).toEqual(progressPayload);
	});

	it("keeps workspaceGitStatus null metrics valid under schema and strips prompt + progress in --summary mode", () => {
		const unknownGitStatus = runtimeTaskWorkspaceGitStatusSchema.parse({
			baseRef: "main",
			commitsAheadOfBaseRef: null,
			commitsBehindBaseRef: null,
			taskCommitsIntegratedIntoBaseRef: null,
			taskCommitIntegrationTrackingStatus: "legacy_history_unavailable",
			observationSource: "unavailable",
			observedAt: null,
		});
		const rawList = {
			ok: true,
			workspacePath: "/repo",
			column: null,
			count: 1,
			tasks: [
				{
					id: "t1",
					title: "Title",
					prompt: "Long prompt body",
					backlogTaskCreationRepositoryBaseline: { commit: "abc" },
					taskShelvingState: null,
					taskCommentEntries: [],
					workspaceGitStatus: unknownGitStatus,
					session: {
						state: "running",
						turnOwner: "agent",
						liveness: "live",
						userTurnKind: null,
						agentWorkProgressEntries: [{ progressEntryId: "p1", progressText: "doing" }],
						reviewReason: null,
					},
				},
			],
		};

		const defaultCompact = projectCompactTaskListOutput(rawList);
		expect(defaultCompact.column).toBeNull();
		const defaultTask = (defaultCompact.tasks as Array<Record<string, unknown>>)[0];
		expect(defaultTask.prompt).toBe("Long prompt body");
		expect(runtimeTaskWorkspaceGitStatusSchema.parse(defaultTask.workspaceGitStatus)).toEqual(unknownGitStatus);
		expect(defaultTask).not.toHaveProperty("backlogTaskCreationRepositoryBaseline");
		expect(defaultTask).not.toHaveProperty("taskShelvingState");

		const summaryCompact = projectCompactTaskListOutput(rawList, { summary: true });
		const summaryTask = (summaryCompact.tasks as Array<Record<string, unknown>>)[0];
		expect(summaryTask).not.toHaveProperty("prompt");
		expect(summaryTask.session as Record<string, unknown>).not.toHaveProperty("agentWorkProgressEntries");
		expect(projectCompactTaskListOutput(rawList, { verbose: true })).toBe(rawList);
	});

	it("preserves task create --preview untouched and strips baseRefProvenance on real create", () => {
		const rawCreate = {
			ok: true,
			taskCreated: true,
			resolvedSettings: { baseRef: { value: "main", source: "repo_default" } },
			baseRefProvenance: { candidates: ["main"], source: "git" },
			resolvedSettingsFingerprint: "fp-1",
			warnings: [],
			needsAttention: false,
			task: { id: "new-1", prompt: "do work", extraNull: null },
		};
		expect(projectCompactTaskCreateOutput(rawCreate, { isPreview: true })).toBe(rawCreate);
		expect(projectCompactTaskCreateOutput(rawCreate, { verbose: true })).toBe(rawCreate);
		const compact = projectCompactTaskCreateOutput(rawCreate);
		expect(compact).not.toHaveProperty("baseRefProvenance");
		expect(compact.task).toEqual({ id: "new-1", prompt: "do work" });
		expect(compact.warnings).toEqual([]);
	});

	it("strips confirmationRoutingDecision from work-unit --json unless --verbose", () => {
		const raw = {
			ok: true,
			relationId: "rel-1",
			confirmationRoutingDecision: { matchedRow: "row-1", details: "large object" },
			nullField: null,
		};
		expect(projectCompactWorkUnitAssertionJson(raw)).toEqual({ ok: true, relationId: "rel-1" });
		expect(projectCompactWorkUnitAssertionJson(raw, { verbose: true })).toBe(raw);
	});

	it("compacts deployment analyze output while keeping essential progress and metrics", () => {
		const rawAnalyze = {
			ok: true,
			schemaVersion: 1,
			coverage: "complete",
			unavailableExecutions: [],
			repeatedStageFailures: [],
			executions: [
				{
					executionId: "exec-1",
					candidateSourceCommit: "abc123",
					deploymentOutcome: "succeeded",
					deepAnalysisReasons: [],
					observedStageFailures: [],
					operationalProgress: {
						verifiedCheckpointFilePaths: ["/a/1.json", "/a/2.json"],
						sessionContinuityPreflight: { status: "ready", blockingReasons: [], blockingSessions: [] },
						sourceValidation: { status: "passed", blockingReason: null },
						activeAction: null,
					},
					metrics: {
						recoveredEffects: 0,
						verifiedStageEffects: 4,
						httpDowntimeMs: null,
						nativeModelUsage: null,
						unknownMetricReasons: {
							httpDowntimeMs: "未记录连续 HTTP 可用性采样",
							nativeModelUsage: "未记录绑定本次执行的原生模型 usage",
						},
					},
				},
			],
		};

		const compact = projectCompactDeploymentAnalyzeOutput(rawAnalyze);
		expect(compact).not.toHaveProperty("unavailableExecutions");
		expect(compact).not.toHaveProperty("repeatedStageFailures");
		const execution = (compact.executions as Array<Record<string, unknown>>)[0];
		expect(execution).not.toHaveProperty("deepAnalysisReasons");
		expect(execution).not.toHaveProperty("observedStageFailures");
		const progress = execution.operationalProgress as Record<string, unknown>;
		expect(progress).not.toHaveProperty("verifiedCheckpointFilePaths");
		expect(progress.verifiedCheckpointCount).toBe(2);
		expect(progress.sourceValidation).toEqual({ status: "passed" });
		const metrics = execution.metrics as Record<string, unknown>;
		expect(metrics).toEqual({ recoveredEffects: 0, verifiedStageEffects: 4 });
		expect(projectCompactDeploymentAnalyzeOutput(rawAnalyze, { verbose: true })).toBe(rawAnalyze);
	});

	it("wires --summary / --verbose on task list command and rejects mutually exclusive combinations", async () => {
		const listSingleProjectTasks = vi.fn(async () => ({ ok: true, tasks: [] }));
		const buildProgram = () => {
			const task = new Command("task");
			registerAllProjectsTaskGroupQueryCommands(task, {
				querySnapshot: vi.fn(),
				listSingleProjectTasks,
				runTaskCommand: async (handler) => {
					await handler();
				},
			});
			return task;
		};

		await buildProgram().parseAsync(["node", "task", "list", "--summary"]);
		expect(listSingleProjectTasks).toHaveBeenLastCalledWith(expect.objectContaining({ summary: true }));

		await buildProgram().parseAsync(["node", "task", "list", "--verbose"]);
		expect(listSingleProjectTasks).toHaveBeenLastCalledWith(expect.objectContaining({ verbose: true }));

		await expect(buildProgram().parseAsync(["node", "task", "list", "--summary", "--verbose"])).rejects.toThrow(
			"--summary 与 --verbose 互斥",
		);
		await expect(buildProgram().parseAsync(["node", "task", "list", "--all-projects", "--summary"])).rejects.toThrow(
			"--summary / --verbose 仅用于单项目列表",
		);
		await expect(buildProgram().parseAsync(["node", "task", "list", "--all-projects", "--verbose"])).rejects.toThrow(
			"--summary / --verbose 仅用于单项目列表",
		);
	});
});
