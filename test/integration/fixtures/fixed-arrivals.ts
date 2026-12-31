// 定时发起批次，上一批是否完成不改变下一批的计划。上限防止被测端挂起时压垮宿主。
export async function fixedArrivals(rate: number, durationMs: number, run: (index: number) => Promise<void>) {
	if (!Number.isInteger(rate) || rate < 1 || rate > 100) throw new Error("每秒批次必须为 1–100 的整数");
	const planned = Math.ceil((durationMs * rate) / 1000);
	const start = performance.now();
	const period = 1000 / rate;
	let dropped = 0;
	let peakInFlight = 0;
	let maxStartLagMs = 0;
	const pending = new Set<Promise<void>>();
	const errors: unknown[] = [];
	for (let i = 0; i < planned; i++) {
		const due = start + i * period;
		const delay = due - performance.now();
		if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(delay)));
		const lag = performance.now() - due;
		if (pending.size >= 8 || lag >= period) {
			dropped++;
			continue;
		}
		maxStartLagMs = Math.max(maxStartLagMs, lag);
		const task = run(i).catch((error) => {
			errors.push(error);
		});
		pending.add(task);
		peakInFlight = Math.max(peakInFlight, pending.size);
		void task.then(() => pending.delete(task));
	}
	const remaining = start + durationMs - performance.now();
	if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(remaining)));
	const pendingAtEnd = pending.size;
	await Promise.all(pending);
	if (errors.length) throw new AggregateError(errors, "固定到达率实验有批次失败");
	if (dropped === planned) throw new Error("没有发出有效批次");
	return { rate, planned, started: planned - dropped, dropped, peakInFlight, pendingAtEnd, maxStartLagMs };
}
