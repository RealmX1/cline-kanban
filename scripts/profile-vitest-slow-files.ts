import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface VitestJsonTestResult {
	name: string;
	startTime?: number;
	endTime?: number;
	status?: string;
	assertionResults?: Array<{ duration?: number | null }>;
}

interface VitestJsonReport {
	testResults?: VitestJsonTestResult[];
}

export interface SlowTestFileEntry {
	filePath: string;
	/**
	 * Vitest JSON 报告中从首个用例开始到末个用例结束的文件测试跨度（不含模块 transform/import 与 beforeAll 耗时）。
	 */
	testExecutionSpanMs: number;
	testBodyDurationMs: number;
	interTestHookGapMs: number;
	testCount: number;
	status: string;
}

export function summarizeSlowVitestFiles(
	report: VitestJsonReport,
	options: { repositoryRootPath?: string; limit?: number } = {},
): SlowTestFileEntry[] {
	const limit = options.limit ?? 20;
	const repoRoot = options.repositoryRootPath ? resolve(options.repositoryRootPath) : null;
	const entries: SlowTestFileEntry[] = [];

	for (const fileResult of report.testResults ?? []) {
		const testExecutionSpanMs = Math.max(0, (fileResult.endTime ?? 0) - (fileResult.startTime ?? 0));
		const assertions = fileResult.assertionResults ?? [];
		const testBodyDurationMs = assertions.reduce((sum, item) => sum + Math.max(0, item.duration ?? 0), 0);
		const interTestHookGapMs = Math.max(0, testExecutionSpanMs - testBodyDurationMs);
		const displayPath = repoRoot ? relative(repoRoot, fileResult.name) : fileResult.name;
		entries.push({
			filePath: displayPath,
			testExecutionSpanMs,
			testBodyDurationMs,
			interTestHookGapMs,
			testCount: assertions.length,
			status: fileResult.status ?? "unknown",
		});
	}

	return entries.sort((left, right) => right.testExecutionSpanMs - left.testExecutionSpanMs).slice(0, limit);
}

function formatSlowTestReportTable(entries: readonly SlowTestFileEntry[]): string {
	if (entries.length === 0) return "No test results found in report.\n";
	const lines = [
		"Top Slow Test Files (sorted by Vitest JSON test execution span; excludes module import/beforeAll):",
		"  Span(s) | TestsSum(s) | HookGap(s) | Tests | Status | File",
		"  --------+-------------+------------+-------+--------+-----",
	];
	for (const entry of entries) {
		lines.push(
			`  ${(entry.testExecutionSpanMs / 1000).toFixed(2).padStart(7)} | ${(entry.testBodyDurationMs / 1000).toFixed(2).padStart(11)} | ${(entry.interTestHookGapMs / 1000).toFixed(2).padStart(10)} | ${String(entry.testCount).padStart(5)} | ${entry.status.padEnd(6)} | ${entry.filePath}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

function main(): void {
	const args = process.argv.slice(2);
	let reportPath: string | null = null;
	let limit = 20;
	const passthroughVitestArgs: string[] = [];

	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--report" && args[index + 1]) {
			reportPath = resolve(args[index + 1] ?? "");
			index += 1;
		} else if (arg.startsWith("--report=")) {
			reportPath = resolve(arg.slice("--report=".length));
		} else if (arg === "--limit" && args[index + 1]) {
			const parsed = Number.parseInt(args[index + 1] ?? "", 10);
			if (Number.isFinite(parsed) && parsed > 0) limit = parsed;
			index += 1;
		} else if (arg.startsWith("--limit=")) {
			const parsed = Number.parseInt(arg.slice("--limit=".length), 10);
			if (Number.isFinite(parsed) && parsed > 0) limit = parsed;
		} else {
			passthroughVitestArgs.push(arg);
		}
	}

	const repositoryRootPath = process.cwd();
	if (reportPath) {
		const report = JSON.parse(readFileSync(reportPath, "utf8")) as VitestJsonReport;
		process.stdout.write(formatSlowTestReportTable(summarizeSlowVitestFiles(report, { repositoryRootPath, limit })));
		return;
	}

	const tempDir = mkdtempSync(join(tmpdir(), "cline-kanban-vitest-slow-profile-"));
	const generatedReportPath = join(tempDir, "vitest-report.json");
	try {
		const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
		const targetArgs =
			passthroughVitestArgs.length > 0
				? passthroughVitestArgs
				: ["--project", "precommit-safe", "--project", "runtime-integration"];
		const result = spawnSync(
			npmCommand,
			["run", "test:guarded", "--", ...targetArgs, "--reporter=json", `--outputFile=${generatedReportPath}`],
			{
				cwd: repositoryRootPath,
				stdio: "inherit",
				shell: process.platform === "win32",
			},
		);
		if (existsSync(generatedReportPath)) {
			const report = JSON.parse(readFileSync(generatedReportPath, "utf8")) as VitestJsonReport;
			process.stdout.write(
				formatSlowTestReportTable(summarizeSlowVitestFiles(report, { repositoryRootPath, limit })),
			);
		} else {
			process.stderr.write("Vitest JSON 报告未生成，无法输出慢测试榜单。\n");
		}
		process.exitCode = result.status ?? 1;
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main();
}
