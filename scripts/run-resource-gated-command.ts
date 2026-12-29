import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	accessSync,
	createWriteStream,
	existsSync,
	constants as fsConstants,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	type WriteStream,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	type CleanCandidateTreeSnapshot,
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
	evaluateSharedValidationReceiptSafetyGate,
	hasCleanTreeWorkingDirectoryForReceipts,
	hasExistingReceiptBucketForRepository,
	hasPackagedDistributionArtifact,
	isSharedValidationReceiptsEnabled,
	lookupLatestPassedSharedValidationReceiptAcrossScopes,
	recordSharedValidationReceipt,
	resolveDependencyScopeForSuite,
	rootTestExecutionEnvironment,
	SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR,
	UnresolvableSubtreeDependencyError,
	type ValidationRuntimeEnvironment,
	type ValidationSubtreeScope,
	type ValidationSuiteScope,
} from "../src/validation-cache/shared-validation-receipt-store";

import {
	CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR,
	CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR,
	CANARY_OUTCOME_FILE_ENV_VAR,
	captureInvokingRepositoryEvidenceSnapshot,
	compareInvokingRepositoryEvidenceSnapshots,
	formatCleanTreeBaselineFingerprint,
} from "../test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary";
import {
	DEVELOPMENT_REPORT_ENV,
	FAILURE_OBSERVATION_ENV,
	recordValidationInterruption,
	unavailableValidationTool,
	writeValidationObservation,
} from "../test/output-mode/development-validation-reporter";
import {
	acquireHostTestResourceSlot,
	classifyVitestResourcePool,
	clearTestRunIdentity,
	evaluateFullTestSuiteExecutionGuard,
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR,
	HOST_TEST_RESOURCE_GATE_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	type HostTestResourcePool,
	identifyTestRun,
	isProcessAlive,
	isVitestWatchMode,
	normalizeTestColorEnvironment,
	readCanaryStructuredOutcome,
	resolveExplicitHostTestResourcePoolOverride,
	STAGED_FULL_ROOT_TEST_PROJECTS,
} from "../test/utilities/host-test-resource-concurrency-gate";

export { readCanaryStructuredOutcome, STAGED_FULL_ROOT_TEST_PROJECTS };

type SupportedGatedCommandMode =
	| "typecheck"
	| "web:typecheck"
	| "web:test"
	| "web:test:full"
	| "web:test:watch"
	| "test"
	| "check"
	| "check:full"
	| "test:full";

export function shouldUseStagedFullRootTests(extraArgs: readonly string[]): boolean {
	return extraArgs.length === 0;
}

export function shouldRecordConclusiveReceiptOutcome(options: {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	suiteScope?: ValidationSuiteScope;
	spawnError?: boolean;
	snapshotDrifted?: boolean;
	canaryDrifted?: boolean;
	teeWriteFailed?: boolean;
}): "passed" | "failed" | null {
	if (options.spawnError || options.snapshotDrifted || options.canaryDrifted || options.teeWriteFailed) {
		return null;
	}
	if (options.signal !== null || options.exitCode === null) {
		return null;
	}
	if (options.exitCode === 0) {
		return "passed";
	}
	// 126/127=命令不可执行/未找到，128+signo(129..255)=被信号/OOM/段错误/Ctrl-C/SIGTERM 终止：
	// 均非确定性测试或类型检查质量失败，严禁写入 failed 投毒收据池。
	if (options.exitCode >= 126 && options.exitCode <= 255) {
		return null;
	}
	// tsc --noEmit 在存在类型诊断错误时固定返回退出码 2（ExitStatus.DiagnosticsPresent_OutputsGenerated），
	// 因此 typecheck / web:typecheck 必须把 exitCode=2 记为确定性 failed；其他套件将 exitCode=2 视为参数/护栏拦截非确定性退出。
	if (options.exitCode === 2 && options.suiteScope !== "typecheck" && options.suiteScope !== "web:typecheck") {
		return null;
	}
	return "failed";
}

interface ReceiptBaselineEvidence {
	snapshot: CleanCandidateTreeSnapshot;
	environment: ValidationRuntimeEnvironment;
}

interface ReceiptTeeLogContext {
	tempDir: string;
	stdoutPath: string;
	stderrPath: string;
	stdoutStream: WriteStream;
	stderrStream: WriteStream;
	hasWriteError: () => boolean;
	closeAndFlush: () => Promise<void>;
	cleanup: () => void;
}

function createReceiptTeeLogContext(): ReceiptTeeLogContext {
	const tempDir = mkdtempSync(join(tmpdir(), "cline-kanban-receipt-logs-"));
	const stdoutPath = join(tempDir, "stdout.log");
	const stderrPath = join(tempDir, "stderr.log");
	const stdoutStream = createWriteStream(stdoutPath, { flags: "a", mode: 0o600 });
	const stderrStream = createWriteStream(stderrPath, { flags: "a", mode: 0o600 });
	let closed = false;
	let writeFailed = false;
	const markWriteFailed = (): void => {
		writeFailed = true;
	};
	// 运行期常驻 error 监听器：若发生 ENOSPC 或临时目录被清理，降级停用收据签发而非崩掉测试包装进程。
	stdoutStream.on("error", markWriteFailed);
	stderrStream.on("error", markWriteFailed);
	const context: ReceiptTeeLogContext = {
		tempDir,
		stdoutPath,
		stderrPath,
		stdoutStream,
		stderrStream,
		hasWriteError: () => writeFailed,
		async closeAndFlush() {
			if (closed) return;
			closed = true;
			const closeStream = (stream: WriteStream) =>
				new Promise<void>((resolveStream) => {
					if (stream.destroyed || stream.writableFinished || stream.closed) {
						resolveStream();
						return;
					}
					let settled = false;
					const settle = () => {
						if (settled) return;
						settled = true;
						resolveStream();
					};
					stream.once("finish", settle);
					stream.once("close", settle);
					stream.once("error", () => {
						writeFailed = true;
						settle();
					});
					try {
						stream.end();
					} catch {
						writeFailed = true;
						settle();
					}
				});
			await Promise.all([closeStream(stdoutStream), closeStream(stderrStream)]);
		},
		cleanup() {
			try {
				rmSync(tempDir, { recursive: true, force: true });
			} catch {
				// 忽略临时日志目录清理失败。
			}
		},
	};
	return context;
}

