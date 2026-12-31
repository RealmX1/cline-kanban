// 复用事件循环窗口，内存随指标种类有界。不保留任务、会话、工具名或文本。
export const latencyBoundsMs = [10, 50, 100, 250, 500, 1000, 2000, 5000, 10000, 30000, 60000, 300000] as const;
export const latencyNames = [
	"codexAccept",
	"codexFirstMessage",
	"codexTurn",
	"codexInterrupted",
	"codexFailed",
	"codexTool",
	"deliveryConfirmed",
	"deliveryFailed",
] as const;
export type LatencyName = (typeof latencyNames)[number];
export interface LatencyHistogram {
	buckets: number[];
	missing: number;
	maxMs: number | null;
}
export function emptyLatency(): LatencyHistogram {
	return { buckets: Array<number>(latencyBoundsMs.length + 1).fill(0), missing: 0, maxMs: null };
}
function newWindow() {
	return {
		version: 1 as const,
		journalWrites: 0,
		journalBytes: 0,
		queueSamples: 0,
		queueTotalMs: 0,
		queueMaxMs: 0,
		peakPending: 0,
		writeErrors: 0,
		latency: {} as Partial<Record<LatencyName, LatencyHistogram>>,
	};
}
let windowSample: ReturnType<typeof newWindow> | undefined;
let pending = 0;
let activeMonitors = 0;
export function performanceWindowsEnabled() {
	return windowSample !== undefined;
}
export function startPerformanceWindows() {
	activeMonitors++;
	windowSample ??= newWindow();
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		if (--activeMonitors === 0) windowSample = undefined;
	};
}
export function takePerformanceWindow() {
	if (!windowSample) return undefined;
	const previous = windowSample;
	windowSample = newWindow();
	windowSample.peakPending = pending;
	return { ...previous, pending };
}
export function recordLatency(name: LatencyName, ms: unknown) {
	if (!windowSample) return;
	windowSample.latency[name] ??= emptyLatency();
	const sample = windowSample.latency[name];
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
		sample.missing++;
		return;
	}
	const i = latencyBoundsMs.findIndex((upper) => ms <= upper);
	const slot = i < 0 ? latencyBoundsMs.length : i;
	sample.buckets[slot] = (sample.buckets[slot] ?? 0) + 1;
	sample.maxMs = Math.max(sample.maxMs ?? 0, ms);
}
export function journalQueued() {
	if (!windowSample) return;
	windowSample.peakPending = Math.max(windowSample.peakPending, ++pending);
	return performance.now();
}
export function journalDequeued(start: number | undefined) {
	if (start === undefined) return;
	pending--;
	if (!windowSample) return;
	const wait = performance.now() - start;
	windowSample.queueSamples++;
	windowSample.queueTotalMs += wait;
	windowSample.queueMaxMs = Math.max(windowSample.queueMaxMs, wait);
}
export function journalWritten(bytes: number) {
	if (!windowSample) return;
	windowSample.journalWrites++;
	windowSample.journalBytes += bytes;
}
export function journalError() {
	if (windowSample) windowSample.writeErrors++;
}
