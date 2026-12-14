import { describe, expect, it, vi } from "vitest";
import type { AgentConversationCurrentContextSnapshot } from "../../../src/agent-session-history/agent-conversation-current-context-tokens-reader";
import type { CodexAppServerRequestPort } from "../../../src/codex-native-session-protocol/codex-native-conversation-history";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { executeCodexSilentIdleCompaction } from "../../../src/terminal/codex-native-thread-compaction";

function makeCodexSummary(): RuntimeTaskSessionSummary {
	return {
		taskId: "task-codex",
		state: "awaiting_review",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		agentId: "codex",
		workspacePath: "/tmp/ws",
		pid: 4444,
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
		runtimeSessionIncarnationId: "inc-codex-1",
		agentResponseGenerationTurnSequence: 2,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: "thread-123",
			transcriptPath: "/tmp/rollout.jsonl",
			observedAt: 1_700_000_000_000,
		},
		codexNativeSessionControlEndpoint: {
			socketPath: "/tmp/codex.sock",
			workspaceId: "ws-1",
			conversationSessionId: "task-codex",
			runtimeSessionIncarnationId: "inc-codex-1",
		},
	};
}

function makeSnapshot(compactionCount = 0, tokens: number | null = 290_000): AgentConversationCurrentContextSnapshot {
	return {
		agentId: "codex",
		transcriptPath: "/tmp/rollout.jsonl",
		currentContextTokens: tokens,
		contextWindowSizeTokens: 400_000,
		recentlyCompactedWithoutNewTurn: compactionCount > 0,
		planModeStillOpen: false,
		lastAssistantMessageTailExcerpt: "Done.",
		latestCheckpointStepIndex: null,
		latestCompactionObservedCount: compactionCount,
	};
}

