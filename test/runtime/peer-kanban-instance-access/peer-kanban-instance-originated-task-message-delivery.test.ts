import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type RuntimeTaskChatSendRequest,
	type RuntimeWorkspaceStateResponse,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core/api-contract";
import type { PeerKanbanInstanceRequestOrigin } from "../../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import {
	deliverPeerKanbanInstanceOriginatedTaskMessage,
	readPeerKanbanInstanceOriginatedTaskMessageStatus,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-originated-task-message-delivery";
import { createTempDir } from "../../utilities/temp-dir";

// 所属实例侧的跨实例消息受理：账本是真的（临时目录），看板与投递出口是假的，便于数清实际投递了几次。

const harness = vi.hoisted(() => ({
	workspaceDirectory: "",
	state: null as RuntimeWorkspaceStateResponse | null,
}));

vi.mock("../../../src/state/workspace-state", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../../src/state/workspace-state")>();
	return {
		...original,
		getWorkspaceDirectoryPath: () => harness.workspaceDirectory,
		loadPersistedWorkspaceStateById: async () => {
			if (!harness.state) throw new Error("测试没有准备看板");
			return harness.state;
		},
	};
});

const scope = { workspaceId: "shared-fixture-project", workspacePath: "/owner/shared-fixture-project" };
const evidence = {
	decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" as const },
};

function origin(grantId = "grant-1"): PeerKanbanInstanceRequestOrigin {
	return {
		originPersistentKanbanInstanceId: "aaaaaaaaaaaa",
		originKanbanInstanceDisplayName: "M2",
		peerKanbanInstanceAccessGrantId: grantId,
		actorAsResolvedByOriginKanbanInstance: null,
	};
}

function session(taskId: string) {
	return runtimeTaskSessionSummarySchema.parse({
		taskId,
		state: "idle",
		agentId: "claude",
		workspacePath: "/owner/worktree",
		pid: 1,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		runtimeSessionIncarnationId: `${taskId}-incarnation`,
	});
}

