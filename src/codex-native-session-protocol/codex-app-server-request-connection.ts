import { spawn } from "node:child_process";

import { z } from "zod";

import {
	buildCodexConversationStorageEnvironment,
	isManagedCodexConversationStorageHome,
	resolveManagedCodexNativeConfigurationArguments,
	resolveMigratedCodexConversationHome,
	withCodexConversationStorageOperationLock,
} from "../codex-conversation-storage/codex-conversation-storage-home";
import { resolvePreferredCodexBinary } from "../codex-conversation-storage/resolve-preferred-codex-binary";

import { createCodexAppServerLfDelimitedUtf8ResponseDecoder } from "./codex-app-server-lf-delimited-utf8-response-decoder";
import type { CodexAppServerRequestPort } from "./codex-native-conversation-history";

const responseSchema = z.object({
	id: z.number(),
	result: z.unknown().optional(),
	error: z.object({ message: z.string() }).optional(),
});

export async function withCodexAppServerRequestConnection<T>(
	input: {
		workingDirectory: string;
		binary?: string;
		environment?: NodeJS.ProcessEnv;
		argumentsBeforeSubcommand?: string[];
		codexConversationStorageHomeDirectoryPath?: string;
		codexSqliteHomeDirectoryPath?: string;
		codexConversationStorageNativeSessionId?: string;
		experimentalApi?: boolean;
		onNotification?: (method: string, params: unknown) => void;
		onConnectionClosed?: () => void;
		signal?: AbortSignal;
		resolvePreferredBinary?: boolean;
	},
	operation: (connection: CodexAppServerRequestPort) => Promise<T>,
): Promise<T> {
	const home = input.codexConversationStorageHomeDirectoryPath;
	const nativeSessionId = input.codexConversationStorageNativeSessionId;
	if (home && nativeSessionId)
		return withCodexConversationStorageOperationLock(home, nativeSessionId, async () =>
			withCodexAppServerRequestConnection(
				{
					...input,
					codexConversationStorageHomeDirectoryPath: await resolveMigratedCodexConversationHome(
						home,
						nativeSessionId,
					),
					codexConversationStorageNativeSessionId: undefined,
				},
				operation,
			),
		);
	// 只管理本次操作的 stdio 子进程，不连接或停止共享 daemon。
	const sqliteHome = input.codexSqliteHomeDirectoryPath ?? home;
	const callerEnvironment = input.environment ?? process.env;
	const environment = {
		...callerEnvironment,
		...(home ? buildCodexConversationStorageEnvironment(home) : {}),
		...(sqliteHome ? { CODEX_SQLITE_HOME: sqliteHome } : {}),
	};
	const explicitArguments = input.argumentsBeforeSubcommand ?? [];
	const nativeConfigurationArguments = await resolveManagedCodexNativeConfigurationArguments(home, explicitArguments);
	// 非受管目录（如跨实例传输的临时 stagingHome）不含 packages/app-server-daemon；
	// 解析二进制时保持调用方原环境，避免同一核验内左右两端落到不同版本。
	const binaryResolutionEnvironment =
		home && isManagedCodexConversationStorageHome(home)
			? { ...callerEnvironment, CODEX_HOME: home }
			: callerEnvironment;
	const requestedBinary = input.binary ?? "codex";
	const binary =
		input.resolvePreferredBinary === false
			? requestedBinary
			: await resolvePreferredCodexBinary({
					binary: requestedBinary,
					environment: binaryResolutionEnvironment,
					cwd: input.workingDirectory,
				});
	const nativeLaunchArguments = [
		...nativeConfigurationArguments.slice(0, -2),
		...explicitArguments,
		...(sqliteHome ? ["-c", `sqlite_home=${JSON.stringify(sqliteHome)}`] : []),
		"app-server",
		"--stdio",
	];
	input.signal?.throwIfAborted();
	const child = spawn(binary, nativeLaunchArguments, {
		cwd: input.workingDirectory,
		env: environment,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	const pending = new Map<
		number,
		{ method: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
	>();
	let sequence = 0;
	let closed = false;
	const rejectPending = (error: Error) => {
		if (closed) return;
		closed = true;
		for (const entry of pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		pending.clear();
		try {
			input.onConnectionClosed?.();
		} catch {
			/* 观察回调不能阻止连接回收。 */
		}
	};
	const abort = () => rejectPending(new Error("Codex 原生操作已取消。"));
	input.signal?.addEventListener("abort", abort, { once: true });
	let processClosed = false;
	const processClose = new Promise<void>((resolveClose) =>
		child.once("close", (code, signal) => {
			processClosed = true;
			// close 晚于 stdout end；先消费完整尾帧，再拒绝确实未返回的请求。
			rejectPending(new Error(`Codex app-server 在操作完成前退出（code=${code}，signal=${signal}）。`));
			resolveClose();
		}),
	);
	child.stdin.on("error", rejectPending);
	child.once("error", (error) => rejectPending(error));
	// 持续排空，避免 stderr 管道反压；不把可能含配置细节的原始输出写日志。
	child.stderr.resume();
	const rejectInvalidResponseFrame = (frame: string) => {
		const methods = [...new Set([...pending.values()].map((entry) => entry.method))].join(", ");
		// JSON.parse 的异常可能摘录原始会话正文；只返回方法名和字节数。
		rejectPending(new Error(`Codex 原生响应协议错误（${Buffer.byteLength(frame)} 字节；等待：${methods}）。`));
	};
	const responseDecoder = createCodexAppServerLfDelimitedUtf8ResponseDecoder((line) => {
		if (closed || !line.trim()) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			rejectInvalidResponseFrame(line);
			return;
		}
		if (typeof parsed !== "object" || parsed === null) return;
		if (input.onNotification && "method" in parsed && typeof parsed.method === "string") {
			if ("id" in parsed) {
				rejectPending(new Error("只读查卡拒绝原生交互请求。"));
				child.kill();
			} else input.onNotification(parsed.method, "params" in parsed ? parsed.params : undefined);
			return;
		}
		if (!("id" in parsed) || typeof parsed.id !== "number") return;
		const entry = pending.get(parsed.id);
		if (!entry) return;
		const response = responseSchema.safeParse(parsed);
		if (!response.success || Object.hasOwn(parsed, "result") === Object.hasOwn(parsed, "error")) {
			rejectInvalidResponseFrame(line);
			return;
		}
		pending.delete(response.data.id);
		clearTimeout(entry.timer);
		if (response.data.error) entry.reject(new Error(`Codex 原生请求失败：${response.data.error.message}`));
		else entry.resolve(response.data.result);
	});
	const acceptStdoutBytes = (bytes: Buffer) => {
		if (!closed) responseDecoder.write(bytes);
	};
	const acceptStdoutEnd = () => {
		if (!closed) responseDecoder.end();
	};
	child.stdout.on("data", acceptStdoutBytes);
	child.stdout.once("end", acceptStdoutEnd);
	child.stdout.on("error", rejectPending);
	const connection: CodexAppServerRequestPort = {
		request: (method, parameters) =>
			new Promise((resolveRequest, rejectRequest) => {
				if (closed) {
					rejectRequest(new Error("Codex 原生请求连接已关闭。"));
					return;
				}
				const id = ++sequence;
				const timer = setTimeout(() => {
					pending.delete(id);
					rejectRequest(new Error(`Codex 原生请求超时：${method}`));
				}, 20_000);
				pending.set(id, { method, resolve: resolveRequest, reject: rejectRequest, timer });
				child.stdin.write(`${JSON.stringify({ id, method, params: parameters })}\n`, (error) => {
					if (error) {
						clearTimeout(timer);
						pending.delete(id);
						rejectRequest(error);
					}
				});
			}),
	};
	try {
		await connection.request("initialize", {
			clientInfo: { name: "kanban_native_session_protocol", version: "1" },
			...(input.experimentalApi ? { capabilities: { experimentalApi: true } } : {}),
		});
		child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
		return await operation(connection);
	} finally {
		input.signal?.removeEventListener("abort", abort);
		rejectPending(new Error("Codex 原生操作已结束。"));
		child.stdout.off("data", acceptStdoutBytes);
		child.stdout.off("end", acceptStdoutEnd);
		child.stdout.resume();
		if (!processClosed) {
			const escalation = setTimeout(() => child.kill("SIGKILL"), 2_000);
			child.kill("SIGTERM");
			await processClose;
			clearTimeout(escalation);
		}
		child.stdout.off("error", rejectPending);
	}
}

export { withRunningCodexAppServerControlSocketConnection } from "./codex-app-server-control-socket-request-connection";
