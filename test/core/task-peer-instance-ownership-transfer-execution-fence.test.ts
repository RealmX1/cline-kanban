import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import type {
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeTaskPeerInstanceOwnershipTransfer,
	RuntimeTaskSessionSummary,
} from "../../src/core/api-contract";
import { resolveQueuedPromptDispatchBlockReason } from "../../src/core/queued-task-prompt-delivery-dispatch-eligibility";
import { moveTaskToColumn } from "../../src/core/task-board-mutations";
import { preservePersistedTaskPeerInstanceOwnershipTransferAgainstIncomingBoardSnapshot } from "../../src/core/task-peer-instance-ownership-transfer-board-snapshot-guard";
import {
	createWorkspaceTaskExecutionFenceRegistry,
	resolveTaskPeerInstanceOwnershipTransferExecutionBlock,
	TaskExecutionBlockedByPeerInstanceOwnershipTransferError,
} from "../../src/core/task-peer-instance-ownership-transfer-execution-gate";
import { TerminalSessionManager } from "../../src/terminal/session-manager";
import { createTerminalInputBoxOccupancyTrackerState } from "../../src/terminal/terminal-input-box-occupancy";

const claimId = "8f2b1c3e-6a3d-4b6e-9f1a-2c3d4e5f6a7b";
const releasing = (
	phase: "requested" | "frozen" | "released",
): Extract<RuntimeTaskPeerInstanceOwnershipTransfer, { role: "releasing_to_peer_instance" }> => ({
	role: "releasing_to_peer_instance",
	claimId,
	claimingPeerInstance: { persistentKanbanInstanceId: "abcdef012345", displayName: "M2", grantId: "grant-1" },
	phase,
	busyStrategy: "wait_until_ready",
	requestedAtEpochMs: 10,
	lastChangedAtEpochMs: 10,
});
const claimed = (
	phase: "awaiting_source_release" | "active",
): Extract<RuntimeTaskPeerInstanceOwnershipTransfer, { role: "claimed_from_peer_instance" }> => ({
	role: "claimed_from_peer_instance",
	claimId,
	sourcePeerInstance: { persistentKanbanInstanceId: "abcdef012345", displayName: "ws-b" },
	sourceTask: { workspaceId: "repo", taskId: "abc12", taskIncarnationCreatedAtEpochMs: 4 },
	phase,
	claimInitiator: { initiatorKind: "web_ui_user" },
	lastChangedAtEpochMs: 10,
});

function card(id: string, overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id,
		prompt: id,
		title: id,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}
function board(columns: Partial<Record<"backlog" | "in_progress" | "review", RuntimeBoardCard[]>>): RuntimeBoardData {
	return {
		columns: (["backlog", "in_progress", "review", "validation", "trash"] as const).map((id) => ({
			id,
			title: id,
			cards: columns[id as keyof typeof columns] ?? [],
		})),
	};
}
const columnOf = (data: RuntimeBoardData, taskId: string) =>
	data.columns.find((column) => column.cards.some((entry) => entry.id === taskId))?.id ?? null;
const cardOf = (data: RuntimeBoardData, taskId: string) =>
	data.columns.flatMap((column) => column.cards).find((entry) => entry.id === taskId);

