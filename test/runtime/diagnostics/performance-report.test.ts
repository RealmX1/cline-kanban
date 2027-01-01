import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { measureCodexTurn } from "../../../src/agent-conversation/codex-turn-performance";
import { performanceReport, renderPerformanceReport } from "../../../src/diagnostics/performance-report";
import {
	recordLatency,
	startPerformanceWindows,
	takePerformanceWindow,
} from "../../../src/diagnostics/performance-window";
import {
	appendDiagnosticEventToRotatingJsonlJournal,
	DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR,
	waitForPendingDiagnosticEventJournalWrites,
} from "../../../src/diagnostics/rotating-jsonl-diagnostic-event-journal";
import { createTempDir } from "../../utilities/temp-dir";

const until = Date.parse("2026-11-01T01:00:00Z");
const span = 3600000;
const query = { until, span, compare: true, groupByWorkload: true };
const boot = "2026-10-31T15:00:00Z";
const loop = "event-loop-delay-window-sample";
const self = "kanban-runtime-process-self-resource-sample";
function sample(minutes: number) {
	return {
		journalWriterProcessId: 10,
		journalWriterProcessStartedAtIso: boot,
		recordedAtIso: new Date(until - minutes * 60000).toISOString(),
		p99Ms: 90,
		maxMs: 1200,
		overWarnThreshold: true,
	};
}
describe("local performance evidence", () => {
	let tmp: ReturnType<typeof createTempDir>;
	let stop: () => void;
	function segment(ch: string, day: string, rows: unknown[]) {
		const dir = join(tmp.path, ch);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${day}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	}
	beforeEach(() => {
		tmp = createTempDir("kanban-perf-");
		vi.stubEnv(DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR, tmp.path);
		stop = startPerformanceWindows();
	});
	afterEach(async () => {
		await waitForPendingDiagnosticEventJournalWrites();
		stop();
		vi.unstubAllEnvs();
		tmp.cleanup();
	});

	it("partitions by process lifetime, excludes upper boundary, prunes UTC shards and accepts legacy and delayed writes", () => {
		segment(loop, "2026-10-29", [sample(10)]);
		segment(loop, "2026-11-01", [
			sample(30),
			sample(60),
			sample(0),
			sample(90),
			{ ...sample(1), journalWriterProcessStartedAtIso: "2026-11-01T00:15:00Z" },
			{ p99Ms: 4 },
		]);
		writeFileSync(join(tmp.path, `${loop}.jsonl`), `${JSON.stringify(sample(10))}\n{`);
		const report = performanceReport(query);
		expect(report.queryCost).toMatchObject({ filesSkipped: 1, filesRead: 2, malformed: 2 });
		expect(report.groups).toHaveLength(2);
		expect(report.groups[0]).toMatchObject({
			workload: "unknown",
			current: { eventLoop: { windows: 3, stalled: 3 } },
			previous: { eventLoop: { windows: 1 } },
		});
		expect(report.groups[0]?.candidates).toHaveLength(1);
		expect(report.groups[1]?.previous?.eventLoop).toBeNull();
		expect(renderPerformanceReport(report)).toContain("待查");
	});

	it("groups using preceding samples, skips gaps and compares like workloads", () => {
		segment(
			self,
			"2026-11-01",
			[10, 15, 25].map((n) => ({
				...sample(n),
				residentSetSizeBytes: 123,
				liveSessionWithOsProcessCount: 4,
				cumulativeUserCpuTimeSeconds: 100 - n,
				cumulativeSystemCpuTimeSeconds: 1,
				cumulativeGitChildProcessCount: 100 - n,
			})),
		);
		segment(loop, "2026-11-01", [sample(14), sample(1)]);
		const report = performanceReport(query);
		expect(report.groups.find((x) => x.workload === "1-5")?.current).toMatchObject({
			eventLoop: { windows: 1 },
			runtime: { samples: 3, cpuSeconds: 5, measuredSeconds: 300, gitStarts: 5 },
		});
		expect(report.groups.find((x) => x.workload === "unknown")?.current.eventLoop?.windows).toBe(1);
	});
	it("ignores historical, reasoning, duplicate and mismatched native events, counts real zeros", () => {
		const turn = measureCodexTurn();
		turn.observe("item/agentMessage/delta", { turnId: "old", delta: "secret" });
		turn.observe("item/reasoning/summaryTextDelta", { turnId: "current", delta: "secret" });
		const call = { turnId: "current", item: { id: "x", type: "commandExecution", durationMs: 0 } };
		turn.observe("item/completed", call);
		turn.observe("turn/completed", { turn: { id: "current" } });
		turn.accepted("current");
		turn.observe("item/completed", call);
		turn.finish("completed");
		recordLatency("codexTool", undefined);
		segment(loop, "2026-11-01", [{ ...sample(2), performanceWindow: takePerformanceWindow() }]);
		const report = performanceReport({ ...query, metric: "delivery" });
		expect(report.groups[0]?.current.latency).toMatchObject({
			codexTool: { n: 1, maxMs: 0, missing: 1 },

			codexTurn: { n: 1 },
		});
		expect(report.groups[0]?.current.latency.codexFirstMessage).toBeUndefined();
		expect(JSON.stringify(report)).not.toContain("secret");
		expect(takePerformanceWindow()?.latency).toEqual({});
	});
	it("separates queue samples across windows and records actual UTF8 byte volume without another timer", async () => {
		appendDiagnosticEventToRotatingJsonlJournal(loop, { text: "计量" });
		expect(takePerformanceWindow()).toMatchObject({ pending: 1, journalWrites: 0 });
		await waitForPendingDiagnosticEventJournalWrites();
		expect(takePerformanceWindow()).toMatchObject({
			pending: 0,
			journalWrites: 1,
			queueSamples: 1,
			journalBytes: expect.any(Number),
		});
		stop();
		expect(takePerformanceWindow()).toBeUndefined();
	});
	it("separates failed, stopped and successful turns even when events precede acknowledgement", () => {
		for (const status of ["interrupted", "failed", "completed"]) {
			const turn = measureCodexTurn();
			for (let i = 0; i < 6; i++) turn.observe("item/agentMessage/delta", { turnId: String(i), delta: "stale" });
			turn.observe("item/agentMessage/delta", { turnId: "real", delta: "text" });
			turn.observe("turn/completed", { turn: { id: "real" } });
			turn.accepted("real");
			turn.finish(status);
		}
		segment(loop, "2026-11-01", [{ ...sample(2), performanceWindow: takePerformanceWindow() }]);
		expect(performanceReport(query).groups[0]?.current.latency).toMatchObject({
			codexFirstMessage: { n: 1 },
			codexInterrupted: { n: 1 },
			codexTurn: { n: 1 },
			codexFailed: { n: 1 },
		});
	});
	it("screens comparable windows, keeps unsupported schemas unknown and reads only relevant channels", () => {
		segment(
			loop,
			"2026-11-01",
			Array.from({ length: 40 }, (_, i) => ({
				...sample(i < 20 ? 1 + i : 61 + i),
				p99Ms: i < 20 ? 90 : 40,
				performanceWindow: i === 0 ? { version: 42 } : undefined,
			})),
		);
		segment("daily-work-progress-collection-cost-window-sample", "2026-11-01", [
			{
				...sample(1),
				schemaVersion: "daily-work-progress-collection-cost-window/v1",
				windowDurationMs: 60000,
				stages: { statistics_read: {} },
			},
		]);
		segment(self, "2026-11-01", [sample(10)]);
		const q = { ...query, groupByWorkload: false };
		const observed = performanceReport({ ...q, metric: "delivery" });
		expect(observed.queryCost.filesRead).toBe(1);
		expect(observed.groups[0]?.change?.medianWindowP99Ms).toBe(50);
		expect(observed.groups[0]?.candidates.some((s) => s.includes("升高"))).toBe(true);
		expect(observed.groups[0]?.current.invalid).toBe(1);
		expect(performanceReport({ ...q, metric: "collection" }).groups[0]?.current).toMatchObject({
			invalid: 1,
			collection: null,
		});
	});
	it("uses v2 submitted bytes, highlights Git pressure and rejects mixed hubs", () => {
		const op = {
			totalSerializedPayloadBytes: 100,
			webSocketSubmittedApplicationPayloadBytes: 30,
			stages: { payload_utf8_byte_measurement: { totalDurationMs: 2 } },
		};
		const rows = [1, 2, 3].map((i) => ({
			...sample(i),
			runtimeStateHubInstanceId: "a",
			schemaVersion: "runtime-state-broadcast-cost-window/v2",
			observedWindowDurationMs: 60000,
			operations: { projects_updated: op, workspace_state_updated: op, initial_snapshot: op },
			processGitQueueWait: { metadata: { maximumDurationMs: 5100 } },
		}));
		const ch = "runtime-state-broadcast-cost-window-sample";
		segment(ch, "2026-11-01", rows);
		expect(performanceReport(query).groups[0]).toMatchObject({
			current: { broadcast: { submittedBytes: 270, backgroundGitOver5s: 3 } },
			signals: { metadataQueue: true },
		});
		segment(ch, "2026-11-01.2", [{ ...rows[0], runtimeStateHubInstanceId: "b" }]);
		expect(performanceReport(query).groups[0]?.current.broadcast).toBeNull();
	});
	it("counts broken workload context, keeps missing pending unknown and prunes segments beyond the next day", () => {
		segment(self, "2026-11-01", [sample(2)]);
		segment(loop, "2026-11-04", [sample(2)]);
		segment(loop, "2026-11-01", [
			{
				...sample(1),
				performanceWindow: { ...takePerformanceWindow(), pending: undefined, queueSamples: 0, queueTotalMs: 10 },
			},
		]);
		const combined = performanceReport({ ...query, groupByWorkload: false });
		expect(combined.groups).toHaveLength(1);
		expect(combined.groups[0]).toMatchObject({
			workload: "all",
			current: { invalid: 3, journal: { peakWindowEndPending: null, queueMeanMs: null } },
		});
		expect(combined.queryCost.filesSkipped).toBe(1);
		expect(performanceReport({ ...query, metric: "delivery" }).groups[0]).toMatchObject({
			workload: "unknown",
			current: { invalid: 3 },
		});
	});
	it("reports empty input without inventing measurements", () => {
		expect(performanceReport(query).groups).toEqual([]);
	});
});
