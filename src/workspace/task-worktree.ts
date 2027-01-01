import { access, lstat, mkdir, readdir, readFile, rm, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type {
	RuntimeBoardCard,
	RuntimeTaskWorkspaceInfoResponse,
	RuntimeTaskWorktreeMode,
	RuntimeWorktreeDeleteResponse,
	RuntimeWorktreeEnsureResponse,
} from "../core/api-contract";
import { assertNotHomeAgentSession } from "../core/home-agent-session";
import { refreshBaseBeforeTaskWorktreeCreation } from "../cross-device-sync/pre-creation-refresh";
import { publicMainRef } from "../cross-device-sync/public-first";
import { assertNoPendingPublication } from "../cross-device-sync/task-sync";
import {
	measureTaskSessionStartupPhase,
	startTaskSessionPhaseTimer,
} from "../diagnostics/task-session-start-diagnostics-logger";
import { type LockRequest, lockedFileSystem } from "../fs/locked-file-system";
import {
	readSourceGitWorkingStateSnapshot,
	restoreSourceGitObjectSnapshot,
	restoreSourceGitWorkingState,
} from "../independent-task-creation/git-working-state-snapshot";
import {
	assertIndependentTaskSourceLandedBeforeInitialStart,
	readValidatedIndependentTaskCreationRecord,
} from "../independent-task-creation/source-task-landing-gate";
import { resolvePeerTaskClaimWorktreeSource } from "../peer-kanban-instance-access/peer-task-claim/peer-task-claim-worktree-source";
import {
	getRuntimeHomePath,
	getTaskWorktreesHomePath,
	loadWorkspaceBoardById,
	loadWorkspaceContext,
} from "../state/workspace-state";
import { withTaskClosureLifecycleLocks } from "../task-closure/task-closure-operation-store";
import { resolveEffectiveTaskBaseRef } from "./effective-task-base-ref-resolution";
import { getGitCommandErrorMessage, getGitStdout, readGitHeadInfo, runGit } from "./git-utils";
import { materializeGitWorkingStateIntoDetachedWorktree } from "./git-working-state-transfer";
import {
	readTaskCommitIntegrationProvenanceFallbackAnchorCommits,
	recordTaskWorktreeCreationCommitProvenance,
} from "./task-commit-integration-provenance";
import { getWorkspaceFolderLabelForWorktreePath, normalizeTaskIdForWorktreePath } from "./task-worktree-path";
import { listTurbopackNodeModulesSymlinkSkipPaths } from "./task-worktree-turbopack";

const KANBAN_MANAGED_EXCLUDE_BLOCK_START = "# kanban-managed-symlinked-ignored-paths:start";
const KANBAN_MANAGED_EXCLUDE_BLOCK_END = "# kanban-managed-symlinked-ignored-paths:end";
const KANBAN_TRASHED_TASK_PATCHES_DIR_NAME = "trashed-task-patches";
const KANBAN_TASK_WORKTREE_SETUP_LOCKFILE_NAME = "kanban-task-worktree-setup.lock";
const TASK_PATCH_FILE_SUFFIX = ".patch";
const PROJECT_LOCAL_AGENT_SKILLS_PATHS = [".codex/skills", ".claude/skills"];
const KANBAN_BUILD_OUTPUTS = ["dist", "web-ui/dist"];

const SYMLINK_PATH_SEGMENT_BLACKLIST = new Set([
	".git",
	".DS_Store",
	"Thumbs.db",
	"Desktop.ini",
	"Icon\r",
	".Spotlight-V100",
	".Trashes",
]);

type CreateSymlink = (target: string, path: string, type: "dir" | "file") => Promise<void>;

export async function mirrorIgnoredPath(options: {
	sourcePath: string;
	targetPath: string;
	isDirectory: boolean;
	createSymlink?: CreateSymlink;
}): Promise<"mirrored" | "skipped"> {
	const createSymlink = options.createSymlink ?? symlink;
	try {
		await createSymlink(options.sourcePath, options.targetPath, options.isDirectory ? "dir" : "file");
		return "mirrored";
	} catch {
		return "skipped";
	}
}

function toPlatformRelativePath(path: string): string {
	return path
		.trim()
		.replaceAll("\\", "/")
		.replace(/\/+$/g, "")
		.split("/")
		.filter((segment) => segment.length > 0)
		.join("/");
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

function isMissingInitialCommitError(message: string): boolean {
	const normalizedMessage = message.trim().toLowerCase();
	if (!normalizedMessage) {
		return false;
	}

	return (
		normalizedMessage.includes("needed a single revision") ||
		normalizedMessage.includes("ambiguous argument") ||
		normalizedMessage.includes("unknown revision or path not in the working tree") ||
		normalizedMessage.includes("bad revision")
	);
}

function getWorktreeBaseRefResolutionErrorMessage(baseRef: string, errorMessage: string): string {
	if (!isMissingInitialCommitError(errorMessage)) {
		return errorMessage;
	}

	return `This repository does not have an initial commit yet, so Kanban cannot create a task worktree from base ref "${baseRef}". Create an initial commit, then try moving the task to in progress again.`;
}

async function tryRunGit(cwd: string, args: string[]): Promise<string | null> {
	const result = await runGit(cwd, args);
	return result.ok ? result.stdout : null;
}

async function getGitCommonDir(repoPath: string): Promise<string> {
	const gitCommonDir = await getGitStdout(["rev-parse", "--git-common-dir"], repoPath);
	return isAbsolute(gitCommonDir) ? gitCommonDir : join(repoPath, gitCommonDir);
}

async function getTaskWorktreeSetupLock(repoPath: string): Promise<LockRequest> {
	return {
		path: await getGitCommonDir(repoPath),
		type: "directory",
		lockfileName: KANBAN_TASK_WORKTREE_SETUP_LOCKFILE_NAME,
	};
}

export async function removeTaskWorktreeSetupLock(repoPath: string): Promise<boolean> {
	const lockPath = join(repoPath, ".git", KANBAN_TASK_WORKTREE_SETUP_LOCKFILE_NAME);
	const existed = await pathExists(lockPath);
	await rm(lockPath, { force: true, recursive: true });
	return existed;
}

export const TASK_WORKTREE_NOT_FOUND_ERROR_MESSAGE_PREFIX = "Task worktree not found for task ";
export const TASK_WORKTREE_SETUP_IN_PROGRESS_ERROR_MESSAGE_PREFIX = "Task worktree is still being set up for task ";

// 进程内 setup-in-progress registry：`git worktree add` 先建目录、写 HEAD，之后才铺工作树文件，
// 所以裸 pathExists / rev-parse HEAD 都会把「半 checkout」的 worktree 误判为已就绪——metadata monitor
// 的 `git diff HEAD` 探针会在这个窗口算出瞬时巨大 +/-（新建任务时顶栏闪现 +几万 -几万 的根因）。
// setup 期间在此登记 worktreePath（计数以容忍并发 ensure 叠加），读侧（getTaskWorkspacePathInfo /
// resolveTaskCwd(ensure:false)）与 ensure 快速路径据此把 setup 中的 worktree 视为未就绪。
// Known limitation：registry 仅进程内有效。server 在 worktree add 的亚秒~数秒窗口内被 SIGKILL 时，
// 遗留半成品仍会被后续 ensure 的 rev-parse 探测当作已存在——这是本 registry 引入前就存在的既有行为，
// 概率极低；若将来真实观测到，再考虑持久化「setup 进行中哨兵」+ ensure 检测哨兵强拆重建的修复路径。
const inProgressTaskWorktreeSetupCountByWorktreePath = new Map<string, number>();

function isTaskWorktreeSetupInProgress(worktreePath: string): boolean {
	return inProgressTaskWorktreeSetupCountByWorktreePath.has(worktreePath);
}

function markTaskWorktreeSetupInProgress(worktreePath: string): void {
	const currentCount = inProgressTaskWorktreeSetupCountByWorktreePath.get(worktreePath) ?? 0;
	inProgressTaskWorktreeSetupCountByWorktreePath.set(worktreePath, currentCount + 1);
}

function clearTaskWorktreeSetupInProgress(worktreePath: string): void {
	const currentCount = inProgressTaskWorktreeSetupCountByWorktreePath.get(worktreePath) ?? 0;
	if (currentCount <= 1) {
		inProgressTaskWorktreeSetupCountByWorktreePath.delete(worktreePath);
		return;
	}
	inProgressTaskWorktreeSetupCountByWorktreePath.set(worktreePath, currentCount - 1);
}

function getWorktreesRootPath(taskId: string): string {
	const normalizedTaskId = normalizeTaskIdForWorktreePath(taskId);
	return join(getTaskWorktreesHomePath(), normalizedTaskId);
}

function getWorktreesBaseRootPath(): string {
	return getTaskWorktreesHomePath();
}

function getTrashedTaskPatchesRootPath(): string {
	return join(getRuntimeHomePath(), KANBAN_TRASHED_TASK_PATCHES_DIR_NAME);
}

export function getTaskWorktreePath(repoPath: string, taskId: string): string {
	const workspaceLabel = getWorkspaceFolderLabelForWorktreePath(repoPath);
	return join(getWorktreesRootPath(taskId), workspaceLabel);
}

function getTaskPatchFilePrefix(taskId: string): string {
	return `${normalizeTaskIdForWorktreePath(taskId)}.`;
}

function parseTaskPatchCommit(taskId: string, filename: string): string | null {
	const prefix = getTaskPatchFilePrefix(taskId);
	if (!filename.startsWith(prefix) || !filename.endsWith(TASK_PATCH_FILE_SUFFIX)) {
		return null;
	}
	const commit = filename.slice(prefix.length, -TASK_PATCH_FILE_SUFFIX.length).trim();
	return commit.length > 0 ? commit : null;
}

async function listTaskPatchFiles(taskId: string): Promise<string[]> {
	const patchesRootPath = getTrashedTaskPatchesRootPath();
	try {
		const entries = await readdir(patchesRootPath);
		return entries.filter((entry) => parseTaskPatchCommit(taskId, entry) !== null);
	} catch {
		return [];
	}
}

async function deleteTaskPatchFiles(taskId: string): Promise<void> {
	const patchesRootPath = getTrashedTaskPatchesRootPath();
	const filenames = await listTaskPatchFiles(taskId);
	await Promise.all(filenames.map((filename) => rm(join(patchesRootPath, filename), { force: true })));
}

async function findTaskPatch(taskId: string): Promise<{ path: string; commit: string } | null> {
	const patchesRootPath = getTrashedTaskPatchesRootPath();
	const filenames = await listTaskPatchFiles(taskId);
	const filename = filenames.sort().at(-1);
	if (!filename) {
		return null;
	}
	const commit = parseTaskPatchCommit(taskId, filename);
	if (!commit) {
		return null;
	}
	return {
		path: join(patchesRootPath, filename),
		commit,
	};
}

function ensureTrailingNewline(value: string): string {
	return value.endsWith("\n") ? value : `${value}\n`;
}

async function listUntrackedPaths(worktreePath: string): Promise<string[]> {
	// Original used runGitRaw (throws on failure).
	const output = await getGitStdout(["ls-files", "--others", "--exclude-standard", "-z"], worktreePath, {
		trimStdout: false,
	});
	return output
		.split("\0")
		.map((path) => path.trim())
		.filter((path) => path.length > 0);
}

async function captureTaskPatch(options: { repoPath: string; taskId: string; worktreePath: string }): Promise<void> {
	const headCommit = await getGitStdout(["rev-parse", "--verify", "HEAD"], options.worktreePath);

	const trackedResult = await runGit(options.worktreePath, ["diff", "--binary", "HEAD", "--"], { trimStdout: false });
	if (!trackedResult.ok && trackedResult.exitCode !== 1) {
		throw new Error(trackedResult.error ?? "Failed to capture tracked diff.");
	}
	const trackedPatch = trackedResult.stdout;
	const patchChunks = trackedPatch.trim().length > 0 ? [ensureTrailingNewline(trackedPatch)] : [];

	for (const relativePath of await listUntrackedPaths(options.worktreePath)) {
		const untrackedResult = await runGit(
			options.worktreePath,
			["diff", "--binary", "--no-index", "--", "/dev/null", relativePath],
			{ trimStdout: false },
		);
		if (!untrackedResult.ok && untrackedResult.exitCode !== 1) {
			throw new Error(untrackedResult.error ?? "Failed to capture untracked diff.");
		}
		const untrackedPatch = untrackedResult.stdout;
		if (untrackedPatch.trim().length > 0) {
			patchChunks.push(ensureTrailingNewline(untrackedPatch));
		}
	}

	await deleteTaskPatchFiles(options.taskId);
	if (patchChunks.length === 0) {
		return;
	}

	const patchesRootPath = getTrashedTaskPatchesRootPath();
	await mkdir(patchesRootPath, { recursive: true });
	const patchPath = join(
		patchesRootPath,
		`${normalizeTaskIdForWorktreePath(options.taskId)}.${headCommit}${TASK_PATCH_FILE_SUFFIX}`,
	);
	await lockedFileSystem.writeTextFileAtomic(patchPath, patchChunks.join(""));
}

async function applyTaskPatch(patchPath: string, worktreePath: string): Promise<void> {
	await getGitStdout(["apply", "--binary", "--whitespace=nowarn", patchPath], worktreePath);
}

function shouldSkipSymlink(relativePath: string): boolean {
	const segments = relativePath.split("/").filter((segment) => segment.length > 0);
	if (segments.length === 0) {
		return true;
	}
	return segments.some((segment) => SYMLINK_PATH_SEGMENT_BLACKLIST.has(segment));
}

function isPathWithinRoot(path: string, root: string): boolean {
	return path === root || path.startsWith(`${root}/`);
}

function getUniquePaths(relativePaths: string[]): string[] {
	const uniquePaths = Array.from(new Set(relativePaths.map((path) => toPlatformRelativePath(path)).filter(Boolean)));
	uniquePaths.sort((left, right) => {
		const leftDepth = left.split("/").length;
		const rightDepth = right.split("/").length;
		if (leftDepth !== rightDepth) {
			return leftDepth - rightDepth;
		}
		return left.localeCompare(right);
	});

	const roots: string[] = [];
	for (const path of uniquePaths) {
		if (roots.some((root) => isPathWithinRoot(path, root))) {
			continue;
		}
		roots.push(path);
	}

	return roots;
}

async function listIgnoredPaths(repoPath: string): Promise<string[]> {
	const output = await getGitStdout(
		["ls-files", "--others", "--ignored", "--exclude-per-directory=.gitignore", "--directory"],
		repoPath,
	);
	return output
		.split("\n")
		.map((line) => toPlatformRelativePath(line))
		.filter((line) => line.length > 0);
}

async function worktreeHasConfiguredSubmodules(worktreePath: string): Promise<boolean> {
	const gitmodulesPath = join(worktreePath, ".gitmodules");
	if (!(await pathExists(gitmodulesPath))) {
		return false;
	}

	const result = await runGit(worktreePath, [
		"config",
		"--file",
		gitmodulesPath,
		"--get-regexp",
		"^submodule\\..*\\.path$",
	]);
	return result.ok && result.stdout.length > 0;
}

function escapeGitIgnoreLiteral(path: string): string {
	const normalized = toPlatformRelativePath(path);
	return normalized
		.replace(/\\/g, "\\\\")
		.replace(/^([#!])/u, "\\$1")
		.replace(/([*?[])/g, "\\$1");
}

function stripManagedExcludeBlock(content: string): string {
	const lines = content.split("\n");
	const nextLines: string[] = [];
	let insideManagedBlock = false;
	for (const line of lines) {
		if (line === KANBAN_MANAGED_EXCLUDE_BLOCK_START) {
			insideManagedBlock = true;
			continue;
		}
		if (line === KANBAN_MANAGED_EXCLUDE_BLOCK_END) {
			insideManagedBlock = false;
			continue;
		}
		if (!insideManagedBlock) {
			nextLines.push(line);
		}
	}
	return nextLines.join("\n").replace(/\n+$/g, "");
}

async function syncManagedPathExcludes(cwd: string, relativePaths: string[], comment: string): Promise<void> {
	const excludePathOutput = await getGitStdout(["rev-parse", "--git-path", "info/exclude"], cwd);
	if (!excludePathOutput) {
		return;
	}
	const excludePath = isAbsolute(excludePathOutput) ? excludePathOutput : join(cwd, excludePathOutput);

	const existingContent = await readFile(excludePath, "utf8").catch(() => "");
	const preservedContent = stripManagedExcludeBlock(existingContent);
	const managedPaths = getUniquePaths(relativePaths);
	const managedBlock =
		managedPaths.length === 0
			? ""
			: [
					KANBAN_MANAGED_EXCLUDE_BLOCK_START,
					comment,
					...managedPaths.map((relativePath) => `/${escapeGitIgnoreLiteral(relativePath)}`),
					KANBAN_MANAGED_EXCLUDE_BLOCK_END,
				].join("\n");

	const nextContent = [preservedContent, managedBlock].filter(Boolean).join("\n\n").replace(/\n+$/g, "");
	const normalizedNextContent = nextContent ? `${nextContent}\n` : "";
	if (normalizedNextContent === existingContent) {
		return;
	}

	await lockedFileSystem.writeTextFileAtomic(excludePath, normalizedNextContent);
}

async function syncManagedIgnoredPathExcludes(repoPath: string, relativePaths: string[]): Promise<void> {
	await syncManagedPathExcludes(
		repoPath,
		relativePaths,
		"# Keep symlinked ignored paths ignored inside Kanban task worktrees.",
	);
}

async function mirrorExistingPath(options: {
	repoPath: string;
	worktreePath: string;
	relativePath: string;
}): Promise<boolean> {
	const relativePath = toPlatformRelativePath(options.relativePath);
	if (!relativePath || shouldSkipSymlink(relativePath)) {
		return false;
	}

	const sourcePath = join(options.repoPath, relativePath);
	if (!(await pathExists(sourcePath))) {
		return false;
	}

	const targetPath = join(options.worktreePath, relativePath);
	if (await pathExists(targetPath)) {
		return false;
	}

	const sourceStat = await lstat(sourcePath);
	await mkdir(dirname(targetPath), { recursive: true });
	return (
		(await mirrorIgnoredPath({
			sourcePath,
			targetPath,
			isDirectory: sourceStat.isDirectory(),
		})) === "mirrored"
	);
}

// 与发布入口一样按包名和 CLI 目标识别源码仓，不能改变其他项目对同名忽略目录的复用。
async function isKanbanSourceCheckout(path: string): Promise<boolean> {
	try {
		const manifest = JSON.parse(await readFile(join(path, "package.json"), "utf8")) as {
			name?: string;
			bin?: { kanban?: string };
		} | null;
		return manifest?.name === "kanban" && manifest.bin?.kanban?.replace(/^\.\//, "") === "dist/cli.js";
	} catch {
		return false;
	}
}

async function syncIgnoredPathsIntoWorktree(repoPath: string, worktreePath: string): Promise<void> {
	const ignoredPaths = getUniquePaths(await listIgnoredPaths(repoPath)).filter(
		(relativePath) => !shouldSkipSymlink(relativePath),
	);
	const turbopackNodeModulesSkipPaths = new Set(await listTurbopackNodeModulesSymlinkSkipPaths(repoPath));
	const mirroredIgnoredPaths = ignoredPaths.filter((relativePath) => !turbopackNodeModulesSkipPaths.has(relativePath));

	// info/exclude 由各工作树共用。保留目录型忽略规则对应的记录，避免旧软链突然出现在 git status。
	await syncManagedIgnoredPathExcludes(repoPath, mirroredIgnoredPaths);
	const isolateOutputs = (await isKanbanSourceCheckout(repoPath)) || (await isKanbanSourceCheckout(worktreePath));
	for (const relativePath of mirroredIgnoredPaths) {
		// 新建和后续补链走同一路径。忽略项可能是产物的子项，也可能整棵覆盖 web-ui。
		if (
			isolateOutputs &&
			KANBAN_BUILD_OUTPUTS.some(
				(output) => isPathWithinRoot(relativePath, output) || isPathWithinRoot(output, relativePath),
			)
		) {
			continue;
		}
		await mirrorExistingPath({ repoPath, worktreePath, relativePath });
	}
}

async function syncProjectLocalAgentConfigIntoWorktree(repoPath: string, worktreePath: string): Promise<void> {
	for (const relativePath of PROJECT_LOCAL_AGENT_SKILLS_PATHS) {
		await mirrorExistingPath({ repoPath, worktreePath, relativePath });
	}
}

async function initializeSubmodulesIfNeeded(worktreePath: string): Promise<void> {
	if (!(await worktreeHasConfiguredSubmodules(worktreePath))) {
		return;
	}

	await getGitStdout(["submodule", "update", "--init", "--recursive"], worktreePath);
}

async function prepareNewTaskWorktree(repoPath: string, worktreePath: string): Promise<void> {
	try {
		await initializeSubmodulesIfNeeded(worktreePath);
		await syncIgnoredPathsIntoWorktree(repoPath, worktreePath);
		await syncProjectLocalAgentConfigIntoWorktree(repoPath, worktreePath);
	} catch (error) {
		await removeTaskWorktreeInternal(repoPath, worktreePath).catch(() => {});
		throw error;
	}
}

async function removeTaskWorktreeInternal(repoPath: string, worktreePath: string): Promise<boolean> {
	const existed = await pathExists(worktreePath);
	const removeResult = await runGit(repoPath, ["worktree", "remove", "--force", worktreePath]);
	if (!removeResult.ok) {
		// If remove failed (e.g. worktree in bad state), prune stale registrations
		// so git doesn't think the path is still registered after we rm it.
		await runGit(repoPath, ["worktree", "prune"]);
	}
	await rm(worktreePath, { recursive: true, force: true });
	return existed;
}

async function pruneEmptyParents(rootPath: string, fromPath: string): Promise<void> {
	let current = fromPath;
	while (current.startsWith(rootPath) && current !== rootPath) {
		try {
			const entries = await readdir(current);
			if (entries.length > 0) {
				return;
			}
			await rm(current, { recursive: true, force: true });
			current = dirname(current);
		} catch {
			return;
		}
	}
}

/**
 * 只读判断缺失工作树的 branch 模式任务在首次创建工作树时，是否会从非干净 baseRef 来源物化
 *（跨实例认领工作态、来源任务工作树快照、或已保存的任务补丁）。
 * 只要存在任一来源（或读取异常），调用方就不得假设未来工作树等价于干净 baseRef 提交树。
 */
export async function hasNonCleanBaseRefWorktreeMaterializationSource(input: {
	workspaceId: string;
	card: RuntimeBoardCard;
}): Promise<boolean> {
	try {
		if (
			input.card.independentTaskCreationProvenance?.worktreeSource === "copy_source_git_working_state_immediately"
		) {
			return true;
		}
		const peerTaskClaimWorktreeSource = await resolvePeerTaskClaimWorktreeSource({
			workspaceId: input.workspaceId,
			card: input.card,
		});
		if (peerTaskClaimWorktreeSource) {
			return true;
		}
		const normalizedTaskId = normalizeTaskIdForWorktreePath(input.card.id);
		try {
			const entries = await readdir(getTrashedTaskPatchesRootPath());
			return entries.some((entry) => parseTaskPatchCommit(normalizedTaskId, entry) !== null);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return false;
			}
			return true;
		}
	} catch {
		return true;
	}
}

export async function ensureTaskWorktreeIfDoesntExist(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
	worktreeMode?: RuntimeTaskWorktreeMode;
}): Promise<RuntimeWorktreeEnsureResponse & { warningKind?: "base_refresh" }> {
	try {
		assertNotHomeAgentSession(options.taskId);
		const context = await loadWorkspaceContext(options.cwd);
		const taskId = normalizeTaskIdForWorktreePath(options.taskId);
		return await withTaskClosureLifecycleLocks(context.workspaceId, [taskId], async () => {
			const board = await loadWorkspaceBoardById(context.workspaceId);
			if (board.columns.find((column) => column.id === "trash")?.cards.some((card) => card.id === taskId))
				throw new Error("已结案任务须先通过归档重开，不能直接创建工作树。");
			if (options.worktreeMode === "inplace") {
				const inplaceBaseRef = options.baseRef.trim();
				const inplaceCommit = await tryRunGit(context.repoPath, ["rev-parse", "HEAD"]);
				return {
					ok: true,
					path: context.repoPath,
					baseRef: inplaceBaseRef,
					baseCommit: inplaceCommit ?? "",
				};
			}
			const worktreePath = getTaskWorktreePath(context.repoPath, taskId);
			// Investigation note: ensure is called on every task start. The previous implementation
			// compared the worktree HEAD to the latest baseRef commit and recreated the worktree
			// when the base branch advanced, which could destroy valid task progress. Existing
			// worktrees are now treated as authoritative and only missing worktrees are created.
			// 就绪门控：并发 ensure 正在 setup 时，半 checkout 的 worktree 已能通过 rev-parse HEAD
			//（git worktree add 先写 HEAD 后铺文件），快速路径不可信任，跳过并进锁排队等 setup 完成
			//（锁内 lockedExistingCommit 复查会返回真实结果）。
			if (!isTaskWorktreeSetupInProgress(worktreePath)) {
				const existingResult = await runGit(worktreePath, ["rev-parse", "HEAD"]);
				// rev-parse 的 await 期间 setup 可能刚开始，返回前复查一次标记关闭 TOCTOU 窗口。
				if (existingResult.ok && existingResult.stdout && !isTaskWorktreeSetupInProgress(worktreePath)) {
					await syncIgnoredPathsIntoWorktree(context.repoPath, worktreePath);
					await syncProjectLocalAgentConfigIntoWorktree(context.repoPath, worktreePath);
					return {
						ok: true,
						path: worktreePath,
						baseRef: options.baseRef.trim(),
						baseCommit: existingResult.stdout,
					};
				}
			}

			// 在 setup 锁外刷新。锁内确认物化来源后再决定能否继续，避免刷新异常阻断已有工作树与独立恢复材料。
			// 只记录阶段和结果，失败也不输出 Git 参数、目录或正文。各阶段已包含在 ensure_task_worktree 中。
			const stage = (phase: string) => ({
				workspaceId: context.workspaceId,
				taskId,
				requestedAgentId: null,
				effectiveAgentId: null,
				phase,
			});
			const measure = <T>(phase: string, run: () => Promise<T>, failed?: (value: T) => boolean) =>
				measureTaskSessionStartupPhase(stage(phase), run, { omitErrorDetails: true, failed });
			const publicRef = await publicMainRef(context.repoPath, options.baseRef.trim());
			let refresh: Awaited<ReturnType<typeof refreshBaseBeforeTaskWorktreeCreation>> = null;
			let refreshError: unknown;
			if ((!isTaskWorktreeSetupInProgress(worktreePath) || publicRef) && options.baseRef.trim()) {
				try {
					refresh = await measure("resolve_worktree_base", () =>
						refreshBaseBeforeTaskWorktreeCreation({
							repoPath: context.repoPath,
							baseRef: options.baseRef.trim(),
						}),
					);
				} catch (error) {
					refreshError = error;
				}
			}

			markTaskWorktreeSetupInProgress(worktreePath);
			let failLockWait: (() => void) | undefined;
			try {
				const setupLock = await measure("resolve_worktree_setup_lock", () =>
					getTaskWorktreeSetupLock(context.repoPath),
				);
				const finishWait = startTaskSessionPhaseTimer(stage("wait_for_worktree_setup_lock"));
				failLockWait = () => finishWait(false);
				return await lockedFileSystem.withLock(setupLock, async () => {
					failLockWait = undefined;
					finishWait(true);
					const lockedExistingCommit = await tryRunGit(worktreePath, ["rev-parse", "HEAD"]);
					if (lockedExistingCommit) {
						await syncIgnoredPathsIntoWorktree(context.repoPath, worktreePath);
						await syncProjectLocalAgentConfigIntoWorktree(context.repoPath, worktreePath);
						return {
							ok: true,
							path: worktreePath,
							baseRef: options.baseRef.trim(),
							baseCommit: lockedExistingCommit,
						};
					}

					const requestedBaseRef = options.baseRef.trim();
					if (!requestedBaseRef) {
						return {
							ok: false,
							path: null,
							baseRef: requestedBaseRef,
							baseCommit: null,
							error: "Task base branch is required for worktree creation.",
						};
					}

					const owningCard = (await loadWorkspaceBoardById(context.workspaceId)).columns
						.flatMap((column) => column.cards)
						.find((card) => card.id === taskId);
					// 跨实例认领而来、还在等来源确认的卡：从认领材料物化，不从 baseRef 新建，也不套用暂存补丁。
					// 它的起点是材料里的来源 HEAD，所以本机不需要认得来源的 baseRef（来源常从本机没有的本地分支起步）。
					const peerTaskClaimWorktreeSource = owningCard
						? await resolvePeerTaskClaimWorktreeSource({ workspaceId: context.workspaceId, card: owningCard })
						: null;
					const storedPatch = peerTaskClaimWorktreeSource ? null : await findTaskPatch(taskId);
					if (owningCard) await readValidatedIndependentTaskCreationRecord(context.workspaceId, owningCard);
					const inheritedSnapshotDirectory =
						owningCard?.independentTaskCreationProvenance?.worktreeSource ===
						"copy_source_git_working_state_immediately"
							? join(
									owningCard.independentTaskCreationProvenance.contextArtifactDirectory,
									"source-git-working-state",
								)
							: null;
					const inheritedSnapshot = inheritedSnapshotDirectory
						? await readSourceGitWorkingStateSnapshot(inheritedSnapshotDirectory)
						: null;
					const restoring = Boolean(peerTaskClaimWorktreeSource || storedPatch || inheritedSnapshot);
					if (!restoring && refreshError) throw refreshError;
					const baseRefResult = await runGit(context.repoPath, [
						"rev-parse",
						"--verify",
						"--end-of-options",
						`${publicRef ? (refresh?.remoteTip ?? publicRef) : requestedBaseRef}^{commit}`,
					]);
					// 物理恢复仍用来源 HEAD 或补丁原提交。即使本机 main 可读，也不能把它记成远端归属边界。
					const priorAnchor =
						!baseRefResult.ok && publicRef && storedPatch
							? (
									await readTaskCommitIntegrationProvenanceFallbackAnchorCommits(
										context.workspaceId,
										taskId,
										requestedBaseRef,
									)
								)[0]
							: undefined;
					const requestedBaseCommit = baseRefResult.ok
						? baseRefResult.stdout
						: (peerTaskClaimWorktreeSource?.headCommit ??
							(publicRef ? (inheritedSnapshot?.headCommit ?? priorAnchor) : undefined));
					if (!requestedBaseCommit) {
						return {
							ok: false,
							path: null,
							baseRef: requestedBaseRef,
							baseCommit: null,
							error: publicRef
								? "无法取得 origin/main，也没有已核验的缓存。请联网重试。"
								: getWorktreeBaseRefResolutionErrorMessage(
										requestedBaseRef,
										baseRefResult.stderr || baseRefResult.output,
									),
						};
					}
					if (owningCard) {
						await assertIndependentTaskSourceLandedBeforeInitialStart({
							workspaceId: context.workspaceId,
							repoPath: context.repoPath,
							card: owningCard,
							creationBaseCommit: publicRef && baseRefResult.ok ? requestedBaseCommit : undefined,
						});
					}
					if (
						inheritedSnapshotDirectory &&
						inheritedSnapshot &&
						!(await runGit(context.repoPath, ["cat-file", "-e", inheritedSnapshot.headCommit])).ok
					)
						await restoreSourceGitObjectSnapshot(context.repoPath, inheritedSnapshotDirectory);

					let baseCommit =
						peerTaskClaimWorktreeSource?.headCommit ??
						storedPatch?.commit ??
						inheritedSnapshot?.headCommit ??
						requestedBaseCommit;
					let warning: string | undefined;
					if (publicRef && !restoring && !refresh?.remoteTip)
						warning = `无法刷新 origin/main，使用已核验的缓存 ${requestedBaseCommit}，时效未知。`;
					else if (
						publicRef &&
						!restoring &&
						refresh &&
						!["already_equal", "fast_forwarded"].includes(refresh.status)
					)
						warning = `采用 origin/main ${requestedBaseCommit}。本机 main 未更新（${refresh.status}）。`;

					if (await pathExists(worktreePath)) {
						throw new Error("现有任务目录无法核验 Git 状态，已保留全部内容；修复 Git 元数据后可重试。");
					}

					// Clean up stale worktree registrations that can linger when git
					// worktree remove fails or the process is interrupted. Without this,
					// git worktree add refuses with "missing but already registered".
					await measure(
						"prune_task_worktrees",
						() => runGit(context.repoPath, ["worktree", "prune"]),
						(result) => !result.ok,
					);

					await mkdir(dirname(worktreePath), { recursive: true });
					const addResult = await measure(
						"add_task_worktree",
						() => runGit(context.repoPath, ["worktree", "add", "--detach", worktreePath, baseCommit]),
						(result) => !result.ok,
					);
					if (!addResult.ok) {
						if (!storedPatch || !baseRefResult.ok) {
							return {
								ok: false,
								path: null,
								baseRef: requestedBaseRef,
								baseCommit: null,
								error: addResult.stderr || addResult.output,
							};
						}

						baseCommit = requestedBaseCommit;
						warning =
							"Could not restore the saved task patch onto its original commit. Started from the task base ref instead.";
						await measure("retry_add_task_worktree", () =>
							getGitStdout(["worktree", "add", "--detach", worktreePath, baseCommit], context.repoPath),
						);
					}
					if (peerTaskClaimWorktreeSource) {
						try {
							await materializeGitWorkingStateIntoDetachedWorktree({
								worktreePath,
								indexCommit: peerTaskClaimWorktreeSource.indexCommit,
								worktreeCommit: peerTaskClaimWorktreeSource.worktreeCommit,
							});
						} catch (error) {
							await removeTaskWorktreeInternal(context.repoPath, worktreePath);
							throw error;
						}
					}
					await measure("prepare_task_worktree", () => prepareNewTaskWorktree(context.repoPath, worktreePath));
					if (inheritedSnapshotDirectory && !storedPatch) {
						try {
							await restoreSourceGitWorkingState(worktreePath, inheritedSnapshotDirectory);
						} catch (error) {
							await removeTaskWorktreeInternal(context.repoPath, worktreePath);
							throw error;
						}
					}

					if (storedPatch && baseCommit === storedPatch.commit) {
						try {
							await applyTaskPatch(storedPatch.path, worktreePath);
							await rm(storedPatch.path, { force: true });
						} catch (error) {
							warning = `Saved task changes could not be reapplied automatically. ${getGitCommandErrorMessage(error)}`;
						}
					}

					const resolvedEffectiveBaseForProvenance = await resolveEffectiveTaskBaseRef(
						context.repoPath,
						requestedBaseRef,
					);
					await recordTaskWorktreeCreationCommitProvenance({
						workspaceId: context.workspaceId,
						taskId,
						taskCreatedAt: board.columns.flatMap((column) => column.cards).find((card) => card.id === taskId)
							?.createdAt, // 缓存未到达时只能记下恢复来源，后续通过换基准路径重新建立远端证据。
						baseRef:
							publicRef && !baseRefResult.ok
								? requestedBaseRef
								: resolvedEffectiveBaseForProvenance.effectiveBaseRef,
						declaredBaseRef: requestedBaseRef,
						// restored patch 可能以旧 task HEAD 为物理 checkout 起点；所有权边界仍必须是
						// task 所声明的 baseRef tip，否则会把旧 task commits 静默当成 base 历史。
						initialBaseCommit: inheritedSnapshot?.headCommit ?? requestedBaseCommit,
						// 来源 HEAD 只界定继承历史；base 历史探测仍从创建时的有效 base tip 开始。
						...(inheritedSnapshot ? { baseRefCommitHistoryProbeFloorCommit: requestedBaseCommit } : {}),
					});

					return {
						ok: true,
						path: worktreePath,
						baseRef: requestedBaseRef,
						baseCommit,
						warning,
						...(warning && !restoring ? { warningKind: "base_refresh" as const } : {}),
					};
				});
			} finally {
				failLockWait?.();
				clearTaskWorktreeSetupInProgress(worktreePath);
			}
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			path: null,
			baseRef: options.baseRef.trim(),
			baseCommit: null,
			error: message,
		};
	}
}

export async function deleteTaskWorktree(options: {
	repoPath: string;
	taskId: string;
	worktreeMode?: RuntimeTaskWorktreeMode;
	assertCleanupStillAuthorizedBeforeRemoval?: () => Promise<void>;
	// 丢弃一份从未执行过的物化（例如跨实例认领被中止）时不留补丁：那份内容在来源上原样保留着。
	skipTaskPatchCaptureBeforeRemoval?: boolean;
}): Promise<RuntimeWorktreeDeleteResponse> {
	try {
		assertNotHomeAgentSession(options.taskId);
		// Inplace tasks share an existing worktree owned by another session; never delete it.
		if (options.worktreeMode === "inplace") {
			return {
				ok: true,
				removed: false,
			};
		}
		const taskId = normalizeTaskIdForWorktreePath(options.taskId);
		const rootPath = getWorktreesBaseRootPath();
		const worktreePath = getTaskWorktreePath(options.repoPath, taskId);
		if (!(await pathExists(worktreePath))) {
			await deleteTaskPatchFiles(taskId);
			await pruneEmptyParents(rootPath, dirname(worktreePath));
			return {
				ok: true,
				removed: false,
			};
		}

		const publicRef = await publicMainRef(options.repoPath);
		if (publicRef) await assertNoPendingPublication(worktreePath, publicRef);
		try {
			if (!options.skipTaskPatchCaptureBeforeRemoval)
				await captureTaskPatch({
					repoPath: options.repoPath,
					taskId,
					worktreePath,
				});
		} catch {
			// Patch capture is best-effort. A corrupted or partially-created
			// worktree (e.g. plain directory, no git init) should still be removed.
		}
		await options.assertCleanupStillAuthorizedBeforeRemoval?.();
		const removed = await removeTaskWorktreeInternal(options.repoPath, worktreePath);
		await pruneEmptyParents(rootPath, dirname(worktreePath));

		return {
			ok: true,
			removed,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			removed: false,
			error: message,
		};
	}
}

export async function resolveTaskCwd(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
	ensure?: boolean;
	worktreeMode?: RuntimeTaskWorktreeMode;
}): Promise<string> {
	if (options.ensure) assertNotHomeAgentSession(options.taskId);
	const context = await loadWorkspaceContext(options.cwd);

	if (options.worktreeMode === "inplace") {
		return context.repoPath;
	}

	const normalizedBaseRef = options.baseRef.trim();
	if (!normalizedBaseRef) {
		throw new Error("Task base branch is required for task workspace resolution.");
	}

	if (options.ensure) {
		const ensured = await ensureTaskWorktreeIfDoesntExist({
			cwd: options.cwd,
			taskId: options.taskId,
			baseRef: normalizedBaseRef,
			worktreeMode: options.worktreeMode,
		});
		if (!ensured.ok) {
			throw new Error(ensured.error ?? "Worktree setup failed.");
		}
		return ensured.path;
	}

	const worktreePath = getTaskWorktreePath(context.repoPath, options.taskId);
	// setup 中的半 checkout worktree 目录已存在但不可读（diff 会算出垃圾结果），视为尚未就绪。
	if (isTaskWorktreeSetupInProgress(worktreePath)) {
		throw new Error(`${TASK_WORKTREE_SETUP_IN_PROGRESS_ERROR_MESSAGE_PREFIX}"${options.taskId}".`);
	}
	if (await pathExists(worktreePath)) {
		// pathExists 的 await 期间并发 ensure 可能刚登记 setup（markTaskWorktreeSetupInProgress 后
		// `git worktree add` 建出半 checkout 目录，先建目录使 pathExists 转真），返回前复查一次标记，
		// 关闭 check-then-act 的 TOCTOU 窗口——与 ensure 快速路径（rev-parse 后复查）以及
		// getTaskWorkspacePathInfo（&& 短路已在 pathExists 后检查）对称，避免把半 checkout 路径交给读侧。
		if (isTaskWorktreeSetupInProgress(worktreePath)) {
			throw new Error(`${TASK_WORKTREE_SETUP_IN_PROGRESS_ERROR_MESSAGE_PREFIX}"${options.taskId}".`);
		}
		return worktreePath;
	}
	throw new Error(`${TASK_WORKTREE_NOT_FOUND_ERROR_MESSAGE_PREFIX}"${options.taskId}".`);
}

export async function getTaskWorkspacePathInfo(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
	worktreeMode?: RuntimeTaskWorktreeMode;
}): Promise<Pick<RuntimeTaskWorkspaceInfoResponse, "taskId" | "path" | "exists" | "baseRef">> {
	const taskId = normalizeTaskIdForWorktreePath(options.taskId);
	const normalizedBaseRef = options.baseRef.trim();
	const repoPath = options.cwd.trim();

	if (!repoPath) {
		throw new Error("Task workspace root is required for task workspace info.");
	}

	if (!normalizedBaseRef) {
		throw new Error("Task base branch is required for task workspace info.");
	}

	if (options.worktreeMode === "inplace") {
		return {
			taskId,
			path: repoPath,
			exists: await pathExists(repoPath),
			baseRef: normalizedBaseRef,
		};
	}

	const worktreePath = getTaskWorktreePath(repoPath, taskId);
	// setup 中视为不存在：metadata monitor 据 exists:false 下发 additions/deletions=null（顶栏显示 +0 -0），
	// 避免对半 checkout 工作树跑 git diff 闪现巨大数字。
	return {
		taskId,
		path: worktreePath,
		exists: (await pathExists(worktreePath)) && !isTaskWorktreeSetupInProgress(worktreePath),
		baseRef: normalizedBaseRef,
	};
}

export async function getTaskWorkspaceInfo(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
	worktreeMode?: RuntimeTaskWorktreeMode;
}): Promise<RuntimeTaskWorkspaceInfoResponse> {
	const workspacePathInfo = await getTaskWorkspacePathInfo(options);
	if (!workspacePathInfo.exists) {
		return {
			taskId: workspacePathInfo.taskId,
			path: workspacePathInfo.path,
			exists: false,
			baseRef: workspacePathInfo.baseRef,
			branch: null,
			isDetached: false,
			headCommit: null,
		};
	}

	const headInfo = await readGitHeadInfo(workspacePathInfo.path);
	return {
		taskId: workspacePathInfo.taskId,
		path: workspacePathInfo.path,
		exists: true,
		baseRef: workspacePathInfo.baseRef,
		branch: headInfo.branch,
		isDetached: headInfo.isDetached,
		headCommit: headInfo.headCommit,
	};
}
