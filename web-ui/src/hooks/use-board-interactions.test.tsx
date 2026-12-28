import { act, type Dispatch, type ReactElement, type SetStateAction, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoardInteractions } from "@/hooks/use-board-interactions";
import type { UseTaskSessionsResult } from "@/hooks/use-task-sessions";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	discardAllPendingWebUiBoardMutationInitiatorRecords,
	readPendingWebUiBoardMutationInitiatorForTaskCardAspect,
} from "@/state/web-ui-board-mutation-initiator-records-pending-until-successful-save-state";
import {
	readPendingTaskCardCommandBoardOverlayEntries,
	resetPendingTaskCardCommandBoardOverlayStore,
} from "@/stores/pending-task-card-command-board-overlay-store";
import { getTaskAgentSessionStartRequestInFlightPhase } from "@/stores/task-agent-session-start-request-in-flight-store";
import { clearAllTaskCardActionCommandsInFlight } from "@/stores/task-card-action-commands-in-flight-store";
import { resetWorkspaceMetadataStore, setTaskWorkspaceSnapshot } from "@/stores/workspace-metadata-store";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";

const notifyErrorMock = vi.hoisted(() => vi.fn());
const showAppToastMock = vi.hoisted(() => vi.fn());

vi.mock("@/components/app-toaster", () => ({
	notifyError: notifyErrorMock,
	showAppToast: showAppToastMock,
}));

// 卡片动作走 taskCardAction（见 task-card-action-commands-for-any-workspace.ts）：断言命令入参，而不是浏览器
// 自己停会话 / 删 worktree / 起会话。缺省实现返回「成功、卡已到目标列」的动作后快照。
const taskCardActionQueryMocks = vi.hoisted(() => ({
	startTaskCardAgentSessionMovingItIntoInProgressInWorkspace: vi.fn(),
	moveTaskCardIntoReviewByHandingTurnToUserInWorkspace: vi.fn(),
	moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace: vi.fn(),
	moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktreeInWorkspace: vi.fn(),
	restoreTaskCardFromDoneIntoReviewResumingAgentSessionInWorkspace: vi.fn(),
	permanentlyDeleteTaskCardsWithFullResourceCleanupInWorkspace: vi.fn(),
	updateTaskCardFieldValuesInWorkspace: vi.fn(),
	setTaskPinboardPinStateOfTaskCardInWorkspace: vi.fn(),
	readTaskCardWithBoardColumnInWorkspace: vi.fn(),
}));
vi.mock("@/runtime/task-card-action-query", () => taskCardActionQueryMocks);

function makeTaskCardSnapshotAfterAction(taskId: string, boardColumnIdContainingTaskCard: BoardColumnId) {
	return {
		taskCard: createTask(taskId, taskId, 1),
		boardColumnIdContainingTaskCard,
		taskSessionSummaryLiveInRuntimeProcessMemory: null,
		taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
	};
}

function resetTaskCardActionQueryMocksToSucceed(): void {
	taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace.mockReset();
	taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace.mockImplementation(
		async (_workspaceId: string, request: { taskId: string }) => ({
			boardColumnIdOfTaskCardBeforeAction: "backlog",
			taskCardWasMovedIntoInProgressColumnByThisAction: true,
			agentSessionStartOutcome: "agent_session_started",
			agentSessionStartFailureMessage: null,
			ensuredTaskWorktreeWarningMessage: null,
			startedAgentSessionSummary: null,
			taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction(request.taskId, "in_progress"),
		}),
	);
	taskCardActionQueryMocks.moveTaskCardIntoReviewByHandingTurnToUserInWorkspace.mockReset();
	taskCardActionQueryMocks.moveTaskCardIntoReviewByHandingTurnToUserInWorkspace.mockImplementation(
		async (_workspaceId: string, request: { taskId: string }) => ({
			agentTurnHandoffToUserOutcome: "agent_turn_handed_to_user",
			agentTurnHandoffToUserFailureMessage: null,
			taskCardWasMovedIntoReviewColumnByThisAction: true,
			taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction(request.taskId, "review"),
		}),
	);
	taskCardActionQueryMocks.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace.mockReset();
	taskCardActionQueryMocks.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace.mockImplementation(
		async (_workspaceId: string, request: { taskId: string; targetBoardColumnId: BoardColumnId }) => ({
			boardColumnIdOfTaskCardBeforeAction: "review",
			taskCardPlacementWasChangedByThisAction: true,
			taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction(request.taskId, request.targetBoardColumnId),
		}),
	);
	taskCardActionQueryMocks.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktreeInWorkspace.mockReset();
	taskCardActionQueryMocks.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktreeInWorkspace.mockImplementation(
		async (_workspaceId: string, request: { taskId: string }) => ({
			boardColumnIdOfTaskCardBeforeAction: "review",
			taskCardWasAlreadyInTrashColumnSoNoSessionOrWorktreeCleanupRan: false,
			taskAgentSessionStopWasRequested: true,
			taskWorktreeDeletionResult: { taskWorktreeWasRemoved: true, taskWorktreeDeletionErrorMessage: null },
			taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction(request.taskId, "trash"),
		}),
	);
	taskCardActionQueryMocks.restoreTaskCardFromDoneIntoReviewResumingAgentSessionInWorkspace.mockReset();
	taskCardActionQueryMocks.restoreTaskCardFromDoneIntoReviewResumingAgentSessionInWorkspace.mockImplementation(
		async (_workspaceId: string, request: { taskId: string }) => ({
			taskCardRestoreFromDoneOutcome: "agent_session_resumed_and_task_card_kept_in_review",
			taskCardRestoreFromDoneFailureMessage: null,
			ensuredTaskWorktreeWarningMessage: null,
			resumedAgentSessionSummary: null,
			taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction(request.taskId, "review"),
		}),
	);
	taskCardActionQueryMocks.permanentlyDeleteTaskCardsWithFullResourceCleanupInWorkspace.mockReset();
	taskCardActionQueryMocks.permanentlyDeleteTaskCardsWithFullResourceCleanupInWorkspace.mockImplementation(
		async (
			_workspaceId: string,
			request: { permanentlyDeletedTaskCardSelection: { selectedTaskIds?: string[] } },
		) => ({
			permanentlyDeletedTaskCards: (request.permanentlyDeletedTaskCardSelection.selectedTaskIds ?? []).map(
				(taskId) => ({
					deletedTaskCard: createTask(taskId, taskId, 1),
					boardColumnIdOfDeletedTaskCardBeforeDeletion: "review",
					taskSessionSummaryPersistedInWorkspaceSessionsFileBeforeDeletion: null,
					taskWorktreeDeletionResult: { taskWorktreeWasRemoved: true, taskWorktreeDeletionErrorMessage: null },
				}),
			),
		}),
	);
	taskCardActionQueryMocks.updateTaskCardFieldValuesInWorkspace.mockReset();
	taskCardActionQueryMocks.setTaskPinboardPinStateOfTaskCardInWorkspace.mockReset();
	taskCardActionQueryMocks.readTaskCardWithBoardColumnInWorkspace.mockReset();
	taskCardActionQueryMocks.readTaskCardWithBoardColumnInWorkspace.mockResolvedValue({
		taskCardLookupOutcome: "task_card_not_found_on_workspace_board",
		lookedUpTaskId: "task-1",
	});
}

