// 跨项目切换面板「其他项目」行的 git 元数据（ahead/behind、未提交改动）的浏览器侧传输助手。
// 轮询编排在 use-cross-project-task-worktree-git-metadata-polling.ts；这里只挡住 tRPC 细节。

import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesRequest,
	RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesResponse,
} from "@/runtime/types";

// 非 workspace-scoped（按每条的 workspaceId 读）；连接 scope 用当前项目即可。
export async function fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries(
	currentWorkspaceId: string | null,
	request: RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesRequest,
	signal?: AbortSignal,
): Promise<RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesResponse> {
	// 独立传输，避免同一轮的小批请求又在 tRPC 层合并，或取消时影响无关查询。
	const controller = new AbortController();
	const cancel = () => controller.abort(signal?.reason);
	signal?.throwIfAborted();
	signal?.addEventListener("abort", cancel, { once: true });
	let deadline: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			getRuntimeTrpcClient(
				currentWorkspaceId,
			).projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.query(request, {
				signal: controller.signal,
				context: { sendAsIndependentHttpRequest: true },
			}),
			new Promise<never>((_, reject) => {
				controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
				deadline = setTimeout(() => {
					const error = new Error("等待任务 Git 信息超时");
					controller.abort(error);
				}, 30_000);
			}),
		]);
	} finally {
		clearTimeout(deadline);
		signal?.removeEventListener("abort", cancel);
	}
}
