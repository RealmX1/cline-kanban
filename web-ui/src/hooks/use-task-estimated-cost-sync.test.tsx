import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useTaskEstimatedCostSync } from "@/hooks/use-task-estimated-cost-sync";
import { observeDailyWorkProgressStatisticsUpdated } from "@/runtime/daily-work-progress-statistics-invalidation-events";
import { readTaskEstimatedCostBatch } from "@/runtime/daily-work-progress-statistics-query";
import type { RuntimeTaskEstimatedCostSummary } from "@/runtime/types";
import {
	getRequestedExtraTaskEstimatedCostWorkspaceIds as getSnapshot,
	replaceTaskEstimatedCostSummaries,
	replaceTaskEstimatedCostSummariesForScope,
	resetTaskEstimatedCostStore,
	retainExtraTaskEstimatedCostWorkspace as retainWorkspace,
	setTaskEstimatedCostWindowPreference,
	useTaskEstimatedCostSummaryValue,
} from "@/stores/task-estimated-cost-store";

vi.mock("@/runtime/daily-work-progress-statistics-query", () => ({
	readTaskEstimatedCostBatch: vi.fn(),
}));

function makeSummary(
	workspaceId: string,
	taskId: string,
	totalEstimatedCostUsd: number,
): RuntimeTaskEstimatedCostSummary {
	return {
		workspaceId,
		taskId,
		taskIncarnationCreatedAtEpochMs: 1_000,
		scope: "direct_managed_sessions",
		pricingSnapshotAsOfDate: "2026-12-16",
		generatedAtEpochMs: 2_000,
		recentWindowMinutes: 60,
		totalEstimatedCostUsd,
		recentWindowEstimatedCostUsd: 0.5,
		totalRequestCount: 2,
		recentWindowRequestCount: 1,
		lastUsageObservedAtEpochMs: 1_900,
		costBoundKind: "exact_catalog_estimate",
		coverage: {
			directManagedSessionCount: 1,
			coveredSessionCount: 1,
			totalTokens: 10_000,
			recentWindowTokens: 2_000,
			unpricedTokens: 0,
			recentWindowUnpricedTokens: 0,
			unpricedModelIds: [],
			unsupportedAgentIds: [],
			missingTranscriptSessionCount: 0,
			unreadableTranscriptSessionCount: 0,
			oversizedLinesSkipped: 0,
			isBackfillPending: false,
		},
	};
}

