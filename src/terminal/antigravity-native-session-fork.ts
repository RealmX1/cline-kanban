// 通过短期 `agy acp --stdio` 子进程执行 Antigravity 原生 `session/fork`，在 PTY 启动前创建并校验独立子会话。
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import treeKill from "tree-kill";
import {
	buildAntigravityConversationDatabasePath,
	buildAntigravityNativeTranscriptPath,
	getAntigravityUserHomeDirectoryPath,
} from "../agent-session-history/antigravity-native-transcript";
import { buildWindowsCmdArgsArray, resolveWindowsComSpec, shouldUseWindowsCmdLaunch } from "../core/windows-cmd-launch";
import { isAntigravityConversationId } from "./antigravity-terminal-status";
import { KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START } from "./kanban-task-agent-session-work-unit-identity-environment";
import { NonRetryableAgentSessionLaunchPreparationError } from "./non-retryable-agent-session-launch-preparation-error";

const DEFAULT_ANTIGRAVITY_NATIVE_FORK_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_500;
const CANCELLATION_POLL_INTERVAL_MS = 150;
const MAX_CAPTURED_STDERR_CHARS = 4_096;

const ANTIGRAVITY_HOST_SESSION_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB = [
	"ANTIGRAVITY_AGENT",
	"ANTIGRAVITY_AGENTAPI_EXE",
	"ANTIGRAVITY_APP_DATA_DIR",
	"ANTIGRAVITY_CONVERSATION_ID",
	"ANTIGRAVITY_CSRF_TOKEN",
	"ANTIGRAVITY_LS_ADDRESS",
	"ANTIGRAVITY_LS_VERSION",
	"ANTIGRAVITY_PROJECT_ID",
	"ANTIGRAVITY_ROOT_CONVERSATION_ID",
	"ANTIGRAVITY_SOURCE_METADATA",
	"ANTIGRAVITY_TRAJECTORY_ID",
] as const;

export interface ForkAntigravityNativeConversationSessionInput {
	binary?: string;
	sourceNativeSessionId: string;
	cwd: string;
	homeDirectoryPath?: string;
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
	shutdownGraceMs?: number;
	// 在 `initialize` 能力核验通过后、真正发出会写盘的 `session/fork` 之前执行（校验资格并持久化启动已开始标记）。
	beforeNativeForkSideEffect?: () => Promise<void>;
	isCancelled?: () => boolean;
}

export interface ForkAntigravityNativeConversationSessionResult {
	childNativeSessionId: string;
	childTranscriptPath: string;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function resolveHomeDirectory(input: { homeDirectoryPath?: string; env?: Record<string, string | undefined> }): string {
	const explicitHome = input.homeDirectoryPath?.trim();
	if (explicitHome) return explicitHome;
	const envHome = process.platform === "win32" ? input.env?.USERPROFILE : input.env?.HOME;
	if (envHome?.trim()) return envHome.trim();
	return getAntigravityUserHomeDirectoryPath();
}

export function buildIsolatedAntigravityAcpForkEnvironment(
	homeDirectoryPath: string,
	environmentOverrides?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
	const merged: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) merged[key] = value;
	}
	if (environmentOverrides) {
		for (const [key, value] of Object.entries(environmentOverrides)) {
			if (value === undefined) delete merged[key];
			else merged[key] = value;
		}
	}
	for (const key of KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START) {
		delete merged[key];
	}
	for (const key of ANTIGRAVITY_HOST_SESSION_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB) {
		delete merged[key];
	}
	for (const key of Object.keys(merged)) {
		if (key.startsWith("KANBAN_") || key.startsWith("CLINE_KANBAN_") || key.startsWith("ANTIGRAVITY_")) {
			delete merged[key];
		}
	}
	if (process.platform === "win32") merged.USERPROFILE = homeDirectoryPath;
	else merged.HOME = homeDirectoryPath;
	return merged;
}

async function isRegularFile(filePath: string): Promise<boolean> {
	try {
		const metadata = await stat(filePath);
		return metadata.isFile();
	} catch {
		return false;
	}
}

function formatStderrSuffix(stderrText: string): string {
	const trimmed = stderrText.trim();
	if (!trimmed) return "";
	const tail = trimmed.length > 400 ? trimmed.slice(-400) : trimmed;
	return ` (${tail})`;
}

// POSIX 下以独立进程组启动，停止时向整组发信号以清理 agy acp 派生的语言服务器等后代进程；
// Windows 下由 tree-kill 清理整棵进程树。
function signalAcpChildProcessTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
	const pid = typeof child.pid === "number" ? child.pid : 0;
	if (process.platform === "win32") {
		try {
			child.kill(signal);
		} catch {
			// 进程可能已退出。
		}
		if (pid > 0) {
			try {
				treeKill(pid, signal, () => {
					// 尽力清理进程树。
				});
			} catch {
				// 进程可能已退出。
			}
		}
		return;
	}
	try {
		child.kill(signal);
	} catch {
		// 进程可能已退出。
	}
	if (pid > 0) {
		try {
			process.kill(-pid, signal);
		} catch {
			// 进程组可能已退出（ESRCH）或无独立 pgid（EPERM）。
		}
	}
}

