import {
	journalReadStats,
	type DiagnosticEventJournalRecord as Row,
	scanDiagnosticJournal,
} from "./diagnostic-event-journal-record-reader";
import {
	emptyLatency,
	type LatencyHistogram,
	type LatencyName,
	latencyBoundsMs,
	latencyNames,
} from "./performance-window";
import type { DiagnosticEventJournalChannel } from "./rotating-jsonl-diagnostic-event-journal";

const resources = "kanban-runtime-process-self-resource-sample";
const loop = "event-loop-delay-window-sample";
const broadcast = "runtime-state-broadcast-cost-window-sample";
const daily = "daily-work-progress-collection-cost-window-sample";
const hooks = "kanban-hook-cli-invocation-resource-usage";
const channels = [resources, loop, broadcast, daily, hooks] as const satisfies readonly DiagnosticEventJournalChannel[];
type Source = (typeof channels)[number];
export const performanceMetrics = [
	"event-loop-delay",
	"runtime",
	"broadcast",
	"collection",
	"overhead",
	"delivery",
] as const;
export type PerformanceMetric = (typeof performanceMetrics)[number];
export interface PerformanceQuery {
	until: number;
	span: number;
	compare: boolean;
	groupByWorkload: boolean;
	metric?: PerformanceMetric;
}
const explanations: Record<PerformanceMetric, string> = {
	"event-loop-delay":
		"按窗口结束时间观察事件循环，窗口 p99 中位数不能当作全段 p99。对照后台 Git 排队、存活会话与进程 CPU，复现时单独采 profile。",
	runtime: "仅比较同代相邻进程样本的 CPU 增量，长缺口跳过。RSS 取采样峰值，不能判定泄漏。",
	broadcast: "仅 v2，比较候选序列化字节与逐客户端提交的应用字节。后台排队记在出队时，不能推断前台等待或网络流量。",
	collection: "今日进展采集器记录的逻辑读取量。用固定语料分开重放历史回填与稳态，检查重复扫描和语义等价。",
	overhead: "区分查询进程自身、journal 写入、广播字节计量和 Hook CLI 发送前存活时长。需开关对照才能判断净增成本。",
	delivery: "仅实时新投递回执和 Codex App Server 已确认回合。首条正文与工具执行分开，直方图 p95 给出桶上界。",
};
function obj(value: unknown): Row {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}
function valid(n: unknown): n is number {
	return typeof n === "number" && Number.isFinite(n) && n >= 0;
}
function rounded(n: number) {
	return Math.round(n * 100) / 100;
}
function quantile(xs: number[], p: number) {
	if (!xs.length) return null;
	xs.sort((a, b) => a - b);
	return xs[Math.ceil(xs.length * p) - 1] ?? null;
}
function total(xs: number[]) {
	return xs.reduce((a, b) => a + b, 0);
}
function latencyReport(h: LatencyHistogram) {
	const n = total(h.buckets);
	let rank = Math.ceil(n * 0.95);
	const bucket = h.buckets.findIndex((count) => {
		rank -= count;
		return rank <= 0;
	});
	return { n, missing: h.missing, maxMs: h.maxMs, p95UpperMs: n ? (latencyBoundsMs[bucket] ?? h.maxMs) : null };
}
function newGroup() {
	return {
		p99: [] as number[],
		peakMs: 0,
		stalled: 0,
		warned: 0,
		observed: 0,
		journalBytes: 0,
		journalWrites: 0,
		writeErrors: 0,
		peakPending: 0,
		queueMaxMs: 0,
		queueTotalMs: 0,
		queueSamples: 0,
		peakWindowEndPending: null as number | null,
		rss: [] as number[],
		live: [] as number[],
		cpuSeconds: 0,
		measuredSeconds: 0,
		cpuIntervals: 0,
		gitStarts: 0,
		gitIntervals: 0,
		hub: null as string | null,
		mixedHubs: false,
		broadcasts: 0,
		broadcastMs: 0,
		candidateBytes: 0,
		submittedBytes: 0,
		measurementMs: 0,
		gitWindows: 0,
		gitSlow: 0,
		gitMaxMs: 0,
		collectionWindows: 0,
		collectionMs: 0,
		sessionRead: 0,
		statisticsRead: 0,
		hookMs: [] as number[],
		retries: 0,
		latency: {} as Partial<Record<LatencyName, LatencyHistogram>>,
		invalid: 0,
	};
}
type Group = ReturnType<typeof newGroup>;

