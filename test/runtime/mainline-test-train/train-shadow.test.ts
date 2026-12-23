import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { planTrainShadow } from "../../../scripts/plan-train-shadow";
import { summarizeControls } from "../../../scripts/train-profile";
import type { MonitorAiTriageAndAttributionReport } from "../../../src/mainline-test-train/mainline-failure-triage-and-attribution";
import type { MainlineTrainRunRecord } from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import { compareTrainShadow, summarizeTrainShadow } from "../../../src/mainline-test-train/selection-shadow";
import type { StageMetrics } from "../../../src/mainline-test-train/stage-performance";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

function scenario() {
	const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "train-shadow" });
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
	const root = repo.repositoryPath;
	const write = (file: string, content: string) => {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	};
	const commit = (message: string) =>
		repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: "2026-12-23T01:00:00Z" });
	write(
		"test/mainline-test-train-policy.json",
		JSON.stringify({
			schemaVersion: 1,
			enabled: true,
			tier1MaxAffectedPrecommitFiles: 1,
			contractFastGatePathGlobs: ["src/api.ts"],
			contractFastGateRequiredTests: ["test/contract.test.ts"],
		}),
	);
	write("src/api.ts", "export const api = 0;");
	write("src/service.ts", 'export { api } from "./api";');
	for (const test of ["test/a.test.ts", "test/b.test.ts", "test/c.integration.test.ts"])
		write(test, 'import { api } from "../src/service"; api();');
	write("test/contract.test.ts", "export {};");
	write("test/unrelated.test.ts", "export {};");
	write("test/runtime/agents-doc-size-budget.test.ts", "export {};");
	write("web-ui/src/App.test.tsx", "export {};");
	write("test/browser.integration.test.ts", "export {};");
	write("web-ui/src/App.tsx", "export const App = 1;");
	const base = commit("last strict green");
	const tree = repo.runGit(["rev-parse", `${base}^{tree}`]).stdout.trim();
	write("src/api.ts", "export const api = 1;");
	const first = commit("pending at interruption");
	write("web-ui/src/App.tsx", "export const App = 2;");
	write("AGENTS.md", "new");
	const target = commit("new head after recovery");
	return { root, base, tree, first, target };
}

