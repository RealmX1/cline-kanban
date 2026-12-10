import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getRuntimeHomePath } from "../state/runtime-home-path";

// 任务级受管暂存区（KANBAN_TASK_SCRATCH_DIR）：
// - 独立存放于 `<runtimeHome>/task-scratch/<encode(workspaceId)>/<encode(taskId)>`，
//   绝不放进 `workspaces/<workspaceId>/`（否则触发 duplicate-project-consolidation 的未知条目硬拒）。
// - 移入 Done 时保留（供只读查阅与 Task Capsule 导出），永久删卡 / 永久删项目时清理。
// - 跨设备迁移与增量备份仅从此目录采集暂存文件，严禁泛扫 OS `/tmp` 或 `/private/tmp/claude-*`。

export const KANBAN_TASK_SCRATCH_DIR_ENV = "KANBAN_TASK_SCRATCH_DIR" as const;
export const TASK_SCRATCH_ROOT_DIRECTORY_NAME = "task-scratch" as const;

function encodeSafeScratchSegment(raw: string, fieldName: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("\0")) {
		throw new Error(`Task scratch directory ${fieldName} 不合法。`);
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

export function resolveTaskScratchRootDirectoryPath(): string {
	return join(getRuntimeHomePath(), TASK_SCRATCH_ROOT_DIRECTORY_NAME);
}

export function resolveWorkspaceTaskScratchRootDirectoryPath(workspaceId: string): string {
	return join(resolveTaskScratchRootDirectoryPath(), encodeSafeScratchSegment(workspaceId, "workspaceId"));
}

export function resolveTaskScratchDirectoryPath(input: { workspaceId: string; taskId: string }): string {
	return join(
		resolveWorkspaceTaskScratchRootDirectoryPath(input.workspaceId),
		encodeSafeScratchSegment(input.taskId, "taskId"),
	);
}

/**
 * 严格核验受管暂存区父路径链（`task-scratch` 根与可选 `<workspaceId>` 桶）均不是符号链接，
 * 且解析后的真实路径严格留在受管根目录下，防止父目录被替换成软链导致删/扫越界。
 */
export async function assertManagedScratchAncestorsContainNoSymlinks(input: {
	workspaceId?: string;
	taskId?: string;
}): Promise<{ exists: boolean; scratchRootRealPath: string | null }> {
	const scratchRootPath = resolveTaskScratchRootDirectoryPath();
	const rootStat = await lstat(scratchRootPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!rootStat) return { exists: false, scratchRootRealPath: null };
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new Error("受管暂存根目录被替换为符号链接或非目录，拒绝操作。");
	}
	const scratchRootRealPath = await realpath(scratchRootPath);
	if (input.workspaceId !== undefined) {
		const workspaceBucketPath = resolveWorkspaceTaskScratchRootDirectoryPath(input.workspaceId);
		if (!isPathStrictlyInside(scratchRootPath, workspaceBucketPath)) {
			throw new Error("项目暂存目录路径越界。");
		}
		const bucketStat = await lstat(workspaceBucketPath).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (!bucketStat) return { exists: false, scratchRootRealPath };
		if (input.taskId !== undefined) {
			// 针对任务子目录操作时，其父级项目桶绝不能是符号链接。
			if (bucketStat.isSymbolicLink() || !bucketStat.isDirectory()) {
				throw new Error("项目暂存目录被替换为符号链接或非目录，拒绝沿软链访问或删除。");
			}
			const bucketRealPath = await realpath(workspaceBucketPath);
			if (!isPathStrictlyInside(scratchRootRealPath, bucketRealPath)) {
				throw new Error("项目暂存目录解析路径越出受管根目录。");
			}
			const taskDirPath = resolveTaskScratchDirectoryPath({ workspaceId: input.workspaceId, taskId: input.taskId });
			if (!isPathStrictlyInside(workspaceBucketPath, taskDirPath)) {
				throw new Error("任务暂存目录路径越界。");
			}
		}
	}
	return { exists: true, scratchRootRealPath };
}

export async function ensureTaskScratchDirectory(input: { workspaceId: string; taskId: string }): Promise<string> {
	const scratchDirectoryPath = resolveTaskScratchDirectoryPath(input);
	const scratchRootPath = resolveTaskScratchRootDirectoryPath();
	if (!isPathStrictlyInside(scratchRootPath, scratchDirectoryPath)) {
		throw new Error("任务暂存目录路径越界。");
	}
	await assertManagedScratchAncestorsContainNoSymlinks(input);
	await mkdir(scratchDirectoryPath, { recursive: true, mode: 0o700 });
	const [rootRealPath, scratchRealPath] = await Promise.all([
		realpath(scratchRootPath),
		realpath(scratchDirectoryPath),
	]);
	if (!isPathStrictlyInside(rootRealPath, scratchRealPath)) {
		throw new Error("任务暂存目录指向了受管根目录之外的路径。");
	}
	return scratchDirectoryPath;
}

