import { describe, expect, it, vi } from "vitest";
import type { AgentConversationCurrentContextSnapshot } from "../../../src/agent-session-history/agent-conversation-current-context-tokens-reader";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	ANTIGRAVITY_SILENT_IDLE_COMPACTION_COMMAND,
	executeAntigravityPtySilentIdleCompaction,
	type PtyMaintenanceCompactionHost,
} from "../../../src/terminal/pty-idle-compaction-executor";

function makeAntigravitySummary(): RuntimeTaskSessionSummary {
	return {
		taskId: "task-agy",
		state: "awaiting_review",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		agentId: "antigravity",
		workspacePath: "/tmp/ws",
		pid: 3333,
		startedAt: 1_700_000_000_000,
		updatedAt: 1_700_000_100_000,
		lastOutputAt: 1_700_000_100_000,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: 1_700_000_100_000,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		runtimeSessionIncarnationId: "inc-agy-1",
		agentResponseGenerationTurnSequence: 5,
	};
}

function makeSnapshot(
	checkpointStepIndex: number | null,
	compactionCount: number,
): AgentConversationCurrentContextSnapshot {
	return {
		agentId: "antigravity",
		transcriptPath: "/tmp/transcript_full.jsonl",
		currentContextTokens: compactionCount > 0 ? null : 310_000,
		contextWindowSizeTokens: null,
		recentlyCompactedWithoutNewTurn: compactionCount > 0,
		planModeStillOpen: false,
		lastAssistantMessageTailExcerpt: "Done.",
		latestCheckpointStepIndex: checkpointStepIndex,
		latestCompactionObservedCount: compactionCount,
	};
}

