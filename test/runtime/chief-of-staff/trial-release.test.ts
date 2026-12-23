import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readTrialReleases } from "../../../src/chair/trial-release";
import {
	digest,
	enablePublicFirst,
	publicDestination,
	publicMainRef,
} from "../../../src/cross-device-sync/public-first";
import { getPostDeployVerificationStatePath } from "../../../src/deployment/post-deploy-verification-state";
import { readOrCreatePersistentKanbanInstanceIdentity } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import * as workspace from "../../../src/state/workspace-state";
import * as worktrees from "../../../src/workspace/task-worktree";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const loaded = vi.hoisted(() => ({ entry: "", hash: "" }));
vi.mock("../../../src/state/runtime-loaded-entrypoint-identity", () => ({
	get RUNTIME_LOADED_ENTRYPOINT_PATH() {
		return loaded.entry;
	},
	get RUNTIME_LOADED_ENTRYPOINT_SHA256() {
		return loaded.hash;
	},
	RUNTIME_LOADED_WEB_INDEX_SHA256: null,
}));
vi.mock("../../../src/workspace/git-private-backup-mirror", () => ({
	parseGitHubRepositorySlugFromRemoteUrl: () => "realmx1/cline-kanban",
}));

let fixture: IsolatedGitTestWorkspaceFixture | undefined;
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture?.cleanup();
	fixture = undefined;
});

function save(file: string, data: unknown) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(data));
}

