import { describe, expect, it } from "vitest";

import type { RuntimeBoardData } from "../../src/core/api-contract";
import {
	addTaskToColumn,
	deleteTasksFromBoard,
	incompatibleTaskStartupSettings,
	moveTaskToColumn,
	reorderTaskWithinBoardColumn,
	updateTask,
} from "../../src/core/task-board-mutations";

function createBoard(): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
}

it.each([null, undefined])("所属设备默认 Agent 为 %s 时没有清除模型、推理档或旧绑定的依据", (agentId) => {
	const settings = {
		terminalAgentModelOverrideSettings: { agentId: "codex" as const, modelId: "chosen-model" },
		codexReasoningEffortOverride: "high",
		parentSessionId: "11111111-2222-4333-8444-555555555555",
	};
	expect(incompatibleTaskStartupSettings(agentId, settings)).toEqual({
		clearModel: false,
		clearEffort: false,
		clearSession: false,
		hasConflict: false,
	});
	expect(incompatibleTaskStartupSettings("claude", settings)).toEqual({
		clearModel: true,
		clearEffort: true,
		clearSession: true,
		hasConflict: true,
	});
});

describe("deleteTasksFromBoard", () => {
	it("独立简介在创建与字段更新时持久保留，不覆盖原始需求", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "用户原始需求", taskDescription: "问题与方案", baseRef: "main" },
			() => "aaaaa111",
		);
		expect(created.task.taskDescription).toBe("问题与方案");
		const updated = updateTask(created.board, created.task.id, {
			...created.task,
			taskDescription: "已修正的范围与方案",
		});
		expect(updated.task?.prompt).toBe("用户原始需求");
		expect(updated.task?.taskDescription).toBe("已修正的范围与方案");
	});
	it("removes multiple trashed tasks at once", () => {
		const createA = addTaskToColumn(createBoard(), "trash", { prompt: "Task A", baseRef: "main" }, () => "aaaaa111");
		const createB = addTaskToColumn(createA.board, "trash", { prompt: "Task B", baseRef: "main" }, () => "bbbbb111");

		const deleted = deleteTasksFromBoard(createB.board, ["aaaaa", "bbbbb"]);

		expect(deleted.deleted).toBe(true);
		expect(deleted.deletedTaskIds.sort()).toEqual(["aaaaa", "bbbbb"]);
		expect(deleted.board.columns.find((column) => column.id === "trash")?.cards).toEqual([]);
	});
});

describe("task plan mode defaults", () => {
	it("starts newly-created tasks in plan mode when no explicit value is provided", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Task A", baseRef: "main" },
			() => "aaaaa111",
		);

		expect(created.task.startInPlanMode).toBe(true);
	});

	it("allows callers to explicitly create a task outside plan mode", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Task A", baseRef: "main", startInPlanMode: false },
			() => "aaaaa111",
		);

		expect(created.task.startInPlanMode).toBe(false);
	});
});

describe("task stage monotonicity", () => {
	it("never moves an already-started task back into backlog", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Task A", baseRef: "main" },
			() => "aaaaa111",
		);
		const started = moveTaskToColumn(created.board, created.task.id, "in_progress");
		const attemptedBacklogMove = moveTaskToColumn(started.board, created.task.id, "backlog");

		expect(started.moved).toBe(true);
		expect(attemptedBacklogMove.moved).toBe(false);
		expect(attemptedBacklogMove.board).toBe(started.board);
		expect(attemptedBacklogMove.board.columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe(
			created.task.id,
		);
	});
});

