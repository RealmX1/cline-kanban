import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildAntigravityConversationDatabasePath,
	buildAntigravityNativeTranscriptPath,
} from "../../../src/agent-session-history/antigravity-native-transcript";
import {
	buildIsolatedAntigravityAcpForkEnvironment,
	forkAntigravityNativeConversationSession,
} from "../../../src/terminal/antigravity-native-session-fork";
import { NonRetryableAgentSessionLaunchPreparationError } from "../../../src/terminal/non-retryable-agent-session-launch-preparation-error";
import { nodeScriptHeader } from "../../utilities/node-script-header";

const PARENT_UUID = "11111111-2222-4333-8444-555555555555";
const CHILD_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface FakeAgyHarnessOptions {
	scenario:
		| "ok"
		| "snake_case_no_close"
		| "server_request_id_collision"
		| "no_fork_capability"
		| "same_id"
		| "invalid_id"
		| "missing_child_db"
		| "rpc_error"
		| "rpc_error_no_trailing_newline_and_exit"
		| "early_exit"
		| "ok_with_lingering_grandchild"
		| "hang_fork_ignore_sigterm_with_grandchild";
	childId?: string;
}

function createFakeAgyHarness(options: FakeAgyHarnessOptions) {
	const root = mkdtempSync(join(tmpdir(), "kanban-agy-acp-fork-test-"));
	tempDirs.push(root);
	const homeDir = join(root, "home");
	const cwd = join(root, "repo");
	const convDir = join(homeDir, ".gemini", "antigravity-cli", "conversations");
	mkdirSync(convDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(convDir, `${PARENT_UUID}.db`), "parent-sqlite-placeholder", "utf8");

	const logPath = join(root, "calls.json");
	const grandchildPidPath = join(root, "grandchild.pid");
	const fakeBinaryPath = join(root, "fake-agy");
	const childId = options.childId ?? CHILD_UUID;
	const script = `${nodeScriptHeader()}
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const scenario = ${JSON.stringify(options.scenario)};
const childId = ${JSON.stringify(childId)};
const logPath = ${JSON.stringify(logPath)};
const grandchildPidPath = ${JSON.stringify(grandchildPidPath)};
const convDir = ${JSON.stringify(convDir)};

const record = {
	argv: process.argv.slice(2),
	cwd: process.cwd(),
	envKeys: Object.keys(process.env).filter((key) =>
		key.startsWith("KANBAN_") ||
		key.startsWith("CLINE_KANBAN_") ||
		key.startsWith("ANTIGRAVITY_") ||
		key === "CLAUDE_CODE_SESSION_ID" ||
		key === "CODEX_THREAD_ID" ||
		key === "CURSOR_CONVERSATION_ID" ||
		key === "HOME"
	),
	envHome: process.env.HOME ?? null,
	requests: [],
};
const flushLog = () => fs.writeFileSync(logPath, JSON.stringify(record), "utf8");
flushLog();

if (scenario === "early_exit") {
	process.stderr.write("fatal startup failure\\n");
	process.exit(2);
} else {
	if (scenario === "hang_fork_ignore_sigterm_with_grandchild") {
		process.on("SIGTERM", () => {});
	}
	const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
	rl.on("line", (line) => {
		if (!line.trim()) return;
		const req = JSON.parse(line);
		record.requests.push(req);
		flushLog();
		if (req.method === "initialize") {
			if (scenario === "server_request_id_collision") {
				// 服务端先发出与客户端同 id 的双向请求，必须被忽略而不被误认成 initialize 成功响应。
				send({ jsonrpc: "2.0", id: req.id, method: "client/ping", params: {} });
			}
			if (scenario === "no_fork_capability") {
				send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
			} else if (scenario === "snake_case_no_close") {
				send({ jsonrpc: "2.0", id: req.id, result: { protocol_version: 1, agent_capabilities: { session_capabilities: { fork: {} } } } });
			} else {
				send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } } } });
			}
			return;
		}
		if (req.method === "session/fork") {
			if (scenario === "hang_fork_ignore_sigterm_with_grandchild") {
				const grandchild = childProcess.spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
					stdio: "ignore",
				});
				fs.writeFileSync(grandchildPidPath, String(grandchild.pid), "utf8");
				return;
			}
			if (scenario === "server_request_id_collision") {
				send({ jsonrpc: "2.0", id: req.id, method: "session/update", params: { status: "copying" } });
			}
			if (scenario === "rpc_error") {
				send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "source conversation locked" } });
				return;
			}
			if (scenario === "rpc_error_no_trailing_newline_and_exit") {
				process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32001, message: "trailing response without newline" } }));
				process.exit(1);
				return;
			}
			if (scenario === "same_id") {
				send({ jsonrpc: "2.0", id: req.id, result: { sessionId: req.params.sessionId } });
				return;
			}
			if (scenario === "invalid_id") {
				send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "not-a-valid-uuid" } });
				return;
			}
			if (scenario === "ok_with_lingering_grandchild") {
				const grandchild = childProcess.spawn(
					process.execPath,
					["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
					{ stdio: "ignore" },
				);
				fs.writeFileSync(grandchildPidPath, String(grandchild.pid), "utf8");
			}
			if (scenario !== "missing_child_db") {
				fs.writeFileSync(path.join(convDir, childId + ".db"), "child-sqlite-placeholder", "utf8");
			}
			if (scenario === "snake_case_no_close") {
				send({ jsonrpc: "2.0", id: req.id, result: { session_id: childId } });
			} else {
				send({ jsonrpc: "2.0", id: req.id, result: { sessionId: childId } });
			}
			return;
		}
		if (req.method === "session/close") {
			send({ jsonrpc: "2.0", id: req.id, result: {} });
		}
	});
	rl.on("close", () => {
		if (scenario !== "hang_fork_ignore_sigterm_with_grandchild") process.exit(0);
	});
}
`;
	writeFileSync(fakeBinaryPath, script, "utf8");
	chmodSync(fakeBinaryPath, 0o755);

	const readLog = () =>
		JSON.parse(readFileSync(logPath, "utf8")) as {
			argv: string[];
			cwd: string;
			envKeys: string[];
			envHome: string | null;
			requests: Array<{ id: number; method: string; params: Record<string, unknown> }>;
		};

	return { root, homeDir, cwd, convDir, grandchildPidPath, fakeBinaryPath, readLog };
}