async function example(onlyAbsorb = false) {
	fixture = createIsolatedGitTestWorkspaceFixture();
	const home = fixture.isolatedHomeDirectoryPath;
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR", join(home, "train"));
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "relations"));
	const project = {
		workspaceId: "proof",
		instanceId: (await readOrCreatePersistentKanbanInstanceIdentity()).persistentKanbanInstanceId,
	};
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "book", initialBranchName: "main" });
	const path = repo.repositoryPath;
	vi.spyOn(workspace, "listWorkspaceIndexEntries").mockResolvedValue([
		{ workspaceId: project.workspaceId, repoPath: path },
	]);
	repo.runGit(["remote", "add", "origin", path]);
	const { fingerprint } = await publicDestination(path);
	await enablePublicFirst(path, fingerprint);
	const ref = await publicMainRef(path);
	if (!ref) throw Error("无公开主干引用");
	const start = Date.parse("2025-01-01T00:00:00Z");
	const when = (seconds: number) => new Date(start + seconds * 1000).toISOString();
	writeFileSync(join(path, "page"), "first");
	const base = repo.commitAllRepositoryFilesAtDate({ message: "first", authorAndCommitterIsoDate: when(1) });
	const { worktreePath } = repo.createLinkedWorktree({ worktreeDirectoryName: "sample", branchName: "feature" });
	const task = { taskId: "index", taskCreatedAt: start, workspacePath: worktreePath };
	vi.spyOn(worktrees, "getTaskWorktreePath").mockImplementation((_, id) =>
		id === task.taskId ? worktreePath : join(home, "absent", id),
	);
	const authorPath = onlyAbsorb ? path : worktreePath;
	writeFileSync(join(authorPath, "page"), "second");
	const tip = repo.commitAllRepositoryFilesAtDate({
		workingDirectoryPath: authorPath,
		message: "second",
		authorAndCommitterIsoDate: when(5),
	});
	if (onlyAbsorb) repo.runGit(["merge", "--ff-only", tip], { workingDirectoryPath: worktreePath });
	const gitDirectory = realpathSync(
		repo.runGit(["rev-parse", "--absolute-git-dir"], { workingDirectoryPath: worktreePath }).stdout.trim(),
	);
	const receipt = {
		taskId: task.taskId,
		sessionId: randomUUID(),
		operationId: "publish",
		worktree: worktreePath,
		gitDirectory,
		gitCommonDirectory: realpathSync(join(path, ".git")),
		publicIntent: "AUTO_ROUTE_FROM_TOPOLOGY",
		publicProtocol: `v1:${fingerprint}`,
		createdAtUtc: when(2),
		completedAtUtc: when(10),
		mode: "public-handback",
		baseRef: "main",
		taskTip: tip,
		publicCandidate: tip,
		fixedBaseTip: tip,
		currentBaseTip: tip,
		landingStatus: "REMOTE_INTEGRATED",
		status: "COMPLETED",
	};
	const record = (overrides: Record<string, unknown> = {}, op = "publish") =>
		save(join(gitDirectory, "base-branch-sync", "durable-operations", op, "operation-state.json"), {
			...receipt,
			operationId: op,
			...overrides,
		});
	// 真实发布封印和部署记录。运行时的加载路径仅由本测试进程提供。
	const release = (commit: string, tasks: unknown[] = []) => {
		const seal = {
			schemaVersion: 1,
			sourceCommit: commit,
			distributionSha256: digest("distribution"),
			entrypointSha256: digest("entry"),
			packageSha256: digest("package"),
			lockfileSha256: digest("lock"),
			dependencyTreeSha256: digest("dependencies"),
			nodeBinaryPath: join(home, "node"),
			nodeBinarySha256: digest("node"),
			nodeRuntime: { platform: "darwin", arch: "arm64", version: "22", abi: "test" },
			probedDependencies: {},
		};
		const root = join(home, "releases", digest(JSON.stringify(seal)));
		save(join(root, "release-seal.json"), seal);
		loaded.entry = join(root, "dist", "cli.js");
		loaded.hash = seal.entrypointSha256;
		save(getPostDeployVerificationStatePath(), {
			deploymentGroups: [
				{
					workspaceId: project.workspaceId,
					deploymentId: randomUUID(),
					deployedSourceCommit: commit,
					previousDeployedSourceCommit: null,
					deployedAtIso: when(20),
					foldedAtIso: null,
					tasks,
				},
			],
		});
	};
	repo.runGit(["update-ref", ref, tip]);
	const read = async () => (await readTrialReleases(project, [task])).get(task.taskId);
	return { repo, task, project, base, tip, receipt, ref, record, release, read, when };
}
it("同代另一会话交回，按本机实际加载的发布核对，不能拿本机主分支或部署记录单独证明", async () => {
	const { task, project, base, tip, record, release, read } = await example();
	record();
	release(base);
	expect(await read()).toBe("进了公开主干没上线");
	release(tip);
	expect(await read()).toBe("已上线");
	loaded.hash = digest("wrong");
	expect(await read()).toBe("看不出");
	expect((await readTrialReleases({ ...project, instanceId: "other" }, [task])).get(task.taskId)).toBe("看不出");
});
it("拒绝仅吸收、过期卡号、其他工作树、错仓库和错版本回执", async () => {
	const { base, tip, record, release, read } = await example(true);
	release(tip);
	for (const mismatch of [
		{ mode: "public-absorb", landingStatus: "ABSORBED_ONLY" },
		{ taskId: "copy" },
		{ createdAtUtc: "2024-01-01T00:00:00Z" },
		{ worktree: "other" },
		{ gitCommonDirectory: "other" },
		{ publicCandidate: base },
		{ publicProtocol: "old" },
	]) {
		record(mismatch);
		expect(await read()).toBe(
			"taskId" in mismatch || "worktree" in mismatch || "gitCommonDirectory" in mismatch
				? "看不出"
				: "这张卡没有代码提交",
		);
	}
});
it("缺少正式部署也能确认待发布原件，没有可用原件则按工作树自有提交核对", async () => {
	const { repo, ref, tip, base, receipt, record, read } = await example();
	repo.runGit(["update-ref", ref, base]);
	expect(await read()).toBe("没进主干");
	record({
		status: "PENDING_PUBLICATION",
		landingStatus: "PENDING_PUBLICATION",
		fixedBaseTip: base,
		currentBaseTip: null,
		completedAtUtc: undefined,
	});
	expect(await read()).toBe("没进主干");
	const pending = `refs/kanban-pending/${digest(ref)}/${digest(receipt.gitDirectory)}/${base}/${tip}`;
	repo.runGit(["update-ref", pending, tip]);
	expect(await read()).toBe("没进主干");
	repo.runGit(["update-ref", "-d", pending]);
	expect(await read()).toBe("没进主干");
});
it("工作树已回收，只凭同卡同代且确实包含在运行版本里的部署归属认定上线", async () => {
	const { project, task, tip, release, repo } = await example();
	const cards = ["book", "prior", "checklist", "elsewhere", task.taskId].map((taskId) => ({
		taskId,
		taskCreatedAt: task.taskCreatedAt,
	}));
	release(
		tip,
		cards.map(({ taskId, taskCreatedAt }) => ({
			taskId,
			taskIncarnationCreatedAtEpochMs: taskCreatedAt + (taskId === "prior" ? 1 : 0),
			columnIdAtMatch: "validation",
			matchedCommits: [tip],
			inclusionReason: "commit_correlation",
			checklist: [],
			verifiedAt: null,
			boardMovedToDoneAt: null,
			pendingConfirmation: null,
			droppedReason: null,
			taskDeploymentAttribution:
				taskId === "checklist"
					? null
					: {
							taskDeploymentAttributionZone: "task_commits_included_in_this_deployment_delta",
							taskDeploymentUnattributableReason: null,
							attributionComputedAtIso: "2025-01-01T00:00:30Z",
							matchedDeployedCommitsInThisDeploymentDelta: [
								{
									taskCommitSha: tip,
									deployedCommitSha: taskId === "elsewhere" ? "f".repeat(40) : tip,
									taskCommitMatchKind: "exact_commit_sha",
								},
							],
						},
		})),
	);
	expect(Object.fromEntries(await readTrialReleases(project, cards))).toEqual({
		book: "已上线",
		prior: "看不出",
		checklist: "看不出",
		elsewhere: "看不出",
		[task.taskId]: "已上线",
	});
	editAfterRelease(repo, task.workspacePath);
	expect((await readTrialReleases(project, [task])).get(task.taskId)).toBe("没进主干");
});