describe("moveTaskToColumn 列内插入位置", () => {
	// CLI `kanban task start` 等运行时路径移列时，卡片必须落到目标列顶部，与浏览器程序化移列的
	// insertAtTop 同一语义；否则正在跑的卡会沉到一列陈旧卡的最末。
	it.each(["in_progress", "review"] as const)("把移入 %s 的卡片放到该列顶部", (targetColumnId) => {
		const alreadyInTargetColumn = addTaskToColumn(
			createBoard(),
			targetColumnId,
			{ prompt: "Task Already There", baseRef: "main" },
			() => "aaaaa111",
		);
		const waitingInBacklog = addTaskToColumn(
			alreadyInTargetColumn.board,
			"backlog",
			{ prompt: "Task Moved In", baseRef: "main" },
			() => "bbbbb111",
		);

		const moved = moveTaskToColumn(waitingInBacklog.board, waitingInBacklog.task.id, targetColumnId);

		expect(moved.moved).toBe(true);
		expect(moved.board.columns.find((column) => column.id === targetColumnId)?.cards.map((card) => card.id)).toEqual([
			waitingInBacklog.task.id,
			alreadyInTargetColumn.task.id,
		]);
	});
});

describe("moveTaskToColumn 的拖放落点（insertAtIndex）与列内重排", () => {
	function createBoardWithThreeReviewCardsAndOneInProgressCard(): RuntimeBoardData {
		let board = createBoard();
		for (const [columnId, taskId] of [
			["review", "rev01"],
			["review", "rev02"],
			["review", "rev03"],
			["in_progress", "inp01"],
		] as const) {
			board = addTaskToColumn(board, columnId, { prompt: taskId, baseRef: "main" }, () => taskId).board;
		}
		return board;
	}

	function readColumnTaskIds(board: RuntimeBoardData, columnId: string): string[] {
		return board.columns.find((column) => column.id === columnId)?.cards.map((card) => card.id) ?? [];
	}

	it("带 insertAtIndex 时保留落点、越界钳到列尾；不传时仍落在列顶", () => {
		const board = createBoardWithThreeReviewCardsAndOneInProgressCard();

		const droppedInTheMiddle = moveTaskToColumn(board, "inp01", "review", 5, { insertAtIndex: 1 });
		expect(readColumnTaskIds(droppedInTheMiddle.board, "review")).toEqual(["rev03", "inp01", "rev02", "rev01"]);
		expect(droppedInTheMiddle.task?.updatedAt).toBe(5);

		const droppedPastTheEnd = moveTaskToColumn(board, "inp01", "review", 5, { insertAtIndex: 99 });
		expect(readColumnTaskIds(droppedPastTheEnd.board, "review")).toEqual(["rev03", "rev02", "rev01", "inp01"]);

		const withoutPlacement = moveTaskToColumn(board, "inp01", "review");
		expect(readColumnTaskIds(withoutPlacement.board, "review")).toEqual(["inp01", "rev03", "rev02", "rev01"]);
	});

	it("列内重排只改顺序、不推进 updatedAt；原位与 backlog 不重排", () => {
		const board = createBoardWithThreeReviewCardsAndOneInProgressCard();
		const updatedAtBeforeReorder = board.columns.find((column) => column.id === "review")?.cards[0]?.updatedAt;

		const reordered = reorderTaskWithinBoardColumn(board, "rev03", 2);
		expect(reordered.reordered).toBe(true);
		expect(readColumnTaskIds(reordered.board, "review")).toEqual(["rev02", "rev01", "rev03"]);
		expect(reordered.board.columns.find((column) => column.id === "review")?.cards[2]?.updatedAt).toBe(
			updatedAtBeforeReorder,
		);

		expect(reorderTaskWithinBoardColumn(board, "rev03", 0).reordered).toBe(false);
		const backlogBoard = addTaskToColumn(board, "backlog", { prompt: "b", baseRef: "main" }, () => "bak01").board;
		expect(reorderTaskWithinBoardColumn(backlogBoard, "bak01", 0).reordered).toBe(false);
	});
});

