import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { CORE_COMMIT_VALIDATION_SUITES } from "../validation-cache/core-commit-validation-suite-catalog";
import { lookupLatestPassedSharedValidationReceiptAcrossScopes } from "../validation-cache/shared-validation-receipt-store";
import { writeJsonAtomically } from "../validation-cache/validation-cache-io";
import type { MonitorAiTriageAndAttributionReport } from "./mainline-failure-triage-and-attribution";
import {
	type MainlineTrainRunRecord,
	type PlatformGreenWatermark,
	readMainlineTrainRunRecord,
} from "./mainline-test-train-watermark-store";
import type { StageMetrics } from "./stage-performance";

const paths = z.array(z.string().min(1));
const selectionSchema = z.strictObject({
	changed: paths,
	guards: paths,
	removedInputs: paths,
	unrecognizedInputs: paths,
	tier1BudgetOverflow: paths,
	selectionMs: z.number().nonnegative(),
	selectionCpuMs: z.number().nonnegative(),
	requiresReview: paths,
	inventorySize: z.number().int().nonnegative(),
	selected: paths,
});
export type TrainShadowSelection = z.infer<typeof selectionSchema>;
type Observation = TrainShadowSelection | { unavailable: string };

/** 只读本平台已发布的完整绿灯；最近一次失败、先前的影子计划都不能移动选测基线。 */
export async function analyzeTrainSelection(options: {
	gitCommonDirectory: string;
	stateRootDirectory?: string;
	receiptStoreRootDirectory?: string;
	baseRef: string;
	platformKey: string;
	env: NodeJS.ProcessEnv;
	watermark: PlatformGreenWatermark | null;
	hostRoot: string;
	worktree: string;
	target: string;
	environmentKey: string;
	signal: AbortSignal;
}): Promise<Observation> {
	const mark = options.watermark;
	if (!mark) return { unavailable: "cold_start" };
	if (mark.lastGreenCommitSha === options.target) return { unavailable: "same_target" };
	if (mark.platformKey !== options.platformKey || mark.environmentKeySha256 !== options.environmentKey)
		return { unavailable: "environment_changed" };
	const green = await readMainlineTrainRunRecord({ ...options, runId: mark.trainRunId });
	if (
		!green ||
		green.runId !== mark.trainRunId ||
		green.baseRef !== options.baseRef ||
		green.platformKey !== mark.platformKey ||
		green.targetCommitSha !== mark.lastGreenCommitSha ||
		green.targetTreeOid !== mark.lastGreenTreeOid ||
		green.environmentKeySha256 !== mark.environmentKeySha256 ||
		(green.status !== "passed" && green.status !== "already_green") ||
		!CORE_COMMIT_VALIDATION_SUITES.every((suite) => green.stages.some((stage) => stage.stage === suite.suiteScope)) ||
		green.stages.some(
			(stage) =>
				stage.exitCode !== 0 ||
				!stage.receiptPath ||
				green.receiptPaths[stage.stage] !== stage.receiptPath ||
				mark.receiptPaths[stage.stage] !== stage.receiptPath ||
				(stage.status !== "passed" && stage.status !== "reused"),
		)
	)
		return { unavailable: "unverified_baseline" };
	// 根套件收据绑定完整源码清单和根、Web 两套依赖。即使平台指针仍指向旧绿点，
	// 同一输入的更新失败、收据损坏或依赖变化也不允许它作为可信对照。
	const rootProof = await lookupLatestPassedSharedValidationReceiptAcrossScopes({
		storeRootDirectory: options.receiptStoreRootDirectory,
		env: options.env,
		repositoryPath: options.worktree,
		commitRef: mark.lastGreenCommitSha,
		subtreeScopes: ["full-tree"],
		suiteScope: "root-tests",
		precomputedGitCommonDirectory: options.gitCommonDirectory,
		precomputedSnapshot: {
			commitSha: mark.lastGreenCommitSha,
			treeOid: mark.lastGreenTreeOid,
			contentManifestSha256: mark.lastGreenContentManifestSha256,
		},
	});
	if (!rootProof || options.signal.aborted) return { unavailable: "baseline_receipt_unavailable" };
	// CPU 密集的 AST 遍历放在隔离子进程，不占主线程心跳，不运行任何套件。
	const { stdout } = await promisify(execFile)(
		process.execPath,
		[
			"--import",
			"tsx",
			join(options.hostRoot, "scripts", "plan-train-shadow.ts"),
			options.worktree,
			mark.lastGreenCommitSha,
			mark.lastGreenTreeOid,
			options.target,
		],
		{
			cwd: options.hostRoot,
			env: options.env,
			signal: options.signal,
			timeout: 90_000,
			killSignal: "SIGKILL",
			maxBuffer: 8 * 1024 * 1024,
		},
	);
	return selectionSchema.parse(JSON.parse(stdout));
}

