import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reserveDependencies } from "../../scripts/dependency-gate.mjs";
import {
	compatibleTrainController,
	controllerSource,
	isStableController,
	mainControllerGitDirectory,
	observeControllerCoverage,
	preserveTrainController,
	trainHostRepositoryRoot,
} from "../../scripts/train-controller.mjs";
import {
	CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR,
	CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR,
	CANARY_OUTCOME_FILE_ENV_VAR,
	formatCleanTreeBaselineFingerprint,
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_LOW_PRIORITY_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	normalizeTestColorEnvironment,
	readCanaryStructuredOutcome,
	STAGED_FULL_ROOT_TEST_PROJECTS,
} from "../../test/utilities/host-test-resource-concurrency-gate";
import {
	type PackagedBrowserAcceptanceReceipt,
	type PackagedBrowserAcceptanceSourceIdentity,
	packagedBrowserAcceptanceReceiptSchema,
	verifyPackagedBrowserAcceptanceReceiptIntegrity,
} from "../core/packaged-browser-acceptance-receipt-contract";
import { readCrossDeviceSyncConfig } from "../cross-device-sync/config";
import { fetchPublicMain, publicMainRef } from "../cross-device-sync/public-first";
import { trainEnvironment, trainEnvironmentKey } from "../cross-device-sync/train-environment";
import {
	publishTrainGreenAcrossDevices,
	readLocalInstanceIdentity,
	type TrainGreenPublication,
} from "../cross-device-sync/train-integration";
import { acquireTrainLease } from "../cross-device-sync/train-lease";
import {
	preflightPackagedBrowserEnvironment,
	type RunPackagedBrowserAcceptanceResult,
} from "../deployment/packaged-browser-acceptance-runner";
import {
	CORE_COMMIT_VALIDATION_SUITES,
	declaresPlaywrightWebUi,
	hasPackagedBrowserAcceptanceHarness,
	resolvePackagedBrowserHarnessRepositoryRoot,
} from "../validation-cache/core-commit-validation-suite-catalog";
import {
	findInstalledDependencyLockfileMismatches,
	findMissingFullTestSuiteHostTools,
	type MissingFullTestSuiteHostTool,
} from "../validation-cache/full-test-suite-host-tool-preflight";
import { parseVitestJsonTestFileResults } from "../validation-cache/incremental-full-suite-ledger";
import {
	computePackagedBrowserSpecFingerprintSha256,
	discoverAndEvaluatePackagedBrowserAcceptanceReuse,
	discoverPreBuildReusableTrainReceiptBySourceTree,
} from "../validation-cache/packaged-browser-acceptance-receipt-store";
import {
	type CleanCandidateTreeSnapshot,
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
	evaluateSharedValidationReceiptSafetyGate,
	hasPackagedDistributionArtifact,
	lookupLatestPassedSharedValidationReceiptAcrossScopes,
	recordSharedValidationReceipt,
	resolveDependencyScopeForSuite,
	resolveGitCommonDirectory,
	rootTestExecutionEnvironment,
	SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR,
	UnresolvableSubtreeDependencyError,
	type ValidationDependencyScope,
	type ValidationRuntimeEnvironment,
	type ValidationSubtreeScope,
} from "../validation-cache/shared-validation-receipt-store";
import { runGit, tryRunGit, writeJsonAtomically } from "../validation-cache/validation-cache-io";
import {
	createTemporaryValidationWorktree,
	linkValidationDependencies,
	resolveValidationDependencySource,
} from "../validation-cache/validation-worktree";
import {
	countSourceIntegrationSegment,
	emptyIntegrationCounts,
	type IntegrationCounts,
	type IntegrationResults,
	integrationResultsPath,
	integrationResultsSchema,
	type PackagedResults,
	readIntegrationResults,
} from "./integration-results";
import { computeReverifySnapshotKey } from "./mainline-test-train-health-and-reverify";
import {
	inspectLaunchdRuntimeMetadata,
	MAINLINE_TRAIN_TELEMETRY_SIDECAR_SCHEMA_VERSION,
	type MainlineTrainRunTelemetrySidecar,
	summarizeHostGateWaitEventsForWindow,
	writeMainlineTrainRunTelemetrySidecar,
} from "./mainline-test-train-telemetry-sidecar";
import {
	clearActiveTrainStageProcessGroupSync,
	getPlatformWatermarkSlotFilePath,
	MAINLINE_TEST_TRAIN_SCHEMA_VERSION,
	type MainlineTrainLockOwner,
	type MainlineTrainRunRecord,
	type MainlineTrainStageName,
	type MainlineTrainStageOutcome,
	type MainlineTrainWatermarksFile,
	readMainlineTrainRunRecord,
	readMainlineTrainWatermarks,
	readPlatformMainlineTrainStateDetailed,
	readPlatformMainlineTrainWatermark,
	reapOrphanTrainStageProcessGroupIfAlive,
	recordActiveTrainStageProcessGroupSync,
	resolveMainlineTestTrainRepoStateDirectory,
	terminateOwnActiveTrainStageProcessGroupSync,
	writeMainlineTrainRunRecord,
	writePlatformMainlineTrainWatermark,
} from "./mainline-test-train-watermark-store";
import { probeExternalNodeExecutableAbi } from "./native-runtime-abi-guard";
import { runPackagedIntegration } from "./packaged-integration";
import { packagedTargets } from "./packaged-targets";
import { observeTrainSelection } from "./selection-shadow";
import { measureStage, type StageMetrics } from "./stage-performance";
import { createTrainProgress } from "./train-progress";
import {
	isRetiredTrain,
	observeTrainOutcome,
	registerTrain,
	type TrainEnvironmentCause,
	withTrainStateLock,
} from "./train-supervision";

export interface MainlineTrainStageExecutionInput {
	reuseRootPolicy?: boolean;
	onSegment?: ReturnType<typeof createTrainProgress>["mark"];
	stage: MainlineTrainStageName;
	worktreePath: string;
	argv: readonly string[];
	env: NodeJS.ProcessEnv;
	expectedCommitSha?: string;
	expectedTreeOid?: string;
	expectedContentManifestSha256?: string;
	expectedEnvironmentKeySha256?: string;
	environmentOverrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
	};
	metrics?: StageMetrics[];
	onStageProcessStarted?: (pid: number) => void;
	onStageProcessExited?: () => void;
}

export interface MainlineTrainStageExecutionOutput {
	sourceIntegration?: IntegrationCounts;
	completedRootProjects?: readonly string[];
	exitCode: number;
	stdout: string;
	stderr: string;
	durationMs: number;
	failingTestFiles?: string[];
	integrityDrifted?: boolean;
	integrityDriftReason?: string | null;
	abortedNonConclusive?: boolean;
	/** 先前的干净分段已有可归因失败，后来分段中断也不能抹掉该失败。 */
	priorVerifiedFailure?: boolean;
	confirmedMutation?: boolean;
	policyViolation?: boolean;
	errorSummary?: string | null;
}

export type MainlineTrainStageExecutor = (
	input: MainlineTrainStageExecutionInput,
) => Promise<MainlineTrainStageExecutionOutput>;

export interface MainlineTrainPackagedBrowserAcceptanceInput {
	onPackagedTests: (results: PackagedResults, startedAtIso: string) => void;
	validatedWebTypes?: boolean;
	worktreePath: string;
	runId: string;
	sourceIdentity: PackagedBrowserAcceptanceSourceIdentity;
	ephemeralBuildRootDirectory: string;
	receiptStoreDirectory?: string;
	disableReuse?: boolean;
	targetRuntimePlatform: {
		osPlatform: string;
		cpuArch: string;
		nodeModulesAbi: string;
	};
	env: NodeJS.ProcessEnv;
	metrics?: StageMetrics[];
	onStageProcessStarted?: (pid: number) => void;
	onStageProcessExited?: () => void;
}

export type MainlineTrainPackagedBrowserAcceptanceExecutor = (
	input: MainlineTrainPackagedBrowserAcceptanceInput,
) => Promise<RunPackagedBrowserAcceptanceResult>;

export type RunMainlineTestTrainResult =
	| {
			outcome: "already_running";
			holder: MainlineTrainLockOwner | null;
			preconditionAborted?: boolean;
			coordinationDeferred?: string;
	  }
	/** 宿主缺少测试必需工具，或主仓依赖与目标提交的锁文件不一致：未执行任何阶段，不写运行记录、收据或水位。 */
	| { outcome: "environment_blocked"; targetCommitSha: string; missingHostTools: MissingFullTestSuiteHostTool[] }
	/** 仅部署候选模式：本趟结论无法推进水位或无法被候选复用，未执行任何阶段，由部署自行验证。 */
	| { outcome: "not_eligible"; targetCommitSha: string; reason: string }
	| {
			outcome: "already_green" | "passed" | "failed" | "aborted";
			completeCoverage?: boolean;
			webEnvironmentKeySha256?: string;
			superseded?: boolean;
			revalidationConfirmed?: boolean;
			interrupted?: boolean;
			runRecord: MainlineTrainRunRecord;
			integrationTests?: IntegrationResults;
			runRecordPath: string;
			watermarksPath: string;
			watermarks: MainlineTrainWatermarksFile;
			isolatedWorktreePath: string | null;
			/** 本轮判绿后向跨设备协调远端发布的结果；未判绿或未运行发布时缺省。 */
			crossDeviceGreenPublication?: TrainGreenPublication;
	  };

/**
 * 判断本趟通过后是否可以改写平台水位：水位只能沿 baseRef 前进。
 * - 目标不在 baseRef 链上（repair 分支、已被改写的旧提交）时不写；
 * - 旧水位仍在 baseRef 链上、而目标不是它的后代时不写，防止验证旧提交把水位拉回去；
 * - 更新的提交已有失败记录时不写，防止旧提交的绿灯盖掉仍然有效的红灯；
 * - 旧水位或失败提交已不在 baseRef 链上（历史被改写）时不再约束，否则水位会永久卡死。
 */
export function canAdvanceWatermarkToTarget(options: {
	repositoryPath: string;
	baseRefCommitSha: string;
	previousWatermarkSha: string | null;
	latestFailedCommitSha: string | null;
	targetCommitSha: string;
	env?: NodeJS.ProcessEnv;
}): boolean {
	const { repositoryPath, baseRefCommitSha, targetCommitSha, env } = options;
	const isAncestor = (ancestor: string, descendant: string): boolean =>
		ancestor === descendant ||
		tryRunGit(repositoryPath, ["--no-replace-objects", "merge-base", "--is-ancestor", ancestor, descendant], env) !==
			null;
	if (!isAncestor(targetCommitSha, baseRefCommitSha)) return false;
	return [options.previousWatermarkSha, options.latestFailedCommitSha].every(
		(recorded) => !recorded || !isAncestor(recorded, baseRefCommitSha) || isAncestor(recorded, targetCommitSha),
	);
}

function resolveBatchedCommits(
	repositoryPath: string,
	previousWatermarkSha: string | null,
	targetCommitSha: string,
	env?: NodeJS.ProcessEnv,
): string[] {
	if (!previousWatermarkSha || previousWatermarkSha === targetCommitSha) return [targetCommitSha];
	if (
		tryRunGit(
			repositoryPath,
			["--no-replace-objects", "merge-base", "--is-ancestor", previousWatermarkSha, targetCommitSha],
			env,
		) === null
	) {
		return [targetCommitSha];
	}
	const raw = tryRunGit(
		repositoryPath,
		[
			"--no-replace-objects",
			"rev-list",
			"--first-parent",
			"--reverse",
			`${previousWatermarkSha}..${targetCommitSha}`,
		],
		env,
	);
	const commits = (raw ?? "")
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean);
	return commits.length > 0 ? commits : [targetCommitSha];
}

export function prepareIsolatedTrainWorktree(options: {
	sourceRepositoryPath: string;
	gitCommonDirectory: string;
	worktreePath: string;
	targetCommitSha: string;
	env?: NodeJS.ProcessEnv;
}): void {
	const { sourceRepositoryPath, gitCommonDirectory, worktreePath, targetCommitSha, env } = options;
	mkdirSync(join(worktreePath, ".."), { recursive: true });
	if (existsSync(join(worktreePath, ".git"))) {
		runGit(worktreePath, ["checkout", "--detach", "--force", targetCommitSha], env);
		runGit(
			worktreePath,
			["clean", "-fdx", "-e", "node_modules", "-e", "web-ui/node_modules", "-e", "packages/desktop/node_modules"],
			env,
		);
	} else {
		rmSync(worktreePath, { recursive: true, force: true });
		tryRunGit(sourceRepositoryPath, ["worktree", "prune"], env);
		runGit(sourceRepositoryPath, ["worktree", "add", "--detach", "--force", worktreePath, targetCommitSha], env);
	}
	linkValidationDependencies(sourceRepositoryPath, gitCommonDirectory, worktreePath);
}

type StrictVitestJsonParseResult =
	| { ok: true; failingTestFiles: string[]; reportIndicatesFailure: boolean; testResults: unknown[] }
	| { ok: false; reason: string };

