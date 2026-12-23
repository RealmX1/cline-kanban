import { describe, expect, it, vi } from "vitest";
import type { AgentConversationCurrentContextSnapshot } from "../../../src/agent-session-history/agent-conversation-current-context-tokens-reader";
import {
	createDefaultRuntimeIdleContextCompactionConfig,
	type RuntimeIdleContextCompactionConfig,
	type RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import { createDefaultIdleCompactionReadinessJudge } from "../../../src/server/agent-idle-compaction-readiness-judge";
import {
	createAgentSessionIdleCompactionScheduler,
	type IdleContextCompactionCandidateSession,
} from "../../../src/server/agent-session-idle-compaction-scheduler";
import { createAgentSessionInactivityReclamationScheduler } from "../../../src/server/agent-session-inactivity-reclamation-scheduler";
import type { PersistedAgentSessionIdleCompactionRecord } from "../../../src/state/agent-session-idle-compaction-store";
import type { PersistedAgentSessionReclamationDeadlineRecord } from "../../../src/state/agent-session-reclamation-deadline-store";

const MINUTE_MS = 60_000;

function makeCandidate(
	baseAnchor: number,
	overrides: Partial<IdleContextCompactionCandidateSession> = {},
): IdleContextCompactionCandidateSession {
	const summary: RuntimeTaskSessionSummary = {
		taskId: "task-1",
		state: "awaiting_review",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		agentId: "antigravity",
		workspacePath: "/tmp/ws",
		pid: 2222,
		startedAt: baseAnchor - 10 * MINUTE_MS,
		updatedAt: baseAnchor,
		lastOutputAt: baseAnchor,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: baseAnchor,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		runtimeSessionIncarnationId: "inc-1",
		agentResponseGenerationTurnSequence: 3,
		restorationContinuationGuardState: "inactive",
		awaitingDispatchedBackgroundWork: null,
		lastAgentConversationPromptCacheReferenceObservation: {
			observedAtMs: baseAnchor,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
			antigravityNativeResponse: {
				nativeSessionId: "87d4f9c0-1433-4ba9-95f0-335c4b15b7b5",
				stepIndex: 55,
				modelId: "gemini-4-neon-high",
			},
		},
	};
	return {
		workspaceId: "ws-1",
		taskId: "task-1",
		taskTitle: "Fix idle compaction",
		summary,
		cardContext: {
			column: "review",
			isShelved: false,
			isStopped: false,
			isPeerTransferBlocked: false,
			hasActiveMainSessionHandover: false,
			hasQueuedPromptDelivery: false,
			hasBackgroundAgentExecutionRequiringRetention: false,
		},
		reclamationEligibleAtEpochMs: baseAnchor + 60 * MINUTE_MS,
		...overrides,
	};
}

function makeSnapshot(tokens = 310_000): AgentConversationCurrentContextSnapshot {
	return {
		agentId: "antigravity",
		transcriptPath: "/tmp/transcript_full.jsonl",
		currentContextTokens: tokens,
		contextWindowSizeTokens: 1_000_000,
		recentlyCompactedWithoutNewTurn: false,
		planModeStillOpen: false,
		lastAssistantMessageTailExcerpt: "全部修复已完成并验证通过。",
		latestCheckpointStepIndex: null,
		latestCompactionObservedCount: 0,
	};
}

describe("agent-session-idle-compaction-scheduler", () => {
	it("保守档必须同时满足本地检查和辅助分类，不越过仅本地设置", async () => {
		const classify = vi
			.fn()
			.mockResolvedValue({ status: "succeeded", data: { classification: "safe_idle_milestone", reason: "done" } });
		const judge = createDefaultIdleCompactionReadinessJudge({ classifyAssistantReplyExcerpt: classify });
		const input = {
			taskId: "strict",
			taskTitle: null,
			contextSnapshot: makeSnapshot(380_000),
			requiresStrictReadiness: true,
			guardMode: "deterministic_and_lightweight_classifier" as const,
		};
		expect(await judge.judge({ ...input, guardMode: "deterministic_only" })).toMatchObject({ decision: "skip" });
		expect(
			await judge.judge({
				...input,
				contextSnapshot: { ...makeSnapshot(380_000), lastAssistantMessageTailExcerpt: "请确认是否继续？" },
			}),
		).toMatchObject({ reason: "awaiting_user_reply" });
		expect(classify).not.toHaveBeenCalled();
		expect(await judge.judge(input)).toMatchObject({ decision: "allow" });
		expect(classify).toHaveBeenCalledOnce();
	});

	it("supports dry_run -> enabled upgrade and preserves per-turn idempotency once compacted", async () => {
		const baseAnchor = 1_700_000_000_000;
		const nowMs = baseAnchor + 55 * MINUTE_MS;
		const records = new Map<string, PersistedAgentSessionIdleCompactionRecord>();
		let mode: RuntimeIdleContextCompactionConfig["mode"] = "dry_run";
		const candidate = makeCandidate(baseAnchor);
		const executeSilentCompaction = vi.fn(async () => ({
			status: "completed" as const,
			contextTokensAfter: 45_000,
			detail: "Compacted",
		}));

		const scheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [candidate],
			getLiveCandidateSynchronously: () => candidate,
			executeSilentCompaction,
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode,
			}),
			readCurrentContextSnapshot: async () => makeSnapshot(380_000),
			readinessJudge: { judge: async () => ({ decision: "allow", detail: "Safe milestone" }) },
			findCompactionRecordById: async (_ws, id) => records.get(id) ?? null,
			upsertCompactionRecord: async (_ws, input) => {
				const rec: PersistedAgentSessionIdleCompactionRecord = {
					...input,
					createdAt: records.get(input.recordId)?.createdAt ?? input.nowEpochMs,
					updatedAt: input.nowEpochMs,
					schemaVersion: 1,
				};
				records.set(input.recordId, rec);
				return rec;
			},
			settleStaleInFlightRecords: async () => 0,
			now: () => nowMs,
		});

		const dryRunResult = await scheduler.runSweepNow();
		expect(dryRunResult.dryRunWouldCompactCount).toBe(1);
		expect(executeSilentCompaction).not.toHaveBeenCalled();

		// Switching from dry_run to enabled allows compaction of the same turn
		mode = "enabled";
		const enabledResult = await scheduler.runSweepNow();
		expect(enabledResult.compactedCount).toBe(1);
		expect(executeSilentCompaction).toHaveBeenCalledTimes(1);

		// Subsequent sweep on the same turn is idempotent and does NOT compact again
		const secondEnabledResult = await scheduler.runSweepNow();
		expect(secondEnabledResult.skippedAlreadyRecordedCount).toBe(1);
		expect(executeSilentCompaction).toHaveBeenCalledTimes(1);
	});

	it("实际压缩前重读最新用量，旧判断不能跨越人工压缩或用量变化", async () => {
		const anchor = 1700000000000;
		const candidate = makeCandidate(anchor);
		const executeSilentCompaction = vi.fn();
		const read = vi.fn().mockResolvedValueOnce(makeSnapshot(350000)).mockResolvedValueOnce(makeSnapshot(90000));
		const judge = vi.fn().mockResolvedValue({ decision: "allow", detail: "ok" });
		const scheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [candidate],
			getLiveCandidateSynchronously: () => candidate,
			executeSilentCompaction,
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode: "enabled",
			}),
			readCurrentContextSnapshot: read,
			readinessJudge: { judge },
			findCompactionRecordById: async () => null,
			settleStaleInFlightRecords: async () => 0,
			upsertCompactionRecord: vi.fn(),
			now: () => anchor + 55 * MINUTE_MS,
		});
		await scheduler.runSweepNow();
		expect(judge).toHaveBeenCalledWith(expect.objectContaining({ requiresStrictReadiness: true }));
		expect(read).toHaveBeenCalledTimes(2);
		expect(executeSilentCompaction).not.toHaveBeenCalled();
	});
	it("aborts compaction on synchronous TOCTOU state change before execution", async () => {
		const baseAnchor = 1_700_000_000_000;
		const nowMs = baseAnchor + 55 * MINUTE_MS;
		const candidate = makeCandidate(baseAnchor);
		const liveCandidate = makeCandidate(baseAnchor, {
			summary: { ...candidate.summary, turnOwner: "agent", state: "running", userTurnKind: null },
		});
		const executeSilentCompaction = vi.fn();

		const scheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [candidate],
			getLiveCandidateSynchronously: () => liveCandidate,
			executeSilentCompaction,
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode: "enabled",
			}),
			readCurrentContextSnapshot: async () => makeSnapshot(380_000),
			readinessJudge: { judge: async () => ({ decision: "allow", detail: "ok" }) },
			findCompactionRecordById: async () => null,
			upsertCompactionRecord: async (_ws, input) => ({
				...input,
				createdAt: input.nowEpochMs,
				updatedAt: input.nowEpochMs,
				schemaVersion: 1,
			}),
			settleStaleInFlightRecords: async () => 0,
			now: () => nowMs,
		});

		const result = await scheduler.runSweepNow();
		expect(result.compactedCount).toBe(0);
		expect(executeSilentCompaction).not.toHaveBeenCalled();
	});

	it("defers inactivity reclamation while idle compaction is in flight and allows reclamation once finished", async () => {
		const baseAnchor = 1_700_000_000_000;
		const nowMs = baseAnchor + 61 * MINUTE_MS;
		const candidate = makeCandidate(baseAnchor);
		let releaseCompaction!: () => void;
		const compactionHold = new Promise<void>((resolve) => {
			releaseCompaction = resolve;
		});

		const idleCompactionScheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [candidate],
			getLiveCandidateSynchronously: () => candidate,
			executeSilentCompaction: async () => {
				await compactionHold;
				return { status: "completed", contextTokensAfter: 50_000, detail: "done" };
			},
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode: "enabled",
			}),
			readCurrentContextSnapshot: async () => makeSnapshot(380_000),
			readinessJudge: { judge: async () => ({ decision: "allow", detail: "ok" }) },
			findCompactionRecordById: async () => null,
			upsertCompactionRecord: async (_ws, input) => ({
				...input,
				createdAt: input.nowEpochMs,
				updatedAt: input.nowEpochMs,
				schemaVersion: 1,
			}),
			settleStaleInFlightRecords: async () => 0,
			now: () => nowMs,
		});

		const reclaimAgentSession = vi.fn(async () => ({
			runtimeSessionIncarnationId: "inc-1",
			sessionTransport: "pty_terminal" as const,
			reclamationTrigger: "response_generation_grace_period_expired" as const,
			attemptedAt: nowMs,
			completedAt: nowMs + 10,
			rootProcessExitConfirmed: true,
			descendantProcessesExitConfirmed: true,
			survivingDescendantPids: [],
			usedForcefulEscalation: false,
			releasedResources: ["pty" as const],
			failureReason: null,
			nextRetryAt: null,
		}));

		const deadlineRecord: PersistedAgentSessionReclamationDeadlineRecord = {
			recordId: "task-1:inc-1:3",
			taskId: "task-1",
			agentId: "antigravity",
			sessionTransport: "pty_terminal",
			runtimeSessionIncarnationId: "inc-1",
			agentResponseGenerationTurnSequence: 3,
			retentionAnchorKind: "agent_response_generation_stopped",
			retentionAnchorAt: baseAnchor,
			responseGenerationStopSignalConfidence: "harness_turn_complete",
			reclamationEligibleAt: baseAnchor + 60 * MINUTE_MS,
			reclamationState: "grace_running",
			reclamationAttemptCount: 0,
			nextReclaimRetryAt: null,
			lastReclaimFailureReason: null,
			createdAt: baseAnchor,
			updatedAt: baseAnchor,
			schemaVersion: 1,
		};

		const reclamationScheduler = createAgentSessionInactivityReclamationScheduler({
			getTaskSessionSummary: () => candidate.summary,
			isIdleContextCompactionInFlight: (ws, taskId) =>
				idleCompactionScheduler.isIdleContextCompactionInFlight(ws, taskId),
			reclaimAgentSession,
			hasBackgroundAgentExecutionRequiringRetention: async () => false,
			readAllDeadlineRecords: async () => ({ "ws-1": [deadlineRecord] }),
			readUserTurnIdleProcessRetentionDurationMinutes: async () => 60,
			updateReclamationProgress: async () => deadlineRecord,
			supersedeRetentionDeadlines: async () => 0,
			markPendingUserDecisionsReclaimed: async () => 0,
			now: () => nowMs,
		});

		const compactionSweepPromise = idleCompactionScheduler.runSweepNow();
		// Wait a tick so compaction enters in_flight
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(idleCompactionScheduler.isIdleContextCompactionInFlight("ws-1", "task-1")).toBe(true);

		// Reclamation sweep while compaction is in-flight MUST defer!
		await reclamationScheduler.runSweepNow();
		expect(reclaimAgentSession).not.toHaveBeenCalled();

		// Release compaction -> in_flight clears -> next reclamation sweep reclaims normally!
		releaseCompaction();
		await compactionSweepPromise;
		expect(idleCompactionScheduler.isIdleContextCompactionInFlight("ws-1", "task-1")).toBe(false);

		await reclamationScheduler.runSweepNow();
		expect(reclaimAgentSession).toHaveBeenCalledTimes(1);
	});

	it("stops subsequent candidates when mode flips to off mid-sweep, runs preflight on dry_run, re-evaluates after threshold drop, and aborts signal on hard timeout", async () => {
		const baseAnchor = 1_700_000_000_000;
		const nowMs = baseAnchor + 55 * MINUTE_MS;
		const c1 = makeCandidate(baseAnchor, { taskId: "task-1" });
		const c2 = makeCandidate(baseAnchor, {
			taskId: "task-2",
			summary: { ...makeCandidate(baseAnchor).summary, taskId: "task-2" },
		});
		let mode: RuntimeIdleContextCompactionConfig["mode"] = "enabled";
		const executedTaskIds: string[] = [];

		const modeFlipScheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [c1, c2],
			getLiveCandidateSynchronously: (_ws, id) => (id === "task-1" ? c1 : c2),
			executeSilentCompaction: async (req) => {
				executedTaskIds.push(req.taskId);
				mode = "off";
				return { status: "completed", contextTokensAfter: 40_000, detail: "ok" };
			},
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode,
			}),
			readCurrentContextSnapshot: async () => makeSnapshot(380_000),
			readinessJudge: { judge: async () => ({ decision: "allow", detail: "ok" }) },
			findCompactionRecordById: async () => null,
			upsertCompactionRecord: async (_ws, input) => ({
				...input,
				createdAt: input.nowEpochMs,
				updatedAt: input.nowEpochMs,
				schemaVersion: 1,
			}),
			settleStaleInFlightRecords: async () => 0,
			now: () => nowMs,
		});
		await modeFlipScheduler.runSweepNow();
		expect(executedTaskIds).toEqual(["task-1"]);

		// dry_run respects preflightExecutionBeforeAction (composer occupied -> skipped, NOT dry_run_would_compact)
		const dryRunPreflightScheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [c1],
			getLiveCandidateSynchronously: () => c1,
			preflightExecutionBeforeAction: async () => ({
				eligible: false,
				reason: "composer_occupied",
				detail: "Draft in composer",
			}),
			executeSilentCompaction: vi.fn(),
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode: "dry_run",
			}),
			readCurrentContextSnapshot: async () => makeSnapshot(380_000),
			readinessJudge: { judge: async () => ({ decision: "allow", detail: "ok" }) },
			findCompactionRecordById: async () => null,
			upsertCompactionRecord: async (_ws, input) => ({
				...input,
				createdAt: input.nowEpochMs,
				updatedAt: input.nowEpochMs,
				schemaVersion: 1,
			}),
			settleStaleInFlightRecords: async () => 0,
			now: () => nowMs,
		});
		const dryRes = await dryRunPreflightScheduler.runSweepNow();
		expect(dryRes.dryRunWouldCompactCount).toBe(0);
		expect(dryRes.skippedExecutionCount).toBe(1);

		// Lowering minContextTokens below previous below_min_context_tokens record allows re-evaluation
		const records = new Map<string, PersistedAgentSessionIdleCompactionRecord>();
		let minTokens = 250_000;
		const execAfterDrop = vi.fn(async () => ({
			status: "completed" as const,
			contextTokensAfter: 30_000,
			detail: "ok",
		}));
		const thresholdDropScheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [c1],
			getLiveCandidateSynchronously: () => c1,
			executeSilentCompaction: execAfterDrop,
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode: "enabled",
				defaultMinContextTokens: minTokens,
				conservativeMinContextTokens: 150_000,
			}),
			readCurrentContextSnapshot: async () => makeSnapshot(200_000),
			readinessJudge: { judge: async () => ({ decision: "allow", detail: "ok" }) },
			findCompactionRecordById: async (_ws, id) => records.get(id) ?? null,
			upsertCompactionRecord: async (_ws, input) => {
				const rec: PersistedAgentSessionIdleCompactionRecord = {
					...input,
					createdAt: records.get(input.recordId)?.createdAt ?? input.nowEpochMs,
					updatedAt: input.nowEpochMs,
					schemaVersion: 1,
				};
				records.set(input.recordId, rec);
				return rec;
			},
			settleStaleInFlightRecords: async () => 0,
			now: () => nowMs,
		});
		await thresholdDropScheduler.runSweepNow();
		expect(execAfterDrop).not.toHaveBeenCalled();
		minTokens = 150_000;
		await thresholdDropScheduler.runSweepNow();
		expect(execAfterDrop).toHaveBeenCalledTimes(1);

		// Hard timeout aborts the AbortSignal passed to executeSilentCompaction
		let capturedSignal: AbortSignal | null = null;
		const timeoutScheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [c1],
			getLiveCandidateSynchronously: () => c1,
			executeSilentCompaction: async (req) => {
				capturedSignal = req.signal;
				await new Promise(() => {});
				return { status: "completed", contextTokensAfter: null, detail: "never" };
			},
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode: "enabled",
			}),
			readCurrentContextSnapshot: async () => makeSnapshot(380_000),
			readinessJudge: { judge: async () => ({ decision: "allow", detail: "ok" }) },
			findCompactionRecordById: async () => null,
			upsertCompactionRecord: async (_ws, input) => ({
				...input,
				createdAt: input.nowEpochMs,
				updatedAt: input.nowEpochMs,
				schemaVersion: 1,
			}),
			settleStaleInFlightRecords: async () => 0,
			hardTimeoutMs: 30,
			now: () => nowMs,
		});
		const timeoutRes = await timeoutScheduler.runSweepNow();
		expect(timeoutRes.failedCount).toBe(1);
		expect((capturedSignal as AbortSignal | null)?.aborted).toBe(true);
	});

	it("aborts reclamation during final sync check if idle compaction begins mid-reclamation", async () => {
		const baseAnchor = 1_700_000_000_000;
		const nowMs = baseAnchor + 61 * MINUTE_MS;
		const candidate = makeCandidate(baseAnchor);
		let compactionInFlight = false;
		const reclaimAgentSession = vi.fn();
		const deadlineRecord: PersistedAgentSessionReclamationDeadlineRecord = {
			recordId: "task-1:inc-1:3",
			taskId: "task-1",
			agentId: "antigravity",
			sessionTransport: "pty_terminal",
			runtimeSessionIncarnationId: "inc-1",
			agentResponseGenerationTurnSequence: 3,
			retentionAnchorKind: "agent_response_generation_stopped",
			retentionAnchorAt: baseAnchor,
			responseGenerationStopSignalConfidence: "harness_turn_complete",
			reclamationEligibleAt: baseAnchor + 60 * MINUTE_MS,
			reclamationState: "grace_running",
			reclamationAttemptCount: 0,
			nextReclaimRetryAt: null,
			lastReclaimFailureReason: null,
			createdAt: baseAnchor,
			updatedAt: baseAnchor,
			schemaVersion: 1,
		};
		const reclamationScheduler = createAgentSessionInactivityReclamationScheduler({
			getTaskSessionSummary: () => candidate.summary,
			isIdleContextCompactionInFlight: () => compactionInFlight,
			reclaimAgentSession,
			hasBackgroundAgentExecutionRequiringRetention: async () => false,
			readAllDeadlineRecords: async () => ({ "ws-1": [deadlineRecord] }),
			readUserTurnIdleProcessRetentionDurationMinutes: async () => 60,
			updateReclamationProgress: async (_ws, _id, progress) => {
				if (progress.reclamationState === "reclaiming") {
					// Idle compaction starts right while reclamation is writing reclaiming state
					compactionInFlight = true;
				}
				return deadlineRecord;
			},
			supersedeRetentionDeadlines: async () => 0,
			markPendingUserDecisionsReclaimed: async () => 0,
			now: () => nowMs,
		});
		await reclamationScheduler.runSweepNow();
		expect(reclaimAgentSession).not.toHaveBeenCalled();
	});

	it("aborts compaction if turn sequence advances while persisting in_flight or guard mode tightens mid-classification", async () => {
		const baseAnchor = 1_700_000_000_000;
		const nowMs = baseAnchor + 55 * MINUTE_MS;
		let liveCandidate = makeCandidate(baseAnchor);
		const execSpy = vi.fn();

		const turnSwitchScheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [liveCandidate],
			getLiveCandidateSynchronously: () => liveCandidate,
			executeSilentCompaction: execSpy,
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode: "enabled",
			}),
			readCurrentContextSnapshot: async () => makeSnapshot(380_000),
			readinessJudge: { judge: async () => ({ decision: "allow", detail: "ok" }) },
			findCompactionRecordById: async () => null,
			upsertCompactionRecord: async (_ws, input) => {
				if (input.status === "in_flight") {
					// Turn 3 advances to Turn 4 right while writing in_flight!
					liveCandidate = makeCandidate(baseAnchor, {
						summary: { ...liveCandidate.summary, agentResponseGenerationTurnSequence: 4 },
					});
				}
				return {
					...input,
					createdAt: input.nowEpochMs,
					updatedAt: input.nowEpochMs,
					schemaVersion: 1,
				};
			},
			settleStaleInFlightRecords: async () => 0,
			now: () => nowMs,
		});
		await turnSwitchScheduler.runSweepNow();
		expect(execSpy).not.toHaveBeenCalled();

		// Guard mode tightened from deterministic_only to deterministic_and_lightweight_classifier mid-judge
		let guardMode: RuntimeIdleContextCompactionConfig["awaitingUserReplyGuardMode"] = "deterministic_only";
		const execGuardSpy = vi.fn();
		const freshCand = makeCandidate(baseAnchor);
		const guardSwitchScheduler = createAgentSessionIdleCompactionScheduler({
			listCandidateSessions: () => [freshCand],
			getLiveCandidateSynchronously: () => freshCand,
			executeSilentCompaction: execGuardSpy,
			readIdleCompactionConfig: async () => ({
				...createDefaultRuntimeIdleContextCompactionConfig(),
				mode: "enabled",
				awaitingUserReplyGuardMode: guardMode,
			}),
			readCurrentContextSnapshot: async () => makeSnapshot(380_000),
			readinessJudge: {
				judge: async () => {
					guardMode = "deterministic_and_lightweight_classifier";
					return { decision: "allow", detail: "ok under old deterministic_only" };
				},
			},
			findCompactionRecordById: async () => null,
			upsertCompactionRecord: async (_ws, input) => ({
				...input,
				createdAt: input.nowEpochMs,
				updatedAt: input.nowEpochMs,
				schemaVersion: 1,
			}),
			settleStaleInFlightRecords: async () => 0,
			now: () => nowMs,
		});
		await guardSwitchScheduler.runSweepNow();
		expect(execGuardSpy).not.toHaveBeenCalled();
	});
});
