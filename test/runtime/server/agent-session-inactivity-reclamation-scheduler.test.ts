// 会话回收调度器：到期判定、重启恢复三分支、陈旧定时器双重防护（四种独立失效方式）、
// 退避重试、崩溃中断的回收重跑、以及扫描重入保护。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS } from "../../../src/core/agent-turn-failure-reported-by-harness";
import type { RuntimeAgentSessionReclamationOutcome, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	type AgentSessionReclamationRequest,
	computeReclaimRetryBackoffMs,
	createAgentSessionInactivityReclamationScheduler,
} from "../../../src/server/agent-session-inactivity-reclamation-scheduler";
import type {
	AgentSessionReclamationState,
	PersistedAgentSessionReclamationDeadlineRecord,
	UpdateAgentSessionReclamationProgressInput,
} from "../../../src/state/agent-session-reclamation-deadline-store";

const NOW = 1_700_000_000_000;
const ONE_HOUR_MS = 60 * 60_000;
const WORKSPACE_ID = "ws-1";
const INCARNATION = "incarnation-1";

function makeRecord(
	overrides: Partial<PersistedAgentSessionReclamationDeadlineRecord> = {},
): PersistedAgentSessionReclamationDeadlineRecord {
	return {
		recordId: `task-a:${INCARNATION}:1`,
		taskId: "task-a",
		agentId: "claude",
		sessionTransport: "pty_terminal",
		runtimeSessionIncarnationId: INCARNATION,
		agentResponseGenerationTurnSequence: 1,
		retentionAnchorKind: "agent_response_generation_stopped",
		retentionAnchorAt: NOW - ONE_HOUR_MS,
		responseGenerationStopSignalConfidence: "harness_turn_complete",
		reclamationEligibleAt: NOW,
		reclamationState: "grace_running",
		reclamationAttemptCount: 0,
		nextReclaimRetryAt: null,
		lastReclaimFailureReason: null,
		createdAt: NOW - ONE_HOUR_MS,
		updatedAt: NOW - ONE_HOUR_MS,
		schemaVersion: 1,
		...overrides,
	};
}

// 处于计时态的 summary：等人回合 + 进程仍活着 + 活体与回合序号匹配。
function makeDeadlineBearingSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-a",
		state: "awaiting_review",
		agentId: "claude",
		workspacePath: "/repo",
		pid: 4242,
		startedAt: NOW - 2 * ONE_HOUR_MS,
		updatedAt: NOW - ONE_HOUR_MS,
		lastOutputAt: NOW - ONE_HOUR_MS,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		runtimeSessionIncarnationId: INCARNATION,
		agentResponseGenerationTurnSequence: 1,
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		...overrides,
	};
}

function successOutcome(request: AgentSessionReclamationRequest): RuntimeAgentSessionReclamationOutcome {
	return {
		runtimeSessionIncarnationId: request.record.runtimeSessionIncarnationId,
		sessionTransport: request.record.sessionTransport,
		reclamationTrigger: "response_generation_grace_period_expired",
		attemptedAt: request.attemptedAt,
		completedAt: request.attemptedAt + 10,
		rootProcessExitConfirmed: true,
		descendantProcessesExitConfirmed: true,
		survivingDescendantPids: [],
		usedForcefulEscalation: false,
		releasedResources: ["pty"],
		failureReason: null,
		nextRetryAt: null,
	};
}

interface SchedulerHarness {
	records: PersistedAgentSessionReclamationDeadlineRecord[];
	summaryByTaskId: Map<string, RuntimeTaskSessionSummary | null>;
	progressUpdates: Array<{ recordId: string } & UpdateAgentSessionReclamationProgressInput>;
	supersededTaskIds: string[];
	reclaimRequests: AgentSessionReclamationRequest[];
	pendingUserDecisionReclaimMarkings: Array<{ workspaceId: string; taskId: string; reclaimedAt: number }>;
	// 「标记待答决策」与「真正动手回收」的相对先后，用来钉死计划 §7.2 要求的时序。
	reclamationStepOrder: Array<"mark-pending-user-decisions" | "reclaim-agent-session">;
}

function createHarness(): SchedulerHarness {
	return {
		records: [],
		summaryByTaskId: new Map(),
		progressUpdates: [],
		supersededTaskIds: [],
		reclaimRequests: [],
		pendingUserDecisionReclaimMarkings: [],
		reclamationStepOrder: [],
	};
}

