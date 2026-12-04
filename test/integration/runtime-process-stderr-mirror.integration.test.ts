// 运行时 stderr 镜像的真实进程验收：打包态 CLI 在隔离 HOME 里启动，stderr 的诊断行带时间戳落盘，
// 进程被 kill -9 之后镜像仍可读；启动失败的那一行（此前只出现在启动它的终端里）同样留得下来。
import { spawn } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(async () => {
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
});

async function buildPackagedRuntime(packagedDirectory: string): Promise<string> {
	await mkdir(join(packagedDirectory, "web-ui/assets"), { recursive: true });
	await writeFile(join(packagedDirectory, "package.json"), JSON.stringify({ type: "module" }));
	await writeFile(join(packagedDirectory, "web-ui/index.html"), "<!doctype html><title>stderr 镜像验收</title>");
	await symlink(resolve("node_modules"), join(packagedDirectory, "node_modules"), "dir");
	for (const worker of [
		"notifications/notification-lifecycle-database-worker.mjs",
		"inter-work-unit-relation-ledger/inter-work-unit-relation-ledger-database-worker.mjs",
		"task-incident-event-archive/task-incident-event-archive-database-worker.mjs",
	]) {
		await copyFile(resolve("src", worker), join(packagedDirectory, worker.split("/").at(-1) ?? ""));
	}
	await build({
		entryPoints: {
			cli: resolve("src/cli.ts"),
			"agent-session-pty-host": resolve(
				"src/agent-session-pty-host/host-process/agent-session-pty-host-process-entry.ts",
			),
		},
		outdir: packagedDirectory,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		external: ["node-pty", "better-sqlite3", "@napi-rs/keyring", "sharp"],
		define: { "process.env.NODE_ENV": '"production"' },
		banner: {
			js: 'import { createRequire as createStderrMirrorBoundaryRequire } from "node:module"; const require = createStderrMirrorBoundaryRequire(import.meta.url);',
		},
	});
	return join(packagedDirectory, "cli.js");
}

async function findFreePort(): Promise<number> {
	const server = createNetServer();
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = server.address();
	await new Promise<void>((done) => server.close(() => done()));
	if (!address || typeof address === "string") throw new Error("隔离端口未分配");
	return address.port;
}

async function readMirroredLines(logDirectory: string): Promise<string[]> {
	const fileNames = (await readdir(logDirectory).catch(() => [])).filter((name) => name.endsWith(".log"));
	const lines: string[] = [];
	for (const fileName of fileNames) {
		lines.push(...(await readFile(join(logDirectory, fileName), "utf8")).split("\n").filter(Boolean));
	}
	return lines;
}

describe("运行时 stderr 镜像（打包态真实进程）", { timeout: 90_000 }, () => {
	it("端口被别的服务占用而启动失败：失败那一行带时间戳落盘，文件头记下 pid 与版本", async (context) => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const cli = await buildPackagedRuntime(join(fixture.fixtureRootDirectoryPath, "packaged-runtime"));
		const logDirectory = join(fixture.fixtureRootDirectoryPath, "runtime-process-logs");
		const foreignService = createServer((_request, response) => {
			response.writeHead(404);
			response.end("foreign service");
		});
		await new Promise<void>((done) => foreignService.listen(0, "127.0.0.1", done));
		onTestFinished(async () => {
			foreignService.closeAllConnections();
			await new Promise<void>((done) => foreignService.close(() => done()));
		});
		const address = foreignService.address();
		if (!address || typeof address === "string") throw new Error("隔离端口未分配");
		const child = children.register(
			spawn(process.execPath, [cli, "--host", "127.0.0.1", "--port", String(address.port), "--no-open"], {
				cwd: fixture.fixtureRootDirectoryPath,
				env: fixture.createIsolatedChildProcessEnvironment({
					NODE_ENV: "test",
					KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR: logDirectory,
				}),
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);
		let output = "";
		child.stdout?.on("data", (bytes: Buffer) => {
			output += bytes.toString();
		});
		child.stderr?.on("data", (bytes: Buffer) => {
			output += bytes.toString();
		});
		await waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(
			context,
			child,
			{
				waitedForDescription: "端口被占用时的启动失败退出",
				softDeadlineMsExpectedOnUncontendedHost: 8_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 45_000,
			},
			{ describeChildProcessOutputForFailureMessage: () => output },
		);
		expect(child.exitCode, output).toBe(1);
		const lines = await readMirroredLines(logDirectory);
		const header = JSON.parse(lines[0] ?? "null") as Record<string, unknown>;
		expect(header).toMatchObject({
			kind: "kanban-runtime-process-stderr-mirror-segment-header",
			processId: child.pid,
			segmentOrdinal: 1,
		});
		expect(typeof header.kanbanVersion).toBe("string");
		expect(
			lines.some((line) => /^\d{4}-\d{2}-\d{2}T[\d:.]+Z .*EADDRINUSE/u.test(line)),
			lines.join("\n"),
		).toBe(true);
	});

	it("正常启动后记下监听端口与实例 ID；被 kill -9 之后已写入的内容仍在", async (context) => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const cli = await buildPackagedRuntime(join(fixture.fixtureRootDirectoryPath, "packaged-runtime"));
		const logDirectory = join(fixture.fixtureRootDirectoryPath, "runtime-process-logs");
		const port = await findFreePort();
		const child = children.register(
			spawn(process.execPath, [cli, "--host", "127.0.0.1", "--port", String(port), "--no-open"], {
				cwd: fixture.fixtureRootDirectoryPath,
				env: fixture.createIsolatedChildProcessEnvironment({
					NODE_ENV: "test",
					KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR: logDirectory,
				}),
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);
		let output = "";
		const listening = new Promise<void>((resolveListening, rejectListening) => {
			child.stdout?.on("data", (bytes: Buffer) => {
				output += bytes.toString();
				if (output.includes("Cline Kanban running at")) resolveListening();
			});
			child.stderr?.on("data", (bytes: Buffer) => {
				output += bytes.toString();
			});
			child.once("exit", () => rejectListening(new Error(`runtime exited before listening:\n${output}`)));
		});
		await listening;
		await expect
			.poll(async () => (await readMirroredLines(logDirectory)).some((line) => line.includes("runtime_listening")), {
				timeout: 10_000,
			})
			.toBe(true);
		child.kill("SIGKILL");
		await waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(context, child, {
			waitedForDescription: "kill -9 之后的运行时退出",
			softDeadlineMsExpectedOnUncontendedHost: 5_000,
			hardDeadlineMsOnlyExplainedByRealHangOrRegression: 30_000,
		});
		const lines = await readMirroredLines(logDirectory);
		const listeningLine = lines.find((line) => line.includes("[stderr-mirror] runtime_listening"));
		expect(listeningLine, lines.join("\n")).toBeDefined();
		const fields = JSON.parse(listeningLine?.slice(listeningLine.indexOf("{")) ?? "{}") as Record<string, unknown>;
		expect(fields.port).toBe(port);
		expect(typeof fields.runtimeProcessInstanceId).toBe("string");
		const fileNames = await readdir(logDirectory);
		// 文件名里的端口标签在打开分段那一刻取值，只是人读提示；权威端口以 runtime_listening 备注为准。
		expect(
			fileNames.some((name) => name.includes(`-pid${child.pid}-`)),
			fileNames.join(", "),
		).toBe(true);
	});
});