function evaluateSubstepReceiptEligibility(options: {
	suiteScope: ValidationSuiteScope;
	repositoryRootPath: string;
	extraArgs: readonly string[];
	env: NodeJS.ProcessEnv;
}): { eligible: boolean; reason: string | null } {
	if (!isSharedValidationReceiptsEnabled(options.env)) {
		return { eligible: false, reason: "disabled" };
	}
	if (options.extraArgs.length > 0) {
		return { eligible: false, reason: "filtered_args" };
	}
	const safety = evaluateSharedValidationReceiptSafetyGate({
		suiteScope: options.suiteScope,
		repositoryPath: options.repositoryRootPath,
		env: options.env,
	});
	if (!safety.allowed) {
		return { eligible: false, reason: safety.reason };
	}
	if (!hasCleanTreeWorkingDirectoryForReceipts(options.repositoryRootPath, options.env)) {
		return { eligible: false, reason: "dirty_worktree" };
	}
	return { eligible: true, reason: null };
}

function captureCleanReceiptBaseline(
	repositoryRootPath: string,
	suiteScope: ValidationSuiteScope,
	env: NodeJS.ProcessEnv,
): ReceiptBaselineEvidence | null {
	try {
		const snapshot = captureCleanCandidateTreeSnapshot(repositoryRootPath, "HEAD", env);
		const environment = computeValidationRuntimeEnvironment(repositoryRootPath, {
			dependencyScope: resolveDependencyScopeForSuite(suiteScope),
		});
		return { snapshot, environment };
	} catch {
		return null;
	}
}

function verifyCleanReceiptBaselineUnchanged(
	repositoryRootPath: string,
	suiteScope: ValidationSuiteScope,
	baseline: ReceiptBaselineEvidence,
	env: NodeJS.ProcessEnv,
): boolean {
	if (suiteScope === "root-tests" && hasPackagedDistributionArtifact(repositoryRootPath)) {
		return false;
	}
	const current = captureCleanReceiptBaseline(repositoryRootPath, suiteScope, env);
	if (!current) return false;
	return (
		current.snapshot.commitSha === baseline.snapshot.commitSha &&
		current.snapshot.treeOid === baseline.snapshot.treeOid &&
		current.snapshot.contentManifestSha256 === baseline.snapshot.contentManifestSha256 &&
		current.environment.environmentKeySha256 === baseline.environment.environmentKeySha256
	);
}

export interface CrossScopeConclusiveReceiptCandidate {
	subtreeScope: ValidationSubtreeScope;
	status: "passed" | "failed" | "corrupted";
	concludedAtIso?: string;
	concludedAtMs?: number;
	receiptPath: string;
}

/**
 * 在多个候选作用域（例如 `web-ui-subtree` 与 `full-tree`）间合并最新确定性收据结论：
 * 严格按 `Date.parse(concludedAtIso)` 毫秒值降序选最新（对齐单桶排序语义，兼容不同 ISO/时区格式）；
 * 任一作用域存在 `corrupted` 或同时间戳冲突时按 fail-closed 阻断复用（`failed` / `corrupted` 优先于 `passed`）。
 */
export function selectNewestCrossScopeConclusiveReceipt(
	candidates: readonly CrossScopeConclusiveReceiptCandidate[],
): CrossScopeConclusiveReceiptCandidate | null {
	if (candidates.length === 0) return null;
	const corrupted = candidates.find((candidate) => candidate.status === "corrupted");
	if (corrupted) return corrupted;
	const resolveTimestampMs = (candidate: CrossScopeConclusiveReceiptCandidate): number => {
		if (typeof candidate.concludedAtMs === "number" && Number.isFinite(candidate.concludedAtMs)) {
			return candidate.concludedAtMs;
		}
		if (candidate.concludedAtIso) {
			const parsed = Date.parse(candidate.concludedAtIso);
			if (Number.isFinite(parsed)) return parsed;
		}
		return 0;
	};
	const sorted = [...candidates].sort((left, right) => {
		const timeCmp = resolveTimestampMs(right) - resolveTimestampMs(left);
		if (timeCmp !== 0) return timeCmp;
		if (left.status !== right.status) {
			return left.status === "failed" ? -1 : 1;
		}
		return left.subtreeScope.localeCompare(right.subtreeScope);
	});
	return sorted[0] ?? null;
}

export async function tryReuseSharedValidationReceiptForSubstep(options: {
	suiteScope: ValidationSuiteScope;
	repositoryRootPath: string;
	extraArgs: readonly string[];
	env: NodeJS.ProcessEnv;
	precomputedBaseline?: ReceiptBaselineEvidence | null;
}): Promise<boolean> {
	const eligibility = evaluateSubstepReceiptEligibility(options);
	if (!eligibility.eligible) {
		if (eligibility.reason?.startsWith("opt_in_env:") || eligibility.reason === "packaged_dist_present") {
			process.stderr.write(
				`[shared-validation-receipt] 跳过 ${options.suiteScope} 收据复用与签发（${eligibility.reason}）。\n`,
			);
		}
		return false;
	}
	if (
		!hasExistingReceiptBucketForRepository({
			repositoryPath: options.repositoryRootPath,
			suiteScope: options.suiteScope,
			env: options.env,
		})
	) {
		return false;
	}

	const baseline =
		options.precomputedBaseline ??
		captureCleanReceiptBaseline(options.repositoryRootPath, options.suiteScope, options.env);
	if (!baseline) return false;

	const candidateSubtreeScopes: ValidationSubtreeScope[] =
		options.suiteScope === "web:test" ? ["web-ui-subtree", "full-tree"] : ["full-tree"];
	const matched = await lookupLatestPassedSharedValidationReceiptAcrossScopes({
		repositoryPath: options.repositoryRootPath,
		subtreeScopes: candidateSubtreeScopes,
		suiteScope: options.suiteScope,
		env: options.env,
		precomputedEnvironment: baseline.environment,
		precomputedSnapshot: baseline.snapshot,
	});
	if (!matched) {
		return false;
	}
	// 异步校验日志哈希与收据文件期间工作树/依赖可能被并发改写：返回复用前必须同步二次核验基线未变（消除 TOCTOU）。
	if (!verifyCleanReceiptBaselineUnchanged(options.repositoryRootPath, options.suiteScope, baseline, options.env)) {
		return false;
	}
	if (options.suiteScope === "web:test" && options.extraArgs.length === 0) {
		// 沿用的阶段没有本轮 Vitest 文件列表。单列原证明及本次被测树，不伪造实际执行。
		writeValidationObservation(options.env[DEVELOPMENT_REPORT_ENV], "web-receipt.json", {
			path: matched.match.receiptPath,
			sha256: matched.match.receiptSha256,
			tree: baseline.snapshot.treeOid,
			manifest: baseline.snapshot.contentManifestSha256,
			environment: baseline.environment.environmentKeySha256,
			target: matched.match.receipt.subtreeFingerprint.targetFingerprintSha256,
		});
	}
	process.stdout.write(
		`[shared-validation-receipt] 0s 复用 ${options.suiteScope} (${matched.subtreeScope}) 通过收据：${matched.match.receiptPath}\n`,
	);
	return true;
}

