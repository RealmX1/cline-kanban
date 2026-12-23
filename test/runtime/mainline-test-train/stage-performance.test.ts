import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TestModule, Vitest } from "vitest/node";
import { distribution, summarizeResources, trainProfile } from "../../../scripts/train-profile";
import TrainVitestReporter, { failureKind } from "../../../scripts/train-vitest-reporter";
import {
	defaultStageExecutor,
	rootProjectCommand,
	supportsTrainBuild,
} from "../../../src/mainline-test-train/mainline-test-train-runner";
import { resolveMainlineTestTrainRepoStateDirectory } from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	measureStage,
	readCpuSeconds,
	type StageMetrics,
	treeSample,
} from "../../../src/mainline-test-train/stage-performance";
import { type StabilityRun, summarizeStability } from "../../../src/mainline-test-train/train-stability";
import { splitFilesIntoDeterministicSubBatches } from "../../../src/validation-cache/incremental-full-suite-ledger";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

describe("列车性能与成本控制", () => {
	it("只统计同一快照内进程树，计入脱离原进程组的后代，缺测不记零", () => {
		const ps = "4 2 40\n2 1 35\n3 1 99\n7 4 10\n";
		expect(treeSample(ps, 2)).toEqual({ rssKiB: 85, largestPid: 4, pids: new Set([2, 4, 7]) });
		expect(treeSample(ps, 5)).toBeNull();
		expect(readCpuSeconds("real 2.01\nuser 1.24\nsys 0.76\n")).toBe(2);
		expect(readCpuSeconds("real 2.01\nuser 1.24\n")).toBeNull();
		const metrics: StageMetrics[] = [];
		const observer = measureStage("test", ["npm"], metrics);
		observer.finish();
		observer.finish();
		expect(metrics).toHaveLength(1);
		expect(summarizeResources(metrics)).toEqual({
			cpuSeconds: null,
			peakTreeRssKiB: null,
			peakSampledProcessFootprintBytes: null,
		});
		expect(
			summarizeResources(
				[1, 2].map((n) => ({
					...metrics[0],
					cpuSeconds: n,
					peakTreeRssKiB: n,
					peakSampledProcessFootprintBytes: n * 100,
				})),
			),
		).toEqual({
			cpuSeconds: 3,
			peakSampledProcessFootprintBytes: 200,
			peakTreeRssKiB: 2,
		});
		expect(summarizeResources([metrics[0], { ...metrics[0], peakTreeRssKiB: 25 }]).peakTreeRssKiB).toBe(25);
		expect(distribution([null, 1, 2, 3, 4])).toEqual({ n: 4, p50: 2.5, p90: 4 });
	});
	it("报告单条计时缺失仍保留失败与跳过记录，重复写入不影响验证", () => {
		const root = mkdtempSync(join(tmpdir(), "reporter-"));
		try {
			const outputFile = join(root, "test.json");
			const reporter = new TrainVitestReporter();
			reporter.onInit({ config: { outputFile } } as Vitest);
			const tests = ["failed", "skipped"].map((state, i) => ({
				id: String(i),
				fullName: `case${i}`,
				options: { timeout: 15000 },
				result: () => ({ state, errors: [{ message: "Test timed out in 15000ms. private-detail" }] }),
				diagnostic: () => ({ duration: NaN }),
			}));
			reporter.onTestRunEnd([
				{
					moduleId: join(process.cwd(), "fixture.ts"),
					diagnostic: () => ({ duration: -10, setupDuration: 0 }),
					errors: () => [],
					children: {
						allTests: () => tests,
						allSuites: () => [{ errors: () => [{ message: "Hook timed out in 45000ms. private-detail" }] }],
					},
				} as unknown as TestModule,
			]);
			reporter.onTestRunEnd([]);
			expect(readFileSync(`${outputFile}.metrics`, "utf8")).not.toContain("private-detail");
			expect(JSON.parse(readFileSync(`${outputFile}.metrics`, "utf8"))).toMatchObject([
				{
					durationMs: null,
					suiteFailure: "hook_timeout",
					setupMs: 0,
					failed: 1,
					skipped: 1,
					executedIds: [expect.stringMatching(/^[0-9a-f]{24}$/u)],
					failedCases: [
						{ id: expect.any(String), name: "case0", durationMs: null, timeoutMs: 15000, kind: "test_timeout" },
					],
				},
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	it("完整通过口径排除半复用和环境重试，保留旧记录及重试开销", async () => {
		const state = mkdtempSync(join(tmpdir(), "train-profile-"));
		try {
			const root = resolveMainlineTestTrainRepoStateDirectory({
				gitCommonDirectory: state,
				stateRootDirectory: state,
			});
			for (const d of ["runs", "performance"]) mkdirSync(join(root, d), { recursive: true });
			const stages = [
				"typecheck",
				"web:typecheck",
				"lint",
				"web:test",
				"root-tests",
				"packaged-browser-acceptance",
			].map((stage) => ({
				stage,
				status: "passed",
				exitCode: 0,
				durationMs: 100,
				receiptPath: null,
				failingTestFiles: [],
				errorSummary: null,
			}));
			for (let i = 1; i <= 3; i++) {
				const runId = `train-${Date.now() + i}-abc`;
				const data = {
					schemaVersion: 1,
					runId,
					gitCommonDirectory: state,
					baseRef: "main",
					platformKey: "test",
					environmentKeySha256: "a".repeat(64),
					previousWatermarkCommitSha: null,
					targetCommitSha: "a".repeat(40),
					targetTreeOid: "b".repeat(40),
					batchedCommitShas: [],
					status: "passed",
					startedAtIso: new Date(0).toISOString(),
					concludedAtIso: new Date(1000 * i).toISOString(),
					stages,
					failingTestFiles: [],
					receiptPaths: {},
					triageReportPath: null,
				};
				writeFileSync(join(root, "runs", `${runId}.json`), JSON.stringify(data));
				if (i !== 1)
					writeFileSync(
						join(root, "performance", `${runId}.json`),
						JSON.stringify({
							schemaVersion: 1,
							runId,
							metrics: [],
							retriedStages: i === 2 ? ["lint"] : [],
							browserReuse: { layerA: i === 3, layerB: false },
						}),
					);
			}
			const summary = await trainProfile(state, 3, state);
			expect(summary.fullSixStagePassed.wallMs).toEqual({ n: 1, p50: 1000, p90: 1000 });
			expect(summary.allRuns.repeatedCandidateWallMs.n).toBe(2);
			expect(summary.stability).toEqual([]);
			expect(summary.results[0].detectedUnderLaunchd).toBeNull();
		} finally {
			rmSync(state, { recursive: true, force: true });
		}
	});
	it.runIf(process.platform === "darwin")("计时保留 argv、stderr 和退出码，子进程忽略终止时可升级回收", async () => {
		const metrics: StageMetrics[] = [];
		const value = "空 格 $*";
		const result = await defaultStageExecutor({
			stage: "lint",
			worktreePath: process.cwd(),
			env: process.env,
			metrics,
			argv: [process.execPath, "-e", "process.stderr.write(process.argv[1]);process.exitCode=7", value],
		});
		expect(result).toMatchObject({ exitCode: 7, stdout: "", stderr: value });
		expect(metrics[0].cpuSeconds).toEqual(expect.any(Number));
		const observer = measureStage(
			"signal",
			[
				process.execPath,
				"-e",
				'process.on("SIGTERM",()=>process.stdout.write("term"));process.stdout.write("ready");setTimeout(()=>{},10000)',
			],
			metrics,
		);
		const [command, ...args] = observer.argv;
		const child = spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] });
		const closed = once(child, "close");
		try {
			if (!child.pid) throw new Error("计时进程未启动");
			const signal = AbortSignal.timeout(7000);
			await once(child.stdout, "data", { signal });
			const ack = once(child.stdout, "data", { signal });
			process.kill(-child.pid, "SIGTERM");
			await ack;
			expect(child.exitCode).toBeNull();
			expect(child.signalCode).toBeNull();
		} finally {
			if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
			await closed;
			observer.finish();
		}
		expect(child.signalCode).toBe("SIGKILL");
	});
	it("分批只优化成本，文件集合、容量和同成本确定性保持不变", () => {
		const project = "runtime-integration-serial";
		const history = { a: { durationMs: 100, project }, b: { durationMs: 80, project } } as const;
		const split = (files: string[]) =>
			splitFilesIntoDeterministicSubBatches(project, files, { serialBatchSize: 2, history });
		expect(split(["b", "a", "c", "a", "d"])).toEqual([
			["a", "d"],
			["b", "c"],
		]);
		expect(split(["d", "c", "a", "b"])).toEqual(split(["a", "b", "c", "d"]));
	});
	it("仅标准入口的后续干净分段复用策略检查，仍经 canary", () => {
		const input = {
			stage: "root-tests",
			reuseRootPolicy: true,
			argv: ["npm"],
			worktreePath: process.cwd(),
			metrics: [],
			expectedCommitSha: "abc",
			env: { KANBAN_ALLOW_FULL_TEST_SUITE: "1" },
		} as const;
		const command = (completed: number, packaged = false, root: string = process.cwd()) =>
			rootProjectCommand({ ...input, metrics: [], worktreePath: root }, "npm", completed, packaged);
		expect(rootProjectCommand({ ...input, env: {}, metrics: [] }, "npm", 1, false)).toEqual([
			"npm",
			"run",
			"test:full",
			"--",
		]);
		const normal = ["npm", "run", "test:full", "--"];
		expect(command(0)).toEqual(normal);
		expect(command(1, true)).toEqual(normal);
		expect(command(2, false, join(process.cwd(), "test"))).toEqual(normal);
		expect(command(1).join(" ")).toContain("mutation-canary.ts -- vitest run");
		expect(supportsTrainBuild(process.cwd())).toBe(true);
		expect(supportsTrainBuild(join(process.cwd(), "test"))).toBe(false);
	});
});

describe("列车稳定性诊断", () => {
	it("错误分类只认框架信号，不从耗时猜测", () => {
		expect(failureKind([{ name: "AssertionError", message: "expected Test timed out in 500ms." }])).toBe("assertion");
		expect(failureKind([{ message: "Hook timed out in 500ms." }])).toBe("hook_timeout");
		expect(failureKind([{ message: 'The teardown phase of "beforeEach" hook timed out after 500ms.' }])).toBe(
			"hook_timeout",
		);
		expect(failureKind([{ message: "connection timeout" }])).toBe("other");
	});

	function sample(tree: string, id: string, failed: boolean, probe?: number): StabilityRun {
		const file = "web-ui/src/example.test.ts";
		return {
			run: {
				targetTreeOid: tree,
				targetCommitSha: `commit-${tree}`,
				runId: `run-${tree}`,
				platformKey: "mac",
				environmentKeySha256: "env",
				failingTestFiles: failed ? [file] : [],
			},
			isolation:
				probe === undefined
					? []
					: [
							{
								testFile: file,
								wasParallelIntegrationTest: false,
								isolatedRunCount: 2,
								isolatedFailureCount: probe,
								verdict:
									probe === 2
										? "deterministic_regression"
										: probe === 1
											? "intermittent_flake"
											: "suspected_flake_or_cross_file_pollution",
								suggestMoveToSerialList: false,
								hadInfraOrSignalFailure: false,
								sampleErrorExcerpt: null,
							},
						],
			segments: [
				{
					stage: "web:test",
					elapsedMs: 120,
					cpuSeconds: null,
					peakTreeRssKiB: null,
					samples: 0,
					missed: 0,
					observedProcesses: null,
					files: [
						{
							file: "src/example.test.ts",
							durationMs: 120,
							setupMs: null,
							prepareMs: null,
							collectMs: null,
							environmentMs: null,
							slowest: [],
							passed: failed ? 0 : 1,
							failed: failed ? 1 : 0,
							skipped: 0,
							executedIds: [id],
							failedCases: failed
								? [{ id, name: id, durationMs: 100, timeoutMs: 15000, kind: "assertion" }]
								: [],
						},
					],
				},
			],
		};
	}

	it("同树复跑只记一个候选，文件修订和用例改名分开，隔离计数不进入用例分母", async () => {
		const runs = [
			sample("a", "old", true, 0),
			sample("a", "old", true, 1),
			sample("a", "old", false),
			sample("b", "old", false),
			sample("b", "new", true, 2),
			sample("c", "new", false),
		];
		const [file] = await summarizeStability("", runs, async (_, keys) => new Map(keys.map((k) => [k, k[0]])));
		expect(file).toMatchObject({
			file: "web-ui/src/example.test.ts",
			observations: 6,
			failed: 3,
			candidates: 3,
			failedCandidates: 2,
			failureRate: 0.5,
			lastFailedCommit: "commit-b",
			isolation: { "0/2": 1, "1/2": 1, "2/2": 1, infrastructure: 0, missing: 0 },
		});
		expect(file.cases).toMatchObject([
			{
				id: "old",
				observations: 4,
				failed: 2,
				failedCandidates: 1,
				failureRate: 0.5,
				latestFailure: { kind: "assertion", durationMs: 100, timeoutMs: 15000 },
			},
			{ id: "new", observations: 2, failed: 1 },
		]);
		expect(file.revisions).toMatchObject([
			{ blob: "a", failed: 2 },
			{ blob: "b", failed: 1 },
			{ blob: "c", latestObserved: true, failed: 0, cases: [{ id: "new", failed: 0 }] },
		]);
	});

	it("同趟分段重试的用例独立计数，旧数据无失败明细时不假定成功", async () => {
		const retry = sample("first", "case", true, 1);
		retry.segments.push(...sample("first", "case", false).segments);
		const old = sample("second", "case", true);
		const metric = old.segments[0].files?.[0];
		if (!metric) throw new Error("缺少旧版夹具");
		delete metric.failedCases;
		const [file] = await summarizeStability("", [retry, old], async () => new Map());
		expect(file).toMatchObject({
			measured: 2,
			measuredFailures: 2,
			failuresWithoutCase: 1,
			cases: [{ observations: 2, failed: 1, failureRate: 0.5 }],
		});
	});

	it("只有套件超时的失败也计入实跑，普通跳过不增加分母", async () => {
		const hook = sample("a", "case", true, 0);
		const skipped = sample("b", "case", false);
		for (const item of [hook, skipped]) {
			const metric = item.segments[0].files?.[0];
			if (!metric) throw new Error("缺少夹具");
			Object.assign(metric, { passed: 0, failed: 0, executedIds: [], failedCases: [], skipped: 1 });
			if (item === hook) metric.suiteFailure = "hook_timeout";
		}
		const [file] = await summarizeStability("", [sample("old", "case", false), hook, skipped], async () => new Map());
		expect(file).toMatchObject({
			measured: 2,
			measuredFailures: 1,
			failureRate: 0.5,
			latestSuiteFailure: "hook_timeout",
			failuresWithoutCase: 1,
			cases: [],
		});
	});

	it("按 Web 依赖分组，漂移后复跑通过不记为失败或缺少隔离", async () => {
		const first = sample("a", "case", true, 0);
		first.webEnvironment = "web1";
		const second = sample("b", "case", true, 1);
		second.webEnvironment = "web2";
		const recovered = sample("c", "case", false);
		recovered.webEnvironment = "web1";
		recovered.retriedStages = ["web:test"];
		recovered.segments.unshift({ ...first.segments[0], environmentDrift: true });
		const legacy = sample("d", "case", false);
		legacy.retriedStages = ["web:test"];
		legacy.segments.unshift(first.segments[0]);
		const files = await summarizeStability("", [first, second, recovered, legacy], async () => new Map());
		expect(files).toMatchObject([
			{
				environment: "web1",
				observations: 2,
				failed: 1,
				isolation: { missing: 0 },
				cases: [{ observations: 2, failed: 1 }],
			},
			{ environment: "web2", observations: 1, failed: 1 },
		]);
	});

	it("真实 Git 批量查找含空格路径并保留缺失对象的空版本", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		try {
			const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "version-check" });
			const path = "with space.test.ts";
			writeFileSync(join(repo.repositoryPath, path), "a");
			repo.commitAllRepositoryFilesAtDate({ message: "fixture", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });
			const tree = repo.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim();
			const blob = repo.runGit(["rev-parse", `HEAD:${path}`]).stdout.trim();
			const a = sample(tree, "case", true),
				b = sample("0".repeat(40), "case", true);
			for (const item of [a, b]) {
				item.segments = [];
				item.run.failingTestFiles = [path];
			}
			const [file] = await summarizeStability(join(repo.repositoryPath, ".git"), [a, b]);
			expect(file.revisions.map((r) => r.blob)).toEqual([blob, null]);
		} finally {
			fixture.cleanup();
		}
	});

	it("缺失报告、基础设施中断和未知版本不伪造成功，按环境分别排优先级", async () => {
		const older = sample("b", "case", true, 2);
		older.segments = [];
		older.isolation[0].hadInfraOrSignalFailure = true;
		const other = sample("x", "case", true);
		other.run.environmentKeySha256 = "other";
		const missing = sample("a", "case", true);
		missing.segments = [];
		const [first, second] = await summarizeStability("", [other, missing, older], async () => new Map());
		expect(first).toMatchObject({
			environment: "env",
			failedCandidates: 2,
			failuresWithoutCase: 2,
			measured: 0,
			failureRate: null,
			isolation: { missing: 1, infrastructure: 1, "2/2": 0 },
			cases: [],
			revisions: [{ blob: null }],
		});
		expect(second).toMatchObject({ environment: "other", failedCandidates: 1, measured: 1, failureRate: 1 });
	});
});