describe("跨实例认领执行围栏的判定", () => {
	it("迁出中与已迁出、等待来源确认都被围栏；认领激活后与普通卡一样", () => {
		expect(resolveTaskPeerInstanceOwnershipTransferExecutionBlock(undefined)).toBeNull();
		expect(resolveTaskPeerInstanceOwnershipTransferExecutionBlock(releasing("requested"))?.reasonCode).toBe(
			"task_releasing_to_peer_instance",
		);
		expect(resolveTaskPeerInstanceOwnershipTransferExecutionBlock(releasing("frozen"))?.reasonCode).toBe(
			"task_releasing_to_peer_instance",
		);
		expect(resolveTaskPeerInstanceOwnershipTransferExecutionBlock(releasing("released"))?.reasonCode).toBe(
			"task_moved_out_to_peer_instance",
		);
		expect(
			resolveTaskPeerInstanceOwnershipTransferExecutionBlock(claimed("awaiting_source_release"))?.reasonCode,
		).toBe("task_awaiting_release_from_source_peer_instance");
		expect(resolveTaskPeerInstanceOwnershipTransferExecutionBlock(claimed("active"))).toBeNull();
	});

	it("同步登记从看板初始化，按任务设置与解除", () => {
		const registry = createWorkspaceTaskExecutionFenceRegistry();
		registry.replaceFromBoardCards([
			card("a", { taskPeerInstanceOwnershipTransfer: releasing("requested") }),
			card("b", { taskPeerInstanceOwnershipTransfer: claimed("active") }),
		]);
		expect(registry.readTaskExecutionFence("a")?.reasonCode).toBe("task_releasing_to_peer_instance");
		expect(registry.readTaskExecutionFence("b")).toBeNull();
		registry.setTaskPeerInstanceOwnershipTransfer("b", claimed("awaiting_source_release"));
		registry.setTaskPeerInstanceOwnershipTransfer("a", undefined);
		expect(registry.readTaskExecutionFence("a")).toBeNull();
		expect(registry.readTaskExecutionFence("b")?.reasonCode).toBe("task_awaiting_release_from_source_peer_instance");
	});

	it("围栏中的卡不自动移列", () => {
		const data = board({ in_progress: [card("a", { taskPeerInstanceOwnershipTransfer: releasing("frozen") })] });
		const moved = moveTaskToColumn(data, "a", "review");
		expect(moved.moved).toBe(false);
		expect(columnOf(moved.board, "a")).toBe("in_progress");
	});

	it("Queue 对围栏中的任务给出专门的阻塞原因", () => {
		const reason = resolveQueuedPromptDispatchBlockReason({
			headEntry: {
				custodianRuntimeProcessInstanceId: null,
				survivedRuntimeRestartAtEpochMs: null,
				humanReconfirmedAfterRuntimeRestartAtEpochMs: null,
			} as Parameters<typeof resolveQueuedPromptDispatchBlockReason>[0]["headEntry"],
			sessionSummary: null,
			hasPendingProgrammaticTaskChatInputDelivery: false,
			nowEpochMs: 1,
			isTaskExecutionFencedByPeerInstanceOwnershipTransfer: true,
		});
		expect(reason).toBe("task_execution_fenced_by_peer_instance_ownership_transfer");
	});
});

