// 仅页面内存，供 DevTools / Playwright 读汇总。无 URL、任务标识、输入或逐条记录。
const measuredOperations = new Set([
	"taskEditorCreation.submit",
	"taskEditorCreation.getStatus",
	"taskEditorCreation.listForTask",
	"workspace.allocateTaskIdForNewWebUiTaskCard",
	"workspace.persistNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart",
	"terminal.inputToNextOutput",
	"terminal.outputToParsed",
	"runtime.stopTaskSession",
	"runtime.sendTaskChatMessage",
	"runtime.sendTaskSessionInput",
	"workspace.getState",
]);
const boundsMs = [10, 50, 100, 250, 500, 1000, 2000, 5000, 10000, 30000];
let visibilityEpoch = 0;
const observations = new Map<string, { count: number; errors: number; maxMs: number; buckets: number[] }>();
export function browserPerformanceSnapshot() {
	return {
		boundsMs: boundsMs.slice(),
		operations: Object.fromEntries(
			Array.from(observations, ([name, row]) => [name, { ...row, buckets: row.buckets.slice() }]),
		),
	};
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
	document.addEventListener("visibilitychange", () => {
		visibilityEpoch++;
	});
	Object.assign(window, { readKanbanPerformance: browserPerformanceSnapshot });
}

export function startBrowserMeasurement(name: string) {
	if (
		typeof document === "undefined" ||
		document.hidden ||
		(!measuredOperations.has(name) && name !== "initialSnapshot" && name !== "reconnectSnapshot")
	)
		return;
	const epoch = visibilityEpoch;
	const start = performance.now();
	let ended = false;
	return (failed = false) => {
		if (ended || epoch !== visibilityEpoch || document.hidden) return;
		ended = true;
		const ms = performance.now() - start;
		const key = failed ? `${name}.failed` : name;
		const row = observations.get(key) ?? {
			count: 0,
			errors: 0,
			maxMs: 0,
			buckets: Array<number>(boundsMs.length + 1).fill(0),
		};
		row.count++;
		if (failed) row.errors++;
		row.maxMs = Math.max(row.maxMs, ms);
		const i = boundsMs.findIndex((bound) => ms <= bound);
		const slot = i < 0 ? boundsMs.length : i;
		row.buckets[slot] = (row.buckets[slot] ?? 0) + 1;
		observations.set(key, row);
	};
}
