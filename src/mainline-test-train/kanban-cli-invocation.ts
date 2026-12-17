// 外部 Kanban CLI 的解析与子进程执行：测试列车派修复卡、跨设备跟进部署共用。
// 保持依赖轻量（不引入测试列车规划器/归因等重模块），runtime server 的打包产物也会引用本文件。

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION } from "../core/kanban-cli-invocation-environment-actor-claims";
import { KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START } from "../terminal/kanban-task-agent-session-work-unit-identity-environment";
import {
	discoverPreferredNode22ExecutablePaths,
	MINIMUM_SUPPORTED_NODE_MAJOR,
	type NativeRuntimeAbiProbeResult,
	parseNodeMajorVersion,
	probeExternalNodeExecutableAbi,
	probeNativeRuntimeAbiCompatibility,
} from "./native-runtime-abi-guard";

const MAX_RESOLUTION_FAILURE_SUMMARY_LENGTH = 600;
const MAX_CLI_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_CLI_STDERR_BYTES = 1 * 1024 * 1024;

const CHILD_CLI_ACTOR_IDENTITY_ENV_VARS_TO_SCRUB: ReadonlySet<string> = new Set(
	[
		...KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION,
		...KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START,
	].filter((name) => name !== "KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH"),
);

export interface KanbanCliInvocationSpec {
	command: string;
	prefixArgs: string[];
	source: "runtime_bound_env" | "canonical_repo_dist_cli" | "path_kanban";
}

export type KanbanCliResolutionResult = { ok: true; spec: KanbanCliInvocationSpec } | { ok: false; reason: string };

export interface KanbanCliCommandExecutionInput {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
}

export interface KanbanCliCommandExecutionOutput {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	spawnError?: string | null;
}

export type KanbanCliCommandRunner = (
	input: KanbanCliCommandExecutionInput,
) => Promise<KanbanCliCommandExecutionOutput>;

export interface KanbanCliResolutionDeps {
	isExecutableFile?: (filePath: string) => boolean;
	fileExists?: (filePath: string) => boolean;
	currentNodeVersion?: string;
	currentExecPath?: string;
	probeCurrentNodeCompatibility?: () => Pick<NativeRuntimeAbiProbeResult, "compatible" | "failureReason">;
	discoverNode22Paths?: (env: NodeJS.ProcessEnv) => string[];
	probeExternalNode?: (
		nodePath: string,
		repoRoot: string,
		env: NodeJS.ProcessEnv,
	) => Pick<NativeRuntimeAbiProbeResult, "compatible" | "failureReason">;
}

function truncateSummary(text: string, maxLen = MAX_RESOLUTION_FAILURE_SUMMARY_LENGTH): string {
	const normalized = text.replace(/\s+/gu, " ").trim();
	if (normalized.length <= maxLen) return normalized;
	return `${normalized.slice(0, maxLen - 1)}…`;
}

