import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	enablePublicFirst,
	fetchPublicMain,
	publicDestination,
	publicMainRef,
} from "../../src/cross-device-sync/public-first";

import { getWorkspaceDirectoryPath, loadWorkspaceContext } from "../../src/state/workspace-state";
import type * as GitUtilsModule from "../../src/workspace/git-utils";
import {
	probeAndRefreshTaskCommitIntegrationProvenance,
	readObservedTaskCommitsAcrossIncarnationsByTaskId,
	readRawTaskCommitLandingSnapshotForRelationLedgerEvent,
	readSourceTaskCommitLandingReadiness,
	recordTaskWorktreeCreationCommitProvenance,
} from "../../src/workspace/task-commit-integration-provenance";
import {
	deleteTaskWorktree,
	ensureTaskWorktreeIfDoesntExist,
	getTaskWorkspacePathInfo,
	resolveTaskCwd,
} from "../../src/workspace/task-worktree";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
	type IsolatedGitTestWorkspaceFixture,
} from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

interface ControllablePromise {
	promise: Promise<void>;
	resolve: () => void;
}

const concurrentRefreshGitDelay = vi.hoisted(() => ({
	delayedRevisionRange: null as string | null,
	delayedRevisionListEntered: null as ControllablePromise | null,
	releaseDelayedRevisionList: null as ControllablePromise | null,
}));

function createControllablePromise(): ControllablePromise {
	let resolvePromise = (): void => {};
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: resolvePromise };
}

vi.mock("../../src/workspace/git-utils.js", async (importOriginal) => {
	const original = await importOriginal<typeof GitUtilsModule>();
	return {
		...original,
		runGit: async (cwd: string, args: string[], options?: GitUtilsModule.RunGitOptions) => {
			if (
				args[0] === "rev-list" &&
				args.at(-1) === concurrentRefreshGitDelay.delayedRevisionRange &&
				concurrentRefreshGitDelay.delayedRevisionListEntered !== null &&
				concurrentRefreshGitDelay.releaseDelayedRevisionList !== null
			) {
				concurrentRefreshGitDelay.delayedRevisionListEntered.resolve();
				await concurrentRefreshGitDelay.releaseDelayedRevisionList.promise;
			}
			return await original.runGit(cwd, args, options);
		},
	};
});

function expectMirroredPathBehavior(path: string): void {
	const exists = existsSync(path);
	if (process.platform === "win32") {
		if (exists) {
			expect(lstatSync(path).isSymbolicLink()).toBe(true);
		}
		return;
	}
	expect(exists).toBe(true);
	expect(lstatSync(path).isSymbolicLink()).toBe(true);
}

async function withIsolatedGitTaskWorktreeTestHome<T>(
	run: (context: {
		gitFixture: IsolatedGitTestWorkspaceFixture;
		isolatedHomeDirectoryPath: string;
		createRepository: (repositoryDirectoryName: string) => IsolatedGitTestRepository;
	}) => Promise<T>,
): Promise<T> {
	const gitFixture = createIsolatedGitTestWorkspaceFixture();
	const tempHome = join(gitFixture.fixtureRootDirectoryPath, "task-worktree-home");
	mkdirSync(tempHome);
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome;
	process.env.USERPROFILE = tempHome;
	try {
		return await run({
			gitFixture,
			isolatedHomeDirectoryPath: tempHome,
			createRepository: (repositoryDirectoryName) =>
				gitFixture.createNonBareRepository({ repositoryDirectoryName, initialBranchName: "main" }),
		});
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		gitFixture.cleanup();
	}
}

