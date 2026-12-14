// 只用轻量 `node -e` 子进程验证子进程生命周期收口与 shutdown IPC hook，不启动真实 runtime。
import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	hasChildProcessExited,
	waitForChildProcessExit,
	waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline,
	waitForRuntimeServerStartupBannerOrSigkillChild,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

const spawnedChildProcessRegistrySigkilledAfterEachTest = createSpawnedChildProcessRegistrySigkilledAfterEachTest();

// 轻量子进程只需要 node 本体，显式给空环境，不继承父进程的 process.env。
const LIGHTWEIGHT_NODE_CHILD_PROCESS_ENVIRONMENT_WITHOUT_PARENT_INHERITANCE: NodeJS.ProcessEnv = {};

const KEEP_CHILD_PROCESS_ALIVE_SCRIPT_STATEMENT = "setInterval(() => {}, 1000);";

function resolveShutdownIpcHookPath(): string {
	return resolve(process.cwd(), "test/integration/shutdown-ipc-hook.cjs");
}

function spawnLightweightNodeChildProcess(input: {
	script: string;
	preloadShutdownIpcHookWithIpcChannel: boolean;
}): ChildProcess {
	const child = spawn(
		process.execPath,
		input.preloadShutdownIpcHookWithIpcChannel
			? ["--require", resolveShutdownIpcHookPath(), "-e", input.script]
			: ["-e", input.script],
		{
			env: LIGHTWEIGHT_NODE_CHILD_PROCESS_ENVIRONMENT_WITHOUT_PARENT_INHERITANCE,
			stdio: input.preloadShutdownIpcHookWithIpcChannel
				? ["ignore", "pipe", "pipe", "ipc"]
				: ["ignore", "pipe", "pipe"],
		},
	);
	spawnedChildProcessRegistrySigkilledAfterEachTest.register(child);
	return child;
}

function collectChildProcessStdout(child: ChildProcess): () => string {
	let collectedStdout = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		collectedStdout += chunk.toString();
	});
	return () => collectedStdout;
}

async function sendShutdownIpcMessageAndWaitUntilWritten(child: ChildProcess): Promise<void> {
	await new Promise<void>((resolveSend, rejectSend) => {
		child.send({ type: "kanban.shutdown" }, (error) => {
			if (error) {
				rejectSend(error);
				return;
			}
			resolveSend();
		});
	});
}