describe("task images", () => {
	it("preserves images when creating and updating tasks", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Task with image",
				baseRef: "main",
				images: [
					{
						id: "img-1",
						data: "abc123",
						mimeType: "image/png",
					},
				],
			},
			() => "aaaaa111",
		);

		expect(created.task.images).toEqual([
			{
				id: "img-1",
				data: "abc123",
				mimeType: "image/png",
			},
		]);

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Task with updated image",
			baseRef: "main",
			images: [
				{
					id: "img-2",
					data: "def456",
					mimeType: "image/jpeg",
				},
			],
		});

		expect(updated.task?.images).toEqual([
			{
				id: "img-2",
				data: "def456",
				mimeType: "image/jpeg",
			},
		]);
	});
});

describe("task comment entries", () => {
	it("persists task comments when creating, updating, and moving tasks", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Task with comment",
				baseRef: "main",
				taskCommentEntries: [
					{
						taskCommentEntryId: "comment-1",
						commentText: "Remember to validate the migration path.",
						createdAt: 100,
						updatedAt: 100,
					},
				],
			},
			() => "aaaaa111",
		);

		expect(created.task.taskCommentEntries).toEqual([
			{
				taskCommentEntryId: "comment-1",
				commentText: "Remember to validate the migration path.",
				createdAt: 100,
				updatedAt: 100,
			},
		]);

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Task with comment",
			baseRef: "main",
			taskCommentEntries: [
				{
					taskCommentEntryId: "comment-1",
					commentText: "Updated task-level note.",
					createdAt: 100,
					updatedAt: 140,
				},
				{
					taskCommentEntryId: "comment-2",
					commentText: "Second note.",
					createdAt: 150,
					updatedAt: 150,
				},
			],
		});

		expect(updated.task?.taskCommentEntries?.map((entry) => entry.commentText)).toEqual([
			"Updated task-level note.",
			"Second note.",
		]);

		const moved = moveTaskToColumn(updated.board, created.task.id, "review");

		expect(moved.task?.taskCommentEntries?.map((entry) => entry.taskCommentEntryId)).toEqual([
			"comment-1",
			"comment-2",
		]);
	});
});

describe("omp session transport pinned at task creation", () => {
	// 这一组钉的是「建卡时固化、改全局默认不追溯已有卡片」这条契约里最容易漏的那一半：
	// 卡片上的 agentId 是 **override**，用户用工作区默认 agent 建卡时它本来就是空的。
	// 固化判据必须看「这张卡实际会跑哪个 agent」，否则「工作区默认是 omp」建出来的卡不落固化值，
	// 之后在设置页改全局默认就会反向改变这些已存在卡片的启动通道。
	it("pins the transport when the card has no agent override but the workspace default agent is switchable", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Task",
				baseRef: "main",
				workspaceDefaultAgentIdForNewTasks: "omp",
				ompAgentSessionTransportForNewTasks: "acp_stdio_subprocess",
			},
			() => "aaaaa111",
		);

		// 卡片仍然不写 agentId：不选 agent 的卡片跟随工作区默认 agent，那份语义没有被改动。
		expect(created.task.agentId).toBeUndefined();
		expect(created.task.ompAgentSessionTransport).toBe("acp_stdio_subprocess");
	});

	it("pins from the card's own agent override instead of the workspace default", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Task",
				baseRef: "main",
				agentId: "omp",
				workspaceDefaultAgentIdForNewTasks: "claude",
				ompAgentSessionTransportForNewTasks: "acp_stdio_subprocess",
			},
			() => "aaaaa111",
		);

		expect(created.task.ompAgentSessionTransport).toBe("acp_stdio_subprocess");
	});

	it("keeps the field absent when the card's agent override is not switchable", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Task",
				baseRef: "main",
				agentId: "claude",
				workspaceDefaultAgentIdForNewTasks: "omp",
				ompAgentSessionTransportForNewTasks: "acp_stdio_subprocess",
			},
			() => "aaaaa111",
		);

		expect(created.task.ompAgentSessionTransport).toBeUndefined();
	});

	it("keeps the field absent when neither the override nor the workspace default is switchable", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Task",
				baseRef: "main",
				workspaceDefaultAgentIdForNewTasks: "claude",
				ompAgentSessionTransportForNewTasks: "acp_stdio_subprocess",
			},
			() => "aaaaa111",
		);

		expect(created.task.ompAgentSessionTransport).toBeUndefined();
	});

	// 老调用点（还没接工作区默认 agent 的建卡入口）仍然是「不知道会跑哪个 agent」，
	// 此时不落值是唯一诚实的行为——不能凭空猜一个通道钉上去。
	it("keeps the field absent when the caller supplies neither an override nor a workspace default", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Task", baseRef: "main", ompAgentSessionTransportForNewTasks: "acp_stdio_subprocess" },
			() => "aaaaa111",
		);

		expect(created.task.ompAgentSessionTransport).toBeUndefined();
	});
});

