// 跨实例交接任务的 Git 工作状态（源实例 A → 接收实例 B；两侧文件系统、git common dir、HOME 与全局 excludes 都可能不同）。
//
// 用三个身份描述一个任务工作树：
// - H（headCommit）：HEAD 指向的提交。
// - I（indexTree）：真实 index 的树，即暂存区状态。
// - W（worktreeTree）：工作区的树。做法是临时 index 先 `read-tree I`，再 `add -A`，再 `write-tree`。
//   种子取 I 而不是 H：已暂存但命中 ignore 规则的文件（`add -f` 加入的）在临时 index 里仍是 tracked，`add -A` 照常收录；
//   从 H 起步会把它们当成「未跟踪且被忽略」漏掉。被忽略且未跟踪的文件不传，由 B 自行再生。
// 交接时 I、W 各包成一个提交（I 的父提交是 H，W 的父提交是 I），三个 ref 写在共享命名空间
// `refs/kanban/<namespace>/{head,index,worktree}` 下，经 `git bundle` 交给 B。
//
// bundle 来自另一台机器，B 一律当作不可信输入：先 `bundle verify`，只接受恰好三个预期 ref 且没有其他 capability 的 bundle，
// 以 `transfer.fsckObjects` 抓取后再核对提交链结构（W 的唯一父提交是 I，I 的唯一父提交是 H）。B 物化后，两侧用同一组
// 树逐字节核验：B 在物化完成后核验，A 在落定时再核验一次，证明冻结之后工作树没有变化。
//
// 本模块只读写 Git 对象、临时 index 与 `refs/kanban/` 下的 ref；绝不改真实 index（只读计算都在真实 index 的临时副本上做），
// 也不碰分支、HEAD 与 stash。外部传入的提交号一律严格校验为 40/64 位小写十六进制，命令行上的修订号放在
// `--end-of-options` 之后；ref 名与文件路径都由本模块生成或严格校验。

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdtemp, open, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { createGitProcessEnv } from "../core/git-process-env";
import { evaluateMigrationCoverageExclusion } from "../peer-kanban-instance-access/migration-coverage-exclusion-policy";
import { filterLocalExistingGitCommitOids, type RunGitOptions, runGit } from "./git-utils";

export type GitObjectFormat = "sha1" | "sha256";

export interface GitWorkingStateTrees {
	headCommit: string;
	indexTree: string;
	worktreeTree: string;
}

export interface GitWorkingStateTransferCapture extends GitWorkingStateTrees {
	objectFormat: GitObjectFormat;
	headBranchName: string | null;
	indexCommit: string;
	worktreeCommit: string;
	refNames: { head: string; index: string; worktree: string };
}

export type GitWorkingStateTransferBlockerCode =
	| "unmerged_index_entries"
	| "operation_in_progress"
	| "gitlink_or_submodule_present"
	| "filter_attribute_on_path"
	| "intent_to_add_entries"
	| "skip_worktree_or_assume_unchanged_entries"
	| "sparse_checkout_enabled"
	| "shallow_repository"
	// 工作树中存在命中负向排除策略的未跟踪/新增暂存文件（凭据私钥、宿主瞬态锁、或未忽略的依赖/构建目录）。
	| "excluded_sensitive_or_transient_path"
	// 相对 HEAD 有变化的文件原始大小超限：与接收方有没有历史无关。
	| "transfer_size_exceeds_limit"
	// 按接收方已有的提交估算的传输体量超限：接收方还没有仓库（要克隆）时按完整历史算，克隆后会变小。
	| "estimated_transfer_size_exceeds_limit";

export interface GitWorkingStateTransferBlocker {
	code: GitWorkingStateTransferBlockerCode;
	detail: string;
	paths?: string[];
}

export interface GitWorkingStateTransferNotice {
	code: "stash_entries_not_transferred" | "upstream_configuration_not_transferred" | "ignored_files_not_transferred";
	detail: string;
}

export interface GitWorkingStateTransferReadiness {
	objectFormat: GitObjectFormat;
	blockers: GitWorkingStateTransferBlocker[];
	notices: GitWorkingStateTransferNotice[];
	estimatedTransferBytes: number;
	largestSources: Array<{ path: string; bytes: number }>;
}

type GitWorkingStateTransferRefLeaf = "head" | "index" | "worktree";

const GIT_WORKING_STATE_TRANSFER_REF_LEAVES: readonly GitWorkingStateTransferRefLeaf[] = ["head", "index", "worktree"];
const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const KANBAN_REF_NAMESPACE_COMPONENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const KANBAN_TRANSFER_REF_PREFIX = "refs/kanban/";
const MAXIMUM_BLOCKER_PATHS = 20;
const MAXIMUM_LARGEST_SOURCES = 10;
const MAXIMUM_NOTICE_SAMPLE_PATHS = 5;
const MAXIMUM_VERIFICATION_PATH_MISMATCHES = 50;
// 接收方声明的 have 来自网络，只用于缩小 bundle；超出部分直接忽略（bundle 只会变大，不会出错）。
const MAXIMUM_PREREQUISITE_HAVE_COMMITS = 256;
const MAXIMUM_GIT_BUNDLE_HEADER_BYTES = 4 * 1024 * 1024;
const MAXIMUM_STREAMED_GIT_STDOUT_BYTES = 256 * 1024 * 1024;
const MAXIMUM_STREAMED_GIT_STDERR_CHARACTERS = 64 * 1024;
const LSTAT_BATCH_SIZE = 64;
const TRANSFER_COMMIT_IDENTITY_NAME = "kanban-working-state-transfer";
const TRANSFER_COMMIT_IDENTITY_EMAIL = "kanban-working-state-transfer@local";
const GITLINK_MODE = "160000";
// 临时 index 不参与 split index：否则写临时 index 时会在 gitdir 下产生新的 sharedindex 文件。
// 临时 index 只信自己的 stat 信息：关掉 split index、fsmonitor 与 untracked cache（副本里带来的这些扩展会让 git 跳过
// 实际检查），并强制比较 ctime 与完整 stat（仓库里设了 core.trustctime=false / core.checkStat=minimal 时，
// 改完内容再把 mtime 拨回去的文件会被当成没变）。
const TEMPORARY_INDEX_CONFIG_ARGUMENTS = [
	"-c",
	"core.splitIndex=false",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.untrackedCache=false",
	"-c",
	"core.trustctime=true",
	"-c",
	"core.checkStat=default",
];
const OPERATION_IN_PROGRESS_MARKERS: ReadonlyArray<{ gitPath: string; operation: string }> = [
	{ gitPath: "MERGE_HEAD", operation: "merge" },
	{ gitPath: "CHERRY_PICK_HEAD", operation: "cherry-pick" },
	{ gitPath: "REVERT_HEAD", operation: "revert" },
	{ gitPath: "rebase-merge", operation: "rebase" },
	{ gitPath: "rebase-apply", operation: "rebase / am" },
	{ gitPath: "sequencer", operation: "cherry-pick / revert 序列" },
	{ gitPath: "BISECT_START", operation: "bisect" },
	{ gitPath: "BISECT_LOG", operation: "bisect" },
];

interface GitWorktreeLocation {
	topLevelPath: string;
	realIndexPath: string;
	objectFormat: GitObjectFormat;
}

interface GitIndexEntry {
	tag: string;
	mode: string;
	stage: number;
	path: string;
}

interface ParsedGitBundleHeader {
	capabilities: Map<string, string | null>;
	prerequisiteCommits: string[];
	references: Array<{ objectId: string; refName: string }>;
}

interface StreamedGitCommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// 校验与 ref 命名
// ---------------------------------------------------------------------------------------------------------------------

function isGitObjectId(value: string): boolean {
	return GIT_OBJECT_ID_PATTERN.test(value);
}

function assertGitObjectId(value: string, description: string): void {
	if (typeof value !== "string" || !isGitObjectId(value)) {
		throw new Error(`${description} 不是合法的完整 Git 对象号（须为 40 或 64 位小写十六进制）`);
	}
}

function assertAbsolutePath(value: string, description: string): void {
	if (typeof value !== "string" || value.length === 0 || !isAbsolute(value) || value.includes("\0")) {
		throw new Error(`${description} 必须是绝对路径`);
	}
}

function isSafeRefNameComponent(component: string): boolean {
	return (
		KANBAN_REF_NAMESPACE_COMPONENT_PATTERN.test(component) &&
		!component.startsWith(".") &&
		!component.startsWith("-") &&
		!component.endsWith(".") &&
		!component.endsWith(".lock") &&
		!component.includes("..")
	);
}

function assertSafeFullRefName(refName: string): void {
	const components = typeof refName === "string" ? refName.split("/") : [];
	if (components.length < 2 || components[0] !== "refs" || !components.slice(1).every(isSafeRefNameComponent)) {
		throw new Error(`ref 名不合法：${JSON.stringify(refName)}`);
	}
}

/** 交接 ref 的完整名：`refs/kanban/<namespace...>/{head,index,worktree}`；namespace 每段须匹配 `^[A-Za-z0-9._-]+$`。 */
export function resolveGitWorkingStateTransferRefNames(refNamespace: readonly string[]): {
	head: string;
	index: string;
	worktree: string;
} {
	if (!Array.isArray(refNamespace) || refNamespace.length === 0 || !refNamespace.every(isSafeRefNameComponent)) {
		throw new Error(`交接 ref 命名空间不合法：${JSON.stringify(refNamespace)}`);
	}
	const prefix = `${KANBAN_TRANSFER_REF_PREFIX}${refNamespace.join("/")}`;
	return { head: `${prefix}/head`, index: `${prefix}/index`, worktree: `${prefix}/worktree` };
}

function assertTransferSourceRefNames(sourceRefNames: { head: string; index: string; worktree: string }): void {
	for (const leaf of GIT_WORKING_STATE_TRANSFER_REF_LEAVES) {
		const refName = sourceRefNames[leaf];
		assertSafeFullRefName(refName);
		if (!refName.startsWith(KANBAN_TRANSFER_REF_PREFIX) || !refName.endsWith(`/${leaf}`)) {
			throw new Error(`来源 ${leaf} ref 名不合法：${JSON.stringify(refName)}`);
		}
	}
	if (new Set(GIT_WORKING_STATE_TRANSFER_REF_LEAVES.map((leaf) => sourceRefNames[leaf])).size !== 3) {
		throw new Error("来源 ref 名不能重复");
	}
}