describe("主线列车影子选测", () => {
	it("绿点以来累积选择，包含超预算、转递集成、非导入、Web 和契约护栏", () => {
		const { root, base, tree, target } = scenario();
		const plan = planTrainShadow(root, base, tree, target);
		expect(plan.changed).toEqual(["AGENTS.md", "src/api.ts", "web-ui/src/App.tsx"]);
		expect(plan.guards).toEqual(["test/contract.test.ts"]);
		expect(plan.selected).toEqual([
			"test/a.test.ts",
			"test/b.test.ts",
			"test/browser.integration.test.ts",
			"test/c.integration.test.ts",
			"test/contract.test.ts",
			"test/runtime/agents-doc-size-budget.test.ts",
			"web-ui/src/App.test.tsx",
		]);
		expect(plan.inventorySize).toBe(8);
		expect(plan.tier1BudgetOverflow.length).toBeGreaterThan(0);
		expect(plan.tier1BudgetOverflow.every((file) => plan.selected.includes(file))).toBe(true);
	});

	it("基线树错误、目标漂移或对象指代含糊都不接受", () => {
		const { root, base, tree, first, target } = scenario();
		expect(() => planTrainShadow(root, base, "0".repeat(40), target)).toThrow(/绿灯基线/u);
		expect(() => planTrainShadow(root, base, tree, first)).toThrow(/绿灯基线/u);
		expect(() => planTrainShadow(root, "HEAD", tree, target)).toThrow(/完整对象 ID/u);
	});

	it("同趟结果比对明确区分选外失败、没有文件的失败、未计时和中断", () => {
		const run: MainlineTrainRunRecord = {
			schemaVersion: 1,
			runId: "train-1",
			baseRef: "main",
			platformKey: "fixture",
			gitCommonDirectory: "/fixture",
			environmentKeySha256: "e".repeat(64),
			targetCommitSha: "a".repeat(40),
			targetTreeOid: "b".repeat(40),
			previousWatermarkCommitSha: "c".repeat(40),
			startedAtIso: "2026-12-22T10:00:00.000Z",
			concludedAtIso: "2026-12-22T10:05:00.000Z",
			status: "failed",
			receiptPaths: {},
			batchedCommitShas: ["a".repeat(40)],
			failingTestFiles: ["test/missed.test.ts", "web-ui/src/App.test.tsx"],
			stages: [
				{
					stage: "typecheck",
					status: "failed",
					durationMs: 50,
					exitCode: 2,
					receiptPath: null,
					errorSummary: "fixture",
					failingTestFiles: [],
				},
			],
			triageReportPath: null,
		};
		const metric = (stage: string, file: string, durationMs: number | null): StageMetrics => ({
			stage,
			elapsedMs: 100,
			cpuSeconds: null,
			peakTreeRssKiB: null,
			samples: 0,
			missed: 0,
			observedProcesses: null,
			files: [
				{
					file,
					setupMs: null,
					environmentMs: null,
					prepareMs: null,
					collectMs: null,
					durationMs,
					passed: 1,
					failed: 0,
					skipped: 0,
					slowest: [],
				},
			],
		});
		const metrics = [
			metric("web:test", "src/App.test.tsx", 12),
			metric("precommit-safe", "test/missed.test.ts", 10),
			metric("precommit-safe", "test/other.test.ts", null),
		];
		const plan = {
			changed: ["web-ui/src/App.tsx"],
			removedInputs: [],
			unrecognizedInputs: [],
			tier1BudgetOverflow: [],
			selectionMs: 10,
			selectionCpuMs: 9,
			selected: ["web-ui/src/App.test.tsx"],
			requiresReview: [],
			guards: [],
			inventorySize: 3,
		};
		expect(compareTrainShadow(run, metrics, plan)).toMatchObject({
			failingInsideSelection: ["web-ui/src/App.test.tsx"],
			failingOutsideSelection: ["test/missed.test.ts"],
			unattributedFailures: ["typecheck"],
			executedFiles: 3,
			selectedExecutedFiles: 1,
			measuredFileMs: 22,
			selectedMeasuredFileMs: 12,
			missingDuration: 1,
		});
		expect(compareTrainShadow({ ...run, status: "aborted" }, [], plan)).toMatchObject({
			failingOutsideSelection: null,
			measuredFileMs: null,
		});
		expect(compareTrainShadow(run, [], { unavailable: "analysis_failed" })).not.toHaveProperty("selected");
		const diagnosis: MonitorAiTriageAndAttributionReport = {
			schemaVersion: 1,
			runId: run.runId,
			targetCommitSha: run.targetCommitSha,
			previousWatermarkCommitSha: run.previousWatermarkCommitSha,
			batchedCommitShas: run.batchedCommitShas,
			createdAtIso: "2026-12-22T10:06:00.000Z",
			firstBadCommitSha: run.targetCommitSha,
			isolationTriages: run.failingTestFiles.map((testFile) => ({
				testFile,
				wasParallelIntegrationTest: false,
				isolatedRunCount: 2,
				isolatedFailureCount: 2,
				verdict: "deterministic_regression",
				suggestMoveToSerialList: false,
				hadInfraOrSignalFailure: false,
				sampleErrorExcerpt: null,
			})),
			bisectSteps: [],
			attribution: null,
			failureCategory: "deep_behavioral_regression",
			remediationAction: "escalate_to_user",
			remediationReason: "fixture",
			taskMessageDispatchPlan: null,
		};
		const snapshot = compareTrainShadow(run, metrics, plan);
		const partial = compareTrainShadow(run, metrics, plan, true);
		expect(partial).toMatchObject({ fullOutcome: "failed", measuredFileMs: 22, failingOutsideSelection: null });
		expect(summarizeTrainShadow(run, diagnosis, partial)).toEqual({ unavailable: "incomplete_run" });
		const drifted = Object.assign(metric("precommit-safe", "test/retried.test.ts", 100), { environmentDrift: true });
		expect(compareTrainShadow(run, [drifted, ...metrics], plan)).toMatchObject({
			executedFiles: 3,
			measuredFileMs: 22,
		});
		expect(summarizeTrainShadow(run, diagnosis, snapshot)).toMatchObject({
			attributed: null,
			unattributedOutsideSelection: ["test/missed.test.ts"],
		});
		const evidence = {
			schemaVersion: 1,
			runId: run.runId,
			target: run.targetCommitSha,
			createdAtIso: diagnosis.createdAtIso,
			firstBadCommitSha: diagnosis.firstBadCommitSha,
			attributionTestFile: "test/missed.test.ts",
			baselineExcludedTestFiles: ["web-ui/src/App.test.tsx"],
		};
		expect(summarizeTrainShadow(run, diagnosis, snapshot, { ...evidence, runId: "wrong" })).toMatchObject({
			attributed: null,
		});
		const shadow = summarizeTrainShadow(run, diagnosis, snapshot, evidence);
		expect(shadow).toMatchObject({
			attributed: { commit: run.targetCommitSha, testFile: "test/missed.test.ts", selected: false },
			unattributedOutsideSelection: [],
			alsoFailedOnBaseline: ["web-ui/src/App.test.tsx"],
			diagnosisDelayMs: 60_000,
		});
		const rows = ["first", "retry"].map((runId) => ({
			runId,
			failureRecordedAt: run.concludedAtIso,
			selectionShadow: shadow,
		}));
		expect(summarizeControls(rows, null, () => null)).toMatchObject({
			mode: "shadow_only",
			plannedRuns: 2,
			attributedRegressions: 1,
			missedRegressions: 1,
			regressions: [{ observations: 2, severity: null, missedRunIds: ["first", "retry"] }],
		});
		const reviews = [
			{ commit: run.targetCommitSha, testFile: "test/missed.test.ts", incident: "one", severity: "error" },
		];
		expect(summarizeControls(rows, reviews, () => Date.parse(run.startedAtIso))).toMatchObject({
			regressions: [
				{ incident: "one", severity: "error", firstObservation: { commitToRecordedFailureMs: 300_000 } },
			],
		});
	});
});