function defaultIsExecutableFile(filePath: string): boolean {
	try {
		if (!statSync(filePath).isFile()) return false;
		if (process.platform === "win32") return true;
		accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function defaultFileExists(filePath: string): boolean {
	try {
		return existsSync(filePath) && statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function resolveKanbanFromPathEnv(
	env: NodeJS.ProcessEnv,
	isExecutableFile: (filePath: string) => boolean,
): string | null {
	const rawPath = env.PATH ?? "";
	if (!rawPath.trim()) return null;
	const candidateNames = process.platform === "win32" ? ["kanban.cmd", "kanban.exe", "kanban"] : ["kanban"];
	for (const entry of rawPath.split(delimiter)) {
		const dir = entry.trim();
		if (!dir) continue;
		for (const name of candidateNames) {
			const fullPath = join(dir, name);
			if (isExecutableFile(fullPath)) {
				return fullPath;
			}
		}
	}
	return null;
}

export function prependExecutableDirToPath(executablePath: string, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const binDir = dirname(resolve(executablePath));
	const existingPath = baseEnv.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
	const existingEntries = existingPath.split(delimiter).filter(Boolean);
	const nextPath = existingEntries[0] === binDir ? existingPath : [binDir, ...existingEntries].join(delimiter);
	return {
		...baseEnv,
		PATH: nextPath,
	};
}

/**
 * 剥离继承自宿主业务任务卡或 Harness 会话的身份环境变量，避免从业务任务触发的测试列车
 * 在调用外部 `kanban task create/start/message` 时向只追加关系账本写入错误父任务归属。
 */
export function sanitizeKanbanCliChildEnvironment(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const sanitized: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		if (CHILD_CLI_ACTOR_IDENTITY_ENV_VARS_TO_SCRUB.has(key)) continue;
		sanitized[key] = value;
	}
	return sanitized;
}

/**
 * 解析外部 Kanban CLI 可执行入口（严格遵守外部 local producer 边界）：
 * 1) 优先 `KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH`；
 * 2) 次选主仓库已打包 `dist/cli.js`（配合通过 Node>=22 与 native ABI 校验的 Node 路径）；
 * 3) 再退回 `PATH` 中的 `kanban`；
 * 不可用时 fail-closed 返回 `{ ok: false, reason }`，绝不抛出未捕获异常。
 */
export function resolveKanbanCliInvocation(options: {
	canonicalRepositoryPath: string;
	preferredNodeExecutablePath?: string | null;
	env?: NodeJS.ProcessEnv;
	deps?: KanbanCliResolutionDeps;
}): KanbanCliResolutionResult {
	const env = options.env ?? process.env;
	const canonicalRepoPath = resolve(options.canonicalRepositoryPath);
	const isExecutableFile = options.deps?.isExecutableFile ?? defaultIsExecutableFile;
	const fileExists = options.deps?.fileExists ?? defaultFileExists;
	const diagnostics: string[] = [];

	// 1. 优先 KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH
	const runtimeBoundPath = env.KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH?.trim();
	if (runtimeBoundPath) {
		const resolvedBoundPath = resolve(runtimeBoundPath);
		if (isExecutableFile(resolvedBoundPath)) {
			return {
				ok: true,
				spec: {
					command: resolvedBoundPath,
					prefixArgs: [],
					source: "runtime_bound_env",
				},
			};
		}
		diagnostics.push(`KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH 指向文件不存在或不可执行（${resolvedBoundPath}）`);
	} else {
		diagnostics.push("未设置 KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH");
	}

	// 2. 次选主仓库已打包 dist/cli.js + 已验证 Node 22 路径
	const distCliPath = join(canonicalRepoPath, "dist", "cli.js");
	if (fileExists(distCliPath)) {
		const currentExecPath = options.deps?.currentExecPath ?? process.execPath;
		const currentNodeVersion = options.deps?.currentNodeVersion ?? process.versions.node;
		const probeCurrent = options.deps?.probeCurrentNodeCompatibility ?? (() => probeNativeRuntimeAbiCompatibility());
		const probeExternal =
			options.deps?.probeExternalNode ??
			((nodePath: string, repoRoot: string, targetEnv: NodeJS.ProcessEnv) =>
				probeExternalNodeExecutableAbi(nodePath, repoRoot, targetEnv));
		const discoverNode22 =
			options.deps?.discoverNode22Paths ??
			((targetEnv: NodeJS.ProcessEnv) => discoverPreferredNode22ExecutablePaths(targetEnv));

		const candidateNodePaths: string[] = [];
		const addCandidateNode = (rawPath: string | null | undefined): void => {
			const trimmed = rawPath?.trim();
			if (!trimmed) return;
			const resolvedNode = resolve(trimmed);
			if (!candidateNodePaths.includes(resolvedNode)) {
				candidateNodePaths.push(resolvedNode);
			}
		};

		addCandidateNode(options.preferredNodeExecutablePath);
		addCandidateNode(currentExecPath);
		for (const discovered of discoverNode22(env)) {
			addCandidateNode(discovered);
		}

		let verifiedNodePath: string | null = null;
		const nodeFailureReasons: string[] = [];
		const resolvedCurrentExec = resolve(currentExecPath);

		for (const candidate of candidateNodePaths) {
			if (!isExecutableFile(candidate)) {
				nodeFailureReasons.push(`${candidate} 不存在或不可执行`);
				continue;
			}
			if (candidate === resolvedCurrentExec) {
				const major = parseNodeMajorVersion(currentNodeVersion);
				if (major !== null && major >= MINIMUM_SUPPORTED_NODE_MAJOR) {
					const currentProbe = probeCurrent();
					if (currentProbe.compatible) {
						verifiedNodePath = candidate;
						break;
					}
					nodeFailureReasons.push(`${candidate}: ${currentProbe.failureReason ?? "native ABI 不兼容"}`);
					continue;
				}
				nodeFailureReasons.push(
					`${candidate}: 当前 Node 版本 ${currentNodeVersion} 低于 Node ${MINIMUM_SUPPORTED_NODE_MAJOR}`,
				);
				continue;
			}
			const externalProbe = probeExternal(candidate, canonicalRepoPath, env);
			if (externalProbe.compatible) {
				verifiedNodePath = candidate;
				break;
			}
			nodeFailureReasons.push(`${candidate}: ${externalProbe.failureReason ?? "Node>=22/ABI 探测失败"}`);
		}

		if (verifiedNodePath) {
			return {
				ok: true,
				spec: {
					command: verifiedNodePath,
					prefixArgs: [distCliPath],
					source: "canonical_repo_dist_cli",
				},
			};
		}
		diagnostics.push(
			`存在主仓库 dist/cli.js（${distCliPath}），但未找到通过 Node>=22 与 native ABI 校验的 Node 可执行文件（${nodeFailureReasons.join("；") || "无候选"}）`,
		);
	} else {
		diagnostics.push(`主仓库未打包 dist/cli.js（${distCliPath}）`);
	}

	// 3. 退回 PATH 中的 kanban
	const pathKanban = resolveKanbanFromPathEnv(env, isExecutableFile);
	if (pathKanban) {
		return {
			ok: true,
			spec: {
				command: pathKanban,
				prefixArgs: [],
				source: "path_kanban",
			},
		};
	}
	diagnostics.push("PATH 中未找到可执行的 kanban 命令");

	return {
		ok: false,
		reason: truncateSummary(`无法解析可用的 Kanban CLI 可执行路径：${diagnostics.join("；")}`),
	};
}

export async function defaultKanbanCliCommandRunner(
	input: KanbanCliCommandExecutionInput,
): Promise<KanbanCliCommandExecutionOutput> {
	return new Promise<KanbanCliCommandExecutionOutput>((resolvePromise) => {
		let stdout = "";
		let stderr = "";
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let outputOverflowError: string | null = null;
		let timedOut = false;
		let settled = false;
		let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

		const finish = (output: KanbanCliCommandExecutionOutput): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutTimer);
			if (killEscalationTimer) clearTimeout(killEscalationTimer);
			resolvePromise(output);
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(input.command, input.args, {
				cwd: input.cwd,
				env: input.env,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolvePromise({
				exitCode: null,
				signal: null,
				stdout: "",
				stderr: "",
				timedOut: false,
				spawnError: error instanceof Error ? error.message : String(error),
			});
			return;
		}

		const terminateChild = (): void => {
			try {
				child.kill("SIGTERM");
			} catch {
				// 忽略进程已退出的竞态
			}
			if (!killEscalationTimer) {
				killEscalationTimer = setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {
						// 忽略进程已退出的竞态
					}
				}, 3_000);
			}
		};

		const timeoutTimer = setTimeout(
			() => {
				timedOut = true;
				terminateChild();
			},
			Math.max(1_000, input.timeoutMs),
		);

		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			if (outputOverflowError) return;
			const chunkBytes = Buffer.byteLength(chunk, "utf8");
			if (stdoutBytes + chunkBytes > MAX_CLI_STDOUT_BYTES) {
				outputOverflowError = `Kanban CLI stdout 超出安全上限（>${MAX_CLI_STDOUT_BYTES} 字节）`;
				terminateChild();
				return;
			}
			stdoutBytes += chunkBytes;
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			if (stderrBytes >= MAX_CLI_STDERR_BYTES) return;
			const remaining = MAX_CLI_STDERR_BYTES - stderrBytes;
			const slice = Buffer.byteLength(chunk, "utf8") <= remaining ? chunk : chunk.slice(0, remaining);
			stderrBytes += Buffer.byteLength(slice, "utf8");
			stderr += slice;
		});
		child.on("error", (error: Error) => {
			finish({
				exitCode: null,
				signal: null,
				stdout,
				stderr,
				timedOut,
				spawnError: outputOverflowError ?? error.message,
			});
		});
		child.on("close", (code, signal) => {
			finish({
				exitCode: code,
				signal,
				stdout,
				stderr,
				timedOut,
				spawnError: outputOverflowError,
			});
		});
	});
}
