import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME } from "../../src/core/quota-blind-environment-scrubbing";
import {
	type CleanCandidateTreeSnapshot,
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
	hasPackagedDistributionArtifact,
	resolveDependencyScopeForSuite,
} from "../../src/validation-cache/shared-validation-receipt-store";
import {
	acquireHostTestResourceSlot,
	classifyVitestResourcePool,
	evaluateFullTestSuiteExecutionGuard,
	HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR,
	HOST_TEST_RESOURCE_GATE_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	isVitestWatchMode,
	normalizeTestColorEnvironment,
	resolveExplicitHostTestResourcePoolOverride,
	resolveExplicitHostTestResourcePriority,
	resolveVitestResourcePriority,
} from "../utilities/host-test-resource-concurrency-gate";
import {
	recoverAbandonedTestPtyHostLifetimes,
	resolveTestPtyLifetimeRecordsDirectory,
	TEST_PTY_LIFETIME_RECORDS_DIRECTORY_ENVIRONMENT_VARIABLE,
} from "../utilities/isolated-test-owned-pty-host-lifetime";

export type InvokingRepositoryMutationCategory =
	| "worktree-identity"
	| "git-directory-identity"
	| "common-git-directory-identity"
	| "symbolic-head"
	| "head-oid"
	| "local-config"
	| "index"
	| "working-tree-status";

export interface InvokingRepositoryEvidenceSnapshot {
	invokingWorktreePath: string;
	absoluteGitDirectoryPath: string;
	absoluteCommonGitDirectoryPath: string;
	symbolicHead: string | null;
	headObjectId: string | null;
	localConfigFilePath: string;
	localConfigSha256: string | null;
	indexFilePath: string;
	indexSha256: string | null;
	porcelainVersionTwoStatus: string;
	workingTreeContentEvidenceSha256: string;
}

export const CANARY_OUTCOME_FILE_ENV_VAR = "KANBAN_TEST_CANARY_OUTCOME_FILE";
export const CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR = "KANBAN_TEST_CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT";
export const CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR = "KANBAN_TEST_CANARY_EXPECTED_ENVIRONMENT_KEY";

export function formatCleanTreeBaselineFingerprint(snapshot: CleanCandidateTreeSnapshot): string {
	return `${snapshot.commitSha}:${snapshot.treeOid}:${snapshot.contentManifestSha256}`;
}

export interface CanaryStructuredOutcome {
	exitCode: number;
	originalChildExitCode: number | null;
	originalChildSignal: NodeJS.Signals | null;
	spawnError: boolean;
	canaryDrifted: boolean;
	postSlotBaselineMatched: boolean | null;
	postExecBaselineMatched: boolean | null;
}

export interface InvokingRepositoryMutationCanaryRunResult {
	exitCode: number;
	originalChildExitCode: number | null;
	originalChildSignal: NodeJS.Signals | null;
	spawnError: boolean;
	mutationCategories: InvokingRepositoryMutationCategory[];
	diagnosticReportPath: string | null;
	postSlotBaselineMatched: boolean | null;
	postExecBaselineMatched: boolean | null;
}

interface SpawnedCommandCompletion {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
}

const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
	SIGINT: 130,
	SIGTERM: 143,
};
const ALL_INVOKING_REPOSITORY_MUTATION_CATEGORIES: readonly InvokingRepositoryMutationCategory[] = [
	"worktree-identity",
	"git-directory-identity",
	"common-git-directory-identity",
	"symbolic-head",
	"head-oid",
	"local-config",
	"index",
	"working-tree-status",
];

function createGitEnvironmentWithoutInheritedRepositoryLocationVariables(): NodeJS.ProcessEnv {
	const environmentVariables: NodeJS.ProcessEnv = {};
	for (const [environmentVariableName, environmentVariableValue] of Object.entries(process.env)) {
		if (!environmentVariableName.toUpperCase().startsWith("GIT_")) {
			environmentVariables[environmentVariableName] = environmentVariableValue;
		}
	}
	environmentVariables.GIT_CONFIG_NOSYSTEM = "1";
	environmentVariables.GIT_TERMINAL_PROMPT = "0";
	return environmentVariables;
}

