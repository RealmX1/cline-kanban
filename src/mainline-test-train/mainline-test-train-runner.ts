import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_LOW_PRIORITY_ENV_VAR,
} from "../../test/utilities/host-test-resource-concurrency-gate";
import { parseVitestJsonTestFileResults } from "../validation-cache/incremental-full-suite-ledger";
import {
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
	evaluateSharedValidationReceiptSafetyGate,
	lookupLatestPassedSharedValidationReceiptAcrossScopes,
	recordSharedValidationReceipt,
	resolveDependencyScopeForSuite,
	resolveGitCommonDirectory,
	SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR,
	UnresolvableSubtreeDependencyError,
	type ValidationDependencyScope,
	type ValidationRuntimeEnvironment,
	type ValidationSubtreeScope,
	type ValidationSuiteScope,
} from "../validation-cache/shared-validation-receipt-store";
import { runGit, tryRunGit } from "../validation-cache/validation-cache-io";
import {
	acquireMainlineTestTrainLock,
	clearActiveTrainStageProcessGroupSync,
	MAINLINE_TEST_TRAIN_SCHEMA_VERSION,
	type MainlineTrainLockOwner,
	type MainlineTrainRunRecord,
	type MainlineTrainStageName,
	type MainlineTrainStageOutcome,
	type MainlineTrainWatermarksFile,
	readMainlineTrainWatermarks,
	readPlatformMainlineTrainWatermark,
	reapOrphanTrainStageProcessGroupIfAlive,
	recordActiveTrainStageProcessGroupSync,
	resolveMainlineTestTrainRepoStateDirectory,
	writeMainlineTrainRunRecord,
	writePlatformMainlineTrainWatermark,
} from "./mainline-test-train-watermark-store";

export interface MainlineTrainStageExecutionInput {
	stage: MainlineTrainStageName;
	worktreePath: string;
	argv: readonly string[];
	env: NodeJS.ProcessEnv;
	onStageProcessStarted?: (pid: number) => void;
	onStageProcessExited?: () => void;
}

export interface MainlineTrainStageExecutionOutput {
	exitCode: number;
	stdout: string;
	stderr: string;
	durationMs: number;
	failingTestFiles?: string[];
}

export type MainlineTrainStageExecutor = (
	input: MainlineTrainStageExecutionInput,
) => Promise<MainlineTrainStageExecutionOutput>;

export type RunMainlineTestTrainResult =
	| { outcome: "already_running"; holder: MainlineTrainLockOwner | null }
	| {
			outcome: "already_green" | "passed" | "failed";
			runRecord: MainlineTrainRunRecord;
			runRecordPath: string;
			watermarksPath: string;
			watermarks: MainlineTrainWatermarksFile;
			isolatedWorktreePath: string | null;
	  };

interface TrainStageDefinition {
	stage: MainlineTrainStageName;
	subtreeScope: ValidationSubtreeScope;
	suiteScope: ValidationSuiteScope;
	argv: readonly string[];
	requiresWebUiDirectory?: boolean;
}

const DEFAULT_TRAIN_STAGES: readonly TrainStageDefinition[] = [
	{ stage: "typecheck", subtreeScope: "full-tree", suiteScope: "typecheck", argv: ["npm", "run", "typecheck"] },
	{
		stage: "web:typecheck",
		subtreeScope: "full-tree",
		suiteScope: "web:typecheck",
		argv: ["npm", "run", "web:typecheck"],
		requiresWebUiDirectory: true,
	},
	{ stage: "lint", subtreeScope: "full-tree", suiteScope: "lint", argv: ["npm", "run", "lint"] },
	{
		stage: "web:test",
		subtreeScope: "web-ui-subtree",
		suiteScope: "web:test",
		argv: ["npm", "run", "web:test:full"],
		requiresWebUiDirectory: true,
	},
	{ stage: "root-tests", subtreeScope: "full-tree", suiteScope: "root-tests", argv: ["npm", "run", "test:full"] },
];

