import { execFileSync, spawn } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runIncrementalFullCheckCli } from "../../../scripts/run-incremental-full-check";
import { runMainlineTestTrain } from "../../../src/mainline-test-train/mainline-test-train-runner";
import {
	readIncrementalFullSuiteLedger,
	resolveIncrementalLedgerFilePath,
} from "../../../src/validation-cache/incremental-full-suite-ledger";
import {
	capturePackagedCliSnapshot,
	discoverReusableSharedValidationReceiptPathsForCandidate,
	findActiveOptInRootTestEnvironmentVariables,
	sharedValidationReceiptSchema,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import * as validationIo from "../../../src/validation-cache/validation-cache-io";
import { createTemporaryValidationWorktree } from "../../../src/validation-cache/validation-worktree";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { createSpawnedChildProcessRegistrySigkilledAfterEachTest } from "../../integration/runtime-integration-test-spawned-child-process-lifecycle";
import { acquireHostTestResourceSlot, isRvfReviewerSession } from "../../utilities/host-test-resource-concurrency-gate";
import { judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline } from "../../utilities/load-sensitive-wall-clock-two-tier-deadline";

const packagedFile = "test/integration/duplicate-project-consolidation-packaged-runtime.integration.test.ts";
const laterFile = "test/integration/later.integration.test.ts";
const canary = "test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts";
const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];
const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(async () => {
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	while (activeFixtures.length) activeFixtures.pop()?.cleanup();
});

function createFixture(separateDependencies = false, multipleRootFiles = false, laterProject = false) {
	const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "inc-root-" });
	activeFixtures.push(fixture);
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "main", initialBranchName: "main" });
	const main = repo.repositoryPath;
	const receiptRoot = join(fixture.fixtureRootDirectoryPath, "receipts");
	const events = join(fixture.fixtureRootDirectoryPath, "events");
	const observation = join(realpathSync(fixture.fixtureRootDirectoryPath), "kanban-check-task-abc123");
	mkdirSync(observation);
	const env = fixture.createIsolatedChildProcessEnvironment(
		{
			KANBAN_SHARED_VALIDATION_RECEIPTS: "on",
			KANBAN_SHARED_VALIDATION_RECEIPT_STORE_DIR: receiptRoot,
			KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(fixture.isolatedHomeDirectoryPath, "relations"),
		},
		{ independentPtyHostLaunchIsExcluded: true },
	);
	for (const key of findActiveOptInRootTestEnvironmentVariables(env)) delete env[key];

	// 使用真实 canary、Vitest 与断点 CLI，只把候选缩小到一个默认用例和一个按 dist 启用的串行用例。
	for (const dir of [dirname(packagedFile), dirname(canary), "src", "dist", "scripts", "test/output-mode"]) {
		mkdirSync(join(main, dir), { recursive: true });
	}
	for (const relativePath of ["src/core", "src/validation-cache", "test/utilities"]) {
		symlinkSync(resolve(relativePath), join(main, relativePath));
	}
	function installTestTools(root: string, metadata: string) {
		mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
		for (const relativePath of ["node_modules/tsx", "node_modules/vitest", "node_modules/.bin/vitest"]) {
			symlinkSync(resolve(relativePath), join(root, relativePath));
		}
		writeFileSync(join(root, "node_modules/.package-lock.json"), metadata);
	}
	installTestTools(main, "{}");
	copyFileSync(resolve(canary), join(main, canary));
	const serialInventory = "test/runtime-integration-serial-files.ts";
	copyFileSync(resolve(serialInventory), join(main, serialInventory));
	// 普通入口按脚本真实位置确定工作树，增量入口按 cwd。让两个入口在同一份真实 Git 候选上运行。
	copyFileSync(resolve("scripts/run-resource-gated-command.ts"), join(main, "scripts/run-resource-gated-command.ts"));
	const reporter = "test/output-mode/development-validation-reporter.ts";
	copyFileSync(resolve(reporter), join(main, reporter));
	writeFileSync(
		join(main, "scripts/run-incremental-full-check.ts"),
		`import {runIncrementalFullCheckCli} from ${JSON.stringify(resolve("scripts/run-incremental-full-check.ts"))};
process.exitCode=await runIncrementalFullCheckCli();`,
	);
	writeFileSync(join(main, "test/output-mode/run-check-biome.ts"), 'process.stdout.write("biome-proof");');
	writeFileSync(join(main, ".gitignore"), "dist\nnode_modules\n");
	writeFileSync(join(main, "dist/cli.js"), "protected");
	const policy = resolve("test/git-repository-mutation-safety/verify-test-git-repository-mutation-safety-policy.ts");
	writeFileSync(
		join(main, "policy.mjs"),
		`
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
if (process.env.FIXTURE_MODE === "static") writeFileSync("new-wip", "preserve");
if (process.env.FIXTURE_MODE === "plain-exit") process.exitCode = 143;
if (process.env.FIXTURE_MODE === "nested-tool-unavailable") {
	const child = spawnSync(process.execPath, ["--import", "tsx", "scripts/run-resource-gated-command.ts", "typecheck"],
		{ stdio: "inherit" });
	process.exitCode = child.status ?? 1;
}
if (process.env.npm_lifecycle_event === "typecheck") process.stdout.write("typecheck-proof");
`,
	);
	writeFileSync(
		join(main, "package.json"),
		JSON.stringify({
			type: "module",
			scripts: {
				lint: "node policy.mjs",
				typecheck: "node policy.mjs",
				"web:typecheck": "node policy.mjs",
				"web:test:full": "node web.mjs",
				"test:policy": `node --import tsx "${policy}" && node policy.mjs`,
			},
		}),
	);
	writeFileSync(
		join(main, "vitest.config.ts"),
		`
export default {test: { projects: [
	{test: { name: "precommit-safe", include: ["test/*.test.ts"] }},
	{test: { name: "runtime-integration-parallel", include: [${JSON.stringify(laterFile)}] }},
	{test: { name: "runtime-integration-serial", include: [${JSON.stringify(packagedFile)}] }},
] }};
`,
	);
	const common = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
