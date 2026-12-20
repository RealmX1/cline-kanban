import { readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeProjectSummarySchema } from "../../../src/core/api-contract";
import {
	readMainlineTestTrainWarnings,
	writeMainlineTestTrainWarning,
} from "../../../src/mainline-test-train/mainline-test-train-warning";
import { resolveMainlineTestTrainRepoStateDirectory } from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import { createWorkspaceRegistry } from "../../../src/server/workspace-registry";
import { loadWorkspaceContext, loadWorkspaceState } from "../../../src/state/workspace-state";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

async function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const { repositoryPath } = fixture.createNonBareRepository({ repositoryDirectoryName: "train-warning" });
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR", join(fixture.isolatedHomeDirectoryPath, "train"));
	const gitCommonDirectory = await realpath(join(repositoryPath, ".git"));
	const scope = {
		gitCommonDirectory,
		baseRef: "main",
		platformKey: "darwin-arm64-node22",
		targetCommit: "a".repeat(40),
	};
	return { repositoryPath, scope, home: fixture.isolatedHomeDirectoryPath };
}

describe("主线列车告警", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("没有待验工作时不报停摆，等待退避后再连续错过三次巡检才告警", async () => {
		const { scope } = await setup();
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
		const nextRetryAtMs = 3_600_000;
		await writeMainlineTestTrainWarning({ ...scope, observedAtMs: 0, pending: true, nextRetryAtMs });
		const deadline = nextRetryAtMs + 900_000;
		expect(await readMainlineTestTrainWarnings(scope, deadline - 1)).toEqual([]);
		expect(await readMainlineTestTrainWarnings(scope, deadline)).toMatchObject([
			{ reason: "stalled", sinceMs: deadline },
		]);
		await writeMainlineTestTrainWarning({ ...scope, observedAtMs: deadline + 1, pending: false });
		await writeMainlineTestTrainWarning({ ...scope, observedAtMs: deadline, pending: true, reason: "fallback" });
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
	});

	it("隔离分支与平台，并发写入互不覆盖，同一事件重复观察不改变投影", async () => {
		const { scope } = await setup();
		const event = {
			...scope,
			observedAtMs: 1,
			pending: true,
			reason: "environment_blocked" as const,
			log: "private",
			severity: "error" as const,
		};
		await Promise.all(
			[event, { ...event, baseRef: "release/1" }, { ...event, platformKey: "darwin-x64-node22" }].map(
				writeMainlineTestTrainWarning,
			),
		);
		const first = await readMainlineTestTrainWarnings(scope);
		expect(first).toHaveLength(3);
		expect(JSON.stringify(first)).not.toContain("private");
		expect(JSON.stringify(first)).not.toContain(scope.gitCommonDirectory);
		await writeMainlineTestTrainWarning({ ...event, observedAtMs: 2 });
		expect(await readMainlineTestTrainWarnings(scope)).toEqual(first);
		await writeMainlineTestTrainWarning({ ...scope, observedAtMs: 3, pending: false });
		expect(await readMainlineTestTrainWarnings(scope)).toHaveLength(2);
	});

	it("单槽损坏时冷启动仍可见其他告警，热读保留旧值，后续独立恢复", async () => {
		const { scope, home } = await setup();
		const isolated = { ...scope, env: { KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR: join(home, "alternate") } };
		await writeMainlineTestTrainWarning({ ...isolated, reason: "integrity", observedAtMs: 1, pending: true });
		const directory = join(resolveMainlineTestTrainRepoStateDirectory(isolated), "warnings");
		const [filename] = await readdir(directory);
		const previous = await readMainlineTestTrainWarnings(isolated);
		expect(previous).toMatchObject([{ reason: "integrity" }]);
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
		await writeMainlineTestTrainWarning({
			...isolated,
			platformKey: "other",
			reason: "persistent_failure",
			observedAtMs: 2,
			pending: true,
		});
		for (const bad of ["{", "{}", "x".repeat(4097)]) {
			await writeFile(join(directory, filename), bad);
			expect(await readMainlineTestTrainWarnings(isolated)).toMatchObject([{ reason: "persistent_failure" }]);
			expect(await readMainlineTestTrainWarnings(isolated, 3, previous)).toMatchObject([
				{ reason: "integrity" },
				{ reason: "persistent_failure" },
			]);
		}
		await writeMainlineTestTrainWarning({ ...isolated, observedAtMs: 4, pending: false });
		expect(await readMainlineTestTrainWarnings(isolated, 5, previous)).toMatchObject([
			{ reason: "persistent_failure" },
		]);
	});

	it("规划器独立更新和撤销降级，不覆盖列车故障、不延长在途心跳", async () => {
		const { scope } = await setup();
		const planner = { ...scope, producer: "planner" as const, pending: false };
		await writeMainlineTestTrainWarning({ ...planner, observedAtMs: 1, reason: "fallback" });
		expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([{ reason: "fallback" }]);
		await writeMainlineTestTrainWarning({ ...planner, observedAtMs: 2 });
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
		await writeMainlineTestTrainWarning({ ...scope, observedAtMs: 3, pending: true, reason: "environment_blocked" });
		await writeMainlineTestTrainWarning({ ...planner, observedAtMs: 4, reason: "fallback" });
		expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([{ reason: "environment_blocked" }]);
		await writeMainlineTestTrainWarning({ ...planner, observedAtMs: 5 });
		expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([{ reason: "environment_blocked" }]);
		await writeMainlineTestTrainWarning({ ...scope, observedAtMs: 6, pending: true });
		await writeMainlineTestTrainWarning({ ...planner, observedAtMs: 100, reason: "fallback" });
		await writeMainlineTestTrainWarning({ ...planner, observedAtMs: 110 });
		expect(await readMainlineTestTrainWarnings(scope, 900006)).toMatchObject([
			{ reason: "stalled", sinceMs: 900006 },
		]);
	});

	it("注册项目无任务变化时也能同步告警与恢复，不把心跳本身暴露给对端", async () => {
		const { repositoryPath, scope, home } = await setup();
		await loadWorkspaceState(repositoryPath);
		const { workspaceId } = await loadWorkspaceContext(repositoryPath);
		const registry = await createWorkspaceRegistry({
			cwd: home,
			loadGlobalRuntimeConfig: async () => ({}) as never,
			loadRuntimeConfig: async () => ({}) as never,
			hasGitRepository: () => false,
			inspectRuntimeProjectAvailability: async () => ({ status: "available" }),
		});
		const query = async () =>
			runtimeProjectSummarySchema.parse(
				(await registry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(workspaceId)).projects.find(
					(p) => p.id === workspaceId,
				),
			).mainlineTestTrainWarnings;
		try {
			expect(await query()).toBeUndefined();
			await writeMainlineTestTrainWarning({
				...scope,
				observedAtMs: 100,
				pending: true,
				reason: "persistent_failure",
				inFlight: 1,
			});
			expect(await registry.refreshMainlineTestTrainWarnings?.()).toBe(1);
			expect(await query()).toEqual([
				{
					baseRef: "main",
					platformKey: scope.platformKey,
					targetCommit: scope.targetCommit,
					reason: "persistent_failure",
					inFlight: 1,
					sinceMs: 100,
				},
			]);
			expect(await registry.refreshMainlineTestTrainWarnings?.()).toBe(1);
			await writeMainlineTestTrainWarning({ ...scope, observedAtMs: 200, pending: false });
			expect(await registry.refreshMainlineTestTrainWarnings?.()).toBe(2);
			expect(await query()).toBeUndefined();
		} finally {
			registry.disposeWorkspace(workspaceId);
		}
	});
});