function addWindow(g: Group, w: Row) {
	if (w.version !== 1) {
		g.invalid++;
		return;
	}
	const { journalBytes, journalWrites, writeErrors, peakPending, queueMaxMs } = w;
	if (
		!valid(journalBytes) ||
		!valid(journalWrites) ||
		!valid(writeErrors) ||
		!valid(peakPending) ||
		!valid(queueMaxMs)
	) {
		g.invalid++;
		return;
	}
	g.observed++;
	if (
		valid(w.queueTotalMs) &&
		valid(w.queueSamples) &&
		Number.isSafeInteger(w.queueSamples) &&
		(w.queueSamples > 0 || w.queueTotalMs === 0)
	) {
		g.queueTotalMs += w.queueTotalMs;
		g.queueSamples += w.queueSamples;
	} else g.invalid++;
	if (valid(w.pending) && Number.isSafeInteger(w.pending))
		g.peakWindowEndPending = Math.max(g.peakWindowEndPending ?? 0, w.pending);
	else g.invalid++;
	g.journalBytes += journalBytes;
	g.journalWrites += journalWrites;
	g.writeErrors += writeErrors;
	g.peakPending = Math.max(g.peakPending, peakPending);
	g.queueMaxMs = Math.max(g.queueMaxMs, queueMaxMs);
	for (const name of latencyNames) {
		const source = obj(w.latency)[name];
		if (source === undefined) continue;
		const { buckets, missing, maxMs } = obj(source);
		if (
			!Array.isArray(buckets) ||
			buckets.length !== latencyBoundsMs.length + 1 ||
			!buckets.every((x) => valid(x) && Number.isSafeInteger(x)) ||
			!valid(missing) ||
			!(valid(maxMs) || maxMs === null)
		) {
			g.invalid++;
			continue;
		}
		g.latency[name] ??= emptyLatency();
		const h = g.latency[name];
		h.missing += missing;
		if (valid(maxMs)) h.maxMs = Math.max(h.maxMs ?? 0, maxMs);
		h.buckets = h.buckets.map((n, i) => n + buckets[i]);
	}
}

function addBroadcast(g: Group, row: Row) {
	if (
		row.schemaVersion !== "runtime-state-broadcast-cost-window/v2" ||
		!valid(row.observedWindowDurationMs) ||
		!row.observedWindowDurationMs
	) {
		g.invalid++;
		return;
	}
	const ops = ["projects_updated", "workspace_state_updated", "initial_snapshot"].map((k) =>
		obj(obj(row.operations)[k]),
	);
	const bytes = ops.map((o) => o.totalSerializedPayloadBytes);
	const submitted = ops.map((o) => o.webSocketSubmittedApplicationPayloadBytes);
	const costs = ops.map((o) => obj(obj(o.stages).payload_utf8_byte_measurement).totalDurationMs);
	if (!bytes.every(valid) || !submitted.every(valid) || !costs.every(valid)) {
		g.invalid++;
		return;
	}
	if (typeof row.runtimeStateHubInstanceId !== "string") {
		g.invalid++;
		return;
	}
	if (g.hub !== null && row.runtimeStateHubInstanceId !== g.hub) {
		g.mixedHubs = true;
		g.invalid++;
		return;
	}
	g.hub = row.runtimeStateHubInstanceId;
	g.broadcasts++;
	g.broadcastMs += row.observedWindowDurationMs;
	g.candidateBytes += total(bytes);
	g.submittedBytes += total(submitted);
	g.measurementMs += total(costs);
	const max = obj(obj(row.processGitQueueWait).metadata).maximumDurationMs;
	if (valid(max)) {
		g.gitWindows++;
		g.gitSlow += Number(max >= 5000);
		g.gitMaxMs = Math.max(g.gitMaxMs, max);
	}
}
function addSample(g: Group, ch: Source, row: Row) {
	switch (ch) {
		case loop:
			if (!valid(row.p99Ms) || !valid(row.maxMs) || typeof row.overWarnThreshold !== "boolean") {
				g.invalid++;
				break;
			}
			g.p99.push(row.p99Ms);
			g.peakMs = Math.max(g.peakMs, row.maxMs);
			g.stalled += Number(row.maxMs >= 1000);
			g.warned += Number(row.overWarnThreshold);
			if (row.performanceWindow !== undefined) addWindow(g, obj(row.performanceWindow));
			break;
		case broadcast:
			addBroadcast(g, row);
			break;
		case daily: {
			const stages = obj(row.stages);
			const a = stages.workspace_sessions_read === undefined ? 0 : obj(stages.workspace_sessions_read).readBytes;
			const b = stages.statistics_read === undefined ? 0 : obj(stages.statistics_read).readBytes;
			if (
				row.schemaVersion !== "daily-work-progress-collection-cost-window/v1" ||
				!valid(row.windowDurationMs) ||
				!row.windowDurationMs ||
				row.stages !== stages ||
				!valid(a) ||
				!valid(b)
			) {
				g.invalid++;
				break;
			}
			g.collectionWindows++;
			g.collectionMs += row.windowDurationMs;
			g.sessionRead += a;
			g.statisticsRead += b;
			break;
		}
		case hooks:
			if (!valid(row.hookCliProcessUptimeMs)) {
				g.invalid++;
				break;
			}
			g.hookMs.push(row.hookCliProcessUptimeMs);
			if (valid(row.hookIngestDeliveryAttempt) && row.hookIngestDeliveryAttempt > 1) g.retries++;
			break;
	}
}

