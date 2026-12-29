import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activatePeerInstanceTaskTargetFromCommandOptions,
	resetActivePeerInstanceTaskTargetForTest,
} from "../../../src/commands/peer-instance-task-target";
import { registerTaskCommand } from "../../../src/commands/task";
import type { PairedPeerKanbanInstanceSummary } from "../../../src/core/peer-kanban-instance-access-contract";
import { loadWorkspaceContext } from "../../../src/state/workspace-state";

// `kanban task start / done / delete / update` 收编进 runtime 的 taskCardAction.* 之后，CLI 只做参数解析与输出
// 格式化：每个动词恰好调一次对应 procedure，CLI 进程里不再有停会话 / 删 worktree / 清草稿 / 清 checkpoint ref 的
// 本地编排；JSON 输出形状与迁移前逐键一致（外部脚本依赖它）。
// 删除收尾链的顺序断言（checkpoint ref 最后批删）随实现迁到了 test/runtime/trpc/task-card-action-api.test.ts。

const harness = vi.hoisted(() => {
	const taskCardActionRequests: Array<{ procedureName: string; input: unknown }> = [];
	const deletedInProgressTaskCard = {
		id: "task-1",
		title: "任务一",
		prompt: "prompt",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 2,
	};
	const responsesByProcedureName: Record<string, unknown> = {};
	const recordTaskCardActionMutation = (procedureName: string) => ({
		mutate: async (input: unknown) => {
			taskCardActionRequests.push({ procedureName, input });
			const response = responsesByProcedureName[procedureName];
			if (response instanceof Error) {
				throw response;
			}
			return typeof response === "function" ? (response as (input: unknown) => unknown)(input) : response;
		},
	});
	return {
		taskCardActionRequests,
		gitStatusRequests: [] as unknown[],
		deletedInProgressTaskCard,
		responsesByProcedureName,
		recordTaskCardActionMutation,
		boardStateForColumnSelection: { board: { columns: [] as unknown[] }, sessions: {} },
	};
});

vi.mock("@trpc/client", () => ({
	createTRPCProxyClient: () => ({
		projects: {
			add: {
				mutate: async () => {
					throw new Error("任务命令不能调用 projects.add");
				},
			},
		},
		workspace: {
			createBacklogTaskCardForPeerInstance: harness.recordTaskCardActionMutation(
				"createBacklogTaskCardForPeerInstance",
			),
			getState: { query: async () => harness.boardStateForColumnSelection },
			getTaskWorkspaceGitStatuses: {
				query: async (input: unknown) => {
					harness.gitStatusRequests.push(input);
					return { taskWorkspaceGitStatuses: {} };
				},
			},
		},
		runtime: {
			recordCurrentTaskProgress: harness.recordTaskCardActionMutation("recordCurrentTaskProgress"),
			reportTaskConversationSession: harness.recordTaskCardActionMutation("reportTaskConversationSession"),
		},
		taskCardAction: {
			startTaskCardAgentSessionMovingItIntoInProgress: harness.recordTaskCardActionMutation(
				"startTaskCardAgentSessionMovingItIntoInProgress",
			),
			moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree: harness.recordTaskCardActionMutation(
				"moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree",
			),
			permanentlyDeleteTaskCardsWithFullResourceCleanup: harness.recordTaskCardActionMutation(
				"permanentlyDeleteTaskCardsWithFullResourceCleanup",
			),
			updateTaskCardFieldValues: harness.recordTaskCardActionMutation("updateTaskCardFieldValues"),
		},
	}),
	httpBatchLink: () => ({}),
	splitLink: () => ({}),
}));

vi.mock("../../../src/state/workspace-state.js", () => ({
	detectGitRepositoryInfo: vi.fn(),
	getTaskWorktreesHomePath: vi.fn(),
	loadWorkspaceBoardById: vi.fn(),
	loadWorkspaceContext: async () => ({ repoPath: "/fake/repo", workspaceId: "workspace-1" }),
	// CLI 进程不得再直接写盘（fail closed 到 runtime procedure）；被调用即说明回退路径复活了。
	mutateWorkspaceState: async () => {
		throw new Error("task commands must not write board.json from the CLI process");
	},
	resolveWorkspacePath: vi.fn(),
}));

