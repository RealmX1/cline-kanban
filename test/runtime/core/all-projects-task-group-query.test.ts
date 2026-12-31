import { describe, expect, it } from "vitest";
import { buildAllProjectsTaskGroupQueryResult } from "../../../src/core/all-projects-task-group-query";
import type {
	RuntimeAllProjectsTaskGroupQuerySnapshot,
	RuntimeCrossProjectTaskSwitcherEntry,
} from "../../../src/core/api-contract";

const observedAtMs = 10_000_000_000;
const dayMs = 24 * 60 * 60_000;

function entry(
	taskId: string,
	overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {},
): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: taskId,
		agentId: "claude",
		createdAt: 0,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		turnOwner: null,
		liveness: "none",
		userTurnKind: null,
		columnId: "review",
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: observedAtMs,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
		...overrides,
	};
}

function snapshot(entries: RuntimeCrossProjectTaskSwitcherEntry[]): RuntimeAllProjectsTaskGroupQuerySnapshot {
	return {
		observedAtMs,
		recentDays: 7,
		projects: [
			{
				workspaceId: "project-a",
				projectName: "项目甲",
				projectPath: "/project-a",
				taskEntriesReadStatus: "complete",
				crossProjectTaskSwitcherEntries: entries,
			},
		],
	};
}