describe("runtime integration test spawned child process lifecycle", () => {
	afterEach(async () => {
		await spawnedChildProcessRegistrySigkilledAfterEachTest.sigkillEveryStillRunningChildProcessAndWaitForExit();
	});

	it("启动等待超时时先 SIGKILL 子进程并等到退出、摘掉 pipe 监听，再 reject", async () => {
		const child = spawnLightweightNodeChildProcess({
			script: KEEP_CHILD_PROCESS_ALIVE_SCRIPT_STATEMENT,
			preloadShutdownIpcHookWithIpcChannel: false,
		});

		await expect(waitForRuntimeServerStartupBannerOrSigkillChild(child, 300)).rejects.toThrow(
			/Timed out after 300ms waiting for server start/,
		);

		expect(child.signalCode).toBe("SIGKILL");
		expect(child.stdout?.listenerCount("data")).toBe(0);
		expect(child.stderr?.listenerCount("data")).toBe(0);
	});

	it("子进程在打印启动 banner 前退出时 reject 并带上退出码", async () => {
		const child = spawnLightweightNodeChildProcess({
			script: "process.exit(3);",
			preloadShutdownIpcHookWithIpcChannel: false,
		});

		await expect(waitForRuntimeServerStartupBannerOrSigkillChild(child, 10_000)).rejects.toThrow(
			/exited before startup \(code=3 signal=null\)/,
		);
	});

	it("子进程打印启动 banner 时 resolve 出 runtimeUrl，子进程继续运行", async () => {
		const child = spawnLightweightNodeChildProcess({
			script: `console.log("Cline Kanban running at http://127.0.0.1:43123/demo-project"); ${KEEP_CHILD_PROCESS_ALIVE_SCRIPT_STATEMENT}`,
			preloadShutdownIpcHookWithIpcChannel: false,
		});

		await expect(waitForRuntimeServerStartupBannerOrSigkillChild(child, 10_000)).resolves.toEqual({
			runtimeUrl: "http://127.0.0.1:43123/demo-project",
		});
		expect(hasChildProcessExited(child)).toBe(false);
	});

	it("登记表 SIGKILL 仍在运行的子进程并等到退出，跳过已自行退出的子进程", async () => {
		const registryUnderTest = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
		const stillRunningChild = registryUnderTest.register(
			spawnLightweightNodeChildProcess({
				script: KEEP_CHILD_PROCESS_ALIVE_SCRIPT_STATEMENT,
				preloadShutdownIpcHookWithIpcChannel: false,
			}),
		);
		const selfExitingChild = registryUnderTest.register(
			spawnLightweightNodeChildProcess({ script: "process.exit(0);", preloadShutdownIpcHookWithIpcChannel: false }),
		);
		expect(await waitForChildProcessExit(selfExitingChild, 10_000)).toBe(true);

		await registryUnderTest.sigkillEveryStillRunningChildProcessAndWaitForExit();

		expect(stillRunningChild.signalCode).toBe("SIGKILL");
		expect(selfExitingChild.exitCode).toBe(0);
		expect(selfExitingChild.signalCode).toBeNull();
	});

	it("两档等待子进程退出：自行退出的子进程在硬档内返回；超过硬档时先 SIGKILL 并等到退出再抛错", async (testContext) => {
		const selfExitingChild = spawnLightweightNodeChildProcess({
			script: "process.exit(0);",
			preloadShutdownIpcHookWithIpcChannel: false,
		});
		await expect(
			waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(testContext, selfExitingChild, {
				waitedForDescription: "自行退出的轻量子进程",
				softDeadlineMsExpectedOnUncontendedHost: 5_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			}),
		).resolves.toMatchObject({ elapsedMs: expect.any(Number) });

		const neverExitingChild = spawnLightweightNodeChildProcess({
			script: KEEP_CHILD_PROCESS_ALIVE_SCRIPT_STATEMENT,
			preloadShutdownIpcHookWithIpcChannel: false,
		});
		// 这里刻意超过硬档：annotation 记到丢弃型上下文里，不进运行末尾的软档告警汇总。
		const annotationsDiscardingTestContext = { annotate: async () => undefined };
		await expect(
			waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(
				annotationsDiscardingTestContext,
				neverExitingChild,
				{
					waitedForDescription: "永不退出的轻量子进程",
					softDeadlineMsExpectedOnUncontendedHost: 100,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 300,
				},
				{ describeChildProcessOutputForFailureMessage: () => "stdout 为空" },
			),
		).rejects.toThrow(/超过硬档[\s\S]*最后观察到的状态：stdout 为空/);
		expect(neverExitingChild.signalCode).toBe("SIGKILL");
		// 用例超时覆盖：第一段硬档 10s + 超档后 SIGKILL 确认最多 5s，第二段硬档 0.3s + SIGKILL 确认最多 5s，外加两次 spawn 与断言余量。
	}, 25_000);

	it("shutdown IPC hook：父进程断开 IPC 且已有 SIGINT 处理器时，走 SIGINT 优雅关停", async () => {
		const child = spawnLightweightNodeChildProcess({
			script: `process.on("SIGINT", () => { console.log("sigint-observed"); setTimeout(() => process.exit(130), 50); }); console.log("sigint-listener-installed"); ${KEEP_CHILD_PROCESS_ALIVE_SCRIPT_STATEMENT}`,
			preloadShutdownIpcHookWithIpcChannel: true,
		});
		const readCollectedStdout = collectChildProcessStdout(child);
		await expect.poll(readCollectedStdout, { timeout: 10_000 }).toContain("sigint-listener-installed");

		child.disconnect();

		expect(await waitForChildProcessExit(child, 5_000)).toBe(true);
		expect(child.exitCode).toBe(130);
		expect(readCollectedStdout().match(/sigint-observed/g)).toHaveLength(1);
	});

	it("shutdown IPC hook：父进程断开 IPC 时 runtime 尚未装 SIGINT 处理器（仍在启动），立即以 1 退出", async () => {
		const child = spawnLightweightNodeChildProcess({
			script: `console.log("started-without-sigint-listener"); ${KEEP_CHILD_PROCESS_ALIVE_SCRIPT_STATEMENT}`,
			preloadShutdownIpcHookWithIpcChannel: true,
		});
		const readCollectedStdout = collectChildProcessStdout(child);
		await expect.poll(readCollectedStdout, { timeout: 10_000 }).toContain("started-without-sigint-listener");

		child.disconnect();

		// 远短于 hook 15s 的兜底退出，证明走的是「立即退出」分支。
		expect(await waitForChildProcessExit(child, 5_000)).toBe(true);
		expect(child.exitCode).toBe(1);
	});

	it("shutdown IPC hook：先收到 shutdown 消息再断开 IPC 时，SIGINT 只发一次，不打断优雅关停", async () => {
		const child = spawnLightweightNodeChildProcess({
			script: `let sigintObservedCount = 0; process.on("SIGINT", () => { sigintObservedCount += 1; console.log("sigint-observed-" + sigintObservedCount); setTimeout(() => process.exit(130), 500); }); console.log("sigint-listener-installed"); ${KEEP_CHILD_PROCESS_ALIVE_SCRIPT_STATEMENT}`,
			preloadShutdownIpcHookWithIpcChannel: true,
		});
		const readCollectedStdout = collectChildProcessStdout(child);
		await expect.poll(readCollectedStdout, { timeout: 10_000 }).toContain("sigint-listener-installed");

		await sendShutdownIpcMessageAndWaitUntilWritten(child);
		child.disconnect();

		expect(await waitForChildProcessExit(child, 5_000)).toBe(true);
		expect(child.exitCode).toBe(130);
		expect(readCollectedStdout()).toContain("sigint-observed-1");
		expect(readCollectedStdout()).not.toContain("sigint-observed-2");
	});

	it("spawn 触发 ENOENT 时两档等待以受控 reject 收口且不触发未捕获异常，登记表清理立即完成", async (testContext) => {
		const registryUnderTest = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
		const missingExecutableChild = registryUnderTest.register(
			spawn("/nonexistent-cline-kanban-test-binary-enoent", [], {
				env: LIGHTWEIGHT_NODE_CHILD_PROCESS_ENVIRONMENT_WITHOUT_PARENT_INHERITANCE,
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);

		await expect(
			waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(testContext, missingExecutableChild, {
				waitedForDescription: "不存在可执行文件的子进程",
				softDeadlineMsExpectedOnUncontendedHost: 5_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			}),
		).rejects.toMatchObject({ code: "ENOENT" });

		expect(hasChildProcessExited(missingExecutableChild)).toBe(true);
		await registryUnderTest.sigkillEveryStillRunningChildProcessAndWaitForExit();
	});

	it("仅通过 register 登记的 ENOENT 子进程不触发未捕获异常，且登记表清理正常收口", async () => {
		const registryUnderTest = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
		const missingExecutableChild = registryUnderTest.register(
			spawn("/nonexistent-cline-kanban-test-binary-register-only-enoent", [], {
				env: LIGHTWEIGHT_NODE_CHILD_PROCESS_ENVIRONMENT_WITHOUT_PARENT_INHERITANCE,
				stdio: "ignore",
			}),
		);

		await expect.poll(() => hasChildProcessExited(missingExecutableChild), { timeout: 5_000 }).toBe(true);
		await registryUnderTest.sigkillEveryStillRunningChildProcessAndWaitForExit();
	});

	it("已启动子进程运行期触发 IPC error 时仍判定存活、不吞错误监听，且登记表清理会真正 SIGKILL 并确认退出", async () => {
		const registryUnderTest = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
		const liveIpcChild = spawnedChildProcessRegistrySigkilledAfterEachTest.register(
			registryUnderTest.register(
				spawn(
					process.execPath,
					["-e", `console.log("ipc-child-ready"); ${KEEP_CHILD_PROCESS_ALIVE_SCRIPT_STATEMENT}`],
					{
						env: LIGHTWEIGHT_NODE_CHILD_PROCESS_ENVIRONMENT_WITHOUT_PARENT_INHERITANCE,
						stdio: ["ignore", "pipe", "pipe", "ipc"],
					},
				),
			),
		);
		// 已成功分配 PID 的子进程不应被登记表额外挂 error 监听，避免吞掉调用方的运行期 IPC 错误诊断。
		expect(liveIpcChild.pid).toBeDefined();
		expect(liveIpcChild.listenerCount("error")).toBe(0);

		const readStdout = collectChildProcessStdout(liveIpcChild);
		await expect.poll(readStdout, { timeout: 10_000 }).toContain("ipc-child-ready");

		const observedRuntimeError = new Promise<Error>((resolveError) => {
			liveIpcChild.once("error", resolveError);
		});
		liveIpcChild.disconnect();
		liveIpcChild.send("message-after-disconnect");
		await expect(observedRuntimeError).resolves.toMatchObject({ code: "ERR_IPC_CHANNEL_CLOSED" });

		// 运行期 error 不代表子进程已退出，必须继续判定为存活并由清理逻辑真正 SIGKILL。
		expect(hasChildProcessExited(liveIpcChild)).toBe(false);
		await registryUnderTest.sigkillEveryStillRunningChildProcessAndWaitForExit();
		expect(hasChildProcessExited(liveIpcChild)).toBe(true);
		expect(liveIpcChild.signalCode).toBe("SIGKILL");
	});
});
