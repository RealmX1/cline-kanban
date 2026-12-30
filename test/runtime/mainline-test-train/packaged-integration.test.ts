import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	countSourceIntegrationSegment,
	emptyIntegrationCounts,
	integrationResultsPath,
	integrationSummary,
	type PackagedResults,
	readIntegrationResults,
} from "../../../src/mainline-test-train/integration-results";
import { checkPackagedReport } from "../../../src/mainline-test-train/packaged-integration";
import { packagedTargets } from "../../../src/mainline-test-train/packaged-targets";
import { writeJsonAtomically } from "../../../src/validation-cache/validation-cache-io";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const file = "test/integration/example.integration.test.ts";
const targets = [{ file, names: ["普通", "打包"], filtered: "浏览器" }];
function report() {
	return {
		numFailedTestSuites: 0,
		numTotalTests: 3,
		numPassedTests: 2,
		numFailedTests: 0,
		numPendingTests: 1,
		numTodoTests: 0,
		success: true,
		testResults: [
			{
				name: resolve(file),
				status: "passed",
				assertionResults: [
					{ fullName: "普通", status: "passed" },
					{ fullName: "打包", status: "passed" },
					{ fullName: "浏览器", status: "skipped" },
				],
			},
		],
	};
}

function stats(): PackagedResults {
	return { ...emptyIntegrationCounts(), expected: 2, missing: [], problems: [] };
}