async function recordSubstepSharedValidationReceiptSafely(options: {
	repositoryRootPath: string;
	suiteScope: ValidationSuiteScope;
	preferredSubtreeScope: ValidationSubtreeScope;
	argv: readonly string[];
	status: "passed" | "failed";
	exitCode: number;
	teeContext: ReceiptTeeLogContext;
	baseline: ReceiptBaselineEvidence;
	startedAtIso: string;
	concludedAtIso: string;
	env: NodeJS.ProcessEnv;
}): Promise<void> {
	const writeWithScope = async (subtreeScope: ValidationSubtreeScope) =>
		await recordSharedValidationReceipt({
			repositoryPath: options.repositoryRootPath,
			env: options.env,
			subtreeScope,
			suiteScope: options.suiteScope,
			argv: options.argv,
			status: options.status,
			exitCode: options.exitCode,
			stdoutSourcePath: options.teeContext.stdoutPath,
			stderrSourcePath: options.teeContext.stderrPath,
			startedAtIso: options.startedAtIso,
			concludedAtIso: options.concludedAtIso,
			producerKind: "manual-check",
			expectedEnvironmentKeySha256: options.baseline.environment.environmentKeySha256,
			expectedCommitSha: options.baseline.snapshot.commitSha,
			expectedTreeOid: options.baseline.snapshot.treeOid,
			expectedContentManifestSha256: options.baseline.snapshot.contentManifestSha256,
		});
	try {
		await writeWithScope(options.preferredSubtreeScope);
	} catch (error) {
		if (error instanceof UnresolvableSubtreeDependencyError && options.preferredSubtreeScope !== "full-tree") {
			try {
				await writeWithScope("full-tree");
			} catch {
				// 收据签发失败不掩盖真实命令结果。
			}
		}
	}
}

const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
	SIGINT: 130,
	SIGTERM: 143,
};

function resolveRepositoryRootDirectory(): string {
	const currentFilePath = fileURLToPath(import.meta.url);
	return realpathSync(resolve(dirname(currentFilePath), ".."));
}

interface TscIncrementalCacheLockOwner {
	token: string;
	wrapperPid: number;
	childPid: number | null;
}

interface TscIncrementalCacheLease {
	tsBuildInfoFilePath: string;
	updateChildPid: (childPid: number) => void;
	release: () => void;
}

function readTscCacheLockOwner(ownerFilePath: string): TscIncrementalCacheLockOwner | null {
	try {
		return JSON.parse(readFileSync(ownerFilePath, "utf8")) as TscIncrementalCacheLockOwner;
	} catch {
		return null;
	}
}

function writeTscCacheLockOwner(ownerFilePath: string, owner: TscIncrementalCacheLockOwner): void {
	const tempPath = `${ownerFilePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tempPath, `${JSON.stringify(owner)}\n`, "utf8");
	renameSync(tempPath, ownerFilePath);
}

function tryAcquireTscIncrementalBuildInfoLease(
	repositoryRootPath: string,
	projectName: "root" | "web-ui",
): TscIncrementalCacheLease | null {
	try {
		const explicitCacheRoot = process.env.KANBAN_TSC_INCREMENTAL_CACHE_DIR?.trim();
		const cacheRoot =
			explicitCacheRoot && explicitCacheRoot.length > 0
				? explicitCacheRoot
				: join(homedir(), ".cline", "kanban-test-ephemeral", "tsc-cache");
		const worktreeKey = createHash("sha1").update(repositoryRootPath).digest("hex").slice(0, 12);
		const projectCacheDir = join(cacheRoot, worktreeKey);
		mkdirSync(projectCacheDir, { recursive: true });
		accessSync(projectCacheDir, fsConstants.W_OK);

		// 同一 worktree 并发跑同一项目的 tsc 时，避免两个进程同时覆写同一份 .tsbuildinfo；
		// 第二个并发进程直接退回非增量 --noEmit（既不损坏缓存也不死锁）。
		const lockDir = join(projectCacheDir, `${projectName}.tsbuildinfo.lock`);
		const ownerFilePath = join(lockDir, "owner.json");
		const token = `${process.pid}-${randomBytes(6).toString("hex")}`;
		const writeSelfOwner = () => {
			writeTscCacheLockOwner(ownerFilePath, { token, wrapperPid: process.pid, childPid: null });
		};
		const acquireLock = (): boolean => {
			try {
				mkdirSync(lockDir);
				writeSelfOwner();
				return true;
			} catch (error: unknown) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				if (code !== "EEXIST") return false;
				try {
					const owner = readTscCacheLockOwner(ownerFilePath);
					const wrapperAlive = owner ? isProcessAlive(owner.wrapperPid) : false;
					const childAlive = owner?.childPid ? isProcessAlive(owner.childPid) : false;
					if (owner && !wrapperAlive && !childAlive) {
						const staleTarget = `${lockDir}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
						renameSync(lockDir, staleTarget);
						rmSync(staleTarget, { recursive: true, force: true });
						mkdirSync(lockDir);
						writeSelfOwner();
						return true;
					}
				} catch {
					// 锁正被写或被清理，按忙碌降级为非增量。
				}
				return false;
			}
		};

		if (!acquireLock()) {
			return null;
		}
		let released = false;
		const updateChildPid = (childPid: number) => {
			if (released || !Number.isInteger(childPid) || childPid <= 0) return;
			try {
				const currentOwner = readTscCacheLockOwner(ownerFilePath);
				if (currentOwner?.token !== token) return;
				writeTscCacheLockOwner(ownerFilePath, { ...currentOwner, childPid });
			} catch {
				// 忽略子进程记录异常。
			}
		};
		const release = () => {
			if (released) return;
			released = true;
			try {
				const currentOwner = readTscCacheLockOwner(ownerFilePath);
				if (currentOwner?.token === token) {
					rmSync(lockDir, { recursive: true, force: true });
				}
			} catch {
				// 忽略。
			}
		};
		return {
			tsBuildInfoFilePath: join(projectCacheDir, `${projectName}.tsbuildinfo`),
			updateChildPid,
			release,
		};
	} catch {
		// 只读 $HOME（如 Codex workspace-write 沙箱）无法创建缓存目录时自动降级为非增量 tsc --noEmit。
		return null;
	}
}

