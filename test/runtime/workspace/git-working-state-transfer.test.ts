import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	canVerifyAgainstFrozenWorktreeIndex,
	captureGitWorkingStateForTransfer,
	computeGitWorkingStateTrees,
	createGitBundleForWorkingStateTransfer,
	fetchVerifiedGitBundleIntoRefNamespace,
	type GitWorkingStateTransferCapture,
	inspectGitWorkingStateTransferReadiness,
	materializeGitWorkingStateIntoDetachedWorktree,
	resolveGitWorkingStateTransferRefNames,
	verifyGitWorkingStateMatchesTrees,
} from "../../../src/workspace/git-working-state-transfer";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const ONE_GIBIBYTE = 1024 * 1024 * 1024;
const FIXED_TRANSFER_TIMESTAMP_SECONDS = 1_700_000_000;
const SOURCE_REF_NAMESPACE = ["task-peer-releases", "claim-1", "task-a"];
const TARGET_REF_NAMESPACE = ["task-peer-claims", "claim-1", "task-a"];
const UNICODE_UNTRACKED_PATH = "目录 with space/文件 名.txt";

function gitStdout(repository: IsolatedGitTestRepository, args: readonly string[], workingDirectoryPath?: string) {
	return repository.runGit(args, { workingDirectoryPath }).stdout.trim();
}

