import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	compatibleTrainController,
	controllerDirectory,
	observeControllerCoverage,
	readControllerHealth,
	trainHostRepositoryRoot,
} from "../../../scripts/train-controller.mjs";
import { evaluateMainlineTrainDispatchEligibility } from "../../../src/mainline-test-train/mainline-test-train-dispatch-gate";
import { hasCompleteTrainReceipts } from "../../../src/mainline-test-train/mainline-test-train-runner";
import { readMainlineTestTrainWarnings } from "../../../src/mainline-test-train/mainline-test-train-warning";
import {
	getPlatformWatermarkSlotFilePath,
	type MainlineTrainStageOutcome,
	readMainlineTrainRunRecord,
	readPlatformMainlineTrainWatermark,
	resolveMainlineTestTrainRepoStateDirectory,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import { analyzeTrainSelection } from "../../../src/mainline-test-train/selection-shadow";
import { pendingBatchSince, readTrainOutage } from "../../../src/mainline-test-train/train-supervision";
import { CORE_COMMIT_VALIDATION_SUITES } from "../../../src/validation-cache/core-commit-validation-suite-catalog";
import {
	findActiveOptInRootTestEnvironmentVariables,
	validationPlatformKey,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { CANARY_OUTCOME_FILE_ENV_VAR } from "../../git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary";
import { isRvfReviewerSession } from "../../utilities/host-test-resource-concurrency-gate";

function createObservationRepo() {
	const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "train-controller" });
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo", initialBranchName: "main" });
	const root = repo.repositoryPath;
	const common = join(root, ".git");
	const env = fixture.createIsolatedChildProcessEnvironment({}, { independentPtyHostLaunchIsExcluded: true });
	env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = join(fixture.fixtureRootDirectoryPath, "isolated-ledger");
	delete env.KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR;
	const scope = { gitCommonDirectory: common, env, platformKey: validationPlatformKey(), baseRef: "main" };
	const advance = (version: string) => {
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "src", "feature.ts"), version);
		return repo.commitAllRepositoryFilesAtDate({
			message: `work ${version}`,
			authorAndCommitterIsoDate: "2026-12-23T02:00:00Z",
		});
	};
	return { fixture, repo, root, common, env, scope, advance };
}

function createControllerRepo(packageLinks: boolean) {
	const context = createObservationRepo();
	const { fixture, root, env } = context;
	const launcher = "scripts/launch-mainline-test-train.mjs";
	const runner = "scripts/run-mainline-test-train.ts";
	const trigger = "scripts/trigger-mainline-test-train-debounced.ts";
	const metaPath = join(fixture.fixtureRootDirectoryPath, "cli-inputs.json");
	execFileSync(
		resolve("node_modules/esbuild/bin/esbuild"),
		[
			runner,
			trigger,
			"scripts/plan-train-shadow.ts",
			"--bundle",
			"--platform=node",
			"--packages=external",
			"--format=esm",
			`--outdir=${join(fixture.fixtureRootDirectoryPath, "unused")}`,
			`--metafile=${metaPath}`,
		],
		{ cwd: process.cwd(), timeout: 30_000, killSignal: "SIGKILL", stdio: "pipe" },
	);
	const metafile = JSON.parse(readFileSync(metaPath, "utf8"));
	// 只复制两个真实 CLI 的本仓代码依赖；列车和 npm 不能向调用仓库写入。
	for (const path of [
		...Object.keys(metafile.inputs),
		launcher,
		// canary 作为独立命令执行，不再由列车入口静态导入。兼容性检查仍核对它的内容。
		"test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts",
		"test/mainline-test-train-policy.json",
		"package.json",
		"tsconfig.json",
		"tsconfig.base.json",
	]) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		copyFileSync(resolve(path), join(root, path));
	}
	if (packageLinks) {
		mkdirSync(join(root, "node_modules"));
		for (const name of readdirSync(resolve("node_modules"))) {
			if (!name.startsWith(".")) symlinkSync(resolve("node_modules", name), join(root, "node_modules", name), "dir");
		}
	} else symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
	writeFileSync(join(root, ".gitignore"), "node_modules\n");
	for (const key of findActiveOptInRootTestEnvironmentVariables(env)) delete env[key];
	env.KANBAN_SHARED_VALIDATION_RECEIPT_STORE_DIR = join(fixture.fixtureRootDirectoryPath, "isolated-receipts");
	const execute = (...args: string[]) =>
		spawnSync(process.execPath, args, { cwd: root, env, timeout: 60_000, encoding: "utf8" });
	return {
		...context,
		runner,
		trigger,
		invoke: (role: string, ...args: string[]) => execute(launcher, role, ...args),
	};
}

