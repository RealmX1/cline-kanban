import { availableParallelism } from "node:os";
import { isAgent } from "std-env";
import { defineConfig } from "vitest/config";
import { AgentReporter } from "vitest/node";

import { developmentValidationReporters } from "./test/output-mode/development-validation-reporter.js";
import { resolveTestOutputMode } from "./test/output-mode/test-output-mode.js";
import { createCompactVitestReporter } from "./test/output-mode/vitest-compact-reporter.js";
import { RUNTIME_INTEGRATION_SERIAL_FILES } from "./test/runtime-integration-serial-files";
import { HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR } from "./test/utilities/host-test-resource-concurrency-gate";
import LoadSensitiveSoftDeadlineExceededEndOfRunSummaryReporter from "./test/vitest-reporter-load-sensitive-soft-deadline-exceeded-end-of-run-summary";

process.env.NODE_ENV = "production";

const hostLogicalCpuCount = availableParallelism();
const holdsExclusiveHeavyTestSlot = process.env[HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR] === "1";
const precommitSafeMaxWorkers = holdsExclusiveHeavyTestSlot && hostLogicalCpuCount >= 8 ? 4 : 2;
const runtimeIntegrationParallelMaxWorkers = holdsExclusiveHeavyTestSlot && hostLogicalCpuCount >= 6 ? 3 : 2;

const outputMode = resolveTestOutputMode(process.env);
const defaultReporter = outputMode === undefined && isAgent ? "agent" : "default";
const supplementalReporters = [
	...developmentValidationReporters(__dirname),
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
		// 各 project 仍共享宿主 CPU；无界 worker 会让带硬超时的 server/CLI 测试因调度饥饿产生假失败。
		// 当外层宿主并发闸门确认独占 heavy-test 槽位且机器核数充足时适度放大 worker，否则保守钳在 2。
		maxWorkers: precommitSafeMaxWorkers,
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
					maxWorkers: precommitSafeMaxWorkers,
				},
			},
			{
				extends: true,
				test: {
					name: "runtime-integration-parallel",
					sequence: { groupOrder: 1 },
					include: ["test/**/*.integration.test.ts"],
					exclude: [...repositoryWorkspaceExclusionPatterns, ...RUNTIME_INTEGRATION_SERIAL_FILES],
					// 独立 temp dir + 随机端口的隔离集成测试支持受控文件并行，缩短单次全量耗时。
					fileParallelism: true,
					maxWorkers: runtimeIntegrationParallelMaxWorkers,
				},
			},
			{
				extends: true,
				test: {
					name: "runtime-integration-serial",
					sequence: { groupOrder: 2 },
					include: [...RUNTIME_INTEGRATION_SERIAL_FILES],
					exclude: repositoryWorkspaceExclusionPatterns,
					// tmux、PTY host、Playwright、打包态运行时与墙钟/RSS 绊线测试严格串行，避免互相干扰。
					fileParallelism: false,
					maxWorkers: 1,
				},
			},
		],
	},
});
