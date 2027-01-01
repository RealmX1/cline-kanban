// 显式选定同机器、同负载的一对独立观察窗口。只读，不依据告警自动执行动作。
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const [beforePath, afterPath, load, beforeWriter, afterWriter] = process.argv.slice(2);
assert(beforePath && afterPath && load, "请传入前、后报告路径及负载档位，可追加两份报告各自的 writer");
function read(path, writer) {
	const report = JSON.parse(readFileSync(path, "utf8"));
	assert(
		report.version === 1 && report.metric === "overview" && report.until > report.since,
		"请使用 performance --group-by workload --json 的完整报告",
	);
	const selected = report.groups.filter(
		(g) => g.workload === load && (!writer || g.writer === writer) && g.current.eventLoop,
	);
	assert(!["all", "unknown"].includes(load) && selected.length === 1, "请指定唯一启动代，且使用已知会话负载");
	const group = selected[0];
	const x = group.current;
	const scanWarnings = report.queryCost.unreadable + report.queryCost.malformed + report.unbound;
	const missing =
		x.invalid +
		report.groups
			.filter((g) => g.writer === group.writer && g.workload === "unknown")
			.reduce((sum, g) => sum + g.current.invalid, 0);
	assert(group.signals, "需要包含绝对信号的新版报告");
	return {
		start: report.since,
		end: report.until,
		writer: group.writer,
		missing,
		signals: group.signals,
		scanWarnings,
		metrics: {
			windowP99Ms: x.eventLoop.medianWindowP99Ms,
			stallFraction: x.eventLoop.stalled / x.eventLoop.windows,
			cpuPercent: x.runtime?.singleCorePercent ?? null,
			readBytesPerMinute: x.collection?.readBytesPerMinute ?? null,
			submittedBytesPerMinute: x.broadcast?.submittedBytesPerMinute ?? null,
			hookP95Ms: x.hooks?.p95UptimeMs ?? null,
		},
		windows: x.eventLoop.windows,
	};
}
const a = read(beforePath, beforeWriter),
	b = read(afterPath, afterWriter);
assert(a.end <= b.start && a.end - a.start === b.end - b.start, "窗口须等长且不重叠");
const enoughSamples = !a.missing && !b.missing && Math.min(a.windows, b.windows) >= 20;
const comparable = enoughSamples && !a.scanWarnings && !b.scanWarnings;
const changes = {};
for (const [key, value] of Object.entries(a.metrics)) {
	const next = b.metrics[key];
	changes[key] = enoughSamples && Number.isFinite(value) && Number.isFinite(next) ? next - value : null;
}
const candidates = [...new Set([...Object.keys(a.signals), ...Object.keys(b.signals)])].flatMap((signal) => {
	const old = a.signals[signal];
	const recent = b.signals[signal];
	if (old === false && recent === false) return [];
	return [
		{
			signal,
			state:
				!comparable || typeof old !== "boolean" || typeof recent !== "boolean"
					? "unknown"
					: !recent
						? "not_observed"
						: old
							? "repeated"
							: "new",
		},
	];
});
process.stdout.write(JSON.stringify({ workload: load, before: a, after: b, changes, candidates, comparable }) + "\n");