/** 文件耗时是并行测试中的观测总和，不等同于 CPU 或可节省的交回时间。 */
export function compareTrainShadow(
	run: MainlineTrainRunRecord,
	metrics: StageMetrics[],
	observation: Observation,
	interrupted = false,
) {
	const binding = {
		schemaVersion: 1,
		runId: run.runId,
		baseRef: run.baseRef,
		platformKey: run.platformKey,
		baseline: run.previousWatermarkCommitSha,
		target: run.targetCommitSha,
		tree: run.targetTreeOid,
		environmentKey: run.environmentKeySha256,
		fullOutcome: run.status,
		interrupted,
	};
	if ("unavailable" in observation) return { ...binding, ...observation };
	const selected = new Set(observation.selected);
	const executed = new Set<string>();
	let measuredFileMs = 0;
	let selectedMeasuredFileMs = 0;
	let missingDuration = 0;
	let measuredFiles = 0;
	for (const stage of metrics) {
		// 首次执行依赖漂移的成本仍在 performance 原件，不能给新环境补覆盖。
		if ("environmentDrift" in stage && stage.environmentDrift) continue;
		for (const result of stage.files ?? []) {
			if (!result.passed && !result.failed && !("suiteFailure" in result && result.suiteFailure)) continue;
			const file =
				stage.stage === "web:test" && !result.file.startsWith("web-ui/") ? `web-ui/${result.file}` : result.file;
			executed.add(file);
			if (result.durationMs === null) {
				missingDuration++;
				continue;
			}
			measuredFiles++;
			measuredFileMs += result.durationMs;
			if (selected.has(file)) selectedMeasuredFileMs += result.durationMs;
		}
	}
	const observed = [...executed];
	const comparable = !interrupted && run.status !== "aborted";
	return {
		...binding,
		...observation,
		executedFiles: observed.length,
		selectedExecutedFiles: observed.filter((file) => selected.has(file)).length,
		selectedNotObserved: observation.selected.filter((file) => !executed.has(file)),
		measuredFileMs: measuredFiles ? measuredFileMs : null,
		selectedMeasuredFileMs: measuredFiles ? selectedMeasuredFileMs : null,
		missingDuration,
		// 未跑、没有文件级报告、静态失败或疑似抖动不能被误报为增量通过或漏检的真实回归。
		reusedStages: run.stages.filter((stage) => stage.status === "reused").map((stage) => stage.stage),
		unattributedFailures: run.stages
			.filter((stage) => stage.status === "failed" && !stage.failingTestFiles.length)
			.map((stage) => stage.stage),
		failingInsideSelection: comparable ? run.failingTestFiles.filter((file) => selected.has(file)) : null,
		failingOutsideSelection: comparable ? run.failingTestFiles.filter((file) => !selected.has(file)) : null,
	};
}

