// 把本机 base 分支 ff-only 追到主线远端（main 的权威）。runtime 定时拉取、建卡前拉取与 CLI 共用这一个入口。
//
// 只做三种安全推进之一，其余一律跳过并说明原因：
// - 远端与本地相同 / 本地已包含远端（本地领先）：不动；
// - 本地是远端祖先：检出该分支的工作树干净且无进行中的 git 操作时 `merge --ff-only`，未被任何工作树检出时
//   `update-ref <new> <old>`（CAS）；
// - 分叉：不自动 merge/rebase，交给 base-branch-sync 吸收流程。
// 写入只在与 skill 共用的 base ref 锁内进行；fetch 在锁外（只更新 remote-tracking ref）。

import { lstat, readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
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

/** 返回检出 `refs/heads/<baseRef>` 的工作树路径；没有任何工作树检出它时为 null。 */
export async function findWorktreeWithBranchCheckedOut(repoPath: string, baseRef: string): Promise<string | null> {
	const listed = await runGit(repoPath, ["worktree", "list", "--porcelain"]);
	if (!listed.ok) return null;
	let currentWorktreePath: string | null = null;
	for (const line of listed.stdout.split("\n")) {
		if (line.startsWith("worktree ")) {
			currentWorktreePath = line.slice("worktree ".length);
		} else if (line === `branch refs/heads/${baseRef}` && currentWorktreePath) {
			return currentWorktreePath;
		}
	}
	return null;
}

async function detectInProgressGitOperation(worktreePath: string): Promise<string | null> {
	for (const [marker, operation] of IN_PROGRESS_GIT_OPERATION_MARKERS) {
		const markerPath = await runGit(worktreePath, ["rev-parse", "--git-path", marker]);
		if (!markerPath.ok || !markerPath.stdout) continue;
		const absoluteMarkerPath = isAbsolute(markerPath.stdout)
			? markerPath.stdout
			: resolve(worktreePath, markerPath.stdout);
		if (
			await stat(absoluteMarkerPath).then(
				() => true,
				() => false,
			)
		) {
			return operation;
		}
	}
	return null;
}

/** 返回正在 rebase `refs/heads/<baseRef>` 的工作树（rebase 期间该分支不显示为已检出）；没有时为 null。 */
async function findWorktreeRebasingBranch(repoPath: string, baseRef: string): Promise<string | null> {
	const listed = await runGit(repoPath, ["worktree", "list", "--porcelain"]);
	if (!listed.ok) return null;
	const worktreePaths = listed.stdout
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => line.slice("worktree ".length));
	for (const worktreePath of worktreePaths) {
		for (const marker of ["rebase-merge/head-name", "rebase-apply/head-name"]) {
			const markerPath = await runGit(worktreePath, ["rev-parse", "--git-path", marker]);
			if (!markerPath.ok || !markerPath.stdout) continue;
			const absoluteMarkerPath = isAbsolute(markerPath.stdout)
				? markerPath.stdout
				: resolve(worktreePath, markerPath.stdout);
			const headName = await readFile(absoluteMarkerPath, "utf8").then(
				(content) => content.trim(),
				() => null,
			);
			if (headName === `refs/heads/${baseRef}`) return worktreePath;
		}
	}
	return null;
}

/**
 * 快进区间新增的路径中，会碰到工作树里已有条目的那些（条目本身已存在，或某级父路径已存在但不是目录）。
 * 列不出新增路径时返回 null，调用方按「可能覆盖」跳过。
 */
async function listIncomingAddedPathsPresentInWorktree(
	worktreePath: string,
	fromOid: string,
	toOid: string,
): Promise<string[] | null> {
	const added = await runGit(worktreePath, ["diff", "--name-only", "--no-renames", "--diff-filter=A", fromOid, toOid]);
	if (!added.ok) return null;
	const colliding: string[] = [];
	for (const path of added.stdout.split("\n").filter(Boolean)) {
		const segments = path.split("/");
		for (let depth = 1; depth <= segments.length; depth += 1) {
			const entry = await lstat(join(worktreePath, ...segments.slice(0, depth))).catch(() => null);
			if (!entry) break;
			const isLeaf = depth === segments.length;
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

		const rebasingWorktreePath = await findWorktreeRebasingBranch(input.repoPath, baseRef);
		if (rebasingWorktreePath) {
			return finish("skipped_git_operation_in_progress", `${rebasingWorktreePath} 正在 rebase ${baseRef}`);
		}
		const checkedOutWorktreePath = await findWorktreeWithBranchCheckedOut(input.repoPath, baseRef);
		if (checkedOutWorktreePath) {
			const backupRouteOccupancy = await describeIndependentBackupRouteOccupancy(checkedOutWorktreePath);
			if (backupRouteOccupancy) return finish("skipped_backup_route", backupRouteOccupancy);
			const operation = await detectInProgressGitOperation(checkedOutWorktreePath);
			if (operation)
				return finish("skipped_git_operation_in_progress", `${checkedOutWorktreePath} 有进行中的 ${operation}`);
			const status = await runGit(checkedOutWorktreePath, ["status", "--porcelain=v1", "--untracked-files=no"], {
				timeoutMs: LOCAL_GIT_TIMEOUT_MS,
			});
			if (!status.ok || status.stdout) {
				return finish("skipped_dirty", `${checkedOutWorktreePath} 有未提交的已跟踪改动`);
			}
			// git 会静默覆盖被忽略的文件（例如本机专属的 .env）：快进区间新增的路径在工作树里已存在时一律跳过。
			const collidingPaths = await listIncomingAddedPathsPresentInWorktree(
				checkedOutWorktreePath,
				localTip,
				result.remoteTip,
			);
			if (collidingPaths === null) {
				return finish("skipped_untracked_would_be_overwritten", "无法列出快进区间新增的路径，按可能覆盖跳过");
			}
			if (collidingPaths.length > 0) {
				return finish(
					"skipped_untracked_would_be_overwritten",
					`快进会覆盖 ${checkedOutWorktreePath} 中未跟踪或被忽略的文件：${collidingPaths.slice(0, 5).join(", ")}`,
				);
			}
			const merged = await runGit(
				checkedOutWorktreePath,
				["-c", "core.hooksPath=/dev/null", "merge", "--ff-only", "--no-stat", result.remoteTip],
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
