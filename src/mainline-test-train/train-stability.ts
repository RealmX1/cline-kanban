import { createGitProcessEnv } from "../core/git-process-env";
import { runGit } from "../workspace/git-utils";
import type { FailingTestIsolationTriage } from "./mainline-failure-triage-and-attribution";
import type { MainlineTrainRunRecord } from "./mainline-test-train-watermark-store";
import type { StageMetrics } from "./stage-performance";

type FileMetrics = NonNullable<StageMetrics["files"]>[number];
type Failure = NonNullable<FileMetrics["failedCases"]>[number];

export interface StabilityRun {
	run: Pick<
		MainlineTrainRunRecord,
		"targetTreeOid" | "targetCommitSha" | "platformKey" | "environmentKeySha256" | "failingTestFiles" | "runId"
	>;
	segments: StageMetrics[];
	webEnvironment?: string;
	retriedStages?: string[];
	isolation: FailingTestIsolationTriage[];
}

type Sample = {
	run: StabilityRun["run"];
	attempts: FileMetrics[];
	failed: boolean;
	isolation?: FailingTestIsolationTriage;
};

// 只查窗口内失败过的文件。按候选树读取历史版本，不使用当前工作树内容，也不为缺失对象联网。
async function readVersions(gitCommonDirectory: string, keys: string[]) {
	const versions = new Map<string, string>();
	if (!keys.length) return versions;
	const result = await runGit(gitCommonDirectory, ["cat-file", "--batch-check=%(objecttype) %(objectname)"], {
		env: createGitProcessEnv({ GIT_NO_LAZY_FETCH: "1" }),
		stdin: `${keys.join("\n")}\n`,
		timeoutMs: 10_000,
		trimStdout: false,
	});
	if (!result.ok) return versions;
	const lines = result.stdout.replace(/\r?\n$/u, "").split(/\r?\n/u);
	if (lines.length === keys.length)
		lines.forEach((line, i) => {
			const blob = /^blob ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/u.exec(line);
			if (blob) versions.set(keys[i], blob[1]);
		});
	return versions;
}

function counts(samples: Sample[]) {
	const failures = samples.filter((s) => s.failed);
	const last = failures.at(-1)?.run;
	return {
		observations: samples.length,
		failed: failures.length,
		candidates: new Set(samples.map((s) => s.run.targetTreeOid)).size,
		failedCandidates: new Set(failures.map((s) => s.run.targetTreeOid)).size,
		lastFailedCommit: last?.targetCommitSha ?? null,
		lastFailedRun: last?.runId ?? null,
	};
}

function caseStats(samples: Sample[], ids: Map<string, string>) {
	const cases = [];
	for (const [id, name] of ids) {
		const executions: Sample[] = [];
		let latest: Failure | undefined;
		for (const sample of samples)
			for (const attempt of sample.attempts) {
				if (!attempt.executedIds?.includes(id)) continue;
				const failure = attempt.failedCases?.find((c) => c.id === id);
				// 旧记录只有失败总数时，不能将没有对应 ID 的用例视为通过。
				if (!failure && attempt.failed !== (attempt.failedCases?.length ?? 0)) continue;
				if (failure) latest = failure;
				executions.push({ ...sample, failed: !!failure });
			}
		if (!executions.length) continue;
		const summary = counts(executions);
		cases.push({
			id,
			name,
			...summary,
			failureRate: summary.failed / summary.observations,
			latestFailure: latest ?? null,
		});
	}
	return cases.sort((a, b) => b.failedCandidates - a.failedCandidates || b.failed - a.failed);
}

function summarize(samples: Sample[], ids: Map<string, string>) {
	const isolation = { "0/2": 0, "1/2": 0, "2/2": 0, infrastructure: 0, missing: 0 };
	let measured = 0;
	let measuredFailures = 0;
	let failuresWithoutCase = 0;
	let latestSuiteFailure: FileMetrics["suiteFailure"];
	for (const { failed, attempts, isolation: probe } of samples) {
		if (attempts.length) {
			measured++;
			if (failed) measuredFailures++;
		}
		if (!failed) continue;
		for (const attempt of attempts) if (attempt.suiteFailure) latestSuiteFailure = attempt.suiteFailure;
		if (!attempts.some((a) => a.failedCases?.some((c) => a.executedIds?.includes(c.id)))) failuresWithoutCase++;
		if (probe?.hadInfraOrSignalFailure) isolation.infrastructure++;
		else if (!probe || probe.isolatedRunCount !== 2 || probe.isolatedFailureCount > 2) isolation.missing++;
		else if (probe.isolatedFailureCount === 2) isolation["2/2"]++;
		else if (probe.isolatedFailureCount === 1) isolation["1/2"]++;
		else isolation["0/2"]++;
	}
	return {
		...counts(samples),
		failuresWithoutCase,
		latestSuiteFailure,
		measured,
		measuredFailures,
		failureRate: measured ? measuredFailures / measured : null,
		isolation,
		cases: caseStats(samples, ids),
	};
}

