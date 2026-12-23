import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readBacklogTaskCreationRepositoryBaseline } from "../../../src/backlog-task-start-readiness/backlog-task-creation-repository-baseline";
import {
	enablePublicFirst,
	fetchPublicMain,
	publicDestination,
	publicMainRef,
} from "../../../src/cross-device-sync/public-first";
import { getWorkspaceDirectoryPath, loadWorkspaceContext } from "../../../src/state/workspace-state";
import {
	createEffectiveTaskBaseRefResolver,
	resolveEffectiveTaskBaseRef,
} from "../../../src/workspace/effective-task-base-ref-resolution";
import {
	probeAndRefreshTaskCommitIntegrationProvenance,
	readTaskRetainedCommittedLineChangeHistory,
	refreshTaskCommitIntegrationProvenance,
} from "../../../src/workspace/task-commit-integration-provenance";
import { deleteTaskWorktree, ensureTaskWorktreeIfDoesntExist } from "../../../src/workspace/task-worktree";
import { loadTaskWorkspaceMetadata } from "../../../src/workspace/task-worktree-git-metadata-probe";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

function writeAndCommitFile(
	repository: IsolatedGitTestRepository,
	workingDirectoryPath: string,
	relativePath: string,
	content: string,
	message: string,
): string {
	writeFileSync(join(workingDirectoryPath, relativePath), content, "utf8");
	repository.runGit(["add", relativePath], { workingDirectoryPath });
	repository.runGit(["commit", "-m", message], { workingDirectoryPath });
	return repository.runGit(["rev-parse", "HEAD"], { workingDirectoryPath }).stdout.trim();
}

