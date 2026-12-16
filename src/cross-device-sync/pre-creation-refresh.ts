// 新建任务工作树之前的一次跨设备拉取：公开远端 base ff-only，配置了协调远端时在后台一并取回协调 ref。
// 在 setup 锁外调用；任何失败都吞掉、绝不阻塞建工作树；网络超时取短值，网络慢时宁可基于本地 base 创建。

import { runGit } from "../workspace/git-utils";
import { isCrossDeviceAutoRefreshDisabledByEnvironment, readCrossDeviceSyncConfig } from "./config";
import { fetchAllCoordinationRefs } from "./coordination";
import { type BaseRefreshResult, refreshLocalBaseFromPublicRemote } from "./refresh";

const PRE_CREATION_NETWORK_TIMEOUT_MS = 8_000;

export async function refreshBaseBeforeTaskWorktreeCreation(input: {
	repoPath: string;
	baseRef: string;
}): Promise<BaseRefreshResult | null> {
	if (isCrossDeviceAutoRefreshDisabledByEnvironment()) return null;
	try {
		const config = await readCrossDeviceSyncConfig(input.repoPath);
		if (!config.autoRefresh) return null;
		const localBranch = await runGit(input.repoPath, [
			"show-ref",
			"--verify",
			"--quiet",
			`refs/heads/${input.baseRef}`,
		]);
		// baseRef 不是本地分支（远端引用、tag、sha）时没有可追的本地 base。
		if (!localBranch.ok) return null;
		const result = await refreshLocalBaseFromPublicRemote({
			repoPath: input.repoPath,
			baseRef: input.baseRef,
			ownerLabel: "task-worktree-creation",
			fetchTimeoutMs: PRE_CREATION_NETWORK_TIMEOUT_MS,
		});
		// 协调 ref 与建工作树无关，只顺带刷新本机副本：不等待（可见性核验与 fetch 可能较慢）。
		if (config.coordinationRemote) {
			void fetchAllCoordinationRefs(input.repoPath, { timeoutMs: PRE_CREATION_NETWORK_TIMEOUT_MS }).catch(
				() => undefined,
			);
		}
		return result;
	} catch {
		return null;
	}
}
