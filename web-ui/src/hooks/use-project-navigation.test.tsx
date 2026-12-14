import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type UseProjectNavigationResult, useProjectNavigation } from "@/hooks/use-project-navigation";
import type { RuntimeProjectSummary, RuntimeWorkspaceStateResponse } from "@/runtime/types";

function makeProjectSummary(id: string, name: string, path: string): RuntimeProjectSummary {
	return {
		id,
		name,
		path,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
	};
}

const streamMockState = vi.hoisted(() => ({
	currentProjectId: "project-old" as string | null,
	projects: [] as RuntimeProjectSummary[],
	workspaceState: { workspaceId: "project-old" } as unknown as RuntimeWorkspaceStateResponse | null,
	hasReceivedSnapshot: true,
	recheckProjectAvailability: vi.fn(),
}));

const projectsListQueryMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/use-runtime-state-stream", () => ({
	useRuntimeStateStream: () => ({
		currentProjectId: streamMockState.currentProjectId,
		projects: streamMockState.projects,
		workspaceState: streamMockState.workspaceState,
		workspaceMetadata: null,
		latestTaskChatMessage: null,
		taskChatMessagesByTaskId: {},
		latestTaskReadyForReview: null,
		taskReadyForReviewEvents: [],
		exploratoryFindings: [],
		latestExplorationThreadGraphUpdate: null,
		queuedTaskPromptDeliveryProjectionsByTaskId: null,
		streamSnapshotGeneration: 1,
		notificationLogByWorkspaceId: {},
		streamError: null,
		isRuntimeDisconnected: false,
		hasReceivedSnapshot: streamMockState.hasReceivedSnapshot,
		initialSnapshotRecoveryFailed: false,
		recheckProjectAvailability: streamMockState.recheckProjectAvailability,
	}),
}));

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		projects: {
			list: { query: projectsListQueryMock },
		},
	}),
}));

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe("useProjectNavigation handleAddProjectSuccess 完成时机", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		streamMockState.currentProjectId = "project-old";
		streamMockState.projects = [makeProjectSummary("project-old", "Old", "/repos/old")];
		streamMockState.workspaceState = { workspaceId: "project-old" } as unknown as RuntimeWorkspaceStateResponse;
		streamMockState.hasReceivedSnapshot = true;
		streamMockState.recheckProjectAvailability.mockReset();
		projectsListQueryMock.mockReset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		await act(async () => {
			root.unmount();
		});
		container.remove();
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});

	it("必须等待新项目出现在列表且目标工作区首帧快照就绪（workspaceState !== null && hasReceivedSnapshot）后才 resolve", async () => {
		let nav!: UseProjectNavigationResult;
		function Harness({ tick }: { tick: number }) {
			nav = useProjectNavigation({
				onProjectSwitchStart: vi.fn(),
				onTaskSessionSummaries: vi.fn(),
			});
			return <div data-tick={tick} />;
		}

		await act(async () => {
			root.render(<Harness tick={0} />);
		});

		let settled = false;
		let pendingPromise!: Promise<void>;
		await act(async () => {
			pendingPromise = nav.handleAddProjectSuccess("project-new").then(() => {
				settled = true;
			});
		});

		// 1. 收到 projects_updated（currentProjectId 已更新，但新工作区快照尚未到达，workspaceState 为 null）→ 不得 resolve。
		streamMockState.projects = [...streamMockState.projects, makeProjectSummary("project-new", "New", "/repos/new")];
		streamMockState.currentProjectId = "project-new";
		streamMockState.workspaceState = null;
		streamMockState.hasReceivedSnapshot = false;
		await act(async () => {
			root.render(<Harness tick={1} />);
			await Promise.resolve();
		});
		expect(settled).toBe(false);

		// 2. 新工作区快照到达 → 立即 resolve。
		streamMockState.workspaceState = { workspaceId: "project-new" } as unknown as RuntimeWorkspaceStateResponse;
		streamMockState.hasReceivedSnapshot = true;
		await act(async () => {
			root.render(<Harness tick={2} />);
		});
		await pendingPromise;
		expect(settled).toBe(true);
	});

	it("15 秒兜底时若项目已在列表但工作区首帧仍未完成切换，则 reject 而不是提前按成功关闭", async () => {
		vi.useFakeTimers();
		let nav!: UseProjectNavigationResult;
		function Harness({ tick }: { tick: number }) {
			nav = useProjectNavigation({
				onProjectSwitchStart: vi.fn(),
				onTaskSessionSummaries: vi.fn(),
			});
			return <div data-tick={tick} />;
		}

		await act(async () => {
			root.render(<Harness tick={0} />);
		});

		projectsListQueryMock.mockResolvedValueOnce({
			projects: [...streamMockState.projects, makeProjectSummary("project-slow", "Slow", "/repos/slow")],
		});

		let rejectedError: Error | null = null;
		await act(async () => {
			void nav.handleAddProjectSuccess("project-slow").catch((error: Error) => {
				rejectedError = error;
			});
		});

		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_100);
		});

		expect(streamMockState.recheckProjectAvailability).toHaveBeenCalledTimes(1);
		expect(rejectedError).not.toBeNull();
		expect((rejectedError as Error | null)?.message).toContain("界面切换至新工作区超时");
	});

	it("F5：本机无注册项目但存在其他远端项目时，请求已消失的远端项目收到 currentProjectId=null 后自动切到存活项目不卡加载", async () => {
		window.history.replaceState(null, "", "/kimqcvgglqm5~removed-project");
		streamMockState.currentProjectId = null;
		streamMockState.projects = [makeProjectSummary("0wooj2qgl094~other-peer-proj", "Other Peer", "/remote/other")];
		streamMockState.workspaceState = null;
		streamMockState.hasReceivedSnapshot = true;

		let nav!: UseProjectNavigationResult;
		function Harness({ tick }: { tick: number }) {
			nav = useProjectNavigation({
				onProjectSwitchStart: vi.fn(),
				onTaskSessionSummaries: vi.fn(),
			});
			return <div data-tick={tick} />;
		}

		await act(async () => {
			root.render(<Harness tick={0} />);
		});

		expect(nav.requestedProjectId).toBe("0wooj2qgl094~other-peer-proj");
		window.history.replaceState(null, "", "/");
	});
});