function limitPaths(paths: readonly string[]): string[] {
	return [...paths].sort().slice(0, MAXIMUM_BLOCKER_PATHS);
}

function describePathCount(paths: readonly string[]): string {
	return paths.length > MAXIMUM_BLOCKER_PATHS
		? `共 ${paths.length} 处，仅列出前 ${MAXIMUM_BLOCKER_PATHS} 处`
		: `共 ${paths.length} 处`;
}

function splitNulTerminatedRecords(output: string): string[] {
	const records = output.split("\0");
	if (records.at(-1) === "") {
		records.pop();
	}
	return records;
}

// ---------------------------------------------------------------------------------------------------------------------
// Git 执行
// ---------------------------------------------------------------------------------------------------------------------

async function requireGitStdout(
	cwd: string,
	args: string[],
	description: string,
	options: RunGitOptions = {},
): Promise<string> {
	const result = await runGit(cwd, args, options);
	if (!result.ok) {
		throw new Error(`${description}失败：${result.error ?? result.output}`);
	}
	return result.stdout;
}

// runGit 走 execFile：既不能写 stdin，输出也受 10 MiB 上限约束。整树列表、check-attr --stdin、update-ref --stdin
// 走这里：输出按块收集（设硬上限防失控），stdin 一次写完。
async function runGitWithStreamedOutput(
	cwd: string,
	args: readonly string[],
	options: { env?: NodeJS.ProcessEnv; standardInput?: string } = {},
): Promise<StreamedGitCommandResult> {
	return await new Promise((resolve, reject) => {
		const child = spawn("git", ["-c", "core.quotepath=false", ...args], {
			cwd,
			env: options.env ?? createGitProcessEnv(),
			stdio: ["pipe", "pipe", "pipe"],
		});
		const stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stdoutLimitExceeded = false;
		let stderr = "";
		let settled = false;
		child.stdout.on("data", (chunk: Buffer) => {
			stdoutBytes += chunk.length;
			if (stdoutBytes > MAXIMUM_STREAMED_GIT_STDOUT_BYTES) {
				if (!stdoutLimitExceeded) {
					stdoutLimitExceeded = true;
					child.kill("SIGKILL");
				}
				return;
			}
			stdoutChunks.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < MAXIMUM_STREAMED_GIT_STDERR_CHARACTERS) {
				stderr += chunk.toString("utf8");
			}
		});
		child.on("error", (error) => {
			if (settled) {
				return;
			}
			settled = true;
			reject(new Error(`无法启动 git ${args.join(" ")}：${error.message}`));
		});
		child.on("close", (code) => {
			if (settled) {
				return;
			}
			settled = true;
			if (stdoutLimitExceeded) {
				reject(new Error(`git ${args.join(" ")} 的输出超过 ${MAXIMUM_STREAMED_GIT_STDOUT_BYTES} 字节上限`));
				return;
			}
			resolve({
				exitCode: typeof code === "number" ? code : -1,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: stderr.trim(),
			});
		});
		// git 可能不读完 stdin 就退出——吞掉 EPIPE，由 close 事件裁决成败。
		child.stdin.on("error", () => {});
		child.stdin.end(options.standardInput ?? "");
	});
}

async function requireStreamedGitStdout(
	cwd: string,
	args: readonly string[],
	description: string,
	options: { env?: NodeJS.ProcessEnv; standardInput?: string } = {},
): Promise<string> {
	const result = await runGitWithStreamedOutput(cwd, args, options);
	if (result.exitCode !== 0) {
		throw new Error(`${description}失败（git 退出码 ${result.exitCode}）：${result.stderr}`);
	}
	return result.stdout;
}

function createTemporaryIndexGitEnvironment(temporaryIndexPath: string): NodeJS.ProcessEnv {
	return createGitProcessEnv({ GIT_INDEX_FILE: temporaryIndexPath });
}

async function withTemporaryDirectory<T>(callback: (directoryPath: string) => Promise<T>): Promise<T> {
	const directoryPath = await mkdtemp(join(tmpdir(), "kanban-git-working-state-"));
	try {
		return await callback(directoryPath);
	} finally {
		await rm(directoryPath, { recursive: true, force: true });
	}
}

// 复制 index 文件并让副本带上原件的 mtime。git 判断 racy-clean 以 index 文件自身的 mtime 为基准：副本若带「现在」的
// mtime，与原 index 同一时刻被改过、stat 又恰好没变的文件会被当成干净而漏掉。mtime 取复制之前的 stat（原件之后若又被
// 改写，副本只会显得更旧）；Date 只有毫秒精度，截断同样只会让副本显得更旧。两者都让更多条目被当成 racy 重新哈希，偏保守。
async function copyIndexFileKeepingRacyCleanReference(sourcePath: string, destinationPath: string): Promise<void> {
	const sourceStat = await stat(sourcePath);
	await copyFile(sourcePath, destinationPath);
	await utimes(destinationPath, sourceStat.atime, sourceStat.mtime);
}

async function resolveGitWorktreeLocation(worktreePath: string): Promise<GitWorktreeLocation> {
	assertAbsolutePath(worktreePath, "worktreePath");
	const output = await requireGitStdout(
		worktreePath,
		["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index", "--show-object-format"],
		"解析任务工作树的 Git 位置",
	);
	const [topLevelPath, realIndexPath, objectFormat] = output.split("\n");
	if (!topLevelPath || !realIndexPath || (objectFormat !== "sha1" && objectFormat !== "sha256")) {
		throw new Error(`无法解析任务工作树的 Git 位置：${JSON.stringify(output)}`);
	}
	return { topLevelPath, realIndexPath, objectFormat };
}

async function readRepositoryObjectFormat(repoPath: string): Promise<GitObjectFormat> {
	const objectFormat = await requireGitStdout(repoPath, ["rev-parse", "--show-object-format"], "读取仓库对象格式");
	if (objectFormat !== "sha1" && objectFormat !== "sha256") {
		throw new Error(`不支持的仓库对象格式：${objectFormat}`);
	}
	return objectFormat;
}

