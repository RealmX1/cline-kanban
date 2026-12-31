import { expect, it, vi } from "vitest";
import { fixedArrivals } from "../../integration/fixtures/fixed-arrivals";

it("keeps the arrival clock independent of completion and reports rejected load", async () => {
	vi.useFakeTimers();
	try {
		const result = fixedArrivals(10, 1000, async () => new Promise<void>((resolve) => setTimeout(resolve, 2000)));
		await vi.runAllTimersAsync();
		expect(await result).toMatchObject({ planned: 10, started: 8, dropped: 2, peakInFlight: 8, pendingAtEnd: 8 });
	} finally {
		vi.useRealTimers();
	}
});
