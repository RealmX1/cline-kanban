import { expect, it } from "vitest";
import { browserPerformanceSnapshot, startBrowserMeasurement } from "./browser-performance";

it("reports only foreground allowlisted operations once without recording identity", () => {
	expect(startBrowserMeasurement("secret")).toBeUndefined();
	const op = "runtime.stopTaskSession";
	const finish = startBrowserMeasurement(op);
	finish?.(true);
	finish?.();
	const interrupted = startBrowserMeasurement(op);
	document.dispatchEvent(new Event("visibilitychange"));
	interrupted?.();
	const copy = browserPerformanceSnapshot();
	expect(copy.operations["runtime.stopTaskSession.failed"]).toMatchObject({ count: 1, errors: 1 });
	expect(copy.operations["runtime.stopTaskSession.failed"]?.buckets.reduce((a, b) => a + b, 0)).toBe(1);
	copy.operations["runtime.stopTaskSession.failed"]?.buckets.fill(0);
	expect(
		browserPerformanceSnapshot().operations["runtime.stopTaskSession.failed"]?.buckets.reduce((a, b) => a + b, 0),
	).toBe(1);
});

it("分别统计分配任务 ID、受理、状态查询和批量落卡", () => {
	for (const path of [
		"workspace.allocateTaskIdForNewWebUiTaskCard",
		"taskEditorCreation.submit",
		"taskEditorCreation.getStatus",
		"taskEditorCreation.listForTask",
		"workspace.persistNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart",
	]) {
		startBrowserMeasurement(path)?.();
		expect(browserPerformanceSnapshot().operations[path]?.count).toBe(1);
	}
});
