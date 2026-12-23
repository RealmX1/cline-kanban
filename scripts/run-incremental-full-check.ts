import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import {
	canContinueAfterFailure,
	captureHandbackSegment,
	type HandbackCoverage,
} from "../src/mainline-test-train/handback-evidence";
import { artifactExists, readArtifact } from "../src/mainline-test-train/handback-operation";
import {
	acquireIncrementalFullSuiteLedgerLock,
	applyIncrementalBatchOutcomeToLedger,
	archiveIncrementalLedgerRounds,
	captureIncrementalCandidateSnapshot,
	computeChangedFilesBetweenIncrementalSnapshots,
	evictInvalidatedFilesBeforeIncrementalRound,
	INCREMENTAL_LEDGER_MAX_ACTIVE_ROUND_HISTORY,
	INCREMENTAL_LEDGER_SCHEMA_VERSION,
	type IncrementalCandidateSnapshot,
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
	capturePackagedCliSnapshot,
	computeValidationRuntimeEnvironment,
	evaluateSharedValidationReceiptSafetyGate,
	hasExistingReceiptBucketForRepository,
	hasPackagedDistributionArtifact,
	isSharedValidationReceiptsEnabled,
	lookupLatestConclusiveSharedValidationReceipt,
	lookupLatestPassedSharedValidationReceiptAcrossScopes,
	recordSharedValidationReceipt,
	resolveDependencyScopeForSuite,
	resolveGitCommonDirectory,
	resolveSharedValidationReceiptStoreRoot,
	rootTestExecutionEnvironment,
	SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR,
	verifySharedValidationReceiptFile,
} from "../src/validation-cache/shared-validation-receipt-store";
import {
	createTemporaryValidationWorktree,
	resolveValidationDependencySource,
} from "../src/validation-cache/validation-worktree";
import { selectAffectedIntegrationTests } from "../test/affected-integration-test-mapping";
import {
	CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR,
	CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR,
	CANARY_OUTCOME_FILE_ENV_VAR,
	CANARY_PACKAGED_TEST_ENV_VAR,
	captureInvokingRepositoryEvidenceSnapshot,
	compareInvokingRepositoryEvidenceSnapshots,
	formatCleanTreeBaselineFingerprint,
} from "../test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary";
import {
	DEVELOPMENT_REPORT_ENV,
	FAILURE_OBSERVATION_ENV,
	observationDirectory,
	recordValidationInterruption,
	unavailableValidationTool,
	writeValidationObservation,
} from "../test/output-mode/development-validation-reporter";
import {
	DIST_TRIGGERED_RUNTIME_TEST,
	RUNTIME_INTEGRATION_SERIAL_FILES,
} from "../test/runtime-integration-serial-files";
import {
	type CanaryStructuredOutcome,
	evaluateFullTestSuiteExecutionGuard,
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	isRvfReviewerSession,
	readCanaryStructuredOutcome,
} from "../test/utilities/host-test-resource-concurrency-gate";
import { buildRootReverseImportIndex } from "./run-affected-checks";

const SERIAL_SET = new Set<string>(RUNTIME_INTEGRATION_SERIAL_FILES);

interface CliOptions {
	directRoot: boolean;
	ledgerId: string | null;
	reset: boolean;
	dryRun: boolean;
	skipStatic: boolean;
	skipWeb: boolean;
}