// cf427：启动前等「本页面新建的卡已被 runtime 确认落盘」。缺省放行；个别用例改成落盘失败。
const waitForNewTaskCardPersistedByRuntimeMock = vi.hoisted(() =>
	vi.fn(async (): Promise<{ ok: true } | { ok: false; message: string }> => ({ ok: true })),
);
vi.mock("@/state/new-backlog-task-cards-awaiting-runtime-persistence-before-agent-session-start", () => ({
	waitForNewTaskCardPersistedByRuntimeBeforeAgentSessionStart: waitForNewTaskCardPersistedByRuntimeMock,
}));

function createTask(taskId: string, prompt: string, createdAt: number): BoardCard {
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

function createBoard(): BoardData {
	return {
		columns: [
			{
				id: "backlog",
				title: "Backlog",
				cards: [createTask("task-1", "Backlog task", 1)],
			},
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
}

function createRunningSession(
	taskId: string,
	overrides: Partial<RuntimeTaskSessionSummary> = {},
): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId: "claude",
		workspacePath: null,
		pid: 1234,
		startedAt: Date.now(),
		updatedAt: Date.now(),
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...overrides,
	};
}

function createBoardWithTaskInColumn(taskId: string, columnId: BoardData["columns"][number]["id"]): BoardData {
	const columns: BoardData["columns"] = [
		{ id: "backlog", title: "Backlog", cards: [] },
		{ id: "in_progress", title: "In Progress", cards: [] },
		{ id: "review", title: "Review", cards: [] },
		{ id: "validation", title: "Validation", cards: [] },
		{ id: "trash", title: "Done", cards: [] },
	];
	for (const column of columns) {
		if (column.id === columnId) {
			column.cards = [createTask(taskId, "Mapped task", 1)];
		}
	}
	return { columns };
}

function createBoardWithReviewTaskIds(
	reviewTaskIds: string[],
	otherColumnCardsByColumnId?: Partial<Record<BoardData["columns"][number]["id"], BoardCard[]>>,
): BoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: otherColumnCardsByColumnId?.backlog ?? [] },
			{ id: "in_progress", title: "In Progress", cards: otherColumnCardsByColumnId?.in_progress ?? [] },
			{
				id: "review",
				title: "Review",
				cards: reviewTaskIds.map((taskId, index) => createTask(taskId, `Review task ${taskId}`, index + 1)),
			},
			{ id: "validation", title: "Validation", cards: otherColumnCardsByColumnId?.validation ?? [] },
			{ id: "trash", title: "Done", cards: otherColumnCardsByColumnId?.trash ?? [] },
		],
	};
}

const NOOP_FETCH_WORKSPACE_INFO = async (): Promise<null> => null;
const NOOP_SEND_TASK_INPUT = async (): Promise<{ ok: boolean }> => ({ ok: true });

interface HookSnapshot {
	handleAddReviewComments: (taskId: string, text: string) => Promise<void>;
	handleSendReviewComments: (taskId: string, text: string) => Promise<void>;
	handleRestoreTaskFromTrash: (taskId: string) => void;
	handleOpenDeleteTask: (taskId: string) => void;
	handleConfirmDeleteTask: () => void;
	deleteTaskTarget: BoardCard | null;
	handleStartTask: (taskId: string) => void;
	handleCardSelect: (taskId: string) => void;
	handleMoveReviewCardToTrash: (taskId: string) => void;
	handleMoveCardToValidation: (taskId: string) => void;
	isMoveToDoneConfirmOpen: boolean;
	confirmMoveToDone: () => void;
	taskCommentBeforeMoveIntoDone: ReturnType<typeof useBoardInteractions>["taskCommentBeforeMoveIntoDone"];
	confirmTaskCommentBeforeMoveIntoDone: ReturnType<
		typeof useBoardInteractions
	>["confirmTaskCommentBeforeMoveIntoDone"];
	cancelMoveToDone: () => void;
	handleMoveCardToReview: (taskId: string) => void;
	moveToReviewLoadingById: Record<string, boolean>;
	completePostDeployVerificationMoveToDone: (taskId: string, fromColumnId: BoardColumnId) => Promise<{ ok: boolean }>;
}

async function submitExplicitClosureResult(snapshot: HookSnapshot) {
	const request = snapshot.taskCommentBeforeMoveIntoDone.request;
	if (!request) throw new Error("应先显示结案表单。");
	await act(async () =>
		snapshot.confirmTaskCommentBeforeMoveIntoDone("结案说明", {
			closureRequestId: request.closureRequestId,
			expectedTaskUpdatedAtEpochMs: request.expectedTaskUpdatedAtEpochMs,
			details: { outcome: "delivery_accepted", evidence: [], acceptedDeliverables: [] },
			selectedArtifactRelativePaths: [],
		}),
	);
}

function createRect(width: number, height: number): DOMRect {
	return {
		x: 0,
		y: 0,
		left: 0,
		top: 0,
		width,
		height,
		right: width,
		bottom: height,
		toJSON: () => ({}),
	} as DOMRect;
}

function HookHarness({
	board,
	selectedCard = null,
	selectedTaskId = null,
	setSelectedTaskIdOverride,
	sendTaskSessionInput = NOOP_SEND_TASK_INPUT,
	sendTaskChatMessage = NOOP_SEND_TASK_INPUT,
	initialSessions,
	captureSameSectionNeighborFocusNavigationAfterValidationMove,
	onSnapshot,
	onSessionsControl,
	currentProjectId = "project-1",
}: {
	currentProjectId?: string;
	board: BoardData;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	selectedCard?: { card: BoardCard; column: { id: "backlog" | "in_progress" | "review" | "trash" } } | null;
	selectedTaskId?: string | null;
	setSelectedTaskIdOverride?: Dispatch<SetStateAction<string | null>>;
	sendTaskSessionInput?: UseTaskSessionsResult["sendTaskSessionInput"];
	sendTaskChatMessage?: UseTaskSessionsResult["sendTaskChatMessage"];
	initialSessions?: Record<string, RuntimeTaskSessionSummary>;
	captureSameSectionNeighborFocusNavigationAfterValidationMove?: (taskId: string) => (() => void) | null;
	onSnapshot?: (snapshot: HookSnapshot) => void;
	onSessionsControl?: (control: {
		setSessions: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>>;
	}) => void;
}): null {
	const [sessions, setSessions] = useState<Record<string, RuntimeTaskSessionSummary>>(initialSessions ?? {});
	const [, setSelectedTaskId] = useState<string | null>(selectedTaskId);
	const [, setIsGitHistoryOpen] = useState(false);

	const actions = useBoardInteractions({
		board,
		sessions,
		setSessions,
		selectedCard,
		selectedTaskId,
		currentProjectId,
		setSelectedTaskId: setSelectedTaskIdOverride ?? setSelectedTaskId,
		setIsGitHistoryOpen,
		fetchTaskWorkspaceInfo: NOOP_FETCH_WORKSPACE_INFO,
		sendTaskSessionInput,
		sendTaskChatMessage,
		readyForReviewNotificationsEnabled: false,
		captureSameSectionNeighborFocusNavigationAfterValidationMove,
	});

	useEffect(() => {
		onSnapshot?.({
			handleAddReviewComments: actions.handleAddReviewComments,
			handleSendReviewComments: actions.handleSendReviewComments,
			handleRestoreTaskFromTrash: actions.handleRestoreTaskFromTrash,
			handleOpenDeleteTask: actions.handleOpenDeleteTask,
			handleConfirmDeleteTask: actions.handleConfirmDeleteTask,
			deleteTaskTarget: actions.deleteTaskTarget,
			handleStartTask: actions.handleStartTask,
			handleCardSelect: actions.handleCardSelect,
			handleMoveReviewCardToTrash: actions.handleMoveReviewCardToTrash,
			handleMoveCardToValidation: actions.handleMoveCardToValidation,
			isMoveToDoneConfirmOpen: actions.isMoveToDoneConfirmOpen,
			confirmMoveToDone: actions.confirmMoveToDone,
			taskCommentBeforeMoveIntoDone: actions.taskCommentBeforeMoveIntoDone,
			confirmTaskCommentBeforeMoveIntoDone: actions.confirmTaskCommentBeforeMoveIntoDone,
			cancelMoveToDone: actions.cancelMoveToDone,
			handleMoveCardToReview: actions.handleMoveCardToReview,
			moveToReviewLoadingById: actions.moveToReviewLoadingById,
			completePostDeployVerificationMoveToDone: actions.completePostDeployVerificationMoveToDone,
		});
	}, [
		actions.handleAddReviewComments,
		actions.handleSendReviewComments,
		actions.completePostDeployVerificationMoveToDone,
		actions.deleteTaskTarget,
		actions.handleCardSelect,
		actions.handleConfirmDeleteTask,
		actions.handleOpenDeleteTask,
		actions.handleRestoreTaskFromTrash,
		actions.handleStartTask,
		actions.handleMoveReviewCardToTrash,
		actions.handleMoveCardToValidation,
		actions.isMoveToDoneConfirmOpen,
		actions.confirmMoveToDone,
		actions.taskCommentBeforeMoveIntoDone,
		actions.confirmTaskCommentBeforeMoveIntoDone,
		actions.cancelMoveToDone,
		actions.handleMoveCardToReview,
		actions.moveToReviewLoadingById,
		onSnapshot,
	]);

	useEffect(() => {
		onSessionsControl?.({ setSessions });
	}, [onSessionsControl]);

	return null;
}

