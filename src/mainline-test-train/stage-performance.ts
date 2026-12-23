import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readDarwinPhysicalFootprintBytesForProcessIds } from "../diagnostics/darwin-process-physical-footprint-low-frequency-sampler";

const measure = z.number().finite().nonnegative();
const failureKind = z.enum(["test_timeout", "hook_timeout", "assertion", "other"]);
export const moduleMetrics = z.object({
	file: z.string(),
	setupMs: measure.nullable(),
	environmentMs: measure.nullable(),
	prepareMs: measure.nullable(),
	collectMs: measure.nullable(),
	durationMs: measure.nullable(),
	passed: measure,
	failed: measure,
	skipped: measure,
	suiteFailure: failureKind.optional(),
	executedIds: z.array(z.string()).optional(),
	failedCases: z
		.array(
			z.object({
				id: z.string(),
				name: z.string(),
				durationMs: measure.nullable().optional(),
				timeoutMs: measure.nullable().optional(),
				kind: failureKind.optional(),
			}),
		)
		.optional(),
	slowest: z.array(z.object({ name: z.string(), durationMs: measure })),
});
export const stageMetrics = z.object({
	stage: z.string(),
	environmentDrift: z.boolean().optional(),
	elapsedMs: measure,
	cpuSeconds: measure.nullable(),
	peakTreeRssKiB: measure.nullable(),
	peakSampledProcessFootprintBytes: measure.nullable().optional(),
	samples: measure,
	missed: measure,
	observedProcesses: measure.nullable(),
	files: z.array(moduleMetrics).nullable(),
});
export type StageMetrics = z.infer<typeof stageMetrics>;

// 只读取数值列，不持久化命令行。按父链归属，包括自行创建进程组的后代。
export function treeSample(text: string, root: number) {
	const children = new Map<number, number[]>();
	const rss = new Map<number, number>();
	for (const row of text.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(row);
		if (!match) continue;
		const pid = Number(match[1]);
		const parent = Number(match[2]);
		rss.set(pid, Number(match[3]));
		const siblings = children.get(parent) ?? [];
		siblings.push(pid);
		children.set(parent, siblings);
	}
	if (!rss.has(root)) return null;
	const pids = new Set([root]);
	let rssKiB = 0;
	for (const pid of pids) {
		rssKiB += rss.get(pid) ?? 0;
		for (const child of children.get(pid) ?? []) pids.add(child);
	}
	return { rssKiB, pids, largestPid: [...pids].reduce((a, b) => ((rss.get(b) ?? 0) > (rss.get(a) ?? 0) ? b : a)) };
}

export function readCpuSeconds(text: string) {
	const value = (key: string) => new RegExp(`^${key}\\s+([0-9]+(?:[.,][0-9]+)?)\\s*$`, "mu").exec(text)?.[1];
	const user = value("user");
	const sys = value("sys");
	return user && sys ? Number(user.replace(",", ".")) + Number(sys.replace(",", ".")) : null;
}

function readMeasurement<T>(read: () => T) {
	try {
		return read();
	} catch {
		return null;
	}
}

// bash 的内建 time 计入被回收的子进程。前台命令执行期间 TERM trap 延迟到其退出，
// 让原有按 PID/启动时刻核验的进程组监督者在宽限期内仍可识别组长。命令及参数只通过位置参数传递。
const stageTimer = `trap 'exit 143' TERM
output=$1
shift
TIMEFORMAT='user %3U
sys %3S'
{ time "$@" 2>&3 3>&-; } 3>&2 2>"$output"`;

// macOS time 的子进程计账包含已回收的短命子进程。ps 只给出同一时刻的 RSS 和观测进程数量下界。
export function measureStage(stage: string, argv: readonly string[], target: StageMetrics[], reportPath?: string) {
	const started = performance.now();
	const directory =
		process.platform === "darwin" && existsSync("/bin/bash")
			? readMeasurement(() => mkdtempSync(join(tmpdir(), "kanban-stage-")))
			: null;
	const output = directory ? join(directory, "usage") : null;
	const observer = new AbortController();
	const observed = new Set<number>();
	let peak: number | null = null;
	let physicalPeak: number | null = null;
	let samples = 0;
	let missed = 0;
	let pending = false;
	let closed = false;
	let firstSample: NodeJS.Timeout | undefined;
	let timer: NodeJS.Timeout | undefined;
	return {
		argv: output
			? ["/bin/bash", "--noprofile", "--norc", "-p", "-c", stageTimer, "kanban-stage", output, ...argv]
			: argv,
		start(pid: number) {
			if (!output) return;
			const sample = () => {
				if (pending) {
					missed++;
					return;
				}
				pending = true;
				execFile(
					"/bin/ps",
					["-axo", "pid=,ppid=,rss="],
					{ signal: observer.signal, timeout: 3000, maxBuffer: 4 * 1024 * 1024 },
					(error, stdout) => {
						pending = false;
						if (closed) return;
						const result = error ? null : treeSample(stdout, pid);
						if (!result || result.pids.size < 2) {
							missed++;
							return;
						}
						samples++;
						if (samples % 30 === 2) {
							void readDarwinPhysicalFootprintBytesForProcessIds([result.largestPid], observer.signal).then(
								(values) => {
									const bytes = values.get(result.largestPid);
									if (!closed && bytes !== undefined) physicalPeak = Math.max(physicalPeak ?? 0, bytes);
								},
							);
						}
						peak = Math.max(peak ?? 0, result.rssKiB);
						for (const child of result.pids) if (child !== pid) observed.add(child);
					},
				);
			};
			firstSample = setTimeout(sample, 120);
			firstSample.unref();
			timer = setInterval(sample, 2000);
			timer.unref();
		},
		finish() {
			if (closed) return;
			closed = true;
			observer.abort();
			clearTimeout(firstSample);
			clearInterval(timer);
			const cpuSeconds = output ? readMeasurement(() => readCpuSeconds(readFileSync(output, "utf8"))) : null;
			if (directory) readMeasurement(() => rmSync(directory, { recursive: true, force: true }));
			const files = reportPath
				? readMeasurement(() =>
						z.array(moduleMetrics).parse(JSON.parse(readFileSync(`${reportPath}.metrics`, "utf8"))),
					)
				: null;
			target.push({
				stage,
				elapsedMs: Math.round(performance.now() - started),
				cpuSeconds,
				peakTreeRssKiB: peak,
				peakSampledProcessFootprintBytes: physicalPeak,
				samples,
				missed,
				observedProcesses: samples ? observed.size : null,
				files,
			});
		},
	};
}
