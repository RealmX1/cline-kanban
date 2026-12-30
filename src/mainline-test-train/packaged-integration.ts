import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { reserveDependencies } from "../../scripts/dependency-gate.mjs";
import {
	CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR,
	CANARY_OUTCOME_FILE_ENV_VAR,
	formatCleanTreeBaselineFingerprint,
	HOST_TEST_LOW_PRIORITY_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	readCanaryStructuredOutcome,
} from "../../test/utilities/host-test-resource-concurrency-gate";
import { buildIsolatedPackagedRuntimeEnvironment } from "../deployment/packaged-browser-acceptance-runner";
import {
	captureCleanCandidateTreeSnapshot,
	capturePackagedCliSnapshot,
} from "../validation-cache/shared-validation-receipt-store";
import {
	countIntegrationFiles,
	emptyIntegrationCounts,
	type PackagedResults,
	packagedReport,
} from "./integration-results";
import { type PackagedTarget, packagedTargets } from "./packaged-targets";

export function checkPackagedReport(
	stats: PackagedResults,
	raw: unknown,
	targets: readonly PackagedTarget[],
	worktree: string,
	exitCode: number,
) {
	const report = packagedReport.parse(raw);
	const filtered = targets.find((t) => t.filtered)?.filtered;
	const batch = emptyIntegrationCounts();
	countIntegrationFiles(batch, report.testResults, worktree, filtered);
	for (const key of [
		"files",
		"executed",
		"passed",
		"failed",
		"skipped",
		"allSkippedFiles",
		"partiallySkippedFiles",
	] as const)
		stats[key] += batch[key];
	stats.skips.push(...batch.skips);
	stats.failures.push(...batch.failures);
	const pending = new Map(targets.map((t) => [t.file, t]));
	const verifiedFiles = new Set<string>();
	for (const file of report.testResults) {
		const path = relative(worktree, resolve(worktree, file.name)).replaceAll("\\", "/");
		const spec = pending.get(path);
		if (!spec) {
			stats.problems.push(`重复或非目标文件 ${path}`);
			verifiedFiles.delete(path);
			continue;
		}
		const issuesBefore = stats.problems.length + stats.missing.length;
		pending.delete(path);
		const names = new Set(spec.names);
		let seenFiltered = false;
		for (const entry of file.assertionResults) {
			if (entry.fullName === spec.filtered && !seenFiltered && entry.status === "skipped") {
				seenFiltered = true;
				continue;
			}
			if (!names.delete(entry.fullName)) stats.problems.push(`意外或重复用例 ${path} · ${entry.fullName}`);
			if (entry.status !== "passed" && entry.status !== "failed")
				stats.problems.push(`目标用例未执行 ${path} · ${entry.fullName}`);
		}
		for (const name of names) stats.missing.push(`${path} · ${name}`);
		if (file.status !== "passed" && file.status !== "failed") stats.problems.push(`文件未执行 ${path}`);
		if (stats.problems.length + stats.missing.length === issuesBefore) verifiedFiles.add(path);
	}
	stats.missing.push(...pending.keys());
	const failed = batch.failingTestFiles.length > 0;
	if (
		!batch.executed ||
		report.numTotalTests !== batch.executed + batch.skipped ||
		report.numPassedTests !== batch.passed ||
		report.numFailedTests !== batch.failed ||
		report.numPendingTests !== batch.skipped ||
		report.numTodoTests !== 0 ||
		report.success === failed ||
		report.numFailedTestSuites > 0 !== failed ||
		exitCode !== (failed ? 1 : 0)
	) {
		stats.problems.push(`打包用例计数、状态或退出码不符 (exit=${exitCode})`);
		return;
	}
	// 汇总可信时逐文件保留确证失败。其他文件或后续批次缺证只中断归因。
	stats.failingTestFiles.push(...batch.failingTestFiles.filter((path) => verifiedFiles.has(path)));
}

export type PackagedTestCommand = {
	segment: string;
	argv: string[];
	env: NodeJS.ProcessEnv;
};

