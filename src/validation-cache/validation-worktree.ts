import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { runGit } from "./validation-cache-io";

function ensureValidDependencySymlink(
	dependencySourceRepoPath: string,
	trainWorktreePath: string,
	relativeNodeModules: string,
): void {
	const sourcePath = join(dependencySourceRepoPath, relativeNodeModules);
	const targetPath = join(trainWorktreePath, relativeNodeModules);
	if (!existsSync(sourcePath)) return;
	let existingStat: ReturnType<typeof lstatSync> | null = null;
	try {
		existingStat = lstatSync(targetPath);
	} catch {
		existingStat = null;
	}
	if (existingStat) {
		if (existingStat.isSymbolicLink() && !existsSync(targetPath)) {
			unlinkSync(targetPath);
		} else {
			return;
		}
	}
	mkdirSync(join(targetPath, ".."), { recursive: true });
	symlinkSync(sourcePath, targetPath, "dir");
}

export function resolveValidationDependencySource(sourceRepositoryPath: string, gitCommonDirectory: string): string {
	const mainCheckout = basename(gitCommonDirectory) === ".git" ? dirname(gitCommonDirectory) : sourceRepositoryPath;
	return existsSync(join(mainCheckout, "node_modules")) ? mainCheckout : sourceRepositoryPath;
}

/** 默认使用列车依赖。交回隔离复验显式沿用被测任务安装，均不挂接 dist 或测试输出。 */
export function linkValidationDependencies(
	sourceRepositoryPath: string,
	gitCommonDirectory: string,
	worktreePath: string,
	source: "train" | "task" = "train",
): void {
	const dependencySourceRepo =
		source === "task"
			? sourceRepositoryPath
			: resolveValidationDependencySource(sourceRepositoryPath, gitCommonDirectory);
	ensureValidDependencySymlink(dependencySourceRepo, worktreePath, "node_modules");
	ensureValidDependencySymlink(dependencySourceRepo, worktreePath, join("web-ui", "node_modules"));
}

/** 仅操作本轮独占的空目录，不复用列车目录，也不 prune 其他工作树。 */
export function createTemporaryValidationWorktree(
	sourceRepositoryPath: string,
	gitCommonDirectory: string,
	commitSha: string,
	source: "train" | "task" = "train",
	isolatedParent?: string,
) {
	// 诊断用例拒绝在系统临时目录中创建证据。沿用列车同级测试目录，并为 canary 展开路径别名。
	const parent =
		isolatedParent ??
		join(resolve(process.env.HOME?.trim() || homedir()), ".cline", "kanban-test-ephemeral", "incremental-worktrees");
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	const path = mkdtempSync(join(realpathSync(parent), "root-tests-"));
	const remove = () => {
		try {
			if (existsSync(join(path, ".git"))) {
				runGit(sourceRepositoryPath, ["worktree", "remove", "--force", path]);
			} else {
				// add 中途失败也可能留下非空目录。仅清理本次 mkdtemp 的目录，不跟随软链接。
				rmSync(path, { recursive: true, force: true });
			}
		} catch (error) {
			// Git 拒绝移除已登记的工作树时不可强删目录，保留位置和原始检查退出码。
			process.stderr.write(
				`[check:full:incremental] 清理临时工作树失败 ${path}（${error instanceof Error ? error.message : String(error)}）\n`,
			);
		}
	};
	try {
		runGit(sourceRepositoryPath, ["worktree", "add", "--detach", path, commitSha]);
		linkValidationDependencies(sourceRepositoryPath, gitCommonDirectory, path, source);
		return { path, remove };
	} catch (error) {
		remove();
		throw error;
	}
}
