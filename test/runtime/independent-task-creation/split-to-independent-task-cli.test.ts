import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerTaskConversationSessionCommands } from "../../../src/commands/task-conversation-session";
import {
	type IndependentTaskCreationDraft,
	independentTaskCreationDraftSchema,
} from "../../../src/core/independent-task-creation-contract";

function makeDraft(overrides: Partial<IndependentTaskCreationDraft> = {}): IndependentTaskCreationDraft {
	return independentTaskCreationDraftSchema.parse({
		requestId: "11111111-1111-4111-8111-111111111111",
		sourceTaskId: "src01",
		sourceTaskConversationSessionId: "peer-1",
		revision: 1,
		status: "ready",
		userTaskDescription: "",
		suggestedTaskDescription: "",
		title: "",
		initialPrompt: "",
		titleWasEditedByUser: false,
		initialPromptWasEditedByUser: false,
		contextInheritance: "fork_source_conversation",
		worktreeSource: "local_main_immediately",
		generationSource: "kanban_model_provider",
		sourceAgentGenerationUnavailableReason: null,
		generatedFromDescription: null,
		contextCapturedAt: 100,
		contextWarnings: [],
		forkUnavailableReason: null,
		sourceGitStatus: "",
		sourceCommitsNotInLocalMain: 0,
		errorMessage: null,
		createdTaskId: null,
		...overrides,
	});
}

function createCliHarness(mockClient: Record<string, unknown>) {
	let lastOutput: Record<string, unknown> | null = null;
	let lastError: unknown = null;
	const task = new Command("task");
	registerTaskConversationSessionCommands(task, {
		resolveWorkspace: async () => "ws-1",
		createClient: () => mockClient as never,
		run: async (handler) => {
			try {
				lastOutput = await handler();
			} catch (error) {
				lastError = error;
			}
		},
	});
	return {
		async invoke(argv: string[]): Promise<Record<string, unknown> | null> {
			lastOutput = null;
			lastError = null;
			await task.parseAsync(argv, { from: "user" });
			if (lastError) throw lastError;
			return lastOutput;
		},
	};
}

