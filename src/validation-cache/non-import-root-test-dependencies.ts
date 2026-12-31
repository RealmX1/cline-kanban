import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { globMatchesRelativePath } from "../../test/affected-integration-test-mapping";

export interface ExplicitNonImportRootTestRule {
	readonly id: string;
	readonly pathGlobs: readonly string[];
	readonly testFiles: readonly string[];
	/**
	 * 只是附带要跑的检查，不代表改动文件已被完整覆盖：改动在依赖图里找不到消费者时，
	 * 增量账本仍按未知影响保守重跑全部，不因命中本规则而放宽。
	 */
	readonly supplementary?: boolean;
}

/**
 * 单一显式非导入依赖映射表（scripts/run-affected-checks.ts 与 incremental-full-suite-ledger.ts 共用）：
 * 仅登记确实通过文件系统直接读取这些非 TS 资产的根仓测试，避免粗粒度目录白名单放穿真实测试消费者。
 */
export const EXPLICIT_NON_IMPORT_ROOT_TEST_RULES: readonly ExplicitNonImportRootTestRule[] = [
	{
		id: "agents-doc-budget",
		pathGlobs: ["AGENTS.md", "CLAUDE.md"],
		testFiles: ["test/runtime/agents-doc-size-budget.test.ts"],
	},
	{
		id: "agent-guidance-docs",
		pathGlobs: ["docs/agent-guidance/**"],
		testFiles: ["test/runtime/append-system-prompt.test.ts"],
	},
	{
		id: "biome-and-grit-security-rules",
		pathGlobs: ["biome.json", "grit/**"],
		testFiles: [
			"test/runtime/subscription-quota/quota-blind-firewall-security.test.ts",
			"test/output-mode/run-check-biome.test.ts",
		],
	},
	{
		id: "worktree-write-paths",
		pathGlobs: [
			"package.json",
			"scripts/dependency-gate.mjs",
			"scripts/use-dependencies.mjs",
			"scripts/worktree-write-paths.mjs",
			"scripts/check-worktree-write-paths.mjs",
			"scripts/prepare-husky.mjs",
			"scripts/build.mjs",
			"scripts/dev-full.mjs",
			"packages/desktop/scripts/stage-cli.mjs",
		],
		testFiles: ["test/runtime/build/worktree-write-paths.test.ts"],
		supplementary: true,
	},
	{
		id: "runtime-cli-bundle",
		pathGlobs: ["src/cli.ts", "scripts/build.mjs"],
		testFiles: [
			"test/runtime/cli-entrypoint-static-import-closure-excludes-lazily-loaded-runtime-server-stack.test.ts",
			"test/runtime/build/promote-staged-kanban-build-output-into-distribution-directory.test.ts",
			"test/runtime/mainline-test-train/mainline-test-train-runner.test.ts",
		],
	},
	{
		id: "agent-hook-bundle",
		// 处理器的依赖由测试直接导入。入口、构建参数和高扇出契约另列，避免受影响预算截断。
		pathGlobs: [
			"scripts/build.mjs",
			"src/kanban-agent-hook-cli.ts",
			"src/core/task-long-running-progress-contract.ts",
		],
		testFiles: ["test/runtime/kanban-agent-hook-command-entrypoint.test.ts"],
		supplementary: true,
	},
	{
		id: "model-host-worker-fixture",
		pathGlobs: ["test/runtime/chief-of-staff/model-worker.fixture.ts"],
		testFiles: ["test/runtime/chief-of-staff/host.test.ts"],
	},
	{
		id: "train-controller-entry",
		pathGlobs: ["scripts/launch-mainline-test-train.mjs", "scripts/train-controller.mjs"],
		testFiles: ["test/runtime/mainline-test-train/train-controller.test.ts"],
	},
	{
		id: "train-performance-reporting",
		pathGlobs: ["scripts/train-profile.ts", "scripts/train-vitest-reporter.ts"],
		testFiles: ["test/runtime/mainline-test-train/stage-performance.test.ts"],
	},
	{
		id: "agent-skill-symlinks",
		pathGlobs: [".agents/**", ".claude/**"],
		testFiles: ["test/agent-skills/antigravity-skill-discovery-and-installer.test.ts"],
	},
	{
		id: "codex-skill-rvf",
		pathGlobs: [
			".codex/skills/cline-kanban-simplified-review-and-validated-fix/SKILL.md",
			".codex/skills/cline-kanban-simplified-review-and-validated-fix/references/**",
			".codex/skills/cline-kanban-simplified-review-and-validated-fix/scripts/launch-rvf-reviewer.mjs",
			".codex/skills/cline-kanban-simplified-review-and-validated-fix/scripts/review-supplement.mjs",
		],
		testFiles: [
			"test/agent-skills/simplified-rvf-reviewer-launcher.test.ts",
			"test/scripts/launch-rvf-reviewer-availability-cache.test.ts",
			"test/agent-skills/antigravity-skill-discovery-and-installer.test.ts",
		],
	},
	{
		id: "codex-skill-local-deploy",
		pathGlobs: [
			".codex/skills/cline-kanban-local-deploy/SKILL.md",
			".codex/skills/cline-kanban-local-deploy/agents/**",
			".codex/skills/cline-kanban-local-deploy/references/**",
			".codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs",
		],
		testFiles: [
			"test/runtime/deployment/local-redeployment-preparation.test.ts",
			"test/runtime/deployment/local-redeployment-repair-continuation.test.ts",
			"test/runtime/deployment/local-deployment-source-validation-evidence-reuse.test.ts",
			"test/runtime/mainline-test-train/mainline-test-train-runner.test.ts",
			"test/integration/standard-local-redeployment-packaged-flow.integration.test.ts",
			"test/agent-skills/antigravity-skill-discovery-and-installer.test.ts",
		],
	},
	{
		id: "codex-skill-metadata-docs",
		pathGlobs: [".codex/skills/*/SKILL.md", ".codex/skills/*/agents/**", ".codex/skills/*/references/**"],
		testFiles: ["test/agent-skills/antigravity-skill-discovery-and-installer.test.ts"],
	},
	{
		id: "root-vitest-and-train-policy",
		pathGlobs: [
			"vitest.config.ts",
			"test/runtime-integration-serial-files.ts",
			"test/mainline-test-train-policy.json",
		],
		testFiles: [
			"test/utilities/host-test-resource-concurrency-gate.test.ts",
			"test/scripts/run-affected-checks.test.ts",
			"test/runtime/mainline-test-train/base-branch-sync-validation-planner.test.ts",
		],
	},
	{
		id: "web-e2e-scripts-and-playwright",
		pathGlobs: ["web-ui/scripts/**", "web-ui/playwright.config.ts"],
		testFiles: ["test/scripts/web-e2e-sandbox-guard.test.ts"],
	},
	{
		// 版本守卫直接扫描运行时源码：新增的版本常量可能出现在任何文件，契约结构也不经 import 读取。
		id: "versioned-contract-shapes",
		pathGlobs: ["src/**", "packages/**", "test/versioned-contracts/*.json"],
		testFiles: ["test/versioned-contracts/versioned-contract-shapes.test.ts"],
		supplementary: true,
	},
	{
		id: "versioned-contract-snapshot",
		pathGlobs: ["test/versioned-contracts/versioned-contract-shapes.json"],
		testFiles: ["test/versioned-contracts/versioned-contract-shapes.test.ts"],
	},
	{
		id: "web-ui-tsconfig-and-vitest",
		pathGlobs: ["web-ui/tsconfig.json", "web-ui/vitest.config.ts"],
		testFiles: [
			"test/scripts/run-affected-checks.test.ts",
			"test/runtime/mainline-test-train/base-branch-sync-validation-planner.test.ts",
		],
	},
];

