import type { CrossProjectTaskSwitcherEntryInProject } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	selectCrossProjectTaskSwitcherEntriesNeedingWorktreeGitMetadataPoll,
	useCrossProjectTaskWorktreeGitMetadataPolling,
} from "@/hooks/use-cross-project-task-worktree-git-metadata-polling";
import type { RuntimeBoardColumnId, RuntimeCrossProjectTaskSwitcherEntry } from "@/runtime/types";
import {
	getCrossProjectTaskWorktreeGitMetadataPollObservation,
	resetCrossProjectTaskWorktreeGitMetadataStore,
} from "@/stores/cross-project-task-worktree-git-metadata-store";
import { createRecentTaskWorktreeMetadataTestFixture } from "../../tests/recent-task-worktree-changes-filter-fixtures";

const fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/cross-project-task-worktree-git-metadata-query", () => ({
	fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries,
}));

// 列表的 Git 轮询覆盖当前项目和其他项目的非 Backlog 行。

function entryInProject(
	workspaceId: string,
	taskId: string,
	columnId: RuntimeBoardColumnId = "review",
): CrossProjectTaskSwitcherEntryInProject {
	return {
		workspaceId,
		projectName: workspaceId,
		entry: { taskId, columnId } as RuntimeCrossProjectTaskSwitcherEntry,
	};
}

describe("selectCrossProjectTaskSwitcherEntriesNeedingWorktreeGitMetadataPoll", () => {
	it("排除 Backlog、含当前项目（All projects 下状态流只探焦点任务），按 (workspaceId, taskId) 去重", () => {
		expect(
			selectCrossProjectTaskSwitcherEntriesNeedingWorktreeGitMetadataPoll([
				entryInProject("current", "c1"),
				entryInProject("other", "o1"),
				entryInProject("other", "o1"),
				entryInProject("other", "same-id"),
				entryInProject("third", "same-id"),
				entryInProject("other", "backlog-task", "backlog"),
				entryInProject("other", "done-task", "trash"),
			]),
		).toEqual([
			{ workspaceId: "current", taskId: "c1" },
			{ workspaceId: "other", taskId: "o1" },
			{ workspaceId: "other", taskId: "same-id" },
			{ workspaceId: "third", taskId: "same-id" },
			{ workspaceId: "other", taskId: "done-task" },
		]);
	});

	it("保留超过 100 个候选，由轮询按请求上限分批，不截断尾部任务", () => {
		const entries = Array.from({ length: 130 }, (_, index) => entryInProject("other", `t${index}`));
		expect(selectCrossProjectTaskSwitcherEntriesNeedingWorktreeGitMetadataPoll(entries)).toHaveLength(130);
	});
});

