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
	captureCleanCandidateTreeSnapshot,
	capturePackagedCliSnapshot,
	computeValidationRuntimeEnvironment,
	hasPackagedDistributionArtifact,
	resolveDependencyScopeForSuite,
} from "../../src/validation-cache/shared-validation-receipt-store";
import {
	FAILURE_OBSERVATION_ENV,
	observationDirectory,
	recordValidationInterruption,
	unavailableValidationTool,
} from "../output-mode/development-validation-reporter";
import { DIST_TRIGGERED_RUNTIME_TEST } from "../runtime-integration-serial-files";
import {
	acquireHostTestResourceSlot,
	CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR,
	CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR,
	CANARY_OUTCOME_FILE_ENV_VAR,
	CANARY_PACKAGED_TEST_ENV_VAR,
	type CanaryStructuredOutcome,
	classifyVitestResourcePool,
	clearTestRunIdentity,
	evaluateFullTestSuiteExecutionGuard,
	formatCleanTreeBaselineFingerprint,
	HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR,
	HOST_TEST_RESOURCE_GATE_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	type InvokingRepositoryMutationCategory,
	identifyTestRun,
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

export type {
	CanaryStructuredOutcome,
	InvokingRepositoryMutationCategory,
} from "../utilities/host-test-resource-concurrency-gate";

export interface InvokingRepositoryEvidenceSnapshot {
	invokingWorktreePath: string;
	absoluteGitDirectoryPath: string;
	absoluteCommonGitDirectoryPath: string;
	symbolicHead: string | null;
	headObjectId: string | null;
	localConfigFilePath: string;
	localConfigSha256: string | null;
	sharedConfigDigests?: Record<string, string>;
	worktreeConfigFilePath: string | null;
	worktreeConfigSha256: string | null;
	indexFilePath: string;
	indexSha256: string | null;
	porcelainVersionTwoStatus: string;
	workingTreeContentEvidenceSha256: string;
}

export {
	CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR,
	CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR,
	CANARY_OUTCOME_FILE_ENV_VAR,
	CANARY_PACKAGED_TEST_ENV_VAR,
	formatCleanTreeBaselineFingerprint,
};

export interface InvokingRepositoryMutationCanaryRunResult {
	toolUnavailable?: true;
	forwardedSignal?: "SIGINT" | "SIGTERM";
	packagedCliSha256?: string;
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
	forwardedSignal?: "SIGINT" | "SIGTERM";
	exitCode: number | null;
	signal: NodeJS.Signals | null;
}

const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
	SIGINT: 130,
	SIGTERM: 143,
};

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
	const result = spawnSync("git", ["--no-optional-locks", ...options.arguments], {
		cwd: options.workingDirectoryPath,
		env: createGitEnvironmentWithoutInheritedRepositoryLocationVariables(),
		encoding: null,
		maxBuffer: 16 * 1024 * 1024,
	});
	const exitCode = result.status;
	if (result.error || exitCode === null || !expectedExitCodes.includes(exitCode)) {
		throw new Error(
			`Invoking repository evidence command failed: git ${options.arguments.join(" ")} (exit ${exitCode})`,
		);
	}
	return result.stdout;
}

function resolveGitReportedPath(invokingWorktreePath: string, reportedPath: string): string {
	return realpathSync(isAbsolute(reportedPath) ? reportedPath : resolve(invokingWorktreePath, reportedPath));
}