async function readHeadCommit(topLevelPath: string): Promise<string> {
	const result = await runGit(topLevelPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	if (!result.ok || !isGitObjectId(result.stdout)) {
		throw new Error("任务工作树的 HEAD 还没有提交，无法交接");
	}
	return result.stdout;
}

async function readHeadBranchName(topLevelPath: string): Promise<string | null> {
	const result = await runGit(topLevelPath, ["symbolic-ref", "--quiet", "HEAD"]);
	if (!result.ok || !result.stdout.startsWith("refs/heads/")) {
		return null;
	}
	return result.stdout.slice("refs/heads/".length);
}

async function readCommitParents(cwd: string, commit: string): Promise<string[]> {
	const output = await requireGitStdout(
		cwd,
		["rev-list", "--parents", "-n", "1", "--end-of-options", commit],
		`读取提交 ${commit} 的父提交`,
	);
	const [listedCommit, ...parents] = output.split(" ").filter(Boolean);
	if (listedCommit !== commit) {
		throw new Error(`读取提交 ${commit} 的父提交时得到意外输出`);
	}
	return parents;
}

// ---------------------------------------------------------------------------------------------------------------------
// 三个身份的计算
// ---------------------------------------------------------------------------------------------------------------------

// 真实 index 的树。`write-tree` 会把 cache-tree 回写进它读的 index，所以在真实 index 的副本上做，真实 index 原样不动。
// 给了 worktreeSeedIndexPath 时，在写树之前把同一份副本再复制一份到那里（都带原件 mtime），作工作区树的种子：
// 两者出自同一快照，不会因为真实 index 在两次复制之间变化而对不上。返回真实 index 是否存在。
async function writeIndexTreeFromRealIndexCopy(
	location: GitWorktreeLocation,
	temporaryDirectoryPath: string,
	worktreeSeedIndexPath?: string,
): Promise<{ indexTree: string; realIndexExisted: boolean }> {
	const copiedIndexPath = join(temporaryDirectoryPath, "real-index-copy");
	const env = createTemporaryIndexGitEnvironment(copiedIndexPath);
	let realIndexExisted = true;
	try {
		await copyIndexFileKeepingRacyCleanReference(location.realIndexPath, copiedIndexPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
		realIndexExisted = false;
		// 从未写过 index 的工作树：等价于空暂存区。
		await requireGitStdout(
			location.topLevelPath,
			[...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "read-tree", "--empty"],
			"初始化空的临时 index",
			{ env },
		);
	}
	if (worktreeSeedIndexPath && realIndexExisted) {
		await copyIndexFileKeepingRacyCleanReference(copiedIndexPath, worktreeSeedIndexPath);
	}
	const indexTree = await requireGitStdout(
		location.topLevelPath,
		[...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "write-tree"],
		"计算暂存区树",
		{ env },
	);
	return { indexTree, realIndexExisted };
}

// 临时 index 里有没有 assume-unchanged（`ls-files -v` 标签为小写）或 skip-worktree（`S`/`s`）条目：带这些标记的条目
// `add -A` 不会去看工作区文件。它们本是阻断项，这里只防冻结前一刻才被设上。只列条目，不读文件。
async function temporaryIndexHasEntriesThatAddSkips(location: GitWorktreeLocation, indexPath: string) {
	const records = splitNulTerminatedRecords(
		await requireStreamedGitStdout(
			location.topLevelPath,
			[...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "ls-files", "-v", "-z"],
			"检查临时 index 的条目标记",
			{ env: createTemporaryIndexGitEnvironment(indexPath) },
		),
	);
	return records.some((record) => {
		const tag = record.charAt(0);
		return tag === "S" || /^[a-z]$/u.test(tag);
	});
}

// 工作区的树：`add -A` 收录工作区全部变化（删除、模式位、符号链接、未被忽略的未跟踪文件），再写出树。
// 种子优先用真实 index 的副本（seededFromRealIndex）：条目与暂存区树一致，又带着 stat 信息，`add -A` 只重新哈希 stat
// 变了的文件，不必通读整个工作区。没有真实 index、或副本里有 `add -A` 会跳过的条目时，退回以暂存区树为种子（全量哈希）。
// 返回临时 index 路径，调用方可在同一目录生命周期内继续用它（例如留作停写核验的基准）。
async function writeWorktreeTreeIntoTemporaryIndex(
	location: GitWorktreeLocation,
	worktreeIndexPath: string,
	indexTree: string,
	seededFromRealIndex: boolean,
): Promise<{ worktreeTree: string; worktreeIndexPath: string }> {
	const env = createTemporaryIndexGitEnvironment(worktreeIndexPath);
	if (!seededFromRealIndex || (await temporaryIndexHasEntriesThatAddSkips(location, worktreeIndexPath))) {
		await rm(worktreeIndexPath, { force: true });
		await requireGitStdout(
			location.topLevelPath,
			[...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "read-tree", "--end-of-options", indexTree],
			"以暂存区树初始化临时 index",
			{ env },
		);
	}
	await requireGitStdout(
		location.topLevelPath,
		[...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "add", "-A", "--no-ignore-errors"],
		"收录工作区变化",
		{ env },
	);
	const worktreeTree = await requireGitStdout(
		location.topLevelPath,
		[...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "write-tree"],
		"计算工作区树",
		{ env },
	);
	return { worktreeTree, worktreeIndexPath };
}

async function computeTreesAtLocation(
	location: GitWorktreeLocation,
	temporaryDirectoryPath: string,
): Promise<GitWorkingStateTrees & { worktreeIndexPath: string }> {
	const headCommit = await readHeadCommit(location.topLevelPath);
	const seedIndexPath = join(temporaryDirectoryPath, "worktree-index");
	const { indexTree, realIndexExisted } = await writeIndexTreeFromRealIndexCopy(
		location,
		temporaryDirectoryPath,
		seedIndexPath,
	);
	const { worktreeTree, worktreeIndexPath } = await writeWorktreeTreeIntoTemporaryIndex(
		location,
		seedIndexPath,
		indexTree,
		realIndexExisted,
	);
	return { headCommit, indexTree, worktreeTree, worktreeIndexPath };
}

/** 只读计算 H / I / W。不改真实 index，不写任何 ref（`add -A` 会写入不可达的 blob 对象，由 gc 回收）。 */
export async function computeGitWorkingStateTrees(worktreePath: string): Promise<GitWorkingStateTrees> {
	const location = await resolveGitWorktreeLocation(worktreePath);
	return await withTemporaryDirectory(async (temporaryDirectoryPath) => {
		const { headCommit, indexTree, worktreeTree } = await computeTreesAtLocation(location, temporaryDirectoryPath);
		return { headCommit, indexTree, worktreeTree };
	});
}

// ---------------------------------------------------------------------------------------------------------------------
// 交接前检查
// ---------------------------------------------------------------------------------------------------------------------

async function listRealIndexEntries(location: GitWorktreeLocation): Promise<GitIndexEntry[]> {
	// `-v` 让 assume-unchanged 条目的标签变小写，`S`/`s` 标记 skip-worktree；`-s` 给出模式与 stage。只读，不写 index。
	const output = await requireStreamedGitStdout(
		location.topLevelPath,
		["ls-files", "-z", "-v", "-s"],
		"列出暂存区条目",
	);
	const entries: GitIndexEntry[] = [];
	for (const record of splitNulTerminatedRecords(output)) {
		const tabIndex = record.indexOf("\t");
		const [tag, mode, , stageText] = record.slice(0, Math.max(0, tabIndex)).split(" ");
		if (tabIndex < 0 || !tag || !mode || stageText === undefined) {
			throw new Error(`无法解析暂存区条目：${JSON.stringify(record)}`);
		}
		entries.push({ tag, mode, stage: Number.parseInt(stageText, 10), path: record.slice(tabIndex + 1) });
	}
	return entries;
}

async function listTreePaths(cwd: string, tree: string): Promise<Set<string>> {
	const output = await requireStreamedGitStdout(
		cwd,
		["ls-tree", "-r", "-z", "--full-tree", "--name-only", "--end-of-options", tree],
		`列出树 ${tree} 的路径`,
	);
	return new Set(splitNulTerminatedRecords(output));
}

async function findOperationsInProgress(location: GitWorktreeLocation): Promise<string[]> {
	const output = await requireGitStdout(
		location.topLevelPath,
		[
			"rev-parse",
			"--path-format=absolute",
			...OPERATION_IN_PROGRESS_MARKERS.flatMap((marker) => ["--git-path", marker.gitPath]),
		],
		"解析进行中操作的状态文件位置",
	);
	const markerPaths = output.split("\n");
	const operations = new Set<string>();
	for (const [index, marker] of OPERATION_IN_PROGRESS_MARKERS.entries()) {
		const markerPath = markerPaths[index];
		if (!markerPath) {
			throw new Error("解析进行中操作的状态文件位置时输出不完整");
		}
		try {
			await lstat(markerPath);
			operations.add(marker.operation);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw error;
			}
		}
	}
	return [...operations];
}

async function readGitConfigBoolean(cwd: string, key: string): Promise<boolean> {
	const result = await runGit(cwd, ["config", "--type=bool", "--get", key]);
	return result.ok && result.stdout === "true";
}

async function findPathsWithFilterAttribute(location: GitWorktreeLocation, worktreeIndexPath: string) {
	const env = createTemporaryIndexGitEnvironment(worktreeIndexPath);
	// 先用 attr pathspec 在 W 的路径里粗筛「filter 有任何声明」的路径，再用 check-attr 排除显式 `-filter`（unset）。
	const candidates = splitNulTerminatedRecords(
		await requireStreamedGitStdout(
			location.topLevelPath,
			["ls-files", "-z", "--", ".", ":(exclude,attr:!filter)"],
			"筛选带 filter 属性的路径",
			{ env },
		),
	);
	if (candidates.length === 0) {
		return [];
	}
	const records = splitNulTerminatedRecords(
		await requireStreamedGitStdout(
			location.topLevelPath,
			["check-attr", "-z", "--stdin", "filter"],
			"读取 filter 属性",
			{
				env,
				standardInput: candidates.map((path) => `${path}\0`).join(""),
			},
		),
	);
	const paths: string[] = [];
	for (let index = 0; index + 2 < records.length; index += 3) {
		const path = records[index];
		const value = records[index + 2];
		if (path !== undefined && value !== "unspecified" && value !== "unset") {
			paths.push(path);
		}
	}
	return paths;
}

async function measureFileSizes(topLevelPath: string, paths: readonly string[]) {
	const sizes: Array<{ path: string; bytes: number }> = [];
	for (let start = 0; start < paths.length; start += LSTAT_BATCH_SIZE) {
		const batch = paths.slice(start, start + LSTAT_BATCH_SIZE);
		const measured = await Promise.all(
			batch.map(async (path) => {
				try {
					const entry = await lstat(join(topLevelPath, path));
					return entry.isFile() || entry.isSymbolicLink() ? { path, bytes: entry.size } : null;
				} catch {
					return null;
				}
			}),
		);
		for (const size of measured) {
			if (size) {
				sizes.push(size);
			}
		}
	}
	return sizes;
}

function pickLargestSources(sizes: ReadonlyArray<{ path: string; bytes: number }>) {
	return [...sizes]
		.sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path))
		.slice(0, MAXIMUM_LARGEST_SOURCES);
}

async function estimateTransferBytes(
	topLevelPath: string,
	trees: GitWorkingStateTrees,
	prerequisiteHaveCommits: readonly string[],
): Promise<number> {
	const exclusions = await resolveBundleExclusionCommits(topLevelPath, [trees.headCommit], prerequisiteHaveCommits);
	const output = await requireGitStdout(
		topLevelPath,
		[
			"rev-list",
			"--objects",
			"--disk-usage",
			"--end-of-options",
			trees.headCommit,
			trees.indexTree,
			trees.worktreeTree,
			...exclusions.map((commit) => `^${commit}`),
		],
		"估算交接对象体积",
	);
	const bytes = Number.parseInt(output, 10);
	if (!Number.isSafeInteger(bytes) || bytes < 0) {
		throw new Error(`估算交接对象体积时得到意外输出：${JSON.stringify(output)}`);
	}
	return bytes;
}

