import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { monitorAiTriageAndAttributionReportSchema } from "../src/mainline-test-train/mainline-failure-triage-and-attribution";
import { readMainlineTrainRunTelemetrySidecar } from "../src/mainline-test-train/mainline-test-train-telemetry-sidecar";
import {
	mainlineTrainRunRecordSchema,
	resolveMainlineTestTrainRepoStateDirectory,
} from "../src/mainline-test-train/mainline-test-train-watermark-store";
import { summarizeTrainShadow } from "../src/mainline-test-train/selection-shadow";
import { type StageMetrics, stageMetrics } from "../src/mainline-test-train/stage-performance";
import { type StabilityRun, summarizeStability } from "../src/mainline-test-train/train-stability";
import { resolveGitCommonDirectory } from "../src/validation-cache/shared-validation-receipt-store";
import { tryRunReadOnlyGit } from "../src/validation-cache/validation-cache-io";
import { readHostTestResourceWaitEvents } from "../test/utilities/host-test-resource-concurrency-gate";

function read(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

export function distribution(values: (number | null)[]) {
	const sorted = values.filter((v): v is number => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
	const n = sorted.length;
	if (!n) return { n, p50: null, p90: null };
	return {
		n,
		p50: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
		p90: sorted[Math.ceil(n * 0.9) - 1],
	};
}

export function summarizeResources(stages: StageMetrics[]) {
	return {
		cpuSeconds:
			stages.length && stages.every((s) => s.cpuSeconds !== null)
				? Number(stages.reduce((sum, s) => sum + (s.cpuSeconds ?? 0), 0).toFixed(2))
				: null,
		peakSampledProcessFootprintBytes: stages.some((s) => s.peakSampledProcessFootprintBytes != null)
			? Math.max(...stages.map((s) => s.peakSampledProcessFootprintBytes ?? 0))
			: null,
		peakTreeRssKiB: stages.some((s) => s.peakTreeRssKiB !== null)
			? Math.max(...stages.map((s) => s.peakTreeRssKiB ?? 0))
			: null,
	};
}

type SelectionResult = {
	runId: string;
	failureRecordedAt: string | null;
	selectionShadow: ReturnType<typeof summarizeTrainShadow>;
};

// 产品影响和不同文件是否同源不能从重试次数推出。已有人审结论时才合并跨文件事件；否则按首坏提交与归因文件去重。
const reviews = z.array(
	z.strictObject({
		commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),
		testFile: z.string().min(1),
		incident: z.string().trim().min(1).max(120),
		severity: z.enum(["info", "warning", "error", "critical"]),
	}),
);

export function summarizeControls(
	rows: SelectionResult[],
	reviewInput: unknown,
	committedAt: (sha: string) => number | null,
) {
	const review = reviews.safeParse(reviewInput);
	const usable = rows.flatMap(({ selectionShadow }) =>
		!selectionShadow || "unavailable" in selectionShadow ? [] : [selectionShadow],
	);
	const observations = rows.flatMap((row) => {
		const result = row.selectionShadow;
		if (!row.failureRecordedAt || !result || "unavailable" in result || !result.attributed) return [];
		const { commit, testFile, selected, category } = result.attributed;
		const matches = review.data?.filter((item) => item.commit === commit && item.testFile === testFile);
		const match = matches?.length === 1 ? matches[0] : null;
		const at = committedAt(commit);
		const elapsed = at === null ? null : Date.parse(row.failureRecordedAt) - at;
		return [
			{
				runId: row.runId,
				commit,
				testFile,
				selected,
				category,
				incident: match?.incident ?? null,
				severity: match?.severity ?? null,
				commitToRecordedFailureMs: elapsed !== null && Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
				diagnosisDelayMs: result.diagnosisDelayMs,
			},
		];
	});
	const groups = new Map<string, typeof observations>();
	for (const observation of observations) {
		const key = observation.incident
			? `review:${observation.incident}`
			: `${observation.commit}/${observation.testFile}`;
		const group = groups.get(key) ?? [];
		group.push(observation);
		groups.set(key, group);
	}
	const regressions = [...groups.values()].map((group) => ({
		incident: group[0].incident,
		severity: group.every((o) => o.severity === group[0].severity) ? group[0].severity : null,
		observations: group.length,
		missedRunIds: group.filter((o) => !o.selected).map((o) => o.runId),
		firstObservation: group[0],
	}));
	return {
		mode: "shadow_only",
		observedRuns: rows.length,
		plannedRuns: usable.length,
		unknownCoverage: usable.filter((r) => r.requiresReview.length || r.selectedNotObservedCount).length,
		outsideFailureRuns: usable.filter((r) => r.failingOutsideSelection?.length).length,
		unattributedDeterministicMissRuns: usable.filter((r) => r.unattributedOutsideSelection?.length).length,
		selectionMs: distribution(usable.map((r) => r.selectionMs)),
		selectionCpuMs: distribution(usable.map((r) => r.selectionCpuMs)),
		attributedRegressions: regressions.length,
		missedRegressions: regressions.filter((r) => r.missedRunIds.length).length,
		regressions,
	};
}

export async function trainProfile(gitCommonDirectory: string, limit: number, stateRootDirectory?: string) {
	const scope = { gitCommonDirectory, stateRootDirectory };
	const root = resolveMainlineTestTrainRepoStateDirectory(scope);
	const runs = join(root, "runs");
	const names = existsSync(runs)
		? readdirSync(runs)
				.filter((f) => /^train-\d+-[\da-f]+\.json$/u.test(f))
				.sort()
				.slice(-limit)
		: [];
	const results = [];
	const stabilityRuns: StabilityRun[] = [];
	const previous = new Map<string, string>();
	const cases = new Map<string, { file: string; name?: string; runs: number; failed: number }>();
	const isolation = new Map<string, { runs: number; failed: number }>();
	const slow = new Map<string, number[]>();
	let invalidRecords = 0;
	for (const name of names) {
		const record = mainlineTrainRunRecordSchema.safeParse(read(join(runs, name)));
		if (
			!record.success ||
			`${record.data.runId}.json` !== name ||
			record.data.gitCommonDirectory !== gitCommonDirectory
		) {
			invalidRecords++;
			continue;
		}
		const run = record.data;
		const telemetry = await readMainlineTrainRunTelemetrySidecar({ ...scope, runId: run.runId });
		const profile = z
			.object({
				schemaVersion: z.literal(1),
				runId: z.literal(run.runId),
				metrics: z.array(stageMetrics),
				interrupted: z.boolean().optional(),
				webEnvironmentKeySha256: z
					.string()
					.regex(/^[0-9a-f]{64}$/u)
					.optional(),
				retriedStages: z.array(z.string()).default([]),
				browserReuse: z.object({ layerA: z.boolean(), layerB: z.boolean() }).nullish(),
			})
			.safeParse(read(join(root, "performance", name)));
		const segments = profile.success ? profile.data.metrics : [];
		const triage = monitorAiTriageAndAttributionReportSchema
			.refine((report) => report.targetCommitSha === run.targetCommitSha)
			.safeParse(read(join(root, "triage", `${run.runId}.triage.json`)));
		const diagnosis = triage.success && triage.data.runId === run.runId ? triage.data : null;
		const includedInStability = (run.status === "passed" || run.status === "failed") && !profile.data?.interrupted;
		if (includedInStability) {
			stabilityRuns.push({
				run,
				segments,
				webEnvironment: profile.data?.webEnvironmentKeySha256,
				retriedStages: profile.data?.retriedStages,
				isolation: diagnosis?.targetCommitSha === run.targetCommitSha ? diagnosis.isolationTriages : [],
			});
		}
		for (const outcome of diagnosis?.isolationTriages ?? []) {
			if (outcome.hadInfraOrSignalFailure) continue;
			const counts = isolation.get(outcome.testFile) ?? { runs: 0, failed: 0 };
			counts.runs += outcome.isolatedRunCount;
			counts.failed += outcome.isolatedFailureCount;
			isolation.set(outcome.testFile, counts);
		}
		const browser = profile.success ? profile.data.browserReuse : null;
		const retriedStages = profile.success ? profile.data.retriedStages : [];
		const gate = telemetry?.hostGateWaitSummary;
		const heavy = gate?.byPool["heavy-test"];
		const wallMs = Date.parse(run.concludedAtIso) - Date.parse(run.startedAtIso);
		const reused = run.stages.filter((s) => s.status === "reused").map((s) => s.stage);
		const key = [run.platformKey, run.environmentKeySha256, run.targetTreeOid].join("/");
		for (const s of segments)
			for (const f of s.files ?? []) {
				const label = `${s.stage}/${f.file}`;
				const values = slow.get(label) ?? [];
				if (f.durationMs !== null) values.push(f.durationMs);
				const failures = new Map(f.failedCases?.map((c) => [c.id, c.name]));
				for (const id of f.executedIds ?? []) {
					const index = `${label}/${id}`;
					const item = cases.get(index) ?? { file: label, runs: 0, failed: 0 };
					item.runs++;
					if (failures.has(id)) {
						item.name = failures.get(id);
						item.failed++;
					}
					cases.set(index, item);
				}
				slow.set(label, values);
			}
		results.push({
			runId: run.runId,
			platform: run.platformKey,
			includedInStability,
			detectedUnderLaunchd: telemetry?.launchdRuntime.detectedUnderLaunchd ?? null,
			environment: run.environmentKeySha256,
			commit: run.targetCommitSha,
			status: run.status,
			wallMs,
			reused,
			retriedStages,
			browserReuse: browser ?? null,
			diagnosis: diagnosis?.failureCategory ?? null,
			failureRecordedAt: run.status === "failed" ? (telemetry?.failurePublishedAtIso ?? run.concludedAtIso) : null,
			selectionShadow: summarizeTrainShadow(
				run,
				diagnosis,
				read(join(root, "selection-shadow", name)),
				diagnosis ? read(join(root, "triage", `${run.runId}.triage.json.selection.json`)) : null,
			),
			missingRssSegments: segments.length
				? segments.filter((s) => s.peakTreeRssKiB === null).map((s) => s.stage)
				: null,
			repeatOf: previous.get(key) ?? null,
			failures: run.failingTestFiles,
			triageMs:
				telemetry?.triageEndedAtIso && telemetry.triageStartedAtIso
					? Date.parse(telemetry.triageEndedAtIso) - Date.parse(telemetry.triageStartedAtIso)
					: null,
			gateWaitMs: gate?.eventCount ? gate.totalWaitedMs : null,
			rootHeldMs: heavy?.eventCount ? heavy.totalHeldMs : null,
			stages: run.stages.map(({ stage, status, durationMs }) => ({ stage, status, durationMs })),
			...summarizeResources(segments),
			segments: segments.map(({ files, ...s }) => ({
				...s,
				fileCount: files?.length ?? null,
				slowest:
					files
						?.sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
						.slice(0, 5)
						.map(({ executedIds: _, ...file }) => file) ?? null,
			})),
		});
		previous.set(key, run.runId);
	}
	const complete = results.filter(
		(r) =>
			r.status === "passed" &&
			r.stages.length === 6 &&
			r.stages.every((s) => s.status === "passed") &&
			!r.retriedStages.length &&
			!r.browserReuse?.layerA &&
			!r.browserReuse?.layerB,
	);
	const since = results.length ? Number(results[0].runId.split("-")[1]) : null;
	const waits = since
		? readHostTestResourceWaitEvents({ sinceEpochMs: since, pool: "heavy-test" }).filter((g) =>
				g.worktreePath.includes("/.cline/worktrees/"),
			)
		: [];
	return {
		selectionControls: summarizeControls(results, read(join(root, "selection-shadow", "reviews.json")), (sha) => {
			const stamp = tryRunReadOnlyGit(gitCommonDirectory, [
				"--no-replace-objects",
				"show",
				"-s",
				"--no-show-signature",
				"--format=%ct",
				sha,
				"--",
			]);
			return stamp && /^\d+$/u.test(stamp) ? Number(stamp) * 1_000 : null;
		}),
		invalidRecords,
		stability: await summarizeStability(gitCommonDirectory, stabilityRuns),
		allRuns: {
			n: results.length,
			wallMs: distribution(results.map((r) => r.wallMs)),
			gateWaitMs: distribution(results.map((r) => r.gateWaitMs)),
			rootHeldMs: distribution(results.map((r) => r.rootHeldMs)),
			triageMs: distribution(results.map((r) => r.triageMs)),
			repeatedCandidateWallMs: distribution(results.filter((r) => r.repeatOf).map((r) => r.wallMs)),
			failed: results.filter((r) => r.status === "failed").length,
			suspectedFlake: results.filter((r) => r.diagnosis === "flake_or_cross_file_pollution").length,
			unclassifiedFailures: results.filter((r) => r.status === "failed" && !r.diagnosis).length,
		},
		caseFailures: [...cases.values()].filter((x) => x.failed > 0).sort((a, b) => b.failed - a.failed),
		isolationByFile: Object.fromEntries(isolation),
		abortedTaskWaits: waits.filter((g) => g.outcome === "aborted").length,
		fullSixStagePassed: {
			wallMs: distribution(complete.map((r) => r.wallMs)),
			legacyUnknownBrowserReuse: complete.filter((r) => !r.browserReuse).length,
			cpuSeconds: distribution(complete.map((r) => r.cpuSeconds)),
			peakSampledProcessFootprintBytes: distribution(complete.map((r) => r.peakSampledProcessFootprintBytes)),
			peakTreeRssKiB: distribution(complete.map((r) => r.peakTreeRssKiB)),
		},
		hostTaskHeavyWaitSinceFirstRunMs: distribution(waits.map((g) => g.waitedMs)),
		slowestFiles: [...slow]
			.map(([file, times]) => ({ file, durationMs: distribution(times) }))
			.sort((a, b) => (b.durationMs.p50 ?? 0) - (a.durationMs.p50 ?? 0))
			.slice(0, 20),
		results,
	};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const limit = Number(process.argv[2] ?? 30);
	if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("请指定正整数记录数");
	const summary = await trainProfile(resolveGitCommonDirectory(process.cwd()), limit);
	process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