function createScheduler(
	harness: SchedulerHarness,
	options: {
		nowMs?: number;
		readUserTurnIdleProcessRetentionDurationMinutes?: () => Promise<number>;
		deadlineWriteFailure?: () => boolean;
		hasBackgroundAgentExecutionRequiringRetention?: () => Promise<boolean>;
		reclaim?: (request: AgentSessionReclamationRequest) => Promise<RuntimeAgentSessionReclamationOutcome>;
		markPendingUserDecisionsReclaimed?: (workspaceId: string, taskId: string, reclaimedAt: number) => Promise<number>;
		inspectNativeTurnExecutionBeforeReviewReclamation?: Parameters<
			typeof createAgentSessionInactivityReclamationScheduler
		>[0]["inspectNativeTurnExecutionBeforeReviewReclamation"];
	} = {},
) {
	const nowMs = options.nowMs ?? NOW;
	return createAgentSessionInactivityReclamationScheduler({
		now: () => nowMs,
		readUserTurnIdleProcessRetentionDurationMinutes:
			options.readUserTurnIdleProcessRetentionDurationMinutes ?? (async () => 60),
		hasBackgroundAgentExecutionRequiringRetention:
			options.hasBackgroundAgentExecutionRequiringRetention ?? (async () => false),
		getTaskSessionSummary: (_workspaceId, taskId) => harness.summaryByTaskId.get(taskId) ?? null,
		inspectNativeTurnExecutionBeforeReviewReclamation: options.inspectNativeTurnExecutionBeforeReviewReclamation,
		reclaimAgentSession: async (request) => {
			harness.reclaimRequests.push(request);
			harness.reclamationStepOrder.push("reclaim-agent-session");
			return await (options.reclaim ?? (async (r) => successOutcome(r)))(request);
		},
		markPendingUserDecisionsReclaimed: async (workspaceId, taskId, reclaimedAt) => {
			harness.pendingUserDecisionReclaimMarkings.push({ workspaceId, taskId, reclaimedAt });
			harness.reclamationStepOrder.push("mark-pending-user-decisions");
			return await (options.markPendingUserDecisionsReclaimed ?? (async () => 1))(workspaceId, taskId, reclaimedAt);
		},
		readAllDeadlineRecords: async (): Promise<Record<string, PersistedAgentSessionReclamationDeadlineRecord[]>> =>
			harness.records.length > 0 ? { [WORKSPACE_ID]: harness.records } : {},
		refreshUserTurnIdleProcessRetentionDeadline: async (_workspaceId, recordId, minutes, updatedAt) => {
			if (options.deadlineWriteFailure?.()) throw new Error("期限写入暂时不可用");
			const index = harness.records.findIndex((record) => record.recordId === recordId);
			const existing = harness.records[index];
			if (!existing) return null;
			const refreshed = {
				...existing,
				reclamationEligibleAt: existing.retentionAnchorAt + minutes * 60_000,
				updatedAt,
			};
			harness.records[index] = refreshed;
			return refreshed;
		},
		updateReclamationProgress: async (_workspaceId, recordId, input) => {
			harness.progressUpdates.push({ recordId, ...input });
			const index = harness.records.findIndex((candidate) => candidate.recordId === recordId);
			const existing = harness.records[index];
			if (existing === undefined) {
				return null;
			}
			// 与真实 store 同语义：替换成新对象而非原地改，故调度器本轮持有的 record 引用不被篡改。
			const updated: PersistedAgentSessionReclamationDeadlineRecord = {
				...existing,
				reclamationState: input.reclamationState,
				reclamationAttemptCount:
					input.incrementAttemptCount === true
						? existing.reclamationAttemptCount + 1
						: existing.reclamationAttemptCount,
			};
			harness.records[index] = updated;
			return updated;
		},
		supersedeRetentionDeadlines: async (_workspaceId, taskId) => {
			harness.supersededTaskIds.push(taskId);
			harness.records = harness.records.map((record) =>
				record.taskId === taskId ? { ...record, reclamationState: "superseded" as const } : record,
			);
			return 1;
		},
	});
}

