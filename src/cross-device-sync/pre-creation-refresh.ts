// 新建任务工作树之前的一次跨设备拉取：主线远端 base ff-only，配置了协调远端时在后台一并取回协调 ref。
// 在 setup 锁外调用。Remote-first 网络不可达时只允许使用已核验的缓存，身份或历史异常须显式中止。

import { runGit } from "../workspace/git-utils";
import { isCrossDeviceAutoRefreshDisabledByEnvironment, readCrossDeviceSyncConfig } from "./config";
import { fetchAllCoordinationRefs } from "./coordination";
import { publicDestination, publicMainRef } from "./public-first";
import { type BaseRefreshResult, refreshLocalBaseFromPublicRemote } from "./refresh";

const PRE_CREATION_NETWORK_TIMEOUT_MS = 8_000;

export async function refreshBaseBeforeTaskWorktreeCreation(input: {
	repoPath: string;
	baseRef: string;
}): Promise<BaseRefreshResult | null> {
	try {
		const disabled = isCrossDeviceAutoRefreshDisabledByEnvironment();
		const config = disabled ? null : await readCrossDeviceSyncConfig(input.repoPath);
		if (!config?.autoRefresh) {
			const ref = await publicMainRef(input.repoPath, input.baseRef);
			if (ref) await publicDestination(input.repoPath, ref);
			return null;
		}
		const localBranch = await runGit(input.repoPath, [
			"show-ref",
			"--verify",
			"--quiet",
			`refs/heads/${input.baseRef}`,
		]);
		// baseRef 不是本地分支（远端引用、tag、sha）时没有可追的本地 base。
		if (!localBranch.ok && !(await publicMainRef(input.repoPath, input.baseRef))) return null;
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
	} catch (error) {
		if (await publicMainRef(input.repoPath, input.baseRef)) throw error;
		return null;
	}
}
