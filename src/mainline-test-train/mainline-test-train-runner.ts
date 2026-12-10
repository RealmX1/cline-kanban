import { execFileSync, spawn } from "node:child_process";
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
	lookupLatestPassedSharedValidationReceipt,
	recordSharedValidationReceipt,
	resolveDependencyScopeForSuite,
	resolveGitCommonDirectory,
	UnresolvableSubtreeDependencyError,
	type ValidationDependencyScope,
	type ValidationRuntimeEnvironment,
	type ValidationSubtreeScope,
	type ValidationSuiteScope,
} from "../validation-cache/shared-validation-receipt-store";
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
	| {
			outcome: "already_running";
			holder: MainlineTrainLockOwner | null;
	  }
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

// web:typecheck 绑定 full-tree（依赖 web-ui/tsconfig.json 的 @runtime-trpc 类型检查，增量 tsc 仅 ~3s）；
// web:test 绑定 web-ui-subtree（仅追踪 web-ui/vitest.config.ts 真实运行时依赖 + 包装脚本，纯后端改动 0 秒复用）。
const DEFAULT_TRAIN_STAGES: readonly TrainStageDefinition[] = [
	{
		stage: "typecheck",
		subtreeScope: "full-tree",
		suiteScope: "typecheck",
		argv: ["npm", "run", "typecheck"],
	},
	{
		stage: "web:typecheck",
		subtreeScope: "full-tree",
		suiteScope: "web:typecheck",
		argv: ["npm", "run", "web:typecheck"],
		requiresWebUiDirectory: true,
	},
	{
		stage: "lint",
		subtreeScope: "full-tree",
		suiteScope: "lint",
		argv: ["npm", "run", "lint"],
	},
	{
		stage: "web:test",
		subtreeScope: "web-ui-subtree",
		suiteScope: "web:test",
		argv: ["npm", "run", "web:test:full"],
		requiresWebUiDirectory: true,
	},
	{
		stage: "root-tests",
		subtreeScope: "full-tree",
		suiteScope: "root-tests",
		argv: ["npm", "run", "test:full"],
	},
];

function createCleanGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const sourceEnv = env ?? process.env;
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(sourceEnv)) {
		if (!key.toUpperCase().startsWith("GIT_")) {
			clean[key] = value;
		}
	}
	clean.GIT_OPTIONAL_LOCKS = "0";
	clean.GIT_CONFIG_NOSYSTEM = "1";
	clean.GIT_TERMINAL_PROMPT = "0";
	return clean;
}

function runGit(repositoryPath: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repositoryPath, ...args], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		env: createCleanGitEnv(env),
	});
}

function tryRunGit(repositoryPath: string, args: readonly string[], env?: NodeJS.ProcessEnv): string | null {
	try {
		return runGit(repositoryPath, args, env).trim();
	} catch {
		return null;
	}
}

/**
 * 沿主干第一父链（--first-parent）收集合批提交，保证 merge 拓扑下二分定位单调可靠。
 */
function resolveBatchedCommits(
	repositoryPath: string,
	previousWatermarkSha: string | null,
	targetCommitSha: string,
	env?: NodeJS.ProcessEnv,
): string[] {
	if (!previousWatermarkSha || previousWatermarkSha === targetCommitSha) {
		return [targetCommitSha];
	}
	const isAncestor = tryRunGit(
		repositoryPath,
		["merge-base", "--is-ancestor", previousWatermarkSha, targetCommitSha],
		env,
	);
	if (isAncestor === null) {
		return [targetCommitSha];
	}
	const raw = tryRunGit(
		repositoryPath,
		["rev-list", "--first-parent", "--reverse", `${previousWatermarkSha}..${targetCommitSha}`],
		env,
	);
	if (!raw) return [targetCommitSha];
	const commits = raw
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean);
	return commits.length > 0 ? commits : [targetCommitSha];
}