// 一趟同一文件只算一次，分段重试仍逐次计入用例实跑数。隔离复跑只属于文件。
export async function summarizeStability(gitCommonDirectory: string, runs: StabilityRun[], lookup = readVersions) {
	const groups = new Map<
		string,
		{ platform: string; environment: string; environmentScope: string; file: string; samples: Sample[] }
	>();

	for (const { run, segments, isolation, webEnvironment, retriedStages } of runs) {
		const failed = new Set(run.failingTestFiles.map((file) => file.replaceAll("\\", "/")));
		const byFile = new Map<string, FileMetrics[]>();
		for (const segment of segments) {
			// 旧版性能记录没有标出漂移的尝试，无法可靠拆分时排除该阶段的计数。
			const stage = segment.stage === "web:test" ? "web:test" : "root-tests";
			if (segment.environmentDrift || (!webEnvironment && retriedStages?.includes(stage))) continue;
			for (const metric of segment.files ?? []) {
				const path = metric.file.replaceAll("\\", "/");
				const file = segment.stage === "web:test" && !path.startsWith("web-ui/") ? `web-ui/${path}` : path;
				if (!metric.passed && !metric.failed && !metric.suiteFailure && !failed.has(file)) continue;
				const attempts = byFile.get(file) ?? [];
				attempts.push(metric);
				byFile.set(file, attempts);
				if (metric.failed || metric.suiteFailure) failed.add(file);
			}
		}
		for (const file of failed) if (!byFile.has(file)) byFile.set(file, []);
		for (const [file, attempts] of byFile) {
			const platform = run.platformKey,
				environment = webEnvironment ?? run.environmentKeySha256;
			const environmentScope = webEnvironment ? "web" : "legacy-root";
			const key = JSON.stringify([platform, environment, environmentScope, file]);
			let group = groups.get(key);
			if (!group) {
				group = { platform, environment, environmentScope, file, samples: [] };
				groups.set(key, group);
			}
			group.samples.push({
				run,
				attempts,
				failed: failed.has(file),
				isolation: isolation.find((p) => p.testFile.replaceAll("\\", "/") === file),
			});
		}
	}
	const keys = new Set<string>();
	const affected = [...groups.values()].filter((g) => g.samples.some((s) => s.failed));
	for (const { file, samples } of affected) {
		if (/[\r\n\0]/u.test(file)) continue;
		for (const s of samples) keys.add(`${s.run.targetTreeOid}:${file}`);
	}
	const versions = await lookup(gitCommonDirectory, [...keys]);
	const files = affected.map(({ platform, environment, environmentScope, file, samples }) => {
		const ids = new Map<string, string>();
		const revisions = new Map<string | null, Sample[]>();
		for (const sample of samples) {
			for (const attempt of sample.attempts) for (const c of attempt.failedCases ?? []) ids.set(c.id, c.name);
			const blob = versions.get(`${sample.run.targetTreeOid}:${file}`) ?? null;
			const entries = revisions.get(blob) ?? [];
			entries.push(sample);
			revisions.set(blob, entries);
		}
		return {
			platform,
			environment,
			environmentScope,
			file,
			...summarize(samples, ids),
			revisions: [...revisions].map(([blob, entries]) => ({
				blob,
				latestObserved: entries.at(-1) === samples.at(-1),
				lastCommit: entries.at(-1)?.run.targetCommitSha,
				...summarize(entries, ids),
			})),
		};
	});
	return files.sort(
		(a, b) => b.failedCandidates - a.failedCandidates || b.failed - a.failed || a.file.localeCompare(b.file),
	);
}
