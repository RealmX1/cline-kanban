import { beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeTaskCardActionUpdateFieldValuesRequestSchema } from "../../../src/core/api-contract";
import type * as LockedFileSystemModule from "../../../src/fs/locked-file-system";

// 保留真实 SQLite 互斥与 fsync，只把锁数据库绑定到 guarded runner 独占的测试目录。
vi.mock("../../../src/fs/locked-file-system", async (importOriginal) => {
	const actual = await importOriginal<typeof LockedFileSystemModule>();
	const guardedTestDirectory = process.env.TMPDIR;
	if (!guardedTestDirectory) throw new Error("必须通过 guarded runner 提供独占测试目录。");
	return {
		...actual,
		lockedFileSystem: await actual.LockedFileSystem.forIsolatedTestDirectory(`${guardedTestDirectory}/..`),
	};
});

import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import type { CodexNativeAgentTurnExecutionObservation } from "../../../src/core/codex-native-agent-turn-execution-observation";
import {
	collectKanbanCliInvocationEnvironmentActorClaims,
	decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
} from "../../../src/core/kanban-cli-invocation-environment-actor-claims";
import type { TaskClosureRecord } from "../../../src/core/task-closure-contract";
import type { KanbanRequestOriginActorEvidence } from "../../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import type * as TaskMutationCapturePort from "../../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import type { TaskMutationIntentWithResolvedActor } from "../../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadPersistedWorkspaceStateById, loadWorkspaceBoardById } from "../../../src/state/workspace-state";
import type { TaskClosureOperation } from "../../../src/task-closure/task-closure-operation-store";
import * as ProcessSupervisor from "../../../src/task-command-execution/task-command-execution-supervisor";

// 本组验证既有卡片动作；开启复核的真实持久化与恢复另有隔离回归。
const readinessMocks = vi.hoisted(() => ({
	prepareBacklogTaskStartReadiness: vi.fn<
		(...args: unknown[]) => Promise<{ canStart: boolean; record: Record<string, unknown> | null; report: null }>
	>(async () => ({ canStart: true, record: null, report: null })),
	assertBacklogTaskReadinessReportStillCurrent: vi.fn(),
	assertBacklogTaskStartInputStillCurrent: vi.fn(),
	assertBacklogTaskStartNotStoppedAtLaunchBoundary: vi.fn(),
	observeBacklogTaskInitialLaunchReceipt: vi.fn(() => false),
	writeBacklogTaskStartReadinessOperation: vi.fn(),
}));
vi.mock("../../../src/backlog-task-start-readiness/backlog-task-start-readiness-service", () => ({
	prepareBacklogTaskStartReadiness: readinessMocks.prepareBacklogTaskStartReadiness,
	assertBacklogTaskReadinessReportStillCurrent: readinessMocks.assertBacklogTaskReadinessReportStillCurrent,
	assertBacklogTaskStartInputStillCurrent: readinessMocks.assertBacklogTaskStartInputStillCurrent,
	assertBacklogTaskStartNotStoppedAtLaunchBoundary: readinessMocks.assertBacklogTaskStartNotStoppedAtLaunchBoundary,
	observeBacklogTaskInitialLaunchReceipt: readinessMocks.observeBacklogTaskInitialLaunchReceipt,
}));
vi.mock("../../../src/backlog-task-start-readiness/backlog-task-start-readiness-operation-store", () => ({
	readBacklogTaskStartReadinessOperation: async () => null,
	writeBacklogTaskStartReadinessOperation: readinessMocks.writeBacklogTaskStartReadinessOperation,
}));

// taskCardAction.* 的单元测试：board 持久化漏斗换成内存假实现（照样执行 mutate 回调、尊重 save:false），
// 会话 / worktree 副作用换成记录调用顺序的桩，草稿 / 排队 prompt / checkpoint ref 清理同样只记顺序。
// 真实 runtime + 关系账本下的行动者归因见 test/integration/task-card-action-commands-through-runtime-procedure.integration.test.ts。

const harness = vi.hoisted(() => ({
	callOrder: [] as string[],
	closureOperations: new Map<string, TaskClosureOperation>(),
	closureHistory: [] as TaskClosureRecord[],
	archiveFailure: null as string | null,
	archiveWait: null as Promise<void> | null,
	beforeOperationWrite: null as ((operation: TaskClosureOperation) => Promise<void>) | null,
	cancelledLifecycleRequests: new Set<string>(),
	historyWriteFailure: false,
	workspaceState: {
		board: { columns: [] } as unknown,
		sessions: {} as Record<string, unknown>,
	},
	capturedTaskMutationIntents: [] as unknown[],
	readLatestAutomaticReviewPlacement: vi.fn().mockResolvedValue(null),
}));

vi.mock(
	"../../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port",
	async (importOriginal) => ({
		...(await importOriginal<typeof TaskMutationCapturePort>()),
		getRegisteredWorkspaceBoardPersistenceFunnelTaskMutationEventCapture: () => ({
			readLatestTaskCardMutationIsSessionFacetDrivenAutomaticReviewPlacement:
				harness.readLatestAutomaticReviewPlacement,
		}),
	}),
);
vi.mock("../../../src/task-closure/task-closure-operation-store", () => ({
	assertTaskClosureLifecycleNotCancelled: vi.fn(async (operation: TaskClosureOperation) => {
		if (
			harness.cancelledLifecycleRequests.has(
				operation.reopening?.reopeningRequestId ?? operation.progress.closureRequestId,
			)
		)
			throw new Error("任务生命周期请求已取消");
	}),
	isTaskClosureLifecycleCancellationRequested: vi.fn(async (operation: TaskClosureOperation) =>
		harness.cancelledLifecycleRequests.has(
			operation.reopening?.reopeningRequestId ?? operation.progress.closureRequestId,
		),
	),
	requestTaskClosureLifecycleCancellation: vi.fn(async (operation: TaskClosureOperation) => {
		harness.cancelledLifecycleRequests.add(
			operation.reopening?.reopeningRequestId ?? operation.progress.closureRequestId,
		);
	}),
	withTaskClosureLifecycleCancellationGuards: async (
		operations: TaskClosureOperation[],
		action: () => Promise<unknown>,
	) => {
		for (const operation of operations) {
			if (
				harness.cancelledLifecycleRequests.has(
					operation.reopening?.reopeningRequestId ?? operation.progress.closureRequestId,
				)
			)
				throw new Error("任务生命周期请求已取消");
		}
		return action();
	},
	writeTaskClosureAutomaticAttemptReceipt: vi.fn(async () => undefined),
	withTaskClosureLifecycleLocks: async (_workspaceId: string, _ids: string[], action: () => Promise<unknown>) =>
		await action(),
	writeTaskClosureOperation: async (operation: TaskClosureOperation) => {
		await harness.beforeOperationWrite?.(operation);
		harness.closureOperations.set(operation.progress.closureRequestId, structuredClone(operation));
	},
	readTaskClosureOperation: async (_identity: unknown, id: string) =>
		structuredClone(harness.closureOperations.get(id) ?? null),
	listTaskClosureOperations: async (identity?: { taskId: string }) =>
		structuredClone(
			[...harness.closureOperations.values()].filter(
				(op) => !identity || op.taskIdentity.taskId === identity.taskId,
			),
		),
	writeTaskClosureHistoryRecord: async (record: TaskClosureRecord) => {
		if (harness.historyWriteFailure) throw new Error("历史镜像写入中断");
		if (!harness.closureHistory.some((entry) => entry.closureRequestId === record.closureRequestId))
			harness.closureHistory.push(record);
	},
	readTaskClosureHistory: async () => ({
		records: harness.closureHistory,
		operations: [...harness.closureOperations.values()].map((op) => op.progress),
	}),
}));
// API 用例的 PID 来自会话端口桩，进程代际同样由端口桩提供；真实退出证明由监督器测试负责。
vi.mock("../../../src/task-command-execution/task-command-execution-supervisor", async (importOriginal) => ({
	...(await importOriginal<typeof ProcessSupervisor>()),
	readSystemBootIdentity: vi.fn(async () => "isolated-current-system-boot"),
	readProcessIdentity: vi.fn(async (pid: number) => ({ pid, startAndCommand: `isolated-process-generation-${pid}` })),
}));
vi.mock("../../../src/task-closure/task-closure-failure-recovery-evidence", () => ({
	readTaskClosureOwnedProcessExitEvidence: vi.fn(async () => []),
	readTaskClosureRecoveryEvidence: vi.fn(async () => ({
		fingerprint: harness.archiveFailure ?? "相关修复已经核验",
		prerequisiteSatisfied: !harness.archiveFailure,
		provesRelevantRepair: !harness.archiveFailure,
	})),
}));
vi.mock("../../../src/task-closure/task-closure-archive", () => ({
	reconcileTaskClosureVerifiedArchivePublication: vi.fn(async () => false),
	captureAndVerifyTaskClosureArchive: async () => {
		harness.callOrder.push("verifyRecoverableArchive");
		await harness.archiveWait;
		if (harness.archiveFailure) throw new Error(harness.archiveFailure);
		return {
			archiveDirectory: "/isolated-archive",
			headCommit: null,
			persistentHeadReference: null,
			verifiedAtEpochMs: 2,
			availability: "no_task_worktree",
			preservedFileCount: 0,
			selectedArtifactRelativePaths: [],
		};
	},
	restoreVerifiedTaskClosureArchive: async () => {
		harness.callOrder.push("restoreVerifiedArchive");
	},
}));
const publicationMocks = vi.hoisted(() => ({
	publicMainRef: vi.fn(async (): Promise<string | null> => null),
	assertNoPendingPublication: vi.fn(async () => undefined),
	getTaskWorkspacePathInfo: vi.fn(async () => ({ exists: false, path: "/isolated-source-worktree" })),
}));
vi.mock("../../../src/cross-device-sync/public-first", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	publicMainRef: publicationMocks.publicMainRef,
}));
vi.mock("../../../src/cross-device-sync/task-sync", () => ({
	assertNoPendingPublication: publicationMocks.assertNoPendingPublication,
}));
vi.mock("../../../src/workspace/task-worktree", () => ({
	getTaskWorkspacePathInfo: publicationMocks.getTaskWorkspacePathInfo,
}));

vi.mock("../../../src/state/backlog-task-project-transfer", () => ({
	recoverPendingBacklogTaskProjectTransfers: vi.fn(async () => undefined),
	transferNeverStartedBacklogTaskToProject: vi.fn(),
}));

vi.mock("../../../src/state/workspace-state.js", () => ({
	mutateWorkspaceState: async (
		cwd: string,
		taskMutationIntentWithResolvedActor: { taskMutationIntentKind: string },
		mutate: (
			state: unknown,
		) =>
			| { board: unknown; value: unknown; save?: boolean }
			| Promise<{ board: unknown; value: unknown; save?: boolean }>,
	) => {
		harness.capturedTaskMutationIntents.push(taskMutationIntentWithResolvedActor);
		const currentState = {
			repoPath: cwd,
			statePath: "/tmp/state",
			git: { currentBranch: "main", defaultBranch: "main", branches: [] },
			board: harness.workspaceState.board,
			sessions: harness.workspaceState.sessions,
			revision: 1,
		};
		const mutation = await mutate(currentState);
		if (mutation.save === false) {
			return { value: mutation.value, state: currentState, saved: false };
		}
		harness.workspaceState.board = mutation.board;
		if (taskMutationIntentWithResolvedActor.taskMutationIntentKind !== "task_closure_operation_progress_changed")
			harness.callOrder.push(`boardWrite:${taskMutationIntentWithResolvedActor.taskMutationIntentKind}`);
		return { value: mutation.value, state: { ...currentState, board: mutation.board }, saved: true };
	},
	loadPersistedWorkspaceStateById: vi.fn(async (workspaceId: string) => ({
		workspaceId,
		statePath: "/tmp/state",
		board: harness.workspaceState.board,
		sessions: harness.workspaceState.sessions,
		revision: 1,
	})),
	loadWorkspaceBoardById: vi.fn(async () => harness.workspaceState.board),
	loadWorkspaceContextById: async () => ({ repoPath: "/isolated/review-recovery" }),
}));

vi.mock("../../../src/state/discard-task-edit-drafts-for-tasks-removed-from-board.js", () => ({
	discardTaskEditDraftsForDeletedTasks: async (_workspaceId: string, taskIds: readonly string[]) => {
		harness.callOrder.push(`discardTaskEditDrafts:${taskIds.join(",")}`);
	},
}));

vi.mock("../../../src/state/antigravity-pending-fork-prompt", () => ({
	discardAntigravityForkPromptsForDeletedTasks: async (workspaceId: string, taskIds: readonly string[]) => {
		harness.callOrder.push(`discardAntigravityForkPrompts:${workspaceId}:${taskIds.join(",")}`);
	},
}));

vi.mock("../../../src/state/queued-task-prompt-delivery-store.js", () => ({
	discardQueuedTaskPromptDeliveriesForTasks: async (input: { taskIds: readonly string[] }) => {
		harness.callOrder.push(`discardQueuedTaskPromptDeliveries:${input.taskIds.join(",")}`);
		return { entriesByTaskId: {} };
	},
}));

vi.mock("../../../src/workspace/turn-checkpoints.js", () => ({
	deleteAllTaskTurnCheckpointRefs: async (input: { cwd: string; taskId: string }) => {
		harness.callOrder.push(`deleteAllTaskTurnCheckpointRefs:${input.cwd}:${input.taskId}`);
	},
}));

import { createTaskConversationSessionOperationStore } from "../../../src/task-conversation-sessions/task-conversation-session-operation-store";
import {
	createTaskCardActionApi,
	moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification,
} from "../../../src/trpc/task-card-action-api";
import { createTaskCardActionPerTaskCommandSerializer } from "../../../src/trpc/task-card-action-per-task-command-serializer";

const WORKSPACE_SCOPE = { workspaceId: "workspace-b", workspacePath: "/tmp/repo-b" };

const KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE: KanbanRequestOriginActorEvidence = {
	decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
	webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
};

// 空环境的 CLI 调用：声明头存在、行动者解析为「没有 task / 会话环境的 CLI 调用」，不触发任何 lookups。
const KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI: KanbanRequestOriginActorEvidence = {
	decodedCliActorClaimsRequestHeader: decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
		encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
			collectKanbanCliInvocationEnvironmentActorClaims({
				environment: {},
				invokingKanbanCliCodeVersion: "unit-test",
				invokingProcessWorkingDirectory: null,
			}),
		),
	),
};

