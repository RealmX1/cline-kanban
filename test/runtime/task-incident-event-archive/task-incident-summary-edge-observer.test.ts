// 告警 / 失败边沿观察器：只记边沿、水合只建基线、未播种的新会话对照空基线、同代同值只记一次、按任务限速
// 且在窗口结束时结算、侧会话归到宿主卡片。
import { describe, expect, it, vi } from "vitest";

import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import type { TaskIncidentEventDraft } from "../../../src/task-incident-event-archive/task-incident-event-recording";
import {
	buildTaskIncidentSummaryFingerprint,
	createTaskIncidentSummaryEdgeObserver,
	deriveTaskIncidentSummaryEdges,
} from "../../../src/task-incident-event-archive/task-incident-summary-edge-observer";

const NOW = 1_700_000_000_000;

function makeSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-a",
		state: "running",
		agentId: "claude",
		workspacePath: "/repo",
		pid: 4242,
		startedAt: NOW - 10_000,
		updatedAt: NOW,
		lastOutputAt: NOW,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		runtimeSessionIncarnationId: "incarnation-1",
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		...overrides,
	};
}

function edges(previous: RuntimeTaskSessionSummary | null, next: RuntimeTaskSessionSummary) {
	return deriveTaskIncidentSummaryEdges(previous ? buildTaskIncidentSummaryFingerprint(previous) : null, next, {
		workspaceId: "workspace-a",
		nowMs: NOW,
	}).drafts;
}

