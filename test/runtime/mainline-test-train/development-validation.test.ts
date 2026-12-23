import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeAffectedChecksPlan, resolveCheckTaskChanges } from "../../../scripts/run-affected-checks";
import { tryReuseSharedValidationReceiptForSubstep } from "../../../scripts/run-resource-gated-command";
import {
	beginDevelopmentValidation,
	developmentValidationSchema,
	findDevelopmentValidation,
	prepareDevelopmentFailureRecheck,
	prepareDevelopmentValidationRecheck,
	readDevelopmentFailedTests,
	readDevelopmentFailureDigests,
	verifyDevelopmentValidation,
} from "../../../src/mainline-test-train/development-validation";
import { hash } from "../../../src/mainline-test-train/handback-operation";
import {
	captureCleanCandidateTreeSnapshot,
	recordSharedValidationReceipt,
	SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR,
	SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	DEVELOPMENT_REPORT_ENV,
	developmentValidationReporters,
	writeValidationObservation,
} from "../../output-mode/development-validation-reporter";

const task = "development-check";
afterEach(() => vi.unstubAllEnvs());

function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("KANBAN_TASK_ID", task);
	vi.stubEnv("CLINE_DEVELOPMENT_VALIDATION", undefined);
	vi.stubEnv("CLINE_HANDBACK_OBSERVATION", undefined);
	vi.stubEnv(SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR, join(fixture.fixtureRootDirectoryPath, "store"));
	vi.stubEnv(SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR, "on");
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "checkout", initialBranchName: "main" });
	const root = realpathSync(repo.repositoryPath);
	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	};
	const git = (...args: string[]) => repo.runGit(args).stdout.trim();
	const commit = (message: string) =>
		repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: "2026-12-18T00:00:00Z" });
	write(".gitignore", "node_modules/\n");
	write("test/mainline-test-train-policy.json", '{"enabled":true}');
	write("test/shared.test.ts", "// consumer");
	write("test/skipped.test.ts", "// contracted");
	write("test/mixed.test.ts", "// some skipped");
	write("scripts/run-affected-checks.ts", "// check");
	write("src/a.b", "// sort before src/a/");
	write("package-lock.json", "{}");
	write("node_modules/.package-lock.json", "{}");
	write("web-ui/package-lock.json", "{}");
	write("web-ui/node_modules/.package-lock.json", "{}");
	const base = commit("base");
	write("src/a/代码.ts", "export const feature = true;");
	chmodSync(join(root, "src/a/代码.ts"), 0o755);
	symlinkSync("a/代码.ts", join(root, "src/link"));
	const argv = [process.execPath, join(root, "scripts/run-affected-checks.ts"), "--base", base];
	async function produce(
		options: {
			failure?: boolean;
			signal?: boolean;
			degraded?: boolean;
			lost?: boolean;
			change?: boolean;
			skipWeb?: boolean;
			mixed?: boolean;
			reuseWeb?: boolean;
			stop?: "SIGINT" | "SIGTERM" | "tool_unavailable" | "unconfirmed";
		} = {},
	) {
		const observation = beginDevelopmentValidation(root, argv);
		if (!observation) throw new Error("未启用采证");
		const plan = analyzeAffectedChecksPlan({
			changedFiles: ["src/a/代码.ts", "src/link"],
			policy: null,
			allIntegrationTestFiles: [],
		});
		plan.truncatedPrecommitOverflowFiles = ["test/deferred.test.ts"];
		plan.skippedEnvGatedSerialIntegrationTestFiles = [
			{ file: "test/gated.integration.test.ts", reasons: ["manual"] },
		];
		if (options.skipWeb || options.reuseWeb) plan.webTestMode = "full";
		if (options.reuseWeb) plan.runWebTypecheck = true;
		const steps = [];
		let finalCode = 0;
		for (const [command, ...args] of [
			[process.execPath, "--import", "tsx", "test/output-mode/run-check-biome.ts", "--", "src/a/代码.ts"],
			["npm", "run", "typecheck"],
			...(options.reuseWeb
				? [
						["npm", "run", "web:typecheck"],
						["npm", "run", "web:test"],
					]
				: []),
			["npm", "run", "test:policy"],
			[
				process.execPath,
				"--import",
				"tsx",
				"canary",
				"--",
				"vitest",
				"related",
				"--run",
				"--passWithNoTests",
				"--project",
				"precommit-safe",
				"src/a/代码.ts",
			],
		]) {
			finalCode = await observation.run({ command, args, cwd: root }, async (spec, output) => {
				output(Buffer.from("original output\n"));
				const test = args.includes("vitest");
				if (args[1] === "typecheck" && options.stop) {
					const dir = spec.env?.[DEVELOPMENT_REPORT_ENV];
					const exitCode = options.stop === "tool_unavailable" ? 1 : options.stop === "SIGTERM" ? 143 : 130;
					if (options.stop === "tool_unavailable")
						writeValidationObservation(dir, "not-started.json", { reason: "tool_unavailable" });
					else if (options.stop !== "unconfirmed")
						writeValidationObservation(dir, "interrupted.json", { signal: options.stop, exitCode });
					return { exitCode, signal: null };
				}
				if (args[1] === "web:test")
					expect(
						await tryReuseSharedValidationReceiptForSubstep({
							suiteScope: "web:test",
							repositoryRootPath: root,
							extraArgs: [],
							env: spec.env ?? {},
						}),
					).toBe(true);
				if (test && !options.lost) {
					const reporters = developmentValidationReporters(root, spec.env);
					expect(spec.env?.[DEVELOPMENT_REPORT_ENV]).toBeUndefined();
					const module = (file: string, state: "passed" | "skipped" | "failed") => ({
						moduleId: join(root, file),
						state: () => state,
						errors: () => [],
						children: {
							allSuites: () => [],
							allTests: () => [
								{ result: () => ({ state }) },
								...(file === "test/mixed.test.ts" ? [{ result: () => ({ state: "skipped" }) }] : []),
							],
						},
					});
					reporters[0].onTestRunEnd(
						[
							module("test/shared.test.ts", options.failure ? "failed" : "passed"),
							module("test/skipped.test.ts", "skipped"),
							...(options.mixed ? [module("test/mixed.test.ts", "passed")] : []),
						],
						[],
						options.failure ? "failed" : "passed",
					);
				}
				return {
					exitCode: test && options.failure ? 1 : test && options.signal ? 143 : 0,
					signal: test && options.signal ? "SIGTERM" : null,
				};
			});
			steps.push({ name: args.join(" "), status: finalCode ? ("failed" as const) : ("passed" as const) });
			if (finalCode) break;
		}
		if (options.change) write("src/a/代码.ts", "// changed during validation");
		await observation.finish(
			{ mergeBaseCommit: base, changedFiles: plan.changedFiles, degraded: !!options.degraded },
			plan,
			steps,
			finalCode,
		);
	}
	const lookup = (candidate: string) => findDevelopmentValidation(root, task, base, candidate);
	return { root, argv, base, commit, git, produce, lookup, write };
}