function editAfterRelease(repo: IsolatedGitTestRepository, workingDirectoryPath: string) {
	writeFileSync(join(workingDirectoryPath, "page"), "third");
	repo.commitAllRepositoryFilesAtDate({
		workingDirectoryPath,
		message: "third",
		authorAndCommitterIsoDate: "2025-01-02T00:00:00Z",
	});
}
it("按完成时间选交回，旧中断、失败与旧代字段缺失不能掩盖后来恢复的成功", async () => {
	const { tip, release, record, read, when, base } = await example(true);
	release(tip);
	record(
		{ status: "CREATED", createdAtUtc: when(-2), completedAtUtc: undefined, publicCandidate: undefined },
		"previous",
	);
	const interrupted = {
		status: "REMOTE_SYNC_PENDING",
		createdAtUtc: when(4),
		completedAtUtc: undefined,
		publicCandidate: undefined,
		landingStatus: undefined,
		fixedBaseTip: undefined,
	};
	record(interrupted, "broken");
	record({ createdAtUtc: when(5), completedAtUtc: when(8), publicCandidate: base }, "obsolete");
	record();
	expect(await read()).toBe("已上线");
	record({ ...interrupted, currentStageStartedAtUtc: when(11) }, "broken");
	expect(await read()).toBe("这张卡没有代码提交");
	record({ ...interrupted, createdAtUtc: "unknown" }, "broken");
	expect(await read()).toBe("这张卡没有代码提交");
});
it("正式交回之后当前工作树又有新提交，既不说已上线，也不把新 HEAD 当作待发候选", async () => {
	const { repo, tip, release, record, read, task } = await example();
	record();
	release(tip);
	editAfterRelease(repo, task.workspacePath);
	expect(await read()).toBe("没进主干");
});
it("没有 publicCandidate 的断线补认，需同一操作的 prepare 回执确认收回本工作树待发引用", async () => {
	const { tip, release, record, receipt, read } = await example(true);
	release(tip);
	const directory = join(
		receipt.gitDirectory,
		"base-branch-sync",
		"durable-operations",
		"publish",
		"commands",
		"attempt",
	);
	const command = join(directory, "command.json"),
		stdout = join(directory, "stdout");
	record({ publicCandidate: undefined });
	expect(await read()).toBe("这张卡没有代码提交");
	record({ publicCandidate: undefined, lastCommandRecordPath: command });
	const offer = (seen: boolean) => {
		const value = { ok: true, outcome: "integrated", candidate: tip, base: tip, noticeRecorded: seen };
		save(stdout, value);
		save(command, {
			stage: "public-prepare",
			status: "COMPLETED",
			returncode: 0,
			cwd: receipt.worktree,
			stdoutPath: stdout,
			stdoutSha256: digest(JSON.stringify(value)),
		});
	};
	offer(false);
	expect(await read()).toBe("这张卡没有代码提交");
	offer(true);
	expect(await read()).toBe("已上线");
	save(stdout, { ok: true, outcome: "integrated", candidate: tip, base: tip, noticeRecorded: true, extra: "changed" });
	expect(await read()).toBe("这张卡没有代码提交");
});