function boardWithTask(present: boolean): RuntimeWorkspaceStateResponse {
	return {
		repoPath: scope.workspacePath,
		statePath: harness.workspaceDirectory,
		git: { currentBranch: "main", defaultBranch: "main", branches: [] },
		revision: 1,
		board: {
			columns: [
				{
					id: "in_progress",
					title: "进行中",
					cards: present
						? [
								{
									id: "0030c",
									title: "所属实例上的任务",
									prompt: "实现",
									startInPlanMode: false,
									baseRef: "main",
									createdAt: 1_000,
									updatedAt: 1_000,
								},
							]
						: [],
				},
			],
		},
		sessions: { "0030c": session("0030c") },
	} as RuntimeWorkspaceStateResponse;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function createDeps() {
	const sentRequests: RuntimeTaskChatSendRequest[] = [];
	const enqueuedRequests: Array<{ text: string; idempotencyKey: string }> = [];
	return {
		sentRequests,
		enqueuedRequests,
		deps: {
			sendTaskChatMessage: async (_scope: typeof scope, request: RuntimeTaskChatSendRequest) => {
				sentRequests.push(request);
				return {
					ok: true,
					message: {
						id: `message-${sentRequests.length}`,
						role: "user" as const,
						content: request.text,
						createdAt: 1,
					},
					summary: {
						...session("0030c"),
						latestTurnCheckpoint: { turn: 3, ref: "refs/old", commit: "abc", createdAt: 1 },
					},
					terminalDelivery: { status: "accepted_pending_submit_confirmation" as const },
				};
			},
			enqueueAgentIdleGatedProgrammaticTaskChatMessage: async (
				_scope: typeof scope,
				request: { text: string; idempotencyKey: string },
			) => {
				enqueuedRequests.push({ text: request.text, idempotencyKey: request.idempotencyKey });
				return { ok: true, injectionLedgerRecordDisposition: "created" as const };
			},
		},
	};
}

const deliver = (
	deps: ReturnType<typeof createDeps>["deps"],
	text: string,
	options: {
		idempotencyKey?: string;
		from?: PeerKanbanInstanceRequestOrigin;
		source?: string;
		idleGate?: boolean;
	} = {},
) =>
	deliverPeerKanbanInstanceOriginatedTaskMessage(deps as never, scope, options.from ?? origin(), evidence, {
		taskId: "0030c",
		text,
		source: options.source ?? "peer-test",
		idempotencyKey: options.idempotencyKey ?? "message-key-1",
		promptSha256: sha256(text),
		...(options.idleGate ? { agentIdleGate: { maxWaitForAgentIdleMs: 60_000 } } : {}),
	});

beforeEach(() => {
	harness.workspaceDirectory = createTempDir("kanban-peer-message-delivery-").path;
	harness.state = boardWithTask(true);
});

afterEach(() => {
	harness.state = null;
});

describe("所属实例受理跨实例消息", () => {
	it("回执丢失后的重试只投递一次；记录按 grant 命名空间落在所属实例的账本里", async () => {
		const { deps, sentRequests } = createDeps();
		const first = await deliver(deps, "看一下这个失败的测试");
		const retried = await deliver(deps, "看一下这个失败的测试");
		expect(first.ok && retried.ok).toBe(true);
		expect(first.record?.checkpoint_id).toBeUndefined();
		expect(sentRequests).toHaveLength(1);
		expect(sentRequests[0]?.text).toBe("【跨实例消息｜来自 M2】\n\n看一下这个失败的测试");
		expect(first.owningInstanceLedgerIdempotencyKey).toBe("peer:grant-1:message-key-1");
		expect(retried.record?.message_id).toBe(first.record?.message_id);
		const status = await readPeerKanbanInstanceOriginatedTaskMessageStatus(scope, origin(), {
			taskId: "0030c",
			idempotencyKey: "message-key-1",
		});
		expect(status.found).toBe(true);
	});

	it("消息送达后卡被删除：同键重试仍拿到原记录，而不是「找不到任务」", async () => {
		const { deps, sentRequests } = createDeps();
		const first = await deliver(deps, "第一条");
		harness.state = boardWithTask(false);
		const retried = await deliver(deps, "第一条");
		expect(retried).toMatchObject({ ok: true });
		expect(retried.record?.message_id).toBe(first.record?.message_id);
		expect(sentRequests).toHaveLength(1);
		// 新键在卡已删除时如实报找不到。
		expect(await deliver(deps, "第二条", { idempotencyKey: "message-key-2" })).toMatchObject({ ok: false });
	});

	it("同键不同正文是冲突；不同 grant 用同一个键各投各的", async () => {
		const { deps, sentRequests } = createDeps();
		await deliver(deps, "原文");
		expect(await deliver(deps, "改过的正文")).toMatchObject({ ok: false, idempotencyConflict: true });
		expect(await deliver(deps, "原文", { from: origin("grant-2") })).toMatchObject({ ok: true });
		expect(sentRequests).toHaveLength(2);
	});

	it("单行斜杠命令原样送达，不加来源行", async () => {
		const { deps, sentRequests } = createDeps();
		const response = await deliver(deps, "/compact");
		expect(response).toMatchObject({ ok: true, deliveredMessageOriginLine: null });
		expect(sentRequests[0]?.text).toBe("/compact");
	});

	it("空闲门控：排进所属实例的队列，正文带来源行、键带命名空间", async () => {
		const { deps, sentRequests, enqueuedRequests } = createDeps();
		expect(await deliver(deps, "空闲时再看", { idleGate: true })).toMatchObject({ ok: true });
		expect(sentRequests).toHaveLength(0);
		expect(enqueuedRequests).toEqual([
			{ text: "【跨实例消息｜来自 M2】\n\n空闲时再看", idempotencyKey: "peer:grant-1:message-key-1" },
		]);
	});

	it("所属实例内部的交接来源不接受其他实例使用", async () => {
		const { deps, sentRequests } = createDeps();
		expect(await deliver(deps, "接着做", { source: "task_main_session_handover" })).toMatchObject({ ok: false });
		expect(sentRequests).toHaveLength(0);
	});
});