const WEB_UI_BROWSER_SUBSET_ONLY_GLOBS: readonly string[] = [
	"web-ui/src/**",
	"web-ui/public/**",
	"web-ui/vite.config.ts",
	"web-ui/index.html",
	"web-ui/components.json",
	"web-ui/postcss.config.*",
	"web-ui/tailwind.config.*",
	"web-ui/vitest.setup.ts",
];

const ROOT_BROWSER_INTEGRATION_PATH_PATTERN =
	/(?:browser|packaged-runtime|packaged-browser).*\.integration\.test\.ts$/iu;
const ROOT_BROWSER_INTEGRATION_CONTENT_PATTERN =
	/\bplaywright\b|real-browser|packaged-browser|packaged-runtime|chromium\.launch/iu;

function normalizeRelPath(rawPath: string): string {
	return rawPath.replaceAll("\\", "/").replace(/^\.\//u, "").trim();
}

/**
 * 判断改动路径是否属于仅影响根仓浏览器/打包集成子集的 Web UI 资产
 * （严格排除 web-ui/package.json 与 web-ui/package-lock.json，它们属于 L1 全局失活范围）。
 */
export function isWebUiBrowserSubsetOnlySeed(repoRelativePath: string): boolean {
	const normalized = normalizeRelPath(repoRelativePath);
	if (!normalized || normalized === "web-ui/package.json" || normalized === "web-ui/package-lock.json") {
		return false;
	}
	return WEB_UI_BROWSER_SUBSET_ONLY_GLOBS.some((glob) => globMatchesRelativePath(glob, normalized));
}

/**
 * 判断 Markdown 文件是否为已确认无根仓测试消费者的纯说明文档：
 * 严格排除 AGENTS.md、CLAUDE.md、docs/agent-guidance/**、.agents/**、.claude/**、.codex/** 与 src/test 下文件。
 */
export function isPureUnconsumedMarkdownDoc(repoRelativePath: string): boolean {
	const normalized = normalizeRelPath(repoRelativePath);
	if (!normalized.endsWith(".md")) return false;
	if (
		normalized === "AGENTS.md" ||
		normalized === "CLAUDE.md" ||
		normalized.startsWith("src/") ||
		normalized.startsWith("test/") ||
		normalized.startsWith("docs/agent-guidance/") ||
		normalized.startsWith(".agents/") ||
		normalized.startsWith(".claude/") ||
		normalized.startsWith(".codex/")
	) {
		return false;
	}
	return (
		normalized.startsWith("docs/") ||
		normalized.startsWith(".plan/") ||
		!normalized.includes("/") ||
		normalized.startsWith("packages/")
	);
}

/**
 * 筛选根仓中实际消费 Web UI / 浏览器 / 打包运行时的集成测试子集（~25 个文件），
 * 使 web-ui/src/** 与 web-ui/vite.config.ts 漂移时只精确失活浏览器集成子集，完整保留 ~800+ 纯后端根测试结转。
 */
export function selectRootBrowserIntegrationTestFiles(
	allLiveTestFiles: readonly string[],
	repositoryRootPath?: string,
): string[] {
	const matched = new Set<string>();
	for (const rawFile of allLiveTestFiles) {
		const file = normalizeRelPath(rawFile);
		if (!file.endsWith(".integration.test.ts")) continue;
		if (ROOT_BROWSER_INTEGRATION_PATH_PATTERN.test(file)) {
			matched.add(file);
			continue;
		}
		if (repositoryRootPath) {
			const absPath = join(repositoryRootPath, file);
			if (existsSync(absPath)) {
				try {
					const text = readFileSync(absPath, "utf8");
					if (ROOT_BROWSER_INTEGRATION_CONTENT_PATTERN.test(text)) {
						matched.add(file);
					}
				} catch {
					// 不可读时按保守纳入浏览器集成集合
					matched.add(file);
				}
			}
		}
	}
	return [...matched].sort();
}

export interface ExplicitNonImportDependencyMatch {
	/** 不含 supplementary 规则。 */
	matchedRuleIds: string[];
	matchedTestFiles: string[];
	/** 命中的规则里，能说明改动文件消费者的那部分测试（不含 supplementary 规则）。 */
	coveringTestFiles: string[];
	matchedWebUiBrowserSubset: boolean;
}

export function resolveExplicitNonImportRootTestConsumers(options: {
	changedFile: string;
	allLiveTestFiles?: readonly string[];
	repositoryRootPath?: string;
}): ExplicitNonImportDependencyMatch {
	const normalized = normalizeRelPath(options.changedFile);
	const matchedRuleIds: string[] = [];
	const matchedTestSet = new Set<string>();
	const supplementaryTestSet = new Set<string>();
	let matchedWebUiBrowserSubset = false;

	for (const rule of EXPLICIT_NON_IMPORT_ROOT_TEST_RULES) {
		if (rule.pathGlobs.some((glob) => globMatchesRelativePath(glob, normalized))) {
			if (!rule.supplementary) matchedRuleIds.push(rule.id);
			for (const testFile of rule.testFiles) {
				(rule.supplementary ? supplementaryTestSet : matchedTestSet).add(normalizeRelPath(testFile));
			}
		}
	}

	if (isWebUiBrowserSubsetOnlySeed(normalized)) {
		matchedWebUiBrowserSubset = true;
		matchedRuleIds.push("web-ui-browser-integration-subset");
		// web-ui/src/** 内的相对导入会被 run-affected-checks 与 planner 的依赖图单测扫描，须随前端源码一并失活
		if (normalized.startsWith("web-ui/src/")) {
			matchedTestSet.add("test/scripts/run-affected-checks.test.ts");
			matchedTestSet.add("test/runtime/mainline-test-train/base-branch-sync-validation-planner.test.ts");
		}
		if (options.allLiveTestFiles) {
			for (const browserTest of selectRootBrowserIntegrationTestFiles(
				options.allLiveTestFiles,
				options.repositoryRootPath,
			)) {
				matchedTestSet.add(browserTest);
			}
		}
	}

	return {
		matchedRuleIds,
		matchedTestFiles: [...new Set([...matchedTestSet, ...supplementaryTestSet])].sort(),
		coveringTestFiles: [...matchedTestSet].sort(),
		matchedWebUiBrowserSubset,
	};
}
