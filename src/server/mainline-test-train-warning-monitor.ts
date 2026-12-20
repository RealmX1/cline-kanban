import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { MainlineTestTrainWarning } from "../core/mainline-test-train-warning-contract";
import { resolveRepositoryGitIdentity } from "../cross-device-sync/git-refs";
import { readMainlineTestTrainWarnings } from "../mainline-test-train/mainline-test-train-warning";

// 只读本机已登记的仓库。运行时不触发列车、不判断交回资格，也不访问配对设备上的路径。
async function inspect(repoPath: string, nowMs: number, previous?: readonly MainlineTestTrainWarning[]) {
	const gitPath = join(repoPath, ".git");
	const gitCommonDirectory = (await lstat(gitPath).catch(() => null))?.isDirectory()
		? await realpath(gitPath)
		: (await resolveRepositoryGitIdentity(repoPath))?.commonDirectory;
	return gitCommonDirectory ? await readMainlineTestTrainWarnings({ gitCommonDirectory }, nowMs, previous) : [];
}

export function createMainlineTestTrainWarningMonitor(now: () => number) {
	const cache = new Map<string, { at: number; warnings: MainlineTestTrainWarning[] }>();
	const pending = new Map<string, Promise<MainlineTestTrainWarning[]>>();
	let revision = 0;
	// 同一项目并发的摘要请求只读一次，避免每次任务状态变化都遍历磁盘。
	function read(repoPath: string, refresh = false) {
		const cached = cache.get(repoPath);
		const at = now();
		if (!refresh && cached && at - cached.at < 15_000) return Promise.resolve(cached.warnings);
		const existing = pending.get(repoPath);
		if (existing) return existing;
		const operation = inspect(repoPath, at, cached?.warnings)
			.then((warnings) => {
				if (cached && JSON.stringify(cached.warnings) !== JSON.stringify(warnings)) revision++;
				cache.set(repoPath, { at, warnings });
				return warnings;
			})
			.catch(() => {
				// 短暂读取错误不能当作回绿。下一轮重新读取。
				const warnings = cached?.warnings ?? [];
				cache.set(repoPath, { at, warnings });
				return warnings;
			})
			.finally(() => pending.delete(repoPath));
		pending.set(repoPath, operation);
		return operation;
	}

	return {
		read,
		retainRegisteredProjects(paths: Set<string>) {
			for (const path of cache.keys()) if (!paths.has(path)) cache.delete(path);
		},
		async refresh() {
			await Promise.all(Array.from(cache.keys(), (path) => read(path, true)));
			return revision;
		},
	};
}
