import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	AcpConnectionRuntimeHandlers,
	AcpTaskConnection,
	AcpTaskConnectionStartInput,
} from "../../../src/acp-client-session/acp-client-connection-runtime";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";

const isolatedHome = vi.hoisted(() => ({ path: "" }));
vi.mock("../../../src/state/workspace-state", () => ({
	getRuntimeHomePath: () => isolatedHome.path,
	getWorkspaceDirectoryPath: (workspaceId: string) => join(isolatedHome.path, "workspaces", workspaceId),
	getWorkspacesRootPath: () => join(isolatedHome.path, "workspaces"),
	loadPersistedWorkspaceStateById: async () => ({
		sessions: {} as Record<string, RuntimeTaskSessionSummary>,
		board: { columns: [] },
	}),
	persistHandedToHarnessSystemPromptSnapshot: vi.fn(async () => {}),
}));

const runtime = vi.hoisted(() => {
	const state = {
		handlers: null as AcpConnectionRuntimeHandlers | null,
		connection: null as AcpTaskConnection | null,
		connectionForStart: null as AcpTaskConnection | null,
	};
	class FakeRuntime {
		constructor(handlers: AcpConnectionRuntimeHandlers) {
			state.handlers = handlers;
		}
		getConnection() {
			return state.connection;
		}
		isReplayingPersistedConversationHistory() {
			return false;
		}
		async startTaskConnection(_input: AcpTaskConnectionStartInput) {
			state.connection = state.connectionForStart;
			return state.connection;
		}
		disposeTaskConnection() {
			state.connection = null;
		}
		disposeAllTaskConnections() {
			state.connection = null;
		}
		stopTaskConnectionAndConfirmExit = vi.fn(async () => ({
			rootPid: 4242,
			rootProcessExitConfirmed: true,
			usedForcefulEscalation: false,
		}));
	}
	return { state, FakeRuntime };
});

vi.mock("../../../src/acp-client-session/acp-client-connection-runtime", () => ({
	AcpClientConnectionRuntime: runtime.FakeRuntime,
}));

import { AcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";

const ONE_MINUTE_MS = 60_000;

afterEach(async () => {
	vi.useRealTimers();
	runtime.state.connection = null;
	runtime.state.connectionForStart = null;
	if (isolatedHome.path) {
		await rm(isolatedHome.path, { recursive: true, force: true });
		isolatedHome.path = "";
	}
});

describe("ACP 会话人类打开活动延展待命保留与同步复查", () => {
	it("noteUserActivityForIdleRetention 按 60s 节流重锚待命起点，并在预检与同步门禁中保护节流窗内的新打开", async () => {
		vi.useFakeTimers();
		const baseTime = Date.UTC(2026, 11, 14, 15, 0, 0);
		vi.setSystemTime(baseTime);
		isolatedHome.path = await mkdtemp(join(tmpdir(), "kanban-acp-human-retention-"));

		const fakeConnection: AcpTaskConnection = {
			taskId: "task-acp-1",
			agentId: "omp",
			pid: 4242,
			sessionId: "acp-session-1",
			initializeResponse: { protocolVersion: 1, agentCapabilities: {} },
			prompt: vi.fn(async () => ({ stopReason: "end_turn" as const })),
			cancel: vi.fn(async () => {}),
			close: vi.fn(() => {}),
			setSessionMode: vi.fn(async () => {}),
		};
		runtime.state.connectionForStart = fakeConnection;

		const service = new AcpTaskSessionService();
		const summaryAtStart = await service.startTaskSession({
			taskId: "task-acp-1",
			agentId: "omp",
			cwd: isolatedHome.path,
			prompt: "",
			permissionMode: "bypass_all_permission_prompts",
			startInPlanMode: false,
		});
		const incarnationId = summaryAtStart.runtimeSessionIncarnationId;
		if (!incarnationId) throw new Error("Expected runtimeSessionIncarnationId");
		expect(summaryAtStart.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(baseTime);

		// 30s 时打开（< 60s 节流窗）：不立即改写 stoppedAt，但同步门禁拦截旧期限，预检冲刷重锚。
		vi.advanceTimersByTime(30_000);
		const firstOpenAt = Date.now();
		service.noteUserActivityForIdleRetention("task-acp-1", firstOpenAt);
		expect(service.getSummary("task-acp-1")?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(
			baseTime,
		);
		expect(
			service.isSessionStillEligibleForScheduledReclamationSynchronously({
				taskId: "task-acp-1",
				runtimeSessionIncarnationId: incarnationId,
				agentResponseGenerationTurnSequence: 0,
				retentionAnchorKind: "agent_response_generation_stopped",
				retentionAnchorAt: baseTime,
			}),
		).toBe(false);

		expect(service.inspectUserActivityBeforeReviewSessionReclamation("task-acp-1")).toBe("defer_reclamation");
		expect(service.getSummary("task-acp-1")?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(
			firstOpenAt,
		);
		expect(service.inspectUserActivityBeforeReviewSessionReclamation("task-acp-1")).toBe("allow_reclamation");

		// 满 60s 后再次打开：直接重锚。
		vi.advanceTimersByTime(2 * ONE_MINUTE_MS);
		const secondOpenAt = Date.now();
		service.noteUserActivityForIdleRetention("task-acp-1", secondOpenAt);
		expect(service.getSummary("task-acp-1")?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(
			secondOpenAt,
		);
	});

	it("RVF F4/F12：cancel 等待期间用户打开任务时中止终止进程，且 discardTaskSessionLedgerEntry 清理活动时间戳", async () => {
		vi.useFakeTimers();
		const baseTime = Date.UTC(2026, 11, 14, 15, 30, 0);
		vi.setSystemTime(baseTime);
		isolatedHome.path = await mkdtemp(join(tmpdir(), "kanban-acp-cancel-race-"));

		let resolveCancel!: () => void;
		const cancelPromise = new Promise<void>((resolve) => {
			resolveCancel = resolve;
		});
		const fakeConnection: AcpTaskConnection = {
			taskId: "task-acp-race",
			agentId: "omp",
			pid: 4243,
			sessionId: "acp-session-race",
			initializeResponse: { protocolVersion: 1, agentCapabilities: {} },
			prompt: vi.fn(async () => ({ stopReason: "end_turn" as const })),
			cancel: vi.fn(() => cancelPromise),
			close: vi.fn(() => {}),
			setSessionMode: vi.fn(async () => {}),
		};
		runtime.state.connectionForStart = fakeConnection;

		const service = new AcpTaskSessionService();
		const summaryAtStart = await service.startTaskSession({
			taskId: "task-acp-race",
			agentId: "omp",
			cwd: isolatedHome.path,
			prompt: "",
			permissionMode: "bypass_all_permission_prompts",
			startInPlanMode: false,
		});
		const incarnationId = summaryAtStart.runtimeSessionIncarnationId;
		if (!incarnationId) throw new Error("Expected runtimeSessionIncarnationId");
		const record = {
			taskId: "task-acp-race",
			runtimeSessionIncarnationId: incarnationId,
			agentResponseGenerationTurnSequence: 0,
			retentionAnchorKind: "agent_response_generation_stopped" as const,
			retentionAnchorAt: baseTime,
		};

		const stopPromise = service.stopTaskSessionForReclamation("task-acp-race", {
			recheckEligibilityBeforeProcessTermination: () =>
				service.isSessionStillEligibleForScheduledReclamationSynchronously(record),
		});
		// 在 cancel 等待期间用户打开任务。
		vi.advanceTimersByTime(15_000);
		service.noteUserActivityForIdleRetention("task-acp-race", Date.now());
		resolveCancel();

		const outcome = await stopPromise;
		expect(outcome.abortedBeforeTermination).toBe(true);
		expect(outcome.rootProcessExitConfirmed).toBe(false);

		// 弃置 ACP 账本条目时一并清理内存时间戳。
		service.discardTaskSessionLedgerEntry("task-acp-race");
		expect(service.getSummary("task-acp-race")).toBeNull();
	});
});
