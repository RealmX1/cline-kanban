import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useTaskEstimatedCostSync } from "@/hooks/use-task-estimated-cost-sync";
import { readTaskEstimatedCostBatch } from "@/runtime/daily-work-progress-statistics-query";
import {
	getRequestedExtraTaskEstimatedCostWorkspaceIds as getSnapshot,
	requestExtraTaskEstimatedCostWorkspace as requestWorkspace,
	resetTaskEstimatedCostStore,
	setTaskEstimatedCostWindowPreference,
} from "@/stores/task-estimated-cost-store";

vi.mock("@/runtime/daily-work-progress-statistics-query", () => ({
	readTaskEstimatedCostBatch: vi.fn(),
}));

describe("useTaskEstimatedCostSync", () => {
	afterEach(() => {
		resetTaskEstimatedCostStore();
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	it("keeps the same snapshot until the set of extra workspaces changes", () => {
		const empty = getSnapshot();
		expect(getSnapshot()).toBe(empty);
		requestWorkspace("peer~remote");
		expect(getSnapshot()).toBe(empty);

		requestWorkspace("b");
		const first = getSnapshot();
		requestWorkspace("b");
		expect(getSnapshot()).toBe(first);
		requestWorkspace("a");
		expect(getSnapshot()).toEqual(["a", "b"]);
		expect(first).toEqual(["b"]);
		expect(empty).toEqual([]);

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
			pricingSnapshotAsOfDate: "2026-12-10",
			items: [],
		});
		function Harness() {
			useTaskEstimatedCostSync(["local"]);
			return null;
		}

		const root = createRoot(document.createElement("div"));
		try {
			await act(async () => root.render(<Harness />));
			expect(readTaskEstimatedCostBatch).toHaveBeenCalledTimes(1);
			await act(async () => requestWorkspace("extra"));
			expect(readTaskEstimatedCostBatch).toHaveBeenLastCalledWith({
				workspaceIds: ["extra", "local"],
				recentWindowMinutes: 60,
			});
			await act(async () => requestWorkspace("extra"));
			expect(readTaskEstimatedCostBatch).toHaveBeenCalledTimes(2);
			await act(async () => resetTaskEstimatedCostStore());
			expect(readTaskEstimatedCostBatch).toHaveBeenCalledTimes(3);
			await act(async () => setTaskEstimatedCostWindowPreference(15));
			expect(readTaskEstimatedCostBatch).toHaveBeenCalledTimes(4);
			expect(readTaskEstimatedCostBatch).toHaveBeenLastCalledWith({
				workspaceIds: ["local"],
				recentWindowMinutes: 15,
			});
			await act(async () => resetTaskEstimatedCostStore());
			expect(readTaskEstimatedCostBatch).toHaveBeenCalledTimes(5);
			expect(readTaskEstimatedCostBatch).toHaveBeenLastCalledWith({
				workspaceIds: ["local"],
				recentWindowMinutes: 60,
			});
			await act(async () => resetTaskEstimatedCostStore());
			expect(readTaskEstimatedCostBatch).toHaveBeenCalledTimes(5);
		} finally {
			act(() => root.unmount());
		}
	});
});