async function collectNotices(location: GitWorktreeLocation): Promise<GitWorkingStateTransferNotice[]> {
	const notices: GitWorkingStateTransferNotice[] = [];
	const stash = await runGit(location.topLevelPath, ["rev-parse", "--verify", "--quiet", "refs/stash"]);
	if (stash.ok && stash.stdout) {
		const count = await runGit(location.topLevelPath, ["rev-list", "--walk-reflogs", "--count", "refs/stash"]);
		const countText = count.ok && /^\d+$/.test(count.stdout) ? `${count.stdout} 条` : "若干";
		notices.push({
			code: "stash_entries_not_transferred",
			detail: `仓库有 ${countText} stash（各工作树共享），不随任务交接。`,
		});
	}

	const branchName = await readHeadBranchName(location.topLevelPath);
	if (branchName !== null) {
		const configuredKeys: string[] = [];
		for (const key of ["remote", "merge", "pushRemote"]) {
			const result = await runGit(location.topLevelPath, ["config", "--get", `branch.${branchName}.${key}`]);
			if (result.ok && result.stdout) {
				configuredKeys.push(`branch.${branchName}.${key}`);
			}
		}
		if (configuredKeys.length > 0) {
			notices.push({
				code: "upstream_configuration_not_transferred",
				detail: `分支 ${branchName} 的上游配置（${configuredKeys.join("、")}）不随任务交接。`,
			});
		}
	}

	const ignored = splitNulTerminatedRecords(
		await requireStreamedGitStdout(
			location.topLevelPath,
			["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
			"列出被忽略的文件",
		),
	);
	if (ignored.length > 0) {
		const samples = [...ignored].sort().slice(0, MAXIMUM_NOTICE_SAMPLE_PATHS);
		notices.push({
			code: "ignored_files_not_transferred",
			detail: `被忽略且未跟踪的 ${ignored.length} 项不随任务交接，需由接收方再生（例如 ${samples.join("、")}）。`,
		});
	}
	return notices;
}

/**
 * 交接前检查：列出阻断项与提示，并估算交接体积。只读：不改真实 index、不写 ref。
 * `estimatedTransferBytes` 在能算出 W 时取 `rev-list --disk-usage`（相对接收方已有提交，压缩后体积）；W 算不出（冲突、
 * 嵌套仓库）或相对 HEAD 有变化的文件原始大小已超上限时，取这些文件的原始大小合计（此时不执行 `add -A`，免得为超限内容
 * 写入大对象）。`largestSources` 是相对 HEAD 有变化的最大 10 个文件（按工作区里的大小）。HEAD 尚无提交时抛错。
 */
export async function inspectGitWorkingStateTransferReadiness(input: {
	worktreePath: string;
	maximumTransferBytes: number;
	prerequisiteHaveCommits: readonly string[];
}): Promise<GitWorkingStateTransferReadiness> {
	if (!Number.isFinite(input.maximumTransferBytes) || input.maximumTransferBytes < 0) {
		throw new Error("maximumTransferBytes 必须是非负有限数");
	}
	const location = await resolveGitWorktreeLocation(input.worktreePath);
	const topLevelPath = location.topLevelPath;
	const headCommit = await readHeadCommit(topLevelPath);
	const blockers: GitWorkingStateTransferBlocker[] = [];

	if ((await requireGitStdout(topLevelPath, ["rev-parse", "--is-shallow-repository"], "检查浅克隆")) === "true") {
		blockers.push({ code: "shallow_repository", detail: "仓库是浅克隆，历史不完整，无法生成可验证的交接 bundle。" });
	}
	if (await readGitConfigBoolean(topLevelPath, "core.sparseCheckout")) {
		blockers.push({ code: "sparse_checkout_enabled", detail: "工作树启用了 sparse checkout，工作区不完整。" });
	}
	const operations = await findOperationsInProgress(location);
	if (operations.length > 0) {
		blockers.push({
			code: "operation_in_progress",
			detail: `工作树有进行中的操作：${operations.join("、")}。请先完成或中止。`,
		});
	}

	const indexEntries = await listRealIndexEntries(location);
	const unmergedPaths = [...new Set(indexEntries.filter((entry) => entry.stage !== 0).map((entry) => entry.path))];
	if (unmergedPaths.length > 0) {
		blockers.push({
			code: "unmerged_index_entries",
			detail: `暂存区有未解决的冲突（${describePathCount(unmergedPaths)}）。`,
			paths: limitPaths(unmergedPaths),
		});
	}
	const flaggedPaths = indexEntries
		.filter((entry) => entry.tag === "S" || entry.tag !== entry.tag.toUpperCase())
		.map((entry) => entry.path);
	if (flaggedPaths.length > 0) {
		blockers.push({
			code: "skip_worktree_or_assume_unchanged_entries",
			detail: `暂存区有 skip-worktree 或 assume-unchanged 条目（${describePathCount(flaggedPaths)}），工作区内容不可信。`,
			paths: limitPaths(flaggedPaths),
		});
	}

	const untrackedRecords = splitNulTerminatedRecords(
		await requireStreamedGitStdout(
			topLevelPath,
			["ls-files", "-z", "--others", "--exclude-standard"],
			"列出未跟踪文件",
		),
	);
	// 不带 `--directory` 时，只有嵌套的 Git 仓库会以目录形式（结尾 `/`）出现。
	const nestedRepositoryPaths = untrackedRecords.filter((path) => path.endsWith("/"));
	const untrackedFilePaths = untrackedRecords.filter((path) => !path.endsWith("/"));
	const gitlinkPaths = [
		...indexEntries.filter((entry) => entry.mode === GITLINK_MODE).map((entry) => entry.path),
		...nestedRepositoryPaths.map((path) => path.slice(0, -1)),
	];
	if (gitlinkPaths.length > 0) {
		blockers.push({
			code: "gitlink_or_submodule_present",
			detail: `工作树含子模块或嵌套 Git 仓库（${describePathCount(gitlinkPaths)}），其内容无法随交接传输。`,
			paths: limitPaths(gitlinkPaths),
		});
	}

	// 相对 HEAD 有变化的文件（未跟踪、工作区修改、已暂存）。`diff-files` / `diff-index` 只读真实 index，不回写；
	// 仅改了 stat 的文件也会列出，这里只用于原始大小上限与大文件提示，W 算出后再按真实变化过滤。
	const modifiedTrackedPaths = splitNulTerminatedRecords(
		await requireStreamedGitStdout(topLevelPath, ["diff-files", "-z", "--name-only"], "列出工作区修改"),
	);
	const stagedPaths = splitNulTerminatedRecords(
		await requireStreamedGitStdout(
			topLevelPath,
			["diff-index", "-z", "--cached", "--name-only", "--no-renames", "--end-of-options", headCommit],
			"列出已暂存的变化",
		),
	);
	const stagedAddedPaths = splitNulTerminatedRecords(
		await requireStreamedGitStdout(
			topLevelPath,
			[
				"diff-index",
				"-z",
				"--cached",
				"--name-only",
				"--diff-filter=A",
				"--no-renames",
				"--end-of-options",
				headCommit,
			],
			"列出新增暂存文件",
		),
	);
	// 接入统一覆盖排除策略：
	// - 未跟踪文件与新增暂存文件：阻断凭据私钥、宿主运行时瞬态锁与未忽略的依赖/构建目录进入 git bundle；
	// - 已跟踪的修改/暂存文件：同样阻断凭据私钥与宿主运行时瞬态锁（不阻断仓库刻意跟踪的构建产物目录）。
	const excludedPolicyPaths: string[] = [];
	const seenExcludedPolicyPaths = new Set<string>();
	const checkExcludedPolicy = (candidatePath: string, excludeRebuildableDependencies: boolean) => {
		if (seenExcludedPolicyPaths.has(candidatePath)) return;
		const decision = evaluateMigrationCoverageExclusion(candidatePath, { excludeRebuildableDependencies });
		if (decision.excluded) {
			seenExcludedPolicyPaths.add(candidatePath);
			excludedPolicyPaths.push(candidatePath);
		}
	};
	for (const candidatePath of untrackedFilePaths) {
		checkExcludedPolicy(candidatePath, true);
	}
	for (const candidatePath of stagedAddedPaths) {
		checkExcludedPolicy(candidatePath, true);
	}
	for (const candidatePath of modifiedTrackedPaths) {
		checkExcludedPolicy(candidatePath, false);
	}
	for (const candidatePath of stagedPaths) {
		checkExcludedPolicy(candidatePath, false);
	}
	if (excludedPolicyPaths.length > 0) {
		blockers.push({
			code: "excluded_sensitive_or_transient_path",
			detail: `工作树包含命中负向排除策略的变更文件（凭据、瞬态锁或未忽略的新增构建/依赖目录；${describePathCount(excludedPolicyPaths)}），请移出工作树或撤销敏感改动后再迁移。`,
			paths: limitPaths(excludedPolicyPaths),
		});
	}
	const candidateSizes = await measureFileSizes(topLevelPath, [
		...new Set([...untrackedFilePaths, ...modifiedTrackedPaths, ...stagedPaths]),
	]);
	const candidateRawBytes = candidateSizes.reduce((sum, entry) => sum + entry.bytes, 0);
	let estimatedTransferBytes = candidateRawBytes;
	let largestSources = pickLargestSources(candidateSizes);

	// 原始大小已超上限时不再 `add -A`：那一步会把超限内容整份写成对象。
	const rawCandidatesExceedLimit = candidateRawBytes > input.maximumTransferBytes;
	if (rawCandidatesExceedLimit) {
		blockers.push({
			code: "transfer_size_exceeds_limit",
			detail: `相对 HEAD 有变化的文件原始大小合计 ${candidateRawBytes} 字节，超过上限 ${input.maximumTransferBytes} 字节。`,
			paths: largestSources.map((source) => source.path),
		});
	}

	if (
		unmergedPaths.length === 0 &&
		nestedRepositoryPaths.length === 0 &&
		excludedPolicyPaths.length === 0 &&
		!rawCandidatesExceedLimit
	) {
		await withTemporaryDirectory(async (temporaryDirectoryPath) => {
			const trees = await computeTreesAtLocation(location, temporaryDirectoryPath);

			// 写树时 intent-to-add 条目不进树：暂存区里有、暂存区树里没有的 stage 0 路径即是它们。
			const indexTreePaths = await listTreePaths(topLevelPath, trees.indexTree);
			const intentToAddPaths = indexEntries
				.filter((entry) => entry.stage === 0 && !indexTreePaths.has(entry.path))
				.map((entry) => entry.path);
			if (intentToAddPaths.length > 0) {
				blockers.push({
					code: "intent_to_add_entries",
					detail: `暂存区有 intent-to-add（git add -N）条目（${describePathCount(intentToAddPaths)}）。`,
					paths: limitPaths(intentToAddPaths),
				});
			}

			const filterPaths = await findPathsWithFilterAttribute(location, trees.worktreeIndexPath);
			if (filterPaths.length > 0) {
				blockers.push({
					code: "filter_attribute_on_path",
					detail: `有路径设置了 filter 属性（例如 Git LFS；${describePathCount(filterPaths)}），接收方检出结果无法保证逐字节一致。`,
					paths: limitPaths(filterPaths),
				});
			}

			estimatedTransferBytes = await estimateTransferBytes(topLevelPath, trees, input.prerequisiteHaveCommits);
			const changedPaths = new Set(
				splitNulTerminatedRecords(
					await requireStreamedGitStdout(
						topLevelPath,
						[
							"diff-tree",
							"-r",
							"-z",
							"--no-renames",
							"--name-only",
							"--end-of-options",
							trees.headCommit,
							trees.worktreeTree,
						],
						"列出相对 HEAD 的工作区变化",
					),
				),
			);
			largestSources = pickLargestSources(candidateSizes.filter((entry) => changedPaths.has(entry.path)));
			if (estimatedTransferBytes > input.maximumTransferBytes) {
				blockers.push({
					code: "estimated_transfer_size_exceeds_limit",
					detail: `预计传输 ${estimatedTransferBytes} 字节，超过上限 ${input.maximumTransferBytes} 字节。`,
					paths: largestSources.map((source) => source.path),
				});
			}
		});
	}

	return {
		objectFormat: location.objectFormat,
		blockers,
		notices: await collectNotices(location),
		estimatedTransferBytes,
		largestSources,
	};
}

// ---------------------------------------------------------------------------------------------------------------------
// 源侧：冻结与打包
// ---------------------------------------------------------------------------------------------------------------------

async function createDeterministicTransferCommit(
	topLevelPath: string,
	tree: string,
	parent: string,
	message: string,
	commitTimestampEpochSeconds: number,
): Promise<string> {
	const date = `@${commitTimestampEpochSeconds} +0000`;
	const env = createGitProcessEnv({
		GIT_AUTHOR_NAME: TRANSFER_COMMIT_IDENTITY_NAME,
		GIT_AUTHOR_EMAIL: TRANSFER_COMMIT_IDENTITY_EMAIL,
		GIT_AUTHOR_DATE: date,
		GIT_COMMITTER_NAME: TRANSFER_COMMIT_IDENTITY_NAME,
		GIT_COMMITTER_EMAIL: TRANSFER_COMMIT_IDENTITY_EMAIL,
		GIT_COMMITTER_DATE: date,
	});
	// `--no-gpg-sign`：签名会让重试得到不同的提交号，也可能弹出交互。
	const commit = await requireGitStdout(
		topLevelPath,
		["commit-tree", "--no-gpg-sign", "-p", parent, "-m", message, "--end-of-options", tree],
		`创建${message}提交`,
		{ env },
	);
	assertGitObjectId(commit, "commit-tree 输出");
	return commit;
}

/**
 * 冻结当前工作状态：创建 I / W 两个确定性提交（固定作者、提交者与传入的时间戳，同一状态重试得到同样的提交号），
 * 并在共享 common dir 里原子写入 `refs/kanban/<namespace>/{head,index,worktree}`（已存在则覆盖）。
 * 不再检查阻断项：调用方应先经 inspectGitWorkingStateTransferReadiness 确认没有阻断项。
 * 给了 retainedFrozenWorktreeIndexPath 时，把算出 W 的临时 index（带它自己的 mtime）原子地留到那里，作之后
 * verifyGitWorkingStateMatchesTrees 的 stat 基准；留存失败不影响冻结本身（核验会退回全量哈希）。
 */
export async function captureGitWorkingStateForTransfer(input: {
	worktreePath: string;
	refNamespace: readonly string[];
	commitTimestampEpochSeconds: number;
	retainedFrozenWorktreeIndexPath?: string;
}): Promise<GitWorkingStateTransferCapture> {
	const refNames = resolveGitWorkingStateTransferRefNames(input.refNamespace);
	if (!Number.isSafeInteger(input.commitTimestampEpochSeconds) || input.commitTimestampEpochSeconds < 0) {
		throw new Error("commitTimestampEpochSeconds 必须是非负整数秒");
	}
	const location = await resolveGitWorktreeLocation(input.worktreePath);
	const trees = await withTemporaryDirectory(async (temporaryDirectoryPath) => {
		const { headCommit, indexTree, worktreeTree, worktreeIndexPath } = await computeTreesAtLocation(
			location,
			temporaryDirectoryPath,
		);
		if (input.retainedFrozenWorktreeIndexPath) {
			await retainFrozenWorktreeIndex(location, worktreeIndexPath, input.retainedFrozenWorktreeIndexPath);
		}
		return { headCommit, indexTree, worktreeTree };
	});
	const headBranchName = await readHeadBranchName(location.topLevelPath);
	const indexCommit = await createDeterministicTransferCommit(
		location.topLevelPath,
		trees.indexTree,
		trees.headCommit,
		"kanban working state transfer: index",
		input.commitTimestampEpochSeconds,
	);
	const worktreeCommit = await createDeterministicTransferCommit(
		location.topLevelPath,
		trees.worktreeTree,
		indexCommit,
		"kanban working state transfer: worktree",
		input.commitTimestampEpochSeconds,
	);
	await requireStreamedGitStdout(
		location.topLevelPath,
		["update-ref", "-m", "kanban working state transfer", "--stdin"],
		"写入交接 ref",
		{
			standardInput: [
				`update ${refNames.head} ${trees.headCommit}\n`,
				`update ${refNames.index} ${indexCommit}\n`,
				`update ${refNames.worktree} ${worktreeCommit}\n`,
			].join(""),
		},
	);
	return {
		...trees,
		objectFormat: location.objectFormat,
		headBranchName,
		indexCommit,
		worktreeCommit,
		refNames,
	};
}

// 冻结 index 旁边记一份「影响 Git 怎样把工作区字节换算成 blob」的设置指纹。stat 判断只看文件本身变没变：冻结后只改了
// `.git/info/attributes`、全局 attributes 文件或 core.autocrlf／eol 这类设置时，文件 stat 不变，按 stat 判一致，
// 而全量哈希会按新设置算出不同的 blob。指纹对不上就退回全量哈希，两条路径的结论保持一致。
// 工作区里的 .gitattributes 本身是文件，改了 stat 就变，不必放进来。
function frozenWorktreeIndexContentConversionSettingsPath(retainedPath: string): string {
	return `${retainedPath}.content-conversion-settings`;
}

async function computeContentConversionSettingsFingerprint(location: GitWorktreeLocation): Promise<string> {
	const hash = createHash("sha256");
	const settings = await runGit(location.topLevelPath, [
		"config",
		"--get-regexp",
		"^(core\\.(autocrlf|eol|checkroundtripencoding|attributesfile)|filter\\..*)$",
	]);
	hash.update(`config\0${settings.ok ? settings.stdout : ""}\0`);
	const attributeFilePaths: string[] = [];
	const infoAttributes = await runGit(location.topLevelPath, ["rev-parse", "--git-path", "info/attributes"]);
	if (infoAttributes.ok && infoAttributes.stdout)
		attributeFilePaths.push(resolve(location.topLevelPath, infoAttributes.stdout));
	const globalAttributes = await runGit(location.topLevelPath, ["config", "--path", "--get", "core.attributesFile"]);
	attributeFilePaths.push(
		globalAttributes.ok && globalAttributes.stdout
			? resolve(location.topLevelPath, globalAttributes.stdout)
			: join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "git", "attributes"),
	);
	for (const path of attributeFilePaths) {
		const content = await readFile(path).catch(() => null);
		hash.update(
			`file\0${path}\0${content === null ? "absent" : createHash("sha256").update(content).digest("hex")}\0`,
		);
	}
	return hash.digest("hex");
}

