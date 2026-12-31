import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import {
	analyzeAffectedChecksPlan,
	analyzeAlwaysSkippedTestFile,
	buildRootReverseImportIndex,
	CHECK_TASK_MAX_PRECOMMIT_FILES_ENV_VAR,
	collectRuntimeLocalImportSpecifiers,
	DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES,
	extractWebUiRuntimeAliasPathsFromVitestConfig,
	extractWebUiSharedRuntimeSourcePaths,
	type MainlineTestTrainPolicy,
	planChangedFiles,
	resolveBiomeCheckPlan,
	resolveChangedFilesInWorktree,
	resolveMaxAffectedPrecommitFiles,
	resolveWebUiRuntimeOnlyDependencyGraph,
	resolveWebUiSharedRuntimeDependencyGraph,
	selectBudgetedPrecommitSafeTestFiles,
} from "../../scripts/run-affected-checks";
import { isIncrementalTscDisabled } from "../../scripts/run-resource-gated-command";
import { globMatchesRelativePath, selectAffectedIntegrationTests } from "../affected-integration-test-mapping";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { RUNTIME_INTEGRATION_SERIAL_FILES } from "../runtime-integration-serial-files";
import { judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline } from "../utilities/load-sensitive-wall-clock-two-tier-deadline";

const SAMPLE_POLICY: MainlineTestTrainPolicy = {
	schemaVersion: 1,
	enabled: false,
	highBlastRadiusPathGlobs: [
		"package.json",
		"vitest.config.ts",
		"src/core/api-contract.ts",
		"src/core/*-contract.ts",
		"src/inter-work-unit-relation-ledger/**",
		"test/git-repository-mutation-safety/**",
	],
	platformSpecificPathGlobs: [
		"src/deployment/verification-execution-linux-kernel-containment*.ts",
		"packages/desktop/**",
	],
};

const SAMPLE_INTEGRATION_FILES = [
	"test/runtime/deployment/verification-auto-cleanup.integration.test.ts",
	"test/runtime/deployment/verification-script-runner.integration.test.ts",
	"test/integration/local-deployment-execution.integration.test.ts",
	"test/integration/peer-task-claim-between-two-isolated-instances.integration.test.ts",
	"test/integration/workspace-state.integration.test.ts",
];