describe("effective task baseRef 升格与 provenance 迁移净化", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("Remote-first 恢复脏补丁沿用原 HEAD，本机 main 已移除也能继续", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("KANBAN_CROSS_DEVICE_AUTO_REFRESH_DISABLED", "1");
		vi.stubEnv(
			"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
			join(fixture.fixtureRootDirectoryPath, "ledger"),
		);
		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "patch-recovery",
			initialBranchName: "main",
		});
		const cwd = repo.repositoryPath;
		const target = fixture.createBareRepository({ repositoryDirectoryName: "origin.git" });
		writeAndCommitFile(repo, cwd, "file", "base", "base");
		repo.runGit(["remote", "add", "origin", target.repositoryPath]);
		repo.runGit(["push", "origin", "main"]);
		const task = { cwd, baseRef: "main", taskId: "restore" };
		const created = await ensureTaskWorktreeIfDoesntExist(task);
		if (!created.ok) throw new Error(created.error);
		const taskHead = writeAndCommitFile(repo, created.path, "file", "change", "task commit");
		writeFileSync(join(created.path, "file"), "dirty");
		expect(await deleteTaskWorktree({ repoPath: cwd, taskId: task.taskId })).toMatchObject({
			ok: true,
			removed: true,
		});
		repo.runGit(["branch", "-m", "main", "other"]);
		await enablePublicFirst(cwd, (await publicDestination(cwd)).fingerprint);
		const ref = await publicMainRef(cwd);
		if (!ref) throw new Error("缺少远端引用");
		await fetchPublicMain(cwd, ref);
		const restored = await ensureTaskWorktreeIfDoesntExist(task);
		expect(restored).toMatchObject({ ok: true, baseCommit: taskHead });
		expect(readFileSync(join(created.path, "file"), "utf8")).toBe("dirty");
	}, 30000);

	it("Remote-first 升格、回落与 Backlog 复核只认同一份远端主线证据", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv(
			"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
			join(fixture.fixtureRootDirectoryPath, "ledger"),
		);
		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "public-promotion",
			initialBranchName: "main",
		});
		const { repositoryPath: path } = repo;
		const remote = fixture.createBareRepository({ repositoryDirectoryName: "origin.git" });
		const initial = writeAndCommitFile(repo, path, "file", "1", "base");
		repo.runGit(["remote", "add", "origin", remote.repositoryPath]);
		repo.runGit(["push", "origin", "main"]);
		const anchor = writeAndCommitFile(repo, path, "file", "2", "feature");
		repo.runGit(["branch", "feature", anchor]);
		const local = writeAndCommitFile(repo, path, "file", "3", "main advances");
		// 切换开关前已缓存本机判据，切换后下一批查询必须立即失效，不能借用旧 tip。
		expect((await resolveEffectiveTaskBaseRef(path, "main")).effectiveBaseRefTipCommit).toBe(local);
		await enablePublicFirst(path, (await publicDestination(path)).fingerprint);
		const ref = await publicMainRef(path);
		if (!ref) throw new Error("缺少远端引用");
		expect(await resolveEffectiveTaskBaseRef(path, "main")).toMatchObject({
			effectiveBaseRef: ref,
			effectiveBaseRefTipCommit: null,
		});
		const baseline = () => readBacklogTaskCreationRepositoryBaseline("workspace", path, "main");
		expect((await baseline()).commit).toBeNull();
		expect((await resolveEffectiveTaskBaseRef(path, "feature")).effectiveBaseRef).toBe("feature");
		await fetchPublicMain(path, ref);
		expect((await baseline()).commit).toBe(initial);
		expect((await resolveEffectiveTaskBaseRef(path, "main")).effectiveBaseRefTipCommit).toBe(initial);
		expect((await resolveEffectiveTaskBaseRef(path, "feature")).effectiveBaseRef).toBe("feature");
		repo.runGit(["push", "origin", "main"]);
		await fetchPublicMain(path, ref);
		repo.runGit(["branch", "-m", "main", "other"]);
		expect((await baseline()).commit).toBe(local);
		expect((await resolveEffectiveTaskBaseRef(path, "main")).effectiveBaseRefTipCommit).toBe(local);
		expect((await resolveEffectiveTaskBaseRef(path, "feature")).effectiveBaseRef).toBe(ref);
		repo.runGit(["branch", "-d", "feature"]);
		expect(
			(
				await resolveEffectiveTaskBaseRef(path, "feature", {
					fallbackAnchorCommitsForDeletedDeclaredBaseRef: [anchor],
				})
			).effectiveBaseRef,
		).toBe(ref);
	}, 30000);

	it("未合入的独立特性分支与刚从 main 切出（tip 相同）的分支均不升格", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "unmerged-and-fresh-base-refs" });
		const repoPath = repository.repositoryPath;
		writeAndCommitFile(repository, repoPath, "base.txt", "v1\n", "init");

		// 刚从 main 切出、tip 尚等于 main
		repository.runGit(["branch", "feature/fresh-at-main"]);
		const freshResolution = await resolveEffectiveTaskBaseRef(repoPath, "feature/fresh-at-main");
		expect(freshResolution.effectiveBaseRef).toBe("feature/fresh-at-main");
		expect(freshResolution.baseRefComparisonTargetKind).toBe("declared_base_ref");
		expect(freshResolution.isEffectiveBaseRefRepositoryDefaultBranch).toBe(false);

		// 有自己独立提交、尚未合入 main 的特性分支
		repository.runGit(["checkout", "-b", "feature/unmerged"]);
		writeAndCommitFile(repository, repoPath, "feature.txt", "only-on-feature\n", "feature work");
		repository.runGit(["checkout", "main"]);
		writeAndCommitFile(repository, repoPath, "main.txt", "main-work\n", "main work");

		const unmergedResolution = await resolveEffectiveTaskBaseRef(repoPath, "feature/unmerged");
		expect(unmergedResolution.effectiveBaseRef).toBe("feature/unmerged");
		expect(unmergedResolution.baseRefComparisonTargetKind).toBe("declared_base_ref");
		expect(unmergedResolution.isEffectiveBaseRefRepositoryDefaultBranch).toBe(false);
	});

	it("origin/HEAD 指向非 main 默认分支（如 trunk）时按该默认分支升格", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "custom-default-branch-trunk" });
		const repoPath = repository.repositoryPath;
		writeAndCommitFile(repository, repoPath, "init.txt", "v1\n", "init");
		repository.runGit(["branch", "-m", "main", "trunk"]);
		const trunkInitialSha = repository.runGit(["rev-parse", "trunk"]).stdout.trim();
		repository.runGit(["update-ref", "refs/remotes/origin/trunk", trunkInitialSha]);
		repository.runGit(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);

		repository.runGit(["branch", "task/prereq", "trunk"]);
		writeAndCommitFile(repository, repoPath, "trunk-next.txt", "next\n", "advance trunk");

		const resolved = await resolveEffectiveTaskBaseRef(repoPath, "task/prereq");
		expect(resolved.repositoryDefaultBranch).toBe("trunk");
		expect(resolved.effectiveBaseRef).toBe("trunk");
		expect(resolved.baseRefComparisonTargetKind).toBe("promoted_to_repository_default_branch");
		expect(resolved.isEffectiveBaseRefRepositoryDefaultBranch).toBe(true);
	});

	it("原 baseRef 已合入 main 并停滞（ad16b 同构现场）：自动升格到 main、报出真实 behind 并经连续 reflog 净化他人提交", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "ad16b-isomorphic-promotion" });
		const repoPath = repository.repositoryPath;
		const taskId = "ad16b";

		writeAndCommitFile(repository, repoPath, "root.txt", "root\n", "initial");

		// 1. 前置任务分支 task/b9965 先推进一笔，尚未合入 main
		repository.runGit(["checkout", "-b", "task/b9965"]);
		const prereqSha = writeAndCommitFile(repository, repoPath, "prereq.txt", "prereq\n", "prereq work");
		repository.runGit(["checkout", "main"]);

		// 2. 子任务 ad16b 经生产路径从 task/b9965 建 worktree 并登记 provenance
		const ensured = await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId, baseRef: "task/b9965" });
		if (!ensured.path) throw new Error("隔离任务 worktree 创建失败");
		const worktreePath = ensured.path;
		const workspaceId = (await loadWorkspaceContext(repoPath)).workspaceId;
		repository.runGit(["checkout", "-b", "task/ad16b"], { workingDirectoryPath: worktreePath });

		// 3. task/b9965 合入 main（冻结在 prereqSha），同时另一个任务提交 foreign1 到 main
		repository.runGit(["merge", "--ff-only", "task/b9965"]);
		const foreignCommitSha = writeAndCommitFile(
			repository,
			repoPath,
			"foreign.txt",
			"line1\nline2\nline3\nline4\nline5\n",
			"other task commit on main",
		);

		// 4. 子任务 ad16b 写提交 t1 -> rebase 到 main（吸收 foreignCommitSha）-> 写提交 t2
		writeAndCommitFile(repository, worktreePath, "task-a.txt", "a1\n", "ad16b part 1");
		repository.runGit(["rebase", "main"], { workingDirectoryPath: worktreePath });
		const taskCommit1Sha = repository
			.runGit(["rev-parse", "HEAD"], { workingDirectoryPath: worktreePath })
			.stdout.trim();
		const taskCommit2Sha = writeAndCommitFile(repository, worktreePath, "task-b.txt", "b1\nb2\n", "ad16b part 2");

		// 5. 模拟修复前的旧版探测污染：在旧 baseRef=task/b9965 下，foreignCommitSha 被混进了 observedTaskCommits
		const provenancePath = join(getWorkspaceDirectoryPath(workspaceId), "task-commit-integration-provenance.json");
		const existingProvenance = JSON.parse(readFileSync(provenancePath, "utf8"));
		existingProvenance.tasks[taskId].incarnations[0].observedTaskCommits = [
			{ commitSha: foreignCommitSha, stablePatchId: "foreign-patch" },
			{ commitSha: taskCommit1Sha, stablePatchId: null },
			{ commitSha: taskCommit2Sha, stablePatchId: null },
		];
		existingProvenance.tasks[taskId].incarnations[0].taskHeadCommitWithVerifiedBaseOverlapOwnership = taskCommit2Sha;
		existingProvenance.tasks[taskId].lastWorkspaceGitSnapshot = {
			path: worktreePath,
			headCommit: taskCommit2Sha,
			taskCommitProvenanceIncarnationId: existingProvenance.tasks[taskId].incarnations[0].incarnationId,
			baseRefTipCommit: prereqSha,
			commitsAheadOfBaseRef: 3,
			commitsBehindBaseRef: 0,
			taskCommitsIntegratedIntoBaseRef: 0,
			isDetached: false,
			observedAt: 2_000,
		};
		writeFileSync(provenancePath, JSON.stringify(existingProvenance, null, 2), "utf8");

		// 6. ad16b 合入 main，随后 main 再推进 2 笔提交（此时 ad16b 落后 main 2 个提交，相对旧 task/b9965 却显示 ahead 3 / behind 0）
		repository.runGit(["merge", "--ff-only", "task/ad16b"]);
		writeAndCommitFile(repository, repoPath, "after-1.txt", "after1\n", "main after 1");
		writeAndCommitFile(repository, repoPath, "after-2.txt", "after2\n", "main after 2");

		// 7. 经统一探针探测：应自动升格到 main，报 0 ahead / 2 behind，且净化掉 foreignCommitSha，仅统计 ad16b 自己的 2 笔已集成提交
		const resolveEffectiveBaseRef = createEffectiveTaskBaseRefResolver(repoPath);
		const metadata = await loadTaskWorkspaceMetadata(
			workspaceId,
			repoPath,
			{
				taskId,
				baseRef: "task/b9965",
				taskCardBoardColumnId: "review",
				taskCardAutoReviewEnabled: false,
			},
			null,
			resolveEffectiveBaseRef,
		);

		expect(metadata).not.toBeNull();
		// data.baseRef 保持卡片声明值，避免破坏 getTaskWorkspaceInfo(card.id, card.baseRef)
		expect(metadata?.data.baseRef).toBe("task/b9965");
		expect(metadata?.data.commitsAheadOfBaseRef).toBe(0);
		expect(metadata?.data.commitsBehindBaseRef).toBe(2);
		expect(metadata?.data.workspaceGitStatus).toMatchObject({
			baseRef: "main",
			declaredBaseRef: "task/b9965",
			baseRefComparisonTargetKind: "promoted_to_repository_default_branch",
			isEffectiveBaseRefRepositoryDefaultBranch: true,
			commitsAheadOfBaseRef: 0,
			commitsBehindBaseRef: 2,
			taskCommitsIntegratedIntoBaseRef: 2,
			taskCommitIntegrationTrackingStatus: "complete",
			observationSource: "live_worktree",
		});
		expect(metadata?.data.taskRetainedCommittedLineChangeSummary).toMatchObject({
			status: "complete",
			commitCount: 2,
			additions: 3,
			deletions: 0,
		});

		const history = await readTaskRetainedCommittedLineChangeHistory(workspaceId, taskId);
		expect(history.commits.map((commit) => commit.commitSha)).toEqual([taskCommit2Sha, taskCommit1Sha]);
		expect(history.commits.some((commit) => commit.commitSha === foreignCommitSha)).toBe(false);

		const persistedAfterMigration = JSON.parse(readFileSync(provenancePath, "utf8"));
		expect(persistedAfterMigration.tasks[taskId].baseRef).toBe("main");
		expect(
			persistedAfterMigration.tasks[taskId].incarnations[0].observedTaskCommits.some(
				(commit: { commitSha: string }) => commit.commitSha === foreignCommitSha,
			),
		).toBe(false);
	});

	it("原 baseRef 合入 main 后被删除时，借 provenance 锚点确认并升格到 main", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "deleted-merged-base-ref" });
		const repoPath = repository.repositoryPath;
		const taskId = "task-del";

		writeAndCommitFile(repository, repoPath, "root.txt", "root\n", "init");
		repository.runGit(["checkout", "-b", "task/old-base"]);
		writeAndCommitFile(repository, repoPath, "old-base.txt", "old\n", "old base");
		repository.runGit(["checkout", "main"]);

		const ensured = await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId, baseRef: "task/old-base" });
		if (!ensured.path) throw new Error("隔离任务 worktree 创建失败");
		const worktreePath = ensured.path;
		const workspaceId = (await loadWorkspaceContext(repoPath)).workspaceId;
		writeAndCommitFile(repository, worktreePath, "child.txt", "child\n", "child commit");

		// 合入并删除旧 base 分支，随后 main 再推进
		repository.runGit(["merge", "--ff-only", "task/old-base"]);
		repository.runGit(["branch", "-D", "task/old-base"]);
		writeAndCommitFile(repository, repoPath, "main-extra.txt", "extra\n", "main extra");

		const status = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId,
			repoPath,
			worktreePath,
			baseRef: "task/old-base",
			worktreeExists: true,
		});

		expect(status).toMatchObject({
			baseRef: "main",
			declaredBaseRef: "task/old-base",
			baseRefComparisonTargetKind: "fallback_to_repository_default_branch_after_declared_base_ref_missing",
			isEffectiveBaseRefRepositoryDefaultBranch: true,
			commitsAheadOfBaseRef: 1,
			commitsBehindBaseRef: 1,
			taskCommitsIntegratedIntoBaseRef: 0,
			taskCommitIntegrationTrackingStatus: "complete",
		});
	});

	it("门控缓存：前置分支从未合入变为合入 main 并落后于 main 时，即使 worktree 未变也能自动失效重算", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "cache-gate-promotion" });
		const repoPath = repository.repositoryPath;
		const taskId = "task-gate";

		writeAndCommitFile(repository, repoPath, "root.txt", "root\n", "init");
		repository.runGit(["checkout", "-b", "task/prereq"]);
		writeAndCommitFile(repository, repoPath, "prereq.txt", "prereq\n", "prereq");
		repository.runGit(["checkout", "main"]);

		const ensured = await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId, baseRef: "task/prereq" });
		if (!ensured.path) throw new Error("隔离任务 worktree 创建失败");
		const worktreePath = ensured.path;
		const workspaceId = (await loadWorkspaceContext(repoPath)).workspaceId;
		writeAndCommitFile(repository, worktreePath, "child.txt", "child\n", "child");

		// 第一轮：task/prereq 尚未合入 main
		const first = await loadTaskWorkspaceMetadata(
			workspaceId,
			repoPath,
			{
				taskId,
				baseRef: "task/prereq",
				taskCardBoardColumnId: "review",
				taskCardAutoReviewEnabled: false,
			},
			null,
			createEffectiveTaskBaseRefResolver(repoPath),
		);
		expect(first?.data.workspaceGitStatus.baseRef).toBe("task/prereq");
		expect(first?.data.workspaceGitStatus.isEffectiveBaseRefRepositoryDefaultBranch).toBe(false);
		expect(first?.data.commitsAheadOfBaseRef).toBe(1);
		expect(first?.data.commitsBehindBaseRef).toBe(0);

		// 合入 task/prereq 到 main 并推进 main 1 笔（worktree 自身完全不动）
		repository.runGit(["merge", "--ff-only", "task/prereq"]);
		writeAndCommitFile(repository, repoPath, "main-new.txt", "new\n", "main advance");

		// 第二轮传入上一轮缓存：必须命中基准变化并重算为 main（1 ahead / 1 behind）
		const second = await loadTaskWorkspaceMetadata(
			workspaceId,
			repoPath,
			{
				taskId,
				baseRef: "task/prereq",
				taskCardBoardColumnId: "review",
				taskCardAutoReviewEnabled: false,
			},
			first,
			createEffectiveTaskBaseRefResolver(repoPath),
		);
		expect(second?.data.workspaceGitStatus.baseRef).toBe("main");
		expect(second?.data.workspaceGitStatus.baseRefComparisonTargetKind).toBe("promoted_to_repository_default_branch");
		expect(second?.data.workspaceGitStatus.isEffectiveBaseRefRepositoryDefaultBranch).toBe(true);
		expect(second?.data.commitsAheadOfBaseRef).toBe(1);
		expect(second?.data.commitsBehindBaseRef).toBe(1);
	});

	it("已删 worktree 在原 baseRef 合入 main 后升格，保留 provenance 并按 main 重算集成数与分歧", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "removed-worktree-promotion" });
		const repoPath = repository.repositoryPath;
		const taskId = "task-gone";

		writeAndCommitFile(repository, repoPath, "root.txt", "root\n", "init");
		repository.runGit(["checkout", "-b", "task/prereq"]);
		writeAndCommitFile(repository, repoPath, "prereq.txt", "prereq\n", "prereq");
		repository.runGit(["checkout", "main"]);

		const ensured = await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId, baseRef: "task/prereq" });
		if (!ensured.path) throw new Error("隔离任务 worktree 创建失败");
		const worktreePath = ensured.path;
		const workspaceId = (await loadWorkspaceContext(repoPath)).workspaceId;
		repository.runGit(["checkout", "-b", "task/gone"], { workingDirectoryPath: worktreePath });
		writeAndCommitFile(repository, worktreePath, "done.txt", "done\n", "task done");

		// 删 worktree 前在 task/prereq 下留下一份快照
		await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId,
			repoPath,
			worktreePath,
			baseRef: "task/prereq",
			worktreeExists: true,
		});

		// 合入 task/gone 到 main，删除 worktree，并让 main 再前进一步
		repository.runGit(["merge", "--ff-only", "task/gone"]);
		await deleteTaskWorktree({ repoPath, taskId });
		writeAndCommitFile(repository, repoPath, "later.txt", "later\n", "later on main");

		const statusAfterRemoval = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId,
			repoPath,
			worktreePath,
			baseRef: "task/prereq",
			worktreeExists: false,
		});

		expect(statusAfterRemoval).toMatchObject({
			baseRef: "main",
			declaredBaseRef: "task/prereq",
			baseRefComparisonTargetKind: "promoted_to_repository_default_branch",
			isEffectiveBaseRefRepositoryDefaultBranch: true,
			commitsAheadOfBaseRef: 0,
			commitsBehindBaseRef: 1,
			taskCommitsIntegratedIntoBaseRef: 1,
			taskCommitIntegrationTrackingStatus: "complete",
			observationSource: "persisted_final_snapshot",
		});
	});

	it("切换到不包含旧锚点的无关分支时，按原有语义清理旧 provenance；reflog 缺失且存在未验证重叠时诚实降级", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "unrelated-and-missing-reflog" });
		const repoPath = repository.repositoryPath;

		writeAndCommitFile(repository, repoPath, "root.txt", "root\n", "init");

		// Case A: 无关 orphan 分支
		repository.runGit(["checkout", "--orphan", "orphan-base"]);
		repository.runGit(["rm", "-rf", "."]);
		const orphanSha = writeAndCommitFile(repository, repoPath, "orphan.txt", "orphan\n", "orphan init");
		repository.runGit(["checkout", "main"]);

		const mainInitialSha = repository.runGit(["rev-parse", "main"]).stdout.trim();
		const ensuredA = await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId: "task-a", baseRef: "main" });
		if (!ensuredA.path) throw new Error("隔离任务 worktree A 创建失败");
		const workspaceId = (await loadWorkspaceContext(repoPath)).workspaceId;

		const unrelatedStatus = await refreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-a",
			repoPath,
			worktreePath: ensuredA.path,
			baseRef: "orphan-base",
			worktreeExists: true,
			headCommit: mainInitialSha,
			baseRefTipCommit: orphanSha,
			commitsAheadOfBaseRef: 0,
			commitsBehindBaseRef: 1,
			isDetached: true,
		});
		expect(unrelatedStatus.taskCommitIntegrationTrackingStatus).toBe("legacy_history_unavailable");

		// Case B: reflog 缺失且存在未验证的 main 重叠提交 → 仍准确返回 live ahead/behind，归属诚实降级
		repository.runGit(["checkout", "-b", "task/prereq2"]);
		writeAndCommitFile(repository, repoPath, "prereq2.txt", "p2\n", "prereq2");
		repository.runGit(["checkout", "main"]);
		const ensuredB = await ensureTaskWorktreeIfDoesntExist({
			cwd: repoPath,
			taskId: "task-b",
			baseRef: "task/prereq2",
		});
		if (!ensuredB.path) throw new Error("隔离任务 worktree B 创建失败");
		const wtB = ensuredB.path;
		repository.runGit(["checkout", "-b", "task/child2"], { workingDirectoryPath: wtB });
		repository.runGit(["merge", "--ff-only", "task/prereq2"]);
		writeAndCommitFile(repository, repoPath, "other2.txt", "other2\n", "other2 on main");
		repository.runGit(["merge", "--ff-only", "main"], { workingDirectoryPath: wtB });
		writeAndCommitFile(repository, repoPath, "after-other2.txt", "after\n", "after other2");

		// 删除该 worktree 的 HEAD reflog 模拟 reflog 过期/缺失
		const headReflogPath = resolve(
			wtB,
			repository
				.runGit(["rev-parse", "--git-path", "logs/HEAD"], {
					workingDirectoryPath: wtB,
				})
				.stdout.trim(),
		);
		rmSync(headReflogPath, { force: true });
		expect(existsSync(headReflogPath)).toBe(false);

		const degradedStatus = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-b",
			repoPath,
			worktreePath: wtB,
			baseRef: "task/prereq2",
			worktreeExists: true,
		});
		expect(degradedStatus).toMatchObject({
			baseRef: "main",
			declaredBaseRef: "task/prereq2",
			baseRefComparisonTargetKind: "promoted_to_repository_default_branch",
			isEffectiveBaseRefRepositoryDefaultBranch: true,
			commitsAheadOfBaseRef: 0,
			commitsBehindBaseRef: 1,
			taskCommitsIntegratedIntoBaseRef: null,
			taskCommitIntegrationTrackingStatus: "task_commit_ownership_history_incomplete",
		});
	});

	it("RVF 回归：tag / 非 origin 远端分支 / 裸 SHA 均不升格；已删未合入分支若最后已知 tip 不在 main 内则不回落", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "non-local-branch-guards" });
		const repoPath = repository.repositoryPath;
		const c0 = writeAndCommitFile(repository, repoPath, "root.txt", "v0\n", "init");
		repository.runGit(["tag", "v1.0.0", c0]);
		repository.runGit(["update-ref", "refs/remotes/upstream/main", c0]);
		writeAndCommitFile(repository, repoPath, "main-next.txt", "v1\n", "advance main");

		for (const nonLocalRef of ["v1.0.0", "upstream/main", c0]) {
			const resolved = await resolveEffectiveTaskBaseRef(repoPath, nonLocalRef);
			expect(resolved.effectiveBaseRef).toBe(nonLocalRef);
			expect(resolved.baseRefComparisonTargetKind).toBe("declared_base_ref");
			expect(resolved.isEffectiveBaseRefRepositoryDefaultBranch).toBe(false);
		}

		// 未合入分支在创建后又推进了未合入提交并被探测过，随后删除该分支：不能误回落到 main
		repository.runGit(["branch", "feature/unmerged-deleted", c0]);
		const ensured = await ensureTaskWorktreeIfDoesntExist({
			cwd: repoPath,
			taskId: "task-unmerged-del",
			baseRef: "feature/unmerged-deleted",
		});
		if (!ensured.path) throw new Error("worktree 创建失败");
		const workspaceId = (await loadWorkspaceContext(repoPath)).workspaceId;
		repository.runGit(["checkout", "feature/unmerged-deleted"]);
		writeAndCommitFile(repository, repoPath, "unmerged-only.txt", "only\n", "unmerged feature commit");
		repository.runGit(["checkout", "main"]);
		await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-unmerged-del",
			repoPath,
			worktreePath: ensured.path,
			baseRef: "feature/unmerged-deleted",
			worktreeExists: true,
		});
		repository.runGit(["branch", "-D", "feature/unmerged-deleted"]);

		const afterDelete = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-unmerged-del",
			repoPath,
			worktreePath: ensured.path,
			baseRef: "feature/unmerged-deleted",
			worktreeExists: true,
		});
		expect(afterDelete.baseRef).toBe("feature/unmerged-deleted");
		expect(afterDelete.baseRefComparisonTargetKind).toBe("declared_base_ref");
		expect(afterDelete.taskCommitIntegrationTrackingStatus).toBe("git_probe_unavailable");
	});

	it("RVF 回归：升格后删除并重建 worktree 保留旧世集成历史；手动切到未含前置分支的 main 不把前置提交算作本任务", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "recreate-and-manual-switch" });
		const repoPath = repository.repositoryPath;
		writeAndCommitFile(repository, repoPath, "root.txt", "v0\n", "init");

		// 场景 1：升格后重建 worktree 不丢旧世已集成计数
		repository.runGit(["checkout", "-b", "task/prereq"]);
		writeAndCommitFile(repository, repoPath, "prereq.txt", "p\n", "prereq");
		repository.runGit(["checkout", "main"]);
		const ensured1 = await ensureTaskWorktreeIfDoesntExist({
			cwd: repoPath,
			taskId: "task-recreate",
			baseRef: "task/prereq",
		});
		if (!ensured1.path) throw new Error("worktree 1 创建失败");
		const workspaceId = (await loadWorkspaceContext(repoPath)).workspaceId;
		repository.runGit(["checkout", "-b", "task/recreate-branch"], { workingDirectoryPath: ensured1.path });
		writeAndCommitFile(repository, ensured1.path, "t1.txt", "t1\n", "task commit 1");
		repository.runGit(["merge", "--ff-only", "task/recreate-branch"]);
		writeAndCommitFile(repository, repoPath, "main-after.txt", "after\n", "main advance");

		const promoted = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-recreate",
			repoPath,
			worktreePath: ensured1.path,
			baseRef: "task/prereq",
			worktreeExists: true,
		});
		expect(promoted.baseRef).toBe("main");
		expect(promoted.taskCommitsIntegratedIntoBaseRef).toBe(1);

		await deleteTaskWorktree({ repoPath, taskId: "task-recreate" });
		const recreated = await ensureTaskWorktreeIfDoesntExist({
			cwd: repoPath,
			taskId: "task-recreate",
			baseRef: "task/prereq",
		});
		if (!recreated.path) throw new Error("worktree 重建失败");
		const afterRecreate = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-recreate",
			repoPath,
			worktreePath: recreated.path,
			baseRef: "task/prereq",
			worktreeExists: true,
		});
		expect(afterRecreate.baseRef).toBe("main");
		expect(afterRecreate.taskCommitsIntegratedIntoBaseRef).toBe(1);

		// 场景 2：手动切换 baseRef 到尚未包含 task/unmerged-prereq 的 main，不能把前置分支提交算作本任务自有
		repository.runGit(["checkout", "-b", "task/unmerged-prereq"]);
		const unmergedPrereqSha = writeAndCommitFile(repository, repoPath, "u-prereq.txt", "up\n", "unmerged prereq");
		repository.runGit(["checkout", "main"]);
		const ensured2 = await ensureTaskWorktreeIfDoesntExist({
			cwd: repoPath,
			taskId: "task-manual-switch",
			baseRef: "task/unmerged-prereq",
		});
		if (!ensured2.path) throw new Error("worktree 2 创建失败");
		const ownCommitSha = writeAndCommitFile(repository, ensured2.path, "own.txt", "own\n", "own commit");

		const switchedStatus = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-manual-switch",
			repoPath,
			worktreePath: ensured2.path,
			baseRef: "main",
			worktreeExists: true,
		});
		expect(switchedStatus.taskCommitIntegrationTrackingStatus).toBe("complete");
		expect(switchedStatus.taskCommitsIntegratedIntoBaseRef).toBe(0);
		const history = await readTaskRetainedCommittedLineChangeHistory(workspaceId, "task-manual-switch");
		expect(history.commits.map((commit) => commit.commitSha)).toEqual([ownCommitSha]);
		expect(history.commits.some((commit) => commit.commitSha === unmergedPrereqSha)).toBe(false);
	});

	it("RVF 回归：前置分支未合入前 rebase main 不窃取重放的前置提交；已删 worktree 带未核验污染降级；disableEffectiveBaseRefPromotion 保持 main", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "rvf-edge-cases" });
		const repoPath = repository.repositoryPath;
		writeAndCommitFile(repository, repoPath, "root.txt", "v0\n", "init");

		// 场景 A：前置分支尚未合入 main 时子任务先 rebase main（会重放前置提交），升格时不得将重放的前置提交判为本任务自有
		repository.runGit(["checkout", "-b", "task/early-prereq"]);
		writeAndCommitFile(repository, repoPath, "early-prereq.txt", "ep\n", "early prereq");
		repository.runGit(["checkout", "main"]);
		const ensuredA = await ensureTaskWorktreeIfDoesntExist({
			cwd: repoPath,
			taskId: "task-early-rebase",
			baseRef: "task/early-prereq",
		});
		if (!ensuredA.path) throw new Error("worktree A 创建失败");
		const workspaceId = (await loadWorkspaceContext(repoPath)).workspaceId;
		writeAndCommitFile(repository, repoPath, "main-diverge.txt", "md\n", "main diverge");
		writeAndCommitFile(repository, ensuredA.path, "child-a.txt", "ca\n", "child a");
		repository.runGit(["rebase", "main"], { workingDirectoryPath: ensuredA.path });
		// 随后前置分支也合入 main 触发升格
		repository.runGit(["merge", "--no-ff", "task/early-prereq", "-m", "merge early prereq"]);
		const earlyRebaseStatus = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-early-rebase",
			repoPath,
			worktreePath: ensuredA.path,
			baseRef: "task/early-prereq",
			worktreeExists: true,
		});
		expect(earlyRebaseStatus.baseRef).toBe("main");
		expect(earlyRebaseStatus.taskCommitIntegrationTrackingStatus).toBe("task_commit_ownership_history_incomplete");

		// 场景 B：已删 worktree 带未核验他人提交污染，首次升格时诚实降级，不虚增已集成计数
		repository.runGit(["checkout", "-b", "task/polluted-prereq"]);
		const pollutedPrereqSha = writeAndCommitFile(repository, repoPath, "pp.txt", "pp\n", "polluted prereq");
		repository.runGit(["checkout", "main"]);
		const ensuredB = await ensureTaskWorktreeIfDoesntExist({
			cwd: repoPath,
			taskId: "task-deleted-polluted",
			baseRef: "task/polluted-prereq",
		});
		if (!ensuredB.path) throw new Error("worktree B 创建失败");
		const ownBSha = writeAndCommitFile(repository, ensuredB.path, "own-b.txt", "ob\n", "own b");
		repository.runGit(["merge", "--ff-only", "task/polluted-prereq"]);
		const foreignBSha = writeAndCommitFile(repository, repoPath, "foreign-b.txt", "fb\n", "foreign b");
		const provenancePath = join(getWorkspaceDirectoryPath(workspaceId), "task-commit-integration-provenance.json");
		const prov = JSON.parse(readFileSync(provenancePath, "utf8"));
		prov.tasks["task-deleted-polluted"].incarnations[0].observedTaskCommits = [
			{ commitSha: foreignBSha, stablePatchId: "foreign-b-patch" },
			{ commitSha: ownBSha, stablePatchId: "own-b-patch" },
		];
		prov.tasks["task-deleted-polluted"].lastWorkspaceGitSnapshot = {
			path: ensuredB.path,
			headCommit: ownBSha,
			baseRefTipCommit: pollutedPrereqSha,
			commitsAheadOfBaseRef: 2,
			commitsBehindBaseRef: 0,
			taskCommitsIntegratedIntoBaseRef: 0,
			isDetached: true,
			observedAt: 2_000,
		};
		writeFileSync(provenancePath, JSON.stringify(prov, null, 2), "utf8");
		await deleteTaskWorktree({ repoPath, taskId: "task-deleted-polluted" });

		const deletedPollutedStatus = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-deleted-polluted",
			repoPath,
			worktreePath: ensuredB.path,
			baseRef: "task/polluted-prereq",
			worktreeExists: false,
		});
		expect(deletedPollutedStatus).toMatchObject({
			baseRef: "main",
			commitsAheadOfBaseRef: 1,
			commitsBehindBaseRef: 1,
			taskCommitsIntegratedIntoBaseRef: null,
			taskCommitIntegrationTrackingStatus: "task_commit_ownership_history_incomplete",
		});

		// 场景 C：origin/HEAD 指向领先于 main 的 trunk 时，disableEffectiveBaseRefPromotion 保持 main 不升格
		repository.runGit(["checkout", "-b", "trunk"]);
		const trunkSha = writeAndCommitFile(repository, repoPath, "trunk-only.txt", "to\n", "trunk only");
		repository.runGit(["update-ref", "refs/remotes/origin/trunk", trunkSha]);
		repository.runGit(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
		repository.runGit(["checkout", "main"]);
		const ensuredC = await ensureTaskWorktreeIfDoesntExist({
			cwd: repoPath,
			taskId: "task-landing-gate",
			baseRef: "main",
		});
		if (!ensuredC.path) throw new Error("worktree C 创建失败");
		const gateStatus = await probeAndRefreshTaskCommitIntegrationProvenance({
			workspaceId,
			taskId: "task-landing-gate",
			repoPath,
			worktreePath: ensuredC.path,
			baseRef: "main",
			disableEffectiveBaseRefPromotion: true,
			worktreeExists: true,
		});
		expect(gateStatus.baseRef).toBe("main");
		expect(gateStatus.baseRefComparisonTargetKind).toBe("declared_base_ref");
	});
});