describe("第六阶段打包集成测试门禁", () => {
	it("锁定核准的 12 个文件和 25 条用例，只按名称筛掉一个浏览器场景", () => {
		expect(new Set(packagedTargets.map((t) => t.file)).size).toBe(12);
		expect(packagedTargets.flatMap((t) => t.names)).toHaveLength(25);
		expect(packagedTargets.filter((t) => t.filtered)).toHaveLength(1);
		for (const t of packagedTargets) {
			expect(existsSync(t.file)).toBe(true);
			expect(new Set(t.names).size).toBe(t.names.length);
			const source = readFileSync(t.file, "utf8");
			if (t.cli) expect(source).toContain(t.cli);
			else expect(source).toContain("KANBAN_TRAIN_PACKAGED_ROOT");
		}
	});
	it("种类和计数分开，收集源码全跳和部分跳过文件", () => {
		const source = emptyIntegrationCounts();
		const raw = report();
		raw.testResults.push({
			name: "all-skipped.ts",
			status: "passed",
			assertionResults: [{ fullName: "条件未满足", status: "pending" }],
		});
		expect(countSourceIntegrationSegment(source, raw.testResults, process.cwd(), 71)).toBe(true);
		expect(source).toMatchObject({
			files: 2,
			executed: 2,
			passed: 2,
			skipped: 2,
			allSkippedFiles: 1,
			partiallySkippedFiles: 1,
			durationMs: 71,
		});
		expect(source.skips.map((x) => x.reason)).toEqual(["skipped", "skipped"]);
		expect(countSourceIntegrationSegment(source, [], process.cwd(), 2)).toBe(false);
	});
	it("按文件和用例名确认，主动过滤与漏跑分别报告", () => {
		const result = stats();
		checkPackagedReport(result, report(), targets, process.cwd(), 0);
		expect(result).toMatchObject({
			executed: 2,
			passed: 2,
			failed: 0,
			skipped: 1,
			problems: [],
			missing: [],
			skips: [{ file, name: "浏览器", reason: "filtered" }],
		});
	});
	it.each(["漏开关", "零执行", "目标缺失", "同名重复", "换文件", "多文件", "汇总矛盾", "意外执行浏览器", "进程异常"])(
		"%s 时拒绝通过",
		(issue) => {
			const raw = report();
			const suite = raw.testResults[0];
			const tests = suite.assertionResults;
			if (issue === "漏开关" || issue === "零执行") {
				tests[1].status = "skipped";
				if (issue === "零执行") tests[0].status = "skipped";
				raw.numPassedTests = issue === "零执行" ? 0 : 1;
				raw.numPendingTests = 3 - raw.numPassedTests;
			}
			if (issue === "目标缺失") tests[1].fullName = "替代";
			if (issue === "同名重复") tests[1].fullName = tests[0].fullName;
			if (issue === "换文件") suite.name = "other.ts";
			if (issue === "多文件") raw.testResults.push(suite);
			if (issue === "汇总矛盾") raw.numFailedTests = 1;
			if (issue === "意外执行浏览器") {
				tests[2].status = "passed";
				raw.numPassedTests = 3;
				raw.numPendingTests = 0;
			}
			const result = stats();
			checkPackagedReport(result, raw, targets, process.cwd(), issue === "进程异常" ? 1 : 0);
			expect(result.problems.length + result.missing.length).toBeGreaterThan(0);
		},
	);
	it.each([{}, { ...report(), testResults: [] }, { ...report(), numTotalTests: 0 }])("拒绝空报告和缺证", (raw) => {
		expect(() => checkPackagedReport(stats(), raw, targets, process.cwd(), 0)).toThrow();
	});
	it("断言失败保留失败文件，不误判为基础设施故障", () => {
		const raw = report();
		raw.numFailedTestSuites = 1;
		raw.numFailedTests = 1;
		raw.numPassedTests = 1;
		raw.success = false;
		raw.testResults[0].status = "failed";
		raw.testResults[0].assertionResults[1].status = "failed";
		const result = stats();
		checkPackagedReport(result, raw, targets, process.cwd(), 1);
		expect(result).toMatchObject({ executed: 2, failed: 1, failingTestFiles: [file], problems: [], missing: [] });
		const mixed = stats();
		raw.testResults.push({
			name: resolve("other.ts"),
			status: "passed",
			assertionResults: [{ fullName: "漏跑", status: "skipped" }],
		});
		raw.numPendingTests++;
		raw.numTotalTests++;
		checkPackagedReport(mixed, raw, [...targets, { file: "other.ts", names: ["漏跑"] }], process.cwd(), 1);
		expect(mixed.failingTestFiles).toEqual([file]);
		expect(mixed.problems.join(" ")).toContain("漏跑");
		const other = report();
		other.testResults[0].assertionResults[1].status = "skipped";
		checkPackagedReport(result, other, targets, process.cwd(), 0);
		expect(result.failingTestFiles).toEqual([file]);
		expect(result.problems.length).toBeGreaterThan(0);
	});
	it("独立结果按列车编号绑定，缺旧记录或损坏返回未知", async () => {
		const { fixtureRootDirectoryPath: root } = createIsolatedGitTestWorkspaceFixture();
		const path = integrationResultsPath(root, "train-id");
		expect(await readIntegrationResults(root, "train-id")).toBeNull();
		const packaged = stats();
		checkPackagedReport(packaged, report(), targets, process.cwd(), 0);
		const results = {
			version: 1,
			runId: "train-id",
			targetCommitSha: "a".repeat(40),
			packagedStartedAtIso: "2026-12-29T01:00:00.000Z",
			previousPackagedSuccessAtIso: "2026-12-29T00:00:00.000Z",
			source: null,
			sourceRunId: null,
			browserReused: true,
			packaged,
		};
		await writeJsonAtomically(path, results);
		expect(integrationSummary(await readIntegrationResults(root, "train-id"))).toMatchObject({
			browserReused: true,
			source: null,
			packaged: { filtered: 1, skipped: 1, executed: 2 },
			msSincePreviousSuccess: 3600000,
		});
		writeFileSync(path, JSON.stringify({ ...results, runId: "other" }));
		expect(await readIntegrationResults(root, "train-id")).toBeNull();
		writeFileSync(path, "{");
		expect(await readIntegrationResults(root, "train-id")).toBeNull();
	});
});

