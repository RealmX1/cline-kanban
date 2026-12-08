import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
	analyzeAffectedChecksPlan,
	extractWebUiSharedRuntimeSourcePaths,
	type MainlineTestTrainPolicy,
	resolveChangedFilesInWorktree,
	resolveWebUiSharedRuntimeDependencyGraph,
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
});