describe("全项目分组查询", () => {
	it("复用 Running 的回合、retrying 与 park 判据，不按看板列推测；排序不跟随输出", () => {
		const input = snapshot([
			entry("later", {
				turnOwner: "agent",
				liveness: "live",
				columnId: "validation",
				agentProcessStartedAt: 20,
				lastOutputAt: observedAtMs,
			}),
			entry("retrying", { turnOwner: "agent", liveness: "retrying", agentProcessStartedAt: 10 }),
			entry("parked", {
				turnOwner: "agent",
				isParkedAwaitingDispatchedBackgroundWork: true,
				agentProcessStartedAt: 5,
			}),
			entry("owned-waiting", {
				turnOwner: "agent",
				liveness: "live",
				isParkedAwaitingDispatchedBackgroundWork: true,
				ownedBackgroundWorkWaitingStatus: "waiting_for_result_continuation",
			}),
			entry("question", { turnOwner: "user", liveness: "live", userTurnKind: "question", columnId: "in_progress" }),
		]);
		expect(
			buildAllProjectsTaskGroupQueryResult(input, { group: "running" }).groups[0].tasks.map((row) => row.taskId),
		).toEqual(["parked", "later"]);
		expect(
			buildAllProjectsTaskGroupQueryResult(input, { group: "waiting_owned_background_work" }).groups[0].tasks,
		).toMatchObject([{ taskId: "owned-waiting" }]);
	});

	it("Pinned 可重复归组，去重计数保留跨项目同号身份", () => {
		const input = snapshot([entry("same", { turnOwner: "agent", liveness: "live", pinnedToTaskPinboardAt: 1 })]);
		input.projects.push({ ...input.projects[0], workspaceId: "project-b", projectPath: "/project-b" });
		const result = buildAllProjectsTaskGroupQueryResult(input, {});
		expect(result.groups.map((group) => group.tasks.length)).toEqual([2, 2, 0, 0, 0, 0, 0, 0]);
		expect(result.count).toBe(2);
		expect(result.groups[1].tasks.map((row) => row.workspaceId)).toEqual(["project-a", "project-b"]);
	});

	it("支持 --group interrupted 独立查询中途打断与运行失败任务，排除于 cache_warm_awaiting_user", () => {
		const input = snapshot([
			entry("mid-interrupted", {
				columnId: "in_progress",
				turnOwner: "user",
				liveness: "interrupted",
				userTurnKind: "interrupted",
				lastMainAgentConversationModelRequestDispatchObservation: {
					observedAtMs: observedAtMs - 1_000,
					evidenceKind: "post_tool_use_hook_event",
				},
			}),
			entry("mid-error", {
				columnId: "in_progress",
				turnOwner: "user",
				liveness: "failed",
				userTurnKind: "error",
			}),
			entry("ready-review", {
				columnId: "review",
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
				lastMainAgentConversationModelRequestDispatchObservation: {
					observedAtMs: observedAtMs - 1_000,
					evidenceKind: "post_tool_use_hook_event",
				},
			}),
		]);
		expect(
			buildAllProjectsTaskGroupQueryResult(input, { group: "interrupted" })
				.groups[0].tasks.map((row) => row.taskId)
				.sort(),
		).toEqual(["mid-error", "mid-interrupted"]);
		expect(
			buildAllProjectsTaskGroupQueryResult(input, { group: "cache_warm_awaiting_user" }).groups[0].tasks.map(
				(row) => row.taskId,
			),
		).toEqual(["ready-review"]);
	});

	it("按 ID 与标题做字面匹配；Recent 含 Done，7/30 天范围与共享排序一致", () => {
		const input = snapshot([
			entry("name-id", { title: "测试 [CLI]", taskSubtitle: "副标题缓存", columnId: "trash" }),
			entry("older", { taskDescriptionLastUpdatedAt: observedAtMs - 8 * dayMs }),
		]);
		expect(buildAllProjectsTaskGroupQueryResult(input, { query: "副标题缓存" }).count).toBe(1);
		expect(buildAllProjectsTaskGroupQueryResult(input, { query: "[cli]", column: "trash" }).count).toBe(1);
		expect(buildAllProjectsTaskGroupQueryResult(input, { query: "NAME-ID" }).count).toBe(1);
		expect(buildAllProjectsTaskGroupQueryResult(input, { group: "recent" }).count).toBe(1);
		expect(
			buildAllProjectsTaskGroupQueryResult({ ...input, recentDays: 30 }, { group: "recent" }).groups[0].tasks.map(
				(row) => row.taskId,
			),
		).toEqual(["name-id", "older"]);
	});

	it("缓存到期进入 Recent；部分项目不可读时保留可读结果但不得宣告完整", () => {
		const input = snapshot([
			entry("warm", {
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
				lastMainAgentConversationModelRequestDispatchObservation: {
					observedAtMs: observedAtMs - 1_000,
					evidenceKind: "post_tool_use_hook_event",
				},
			}),
		]);
		expect(buildAllProjectsTaskGroupQueryResult(input, { group: "cache_warm_awaiting_user" }).count).toBe(1);
		expect(
			buildAllProjectsTaskGroupQueryResult(
				{ ...input, observedAtMs: observedAtMs + dayMs },
				{ group: "cache_warm_awaiting_user" },
			).count,
		).toBe(0);
		input.projects.push({
			workspaceId: "unreadable",
			projectName: "不可读",
			projectPath: "/unreadable",
			taskEntriesReadStatus: "unavailable",
			unavailableReason: "读取失败",
			crossProjectTaskSwitcherEntries: [],
		});
		const result = buildAllProjectsTaskGroupQueryResult(input, {});
		expect(result.ok).toBe(false);
		expect(result.coverage.status).toBe("incomplete");
		expect(result.count).toBe(1);
	});
});

it("快照里即使混进已迁到另一台实例的墓碑卡，任何分组都不收（服务端本来也不为 CLI 产出它们）", () => {
	const result = buildAllProjectsTaskGroupQueryResult(
		snapshot([
			entry("moved-out", {
				pinnedToTaskPinboardAt: 1,
				taskPeerInstanceOwnershipTransfer: {
					role: "releasing_to_peer_instance",
					claimId: "22222222-2222-4222-8222-222222222222",
					claimingPeerInstance: { persistentKanbanInstanceId: "m2instance01", displayName: "M2", grantId: "g" },
					phase: "released",
					busyStrategy: "wait_until_ready",
					requestedAtEpochMs: observedAtMs,
					lastChangedAtEpochMs: observedAtMs,
				},
			}),
			entry("live"),
		]),
		{},
	);
	expect(result.groups.flatMap((group) => group.tasks.map((row) => row.taskId))).toEqual(["live"]);
});