function summarize(g: Group) {
	const minutes = g.broadcastMs / 60000;
	const collectionMinutes = g.collectionMs / 60000;
	return {
		invalid: g.invalid,
		eventLoop: g.p99.length
			? {
					windows: g.p99.length,
					warned: g.warned,
					stalled: g.stalled,
					medianWindowP99Ms: quantile(g.p99, 0.5),
					peakMs: g.peakMs,
				}
			: null,
		runtime: g.rss.length
			? {
					samples: g.rss.length,
					peakRssBytes: quantile(g.rss, 1),
					medianLiveSessions: quantile(g.live, 0.5),
					cpuIntervals: g.cpuIntervals,
					measuredSeconds: rounded(g.measuredSeconds),
					cpuSeconds: g.cpuIntervals ? rounded(g.cpuSeconds) : null,
					singleCorePercent: g.measuredSeconds ? rounded((100 * g.cpuSeconds) / g.measuredSeconds) : null,
					gitStarts: g.gitIntervals ? g.gitStarts : null,
					gitIntervals: g.gitIntervals,
				}
			: null,
		broadcast:
			!g.mixedHubs && g.broadcasts
				? {
						windows: g.broadcasts,
						minutes: rounded(minutes),
						candidateBytes: g.candidateBytes,
						submittedBytes: g.submittedBytes,
						submittedBytesPerMinute: rounded(g.submittedBytes / minutes),
						byteMeasurementMs: rounded(g.measurementMs),
						gitWindows: g.gitWindows,
						backgroundGitOver5s: g.gitWindows ? g.gitSlow : null,
						backgroundGitMaxMs: g.gitWindows ? rounded(g.gitMaxMs) : null,
					}
				: null,
		collection: g.collectionWindows
			? {
					windows: g.collectionWindows,
					minutes: rounded(collectionMinutes),
					sessionReadBytes: g.sessionRead,
					statisticsReadBytes: g.statisticsRead,
					readBytesPerMinute: rounded((g.sessionRead + g.statisticsRead) / collectionMinutes),
				}
			: null,
		journal: g.observed
			? {
					windows: g.observed,
					writes: g.journalWrites,
					bytes: g.journalBytes,
					peakPending: g.peakPending,
					queueMaxMs: rounded(g.queueMaxMs),
					queueMeanMs: g.queueSamples ? rounded(g.queueTotalMs / g.queueSamples) : null,
					peakWindowEndPending: g.peakWindowEndPending,
					errors: g.writeErrors,
				}
			: null,
		hooks: g.hookMs.length
			? { records: g.hookMs.length, retried: g.retries, p95UptimeMs: quantile(g.hookMs, 0.95) }
			: null,
		latency: Object.fromEntries(Object.entries(g.latency).map(([k, v]) => [k, latencyReport(v)])),
	};
}
type Summary = ReturnType<typeof summarize>;
interface ResourcePoint {
	time: number;
	live: number;
	rss: number;
	cpu: number;
	git: unknown;
}
function point(row: Row, time: number): ResourcePoint | null {
	const {
		residentSetSizeBytes: rss,
		liveSessionWithOsProcessCount: live,
		cumulativeSystemCpuTimeSeconds: sys,
		cumulativeUserCpuTimeSeconds: user,
		cumulativeGitChildProcessCount: git,
	} = row;
	return valid(rss) && valid(live) && valid(sys) && valid(user) ? { time, live, rss, cpu: sys + user, git } : null;
}
function workload(p: ResourcePoint | undefined, time: number) {
	if (!p || time - p.time > 360000) return "unknown";
	return p.live === 0 ? "idle" : p.live <= 5 ? "1-5" : p.live <= 15 ? "6-15" : "16+";
}
function groupAt(points: ResourcePoint[], at: number) {
	let i = 0,
		hi = points.length;
	while (i < hi) {
		const mid = (i + hi) >>> 1;
		if ((points[mid]?.time ?? Infinity) <= at) i = mid + 1;
		else hi = mid;
	}
	return workload(points[i - 1], at);
}
function findings(now: Summary, previous: Summary | null) {
	const flags: string[] = [];
	const e = now.eventLoop;
	const before = previous?.eventLoop;
	if (e && e.stalled >= 3) flags.push("反复出现秒级事件循环延迟，检查同步阶段和进程派生");
	if ((now.broadcast?.backgroundGitOver5s ?? 0) >= 3) flags.push("后台 Git 多窗排队超过或达到 5 秒，复核元数据新鲜度");
	if (now.journal?.errors) flags.push("诊断写链发生错误，检查数据缺口");
	if (
		e &&
		before &&
		e.windows >= 20 &&
		before.windows >= 20 &&
		e.medianWindowP99Ms !== null &&
		before.medianWindowP99Ms !== null &&
		e.medianWindowP99Ms > before.medianWindowP99Ms * 1.2 + 10
	)
		flags.push("事件循环窗口 p99 中位数升高，核实负载和版本后再归因");
	return flags;
}
function delta(a: number | null | undefined, b: number | null | undefined) {
	return valid(a) && valid(b) ? rounded(a - b) : null;
}
function compare(now: Summary, baseline: Summary) {
	return {
		medianWindowP99Ms: delta(now.eventLoop?.medianWindowP99Ms, baseline.eventLoop?.medianWindowP99Ms),
		singleCorePercentagePoints: delta(now.runtime?.singleCorePercent, baseline.runtime?.singleCorePercent),
		submittedBytesPerMinute: delta(
			now.broadcast?.submittedBytesPerMinute,
			baseline.broadcast?.submittedBytesPerMinute,
		),
		readBytesPerMinute: delta(now.collection?.readBytesPerMinute, baseline.collection?.readBytesPerMinute),
	};
}

