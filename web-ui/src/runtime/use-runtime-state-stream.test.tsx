import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type PeerKanbanInstanceRecoveryEvent,
	subscribeToPeerKanbanInstanceRecovery,
} from "@/runtime/peer-kanban-instance-recovery-events";
import type { RuntimeLiveTaskResourceUsageSnapshot, RuntimeStateStreamClientMessage } from "@/runtime/types";
import type {
	StreamedTaskSessionSummariesApplier,
	UseRuntimeStateStreamResult,
} from "@/runtime/use-runtime-state-stream";
import { useRuntimeStateStream } from "@/runtime/use-runtime-state-stream";
import { useRuntimeSystemLoadAndRuntimeStatus } from "@/stores/runtime-system-load-and-runtime-status-store";
import {
	readTaskLookupConversationUpdateGeneration,
	subscribeToTaskLookupConversationUpdates,
} from "@/stores/task-lookup-conversation-update-store";
import {
	resetTaskResourceUsageSnapshotStore,
	useTaskResourceUsageSnapshotValue,
} from "@/stores/task-resource-usage-snapshot-store";
import {
	resetWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab,
	writeWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab,
} from "@/stores/workspace-metadata-probe-scope-declaration-inputs-of-browser-tab-store";
import { browserPerformanceSnapshot } from "./browser-performance";

const reloadBrowserIfServedBuildAssetsChangedMock = vi.hoisted(() => vi.fn());
const readClaudeSnapshot = vi.hoisted(() => vi.fn().mockRejectedValue(new Error("监测服务不可用")));

vi.mock("@/runtime/claude-account-usage-monitor-query", () => ({
	readClaudeAccountUsageMonitorSnapshot: readClaudeSnapshot,
}));

vi.mock("@/runtime/browser-build-asset-refresh", () => ({
	reloadBrowserIfServedBuildAssetsChanged: reloadBrowserIfServedBuildAssetsChangedMock,
}));

const reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock = vi.hoisted(() =>
	vi.fn(async () => "nonce-issued-on-stream-open"),
);

vi.mock("@/runtime/kanban-web-ui-page-load-request-origin-nonce-store", () => ({
	reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime:
		reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock,
}));

class MockRuntimeStateWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 3;
	static instances: MockRuntimeStateWebSocket[] = [];

	onopen: (() => void) | null = null;
	onmessage: ((event: MessageEvent<string>) => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: ((event: CloseEvent) => void) | null = null;
	readyState = MockRuntimeStateWebSocket.CONNECTING;
	readonly sentMessages: RuntimeStateStreamClientMessage[] = [];

	constructor(readonly url: string) {
		MockRuntimeStateWebSocket.instances.push(this);
	}

	send(data: string): void {
		this.sentMessages.push(JSON.parse(data));
	}

	close(): void {
		this.readyState = MockRuntimeStateWebSocket.CLOSED;
	}

	triggerMessage(message: unknown): void {
		this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent<string>);
	}

	triggerOpen(): void {
		this.readyState = MockRuntimeStateWebSocket.OPEN;
		this.onopen?.();
	}

	triggerClose(): void {
		this.readyState = MockRuntimeStateWebSocket.CLOSED;
		this.onclose?.(new CloseEvent("close"));
	}
}

function RuntimeStateStreamHarness({
	onSnapshot,
	onTaskSessionSummaries,
	requestedWorkspaceId = null,
}: {
	onSnapshot: (snapshot: UseRuntimeStateStreamResult) => void;
	onTaskSessionSummaries?: StreamedTaskSessionSummariesApplier;
	requestedWorkspaceId?: string | null;
}): null {
	const snapshot = useRuntimeStateStream(requestedWorkspaceId, onTaskSessionSummaries);

	useEffect(() => {
		onSnapshot(snapshot);
	}, [onSnapshot, snapshot]);

	return null;
}

const emptyRuntimeSnapshot = {
	type: "state_snapshot_v2",
	runtimeGenerationId: "00000000-0000-4000-8000-000000000001",
	workspaceId: null,
	sequenceNumber: 1,
	snapshot: {
		type: "snapshot",
		currentProjectId: null,
		projects: [],
		workspaceState: null,
		workspaceMetadata: null,
		notificationLog: [],
	},
};

function emptyWorkspaceState(workspaceId: string) {
	return {
		repoPath: `/tmp/${workspaceId}`,
		statePath: `/tmp/${workspaceId}/state.json`,
		git: { currentBranch: null, defaultBranch: null, branches: [] },
		board: { columns: [] },
		sessions: {},
		revision: 1,
	};
}

function countSnapshotRequests(socket: MockRuntimeStateWebSocket): number {
	return socket.sentMessages.filter((message) => message.type === "request_state_snapshot_v2").length;
}

// 模拟卡体上的资源药丸：按卡片 id 订阅资源快照 store，把每次渲染看到的值交给测试。
function RuntimeStateStreamForRequestedWorkspaceHarness({
	requestedWorkspaceId,
}: {
	requestedWorkspaceId: string;
}): null {
	useRuntimeStateStream(requestedWorkspaceId);
	return null;
}

function TaskResourceUsageSnapshotForTaskCardProbe({
	taskCardId,
	onTaskResourceUsageSnapshotRendered,
}: {
	taskCardId: string;
	onTaskResourceUsageSnapshotRendered: (snapshot: RuntimeLiveTaskResourceUsageSnapshot | null) => void;
}): null {
	onTaskResourceUsageSnapshotRendered(useTaskResourceUsageSnapshotValue(taskCardId));
	return null;
}

function buildTaskResourceUsageSnapshotForTaskCard(
	workspaceId: string,
	attributedTaskCardId: string,
	residentSetSizeKibibytesSumUpperBound: number,
): RuntimeLiveTaskResourceUsageSnapshot {
	return {
		workspaceId,
		attributedTaskCardId,
		sampledAtEpochMs: 1,
		attributedProcessCount: 3,
		residentSetSizeKibibytesSumUpperBound,
		cpuPercentOfOneCoreOverLastSampleInterval: 5,
		survivedSessionRootExitProcessCount: 0,
		survivedSessionRootExitResidentSetSizeKibibytesSum: 0,
		agentHarnessRootPhysicalFootprintBytes: null,
		processCountByProcessClassification: {},
		residentSetSizeKibibytesSumUpperBoundByProcessClassification: {},
		mcpServerInstances: [],
	};
}