describe("Antigravity 原生 ACP session/fork", () => {
	it("经 initialize -> session/fork -> session/close 创建独立子会话，并擦除宿主身份环境变量", async () => {
		const harness = createFakeAgyHarness({ scenario: "ok" });
		const order: string[] = [];
		const result = await forkAntigravityNativeConversationSession({
			binary: harness.fakeBinaryPath,
			sourceNativeSessionId: PARENT_UUID,
			cwd: harness.cwd,
			homeDirectoryPath: harness.homeDir,
			beforeNativeForkSideEffect: async () => {
				order.push("before_side_effect");
				expect(harness.readLog().requests.map((req) => req.method)).toEqual(["initialize"]);
				expect(existsSync(join(harness.convDir, `${CHILD_UUID}.db`))).toBe(false);
			},
			env: {
				KANBAN_TASK_ID: "host-task",
				KANBAN_TASK_CONVERSATION_SESSION_ID: "host-task",
				CLINE_KANBAN_TASK_ID: "host-task",
				ANTIGRAVITY_CONVERSATION_ID: PARENT_UUID,
				ANTIGRAVITY_AGENT: "1",
				ANTIGRAVITY_ROOT_CONVERSATION_ID: PARENT_UUID,
				ANTIGRAVITY_TRAJECTORY_ID: "traj-1",
				ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999",
				ANTIGRAVITY_CSRF_TOKEN: "secret-token",
				ANTIGRAVITY_SOURCE_METADATA: "meta",
				CLAUDE_CODE_SESSION_ID: "stale-claude",
				CODEX_THREAD_ID: "stale-codex",
				CURSOR_CONVERSATION_ID: "stale-cursor",
			},
		});

		expect(order).toEqual(["before_side_effect"]);
		expect(result).toEqual({
			childNativeSessionId: CHILD_UUID,
			childTranscriptPath: buildAntigravityNativeTranscriptPath(harness.homeDir, CHILD_UUID),
		});
		const log = harness.readLog();
		expect(log.argv).toEqual([
			"acp",
			"--stdio",
			"--disable-telemetry",
			"--gemini-dir",
			join(harness.homeDir, ".gemini"),
			"--app-data-dir",
			"antigravity-cli",
		]);
		expect(log.cwd).toBe(realpathSync(harness.cwd));
		expect(log.envHome).toBe(harness.homeDir);
		expect(log.envKeys).toEqual(["HOME"]);
		expect(log.requests.map((req) => req.method)).toEqual(["initialize", "session/fork", "session/close"]);
		expect(log.requests[1]?.params).toEqual({
			sessionId: PARENT_UUID,
			cwd: harness.cwd,
			mcpServers: [],
		});
		expect(log.requests[2]?.params).toEqual({ sessionId: CHILD_UUID });
	});

	it("忽略服务端同 id 双向请求，兼容 snake_case 并在缺 close 能力时跳过关闭", async () => {
		const collisionHarness = createFakeAgyHarness({ scenario: "server_request_id_collision" });
		const collisionResult = await forkAntigravityNativeConversationSession({
			binary: collisionHarness.fakeBinaryPath,
			sourceNativeSessionId: PARENT_UUID,
			cwd: collisionHarness.cwd,
			homeDirectoryPath: collisionHarness.homeDir,
		});
		expect(collisionResult.childNativeSessionId).toBe(CHILD_UUID);

		const snakeHarness = createFakeAgyHarness({ scenario: "snake_case_no_close" });
		const snakeResult = await forkAntigravityNativeConversationSession({
			binary: snakeHarness.fakeBinaryPath,
			sourceNativeSessionId: PARENT_UUID,
			cwd: snakeHarness.cwd,
			homeDirectoryPath: snakeHarness.homeDir,
		});
		expect(snakeResult.childNativeSessionId).toBe(CHILD_UUID);
		expect(snakeHarness.readLog().requests.map((req) => req.method)).toEqual(["initialize", "session/fork"]);
	});

	it("缺少 sessionCapabilities.fork 时以不可重试错误拒绝且不触发副作用钩子", async () => {
		const harness = createFakeAgyHarness({ scenario: "no_fork_capability" });
		let sideEffectHookCalled = false;
		const caught = await forkAntigravityNativeConversationSession({
			binary: harness.fakeBinaryPath,
			sourceNativeSessionId: PARENT_UUID,
			cwd: harness.cwd,
			homeDirectoryPath: harness.homeDir,
			beforeNativeForkSideEffect: async () => {
				sideEffectHookCalled = true;
			},
		}).catch((error: unknown) => error);
		expect(caught).toBeInstanceOf(NonRetryableAgentSessionLaunchPreparationError);
		expect((caught as Error).message).toMatch(/不支持原生 ACP session\/fork/);
		expect(sideEffectHookCalled).toBe(false);
		expect(harness.readLog().requests.map((req) => req.method)).toEqual(["initialize"]);
	});

	it("beforeNativeForkSideEffect 拒绝时绝不发送 session/fork 也不写子数据库", async () => {
		const harness = createFakeAgyHarness({ scenario: "ok" });
		await expect(
			forkAntigravityNativeConversationSession({
				binary: harness.fakeBinaryPath,
				sourceNativeSessionId: PARENT_UUID,
				cwd: harness.cwd,
				homeDirectoryPath: harness.homeDir,
				beforeNativeForkSideEffect: async () => {
					throw new Error("主会话绑定已变化");
				},
			}),
		).rejects.toThrow("主会话绑定已变化");
		expect(harness.readLog().requests.map((req) => req.method)).toEqual(["initialize"]);
		expect(existsSync(join(harness.convDir, `${CHILD_UUID}.db`))).toBe(false);
	});

	it("返回与父会话相同 ID 时拒绝启动且不对父会话调用 session/close", async () => {
		const harness = createFakeAgyHarness({ scenario: "same_id" });
		await expect(
			forkAntigravityNativeConversationSession({
				binary: harness.fakeBinaryPath,
				sourceNativeSessionId: PARENT_UUID,
				cwd: harness.cwd,
				homeDirectoryPath: harness.homeDir,
			}),
		).rejects.toThrow(/与父会话相同的会话 ID/);
		expect(harness.readLog().requests.map((req) => req.method)).toEqual(["initialize", "session/fork"]);
	});

	it("返回非法 ID 或未生成独立子会话 .db 时拒绝启动", async () => {
		const invalidHarness = createFakeAgyHarness({ scenario: "invalid_id" });
		await expect(
			forkAntigravityNativeConversationSession({
				binary: invalidHarness.fakeBinaryPath,
				sourceNativeSessionId: PARENT_UUID,
				cwd: invalidHarness.cwd,
				homeDirectoryPath: invalidHarness.homeDir,
			}),
		).rejects.toThrow(/未返回有效的子会话 ID/);

		const missingDbHarness = createFakeAgyHarness({ scenario: "missing_child_db" });
		await expect(
			forkAntigravityNativeConversationSession({
				binary: missingDbHarness.fakeBinaryPath,
				sourceNativeSessionId: PARENT_UUID,
				cwd: missingDbHarness.cwd,
				homeDirectoryPath: missingDbHarness.homeDir,
			}),
		).rejects.toThrow(/未生成独立的子会话数据库/);
	});

	it("在启动前以不可重试错误校验来源会话 UUID 与本地 .db 存在性", async () => {
		const harness = createFakeAgyHarness({ scenario: "ok" });
		const invalidIdError = await forkAntigravityNativeConversationSession({
			binary: harness.fakeBinaryPath,
			sourceNativeSessionId: "not-a-uuid",
			cwd: harness.cwd,
			homeDirectoryPath: harness.homeDir,
		}).catch((error: unknown) => error);
		expect(invalidIdError).toBeInstanceOf(NonRetryableAgentSessionLaunchPreparationError);
		expect((invalidIdError as Error).message).toMatch(/来源原生会话 ID 无效/);

		const sourceDbPath = buildAntigravityConversationDatabasePath(harness.homeDir, PARENT_UUID);
		if (!sourceDbPath) throw new Error("expected db path");
		rmSync(sourceDbPath, { force: true });
		const missingDbError = await forkAntigravityNativeConversationSession({
			binary: harness.fakeBinaryPath,
			sourceNativeSessionId: PARENT_UUID,
			cwd: harness.cwd,
			homeDirectoryPath: harness.homeDir,
		}).catch((error: unknown) => error);
		expect(missingDbError).toBeInstanceOf(NonRetryableAgentSessionLaunchPreparationError);
		expect((missingDbError as Error).message).toMatch(/本地不存在来源会话数据库/);
	});

	it("透传 RPC 错误、无末尾换行退出响应、stderr 诊断、超时进程组强杀、取消中止与 ENOENT 即时报错", async () => {
		const rpcErrHarness = createFakeAgyHarness({ scenario: "rpc_error" });
		await expect(
			forkAntigravityNativeConversationSession({
				binary: rpcErrHarness.fakeBinaryPath,
				sourceNativeSessionId: PARENT_UUID,
				cwd: rpcErrHarness.cwd,
				homeDirectoryPath: rpcErrHarness.homeDir,
			}),
		).rejects.toThrow(/source conversation locked/);

		const trailingHarness = createFakeAgyHarness({ scenario: "rpc_error_no_trailing_newline_and_exit" });
		await expect(
			forkAntigravityNativeConversationSession({
				binary: trailingHarness.fakeBinaryPath,
				sourceNativeSessionId: PARENT_UUID,
				cwd: trailingHarness.cwd,
				homeDirectoryPath: trailingHarness.homeDir,
			}),
		).rejects.toThrow(/trailing response without newline/);

		const earlyExitHarness = createFakeAgyHarness({ scenario: "early_exit" });
		await expect(
			forkAntigravityNativeConversationSession({
				binary: earlyExitHarness.fakeBinaryPath,
				sourceNativeSessionId: PARENT_UUID,
				cwd: earlyExitHarness.cwd,
				homeDirectoryPath: earlyExitHarness.homeDir,
			}),
		).rejects.toThrow(/fatal startup failure/);

		// 在完成 initialize 之后于 session/fork 挂起并派生后代进程，确定性验证忽略 SIGTERM -> 升级 SIGKILL 清理整组进程
		const hangHarness = createFakeAgyHarness({ scenario: "hang_fork_ignore_sigterm_with_grandchild" });
		await expect(
			forkAntigravityNativeConversationSession({
				binary: hangHarness.fakeBinaryPath,
				sourceNativeSessionId: PARENT_UUID,
				cwd: hangHarness.cwd,
				homeDirectoryPath: hangHarness.homeDir,
				timeoutMs: 600,
				shutdownGraceMs: 120,
			}),
		).rejects.toThrow(/超时/);
		if (process.platform !== "win32" && existsSync(hangHarness.grandchildPidPath)) {
			const grandchildPid = Number(readFileSync(hangHarness.grandchildPidPath, "utf8").trim());
			expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
			let grandchildAlive = true;
			for (let attempt = 0; attempt < 20; attempt++) {
				try {
					process.kill(grandchildPid, 0);
					await new Promise((resolve) => setTimeout(resolve, 25));
				} catch {
					grandchildAlive = false;
					break;
				}
			}
			expect(grandchildAlive).toBe(false);
		}

		// 根进程收到 EOF 正常退出后，独立进程组中仍滞留的派生进程也必须被一并回收
		if (process.platform !== "win32") {
			const lingeringHarness = createFakeAgyHarness({ scenario: "ok_with_lingering_grandchild" });
			const lingeringResult = await forkAntigravityNativeConversationSession({
				binary: lingeringHarness.fakeBinaryPath,
				sourceNativeSessionId: PARENT_UUID,
				cwd: lingeringHarness.cwd,
				homeDirectoryPath: lingeringHarness.homeDir,
				shutdownGraceMs: 120,
			});
			expect(lingeringResult.childNativeSessionId).toBe(CHILD_UUID);
			const lingeringPid = Number(readFileSync(lingeringHarness.grandchildPidPath, "utf8").trim());
			expect(Number.isInteger(lingeringPid) && lingeringPid > 0).toBe(true);
			expect(() => process.kill(lingeringPid, 0)).toThrow();
		}

		// 挂起期间收到取消信号应及时中止并回收子进程
		let cancelled = false;
		const cancelHarness = createFakeAgyHarness({ scenario: "hang_fork_ignore_sigterm_with_grandchild" });
		const cancelTimer = setTimeout(() => {
			cancelled = true;
		}, 250);
		try {
			await expect(
				forkAntigravityNativeConversationSession({
					binary: cancelHarness.fakeBinaryPath,
					sourceNativeSessionId: PARENT_UUID,
					cwd: cancelHarness.cwd,
					homeDirectoryPath: cancelHarness.homeDir,
					timeoutMs: 10_000,
					shutdownGraceMs: 120,
					isCancelled: () => cancelled,
				}),
			).rejects.toThrow(/已取消/);
		} finally {
			clearTimeout(cancelTimer);
		}

		// ENOENT 传入 60s shutdownGraceMs 仍立即返回，不等待进程退出宽限期（无墙钟阈值断言）
		await expect(
			forkAntigravityNativeConversationSession({
				binary: join(hangHarness.root, "nonexistent-agy-binary"),
				sourceNativeSessionId: PARENT_UUID,
				cwd: hangHarness.cwd,
				homeDirectoryPath: hangHarness.homeDir,
				shutdownGraceMs: 60_000,
			}),
		).rejects.toThrow(/无法启动 Antigravity ACP/);
	});

	it("buildIsolatedAntigravityAcpForkEnvironment 清理宿主 KANBAN 与 ANTIGRAVITY 会话变量", () => {
		const env = buildIsolatedAntigravityAcpForkEnvironment("/tmp/fake-home", {
			KANBAN_CUSTOM_VAR: "x",
			CLINE_KANBAN_CUSTOM: "y",
			ANTIGRAVITY_CONVERSATION_ID: PARENT_UUID,
			ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1234",
			ANTIGRAVITY_PROJECT_ID: "proj-1",
			ANTIGRAVITY_ROOT_CONVERSATION_ID: PARENT_UUID,
			ANTIGRAVITY_FUTURE_SESSION_VAR: "future",
			PRESERVED_PATH_LIKE: "keep",
		});
		expect(env.KANBAN_CUSTOM_VAR).toBeUndefined();
		expect(env.CLINE_KANBAN_CUSTOM).toBeUndefined();
		expect(env.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
		expect(env.ANTIGRAVITY_LS_ADDRESS).toBeUndefined();
		expect(env.ANTIGRAVITY_PROJECT_ID).toBeUndefined();
		expect(env.ANTIGRAVITY_ROOT_CONVERSATION_ID).toBeUndefined();
		expect(env.ANTIGRAVITY_FUTURE_SESSION_VAR).toBeUndefined();
		expect(env.PRESERVED_PATH_LIKE).toBe("keep");
	});
});
