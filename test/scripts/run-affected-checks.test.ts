import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
	analyzeAffectedChecksPlan,
	buildRootReverseImportIndex,
	CHECK_TASK_MAX_PRECOMMIT_FILES_ENV_VAR,
	collectRuntimeLocalImportSpecifiers,
	DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES,
	extractWebUiSharedRuntimeSourcePaths,
	type MainlineTestTrainPolicy,
	resolveChangedFilesInWorktree,
	resolveMaxAffectedPrecommitFiles,
	resolveWebUiSharedRuntimeDependencyGraph,
	selectBudgetedPrecommitSafeTestFiles,
} from "../../scripts/run-affected-checks";
import { isIncrementalTscDisabled } from "../../scripts/run-resource-gated-command";
import { globMatchesRelativePath, selectAffectedIntegrationTests } from "../affected-integration-test-mapping";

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

	it("改动 .codex/skills RVF 启动器时命中对应显式单测，且显式非法 --base 立即报错", () => {
		const plan = analyzeAffectedChecksPlan({
			changedFiles: [
				".codex/skills/cline-kanban-simplified-review-and-validated-fix/scripts/launch-rvf-reviewer.mjs",
			],
			webUiSharedRuntimePaths: [],
			policy: SAMPLE_POLICY,
			allIntegrationTestFiles: SAMPLE_INTEGRATION_FILES,
		});
		expect(plan.explicitPrecommitTestFiles).toContain("test/agent-skills/simplified-rvf-reviewer-launcher.test.ts");
		expect(plan.explicitPrecommitTestFiles).toContain("test/scripts/launch-rvf-reviewer-availability-cache.test.ts");

		expect(() => resolveChangedFilesInWorktree(process.cwd(), "refs/heads/non-existent-base-ref-6c6b5")).toThrow(
			/Git 变更探测命令失败/u,
		);
	});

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

	it("真实仓库运行时依赖图不过度扇出 app-router/孤立服务，且对中心契约与全局 setup 正确按 60 文件收敛", () => {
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
		expect(contractPlan.selectedPrecommitTestFiles.some((file) => file.includes("peer-kanban-instance"))).toBe(true);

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
	});
});