it("没有交回原件也按同一工作树创建的提交和现网实际历史核对", async () => {
	const { tip, base, release, read, repo, task, ref } = await example();
	release(base);
	expect(await read()).toBe("进了公开主干没上线");
	release(tip);
	expect(await read()).toBe("已上线");
	repo.runGit(["update-ref", ref, base]);
	expect(await read()).toBe("没进主干");
	editAfterRelease(repo, task.workspacePath);
	expect(await read()).toBe("没进主干");
});
it("吸收别人的版本不算本卡提交，暂存、未暂存和未跟踪文件只算未提交", async () => {
	const { tip, release, read, repo, task } = await example(true);
	release(tip);
	expect(await read()).toBe("这张卡没有代码提交");
	writeFileSync(join(task.workspacePath, "new-page"), "third");
	expect(await read()).toBe("代码还没提交，没进主干");
	repo.runGit(["add", "new-page"], { workingDirectoryPath: task.workspacePath });
	expect(await read()).toBe("代码还没提交，没进主干");
});
it("工作树吸收其他卡后仍以本卡提交为准，不用新 HEAD 判断本卡是否上线", async () => {
	const { tip, release, read, repo, task, ref } = await example();
	release(tip);
	repo.runGit(["merge", "--ff-only", tip]);
	writeFileSync(join(repo.repositoryPath, "other"), "elsewhere");
	const other = repo.commitAllRepositoryFilesAtDate({
		message: "another",
		authorAndCommitterIsoDate: "2025-01-02T00:00:00Z",
	});
	repo.runGit(["update-ref", ref, other]);
	repo.runGit(["merge", "--ff-only", other], { workingDirectoryPath: task.workspacePath });
	expect(await read()).toBe("已上线");
});
it("修订提交后仅判当前历史，不能把被替代提交当作待交回", async () => {
	const { release, read, repo, task, ref } = await example();
	const cwd = { workingDirectoryPath: task.workspacePath };
	writeFileSync(join(task.workspacePath, "page"), "revised");
	repo.runGit(["commit", "--amend", "-a", "-m", "revised"], cwd);
	const tip = repo.runGit(["rev-parse", "HEAD"], cwd).stdout.trim();
	repo.runGit(["update-ref", ref, tip]);
	release(tip);
	expect(await read()).toBe("已上线");
});
it("工作树复用、目录不符或专属日志残缺时不能推断上线", async () => {
	const { read, task, receipt, release, tip, repo } = await example();
	release(tip);
	const saved = task.workspacePath;
	task.workspacePath = repo.repositoryPath;
	expect(await read()).toBe("看不出");
	task.workspacePath = saved;
	const log = join(receipt.gitDirectory, "logs", "HEAD");
	const raw = readFileSync(log, "utf8");
	writeFileSync(log, raw.replace(/ \d+ ([+-]\d{4})/u, " 1234567890 $1"));
	expect(await read()).toBe("看不出");
	writeFileSync(log, "incomplete");
	expect(await read()).toBe("看不出");
});

it("旧提交在现网也不能掩盖本轮尚未提交的改动", async () => {
	const { tip, task, read, release, record } = await example();
	release(tip);
	writeFileSync(join(task.workspacePath, "page"), "still editing");
	expect(await read()).toBe("代码还没提交，没进主干");
	record();
	expect(await read()).toBe("代码还没提交，没进主干");
});