function createCard(taskId: string, overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id: taskId,
		title: `title of ${taskId}`,
		prompt: `prompt of ${taskId}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

describe("多便签卡片动作", () => {
	it("串行写入保留并发创建，返回完整快照，重试不重复广播或推进任务时间", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("sticker-task")] }));
		const { api, broadcastRuntimeWorkspaceStateUpdated, runtimeApi } = createApiForTest();
		const create = (id: string) =>
			api.applyTaskStickerEntryMutation(
				WORKSPACE_SCOPE,
				{
					taskId: "sticker-task",
					expectedTaskIncarnationCreatedAtEpochMs: 1,
					mutation: { operation: "create", taskStickerEntryId: id, stickerText: `正文 ${id}` },
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			);
		await Promise.all([create("first"), create("second")]);
		const retry = await create("first");
		expect(retry.boardWasSaved).toBe(false);
		expect(
			retry.taskCardSnapshotAfterAction.taskCard.taskStickerEntries?.map((entry) => entry.taskStickerEntryId),
		).toEqual(["first", "second"]);
		expect(retry.taskCardSnapshotAfterAction.taskCard.updatedAt).toBe(1);
		expect(broadcastRuntimeWorkspaceStateUpdated).toHaveBeenCalledTimes(2);
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
	});
	it("任务删除后同 ID 重建拒绝旧请求", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("sticker-task", { createdAt: 2 })] }));
		const { api } = createApiForTest();
		await expect(
			api.applyTaskStickerEntryMutation(
				WORKSPACE_SCOPE,
				{
					taskId: "sticker-task",
					expectedTaskIncarnationCreatedAtEpochMs: 1,
					mutation: { operation: "create", taskStickerEntryId: "old", stickerText: "旧代际" },
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readBoard().columns[0]?.cards[0]?.taskStickerEntries).toBeUndefined();
	});
});

function createBoard(cardsByColumnId: Partial<Record<RuntimeBoardColumnId, RuntimeBoardCard[]>>): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: cardsByColumnId.backlog ?? [] },
			{ id: "in_progress", title: "In Progress", cards: cardsByColumnId.in_progress ?? [] },
			{ id: "review", title: "Review", cards: cardsByColumnId.review ?? [] },
			{ id: "validation", title: "Validation", cards: cardsByColumnId.validation ?? [] },
			{ id: "trash", title: "Done", cards: cardsByColumnId.trash ?? [] },
		],
	};
}

function createSummary(taskId: string, overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "awaiting_review",
		agentId: "claude",
		workspacePath: "/tmp/worktree",
		pid: 1234,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	};
}

function seedWorkspace(board: RuntimeBoardData, sessions: Record<string, RuntimeTaskSessionSummary> = {}): void {
	harness.workspaceState.board = board;
	harness.workspaceState.sessions = sessions;
}

function readBoard(): RuntimeBoardData {
	return harness.workspaceState.board as RuntimeBoardData;
}

describe("原生回合纠偏的服务端持久移列", () => {
	beforeEach(() => harness.readLatestAutomaticReviewPlacement.mockReset().mockResolvedValue(null));
	function createCorrectionInput() {
		const summary = createSummary("task-a", {
			agentId: "codex",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
			reviewReason: "hook",
			runtimeSessionIncarnationId: "current",
			agentResponseGenerationTurnSequence: 1,
			currentAgentProcessUserTurnIdleRetentionStarted: {
				stoppedAt: 200,
				signalConfidence: "harness_turn_complete",
				turnSequence: 1,
			},
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: 300,
				activityKind: "tool_activity",
				evidenceKind: "persisted_agent_transcript",
				nativeSessionId: "native",
				eventId: "codex:native:turn:tool",
			},
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: "native",
				transcriptPath: "/isolated/native.jsonl",
				observedAt: 1,
			},
			codexNativeSessionControlEndpoint: {
				workspaceId: "workspace-b",
				conversationSessionId: "task-a",
				runtimeSessionIncarnationId: "current",
				socketPath: "/isolated/native.sock",
			},
		});
		const observation: CodexNativeAgentTurnExecutionObservation = {
			workspaceId: "workspace-b",
			conversationSessionId: "task-a",
			runtimeSessionIncarnationId: "current",
			nativeSessionId: "native",
			nativeTurnId: "turn",
			nativeTurnStartedAtMs: 100,
			observedAtMs: 400,
			threadStatus: "active",
			nativeTurnStatus: "inProgress",
			activeFlags: [],
			canAcceptDirectInput: true,
			executionStatus: "running",
		};
		return {
			workspaceId: "workspace-b",
			summaryBeforeRead: structuredClone(summary),
			observation,
			getCurrentSummary: () => summary,
		};
	}
	it("无浏览器且没有新输入接受，也通过既有漏斗移回 In Progress；重试不重复落盘", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-a")] }));
		const input = createCorrectionInput();
		expect(await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(input)).toMatchObject({
			saved: true,
		});
		expect(readBoard().columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe("task-a");
		expect(harness.capturedTaskMutationIntents).toContainEqual(
			expect.objectContaining({
				taskMutationIntentKind: "codex_native_review_misclassification_restores_task_into_in_progress",
			}),
		);
		expect(await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(input)).toMatchObject({
			saved: false,
		});
	});
	it("浏览器晚落自动 Review 的更新时间晚于工具，仍按可信账本恢复；缺证保留锚点重试", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-a", { updatedAt: 350 })] }));
		const input = createCorrectionInput();
		expect(await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(input)).toMatchObject({
			saved: false,
			sessionCorrectionAllowed: false,
		});
		harness.readLatestAutomaticReviewPlacement.mockResolvedValueOnce(true);
		expect(await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(input)).toMatchObject({
			saved: true,
			sessionCorrectionAllowed: true,
		});
		expect(harness.readLatestAutomaticReviewPlacement).toHaveBeenLastCalledWith({
			workspaceId: "workspace-b",
			taskId: "task-a",
			taskIncarnationCreatedAtEpochMs: 1,
			taskCardUpdatedAtMs: 350,
			stoppedAtMs: 200,
		});
	});
	it("异步查询自动移列证据期间新 Stop 到达，仍在写锁内拒绝旧纠偏", async () => {
		const board = createBoard({ review: [createCard("task-a", { updatedAt: 350 })] });
		seedWorkspace(board);
		const input = createCorrectionInput();
		harness.readLatestAutomaticReviewPlacement.mockImplementationOnce(async () => {
			input.getCurrentSummary().lastHookAt = 401;
			return true;
		});
		expect(await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(input)).toMatchObject({
			saved: false,
			sessionCorrectionAllowed: false,
		});
		expect(readBoard()).toBe(board);
	});
	it.each(["validation", "trash", "in_progress"] as const)("保留 %s 中的手动阶段调整", async (columnId) => {
		seedWorkspace(createBoard({ [columnId]: [createCard("task-a")] }));
		expect(
			await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(createCorrectionInput()),
		).toMatchObject({ saved: false });
	});
	it.each<Partial<RuntimeBoardCard>>([
		{ updatedAt: 301 },
		{ mainTaskConversationSessionId: "new-main" },
		{ createdAt: 2 },
		{ taskShelvingState: { isShelved: true, lastChangedAt: 10 } },
		{ taskShelvingState: { isShelved: false, lastChangedAt: 350 } },
	])("不覆盖新修改、换绑、同号新卡或搁置历史 %j", async (overrides) => {
		const board = createBoard({ review: [createCard("task-a", overrides)] });
		seedWorkspace(board);
		expect(
			await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(createCorrectionInput()),
		).toMatchObject({ saved: false });
		expect(readBoard()).toBe(board);
	});
	it("写锁内复核当前 incarnation 与原始 Stop，拒绝晚到核验", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-a")] }));
		const input = createCorrectionInput();
		input.getCurrentSummary().runtimeSessionIncarnationId = "new-process";
		expect(await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(input)).toMatchObject({
			saved: false,
		});
	});
	it("park 与交接 hold 不自动移卡", async () => {
		for (const parked of [true, false]) {
			seedWorkspace(createBoard({ review: [createCard("task-a")] }));
			const input = createCorrectionInput();
			const current = input.getCurrentSummary();
			if (parked) current.awaitingDispatchedBackgroundWork = { sinceMs: 250 };
			else
				current.taskConversationSessionMetadata = {
					workspaceTaskId: "task-a",
					taskConversationSessionRole: "main",
					taskConversationSessionContextSource: "started_from_scratch",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
					taskAutomationSuspendedForMainSessionHandover: true,
				};
			input.summaryBeforeRead = structuredClone(current);
			expect(await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification(input)).toMatchObject({
				saved: false,
			});
		}
	});
});

function readColumnTaskIds(columnId: RuntimeBoardColumnId): string[] {
	return (
		readBoard()
			.columns.find((column) => column.id === columnId)
			?.cards.map((card) => card.id) ?? []
	);
}

function readCapturedTaskMutationIntents(): TaskMutationIntentWithResolvedActor[] {
	return harness.capturedTaskMutationIntents as TaskMutationIntentWithResolvedActor[];
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

function createApiForTest(
	options: {
		findInitiativeById?: Parameters<typeof createTaskCardActionApi>[0]["findInitiativeById"];
		postDeployVerificationDoneEntryGate?: Parameters<
			typeof createTaskCardActionApi
		>[0]["postDeployVerificationDoneEntryGate"];
	} = {},
) {
	const liveTaskSessionSummaryByTaskId = new Map<string, RuntimeTaskSessionSummary>();
	const startTaskSessionRequests: RuntimeTaskSessionStartRequest[] = [];
	const runtimeApi = {
		startTaskSession: vi.fn(
			async (
				_scope: unknown,
				request: RuntimeTaskSessionStartRequest,
				_beforeAgentProcessLaunch?: (
					launchingSummary: RuntimeTaskSessionSummary,
					launchContext?: { startupPromptTextAsHandedToAgent?: string; beforeNativeForkPreparation?: boolean },
				) => Promise<void>,
			) => {
				harness.callOrder.push(`startTaskSession:${request.taskId}`);
				startTaskSessionRequests.push(request);
				const summary = createSummary(request.taskId, { state: "running", reviewReason: null });
				liveTaskSessionSummaryByTaskId.set(request.taskId, summary);
				return { ok: true, summary } as { ok: boolean; summary: RuntimeTaskSessionSummary | null; error?: string };
			},
		),
		stopTaskSession: vi.fn(async (_scope: unknown, request: { taskId: string }) => {
			harness.callOrder.push(`stopTaskSession:${request.taskId}`);
			return { ok: true, summary: null };
		}),
		transitionTaskToReview: vi.fn(async (_scope: unknown, request: { taskId: string }) => {
			harness.callOrder.push(`transitionTaskToReview:${request.taskId}`);
			return { ok: true, summary: createSummary(request.taskId) } as {
				ok: boolean;
				summary: RuntimeTaskSessionSummary | null;
				error?: string;
			};
		}),
	};
	const workspaceApi = {
		ensureWorktree: vi.fn(async (_scope: unknown, request: { taskId: string; baseRef: string }) => {
			harness.callOrder.push(`ensureWorktree:${request.taskId}`);
			return {
				ok: true as const,
				path: `/tmp/worktrees/${request.taskId}`,
				baseRef: request.baseRef,
				baseCommit: "abc",
			};
		}),
		deleteWorktree: vi.fn(async (_scope: unknown, request: { taskId: string; worktreeMode?: string }) => {
			harness.callOrder.push(`deleteWorktree:${request.taskId}:${request.worktreeMode ?? "unspecified"}`);
			return { ok: true, removed: true };
		}),
	};
	const broadcastRuntimeWorkspaceStateUpdated = vi.fn();
	const broadcastRuntimeProjectsUpdated = vi.fn();
	const onQueuedTaskPromptDeliveriesDiscardedForPermanentlyDeletedTaskCards = vi.fn(() => {
		harness.callOrder.push("notifyQueuedTaskPromptDeliveryDispatcher");
	});
	const api = createTaskCardActionApi({
		loadScopedRuntimeConfig: async () => ({ selectedAgentId: "codex" }),
		kanbanActorResolutionLookups: {
			findWorkspaceIdByRepositoryPathForActorResolution: async () => WORKSPACE_SCOPE.workspaceId,
			findKanbanBoardCardIncarnationForActorResolution: async (_workspaceId, taskId) => {
				const card = readBoard()
					.columns.flatMap((column) => column.cards)
					.find((card) => card.id === taskId);
				return card
					? {
							taskIncarnationCreatedAtEpochMs: card.createdAt,
							workspaceRepositoryPath: WORKSPACE_SCOPE.workspacePath,
						}
					: null;
			},
		},
		runtimeApi: runtimeApi as unknown as Parameters<typeof createTaskCardActionApi>[0]["runtimeApi"],
		workspaceApi: workspaceApi as unknown as Parameters<typeof createTaskCardActionApi>[0]["workspaceApi"],
		broadcastRuntimeWorkspaceStateUpdated,
		broadcastRuntimeProjectsUpdated,
		findInitiativeById: options.findInitiativeById,
		findTaskSessionSummaryLiveInRuntimeProcessMemory: (_workspaceId, taskId) =>
			liveTaskSessionSummaryByTaskId.get(taskId) ?? null,
		listTaskSessionSummariesLiveInRuntimeProcessMemory: () => [...liveTaskSessionSummaryByTaskId.values()],
		taskCardActionPerTaskCommandSerializer: createTaskCardActionPerTaskCommandSerializer(),
		onQueuedTaskPromptDeliveriesDiscardedForPermanentlyDeletedTaskCards,
		...(options.postDeployVerificationDoneEntryGate
			? { postDeployVerificationDoneEntryGate: options.postDeployVerificationDoneEntryGate }
			: {}),
	});
	return {
		api,
		runtimeApi,
		workspaceApi,
		liveTaskSessionSummaryByTaskId,
		startTaskSessionRequests,
		broadcastRuntimeWorkspaceStateUpdated,
		broadcastRuntimeProjectsUpdated,
		onQueuedTaskPromptDeliveriesDiscardedForPermanentlyDeletedTaskCards,
	};
}

beforeEach(() => {
	harness.callOrder.length = 0;
	harness.closureOperations.clear();
	harness.closureHistory.length = 0;
	harness.archiveFailure = null;
	harness.archiveWait = null;
	harness.beforeOperationWrite = null;
	harness.cancelledLifecycleRequests.clear();
	harness.historyWriteFailure = false;
	harness.capturedTaskMutationIntents.length = 0;
	seedWorkspace(createBoard({}));
});

describe("taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress", () => {
	it("先移列到 in_progress（落盘并广播）→ ensure worktree → 用卡片全字段起会话", async () => {
		seedWorkspace(
			createBoard({
				backlog: [
					createCard("task-a", {
						images: [{ id: "image-1", data: "aGVsbG8=", mimeType: "image/png" }],
						taskConversationMode: "exploratory",
						terminalAgentModelOverrideSettings: { agentId: "claude", modelId: "opus" },
						worktreeMode: "branch",
					}),
				],
				in_progress: [createCard("task-existing")],
			}),
		);
		const { api, startTaskSessionRequests, broadcastRuntimeWorkspaceStateUpdated, broadcastRuntimeProjectsUpdated } =
			createApiForTest();

		const response = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{
				taskId: "task-a",
				boardMutationInitiator: "web_ui_user_gesture",
				agentTerminalGeometryForTaskSessionSpawn: { cols: 132, rows: 40 },
				insertAtIndexWithinInProgressBoardColumn: 1,
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(harness.callOrder).toEqual([
			"boardWrite:web_ui_task_card_action_start_agent_session_moving_into_in_progress",
			"ensureWorktree:task-a",
			"startTaskSession:task-a",
		]);
		// 拖放落点被保留（列里原有一张卡，落在它下面）。
		expect(readColumnTaskIds("in_progress")).toEqual(["task-existing", "task-a"]);
		expect(response).toMatchObject({
			boardColumnIdOfTaskCardBeforeAction: "backlog",
			taskCardWasMovedIntoInProgressColumnByThisAction: true,
			agentSessionStartOutcome: "agent_session_started",
			agentSessionStartFailureMessage: null,
			taskCardSnapshotAfterAction: {
				boardColumnIdContainingTaskCard: "in_progress",
				taskSessionSummaryLiveInRuntimeProcessMemory: { taskId: "task-a", state: "running" },
			},
		});
		// CLI 旧映射漏掉的字段：附图、会话模式、终端 agent 模型覆盖；外加浏览器给的 PTY 几何。
		expect(startTaskSessionRequests[0]).toMatchObject({
			taskId: "task-a",
			prompt: "prompt of task-a",
			images: [{ id: "image-1" }],
			taskConversationMode: "exploratory",
			terminalAgentModelOverrideSettings: { agentId: "claude", modelId: "opus" },
			worktreeMode: "branch",
			cols: 132,
			rows: 40,
		});
		expect(broadcastRuntimeWorkspaceStateUpdated).toHaveBeenCalledWith("workspace-b", "/tmp/repo-b");
		expect(broadcastRuntimeProjectsUpdated).toHaveBeenCalledWith("workspace-b");
	});

	it("会话启动失败 / worktree 准备失败时卡留在 in_progress，失败如实回传而不抛错", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("task-a"), createCard("task-b")] }));
		const { api, runtimeApi, workspaceApi } = createApiForTest();
		runtimeApi.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "spawn exploded" });
		workspaceApi.ensureWorktree.mockResolvedValueOnce({
			ok: true,
			path: "/tmp/worktrees/task-a",
			baseRef: "main",
			baseCommit: "abc",
		});
		const startFailure = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		workspaceApi.ensureWorktree.mockResolvedValueOnce({
			ok: false,
			path: null,
			baseRef: "main",
			baseCommit: null,
			error: "lock wait timed out",
		} as never);
		const ensureFailure = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-b" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(startFailure).toMatchObject({
			agentSessionStartOutcome: "agent_session_start_failed",
			agentSessionStartFailureMessage: "spawn exploded",
			taskCardSnapshotAfterAction: { boardColumnIdContainingTaskCard: "in_progress" },
		});
		expect(ensureFailure).toMatchObject({
			agentSessionStartOutcome: "task_worktree_ensure_failed",
			agentSessionStartFailureMessage: "lock wait timed out",
		});
		expect(readColumnTaskIds("in_progress").sort()).toEqual(["task-a", "task-b"]);
		expect(readColumnTaskIds("backlog")).toEqual([]);
		expect(harness.callOrder).not.toContain("startTaskSession:task-b");
	});

	it("双击开始：两条命令按卡串行，第二条看到会话已在 agent 回合，不重复起会话也不重复写盘", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("task-a")] }));
		const { api, runtimeApi, liveTaskSessionSummaryByTaskId } = createApiForTest();
		const firstStartReleased = createDeferred<void>();
		runtimeApi.startTaskSession.mockImplementationOnce(async (_scope, request) => {
			harness.callOrder.push(`startTaskSession:${request.taskId}`);
			await firstStartReleased.promise;
			const summary = createSummary(request.taskId, { state: "running", reviewReason: null });
			liveTaskSessionSummaryByTaskId.set(request.taskId, summary);
			return { ok: true, summary };
		});

		const firstStart = api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		const secondStart = api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		await vi.waitFor(() => expect(harness.callOrder).toContain("startTaskSession:task-a"));
		// 第一条还卡在起会话时，第二条连 board 都还没碰。
		expect(harness.capturedTaskMutationIntents).toHaveLength(1);
		firstStartReleased.resolve();

		const [firstResponse, secondResponse] = await Promise.all([firstStart, secondStart]);
		expect(firstResponse.agentSessionStartOutcome).toBe("agent_session_started");
		expect(secondResponse).toMatchObject({
			agentSessionStartOutcome: "agent_session_already_in_agent_turn_so_start_was_skipped",
			taskCardWasMovedIntoInProgressColumnByThisAction: false,
			boardColumnIdOfTaskCardBeforeAction: "in_progress",
		});
		expect(runtimeApi.startTaskSession).toHaveBeenCalledTimes(1);
		expect(harness.callOrder.filter((entry) => entry.startsWith("boardWrite:"))).toHaveLength(1);
	});

	it("去重只采信 runtime 内存摘要：重启后未加载项目的持久化摘要仍声称 agent 回合，start 不跳过，而是按既往对话拒绝全新开局", async () => {
		// sessions.json 里是重启前的快照（agent 回合、带 pid），而本 runtime 还没加载这个项目：内存查询为 null。
		// 盘上的 agent 回合不能当去重依据（进程已随旧 runtime 消失），但它证明这张卡有过对话：不能用 Initial Prompt 重开。
		seedWorkspace(createBoard({ in_progress: [createCard("task-a")] }), {
			"task-a": createSummary("task-a", { state: "running", reviewReason: null, pid: 4242 }),
		});
		const { api, runtimeApi, workspaceApi } = createApiForTest();

		const response = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
		expect(workspaceApi.ensureWorktree).not.toHaveBeenCalled();
		expect(response).toMatchObject({
			agentSessionStartOutcome: "agent_session_has_prior_conversation_so_fresh_start_was_refused",
			taskCardWasMovedIntoInProgressColumnByThisAction: false,
			taskCardSnapshotAfterAction: {
				taskSessionSummaryPersistedInWorkspaceSessionsFile: { taskId: "task-a", state: "running", pid: 4242 },
			},
		});
		expect(response.agentSessionStartFailureMessage).toContain("kanban task resume --task-id task-a");
	});

	it("731ea 复现：认领导入、记录着原生身份的空闲主会话，start 不再以 Initial Prompt 全新开局", async () => {
		// 认领导入的摘要形状：有 agent 与原生身份，没有本机进程、启动时间与运行代际（e3357 / b9b3ffe9）。
		seedWorkspace(createBoard({ in_progress: [createCard("task-a", { startInPlanMode: true })] }), {
			"task-a": createSummary("task-a", {
				state: "idle",
				pid: null,
				startedAt: null,
				lastOutputAt: null,
				reviewReason: null,
				runtimeSessionIncarnationId: null,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId: "imported-native-session",
					transcriptPath: "/isolated/imported-native-session.jsonl",
					observedAt: 1,
				},
			}),
		});
		const { api, runtimeApi, workspaceApi } = createApiForTest();

		const response = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
		expect(workspaceApi.ensureWorktree).not.toHaveBeenCalled();
		expect(response.agentSessionStartOutcome).toBe("agent_session_has_prior_conversation_so_fresh_start_was_refused");
		expect(response.agentSessionStartFailureMessage).toContain("imported-native-session");
	});

	it("显式 discardPriorAgentConversationAndStartFresh：越过既往对话的拒绝，以 Initial Prompt 全新开局", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-a", { startInPlanMode: true })] }), {
			"task-a": createSummary("task-a", { state: "idle", pid: null, reviewReason: null }),
		});
		const { api, startTaskSessionRequests } = createApiForTest();

		const response = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a", discardPriorAgentConversationAndStartFresh: true },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(response.agentSessionStartOutcome).toBe("agent_session_started");
		expect(startTaskSessionRequests[0]).toMatchObject({ prompt: "prompt of task-a", startInPlanMode: true });
		expect(startTaskSessionRequests[0]?.priorAgentConversationResumption).toBeUndefined();
	});

	it("in_progress 卡只有从没启动过的占位摘要时照常开局；卡上记着启动成功过就拒绝", async () => {
		const placeholder = (taskId: string) =>
			createSummary(taskId, {
				state: "idle",
				agentId: null,
				workspacePath: null,
				pid: null,
				startedAt: null,
				lastOutputAt: null,
				reviewReason: null,
			});
		seedWorkspace(
			createBoard({
				in_progress: [
					createCard("task-never"),
					createCard("task-launched", { mostRecentlyLaunchedAgentSessionAgentId: "claude" }),
				],
			}),
			{ "task-never": placeholder("task-never"), "task-launched": placeholder("task-launched") },
		);
		const { api, startTaskSessionRequests } = createApiForTest();

		const never = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-never" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		const launched = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-launched" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(never.agentSessionStartOutcome).toBe("agent_session_started");
		expect(startTaskSessionRequests.map((request) => request.taskId)).toEqual(["task-never"]);
		expect(startTaskSessionRequests[0]).toMatchObject({ prompt: "prompt of task-never" });
		expect(launched.agentSessionStartOutcome).toBe("agent_session_has_prior_conversation_so_fresh_start_was_refused");
	});

	it("首次 spawn 就失败的卡（摘要带 agent 与目录、无启动时间与原生身份）：修好环境后 start 照常以 Initial Prompt 重试", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-a")] }), {
			"task-a": createSummary("task-a", {
				state: "failed",
				pid: null,
				startedAt: null,
				lastOutputAt: null,
				reviewReason: "error",
			}),
		});
		const { api, startTaskSessionRequests } = createApiForTest();

		const response = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(response.agentSessionStartOutcome).toBe("agent_session_started");
		expect(startTaskSessionRequests[0]).toMatchObject({ prompt: "prompt of task-a" });
		expect(startTaskSessionRequests[0]?.priorAgentConversationResumption).toBeUndefined();
	});

	it("认领 fallback 卡：随卡迁来的来源启动记录不挡开局（界面挂过终端、只有占位摘要时也一样）", async () => {
		seedWorkspace(
			createBoard({
				in_progress: [
					createCard("task-a", {
						mostRecentlyLaunchedAgentSessionAgentId: "claude",
						taskPeerInstanceOwnershipTransfer: {
							role: "claimed_from_peer_instance",
							claimId: "claim-1",
							sourcePeerInstance: { persistentKanbanInstanceId: "source", displayName: "M2" },
							sourceTask: { workspaceId: "w", taskId: "task-a", taskIncarnationCreatedAtEpochMs: 1 },
							phase: "active",
							claimInitiator: { initiatorKind: "unidentified_local_client" },
							lastChangedAtEpochMs: 1,
							mainSessionContinuation: "fresh_session",
						},
					}),
				],
			}),
			{
				"task-a": createSummary("task-a", {
					state: "idle",
					agentId: null,
					workspacePath: null,
					pid: null,
					startedAt: null,
					lastOutputAt: null,
					reviewReason: null,
				}),
			},
		);
		const { api, startTaskSessionRequests } = createApiForTest();

		const response = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(response.agentSessionStartOutcome).toBe("agent_session_started");
		expect(startTaskSessionRequests[0]).toMatchObject({ prompt: "prompt of task-a" });
	});

	it("显式放弃旧对话：主会话还活着（等审查）或卡交接过主会话时拒绝，不起会话", async () => {
		seedWorkspace(
			createBoard({
				in_progress: [
					createCard("task-live"),
					createCard("task-handed-over", { mainTaskConversationSessionId: "task-conversation-session-x" }),
				],
			}),
			{ "task-handed-over": createSummary("task-handed-over", { state: "idle", pid: null, reviewReason: null }) },
		);
		const { api, runtimeApi, liveTaskSessionSummaryByTaskId } = createApiForTest();
		liveTaskSessionSummaryByTaskId.set("task-live", createSummary("task-live", { state: "awaiting_review" }));

		await expect(
			api.startTaskCardAgentSessionMovingItIntoInProgress(
				WORKSPACE_SCOPE,
				{ taskId: "task-live", discardPriorAgentConversationAndStartFresh: true },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("还在运行") });
		await expect(
			api.startTaskCardAgentSessionMovingItIntoInProgress(
				WORKSPACE_SCOPE,
				{ taskId: "task-handed-over", discardPriorAgentConversationAndStartFresh: true },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("交接过主会话") });
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
	});

	it("内存摘要在 agent 回合时照旧跳过启动，不 ensure、不起会话", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-a")] }));
		const { api, runtimeApi, workspaceApi, liveTaskSessionSummaryByTaskId } = createApiForTest();
		liveTaskSessionSummaryByTaskId.set("task-a", createSummary("task-a", { state: "running", reviewReason: null }));

		const response = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(response.agentSessionStartOutcome).toBe("agent_session_already_in_agent_turn_so_start_was_skipped");
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
		expect(workspaceApi.ensureWorktree).not.toHaveBeenCalled();
	});

	it("Antigravity 原生 fork 前置复核只做只读校验，不提前落盘 launching/agentProcessLaunchMayHaveBegunAtEpochMs，fork 期取消不会卡进 waiting_for_evidence", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("task-agy-fork")] }));
		const readinessRecord = {
			workspaceId: WORKSPACE_SCOPE.workspaceId,
			workspacePath: WORKSPACE_SCOPE.workspacePath,
			taskId: "task-agy-fork",
			taskIncarnationCreatedAtEpochMs: 1,
			previousWorkspaceIds: [],
			acceptedAtEpochMs: 1,
			startRequested: true,
			launchingSessionSnapshot: null,
			initialPromptSha256: null,
			handedInitialPromptSha256: null,
			agentProcessLaunchMayHaveBegunAtEpochMs: null as number | null,
			agentProcessLaunchConfirmedAtEpochMs: undefined as number | undefined,
			review: {
				operationId: "op-agy-fork",
				phase: "ready_to_start" as string,
				summary: "已就绪",
			},
		};
		readinessMocks.prepareBacklogTaskStartReadiness.mockResolvedValueOnce({
			canStart: true,
			record: readinessRecord,
			report: null,
		});
		readinessMocks.assertBacklogTaskStartInputStillCurrent.mockClear();
		readinessMocks.assertBacklogTaskStartNotStoppedAtLaunchBoundary.mockClear();
		readinessMocks.assertBacklogTaskReadinessReportStillCurrent.mockClear();
		readinessMocks.writeBacklogTaskStartReadinessOperation.mockClear();

		const { api, runtimeApi } = createApiForTest();
		const innerBeforeAgentProcessLaunch = vi.fn(async () => undefined);
		runtimeApi.startTaskSession.mockImplementationOnce(async (_scope, _input, beforeAgentProcessLaunch) => {
			vi.mocked(loadPersistedWorkspaceStateById).mockClear();
			vi.mocked(loadWorkspaceBoardById).mockClear();
			await beforeAgentProcessLaunch?.(
				createSummary("task-agy-fork", {
					agentId: "antigravity",
					workspacePath: "/tmp/worktrees/task-agy-fork",
					pid: null,
					startedAt: null,
				}),
				{
					startupPromptTextAsHandedToAgent: "prompt of task-agy-fork",
					beforeNativeForkPreparation: true,
				},
			);
			// 准备前与 Stop 门禁分别读取新看板，不附带解析全量会话。
			expect(loadWorkspaceBoardById).toHaveBeenCalledTimes(2);
			expect(loadPersistedWorkspaceStateById).not.toHaveBeenCalled();
			// 在 fork 准备期尚未写入 launching / agentProcessLaunchMayHaveBegunAtEpochMs，也未触发创建提交的 inner 门禁
			expect(readinessRecord.review.phase).toBe("ready_to_start");
			expect(readinessRecord.agentProcessLaunchMayHaveBegunAtEpochMs).toBeNull();
			expect(innerBeforeAgentProcessLaunch).not.toHaveBeenCalled();
			expect(readinessMocks.writeBacklogTaskStartReadinessOperation).not.toHaveBeenCalled();
			expect(readinessMocks.assertBacklogTaskStartInputStillCurrent).toHaveBeenCalledTimes(1);
			expect(readinessMocks.assertBacklogTaskStartNotStoppedAtLaunchBoundary).toHaveBeenCalledTimes(1);
			// 模拟在 session/fork 执行期间被显式 Stop 取消（后续复核将 phase 收敛到 stopped）
			readinessMocks.assertBacklogTaskReadinessReportStillCurrent.mockImplementationOnce(async () => {
				readinessRecord.review.phase = "stopped";
				readinessRecord.startRequested = false;
				throw new Error("用户已 Stop，原启动意图已撤销。");
			});
			return {
				ok: false,
				summary: createSummary("task-agy-fork", { pid: null, startedAt: null }),
				error: "用户已停止待启动的会话。",
			};
		});

		const response = await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-agy-fork" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			innerBeforeAgentProcessLaunch,
		);

		expect(response.agentSessionStartOutcome).toBe("agent_session_start_failed");
		expect(readinessRecord.agentProcessLaunchMayHaveBegunAtEpochMs).toBeNull();
		expect(readinessRecord.review.phase).toBe("stopped");
		expect(readinessRecord.startRequested).toBe(false);
		expect(innerBeforeAgentProcessLaunch).not.toHaveBeenCalled();
	});

	it("只收 backlog / in_progress 的卡；卡不存在时 NOT_FOUND 文案与迁移前 CLI 一致", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-r")] }));
		const { api, runtimeApi } = createApiForTest();

		await expect(
			api.startTaskCardAgentSessionMovingItIntoInProgress(
				WORKSPACE_SCOPE,
				{ taskId: "task-r" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: 'Task "task-r" is in "review" and can only be started from backlog or in_progress.',
		});
		await expect(
			api.startTaskCardAgentSessionMovingItIntoInProgress(
				WORKSPACE_SCOPE,
				{ taskId: "nope1" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND", message: 'Task "nope1" was not found in workspace /tmp/repo-b.' });
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
	});
});

describe("taskCardAction.resumeTaskCardMainAgentSessionWithoutResendingPrompt", () => {
	const importedSummary = (taskId: string) =>
		createSummary(taskId, {
			state: "idle",
			pid: null,
			startedAt: null,
			lastOutputAt: null,
			reviewReason: null,
			runtimeSessionIncarnationId: null,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: "imported-native-session",
				transcriptPath: "/isolated/imported-native-session.jsonl",
				observedAt: 1,
			},
		});

	it("按记录的原生身份续接：不重投 Initial Prompt、不带 Plan 起步、不移列、不写看板", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-a", { startInPlanMode: true })] }), {
			"task-a": importedSummary("task-a"),
		});
		const { api, runtimeApi, startTaskSessionRequests } = createApiForTest();
		// 续接后的摘要才是实际续上的那段（Claude 预检可能沿 continued-in 链改钉身份）。
		runtimeApi.startTaskSession.mockImplementationOnce(
			async (_scope: unknown, request: RuntimeTaskSessionStartRequest) => {
				harness.callOrder.push(`startTaskSession:${request.taskId}`);
				startTaskSessionRequests.push(request);
				return {
					ok: true,
					summary: createSummary(request.taskId, {
						state: "running",
						reviewReason: null,
						agentNativeConversationSessionIdentity: {
							sourceAgentId: "claude",
							nativeSessionId: "continued-in-native-session",
							transcriptPath: "/isolated/continued-in-native-session.jsonl",
							observedAt: 2,
						},
					}),
				};
			},
		);

		const response = await api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, {
			taskId: "task-a",
			agentTerminalGeometryForTaskSessionSpawn: { cols: 120, rows: 30 },
		});

		expect(harness.callOrder).toEqual(["ensureWorktree:task-a", "startTaskSession:task-a"]);
		expect(startTaskSessionRequests[0]).toMatchObject({
			taskId: "task-a",
			prompt: "",
			images: undefined,
			startInPlanMode: undefined,
			priorAgentConversationResumption: { resumptionCause: "explicit_task_main_agent_session_resume" },
			cols: 120,
			rows: 30,
		});
		expect(response).toMatchObject({
			boardColumnIdContainingTaskCard: "review",
			mainAgentSessionResumeOutcome: "agent_session_resumed",
			mainAgentSessionResumeFailureMessage: null,
			resumedNativeConversationSessionId: "continued-in-native-session",
			resumedAgentSessionSummary: { taskId: "task-a", state: "running" },
		});
		expect(readColumnTaskIds("review")).toEqual(["task-a"]);
	});

	it("主会话进程仍在跑：不停、不重启", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-a")] }));
		const { api, runtimeApi, liveTaskSessionSummaryByTaskId } = createApiForTest();
		liveTaskSessionSummaryByTaskId.set("task-a", createSummary("task-a", { state: "awaiting_review" }));

		const response = await api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, {
			taskId: "task-a",
		});

		expect(response.mainAgentSessionResumeOutcome).toBe("agent_session_already_running");
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
		expect(runtimeApi.stopTaskSession).not.toHaveBeenCalled();
	});

	it("从没成功启动过的主会话：拒绝，不以全新执行冒充续接", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-a")] }));
		const { api, runtimeApi, workspaceApi } = createApiForTest();

		const response = await api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, {
			taskId: "task-a",
		});

		expect(response).toMatchObject({
			mainAgentSessionResumeOutcome: "no_prior_agent_conversation_to_resume",
			resumedNativeConversationSessionId: null,
		});
		expect(response.mainAgentSessionResumeFailureMessage).toContain("kanban task start --task-id task-a");
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
		expect(workspaceApi.ensureWorktree).not.toHaveBeenCalled();
	});

	it("显式 Stop 仍有效：拒绝；启动前才到达的 Stop 同样中止启动", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-a")] }), { "task-a": importedSummary("task-a") });
		const store = createTaskConversationSessionOperationStore();
		const { api, runtimeApi } = createApiForTest();
		try {
			await store.recordExplicitStopMarkers(WORKSPACE_SCOPE, ["task-a"]);
			const stopped = await api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, {
				taskId: "task-a",
			});
			expect(stopped.mainAgentSessionResumeOutcome).toBe("agent_session_explicitly_stopped_by_user");
			expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();

			await store.clearExplicitStopMarker(WORKSPACE_SCOPE, "task-a");
			runtimeApi.startTaskSession.mockImplementationOnce(
				async (_scope: unknown, _request: RuntimeTaskSessionStartRequest, ...rest: unknown[]) => {
					await store.recordExplicitStopMarkers(WORKSPACE_SCOPE, ["task-a"]);
					await (rest[0] as () => Promise<void>)();
					return { ok: true, summary: createSummary("task-a") };
				},
			);
			const stoppedWhileLaunching = await api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, {
				taskId: "task-a",
			});
			expect(stoppedWhileLaunching.mainAgentSessionResumeOutcome).toBe("agent_session_explicitly_stopped_by_user");
		} finally {
			await store.clearExplicitStopMarker(WORKSPACE_SCOPE, "task-a");
		}
	});

	it("续接失败如实回传；Done 卡与不存在的卡拒绝", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-a")], trash: [createCard("task-done")] }), {
			"task-a": importedSummary("task-a"),
			"task-done": importedSummary("task-done"),
		});
		const { api, runtimeApi } = createApiForTest();
		runtimeApi.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "resume exploded" });

		expect(
			await api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, { taskId: "task-a" }),
		).toMatchObject({
			mainAgentSessionResumeOutcome: "agent_session_resume_failed",
			mainAgentSessionResumeFailureMessage: "resume exploded",
			// 没续接成就不报续上的 id。
			resumedNativeConversationSessionId: null,
		});
		await expect(
			api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, { taskId: "task-done" }),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		await expect(
			api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, { taskId: "nope1" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("taskCardAction.resumeTaskCardMainAgentSessionWithoutResendingPrompt 的门禁与 agent 兜底", () => {
	it("Backlog、搁置中、主会话交接暂停中的卡拒绝续接，不起会话", async () => {
		const withConversation = (taskId: string) =>
			createSummary(taskId, { state: "idle", pid: null, reviewReason: null });
		seedWorkspace(
			createBoard({
				backlog: [createCard("task-backlog")],
				in_progress: [
					createCard("task-shelved", { taskShelvingState: { isShelved: true, lastChangedAt: 1 } }),
					createCard("task-handover", {
						taskMainSessionHandover: {
							status: "awaiting_user_message",
						} as unknown as RuntimeBoardCard["taskMainSessionHandover"],
					}),
				],
			}),
			{
				"task-backlog": withConversation("task-backlog"),
				"task-shelved": withConversation("task-shelved"),
				"task-handover": withConversation("task-handover"),
			},
		);
		const { api, runtimeApi, workspaceApi } = createApiForTest();

		for (const [taskId, phrase] of [
			["task-backlog", "Backlog"],
			["task-shelved", "搁置"],
			["task-handover", "交接主会话"],
		] as const)
			await expect(
				api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, { taskId }),
			).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining(phrase) });
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
		expect(workspaceApi.ensureWorktree).not.toHaveBeenCalled();
	});

	it("摘要退化成占位、卡上记着上一次实际运行的 agent：按它续接，不落到卡片意图或项目默认", async () => {
		seedWorkspace(
			createBoard({ in_progress: [createCard("task-a", { mostRecentlyLaunchedAgentSessionAgentId: "codex" })] }),
			{
				"task-a": createSummary("task-a", {
					state: "idle",
					agentId: null,
					workspacePath: null,
					pid: null,
					startedAt: null,
					lastOutputAt: null,
					reviewReason: null,
				}),
			},
		);
		const { api, startTaskSessionRequests } = createApiForTest();

		const response = await api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, {
			taskId: "task-a",
		});

		expect(response.mainAgentSessionResumeOutcome).toBe("agent_session_resumed");
		expect(startTaskSessionRequests[0]).toMatchObject({ agentId: "codex", prompt: "" });
	});

	it("首次 spawn 就失败的主会话没有可续接的对话：拒绝并指向 start", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-a")] }), {
			"task-a": createSummary("task-a", {
				state: "failed",
				pid: null,
				startedAt: null,
				lastOutputAt: null,
				reviewReason: "error",
			}),
		});
		const { api, runtimeApi } = createApiForTest();

		const response = await api.resumeTaskCardMainAgentSessionWithoutResendingPrompt(WORKSPACE_SCOPE, {
			taskId: "task-a",
		});

		expect(response.mainAgentSessionResumeOutcome).toBe("no_prior_agent_conversation_to_resume");
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
	});
});

describe("taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree", () => {
	it.each([
		"web_ui_client_automation_auto_review_commit_mode_completion",
		"web_ui_client_automation_auto_review_pull_request_mode_completion",
	] as const)("拒绝旧网页的 %s，不归档、停会话或移动卡片", async (boardMutationInitiator) => {
		seedWorkspace(
			createBoard({ review: [createCard("release-task", { baseRef: "release/test", autoReviewEnabled: true })] }),
		);
		const { api, workspaceApi } = createApiForTest();
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{ taskId: "release-task", boardMutationInitiator },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toThrow("自动评审已退役");
		expect(readColumnTaskIds("review")).toEqual(["release-task"]);
		expect(workspaceApi.deleteWorktree).not.toHaveBeenCalled();
	});
	it("Remote-first 手动结案在归档与移动之前拒绝仍有待发布提交的任务", async () => {
		seedWorkspace(createBoard({ review: [createCard("pending")] }));
		const { api } = createApiForTest();
		publicationMocks.publicMainRef.mockResolvedValueOnce("public-ref");
		publicationMocks.getTaskWorkspacePathInfo.mockResolvedValueOnce({
			exists: true,
			path: "/isolated-source-worktree",
		});
		publicationMocks.assertNoPendingPublication.mockRejectedValueOnce(new Error("待发布"));
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{ taskId: "pending", boardMutationInitiator: "web_ui_user_gesture" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "待发布" });
		expect(readColumnTaskIds("review")).toEqual(["pending"]);
		expect(harness.callOrder).toEqual([]);
	});
	it("评论与移列一次写盘，保留既有评论，重试不重复追加或清理", async () => {
		const previousComment = { taskCommentEntryId: "previous", commentText: "旧评论", createdAt: 1, updatedAt: 1 };
		seedWorkspace(
			createBoard({ validation: [createCard("task-comment", { taskCommentEntries: [previousComment] })] }),
		);
		const { api } = createApiForTest();
		const request = {
			taskId: "task-comment",
			boardMutationInitiator: "web_ui_user_gesture" as const,
			taskCommentToAppendWhenMovingIntoDone: {
				taskCommentEntryId: "completion-comment",
				commentText: "已验证\n可以完成",
			},
		};
		const response = await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(response.taskCardSnapshotAfterAction.taskCard.taskCommentEntries).toEqual([
			previousComment,
			expect.objectContaining(request.taskCommentToAppendWhenMovingIntoDone),
		]);
		expect(readColumnTaskIds("trash")).toEqual(["task-comment"]);
		expect(harness.callOrder.filter((entry) => entry.startsWith("boardWrite:"))).toHaveLength(1);
		const previousCallOrder = [...harness.callOrder];
		await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(harness.callOrder).toEqual(previousCallOrder);
	});

	it("其他操作已移入 Done 时拒绝新评论，不静默丢弃输入或再次清理", async () => {
		seedWorkspace(createBoard({ trash: [createCard("task-already-done")] }));
		const { api } = createApiForTest();
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{
					taskId: "task-already-done",
					taskCommentToAppendWhenMovingIntoDone: { taskCommentEntryId: "new-comment", commentText: "待保存评论" },
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(harness.callOrder).toEqual([]);
	});

	it("停止所属会话 → 验证归档 → 移入已结案 → 按 worktreeMode 清理", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-r", { worktreeMode: "inplace" })] }), {
			"task-r": createSummary("task-r"),
		});
		const { api } = createApiForTest();

		const response = await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{ taskId: "task-r", boardMutationInitiator: "web_ui_user_gesture" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(harness.callOrder).toEqual([
			"stopTaskSession:task-r",
			"stopTaskSession:__detail_terminal__:task-r",
			"verifyRecoverableArchive",
			"boardWrite:web_ui_task_card_action_move_into_done",
			"deleteWorktree:task-r:inplace",
		]);
		expect(readColumnTaskIds("trash")).toEqual(["task-r"]);
		expect(response).toMatchObject({
			boardColumnIdOfTaskCardBeforeAction: "review",
			taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan: false,
			taskAgentSessionStopWasRequested: true,
			taskWorktreeDeletionResult: { taskWorktreeWasRemoved: true, taskWorktreeDeletionErrorMessage: null },
			taskCardSnapshotAfterAction: {
				boardColumnIdContainingTaskCard: "trash",
				taskSessionSummaryPersistedInWorkspaceSessionsFile: { taskId: "task-r" },
			},
		});
	});

	it("从 backlog 结案也确认所属会话已停止，归档先于移列", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("task-b")] }));
		const { api } = createApiForTest();

		const response = await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{ taskId: "task-b" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(harness.callOrder).toEqual([
			"stopTaskSession:task-b",
			"stopTaskSession:__detail_terminal__:task-b",
			"verifyRecoverableArchive",
			"boardWrite:kanban_cli_task_trash",
			"deleteWorktree:task-b:unspecified",
		]);
		expect(response.taskAgentSessionStopWasRequested).toBe(false);
	});

	it("拖放落点贯穿到服务端：带下标时落在 Done 列该位置，不带时（CLI / 程序化）落在列顶", async () => {
		seedWorkspace(
			createBoard({
				review: [createCard("task-dropped"), createCard("task-default")],
				trash: [createCard("task-done-1"), createCard("task-done-2")],
			}),
		);
		const { api } = createApiForTest();

		await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{
				taskId: "task-dropped",
				boardMutationInitiator: "web_ui_user_gesture",
				insertAtIndexWithinDoneBoardColumn: 1,
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(readColumnTaskIds("trash")).toEqual(["task-done-1", "task-dropped", "task-done-2"]);

		await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{ taskId: "task-default" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(readColumnTaskIds("trash")).toEqual(["task-default", "task-done-1", "task-dropped", "task-done-2"]);
	});

	it("本来就在 Done：不写盘、不停会话、不删 worktree（中断自动流转进 Done 的卡要留着 worktree 供恢复）", async () => {
		seedWorkspace(createBoard({ trash: [createCard("task-t")] }));
		const { api, broadcastRuntimeProjectsUpdated } = createApiForTest();

		const response = await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{ taskId: "task-t" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(harness.callOrder).toEqual([]);
		expect(broadcastRuntimeProjectsUpdated).not.toHaveBeenCalled();
		expect(response).toMatchObject({
			taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan: true,
			taskWorktreeDeletionResult: null,
			boardColumnIdOfTaskCardBeforeAction: "trash",
		});
	});

	it("删 worktree 失败不让动作失败，原因如实带回", async () => {
		seedWorkspace(createBoard({ validation: [createCard("task-v")] }));
		const { api, workspaceApi } = createApiForTest();
		workspaceApi.deleteWorktree.mockResolvedValueOnce({
			ok: false,
			removed: false,
			error: "worktree is locked",
		} as never);

		const response = await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{ taskId: "task-v" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(response.taskWorktreeDeletionResult).toEqual({
			taskWorktreeWasRemoved: false,
			taskWorktreeDeletionErrorMessage: "worktree is locked",
		});
		expect(readColumnTaskIds("trash")).toEqual(["task-v"]);
	});
});

describe("结构化结案的失败恢复和追加历史", () => {
	const closure = (outcome: "plan_retired" | "delivery_accepted" = "plan_retired") => ({
		closureRequestId: "22222222-2222-4222-8222-222222222222",
		details: {
			outcome,
			reason: "采用后继方案",
			evidence: ["调查报告"],
			acceptedDeliverables: [{ description: "已接受的分析", evidence: ["用户验收消息"] }],
		},
		selectedArtifactRelativePaths: [],
	});
	it("并发取消先持久撤销而不等复制锁，正在进行的保全完成后也不能移列或删除", async () => {
		seedWorkspace(createBoard({ review: [createCard("cancel-during-preservation")] }));
		let releaseArchive = () => {};
		harness.archiveWait = new Promise<void>((resolve) => {
			releaseArchive = resolve;
		});
		const { api, workspaceApi } = createApiForTest();
		const closing = api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{ taskId: "cancel-during-preservation", closure: closure() },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		const rejectedClosing = expect(closing).rejects.toThrow("已取消");
		await vi.waitFor(() => expect(harness.callOrder).toContain("verifyRecoverableArchive"));
		const cancellation = api.cancelTaskClosureOperation(
			WORKSPACE_SCOPE,
			{ taskId: "cancel-during-preservation", expectedTaskIncarnationCreatedAtEpochMs: 1 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		await vi.waitFor(() => expect(harness.cancelledLifecycleRequests.has(closure().closureRequestId)).toBe(true));
		releaseArchive();
		await rejectedClosing;
		await cancellation;
		expect(readColumnTaskIds("review")).toEqual(["cancel-during-preservation"]);
		expect(workspaceApi.deleteWorktree).not.toHaveBeenCalled();
		expect(harness.closureOperations.get(closure().closureRequestId)?.progress.phase).toBe("cancelled");
	});
	it.each(["close", "permanent_delete", "batch_permanent_delete"] as const)(
		"%s 在最终看板写入前持久取消时保留卡片、草稿与源树",
		async (action) => {
			seedWorkspace(createBoard({ review: [createCard("cancel-final-a"), createCard("cancel-final-b")] }));
			const reachedFinalWrite = createDeferred<void>();
			const releaseFinalWrite = createDeferred<void>();
			harness.beforeOperationWrite = async (operation) => {
				if (
					operation.taskIdentity.taskId === "cancel-final-a" &&
					operation.progress.phase === "closed_cleanup_pending"
				) {
					reachedFinalWrite.resolve();
					await releaseFinalWrite.promise;
				}
			};
			const { api, workspaceApi } = createApiForTest();
			const closing =
				action === "close"
					? api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
							WORKSPACE_SCOPE,
							{ taskId: "cancel-final-a", closure: closure() },
							KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
						)
					: api.permanentlyDeleteTaskCardsWithFullResourceCleanup(
							WORKSPACE_SCOPE,
							{
								permanentlyDeletedTaskCardSelection: {
									permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
									selectedTaskIds:
										action === "batch_permanent_delete"
											? ["cancel-final-a", "cancel-final-b"]
											: ["cancel-final-a"],
								},
							},
							KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
						);
			const rejectedClosing = expect(closing).rejects.toThrow("已取消");
			await reachedFinalWrite.promise;
			const cancellation = api.cancelTaskClosureOperation(
				WORKSPACE_SCOPE,
				{
					taskId: "cancel-final-a",
					expectedTaskIncarnationCreatedAtEpochMs: 1,
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			);
			await vi.waitFor(() => expect(harness.cancelledLifecycleRequests.size).toBe(1));
			releaseFinalWrite.resolve();
			await rejectedClosing;
			await cancellation;
			expect(readColumnTaskIds("review")).toEqual(["cancel-final-a", "cancel-final-b"]);
			expect(workspaceApi.deleteWorktree).not.toHaveBeenCalled();
			expect(harness.callOrder.some((entry) => entry.startsWith("discardTaskEditDrafts:"))).toBe(false);
		},
	);
	it.each(["failed_session_start", "interrupted_session_start"] as const)(
		"归档已恢复后的 %s 重读仍保留启动预算",
		async (scenario) => {
			seedWorkspace(createBoard({ review: [createCard("bounded-reopening")] }));
			const { api, runtimeApi, liveTaskSessionSummaryByTaskId } = createApiForTest();
			await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{ taskId: "bounded-reopening", closure: closure() },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			);
			const card = readBoard()
				.columns.flatMap((column) => column.cards)
				.find((entry) => entry.id === "bounded-reopening");
			if (!card?.taskClosureSummary) throw new Error("缺少测试归档");
			card.taskClosureSummary.archiveManifest.availability = "verified_recoverable";
			runtimeApi.startTaskSession.mockResolvedValue({ ok: false, summary: null, error: "No space left on device" });
			const request = { taskId: card.id, reopeningRequestId: "33333333-3333-4333-8333-333333333333" };
			await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
				WORKSPACE_SCOPE,
				request,
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			);
			if (scenario === "interrupted_session_start") {
				const state = harness.closureOperations.get(request.reopeningRequestId)?.reopening?.automaticRecovery;
				if (!state) throw new Error("缺少启动预算");
				Object.assign(state, {
					automaticAttemptCount: 3,
					pendingSideEffect: "resume_session",
					failureClassification: null,
				});
			}
			for (let replay = 0; replay < 4; replay += 1) {
				liveTaskSessionSummaryByTaskId.clear();
				await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
					WORKSPACE_SCOPE,
					request,
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
				);
			}
			expect(runtimeApi.startTaskSession).toHaveBeenCalledTimes(scenario === "failed_session_start" ? 3 : 1);
			expect(
				harness.closureOperations.get(request.reopeningRequestId)?.reopening?.automaticRecovery
					?.automaticAttemptCount,
			).toBe(3);
		},
	);
	it("未显式传入复开 ID 时也冻结后台重放身份，取消后不能生成新请求", async () => {
		seedWorkspace(createBoard({ trash: [createCard("frozen-reopening")] }));
		const { api, runtimeApi } = createApiForTest();
		runtimeApi.startTaskSession.mockResolvedValue({ ok: false, summary: null, error: "No space left on device" });
		await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
			WORKSPACE_SCOPE,
			{ taskId: "frozen-reopening" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		const stale = structuredClone([...harness.closureOperations.values()][0]);
		expect(stale.reopening?.request.reopeningRequestId).toBe(stale.reopening?.reopeningRequestId);
		await api.cancelTaskClosureOperation(
			WORKSPACE_SCOPE,
			{ taskId: "frozen-reopening", expectedTaskIncarnationCreatedAtEpochMs: 1 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		if (!stale.reopening) throw new Error("复开请求缺失");
		await expect(
			api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
				WORKSPACE_SCOPE,
				stale.reopening.request,
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow("已取消");
		expect(runtimeApi.startTaskSession).toHaveBeenCalledTimes(1);
	});
	it("独立重开 ID 只启动一次，完成后参数仍绑定，后续结案不能复活旧重开", async () => {
		seedWorkspace(createBoard({ review: [createCard("reopen-idempotency")] }));
		const { api, runtimeApi } = createApiForTest();
		const closeTask = (requestId: string) =>
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{ taskId: "reopen-idempotency", closure: { ...closure(), closureRequestId: requestId } },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			);
		const reopen = { taskId: "reopen-idempotency", reopeningRequestId: "33333333-3333-4333-8333-333333333333" };
		const reopenTask = (request: typeof reopen) =>
			api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
				WORKSPACE_SCOPE,
				request,
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			);
		await closeTask(closure().closureRequestId);
		await reopenTask(reopen);
		await reopenTask(reopen);
		expect(runtimeApi.startTaskSession).toHaveBeenCalledTimes(1);
		await expect(
			api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
				WORKSPACE_SCOPE,
				{ ...reopen, insertAtIndexWithinReviewBoardColumn: 2 },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow("已绑定其他参数");
		await closeTask("44444444-4444-4444-8444-444444444444");
		await expect(reopenTask(reopen)).rejects.toThrow("旧重开请求不能重放");
		await reopenTask({ ...reopen, reopeningRequestId: "55555555-5555-4555-8555-555555555555" });
		expect(runtimeApi.startTaskSession).toHaveBeenCalledTimes(2);
		expect(harness.closureOperations.get(reopen.reopeningRequestId)?.reopening?.phase).toBe("completed");
		expect(harness.closureHistory.map((record) => record.eventKind)).toEqual([
			"closed",
			"reopened",
			"closed",
			"reopened",
		]);
	});
	it("跨开机重试捕获当前 PID 时丢弃旧等待集合，不能沿用旧 boot 退出证明", async () => {
		seedWorkspace(createBoard({ review: [createCard("boot-generation-task")] }));
		vi.spyOn(ProcessSupervisor, "readSystemBootIdentity").mockResolvedValue("current-system-boot");
		vi.spyOn(ProcessSupervisor, "readProcessIdentity").mockImplementation(async (pid) => ({
			pid,
			startAndCommand: `current-generation-${pid}`,
		}));
		const { api, runtimeApi, liveTaskSessionSummaryByTaskId } = createApiForTest();
		const request = { taskId: "boot-generation-task", closure: closure() };
		runtimeApi.stopTaskSession.mockResolvedValue({ ok: false, summary: null, error: "所属 Agent 等待退出" } as never);
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				request,
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow("所属 Agent 等待退出");
		const old = harness.closureOperations.get(closure().closureRequestId);
		if (!old) throw new Error("缺少原结案请求");
		old.systemBootIdentityAtProcessCapture = "previous-system-boot";
		old.processIdsAwaitingExit = [101];
		old.ownedProcessIdentitiesAwaitingExit = [{ pid: 101, startAndCommand: "previous-generation" }];
		liveTaskSessionSummaryByTaskId.set(request.taskId, createSummary(request.taskId, { pid: 202 }));
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				request,
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow("所属 Agent 等待退出");
		expect(harness.closureOperations.get(closure().closureRequestId)).toMatchObject({
			systemBootIdentityAtProcessCapture: "current-system-boot",
			processIdsAwaitingExit: [202],
			ownedProcessIdentitiesAwaitingExit: [{ pid: 202, startAndCommand: "current-generation-202" }],
		});
		expect(harness.callOrder).not.toContain("verifyRecoverableArchive");
		vi.restoreAllMocks();
	});
	it("停止失败仍持久保存所有所属活体 PID，重试前不归档或删除", async () => {
		seedWorkspace(createBoard({ review: [createCard("retire")] }));
		const { api, runtimeApi, liveTaskSessionSummaryByTaskId, workspaceApi } = createApiForTest();
		liveTaskSessionSummaryByTaskId.set("retire", createSummary("retire", { pid: 1_000_000_001 }));
		liveTaskSessionSummaryByTaskId.set(
			"side",
			createSummary("side", {
				pid: 1_000_000_002,
				taskConversationSessionMetadata: {
					workspaceTaskId: "retire",
					taskConversationSessionRole: "by_the_way",
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: "retire",
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			}),
		);
		runtimeApi.stopTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "等待停止确认" } as never);
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{ taskId: "retire", closure: closure() },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow("等待停止确认");
		expect(harness.closureOperations.get(closure().closureRequestId)?.processIdsAwaitingExit).toEqual([
			1_000_000_001, 1_000_000_002,
		]);
		expect(harness.callOrder).not.toContain("verifyRecoverableArchive");
		expect(workspaceApi.deleteWorktree).not.toHaveBeenCalled();
	});
	it("归档失败只尝试一次并保留原列与工作树，相关修复确证后同请求可恢复且不重复结案", async () => {
		seedWorkspace(createBoard({ review: [createCard("retire")] }));
		harness.archiveFailure = "磁盘不可写";
		const request = { taskId: "retire", expectedTaskIncarnationCreatedAtEpochMs: 1, closure: closure() };
		const { api, workspaceApi } = createApiForTest();
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				request,
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow("成果保全失败");
		expect(workspaceApi.deleteWorktree).not.toHaveBeenCalled();
		expect(readColumnTaskIds("review")).toEqual(["retire"]);
		expect(harness.closureOperations.get(request.closure.closureRequestId)?.progress).toMatchObject({
			phase: "preservation_waiting_for_recovery",
			attemptCount: 1,
			lastError: "磁盘不可写",
		});
		harness.archiveFailure = null;
		const restarted = createApiForTest().api;
		const result = await restarted.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(result.closureRecord?.details.acceptedDeliverables).toHaveLength(1);
		expect(result.closureRecord?.details.outcome).toBe("plan_retired");
		expect(result.closureOperationProgress?.phase).toBe("completed");
		const previous = [...harness.callOrder];
		await restarted.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(harness.callOrder).toEqual(previous);
		expect(harness.closureHistory).toHaveLength(1);
	});
	it("清理失败保留结案结果；重开取消旧操作并追加重开事件，旧请求不得删除", async () => {
		seedWorkspace(createBoard({ review: [createCard("cleanup")] }));
		const { api, workspaceApi } = createApiForTest();
		workspaceApi.deleteWorktree.mockRejectedValueOnce(new Error("目录占用"));
		const request = { taskId: "cleanup", closure: closure() };
		const result = await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(result.closureOperationProgress?.phase).toBe("closed_cleanup_pending");
		expect(readColumnTaskIds("trash")).toEqual(["cleanup"]);
		await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
			WORKSPACE_SCOPE,
			{ taskId: "cleanup" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(harness.closureOperations.get(request.closure.closureRequestId)?.progress.phase).toBe("cancelled");
		expect(harness.closureHistory.map((record) => record.eventKind)).toEqual(["closed", "reopened"]);
		expect(readColumnTaskIds("review")).toEqual(["cleanup"]);
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				request,
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(workspaceApi.deleteWorktree).toHaveBeenCalledTimes(1);
	});
	it("更正结案结果后仍由原操作补完失败的清理，不重复归档或覆盖更正", async () => {
		seedWorkspace(createBoard({ review: [createCard("correct-cleanup")] }));
		const { api, workspaceApi } = createApiForTest();
		workspaceApi.deleteWorktree.mockRejectedValueOnce(new Error("暂不可清理"));
		const request = { taskId: "correct-cleanup", closure: closure() };
		await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		const corrected = await api.correctTaskClosureOutcome(
			WORKSPACE_SCOPE,
			{
				taskId: request.taskId,
				expectedTaskIncarnationCreatedAtEpochMs: 1,
				expectedPreviousClosureRequestId: request.closure.closureRequestId,
				closure: { ...closure("delivery_accepted"), closureRequestId: "33333333-3333-4333-8333-333333333333" },
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		const resumed = await createApiForTest().api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(resumed.closureOperationProgress?.phase).toBe("completed");
		expect(
			readBoard().columns.find((column) => column.id === "trash")?.cards[0]?.taskClosureSummary?.closureRequestId,
		).toBe(corrected.closureRequestId);
		expect(harness.callOrder.filter((entry) => entry === "verifyRecoverableArchive")).toHaveLength(1);
		expect(harness.closureHistory.map((record) => record.eventKind)).toEqual(["closed", "outcome_corrected"]);
	});
	it("旧入口标为未标注，历史补记只追加结果，不重新清理", async () => {
		seedWorkspace(createBoard({ trash: [createCard("historical")] }));
		const { api, workspaceApi, runtimeApi } = createApiForTest();
		const record = await api.correctTaskClosureOutcome(
			WORKSPACE_SCOPE,
			{
				taskId: "historical",
				expectedTaskIncarnationCreatedAtEpochMs: 1,
				expectedPreviousClosureRequestId: null,
				closure: closure("delivery_accepted"),
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(record.archiveManifest.availability).toBe("historical_artifacts_unavailable");
		expect(record.eventKind).toBe("outcome_corrected");
		// 模拟摘要已写、历史镜像尚未落盘时中断；同请求恢复不能再追加更正。
		harness.closureHistory.length = 0;
		expect(
			await createApiForTest().api.correctTaskClosureOutcome(
				WORKSPACE_SCOPE,
				{
					taskId: "historical",
					expectedTaskIncarnationCreatedAtEpochMs: 1,
					expectedPreviousClosureRequestId: null,
					closure: closure("delivery_accepted"),
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).toEqual(record);
		expect(harness.closureHistory).toEqual([record]);
		expect(workspaceApi.deleteWorktree).not.toHaveBeenCalled();
		expect(runtimeApi.stopTaskSession).not.toHaveBeenCalled();
		await expect(
			api.correctTaskClosureOutcome(
				WORKSPACE_SCOPE,
				{
					taskId: "historical",
					expectedTaskIncarnationCreatedAtEpochMs: 1,
					expectedPreviousClosureRequestId: null,
					closure: { ...closure(), closureRequestId: "33333333-3333-4333-8333-333333333333" },
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
	it.each(["correct_again", "reopen", "delete", "query"] as const)(
		"更正摘要已保存而镜像中断，重建 API 后 %s 先持久补齐旧记录",
		async (nextAction) => {
			seedWorkspace(createBoard({ trash: [createCard("history-interruption")] }));
			const request = {
				taskId: "history-interruption",
				expectedTaskIncarnationCreatedAtEpochMs: 1,
				expectedPreviousClosureRequestId: null,
				closure: closure(),
			};
			harness.historyWriteFailure = true;
			await expect(
				createApiForTest().api.correctTaskClosureOutcome(
					WORKSPACE_SCOPE,
					request,
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
				),
			).rejects.toThrow("历史镜像写入中断");
			expect(
				readBoard().columns.find((column) => column.id === "trash")?.cards[0]?.taskClosureSummary?.closureRequestId,
			).toBe(request.closure.closureRequestId);
			expect(harness.closureHistory).toEqual([]);
			harness.historyWriteFailure = false;
			const restarted = createApiForTest().api;
			if (nextAction === "correct_again")
				await restarted.correctTaskClosureOutcome(
					WORKSPACE_SCOPE,
					{
						...request,
						expectedPreviousClosureRequestId: request.closure.closureRequestId,
						closure: {
							...closure("delivery_accepted"),
							closureRequestId: "33333333-3333-4333-8333-333333333333",
						},
					},
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
				);
			else if (nextAction === "reopen")
				await restarted.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
					WORKSPACE_SCOPE,
					{ taskId: request.taskId },
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
				);
			else if (nextAction === "delete")
				await restarted.permanentlyDeleteTaskCardsWithFullResourceCleanup(
					WORKSPACE_SCOPE,
					{
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: [request.taskId],
						},
					},
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
				);
			else await restarted.readTaskClosureHistory(WORKSPACE_SCOPE, request);
			expect(harness.closureHistory[0]?.closureRequestId).toBe(request.closure.closureRequestId);
			const history = await restarted.readTaskClosureHistory(WORKSPACE_SCOPE, request);
			expect(history.records.some((record) => record.closureRequestId === request.closure.closureRequestId)).toBe(
				true,
			);
		},
	);

	it("保全失败后修改评论并复用结案 ID 会冲突，原请求可恢复且不会吞掉新评论", async () => {
		seedWorkspace(createBoard({ review: [createCard("comment-conflict")] }));
		const { api, workspaceApi } = createApiForTest();
		const request = {
			taskId: "comment-conflict",
			closure: closure(),
			taskCommentToAppendWhenMovingIntoDone: { taskCommentEntryId: "original-comment", commentText: "原评论" },
		};
		harness.archiveFailure = "注入保全失败";
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				request,
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow("成果保全失败");
		harness.archiveFailure = null;
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{
					...request,
					taskCommentToAppendWhenMovingIntoDone: {
						taskCommentEntryId: "edited-comment",
						commentText: "修改后评论",
					},
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readColumnTaskIds("review")).toEqual([request.taskId]);
		expect(workspaceApi.deleteWorktree).not.toHaveBeenCalled();
		await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(readBoard().columns.find((column) => column.id === "trash")?.cards[0]?.taskCommentEntries).toMatchObject([
			{ taskCommentEntryId: "original-comment", commentText: "原评论" },
		]);
	});

	it("请求版本、身份与同 ID 内容冲突均拒绝，停止失败不允许清理", async () => {
		seedWorkspace(createBoard({ review: [createCard("identity")] }));
		const { api, runtimeApi, workspaceApi } = createApiForTest();
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{ taskId: "identity", closure: { ...closure(), expectedTaskUpdatedAtEpochMs: 99 } },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		runtimeApi.stopTaskSession.mockRejectedValueOnce(new Error("进程尚未停止"));
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{ taskId: "identity", closure: closure() },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow("成果保全失败");
		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{ taskId: "identity", closure: closure("delivery_accepted") },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(workspaceApi.deleteWorktree).not.toHaveBeenCalled();
	});
	it("永久删除保全失败后复用原操作恢复，不转换为结案，也不拒绝显式删除搁置卡", async () => {
		seedWorkspace(
			createBoard({
				review: [createCard("delete-recovery", { taskShelvingState: { isShelved: true, lastChangedAt: 1 } })],
			}),
		);
		const { api, workspaceApi } = createApiForTest();
		const request = {
			permanentlyDeletedTaskCardSelection: {
				permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id" as const,
				selectedTaskIds: ["delete-recovery"],
			},
		};
		harness.archiveFailure = "暂时不可归档";
		await expect(
			api.permanentlyDeleteTaskCardsWithFullResourceCleanup(
				WORKSPACE_SCOPE,
				request,
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow("成果保全失败");
		const originalId = [...harness.closureOperations.keys()][0];
		expect(harness.closureOperations.get(originalId ?? "")?.preservationPurpose).toBe("permanently_delete_task");
		expect(workspaceApi.deleteWorktree).not.toHaveBeenCalled();
		harness.archiveFailure = null;
		await createApiForTest().api.permanentlyDeleteTaskCardsWithFullResourceCleanup(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(harness.closureOperations.size).toBe(1);
		expect(readBoard().columns.flatMap((column) => column.cards)).toEqual([]);
		expect(harness.closureHistory).toEqual([]);
	});
});

describe("taskCardAction.restoreTaskCardFromDoneIntoReviewResumingAgentSession", () => {
	it("移回 review 并在同一次写盘里关掉自动 review → ensure → 以 reopen_task_from_done 成因续跑（不重投 prompt / 附图）", async () => {
		seedWorkspace(
			createBoard({
				trash: [
					createCard("task-t", {
						autoReviewEnabled: true,
						autoReviewMode: "pr",
						images: [{ id: "image-1", data: "aGVsbG8=", mimeType: "image/png" }],
					}),
				],
			}),
		);
		const { api, startTaskSessionRequests } = createApiForTest();

		const response = await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
			WORKSPACE_SCOPE,
			{ taskId: "task-t", boardMutationInitiator: "web_ui_user_gesture" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(harness.callOrder).toEqual([
			"boardWrite:web_ui_task_card_action_restore_from_done_into_review",
			"ensureWorktree:task-t",
			"startTaskSession:task-t",
			"boardWrite:web_ui_task_card_action_restore_from_done_into_review",
		]);
		expect(startTaskSessionRequests[0]).toMatchObject({
			taskId: "task-t",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "reopen_task_from_done" },
		});
		expect(startTaskSessionRequests[0]?.images).toBeUndefined();
		expect(startTaskSessionRequests[0]?.startInPlanMode).toBeUndefined();
		expect(response).toMatchObject({
			taskCardRestoreFromDoneOutcome: "agent_session_resumed_and_task_card_kept_in_review",
			resumedAgentSessionSummary: { taskId: "task-t" },
			taskCardSnapshotAfterAction: {
				boardColumnIdContainingTaskCard: "review",
				taskCard: expect.not.objectContaining({ autoReviewEnabled: true }),
			},
		});
	});

	it("ensure / 续跑还挂着时广播出去的 review 卡已经关掉自动 review（浏览器自动 commit / 开 PR 不会抢跑）", async () => {
		seedWorkspace(createBoard({ trash: [createCard("task-t", { autoReviewEnabled: true, autoReviewMode: "pr" })] }));
		const { api, workspaceApi, broadcastRuntimeWorkspaceStateUpdated } = createApiForTest();
		const ensureWorktreeReleased = createDeferred<void>();
		workspaceApi.ensureWorktree.mockImplementationOnce(async (_scope, request) => {
			harness.callOrder.push(`ensureWorktree:${request.taskId}`);
			await ensureWorktreeReleased.promise;
			return {
				ok: true as const,
				path: `/tmp/worktrees/${request.taskId}`,
				baseRef: request.baseRef,
				baseCommit: "abc",
			};
		});

		const restore = api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
			WORKSPACE_SCOPE,
			{ taskId: "task-t", boardMutationInitiator: "web_ui_user_gesture" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		await vi.waitFor(() => expect(harness.callOrder).toContain("ensureWorktree:task-t"));

		// 移回 review 那次写盘已经广播；此刻浏览器读到的 review 卡必须已经不带自动动作。
		expect(broadcastRuntimeWorkspaceStateUpdated).toHaveBeenCalled();
		const reviewCardWhileRestoreIsPending = readBoard()
			.columns.find((column) => column.id === "review")
			?.cards.find((card) => card.id === "task-t");
		expect(reviewCardWhileRestoreIsPending).not.toHaveProperty("autoReviewEnabled");

		ensureWorktreeReleased.resolve();
		const response = await restore;
		expect(response.taskCardRestoreFromDoneOutcome).toBe("agent_session_resumed_and_task_card_kept_in_review");
		// 自动 review 已在移列时关闭，续跑成功后仅追加重开历史。
		expect(harness.callOrder.filter((entry) => entry.startsWith("boardWrite:"))).toEqual([
			"boardWrite:web_ui_task_card_action_restore_from_done_into_review",
			"boardWrite:web_ui_task_card_action_restore_from_done_into_review",
		]);
	});

	it("恢复失败移回 Done 时，已退役配置不会复活（与浏览器旧路径失败时不动开关一致）", async () => {
		seedWorkspace(createBoard({ trash: [createCard("task-t", { autoReviewEnabled: true, autoReviewMode: "pr" })] }));
		const { api, runtimeApi } = createApiForTest();
		runtimeApi.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "no resumable session" });

		const response = await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
			WORKSPACE_SCOPE,
			{ taskId: "task-t" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(response).toMatchObject({
			taskCardRestoreFromDoneOutcome: "agent_session_resume_failed_so_task_card_was_moved_back_into_done",
			taskCardSnapshotAfterAction: {
				boardColumnIdContainingTaskCard: "trash",
			},
		});
		expect(response.taskCardSnapshotAfterAction.taskCard).not.toHaveProperty("autoReviewEnabled");
		expect(readBoard().columns.find((column) => column.id === "trash")?.cards[0]).toMatchObject({
			id: "task-t",
		});
	});

	it("worktree 准备失败：卡移回 Done，不起会话", async () => {
		seedWorkspace(createBoard({ trash: [createCard("task-t")] }));
		const { api, runtimeApi, workspaceApi } = createApiForTest();
		workspaceApi.ensureWorktree.mockResolvedValueOnce({
			ok: false,
			path: null,
			baseRef: "main",
			baseCommit: null,
			error: "base ref is gone",
		} as never);

		const response = await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
			WORKSPACE_SCOPE,
			{ taskId: "task-t" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(response).toMatchObject({
			taskCardRestoreFromDoneOutcome: "task_worktree_ensure_failed_so_task_card_was_moved_back_into_done",
			taskCardRestoreFromDoneFailureMessage: "base ref is gone",
			resumedAgentSessionSummary: null,
			taskCardSnapshotAfterAction: { boardColumnIdContainingTaskCard: "trash" },
		});
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
		expect(workspaceApi.ensureWorktree).toHaveBeenCalledTimes(1);
		expect(readColumnTaskIds("trash")).toEqual(["task-t"]);
		expect(harness.callOrder).toEqual([
			"boardWrite:web_ui_task_card_action_restore_from_done_into_review",
			"boardWrite:web_ui_task_card_action_move_back_into_done_after_failed_restore",
		]);
	});

	it("续跑失败：卡移回 Done，失败如实回传", async () => {
		seedWorkspace(createBoard({ trash: [createCard("task-t")] }));
		const { api, runtimeApi } = createApiForTest();
		runtimeApi.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "no resumable session" });

		const response = await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
			WORKSPACE_SCOPE,
			{ taskId: "task-t" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(response).toMatchObject({
			taskCardRestoreFromDoneOutcome: "agent_session_resume_failed_so_task_card_was_moved_back_into_done",
			taskCardRestoreFromDoneFailureMessage: "no resumable session",
			taskCardSnapshotAfterAction: { boardColumnIdContainingTaskCard: "trash" },
		});
		expect(readColumnTaskIds("trash")).toEqual(["task-t"]);
		expect(readColumnTaskIds("review")).toEqual([]);
	});

	it("拖放落点贯穿到服务端：带下标时落在 review 列该位置，不带时落在列顶", async () => {
		seedWorkspace(
			createBoard({
				review: [createCard("task-review-1"), createCard("task-review-2")],
				trash: [createCard("task-dropped"), createCard("task-default")],
			}),
		);
		const { api } = createApiForTest();

		const droppedResponse = await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
			WORKSPACE_SCOPE,
			{
				taskId: "task-dropped",
				boardMutationInitiator: "web_ui_user_gesture",
				insertAtIndexWithinReviewBoardColumn: 1,
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(droppedResponse.taskCardRestoreFromDoneOutcome).toBe("agent_session_resumed_and_task_card_kept_in_review");
		expect(readColumnTaskIds("review")).toEqual(["task-review-1", "task-dropped", "task-review-2"]);

		await api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
			WORKSPACE_SCOPE,
			{ taskId: "task-default" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(readColumnTaskIds("review")).toEqual(["task-default", "task-review-1", "task-dropped", "task-review-2"]);
	});

	it("只收 Done 里的卡", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-r")] }));
		const { api } = createApiForTest();

		await expect(
			api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
				WORKSPACE_SCOPE,
				{ taskId: "task-r" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		expect(harness.callOrder).toEqual([]);
	});

	it("处于跨实例迁出围栏的 Done 卡发起重开时必须立即拒绝，不得在磁盘留下 restoring_archive 操作记录", async () => {
		seedWorkspace(
			createBoard({
				trash: [
					createCard("task-fenced", {
						taskPeerInstanceOwnershipTransfer: {
							role: "releasing_to_peer_instance",
							claimId: "11111111-1111-4111-8111-111111111111",
							phase: "frozen",
							busyStrategy: "interrupt",
							claimingPeerInstance: {
								persistentKanbanInstanceId: "peer-1",
								displayName: "ws-a",
								grantId: "grant-1",
							},
							requestedAtEpochMs: 1_000,
							lastChangedAtEpochMs: 1_000,
						},
					}),
				],
			}),
		);
		const { api } = createApiForTest();

		await expect(
			api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
				WORKSPACE_SCOPE,
				{ taskId: "task-fenced" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		expect(harness.closureOperations.size).toBe(0);
		expect(harness.callOrder).toEqual([]);
	});

	it("处于搁置态的 Done 卡发起重开时必须立即拒绝，不得在磁盘留下 restoring_archive 操作记录", async () => {
		seedWorkspace(
			createBoard({
				trash: [
					createCard("task-shelved-done", {
						taskShelvingState: {
							isShelved: true,
							lastChangedAt: 1_000,
						},
					}),
				],
			}),
		);
		const { api } = createApiForTest();

		await expect(
			api.restoreTaskCardFromDoneIntoReviewResumingAgentSession(
				WORKSPACE_SCOPE,
				{ taskId: "task-shelved-done" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		expect(harness.closureOperations.size).toBe(0);
		expect(harness.callOrder).toEqual([]);
	});
});

describe("taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup", () => {
	// 回归锚点（迁自 task-delete-checkpoint-refs-cleanup-order.test.ts）：turn checkpoint refs 批删必须排在会话停止与
	// worktree 清理**之后**。hooks-api 的 to_review checkpoint 捕获是 runtime 侧不 await 的后台任务；若先批删，枚举
	// 完成后在途捕获仍可能 update-ref，给已删除任务留下再无清理方的孤儿 ref。
	it("收尾链严格按序：board 删卡 → 草稿 → 排队 prompt（并通知出队引擎）→ 停会话 → 删 worktree → 最后批删 checkpoint ref", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-1", { worktreeMode: "branch" })] }), {
			"task-1": createSummary("task-1"),
		});
		const { api, onQueuedTaskPromptDeliveriesDiscardedForPermanentlyDeletedTaskCards } = createApiForTest();

		const response = await api.permanentlyDeleteTaskCardsWithFullResourceCleanup(
			WORKSPACE_SCOPE,
			{
				permanentlyDeletedTaskCardSelection: {
					permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
					selectedTaskIds: ["task-1"],
				},
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(harness.callOrder).toEqual([
			"stopTaskSession:task-1",
			"stopTaskSession:__detail_terminal__:task-1",
			"verifyRecoverableArchive",
			"boardWrite:kanban_cli_task_delete",
			"discardTaskEditDrafts:task-1",
			"discardAntigravityForkPrompts:workspace-b:task-1",
			"discardQueuedTaskPromptDeliveries:task-1",
			"notifyQueuedTaskPromptDeliveryDispatcher",
			"deleteWorktree:task-1:branch",
			"deleteAllTaskTurnCheckpointRefs:/tmp/repo-b:task-1",
		]);
		expect(onQueuedTaskPromptDeliveriesDiscardedForPermanentlyDeletedTaskCards).toHaveBeenCalledWith("workspace-b", {
			entriesByTaskId: {},
		});
		expect(response.permanentlyDeletedTaskCards).toEqual([
			expect.objectContaining({
				deletedTaskCard: expect.objectContaining({ id: "task-1" }),
				boardColumnIdOfDeletedTaskCardBeforeDeletion: "in_progress",
				taskSessionSummaryPersistedInWorkspaceSessionsFileBeforeDeletion: expect.objectContaining({
					taskId: "task-1",
				}),
				taskWorktreeDeletionResult: { taskWorktreeWasRemoved: true, taskWorktreeDeletionErrorMessage: null },
			}),
		]);
		expect(readBoard().columns.flatMap((column) => column.cards)).toEqual([]);
	});

	it("整列删除 Done：Done 里的会话已在移入时停过，只停详情终端；列空时什么都不做", async () => {
		seedWorkspace(createBoard({ trash: [createCard("task-t1"), createCard("task-t2")] }));
		const { api } = createApiForTest();

		const response = await api.permanentlyDeleteTaskCardsWithFullResourceCleanup(
			WORKSPACE_SCOPE,
			{
				permanentlyDeletedTaskCardSelection: {
					permanentlyDeletedTaskCardSelectionKind: "every_task_card_in_board_column",
					selectedBoardColumnId: "trash",
				},
				boardMutationInitiator: "web_ui_user_gesture",
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(response.permanentlyDeletedTaskCards.map(({ deletedTaskCard }) => deletedTaskCard.id)).toEqual([
			"task-t1",
			"task-t2",
		]);
		expect(harness.callOrder.filter((entry) => entry.startsWith("stopTaskSession:"))).toEqual([
			"stopTaskSession:task-t1",
			"stopTaskSession:__detail_terminal__:task-t1",
			"stopTaskSession:task-t2",
			"stopTaskSession:__detail_terminal__:task-t2",
		]);

		harness.callOrder.length = 0;
		const emptyColumnResponse = await api.permanentlyDeleteTaskCardsWithFullResourceCleanup(
			WORKSPACE_SCOPE,
			{
				permanentlyDeletedTaskCardSelection: {
					permanentlyDeletedTaskCardSelectionKind: "every_task_card_in_board_column",
					selectedBoardColumnId: "trash",
				},
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(emptyColumnResponse).toEqual({ permanentlyDeletedTaskCards: [] });
		expect(harness.callOrder).toEqual([]);
	});

	it("整列删除只删发起那一刻列里的卡：预读之后才进列、自己的 start 还挂着的卡不删，会话与 worktree 不受影响", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("task-a"), createCard("task-b")] }));
		const { api, workspaceApi } = createApiForTest();
		const ensureWorktreeReleasedByTaskId = new Map([
			["task-a", createDeferred<void>()],
			["task-b", createDeferred<void>()],
		]);
		workspaceApi.ensureWorktree.mockImplementation(async (_scope, request) => {
			harness.callOrder.push(`ensureWorktree:${request.taskId}`);
			await ensureWorktreeReleasedByTaskId.get(request.taskId)?.promise;
			return {
				ok: true as const,
				path: `/tmp/worktrees/${request.taskId}`,
				baseRef: request.baseRef,
				baseCommit: "abc",
			};
		});

		// start(A)：移进 in_progress 后挂在 ensure。
		const startOfTaskA = api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		await vi.waitFor(() => expect(harness.callOrder).toContain("ensureWorktree:task-a"));
		// 整列删除 in_progress：锁外预读到 A，排在 start(A) 后面。
		const deletionOfInProgressColumn = api.permanentlyDeleteTaskCardsWithFullResourceCleanup(
			WORKSPACE_SCOPE,
			{
				permanentlyDeletedTaskCardSelection: {
					permanentlyDeletedTaskCardSelectionKind: "every_task_card_in_board_column",
					selectedBoardColumnId: "in_progress",
				},
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		// start(B)：B 不在删除的串行键里，立刻移进 in_progress，挂在 ensure。
		const startOfTaskB = api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-b" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		await vi.waitFor(() => expect(harness.callOrder).toContain("ensureWorktree:task-b"));
		expect(readColumnTaskIds("in_progress").sort()).toEqual(["task-a", "task-b"]);

		// start(A) 落定 → 删除执行：只删预读集合里仍在该列的 A。
		ensureWorktreeReleasedByTaskId.get("task-a")?.resolve();
		await expect(startOfTaskA).resolves.toMatchObject({ agentSessionStartOutcome: "agent_session_started" });
		const deletionResponse = await deletionOfInProgressColumn;
		expect(deletionResponse.permanentlyDeletedTaskCards.map(({ deletedTaskCard }) => deletedTaskCard.id)).toEqual([
			"task-a",
		]);
		expect(readColumnTaskIds("in_progress")).toEqual(["task-b"]);
		expect(harness.callOrder).toContain("stopTaskSession:task-a");
		expect(harness.callOrder).toContain("discardTaskEditDrafts:task-a");
		expect(harness.callOrder.filter((entry) => entry.endsWith(":task-b") || entry.includes(":task-b:"))).toEqual([
			"ensureWorktree:task-b",
		]);
		expect(harness.callOrder.filter((entry) => entry.startsWith("deleteWorktree:"))).toEqual([
			"deleteWorktree:task-a:unspecified",
		]);

		// B 的 start 放行后照常起会话，卡仍在 in_progress、看板上可管理。
		ensureWorktreeReleasedByTaskId.get("task-b")?.resolve();
		await expect(startOfTaskB).resolves.toMatchObject({
			agentSessionStartOutcome: "agent_session_started",
			taskCardSnapshotAfterAction: { boardColumnIdContainingTaskCard: "in_progress" },
		});
		expect(readColumnTaskIds("in_progress")).toEqual(["task-b"]);
	});

	it("按 id 选中而有一张不在 board 上：整批 NOT_FOUND、什么都不删", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-r")] }));
		const { api } = createApiForTest();

		await expect(
			api.permanentlyDeleteTaskCardsWithFullResourceCleanup(
				WORKSPACE_SCOPE,
				{
					permanentlyDeletedTaskCardSelection: {
						permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
						selectedTaskIds: ["task-r", "nope1"],
					},
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(readColumnTaskIds("review")).toEqual(["task-r"]);
		expect(harness.callOrder).toEqual([]);
	});
});

describe("taskCardAction.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects", () => {
	it("review → validation 保留落点、不碰会话；有会话副作用的移列被拒绝", async () => {
		seedWorkspace(
			createBoard({
				review: [createCard("task-r")],
				validation: [createCard("task-v1"), createCard("task-v2")],
			}),
		);
		const { api, runtimeApi } = createApiForTest();

		const response = await api.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects(
			WORKSPACE_SCOPE,
			{ taskId: "task-r", targetBoardColumnId: "validation", insertAtIndexWithinTargetBoardColumn: 1 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(response).toMatchObject({
			boardColumnIdOfTaskCardBeforeAction: "review",
			taskCardPlacementWasChangedByThisAction: true,
			taskCardSnapshotAfterAction: { boardColumnIdContainingTaskCard: "validation" },
		});
		expect(readColumnTaskIds("validation")).toEqual(["task-v1", "task-r", "task-v2"]);

		await expect(
			api.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects(
				WORKSPACE_SCOPE,
				{ taskId: "task-v1", targetBoardColumnId: "trash" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		await expect(
			api.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects(
				WORKSPACE_SCOPE,
				{ taskId: "task-v1", targetBoardColumnId: "in_progress" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		expect(runtimeApi.stopTaskSession).not.toHaveBeenCalled();
	});

	it("in_progress 列内重排：只改顺序、不推进 updatedAt；落点就是原位时不写盘", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-1"), createCard("task-2"), createCard("task-3")] }));
		const { api } = createApiForTest();

		await api.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects(
			WORKSPACE_SCOPE,
			{ taskId: "task-1", targetBoardColumnId: "in_progress", insertAtIndexWithinTargetBoardColumn: 2 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(readColumnTaskIds("in_progress")).toEqual(["task-2", "task-3", "task-1"]);
		expect(readBoard().columns.find((column) => column.id === "in_progress")?.cards[2]?.updatedAt).toBe(1);

		const unchanged = await api.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects(
			WORKSPACE_SCOPE,
			{ taskId: "task-1", targetBoardColumnId: "in_progress", insertAtIndexWithinTargetBoardColumn: 2 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(unchanged.taskCardPlacementWasChangedByThisAction).toBe(false);
	});
});

describe("taskCardAction.moveTaskCardIntoReviewByHandingTurnToUser", () => {
	it("先把回合翻给用户、再显式移列到 review（跨项目时没有浏览器跑 Rule A）", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-p")] }));
		const { api } = createApiForTest();

		const response = await api.moveTaskCardIntoReviewByHandingTurnToUser(
			WORKSPACE_SCOPE,
			{ taskId: "task-p", boardMutationInitiator: "web_ui_user_gesture" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(harness.callOrder).toEqual([
			"transitionTaskToReview:task-p",
			"boardWrite:web_ui_task_card_action_move_into_review_handing_agent_turn_to_user",
		]);
		expect(response).toMatchObject({
			agentTurnHandoffToUserOutcome: "agent_turn_handed_to_user",
			taskCardWasMovedIntoReviewColumnByThisAction: true,
			taskCardSnapshotAfterAction: { boardColumnIdContainingTaskCard: "review" },
		});
	});

	it("翻回合失败不移列；不在 in_progress 的卡连回合都不翻", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("task-p")], validation: [createCard("task-v")] }));
		const { api, runtimeApi } = createApiForTest();
		runtimeApi.transitionTaskToReview.mockResolvedValueOnce({ ok: false, summary: null });

		const failed = await api.moveTaskCardIntoReviewByHandingTurnToUser(
			WORKSPACE_SCOPE,
			{ taskId: "task-p" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(failed).toMatchObject({
			agentTurnHandoffToUserOutcome: "agent_turn_handoff_to_user_failed",
			taskCardWasMovedIntoReviewColumnByThisAction: false,
			taskCardSnapshotAfterAction: { boardColumnIdContainingTaskCard: "in_progress" },
		});
		expect(readColumnTaskIds("in_progress")).toEqual(["task-p"]);

		await expect(
			api.moveTaskCardIntoReviewByHandingTurnToUser(
				WORKSPACE_SCOPE,
				{ taskId: "task-v" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		expect(runtimeApi.transitionTaskToReview).toHaveBeenCalledTimes(1);
	});
});

describe("taskCardAction.updateTaskCardFieldValues", () => {
	const changeAgent = (agentId: "codex" | null, createdAt: number | undefined) => ({
		taskId: "task-a",
		expectedTaskIncarnationCreatedAtEpochMs: createdAt,
		taskCardFieldUpdate: {
			taskCardFieldUpdateInputKind: "three_state_task_card_field_value_patch" as const,
			taskCardFieldValuePatch: { agentId },
		},
		boardMutationInitiator: "web_ui_user_gesture" as const,
	});

	it("编辑原卡改用 Codex，保存后按最新卡片启动，不改写权限、正文和分支", async () => {
		const card = createCard("task-a", {
			agentId: "claude",
			startInPlanMode: true,
			baseRef: "release",
			taskDescription: "简介",
			images: [{ id: "img", data: "aGVsbG8=", mimeType: "image/png" }],
			terminalAgentModelOverrideSettings: { agentId: "claude", modelId: "opus" },
			taskAgentSessionInitialization: {
				sourceAgentId: "claude",
				sourceSessionId: "11111111-2222-4333-8444-555555555555",
				sourceSessionReuseMode: "fork_existing_session",
			},
		});
		seedWorkspace(createBoard({ backlog: [card] }));
		const { api, startTaskSessionRequests } = createApiForTest();
		const request = changeAgent("codex", 1);
		const result = await api.updateTaskCardFieldValues(
			WORKSPACE_SCOPE,
			{
				...request,
				taskCardFieldUpdate: {
					...request.taskCardFieldUpdate,
					taskCardFieldValuePatch: {
						agentId: "codex",
						terminalAgentModelOverrideSettings: null,
						taskAgentSessionInitialization: null,
					},
				},
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		const saved = result.taskCardSnapshotAfterAction.taskCard;
		expect(saved).toMatchObject({
			id: card.id,
			createdAt: 1,
			agentId: "codex",
			prompt: card.prompt,
			taskDescription: "简介",
			baseRef: "release",
			images: card.images,
			startInPlanMode: true,
		});
		expect(saved.taskAgentPermissionMode).toBeUndefined();
		expect(saved.taskAgentSessionInitialization).toBeUndefined();
		expect(saved.terminalAgentModelOverrideSettings).toBeUndefined();
		await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a", expectedTaskIncarnationCreatedAtEpochMs: 1 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(startTaskSessionRequests[0]).toMatchObject({
			taskId: card.id,
			agentId: "codex",
			prompt: card.prompt,
			startInPlanMode: true,
			images: card.images,
		});
	});

	it("合并最新卡片后复核绑定兼容性，固定和恢复默认都不会覆盖并发更新", async () => {
		const session = {
			sourceAgentId: "claude" as const,
			sourceSessionId: "11111111-2222-4333-8444-555555555555",
			sourceSessionReuseMode: "resume_existing_session" as const,
		};
		const { api } = createApiForTest();
		for (const agentId of ["codex", null] as const) {
			seedWorkspace(
				createBoard({
					backlog: [createCard("task-a", { agentId: "claude", taskAgentSessionInitialization: session })],
				}),
			);
			await expect(
				api.updateTaskCardFieldValues(
					WORKSPACE_SCOPE,
					changeAgent(agentId, 1),
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
				),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(readBoard().columns[0]?.cards[0]).toMatchObject({
				agentId: "claude",
				taskAgentSessionInitialization: session,
			});
		}
	});
	it("已确认对旧会话的清空不能删除同卡后来改绑的会话，无效旧 ID 不阻止切换", async () => {
		const { api } = createApiForTest();
		const old = {
			sourceAgentId: "claude" as const,
			sourceSessionId: "11111111-2222-4333-8444-555555555555",
			sourceSessionReuseMode: "resume_existing_session" as const,
		};
		const next = { ...old, sourceAgentId: "codex" as const, sourceSessionId: "22222222-2222-4333-8444-555555555555" };
		seedWorkspace(
			createBoard({ backlog: [createCard("task-a", { agentId: "codex", taskAgentSessionInitialization: next })] }),
		);
		const request = changeAgent("codex", 1);
		await expect(
			api.updateTaskCardFieldValues(
				WORKSPACE_SCOPE,
				{
					...request,
					expectedStartupFields: { taskAgentSessionInitialization: old },
					taskCardFieldUpdate: {
						...request.taskCardFieldUpdate,
						taskCardFieldValuePatch: { agentId: "codex", taskAgentSessionInitialization: null },
					},
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readBoard().columns[0]?.cards[0]?.taskAgentSessionInitialization).toEqual(next);
		seedWorkspace(createBoard({ backlog: [createCard("task-a", { agentId: "codex", parentSessionId: "invalid" })] }));
		const changed = await api.updateTaskCardFieldValues(
			WORKSPACE_SCOPE,
			{
				...request,
				taskCardFieldUpdate: { ...request.taskCardFieldUpdate, taskCardFieldValuePatch: { agentId: "claude" } },
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(changed.taskCardSnapshotAfterAction.taskCard.agentId).toBe("claude");
	});

	it("独立 Fork 任务解绑后再编辑也必须提供正文", async () => {
		const { api } = createApiForTest();
		const sourceSessionId = "11111111-2222-4333-8444-555555555555";
		seedWorkspace(
			createBoard({
				backlog: [
					createCard("task-a", {
						agentId: "codex",
						independentTaskCreationProvenance: {
							creationRequestId: sourceSessionId,
							sourceWorkspaceId: "workspace",
							sourceTaskId: "source",
							sourceTaskConversationSessionId: "source",
							sourceNativeSessionId: sourceSessionId,
							sourceContextCapturedAt: 1,
							contextInheritance: "fork_source_conversation",
							worktreeSource: "local_main_after_source_task_landed",
							contextArtifactDirectory: "/isolated",
						},
					}),
				],
			}),
		);
		await expect(
			api.updateTaskCardFieldValues(
				WORKSPACE_SCOPE,
				{
					taskId: "task-a",
					taskCardFieldUpdate: {
						taskCardFieldUpdateInputKind: "three_state_task_card_field_value_patch",
						taskCardFieldValuePatch: { prompt: "" },
					},
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
	it("切换和恢复默认都要求原卡身份、Backlog 与未成功启动的主会话", async () => {
		const card = createCard("task-a", { agentId: "codex" });
		seedWorkspace(createBoard({ backlog: [card] }));
		const { api, liveTaskSessionSummaryByTaskId } = createApiForTest();
		const update = (createdAt?: number) =>
			api.updateTaskCardFieldValues(
				WORKSPACE_SCOPE,
				changeAgent(null, createdAt),
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			);
		await expect(update()).rejects.toThrow();
		await expect(update(2)).rejects.toThrow();
		liveTaskSessionSummaryByTaskId.set("task-a", createSummary("task-a"));
		await expect(update(1)).rejects.toThrow();
		liveTaskSessionSummaryByTaskId.clear();
		seedWorkspace(createBoard({ backlog: [card] }), { "task-a": createSummary("task-a") });
		await expect(update(1)).rejects.toThrow();
		seedWorkspace(createBoard({ backlog: [card] }));
		expect((await update(1)).taskCardSnapshotAfterAction.taskCard.agentId).toBeUndefined();
	});

	it("打开编辑窗后并发启动已经取得按卡锁，迟到的 Agent 补丁失败", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("task-a", { agentId: "claude" })] }));
		const { api } = createApiForTest();
		const start = api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		const change = api.updateTaskCardFieldValues(
			WORKSPACE_SCOPE,
			changeAgent("codex", 1),
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		await Promise.all([
			expect(start).resolves.toMatchObject({ agentSessionStartOutcome: "agent_session_started" }),
			expect(change).rejects.toMatchObject({ code: "PRECONDITION_FAILED" }),
		]);
		expect(readBoard().columns[1]?.cards[0]?.agentId).toBe("claude");
	});

	it("外部流程引用在 board 锁内绑定当前代次，重放保留同一 Run，旧代次及更换 Run 不写入", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-a", { createdAt: 1 })] }));
		const { api } = createApiForTest();
		const binding = {
			owningWorkspaceId: WORKSPACE_SCOPE.workspaceId,
			owningTaskId: "task-a",
			owningTaskIncarnationCreatedAtEpochMs: 1,
			workflowProviderId: "software-factory",
			workflowKind: "research",
			workItemId: "item-1",
			runId: "run-1",
			workflowDatabasePath: "/persistent/workflows.sqlite",
			artifactDirectoryPath: "/persistent/artifacts",
		};
		const request = {
			taskId: "task-a",
			expectedTaskIncarnationCreatedAtEpochMs: 1,
			taskCardFieldUpdate: {
				taskCardFieldUpdateInputKind: "three_state_task_card_field_value_patch" as const,
				taskCardFieldValuePatch: { externalWorkflowRunBinding: binding },
			},
		};
		const response = await api.updateTaskCardFieldValues(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(response.taskCardSnapshotAfterAction.taskCard.externalWorkflowRunBinding).toEqual(binding);
		const replay = await api.updateTaskCardFieldValues(
			WORKSPACE_SCOPE,
			request,
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		expect(replay.taskCardSnapshotAfterAction.taskCard.externalWorkflowRunBinding).toEqual(binding);
		const writesBeforeInvalidRequest = harness.callOrder.length;
		await expect(
			api.updateTaskCardFieldValues(
				WORKSPACE_SCOPE,
				{ ...request, expectedTaskIncarnationCreatedAtEpochMs: 0 },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow();
		await expect(
			api.updateTaskCardFieldValues(
				WORKSPACE_SCOPE,
				{
					...request,
					taskCardFieldUpdate: {
						...request.taskCardFieldUpdate,
						taskCardFieldValuePatch: { externalWorkflowRunBinding: { ...binding, runId: "replacement-run" } },
					},
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toThrow();
		expect(harness.callOrder.length).toBe(writesBeforeInvalidRequest);
	});

	it("CLI 原始输入：在锁内与最新卡片合并，未传字段保留现值", async () => {
		seedWorkspace(
			createBoard({
				backlog: [createCard("task-a", { clineSettings: { providerId: "anthropic", modelId: "claude-sonnet" } })],
			}),
		);
		const { api } = createApiForTest();

		const response = await api.updateTaskCardFieldValues(
			WORKSPACE_SCOPE,
			{
				taskId: "task-a",
				taskCardFieldUpdate: {
					taskCardFieldUpdateInputKind: "kanban_cli_task_update_command_raw_arguments",
					kanbanCliTaskCardFieldUpdateRawInput: { title: "renamed" },
				},
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(response.taskCardSnapshotAfterAction.taskCard).toMatchObject({
			title: "renamed",
			prompt: "prompt of task-a",
			clineSettings: { providerId: "anthropic", modelId: "claude-sonnet" },
		});
		expect(harness.callOrder).toEqual(["boardWrite:kanban_cli_task_update"]);
	});

	it.each([
		{
			taskCardFieldUpdateInputKind: "three_state_task_card_field_value_patch",
			taskCardFieldValuePatch: { autoReviewEnabled: false },
		},
		{
			taskCardFieldUpdateInputKind: "kanban_cli_task_update_command_raw_arguments",
			kanbanCliTaskCardFieldUpdateRawInput: { autoReviewMode: "pr" },
		},
	])("旧设置是唯一补丁时不刷新时间戳", async (taskCardFieldUpdate) => {
		const original = createCard("task-r", { updatedAt: 42 });
		seedWorkspace(createBoard({ review: [original] }));
		const { api, broadcastRuntimeWorkspaceStateUpdated } = createApiForTest();
		const result = await api.updateTaskCardFieldValues(
			WORKSPACE_SCOPE,
			runtimeTaskCardActionUpdateFieldValuesRequestSchema.parse({ taskId: "task-r", taskCardFieldUpdate }),
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(result.taskCardSnapshotAfterAction.taskCard.updatedAt).toBe(42);
		expect(broadcastRuntimeWorkspaceStateUpdated).not.toHaveBeenCalled();
	});
	it("三态 patch：缺省保留、null 清除；改了会话初始化就一并清掉遗留 parentSessionId", async () => {
		seedWorkspace(
			createBoard({
				review: [
					createCard("task-r", {
						agentId: "codex",
						autoReviewEnabled: true,
						autoReviewMode: "pr",
						parentSessionId: "11111111-2222-4333-8444-555555555555",
						clineSettings: { providerId: "anthropic" },
					}),
				],
			}),
		);
		const { api } = createApiForTest();

		const response = await api.updateTaskCardFieldValues(
			WORKSPACE_SCOPE,
			{
				taskId: "task-r",
				taskCardFieldUpdate: {
					taskCardFieldUpdateInputKind: "three_state_task_card_field_value_patch",
					taskCardFieldValuePatch: {
						taskAgentSessionInitialization: null,
					},
				},
				boardMutationInitiator: "web_ui_user_gesture",
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		const updatedCard = response.taskCardSnapshotAfterAction.taskCard;
		expect(updatedCard).toMatchObject({
			agentId: "codex",
			prompt: "prompt of task-r",
		});
		expect(updatedCard).not.toHaveProperty("autoReviewEnabled");
		expect(updatedCard).not.toHaveProperty("autoReviewMode");
		expect(updatedCard.clineSettings).toEqual({ providerId: "anthropic" });
		expect(updatedCard.parentSessionId).toBeUndefined();
		expect(updatedCard.taskAgentSessionInitialization).toBeUndefined();
		expect(response.taskCardSnapshotAfterAction.boardColumnIdContainingTaskCard).toBe("review");
	});

	it("非法输入组合转成 BAD_REQUEST，不写盘", async () => {
		seedWorkspace(
			createBoard({
				backlog: [
					createCard("task-a", {
						agentId: "claude",
						taskAgentSessionInitialization: {
							sourceAgentId: "claude",
							sourceSessionId: "11111111-2222-4333-8444-555555555555",
							sourceSessionReuseMode: "resume_existing_session",
						},
					}),
				],
			}),
		);
		const { api } = createApiForTest();

		await expect(
			api.updateTaskCardFieldValues(
				WORKSPACE_SCOPE,
				{
					taskId: "task-a",
					taskCardFieldUpdate: {
						taskCardFieldUpdateInputKind: "kanban_cli_task_update_command_raw_arguments",
						kanbanCliTaskCardFieldUpdateRawInput: {
							agentId: "codex",
							taskAgentSessionInitializationMode: "fork_existing_session",
						},
					},
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message:
				"Changing the session reuse mode while switching agents also requires --agent-session-initialization-id.",
		});
		expect(harness.callOrder).toEqual([]);
	});
});

// 迁自 workspace-api.test.ts 的 setTaskPinboardPinStateOfTaskCard 段。
describe("taskCardAction.setTaskPinboardPinStateOfTaskCard", () => {
	it("置顶：写入置顶时刻与原因、不推进 updatedAt，并广播", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-review")] }));
		const { api, broadcastRuntimeWorkspaceStateUpdated, broadcastRuntimeProjectsUpdated } = createApiForTest();

		const response = await api.setTaskPinboardPinStateOfTaskCard(
			WORKSPACE_SCOPE,
			{
				taskPinboardPinAction: "pin_task_card_or_update_pin_reason",
				taskId: "task-review",
				taskPinboardPinReason: " watch it ",
				taskPinboardPinRevisitWithinMs: 259_200_000,
				boardMutationInitiator: "web_ui_user_gesture",
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(response.boardWasSaved).toBe(true);
		const pinnedCard = response.taskCardSnapshotAfterAction.taskCard;
		expect(pinnedCard.pinnedToTaskPinboardAt).toEqual(expect.any(Number));
		expect(pinnedCard.taskPinboardPinReason).toBe("watch it");
		expect(pinnedCard.taskPinboardPinRevisitWithinMs).toBe(259_200_000);
		// 置顶不是内容修改：不推进 updatedAt。
		expect(pinnedCard.updatedAt).toBe(1);
		expect(harness.callOrder).toEqual(["boardWrite:web_ui_task_card_action_pin_to_task_pinboard"]);
		expect(broadcastRuntimeWorkspaceStateUpdated).toHaveBeenCalledWith("workspace-b", "/tmp/repo-b");
		expect(broadcastRuntimeProjectsUpdated).toHaveBeenCalledWith("workspace-b");
	});

	it("取消置顶：置顶、原因和 revisit 字段一起清掉", async () => {
		seedWorkspace(
			createBoard({
				review: [
					createCard("task-review", {
						pinnedToTaskPinboardAt: 5,
						taskPinboardPinReason: "why",
						taskPinboardPinRevisitWithinMs: 259_200_000,
					}),
				],
			}),
		);
		const { api } = createApiForTest();

		const response = await api.setTaskPinboardPinStateOfTaskCard(
			WORKSPACE_SCOPE,
			{ taskPinboardPinAction: "unpin_task_card", taskId: "task-review" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(response.boardWasSaved).toBe(true);
		expect(response.taskCardSnapshotAfterAction.taskCard).not.toHaveProperty("pinnedToTaskPinboardAt");
		expect(response.taskCardSnapshotAfterAction.taskCard).not.toHaveProperty("taskPinboardPinReason");
		expect(response.taskCardSnapshotAfterAction.taskCard).not.toHaveProperty("taskPinboardPinRevisitWithinMs");
	});

	it("置顶态没变：不落盘、不广播；卡不在该项目 board 上：NOT_FOUND", async () => {
		seedWorkspace(
			createBoard({
				review: [createCard("task-review", { pinnedToTaskPinboardAt: 5, taskPinboardPinReason: "why" })],
			}),
		);
		const { api, broadcastRuntimeProjectsUpdated } = createApiForTest();

		const unchanged = await api.setTaskPinboardPinStateOfTaskCard(
			WORKSPACE_SCOPE,
			{
				taskPinboardPinAction: "pin_task_card_or_update_pin_reason",
				taskId: "task-review",
				taskPinboardPinReason: "why",
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(unchanged.boardWasSaved).toBe(false);
		await expect(
			api.setTaskPinboardPinStateOfTaskCard(
				WORKSPACE_SCOPE,
				{ taskPinboardPinAction: "unpin_task_card", taskId: "task-elsewhere" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(broadcastRuntimeProjectsUpdated).not.toHaveBeenCalled();
	});
});

describe("taskCardAction.setTaskInitiativeMembershipOfTaskCard", () => {
	const initiativeId = "11111111-1111-4111-8111-111111111111";
	const initiative = {
		initiativeId,
		title: "Attention",
		description: null,
		createdAt: 1,
		updatedAt: 1,
		archivedAt: null,
	};

	it("分配、改派与清除都保留任务内容时间并核验 incarnation", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-review", { createdAt: 10 })] }));
		const { api, broadcastRuntimeProjectsUpdated } = createApiForTest({
			findInitiativeById: async () => initiative,
		});
		const assigned = await api.setTaskInitiativeMembershipOfTaskCard(
			WORKSPACE_SCOPE,
			{ taskId: "task-review", initiativeId, expectedTaskIncarnationCreatedAtEpochMs: 10 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(assigned.boardWasSaved).toBe(true);
		expect(assigned.taskCardSnapshotAfterAction.taskCard.taskInitiativeId).toBe(initiativeId);
		expect(assigned.taskCardSnapshotAfterAction.taskCard.updatedAt).toBe(1);
		const unchanged = await api.setTaskInitiativeMembershipOfTaskCard(
			WORKSPACE_SCOPE,
			{ taskId: "task-review", initiativeId, expectedTaskIncarnationCreatedAtEpochMs: 10 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(unchanged.boardWasSaved).toBe(false);
		const cleared = await api.setTaskInitiativeMembershipOfTaskCard(
			WORKSPACE_SCOPE,
			{ taskId: "task-review", initiativeId: null, expectedTaskIncarnationCreatedAtEpochMs: 10 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(cleared.taskCardSnapshotAfterAction.taskCard).not.toHaveProperty("taskInitiativeId");
		await expect(
			api.setTaskInitiativeMembershipOfTaskCard(
				WORKSPACE_SCOPE,
				{ taskId: "task-review", initiativeId, expectedTaskIncarnationCreatedAtEpochMs: 9 },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(broadcastRuntimeProjectsUpdated).toHaveBeenCalledTimes(2);
	});

	it("同归属幂等重试在 Initiative 已归档时仍返回未写入", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-review", { taskInitiativeId: initiativeId })] }));
		const { api, broadcastRuntimeProjectsUpdated } = createApiForTest({
			findInitiativeById: async () => ({ ...initiative, archivedAt: 2 }),
		});
		const response = await api.setTaskInitiativeMembershipOfTaskCard(
			WORKSPACE_SCOPE,
			{ taskId: "task-review", initiativeId, expectedTaskIncarnationCreatedAtEpochMs: 1 },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(response.boardWasSaved).toBe(false);
		expect(broadcastRuntimeProjectsUpdated).not.toHaveBeenCalled();
	});

	it("拒绝归档或不存在的 Initiative", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-review")] }));
		const { api } = createApiForTest({ findInitiativeById: async () => ({ ...initiative, archivedAt: 2 }) });
		await expect(
			api.setTaskInitiativeMembershipOfTaskCard(
				WORKSPACE_SCOPE,
				{ taskId: "task-review", initiativeId, expectedTaskIncarnationCreatedAtEpochMs: 1 },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		const missing = createApiForTest({ findInitiativeById: async () => null });
		await expect(
			missing.api.setTaskInitiativeMembershipOfTaskCard(
				WORKSPACE_SCOPE,
				{ taskId: "task-review", initiativeId, expectedTaskIncarnationCreatedAtEpochMs: 1 },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("taskCardAction.readTaskCardWithBoardColumn", () => {
	it("限定旧一世的快照请求不会返回同 ID 新卡", async () => {
		seedWorkspace(createBoard({ validation: [createCard("reused", { createdAt: 2 })] }));
		const { api } = createApiForTest();
		await expect(
			api.readTaskCardWithBoardColumn(WORKSPACE_SCOPE, {
				taskId: "reused",
				expectedTaskIncarnationCreatedAtEpochMs: 1,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
	it("找到时回传卡片、所在列与两份会话摘要；找不到时回传明确的「不存在」而不是抛错", async () => {
		seedWorkspace(createBoard({ validation: [createCard("task-v")] }), { "task-v": createSummary("task-v") });
		const { api, liveTaskSessionSummaryByTaskId } = createApiForTest();
		liveTaskSessionSummaryByTaskId.set("task-v", createSummary("task-v", { state: "running", reviewReason: null }));

		const found = await api.readTaskCardWithBoardColumn(WORKSPACE_SCOPE, { taskId: "task-v" });
		const missing = await api.readTaskCardWithBoardColumn(WORKSPACE_SCOPE, { taskId: "nope1" });

		expect(found).toMatchObject({
			taskCardLookupOutcome: "task_card_found_on_workspace_board",
			taskCardSnapshot: {
				taskCard: { id: "task-v" },
				boardColumnIdContainingTaskCard: "validation",
				taskSessionSummaryLiveInRuntimeProcessMemory: { state: "running" },
				taskSessionSummaryPersistedInWorkspaceSessionsFile: { state: "awaiting_review" },
			},
		});
		expect(missing).toEqual({
			taskCardLookupOutcome: "task_card_not_found_on_workspace_board",
			lookedUpTaskId: "nope1",
		});
	});

	it("快照合并盘上与内存中的侧会话并附带 taskConversationSessionActivityObservations", async () => {
		const mainSummary = createSummary("task-v", {
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: 1_000,
				evidenceKind: "persisted_agent_transcript",
				activityKind: "agent_output",
			},
		});
		const persistedPeerSummary = createSummary("peer-1", {
			agentId: "claude",
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: 2_000,
				evidenceKind: "persisted_agent_transcript",
				activityKind: "agent_output",
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "task-v",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: "Peer work",
			},
		});
		const liveBtwSummary = createSummary("btw-1", {
			agentId: "codex",
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: 3_000,
				evidenceKind: "agent_lifecycle_hook_event",
				activityKind: "agent_turn_boundary",
			},
			lastAgentConversationUserHandoffObservation: {
				observedAtMs: 3_000,
				signalConfidence: "harness_turn_complete",
				turnSequence: 1,
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "task-v",
				taskConversationSessionRole: "by_the_way",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: "Side question",
			},
		});
		seedWorkspace(createBoard({ validation: [createCard("task-v")] }), {
			"task-v": mainSummary,
			"peer-1": persistedPeerSummary,
		});
		const { api, liveTaskSessionSummaryByTaskId } = createApiForTest();
		liveTaskSessionSummaryByTaskId.set("btw-1", liveBtwSummary);

		const found = await api.readTaskCardWithBoardColumn(WORKSPACE_SCOPE, { taskId: "task-v" });
		if (found.taskCardLookupOutcome !== "task_card_found_on_workspace_board")
			throw new Error("Expected task-v to be found.");
		expect(found.taskCardSnapshot.taskConversationSessionActivityObservations).toEqual([
			{
				sessionId: "task-v",
				role: "main",
				agentId: "claude",
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: 1_000,
					evidenceKind: "persisted_agent_transcript",
					activityKind: "agent_output",
				},
				lastAgentConversationUserHandoffObservation: null,
			},
			{
				sessionId: "btw-1",
				role: "by_the_way",
				agentId: "codex",
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: 3_000,
					evidenceKind: "agent_lifecycle_hook_event",
					activityKind: "agent_turn_boundary",
				},
				lastAgentConversationUserHandoffObservation: {
					observedAtMs: 3_000,
					signalConfidence: "harness_turn_complete",
					turnSequence: 1,
				},
			},
			{
				sessionId: "peer-1",
				role: "task_collaborator",
				agentId: "claude",
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: 2_000,
					evidenceKind: "persisted_agent_transcript",
					activityKind: "agent_output",
				},
				lastAgentConversationUserHandoffObservation: null,
			},
		]);

		// 变更动作返回的 taskCardSnapshotAfterAction 同样携带一致的各会话观测列表。
		const pinned = await api.setTaskPinboardPinStateOfTaskCard(
			WORKSPACE_SCOPE,
			{
				taskId: "task-v",
				taskPinboardPinAction: "pin_task_card_or_update_pin_reason",
				taskPinboardPinReason: null,
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(pinned.taskCardSnapshotAfterAction.taskConversationSessionActivityObservations).toEqual(
			found.taskCardSnapshot.taskConversationSessionActivityObservations,
		);
	});

	it("快照过滤归属其他任务的内存主会话摘要，防止跨卡泄漏交棒时间", async () => {
		seedWorkspace(
			createBoard({ review: [createCard("task-a", { mainTaskConversationSessionId: "shared-session" })] }),
		);
		const { api, liveTaskSessionSummaryByTaskId } = createApiForTest();
		liveTaskSessionSummaryByTaskId.set(
			"shared-session",
			createSummary("shared-session", {
				lastAgentConversationUserHandoffObservation: {
					observedAtMs: 9_000,
					signalConfidence: "harness_turn_complete",
					turnSequence: 1,
				},
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-b",
					taskConversationSessionRole: "main",
					taskConversationSessionContextSource: "main",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			}),
		);
		const found = await api.readTaskCardWithBoardColumn(WORKSPACE_SCOPE, { taskId: "task-a" });
		if (found.taskCardLookupOutcome !== "task_card_found_on_workspace_board")
			throw new Error("Expected task-a to be found.");
		expect(found.taskCardSnapshot.taskSessionSummaryLiveInRuntimeProcessMemory).toBeNull();
		expect(found.taskCardSnapshot.taskConversationSessionActivityObservations).toEqual([
			{
				sessionId: "shared-session",
				role: "main",
				agentId: null,
				lastEffectiveAgentConversationActivityObservation: null,
				lastAgentConversationUserHandoffObservation: null,
			},
		]);
	});
});

describe("关联预览动作的一世身份门禁", () => {
	it("评论保存前读到旧卡后才同 ID 重建，最终写入在 board 锁内拒绝修改新卡", async () => {
		seedWorkspace(createBoard({ review: [createCard("reused")] }));
		const { api } = createApiForTest();
		const beforeCommentSave = await api.readTaskCardWithBoardColumn(WORKSPACE_SCOPE, {
			taskId: "reused",
			expectedTaskIncarnationCreatedAtEpochMs: 1,
		});
		if (beforeCommentSave.taskCardLookupOutcome !== "task_card_found_on_workspace_board")
			throw new Error("测试中的旧卡应存在。");
		const recreatedTaskCard = createCard("reused", {
			createdAt: 2,
			taskCommentEntries: [
				{ taskCommentEntryId: "new-task-comment", commentText: "新卡评论", createdAt: 2, updatedAt: 2 },
			],
		});
		seedWorkspace(createBoard({ review: [recreatedTaskCard] }));
		await expect(
			api.updateTaskCardFieldValues(
				WORKSPACE_SCOPE,
				{
					taskId: "reused",
					expectedTaskIncarnationCreatedAtEpochMs: beforeCommentSave.taskCardSnapshot.taskCard.createdAt,
					taskCardFieldUpdate: {
						taskCardFieldUpdateInputKind: "three_state_task_card_field_value_patch",
						taskCardFieldValuePatch: {
							taskCommentEntries: [
								{ taskCommentEntryId: "old-task-comment", commentText: "旧卡评论", createdAt: 1, updatedAt: 1 },
							],
						},
					},
					boardMutationInitiator: "web_ui_user_gesture",
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readBoard().columns.find((column) => column.id === "review")?.cards).toEqual([recreatedTaskCard]);
		expect(harness.callOrder).toEqual([]);
	});

	it("旧卡的改名、启动、移列和删除都拒绝影响同 ID 新卡", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("reused", { createdAt: 2 })] }));
		const { api, runtimeApi, workspaceApi } = createApiForTest();
		const request = {
			taskId: "reused",
			expectedTaskIncarnationCreatedAtEpochMs: 1,
			boardMutationInitiator: "web_ui_user_gesture" as const,
		};
		for (const operation of [
			() =>
				api.updateTaskCardFieldValues(
					WORKSPACE_SCOPE,
					{
						...request,
						taskCardFieldUpdate: {
							taskCardFieldUpdateInputKind: "three_state_task_card_field_value_patch",
							taskCardFieldValuePatch: { title: "不应写入" },
						},
					},
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
				),
			() =>
				api.startTaskCardAgentSessionMovingItIntoInProgress(
					WORKSPACE_SCOPE,
					request,
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
				),
			() =>
				api.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects(
					WORKSPACE_SCOPE,
					{ ...request, targetBoardColumnId: "validation" },
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
				),
			() =>
				api.permanentlyDeleteTaskCardsWithFullResourceCleanup(
					WORKSPACE_SCOPE,
					{
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: ["reused"],
						},
						expectedTaskIncarnationCreatedAtEpochMsByTaskId: { reused: 1 },
						boardMutationInitiator: "web_ui_user_gesture",
					},
					KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
				),
		])
			await expect(operation()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readBoard().columns[0]?.cards[0]?.title).toBe("title of reused");
		expect(runtimeApi.startTaskSession).not.toHaveBeenCalled();
		expect(workspaceApi.ensureWorktree).not.toHaveBeenCalled();
		expect(harness.callOrder).toEqual([]);
	});
	it("旧卡的交棒请求在会话副作用之前就被拒绝", async () => {
		seedWorkspace(createBoard({ in_progress: [createCard("reused", { createdAt: 2 })] }));
		const { api, runtimeApi } = createApiForTest();
		await expect(
			api.moveTaskCardIntoReviewByHandingTurnToUser(
				WORKSPACE_SCOPE,
				{
					taskId: "reused",
					expectedTaskIncarnationCreatedAtEpochMs: 1,
					boardMutationInitiator: "web_ui_user_gesture",
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(runtimeApi.transitionTaskToReview).not.toHaveBeenCalled();
	});
});

describe("taskCardAction.moveTaskCardIntoDone… 的 Post-Deploy Verification 门禁", () => {
	function createFakePostDeployVerificationDoneEntryGate(
		decision: Awaited<
			ReturnType<
				NonNullable<
					Parameters<typeof createTaskCardActionApi>[0]["postDeployVerificationDoneEntryGate"]
				>["authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone"]
			>
		>,
	) {
		return {
			authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone: vi.fn(async () => {
				harness.callOrder.push("authorizePostDeployVerificationDoneEntry");
				return decision;
			}),
			finalizePostDeployVerificationClosureAfterTaskCardMovedIntoDone: vi.fn(async () => {
				harness.callOrder.push("finalizePostDeployVerificationClosure");
				return "closed_into_done_with_unchecked_items_reasoned" as const;
			}),
			revokePostDeployVerificationDoneEntryAuthorizationAfterMoveIntoDoneFailed: vi.fn(async () => {
				harness.callOrder.push("revokePostDeployVerificationDoneEntryAuthorization");
			}),
		};
	}

	it("未勾项缺原因：PRECONDITION_FAILED（带机读前缀），卡不动、不停会话", async () => {
		seedWorkspace(createBoard({ validation: [createCard("task-v")] }));
		const gate = createFakePostDeployVerificationDoneEntryGate({
			postDeployVerificationDoneEntryGateDecision:
				"move_into_done_rejected_because_unchecked_items_lack_closure_reasons",
			uncheckedChecklistItemsMissingClosureReason: [{ checklistItemId: "authored:x", checklistItemLabel: "断言 X" }],
		});
		const { api } = createApiForTest({ postDeployVerificationDoneEntryGate: gate });

		await expect(
			api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
				WORKSPACE_SCOPE,
				{
					taskId: "task-v",
					boardMutationInitiator: "web_ui_user_gesture",
					taskCommentToAppendWhenMovingIntoDone: {
						taskCommentEntryId: "blocked-comment",
						commentText: "不应被保存",
					},
				},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
			),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringMatching(
				/^POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS:.*authored:x \(断言 X\)/,
			),
		});
		expect(readColumnTaskIds("validation")).toEqual(["task-v"]);
		expect(
			readBoard().columns.find((column) => column.id === "validation")?.cards[0].taskCommentEntries,
		).toBeUndefined();
		expect(harness.callOrder).toEqual(["authorizePostDeployVerificationDoneEntry"]);
		expect(gate.authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone).toHaveBeenCalledWith(
			expect.objectContaining({
				workspaceId: WORKSPACE_SCOPE.workspaceId,
				taskId: "task-v",
				boardColumnIdOfTaskCardBeforeMove: "validation",
			}),
		);
	});

	it("放行：移列后结案，再停会话、删 worktree；原因原样交给门禁，响应带结案结局", async () => {
		seedWorkspace(createBoard({ validation: [createCard("task-v")] }));
		const gate = createFakePostDeployVerificationDoneEntryGate({
			postDeployVerificationDoneEntryGateDecision: "move_into_done_authorized_with_closure_authorization_in_flight",
			anticipatedPostDeployVerificationClosureOutcome: "closed_into_done_with_unchecked_items_reasoned",
		});
		const { api } = createApiForTest({ postDeployVerificationDoneEntryGate: gate });
		const closure = {
			closureReasonAppliedToRemainingUncheckedChecklistItems: {
				uncheckedChecklistItemClosureReasonCode: "manual_reproduction_cost_exceeds_verification_value" as const,
			},
		};

		const response = await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{
				taskId: "task-v",
				boardMutationInitiator: "web_ui_user_gesture",
				postDeployVerificationDoneEntryClosure: closure,
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(harness.callOrder).toEqual([
			"authorizePostDeployVerificationDoneEntry",
			"stopTaskSession:task-v",
			"stopTaskSession:__detail_terminal__:task-v",
			"verifyRecoverableArchive",
			"boardWrite:web_ui_task_card_action_move_into_done",
			"finalizePostDeployVerificationClosure",
			"deleteWorktree:task-v:unspecified",
		]);
		expect(readColumnTaskIds("trash")).toEqual(["task-v"]);
		expect(response.postDeployVerificationClosureOutcome).toBe("closed_into_done_with_unchecked_items_reasoned");
		expect(gate.authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone).toHaveBeenCalledWith(
			expect.objectContaining({ postDeployVerificationDoneEntryClosure: closure }),
		);
		expect(gate.revokePostDeployVerificationDoneEntryAuthorizationAfterMoveIntoDoneFailed).not.toHaveBeenCalled();
	});

	it("不受门禁：照常移列，不结案、不撤销", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-r")] }));
		const gate = createFakePostDeployVerificationDoneEntryGate({
			postDeployVerificationDoneEntryGateDecision: "task_not_subject_to_post_deploy_verification_done_entry_gate",
		});
		const { api } = createApiForTest({ postDeployVerificationDoneEntryGate: gate });

		const response = await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{ taskId: "task-r" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		expect(readColumnTaskIds("trash")).toEqual(["task-r"]);
		expect(response.postDeployVerificationClosureOutcome).toBeNull();
		expect(gate.finalizePostDeployVerificationClosureAfterTaskCardMovedIntoDone).not.toHaveBeenCalled();
		expect(gate.revokePostDeployVerificationDoneEntryAuthorizationAfterMoveIntoDoneFailed).not.toHaveBeenCalled();
	});
});

describe("taskCardAction 的意图种类与发起方标注按请求来源区分", () => {
	it("页面请求：web_ui_task_card_action_* 意图，浏览器声明的发起方合成为该卡全部变更种类的标注", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-r")] }));
		const { api } = createApiForTest();

		await api.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects(
			WORKSPACE_SCOPE,
			{ taskId: "task-r", targetBoardColumnId: "validation", boardMutationInitiator: "web_ui_user_gesture" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		const [capturedIntent] = readCapturedTaskMutationIntents();
		expect(capturedIntent).toMatchObject({
			taskMutationIntentKind: "web_ui_task_card_action_move_between_non_trash_columns",
			resolvedKanbanActor: {
				kanbanActorKind:
					"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
			},
		});
		expect(capturedIntent?.webUiBoardMutationInitiatorAnnotationsForTaskMutationEventCapture).toEqual(
			expect.arrayContaining([
				{
					taskId: "task-r",
					annotatedBoardMutationKind: "task_card_moved_between_non_trash_board_columns",
					boardMutationInitiator: "web_ui_user_gesture",
				},
				{
					taskId: "task-r",
					annotatedBoardMutationKind: "task_card_field_value_changed",
					boardMutationInitiator: "web_ui_user_gesture",
				},
			]),
		);
	});

	it("页面请求不声明发起方：不附标注（账本如实记缺标注）", async () => {
		seedWorkspace(createBoard({ review: [createCard("task-r")] }));
		const { api } = createApiForTest();

		await api.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects(
			WORKSPACE_SCOPE,
			{ taskId: "task-r", targetBoardColumnId: "validation" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);

		expect(
			readCapturedTaskMutationIntents()[0]?.webUiBoardMutationInitiatorAnnotationsForTaskMutationEventCapture,
		).toBeUndefined();
	});

	it("CLI 请求：沿用迁移前的 kanban_cli_task_* 意图名，带了发起方也不附标注（CLI 永远不记为用户）", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("task-a")], review: [createCard("task-r")] }));
		const { api } = createApiForTest();

		await api.startTaskCardAgentSessionMovingItIntoInProgress(
			WORKSPACE_SCOPE,
			{ taskId: "task-a", boardMutationInitiator: "web_ui_user_gesture" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);
		await api.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree(
			WORKSPACE_SCOPE,
			{ taskId: "task-r" },
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
		);

		const capturedIntents = readCapturedTaskMutationIntents().filter(
			(intent) => intent.taskMutationIntentKind !== "task_closure_operation_progress_changed",
		);
		expect(capturedIntents.map((intent) => intent.taskMutationIntentKind)).toEqual([
			"kanban_cli_task_start_move_to_in_progress",
			"kanban_cli_task_trash",
		]);
		for (const capturedIntent of capturedIntents) {
			expect(capturedIntent.resolvedKanbanActor.kanbanActorKind).toBe(
				"kanban_cli_invocation_without_task_or_session_environment",
			);
			expect(capturedIntent.webUiBoardMutationInitiatorAnnotationsForTaskMutationEventCapture).toBeUndefined();
		}
	});
});

// 单独验证串行器的跨卡语义：不同卡互不等待，多卡命令等齐每张卡之前的命令。
describe("createTaskCardActionPerTaskCommandSerializer", () => {
	it("同卡串行、异卡并行；前一条失败不阻塞后一条", async () => {
		const serializer = createTaskCardActionPerTaskCommandSerializer();
		const events: string[] = [];
		const firstCommandOnCardA = createDeferred<void>();

		const firstOnCardA = serializer.runTaskCardActionCommandSeriallyForTaskCards("w", ["a"], async () => {
			events.push("a1:start");
			await firstCommandOnCardA.promise;
			events.push("a1:end");
			throw new Error("a1 failed");
		});
		const secondOnCardA = serializer.runTaskCardActionCommandSeriallyForTaskCards("w", ["a"], async () => {
			events.push("a2:run");
			return "a2";
		});
		const onCardB = serializer.runTaskCardActionCommandSeriallyForTaskCards("w", ["b"], async () => {
			events.push("b:run");
			return "b";
		});
		const onCardsAAndB = serializer.runTaskCardActionCommandSeriallyForTaskCards("w", ["a", "b"], async () => {
			events.push("ab:run");
			return "ab";
		});
		// 同名卡在另一个项目：不是同一张卡，不排队。
		const onCardAOfAnotherWorkspace = serializer.runTaskCardActionCommandSeriallyForTaskCards(
			"w2",
			["a"],
			async () => {
				events.push("w2a:run");
				return "w2a";
			},
		);

		await expect(onCardB).resolves.toBe("b");
		await expect(onCardAOfAnotherWorkspace).resolves.toBe("w2a");
		expect(events).not.toContain("a2:run");
		expect(events).not.toContain("ab:run");

		firstCommandOnCardA.resolve();
		await expect(firstOnCardA).rejects.toThrow("a1 failed");
		await expect(secondOnCardA).resolves.toBe("a2");
		await expect(onCardsAAndB).resolves.toBe("ab");
		expect(events.indexOf("a1:end")).toBeLessThan(events.indexOf("a2:run"));
		expect(events.indexOf("a2:run")).toBeLessThan(events.indexOf("ab:run"));
	});
});

describe("自己的 Task 改名与异步建议回填", () => {
	it("拒绝没有身份的 CLI 调用，不写 board", async () => {
		const { api } = createApiForTest();
		await expect(
			api.renameCurrentTask(
				WORKSPACE_SCOPE,
				{ title: "新名称", reason: "范围明确" },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_KANBAN_CLI,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(harness.callOrder).toEqual([]);
	});
	it("按环境身份原子改名与追加原因，同名重试不重复写入", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("task-a"), createCard("task-b")] }));
		const { api } = createApiForTest();
		const evidence: KanbanRequestOriginActorEvidence = {
			decodedCliActorClaimsRequestHeader: {
				cliActorClaimsRequestHeaderStatus: "present",
				claims: collectKanbanCliInvocationEnvironmentActorClaims({
					environment: { KANBAN_TASK_ID: "task-a", KANBAN_PROJECT_PATH: WORKSPACE_SCOPE.workspacePath },
					invokingKanbanCliCodeVersion: "test",
					invokingProcessWorkingDirectory: "/wrong-cwd",
				}),
			},
		};
		await api.renameCurrentTask(WORKSPACE_SCOPE, { title: "[FIX]明确任务结果", reason: "核对持久范围" }, evidence);
		await api.renameCurrentTask(WORKSPACE_SCOPE, { title: "[FIX]明确任务结果", reason: "重复调用" }, evidence);
		const [renamed, other] = readBoard().columns[0].cards;
		expect(renamed.title).toBe("[FIX]明确任务结果");
		expect(renamed.taskCommentEntries).toHaveLength(1);
		expect(renamed.taskCommentEntries?.[0].commentText).toContain("title of task-a → [FIX]明确任务结果");
		expect(renamed.taskCommentEntries?.[0].commentText).toContain("核对持久范围");
		expect(other.title).toBe("title of task-b");
		expect(harness.callOrder.filter((value) => value.startsWith("boardWrite:"))).toHaveLength(1);
	});
	it("迟到的 AI 建议不能覆盖已经变更的描述", async () => {
		seedWorkspace(createBoard({ backlog: [createCard("task-a", { prompt: "已经编辑的描述" })] }));
		const { api } = createApiForTest();
		await api.updateTaskCardFieldValues(
			WORKSPACE_SCOPE,
			{
				taskId: "task-a",
				taskCardFieldUpdate: {
					taskCardFieldUpdateInputKind: "three_state_task_card_field_value_patch",
					taskCardFieldValuePatch: { title: "AI 名称" },
				},
				expectedTaskTitleAndPromptForAiNameBackfill: { title: "title of task-a", prompt: "旧描述" },
			},
			KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_FROM_WEB_UI_PAGE,
		);
		expect(readBoard().columns[0].cards[0].title).toBe("title of task-a");
		expect(harness.callOrder).toEqual([]);
	});
});