describe("per-task agent/model/provider overrides", () => {
	it("只在未启动 Backlog 卡改用其他 Agent、全局默认或绑定历史时移除 Codex 对话选择", () => {
		const base = { prompt: "对话", baseRef: "main" };
		const { board, task } = addTaskToColumn(
			createBoard(),
			"backlog",
			{ ...base, agentId: "codex", initialSessionTransport: "codex_app_server_subprocess" },
			() => "aaaaa111",
		);
		const updatedTransport = (fields: Partial<Parameters<typeof updateTask>[2]>) =>
			updateTask(board, task.id, { ...base, ...fields }).task?.initialSessionTransport;
		expect(updatedTransport({ title: "改标题" })).toBe("codex_app_server_subprocess");
		expect(updatedTransport({ agentId: "codex" })).toBe("codex_app_server_subprocess");
		expect(updatedTransport({ agentId: "claude" })).toBeUndefined();
		expect(updatedTransport({ agentId: null })).toBeUndefined();
		const id = "11111111-2222-4333-8444-555555555555";
		expect(updatedTransport({ parentSessionId: id })).toBeUndefined();
		expect(
			updatedTransport({
				taskAgentSessionInitialization: {
					sourceAgentId: "codex",
					sourceSessionId: id,
					sourceSessionReuseMode: "fork_existing_session",
				},
			}),
		).toBeUndefined();
		task.mostRecentlyLaunchedAgentSessionAgentId = "codex";
		expect(updatedTransport({ parentSessionId: id })).toBe("codex_app_server_subprocess");
	});

	it("persists agentId on the card when creating a task", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Smart task", baseRef: "main", agentId: "claude" },
			() => "aaaaa111",
		);

		expect(created.task.agentId).toBe("claude");
	});

	it("leaves override fields undefined when not provided", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Default task", baseRef: "main" },
			() => "aaaaa111",
		);

		expect(created.task.agentId).toBeUndefined();
		expect(created.task.clineSettings).toBeUndefined();
	});

	it("updates agentId from undefined to a value", () => {
		const created = addTaskToColumn(createBoard(), "backlog", { prompt: "Task", baseRef: "main" }, () => "aaaaa111");
		expect(created.task.agentId).toBeUndefined();

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Task",
			baseRef: "main",
			agentId: "codex",
		});

		expect(updated.updated).toBe(true);
		expect(updated.task?.agentId).toBe("codex");
	});
});