async function waitForChildProcessExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	return new Promise<boolean>((resolve) => {
		let settled = false;
		const finish = (exited: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.off("exit", onExit);
			child.off("close", onExit);
			resolve(exited);
		};
		const onExit = () => finish(true);
		const timer = setTimeout(() => finish(false), timeoutMs);
		child.once("exit", onExit);
		child.once("close", onExit);
	});
}

function isPosixProcessGroupAlive(pid: number): boolean {
	if (process.platform === "win32" || pid <= 0) return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		// EPERM 表示进程组仍存在但无权发信号；ESRCH 表示进程组已完全清空。
		return code === "EPERM";
	}
}

async function waitForPosixProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
	if (!isPosixProcessGroupAlive(pid)) return true;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		if (!isPosixProcessGroupAlive(pid)) return true;
	}
	return !isPosixProcessGroupAlive(pid);
}

async function terminateAcpChildProcessCleanly(
	child: ChildProcessWithoutNullStreams,
	shutdownGraceMs: number,
	isAlreadyTerminated: () => boolean,
): Promise<void> {
	const pid = typeof child.pid === "number" ? child.pid : 0;
	if (pid <= 0) return;
	if (!isAlreadyTerminated()) {
		try {
			child.stdin.end();
		} catch {
			// stdin 可能已提前关闭。
		}
		if (!isAlreadyTerminated()) {
			await waitForChildProcessExit(child, shutdownGraceMs);
		}
	}
	// 根进程即使已正常或按 SIGTERM 退出，独立进程组里仍可能有未退出的派生进程（如 language server）。
	const rootStillRunning = !isAlreadyTerminated();
	const groupStillRunning = process.platform !== "win32" && isPosixProcessGroupAlive(pid);
	if (!rootStillRunning && !groupStillRunning) return;
	signalAcpChildProcessTree(child, "SIGTERM");
	const exitedAfterTerm =
		(isAlreadyTerminated() || (await waitForChildProcessExit(child, shutdownGraceMs))) &&
		(process.platform === "win32" || (await waitForPosixProcessGroupExit(pid, shutdownGraceMs)));
	if (exitedAfterTerm) return;
	signalAcpChildProcessTree(child, "SIGKILL");
	if (!isAlreadyTerminated()) await waitForChildProcessExit(child, shutdownGraceMs);
	if (process.platform !== "win32") await waitForPosixProcessGroupExit(pid, shutdownGraceMs);
}