function runGitEvidenceCommand(options: {
	workingDirectoryPath: string;
	arguments: readonly string[];
	expectedExitCodes?: readonly number[];
}): Buffer {
	const expectedExitCodes = options.expectedExitCodes ?? [0];
	const result = spawnSync("git", [...options.arguments], {
		cwd: options.workingDirectoryPath,
		env: createGitEnvironmentWithoutInheritedRepositoryLocationVariables(),
		encoding: null,
		maxBuffer: 16 * 1024 * 1024,
	});
	const exitCode = result.status ?? 1;
	if (!expectedExitCodes.includes(exitCode)) {
		throw new Error(
			`Invoking repository evidence command failed: git ${options.arguments.join(" ")} (exit ${exitCode})\n${String(result.stderr)}`,
		);
	}
	return result.stdout;
}

function resolveGitReportedPath(invokingWorktreePath: string, reportedPath: string): string {
	return realpathSync(isAbsolute(reportedPath) ? reportedPath : resolve(invokingWorktreePath, reportedPath));
}

function readOptionalFileSha256(filePath: string): string | null {
	if (!existsSync(filePath)) {
		return null;
	}
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function buildWorkingTreeContentEvidenceSha256(invokingWorktreePath: string): string {
	const evidenceHash = createHash("sha256");
	evidenceHash.update(
		runGitEvidenceCommand({
			workingDirectoryPath: invokingWorktreePath,
			// 对象库增长会改变 Git 的自动缩写长度；完整 OID 让相同内容始终产生相同证据。
			arguments: ["diff", "--binary", "--full-index", "HEAD", "--"],
			expectedExitCodes: [0, 128],
		}),
	);
	const untrackedPaths = runGitEvidenceCommand({
		workingDirectoryPath: invokingWorktreePath,
		arguments: ["ls-files", "--others", "--exclude-standard", "-z"],
	})
		.toString("utf8")
		.split("\0")
		.filter(Boolean)
		.sort();
	for (const repositoryRelativePath of untrackedPaths) {
		const absolutePath = resolve(invokingWorktreePath, repositoryRelativePath);
		evidenceHash.update(`${repositoryRelativePath}\0`);
		const filesystemEntry = lstatSync(absolutePath);
		if (filesystemEntry.isSymbolicLink()) {
			evidenceHash.update(`symlink\0${readlinkSync(absolutePath)}\0`);
		} else if (filesystemEntry.isFile()) {
			evidenceHash.update(`file\0${filesystemEntry.mode}\0`).update(readFileSync(absolutePath));
		} else {
			evidenceHash.update(`other\0${filesystemEntry.mode}\0`);
		}
	}
	return evidenceHash.digest("hex");
}

function readTrimmedGitEvidenceText(options: {
	workingDirectoryPath: string;
	arguments: readonly string[];
	expectedExitCodes?: readonly number[];
}): string {
	return runGitEvidenceCommand(options).toString("utf8").trim();
}

export function captureInvokingRepositoryEvidenceSnapshot(
	invokingDirectoryPath: string,
): InvokingRepositoryEvidenceSnapshot {
	const invokingWorktreePath = realpathSync(
		readTrimmedGitEvidenceText({
			workingDirectoryPath: invokingDirectoryPath,
			arguments: ["rev-parse", "--show-toplevel"],
		}),
	);
	const absoluteGitDirectoryPath = resolveGitReportedPath(
		invokingWorktreePath,
		readTrimmedGitEvidenceText({
			workingDirectoryPath: invokingWorktreePath,
			arguments: ["rev-parse", "--path-format=absolute", "--absolute-git-dir"],
		}),
	);
	const absoluteCommonGitDirectoryPath = resolveGitReportedPath(
		invokingWorktreePath,
		readTrimmedGitEvidenceText({
			workingDirectoryPath: invokingWorktreePath,
			arguments: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
		}),
	);
	const symbolicHeadOutput = readTrimmedGitEvidenceText({
		workingDirectoryPath: invokingWorktreePath,
		arguments: ["symbolic-ref", "--quiet", "HEAD"],
		expectedExitCodes: [0, 1],
	});
	const headObjectIdOutput = readTrimmedGitEvidenceText({
		workingDirectoryPath: invokingWorktreePath,
		arguments: ["rev-parse", "--verify", "HEAD"],
		expectedExitCodes: [0, 128],
	});
	const localConfigFilePath = resolveGitReportedPath(
		invokingWorktreePath,
		readTrimmedGitEvidenceText({
			workingDirectoryPath: invokingWorktreePath,
			arguments: ["rev-parse", "--path-format=absolute", "--git-path", "config"],
		}),
	);
	const indexFilePathOutput = readTrimmedGitEvidenceText({
		workingDirectoryPath: invokingWorktreePath,
		arguments: ["rev-parse", "--path-format=absolute", "--git-path", "index"],
	});
	const indexFilePath = isAbsolute(indexFilePathOutput)
		? indexFilePathOutput
		: resolve(invokingWorktreePath, indexFilePathOutput);

	const porcelainVersionTwoStatus = runGitEvidenceCommand({
		workingDirectoryPath: invokingWorktreePath,
		arguments: ["status", "--porcelain=v2", "-z", "--untracked-files=all"],
	}).toString("utf8");

	return {
		invokingWorktreePath,
		absoluteGitDirectoryPath,
		absoluteCommonGitDirectoryPath,
		symbolicHead: symbolicHeadOutput || null,
		headObjectId: headObjectIdOutput || null,
		localConfigFilePath,
		localConfigSha256: readOptionalFileSha256(localConfigFilePath),
		indexFilePath,
		indexSha256: readOptionalFileSha256(indexFilePath),
		porcelainVersionTwoStatus,
		workingTreeContentEvidenceSha256: buildWorkingTreeContentEvidenceSha256(invokingWorktreePath),
	};
}

export function compareInvokingRepositoryEvidenceSnapshots(
	before: InvokingRepositoryEvidenceSnapshot,
	after: InvokingRepositoryEvidenceSnapshot,
): InvokingRepositoryMutationCategory[] {
	const changedCategories: InvokingRepositoryMutationCategory[] = [];
	if (before.invokingWorktreePath !== after.invokingWorktreePath) changedCategories.push("worktree-identity");
	if (before.absoluteGitDirectoryPath !== after.absoluteGitDirectoryPath) {
		changedCategories.push("git-directory-identity");
	}
	if (before.absoluteCommonGitDirectoryPath !== after.absoluteCommonGitDirectoryPath) {
		changedCategories.push("common-git-directory-identity");
	}
	if (before.symbolicHead !== after.symbolicHead) changedCategories.push("symbolic-head");
	if (before.headObjectId !== after.headObjectId) changedCategories.push("head-oid");
	if (before.localConfigSha256 !== after.localConfigSha256) changedCategories.push("local-config");
	if (before.indexSha256 !== after.indexSha256) changedCategories.push("index");
	if (
		before.porcelainVersionTwoStatus !== after.porcelainVersionTwoStatus ||
		before.workingTreeContentEvidenceSha256 !== after.workingTreeContentEvidenceSha256
	) {
		changedCategories.push("working-tree-status");
	}
	return changedCategories;
}

export const LEGACY_RUNTIME_INTEGRATION_PROJECT_NAME = "runtime-integration";
export const RUNTIME_INTEGRATION_SPLIT_PROJECT_NAMES = [
	"runtime-integration-parallel",
	"runtime-integration-serial",
] as const;

export function expandLegacyRuntimeIntegrationProjectArguments(args: readonly string[]): string[] {
	const expanded: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const token = args[index] ?? "";
		if ((token === "--project" || token === "-p") && args[index + 1] === LEGACY_RUNTIME_INTEGRATION_PROJECT_NAME) {
			// Vitest 4 CLI 只接受 `--project`（不接受 `-p`），统一规范化为 `--project`。
			for (const splitName of RUNTIME_INTEGRATION_SPLIT_PROJECT_NAMES) {
				expanded.push("--project", splitName);
			}
			index += 1;
			continue;
		}
		if (
			token === `--project=${LEGACY_RUNTIME_INTEGRATION_PROJECT_NAME}` ||
			token === `-p=${LEGACY_RUNTIME_INTEGRATION_PROJECT_NAME}`
		) {
			for (const splitName of RUNTIME_INTEGRATION_SPLIT_PROJECT_NAMES) {
				expanded.push(`--project=${splitName}`);
			}
			continue;
		}
		expanded.push(token);
	}
	return expanded;
}

