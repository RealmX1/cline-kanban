import { type Channel, channel } from "node:diagnostics_channel";
import pLimit from "p-limit";

// 计算一次 workspace diff 时，会为每个变更文件读取 old/new 内容（`git show <ref>:path` 子进程 +
// `fs.readFile` 工作树读取）。若无界并发（`Promise.all(files.map(...))`），N 个文件会在事件循环线程上
// 同时触发 N 个 `uv_spawn`（git 子进程的 spawn 发生在 loop 线程），成百上千个 spawn 直接把事件循环
// 卡死数十秒；机器上还并行跑着十几个数百 MB 的 agent 进程时尤甚。
//
// 这个上限是「跨所有请求共享的模块级单例」——关键在于共享：即便同时有 N 个 tRPC 请求各自 fan-out，
// 总并发的 git/fs 文件读取也被钳制成常数（GIT_FILE_READ_CONCURRENCY_LIMIT），而非每请求各自 N。
// 被限流的任务内部只直接调用 git-show / readFile，不再经此 limiter 入队，故不会自我嵌套、不会死锁。
const GIT_FILE_READ_CONCURRENCY_LIMIT = 12;

export const gitFileReadConcurrencyLimiter = pLimit(GIT_FILE_READ_CONCURRENCY_LIMIT);

// 后台先拿自己的名额，最多三个请求进入全局队列。反过来会让等后台名额的请求占住前台容量。
const globalProbeLimit = pLimit(4);
const metadataProbeLimit = pLimit(globalProbeLimit.concurrency - 1);
const contextWait = channel("cline-kanban.workspace-context-git-probe-concurrency-wait");
const metadataWait = channel("cline-kanban.workspace-metadata-git-probe-concurrency-wait");

function observeQueueWait<T>(observation: Channel, probe: () => Promise<T>): () => Promise<T> {
	if (!observation.hasSubscribers) return probe;
	const queuedAtMs = performance.now();
	return () => {
		observation.publish({ waitDurationMs: performance.now() - queuedAtMs });
		return probe();
	};
}

export function workspaceContextGitSpawnConcurrencyLimiter<T>(probe: () => Promise<T>): Promise<T> {
	return globalProbeLimit(observeQueueWait(contextWait, probe));
}

export function workspaceMetadataGitSpawnConcurrencyLimiter<T>(probe: () => Promise<T>): Promise<T> {
	const measured = observeQueueWait(metadataWait, probe);
	return metadataProbeLimit(() => globalProbeLimit(measured));
}
workspaceMetadataGitSpawnConcurrencyLimiter.concurrency = metadataProbeLimit.concurrency;

// 只合并在途的只读采样。调用方必须提供完整路径、参数和影响结果的版本，不能共享任务归属或写入。
export function shareInFlightGitProbe<Args extends (string | string[])[], Result>(
	probe: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
	const pending = new Map<string, Promise<Result>>();
	return (...args) => {
		const key = JSON.stringify(args);
		const existing = pending.get(key);
		if (existing) return existing;
		const result = probe(...args).finally(() => pending.delete(key));
		pending.set(key, result);
		return result;
	};
}
