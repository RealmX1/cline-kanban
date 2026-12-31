import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME } from "../../src/core/quota-blind-environment-scrubbing";
import {
	bindTestPtyLifetimeToChildEnvironment,
	createIsolatedTestOwnedPtyHostLifetime,
	reclaimDetachedFixturePtyHostsBeforeDirectoryDeletion,
} from "../utilities/isolated-test-owned-pty-host-lifetime";

export interface GitCommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface IsolatedGitTestRepository {
	repositoryPath: string;
	runGit(
		arguments_: readonly string[],
		options?: {
			workingDirectoryPath?: string;
			expectedExitCodes?: readonly number[];
		},
	): GitCommandResult;
	commitAllRepositoryFilesAtDate(options: {
		message: string;
		authorAndCommitterIsoDate: string;
		workingDirectoryPath?: string;
	}): string;
	createLinkedWorktree(options: {
		worktreeDirectoryName: string;
		branchName: string;
		startPoint?: string;
		isolatedWorktreeParentDirectoryPath?: string;
	}): {
		worktreePath: string;
	};
}

export interface IsolatedGitTestWorkspaceFixture {
	fixtureRootDirectoryPath: string;
	isolatedHomeDirectoryPath: string;
	ownedIntegrationProjectsDirectoryPath: string;
	createIsolatedChildProcessEnvironment(
		environmentVariableOverrides?: NodeJS.ProcessEnv,
		observations?: {
			gitTrace2EventOutputFileName?: string;
			independentPtyHostLaunchIsExcluded?: true;
			allowAutomaticSubscriptionQuotaBackgroundPolling?: true;
			stripInheritedAgentEnvironment?: true;
		},
	): NodeJS.ProcessEnv;
	createNonBareRepository(options: {
		repositoryDirectoryName: string;
		initialBranchName?: string;
	}): IsolatedGitTestRepository;
	createNonBareRepositoryAtOwnedPath(options: {
		repositoryPath: string;
		initialBranchName?: string;
	}): IsolatedGitTestRepository;
	createBareRepository(options: { repositoryDirectoryName: string }): IsolatedGitTestRepository;
	cleanup(): void;
}

interface FilesystemIdentity {
	device: number;
	inode: number;
	realPath: string;
}

const ISOLATION_OWNED_ENVIRONMENT_VARIABLE_NAMES = new Set([
	"HOME",
	"USERPROFILE",
	"XDG_CONFIG_HOME",
	"TMPDIR",
	"TEMP",
	"TMP",
	"TMUX",
	"TMUX_PANE",
]);
const GIT_REPOSITORY_REDIRECTION_ARGUMENT_PREFIXES = [
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--config-env",
	"--exec-path",
	"--pathspec-from-file",
	"--upload-pack",
	"--receive-pack",
	"--ssh-command",
];

function isPathInsideOrEqualToRoot(candidatePath: string, rootPath: string): boolean {
	const relativePath = relative(rootPath, candidatePath);
	return (
		relativePath === "" ||
		(!relativePath.startsWith(`..${sep}`) && relativePath !== ".." && !isAbsolute(relativePath))
	);
}

function assertSimpleDirectoryName(directoryName: string, description: string): void {
	if (!directoryName || directoryName === "." || directoryName === ".." || basename(directoryName) !== directoryName) {
		throw new Error(`${description} must be one non-empty directory name without path separators`);
	}
}

function captureFilesystemIdentity(path: string): FilesystemIdentity {
	const entry = lstatSync(path);
	return { device: entry.dev, inode: entry.ino, realPath: realpathSync(path) };
}

function redactGitDiagnosticText(text: string): string {
	return text
		.replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/@]+:[^\s/@]*@/giu, "$1[redacted]@")
		.replace(/((?:api[_-]?key|credential|password|token)\s*[=:]\s*)\S+/giu, "$1[redacted]");
}

function formatGitCommand(arguments_: readonly string[]): string {
	return ["git", ...arguments_]
		.map((argument) => redactGitDiagnosticText(argument))
		.map((argument) => (/^[A-Za-z0-9_./:=@+-]+$/u.test(argument) ? argument : JSON.stringify(argument)))
		.join(" ");
}