describe("原生回合补证先于重启恢复回收", () => {
	it.each(["grace_running", "reclaiming", "reclaim_failed"] as const)(
		"%s 的补证未知时不标记、不回收，恢复后可继续",
		async (reclamationState) => {
			const harness = createHarness();
			harness.records.push(
				makeRecord({
					agentId: "codex",
					reclamationState,
					responseGenerationStopSignalConfidence: "prompt_ready_fallback",
				}),
			);
			harness.summaryByTaskId.set(
				"task-a",
				makeDeadlineBearingSummary({ agentId: "codex", reviewReason: "idle_stall" }),
			);
			let ready = false;
			const scheduler = createScheduler(harness, {
				inspectNativeTurnExecutionBeforeReviewReclamation: async () =>
					ready ? "allow_reclamation" : "defer_reclamation",
			});
			await scheduler.runSweepNow();
			expect(harness.reclaimRequests).toEqual([]);
			expect(harness.pendingUserDecisionReclaimMarkings).toEqual([]);
			expect(harness.progressUpdates).toEqual([]);
			ready = true;
			await scheduler.runSweepNow();
			expect(harness.reclaimRequests).toHaveLength(1);
		},
	);
	it.each(["idle_stall", "hook"] as const)("%s 同回合纠偏后作废旧期限，不靠虚增序号挡回收", async (reviewReason) => {
		const harness = createHarness();
		harness.records.push(makeRecord());
		const summary = makeDeadlineBearingSummary({ agentId: "codex", reviewReason });
		harness.summaryByTaskId.set("task-a", summary);
		const scheduler = createScheduler(harness, {
			inspectNativeTurnExecutionBeforeReviewReclamation: async () => {
				harness.summaryByTaskId.set("task-a", {
					...summary,
					state: "running",
					turnOwner: "agent",
					userTurnKind: null,
					reviewReason: null,
				});
				return "defer_reclamation";
			},
		});
		const result = await scheduler.runSweepNow();
		expect(result.supersededStaleCount).toBe(1);
		expect(harness.supersededTaskIds).toEqual(["task-a"]);
		expect(harness.reclaimRequests).toEqual([]);
	});
	it("补证期间切换 incarnation，晚到放行也不能终止新会话", async () => {
		const harness = createHarness();
		harness.records.push(makeRecord());
		const summary = makeDeadlineBearingSummary();
		harness.summaryByTaskId.set("task-a", summary);
		const scheduler = createScheduler(harness, {
			inspectNativeTurnExecutionBeforeReviewReclamation: async () => {
				harness.summaryByTaskId.set("task-a", { ...summary, runtimeSessionIncarnationId: "new-incarnation" });
				return "allow_reclamation";
			},
		});
		await scheduler.runSweepNow();
		expect(harness.reclaimRequests).toEqual([]);
		expect(harness.supersededTaskIds).toEqual(["task-a"]);
	});
	it("单个核验故障只推迟对应会话，其他到期任务继续处理", async () => {
		const harness = createHarness();
		harness.records.push(makeRecord(), makeRecord({ taskId: "task-b", recordId: "task-b:incarnation-1:1" }));
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		harness.summaryByTaskId.set("task-b", makeDeadlineBearingSummary({ taskId: "task-b" }));
		const scheduler = createScheduler(harness, {
			inspectNativeTurnExecutionBeforeReviewReclamation: async (_workspaceId, taskId) => {
				if (taskId === "task-a") throw new Error("原生端点暂缺");
				return "allow_reclamation";
			},
		});
		await scheduler.runSweepNow();
		expect(harness.reclaimRequests.map((request) => request.record.taskId)).toEqual(["task-b"]);
	});
});

describe("触限后等待恢复的会话", () => {
	const TURN_ENDED_AT = NOW - ONE_HOUR_MS;
	const failedSummary = (
		failure: Partial<NonNullable<RuntimeTaskSessionSummary["agentTurnFailureReportedByHarness"]>> = {},
	) =>
		makeDeadlineBearingSummary({
			userTurnKind: "error",
			agentTurnFailureReportedByHarness: {
				failureType: "rate_limit",
				observedAtMs: TURN_ENDED_AT,
				runtimeSessionIncarnationId: INCARNATION,
				turnSequence: 1,
				...failure,
			},
		});
	const sweepAt = async (harness: SchedulerHarness, nowMs: number, options = {}) =>
		await createScheduler(harness, { nowMs, ...options }).runSweepNow();

	it("空闲超过 60 分钟不回收、不改账本，到上限后照常回收", async () => {
		const harness = createHarness();
		const record = makeRecord();
		harness.records = [record];
		harness.summaryByTaskId.set("task-a", failedSummary());
		const protectionEndsAt = TURN_ENDED_AT + USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS;
		for (const nowMs of [NOW, NOW + ONE_HOUR_MS, protectionEndsAt - 1]) {
			// 每次都换一个新的调度器：看板重启后仍要成立，判断只能来自持久摘要。
			expect((await sweepAt(harness, nowMs)).reclaimedCount).toBe(0);
		}
		expect(harness.reclaimRequests).toEqual([]);
		expect(harness.progressUpdates).toEqual([]);
		expect(harness.records[0]?.reclamationEligibleAt).toBe(record.reclamationEligibleAt);

		expect((await sweepAt(harness, protectionEndsAt)).reclaimedCount).toBe(1);
		expect(harness.reclaimRequests).toHaveLength(1);
	});

	it.each(["server_error", "authentication_failed"])("%s 不享受保护，60 分钟后照常回收", async (failureType) => {
		const harness = createHarness();
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", failedSummary({ failureType }));
		expect((await sweepAt(harness, NOW)).reclaimedCount).toBe(1);
	});

	it("恢复后正常完工：记录已清除，从那次完工起 60 分钟回收", async () => {
		const harness = createHarness();
		const finishedAt = NOW + 2 * ONE_HOUR_MS;
		harness.records = [
			makeRecord({
				recordId: `task-a:${INCARNATION}:2`,
				agentResponseGenerationTurnSequence: 2,
				retentionAnchorAt: finishedAt,
				reclamationEligibleAt: finishedAt + ONE_HOUR_MS,
			}),
		];
		harness.summaryByTaskId.set(
			"task-a",
			makeDeadlineBearingSummary({
				agentResponseGenerationTurnSequence: 2,
				agentTurnFailureReportedByHarness: null,
			}),
		);
		expect((await sweepAt(harness, finishedAt + ONE_HOUR_MS - 1)).reclaimedCount).toBe(0);
		expect((await sweepAt(harness, finishedAt + ONE_HOUR_MS)).reclaimedCount).toBe(1);
	});

	it("上一个活体留下的触限记录不保护重启出来的新会话", async () => {
		const harness = createHarness();
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", failedSummary({ runtimeSessionIncarnationId: "incarnation-0" }));
		expect((await sweepAt(harness, NOW)).reclaimedCount).toBe(1);
	});

	it("回收已经开始后才报告触限：终止前的同步复核仍拦得住", async () => {
		const harness = createHarness();
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		await sweepAt(harness, NOW, {
			markPendingUserDecisionsReclaimed: async () => {
				harness.summaryByTaskId.set("task-a", failedSummary({ observedAtMs: NOW }));
				return 1;
			},
		});
		expect(harness.pendingUserDecisionReclaimMarkings).toHaveLength(1);
		expect(harness.reclaimRequests).toEqual([]);
		expect(harness.records[0]?.reclamationState).toBe("grace_running");
	});
});

