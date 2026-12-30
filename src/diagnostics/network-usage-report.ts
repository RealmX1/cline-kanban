import { z } from "zod";
import type { Layer, NetworkRow, NetworkWindow } from "./network-usage";

const nonnegative = z.number().finite().nonnegative();
const label = z.string().transform((x) => (/^[\w./:@-]{0,256}$/.test(x) ? x : "(unknown)"));
const schema = z.object({
	schemaVersion: z.literal(1),
	uiConnected: z.boolean().optional(),
	start: nonnegative,
	end: nonnegative,
	samples: nonnegative,
	samplingMs: nonnegative,
	dropped: nonnegative,
	sampler: z.enum(["unsupported", "missing", "partial", "active"]),
	rows: z
		.array(
			z.object({
				layer: z.enum(["socket", "application", "transport"]),
				feature: label,
				source: label,
				task: label,
				peer: label,
				route: label,
				received: nonnegative,
				sent: nonnegative,
				count: nonnegative,
				failed: nonnegative,
				maxBytes: nonnegative,
				originalBytes: nonnegative,
				compressedBytes: nonnegative,
			}),
		)
		.max(272),
	journalWriterProcessId: nonnegative,
	journalWriterProcessStartedAtIso: z.string(),
});
function effectiveStart(w: NetworkWindow) {
	return Math.max(w.start, w.end - Math.max(60000, w.samples * 5000));
}
export function networkWindows(records: unknown[]) {
	const windows: NetworkWindow[] = [];
	const seen = new Set<string>();
	let skipped = 0;
	for (const item of records) {
		const parsed = schema.safeParse(item);
		if (!parsed.success || parsed.data.start >= parsed.data.end) {
			skipped++;
			continue;
		}
		const v = parsed.data,
			key = [v.journalWriterProcessId, v.journalWriterProcessStartedAtIso, v.start, v.end].join(":");
		if (seen.has(key)) {
			skipped++;
			continue;
		}
		seen.add(key);
		windows.push(v);
	}
	return { windows: windows.sort((a, b) => effectiveStart(a) - effectiveStart(b)), skipped };
}
export const networkGroups = ["feature", "peer", "source", "route", "task"] as const;
type Group = (typeof networkGroups)[number];
function external(r: NetworkRow) {
	return r.layer === "transport" && ["vpn", "external", "tunnel", "proxy"].includes(r.route);
}
// 时间交集按比例估算跨界窗口。多进程同时运行时字节相加，分母只取墙钟并集。
function summarize(windows: NetworkWindow[], from: number, to: number, group: Group) {
	let duration = 0,
		last = from,
		transportMs = 0,
		lastTransport = from,
		samplingMs = 0,
		dropped = 0,
		partial = 0;
	const groups = new Map<
		string,
		{
			layer: Layer;
			key: string;
			received: number;
			sent: number;
			bytes: number;
			count: number;
			failed: number;
			maxBytes: number;
			originalBytes: number;
			compressedBytes: number;
		}
	>();
	let idleBytes = 0,
		idleMs = 0,
		sampleCount = 0;
	let lastIdle = from;
	const rates: number[] = [];
	const timeline = new Map<number, number>();
	let received = 0,
		sent = 0,
		unknown = 0,
		loopback = 0;
	const bucket = to - from > 86400000 ? 86400000 : 3600000;
	for (const w of windows) {
		const observedStart = effectiveStart(w);
		const start = Math.max(observedStart, from),
			end = Math.min(w.end, to);
		if (start >= end) continue;
		const ratio = (end - start) / (w.end - observedStart);
		duration += Math.max(0, end - Math.max(last, start));
		last = Math.max(last, end);
		if (w.sampler !== "active") partial++;
		const usable = w.samples > 0;
		if (usable) {
			transportMs += Math.max(0, end - Math.max(lastTransport, start));
			lastTransport = Math.max(lastTransport, end);
		}
		samplingMs += w.samplingMs * ratio;
		dropped += w.dropped;
		let bytes = 0;
		for (const row of w.rows) {
			if (external(row)) {
				if (!usable) continue;
				received += row.received * ratio;
				sent += row.sent * ratio;
				bytes += (row.received + row.sent) * ratio;
			} else if (row.layer === "transport") {
				if (row.route === "loopback") loopback += (row.received + row.sent) * ratio;
				else unknown += (row.received + row.sent) * ratio;
				continue;
			}
			const key = row[group] || "(unassigned)",
				id = row.layer + ":" + key;
			let a = groups.get(id);
			if (!a) {
				a = {
					layer: row.layer,
					key,
					received: 0,
					sent: 0,
					bytes: 0,
					count: 0,
					failed: 0,
					maxBytes: 0,
					originalBytes: 0,
					compressedBytes: 0,
				};
				groups.set(id, a);
			}
			for (const field of ["received", "sent", "count", "failed", "originalBytes", "compressedBytes"] as const)
				a[field] += row[field] * ratio;
			a.bytes = a.received + a.sent;
			a.maxBytes = Math.max(a.maxBytes, row.maxBytes);
		}
		if (usable) {
			sampleCount += w.samples * ratio;
			if (w.uiConnected === false) {
				idleBytes += bytes;
				idleMs += Math.max(0, end - Math.max(lastIdle, start));
				lastIdle = Math.max(lastIdle, end);
			}
			if (w.end - w.start >= 5000) rates.push((bytes * 1000) / (end - start));
			for (let i = Math.floor(start / bucket) * bucket; i < end; i += bucket) {
				timeline.set(
					i,
					(timeline.get(i) ?? 0) + (bytes * (Math.min(end, i + bucket) - Math.max(i, start))) / (end - start),
				);
			}
		}
	}
	rates.sort((a, b) => a - b);
	const bytesPerSecond = transportMs ? ((received + sent) * 1000) / transportMs : null;
	const totals = { socket: 0, application: 0, transport: 0 };
	for (const g of groups.values()) totals[g.layer] += g.bytes;
	return {
		from,
		to,
		duration,
		transportMs,
		sampleCount,
		idleBytes,
		idleMs,
		idleBytesPerSecond: idleMs ? (1000 * idleBytes) / idleMs : null,
		partial,
		dropped,
		samplingMs,
		unknown,
		loopback,
		received,
		sent,
		bytesPerSecond,
		p95: rates[Math.ceil(rates.length * 0.95) - 1] ?? null,
		peak: rates.at(-1) ?? null,
		projectedGBPerDay: bytesPerSecond === null ? null : bytesPerSecond * 0.0000864,
		projectedGBPer30Days: bytesPerSecond === null ? null : bytesPerSecond * 0.002592,
		timeline: [...timeline].map(([start, bytes]) => ({ start, bytes })),
		groups: [...groups.values()]
			.sort((a, b) => b.bytes - a.bytes)
			.map((row) => ({
				...row,
				share: totals[row.layer] ? row.bytes / totals[row.layer] : null,
				meanBytes: row.count ? row.bytes / row.count : null,
				compressionSavings: row.originalBytes ? 1 - row.compressedBytes / row.originalBytes : null,
			})),
	};
}
export function networkReport(records: unknown[], now: number, span: number, group: Group, compare: boolean) {
	const { windows, skipped } = networkWindows(records);
	const current = summarize(windows, now - span, now, group);
	const previous = compare ? summarize(windows, now - 2 * span, now - span, group) : null;
	const recent = (ms: number) => summarize(windows, now - ms, now, group).bytesPerSecond;
	const growth = previous
		? [
				...current.groups,
				...previous.groups
					.filter((g) => !current.groups.some((p) => g.layer === p.layer && g.key === p.key))
					.map((g) => ({ ...g, bytes: 0 })),
			]
				.flatMap((g) => {
					const prior = previous.groups.find((p) => p.key === g.key && p.layer === g.layer);
					const a = g.layer === "transport" ? current.transportMs : current.duration,
						b = g.layer === "transport" ? previous.transportMs : previous.duration;
					return a && b
						? [
								{
									layer: g.layer,
									key: g.key,
									changeBytesPerSecond: 1000 * (g.bytes / a - (prior?.bytes ?? 0) / b),
								},
							]
						: [];
				})
				.sort((a, b) => b.changeBytesPerSecond - a.changeBytesPerSecond)
		: [];
	const last = windows
		.filter((w) => w.end <= now && w.samples > 0 && w.end - w.start >= 5000)
		.sort((a, b) => a.end - b.end)
		.at(-1);
	return {
		group,
		skipped,
		current,
		previous,
		growth,
		latest:
			last && now - last.end < 120000
				? recent(Math.min(now - last.start, Math.max(60000, last.samples * 5000) + now - last.end))
				: null,
		fiveMinutes: recent(300000),
		hour: recent(3600000),
		sameTimeYesterday: compare
			? summarize(windows, now - 86400000 - Math.min(span, 86400000), now - 86400000, group).bytesPerSecond
			: null,
		warnings: [
			"外联估算含代理和隧道，排除普通回环与未知。短连接可能漏采，不能用作账单。",
			"三个层次分别统计，不可相加。缺样不补零，跨界窗口按时长折算。",
		],
	};
}
export function renderNetworkReport(report: ReturnType<typeof networkReport>) {
	const { current: c } = report;
	const rate = (x: number | null) => (x === null ? "无数据" : (x * 0.0036).toFixed(2));
	const mb = (n: number) => (n / 1e6).toFixed(3);
	const lines = [
		"看板网络使用 · 外联估算（MB/h）",
		`均值 ${rate(c.bytesPerSecond)}   最新 ${rate(report.latest)}   5 分钟 ${rate(report.fiveMinutes)}   小时 ${rate(report.hour)}   窗口 P95 ${rate(c.p95)}   峰值 ${rate(c.peak)}`,
		`收 ${mb(c.received)} MB   发 ${mb(c.sent)} MB   回环 ${mb(c.loopback)} MB   未知 ${mb(c.unknown)} MB`,
		`等速外推 ${c.projectedGBPerDay?.toFixed(2) ?? "—"} GB/日，${c.projectedGBPer30Days?.toFixed(2) ?? "—"} GB/30日`,
		`无本机页面 WS 时的外联 ${rate(c.idleBytesPerSecond)} MB/h   样本 ${Math.round(c.sampleCount)}`,
		`日志覆盖 ${((100 * c.duration) / (c.to - c.from)).toFixed(1)}%   有系统样本 ${((100 * c.transportMs) / (c.to - c.from)).toFixed(1)}%   降级窗口 ${c.partial}   超限或无效 ${c.dropped}   跳过 ${report.skipped}   解析 ${Math.round(c.samplingMs)} ms`,
	];
	if (report.previous)
		lines.push(
			`上期 ${rate(report.previous.bytesPerSecond)} MB/h   昨日同期（最多24小时） ${rate(report.sameTimeYesterday)} MB/h`,
		);
	if (c.timeline.length)
		lines.push(
			"外联趋势（UTC，MB） " +
				c.timeline.map((t) => new Date(t.start).toISOString().slice(5, 13) + " " + mb(t.bytes)).join(" | "),
		);
	for (const layer of ["transport", "socket", "application"] as const) {
		lines.push(
			`\n${layer} · 按 ${report.group} 排序（${layer === "transport" ? "仅外联" : "含回环"}）    收 MB    发 MB    次数/失败   层内占比   平均 B    最大 B    压缩节省`,
		);
		for (const row of c.groups.filter((g) => g.layer === layer).slice(0, 15))
			lines.push(
				`${row.key}    ${mb(row.received)}    ${mb(row.sent)}    ${Math.round(row.count)}/${Math.round(row.failed)}    ${row.share === null ? "—" : (row.share * 100).toFixed(1) + "%"}    ${row.meanBytes?.toFixed(0) ?? "—"}    ${row.maxBytes}    ${row.compressionSavings === null ? "—" : (100 * row.compressionSavings).toFixed(1) + "%"}`,
			);
		const counted = c.groups
			.filter((g) => g.layer === layer && g.count && g.bytes === 0)
			.sort((a, b) => b.count - a.count)
			.slice(0, 8);
		if (counted.length) lines.push("仅次数 " + counted.map((g) => g.key + " " + Math.round(g.count)).join("   "));
		const rising = report.growth.filter((g) => g.layer === layer && g.changeBytesPerSecond > 0).slice(0, 5);
		if (rising.length)
			lines.push("增长 MB/h   " + rising.map((g) => g.key + " +" + rate(g.changeBytesPerSecond)).join("   "));
	}
	return [...lines, ...report.warnings, ""].join("\n");
}