export function performanceReport(q: PerformanceQuery) {
	const start = performance.now(),
		cpu = process.cpuUsage();
	const since = q.until - q.span,
		from = q.compare ? since - q.span : since;
	const stats = journalReadStats();
	const coverage: Partial<
		Record<Source, { current: number; previous: number; first: number | null; last: number | null }>
	> = {};
	const writers = new Map<string, ResourcePoint[]>();
	const groups = new Map<string, { writer: string; load: string; current: Group; previous: Group }>();
	let unbound = 0;
	function target(writer: string, load: string, time: number) {
		const key = `${writer}/${load}`;
		let pair = groups.get(key);
		if (!pair) {
			pair = { writer, load, current: newGroup(), previous: newGroup() };
			groups.set(key, pair);
		}
		return time >= since ? pair.current : pair.previous;
	}
	const wanted: Record<PerformanceMetric, Source[]> = {
		"event-loop-delay": [resources, loop, broadcast],
		runtime: [resources],
		broadcast: [broadcast],
		collection: [daily],
		overhead: [loop, daily, broadcast, hooks],
		delivery: [loop],
	};
	for (const ch of channels) {
		const contextOnly = q.metric !== undefined && !wanted[q.metric].includes(ch);
		if (contextOnly && !(ch === resources && q.groupByWorkload)) continue;
		const counter = {
			current: 0,
			previous: 0,
			first: null as number | null,
			last: null as number | null,
		};
		coverage[ch] = counter;
		for (const row of scanDiagnosticJournal(ch, from - (ch === resources ? 360000 : 0), stats, q.until)) {
			const at = Date.parse(String(row.recordedAtIso));
			if (at >= q.until) continue;
			const id = row.journalWriterProcessId;
			const boot = row.journalWriterProcessStartedAtIso;
			if (!valid(id) || typeof boot !== "string" || !Number.isFinite(Date.parse(boot))) {
				unbound++;
				continue;
			}
			const writer = `${String(id)}@${new Date(boot).toISOString()}`;
			if (at >= from) {
				if (at >= since) counter.current++;
				else counter.previous++;
				counter.first = Math.min(counter.first ?? at, at);
				counter.last = Math.max(counter.last ?? at, at);
			}
			if (ch === resources) {
				const sample = point(row, at);
				if (!sample) {
					if (at >= from) target(writer, q.groupByWorkload ? "unknown" : "all", at).invalid++;
					continue;
				}
				const points = writers.get(writer) ?? [];
				points.push(sample);
				writers.set(writer, points);
				continue;
			}
			const load = q.groupByWorkload ? groupAt(writers.get(writer) ?? [], at) : "all";
			addSample(target(writer, load, at), ch, row);
		}
		if (ch === resources) {
			for (const [writer, points] of writers) {
				points.sort((a, b) => a.time - b.time);
				if (contextOnly) continue;
				for (const [index, p] of points.entries()) {
					if (p.time < from) continue;
					const load = q.groupByWorkload ? workload(p, p.time) : "all";
					const g = target(writer, load, p.time);
					g.rss.push(p.rss);
					g.live.push(p.live);
					const prev = points[index - 1];
					if (
						!prev ||
						prev.time < (p.time >= since ? since : from) ||
						prev.time >= p.time ||
						p.time - prev.time > 360000 ||
						(q.groupByWorkload && workload(prev, prev.time) !== load)
					)
						continue;
					if (p.cpu >= prev.cpu) {
						g.cpuIntervals++;
						g.cpuSeconds += p.cpu - prev.cpu;
						g.measuredSeconds += (p.time - prev.time) / 1000;
					}
					if (valid(prev.git) && valid(p.git) && p.git >= prev.git) {
						g.gitIntervals++;
						g.gitStarts += p.git - prev.git;
					}
				}
			}
		}
	}
	const results = Array.from(groups.values(), (pair) => {
		const current = summarize(pair.current);
		const previous = q.compare ? summarize(pair.previous) : null;
		return {
			writer: pair.writer,
			workload: pair.load,
			current,
			previous,
			change: previous ? compare(current, previous) : null,
			candidates: findings(current, previous),
			signals: {
				eventLoopStalls: current.eventLoop ? current.eventLoop.stalled >= 3 : null,
				metadataQueue: current.broadcast?.gitWindows ? (current.broadcast.backgroundGitOver5s ?? 0) >= 3 : null,
				journalErrors: current.journal ? current.journal.errors > 0 : null,
			},
		};
	});
	const usage = process.cpuUsage(cpu);
	return {
		version: 1,
		since,
		until: q.until,
		baselineStart: q.compare ? from : null,
		metric: q.metric ?? "overview",
		interpretation: q.metric
			? explanations[q.metric]
			: "每个进程启动代独立计算。候选仅供调查，负载与覆盖变化可导致差异。空值表示没有足够数据。",
		coverage,
		unbound,
		groups: results,
		queryCost: {
			...stats,
			cpuMs: rounded((usage.user + usage.system) / 1000),
			elapsedMs: rounded(performance.now() - start),
		},
	};
}
export function renderPerformanceReport(report: ReturnType<typeof performanceReport>) {
	const lines = [
		`${new Date(report.since).toISOString()} → ${new Date(report.until).toISOString()}`,
		report.interpretation,
	];
	for (const row of report.groups) {
		lines.push("", `${row.writer} · ${row.workload}`);
		for (const [key, value] of Object.entries(row.current)) {
			if (value !== null && typeof value === "object" && Object.keys(value).length)
				lines.push(`  ${key} ${JSON.stringify(value)}`);
		}
		if (row.change) lines.push(`  相比上一时段的变化 ${JSON.stringify(row.change)}`);
		if (row.current.invalid) lines.push(`  无效或版本不符 ${row.current.invalid}`);
		for (const suggestion of row.candidates) lines.push(`  待查 · ${suggestion}`);
	}
	if (!report.groups.length) lines.push("未找到可归属的性能记录");
	lines.push(
		`覆盖 ${JSON.stringify(report.coverage)}，无法归属 ${report.unbound}`,
		`查询成本 ${JSON.stringify(report.queryCost)}`,
	);
	return `${lines.join("\n")}\n`;
}