describe("useRuntimeStateStream", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousWebSocket: typeof WebSocket | undefined;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		vi.useFakeTimers();
		readClaudeSnapshot.mockClear();
		reloadBrowserIfServedBuildAssetsChangedMock.mockReset();
		reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock.mockClear();
		MockRuntimeStateWebSocket.instances = [];
		previousWebSocket = globalThis.WebSocket;
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		Object.defineProperty(globalThis, "WebSocket", {
			configurable: true,
			value: MockRuntimeStateWebSocket,
		});
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		// 资源快照 store 与探测范围声明 store 都是模块级单例，跨用例会残留。
		resetTaskResourceUsageSnapshotStore();
		resetWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab();
		Object.defineProperty(globalThis, "WebSocket", {
			configurable: true,
			value: previousWebSocket,
		});
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
		vi.useRealTimers();
	});

	it("缺字段项目增量保留 Initiative 缓存但撤销权威标记", async () => {
		const before = browserPerformanceSnapshot().operations.initialSnapshot?.count ?? 0;
		const onSnapshot = vi.fn();
		act(() => root.render(<RuntimeStateStreamHarness onSnapshot={onSnapshot} />));
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) throw new Error("Expected runtime stream socket");
		act(() => socket.triggerOpen());
		await act(async () => {
			socket.triggerMessage({
				...emptyRuntimeSnapshot,
				snapshot: { ...emptyRuntimeSnapshot.snapshot, initiatives: [] },
			});
		});
		expect(browserPerformanceSnapshot().operations.initialSnapshot?.count).toBe(before + 1);
		expect(onSnapshot.mock.lastCall?.[0].hasAuthoritativeInitiativeSnapshot).toBe(true);
		await act(async () => {
			socket.triggerMessage({
				type: "state_delta_v2",
				runtimeGenerationId: emptyRuntimeSnapshot.runtimeGenerationId,
				workspaceId: null,
				previousSequenceNumber: 1,
				sequenceNumber: 2,
				update: {
					type: "projects_patch",
					currentProjectId: null,
					projects: { upserts: [], removedKeys: [] },
					projectDetails: [],
					initiativeSnapshotIsAuthoritative: false,
				},
			});
		});
		expect(onSnapshot.mock.lastCall?.[0].initiatives).toEqual([]);
		expect(onSnapshot.mock.lastCall?.[0].hasAuthoritativeInitiativeSnapshot).toBe(false);
	});

	it("全局系统概况旁路更新控件，连接恢复状态与原 WebSocket 一致", async () => {
		let workbenchRenderCount = 0;
		let latestStatus: ReturnType<typeof useRuntimeSystemLoadAndRuntimeStatus> | undefined;
		function StatusProbe() {
			latestStatus = useRuntimeSystemLoadAndRuntimeStatus();
			return null;
		}
		function Workbench() {
			workbenchRenderCount += 1;
			useRuntimeStateStream(null);
			return <StatusProbe />;
		}
		await act(async () => root.render(<Workbench />));
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) throw new Error("缺少测试 WebSocket");
		await act(async () => socket.triggerOpen());
		const beforeSample = workbenchRenderCount;
		await act(async () =>
			socket.triggerMessage({
				type: "system_load_and_runtime_status_updated",
				snapshot: {
					sampledAtEpochMs: Date.now(),
					cpuUsagePercent: 25,
					memory: null,
					disk: null,
					runtimeUptimeSeconds: 10,
					liveAgentSessionCount: 2,
				},
			}),
		);
		expect(latestStatus?.snapshot?.cpuUsagePercent).toBe(25);
		expect(latestStatus?.connectionState).toBe("connected");
		expect(workbenchRenderCount).toBe(beforeSample);
		await act(async () => socket.triggerClose());
		expect(latestStatus?.connectionState).toBe("reconnecting");
		await act(async () => vi.advanceTimersByTimeAsync(500));
		await act(async () => MockRuntimeStateWebSocket.instances.at(-1)?.triggerOpen());
		expect(latestStatus?.connectionState).toBe("connected");
		expect(latestStatus?.snapshot?.cpuUsagePercent).toBe(25);
	});

	it.each([false, true])("有无首帧延迟均可加载并清理补证计时器（延迟=%s）", async (delaySnapshot) => {
		const onSnapshot = vi.fn();
		await act(async () => root.render(<RuntimeStateStreamHarness onSnapshot={onSnapshot} />));
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) throw new Error("未创建初始状态流连接");
		await act(async () => {
			socket.triggerOpen();
			await vi.advanceTimersByTimeAsync(4999);
		});
		expect(countSnapshotRequests(socket)).toBe(0);
		expect(onSnapshot.mock.lastCall?.[0].hasReceivedSnapshot).toBe(false);
		if (delaySnapshot) {
			await act(async () => vi.advanceTimersByTimeAsync(1));
			expect(countSnapshotRequests(socket)).toBe(1);
		}
		await act(async () => {
			socket.triggerMessage(emptyRuntimeSnapshot);
			await vi.advanceTimersByTimeAsync(20_000);
		});
		expect(countSnapshotRequests(socket)).toBe(delaySnapshot ? 1 : 0);
		expect(onSnapshot.mock.lastCall?.[0].hasReceivedSnapshot).toBe(true);
		expect(onSnapshot.mock.lastCall?.[0].initialSnapshotRecoveryFailed).toBe(false);
	});

	it("首帧错误立即补证，三次耗尽后手动重连可重新加载", async () => {
		const snapshots: UseRuntimeStateStreamResult[] = [];
		await act(async () => {
			root.render(<RuntimeStateStreamHarness onSnapshot={(snapshot) => snapshots.push(snapshot)} />);
		});
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) throw new Error("未创建初始状态流连接");
		await act(async () => {
			socket.triggerOpen();
			socket.triggerMessage({ type: "error", message: "首帧读取暂时失败" });
			socket.triggerMessage({ type: "error", message: "首帧读取仍然失败" });
		});
		expect(countSnapshotRequests(socket)).toBe(1);
		await act(async () => vi.advanceTimersByTimeAsync(10_000));
		expect(countSnapshotRequests(socket)).toBe(3);
		expect(snapshots.at(-1)?.initialSnapshotRecoveryFailed).toBe(false);
		await act(async () => vi.advanceTimersByTimeAsync(5000));
		expect(snapshots.at(-1)?.hasReceivedSnapshot).toBe(false);
		expect(snapshots.at(-1)?.initialSnapshotRecoveryFailed).toBe(true);
		await act(async () => {
			writeWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab({
				focusedTaskInProject: { workspaceId: "project-b", taskId: "task-1" },
			});
		});
		expect(countSnapshotRequests(socket)).toBe(3);
		await act(async () => snapshots.at(-1)?.recheckProjectAvailability());
		const newSocket = MockRuntimeStateWebSocket.instances[1];
		if (!newSocket) throw new Error("未创建手动重试连接");
		expect(socket.readyState).toBe(MockRuntimeStateWebSocket.CLOSED);
		expect(snapshots.at(-1)?.initialSnapshotRecoveryFailed).toBe(false);
		await act(async () => {
			newSocket.triggerOpen();
			newSocket.triggerMessage(emptyRuntimeSnapshot);
			await vi.advanceTimersByTimeAsync(20_000);
		});
		expect(countSnapshotRequests(newSocket)).toBe(0);
		expect(snapshots.at(-1)?.hasReceivedSnapshot).toBe(true);
		expect(snapshots.at(-1)?.streamError).toBeNull();
	});

	it("静默工作区收到匹配的版本确认时清除服务端错误，无需等待增量", async () => {
		const onSnapshot = vi.fn();
		await act(async () => root.render(<RuntimeStateStreamHarness onSnapshot={onSnapshot} />));
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) throw new Error("缺少初始连接");
		act(() => {
			socket.triggerOpen();
			socket.triggerMessage(emptyRuntimeSnapshot);
			socket.triggerMessage({ type: "error", message: "读取暂时失败" });
		});
		expect(onSnapshot.mock.lastCall?.[0].streamServerError).toBe("读取暂时失败");
		act(() =>
			socket.triggerMessage({
				type: "state_version_v2",
				workspaceId: null,
				runtimeGenerationId: emptyRuntimeSnapshot.runtimeGenerationId,
				sequenceNumber: 1,
			}),
		);
		expect(onSnapshot.mock.lastCall?.[0].streamError).toBeNull();
		expect(countSnapshotRequests(socket)).toBe(0);
	});

	it.each(["legacy", "v2"])("首帧后服务端错误保留原文，后续有效更新清除提示（%s）", async (protocol) => {
		const onSnapshot = vi.fn();
		await act(async () => root.render(<RuntimeStateStreamHarness onSnapshot={onSnapshot} />));
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) throw new Error("缺少初始连接");
		act(() => {
			socket.triggerOpen();
			socket.triggerMessage(
				protocol === "v2"
					? emptyRuntimeSnapshot
					: {
							type: "snapshot",
							currentProjectId: "a",
							projects: [{ id: "a" }],
							workspaceState: emptyWorkspaceState("a"),
							workspaceMetadata: null,
						},
			);
			socket.triggerMessage({ type: "error", message: "元数据读取暂时失败" });
		});
		expect(onSnapshot.mock.lastCall?.[0].streamServerError).toBe("元数据读取暂时失败");
		expect(countSnapshotRequests(socket)).toBe(0);
		act(() =>
			socket.triggerMessage(
				protocol === "v2"
					? {
							type: "state_delta_v2",
							runtimeGenerationId: emptyRuntimeSnapshot.runtimeGenerationId,
							workspaceId: null,
							previousSequenceNumber: 1,
							sequenceNumber: 2,
							update: {
								type: "projects_patch",
								currentProjectId: null,
								projects: { upserts: [], removedKeys: [] },
								projectDetails: [],
							},
						}
					: { type: "workspace_state_updated", workspaceId: "a", workspaceState: emptyWorkspaceState("a") },
			),
		);
		expect(onSnapshot.mock.lastCall?.[0].streamError).toBeNull();
		expect(onSnapshot.mock.lastCall?.[0].streamServerError).toBeNull();
	});

	it("首帧报错后立即断开时，重连沿用三次补证预算", async () => {
		const onSnapshot = vi.fn();
		await act(async () => root.render(<RuntimeStateStreamHarness onSnapshot={onSnapshot} />));
		for (const attempt of [1, 2, 3]) {
			const socket = MockRuntimeStateWebSocket.instances[attempt - 1];
			if (!socket) throw new Error("未创建补证连接");
			await act(async () => {
				socket.triggerOpen();
				socket.triggerMessage({ type: "error", message: "项目目录读取失败" });
				socket.triggerClose();
				await vi.advanceTimersByTimeAsync(4999);
			});
			expect(countSnapshotRequests(socket)).toBe(1);
			expect(MockRuntimeStateWebSocket.instances).toHaveLength(attempt);
			if (attempt < 3) await act(async () => vi.advanceTimersByTimeAsync(1));
		}
		await act(async () => vi.advanceTimersByTimeAsync(20_000));
		expect(MockRuntimeStateWebSocket.instances).toHaveLength(3);
		expect(onSnapshot.mock.lastCall?.[0].initialSnapshotRecoveryFailed).toBe(true);

		await act(async () => onSnapshot.mock.lastCall?.[0].recheckProjectAvailability());
		const socket = MockRuntimeStateWebSocket.instances[3];
		if (!socket) throw new Error("未创建手动重试连接");
		act(() => {
			socket.triggerOpen();
			socket.triggerMessage(emptyRuntimeSnapshot);
		});
		expect(onSnapshot.mock.lastCall?.[0].hasReceivedSnapshot).toBe(true);
		expect(onSnapshot.mock.lastCall?.[0].initialSnapshotRecoveryFailed).toBe(false);
	});

	it("重连握手不清除已有内容的同步状态，联网后开启一轮有界恢复", async () => {
		const onSnapshot = vi.fn();
		await act(async () =>
			root.render(<RuntimeStateStreamHarness onSnapshot={onSnapshot} requestedWorkspaceId="a" />),
		);
		const initial = MockRuntimeStateWebSocket.instances[0];
		if (!initial) throw new Error("缺少初始状态流");
		const frame = {
			type: "snapshot",
			currentProjectId: "a",
			projects: [{ id: "a" }],
			workspaceState: emptyWorkspaceState("a"),
			workspaceMetadata: null,
		};
		act(() => {
			initial.triggerOpen();
			initial.triggerMessage(frame);
		});
		const board = onSnapshot.mock.lastCall?.[0].workspaceState.board;
		act(() => {
			initial.triggerClose();
			vi.advanceTimersByTime(500);
		});
		const socket = MockRuntimeStateWebSocket.instances[1];
		if (!socket) throw new Error("缺少重连的状态流");
		act(() => socket.triggerOpen());
		expect(onSnapshot.mock.lastCall?.[0].streamError).not.toBeNull();
		act(() => vi.advanceTimersByTime(20_000));
		expect(onSnapshot.mock.lastCall?.[0].initialSnapshotRecoveryFailed).toBe(true);
		expect(onSnapshot.mock.lastCall?.[0].workspaceState.board).toBe(board);
		expect(countSnapshotRequests(socket)).toBe(3);
		act(() => {
			window.dispatchEvent(new Event("online"));
			window.dispatchEvent(new Event("online"));
		});
		expect(countSnapshotRequests(socket)).toBe(4);
		act(() => vi.advanceTimersByTime(20_000));
		expect(countSnapshotRequests(socket)).toBe(6);
		act(() => socket.triggerMessage(frame));
		expect(onSnapshot.mock.lastCall?.[0].streamError).toBeNull();
		expect(onSnapshot.mock.lastCall?.[0].initialSnapshotRecoveryFailed).toBe(false);
	});

	it("三次首帧失败后 WS 已关闭，回到前台只重连一次", async () => {
		const onSnapshot = vi.fn();
		await act(async () => root.render(<RuntimeStateStreamHarness onSnapshot={onSnapshot} />));
		const initial = MockRuntimeStateWebSocket.instances[0];
		if (!initial) throw new Error("缺少初始状态流");
		act(() => {
			initial.triggerOpen();
			vi.advanceTimersByTime(20_000);
			initial.triggerClose();
		});
		expect(onSnapshot.mock.lastCall?.[0].initialSnapshotRecoveryFailed).toBe(true);
		const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		try {
			act(() => {
				document.dispatchEvent(new Event("visibilitychange"));
				window.dispatchEvent(new Event("online"));
			});
			expect(MockRuntimeStateWebSocket.instances).toHaveLength(2);
		} finally {
			visibility.mockRestore();
		}
	});

	it.each(["switch", "disconnect"])("离开状态流后旧补证计时器失效（%s）", async (leave) => {
		const onSnapshot = vi.fn();
		const render = (requestedWorkspaceId: string) =>
			act(async () => root.render(<RuntimeStateStreamHarness {...{ onSnapshot, requestedWorkspaceId }} />));
		await render("project-a");
		const oldSocket = MockRuntimeStateWebSocket.instances[0];
		if (!oldSocket) throw new Error("未创建初始状态流连接");
		await act(async () => {
			oldSocket.triggerOpen();
			await vi.advanceTimersByTimeAsync(5000);
		});
		expect(countSnapshotRequests(oldSocket)).toBe(1);
		if (leave === "switch") await render("project-b");
		else await act(async () => oldSocket.triggerClose());
		await act(async () => vi.advanceTimersByTimeAsync(20_000));
		const newSocket = MockRuntimeStateWebSocket.instances[1];
		if (!newSocket) throw new Error("未创建新状态流连接");
		expect(countSnapshotRequests(oldSocket)).toBe(1);
		expect(countSnapshotRequests(newSocket)).toBe(0);
		expect(onSnapshot.mock.lastCall?.[0].initialSnapshotRecoveryFailed).toBe(false);
		expect(new URL(newSocket.url).searchParams.get("workspaceId")).toBe(
			leave === "switch" ? "project-b" : "project-a",
		);
	});

	it("declares the git metadata probe scope in the connect URL, then sends a message when the focused task changes", async () => {
		writeWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab({
			focusedTaskInProject: { workspaceId: "project-b", taskId: "task-1" },
		});
		await act(async () => {
			root.render(<RuntimeStateStreamForRequestedWorkspaceHarness requestedWorkspaceId="project-b" />);
		});
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) {
			throw new Error("Expected the runtime stream socket.");
		}
		// 只声明焦点任务（两种项目范围相同）：服务端首轮只探它，不等整个项目。
		expect(JSON.parse(new URL(socket.url).searchParams.get("workspaceMetadataProbeScope") ?? "null")).toEqual({
			workspaceMetadataProbeScopeKind: "focused_task_worktrees_plus_auto_review_tasks_in_review_column",
			focusedTaskIds: ["task-1"],
		});

		act(() => {
			socket.triggerOpen();
		});
		// URL 里已声明过、没变：不重复发。
		expect(socket.sentMessages).toEqual([{ type: "declare_pty_host_diagnostics_subscription", subscribed: false }]);

		act(() => {
			writeWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab({
				focusedTaskInProject: { workspaceId: "project-b", taskId: "task-2" },
			});
		});
		act(() => {
			writeWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab({ focusedTaskInProject: null });
		});
		expect(socket.sentMessages).toEqual([
			{ type: "declare_pty_host_diagnostics_subscription", subscribed: false },
			{
				type: "declare_workspace_metadata_probe_scope",
				workspaceMetadataProbeScope: {
					workspaceMetadataProbeScopeKind: "focused_task_worktrees_plus_auto_review_tasks_in_review_column",
					focusedTaskIds: ["task-2"],
				},
			},
			{
				type: "declare_workspace_metadata_probe_scope",
				workspaceMetadataProbeScope: {
					workspaceMetadataProbeScopeKind: "focused_task_worktrees_plus_auto_review_tasks_in_review_column",
					focusedTaskIds: [],
				},
			},
		]);
	});

	it("checks whether the served frontend build changed after the runtime stream reconnects", async () => {
		await act(async () => {
			root.render(
				<RuntimeStateStreamHarness
					onSnapshot={() => {
						// Hook render snapshots are not relevant for this reconnect behavior.
					}}
				/>,
			);
		});

		const initialSocket = MockRuntimeStateWebSocket.instances[0];
		if (!initialSocket) {
			throw new Error("Expected the initial runtime stream socket.");
		}

		act(() => {
			initialSocket.triggerOpen();
		});
		expect(reloadBrowserIfServedBuildAssetsChangedMock).not.toHaveBeenCalled();

		act(() => {
			initialSocket.triggerClose();
			vi.advanceTimersByTime(500);
		});

		const reconnectedSocket = MockRuntimeStateWebSocket.instances[1];
		if (!reconnectedSocket) {
			throw new Error("Expected a reconnected runtime stream socket.");
		}
		await act(async () => {
			reconnectedSocket.triggerOpen();
		});

		expect(reloadBrowserIfServedBuildAssetsChangedMock).toHaveBeenCalledTimes(1);
	});

	it("首次连接与重连都在 nonce 签发后刷新 Claude 状态，提前到达的推送不触发未授权读取", async () => {
		let issueNonce!: (value: string) => void;
		reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock.mockReturnValueOnce(
			new Promise<string>((resolve) => {
				issueNonce = resolve;
			}),
		);
		await act(async () => {
			root.render(
				<RuntimeStateStreamHarness
					onSnapshot={() => {
						// Only the nonce reacquisition side effect matters here.
					}}
				/>,
			);
		});
		// 建连本身不算连上：只有 open 之后才向 runtime 签发。
		expect(reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock).not.toHaveBeenCalled();

		const initialSocket = MockRuntimeStateWebSocket.instances[0];
		if (!initialSocket) {
			throw new Error("Expected the initial runtime stream socket.");
		}
		await act(async () => {
			initialSocket.triggerOpen();
			initialSocket.triggerMessage({ type: "claude_account_usage_monitor_updated" });
		});
		expect(reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock).toHaveBeenCalledTimes(1);
		expect(readClaudeSnapshot).not.toHaveBeenCalled();
		await act(async () => {
			issueNonce("nonce");
		});
		expect(readClaudeSnapshot).toHaveBeenCalledTimes(1);

		act(() => {
			initialSocket.triggerClose();
			vi.advanceTimersByTime(500);
		});
		const reconnectedSocket = MockRuntimeStateWebSocket.instances[1];
		if (!reconnectedSocket) {
			throw new Error("Expected a reconnected runtime stream socket.");
		}
		await act(async () => {
			reconnectedSocket.triggerOpen();
		});
		expect(reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock).toHaveBeenCalledTimes(2);
		expect(readClaudeSnapshot).toHaveBeenCalledTimes(2);
		await act(async () => {
			reconnectedSocket.triggerMessage({ type: "claude_account_usage_monitor_updated" });
		});
		expect(readClaudeSnapshot).toHaveBeenCalledTimes(3);
	});

	it("keeps the stream running when reacquiring the page-load nonce fails", async () => {
		reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock.mockRejectedValueOnce(new Error("runtime down"));
		const captured: { current: UseRuntimeStateStreamResult | null } = { current: null };
		await act(async () => {
			root.render(
				<RuntimeStateStreamHarness
					onSnapshot={(snapshot) => {
						captured.current = snapshot;
					}}
				/>,
			);
		});
		const initialSocket = MockRuntimeStateWebSocket.instances[0];
		if (!initialSocket) {
			throw new Error("Expected the initial runtime stream socket.");
		}
		await act(async () => {
			initialSocket.triggerOpen();
		});

		expect(reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock).toHaveBeenCalledTimes(1);
		expect(captured.current?.isRuntimeDisconnected).toBe(false);
		expect(readClaudeSnapshot).not.toHaveBeenCalled();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(500);
		});
		expect(reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntimeMock).toHaveBeenCalledTimes(2);
		expect(readClaudeSnapshot).toHaveBeenCalledTimes(1);
	});

	it("rechecks project availability by replacing the current runtime stream connection", async () => {
		const captured: { current: UseRuntimeStateStreamResult | null } = { current: null };
		await act(async () => {
			root.render(
				<RuntimeStateStreamHarness
					onSnapshot={(snapshot) => {
						captured.current = snapshot;
					}}
				/>,
			);
		});
		const initialSocket = MockRuntimeStateWebSocket.instances[0];
		if (!initialSocket || !captured.current) {
			throw new Error("Expected the initial runtime stream state.");
		}
		act(() => initialSocket.triggerOpen());

		act(() => captured.current?.recheckProjectAvailability());

		expect(initialSocket.readyState).toBe(MockRuntimeStateWebSocket.CLOSED);
		expect(MockRuntimeStateWebSocket.instances).toHaveLength(2);
	});

	it("快照按 workspaceId 分桶通知 feed，notification_log_updated 按桶替换且不碰其它 repo", async () => {
		const captured: { current: UseRuntimeStateStreamResult | null } = { current: null };
		await act(async () => {
			root.render(
				<RuntimeStateStreamHarness
					onSnapshot={(snapshot) => {
						captured.current = snapshot;
					}}
				/>,
			);
		});
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) {
			throw new Error("Expected the initial runtime stream socket.");
		}
		act(() => {
			socket.triggerOpen();
		});

		const feedEntry = (workspaceId: string, taskId: string, triggeredAt: number) => ({
			id: `${taskId}:${triggeredAt}`,
			workspaceId,
			taskId,
			repoName: workspaceId,
			taskTitle: `Task ${taskId}`,
			userTurnKind: "review" as const,
			triggeredAt,
			visitedAt: null,
			isDone: false,
		});

		await act(async () => {
			socket.triggerMessage({
				type: "snapshot",
				currentProjectId: "ws-a",
				projects: [],
				workspaceState: emptyWorkspaceState("ws-a"),
				workspaceMetadata: null,
				notificationLog: [feedEntry("ws-a", "t1", 1), feedEntry("ws-b", "t2", 2)],
			});
		});
		expect(captured.current?.notificationLogByWorkspaceId["ws-a"]).toHaveLength(1);
		expect(captured.current?.notificationLogByWorkspaceId["ws-b"]).toHaveLength(1);

		// 增量：仅替换 ws-a 桶（跨 repo 全局广播，不按 activeWorkspaceId 过滤），ws-b 保持不变。
		await act(async () => {
			socket.triggerMessage({
				type: "notification_log_updated",
				workspaceId: "ws-a",
				entries: [feedEntry("ws-a", "t1", 1), feedEntry("ws-a", "t3", 3)],
			});
		});
		expect(captured.current?.notificationLogByWorkspaceId["ws-a"]).toHaveLength(2);
		expect(captured.current?.notificationLogByWorkspaceId["ws-b"]).toHaveLength(1);
	});

	it("查卡会话通知通过全局状态流更新，供查询面板重新读取持久结果", async () => {
		await act(async () => root.render(<RuntimeStateStreamHarness onSnapshot={() => {}} />));
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) throw new Error("缺少状态流连接。");
		const before = readTaskLookupConversationUpdateGeneration();
		const changed = vi.fn();
		const unsubscribe = subscribeToTaskLookupConversationUpdates(changed);
		try {
			act(() =>
				socket.triggerMessage({
					type: "task_lookup_conversation_updated",
					conversationId: "9fe0ae6d-1c0f-4fde-8aca-3bf417ab7b80",
					revision: 2,
				}),
			);
			expect(readTaskLookupConversationUpdateGeneration()).toBe(before + 1);
			expect(changed).toHaveBeenCalledTimes(1);
		} finally {
			unsubscribe();
		}
	});

	it("exploratory_findings_updated 全量替换落 store、按 workspace 过滤；快照保留 last-known", async () => {
		const captured: { current: UseRuntimeStateStreamResult | null } = { current: null };
		await act(async () => {
			root.render(
				<RuntimeStateStreamHarness
					onSnapshot={(snapshot) => {
						captured.current = snapshot;
					}}
				/>,
			);
		});
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) {
			throw new Error("Expected the initial runtime stream socket.");
		}
		act(() => {
			socket.triggerOpen();
		});

		const finding = (findingId: string) => ({
			findingId,
			findingTitle: `Finding ${findingId}`,
			findingBodyMarkdown: "正文",
			findingStatus: "active",
			supersededByFindingId: null,
			findingGenerationSource: "user_saved",
			provenanceLinks: [
				{
					linkKind: "turn_anchor",
					conversationSessionTaskId: "session-1",
					turnNumber: 1,
					turnCheckpointCommit: null,
				},
			],
			originConversationSessionTaskId: "session-1",
			createdAt: 1,
			updatedAt: 1,
		});
		const triggerSnapshot = () =>
			socket.triggerMessage({
				type: "snapshot",
				currentProjectId: "ws-a",
				projects: [],
				workspaceState: emptyWorkspaceState("ws-a"),
				workspaceMetadata: null,
				notificationLog: [],
			});

		await act(async () => {
			triggerSnapshot();
		});
		expect(captured.current?.exploratoryFindings).toBeNull();

		// 全量替换：第二次推送完整覆盖第一次（不是增量合并）。
		await act(async () => {
			socket.triggerMessage({
				type: "exploratory_findings_updated",
				workspaceId: "ws-a",
				findings: [finding("f-1"), finding("f-2")],
			});
		});
		expect(captured.current?.exploratoryFindings).toHaveLength(2);
		await act(async () => {
			socket.triggerMessage({
				type: "exploratory_findings_updated",
				workspaceId: "ws-a",
				findings: [finding("f-3")],
			});
		});
		expect(captured.current?.exploratoryFindings).toHaveLength(1);
		expect(captured.current?.exploratoryFindings?.[0]?.findingId).toBe("f-3");

		// 其它 workspace 的推送按 activeWorkspaceId 过滤，不得入 store。
		await act(async () => {
			socket.triggerMessage({
				type: "exploratory_findings_updated",
				workspaceId: "ws-b",
				findings: [finding("f-foreign")],
			});
		});
		expect(captured.current?.exploratoryFindings).toHaveLength(1);

		// 重连后的新快照：已推送的集合保留作 last-known（查询落定前不出现空窗），
		// 断连窗口的变更由 use-exploratory-findings 经快照代数重拉对齐。
		await act(async () => {
			triggerSnapshot();
		});
		expect(captured.current?.streamSnapshotGeneration).toBe(2);
		expect(captured.current?.exploratoryFindings).toHaveLength(1);
	});

	it.each([
		[undefined, "codex_app_server_subprocess"],
		["claude", "claude_agent_sdk_subprocess"],
		["antigravity", "acp_stdio_subprocess"],
	] as const)(
		"合并前检测聊天原始帧断档，旧代和清空前的迟到事件不能覆盖当前消息 %s",
		async (agentId, sessionTransport) => {
			const captured: { current: UseRuntimeStateStreamResult | null } = { current: null };
			await act(async () =>
				root.render(
					<RuntimeStateStreamHarness
						onSnapshot={(result) => {
							captured.current = result;
						}}
					/>,
				),
			);
			const socket = MockRuntimeStateWebSocket.instances[0]!;
			const taskId = "task-1";
			const workspaceId = "ws-a";
			const projection = (generation: string, sequence: number) => ({
				generation,
				sequence,
				conversationSessionId: taskId,
				workspaceTaskId: taskId,
			});
			const message = (generation: string, sequence: number) =>
				socket.triggerMessage({
					type: "task_chat_message",
					workspaceId,
					taskId,
					message: {
						id: "answer",
						role: "assistant",
						createdAt: 1,
						content: String(sequence),
						projection: projection(generation, sequence),
					},
				});
			const clear = (generation: string, sequence: number) =>
				socket.triggerMessage({
					type: "task_chat_cleared",
					workspaceId,
					taskId,
					projection: projection(generation, sequence),
				});
			act(() => {
				socket.triggerOpen();
				socket.triggerMessage({
					type: "snapshot",
					currentProjectId: workspaceId,
					projects: [],
					workspaceState: emptyWorkspaceState(workspaceId),
					workspaceMetadata: null,
					notificationLog: [],
				});
				for (const n of [10, 11, 12]) message("new", n);
				message("old", 70);
				clear("old", 99);
				clear("new", 11);
			});
			expect(captured.current?.taskChatMessagesByTaskId[taskId]?.map((m) => m.content)).toEqual(["12"]);
			expect(captured.current?.taskChatGapRevisionByTaskId[taskId]).toBeUndefined();
			act(() => {
				message("new", 15);
				message("new", 16);
			});
			expect(captured.current?.taskChatGapRevisionByTaskId[taskId]).toBe(1);
			act(() => {
				clear("new", 16);
				message("new", 15);
				message("old", 100);
			});
			expect(captured.current?.taskChatMessagesByTaskId[taskId]).toEqual([]);
			const summary = (generation: string, updatedAt: number) =>
				socket.triggerMessage({
					type: "task_sessions_updated",
					workspaceId,
					summaries: [
						{
							taskId,
							updatedAt,
							runtimeSessionIncarnationId: generation,
							agentId,
							sessionTransport,
						},
					],
				});
			act(() => {
				message("new", 17);
				// 重启首条比批量摘要早到，错代时不显示。
				message("next", 1);
			});
			expect(captured.current?.taskChatMessagesByTaskId[taskId]?.[0]?.content).toBe("17");
			act(() => summary("next", 30));
			// 无需等待第二帧即可重查，且不以旧代消息或空数组干扰在途新快照。
			expect(captured.current?.taskChatMessagesByTaskId[taskId]).toBeUndefined();
			expect(captured.current?.latestTaskChatMessage).toBeNull();
			expect(captured.current?.taskChatGapRevisionByTaskId[taskId]).toBe(2);
			act(() => {
				message("next", 2);
				summary("next", 31);
				summary("new", 29);
				message("new", 18);
				clear("new", 19);
			});
			expect(captured.current?.taskChatGapRevisionByTaskId[taskId]).toBe(2);
			expect(captured.current?.taskChatMessagesByTaskId[taskId]?.[0]?.content).toBe("2");
			act(() => {
				socket.triggerMessage({
					type: "task_sessions_updated",
					workspaceId,
					summaries: [
						{
							taskId,
							updatedAt: 50,
							agentId,
							sessionTransport: "pty_terminal",
							runtimeSessionIncarnationId: "terminal",
						},
					],
				});
				message("next", 3);
				summary("next", 48);
				message("next", 4);
			});
			expect(captured.current?.taskChatMessagesByTaskId[taskId]).toBeUndefined();
			act(() => {
				summary("returned", 60);
				message("returned", 1);
			});
			expect(captured.current?.taskChatMessagesByTaskId[taskId]?.[0]?.content).toBe("1");
		},
	);
	it("queued_task_prompt_deliveries_updated 整份替换落 store、按 workspace 过滤；快照保留 last-known", async () => {
		const captured: { current: UseRuntimeStateStreamResult | null } = { current: null };
		await act(async () => {
			root.render(
				<RuntimeStateStreamHarness
					onSnapshot={(snapshot) => {
						captured.current = snapshot;
					}}
				/>,
			);
		});
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) {
			throw new Error("Expected the initial runtime stream socket.");
		}
		act(() => {
			socket.triggerOpen();
		});
		const projection = (queueEntryId: string) => ({
			queueEntryId,
			taskId: "task-1",
			deliveryState: "queued",
			textPreview: "跑测试",
			textLength: 3,
			deliverTogetherWithNextQueuedEntry: false,
			dispatchBlockReason: "agent_still_generating",
			awaitsHumanReconfirmationAfterRuntimeRestart: false,
			deliveryAttemptCount: 0,
			lastDeliveryFailureNote: null,
			sourcePromptLibraryEntryId: null,
			sourcePromptLibraryEntryTextChangedSinceEnqueue: null,
			enqueuedAt: 1,
			expiresAt: 2,
			settledAt: null,
		});
		const triggerSnapshot = () =>
			socket.triggerMessage({
				type: "snapshot",
				currentProjectId: "ws-a",
				projects: [],
				workspaceState: emptyWorkspaceState("ws-a"),
				workspaceMetadata: null,
				notificationLog: [],
			});
		await act(async () => {
			triggerSnapshot();
		});
		expect(captured.current?.queuedTaskPromptDeliveryProjectionsByTaskId).toBeNull();

		await act(async () => {
			socket.triggerMessage({
				type: "queued_task_prompt_deliveries_updated",
				workspaceId: "ws-a",
				projectedEntriesByTaskId: { "task-1": [projection("q1"), projection("q2")] },
			});
		});
		expect(captured.current?.queuedTaskPromptDeliveryProjectionsByTaskId?.["task-1"]).toHaveLength(2);

		// 整份替换，不是增量合并：一次认领 / 落定会同时改好几条，增量补丁在断连重连之间极易错位。
		await act(async () => {
			socket.triggerMessage({
				type: "queued_task_prompt_deliveries_updated",
				workspaceId: "ws-a",
				projectedEntriesByTaskId: {},
			});
		});
		expect(captured.current?.queuedTaskPromptDeliveryProjectionsByTaskId).toEqual({});

		// 别的 workspace 的推送不得入 store（taskId 是 board-local 短 id，会撞号）。
		await act(async () => {
			socket.triggerMessage({
				type: "queued_task_prompt_deliveries_updated",
				workspaceId: "ws-b",
				projectedEntriesByTaskId: { "task-1": [projection("foreign")] },
			});
		});
		expect(captured.current?.queuedTaskPromptDeliveryProjectionsByTaskId).toEqual({});

		await act(async () => {
			socket.triggerMessage({
				type: "queued_task_prompt_deliveries_updated",
				workspaceId: "ws-a",
				projectedEntriesByTaskId: { "task-1": [projection("q3")] },
			});
		});
		await act(async () => {
			triggerSnapshot();
		});
		expect(captured.current?.queuedTaskPromptDeliveryProjectionsByTaskId?.["task-1"]?.[0]?.queueEntryId).toBe("q3");
	});

	it("task_sessions_updated 不再经 reducer 产新 state：summaries 经旁路回调直送、workspaceState 引用不变", async () => {
		const applier = vi.fn();
		const snapshotCalls: UseRuntimeStateStreamResult[] = [];
		await act(async () => {
			root.render(
				<RuntimeStateStreamHarness
					onTaskSessionSummaries={applier}
					onSnapshot={(snapshot) => {
						snapshotCalls.push(snapshot);
					}}
				/>,
			);
		});
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) {
			throw new Error("Expected the initial runtime stream socket.");
		}
		act(() => {
			socket.triggerOpen();
		});

		await act(async () => {
			socket.triggerMessage({
				type: "snapshot",
				currentProjectId: "ws-a",
				projects: [],
				workspaceState: {
					repoPath: "/tmp/ws-a",
					statePath: "/tmp/ws-a/.cline/kanban",
					git: null,
					board: { columns: [] },
					sessions: {},
					revision: 1,
				},
				workspaceMetadata: null,
				notificationLog: [],
			});
		});
		const snapshotCallsBeforeSessionsUpdate = snapshotCalls.length;
		const workspaceStateBeforeSessionsUpdate = snapshotCalls[snapshotCalls.length - 1]?.workspaceState;
		expect(workspaceStateBeforeSessionsUpdate).not.toBeNull();

		const summary = {
			taskId: "task-1",
			state: "running",
			agentId: "claude",
			workspacePath: "/tmp/ws-a",
			pid: 4242,
			startedAt: 1_000,
			updatedAt: 2_000,
			lastOutputAt: 2_000,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
		};
		await act(async () => {
			socket.triggerMessage({ type: "task_sessions_updated", workspaceId: "ws-a", summaries: [summary] });
		});

		// 旁路：summaries 原样送达 applier（经 JSON 往返，按深比较断言）。
		expect(applier).toHaveBeenCalledTimes(1);
		expect(applier).toHaveBeenCalledWith([summary], "ws-a");
		// reducer 不再为该消息产新 state：没有重渲染，workspaceState 引用保持不动。
		expect(snapshotCalls.length).toBe(snapshotCallsBeforeSessionsUpdate);
		expect(snapshotCalls[snapshotCalls.length - 1]?.workspaceState).toBe(workspaceStateBeforeSessionsUpdate);

		// 其它 workspace 的批次仍被 activeWorkspaceId 过滤，不触达 applier。
		await act(async () => {
			socket.triggerMessage({ type: "task_sessions_updated", workspaceId: "ws-b", summaries: [summary] });
		});
		expect(applier).toHaveBeenCalledTimes(1);
		expect(snapshotCalls.length).toBe(snapshotCallsBeforeSessionsUpdate);
	});

	describe("资源快照 store 只装当前连接 workspace 的数据（卡片 id 只在一个看板内唯一）", () => {
		const buildProjectSummary = (projectId: string) => ({
			id: projectId,
			path: `/tmp/${projectId}`,
			name: projectId,
			taskCounts: { backlog: 0, in_progress: 0, review: 0, trash: 0 },
			availability: { status: "available" },
			inProgressTaskDetails: [],
		});
		const buildStreamSnapshotMessage = (currentProjectId: string, projectIds: string[]) => ({
			type: "snapshot",
			currentProjectId,
			projects: projectIds.map(buildProjectSummary),
			workspaceState: emptyWorkspaceState(currentProjectId),
			workspaceMetadata: null,
			notificationLog: [],
		});

		// requestedWorkspaceId 为 null 挂载 hook，并在同一棵树里挂一个订阅 "aa111" 卡片资源快照的药丸探针。
		async function mountStreamWithTaskCardResourceUsageProbe(): Promise<{
			latestRenderedSnapshotForTaskCard: () => RuntimeLiveTaskResourceUsageSnapshot | null;
		}> {
			const renderedSnapshotsForTaskCard: (RuntimeLiveTaskResourceUsageSnapshot | null)[] = [];
			await act(async () => {
				root.render(
					<>
						<RuntimeStateStreamHarness
							onSnapshot={() => {
								// 本组用例只看资源快照 store，不关心 hook 返回值。
							}}
						/>
						<TaskResourceUsageSnapshotForTaskCardProbe
							taskCardId="aa111"
							onTaskResourceUsageSnapshotRendered={(snapshot) => {
								renderedSnapshotsForTaskCard.push(snapshot);
							}}
						/>
					</>,
				);
			});
			return {
				latestRenderedSnapshotForTaskCard: () => renderedSnapshotsForTaskCard.at(-1) ?? null,
			};
		}

		it("projects_updated 在同一 effect 内自动切到另一个 workspace 时先清空，旧仓库同 id 卡片的 RSS/CPU 不得残留", async () => {
			const { latestRenderedSnapshotForTaskCard } = await mountStreamWithTaskCardResourceUsageProbe();
			const initialSocket = MockRuntimeStateWebSocket.instances[0];
			if (!initialSocket) {
				throw new Error("Expected the initial runtime stream socket.");
			}
			act(() => initialSocket.triggerOpen());
			await act(async () => {
				initialSocket.triggerMessage(buildStreamSnapshotMessage("ws-a", ["ws-a", "ws-b"]));
			});
			await act(async () => {
				initialSocket.triggerMessage({
					type: "task_resource_usage_snapshots_updated",
					workspaceId: "ws-a",
					snapshots: [buildTaskResourceUsageSnapshotForTaskCard("ws-a", "aa111", 777_000)],
				});
			});
			expect(latestRenderedSnapshotForTaskCard()?.residentSetSizeKibibytesSumUpperBound).toBe(777_000);

			// ws-a 被移除，服务端把当前项目改成 ws-b：hook 内部改连 ws-b，effect 本身不重建。
			await act(async () => {
				initialSocket.triggerMessage({
					type: "projects_updated",
					currentProjectId: "ws-b",
					projects: [buildProjectSummary("ws-b")],
				});
			});
			const switchedSocket = MockRuntimeStateWebSocket.instances[1];
			expect(switchedSocket?.url).toContain("workspaceId=ws-b");
			// ws-b 的首份资源快照尚未到达（hub 可能还没有缓存）：ws-a 的 aa111 不得冒充 ws-b 的 aa111。
			expect(latestRenderedSnapshotForTaskCard()).toBeNull();
		});

		it("未指定 workspace 的重连握手落到另一个 workspace 时同样清空；落回同一 workspace 则保留 last-known", async () => {
			const { latestRenderedSnapshotForTaskCard } = await mountStreamWithTaskCardResourceUsageProbe();
			const initialSocket = MockRuntimeStateWebSocket.instances[0];
			if (!initialSocket) {
				throw new Error("Expected the initial runtime stream socket.");
			}
			act(() => initialSocket.triggerOpen());
			await act(async () => {
				initialSocket.triggerMessage(buildStreamSnapshotMessage("ws-a", ["ws-a", "ws-b"]));
			});
			await act(async () => {
				initialSocket.triggerMessage({
					type: "task_resource_usage_snapshots_updated",
					workspaceId: "ws-a",
					snapshots: [buildTaskResourceUsageSnapshotForTaskCard("ws-a", "aa111", 777_000)],
				});
			});

			// 重连落回同一 workspace：保留 last-known，不在下一个采样 tick 前闪成空。
			act(() => {
				initialSocket.triggerClose();
				vi.advanceTimersByTime(500);
			});
			const sameWorkspaceReconnectedSocket = MockRuntimeStateWebSocket.instances[1];
			if (!sameWorkspaceReconnectedSocket) {
				throw new Error("Expected a reconnected runtime stream socket.");
			}
			act(() => sameWorkspaceReconnectedSocket.triggerOpen());
			await act(async () => {
				sameWorkspaceReconnectedSocket.triggerMessage(buildStreamSnapshotMessage("ws-a", ["ws-a", "ws-b"]));
			});
			expect(latestRenderedSnapshotForTaskCard()?.residentSetSizeKibibytesSumUpperBound).toBe(777_000);

			// 重连时没带 workspaceId，服务端按自己的 active workspace（可被别的标签页改掉）落到 ws-b。
			act(() => {
				sameWorkspaceReconnectedSocket.triggerClose();
				vi.advanceTimersByTime(500);
			});
			const otherWorkspaceReconnectedSocket = MockRuntimeStateWebSocket.instances[2];
			if (!otherWorkspaceReconnectedSocket) {
				throw new Error("Expected a second reconnected runtime stream socket.");
			}
			expect(otherWorkspaceReconnectedSocket.url).not.toContain("workspaceId=");
			act(() => otherWorkspaceReconnectedSocket.triggerOpen());
			await act(async () => {
				otherWorkspaceReconnectedSocket.triggerMessage(buildStreamSnapshotMessage("ws-b", ["ws-a", "ws-b"]));
			});
			expect(latestRenderedSnapshotForTaskCard()).toBeNull();
		});
	});

	it("远端项目临时断连保留已水合 workspaceState，recheck 发流内指令不重建连接，对端恢复或升权触发恢复事件", async () => {
		const recoveryEvents: PeerKanbanInstanceRecoveryEvent[] = [];
		const unsubscribe = subscribeToPeerKanbanInstanceRecovery((event) => recoveryEvents.push(event));
		const captured: { current: UseRuntimeStateStreamResult | null } = { current: null };
		try {
			await act(async () => {
				root.render(
					<RuntimeStateStreamHarness
						requestedWorkspaceId="kimqcvgglqm5~cline-kanban"
						onSnapshot={(snapshot) => {
							captured.current = snapshot;
						}}
					/>,
				);
			});
			const socket = MockRuntimeStateWebSocket.instances[0];
			if (!socket) throw new Error("Expected runtime stream socket.");
			act(() => socket.triggerOpen());

			const peerProject = (
				reachabilityStatus: "reachable" | "unreachable",
				grantedPermissionLevel: "read" | "act_as_user",
			) => ({
				id: "kimqcvgglqm5~cline-kanban",
				path: "/owner/cline-kanban",
				name: "cline-kanban",
				taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
				availability:
					reachabilityStatus === "reachable"
						? { status: "available" as const }
						: { status: "unavailable" as const, reason: "owning_peer_kanban_instance_unreachable" as const },
				owningPeerKanbanInstance: {
					persistentKanbanInstanceId: "kimqcvgglqm5",
					displayName: "M4 MM",
					reachabilityStatus,
					lastSuccessfulReadAtEpochMs: 1000,
					grantedPermissionLevel,
					acceptsNewTasksFromPeerInstances: false,
					releasesTasksToPeerInstances: false,
					peerProtocolVersionCompatible: true,
				},
			});

			await act(async () => {
				socket.triggerMessage({
					type: "snapshot",
					currentProjectId: "kimqcvgglqm5~cline-kanban",
					projects: [peerProject("reachable", "read")],
					workspaceState: emptyWorkspaceState("kimqcvgglqm5~cline-kanban"),
					workspaceMetadata: null,
					notificationLog: [],
				});
			});
			expect(captured.current?.workspaceState).not.toBeNull();

			// 对端临时断连：projects_updated 标记 unavailable，但已水合的 workspaceState 保持不清空。
			await act(async () => {
				socket.triggerMessage({
					type: "projects_updated",
					currentProjectId: "kimqcvgglqm5~cline-kanban",
					projects: [peerProject("unreachable", "read")],
				});
			});
			expect(captured.current?.workspaceState).not.toBeNull();
			expect(captured.current?.currentProjectId).toBe("kimqcvgglqm5~cline-kanban");

			// 对端临时断连期间，即使本机状态流重连收到 workspaceState: null 的 snapshot，也必须原地保留已水合看板。
			await act(async () => {
				socket.triggerMessage({
					type: "snapshot",
					currentProjectId: "kimqcvgglqm5~cline-kanban",
					projects: [peerProject("unreachable", "read")],
					workspaceState: null,
					workspaceMetadata: null,
					notificationLog: [],
				});
			});
			expect(captured.current?.workspaceState).not.toBeNull();
			expect(captured.current?.currentProjectId).toBe("kimqcvgglqm5~cline-kanban");

			// 界面点击「立即重试」：直接通过已开 WS 发 recheck_peer_project_availability，不重建本地 WS。
			act(() => captured.current?.recheckProjectAvailability());
			expect(MockRuntimeStateWebSocket.instances).toHaveLength(1);
			expect(socket.sentMessages).toContainEqual({
				type: "recheck_peer_project_availability",
				workspaceId: "kimqcvgglqm5~cline-kanban",
			});

			// 对端恢复在线并升至 act_as_user：同一帧去重为单次 terminal_permission_granted 恢复事件，避免终端连重连两次。
			await act(async () => {
				socket.triggerMessage({
					type: "projects_updated",
					currentProjectId: "kimqcvgglqm5~cline-kanban",
					projects: [peerProject("reachable", "act_as_user")],
				});
			});
			expect(recoveryEvents).toEqual([
				{ persistentKanbanInstanceId: "kimqcvgglqm5", kind: "terminal_permission_granted" },
			]);

			// 权限撤销必须在项目更新帧立即清空，后续旧工作区推送也不得重建。
			act(() =>
				socket.triggerMessage({
					type: "exploratory_findings_updated",
					workspaceId: "kimqcvgglqm5~cline-kanban",
					findings: [{ findingId: "old" }],
				}),
			);
			expect(captured.current?.exploratoryFindings).toHaveLength(1);
			act(() => {
				socket.triggerMessage({
					type: "projects_updated",
					currentProjectId: "kimqcvgglqm5~cline-kanban",
					projects: [
						{
							...peerProject("unreachable", "read"),
							availability: { status: "unavailable", reason: "owning_peer_kanban_instance_access_denied" },
						},
					],
				});
				socket.triggerMessage({
					type: "workspace_state_updated",
					workspaceId: "kimqcvgglqm5~cline-kanban",
					workspaceState: emptyWorkspaceState("kimqcvgglqm5~cline-kanban"),
				});
			});
			expect(captured.current?.workspaceState).toBeNull();
			expect(captured.current?.exploratoryFindings).toBeNull();
			// 撤权（access_denied）的离线 snapshot 不应原地保留旧看板。
			await act(async () => {
				socket.triggerMessage({
					type: "snapshot",
					currentProjectId: "kimqcvgglqm5~cline-kanban",
					projects: [
						{
							...peerProject("unreachable", "read"),
							availability: { status: "unavailable", reason: "owning_peer_kanban_instance_access_denied" },
							owningPeerKanbanInstance: {
								...peerProject("unreachable", "read").owningPeerKanbanInstance,
								reachabilityStatus: "access_denied",
								grantedPermissionLevel: null,
							},
						},
					],
					workspaceState: null,
					workspaceMetadata: null,
					notificationLog: [],
				});
			});
			expect(captured.current?.workspaceState).toBeNull();
		} finally {
			unsubscribe();
		}
	});

	it("peer_unread_handoff_tasks_updated 与首帧快照维护独立的远端未读交棒红点通道且绝不污染 notificationLogByWorkspaceId", async () => {
		const captured: { current: UseRuntimeStateStreamResult | null } = { current: null };
		await act(async () => {
			root.render(
				<RuntimeStateStreamHarness
					requestedWorkspaceId="project-a"
					onSnapshot={(snapshot) => {
						captured.current = snapshot;
					}}
				/>,
			);
		});
		const socket = MockRuntimeStateWebSocket.instances[0];
		if (!socket) throw new Error("Expected runtime stream socket.");
		act(() => socket.triggerOpen());

		await act(async () => {
			socket.triggerMessage({
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [],
				workspaceState: emptyWorkspaceState("project-a"),
				workspaceMetadata: null,
				notificationLog: [],
				peerUnreadHandoffTaskIdsByWorkspaceId: {
					"aaaaaaaaaaaa~repo-remote": ["t1"],
				},
			});
		});
		expect(captured.current?.peerUnreadHandoffTaskIdsByWorkspaceId).toEqual({
			"aaaaaaaaaaaa~repo-remote": ["t1"],
		});
		expect(captured.current?.notificationLogByWorkspaceId).toEqual({});

		await act(async () => {
			socket.triggerMessage({
				type: "peer_unread_handoff_tasks_updated",
				peerUnreadHandoffTaskIdsByWorkspaceId: {
					"aaaaaaaaaaaa~repo-remote": ["t1", "t2"],
				},
			});
		});
		expect(captured.current?.peerUnreadHandoffTaskIdsByWorkspaceId).toEqual({
			"aaaaaaaaaaaa~repo-remote": ["t1", "t2"],
		});
		expect(captured.current?.notificationLogByWorkspaceId).toEqual({});

		await act(async () => {
			socket.triggerMessage({
				type: "peer_unread_handoff_tasks_updated",
				peerUnreadHandoffTaskIdsByWorkspaceId: {},
			});
		});
		expect(captured.current?.peerUnreadHandoffTaskIdsByWorkspaceId).toEqual({});
		expect(captured.current?.notificationLogByWorkspaceId).toEqual({});
	});
});