describe("dispatch / fork-flow fields", () => {
	it("defaults worktreeMode to 'branch' when omitted on create", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Plain task", baseRef: "main" },
			() => "aaaaa111",
		);
		expect(created.task.worktreeMode).toBe("branch");
		expect(created.task.parentSessionId).toBeUndefined();
		expect(created.task.prepFilePath).toBeUndefined();
	});

	it("persists parentSessionId / worktreeMode / prepFilePath on create", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Forked task",
				baseRef: "main",
				parentSessionId: "11111111-2222-3333-4444-555555555555",
				worktreeMode: "inplace",
				prepFilePath: "/tmp/rvf-prep/abc.json",
			},
			() => "aaaaa111",
		);
		expect(created.task.parentSessionId).toBe("11111111-2222-3333-4444-555555555555");
		expect(created.task.worktreeMode).toBe("inplace");
		expect(created.task.prepFilePath).toBe("/tmp/rvf-prep/abc.json");
	});

	it("persists and clears generalized task agent session initialization", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Resume Claude task",
				baseRef: "main",
				agentId: "claude",
				taskAgentSessionInitialization: {
					sourceAgentId: "claude",
					sourceSessionId: "11111111-2222-3333-8444-555555555555",
					sourceSessionReuseMode: "resume_existing_session",
				},
			},
			() => "aaaaa111",
		);
		expect(created.task.taskAgentSessionInitialization).toEqual({
			sourceAgentId: "claude",
			sourceSessionId: "11111111-2222-3333-8444-555555555555",
			sourceSessionReuseMode: "resume_existing_session",
		});

		const cleared = updateTask(created.board, created.task.id, {
			prompt: created.task.prompt,
			baseRef: created.task.baseRef,
			taskAgentSessionInitialization: null,
		});
		expect(cleared.task?.taskAgentSessionInitialization).toBeUndefined();
	});

	it("preserves dispatch fields on update when not specified", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Forked task",
				baseRef: "main",
				parentSessionId: "11111111-2222-3333-4444-555555555555",
				worktreeMode: "inplace",
				prepFilePath: "/tmp/rvf-prep/abc.json",
			},
			() => "aaaaa111",
		);
		const updated = updateTask(created.board, created.task.id, {
			prompt: "Forked task v2",
			baseRef: "main",
		});
		expect(updated.task?.parentSessionId).toBe("11111111-2222-3333-4444-555555555555");
		expect(updated.task?.worktreeMode).toBe("inplace");
		expect(updated.task?.prepFilePath).toBe("/tmp/rvf-prep/abc.json");
	});

	it("clears dispatch fields when update sets them to null", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Forked task",
				baseRef: "main",
				parentSessionId: "11111111-2222-3333-4444-555555555555",
				worktreeMode: "inplace",
				prepFilePath: "/tmp/rvf-prep/abc.json",
			},
			() => "aaaaa111",
		);
		const updated = updateTask(created.board, created.task.id, {
			prompt: "Forked task v2",
			baseRef: "main",
			parentSessionId: null,
			worktreeMode: null,
			prepFilePath: null,
		});
		expect(updated.task?.parentSessionId).toBeUndefined();
		// worktreeMode falls back to the create-path default ("branch") so that
		// every persisted card carries a concrete mode regardless of update path.
		expect(updated.task?.worktreeMode).toBe("branch");
		expect(updated.task?.prepFilePath).toBeUndefined();
	});
});

describe("updateTask taskAgentPermissionMode", () => {
	// 回归：老卡片没有该字段时，「缺失」是有意义的第三态——它让 runtime-api 按当时的全局
	// agentAutonomousModeEnabled 推导档位（关闭时为 ask）。若 update 把 undefined 物化成默认档
	// （= bypass），则在关闭了全局 bypass 的工作区里，一次普通的 task update 就会把老任务
	// 永久钉成「全部工具自动放行」，且 UI 不会打降级星标——这正是禁止的静默放宽权限。
	it("keeps the field absent on a legacy card when the update omits it", () => {
		const created = addTaskToColumn(createBoard(), "backlog", { prompt: "Task", baseRef: "main" }, () => "aaaaa111");
		const legacyBoard: RuntimeBoardData = {
			...created.board,
			columns: created.board.columns.map((column) => ({
				...column,
				cards: column.cards.map((card) => {
					const { taskAgentPermissionMode: _dropped, ...legacyCard } = card;
					return legacyCard;
				}),
			})),
		};

		const updated = updateTask(legacyBoard, created.task.id, { prompt: "Renamed", baseRef: "main" });

		expect(updated.updated).toBe(true);
		expect(updated.task?.taskAgentPermissionMode).toBeUndefined();
	});

	it("preserves an explicitly chosen stricter tier when the update omits it", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Task", baseRef: "main", taskAgentPermissionMode: "ask_for_every_tool_use" },
			() => "aaaaa111",
		);

		const updated = updateTask(created.board, created.task.id, { prompt: "Renamed", baseRef: "main" });

		expect(updated.task?.taskAgentPermissionMode).toBe("ask_for_every_tool_use");
	});

	it("resets to the default tier when the update passes null", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Task", baseRef: "main", taskAgentPermissionMode: "ask_for_every_tool_use" },
			() => "aaaaa111",
		);

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Renamed",
			baseRef: "main",
			taskAgentPermissionMode: null,
		});

		expect(updated.task?.taskAgentPermissionMode).toBe("bypass_all_permission_prompts");
	});
});