/** 用真实引导、独立 Git 工作树、npm 子进程、调度器、命令记录和收据。只有套件本身用隔离的可控结果。 */
function createRecoveryScenario({ packageLinks = false } = {}) {
	const context = createControllerRepo(packageLinks);
	const { root, fixture, advance } = context;
	const log = join(fixture.fixtureRootDirectoryPath, "invocations.jsonl");
	const scripts = Object.fromEntries(
		["test:full", "test:guarded", "test:policy", "web:test:full", "web:typecheck", "typecheck", "lint"].map(
			(stage) => [stage, `node fixture-stage.mjs ${stage}`],
		),
	);
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "controller-fixture", type: "module", scripts }));
	const policyPath = join(root, "test", "mainline-test-train-policy.json");
	const policy = JSON.parse(readFileSync(policyPath, "utf8"));
	policy.alertRemediationDispatch.enabled = false;
	writeFileSync(policyPath, JSON.stringify(policy));
	mkdirSync(join(root, "web-ui", "src"), { recursive: true });
	writeFileSync(join(root, "web-ui", "package.json"), JSON.stringify({ name: "web-fixture" }));
	writeFileSync(join(root, "web-ui", "src", "fixture.test.ts"), "export {};");
	writeFileSync(join(root, "test", "fixture.test.ts"), 'import "../src/feature";');
	writeFileSync(
		join(root, "fixture-stage.mjs"),
		`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const version = readFileSync("src/feature.ts", "utf8");
const stage = process.argv[2];
const project = process.argv[process.argv.indexOf("--project")+1];
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ version, stage, project, cwd: process.cwd() }) + "\\n");
const report = process.argv.find(arg => arg.startsWith("--outputFile="))?.slice("--outputFile=".length);
if (report) writeFileSync(report, JSON.stringify({ testResults: [{
	name: join(process.cwd(), stage === "web:test:full" ? "web-ui/src/fixture.test.ts" : "test/fixture.test.ts"),
	status: "passed",
}] }));
const canary = process.env[${JSON.stringify(CANARY_OUTCOME_FILE_ENV_VAR)}];
if (canary) writeFileSync(canary, JSON.stringify({
	exitCode: 0, originalChildExitCode: 0, originalChildSignal: null, spawnError: false, canaryDrifted: false,
	postSlotBaselineMatched: true, postExecBaselineMatched: true,
}));
if (version === "red" && stage === "lint") process.exitCode = 1;
`,
	);
	return {
		...context,
		initial: advance("0"),
		calls: () =>
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { version: string; stage: string; cwd: string }),
	};
}