function parseVitestJsonReportStrict(jsonReportPath: string, worktreePath: string): StrictVitestJsonParseResult {
	if (!existsSync(jsonReportPath)) {
		return { ok: false, reason: "报告文件不存在" };
	}
	try {
		const rawText = readFileSync(jsonReportPath, "utf8");
		const rawParsed = JSON.parse(rawText) as {
			success?: unknown;
			numFailedTests?: unknown;
			numFailedTestSuites?: unknown;
			testResults?: unknown;
		};
		if (!rawParsed || typeof rawParsed !== "object" || !Array.isArray(rawParsed.testResults)) {
			return { ok: false, reason: "Vitest JSON 报告缺少 testResults 数组" };
		}
		const failingTestFiles = parseVitestJsonTestFileResults(rawText, worktreePath)
			.filter((item) => item.status === "failed")
			.map((item) => item.testFile)
			.sort();
		const topLevelReportedFailure =
			rawParsed.success === false ||
			(typeof rawParsed.numFailedTests === "number" && rawParsed.numFailedTests > 0) ||
			(typeof rawParsed.numFailedTestSuites === "number" && rawParsed.numFailedTestSuites > 0);
		const hasMalformedOrUnnamedFailureEntry = rawParsed.testResults.some((entry) => {
			if (!entry || typeof entry !== "object") return true;
			const record = entry as { name?: unknown; status?: unknown };
			const hasValidName = typeof record.name === "string" && record.name.trim().length > 0;
			if (!hasValidName) return true;
			return record.status !== "passed";
		});
		return {
			ok: true,
			testResults: rawParsed.testResults,
			failingTestFiles,
			reportIndicatesFailure:
				failingTestFiles.length > 0 || topLevelReportedFailure || hasMalformedOrUnnamedFailureEntry,
		};
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

function signalToExitCode(signal: NodeJS.Signals): number {
	const signalNum =
		signal in osConstants.signals ? osConstants.signals[signal as keyof typeof osConstants.signals] : 15;
	return 128 + signalNum;
}

function formatFocusedSegmentFailureExcerpt(
	projectName: string,
	stdout: string,
	stderr: string,
	exitCode: number,
): string {
	const tail = (stderr || stdout).trim().split(/\r?\n/u).slice(-5).join("\n") || `exitCode=${exitCode}`;
	return `[root-tests:${projectName}] ${tail}`;
}

function spawnStageChildProcess(options: {
	segment?: string;
	reportPath?: string;
	stage: MainlineTrainStageName;
	worktreePath: string;
	argv: readonly string[];
	env: NodeJS.ProcessEnv;
	metrics?: StageMetrics[];
	onStageProcessStarted?: (pid: number) => void;
	onStageProcessExited?: () => void;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const command = options.argv[0];
	if (!command) {
		return Promise.reject(new Error(`阶段 ${options.stage} 缺少可执行命令`));
	}
	return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
		let stdout = "";
		let stderr = "";
		const measurement = options.metrics
			? measureStage(options.segment ?? options.stage, options.argv, options.metrics, options.reportPath)
			: undefined;
		const argv = measurement?.argv ?? options.argv;
		const child = spawn(argv[0], argv.slice(1), {
			cwd: options.worktreePath,
			env: options.env,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (child.pid && options.onStageProcessStarted) {
			try {
				options.onStageProcessStarted(child.pid);
			} catch (registerError) {
				try {
					process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
				} catch {
					// 忽略已退出
				}
				measurement?.finish();
				rejectPromise(registerError);
				return;
			}
		}
		if (child.pid) measurement?.start(child.pid);
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			try {
				options.onStageProcessExited?.();
			} catch {
				// 忽略清理异常
			}
			measurement?.finish();
			rejectPromise(error);
		});
		child.on("close", (code, signal) => {
			try {
				options.onStageProcessExited?.();
			} catch {
				// 忽略清理异常
			}
			measurement?.finish();
			const signalNum =
				signal && signal in osConstants.signals
					? osConstants.signals[signal as keyof typeof osConstants.signals]
					: 15;
			resolvePromise({ exitCode: signal ? 128 + signalNum : (code ?? 1), stdout, stderr });
		});
	});
}

/** 测试启动、构建和配置解析本身也会因回归退出 1，没有具名用例不代表基础设施中断。 */
function isInfrastructureExit(result: { exitCode: number; stderr: string }) {
	return (
		result.exitCode >= 126 ||
		/(?:ERR_DLOPEN_FAILED|NODE_MODULE_VERSION|spawn [^\n]+ ENOENT|\b(?:ENOMEM|ENOSPC|EMFILE|EAGAIN)\b|JavaScript heap out of memory)/iu.test(
			result.stderr,
		)
	);
}

export class TrainBuildFailure extends Error {}

function isAbortingSegmentExitCode(exitCode: number): boolean {
	// 2=全量护栏/参数拦截，126..255=命令不可执行/未找到或信号终止；遇此类退出立即中止后续分段。
	return exitCode === 2 || exitCode >= 126;
}

// 历史候选、入口变动或证据缺失一律沿用候选自己的常规构建和策略检查。
function candidateScripts(root: string): Record<string, string> {
	try {
		return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {};
	} catch {
		return {};
	}
}

export function supportsTrainBuild(root: string) {
	const scripts = candidateScripts(root);
	const web = candidateScripts(join(root, "web-ui"));
	return (
		(scripts.prebuild ===
			"node scripts/use-dependencies.mjs read node scripts/verify-notification-archive-native-runtime.mjs" ||
			scripts.prebuild ===
				"node scripts/use-dependencies.mjs read node scripts/check-worktree-write-paths.mjs build --then node scripts/verify-notification-archive-native-runtime.mjs") &&
		scripts.build === "node scripts/use-dependencies.mjs read npm run web:build --then node scripts/build.mjs" &&
		scripts["web:build"] === "npm --prefix web-ui run build" &&
		scripts["web:typecheck"] === "node --import tsx scripts/run-resource-gated-command.ts web:typecheck --" &&
		web["build:assets"] === "node ../scripts/use-dependencies.mjs read vite build" &&
		web.build === "node ../scripts/use-dependencies.mjs read tsc --noEmit --then vite build" &&
		web.typecheck === "tsc --noEmit" &&
		!scripts.postbuild &&
		!scripts["prebuild:train"] &&
		!scripts["postbuild:train"] &&
		!web["prebuild:assets"] &&
		!web["postbuild:assets"] &&
		!web.prebuild &&
		!web.postbuild &&
		!scripts["preweb:build"] &&
		!scripts["postweb:build"] &&
		scripts["build:train"] ===
			"node scripts/use-dependencies.mjs read npm run prebuild --then npm --prefix web-ui run build:assets --then node scripts/build.mjs"
	);
}

export function rootProjectCommand(
	input: MainlineTrainStageExecutionInput,
	command: string,
	completed: number,
	packaged: boolean,
) {
	const normal = [command, "run", "test:full", "--"];
	if (
		!completed ||
		packaged ||
		input.env[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR] !== "1" ||
		!input.reuseRootPolicy ||
		!input.expectedCommitSha ||
		command !== "npm"
	)
		return normal;
	const canary = "test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts";
	const scripts = candidateScripts(input.worktreePath);
	// 第一段已通过候选的策略检查，后续仅在同一份干净快照和标准入口下直连带闸门的 canary。
	if (
		scripts["test:full"] !== "node --import tsx scripts/run-resource-gated-command.ts test:full --" ||
		scripts["test:guarded"] !==
			`npm run test:policy && node --import ./scripts/hold-dependencies.mjs --import tsx ${canary} -- vitest run` ||
		scripts["test:policy"] !==
			"node --import ./scripts/hold-dependencies.mjs --import tsx test/git-repository-mutation-safety/verify-test-git-repository-mutation-safety-policy.ts" ||
		[
			"pretest:full",
			"posttest:full",
			"pretest:guarded",
			"posttest:guarded",
			"pretest:policy",
			"posttest:policy",
		].some((key) => scripts[key])
	)
		return normal;
	return ["node", "--import", "tsx", join(input.worktreePath, canary), "--", "vitest", "run"];
}

function reporterArgs(input: MainlineTrainStageExecutionInput) {
	const reporter = join(input.worktreePath, "scripts", "train-vitest-reporter.ts");
	return input.metrics && existsSync(reporter) ? [`--reporter=${reporter}`] : [];
}

function formatStagedSegmentOutput(projectName: string, content: string): string {
	if (!content) return "";
	const normalized = content.endsWith("\n") ? content : `${content}\n`;
	return `[root-tests:${projectName}]\n${normalized}`;
}

async function executeStagedRootTestsStage(
	input: MainlineTrainStageExecutionInput,
): Promise<MainlineTrainStageExecutionOutput> {
	const startedAt = Date.now();
	const jsonReportDir = join(tmpdir(), `cline-kanban-train-vitest-${process.pid}-${randomUUID().slice(0, 8)}`);
	mkdirSync(jsonReportDir, { recursive: true });

	const expectedCommitRef = input.expectedCommitSha ?? "HEAD";
	const baselineHasPackagedArtifact = hasPackagedDistributionArtifact(input.worktreePath);
	const rootTestsDependencyScope = resolveDependencyScopeForSuite("root-tests");

	let baselineSnapshot: CleanCandidateTreeSnapshot | null = null;
	let baselineTreeOid = input.expectedTreeOid ?? null;
	let baselineContentManifestSha256 = input.expectedContentManifestSha256 ?? null;
	let baselineEnvKey = input.expectedEnvironmentKeySha256 ?? null;
	let canaryExpectedHostEnvKey: string | null = null;

	const verifyIntegrity = (phaseLabel: string): string | null => {
		try {
			const snapshot = captureCleanCandidateTreeSnapshot(input.worktreePath, expectedCommitRef, input.env);
			if (baselineSnapshot === null) baselineSnapshot = snapshot;
			if (baselineTreeOid === null) baselineTreeOid = snapshot.treeOid;
			if (baselineContentManifestSha256 === null) baselineContentManifestSha256 = snapshot.contentManifestSha256;
			if (snapshot.treeOid !== baselineTreeOid || snapshot.contentManifestSha256 !== baselineContentManifestSha256) {
				return `root-tests 分段 ${phaseLabel} 检测到候选树 OID/内容清单漂移，中止后续分段并拒绝签发共享收据`;
			}
		} catch (error) {
			return `root-tests 分段 ${phaseLabel} 检测到工作树漂移：${error instanceof Error ? error.message : String(error)}`;
		}
		if (hasPackagedDistributionArtifact(input.worktreePath) !== baselineHasPackagedArtifact) {
			return `root-tests 分段 ${phaseLabel} 检测到构建产物 dist/cli.js 状态变化，中止后续分段并拒绝签发共享收据`;
		}
		try {
			const currentEnv = computeValidationRuntimeEnvironment(input.worktreePath, {
				...input.environmentOverrides,
				dependencyScope: rootTestsDependencyScope,
			});
			if (baselineEnvKey === null) baselineEnvKey = currentEnv.environmentKeySha256;
			if (currentEnv.environmentKeySha256 !== baselineEnvKey) {
				return `root-tests 分段 ${phaseLabel} 检测到依赖环境指纹漂移，中止后续分段并拒绝签发共享收据`;
			}
			if (canaryExpectedHostEnvKey === null) {
				canaryExpectedHostEnvKey = input.environmentOverrides
					? computeValidationRuntimeEnvironment(input.worktreePath, {
							dependencyScope: rootTestsDependencyScope,
						}).environmentKeySha256
					: currentEnv.environmentKeySha256;
			}
		} catch (error) {
			return `root-tests 分段 ${phaseLabel} 无法核验依赖环境指纹：${error instanceof Error ? error.message : String(error)}`;
		}
		return null;
	};

	try {
		const command = input.argv[0] ?? "npm";
		let combinedStdout = "";
		let combinedStderr = "";
		const mergedFailingFiles = new Set<string>();
		const failedSegmentSummaries: string[] = [];
		let firstNonZeroExitCode: number | null = null;
		let abortingExitCode: number | null = null;
		let abortedNonConclusive = false;
		let priorVerifiedFailure = false;
		let policyViolation = false;
		let confirmedMutation = false;
		let incompleteReport = false;
		let integrityDriftReason: string | null = null;
		let completedSegments = 0;
		const sourceIntegration = emptyIntegrationCounts();
		let countedSegments = 0;

		for (const projectName of STAGED_FULL_ROOT_TEST_PROJECTS) {
			const beforeDrift = verifyIntegrity(`${projectName}:before`);
			if (beforeDrift) {
				integrityDriftReason = beforeDrift;
				combinedStderr += `${beforeDrift}\n`;
				break;
			}

			const segmentJsonReportPath = join(jsonReportDir, `${projectName}.json`);
			const segmentOutcomePath = join(jsonReportDir, `canary-outcome-${projectName}.json`);
			const segmentEnv: NodeJS.ProcessEnv = {
				...input.env,
				KANBAN_TEST_STAGE: projectName,
				[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR]: "heavy-test",
				[CANARY_OUTCOME_FILE_ENV_VAR]: segmentOutcomePath,
			};
			// 仅受控透传 train_recovery 优先级（用于主线红灯恢复复验），其余一律清除防外部意外提权
			if (input.env[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR] !== "train_recovery") {
				delete segmentEnv[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR];
			}
			if (!baselineHasPackagedArtifact && baselineSnapshot && canaryExpectedHostEnvKey) {
				segmentEnv[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR] =
					formatCleanTreeBaselineFingerprint(baselineSnapshot);
				segmentEnv[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR] = canaryExpectedHostEnvKey;
			} else {
				delete segmentEnv[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR];
				delete segmentEnv[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR];
			}

			const segmentArgv = [
				...rootProjectCommand(input, command, completedSegments, baselineHasPackagedArtifact),
				"--project",
				projectName,
				"--reporter=default",
				"--reporter=json",
				...reporterArgs(input),
				`--outputFile=${segmentJsonReportPath}`,
			];
			await input.onSegment?.(projectName, "running");
			const segmentStarted = Date.now();
			const segmentResult = await spawnStageChildProcess({
				stage: input.stage,
				worktreePath: input.worktreePath,
				argv: segmentArgv,
				segment: projectName,
				reportPath: segmentJsonReportPath,
				env: segmentEnv,
				metrics: input.metrics,
				onStageProcessStarted: input.onStageProcessStarted,
				onStageProcessExited: input.onStageProcessExited,
			});

			combinedStdout += formatStagedSegmentOutput(projectName, segmentResult.stdout);
			combinedStderr += formatStagedSegmentOutput(projectName, segmentResult.stderr);

			const structuredOutcome = readCanaryStructuredOutcome(segmentOutcomePath);
			const parsedReport = parseVitestJsonReportStrict(segmentJsonReportPath, input.worktreePath);
			if (
				projectName.startsWith("runtime-integration-") &&
				parsedReport.ok &&
				countSourceIntegrationSegment(
					sourceIntegration,
					parsedReport.testResults,
					input.worktreePath,
					Date.now() - segmentStarted,
				)
			) {
				countedSegments++;
			}
			const segmentAbortedBySignalOrInfra =
				isAbortingSegmentExitCode(segmentResult.exitCode) ||
				structuredOutcome?.spawnError === true ||
				(structuredOutcome !== null && structuredOutcome.originalChildSignal !== null) ||
				(structuredOutcome !== null && isAbortingSegmentExitCode(structuredOutcome.exitCode)) ||
				(structuredOutcome !== null &&
					structuredOutcome.originalChildExitCode !== null &&
					isAbortingSegmentExitCode(structuredOutcome.originalChildExitCode));

			if (segmentAbortedBySignalOrInfra) {
				const resolvedAbortCode = structuredOutcome?.originalChildSignal
					? signalToExitCode(structuredOutcome.originalChildSignal)
					: isAbortingSegmentExitCode(segmentResult.exitCode)
						? segmentResult.exitCode
						: structuredOutcome && isAbortingSegmentExitCode(structuredOutcome.exitCode)
							? structuredOutcome.exitCode
							: structuredOutcome?.originalChildExitCode != null &&
									isAbortingSegmentExitCode(structuredOutcome.originalChildExitCode)
								? structuredOutcome.originalChildExitCode
								: 126;
				abortingExitCode = resolvedAbortCode;
				abortedNonConclusive = true;
				failedSegmentSummaries.push(
					formatFocusedSegmentFailureExcerpt(
						projectName,
						segmentResult.stdout,
						segmentResult.stderr,
						resolvedAbortCode,
					),
				);
				break;
			}

			if (!structuredOutcome) {
				if (segmentResult.exitCode !== 0) {
					// 静态测试安全策略在启动 canary 前即可拦下真实违规。它始终阻断，且不进入条件采纳。
					if (
						segmentResult.exitCode === 1 &&
						/(?:^|\n)(?:policy-violation: |[^\n]+:\d+:\d+ \[[a-z-]+\] )/u.test(segmentResult.stderr)
					)
						policyViolation = true;
					const excerpt = formatFocusedSegmentFailureExcerpt(
						projectName,
						segmentResult.stdout,
						segmentResult.stderr,
						segmentResult.exitCode,
					);
					integrityDriftReason = `root-tests 分段 ${projectName} 在进入 canary 前失败（exitCode=${segmentResult.exitCode}，未生成 canary 结果文件），中止后续分段并拒绝签发共享收据：${excerpt}`;
				} else {
					integrityDriftReason = `root-tests 分段 ${projectName} 退出码为 0 但缺少或损坏 canary 结构化结果文件，中止后续分段并拒绝签发共享收据`;
				}
				combinedStderr += `${integrityDriftReason}\n`;
				break;
			}
			if (structuredOutcome.canaryDrifted) {
				confirmedMutation = Boolean(
					structuredOutcome.mutationCategories?.some((category) => category !== "evidence-unavailable"),
				);
				integrityDriftReason = `root-tests 分段 ${projectName} 检测到 invoking repository 漂移（canaryDrifted=true, categories=${structuredOutcome.mutationCategories?.join(",") ?? "unknown"}），中止后续分段并拒绝签发共享收据`;
				combinedStderr += `${integrityDriftReason}\n`;
				break;
			}
			if (
				!baselineHasPackagedArtifact &&
				(structuredOutcome.postSlotBaselineMatched !== true || structuredOutcome.postExecBaselineMatched !== true)
			) {
				integrityDriftReason = `root-tests 分段 ${projectName} 持槽基线核验失败（postSlot=${String(structuredOutcome.postSlotBaselineMatched)}, postExec=${String(structuredOutcome.postExecBaselineMatched)}），疑似排队或执行期间工作树/依赖环境漂移，中止后续分段并拒绝签发共享收据`;
				combinedStderr += `${integrityDriftReason}\n`;
				break;
			}

			const canaryReportedNonZero =
				structuredOutcome.exitCode !== 0 ||
				(structuredOutcome.originalChildExitCode !== null && structuredOutcome.originalChildExitCode !== 0);
			if (segmentResult.exitCode === 0 && canaryReportedNonZero) {
				integrityDriftReason = `root-tests 分段 ${projectName} 外层退出码为 0 但 canary 记录非零退出（exitCode=${structuredOutcome.exitCode}, originalChildExitCode=${String(structuredOutcome.originalChildExitCode)}），按 fail-closed 拒绝判绿与签发共享收据`;
				combinedStderr += `${integrityDriftReason}\n`;
				break;
			}

			if (segmentResult.exitCode === 0 && !parsedReport.ok) {
				integrityDriftReason = `root-tests 分段 ${projectName} 退出码为 0 但缺少或无法解析 Vitest JSON 报告（${parsedReport.reason}），按 fail-closed 拒绝判绿与签发共享收据`;
				combinedStderr += `${integrityDriftReason}\n`;
				break;
			}
			if (segmentResult.exitCode === 0 && parsedReport.ok && parsedReport.reportIndicatesFailure) {
				integrityDriftReason = `root-tests 分段 ${projectName} 外层退出码为 0 但 Vitest JSON 报告存在失败标记或异常条目，按 fail-closed 拒绝判绿与签发共享收据`;
				combinedStderr += `${integrityDriftReason}\n`;
				break;
			}

			const segmentFailed =
				segmentResult.exitCode !== 0 ||
				canaryReportedNonZero ||
				(parsedReport.ok && parsedReport.reportIndicatesFailure);
			if (segmentFailed) {
				const segmentFailureCode =
					segmentResult.exitCode !== 0
						? segmentResult.exitCode
						: structuredOutcome.exitCode !== 0
							? structuredOutcome.exitCode
							: (structuredOutcome.originalChildExitCode ?? 1);
				if (firstNonZeroExitCode === null) {
					firstNonZeroExitCode = segmentFailureCode;
				}
				failedSegmentSummaries.push(
					formatFocusedSegmentFailureExcerpt(
						projectName,
						segmentResult.stdout,
						segmentResult.stderr,
						segmentFailureCode,
					),
				);
			}
			await input.onSegment?.(projectName, segmentFailed ? "failed" : "passed");
			completedSegments += 1;

			const afterDrift = verifyIntegrity(`${projectName}:after`);
			if (afterDrift) {
				integrityDriftReason = afterDrift;
				combinedStderr += `${afterDrift}\n`;
				break;
			}
			if (segmentFailed) {
				if (
					(parsedReport.ok && parsedReport.reportIndicatesFailure) ||
					(segmentResult.exitCode === 1 && !isInfrastructureExit(segmentResult))
				) {
					priorVerifiedFailure = true;
					if (parsedReport.ok) for (const file of parsedReport.failingTestFiles) mergedFailingFiles.add(file);
				} else incompleteReport = true;
			}
		}

		abortedNonConclusive ||= incompleteReport;
		const integrityDrifted = integrityDriftReason !== null && !policyViolation;
		const allSegmentsPassed =
			!integrityDrifted &&
			!abortedNonConclusive &&
			completedSegments === STAGED_FULL_ROOT_TEST_PROJECTS.length &&
			firstNonZeroExitCode === null &&
			mergedFailingFiles.size === 0;
		const finalExitCode = allSegmentsPassed
			? 0
			: abortedNonConclusive
				? (abortingExitCode ?? 143)
				: integrityDrifted
					? 1
					: (firstNonZeroExitCode ?? 1);
		const errorSummary = policyViolation
			? integrityDriftReason
			: allSegmentsPassed
				? null
				: (integrityDriftReason ?? (failedSegmentSummaries.length > 0 ? failedSegmentSummaries.join("\n") : null));

		return {
			exitCode: finalExitCode,
			...(countedSegments === 2 ? { sourceIntegration } : {}),
			completedRootProjects: STAGED_FULL_ROOT_TEST_PROJECTS.slice(0, completedSegments),
			stdout: combinedStdout,
			stderr: combinedStderr,
			durationMs: Date.now() - startedAt,
			failingTestFiles: [...mergedFailingFiles].sort(),
			...(integrityDrifted ? { integrityDrifted: true, integrityDriftReason } : {}),
			...(abortedNonConclusive ? { abortedNonConclusive: true } : {}),
			...(priorVerifiedFailure ? { priorVerifiedFailure: true } : {}),
			...(confirmedMutation ? { confirmedMutation: true } : {}),
			...(policyViolation ? { policyViolation: true } : {}),
			...(errorSummary ? { errorSummary } : {}),
		};
	} finally {
		await rm(jsonReportDir, { recursive: true, force: true });
	}
}

export async function defaultStageExecutor(
	input: MainlineTrainStageExecutionInput,
): Promise<MainlineTrainStageExecutionOutput> {
	if (input.stage === "root-tests") {
		return await executeStagedRootTestsStage(input);
	}

	const startedAt = Date.now();
	const capturesVitestJson = input.stage === "web:test";
	const jsonReportDir = capturesVitestJson
		? join(tmpdir(), `cline-kanban-train-vitest-${process.pid}-${randomUUID().slice(0, 8)}`)
		: null;
	const jsonReportPath = jsonReportDir ? join(jsonReportDir, "vitest-results.json") : null;
	if (jsonReportDir) mkdirSync(jsonReportDir, { recursive: true });

	try {
		const effectiveArgv =
			capturesVitestJson && jsonReportPath
				? [
						input.argv[0] ?? "npm",
						"run",
						"web:test:full",
						"--",
						"--reporter=default",
						"--reporter=json",
						...reporterArgs(input),
						`--outputFile=${jsonReportPath}`,
					]
				: [...input.argv];

		const result = await spawnStageChildProcess({
			stage: input.stage,
			worktreePath: input.worktreePath,
			argv: effectiveArgv,
			reportPath: jsonReportPath ?? undefined,
			env: input.env,
			metrics: input.metrics,
			onStageProcessStarted: input.onStageProcessStarted,
			onStageProcessExited: input.onStageProcessExited,
		});

		let failingTestFiles: string[] = [];
		if (jsonReportPath) {
			const parsedReport = parseVitestJsonReportStrict(jsonReportPath, input.worktreePath);
			if (parsedReport.ok) {
				failingTestFiles = parsedReport.failingTestFiles;
				if (result.exitCode === 0 && parsedReport.reportIndicatesFailure) {
					const reason =
						"web:test 外层退出码为 0 但 Vitest JSON 报告存在失败标记或异常条目，按 fail-closed 拒绝判绿与签发共享收据";
					return {
						exitCode: 1,
						stdout: result.stdout,
						stderr: `${result.stderr}${result.stderr && !result.stderr.endsWith("\n") ? "\n" : ""}${reason}\n`,
						durationMs: Date.now() - startedAt,
						failingTestFiles,
						integrityDrifted: true,
						integrityDriftReason: reason,
						errorSummary: reason,
					};
				}
			} else if (result.exitCode === 0) {
				const reason = `web:test 退出码为 0 但缺少或无法解析 Vitest JSON 报告（${parsedReport.reason}），按 fail-closed 拒绝判绿与签发共享收据`;
				return {
					exitCode: 1,
					stdout: result.stdout,
					stderr: `${result.stderr}${result.stderr && !result.stderr.endsWith("\n") ? "\n" : ""}${reason}\n`,
					durationMs: Date.now() - startedAt,
					failingTestFiles: [],
					integrityDrifted: true,
					integrityDriftReason: reason,
					errorSummary: reason,
				};
			}
		}
		return {
			...result,
			durationMs: Date.now() - startedAt,
			failingTestFiles,
			...(result.exitCode !== 0 && !failingTestFiles.length && isInfrastructureExit(result)
				? { abortedNonConclusive: true }
				: {}),
		};
	} finally {
		if (jsonReportDir) await rm(jsonReportDir, { recursive: true, force: true });
	}
}

/** 回退版本只能凭候选所需的完整阶段及其收据推进严格水位。外围报告不参与判断。 */
export function hasCompleteTrainReceipts(stages: readonly MainlineTrainStageOutcome[], requiresBrowser: boolean) {
	const required = new Set<MainlineTrainStageName>(CORE_COMMIT_VALIDATION_SUITES.map((suite) => suite.suiteScope));
	if (requiresBrowser) required.add("packaged-browser-acceptance");
	return (
		stages.length === required.size &&
		stages.every(
			(stage) =>
				(stage.status === "passed" || stage.status === "reused") &&
				stage.exitCode === 0 &&
				!stage.failingTestFiles.length &&
				Boolean(stage.receiptPath) &&
				required.delete(stage.stage),
		)
	);
}

/** 旧控制器需要可持久复核的双层实测来源，临时输出、缺层或已被更新失败覆盖的收据不能晋升。 */
export async function hasCompleteBrowserEvidence(
	receiptPath: string,
	sourceIdentity: PackagedBrowserAcceptanceSourceIdentity,
	expectedSpecFingerprintSha256: string,
	storeDirectory: string | undefined,
	env: NodeJS.ProcessEnv,
) {
	try {
		const evidence = verifyPackagedBrowserAcceptanceReceiptIntegrity(JSON.parse(readFileSync(receiptPath, "utf8")));
		if (
			!evidence.ok ||
			evidence.receipt.overallStatus !== "passed" ||
			evidence.receipt.sourceIdentity?.treeOid !== sourceIdentity.treeOid ||
			evidence.receipt.sourceIdentity.contentManifestSha256 !== sourceIdentity.contentManifestSha256
		)
			return false;
		const usable = await discoverAndEvaluatePackagedBrowserAcceptanceReuse({
			artifactIdentity: evidence.receipt.artifactIdentity,
			sourceIdentity,
			expectedSpecFingerprintSha256,
			storeDirectory,
			env,
		});
		return Boolean(usable.reusableLayerA && usable.reusableLayerB && !usable.hasUnresolvedBrowserFailureForArtifact);
	} catch {
		return false;
	}
}

async function defaultPackagedBrowserAcceptanceExecutor(
	input: MainlineTrainPackagedBrowserAcceptanceInput,
): Promise<RunPackagedBrowserAcceptanceResult> {
	// 历史提交可能不含新验收套件，此时借用当前宿主仓库的测试套件，但候选依赖始终严格绑定 input.worktreePath。
	const harnessRepoRoot = resolvePackagedBrowserHarnessRepositoryRoot(
		input.worktreePath,
		trainHostRepositoryRoot(import.meta.url),
	);

	// 浏览器回执只覆盖浏览器验收。即使命中，两组打包集成用例也要用本趟构建实跑。
	const expectedSpecFingerprintSha256 = await computePackagedBrowserSpecFingerprintSha256(harnessRepoRoot);
	const preBuildReuse = input.disableReuse
		? null
		: await discoverPreBuildReusableTrainReceiptBySourceTree({
				sourceIdentity: input.sourceIdentity,
				expectedSpecFingerprintSha256,
				targetRuntimePlatform: input.targetRuntimePlatform,
				storeDirectory: input.receiptStoreDirectory,
				env: input.env,
			});
	const webUiDistDir = join(input.ephemeralBuildRootDirectory, "web-ui-dist");
	const distDir = join(input.ephemeralBuildRootDirectory, "dist");
	const receiptOutPath = join(input.ephemeralBuildRootDirectory, "train-browser-acceptance-receipt.json");
	await mkdir(input.ephemeralBuildRootDirectory, { recursive: true, mode: 0o700 });
	const buildEnv: NodeJS.ProcessEnv = {
		...input.env,
		KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY: webUiDistDir,
		KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY: distDir,
	};
	const buildResult = await spawnStageChildProcess({
		stage: "packaged-browser-acceptance",
		worktreePath: input.worktreePath,
		argv: ["npm", "run", input.validatedWebTypes && supportsTrainBuild(input.worktreePath) ? "build:train" : "build"],
		segment: "build",
		env: buildEnv,
		metrics: input.metrics,
		onStageProcessStarted: input.onStageProcessStarted,
		onStageProcessExited: input.onStageProcessExited,
	});
	if (buildResult.exitCode !== 0) {
		const Failure = isInfrastructureExit(buildResult) ? Error : TrainBuildFailure;
		throw new Failure(
			`主线列车隔离构建生产包失败 (exitCode=${buildResult.exitCode}): ${(buildResult.stderr || buildResult.stdout).trim().slice(-800)}`,
		);
	}

	const startedAtIso = new Date().toISOString();
	const tests = await runPackagedIntegration({
		root: input.ephemeralBuildRootDirectory,
		worktreePath: input.worktreePath,
		env: { ...input.env, KANBAN_OBSERVED_TRAIN_ID: input.runId },
		execute: (command) =>
			spawnStageChildProcess({
				...command,
				stage: "packaged-browser-acceptance",
				worktreePath: input.worktreePath,
				metrics: input.metrics,
				onStageProcessStarted: input.onStageProcessStarted,
				onStageProcessExited: input.onStageProcessExited,
			}),
	});
	input.onPackagedTests(tests, startedAtIso);
	if (preBuildReuse) {
		return {
			receipt: preBuildReuse.receipt,
			storeReceiptPath: preBuildReuse.receiptPath,
			explicitOutputPath: null,
			reusedLayerA: true,
			reusedLayerB: true,
		};
	}

	// 通过单一 detached 进程组 leader（spawnStageChildProcess）拉起生产包浏览器验收 CLI，
	// 并注入 KANBAN_PACKAGED_BROWSER_INHERIT_PROCESS_GROUP=1 使静态服/隔离运行时/Playwright/Chromium 共享同一 PGID，
	// 确保列车被 SIGKILL 后下一班列车对单一 PGID 一锅端彻底回收，零孤儿泄漏。
	const cliScriptPath = join(harnessRepoRoot, "scripts", "run-packaged-browser-acceptance.ts");
	const cliArgs = [
		"--import",
		"tsx",
		cliScriptPath,
		"--dist-dir",
		distDir,
		"--repo-root",
		harnessRepoRoot,
		"--candidate-runtime-root",
		input.worktreePath,
		"--producer",
		"mainline-test-train",
		"--producer-run-id",
		input.runId,
		"--source-commit-sha",
		input.sourceIdentity.commitSha,
		"--source-tree-oid",
		input.sourceIdentity.treeOid,
		"--source-content-manifest-sha256",
		input.sourceIdentity.contentManifestSha256,
		"--receipt-out",
		receiptOutPath,
		...(input.receiptStoreDirectory ? ["--receipt-store-dir", input.receiptStoreDirectory] : []),
		...(input.disableReuse ? ["--no-reuse"] : []),
	];
	const release = await reserveDependencies("read");
	const cliResult = await spawnStageChildProcess({
		stage: "packaged-browser-acceptance",
		worktreePath: harnessRepoRoot,
		argv: [process.execPath, ...cliArgs],
		env: {
			...input.env,
			KANBAN_PACKAGED_BROWSER_INHERIT_PROCESS_GROUP: "1",
		},
		metrics: input.metrics,
		onStageProcessStarted: input.onStageProcessStarted,
		onStageProcessExited: input.onStageProcessExited,
	}).finally(release);
	if (!existsSync(receiptOutPath)) {
		throw new Error(
			`主线列车生产包浏览器验收未产出回执 (exitCode=${cliResult.exitCode}): ${(cliResult.stderr || cliResult.stdout).trim().slice(-800)}`,
		);
	}
	const receipt: PackagedBrowserAcceptanceReceipt = packagedBrowserAcceptanceReceiptSchema.parse(
		JSON.parse(readFileSync(receiptOutPath, "utf8")),
	);
	if (cliResult.exitCode !== 0 && receipt.overallStatus === "passed")
		throw new Error("浏览器验收退出码与通过回执不一致");
	let storeReceiptPath = receiptOutPath;
	let reusedLayerA = receipt.checks.mockPackagedE2e.status === "reused";
	let reusedLayerB = receipt.checks.isolatedRealRuntimeSmoke.status === "reused";
	try {
		const summaryJson = JSON.parse(cliResult.stdout.trim()) as {
			storeReceiptPath?: unknown;
			reusedLayerA?: unknown;
			reusedLayerB?: unknown;
		};
		if (typeof summaryJson.storeReceiptPath === "string") storeReceiptPath = summaryJson.storeReceiptPath;
		if (typeof summaryJson.reusedLayerA === "boolean") reusedLayerA = summaryJson.reusedLayerA;
		if (typeof summaryJson.reusedLayerB === "boolean") reusedLayerB = summaryJson.reusedLayerB;
	} catch {
		// keep receiptOutPath fallback
	}
	return {
		receipt,
		storeReceiptPath,
		explicitOutputPath: receiptOutPath,
		reusedLayerA,
		reusedLayerB,
	};
}

export async function runMainlineTestTrain(options: {
	repositoryPath: string;
	baseRef?: string;
	targetCommitRef?: string;
	/** 完整部署前验只接受拒绝之后实跑的根测试收据。 */
	rerunRootTests?: boolean;
	/** 仅供一次性隔离仓库做冷对照。临时水位用于锁内复跑，不允许与远端主线或协调仓交互。 */
	isolatedComparison?: boolean;
	/**
	 * 部署候选的独立检出目录。提供后，仅当本趟既能推进水位、收据又能被该候选直接复用时才执行；
	 * 否则立即返回 `not_eligible`，避免部署白等一趟用不上的全量。
	 */
	deploymentCandidateCheckoutPath?: string;
	stateRootDirectory?: string;
	receiptStoreRootDirectory?: string;
	packagedBrowserAcceptanceReceiptStoreDir?: string;
	env?: NodeJS.ProcessEnv;
	environmentOverrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
	};
	stages?: readonly MainlineTrainStageName[];
	stageExecutor?: MainlineTrainStageExecutor;
	packagedBrowserAcceptanceExecutor?: MainlineTrainPackagedBrowserAcceptanceExecutor;
	stopOnFirstFailure?: boolean;
	automatic?: boolean;
	ordinaryIntervalMinutes?: number;
	retryTarget?: string;
	resourcePriority?: "normal" | "train_recovery";
	onLockAcquiredTargetResolved?: (context: {
		runId: string;
		targetCommitSha: string;
		targetTreeOid: string;
		rootEnvironmentKeySha256: string;
		webEnvironmentKeySha256: string;
	}) => Promise<{ proceed?: boolean } | undefined> | { proceed?: boolean } | undefined;
	onFailureInsideLock?: (context: {
		runRecord: MainlineTrainRunRecord;
		isolatedWorktreePath: string;
	}) => Promise<string | null>;
}): Promise<RunMainlineTestTrainResult> {
	const repositoryPath = resolve(options.repositoryPath);
	const baseRef = options.baseRef ?? "main";
	const env = options.env ?? process.env;
	const gitCommonDirectory = resolveGitCommonDirectory(repositoryPath, env);
	const stable = isStableController();
	const canonicalRun =
		baseRef === "main" &&
		!options.isolatedComparison &&
		!options.stages &&
		!options.deploymentCandidateCheckoutPath &&
		!options.stageExecutor &&
		!options.packagedBrowserAcceptanceExecutor &&
		mainControllerGitDirectory(repositoryPath) === gitCommonDirectory;
	const currentController = canonicalRun && !stable ? controllerSource(gitCommonDirectory) : null;
	const platformKey = computeValidationRuntimeEnvironment(repositoryPath, {
		...options.environmentOverrides,
		dependencyScope: "root",
	}).platformKey;
	const runId = `train-${Date.now()}-${randomUUID().slice(0, 8)}`;

	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({
		gitCommonDirectory,
		stateRootDirectory: options.stateRootDirectory,
		env,
	});

	const startedAtMs = Date.now();
	const startedAtIso = new Date(startedAtMs).toISOString();
	const launchdRuntime = inspectLaunchdRuntimeMetadata({ env });
	if (
		options.isolatedComparison &&
		(!options.stateRootDirectory ||
			!options.receiptStoreRootDirectory ||
			!options.packagedBrowserAcceptanceReceiptStoreDir ||
			!options.targetCommitRef ||
			runGit(repositoryPath, ["remote"], env).trim())
	)
		throw new Error("对照执行需要独立状态、收据与无远端的临时仓库");
	const publicRef = options.isolatedComparison ? null : await publicMainRef(repositoryPath, baseRef);
	const publicTip = publicRef ? await fetchPublicMain(repositoryPath, publicRef) : null;
	if (publicRef && !publicTip) throw new Error("无法核实远端列车基线。");
	const targetRef = options.targetCommitRef ?? publicTip ?? `refs/heads/${baseRef}`;
	const targetCommitSha = runGit(repositoryPath, ["rev-parse", "--verify", `${targetRef}^{commit}`], env).trim();
	const targetTreeOid = runGit(repositoryPath, ["rev-parse", "--verify", `${targetCommitSha}^{tree}`], env).trim();

	const baseRefCommitSha = options.targetCommitRef
		? (publicTip ?? runGit(repositoryPath, ["rev-parse", "--verify", `refs/heads/${baseRef}^{commit}`], env).trim())
		: targetCommitSha;

	const scope = { gitCommonDirectory, platformKey, baseRef, stateRootDirectory: options.stateRootDirectory, env };
	const lockResult = await registerTrain(scope, runId, targetCommitSha, options.retryTarget === targetCommitSha);
	if (!lockResult.acquired) return { outcome: "already_running", holder: lockResult.holder };
	const progress = createTrainProgress(
		repoStateDir,
		{ runId, baseRef, platformKey, target: targetCommitSha, started: startedAtMs },
		env,
	);
	const executionKey = lockResult.key;
	const executionScope = { ...scope, platformKey: executionKey, runId };
	let recoveryCheckout: ReturnType<typeof createTemporaryValidationWorktree> | undefined;
	let environmentKey: string | undefined;
	let finishLease: ((result: "failed" | "passed" | "aborted") => Promise<boolean | "unknown">) | undefined;
	let watchdog: NodeJS.Timeout | undefined;
	let shadow: ReturnType<typeof observeTrainSelection> | undefined;
	const metrics: StageMetrics[] = [];
	const retriedStages: string[] = [];
	let browserReuse: { layerA: boolean; layerB: boolean } | null = null;
	const stageLifecycle = {
		metrics: options.isolatedComparison ? undefined : metrics,
		onStageProcessStarted: (pid: number) => {
			recordActiveTrainStageProcessGroupSync({ ...executionScope, pgid: pid, pid });
			void lockResult.progress("stage").catch(() => {});
			// 每次取得新分段都重新计时。只终止当前进程确证仍拥有的组。
			watchdog = setTimeout(() => terminateOwnActiveTrainStageProcessGroupSync(executionScope), 120 * 60_000);
			watchdog.unref();
		},
		onStageProcessExited: () => {
			clearTimeout(watchdog);
			clearActiveTrainStageProcessGroupSync(executionScope);
		},
	};
	try {
		await progress.mark("checkout", "running");
		const recordHealth = async (
			kind: "green" | "failed" | "interrupted" | "environment_blocked" | "integrity",
			causes?: TrainEnvironmentCause[],
		) => {
			if (
				options.stages ||
				targetCommitSha !== baseRefCommitSha ||
				(options.deploymentCandidateCheckoutPath && options.rerunRootTests)
			)
				return;
			// 触发器始终按主仓计算快照键；从自带依赖的工作树启动时也须一致，否则主仓补装后会误命中本次退避。
			const environmentSourcePath = resolveValidationDependencySource(repositoryPath, gitCommonDirectory);
			const snapshot = computeReverifySnapshotKey({
				...scope,
				targetTreeOid,
				rootEnvironmentKeySha256: computeValidationRuntimeEnvironment(environmentSourcePath, {
					...options.environmentOverrides,
					dependencyScope: "root",
				}).environmentKeySha256,
				webEnvironmentKeySha256: existsSync(join(environmentSourcePath, "web-ui", "package.json"))
					? computeValidationRuntimeEnvironment(environmentSourcePath, {
							...options.environmentOverrides,
							dependencyScope: "web",
						}).environmentKeySha256
					: null,
			});
			await observeTrainOutcome(scope, {
				target: targetCommitSha,
				snapshot,
				started: startedAtMs,
				runId,
				kind,
				causes,
			});
		};
		const existingState = await readPlatformMainlineTrainStateDetailed(scope);
		const existingPlatformSlot = existingState.slot.kind === "valid" ? existingState.slot.value : null;
		const existingPlatformWatermark = existingPlatformSlot?.watermark ?? null;
		const existingLatestRun = existingState.latestRun?.kind === "valid" ? existingState.latestRun.value : null;
		const previousWatermarkCommitSha = existingPlatformWatermark?.lastGreenCommitSha ?? null;
		if (
			stable &&
			(existingState.corruptedReason ||
				(previousWatermarkCommitSha &&
					(tryRunGit(
						repositoryPath,
						["--no-replace-objects", "rev-parse", "--verify", `${previousWatermarkCommitSha}^{tree}`],
						env,
					) !== existingPlatformWatermark?.lastGreenTreeOid ||
						tryRunGit(
							repositoryPath,
							[
								"--no-replace-objects",
								"merge-base",
								"--is-ancestor",
								previousWatermarkCommitSha,
								baseRefCommitSha,
							],
							env,
						) === null)))
		) {
			await recordHealth("integrity");
			return {
				outcome: "environment_blocked",
				targetCommitSha,
				missingHostTools: [
					{ tool: "coordination", reason: "旧执行器无法核实原平台水位和主线祖先链，保留待验区间" },
				],
			};
		}
		const batchedCommitShas = resolveBatchedCommits(repositoryPath, previousWatermarkCommitSha, targetCommitSha, env);

		const watermarkCanAdvance = canAdvanceWatermarkToTarget({
			repositoryPath,
			baseRefCommitSha,
			previousWatermarkSha: previousWatermarkCommitSha,
			latestFailedCommitSha: existingLatestRun?.status === "failed" ? existingLatestRun.targetCommitSha : null,
			targetCommitSha,
			env,
		});
		// 部署恢复必须固定旧提交和原安装。仅允许同仓主线祖先，且不能把新主仓的包混入旧树。
		const reverify =
			!!options.rerunRootTests &&
			!!options.targetCommitRef &&
			!options.stages &&
			baseRef === "main" &&
			tryRunGit(
				repositoryPath,
				["--no-replace-objects", "merge-base", "--is-ancestor", targetCommitSha, baseRefCommitSha],
				env,
			) !== null;
		const originalCommon =
			options.rerunRootTests && options.deploymentCandidateCheckoutPath
				? tryRunGit(
						options.deploymentCandidateCheckoutPath,
						["rev-parse", "--path-format=absolute", "--git-common-dir"],
						env,
					)
				: null;
		if (
			options.rerunRootTests &&
			options.deploymentCandidateCheckoutPath &&
			(!reverify ||
				tryRunGit(options.deploymentCandidateCheckoutPath, ["rev-parse", "--show-prefix"], env) !== "" ||
				!originalCommon ||
				(await realpath(originalCommon).catch(() => null)) !== gitCommonDirectory ||
				tryRunGit(options.deploymentCandidateCheckoutPath, ["rev-parse", "HEAD"], env)?.trim() !== targetCommitSha)
		) {
			return { outcome: "not_eligible", targetCommitSha, reason: "部署复验必须使用同仓同提交的主线候选" };
		}
		if (options.deploymentCandidateCheckoutPath && !watermarkCanAdvance && !reverify) {
			return {
				outcome: "not_eligible",
				targetCommitSha,
				reason: `提交不在 ${baseRef} 链上，或早于当前绿灯水位 ${previousWatermarkCommitSha ?? "（无）"}，或更新的提交已有失败记录`,
			};
		}

		const orphanReaped = await reapOrphanTrainStageProcessGroupIfAlive({
			gitCommonDirectory,
			platformKey: executionKey,
			stateRootDirectory: options.stateRootDirectory,
			env,
		});
		if (!orphanReaped) return { outcome: "already_running", holder: null };

		if (reverify && options.deploymentCandidateCheckoutPath) {
			recoveryCheckout = createTemporaryValidationWorktree(
				options.deploymentCandidateCheckoutPath,
				gitCommonDirectory,
				targetCommitSha,
				"task",
				join(repoStateDir, "recovery-worktrees"),
			);
			process.once("exit", recoveryCheckout.remove);
		}
		const isolatedWorktreePath = recoveryCheckout?.path ?? join(repoStateDir, "worktrees", executionKey);
		if (!recoveryCheckout)
			prepareIsolatedTrainWorktree({
				sourceRepositoryPath: repositoryPath,
				gitCommonDirectory,
				worktreePath: isolatedWorktreePath,
				targetCommitSha,
				env,
			});

		const computeIsolatedEnv = (dependencyScope: ValidationDependencyScope): ValidationRuntimeEnvironment =>
			computeValidationRuntimeEnvironment(isolatedWorktreePath, {
				...options.environmentOverrides,
				dependencyScope,
			});
		if (options.deploymentCandidateCheckoutPath) {
			const dependenciesMatch =
				computeIsolatedEnv("web").environmentKeySha256 ===
				computeValidationRuntimeEnvironment(options.deploymentCandidateCheckoutPath, {
					...options.environmentOverrides,
					dependencyScope: "web",
				}).environmentKeySha256;
			// 环境指纹只记录当前进程的 ABI；列车实际使用主仓的原生模块，须用本趟的 Node 实际加载一次。
			const nativeProbe = existsSync(join(isolatedWorktreePath, "node_modules", "better-sqlite3"))
				? probeExternalNodeExecutableAbi(process.execPath, isolatedWorktreePath, env)
				: null;
			const reason = !dependenciesMatch
				? "候选独立安装的依赖与主仓已安装依赖不一致，列车收据无法复用"
				: nativeProbe && !nativeProbe.compatible
					? `主仓原生依赖无法在部署使用的 Node 中加载：${nativeProbe.failureReason}`
					: null;
			if (reason) return { outcome: "not_eligible", targetCommitSha, reason };
		}
		const selectedSet = options.stages ? new Set(options.stages) : null;
		const requiresPackagedBrowserStage =
			Boolean(options.packagedBrowserAcceptanceExecutor) ||
			declaresPlaywrightWebUi(isolatedWorktreePath) ||
			hasPackagedBrowserAcceptanceHarness(isolatedWorktreePath);
		const shouldRunPackagedBrowserStage =
			requiresPackagedBrowserStage && (!selectedSet || selectedSet.has("packaged-browser-acceptance"));
		const missingHostTools = [
			...findMissingFullTestSuiteHostTools({ repositoryPath: isolatedWorktreePath, env }),
			...findInstalledDependencyLockfileMismatches(isolatedWorktreePath),
		];
		// 回退进程加载的是封存的原生模块，不能用自身的 ABI 探针替代候选依赖检查。
		const causes: TrainEnvironmentCause[] = missingHostTools.map(({ tool }) => tool);
		if (stable) {
			const probe = probeExternalNodeExecutableAbi(process.execPath, isolatedWorktreePath, env);
			if (!probe.compatible) {
				causes.push("native_abi");
				missingHostTools.push({ tool: "node_modules", reason: "当前候选的原生依赖无法在列车 Node 环境中加载" });
			}
		}
		if (
			stable &&
			(!compatibleTrainController(isolatedWorktreePath) ||
				(requiresPackagedBrowserStage && !hasPackagedBrowserAcceptanceHarness(isolatedWorktreePath)))
		) {
			await recordHealth("environment_blocked", ["coordination"]);
			return {
				outcome: "environment_blocked",
				targetCommitSha,
				missingHostTools: [{ tool: "coordination", reason: "稳定列车执行器不支持当前候选的验证或证明契约" }],
			};
		}
		if (shouldRunPackagedBrowserStage && !options.packagedBrowserAcceptanceExecutor) {
			// 浏览器验收排在耗时的根测试之后，缺 Chromium 必须在开跑前发现，否则会白跑全量并留下假红灯。
			const browserPreflight = await preflightPackagedBrowserEnvironment({
				repoRootPath: resolvePackagedBrowserHarnessRepositoryRoot(
					isolatedWorktreePath,
					trainHostRepositoryRoot(import.meta.url),
				),
				nodeBinaryPath: process.execPath,
				env,
			});
			if (!browserPreflight.ok) {
				causes.push("chromium");
				missingHostTools.push({
					tool: "chromium",
					reason: browserPreflight.message ?? "Chromium 无法启动",
				});
			}
		}
		if (missingHostTools.length > 0) {
			await recordHealth("environment_blocked", causes);
			return { outcome: "environment_blocked", targetCommitSha, missingHostTools };
		}
		const baselineEnvByScope: Record<ValidationDependencyScope, ValidationRuntimeEnvironment> = {
			root: computeIsolatedEnv("root"),
			web: computeIsolatedEnv("web"),
			desktop: computeIsolatedEnv("desktop"),
		};
		if (
			!options.isolatedComparison &&
			!options.stages &&
			(await readCrossDeviceSyncConfig(repositoryPath)).coordinationRemote
		) {
			try {
				const device = (await readLocalInstanceIdentity())?.instanceId;
				if (!device) throw new Error("无法核实本机列车执行身份");
				const executionEnvironment = trainEnvironment(
					isolatedWorktreePath,
					baselineEnvByScope.root,
					baselineEnvByScope.web,
				);
				environmentKey = trainEnvironmentKey(executionEnvironment);
				const lease = await acquireTrainLease({
					repoPath: repositoryPath,
					baseRef,
					platformKey,
					commitOid: targetCommitSha,
					runId,
					device,
					source: options.deploymentCandidateCheckoutPath
						? "deployment"
						: options.automatic
							? "automatic"
							: "manual",
					ordinaryIntervalMinutes: options.ordinaryIntervalMinutes,
					environment: executionEnvironment,
				});
				if (!lease.acquired)
					return { outcome: "already_running", holder: null, coordinationDeferred: lease.reason };
				finishLease = lease.finish;
			} catch (error) {
				await recordHealth("environment_blocked", ["coordination"]);
				return {
					outcome: "environment_blocked",
					targetCommitSha,
					missingHostTools: [
						{ tool: "coordination", reason: error instanceof Error ? error.message : "无法核实跨设备执行资格" },
					],
				};
			}
		}
		if (options.onLockAcquiredTargetResolved) {
			const lockGateResult = await options.onLockAcquiredTargetResolved({
				runId,
				targetCommitSha,
				targetTreeOid,
				rootEnvironmentKeySha256: baselineEnvByScope.root.environmentKeySha256,
				webEnvironmentKeySha256: baselineEnvByScope.web.environmentKeySha256,
			});
			if (lockGateResult?.proceed === false) {
				return { outcome: "already_running", holder: null, preconditionAborted: true };
			}
		}
		let anyStageEnvDiverged = false;
		const candidateSnapshot = captureCleanCandidateTreeSnapshot(isolatedWorktreePath, targetCommitSha, env);
		const requiredStages = CORE_COMMIT_VALIDATION_SUITES.filter(
			(def) => !def.requiresWebUiDirectory || existsSync(join(isolatedWorktreePath, "web-ui", "package.json")),
		);
		const activeStages = requiredStages.filter((def) => !selectedSet || selectedSet.has(def.suiteScope));
		await progress.plan([
			...activeStages.map((def) => def.suiteScope),
			...(shouldRunPackagedBrowserStage ? ["packaged-browser-acceptance" as const] : []),
		]);
		const coversAllRequiredStages =
			activeStages.length === requiredStages.length &&
			requiredStages.every((req) => activeStages.some((act) => act.suiteScope === req.suiteScope)) &&
			(!requiresPackagedBrowserStage || shouldRunPackagedBrowserStage);

		const stageOutcomes: MainlineTrainStageOutcome[] = [];
		const previousGreen = existingPlatformWatermark
			? await readIntegrationResults(repoStateDir, existingPlatformWatermark.trainRunId)
			: null;
		const integrationTests: IntegrationResults = {
			version: 1,
			runId,
			targetCommitSha,
			source: null,
			sourceRunId: null,
			browserReused: null,
			packaged: null,
			packagedStartedAtIso: null,
			previousPackagedSuccessAtIso: previousGreen?.packaged ? previousGreen.packagedStartedAtIso : null,
		};
		const receiptPaths: Record<string, string> = {};
		const failingTestFiles = new Set<string>();
		let allReused = true;
		let anyFailed = false;
		let interrupted = false;
		let confirmedMutation = false;
		let verifiedFailure = false;
		const executor = options.stageExecutor ?? defaultStageExecutor;
		const observeSelection =
			!options.isolatedComparison &&
			!options.stages &&
			!options.stageExecutor &&
			tryRunGit(
				repositoryPath,
				["config", "--local", "--bool", "--get", "kanban.mainlineTestTrain.selectionShadow"],
				env,
			) !== "false";
		const childEnv: NodeJS.ProcessEnv = {
			...env,
			[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1",
			[HOST_TEST_LOW_PRIORITY_ENV_VAR]: "1",
			[SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR]: "off",
		};
		// 历史候选使用它自己的测试入口，可能还没有清理颜色变量。
		normalizeTestColorEnvironment(childEnv);
		if (options.resourcePriority === "train_recovery") {
			childEnv[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR] = "train_recovery";
		} else {
			delete childEnv[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR];
		}

		for (const def of activeStages) {
			await progress.settle(stageOutcomes.at(-1), interrupted);
			const stageScope = resolveDependencyScopeForSuite(def.suiteScope);
			const baselineEnv = baselineEnvByScope[stageScope];
			// 任务内启动列车时不得让根测试触碰服务目录和旧部署的撤销文件。门禁与实际测试使用相同的清理规则。
			const rootTests = def.suiteScope === "root-tests";
			const receiptEnv = rootTests ? rootTestExecutionEnvironment(env) : env;
			const receiptSafety = evaluateSharedValidationReceiptSafetyGate({
				suiteScope: def.suiteScope,
				repositoryPath: isolatedWorktreePath,
				env: receiptEnv,
			});
			const lookupSubtreeScopes: ValidationSubtreeScope[] =
				def.suiteScope === "web:test" ? ["web-ui-subtree", "full-tree"] : [def.subtreeScope];
			const reusedAcrossScopes =
				!(rootTests && options.rerunRootTests) &&
				!options.isolatedComparison &&
				receiptSafety.allowed &&
				computeIsolatedEnv(stageScope).environmentKeySha256 === baselineEnv.environmentKeySha256
					? await lookupLatestPassedSharedValidationReceiptAcrossScopes({
							storeRootDirectory: options.receiptStoreRootDirectory,
							env: receiptEnv,
							repositoryPath: isolatedWorktreePath,
							commitRef: targetCommitSha,
							subtreeScopes: lookupSubtreeScopes,
							suiteScope: def.suiteScope,
							precomputedEnvironment: baselineEnv,
							environmentOverrides: options.environmentOverrides,
						})
					: null;
			const reusedMatch = reusedAcrossScopes?.match ?? null;
			if (reusedMatch?.receipt.environment.environmentKeySha256 === baselineEnv.environmentKeySha256) {
				if (def.suiteScope === "root-tests" && reusedMatch.receipt.producerKind === "mainline-test-train") {
					const producer = reusedMatch.receipt.producerRunId;
					if (producer) {
						const previous = await readIntegrationResults(repoStateDir, producer);
						if (previous?.targetCommitSha === reusedMatch.receipt.commitSha) {
							integrationTests.source = previous.source;
							integrationTests.sourceRunId = previous.sourceRunId;
						}
					}
				}
				receiptPaths[def.suiteScope] = reusedMatch.receiptPath;
				stageOutcomes.push({
					stage: def.suiteScope,
					status: "reused",
					durationMs: 0,
					exitCode: 0,
					receiptPath: reusedMatch.receiptPath,
					failingTestFiles: [],
					errorSummary: null,
				});
				continue;
			}

			allReused = false;
			if (!shadow && observeSelection) {
				shadow = observeTrainSelection({
					...scope,
					receiptStoreRootDirectory: options.receiptStoreRootDirectory,
					watermark: existingPlatformWatermark,
					hostRoot: trainHostRepositoryRoot(import.meta.url),
					worktree: isolatedWorktreePath,
					target: targetCommitSha,
					environmentKey: baselineEnvByScope.root.environmentKeySha256,
				});
			}
			const runStageOnce = async () => {
				await progress.mark(def.suiteScope, "running");
				await lockResult.progress("stage");
				const beforeEnv = computeIsolatedEnv(stageScope);
				const stageStartedAtIso = new Date().toISOString();
				const execOutput = await executor({
					reuseRootPolicy: !options.isolatedComparison && !options.rerunRootTests,
					stage: def.suiteScope,
					worktreePath: isolatedWorktreePath,
					argv: def.argv,
					env: {
						...(rootTests ? rootTestExecutionEnvironment(childEnv) : childEnv),
						KANBAN_OBSERVED_TRAIN_ID: runId,
						KANBAN_TEST_STAGE: def.suiteScope,
					},
					onSegment: progress.mark,
					expectedCommitSha: targetCommitSha,
					expectedTreeOid: candidateSnapshot.treeOid,
					expectedContentManifestSha256: candidateSnapshot.contentManifestSha256,
					expectedEnvironmentKeySha256: beforeEnv.environmentKeySha256,
					environmentOverrides: options.environmentOverrides,
					...stageLifecycle,
				}).catch(
					(error: unknown): MainlineTrainStageExecutionOutput => ({
						exitCode: 127,
						stdout: "",
						stderr: error instanceof Error ? error.message : String(error),
						durationMs: Date.now() - Date.parse(stageStartedAtIso),
						abortedNonConclusive: true,
					}),
				);
				const stageConcludedAtIso = new Date().toISOString();
				const afterEnv = computeIsolatedEnv(stageScope);
				return { beforeEnv, afterEnv, stageStartedAtIso, stageConcludedAtIso, execOutput };
			};

			// 检测阶段期间依赖漂移时重跑一次对齐环境；仍漂移则 fail-closed
			const firstMetric = metrics.length;
			let attempt = await runStageOnce();
			if (
				!attempt.execOutput.integrityDrifted &&
				!attempt.execOutput.abortedNonConclusive &&
				attempt.beforeEnv.environmentKeySha256 !== attempt.afterEnv.environmentKeySha256
			) {
				retriedStages.push(def.suiteScope);
				// 保留消耗统计，依赖漂移的首次执行不参与稳定性归因。
				for (const metric of metrics.slice(firstMetric)) metric.environmentDrift = true;
				attempt = await runStageOnce();
			}
			const { beforeEnv, afterEnv, stageStartedAtIso, stageConcludedAtIso, execOutput } = attempt;
			if (def.suiteScope === "root-tests" && execOutput.sourceIntegration) {
				integrationTests.source = execOutput.sourceIntegration;
				integrationTests.sourceRunId = runId;
			}
			const transportFailure =
				execOutput.abortedNonConclusive ||
				execOutput.exitCode >= 126 ||
				(execOutput.exitCode === 2 && def.suiteScope !== "typecheck" && def.suiteScope !== "web:typecheck");
			if (
				beforeEnv.environmentKeySha256 !== afterEnv.environmentKeySha256 ||
				execOutput.integrityDrifted ||
				transportFailure
			) {
				interrupted = true;
				verifiedFailure ||= Boolean(execOutput.priorVerifiedFailure);
				confirmedMutation = Boolean(execOutput.confirmedMutation);
				anyFailed = true;
				const driftedStageFailingFiles = execOutput.failingTestFiles ?? [];
				for (const file of driftedStageFailingFiles) failingTestFiles.add(file);
				stageOutcomes.push({
					stage: def.suiteScope,
					status: "failed",
					durationMs: execOutput.durationMs,
					exitCode: execOutput.exitCode || 1,
					receiptPath: null,
					failingTestFiles: driftedStageFailingFiles,
					errorSummary:
						execOutput.integrityDriftReason ??
						execOutput.errorSummary ??
						(transportFailure ? `阶段中断，无法得出测试结论 (exitCode=${execOutput.exitCode})` : null) ??
						"阶段执行期间工作树或依赖环境持续漂移（tree OID / node_modules / lockfile 变化），拒绝签发收据与推进水位",
				});
				break;
			}
			if (beforeEnv.environmentKeySha256 !== baselineEnv.environmentKeySha256) {
				anyStageEnvDiverged = true;
			}

			if (execOutput.policyViolation) {
				verifiedFailure = true;
				anyFailed = true;
				stageOutcomes.push({
					stage: def.suiteScope,
					status: "failed",
					durationMs: execOutput.durationMs,
					exitCode: 1,
					receiptPath: null,
					failingTestFiles: [],
					errorSummary: execOutput.errorSummary ?? "Git 测试安全策略违规",
				});
				break;
			}
			const passed = execOutput.exitCode === 0;
			let recordedReceiptPath: string | null = null;
			const postRunReceiptSafety = evaluateSharedValidationReceiptSafetyGate({
				suiteScope: def.suiteScope,
				repositoryPath: isolatedWorktreePath,
				env: receiptEnv,
			});
			const recordWithScope = async (subtreeScope: ValidationSubtreeScope) =>
				recordSharedValidationReceipt({
					storeRootDirectory: options.receiptStoreRootDirectory,
					env: receiptEnv,
					repositoryPath: isolatedWorktreePath,
					commitRef: targetCommitSha,
					subtreeScope,
					suiteScope: def.suiteScope,
					argv: def.argv,
					status: passed ? "passed" : "failed",
					exitCode: execOutput.exitCode,
					stdoutContent: execOutput.stdout,
					stderrContent: execOutput.stderr,
					startedAtIso: stageStartedAtIso,
					concludedAtIso: stageConcludedAtIso,
					producerKind: "mainline-test-train",
					producerRunId: runId,
					expectedEnvironmentKeySha256: beforeEnv.environmentKeySha256,
					environmentOverrides: options.environmentOverrides,
				});

			if (receiptSafety.allowed && postRunReceiptSafety.allowed) {
				try {
					const recorded = await recordWithScope(def.subtreeScope);
					recordedReceiptPath = recorded.receiptPath;
					receiptPaths[def.suiteScope] = recorded.receiptPath;
				} catch (receiptError) {
					if (receiptError instanceof UnresolvableSubtreeDependencyError && def.subtreeScope !== "full-tree") {
						try {
							const fallbackRecorded = await recordWithScope("full-tree");
							recordedReceiptPath = fallbackRecorded.receiptPath;
							receiptPaths[def.suiteScope] = fallbackRecorded.receiptPath;
						} catch (fallbackError) {
							if (passed) {
								anyFailed = true;
								stageOutcomes.push({
									stage: def.suiteScope,
									status: "failed",
									durationMs: execOutput.durationMs,
									exitCode: 1,
									receiptPath: null,
									failingTestFiles: [],
									errorSummary: `回退签发整树收据失败：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
								});
								interrupted = true;
								break;
							}
						}
					} else if (passed) {
						anyFailed = true;
						stageOutcomes.push({
							stage: def.suiteScope,
							status: "failed",
							durationMs: execOutput.durationMs,
							exitCode: 1,
							receiptPath: null,
							failingTestFiles: [],
							errorSummary: `阶段通过后工作树或环境不稳定，无法签发收据：${receiptError instanceof Error ? receiptError.message : String(receiptError)}`,
						});
						interrupted = true;
						break;
					}
				}
			}

			const stageFailingFiles = execOutput.failingTestFiles ?? [];
			for (const file of stageFailingFiles) failingTestFiles.add(file);
			stageOutcomes.push({
				stage: def.suiteScope,
				status: passed ? "passed" : "failed",
				durationMs: execOutput.durationMs,
				exitCode: execOutput.exitCode,
				receiptPath: recordedReceiptPath,
				failingTestFiles: stageFailingFiles,
				errorSummary: passed
					? null
					: (execOutput.errorSummary ??
						((execOutput.stderr || execOutput.stdout).trim().split(/\r?\n/u).slice(-5).join("\n") ||
							`exitCode=${execOutput.exitCode}`)),
			});
			if (!passed) {
				anyFailed = true;
				verifiedFailure = true;
				if (options.stopOnFirstFailure === true) break;
			}
		}

		await progress.settle(stageOutcomes.at(-1), interrupted);
		// 第 6 阶段：生产包真实浏览器验收（置于 5 阶段源码测试之后、且在工作树之外隔离打包，绝不污染 root-tests 的无 dist 门禁）。
		if (!interrupted && (!anyFailed || options.stopOnFirstFailure !== true) && shouldRunPackagedBrowserStage) {
			await lockResult.progress("stage");
			await progress.mark("packaged-browser-acceptance", "running");
			const browserStageStartedAt = Date.now();
			// 状态目录可能经软链迁至其他磁盘。只解析已持锁的目录，产物路径仍由构建入口检查。
			const ephemeralBuildRootDirectory = join(await realpath(repoStateDir), "ephemeral-builds", runId);
			const browserExecutor = options.packagedBrowserAcceptanceExecutor ?? defaultPackagedBrowserAcceptanceExecutor;
			try {
				const browserResult = await browserExecutor({
					onPackagedTests: (tests, start) => {
						integrationTests.packaged = tests;
						integrationTests.packagedStartedAtIso = start;
						const problem = tests.problems[0] ?? tests.missing[0];
						if (problem) throw new Error(`打包集成测试覆盖或证据不完整：${problem}`);
						if (tests.failingTestFiles.length)
							throw new Error(`打包集成测试失败：${tests.failingTestFiles.join(", ")}`);
					},
					worktreePath: isolatedWorktreePath,
					runId,
					sourceIdentity: {
						commitSha: targetCommitSha,
						treeOid: candidateSnapshot.treeOid,
						contentManifestSha256: candidateSnapshot.contentManifestSha256,
					},
					ephemeralBuildRootDirectory,
					receiptStoreDirectory: options.packagedBrowserAcceptanceReceiptStoreDir,
					disableReuse: options.isolatedComparison,
					validatedWebTypes:
						!options.isolatedComparison &&
						!options.stages &&
						!anyFailed &&
						stageOutcomes.some(
							(s) => s.stage === "web:typecheck" && (s.status === "passed" || s.status === "reused"),
						) &&
						computeIsolatedEnv("web").environmentKeySha256 === baselineEnvByScope.web.environmentKeySha256 &&
						captureCleanCandidateTreeSnapshot(isolatedWorktreePath, targetCommitSha, env)
							.contentManifestSha256 === candidateSnapshot.contentManifestSha256,
					targetRuntimePlatform: {
						osPlatform: baselineEnvByScope.root.osPlatform,
						cpuArch: baselineEnvByScope.root.cpuArch,
						nodeModulesAbi: baselineEnvByScope.root.nodeModulesAbi,
					},
					env: childEnv,
					...stageLifecycle,
				});
				if (options.isolatedComparison && (browserResult.reusedLayerA || browserResult.reusedLayerB)) {
					interrupted = true;
					throw new Error("对照禁止复用浏览器收据");
				}
				const browserPassed = browserResult.receipt.overallStatus === "passed";
				browserReuse = { layerA: browserResult.reusedLayerA, layerB: browserResult.reusedLayerB };
				const tests = integrationTests.packaged;
				if (
					browserPassed &&
					(!tests ||
						tests.files !== packagedTargets.length ||
						tests.expected !== packagedTargets.reduce((sum, t) => sum + t.names.length, 0) ||
						!tests.executed ||
						tests.executed !== tests.expected ||
						tests.passed !== tests.expected ||
						tests.problems.length ||
						tests.missing.length ||
						tests.failed ||
						tests.failingTestFiles.length)
				)
					throw new Error("缺少本趟完整的打包集成测试结果");
				integrationTests.browserReused = browserResult.reusedLayerA && browserResult.reusedLayerB;
				const stageDurationMs = Date.now() - browserStageStartedAt;
				allReused = false;
				receiptPaths["packaged-browser-acceptance"] = browserResult.storeReceiptPath;
				stageOutcomes.push({
					stage: "packaged-browser-acceptance",
					status: browserPassed ? "passed" : "failed",
					durationMs: stageDurationMs,
					exitCode: browserPassed ? 0 : browserResult.receipt.overallStatus === "environment_blocked" ? 2 : 1,
					receiptPath: browserResult.storeReceiptPath,
					failingTestFiles: [],
					errorSummary: browserPassed
						? null
						: `生产包浏览器验收未通过 (${browserResult.receipt.overallStatus}): ${browserResult.receipt.failureSummary ?? "见验收回执"}`,
				});
				if (!browserPassed) {
					if (browserResult.receipt.overallStatus === "environment_blocked") interrupted = true;
					else verifiedFailure = true;
					anyFailed = true;
				}
			} catch (error) {
				allReused = false;
				const tests = integrationTests.packaged;
				const failedFiles = tests?.failingTestFiles ?? [];
				for (const file of failedFiles) failingTestFiles.add(file);
				const missingEvidence = Boolean(tests?.problems.length || tests?.missing.length);
				const confirmed = error instanceof TrainBuildFailure || failedFiles.length > 0;
				verifiedFailure ||= confirmed;
				interrupted ||= missingEvidence || !confirmed;
				anyFailed = true;
				stageOutcomes.push({
					stage: "packaged-browser-acceptance",
					status: "failed",
					durationMs: Date.now() - browserStageStartedAt,
					exitCode: missingEvidence ? 2 : 1,
					receiptPath: null,
					failingTestFiles: failedFiles,
					errorSummary: error instanceof Error ? error.message : String(error),
				});
			} finally {
				await rm(ephemeralBuildRootDirectory, { recursive: true, force: true });
			}
		}

		await progress.settle(stageOutcomes.at(-1), interrupted);
		await progress.mark("concluding", "running");
		// 核验阶段间环境未发生跨阶段漂移（含 A->B->A 往返漂移）
		if (!interrupted) {
			const ranWebStage = activeStages.some(
				(def) => def.suiteScope === "web:test" || def.suiteScope === "web:typecheck",
			);
			if (
				anyStageEnvDiverged ||
				computeIsolatedEnv("root").environmentKeySha256 !== baselineEnvByScope.root.environmentKeySha256 ||
				(ranWebStage &&
					computeIsolatedEnv("web").environmentKeySha256 !== baselineEnvByScope.web.environmentKeySha256)
			) {
				anyFailed = true;
				interrupted = true;
				stageOutcomes.push({
					stage: activeStages[activeStages.length - 1]?.suiteScope ?? "root-tests",
					status: "failed",
					durationMs: 0,
					exitCode: 1,
					receiptPath: null,
					failingTestFiles: [],
					errorSummary: "整轮列车执行期间依赖环境发生跨阶段漂移，拒绝推进平台水位",
				});
			}
		}

		if (!interrupted) {
			try {
				if (
					environmentKey &&
					trainEnvironmentKey(
						trainEnvironment(isolatedWorktreePath, computeIsolatedEnv("root"), computeIsolatedEnv("web")),
					) !== environmentKey
				)
					throw new Error("原生依赖、浏览器或策略发生漂移");
				const finalSnapshot = captureCleanCandidateTreeSnapshot(isolatedWorktreePath, targetCommitSha, env);
				if (finalSnapshot.contentManifestSha256 !== candidateSnapshot.contentManifestSha256)
					throw new Error("整轮列车内容指纹漂移");
			} catch (error) {
				anyFailed = true;
				interrupted = true;
				stageOutcomes.push({
					stage: stageOutcomes.at(-1)?.stage ?? "root-tests",
					status: "failed",
					durationMs: 0,
					exitCode: 1,
					receiptPath: null,
					failingTestFiles: [],
					errorSummary: error instanceof Error ? error.message : String(error),
				});
			}
		}
		let completeReceipts = hasCompleteTrainReceipts(stageOutcomes, requiresPackagedBrowserStage);
		if ((stable || canonicalRun) && completeReceipts && requiresPackagedBrowserStage) {
			const expected = await computePackagedBrowserSpecFingerprintSha256(isolatedWorktreePath).catch(() => null);
			completeReceipts = Boolean(
				expected &&
					(await hasCompleteBrowserEvidence(
						receiptPaths["packaged-browser-acceptance"],
						{
							commitSha: targetCommitSha,
							treeOid: candidateSnapshot.treeOid,
							contentManifestSha256: candidateSnapshot.contentManifestSha256,
						},
						expected,
						options.packagedBrowserAcceptanceReceiptStoreDir,
						env,
					)),
			);
		}
		if (!anyFailed) {
			// 列车可能在首个阶段复用后继续运行很久。另一执行在同一输入上的后发失败或证据损坏
			// 使本趟不能再依赖早先的通过；保留每个阶段实际结果，不把证据失效冒充本趟测试失败。
			for (const { suiteScope, subtreeScope } of activeStages) {
				if (!receiptPaths[suiteScope]) continue;
				const latest = await lookupLatestPassedSharedValidationReceiptAcrossScopes({
					storeRootDirectory: options.receiptStoreRootDirectory,
					env: suiteScope === "root-tests" ? rootTestExecutionEnvironment(env) : env,
					repositoryPath: isolatedWorktreePath,
					commitRef: targetCommitSha,
					subtreeScopes: suiteScope === "web:test" ? ["web-ui-subtree", "full-tree"] : [subtreeScope],
					suiteScope,
					precomputedGitCommonDirectory: gitCommonDirectory,
					precomputedEnvironment: baselineEnvByScope[resolveDependencyScopeForSuite(suiteScope)],
					precomputedSnapshot: candidateSnapshot,
					environmentOverrides: options.environmentOverrides,
				});
				if (!latest) {
					interrupted = true;
					anyFailed = true;
					break;
				}
			}
		}
		if (stable && !anyFailed && (!completeReceipts || !compatibleTrainController(isolatedWorktreePath))) {
			// 保留已执行阶段的事实。缺失必要收据不能写成测试失败，也不能据此推高水位。
			interrupted = true;
			anyFailed = true;
		}
		await lockResult.progress("concluding");
		const stagesEndedAtMs = Date.now();
		const concludedAtIso = new Date(stagesEndedAtMs).toISOString();
		const alreadyGreen =
			!anyFailed &&
			coversAllRequiredStages &&
			allReused &&
			existingPlatformWatermark?.lastGreenCommitSha === targetCommitSha &&
			existingPlatformWatermark.lastGreenTreeOid === targetTreeOid;
		const status =
			interrupted && !verifiedFailure ? "aborted" : anyFailed ? "failed" : alreadyGreen ? "already_green" : "passed";

		let runRecord: MainlineTrainRunRecord = {
			schemaVersion: MAINLINE_TEST_TRAIN_SCHEMA_VERSION,
			runId,
			gitCommonDirectory,
			baseRef,
			platformKey,
			environmentKeySha256: baselineEnvByScope.root.environmentKeySha256,
			previousWatermarkCommitSha,
			targetCommitSha,
			targetTreeOid,
			batchedCommitShas,
			status,
			startedAtIso,
			concludedAtIso,
			stages: stageOutcomes,
			failingTestFiles: [...failingTestFiles].sort(),
			receiptPaths,
			triageReportPath: null,
		};
		await writeJsonAtomically(
			integrationResultsPath(repoStateDir, runId),
			integrationResultsSchema.parse(integrationTests),
		);
		let runRecordPath = await writeMainlineTrainRunRecord({
			gitCommonDirectory,
			record: runRecord,
			stateRootDirectory: options.stateRootDirectory,
			env,
		});

		const nextWatermark =
			!anyFailed && coversAllRequiredStages && watermarkCanAdvance
				? {
						platformKey,
						osPlatform: baselineEnvByScope.root.osPlatform,
						cpuArch: baselineEnvByScope.root.cpuArch,
						nodeVersion: baselineEnvByScope.root.nodeVersion,
						environmentKeySha256: baselineEnvByScope.root.environmentKeySha256,
						lastGreenCommitSha: targetCommitSha,
						lastGreenTreeOid: candidateSnapshot.treeOid,
						lastGreenContentManifestSha256: candidateSnapshot.contentManifestSha256,
						verifiedAtIso: concludedAtIso,
						trainRunId: runId,
						receiptPaths,
					}
				: existingPlatformWatermark;

		let hostGateWaitSummary: MainlineTrainRunTelemetrySidecar["hostGateWaitSummary"];
		try {
			hostGateWaitSummary = summarizeHostGateWaitEventsForWindow({
				sinceEpochMs: startedAtMs,
				untilEpochMs: stagesEndedAtMs,
				worktreePath: isolatedWorktreePath,
				env,
			});
		} catch {
			hostGateWaitSummary = { totalWaitedMs: 0, eventCount: 0, byPool: {} };
		}

		if (metrics.length || (interrupted && verifiedFailure)) {
			await writeJsonAtomically(join(repoStateDir, "performance", `${runId}.json`), {
				schemaVersion: 1,
				runId,
				// 前段已有确证失败时整趟仍为 failed，后续中断或跨阶段漂移使成本记录不再适合按基线环境统计。
				interrupted,
				webEnvironmentKeySha256: baselineEnvByScope.web.environmentKeySha256,
				metrics,
				retriedStages,
				browserReuse,
			}).catch(() => {
				/* 诊断失败不影响验证结果。 */
			});
		}
		await shadow?.record(repoStateDir, runRecord, metrics, interrupted).catch(() => {});
		const willRunTriage = verifiedFailure && !interrupted && Boolean(options.onFailureInsideLock);
		const failurePublishedAtIso = verifiedFailure ? new Date().toISOString() : null;

		// 先落盘 telemetry sidecar（含 triageStatus=pending），再更新平台槽位指向本趟失败 runId，
		// 彻底消除并发巡检在两次写盘间隙读到无 telemetry 的失败运行而提前写入终态 escalated 告警的竞态窗口。
		let telemetrySidecar: MainlineTrainRunTelemetrySidecar = {
			schemaVersion: MAINLINE_TRAIN_TELEMETRY_SIDECAR_SCHEMA_VERSION,
			runId,
			baseRef,
			platformKey,
			targetCommitSha,
			targetTreeOid,
			triageStatus: !verifiedFailure ? "not_needed" : willRunTriage ? "pending" : "skipped",
			trainStartedAtIso: startedAtIso,
			trainStagesEndedAtIso: concludedAtIso,
			failurePublishedAtIso,
			triageStartedAtIso: null,
			triageEndedAtIso: null,
			launchdRuntime,
			hostGateWaitSummary,
			updatedAtIso: new Date().toISOString(),
		};
		await writeMainlineTrainRunTelemetrySidecar({
			gitCommonDirectory,
			sidecar: telemetrySidecar,
			stateRootDirectory: options.stateRootDirectory,
			env,
		}).catch(() => {});

		// 失败事实立即对外公布（v1 平台槽位指向本趟失败 runId），同时保持全部 v1 strict JSON 零字段变更。
		// 目标不能推进水位时整个槽位都不动：latestRunId 若指向旧提交的运行，触发器会误判 baseRef 当前的红绿状态。
		const watermarksPath = getPlatformWatermarkSlotFilePath(repoStateDir, baseRef, platformKey);
		// 发布时复读平台槽位。只比较执行期间变化的指针，不能用旧趟冻结的 base 判定新提交已被改写。
		const eligibleSlot = async () => {
			if (await isRetiredTrain(scope, runId)) return false;
			const live = await readPlatformMainlineTrainWatermark(scope);
			if (live?.latestRunId !== existingPlatformSlot?.latestRunId && live?.latestRunId) {
				const other = await readMainlineTrainRunRecord({ ...scope, runId: live.latestRunId });
				if (
					!other ||
					other.targetCommitSha === targetCommitSha ||
					tryRunGit(
						repositoryPath,
						["merge-base", "--is-ancestor", other.targetCommitSha, targetCommitSha],
						env,
					) === null
				)
					return false;
			}

			return { live };
		};
		const eligible = status !== "aborted" && watermarkCanAdvance && (verifiedFailure || coversAllRequiredStages);
		// 网络条件写入不占用本机状态锁，前后都核对是否已退位。
		const mayConclude = eligible && (!finishLease || (await withTrainStateLock(scope, eligibleSlot)));
		// 旧候选复验独立结清自身环境的租约。禁止倒退水位、覆盖更新的 latestRunId 或使用已退位的结果。
		const historical =
			finishLease &&
			!mayConclude &&
			reverify &&
			!interrupted &&
			!verifiedFailure &&
			!anyFailed &&
			coversAllRequiredStages &&
			completeReceipts &&
			stageOutcomes.some((s) => s.stage === "root-tests" && s.status === "passed" && s.receiptPath) &&
			(await withTrainStateLock(scope, async () => !(await isRetiredTrain(scope, runId))));
		const ownership = finishLease
			? await finishLease(!mayConclude && !historical ? "aborted" : verifiedFailure ? "failed" : "passed")
			: true;
		// 共享结论未知时保留本机可证失败，绝不把未确认的绿灯晋升为共享证据。
		const published =
			mayConclude !== false &&
			(ownership === true || (ownership === "unknown" && verifiedFailure)) &&
			(await withTrainStateLock(scope, async () => {
				const slot = await eligibleSlot();
				if (!slot) return false;
				const { live } = slot;
				await writePlatformMainlineTrainWatermark({
					...scope,
					watermark: verifiedFailure ? (live?.watermark ?? null) : nextWatermark,
					latestRunId: runId,
					updatedAtIso: concludedAtIso,
				});
				return true;
			}));
		if (willRunTriage && !published) {
			telemetrySidecar = { ...telemetrySidecar, triageStatus: "skipped", updatedAtIso: new Date().toISOString() };
			await writeMainlineTrainRunTelemetrySidecar({ ...scope, sidecar: telemetrySidecar });
		}
		if (published || status === "aborted")
			await recordHealth(
				interrupted ? (confirmedMutation ? "integrity" : "interrupted") : verifiedFailure ? "failed" : "green",
			);
		await progress.conclude(Boolean(willRunTriage && published), interrupted);
		if (willRunTriage && options.onFailureInsideLock && published) {
			await progress.mark("triage", "running");
			await lockResult.progress("triage");
			const triageStartedAtIso = new Date().toISOString();
			telemetrySidecar = {
				...telemetrySidecar,
				triageStartedAtIso,
				updatedAtIso: triageStartedAtIso,
			};
			await writeMainlineTrainRunTelemetrySidecar({
				gitCommonDirectory,
				sidecar: telemetrySidecar,
				stateRootDirectory: options.stateRootDirectory,
				env,
			}).catch(() => {});

			try {
				const triageReportPath = await options.onFailureInsideLock({ runRecord, isolatedWorktreePath });
				const triageEndedAtIso = new Date().toISOString();
				if (triageReportPath) {
					runRecord = { ...runRecord, triageReportPath };
					runRecordPath = await writeMainlineTrainRunRecord({
						gitCommonDirectory,
						record: runRecord,
						stateRootDirectory: options.stateRootDirectory,
						env,
					});
				}
				telemetrySidecar = {
					...telemetrySidecar,
					triageStatus: "completed",
					triageEndedAtIso,
					updatedAtIso: triageEndedAtIso,
				};
				await writeMainlineTrainRunTelemetrySidecar({
					gitCommonDirectory,
					sidecar: telemetrySidecar,
					stateRootDirectory: options.stateRootDirectory,
					env,
				}).catch(() => {});
				await progress.mark("triage", "passed");
			} catch (triageError) {
				await progress.mark("triage", "failed");
				const triageEndedAtIso = new Date().toISOString();
				telemetrySidecar = {
					...telemetrySidecar,
					triageStatus: "failed",
					triageEndedAtIso,
					updatedAtIso: triageEndedAtIso,
				};
				await writeMainlineTrainRunTelemetrySidecar({
					gitCommonDirectory,
					sidecar: telemetrySidecar,
					stateRootDirectory: options.stateRootDirectory,
					env,
				}).catch(() => {});
				throw triageError;
			}
		}

		await progress.mark("publication", "running");
		await lockResult.progress("publication");
		const aggregatedWatermarks = (await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef,
			stateRootDirectory: options.stateRootDirectory,
			env,
		})) ?? {
			schemaVersion: MAINLINE_TEST_TRAIN_SCHEMA_VERSION,
			gitCommonDirectory,
			baseRef,
			updatedAtIso: concludedAtIso,
			watermarksByPlatform: nextWatermark ? { [platformKey]: nextWatermark } : {},
			latestRunIdByPlatform: published ? { [platformKey]: runId } : {},
		};

		// 跨设备同步：判绿后发布判绿证明、绿水位与 deploy-ready（仓库未配置协调远端时直接跳过；失败不影响本轮结论）。
		const superseded =
			status !== "aborted" && (!published || aggregatedWatermarks.latestRunIdByPlatform[platformKey] !== runId);
		const publishingGreen =
			!options.isolatedComparison &&
			!anyFailed &&
			coversAllRequiredStages &&
			!superseded &&
			published &&
			ownership === true;
		const crossDeviceGreenPublication = publishingGreen
			? await publishTrainGreenAcrossDevices({
					repoPath: repositoryPath,
					baseRef,
					platformKey,
					commitOid: targetCommitSha,
					trainRunId: runId,
					strictEvidence: {
						trainEnvironmentKey: environmentKey,
						treeOid: candidateSnapshot.treeOid,
						contentManifestSha256: candidateSnapshot.contentManifestSha256,
						rootEnvironmentKeySha256: baselineEnvByScope.root.environmentKeySha256,
						webEnvironmentKeySha256: baselineEnvByScope.web.environmentKeySha256,
						stages: stageOutcomes,
					},
					verifiedAtIso: concludedAtIso,
				}).catch(() => undefined)
			: undefined;

		if (
			canonicalRun &&
			published &&
			!superseded &&
			!anyFailed &&
			ownership === true &&
			completeReceipts &&
			targetCommitSha === baseRefCommitSha
		) {
			try {
				observeControllerCoverage(gitCommonDirectory, startedAtMs, targetCommitSha, stable, Boolean(publicRef));
			} catch {
				// 故障观测独立于执行器归档。失去观测不能挤掉已验证的新版本。
			}
			if (currentController) {
				try {
					preserveTrainController({
						gitCommonDirectory,
						source: currentController,
						targetRoot: isolatedWorktreePath,
						runId,
						target: targetCommitSha,
						startedAt: startedAtMs,
					});
				} catch {
					// 当前列车归档失败只影响后续回退，已发布证据和既有可用版本保持不动。
				}
			}
		}
		const greenOutcome =
			crossDeviceGreenPublication?.outcome === "attempted"
				? crossDeviceGreenPublication.green.outcome
				: crossDeviceGreenPublication?.outcome;
		await progress.mark(
			"publication",
			!publishingGreen || greenOutcome === "not_configured"
				? "skipped"
				: greenOutcome === "published" || greenOutcome === "already_at_or_beyond"
					? "passed"
					: "failed",
		);
		return {
			outcome: status,
			interrupted,
			superseded,
			...(reverify && finishLease
				? { revalidationConfirmed: !!(historical || mayConclude) && ownership === true }
				: {}),
			completeCoverage:
				coversAllRequiredStages &&
				!interrupted &&
				stageOutcomes.length === requiredStages.length + Number(shouldRunPackagedBrowserStage),
			webEnvironmentKeySha256: baselineEnvByScope.web.environmentKeySha256,
			integrationTests,
			runRecord,
			runRecordPath,
			watermarksPath,
			watermarks: aggregatedWatermarks,
			isolatedWorktreePath,
			...(crossDeviceGreenPublication ? { crossDeviceGreenPublication } : {}),
		};
	} finally {
		await progress.finish().catch(() => {});
		shadow?.stop();
		clearTimeout(watchdog);
		try {
			await finishLease?.("aborted");
		} finally {
			if (recoveryCheckout) {
				process.off("exit", recoveryCheckout.remove);
				recoveryCheckout.remove();
			}
			await lockResult.release();
		}
	}
}