/** 第六阶段与失败复验共用。root 是本次外置构建目录，不能将其挂到源码工作树中。 */
export async function runPackagedIntegration(input: {
	root: string;
	worktreePath: string;
	env: NodeJS.ProcessEnv;
	testFile?: string;
	execute: (command: PackagedTestCommand) => Promise<{ exitCode: number; stderr: string }>;
}): Promise<PackagedResults> {
	const start = Date.now();
	const targets = packagedTargets.filter((t) => !input.testFile || t.file === input.testFile);
	const expected = targets.reduce((n, t) => n + t.names.length, 0);
	const stats: PackagedResults = { ...emptyIntegrationCounts(), expected, missing: [], problems: [] };
	const { worktreePath } = input;
	const scratch = await mkdtemp(join(tmpdir(), "kpi-"));
	try {
		const root = await realpath(input.root);
		const cli = join(root, "dist", "cli.js");
		const before = capturePackagedCliSnapshot(root);
		if (!before || !expected || (await realpath(cli)) !== cli) throw new Error("打包集成测试缺少实体 CLI 或目标清单");
		const baseline = formatCleanTreeBaselineFingerprint(
			captureCleanCandidateTreeSnapshot(worktreePath, "HEAD", input.env),
		);
		const release = await reserveDependencies("read");
		try {
			await symlink(await realpath(join(worktreePath, "node_modules")), join(root, "node_modules"), "dir");
			await copyFile(join(worktreePath, "package.json"), join(root, "package.json"));
			const isolated = buildIsolatedPackagedRuntimeEnvironment({
				scratchRootDirectory: scratch,
				nodeBinaryPath: process.execPath,
			});
			await mkdir(join(scratch, "home"));
			await mkdir(join(scratch, "tmp"));
			for (const batch of [
				targets.filter((t) => !t.filtered),
				...targets.filter((t) => t.filtered).map((t) => [t]),
			]) {
				if (!batch.length) continue;
				const segment = batch[0].filtered ? "packaged-visualization-cli" : "packaged-integration";
				const reportPath = join(scratch, `${segment}.json`);
				const outcomePath = join(scratch, `${segment}-canary.json`);
				const env: NodeJS.ProcessEnv = {
					...isolated,
					[HOST_TEST_LOW_PRIORITY_ENV_VAR]: "1",
					[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR]: "heavy-test",
					[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR]: input.env[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR],
					KANBAN_TEST_RESOURCE_GATE_DIR: input.env.KANBAN_TEST_RESOURCE_GATE_DIR,
					KANBAN_OBSERVED_TRAIN_ID: input.env.KANBAN_OBSERVED_TRAIN_ID,
					KANBAN_TEST_STAGE: segment,
					KANBAN_TRAIN_PACKAGED_ROOT: root,
					[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR]: baseline,
					[CANARY_OUTCOME_FILE_ENV_VAR]: outcomePath,
				};
				for (const t of batch) {
					if (t.cli) env[t.cli] = cli;
					if (t.automatic) env.KANBAN_AUTOMATIC_FAILURE_CONTINUATION_PACKAGED_RUNTIME_CHECK = "1";
					if (t.soak) {
						env.KANBAN_RESOURCE_SOAK_DURATION_MS = "30000";
						env.KANBAN_RESOURCE_SOAK_EVIDENCE_DIRECTORY = join(scratch, "soak");
					}
				}
				const result = await input.execute({
					segment,
					env,
					argv: [
						"npm",
						"run",
						"test:guarded",
						"--",
						"--project",
						"runtime-integration-parallel",
						"--project",
						"runtime-integration-serial",
						...batch.map((t) => t.file),
						"--no-cache",
						"--reporter=json",
						`--outputFile=${reportPath}`,
						...(batch[0].filtered
							? ["--testNamePattern", "缺失任务、Done 与包归属错误通过真实 API 明确拒绝，CLI 返回失败"]
							: []),
					],
				});
				const outcome = readCanaryStructuredOutcome(outcomePath);
				if (
					!outcome ||
					outcome.spawnError ||
					outcome.canaryDrifted ||
					outcome.originalChildSignal ||
					outcome.forwardedSignal ||
					outcome.exitCode !== result.exitCode ||
					outcome.originalChildExitCode !== result.exitCode ||
					!outcome.postSlotBaselineMatched ||
					!outcome.postExecBaselineMatched ||
					outcome.packagedCliSha256 !== before.sha256
				) {
					throw new Error(
						`${segment} 缺少匹配的仓库及产物检查结果 (exit=${result.exitCode}) ${result.stderr.slice(-500)}`,
					);
				}
				checkPackagedReport(
					stats,
					JSON.parse(await readFile(reportPath, "utf8")),
					batch,
					worktreePath,
					result.exitCode,
				);
			}
			const after = capturePackagedCliSnapshot(root);
			if (after?.sha256 !== before.sha256 || after.generation !== before.generation)
				stats.problems.push("打包 CLI 在测试期间发生变化");
		} finally {
			release();
		}
	} catch (error) {
		stats.problems.push(String(error).slice(0, 800));
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
	if (stats.executed !== expected) stats.problems.push(`打包用例实跑 ${stats.executed}/${expected}`);
	stats.durationMs = Date.now() - start;
	return stats;
}