export function isIncrementalTscDisabled(extraArgs: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
	const envFlag = env.KANBAN_TSC_INCREMENTAL?.trim().toLowerCase();
	if (envFlag === "off" || envFlag === "0" || envFlag === "false") {
		return true;
	}
	for (let index = 0; index < extraArgs.length; index++) {
		const arg = extraArgs[index] ?? "";
		if (
			arg === "--incremental" ||
			arg.startsWith("--incremental=") ||
			arg === "--tsBuildInfoFile" ||
			arg.startsWith("--tsBuildInfoFile=")
		) {
			return true;
		}
	}
	return false;
}

function resolveBinaryExecutable(candidateDirectories: readonly string[], binaryName: string): string {
	const executableSuffix = process.platform === "win32" ? ".cmd" : "";
	for (const directory of candidateDirectories) {
		const candidatePath = join(directory, `${binaryName}${executableSuffix}`);
		if (existsSync(candidatePath)) {
			return candidatePath;
		}
	}
	return `${binaryName}${executableSuffix}`;
}

function buildChildEnvironment(options: { heavySlotExclusive: boolean; allowFullSuite?: boolean }): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR];
	delete env[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR];
	delete env[HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR];
	env[HOST_TEST_RESOURCE_GATE_ENV_VAR] = "off";
	if (options.heavySlotExclusive) {
		env[HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR] = "1";
	}
	if (options.allowFullSuite) {
		env[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR] = "1";
	}
	return env;
}

function resolveCommandPlan(
	mode: "typecheck" | "web:typecheck" | "web:test" | "web:test:full" | "web:test:watch",
	repositoryRootPath: string,
	extraArgs: readonly string[],
): {
	pool: HostTestResourcePool;
	command: string;
	args: string[];
	cwd: string;
	commandLabel: string;
	allowFullSuite: boolean;
	interactiveWatchMode: boolean;
	onChildSpawn: (childPid: number) => void;
	releaseExtraResources: () => void;
} {
	const rootBinDir = join(repositoryRootPath, "node_modules", ".bin");
	const webUiDir = join(repositoryRootPath, "web-ui");
	const webBinDir = join(webUiDir, "node_modules", ".bin");
	const explicitPool = resolveExplicitHostTestResourcePoolOverride(process.env);

	if (mode === "typecheck" || mode === "web:typecheck") {
		const projectName = mode === "typecheck" ? "root" : "web-ui";
		const incrementalLease = isIncrementalTscDisabled(extraArgs)
			? null
			: tryAcquireTscIncrementalBuildInfoLease(repositoryRootPath, projectName);
		const incrementalArgs = incrementalLease
			? ["--incremental", "--tsBuildInfoFile", incrementalLease.tsBuildInfoFilePath]
			: [];
		return {
			pool: explicitPool ?? "typecheck",
			command: resolveBinaryExecutable(mode === "typecheck" ? [rootBinDir] : [webBinDir, rootBinDir], "tsc"),
			args: ["-p", "tsconfig.json", "--noEmit", ...incrementalArgs, ...extraArgs],
			cwd: mode === "typecheck" ? repositoryRootPath : webUiDir,
			commandLabel: mode,
			allowFullSuite: false,
			interactiveWatchMode: false,
			onChildSpawn: (childPid) => incrementalLease?.updateChildPid(childPid),
			releaseExtraResources: () => incrementalLease?.release(),
		};
	}

	// web:test / web:test:full / web:test:watch
	const vitestArgs =
		mode === "web:test:watch"
			? [...extraArgs]
			: extraArgs[0] === "related"
				? ["related", ...(extraArgs.includes("--run") ? extraArgs.slice(1) : ["--run", ...extraArgs.slice(1)])]
				: ["run", ...extraArgs];
	return {
		pool: explicitPool ?? classifyVitestResourcePool(vitestArgs, { target: "web-vitest" }),
		command: resolveBinaryExecutable([webBinDir, rootBinDir], "vitest"),
		args: vitestArgs,
		cwd: webUiDir,
		commandLabel: `${mode} ${extraArgs.slice(0, 3).join(" ")}`.trim(),
		allowFullSuite: mode === "web:test:full",
		interactiveWatchMode: isVitestWatchMode(vitestArgs),
		onChildSpawn: () => {},
		releaseExtraResources: () => {},
	};
}

function hasExplicitProjectFlag(args: readonly string[]): boolean {
	return args.some(
		(token) => token === "--project" || token === "-p" || token.startsWith("--project=") || token.startsWith("-p="),
	);
}

interface CommandCompletion {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	forwardedSignal?: "SIGINT" | "SIGTERM";
	spawnError: boolean;
	toolUnavailable?: boolean;
}

function resultCode(result: CommandCompletion, env: NodeJS.ProcessEnv) {
	const exitCode = result.exitCode ?? (result.signal ? (SIGNAL_EXIT_CODES[result.signal] ?? 1) : 1);
	if (exitCode !== 0)
		recordValidationInterruption(env[DEVELOPMENT_REPORT_ENV] ?? env.CLINE_HANDBACK_OBSERVATION, {
			exitCode,
			signal: result.signal ?? result.forwardedSignal,
			toolUnavailable: result.toolUnavailable,
		});
	return exitCode;
}