describe("taskDescriptionLastUpdatedAt", () => {
	function createTwoBacklogTasks() {
		const first = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Older task", baseRef: "main" },
			() => "aaaaa111",
			100,
		);
		const second = addTaskToColumn(
			first.board,
			"backlog",
			{ prompt: "Newer task", baseRef: "main" },
			() => "bbbbb111",
			200,
		);
		return { board: second.board, olderTaskId: first.task.id, newerTaskId: second.task.id };
	}

	function backlogTaskIds(board: RuntimeBoardData): string[] {
		return board.columns.find((column) => column.id === "backlog")?.cards.map((card) => card.id) ?? [];
	}

	it("initializes the field to the creation time", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Task", baseRef: "main" },
			() => "aaaaa111",
			123,
		);
		expect(created.task.taskDescriptionLastUpdatedAt).toBe(123);
	});

	it("advances and moves the task to the top of the backlog when the prompt changes", () => {
		const { board, olderTaskId, newerTaskId } = createTwoBacklogTasks();
		expect(backlogTaskIds(board)).toEqual([newerTaskId, olderTaskId]);

		const updated = updateTask(board, olderTaskId, { prompt: "Older task, rewritten", baseRef: "main" }, 300);

		expect(updated.task?.taskDescriptionLastUpdatedAt).toBe(300);
		expect(updated.task?.updatedAt).toBe(300);
		expect(backlogTaskIds(updated.board)).toEqual([olderTaskId, newerTaskId]);
	});

	it("advances when only the attached images change", () => {
		const { board, olderTaskId } = createTwoBacklogTasks();
		const updated = updateTask(
			board,
			olderTaskId,
			{ prompt: "Older task", baseRef: "main", images: [{ id: "img-1", data: "abc", mimeType: "image/png" }] },
			300,
		);
		expect(updated.task?.taskDescriptionLastUpdatedAt).toBe(300);
	});

	it("does not advance or reorder when only non-description fields change", () => {
		const { board, olderTaskId, newerTaskId } = createTwoBacklogTasks();
		const updated = updateTask(
			board,
			olderTaskId,
			{ title: "Renamed", prompt: "  Older task  ", baseRef: "develop", agentId: "codex", startInPlanMode: true },
			300,
		);

		expect(updated.task?.updatedAt).toBe(300);
		expect(updated.task?.taskDescriptionLastUpdatedAt).toBe(100);
		expect(backlogTaskIds(updated.board)).toEqual([newerTaskId, olderTaskId]);
	});

	it("materializes the updatedAt fallback on legacy cards instead of advancing it", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Legacy", baseRef: "main" },
			() => "aaaaa111",
			100,
		);
		const { taskDescriptionLastUpdatedAt: _removed, ...legacyTask } = created.task;
		const legacyBoard: RuntimeBoardData = {
			...created.board,
			columns: created.board.columns.map((column) =>
				column.id === "backlog" ? { ...column, cards: [{ ...legacyTask, updatedAt: 150 }] } : column,
			),
		};

		const updated = updateTask(legacyBoard, created.task.id, { prompt: "Legacy", baseRef: "develop" }, 300);

		expect(updated.task?.updatedAt).toBe(300);
		expect(updated.task?.taskDescriptionLastUpdatedAt).toBe(150);
	});
});