describe("computeReclaimRetryBackoffMs（指数退避 + 封顶）", () => {
	it("首次 4 秒、逐次翻倍、30 分钟封顶", () => {
		expect(computeReclaimRetryBackoffMs(1)).toBe(4_000);
		expect(computeReclaimRetryBackoffMs(2)).toBe(8_000);
		expect(computeReclaimRetryBackoffMs(3)).toBe(16_000);
		expect(computeReclaimRetryBackoffMs(99)).toBe(30 * 60_000);
	});
});

describe("到期判定", () => {
	let harness: SchedulerHarness;

	beforeEach(() => {
		harness = createHarness();
	});

	it("已到期且判据仍成立 → 执行回收并标 reclaimed", async () => {
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const result = await createScheduler(harness).runSweepNow();

		expect(result.reclaimedCount).toBe(1);
		expect(harness.reclaimRequests).toHaveLength(1);
		// 先落 reclaiming（崩溃恢复的标记），再落 reclaimed。
		expect(harness.progressUpdates.map((update) => update.reclamationState)).toEqual(["reclaiming", "reclaimed"]);
	});

	it("未到期 → 跳过，不动进程也不动账本", async () => {
		harness.records = [makeRecord({ retentionAnchorAt: NOW - ONE_HOUR_MS + 1, reclamationEligibleAt: NOW + 1 })];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const result = await createScheduler(harness).runSweepNow();

		expect(result.skippedNotDueCount).toBe(1);
		expect(harness.reclaimRequests).toEqual([]);
		expect(harness.progressUpdates).toEqual([]);
	});

	it("显式无期限（park --no-expiry）→ 永不到期", async () => {
		harness.records = [
			makeRecord({
				retentionAnchorKind: "session_parked_awaiting_dispatched_background_work",
				responseGenerationStopSignalConfidence: null,
				reclamationEligibleAt: null,
			}),
		];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const result = await createScheduler(harness).runSweepNow();

		expect(result.skippedNotDueCount).toBe(1);
		expect(harness.reclaimRequests).toEqual([]);
	});

	it.each(["reclaimed", "superseded"] as AgentSessionReclamationState[])("终态记录（%s）不再被扫描", async (state) => {
		harness.records = [makeRecord({ reclamationState: state })];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const result = await createScheduler(harness).runSweepNow();

		expect(result.inspectedRecordCount).toBe(0);
		expect(harness.reclaimRequests).toEqual([]);
	});
});

describe("陈旧定时器防护（四种独立失效方式，任一命中都不得回收）", () => {
	let harness: SchedulerHarness;

	beforeEach(() => {
		harness = createHarness();
		harness.records = [makeRecord()];
	});

	async function expectSupersededWithoutReclaim() {
		const result = await createScheduler(harness).runSweepNow();
		expect(result.supersededStaleCount).toBe(1);
		expect(result.reclaimedCount).toBe(0);
		expect(harness.reclaimRequests).toEqual([]);
		expect(harness.supersededTaskIds).toEqual(["task-a"]);
		// 没动手回收 ⇒ 待答决策也不得被标成「会话已被回收」（否则 UI 会去恢复一个还活着的会话）。
		expect(harness.pendingUserDecisionReclaimMarkings).toEqual([]);
	}

	it("活体变了（会话被重启过）", async () => {
		harness.summaryByTaskId.set(
			"task-a",
			makeDeadlineBearingSummary({ runtimeSessionIncarnationId: "incarnation-2" }),
		);
		await expectSupersededWithoutReclaim();
	});

	it("回合序号推进了（用户又发了一句）", async () => {
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary({ agentResponseGenerationTurnSequence: 2 }));
		await expectSupersededWithoutReclaim();
	});

	it("会话已回到 agent 回合（agent 复生）", async () => {
		harness.summaryByTaskId.set(
			"task-a",
			makeDeadlineBearingSummary({ state: "running", turnOwner: "agent", userTurnKind: null, reviewReason: null }),
		);
		await expectSupersededWithoutReclaim();
	});

	it("进程已经退出了（没有可回收的运行时）", async () => {
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary({ liveness: "exited", pid: null }));
		await expectSupersededWithoutReclaim();
	});

	it("summary 已经不在内存里（服务重启 / 项目被移除）", async () => {
		harness.summaryByTaskId.set("task-a", null);
		await expectSupersededWithoutReclaim();
	});
});