describe("deriveTaskIncidentSummaryEdges", () => {
	it("没有播种过的会话（本进程新起）对照空基线：首条广播就带着的失败照样记下", () => {
		const failedOnFirstBroadcast = makeSummary({
			reviewReason: "error",
			liveness: "failed",
			turnOwner: "user",
			warningMessage: "spawn 失败",
		});
		expect(edges(null, failedOnFirstBroadcast).map((draft) => draft.kind)).toEqual([
			"session_warning_raised",
			"session_review_reason_entered",
			"session_liveness_failed",
		]);
		expect(edges(null, makeSummary())).toEqual([]);
	});

	it("每条草稿带同代去重键：同一代的同一值键相同，换代后键不同；代未知时不带键", () => {
		const [first] = edges(makeSummary(), makeSummary({ warningMessage: "A" }));
		const [again] = edges(makeSummary({ warningMessage: "B" }), makeSummary({ warningMessage: "A" }));
		expect(first?.deduplicationKey).toBeDefined();
		expect(again?.deduplicationKey).toBe(first?.deduplicationKey);
		const [nextGeneration] = edges(
			makeSummary({ runtimeSessionIncarnationId: "incarnation-2" }),
			makeSummary({ runtimeSessionIncarnationId: "incarnation-2", warningMessage: "A" }),
		);
		expect(nextGeneration?.deduplicationKey).not.toBe(first?.deduplicationKey);
		const [unknownGeneration] = edges(
			makeSummary({ runtimeSessionIncarnationId: null, startedAt: null }),
			makeSummary({ runtimeSessionIncarnationId: null, startedAt: null, warningMessage: "A" }),
		);
		expect(unknownGeneration?.deduplicationKey).toBeUndefined();
	});

	it("warningMessage 出现、换成另一个原因、清除各记一条；同值重复写入不记", () => {
		const base = makeSummary();
		const raised = makeSummary({ warningMessage: "续跑被拒绝：对话被后台会话占用" });
		const changed = makeSummary({ warningMessage: "自动重启熔断" });
		expect(edges(base, raised)).toEqual([
			expect.objectContaining({
				kind: "session_warning_raised",
				severity: "warning",
				message: raised.warningMessage,
			}),
		]);
		expect(edges(raised, raised)).toEqual([]);
		expect(edges(raised, changed)).toEqual([
			expect.objectContaining({
				kind: "session_warning_changed",
				message: "自动重启熔断",
				details: { previousWarningMessagePreview: raised.warningMessage },
			}),
		]);
		expect(edges(changed, base)).toEqual([
			expect.objectContaining({ kind: "session_warning_cleared", severity: "info" }),
		]);
	});

	it("reviewReason 只记异常与人工介入；hook 等常规回合不记；新一代同值再记一次", () => {
		const running = makeSummary();
		expect(edges(running, makeSummary({ reviewReason: "hook" }))).toEqual([]);
		expect(edges(running, makeSummary({ reviewReason: "error" }))).toEqual([
			expect.objectContaining({ kind: "session_review_reason_entered", code: "error", severity: "error" }),
		]);
		const idle = makeSummary({ reviewReason: "idle_stall" });
		expect(edges(idle, idle)).toEqual([]);
		expect(edges(idle, { ...idle, runtimeSessionIncarnationId: "incarnation-2" })).toEqual([
			expect.objectContaining({ code: "idle_stall" }),
		]);
		// 退出码 0 的 exit 是正常收场，只记 info。
		expect(edges(running, makeSummary({ reviewReason: "exit", exitCode: 0 }))).toEqual([
			expect.objectContaining({ code: "exit", severity: "info" }),
		]);
	});

	it("非零退出每一代只记一次，并与 reviewReason 边沿分开", () => {
		const exited = makeSummary({ reviewReason: "exit", exitCode: 137, liveness: "exited", turnOwner: "user" });
		const drafts = edges(makeSummary(), exited);
		expect(drafts.map((draft) => draft.kind)).toEqual([
			"session_review_reason_entered",
			"session_process_exited_nonzero",
		]);
		expect(drafts[1]).toMatchObject({ severity: "error", code: "137" });
		expect(edges(exited, exited)).toEqual([]);
	});

	it("连接重试只记一段重试期的开始与结束", () => {
		const retrying = makeSummary({
			connectionRetry: {
				status: "retrying",
				retryCount: 1,
				firstErrorAt: NOW - 5_000,
				lastAttemptAt: null,
				nextAttemptAt: null,
			},
		});
		const retryingMore = makeSummary({
			connectionRetry: {
				status: "retrying",
				retryCount: 4,
				firstErrorAt: NOW - 5_000,
				lastAttemptAt: null,
				nextAttemptAt: null,
			},
		});
		expect(edges(makeSummary(), retrying)).toEqual([
			expect.objectContaining({ kind: "session_connection_retry_started" }),
		]);
		expect(edges(retrying, retryingMore)).toEqual([]);
		expect(edges(retryingMore, makeSummary())).toEqual([
			expect.objectContaining({
				kind: "session_connection_retry_ended",
				details: { retryCount: 4, durationMs: 5_000 },
			}),
		]);
	});

	it("侧会话的事件归到宿主卡片，会话本身记在 conversationSessionId；shell 终端（agentId=null）不记", () => {
		const side = makeSummary({
			taskId: "side-session-1",
			taskConversationSessionMetadata: {
				workspaceTaskId: "host-task",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: "host-task",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		expect(edges(side, { ...side, warningMessage: "侧会话告警" })).toEqual([
			expect.objectContaining({ taskId: "host-task", conversationSessionId: "side-session-1" }),
		]);
		const shell = makeSummary({ agentId: null });
		expect(edges(shell, { ...shell, exitCode: 1 })).toEqual([]);
	});
});

describe("createTaskIncidentSummaryEdgeObserver", () => {
	it("水合播种的基线之后，只有真正的变化才落档", () => {
		const record = vi.fn<(drafts: TaskIncidentEventDraft[]) => void>();
		const observer = createTaskIncidentSummaryEdgeObserver({ record, nowMs: () => NOW });
		const hydrated = makeSummary({ warningMessage: "上次运行留下的告警" });
		observer.seedBaseline("workspace-a", hydrated);
		observer.observeTaskSessionSummary("workspace-a", hydrated);
		expect(record).not.toHaveBeenCalled();
		observer.observeTaskSessionSummary("workspace-a", makeSummary({ warningMessage: "新告警" }));
		expect(record).toHaveBeenCalledTimes(1);
	});

	it("同一代里同一告警值只记一次：A → B → A 不再记第二次 A；换代后再记", () => {
		const recorded: TaskIncidentEventDraft[] = [];
		const observer = createTaskIncidentSummaryEdgeObserver({
			record: (drafts) => recorded.push(...drafts),
			nowMs: () => NOW,
		});
		observer.seedBaseline("workspace-a", makeSummary());
		for (const warningMessage of ["A", "B", "A"]) {
			observer.observeTaskSessionSummary("workspace-a", makeSummary({ warningMessage }));
		}
		expect(recorded.map((draft) => draft.message)).toEqual(["A", "B"]);
		// 换代（重启出新进程）后告警先清除、再出现同一个值：属于新的一代，照记。
		observer.observeTaskSessionSummary("workspace-a", makeSummary({ runtimeSessionIncarnationId: "incarnation-2" }));
		observer.observeTaskSessionSummary(
			"workspace-a",
			makeSummary({ runtimeSessionIncarnationId: "incarnation-2", warningMessage: "A" }),
		);
		expect(recorded.map((draft) => [draft.kind, draft.message])).toEqual([
			["session_warning_raised", "A"],
			["session_warning_changed", "B"],
			["session_warning_cleared", "会话告警已清除"],
			["session_warning_raised", "A"],
		]);
	});

	it("超出限流后安静下来：窗口结束时由定时器结算 suppressed，不必等下一条告警", () => {
		let now = NOW;
		const recorded: TaskIncidentEventDraft[] = [];
		const timers: Array<{ callback: () => void; delayMs: number }> = [];
		const observer = createTaskIncidentSummaryEdgeObserver({
			record: (drafts) => recorded.push(...drafts),
			nowMs: () => now,
			scheduleTimer: (callback, delayMs) => {
				timers.push({ callback, delayMs });
				return { cancel: () => undefined };
			},
		});
		observer.seedBaseline("workspace-a", makeSummary());
		for (let index = 0; index < 35; index += 1) {
			now += 100;
			observer.observeTaskSessionSummary("workspace-a", makeSummary({ warningMessage: `告警 ${index}` }));
		}
		expect(recorded).toHaveLength(30);
		expect(timers).toHaveLength(1);
		expect(timers[0]?.delayMs).toBeLessThanOrEqual(60_000);
		now += 60_000;
		timers[0]?.callback();
		expect(recorded.at(-1)).toMatchObject({
			kind: "incident_events_suppressed_by_rate_limit",
			details: { suppressedCount: 5, lastSuppressedKind: "session_warning_changed" },
		});
	});

	it("每个任务每分钟最多 30 条，超出的合并成一条 suppressed，下一分钟补记", () => {
		let now = NOW;
		const recorded: TaskIncidentEventDraft[] = [];
		const observer = createTaskIncidentSummaryEdgeObserver({
			record: (drafts) => recorded.push(...drafts),
			nowMs: () => now,
			scheduleTimer: () => ({ cancel: () => undefined }),
		});
		observer.seedBaseline("workspace-a", makeSummary());
		for (let index = 0; index < 40; index += 1) {
			observer.observeTaskSessionSummary("workspace-a", makeSummary({ warningMessage: `告警 ${index}` }));
		}
		expect(recorded).toHaveLength(30);
		now += 61_000;
		observer.observeTaskSessionSummary("workspace-a", makeSummary({ warningMessage: "下一分钟" }));
		expect(recorded.at(-2)).toMatchObject({
			kind: "incident_events_suppressed_by_rate_limit",
			details: { suppressedCount: 10 },
		});
		expect(recorded.at(-1)).toMatchObject({ message: "下一分钟" });
	});
});