function readOptionalFileSha256(filePath: string): string | null {
	if (!lstatSync(filePath, { throwIfNoEntry: false })) {
		return null;
	}
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

// linked worktree 共享 common/config。只豁免明确不影响检出、执行、授权的日常元数据。
// Git 已规范化 section 与变量名，subsection 仍区分大小写。未知键仍受保护。
function isSharedBookkeepingKey(key: string): boolean {
	return (
		/^branch\..+\.(remote|merge|pushremote|description|vscode-merge-base)$/u.test(key) ||
		key === "kanban.crossDeviceSync.lastdeployfollowdispatchedfor" ||
		key === "user.name" ||
		key === "user.email"
	);
}

function hashSharedConfig(invokingWorktreePath: string) {
	const groups = new Map<string, ReturnType<typeof createHash>>();
	const digest = createHash("sha256");
	// Git 负责解析转义、续行、include 与缺值键。按字节保留顺序和重复键，诊断绝不输出配置值或动态名称。
	const entries = runGitEvidenceCommand({
		workingDirectoryPath: invokingWorktreePath,
		arguments: ["config", "--local", "--includes", "--null", "--list"],
	})
		.toString("latin1")
		.split("\0");
	for (const entry of entries) {
		if (!entry) continue;
		const separator = entry.indexOf("\n");
		const key = separator === -1 ? entry : entry.slice(0, separator);
		if (isSharedBookkeepingKey(key)) continue;
		digest.update(entry, "latin1").update("\0");
		const group =
			/^(core|extensions|filter|diff|include|includeif|kanban|remote|branch)\./u.exec(key)?.[1] ?? "other";
		const groupDigest = groups.get(group) ?? createHash("sha256");
		groups.set(group, groupDigest.update(entry, "latin1").update("\0"));
	}
	return {
		localConfigSha256: digest.digest("hex"),
		sharedConfigDigests: Object.fromEntries([...groups].map(([key, value]) => [key, value.digest("hex")])),
	};
}

function changedConfigurationAreas(
	before: InvokingRepositoryEvidenceSnapshot,
	after: InvokingRepositoryEvidenceSnapshot | null,
) {
	if (!after) return [];
	const changes: string[] = [];
	if (
		before.worktreeConfigFilePath !== after.worktreeConfigFilePath ||
		before.worktreeConfigSha256 !== after.worktreeConfigSha256
	)
		changes.push("config.worktree");
	if (
		before.localConfigFilePath !== after.localConfigFilePath ||
		before.localConfigSha256 !== after.localConfigSha256
	) {
		const sections = new Set([
			...Object.keys(before.sharedConfigDigests ?? {}),
			...Object.keys(after.sharedConfigDigests ?? {}),
		]);
		const changed = [...sections].filter(
			(section) => before.sharedConfigDigests?.[section] !== after.sharedConfigDigests?.[section],
		);
		changes.push(...(changed.length ? changed.map((section) => `common/config:${section}`) : ["config"]));
	}
	return changes;
}

function buildWorkingTreeContentEvidenceSha256(invokingWorktreePath: string, hasHead: boolean): string {
	const evidenceHash = createHash("sha256");
	evidenceHash.update(
		runGitEvidenceCommand({
			workingDirectoryPath: invokingWorktreePath,
			// 对象库增长会改变 Git 的自动缩写长度；完整 OID 让相同内容始终产生相同证据。
			arguments: [
				"diff",
				"--binary",
				"--full-index",
				"--no-ext-diff",
				"--no-textconv",
				...(hasHead ? ["HEAD"] : []),
				"--",
			],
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
	const worktreeConfig = join(absoluteGitDirectoryPath, "config.worktree");
	const worktreeConfigFilePath = lstatSync(worktreeConfig, { throwIfNoEntry: false })
		? realpathSync(worktreeConfig)
		: null;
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
		...(absoluteGitDirectoryPath === absoluteCommonGitDirectoryPath
			? { localConfigSha256: readOptionalFileSha256(localConfigFilePath) }
			: hashSharedConfig(invokingWorktreePath)),
		worktreeConfigFilePath,
		worktreeConfigSha256: worktreeConfigFilePath ? readOptionalFileSha256(worktreeConfigFilePath) : null,
		indexFilePath,
		indexSha256: readOptionalFileSha256(indexFilePath),
		porcelainVersionTwoStatus,
		workingTreeContentEvidenceSha256: buildWorkingTreeContentEvidenceSha256(
			invokingWorktreePath,
			Boolean(headObjectIdOutput),
		),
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
	if (changedConfigurationAreas(before, after).length) changedCategories.push("local-config");
	if (before.indexFilePath !== after.indexFilePath || before.indexSha256 !== after.indexSha256)
		changedCategories.push("index");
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
	clearTestRunIdentity(environmentVariables);
	delete environmentVariables.TMUX;
	delete environmentVariables.TMUX_PANE;
	delete environmentVariables[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR];
	delete environmentVariables[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR];
	delete environmentVariables[CANARY_OUTCOME_FILE_ENV_VAR];
	delete environmentVariables[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR];
	delete environmentVariables[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR];
	delete environmentVariables[CANARY_PACKAGED_TEST_ENV_VAR];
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
		let forwardedSignal: "SIGINT" | "SIGTERM" | undefined;
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			const handler = () => {
				if (childProcess.exitCode === null && childProcess.signalCode === null) {
					if (childProcess.kill(signal)) forwardedSignal = signal;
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
			resolveCompletion({
				exitCode,
				signal,
				...(forwardedSignal && exitCode === SIGNAL_EXIT_CODES[forwardedSignal] ? { forwardedSignal } : {}),
			});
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
				changedConfigurationAreas: changedConfigurationAreas(options.before, options.after),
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
	observePackagedTest?: boolean;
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
				testRun: identifyTestRun("root", effectiveArguments),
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
	const packagedTest = process.env[CANARY_PACKAGED_TEST_ENV_VAR];
	// 列车在源码工作树外构建。检查该包在取槽及退出时的身份，同时保持工作树无 dist 的约束。
	const externalPackage = vitestCommand ? process.env.KANBAN_TRAIN_PACKAGED_ROOT : undefined;
	const checkPackagedCli = Boolean(
		externalPackage ||
			(packagedTest?.endsWith(".integration.test.ts") &&
				vitestCommand &&
				effectiveArguments.includes("runtime-integration-serial") &&
				effectiveArguments.includes(packagedTest)) ||
			(vitestCommand && options.observePackagedTest && effectiveArguments.includes(DIST_TRIGGERED_RUNTIME_TEST)),
	);

	const checkSlotCleanTreeAndEnvironmentBaseline = (worktreePath: string): boolean => {
		if (!expectedCleanTreeFingerprint) return true;
		try {
			if (hasPackagedDistributionArtifact(worktreePath) !== (checkPackagedCli && !externalPackage)) {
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
		// 排队期间的部署可换入新包，取槽后以真正要运行的版本为准。不能拿排队前的摘要为新包背书。
		const packageRoot = externalPackage || before.invokingWorktreePath;
		const packagedBefore = checkPackagedCli ? capturePackagedCliSnapshot(packageRoot) : null;
		const postSlotBaselineMatched: boolean | null =
			expectedCleanTreeFingerprint || checkPackagedCli
				? (!checkPackagedCli || !!packagedBefore) &&
					checkSlotCleanTreeAndEnvironmentBaseline(before.invokingWorktreePath)
				: null;
		if (postSlotBaselineMatched === false) {
			process.stderr.write("获槽后候选、依赖或打包产物与计划不符，未启动旧计划。\n");
			return {
				exitCode: 2,
				originalChildExitCode: null,
				originalChildSignal: null,
				spawnError: false,
				mutationCategories: [],
				diagnosticReportPath: null,
				postSlotBaselineMatched,
				postExecBaselineMatched: false,
			};
		}
		const diagnosticDirectoryPath = mkdtempSync(join(tmpdir(), "cline-kanban-invoking-repository-canary-"));
		let childCompletion: SpawnedCommandCompletion;
		let spawnError = false;
		let started = false;
		let toolUnavailable = false;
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
				onSpawn: (childPid) => {
					started = true;
					resourceSlot.updateChildProcess(childPid);
				},
			});
		} catch (error: unknown) {
			process.stderr.write(`子测试命令无法启动：${error instanceof Error ? error.message : String(error)}\n`);
			spawnError = true;
			toolUnavailable = !started && unavailableValidationTool(error);
			childCompletion = { exitCode: 1, signal: null };
		}
		const packagedAfter = checkPackagedCli ? capturePackagedCliSnapshot(packageRoot) : null;
		const packageChanged =
			checkPackagedCli &&
			(!packagedAfter ||
				packagedAfter.sha256 !== packagedBefore?.sha256 ||
				packagedAfter.generation !== packagedBefore.generation);
		if (packageChanged) process.stderr.write("打包态补测运行期间 CLI 发生变化，拒绝采信该次结果。\n");
		await recoverAbandonedTestPtyHostLifetimes(resolveTestPtyLifetimeRecordsDirectory());
		let after: InvokingRepositoryEvidenceSnapshot | null = null;
		try {
			after = captureInvokingRepositoryEvidenceSnapshot(before.invokingWorktreePath);
		} catch {
			after = null;
		}
		const mutationCategories: InvokingRepositoryMutationCategory[] = after
			? compareInvokingRepositoryEvidenceSnapshots(before, after)
			: ["evidence-unavailable"];
		let postExecBaselineMatched: boolean | null = null;
		if (expectedCleanTreeFingerprint || checkPackagedCli) {
			if (packageChanged || mutationCategories.length > 0 || postSlotBaselineMatched !== true) {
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
			...(toolUnavailable ? { toolUnavailable: true as const } : {}),
			...(childCompletion.forwardedSignal ? { forwardedSignal: childCompletion.forwardedSignal } : {}),
			...(packagedAfter && postExecBaselineMatched ? { packagedCliSha256: packagedAfter.sha256 } : {}),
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
	const work = process.env.CLINE_HANDBACK_OBSERVATION;
	delete process.env.CLINE_HANDBACK_OBSERVATION;
	if (observationDirectory(work)) process.env[FAILURE_OBSERVATION_ENV] = work;
	const result = await runCommandWithInvokingRepositoryMutationCanary({
		invokingDirectoryPath: process.cwd(),
		observePackagedTest: Boolean(work),
		command,
		arguments: commandArguments.slice(1),
	});
	if (work && isAbsolute(work) && /^kanban-check-task-[a-zA-Z0-9]{6}$/u.test(basename(work))) {
		recordValidationInterruption(work, {
			exitCode: result.exitCode,
			signal: result.originalChildSignal ?? result.forwardedSignal,
			toolUnavailable: result.toolUnavailable,
			failed: result.mutationCategories.length > 0,
		});
		try {
			if (realpathSync(work) !== work) throw new Error("验证观察目录已改变");
			if (result.postSlotBaselineMatched === false && result.originalChildExitCode === null && result.exitCode === 2)
				writeFileSync(
					join(work, "not-started.json"),
					JSON.stringify({ reason: "candidate_changed_before_start" }),
					{ flag: "wx", mode: 0o600 },
				);
			if (result.exitCode === 0 && result.packagedCliSha256)
				writeFileSync(join(work, "packaged.json"), JSON.stringify({ sha256: result.packagedCliSha256 }), {
					mode: 0o600,
				});
		} catch {
			// 没有可核对的原件时外层不会豁免失败或沿用打包专项。
		}
	}
	const outcomeFilePath = process.env[CANARY_OUTCOME_FILE_ENV_VAR]?.trim();
	if (outcomeFilePath) {
		const outcome: CanaryStructuredOutcome = {
			...(result.toolUnavailable ? { toolUnavailable: true as const } : {}),
			...(result.forwardedSignal ? { forwardedSignal: result.forwardedSignal } : {}),
			...(result.packagedCliSha256 ? { packagedCliSha256: result.packagedCliSha256 } : {}),
			exitCode: result.exitCode,
			originalChildExitCode: result.originalChildExitCode,
			originalChildSignal: result.originalChildSignal,
			spawnError: result.spawnError,
			canaryDrifted: result.mutationCategories.length > 0,
			...(result.mutationCategories.length ? { mutationCategories: result.mutationCategories } : {}),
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