// 收尾清理只在 runtime 里做；CLI 进程里被调用即说明本地编排复活了。
vi.mock("../../../src/workspace/turn-checkpoints.js", () => ({
	deleteAllTaskTurnCheckpointRefs: async () => {
		throw new Error("turn checkpoint refs must be deleted by the runtime, not the CLI process");
	},
}));

function createTaskCardSnapshot(
	boardColumnIdContainingTaskCard: string,
	taskCard: Record<string, unknown> = harness.deletedInProgressTaskCard,
) {
	return {
		taskCard,
		boardColumnIdContainingTaskCard,
		taskSessionSummaryLiveInRuntimeProcessMemory: null,
		taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
	};
}

// 与迁移前 formatTaskRecordWithSessionSummary 逐键一致的卡片记录。
function expectedFormattedTaskRecord(column: string) {
	return {
		id: "task-1",
		title: "任务一",
		prompt: "prompt",
		column,
		taskShelvingState: null,
		taskInitiativeId: null,
		taskPinboardPinRevisitWithinMs: null,
		baseRef: "main",
		startInPlanMode: false,
		taskAgentPermissionMode: "bypass_all_permission_prompts",
		taskCommentEntries: [],
		taskClosureSummary: null,
		taskClosureOperationProgress: null,
		closureOutcome: column === "trash" ? "closure_outcome_unspecified" : null,
		createdAt: 1,
		updatedAt: 2,
		taskDescriptionLastUpdatedAt: 2,
		workspaceGitStatus: null,
		session: null,
	};
}

async function runKanbanTaskCommand(commandArguments: string[]): Promise<{ exitCode: unknown; output: unknown }> {
	const stdoutChunks: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		stdoutChunks.push(String(chunk));
		return true;
	});
	const program = new Command();
	registerTaskCommand(program);
	await program.parseAsync(["node", "kanban", "task", ...commandArguments]);
	return { exitCode: process.exitCode, output: JSON.parse(stdoutChunks.join("")) };
}

