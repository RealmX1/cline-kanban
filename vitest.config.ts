import { isAgent } from "std-env";
import { defineConfig } from "vitest/config";
import { AgentReporter } from "vitest/node";

import { resolveTestOutputMode } from "./test/output-mode/test-output-mode.js";
import { createCompactVitestReporter } from "./test/output-mode/vitest-compact-reporter.js";
import LoadSensitiveSoftDeadlineExceededEndOfRunSummaryReporter from "./test/vitest-reporter-load-sensitive-soft-deadline-exceeded-end-of-run-summary";

process.env.NODE_ENV = "production";

const outputMode = resolveTestOutputMode(process.env);
const defaultReporter = outputMode === undefined && isAgent ? "agent" : "default";
const supplementalReporters = [
	...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : []),
	new LoadSensitiveSoftDeadlineExceededEndOfRunSummaryReporter(),
];

const runtimeIntegrationTestFilePatterns = ["test/**/*.integration.test.ts"];

const repositoryWorkspaceExclusionPatterns = [
	"apps/**",
	"packages/**",
	"web-ui/**",
	"third_party/**",
	"**/node_modules/**",
	"**/dist/**",
	".worktrees/**",
];

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		pool: "forks",
		// 两个 test projects 仍共享宿主 CPU；无界 worker 会让带硬超时的
		// server/CLI 测试因调度饥饿产生假失败。保留文件并行，但把全局并发钳为常数。
		maxWorkers: 2,
		// `packages/**` excluded: those workspaces have their own vitest
		// configs and runtime shapes (e.g. Electron) and are run explicitly by
		// CI. New workspaces under `packages/` MUST get matching install/test
		// steps in .github/workflows/test.yml or they fall out of CI coverage.
		exclude: repositoryWorkspaceExclusionPatterns,
		// 诊断事件 journal 是排障时要读的真实数据，测试必须写到临时目录而非用户的 ~/.cline。
		setupFiles: ["./test/vitest-setup-diagnostic-event-journal-isolation.ts"],
		testTimeout: 15_000,
		// fixture 回收含 runtime 退出、PTY 进程组升级与缺证补验，外层 hook 预算覆盖 30s 硬档。
		hookTimeout: 45_000,
		// 紧凑模式把最终测试计数放到软档告警之后，便于 Agent 在日志尾部读到。
		// 命令行 `--reporter` 会整体替换这里（见 test/README.md）。
		reporters:
			outputMode === "compact"
				? [...supplementalReporters, createCompactVitestReporter(AgentReporter)]
				: [defaultReporter, ...supplementalReporters],
		...(outputMode === "compact" ? { silent: "passed-only" } : {}),
		projects: [
			{
				extends: true,
				test: {
					name: "precommit-safe",
					sequence: { groupOrder: 0 },
					include: ["test/**/*.test.ts"],
					exclude: [...repositoryWorkspaceExclusionPatterns, ...runtimeIntegrationTestFilePatterns],
				},
			},
			{
				extends: true,
				test: {
					name: "runtime-integration",
					sequence: { groupOrder: 1 },
					include: ["test/**/*.integration.test.ts"],
					exclude: repositoryWorkspaceExclusionPatterns,
					// 真实 server/CLI/WebSocket 会在文件内再派生多个进程；跨文件并发会让
					// 启停超时退化为宿主调度测试，因此串行运行。
					fileParallelism: false,
					maxWorkers: 1,
				},
			},
		],
	},
});