const packaged = existsSync("dist/cli.js");
const mode = process.env.FIXTURE_MODE;
if (mode === "supervised" && (process.env.KANBAN_COMMAND_EXECUTION_ID || process.env.KANBAN_3484_SERVICE_RUNTIME_PORT ||
	process.env.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY)) throw new Error("deployment-env-leaked");
function event(label) {
	appendFileSync(${JSON.stringify(events)}, [label, process.cwd(), packaged].join("|") + "\\n");
}
`;
	writeFileSync(
		join(main, packagedFile),
		`${common}
event("collect");
it.skipIf(!packaged || mode === "skip")("packaged-only-proof", () => {
	event("packaged");
	if (mode === "wait-update") expect(readFileSync("dist/cli.js", "utf8")).toBe("replacement");
	if (mode === "packaged-change") {
		writeFileSync("dist/cli.js", "do not trust this version");
		writeFileSync("dist/cli.js", "protected");
	}
	process.stdout.write("packaged-output-only");
	expect(mode).not.toBe("packaged-fail");
});
`,
	);
	writeFileSync(
		join(main, "test/default.test.ts"),
		`${common}
it("default-proof", async () => {
	event("default");
	process.stdout.write("default-output");
	if (mode === "interrupt") await new Promise(() => {});
	expect(mode).not.toBe("failure-interrupt");
	if (mode === "candidate") writeFileSync("drift", "dirty");
	if (mode === "dependencies") writeFileSync("node_modules/.package-lock.json", "changed");
	if (mode === "source") writeFileSync(process.env.FIXTURE_TASK + "/new-wip", "preserve");
	if (mode === "after-packaged") writeFileSync(process.env.FIXTURE_TASK + "/dist/cli.js", "replacement");
	expect(mode).not.toBe("fail");
	expect(mode).not.toBe("two-failures");
});
`,
	);
	if (multipleRootFiles) {
		writeFileSync(
			join(main, "test/carried.test.ts"),
			`${common}
it("carried", () => { event("carried"); });
`,
		);
		writeFileSync(
			join(main, "test/another.test.ts"),
			`${common}
it("other-assertion", () => { event("another"); });
it.skipIf(mode === "skip-failure")("occasionally-fails", () => {
	event("rechecked");
	expect(mode).not.toBe("two-failures");
});
`,
		);
	}
	if (laterProject) {
		writeFileSync(
			join(main, laterFile),
			`${common}
it("unrelated", () => { event("later"); });
it.skipIf(mode === "skip-later")("later-failure", () => {
	event("later-proof");
	expect(mode).not.toBe("fail-later");
});
`,
		);
	}
	const webTest = "web-ui/src/utils/format-compact-elapsed.test.ts";
	writeFileSync(
		join(main, "web.mjs"),
		`
import {writeFileSync,appendFileSync} from "node:fs";
appendFileSync(${JSON.stringify(events)}, "web\\n");
writeFileSync(process.env.KANBAN_HANDBACK_REPORT,JSON.stringify({complete:true,files:[{
	file:${JSON.stringify(webTest)},passed:1,total:2,failures:[{test:"f".repeat(64),line:14,column:4,error:"a".repeat(64),
	source:"8be249b586590a98e5b1962fa80fbdab05299a0da58e73b5fa2635b641cfbaae"}]
}]}));
process.exitCode=1;
`,
	);
	writeFileSync(
		join(main, "capture.mts"),
		`
import {runIncrementalFullCheckCli} from ${JSON.stringify(resolve("scripts/run-incremental-full-check.ts"))};
const coverage={rootFiles:[],webFiles:[${JSON.stringify(webTest)}],segments:[],
 completedStatic:process.env.RESUME_PACKAGE_ONLY ? new Set(["lint","typecheck","web:typecheck","test:policy"]) : undefined,
 completed:process.env.RESUME_PACKAGE_ONLY ? new Set([${JSON.stringify(webTest)}, "test/default.test.ts", ${JSON.stringify(packagedFile)}])
 :process.env.RESUME_WEB ? new Set([${JSON.stringify(webTest)}]):undefined};
