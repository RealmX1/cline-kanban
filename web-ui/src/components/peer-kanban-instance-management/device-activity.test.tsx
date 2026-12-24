import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type {
	DeviceActivity,
	DeviceActivityResult,
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeProjectSummary,
} from "@/runtime/types";
import { deviceTaskCounts, TestAndTrainDetails } from "./device-activity";

const read = vi.hoisted(() => vi.fn<() => Promise<DeviceActivityResult>>());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ deviceActivity: { read: { query: read } } }),
}));
const day = 86400000;
const now = Date.now();
function entry(
	taskId: string,
	overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {},
): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: taskId,
		createdAt: 0,
		agentId: "claude",
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		turnOwner: null,
		liveness: "none",
		columnId: "review",
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: 0,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
		lastMainAgentConversationModelRequestDispatchObservation: null,
		agentProcessStartedAt: null,
		...overrides,
	};
}
it("按设备复用 Action 分组，跨项目同号、置顶、搁置及累计时间边界", () => {
	const project: RuntimeProjectSummary = {
		name: "one",
		id: "one",
		path: "",
		taskCounts: { backlog: 0, in_progress: 0, review: 6, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [
			entry("live", { turnOwner: "agent", liveness: "live", lastOutputAt: now, pinnedToTaskPinboardAt: now }),
			entry("warm", {
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				lastMainAgentConversationModelRequestDispatchObservation: {
					observedAtMs: now,
					evidenceKind: "post_tool_use_hook_event",
				},
			}),
			entry("day", { lastOpenedByUserAt: now - day, pinnedToTaskPinboardAt: now }),
			entry("week", { taskDescriptionLastUpdatedAt: now - 7 * day }),
			entry("old", { taskDescriptionLastUpdatedAt: now - 7 * day - 1 }),
			entry("hidden", {
				lastOpenedByUserAt: now,
				taskShelvingState: { isShelved: true } as RuntimeCrossProjectTaskSwitcherEntry["taskShelvingState"],
			}),
		],
	};
	const other = {
		...project,
		id: "two",
		crossProjectTaskSwitcherEntries: [entry("day", { lastOpenedByUserAt: now })],
	};
	const remote: RuntimeProjectSummary = {
		...project,
		id: "dev~one",
		owningPeerKanbanInstance: {
			persistentKanbanInstanceId: "dev",
			displayName: "对端",
			reachabilityStatus: "reachable",
			lastSuccessfulReadAtEpochMs: now,
		},
	};
	const counts = deviceTaskCounts([project, other, remote, project], now);
	expect(counts.get("")).toMatchObject({ running: 1, warm: 1, day: 2, week: 3 });
	expect(counts.get("dev")).toMatchObject({ running: 1, warm: 1, day: 1, week: 2 });
});
const data: DeviceActivity = {
	active: 0,
	queued: 0,
	incomplete: false,
	trainIncomplete: false,
	sampledAt: now,
	resources: null,
	more: false,
	tests: [],
	trains: [
		{
			workspaceId: "one",
			runId: "train-1",
			started: now - 1000,
			ended: null,
			target: "a".repeat(40),
			status: "running",
			failures: 0,
			nodes: [
				{ node: "checkout", state: "passed", durationMs: 110 },
				{ node: "lint", state: "waiting", durationMs: 10 },
				{ node: "publication", state: "pending", durationMs: null },
			],
			events: [{ node: "checkout", state: "running", at: now }],
		},
	],
};
it("撤权后丢弃在途结果，恢复时展示进度、待节点，按需读历史", async () => {
	const node = document.createElement("div");
	const root = createRoot(node);
	const device = { name: "工作机", id: "dev", grantId: "first" };
	const render = (denied: boolean, grantId = device.grantId) =>
		root.render(<TestAndTrainDetails device={{ ...device, denied, grantId }} onNavigate={() => {}} />);
	let resolveResult!: (result: DeviceActivityResult) => void;
	const pending = {
		promise: new Promise<DeviceActivityResult>((resolve) => {
			resolveResult = resolve;
		}),
	};
	read.mockClear().mockReturnValueOnce(pending.promise).mockResolvedValue({ status: "available", data });
	try {
		await act(async () => render(false));
		await act(async () => render(true));
		await act(async () => resolveResult({ status: "available", data }));
		expect(node.textContent).toContain("权限已失效");
		expect(node.textContent).not.toContain("train-1");
		await act(async () => render(false, "new"));
		expect(node.textContent).toContain("1/3 节点");
		expect(node.textContent).toContain("待执行");
		expect(node.querySelector("details")?.open).toBe(true);
		expect(read).toHaveBeenCalledTimes(2);
		await act(async () => node.querySelector("button")?.click());
		expect(read).toHaveBeenLastCalledWith(
			expect.objectContaining({ view: "history", page: 0, peer: { instanceId: "dev", grantId: "new" } }),
			expect.anything(),
		);
	} finally {
		act(() => root.unmount());
	}
});
it("待探测只按需核对一次，阻断时不读取", async () => {
	const node = document.createElement("div");
	const root = createRoot(node);
	const device = { id: "dev", name: "测试", grantId: "grant" };
	read.mockClear().mockResolvedValue({ status: "unavailable", data: null });
	vi.useFakeTimers();
	try {
		await act(async () =>
			root.render(<TestAndTrainDetails device={{ ...device, pending: true }} onNavigate={() => {}} />),
		);
		expect(node.textContent).toContain("待探测");
		await act(async () => {
			vi.advanceTimersByTime(20000);
		});
		await act(async () =>
			root.render(<TestAndTrainDetails device={{ ...device, blocked: true }} onNavigate={() => {}} />),
		);
		expect(node.textContent).toContain("安全或协议阻断");
		expect(read).toHaveBeenCalledTimes(1);
	} finally {
		act(() => root.unmount());
		vi.useRealTimers();
	}
});