describe.sequential("task-worktree integration", () => {
	it("Remote-first 从固定远端创建，不带入本机分叉、脏文件，离线只认已核实的缓存", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository, gitFixture }) => {
			vi.stubEnv("KANBAN_CROSS_DEVICE_AUTO_REFRESH_DISABLED", "0");
			vi.stubEnv(
				"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
				join(gitFixture.fixtureRootDirectoryPath, "ledger"),
			);
			try {
				const repo = createRepository("remote-base");
				const cwd = repo.repositoryPath;
				const origin = gitFixture.createBareRepository({ repositoryDirectoryName: "origin.git" });
				advanceBaseRef(repo, "base");
				repo.runGit(["remote", "add", "origin", origin.repositoryPath]);
				repo.runGit(["checkout", "-b", "writer"]);
				advanceBaseRef(repo, "public");
				const tip = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
				repo.runGit(["push", "origin", "HEAD:refs/heads/main"]);
				repo.runGit(["checkout", "main"]);
				advanceBaseRef(repo, "local");
				writeFileSync(join(cwd, "local"), "dirty");
				await enablePublicFirst(cwd, (await publicDestination(cwd)).fingerprint);
				const first = await ensureTaskWorktreeIfDoesntExist({ cwd, taskId: "first", baseRef: "main" });
				expect(first).toMatchObject({ ok: true, baseCommit: tip, baseRef: "main" });
				expect(readFileSync(join(cwd, "local"), "utf8")).toBe("dirty");
				expect(existsSync(join(first.path ?? "", "local"))).toBe(false);
				vi.stubEnv("KANBAN_CROSS_DEVICE_AUTO_REFRESH_DISABLED", "1");
				const cached = await ensureTaskWorktreeIfDoesntExist({ cwd, taskId: "cached", baseRef: "main" });
				expect(cached).toMatchObject({ ok: true, baseCommit: tip, warning: expect.stringContaining("缓存") });
				const alternate = await ensureTaskWorktreeIfDoesntExist({ cwd, taskId: "explicit", baseRef: "writer" });
				expect(alternate).toMatchObject({ ok: true, baseCommit: tip, baseRef: "writer" });
				repo.runGit(["remote", "rename", "origin", "renamed"]);
				expect(await ensureTaskWorktreeIfDoesntExist({ cwd, taskId: "renamed", baseRef: "main" })).toMatchObject({
					ok: false,
					error: expect.stringContaining("origin"),
				});
				const empty = createRepository("without-cache");
				advanceBaseRef(empty, "only-here");
				empty.runGit(["remote", "add", "origin", origin.repositoryPath]);
				await enablePublicFirst(empty.repositoryPath, (await publicDestination(empty.repositoryPath)).fingerprint);
				expect(
					await ensureTaskWorktreeIfDoesntExist({ cwd: empty.repositoryPath, taskId: "missing", baseRef: "main" }),
				).toMatchObject({ ok: false, error: expect.stringContaining("缓存") });
			} finally {
				vi.unstubAllEnvs();
			}
		});
	}, 30000);

	async function createTaskWorktreeForProvenanceTest(
		createRepository: (repositoryDirectoryName: string) => IsolatedGitTestRepository,
		taskId: string,
	): Promise<{ repository: IsolatedGitTestRepository; repoPath: string; worktreePath: string }> {
		const repository = createRepository(`${taskId}-repository`);
		const repoPath = repository.repositoryPath;
		writeFileSync(join(repoPath, "README.md"), "initial\n", "utf8");
		repository.runGit(["add", "README.md"]);
		repository.runGit(["commit", "-m", "initial"]);
		const ensured = await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId, baseRef: "main" });
		expect(ensured.ok).toBe(true);
		if (!ensured.ok || !ensured.path) {
			throw new Error("Task worktree was not created");
		}
		return { repository, repoPath, worktreePath: ensured.path };
	}

	function advanceBaseRef(repository: IsolatedGitTestRepository, fileName: string): void {
		writeFileSync(join(repository.repositoryPath, fileName), `${fileName}\n`, "utf8");
		repository.runGit(["add", fileName]);
		repository.runGit(["commit", "-m", `advance base ${fileName}`]);
	}

	it("复制来源后只追踪新任务提交，来源 squash 落地和删除工作树后仍可证明归属", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("copied-task-commit-ownership-repository");
			const repoPath = repository.repositoryPath;
			writeFileSync(join(repoPath, "initial.txt"), "base\n");
			const baseCommit = repository.commitAllRepositoryFilesAtDate({
				message: "初始版本",
				authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
			});
			const source = repository.createLinkedWorktree({
				worktreeDirectoryName: "source-task-before-landing",
				branchName: "source-task",
			});
			for (const fileName of ["source-first.txt", "source-second.txt"]) {
				writeFileSync(join(source.worktreePath, fileName), `${fileName}\n`);
				repository.runGit(["add", fileName], { workingDirectoryPath: source.worktreePath });
				repository.runGit(["commit", "-m", "来源独有提交"], { workingDirectoryPath: source.worktreePath });
			}
			const sourceHead = repository.runGit(["rev-parse", "source-task"]).stdout.trim();
			const { worktreePath } = repository.createLinkedWorktree({
				worktreeDirectoryName: "copied-independent-task",
				branchName: "copied-independent-task",
				startPoint: sourceHead,
			});
			const taskId = "copied-independent-task";
			const { workspaceId } = await loadWorkspaceContext(repoPath);
			const creationProvenanceInput = {
				workspaceId,
				taskId,
				baseRef: "main",
				initialBaseCommit: sourceHead,
				baseRefCommitHistoryProbeFloorCommit: baseCommit,
			};
			await recordTaskWorktreeCreationCommitProvenance(creationProvenanceInput);
			const probeInput = { workspaceId, taskId, repoPath, worktreePath, baseRef: "main", worktreeExists: true };
			expect(await probeAndRefreshTaskCommitIntegrationProvenance(probeInput)).toMatchObject({
				taskCommitIntegrationTrackingStatus: "complete",
				taskCommitsIntegratedIntoBaseRef: 0,
			});
			expect((await readObservedTaskCommitsAcrossIncarnationsByTaskId(workspaceId)).get(taskId)).toEqual([]);

			writeFileSync(join(worktreePath, "independent-change.txt"), "新任务独有成果\n");
			repository.runGit(["add", "independent-change.txt"], { workingDirectoryPath: worktreePath });
			repository.runGit(["commit", "-m", "新任务独有提交"], { workingDirectoryPath: worktreePath });
			const taskCommit = repository
				.runGit(["rev-parse", "HEAD"], { workingDirectoryPath: worktreePath })
				.stdout.trim();
			expect(await probeAndRefreshTaskCommitIntegrationProvenance(probeInput)).toMatchObject({
				taskCommitIntegrationTrackingStatus: "complete",
				taskCommitsIntegratedIntoBaseRef: 0,
			});
			const ownedCommitShas = async () =>
				(await readObservedTaskCommitsAcrossIncarnationsByTaskId(workspaceId))
					.get(taskId)
					?.map((commit) => commit.commitSha);
			expect(await ownedCommitShas()).toEqual([taskCommit]);
			const readinessInput = { workspaceId, taskId, repoPath, localBaseRef: "main" };
			expect(await readSourceTaskCommitLandingReadiness(readinessInput)).toBe(false);

			repository.runGit(["merge", "--squash", "source-task"]);
			repository.runGit(["commit", "-m", "来源合并为一个提交"]);
			repository.runGit(["merge-base", "--is-ancestor", sourceHead, "main"], { expectedExitCodes: [1] });
			expect(await probeAndRefreshTaskCommitIntegrationProvenance(probeInput)).toMatchObject({
				taskCommitIntegrationTrackingStatus: "complete",
				taskCommitsIntegratedIntoBaseRef: 0,
			});
			expect(await ownedCommitShas()).toEqual([taskCommit]);
			expect(await readSourceTaskCommitLandingReadiness(readinessInput)).toBe(false);

			// 删除后仍须用原有持久快照识别新任务的 patch 等价落地，不能要求来源 HEAD 成为 main 祖先。
			rmSync(worktreePath, { recursive: true });
			repository.runGit(["cherry-pick", taskCommit]);
			expect(
				await probeAndRefreshTaskCommitIntegrationProvenance({ ...probeInput, worktreeExists: false }),
			).toMatchObject({
				taskCommitIntegrationTrackingStatus: "complete",
				taskCommitsIntegratedIntoBaseRef: 1,
				observationSource: "persisted_final_snapshot",
			});
			expect(await ownedCommitShas()).toEqual([taskCommit]);
			expect(
				(
					await readRawTaskCommitLandingSnapshotForRelationLedgerEvent(workspaceId, taskId)
				).taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead?.map((commit) => commit.commitSha),
			).toEqual([taskCommit]);
			expect(await readSourceTaskCommitLandingReadiness(readinessInput)).toBe(true);
		});
	});

	async function probeTaskCommitIntegration(input: { repoPath: string; worktreePath: string; taskId: string }) {
		const workspaceContext = await loadWorkspaceContext(input.repoPath);
		return await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId: workspaceContext.workspaceId,
			taskId: input.taskId,
			repoPath: input.repoPath,
			worktreePath: input.worktreePath,
			baseRef: "main",
			worktreeExists: true,
			observedAt: 0,
		});
	}

	it("proves zero integrated task commits when the worktree only fast-forwarded base since creation", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const taskId = "task-pure-base-fast-forward";
			const { repository, repoPath, worktreePath } = await createTaskWorktreeForProvenanceTest(
				createRepository,
				taskId,
			);

			advanceBaseRef(repository, "base-change-one.txt");
			repository.runGit(["merge", "--ff-only", "main"], { workingDirectoryPath: worktreePath });
			expect(await probeTaskCommitIntegration({ repoPath, worktreePath, taskId })).toMatchObject({
				commitsAheadOfBaseRef: 0,
				commitsBehindBaseRef: 0,
				taskCommitsIntegratedIntoBaseRef: 0,
				taskCommitIntegrationTrackingStatus: "complete",
			});

			// base 再前进一次、worktree 再 FF 一次，且带未提交改动：仍然是可证明的 0。
			advanceBaseRef(repository, "base-change-two.txt");
			repository.runGit(["merge", "--ff-only", "main"], { workingDirectoryPath: worktreePath });
			writeFileSync(join(worktreePath, "uncommitted-task-change.txt"), "wip\n", "utf8");
			expect(await probeTaskCommitIntegration({ repoPath, worktreePath, taskId })).toMatchObject({
				commitsAheadOfBaseRef: 0,
				commitsBehindBaseRef: 0,
				taskCommitsIntegratedIntoBaseRef: 0,
				taskCommitIntegrationTrackingStatus: "complete",
			});
		});
	});

	it("首次探测补采已合回的任务提交，并排除之后快进吸收的 base 提交", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const taskId = "task-unobserved-handback";
			const { repository, repoPath, worktreePath } = await createTaskWorktreeForProvenanceTest(
				createRepository,
				taskId,
			);

			writeFileSync(join(worktreePath, "task-change.txt"), "task change\n", "utf8");
			repository.runGit(["add", "task-change.txt"], { workingDirectoryPath: worktreePath });
			repository.runGit(["commit", "-m", "task change"], { workingDirectoryPath: worktreePath });
			const taskCommit = repository
				.runGit(["rev-parse", "HEAD"], { workingDirectoryPath: worktreePath })
				.stdout.trim();
			repository.runGit(["merge", "--ff-only", taskCommit]);
			advanceBaseRef(repository, "base-change-after-handback.txt");
			repository.runGit(["merge", "--ff-only", "main"], { workingDirectoryPath: worktreePath });

			expect(await probeTaskCommitIntegration({ repoPath, worktreePath, taskId })).toMatchObject({
				commitsAheadOfBaseRef: 0,
				commitsBehindBaseRef: 0,
				taskCommitsIntegratedIntoBaseRef: 1,
				taskCommitIntegrationTrackingStatus: "complete",
			});
		});
	});

	it.each([false, true])(
		"Remote-first 旧卡本机集成的历史计数不能代替远端证明（恢复工作树 %s）",
		async (restore) => {
			await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository, gitFixture }) => {
				const taskId = "prior-local";
				const { repository, repoPath, worktreePath } = await createTaskWorktreeForProvenanceTest(
					createRepository,
					taskId,
				);
				const origin = gitFixture.createBareRepository({ repositoryDirectoryName: "public.git" });
				repository.runGit(["remote", "add", "origin", origin.repositoryPath]);
				repository.runGit(["push", "origin", "main"]);
				writeFileSync(join(worktreePath, "task"), "task");
				const head = repository.commitAllRepositoryFilesAtDate({
					workingDirectoryPath: worktreePath,
					message: "task",
					authorAndCommitterIsoDate: "2026-12-17T00:00:00Z",
				});
				const probe = () => probeTaskCommitIntegration({ repoPath, worktreePath, taskId });
				await probe();
				repository.runGit(["merge", "--ff-only", head]);
				expect((await probe()).taskCommitsIntegratedIntoBaseRef).toBe(1);
				await enablePublicFirst(repoPath, (await publicDestination(repoPath)).fingerprint);
				const ref = await publicMainRef(repoPath);
				if (!ref) throw new Error("missing ref");
				await fetchPublicMain(repoPath, ref);
				if (restore) {
					writeFileSync(join(worktreePath, "task"), "dirty");
					expect(await deleteTaskWorktree({ repoPath, taskId })).toMatchObject({ ok: true, removed: true });
					expect(await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId, baseRef: "main" })).toMatchObject({
						ok: true,
						baseCommit: head,
					});
				}
				expect((await probe()).taskCommitsIntegratedIntoBaseRef).toBe(0);
				repository.runGit(["push", "origin", "main"]);
				await fetchPublicMain(repoPath, ref);
				expect((await probe()).taskCommitsIntegratedIntoBaseRef).toBe(1);
			});
		},
		30000,
	);

	it("切换到另一 SHA 且归属证据不足时保持未知", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const taskId = "task-checkout-to-base";
			const { repository, repoPath, worktreePath } = await createTaskWorktreeForProvenanceTest(
				createRepository,
				taskId,
			);

			advanceBaseRef(repository, "base-change.txt");
			repository.runGit(["checkout", "--detach", "main"], { workingDirectoryPath: worktreePath });

			expect(await probeTaskCommitIntegration({ repoPath, worktreePath, taskId })).toMatchObject({
				taskCommitsIntegratedIntoBaseRef: null,
				taskCommitIntegrationTrackingStatus: "task_commit_ownership_history_incomplete",
			});
		});
	});

	it("keeps live integrated counts and persisted observations monotonic when an older refresh finishes last", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("task-commit-provenance-concurrent-refresh-repository");
			const repoPath = repository.repositoryPath;
			writeFileSync(join(repoPath, "README.md"), "initial\n", "utf8");
			repository.runGit(["add", "README.md"]);
			repository.runGit(["commit", "-m", "initial"]);
			const initialBaseCommit = repository.runGit(["rev-parse", "HEAD"]).stdout.trim();

			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-concurrent-live-refresh",
				baseRef: "main",
			});
			expect(ensured.ok).toBe(true);
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}
			writeFileSync(join(ensured.path, "task-change.txt"), "task change\n", "utf8");
			repository.runGit(["add", "task-change.txt"], { workingDirectoryPath: ensured.path });
			repository.runGit(["commit", "-m", "task change"], { workingDirectoryPath: ensured.path });
			const taskCommit = repository
				.runGit(["rev-parse", "HEAD"], {
					workingDirectoryPath: ensured.path,
				})
				.stdout.trim();
			const workspaceContext = await loadWorkspaceContext(repoPath);

			await probeAndRefreshTaskCommitIntegrationProvenance({
				workspaceId: workspaceContext.workspaceId,
				taskId: "task-concurrent-live-refresh",
				repoPath,
				worktreePath: ensured.path,
				baseRef: "main",
				worktreeExists: true,
				observedAt: 0,
			});

			writeFileSync(join(repoPath, "stale-base-history.txt"), "stale\n", "utf8");
			repository.runGit(["add", "stale-base-history.txt"]);
			repository.runGit(["commit", "-m", "stale base history"]);
			const staleBaseTipCommit = repository.runGit(["rev-parse", "HEAD"]).stdout.trim();
			repository.runGit(["branch", "stale-base-history", staleBaseTipCommit]);
			repository.runGit(["reset", "--hard", initialBaseCommit]);
			repository.runGit(["cherry-pick", taskCommit]);
			const currentBaseTipCommit = repository.runGit(["rev-parse", "HEAD"]).stdout.trim();
			repository.runGit(["reset", "--hard", staleBaseTipCommit]);

			concurrentRefreshGitDelay.delayedRevisionRange = `${initialBaseCommit}..${staleBaseTipCommit}`;
			concurrentRefreshGitDelay.delayedRevisionListEntered = createControllablePromise();
			concurrentRefreshGitDelay.releaseDelayedRevisionList = createControllablePromise();
			try {
				const staleRefresh = probeAndRefreshTaskCommitIntegrationProvenance({
					workspaceId: workspaceContext.workspaceId,
					taskId: "task-concurrent-live-refresh",
					repoPath,
					worktreePath: ensured.path,
					baseRef: "main",
					worktreeExists: true,
					observedAt: 1_000,
				});
				await concurrentRefreshGitDelay.delayedRevisionListEntered.promise;
				repository.runGit(["reset", "--hard", currentBaseTipCommit]);
				const currentResult = await probeAndRefreshTaskCommitIntegrationProvenance({
					workspaceId: workspaceContext.workspaceId,
					taskId: "task-concurrent-live-refresh",
					repoPath,
					worktreePath: ensured.path,
					baseRef: "main",
					worktreeExists: true,
					observedAt: 2_000,
				});
				concurrentRefreshGitDelay.releaseDelayedRevisionList.resolve();
				const staleResult = await staleRefresh;

				expect(currentResult.taskCommitsIntegratedIntoBaseRef).toBe(1);
				expect(staleResult.taskCommitsIntegratedIntoBaseRef).toBe(1);
				expect(staleResult.observedAt).toBe(2_000);
			} finally {
				concurrentRefreshGitDelay.releaseDelayedRevisionList.resolve();
				concurrentRefreshGitDelay.delayedRevisionRange = null;
				concurrentRefreshGitDelay.delayedRevisionListEntered = null;
				concurrentRefreshGitDelay.releaseDelayedRevisionList = null;
			}

			const persisted = await probeAndRefreshTaskCommitIntegrationProvenance({
				workspaceId: workspaceContext.workspaceId,
				taskId: "task-concurrent-live-refresh",
				repoPath,
				worktreePath: ensured.path,
				baseRef: "main",
				worktreeExists: false,
				knownBaseRefTipCommit: null,
			});
			expect(persisted.taskCommitsIntegratedIntoBaseRef).toBe(1);
			expect(persisted.observedAt).toBe(2_000);
		});
	});

	it("tracks patch-equivalent task commits integrated into base and preserves the final snapshot after worktree deletion", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("task-commit-integration-provenance-repository");
			const repoPath = repository.repositoryPath;
			writeFileSync(join(repoPath, "README.md"), "initial\n", "utf8");
			repository.runGit(["add", "README.md"]);
			repository.runGit(["commit", "-m", "initial"]);

			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-integrated-count",
				baseRef: "main",
			});
			expect(ensured.ok).toBe(true);
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}
			writeFileSync(join(ensured.path, "task-change.txt"), "task change\n", "utf8");
			repository.runGit(["add", "task-change.txt"], { workingDirectoryPath: ensured.path });
			repository.runGit(["commit", "-m", "task change"], { workingDirectoryPath: ensured.path });
			const taskCommitSha = repository
				.runGit(["rev-parse", "HEAD"], {
					workingDirectoryPath: ensured.path,
				})
				.stdout.trim();
			const workspaceContext = await loadWorkspaceContext(repoPath);

			const beforeHandback = await probeAndRefreshTaskCommitIntegrationProvenance({
				workspaceId: workspaceContext.workspaceId,
				taskId: "task-integrated-count",
				repoPath,
				worktreePath: ensured.path,
				baseRef: "main",
				worktreeExists: true,
			});
			expect(beforeHandback).toMatchObject({
				commitsAheadOfBaseRef: 1,
				taskCommitsIntegratedIntoBaseRef: 0,
				taskCommitIntegrationTrackingStatus: "complete",
			});

			writeFileSync(join(repoPath, "base-change.txt"), "base change\n", "utf8");
			repository.runGit(["add", "base-change.txt"]);
			repository.runGit(["commit", "-m", "advance base"]);
			await deleteTaskWorktree({ repoPath, taskId: "task-integrated-count" });
			repository.runGit(["cherry-pick", taskCommitSha]);
			const afterDeletion = await probeAndRefreshTaskCommitIntegrationProvenance({
				workspaceId: workspaceContext.workspaceId,
				taskId: "task-integrated-count",
				repoPath,
				worktreePath: ensured.path,
				baseRef: "main",
				worktreeExists: false,
			});
			expect(afterDeletion).toMatchObject({
				taskCommitsIntegratedIntoBaseRef: 1,
				taskCommitIntegrationTrackingStatus: "complete",
				observationSource: "persisted_final_snapshot",
			});
		});
	});

	it("persists the non-merge task commits reachable from the last known HEAD at every probe (dd2db 1a landing data preservation)", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("task-commit-reachable-set-repository");
			const repoPath = repository.repositoryPath;
			writeFileSync(join(repoPath, "README.md"), "initial\n", "utf8");
			repository.runGit(["add", "README.md"]);
			repository.runGit(["commit", "-m", "initial"]);
			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-reachable-set",
				baseRef: "main",
			});
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}
			const worktreePath = ensured.path;
			writeFileSync(join(worktreePath, "task-change.txt"), "task change\n", "utf8");
			repository.runGit(["add", "task-change.txt"], { workingDirectoryPath: worktreePath });
			repository.runGit(["commit", "-m", "task change"], { workingDirectoryPath: worktreePath });
			const taskCommitSha = repository
				.runGit(["rev-parse", "HEAD"], { workingDirectoryPath: worktreePath })
				.stdout.trim();
			repository.runGit(["checkout", "-b", "side-branch-for-merge", "HEAD~1"], {
				workingDirectoryPath: worktreePath,
			});
			writeFileSync(join(worktreePath, "side-change.txt"), "side change\n", "utf8");
			repository.runGit(["add", "side-change.txt"], { workingDirectoryPath: worktreePath });
			repository.runGit(["commit", "-m", "side change"], { workingDirectoryPath: worktreePath });
			const sideCommitSha = repository
				.runGit(["rev-parse", "HEAD"], { workingDirectoryPath: worktreePath })
				.stdout.trim();
			repository.runGit(["checkout", "--detach", taskCommitSha], { workingDirectoryPath: worktreePath });
			repository.runGit(["merge", "--no-ff", "-m", "merge side branch", "side-branch-for-merge"], {
				workingDirectoryPath: worktreePath,
			});
			const workspaceContext = await loadWorkspaceContext(repoPath);

			await probeAndRefreshTaskCommitIntegrationProvenance({
				workspaceId: workspaceContext.workspaceId,
				taskId: "task-reachable-set",
				repoPath,
				worktreePath,
				baseRef: "main",
				worktreeExists: true,
			});

			const persisted = JSON.parse(
				readFileSync(
					join(getWorkspaceDirectoryPath(workspaceContext.workspaceId), "task-commit-integration-provenance.json"),
					"utf8",
				),
			) as {
				tasks: Record<
					string,
					{
						lastWorkspaceGitSnapshot: {
							taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead?: {
								commitSha: string;
								stablePatchId: string | null;
							}[];
						};
					}
				>;
			};
			const reachable =
				persisted.tasks["task-reachable-set"]?.lastWorkspaceGitSnapshot
					.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead ?? [];
			expect(reachable.map((commit) => commit.commitSha).sort()).toEqual([sideCommitSha, taskCommitSha].sort());
			expect(reachable.every((commit) => typeof commit.stablePatchId === "string")).toBe(true);
		});
	});

	it("returns a friendly error when the repository has no initial commit", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("unborn-repository");
			const repoPath = repository.repositoryPath;

			const currentBranch = repository.runGit(["symbolic-ref", "--short", "HEAD"]).stdout.trim();
			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-no-initial-commit",
				baseRef: currentBranch,
			});

			expect(ensured.ok).toBe(false);
			expect(ensured.error).toContain("does not have an initial commit yet");
			expect(ensured.error).toContain(`base ref "${currentBranch}"`);
		});
	});

	it("keeps symlinked ignored paths ignored in task worktrees", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("ignored-paths-repository");
			const repoPath = repository.repositoryPath;

			writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
			mkdirSync(join(repoPath, ".husky", "_"), { recursive: true });
			writeFileSync(join(repoPath, ".husky", "pre-commit"), "#!/bin/sh\nexit 0\n", "utf8");
			writeFileSync(join(repoPath, ".husky", "_", ".gitignore"), "*\n", "utf8");
			writeFileSync(join(repoPath, ".husky", "_", "pre-commit"), "#!/bin/sh\nexit 0\n", "utf8");

			repository.runGit(["add", "README.md", ".husky/pre-commit"]);
			repository.runGit(["commit", "-m", "init"]);

			const ignoredPaths = repository
				.runGit(["ls-files", "--others", "--ignored", "--exclude-per-directory=.gitignore", "--directory"])
				.stdout.trim();
			expect(ignoredPaths).toContain(".husky/_/");

			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-1",
				baseRef: "HEAD",
			});
			expect(ensured.ok).toBe(true);
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}

			const huskyIgnoredPath = join(ensured.path, ".husky", "_");
			expectMirroredPathBehavior(huskyIgnoredPath);
			expect(
				repository
					.runGit(["status", "--porcelain", "--", ".husky/_"], {
						workingDirectoryPath: ensured.path,
					})
					.stdout.trim(),
			).toBe("");
			if (existsSync(huskyIgnoredPath)) {
				expect(
					repository.runGit(["check-ignore", "-v", ".husky/_"], {
						workingDirectoryPath: ensured.path,
					}).stdout,
				).toContain("info/exclude");
			}

			const ensuredAgain = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-1",
				baseRef: "HEAD",
			});
			expect(ensuredAgain.ok).toBe(true);
			expect(
				repository
					.runGit(["status", "--porcelain", "--", ".husky/_"], {
						workingDirectoryPath: ensured.path,
					})
					.stdout.trim(),
			).toBe("");
			expectMirroredPathBehavior(huskyIgnoredPath);
		});
	});

	it.each(["/web-ui/dist/", "/web-ui/dist/*"])(
		"新建和补链跳过两处 dist，保留旧链接和共享依赖（%s）",
		async (webIgnore) => {
			await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
				const repository = createRepository("isolated-build-outputs");
				const cwd = repository.repositoryPath;
				writeFileSync(join(cwd, ".gitignore"), `/dist/\n${webIgnore}\nnode_modules\ndist-extra\n`);
				writeFileSync(
					join(cwd, "package.json"),
					JSON.stringify({ name: "kanban", bin: { kanban: "dist/cli.js" } }),
				);
				mkdirSync(join(cwd, "web-ui"));
				writeFileSync(join(cwd, "web-ui/index.html"), "source");
				repository.runGit(["add", ".gitignore", "package.json", "web-ui/index.html"]);
				repository.runGit(["commit", "-m", "init"]);
				for (const path of ["dist", "web-ui/dist/assets", "node_modules", "web-ui/node_modules", "dist-extra"]) {
					mkdirSync(join(cwd, path), { recursive: true });
					writeFileSync(join(cwd, path, "file"), "main");
				}
				const ensure = async () => {
					const result = await ensureTaskWorktreeIfDoesntExist({ cwd, taskId: "build-test", baseRef: "HEAD" });
					if (!result.ok || !result.path) throw new Error("Task worktree was not created");
					return result.path;
				};
				const root = await ensure();
				// 主仓清单改动时，仍需按已检出的任务清单决定是否补链。
				writeFileSync(join(cwd, "package.json"), '{"name":"other"}');
				await ensure();
				for (const path of ["dist", "web-ui/dist"]) {
					expect(lstatSync(join(root, path), { throwIfNoEntry: false })).toBeUndefined();
				}
				for (const path of ["node_modules", "web-ui/node_modules", "dist-extra"]) {
					expectMirroredPathBehavior(join(root, path));
				}
				symlinkSync(join(cwd, "dist"), join(root, "dist"), "dir");
				const web = join(root, "web-ui/dist");
				if (webIgnore.endsWith("/")) {
					symlinkSync(join(cwd, "web-ui/dist"), web, "dir");
				} else {
					mkdirSync(web);
					writeFileSync(join(web, "local"), "private");
				}
				await ensure();
				expect(lstatSync(join(root, "dist")).isSymbolicLink()).toBe(true);
				if (webIgnore.endsWith("/")) {
					expect(lstatSync(web).isSymbolicLink()).toBe(true);
				} else {
					expect(readFileSync(join(web, "local"), "utf8")).toBe("private");
					expect(existsSync(join(web, "assets"))).toBe(false);
				}
				expect(readFileSync(join(cwd, "dist/file"), "utf8")).toBe("main");
				expect(repository.runGit(["status", "--porcelain"], { workingDirectoryPath: root }).stdout.trim()).toBe("");
			});
		},
	);

	it("其他项目仍可映射同名 dist 与整棵忽略的 web-ui", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repo = createRepository("other-project");
			const cwd = repo.repositoryPath;
			writeFileSync(join(cwd, ".gitignore"), "/dist/\n/web-ui/\n");
			writeFileSync(join(cwd, "package.json"), '{"name":"other"}');
			repo.runGit(["add", ".gitignore", "package.json"]);
			repo.runGit(["commit", "-m", "init"]);
			for (const path of ["dist", "web-ui"]) {
				mkdirSync(join(cwd, path));
				writeFileSync(join(cwd, path, "local"), "fixture");
			}
			const result = await ensureTaskWorktreeIfDoesntExist({ cwd, taskId: "other", baseRef: "HEAD" });
			if (!result.ok || !result.path) throw new Error("Task worktree was not created");
			expectMirroredPathBehavior(join(result.path, "dist"));
			expectMirroredPathBehavior(join(result.path, "web-ui"));

			// 主检出识别为 Kanban 后，旧基线即使忽略整个 web-ui 也不能间接共享产物。
			writeFileSync(join(cwd, "package.json"), '{"name":"kanban","bin":{"kanban":"./dist/cli.js"}}');
			mkdirSync(join(cwd, "web-ui/dist"));
			writeFileSync(join(cwd, "web-ui/dist/index.html"), "main");
			const task = await ensureTaskWorktreeIfDoesntExist({ cwd, taskId: "kanban", baseRef: "HEAD" });
			if (!task.ok || !task.path) throw new Error("Task worktree was not created");
			for (const path of ["dist", "web-ui"]) {
				expect(lstatSync(join(task.path, path), { throwIfNoEntry: false })).toBeUndefined();
			}
			expect((await ensureTaskWorktreeIfDoesntExist({ cwd, taskId: "other", baseRef: "HEAD" })).ok).toBe(true);
			expectMirroredPathBehavior(join(result.path, "web-ui"));
			expect(repo.runGit(["status", "--porcelain"], { workingDirectoryPath: result.path }).stdout.trim()).toBe("");
		});
	});

	it("keeps symlinked directory-only ignored paths ignored in task worktrees", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("directory-only-ignored-paths-repository");
			const repoPath = repository.repositoryPath;

			writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
			writeFileSync(join(repoPath, ".gitignore"), "/.next/\n/node_modules/\n", "utf8");
			mkdirSync(join(repoPath, ".next"), { recursive: true });
			mkdirSync(join(repoPath, "node_modules"), { recursive: true });
			writeFileSync(join(repoPath, ".next", "BUILD_ID"), "build\n", "utf8");
			writeFileSync(join(repoPath, "node_modules", "package.json"), '{\n  "name": "fixture"\n}\n', "utf8");

			repository.runGit(["add", "README.md", ".gitignore"]);
			repository.runGit(["commit", "-m", "init"]);

			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-2",
				baseRef: "HEAD",
			});
			expect(ensured.ok).toBe(true);
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}

			const nextPath = join(ensured.path, ".next");
			const nodeModulesPath = join(ensured.path, "node_modules");
			expectMirroredPathBehavior(nextPath);
			expectMirroredPathBehavior(nodeModulesPath);
			expect(
				repository
					.runGit(["status", "--porcelain", "--", ".next"], {
						workingDirectoryPath: ensured.path,
					})
					.stdout.trim(),
			).toBe("");
			expect(
				repository
					.runGit(["status", "--porcelain", "--", "node_modules"], {
						workingDirectoryPath: ensured.path,
					})
					.stdout.trim(),
			).toBe("");
			if (existsSync(nextPath)) {
				expect(
					repository.runGit(["check-ignore", "-v", ".next"], {
						workingDirectoryPath: ensured.path,
					}).stdout,
				).toContain("info/exclude");
			}
			if (existsSync(nodeModulesPath)) {
				expect(
					repository.runGit(["check-ignore", "-v", "node_modules"], {
						workingDirectoryPath: ensured.path,
					}).stdout,
				).toContain("info/exclude");
			}
		});
	});

	it("skips symlinking root node_modules for root Next apps without a next config file", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("root-next-turbopack-repository");
			const repoPath = repository.repositoryPath;

			writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
			writeFileSync(
				join(repoPath, "package.json"),
				'{\n  "dependencies": {\n    "next": "15.0.0"\n  },\n  "scripts": {\n    "dev": "next dev"\n  }\n}\n',
				"utf8",
			);
			writeFileSync(join(repoPath, ".gitignore"), "/.next/\n/node_modules/\n", "utf8");
			mkdirSync(join(repoPath, ".next"), { recursive: true });
			mkdirSync(join(repoPath, "node_modules"), { recursive: true });
			writeFileSync(join(repoPath, ".next", "BUILD_ID"), "build\n", "utf8");
			writeFileSync(join(repoPath, "node_modules", "package.json"), '{\n  "name": "fixture"\n}\n', "utf8");

			repository.runGit(["add", "README.md", "package.json", ".gitignore"]);
			repository.runGit(["commit", "-m", "init"]);

			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-root-turbopack",
				baseRef: "HEAD",
			});
			expect(ensured.ok).toBe(true);
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}

			const nextPath = join(ensured.path, ".next");
			const nodeModulesPath = join(ensured.path, "node_modules");
			expectMirroredPathBehavior(nextPath);
			expect(existsSync(nodeModulesPath)).toBe(false);
			expect(
				repository
					.runGit(["status", "--porcelain", "--", ".next"], {
						workingDirectoryPath: ensured.path,
					})
					.stdout.trim(),
			).toBe("");
			expect(
				repository
					.runGit(["status", "--porcelain", "--", "node_modules"], {
						workingDirectoryPath: ensured.path,
					})
					.stdout.trim(),
			).toBe("");
		});
	});

	it("skips only nested Turbopack app node_modules while keeping root node_modules symlinked", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("nested-turbopack-repository");
			const repoPath = repository.repositoryPath;
			const appPath = join(repoPath, "apps", "web");
			mkdirSync(appPath, { recursive: true });

			writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
			writeFileSync(join(repoPath, "package.json"), '{\n  "private": true\n}\n', "utf8");
			writeFileSync(
				join(appPath, "package.json"),
				'{\n  "dependencies": {\n    "next": "15.0.0"\n  },\n  "scripts": {\n    "dev": "next dev --turbopack"\n  }\n}\n',
				"utf8",
			);
			writeFileSync(join(repoPath, ".gitignore"), "/node_modules/\n/apps/web/node_modules/\n", "utf8");
			mkdirSync(join(repoPath, "node_modules"), { recursive: true });
			mkdirSync(join(appPath, "node_modules"), { recursive: true });
			writeFileSync(join(repoPath, "node_modules", "package.json"), '{\n  "name": "root-fixture"\n}\n', "utf8");
			writeFileSync(join(appPath, "node_modules", "package.json"), '{\n  "name": "app-fixture"\n}\n', "utf8");

			repository.runGit(["add", "README.md", "package.json", "apps/web/package.json", ".gitignore"]);
			repository.runGit(["commit", "-m", "init"]);

			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-nested-turbopack",
				baseRef: "HEAD",
			});
			expect(ensured.ok).toBe(true);
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}

			const rootNodeModulesPath = join(ensured.path, "node_modules");
			const appNodeModulesPath = join(ensured.path, "apps", "web", "node_modules");
			expectMirroredPathBehavior(rootNodeModulesPath);
			expect(existsSync(appNodeModulesPath)).toBe(false);
			expect(
				repository
					.runGit(["status", "--porcelain", "--", "node_modules"], {
						workingDirectoryPath: ensured.path,
					})
					.stdout.trim(),
			).toBe("");
			expect(
				repository
					.runGit(["status", "--porcelain", "--", "apps/web/node_modules"], {
						workingDirectoryPath: ensured.path,
					})
					.stdout.trim(),
			).toBe("");
			if (existsSync(rootNodeModulesPath)) {
				expect(
					repository.runGit(["check-ignore", "-v", "node_modules"], {
						workingDirectoryPath: ensured.path,
					}).stdout,
				).toContain("info/exclude");
			}
		});
	});

	it("restores a trashed task patch onto the saved commit", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository, isolatedHomeDirectoryPath }) => {
			const repository = createRepository("trashed-task-restore-repository");
			const repoPath = repository.repositoryPath;

			writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
			writeFileSync(join(repoPath, "tracked.txt"), "base\n", "utf8");
			repository.runGit(["add", "README.md", "tracked.txt"]);
			repository.runGit(["commit", "-m", "init"]);

			const taskId = `task-restore-${Date.now()}`;
			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId,
				baseRef: "HEAD",
			});
			expect(ensured.ok).toBe(true);
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}

			const createdCommit = repository
				.runGit(["rev-parse", "HEAD"], { workingDirectoryPath: ensured.path })
				.stdout.trim();
			writeFileSync(join(ensured.path, "tracked.txt"), "base\nlocal change\n", "utf8");
			writeFileSync(join(ensured.path, "notes.txt"), "untracked\n", "utf8");

			const deleted = await deleteTaskWorktree({
				repoPath,
				taskId,
			});
			expect(deleted.ok).toBe(true);
			expect(deleted.removed).toBe(true);

			const patchPath = join(
				isolatedHomeDirectoryPath,
				".cline",
				"kanban",
				"trashed-task-patches",
				`${taskId}.${createdCommit}.patch`,
			);
			expect(existsSync(patchPath)).toBe(true);
			expect(readFileSync(patchPath, "utf8")).toContain("tracked.txt");
			expect(readFileSync(patchPath, "utf8")).toContain("notes.txt");

			writeFileSync(join(repoPath, "README.md"), "hello again\n", "utf8");
			repository.runGit(["add", "README.md"]);
			repository.runGit(["commit", "-m", "advance"]);
			const advancedCommit = repository.runGit(["rev-parse", "HEAD"]).stdout.trim();
			expect(advancedCommit).not.toBe(createdCommit);

			const restored = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId,
				baseRef: "HEAD",
			});
			expect(restored.ok).toBe(true);
			if (!restored.ok || !restored.path) {
				throw new Error("Task worktree was not restored");
			}

			expect(restored.baseCommit).toBe(createdCommit);
			expect(repository.runGit(["rev-parse", "HEAD"], { workingDirectoryPath: restored.path }).stdout.trim()).toBe(
				createdCommit,
			);
			expect(readFileSync(join(restored.path, "tracked.txt"), "utf8")).toBe("base\nlocal change\n");
			expect(readFileSync(join(restored.path, "notes.txt"), "utf8")).toBe("untracked\n");
			expect(existsSync(patchPath)).toBe(false);
		});
	});

	it("resumes a trashed task even when the saved patch is invalid", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository, isolatedHomeDirectoryPath }) => {
			const repository = createRepository("invalid-trashed-task-patch-repository");
			const repoPath = repository.repositoryPath;

			writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
			repository.runGit(["add", "README.md"]);
			repository.runGit(["commit", "-m", "init"]);

			const taskId = `task-invalid-patch-${Date.now()}`;
			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId,
				baseRef: "HEAD",
			});
			expect(ensured.ok).toBe(true);
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}

			const createdCommit = repository
				.runGit(["rev-parse", "HEAD"], { workingDirectoryPath: ensured.path })
				.stdout.trim();
			const deleted = await deleteTaskWorktree({
				repoPath,
				taskId,
			});
			expect(deleted.ok).toBe(true);

			const patchesDir = join(isolatedHomeDirectoryPath, ".cline", "kanban", "trashed-task-patches");
			mkdirSync(patchesDir, { recursive: true });
			const patchPath = join(patchesDir, `${taskId}.${createdCommit}.patch`);
			writeFileSync(
				patchPath,
				[
					"diff --git a/README.md b/README.md",
					"new file mode 100644",
					"index 0000000..1111111",
					"--- /dev/null",
					"+++ b/README.md",
					"@@ -0,0 +1 @@",
					"+hello",
					"GIT binary patch",
					"this-is-not-valid-binary-patch-data",
					"",
				].join("\n"),
				"utf8",
			);

			const restored = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId,
				baseRef: "HEAD",
			});
			expect(restored.ok).toBe(true);
			if (!restored.ok || !restored.path) {
				throw new Error("Task worktree was not restored");
			}

			expect(restored.warning).toContain("Saved task changes could not be reapplied automatically.");
			expect(repository.runGit(["rev-parse", "HEAD"], { workingDirectoryPath: restored.path }).stdout.trim()).toBe(
				createdCommit,
			);
		});
	});

	// 就绪门控回归护栏:setup 完成后的 worktree 必须立即被读侧判为就绪
	//(防止 setup-in-progress registry 对已完成的 worktree 过度拦截)。
	it("reports a fully set up worktree as ready for readers", async () => {
		await withIsolatedGitTaskWorktreeTestHome(async ({ createRepository }) => {
			const repository = createRepository("readiness-repository");
			const repoPath = repository.repositoryPath;

			writeFileSync(join(repoPath, "README.md"), "readiness\n", "utf8");
			repository.runGit(["add", "README.md"]);
			repository.runGit(["commit", "-m", "init"]);

			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: repoPath,
				taskId: "task-readiness-integration",
				baseRef: "HEAD",
			});
			expect(ensured.ok).toBe(true);
			if (!ensured.ok || !ensured.path) {
				throw new Error("Task worktree was not created");
			}

			const pathInfo = await getTaskWorkspacePathInfo({
				cwd: repoPath,
				taskId: "task-readiness-integration",
				baseRef: "HEAD",
			});
			expect(pathInfo.exists).toBe(true);
			expect(pathInfo.path).toBe(ensured.path);

			await expect(
				resolveTaskCwd({
					cwd: repoPath,
					taskId: "task-readiness-integration",
					baseRef: "HEAD",
					ensure: false,
				}),
			).resolves.toBe(ensured.path);
		});
	});
});
