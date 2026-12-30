import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
import { checkPackagedIntegrationSources } from "../../packaged-integration-policy";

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
	const sources = new Map(packagedTargets.map(({ file }) => [file, readFileSync(file, "utf8")]));
	it("只读核对 25 条用例和 1 条筛出用例，包括两种参数化声明", () => {
		expect(checkPackagedIntegrationSources(sources)).toEqual([]);
	});
	it.each([
		["owned-command-execution-packaged-runtime", "打包 CLI 经真实", "打包 CLI 经真实"],
		["all-projects-task-group-query-and-monitor", "原子替换", "mtime 的原子替换"],
		["codex-native-control-host-packaged-runtime-adoption", "planned_handover", "'planned_handover'"],
		["task-visualization-artifacts-real-browser", "远端页面自动预览", "远端页面自动预览"],
		["task-visualization-artifacts-real-browser", "可视化发布拒绝的真实运行时接线", "可视化发布拒绝的真实运行时接线"],
	])("在提交时定位 %s 中改名的标题或参数 %s", (key, oldText, expected) => {
		const path = `test/integration/${key}.integration.test.ts`;
		const changed = new Map(sources);
		const original = readFileSync(path, "utf8");
		changed.set(path, `${original.replace(oldText, "已改名")}\n// ${oldText}`);
		const errors = checkPackagedIntegrationSources(changed);
		expect(errors.length).toBeGreaterThan(0);
		for (const error of errors) {
			expect(error).toContain(path);
			expect(error).toContain(expected);
			expect(error).toContain("src/mainline-test-train/packaged-targets.ts");
		}
	});
	it("新条件文件须分类，普通文件和已分类专项无需加入打包组", () => {
		const changed = new Map(sources);
		const path = "test/integration/new.integration.test.ts";
		changed.set(path, 'it("普通用例", () => {})');
		changed.set("test/integration/runtime-state-stream.integration.test.ts", 'it.runIf(enabled)("专项", () => {})');
		expect(checkPackagedIntegrationSources(changed)).toEqual([]);
		changed.set(path, 'it.skipIf(!cli)("新测试", () => {})');
		expect(checkPackagedIntegrationSources(changed)).toEqual([expect.stringContaining(path)]);
	});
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
