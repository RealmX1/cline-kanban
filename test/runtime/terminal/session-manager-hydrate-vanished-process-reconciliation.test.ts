import { describe, expect, it, vi } from "vitest";

// 捕获 [session-hydrate-reconcile] 诊断行（与 park / stall 套件同源的 logger mock）。
const tuiFreezeWarnings = vi.hoisted(() => [] as string[]);
vi.mock("../../../src/diagnostics/tui-freeze-logger.js", () => ({
	logTuiFreezeWarning: (message: string) => {
		tuiFreezeWarnings.push(message);
	},
	logTuiFreezeError: () => {},
}));

import { type RuntimeTaskSessionSummary, runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import {
	isAwaitingUserReviewTurn,
	isSessionInterruptedMidWork,
	isSessionReadyForUserOrOrchestratorReview,
	resolveSessionFacets,
} from "../../../src/core/session-activity";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";

// `sessions.json` 只在 graceful shutdown 落盘，落的是那一刻的 liveness/pid 快照。运行时重启会带走全部
// 进程内子进程，却没有任何一方观察到它们的 exit 事件，于是磁盘上的 `live` 会残留。
// 本套件锁定 hydrateFromRecord 的运行态对账：
// - 声称仍挂着活 agent 进程且回合归 agent（running / retrying）的重建会话一律标为 `user/interrupted/interrupted`
//   并清空 pid / connectionRetry / activeBackgroundWork（不归零为 idle，也不进入待审 review）；
// - 声称挂着活进程但回合已归 user（如 awaiting_review / question）的重建会话降级为 `liveness=exited`、pid=null，
//   保留健康的用户回合语义；
// - 判据刻意不看 pid 是否还在（pid 会被复用，存在性是弱判据）。
// 反向边界同样锁死：合法的「进程已退仍等人审」（liveness=exited、pid=null）、Cline SDK 的无-pid 会话、
// 以及已落终止态（interrupted 等）的会话一律不动。

// 超出所有平台 pid 上限（Linux pid_max 上限 4194304、macOS 远低于此），故这个 pid 必然不对应任何进程。
// 与「pid 恰好仍存活」的用例配对使用，证明对账结果与 pid 存在性无关。
const PID_ABOVE_EVERY_PLATFORM_MAXIMUM = 4_194_305;

function createPersistedSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "running",
		agentId: "claude",
		workspacePath: "/tmp/worktree",
		pid: PID_ABOVE_EVERY_PLATFORM_MAXIMUM,
		startedAt: Date.now() - 60_000,
		updatedAt: Date.now() - 60_000,
		lastOutputAt: Date.now() - 60_000,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...overrides,
	};
}

function hydrateOne(summary: RuntimeTaskSessionSummary): RuntimeTaskSessionSummary {
	const manager = new TerminalSessionManager();
	manager.hydrateFromRecord({ [summary.taskId]: summary });
	const hydrated = manager.getSummary(summary.taskId);
	if (!hydrated) {
		throw new Error("Expected the hydrated summary to exist.");
	}
	return hydrated;
}