interface PendingRpcRequest {
	resolve: (result: Record<string, unknown>) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export async function forkAntigravityNativeConversationSession(
	input: ForkAntigravityNativeConversationSessionInput,
): Promise<ForkAntigravityNativeConversationSessionResult> {
	const throwIfCancelled = () => {
		if (input.isCancelled?.()) {
			throw new Error("Antigravity 原生复刻已取消。");
		}
	};
	throwIfCancelled();
	const sourceNativeSessionId = input.sourceNativeSessionId.trim();
	if (!isAntigravityConversationId(sourceNativeSessionId)) {
		throw new NonRetryableAgentSessionLaunchPreparationError("无法复刻 Antigravity 会话：来源原生会话 ID 无效。");
	}
	const homeDirectoryPath = resolveHomeDirectory({
		homeDirectoryPath: input.homeDirectoryPath,
		env: input.env,
	});
	const sourceDatabasePath = buildAntigravityConversationDatabasePath(homeDirectoryPath, sourceNativeSessionId);
	if (!sourceDatabasePath || !(await isRegularFile(sourceDatabasePath))) {
		throw new NonRetryableAgentSessionLaunchPreparationError(
			"无法复刻 Antigravity 会话：本地不存在来源会话数据库，无法执行原生 fork。",
		);
	}
	throwIfCancelled();

	const timeoutMs = Math.max(100, input.timeoutMs ?? DEFAULT_ANTIGRAVITY_NATIVE_FORK_TIMEOUT_MS);
	const shutdownGraceMs = Math.max(50, input.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
	const deadlineEpochMs = Date.now() + timeoutMs;
	const binary = input.binary?.trim() || "agy";
	const childEnv = buildIsolatedAntigravityAcpForkEnvironment(homeDirectoryPath, input.env);
	const acpArgs = [
		"acp",
		"--stdio",
		"--disable-telemetry",
		"--gemini-dir",
		join(homeDirectoryPath, ".gemini"),
		"--app-data-dir",
		"antigravity-cli",
	];
	const useWindowsCmdLaunch = shouldUseWindowsCmdLaunch(binary, process.platform, childEnv);
	const spawnCommand = useWindowsCmdLaunch ? resolveWindowsComSpec(childEnv) : binary;
	const spawnArgs = useWindowsCmdLaunch ? buildWindowsCmdArgsArray(binary, acpArgs) : acpArgs;
	const child = spawn(spawnCommand, spawnArgs, {
		cwd: input.cwd,
		env: childEnv,
		stdio: ["pipe", "pipe", "pipe"],
		detached: process.platform !== "win32",
		...(useWindowsCmdLaunch ? { windowsVerbatimArguments: true } : {}),
	});

	let capturedStderr = "";
	let stdoutLineBuffer = "";
	let nextRequestId = 1;
	let childTerminatedError: Error | null = null;
	let childHasExited = false;
	let observedExitCode: number | null = null;
	let observedExitSignal: NodeJS.Signals | null = null;
	const pendingRequests = new Map<number, PendingRpcRequest>();

	const rejectAllPending = (error: Error) => {
		if (!childTerminatedError) childTerminatedError = error;
		for (const [id, pending] of pendingRequests.entries()) {
			pendingRequests.delete(id);
			clearTimeout(pending.timer);
			pending.reject(error);
		}
	};

	const processStdoutLine = (rawLine: string) => {
		const line = rawLine.trim();
		if (!line) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		const message = asPlainRecord(parsed);
		if (!message || typeof message.id !== "number") return;
		// 忽略服务端发来的双向 JSON-RPC 请求（带 method），只消费含 result 或 error 的响应。
		if (typeof message.method === "string") return;
		if (!Object.hasOwn(message, "result") && !Object.hasOwn(message, "error")) return;
		const pending = pendingRequests.get(message.id);
		if (!pending) return;
		pendingRequests.delete(message.id);
		clearTimeout(pending.timer);
		const rpcError = asPlainRecord(message.error);
		if (rpcError) {
			const errorMessage =
				typeof rpcError.message === "string" && rpcError.message.trim()
					? rpcError.message.trim()
					: JSON.stringify(rpcError);
			pending.reject(new Error(`Antigravity ACP 返回错误：${errorMessage}`));
			return;
		}
		pending.resolve(asPlainRecord(message.result) ?? {});
	};

	child.stdin.on("error", () => {
		// 子进程提前退出时的 EPIPE 由 close/error 处理器统一收口。
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		capturedStderr += chunk;
		if (capturedStderr.length > MAX_CAPTURED_STDERR_CHARS) {
			capturedStderr = capturedStderr.slice(-MAX_CAPTURED_STDERR_CHARS);
		}
	});
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		stdoutLineBuffer += chunk;
		while (true) {
			const newlineIndex = stdoutLineBuffer.indexOf("\n");
			if (newlineIndex < 0) break;
			const line = stdoutLineBuffer.slice(0, newlineIndex);
			stdoutLineBuffer = stdoutLineBuffer.slice(newlineIndex + 1);
			processStdoutLine(line);
		}
	});
	child.stdout.on("end", () => {
		if (stdoutLineBuffer.trim()) {
			const trailing = stdoutLineBuffer;
			stdoutLineBuffer = "";
			processStdoutLine(trailing);
		}
	});
	child.once("error", (error) => {
		childHasExited = true;
		rejectAllPending(new Error(`无法启动 Antigravity ACP 执行原生复刻：${error.message}`));
	});
	child.once("exit", (code, signal) => {
		childHasExited = true;
		observedExitCode = code;
		observedExitSignal = signal;
	});
	// 等 stdio 完全关闭再拒掉残留请求，避免 exit 先于 stdout/stderr 排空触发时丢失真实响应或 stderr 尾部。
	child.once("close", (code, signal) => {
		childHasExited = true;
		const finalCode = observedExitCode ?? code;
		const finalSignal = observedExitSignal ?? signal;
		rejectAllPending(
			new Error(
				`Antigravity ACP 在复刻完成前退出 (code=${finalCode ?? "null"}, signal=${finalSignal ?? "null"})${formatStderrSuffix(capturedStderr)}`,
			),
		);
	});

	const cancellationPollTimer = input.isCancelled
		? setInterval(() => {
				if (input.isCancelled?.()) {
					rejectAllPending(new Error("Antigravity 原生复刻已取消。"));
				}
			}, CANCELLATION_POLL_INTERVAL_MS)
		: null;
	cancellationPollTimer?.unref?.();

