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
