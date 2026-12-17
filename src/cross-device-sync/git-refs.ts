// 跨设备同步共用的只读 git 小工具。

import { realpath } from "node:fs/promises";
import { createGitProcessEnv } from "../core/git-process-env";
import { runGit } from "../workspace/git-utils";

/**
 * 后台 git 操作的环境：禁止终端凭据提示（避免在无终端的 runtime 里挂住，凭据助手照常可用），并固定英文 locale——
 * 远端 ref 不存在、CAS 落败等分支靠 git 的英文 stderr 判断。
 */
export function createNonInteractiveGitEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return createGitProcessEnv({
		GIT_TERMINAL_PROMPT: "0",
		GCM_INTERACTIVE: "never",
		LC_ALL: "C",
		LANGUAGE: "C",
		...overrides,
	});
}

/** 读 ref 指向的提交；ref 不存在或不指向提交时为 null。 */
export async function readRefOid(repoPath: string, ref: string): Promise<string | null> {
	const result = await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
	return result.ok && result.stdout ? result.stdout : null;
}

export async function isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
	const result = await runGit(repoPath, ["merge-base", "--is-ancestor", ancestor, descendant]);
	return result.ok;
}

export type CommitRelation = "equal" | "ahead" | "behind" | "diverged";

/** `local` 相对 `remote` 的关系：ahead 表示 local 包含 remote 且更新，behind 表示 local 是 remote 的祖先。 */
export async function classifyCommitRelation(repoPath: string, local: string, remote: string): Promise<CommitRelation> {
	if (local === remote) return "equal";
	if (await isAncestor(repoPath, remote, local)) return "ahead";
	if (await isAncestor(repoPath, local, remote)) return "behind";
	return "diverged";
}

/**
 * push 输出是否表示「远端值已被别人改了」（CAS 落败，应重读后重试），而不是网络或权限故障。
 * 包括客户端判出的 stale/non-fast-forward，以及服务端并发写同一 ref 时的锁冲突与旧值不符。
 */
export function isConcurrentRefUpdateRejection(pushOutput: string): boolean {
	return (
		/\[rejected\]|stale info|fetch first|non-fast-forward/iu.test(pushOutput) ||
		/\[remote rejected\].*(reference already exists|cannot lock ref|failed to update ref|incorrect old value)/iu.test(
			pushOutput,
		)
	);
}

/**
 * 仓库的 git common dir（绝对路径并解析符号链接，与测试列车状态分桶的取法一致），
 * 以及这个目录是否就是主工作树（git dir 与 common dir 相同）。不是 git 仓库时为 null。
 */
export async function resolveRepositoryGitIdentity(
	repoPath: string,
): Promise<{ commonDirectory: string; isMainWorktree: boolean } | null> {
	const resolved = await runGit(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"]);
	if (!resolved.ok) return null;
	const [commonDirectoryRaw, gitDirectoryRaw] = resolved.stdout.split("\n").map((line) => line.trim());
	if (!commonDirectoryRaw || !gitDirectoryRaw) return null;
	const canonical = async (path: string) => await realpath(path).catch(() => path);
	const commonDirectory = await canonical(commonDirectoryRaw);
	return { commonDirectory, isMainWorktree: (await canonical(gitDirectoryRaw)) === commonDirectory };
}
