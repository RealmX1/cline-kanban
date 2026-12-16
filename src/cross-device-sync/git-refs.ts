// 跨设备同步共用的只读 git 小工具。

import { createGitProcessEnv } from "../core/git-process-env";
import { runGit } from "../workspace/git-utils";

/** 后台 git 网络操作：禁止终端凭据提示，避免在无终端的 runtime 里挂住（凭据助手照常可用）。 */
export function createNonInteractiveGitEnv(): NodeJS.ProcessEnv {
	return createGitProcessEnv({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" });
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