export async function runInheritedValidationCommand(options: {
	command: string;
	args: readonly string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}) {
	return resultCode(await spawnCommandWithOptionalReceiptTee(options), options.env);
}

function spawnCommandWithOptionalReceiptTee(options: {
	command: string;
	args: readonly string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	onSpawn?: (pid: number) => void;
	teeContext?: ReceiptTeeLogContext | null;
}): Promise<CommandCompletion> {
	const tee = options.teeContext;
	return new Promise((resolvePromise) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(options.command, [...options.args], {
				cwd: options.cwd,
				env: options.env,
				stdio: tee ? ["inherit", "pipe", "pipe"] : "inherit",
				shell: process.platform === "win32" && options.command.toLowerCase().endsWith(".cmd"),
			});
		} catch (error: unknown) {
			process.stderr.write(`命令启动失败：${error instanceof Error ? error.message : String(error)}\n`);
			resolvePromise({
				exitCode: 1,
				signal: null,
				spawnError: true,
				toolUnavailable: unavailableValidationTool(error),
			});
			return;
		}
		if (child.pid) {
			options.onSpawn?.(child.pid);
		}
		const wireTeeStream = (
			source: NodeJS.ReadableStream | null,
			consoleSink: NodeJS.WriteStream,
			fileSink: WriteStream,
		): void => {
			if (!source || !tee) return;
			source.on("data", (chunk: Buffer) => {
				const consoleReady = consoleSink.write(chunk);
				let fileReady = true;
				if (!tee.hasWriteError() && !fileSink.destroyed && !fileSink.writableEnded) {
					fileReady = fileSink.write(chunk);
				}
				if (!consoleReady || !fileReady) {
					source.pause();
					let pendingDrains = (consoleReady ? 0 : 1) + (fileReady ? 0 : 1);
					const onDrain = () => {
						pendingDrains -= 1;
						if (pendingDrains <= 0) {
							source.resume();
						}
					};
					if (!consoleReady) {
						const onConsoleDone = () => {
							consoleSink.off("drain", onConsoleDone);
							consoleSink.off("error", onConsoleDone);
							consoleSink.off("close", onConsoleDone);
							onDrain();
						};
						consoleSink.once("drain", onConsoleDone);
						consoleSink.once("error", onConsoleDone);
						consoleSink.once("close", onConsoleDone);
					}
					if (!fileReady) {
						const onFileDone = () => {
							fileSink.off("drain", onFileDone);
							fileSink.off("error", onFileDone);
							fileSink.off("close", onFileDone);
							onDrain();
						};
						fileSink.once("drain", onFileDone);
						fileSink.once("error", onFileDone);
						fileSink.once("close", onFileDone);
					}
				}
			});
		};
		if (tee) {
			wireTeeStream(child.stdout, process.stdout, tee.stdoutStream);
			wireTeeStream(child.stderr, process.stderr, tee.stderrStream);
		}
		const signalHandlers = new Map<NodeJS.Signals, () => void>();
		let forwardedSignal: "SIGINT" | "SIGTERM" | undefined;
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			const handler = () => {
				if (child.exitCode === null && child.signalCode === null) {
					if (child.kill(signal)) forwardedSignal = signal;
				}
			};
			signalHandlers.set(signal, handler);
			process.on(signal, handler);
		}
		const cleanupHandlers = () => {
			for (const [signal, handler] of signalHandlers) {
				process.removeListener(signal, handler);
			}
		};
		let settled = false;
		child.once("error", (error) => {
			if (settled) return;
			settled = true;
			cleanupHandlers();
			process.stderr.write(`命令启动失败：${error.message}\n`);
			resolvePromise({
				exitCode: 1,
				signal: null,
				spawnError: true,
				toolUnavailable: !child.pid && unavailableValidationTool(error),
			});
		});
		child.once("close", (exitCode, signal) => {
			if (settled) return;
			settled = true;
			cleanupHandlers();
			resolvePromise({ exitCode, signal, spawnError: false, forwardedSignal });
		});
	});
}