/** 仅按同一轮目标联结排抖结果。2/2 复现和已定位到首次坏提交是两种不同的证据。 */
export function summarizeTrainShadow(
	run: MainlineTrainRunRecord,
	diagnosis: MonitorAiTriageAndAttributionReport | null,
	raw: unknown,
	fileAttribution?: unknown,
) {
	const binding = z.object({
		schemaVersion: z.literal(1),
		runId: z.literal(run.runId),
		baseRef: z.literal(run.baseRef),
		platformKey: z.literal(run.platformKey),
		target: z.literal(run.targetCommitSha),
		tree: z.literal(run.targetTreeOid),
		baseline: z.literal(run.previousWatermarkCommitSha),
		environmentKey: z.literal(run.environmentKeySha256),
		fullOutcome: z.literal(run.status),
		interrupted: z.boolean().optional(),
		unavailable: z.string().optional(),
	});
	const report = binding.safeParse(raw);
	if (!report.success) return null;
	if (report.data.unavailable) return { unavailable: report.data.unavailable };
	if (report.data.interrupted || run.status === "aborted") return { unavailable: "incomplete_run" };
	const parsed = selectionSchema
		.extend({
			executedFiles: z.number().int().nonnegative(),
			selectedExecutedFiles: z.number().int().nonnegative(),
			measuredFileMs: z.number().nonnegative().nullable(),
			selectedMeasuredFileMs: z.number().nonnegative().nullable(),
			selectedNotObserved: paths,
			unattributedFailures: paths,
			missingDuration: z.number().int().nonnegative(),
		})
		.strip()
		.safeParse(raw);
	if (!parsed.success) return null;
	const {
		selected,
		changed,
		guards,
		unrecognizedInputs,
		removedInputs,
		tier1BudgetOverflow,
		selectedNotObserved,
		...cost
	} = parsed.data;
	const missed = run.failingTestFiles.filter((file) => !selected.includes(file));
	const sameDiagnosis =
		diagnosis?.runId === run.runId &&
		diagnosis.targetCommitSha === run.targetCommitSha &&
		diagnosis.previousWatermarkCommitSha === run.previousWatermarkCommitSha
			? diagnosis
			: null;
	const reproduced =
		missed && sameDiagnosis
			? sameDiagnosis.isolationTriages
					.filter(
						(item) =>
							run.failingTestFiles.includes(item.testFile) &&
							!item.hadInfraOrSignalFailure &&
							item.isolatedRunCount === 2 &&
							item.isolatedFailureCount === 2 &&
							item.verdict === "deterministic_regression",
					)
					.map((item) => item.testFile)
			: null;
	const evidence =
		sameDiagnosis &&
		z
			.strictObject({
				schemaVersion: z.literal(1),
				runId: z.literal(run.runId),
				target: z.literal(run.targetCommitSha),
				createdAtIso: z.literal(sameDiagnosis.createdAtIso),
				firstBadCommitSha: z.literal(sameDiagnosis.firstBadCommitSha),
				attributionTestFile: z.string().nullable(),
				baselineExcludedTestFiles: paths,
			})
			.safeParse(fileAttribution);
	const provenance = evidence?.success ? evidence.data : null;
	const excluded = new Set(provenance?.baselineExcludedTestFiles ?? []);
	const bad = sameDiagnosis?.firstBadCommitSha;
	// 旧报告只有唯一确定性文件时才能对应到整趟二分。多文件缺少明细时留作未归因。
	const file = provenance
		? provenance.attributionTestFile
		: fileAttribution == null && reproduced?.length === 1
			? reproduced[0]
			: null;
	const attributed =
		sameDiagnosis &&
		bad &&
		file &&
		!excluded.has(file) &&
		run.batchedCommitShas.includes(bad) &&
		reproduced?.includes(file)
			? {
					commit: bad,
					testFile: file,
					selected: selected.includes(file),
					category: sameDiagnosis.failureCategory,
					disposition: sameDiagnosis.remediationAction,
				}
			: null;
	const outside = reproduced?.filter((test) => !selected.includes(test)) ?? null;
	const delay = sameDiagnosis ? Date.parse(sameDiagnosis.createdAtIso) - Date.parse(run.concludedAtIso) : null;
	return {
		...cost,
		unrecognizedInputCount: unrecognizedInputs.length,
		removedInputCount: removedInputs.length,
		changedFiles: changed.length,
		guardCount: guards.length,
		selectedFiles: selected.length,
		selectedNotObservedCount: selectedNotObserved.length,
		tier1BudgetOverflowCount: tier1BudgetOverflow.length,
		failingOutsideSelection: missed,
		reproducedOutsideSelection: outside,
		unattributedOutsideSelection:
			outside?.filter((test) => test !== attributed?.testFile && !excluded.has(test)) ?? null,
		alsoFailedOnBaseline: [...excluded],
		firstBadCommitForRun: bad ?? null,
		attributed,
		diagnosisDelayMs: delay !== null && Number.isFinite(delay) && delay >= 0 ? delay : null,
	};
}

/** 影子选测不占用调度队列、不等待诊断完成。所有文件都与权威 run/收据/水位分存。 */
export function observeTrainSelection(options: Omit<Parameters<typeof analyzeTrainSelection>[0], "signal">) {
	const controller = new AbortController();
	let observation: Observation = { unavailable: "analysis_incomplete" };
	void analyzeTrainSelection({ ...options, signal: controller.signal }).then(
		(value) => {
			observation = value;
		},
		() => {
			observation = { unavailable: "analysis_failed" };
		},
	);
	return {
		stop: () => controller.abort(),
		async record(repoStateDir: string, run: MainlineTrainRunRecord, metrics: StageMetrics[], interrupted: boolean) {
			await writeJsonAtomically(
				join(repoStateDir, "selection-shadow", `${run.runId}.json`),
				compareTrainShadow(run, metrics, observation, interrupted),
			);
		},
	};
}