describe("codex-native-thread-compaction", () => {
	it("invokes thread/compact/start RPC without touching TUI composer and confirms via rollout", async () => {
		const requestCalls: Array<{ method: string; params: unknown }> = [];
		const port: CodexAppServerRequestPort = {
			request: vi.fn(async (method: string, params?: unknown) => {
				requestCalls.push({ method, params });
				if (method === "thread/loaded/list") return { data: ["thread-123"], nextCursor: null };
				if (method === "thread/read") {
					return { thread: { id: "thread-123", turns: [{ id: "t1", status: "completed" }] } };
				}
				if (method === "thread/turns/list") {
					return { data: [{ id: "t1", status: "completed" }], nextCursor: null };
				}
				if (method === "thread/compact/start") return {};
				throw new Error(`Unexpected method ${method}`);
			}),
		};
		const onCompleted = vi.fn();
		let pollCount = 0;

		const outcome = await executeCodexSilentIdleCompaction({
			workspaceId: "ws-1",
			summary: makeCodexSummary(),
			contextSnapshot: makeSnapshot(0, 290_000),
			timeoutMs: 10_000,
			withControlSocket: async (fn) => await fn(port),
			readCurrentContextSnapshot: async () => {
				pollCount += 1;
				return pollCount >= 2 ? makeSnapshot(1, 52_000) : makeSnapshot(0, 290_000);
			},
			onCompactionCompleted: onCompleted,
			pollIntervalMs: 1,
			waitMilliseconds: async () => {},
		});

		expect(outcome).toMatchObject({ status: "completed", contextTokensAfter: 52_000 });
		expect(requestCalls.some((c) => c.method === "thread/compact/start")).toBe(true);
		expect(onCompleted).toHaveBeenCalledWith(52_000);
	});

	it("skips compaction if Codex thread has an inProgress turn", async () => {
		const port: CodexAppServerRequestPort = {
			request: vi.fn(async (method: string) => {
				if (method === "thread/loaded/list") return { data: ["thread-123"], nextCursor: null };
				if (method === "thread/turns/list") {
					return { data: [{ id: "t2", status: "inProgress" }], nextCursor: null };
				}
				if (method === "thread/read") {
					return { thread: { id: "thread-123", turns: [{ id: "t2", status: "inProgress" }] } };
				}
				throw new Error(`Should not invoke ${method}`);
			}),
		};

		const outcome = await executeCodexSilentIdleCompaction({
			workspaceId: "ws-1",
			summary: makeCodexSummary(),
			contextSnapshot: makeSnapshot(0, 290_000),
			timeoutMs: 10_000,
			withControlSocket: async (fn) => await fn(port),
			pollIntervalMs: 1,
			waitMilliseconds: async () => {},
		});

		expect(outcome).toMatchObject({ status: "skipped", reason: "native_execution_still_active" });
	});

	it("rejects confirmation if Codex switches thread or incarnation during compaction, and respects AbortSignal", async () => {
		const requestCalls: string[] = [];
		const port: CodexAppServerRequestPort = {
			request: vi.fn(async (method: string) => {
				requestCalls.push(method);
				if (method === "thread/loaded/list") return { data: ["thread-123"], nextCursor: null };
				if (method === "thread/turns/list") return { data: [{ id: "t1", status: "completed" }], nextCursor: null };
				if (method === "thread/read") {
					return { thread: { id: "thread-123", turns: [{ id: "t1", status: "completed" }] } };
				}
				if (method === "thread/compact/start") return {};
				throw new Error(`Unexpected ${method}`);
			}),
		};
		const onCompleted = vi.fn();
		let currentSummary = makeCodexSummary();

		const switchedOutcome = await executeCodexSilentIdleCompaction({
			workspaceId: "ws-1",
			summary: currentSummary,
			contextSnapshot: makeSnapshot(0, 290_000),
			timeoutMs: 10_000,
			getLatestSummary: () => currentSummary,
			withControlSocket: async (fn) => {
				const res = await fn(port);
				// Session restarts / switches to thread-999 right after RPC
				currentSummary = {
					...currentSummary,
					runtimeSessionIncarnationId: "inc-codex-2",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: "thread-999",
						transcriptPath: "/tmp/rollout-999.jsonl",
						observedAt: 1_700_000_200_000,
					},
				};
				return res;
			},
			readCurrentContextSnapshot: async () => makeSnapshot(5, 80_000),
			onCompactionCompleted: onCompleted,
			pollIntervalMs: 1,
			waitMilliseconds: async () => {},
		});
		expect(switchedOutcome).toMatchObject({ status: "failed", reason: "session_identity_changed_during_compaction" });
		expect(onCompleted).not.toHaveBeenCalled();

		// Pre-aborted signal MUST NOT invoke thread/compact/start
		const controller = new AbortController();
		controller.abort();
		const compactSpy = vi.fn();
		const abortedOutcome = await executeCodexSilentIdleCompaction({
			workspaceId: "ws-1",
			summary: makeCodexSummary(),
			contextSnapshot: makeSnapshot(0, 290_000),
			timeoutMs: 10_000,
			signal: controller.signal,
			withControlSocket: async (fn) => await fn({ request: compactSpy }),
		});
		expect(abortedOutcome).toMatchObject({ status: "failed", reason: "compaction_aborted" });
		expect(compactSpy).not.toHaveBeenCalled();

		// Switching to modal question turn during native turns query MUST skip before thread/compact/start
		let modalSummary = makeCodexSummary();
		const modalCompactSpy = vi.fn();
		const modalPort: CodexAppServerRequestPort = {
			request: vi.fn(async (method: string) => {
				if (method === "thread/loaded/list") return { data: ["thread-123"], nextCursor: null };
				if (method === "thread/turns/list" || method === "thread/read") {
					modalSummary = { ...modalSummary, userTurnKind: "question" };
					return method === "thread/turns/list"
						? { data: [{ id: "t1", status: "completed" }], nextCursor: null }
						: { thread: { id: "thread-123", turns: [{ id: "t1", status: "completed" }] } };
				}
				if (method === "thread/compact/start") {
					modalCompactSpy();
					return {};
				}
				throw new Error(`Unexpected ${method}`);
			}),
		};
		const modalOutcome = await executeCodexSilentIdleCompaction({
			workspaceId: "ws-1",
			summary: makeCodexSummary(),
			contextSnapshot: makeSnapshot(0, 290_000),
			timeoutMs: 10_000,
			getLatestSummary: () => modalSummary,
			withControlSocket: async (fn) => await fn(modalPort),
		});
		expect(modalOutcome).toMatchObject({ status: "skipped", reason: "native_execution_still_active" });
		expect(modalCompactSpy).not.toHaveBeenCalled();
	});
});
