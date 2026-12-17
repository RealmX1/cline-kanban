import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { FILE_EXCHANGE_ROOT_DIRECTORY_NAME } from "./file-exchange-contract";

// 受管文件交换区（`<runtimeHome>/file-exchange/`）：
// - 独立存放于 `<runtimeHome>/file-exchange/`，绝不放进 `workspaces/<workspaceId>/`
//   （避免触发 duplicate-project-consolidation 的未知条目硬拒）。
// - 任务级目录在移入 Done 时保留只读查阅，永久删卡 / 永久删项目时清理，重复项目合并时幂等迁移。

function encodeSafeSegment(raw: string, fieldName: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("\0")) {
		throw new Error(`File exchange ${fieldName} 不合法。`);
	}
	return encodeURIComponent(trimmed);
}

function isPathInsideOrEqual(rootPath: string, candidatePath: string): boolean {
	const resolvedRoot = resolve(rootPath);
	const resolvedCandidate = resolve(candidatePath);
	const rel = relative(resolvedRoot, resolvedCandidate);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isPathStrictlyInside(rootPath: string, candidatePath: string): boolean {
	const resolvedRoot = resolve(rootPath);
	const resolvedCandidate = resolve(candidatePath);
	const rel = relative(resolvedRoot, resolvedCandidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function resolveFileExchangeRootDirectoryPath(): string {
	return join(getRuntimeHomePath(), FILE_EXCHANGE_ROOT_DIRECTORY_NAME);
}

export function resolveFileExchangeStagingRootDirectoryPath(): string {
	return join(resolveFileExchangeRootDirectoryPath(), "staging");
}

export function resolveFileExchangeWorkspacesRootDirectoryPath(): string {
	return join(resolveFileExchangeRootDirectoryPath(), "workspaces");
}

export function resolveWorkspaceFileExchangeRootDirectoryPath(workspaceId: string): string {
	return join(resolveFileExchangeWorkspacesRootDirectoryPath(), encodeSafeSegment(workspaceId, "workspaceId"));
}

export function resolveWorkspaceFileExchangeIdempotencyRootPath(workspaceId: string): string {
	return join(resolveWorkspaceFileExchangeRootDirectoryPath(workspaceId), "idempotency");
}

export function resolveWorkspaceFileExchangeIdempotencyRecordPath(workspaceId: string, namespacedKey: string): string {
	const digest = createHash("sha256").update(namespacedKey).digest("hex");
	return join(resolveWorkspaceFileExchangeIdempotencyRootPath(workspaceId), `${digest}.json`);
}

export function resolveWorkspaceInboxRootDirectoryPath(workspaceId: string): string {
	return join(resolveWorkspaceFileExchangeRootDirectoryPath(workspaceId), "workspace-inbox");
}

export function resolveWorkspaceInboxSettingsFilePath(workspaceId: string): string {
	return join(resolveWorkspaceInboxRootDirectoryPath(workspaceId), "settings.json");
}

export function resolveWorkspaceInboxBatchesDirectoryPath(workspaceId: string): string {
	return join(resolveWorkspaceInboxRootDirectoryPath(workspaceId), "batches");
}

export function resolveWorkspaceInboxBatchDirectoryPath(workspaceId: string, transferId: string): string {
	return join(resolveWorkspaceInboxBatchesDirectoryPath(workspaceId), encodeSafeSegment(transferId, "transferId"));
}

export function resolveTaskFileExchangeRootDirectoryPath(input: { workspaceId: string; taskId: string }): string {
	return join(
		resolveWorkspaceFileExchangeRootDirectoryPath(input.workspaceId),
		"tasks",
		encodeSafeSegment(input.taskId, "taskId"),
	);
}

export function resolveTaskInboxDirectoryPath(input: { workspaceId: string; taskId: string }): string {
	return join(resolveTaskFileExchangeRootDirectoryPath(input), "inbox");
}

export function resolveTaskInboxBatchDirectoryPath(input: {
	workspaceId: string;
	taskId: string;
	transferId: string;
}): string {
	return join(resolveTaskInboxDirectoryPath(input), encodeSafeSegment(input.transferId, "transferId"));
}

export function resolveTaskOutboxDirectoryPath(input: { workspaceId: string; taskId: string }): string {
	return join(resolveTaskFileExchangeRootDirectoryPath(input), "outbox");
}

export function resolveTaskOutboxPackageDirectoryPath(input: {
	workspaceId: string;
	taskId: string;
	packageId: string;
}): string {
	return join(resolveTaskOutboxDirectoryPath(input), encodeSafeSegment(input.packageId, "packageId"));
}

/**
 * 核验 `<runtimeHome>/file-exchange/` 父路径链不含符号链接，防止软链替换导致读写或清理越界。
 */
export async function assertManagedFileExchangeAncestorsContainNoSymlinks(input?: {
	workspaceId?: string;
	taskId?: string;
}): Promise<{ exists: boolean; rootRealPath: string | null }> {
	const rootPath = resolveFileExchangeRootDirectoryPath();
	const rootStat = await lstat(rootPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!rootStat) {
		return { exists: false, rootRealPath: null };
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new Error(`受管文件交换根目录不是普通目录：${rootPath}`);
	}
	const rootRealPath = await realpath(rootPath);
	const checkSegment = async (candidatePath: string, label: string): Promise<boolean> => {
		const info = await lstat(candidatePath).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (!info) return false;
		if (info.isSymbolicLink() || !info.isDirectory()) {
			throw new Error(`受管文件交换${label}目录不是普通目录：${candidatePath}`);
		}
		const candidateRealPath = await realpath(candidatePath);
		if (!isPathInsideOrEqual(rootRealPath, candidateRealPath)) {
			throw new Error(`受管文件交换${label}目录越界：${candidatePath}`);
		}
		return true;
	};

	const workspacesRoot = resolveFileExchangeWorkspacesRootDirectoryPath();
	if (!(await checkSegment(workspacesRoot, "项目容器"))) {
		return { exists: true, rootRealPath };
	}
	if (input?.workspaceId) {
		const workspaceRoot = resolveWorkspaceFileExchangeRootDirectoryPath(input.workspaceId);
		if (!(await checkSegment(workspaceRoot, "项目"))) {
			return { exists: true, rootRealPath };
		}
		if (input.taskId) {
			const tasksRoot = join(workspaceRoot, "tasks");
			if (await checkSegment(tasksRoot, "任务容器")) {
				const taskRoot = resolveTaskFileExchangeRootDirectoryPath({
					workspaceId: input.workspaceId,
					taskId: input.taskId,
				});
				await checkSegment(taskRoot, "任务");
			}
		}
	}
	return { exists: true, rootRealPath };
}

export async function ensureTaskFileExchangeDirectories(input: {
	workspaceId: string;
	taskId: string;
}): Promise<{ inboxDir: string; outboxDir: string }> {
	await assertManagedFileExchangeAncestorsContainNoSymlinks(input);
	const inboxDir = resolveTaskInboxDirectoryPath(input);
	const outboxDir = resolveTaskOutboxDirectoryPath(input);
	await mkdir(inboxDir, { recursive: true, mode: 0o700 });
	await mkdir(outboxDir, { recursive: true, mode: 0o700 });
	await assertManagedFileExchangeAncestorsContainNoSymlinks(input);
	return { inboxDir, outboxDir };
}

/**
 * 清理只读目录树前的权限恢复：仅遍历普通目录并恢复 0o700，绝不跟随符号链接。
 */
export async function makeDirectoryTreeWritableWithoutFollowingSymlinks(rootPath: string): Promise<void> {
	const info = await lstat(rootPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
	await chmod(rootPath, 0o700).catch(() => undefined);
	const entries = await readdir(rootPath, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		const entryPath = join(rootPath, entry.name);
		const entryStat = await lstat(entryPath).catch(() => null);
		if (!entryStat || entryStat.isSymbolicLink()) continue;
		if (entryStat.isDirectory()) {
			await makeDirectoryTreeWritableWithoutFollowingSymlinks(entryPath);
		}
	}
}

export async function removeManagedDirectorySafely(targetPath: string): Promise<void> {
	const info = await lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!info) return;
	if (info.isSymbolicLink()) {
		await rm(targetPath, { force: true });
		return;
	}
	await makeDirectoryTreeWritableWithoutFollowingSymlinks(targetPath);
	await rm(targetPath, { recursive: true, force: true });
}

export async function removeTaskFileExchangeDirectories(input: { workspaceId: string; taskId: string }): Promise<void> {
	const check = await assertManagedFileExchangeAncestorsContainNoSymlinks({ workspaceId: input.workspaceId });
	if (!check.exists || !check.rootRealPath) return;
	const taskRoot = resolveTaskFileExchangeRootDirectoryPath(input);
	const taskInfo = await lstat(taskRoot).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!taskInfo) return;
	if (taskInfo.isSymbolicLink()) {
		await rm(taskRoot, { force: true });
		return;
	}
	const taskRealPath = await realpath(taskRoot);
	if (!isPathStrictlyInside(check.rootRealPath, taskRealPath)) {
		throw new Error(`受管任务文件交换目录路径越界：${taskRoot}`);
	}
	await removeManagedDirectorySafely(taskRealPath);
}

export async function removeWorkspaceFileExchangeDirectories(workspaceId: string): Promise<void> {
	const check = await assertManagedFileExchangeAncestorsContainNoSymlinks();
	if (!check.exists || !check.rootRealPath) return;
	const workspaceRoot = resolveWorkspaceFileExchangeRootDirectoryPath(workspaceId);
	const info = await lstat(workspaceRoot).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!info) return;
	if (info.isSymbolicLink()) {
		await rm(workspaceRoot, { force: true });
		return;
	}
	const workspaceRealPath = await realpath(workspaceRoot);
	if (!isPathStrictlyInside(check.rootRealPath, workspaceRealPath)) {
		throw new Error(`受管项目文件交换目录路径越界：${workspaceRoot}`);
	}
	await removeManagedDirectorySafely(workspaceRealPath);
}

async function copyRegularFileTreeWithoutOverwriting(sourceRoot: string, targetRoot: string): Promise<void> {
	const sourceInfo = await lstat(sourceRoot).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!sourceInfo || sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) return;
	const sourceRealRoot = await realpath(sourceRoot);
	const walk = async (dirPath: string): Promise<void> => {
		const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const entryPath = join(dirPath, entry.name);
			const entryInfo = await lstat(entryPath).catch(() => null);
			if (!entryInfo || entryInfo.isSymbolicLink()) continue;
			const entryRealPath = await realpath(entryPath);
			if (!isPathStrictlyInside(sourceRealRoot, entryRealPath)) continue;
			const rel = relative(sourceRealRoot, entryRealPath);
			const destPath = join(targetRoot, rel);
			if (entryInfo.isDirectory()) {
				await mkdir(destPath, { recursive: true, mode: 0o700 });
				await walk(entryRealPath);
			} else if (entryInfo.isFile()) {
				const existing = await lstat(destPath).catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				});
				if (existing) continue;
				await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
				const pendingPath = `${destPath}.${randomUUID()}.pending-migrate`;
				await copyFile(entryRealPath, pendingPath);
				await chmod(pendingPath, entryInfo.mode & 0o777).catch(() => undefined);
				await rename(pendingPath, destPath);
			}
		}
	};
	await walk(sourceRealRoot);
}