describe("TerminalSessionManager.hydrateFromRecord 运行态对账", () => {
	it("交接暂停时保留冻结的执行归属，WebSocket 陈旧会话恢复也不抹去目录", () => {
		const persisted = createPersistedSummary({
			taskConversationSessionMetadata: {
				workspaceTaskId: "task-1",
				taskConversationSessionRole: "main",
				taskConversationSessionContextSource: "main",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
				taskAutomationSuspendedForMainSessionHandover: true,
			},
		});
		const manager = new TerminalSessionManager();
		manager.hydrateFromRecord({ "task-1": persisted });
		const hydrated = manager.getSummary("task-1");
		expect(hydrated?.pid).toBeNull();
		expect(hydrated?.workspacePath).toBe(persisted.workspacePath);
		expect(hydrated?.startedAt).toBe(persisted.startedAt);
		manager.hydrateFromRecord({
			"task-1": { ...persisted, state: "awaiting_review", pid: null, reviewReason: "exit" },
		});
		const recovered = manager.recoverStaleSession("task-1");
		expect(recovered?.workspacePath).toBe(persisted.workspacePath);
		expect(recovered?.startedAt).toBe(persisted.startedAt);
		expect(recovered?.pid).toBeNull();
		expect(recovered && resolveSessionFacets(recovered).liveness).toBe("none");
	});
	it("声称 live 且 pid 已不存在的 agent 回合，重建时标记为 interrupted 并清空进程与连接字段", () => {
		tuiFreezeWarnings.length = 0;
		const persisted = createPersistedSummary();

		const hydrated = hydrateOne(persisted);

		expect(resolveSessionFacets(hydrated)).toEqual({
			turnOwner: "user",
			liveness: "interrupted",
			userTurnKind: "interrupted",
		});
		expect(isSessionInterruptedMidWork(resolveSessionFacets(hydrated))).toBe(true);
		expect(isSessionReadyForUserOrOrchestratorReview(resolveSessionFacets(hydrated))).toBe(false);
		expect(hydrated.pid).toBeNull();
		expect(hydrated.reviewReason).toBe("interrupted");
		expect(hydrated.exitCode).toBeNull();
		// agentId 有意保留：canRefresh / 恢复路径靠它路由到正确的 agent 类型。
		expect(hydrated.agentId).toBe("claude");
		// 广播 / 落盘边界的 zod facet 共生与合法组合校验须通过。
		expect(() => runtimeTaskSessionSummarySchema.parse(hydrated)).not.toThrow();
		expect(tuiFreezeWarnings.some((line) => line.includes("[session-hydrate-reconcile]"))).toBe(true);
		// 入参不得被原地改动（clone 边界）。
		expect(persisted.pid).toBe(PID_ABOVE_EVERY_PLATFORM_MAXIMUM);
	});

	it("声称 live 的用户回合（awaiting_review）重建时降级为 exited 并清 pid，保留待审语义且不再冒充活进程", () => {
		const persisted = createPersistedSummary({ state: "awaiting_review", reviewReason: "hook" });
		expect(isAwaitingUserReviewTurn(resolveSessionFacets(persisted))).toBe(true);

		const hydrated = hydrateOne(persisted);

		expect(resolveSessionFacets(hydrated)).toEqual({
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
		});
		expect(hydrated.pid).toBeNull();
		expect(hydrated.reviewReason).toBe("hook");
		expect(isSessionReadyForUserOrOrchestratorReview(resolveSessionFacets(hydrated))).toBe(true);
	});

	it("pid 恰好仍被某个进程占用也照样标记 interrupted：判据不是 PID 存在性，而是重建条目按构造不可认领", () => {
		// process.pid 必定存活（就是本测试进程自己），正是 PID 复用后「探测成功却不是本会话 agent」的形态。
		// 重建条目恒 active: null，manager 无法把这个 pid 认领回来，故它与已消失的 pid 同记为 interrupted。
		const persisted = createPersistedSummary({ pid: process.pid });

		const hydrated = hydrateOne(persisted);

		expect(resolveSessionFacets(hydrated)).toEqual({
			turnOwner: "user",
			liveness: "interrupted",
			userTurnKind: "interrupted",
		});
		expect(hydrated.pid).toBeNull();
	});

	it("connectionRetry 中的会话（liveness=retrying）同样记为 interrupted，并清掉重连中渲染", () => {
		const persisted = createPersistedSummary({
			connectionRetry: {
				status: "retrying",
				retryCount: 2,
				firstErrorAt: Date.now() - 30_000,
				lastAttemptAt: Date.now() - 5_000,
				nextAttemptAt: Date.now() + 5_000,
			},
		});
		expect(resolveSessionFacets(persisted).liveness).toBe("retrying");

		const hydrated = hydrateOne(persisted);

		expect(resolveSessionFacets(hydrated)).toEqual({
			turnOwner: "user",
			liveness: "interrupted",
			userTurnKind: "interrupted",
		});
		expect(hydrated.connectionRetry ?? null).toBeNull();
	});

	it("「进程已退但仍等人」（liveness=exited、pid 已为 null）是合法状态，不参与对账", () => {
		const persisted = createPersistedSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			pid: null,
		});
		expect(resolveSessionFacets(persisted).liveness).toBe("exited");

		const hydrated = hydrateOne(persisted);

		expect(resolveSessionFacets(hydrated).liveness).toBe("exited");
		expect(isAwaitingUserReviewTurn(resolveSessionFacets(hydrated))).toBe(true);
	});

	it("Cline SDK 会话（进程内运行、pid 恒 null、awaiting 为 live）不参与对账", () => {
		// pid 非空是「声称挂着 OS 进程」的唯一标记；Cline 的 pid=null + liveness=live 属跨重启保留的合法状态，
		// 若被一并归零，Cline 任务的待审信号会在每次重启后丢失。
		const persisted = createPersistedSummary({
			agentId: "cline",
			state: "awaiting_review",
			reviewReason: "hook",
			pid: null,
		});
		expect(resolveSessionFacets(persisted).liveness).toBe("live");

		const hydrated = hydrateOne(persisted);

		expect(resolveSessionFacets(hydrated).liveness).toBe("live");
		expect(isAwaitingUserReviewTurn(resolveSessionFacets(hydrated))).toBe(true);
	});

	it("已落终止态的会话（interrupted，pid 仍残留）不参与对账", () => {
		const persisted = createPersistedSummary({
			state: "interrupted",
			reviewReason: "interrupted",
			pid: 999,
		});
		expect(resolveSessionFacets(persisted).liveness).toBe("interrupted");

		const hydrated = hydrateOne(persisted);

		expect(resolveSessionFacets(hydrated).liveness).toBe("interrupted");
		expect(hydrated.pid).toBe(999);
		expect(hydrated.workspacePath).toBe("/tmp/worktree");
	});
});