function isVitestExecutable(command: string): boolean {
	const executableName = basename(command).toLowerCase();
	return executableName === "vitest" || executableName === "vitest.cmd" || executableName === "vitest.exe";
}

function createIsolatedChildTestEnvironment(
	diagnosticDirectoryPath: string,
	options: { heavySlotExclusive: boolean },
): NodeJS.ProcessEnv {
	const isolatedHomeDirectoryPath = join(diagnosticDirectoryPath, "isolated-child-home");
	const isolatedXdgConfigDirectoryPath = join(diagnosticDirectoryPath, "isolated-child-xdg-config");
	const isolatedTemporaryDirectoryPath = join(diagnosticDirectoryPath, "isolated-child-temporary-files");
	for (const directoryPath of [
		isolatedHomeDirectoryPath,
		isolatedXdgConfigDirectoryPath,
		isolatedTemporaryDirectoryPath,
	]) {
		mkdirSync(directoryPath, { recursive: true });
	}
	const environmentVariables = createGitEnvironmentWithoutInheritedRepositoryLocationVariables();
	normalizeTestColorEnvironment(environmentVariables);
	delete environmentVariables.TMUX;
	delete environmentVariables.TMUX_PANE;
	delete environmentVariables[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR];
	delete environmentVariables[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR];
	delete environmentVariables[CANARY_OUTCOME_FILE_ENV_VAR];
	delete environmentVariables[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR];
	delete environmentVariables[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR];
	delete environmentVariables[HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR];
	return {
		...environmentVariables,
		[TEST_PTY_LIFETIME_RECORDS_DIRECTORY_ENVIRONMENT_VARIABLE]: resolveTestPtyLifetimeRecordsDirectory(),
		// 外层 canary 已持有宿主测试资源槽位，子测试内部再派生隔离 Vitest / canary 时跳过闸门以防自锁。
		[HOST_TEST_RESOURCE_GATE_ENV_VAR]: "off",
		...(options.heavySlotExclusive ? { [HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR]: "1" } : {}),
		HOME: isolatedHomeDirectoryPath,
		USERPROFILE: isolatedHomeDirectoryPath,
		XDG_CONFIG_HOME: isolatedXdgConfigDirectoryPath,
		TMPDIR: isolatedTemporaryDirectoryPath,
		TEMP: isolatedTemporaryDirectoryPath,
		TMP: isolatedTemporaryDirectoryPath,
		TMUX_TMPDIR: isolatedTemporaryDirectoryPath,
		GIT_CONFIG_GLOBAL: join(isolatedHomeDirectoryPath, ".gitconfig"),
		// 工作单元间关系账本只追加、写进真实账本后不可逆（dd2db §R3 Y-EVENT-3）。HOME 隔离已经覆盖默认路径；
		// 这里再显式钉住存储根，防止某条代码路径绕过 HOME 解析。不做「真实账本 mtime 前后不变」的比对：
		// 部署后的常驻 runtime 会在测试期间持续写真实账本，那条比对必然误报。
		KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(
			isolatedHomeDirectoryPath,
			"isolated-inter-work-unit-relation-ledger",
		),
		[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME]: "1",
	};
}

