import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TestModule, Vitest } from "vitest/node";
import { distribution, summarizeResources, trainProfile } from "../../../scripts/train-profile";
import TrainVitestReporter from "../../../scripts/train-vitest-reporter";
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
import { splitFilesIntoDeterministicSubBatches } from "../../../src/validation-cache/incremental-full-suite-ledger";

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
				result: () => ({ state }),
				diagnostic: () => ({ duration: NaN }),
			}));
			reporter.onTestRunEnd([
				{
					moduleId: join(process.cwd(), "fixture.ts"),
					diagnostic: () => ({ duration: -10, setupDuration: 0 }),
					children: { allTests: () => tests },
				} as unknown as TestModule,
			]);
			reporter.onTestRunEnd([]);
			expect(JSON.parse(readFileSync(`${outputFile}.metrics`, "utf8"))).toMatchObject([
				{
					durationMs: null,
					setupMs: 0,
					failed: 1,
					skipped: 1,
					executedIds: [expect.stringMatching(/^[0-9a-f]{24}$/u)],
					failedCases: [{ id: expect.any(String), name: "case0" }],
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