describe("task conversation-session split-to-independent-task & list-independent-tasks CLI", () => {
	it("实际创建时强制显式 --start-in-plan-mode，完整继承时允许留空标题与 prompt，并支持确定性 --idempotency-key", async () => {
		const preparedRequestIds: string[] = [];
		const savedPayloads: Record<string, unknown>[] = [];
		const createdRequestIds: string[] = [];
		const mockClient = {
			independentTaskCreation: {
				prepare: {
					mutate: vi.fn(async (input: { requestId: string }) => {
						preparedRequestIds.push(input.requestId);
						return makeDraft({ requestId: input.requestId });
					}),
				},
				saveDraft: {
					mutate: vi.fn(async (input: Record<string, unknown>) => {
						savedPayloads.push(input);
						return makeDraft({
							requestId: String(input.requestId),
							revision: Number(input.expectedRevision) + 1,
							userTaskDescription: String(input.userTaskDescription ?? ""),
							startInPlanMode: input.startInPlanMode as boolean | undefined,
						});
					}),
				},
				create: {
					mutate: vi.fn(async (input: { requestId: string }) => {
						createdRequestIds.push(input.requestId);
						return makeDraft({
							requestId: input.requestId,
							status: "created",
							title: "独立拆分原因",
							createdTaskId: "new99",
						});
					}),
				},
				list: {
					query: vi.fn(async () => ({
						tasks: [{ taskId: "new99", title: "独立拆分原因", sourceTaskConversationSessionId: "peer-1" }],
					})),
				},
			},
		};
		const cli = createCliHarness(mockClient);

		// 1. 漏传 --start-in-plan-mode 必须拒绝且不调用 prepare/create
		await expect(
			cli.invoke([
				"conversation-session",
				"split-to-independent-task",
				"--task-id",
				"src01",
				"--session-id",
				"peer-1",
			]),
		).rejects.toThrow(/--start-in-plan-mode/);
		expect(mockClient.independentTaskCreation.prepare.mutate).not.toHaveBeenCalled();

		// 2. 传 --start-in-plan-mode false 与 --idempotency-key，留空 --title / --prompt 完成创建
		const result = await cli.invoke([
			"conversation-session",
			"split-to-independent-task",
			"--task-id",
			"src01",
			"--session-id",
			"peer-1",
			"--start-in-plan-mode",
			"false",
			"--description",
			"独立拆分原因",
			"--idempotency-key",
			"stable-key-1",
		]);
		expect(result).toMatchObject({
			ok: true,
			status: "created",
			taskCreated: true,
			createdTaskId: "new99",
			title: "独立拆分原因",
		});
		expect(savedPayloads[0]).toMatchObject({
			userTaskDescription: "独立拆分原因",
			title: "",
			initialPrompt: "",
			startInPlanMode: false,
		});

		// 3. 同一 --idempotency-key 派生相同 UUID
		await cli.invoke([
			"conversation-session",
			"split-to-independent-task",
			"--task-id",
			"src01",
			"--session-id",
			"peer-1",
			"--prepare-only",
			"--idempotency-key",
			"stable-key-1",
		]);
		expect(preparedRequestIds[0]).toBe(preparedRequestIds[1]);
		expect(createdRequestIds).toHaveLength(1);

		// 4. list-independent-tasks 查询
		const listed = await cli.invoke([
			"conversation-session",
			"list-independent-tasks",
			"--task-id",
			"src01",
			"--session-id",
			"peer-1",
		]);
		expect(listed).toEqual({
			ok: true,
			tasks: [{ taskId: "new99", title: "独立拆分原因", sourceTaskConversationSessionId: "peer-1" }],
		});
	});

	it("来源会话正在回答时先持久化本次传入参数，再非阻塞返回 waiting_for_source_turn", async () => {
		const saveMock = vi.fn(async (input: Record<string, unknown>) =>
			makeDraft({
				requestId: String(input.requestId),
				status: "waiting_for_source_turn",
				contextCapturedAt: null,
				revision: Number(input.expectedRevision) + 1,
				userTaskDescription: String(input.userTaskDescription ?? ""),
				startInPlanMode: input.startInPlanMode as boolean | undefined,
			}),
		);
		const mockClient = {
			independentTaskCreation: {
				prepare: {
					mutate: vi.fn(async (input: { requestId: string }) =>
						makeDraft({ requestId: input.requestId, status: "waiting_for_source_turn", contextCapturedAt: null }),
					),
				},
				saveDraft: { mutate: saveMock },
				create: { mutate: vi.fn() },
			},
		};
		const cli = createCliHarness(mockClient);
		const result = await cli.invoke([
			"conversation-session",
			"split-to-independent-task",
			"--task-id",
			"src01",
			"--session-id",
			"peer-1",
			"--start-in-plan-mode",
			"true",
			"--description",
			"等待期间也要记住的分出说明",
			"--idempotency-key",
			"wait-key",
		]);
		expect(saveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				userTaskDescription: "等待期间也要记住的分出说明",
				startInPlanMode: true,
			}),
		);
		expect(result).toMatchObject({
			ok: true,
			status: "waiting_for_source_turn",
			taskCreated: false,
			createdTaskId: null,
		});
		expect(String(result?.next_action)).toContain("重试");
		expect(mockClient.independentTaskCreation.create.mutate).not.toHaveBeenCalled();
	});

	it("建卡成功但首次启动失败时返回 ok: false、sessionStarted: false 并置非零退出码；支持清空模型/推理覆写与切回完整继承清 agentId", async () => {
		const previousExitCode = process.exitCode;
		const savedPayloads: Record<string, unknown>[] = [];
		const mockClient = {
			independentTaskCreation: {
				prepare: {
					mutate: vi.fn(async (input: { requestId: string }) =>
						makeDraft({
							requestId: input.requestId,
							contextInheritance: "fresh_conversation",
							agentId: "codex",
							terminalAgentModelOverrideSettings: { agentId: "codex", modelId: "o3" },
							codexReasoningEffortOverride: "high",
						}),
					),
				},
				saveDraft: {
					mutate: vi.fn(async (input: Record<string, unknown>) => {
						savedPayloads.push(input);
						return makeDraft({
							requestId: String(input.requestId),
							revision: Number(input.expectedRevision) + 1,
							contextInheritance: input.contextInheritance as IndependentTaskCreationDraft["contextInheritance"],
							agentId: input.agentId as IndependentTaskCreationDraft["agentId"],
							terminalAgentModelOverrideSettings:
								input.terminalAgentModelOverrideSettings as IndependentTaskCreationDraft["terminalAgentModelOverrideSettings"],
							codexReasoningEffortOverride:
								input.codexReasoningEffortOverride as IndependentTaskCreationDraft["codexReasoningEffortOverride"],
							startInPlanMode: input.startInPlanMode as boolean | undefined,
						});
					}),
				},
				create: {
					mutate: vi.fn(async (input: { requestId: string }) =>
						makeDraft({
							requestId: input.requestId,
							status: "created",
							title: "独立任务",
							createdTaskId: "fail1",
							errorMessage: "worktree 创建失败",
						}),
					),
				},
			},
		};
		try {
			const cli = createCliHarness(mockClient);
			const result = await cli.invoke([
				"conversation-session",
				"split-to-independent-task",
				"--task-id",
				"src01",
				"--session-id",
				"peer-1",
				"--context-inheritance",
				"fork_source_conversation",
				"--model",
				"",
				"--codex-reasoning-effort",
				"",
				"--start-in-plan-mode",
				"false",
			]);
			expect(savedPayloads[0]).toMatchObject({
				contextInheritance: "fork_source_conversation",
				agentId: undefined,
				terminalAgentModelOverrideSettings: null,
				codexReasoningEffortOverride: null,
			});
			expect(result).toMatchObject({
				ok: false,
				status: "created_with_start_failure",
				taskCreated: true,
				sessionStarted: false,
				createdTaskId: "fail1",
				startError: "worktree 创建失败",
			});
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = previousExitCode;
		}
	});

	it("草稿处于 generating 时不调用 saveDraft 或 create，直接返回非零状态避免作废在途付费生成", async () => {
		const previousExitCode = process.exitCode;
		const saveMock = vi.fn();
		const createMock = vi.fn();
		const mockClient = {
			independentTaskCreation: {
				prepare: {
					mutate: vi.fn(async (input: { requestId: string }) =>
						makeDraft({ requestId: input.requestId, status: "generating" }),
					),
				},
				saveDraft: { mutate: saveMock },
				create: { mutate: createMock },
			},
		};
		try {
			const cli = createCliHarness(mockClient);
			const result = await cli.invoke([
				"conversation-session",
				"split-to-independent-task",
				"--task-id",
				"src01",
				"--session-id",
				"peer-1",
				"--start-in-plan-mode",
				"false",
				"--generate-draft",
			]);
			expect(saveMock).not.toHaveBeenCalled();
			expect(createMock).not.toHaveBeenCalled();
			expect(result).toMatchObject({
				ok: false,
				status: "generating",
				taskCreated: false,
			});
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = previousExitCode;
		}
	});
});
