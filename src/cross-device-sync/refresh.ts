// 把本机 base 分支 ff-only 追到主线远端（main 的权威）。runtime 定时拉取、建卡前拉取与 CLI 共用这一个入口。
//
// 只做三种安全推进之一，其余一律跳过并说明原因：
// - 远端与本地相同 / 本地已包含远端（本地领先）：不动；
// - 本地是远端祖先：确认工作树改动与快进区间不重叠且无进行中的 git 操作时 `merge --ff-only`，未被任何工作树检出时
//   `update-ref <new> <old>`（CAS）；
// - 分叉：不自动 merge/rebase，交给 base-branch-sync 吸收流程。
// 写入只在与 skill 共用的 base ref 锁内进行；fetch 在锁外（只更新 remote-tracking ref）。

import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { runGit } from "../workspace/git-utils";
import { describeIndependentBackupRouteOccupancy, tryAcquireBaseRefLock } from "./base-ref-lock";
import { readCrossDeviceSyncConfig } from "./config";
import {
	type CommitRelation,
	classifyCommitRelation,
	createNonInteractiveGitEnv,
	isAncestor,
	readRefOid,
} from "./git-refs";
import { fetchPublicMain, publicGitEnv, publicMainRef } from "./public-first";

const DEFAULT_FETCH_TIMEOUT_MS = 60_000;
const LOCAL_GIT_TIMEOUT_MS = 30_000;
const DEPENDENCY_MANIFEST_FILE_NAMES = new Set([
	"package.json",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lockb",
]);
const IN_PROGRESS_GIT_OPERATION_MARKERS: ReadonlyArray<readonly [string, string]> = [
	["MERGE_HEAD", "merge"],
	["rebase-merge", "rebase"],
	["rebase-apply", "rebase"],
	["CHERRY_PICK_HEAD", "cherry-pick"],
	["REVERT_HEAD", "revert"],
	["BISECT_LOG", "bisect"],
	["sequencer", "sequencer"],
];

export type BaseRefreshStatus =
	| "already_equal"
	| "fast_forwarded"
	| "local_ahead"
	| "diverged"
	| "skipped_remote_missing"
	| "skipped_remote_branch_missing"
	| "skipped_local_base_missing"
	| "skipped_not_on_branch"
	| "skipped_dirty"
	| "skipped_git_operation_in_progress"
	| "skipped_locked"
	| "skipped_backup_route"
	| "skipped_untracked_would_be_overwritten"
	| "fetch_failed"
	| "fast_forward_failed";

export interface BaseRefreshResult {
	repoPath: string;
	baseRef: string | null;
	publicRemote: string;
	status: BaseRefreshStatus;
	localTipBefore: string | null;
	localTipAfter: string | null;
	remoteTip: string | null;
	/** 本次快进范围里改动的依赖清单（package.json、lockfile 等）；非空时需要在该仓库补装依赖。 */
	changedDependencyManifestPaths: string[];
	detail: string | null;
}

const rawGitOptions = { trimStdout: false, timeoutMs: LOCAL_GIT_TIMEOUT_MS };

/** 列表查询失败不能当作「没有检出」直接更新分支引用。 */
async function listWorktrees(repoPath: string) {
	const listed = await runGit(repoPath, ["worktree", "list", "--porcelain", "-z"], rawGitOptions);
	if (!listed.ok || !listed.stdout.endsWith("\0\0") || listed.stdout.includes("\uFFFD")) return null;
	const worktrees: { path: string; branch?: string }[] = [];
	for (const record of listed.stdout.slice(0, -2).split("\0\0")) {
		const [first, ...fields] = record.split("\0");
		if (!first?.startsWith("worktree ")) return null;
		const path = first.slice("worktree ".length);
		if (!isAbsolute(path)) return null;
		worktrees.push({ path, branch: fields.find((field) => field.startsWith("branch "))?.slice(7) });
	}
	return worktrees;
}

/** 返回检出 `refs/heads/<baseRef>` 的工作树路径。 */
export async function findWorktreeWithBranchCheckedOut(repoPath: string, baseRef: string): Promise<string | null> {
	return (await listWorktrees(repoPath))?.find(({ branch }) => branch === `refs/heads/${baseRef}`)?.path ?? null;
}

