import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	developmentValidationReporters,
	FAILURE_OBSERVATION_ENV,
} from "../output-mode/development-validation-reporter";
import { isRvfReviewerSession } from "../utilities/host-test-resource-concurrency-gate";

// 使用真实 npm、资源入口、策略与 canary，只将最内层工具替换为可精确控制退出方式的程序。
function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "exit-evidence-" });
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "sample" });
	const root = repo.repositoryPath;
	function write(file: string, data: string) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), data);
	}
	for (const file of [
		"scripts/dependency-gate.mjs",
		"scripts/hold-dependencies.mjs",
		"scripts/run-resource-gated-command.ts",
		"scripts/run-sync-tier1-with-contract-guards.ts",
		"test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts",
		"test/runtime-integration-serial-files.ts",
		"test/output-mode/development-validation-reporter.ts",
		"test/output-mode/run-check-biome.ts",
		"test/output-mode/test-output-mode.ts",
	]) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		copyFileSync(resolve(file), join(root, file));
	}
	write("test/probe.test.ts", "export {};");
	write("web-ui/src/probe.test.ts", "export {};");
	write(".gitignore", "node_modules/\n");
	const scripts = JSON.parse(readFileSync(resolve("package.json"), "utf8")).scripts;
	const policy = resolve("test/git-repository-mutation-safety/verify-test-git-repository-mutation-safety-policy.ts");
	// 第一阶段已由开发采证回归覆盖。此处单独观察契约门第二阶段，不引入另一轮项目测试。
	scripts["check:task"] = "node prerequisite.cjs";
	write("prerequisite.cjs", "if(process.env.CLINE_CHECK_TASK_REPORT)process.exitCode=9;");
	scripts["test:policy"] = `node --import tsx "${policy}"`;
	write("package.json", JSON.stringify({ name: "handback-fixture", type: "module", scripts }));
	write("node_modules/.bin/tsc", "#!/bin/sh\nexit 0\n");
	const tool = String.raw`#!/usr/bin/env node
const fs=require("node:fs");
const [,,...args]=process.argv;
if(process.env.ARGUMENTS) fs.appendFileSync(process.env.ARGUMENTS,JSON.stringify(args)+"\n");
if(args[0]!=="check" && process.env.EXIT_BEHAVIOR==="numeric")process.exitCode=143;
else if(args[0]!=="check" && process.env.EXIT_BEHAVIOR==="stop")process.kill(process.pid,"SIGTERM");
else if(process.env.EXIT_BEHAVIOR==="interrupt")process.kill(process.pid,"SIGINT");
`;
	write("node_modules/.bin/biome", tool);
	write("node_modules/.bin/vitest", tool);
	for (const binary of ["tsc", "biome", "vitest"]) chmodSync(join(root, "node_modules/.bin", binary), 0o755);
	for (const target of ["node_modules/tsx", "src", "test/utilities"]) symlinkSync(resolve(target), join(root, target));
	repo.commitAllRepositoryFilesAtDate({ message: "fixture", authorAndCommitterIsoDate: "2026-12-21T01:00:00Z" });
	function run(args: string[], behavior: string, previousFailure = false) {
		const directory = mkdtempSync(join(fixture.fixtureRootDirectoryPath, "kanban-check-task-"));
		const log = join(directory, "argv.log");
		if (previousFailure) {
			const [reporter] = developmentValidationReporters(root, { [FAILURE_OBSERVATION_ENV]: directory });
			reporter.onTestCaseResult({ result: () => ({ state: "failed" }) });
		}
		const result = spawnSync("npm", args, {
			cwd: root,
			encoding: "utf8",
			timeout: 30000,
			env: fixture.createIsolatedChildProcessEnvironment(
				{
					CLINE_HANDBACK_OBSERVATION: directory,
					CLINE_CHECK_TASK_REPORT: directory,
					BIOME_BINARY: join(root, "node_modules/.bin/biome"),
					KANBAN_TEST_RESOURCE_GATE: "off",
					KANBAN_SHARED_VALIDATION_RECEIPTS: "off",
					npm_config_offline: "true",
					EXIT_BEHAVIOR: behavior,
					ARGUMENTS: log,
					PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
				},
				{ independentPtyHostLaunchIsExcluded: true },
			),
		});
		if (result.error) throw result.error;
		const marker = (file: string) =>
			existsSync(join(directory, file)) ? JSON.parse(readFileSync(join(directory, file), "utf8")) : null;
		return {
			status: result.status,
			stderr: result.stderr,
			interrupted: marker("interrupted.json"),
			unavailable: marker("not-started.json"),
			argv: existsSync(log)
				? readFileSync(log, "utf8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line))
				: [],
		};
	}
	return { root, run };
}

describe("真实命令的交回中断原件", () => {
	it("根专项与独立契约护栏保留子信号，主动数值退出和已报告失败不能豁免", () => {
		const { run } = setup();
		const targeted = ["test", "--", "test/probe.test.ts"];
		for (const args of [
			targeted,
			["run", "sync:tier1-contract-gate", "--", "--base", "HEAD", "--guard", "test/probe.test.ts"],
		]) {
			const result = run(args, "stop");
			expect(result, result.stderr).toMatchObject({
				status: 143,
				interrupted: { signal: "SIGTERM", exitCode: 143 },
				unavailable: null,
			});
		}
		for (const result of [run(targeted, "numeric"), run(targeted, "stop", true)]) {
			expect(result, result.stderr).toMatchObject({ status: 143, interrupted: null, unavailable: null });
		}
	}, 60000);
	it.skipIf(isRvfReviewerSession(process.env))(
		"分段根入口与 check 的首项都保留真实中断，故障后不启动下一阶段",
		() => {
			const { run } = setup();
			const staged = run(["run", "test:full"], "stop");
			expect(staged, staged.stderr).toMatchObject({
				status: 143,
				interrupted: { signal: "SIGTERM", exitCode: 143 },
			});
			expect(staged.argv).toHaveLength(1);
			const check = run(["run", "check:full"], "interrupt");
			expect(check, check.stderr).toMatchObject({ status: 130, interrupted: { signal: "SIGINT", exitCode: 130 } });
			expect(check.argv).toHaveLength(1);
			expect(check.argv[0][0]).toBe("check");
		},
		60000,
	);
	it("lint 保留原始参数和退出值，Web 子工具 EACCES 仅标记未启动", () => {
		const { root, run } = setup();
		const lint = run(["run", "lint", "--", "--diagnostic-level=error"], "stop");
		expect(lint, lint.stderr).toMatchObject({ status: 143, interrupted: { signal: "SIGTERM", exitCode: 143 } });
		expect(lint.argv[0].slice(0, 3)).toEqual(["lint", "src", "test"]);
		expect(lint.argv[0].at(-1)).toBe("--diagnostic-level=error");
		chmodSync(join(root, "node_modules/.bin/vitest"), 0o600);
		const web = run(["run", "web:test", "--", "src/probe.test.ts"], "stop");
		expect(web, web.stderr).toMatchObject({
			status: 1,
			unavailable: { reason: "tool_unavailable" },
			interrupted: null,
		});
	}, 60000);
});