/**
 * 重复项目合并时的幂等迁移：按 taskId 复制任务级文件交换目录，并合并 workspace-inbox 受管批次，不覆盖目标已有条目。
 */
export async function migrateTaskFileExchangeDirectoriesBetweenWorkspaces(input: {
	sourceWorkspaceId: string;
	targetWorkspaceId: string;
	tasks: ReadonlyArray<{ taskId: string }>;
}): Promise<void> {
	if (input.sourceWorkspaceId === input.targetWorkspaceId) return;
	await assertManagedFileExchangeAncestorsContainNoSymlinks({ workspaceId: input.sourceWorkspaceId });
	await assertManagedFileExchangeAncestorsContainNoSymlinks({ workspaceId: input.targetWorkspaceId });
	for (const { taskId } of input.tasks) {
		const sourceTaskRoot = resolveTaskFileExchangeRootDirectoryPath({
			workspaceId: input.sourceWorkspaceId,
			taskId,
		});
		const targetTaskRoot = resolveTaskFileExchangeRootDirectoryPath({
			workspaceId: input.targetWorkspaceId,
			taskId,
		});
		await copyRegularFileTreeWithoutOverwriting(sourceTaskRoot, targetTaskRoot);
	}
	const sourceWsInbox = resolveWorkspaceInboxRootDirectoryPath(input.sourceWorkspaceId);
	const targetWsInbox = resolveWorkspaceInboxRootDirectoryPath(input.targetWorkspaceId);
	await copyRegularFileTreeWithoutOverwriting(sourceWsInbox, targetWsInbox);
}
