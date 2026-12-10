import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	accessSync,
	existsSync,
	constants as fsConstants,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	acquireHostTestResourceSlot,
	classifyVitestResourcePool,
	evaluateFullTestSuiteExecutionGuard,
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR,
	HOST_TEST_RESOURCE_GATE_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	type HostTestResourcePool,
	isProcessAlive,
	isVitestWatchMode,
	resolveExplicitHostTestResourcePoolOverride,
} from "../test/utilities/host-test-resource-concurrency-gate";

type SupportedGatedCommandMode =
	| "typecheck"
	| "web:typecheck"
	| "web:test"
	| "web:test:full"
	| "web:test:watch"
	| "check"
	| "check:full"
	| "test:full";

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

function spawnInheritedCommand(options: {
	command: string;
	args: readonly string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	onSpawn?: (pid: number) => void;
}): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(options.command, [...options.args], {
			cwd: options.cwd,
			env: options.env,
			stdio: "inherit",
			shell: process.platform === "win32" && options.command.toLowerCase().endsWith(".cmd"),
		});
		if (child.pid) {
			options.onSpawn?.(child.pid);
		}
		const signalHandlers = new Map<NodeJS.Signals, () => void>();
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			const handler = () => {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill(signal);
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
		child.once("error", (error) => {
			cleanupHandlers();
			rejectPromise(error);
		});
		child.once("close", (exitCode, signal) => {
			cleanupHandlers();
			resolvePromise({ exitCode, signal });
		});
	});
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

async function runOrchestratedFullSuiteMode(
	mode: "check" | "check:full" | "test:full",
	repositoryRootPath: string,
	extraArgs: readonly string[],
): Promise<number> {
	const allowFullSuite = mode === "check:full" || mode === "test:full";
	const effectiveEnv: NodeJS.ProcessEnv = allowFullSuite
		? { ...process.env, [HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1" }
		: process.env;
	const checkHasExtraArgs = (mode === "check" || mode === "check:full") && extraArgs.length > 0;
	const guard = evaluateFullTestSuiteExecutionGuard({
		target: mode === "test:full" || checkHasExtraArgs ? "root-vitest" : "check-command",
		args:
			mode === "test:full"
				? ["run", ...extraArgs]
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

	const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
	if (mode === "test:full") {
		const npmScript = hasExplicitProjectFlag(extraArgs) ? "test:guarded" : "test";
		const npmArgs = extraArgs.length > 0 ? ["run", npmScript, "--", ...extraArgs] : ["run", npmScript];
		const completion = await spawnInheritedCommand({
			command: npmCommand,
			args: npmArgs,
			cwd: repositoryRootPath,
			env: effectiveEnv,
		});
		return completion.exitCode ?? (completion.signal ? (SIGNAL_EXIT_CODES[completion.signal] ?? 1) : 1);
	}

	const testStepArgs = extraArgs.length > 0 ? ["run", "test", "--", ...extraArgs] : ["run", "test"];
	const steps: Array<{ command: string; args: readonly string[] }> = [
		{ command: process.execPath, args: ["--import", "tsx", "test/output-mode/run-check-biome.ts"] },
		{ command: npmCommand, args: ["run", "typecheck"] },
		{ command: npmCommand, args: testStepArgs },
	];
	for (const step of steps) {
		const completion = await spawnInheritedCommand({
			command: step.command,
			args: step.args,
			cwd: repositoryRootPath,
			env: effectiveEnv,
		});
		const exitCode = completion.exitCode ?? (completion.signal ? (SIGNAL_EXIT_CODES[completion.signal] ?? 1) : 1);
		if (exitCode !== 0) {
			return exitCode;
		}
	}
	return 0;
}

const SUPPORTED_MODES: ReadonlySet<string> = new Set<SupportedGatedCommandMode>([
	"typecheck",
	"web:typecheck",
	"web:test",
	"web:test:full",
	"web:test:watch",
	"check",
	"check:full",
	"test:full",
]);

async function main(): Promise<void> {
	const rawMode = process.argv[2];
	if (!rawMode || !SUPPORTED_MODES.has(rawMode)) {
		process.stderr.write(
			"Usage: node --import tsx scripts/run-resource-gated-command.ts <typecheck|web:typecheck|web:test|web:test:full|web:test:watch|check|check:full|test:full> [-- args...]\n",
		);
		process.exitCode = 2;
		return;
	}
	const mode = rawMode as SupportedGatedCommandMode;
	const restArgs = process.argv.slice(3);
	const extraArgs = restArgs[0] === "--" ? restArgs.slice(1) : restArgs;
	const repositoryRootPath = resolveRepositoryRootDirectory();

	if (mode === "check" || mode === "check:full" || mode === "test:full") {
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

	const waitAbortController = new AbortController();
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
				return;
			}
			throw error;
		}
		removeWaitSignalHandlers();
	}

	try {
		const completion = await spawnInheritedCommand({
			command: plan.command,
			args: plan.args,
			cwd: plan.cwd,
			env: buildChildEnvironment({
				heavySlotExclusive: slot.pool === "heavy-test" && !slot.bypassed,
				allowFullSuite: plan.allowFullSuite,
			}),
			onSpawn: (childPid) => {
				slot.updateChildProcess(childPid);
				plan.onChildSpawn(childPid);
			},
		});
		process.exitCode = completion.exitCode ?? (completion.signal ? (SIGNAL_EXIT_CODES[completion.signal] ?? 1) : 1);
	} finally {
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