function resolveCanonicalDependencySourceCheckout(gitCommonDirectory: string, fallbackRepositoryPath: string): string {
	// 若 gitCommonDirectory 为 <mainCheckout>/.git，优先使用持久主仓库的 node_modules，避免链接到随时删除的任务 worktree。
	if (basename(gitCommonDirectory) === ".git") {
		const mainCheckout = dirname(gitCommonDirectory);
		if (existsSync(join(mainCheckout, "node_modules"))) {
			return mainCheckout;
		}
	}
	return fallbackRepositoryPath;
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
			// 自动修复悬空软链（例如原触发任务 worktree 已被清理）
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
	const gitMarkerPath = join(worktreePath, ".git");
	if (existsSync(gitMarkerPath)) {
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
	// 仅链接根与 web-ui 依赖（与 local-redeployment 安装布局一致，绝不把桌面依赖强塞进根/前端列车环境）
	const dependencySourceRepo = resolveCanonicalDependencySourceCheckout(gitCommonDirectory, sourceRepositoryPath);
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
	if (jsonReportDir) {
		mkdirSync(jsonReportDir, { recursive: true });
	}
	try {
		let effectiveArgv: string[];
		if (input.stage === "root-tests" && jsonReportPath) {
			effectiveArgv = [
				input.argv[0] ?? "npm",
				"run",
				"test:full",
				"--",
				"--reporter=default",
				"--reporter=json",
				`--outputFile=${jsonReportPath}`,
			];
		} else if (input.stage === "web:test" && jsonReportPath) {
			effectiveArgv = [
				input.argv[0] ?? "npm",
				"run",
				"web:test:full",
				"--",
				"--reporter=default",
				"--reporter=json",
				`--outputFile=${jsonReportPath}`,
			];
		} else {
			effectiveArgv = [...input.argv];
		}

		const command = effectiveArgv[0];
		if (!command) {
			throw new Error(`阶段 ${input.stage} 缺少可执行命令`);
		}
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
						// 同步落盘活跃子进程组，彻底消除“异步登记晚于清理/返回或被 SIGKILL 抢跑”竞态；
						// 登记失败时立刻终止刚拉起的子进程组并 fail-closed 报错。
						input.onStageProcessStarted(child.pid);
					} catch (registerError) {
						try {
							process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
						} catch {
							// 忽略已退出错误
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
						// 忽略清理异常，保留原始 spawn 错误
					}
					rejectPromise(error);
				});
				child.on("close", (code, signal) => {
					try {
						input.onStageProcessExited?.();
					} catch {
						// 忽略已清理文件错误
					}
					const signalNum =
						signal && signal in osConstants.signals
							? osConstants.signals[signal as keyof typeof osConstants.signals]
							: 15;
					resolvePromise({
						exitCode: signal ? 128 + signalNum : (code ?? 1),
						stdout,
						stderr,
					});
				});
			},
		);

		let failingTestFiles: string[] = [];
		if (jsonReportPath && existsSync(jsonReportPath)) {
			try {
				const parsed = parseVitestJsonTestFileResults(readFileSync(jsonReportPath, "utf8"), input.worktreePath);
				failingTestFiles = parsed
					.filter((item) => item.status === "failed")
					.map((item) => item.testFile)
					.sort();
			} catch {
				// JSON 解析失败时仍以非零退出码标红
			}
		}

		return {
			...result,
			durationMs: Date.now() - startedAt,
			failingTestFiles,
		};
	} finally {
		if (jsonReportDir) {
			await rm(jsonReportDir, { recursive: true, force: true });
		}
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
	/**
	 * 在仍持有单飞列车锁时执行失败排抖与归因回调（返回归因报告路径），防止释放锁后与新列车竞态改写同一隔离 worktree。
	 */
	onFailureInsideLock?: (context: {
		runRecord: MainlineTrainRunRecord;
		isolatedWorktreePath: string;
	}) => Promise<string | null>;
}): Promise<RunMainlineTestTrainResult> {
	const repositoryPath = resolve(options.repositoryPath);
	const baseRef = options.baseRef ?? "main";
	const env = options.env ?? process.env;
	const gitCommonDirectory = resolveGitCommonDirectory(repositoryPath, env);
	const bootstrapEnv = computeValidationRuntimeEnvironment(repositoryPath, {
		...options.environmentOverrides,
		dependencyScope: "root",
	});
	const platformKey = bootstrapEnv.platformKey;
	const runId = `train-${Date.now()}-${randomUUID().slice(0, 8)}`;

	const lockResult = await acquireMainlineTestTrainLock({
		gitCommonDirectory,
		platformKey,
		runId,
		stateRootDirectory: options.stateRootDirectory,
		env,
	});
	if (!lockResult.acquired) {
		return {
			outcome: "already_running",
			holder: lockResult.holder,
		};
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

		// 若上一趟列车父进程被 SIGKILL 但阶段子进程组仍在跑，先彻底回收孤儿进程组，防止与本趟 checkout/clean 竞态
		const orphanReaped = await reapOrphanTrainStageProcessGroupIfAlive({
			gitCommonDirectory,
			platformKey,
			stateRootDirectory: options.stateRootDirectory,
			env,
		});
		if (!orphanReaped) {
			return {
				outcome: "already_running",
				holder: null,
			};
		}

		// 准备独立只读 detached worktree，并在该隔离检出（而非调用方脏工作树）上计算真实环境指纹
		const isolatedWorktreePath = join(repoStateDir, "worktrees", platformKey);
		prepareIsolatedTrainWorktree({
			sourceRepositoryPath: repositoryPath,
			gitCommonDirectory,
			worktreePath: isolatedWorktreePath,
			targetCommitSha,
			env,
		});

		const isolatedRuntimeEnv = computeValidationRuntimeEnvironment(isolatedWorktreePath, {
			...options.environmentOverrides,
			dependencyScope: "root",
		});
		const isolatedWebRuntimeEnv = computeValidationRuntimeEnvironment(isolatedWorktreePath, {
			...options.environmentOverrides,
			dependencyScope: "web",
		});
		const isolatedDesktopRuntimeEnv = computeValidationRuntimeEnvironment(isolatedWorktreePath, {
			...options.environmentOverrides,
			dependencyScope: "desktop",
		});
		const baselineEnvByScope: Record<ValidationDependencyScope, ValidationRuntimeEnvironment> = {
			root: isolatedRuntimeEnv,
			web: isolatedWebRuntimeEnv,
			desktop: isolatedDesktopRuntimeEnv,
		};
		const baselineEnvKeyByScope: Record<ValidationDependencyScope, string> = {
			root: isolatedRuntimeEnv.environmentKeySha256,
			web: isolatedWebRuntimeEnv.environmentKeySha256,
			desktop: isolatedDesktopRuntimeEnv.environmentKeySha256,
		};
		let anyStageEnvDivergedFromTrainBaseline = false;
		const candidateSnapshot = captureCleanCandidateTreeSnapshot(isolatedWorktreePath, targetCommitSha, env);
		const requiredStages = DEFAULT_TRAIN_STAGES.filter(
			(def) => !def.requiresWebUiDirectory || existsSync(join(isolatedWorktreePath, "web-ui", "package.json")),
		);
		const selectedStageNames = options.stages ? new Set(options.stages) : null;
		const activeStages = requiredStages.filter((def) => !selectedStageNames || selectedStageNames.has(def.stage));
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
		};

		for (const def of activeStages) {
			const stageDependencyScope = resolveDependencyScopeForSuite(def.suiteScope);
			const expectedBaselineEnv = baselineEnvByScope[stageDependencyScope];
			const observedCurrentEnvBeforeLookup = computeValidationRuntimeEnvironment(isolatedWorktreePath, {
				...options.environmentOverrides,
				dependencyScope: stageDependencyScope,
			});
			// 严禁复用偏离本趟列车起跑基准环境的收据：既绑定 precomputedEnvironment=expectedBaselineEnv，又核对当前实际依赖未漂移
			const reusedMatch =
				observedCurrentEnvBeforeLookup.environmentKeySha256 === expectedBaselineEnv.environmentKeySha256
					? await lookupLatestPassedSharedValidationReceipt({
							storeRootDirectory: options.receiptStoreRootDirectory,
							env,
							repositoryPath: isolatedWorktreePath,
							commitRef: targetCommitSha,
							subtreeScope: def.subtreeScope,
							suiteScope: def.suiteScope,
							precomputedEnvironment: expectedBaselineEnv,
							environmentOverrides: options.environmentOverrides,
						})
					: null;
			if (
				reusedMatch &&
				reusedMatch.receipt.environment.environmentKeySha256 === expectedBaselineEnv.environmentKeySha256
			) {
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
			const runStageWithProcessGroupTracking = async () =>
				await executor({
					stage: def.stage,
					worktreePath: isolatedWorktreePath,
					argv: def.argv,
					env: childEnv,
					onStageProcessStarted: (pid) => {
						recordActiveTrainStageProcessGroupSync({
							gitCommonDirectory,
							platformKey,
							runId,
							pgid: pid,
							pid,
							stateRootDirectory: options.stateRootDirectory,
							env,
						});
					},
					onStageProcessExited: () => {
						clearActiveTrainStageProcessGroupSync({
							gitCommonDirectory,
							platformKey,
							stateRootDirectory: options.stateRootDirectory,
							env,
						});
					},
				});

			let beforeStageEnv = computeValidationRuntimeEnvironment(isolatedWorktreePath, {
				...options.environmentOverrides,
				dependencyScope: stageDependencyScope,
			});
			let stageStartedAtIso = new Date().toISOString();
			let execOutput = await runStageWithProcessGroupTracking();
			let stageConcludedAtIso = new Date().toISOString();
			let afterStageEnv = computeValidationRuntimeEnvironment(isolatedWorktreePath, {
				...options.environmentOverrides,
				dependencyScope: stageDependencyScope,
			});

			// 防止阶段执行期间主仓增量安装 node_modules 导致“旧依赖通过却签给新依赖”：检测到依赖环境漂移时自动重跑一次以对齐环境，若再次漂移则 fail-closed。
			if (beforeStageEnv.environmentKeySha256 !== afterStageEnv.environmentKeySha256) {
				beforeStageEnv = afterStageEnv;
				stageStartedAtIso = new Date().toISOString();
				execOutput = await runStageWithProcessGroupTracking();
				stageConcludedAtIso = new Date().toISOString();
				afterStageEnv = computeValidationRuntimeEnvironment(isolatedWorktreePath, {
					...options.environmentOverrides,
					dependencyScope: stageDependencyScope,
				});
			}

			if (beforeStageEnv.environmentKeySha256 !== afterStageEnv.environmentKeySha256) {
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

			// 记录是否与本趟列车起跑基准环境偏离（即使后续阶段又退回原环境 A->B->A，也严禁把混杂环境结果推进为 A 绿水位）
			if (beforeStageEnv.environmentKeySha256 !== baselineEnvKeyByScope[stageDependencyScope]) {
				anyStageEnvDivergedFromTrainBaseline = true;
			}

			const passed = execOutput.exitCode === 0;

			// 若失败测试污染了隔离 worktree，仍捕获异常以保证 runRecord 与失败归因永不丢失；
			// 若 web:test 因源码含无法静态解析的动态导入不支持 web-ui-subtree，自动回退签发 full-tree 收据（不把已通过测试错判失败）
			let recordedReceiptPath: string | null = null;
			try {
				const recorded = await recordSharedValidationReceipt({
					storeRootDirectory: options.receiptStoreRootDirectory,
					env,
					repositoryPath: isolatedWorktreePath,
					commitRef: targetCommitSha,
					subtreeScope: def.subtreeScope,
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
					expectedEnvironmentKeySha256: beforeStageEnv.environmentKeySha256,
					environmentOverrides: options.environmentOverrides,
				});
				recordedReceiptPath = recorded.receiptPath;
				receiptPaths[def.stage] = recorded.receiptPath;
			} catch (receiptError) {
				if (receiptError instanceof UnresolvableSubtreeDependencyError && def.subtreeScope !== "full-tree") {
					try {
						const fallbackRecorded = await recordSharedValidationReceipt({
							storeRootDirectory: options.receiptStoreRootDirectory,
							env,
							repositoryPath: isolatedWorktreePath,
							commitRef: targetCommitSha,
							subtreeScope: "full-tree",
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
							expectedEnvironmentKeySha256: beforeStageEnv.environmentKeySha256,
							environmentOverrides: options.environmentOverrides,
						});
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
					// 通过阶段却发生工作树污染或环境漂移：fail-closed 视为失败，禁止推进水位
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

			const stageFailingFiles = execOutput.failingTestFiles ?? [];
			for (const file of stageFailingFiles) {
				failingTestFiles.add(file);
			}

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
				if (options.stopOnFirstFailure !== false) {
					break;
				}
			}
		}

		// 收口前核验整轮验证覆盖的根与 web 依赖环境未在阶段间漂移，确保水位绑定的环境与实际验证一致
		if (!anyFailed) {
			const finalRootEnv = computeValidationRuntimeEnvironment(isolatedWorktreePath, {
				...options.environmentOverrides,
				dependencyScope: "root",
			});
			const finalWebEnv = computeValidationRuntimeEnvironment(isolatedWorktreePath, {
				...options.environmentOverrides,
				dependencyScope: "web",
			});
			const ranWebStage = activeStages.some(
				(def) => def.suiteScope === "web:test" || def.suiteScope === "web:typecheck",
			);
			if (
				anyStageEnvDivergedFromTrainBaseline ||
				finalRootEnv.environmentKeySha256 !== isolatedRuntimeEnv.environmentKeySha256 ||
				(ranWebStage && finalWebEnv.environmentKeySha256 !== isolatedWebRuntimeEnv.environmentKeySha256)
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
			environmentKeySha256: isolatedRuntimeEnv.environmentKeySha256,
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

		// 失败自动排抖与二分归因必须在释放单飞锁之前完成，避免下一趟列车并发改写同一 worktree
		if (anyFailed && options.onFailureInsideLock) {
			const triageReportPath = await options.onFailureInsideLock({
				runRecord,
				isolatedWorktreePath,
			});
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

		// 仅当全部必选阶段完整通过/复用时才推进当前平台水位（局部 stages 子集运行不推进水位）
		const nextWatermark =
			!anyFailed && coversAllRequiredStages
				? {
						platformKey,
						osPlatform: isolatedRuntimeEnv.osPlatform,
						cpuArch: isolatedRuntimeEnv.cpuArch,
						nodeVersion: isolatedRuntimeEnv.nodeVersion,
						environmentKeySha256: isolatedRuntimeEnv.environmentKeySha256,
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