function resolveBatchedCommits(
	repositoryPath: string,
	previousWatermarkSha: string | null,
	targetCommitSha: string,
	env?: NodeJS.ProcessEnv,
): string[] {
	if (!previousWatermarkSha || previousWatermarkSha === targetCommitSha) return [targetCommitSha];
	if (
		tryRunGit(repositoryPath, ["merge-base", "--is-ancestor", previousWatermarkSha, targetCommitSha], env) === null
	) {
		return [targetCommitSha];
	}
	const raw = tryRunGit(
		repositoryPath,
		["rev-list", "--first-parent", "--reverse", `${previousWatermarkSha}..${targetCommitSha}`],
		env,
	);
	const commits = (raw ?? "")
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean);
	return commits.length > 0 ? commits : [targetCommitSha];
}

function ensureValidDependencySymlink(
	dependencySourceRepoPath: string,
	trainWorktreePath: string,
	relativeNodeModules: string,
): void {
	const sourcePath = join(dependencySourceRepoPath, relativeNodeModules);
	const targetPath = join(trainWorktreePath, relativeNodeModules);
	if (!existsSync(sourcePath)) return;
	let existingStat: ReturnType<typeof lstatSync> | null = null;
	try {
		existingStat = lstatSync(targetPath);
	} catch {
		existingStat = null;
	}
	if (existingStat) {
		if (existingStat.isSymbolicLink() && !existsSync(targetPath)) {
			unlinkSync(targetPath);
		} else {
			return;
		}
	}
	mkdirSync(join(targetPath, ".."), { recursive: true });
	symlinkSync(sourcePath, targetPath, "dir");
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
	const mainCheckout = basename(gitCommonDirectory) === ".git" ? dirname(gitCommonDirectory) : sourceRepositoryPath;
	const dependencySourceRepo = existsSync(join(mainCheckout, "node_modules")) ? mainCheckout : sourceRepositoryPath;
	ensureValidDependencySymlink(dependencySourceRepo, worktreePath, "node_modules");
	ensureValidDependencySymlink(dependencySourceRepo, worktreePath, join("web-ui", "node_modules"));
}

async function defaultStageExecutor(
	input: MainlineTrainStageExecutionInput,
): Promise<MainlineTrainStageExecutionOutput> {
	const startedAt = Date.now();
	const capturesVitestJson = input.stage === "root-tests" || input.stage === "web:test";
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
						input.stage === "root-tests" ? "test:full" : "web:test:full",
						"--",
						"--reporter=default",
						"--reporter=json",
						`--outputFile=${jsonReportPath}`,
					]
				: [...input.argv];
		const command = effectiveArgv[0];
		if (!command) throw new Error(`阶段 ${input.stage} 缺少可执行命令`);

		const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>(
			(resolvePromise, rejectPromise) => {
				let stdout = "";
				let stderr = "";
				const child = spawn(command, effectiveArgv.slice(1), {
					cwd: input.worktreePath,
					env: input.env,
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
				});
				if (child.pid && input.onStageProcessStarted) {
					try {
						input.onStageProcessStarted(child.pid);
					} catch (registerError) {
						try {
							process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
						} catch {
							// 忽略已退出
						}
						rejectPromise(registerError);
						return;
					}
				}
				child.stdout?.on("data", (chunk: Buffer) => {
					stdout += chunk.toString("utf8");
				});
				child.stderr?.on("data", (chunk: Buffer) => {
					stderr += chunk.toString("utf8");
				});
				child.on("error", (error) => {
					try {
						input.onStageProcessExited?.();
					} catch {
						// 忽略清理异常
					}
					rejectPromise(error);
				});
				child.on("close", (code, signal) => {
					try {
						input.onStageProcessExited?.();
					} catch {
						// 忽略清理异常
					}
					const signalNum =
						signal && signal in osConstants.signals
							? osConstants.signals[signal as keyof typeof osConstants.signals]
							: 15;
					resolvePromise({ exitCode: signal ? 128 + signalNum : (code ?? 1), stdout, stderr });
				});
			},
		);

		let failingTestFiles: string[] = [];
		if (jsonReportPath && existsSync(jsonReportPath)) {
			try {
				failingTestFiles = parseVitestJsonTestFileResults(readFileSync(jsonReportPath, "utf8"), input.worktreePath)
					.filter((item) => item.status === "failed")
					.map((item) => item.testFile)
					.sort();
			} catch {
				// JSON 解析失败时仍以非零退出码标红
			}
		}
		return { ...result, durationMs: Date.now() - startedAt, failingTestFiles };
	} finally {
		if (jsonReportDir) await rm(jsonReportDir, { recursive: true, force: true });
	}
}

