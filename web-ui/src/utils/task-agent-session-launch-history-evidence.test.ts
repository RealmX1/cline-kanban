import { describe, expect, it } from "vitest";

import { resolveTaskAgentSessionLaunchHistoryEvidence } from "@/utils/task-agent-session-launch-history-evidence";

describe("resolveTaskAgentSessionLaunchHistoryEvidence", () => {
	it("trusts the card's recorded launch over everything else", () => {
		expect(
			resolveTaskAgentSessionLaunchHistoryEvidence({
				mostRecentlyLaunchedAgentSessionAgentId: "claude",
				taskWorktreeExists: false,
			}),
		).toBe("launched_before");
	});

	it("treats a missing task worktree as positive evidence that no agent ever ran", () => {
		expect(
			resolveTaskAgentSessionLaunchHistoryEvidence({
				mostRecentlyLaunchedAgentSessionAgentId: undefined,
				taskWorktreeExists: false,
			}),
		).toBe("never_launched");
	});

	it.each([true, null, undefined])(
		"does not collapse a missing launch record into never-launched when worktree existence is %s",
		(taskWorktreeExists) => {
			// 字段 2026-08-13 才引入、写卡失败会被吞：缺失只表示不知道。
			expect(
				resolveTaskAgentSessionLaunchHistoryEvidence({
					mostRecentlyLaunchedAgentSessionAgentId: undefined,
					taskWorktreeExists,
				}),
			).toBe("launch_history_unknown");
		},
	);

	it("treats a claimed fresh_session task with no local launch incarnation as never_launched even when source launch record and worktree exist", () => {
		const freshClaimTransfer = {
			role: "claimed_from_peer_instance" as const,
			claimId: "11111111-1111-4111-8111-111111111111",
			sourcePeerInstance: { persistentKanbanInstanceId: "1eii4h8coplm", displayName: "M2" },
			sourceTask: { workspaceId: "cline-kanban", taskId: "cbdba", taskIncarnationCreatedAtEpochMs: 1 },
			phase: "active" as const,
			claimInitiator: { initiatorKind: "web_ui_user" as const },
			lastChangedAtEpochMs: 2,
			mainSessionContinuation: "fresh_session" as const,
		};
		expect(
			resolveTaskAgentSessionLaunchHistoryEvidence({
				mostRecentlyLaunchedAgentSessionAgentId: "antigravity",
				taskWorktreeExists: true,
				taskPeerInstanceOwnershipTransfer: freshClaimTransfer,
				mainSessionSummary: null,
			}),
		).toBe("never_launched");

		// 一旦在本机启动过并产生运行代际，立即恢复为 launched_before。
		expect(
			resolveTaskAgentSessionLaunchHistoryEvidence({
				mostRecentlyLaunchedAgentSessionAgentId: "antigravity",
				taskWorktreeExists: true,
				taskPeerInstanceOwnershipTransfer: freshClaimTransfer,
				mainSessionSummary: {
					taskId: "cbdba",
					state: "awaiting_review",
					agentId: "antigravity",
					workspacePath: "/ws/cbdba",
					pid: null,
					startedAt: 10,
					updatedAt: 11,
					lastOutputAt: 11,
					reviewReason: "exit",
					exitCode: 0,
					lastHookAt: null,
					latestHookActivity: null,
					turnOwner: "user",
					liveness: "exited",
					userTurnKind: "review",
					runtimeSessionIncarnationId: "22222222-2222-4222-8222-222222222222",
				},
			}),
		).toBe("launched_before");
	});
});
