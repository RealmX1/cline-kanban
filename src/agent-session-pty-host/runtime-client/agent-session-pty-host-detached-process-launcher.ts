// 以 detached + `--daemonize` 拉起当前 build 的 agent session PTY host，并等到它的 socket 可连接。
//
// `--daemonize` 让 host 再 spawn 一次自己后退出，真正的 host 因此被 launchd/init 收养（ppid=1），
// 不在 runtime 的进程树里：runtime 被 kill -9、dev 工具按进程树整棵 kill 时都碰不到它。

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import type { AgentSessionPtyHostLaunchCommand } from "./agent-session-pty-host-build-identity-and-launch-command";
import { AgentSessionPtyHostUnreachableError } from "./agent-session-pty-host-controller-connection";

const AGENT_SESSION_PTY_HOST_SOCKET_READINESS_POLL_INTERVAL_MS = 50;
const AGENT_SESSION_PTY_HOST_SOCKET_READINESS_DEADLINE_MS = 10_000;

export interface AgentSessionPtyHostDetachedLaunchRequest {
	launchCommand: AgentSessionPtyHostLaunchCommand;
	socketPath: string;
	hostBuildIdentity: string;
	hostLogFilePath: string;
	hostWorkingDirectoryPath: string;
	// 仅测试用：缩短空闲自退时长。
	idleExitAfterMilliseconds?: number;
	readinessDeadlineMilliseconds?: number;
}

function isSocketAcceptingConnections(socketPath: string, deadlineMilliseconds: number): Promise<boolean> {
	return new Promise((resolve) => {
		const probe = createConnection(socketPath);
		const deadlineTimer = setTimeout(() => {
			probe.destroy();
			resolve(false);
		}, deadlineMilliseconds);
		probe.once("connect", () => {
			clearTimeout(deadlineTimer);
			probe.destroy();
			resolve(true);
		});
		probe.once("error", () => {
			clearTimeout(deadlineTimer);
			resolve(false);
		});
	});
}

// host 外层进程（`--daemonize` 的那一层）的 stdout/stderr 落到这里。最常见的启动失败——node-pty ABI 不匹配、
// 模块加载错误——都发生在外层的模块顶层，此前 stdio 是 ignore，失败原因永远看不到。单独成文件而不混进
// host 日志：host 日志是 JSONL，这里是原始文本。由运行时的外部日志单点轮转一并管理。
export function resolveAgentSessionPtyHostLauncherStderrLogFilePath(hostLogFilePath: string): string {
	return `${hostLogFilePath.replace(/\.log$/u, "")}-launcher-stderr.log`;
}

function openAgentSessionPtyHostLauncherStderrLog(request: AgentSessionPtyHostDetachedLaunchRequest): number | null {
	let fileDescriptor: number | null = null;
	try {
		const launcherStderrLogFilePath = resolveAgentSessionPtyHostLauncherStderrLogFilePath(request.hostLogFilePath);
		mkdirSync(dirname(launcherStderrLogFilePath), { recursive: true, mode: 0o700 });
		fileDescriptor = openSync(launcherStderrLogFilePath, "a", 0o600);
		writeSync(
			fileDescriptor,
			`${new Date().toISOString()} [kanban] launching agent session pty host build=${request.hostBuildIdentity} socket=${request.socketPath}\n`,
		);
		return fileDescriptor;
	} catch {
		// 打开成功、写启动行失败（例如磁盘满）时要把 fd 关掉，否则反复重试启动会在磁盘故障上再叠加 fd 耗尽。
		if (fileDescriptor !== null) {
			try {
				closeSync(fileDescriptor);
			} catch {
				// 关闭失败也只能放弃。
			}
		}
		// 日志打不开不影响启动本身，退回原来的 ignore。
		return null;
	}
}

export async function launchDetachedAgentSessionPtyHostAndWaitUntilSocketAcceptsConnections(
	request: AgentSessionPtyHostDetachedLaunchRequest,
): Promise<void> {
	const hostArguments = [
		...request.launchCommand.leadingArguments,
		"--daemonize",
		"--socket-path",
		request.socketPath,
		"--host-build-identity",
		request.hostBuildIdentity,
		"--host-log-file-path",
		request.hostLogFilePath,
		...(request.idleExitAfterMilliseconds !== undefined
			? ["--idle-exit-after-ms", String(request.idleExitAfterMilliseconds)]
			: []),
	];
	// 全新 HOME 下 runtime home 此刻可能还不存在；cwd 不存在时 spawn 只会异步报 ENOENT。
	mkdirSync(request.hostWorkingDirectoryPath, { recursive: true });
	let launcherSpawnError: Error | null = null;
	const launcherStderrLogFileDescriptor = openAgentSessionPtyHostLauncherStderrLog(request);
	let launcherProcess: ReturnType<typeof spawn>;
	try {
		launcherProcess = spawn(request.launchCommand.executablePath, hostArguments, {
			cwd: request.hostWorkingDirectoryPath,
			detached: true,
			stdio:
				launcherStderrLogFileDescriptor === null
					? "ignore"
					: ["ignore", launcherStderrLogFileDescriptor, launcherStderrLogFileDescriptor],
		});
	} finally {
		// 子进程已持有自己那份 fd；父进程这一份立即关掉，免得每次拉起 host 漏一个 fd。
		if (launcherStderrLogFileDescriptor !== null) {
			try {
				closeSync(launcherStderrLogFileDescriptor);
			} catch {
				// 已经关闭，忽略。
			}
		}
	}
	// 没有 error 监听时 spawn 失败会变成未捕获异常；记下来，让等待立刻带着真实原因失败，而不是空等到超时。
	launcherProcess.once("error", (error) => {
		launcherSpawnError = error;
	});
	launcherProcess.unref();
	const deadlineEpochMs =
		Date.now() + (request.readinessDeadlineMilliseconds ?? AGENT_SESSION_PTY_HOST_SOCKET_READINESS_DEADLINE_MS);
	while (Date.now() < deadlineEpochMs) {
		if (launcherSpawnError !== null) {
			// 宿主进程没创建出来，socket 上没有 host。标成无人监听，恢复预算才会走进程内回退，
			// 而不是把这次明确的启动失败当成可能藏着会话的归属未知。
			throw new AgentSessionPtyHostUnreachableError(
				`could not launch agent session pty host: ${(launcherSpawnError as Error).message}`,
				true,
			);
		}
		if (
			await isSocketAcceptingConnections(
				request.socketPath,
				Math.min(500, Math.max(1, deadlineEpochMs - Date.now())),
			)
		) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, AGENT_SESSION_PTY_HOST_SOCKET_READINESS_POLL_INTERVAL_MS));
	}
	throw new Error(
		`agent session pty host did not start listening on ${request.socketPath} within ${AGENT_SESSION_PTY_HOST_SOCKET_READINESS_DEADLINE_MS}ms (see ${request.hostLogFilePath} and ${resolveAgentSessionPtyHostLauncherStderrLogFilePath(request.hostLogFilePath)})`,
	);
}