export async function removeTaskScratchDirectory(input: { workspaceId: string; taskId: string }): Promise<void> {
	const scratchDirectoryPath = resolveTaskScratchDirectoryPath(input);
	const scratchRootPath = resolveTaskScratchRootDirectoryPath();
	if (!isPathStrictlyInside(scratchRootPath, scratchDirectoryPath)) {
		throw new Error("拒绝删除越界的任务暂存目录。");
	}
	const ancestorCheck = await assertManagedScratchAncestorsContainNoSymlinks(input);
	if (!ancestorCheck.exists || !ancestorCheck.scratchRootRealPath) return;
	const info = await lstat(scratchDirectoryPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!info) return;
	// 若目录本身被替换成了符号链接，只删链接本身，绝不沿软链递归删外部目标。
	if (info.isSymbolicLink()) {
		await rm(scratchDirectoryPath, { force: true });
		return;
	}
	const targetRealPath = await realpath(scratchDirectoryPath);
	if (!isPathStrictlyInside(ancestorCheck.scratchRootRealPath, targetRealPath)) {
		throw new Error("拒绝删除解析路径越出受管根目录的任务暂存目录。");
	}
	await rm(scratchDirectoryPath, { recursive: true, force: true });
}

export async function removeWorkspaceTaskScratchDirectory(workspaceId: string): Promise<void> {
	const workspaceScratchRootPath = resolveWorkspaceTaskScratchRootDirectoryPath(workspaceId);
	const scratchRootPath = resolveTaskScratchRootDirectoryPath();
	if (!isPathStrictlyInside(scratchRootPath, workspaceScratchRootPath)) {
		throw new Error("拒绝删除越界的项目暂存根目录。");
	}
	const ancestorCheck = await assertManagedScratchAncestorsContainNoSymlinks({});
	if (!ancestorCheck.exists || !ancestorCheck.scratchRootRealPath) return;
	const info = await lstat(workspaceScratchRootPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!info) return;
	if (info.isSymbolicLink()) {
		await rm(workspaceScratchRootPath, { force: true });
		return;
	}
	const targetRealPath = await realpath(workspaceScratchRootPath);
	if (!isPathStrictlyInside(ancestorCheck.scratchRootRealPath, targetRealPath)) {
		throw new Error("拒绝删除解析路径越出受管根目录的项目暂存目录。");
	}
	await rm(workspaceScratchRootPath, { recursive: true, force: true });
}

async function listRegularFilesRelativeToRoot(input: { workspaceId: string; taskId: string }): Promise<string[]> {
	const ancestorCheck = await assertManagedScratchAncestorsContainNoSymlinks(input);
	if (!ancestorCheck.exists || !ancestorCheck.scratchRootRealPath) return [];
	const rootDir = resolveTaskScratchDirectoryPath(input);
	const rootStat = await lstat(rootDir).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
	const rootReal = await realpath(rootDir);
	if (!isPathStrictlyInside(ancestorCheck.scratchRootRealPath, rootReal)) return [];
	const results: string[] = [];
	const stack: string[] = [""];
	while (stack.length > 0) {
		const relDir = stack.pop();
		if (relDir === undefined) continue;
		const absDir = relDir ? join(rootDir, ...relDir.split("/")) : rootDir;
		const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
			const nextAbs = join(absDir, entry.name);
			if (entry.isDirectory()) {
				const dirReal = await realpath(nextAbs).catch(() => null);
				if (dirReal && isPathInsideOrEqual(rootReal, dirReal)) {
					stack.push(nextRel);
				}
			} else if (entry.isFile()) {
				results.push(nextRel);
			}
		}
	}
	results.sort();
	return results;
}

/**
 * 重复项目合并时迁移任务暂存目录（幂等，保留已有目标文件，绝不跟软链，绝不覆盖内容不同的已有文件）。
 */
export async function migrateTaskScratchDirectoryBetweenWorkspaces(input: {
	sourceWorkspaceId: string;
	targetWorkspaceId: string;
	tasks: ReadonlyArray<{ taskId: string }>;
}): Promise<number> {
	if (input.sourceWorkspaceId === input.targetWorkspaceId) return 0;
	let copiedFileCount = 0;
	for (const task of input.tasks) {
		const sourceDir = resolveTaskScratchDirectoryPath({
			workspaceId: input.sourceWorkspaceId,
			taskId: task.taskId,
		});
		const relativePaths = await listRegularFilesRelativeToRoot({
			workspaceId: input.sourceWorkspaceId,
			taskId: task.taskId,
		});
		if (relativePaths.length === 0) continue;
		const targetDir = await ensureTaskScratchDirectory({
			workspaceId: input.targetWorkspaceId,
			taskId: task.taskId,
		});
		const targetRootReal = await realpath(targetDir);
		for (const relPath of relativePaths) {
			const sourceFilePath = join(sourceDir, ...relPath.split("/"));
			const targetFilePath = resolve(targetDir, ...relPath.split("/"));
			if (!isPathStrictlyInside(targetDir, targetFilePath)) continue;
			const existingTargetStat = await lstat(targetFilePath).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
			// 目标文件已存在时保留目标副本，绝不覆盖，避免无意义的重复哈希 I/O。
			if (existingTargetStat) continue;
			await mkdir(dirname(targetFilePath), { recursive: true, mode: 0o700 });
			const parentReal = await realpath(dirname(targetFilePath));
			if (!isPathInsideOrEqual(targetRootReal, parentReal)) continue;
			const pendingPath = `${targetFilePath}.${randomUUID()}.pending-write`;
			try {
				await copyFile(sourceFilePath, pendingPath);
				await rename(pendingPath, targetFilePath);
				copiedFileCount += 1;
			} catch (error) {
				await rm(pendingPath, { force: true }).catch(() => undefined);
				throw error;
			}
		}
	}
	return copiedFileCount;
}
