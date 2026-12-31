import { describe, expect, it } from "vitest";
import { buildAllProjectsTaskGroupQueryResult } from "../../../src/core/all-projects-task-group-query";
import {
	type RuntimeTaskSessionSummary,
	runtimeCrossProjectTaskSwitcherEntrySchema,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core/api-contract";
import {
	projectTaskSessionSummaryForBrowser,
	stripRuntimeOnlyTaskSessionSummaryFieldsDeeply,
} from "../../../src/core/browser-task-session-summary-projection";
import {
	isCrossProjectTaskSwitcherEntryHeldOutsidePromptCacheWarmAwaitingUser,
	isCrossProjectTaskSwitcherEntryInterruptedMidWork,
	isCrossProjectTaskSwitcherEntryReclamationFailed,
} from "../../../src/core/cross-project-recently-active-task-switcher-section-assignment";
import { collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries } from "../../../src/core/cross-project-task-switcher-entry-projection";
import { extractTaskSessionFactsForCrossProjectTaskViews } from "../../../src/core/in-progress-task-detail-projection";
import { resolveTaskSessionExecutionDisposition } from "../../../src/core/session-activity";
import { CODEX_CHAT_LOGIN_WARNING, resolveTaskInterruption } from "../../../src/core/task-interruption";

const old = Date.parse("2026-11-05T03:00:00Z");
const now = Date.parse("2026-12-26T12:00:00Z");
const outcome = {
	runtimeSessionIncarnationId: "p1",
	sessionTransport: "pty_terminal" as const,
	reclamationTrigger: "response_generation_grace_period_expired" as const,
	attemptedAt: old + 3600000,
	completedAt: old + 3600200,
	rootProcessExitConfirmed: true,
	descendantProcessesExitConfirmed: true,
	survivingDescendantPids: [],
	usedForcefulEscalation: true,
	releasedResources: ["pty"],
	failureReason: null,
	nextRetryAt: null,
};

function legacy(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return runtimeTaskSessionSummarySchema.parse({
		taskId: "t",
		agentId: "codex",
		workspacePath: null,
		pid: null,
		startedAt: old - 100,
		updatedAt: now,
		lastOutputAt: old,
		sessionTransport: "pty_terminal",
		runtimeSessionIncarnationId: "p1",
		agentResponseGenerationTurnSequence: 2,
		turnOwner: "user",
		liveness: "exited",
		userTurnKind: "error",
		reviewReason: "error",
		exitCode: 143,
		agentSessionRuntimeReclamationOutcome: outcome,
		lastAgentConversationUserHandoffObservation: {
			observedAtMs: old,
			turnSequence: 2,
			signalConfidence: "harness_turn_complete",
		},
		currentAgentProcessUserTurnIdleRetentionStarted: {
			stoppedAt: old,
			turnSequence: 2,
			signalConfidence: "harness_turn_complete",
		},
		...overrides,
	});
}

describe("空闲回收与中断的展示边界", () => {
	it("Codex 对话仅透传固定登录提示，未知中断不归为终端启动失败", () => {
		const stored = legacy({
			sessionTransport: "codex_app_server_subprocess",
			liveness: "failed",
			exitCode: null,
			warningMessage: CODEX_CHAT_LOGIN_WARNING,
			lastAgentConversationUserHandoffObservation: null,
			currentAgentProcessUserTurnIdleRetentionStarted: null,
		});
		expect(resolveTaskInterruption(stored)?.kind).toBe("unknown");
		expect(extractTaskSessionFactsForCrossProjectTaskViews(stored).agentSessionHasNoEstablishedAcpConnection).toBe(
			true,
		);
		expect(projectTaskSessionSummaryForBrowser(stored).warningMessage).toBe(CODEX_CHAT_LOGIN_WARNING);
		expect(stripRuntimeOnlyTaskSessionSummaryFieldsDeeply({ stored }).stored.warningMessage).toBe(
			CODEX_CHAT_LOGIN_WARNING,
		);
		const unsafe = { ...stored, warningMessage: `${CODEX_CHAT_LOGIN_WARNING}\nCookie: sid=private` };
		expect(projectTaskSessionSummaryForBrowser(unsafe).warningMessage).toBe("Codex 对话 原因未知");
		expect(JSON.stringify(stripRuntimeOnlyTaskSessionSummaryFieldsDeeply({ unsafe }))).not.toContain("private");
	});

	it("历史 ACP 失败的告警槽可能包含请求正文，只广播分类且保留取证原件", () => {
		const warningMessage = "Error: Request failed\nCookie: sid=private\nPrompt: private";
		const stored = legacy({
			sessionTransport: "acp_stdio_subprocess",
			liveness: "failed",
			warningMessage,
			exitCode: null,
		});
		const projected = projectTaskSessionSummaryForBrowser(stored);
		expect(projected.warningMessage).toBe("ACP 原因未知");
		expect(JSON.stringify(projected)).not.toContain("private");
		expect(stored.warningMessage).toBe(warningMessage);
	});
	it.each([143, 129])("旧版 PTY 回收 %i 只纠正展示，退出时间不取重启后的 updatedAt", (exitCode) => {
		const summary = legacy({ exitCode });
		expect(resolveTaskInterruption(summary)).toMatchObject({
			kind: "idle_reclaimed",
			label: "已回收",
			observedAtMs: outcome.completedAt,
		});
		expect(resolveTaskSessionExecutionDisposition(summary)).toBe("interrupted");
		expect(summary.userTurnKind).toBe("error");
	});
	it("交棒记录跨进程保留时，恢复后待命再回收仍属于同轮", () => {
		const summary = legacy({
			startedAt: old + 1000,
			currentAgentProcessUserTurnIdleRetentionStarted: {
				stoppedAt: old + 1000,
				turnSequence: 2,
				signalConfidence: "structured_user_turn",
			},
		});
		expect(resolveTaskInterruption(summary)?.kind).toBe("idle_reclaimed");
	});
	it("缺证、回收失败或代次错位均不当作已回收", () => {
		const check = (patch: Partial<RuntimeTaskSessionSummary>) => resolveTaskInterruption(legacy(patch))?.kind;
		expect(
			check({
				agentSessionRuntimeReclamationOutcome: {
					...outcome,
					failureReason: "未回收",
					survivingDescendantPids: [22],
				},
			}),
		).toBe("reclamation_failed");
		expect(check({ agentSessionRuntimeReclamationOutcome: { ...outcome, completedAt: null } })).toBe(
			"reclamation_unverified",
		);
		expect(check({ currentAgentProcessUserTurnIdleRetentionStarted: null })).toBe("reclamation_unverified");
		expect(check({ lastAgentConversationUserHandoffObservation: null })).toBe("reclamation_unverified");
		expect(check({ warningMessage: "仍有错误" })).toBe("reclamation_unverified");
		expect(check({ agentResponseGenerationTurnSequence: 3 })).toBe("reclamation_unverified");
		expect(check({ runtimeSessionIncarnationId: "p2" })).toBe("process_exit");
		expect(check({ exitCode: 1 })).toBe("process_exit");
		expect(
			check({ agentSessionRuntimeReclamationOutcome: { ...outcome, attemptedAt: now - 1, completedAt: now } }),
		).toBe("process_exit");
		expect(
			check({ agentSessionRuntimeReclamationOutcome: { ...outcome, reclamationTrigger: "park_abandoned" } }),
		).toBe("process_exit");
		expect(check({ userTurnKind: "question", reviewReason: "attention" })).toBeUndefined();
		expect(check({ userTurnKind: "interrupted", liveness: "interrupted", reviewReason: "interrupted" })).toBe(
			"interrupted",
		);
	});
	it("只有当前轮的明确失败覆盖历史证据，过期失败不可串到下一轮", () => {
		const report = {
			runtimeSessionIncarnationId: "p1",
			turnSequence: 2,
			observedAtMs: old,
			failureType: "rate_limit",
		};
		expect(resolveTaskInterruption(legacy({ agentTurnFailureReportedByHarness: report }))).toMatchObject({
			kind: "rate_limit",
			observedAtMs: old,
		});
		expect(
			resolveTaskInterruption(legacy({ agentTurnFailureReportedByHarness: { ...report, turnSequence: 1 } }))?.kind,
		).toBe("idle_reclaimed");
		const evidence = {
			kind: "resume_timeout" as const,
			runtimeSessionIncarnationId: "p1",
			turnSequence: 2,
			observedAtMs: old,
		};
		expect(resolveTaskInterruption(legacy({ interruptionEvidence: evidence }))?.label).toBe("恢复超时");
		expect(
			resolveTaskInterruption(legacy({ interruptionEvidence: { ...evidence, runtimeSessionIncarnationId: "old" } }))
				?.kind,
		).toBe("idle_reclaimed");
	});
	it("新回收失败与旧误报的界线独立。已正常交棒的卡只提示清理异常", () => {
		const result = {
			...outcome,
			attemptedAt: now,
			completedAt: now + 200,
			survivingDescendantPids: [5],
			descendantProcessesExitConfirmed: false,
			reclamationTrigger: "park_abandoned" as const,
		};
		const summary = legacy({
			agentSessionRuntimeReclamationOutcome: result,
			exitCode: 137,
			userTurnKind: "review",
			reviewReason: "completion",
		});
		const interruption = resolveTaskInterruption(summary);
		expect(interruption).toMatchObject({ kind: "reclamation_failed", observedAtMs: now + 200 });
		const entry = {
			interruption,
			columnId: "review" as const,
			turnOwner: "user" as const,
			liveness: "exited" as const,
			userTurnKind: "review" as const,
			isParkedAwaitingDispatchedBackgroundWork: false,
		};
		expect(isCrossProjectTaskSwitcherEntryReclamationFailed(entry)).toBe(true);
		expect(isCrossProjectTaskSwitcherEntryInterruptedMidWork(entry)).toBe(false);
		expect(
			resolveTaskInterruption({
				...summary,
				agentResponseGenerationTurnStarted: { turnSequence: 3, startedAt: now + 300 },
			}),
		).toBeUndefined();
		expect(
			resolveTaskInterruption(
				legacy({
					agentSessionRuntimeReclamationOutcome: { ...result, sessionTransport: "acp_stdio_subprocess" },
					sessionTransport: "acp_stdio_subprocess",
					exitCode: null,
					interruptionEvidence: {
						kind: "system_stopped",
						observedAtMs: now,
						runtimeSessionIncarnationId: "p1",
						turnSequence: 2,
					},
				}),
			)?.kind,
		).toBe("reclamation_failed");
		expect(
			resolveTaskInterruption(
				legacy({
					agentSessionRuntimeReclamationOutcome: result,
					interruptionEvidence: {
						kind: "connection_lost",
						observedAtMs: now,
						runtimeSessionIncarnationId: "p1",
						turnSequence: 2,
					},
				}),
			)?.kind,
		).toBe("connection_lost");
	});
	it("无启动证据的旧 ACP 失败不推断为启动失败", () => {
		expect(
			resolveTaskInterruption(
				legacy({ sessionTransport: "acp_stdio_subprocess", liveness: "failed", exitCode: null }),
			)?.kind,
		).toBe("unknown");
	});
	it("仅识别旧启动熔断提示中的具体错误，摘要不携带原文", () => {
		const message = "Error: account/read failed: workspace routing discovery timed out";
		const summary = legacy({
			exitCode: 1,
			warningMessage: `会话启动后立即异常退出（退出码 1），已停止自动重启以保留上方报错。最后一次退出前的输出：「${message}」。`,
		});
		expect(resolveTaskInterruption(summary)).toMatchObject({ label: "路由超时", observedAtMs: null });
		expect(
			resolveTaskInterruption({
				...summary,
				agentTurnFailureReportedByHarness: {
					failureType: "billing_error",
					turnSequence: 2,
					runtimeSessionIncarnationId: "old",
					observedAtMs: old,
				},
			})?.kind,
		).toBe("routing_timeout");
		expect(JSON.stringify(resolveTaskInterruption(summary))).not.toContain(message);
		expect(resolveTaskInterruption(legacy({ exitCode: 1, warningMessage: message }))?.label).toBe("异常退出 · 1");
	});
	it("整板、Action、Stage 和 CLI 复用主会话分类，置顶仍可查，真实异常保留", () => {
		const cards = ["t", "other"].map((id) => ({
			id,
			title: id,
			prompt: "p",
			createdAt: 1,
			updatedAt: now,
			baseRef: "main",
			startInPlanMode: false,
			pinnedToTaskPinboardAt: old,
		}));
		const entries = collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries({
			board: { columns: [{ id: "review", title: "Review", cards }] },
			sessionSummariesByTaskId: { t: legacy(), other: legacy({ taskId: "other", exitCode: 1 }) },
			directoryEntriesOfSameProject: [],
			nowMs: now,
		}).map((row) => runtimeCrossProjectTaskSwitcherEntrySchema.parse(row));
		expect(entries.map(isCrossProjectTaskSwitcherEntryInterruptedMidWork)).toEqual([false, true]);
		expect(entries.every(isCrossProjectTaskSwitcherEntryHeldOutsidePromptCacheWarmAwaitingUser)).toBe(true);
		const { groups } = buildAllProjectsTaskGroupQueryResult(
			{
				observedAtMs: now,
				recentDays: 7,
				projects: [
					{
						workspaceId: "w",
						projectName: "project",
						projectPath: "/w",
						taskEntriesReadStatus: "complete",
						crossProjectTaskSwitcherEntries: entries,
					},
				],
			},
			{},
		);
		const ids = (name: string) => groups.find((g) => g.group === name)?.tasks.map((t) => t.taskId);
		expect(ids("interrupted")).toEqual(["other"]);
		expect(ids("recent")).toEqual(["t"]);
		expect(ids("pinned")).toHaveLength(2);
		expect(ids("cache_warm_awaiting_user")).toEqual([]);
	});
});