describe("重启恢复", () => {
	let harness: SchedulerHarness;

	beforeEach(() => {
		harness = createHarness();
	});

	it("停机期间早已到期的记录，启动扫描立刻处理（绝对期限，无需补偿逻辑）", async () => {
		harness.records = [makeRecord({ reclamationEligibleAt: NOW - 3 * ONE_HOUR_MS })];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const result = await createScheduler(harness).runSweepNow();
		expect(result.reclaimedCount).toBe(1);
	});

	it("重启按当前设置复算已到期的 reclaiming 记录后重跑幂等回收", async () => {
		harness.records = [
			makeRecord({
				reclamationState: "reclaiming",
				reclamationAttemptCount: 1,
				reclamationEligibleAt: NOW + ONE_HOUR_MS,
			}),
		];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const result = await createScheduler(harness).runSweepNow();
		expect(result.reclaimedCount).toBe(1);
		expect(result.skippedNotDueCount).toBe(0);
	});

	it.each([NOW, NOW + ONE_HOUR_MS])(
		"重启遇到 reclaiming 的持久期限 %s，延长后等待新期限再恢复回收",
		async (reclamationEligibleAt) => {
			harness.records = [
				makeRecord({ reclamationState: "reclaiming", reclamationAttemptCount: 1, reclamationEligibleAt }),
			];
			harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
			const inspectNativeTurnExecutionBeforeReviewReclamation = vi.fn(async () => "allow_reclamation" as const);
			const result = await createScheduler(harness, {
				readUserTurnIdleProcessRetentionDurationMinutes: async () => 120,
				inspectNativeTurnExecutionBeforeReviewReclamation,
			}).runSweepNow();

			expect(result.skippedNotDueCount).toBe(1);
			expect(inspectNativeTurnExecutionBeforeReviewReclamation).not.toHaveBeenCalled();
			expect(harness.reclaimRequests).toEqual([]);
			expect(harness.pendingUserDecisionReclaimMarkings).toEqual([]);
			expect(harness.progressUpdates).toEqual([]);
			expect(harness.records[0]).toMatchObject({
				reclamationState: "reclaiming",
				reclamationAttemptCount: 1,
				retentionAnchorAt: NOW - ONE_HOUR_MS,
				reclamationEligibleAt: NOW + ONE_HOUR_MS,
			});

			const resumedResult = await createScheduler(harness, {
				nowMs: NOW + ONE_HOUR_MS,
				readUserTurnIdleProcessRetentionDurationMinutes: async () => 120,
			}).runSweepNow();
			expect(resumedResult.reclaimedCount).toBe(1);
			expect(harness.reclaimRequests).toHaveLength(1);
			expect(harness.records[0]?.reclamationAttemptCount).toBe(2);
		},
	);
});

describe("回收失败与退避", () => {
	let harness: SchedulerHarness;

	beforeEach(() => {
		harness = createHarness();
	});

	it("执行器返回 failureReason → reclaim_failed + 退避时刻", async () => {
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const result = await createScheduler(harness, {
			reclaim: async (request) => ({
				...successOutcome(request),
				rootProcessExitConfirmed: false,
				survivingDescendantPids: [999],
				failureReason: "SIGKILL 后仍存活",
			}),
		}).runSweepNow();

		expect(result.failedCount).toBe(1);
		const failedUpdate = harness.progressUpdates.at(-1);
		expect(failedUpdate?.reclamationState).toBe("reclaim_failed");
		expect(failedUpdate?.nextReclaimRetryAt).toBe(NOW + 4_000);
		expect(failedUpdate?.lastReclaimFailureReason).toBe("SIGKILL 后仍存活");
	});

	it("执行器抛异常 → 同样落 reclaim_failed，不掀翻整轮扫描", async () => {
		harness.records = [makeRecord(), makeRecord({ recordId: `task-b:${INCARNATION}:1`, taskId: "task-b" })];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		harness.summaryByTaskId.set("task-b", makeDeadlineBearingSummary({ taskId: "task-b" }));
		const result = await createScheduler(harness, {
			reclaim: async (request) => {
				if (request.record.taskId === "task-a") {
					throw new Error("PTY 已消失");
				}
				return successOutcome(request);
			},
		}).runSweepNow();

		expect(result.failedCount).toBe(1);
		expect(result.reclaimedCount).toBe(1);
	});

	it("退避窗口内不重试", async () => {
		harness.records = [
			makeRecord({
				reclamationState: "reclaim_failed",
				reclamationAttemptCount: 1,
				nextReclaimRetryAt: NOW + 1_000,
			}),
		];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const result = await createScheduler(harness).runSweepNow();
		expect(result.skippedBackoffCount).toBe(1);
		expect(harness.reclaimRequests).toEqual([]);
	});

	it("退避窗口已过 → 重试并累加尝试次数", async () => {
		harness.records = [
			makeRecord({
				reclamationState: "reclaim_failed",
				reclamationAttemptCount: 2,
				nextReclaimRetryAt: NOW - 1,
			}),
		];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const result = await createScheduler(harness, {
			reclaim: async (request) => ({ ...successOutcome(request), failureReason: "仍然失败" }),
		}).runSweepNow();

		expect(result.failedCount).toBe(1);
		// 第 3 次尝试 → 退避 16 秒。
		expect(harness.progressUpdates.at(-1)?.nextReclaimRetryAt).toBe(NOW + 16_000);
	});
});