describe("整板保存不能改动跨实例认领状态", () => {
	it("快照不能给卡加上、改掉或去掉认领状态", () => {
		const persisted = board({
			backlog: [card("plain"), card("active", { taskPeerInstanceOwnershipTransfer: claimed("active") })],
		});
		const incoming = board({
			backlog: [
				card("plain", { taskPeerInstanceOwnershipTransfer: releasing("released") }),
				card("active", { title: "改了标题" }),
				card("new", { taskPeerInstanceOwnershipTransfer: claimed("awaiting_source_release") }),
			],
		});
		const guarded = preservePersistedTaskPeerInstanceOwnershipTransferAgainstIncomingBoardSnapshot(
			persisted,
			incoming,
		);
		expect(cardOf(guarded, "plain")?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		expect(cardOf(guarded, "active")?.taskPeerInstanceOwnershipTransfer).toEqual(claimed("active"));
		// 已激活的卡与普通卡一样可以编辑。
		expect(cardOf(guarded, "active")?.title).toBe("改了标题");
		expect(cardOf(guarded, "new")?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
	});

	it("围栏中的卡整张冻结：移列、漏存、换代与改内容都以持久版本为准", () => {
		const fencedMoved = card("moved", { taskPeerInstanceOwnershipTransfer: releasing("requested") });
		const fencedDropped = card("dropped", { taskPeerInstanceOwnershipTransfer: releasing("released") });
		const fencedSwapped = card("swapped", { taskPeerInstanceOwnershipTransfer: claimed("awaiting_source_release") });
		const persisted = board({ in_progress: [fencedMoved, fencedDropped, fencedSwapped] });
		const incoming = board({
			in_progress: [card("swapped", { createdAt: 99, prompt: "新代次" })],
			review: [{ ...fencedMoved, title: "改了" }],
		});
		const guarded = preservePersistedTaskPeerInstanceOwnershipTransferAgainstIncomingBoardSnapshot(
			persisted,
			incoming,
		);
		expect(columnOf(guarded, "moved")).toBe("in_progress");
		expect(cardOf(guarded, "moved")?.title).toBe("moved");
		expect(guarded.columns.flatMap((column) => column.cards).filter((entry) => entry.id === "moved")).toHaveLength(1);
		expect(cardOf(guarded, "dropped")).toEqual(fencedDropped);
		expect(cardOf(guarded, "swapped")).toEqual(fencedSwapped);
	});

	it("快照里整列缺失时，那一列上的围栏卡按持久版本补回", () => {
		const fenced = card("fenced", { taskPeerInstanceOwnershipTransfer: releasing("frozen") });
		const persisted = board({ in_progress: [fenced, card("plain")] });
		const incoming: RuntimeBoardData = {
			columns: board({ backlog: [card("other")] }).columns.filter((column) => column.id !== "in_progress"),
		};
		const guarded = preservePersistedTaskPeerInstanceOwnershipTransferAgainstIncomingBoardSnapshot(
			persisted,
			incoming,
		);
		expect(columnOf(guarded, "fenced")).toBe("in_progress");
		expect(cardOf(guarded, "fenced")).toEqual(fenced);
		// 不属于围栏的卡照快照处理（整板保存的其他保护另管）。
		expect(cardOf(guarded, "plain")).toBeUndefined();
	});

	it("没有任何认领状态时原样返回快照", () => {
		const persisted = board({ backlog: [card("a")] });
		const incoming = board({ review: [card("a", { title: "x" })] });
		expect(preservePersistedTaskPeerInstanceOwnershipTransferAgainstIncomingBoardSnapshot(persisted, incoming)).toBe(
			incoming,
		);
	});
});

describe("终端会话 manager 的启动闸与写入漏斗", () => {
	function createSummary(
		taskId: string,
		overrides: Partial<RuntimeTaskSessionSummary> = {},
	): RuntimeTaskSessionSummary {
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
			...overrides,
		};
	}
	function createManagerWithLiveEntry(fencedTaskIds: Set<string>, sessionTaskId: string, workspaceTaskId?: string) {
		const fence = { reasonCode: "task_releasing_to_peer_instance" as const, message: "任务正在迁到「M2」。" };
		const manager = new TerminalSessionManager({
			readTaskExecutionFence: (taskId) => (fencedTaskIds.has(taskId) ? fence : null),
		});
		const writeSpy = vi.fn();
		const onOutput = vi.fn();
		const entry = {
			summary: createSummary(
				sessionTaskId,
				workspaceTaskId
					? {
							taskConversationSessionMetadata: {
								workspaceTaskId,
							} as RuntimeTaskSessionSummary["taskConversationSessionMetadata"],
						}
					: {},
			),
			active: {
				session: { write: writeSpy },
				awaitingCodexPromptAfterEnter: false,
				inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
			},
			listenerIdCounter: 1,
			listeners: new Map([[1, { onOutput }]]),
		};
		(manager as unknown as { entries: Map<string, typeof entry> }).entries.set(sessionTaskId, entry);
		return { manager, writeSpy, onOutput };
	}

	it("围栏中人手敲的字节不进 PTY，只在终端里说明一次；终端协议应答照常放行", () => {
		const { manager, writeSpy, onOutput } = createManagerWithLiveEntry(new Set(["task-1"]), "task-1");
		manager.writeInput("task-1", Buffer.from("hello"));
		manager.writeInput("task-1", Buffer.from([13]));
		expect(writeSpy).not.toHaveBeenCalled();
		expect(onOutput).toHaveBeenCalledTimes(1);
		const cursorPositionReport = Buffer.from("\u001b[12;40R");
		manager.writeInput("task-1", cursorPositionReport);
		expect(writeSpy).toHaveBeenCalledExactlyOnceWith(cursorPositionReport);
	});

	it("协作会话按宿主卡判定，卡片详情 shell 按前缀后的卡片判定", () => {
		const side = createManagerWithLiveEntry(new Set(["host"]), "side-session", "host");
		side.manager.writeInput("side-session", Buffer.from("x"));
		expect(side.writeSpy).not.toHaveBeenCalled();
		const shell = createManagerWithLiveEntry(new Set(["host"]), "__detail_terminal__:host");
		shell.manager.writeInput("__detail_terminal__:host", Buffer.from("ls"));
		expect(shell.writeSpy).not.toHaveBeenCalled();
		const other = createManagerWithLiveEntry(new Set(["host"]), "other");
		other.manager.writeInput("other", Buffer.from("x"));
		expect(other.writeSpy).toHaveBeenCalledTimes(1);
	});

	it("围栏中的任务不启动会话进程，也不启动卡片详情 shell", async () => {
		const { manager } = createManagerWithLiveEntry(new Set(["task-1"]), "unrelated");
		await expect(
			manager.startTaskSession({
				taskId: "task-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp",
				prompt: "",
			}),
		).rejects.toBeInstanceOf(TaskExecutionBlockedByPeerInstanceOwnershipTransferError);
		await expect(
			manager.startShellSession({ taskId: "__detail_terminal__:task-1", cwd: "/tmp", binary: "/bin/sh" }),
		).rejects.toBeInstanceOf(TaskExecutionBlockedByPeerInstanceOwnershipTransferError);
	});

	it("策略（AST）：session-manager 里写 PTY 只有写入漏斗一个出口，每次启动进程之前都过启动闸", () => {
		const path = join(__dirname, "../../src/terminal/session-manager.ts");
		const sourceFile = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
		const enclosingMethodName = (node: ts.Node): string | null => {
			for (let current: ts.Node | undefined = node.parent; current; current = current.parent)
				if (ts.isMethodDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text;
			return null;
		};
		const enclosingMethod = (node: ts.Node): ts.MethodDeclaration | null => {
			for (let current: ts.Node | undefined = node.parent; current; current = current.parent)
				if (ts.isMethodDeclaration(current)) return current;
			return null;
		};
		const ptyWrites: ts.CallExpression[] = [];
		const processLaunches: ts.CallExpression[] = [];
		const visit = (node: ts.Node) => {
			if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
				const callee = node.expression;
				// x.session.write(...)：直接写 PTY 句柄。
				if (
					callee.name.text === "write" &&
					ts.isPropertyAccessExpression(callee.expression) &&
					callee.expression.name.text === "session"
				)
					ptyWrites.push(node);
				// PtySession.spawn(...) 与托管宿主的 spawnHostedTerminalPtyProcess(...)：启动进程。
				if (
					(callee.name.text === "spawn" &&
						ts.isIdentifier(callee.expression) &&
						callee.expression.text === "PtySession") ||
					callee.name.text === "spawnHostedTerminalPtyProcess"
				)
					processLaunches.push(node);
			}
			ts.forEachChild(node, visit);
		};
		visit(sourceFile);
		expect(ptyWrites).toHaveLength(1);
		expect(enclosingMethodName(ptyWrites[0] as ts.Node)).toBe("writeAdmittedTaskTerminalBytes");
		expect(processLaunches.length).toBeGreaterThanOrEqual(4);
		for (const launch of processLaunches) {
			const method = enclosingMethod(launch);
			expect(method, "启动进程的调用必须在某个方法里").not.toBeNull();
			const gateCalls: number[] = [];
			const findGate = (node: ts.Node) => {
				if (
					ts.isCallExpression(node) &&
					ts.isPropertyAccessExpression(node.expression) &&
					node.expression.name.text === "admitTaskProcessLaunch" &&
					node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
				)
					gateCalls.push(node.getStart());
				ts.forEachChild(node, findGate);
			};
			if (method) findGate(method);
			expect(
				gateCalls.some((position) => position < launch.getStart()),
				`${method && ts.isIdentifier(method.name) ? method.name.text : "?"} 启动进程之前没有调用 admitTaskProcessLaunch`,
			).toBe(true);
		}
	});
});
