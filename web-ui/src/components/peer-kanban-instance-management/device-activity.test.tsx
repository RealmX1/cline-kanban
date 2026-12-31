import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
	DeviceActivity,
	DeviceActivityResult,
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeProjectSummary,
} from "@/runtime/types";
import { DeviceComparison, deviceTaskCounts, TestAndTrainDetails } from "./device-activity";

const read = vi.hoisted(() => vi.fn<() => Promise<DeviceActivityResult>>());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ deviceActivity: { read: { query: read } } }),
}));
const day = 86400000;
const now = Date.now();
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
	vi.unstubAllGlobals();
});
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
		expect(node.querySelector("details")?.open).toBe(false);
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

it("旧端、部分读取、停滞和被接替后占槽分别说明，零值与未知值不混淆", async () => {
	const node = document.createElement("div");
	const root = createRoot(node);
	const render = async (activity: DeviceActivity, id: string) => {
		read.mockResolvedValue({ status: "available", data: activity });
		await act(async () =>
			root.render(<TestAndTrainDetails device={{ id, name: id, grantId: id }} onNavigate={() => {}} />),
		);
	};
	try {
		await render(data, "legacy");
		expect(node.querySelector("strong")?.textContent).toBe("—");
		expect(node.textContent).toContain("并发总数未知");
		await render(
			{
				...data,
				trainGate: { active: 0, queued: 0, unmatchedActive: 0 },
				trains: [{ ...data.trains[0]!, status: "passed", ended: now }],
			},
			"idle",
		);
		expect(node.querySelector("strong")?.textContent).toBe("0");
		expect(node.textContent).toContain("最近完结列车");
		expect(node.textContent).toContain("暂无全量测试");
		await render(
			{
				...data,
				incomplete: true,
				trainIncomplete: true,
				trainGate: { active: 2, queued: 0, unmatchedActive: 1 },
				trains: [{ ...data.trains[0]!, status: "stalled", gateState: "active" }],
			},
			"partial",
		);
		expect(node.querySelector("strong")?.textContent).toBe("已识别 2*");
		expect(node.textContent).toContain("未匹配到在途记录");
		expect(node.textContent).toContain("可能停滞");
		expect(node.textContent).toContain("占槽中");
		expect(node.textContent).toContain("部分列车记录不可用");
	} finally {
		act(() => root.unmount());
	}
});

it("全量测试默认收起，刷新保持展开，未关联与已关联但无法打开分别保留可辨识信息", async () => {
	const node = document.createElement("div");
	const root = createRoot(node);
	const run: DeviceActivity["tests"][number] = {
		runId: "a".repeat(32),
		suite: "root",
		stage: "root-tests",
		since: now,
		pool: "heavy-test",
		position: null,
		task: { workspaceId: "missing", taskId: "123", title: "原任务", createdAt: 100 },
	};
	const activity: DeviceActivity = {
		...data,
		active: 1,
		queued: 1,
		tests: [{ ...run, position: 2, task: null, runId: "b".repeat(32) }, run],
	};
	read.mockClear().mockResolvedValue({ status: "available", data: activity });
	vi.useFakeTimers();
	try {
		await act(async () => root.render(<TestAndTrainDetails onNavigate={() => {}} />));
		const toggle = node.querySelector("button")!;
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.textContent).toContain("1 运行 · 1 排队");
		expect(node.textContent).not.toContain("原任务");
		await act(async () => toggle.click());
		expect(read).toHaveBeenCalledTimes(1);
		read.mockResolvedValue({ status: "available", data: { ...activity, sampledAt: now + 10000 } });
		await act(async () => vi.advanceTimersByTime(10000));
		expect(read).toHaveBeenCalledTimes(2);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(node.textContent).toContain("123 原任务 · 暂不可打开（尚未匹配到项目）");
		expect(node.textContent).not.toContain("missing");
		expect(node.textContent?.indexOf("原任务")).toBeLessThan(node.textContent?.indexOf("排队 #2") ?? 0);
		expect(node.textContent).toContain("未关联任务 · bbbbbbbb");
		expect(node.textContent).toContain("10 秒");
		expect(Array.from(node.querySelectorAll("button")).some((b) => b.textContent?.includes("原任务"))).toBe(false);
		await act(async () => toggle.click());
		expect(node.textContent).not.toContain("原任务");
	} finally {
		act(() => root.unmount());
		vi.useRealTimers();
	}
});

it("对比面板不把旧端当零，明确标注未匹配占槽、停滞及无在途记录的排队", async () => {
	const node = document.createElement("div");
	const root = createRoot(node);
	const device = { id: "dev", grantId: "grant", name: "对端" };
	const render = async (activity: DeviceActivity) => {
		read.mockResolvedValue({ status: "available", data: activity });
		await act(async () =>
			root.render(
				<>
					<DeviceComparison
						devices={[{ ...device, refreshAt: activity.sampledAt }]}
						selected="dev"
						onSelect={() => {}}
					/>
					<TestAndTrainDetails device={{ ...device, refreshAt: activity.sampledAt }} onNavigate={() => {}} />
				</>,
			),
		);
		return node.querySelector("button")?.getAttribute("aria-description");
	};
	try {
		expect(await render(data)).toContain("高负载并发 —");
		expect(
			await render({
				...data,
				sampledAt: now + 1,
				incomplete: true,
				trainGate: { active: 1, queued: 0, unmatchedActive: 1 },
				trains: [],
			}),
		).toMatch(/已识别 1\*.*1 趟占槽未匹配/);
		expect(
			await render({
				...data,
				sampledAt: now + 2,
				trainGate: { active: 0, queued: 1, unmatchedActive: 0 },
				trains: [{ ...data.trains[0]!, status: "stalled" }],
			}),
		).toContain("可能停滞 · 排队未匹配");
		const warnings = node.querySelectorAll("button[aria-pressed] .text-status-orange");
		expect(Array.from(warnings).some((row) => row.textContent?.includes("可能停滞"))).toBe(true);
		expect(
			await render({
				...data,
				sampledAt: now + 3,
				trainGate: { active: 0, queued: 1, unmatchedActive: 0 },
				trains: [{ ...data.trains[0]!, status: "passed", ended: now }],
			}),
		).toContain("1 趟排队未匹配");
		expect(node.textContent).toContain("1 趟列车等待资源，其中 1 趟未匹配到在途记录");
		expect(node.querySelector("section h3:last-of-type")?.textContent).toBe("最近完结列车");
	} finally {
		act(() => root.unmount());
	}
});