describe("扫描重入保护", () => {
	it("上一轮扫描未结束时，再次触发返回同一个 promise，不会把同一条记录回收两次", async () => {
		const harness = createHarness();
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		// 同步建好闸门，免得「执行器什么时候被调用」影响释放时机。
		let releaseReclaim: () => void = () => undefined;
		const reclaimGate = new Promise<void>((resolve) => {
			releaseReclaim = resolve;
		});
		const scheduler = createScheduler(harness, {
			reclaim: async (request) => {
				await reclaimGate;
				return successOutcome(request);
			},
		});

		const firstSweep = scheduler.runSweepNow();
		const secondSweep = scheduler.runSweepNow();
		expect(secondSweep).toBe(firstSweep);
		releaseReclaim();
		await firstSweep;
		expect(harness.reclaimRequests).toHaveLength(1);
	});
});

// 计划 §7.2：「回收前：把该 task 所有 status==="pending" 记录标 reclaimedAt」。
// 漏标的后果不是显示瑕疵——下游会以为还能把答案直接投给一个已经死掉的会话。
describe("回收前标记待答决策为已回收", () => {
	let harness: SchedulerHarness;

	beforeEach(() => {
		harness = createHarness();
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
	});

	it("动手回收之前先标记，时刻取本轮扫描时刻", async () => {
		const result = await createScheduler(harness).runSweepNow();

		expect(result.reclaimedCount).toBe(1);
		expect(harness.pendingUserDecisionReclaimMarkings).toEqual([
			{ workspaceId: WORKSPACE_ID, taskId: "task-a", reclaimedAt: NOW },
		]);
		expect(harness.reclamationStepOrder).toEqual(["mark-pending-user-decisions", "reclaim-agent-session"]);
	});

	it("回收判失败（进程仍存活）同样已标记——宁可多标一次恢复，也不漏标丢答案", async () => {
		const result = await createScheduler(harness, {
			reclaim: async (request) => ({
				...successOutcome(request),
				rootProcessExitConfirmed: false,
				failureReason: "SIGKILL 后仍存活",
			}),
		}).runSweepNow();

		expect(result.failedCount).toBe(1);
		expect(harness.pendingUserDecisionReclaimMarkings).toHaveLength(1);
	});

	it("执行器抛异常同样已标记（标记发生在动手之前）", async () => {
		const result = await createScheduler(harness, {
			reclaim: async () => {
				throw new Error("PTY 已消失");
			},
		}).runSweepNow();

		expect(result.failedCount).toBe(1);
		expect(harness.pendingUserDecisionReclaimMarkings).toHaveLength(1);
	});

	it("标记写盘失败不掀翻回收，也不产生 unhandled rejection", async () => {
		const result = await createScheduler(harness, {
			markPendingUserDecisionsReclaimed: async () => {
				throw new Error("决策账本写入失败");
			},
		}).runSweepNow();

		expect(result.reclaimedCount).toBe(1);
		expect(result.failedCount).toBe(0);
		expect(harness.reclaimRequests).toHaveLength(1);
	});
});

describe("回收结果回调", () => {
	it("成功与失败都上报 outcome，供 UI 的「会话已被回收」标注使用", async () => {
		const harness = createHarness();
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const onReclamationOutcome = vi.fn();
		await createAgentSessionInactivityReclamationScheduler({
			now: () => NOW,
			getTaskSessionSummary: (_workspaceId, taskId) => harness.summaryByTaskId.get(taskId) ?? null,
			reclaimAgentSession: async (request) => successOutcome(request),
			readAllDeadlineRecords: async () => ({ [WORKSPACE_ID]: harness.records }),
			updateReclamationProgress: async () => null,
			supersedeRetentionDeadlines: async () => 0,
			markPendingUserDecisionsReclaimed: async () => 0,
			onReclamationOutcome,
		}).runSweepNow();

		expect(onReclamationOutcome).toHaveBeenCalledTimes(1);
		expect(onReclamationOutcome.mock.calls[0]?.[0]?.workspaceId).toBe(WORKSPACE_ID);
		expect(onReclamationOutcome.mock.calls[0]?.[0]?.outcome?.rootProcessExitConfirmed).toBe(true);
	});
});

