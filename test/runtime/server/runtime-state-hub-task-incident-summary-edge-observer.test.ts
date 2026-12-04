// runtime-state-hub 上任务告警边沿观察器的挂载点：没有客户端连着也照样落档；水合的 summary 只建基线。
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { type CreateRuntimeStateHubDependencies, createRuntimeStateHub } from "../../../src/server/runtime-state-hub";
import type { TaskIncidentEventDraft } from "../../../src/task-incident-event-archive/task-incident-event-recording";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { createTempDir } from "../../utilities/temp-dir";

const WORKSPACE_ID = "workspace-1";

function makeSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-a",
		state: "running",
		// codex：转录推进探测只支持 claude，其它 agentId 让该观察器对 fake manager 保持惰性。
		agentId: "codex",
		workspacePath: "/tmp/worktree",
		pid: 1234,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...overrides,
	};
}

function createHub(hydratedSummaries: RuntimeTaskSessionSummary[]) {
	const recorded: TaskIncidentEventDraft[] = [];
	const workspaceRegistry: CreateRuntimeStateHubDependencies["workspaceRegistry"] = {
		resolveWorkspaceForStream: async () => ({
			status: "no_registered_project",
			projectId: null,
			workspacePath: null,
		}),
		buildProjectsPayloadUsingCachedRuntimeProjectAvailability: async () => ({ currentProjectId: null, projects: [] }),
		buildWorkspaceStateSnapshot: async () => {
			throw new Error("not used in this test");
		},
	};
	const hub = createRuntimeStateHub({
		workspaceRegistry,
		recordTaskIncidentEvents: (drafts) => recorded.push(...drafts),
	});
	let emitSummary: ((summary: RuntimeTaskSessionSummary) => void) | null = null;
	hub.trackTerminalManager(WORKSPACE_ID, {
		setCodexReviewMisclassificationPersistenceHandler: () => {},
		onSummary: (listener: (summary: RuntimeTaskSessionSummary) => void) => {
			emitSummary = listener;
			return () => {
				emitSummary = null;
			};
		},
		listSummaries: () => hydratedSummaries,
		getSummary: () => null,
	} as unknown as TerminalSessionManager);
	return {
		hub,
		recorded,
		emit(summary: RuntimeTaskSessionSummary) {
			if (!emitSummary) throw new Error("terminal summary listener was not registered");
			emitSummary(summary);
		},
	};
}

describe("runtime-state-hub — 任务告警边沿观察器", () => {
	let tempHome: { path: string; cleanup: () => void };
	let previousHome: string | undefined;

	beforeEach(() => {
		tempHome = createTempDir("kanban-hub-task-incident-observer-test-");
		previousHome = process.env.HOME;
		process.env.HOME = tempHome.path;
	});

	afterEach(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		tempHome.cleanup();
	});

	it("没有任何客户端连着也把告警边沿落档；水合时盘上残留的告警不重记", async () => {
		const hydrated = makeSummary({ warningMessage: "上一次运行留下的告警" });
		const { hub, recorded, emit } = createHub([hydrated]);
		emit(hydrated);
		expect(recorded).toEqual([]);
		emit(makeSummary({ warningMessage: "自动重启已熔断：连续快速退出" }));
		expect(recorded).toEqual([
			expect.objectContaining({
				workspaceId: WORKSPACE_ID,
				taskId: "task-a",
				kind: "session_warning_changed",
				message: "自动重启已熔断：连续快速退出",
			}),
		]);
		await hub.close();
	});
});