async function runStagedFullRootTests(options: {
	repositoryRootPath: string;
	env: NodeJS.ProcessEnv;
}): Promise<number> {
	const eligibility = evaluateSubstepReceiptEligibility({
		suiteScope: "root-tests",
		repositoryRootPath: options.repositoryRootPath,
		extraArgs: [],
		env: options.env,
	});
	if (
		eligibility.reason === "packaged_dist_present" &&
		hasCleanTreeWorkingDirectoryForReceipts(options.repositoryRootPath, options.env)
	) {
		// 与增量入口共用原树打包态补测、隔离、逐文件实绩和收据校验。普通全量不读写断点，
		// 仍然每个 project 整段执行。独立进程避免给日常 typecheck / 定向检查加载影响分析器。
		return runInheritedValidationCommand({
			command: process.execPath,
			args: [
				"--import",
				"tsx",
				fileURLToPath(new URL("./run-incremental-full-check.ts", import.meta.url)),
				"--direct-root",
			],
			cwd: options.repositoryRootPath,
			env: options.env,
		});
	}
	const baseline = eligibility.eligible
		? captureCleanReceiptBaseline(options.repositoryRootPath, "root-tests", options.env)
		: null;
	if (
		await tryReuseSharedValidationReceiptForSubstep({
			suiteScope: "root-tests",
			repositoryRootPath: options.repositoryRootPath,
			extraArgs: [],
			env: options.env,
			precomputedBaseline: baseline,
		})
	) {
		return 0;
	}

	const teeContext = baseline ? createReceiptTeeLogContext() : null;
	const startedAtIso = new Date().toISOString();
	let snapshotDrifted = false;
	let canaryDrifted = false;
	let allStagesCompleted = false;
	// 默认非确定性失败态：只有完整跑完所有阶段才会置为 passed，防止 try 内同步异常进入 finally 伪签 passed 收据。
	let finalCompletion: { exitCode: number | null; signal: NodeJS.Signals | null; spawnError: boolean } = {
		exitCode: null,
		signal: null,
		spawnError: true,
	};

	try {
		const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
		const childBaseEnv: NodeJS.ProcessEnv = {
			...options.env,
			[SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR]: "off",
		};
		const policyCompletion = await spawnCommandWithOptionalReceiptTee({
			command: npmCommand,
			args: ["run", "test:policy"],
			cwd: options.repositoryRootPath,
			env: childBaseEnv,
			teeContext,
		});
		const policyExitCode = resultCode(policyCompletion, options.env);
		if (policyExitCode !== 0 || policyCompletion.spawnError) {
			finalCompletion = policyCompletion;
			return policyExitCode;
		}

		const canaryScript = join(
			options.repositoryRootPath,
			"test",
			"git-repository-mutation-safety",
			"run-test-projects-with-invoking-repository-mutation-canary.ts",
		);
		const wholeRunRepoBaseline = captureInvokingRepositoryEvidenceSnapshot(options.repositoryRootPath);
		const checkWholeRunRepoUnchanged = (phaseLabel: string): boolean => {
			let currentRepoSnapshot: ReturnType<typeof captureInvokingRepositoryEvidenceSnapshot> | null = null;
			try {
				currentRepoSnapshot = captureInvokingRepositoryEvidenceSnapshot(wholeRunRepoBaseline.invokingWorktreePath);
			} catch {
				currentRepoSnapshot = null;
			}
			const categories = currentRepoSnapshot
				? compareInvokingRepositoryEvidenceSnapshots(wholeRunRepoBaseline, currentRepoSnapshot)
				: ["working-tree-status"];
			if (categories.length > 0) {
				canaryDrifted = true;
				snapshotDrifted = true;
				process.stderr.write(
					`检测到分阶段根全量测试期间 invoking repository 跨段漂移（${phaseLabel}）：${categories.join(", ")}。中止后续阶段，拒绝混合不同版本测试结果。\n`,
				);
				return false;
			}
			return true;
		};

		// 按三个根 project 分阶段执行并在段间释放 heavy-test 槽位：
		// 1) 每段保留 heavy-test 独占（precommit-safe 4 worker / integration-parallel 3 worker），不干扰 medium-test；
		// 2) 段间释放槽位让等待中的 high 优先级短串行/local-deploy 协议冒烟立即插入，消除 30–52 分钟不可打断垄断；
		// 3) 整轮保留与单次 canary 等价的跨段工作树不变性检查（即便收据关闭或脏工作树也拦截跨段切分支/改树）；
		// 4) 若启用共享收据，由 canary 在取得 heavy-test 槽位后（执行前）与执行结束后同时校验干净树指纹、依赖环境指纹与无 dist/cli.js
		//    （闭环防排队期 A→B→A 树/环境漂移），并通过结构化 outcome 文件精确上报 canaryDrifted / spawnError / originalChildSignal。
		const testRunId = randomBytes(16).toString("hex");
		const started = String(Date.now());
		for (const projectName of STAGED_FULL_ROOT_TEST_PROJECTS) {
			if (!checkWholeRunRepoUnchanged(`${projectName}:before`)) {
				finalCompletion = { exitCode: 1, signal: null, spawnError: false };
				return 1;
			}
			const stageEnv: NodeJS.ProcessEnv = {
				...childBaseEnv,
				KANBAN_FULL_TEST_RUN_ID: testRunId,
				KANBAN_FULL_TEST_STARTED_AT: started,
				KANBAN_TEST_STAGE: projectName,
			};
			stageEnv[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR] = "heavy-test";
			delete stageEnv[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR];
			const outcomeFilePath = teeContext
				? join(teeContext.tempDir, `canary-outcome-${projectName}-${randomBytes(4).toString("hex")}.json`)
				: null;
			if (baseline && outcomeFilePath) {
				stageEnv[CANARY_OUTCOME_FILE_ENV_VAR] = outcomeFilePath;
				stageEnv[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR] = formatCleanTreeBaselineFingerprint(
					baseline.snapshot,
				);
				stageEnv[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR] = baseline.environment.environmentKeySha256;
			}
			const completion = await spawnCommandWithOptionalReceiptTee({
				command: process.execPath,
				args: ["--import", "tsx", canaryScript, "--", "vitest", "run", "--project", projectName],
				cwd: options.repositoryRootPath,
				env: stageEnv,
				teeContext,
			});
			let effectiveCompletion = completion;
			if (baseline && outcomeFilePath) {
				const structuredOutcome = readCanaryStructuredOutcome(outcomeFilePath);
				try {
					rmSync(outcomeFilePath, { force: true });
				} catch {
					// 忽略临时 outcome 文件清理失败。
				}
				if (!structuredOutcome) {
					snapshotDrifted = true;
				} else {
					if (structuredOutcome.canaryDrifted) {
						canaryDrifted = true;
					}
					if (
						structuredOutcome.postSlotBaselineMatched !== true ||
						structuredOutcome.postExecBaselineMatched !== true
					) {
						snapshotDrifted = true;
					}
					if (structuredOutcome.spawnError || structuredOutcome.originalChildSignal !== null) {
						effectiveCompletion = {
							exitCode: structuredOutcome.originalChildExitCode,
							signal: structuredOutcome.originalChildSignal,
							spawnError: structuredOutcome.spawnError,
						};
					}
				}
			}
			if (!checkWholeRunRepoUnchanged(`${projectName}:after`)) {
				finalCompletion = { exitCode: 1, signal: null, spawnError: false };
				return 1;
			}
			const exitCode = resultCode(completion, options.env);
			if (exitCode !== 0 || effectiveCompletion.spawnError || effectiveCompletion.signal !== null) {
				finalCompletion = effectiveCompletion;
				return exitCode;
			}
		}
		allStagesCompleted = true;
		finalCompletion = { exitCode: 0, signal: null, spawnError: false };
		return 0;
	} finally {
		if (teeContext) {
			await teeContext.closeAndFlush();
		}
		if (baseline && teeContext) {
			const environmentUnchanged = (() => {
				if (hasPackagedDistributionArtifact(options.repositoryRootPath)) return false;
				try {
					const currentEnv = computeValidationRuntimeEnvironment(options.repositoryRootPath, {
						dependencyScope: resolveDependencyScopeForSuite("root-tests"),
					});
					return currentEnv.environmentKeySha256 === baseline.environment.environmentKeySha256;
				} catch {
					return false;
				}
			})();
			const receiptStatus = shouldRecordConclusiveReceiptOutcome({
				exitCode: allStagesCompleted || finalCompletion.exitCode !== 0 ? finalCompletion.exitCode : null,
				signal: finalCompletion.signal,
				suiteScope: "root-tests",
				spawnError: finalCompletion.spawnError,
				snapshotDrifted: snapshotDrifted || !environmentUnchanged,
				canaryDrifted,
				teeWriteFailed: teeContext.hasWriteError(),
			});
			if (receiptStatus !== null) {
				await recordSubstepSharedValidationReceiptSafely({
					repositoryRootPath: options.repositoryRootPath,
					suiteScope: "root-tests",
					preferredSubtreeScope: "full-tree",
					argv: ["npm", "run", "test"],
					status: receiptStatus,
					exitCode: finalCompletion.exitCode ?? 0,
					teeContext,
					baseline,
					startedAtIso,
					concludedAtIso: new Date().toISOString(),
					env: options.env,
				});
			}
			teeContext.cleanup();
		}
	}
}