describe("useBoardInteractions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(performance, "now").mockImplementation(() => Date.now());
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
			return window.setTimeout(() => {
				callback(performance.now());
			}, 16);
		});
		vi.spyOn(window, "cancelAnimationFrame").mockImplementation((handle: number) => {
			window.clearTimeout(handle);
		});
		notifyErrorMock.mockReset();
		showAppToastMock.mockReset();
		resetTaskCardActionQueryMocksToSucceed();
		clearAllTaskCardActionCommandsInFlight();
		resetPendingTaskCardCommandBoardOverlayStore();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		vi.useRealTimers();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function renderMoveToValidationHarness(
		board: BoardData,
		initialSelectedTaskId: string | null,
		captureSameSectionNeighborFocusNavigationAfterValidationMove?: (taskId: string) => (() => void) | null,
		currentProjectId?: string,
	) {
		let currentBoard = board;
		let selectedTaskId = initialSelectedTaskId;
		let latestSnapshot: HookSnapshot | null = null;
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
		});
		const setSelectedTaskId = vi.fn<Dispatch<SetStateAction<string | null>>>((nextSelectedTaskId) => {
			selectedTaskId =
				typeof nextSelectedTaskId === "function" ? nextSelectedTaskId(selectedTaskId) : nextSelectedTaskId;
		});

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId={currentProjectId}
					board={currentBoard}
					setBoard={setBoard}
					selectedTaskId={initialSelectedTaskId}
					setSelectedTaskIdOverride={setSelectedTaskId}
					captureSameSectionNeighborFocusNavigationAfterValidationMove={
						captureSameSectionNeighborFocusNavigationAfterValidationMove
					}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		const requireSnapshot = (): HookSnapshot => {
			if (!latestSnapshot) {
				throw new Error("Expected a hook snapshot.");
			}
			return latestSnapshot;
		};

		return {
			getCurrentBoard: () => currentBoard,
			getSelectedTaskId: () => selectedTaskId,
			requireSnapshot,
			setBoard,
			setSelectedTaskId,
		};
	}

	it.each(["commit", "pr"])("旧 %s 卡交棒后从有改动到干净，全程不派发、不自动结案", async (mode) => {
		const board = createBoard();
		const card = { ...createTask("old01", "旧任务", 1), autoReviewEnabled: true, autoReviewMode: mode };
		const review = board.columns.find((column) => column.id === "review");
		if (!review) throw new Error("缺少 Review 列");
		review.cards.push(card);
		const send = vi.fn(async () => ({ ok: true }));
		const sessions = {
			old01: createRunningSession("old01", {
				state: "awaiting_review",
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
				reviewReason: "hook",
			}),
		};
		try {
			for (const changedFiles of [3, 3, 0]) {
				await act(async () => {
					setTaskWorkspaceSnapshot({
						taskId: "old01",
						path: "/tmp/old01",
						branch: "old01",
						isDetached: false,
						headCommit: "abc",
						baseCommit: null,
						commitsAheadOfBaseRef: null,
						commitsBehindBaseRef: null,
						changedFiles,
						additions: 0,
						deletions: 0,
					});
					root.render(
						<HookHarness
							board={{ ...board }}
							setBoard={() => {}}
							initialSessions={sessions}
							sendTaskChatMessage={send}
						/>,
					);
				});
				await act(async () => {
					await vi.advanceTimersByTimeAsync(650);
				});
			}
			expect(send).not.toHaveBeenCalled();
			expect(
				taskCardActionQueryMocks.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktreeInWorkspace,
			).not.toHaveBeenCalled();
		} finally {
			resetWorkspaceMetadataStore();
		}
	});
	it("仅填入保持草稿，显式发送经过统一消息出口", async () => {
		const sendTaskSessionInput = vi
			.fn<UseTaskSessionsResult["sendTaskSessionInput"]>()
			.mockResolvedValue({ ok: true });
		const sendTaskChatMessage = vi.fn(async () => ({ ok: true }));
		let latestSnapshot: HookSnapshot | null = null;
		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard()}
					setBoard={() => {}}
					sendTaskSessionInput={sendTaskSessionInput}
					sendTaskChatMessage={sendTaskChatMessage}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		await act(async () => {
			await latestSnapshot?.handleAddReviewComments("task-1", "\n提示词\n");
		});
		expect(sendTaskSessionInput).toHaveBeenCalledExactlyOnceWith("task-1", "\n提示词\n", {
			appendNewline: false,
			mode: "paste",
			requireTerminalPasteSuccess: true,
		});
		sendTaskSessionInput.mockClear();
		await act(async () => {
			const sending = latestSnapshot?.handleSendReviewComments("task-1", "审查指令");
			await vi.advanceTimersByTimeAsync(200);
			await sending;
		});
		expect(sendTaskChatMessage).toHaveBeenCalledExactlyOnceWith("task-1", "审查指令", {
			deliveryOrigin: { messageType: "human_message", sourceLabel: "评审意见" },
		});
		expect(sendTaskSessionInput).not.toHaveBeenCalled();
	});

	it("回调身份跨 board/session 更新稳定，旧回调仍读取最新卡片及会话", async () => {
		const setBoard = vi.fn();
		let snapshot: HookSnapshot | null = null;
		let updateSessions: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>> | undefined;
		const render = (board: BoardData) =>
			act(() =>
				root.render(
					<HookHarness
						board={board}
						setBoard={setBoard}
						onSnapshot={(value) => {
							snapshot = value;
						}}
						onSessionsControl={(value) => {
							updateSessions = value.setSessions;
						}}
					/>,
				),
			);
		render(createBoard());
		const first = snapshot!;
		const changedBoard = createBoard();
		changedBoard.columns[0]!.cards[0]!.title = "最新标题";
		render(changedBoard);
		act(() => updateSessions?.({ unrelated: createRunningSession("unrelated") }));
		for (const key of [
			"handleStartTask",
			"handleCardSelect",
			"handleOpenDeleteTask",
			"handleMoveReviewCardToTrash",
			"handleMoveCardToValidation",
			"handleMoveCardToReview",
			"handleRestoreTaskFromTrash",
		] as const)
			expect(snapshot![key], key).toBe(first[key]);
		act(() => first.handleOpenDeleteTask("task-1"));
		expect(snapshot!.deleteTaskTarget?.title).toBe("最新标题");
	});

	it("does not send the start command when the new card could not be saved by the runtime (cf427)", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		waitForNewTaskCardPersistedByRuntimeMock.mockResolvedValueOnce({ ok: false, message: "runtime unreachable" });
		const board = createBoardWithTaskInColumn("task-1", "in_progress");
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>();

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			(latestSnapshot as HookSnapshot | null)?.handleStartTask("task-1");
		});

		expect(waitForNewTaskCardPersistedByRuntimeMock).toHaveBeenCalledWith({
			workspaceId: "project-1",
			taskCard: expect.objectContaining({ id: "task-1" }),
		});
		expect(
			taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace,
		).not.toHaveBeenCalled();
		expect(notifyErrorMock).toHaveBeenCalledWith(expect.stringContaining("runtime unreachable"));
	});

	it("retries an In Progress task in place through the start command when no session was created", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const board = createBoardWithTaskInColumn("task-1", "in_progress");
		let currentBoard = board;
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
		});

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			(latestSnapshot as HookSnapshot | null)?.handleStartTask("task-1");
		});

		expect(taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace).toHaveBeenCalledWith(
			"project-1",
			expect.objectContaining({ taskId: "task-1", boardMutationInitiator: "web_ui_user_gesture" }),
		);
		// 浏览器不改会被保存的 board（移列与起会话都在服务端）。
		expect(currentBoard).toBe(board);
	});

	it("retries an In Progress task in place when only a never-started placeholder session exists", async () => {
		// 终端面板一挂上，运行时就会回一份占位 summary（idle、agent/pid/startedAt 全空）。启动前段失败
		// （例如建 worktree 时锁等待超时）后 sessions 里留下的就是它——此前它被当成「已有会话」，卡片再也点不起来。
		let latestSnapshot: HookSnapshot | null = null;
		const board = createBoardWithTaskInColumn("task-1", "in_progress");
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>();
		const neverStartedPlaceholderSummary = {
			taskId: "task-1",
			state: "idle",
			agentId: null,
			workspacePath: null,
			pid: null,
			startedAt: null,
			updatedAt: 1,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
		} as RuntimeTaskSessionSummary;

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					initialSessions={{ "task-1": neverStartedPlaceholderSummary }}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			(latestSnapshot as HookSnapshot | null)?.handleStartTask("task-1");
		});

		expect(taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace).toHaveBeenCalledTimes(
			1,
		);
	});

	it("does not resend the prompt for a placeholder session when the card records a previous launch", async () => {
		// 硬中断 / 运行时重启后 summary 也会退化成占位形状。卡片记着启动成功过的，就不能以原 prompt 再起一段
		// 新对话（会丢掉本可续跑的旧对话）——那属于续跑路径。
		let latestSnapshot: HookSnapshot | null = null;
		const board = createBoardWithTaskInColumn("task-1", "in_progress");
		const launchedCard = board.columns.find((column) => column.id === "in_progress")?.cards[0];
		if (launchedCard) {
			launchedCard.mostRecentlyLaunchedAgentSessionAgentId = "claude";
		}

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={vi.fn<Dispatch<SetStateAction<BoardData>>>()}
					initialSessions={{
						"task-1": {
							taskId: "task-1",
							state: "idle",
							agentId: null,
							workspacePath: null,
							pid: null,
							startedAt: null,
							updatedAt: 1,
							lastOutputAt: null,
							reviewReason: null,
							exitCode: null,
							lastHookAt: null,
							latestHookActivity: null,
						} as RuntimeTaskSessionSummary,
					}}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			(latestSnapshot as HookSnapshot | null)?.handleStartTask("task-1");
		});

		expect(
			taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace,
		).not.toHaveBeenCalled();
	});

	it("marks the start request in flight while the start command runs and clears it when the start fails", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const board = createBoardWithTaskInColumn("task-1", "in_progress");
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>();
		const observedPhases: Array<string | null> = [];
		let resolveStart: () => void = () => {};
		taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace.mockImplementation(
			() =>
				new Promise((resolve) => {
					observedPhases.push(getTaskAgentSessionStartRequestInFlightPhase("project-1", "task-1"));
					resolveStart = () =>
						resolve({
							boardColumnIdOfTaskCardBeforeAction: "in_progress",
							taskCardWasMovedIntoInProgressColumnByThisAction: false,
							agentSessionStartOutcome: "agent_session_start_failed",
							agentSessionStartFailureMessage: "spawn failed",
							ensuredTaskWorktreeWarningMessage: null,
							startedAgentSessionSummary: null,
							taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction("task-1", "in_progress"),
						});
				}),
		);

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			(latestSnapshot as HookSnapshot | null)?.handleStartTask("task-1");
		});
		await act(async () => {
			resolveStart();
		});

		// ensure worktree 与起会话合在一条服务端命令里，浏览器只看得到「准备中」这一相位。
		expect(observedPhases).toEqual(["preparing_task_worktree"]);
		expect(notifyErrorMock).toHaveBeenCalledWith("spawn failed");
		// 失败也必须清掉：否则面板永远停在「正在启动」，且重启入口一直被禁用。
		expect(getTaskAgentSessionStartRequestInFlightPhase("project-1", "task-1")).toBeNull();
	});

	it("permanently deletes one task from any column without clearing the rest of the board", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		let latestBoard: BoardData | null = null;

		const initialBoard = createBoard();
		initialBoard.columns[3] = {
			...initialBoard.columns[3]!,
			cards: [createTask("done-1", "Keep done", 10), createTask("done-2", "Keep me", 11)],
		};

		function StatefulHarness(): ReactElement {
			const [board, setBoard] = useState(initialBoard);
			useEffect(() => {
				latestBoard = board;
			}, [board]);
			return (
				<HookHarness
					board={board}
					setBoard={setBoard}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>
			);
		}

		await act(async () => {
			root.render(<StatefulHarness />);
		});

		const requireSnapshot = (): HookSnapshot => {
			if (!latestSnapshot) {
				throw new Error("Expected a hook snapshot.");
			}
			return latestSnapshot;
		};
		const requireBoard = (): BoardData => {
			if (!latestBoard) {
				throw new Error("Expected latest board.");
			}
			return latestBoard;
		};

		await act(async () => {
			requireSnapshot().handleOpenDeleteTask("task-1");
		});

		expect(requireSnapshot().deleteTaskTarget?.id).toBe("task-1");

		await act(async () => {
			requireSnapshot().handleConfirmDeleteTask();
		});

		// 永久删除走服务端命令（按 id 只选这一张并携带创建代次；停会话、删 worktree、清草稿都在服务端收尾链里）。
		expect(
			taskCardActionQueryMocks.permanentlyDeleteTaskCardsWithFullResourceCleanupInWorkspace,
		).toHaveBeenCalledWith("project-1", {
			expectedTaskIncarnationCreatedAtEpochMsByTaskId: {
				"task-1": expect.any(Number),
			},
			permanentlyDeletedTaskCardSelection: {
				permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
				selectedTaskIds: ["task-1"],
			},
			boardMutationInitiator: "web_ui_user_gesture",
		});
		// 浏览器不改会被保存的 board；显示层的「已删除」由 overlay 承担，等广播回灌。
		const doneCards = requireBoard().columns.find((column) => column.id === "trash")?.cards ?? [];
		expect(doneCards.map((card) => card.id)).toEqual(["done-1", "done-2"]);
		expect(readPendingTaskCardCommandBoardOverlayEntries("project-1")).toEqual([
			expect.objectContaining({
				taskId: "task-1",
				expectedBoardEffect: { pendingTaskCardCommandExpectedBoardEffectKind: "task_card_removed_from_board" },
			}),
		]);
	});

	it("删除在途期间切换到另一项目后，旧删除回执不会清理新项目同号任务的会话摘要", async () => {
		let resolveDelete!: (value: {
			permanentlyDeletedTaskCards: Array<{
				deletedTaskCard: BoardCard;
				boardColumnIdOfDeletedTaskCardBeforeDeletion: BoardColumnId;
				taskSessionSummaryPersistedInWorkspaceSessionsFileBeforeDeletion: null;
				taskWorktreeDeletionResult: {
					taskWorktreeWasRemoved: boolean;
					taskWorktreeDeletionErrorMessage: string | null;
				};
			}>;
		}) => void;
		taskCardActionQueryMocks.permanentlyDeleteTaskCardsWithFullResourceCleanupInWorkspace.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveDelete = resolve;
				}),
		);

		let latestSnapshot: HookSnapshot | null = null;
		let latestSessions: Record<string, RuntimeTaskSessionSummary> = {};
		let switchProject!: (nextProjectId: string, nextSessions: Record<string, RuntimeTaskSessionSummary>) => void;

		function ProjectSwitchingDeleteHarness(): ReactElement | null {
			const [projectId, setProjectId] = useState("peer-a~repo-1");
			const [board, setBoard] = useState<BoardData>(() => createBoardWithTaskInColumn("shared-id", "review"));
			const [sessions, setSessions] = useState<Record<string, RuntimeTaskSessionSummary>>(() => ({
				"shared-id": createRunningSession("shared-id", { pid: 1001 }),
			}));
			const [, setSelectedTaskId] = useState<string | null>(null);
			const [, setIsGitHistoryOpen] = useState(false);

			latestSessions = sessions;
			switchProject = (nextProjectId, nextSessions) => {
				setProjectId(nextProjectId);
				setBoard(createBoardWithTaskInColumn("shared-id", "in_progress"));
				setSessions(nextSessions);
			};

			const actions = useBoardInteractions({
				board,
				sessions,
				setSessions,
				selectedCard: null,
				selectedTaskId: null,
				currentProjectId: projectId,
				setSelectedTaskId,
				setIsGitHistoryOpen,
				fetchTaskWorkspaceInfo: NOOP_FETCH_WORKSPACE_INFO,
				sendTaskSessionInput: NOOP_SEND_TASK_INPUT,
				sendTaskChatMessage: NOOP_SEND_TASK_INPUT,
				readyForReviewNotificationsEnabled: false,
			});

			useEffect(() => {
				latestSnapshot = {
					handleAddReviewComments: actions.handleAddReviewComments,
					handleSendReviewComments: actions.handleSendReviewComments,
					handleRestoreTaskFromTrash: actions.handleRestoreTaskFromTrash,
					handleOpenDeleteTask: actions.handleOpenDeleteTask,
					handleConfirmDeleteTask: actions.handleConfirmDeleteTask,
					deleteTaskTarget: actions.deleteTaskTarget,
					handleStartTask: actions.handleStartTask,
					handleCardSelect: actions.handleCardSelect,
					handleMoveReviewCardToTrash: actions.handleMoveReviewCardToTrash,
					handleMoveCardToValidation: actions.handleMoveCardToValidation,
					isMoveToDoneConfirmOpen: actions.isMoveToDoneConfirmOpen,
					confirmMoveToDone: actions.confirmMoveToDone,
					taskCommentBeforeMoveIntoDone: actions.taskCommentBeforeMoveIntoDone,
					confirmTaskCommentBeforeMoveIntoDone: actions.confirmTaskCommentBeforeMoveIntoDone,
					cancelMoveToDone: actions.cancelMoveToDone,
					handleMoveCardToReview: actions.handleMoveCardToReview,
					moveToReviewLoadingById: actions.moveToReviewLoadingById,
					completePostDeployVerificationMoveToDone: actions.completePostDeployVerificationMoveToDone,
				};
			}, [actions]);

			return null;
		}

		await act(async () => {
			root.render(<ProjectSwitchingDeleteHarness />);
		});

		await act(async () => {
			latestSnapshot?.handleOpenDeleteTask("shared-id");
		});
		await act(async () => {
			latestSnapshot?.handleConfirmDeleteTask();
		});

		expect(
			taskCardActionQueryMocks.permanentlyDeleteTaskCardsWithFullResourceCleanupInWorkspace,
		).toHaveBeenCalledWith(
			"peer-a~repo-1",
			expect.objectContaining({
				permanentlyDeletedTaskCardSelection: {
					permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
					selectedTaskIds: ["shared-id"],
				},
			}),
		);

		// 删除 RPC 仍在途中时，用户切到另一项目，且该项目恰好有同号运行中任务。
		const projectBSession = createRunningSession("shared-id", { pid: 2002 });
		await act(async () => {
			switchProject("local-project-b", { "shared-id": projectBSession });
		});

		// 旧项目的删除回执到达：不得清掉当前项目 local-project-b 里同号任务的会话摘要。
		await act(async () => {
			resolveDelete({
				permanentlyDeletedTaskCards: [
					{
						deletedTaskCard: createTask("shared-id", "Deleted remote task", 1),
						boardColumnIdOfDeletedTaskCardBeforeDeletion: "review",
						taskSessionSummaryPersistedInWorkspaceSessionsFileBeforeDeletion: null,
						taskWorktreeDeletionResult: { taskWorktreeWasRemoved: true, taskWorktreeDeletionErrorMessage: null },
					},
				],
			});
			await Promise.resolve();
		});

		expect(latestSessions["shared-id"]).toEqual(projectBSession);
	});

	it("启动前复核走运行时，等待响应期间不乐观移出 Backlog", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		let releaseReview: (() => void) | undefined;
		taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace.mockImplementation(
			async () => {
				await new Promise<void>((resolve) => {
					releaseReview = resolve;
				});
				return {
					boardColumnIdOfTaskCardBeforeAction: "backlog",
					taskCardWasMovedIntoInProgressColumnByThisAction: false,
					agentSessionStartOutcome: "backlog_task_start_readiness_review_pending",
					agentSessionStartFailureMessage: "条件未满足，保留 Backlog。",
					ensuredTaskWorktreeWarningMessage: null,
					startedAgentSessionSummary: null,
					taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction("task-1", "backlog"),
				};
			},
		);
		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>(() => {});
		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		if (!latestSnapshot) throw new Error("缺少 Hook 快照");
		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
		});
		expect(taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace).toHaveBeenCalledWith(
			"project-1",
			expect.objectContaining({ taskId: "task-1" }),
		);
		expect(
			readPendingTaskCardCommandBoardOverlayEntries("project-1").some(
				(entry) =>
					entry.expectedBoardEffect?.pendingTaskCardCommandExpectedBoardEffectKind ===
					"task_card_moved_into_board_column",
			),
		).toBe(false);
		await act(async () => {
			releaseReview?.();
			await Promise.resolve();
		});
		expect(board.columns.find((column) => column.id === "backlog")?.cards.map((card) => card.id)).toContain("task-1");
	});

	it("starts backlog tasks immediately from detail view without waiting for card height to settle", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		let measurementCount = 0;
		const boardElement = document.createElement("section");
		boardElement.className = "kb-board";
		const taskElement = document.createElement("div");
		taskElement.dataset.taskId = "task-1";
		vi.spyOn(taskElement, "getBoundingClientRect").mockImplementation(() => {
			measurementCount += 1;
			if (measurementCount === 1) {
				return createRect(160, 44);
			}
			return createRect(160, 96);
		});
		boardElement.appendChild(taskElement);
		document.body.appendChild(boardElement);

		const board = createBoard();
		let currentBoard = board;
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
		});

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					selectedCard={{ card: board.columns[0]!.cards[0]!, column: { id: "backlog" } }}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
		});

		expect(measurementCount).toBe(0);
		// 移列在服务端，浏览器只叠 overlay（卡插到 In Progress 列顶），不改会被保存的 board。
		expect(currentBoard).toBe(board);
		expect(taskCardActionQueryMocks.startTaskCardAgentSessionMovingItIntoInProgressInWorkspace).toHaveBeenCalledWith(
			"project-1",
			expect.objectContaining({ taskId: "task-1", insertAtIndexWithinInProgressBoardColumn: 0 }),
		);
		boardElement.remove();
	});

	it("shows a warning toast when restoring a trashed task with a saved patch warning", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		const trashTask = createTask("task-trash", "Trash task", 2);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
		};
		let currentBoard = board;
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
		});
		taskCardActionQueryMocks.restoreTaskCardFromDoneIntoReviewResumingAgentSessionInWorkspace.mockResolvedValueOnce({
			taskCardRestoreFromDoneOutcome: "agent_session_resumed_and_task_card_kept_in_review",
			taskCardRestoreFromDoneFailureMessage: null,
			ensuredTaskWorktreeWarningMessage: "Saved task changes could not be reapplied automatically.",
			resumedAgentSessionSummary: null,
			taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction("task-trash", "review"),
		});

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleRestoreTaskFromTrash("task-trash");
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		// 恢复走服务端命令（移回 review → ensure worktree → 续跑），浏览器不改会被保存的 board。
		expect(
			taskCardActionQueryMocks.restoreTaskCardFromDoneIntoReviewResumingAgentSessionInWorkspace,
		).toHaveBeenCalledWith("project-1", expect.objectContaining({ taskId: "task-trash" }));
		expect(currentBoard).toBe(board);
		expect(showAppToastMock).toHaveBeenCalledWith({
			intent: "warning",
			icon: "warning-sign",
			message: "Saved task changes could not be reapplied automatically.",
			timeout: 7000,
		});
	});

	// 恢复失败时服务端把卡移回 Done：动作后快照与 overlay 的期望（在 Review）不符，overlay 立即撤掉，不盖住真相。
	it("drops the restore overlay right away when the runtime moved the card back into Done", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [createTask("task-trash", "Trash task", 2)] },
			],
		};
		taskCardActionQueryMocks.restoreTaskCardFromDoneIntoReviewResumingAgentSessionInWorkspace.mockResolvedValueOnce({
			taskCardRestoreFromDoneOutcome: "agent_session_resume_failed_so_task_card_was_moved_back_into_done",
			taskCardRestoreFromDoneFailureMessage: "resume failed",
			ensuredTaskWorktreeWarningMessage: null,
			resumedAgentSessionSummary: null,
			taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction("task-trash", "trash"),
		});

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={vi.fn<Dispatch<SetStateAction<BoardData>>>()}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			(latestSnapshot as HookSnapshot | null)?.handleRestoreTaskFromTrash("task-trash");
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		expect(notifyErrorMock).toHaveBeenCalledWith("resume failed");
		expect(readPendingTaskCardCommandBoardOverlayEntries("project-1")).toEqual([]);
	});

	it("选中 Done 任务时打开详情，不恢复会话或移列", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		const trashTask = createTask("task-trash", "Trash task", 2);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
		};
		const setSelectedTaskId = vi.fn<Dispatch<SetStateAction<string | null>>>();

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={() => board}
					setSelectedTaskIdOverride={setSelectedTaskId}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleCardSelect("task-trash");
		});

		expect(setSelectedTaskId).toHaveBeenCalledWith("task-trash");
		expect(
			taskCardActionQueryMocks.restoreTaskCardFromDoneIntoReviewResumingAgentSessionInWorkspace,
		).not.toHaveBeenCalled();
	});

	it("按同分区邻项导航上下文接续，不另选 Review 列里的邻卡", async () => {
		const openSameSectionNeighborTask = vi.fn();
		const captureNavigation = vi.fn(() => openSameSectionNeighborTask);
		const harness = await renderMoveToValidationHarness(
			createBoardWithReviewTaskIds(["warm-current", "recent-first"]),
			"warm-current",
			captureNavigation,
		);
		await act(async () => harness.requireSnapshot().handleMoveCardToValidation("warm-current"));
		expect(captureNavigation).toHaveBeenCalledWith("warm-current");
		expect(openSameSectionNeighborTask).toHaveBeenCalledOnce();
		expect(harness.getSelectedTaskId()).toBe("warm-current");
	});

	it("同分区接续：移列失败时不切换焦点", async () => {
		const openSameSectionNeighborTask = vi.fn();
		taskCardActionQueryMocks.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace.mockRejectedValueOnce(
			new Error("移列失败"),
		);
		const harness = await renderMoveToValidationHarness(
			createBoardWithReviewTaskIds(["warm-current", "recent-first"]),
			"warm-current",
			() => openSameSectionNeighborTask,
		);
		await act(async () => harness.requireSnapshot().handleMoveCardToValidation("warm-current"));
		expect(openSameSectionNeighborTask).not.toHaveBeenCalled();
		expect(harness.getSelectedTaskId()).toBe("warm-current");
	});

	it("同分区接续等移列成功才执行，重复点击被在途闸拒绝时不提前导航", async () => {
		const openSameSectionNeighborTask = vi.fn();
		let completeMove = () => {};
		taskCardActionQueryMocks.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					completeMove = () =>
						resolve({
							taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction("warm-current", "validation"),
						});
				}),
		);
		const harness = await renderMoveToValidationHarness(
			createBoardWithReviewTaskIds(["warm-current", "recent-first"]),
			"warm-current",
			() => openSameSectionNeighborTask,
		);
		await act(async () => {
			harness.requireSnapshot().handleMoveCardToValidation("warm-current");
			harness.requireSnapshot().handleMoveCardToValidation("warm-current");
		});
		expect(openSameSectionNeighborTask).not.toHaveBeenCalled();
		expect(harness.getSelectedTaskId()).toBe("warm-current");
		expect(
			taskCardActionQueryMocks.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace,
		).toHaveBeenCalledOnce();
		await act(async () => completeMove());
		expect(openSameSectionNeighborTask).toHaveBeenCalledOnce();
	});

	it("服务端未实际移入 Validation 时不执行同分区接续", async () => {
		const openSameSectionNeighborTask = vi.fn();
		taskCardActionQueryMocks.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace.mockResolvedValueOnce(
			{ taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction("warm-current", "review") },
		);
		const harness = await renderMoveToValidationHarness(
			createBoardWithReviewTaskIds(["warm-current", "recent-first"]),
			"warm-current",
			() => openSameSectionNeighborTask,
		);
		await act(async () => harness.requireSnapshot().handleMoveCardToValidation("warm-current"));
		expect(openSameSectionNeighborTask).not.toHaveBeenCalled();
		expect(harness.getSelectedTaskId()).toBe("warm-current");
	});

	it("没有同分区接续时焦点留在被移动的卡上，不再回退到 Review 列的邻卡", async () => {
		const harness = await renderMoveToValidationHarness(
			createBoardWithReviewTaskIds(["review-1", "review-2", "review-3"]),
			"review-2",
		);

		await act(async () => {
			harness.requireSnapshot().handleMoveCardToValidation("review-2");
		});

		// 移列走服务端命令（overlay 立刻显示）。
		expect(
			taskCardActionQueryMocks.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace,
		).toHaveBeenCalledWith("project-1", {
			taskId: "review-2",
			targetBoardColumnId: "validation",
			boardMutationInitiator: "web_ui_user_gesture",
		});
		expect(harness.getSelectedTaskId()).toBe("review-2");
	});

	it("In Progress 移入 Validation 同样按同分区邻项接续（不限 Review 来源）", async () => {
		const openSameSectionNeighborTask = vi.fn();
		const captureNavigation = vi.fn(() => openSameSectionNeighborTask);
		const harness = await renderMoveToValidationHarness(
			createBoardWithReviewTaskIds([], { in_progress: [createTask("in-progress-1", "In-progress task", 1)] }),
			"in-progress-1",
			captureNavigation,
		);

		await act(async () => harness.requireSnapshot().handleMoveCardToValidation("in-progress-1"));

		expect(captureNavigation).toHaveBeenCalledWith("in-progress-1");
		expect(openSameSectionNeighborTask).toHaveBeenCalledOnce();
	});

	it("does not steal focus when a non-selected review task moves to validation", async () => {
		const harness = await renderMoveToValidationHarness(
			createBoardWithReviewTaskIds(["review-1", "review-2", "review-3"]),
			"review-1",
		);

		await act(async () => {
			harness.requireSnapshot().handleMoveCardToValidation("review-2");
		});

		expect(harness.getSelectedTaskId()).toBe("review-1");
	});

	// Done 里的「恢复」按钮让卡回到 Review 列顶：落点随命令发给服务端，否则广播回灌后卡片位置跳动。
	it("restoring a task from Done sends the Review top index to the runtime", async () => {
		const harness = await renderMoveToValidationHarness(
			createBoardWithReviewTaskIds(["review-1", "review-2"], {
				trash: [createTask("done-1", "Done task 1", 3)],
			}),
			null,
		);

		await act(async () => {
			harness.requireSnapshot().handleRestoreTaskFromTrash("done-1");
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		expect(
			taskCardActionQueryMocks.restoreTaskCardFromDoneIntoReviewResumingAgentSessionInWorkspace,
		).toHaveBeenCalledWith(
			"project-1",
			expect.objectContaining({ taskId: "done-1", insertAtIndexWithinReviewBoardColumn: 0 }),
		);
	});

	it("keeps focus on an in-progress task when that task moves to validation", async () => {
		const inProgressTask = createTask("in-progress-1", "In-progress task", 1);
		const harness = await renderMoveToValidationHarness(
			createBoardWithReviewTaskIds(["review-1", "review-2"], { in_progress: [inProgressTask] }),
			"in-progress-1",
		);

		await act(async () => {
			harness.requireSnapshot().handleMoveCardToValidation("in-progress-1");
		});

		expect(harness.getSelectedTaskId()).toBe("in-progress-1");
	});

	it.each(["review", "validation"] as const)(
		"%s 结案均先选择结果，Review 再确认跳过 Validation",
		async (sourceColumnId) => {
			const board: BoardData = {
				columns: [
					{ id: "backlog", title: "Backlog", cards: [] },
					{ id: "in_progress", title: "In Progress", cards: [] },
					{ id: "review", title: "Review", cards: [createTask("task-review", "Review task", 1)] },
					{ id: "validation", title: "Validation", cards: [createTask("task-val", "Validation task", 2)] },
					{ id: "trash", title: "Done", cards: [] },
				],
			};

			let latestSnapshot: HookSnapshot | null = null;
			await act(async () => {
				root.render(
					<HookHarness
						board={board}
						setBoard={vi.fn()}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>,
				);
			});

			const requireSnapshot = (): HookSnapshot => {
				if (!latestSnapshot) {
					throw new Error("Expected a hook snapshot.");
				}
				return latestSnapshot;
			};

			const taskId = sourceColumnId === "review" ? "task-review" : "task-val";
			await act(async () => requireSnapshot().handleMoveReviewCardToTrash(taskId));
			expect(requireSnapshot().taskCommentBeforeMoveIntoDone.request?.taskId).toBe(taskId);
			expect(
				taskCardActionQueryMocks.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktreeInWorkspace,
			).not.toHaveBeenCalled();
			await submitExplicitClosureResult(requireSnapshot());
			if (sourceColumnId === "review") {
				expect(requireSnapshot().isMoveToDoneConfirmOpen).toBe(true);
				await act(async () => requireSnapshot().confirmMoveToDone());
			}
			expect(requireSnapshot().isMoveToDoneConfirmOpen).toBe(false);
			expect(
				taskCardActionQueryMocks.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktreeInWorkspace,
			).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({
					taskId,
					closure: expect.objectContaining({
						details: expect.objectContaining({ outcome: "delivery_accepted" }),
					}),
				}),
			);
		},
	);

	describe("handleMoveCardToReview（手动「移至 Review」按钮）", () => {
		const cardIdsIn = (board: BoardData | null, columnId: BoardData["columns"][number]["id"]): string[] =>
			(board?.columns.find((column) => column.id === columnId)?.cards ?? []).map((card) => card.id);

		it("in_progress 终端 agent 卡点击 → 发「交还回合并移到 Review」命令，浏览器只叠 overlay", async () => {
			let latestSnapshot: HookSnapshot | null = null;
			let latestBoard: BoardData | null = null;

			function StatefulHarness(): ReactElement {
				const [board, setBoard] = useState(() => createBoardWithTaskInColumn("task-mr", "in_progress"));
				useEffect(() => {
					latestBoard = board;
				}, [board]);
				return (
					<HookHarness
						board={board}
						setBoard={setBoard}
						initialSessions={{ "task-mr": createRunningSession("task-mr") }}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>
				);
			}

			await act(async () => {
				root.render(<StatefulHarness />);
			});

			await act(async () => {
				latestSnapshot?.handleMoveCardToReview("task-mr");
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(taskCardActionQueryMocks.moveTaskCardIntoReviewByHandingTurnToUserInWorkspace).toHaveBeenCalledWith(
				"project-1",
				{
					taskId: "task-mr",
					expectedTaskIncarnationCreatedAtEpochMs: 1,
					boardMutationInitiator: "web_ui_user_gesture",
				},
			);
			// 服务端翻回合后显式移列；会被保存的 board 由广播回灌更新，这里仍在原列，显示层由 overlay 承担。
			expect(cardIdsIn(latestBoard, "in_progress")).toEqual(["task-mr"]);
			expect(readPendingTaskCardCommandBoardOverlayEntries("project-1")).toEqual([
				expect.objectContaining({
					taskId: "task-mr",
					expectedBoardEffect: {
						pendingTaskCardCommandExpectedBoardEffectKind: "task_card_moved_into_board_column",
						targetBoardColumnId: "review",
					},
				}),
			]);
		});

		it("validation 卡点击 → 发无会话副作用的移列命令撤回 Review，不交还回合", async () => {
			let latestSnapshot: HookSnapshot | null = null;
			await act(async () => {
				root.render(
					<HookHarness
						board={createBoardWithTaskInColumn("task-back", "validation")}
						setBoard={() => {}}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>,
				);
			});
			await act(async () => {
				latestSnapshot?.handleMoveCardToReview("task-back");
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(
				taskCardActionQueryMocks.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace,
			).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({ taskId: "task-back", targetBoardColumnId: "review" }),
			);
			expect(taskCardActionQueryMocks.moveTaskCardIntoReviewByHandingTurnToUserInWorkspace).not.toHaveBeenCalled();
		});

		it("翻回合失败 → 弹 warning toast，overlay 撤掉、卡片留在 In Progress", async () => {
			let latestSnapshot: HookSnapshot | null = null;
			taskCardActionQueryMocks.moveTaskCardIntoReviewByHandingTurnToUserInWorkspace.mockResolvedValueOnce({
				agentTurnHandoffToUserOutcome: "agent_turn_handoff_to_user_failed",
				agentTurnHandoffToUserFailureMessage: "not a terminal agent",
				taskCardWasMovedIntoReviewColumnByThisAction: false,
				taskCardSnapshotAfterAction: makeTaskCardSnapshotAfterAction("task-fail", "in_progress"),
			});

			await act(async () => {
				root.render(
					<HookHarness
						board={createBoardWithTaskInColumn("task-fail", "in_progress")}
						setBoard={vi.fn()}
						initialSessions={{ "task-fail": createRunningSession("task-fail") }}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>,
				);
			});

			await act(async () => {
				(latestSnapshot as HookSnapshot | null)?.handleMoveCardToReview("task-fail");
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(showAppToastMock).toHaveBeenCalledWith(expect.objectContaining({ intent: "warning" }));
			expect(readPendingTaskCardCommandBoardOverlayEntries("project-1")).toEqual([]);
		});

		it("非 in_progress 卡 → 守卫拦截，不发命令", async () => {
			let latestSnapshot: HookSnapshot | null = null;
			const transition = taskCardActionQueryMocks.moveTaskCardIntoReviewByHandingTurnToUserInWorkspace;

			function StatefulHarness(): ReactElement {
				const [board, setBoard] = useState(() => createBoardWithTaskInColumn("task-rv", "review"));
				return (
					<HookHarness
						board={board}
						setBoard={setBoard}
						initialSessions={{
							"task-rv": createRunningSession("task-rv", {
								state: "awaiting_review",
								turnOwner: "user",
								liveness: "live",
								userTurnKind: "review",
								reviewReason: "hook",
							}),
						}}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>
				);
			}

			await act(async () => {
				root.render(<StatefulHarness />);
			});

			await act(async () => {
				latestSnapshot?.handleMoveCardToReview("task-rv");
				await Promise.resolve();
			});

			expect(transition).not.toHaveBeenCalled();
		});
	});

	// dd2db Y-EVENT-8：每个改 board 的入口按语义登记发起方，saveState 再据此出逐卡逐变更标注。
	describe("saveState 发起方登记（Y-EVENT-8）", () => {
		const cardIdsIn = (board: BoardData, columnId: BoardData["columns"][number]["id"]): string[] =>
			(board.columns.find((column) => column.id === columnId)?.cards ?? []).map((card) => card.id);
		const readColumnPlacementInitiator = (taskId: string) =>
			readPendingWebUiBoardMutationInitiatorForTaskCardAspect(taskId, "task_card_column_placement");

		beforeEach(() => {
			discardAllPendingWebUiBoardMutationInitiatorRecords();
		});

		afterEach(() => {
			discardAllPendingWebUiBoardMutationInitiatorRecords();
		});

		async function renderTrackingBoard(
			initialBoard: BoardData,
			options: { initialSessions?: Record<string, RuntimeTaskSessionSummary> } = {},
		): Promise<{ readBoard: () => BoardData; readSnapshot: () => HookSnapshot }> {
			let currentBoard = initialBoard;
			let latestSnapshot: HookSnapshot | null = null;
			const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
				currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
			});
			await act(async () => {
				root.render(
					<HookHarness
						board={currentBoard}
						setBoard={setBoard}
						initialSessions={options.initialSessions}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>,
				);
			});
			return {
				readBoard: () => currentBoard,
				readSnapshot: () => {
					if (!latestSnapshot) {
						throw new Error("Expected a hook snapshot.");
					}
					return latestSnapshot;
				},
			};
		}

		it.each(["backlog", "in_progress", "review", "validation", "trash"] as const)(
			"收到 %s 卡的会话更新时不在浏览器移列或登记自动保存",
			async (column) => {
				const summary =
					column === "in_progress" || column === "trash"
						? createRunningSession("task-runtime", {
								state: "awaiting_review",
								turnOwner: "user",
								liveness: "live",
								userTurnKind: "review",
								reviewReason: "hook",
							})
						: createRunningSession("task-runtime", {
								lastEffectiveAgentConversationActivityObservation: {
									observedAtMs: Date.now(),
									evidenceKind: "persisted_agent_transcript",
									activityKind: "agent_output",
								},
							});
				const board = createBoardWithTaskInColumn("task-runtime", column);
				const harness = await renderTrackingBoard(board, { initialSessions: { "task-runtime": summary } });
				expect(harness.readBoard()).toBe(board);
				expect(readColumnPlacementInitiator("task-runtime")).toBeUndefined();
			},
		);

		it("中断会话不登记自动结案发起方", async () => {
			const harness = await renderTrackingBoard(createBoardWithTaskInColumn("task-int", "in_progress"), {
				initialSessions: {
					"task-int": createRunningSession("task-int", {
						state: "interrupted",
						reviewReason: "interrupted",
						pid: null,
					}),
				},
			});

			expect(cardIdsIn(harness.readBoard(), "in_progress")).toEqual(["task-int"]);
			expect(cardIdsIn(harness.readBoard(), "trash")).toEqual([]);
			expect(readColumnPlacementInitiator("task-int")).toBeUndefined();
		});

		it("tags the Post-Deploy Verification completion move into Done with the panel-completion initiator", async () => {
			const harness = await renderTrackingBoard(createBoardWithTaskInColumn("task-pdv", "validation"));

			let completion: { ok: boolean } | null = null;
			await act(async () => {
				completion = await harness
					.readSnapshot()
					.completePostDeployVerificationMoveToDone("task-pdv", "validation");
			});

			expect(completion).toEqual({ ok: true });
			expect(
				taskCardActionQueryMocks.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktreeInWorkspace,
			).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({
					taskId: "task-pdv",
					boardMutationInitiator: "web_ui_user_gesture_post_deploy_verification_panel_completion",
				}),
			);
		});

		it("sends restore-from-Done and move-to-Validation buttons to the runtime as user gestures", async () => {
			const harness = await renderTrackingBoard(
				createBoardWithReviewTaskIds(["task-review"], { trash: [createTask("task-done", "Done task", 5)] }),
			);

			await act(async () => {
				harness.readSnapshot().handleRestoreTaskFromTrash("task-done");
			});
			await act(async () => {
				harness.readSnapshot().handleMoveCardToValidation("task-review");
			});

			expect(
				taskCardActionQueryMocks.restoreTaskCardFromDoneIntoReviewResumingAgentSessionInWorkspace,
			).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({ taskId: "task-done", boardMutationInitiator: "web_ui_user_gesture" }),
			);
			expect(
				taskCardActionQueryMocks.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffectsInWorkspace,
			).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({ taskId: "task-review", boardMutationInitiator: "web_ui_user_gesture" }),
			);
		});

		it("sends deleting a card to the runtime as a user gesture", async () => {
			const harness = await renderTrackingBoard(createBoardWithTaskInColumn("task-delete", "backlog"));

			await act(async () => {
				harness.readSnapshot().handleOpenDeleteTask("task-delete");
			});
			await act(async () => {
				harness.readSnapshot().handleConfirmDeleteTask();
			});

			expect(
				taskCardActionQueryMocks.permanentlyDeleteTaskCardsWithFullResourceCleanupInWorkspace,
			).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({ boardMutationInitiator: "web_ui_user_gesture" }),
			);
			expect(
				readPendingWebUiBoardMutationInitiatorForTaskCardAspect("task-delete", "task_card_permanent_removal"),
			).toBeUndefined();
		});
	});
});
