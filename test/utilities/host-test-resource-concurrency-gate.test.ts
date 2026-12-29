import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { shouldUseStagedFullRootTests } from "../../scripts/run-resource-gated-command";
import { expandLegacyRuntimeIntegrationProjectArguments } from "../git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary";
import {
	acquireHostTestResourceSlot,
	classifyVitestResourcePool,
	evaluateFullTestSuiteExecutionGuard,
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_LOCAL_DEPLOYMENT_EXECUTION_ID_ENV_VAR,
	HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR,
	HOST_TEST_RESOURCE_GATE_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	HOST_TEST_RVF_REVIEWER_SESSION_ENV_VAR,
	inspectHostTestResourceGateActivity,
	isVitestWatchMode,
	readHostTestResourceWaitEvents,
	resolveExplicitHostTestResourcePoolOverride,
	resolveHostTestResourcePoolLimit,
	resolveVitestResourcePriority,
} from "./host-test-resource-concurrency-gate";
import { createTempDir } from "./temp-dir";

describe("host-test-resource-concurrency-gate", () => {
	const tempDirs: Array<ReturnType<typeof createTempDir>> = [];

	afterEach(() => {
		while (tempDirs.length > 0) {
			tempDirs.pop()?.cleanup();
		}
	});

	function createIsolatedGateRoot(): string {
		const dir = createTempDir("kanban-test-resource-gate-");
		tempDirs.push(dir);
		return dir.path;
	}

	it("首次直接获槽不报告排队，实际让槽后保留等待证据", async () => {
		const gateRootDirectoryPath = createIsolatedGateRoot();
		const options = {
			gateRootDirectoryPath,
			pool: "heavy-test" as const,
			commandLabel: "fixture",
			slotLimit: 1,
			forceEnable: true,
			pollIntervalMs: 10,
		};
		const first = await acquireHostTestResourceSlot(options);
		const second = acquireHostTestResourceSlot(options);
		await delay(35);
		first.release();
		const next = await second;
		next.release();
		expect(readHostTestResourceWaitEvents({ gateRootDirectoryPath }).map((event) => event.wasQueued)).toEqual([
			false,
			true,
		]);
	});
	it("classifyVitestResourcePool 准确区分 heavy-test、medium-test、串行集成测试与定向 light-test", () => {
		expect(classifyVitestResourcePool(["run"])).toBe("heavy-test");
		expect(classifyVitestResourcePool(["run", "--project", "precommit-safe"])).toBe("medium-test");
		expect(classifyVitestResourcePool(["run", "--project", "runtime-integration-parallel"])).toBe("heavy-test");
		expect(classifyVitestResourcePool(["run", "--project", "runtime-integration-serial"])).toBe("heavy-test");
		expect(
			classifyVitestResourcePool([
				"run",
				"--project",
				"precommit-safe",
				"test/utilities/host-test-resource-concurrency-gate.test.ts",
			]),
		).toBe("light-test");
		expect(classifyVitestResourcePool(["run", "--reporter", "verbose", "src/a.test.tsx", "src/b.test.ts"])).toBe(
			"light-test",
		);
		// 串行清单里的单个集成测试（含仅传文件名或显式 runtime-integration-parallel 混入串行文件）严禁离开 heavy-test 池
		expect(
			classifyVitestResourcePool([
				"run",
				"--project",
				"runtime-integration-serial",
				"test/runtime/deployment/verification-script-runner.integration.test.ts",
			]),
		).toBe("heavy-test");
		expect(classifyVitestResourcePool(["run", "verification-script-runner.integration.test.ts"])).toBe("heavy-test");
		expect(
			classifyVitestResourcePool([
				"run",
				"--project",
				"runtime-integration-parallel",
				"test/runtime/deployment/verification-script-runner.integration.test.ts",
			]),
		).toBe("heavy-test");
		// 仅限定 precommit-safe 时不可能执行任何 *.integration.test.ts（vitest.config.ts 已排除），
		// 目录/关键词过滤（如 test/runtime/deployment/、codex）不得因串行清单子串匹配被误升至 heavy-test
		expect(classifyVitestResourcePool(["run", "--project", "precommit-safe", "test/runtime/deployment/"])).toBe(
			"medium-test",
		);
		expect(classifyVitestResourcePool(["run", "--project", "precommit-safe", "codex"])).toBe("medium-test");
		// 超过 12 个显式非串行文件：纯单测或显式 runtime-integration-parallel 走 medium-test，未限定 project 的集成批量走 heavy-test
		const thirteenUnitFiles = Array.from({ length: 13 }, (_, index) => `test/file-${index}.test.ts`);
		expect(classifyVitestResourcePool(["run", ...thirteenUnitFiles])).toBe("medium-test");
		const thirteenIntegrationFiles = Array.from(
			{ length: 13 },
			(_, index) => `test/file-${index}.integration.test.ts`,
		);
		expect(classifyVitestResourcePool(["run", ...thirteenIntegrationFiles])).toBe("heavy-test");
		expect(
			classifyVitestResourcePool(["run", "--project", "runtime-integration-parallel", ...thirteenIntegrationFiles]),
		).toBe("medium-test");
		// related：仅限定 precommit-safe 走 medium-test；未限定 project 可能命中串行集成，保持 heavy-test
		expect(
			classifyVitestResourcePool(["related", "--run", "--project", "precommit-safe", "src/core/api-contract.ts"]),
		).toBe("medium-test");
		expect(classifyVitestResourcePool(["related", "--run", "src/core/api-contract.ts"])).toBe("heavy-test");
		// web-ui 全量 / related / 批量均走 medium-test，避免与 25+ 分钟根全量队头互堵；<=12 文件走 light-test
		expect(classifyVitestResourcePool(["run"], { target: "web-vitest" })).toBe("medium-test");
		expect(classifyVitestResourcePool(["related", "--run", "src/App.tsx"], { target: "web-vitest" })).toBe(
			"medium-test",
		);
		expect(classifyVitestResourcePool(["run", ...thirteenUnitFiles], { target: "web-vitest" })).toBe("medium-test");
		expect(classifyVitestResourcePool(["run", "src/a.test.tsx", "src/b.test.ts"], { target: "web-vitest" })).toBe(
			"light-test",
		);
		expect(
			resolveExplicitHostTestResourcePoolOverride({ [HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR]: "medium-test" }),
		).toBe("medium-test");
		expect(resolveHostTestResourcePoolLimit("medium-test", {})).toBe(1);
		expect(resolveHostTestResourcePoolLimit("medium-test", { KANBAN_TEST_MEDIUM_SLOT_LIMIT: "2" })).toBe(2);
	});

	it("medium-test(1) 与 heavy-test(1) 互不队头阻塞，且同池内部仍严格互斥", async () => {
		const gateRoot = createIsolatedGateRoot();
		const mediumStderrLines: string[] = [];
		const heavySlot = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "check:full",
			gateRootDirectoryPath: gateRoot,
			slotLimit: 1,
			env: {},
			forceEnable: true,
			stderrWrite: () => {},
		});
		const mediumSlot1 = await acquireHostTestResourceSlot({
			pool: "medium-test",
			commandLabel: "web:test:full",
			gateRootDirectoryPath: gateRoot,
			slotLimit: 1,
			env: {},
			waitNoticeDelayMs: 60_000,
			forceEnable: true,
			stderrWrite: (line) => mediumStderrLines.push(line),
		});
		expect(heavySlot.bypassed).toBe(false);
		expect(mediumSlot1.bypassed).toBe(false);
		expect(mediumSlot1.slotIndex).toBe(0);
		expect(mediumStderrLines).toEqual([]);

		let secondMediumAcquired = false;
		const mediumSlot2Promise = acquireHostTestResourceSlot({
			pool: "medium-test",
			commandLabel: "precommit-safe related",
			gateRootDirectoryPath: gateRoot,
			slotLimit: 1,
			env: {},
			pollIntervalMs: 30,
			forceEnable: true,
			stderrWrite: () => {},
		}).then((slot) => {
			secondMediumAcquired = true;
			return slot;
		});

		await delay(100);
		expect(secondMediumAcquired).toBe(false);
		mediumSlot1.release();
		const mediumSlot2 = await mediumSlot2Promise;
		expect(secondMediumAcquired).toBe(true);
		mediumSlot2.release();
		heavySlot.release();
	});

	it("isVitestWatchMode 与 Vitest 4 语义一致（含 run --watch 与无 TTY 裸 vitest）", () => {
		expect(isVitestWatchMode([], { isTty: true, env: {} })).toBe(true);
		expect(isVitestWatchMode([], { isTty: false, env: {} })).toBe(false);
		expect(isVitestWatchMode([], { isTty: true, env: { CI: "true" } })).toBe(false);
		expect(isVitestWatchMode(["watch"], { isTty: false, env: {} })).toBe(true);
		expect(isVitestWatchMode(["run", "--watch"], { isTty: false, env: {} })).toBe(true);
		expect(isVitestWatchMode(["--watch"], { isTty: false, env: {} })).toBe(true);
		expect(isVitestWatchMode(["related", "src/core/api-contract.ts"], { isTty: true, env: {} })).toBe(true);
		expect(isVitestWatchMode(["related", "src/core/api-contract.ts"], { isTty: false, env: {} })).toBe(false);
		expect(isVitestWatchMode(["run"], { isTty: true, env: {} })).toBe(false);
		expect(isVitestWatchMode(["--run"], { isTty: true, env: {} })).toBe(false);
		expect(isVitestWatchMode(["related", "--run", "src/core/api-contract.ts"], { isTty: true, env: {} })).toBe(false);
		expect(isVitestWatchMode(["list", "--project", "precommit-safe"], { isTty: true, env: {} })).toBe(false);
	});

	it("分身保留与父任务相同的全量限制，无需冒用父 ID", () => {
		for (const target of ["root-vitest", "web-vitest", "check-command"] as const) {
			for (const args of [["run"], ["run", "src/a.test.ts"]]) {
				expect(
					evaluateFullTestSuiteExecutionGuard({ target, args, env: { KANBAN_HOT_FORK_SESSION: "1" } }),
				).toEqual(evaluateFullTestSuiteExecutionGuard({ target, args, env: { KANBAN_TASK_ID: "parent" } }));
			}
		}
	});

	it("evaluateFullTestSuiteExecutionGuard 拦截审核席与看板任务 Agent 误跑全量重型套件，并准确放行定向/显式全量/CI/部署验证", () => {
		// 1. 简化 RVF 审核席：所有无文件过滤套件一律拦截（含 precommit-safe 与显式 KANBAN_ALLOW_FULL_TEST_SUITE=1）
		const rvfEnv = {
			[HOST_TEST_RVF_REVIEWER_SESSION_ENV_VAR]: "1",
			[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1",
		};
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--project", "precommit-safe"],
				env: rvfEnv,
			}),
		).toMatchObject({ allowed: false, reason: "rvf_reviewer_unfiltered_suite" });
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "web-vitest",
				args: ["run"],
				env: rvfEnv,
			}),
		).toMatchObject({ allowed: false, reason: "rvf_reviewer_unfiltered_suite" });
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "check-command",
				args: [],
				env: rvfEnv,
			}),
		).toMatchObject({ allowed: false, reason: "rvf_reviewer_unfiltered_suite" });
		// 审核席运行单文件或 related 定向测试应放行
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--project", "precommit-safe", "test/utilities/host-test-resource-concurrency-gate.test.ts"],
				env: rvfEnv,
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["related", "--run", "src/core/api-contract.ts"],
				env: rvfEnv,
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "web-vitest",
				args: ["run", "src/components/board-card.test.tsx"],
				env: rvfEnv,
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["list", "--project", "precommit-safe"],
				env: rvfEnv,
			}).allowed,
		).toBe(true);

		// 2. 看板任务 Agent 会话：默认拦截 check、全量 test、未过滤集成测试与全量 web:test
		const taskAgentEnv = { KANBAN_TASK_ID: "6c6b5" };
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "check-command",
				args: [],
				env: taskAgentEnv,
			}),
		).toMatchObject({ allowed: false, reason: "kanban_task_agent_unfiltered_heavy_suite" });
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--project", "precommit-safe", "--project", "runtime-integration-parallel"],
				env: taskAgentEnv,
			}),
		).toMatchObject({ allowed: false, reason: "kanban_task_agent_unfiltered_heavy_suite" });
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--project", "runtime-integration-serial"],
				env: taskAgentEnv,
			}),
		).toMatchObject({ allowed: false, reason: "kanban_task_agent_unfiltered_heavy_suite" });
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "-t", "some pattern without file path"],
				env: taskAgentEnv,
			}),
		).toMatchObject({ allowed: false, reason: "kanban_task_agent_unfiltered_heavy_suite" });
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "web-vitest",
				args: ["run"],
				env: taskAgentEnv,
			}),
		).toMatchObject({ allowed: false, reason: "kanban_task_agent_unfiltered_heavy_suite" });

		// 看板任务 Agent 放行 precommit-safe 轻量单测、定向文件、显式全量标记、CI 与本地部署验证
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--project", "precommit-safe"],
				env: taskAgentEnv,
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--project=precommit-safe"],
				env: taskAgentEnv,
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--project", "runtime-integration-serial", "test/integration/foo.integration.test.ts"],
				env: taskAgentEnv,
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "check-command",
				args: [],
				env: { ...taskAgentEnv, [HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1" },
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--project", "runtime-integration-parallel"],
				env: { ...taskAgentEnv, [HOST_TEST_LOCAL_DEPLOYMENT_EXECUTION_ID_ENV_VAR]: "deploy-exec-1" },
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--project", "runtime-integration-parallel"],
				env: { ...taskAgentEnv, CI: "true" },
			}).allowed,
		).toBe(true);

		// Vitest 4 kebab-case 与额外带值选项不得被误判成文件过滤参数，宽泛目录、混合宽泛路径、watch 模式、run --version 与 -t -v 亦不得绕过拦截
		for (const unfilteredArgs of [
			["run", "--maxConcurrency", "1"],
			["run", "--max-concurrency", "1"],
			["run", "--max-workers", "2"],
			["run", "--test-name-pattern", "foo"],
			["run", "--reporters", "verbose"],
			["run", "--outputFile.json", "/tmp/report.json"],
			["run", "--test-timeout", "60000"],
			["run", "--changed", "HEAD~1"],
			["run", "-t", "-v"],
			["run", "--version"],
			["run", "--watch", "true"],
			["run", "--watch", "test/utilities/host-test-resource-concurrency-gate.test.ts"],
			["run", "."],
			["run", "./"],
			["run", "test"],
			["run", "test/"],
			["run", "test", "test/utilities/host-test-resource-concurrency-gate.test.ts"],
			["watch"],
			["watch", "test/utilities/host-test-resource-concurrency-gate.test.ts"],
			["run", "--watch"],
		]) {
			expect(
				evaluateFullTestSuiteExecutionGuard({
					target: "root-vitest",
					args: unfilteredArgs,
					env: rvfEnv,
				}),
			).toMatchObject({ allowed: false, reason: "rvf_reviewer_unfiltered_suite" });
			expect(
				evaluateFullTestSuiteExecutionGuard({
					target: "root-vitest",
					args: unfilteredArgs,
					env: taskAgentEnv,
				}),
			).toMatchObject({ allowed: false, reason: "kanban_task_agent_unfiltered_heavy_suite" });
		}
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "web-vitest",
				args: ["run", "src"],
				env: taskAgentEnv,
			}),
		).toMatchObject({ allowed: false, reason: "kanban_task_agent_unfiltered_heavy_suite" });
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "test/utilities/"],
				env: taskAgentEnv,
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["--version"],
				env: rvfEnv,
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["run", "--help"],
				env: rvfEnv,
			}).allowed,
		).toBe(true);
		// 普通人工终端仍可使用 watch 模式
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "root-vitest",
				args: ["watch", "test/utilities/host-test-resource-concurrency-gate.test.ts"],
				env: {},
			}).allowed,
		).toBe(true);

		// 3. 普通人工终端（无 KANBAN_TASK_ID / KANBAN_RVF_REVIEWER_SESSION）：完整放行
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "check-command",
				args: [],
				env: {},
			}).allowed,
		).toBe(true);
		expect(
			evaluateFullTestSuiteExecutionGuard({
				target: "web-vitest",
				args: ["run"],
				env: {},
			}).allowed,
		).toBe(true);
	});

	it("CLI 入口在被护栏拦截时直接返回退出码 2（不进入 biome/tsc/vitest 或闸门排队）", () => {
		const repoRoot = resolve(process.cwd());
		const gatedRunnerScript = join(repoRoot, "scripts", "run-resource-gated-command.ts");
		const canaryScript = join(
			repoRoot,
			"test",
			"git-repository-mutation-safety",
			"run-test-projects-with-invoking-repository-mutation-canary.ts",
		);
		const minimalEnv: NodeJS.ProcessEnv = {
			NODE_OPTIONS: process.env.NODE_OPTIONS,
			PATH: process.env.PATH,
			HOME: process.env.HOME,
		};

		const blockedCheckInTask = spawnSync(process.execPath, ["--import", "tsx", gatedRunnerScript, "check"], {
			cwd: repoRoot,
			env: { ...minimalEnv, KANBAN_TASK_ID: "6c6b5" },
			encoding: "utf8",
		});
		expect(blockedCheckInTask.status).toBe(2);
		expect(blockedCheckInTask.stderr).toContain("npm run check:task");
		expect(blockedCheckInTask.stderr).toContain("npm run check:full");

		const blockedCheckFullInRvf = spawnSync(process.execPath, ["--import", "tsx", gatedRunnerScript, "check:full"], {
			cwd: repoRoot,
			env: { ...minimalEnv, [HOST_TEST_RVF_REVIEWER_SESSION_ENV_VAR]: "1" },
			encoding: "utf8",
		});
		expect(blockedCheckFullInRvf.status).toBe(2);
		expect(blockedCheckFullInRvf.stderr).toContain("KANBAN_RVF_REVIEWER_SESSION=1");

		const blockedWebTestInTask = spawnSync(process.execPath, ["--import", "tsx", gatedRunnerScript, "web:test"], {
			cwd: repoRoot,
			env: { ...minimalEnv, KANBAN_TASK_ID: "6c6b5" },
			encoding: "utf8",
		});
		expect(blockedWebTestInTask.status).toBe(2);
		expect(blockedWebTestInTask.stderr).toContain("npm run web:test:full");

		const blockedWebTestFullInRvf = spawnSync(
			process.execPath,
			["--import", "tsx", gatedRunnerScript, "web:test:full"],
			{
				cwd: repoRoot,
				env: { ...minimalEnv, [HOST_TEST_RVF_REVIEWER_SESSION_ENV_VAR]: "1" },
				encoding: "utf8",
			},
		);
		expect(blockedWebTestFullInRvf.status).toBe(2);
		expect(blockedWebTestFullInRvf.stderr).toContain("KANBAN_RVF_REVIEWER_SESSION=1");

		const blockedWebTestWatchInTask = spawnSync(
			process.execPath,
			["--import", "tsx", gatedRunnerScript, "web:test:watch"],
			{
				cwd: repoRoot,
				env: { ...minimalEnv, KANBAN_TASK_ID: "6c6b5" },
				encoding: "utf8",
			},
		);
		expect(blockedWebTestWatchInTask.status).toBe(2);
		expect(blockedWebTestWatchInTask.stderr).toContain("npm run web:test:full");

		const blockedTestFullInRvf = spawnSync(process.execPath, ["--import", "tsx", gatedRunnerScript, "test:full"], {
			cwd: repoRoot,
			env: { ...minimalEnv, [HOST_TEST_RVF_REVIEWER_SESSION_ENV_VAR]: "1" },
			encoding: "utf8",
		});
		expect(blockedTestFullInRvf.status).toBe(2);
		expect(blockedTestFullInRvf.stderr).toContain("KANBAN_RVF_REVIEWER_SESSION=1");

		const blockedCanaryWatchInTask = spawnSync(
			process.execPath,
			["--import", "tsx", canaryScript, "--", "vitest", "run", "--watch", "--project", "runtime-integration"],
			{
				cwd: repoRoot,
				env: { ...minimalEnv, KANBAN_TASK_ID: "6c6b5" },
				encoding: "utf8",
			},
		);
		expect(blockedCanaryWatchInTask.status).toBe(2);
		expect(blockedCanaryWatchInTask.stderr).toContain("npm run test:full");

		const blockedCanaryInTask = spawnSync(
			process.execPath,
			["--import", "tsx", canaryScript, "--", "vitest", "run", "--project", "runtime-integration"],
			{
				cwd: repoRoot,
				env: { ...minimalEnv, KANBAN_TASK_ID: "6c6b5" },
				encoding: "utf8",
			},
		);
		expect(blockedCanaryInTask.status).toBe(2);
		expect(blockedCanaryInTask.stderr).toContain("npm run test:full");
	}, 60_000);

	it("expandLegacyRuntimeIntegrationProjectArguments 向下兼容展开旧 project 名称", () => {
		expect(
			expandLegacyRuntimeIntegrationProjectArguments([
				"run",
				"--project",
				"runtime-integration",
				"test/runtime/deployment/verification-script-runner.integration.test.ts",
			]),
		).toEqual([
			"run",
			"--project",
			"runtime-integration-parallel",
			"--project",
			"runtime-integration-serial",
			"test/runtime/deployment/verification-script-runner.integration.test.ts",
		]);
		expect(expandLegacyRuntimeIntegrationProjectArguments(["run", "--project=runtime-integration"])).toEqual([
			"run",
			"--project=runtime-integration-parallel",
			"--project=runtime-integration-serial",
		]);
		expect(expandLegacyRuntimeIntegrationProjectArguments(["run", "-p=runtime-integration"])).toEqual([
			"run",
			"--project=runtime-integration-parallel",
			"--project=runtime-integration-serial",
		]);
		expect(expandLegacyRuntimeIntegrationProjectArguments(["run", "-p", "runtime-integration"])).toEqual([
			"run",
			"--project",
			"runtime-integration-parallel",
			"--project",
			"runtime-integration-serial",
		]);
		expect(expandLegacyRuntimeIntegrationProjectArguments(["run", "--project", "precommit-safe"])).toEqual([
			"run",
			"--project",
			"precommit-safe",
		]);
	});

	it("heavy-test(1) 严格互斥并按双等待者 FIFO 顺序依次获得槽位，等待超时打印持有者提示", async () => {
		const gateRoot = createIsolatedGateRoot();
		const stderrLines: string[] = [];
		const acquiredOrder: string[] = [];

		const first = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "first-heavy",
			gateRootDirectoryPath: gateRoot,
			worktreePath: "/tmp/wt-alpha",
			forceEnable: true,
			pollIntervalMs: 30,
		});
		expect(first.bypassed).toBe(false);
		expect(first.slotIndex).toBe(0);
		acquiredOrder.push("first");

		const secondPromise = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "second-heavy",
			gateRootDirectoryPath: gateRoot,
			worktreePath: "/tmp/wt-beta",
			forceEnable: true,
			pollIntervalMs: 30,
			waitNoticeDelayMs: 60,
			stderrWrite: (line) => stderrLines.push(line),
		}).then((slot) => {
			acquiredOrder.push("second");
			return slot;
		});

		await vi.waitFor(
			() => {
				expect(stderrLines.some((line) => line.includes("排队等待 heavy-test") && line.includes("wt-alpha"))).toBe(
					true,
				);
			},
			{ timeout: 5_000 },
		);

		// 确保第三个等待者在第二个之后入队，验证真实双等待者 FIFO 顺序
		await delay(20);
		const thirdPromise = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "third-heavy",
			gateRootDirectoryPath: gateRoot,
			worktreePath: "/tmp/wt-gamma",
			forceEnable: true,
			pollIntervalMs: 30,
		}).then((slot) => {
			acquiredOrder.push("third");
			return slot;
		});

		const queueDir = join(gateRoot, "heavy-test", "queue");
		await vi.waitFor(
			() => {
				expect(readdirSync(queueDir).filter((name) => name.endsWith(".json")).length).toBe(2);
			},
			{ timeout: 5_000 },
		);

		first.release();
		const second = await secondPromise;
		expect(acquiredOrder).toEqual(["first", "second"]);
		expect(stderrLines.some((line) => line.includes("已获得 heavy-test 槽位"))).toBe(true);

		second.release();
		const third = await thirdPromise;
		expect(acquiredOrder).toEqual(["first", "second", "third"]);
		third.release();
	});

	it("light-test(3) 与 typecheck(2) 允许并发到容量上限并排队超出者", async () => {
		const gateRoot = createIsolatedGateRoot();

		const light1 = await acquireHostTestResourceSlot({
			pool: "light-test",
			commandLabel: "l1",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		const light2 = await acquireHostTestResourceSlot({
			pool: "light-test",
			commandLabel: "l2",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		const light3 = await acquireHostTestResourceSlot({
			pool: "light-test",
			commandLabel: "l3",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		expect(new Set([light1.slotIndex, light2.slotIndex, light3.slotIndex]).size).toBe(3);

		let light4Acquired = false;
		const light4Promise = acquireHostTestResourceSlot({
			pool: "light-test",
			commandLabel: "l4",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		}).then((slot) => {
			light4Acquired = true;
			return slot;
		});

		await delay(80);
		expect(light4Acquired).toBe(false);

		light2.release();
		const light4 = await light4Promise;
		expect(light4.slotIndex).toBe(light2.slotIndex);
		light1.release();
		light3.release();
		light4.release();

		const tc1 = await acquireHostTestResourceSlot({
			pool: "typecheck",
			commandLabel: "tc1",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		const tc2 = await acquireHostTestResourceSlot({
			pool: "typecheck",
			commandLabel: "tc2",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		expect(new Set([tc1.slotIndex, tc2.slotIndex]).size).toBe(2);
		tc1.release();
		tc2.release();
	});

	it("自动回收死 PID 孤儿 lease 与残缺目录；但包装 PID 死亡而子进程存活时保持占位，且 release 不误删他人活槽位", async () => {
		const gateRoot = createIsolatedGateRoot();
		const staleSlotDir = join(gateRoot, "heavy-test", "slots", "slot-0");
		mkdirSync(staleSlotDir, { recursive: true });
		writeFileSync(
			join(staleSlotDir, "lease.json"),
			JSON.stringify({
				leaseToken: "dead-token-1",
				pid: 99_999_999,
				processStartedAt: "Mon Jan  1 00:00:00 2020",
				childPid: null,
				childProcessStartedAt: null,
				worktreePath: "/tmp/dead-wt",
				pool: "heavy-test",
				commandLabel: "dead-run",
				acquiredAtIso: "2020-01-01T00:00:00.000Z",
			}),
			"utf8",
		);

		const acquiredAfterDeadLease = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "reclaimer",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		expect(acquiredAfterDeadLease.slotIndex).toBe(0);
		// 模拟外部已改写 leaseToken（归属他人），验证旧句柄 release 不得误删槽位
		writeFileSync(
			join(staleSlotDir, "lease.json"),
			JSON.stringify({
				leaseToken: "other-live-owner",
				pid: process.pid,
				processStartedAt: null,
				childPid: null,
				childProcessStartedAt: null,
				worktreePath: "/tmp/other-owner",
				pool: "heavy-test",
				commandLabel: "other",
				acquiredAtIso: new Date().toISOString(),
			}),
			"utf8",
		);
		acquiredAfterDeadLease.release();
		expect(existsSync(staleSlotDir)).toBe(true);

		// 模拟包装 PID 已死亡、但被包装子进程（此处用当前活进程 PID 模拟）仍存活：不得提前回收
		writeFileSync(
			join(staleSlotDir, "lease.json"),
			JSON.stringify({
				leaseToken: "dead-wrapper-live-child",
				pid: 99_999_998,
				processStartedAt: "Mon Jan  1 00:00:00 2020",
				childPid: process.pid,
				childProcessStartedAt: null,
				worktreePath: "/tmp/live-child-wt",
				pool: "heavy-test",
				commandLabel: "vitest-live-child",
				acquiredAtIso: new Date().toISOString(),
			}),
			"utf8",
		);
		const abortController = new AbortController();
		const blockedWaiter = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "blocked-by-live-child",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
			signal: abortController.signal,
		});
		await delay(90);
		abortController.abort();
		await expect(blockedWaiter).rejects.toThrow("Aborted");

		// 清理 lease.json 模拟残缺目录并把 mtime 拨回过去，验证能正确回收
		writeFileSync(join(staleSlotDir, "lease.json"), "not-json", "utf8");
		const pastDate = new Date(Date.now() - 10_000);
		utimesSync(staleSlotDir, pastDate, pastDate);

		const acquiredAfterIncompleteSlot = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "reclaimer-incomplete",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			incompleteSlotReclaimGraceMs: 1_000,
			pollIntervalMs: 25,
		});
		expect(acquiredAfterIncompleteSlot.slotIndex).toBe(0);
		acquiredAfterIncompleteSlot.release();
	});

	it("KANBAN_TEST_RESOURCE_GATE=off 豁免闸门，且排队中收到 AbortSignal 会立即清理票据", async () => {
		const gateRoot = createIsolatedGateRoot();
		const holder = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "holder",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
		});

		const bypassed = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "nested-child",
			gateRootDirectoryPath: gateRoot,
			env: { [HOST_TEST_RESOURCE_GATE_ENV_VAR]: "off" },
		});
		expect(bypassed.bypassed).toBe(true);
		expect(bypassed.slotIndex).toBeNull();
		bypassed.release();

		const abortController = new AbortController();
		const abortedWait = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "aborted-waiter",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 30,
			signal: abortController.signal,
		});
		await delay(60);
		abortController.abort();
		await expect(abortedWait).rejects.toThrow("Aborted");

		const queueDir = join(gateRoot, "heavy-test", "queue");
		expect(existsSync(queueDir)).toBe(true);
		expect(readdirSync(queueDir).filter((name) => name.endsWith(".json"))).toEqual([]);
		holder.release();
	});

	it("resolveVitestResourcePriority 为 heavy-test 的 1-3 个显式文件自动赋高优，且带 --outputFile 时不触发三段拆跑", () => {
		expect(
			resolveVitestResourcePriority(
				[
					"run",
					"--project",
					"runtime-integration-serial",
					"test/integration/standard-local-redeployment-packaged-flow.integration.test.ts",
					"test/integration/agent-session-pty-host-persistent-preference-packaged-runtime.integration.test.ts",
				],
				{ pool: "heavy-test", env: {} },
			),
		).toBe("high");
		// 4 个以上文件或全量套件保持 normal
		expect(
			resolveVitestResourcePriority(["run", "--project", "runtime-integration-serial"], {
				pool: "heavy-test",
				env: {},
			}),
		).toBe("normal");
		expect(
			resolveVitestResourcePriority(
				["run", "a.integration.test.ts", "b.integration.test.ts", "c.integration.test.ts", "d.integration.test.ts"],
				{ pool: "heavy-test", env: {} },
			),
		).toBe("normal");
		// 显式环境变量覆盖
		expect(
			resolveVitestResourcePriority(["run"], {
				pool: "heavy-test",
				env: { [HOST_TEST_RESOURCE_PRIORITY_ENV_VAR]: "high" },
			}),
		).toBe("high");
		expect(
			resolveVitestResourcePriority(["run", "a.integration.test.ts"], {
				pool: "heavy-test",
				env: { [HOST_TEST_RESOURCE_PRIORITY_ENV_VAR]: "normal" },
			}),
		).toBe("normal");

		// 无参全量走三段拆跑；带 --outputFile 等参数保持单次运行不覆盖报告
		expect(shouldUseStagedFullRootTests([])).toBe(true);
		expect(shouldUseStagedFullRootTests(["--reporter=json", "--outputFile=/tmp/out.json"])).toBe(false);
		expect(shouldUseStagedFullRootTests(["--project", "precommit-safe"])).toBe(false);
	});

	it("高优先级票据优先于 normal 获槽，但连续插队达到上限后强制放行队首 normal 防饿死", async () => {
		const gateRoot = createIsolatedGateRoot();
		const holder = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "initial-holder",
			gateRootDirectoryPath: gateRoot,
			slotLimit: 1,
			forceEnable: true,
			env: {},
		});

		const acquiredOrder: string[] = [];
		// normal 先入队
		const normalPromise = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "normal-waiter",
			priority: "normal",
			maxConsecutiveHighAcquisitions: 2,
			gateRootDirectoryPath: gateRoot,
			slotLimit: 1,
			pollIntervalMs: 25,
			forceEnable: true,
			env: {},
			stderrWrite: () => {},
		}).then((slot) => {
			acquiredOrder.push("normal");
			return slot;
		});
		await delay(40);

		// high-1 / high-2 / high-3 随后入队（上限=2：前两次插队成功，第 3 次前必须先放行 normal）
		const high1Promise = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "high-1",
			priority: "high",
			maxConsecutiveHighAcquisitions: 2,
			gateRootDirectoryPath: gateRoot,
			slotLimit: 1,
			pollIntervalMs: 25,
			forceEnable: true,
			env: {},
			stderrWrite: () => {},
		}).then((slot) => {
			acquiredOrder.push("high-1");
			return slot;
		});
		await delay(20);
		const high2Promise = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "high-2",
			priority: "high",
			maxConsecutiveHighAcquisitions: 2,
			gateRootDirectoryPath: gateRoot,
			slotLimit: 1,
			pollIntervalMs: 25,
			forceEnable: true,
			env: {},
			stderrWrite: () => {},
		}).then((slot) => {
			acquiredOrder.push("high-2");
			return slot;
		});
		await delay(20);
		const high3Promise = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "high-3",
			priority: "high",
			maxConsecutiveHighAcquisitions: 2,
			gateRootDirectoryPath: gateRoot,
			slotLimit: 1,
			pollIntervalMs: 25,
			forceEnable: true,
			env: {},
			stderrWrite: () => {},
		}).then((slot) => {
			acquiredOrder.push("high-3");
			return slot;
		});
		await delay(40);

		holder.release();
		const s1 = await high1Promise;
		s1.release();
		const s2 = await high2Promise;
		s2.release();
		const sNormal = await normalPromise;
		sNormal.release();
		const s3 = await high3Promise;
		s3.release();

		expect(acquiredOrder).toEqual(["high-1", "high-2", "normal", "high-3"]);
	});

	it("inspectHostTestResourceGateActivity 纯只读扫描四池活槽与活排队，剔除僵尸/死 PID/签名漂移并绝不创建锁目录", () => {
		const missingGateRoot = join(createIsolatedGateRoot(), "not-created-yet");
		const emptySnap = inspectHostTestResourceGateActivity({
			[HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR]: missingGateRoot,
		});
		expect(emptySnap.busy).toBe(false);
		expect(emptySnap.totalActiveSlots).toBe(0);
		expect(emptySnap.totalQueuedWaiters).toBe(0);
		expect(existsSync(missingGateRoot)).toBe(false);

		const gateRoot = createIsolatedGateRoot();
		// heavy-test: 1 个活槽（包装死但子进程活）+ 1 个死槽 + 1 个签名漂移槽 + 1 个损坏 JSON 槽
		mkdirSync(join(gateRoot, "heavy-test", "slots", "slot-0"), { recursive: true });
		mkdirSync(join(gateRoot, "heavy-test", "slots", "slot-1"), { recursive: true });
		mkdirSync(join(gateRoot, "heavy-test", "slots", "slot-2"), { recursive: true });
		mkdirSync(join(gateRoot, "heavy-test", "slots", "slot-3"), { recursive: true });
		mkdirSync(join(gateRoot, "heavy-test", "queue"), { recursive: true });
		writeFileSync(
			join(gateRoot, "heavy-test", "slots", "slot-0", "lease.json"),
			JSON.stringify({
				leaseToken: "tok-0",
				pid: 50001,
				processStartedAt: "Mon Dec 14 08:00:00 2026",
				childPid: 50002,
				childProcessStartedAt: "Mon Dec 14 08:00:01 2026",
				worktreePath: "/tmp/wt",
				pool: "heavy-test",
				commandLabel: "root-full-vitest",
				acquiredAtIso: "2026-12-14T00:00:00.000Z",
			}),
			"utf8",
		);
		writeFileSync(
			join(gateRoot, "heavy-test", "slots", "slot-1", "lease.json"),
			JSON.stringify({
				leaseToken: "tok-dead",
				pid: 50003,
				processStartedAt: "Mon Dec 14 08:00:00 2026",
				childPid: null,
				childProcessStartedAt: null,
				worktreePath: "/tmp/wt",
				pool: "heavy-test",
				commandLabel: "stale-dead",
				acquiredAtIso: "2026-12-14T00:00:00.000Z",
			}),
			"utf8",
		);
		writeFileSync(
			join(gateRoot, "heavy-test", "slots", "slot-2", "lease.json"),
			JSON.stringify({
				leaseToken: "tok-reused",
				pid: 50004,
				processStartedAt: "Mon Dec 14 07:00:00 2026",
				childPid: null,
				childProcessStartedAt: null,
				worktreePath: "/tmp/wt",
				pool: "heavy-test",
				commandLabel: "stale-reused",
				acquiredAtIso: "2026-12-14T00:00:00.000Z",
			}),
			"utf8",
		);
		writeFileSync(join(gateRoot, "heavy-test", "slots", "slot-3", "lease.json"), "{broken", "utf8");
		// 队列中：50002 与活槽 childPid 重叠（瞬态获槽未删票，应去重）；50005 真实排队；50006 已退出死排队
		writeFileSync(
			join(gateRoot, "heavy-test", "queue", "0001-50002.json"),
			JSON.stringify({
				pid: 50002,
				processStartedAt: "Mon Dec 14 08:00:01 2026",
				worktreePath: "/tmp/wt",
				commandLabel: "overlap-ticket",
				enqueuedAtIso: "2026-12-14T00:00:02.000Z",
			}),
			"utf8",
		);
		writeFileSync(
			join(gateRoot, "heavy-test", "queue", "0002-50005.json"),
			JSON.stringify({
				pid: 50005,
				processStartedAt: "Mon Dec 14 08:01:00 2026",
				worktreePath: "/tmp/wt",
				commandLabel: "waiting-train",
				enqueuedAtIso: "2026-12-14T00:01:00.000Z",
			}),
			"utf8",
		);
		writeFileSync(
			join(gateRoot, "heavy-test", "queue", "0003-50006.json"),
			JSON.stringify({
				pid: 50006,
				processStartedAt: "Mon Dec 14 08:01:00 2026",
				worktreePath: "/tmp/wt",
				commandLabel: "dead-waiter",
				enqueuedAtIso: "2026-12-14T00:01:00.000Z",
			}),
			"utf8",
		);

		// typecheck 池有 1 个活槽
		mkdirSync(join(gateRoot, "typecheck", "slots", "slot-0"), { recursive: true });
		writeFileSync(
			join(gateRoot, "typecheck", "slots", "slot-0", "lease.json"),
			JSON.stringify({
				leaseToken: "tok-tsc",
				pid: 50007,
				processStartedAt: "Mon Dec 14 08:02:00 2026",
				childPid: null,
				childProcessStartedAt: null,
				worktreePath: "/tmp/wt",
				pool: "typecheck",
				commandLabel: "tsc-check",
				acquiredAtIso: "2026-12-14T00:02:00.000Z",
			}),
			"utf8",
		);

		const observed: Array<{ pool: string; position: number | null }> = [];
		const snap = inspectHostTestResourceGateActivity(
			{ [HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR]: gateRoot },
			{
				onLiveEntry: (entry) => observed.push(entry),
				isProcessAlive: (pid) => pid === 50002 || pid === 50004 || pid === 50005 || pid === 50007,
				readProcessStartedAtSignature: (pid) => {
					if (pid === 50002) return "Mon Dec 14 08:00:01 2026";
					if (pid === 50004) return "Mon Dec 14 08:30:00 2026"; // 与 lease 不一致（PID 复用）
					if (pid === 50005) return "Mon Dec 14 08:01:00 2026";
					if (pid === 50007) return "Mon Dec 14 08:02:00 2026";
					return null;
				},
			},
		);

		expect(snap.busy).toBe(true);
		expect(observed).toHaveLength(3);
		expect(observed.filter((row) => row.position !== null)).toMatchObject([{ pool: "heavy-test", position: 1 }]);
		expect(snap.totalActiveSlots).toBe(2);
		expect(snap.totalQueuedWaiters).toBe(1);
		expect(snap.pools["heavy-test"].activeSlots).toBe(1);
		expect(snap.pools["heavy-test"].activeCommands).toEqual(["root-full-vitest"]);
		expect(snap.pools["heavy-test"].queuedWaiters).toBe(1);
		expect(snap.pools["heavy-test"].queuedCommands).toEqual(["waiting-train"]);
		expect(snap.pools.typecheck.activeSlots).toBe(1);
		expect(snap.pools["medium-test"].activeSlots).toBe(0);
		expect(snap.pools["light-test"].activeSlots).toBe(0);
		// 绝不创建 .gate-mutex
		expect(existsSync(join(gateRoot, "heavy-test", ".gate-mutex"))).toBe(false);
		expect(existsSync(join(gateRoot, "typecheck", ".gate-mutex"))).toBe(false);
		expect(snap.unreadablePools).toEqual([]);
	});

	it("inspectHostTestResourceGateActivity 排除 Ctrl-Z 挂起排队者，且目录不可读时 fail-closed 判忙", () => {
		const gateRoot = createIsolatedGateRoot();
		const queueDir = join(gateRoot, "heavy-test", "queue");
		const slotsDir = join(gateRoot, "heavy-test", "slots");
		mkdirSync(queueDir, { recursive: true });
		mkdirSync(slotsDir, { recursive: true });

		// 1) 挂起（SIGSTOP / stopped=true）排队者不阻止发车
		writeFileSync(
			join(queueDir, "0001-60001.json"),
			JSON.stringify({
				pid: 60001,
				processStartedAt: "Mon Dec 14 08:00:00 2026",
				worktreePath: "/tmp/wt",
				commandLabel: "stopped-waiter",
				enqueuedAtIso: "2026-12-14T00:00:00.000Z",
			}),
			"utf8",
		);
		const stoppedSnap = inspectHostTestResourceGateActivity(
			{ [HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR]: gateRoot },
			{
				observeProcesses: () =>
					new Map([[60001, { alive: true, stopped: true, startedAt: "Mon Dec 14 08:00:00 2026" }]]),
			},
		);
		expect(stoppedSnap.busy).toBe(false);
		expect(stoppedSnap.totalQueuedWaiters).toBe(0);

		// 2) slots 目录无读权限，以及单 lease.json / queue/*.json 文件自身无读权限时均 fail-closed 判 busy=true
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			chmodSync(slotsDir, 0o000);
			try {
				const unreadableSnap = inspectHostTestResourceGateActivity(
					{ [HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR]: gateRoot },
					{ observeProcesses: () => new Map() },
				);
				expect(unreadableSnap.busy).toBe(true);
				expect(unreadableSnap.unreadablePools).toEqual(["heavy-test"]);
				expect(unreadableSnap.inspectErrors.length).toBeGreaterThan(0);
			} finally {
				chmodSync(slotsDir, 0o755);
			}

			// 单 lease.json 无读权限
			const slot0Dir = join(slotsDir, "slot-0");
			mkdirSync(slot0Dir, { recursive: true });
			const leasePath = join(slot0Dir, "lease.json");
			writeFileSync(
				leasePath,
				JSON.stringify({
					leaseToken: "tok-unreadable",
					pid: 60002,
					processStartedAt: "Mon Dec 14 08:00:00 2026",
					childPid: null,
					childProcessStartedAt: null,
					worktreePath: "/tmp/wt",
					pool: "heavy-test",
					commandLabel: "unreadable-lease",
					acquiredAtIso: "2026-12-14T00:00:00.000Z",
				}),
				"utf8",
			);
			chmodSync(leasePath, 0o000);
			try {
				const unreadableLeaseSnap = inspectHostTestResourceGateActivity(
					{ [HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR]: gateRoot },
					{ observeProcesses: () => new Map() },
				);
				expect(unreadableLeaseSnap.busy).toBe(true);
				expect(unreadableLeaseSnap.unreadablePools).toEqual(["heavy-test"]);
				expect(unreadableLeaseSnap.inspectErrors.some((msg) => msg.includes("lease.json"))).toBe(true);
			} finally {
				chmodSync(leasePath, 0o644);
			}

			// 单 queue/*.json 无读权限
			const queueTicketPath = join(queueDir, "0001-60001.json");
			chmodSync(queueTicketPath, 0o000);
			try {
				const unreadableTicketSnap = inspectHostTestResourceGateActivity(
					{ [HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR]: gateRoot },
					{ observeProcesses: () => new Map() },
				);
				expect(unreadableTicketSnap.busy).toBe(true);
				expect(unreadableTicketSnap.unreadablePools).toEqual(["heavy-test"]);
				expect(unreadableTicketSnap.inspectErrors.some((msg) => msg.includes("0001-60001.json"))).toBe(true);
			} finally {
				chmodSync(queueTicketPath, 0o644);
			}
		}
	});
});