describe("useTaskEstimatedCostSync", () => {
	afterEach(() => {
		resetTaskEstimatedCostStore();
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	it("manages extra workspaces with reference counting (including qualified peer workspaces)", () => {
		const empty = getSnapshot();
		expect(getSnapshot()).toBe(empty);
		const releasePeer1 = retainWorkspace("peer~remote");
		const withPeer = getSnapshot();
		expect(withPeer).toEqual(["peer~remote"]);
		const releasePeer2 = retainWorkspace("peer~remote");
		expect(getSnapshot()).toBe(withPeer);

		const releaseB = retainWorkspace("b");
		const first = getSnapshot();
		const releaseA = retainWorkspace("a");
		expect(getSnapshot()).toEqual(["a", "b", "peer~remote"]);
		expect(first).toEqual(["b", "peer~remote"]);
		expect(empty).toEqual([]);

		// 释放第一份引用时，peer~remote 仍被第二份引用持有；全部释放后移除。
		releasePeer1();
		expect(getSnapshot()).toEqual(["a", "b", "peer~remote"]);
		releasePeer2();
		expect(getSnapshot()).toEqual(["a", "b"]);
		// 幂等重复释放不误减。
		releasePeer2();
		expect(getSnapshot()).toEqual(["a", "b"]);

		releaseA();
		releaseB();
		expect(getSnapshot()).toEqual([]);

		resetTaskEstimatedCostStore();
		const cleared = getSnapshot();
		expect(cleared).toEqual([]);
		resetTaskEstimatedCostStore();
		expect(getSnapshot()).toBe(cleared);
	});

	it("mounts the root subscription and refetches when its scope or window changes", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.stubGlobal("localStorage", { setItem: vi.fn() });
		vi.mocked(readTaskEstimatedCostBatch).mockResolvedValue({
			status: "ready",
			unavailableReason: null,
			generatedAtEpochMs: 1,
			recentWindowMinutes: 60,
			pricingSnapshotAsOfDate: "2026-12-16",
			items: [],
		});
		let renderCount = 0;
		function Harness() {
			renderCount += 1;
			useTaskEstimatedCostSync(["local"]);
			return null;
		}

		const root = createRoot(document.createElement("div"));
		try {
			await act(async () => root.render(<Harness />));
			expect(renderCount).toBe(1);
			expect(readTaskEstimatedCostBatch).toHaveBeenCalledTimes(1);
			let releaseExtra = () => {};
			await act(async () => {
				releaseExtra = retainWorkspace("extra");
			});
			// FR3：主可见项目排在前面，且额外项目订阅不触发根组件重渲染。
			expect(renderCount).toBe(1);
			expect(readTaskEstimatedCostBatch).toHaveBeenLastCalledWith({
				workspaceIds: ["local", "extra"],
				recentWindowMinutes: 60,
			});
			await act(async () => releaseExtra());
			expect(renderCount).toBe(1);
			expect(readTaskEstimatedCostBatch).toHaveBeenLastCalledWith({
				workspaceIds: ["local"],
				recentWindowMinutes: 60,
			});
			await act(async () => setTaskEstimatedCostWindowPreference(15));
			expect(readTaskEstimatedCostBatch).toHaveBeenLastCalledWith({
				workspaceIds: ["local"],
				recentWindowMinutes: 15,
			});
			await act(async () => resetTaskEstimatedCostStore());
			expect(readTaskEstimatedCostBatch).toHaveBeenLastCalledWith({
				workspaceIds: ["local"],
				recentWindowMinutes: 60,
			});
		} finally {
			act(() => root.unmount());
		}
	});

	it("RVF F2/F7: preserves transiently unavailable peer cache, clears explicitly disabled peer cache, skips empty scope, and ignores local broadcasts for pure-remote scope", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.stubGlobal("localStorage", { setItem: vi.fn() });

		// 1) 多源部分降级：保留瞬断 peerA 缓存，清除显式 disabled peerB 缓存，更新本机缓存。
		replaceTaskEstimatedCostSummaries([
			makeSummary("local", "l1", 1),
			makeSummary("peerA~repo", "a1", 10),
			makeSummary("peerB~repo", "b1", 20),
		]);
		replaceTaskEstimatedCostSummariesForScope(undefined, [makeSummary("local", "l1", 2)], {
			preservedUnavailablePeerInstanceIds: ["peerA"],
			clearedPeerInstanceIds: ["peerB"],
		});

		const observed: Array<number | null> = [];
		function Reader({ workspaceId, taskId }: { workspaceId: string; taskId: string }) {
			const value = useTaskEstimatedCostSummaryValue(workspaceId, taskId);
			observed.push(value?.totalEstimatedCostUsd ?? null);
			return null;
		}
		const checkRoot = createRoot(document.createElement("div"));
		try {
			act(() =>
				checkRoot.render(
					<>
						<Reader workspaceId="local" taskId="l1" />
						<Reader workspaceId="peerA~repo" taskId="a1" />
						<Reader workspaceId="peerB~repo" taskId="b1" />
					</>,
				),
			);
			expect(observed).toEqual([2, 10, null]);
		} finally {
			act(() => checkRoot.unmount());
		}

		// 2) 空单项目视图（visibleWorkspaceIds = []）不发请求。
		vi.mocked(readTaskEstimatedCostBatch).mockClear();
		function EmptyScopeHarness() {
			useTaskEstimatedCostSync([]);
			return null;
		}
		const emptyRoot = createRoot(document.createElement("div"));
		try {
			await act(async () => emptyRoot.render(<EmptyScopeHarness />));
			expect(readTaskEstimatedCostBatch).not.toHaveBeenCalled();
		} finally {
			act(() => emptyRoot.unmount());
		}

		// 3) 纯远端单项目视图：忽略本机 tokenUsageGeneration 广播，且收到 clearedPeerInstanceIds 时清掉该对端旧缓存。
		vi.mocked(readTaskEstimatedCostBatch).mockResolvedValue({
			status: "unavailable",
			unavailableReason: "所属实例已关闭估算成本统计",
			generatedAtEpochMs: 3_000,
			recentWindowMinutes: 60,
			pricingSnapshotAsOfDate: "2026-12-16",
			items: [],
			clearedPeerInstanceIds: ["peerA"],
		});
		function PeerOnlyHarness() {
			useTaskEstimatedCostSync(["peerA~repo"]);
			return null;
		}
		const peerRoot = createRoot(document.createElement("div"));
		try {
			await act(async () => peerRoot.render(<PeerOnlyHarness />));
			expect(readTaskEstimatedCostBatch).toHaveBeenCalledTimes(1);
			await act(async () => {
				observeDailyWorkProgressStatisticsUpdated(false, ["token_usage"]);
			});
			// 纯远端视图不因本机用量广播重拉。
			expect(readTaskEstimatedCostBatch).toHaveBeenCalledTimes(1);
		} finally {
			act(() => peerRoot.unmount());
		}

		// 验证 peerA~repo 已被 clearedPeerInstanceIds 清理，而 local 仍保留。
		const afterClear: Array<number | null> = [];
		function AfterReader({ workspaceId, taskId }: { workspaceId: string; taskId: string }) {
			const value = useTaskEstimatedCostSummaryValue(workspaceId, taskId);
			afterClear.push(value?.totalEstimatedCostUsd ?? null);
			return null;
		}
		const afterRoot = createRoot(document.createElement("div"));
		try {
			act(() =>
				afterRoot.render(
					<>
						<AfterReader workspaceId="local" taskId="l1" />
						<AfterReader workspaceId="peerA~repo" taskId="a1" />
					</>,
				),
			);
			expect(afterClear).toEqual([2, null]);
		} finally {
			act(() => afterRoot.unmount());
		}

		// 4) FR4：单项目本机 disabled 仅清理本机缓存，不误清远端对端缓存。
		replaceTaskEstimatedCostSummaries([makeSummary("local", "l1", 2), makeSummary("peerA~repo", "a1", 15)]);
		vi.mocked(readTaskEstimatedCostBatch).mockResolvedValue({
			status: "disabled",
			unavailableReason: "本机已关闭",
			generatedAtEpochMs: 4_000,
			recentWindowMinutes: 60,
			pricingSnapshotAsOfDate: "2026-12-16",
			items: [],
		});
		function LocalDisabledHarness() {
			useTaskEstimatedCostSync(["local"]);
			return null;
		}
		const localDisabledRoot = createRoot(document.createElement("div"));
		try {
			await act(async () => localDisabledRoot.render(<LocalDisabledHarness />));
		} finally {
			act(() => localDisabledRoot.unmount());
		}
		const afterLocalDisabled: Array<number | null> = [];
		function LocalDisabledReader({ workspaceId, taskId }: { workspaceId: string; taskId: string }) {
			const value = useTaskEstimatedCostSummaryValue(workspaceId, taskId);
			afterLocalDisabled.push(value?.totalEstimatedCostUsd ?? null);
			return null;
		}
		const verifyRoot = createRoot(document.createElement("div"));
		try {
			act(() =>
				verifyRoot.render(
					<>
						<LocalDisabledReader workspaceId="local" taskId="l1" />
						<LocalDisabledReader workspaceId="peerA~repo" taskId="a1" />
					</>,
				),
			);
			expect(afterLocalDisabled).toEqual([null, 15]);
		} finally {
			act(() => verifyRoot.unmount());
		}
	});
});
