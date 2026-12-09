import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBoardData, RuntimeProjectTaskCounts } from "../../../src/core/api-contract";
import type * as LockedFileSystemModule from "../../../src/fs/locked-file-system";
import { readTaskLastOpenedByUserAtByTaskId } from "../../../src/state/task-last-opened-by-user-record-store";
import { loadWorkspaceContext, saveWorkspaceState } from "../../../src/state/workspace-state";
import { type CreateProjectsApiDependencies, createProjectsApi } from "../../../src/trpc/projects-api";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_WITHOUT_CLI_ACTOR_CLAIMS_HEADER_FOR_TEST_FIXTURE,
	TASK_MUTATION_INTENT_FOR_TEST_FIXTURE,
} from "../../utilities/task-mutation-intent-for-test-fixture";

// 保留真实 SQLite 互斥与 fsync，只把锁数据库绑定到测试隔离目录，不触碰真实 userInfo().homedir。
vi.mock("../../../src/fs/locked-file-system", async (importOriginal) => {
	const actual = await importOriginal<typeof LockedFileSystemModule>();
	const guardedTestDirectory = process.env.TMPDIR;
	if (!guardedTestDirectory) throw new Error("必须通过 guarded runner 提供独占测试目录。");
	return {
		...actual,
		lockedFileSystem: await actual.LockedFileSystem.forIsolatedTestDirectory(`${guardedTestDirectory}/..`),
	};
});