describe("run-affected-checks", () => {
	it("根清单对比固定基准与工作树：脚本不触发 Web 全量，依赖、引擎、条件解析或缺证仍触发", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "web-inputs" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "test"));
		const file = join(root, "package.json");
		const manifest = {
			scripts: { check: "old" },
			dependencies: { lib: "1" },
			exports: { node: "./node.js", default: "./index.js" },
		};
		writeFileSync(file, JSON.stringify(manifest));
		const base = repo.commitAllRepositoryFilesAtDate({
			message: "base",
			authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
		});
		const plan = (...extra: string[]) => planChangedFiles(root, ["package.json", ...extra], null, undefined, base);
		writeFileSync(file, JSON.stringify({ ...manifest, scripts: { check: "new" } }));
		expect(plan()).toMatchObject({ webTestMode: "skip", runWebTypecheck: true, rootPackageWebInputsUnchanged: true });
		expect(plan("web-ui/src/a.ts").webTestMode).toBe("related");
		expect(plan("web-ui/package.json").webTestMode).toBe("full");
		expect(planChangedFiles(root, ["package.json"]).webTestMode).toBe("full");
		for (const change of [
			{ dependencies: { lib: "2" } },
			{ engines: { node: ">=22" } },
			{ exports: { default: "./index.js", node: "./node.js" } },
			{ type: "module" },
			{ version: "1.0.0" },
			{ browserslist: ["last 2 versions"] },
		]) {
			writeFileSync(file, JSON.stringify({ ...manifest, ...change }));
			expect(plan().webTestMode).toBe("full");
		}
		writeFileSync(file, "{");
		expect(plan().webTestMode).toBe("full");
	});

	it("extractWebUiSharedRuntimeSourcePaths 安全解析含 @/* 字面量、注释与 **/ glob 的 tsconfig", () => {
		const realTsconfigText = readFileSync(resolve(process.cwd(), "web-ui", "tsconfig.json"), "utf8");
		const sharedPaths = extractWebUiSharedRuntimeSourcePaths(realTsconfigText);
		expect(sharedPaths).toContain("src/core/api-contract.ts");
		expect(sharedPaths).toContain("src/trpc/app-router.ts");
		expect(sharedPaths.every((path) => path.startsWith("src/"))).toBe(true);

		// 回归测试：含 "@/*" 字面量与后续块注释/glob 时不得因正则吞内容崩溃
		const syntheticTsconfig = `{
			"compilerOptions": {
				"paths": {
					"@/*": ["src/*"], // 行尾注释
					"@runtime-contract": ["../src/core/api-contract.ts"] /* 块注释 */
				}
			},
			"include": ["src/**/*.ts"]
		}`;
		expect(extractWebUiSharedRuntimeSourcePaths(syntheticTsconfig)).toEqual(["src/core/api-contract.ts"]);
	});

	it("resolveWebUiSharedRuntimeDependencyGraph 追踪 @runtime-* 的传递依赖（如 agent-work-progress 与 *-contract）", () => {
		const repoRoot = process.cwd();
		const tsconfigText = readFileSync(resolve(repoRoot, "web-ui", "tsconfig.json"), "utf8");
		const graph = resolveWebUiSharedRuntimeDependencyGraph(tsconfigText, repoRoot);

		expect(graph.dependencyToDirectEntries["src/core/agent-work-progress.ts"]).toContain(
			"src/core/session-activity.ts",
		);
		expect(graph.dependencyToDirectEntries["src/core/peer-task-claim-contract.ts"]).toContain(
			"src/core/api-contract.ts",
		);
		// web-ui/src 通过相对路径直接导入的根仓文件（如 conversation-turn-projection.ts）也必须被纳入前端影响图
		expect(graph.dependencyToDirectEntries["src/conversation-tree/conversation-turn-projection.ts"]).toContain(
			"src/conversation-tree/conversation-turn-projection.ts",
		);

		const plan = analyzeAffectedChecksPlan({
			changedFiles: ["src/core/agent-work-progress.ts"],
			webUiSharedRuntimeDependencyGraph: graph,
			policy: SAMPLE_POLICY,
			allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
		});
		expect(plan.runWebTypecheck).toBe(true);
		expect(plan.webTestMode).toBe("related");
		expect(plan.webRelatedInputFiles).toContain("../src/core/session-activity.ts");
	});

	it("纯后端非契约改动自动跳过 web:typecheck 与 web:test 并命中领域集成测试", () => {
		const plan = analyzeAffectedChecksPlan({
			changedFiles: ["src/deployment/verification-script-runner.ts"],
			webUiSharedRuntimePaths: ["src/core/api-contract.ts", "src/trpc/app-router.ts"],
			policy: SAMPLE_POLICY,
			allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
		});

		expect(plan.runWebTypecheck).toBe(false);
		expect(plan.webTestMode).toBe("skip");
		expect(plan.webSkipReason).toBe("no web-ui or shared runtime contract changes");
		expect(plan.highBlastRadiusMatches).toEqual([]);
		expect(plan.selectedIntegrationTestFiles).toEqual([
			"test/runtime/deployment/verification-auto-cleanup.integration.test.ts",
			"test/integration/local-deployment-execution.integration.test.ts",
			"test/runtime/deployment/verification-script-runner.integration.test.ts",
		]);
	});

	it("改动共享 @runtime-* 契约或删除文件时均不静默跳过检查与高扇出告警", () => {
		const plan = analyzeAffectedChecksPlan({
			changedFiles: ["src/core/api-contract.ts", "web-ui/vitest.config.ts"],
			webUiSharedRuntimePaths: ["src/core/api-contract.ts", "src/trpc/app-router.ts"],
			policy: SAMPLE_POLICY,
			allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
		});

		expect(plan.runWebTypecheck).toBe(true);
		expect(plan.webTestMode).toBe("full");
		expect(plan.highBlastRadiusMatches).toEqual(["src/core/api-contract.ts"]);
	});

	it.each(["launch-rvf-reviewer.mjs", "review-supplement.mjs"])(
		"改动 RVF %s 时命中对应显式单测，且显式非法 --base 立即报错",
		(script) => {
			const plan = analyzeAffectedChecksPlan({
				changedFiles: [`.codex/skills/cline-kanban-simplified-review-and-validated-fix/scripts/${script}`],
				webUiSharedRuntimePaths: [],
				policy: SAMPLE_POLICY,
				allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
			});
			expect(plan.explicitPrecommitTestFiles).toContain(
				"test/agent-skills/simplified-rvf-reviewer-launcher.test.ts",
			);
			expect(plan.explicitPrecommitTestFiles).toContain(
				"test/scripts/launch-rvf-reviewer-availability-cache.test.ts",
			);

			expect(() => resolveChangedFilesInWorktree(process.cwd(), "refs/heads/non-existent-base-ref-6c6b5")).toThrow(
				/Git 变更探测命令失败/u,
			);
		},
	);

	it("isIncrementalTscDisabled 正确识别 --incremental=false 与环境变量开关", () => {
		expect(isIncrementalTscDisabled([], {})).toBe(false);
		expect(isIncrementalTscDisabled(["--incremental=false"], {})).toBe(true);
		expect(isIncrementalTscDisabled(["--incremental", "false"], {})).toBe(true);
		expect(isIncrementalTscDisabled(["--tsBuildInfoFile=/tmp/x"], {})).toBe(true);
		expect(isIncrementalTscDisabled([], { KANBAN_TSC_INCREMENTAL: "off" })).toBe(true);
	});

	it("命中 platformSpecificPathGlobs 时输出平台风险提示，且 selectAffectedIntegrationTests 遵守上限并优先直接改动文件", () => {
		const plan = analyzeAffectedChecksPlan({
			changedFiles: ["src/deployment/verification-execution-linux-kernel-containment.ts"],
			webUiSharedRuntimePaths: [],
			policy: SAMPLE_POLICY,
			allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
		});
		expect(plan.platformSpecificMatches).toEqual([
			"src/deployment/verification-execution-linux-kernel-containment.ts",
		]);

		const capped = selectAffectedIntegrationTests({
			changedFiles: [
				"src/deployment/verification-script-runner.ts",
				"test/integration/workspace-state.integration.test.ts",
			],
			allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
			maxSelectedFiles: 2,
		});
		expect(capped.selectedFiles).toEqual([
			"test/integration/workspace-state.integration.test.ts",
			"test/runtime/deployment/verification-auto-cleanup.integration.test.ts",
		]);
		expect(capped.truncatedOverflowFiles).toEqual([
			"test/integration/local-deployment-execution.integration.test.ts",
			"test/runtime/deployment/verification-script-runner.integration.test.ts",
		]);
	});

	it("globMatchesRelativePath 正确处理单层通配符与递归双星号", () => {
		expect(
			globMatchesRelativePath(
				"src/inter-work-unit-relation-ledger/**",
				"src/inter-work-unit-relation-ledger/a/b.ts",
			),
		).toBe(true);
		expect(
			globMatchesRelativePath(
				"test/runtime/deployment/*.integration.test.ts",
				"test/runtime/deployment/run.integration.test.ts",
			),
		).toBe(true);
		expect(
			globMatchesRelativePath(
				"test/runtime/deployment/*.integration.test.ts",
				"test/runtime/deployment/sub/run.integration.test.ts",
			),
		).toBe(false);
		expect(globMatchesRelativePath("src/state/workspace-state*.ts", "src/state/workspace-state-snapshot.ts")).toBe(
			true,
		);
	});

	it("resolveMaxAffectedPrecommitFiles 按 CLI > 环境变量 > 策略 > 默认值解析，并支持 0 关闭上限", () => {
		expect(resolveMaxAffectedPrecommitFiles({ env: {}, policy: null })).toBe(DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES);
		expect(
			resolveMaxAffectedPrecommitFiles({
				env: {},
				policy: { ...SAMPLE_POLICY, tier1MaxAffectedPrecommitFiles: 45 },
			}),
		).toBe(45);
		expect(
			resolveMaxAffectedPrecommitFiles({
				env: { [CHECK_TASK_MAX_PRECOMMIT_FILES_ENV_VAR]: "0" },
				policy: { ...SAMPLE_POLICY, tier1MaxAffectedPrecommitFiles: 45 },
			}),
		).toBe(0);
		expect(
			resolveMaxAffectedPrecommitFiles({
				env: { [CHECK_TASK_MAX_PRECOMMIT_FILES_ENV_VAR]: "not-a-number" },
				policy: { ...SAMPLE_POLICY, tier1MaxAffectedPrecommitFiles: 45 },
			}),
		).toBe(45);
		expect(
			resolveMaxAffectedPrecommitFiles({
				cliMaxPrecommitFiles: 25,
				env: { [CHECK_TASK_MAX_PRECOMMIT_FILES_ENV_VAR]: "0" },
				policy: { ...SAMPLE_POLICY, tier1MaxAffectedPrecommitFiles: 45 },
			}),
		).toBe(25);
	});

	it("selectBudgetedPrecommitSafeTestFiles 在未超预算时走 related，超预算时永不截断直接改动测试并优先聚焦非枢纽依赖", () => {
		const reverseGraph = new Map<string, string[]>([
			// 非枢纽改动文件：1 个聚焦直接单测 + 1 个通过中间 helper 的聚焦传递单测 + 也间接流入 api-contract
			[
				"src/feature/initiative-store.ts",
				["test/feature/initiative-store.test.ts", "src/feature/initiative-service.ts"],
			],
			["src/feature/initiative-service.ts", ["test/feature/initiative-service.test.ts", "src/core/api-contract.ts"]],
			// 枢纽契约文件：被 8 个无关测试导入 + 1 个同名/同域测试导入
			[
				"src/core/api-contract.ts",
				[
					"test/core/api-contract-schema.test.ts",
					"test/unrelated/u1.test.ts",
					"test/unrelated/u2.test.ts",
					"test/unrelated/u3.test.ts",
					"test/unrelated/u4.test.ts",
					"test/unrelated/u5.test.ts",
					"test/unrelated/u6.test.ts",
					"test/unrelated/u7.test.ts",
					"test/unrelated/u8.test.ts",
				],
			],
		]);

		// 未超预算：走 native vitest related，不截断
		const underBudget = selectBudgetedPrecommitSafeTestFiles({
			rootRelatedInputFiles: ["src/feature/initiative-store.ts"],
			explicitPrecommitTestFiles: [],
			highBlastRadiusMatches: [],
			reverseDependenciesByTarget: reverseGraph,
			maxSelectedFiles: 20,
		});
		expect(underBudget.mode).toBe("related");
		expect(underBudget.truncatedOverflowFiles).toEqual([]);
		expect(underBudget.totalAffectedCount).toBe(11);

		// 设为 0 关闭上限：直接退回 related
		const uncapped = selectBudgetedPrecommitSafeTestFiles({
			rootRelatedInputFiles: ["src/feature/initiative-store.ts", "src/core/api-contract.ts"],
			explicitPrecommitTestFiles: [],
			highBlastRadiusMatches: ["src/core/api-contract.ts"],
			reverseDependenciesByTarget: reverseGraph,
			maxSelectedFiles: 0,
		});
		expect(uncapped.mode).toBe("related");
		expect(uncapped.truncatedOverflowFiles).toEqual([]);

		// 超预算（上限 4）：必须包含直接改动测试、两个聚焦非枢纽测试、以及同域 api-contract 单测，其余无关测试进溢出
		const budgeted = selectBudgetedPrecommitSafeTestFiles({
			rootRelatedInputFiles: [
				"src/feature/initiative-store.ts",
				"src/core/api-contract.ts",
				"test/feature/direct-new.test.ts",
			],
			explicitPrecommitTestFiles: [],
			highBlastRadiusMatches: ["src/core/api-contract.ts"],
			reverseDependenciesByTarget: reverseGraph,
			maxSelectedFiles: 4,
		});
		expect(budgeted.mode).toBe("budgeted-explicit");
		expect(budgeted.selectedFiles).toEqual([
			"test/feature/direct-new.test.ts",
			"test/feature/initiative-store.test.ts",
			"test/feature/initiative-service.test.ts",
			"test/core/api-contract-schema.test.ts",
		]);
		expect(budgeted.truncatedOverflowFiles).toHaveLength(8);
		expect(budgeted.selectedFiles.length + budgeted.truncatedOverflowFiles.length).toBe(budgeted.totalAffectedCount);

		// 直接改动测试本身多于 maxSelectedFiles 时，Priority 0 永不截断
		const priorityZeroOverflow = selectBudgetedPrecommitSafeTestFiles({
			rootRelatedInputFiles: [
				"src/core/api-contract.ts",
				"test/feature/a.test.ts",
				"test/feature/b.test.ts",
				"test/feature/c.test.ts",
			],
			explicitPrecommitTestFiles: ["test/feature/d.test.ts"],
			highBlastRadiusMatches: ["src/core/api-contract.ts"],
			reverseDependenciesByTarget: reverseGraph,
			maxSelectedFiles: 2,
		});
		expect(priorityZeroOverflow.mode).toBe("budgeted-explicit");
		expect(priorityZeroOverflow.selectedFiles).toEqual([
			"test/feature/a.test.ts",
			"test/feature/b.test.ts",
			"test/feature/c.test.ts",
			"test/feature/d.test.ts",
		]);
		expect(priorityZeroOverflow.truncatedOverflowFiles).toHaveLength(9);
	});

	it("collectRuntimeLocalImportSpecifiers 过滤 import/export type 并保留运行时导入与 vi.mock", () => {
		const specifiers = collectRuntimeLocalImportSpecifiers(
			"test/sample.test.ts",
			`
			import type { Foo } from "./type-only-default";
			import { type A, type B } from "./type-only-named";
			export type { C } from "./export-type-only";
			export { type D } from "./export-type-named";
			import "./side-effect-only";
			import { type E, realValue } from "./mixed-runtime";
			export { realExport } from "./export-runtime";
			const lazy = () => import("./dynamic-import");
			const cjs = require("./cjs-require");
			vi.mock("./mocked-module");
			vi.doMock("./do-mocked-module");
			`,
		);
		expect(specifiers).not.toContain("./type-only-default");
		expect(specifiers).not.toContain("./type-only-named");
		expect(specifiers).not.toContain("./export-type-only");
		expect(specifiers).not.toContain("./export-type-named");
		expect(specifiers).toEqual(
			expect.arrayContaining([
				"./side-effect-only",
				"./mixed-runtime",
				"./export-runtime",
				"./dynamic-import",
				"./cjs-require",
				"./mocked-module",
				"./do-mocked-module",
			]),
		);
	});

	it("已删除测试不吞噬预算、未改动高扇出枢纽阻断 Priority 1 穿透、全局 setupFiles 仅直接改动触发全量展开且非法负策略回退默认值", () => {
		const reverseGraph = new Map<string, string[]>([
			// src/feature/a.ts 有 2 个直接导入者（< maxSelectedFiles=3），会进入 Priority 1 BFS；
			// 其中未改动高扇出枢纽 src/core/mid-contract.ts 也只有 2 个直接导入者（< 3），不会触发数量阈值，
			// 只有 highBlastRadiusPathGlobs 屏障才能阻止它把高亲和度/字母序靠前的 a-hub-* 塞进 Priority 1。
			["src/feature/a.ts", ["src/core/mid-contract.ts", "src/feature/b.ts"]],
			["src/feature/b.ts", ["test/other/z-focus.test.ts"]],
			["src/core/mid-contract.ts", ["test/feature/a-hub-1.test.ts", "src/core/hub-downstream.ts"]],
			[
				"src/core/hub-downstream.ts",
				["test/feature/a-hub-2.test.ts", "test/feature/a-hub-3.test.ts", "test/feature/a-hub-4.test.ts"],
			],
			// setupFiles 依赖 src/diagnostics/helper.ts；仅修改 helper.ts 时不应误触发全局 setup 展开
			[
				"src/diagnostics/helper.ts",
				["test/vitest-setup-diagnostic-event-journal-isolation.ts", "test/other/z-focus.test.ts"],
			],
		]);
		const liveTests = new Set([
			"test/other/z-focus.test.ts",
			"test/feature/a-hub-1.test.ts",
			"test/feature/a-hub-2.test.ts",
			"test/feature/a-hub-3.test.ts",
			"test/feature/a-hub-4.test.ts",
		]);

		// 1. 已删除测试（不在 liveTests）不占 Priority 0 预算；未改动高扇出枢纽 src/core/mid-contract.ts 仅靠 glob 屏障在 Priority 1 被阻断，
		// 因此 hop=2 的聚焦测试 test/other/z-focus.test.ts 排在首位，而移除该 glob 后 a-hub-1 会凭借更高域名亲和度抢占首位。
		const planWithDeletedAndUnchangedHub = selectBudgetedPrecommitSafeTestFiles({
			rootRelatedInputFiles: ["src/feature/a.ts", "test/legacy/deleted-1.test.ts", "test/legacy/deleted-2.test.ts"],
			explicitPrecommitTestFiles: [],
			highBlastRadiusMatches: [],
			highBlastRadiusPathGlobs: ["src/core/*-contract.ts"],
			reverseDependenciesByTarget: reverseGraph,
			existingPrecommitTestFiles: liveTests,
			maxSelectedFiles: 3,
		});
		const planWithoutGlobBarrier = selectBudgetedPrecommitSafeTestFiles({
			rootRelatedInputFiles: ["src/feature/a.ts", "test/legacy/deleted-1.test.ts", "test/legacy/deleted-2.test.ts"],
			explicitPrecommitTestFiles: [],
			highBlastRadiusMatches: [],
			highBlastRadiusPathGlobs: [],
			reverseDependenciesByTarget: reverseGraph,
			existingPrecommitTestFiles: liveTests,
			maxSelectedFiles: 3,
		});
		expect(planWithDeletedAndUnchangedHub.mode).toBe("budgeted-explicit");
		expect(planWithDeletedAndUnchangedHub.totalAffectedCount).toBe(5);
		expect(planWithDeletedAndUnchangedHub.selectedFiles).toHaveLength(3);
		expect(planWithDeletedAndUnchangedHub.selectedFiles[0]).toBe("test/other/z-focus.test.ts");
		expect(planWithDeletedAndUnchangedHub.selectedFiles).not.toContain("test/legacy/deleted-1.test.ts");
		expect(planWithoutGlobBarrier.selectedFiles[0]).toBe("test/feature/a-hub-1.test.ts");

		// 1b. contractFastGatePathGlobs 同样为直接导入数 < 预算的 src/core/*-contract.ts 恢复 Priority 1 BFS 枢纽屏障，
		// 且不污染强制全量的 highBlastRadiusMatches。
		const planWithContractFastGateBarrier = selectBudgetedPrecommitSafeTestFiles({
			rootRelatedInputFiles: ["src/feature/a.ts"],
			explicitPrecommitTestFiles: [],
			highBlastRadiusMatches: [],
			highBlastRadiusPathGlobs: [],
			contractFastGatePathGlobs: ["src/core/*-contract.ts"],
			reverseDependenciesByTarget: reverseGraph,
			existingPrecommitTestFiles: liveTests,
			maxSelectedFiles: 3,
		});
		expect(planWithContractFastGateBarrier.mode).toBe("budgeted-explicit");
		expect(planWithContractFastGateBarrier.selectedFiles[0]).toBe("test/other/z-focus.test.ts");

		const analyzedContractHubPlan = analyzeAffectedChecksPlan({
			changedFiles: ["src/feature/a.ts", "src/core/mid-contract.ts"],
			rootReverseDependenciesByTarget: reverseGraph,
			existingPrecommitTestFiles: liveTests,
			policy: {
				schemaVersion: 1,
				enabled: true,
				tier1MaxAffectedPrecommitFiles: 3,
				highBlastRadiusPathGlobs: [],
				contractFastGatePathGlobs: ["src/core/*-contract.ts"],
			},
			allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
		});
		expect(analyzedContractHubPlan.highBlastRadiusMatches).toEqual([]);
		expect(analyzedContractHubPlan.precommitTestMode).toBe("budgeted-explicit");
		expect(analyzedContractHubPlan.selectedPrecommitTestFiles[0]).toBe("test/other/z-focus.test.ts");

		// 2. 直接改动全局 setupFiles（即使静态反向导入为 0）展开全部实存单测并按预算截断；
		// 仅改动被 setupFiles 导入的普通依赖文件时，不触发全局展开（与 Vitest forceRerunTriggers 语义一致）。
		const setupTriggerPlan = selectBudgetedPrecommitSafeTestFiles({
			rootRelatedInputFiles: ["test/vitest-setup-diagnostic-event-journal-isolation.ts"],
			explicitPrecommitTestFiles: [],
			highBlastRadiusMatches: ["test/vitest-setup-diagnostic-event-journal-isolation.ts"],
			reverseDependenciesByTarget: new Map(),
			existingPrecommitTestFiles: liveTests,
			maxSelectedFiles: 3,
		});
		expect(setupTriggerPlan.mode).toBe("budgeted-explicit");
		expect(setupTriggerPlan.totalAffectedCount).toBe(5);
		expect(setupTriggerPlan.selectedFiles).toHaveLength(3);
		expect(setupTriggerPlan.truncatedOverflowFiles).toHaveLength(2);

		const setupDependencyPlan = selectBudgetedPrecommitSafeTestFiles({
			rootRelatedInputFiles: ["src/diagnostics/helper.ts"],
			explicitPrecommitTestFiles: [],
			highBlastRadiusMatches: [],
			reverseDependenciesByTarget: reverseGraph,
			existingPrecommitTestFiles: liveTests,
			maxSelectedFiles: 3,
		});
		expect(setupDependencyPlan.mode).toBe("related");
		expect(setupDependencyPlan.totalAffectedCount).toBe(1);
		expect(setupDependencyPlan.selectedFiles).toEqual(["test/other/z-focus.test.ts"]);

		// 3. 策略里非法负值回退默认上限 60，不误关闭上限
		const negativePolicyPlan = analyzeAffectedChecksPlan({
			changedFiles: ["src/feature/a.ts"],
			rootReverseDependenciesByTarget: reverseGraph,
			existingPrecommitTestFiles: liveTests,
			policy: { ...SAMPLE_POLICY, tier1MaxAffectedPrecommitFiles: -1 },
			allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
		});
		expect(negativePolicyPlan.maxPrecommitFiles).toBe(DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES);
	});

	it(
		"真实仓库运行时依赖图不过度扇出 app-router/孤立服务，且对中心契约与全局 setup 正确按 60 文件收敛",
		{ timeout: 100_000 },
		async (context) => {
			const started = performance.now();
			const repoRoot = process.cwd();
			const reverseIndex = buildRootReverseImportIndex(repoRoot);

			// 1. 只改 app-router.ts：排除 import type 后仅命中极少运行时单测，直接走 related 完整覆盖（不漏测）
			const routerPlan = analyzeAffectedChecksPlan({
				changedFiles: ["src/trpc/app-router.ts"],
				rootReverseDependenciesByTarget: reverseIndex.reverseDependenciesByTarget,
				existingPrecommitTestFiles: reverseIndex.existingPrecommitTestFiles,
				policy: SAMPLE_POLICY,
				allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
			});
			expect(routerPlan.precommitTestMode).toBe("related");
			expect(routerPlan.totalAffectedPrecommitCount).toBeLessThanOrEqual(DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES);
			expect(routerPlan.selectedPrecommitTestFiles).toContain(
				"test/runtime/peer-kanban-instance-access/peer-kanban-instance-ingress-server-lifecycle.test.ts",
			);

			// 2. 只改中心契约：运行时扇出仍超 60，正确收敛至 60 并优先保留直接域单测
			const contractPlan = analyzeAffectedChecksPlan({
				changedFiles: ["src/core/peer-kanban-instance-access-contract.ts"],
				rootReverseDependenciesByTarget: reverseIndex.reverseDependenciesByTarget,
				existingPrecommitTestFiles: reverseIndex.existingPrecommitTestFiles,
				policy: SAMPLE_POLICY,
				allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
			});
			expect(contractPlan.totalAffectedPrecommitCount).toBeGreaterThan(DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES);
			expect(contractPlan.precommitTestMode).toBe("budgeted-explicit");
			expect(contractPlan.selectedPrecommitTestFiles).toHaveLength(DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES);
			expect(contractPlan.truncatedPrecommitOverflowFiles.length).toBe(
				contractPlan.totalAffectedPrecommitCount - DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES,
			);
			expect(contractPlan.selectedPrecommitTestFiles.some((file) => file.includes("peer-kanban-instance"))).toBe(
				true,
			);

			// 3. 直接改全局 setupFiles：展开全部实存单测并按 60 文件上限截断；
			// 仅改 setupFiles 导入的依赖 src/diagnostics/runtime-process-stderr-mirror.ts：与 Vitest 一致，不误触发全局展开。
			const setupPlan = analyzeAffectedChecksPlan({
				changedFiles: ["test/vitest-setup-diagnostic-event-journal-isolation.ts"],
				rootReverseDependenciesByTarget: reverseIndex.reverseDependenciesByTarget,
				existingPrecommitTestFiles: reverseIndex.existingPrecommitTestFiles,
				policy: SAMPLE_POLICY,
				allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
			});
			expect(setupPlan.precommitTestMode).toBe("budgeted-explicit");
			expect(setupPlan.selectedPrecommitTestFiles).toHaveLength(DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES);
			expect(setupPlan.totalAffectedPrecommitCount).toBe(reverseIndex.existingPrecommitTestFiles.size);

			const setupDepPlan = analyzeAffectedChecksPlan({
				changedFiles: ["src/diagnostics/runtime-process-stderr-mirror.ts"],
				rootReverseDependenciesByTarget: reverseIndex.reverseDependenciesByTarget,
				existingPrecommitTestFiles: reverseIndex.existingPrecommitTestFiles,
				policy: SAMPLE_POLICY,
				allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
			});
			expect(setupDepPlan.precommitTestMode).toBe("related");
			expect(setupDepPlan.totalAffectedPrecommitCount).toBeLessThan(DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES);
			expect(setupDepPlan.selectedPrecommitTestFiles).toContain(
				"test/runtime/diagnostics/runtime-process-stderr-mirror.test.ts",
			);
			await judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline(
				context,
				{
					waitedForDescription: "扫描真实仓库并校验受影响测试的收敛范围",
					softDeadlineMsExpectedOnUncontendedHost: 15_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 90_000,
					strictAtSoftDeadlineWhenRunningInContinuousIntegration: true,
				},
				performance.now() - started,
			);
		},
	);

	it("Web 双图分离：纯后端类型传递依赖仅触发 web:typecheck 而跳过 web:test，真实值依赖仍触发 related", () => {
		const repoRoot = process.cwd();
		const tsconfigText = readFileSync(resolve(repoRoot, "web-ui", "tsconfig.json"), "utf8");
		const vitestConfigText = readFileSync(resolve(repoRoot, "web-ui", "vitest.config.ts"), "utf8");
		const aliases = extractWebUiRuntimeAliasPathsFromVitestConfig(vitestConfigText);
		expect(aliases).toContain("src/core/api-contract.ts");
		expect(aliases).toContain("src/core/peer-kanban-instance-terminal-websocket-close-codes.ts");
		expect(aliases).not.toContain("src/trpc/app-router.ts");

		const typecheckGraph = resolveWebUiSharedRuntimeDependencyGraph(tsconfigText, repoRoot);
		const runtimeGraph = resolveWebUiRuntimeOnlyDependencyGraph(vitestConfigText, repoRoot);
		expect(Object.keys(runtimeGraph.dependencyToDirectEntries).length).toBeLessThan(
			Object.keys(typecheckGraph.dependencyToDirectEntries).length,
		);

		// 真反例：经 app-router 类型传递进入 tsconfig 图，但 web-ui 运行时不加载
		for (const backendTypeOnlyFile of [
			"src/terminal/command-discovery.ts",
			"src/server/conditional-workspace-changes.ts",
		]) {
			const plan = analyzeAffectedChecksPlan({
				changedFiles: [backendTypeOnlyFile],
				webUiSharedRuntimeDependencyGraph: typecheckGraph,
				webUiRuntimeDependencyGraph: runtimeGraph,
				policy: SAMPLE_POLICY,
				allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
			});
			expect(plan.runWebTypecheck).toBe(true);
			expect(plan.webTestMode).toBe("skip");
		}

		// 正例：真实值引用共享契约仍必须触发 related
		const sharedValuePlan = analyzeAffectedChecksPlan({
			changedFiles: ["src/core/api-contract.ts"],
			webUiSharedRuntimeDependencyGraph: typecheckGraph,
			webUiRuntimeDependencyGraph: runtimeGraph,
			policy: SAMPLE_POLICY,
			allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
		});
		expect(sharedValuePlan.runWebTypecheck).toBe(true);
		expect(sharedValuePlan.webTestMode).toBe("related");
		expect(sharedValuePlan.webRelatedInputFiles).toContain("../src/core/api-contract.ts");
	});

	it("analyzeAlwaysSkippedTestFile 严格 fail-closed 识别 env-gated/异平台串行测试并在计划阶段分流", () => {
		const repoRoot = process.cwd();
		const realFilesToExpectSkipped = [
			"test/runtime/terminal/codex-native-working-directory-resume.integration.test.ts",
			"test/integration/codex-native-control-host-packaged-runtime-adoption.integration.test.ts",
			"test/integration/task-main-session-handover-real-browser.integration.test.ts",
		];
		for (const relPath of realFilesToExpectSkipped) {
			const analysis = analyzeAlwaysSkippedTestFile(relPath, readFileSync(resolve(repoRoot, relPath), "utf8"), {
				env: {},
				platform: "darwin",
			});
			expect(analysis.alwaysSkipped, relPath).toBe(true);
			expect(analysis.reasons.length).toBeGreaterThan(0);
		}

		const linuxContainment =
			"test/runtime/deployment/verification-execution-linux-kernel-containment.integration.test.ts";
		const linuxSource = readFileSync(resolve(repoRoot, linuxContainment), "utf8");
		expect(
			analyzeAlwaysSkippedTestFile(linuxContainment, linuxSource, { env: {}, platform: "darwin" }).alwaysSkipped,
		).toBe(true);
		expect(
			analyzeAlwaysSkippedTestFile(linuxContainment, linuxSource, { env: {}, platform: "linux" }).alwaysSkipped,
		).toBe(false);

		// fail-closed：含未门控用例或未知动态 helper 调用时绝不误判跳过
		const mixedSource = `
			import { it } from "vitest";
			it.skipIf(!process.env.KANBAN_FOO)("gated", () => {});
			it("always runs", () => {});
		`;
		expect(
			analyzeAlwaysSkippedTestFile("mixed.test.ts", mixedSource, { env: {}, platform: "darwin" }).alwaysSkipped,
		).toBe(false);
		const dynamicHelperSource = `
			import { it } from "vitest";
			registerExtraTests();
			it.skipIf(!process.env.KANBAN_FOO)("gated", () => {});
		`;
		expect(
			analyzeAlwaysSkippedTestFile("dynamic.test.ts", dynamicHelperSource, { env: {}, platform: "darwin" })
				.alwaysSkipped,
		).toBe(false);

		// 计划阶段分流：env-gated 串行文件不挤占可执行文件预算，且清晰输出到 skippedEnvGatedSerialIntegrationTestFiles
		const serialSkipped = "test/runtime/terminal/codex-native-working-directory-resume.integration.test.ts";
		const parallelRunnable =
			"test/integration/terminal-session-start-state-websocket-propagation.integration.test.ts";
		const plan = analyzeAffectedChecksPlan({
			changedFiles: ["src/terminal/agent-session-adapters.ts"],
			policy: SAMPLE_POLICY,
			allIntegrationTestFiles: [serialSkipped, parallelRunnable],
			alwaysSkippedIntegrationFiles: new Map([[serialSkipped, ["KANBAN_CODEX_NATIVE_DIRECTORY_SMOKE_BINARY"]]]),
		});
		expect(plan.selectedParallelIntegrationTestFiles).toEqual([parallelRunnable]);
		expect(plan.selectedRunnableSerialIntegrationTestFiles).toEqual([]);
		expect(plan.skippedEnvGatedSerialIntegrationTestFiles).toEqual([
			{ file: serialSkipped, reasons: ["KANBAN_CODEX_NATIVE_DIRECTORY_SMOKE_BINARY"] },
		]);

		// RVF 回归：describe.each 参数遮蔽、变量初始化器调用未知 helper、vi.hoisted 与解构遮蔽均严格 fail-closed
		const shadowedDescribeEachSource = `
			import { describe, it } from "vitest";
			const enabled = false;
			describe.each([true])("case %s", (enabled) => {
				it.runIf(enabled)("runs", () => {});
			});
		`;
		expect(
			analyzeAlwaysSkippedTestFile("shadowed-each.test.ts", shadowedDescribeEachSource, {
				env: {},
				platform: "darwin",
			}).alwaysSkipped,
		).toBe(false);

		const helperInInitializerSource = `
			import { it } from "vitest";
			const registered = registerHiddenTests();
			it.skipIf(!process.env.KANBAN_FOO)("gated", () => { void registered; });
		`;
		expect(
			analyzeAlwaysSkippedTestFile("helper-init.test.ts", helperInInitializerSource, {
				env: {},
				platform: "darwin",
			}).alwaysSkipped,
		).toBe(false);

		const hoistedEnvSource = `
			import { it, vi } from "vitest";
			vi.hoisted(() => { process.env.KANBAN_FOO = "1"; });
			it.skipIf(!process.env.KANBAN_FOO)("gated", () => {});
		`;
		expect(
			analyzeAlwaysSkippedTestFile("hoisted.test.ts", hoistedEnvSource, { env: {}, platform: "darwin" })
				.alwaysSkipped,
		).toBe(false);

		const destructuredShadowSource = `
			import { describe, it } from "vitest";
			const flag = false;
			describe("outer", () => {
				const { flag } = { flag: true };
				it.runIf(flag)("runs", () => {});
			});
		`;
		expect(
			analyzeAlwaysSkippedTestFile("destructured.test.ts", destructuredShadowSource, {
				env: {},
				platform: "darwin",
			}).alwaysSkipped,
		).toBe(false);

		// Astra 6.3 回归：worker 注入环境变量（如 VITEST）按 unknown 处理；注册参数里的立即调用（如 register()）按 fail-closed 保留
		const vitestEnvSource = `
			import { it } from "vitest";
			it.runIf(process.env.VITEST === "true")("runs in vitest", () => {});
		`;
		expect(
			analyzeAlwaysSkippedTestFile("vitest-env.test.ts", vitestEnvSource, { env: {}, platform: "darwin" })
				.alwaysSkipped,
		).toBe(false);

		const eagerArgCallSource = `
			import { it } from "vitest";
			function register() { it("eager", () => {}); return "title"; }
			it.skipIf(!process.env.KANBAN_OPT_IN)(register(), () => {});
		`;
		expect(
			analyzeAlwaysSkippedTestFile("eager-arg.test.ts", eagerArgCallSource, { env: {}, platform: "darwin" })
				.alwaysSkipped,
		).toBe(false);

		// RVF 回归：直接改动的 20 个必跳串行文件不挤占可执行领域映射集成测试的名额
		const twentyDirectSkipped = RUNTIME_INTEGRATION_SERIAL_FILES.slice(0, 20);
		const handoverRunnable =
			"test/integration/task-main-session-handover-coordinator-readiness-and-interrupt.integration.test.ts";
		const directSkippedPlan = analyzeAffectedChecksPlan({
			changedFiles: [...twentyDirectSkipped, "src/server/task-main-session-handover-coordinator.ts"],
			policy: SAMPLE_POLICY,
			allIntegrationTestFiles: [...twentyDirectSkipped, handoverRunnable],
			alwaysSkippedIntegrationFiles: new Map(twentyDirectSkipped.map((f) => [f, ["KANBAN_FAKE_OPT_IN"]])),
		});
		expect(directSkippedPlan.selectedParallelIntegrationTestFiles).toEqual([handoverRunnable]);
		expect(directSkippedPlan.selectedRunnableSerialIntegrationTestFiles).toEqual([]);
		expect(directSkippedPlan.skippedEnvGatedSerialIntegrationTestFiles).toHaveLength(20);
		expect(directSkippedPlan.truncatedIntegrationOverflowFiles).not.toContain(handoverRunnable);

		// RVF 回归：多段 resolve(__dirname, "..", "src/...") 别名可正常解析
		const multiSegAliases = extractWebUiRuntimeAliasPathsFromVitestConfig(`
			import { resolve } from "node:path";
			export default {
				resolve: {
					alias: {
						"@multi": resolve(__dirname, "..", "src/core/api-contract.ts"),
					},
				},
			};
		`);
		expect(multiSegAliases).toEqual(["src/core/api-contract.ts"]);
	});

	it("resolveBiomeCheckPlan 安全处理 Git 探测降级、全局配置触发、空目标跳过、定向目标与 POSIX 字面反斜杠", () => {
		const repoRoot = process.cwd();
		expect(
			resolveBiomeCheckPlan({
				changedFiles: ["src/core/api-contract.ts"],
				changedFilesDetectionDegraded: true,
				repositoryRootPath: repoRoot,
			}).mode,
		).toBe("full");

		expect(
			resolveBiomeCheckPlan({
				changedFiles: ["biome.json", "src/core/api-contract.ts"],
				changedFilesDetectionDegraded: false,
				repositoryRootPath: repoRoot,
			}).mode,
		).toBe("full");

		expect(
			resolveBiomeCheckPlan({
				changedFiles: ["docs/architecture.md"],
				changedFilesDetectionDegraded: false,
				repositoryRootPath: repoRoot,
			}).mode,
		).toBe("skip");

		const scoped = resolveBiomeCheckPlan({
			changedFiles: ["scripts/run-affected-checks.ts", "docs/architecture.md", "non-existent-deleted.ts"],
			changedFilesDetectionDegraded: false,
			repositoryRootPath: repoRoot,
		});
		expect(scoped.mode).toBe("scoped");
		expect(scoped.targets).toEqual(["scripts/run-affected-checks.ts"]);

		if (process.platform !== "win32") {
			const tempDir = mkdtempSync(join(tmpdir(), "biome-backslash-test-"));
			try {
				const literalBackslashFile = "weird\\name.ts";
				writeFileSync(join(tempDir, literalBackslashFile), "export const ok = 1;\n");
				const backslashPlan = resolveBiomeCheckPlan({
					changedFiles: [literalBackslashFile],
					changedFilesDetectionDegraded: false,
					repositoryRootPath: tempDir,
				});
				expect(backslashPlan.mode).toBe("scoped");
				expect(backslashPlan.targets).toEqual([literalBackslashFile]);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});
});
