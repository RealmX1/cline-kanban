import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runIncrementalFullCheckCli } from "../../../scripts/run-incremental-full-check";
import { runMainlineTestTrain } from "../../../src/mainline-test-train/mainline-test-train-runner";
import {
	readIncrementalFullSuiteLedger,
	resolveIncrementalLedgerFilePath,
} from "../../../src/validation-cache/incremental-full-suite-ledger";
import {
	findActiveOptInRootTestEnvironmentVariables,
	sharedValidationReceiptSchema,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import * as validationIo from "../../../src/validation-cache/validation-cache-io";
import { createTemporaryValidationWorktree } from "../../../src/validation-cache/validation-worktree";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { isRvfReviewerSession } from "../../utilities/host-test-resource-concurrency-gate";

const packagedFile = "test/integration/duplicate-project-consolidation-packaged-runtime.integration.test.ts";
const canary = "test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts";
const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	while (activeFixtures.length) activeFixtures.pop()?.cleanup();
});

function createFixture(separateDependencies = false) {
	const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "inc-root-" });
	activeFixtures.push(fixture);
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "main", initialBranchName: "main" });
	const main = repo.repositoryPath;
	const receiptRoot = join(fixture.fixtureRootDirectoryPath, "receipts");
	const events = join(fixture.fixtureRootDirectoryPath, "events");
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
	for (const dir of [dirname(packagedFile), dirname(canary), "src", "dist"]) {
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
	writeFileSync(join(main, ".gitignore"), "dist\nnode_modules\n");
	writeFileSync(join(main, "dist/cli.js"), "protected");
	const policy = resolve("test/git-repository-mutation-safety/verify-test-git-repository-mutation-safety-policy.ts");
	writeFileSync(
		join(main, "policy.mjs"),
		`
import { writeFileSync } from "node:fs";
if (process.env.FIXTURE_MODE === "static") writeFileSync("new-wip", "preserve");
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
	{test: { name: "precommit-safe", include: ["test/default.test.ts"] }},
	{test: { name: "runtime-integration-serial", include: [${JSON.stringify(packagedFile)}] }},
] }};
`,
	);
	const common = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
const packaged = existsSync("dist/cli.js");
const mode = process.env.FIXTURE_MODE;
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
	if (mode === "candidate") writeFileSync("drift", "dirty");
	if (mode === "dependencies") writeFileSync("node_modules/.package-lock.json", "changed");
	if (mode === "source") writeFileSync(process.env.FIXTURE_TASK + "/new-wip", "preserve");
	expect(mode).not.toBe("fail");
});
`,
	);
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
 completed:process.env.RESUME_WEB ? new Set([${JSON.stringify(webTest)}]):undefined};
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
	async function check(mode = "", overrides: NodeJS.ProcessEnv = {}) {
		const before = worktrees();
		const child = spawn(
			process.execPath,
			[
				"--import",
				"tsx",
				mode === "capture" ? resolve(task, "capture.mts") : resolve("scripts/run-incremental-full-check.ts"),
				"--ledger",
				"fixture",
				"--skip-static",
				"--skip-web",
			],
			{
				cwd: task,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...env, FIXTURE_TASK: task, FIXTURE_MODE: mode, ...overrides },
			},
		);
		let output = "";
		let interrupted = false;
		let repeated = false;
		child.stdout.on("data", (data: Buffer) => {
			output += data.toString();
			if (mode === "interrupt" && !interrupted && output.includes("default-output")) {
				interrupted = child.kill("SIGTERM");
			}
		});
		child.stderr.on("data", (data: Buffer) => {
			output += data.toString();
			if (interrupted && !repeated && output.includes("收到 SIGTERM")) repeated = child.kill("SIGTERM");
		});
		const status = await new Promise<number | null>((resolveExit, reject) => {
			child.once("error", reject);
			child.once("close", resolveExit);
		});
		if (mode === "interrupt") expect(repeated).toBe(true);
		expect(worktrees()).toBe(before);
		expect(readlinkSync(join(task, "dist"))).toBe(join(main, "dist"));
		expect(readFileSync(join(main, "dist/cli.js"), "utf8")).toBe("protected");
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
		check,
		ledger: () => readIncrementalFullSuiteLedger(resolveIncrementalLedgerFilePath({ ledgerId: "fixture", env })),
		events: () => readFileSync(events, "utf8").trim().split("\n"),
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
	expect(stderr).toHaveBeenCalledWith(expect.stringContaining("已拦截"));
});

// 夹具真实调用全量入口，审核席只验证上面的拦截行为。
describe.skipIf(isRvfReviewerSession(process.env))("交回前的根测试共享收据", { timeout: 60_000 }, () => {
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
	it("补齐已失败 Web 后的根分段仍先跑打包态，默认根测试在隔离树执行", async () => {
		const f = createFixture(true);
		const { status, output } = await f.check("capture", { RESUME_WEB: "1" });
		expect(status, output).toBe(0);
		expect(f.events().map((event) => event.split("|")[0])).toEqual(["collect", "packaged", "default", "collect"]);
		expect(f.events()[2]).toMatch(/\|false$/u);
		expect(output).not.toContain("已签发整树共享验证收据");
		expect((await f.ledger())?.roundHistory.at(-1)?.allPassed).toBe(false);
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

	it.each([
		["skip", "缺少实际通过的断言"],
		["packaged-fail", "打包态补测失败"],
		["fail", "存在失败"],
		["static", "静态检查期间候选工作树发生漂移"],
		["source", "漂移"],
		["candidate", "漂移"],
		["dependencies", "依赖环境指纹"],
		["interrupt", "中止"],
	])("%s 使本轮验证失败且不留下收据或临时工作树", async (mode, diagnostic) => {
		const f = createFixture();
		const result = await f.check(mode);
		expect(result.status, result.output).not.toBe(0);
		expect(result.output).toContain(diagnostic);
		expect(existsSync(f.receiptRoot)).toBe(false);
		if (mode === "interrupt") {
			expect(result.status).toBe(143);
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