export function createIsolatedGitTestWorkspaceFixture(
	options: { fixtureRootDirectoryNamePrefix?: string; fixtureRootParentDirectoryPath?: string } = {},
): IsolatedGitTestWorkspaceFixture {
	// 原生 Unix socket 有路径长度上限；只允许缩短目录名，隔离根、Git 所有权和清理校验保持一致。
	const fixtureRootDirectoryNamePrefix =
		options.fixtureRootDirectoryNamePrefix ?? "cline-kanban-isolated-git-test-workspace-";
	assertSimpleDirectoryName(fixtureRootDirectoryNamePrefix, "隔离测试根目录前缀");
	const fixtureRootDirectoryPath = mkdtempSync(
		join(realpathSync(options.fixtureRootParentDirectoryPath ?? tmpdir()), fixtureRootDirectoryNamePrefix),
	);
	const fixtureRootIdentity = captureFilesystemIdentity(fixtureRootDirectoryPath);
	const protectedSiblingSentinelPath = `${fixtureRootDirectoryPath}.protected-sibling-sentinel`;
	const protectedSiblingSentinelContents = `protected-sibling:${basename(fixtureRootDirectoryPath)}\n`;
	writeFileSync(protectedSiblingSentinelPath, protectedSiblingSentinelContents, { flag: "wx" });
	const protectedSiblingSentinelIdentity = captureFilesystemIdentity(protectedSiblingSentinelPath);

	const isolatedHomeDirectoryPath = join(fixtureRootDirectoryPath, "isolated-home-directory");
	const isolatedXdgConfigDirectoryPath = join(fixtureRootDirectoryPath, "isolated-xdg-config-directory");
	const isolatedTemporaryDirectoryPath = join(fixtureRootDirectoryPath, "isolated-temporary-directory");
	const repositoriesDirectoryPath = join(fixtureRootDirectoryPath, "isolated-git-repositories");
	const linkedWorktreesDirectoryPath = join(fixtureRootDirectoryPath, "isolated-linked-worktrees");
	const ownedIntegrationProjectsDirectoryPath = join(fixtureRootDirectoryPath, "owned-integration-projects");
	const disabledGitHooksDirectoryPath = join(fixtureRootDirectoryPath, "disabled-git-hooks-directory");
	for (const directoryPath of [
		isolatedHomeDirectoryPath,
		isolatedXdgConfigDirectoryPath,
		isolatedTemporaryDirectoryPath,
		repositoriesDirectoryPath,
		linkedWorktreesDirectoryPath,
		ownedIntegrationProjectsDirectoryPath,
		disabledGitHooksDirectoryPath,
	]) {
		mkdirSync(directoryPath);
	}
	const isolatedGlobalGitConfigPath = join(isolatedHomeDirectoryPath, ".gitconfig");
	writeFileSync(isolatedGlobalGitConfigPath, "");

	const isolatedGitEnvironment: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (!name.toUpperCase().startsWith("GIT_") && name !== "TMUX" && name !== "TMUX_PANE") {
			isolatedGitEnvironment[name] = value;
		}
	}
	Object.assign(isolatedGitEnvironment, {
		HOME: isolatedHomeDirectoryPath,
		USERPROFILE: isolatedHomeDirectoryPath,
		XDG_CONFIG_HOME: isolatedXdgConfigDirectoryPath,
		TMPDIR: isolatedTemporaryDirectoryPath,
		TEMP: isolatedTemporaryDirectoryPath,
		TMP: isolatedTemporaryDirectoryPath,
		// 清除身份后，漏写 socket 参数的派生命令也不能退回宿主 default server。
		TMUX_TMPDIR: isolatedTemporaryDirectoryPath,
		GIT_AUTHOR_NAME: "Cline Kanban Isolated Git Test Author",
		GIT_AUTHOR_EMAIL: "isolated-git-test-author@example.invalid",
		GIT_COMMITTER_NAME: "Cline Kanban Isolated Git Test Committer",
		GIT_COMMITTER_EMAIL: "isolated-git-test-committer@example.invalid",
		GIT_CONFIG_GLOBAL: isolatedGlobalGitConfigPath,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ALLOW_PROTOCOL: "file",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "core.hooksPath",
		GIT_CONFIG_VALUE_0: disabledGitHooksDirectoryPath,
		// 隔离测试运行时不触发真实宿主机 agy/codex/Keychain/外网订阅配额后台轮询，防止孤儿探针写隔离 HOME 或泄露真实凭据。
		[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME]: "1",
	});

	const registeredRepositoryPaths = new Set<string>();
	let cleanupCompleted = false;
	let testOwnedPtyHostLifetime: ReturnType<typeof createIsolatedTestOwnedPtyHostLifetime> | undefined;

	function assertExistingPathInsideFixture(path: string, description: string): string {
		const realPath = realpathSync(path);
		if (!isPathInsideOrEqualToRoot(realPath, fixtureRootIdentity.realPath)) {
			throw new Error(`${description} escaped isolated Git fixture root: ${realPath}`);
		}
		return realPath;
	}

	function assertPotentialPathInsideFixture(path: string, description: string): string {
		const absolutePath = resolve(path);
		let existingAncestorPath = absolutePath;
		while (!existsSync(existingAncestorPath)) {
			const parentPath = dirname(existingAncestorPath);
			if (parentPath === existingAncestorPath)
				throw new Error(`${description} has no existing ancestor: ${absolutePath}`);
			existingAncestorPath = parentPath;
		}
		assertExistingPathInsideFixture(existingAncestorPath, `${description} ancestor`);
		if (!isPathInsideOrEqualToRoot(absolutePath, fixtureRootIdentity.realPath)) {
			throw new Error(`${description} escaped isolated Git fixture root: ${absolutePath}`);
		}
		return absolutePath;
	}

	function executeGit(options: {
		arguments_: readonly string[];
		workingDirectoryPath: string;
		expectedExitCodes?: readonly number[];
		authorAndCommitterIsoDate?: string;
	}): GitCommandResult {
		const expectedExitCodes = options.expectedExitCodes ?? [0];
		const workingDirectoryPath = assertExistingPathInsideFixture(options.workingDirectoryPath, "Git command cwd");
		const environment = options.authorAndCommitterIsoDate
			? {
					...isolatedGitEnvironment,
					GIT_AUTHOR_DATE: options.authorAndCommitterIsoDate,
					GIT_COMMITTER_DATE: options.authorAndCommitterIsoDate,
				}
			: isolatedGitEnvironment;
		const result = spawnSync("git", [...options.arguments_], {
			cwd: workingDirectoryPath,
			encoding: "utf8",
			env: environment,
			maxBuffer: 16 * 1024 * 1024,
			windowsHide: true,
		});
		if (result.error)
			throw new Error(`Could not run ${formatGitCommand(options.arguments_)}: ${result.error.message}`);
		const commandResult = { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
		if (!expectedExitCodes.includes(commandResult.exitCode)) {
			throw new Error(
				`Isolated Git command failed\ncommand: ${formatGitCommand(options.arguments_)}\ncwd: ${workingDirectoryPath}\nexitCode: ${commandResult.exitCode}\nstdout:\n${redactGitDiagnosticText(commandResult.stdout)}\nstderr:\n${redactGitDiagnosticText(commandResult.stderr)}`,
			);
		}
		return commandResult;
	}

	function assertRemoteUrlInsideFixture(repositoryPath: string, remoteUrl: string): void {
		if (/^[a-z][a-z\d+.-]*:\/\//iu.test(remoteUrl) && !remoteUrl.startsWith("file://")) {
			throw new Error("Configured Git remote URL must be fixture-local");
		}
		if (/^[^/]+:.+/u.test(remoteUrl) && !remoteUrl.startsWith("file://")) {
			throw new Error("Configured Git remote URL must be fixture-local");
		}
		const path = remoteUrl.startsWith("file://") ? fileURLToPath(remoteUrl) : resolve(repositoryPath, remoteUrl);
		assertExistingPathInsideFixture(path, "Configured Git remote");
	}

	function assertRepositoryInsideFixture(repositoryPath: string): void {
		assertExistingPathInsideFixture(repositoryPath, "Registered Git repository");
		const [gitDirectoryPath, commonDirectoryPath] = executeGit({
			arguments_: ["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir"],
			workingDirectoryPath: repositoryPath,
		})
			.stdout.trim()
			.split("\n");
		if (!gitDirectoryPath || !commonDirectoryPath)
			throw new Error("Git metadata discovery returned incomplete paths");
		assertExistingPathInsideFixture(gitDirectoryPath, "Git directory");
		assertExistingPathInsideFixture(commonDirectoryPath, "Git common directory");

		const worktreeList = executeGit({
			arguments_: ["--git-dir", gitDirectoryPath, "worktree", "list", "--porcelain"],
			workingDirectoryPath: repositoryPath,
		}).stdout;
		for (const line of worktreeList.split("\n")) {
			if (line.startsWith("worktree ")) assertPotentialPathInsideFixture(line.slice(9), "Registered Git worktree");
		}

		// 每次检查都重读本地配置。Git 将节名和变量名转为小写，--null 保留多值、路径空白与换行。
		const configuration = executeGit({
			arguments_: [
				"config",
				"--local",
				"--null",
				"--get-regexp",
				"^(core\\.(worktree|hookspath)|remote\\..*\\.url)$",
			],
			workingDirectoryPath: repositoryPath,
			expectedExitCodes: [0, 1],
		}).stdout;
		for (const record of configuration.split("\0")) {
			if (!record) continue;
			const separator = record.indexOf("\n");
			if (separator < 0) throw new Error("Git path configuration has no value");
			const key = record.slice(0, separator);
			const value = record.slice(separator + 1);
			if (key === "core.worktree" || key === "core.hookspath") {
				const basePath = key === "core.worktree" ? gitDirectoryPath : repositoryPath;
				if (value) assertPotentialPathInsideFixture(resolve(basePath, value), key);
			} else {
				assertRemoteUrlInsideFixture(repositoryPath, value);
			}
		}

		const alternatesPath = join(commonDirectoryPath, "objects", "info", "alternates");
		if (existsSync(alternatesPath)) {
			for (const path of readFileSync(alternatesPath, "utf8").split("\n").filter(Boolean)) {
				assertExistingPathInsideFixture(resolve(dirname(alternatesPath), path), "Alternate object directory");
			}
		}
	}

	function assertAllRepositoriesInsideFixture(): void {
		for (const repositoryPath of registeredRepositoryPaths) assertRepositoryInsideFixture(repositoryPath);
	}

	function assertUserGitArgumentsStayInsideFixture(repositoryPath: string, arguments_: readonly string[]): void {
		const redirectingArgument = arguments_.find((argument) =>
			GIT_REPOSITORY_REDIRECTION_ARGUMENT_PREFIXES.some(
				(prefix) => argument === prefix || argument.startsWith(`${prefix}=`),
			),
		);
		if (redirectingArgument) throw new Error(`Git argument ${redirectingArgument} can redirect outside the fixture`);
		if (arguments_[0] === "worktree" && arguments_[1] !== "list") {
			throw new Error("Use createLinkedWorktree for Git worktree mutations");
		}
		if (
			arguments_[0] === "config" &&
			arguments_.some((argument) => ["--file", "--system", "--worktree", "--blob"].includes(argument))
		) {
			throw new Error("Git config cannot address configuration outside the isolated repository");
		}
		if (arguments_[0] === "config" && arguments_.some((argument) => /^alias\./iu.test(argument))) {
			throw new Error("Git aliases are not permitted because shell aliases bypass fixture command boundaries");
		}
		if (arguments_[0] === "remote" && ["add", "set-url"].includes(arguments_[1] ?? "")) {
			const remoteUrl = arguments_.at(-1);
			if (remoteUrl) assertRemoteUrlInsideFixture(repositoryPath, remoteUrl);
		}
		if (["fetch", "ls-remote", "pull", "push"].includes(arguments_[0] ?? "")) {
			const target = arguments_.slice(1).find((argument) => !argument.startsWith("-"));
			const remoteNames = new Set(
				executeGit({ arguments_: ["remote"], workingDirectoryPath: repositoryPath })
					.stdout.split("\n")
					.filter(Boolean),
			);
			if (target && !remoteNames.has(target)) {
				throw new Error(`Git ${arguments_[0]} may only target a configured fixture-local remote name: ${target}`);
			}
		}
	}

	function createRepositoryHandle(repositoryPath: string): IsolatedGitTestRepository {
		return {
			repositoryPath,
			runGit(arguments_, options = {}) {
				assertUserGitArgumentsStayInsideFixture(repositoryPath, arguments_);
				const result = executeGit({
					arguments_,
					workingDirectoryPath: options.workingDirectoryPath ?? repositoryPath,
					expectedExitCodes: options.expectedExitCodes,
				});
				assertRepositoryInsideFixture(repositoryPath);
				return result;
			},
			commitAllRepositoryFilesAtDate(options) {
				const workingDirectoryPath = options.workingDirectoryPath ?? repositoryPath;
				executeGit({ arguments_: ["add", "."], workingDirectoryPath });
				executeGit({
					arguments_: ["commit", "--quiet", "-m", options.message],
					workingDirectoryPath,
					authorAndCommitterIsoDate: options.authorAndCommitterIsoDate,
				});
				assertRepositoryInsideFixture(repositoryPath);
				return executeGit({
					arguments_: ["rev-parse", "HEAD"],
					workingDirectoryPath,
				}).stdout.trim();
			},
			createLinkedWorktree(options) {
				assertSimpleDirectoryName(options.worktreeDirectoryName, "worktreeDirectoryName");
				const worktreePath = assertPotentialPathInsideFixture(
					join(
						options.isolatedWorktreeParentDirectoryPath ?? linkedWorktreesDirectoryPath,
						options.worktreeDirectoryName,
					),
					"Linked worktree target",
				);
				if (existsSync(worktreePath)) throw new Error(`Linked worktree target already exists: ${worktreePath}`);
				const arguments_ = ["worktree", "add", "--quiet", "-b", options.branchName, worktreePath];
				if (options.startPoint) arguments_.push(options.startPoint);
				executeGit({ arguments_, workingDirectoryPath: repositoryPath });
				assertRepositoryInsideFixture(repositoryPath);
				return { worktreePath };
			},
		};
	}

	function registerRepository(repositoryPath: string): IsolatedGitTestRepository {
		const realPath = assertExistingPathInsideFixture(repositoryPath, "Initialized Git repository");
		registeredRepositoryPaths.add(realPath);
		assertRepositoryInsideFixture(realPath);
		return createRepositoryHandle(realPath);
	}

	function cleanup(): void {
		if (cleanupCompleted) return;
		const currentRootIdentity = captureFilesystemIdentity(fixtureRootDirectoryPath);
		if (
			currentRootIdentity.realPath !== fixtureRootIdentity.realPath ||
			currentRootIdentity.device !== fixtureRootIdentity.device ||
			currentRootIdentity.inode !== fixtureRootIdentity.inode ||
			!statSync(fixtureRootDirectoryPath).isDirectory()
		) {
			throw new Error(`Refusing cleanup because fixture root identity changed: ${fixtureRootDirectoryPath}`);
		}
		const currentSentinelIdentity = captureFilesystemIdentity(protectedSiblingSentinelPath);
		if (
			currentSentinelIdentity.realPath !== protectedSiblingSentinelIdentity.realPath ||
			currentSentinelIdentity.device !== protectedSiblingSentinelIdentity.device ||
			currentSentinelIdentity.inode !== protectedSiblingSentinelIdentity.inode ||
			readFileSync(protectedSiblingSentinelPath, "utf8") !== protectedSiblingSentinelContents
		) {
			throw new Error(
				`Refusing cleanup because protected sibling sentinel changed: ${protectedSiblingSentinelPath}`,
			);
		}
		assertAllRepositoriesInsideFixture();
		reclaimDetachedFixturePtyHostsBeforeDirectoryDeletion(fixtureRootDirectoryPath);
		testOwnedPtyHostLifetime?.closeAndVerifyOwnedHostExit();
		rmSync(fixtureRootDirectoryPath, { recursive: true, force: false, maxRetries: 15, retryDelay: 100 });
		if (!existsSync(protectedSiblingSentinelPath))
			throw new Error("Protected sibling sentinel was removed during cleanup");
		unlinkSync(protectedSiblingSentinelPath);
		cleanupCompleted = true;
	}

	const fixture: IsolatedGitTestWorkspaceFixture = {
		fixtureRootDirectoryPath,
		isolatedHomeDirectoryPath,
		ownedIntegrationProjectsDirectoryPath,
		createIsolatedChildProcessEnvironment(environmentVariableOverrides = {}, observations = {}) {
			const environment = { ...isolatedGitEnvironment };
			// 先清理继承的运行时与 Agent 配置，再绑定隔离保护。调用方事后清扫会一并删除保护。
			if (observations.stripInheritedAgentEnvironment) {
				for (const key of Object.keys(environment)) {
					if (
						/^(KANBAN_|CLINE_KANBAN_|RVF_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|CURSOR_|GEMINI_|GOOGLE_|KIMI_|AGENT_CONVERSATION_)/u.test(
							key,
						)
					)
						delete environment[key];
				}
				environment.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED = "1";
			}
			for (const [name, value] of Object.entries(environmentVariableOverrides)) {
				if (name.toUpperCase().startsWith("GIT_") || ISOLATION_OWNED_ENVIRONMENT_VARIABLE_NAMES.has(name)) {
					throw new Error(`Cannot override isolation-owned environment variable ${name}`);
				}
				if (value === undefined) delete environment[name];
				else environment[name] = value;
			}
			// 防止调用方批量清扫环境中的 KANBAN_* 变量（置为 undefined）时意外重新打开真实宿主配额后台轮询；
			// 只有显式声明 allowAutomaticSubscriptionQuotaBackgroundPolling: true 的用例才会放开。
			if (observations.allowAutomaticSubscriptionQuotaBackgroundPolling) {
				if (
					environmentVariableOverrides[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME] === undefined
				) {
					delete environment[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME];
				}
			} else {
				environment[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME] = "1";
			}
			if (observations.gitTrace2EventOutputFileName) {
				assertSimpleDirectoryName(observations.gitTrace2EventOutputFileName, "Git Trace2 输出文件名");
				const traceDirectory = join(fixtureRootDirectoryPath, "native-git-trace2-events");
				assertPotentialPathInsideFixture(traceDirectory, "Git Trace2 输出目录");
				mkdirSync(traceDirectory, { recursive: true });
				environment.GIT_TRACE2_EVENT = assertPotentialPathInsideFixture(
					join(traceDirectory, observations.gitTrace2EventOutputFileName),
					"Git Trace2 输出文件",
				);
			}
			// 仅用于不启动 runtime/PTY 的 Git 子命令；调用方仍须等待并回收自己的子进程。
			if (observations.independentPtyHostLaunchIsExcluded) return environment;
			testOwnedPtyHostLifetime ??= createIsolatedTestOwnedPtyHostLifetime(fixtureRootDirectoryPath);
			return bindTestPtyLifetimeToChildEnvironment(environment, testOwnedPtyHostLifetime);
		},
		createNonBareRepository(options) {
			assertSimpleDirectoryName(options.repositoryDirectoryName, "repositoryDirectoryName");
			const repositoryPath = join(repositoriesDirectoryPath, options.repositoryDirectoryName);
			mkdirSync(repositoryPath);
			executeGit({
				arguments_: ["init", "--quiet", "--initial-branch", options.initialBranchName ?? "main"],
				workingDirectoryPath: repositoryPath,
			});
			return registerRepository(repositoryPath);
		},
		createNonBareRepositoryAtOwnedPath(options) {
			const repositoryPath = assertExistingPathInsideFixture(options.repositoryPath, "Owned integration repository");
			if (!isPathInsideOrEqualToRoot(repositoryPath, realpathSync(ownedIntegrationProjectsDirectoryPath))) {
				throw new Error(`Owned integration Git repository escaped isolated Git fixture root: ${repositoryPath}`);
			}
			if (existsSync(join(repositoryPath, ".git")))
				throw new Error(`Repository is already initialized: ${repositoryPath}`);
			executeGit({
				arguments_: ["init", "--quiet", "--initial-branch", options.initialBranchName ?? "main"],
				workingDirectoryPath: repositoryPath,
			});
			return registerRepository(repositoryPath);
		},
		createBareRepository(options) {
			assertSimpleDirectoryName(options.repositoryDirectoryName, "repositoryDirectoryName");
			const repositoryPath = join(repositoriesDirectoryPath, options.repositoryDirectoryName);
			mkdirSync(repositoryPath);
			executeGit({ arguments_: ["init", "--bare", "--quiet"], workingDirectoryPath: repositoryPath });
			return registerRepository(repositoryPath);
		},
		cleanup,
	};

	onTestFinished(cleanup);
	return fixture;
}