process.exitCode=await runIncrementalFullCheckCli(["--ledger","fixture"],coverage);
process.stdout.write(JSON.stringify(coverage.segments.map(s=>s.name)));
`,
	);
	const candidate = repo.commitAllRepositoryFilesAtDate({
		message: "candidate",
		authorAndCommitterIsoDate: "2026-12-01T00:00:00Z",
	});
	const { worktreePath: task } = repo.createLinkedWorktree({ worktreeDirectoryName: "task", branchName: "task" });
	symlinkSync(join(main, "dist"), join(task, "dist"));
	if (separateDependencies) installTestTools(task, '{"task":true}');
	else symlinkSync(join(main, "node_modules"), join(task, "node_modules"));
	const worktrees = () => repo.runGit(["worktree", "list", "--porcelain"]).stdout;
	function inspectForDeployment(commit: string, receipt: string, label: string) {
		const plan = join(fixture.fixtureRootDirectoryPath, "plan.json");
		const output = join(fixture.fixtureRootDirectoryPath, label);
		writeFileSync(
			plan,
			JSON.stringify({
				schemaVersion: 1,
				commands: [{ name: "runtime-tests", argv: [join(dirname(process.execPath), "npm"), "run", "test"] }],
			}),
		);
		execFileSync(
			process.execPath,
			[
				resolve(
					".codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs",
				),
				"--inspect-only",
				"--source-checkout-path",
				task,
				"--candidate-source-commit",
				commit,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				output,
				"--validation-plan",
				plan,
				"--source-validation-evidence-file-path",
				receipt,
			],
			{ env, timeout: 30_000 },
		);
		const report = JSON.parse(readFileSync(join(output, "source-validation-evidence-reuse-report.json"), "utf8")) as {
			sourceValidationCheckResults: Array<{ decision: string }>;
		};
		return report.sourceValidationCheckResults[0].decision;
	}
	async function check(
		mode = "",
		overrides: NodeJS.ProcessEnv = {},
		entry?: "check:full" | "test:full" | "reset" | "other-reset",
	) {
		const before = worktrees();
		const originalCli = readFileSync(join(main, "dist/cli.js"), "utf8");
		const child = spawn(
			process.execPath,
			[
				"--import",
				"tsx",
				...(entry === "check:full" || entry === "test:full"
					? [join(task, "scripts/run-resource-gated-command.ts"), entry]
					: [
							mode === "capture"
								? resolve(task, "capture.mts")
								: resolve("scripts/run-incremental-full-check.ts"),
							"--ledger",
							entry === "other-reset" ? "external" : "fixture",
							"--skip-static",
							"--skip-web",
							...(entry === "reset" || entry === "other-reset" ? ["--reset"] : []),
						]),
			],
			{
				cwd: task,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...env, FIXTURE_TASK: task, FIXTURE_MODE: mode, ...overrides },
			},
		);
		children.register(child);
		let output = "";
		const interrupt = mode === "interrupt" || mode === "failure-interrupt";
		let interrupted = false;
		let repeated = false;
		function captureOutput(data: Buffer) {
			output += data.toString();
			// 由父进程等真实失败观察落盘后取消。worker 不等待自身 reporter，以免碰到批量派发的事件。
			if (
				interrupt &&
				!interrupted &&
				output.includes("default-output") &&
				(mode !== "failure-interrupt" || existsSync(join(observation, "assertion-failed.json")))
			) {
				interrupted = child.kill("SIGTERM");
			}
		}
		child.stdout.on("data", captureOutput);
		child.stderr.on("data", (data: Buffer) => {
			captureOutput(data);
			if (interrupted && !repeated && output.includes("收到 SIGTERM")) repeated = child.kill("SIGTERM");
		});
		const status = await new Promise<number | null>((resolveExit, reject) => {
			child.once("error", reject);
			child.once("close", resolveExit);
		});
		if (interrupt) expect(repeated, output).toBe(true);
		expect(worktrees()).toBe(before);
		expect(readlinkSync(join(task, "dist"))).toBe(join(main, "dist"));
		expect(readFileSync(join(main, "dist/cli.js"), "utf8")).toBe(
			["wait-update", "after-packaged"].includes(mode) ? "replacement" : originalCli,
		);
		return { status, output };
	}
	return {
		fixture,
		repo,
		main,
		task,
		candidate,
		env,
		receiptRoot,
		observation,
		discover: () => discoverReusableSharedValidationReceiptPathsForCandidate({ repositoryPath: task, env }),
		inspectForDeployment,
		check,
		ledger: () => readIncrementalFullSuiteLedger(resolveIncrementalLedgerFilePath({ ledgerId: "fixture", env })),
		events: () => (existsSync(events) ? readFileSync(events, "utf8").trim().split("\n") : []),
	};
}

it("建树残留的文件与软链只在临时目录内清理，清理失败不会覆盖原始错误", () => {
	const f = createFixture();
	vi.stubEnv("HOME", f.fixture.isolatedHomeDirectoryPath);
	let partial = "";
	const git = vi.spyOn(validationIo, "runGit").mockImplementationOnce((_, args) => {
		partial = args[3];
		writeFileSync(join(partial, "partial"), "partial");
		symlinkSync(join(f.main, "dist"), join(partial, "dist"));
		throw new Error("checkout failed");
	});
	const create = () => createTemporaryValidationWorktree(f.task, join(f.main, ".git"), f.candidate);
	expect(create).toThrow("checkout failed");
	expect(existsSync(partial)).toBe(false);
	expect(readFileSync(join(f.main, "dist/cli.js"), "utf8")).toBe("protected");
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	git.mockImplementationOnce((_, args) => {
		writeFileSync(join(args[3], ".git"), "partial");
		throw new Error("checkout failed");
	}).mockImplementationOnce(() => {
		throw new Error("remove failed");
	});
	expect(create).toThrow("checkout failed");
	expect(stderr).toHaveBeenCalledWith(expect.stringContaining("remove failed"));
});

it("审核席仍拒绝进入增量全量 CLI，早于账本与隔离工作树创建", async () => {
	vi.stubEnv("KANBAN_RVF_REVIEWER_SESSION", "1");
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	expect(await runIncrementalFullCheckCli(["--dry-run"])).toBe(2);
	expect(await runIncrementalFullCheckCli(["--direct-root"])).toBe(2);
	expect(stderr).toHaveBeenCalledWith(expect.stringContaining("已拦截"));
});

it("内部直通入口同样受看板任务裸全量拦截", async () => {
	for (const key of ["CI", "GITHUB_ACTIONS", "KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID", "KANBAN_ALLOW_FULL_TEST_SUITE"]) {
		vi.stubEnv(key, undefined);
	}
	vi.stubEnv("KANBAN_TASK_ID", "abcde");
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	expect(await runIncrementalFullCheckCli(["--direct-root"])).toBe(2);
	expect(stderr).toHaveBeenCalledWith(expect.stringContaining("已拦截"));
});

// 夹具真实调用全量入口，审核席只验证上面的拦截行为。
// 这些场景串行启动多轮真实 CLI。保留原来的整例计时告警和 CI 上限，单次子进程仍按原预算退出。
async function checkReceiptTiming(
	context: Parameters<typeof judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline>[0],
	started: number,
) {
	await judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline(
		context,
		{
			waitedForDescription: "多轮 CLI 构建、复验并核对根测试收据",
			softDeadlineMsExpectedOnUncontendedHost: 60_000,
			hardDeadlineMsOnlyExplainedByRealHangOrRegression: 240_000,
			strictAtSoftDeadlineWhenRunningInContinuousIntegration: true,
		},
		performance.now() - started,
	);
}

describe.skipIf(isRvfReviewerSession(process.env))("交回前的根测试共享收据", { timeout: 60_000 }, () => {
	it("同树续跑只补本账本的失败与未执行文件，保留整树失败原件且不签复合通过", { timeout: 250_000 }, async (context) => {
		const started = performance.now();
		const f = createFixture(false, true);
		const first = await f.check("fail");
		expect(first.status, first.output).toBe(1);
		const [failure] = await f.discover();
		const original = readFileSync(failure);
		expect((await f.ledger())?.roundHistory.at(-1)?.failedFiles).toEqual(["test/default.test.ts"]);
		const resumed = await f.check();
		expect(resumed.status, resumed.output).toBe(0);
		expect(resumed.output).toContain("incremental-composite");
		expect(resumed.output).not.toContain("已签发整树共享验证收据");
		const events = f.events();
		expect(events.filter((event) => event.startsWith("default|"))).toHaveLength(2);
		expect(events.filter((event) => event.startsWith("carried|"))).toHaveLength(1);
		const done = await f.check();
		expect(done.status, done.output).toBe(0);
		expect(f.events()).toEqual(events);
		expect(await f.discover()).toEqual([failure]);
		expect(readFileSync(failure)).toEqual(original);
		const receipt = sharedValidationReceiptSchema.parse(JSON.parse(original.toString()));
		writeFileSync(receipt.stdoutPath, "damaged");
		const corrupt = await f.check();
		expect(corrupt.status, corrupt.output).toBe(1);
		expect(f.events()).toEqual(events);
		await checkReceiptTiming(context, started);
	});
	it("同批多项失败必须全部实跑，不能以跳过其中一项或外部更新失败结束本账本", { timeout: 250_000 }, async (context) => {
		const started = performance.now();
		const f = createFixture(false, true);
		const first = await f.check("two-failures");
		expect(first.status, first.output).toBe(1);
		expect((await f.ledger())?.roundHistory.at(-1)?.failedFiles).toEqual([
			"test/another.test.ts",
			"test/default.test.ts",
		]);
		const skipped = await f.check("skip-failure");
		expect(skipped.status, skipped.output).toBe(1);
		expect(skipped.output).toContain("未完整执行上轮失败文件的断言");
		const resumed = await f.check();
		expect(resumed.status, resumed.output).toBe(0);
		expect(resumed.output).not.toContain("已签发整树共享验证收据");
		const external = await f.check("fail", {}, "other-reset");
		expect(external.status, external.output).toBe(1);
		const events = f.events();
		const stale = await f.check();
		expect(stale.status, stale.output).toBe(1);
		expect(stale.output).toContain("后发失败");
		expect(f.events()).toEqual(events);
		await checkReceiptTiming(context, started);
	});
	it("复合轮次中后续新失败也要重跑原断言，不得以部分跳过结束账本", { timeout: 250_000 }, async (context) => {
		const started = performance.now();
		const f = createFixture(false, true, true);
		const first = await f.check("fail");
		expect(first.status, first.output).toBe(1);
		const [failure] = await f.discover();
		const later = await f.check("fail-later");
		expect(later.status, later.output).toBe(1);
		expect((await f.ledger())?.roundHistory.at(-1)).toMatchObject({
			coverageMode: "incremental-composite",
			failedFiles: [laterFile],
		});
		const skipped = await f.check("skip-later");
		expect(skipped.status, skipped.output).toBe(1);
		expect(skipped.output).toContain("未完整执行上轮失败文件的断言");
		const complete = await f.check();
		expect(complete.status, complete.output).toBe(0);
		expect(f.events().filter((event) => event.startsWith("later-proof|"))).toHaveLength(2);
		expect(await f.discover()).toEqual([failure]);
		await checkReceiptTiming(context, started);
	});
	it("新树首轮直接结转且无整树收据时，仍须完整复测新失败文件", { timeout: 250_000 }, async (context) => {
		const started = performance.now();
		const f = createFixture(false, false, true);
		const first = await f.check();
		expect(first.status, first.output).toBe(0);
		const path = join(f.task, laterFile);
		writeFileSync(path, `${readFileSync(path, "utf8")}\n`);
		f.repo.commitAllRepositoryFilesAtDate({
			message: "change the later test",
			authorAndCommitterIsoDate: "2026-12-02T00:00:00Z",
			workingDirectoryPath: f.task,
		});
		const failed = await f.check("fail-later");
		expect(failed.status, failed.output).toBe(1);
		const ledger = await f.ledger();
		expect(ledger?.roundHistory.at(-1)?.coverageMode).toBe("incremental-composite");
		expect(ledger?.rootFailure).toBeUndefined();
		const skipped = await f.check("skip-later");
		expect(skipped.status, skipped.output).toBe(1);
		expect(skipped.output).toContain("未完整执行上轮失败文件的断言");
		const complete = await f.check();
		expect(complete.status, complete.output).toBe(0);
		expect(await f.discover()).toEqual([]);
		await checkReceiptTiming(context, started);
	});
	async function runWhileQueued(
		f: ReturnType<typeof createFixture>,
		mode: "wait-update" | "wait-source" | "wait-failure",
	) {
		const gate = join(f.fixture.fixtureRootDirectoryPath, "gate");
		const slot = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "fixture",
			gateRootDirectoryPath: gate,
			forceEnable: true,
		});
		const run = f.check(mode, {
			KANBAN_TEST_RESOURCE_GATE: "on",
			KANBAN_TEST_RESOURCE_GATE_DIR: gate,
			KANBAN_TEST_HEAVY_SLOT_LIMIT: "1",
			CI: undefined,
			GITHUB_ACTIONS: undefined,
		});
		try {
			await vi.waitFor(
				() => {
					expect(readdirSync(join(gate, "heavy-test/queue")).some((name) => name.endsWith(".json"))).toBe(true);
				},
				{ timeout: 20000 },
			);
			if (mode === "wait-update") writeFileSync(join(f.main, "dist/cli.js"), "replacement");
			else if (mode === "wait-source") writeFileSync(join(f.task, "new-wip"), "preserve");
			else {
				const forced = await f.check("fail", {}, "other-reset");
				expect(forced.status, forced.output).toBe(1);
			}
		} finally {
			slot.release();
			await run;
		}
		return run;
	}
	it("打包态排队期间源码已改，持槽时拒绝执行旧计划并保留 WIP", async () => {
		const f = createFixture();
		const result = await runWhileQueued(f, "wait-source");
		expect(result.status, result.output).toBe(2);
		expect(result.output).toContain("未启动旧计划");
		expect(f.events()).toEqual([]);
		expect(readFileSync(join(f.task, "new-wip"), "utf8")).toBe("preserve");
		expect(existsSync(f.receiptRoot)).toBe(false);
	});
	it("打包专项等待时同一候选出现后发失败，拒绝旁路旧绿或自动重放根套件", { timeout: 250_000 }, async (context) => {
		const started = performance.now();
		const f = createFixture();
		const initial = await f.check("", {}, "test:full");
		expect(initial.status, initial.output).toBe(0);
		const result = await runWhileQueued(f, "wait-failure");
		expect(result.status, result.output).toBe(1);
		expect(result.output).toContain("后发失败");
		expect(f.events().filter((event) => event.startsWith("default|"))).toHaveLength(2);
		// 三次真实 CLI，包含一次持槽插入的后发失败。时长不决定失败优先级。
		await judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "初次根通过、排队中写入后发失败以及原命令拒绝复用",
				softDeadlineMsExpectedOnUncontendedHost: 60_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 240_000,
			},
			performance.now() - started,
		);
	});
	it("打包态排队期间换包只验新包，缺旧版专项摘要和再次换包各只补原树专项", async () => {
		const f = createFixture();
		const initial = await runWhileQueued(f, "wait-update");
		expect(initial.status, initial.output).toBe(0);
		const ledger = await f.ledger();
		expect(ledger?.packagedCliSha256).toBe(capturePackagedCliSnapshot(f.task)?.sha256);
		const path = resolveIncrementalLedgerFilePath({ ledgerId: "fixture", env: f.env });
		writeFileSync(path, JSON.stringify({ ...ledger, schemaVersion: 1, packagedCliSha256: undefined }));
		const migrated = await f.check();
		expect(migrated.status, migrated.output).toBe(0);
		expect((await f.ledger())?.schemaVersion).toBe(2);
		writeFileSync(join(f.main, "dist/cli.js"), "next package");
		const rotated = await f.check();
		expect(rotated.status, rotated.output).toBe(0);
		expect(f.events().filter((event) => event.startsWith("packaged|"))).toHaveLength(3);
		expect(f.events().filter((event) => event.startsWith("default|"))).toHaveLength(1);
	});
	it("专项完成后隔离根运行期间换包，仅刷新专项，下轮不能用旧账本覆盖其他入口的后发失败", async () => {
		const f = createFixture();
		const result = await f.check("after-packaged");
		expect(result.status, result.output).toBe(0);
		expect(f.events().filter((event) => event.startsWith("packaged|"))).toHaveLength(2);
		expect(f.events().filter((event) => event.startsWith("default|"))).toHaveLength(1);
		expect((await f.ledger())?.packagedCliSha256).toBe(capturePackagedCliSnapshot(f.task)?.sha256);
		const forced = await f.check("fail", {}, "other-reset");
		expect(forced.status, forced.output).toBe(1);
		const events = f.events();
		const stale = await f.check();
		expect(stale.status, stale.output).toBe(1);
		expect(stale.output).toContain("后发失败");
		expect(f.events()).toEqual(events);
		expect((await f.ledger())?.roundHistory.at(-1)?.allPassed).toBe(false);
	});
	it(
		"普通全量在原树补测并从隔离树签发严格收据，普通和增量入口复用时仍执行打包态义务",
		{ timeout: 250_000 },
		async (context) => {
			const started = performance.now();
			const f = createFixture();
			const inherited = {
				KANBAN_COMMAND_EXECUTION_ID: "old-operation",
				KANBAN_3484_SERVICE_RUNTIME_PORT: "3484",
				KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY: "/unused/dist",
			};
			const initial = await f.check("supervised", inherited, "check:full");
			expect(initial.status, initial.output).toBe(0);
			const receiptPath = initial.output.match(/已签发整树共享验证收据：(.+)/u)?.[1]?.trim();
			expect(receiptPath, initial.output).toBeTruthy();
			const receipt = sharedValidationReceiptSchema.parse(JSON.parse(readFileSync(receiptPath ?? "", "utf8")));
			expect(receipt).toMatchObject({
				producerKind: "manual-check",
				suiteScope: "root-tests",
				status: "passed",
				commitSha: f.candidate,
			});
			expect(readFileSync(receipt.stdoutPath, "utf8")).not.toContain("packaged-output-only");
			expect(f.events()[2]).toMatch(/^default\|.+\|false$/u);
			const warm = await f.check("supervised", inherited, "check:full");
			expect(warm.status, warm.output).toBe(0);
			expect(warm.output).toContain("biome-proof");
			expect(warm.output).toContain("typecheck-proof");
			expect(warm.output).toContain(`0s 复用 root-tests (full-tree) 通过收据：${receiptPath}`);
			const repair = await f.check("supervised", inherited);
			expect(repair.status, repair.output).toBe(0);
			expect(repair.output).toContain(`0s 复用 root-tests (full-tree) 通过收据：${receiptPath}`);
			expect((await f.ledger())?.fileRecordsByPath).toEqual({});
			const changedPackage = await f.check("packaged-fail", inherited, "test:full");
			expect(changedPackage.status, changedPackage.output).not.toBe(0);
			expect(changedPackage.output).not.toContain("0s 复用 root-tests");
			expect(f.events().map((event) => event.split("|")[0])).toEqual([
				"collect",
				"packaged",
				"default",
				"collect",
				"collect",
				"packaged",
				"collect",
				"packaged",
				"collect",
				"packaged",
			]);
			await checkReceiptTiming(context, started);
		},
	);
	it(
		"重新执行确证的失败覆盖旧绿，修复后各入口只发现新树收据并保留原失败账本",
		{ timeout: 250_000 },
		async (context) => {
			const started = performance.now();
			const f = createFixture();
			const initial = await f.check("", {}, "test:full");
			expect(initial.status, initial.output).toBe(0);
			const [before] = await f.discover();
			expect(before).toBeTruthy();
			expect(f.inspectForDeployment(f.candidate, before, "original")).toBe("reused_source_evidence");
			const forced = await f.check("fail", {}, "reset");
			expect(forced.status, forced.output).toBe(1);
			expect(forced.output).not.toContain("0s 复用 root-tests");
			const [failure] = await f.discover();
			expect(failure, forced.output).not.toBe(before);
			expect(f.inspectForDeployment(f.candidate, before, "old-proof")).not.toBe("reused_source_evidence");
			expect(f.inspectForDeployment(f.candidate, failure, "failure")).toBe("quality_validation_failed");
			expect(sharedValidationReceiptSchema.parse(JSON.parse(readFileSync(failure, "utf8")))).toMatchObject({
				status: "failed",
				commitSha: f.candidate,
			});
			const path = join(f.task, "test/default.test.ts");
			writeFileSync(path, `${readFileSync(path, "utf8")}\n// repair\n`);
			const fixed = f.repo.commitAllRepositoryFilesAtDate({
				message: "repair",
				authorAndCommitterIsoDate: "2026-12-02T00:00:00Z",
				workingDirectoryPath: f.task,
			});
			expect(await f.discover()).toEqual([]);
			const reverified = await f.check("", {}, "test:full");
			expect(reverified.status, reverified.output).toBe(0);
			const [current] = await f.discover();
			expect(f.inspectForDeployment(fixed, current, "fixed")).toBe("reused_source_evidence");
			expect(sharedValidationReceiptSchema.parse(JSON.parse(readFileSync(current, "utf8")))).toMatchObject({
				status: "passed",
				commitSha: fixed,
			});
			const resumed = await f.check();
			expect(resumed.status, resumed.output).toBe(0);
			expect(resumed.output).toContain(`0s 复用 root-tests (full-tree) 通过收据：${current}`);
			expect(f.events().filter((event) => event.startsWith("default|"))).toHaveLength(3);
			expect((await f.ledger())?.roundHistory.at(-1)?.failedFiles).toEqual(["test/default.test.ts"]);
			await checkReceiptTiming(context, started);
		},
	);
	it("交回采证遇已审查 Web 断言失败仍跑完根分段，退出 1 且不签发通过收据", async () => {
		const f = createFixture();
		const { status, output } = await f.check("capture");
		expect(status, output).toBe(1);
		expect(output).toContain(
			'["lint","typecheck","web:typecheck","test:policy","packaged","web:test","precommit-safe","runtime-integration-serial"]',
		);
		expect(f.events().map((item) => item.split("|")[0])).toEqual([
			"collect",
			"packaged",
			"web",
			"default",
			"collect",
		]);
		expect((await f.ledger())?.roundHistory.at(-1)?.allPassed).toBe(false);
		expect(output).not.toContain("已签发整树共享验证收据");
	});
	it("部分文件可结转时复用本候选已有严格收据，不把复合账本签成整树通过", { timeout: 250_000 }, async (context) => {
		const started = performance.now();
		const f = createFixture();
		const initial = await f.check();
		expect(initial.status, initial.output).toBe(0);
		const path = join(f.task, "test/default.test.ts");
		writeFileSync(path, `${readFileSync(path, "utf8")}\n// new test coverage\n`);
		f.repo.commitAllRepositoryFilesAtDate({
			message: "update one test",
			authorAndCommitterIsoDate: "2026-12-02T00:00:00Z",
			workingDirectoryPath: f.task,
		});
		const direct = await f.check("", {}, "test:full");
		expect(direct.status, direct.output).toBe(0);
		const [receipt] = await f.discover();
		const resumed = await f.check();
		expect(resumed.status, resumed.output).toBe(0);
		expect(resumed.output).toContain("incremental-composite");
		expect(resumed.output).toContain(`0s 复用 root-tests (full-tree) 通过收据：${receipt}`);
		expect(resumed.output).not.toContain("已签发整树共享验证收据");
		expect(await f.discover()).toEqual([receipt]);
		expect(f.events().filter((event) => event.startsWith("default|"))).toHaveLength(2);
		await checkReceiptTiming(context, started);
	});
	it("补齐已失败 Web 后的根分段仍先跑打包态，默认根测试在隔离树执行", async () => {
		const f = createFixture(true);
		const { status, output } = await f.check("capture", { RESUME_WEB: "1" });
		expect(status, output).toBe(0);
		expect(f.events().map((event) => event.split("|")[0])).toEqual(["collect", "packaged", "default", "collect"]);
		expect(f.events()[2]).toMatch(/\|false$/u);
		expect(output).not.toContain("已签发整树共享验证收据");
		expect((await f.ledger())?.roundHistory.at(-1)?.allPassed).toBe(false);
	});
	it("采证只缺打包态时补原树专项，已完成的 Web 和默认根均不重复执行", async () => {
		const f = createFixture();
		const result = await f.check("capture", { RESUME_PACKAGE_ONLY: "1" });
		expect(result.status, result.output).toBe(0);
		expect(result.output).toContain('["test:policy","packaged"]');
		expect(f.events()).toEqual([`collect|${f.task}|true`, `packaged|${f.task}|true`]);
		expect(result.output).not.toContain("已签发整树共享验证收据");
		expect((await f.ledger())?.packagedCliSha256).toBe(capturePackagedCliSnapshot(f.task)?.sha256);
	});
	it("原树实跑打包态，隔离默认套件签发收据，列车在同树异提交复用且不启动根测试", async () => {
		const f = createFixture();
		// 工作树须位于列车同级的测试目录，且 canary 入口会比较 argv 与模块真实路径。
		const homeAlias = join(f.fixture.fixtureRootDirectoryPath, "home-alias");
		symlinkSync(f.fixture.isolatedHomeDirectoryPath, homeAlias);
		const result = await f.check("", { HOME: homeAlias });
		expect(result.status, result.output).toBe(0);
		const receiptPath = result.output.match(/已签发整树共享验证收据：(.+)/u)?.[1]?.trim();
		expect(receiptPath, result.output).toBeTruthy();
		const receipt = sharedValidationReceiptSchema.parse(JSON.parse(readFileSync(receiptPath ?? "", "utf8")));
		expect(receipt).toMatchObject({
			producerKind: "incremental-ledger",
			suiteScope: "root-tests",
			status: "passed",
			commitSha: f.candidate,
		});
		const events = f.events();
		const isolated = events[2]?.split("|")[1] ?? "";
		expect(dirname(isolated)).toBe(
			join(f.fixture.isolatedHomeDirectoryPath, ".cline", "kanban-test-ephemeral", "incremental-worktrees"),
		);
		expect(events).toEqual([
			`collect|${f.task}|true`,
			`packaged|${f.task}|true`,
			`default|${isolated}|false`,
			`collect|${isolated}|false`,
		]);
		expect(existsSync(isolated)).toBe(false);
		const stdout = readFileSync(receipt.stdoutPath, "utf8");
		expect(stdout).toContain("default-output");
		expect(stdout).not.toContain("packaged-output-only");
		const resume = await f.check();
		expect(resume.status, resume.output).toBe(0);
		expect(resume.output).toContain("跳过整树共享收据签发（incremental-composite）");
		expect(f.events()).toEqual(events);
		f.repo.runGit(["commit", "--allow-empty", "-m", "same tree"]);
		expect(f.repo.runGit(["rev-parse", "HEAD"]).stdout.trim()).not.toBe(f.candidate);
		expect(f.repo.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim()).toBe(receipt.treeOid);
		const stageExecutor = vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "unexpected run", durationMs: 1 }));
		const train = await runMainlineTestTrain({
			repositoryPath: f.main,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: join(f.fixture.fixtureRootDirectoryPath, "state"),
			receiptStoreRootDirectory: f.receiptRoot,
			env: f.env,
			stageExecutor,
		});
		expect(train).toMatchObject({
			outcome: "passed",
			runRecord: { stages: [{ stage: "root-tests", status: "reused", durationMs: 0, receiptPath }] },
		});
		expect(stageExecutor).not.toHaveBeenCalled();
	});

	it.each(["dirty_worktree", "opt_in_env:RUN_PACKAGED_TESTS", "root-dependencies", "web-dependencies"])(
		"%s 在原任务树保留打包态覆盖并拒签",
		async (reason) => {
			const f = createFixture(reason === "root-dependencies");
			if (reason === "web-dependencies") {
				mkdirSync(join(f.task, "web-ui/node_modules"), { recursive: true });
				writeFileSync(join(f.task, "web-ui/node_modules/.package-lock.json"), "{}");
			}
			if (reason === "dirty_worktree") writeFileSync(join(f.task, "wip"), "keep");
			const result = await f.check("", reason.startsWith("opt_in_env") ? { RUN_PACKAGED_TESTS: "1" } : {});
			expect(result.status, result.output).toBe(0);
			expect(result.output).toContain(
				reason.endsWith("-dependencies") ? "dependency_environment_mismatch:installed_metadata" : reason,
			);
			expect(existsSync(f.receiptRoot)).toBe(false);
			expect(f.events()).toEqual([`default|${f.task}|true`, `collect|${f.task}|true`, `packaged|${f.task}|true`]);
			if (reason === "dirty_worktree") expect(readFileSync(join(f.task, "wip"), "utf8")).toBe("keep");
		},
	);

	it("增量工具未启动才可记不可用，程序自行返回 143 不证明收到信号", async () => {
		const f = createFixture();
		const env = { CLINE_HANDBACK_OBSERVATION: f.observation };
		const plain = await f.check("plain-exit", env);
		expect(plain.status, plain.output).toBe(143);
		expect(readdirSync(f.observation)).toEqual([]);
		const bin = join(f.fixture.fixtureRootDirectoryPath, "only-git");
		mkdirSync(bin);
		const git = (f.env.PATH ?? "")
			.split(delimiter)
			.map((dir) => join(dir, "git"))
			.find((file) => existsSync(file));
		if (!git) throw new Error("测试环境缺少 Git");
		symlinkSync(git, join(bin, "git"));
		const result = await f.check("", { ...env, PATH: bin });
		expect(result.status, result.output).not.toBe(0);
		expect(result.output).toContain("spawn npm ENOENT");
		expect(JSON.parse(readFileSync(join(f.observation, "not-started.json"), "utf8"))).toEqual({
			reason: "tool_unavailable",
		});
	});
	it("增量 npm 已启动但阶段内工具拒绝执行，只转交本阶段的未启动证明", async () => {
		const f = createFixture();
		writeFileSync(join(f.main, "node_modules/.bin/tsc"), "not executable", { flag: "wx", mode: 0o600 });
		const result = await f.check("nested-tool-unavailable", { CLINE_HANDBACK_OBSERVATION: f.observation });
		expect(result.status, result.output).not.toBe(0);
		expect(result.output).toContain("EACCES");
		expect(readdirSync(f.observation)).toEqual(["not-started.json"]);
	});
	it("增量断言失败后收到信号，不得将失败改记为纯中断", async () => {
		const f = createFixture();
		const result = await f.check("failure-interrupt", { CLINE_HANDBACK_OBSERVATION: f.observation });
		expect(result.status, result.output).toBe(143);
		expect(readdirSync(f.observation)).toEqual(["assertion-failed.json"]);
		expect(existsSync(f.receiptRoot)).toBe(false);
	});
	it.each([
		["skip", "缺少实际通过的断言"],
		["packaged-fail", "打包态补测失败"],
		["packaged-change", "打包态补测运行期间 CLI 发生变化"],
		["static", "静态检查期间候选工作树发生漂移"],
		["source", "漂移"],
		["candidate", "漂移"],
		["dependencies", "依赖环境指纹"],
		["interrupt", "中止"],
	])("%s 使本轮验证失败且不留下收据或临时工作树", async (mode, diagnostic) => {
		const f = createFixture();
		const result = await f.check(mode, mode === "interrupt" ? { CLINE_HANDBACK_OBSERVATION: f.observation } : {});
		expect(result.status, result.output).not.toBe(0);
		expect(result.output).toContain(diagnostic);
		expect(existsSync(f.receiptRoot)).toBe(false);
		if (mode === "interrupt") {
			expect(result.status).toBe(143);
			expect(JSON.parse(readFileSync(join(f.observation, "interrupted.json"), "utf8"))).toEqual({
				signal: "SIGTERM",
				exitCode: 143,
			});
			expect(result.output.match(/收到 SIGTERM/gu)).toHaveLength(1);
			expect((await f.ledger())?.roundHistory.at(-1)?.allPassed).toBe(false);
			expect(f.events().some((event) => event.startsWith("default|"))).toBe(true);
		}
		if (mode === "packaged-fail") {
			expect(result.output).not.toContain("缺少实际通过的断言");
			const ledger = await f.ledger();
			expect(ledger?.roundHistory.at(-1)?.failedFiles).toEqual([packagedFile]);
			expect(ledger?.fileRecordsByPath[packagedFile]?.status).toBe("failed");
		}
		if (mode === "static") expect(result.output).not.toContain("原工作树打包态补测");
		if (mode === "source" || mode === "static")
			expect(readFileSync(join(f.task, "new-wip"), "utf8")).toBe("preserve");
	});
});