async function retainFrozenWorktreeIndex(
	location: GitWorktreeLocation,
	worktreeIndexPath: string,
	retainedPath: string,
): Promise<void> {
	assertAbsolutePath(retainedPath, "retainedFrozenWorktreeIndexPath");
	const partialPath = `${retainedPath}.partial`;
	const settingsPath = frozenWorktreeIndexContentConversionSettingsPath(retainedPath);
	try {
		// 先写指纹再落 index：只有 index 没有指纹时核验会退回全量哈希，不会拿到不配套的一对。
		await writeFile(settingsPath, await computeContentConversionSettingsFingerprint(location));
		await copyIndexFileKeepingRacyCleanReference(worktreeIndexPath, partialPath);
		await rename(partialPath, retainedPath);
	} catch {
		await rm(partialPath, { force: true }).catch(() => undefined);
	}
}

async function isAncestorOrSameCommit(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
	const result = await runGit(cwd, ["merge-base", "--is-ancestor", "--end-of-options", ancestor, descendant], {
		env: createGitProcessEnv({ GIT_NO_LAZY_FETCH: "1" }),
	});
	if (result.ok) {
		return true;
	}
	if (result.exitCode === 1) {
		return false;
	}
	throw new Error(`判断提交祖先关系失败：${result.error ?? result.output}`);
}

// 把接收方声明的 have 换成 bundle 可用的排除边界：
// - 格式不合法、本仓库没有、或不是提交的 have 直接丢弃；与要发送的提交毫无共同历史的 have 也丢弃（排除不到任何东西）；
// - 其余换成它与各个要发送提交的 merge-base（排除效果与 have 本身相同，前置提交更紧）；
// - 某个边界若已包含要发送的提交（例如 have 就是 H，或在 H 之后），直接排除会让 git 把指向它的 ref 从 bundle 里静默丢掉，
//   于是改为排除该提交的父提交（接收方有 have 就必然有它们）。
async function resolveBundleExclusionCommits(
	cwd: string,
	tipCommits: readonly string[],
	haveCandidates: readonly string[],
): Promise<string[]> {
	const haves = [...new Set(haveCandidates.filter((have) => typeof have === "string" && isGitObjectId(have)))].slice(
		0,
		MAXIMUM_PREREQUISITE_HAVE_COMMITS,
	);
	const localCommitHaves = await filterLocalExistingGitCommitOids(cwd, haves);
	const noLazyFetchEnv = createGitProcessEnv({ GIT_NO_LAZY_FETCH: "1" });
	const pending: string[] = [];
	for (const have of localCommitHaves) {
		for (const tip of tipCommits) {
			const mergeBases = await runGit(cwd, ["merge-base", "--all", "--end-of-options", tip, have], {
				env: noLazyFetchEnv,
			});
			if (mergeBases.ok) {
				pending.push(...mergeBases.stdout.split("\n").filter(isGitObjectId));
			}
		}
	}
	const exclusions = new Set<string>();
	const visited = new Set<string>();
	while (pending.length > 0) {
		const candidate = pending.pop();
		if (candidate === undefined || visited.has(candidate)) {
			continue;
		}
		visited.add(candidate);
		let coveredTip: string | null = null;
		for (const tip of tipCommits) {
			if (await isAncestorOrSameCommit(cwd, tip, candidate)) {
				coveredTip = tip;
				break;
			}
		}
		if (coveredTip === null) {
			exclusions.add(candidate);
		} else {
			pending.push(...(await readCommitParents(cwd, coveredTip)));
		}
	}
	return [...exclusions];
}

