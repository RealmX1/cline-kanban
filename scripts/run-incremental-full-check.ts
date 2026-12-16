import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	acquireIncrementalFullSuiteLedgerLock,
	applyIncrementalBatchOutcomeToLedger,
	archiveIncrementalLedgerRounds,
	captureIncrementalCandidateSnapshot,
	computeChangedFilesBetweenIncrementalSnapshots,
	evictInvalidatedFilesBeforeIncrementalRound,
	INCREMENTAL_LEDGER_MAX_ACTIVE_ROUND_HISTORY,
	INCREMENTAL_LEDGER_SCHEMA_VERSION,
	type IncrementalFullSuiteLedger,
	type IncrementalTestProject,
	parseVitestJsonTestFileResults,
	planIncrementalFullSuiteResume,
	readIncrementalFullSuiteLedger,
	resetIncrementalFullSuiteLedger,
	resolveIncrementalLedgerFilePath,
	splitFilesIntoDeterministicSubBatches,
	writeIncrementalFullSuiteLedger,
} from "../src/validation-cache/incremental-full-suite-ledger";
import {
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
	evaluateSharedValidationReceiptSafetyGate,
	hasPackagedDistributionArtifact,
	lookupLatestPassedSharedValidationReceiptAcrossScopes,
	recordSharedValidationReceipt,
	resolveDependencyScopeForSuite,
	resolveGitCommonDirectory,
	SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR,
} from "../src/validation-cache/shared-validation-receipt-store";
import { selectAffectedIntegrationTests } from "../test/affected-integration-test-mapping";
import {
	CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR,
	CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR,
	CANARY_OUTCOME_FILE_ENV_VAR,
	formatCleanTreeBaselineFingerprint,
} from "../test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary";
import { RUNTIME_INTEGRATION_SERIAL_FILES } from "../test/runtime-integration-serial-files";
import {
	type CanaryStructuredOutcome,
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	isRvfReviewerSession,
	readCanaryStructuredOutcome,
} from "../test/utilities/host-test-resource-concurrency-gate";
import { buildRootReverseImportIndex } from "./run-affected-checks";

const SERIAL_SET = new Set<string>(RUNTIME_INTEGRATION_SERIAL_FILES);

interface CliOptions {
	ledgerId: string | null;
	reset: boolean;
	dryRun: boolean;
	skipStatic: boolean;
	skipWeb: boolean;
}

function parseCliOptions(argv: readonly string[]): CliOptions {
	const opts: CliOptions = {
		ledgerId: null,
		reset: false,
		dryRun: false,
		skipStatic: false,
		skipWeb: false,
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (!arg) continue;
		if (arg === "--reset") {
			opts.reset = true;
		} else if (arg === "--dry-run") {
			opts.dryRun = true;
		} else if (arg === "--skip-static") {
			opts.skipStatic = true;
		} else if (arg === "--skip-web") {
			opts.skipWeb = true;
		} else if (arg === "--ledger") {
			const next = argv[index + 1];
			if (!next || next.startsWith("--")) {
				throw new Error("--ledger 需要指定非空账本 ID");
			}
			opts.ledgerId = next;
			index += 1;
		} else if (arg.startsWith("--ledger=")) {
			opts.ledgerId = arg.slice("--ledger=".length).trim() || null;
		} else if (arg === "--help" || arg === "-h") {
			process.stdout.write(
				"用法：node --import tsx scripts/run-incremental-full-check.ts [--ledger <id>] [--reset] [--dry-run] [--skip-static] [--skip-web]\n",
			);
			process.exit(0);
		}
	}
	return opts;
}

function collectAllRootTestFilesByProject(repoRoot: string): Record<IncrementalTestProject, string[]> {
	const testRoot = join(repoRoot, "test");
	const precommit: string[] = [];
	const parallel: string[] = [];
	const serial: string[] = [];

	const walk = (dirPath: string): void => {
		if (!existsSync(dirPath)) return;
		for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			const fullPath = join(dirPath, entry.name);
			if (entry.isDirectory()) {
				walk(fullPath);
			} else if (entry.isFile() && /\.test\.ts$/u.test(entry.name)) {
				const relPath = relative(repoRoot, fullPath).replaceAll("\\", "/");
				if (/\.integration\.test\.ts$/u.test(relPath)) {
					if (SERIAL_SET.has(relPath)) {
						serial.push(relPath);
					} else {
						parallel.push(relPath);
					}
				} else {
					precommit.push(relPath);
				}
			}
		}
	};
	walk(testRoot);

	return {
		"precommit-safe": precommit.sort(),
		"runtime-integration-parallel": parallel.sort(),
		"runtime-integration-serial": serial.sort(),
	};
}

function isSignalOrAbortExitCode(exitCode: number): boolean {
	// 与 mainline-test-train-runner.ts 同口径：根测试子进程退出码 2（基础设施/参数/闸门中止）或 >=126（信号/权限）均为非结论性中止
	return exitCode === 2 || exitCode >= 126;
}

/**
 * 统一构造增量全量测试子批次的环境变量：
 * - 始终显式锁死 heavy-test 池与 normal 优先级（彻底堵住 !isFullProject && files.length>12 泄漏到 medium-test，
 *   以及尾分片 1–3 文件被闸门自动提权为 high 的漏洞）；
 * - 传入 canary 结构化结果文件与干净树/依赖环境预期指纹（复刻 runner.ts 的防 A->B->A 往返漂移校验）。
 */