describe("集中列车入口回退", () => {
	it("同一宿主其他 Node 补丁和 ABI 的不可用观察可见，不跨环境选用可执行副本", async () => {
		const { common, scope, advance } = createObservationRepo();
		const initial = advance("0");
		const major = process.versions.node.startsWith("22.") ? 24 : 22;
		const runtime = `${process.platform}-${process.arch}-v${major}.0.1-999`;
		const other = join(dirname(controllerDirectory(common)), runtime);
		mkdirSync(other, { recursive: true });
		writeFileSync(
			join(other, "health.json"),
			JSON.stringify({ status: "unavailable", at: 50, since: 20, last: "b".repeat(40) }),
		);
		writeFileSync(join(other, "verified.json"), JSON.stringify({ source: "a".repeat(40) }));
		expect(readControllerHealth(common)).toMatchObject({
			status: "unavailable",
			pendingSinceMs: 20,
			verifiedSource: null,
		});
		expect(await readTrainOutage(scope)).toBe("environment_blocked");
		expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([
			{
				reason: "environment_blocked",
				sinceMs: 20,
				platformKey: `${process.platform}-${process.arch}-node${major}`,
			},
		]);
		// 迟到的旧成功不能抹掉后发故障；本地 tip 仅是观察，不能否决已核实的 Remote-first 绿灯。
		observeControllerCoverage(common, 49, initial, false, true);
		expect(readControllerHealth(common).pendingSinceMs).toBe(20);
		observeControllerCoverage(common, 51, initial, false, false);
		expect(readControllerHealth(common).pendingSinceMs).toBe(20);
		observeControllerCoverage(common, 51, initial, false, true);
		expect(readControllerHealth(common).pendingSinceMs).toBeNull();
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
	});

	it("恢复载入但还没有成功发车时继续显示待补验状态，合并观测不因重启丢失", async () => {
		const { repo, root, common, scope, advance } = createObservationRepo();
		const initial = advance("0");
		repo.runGit(["checkout", "-b", "topic"]);
		writeFileSync(join(root, "guide.md"), "notes");
		repo.commitAllRepositoryFilesAtDate({ message: "notes", authorAndCommitterIsoDate: "2026-12-23T02:01:00Z" });
		repo.runGit(["checkout", "main"]);
		repo.runGit(["merge", "--no-ff", "--no-commit", "topic"]);
		const merge = advance("merge-only");
		const dir = controllerDirectory(common);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "health.json"),
			JSON.stringify({
				status: "current",
				at: 60,
				since: 20,
				first: merge,
				last: merge,
			}),
		);
		expect.soft(await readTrainOutage(scope)).toBe("stalled");
		expect.soft(await readMainlineTestTrainWarnings(scope)).toMatchObject([{ reason: "stalled", sinceMs: 20 }]);
		expect(await pendingBatchSince(scope, [merge], 100, initial, false)).toBe(20);
		const result = await evaluateMainlineTrainDispatchEligibility({
			repositoryPath: root,
			targetCommitSha: merge,
			latestRun: null,
			watermark: {
				lastGreenCommitSha: initial,
				lastGreenTreeOid: repo.runGit(["rev-parse", `${initial}^{tree}`]).stdout.trim(),
				platformKey: scope.platformKey,
				osPlatform: process.platform,
				cpuArch: process.arch,
				nodeVersion: process.version,
				environmentKeySha256: "a".repeat(64),
				lastGreenContentManifestSha256: "b".repeat(64),
				verifiedAtIso: new Date(0).toISOString(),
				trainRunId: "previous",
				receiptPaths: {},
			},
			nowMs: 20 + 360 * 60_000,
			batchClock: (commits, at, baseline) => pendingBatchSince(scope, commits, at, baseline, false),
		});
		expect(result).toMatchObject({
			eligible: true,
			deltaEvaluationReason: "max_wait_elapsed",
			delta: { effectiveCommitCount: 0, pendingCommitShas: [], pendingSinceMs: 20 },
		});
	});

	it("旧控制器归因和执行共用宿主根，源码入口保持原相对位置", () => {
		const bundled = "file:///repo/.git/kanban-train-controller/runtime/version/engine-run.mjs";
		expect(
			trainHostRepositoryRoot(bundled, "/repo/.git/kanban-train-controller/runtime/version/verified-run.mjs"),
		).toBe(process.cwd());
		expect(
			trainHostRepositoryRoot(bundled, "/repo/.git/kanban-train-controller/runtime/version/verified-trigger.mjs"),
		).toBe(process.cwd());
		expect(trainHostRepositoryRoot("file:///repo/src/mainline-test-train/triage.ts", "/repo/scripts/train.ts")).toBe(
			"/repo",
		);
	});

	it("使用真实独立 Git 目录，链接工作树不能改写主仓控制器的可用性", { timeout: 45_000 }, () => {
		const { repo, fixture, root, runner, invoke, env } = createRecoveryScenario();
		const common = join(fixture.fixtureRootDirectoryPath, "main-git");
		repo.runGit(["init", "--separate-git-dir", common]);
		writeFileSync(join(root, runner), "throw new Error('failed to load');");
		for (const role of ["status", "run"]) {
			const failed = invoke(role);
			expect(failed.status).toBe(3);
			expect.soft(failed.stderr.match(/Error: failed to load/gu)).toHaveLength(1);
			expect(failed.stdout).toBe("");
		}
		const health = readControllerHealth(common);
		expect(health.status).toBe("unavailable");
		const { worktreePath } = repo.createLinkedWorktree({ worktreeDirectoryName: "linked", branchName: "linked" });
		symlinkSync(resolve("node_modules"), join(worktreePath, "node_modules"), "dir");
		writeFileSync(join(worktreePath, runner), "throw new Error('linked entry failed');");
		const result = spawnSync(process.execPath, ["scripts/launch-mainline-test-train.mjs", "run"], {
			cwd: worktreePath,
			env,
			timeout: 30_000,
			encoding: "utf8",
		});
		expect(result.status).toBe(3);
		expect(result.stderr).toContain("Error: linked entry failed");
		expect(readControllerHealth(common)).toEqual(health);
	});

	it("健康入口只加载一次，审核席依然由正式 CLI 拒绝发车", { timeout: 45_000 }, () => {
		const { root, fixture, runner, invoke, env } = createRecoveryScenario();
		const path = join(root, runner);
		const marker = join(fixture.fixtureRootDirectoryPath, "imports");
		writeFileSync(
			path,
			`import { appendFileSync as mark } from "node:fs";\nmark(${JSON.stringify(marker)}, "loaded\\n");\n${readFileSync(path, "utf8")}`,
		);
		env.KANBAN_RVF_REVIEWER_SESSION = "1";
		const result = invoke("run", "--no-triage");
		expect(result.status, result.stderr).toBe(2);
		expect(result.stderr).toContain("KANBAN_RVF_REVIEWER_SESSION=1");
		expect(readFileSync(marker, "utf8")).toBe("loaded\n");
	});

	it.skipIf(isRvfReviewerSession())(
		"完全停摆期间的十份改动由旧控制器集中补验，保留真实失败，外围缺失与关键缺证分开处理",
		{ timeout: 180_000 },
		async () => {
			const { root, common, runner, trigger, initial, invoke, repo, scope, env, calls, advance } =
				createRecoveryScenario();
			const first = invoke("run", "--no-triage");
			expect(first.status, first.stderr + first.stdout).toBe(0);
			expect(JSON.parse(first.stdout)).toMatchObject({ outcome: "passed", targetCommitSha: initial });
			expect(readControllerHealth(common)).toMatchObject({ status: "current", verifiedSource: initial });
			const baseline = await readPlatformMainlineTrainWatermark(scope);
			expect(baseline?.watermark?.lastGreenCommitSha).toBe(initial);
			const before = calls().length;
			const dir = resolveMainlineTestTrainRepoStateDirectory(scope);
			// 报告目录不可写，现有收据及绿点不得受影响。
			renameSync(join(dir, "selection-shadow"), join(dir, "old-shadow"));
			writeFileSync(join(dir, "selection-shadow"), "offline");
			for (const path of [runner, trigger]) writeFileSync(join(root, path), "throw new Error('入口故障');\n");
			repo.runGit(["config", "--local", "kanban.mainlineTestTrain.stableController", "false"]);
			const additions: string[] = [];
			for (let version = 1; version <= 10; version++) {
				additions.push(advance(String(version)));
				if (version === 1 || version === 10) expect(invoke("trigger").status).toBe(3);
			}
			const outage = readControllerHealth(common);
			expect(outage).toMatchObject({
				status: "unavailable",
				firstObservedLocalTip: additions[0],
				lastObservedLocalTip: additions[9],
			});
			expect(await readTrainOutage(scope)).toBe("environment_blocked");
			expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([
				{ reason: "environment_blocked", severity: "error", sinceMs: outage.pendingSinceMs },
			]);
			const now = Date.now();
			expect(await pendingBatchSince(scope, additions, now, initial, false)).toBe(outage.pendingSinceMs);
			expect(await pendingBatchSince(scope, additions.slice(1), now, additions[0], false)).toBe(now);
			expect(await readPlatformMainlineTrainWatermark(scope)).toEqual(baseline);
			expect(calls()).toHaveLength(before);
			repo.runGit(["config", "--local", "kanban.mainlineTestTrain.stableController", "true"]);
			const loaded = invoke("trigger", "--invalid-fixture-argument");
			expect(loaded.status).toBe(1);
			expect(readControllerHealth(common)).toMatchObject({
				status: "fallback",
				pendingSinceMs: outage.pendingSinceMs,
			});
			expect(await readTrainOutage(scope)).toBe("stalled");
			expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([
				{ reason: "stalled", sinceMs: outage.pendingSinceMs },
			]);
			expect(calls()).toHaveLength(before);
			const recovery = invoke("trigger", "--debounce-seconds", "0", "--max-debounce-seconds", "0");
			expect(recovery.status, recovery.stderr + recovery.stdout).toBe(0);
			const result = JSON.parse(recovery.stdout);
			expect(result).toMatchObject({ outcome: "completed_passed", runsExecuted: 1 });
			const covered = await readMainlineTrainRunRecord({ ...scope, runId: result.lastRunId });
			expect(covered).toMatchObject({
				previousWatermarkCommitSha: initial,
				batchedCommitShas: additions,
				status: "passed",
			});
			const latest = await readPlatformMainlineTrainWatermark(scope);
			expect(latest?.watermark?.lastGreenCommitSha).toBe(additions[9]);
			expect(readControllerHealth(common)).toMatchObject({ status: "fallback", pendingSinceMs: null });
			expect(await readTrainOutage(scope)).toBeNull();
			expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
			const recovered = calls().slice(before);
			expect(recovered.filter((entry) => entry.stage === "test:full")).toHaveLength(3);
			expect(recovered.every((entry) => entry.version === "10" && entry.cwd !== root)).toBe(true);
			// 非默认测试开关使根收据不可签发，其他阶段保留但不推进水位。
			advance("partial");
			env.KANBAN_TEST_FIXTURE_NONDEFAULT = "1";
			const partial = invoke("run", "--no-triage");
			delete env.KANBAN_TEST_FIXTURE_NONDEFAULT;
			expect(partial.status, partial.stderr + partial.stdout).toBe(1);
			expect(JSON.parse(partial.stdout)).toMatchObject({ outcome: "aborted" });
			expect(await readPlatformMainlineTrainWatermark(scope)).toEqual(latest);
			const red = advance("red");
			const failed = invoke("run", "--no-triage");
			expect(failed.status, failed.stderr + failed.stdout).toBe(1);
			const failure = JSON.parse(failed.stdout);
			expect(failure).toMatchObject({ outcome: "failed", targetCommitSha: red });
			expect(await readPlatformMainlineTrainWatermark(scope)).toMatchObject({
				latestRunId: failure.runId,
				watermark: { lastGreenCommitSha: additions[9] },
			});
			expect(calls().filter((entry) => entry.stage === "lint" && entry.version === "red")).toHaveLength(1);
			// 槽位损坏时旧控制器既不回到冷启动，也不覆盖坏记录。
			const slot = getPlatformWatermarkSlotFilePath(dir, scope.baseRef, scope.platformKey);
			writeFileSync(slot, "corrupt");
			const callsBefore = calls().length;
			const blocked = invoke("run", "--no-triage");
			expect(blocked.status, blocked.stderr + blocked.stdout).toBe(3);
			expect(JSON.parse(blocked.stdout)).toMatchObject({ outcome: "environment_blocked" });
			expect(readFileSync(slot, "utf8")).toBe("corrupt");
			expect(calls()).toHaveLength(callsBefore);
		},
	);

	it.skipIf(isRvfReviewerSession())(
		"已启动的非零退出不重试，入口加载故障才选用本机经核实的兼容版本",
		{ timeout: 120_000 },
		async () => {
			const {
				root,
				common,
				runner,
				trigger,
				initial: source,
				invoke,
				advance,
				calls,
				scope,
			} = createRecoveryScenario({ packageLinks: true });
			const dir = controllerDirectory(common);
			// 故障观测文件不可写时，当前合格版本应照常原子归档。
			mkdirSync(join(dir, "health.json"), { recursive: true });
			const captured = invoke("run", "--no-triage");
			expect(captured.status, captured.stderr).toBe(0);
			expect(readControllerHealth(common).verifiedSource).toBe(source);
			rmdirSync(join(dir, "health.json"));
			writeFileSync(join(dir, "health.json"), JSON.stringify({ status: "current", at: Date.now() }));
			const pointer = JSON.parse(readFileSync(join(dir, "verified.json"), "utf8"));
			expect(lstatSync(join(dir, pointer.digest, "node_modules", "bindings")).isDirectory()).toBe(true);
			const stable = join(dir, pointer.digest, "verified-run.mjs");
			expect(compatibleTrainController(root, stable)).toBe(true);

			const watermark = (await readPlatformMainlineTrainWatermark(scope))?.watermark;
			if (!watermark) throw new Error("缺少初始完整绿灯水位");
			const target = advance("red");
			const selection = {
				...scope,
				hostRoot: root,
				worktree: root,
				target,
				watermark,
				environmentKey: watermark.environmentKeySha256,
				signal: new AbortController().signal,
			};
			expect(await analyzeTrainSelection(selection)).toMatchObject({
				changed: ["src/feature.ts"],
				selected: expect.arrayContaining(["test/fixture.test.ts"]),
			});
			expect(await analyzeTrainSelection({ ...selection, watermark: { ...watermark, receiptPaths: {} } })).toEqual({
				unavailable: "unverified_baseline",
			});
			const receipt = watermark.receiptPaths["root-tests"];
			renameSync(receipt, `${receipt}.held`);
			try {
				expect(await analyzeTrainSelection(selection)).toEqual({ unavailable: "baseline_receipt_unavailable" });
			} finally {
				renameSync(`${receipt}.held`, receipt);
			}
			const started = invoke("run", "--no-triage");
			expect(started.status).toBe(1);
			expect(JSON.parse(started.stdout)).toMatchObject({ outcome: "failed" });
			expect(calls().filter((entry) => entry.stage === "lint" && entry.version === "red")).toHaveLength(1);
			expect(started.stderr).not.toContain("使用已验证列车执行器");
			expect(readControllerHealth(common).status).toBe("current");
			for (const path of [runner, trigger]) writeFileSync(join(root, path), "throw new Error('入口加载失败');\n");
			for (const role of ["run", "trigger"]) {
				const fallback = invoke(role, "--help");
				expect(fallback.status, fallback.stderr).toBe(0);
				expect(fallback.stderr).toContain("使用已验证列车执行器");
				expect(fallback.stdout).toContain("用法");
			}
			// 查询和试运行不能改状态。运行代码、目标测试变化不要求回退到旧测试。
			expect(readControllerHealth(common).status).toBe("current");
			writeFileSync(join(root, "test", "new.test.ts"), "export {};");
			expect(compatibleTrainController(root, stable)).toBe(true);
			const degraded = invoke("trigger", "--invalid-fixture-argument");
			expect(degraded.status).toBe(1);
			expect(degraded.stderr).toContain("Error: 入口加载失败");
			expect(degraded.stderr).toContain("[train:trigger]");
			expect(degraded.stderr).not.toContain("    at ");
			expect(readControllerHealth(common).status).toBe("fallback");

			for (const file of ["packaged-targets.ts", "packaged-integration.ts", "integration-results.ts"]) {
				const path = join(root, "src/mainline-test-train", file);
				const previous = readFileSync(path);
				writeFileSync(path, "changed packaged coverage");
				expect(compatibleTrainController(root, stable)).toBe(false);
				writeFileSync(path, previous);
			}
			const catalog = join(root, "src/validation-cache/core-commit-validation-suite-catalog.ts");
			const contract = readFileSync(catalog);
			writeFileSync(catalog, "changed coverage");
			expect(compatibleTrainController(root, stable)).toBe(false);
			expect(invoke("run", "--invalid-fixture-argument").status).toBe(3);
			const unavailable = readControllerHealth(common);
			expect(unavailable.status).toBe("unavailable");
			expect(unavailable.pendingSinceMs).toBeGreaterThan(0);
			writeFileSync(catalog, contract);
			writeFileSync(stable, 'process.stdout.write("should-not-run");');
			const corrupted = invoke("run", "--invalid-fixture-argument");
			expect(corrupted.status).toBe(3);
			expect(corrupted.stdout).toBe("");
			expect(readControllerHealth(common).pendingSinceMs).toBe(unavailable.pendingSinceMs);
		},
	);

	it("缺少外围报告仍可完整覆盖，阶段缺失、重复、无收据、失败均不能推进严格水位", () => {
		const stages: MainlineTrainStageOutcome[] = CORE_COMMIT_VALIDATION_SUITES.map(({ suiteScope }) => ({
			stage: suiteScope,
			status: "passed",
			exitCode: 0,
			durationMs: 1,
			receiptPath: suiteScope,
			failingTestFiles: [],
			errorSummary: null,
		}));
		expect(hasCompleteTrainReceipts(stages, true)).toBe(false);
		stages.push({ ...stages[0], stage: "packaged-browser-acceptance", status: "reused" });
		expect(hasCompleteTrainReceipts(stages, true)).toBe(true);
		expect(hasCompleteTrainReceipts([stages[1], ...stages.slice(1)], true)).toBe(false);
		expect(hasCompleteTrainReceipts([{ ...stages[0], receiptPath: null }, ...stages.slice(1)], true)).toBe(false);
		expect(hasCompleteTrainReceipts([{ ...stages[0], status: "failed" }, ...stages.slice(1)], true)).toBe(false);
		expect(hasCompleteTrainReceipts([{ ...stages[0], exitCode: 2 }, ...stages.slice(1)], true)).toBe(false);
	});
});