function createTestCwd(): string {
	const base = join(tmpdir(), `kanban-test-dir-list-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(base, { recursive: true });
	return base;
}

function createDefaultDeps(serverCwd: string): CreateProjectsApiDependencies {
	return {
		getAllProjectsTaskGroupQuerySnapshot: vi.fn(async (input) => ({
			observedAtMs: 0,
			recentDays: input.recentDays,
			projects: [],
		})),
		getActiveWorkspacePath: vi.fn(() => null),
		getActiveWorkspaceId: vi.fn(() => null),
		rememberWorkspace: vi.fn(),
		setActiveWorkspace: vi.fn(async () => {}),
		clearActiveWorkspace: vi.fn(),
		resolveProjectInputPath: vi.fn((inputPath: string, cwd: string) => resolve(cwd, inputPath)),
		assertPathIsDirectory: vi.fn(async () => {}),
		hasGitRepository: vi.fn(() => false),
		summarizeProjectTaskCounts: vi.fn(
			async (): Promise<RuntimeProjectTaskCounts> => ({
				backlog: 0,
				in_progress: 0,
				review: 0,
				validation: 0,
				trash: 0,
			}),
		),
		createProjectSummary: vi.fn(() => ({
			id: "test",
			path: "/test",
			name: "test",
			taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
			availability: { status: "available" as const },
			inProgressTaskDetails: [],
			crossProjectTaskSwitcherEntries: [],
		})),
		broadcastRuntimeProjectsUpdated: vi.fn(),
		listProjectRuntimeSessionSummaries: vi.fn(() => []),
		stopAndCollectProjectRuntimeSessionsForSafePersistence: vi.fn(async () => ({
			stoppedRuntimeSessionSummaries: [],
			runtimeSessionSummariesForSafePersistence: [],
		})),
		disposeProjectRuntime: vi.fn(async () => {}),
		duplicateProjectConsolidationService: {
			preview: vi.fn(async () => {
				throw new Error("此用例不调用合并预览。");
			}),
			consolidate: vi.fn(async () => {
				throw new Error("此用例不执行保全合并。");
			}),
			recoverPending: vi.fn(async () => {}),
		},
		warn: vi.fn(),
		buildProjectsPayload: vi.fn(async () => ({ currentProjectId: null, projects: [] })),
		pickDirectoryPathFromSystemDialog: vi.fn(() => null),
		serverCwd,
		listCrossProjectTaskSwitcherEntriesForAllProjectsWithinActivityHorizon: vi.fn(async () => []),
		readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries: vi.fn(async () => []),
	};
}

describe("listDirectoryContents", () => {
	let testCwd: string;
	let filesystemRoot: string;

	beforeEach(() => {
		testCwd = createTestCwd();
		filesystemRoot = resolve(testCwd, "/");
	});

	afterEach(() => {
		rmSync(testCwd, { recursive: true, force: true });
	});

	it("returns filesystem root when path is empty", async () => {
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, {});
		expect(result.ok).toBe(true);
		expect(result.currentPath).toBe(filesystemRoot);
		expect(result.parentPath).toBeNull();
		expect(result.rootPath).toBe(filesystemRoot);
	});

	it("returns filesystem root when path is undefined (no path key)", async () => {
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: undefined });
		expect(result.ok).toBe(true);
		expect(result.currentPath).toBe(filesystemRoot);
		expect(result.rootPath).toBe(filesystemRoot);
	});

	it("returns contents for a valid absolute path", async () => {
		const subdir = join(testCwd, "sub");
		mkdirSync(subdir);
		mkdirSync(join(subdir, "child-a"));
		mkdirSync(join(subdir, "child-b"));
		writeFileSync(join(subdir, "file.txt"), "content");
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: subdir });
		expect(result.ok).toBe(true);
		expect(result.currentPath).toBe(subdir);
		expect(result.parentPath).toBe(testCwd);
		expect(result.entries).toHaveLength(2);
		expect(result.entries.map((e) => e.name)).toEqual(["child-a", "child-b"]);
	});

	it("allows browsing paths outside the launch directory", async () => {
		const siblingDir = join(dirname(testCwd), `kanban-sibling-${Date.now()}`);
		mkdirSync(siblingDir, { recursive: true });
		mkdirSync(join(siblingDir, "inside"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: siblingDir });
		expect(result.ok).toBe(true);
		expect(result.currentPath).toBe(siblingDir);
		expect(result.entries.map((e) => e.name)).toContain("inside");
		rmSync(siblingDir, { recursive: true, force: true });
	});

	it("returns subdirectory contents for another valid absolute path", async () => {
		const subdir = join(testCwd, "abs-sub");
		mkdirSync(subdir);
		mkdirSync(join(subdir, "inside"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: subdir });
		expect(result.ok).toBe(true);
		expect(result.currentPath).toBe(subdir);
		expect(result.entries).toHaveLength(1);
		expect(result.entries[0]?.name).toBe("inside");
	});

	it("detects git repositories via .git directory", async () => {
		mkdirSync(join(testCwd, "my-repo", ".git"), { recursive: true });
		mkdirSync(join(testCwd, "not-a-repo"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: testCwd });
		expect(result.ok).toBe(true);
		const repoEntry = result.entries.find((e) => e.name === "my-repo");
		const nonRepoEntry = result.entries.find((e) => e.name === "not-a-repo");
		expect(repoEntry?.isGitRepository).toBe(true);
		expect(nonRepoEntry?.isGitRepository).toBe(false);
	});

	it("excludes hidden directories (starting with .)", async () => {
		mkdirSync(join(testCwd, ".hidden"));
		mkdirSync(join(testCwd, "visible"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: testCwd });
		expect(result.ok).toBe(true);
		expect(result.entries).toHaveLength(1);
		expect(result.entries[0]?.name).toBe("visible");
	});

	it("sorts entries alphabetically", async () => {
		mkdirSync(join(testCwd, "zebra"));
		mkdirSync(join(testCwd, "apple"));
		mkdirSync(join(testCwd, "mango"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: testCwd });
		expect(result.ok).toBe(true);
		expect(result.entries.map((e) => e.name)).toEqual(["apple", "mango", "zebra"]);
	});

	it("returns empty entries for a directory with no subdirectories", async () => {
		writeFileSync(join(testCwd, "file1.txt"), "data");
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: testCwd });
		expect(result.ok).toBe(true);
		expect(result.entries).toEqual([]);
	});

	it("allows absolute paths within the filesystem root", async () => {
		const subdir = join(testCwd, "abs-allowed");
		mkdirSync(subdir);
		mkdirSync(join(subdir, "nested"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: subdir });
		expect(result.ok).toBe(true);
		expect(result.currentPath).toBe(subdir);
		expect(result.entries).toHaveLength(1);
		expect(result.entries[0]?.name).toBe("nested");
	});

	it("allows absolute path equal to rootPath", async () => {
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: filesystemRoot });
		expect(result.ok).toBe(true);
		expect(result.currentPath).toBe(filesystemRoot);
	});

	it("keeps traversal bounded at filesystem root", async () => {
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, {
			path: "../../../../../../../../..",
		});
		expect(result.ok).toBe(true);
		expect(result.currentPath).toBe(filesystemRoot);
	});

	it("parentPath is null when at filesystem root", async () => {
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, {});
		expect(result.ok).toBe(true);
		expect(result.parentPath).toBeNull();
	});

	it("parentPath points to launch directory when one level deep under it", async () => {
		mkdirSync(join(testCwd, "level1"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: join(testCwd, "level1") });
		expect(result.ok).toBe(true);
		expect(result.parentPath).toBe(testCwd);
	});

	it("parentPath correctly chains when deeply nested", async () => {
		mkdirSync(join(testCwd, "a", "b", "c"), { recursive: true });
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: join(testCwd, "a", "b", "c") });
		expect(result.ok).toBe(true);
		expect(result.parentPath).toBe(join(testCwd, "a", "b"));
	});

	// ── Error handling ──────────────────────────────────────

	it("returns error for non-existent directory", async () => {
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: join(testCwd, "does-not-exist") });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Directory not found.");
		expect(result.entries).toEqual([]);
	});

	it("returns error when path points to a file", async () => {
		writeFileSync(join(testCwd, "a-file.txt"), "hello");
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: join(testCwd, "a-file.txt") });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("The specified path is not a directory.");
	});

	// ── Schema validation ───────────────────────────────────

	it("success response validates against the schema", async () => {
		const { runtimeDirectoryListResponseSchema } = await import("../../../src/core/api-contract");
		mkdirSync(join(testCwd, "valid-dir"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: testCwd });
		expect(runtimeDirectoryListResponseSchema.safeParse(result).success).toBe(true);
	});

	it("error response validates against the schema", async () => {
		const { runtimeDirectoryListResponseSchema } = await import("../../../src/core/api-contract");
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: join(testCwd, "does-not-exist") });
		expect(runtimeDirectoryListResponseSchema.safeParse(result).success).toBe(true);
	});

	// ── Misc ────────────────────────────────────────────────

	it("includes rootPath in every response", async () => {
		mkdirSync(join(testCwd, "sub"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		expect((await api.listDirectoryContents(null, {})).rootPath).toBe(filesystemRoot);
		expect((await api.listDirectoryContents(null, { path: testCwd })).rootPath).toBe(filesystemRoot);
		expect((await api.listDirectoryContents(null, { path: join(testCwd, "sub") })).rootPath).toBe(filesystemRoot);
	});

	it("entry paths are absolute", async () => {
		mkdirSync(join(testCwd, "my-project"));
		const api = createProjectsApi(createDefaultDeps(testCwd));
		const result = await api.listDirectoryContents(null, { path: testCwd });
		expect(result.ok).toBe(true);
		expect(result.entries[0]?.path).toBe(join(testCwd, "my-project"));
	});
});

describe("addProject", () => {
	let testCwd: string;

	beforeEach(() => {
		testCwd = createTestCwd();
	});

	afterEach(() => {
		rmSync(testCwd, { recursive: true, force: true });
	});

	it("非界面旧客户端缺授权时，在任何 clone 或 Git 初始化之前拒绝", async () => {
		const deps = createDefaultDeps(testCwd);
		const api = createProjectsApi(deps);
		await expect(
			api.addProject(
				null,
				{ gitUrl: "https://example.com/repo.git", initializeGit: true },
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_WITHOUT_CLI_ACTOR_CLAIMS_HEADER_FOR_TEST_FIXTURE,
			),
		).rejects.toThrow("授权原话");
		expect(deps.resolveProjectInputPath).not.toHaveBeenCalled();
		expect(deps.assertPathIsDirectory).not.toHaveBeenCalled();
		expect(deps.hasGitRepository).not.toHaveBeenCalled();
	});

	it("backward compat: accepts a path-only request", async () => {
		const deps = createDefaultDeps(testCwd);
		(deps.hasGitRepository as ReturnType<typeof vi.fn>).mockReturnValue(true);
		const api = createProjectsApi(deps);
		const result = await api.addProject(
			null,
			{ path: testCwd },
			{
				...KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_WITHOUT_CLI_ACTOR_CLAIMS_HEADER_FOR_TEST_FIXTURE,
				webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
			},
		);
		// The existing flow runs; we're verifying it doesn't throw on path-only input.
		// Since loadWorkspaceContext is a real call that needs a git repo, the catch
		// block will handle it. The important thing is no schema-level crash.
		expect(typeof result.ok).toBe("boolean");
	});

	it("rejects request with neither path nor gitUrl", async () => {
		const deps = createDefaultDeps(testCwd);
		const api = createProjectsApi(deps);
		await expect(
			api.addProject(
				null,
				{},
				KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_WITHOUT_CLI_ACTOR_CLAIMS_HEADER_FOR_TEST_FIXTURE,
			),
		).rejects.toThrow();
	});

	it("resolves clone destination relative to serverCwd, not the active project", async () => {
		const activeProjectPath = join(testCwd, "active-project");
		mkdirSync(activeProjectPath);
		const deps = createDefaultDeps(testCwd);
		(deps.getActiveWorkspacePath as ReturnType<typeof vi.fn>).mockReturnValue(activeProjectPath);
		const api = createProjectsApi(deps);
		// The clone itself will fail (no real git server), but we can verify
		// that resolveProjectInputPath was called with serverCwd as the base.
		await api.addProject(
			null,
			{ gitUrl: "https://example.com/repo.git", path: "my-new-proj" },
			{
				...KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_WITHOUT_CLI_ACTOR_CLAIMS_HEADER_FOR_TEST_FIXTURE,
				webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
			},
		);
		const resolveSpy = deps.resolveProjectInputPath as ReturnType<typeof vi.fn>;
		expect(resolveSpy).toHaveBeenCalledWith("my-new-proj", testCwd);
		// Crucially, it must NOT have been called with the active project path:
		expect(resolveSpy).not.toHaveBeenCalledWith("my-new-proj", activeProjectPath);
	});

	it("waits for broadcastRuntimeProjectsUpdated to finish before resolving addProject", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "projects-api-await-broadcast",
		});
		const previousHome = process.env.HOME;
		const previousLedgerRoot = process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT;
		process.env.HOME = fixture.isolatedHomeDirectoryPath;
		process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = join(
			fixture.isolatedHomeDirectoryPath,
			"ledger",
		);
		try {
			const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "broadcast-await-repo" });
			writeFileSync(join(repo.repositoryPath, "README.md"), "# test\n");
			repo.commitAllRepositoryFilesAtDate({
				message: "initial",
				authorAndCommitterIsoDate: "2026-12-09T00:00:00Z",
			});

			let resolveBroadcast!: () => void;
			let markBroadcastCalled!: () => void;
			const broadcastCalledPromise = new Promise<void>((resolve) => {
				markBroadcastCalled = resolve;
			});
			const deps = createDefaultDeps(fixture.fixtureRootDirectoryPath);
			(deps.hasGitRepository as ReturnType<typeof vi.fn>).mockReturnValue(true);
			deps.broadcastRuntimeProjectsUpdated = vi.fn(
				() =>
					new Promise<void>((resolve) => {
						markBroadcastCalled();
						resolveBroadcast = resolve;
					}),
			);

			const api = createProjectsApi(deps);
			let addResolved = false;
			const addPromise = api
				.addProject(
					null,
					{ path: repo.repositoryPath },
					{
						...KANBAN_REQUEST_ORIGIN_ACTOR_EVIDENCE_WITHOUT_CLI_ACTOR_CLAIMS_HEADER_FOR_TEST_FIXTURE,
						webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
					},
				)
				.then((result) => {
					addResolved = true;
					return result;
				});

			const firstEvent = await Promise.race([
				broadcastCalledPromise.then(() => ({ kind: "broadcast" as const })),
				addPromise.then((result) => ({ kind: "resolved_before_broadcast" as const, result })),
			]);
			expect(firstEvent).toEqual({ kind: "broadcast" });
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(addResolved).toBe(false);

			resolveBroadcast();
			const result = await addPromise;
			expect(result.ok).toBe(true);
			expect(deps.broadcastRuntimeProjectsUpdated).toHaveBeenCalledTimes(1);
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			if (previousLedgerRoot === undefined) delete process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT;
			else process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = previousLedgerRoot;
			fixture.cleanup();
		}
	});
});

describe("listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon", () => {
	it("旧 bundle 不带 input：按 30 天、全部本机项目", async () => {
		const deps = createDefaultDeps(createTestCwd());
		const result = await createProjectsApi(deps).listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon();
		expect(result.activityHorizonMs).toBe(30 * 24 * 60 * 60_000);
		expect(deps.listCrossProjectTaskSwitcherEntriesForAllProjectsWithinActivityHorizon).toHaveBeenCalledWith(
			30 * 24 * 60 * 60_000,
			{ workspaceIds: undefined, omitsEntriesWithinBroadcastActivityScope: undefined },
		);
	});

	it("「全部」时间窗不截取，并把项目过滤与广播剔除透传给工作区注册表", async () => {
		const deps = createDefaultDeps(createTestCwd());
		const result = await createProjectsApi(deps).listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon({
			activityHorizon: "all_time",
			workspaceIds: ["cline-kanban"],
			omitsEntriesWithinBroadcastActivityScope: true,
		});
		expect(result.activityHorizonMs).toBeNull();
		expect(deps.listCrossProjectTaskSwitcherEntriesForAllProjectsWithinActivityHorizon).toHaveBeenCalledWith(null, {
			workspaceIds: ["cline-kanban"],
			omitsEntriesWithinBroadcastActivityScope: true,
		});
	});
});

describe("recordTaskOpenedByUser", () => {
	it("带 incarnation 时只记录当前同号卡片", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const previousHome = process.env.HOME;
		process.env.HOME = fixture.isolatedHomeDirectoryPath;
		try {
			const repositoryPath = join(fixture.ownedIntegrationProjectsDirectoryPath, "project");
			mkdirSync(repositoryPath, { recursive: true });
			fixture.createNonBareRepositoryAtOwnedPath({ repositoryPath, initialBranchName: "main" });
			const workspace = await loadWorkspaceContext(repositoryPath);
			const board: RuntimeBoardData = {
				columns: [
					{
						id: "backlog",
						title: "Backlog",
						cards: [
							{
								id: "same-id",
								title: "Current incarnation",
								prompt: "Prompt",
								startInPlanMode: false,
								baseRef: "main",
								createdAt: 100,
								updatedAt: 100,
							},
						],
					},
					{ id: "in_progress", title: "In Progress", cards: [] },
					{ id: "review", title: "Review", cards: [] },
					{ id: "validation", title: "Validation", cards: [] },
					{ id: "trash", title: "Done", cards: [] },
				],
			};
			await saveWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, { board, sessions: {} });
			const api = createProjectsApi({ ...createDefaultDeps(repositoryPath), now: () => 12_345 });
			await expect(
				api.recordTaskOpenedByUser({
					workspaceId: workspace.workspaceId,
					taskId: "same-id",
					taskIncarnationCreatedAtEpochMs: 99,
				}),
			).resolves.toEqual({ recorded: false });
			expect(
				(await readTaskLastOpenedByUserAtByTaskId(workspace.workspaceId, { requireCompleteRead: true })).size,
			).toBe(0);
			await expect(
				api.recordTaskOpenedByUser({
					workspaceId: workspace.workspaceId,
					taskId: "same-id",
					taskIncarnationCreatedAtEpochMs: 100,
				}),
			).resolves.toEqual({ recorded: true });
			expect(
				(await readTaskLastOpenedByUserAtByTaskId(workspace.workspaceId, { requireCompleteRead: true })).get(
					"same-id",
				),
			).toBe(12_345);
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			fixture.cleanup();
		}
	});
});