	const sendRequest = (
		method: string,
		params: Record<string, unknown>,
		requestTimeoutOverrideMs?: number,
	): Promise<Record<string, unknown>> => {
		if (input.isCancelled?.()) return Promise.reject(new Error("Antigravity 原生复刻已取消。"));
		if (childTerminatedError) return Promise.reject(childTerminatedError);
		const remainingMs = deadlineEpochMs - Date.now();
		if (remainingMs <= 0) {
			return Promise.reject(
				new Error(`Antigravity 原生复刻超时（超过 ${timeoutMs}ms）${formatStderrSuffix(capturedStderr)}`),
			);
		}
		const effectiveTimeoutMs =
			requestTimeoutOverrideMs !== undefined ? Math.min(remainingMs, requestTimeoutOverrideMs) : remainingMs;
		const id = nextRequestId++;
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				pendingRequests.delete(id);
				reject(
					new Error(`Antigravity ACP ${method} 超时（超过 ${timeoutMs}ms）${formatStderrSuffix(capturedStderr)}`),
				);
			}, effectiveTimeoutMs);
			pendingRequests.set(id, { resolve, reject, timer });
			try {
				child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			} catch (error) {
				pendingRequests.delete(id);
				clearTimeout(timer);
				reject(
					new Error(
						`写入 Antigravity ACP ${method} 请求失败：${error instanceof Error ? error.message : String(error)}`,
					),
				);
			}
		});
	};

	let childNativeSessionId: string;
	try {
		const initializeResult = await sendRequest("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
		});
		const agentCapabilities =
			asPlainRecord(initializeResult.agentCapabilities) ?? asPlainRecord(initializeResult.agent_capabilities);
		const sessionCapabilities =
			asPlainRecord(agentCapabilities?.sessionCapabilities) ??
			asPlainRecord(agentCapabilities?.session_capabilities);
		const supportsFork =
			sessionCapabilities !== null &&
			sessionCapabilities.fork !== undefined &&
			sessionCapabilities.fork !== null &&
			sessionCapabilities.fork !== false;
		if (!supportsFork) {
			throw new NonRetryableAgentSessionLaunchPreparationError(
				"当前安装的 Antigravity (agy) 不支持原生 ACP session/fork，无法复刻会话。请升级 agy 或改用全新上下文。",
			);
		}
		const supportsClose =
			sessionCapabilities !== null &&
			sessionCapabilities.close !== undefined &&
			sessionCapabilities.close !== null &&
			sessionCapabilities.close !== false;

		throwIfCancelled();
		await input.beforeNativeForkSideEffect?.();
		throwIfCancelled();

		const forkResult = await sendRequest("session/fork", {
			sessionId: sourceNativeSessionId,
			cwd: input.cwd,
			mcpServers: [],
		});
		const rawChildId =
			typeof forkResult.sessionId === "string"
				? forkResult.sessionId.trim()
				: typeof forkResult.session_id === "string"
					? forkResult.session_id.trim()
					: "";
		if (!isAntigravityConversationId(rawChildId)) {
			throw new Error("Antigravity 原生复刻未返回有效的子会话 ID，无法安全启动复刻会话。");
		}
		if (rawChildId.toLowerCase() === sourceNativeSessionId.toLowerCase()) {
			throw new Error("Antigravity 原生复刻返回了与父会话相同的会话 ID，已取消启动以避免写入父会话。");
		}
		childNativeSessionId = rawChildId;
		if (supportsClose) {
			await sendRequest(
				"session/close",
				{ sessionId: childNativeSessionId },
				Math.min(DEFAULT_CLOSE_REQUEST_TIMEOUT_MS, Math.max(200, deadlineEpochMs - Date.now())),
			).catch(() => {
				// 随后会关闭并等待 agy acp 进程完全退出，释放所有句柄。
			});
		}
	} finally {
		if (cancellationPollTimer !== null) clearInterval(cancellationPollTimer);
		for (const [id, pending] of pendingRequests.entries()) {
			pendingRequests.delete(id);
			clearTimeout(pending.timer);
		}
		await terminateAcpChildProcessCleanly(
			child,
			shutdownGraceMs,
			() => childHasExited || child.exitCode !== null || child.signalCode !== null,
		);
	}

	const childDatabasePath = buildAntigravityConversationDatabasePath(homeDirectoryPath, childNativeSessionId);
	if (!childDatabasePath || !(await isRegularFile(childDatabasePath))) {
		throw new Error("Antigravity 原生复刻未生成独立的子会话数据库，已取消启动以避免写入父会话。");
	}
	const childTranscriptPath = buildAntigravityNativeTranscriptPath(homeDirectoryPath, childNativeSessionId);
	if (!childTranscriptPath) {
		throw new Error("Antigravity 原生复刻无法解析子会话转录路径。");
	}
	return { childNativeSessionId, childTranscriptPath };
}