describe("pty-idle-compaction-executor", () => {
	it("skips without writing PTY bytes if human composer is occupied", async () => {
		const written: string[] = [];
		const host: PtyMaintenanceCompactionHost = {
			isSessionEligibleAndComposerEmptyForSilentCompaction: async () => ({
				eligible: false,
				reason: "composer_occupied",
				detail: "Draft in composer",
			}),
			setMaintenanceIdleCompactionInFlight: vi.fn(),
			isMaintenanceIdleCompactionStillInFlight: () => true,
			writeRawMaintenanceTerminalBytes: (_id, bytes) => {
				written.push(bytes);
				return true;
			},
			isAntigravityTerminalIdleWithNoBackgroundWork: () => true,
			recordSilentIdleCompactionCompleted: vi.fn(),
		};

		const outcome = await executeAntigravityPtySilentIdleCompaction({
			taskId: "task-agy",
			summary: makeAntigravitySummary(),
			contextSnapshot: makeSnapshot(null, 0),
			timeoutMs: 10_000,
			host,
		});

		expect(outcome).toMatchObject({ status: "skipped", reason: "composer_occupied" });
		expect(written).toEqual([]);
		expect(host.setMaintenanceIdleCompactionInFlight).not.toHaveBeenCalled();
	});

	it("sends bare /compact via bracketed paste + CR, confirms via SYSTEM/CHECKPOINT + idle OSC, and clears in-flight flag", async () => {
		const written: string[] = [];
		let inFlight = false;
		let pollCount = 0;
		const recordCompleted = vi.fn();

		const host: PtyMaintenanceCompactionHost = {
			isSessionEligibleAndComposerEmptyForSilentCompaction: async () => ({ eligible: true }),
			setMaintenanceIdleCompactionInFlight: (_id, flag) => {
				inFlight = flag;
			},
			isMaintenanceIdleCompactionStillInFlight: () => inFlight,
			writeRawMaintenanceTerminalBytes: (_id, bytes) => {
				written.push(bytes);
				return true;
			},
			isAntigravityTerminalIdleWithNoBackgroundWork: () => pollCount >= 2,
			recordSilentIdleCompactionCompleted: recordCompleted,
		};

		const outcome = await executeAntigravityPtySilentIdleCompaction({
			taskId: "task-agy",
			summary: makeAntigravitySummary(),
			contextSnapshot: makeSnapshot(null, 0),
			timeoutMs: 10_000,
			host,
			readCurrentContextSnapshot: async () => {
				pollCount += 1;
				return pollCount >= 2 ? makeSnapshot(99, 1) : makeSnapshot(null, 0);
			},
			pollIntervalMs: 1,
			pasteSettleDelayMs: 1,
			waitMilliseconds: async () => {},
		});

		expect(outcome.status).toBe("completed");
		expect(written).toEqual([`\x1b[200~${ANTIGRAVITY_SILENT_IDLE_COMPACTION_COMMAND}\x1b[201~`, "\r"]);
		expect(inFlight).toBe(false);
		expect(recordCompleted).toHaveBeenCalledTimes(1);
	});

	it("fails without marking completed if terminal never returns to idle after SYSTEM/CHECKPOINT", async () => {
		let inFlight = false;
		let fakeNow = 1_700_000_000_000;
		const recordCompleted = vi.fn();
		const host: PtyMaintenanceCompactionHost = {
			isSessionEligibleAndComposerEmptyForSilentCompaction: async () => ({ eligible: true }),
			setMaintenanceIdleCompactionInFlight: (_id, flag) => {
				inFlight = flag;
			},
			isMaintenanceIdleCompactionStillInFlight: () => inFlight,
			writeRawMaintenanceTerminalBytes: () => true,
			isAntigravityTerminalIdleWithNoBackgroundWork: () => false,
			recordSilentIdleCompactionCompleted: recordCompleted,
		};

		const outcome = await executeAntigravityPtySilentIdleCompaction({
			taskId: "task-agy",
			summary: makeAntigravitySummary(),
			contextSnapshot: makeSnapshot(null, 0),
			timeoutMs: 100,
			host,
			readCurrentContextSnapshot: async () => makeSnapshot(99, 1),
			now: () => fakeNow,
			pollIntervalMs: 50,
			pasteSettleDelayMs: 10,
			waitMilliseconds: async (ms) => {
				fakeNow += ms;
			},
		});

		expect(outcome).toMatchObject({ status: "failed", reason: "antigravity_terminal_did_not_return_idle" });
		expect(recordCompleted).not.toHaveBeenCalled();
		expect(inFlight).toBe(false);
	});

	it("marks composer baseline unknown when human input interrupts between paste and CR", async () => {
		let inFlight = false;
		const markUnknown = vi.fn();
		const written: string[] = [];
		const host: PtyMaintenanceCompactionHost = {
			isSessionEligibleAndComposerEmptyForSilentCompaction: async () => ({ eligible: true }),
			setMaintenanceIdleCompactionInFlight: (_id, flag) => {
				inFlight = flag;
			},
			isMaintenanceIdleCompactionStillInFlight: () => inFlight,
			markComposerUnknownAfterInterruptedMaintenancePaste: markUnknown,
			writeRawMaintenanceTerminalBytes: (_id, bytes) => {
				written.push(bytes);
				return true;
			},
			isAntigravityTerminalIdleWithNoBackgroundWork: () => true,
			recordSilentIdleCompactionCompleted: vi.fn(),
		};

		const outcome = await executeAntigravityPtySilentIdleCompaction({
			taskId: "task-agy",
			summary: makeAntigravitySummary(),
			contextSnapshot: makeSnapshot(null, 0),
			timeoutMs: 10_000,
			host,
			pasteSettleDelayMs: 5,
			waitMilliseconds: async () => {
				// Human presses a key during 250ms paste settle window
				inFlight = false;
			},
		});

		expect(outcome).toMatchObject({ status: "skipped", reason: "composer_occupied" });
		expect(written).toEqual([`\x1b[200~${ANTIGRAVITY_SILENT_IDLE_COMPACTION_COMMAND}\x1b[201~`]);
		expect(markUnknown).toHaveBeenCalledWith("task-agy");
	});
});
