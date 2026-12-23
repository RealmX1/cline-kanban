import { RUNTIME_INTEGRATION_SERIAL_FILES } from "./runtime-integration-serial-files";

export interface DomainIntegrationTestRule {
	sourcePrefixes: readonly string[];
	integrationTestGlobs: readonly string[];
}

export const DEFAULT_MAX_AFFECTED_INTEGRATION_FILES = 20;

const SERIAL_INTEGRATION_FILE_SET = new Set<string>(RUNTIME_INTEGRATION_SERIAL_FILES);

/**
 * 源码目录前缀到领域集成测试的映射表。
 * 供 `npm run test:affected` / `npm run check:task` 精准挑选需要运行的集成测试子集。
 */
export const DOMAIN_INTEGRATION_TEST_RULES: readonly DomainIntegrationTestRule[] = [
	{
		sourcePrefixes: ["src/acp-client-session/", "src/codex-native-session-protocol/"],
		integrationTestGlobs: [
			"test/runtime/acp-client-session/*.integration.test.ts",
			"test/runtime/codex-native-session-protocol/*.integration.test.ts",
			"test/integration/codex-native-*.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/agent-session-pty-host/"],
		integrationTestGlobs: [
			"test/integration/agent-session-pty-host-*.integration.test.ts",
			"test/integration/runtime-hot-restart-preserving-hosted-agent-sessions.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/agent-session-history/"],
		integrationTestGlobs: ["test/runtime/agent-session-history/*.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/backlog-task-start-readiness/"],
		integrationTestGlobs: ["test/integration/backlog-task-start-readiness-through-runtime.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/chair/", "src/chief-of-staff/"],
		integrationTestGlobs: ["test/integration/chair-*.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/codex-conversation-storage/"],
		integrationTestGlobs: ["test/integration/codex-conversation-storage-*.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/codex-native-session-control-host/"],
		integrationTestGlobs: [
			"test/integration/codex-native-session-control-host-*.integration.test.ts",
			"test/integration/codex-native-control-host-*.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/daily-work-progress-statistics/"],
		integrationTestGlobs: ["test/integration/daily-work-progress-*.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/deployment/"],
		integrationTestGlobs: [
			"test/runtime/deployment/*.integration.test.ts",
			"test/integration/local-deployment-execution.integration.test.ts",
			"test/integration/local-redeployment-*.integration.test.ts",
			"test/integration/standard-local-redeployment-packaged-flow.integration.test.ts",
			"test/integration/independent-redeployment-supervisor-adoption.integration.test.ts",
			"test/integration/verification-execution-runtime-restart-without-browser.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/diagnostics/"],
		integrationTestGlobs: ["test/integration/diagnostic-event-journal-*.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/independent-task-creation/"],
		integrationTestGlobs: ["test/integration/independent-task-creation-initial-prompt-record.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/inter-work-unit-relation-ledger/"],
		integrationTestGlobs: ["test/integration/inter-work-unit-relation-ledger-*.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/notifications/"],
		integrationTestGlobs: ["test/integration/notification-log-store.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/peer-kanban-instance-access/"],
		integrationTestGlobs: [
			"test/integration/peer-kanban-instance-*.integration.test.ts",
			"test/integration/peer-task-*.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/projects/"],
		integrationTestGlobs: [
			"test/integration/duplicate-project-consolidation.integration.test.ts",
			"test/integration/backlog-task-project-transfer-through-runtime.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/rvf-task-review-history/"],
		integrationTestGlobs: ["test/integration/task-rvf-history-through-cli-and-api.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/state/"],
		integrationTestGlobs: [
			"test/integration/workspace-state.integration.test.ts",
			"test/integration/workspace-state-snapshot-commit.integration.test.ts",
			"test/integration/filesystem-kernel-write-lock-process-lifecycle.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/task-closure/"],
		integrationTestGlobs: ["test/integration/task-closure-preservation-through-packaged-runtime.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/task-command-execution/"],
		integrationTestGlobs: [
			"test/integration/owned-command-supervisor-recovery.integration.test.ts",
			"test/integration/task-command-exit.integration.test.ts",
		],
	},
	{
		sourcePrefixes: [
			"src/task-conversation-sessions/",
			"src/server/task-main-session-handover-",
			"src/server/codex-main-session-handover-native-fork.ts",
			"test/integration/helpers/task-main-session-handover-coordinator-test-harness.ts",
		],
		integrationTestGlobs: ["test/integration/task-main-session-handover-*.integration.test.ts"],
	},
	{
		sourcePrefixes: [
			"scripts/agent-command-and-inline-script-usage-analysis/",
			"test/fixtures/agent-command-usage-analysis/",
			"test/runtime/diagnostics/agent-command-usage-analysis-test-helper.ts",
		],
		integrationTestGlobs: ["test/runtime/diagnostics/agent-command-usage-analysis-*.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/task-indexing-support/"],
		integrationTestGlobs: [
			"test/integration/task-indexing-support-triage-through-runtime.integration.test.ts",
			"test/integration/task-lookup-*.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/task-name-suggestion/"],
		integrationTestGlobs: ["test/integration/task-ai-name-backfill-runtime-compare-and-set.integration.test.ts"],
	},
	{
		sourcePrefixes: ["src/terminal/"],
		integrationTestGlobs: [
			"test/integration/terminal-session-start-state-websocket-propagation.integration.test.ts",
			"test/runtime/terminal/codex-native-working-directory-resume.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/workspace/"],
		integrationTestGlobs: [
			"test/integration/task-worktree.integration.test.ts",
			"test/integration/task-retained-committed-line-change-history.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/server/"],
		integrationTestGlobs: [
			"test/integration/runtime-state-hub-notification-replay.integration.test.ts",
			"test/integration/malformed-websocket-upgrade-runtime-survival.integration.test.ts",
			"test/runtime/server/workspace-registry-availability-cache.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["src/commands/"],
		integrationTestGlobs: [
			"test/integration/cli-compat.integration.test.ts",
			"test/integration/kanban-cli-task-board-mutation-through-runtime-procedure.integration.test.ts",
			"test/integration/runtime-bound-cli-and-current-task-query.integration.test.ts",
		],
	},
	{
		sourcePrefixes: ["test/git-repository-mutation-safety/"],
		integrationTestGlobs: [
			"test/git-repository-mutation-safety/invoking-repository-mutation-canary.integration.test.ts",
		],
	},
];

function escapeRegexCharacter(character: string): string {
	return character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function globMatchesRelativePath(globPattern: string, relativePath: string): boolean {
	const normalizedPattern = globPattern.replaceAll("\\", "/").replace(/^\.\//u, "");
	const normalizedPath = relativePath.replaceAll("\\", "/").replace(/^\.\//u, "");
	let regexSource = "^";
	let index = 0;
	while (index < normalizedPattern.length) {
		const current = normalizedPattern[index] ?? "";
		const next = normalizedPattern[index + 1] ?? "";
		if (current === "*" && next === "*") {
			if (normalizedPattern[index + 2] === "/") {
				regexSource += "(?:.*/)?";
				index += 3;
			} else {
				regexSource += ".*";
				index += 2;
			}
			continue;
		}
		if (current === "*") {
			regexSource += "[^/]*";
			index += 1;
			continue;
		}
		if (current === "?") {
			regexSource += "[^/]";
			index += 1;
			continue;
		}
		regexSource += escapeRegexCharacter(current);
		index += 1;
	}
	regexSource += "$";
	return new RegExp(regexSource, "u").test(normalizedPath);
}

export function selectAffectedIntegrationTests(options: {
	changedFiles: readonly string[];
	allIntegrationTestFiles: readonly string[];
	maxSelectedFiles?: number;
	deferredSkippedFiles?: ReadonlySet<string>;
}): {
	selectedFiles: string[];
	truncatedOverflowFiles: string[];
} {
	const maxSelectedFiles = options.maxSelectedFiles ?? DEFAULT_MAX_AFFECTED_INTEGRATION_FILES;
	const normalizedAll = [...new Set(options.allIntegrationTestFiles.map((file) => file.replaceAll("\\", "/")))].sort();
	const allIntegrationSet = new Set(normalizedAll);

	const directlyModifiedIntegrationFiles: string[] = [];
	const mappedIntegrationCandidates = new Set<string>();

	for (const rawChangedFile of options.changedFiles) {
		const changedFile = rawChangedFile.replaceAll("\\", "/");
		if (allIntegrationSet.has(changedFile)) {
			directlyModifiedIntegrationFiles.push(changedFile);
			continue;
		}
		for (const rule of DOMAIN_INTEGRATION_TEST_RULES) {
			if (!rule.sourcePrefixes.some((prefix) => changedFile.startsWith(prefix))) {
				continue;
			}
			for (const candidate of normalizedAll) {
				if (rule.integrationTestGlobs.some((glob) => globMatchesRelativePath(glob, candidate))) {
					mappedIntegrationCandidates.add(candidate);
				}
			}
		}
	}

	const directUniqueSorted = [...new Set(directlyModifiedIntegrationFiles)].sort();
	const directSet = new Set(directUniqueSorted);

	// 直接变更与领域映射候选均区分“可执行”与“静态已确证必跳（deferredSkipped）”：
	// 必跳文件绝不占用可执行上限名额（防止 20 个直接修改的必跳文件把可执行映射测试全部挤入溢出列表）。
	const deferredSkipped = options.deferredSkippedFiles;
	const directRunnable = directUniqueSorted.filter((file) => !deferredSkipped?.has(file));
	const directDeferredSkipped = directUniqueSorted.filter((file) => deferredSkipped?.has(file));

	const mappedNonDirect = [...mappedIntegrationCandidates].filter((file) => !directSet.has(file));
	const sortByParallelThenName = (left: string, right: string): number => {
		const leftSerial = SERIAL_INTEGRATION_FILE_SET.has(left) ? 1 : 0;
		const rightSerial = SERIAL_INTEGRATION_FILE_SET.has(right) ? 1 : 0;
		if (leftSerial !== rightSerial) return leftSerial - rightSerial;
		return left.localeCompare(right);
	};
	const mappedRunnable = mappedNonDirect.filter((file) => !deferredSkipped?.has(file)).sort(sortByParallelThenName);
	const mappedDeferredSkipped = mappedNonDirect
		.filter((file) => deferredSkipped?.has(file))
		.sort(sortByParallelThenName);

	const runnableOrdered = [...directRunnable, ...mappedRunnable];
	const effectiveRunnableCap = Math.max(maxSelectedFiles, directRunnable.length);
	const selectedRunnable = runnableOrdered.slice(0, effectiveRunnableCap);
	const overflowRunnable = runnableOrdered.slice(effectiveRunnableCap);
	const remainingDeferredBudget = Math.max(0, effectiveRunnableCap - selectedRunnable.length);
	const selectedMappedDeferred = mappedDeferredSkipped.slice(0, remainingDeferredBudget);
	const overflowMappedDeferred = mappedDeferredSkipped.slice(remainingDeferredBudget);

	return {
		selectedFiles: [...selectedRunnable, ...directDeferredSkipped, ...selectedMappedDeferred],
		truncatedOverflowFiles: [...overflowRunnable, ...overflowMappedDeferred],
	};
}