export async function runMainlineTestTrain(options: {
	repositoryPath: string;
	baseRef?: string;
	targetCommitRef?: string;
	stateRootDirectory?: string;
	receiptStoreRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	environmentOverrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
	};
	stages?: readonly MainlineTrainStageName[];
	stageExecutor?: MainlineTrainStageExecutor;
	stopOnFirstFailure?: boolean;
	onFailureInsideLock?: (context: {
		runRecord: MainlineTrainRunRecord;
		isolatedWorktreePath: string;
	}) => Promise<string | null>;
}): Promise<RunMainlineTestTrainResult> {
	const repositoryPath = resolve(options.repositoryPath);
	const baseRef = options.baseRef ?? "main";
	const env = options.env ?? process.env;
	const gitCommonDirectory = resolveGitCommonDirectory(repositoryPath, env);
	const platformKey = computeValidationRuntimeEnvironment(repositoryPath, {
		...options.environmentOverrides,
		dependencyScope: "root",
	}).platformKey;
	const runId = `train-${Date.now()}-${randomUUID().slice(0, 8)}`;

	const lockResult = await acquireMainlineTestTrainLock({
		gitCommonDirectory,
		platformKey,
		runId,
		stateRootDirectory: options.stateRootDirectory,
		env,
	});
	if (!lockResult.acquired) {
		return { outcome: "already_running", holder: lockResult.holder };
	}

	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({
		gitCommonDirectory,
		stateRootDirectory: options.stateRootDirectory,
		env,
	});

	try {
		const startedAtIso = new Date().toISOString();
		const targetRef = options.targetCommitRef ?? `refs/heads/${baseRef}`;
		const targetCommitSha = runGit(repositoryPath, ["rev-parse", "--verify", `${targetRef}^{commit}`], env).trim();
		const targetTreeOid = runGit(repositoryPath, ["rev-parse", "--verify", `${targetCommitSha}^{tree}`], env).trim();

		const existingPlatformSlot = await readPlatformMainlineTrainWatermark({
			gitCommonDirectory,
			baseRef,
			platformKey,
			stateRootDirectory: options.stateRootDirectory,
			env,
		});
		const existingPlatformWatermark = existingPlatformSlot?.watermark ?? null;
		const previousWatermarkCommitSha = existingPlatformWatermark?.lastGreenCommitSha ?? null;
		const batchedCommitShas = resolveBatchedCommits(repositoryPath, previousWatermarkCommitSha, targetCommitSha, env);

		const orphanReaped = await reapOrphanTrainStageProcessGroupIfAlive({
			gitCommonDirectory,
			platformKey,
			stateRootDirectory: options.stateRootDirectory,
			env,
		});
		if (!orphanReaped) return { outcome: "already_running", holder: null };

		const isolatedWorktreePath = join(repoStateDir, "worktrees", platformKey);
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
		const baselineEnvByScope: Record<ValidationDependencyScope, ValidationRuntimeEnvironment> = {
			root: computeIsolatedEnv("root"),
			web: computeIsolatedEnv("web"),
			desktop: computeIsolatedEnv("desktop"),
		};
		let anyStageEnvDiverged = false;
		const candidateSnapshot = captureCleanCandidateTreeSnapshot(isolatedWorktreePath, targetCommitSha, env);
		const requiredStages = DEFAULT_TRAIN_STAGES.filter(
			(def) => !def.requiresWebUiDirectory || existsSync(join(isolatedWorktreePath, "web-ui", "package.json")),
		);
		const selectedSet = options.stages ? new Set(options.stages) : null;
		const activeStages = requiredStages.filter((def) => !selectedSet || selectedSet.has(def.stage));
		const coversAllRequiredStages =
			activeStages.length === requiredStages.length &&
			requiredStages.every((req) => activeStages.some((act) => act.stage === req.stage));

		const stageOutcomes: MainlineTrainStageOutcome[] = [];
		const receiptPaths: Record<string, string> = {};
		const failingTestFiles = new Set<string>();
		let allReused = true;
		let anyFailed = false;
		const executor = options.stageExecutor ?? defaultStageExecutor;
		const childEnv: NodeJS.ProcessEnv = {
			...env,
			[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1",
			[HOST_TEST_LOW_PRIORITY_ENV_VAR]: "1",
			[SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR]: "off",
		};

		for (const def of activeStages) {
			const stageScope = resolveDependencyScopeForSuite(def.suiteScope);
			const baselineEnv = baselineEnvByScope[stageScope];
			const receiptSafety = evaluateSharedValidationReceiptSafetyGate({
				suiteScope: def.suiteScope,
				repositoryPath: isolatedWorktreePath,
				env,
			});
			const lookupSubtreeScopes: ValidationSubtreeScope[] =
				def.suiteScope === "web:test" ? ["web-ui-subtree", "full-tree"] : [def.subtreeScope];
			const reusedAcrossScopes =
				receiptSafety.allowed &&
				computeIsolatedEnv(stageScope).environmentKeySha256 === baselineEnv.environmentKeySha256
					? await lookupLatestPassedSharedValidationReceiptAcrossScopes({
							storeRootDirectory: options.receiptStoreRootDirectory,
							env,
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
				receiptPaths[def.stage] = reusedMatch.receiptPath;
				stageOutcomes.push({
					stage: def.stage,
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
			const runStageOnce = async () => {
				const beforeEnv = computeIsolatedEnv(stageScope);
				const stageStartedAtIso = new Date().toISOString();
				const execOutput = await executor({
					stage: def.stage,
					worktreePath: isolatedWorktreePath,
					argv: def.argv,
					env: childEnv,
					onStageProcessStarted: (pid) =>
						recordActiveTrainStageProcessGroupSync({
							gitCommonDirectory,
							platformKey,
							runId,
							pgid: pid,
							pid,
							stateRootDirectory: options.stateRootDirectory,
							env,
						}),
					onStageProcessExited: () =>
						clearActiveTrainStageProcessGroupSync({
							gitCommonDirectory,
							platformKey,
							stateRootDirectory: options.stateRootDirectory,
							env,
						}),
				});
				const stageConcludedAtIso = new Date().toISOString();
				const afterEnv = computeIsolatedEnv(stageScope);
				return { beforeEnv, afterEnv, stageStartedAtIso, stageConcludedAtIso, execOutput };
			};

			// 检测阶段期间依赖漂移时重跑一次对齐环境；仍漂移则 fail-closed
			let attempt = await runStageOnce();
			if (attempt.beforeEnv.environmentKeySha256 !== attempt.afterEnv.environmentKeySha256) {
				attempt = await runStageOnce();
			}
			const { beforeEnv, afterEnv, stageStartedAtIso, stageConcludedAtIso, execOutput } = attempt;
			if (beforeEnv.environmentKeySha256 !== afterEnv.environmentKeySha256) {
				anyFailed = true;
				stageOutcomes.push({
					stage: def.stage,
					status: "failed",
					durationMs: execOutput.durationMs,
					exitCode: 1,
					receiptPath: null,
					failingTestFiles: [],
					errorSummary: "阶段执行期间依赖环境持续漂移（node_modules/lockfile 变化），拒绝签发收据与推进水位",
				});
				if (options.stopOnFirstFailure !== false) break;
				continue;
			}
			if (beforeEnv.environmentKeySha256 !== baselineEnv.environmentKeySha256) {
				anyStageEnvDiverged = true;
			}

			const passed = execOutput.exitCode === 0;
			let recordedReceiptPath: string | null = null;
			const postRunReceiptSafety = evaluateSharedValidationReceiptSafetyGate({
				suiteScope: def.suiteScope,
				repositoryPath: isolatedWorktreePath,
				env,
			});
			const recordWithScope = async (subtreeScope: ValidationSubtreeScope) =>
				recordSharedValidationReceipt({
					storeRootDirectory: options.receiptStoreRootDirectory,
					env,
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
					receiptPaths[def.stage] = recorded.receiptPath;
				} catch (receiptError) {
					if (receiptError instanceof UnresolvableSubtreeDependencyError && def.subtreeScope !== "full-tree") {
						try {
							const fallbackRecorded = await recordWithScope("full-tree");
							recordedReceiptPath = fallbackRecorded.receiptPath;
							receiptPaths[def.stage] = fallbackRecorded.receiptPath;
						} catch (fallbackError) {
							if (passed) {
								anyFailed = true;
								stageOutcomes.push({
									stage: def.stage,
									status: "failed",
									durationMs: execOutput.durationMs,
									exitCode: 1,
									receiptPath: null,
									failingTestFiles: [],
									errorSummary: `回退签发整树收据失败：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
								});
								if (options.stopOnFirstFailure !== false) break;
								continue;
							}
						}
					} else if (passed) {
						anyFailed = true;
						stageOutcomes.push({
							stage: def.stage,
							status: "failed",
							durationMs: execOutput.durationMs,
							exitCode: 1,
							receiptPath: null,
							failingTestFiles: [],
							errorSummary: `阶段通过后工作树或环境不稳定，无法签发收据：${receiptError instanceof Error ? receiptError.message : String(receiptError)}`,
						});
						if (options.stopOnFirstFailure !== false) break;
						continue;
					}
				}
			}

			const stageFailingFiles = execOutput.failingTestFiles ?? [];
			for (const file of stageFailingFiles) failingTestFiles.add(file);
			stageOutcomes.push({
				stage: def.stage,
				status: passed ? "passed" : "failed",
				durationMs: execOutput.durationMs,
				exitCode: execOutput.exitCode,
				receiptPath: recordedReceiptPath,
				failingTestFiles: stageFailingFiles,
				errorSummary: passed
					? null
					: (execOutput.stderr || execOutput.stdout).trim().split(/\r?\n/u).slice(-5).join("\n") ||
						`exitCode=${execOutput.exitCode}`,
			});
			if (!passed) {
				anyFailed = true;
				if (options.stopOnFirstFailure !== false) break;
			}
		}

		// 核验阶段间环境未发生跨阶段漂移（含 A->B->A 往返漂移）
		if (!anyFailed) {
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
				stageOutcomes.push({
					stage: activeStages[activeStages.length - 1]?.stage ?? "root-tests",
					status: "failed",
					durationMs: 0,
					exitCode: 1,
					receiptPath: null,
					failingTestFiles: [],
					errorSummary: "整轮列车执行期间依赖环境发生跨阶段漂移，拒绝推进平台水位",
				});
			}
		}

		const concludedAtIso = new Date().toISOString();
		const alreadyGreen =
			!anyFailed &&
			coversAllRequiredStages &&
			allReused &&
			existingPlatformWatermark?.lastGreenCommitSha === targetCommitSha &&
			existingPlatformWatermark.lastGreenTreeOid === targetTreeOid;
		const status: "already_green" | "passed" | "failed" = anyFailed
			? "failed"
			: alreadyGreen
				? "already_green"
				: "passed";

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
		let runRecordPath = await writeMainlineTrainRunRecord({
			gitCommonDirectory,
			record: runRecord,
			stateRootDirectory: options.stateRootDirectory,
			env,
		});

		if (anyFailed && options.onFailureInsideLock) {
			const triageReportPath = await options.onFailureInsideLock({ runRecord, isolatedWorktreePath });
			if (triageReportPath) {
				runRecord = { ...runRecord, triageReportPath };
				runRecordPath = await writeMainlineTrainRunRecord({
					gitCommonDirectory,
					record: runRecord,
					stateRootDirectory: options.stateRootDirectory,
					env,
				});
			}
		}

		const nextWatermark =
			!anyFailed && coversAllRequiredStages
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

		const watermarksPath = await writePlatformMainlineTrainWatermark({
			gitCommonDirectory,
			baseRef,
			platformKey,
			watermark: nextWatermark,
			latestRunId: runId,
			updatedAtIso: concludedAtIso,
			stateRootDirectory: options.stateRootDirectory,
			env,
		});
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
			latestRunIdByPlatform: { [platformKey]: runId },
		};

		return {
			outcome: status,
			runRecord,
			runRecordPath,
			watermarksPath,
			watermarks: aggregatedWatermarks,
			isolatedWorktreePath,
		};
	} finally {
		await lockResult.release();
	}
}