export function buildIncrementalSubBatchInvocationEnv(options: {
	canaryOutcomePath: string;
	expectedCleanTreeFingerprint: string | null;
	expectedEnvironmentKeySha256: string | null;
}): NodeJS.ProcessEnv {
	const envOverrides: NodeJS.ProcessEnv = {
		[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1",
		[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR]: "heavy-test",
		[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR]: "normal",
		[CANARY_OUTCOME_FILE_ENV_VAR]: options.canaryOutcomePath,
	};
	if (options.expectedCleanTreeFingerprint && options.expectedEnvironmentKeySha256) {
		envOverrides[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR] = options.expectedCleanTreeFingerprint;
		envOverrides[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR] = options.expectedEnvironmentKeySha256;
	}
	return envOverrides;
}

export interface IncrementalSubBatchIntegrityEvaluation {
	abortedBySignal: boolean;
	batchInvalidated: boolean;
	reason: string | null;
	effectiveExitCode: number;
}

export function evaluateIncrementalSubBatchCanaryIntegrity(options: {
	exitCode: number;
	signal: NodeJS.Signals | null;
	structuredOutcome: CanaryStructuredOutcome | null;
	requireCleanBaselineMatch: boolean;
	vitestJsonParsedOk: boolean;
	vitestJsonReportIndicatesFailure: boolean;
	snapshotDriftedFromRoundBaseline: boolean;
	dependencyEnvDriftedFromRoundBaseline: boolean;
	stdout: string;
	stderr: string;
}): IncrementalSubBatchIntegrityEvaluation {
	const { structuredOutcome } = options;
	const abortedBySignal =
		options.signal !== null ||
		isSignalOrAbortExitCode(options.exitCode) ||
		structuredOutcome?.spawnError === true ||
		(structuredOutcome !== null && structuredOutcome.originalChildSignal !== null) ||
		(structuredOutcome !== null && isSignalOrAbortExitCode(structuredOutcome.exitCode)) ||
		(structuredOutcome !== null &&
			structuredOutcome.originalChildExitCode !== null &&
			isSignalOrAbortExitCode(structuredOutcome.originalChildExitCode));
	if (abortedBySignal) {
		return {
			abortedBySignal: true,
			batchInvalidated: true,
			reason: `子批次被信号或基础设施中止（exitCode=${options.exitCode}, signal=${String(options.signal ?? structuredOutcome?.originalChildSignal ?? null)}），保留先前已完成子批次进度，不将未跑完文件记为 passed 或 failed`,
			effectiveExitCode: options.exitCode || 143,
		};
	}

	if (options.snapshotDriftedFromRoundBaseline || options.dependencyEnvDriftedFromRoundBaseline) {
		return {
			abortedBySignal: false,
			batchInvalidated: true,
			reason: "子批次执行前后工作树快照或依赖环境指纹相对本轮基准发生漂移，拒绝采信该批通过结果",
			effectiveExitCode: options.exitCode || 1,
		};
	}
	if (!structuredOutcome) {
		return {
			abortedBySignal: false,
			batchInvalidated: true,
			reason: "子批次缺少或损坏 canary 结构化结果文件，按 fail-closed 拒绝采信该批通过结果",
			effectiveExitCode: options.exitCode || 1,
		};
	}
	if (structuredOutcome.canaryDrifted) {
		return {
			abortedBySignal: false,
			batchInvalidated: true,
			reason: "子批次触发 invoking repository mutation canary 漂移告警，拒绝采信该批通过结果",
			effectiveExitCode: options.exitCode || 1,
		};
	}
	if (
		options.requireCleanBaselineMatch &&
		(structuredOutcome.postSlotBaselineMatched !== true || structuredOutcome.postExecBaselineMatched !== true)
	) {
		return {
			abortedBySignal: false,
			batchInvalidated: true,
			reason: `子批次持槽基线核验失败（postSlot=${String(structuredOutcome.postSlotBaselineMatched)}, postExec=${String(structuredOutcome.postExecBaselineMatched)}），疑似排队或执行期间工作树/依赖发生 A->B->A 往返漂移`,
			effectiveExitCode: options.exitCode || 1,
		};
	}
	const canaryNonZero =
		structuredOutcome.exitCode !== 0 ||
		(structuredOutcome.originalChildExitCode !== null && structuredOutcome.originalChildExitCode !== 0);
	if (options.exitCode === 0 && canaryNonZero) {
		return {
			abortedBySignal: false,
			batchInvalidated: true,
			reason: `子批次外层退出码为 0 但 canary 记录非零退出（exitCode=${structuredOutcome.exitCode}, originalChildExitCode=${String(structuredOutcome.originalChildExitCode)}）`,
			effectiveExitCode: 1,
		};
	}
	if (options.exitCode === 0 && !options.vitestJsonParsedOk) {
		return {
			abortedBySignal: false,
			batchInvalidated: true,
			reason: "子批次退出码为 0 但缺少或无法解析 Vitest JSON 报告，按 fail-closed 拒绝采信",
			effectiveExitCode: 1,
		};
	}
	if (options.exitCode === 0 && options.vitestJsonReportIndicatesFailure) {
		return {
			abortedBySignal: false,
			batchInvalidated: true,
			reason: "子批次外层退出码为 0 但 Vitest JSON 报告含失败项或顶层 success=false，按 fail-closed 拒绝采信",
			effectiveExitCode: 1,
		};
	}
	return {
		abortedBySignal: false,
		batchInvalidated: false,
		reason: null,
		effectiveExitCode: options.exitCode,
	};
}

function parseVitestJsonReportForSubBatch(
	reportPath: string,
	repoRoot: string,
): {
	ok: boolean;
	reportIndicatesFailure: boolean;
	results: Array<{ testFile: string; status: "passed" | "failed"; durationMs: number }>;
} {
	if (!existsSync(reportPath)) {
		return { ok: false, reportIndicatesFailure: true, results: [] };
	}
	try {
		const rawText = readFileSync(reportPath, "utf8");
		const parsedJson = JSON.parse(rawText) as {
			success?: unknown;
			numFailedTestSuites?: unknown;
			numFailedTests?: unknown;
		};
		const results = parseVitestJsonTestFileResults(rawText, repoRoot);
		const reportIndicatesFailure =
			parsedJson.success === false ||
			(typeof parsedJson.numFailedTestSuites === "number" && parsedJson.numFailedTestSuites > 0) ||
			(typeof parsedJson.numFailedTests === "number" && parsedJson.numFailedTests > 0) ||
			results.some((item) => item.status !== "passed");
		return { ok: true, reportIndicatesFailure, results };
	} catch {
		return { ok: false, reportIndicatesFailure: true, results: [] };
	}
}

async function runCommandStreaming(
	label: string,
	command: string,
	args: readonly string[],
	cwd: string,
	envOverrides?: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; signal: NodeJS.Signals | null; stdout: string; stderr: string; durationMs: number }> {
	process.stdout.write(`\n[check:full:incremental] ▶ ${label}\n`);
	const startedAt = Date.now();
	return await new Promise((resolvePromise, rejectPromise) => {
		let stdout = "";
		let stderr = "";
		const child = spawn(command, args, {
			cwd,
			env: {
				...process.env,
				[SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR]: "off",
				...envOverrides,
			},
			stdio: ["inherit", "pipe", "pipe"],
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
			process.stdout.write(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
			process.stderr.write(chunk);
		});
		child.on("error", rejectPromise);
		child.on("close", (code, signal) => {
			const durationMs = Date.now() - startedAt;
			resolvePromise({
				exitCode: code ?? (signal ? 143 : 0),
				signal: signal ?? null,
				stdout,
				stderr,
				durationMs,
			});
		});
	});
}

async function runVitestBatchWithJsonCapture(options: {
	label: string;
	project: IncrementalTestProject;
	files: readonly string[];
	isFullProject: boolean;
	repoRoot: string;
	expectedCleanTreeFingerprint: string | null;
	expectedEnvironmentKeySha256: string | null;
}): Promise<{
	exitCode: number;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	durationMs: number;
	structuredOutcome: CanaryStructuredOutcome | null;
	vitestJsonParsedOk: boolean;
	vitestJsonReportIndicatesFailure: boolean;
	parsedResults: Array<{ testFile: string; status: "passed" | "failed"; durationMs: number }>;
}> {
	const jsonReportDir = join(tmpdir(), `cline-kanban-inc-vitest-${process.pid}-${randomUUID().slice(0, 8)}`);
	mkdirSync(jsonReportDir, { recursive: true });
	const jsonReportPath = join(jsonReportDir, "vitest-results.json");
	const canaryOutcomePath = join(jsonReportDir, "canary-outcome.json");
	try {
		// test:policy 已在静态阶段（或根测试开始前）统一执行 1 次；子批次直连 mutation canary 包装器避免每批重复跑 AST 策略扫描
		const canaryScriptPath = join(
			options.repoRoot,
			"test",
			"git-repository-mutation-safety",
			"run-test-projects-with-invoking-repository-mutation-canary.ts",
		);
		const args = [
			"--import",
			"tsx",
			canaryScriptPath,
			"--",
			"vitest",
			"run",
			"--project",
			options.project,
			"--reporter=default",
			"--reporter=json",
			`--outputFile=${jsonReportPath}`,
			...(options.isFullProject ? [] : options.files),
		];
		const batchEnv = buildIncrementalSubBatchInvocationEnv({
			canaryOutcomePath,
			expectedCleanTreeFingerprint: options.expectedCleanTreeFingerprint,
			expectedEnvironmentKeySha256: options.expectedEnvironmentKeySha256,
		});
		const result = await runCommandStreaming(options.label, process.execPath, args, options.repoRoot, batchEnv);
		const structuredOutcome = readCanaryStructuredOutcome(canaryOutcomePath);
		const parsedReport = parseVitestJsonReportForSubBatch(jsonReportPath, options.repoRoot);
		return {
			...result,
			structuredOutcome,
			vitestJsonParsedOk: parsedReport.ok,
			vitestJsonReportIndicatesFailure: parsedReport.reportIndicatesFailure,
			parsedResults: parsedReport.results,
		};
	} finally {
		rmSync(jsonReportDir, { recursive: true, force: true });
	}
}

function isLedgerOwnedByCurrentRepoAndWorktree(
	ledger: IncrementalFullSuiteLedger | null,
	gitCommonDirectory: string,
	repoRoot: string,
): boolean {
	if (!ledger) return false;
	const canonicalize = (p: string): string => (existsSync(p) ? realpathSync(p) : resolve(p));
	return (
		canonicalize(ledger.gitCommonDirectory) === canonicalize(gitCommonDirectory) &&
		canonicalize(ledger.worktreePath) === canonicalize(repoRoot)
	);
}

export async function runIncrementalFullCheckCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
	if (isRvfReviewerSession(process.env)) {
		process.stderr.write(
			"[check:full:incremental] 已拦截：当前处于简化 RVF 审核席（KANBAN_RVF_REVIEWER_SESSION=1），硬禁止运行全量或断点全量套件。请仅运行与改动直接相关的局部/单文件测试。\n",
		);
		return 2;
	}

	const repoRoot = resolve(process.cwd());
	const opts = parseCliOptions(argv);
	const defaultLedgerId = `worktree-${createHash("sha1").update(repoRoot).digest("hex").slice(0, 12)}`;
	const ledgerId = opts.ledgerId ?? defaultLedgerId;
	const ledgerPath = resolveIncrementalLedgerFilePath({ ledgerId });

	// 全程持有账本内核互斥锁，串行化 --reset、读取、规划与每次写回，防并发进程覆盖断点与失败记录
	const ledgerLock = await acquireIncrementalFullSuiteLedgerLock(ledgerPath);
	if (!ledgerLock.acquired) {
		process.stderr.write(
			`[check:full:incremental] 同一断点账本（${ledgerId}）正在被另一进程占用，请等待其完成或使用不同的 --ledger 名称。\n`,
		);
		return 1;
	}

	try {
		if (opts.reset) {
			await resetIncrementalFullSuiteLedger(ledgerPath);
			process.stdout.write(`[check:full:incremental] 已重置断点账本：${ledgerPath}\n`);
		}

		const gitCommonDirectory = resolveGitCommonDirectory(repoRoot);
		const rootDependencyScope = resolveDependencyScopeForSuite("root-tests");
		const runtimeEnv = computeValidationRuntimeEnvironment(repoRoot, { dependencyScope: rootDependencyScope });
		const currentSnapshot = captureIncrementalCandidateSnapshot(repoRoot);
		const previousLedger = await readIncrementalFullSuiteLedger(ledgerPath);
		const allTestFilesByProject = collectAllRootTestFilesByProject(repoRoot);

		// 先核验账本归属（仓库与工作树身份），再做 git diff；
		// 若同仓同工作树的 git diff 异常失败（如历史提交被 GC），绝不按空 diff 结转旧通过记录，强制丢弃旧账本重置为全量！
		const sameRepoAndWorktree = isLedgerOwnedByCurrentRepoAndWorktree(previousLedger, gitCommonDirectory, repoRoot);
		let effectivePreviousLedger: IncrementalFullSuiteLedger | null = previousLedger;
		let diffFilesSinceLastRound: string[] = [];
		if (previousLedger && sameRepoAndWorktree) {
			try {
				diffFilesSinceLastRound = computeChangedFilesBetweenIncrementalSnapshots({
					repositoryPath: repoRoot,
					previousCommitSha: previousLedger.lastCandidateCommitSha,
					previousDirtyFileHashesByPath: previousLedger.lastCandidateDirtyFileHashesByPath,
					currentSnapshot,
				});
			} catch {
				effectivePreviousLedger = null;
				diffFilesSinceLastRound = [];
			}
		}

		const reverseIndex = buildRootReverseImportIndex(repoRoot);
		const allIntegrationFiles = [
			...allTestFilesByProject["runtime-integration-parallel"],
			...allTestFilesByProject["runtime-integration-serial"],
		];
		const plan = planIncrementalFullSuiteResume({
			previousLedger: effectivePreviousLedger,
			currentEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
			currentGitCommonDirectory: gitCommonDirectory,
			currentWorktreePath: repoRoot,
			repositoryRootPath: repoRoot,
			currentAllTestFilesByProject: allTestFilesByProject,
			diffFilesSinceLastRound,
			reverseDependenciesByTarget: reverseIndex.reverseDependenciesByTarget,
			affectedIntegrationSelector: (changedFiles) =>
				selectAffectedIntegrationTests({
					changedFiles,
					allIntegrationTestFiles: allIntegrationFiles,
					maxSelectedFiles: allIntegrationFiles.length,
				}).selectedFiles,
		});

		process.stdout.write(
			`[check:full:incremental] 账本=${ledgerId} | 平台=${runtimeEnv.platformKey} | 模式=${plan.mode} | 覆盖口径=${plan.coverageMode}\n` +
				`  待运行=${plan.totalFilesToExecute}/${plan.totalLiveFiles} | 可结转已通过=${plan.carriedOverPassedFiles.length}\n` +
				(plan.invalidationReason ? `  说明=${plan.invalidationReason}\n` : ""),
		);

		if (opts.dryRun) {
			process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
			return 0;
		}

		const roundStartedAtIso = new Date().toISOString();
		const allLiveTestFiles = [
			...allTestFilesByProject["precommit-safe"],
			...allTestFilesByProject["runtime-integration-parallel"],
			...allTestFilesByProject["runtime-integration-serial"],
		];
		const liveSet = new Set(allLiveTestFiles);
		// 即便命中 full-invalidated-by-config，只要仍属同仓同工作树同环境，保留存活文件的历史 failed 标记以维持快败优先级（不保留任何 passed）
		const preservedFailedRecords: IncrementalFullSuiteLedger["fileRecordsByPath"] = {};
		if (
			previousLedger &&
			sameRepoAndWorktree &&
			plan.mode === "full-invalidated-by-config" &&
			previousLedger.environmentKeySha256 === runtimeEnv.environmentKeySha256
		) {
			for (const [filePath, record] of Object.entries(previousLedger.fileRecordsByPath)) {
				if (record.status === "failed" && liveSet.has(filePath)) {
					preservedFailedRecords[filePath] = record;
				}
			}
		}

		// 发生配置/环境重置重建账本前，先将旧轮次归档至独立 JSONL sidecar，失败时显式告警绝不静默丢弃
		if (
			previousLedger &&
			(plan.mode === "full-initial" || plan.mode === "full-invalidated-by-config") &&
			previousLedger.roundHistory.length > 0
		) {
			try {
				await archiveIncrementalLedgerRounds({
					ledgerPath,
					ledgerId,
					resetReason: plan.invalidationReason ?? plan.mode,
					previousEnvironmentKeySha256: previousLedger.environmentKeySha256,
					newEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
					rounds: previousLedger.roundHistory,
					archivedAtIso: roundStartedAtIso,
				});
			} catch (archiveError) {
				process.stderr.write(
					`[check:full:incremental] 警告：重置前归档旧账本轮次失败（${archiveError instanceof Error ? archiveError.message : String(archiveError)}）\n`,
				);
			}
		}

		let activeLedger: IncrementalFullSuiteLedger =
			previousLedger && plan.mode !== "full-initial" && plan.mode !== "full-invalidated-by-config"
				? {
						...previousLedger,
						fileRecordsByPath: { ...previousLedger.fileRecordsByPath },
						roundHistory: [...previousLedger.roundHistory],
					}
				: {
						schemaVersion: INCREMENTAL_LEDGER_SCHEMA_VERSION,
						ledgerId,
						gitCommonDirectory,
						worktreePath: repoRoot,
						environmentKeySha256: runtimeEnv.environmentKeySha256,
						platformKey: runtimeEnv.platformKey,
						createdAtIso: roundStartedAtIso,
						updatedAtIso: roundStartedAtIso,
						lastCandidateCommitSha: currentSnapshot.commitSha,
						lastCandidateTreeOid: currentSnapshot.treeOid,
						lastCandidateWorktreeFingerprintSha256: currentSnapshot.worktreeFingerprintSha256,
						lastCandidateDirtyFileHashesByPath: currentSnapshot.dirtyFileHashesByPath,
						fileRecordsByPath: preservedFailedRecords,
						roundHistory: [],
					};

		// 在运行任何测试前先清除本轮已失活 passed 与已删文件记录（保留存活文件的 failed 优先级标记）并落盘基准
		activeLedger = evictInvalidatedFilesBeforeIncrementalRound({
			ledger: activeLedger,
			plan,
			allLiveTestFiles,
			currentSnapshot,
			observedAtIso: roundStartedAtIso,
		});
		await writeIncrementalFullSuiteLedger(ledgerPath, activeLedger);

		// 1. 静态检查（始终刷新，轻量快速；若 --skip-static 且本轮有根测试待执行，仍先执行 1 次 test:policy）
		if (!opts.skipStatic) {
			for (const [label, cmdArgs] of [
				["lint", ["run", "lint"]],
				["typecheck", ["run", "typecheck"]],
				["web:typecheck", ["run", "web:typecheck"]],
				["test:policy", ["run", "test:policy"]],
			] as const) {
				const staticResult = await runCommandStreaming(label, "npm", cmdArgs, repoRoot);
				if (staticResult.exitCode !== 0) {
					return staticResult.exitCode;
				}
			}
		} else if (plan.totalFilesToExecute > 0) {
			const policyResult = await runCommandStreaming("test:policy", "npm", ["run", "test:policy"], repoRoot);
			if (policyResult.exitCode !== 0) {
				return policyResult.exitCode;
			}
		}

		const baselineHasPackagedArtifact = hasPackagedDistributionArtifact(repoRoot);
		const expectedCleanTreeFingerprint =
			currentSnapshot.isClean && !baselineHasPackagedArtifact
				? formatCleanTreeBaselineFingerprint(captureCleanCandidateTreeSnapshot(repoRoot, currentSnapshot.commitSha))
				: null;
		const expectedCanaryEnvironmentKey = expectedCleanTreeFingerprint ? runtimeEnv.environmentKeySha256 : null;

		const projects: IncrementalTestProject[] = [
			"precommit-safe",
			"runtime-integration-parallel",
			"runtime-integration-serial",
		];
		const failedInThisRound = new Set<string>();
		let anySubBatchAbortedOrInvalidated = false;
		let executedFilesCount = 0;
		let combinedRootStdout = "";
		let combinedRootStderr = "";

		const recordBatchIntoLedger = async (
			project: IncrementalTestProject,
			expectedFiles: readonly string[],
			batchResult: {
				exitCode: number;
				signal: NodeJS.Signals | null;
				stdout: string;
				stderr: string;
				structuredOutcome: CanaryStructuredOutcome | null;
				vitestJsonParsedOk: boolean;
				vitestJsonReportIndicatesFailure: boolean;
				parsedResults: readonly { testFile: string; status: "passed" | "failed"; durationMs: number }[];
			},
			beforeBatchSnapshot: ReturnType<typeof captureIncrementalCandidateSnapshot>,
			beforeBatchEnvKeySha256: string,
		): Promise<IncrementalSubBatchIntegrityEvaluation> => {
			const afterBatchSnapshot = captureIncrementalCandidateSnapshot(repoRoot);
			const afterBatchEnvKeySha256 = computeValidationRuntimeEnvironment(repoRoot, {
				dependencyScope: rootDependencyScope,
			}).environmentKeySha256;
			// 严格以本轮起始基准 currentSnapshot 与 runtimeEnv 为准（同时比对批前与批后），杜绝批间源码或依赖环境漂移写入旧基准账本
			const snapshotDriftedFromRoundBaseline =
				beforeBatchSnapshot.commitSha !== currentSnapshot.commitSha ||
				beforeBatchSnapshot.treeOid !== currentSnapshot.treeOid ||
				beforeBatchSnapshot.worktreeFingerprintSha256 !== currentSnapshot.worktreeFingerprintSha256 ||
				afterBatchSnapshot.commitSha !== currentSnapshot.commitSha ||
				afterBatchSnapshot.treeOid !== currentSnapshot.treeOid ||
				afterBatchSnapshot.worktreeFingerprintSha256 !== currentSnapshot.worktreeFingerprintSha256;
			const dependencyEnvDriftedFromRoundBaseline =
				beforeBatchEnvKeySha256 !== runtimeEnv.environmentKeySha256 ||
				afterBatchEnvKeySha256 !== runtimeEnv.environmentKeySha256;
			const integrity = evaluateIncrementalSubBatchCanaryIntegrity({
				exitCode: batchResult.exitCode,
				signal: batchResult.signal,
				structuredOutcome: batchResult.structuredOutcome,
				requireCleanBaselineMatch: Boolean(expectedCleanTreeFingerprint),
				vitestJsonParsedOk: batchResult.vitestJsonParsedOk,
				vitestJsonReportIndicatesFailure: batchResult.vitestJsonReportIndicatesFailure,
				snapshotDriftedFromRoundBaseline,
				dependencyEnvDriftedFromRoundBaseline,
				stdout: batchResult.stdout,
				stderr: batchResult.stderr,
			});
			if (integrity.abortedBySignal || integrity.batchInvalidated) {
				anySubBatchAbortedOrInvalidated = true;
				if (integrity.reason) {
					process.stderr.write(`[check:full:incremental] ! ${integrity.reason}\n`);
				}
			}
			const applied = applyIncrementalBatchOutcomeToLedger({
				ledger: activeLedger,
				project,
				expectedFiles,
				parsedResults: batchResult.parsedResults,
				exitCode: integrity.effectiveExitCode,
				batchInvalidated: integrity.batchInvalidated,
				abortedBySignal: integrity.abortedBySignal,
				nonConclusiveInfraInvalidation: integrity.batchInvalidated,
				currentSnapshot,
				observedAtIso: new Date().toISOString(),
			});
			activeLedger = applied.ledger;
			for (const file of applied.failedFiles) {
				failedInThisRound.add(file);
			}
			await writeIncrementalFullSuiteLedger(ledgerPath, activeLedger);
			return integrity;
		};

		const appendRoundSummaryAndSave = async (allPassed: boolean): Promise<void> => {
			const roundConcludedAtIso = new Date().toISOString();
			const nextRoundHistory = [
				...activeLedger.roundHistory,
				{
					roundNumber: (activeLedger.roundHistory[activeLedger.roundHistory.length - 1]?.roundNumber ?? 0) + 1,
					startedAtIso: roundStartedAtIso,
					concludedAtIso: roundConcludedAtIso,
					diffFilesSincePreviousRound: diffFilesSinceLastRound,
					executedFilesCount,
					carriedOverFilesCount: plan.carriedOverPassedFiles.length,
					failedFiles: [...failedInThisRound].sort(),
					coverageMode: plan.coverageMode,
					allPassed,
				},
			];
			let boundedRoundHistory = nextRoundHistory;
			if (nextRoundHistory.length > INCREMENTAL_LEDGER_MAX_ACTIVE_ROUND_HISTORY) {
				const overflowCount = nextRoundHistory.length - INCREMENTAL_LEDGER_MAX_ACTIVE_ROUND_HISTORY;
				const archivedSlice = nextRoundHistory.slice(0, overflowCount);
				try {
					await archiveIncrementalLedgerRounds({
						ledgerPath,
						ledgerId,
						resetReason: "round_history_compaction",
						previousEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
						newEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
						rounds: archivedSlice,
						archivedAtIso: roundConcludedAtIso,
					});
					boundedRoundHistory = nextRoundHistory.slice(overflowCount);
				} catch (archiveError) {
					// 归档失败时保留全部历史轮次在活跃账本中并发出告警，绝不静默丢弃审计记录
					process.stderr.write(
						`[check:full:incremental] 警告：历史轮次压缩归档失败，已保留完整轮次在活跃账本中（${archiveError instanceof Error ? archiveError.message : String(archiveError)}）\n`,
					);
				}
			}
			activeLedger = {
				...activeLedger,
				updatedAtIso: roundConcludedAtIso,
				roundHistory: boundedRoundHistory,
			};
			await writeIncrementalFullSuiteLedger(ledgerPath, activeLedger);
		};

		// 2. 优先快败：先重跑上一轮失败的根测试文件（早于全量 web:test，数秒暴露未修完的失败）
		for (const project of projects) {
			const priorityFiles = plan.priorityFailedFilesByProject[project];
			if (priorityFiles.length === 0) continue;
			const priorityBatches = splitFilesIntoDeterministicSubBatches(project, priorityFiles);
			for (let batchIdx = 0; batchIdx < priorityBatches.length; batchIdx++) {
				const subFiles = priorityBatches[batchIdx];
				if (!subFiles || subFiles.length === 0) continue;
				const beforeBatchSnapshot = captureIncrementalCandidateSnapshot(repoRoot);
				const beforeBatchEnvKey = computeValidationRuntimeEnvironment(repoRoot, {
					dependencyScope: rootDependencyScope,
				}).environmentKeySha256;
				const batchSuffix = priorityBatches.length > 1 ? ` 批次 ${batchIdx + 1}/${priorityBatches.length}` : "";
				const batchResult = await runVitestBatchWithJsonCapture({
					label: `${project}（优先复测上轮失败 ${subFiles.length} 文件${batchSuffix}）`,
					project,
					files: subFiles,
					isFullProject: false,
					repoRoot,
					expectedCleanTreeFingerprint,
					expectedEnvironmentKeySha256: expectedCanaryEnvironmentKey,
				});
				executedFilesCount += subFiles.length;
				combinedRootStdout += batchResult.stdout;
				combinedRootStderr += batchResult.stderr;
				const integrity = await recordBatchIntoLedger(
					project,
					subFiles,
					batchResult,
					beforeBatchSnapshot,
					beforeBatchEnvKey,
				);
				if (integrity.abortedBySignal || integrity.effectiveExitCode !== 0 || failedInThisRound.size > 0) {
					await appendRoundSummaryAndSave(false);
					process.stderr.write(
						`[check:full:incremental] ✗ 上轮失败集仍有未通过或中止文件，快速终止以节省时间（账本已保存断点：${ledgerPath}）\n`,
					);
					return integrity.effectiveExitCode || 1;
				}
			}
		}

		// 3. Web UI 全量测试（干净树命中 web-ui-subtree 共享收据时 0 秒复用；前后树与依赖环境一致才签发收据）
		if (!opts.skipWeb) {
			let reusedWebReceiptPath: string | null = null;
			if (currentSnapshot.isClean) {
				const match = await lookupLatestPassedSharedValidationReceiptAcrossScopes({
					repositoryPath: repoRoot,
					commitRef: currentSnapshot.commitSha,
					subtreeScopes: ["web-ui-subtree", "full-tree"],
					suiteScope: "web:test",
				});
				reusedWebReceiptPath = match?.match.receiptPath ?? null;
			}
			if (reusedWebReceiptPath) {
				process.stdout.write(
					`[check:full:incremental] ✓ web:test 命中 web-ui-subtree 共享收据 0s 复用：${reusedWebReceiptPath}\n`,
				);
			} else {
				const beforeWebEnv = computeValidationRuntimeEnvironment(repoRoot, { dependencyScope: "web" });
				const webStartedAt = new Date().toISOString();
				const webResult = await runCommandStreaming("web:test:full", "npm", ["run", "web:test:full"], repoRoot);
				const webConcludedAt = new Date().toISOString();
				const afterWebSnapshot = captureIncrementalCandidateSnapshot(repoRoot);
				const afterWebEnv = computeValidationRuntimeEnvironment(repoRoot, { dependencyScope: "web" });
				const treeAndEnvStableForWeb =
					currentSnapshot.isClean &&
					afterWebSnapshot.isClean &&
					afterWebSnapshot.commitSha === currentSnapshot.commitSha &&
					afterWebSnapshot.treeOid === currentSnapshot.treeOid &&
					afterWebSnapshot.worktreeFingerprintSha256 === currentSnapshot.worktreeFingerprintSha256 &&
					afterWebEnv.environmentKeySha256 === beforeWebEnv.environmentKeySha256;
				if (treeAndEnvStableForWeb) {
					try {
						await recordSharedValidationReceipt({
							repositoryPath: repoRoot,
							commitRef: currentSnapshot.commitSha,
							subtreeScope: "web-ui-subtree",
							suiteScope: "web:test",
							argv: ["npm", "run", "web:test:full"],
							status: webResult.exitCode === 0 ? "passed" : "failed",
							exitCode: webResult.exitCode,
							stdoutContent: webResult.stdout,
							stderrContent: webResult.stderr,
							startedAtIso: webStartedAt,
							concludedAtIso: webConcludedAt,
							producerKind: "incremental-ledger",
							producerRunId: ledgerId,
							expectedEnvironmentKeySha256: beforeWebEnv.environmentKeySha256,
						});
					} catch (receiptError) {
						process.stderr.write(
							`[check:full:incremental] 警告：web:test 共享收据签发跳过（${receiptError instanceof Error ? receiptError.message : String(receiptError)}）\n`,
						);
					}
				} else if (currentSnapshot.isClean) {
					process.stderr.write(
						"[check:full:incremental] 警告：web:test 运行期间工作树或依赖环境发生变化，跳过共享收据签发。\n",
					);
				}
				if (webResult.exitCode !== 0) {
					await appendRoundSummaryAndSave(false);
					return webResult.exitCode;
				}
			}
		}

		// 4. 运行剩余失活或未执行根测试文件（慢速集成套件按确定性子批次落盘，锁死 heavy-test + normal + 完整 canary）
		for (const project of projects) {
			const remainingFiles = plan.remainingFilesToRunByProject[project];
			if (remainingFiles.length === 0) continue;
			const subBatches = splitFilesIntoDeterministicSubBatches(project, remainingFiles);
			const isSingleFullProjectBatch =
				subBatches.length === 1 && remainingFiles.length === allTestFilesByProject[project].length;
			for (let batchIdx = 0; batchIdx < subBatches.length; batchIdx++) {
				const subFiles = subBatches[batchIdx];
				if (!subFiles || subFiles.length === 0) continue;
				const beforeBatchSnapshot = captureIncrementalCandidateSnapshot(repoRoot);
				const beforeBatchEnvKey = computeValidationRuntimeEnvironment(repoRoot, {
					dependencyScope: rootDependencyScope,
				}).environmentKeySha256;
				const batchLabel =
					subBatches.length > 1
						? `${project}（子批次 ${batchIdx + 1}/${subBatches.length}，${subFiles.length}/${remainingFiles.length} 文件）`
						: `${project}（${isSingleFullProjectBatch ? "全量" : "增量"} ${subFiles.length} 文件）`;
				const batchResult = await runVitestBatchWithJsonCapture({
					label: batchLabel,
					project,
					files: subFiles,
					isFullProject: isSingleFullProjectBatch,
					repoRoot,
					expectedCleanTreeFingerprint,
					expectedEnvironmentKeySha256: expectedCanaryEnvironmentKey,
				});
				executedFilesCount += subFiles.length;
				combinedRootStdout += batchResult.stdout;
				combinedRootStderr += batchResult.stderr;
				const integrity = await recordBatchIntoLedger(
					project,
					subFiles,
					batchResult,
					beforeBatchSnapshot,
					beforeBatchEnvKey,
				);
				if (integrity.abortedBySignal || integrity.effectiveExitCode !== 0 || failedInThisRound.size > 0) {
					await appendRoundSummaryAndSave(false);
					process.stderr.write(
						`[check:full:incremental] ✗ ${project} ${integrity.abortedBySignal ? "子批次被中断" : "存在失败"}，已将此前已完成进度落盘（下次修复/重跑直接接续：${ledgerPath}）\n`,
					);
					return integrity.effectiveExitCode || 1;
				}
			}
		}

		await appendRoundSummaryAndSave(true);
		const roundConcludedAtIso = activeLedger.updatedAtIso;

		// 仅在前后树与依赖环境均稳定、干净、非空测试集且直通全量（0 结转）时签发标准整树共享收据
		const afterRootSnapshot = captureIncrementalCandidateSnapshot(repoRoot);
		const afterRootEnv = computeValidationRuntimeEnvironment(repoRoot, { dependencyScope: rootDependencyScope });
		const rootReceiptSafety = evaluateSharedValidationReceiptSafetyGate({
			suiteScope: "root-tests",
			repositoryPath: repoRoot,
		});
		const treeAndEnvStableForRoot =
			rootReceiptSafety.allowed &&
			currentSnapshot.isClean &&
			afterRootSnapshot.isClean &&
			afterRootSnapshot.commitSha === currentSnapshot.commitSha &&
			afterRootSnapshot.treeOid === currentSnapshot.treeOid &&
			afterRootSnapshot.worktreeFingerprintSha256 === currentSnapshot.worktreeFingerprintSha256 &&
			afterRootEnv.environmentKeySha256 === runtimeEnv.environmentKeySha256;
		if (
			treeAndEnvStableForRoot &&
			!anySubBatchAbortedOrInvalidated &&
			plan.coverageMode === "direct-full-tree" &&
			plan.totalLiveFiles > 0 &&
			executedFilesCount === plan.totalLiveFiles &&
			failedInThisRound.size === 0
		) {
			try {
				const receipt = await recordSharedValidationReceipt({
					repositoryPath: repoRoot,
					commitRef: currentSnapshot.commitSha,
					subtreeScope: "full-tree",
					suiteScope: "root-tests",
					argv: ["npm", "run", "test"],
					status: "passed",
					exitCode: 0,
					stdoutContent: combinedRootStdout,
					stderrContent: combinedRootStderr,
					startedAtIso: roundStartedAtIso,
					concludedAtIso: roundConcludedAtIso,
					producerKind: "incremental-ledger",
					producerRunId: ledgerId,
					expectedEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
				});
				process.stdout.write(`[check:full:incremental] ✓ 已签发整树共享验证收据：${receipt.receiptPath}\n`);
			} catch (receiptError) {
				process.stderr.write(
					`[check:full:incremental] 警告：整树共享收据签发跳过（${receiptError instanceof Error ? receiptError.message : String(receiptError)}）\n`,
				);
			}
		} else if (currentSnapshot.isClean && plan.coverageMode === "direct-full-tree" && !treeAndEnvStableForRoot) {
			process.stderr.write(
				"[check:full:incremental] 警告：根测试运行期间工作树或依赖环境发生变化，跳过整树共享收据签发。\n",
			);
		}

		process.stdout.write(
			`\n[check:full:incremental] 全部通过 | 覆盖口径=${plan.coverageMode} | 本轮实跑=${executedFilesCount} | 结转通过=${plan.carriedOverPassedFiles.length} | 账本=${ledgerPath}\n`,
		);
		return 0;
	} finally {
		await ledgerLock.release();
	}
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFilePath)) {
	void runIncrementalFullCheckCli(process.argv.slice(2))
		.then((exitCode) => {
			if (exitCode !== 0) {
				process.exit(exitCode);
			}
		})
		.catch((error: unknown) => {
			process.stderr.write(
				`[check:full:incremental] 失败：${error instanceof Error ? error.message : String(error)}\n`,
			);
			process.exit(1);
		});
}
