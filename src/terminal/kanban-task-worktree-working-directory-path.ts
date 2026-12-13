import { resolve } from "node:path";
import { getTaskWorktreesHomePath } from "../state/workspace-state";

function normalizeDirectoryPathForWorktreeBoundaryCheck(targetPath: string): string {
	const resolved = resolve(targetPath);
	if (process.platform === "win32") {
		const normalized = resolved.replaceAll("\\", "/");
		const withoutTrailingSlash =
			normalized.length > 1 && !/^[A-Za-z]:\/$/u.test(normalized) ? normalized.replace(/\/+$/u, "") : normalized;
		return withoutTrailingSlash.toLowerCase();
	}
	return resolved.length > 1 ? resolved.replace(/\/+$/u, "") : resolved;
}

// 这个工作目录是否落在 kanban 自己创建的 task worktree 之下（`~/.cline/worktrees/<task>/<repo>`）。
// 使用 resolve 归一化 `..` 并按平台区分分隔符（POSIX 上 `\` 为合法文件名字符，不可转成 `/`）。
export function isKanbanTaskWorktreeWorkingDirectoryPath(workingDirectoryPath: string): boolean {
	if (workingDirectoryPath.trim().length === 0) {
		return false;
	}
	const worktreesRoot = normalizeDirectoryPathForWorktreeBoundaryCheck(getTaskWorktreesHomePath());
	const candidatePath = normalizeDirectoryPathForWorktreeBoundaryCheck(workingDirectoryPath);
	if (candidatePath === worktreesRoot) {
		return true;
	}
	const worktreesRootWithSlash = worktreesRoot.endsWith("/") ? worktreesRoot : `${worktreesRoot}/`;
	return candidatePath.startsWith(worktreesRootWithSlash);
}