async function runRootTestsSubstep(options: {
	repositoryRootPath: string;
	extraArgs: readonly string[];
	env: NodeJS.ProcessEnv;
}): Promise<number> {
	if (shouldUseStagedFullRootTests(options.extraArgs)) {
		return await runStagedFullRootTests({
			repositoryRootPath: options.repositoryRootPath,
			env: rootTestExecutionEnvironment(options.env),
		});
	}
	// 带 --outputFile / --shard / --project / 文件过滤等参数时保持单次调用，防止覆盖 --outputFile（如 train:run）。
	const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
	const guardedArgs = hasExplicitProjectFlag(options.extraArgs)
		? ["run", "test:guarded", "--", ...options.extraArgs]
		: [
				"run",
				"test:guarded",
				"--",
				"--project",
				"precommit-safe",
				"--project",
				"runtime-integration",
				...options.extraArgs,
			];
	return runInheritedValidationCommand({
		command: npmCommand,
		args: guardedArgs,
		cwd: options.repositoryRootPath,
		env: options.env,
	});
}

async function runOrchestratedFullSuiteMode(
	mode: "test" | "check" | "check:full" | "test:full",
	repositoryRootPath: string,
	extraArgs: readonly string[],
): Promise<number> {
	const allowFullSuite = mode === "check:full" || mode === "test:full";
	const effectiveEnv: NodeJS.ProcessEnv = allowFullSuite
		? { ...process.env, [HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1" }
		: process.env;
	const checkHasExtraArgs = (mode === "check" || mode === "check:full") && extraArgs.length > 0;
	const isTestMode = mode === "test" || mode === "test:full";
	const guard = evaluateFullTestSuiteExecutionGuard({
		target: isTestMode || checkHasExtraArgs ? "root-vitest" : "check-command",
		args: isTestMode
			? hasExplicitProjectFlag(extraArgs)
				? ["run", ...extraArgs]
				: [
						"run",
						"--project",
						"precommit-safe",
						"--project",
						"runtime-integration-parallel",
						"--project",
						"runtime-integration-serial",
						...extraArgs,
					]
			: checkHasExtraArgs
				? [
						"run",
						"--project",
						"precommit-safe",
						"--project",
						"runtime-integration-parallel",
						"--project",
						"runtime-integration-serial",
						...extraArgs,
					]
				: [],
		env: effectiveEnv,
	});
	if (!guard.allowed) {
		if (guard.message) {
			process.stderr.write(`${guard.message}\n`);
		}
		return 2;
	}

	if (isTestMode) {
		return await runRootTestsSubstep({ repositoryRootPath, extraArgs, env: effectiveEnv });
	}

	const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
	const staticSteps: Array<{ command: string; args: readonly string[] }> = [
		{ command: process.execPath, args: ["--import", "tsx", "test/output-mode/run-check-biome.ts"] },
		{ command: npmCommand, args: ["run", "typecheck"] },
	];
	for (const step of staticSteps) {
		const exitCode = await runInheritedValidationCommand({
			command: step.command,
			args: step.args,
			cwd: repositoryRootPath,
			env: effectiveEnv,
		});
		if (exitCode !== 0) {
			return exitCode;
		}
	}
	return await runRootTestsSubstep({ repositoryRootPath, extraArgs, env: effectiveEnv });
}

const SUPPORTED_MODES: ReadonlySet<string> = new Set<SupportedGatedCommandMode>([
	"typecheck",
	"web:typecheck",
	"web:test",
	"web:test:full",
	"web:test:watch",
	"test",
	"check",
	"check:full",
	"test:full",
]);

async function main(): Promise<void> {
	const rawMode = process.argv[2];
	if (!rawMode || !SUPPORTED_MODES.has(rawMode)) {
		process.stderr.write(
			"Usage: node --import tsx scripts/run-resource-gated-command.ts <typecheck|web:typecheck|web:test|web:test:full|web:test:watch|test|check|check:full|test:full> [-- args...]\n",
		);
		process.exitCode = 2;
		return;
	}
	const mode = rawMode as SupportedGatedCommandMode;
	const restArgs = process.argv.slice(3);
	const extraArgs = restArgs[0] === "--" ? restArgs.slice(1) : restArgs;
	const repositoryRootPath = resolveRepositoryRootDirectory();

	if (mode === "test" || mode === "check" || mode === "check:full" || mode === "test:full") {
		process.exitCode = await runOrchestratedFullSuiteMode(mode, repositoryRootPath, extraArgs);
		return;
	}

	const plan = resolveCommandPlan(mode, repositoryRootPath, extraArgs);
	if (mode === "web:test" || mode === "web:test:full" || mode === "web:test:watch") {
		const guardEnv: NodeJS.ProcessEnv = plan.allowFullSuite
			? { ...process.env, [HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1" }
			: process.env;
		const guard = evaluateFullTestSuiteExecutionGuard({
			target: "web-vitest",
			args: plan.args,
			env: guardEnv,
		});
		if (!guard.allowed) {
			if (guard.message) {
				process.stderr.write(`${guard.message}\n`);
			}
			plan.releaseExtraResources();
			process.exitCode = 2;
			return;
		}
	}

	// 全量护栏永远先于共享收据查表执行；仅无参批处理子步骤（非 watch）尝试 0s 复用与签发共享收据。
	const receiptSuiteScope: ValidationSuiteScope | null = plan.interactiveWatchMode
		? null
		: mode === "typecheck"
			? "typecheck"
			: mode === "web:typecheck"
				? "web:typecheck"
				: mode === "web:test" || mode === "web:test:full"
					? "web:test"
					: null;
	const receiptPreferredSubtreeScope: ValidationSubtreeScope =
		receiptSuiteScope === "web:test" ? "web-ui-subtree" : "full-tree";
	const receiptCanonicalArgv: readonly string[] | null =
		receiptSuiteScope === "typecheck"
			? ["npm", "run", "typecheck"]
			: receiptSuiteScope === "web:typecheck"
				? ["npm", "run", "web:typecheck"]
				: receiptSuiteScope === "web:test"
					? ["npm", "run", "web:test"]
					: null;

	if (
		receiptSuiteScope &&
		(await tryReuseSharedValidationReceiptForSubstep({
			suiteScope: receiptSuiteScope,
			repositoryRootPath,
			extraArgs,
			env: process.env,
		}))
	) {
		plan.releaseExtraResources();
		process.exitCode = 0;
		return;
	}

	const waitAbortController = new AbortController();
	const observation = process.env[DEVELOPMENT_REPORT_ENV] ?? process.env.CLINE_HANDBACK_OBSERVATION;
	let abortedSignal: NodeJS.Signals | null = null;
	const waitSignalHandlers = new Map<NodeJS.Signals, () => void>();
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		const handler = () => {
			abortedSignal = signal;
			waitAbortController.abort();
		};
		waitSignalHandlers.set(signal, handler);
		process.on(signal, handler);
	}
	const removeWaitSignalHandlers = () => {
		for (const [signal, handler] of waitSignalHandlers) {
			process.removeListener(signal, handler);
		}
	};

	let slot: Awaited<ReturnType<typeof acquireHostTestResourceSlot>>;
	if (plan.interactiveWatchMode) {
		// 交互式 watch 仅在已通过全量护栏后（如普通人工终端或定向单文件）跳过批处理槽位，避免常驻饿死其他 worktree。
		removeWaitSignalHandlers();
		slot = {
			pool: plan.pool,
			bypassed: true,
			slotIndex: null,
			waitedMs: 0,
			updateChildProcess: () => {},
			release: () => {},
		};
	} else {
		try {
			slot = await acquireHostTestResourceSlot({
				testRun:
					receiptSuiteScope === "web:test" || process.env.KANBAN_OBSERVED_TRAIN_ID
						? identifyTestRun("web", plan.args)
						: undefined,
				pool: plan.pool,
				commandLabel: plan.commandLabel,
				worktreePath: repositoryRootPath,
				signal: waitAbortController.signal,
			});
		} catch (error) {
			removeWaitSignalHandlers();
			plan.releaseExtraResources();
			if (abortedSignal) {
				process.exitCode = SIGNAL_EXIT_CODES[abortedSignal] ?? 1;
				recordValidationInterruption(observation, {
					signal: abortedSignal,
					exitCode: process.exitCode,
				});
				return;
			}
			throw error;
		}
		removeWaitSignalHandlers();
	}

	const receiptEligibility = receiptSuiteScope
		? evaluateSubstepReceiptEligibility({
				suiteScope: receiptSuiteScope,
				repositoryRootPath,
				extraArgs,
				env: process.env,
			})
		: { eligible: false, reason: null };
	const receiptBaseline =
		receiptSuiteScope && receiptEligibility.eligible
			? captureCleanReceiptBaseline(repositoryRootPath, receiptSuiteScope, process.env)
			: null;
	const teeContext = receiptBaseline ? createReceiptTeeLogContext() : null;
	const startedAtIso = new Date().toISOString();

	try {
		const childEnv = buildChildEnvironment({
			heavySlotExclusive: slot.pool === "heavy-test" && !slot.bypassed,
			allowFullSuite: plan.allowFullSuite,
		});
		if (mode.startsWith("web:test")) {
			normalizeTestColorEnvironment(childEnv);
			if (observation) childEnv[FAILURE_OBSERVATION_ENV] = observation;
		}
		clearTestRunIdentity(childEnv);
		delete childEnv.CLINE_HANDBACK_OBSERVATION;
		const completion = await spawnCommandWithOptionalReceiptTee({
			command: plan.command,
			args: plan.args,
			cwd: plan.cwd,
			env: childEnv,
			onSpawn: (childPid) => {
				slot.updateChildProcess(childPid);
				plan.onChildSpawn(childPid);
			},
			teeContext,
		});
		if (teeContext) {
			await teeContext.closeAndFlush();
		}
		if (receiptSuiteScope && receiptCanonicalArgv && receiptBaseline && teeContext) {
			const unchanged = verifyCleanReceiptBaselineUnchanged(
				repositoryRootPath,
				receiptSuiteScope,
				receiptBaseline,
				process.env,
			);
			const receiptStatus = shouldRecordConclusiveReceiptOutcome({
				exitCode: completion.exitCode,
				signal: completion.signal,
				suiteScope: receiptSuiteScope,
				spawnError: completion.spawnError,
				snapshotDrifted: !unchanged,
				teeWriteFailed: teeContext.hasWriteError(),
			});
			if (receiptStatus !== null) {
				await recordSubstepSharedValidationReceiptSafely({
					repositoryRootPath,
					suiteScope: receiptSuiteScope,
					preferredSubtreeScope: receiptPreferredSubtreeScope,
					argv: receiptCanonicalArgv,
					status: receiptStatus,
					exitCode: completion.exitCode ?? 0,
					teeContext,
					baseline: receiptBaseline,
					startedAtIso,
					concludedAtIso: new Date().toISOString(),
					env: process.env,
				});
			}
		}
		process.exitCode = resultCode(completion, process.env);
	} finally {
		teeContext?.cleanup();
		plan.releaseExtraResources();
		slot.release();
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	void main().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
		process.exitCode = 1;
	});
}