// 未接入的既有专项按条件登记，防止新的条件文件默默落在两组之外。
const separateChecks = new Set([
	// 平台条件
	"agent-session-pty-host-hook-spool",
	"agent-session-pty-host-legacy-first-deployment-gate",
	"agent-session-pty-host-offline-termination-atomicity-and-process-group-cleanup",
	"agent-session-pty-host-process",
	"agent-session-pty-host-response-arrived-during-runtime-stall",
	"agent-session-pty-host-runtime-facade-fallback-to-in-process-pty-when-current-generation-host-cannot-start",
	"codex-conversation-storage-migration",
	"codex-native-idle-user-turn-classification-verification-script",
	"codex-native-session-control-host-lifecycle",
	"filesystem-kernel-write-lock-process-lifecycle",
	"isolated-test-owned-pty-host-lifetime",
	"isolated-tmux-cleanup-preserves-parent-server",
	"peer-task-codex-conversation-cross-instance-transfer",
	"runtime-bound-cli-and-current-task-query",
	"runtime-hot-restart-preserving-hosted-agent-sessions",
	"task-attributed-process-tree-resource-sampler",
	"task-conversation-session-cli-agent-selection",
	// 单包与浏览器
	"agent-session-pty-host-persistent-preference-packaged-runtime",
	"backlog-task-start-readiness-real-browser",
	"codex-draft-stash-real-browser",
	"codex-user-question-packaged-browser-restart",
	"global-markdown-drafts-packaged-browser",
	"independent-task-creation-real-browser",
	"managed-task-prompt-delivery-real-runtime",
	"pending-user-decision-answer-confirmation-browser-runtime-restart",
	"pending-user-decision-answer-draft-browser-runtime-restart",
	"project-visual-identity-packaged-browser",
	"prompt-draft-usage-and-commands-real-browser",
	"task-collaboration-sessions-real-browser",
	"task-editor-creation-submission-real-browser",
	"task-editor-file-attachments-real-browser",
	"task-external-workflow-run-binding-real-browser",
	"task-main-session-handover-real-browser",
	"task-message-draft-packaged-browser",
	"task-reference-relation-options-and-direction-real-browser",
	"task-sticker-packaged-browser-runtime-restart",
	"terminal-mode-checkpoint-packaged-runtime-restart-and-browser-wheel",
	// 单包与外部服务脚本
	"agent-session-pty-host-persistent-supervisor-tmux-startup",
	// 单包、真实 Codex 与浏览器
	"chief-trial-real-browser",
	"codex-task-reasoning-effort-preview-real-browser",
	// 原生 Codex，无需本项目包
	"codex-automatic-failure-continuation-real-native",
	"codex-conversation-storage-native-cli",
	"codex-conversation-storage-paginated-history-lineage",
	"codex-hook-trust-configuration-refresh-native-cli",
	"codex-manual-compaction-recovery",
	"codex-native-automatic-compaction-hook-capability",
	"codex-native-background-terminal-wait",
	"codex-native-compressed-transcript-resume",
	"codex-native-conversation-plan-mode-exit",
	"codex-native-prompt-delivery-preserves-composer",
	"codex-native-rewind-needs-input-reconciliation",
	"codex-owned-app-server-permission-configuration-native",
	"codex-prompt-submission-acceptance-reconciliation",
	"codex-remote-conversation-real-cli",
	"codex-task-reasoning-effort-native",
	// 可选包与浏览器
	"codex-mobile-background-startup-real-browser",
	"cross-project-task-open-latency-benchmark",
	"cross-project-task-switcher-server-card-actions-real-browser",
	"peer-kanban-instance-access-between-two-isolated-instances",
	// 单包与真实 Codex
	"codex-native-session-identity-persistence",
	"task-main-session-handover-native-codex",
	// 双包性能对照与浏览器
	"high-load-runtime-workload-profile",
	// 源码浏览器或独立页面
	"permanently-deleted-task-history-real-browser",
	"task-conversation-transcript-document-reader-real-browser",
	"task-file-downloads-real-browser",
	"task-visualization-html-task-attribution-layout-real-browser",
	// 其他专项
	"provenance-unchanged-write-count-benchmark",
	"runtime-state-broadcast-cost-measurement",
	"software-factory-kanban-agent-execution",
	// 仅前端产物与浏览器
	"runtime-state-stream",
]);
it("新增条件文件必须登记到打包清单或对应的独立专项", () => {
	const unknown = readdirSync("test/integration").filter((file) => {
		if (!file.endsWith(".integration.test.ts") || separateChecks.has(file.replace(".integration.test.ts", "")))
			return false;
		const path = `test/integration/${file}`;
		if (packagedTargets.some((t) => t.file === path)) return false;
		return /\.(?:skipIf|runIf|skip)\b|KANBAN_\w*PACKAGED\w*CLI_PATH/u.test(readFileSync(path, "utf8"));
	});
	expect(unknown).toEqual([]);
});