describe("useCrossProjectTaskWorktreeGitMetadataPolling", () => {
	let container: HTMLDivElement;
	let root: Root;
	let documentVisibilityState: DocumentVisibilityState = "visible";

	function PollingHost({ entries }: { entries: CrossProjectTaskSwitcherEntryInProject[] }) {
		useCrossProjectTaskWorktreeGitMetadataPolling({ entriesInProjects: entries, currentProjectId: "current" });
		return null;
	}

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		vi.useFakeTimers();
		documentVisibilityState = "visible";
		vi.spyOn(document, "visibilityState", "get").mockImplementation(() => documentVisibilityState);
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockReset();
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockResolvedValue({ tasks: [] });
		resetCrossProjectTaskWorktreeGitMetadataStore();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("挂载即请求一轮、之后每 5 秒一轮；页面不可见时停", async () => {
		await act(async () => {
			root.render(<PollingHost entries={[entryInProject("other", "o1")]} />);
		});
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).toHaveBeenCalledTimes(1);
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).toHaveBeenLastCalledWith(
			"current",
			{
				tasks: [{ workspaceId: "other", taskId: "o1" }],
			},
			expect.any(AbortSignal),
		);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).toHaveBeenCalledTimes(2);

		documentVisibilityState = "hidden";
		await act(async () => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(20_000);
		});
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).toHaveBeenCalledTimes(2);
	});

	it("只有 Backlog 条目时不发请求", async () => {
		await act(async () => {
			root.render(
				<PollingHost
					entries={[entryInProject("current", "b0", "backlog"), entryInProject("other", "b1", "backlog")]}
				/>,
			);
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10_000);
		});
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).not.toHaveBeenCalled();
	});

	it("未加载的卡片每批 12 个，正常刷新合并到 100，失败项单独重试", async () => {
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockImplementation(
			async (_projectId: string | null, { tasks }: { tasks: Array<{ workspaceId: string; taskId: string }> }) => ({
				tasks: tasks.map(({ workspaceId, taskId }) => ({
					workspaceId,
					taskId,
					availability: "available",
					taskWorkspaceMetadata: createRecentTaskWorktreeMetadataTestFixture(taskId),
				})),
			}),
		);
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockRejectedValueOnce(new Error("第一批请求失败"));
		const entries = Array.from({ length: 230 }, (_, index) => entryInProject("other", `t${index}`));
		await act(async () => root.render(<PollingHost entries={entries} />));
		expect(
			fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mock.calls.map(
				([, request]) => request.tasks.length,
			),
		).toEqual([...Array(19).fill(12), 2]);
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("other", "t0")?.pollStatus).toBe("unavailable");
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("other", "t229")?.pollStatus).toBe("available");
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(
			fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mock.calls
				.slice(20)
				.map(([, request]) => request.tasks.length),
		).toEqual([12, 100, 100, 18]);
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(
			fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mock.calls
				.slice(24)
				.map(([, request]) => request.tasks.length),
		).toEqual([100, 100, 30]);
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		fetchMetadata.mockRejectedValueOnce(new Error("整批刷新超时"));
		await act(async () => vi.advanceTimersByTimeAsync(5000));
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("other", "t0")).toMatchObject({
			pollStatus: "unavailable",
			snapshot: { taskId: "t0" },
		});
		await act(async () => vi.advanceTimersByTimeAsync(5000));
		expect(fetchMetadata.mock.calls.slice(30).map(([, request]) => request.tasks.length)).toEqual([
			...Array(8).fill(12),
			4,
			100,
			30,
		]);
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("other", "t0")?.pollStatus).toBe("available");
	});

	it("同一任务不重叠，候选变化时立即补查新键并清理旧加载状态", async () => {
		let completeFirstRequest!: (response: { tasks: [] }) => void;
		fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries.mockReturnValueOnce(
			new Promise((resolve) => {
				completeFirstRequest = resolve;
			}),
		);
		await act(async () => root.render(<PollingHost entries={[entryInProject("other", "old")]} />));
		await act(async () => vi.advanceTimersByTimeAsync(10_000));
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).toHaveBeenCalledTimes(1);
		await act(async () => root.render(<PollingHost entries={[entryInProject("third", "new")]} />));
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).toHaveBeenCalledTimes(2);
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("other", "old")).toBeNull();
		await act(async () => completeFirstRequest({ tasks: [] }));
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).toHaveBeenCalledTimes(2);
		expect(fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries).toHaveBeenLastCalledWith(
			"current",
			{
				tasks: [{ workspaceId: "third", taskId: "new" }],
			},
			expect.any(AbortSignal),
		);
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("third", "new")?.pollStatus).toBe("unavailable");
	});

	it("首批挂起时第二批先展示，空出的名额继续查下一批，始终最多两批并行", async () => {
		let completeFirst!: (response: { tasks: [] }) => void;
		let completeSecond!: (response: { tasks: [] }) => void;
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		fetchMetadata
			.mockReturnValueOnce(
				new Promise((resolve) => {
					completeFirst = resolve;
				}),
			)
			.mockReturnValueOnce(
				new Promise((resolve) => {
					completeSecond = resolve;
				}),
			)
			.mockResolvedValueOnce({
				tasks: [
					{
						workspaceId: "other",
						taskId: "t24",
						availability: "available",
						taskWorkspaceMetadata: createRecentTaskWorktreeMetadataTestFixture("t24"),
					},
				],
			});
		const entries = Array.from({ length: 25 }, (_, index) => entryInProject("other", `t${index}`));
		await act(async () => root.render(<PollingHost entries={entries} />));
		expect(fetchMetadata).toHaveBeenCalledTimes(2);
		await act(async () => completeSecond({ tasks: [] }));
		expect(fetchMetadata).toHaveBeenCalledTimes(3);
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("other", "t24")?.pollStatus).toBe("available");
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("other", "t0")?.pollStatus).toBe("loading");
		await act(async () => completeFirst({ tasks: [] }));
	});

	it("本机与远端同号任务独立请求，慢端不阻塞本机", async () => {
		let completePeer!: (response: { tasks: [] }) => void;
		const peer = "m2m2m2m2m2m2~current";
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		fetchMetadata
			.mockReturnValueOnce(
				new Promise((resolve) => {
					completePeer = resolve;
				}),
			)
			.mockResolvedValueOnce({
				tasks: [
					{
						workspaceId: "current",
						taskId: "a",
						availability: "available",
						taskWorkspaceMetadata: createRecentTaskWorktreeMetadataTestFixture("a"),
					},
				],
			});
		await act(async () =>
			root.render(<PollingHost entries={[entryInProject(peer, "a"), entryInProject("current", "a")]} />),
		);
		expect(fetchMetadata.mock.calls.map(([, request]) => request.tasks)).toEqual([
			[{ workspaceId: peer, taskId: "a" }],
			[{ workspaceId: "current", taskId: "a" }],
		]);
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("current", "a")?.pollStatus).toBe("available");
		await act(async () => completePeer({ tasks: [] }));
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation(peer, "a")?.pollStatus).toBe("unavailable");
	});

	it("两个宿主错峰订阅同一任务时复用请求，任一卸载不丢结果", async () => {
		const entries = [entryInProject("current", "a")];
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		fetchMetadata.mockImplementation(
			() =>
				new Promise((resolve) =>
					setTimeout(
						() =>
							resolve({
								tasks: [
									{
										workspaceId: "current",
										taskId: "a",
										availability: "available",
										taskWorkspaceMetadata: createRecentTaskWorktreeMetadataTestFixture("a"),
									},
								],
							}),
						8000,
					),
				),
		);
		await act(async () => root.render(<PollingHost key="list" entries={entries} />));
		await act(async () => vi.advanceTimersByTimeAsync(5000));
		await act(async () =>
			root.render(
				<>
					<PollingHost key="list" entries={entries} />
					<PollingHost key="header" entries={entries} />
				</>,
			),
		);
		await act(async () => root.render(<PollingHost key="header" entries={entries} />));
		expect(fetchMetadata).toHaveBeenCalledTimes(1);
		await act(async () => vi.advanceTimersByTimeAsync(3000));
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("current", "a")?.pollStatus).toBe("available");
	});

	it("错峰刷新期间发起位置退出，另一个使用位置仍接收结果", async () => {
		const entries = [entryInProject("current", "a")];
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		const result = (changedFiles: number) => ({
			tasks: [
				{
					workspaceId: "current",
					taskId: "a",
					availability: "available",
					taskWorkspaceMetadata: createRecentTaskWorktreeMetadataTestFixture("a", { changedFiles }),
				},
			],
		});
		let finish!: (value: ReturnType<typeof result>) => void;
		fetchMetadata.mockResolvedValue(result(1));
		const render = (list: boolean) =>
			root.render(
				<>
					{list && <PollingHost key="list" entries={entries} />}
					<PollingHost key="header" entries={entries} />
				</>,
			);
		await act(async () => root.render(<PollingHost key="list" entries={entries} />));
		await act(async () => vi.advanceTimersByTimeAsync(2000));
		await act(async () => render(true));
		fetchMetadata.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await act(async () => vi.advanceTimersByTimeAsync(3000));
		await act(async () => render(false));
		expect(fetchMetadata.mock.calls.at(-1)?.[2].aborted).toBe(false);
		await act(async () => finish(result(7)));
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("current", "a")?.snapshot?.changedFiles).toBe(7);
	});

	it("分开查询多个远端，优先给另一台设备剩余名额", async () => {
		const a = "aaaaaaaaaaaa~current",
			b = "bbbbbbbbbbbb~current";
		const entries = [...Array.from({ length: 24 }, (_, i) => entryInProject(a, String(i))), entryInProject(b, "a")];
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		let finish!: (result: { tasks: [] }) => void;
		const pending = new Promise((resolve) => {
			finish = resolve;
		});
		fetchMetadata.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
		await act(async () => root.render(<PollingHost entries={entries} />));
		expect(fetchMetadata.mock.calls[1]?.[1].tasks).toEqual([{ workspaceId: b, taskId: "a" }]);
		await act(async () => finish({ tasks: [] }));
	});

	it.each(["current", "bbbbbbbbbbbb~current"])("队列满时，新卡的首次查询优先于排队的刷新 %s", async (workspaceId) => {
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		const warm = entryInProject(workspaceId, "warm");
		fetchMetadata.mockResolvedValueOnce({
			tasks: [
				{
					workspaceId,
					taskId: "warm",
					availability: "available",
					taskWorkspaceMetadata: createRecentTaskWorktreeMetadataTestFixture("warm"),
				},
			],
		});
		await act(async () => root.render(<PollingHost entries={[warm]} />));
		let finish!: (result: { tasks: [] }) => void;
		const pending = new Promise((resolve) => {
			finish = resolve;
		});
		fetchMetadata.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
		const entries = [warm, ...Array.from({ length: 24 }, (_, i) => entryInProject("current", String(i)))];
		await act(async () => root.render(<PollingHost entries={entries} />));
		await act(async () => vi.advanceTimersByTimeAsync(5000));
		await act(async () => root.render(<PollingHost entries={[...entries, entryInProject("current", "new")]} />));
		await act(async () => finish({ tasks: [] }));
		expect(fetchMetadata.mock.calls[3]?.[1].tasks).toEqual([{ workspaceId: "current", taskId: "new" }]);
	});

	it("两个位置共用两批名额，本机任务不排在大量远端批次之后，切范围时取消旧队列", async () => {
		let finish!: (response: { tasks: [] }) => void;
		const pending = new Promise((resolve) => {
			finish = resolve;
		});
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		fetchMetadata.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
		const peer = "m2m2m2m2m2m2~current";
		const entries = [
			...Array.from({ length: 48 }, (_, i) => entryInProject(peer, String(i))),
			entryInProject("bbbbbbbbbbbb~current", "b"),
			entryInProject("current", "a"),
		];
		const next = [entryInProject("third", "b")];
		await act(async () =>
			root.render(
				<>
					<PollingHost entries={entries} />
					<PollingHost entries={next} />
				</>,
			),
		);
		expect(fetchMetadata).toHaveBeenCalledTimes(2);
		expect(fetchMetadata.mock.calls[1]?.[1].tasks).toEqual([{ workspaceId: "current", taskId: "a" }]);
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("third", "b")?.pollStatus).toBe("loading");
		await act(async () =>
			root.render(
				<>
					<PollingHost entries={[]} />
					<PollingHost entries={next} />
				</>,
			),
		);
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation(peer, "47")).toBeNull();
		expect(fetchMetadata.mock.calls[0]?.[2].aborted).toBe(true);
		expect(fetchMetadata.mock.calls[1]?.[2].aborted).toBe(true);
		expect(fetchMetadata).toHaveBeenCalledTimes(3);
		await act(async () => finish({ tasks: [] }));
		expect(fetchMetadata).toHaveBeenCalledTimes(3);
		expect(fetchMetadata.mock.calls[2]?.[1].tasks).toEqual([{ workspaceId: "third", taskId: "b" }]);
	});

	it("请求途中页面隐藏即停止剩余批次，再次可见立即完成整轮", async () => {
		let complete!: (response: { tasks: [] }) => void;
		const pending = new Promise((resolve) => {
			complete = resolve;
		});
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		fetchMetadata.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
		const entries = Array.from({ length: 30 }, (_, index) => entryInProject("other", `t${index}`));
		await act(async () => root.render(<PollingHost entries={entries} />));
		documentVisibilityState = "hidden";
		await act(async () => document.dispatchEvent(new Event("visibilitychange")));
		await act(async () => complete({ tasks: [] }));
		expect(fetchMetadata).toHaveBeenCalledTimes(2);
		expect(getCrossProjectTaskWorktreeGitMetadataPollObservation("other", "t29")).toBeNull();
		documentVisibilityState = "visible";
		await act(async () => document.dispatchEvent(new Event("visibilitychange")));
		expect(fetchMetadata.mock.calls.map(([, request]) => request.tasks.length)).toEqual([12, 12, 12, 12, 6]);
	});

	it("候选重排不重复排队，尾部继续执行", async () => {
		let complete!: (response: { tasks: [] }) => void;
		const pending = new Promise((resolve) => {
			complete = resolve;
		});
		const fetchMetadata = fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries;
		fetchMetadata.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
		const entries = Array.from({ length: 30 }, (_, index) => entryInProject("other", `t${index}`));
		await act(async () => root.render(<PollingHost entries={entries} />));
		await act(async () => root.render(<PollingHost entries={[...entries].reverse()} />));
		await act(async () => complete({ tasks: [] }));
		expect(fetchMetadata.mock.calls.map(([, request]) => request.tasks.length)).toEqual([12, 12, 6]);
		expect(fetchMetadata.mock.calls[2]?.[1].tasks.at(-1)).toEqual({ workspaceId: "other", taskId: "t29" });
	});
});