// npm script 会把 node_modules/.bin 注入 PATH；直接用 node 启动 canary 时没有这一步。
// 仍解析调用仓库里的本地可执行文件，避免 vitest 这类命令变成无输出的 ENOENT。
function prependInvokingWorktreeNodeModuleBinaries(
	environmentVariables: NodeJS.ProcessEnv,
	invokingWorktreePath: string,
): NodeJS.ProcessEnv {
	const localBinaryDirectoryPath = join(invokingWorktreePath, "node_modules", ".bin");
	if (!existsSync(localBinaryDirectoryPath)) return environmentVariables;
	const currentPath = environmentVariables.PATH ?? "";
	if (currentPath.split(delimiter).includes(localBinaryDirectoryPath)) return environmentVariables;
	return {
		...environmentVariables,
		PATH: currentPath.length > 0 ? `${localBinaryDirectoryPath}${delimiter}${currentPath}` : localBinaryDirectoryPath,
	};
}

function spawnCommandAndForwardTerminationSignals(options: {
	command: string;
	arguments: readonly string[];
	workingDirectoryPath: string;
	environmentVariables: NodeJS.ProcessEnv;
	onSpawn?: (pid: number) => void;
}): Promise<SpawnedCommandCompletion> {
	return new Promise((resolveCompletion, rejectCompletion) => {
		const childProcess = spawn(options.command, [...options.arguments], {
			cwd: options.workingDirectoryPath,
			env: options.environmentVariables,
			stdio: "inherit",
			shell: process.platform === "win32" && options.command.toLowerCase().endsWith(".cmd"),
		});
		if (childProcess.pid) {
			options.onSpawn?.(childProcess.pid);
		}
		const forwardedSignalHandlers = new Map<NodeJS.Signals, () => void>();
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			const handler = () => {
				if (childProcess.exitCode === null && childProcess.signalCode === null) {
					childProcess.kill(signal);
				}
			};
			forwardedSignalHandlers.set(signal, handler);
			process.on(signal, handler);
		}
		const removeSignalHandlers = () => {
			for (const [signal, handler] of forwardedSignalHandlers) {
				process.removeListener(signal, handler);
			}
		};
		childProcess.once("error", (error) => {
			removeSignalHandlers();
			rejectCompletion(error);
		});
		childProcess.once("close", (exitCode, signal) => {
			removeSignalHandlers();
			resolveCompletion({ exitCode, signal });
		});
	});
}