describe("后台 Agent 优先于闲置与 park 回收", () => {
	it.each(["agent_response_generation_stopped", "session_parked_awaiting_dispatched_background_work"] as const)(
		"%s 等待退出证据后自动接续回收",
		async (retentionAnchorKind) => {
			const harness = createHarness();
			harness.records.push(makeRecord({ retentionAnchorKind }));
			harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
			let retentionRequired = true;
			const scheduler = createScheduler(harness, {
				hasBackgroundAgentExecutionRequiringRetention: async () => retentionRequired,
			});
			await scheduler.runSweepNow();
			expect(harness.reclaimRequests).toHaveLength(0);
			expect(harness.pendingUserDecisionReclaimMarkings).toHaveLength(0);
			retentionRequired = false;
			await scheduler.runSweepNow();
			expect(harness.reclaimRequests).toHaveLength(1);
		},
	);
});

describe("最新全局待命时间先于到期判定", () => {
	it.each(["grace_running", "reclaiming", "reclaim_failed"] as const)(
		"%s 的原生补证等待期间延长设置，回收前重新核实并暂停旧期限",
		async (reclamationState) => {
			const harness = createHarness();
			harness.records = [makeRecord({ reclamationState })];
			harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
			let minutes = 60;
			const scheduler = createScheduler(harness, {
				readUserTurnIdleProcessRetentionDurationMinutes: async () => minutes,
				inspectNativeTurnExecutionBeforeReviewReclamation: async () => {
					minutes = 120;
					return "allow_reclamation";
				},
			});
			expect((await scheduler.runSweepNow()).reclaimedCount).toBe(0);
			expect(harness.records[0]?.reclamationEligibleAt).toBe(NOW + ONE_HOUR_MS);
			expect(harness.reclaimRequests).toHaveLength(0);
			expect(harness.pendingUserDecisionReclaimMarkings).toEqual([]);
			expect(harness.progressUpdates).toEqual([]);
		},
	);

	it("缩短既有5小时期限时仍从原起点计算并回收", async () => {
		const harness = createHarness();
		harness.records = [makeRecord({ reclamationEligibleAt: NOW + 4 * ONE_HOUR_MS })];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const scheduler = createScheduler(harness);
		expect((await scheduler.runSweepNow()).reclaimedCount).toBe(1);
		expect(harness.reclaimRequests[0]?.record.reclamationEligibleAt).toBe(NOW);
		expect(harness.reclaimRequests[0]?.record.retentionAnchorAt).toBe(NOW - ONE_HOUR_MS);
	});

	it("延长已到期的期限后不回收，下一次扫描读取新的设置", async () => {
		const harness = createHarness();
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		let minutes = 120;
		const scheduler = createScheduler(harness, {
			readUserTurnIdleProcessRetentionDurationMinutes: async () => minutes,
		});
		expect((await scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect(harness.records[0]?.reclamationEligibleAt).toBe(NOW + ONE_HOUR_MS);
		minutes = 60;
		expect((await scheduler.runSweepNow()).reclaimedCount).toBe(1);
	});

	it("期限写入失败暂停回收，扫描重试成功后继续", async () => {
		const harness = createHarness();
		harness.records = [makeRecord({ reclamationEligibleAt: NOW + 4 * ONE_HOUR_MS })];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		let fail = true;
		const scheduler = createScheduler(harness, { deadlineWriteFailure: () => fail });
		expect((await scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect(harness.records[0]?.reclamationEligibleAt).toBe(NOW + 4 * ONE_HOUR_MS);
		fail = false;
		expect((await scheduler.runSweepNow()).reclaimedCount).toBe(1);
	});

	it("配置读取失败保留期限和进程，恢复读取后重试", async () => {
		const harness = createHarness();
		harness.records = [makeRecord()];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		let fail = true;
		const scheduler = createScheduler(harness, {
			readUserTurnIdleProcessRetentionDurationMinutes: async () => {
				if (fail) throw new Error("配置读取暂时不可用");
				return 60;
			},
		});
		expect((await scheduler.runSweepNow()).reclaimedCount).toBe(0);
		fail = false;
		expect((await scheduler.runSweepNow()).reclaimedCount).toBe(1);
	});
});

describe("同回合待命起点重锚不触发 sweep 误作废", () => {
	it("sweep 读到旧快照但 summary 同回合已向后重锚时直接跳过且不调用 supersede", async () => {
		const harness = createHarness();
		harness.records = [makeRecord({ retentionAnchorAt: NOW - ONE_HOUR_MS, reclamationEligibleAt: NOW })];
		harness.summaryByTaskId.set(
			"task-a",
			makeDeadlineBearingSummary({
				currentAgentProcessUserTurnIdleRetentionStarted: {
					stoppedAt: NOW - 5 * 60_000,
					signalConfidence: "harness_turn_complete",
					turnSequence: 1,
				},
			}),
		);
		const scheduler = createScheduler(harness);
		const result = await scheduler.runSweepNow();
		expect(result.reclaimedCount).toBe(0);
		expect(result.supersededStaleCount).toBe(0);
		expect(harness.supersededTaskIds).toHaveLength(0);
		expect(harness.records[0]?.reclamationState).toBe("grace_running");
	});

	it("pre-reclaim 补证期间同回合重锚待命起点时直接跳过且不作废新期限", async () => {
		const harness = createHarness();
		harness.records = [makeRecord({ retentionAnchorAt: NOW - ONE_HOUR_MS, reclamationEligibleAt: NOW })];
		harness.summaryByTaskId.set("task-a", makeDeadlineBearingSummary());
		const scheduler = createScheduler(harness, {
			inspectNativeTurnExecutionBeforeReviewReclamation: async () => {
				harness.summaryByTaskId.set(
					"task-a",
					makeDeadlineBearingSummary({
						currentAgentProcessUserTurnIdleRetentionStarted: {
							stoppedAt: NOW - 10_000,
							signalConfidence: "harness_turn_complete",
							turnSequence: 1,
						},
					}),
				);
				return "defer_reclamation";
			},
		});
		const result = await scheduler.runSweepNow();
		expect(result.reclaimedCount).toBe(0);
		expect(result.supersededStaleCount).toBe(0);
		expect(harness.supersededTaskIds).toHaveLength(0);
		expect(harness.records[0]?.reclamationState).toBe("grace_running");
	});

	it("同回合重锚写盘曾短暂失败导致磁盘漂移时，sweep 自愈补写新期限并在新期限到期后正常回收", async () => {
		const harness = createHarness();
		const reanchoredStoppedAt = NOW - ONE_HOUR_MS - 30_000;
		harness.records = [
			makeRecord({
				retentionAnchorAt: NOW - 2 * ONE_HOUR_MS,
				reclamationEligibleAt: NOW - ONE_HOUR_MS,
			}),
		];
		harness.summaryByTaskId.set(
			"task-a",
			makeDeadlineBearingSummary({
				currentAgentProcessUserTurnIdleRetentionStarted: {
					stoppedAt: reanchoredStoppedAt,
					signalConfidence: "harness_turn_complete",
					turnSequence: 1,
				},
			}),
		);
		const recordRetentionDeadline = vi.fn(
			async (
				_workspaceId: string,
				input: { retentionAnchorAt: number; reclamationEligibleAt: number; recordedAt: number },
			) => {
				harness.records[0] = {
					...harness.records[0],
					retentionAnchorAt: input.retentionAnchorAt,
					reclamationEligibleAt: input.reclamationEligibleAt,
					updatedAt: input.recordedAt,
				};
				return harness.records[0];
			},
		);
		const scheduler = createAgentSessionInactivityReclamationScheduler({
			now: () => NOW,
			readUserTurnIdleProcessRetentionDurationMinutes: async () => 60,
			getTaskSessionSummary: (_ws, taskId) => harness.summaryByTaskId.get(taskId) ?? null,
			reclaimAgentSession: async (request) => {
				harness.reclaimRequests.push(request);
				return successOutcome(request);
			},
			readAllDeadlineRecords: async () => ({ [WORKSPACE_ID]: harness.records }),
			refreshUserTurnIdleProcessRetentionDeadline: async (_ws, recordId, minutes, nowMs) => {
				const found = harness.records.find((r) => r.recordId === recordId);
				if (!found) return null;
				found.reclamationEligibleAt = found.retentionAnchorAt + minutes * 60_000;
				found.updatedAt = nowMs;
				return found;
			},
			recordRetentionDeadline: recordRetentionDeadline as never,
			updateReclamationProgress: async (_ws, recordId, patch) => {
				const found = harness.records.find((r) => r.recordId === recordId);
				if (!found) return null;
				found.reclamationState = patch.reclamationState;
				return found;
			},
			supersedeRetentionDeadlines: async (_ws, taskId) => {
				harness.supersededTaskIds.push(taskId);
				return 1;
			},
			markPendingUserDecisionsReclaimed: async () => 0,
			unmarkPendingUserDecisionsReclaimed: async () => 0,
			hasBackgroundAgentExecutionRequiringRetention: async () => false,
		});

		// 第一轮 sweep 检测到旧磁盘快照漂移并自愈补写新期限（不误作废、不立即回收旧快照）。
		const firstSweep = await scheduler.runSweepNow();
		expect(firstSweep.reclaimedCount).toBe(0);
		expect(firstSweep.supersededStaleCount).toBe(0);
		expect(recordRetentionDeadline).toHaveBeenCalledTimes(1);
		expect(harness.records[0]?.retentionAnchorAt).toBe(reanchoredStoppedAt);

		// 第二轮 sweep 读到补写后的到期记录，正常回收。
		const secondSweep = await scheduler.runSweepNow();
		expect(secondSweep.reclaimedCount).toBe(1);
	});
});