function parseCliOptions(argv: readonly string[]): CliOptions {
	const opts: CliOptions = {
		directRoot: false,
		ledgerId: null,
		reset: false,
		dryRun: false,
		skipStatic: false,
		skipWeb: false,
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (!arg) continue;
		if (arg === "--direct-root") {
			if (argv.length !== 1) throw new Error("普通根套件入口不能附加断点参数");
			opts.directRoot = true;
			opts.skipStatic = true;
			opts.skipWeb = true;
		} else if (arg === "--reset") {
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

export function collectAllRootTestFilesByProject(repoRoot: string): Record<IncrementalTestProject, string[]> {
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

function verifyIsolatedRootCandidate(options: {
	repoRoot: string;
	path: string;
	currentSnapshot: IncrementalCandidateSnapshot;
	allTestFilesByProject: Record<IncrementalTestProject, string[]>;
	environmentKey: string;
}) {
	const { repoRoot, path, currentSnapshot, allTestFilesByProject, environmentKey } = options;
	const safety = evaluateSharedValidationReceiptSafetyGate({
		suiteScope: "root-tests",
		repositoryPath: path,
		env: rootTestExecutionEnvironment(),
	});
	if (!safety.allowed) throw new Error(safety.reason ?? "unsafe_environment");
	const candidate = captureCleanCandidateTreeSnapshot(path);
	const original = captureCleanCandidateTreeSnapshot(repoRoot);
	if (
		candidate.commitSha !== currentSnapshot.commitSha ||
		candidate.treeOid !== currentSnapshot.treeOid ||
		formatCleanTreeBaselineFingerprint(candidate) !== formatCleanTreeBaselineFingerprint(original)
	) {
		throw new Error("candidate_mismatch");
	}
	const environment = computeValidationRuntimeEnvironment(path, {
		dependencyScope: resolveDependencyScopeForSuite("root-tests"),
	});
	if (environment.environmentKeySha256 !== environmentKey) throw new Error("dependency_environment_mismatch");
	// 原工作树可能含被 Git 忽略的额外测试文件，不能凭干净状态假定两份清单相同。
	if (JSON.stringify(collectAllRootTestFilesByProject(path)) !== JSON.stringify(allTestFilesByProject)) {
		throw new Error("test_file_set_mismatch");
	}
	return candidate;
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
			reason: `子批次执行前后${options.snapshotDriftedFromRoundBaseline ? "候选工作树或打包状态" : "依赖环境指纹"}相对本轮基准发生漂移，拒绝采信该批通过结果`,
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
	requirePackagedTest: boolean,
): {
	ok: boolean;
	reportIndicatesFailure: boolean;
	hasFailedAssertion?: boolean;
	assertionSets?: Map<string, string>;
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
			testResults?: Array<{ assertionResults?: Array<{ fullName?: string; status: string }> }>;
		};
		const results = parseVitestJsonTestFileResults(rawText, repoRoot);
		const reportIndicatesFailure =
			parsedJson.success === false ||
			(typeof parsedJson.numFailedTestSuites === "number" && parsedJson.numFailedTestSuites > 0) ||
			(typeof parsedJson.numFailedTests === "number" && parsedJson.numFailedTests > 0) ||
			results.some((item) => item.status !== "passed");
		const assertions = parsedJson.testResults?.[0]?.assertionResults;
		// Vitest 将只有 skip 的文件也报告为 passed，补测必须有该文件的实际通过断言。
		if (
			requirePackagedTest &&
			!reportIndicatesFailure &&
			!(
				results.length === 1 &&
				results[0]?.testFile === DIST_TRIGGERED_RUNTIME_TEST &&
				parsedJson.testResults?.length === 1 &&
				assertions?.length &&
				assertions.every((assertion) => assertion.status === "passed")
			)
		) {
			process.stderr.write("[check:full:incremental] 打包态补测缺少实际通过的断言，拒绝采信。\n");
			return { ok: true, reportIndicatesFailure: true, results };
		}
		const hasFailedAssertion =
			parsedJson.success === false &&
			parsedJson.testResults?.some((file) =>
				file.assertionResults?.some((assertion) => assertion.status === "failed"),
			);
		// 按实际执行的断言全名（含重名次数）匹配同树重跑。只看文件状态无法识别 skip、筛选或缺断言。
		const assertionSets = new Map<string, string>();
		if (parsedJson.testResults?.length === results.length) {
			for (const [index, result] of results.entries()) {
				const cases = parsedJson.testResults[index].assertionResults ?? [];
				const active = cases.filter((item) => item.status === "passed" || item.status === "failed");
				if (
					!active.length ||
					active.some((item) => !item.fullName) ||
					(result.status === "failed") !== active.some((item) => item.status === "failed")
				)
					continue;
				const names = active.map((item) => item.fullName).sort();
				assertionSets.set(result.testFile, createHash("sha256").update(JSON.stringify(names)).digest("hex"));
			}
		}
		return { ok: true, reportIndicatesFailure, results, hasFailedAssertion, assertionSets };
	} catch {
		return { ok: false, reportIndicatesFailure: true, results: [] };
	}
}

interface IncrementalInterruption {
	failureDirectory?: string;
	signal?: NodeJS.Signals | null;
	toolUnavailable?: boolean;
	failed?: boolean;
}

// npm 进程正常拉起不等于它包装的 tsc、Biome 或 Web 套件已经启动。只读该子阶段独占目录，
// 避免一次子进程的原始退出码脱离整轮结论进入交回记录。
function collectStageInterruption(directory: string, exitCode: number, observation: IncrementalInterruption) {
	try {
		if (artifactExists(join(directory, "assertion-failed.json"))) {
			observation.failed = true;
			writeValidationObservation(observation.failureDirectory, "assertion-failed.json", { failed: true });
			return;
		}
		if (exitCode === 0) return;
		const signal = exitCode === 130 ? "SIGINT" : exitCode === 143 ? "SIGTERM" : undefined;
		const path = join(directory, signal ? "interrupted.json" : "not-started.json");
		if (!artifactExists(path)) return;
		const proof = readArtifact(path, undefined, 256);
		if (signal && isDeepStrictEqual(proof, { signal, exitCode })) observation.signal = signal;
		if (!signal && isDeepStrictEqual(proof, { reason: "tool_unavailable" })) observation.toolUnavailable = true;
	} catch {
		observation.failed = true;
	} finally {
		try {
			rmSync(directory, { recursive: true, force: true });
		} catch {
			process.stderr.write("[check:full:incremental] 无法清理本阶段临时观察目录。\n");
		}
	}
}

export async function runCommandStreaming(
	cancellation: AbortSignal,
	label: string,
	command: string,
	args: readonly string[],
	cwd: string,
	envOverrides?: NodeJS.ProcessEnv,
	observation?: IncrementalInterruption,
): Promise<{ exitCode: number; signal: NodeJS.Signals | null; stdout: string; stderr: string; durationMs: number }> {
	cancellation.throwIfAborted();
	process.stdout.write(`\n[check:full:incremental] ▶ ${label}\n`);
	const startedAt = Date.now();
	return await new Promise((resolvePromise, rejectPromise) => {
		let stdout = "";
		let stderr = "";
		let stage: string | undefined;
		if (observation?.failureDirectory && command === "npm") {
			try {
				stage = mkdtempSync(join(realpathSync(tmpdir()), "kanban-check-task-"));
			} catch {
				// 旁证不可写不能改变验证的真实退出码。
			}
		}
		const child = spawn(command, args, {
			cwd,
			env: {
				...rootTestExecutionEnvironment(),
				[SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR]: "off",
				...envOverrides,
				// 多阶段命令只由最外层记录中断。子阶段只可立即记录已经观察到的断言失败。
				CLINE_HANDBACK_OBSERVATION: stage,
				[DEVELOPMENT_REPORT_ENV]: undefined,
				[FAILURE_OBSERVATION_ENV]: observation?.failureDirectory,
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
		// 交回因基线变化取消时，让 canary 先回收测试进程，再由外层 finally 移除本轮工作树。
		const forward = () => {
			if (child.exitCode === null && child.signalCode === null) child.kill(cancellation.reason);
		};
		cancellation.addEventListener("abort", forward, { once: true });
		child.on("error", (error) => {
			if (observation && !child.pid && unavailableValidationTool(error)) observation.toolUnavailable = true;
			rejectPromise(error);
		});
		child.on("close", (code, signal) => {
			cancellation.removeEventListener("abort", forward);
			const interrupted = cancellation.reason ?? signal;
			const exitCode = interrupted === "SIGINT" ? 130 : interrupted ? 143 : (code ?? 0);
			if (stage && observation) collectStageInterruption(stage, exitCode, observation);
			if (observation && interrupted) {
				observation.signal = interrupted;
				// 收到取消请求时子进程可能已经正常结束并报告失败，不能让信号覆盖该结论。
				if (code && code !== exitCode) observation.failed = true;
			}
			const durationMs = Date.now() - startedAt;
			resolvePromise({
				exitCode,
				signal: interrupted,
				stdout,
				stderr,
				durationMs,
			});
		});
	});
}

async function runVitestBatchWithJsonCapture(options: {
	testIdentity: NodeJS.ProcessEnv;
	coverage?: HandbackCoverage;
	observation: IncrementalInterruption;
	cancellation: AbortSignal;
	label: string;
	project: IncrementalTestProject;
	files: readonly string[];
	isFullProject: boolean;
	requirePackagedTest?: boolean;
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
	hasFailedAssertion: boolean;
	assertionSets?: Map<string, string>;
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
			...(options.observation.failureDirectory
				? [`--reporter=${join(options.repoRoot, "test/output-mode/development-validation-reporter.ts")}`]
				: []),
			`--outputFile=${jsonReportPath}`,
			...(options.isFullProject ? [] : options.files),
		];
		const batchEnv = buildIncrementalSubBatchInvocationEnv({
			canaryOutcomePath,
			expectedCleanTreeFingerprint: options.expectedCleanTreeFingerprint,
			expectedEnvironmentKeySha256: options.expectedEnvironmentKeySha256,
		});
		Object.assign(batchEnv, options.testIdentity, {
			KANBAN_TEST_STAGE: options.requirePackagedTest ? "packaged" : options.project,
		});
		if (options.requirePackagedTest) batchEnv[CANARY_PACKAGED_TEST_ENV_VAR] = DIST_TRIGGERED_RUNTIME_TEST;
		const execute = (reporter?: string, env?: NodeJS.ProcessEnv) =>
			runCommandStreaming(
				options.cancellation,
				options.label,
				process.execPath,
				reporter ? [...args, reporter] : args,
				options.repoRoot,
				{ ...batchEnv, ...env },
				options.observation,
			);
		const observed = options.coverage
			? await captureHandbackSegment(
					options.repoRoot,
					options.requirePackagedTest ? "packaged" : options.project,
					[...options.files],
					execute,
				)
			: null;
		if (observed) options.coverage?.segments.push(observed.segment);
		const result = observed?.result ?? (await execute());
		const structuredOutcome = readCanaryStructuredOutcome(canaryOutcomePath);
		const parsedReport = parseVitestJsonReportForSubBatch(
			jsonReportPath,
			options.repoRoot,
			Boolean(options.requirePackagedTest),
		);
		return {
			...result,
			structuredOutcome,
			vitestJsonParsedOk: parsedReport.ok,
			vitestJsonReportIndicatesFailure: parsedReport.reportIndicatesFailure,
			hasFailedAssertion: parsedReport.hasFailedAssertion === true,
			assertionSets: parsedReport.assertionSets,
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

export async function runIncrementalFullCheckCli(
	argv: readonly string[] = process.argv.slice(2),
	coverage?: HandbackCoverage,
): Promise<number> {
	const directory = coverage ? undefined : observationDirectory(process.env.CLINE_HANDBACK_OBSERVATION);
	const observation: IncrementalInterruption = {
		failureDirectory: directory ?? observationDirectory(process.env[FAILURE_OBSERVATION_ENV]),
	};
	let exitCode = 1;
	try {
		exitCode = await runIncrementalRound(argv, coverage, observation);
		return exitCode;
	} finally {
		if (directory) recordValidationInterruption(directory, { ...observation, exitCode });
	}
}

async function runIncrementalRound(
	argv: readonly string[],
	coverage: HandbackCoverage | undefined,
	observation: IncrementalInterruption,
): Promise<number> {
	if (isRvfReviewerSession(process.env)) {
		process.stderr.write(
			"[check:full:incremental] 已拦截：当前处于简化 RVF 审核席（KANBAN_RVF_REVIEWER_SESSION=1），硬禁止运行全量或断点全量套件。请仅运行与改动直接相关的局部/单文件测试。\n",
		);
		return 2;
	}

	const repoRoot = resolve(process.cwd());
	const opts = parseCliOptions(argv);
	if (opts.directRoot) {
		const guard = evaluateFullTestSuiteExecutionGuard({ target: "root-vitest", args: ["run"] });
		if (!guard.allowed) {
			if (guard.message) process.stderr.write(`${guard.message}\n`);
			return 2;
		}
	}
	const defaultLedgerId = `worktree-${createHash("sha1").update(repoRoot).digest("hex").slice(0, 12)}`;
	const testIdentity = {
		KANBAN_FULL_TEST_RUN_ID: randomUUID(),
		KANBAN_FULL_TEST_STARTED_AT: String(Date.now()),
		KANBAN_INCREMENTAL_FULL_SUITE: opts.directRoot ? "0" : "1",
	};
	const ledgerId = opts.directRoot ? "manual-check" : (opts.ledgerId ?? defaultLedgerId);
	if (coverage && (opts.reset || opts.skipStatic || opts.dryRun)) throw new Error("交回采证必须执行完整静态检查");
	const ledgerPath = resolveIncrementalLedgerFilePath({ ledgerId });

	// 全程持有账本内核互斥锁，串行化 --reset、读取、规划与每次写回，防并发进程覆盖断点与失败记录
	const ledgerLock = opts.directRoot ? null : await acquireIncrementalFullSuiteLedgerLock(ledgerPath);
	if (ledgerLock && !ledgerLock.acquired) {
		process.stderr.write(
			`[check:full:incremental] 同一断点账本（${ledgerId}）正在被另一进程占用，请等待其完成或使用不同的 --ledger 名称。\n`,
		);
		return 1;
	}

	let isolated: ReturnType<typeof createTemporaryValidationWorktree> | undefined;
	// 整轮监听，避免建树、切换批次及写账本期间收到信号而跳过 finally。
	const controller = new AbortController();
	let saveInterruptedRound: (() => Promise<void>) | undefined;
	const cancel = (signal: NodeJS.Signals) => {
		if (controller.signal.aborted) return;
		observation.signal = signal;
		process.stderr.write(`[check:full:incremental] 收到 ${signal}，中止本轮验证。\n`);
		controller.abort(signal);
	};
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	try {
		if (opts.reset) {
			await resetIncrementalFullSuiteLedger(ledgerPath);
			process.stdout.write(`[check:full:incremental] 已重置断点账本：${ledgerPath}\n`);
		}

		const gitCommonDirectory = resolveGitCommonDirectory(repoRoot);
		const rootDependencyScope = resolveDependencyScopeForSuite("root-tests");
		const runtimeEnv = computeValidationRuntimeEnvironment(repoRoot, { dependencyScope: rootDependencyScope });
		const currentSnapshot = captureIncrementalCandidateSnapshot(repoRoot);
		const previousLedger = opts.directRoot ? null : await readIncrementalFullSuiteLedger(ledgerPath);
		const allTestFilesByProject = collectAllRootTestFilesByProject(repoRoot);
		if (coverage) {
			coverage.rootFiles = Object.values(allTestFilesByProject).flat().sort();
			// 采证只使用独立的新账本，不能拿上轮通过或子树缓存代填本轮逐文件实绩。
			if (previousLedger || !currentSnapshot.isClean || !opts.ledgerId)
				throw new Error("交回采证要求干净候选和独占的新账本");
		}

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

		const reverseDependenciesByTarget =
			effectivePreviousLedger && sameRepoAndWorktree
				? buildRootReverseImportIndex(repoRoot).reverseDependenciesByTarget
				: new Map<string, readonly string[]>();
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
			reverseDependenciesByTarget,
			affectedIntegrationSelector: (changedFiles) =>
				selectAffectedIntegrationTests({
					changedFiles,
					allIntegrationTestFiles: allIntegrationFiles,
					maxSelectedFiles: allIntegrationFiles.length,
				}).selectedFiles,
		});

		const entry = opts.directRoot ? "[check:full] 普通根套件" : `[check:full:incremental] 账本=${ledgerId}`;
		process.stdout.write(
			`${entry} | 平台=${runtimeEnv.platformKey} | 模式=${plan.mode} | 覆盖口径=${plan.coverageMode}\n` +
				`  待运行=${plan.totalFilesToExecute}/${plan.totalLiveFiles} | 可结转已通过=${plan.carriedOverPassedFiles.length}\n` +
				(plan.invalidationReason ? `  说明=${plan.invalidationReason}\n` : ""),
		);

		if (opts.dryRun) {
			process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
			return 0;
		}
		if (opts.directRoot && !plan.totalLiveFiles) {
			process.stderr.write("[check:full] 未发现根测试，拒绝签发收据。\n");
			return 2;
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
		const persistLedger = async () => {
			if (!opts.directRoot) await writeIncrementalFullSuiteLedger(ledgerPath, activeLedger);
		};
		const rootEnv = rootTestExecutionEnvironment();
		const initialSafety = evaluateSharedValidationReceiptSafetyGate({
			suiteScope: "root-tests",
			repositoryPath: repoRoot,
			env: rootEnv,
		});
		const baselineHasPackagedArtifact = hasPackagedDistributionArtifact(repoRoot);
		const carriedDefaultPackagedFile = plan.carriedOverPassedFiles.includes(DIST_TRIGGERED_RUNTIME_TEST);
		const mayCarryPackagedCli = carriedDefaultPackagedFile && initialSafety.reason === "packaged_dist_present";
		const hasCurrentPackagedProof = () =>
			!!activeLedger.packagedCliSha256 &&
			capturePackagedCliSnapshot(repoRoot)?.sha256 === activeLedger.packagedCliSha256;
		if (!mayCarryPackagedCli || !hasCurrentPackagedProof()) delete activeLedger.packagedCliSha256;
		await persistLedger();

		// 1. 静态检查（始终刷新，轻量快速；若 --skip-static 且本轮有根测试待执行，仍先执行 1 次 test:policy）
		let policyChecked = false;
		const ensureRootPolicy = async () => {
			if (policyChecked) return 0;
			const policyResult = await runCommandStreaming(
				controller.signal,
				"test:policy",
				"npm",
				["run", "test:policy"],
				repoRoot,
				undefined,
				observation,
			);
			policyChecked = policyResult.exitCode === 0;
			return policyResult.exitCode;
		};
		if (!opts.skipStatic) {
			for (const [label, cmdArgs] of [
				["lint", ["run", "lint"]],
				["typecheck", ["run", "typecheck"]],
				["web:typecheck", ["run", "web:typecheck"]],
				["test:policy", ["run", "test:policy"]],
			] as const) {
				// 同一冻结计划下只补中断分段，保留本次进入 canary 前的仓库安全检查。
				if (label !== "test:policy" && coverage?.completed && coverage.completedStatic?.has(label)) continue;
				const staticResult = await runCommandStreaming(
					controller.signal,
					label,
					"npm",
					cmdArgs,
					repoRoot,
					undefined,
					observation,
				);
				coverage?.segments.push({
					name: label,
					exitCode: staticResult.exitCode,
					signal: staticResult.signal,
					files: [],
				});
				if (staticResult.exitCode !== 0) {
					return staticResult.exitCode;
				}
			}
			policyChecked = true;
		} else if (plan.totalFilesToExecute > 0) {
			const status = await ensureRootPolicy();
			if (status) return status;
		}

		controller.signal.throwIfAborted();
		if (opts.directRoot && !baselineHasPackagedArtifact) {
			process.stderr.write("[check:full] 入口选择后原树打包产物消失，无法确认打包态覆盖。\n");
			return 2;
		}
		// 普通全量与无 dist 的三段入口保持相同的跨段 canary，即使各段在隔离树运行也检查原树。
		const invokingBaseline = opts.directRoot ? captureInvokingRepositoryEvidenceSnapshot(repoRoot) : null;
		// 原工作树持有账本，隔离树只执行默认根套件。两处均须持续匹配同一轮候选和依赖。
		const checkBaseline = (path: string) => {
			const snapshot = captureIncrementalCandidateSnapshot(path);
			const env = computeValidationRuntimeEnvironment(path, { dependencyScope: rootDependencyScope });
			return {
				snapshotDrifted:
					snapshot.commitSha !== currentSnapshot.commitSha ||
					snapshot.treeOid !== currentSnapshot.treeOid ||
					snapshot.worktreeFingerprintSha256 !== currentSnapshot.worktreeFingerprintSha256 ||
					hasPackagedDistributionArtifact(path) !== (path === repoRoot && baselineHasPackagedArtifact),
				dependencyDrifted: env.environmentKeySha256 !== runtimeEnv.environmentKeySha256,
			};
		};
		const checkRound = () => {
			const checks = [checkBaseline(repoRoot)];
			if (isolated) checks.push(checkBaseline(isolated.path));
			const originalChanged = invokingBaseline
				? compareInvokingRepositoryEvidenceSnapshots(
						invokingBaseline,
						captureInvokingRepositoryEvidenceSnapshot(repoRoot),
					).length > 0
				: false;
			return {
				snapshotDrifted: originalChanged || checks.some((check) => check.snapshotDrifted),
				dependencyDrifted: checks.some((check) => check.dependencyDrifted),
			};
		};
		const afterStatic = checkRound();
		if (afterStatic.snapshotDrifted || afterStatic.dependencyDrifted) {
			if (coverage) {
				coverage.segments.push({ name: "drift", exitCode: 2, signal: null, files: null });
				return 2;
			}
			process.stderr.write(
				`[check:full:incremental] 静态检查期间${afterStatic.snapshotDrifted ? "候选工作树" : "依赖环境"}发生漂移，终止验证。\n`,
			);
			return 1;
		}

		let receiptBlocker = initialSafety.reason;
		if (!isSharedValidationReceiptsEnabled()) receiptBlocker = "shared_receipts_disabled";
		else if (!currentSnapshot.isClean) receiptBlocker = "dirty_worktree";
		else if (plan.coverageMode !== "direct-full-tree") receiptBlocker = plan.coverageMode;
		else if (plan.totalLiveFiles === 0) receiptBlocker = "empty_test_set";

		let cleanBaseline =
			currentSnapshot.isClean && !baselineHasPackagedArtifact
				? captureCleanCandidateTreeSnapshot(repoRoot, currentSnapshot.commitSha)
				: null;
		if (coverage && initialSafety.reason && initialSafety.reason !== "packaged_dist_present") {
			coverage.segments.push({ name: "unsafe_environment", exitCode: 2, signal: null, files: null });
			return 2;
		}
		const canReadRootReceipt =
			!coverage &&
			!opts.reset &&
			currentSnapshot.isClean &&
			isSharedValidationReceiptsEnabled(rootEnv) &&
			(initialSafety.allowed || initialSafety.reason === "packaged_dist_present");
		const canReuseRoot =
			canReadRootReceipt &&
			plan.totalFilesToExecute > 0 &&
			hasExistingReceiptBucketForRepository({ repositoryPath: repoRoot, suiteScope: "root-tests", env: rootEnv });
		const previousFailure =
			activeLedger.rootFailure?.treeOid === currentSnapshot.treeOid ? activeLedger.rootFailure : undefined;
		// 修复后的当前候选可能刚由另一入口直通验证。复合账本只读该严格收据，仍不得签发。
		const reuseOnlyIsolation =
			canReuseRoot && baselineHasPackagedArtifact && plan.coverageMode !== "direct-full-tree";
		if (
			receiptBlocker === "packaged_dist_present" ||
			(coverage && baselineHasPackagedArtifact) ||
			reuseOnlyIsolation
		) {
			// 同步 Git 操作会阻塞信号回调，建树与校验清单前各让出一次事件循环。
			await setImmediate();
			controller.signal.throwIfAborted();
			try {
				// 主仓可能处于不同提交，只预检安装元数据。建树后再比较包含候选 lockfile 的完整指纹。
				const source = coverage ? repoRoot : resolveValidationDependencySource(repoRoot, gitCommonDirectory);
				if (source !== repoRoot) {
					const installed = computeValidationRuntimeEnvironment(source, { dependencyScope: rootDependencyScope });
					if (
						installed.installedRootDependencyMetadataSha256 !==
							runtimeEnv.installedRootDependencyMetadataSha256 ||
						installed.installedWebDependencyMetadataSha256 !== runtimeEnv.installedWebDependencyMetadataSha256
					)
						throw new Error("dependency_environment_mismatch:installed_metadata");
				}
				isolated = createTemporaryValidationWorktree(
					repoRoot,
					gitCommonDirectory,
					currentSnapshot.commitSha,
					coverage ? "task" : "train",
				);
				await setImmediate();
				controller.signal.throwIfAborted();
				cleanBaseline = verifyIsolatedRootCandidate({
					repoRoot,
					path: isolated.path,
					currentSnapshot,
					allTestFilesByProject,
					environmentKey: runtimeEnv.environmentKeySha256,
				});
				if (!reuseOnlyIsolation) receiptBlocker = null;
			} catch (error) {
				isolated?.remove();
				isolated = undefined;
				await setImmediate();
				controller.signal.throwIfAborted();
				if (coverage) {
					coverage.segments.push({ name: "isolation_failed", exitCode: 2, signal: null, files: null });
					return 2;
				}
				receiptBlocker = `packaged_dist_present，隔离失败，回退原工作树（${error instanceof Error ? error.message : String(error)}）`;
				process.stderr.write(`[check:full:incremental] ${receiptBlocker}\n`);
			}
		}
		const findCurrentRootReceipt = async () => {
			if (!canReuseRoot || !cleanBaseline) return null;
			const match = await lookupLatestPassedSharedValidationReceiptAcrossScopes({
				repositoryPath: isolated?.path ?? repoRoot,
				env: rootEnv,
				subtreeScopes: ["full-tree"],
				suiteScope: "root-tests",
				precomputedEnvironment: runtimeEnv,
				precomputedSnapshot: cleanBaseline,
			});
			controller.signal.throwIfAborted();
			if (!match) return null;
			// 本账本失败可能晚于共享池的通过。只采信失败之后重新开始的严格全量，原记录不改写。
			const started = Date.parse(match.match.receipt.startedAtIso);
			if (
				Object.values(activeLedger.fileRecordsByPath).some(
					(record) => record.status === "failed" && !(started > Date.parse(record.observedAtIso)),
				)
			)
				return null;
			return match.match.receiptPath;
		};
		const maySkipDefaultRoot = (await findCurrentRootReceipt()) !== null;
		if (reuseOnlyIsolation && isolated && !maySkipDefaultRoot && !previousFailure) {
			isolated.remove();
			isolated = undefined;
			cleanBaseline = null;
		}
		if (isolated)
			process.stdout.write("[check:full:incremental] packaged_dist_present，默认根套件使用临时隔离工作树。\n");
		const rootTestsPath = isolated?.path ?? repoRoot;
		const expectedCleanTreeFingerprint = cleanBaseline ? formatCleanTreeBaselineFingerprint(cleanBaseline) : null;

		const projects: IncrementalTestProject[] = [
			"precommit-safe",
			"runtime-integration-parallel",
			"runtime-integration-serial",
		];
		const failedInThisRound = new Set<string>();
		let firstFailure = 0;
		const continueBatch = (integrity: IncrementalSubBatchIntegrityEvaluation) => {
			if (integrity.abortedBySignal || integrity.batchInvalidated) return false;
			if (integrity.effectiveExitCode === 0) return true;
			const segment = coverage?.segments.at(-1);
			if (!segment || !canContinueAfterFailure(segment)) return false;
			firstFailure ||= integrity.effectiveExitCode;
			return true;
		};
		let anySubBatchAbortedOrInvalidated = false;
		let executedFilesCount = 0;
		let combinedRootStdout = "";
		let combinedRootStderr = "";

		const failureRunId = (assertions: Record<string, string>) => {
			const identity = [repoRoot, ledgerId, activeLedger.createdAtIso, Object.entries(assertions).sort()];
			return `${ledgerId}:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
		};
		const writeRootReceipt = async (
			status: "passed" | "failed",
			concludedAtIso: string,
			assertions?: Record<string, string>,
		) => {
			if (coverage || receiptBlocker || !cleanBaseline || plan.coverageMode !== "direct-full-tree") return;
			try {
				const receipt = await recordSharedValidationReceipt({
					repositoryPath: rootTestsPath,
					env: rootEnv,
					expectedCommitSha: currentSnapshot.commitSha,
					expectedTreeOid: currentSnapshot.treeOid,
					expectedContentManifestSha256: cleanBaseline.contentManifestSha256,
					subtreeScope: "full-tree",
					suiteScope: "root-tests",
					argv: ["npm", "run", "test"],
					status,
					exitCode: status === "passed" ? 0 : 1,
					stdoutContent: combinedRootStdout,
					stderrContent: combinedRootStderr,
					startedAtIso: roundStartedAtIso,
					concludedAtIso,
					producerKind: opts.directRoot ? "manual-check" : "incremental-ledger",
					producerRunId: opts.directRoot ? undefined : assertions ? failureRunId(assertions) : ledgerId,
					expectedEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
				});
				if (assertions && !opts.directRoot) {
					activeLedger.rootFailure = {
						treeOid: currentSnapshot.treeOid,
						receiptSha256: receipt.receiptSha256,
						assertions,
					};
				}
				const summary = status === "passed" ? "✓ 已签发整树共享验证收据" : "已记录根套件失败收据";
				process.stdout.write(`[check:full:incremental] ${summary}：${receipt.receiptPath}\n`);
			} catch (receiptError) {
				process.stderr.write(
					`[check:full:incremental] 警告：整树共享收据签发跳过（${receiptError instanceof Error ? receiptError.message : String(receiptError)}）\n`,
				);
			}
		};

		const runRootBatch = async (options: {
			label: string;
			project: IncrementalTestProject;
			files: readonly string[];
			isFullProject: boolean;
			requirePackagedTest?: boolean;
		}): Promise<IncrementalSubBatchIntegrityEvaluation> => {
			const { project, files: expectedFiles, requirePackagedTest } = options;
			const fingerprint =
				requirePackagedTest && !expectedCleanTreeFingerprint && currentSnapshot.isClean
					? formatCleanTreeBaselineFingerprint(
							captureCleanCandidateTreeSnapshot(repoRoot, currentSnapshot.commitSha),
						)
					: expectedCleanTreeFingerprint;
			const before = checkRound();
			const batchResult = await runVitestBatchWithJsonCapture({
				testIdentity,
				coverage,
				observation,
				...options,
				cancellation: controller.signal,
				repoRoot: requirePackagedTest ? repoRoot : rootTestsPath,
				expectedCleanTreeFingerprint: fingerprint,
				expectedEnvironmentKeySha256: fingerprint ? runtimeEnv.environmentKeySha256 : null,
			});
			const outcome = batchResult.structuredOutcome;
			if (batchResult.hasFailedAssertion || outcome?.canaryDrifted) observation.failed = true;
			if (outcome?.toolUnavailable) observation.toolUnavailable = true;
			observation.signal ??= outcome?.originalChildSignal ?? outcome?.forwardedSignal;
			controller.signal.throwIfAborted();
			const after = checkRound();
			const integrity = evaluateIncrementalSubBatchCanaryIntegrity({
				exitCode: batchResult.exitCode,
				signal: batchResult.signal,
				structuredOutcome: batchResult.structuredOutcome,
				requireCleanBaselineMatch: Boolean(fingerprint || requirePackagedTest),
				vitestJsonParsedOk: batchResult.vitestJsonParsedOk,
				vitestJsonReportIndicatesFailure: batchResult.vitestJsonReportIndicatesFailure,
				snapshotDriftedFromRoundBaseline: before.snapshotDrifted || after.snapshotDrifted,
				dependencyEnvDriftedFromRoundBaseline: before.dependencyDrifted || after.dependencyDrifted,
				stdout: batchResult.stdout,
				stderr: batchResult.stderr,
			});
			const packagedCliSha256 = batchResult.structuredOutcome?.packagedCliSha256;
			if (
				!requirePackagedTest &&
				!integrity.batchInvalidated &&
				batchResult.parsedResults.some(({ testFile }) => {
					// 复合轮次也可能出现新的断言失败。保留每个失败文件的原要求，避免再次部分失败时缩减。
					const record = activeLedger.fileRecordsByPath[testFile];
					const sameCandidate = currentSnapshot.isClean
						? record?.verifiedTreeOid === currentSnapshot.treeOid
						: record?.verifiedWorktreeFingerprintSha256 === currentSnapshot.worktreeFingerprintSha256;
					const prior = sameCandidate && record?.status === "failed" ? record.failedAssertionsSha256 : undefined;
					const expected = prior ?? previousFailure?.assertions[testFile];
					return !!expected && expected !== batchResult.assertionSets?.get(testFile);
				})
			) {
				integrity.batchInvalidated = true;
				integrity.effectiveExitCode ||= 1;
				integrity.reason = "同树复测未完整执行上轮失败文件的断言";
			}
			if (requirePackagedTest && !packagedCliSha256 && !integrity.batchInvalidated) {
				integrity.batchInvalidated = true;
				integrity.effectiveExitCode ||= 1;
				integrity.reason = "打包态补测缺少持槽期间的产物摘要";
			}
			const observed = coverage?.segments.at(-1);
			if (
				observed &&
				!integrity.abortedBySignal &&
				(!observed.files ||
					!batchResult.vitestJsonParsedOk ||
					batchResult.vitestJsonReportIndicatesFailure !== (batchResult.exitCode !== 0) ||
					batchResult.structuredOutcome?.originalChildExitCode !== batchResult.exitCode ||
					batchResult.structuredOutcome?.exitCode !== batchResult.exitCode ||
					batchResult.parsedResults.length !== observed.files.length ||
					observed.files.some(
						(f) =>
							!batchResult.parsedResults.some(
								(item) => item.testFile === f.file && item.status === (f.failures.length ? "failed" : "passed"),
							),
					))
			) {
				integrity.batchInvalidated = true;
				integrity.effectiveExitCode ||= 1;
				integrity.reason = [integrity.reason, "交回分段报告与真实运行结果不一致"].filter(Boolean).join("，");
			}
			if (integrity.abortedBySignal || integrity.batchInvalidated) {
				if (observed) observed.files = null;
				anySubBatchAbortedOrInvalidated = true;
				if (integrity.reason) {
					process.stderr.write(`[check:full:incremental] ! ${integrity.reason}\n`);
				}
			}
			// 补测只把确证的失败记入快败集，绝不提供默认套件的 passed、计数或日志。
			if (requirePackagedTest) {
				const [result] = batchResult.parsedResults;
				if (!integrity.effectiveExitCode && packagedCliSha256) {
					activeLedger.packagedCliSha256 = packagedCliSha256;
					if (observed) observed.packagedCliSha256 = packagedCliSha256;
					await persistLedger();
				}
				if (
					integrity.batchInvalidated ||
					batchResult.parsedResults.length !== 1 ||
					result?.testFile !== DIST_TRIGGERED_RUNTIME_TEST ||
					result.status !== "failed"
				)
					return integrity;
			} else {
				executedFilesCount += expectedFiles.length;
				combinedRootStdout += batchResult.stdout;
				combinedRootStderr += batchResult.stderr;
			}
			const applied = applyIncrementalBatchOutcomeToLedger({
				ledger: activeLedger,
				project,
				expectedFiles,
				parsedResults: batchResult.parsedResults,
				assertionSets: requirePackagedTest ? undefined : batchResult.assertionSets,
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
			// 独立全量（例如 --reset）确证的较新断言失败必须压过旧通过。中断、非断言退出、
			// 有条件采证、原树打包补测和复合账本均不能生成默认整树结论。
			if (
				!requirePackagedTest &&
				!anySubBatchAbortedOrInvalidated &&
				integrity.effectiveExitCode === 1 &&
				batchResult.structuredOutcome?.originalChildExitCode === 1 &&
				batchResult.structuredOutcome.exitCode === 1 &&
				batchResult.hasFailedAssertion &&
				batchResult.parsedResults.some(
					(result) => result.status === "failed" && expectedFiles.includes(result.testFile),
				)
			) {
				const assertions = Object.fromEntries(
					applied.failedFiles.flatMap((file) => {
						const digest = batchResult.assertionSets?.get(file);
						return digest ? [[file, digest]] : [];
					}),
				);
				const complete =
					batchResult.parsedResults.length === expectedFiles.length &&
					new Set(batchResult.parsedResults.map((item) => item.testFile)).size === expectedFiles.length &&
					applied.failedFiles.length === Object.keys(assertions).length &&
					applied.failedFiles.length ===
						batchResult.parsedResults.filter((item) => item.status === "failed").length;
				await writeRootReceipt("failed", activeLedger.updatedAtIso, complete ? assertions : undefined);
			}
			await persistLedger();
			return integrity;
		};

		const appendRoundSummaryAndSave = async (allPassed: boolean): Promise<void> => {
			saveInterruptedRound = undefined;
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
			await persistLedger();
		};

		saveInterruptedRound = () => appendRoundSummaryAndSave(false);
		// 仅查看同树、同环境的否定证据，不能从有 dist 的工作树直接消费默认根通过收据。
		const hasLaterRootFailure = async () => {
			if (!canReadRootReceipt || (!maySkipDefaultRoot && !plan.carriedOverPassedFiles.length)) return false;
			const latest = await lookupLatestConclusiveSharedValidationReceipt({
				repositoryPath: repoRoot,
				env: rootEnv,
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
				precomputedEnvironment: runtimeEnv,
				precomputedSnapshot: cleanBaseline ?? undefined,
			});
			controller.signal.throwIfAborted();
			if (latest?.status === "passed" || (!latest && !previousFailure)) return false;
			if (
				!maySkipDefaultRoot &&
				previousFailure &&
				latest?.status === "failed" &&
				!latest.hasCorruptedNewerRecord &&
				latest.receipt.producerKind === "incremental-ledger" &&
				latest.receipt.producerRunId === failureRunId(previousFailure.assertions)
			) {
				const files = Object.keys(previousFailure.assertions);
				const verified = await verifySharedValidationReceiptFile({
					receiptPath: latest.receiptPath,
					expectedGitCommonDirectory: gitCommonDirectory,
					expectedEnvironment: runtimeEnv,
					expectedSubtreeFingerprint: latest.receipt.subtreeFingerprint,
					expectedSuiteScope: "root-tests",
					storeRootDirectory: resolveSharedValidationReceiptStoreRoot({ env: rootEnv }),
				});
				if (
					verified?.receiptSha256 === previousFailure.receiptSha256 &&
					files.length &&
					files.every((file) => {
						const record = activeLedger.fileRecordsByPath[file];
						return (
							record?.status === "passed" &&
							record.verifiedTreeOid === currentSnapshot.treeOid &&
							Date.parse(record.observedAtIso) > Date.parse(latest.receipt.concludedAtIso)
						);
					})
				) {
					process.stdout.write("[check:full:incremental] 本账本已在同树实跑通过失败项，保留共享失败收据。\n");
					return false;
				}
			}
			await appendRoundSummaryAndSave(false);
			process.stderr.write(
				`[check:full:incremental] 同一候选已有后发失败或收据缺损，不能仅据旧结果判绿：${latest?.receiptPath ?? "missing_receipt"}\n`,
			);
			return true;
		};
		if (!plan.totalFilesToExecute && (await hasLaterRootFailure())) return 1;
		const separatePackagedTest = (isolated && liveSet.has(DIST_TRIGGERED_RUNTIME_TEST)) || mayCarryPackagedCli;
		let ranPackaged = false;
		const saveWorkObservation = (rootReceipt?: string) => {
			const directory = process.env.CLINE_HANDBACK_OBSERVATION;
			if (!directory || !isAbsolute(directory) || !/^kanban-check-task-[a-zA-Z0-9]{6}$/u.test(basename(directory)))
				return;
			try {
				if (realpathSync(directory) !== directory) return;
				writeFileSync(
					join(directory, "incremental.json"),
					JSON.stringify({
						executedFilesCount,
						carriedOverFilesCount: plan.carriedOverPassedFiles.length,
						coverageMode: plan.coverageMode,
						reusedRootReceipt: Boolean(rootReceipt),
						packagedCliSha256: hasCurrentPackagedProof() ? activeLedger.packagedCliSha256 : undefined,
					}),
					{ flag: "wx", mode: 0o600 },
				);
			} catch {
				// 缺少旁路记录不改变退出码，也不能证明已复用打包专项。
			}
		};
		const ensurePackagedTest = async (final: boolean) => {
			if (!separatePackagedTest || hasCurrentPackagedProof()) return 0;
			if (final) {
				process.stderr.write(
					`[check:full:incremental] 打包产物已更新，仅补测当前 CLI（旧摘要 ${activeLedger.packagedCliSha256}）。\n`,
				);
				// 覆盖证明只认当前产物的一次实跑。此处仅能替换本轮已经成功、但随换包失效的专项。
				const previous = coverage?.segments.findIndex(
					(segment) => segment.name === "packaged" && segment.exitCode === 0,
				);
				if (previous !== undefined && previous >= 0) coverage?.segments.splice(previous, 1);
			}
			delete activeLedger.packagedCliSha256;
			const policyStatus = await ensureRootPolicy();
			if (policyStatus) return policyStatus;
			ranPackaged = true;
			const packaged = await runRootBatch({
				label: "原工作树打包态补测",
				project: "runtime-integration-serial",
				files: [DIST_TRIGGERED_RUNTIME_TEST],
				isFullProject: false,
				requirePackagedTest: true,
			});
			if (packaged.effectiveExitCode !== 0) {
				await appendRoundSummaryAndSave(false);
				process.stderr.write("[check:full:incremental] ✗ 打包态补测失败或中止，不签发整树共享收据。\n");
				return packaged.effectiveExitCode;
			}
			return 0;
		};
		// 默认套件中同名用例通常跳过，不能用于证明原树的打包态。
		const packagedStatus = await ensurePackagedTest(false);
		if (packagedStatus) return packagedStatus;

		// 2. 优先快败：先重跑上一轮失败的根测试文件（早于全量 web:test，数秒暴露未修完的失败）
		for (const project of projects) {
			if (maySkipDefaultRoot) break;
			const priorityFiles = plan.priorityFailedFilesByProject[project];
			if (priorityFiles.length === 0) continue;
			const priorityBatches = splitFilesIntoDeterministicSubBatches(project, priorityFiles);
			for (let batchIdx = 0; batchIdx < priorityBatches.length; batchIdx++) {
				const subFiles = priorityBatches[batchIdx];
				if (!subFiles || subFiles.length === 0) continue;
				const batchSuffix = priorityBatches.length > 1 ? ` 批次 ${batchIdx + 1}/${priorityBatches.length}` : "";
				const integrity = await runRootBatch({
					label: `${project}（优先复测上轮失败 ${subFiles.length} 文件${batchSuffix}）`,
					project,
					files: subFiles,
					isFullProject: false,
				});
				if (!continueBatch(integrity) || (!coverage && failedInThisRound.size > 0)) {
					await appendRoundSummaryAndSave(false);
					process.stderr.write(
						`[check:full:incremental] ✗ 上轮失败集仍有未通过或中止文件，快速终止以节省时间（账本已保存断点：${ledgerPath}）\n`,
					);
					return firstFailure || integrity.effectiveExitCode || 1;
				}
			}
		}

		// 3. Web UI 全量测试（干净树命中 web-ui-subtree 共享收据时 0 秒复用；前后树与依赖环境一致才签发收据）
		if (
			!opts.skipWeb &&
			!(coverage?.webFiles.length && coverage.webFiles.every((file) => coverage.completed?.has(file)))
		) {
			let reusedWebReceiptPath: string | null = null;
			if (!coverage && currentSnapshot.isClean && isSharedValidationReceiptsEnabled()) {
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
				const executeWeb = (reporter?: string, env?: NodeJS.ProcessEnv) =>
					runCommandStreaming(
						controller.signal,
						"web:test:full",
						"npm",
						["run", "web:test:full", ...(reporter ? ["--", "--reporter=default", reporter] : [])],
						repoRoot,
						{ ...env, ...testIdentity },
						observation,
					);
				const observed = coverage
					? await captureHandbackSegment(repoRoot, "web:test", coverage.webFiles, executeWeb)
					: null;
				const webResult = observed?.result ?? (await executeWeb());
				if (observed) coverage?.segments.push(observed.segment);
				controller.signal.throwIfAborted();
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
				if (observed) {
					if (!treeAndEnvStableForWeb || !observed.segment.files) {
						observed.segment.files = null;
						await appendRoundSummaryAndSave(false);
						return firstFailure || webResult.exitCode || 1;
					}
				} else if (
					treeAndEnvStableForWeb &&
					isSharedValidationReceiptsEnabled() &&
					!webResult.signal &&
					!isSignalOrAbortExitCode(webResult.exitCode)
				) {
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
				} else if (currentSnapshot.isClean && !treeAndEnvStableForWeb) {
					process.stderr.write(
						"[check:full:incremental] 警告：web:test 运行期间工作树或依赖环境发生变化，跳过共享收据签发。\n",
					);
				}
				if (webResult.exitCode !== 0) {
					firstFailure ||= webResult.exitCode;
					if (!observed || !canContinueAfterFailure(observed.segment)) {
						await appendRoundSummaryAndSave(false);
						return firstFailure;
					}
				}
			}
		}

		// 打包态、Web 仍履行自己的义务。再读一次，防止期间出现更新失败或原件损坏。
		if (maySkipDefaultRoot) {
			const currentPackage = await ensurePackagedTest(true);
			if (currentPackage) return currentPackage;
			const receipt = await findCurrentRootReceipt();
			if (receipt) {
				const final = checkRound();
				if (final.snapshotDrifted || final.dependencyDrifted) {
					process.stderr.write("[check:full:incremental] 核验共享收据期间候选或依赖发生漂移，拒绝复用。\n");
					return 1;
				}
				saveWorkObservation(receipt);
				process.stdout.write(`[shared-validation-receipt] 0s 复用 root-tests (full-tree) 通过收据：${receipt}\n`);
				return 0;
			}
			// 排队前已确认整套通过，期间出现了同一目标的新失败，保留该失败而不自动重放全套。
			if (await hasLaterRootFailure()) return 1;
		}

		// 4. 运行剩余失活或未执行根测试文件（慢速集成套件按确定性子批次落盘，锁死 heavy-test + normal + 完整 canary）
		for (const project of projects) {
			const remainingFiles = [
				...(maySkipDefaultRoot ? plan.priorityFailedFilesByProject[project] : []),
				...plan.remainingFilesToRunByProject[project],
			].filter((file) => !coverage?.completed?.has(file));
			if (remainingFiles.length === 0) continue;
			const subBatches = opts.directRoot
				? [remainingFiles]
				: splitFilesIntoDeterministicSubBatches(project, remainingFiles, {
						history:
							previousLedger?.environmentKeySha256 === runtimeEnv.environmentKeySha256
								? previousLedger.fileRecordsByPath
								: undefined,
					});
			const isSingleFullProjectBatch =
				subBatches.length === 1 && remainingFiles.length === allTestFilesByProject[project].length;
			for (let batchIdx = 0; batchIdx < subBatches.length; batchIdx++) {
				const subFiles = subBatches[batchIdx];
				if (!subFiles || subFiles.length === 0) continue;
				const batchLabel =
					subBatches.length > 1
						? `${project}（子批次 ${batchIdx + 1}/${subBatches.length}，${subFiles.length}/${remainingFiles.length} 文件）`
						: `${project}（${isSingleFullProjectBatch ? "全量" : "增量"} ${subFiles.length} 文件）`;
				const integrity = await runRootBatch({
					label: batchLabel,
					project,
					files: subFiles,
					isFullProject: isSingleFullProjectBatch,
				});
				if (!continueBatch(integrity) || (!coverage && failedInThisRound.size > 0)) {
					await appendRoundSummaryAndSave(false);
					const detail = opts.directRoot ? "" : `，已将此前已完成进度落盘（下次修复/重跑直接接续：${ledgerPath}）`;
					process.stderr.write(
						`[check:full:incremental] ✗ ${project} ${integrity.abortedBySignal ? "子批次被中断" : "存在失败"}${detail}\n`,
					);
					return firstFailure || integrity.effectiveExitCode || 1;
				}
			}
		}

		controller.signal.throwIfAborted();
		const currentPackage = await ensurePackagedTest(true);
		if (currentPackage) return currentPackage;
		if ((ranPackaged || !opts.skipWeb || executedFilesCount) && (await hasLaterRootFailure())) return 1;
		if (coverage) {
			const final = checkRound();
			if (
				final.snapshotDrifted ||
				final.dependencyDrifted ||
				executedFilesCount !== allLiveTestFiles.filter((f) => !coverage.completed?.has(f)).length ||
				anySubBatchAbortedOrInvalidated ||
				(baselineHasPackagedArtifact && !isolated) ||
				!cleanBaseline
			) {
				coverage.segments.push({ name: "integrity", exitCode: 1, signal: null, files: null });
				firstFailure ||= 1;
			}
			await appendRoundSummaryAndSave(firstFailure === 0 && !coverage.completed?.size);
			return firstFailure;
		}
		const finalBaseline = checkRound();
		if (
			finalBaseline.snapshotDrifted ||
			finalBaseline.dependencyDrifted ||
			anySubBatchAbortedOrInvalidated ||
			failedInThisRound.size > 0 ||
			executedFilesCount !== plan.totalFilesToExecute
		) {
			await appendRoundSummaryAndSave(false);
			process.stderr.write("[check:full:incremental] 本轮候选、依赖漂移或实跑文件不全，拒绝采信。\n");
			return 1;
		}
		await appendRoundSummaryAndSave(true);
		controller.signal.throwIfAborted();
		const roundConcludedAtIso = activeLedger.updatedAtIso;
		saveWorkObservation();

		// 仅在前后树与依赖环境均稳定、干净、非空测试集且直通全量（0 结转）时签发标准整树共享收据
		const rootReceiptSafety = evaluateSharedValidationReceiptSafetyGate({
			suiteScope: "root-tests",
			repositoryPath: rootTestsPath,
			env: rootEnv,
		});
		receiptBlocker ??= rootReceiptSafety.reason;
		if (executedFilesCount !== plan.totalLiveFiles) receiptBlocker ??= "incomplete_root_tests";
		if (!receiptBlocker && cleanBaseline) {
			await writeRootReceipt("passed", roundConcludedAtIso);
		} else {
			process.stderr.write(
				`[check:full:incremental] 跳过整树共享收据签发（${receiptBlocker ?? "missing_clean_baseline"}）。\n`,
			);
		}

		controller.signal.throwIfAborted();
		process.stdout.write(
			`\n[check:full:incremental] 全部通过 | 覆盖口径=${plan.coverageMode} | 本轮实跑=${executedFilesCount} | 结转通过=${plan.carriedOverPassedFiles.length}${opts.directRoot ? "" : ` | 账本=${ledgerPath}`}\n`,
		);
		return 0;
	} catch (error) {
		if (controller.signal.aborted && error === controller.signal.reason) {
			isolated?.remove();
			isolated = undefined;
			await saveInterruptedRound?.();
			return error === "SIGINT" ? 130 : 143;
		}
		throw error;
	} finally {
		try {
			isolated?.remove();
			await ledgerLock?.release();
		} finally {
			process.off("SIGINT", cancel);
			process.off("SIGTERM", cancel);
		}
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
