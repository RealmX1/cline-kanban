import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";

// linked worktree 的 .git 是文件。不要从这里改共享 core.hooksPath 或重写主仓 .husky/_。
const status = (path) => lstatSync(path, { throwIfNoEntry: false });
if (
	process.env.HUSKY !== "0" &&
	status(".git")?.isDirectory() &&
	!status(".husky")?.isSymbolicLink() &&
	!status(".husky/_")?.isSymbolicLink()
) {
	execFileSync("husky", { stdio: "inherit", shell: process.platform === "win32" });
}
