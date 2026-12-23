import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DeployFollowTaskRequest, DeployPlanSummary } from "../../../src/cross-device-sync/deploy-follow";
import { createKanbanCliDeployFollowTaskDispatcher } from "../../../src/cross-device-sync/deploy-follow-cli-dispatch";
import type {
	KanbanCliCommandExecutionInput,
	KanbanCliCommandExecutionOutput,
} from "../../../src/mainline-test-train/kanban-cli-invocation";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

function jsonOutput(payload: unknown): KanbanCliCommandExecutionOutput {
	return { exitCode: 0, signal: null, stdout: JSON.stringify(payload), stderr: "", timedOut: false };
}

function createRequest(repoPath: string): DeployFollowTaskRequest {
	const plan: DeployPlanSummary = {
		stepCount: 1,
		effectiveCategories: ["restart-only"],
		requiresAgentReview: false,
		autoDeployableTargetOid: "b".repeat(40),
		splitBoundaryGreen: null,
		discrepancyStepCount: 0,
	};
	return {
		repoPath,
		baseRef: "main",
		deployedOid: "a".repeat(40),
		deployReadyOid: "b".repeat(40),
		authorizationQuote: "deploy-ready 前进就自动部署",
		plan,
	};
}

function createDispatcherHarness(startPayload: KanbanCliCommandExecutionOutput) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const cliPath = join(fixture.fixtureRootDirectoryPath, "fake-kanban");
	writeFileSync(cliPath, "#!/bin/sh\nexit 0\n");
	chmodSync(cliPath, 0o755);
	const calls: string[][] = [];
	const dispatch = createKanbanCliDeployFollowTaskDispatcher({
		env: { KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH: cliPath, PATH: "/usr/bin:/bin" },
		runCli: async (input: KanbanCliCommandExecutionInput) => {
			calls.push([...input.args]);
			if (input.args[1] === "create") return jsonOutput({ ok: true, task: { id: "follow-1" } });
			return startPayload;
		},
	});
	return { fixture, dispatch, calls };
}

describe("cross-device-sync 跟进部署任务的 CLI 派发", () => {
	it("task start 回执 ok 但 started:false（就绪复核拦截）时如实报告未启动", async () => {
		const { fixture, dispatch, calls } = createDispatcherHarness(
			jsonOutput({ ok: true, started: false, startRequested: true }),
		);
		const result = await dispatch(createRequest(fixture.fixtureRootDirectoryPath));
		expect(result).toEqual({ ok: true, taskId: "follow-1", started: false });
		expect(calls.map((args) => args[1])).toEqual(["create", "start"]);
	});

	it("task start 确认启动时 started 为 true", async () => {
		const { fixture, dispatch } = createDispatcherHarness(jsonOutput({ ok: true, started: true }));
		expect(await dispatch(createRequest(fixture.fixtureRootDirectoryPath))).toEqual({
			ok: true,
			taskId: "follow-1",
			started: true,
		});
	});

	it("本机实际回执只含任务信息时核对任务与列", async () => {
		const { fixture, dispatch } = createDispatcherHarness(
			jsonOutput({ ok: true, task: { id: "follow-1", column: "in_progress" } }),
		);
		expect(await dispatch(createRequest(fixture.fixtureRootDirectoryPath))).toMatchObject({ started: true });
	});
	it("task create 无法启动 CLI 时保留失败原因", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const cliPath = join(fixture.fixtureRootDirectoryPath, "fake-kanban");
		writeFileSync(cliPath, "#!/bin/sh\nexit 0\n");
		chmodSync(cliPath, 0o755);
		const dispatch = createKanbanCliDeployFollowTaskDispatcher({
			env: { KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH: cliPath },
			runCli: async () => ({
				exitCode: null,
				signal: null,
				stdout: "",
				stderr: "",
				timedOut: false,
				spawnError: "ENOENT",
			}),
		});
		const result = await dispatch(createRequest(fixture.fixtureRootDirectoryPath));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.detail).toContain("ENOENT");
	});
});
