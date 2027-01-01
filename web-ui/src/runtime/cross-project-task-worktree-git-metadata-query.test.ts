import { afterEach, expect, it, vi } from "vitest";
import { fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries as fetchMetadata } from "@/runtime/cross-project-task-worktree-git-metadata-query";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		projects: { readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries: { query } },
	}),
}));

afterEach(() => {
	query.mockReset();
	vi.useRealTimers();
});

it("使用独立 HTTP 请求；传输未响应中止时也在 30 秒释放，忽略迟到结果", async () => {
	vi.useFakeTimers();
	let complete!: (response: { tasks: [] }) => void;
	query
		.mockReturnValueOnce(
			new Promise((resolve) => {
				complete = resolve;
			}),
		)
		.mockResolvedValueOnce({ tasks: [] });
	const request = { tasks: [{ workspaceId: "current", taskId: "a" }] };
	const pending = fetchMetadata("current", request);
	const rejected = expect(pending).rejects.toThrow("超时");
	const options = query.mock.calls[0]?.[1];
	expect(options.context.sendAsIndependentHttpRequest).toBe(true);
	await vi.advanceTimersByTimeAsync(29_999);
	expect(options.signal.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	await rejected;
	expect(options.signal.aborted).toBe(true);
	await expect(fetchMetadata("current", request)).resolves.toEqual({ tasks: [] });
	complete({ tasks: [] });
	expect(vi.getTimerCount()).toBe(0);
});

it("宿主取消时立即释放等待和超时计时器", async () => {
	vi.useFakeTimers();
	query.mockReturnValueOnce(new Promise(() => {}));
	const controller = new AbortController();
	const pending = fetchMetadata("current", { tasks: [{ workspaceId: "current", taskId: "a" }] }, controller.signal);
	controller.abort();
	await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	expect(query.mock.calls[0]?.[1].signal.aborted).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
});