describe("kanban task 写动词只调 taskCardAction.* 一次", () => {
	beforeEach(() => {
		process.exitCode = undefined;
		harness.taskCardActionRequests.length = 0;
		harness.gitStatusRequests.length = 0;
		for (const procedureName of Object.keys(harness.responsesByProcedureName)) {
			delete harness.responsesByProcedureName[procedureName];
		}
	});
	it("汇报返回 ok:false 时退出码非零，并且不会注册项目", async () => {
		harness.responsesByProcedureName.reportTaskConversationSession = { ok: false, error: "任务不存在。" };
		const result = await runKanbanTaskCommand([
			"conversation-session",
			"report",
			"--task-id",
			"task-1",
			"--message",
			"部署材料已准备",
			"--idempotency-key",
			"report-regression",
		]);
		expect(result.exitCode).toBe(1);
		expect(result.output).toEqual({ ok: false, error: "任务不存在。" });
	});

	it.each([
		{ args: ["--column", "review"], taskIds: ["task-review"] },
		{ args: ["--column", "trash"], taskIds: ["task-trash"] },
		{ args: [], taskIds: ["task-review", "task-in_progress"] },
		{ args: ["--column", "backlog"], taskIds: [] },
	])("task list $args 只为最终返回的卡片请求Git状态", async ({ args, taskIds }) => {
		harness.boardStateForColumnSelection.board.columns = ["review", "in_progress", "trash", "backlog"].map((id) => ({
			id,
			cards: id === "backlog" ? [] : [{ ...harness.deletedInProgressTaskCard, id: `task-${id}` }],
		}));
		const result = await runKanbanTaskCommand(["list", ...args]);
		expect(result.exitCode).toBeUndefined();
		expect(harness.gitStatusRequests).toEqual([{ taskIds }]);
		expect(result.output).toMatchObject({ count: taskIds.length });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		process.exitCode = undefined;
	});
	it("进展命令留给运行时生成 ID 并透传重放及下一步参数", async () => {
		vi.stubEnv("KANBAN_PROJECT_PATH", "/fake/repo");
		vi.stubEnv("KANBAN_TASK_ID", "task-1");
		harness.responsesByProcedureName.recordCurrentTaskProgress = {
			ok: true,
			summary: null,
			progressEntryId: "old",
			currentProgressEntryId: "now",
			replayed: true,
		};
		const result = await runKanbanTaskCommand(["record-current-task-progress", "--text", "记录验证"]);
		expect(harness.taskCardActionRequests).toEqual([
			{ procedureName: "recordCurrentTaskProgress", input: { progressText: "记录验证" } },
		]);
		expect(result.output).toMatchObject({
			progressEntryId: "old",
			replayed: true,
			currentProgressEntryId: "now",
			replayNotice: expect.stringContaining("没有新增"),
			nextProgressArguments: { "--previous-entry-id": "now", "--previous-outcome": ["completed", "abandoned"] },
		});
	});
	it("增量进展 CLI 将简介、上一项结果、幂等身份与概况版本交给运行时处理", async () => {
		vi.stubEnv("KANBAN_PROJECT_PATH", "/fake/repo");
		vi.stubEnv("KANBAN_TASK_ID", "task-1");
		harness.responsesByProcedureName.recordCurrentTaskProgress = { ok: true, summary: null };
		const result = await runKanbanTaskCommand([
			"record-current-task-progress",
			"--text",
			"开始实现",
			"--progress-entry-id",
			"implementation",
			"--previous-entry-id",
			"plan",
			"--previous-outcome",
			"completed",
			"--title",
			"实现查卡压缩",
			"--description",
			"全范围轻索引与按候选核验",
			"--implementation-started",
			"--expected-task-updated-at",
			"123",
		]);
		expect(result.exitCode).not.toBe(1);
		expect(harness.taskCardActionRequests).toEqual([
			{
				procedureName: "recordCurrentTaskProgress",
				input: {
					progressEntryId: "implementation",
					progressText: "开始实现",
					previousProgressEntryId: "plan",
					previousProgressEntryOutcome: "completed",
					taskTitle: "实现查卡压缩",
					taskDescription: "全范围轻索引与按候选核验",
					implementationStarted: true,
					expectedTaskCardUpdatedAt: 123,
				},
			},
		]);
	});

	it("task create 缺少 Plan 显式选择时零创建，预览也不能读取 UI Plan 偏好", async () => {
		for (const flags of [[], ["--preview"]]) {
			const result = await runKanbanTaskCommand(["create", "--prompt", "新工作", ...flags]);
			expect(result.exitCode).toBe(1);
			expect(result.output).toMatchObject({ ok: false, error: expect.stringContaining("--start-in-plan-mode") });
			expect(harness.taskCardActionRequests).toHaveLength(0);
		}
	});

	it("task delete：一次 permanentlyDeleteTaskCardsWithFullResourceCleanup，输出形状不变", async () => {
		harness.responsesByProcedureName.permanentlyDeleteTaskCardsWithFullResourceCleanup = {
			permanentlyDeletedTaskCards: [
				{
					deletedTaskCard: harness.deletedInProgressTaskCard,
					boardColumnIdOfDeletedTaskCardBeforeDeletion: "in_progress",
					taskSessionSummaryPersistedInWorkspaceSessionsFileBeforeDeletion: null,
					taskWorktreeDeletionResult: { taskWorktreeWasRemoved: true, taskWorktreeDeletionErrorMessage: null },
				},
			],
		};

		const { exitCode, output } = await runKanbanTaskCommand(["delete", "--task-id", "task-1"]);

		expect(exitCode).not.toBe(1);
		expect(harness.taskCardActionRequests).toEqual([
			{
				procedureName: "permanentlyDeleteTaskCardsWithFullResourceCleanup",
				input: {
					permanentlyDeletedTaskCardSelection: {
						permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
						selectedTaskIds: ["task-1"],
					},
				},
			},
		]);
		expect(output).toEqual({
			ok: true,
			workspacePath: "/fake/repo",
			column: null,
			deletedTasks: [expectedFormattedTaskRecord("in_progress")],
			count: 1,
			worktreeCleanup: [{ taskId: "task-1", removed: true }],
		});
	});

	it("旧实例建卡返回的设置隐藏退役字段，所属实例指纹保持原值", async () => {
		try {
			await activatePeerInstanceTaskTargetFromCommandOptions({
				options: { instance: "ws-a", project: "cline-kanban" },
				taskSubcommandPath: "create",
				listPairedPeers: async () =>
					[
						{ persistentKanbanInstanceId: "bbbbbbbbbbbb", displayName: "ws-a" },
					] as unknown as PairedPeerKanbanInstanceSummary[],
			});
			harness.responsesByProcedureName.createBacklogTaskCardForPeerInstance = {
				ok: true,
				taskId: "new01",
				resolvedSettings: {
					agentId: { value: "codex" },
					autoReviewEnabled: { value: false },
					autoReviewMode: { value: "commit" },
				},
				resolvedSettingsFingerprint: "previous",
			};
			const { output } = await runKanbanTaskCommand(["create", "--prompt", "test", "--start-in-plan-mode", "true"]);
			expect(output).toMatchObject({ ok: true, resolvedSettingsFingerprint: "previous" });
			expect((output as { resolvedSettings: unknown }).resolvedSettings).toEqual({ agentId: { value: "codex" } });
		} finally {
			resetActivePeerInstanceTaskTargetForTest();
		}
	});
	it("task delete --instance：按 --task-id 与 --expect-task-incarnation 转发，拒绝缺代次或整列清空", async () => {
		const fakePeers = [
			{ persistentKanbanInstanceId: "bbbbbbbbbbbb", displayName: "ws-a" },
		] as unknown as PairedPeerKanbanInstanceSummary[];
		try {
			await activatePeerInstanceTaskTargetFromCommandOptions({
				options: { instance: "ws-a", project: "cline-kanban" },
				taskSubcommandPath: "delete",
				listPairedPeers: async () => fakePeers,
			});
			const missingIncarnation = await runKanbanTaskCommand(["delete", "--task-id", "task-1"]);
			expect(missingIncarnation.exitCode).toBe(1);
			expect((missingIncarnation.output as { error?: string }).error).toContain("--expect-task-incarnation");
			expect(harness.taskCardActionRequests).toHaveLength(0);

			const columnRejected = await runKanbanTaskCommand(["delete", "--column", "backlog"]);
			expect(columnRejected.exitCode).toBe(1);
			expect((columnRejected.output as { error?: string }).error).toContain("--column");
			expect(harness.taskCardActionRequests).toHaveLength(0);

			resetActivePeerInstanceTaskTargetForTest();
			process.exitCode = undefined;
			await activatePeerInstanceTaskTargetFromCommandOptions({
				options: { instance: "ws-a", project: "cline-kanban", expectTaskIncarnation: "1764201600000" },
				taskSubcommandPath: "delete",
				listPairedPeers: async () => fakePeers,
			});
			harness.responsesByProcedureName.permanentlyDeleteTaskCardsWithFullResourceCleanup = {
				permanentlyDeletedTaskCards: [
					{
						deletedTaskCard: harness.deletedInProgressTaskCard,
						boardColumnIdOfDeletedTaskCardBeforeDeletion: "in_progress",
						taskSessionSummaryPersistedInWorkspaceSessionsFileBeforeDeletion: null,
						taskWorktreeDeletionResult: { taskWorktreeWasRemoved: true, taskWorktreeDeletionErrorMessage: null },
					},
				],
			};

			const deleted = await runKanbanTaskCommand(["delete", "--task-id", "task-1"]);
			expect(deleted.exitCode).not.toBe(1);
			expect(harness.taskCardActionRequests).toEqual([
				{
					procedureName: "permanentlyDeleteTaskCardsWithFullResourceCleanup",
					input: {
						expectedTaskIncarnationCreatedAtEpochMsByTaskId: { "task-1": 1764201600000 },
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: ["task-1"],
						},
					},
				},
			]);
			expect(deleted.output).toMatchObject({
				ok: true,
				workspacePath: "ws-a / cline-kanban",
				owningInstance: { persistentKanbanInstanceId: "bbbbbbbbbbbb", displayName: "ws-a" },
				workspaceIdOnOwningInstance: "cline-kanban",
				qualifiedWorkspaceId: "bbbbbbbbbbbb~cline-kanban",
				count: 1,
			});
		} finally {
			resetActivePeerInstanceTaskTargetForTest();
		}
	});

	it("task delete --column：没有可删的卡时输出不带 worktreeCleanup（与迁移前一致）", async () => {
		harness.responsesByProcedureName.permanentlyDeleteTaskCardsWithFullResourceCleanup = {
			permanentlyDeletedTaskCards: [],
		};

		const { output } = await runKanbanTaskCommand(["delete", "--column", "done"]);

		expect(harness.taskCardActionRequests[0]?.input).toEqual({
			permanentlyDeletedTaskCardSelection: {
				permanentlyDeletedTaskCardSelectionKind: "every_task_card_in_board_column",
				selectedBoardColumnId: "trash",
			},
		});
		expect(output).toEqual({ ok: true, workspacePath: "/fake/repo", column: "trash", deletedTasks: [], count: 0 });
	});

	it("task done：一次 moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree，删 worktree 的失败原因照旧透出", async () => {
		harness.responsesByProcedureName.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree = {
			boardColumnIdOfTaskCardBeforeAction: "review",
			taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan: false,
			taskAgentSessionStopWasRequested: true,
			taskWorktreeDeletionResult: { taskWorktreeWasRemoved: false, taskWorktreeDeletionErrorMessage: "locked" },
			taskCardSnapshotAfterAction: createTaskCardSnapshot("trash"),
		};

		const { output } = await runKanbanTaskCommand(["done", "--task-id", "task-1"]);

		expect(harness.taskCardActionRequests).toEqual([
			{ procedureName: "moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree", input: { taskId: "task-1" } },
		]);
		expect(output).toEqual({
			ok: true,
			task: expectedFormattedTaskRecord("trash"),
			workspacePath: "/fake/repo",
			worktreeDeleted: false,
			worktreeDeleteError: "locked",
		});
	});

	it.each([
		[
			"--preserve-path",
			"reports/accepted-ignored.md",
			{ selectedArtifactRelativePaths: ["reports/accepted-ignored.md"] },
		],
		["--evidence", "用户验收记录", { details: { evidence: ["用户验收记录"] } }],
		["--reason", "保留判断依据", { details: { reason: "保留判断依据" } }],
	])("task done 单独传 %s 仍创建未标注结案请求并透传参数", async (option, value, expected) => {
		harness.responsesByProcedureName.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree = {
			boardColumnIdOfTaskCardBeforeAction: "review",
			taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan: false,
			taskWorktreeDeletionResult: null,
			taskCardSnapshotAfterAction: createTaskCardSnapshot("trash"),
		};
		const result = await runKanbanTaskCommand(["done", "--task-id", "task-1", option, value]);
		expect(result.exitCode).not.toBe(1);
		expect(harness.taskCardActionRequests[0]?.input).toMatchObject({
			closure: {
				closureRequestId: expect.any(String),
				details: { outcome: "closure_outcome_unspecified" },
				...expected,
			},
		});
	});

	it("task done --column：逐卡调用，已在 Done 的卡归入 alreadyTrashedTasks", async () => {
		harness.boardStateForColumnSelection.board = {
			columns: [
				{
					id: "review",
					title: "Review",
					cards: [harness.deletedInProgressTaskCard, { ...harness.deletedInProgressTaskCard, id: "task-2" }],
				},
			],
		};
		harness.responsesByProcedureName.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree = (input: unknown) => {
			const taskId = (input as { taskId: string }).taskId;
			return {
				boardColumnIdOfTaskCardBeforeAction: taskId === "task-1" ? "review" : "trash",
				taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan: taskId !== "task-1",
				taskAgentSessionStopWasRequested: taskId === "task-1",
				taskWorktreeDeletionResult:
					taskId === "task-1" ? { taskWorktreeWasRemoved: true, taskWorktreeDeletionErrorMessage: null } : null,
				taskCardSnapshotAfterAction: createTaskCardSnapshot("trash", {
					...harness.deletedInProgressTaskCard,
					id: taskId,
				}),
			};
		};

		const { output } = await runKanbanTaskCommand(["done", "--column", "review"]);

		expect(harness.taskCardActionRequests.map((request) => request.input)).toEqual([
			{ taskId: "task-1" },
			{ taskId: "task-2" },
		]);
		expect(output).toMatchObject({
			ok: true,
			column: "review",
			trashedTasks: [{ id: "task-1", column: "trash" }],
			alreadyTrashedTasks: [{ id: "task-2", column: "trash" }],
			worktreeCleanup: [{ taskId: "task-1", removed: true }],
			count: 1,
		});
	});

	it("task start：成功时输出不变；执行期失败以 exit 1 报出 runtime 给的原因", async () => {
		harness.responsesByProcedureName.startTaskCardAgentSessionMovingItIntoInProgress = {
			boardColumnIdOfTaskCardBeforeAction: "backlog",
			taskCardWasMovedIntoInProgressColumnByThisAction: true,
			agentSessionStartOutcome: "agent_session_started",
			agentSessionStartFailureMessage: null,
			ensuredTaskWorktreeWarningMessage: null,
			startedAgentSessionSummary: null,
			taskCardSnapshotAfterAction: createTaskCardSnapshot("in_progress"),
		};
		const started = await runKanbanTaskCommand(["start", "--task-id", "task-1"]);
		expect(harness.taskCardActionRequests).toEqual([
			{ procedureName: "startTaskCardAgentSessionMovingItIntoInProgress", input: { taskId: "task-1" } },
		]);
		expect(started.output).toEqual({
			ok: true,
			task: { id: "task-1", prompt: "prompt", column: "in_progress", workspacePath: "/fake/repo" },
		});
		vi.restoreAllMocks();

		harness.responsesByProcedureName.startTaskCardAgentSessionMovingItIntoInProgress = {
			boardColumnIdOfTaskCardBeforeAction: "in_progress",
			taskCardWasMovedIntoInProgressColumnByThisAction: false,
			agentSessionStartOutcome: "agent_session_start_failed",
			agentSessionStartFailureMessage: "spawn exploded",
			ensuredTaskWorktreeWarningMessage: null,
			startedAgentSessionSummary: null,
			taskCardSnapshotAfterAction: createTaskCardSnapshot("in_progress"),
		};
		const failed = await runKanbanTaskCommand(["start", "--task-id", "task-1"]);
		expect(failed.exitCode).toBe(1);
		expect(failed.output).toMatchObject({ ok: false, error: expect.stringContaining("spawn exploded") });
	});

	it("task start 停在 readiness pending 时保留服务端原因与下一步命令（37431）", async () => {
		harness.responsesByProcedureName.startTaskCardAgentSessionMovingItIntoInProgress = {
			boardColumnIdOfTaskCardBeforeAction: "in_progress",
			taskCardWasMovedIntoInProgressColumnByThisAction: false,
			agentSessionStartOutcome: "backlog_task_start_readiness_review_pending",
			agentSessionStartFailureMessage:
				"原启动已尝试过，但会话已结束且未留下原生会话 ID 或首发回执；普通 start 已拦下。",
			ensuredTaskWorktreeWarningMessage: null,
			startedAgentSessionSummary: null,
			taskCardSnapshotAfterAction: createTaskCardSnapshot("in_progress"),
		};
		const pending = await runKanbanTaskCommand(["start", "--task-id", "task-1"]);
		expect(pending.exitCode).toBeUndefined();
		expect(pending.output).toMatchObject({
			ok: true,
			started: false,
			startRequested: true,
			reason: "backlog_task_start_readiness_review_pending",
			message: expect.stringContaining("会话已结束且未留下原生会话 ID"),
			next_action: expect.stringContaining("--discard-prior-conversation"),
		});

		// conditions_not_met 时不误导用户跑 --discard-prior-conversation。
		harness.responsesByProcedureName.startTaskCardAgentSessionMovingItIntoInProgress = {
			boardColumnIdOfTaskCardBeforeAction: "in_progress",
			taskCardWasMovedIntoInProgressColumnByThisAction: false,
			agentSessionStartOutcome: "backlog_task_start_readiness_review_pending",
			agentSessionStartFailureMessage: "开启条件尚未满足。",
			ensuredTaskWorktreeWarningMessage: null,
			startedAgentSessionSummary: null,
			taskCardSnapshotAfterAction: createTaskCardSnapshot("in_progress", {
				...harness.deletedInProgressTaskCard,
				backlogTaskStartReadinessReview: {
					operationId: "op-1",
					phase: "conditions_not_met",
					summary: "开启条件尚未满足。",
					updatedAtEpochMs: 1,
				},
			}),
		};
		const unmet = await runKanbanTaskCommand(["start", "--task-id", "task-1"]);
		expect(unmet.output).toMatchObject({
			ok: true,
			started: false,
			reason: "backlog_task_start_readiness_review_pending",
			reviewNotice: expect.stringContaining("不能作为用户原话"),
			message: "开启条件尚未满足。",
		});
		expect((unmet.output as Record<string, unknown>).next_action).toBeUndefined();
	});

	it("task update：把原始参数原样交给 runtime 在锁内合并，输出用盘上会话摘要", async () => {
		harness.responsesByProcedureName.updateTaskCardFieldValues = {
			taskCardSnapshotAfterAction: createTaskCardSnapshot("review"),
		};

		const { output } = await runKanbanTaskCommand(["update", "--task-id", "task-1", "--title", "renamed"]);

		expect(harness.taskCardActionRequests).toEqual([
			{
				procedureName: "updateTaskCardFieldValues",
				input: {
					taskId: "task-1",
					taskCardFieldUpdate: {
						taskCardFieldUpdateInputKind: "kanban_cli_task_update_command_raw_arguments",
						kanbanCliTaskCardFieldUpdateRawInput: expect.objectContaining({
							title: "renamed",
						}),
					},
				},
			},
		]);
		expect(output).toEqual({ ok: true, task: expectedFormattedTaskRecord("review"), workspacePath: "/fake/repo" });
	});
});