function listKanbanRefs(repository: IsolatedGitTestRepository): string {
	return gitStdout(repository, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/kanban/"]);
}

interface SourceTaskWorktree {
	source: IsolatedGitTestRepository;
	worktreePath: string;
	baseCommit: string;
	taskCommit: string;
	branchName: string;
}

// A：主仓库提交基线，任务工作树（linked worktree）再提交一次，然后制造各类未提交状态。
function createSourceTaskWorktreeWithMixedWorkingState(fixture: IsolatedGitTestWorkspaceFixture): SourceTaskWorktree {
	const source = fixture.createNonBareRepository({ repositoryDirectoryName: "source-project" });
	const root = source.repositoryPath;
	writeFileSync(join(root, "keep.txt"), "keep\n");
	writeFileSync(join(root, "modify.txt"), "original\n");
	writeFileSync(join(root, "delete-unstaged.txt"), "will be deleted\n");
	writeFileSync(join(root, "delete-staged.txt"), "staged deletion\n");
	writeFileSync(join(root, "run.sh"), "#!/bin/sh\necho hi\n");
	writeFileSync(join(root, "partial.txt"), "v0\n");
	writeFileSync(join(root, ".gitignore"), "*.ignored\nbuild/\n");
	symlinkSync("keep.txt", join(root, "existing-link"));
	const baseCommit = source.commitAllRepositoryFilesAtDate({
		message: "base",
		authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
	});

	const branchName = "task/ad16b-source";
	const { worktreePath } = source.createLinkedWorktree({ worktreeDirectoryName: "source-task", branchName });
	writeFileSync(join(worktreePath, "task-commit.txt"), "committed in task\n");
	const taskCommit = source.commitAllRepositoryFilesAtDate({
		message: "task work",
		authorAndCommitterIsoDate: "2026-01-02T00:00:00Z",
		workingDirectoryPath: worktreePath,
	});

	writeFileSync(join(worktreePath, "modify.txt"), "modified in worktree\n");
	unlinkSync(join(worktreePath, "delete-unstaged.txt"));
	source.runGit(["rm", "--quiet", "delete-staged.txt"], { workingDirectoryPath: worktreePath });
	chmodSync(join(worktreePath, "run.sh"), 0o755);
	unlinkSync(join(worktreePath, "existing-link"));
	symlinkSync("modify.txt", join(worktreePath, "existing-link"));
	symlinkSync("keep.txt", join(worktreePath, "new-link"));
	writeFileSync(join(worktreePath, "untracked.txt"), "untracked\n");
	mkdirSync(join(worktreePath, "目录 with space"));
	writeFileSync(join(worktreePath, UNICODE_UNTRACKED_PATH), "unicode\n");
	writeFileSync(join(worktreePath, "binary-new.bin"), Buffer.from([0, 1, 2, 255, 0, 10, 13]));
	writeFileSync(join(worktreePath, "staged-only.txt"), "staged only\n");
	source.runGit(["add", "staged-only.txt"], { workingDirectoryPath: worktreePath });
	writeFileSync(join(worktreePath, "forced.ignored"), "force added\n");
	source.runGit(["add", "-f", "forced.ignored"], { workingDirectoryPath: worktreePath });
	writeFileSync(join(worktreePath, "partial.txt"), "v1 staged\n");
	source.runGit(["add", "partial.txt"], { workingDirectoryPath: worktreePath });
	writeFileSync(join(worktreePath, "partial.txt"), "v2 worktree\n");
	mkdirSync(join(worktreePath, "build"));
	writeFileSync(join(worktreePath, "build", "output.o"), "regenerated\n");
	writeFileSync(join(worktreePath, "local.ignored"), "ignored\n");
	return { source, worktreePath, baseCommit, taskCommit, branchName };
}

function createBundlePath(fixture: IsolatedGitTestWorkspaceFixture, fileName: string): string {
	const directoryPath = join(fixture.fixtureRootDirectoryPath, "transfer-bundles");
	mkdirSync(directoryPath, { recursive: true });
	return join(directoryPath, fileName);
}

// B：调用方在抓取后执行 `git worktree add --detach <path> <head>`；fixture 只允许经 createLinkedWorktree 建工作树，
// 所以先带临时分支建，再 detach 并删掉该分支，得到同样的 detached 工作树。
function createDetachedReceiverWorktree(
	receiver: IsolatedGitTestRepository,
	worktreeDirectoryName: string,
	headCommit: string,
): string {
	const { worktreePath } = receiver.createLinkedWorktree({
		worktreeDirectoryName,
		branchName: "receiver-scratch",
		startPoint: headCommit,
	});
	receiver.runGit(["checkout", "--quiet", "--detach"], { workingDirectoryPath: worktreePath });
	receiver.runGit(["branch", "--quiet", "-D", "receiver-scratch"]);
	return worktreePath;
}

function createReceiverSharingBaseHistory(
	fixture: IsolatedGitTestWorkspaceFixture,
	source: IsolatedGitTestRepository,
): IsolatedGitTestRepository {
	const receiver = fixture.createNonBareRepository({ repositoryDirectoryName: "receiver-project" });
	receiver.runGit(["remote", "add", "origin", source.repositoryPath]);
	receiver.runGit(["fetch", "--quiet", "origin", "main"]);
	return receiver;
}

async function transferIntoReceiverWorktree(options: {
	fixture: IsolatedGitTestWorkspaceFixture;
	source: IsolatedGitTestRepository;
	receiver: IsolatedGitTestRepository;
	capture: GitWorkingStateTransferCapture;
	prerequisiteHaveCommits: readonly string[];
	bundleFileName: string;
}): Promise<{ receiverWorktreePath: string; prerequisiteCommits: string[] }> {
	const bundlePath = createBundlePath(options.fixture, options.bundleFileName);
	const bundle = await createGitBundleForWorkingStateTransfer({
		repoPath: options.source.repositoryPath,
		refNames: [options.capture.refNames.head, options.capture.refNames.index, options.capture.refNames.worktree],
		prerequisiteHaveCommits: options.prerequisiteHaveCommits,
		bundlePath,
	});
	expect(bundle.byteLength).toBe(readFileSync(bundlePath).length);
	expect(bundle.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
	const fetched = await fetchVerifiedGitBundleIntoRefNamespace({
		repoPath: options.receiver.repositoryPath,
		bundlePath,
		sourceRefNames: options.capture.refNames,
		targetRefNamespace: TARGET_REF_NAMESPACE,
	});
	expect(fetched).toEqual({
		head: options.capture.headCommit,
		index: options.capture.indexCommit,
		worktree: options.capture.worktreeCommit,
	});
	const receiverWorktreePath = createDetachedReceiverWorktree(options.receiver, "receiver-task", fetched.head);
	await materializeGitWorkingStateIntoDetachedWorktree({
		worktreePath: receiverWorktreePath,
		indexCommit: fetched.index,
		worktreeCommit: fetched.worktree,
	});
	return { receiverWorktreePath, prerequisiteCommits: bundle.prerequisiteCommits };
}

function createSingleRepositoryWithBaseCommit(fixture: IsolatedGitTestWorkspaceFixture, name = "single-project") {
	const repository = fixture.createNonBareRepository({ repositoryDirectoryName: name });
	writeFileSync(join(repository.repositoryPath, "keep.txt"), "keep\n");
	writeFileSync(join(repository.repositoryPath, "other.txt"), "other\n");
	const baseCommit = repository.commitAllRepositoryFilesAtDate({
		message: "base",
		authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
	});
	return { repository, baseCommit };
}

async function inspectBlockerCodes(worktreePath: string, maximumTransferBytes = ONE_GIBIBYTE) {
	const readiness = await inspectGitWorkingStateTransferReadiness({
		worktreePath,
		maximumTransferBytes,
		prerequisiteHaveCommits: [],
	});
	return { readiness, codes: readiness.blockers.map((blocker) => blocker.code).sort() };
}

// 单个往返用例要起数十个 git 进程（fixture 每条命令后还要核验仓库边界）；负载下放宽到 60s，避免撞上默认 15s。
describe("git working state transfer", { timeout: 60_000 }, () => {
	it("往返交接：修改、删除、模式位、符号链接、未跟踪、仅暂存、暂存但被忽略、部分暂存都逐字节还原", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { source, worktreePath, baseCommit, taskCommit, branchName } =
			createSourceTaskWorktreeWithMixedWorkingState(fixture);
		const realIndexPath = gitStdout(
			source,
			["rev-parse", "--path-format=absolute", "--git-path", "index"],
			worktreePath,
		);
		const realIndexBytesBefore = readFileSync(realIndexPath);

		const readiness = await inspectGitWorkingStateTransferReadiness({
			worktreePath,
			maximumTransferBytes: ONE_GIBIBYTE,
			prerequisiteHaveCommits: [baseCommit],
		});
		expect(readiness.blockers).toEqual([]);
		expect(readiness.objectFormat).toBe("sha1");
		expect(readiness.notices.map((notice) => notice.code)).toEqual(["ignored_files_not_transferred"]);
		expect(readiness.estimatedTransferBytes).toBeGreaterThan(0);
		expect(readiness.largestSources.map((entry) => entry.path)).toContain("modify.txt");
		expect(readiness.largestSources.map((entry) => entry.path)).not.toContain("local.ignored");

		const trees = await computeGitWorkingStateTrees(worktreePath);
		expect(trees.headCommit).toBe(taskCommit);
		expect(listKanbanRefs(source)).toBe("");

		const capture = await captureGitWorkingStateForTransfer({
			worktreePath,
			refNamespace: SOURCE_REF_NAMESPACE,
			commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
		});
		expect(capture).toMatchObject({ ...trees, objectFormat: "sha1", headBranchName: branchName });
		expect(capture.refNames).toEqual(resolveGitWorkingStateTransferRefNames(SOURCE_REF_NAMESPACE));
		expect(gitStdout(source, ["rev-parse", `${capture.indexCommit}^1`, `${capture.worktreeCommit}^1`])).toBe(
			`${capture.headCommit}\n${capture.indexCommit}`,
		);
		expect(gitStdout(source, ["rev-parse", capture.refNames.worktree])).toBe(capture.worktreeCommit);
		// 固定身份与时间戳：重试得到完全相同的提交号。
		const retriedCapture = await captureGitWorkingStateForTransfer({
			worktreePath,
			refNamespace: SOURCE_REF_NAMESPACE,
			commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
		});
		expect(retriedCapture).toEqual(capture);
		expect(readFileSync(realIndexPath).equals(realIndexBytesBefore)).toBe(true);

		const receiver = createReceiverSharingBaseHistory(fixture, source);
		const { receiverWorktreePath, prerequisiteCommits } = await transferIntoReceiverWorktree({
			fixture,
			source,
			receiver,
			capture,
			prerequisiteHaveCommits: [baseCommit],
			bundleFileName: "round-trip.bundle",
		});
		expect(prerequisiteCommits).toEqual([baseCommit]);

		expect(
			await verifyGitWorkingStateMatchesTrees({ worktreePath: receiverWorktreePath, expected: capture }),
		).toEqual({
			matches: true,
		});
		expect(await computeGitWorkingStateTrees(receiverWorktreePath)).toEqual(trees);
		expect(readFileSync(join(receiverWorktreePath, "modify.txt"), "utf8")).toBe("modified in worktree\n");
		expect(readFileSync(join(receiverWorktreePath, "partial.txt"), "utf8")).toBe("v2 worktree\n");
		expect(gitStdout(receiver, ["show", ":partial.txt"], receiverWorktreePath)).toBe("v1 staged");
		expect(readFileSync(join(receiverWorktreePath, "forced.ignored"), "utf8")).toBe("force added\n");
		expect(readFileSync(join(receiverWorktreePath, UNICODE_UNTRACKED_PATH), "utf8")).toBe("unicode\n");
		expect(readFileSync(join(receiverWorktreePath, "binary-new.bin"))).toEqual(
			Buffer.from([0, 1, 2, 255, 0, 10, 13]),
		);
		expect(lstatSync(join(receiverWorktreePath, "run.sh")).mode & 0o111).not.toBe(0);
		expect(readlinkSync(join(receiverWorktreePath, "existing-link"))).toBe("modify.txt");
		expect(readlinkSync(join(receiverWorktreePath, "new-link"))).toBe("keep.txt");
		expect(existsSync(join(receiverWorktreePath, "delete-unstaged.txt"))).toBe(false);
		expect(existsSync(join(receiverWorktreePath, "delete-staged.txt"))).toBe(false);
		expect(existsSync(join(receiverWorktreePath, "build"))).toBe(false);
		expect(existsSync(join(receiverWorktreePath, "local.ignored"))).toBe(false);
		const statusArguments = ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"];
		expect(gitStdout(receiver, statusArguments, receiverWorktreePath)).toBe(
			gitStdout(source, statusArguments, worktreePath),
		);

		// A 落定时的核验：未变化则通过；冻结后改文件、加未跟踪文件、改暂存区都能查出来。
		expect(await verifyGitWorkingStateMatchesTrees({ worktreePath, expected: capture })).toEqual({ matches: true });
		writeFileSync(join(worktreePath, "keep.txt"), "changed after freeze\n");
		writeFileSync(join(worktreePath, "late-untracked.txt"), "late\n");
		source.runGit(["add", "staged-only.txt", "modify.txt"], { workingDirectoryPath: worktreePath });
		const afterFreeze = await verifyGitWorkingStateMatchesTrees({ worktreePath, expected: capture });
		expect(afterFreeze.matches).toBe(false);
		const mismatchText = afterFreeze.matches ? "" : afterFreeze.mismatches.join("\n");
		expect(mismatchText).toContain("keep.txt");
		expect(mismatchText).toContain("late-untracked.txt");
		expect(mismatchText).toContain("暂存区树应为");
	});

	it("冻结时留下的 index 作停写核验基准：只碰 mtime 仍通过，改内容后拨回 mtime 也查得出；基准缺失或对不上时退回全量哈希", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { source, worktreePath } = createSourceTaskWorktreeWithMixedWorkingState(fixture);
		const realIndexPath = gitStdout(
			source,
			["rev-parse", "--path-format=absolute", "--git-path", "index"],
			worktreePath,
		);
		const realIndexBytesBefore = readFileSync(realIndexPath);
		const frozenWorktreeIndexPath = join(fixture.fixtureRootDirectoryPath, "frozen-worktree-index");
		const capture = await captureGitWorkingStateForTransfer({
			worktreePath,
			refNamespace: SOURCE_REF_NAMESPACE,
			commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
			retainedFrozenWorktreeIndexPath: frozenWorktreeIndexPath,
		});
		expect(existsSync(frozenWorktreeIndexPath)).toBe(true);
		// 种子换成真实 index 的副本不改变结果：与另算一遍的 H / I / W 相同，真实 index 原样不动。
		expect(await computeGitWorkingStateTrees(worktreePath)).toEqual({
			headCommit: capture.headCommit,
			indexTree: capture.indexTree,
			worktreeTree: capture.worktreeTree,
		});
		expect(readFileSync(realIndexPath).equals(realIndexBytesBefore)).toBe(true);
		const verifyAgainstFrozenIndex = (indexPath: string) =>
			verifyGitWorkingStateMatchesTrees({ worktreePath, expected: capture, frozenWorktreeIndexPath: indexPath });
		const frozenIndexUsable = (indexPath: string) =>
			canVerifyAgainstFrozenWorktreeIndex({
				worktreePath,
				frozenWorktreeIndexPath: indexPath,
				expectedWorktreeTree: capture.worktreeTree,
			});
		// 下面「只碰 mtime」「改内容拨回 mtime」两步走的是 stat 快速路径，不是全量哈希。
		expect(await frozenIndexUsable(frozenWorktreeIndexPath)).toBe(true);
		expect(await verifyAgainstFrozenIndex(frozenWorktreeIndexPath)).toEqual({ matches: true });

		// 只碰 mtime：stat 变了会重新哈希，内容没变仍通过。
		const keepPath = join(worktreePath, "keep.txt");
		const keepStatAtFreeze = statSync(keepPath);
		const later = new Date(Date.now() + 60_000);
		utimesSync(keepPath, later, later);
		expect(await verifyAgainstFrozenIndex(frozenWorktreeIndexPath)).toEqual({ matches: true });

		// 同样大小改内容，再把 mtime 拨回冻结时的值：ctime 仍然变了（或该条目在冻结时就被当成 racy），照样查得出。
		expect(readFileSync(keepPath, "utf8")).toBe("keep\n");
		writeFileSync(keepPath, "KEEP\n");
		utimesSync(keepPath, keepStatAtFreeze.atime, keepStatAtFreeze.mtime);
		const tampered = await verifyAgainstFrozenIndex(frozenWorktreeIndexPath);
		expect(tampered.matches).toBe(false);
		expect(tampered.matches ? "" : tampered.mismatches.join("\n")).toContain("keep.txt");

		// 基准缺失：退回全量哈希，同样查得出。
		expect(await frozenIndexUsable(join(fixture.fixtureRootDirectoryPath, "no-such-index"))).toBe(false);
		const withoutBaseline = await verifyAgainstFrozenIndex(join(fixture.fixtureRootDirectoryPath, "no-such-index"));
		expect(withoutBaseline.matches).toBe(false);

		// 基准对不上（换成树为 I 的真实 index）：退回全量哈希；工作区恢复原样后照常通过。
		writeFileSync(keepPath, "keep\n");
		copyFileSync(realIndexPath, frozenWorktreeIndexPath);
		expect(await frozenIndexUsable(frozenWorktreeIndexPath)).toBe(false);
		expect(await verifyAgainstFrozenIndex(frozenWorktreeIndexPath)).toEqual({ matches: true });
		writeFileSync(join(worktreePath, "late-untracked.txt"), "late\n");
		const lateUntracked = await verifyAgainstFrozenIndex(frozenWorktreeIndexPath);
		expect(lateUntracked.matches ? "" : lateUntracked.mismatches.join("\n")).toContain("late-untracked.txt");
	});

	it("冻结后只改了影响内容换算的设置（info/attributes 的换行归一化）：文件 stat 没变也不走 stat 路径，与全量哈希结论一致", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { source, worktreePath } = createSourceTaskWorktreeWithMixedWorkingState(fixture);
		writeFileSync(join(worktreePath, "crlf.txt"), "first\r\nsecond\r\n");
		const frozenWorktreeIndexPath = join(fixture.fixtureRootDirectoryPath, "frozen-worktree-index");
		const capture = await captureGitWorkingStateForTransfer({
			worktreePath,
			refNamespace: SOURCE_REF_NAMESPACE,
			commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
			retainedFrozenWorktreeIndexPath: frozenWorktreeIndexPath,
		});
		const usable = () =>
			canVerifyAgainstFrozenWorktreeIndex({
				worktreePath,
				frozenWorktreeIndexPath,
				expectedWorktreeTree: capture.worktreeTree,
			});
		expect(await usable()).toBe(true);
		const infoAttributesPath = gitStdout(
			source,
			["rev-parse", "--path-format=absolute", "--git-path", "info/attributes"],
			worktreePath,
		);
		mkdirSync(dirname(infoAttributesPath), { recursive: true });
		writeFileSync(infoAttributesPath, "*.txt text eol=lf\n");
		expect(await usable()).toBe(false);
		const withChangedAttributes = await verifyGitWorkingStateMatchesTrees({
			worktreePath,
			expected: capture,
			frozenWorktreeIndexPath,
		});
		expect(withChangedAttributes.matches).toBe(false);
		expect(withChangedAttributes).toEqual(
			await verifyGitWorkingStateMatchesTrees({ worktreePath, expected: capture }),
		);
		// 设置改回去：指纹又对得上，按 stat 判断通过。
		rmSync(infoAttributesPath);
		expect(await usable()).toBe(true);
		expect(
			await verifyGitWorkingStateMatchesTrees({ worktreePath, expected: capture, frozenWorktreeIndexPath }),
		).toEqual({ matches: true });
		// 同理 core.autocrlf 这类配置。
		source.runGit(["config", "core.autocrlf", "input"]);
		expect(await usable()).toBe(false);
	});

	it("接收方额外的 exclude 规则藏不住已交接的文件：物化后核验通过，之后改动仍被查出", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { source, worktreePath, baseCommit } = createSourceTaskWorktreeWithMixedWorkingState(fixture);
		const capture = await captureGitWorkingStateForTransfer({
			worktreePath,
			refNamespace: SOURCE_REF_NAMESPACE,
			commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
		});
		const receiver = createReceiverSharingBaseHistory(fixture, source);
		const receiverExcludesPath = join(fixture.fixtureRootDirectoryPath, "receiver-only-excludes");
		writeFileSync(receiverExcludesPath, "untracked.txt\n*.sh\n*.bin\nnew-link\n目录 with space/\n");
		receiver.runGit(["config", "core.excludesFile", receiverExcludesPath]);

		const { receiverWorktreePath } = await transferIntoReceiverWorktree({
			fixture,
			source,
			receiver,
			capture,
			prerequisiteHaveCommits: [baseCommit],
			bundleFileName: "receiver-excludes.bundle",
		});
		expect(
			await verifyGitWorkingStateMatchesTrees({ worktreePath: receiverWorktreePath, expected: capture }),
		).toEqual({
			matches: true,
		});

		writeFileSync(join(receiverWorktreePath, "untracked.txt"), "tampered on receiver\n");
		unlinkSync(join(receiverWorktreePath, "binary-new.bin"));
		const tampered = await verifyGitWorkingStateMatchesTrees({
			worktreePath: receiverWorktreePath,
			expected: capture,
		});
		expect(tampered.matches).toBe(false);
		const mismatchText = tampered.matches ? "" : tampered.mismatches.join("\n");
		expect(mismatchText).toContain("untracked.txt");
		expect(mismatchText).toContain("binary-new.bin");
	});

	it("没有共同 have 时 bundle 含完整历史，detached HEAD 不记录分支名", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { source, worktreePath } = createSourceTaskWorktreeWithMixedWorkingState(fixture);
		source.runGit(["checkout", "--quiet", "--detach"], { workingDirectoryPath: worktreePath });
		const capture = await captureGitWorkingStateForTransfer({
			worktreePath,
			refNamespace: SOURCE_REF_NAMESPACE,
			commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
		});
		expect(capture.headBranchName).toBeNull();

		const receiver = fixture.createNonBareRepository({ repositoryDirectoryName: "empty-receiver" });
		const { receiverWorktreePath, prerequisiteCommits } = await transferIntoReceiverWorktree({
			fixture,
			source,
			receiver,
			capture,
			prerequisiteHaveCommits: [],
			bundleFileName: "complete.bundle",
		});
		expect(prerequisiteCommits).toEqual([]);
		expect(
			await verifyGitWorkingStateMatchesTrees({ worktreePath: receiverWorktreePath, expected: capture }),
		).toEqual({
			matches: true,
		});
	});

	it("不合法、未知、无关的 have 被丢弃而不失败；have 等于 HEAD 时三个 ref 仍全部打进 bundle", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { source, worktreePath, baseCommit, taskCommit } = createSourceTaskWorktreeWithMixedWorkingState(fixture);
		const capture = await captureGitWorkingStateForTransfer({
			worktreePath,
			refNamespace: SOURCE_REF_NAMESPACE,
			commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
		});
		source.runGit(["checkout", "--quiet", "--orphan", "unrelated-history"]);
		source.runGit(["rm", "-r", "--quiet", "--cached", "."]);
		writeFileSync(join(source.repositoryPath, "unrelated.txt"), "unrelated\n");
		source.runGit(["add", "unrelated.txt"]);
		source.runGit(["commit", "--quiet", "-m", "unrelated root"]);
		const unrelatedCommit = gitStdout(source, ["rev-parse", "HEAD"]);
		const refNames = [capture.refNames.head, capture.refNames.index, capture.refNames.worktree];
		const bogusHaves = [
			"not-a-sha",
			"--output=/tmp/should-not-exist",
			`^${baseCommit}`,
			"0".repeat(40),
			"a".repeat(64),
			baseCommit.toUpperCase(),
			gitStdout(source, ["rev-parse", `${baseCommit}^{tree}`]),
			unrelatedCommit,
		];

		const withOnlyBogusHaves = await createGitBundleForWorkingStateTransfer({
			repoPath: source.repositoryPath,
			refNames,
			prerequisiteHaveCommits: bogusHaves,
			bundlePath: createBundlePath(fixture, "bogus-haves.bundle"),
		});
		expect(withOnlyBogusHaves.prerequisiteCommits).toEqual([]);

		const withOneUsableHave = await createGitBundleForWorkingStateTransfer({
			repoPath: source.repositoryPath,
			refNames,
			prerequisiteHaveCommits: [...bogusHaves, baseCommit],
			bundlePath: createBundlePath(fixture, "mixed-haves.bundle"),
		});
		expect(withOneUsableHave.prerequisiteCommits).toEqual([baseCommit]);
		expect(withOneUsableHave.byteLength).toBeLessThan(withOnlyBogusHaves.byteLength);

		// 接收方声称已有 HEAD：直接排除 HEAD 会让 git 静默丢掉 head ref，改为以 HEAD 的父提交为前置。
		const receiver = createReceiverSharingBaseHistory(fixture, source);
		const { receiverWorktreePath, prerequisiteCommits } = await transferIntoReceiverWorktree({
			fixture,
			source,
			receiver,
			capture,
			prerequisiteHaveCommits: [taskCommit],
			bundleFileName: "have-equals-head.bundle",
		});
		expect(prerequisiteCommits).toEqual([baseCommit]);
		expect(
			await verifyGitWorkingStateMatchesTrees({ worktreePath: receiverWorktreePath, expected: capture }),
		).toEqual({
			matches: true,
		});
	});

	it("接收方拒绝 ref 不恰好是预期三个、或提交链结构不对的 bundle，且不留下目标 ref", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { source, worktreePath, baseCommit, taskCommit } = createSourceTaskWorktreeWithMixedWorkingState(fixture);
		const capture = await captureGitWorkingStateForTransfer({
			worktreePath,
			refNamespace: SOURCE_REF_NAMESPACE,
			commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
		});
		const receiver = fixture.createNonBareRepository({ repositoryDirectoryName: "strict-receiver" });

		const missingWorktreeRefBundlePath = createBundlePath(fixture, "two-refs.bundle");
		await createGitBundleForWorkingStateTransfer({
			repoPath: source.repositoryPath,
			refNames: [capture.refNames.head, capture.refNames.index],
			prerequisiteHaveCommits: [],
			bundlePath: missingWorktreeRefBundlePath,
		});
		await expect(
			fetchVerifiedGitBundleIntoRefNamespace({
				repoPath: receiver.repositoryPath,
				bundlePath: missingWorktreeRefBundlePath,
				sourceRefNames: capture.refNames,
				targetRefNamespace: TARGET_REF_NAMESPACE,
			}),
		).rejects.toThrow(/worktree/);

		const completeBundlePath = createBundlePath(fixture, "complete.bundle");
		await createGitBundleForWorkingStateTransfer({
			repoPath: source.repositoryPath,
			refNames: [capture.refNames.head, capture.refNames.index, capture.refNames.worktree],
			prerequisiteHaveCommits: [],
			bundlePath: completeBundlePath,
		});
		await expect(
			fetchVerifiedGitBundleIntoRefNamespace({
				repoPath: receiver.repositoryPath,
				bundlePath: completeBundlePath,
				sourceRefNames: resolveGitWorkingStateTransferRefNames(["task-peer-releases", "other-claim", "task-a"]),
				targetRefNamespace: TARGET_REF_NAMESPACE,
			}),
		).rejects.toThrow(/缺少或重复/);

		// 名字对、结构不对：index 不以 head 为父提交。
		const forgedRefNames = resolveGitWorkingStateTransferRefNames(["forged"]);
		source.runGit(["update-ref", forgedRefNames.head, taskCommit]);
		source.runGit(["update-ref", forgedRefNames.index, baseCommit]);
		source.runGit(["update-ref", forgedRefNames.worktree, capture.worktreeCommit]);
		const forgedBundlePath = createBundlePath(fixture, "forged.bundle");
		await createGitBundleForWorkingStateTransfer({
			repoPath: source.repositoryPath,
			refNames: [forgedRefNames.head, forgedRefNames.index, forgedRefNames.worktree],
			prerequisiteHaveCommits: [],
			bundlePath: forgedBundlePath,
		});
		await expect(
			fetchVerifiedGitBundleIntoRefNamespace({
				repoPath: receiver.repositoryPath,
				bundlePath: forgedBundlePath,
				sourceRefNames: forgedRefNames,
				targetRefNamespace: TARGET_REF_NAMESPACE,
			}),
		).rejects.toThrow(/唯一父提交/);
		expect(listKanbanRefs(receiver)).toBe("");

		await expect(
			fetchVerifiedGitBundleIntoRefNamespace({
				repoPath: receiver.repositoryPath,
				bundlePath: completeBundlePath,
				sourceRefNames: { ...capture.refNames, head: "refs/heads/main" },
				targetRefNamespace: TARGET_REF_NAMESPACE,
			}),
		).rejects.toThrow(/ref 名不合法/);
		await expect(
			captureGitWorkingStateForTransfer({
				worktreePath,
				refNamespace: ["task-peer-releases", ".."],
				commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
			}),
		).rejects.toThrow(/命名空间不合法/);
		await expect(
			materializeGitWorkingStateIntoDetachedWorktree({
				worktreePath,
				indexCommit: "--output=/tmp/x",
				worktreeCommit: capture.worktreeCommit,
			}),
		).rejects.toThrow(/不是合法的完整 Git 对象号/);
	});

	it("阻断项：未解决冲突与进行中的 merge", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { repository } = createSingleRepositoryWithBaseCommit(fixture);
		const root = repository.repositoryPath;
		repository.runGit(["checkout", "--quiet", "-b", "side"]);
		writeFileSync(join(root, "keep.txt"), "side change\n");
		writeFileSync(join(root, "side-only.txt"), "side\n");
		repository.commitAllRepositoryFilesAtDate({ message: "side", authorAndCommitterIsoDate: "2026-01-02T00:00:00Z" });
		repository.runGit(["checkout", "--quiet", "main"]);
		writeFileSync(join(root, "other.txt"), "main change\n");
		repository.commitAllRepositoryFilesAtDate({ message: "main", authorAndCommitterIsoDate: "2026-01-03T00:00:00Z" });

		repository.runGit(["merge", "--quiet", "--no-ff", "--no-commit", "side"]);
		expect((await inspectBlockerCodes(root)).codes).toEqual(["operation_in_progress"]);
		repository.runGit(["merge", "--abort"]);

		writeFileSync(join(root, "keep.txt"), "main conflicting change\n");
		repository.commitAllRepositoryFilesAtDate({
			message: "conflict",
			authorAndCommitterIsoDate: "2026-01-04T00:00:00Z",
		});
		repository.runGit(["merge", "--quiet", "side"], { expectedExitCodes: [1] });
		const { readiness, codes } = await inspectBlockerCodes(root);
		expect(codes).toEqual(["operation_in_progress", "unmerged_index_entries"]);
		expect(readiness.blockers.find((blocker) => blocker.code === "unmerged_index_entries")?.paths).toEqual([
			"keep.txt",
		]);
	});

	it("阻断项：暂存区里的 gitlink 与未跟踪的嵌套仓库（含尚无提交的）", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { repository, baseCommit } = createSingleRepositoryWithBaseCommit(fixture);
		repository.runGit(["update-index", "--add", "--cacheinfo", `160000,${baseCommit},vendored-submodule`]);
		repository.runGit(["init", "--quiet", "nested-without-commits"]);
		const { readiness, codes } = await inspectBlockerCodes(repository.repositoryPath);
		expect(codes).toEqual(["gitlink_or_submodule_present"]);
		expect(readiness.blockers[0]?.paths).toEqual(["nested-without-commits", "vendored-submodule"]);
	});

	it("阻断项：工作区树里的路径带 filter 属性（显式 -filter 不算）", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { repository } = createSingleRepositoryWithBaseCommit(fixture);
		const root = repository.repositoryPath;
		writeFileSync(join(root, ".gitattributes"), "*.bin filter=lfs\nplain.bin -filter\n");
		writeFileSync(join(root, "asset.bin"), "pretend lfs pointer\n");
		writeFileSync(join(root, "plain.bin"), "plain\n");
		const { readiness, codes } = await inspectBlockerCodes(root);
		expect(codes).toEqual(["filter_attribute_on_path"]);
		expect(readiness.blockers[0]?.paths).toEqual(["asset.bin"]);
	});

	it("阻断项：intent-to-add、skip-worktree 与 assume-unchanged 条目", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { repository } = createSingleRepositoryWithBaseCommit(fixture);
		const root = repository.repositoryPath;
		writeFileSync(join(root, "planned.txt"), "planned\n");
		repository.runGit(["add", "-N", "planned.txt"]);
		repository.runGit(["update-index", "--skip-worktree", "keep.txt"]);
		repository.runGit(["update-index", "--assume-unchanged", "other.txt"]);
		const { readiness, codes } = await inspectBlockerCodes(root);
		expect(codes).toEqual(["intent_to_add_entries", "skip_worktree_or_assume_unchanged_entries"]);
		const pathsByCode = new Map(readiness.blockers.map((blocker) => [blocker.code, blocker.paths]));
		expect(pathsByCode.get("intent_to_add_entries")).toEqual(["planned.txt"]);
		expect(pathsByCode.get("skip_worktree_or_assume_unchanged_entries")).toEqual(["keep.txt", "other.txt"]);
	});

	it("阻断项：sparse checkout 与浅克隆", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { repository, baseCommit } = createSingleRepositoryWithBaseCommit(fixture);
		repository.runGit(["config", "core.sparseCheckout", "true"]);
		const commonDirectoryPath = gitStdout(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
		writeFileSync(join(commonDirectoryPath, "shallow"), `${baseCommit}\n`);
		expect((await inspectBlockerCodes(repository.repositoryPath)).codes).toEqual([
			"shallow_repository",
			"sparse_checkout_enabled",
		]);
	});

	it("阻断项：超过体积上限（原始大小超限时不收录对象；估算超限时按对象体积判定）", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { repository } = createSingleRepositoryWithBaseCommit(fixture);
		const root = repository.repositoryPath;

		const clean = await inspectBlockerCodes(root, 1);
		expect(clean.codes).toEqual(["estimated_transfer_size_exceeds_limit"]);
		expect(clean.readiness.blockers[0]?.detail).toContain("预计传输");
		expect(clean.readiness.estimatedTransferBytes).toBeGreaterThan(1);

		writeFileSync(join(root, "large.dat"), Buffer.alloc(4096, 7));
		const largeBlob = gitStdout(repository, ["hash-object", "large.dat"]);
		const oversized = await inspectBlockerCodes(root, 1024);
		expect(oversized.codes).toEqual(["transfer_size_exceeds_limit"]);
		expect(oversized.readiness.blockers[0]?.detail).toContain("原始大小");
		expect(oversized.readiness.estimatedTransferBytes).toBe(4096);
		expect(oversized.readiness.largestSources).toEqual([{ path: "large.dat", bytes: 4096 }]);
		repository.runGit(["cat-file", "-e", largeBlob], { expectedExitCodes: [1, 128] });
	});

	it("提示：stash、上游配置与被忽略文件不随交接", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { repository } = createSingleRepositoryWithBaseCommit(fixture);
		const root = repository.repositoryPath;
		writeFileSync(join(root, "keep.txt"), "stashed change\n");
		repository.runGit(["stash", "push", "--quiet", "-m", "parked"]);
		repository.runGit(["config", "branch.main.remote", "origin"]);
		repository.runGit(["config", "branch.main.merge", "refs/heads/main"]);
		writeFileSync(join(root, ".gitignore"), "*.log\n");
		writeFileSync(join(root, "debug.log"), "log\n");
		const { readiness, codes } = await inspectBlockerCodes(root);
		expect(codes).toEqual([]);
		expect(readiness.notices.map((notice) => notice.code).sort()).toEqual([
			"ignored_files_not_transferred",
			"stash_entries_not_transferred",
			"upstream_configuration_not_transferred",
		]);
		expect(readiness.notices.find((notice) => notice.code === "stash_entries_not_transferred")?.detail).toContain(
			"1 条",
		);
	});

	it("partial clone / promisor 配置下打包排除提交只走本地批量探测，不触发远端 lazy fetch", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { source, worktreePath, baseCommit } = createSourceTaskWorktreeWithMixedWorkingState(fixture);
		const capture = await captureGitWorkingStateForTransfer({
			worktreePath,
			refNamespace: SOURCE_REF_NAMESPACE,
			commitTimestampEpochSeconds: FIXED_TRANSFER_TIMESTAMP_SECONDS,
		});
		const brokenPromisorPath = join(source.repositoryPath, "..", "broken-promisor-dir");
		mkdirSync(brokenPromisorPath, { recursive: true });
		source.runGit(["config", "extensions.partialClone", "origin"]);
		source.runGit(["remote", "add", "origin", brokenPromisorPath]);
		source.runGit(["config", "remote.origin.promisor", "true"]);
		source.runGit(["config", "remote.origin.partialclonefilter", "blob:none"]);

		const created = await createGitBundleForWorkingStateTransfer({
			repoPath: source.repositoryPath,
			refNames: [capture.refNames.head, capture.refNames.index, capture.refNames.worktree],
			prerequisiteHaveCommits: ["0".repeat(40), "a".repeat(40), baseCommit],
			bundlePath: createBundlePath(fixture, "partial-clone-haves.bundle"),
		});
		expect(created.prerequisiteCommits).toEqual([baseCommit]);
	});

	it("F7：工作树交接预检接入统一排除策略，阻断未跟踪/新增暂存凭据与未忽略构建依赖目录，同时放行 Cargo.lock 等正当依赖锁文件", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { repository } = createSingleRepositoryWithBaseCommit(fixture);
		const root = repository.repositoryPath;

		// 正常源码依赖锁文件（如 Cargo.lock / yarn.lock）不能被 .lock 瞬态规则误杀
		writeFileSync(join(root, "Cargo.lock"), "# cargo lockfile\n");
		writeFileSync(join(root, "yarn.lock"), "# yarn lockfile\n");
		expect((await inspectBlockerCodes(root)).codes).toEqual([]);

		// 未跟踪的凭据（auth.json）与未忽略的 node_modules 必须阻断且不进临时对象库
		writeFileSync(join(root, "auth.json"), '{"token":"secret"}\n');
		mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
		const blockedUntracked = await inspectBlockerCodes(root);
		expect(blockedUntracked.codes).toContain("excluded_sensitive_or_transient_path");
		const blockerPaths =
			blockedUntracked.readiness.blockers.find((b) => b.code === "excluded_sensitive_or_transient_path")?.paths ??
			[];
		expect(blockerPaths).toContain("auth.json");
		expect(blockerPaths).toContain("node_modules/pkg/index.js");

		// 新增暂存的私钥文件与新增暂存的 node_modules 同样必须阻断（FR1）
		rmSync(join(root, "auth.json"));
		rmSync(join(root, "node_modules"), { recursive: true, force: true });
		writeFileSync(join(root, "deploy.pem"), "-----BEGIN PRIVATE KEY-----\n");
		mkdirSync(join(root, "node_modules", "staged-pkg"), { recursive: true });
		writeFileSync(join(root, "node_modules", "staged-pkg", "index.js"), "module.exports = 2;\n");
		repository.runGit(["add", "deploy.pem", "node_modules/staged-pkg/index.js"]);
		const blockedStaged = await inspectBlockerCodes(root);
		expect(blockedStaged.codes).toContain("excluded_sensitive_or_transient_path");
		const stagedBlockerPaths =
			blockedStaged.readiness.blockers.find((b) => b.code === "excluded_sensitive_or_transient_path")?.paths ?? [];
		expect(stagedBlockerPaths).toContain("deploy.pem");
		expect(stagedBlockerPaths).toContain("node_modules/staged-pkg/index.js");

		// 已跟踪的凭据文件（如历史已提交的 auth.json）发生工作区修改时，也必须被负向排除策略阻断（FR1）
		repository.runGit(["reset", "--", "deploy.pem", "node_modules/staged-pkg/index.js"]);
		rmSync(join(root, "deploy.pem"));
		rmSync(join(root, "node_modules"), { recursive: true, force: true });
		writeFileSync(join(root, "auth.json"), '{"placeholder":true}\n');
		repository.runGit(["add", "auth.json"]);
		repository.runGit(["commit", "-m", "track placeholder auth.json"]);
		expect((await inspectBlockerCodes(root)).codes).toEqual([]);
		writeFileSync(join(root, "auth.json"), '{"token":"live-secret"}\n');
		const blockedModifiedTracked = await inspectBlockerCodes(root);
		expect(blockedModifiedTracked.codes).toContain("excluded_sensitive_or_transient_path");
		expect(
			blockedModifiedTracked.readiness.blockers.find((b) => b.code === "excluded_sensitive_or_transient_path")
				?.paths,
		).toContain("auth.json");
	});
});