describe("开发和 RVF 前检的真实执行原件", () => {
	it("Remote-first 采用专用缓存与任务的分叉点，显式 --base 优先于缓存", async () => {
		const { root, git, commit, write, base } = setup();
		git("checkout", "--detach");
		const fork = commit("remote advanced");
		write("upstream.ts", "// remote only");
		const remote = commit("remote");
		git("checkout", "--detach", fork);
		write("task.ts", "// task only");
		commit("work");
		const fingerprint = hash("fixture");
		git("config", "kanban.crossDeviceSync.publicFirst", `v1:${fingerprint}`);
		expect((await resolveCheckTaskChanges(root, null)).mergeBaseCommit).toBe(base);
		git("update-ref", `refs/kanban-public-first/${fingerprint}/origin/main`, remote);
		expect(await resolveCheckTaskChanges(root, null)).toEqual({
			mergeBaseCommit: fork,
			changedFiles: ["task.ts"],
			degraded: false,
		});
		expect((await resolveCheckTaskChanges(root, base)).mergeBaseCommit).toBe(base);
	});
	it("组和其他用户有执行权限时，Git 树仍只依据属主位", async () => {
		const { root, git, produce, lookup, commit } = setup();
		chmodSync(join(root, "src/a/代码.ts"), 0o641);
		await produce();
		const candidate = commit("other execute only");
		expect(git("ls-tree", candidate, "--", "src/a/代码.ts")).toMatch(/^100644 /u);
		expect(lookup(candidate)?.snapshot.tree).toBe(git("rev-parse", "HEAD^{tree}"));
	});
	it("开发采集停用时独立报告真实执行，混合跳过显式区分，不占用后续护栏文件", async () => {
		const { git, produce } = setup();
		const dir = mkdtempSync(join(git("rev-parse", "--absolute-git-dir"), "kanban-check-task-"));
		vi.stubEnv("CLINE_DEVELOPMENT_VALIDATION", "off");
		vi.stubEnv("CLINE_HANDBACK_OBSERVATION", dir);
		vi.stubEnv(DEVELOPMENT_REPORT_ENV, dir);
		await produce({ mixed: true });
		expect(JSON.parse(readFileSync(join(dir, "affected.json"), "utf8"))).toEqual({
			tests: ["test/mixed.test.ts", "test/shared.test.ts"],
			deferred: ["test/mixed.test.ts", "test/skipped.test.ts"],
			passedWithSkips: ["test/mixed.test.ts"],
			failed: [],
		});
		expect(() => writeFileSync(join(dir, "result.json"), "guard", { flag: "wx" })).not.toThrow();
		const failed = mkdtempSync(join(git("rev-parse", "--absolute-git-dir"), "kanban-check-task-"));
		vi.stubEnv("CLINE_HANDBACK_OBSERVATION", failed);
		await produce({ failure: true });
		expect(JSON.parse(readFileSync(join(failed, "affected.json"), "utf8"))).toMatchObject({
			tests: [],
			failed: ["test/shared.test.ts"],
		});
	});
	it("完整 Web 子树收据命中时保留其他实跑，等待时检查原日志", async () => {
		const { root, produce, lookup, commit } = setup();
		const candidate = commit("feature");
		const saved = await recordSharedValidationReceipt({
			repositoryPath: root,
			suiteScope: "web:test",
			subtreeScope: "web-ui-subtree",
			argv: ["npm", "run", "web:test:full"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "verified",
			stderrContent: "",
			startedAtIso: "2026-12-18T00:00:00Z",
			concludedAtIso: "2026-12-18T00:00:01Z",
			producerKind: "manual-check",
		});
		await produce({ reuseWeb: true });
		const proof = developmentValidationSchema.parse(lookup(candidate));
		expect(proof.coverage).toContain("web:typecheck");
		expect(proof.tests).toEqual(["test/shared.test.ts"]);
		const verify = prepareDevelopmentValidationRecheck(root, task, proof);
		appendFileSync(saved.receipt.stdoutPath, "changed");
		expect(verify).toThrow();
		expect(lookup(candidate)).toBeUndefined();
	});
	it("折算退出码需有中断或缺工具原件，不能只看 130", async () => {
		const { root, git, produce, lookup, commit } = setup();
		for (const stop of ["SIGINT", "SIGTERM", "tool_unavailable"] as const) await produce({ stop });
		await produce();
		const candidate = commit("feature");
		expect(lookup(candidate)).toBeDefined();
		await produce({ stop: "unconfirmed" });
		expect(readDevelopmentFailureDigests(root, task, [git("rev-parse", "HEAD^{tree}")])).toHaveLength(1);
		expect(() => lookup(candidate)).toThrow(/未处置/u);
	});
	it("只接受已核对的确切失败摘要，后续其他非零不能混入原处置", async () => {
		const { root, git, produce, lookup, commit, base } = setup();
		await produce();
		const candidate = commit("feature");
		const proof = developmentValidationSchema.parse(lookup(candidate));
		const trees = [git("rev-parse", "HEAD^{tree}")];
		await produce({ failure: true });
		const allowed = new Set(readDevelopmentFailureDigests(root, task, trees));
		expect(allowed.size).toBe(1);
		expect(readDevelopmentFailedTests(root, task, trees, allowed)).toEqual(["test/shared.test.ts"]);
		expect(readDevelopmentFailedTests(root, task, trees, new Set())).toEqual([]);
		const lock = prepareDevelopmentValidationRecheck(root, task, proof, allowed);
		lock();
		expect(findDevelopmentValidation(root, task, base, candidate, allowed)).toEqual(proof);
		await produce({ failure: true });
		expect(lock).toThrow(/未处置/u);
		expect(() => prepareDevelopmentFailureRecheck(root, task, trees, allowed)).toThrow(/未处置/u);
	});
	it("未启动采集、测试预览和纯测均不取得资格", () => {
		const { root, argv } = setup();
		expect(developmentValidationReporters(root, {})).toEqual([]);
		expect(beginDevelopmentValidation(root, [...argv, "--json-plan"])).toBeUndefined();
		expect(beginDevelopmentValidation(root, [...argv, "--tests-only"])).toBeUndefined();
		vi.stubEnv("CLINE_DEVELOPMENT_VALIDATION", "off");
		expect(beginDevelopmentValidation(root, argv)).toBeUndefined();
	});
	it("WIP 提交前后内容及模式相同才复用，related 的实跑和跳过分开记", async () => {
		const { root, base, commit, git, produce, lookup, write } = setup();
		const before = git("status", "--porcelain");
		await produce();
		expect(git("status", "--porcelain")).toBe(before);
		expect(lookup(base)).toBeUndefined();
		const candidate = commit("feature");
		const proof = developmentValidationSchema.parse(lookup(candidate));
		const { treeOid, contentManifestSha256 } = captureCleanCandidateTreeSnapshot(root);
		expect(proof).toMatchObject({
			snapshot: { base, candidate, tree: treeOid },
			contentManifestSha256,
			coverage: ["affected-tests", "lint", "typecheck"],
			tests: ["test/shared.test.ts"],
			deferred: ["test/deferred.test.ts", "test/gated.integration.test.ts", "test/skipped.test.ts"],
		});
		expect(findDevelopmentValidation(root, "different", base, candidate)).toBeUndefined();
		expect(() => verifyDevelopmentValidation(root, task, { ...proof, tests: ["test/deferred.test.ts"] })).toThrow();
		write("src/new.ts", "// later change");
		expect(lookup(commit("different"))).toBeUndefined();
		expect(lookup(candidate)).toEqual(proof);
		const locked = prepareDevelopmentValidationRecheck(root, task, proof);
		locked();
		write("node_modules/.package-lock.json", '{"different":true}');
		expect(lookup(candidate)).toBeUndefined();
		expect(locked).toThrow();
	});
	it("无安装元数据和采证不可用时保留命令结果，不提供可沿用资格", async () => {
		const { root, produce, lookup, commit, git, argv } = setup();
		unlinkSync(join(root, "node_modules/.package-lock.json"));
		await produce();
		expect(lookup(commit("feature"))).toBeUndefined();
		vi.stubEnv("KANBAN_TASK_ID", "broken-store");
		writeFileSync(
			join(
				git("rev-parse", "--absolute-git-dir"),
				"base-branch-sync",
				"development-validation",
				hash("broken-store"),
			),
			"file",
		);
		expect(beginDevelopmentValidation(root, argv)).toBeUndefined();
	});
	it("确认期间出现同树非零时，既有资格和其他来源的验证都必须重判", async () => {
		const { root, commit, produce, lookup } = setup();
		await produce();
		const candidate = commit("feature");
		const proof = developmentValidationSchema.parse(lookup(candidate));
		const locked = prepareDevelopmentValidationRecheck(root, task, proof);
		const failures = prepareDevelopmentFailureRecheck(root, task, [proof.snapshot.tree]);
		await produce({ failure: true });
		await produce();
		expect(failures).toThrow(/退出码 1/u);
		expect(locked).toThrow(/退出码 1/u);
		expect(() => lookup(candidate)).toThrow(/退出码 1/u);
		expect(() => prepareDevelopmentFailureRecheck(root, "other", [proof.snapshot.tree])).not.toThrow();
	});
	it("WIP 实际失败在提交后可查，纯信号中断不记质量失败", async () => {
		const { produce, lookup, commit, write } = setup();
		await produce({ failure: true });
		expect(() => lookup(commit("a"))).toThrow(/实跑失败/u);
		write("src/a/代码.ts", "// changed");
		await produce({ signal: true });
		expect(lookup(commit("b"))).toBeUndefined();
	});
	it.each(["lost", "change", "degraded", "skipWeb"] as const)("拒绝缺证或未覆盖的 %s", async (key) => {
		const { produce, lookup, commit } = setup();
		await produce({ [key]: true });
		expect(lookup(commit("feature"))).toBeUndefined();
	});
	it("完整重核和等待后轻量复读均发现日志变化", async () => {
		const { root, produce, lookup, commit, git } = setup();
		await produce();
		const candidate = commit("feature");
		const proof = developmentValidationSchema.parse(lookup(candidate));
		const locked = prepareDevelopmentValidationRecheck(root, task, proof);
		const bucket = join(
			git("rev-parse", "--absolute-git-dir"),
			"base-branch-sync",
			"development-validation",
			hash(task),
			proof.snapshot.tree,
		);
		const record = JSON.parse(readFileSync(join(bucket, `${proof.recordSha256}.json`), "utf8"));
		appendFileSync(join(bucket, `${record.logId}.log`), "edited");
		expect(locked).toThrow();
		expect(lookup(candidate)).toBeUndefined();
		expect(() => verifyDevelopmentValidation(root, task, proof)).toThrow();
	});
});