describe("Auto Review 参数退役", () => {
	it.each(["create", "update"])("task %s 帮助不再展示旧参数，显式传入在任何写入前拒绝", async (commandName) => {
		for (const args of [
			["--auto-review-enabled"],
			["--auto-review-enabled", "true"],
			["--auto-review-enabled", "false"],
			["--auto-review-mode", "pr"],
		]) {
			const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
			registerTaskCommand(program);
			const task = program.commands.find((c) => c.name() === "task");
			expect(task?.commands.find((c) => c.name() === commandName)?.helpInformation()).not.toContain("--auto-review");
			await expect(
				program.parseAsync([
					"node",
					"kanban",
					"task",
					commandName,
					...(commandName === "create"
						? ["--prompt", "test", "--start-in-plan-mode", "true"]
						: ["--task-id", "task-1"]),
					...args,
				]),
			).rejects.toThrow(/Auto Review 已退役.*先到所属实例核对.*可能重复建卡/);
		}
	});
});
describe("Cline 专属命令参数退役", () => {
	it.each(["create", "update"])("task %s 不再接受或宣传 --cline-model", async (commandName) => {
		const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
		registerTaskCommand(program);
		const task = program.commands.find((command) => command.name() === "task");
		const command = task?.commands.find((entry) => entry.name() === commandName);
		expect(command).toBeDefined();
		expect(command?.options.some((option) => option.long === "--cline-model")).toBe(false);
		expect(command?.helpInformation()).not.toContain("--cline-model");
		const requiredArguments =
			commandName === "create"
				? ["--prompt", "旧模型参数", "--start-in-plan-mode", "false"]
				: ["--task-id", "task-1"];
		await expect(
			program.parseAsync(["node", "kanban", "task", commandName, ...requiredArguments, "--cline-model", "default"]),
		).rejects.toMatchObject({ code: "commander.unknownOption" });
	});
});

vi.mock("../../../src/state/registered-workspace-invocation-context", () => ({
	resolveRegisteredWorkspaceInvocationContext: (path: string | undefined, cwd: string) =>
		loadWorkspaceContext(path ?? cwd, { autoCreateIfMissing: false }),
}));