function writeMutationDiagnosticReport(options: {
	diagnosticDirectoryPath: string;
	before: InvokingRepositoryEvidenceSnapshot;
	after: InvokingRepositoryEvidenceSnapshot | null;
	mutationCategories: readonly InvokingRepositoryMutationCategory[];
	childCompletion: SpawnedCommandCompletion;
}): string {
	const diagnosticReportPath = join(options.diagnosticDirectoryPath, "invoking-repository-mutation-report.json");
	writeFileSync(
		diagnosticReportPath,
		`${JSON.stringify(
			{
				mutationCategories: options.mutationCategories,
				originalChildExitCode: options.childCompletion.exitCode,
				originalChildSignal: options.childCompletion.signal,
				before: options.before,
				after: options.after,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	return diagnosticReportPath;
}

export async function runCommandWithInvokingRepositoryMutationCanary(options: {
	invokingDirectoryPath: string;
	command: string;
	arguments?: readonly string[];
}): Promise<InvokingRepositoryMutationCanaryRunResult> {
	const rawArguments = options.arguments ?? [];
	const vitestCommand = isVitestExecutable(options.command);
	const effectiveArguments = vitestCommand
		? expandLegacyRuntimeIntegrationProjectArguments(rawArguments)
		: rawArguments;
	const interactiveWatchMode = vitestCommand && isVitestWatchMode(effectiveArguments);
	// 无论是否 watch 模式均先执行全量护栏：普通人工终端在护栏内部本就放行，防止任务 Agent / 审核席通过 --watch 绕过护栏与并发闸门。
	if (vitestCommand) {
		const fullSuiteGuard = evaluateFullTestSuiteExecutionGuard({
			target: "root-vitest",
			args: effectiveArguments,
			env: process.env,
		});
		if (!fullSuiteGuard.allowed) {
			if (fullSuiteGuard.message) {
				process.stderr.write(`${fullSuiteGuard.message}\n`);
			}
			return {
				exitCode: 2,
				originalChildExitCode: null,
				originalChildSignal: null,
				spawnError: false,
				mutationCategories: [],
				diagnosticReportPath: null,
				postSlotBaselineMatched: null,
				postExecBaselineMatched: null,
			};
		}
	}
	const resourcePool =
		resolveExplicitHostTestResourcePoolOverride(process.env) ??
		(vitestCommand ? classifyVitestResourcePool(effectiveArguments, { target: "root-vitest" }) : "light-test");
	const resourcePriority = vitestCommand
		? resolveVitestResourcePriority(effectiveArguments, { pool: resourcePool, env: process.env })
		: (resolveExplicitHostTestResourcePriority(process.env) ?? "normal");

	const waitAbortController = new AbortController();
	let abortedBySignal: NodeJS.Signals | null = null;
	const waitSignalHandlers = new Map<NodeJS.Signals, () => void>();
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		const handler = () => {
			abortedBySignal = signal;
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

	let resourceSlot: Awaited<ReturnType<typeof acquireHostTestResourceSlot>>;
	if (interactiveWatchMode) {
		// 交互式 test:watch 常驻运行，不占批处理 heavy-test 槽位（也不放大 worker），避免饿死其他 worktree。
		removeWaitSignalHandlers();
		resourceSlot = {
			pool: resourcePool,
			bypassed: true,
			slotIndex: null,
			waitedMs: 0,
			updateChildProcess: () => {},
			release: () => {},
		};
	} else {
		try {
			resourceSlot = await acquireHostTestResourceSlot({
				pool: resourcePool,
				priority: resourcePriority,
				commandLabel: `${basename(options.command)} ${effectiveArguments.slice(0, 4).join(" ")}`.trim(),
				worktreePath: options.invokingDirectoryPath,
				signal: waitAbortController.signal,
			});
		} catch (error) {
			removeWaitSignalHandlers();
			if (abortedBySignal) {
				return {
					exitCode: SIGNAL_EXIT_CODES[abortedBySignal] ?? 1,
					originalChildExitCode: null,
					originalChildSignal: abortedBySignal,
					spawnError: false,
					mutationCategories: [],
					diagnosticReportPath: null,
					postSlotBaselineMatched: null,
					postExecBaselineMatched: null,
				};
			}
			throw error;
		}
		removeWaitSignalHandlers();
	}

	const expectedCleanTreeFingerprint = process.env[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR]?.trim() || null;
	const expectedEnvironmentKey = process.env[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR]?.trim() || null;

	const checkSlotCleanTreeAndEnvironmentBaseline = (worktreePath: string): boolean => {
		if (!expectedCleanTreeFingerprint) return true;
		try {
			if (hasPackagedDistributionArtifact(worktreePath)) {
				return false;
			}
			const snapshot = captureCleanCandidateTreeSnapshot(worktreePath);
			if (formatCleanTreeBaselineFingerprint(snapshot) !== expectedCleanTreeFingerprint) {
				return false;
			}
			if (expectedEnvironmentKey) {
				const currentEnv = computeValidationRuntimeEnvironment(worktreePath, {
					dependencyScope: resolveDependencyScopeForSuite("root-tests"),
				});
				if (currentEnv.environmentKeySha256 !== expectedEnvironmentKey) {
					return false;
				}
			}
			return true;
		} catch {
			return false;
		}
	};

	try {
		await recoverAbandonedTestPtyHostLifetimes(resolveTestPtyLifetimeRecordsDirectory());
		const before = captureInvokingRepositoryEvidenceSnapshot(options.invokingDirectoryPath);
		const postSlotBaselineMatched: boolean | null = expectedCleanTreeFingerprint
			? checkSlotCleanTreeAndEnvironmentBaseline(before.invokingWorktreePath)
			: null;
		const diagnosticDirectoryPath = mkdtempSync(join(tmpdir(), "cline-kanban-invoking-repository-canary-"));
		let childCompletion: SpawnedCommandCompletion;
		let spawnError = false;
		try {
			childCompletion = await spawnCommandAndForwardTerminationSignals({
				command: options.command,
				arguments: effectiveArguments,
				workingDirectoryPath: before.invokingWorktreePath,
				environmentVariables: prependInvokingWorktreeNodeModuleBinaries(
					createIsolatedChildTestEnvironment(diagnosticDirectoryPath, {
						heavySlotExclusive: resourceSlot.pool === "heavy-test" && !resourceSlot.bypassed,
					}),
					before.invokingWorktreePath,
				),
				onSpawn: (childPid) => resourceSlot.updateChildProcess(childPid),
			});
		} catch (error: unknown) {
			process.stderr.write(`子测试命令无法启动：${error instanceof Error ? error.message : String(error)}\n`);
			spawnError = true;
			childCompletion = { exitCode: 1, signal: null };
		}
		await recoverAbandonedTestPtyHostLifetimes(resolveTestPtyLifetimeRecordsDirectory());
		let after: InvokingRepositoryEvidenceSnapshot | null = null;
		try {
			after = captureInvokingRepositoryEvidenceSnapshot(before.invokingWorktreePath);
		} catch {
			after = null;
		}
		const mutationCategories: InvokingRepositoryMutationCategory[] = after
			? compareInvokingRepositoryEvidenceSnapshots(before, after)
			: [...ALL_INVOKING_REPOSITORY_MUTATION_CATEGORIES];
		let postExecBaselineMatched: boolean | null = null;
		if (expectedCleanTreeFingerprint) {
			if (mutationCategories.length > 0 || postSlotBaselineMatched !== true) {
				postExecBaselineMatched = false;
			} else {
				postExecBaselineMatched = checkSlotCleanTreeAndEnvironmentBaseline(before.invokingWorktreePath);
			}
		}
		if (mutationCategories.length > 0) {
			const diagnosticReportPath = writeMutationDiagnosticReport({
				diagnosticDirectoryPath,
				before,
				after,
				mutationCategories,
				childCompletion,
			});
			return {
				exitCode: 1,
				originalChildExitCode: childCompletion.exitCode,
				originalChildSignal: childCompletion.signal,
				spawnError,
				mutationCategories,
				diagnosticReportPath,
				postSlotBaselineMatched,
				postExecBaselineMatched,
			};
		}
		rmSync(diagnosticDirectoryPath, { recursive: true, force: false });
		return {
			exitCode:
				childCompletion.exitCode ?? (childCompletion.signal ? (SIGNAL_EXIT_CODES[childCompletion.signal] ?? 1) : 1),
			originalChildExitCode: childCompletion.exitCode,
			originalChildSignal: childCompletion.signal,
			spawnError,
			mutationCategories,
			diagnosticReportPath: null,
			postSlotBaselineMatched,
			postExecBaselineMatched,
		};
	} finally {
		resourceSlot.release();
	}
}

async function runInvokingRepositoryMutationCanaryCommand(): Promise<void> {
	const argumentSeparatorIndex = process.argv.indexOf("--", 2);
	const commandArguments =
		argumentSeparatorIndex >= 0 ? process.argv.slice(argumentSeparatorIndex + 1) : process.argv.slice(2);
	const command = commandArguments[0];
	if (!command) {
		throw new Error(
			"Usage: tsx test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts -- <command> [args...]",
		);
	}
	const result = await runCommandWithInvokingRepositoryMutationCanary({
		invokingDirectoryPath: process.cwd(),
		command,
		arguments: commandArguments.slice(1),
	});
	const outcomeFilePath = process.env[CANARY_OUTCOME_FILE_ENV_VAR]?.trim();
	if (outcomeFilePath) {
		const outcome: CanaryStructuredOutcome = {
			exitCode: result.exitCode,
			originalChildExitCode: result.originalChildExitCode,
			originalChildSignal: result.originalChildSignal,
			spawnError: result.spawnError,
			canaryDrifted: result.mutationCategories.length > 0,
			postSlotBaselineMatched: result.postSlotBaselineMatched,
			postExecBaselineMatched: result.postExecBaselineMatched,
		};
		try {
			writeFileSync(outcomeFilePath, `${JSON.stringify(outcome)}\n`, { mode: 0o600 });
		} catch {
			// 外层收据路径在缺少 outcome 文件时按 fail-closed 拒签。
		}
	}
	if (result.mutationCategories.length > 0) {
		process.stderr.write(
			`检测到 invoking repository 漂移：${result.mutationCategories.join(", ")}。未执行自动恢复。\n`,
		);
		process.stderr.write(`脱敏诊断报告：${result.diagnosticReportPath ?? "unavailable"}\n`);
		if (result.originalChildExitCode !== null || result.originalChildSignal !== null) {
			process.stderr.write(
				`原测试进程结果：exit=${String(result.originalChildExitCode)} signal=${String(result.originalChildSignal)}\n`,
			);
		}
	}
	process.exitCode = result.exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	void runInvokingRepositoryMutationCanaryCommand().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
		process.exitCode = 1;
	});
}