async function detectInProgressGitOperation(worktreePath: string): Promise<string | null> {
	const git = await runGit(worktreePath, ["rev-parse", "--absolute-git-dir"]);
	if (!git.ok || !git.stdout) return "无法核实工作树 Git 目录";
	for (const [marker, operation] of IN_PROGRESS_GIT_OPERATION_MARKERS) {
		try {
			await stat(join(git.stdout, marker));
			return `${worktreePath} 有进行中的 ${operation}`;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return `无法核实 ${operation} 状态`;
		}
	}
	return null;
}

/** rebase 期间 HEAD 已分离。直接查 Git 管理目录，失联工作树的目录不一定还能作为 cwd。 */
async function inspectRebase(repoPath: string, localBaseRef: string): Promise<string | null> {
	const common = await runGit(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (!common.ok || !isAbsolute(common.stdout)) return "无法核实 Git 公共目录";
	const linked = join(common.stdout, "worktrees");
	const directories = [common.stdout];
	try {
		for (const entry of await readdir(linked, { withFileTypes: true })) {
			if (entry.isDirectory() || entry.isSymbolicLink()) directories.push(join(linked, entry.name));
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "无法读取关联工作树管理目录";
	}
	for (const directory of directories) {
		for (const marker of ["rebase-merge/head-name", "rebase-apply/head-name"]) {
			const file = join(directory, marker);
			try {
				const head = (await readFile(file, "utf8")).trim();
				if (head === localBaseRef) return `${localBaseRef} 正在 rebase（${file}）`;
				if (!head) return `无法核实 rebase 状态（${file}）`;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") return `无法读取 ${file}`;
			}
		}
	}
	return null;
}

function pathKey(path: string) {
	// macOS 常用卷不区分大小写和 Unicode 规范化形式。宁可多跳过一次，也不漏掉别名。
	return process.platform === "darwin" || process.platform === "win32" ? path.normalize("NFC").toLowerCase() : path;
}

function parents(path: string) {
	const paths: string[] = [];
	for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) paths.push(path.slice(0, end));
	return paths;
}

/** 分别检查索引和工作区。关闭改名检测以保留两端路径，不能只比 HEAD 与磁盘的净差异。 */
async function inspectFastForward(worktreePath: string, fromOid: string, toOid: string) {
	const status = await runGit(
		worktreePath,
		["status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=no", "--ignore-submodules=none"],
		rawGitOptions,
	);
	const index = await runGit(worktreePath, ["ls-files", "-v", "-z"], rawGitOptions);
	const diff = await runGit(
		worktreePath,
		["diff", "--name-status", "--no-renames", "--ignore-submodules=none", "-z", fromOid, toOid, "--"],
		rawGitOptions,
	);
	if (
		[status, index, diff].some(
			({ ok, stdout }) => !ok || stdout.includes("\uFFFD") || (stdout && !stdout.endsWith("\0")),
		)
	) {
		return { blocked: "无法核实本地改动和快进路径" };
	}
	// 空索引的双树合并可能重新检出已暂存删除的文件。小写或 S 标签会使 status 漏报修改。
	if (!index.stdout && status.stdout) return { blocked: "暂存区为空且有本地改动" };
	for (const record of index.stdout.split("\0")) {
		if (record && !record.startsWith("H ")) return { blocked: "索引有未合并路径或隐藏改动标记" };
	}
	const local = new Set<string>();
	const directories = new Set<string>();
	for (const record of status.stdout.split("\0")) {
		if (!record) continue;
		const match = /^1 [A-Z.]{2} N\.\.\. (?:\d+ ){3}(?:[a-f0-9]+ ){2}(.+)$/su.exec(record);
		if (!match?.[1]) return { blocked: "工作树有未合并路径、子模块改动或无法识别的状态" };
		const path = pathKey(match[1]);
		local.add(path);
		for (const parent of parents(path)) directories.add(parent);
	}
	const added: string[] = [];
	const removed = new Set<string>();
	const changes = diff.stdout.split("\0");
	for (let i = 0; i < changes.length - 1; i += 2) {
		const kind = changes[i];
		const path = changes[i + 1];
		if (!kind || !/^[ADMT]$/u.test(kind) || !path) return { blocked: "无法识别快进路径" };
		const key = pathKey(path);
		if (local.has(key) || directories.has(key) || parents(key).some((parent) => local.has(parent))) {
			return { blocked: `快进路径与本地改动重叠：${JSON.stringify(path)}` };
		}
		if (kind === "T") {
			// gitlink 变为普通文件时，未初始化子模块的占位目录也可能有本地文件。
			const existing = await lstat(join(worktreePath, path)).catch(() => null);
			if (!existing || existing.isDirectory())
				return { blocked: `无法安全替换类型发生变化的路径：${JSON.stringify(path)}` };
		}
		if (kind === "A") added.push(path);
		if (kind === "D") removed.add(path);
	}
	return { added, removed };
}

/** 目录变为文件时，必须确认将腾空的目录里没有本地独有的条目（包括被忽略的文件）。 */
async function onlyTrackedDeletions(root: string, relative: string, removed: Set<string>): Promise<boolean> {
	const entries = await readdir(join(root, relative), { withFileTypes: true }).catch(() => null);
	if (!entries?.length) return false;
	for (const entry of entries) {
		const path = `${relative}/${entry.name}`;
		if (entry.isDirectory() ? !(await onlyTrackedDeletions(root, path, removed)) : !removed.has(path)) return false;
	}
	return true;
}

async function listIncomingAddedPathsPresentInWorktree(
	worktreePath: string,
	added: string[],
	removed: Set<string>,
): Promise<string[] | null> {
	const colliding: string[] = [];
	for (const path of added) {
		const segments = path.split("/");
		for (let depth = 1; depth <= segments.length; depth += 1) {
			const relative = segments.slice(0, depth).join("/");
			const entry = await lstat(join(worktreePath, relative)).catch((error: NodeJS.ErrnoException) =>
				error.code === "ENOENT" ? null : undefined,
			);
			if (entry === undefined) return null;
			if (!entry) break;
			const isLeaf = depth === segments.length;
			if (!entry.isDirectory() && removed.has(relative)) break;
			if (isLeaf && entry.isDirectory() && (await onlyTrackedDeletions(worktreePath, path, removed))) break;
			if (isLeaf || !entry.isDirectory()) {
				colliding.push(path);
				break;
			}
		}
	}
	return colliding;
}

async function listChangedDependencyManifests(repoPath: string, fromOid: string, toOid: string): Promise<string[]> {
	const diff = await runGit(repoPath, ["diff", "--name-only", "--no-renames", fromOid, toOid]);
	if (!diff.ok) return [];
	return diff.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((path) => path && DEPENDENCY_MANIFEST_FILE_NAMES.has(basename(path)));
}

export async function refreshLocalBaseFromPublicRemote(input: {
	repoPath: string;
	/** 省略时取 repoPath 当前检出的分支。 */
	baseRef?: string;
	/** 进入 base ref 锁 owner token，标明是哪项作业。 */
	ownerLabel: string;
	fetchTimeoutMs?: number;
	/** 交回时刚取得的远端观察；必须可以在本项目的专用引用中复核。 */
	observedPublicTip?: string;
}): Promise<BaseRefreshResult> {
	const config = await readCrossDeviceSyncConfig(input.repoPath);
	const publicRef = await publicMainRef(input.repoPath, input.baseRef);
	const publicRemote = publicRef ? "origin" : config.publicRemote;
	const result: BaseRefreshResult = {
		repoPath: input.repoPath,
		baseRef: input.baseRef ?? null,
		publicRemote,
		status: "already_equal",
		localTipBefore: null,
		localTipAfter: null,
		remoteTip: null,
		changedDependencyManifestPaths: [],
		detail: null,
	};
	const finish = (status: BaseRefreshStatus, detail: string | null = null): BaseRefreshResult => {
		result.status = status;
		result.detail = detail;
		return result;
	};

	let baseRef = input.baseRef ?? null;
	if (publicRef) result.baseRef = baseRef = "main";
	if (!baseRef) {
		const current = await runGit(input.repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
		if (!current.ok || !current.stdout) {
			return finish("skipped_not_on_branch", "仓库当前是 detached HEAD，没有可追的 base 分支");
		}
		baseRef = current.stdout;
		result.baseRef = baseRef;
	}
	const localBaseRef = `refs/heads/${baseRef}`;
	const remoteTrackingRef = `refs/remotes/${config.publicRemote}/${baseRef}`;

	if (input.observedPublicTip && !publicRef) return finish("fetch_failed", "项目协议已变化，未更新本机 main。");
	if (
		!publicRef &&
		!input.observedPublicTip &&
		!(await runGit(input.repoPath, ["remote", "get-url", "--", publicRemote])).ok
	) {
		return finish("skipped_remote_missing", `未配置远端 ${publicRemote}`);
	}
	result.localTipBefore = await readRefOid(input.repoPath, localBaseRef);
	if (publicRef) {
		if (input.observedPublicTip) {
			const verified = await readRefOid(input.repoPath, publicRef);
			if (
				!verified ||
				!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(input.observedPublicTip) ||
				(verified !== input.observedPublicTip &&
					!(
						await runGit(input.repoPath, ["merge-base", "--is-ancestor", input.observedPublicTip, verified], {
							env: publicGitEnv(),
						})
					).ok)
			)
				return finish("fetch_failed", "无法复核交回后的远端证明。");
			result.remoteTip = verified;
		} else {
			result.remoteTip = await fetchPublicMain(input.repoPath, publicRef, input.fetchTimeoutMs);
		}
		if (!result.remoteTip) return finish("fetch_failed", "无法刷新 origin/main");
	} else {
		if (!result.localTipBefore) {
			return finish("skipped_local_base_missing", `本地分支 ${baseRef} 不存在`);
		}

		const fetched = await runGit(
			input.repoPath,
			[
				"-c",
				"core.hooksPath=/dev/null",
				"fetch",
				"--no-tags",
				"--no-write-fetch-head",
				"--",
				config.publicRemote,
				`+${localBaseRef}:${remoteTrackingRef}`,
			],
			{ env: createNonInteractiveGitEnv(), timeoutMs: input.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS },
		);
		if (!fetched.ok) {
			if (/couldn't find remote ref/iu.test(fetched.stderr)) {
				return finish("skipped_remote_branch_missing", `${config.publicRemote} 上没有分支 ${baseRef}`);
			}
			return finish("fetch_failed", fetched.stderr || fetched.error);
		}
		result.remoteTip = await readRefOid(input.repoPath, remoteTrackingRef);
		if (!result.remoteTip) {
			return finish("fetch_failed", `fetch 后读不到 ${remoteTrackingRef}`);
		}
	}
	const attempt = await tryAcquireBaseRefLock({ repoPath: input.repoPath, baseRef, ownerLabel: input.ownerLabel });
	if (!attempt.acquired) {
		return finish("skipped_locked", `base ref 锁被占用（${attempt.currentOwnerToken ?? "owner 未知"}）`);
	}
	try {
		// 锁内重读：fetch 期间本地 base 可能已被别的流程推进。
		const localTip = await readRefOid(input.repoPath, localBaseRef);
		result.localTipBefore = localTip;
		result.localTipAfter = localTip;
		if (!localTip) return finish("skipped_local_base_missing", `本地分支 ${baseRef} 不存在`);
		if (localTip === result.remoteTip) return finish("already_equal");
		if (await isAncestor(input.repoPath, result.remoteTip, localTip)) {
			return finish("local_ahead", `本地 ${baseRef} 领先 ${publicRemote}，等待落地流程发布`);
		}
		if (!(await isAncestor(input.repoPath, localTip, result.remoteTip))) {
			return finish(
				"diverged",
				publicRef
					? "本地 main 与 origin/main 已分叉，已保留本机提交。"
					: `本地 ${baseRef} 与 ${publicRemote}/${baseRef} 已分叉，需要经 base-branch-sync 吸收`,
			);
		}

		const worktrees = await listWorktrees(input.repoPath);
		if (!worktrees) return finish("skipped_dirty", "无法核实分支检出位置");
		const checkedOut = worktrees.filter(({ branch }) => branch === localBaseRef);
		if (checkedOut.length > 1) return finish("skipped_dirty", "同一分支在多个工作树检出");
		const rebase = await inspectRebase(input.repoPath, localBaseRef);
		if (rebase) return finish("skipped_git_operation_in_progress", rebase);
		const checkedOutWorktreePath = checkedOut[0]?.path;
		if (checkedOutWorktreePath) {
			const backupRouteOccupancy = await describeIndependentBackupRouteOccupancy(checkedOutWorktreePath);
			if (backupRouteOccupancy) return finish("skipped_backup_route", backupRouteOccupancy);
			const operation = await detectInProgressGitOperation(checkedOutWorktreePath);
			if (operation) return finish("skipped_git_operation_in_progress", operation);
			const inspected = await inspectFastForward(checkedOutWorktreePath, localTip, result.remoteTip);
			if (!inspected.added) return finish("skipped_dirty", inspected.blocked);
			// git 会静默覆盖被忽略的文件（例如本机专属的 .env）：逐项检查新增路径，只放行随本次快进腾空的已跟踪条目。
			const collidingPaths = await listIncomingAddedPathsPresentInWorktree(
				checkedOutWorktreePath,
				inspected.added,
				inspected.removed,
			);
			if (collidingPaths === null) {
				return finish("skipped_untracked_would_be_overwritten", "无法核实快进新增路径的本地文件状态");
			}
			if (collidingPaths.length > 0) {
				return finish(
					"skipped_untracked_would_be_overwritten",
					`快进会覆盖 ${checkedOutWorktreePath} 中未跟踪或被忽略的文件：${collidingPaths.slice(0, 5).join(", ")}`,
				);
			}
			const branch = await runGit(checkedOutWorktreePath, ["symbolic-ref", "-q", "HEAD"]);
			if (
				!branch.ok ||
				branch.stdout !== localBaseRef ||
				(await readRefOid(checkedOutWorktreePath, "HEAD")) !== localTip
			)
				return finish("skipped_dirty", "检查期间工作树分支或基线发生变化");
			const merged = await runGit(
				checkedOutWorktreePath,
				[
					"-c",
					"core.hooksPath=/dev/null",
					"-c",
					"submodule.recurse=false",
					"merge",
					"--ff-only",
					"--no-autostash",
					"--no-overwrite-ignore",
					"--no-stat",
					result.remoteTip,
				],
				{ timeoutMs: LOCAL_GIT_TIMEOUT_MS },
			);
			if (!merged.ok) return finish("fast_forward_failed", merged.stderr || merged.error);
		} else {
			const updated = await runGit(input.repoPath, [
				"update-ref",
				"-m",
				`kanban cross-device refresh: fast-forward to ${publicRemote}/${baseRef}`,
				localBaseRef,
				result.remoteTip,
				localTip,
			]);
			if (!updated.ok) return finish("fast_forward_failed", updated.stderr || updated.error);
		}
		result.localTipAfter = await readRefOid(input.repoPath, localBaseRef);
		result.changedDependencyManifestPaths = await listChangedDependencyManifests(
			input.repoPath,
			localTip,
			result.remoteTip,
		);
		return finish("fast_forwarded");
	} finally {
		await attempt.lock.release();
	}
}

export interface LocalBaseInspection {
	repoPath: string;
	baseRef: string | null;
	publicRemote: string;
	localTip: string | null;
	/** 上次 fetch 得到的 remote-tracking 值（只读，不联网）。 */
	remoteTrackingTip: string | null;
	relation: CommitRelation | null;
	checkedOutWorktreePath: string | null;
}

/** 只读查看本机 base 与上次 fetch 到的主线远端的关系，不联网、不写入。 */
export async function inspectLocalBaseAgainstPublicRemote(input: {
	repoPath: string;
	baseRef?: string;
}): Promise<LocalBaseInspection> {
	const config = await readCrossDeviceSyncConfig(input.repoPath);
	const publicRef = await publicMainRef(input.repoPath, input.baseRef);
	let baseRef = publicRef ? "main" : (input.baseRef ?? null);
	if (!baseRef) {
		const current = await runGit(input.repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
		baseRef = current.ok && current.stdout ? current.stdout : null;
	}
	const localTip = baseRef ? await readRefOid(input.repoPath, `refs/heads/${baseRef}`) : null;
	const remoteTrackingTip = baseRef
		? await readRefOid(input.repoPath, publicRef ?? `refs/remotes/${config.publicRemote}/${baseRef}`)
		: null;
	return {
		repoPath: input.repoPath,
		baseRef,
		publicRemote: publicRef ? "origin" : config.publicRemote,
		localTip,
		remoteTrackingTip,
		relation:
			localTip && remoteTrackingTip
				? await classifyCommitRelation(input.repoPath, localTip, remoteTrackingTip)
				: null,
		checkedOutWorktreePath: baseRef ? await findWorktreeWithBranchCheckedOut(input.repoPath, baseRef) : null,
	};
}