async function readGitBundleHeader(bundlePath: string): Promise<ParsedGitBundleHeader> {
	const handle = await open(bundlePath, "r");
	let accumulated = Buffer.alloc(0);
	let headerEnd = -1;
	try {
		const chunk = Buffer.alloc(64 * 1024);
		while (headerEnd < 0) {
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, accumulated.length);
			if (bytesRead === 0) {
				break;
			}
			const searchFrom = Math.max(0, accumulated.length - 1);
			accumulated = Buffer.concat([accumulated, chunk.subarray(0, bytesRead)]);
			headerEnd = accumulated.indexOf("\n\n", searchFrom);
			if (headerEnd < 0 && accumulated.length > MAXIMUM_GIT_BUNDLE_HEADER_BYTES) {
				break;
			}
		}
	} finally {
		await handle.close();
	}
	if (headerEnd < 0) {
		throw new Error("bundle 头部不完整或过长");
	}
	const lines = accumulated.subarray(0, headerEnd).toString("utf8").split("\n");
	const signature = lines.shift();
	if (signature !== "# v2 git bundle" && signature !== "# v3 git bundle") {
		throw new Error(`不支持的 bundle 签名：${JSON.stringify(signature)}`);
	}
	const capabilities = new Map<string, string | null>();
	while (signature === "# v3 git bundle" && lines[0]?.startsWith("@")) {
		const capability = (lines.shift() ?? "").slice(1);
		const separatorIndex = capability.indexOf("=");
		if (separatorIndex < 0) {
			capabilities.set(capability, null);
		} else {
			capabilities.set(capability.slice(0, separatorIndex), capability.slice(separatorIndex + 1));
		}
	}
	const prerequisiteCommits: string[] = [];
	const references: Array<{ objectId: string; refName: string }> = [];
	for (const line of lines) {
		if (line.startsWith("-")) {
			const objectId = line.slice(1).split(" ")[0] ?? "";
			assertGitObjectId(objectId, "bundle 前置提交");
			prerequisiteCommits.push(objectId);
			continue;
		}
		const separatorIndex = line.indexOf(" ");
		const objectId = line.slice(0, Math.max(0, separatorIndex));
		const refName = line.slice(separatorIndex + 1);
		if (separatorIndex < 0 || !refName) {
			throw new Error(`无法解析 bundle 头部：${JSON.stringify(line)}`);
		}
		assertGitObjectId(objectId, "bundle ref 指向的对象");
		references.push({ objectId, refName });
	}
	return { capabilities, prerequisiteCommits, references };
}

async function computeFileSha256(filePath: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(filePath)) {
		hash.update(chunk);
	}
	return hash.digest("hex");
}

/**
 * 在 repoPath 运行 `git bundle create <bundlePath> <refs...> ^<排除边界...>`。接收方声明的 have 只用来缩小 bundle：
 * 不合法、本仓库没有或与要发送的历史无关的 have 一律丢弃，绝不因此失败；have 为空时 bundle 含完整历史。
 * 生成后核对 bundle 头部恰好是请求的 ref 且指向当前提交。
 */
export async function createGitBundleForWorkingStateTransfer(input: {
	repoPath: string;
	refNames: readonly string[];
	prerequisiteHaveCommits: readonly string[];
	bundlePath: string;
}): Promise<{ bundleSha256: string; byteLength: number; prerequisiteCommits: string[] }> {
	assertAbsolutePath(input.repoPath, "repoPath");
	assertAbsolutePath(input.bundlePath, "bundlePath");
	if (input.refNames.length === 0 || new Set(input.refNames).size !== input.refNames.length) {
		throw new Error("refNames 必须非空且不能重复");
	}
	const tipByRefName = new Map<string, string>();
	for (const refName of input.refNames) {
		assertSafeFullRefName(refName);
		const target = await runGit(input.repoPath, ["rev-parse", "--verify", "--quiet", `${refName}^{commit}`]);
		if (!target.ok || !isGitObjectId(target.stdout)) {
			throw new Error(`要打包的 ref 不存在或不指向提交：${refName}`);
		}
		tipByRefName.set(refName, target.stdout);
	}
	const exclusions = await resolveBundleExclusionCommits(
		input.repoPath,
		[...new Set(tipByRefName.values())],
		input.prerequisiteHaveCommits,
	);
	await requireGitStdout(
		input.repoPath,
		[
			"bundle",
			"create",
			"--quiet",
			input.bundlePath,
			"--end-of-options",
			...input.refNames,
			...exclusions.map((commit) => `^${commit}`),
		],
		"创建交接 bundle",
	);
	const header = await readGitBundleHeader(input.bundlePath);
	const bundledTipByRefName = new Map(header.references.map((reference) => [reference.refName, reference.objectId]));
	if (
		header.references.length !== tipByRefName.size ||
		[...tipByRefName].some(([refName, tip]) => bundledTipByRefName.get(refName) !== tip)
	) {
		throw new Error("生成的 bundle 未包含全部请求的 ref");
	}
	const [bundleSha256, bundleStat] = await Promise.all([computeFileSha256(input.bundlePath), stat(input.bundlePath)]);
	return { bundleSha256, byteLength: bundleStat.size, prerequisiteCommits: header.prerequisiteCommits };
}

// ---------------------------------------------------------------------------------------------------------------------
// 接收侧：抓取、物化
// ---------------------------------------------------------------------------------------------------------------------

async function deleteRefsBestEffort(repoPath: string, refNames: readonly string[]): Promise<void> {
	for (const refName of refNames) {
		await runGit(repoPath, ["update-ref", "-d", refName]);
	}
}

/**
 * 接收方：校验不可信 bundle 后抓取到 `refs/kanban/<targetRefNamespace>/{head,index,worktree}`。
 * bundle 的 ref 必须恰好是 sourceRefNames 三个（不多不少）、不带对象格式以外的 capability；先 `bundle verify`，
 * 再以 `transfer.fsckObjects=true` 抓取，最后核对提交链 W → I → H 都是单父提交。任一核对失败都删除本次写入的目标 ref。
 */
export async function fetchVerifiedGitBundleIntoRefNamespace(input: {
	repoPath: string;
	bundlePath: string;
	sourceRefNames: { head: string; index: string; worktree: string };
	targetRefNamespace: readonly string[];
	// 同一批迁出共用的 bundle 里还有兄弟卡的 refs：只允许同样是迁出命名空间下 head／index／worktree 形状的 ref，
	// 而且只 fetch 自己的三个。
	allowSiblingTransferRefsOfSameBatch?: boolean;
}): Promise<{ head: string; index: string; worktree: string }> {
	assertAbsolutePath(input.repoPath, "repoPath");
	assertAbsolutePath(input.bundlePath, "bundlePath");
	assertTransferSourceRefNames(input.sourceRefNames);
	const targetRefNames = resolveGitWorkingStateTransferRefNames(input.targetRefNamespace);
	const repositoryObjectFormat = await readRepositoryObjectFormat(input.repoPath);

	const header = await readGitBundleHeader(input.bundlePath);
	const unexpectedCapabilities = [...header.capabilities.keys()].filter((name) => name !== "object-format");
	if (unexpectedCapabilities.length > 0) {
		throw new Error(`bundle 带有不接受的 capability：${unexpectedCapabilities.join(", ")}`);
	}
	const bundleObjectFormat = header.capabilities.get("object-format") ?? "sha1";
	if (bundleObjectFormat !== repositoryObjectFormat) {
		throw new Error(`bundle 对象格式 ${bundleObjectFormat} 与接收仓库 ${repositoryObjectFormat} 不一致`);
	}
	const advertisedObjectIdByLeaf = new Map<GitWorkingStateTransferRefLeaf, string>();
	for (const leaf of GIT_WORKING_STATE_TRANSFER_REF_LEAVES) {
		const matches = header.references.filter((reference) => reference.refName === input.sourceRefNames[leaf]);
		const advertised = matches[0];
		if (matches.length !== 1 || !advertised) {
			throw new Error(`bundle 缺少或重复 ${leaf} ref：${input.sourceRefNames[leaf]}`);
		}
		advertisedObjectIdByLeaf.set(leaf, advertised.objectId);
	}
	const ownRefNames = new Set(GIT_WORKING_STATE_TRANSFER_REF_LEAVES.map((leaf) => input.sourceRefNames[leaf]));
	const extraReferences = header.references.filter((reference) => !ownRefNames.has(reference.refName));
	if (!input.allowSiblingTransferRefsOfSameBatch && extraReferences.length > 0) {
		throw new Error("bundle 的 ref 必须恰好是 head、index、worktree 三个");
	}
	const siblingTransferRefPattern =
		/^refs\/kanban\/task-peer-releases\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[^/\s]+\/(?:head|index|worktree)$/u;
	const unexpectedReference = extraReferences.find((reference) => !siblingTransferRefPattern.test(reference.refName));
	if (unexpectedReference) {
		throw new Error(`共享 bundle 里有不属于同批迁出的 ref：${unexpectedReference.refName}`);
	}

	await requireGitStdout(
		input.repoPath,
		["bundle", "verify", "--quiet", "--end-of-options", input.bundlePath],
		"校验 bundle",
	);
	const targetRefList = GIT_WORKING_STATE_TRANSFER_REF_LEAVES.map((leaf) => targetRefNames[leaf]);
	try {
		await requireGitStdout(
			input.repoPath,
			[
				"-c",
				"transfer.fsckObjects=true",
				"fetch",
				"--quiet",
				"--no-tags",
				"--no-write-fetch-head",
				"--no-recurse-submodules",
				"--end-of-options",
				input.bundlePath,
				...GIT_WORKING_STATE_TRANSFER_REF_LEAVES.map(
					(leaf) => `+${input.sourceRefNames[leaf]}:${targetRefNames[leaf]}`,
				),
			],
			"从 bundle 抓取交接 ref",
		);
		const fetched = { head: "", index: "", worktree: "" };
		for (const leaf of GIT_WORKING_STATE_TRANSFER_REF_LEAVES) {
			const target = await runGit(input.repoPath, [
				"rev-parse",
				"--verify",
				"--quiet",
				`${targetRefNames[leaf]}^{commit}`,
			]);
			if (!target.ok || target.stdout !== advertisedObjectIdByLeaf.get(leaf)) {
				throw new Error(`抓取后的 ${leaf} ref 与 bundle 声明不一致或不是提交`);
			}
			fetched[leaf] = target.stdout;
		}
		const indexParents = await readCommitParents(input.repoPath, fetched.index);
		const worktreeParents = await readCommitParents(input.repoPath, fetched.worktree);
		if (indexParents.length !== 1 || indexParents[0] !== fetched.head) {
			throw new Error("bundle 的 index 提交必须以 head 提交为唯一父提交");
		}
		if (worktreeParents.length !== 1 || worktreeParents[0] !== fetched.index) {
			throw new Error("bundle 的 worktree 提交必须以 index 提交为唯一父提交");
		}
		return fetched;
	} catch (error) {
		await deleteRefsBestEffort(input.repoPath, targetRefList);
		throw error;
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// 辅助 ref 的 bundle（例如 turn checkpoint）：与主 bundle 分开打、分开抓，不影响主 bundle「恰好三个 ref」的核对。
// ---------------------------------------------------------------------------------------------------------------------

/**
 * A 侧：把一组 ref 单独打一个 bundle。excludedCommits 是接收方抓主 bundle 后必然已有的提交（通常是 H）：
 * 直接作为 `^<提交>` 排除——与要发送的提交没有共同历史的排除项对 git 不起作用（既不排除对象，也不成为前置提交），
 * 所以不需要像主 bundle 那样先换成 merge-base。全部 ref 都已被排除覆盖（git 拒绝打空 bundle）时返回 null；
 * 被排除覆盖而被 git 丢掉的单个 ref 不在返回的 bundledRefs 里。
 */
export async function createGitBundleOfAuxiliaryRefs(input: {
	repoPath: string;
	refNames: readonly string[];
	excludedCommits: readonly string[];
	bundlePath: string;
}): Promise<{ bundledRefs: Array<{ refName: string; objectId: string }>; byteLength: number } | null> {
	assertAbsolutePath(input.repoPath, "repoPath");
	assertAbsolutePath(input.bundlePath, "bundlePath");
	if (input.refNames.length === 0 || new Set(input.refNames).size !== input.refNames.length) {
		throw new Error("refNames 必须非空且不能重复");
	}
	for (const refName of input.refNames) assertSafeFullRefName(refName);
	for (const commit of input.excludedCommits) assertGitObjectId(commit, "排除的提交");
	const result = await runGitWithStreamedOutput(input.repoPath, [
		"bundle",
		"create",
		"--quiet",
		input.bundlePath,
		"--end-of-options",
		...input.refNames,
		...[...new Set(input.excludedCommits)].map((commit) => `^${commit}`),
	]);
	if (result.exitCode !== 0) {
		await rm(input.bundlePath, { force: true });
		if (/empty bundle/iu.test(result.stderr)) return null;
		throw new Error(`创建辅助 bundle 失败（git 退出码 ${result.exitCode}）：${result.stderr}`);
	}
	const header = await readGitBundleHeader(input.bundlePath);
	const requested = new Set(input.refNames);
	const bundledRefs = header.references
		.filter((reference) => requested.has(reference.refName))
		.map((reference) => ({ refName: reference.refName, objectId: reference.objectId }));
	if (bundledRefs.length !== header.references.length) {
		throw new Error("生成的辅助 bundle 含有未请求的 ref");
	}
	return { bundledRefs, byteLength: (await stat(input.bundlePath)).size };
}

/**
 * B 侧：校验不可信的辅助 bundle 后抓取。bundle 里的每个 ref 都必须被 mapAdvertisedRefName 接受（返回本机目标 ref 名，
 * 且落在 targetRefPrefix 下），有一个不接受就整份拒绝；只接受对象格式这一个 capability；先 `bundle verify`
 *（前置提交本机必须已有），再以 `transfer.fsckObjects=true` 抓取，最后核对每个目标 ref 都是 bundle 声明的那个提交。
 * 任一核对失败都删除本次写入的目标 ref。
 */
export async function fetchVerifiedAuxiliaryRefBundle(input: {
	repoPath: string;
	bundlePath: string;
	targetRefPrefix: string;
	mapAdvertisedRefName: (refName: string) => string | null;
	maximumRefCount: number;
}): Promise<Array<{ advertisedRefName: string; targetRefName: string; commit: string }>> {
	assertAbsolutePath(input.repoPath, "repoPath");
	assertAbsolutePath(input.bundlePath, "bundlePath");
	if (!input.targetRefPrefix.startsWith(KANBAN_TRANSFER_REF_PREFIX) || !input.targetRefPrefix.endsWith("/")) {
		throw new Error(`目标 ref 前缀不合法：${JSON.stringify(input.targetRefPrefix)}`);
	}
	const repositoryObjectFormat = await readRepositoryObjectFormat(input.repoPath);
	const header = await readGitBundleHeader(input.bundlePath);
	const unexpectedCapabilities = [...header.capabilities.keys()].filter((name) => name !== "object-format");
	if (unexpectedCapabilities.length > 0) {
		throw new Error(`bundle 带有不接受的 capability：${unexpectedCapabilities.join(", ")}`);
	}
	const bundleObjectFormat = header.capabilities.get("object-format") ?? "sha1";
	if (bundleObjectFormat !== repositoryObjectFormat) {
		throw new Error(`bundle 对象格式 ${bundleObjectFormat} 与接收仓库 ${repositoryObjectFormat} 不一致`);
	}
	if (header.references.length === 0 || header.references.length > input.maximumRefCount) {
		throw new Error(`辅助 bundle 的 ref 数量（${header.references.length}）不在允许范围内`);
	}
	const planned: Array<{ advertisedRefName: string; targetRefName: string; commit: string }> = [];
	const seenAdvertised = new Set<string>();
	const seenTargets = new Set<string>();
	for (const reference of header.references) {
		const targetRefName = input.mapAdvertisedRefName(reference.refName);
		if (!targetRefName) throw new Error(`辅助 bundle 里有不接受的 ref：${reference.refName}`);
		assertSafeFullRefName(targetRefName);
		if (!targetRefName.startsWith(input.targetRefPrefix))
			throw new Error(`目标 ref 不在预期前缀下：${targetRefName}`);
		if (seenAdvertised.has(reference.refName) || seenTargets.has(targetRefName)) {
			throw new Error(`辅助 bundle 里有重复的 ref：${reference.refName}`);
		}
		seenAdvertised.add(reference.refName);
		seenTargets.add(targetRefName);
		planned.push({ advertisedRefName: reference.refName, targetRefName, commit: reference.objectId });
	}
	await requireGitStdout(
		input.repoPath,
		["bundle", "verify", "--quiet", "--end-of-options", input.bundlePath],
		"校验辅助 bundle",
	);
	try {
		await requireStreamedGitStdout(
			input.repoPath,
			[
				"-c",
				"transfer.fsckObjects=true",
				"fetch",
				"--quiet",
				"--no-tags",
				"--no-write-fetch-head",
				"--no-recurse-submodules",
				"--end-of-options",
				input.bundlePath,
				...planned.map((entry) => `+${entry.advertisedRefName}:${entry.targetRefName}`),
			],
			"从辅助 bundle 抓取 ref",
		);
		const listed = await requireStreamedGitStdout(
			input.repoPath,
			["for-each-ref", "--format=%(refname)%00%(objectname)%00%(objecttype)", input.targetRefPrefix],
			"读取抓取后的 ref",
		);
		const fetchedByTarget = new Map<string, { objectId: string; objectType: string }>();
		for (const line of listed.split("\n")) {
			const [refName, objectId, objectType] = line.split("\0");
			if (refName && objectId && objectType) fetchedByTarget.set(refName, { objectId, objectType });
		}
		for (const entry of planned) {
			const fetched = fetchedByTarget.get(entry.targetRefName);
			if (!fetched || fetched.objectType !== "commit" || fetched.objectId !== entry.commit) {
				throw new Error(`抓取后的 ${entry.targetRefName} 与 bundle 声明不一致或不是提交`);
			}
		}
		return planned;
	} catch (error) {
		await deleteRefsBestEffort(
			input.repoPath,
			planned.map((entry) => entry.targetRefName),
		);
		throw error;
	}
}

/**
 * 把一批 ref 指向给定提交，只建本机还没有的：已有且指向同一提交的算已存在（重放），已有但指向别的提交的不动、算冲突。
 * 要建的那些在一个 `update-ref --stdin` 事务里一起建（`create` 要求 ref 不存在，并发写入者先建了就整批失败，绝不覆盖）。
 */
export async function createGitRefsThatDoNotExistYet(input: {
	repoPath: string;
	refs: ReadonlyArray<{ refName: string; commit: string }>;
	// 这批 ref 共同的前缀：一次 for-each-ref 读出现状。
	commonRefPrefix: string;
}): Promise<{ createdRefNames: string[]; alreadyPresentRefNames: string[]; conflictingRefNames: string[] }> {
	assertAbsolutePath(input.repoPath, "repoPath");
	if (!input.commonRefPrefix.startsWith(KANBAN_TRANSFER_REF_PREFIX) || !input.commonRefPrefix.endsWith("/")) {
		throw new Error(`ref 前缀不合法：${JSON.stringify(input.commonRefPrefix)}`);
	}
	for (const ref of input.refs) {
		assertSafeFullRefName(ref.refName);
		assertGitObjectId(ref.commit, "ref 指向的提交");
		if (!ref.refName.startsWith(input.commonRefPrefix)) throw new Error(`ref 不在给定前缀下：${ref.refName}`);
	}
	const listed = await requireStreamedGitStdout(
		input.repoPath,
		["for-each-ref", "--format=%(refname)%00%(objectname)", input.commonRefPrefix],
		"读取现有 ref",
	);
	const existing = new Map<string, string>();
	for (const line of listed.split("\n")) {
		const [refName, objectId] = line.split("\0");
		if (refName && objectId) existing.set(refName, objectId);
	}
	const toCreate: Array<{ refName: string; commit: string }> = [];
	const alreadyPresentRefNames: string[] = [];
	const conflictingRefNames: string[] = [];
	for (const ref of input.refs) {
		const current = existing.get(ref.refName);
		if (current === undefined) toCreate.push(ref);
		else if (current === ref.commit) alreadyPresentRefNames.push(ref.refName);
		else conflictingRefNames.push(ref.refName);
	}
	if (toCreate.length > 0) {
		await requireStreamedGitStdout(input.repoPath, ["update-ref", "--stdin"], "建立 ref", {
			standardInput: toCreate.map((ref) => `create ${ref.refName} ${ref.commit}\n`).join(""),
		});
	}
	return { createdRefNames: toCreate.map((ref) => ref.refName), alreadyPresentRefNames, conflictingRefNames };
}

/** 删除某个 `refs/kanban/` 前缀下的全部 ref（尽力而为，一个事务）。 */
export async function deleteGitRefsUnderKanbanPrefixBestEffort(repoPath: string, refPrefix: string): Promise<void> {
	if (!refPrefix.startsWith(KANBAN_TRANSFER_REF_PREFIX) || !refPrefix.endsWith("/")) {
		throw new Error(`ref 前缀不合法：${JSON.stringify(refPrefix)}`);
	}
	const listed = await runGitWithStreamedOutput(repoPath, ["for-each-ref", "--format=%(refname)", refPrefix]);
	const refNames = listed.exitCode === 0 ? listed.stdout.split("\n").filter(Boolean) : [];
	if (refNames.length === 0) return;
	await runGitWithStreamedOutput(repoPath, ["update-ref", "--stdin"], {
		standardInput: refNames.map((refName) => `delete ${refName}\n`).join(""),
	});
}

/**
 * 接收方：调用方已执行 `git worktree add --detach <worktreePath> <headCommit>` 之后调用。
 * `read-tree -u --reset W` 把工作区检出为 W，`read-tree I` 只把暂存区设为 I（不碰文件），再 `update-index -q --refresh`。
 */
export async function materializeGitWorkingStateIntoDetachedWorktree(input: {
	worktreePath: string;
	indexCommit: string;
	worktreeCommit: string;
}): Promise<void> {
	assertGitObjectId(input.indexCommit, "indexCommit");
	assertGitObjectId(input.worktreeCommit, "worktreeCommit");
	const location = await resolveGitWorktreeLocation(input.worktreePath);
	await requireGitStdout(
		location.topLevelPath,
		["read-tree", "-u", "--reset", "--end-of-options", input.worktreeCommit],
		"检出工作区状态",
	);
	await requireGitStdout(
		location.topLevelPath,
		["read-tree", "--end-of-options", input.indexCommit],
		"写入暂存区状态",
	);
	const refreshed = await runGit(location.topLevelPath, ["update-index", "-q", "--refresh"]);
	if (!refreshed.ok && refreshed.exitCode !== 1) {
		throw new Error(`刷新暂存区失败：${refreshed.error ?? refreshed.output}`);
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// 两侧共用：核验
// ---------------------------------------------------------------------------------------------------------------------

function appendPathMismatches(mismatches: string[], description: string, paths: readonly string[]): void {
	const sortedPaths = [...paths].sort();
	for (const path of sortedPaths.slice(0, MAXIMUM_VERIFICATION_PATH_MISMATCHES)) {
		mismatches.push(`${description}：${path}`);
	}
	if (sortedPaths.length > MAXIMUM_VERIFICATION_PATH_MISMATCHES) {
		mismatches.push(`${description}：另有 ${sortedPaths.length - MAXIMUM_VERIFICATION_PATH_MISMATCHES} 处未列出`);
	}
}

// 冻结时留下的 index 能不能当停写核验的种子：影响内容换算的设置与冻结时相同；复制（带它自己的 mtime）后写树必须
// 正好是 W，且没有 `add -A`／`update-index --refresh` 会跳过的条目。任何一步不成立都返回 false，由调用方退回全量哈希。
async function seedTemporaryIndexFromFrozenWorktreeIndex(
	location: GitWorktreeLocation,
	frozenWorktreeIndexPath: string,
	temporaryIndexPath: string,
	expectedWorktreeTree: string,
): Promise<boolean> {
	try {
		const recordedSettings = await readFile(
			frozenWorktreeIndexContentConversionSettingsPath(frozenWorktreeIndexPath),
			"utf8",
		).catch(() => null);
		if (
			recordedSettings === null ||
			recordedSettings !== (await computeContentConversionSettingsFingerprint(location))
		)
			return false;
		await copyIndexFileKeepingRacyCleanReference(frozenWorktreeIndexPath, temporaryIndexPath);
		const tree = await runGit(location.topLevelPath, [...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "write-tree"], {
			env: createTemporaryIndexGitEnvironment(temporaryIndexPath),
		});
		if (!tree.ok || tree.stdout !== expectedWorktreeTree) return false;
		return !(await temporaryIndexHasEntriesThatAddSkips(location, temporaryIndexPath));
	} catch {
		return false;
	}
}

/** 冻结时留下的 index 能否作这次停写核验的 stat 基准（verifyGitWorkingStateMatchesTrees 用同一判定）。只读。 */
export async function canVerifyAgainstFrozenWorktreeIndex(input: {
	worktreePath: string;
	frozenWorktreeIndexPath: string;
	expectedWorktreeTree: string;
}): Promise<boolean> {
	assertGitObjectId(input.expectedWorktreeTree, "expectedWorktreeTree");
	const location = await resolveGitWorktreeLocation(input.worktreePath);
	return await withTemporaryDirectory(
		async (temporaryDirectoryPath) =>
			await seedTemporaryIndexFromFrozenWorktreeIndex(
				location,
				input.frozenWorktreeIndexPath,
				join(temporaryDirectoryPath, "frozen-worktree-index-copy"),
				input.expectedWorktreeTree,
			),
	);
}

/**
 * 两侧共用：B 物化后、A 落定时核验工作树与 H / I / W 逐字节一致。
 * 工作区核验用以 W 为种子的临时 index：W 里的文件在临时 index 中都是 tracked，接收方独有的 exclude 规则藏不住它们；
 * 再要求相对该临时 index 没有未被忽略的未跟踪文件。只读：不改真实 index、不写 ref。
 * A 落定时可传冻结时留下的 index（frozenWorktreeIndexPath）：它的树就是 W，又带着冻结那一刻的 stat 信息，
 * 于是 `update-index --refresh` 只重新哈希 stat 变了的文件（与 `git status` 同一机制，含 racy-git 处理与 ctime 比较），
 * 不必通读整个工作区。读不到、树对不上或带了 `add -A` 会跳过的条目时，退回以 W 为种子的全量哈希。
 */
export async function verifyGitWorkingStateMatchesTrees(input: {
	worktreePath: string;
	expected: GitWorkingStateTrees;
	frozenWorktreeIndexPath?: string | null;
}): Promise<{ matches: true } | { matches: false; mismatches: string[] }> {
	assertGitObjectId(input.expected.headCommit, "expected.headCommit");
	assertGitObjectId(input.expected.indexTree, "expected.indexTree");
	assertGitObjectId(input.expected.worktreeTree, "expected.worktreeTree");
	const location = await resolveGitWorktreeLocation(input.worktreePath);
	const topLevelPath = location.topLevelPath;
	const mismatches: string[] = [];

	const head = await runGit(topLevelPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	const actualHead = head.ok ? head.stdout : "（无）";
	if (actualHead !== input.expected.headCommit) {
		mismatches.push(`HEAD 应为 ${input.expected.headCommit}，实际为 ${actualHead}`);
	}

	await withTemporaryDirectory(async (temporaryDirectoryPath) => {
		try {
			const { indexTree: actualIndexTree } = await writeIndexTreeFromRealIndexCopy(location, temporaryDirectoryPath);
			if (actualIndexTree !== input.expected.indexTree) {
				mismatches.push(`暂存区树应为 ${input.expected.indexTree}，实际为 ${actualIndexTree}`);
			}
		} catch (error) {
			mismatches.push(`暂存区无法写成树：${error instanceof Error ? error.message : String(error)}`);
		}

		const worktreeIndexPath = join(temporaryDirectoryPath, "expected-worktree-index");
		const env = createTemporaryIndexGitEnvironment(worktreeIndexPath);
		const seededFromFrozenIndex = input.frozenWorktreeIndexPath
			? await seedTemporaryIndexFromFrozenWorktreeIndex(
					location,
					input.frozenWorktreeIndexPath,
					worktreeIndexPath,
					input.expected.worktreeTree,
				)
			: false;
		if (!seededFromFrozenIndex) {
			await rm(worktreeIndexPath, { force: true });
			const seeded = await runGit(
				topLevelPath,
				[...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "read-tree", "--end-of-options", input.expected.worktreeTree],
				{ env },
			);
			if (!seeded.ok) {
				mismatches.push(`无法读取预期工作区树 ${input.expected.worktreeTree}：${seeded.error ?? seeded.output}`);
				return;
			}
		}
		await runGit(topLevelPath, [...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "update-index", "-q", "--refresh"], { env });
		const differingPaths = splitNulTerminatedRecords(
			await requireStreamedGitStdout(
				topLevelPath,
				[...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "diff-files", "-z", "--name-only"],
				"比较工作区与预期工作区树",
				{ env },
			),
		);
		appendPathMismatches(mismatches, "工作区文件与预期不一致", [...new Set(differingPaths)]);
		const unexpectedUntrackedPaths = splitNulTerminatedRecords(
			await requireStreamedGitStdout(
				topLevelPath,
				[...TEMPORARY_INDEX_CONFIG_ARGUMENTS, "ls-files", "-z", "--others", "--exclude-standard"],
				"列出预期之外的未跟踪文件",
				{ env },
			),
		);
		appendPathMismatches(mismatches, "存在预期之外的未跟踪文件", unexpectedUntrackedPaths);
	});

	return mismatches.length === 0 ? { matches: true } : { matches: false, mismatches };
}
