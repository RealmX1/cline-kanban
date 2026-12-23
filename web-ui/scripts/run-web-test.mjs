#!/usr/bin/env node
// 零依赖入口：优先经根项目 tsx + scripts/run-resource-gated-command.ts 接入宿主资源并发闸门与全量护栏；
// 仅安装了 web-ui 独立依赖、尚未安装根项目 node_modules/tsx 的隔离目录中，退回本地 vitest（仍保留基础审核席/任务护栏）。

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SIGNAL_EXIT_CODES = {
	SIGINT: 130,
	SIGTERM: 143,
};

function isTruthy(value) {
	const normalized = value?.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

function canResolveRootTsx(rootDirectoryPath) {
	try {
		const req = createRequire(join(rootDirectoryPath, "package.json"));
		req.resolve("tsx");
		return true;
	} catch {
		return false;
	}
}

function spawnInherited(command, args, cwd, env) {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: "inherit",
			shell: process.platform === "win32" && command.toLowerCase().endsWith(".cmd"),
		});
		const handlers = new Map();
		for (const signal of ["SIGINT", "SIGTERM"]) {
			const handler = () => {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill(signal);
				}
			};
			handlers.set(signal, handler);
			process.on(signal, handler);
		}
		const cleanup = () => {
			for (const [signal, handler] of handlers) {
				process.removeListener(signal, handler);
			}
		};
		child.once("error", (error) => {
			cleanup();
			rejectPromise(error);
		});
		child.once("close", (exitCode, signal) => {
			cleanup();
			resolvePromise(exitCode ?? (signal ? (SIGNAL_EXIT_CODES[signal] ?? 1) : 1));
		});
	});
}

async function main() {
	const mode = process.argv[2];
	if (mode !== "web:test" && mode !== "web:test:full" && mode !== "web:test:watch") {
		process.stderr.write("Usage: node scripts/run-web-test.mjs <web:test|web:test:full|web:test:watch> [-- args...]\n");
		process.exitCode = 2;
		return;
	}
	const restArgs = process.argv.slice(3);
	const extraArgs = restArgs[0] === "--" ? restArgs.slice(1) : restArgs;

	const webUiDirectoryPath = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const repositoryRootPath = resolve(webUiDirectoryPath, "..");
	const rootGatedRunnerPath = join(repositoryRootPath, "scripts", "run-resource-gated-command.ts");

	if (existsSync(rootGatedRunnerPath) && canResolveRootTsx(repositoryRootPath)) {
		process.exitCode = await spawnInherited(
			process.execPath,
			["--import", "tsx", rootGatedRunnerPath, mode, "--", ...extraArgs],
			repositoryRootPath,
			process.env,
		);
		return;
	}

	// 降级路径（仅安装 web-ui 依赖的隔离目录）：直接调用 web-ui 本地 vitest，仍保留针对无参数全量运行的护栏。
	const vitestArgs =
		mode === "web:test:watch"
			? [...extraArgs]
			: extraArgs[0] === "related"
				? ["related", ...(extraArgs.includes("--run") ? extraArgs.slice(1) : ["--run", ...extraArgs.slice(1)])]
				: ["run", ...extraArgs];
	const hasExplicitNonFlagArg = extraArgs.some((token) => token !== "--" && !token.startsWith("-") && token !== "related" && token !== "run");
	const isWatch = mode === "web:test:watch" || extraArgs.includes("--watch") || extraArgs.includes("-w");
	const isRvf = isTruthy(process.env.KANBAN_RVF_REVIEWER_SESSION);
	const isTaskAgent = Boolean(process.env.KANBAN_TASK_ID?.trim() || process.env.CLINE_KANBAN_TASK_ID?.trim() || process.env.KANBAN_HOT_FORK_SESSION === "1");
	const isExempt =
		process.env.CI === "true" ||
		process.env.GITHUB_ACTIONS === "true" ||
		Boolean(process.env.KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID?.trim()) ||
		mode === "web:test:full" ||
		isTruthy(process.env.KANBAN_ALLOW_FULL_TEST_SUITE);

	if (isRvf && (!hasExplicitNonFlagArg || isWatch)) {
		process.stderr.write(
			"[host-test-guard] 已拦截：当前处于简化 RVF 审核席会话（KANBAN_RVF_REVIEWER_SESSION=1），禁止运行全量 web:test 或 watch 模式。\n",
		);
		process.exitCode = 2;
		return;
	}
	if (!isExempt && isTaskAgent && (!hasExplicitNonFlagArg || isWatch)) {
		process.stderr.write(
			"[host-test-guard] 已拦截：看板任务 Agent 会话默认禁止直接运行全量 web:test 或 watch 模式；请传入具体测试文件路径或改用 npm run test:full。\n",
		);
		process.exitCode = 2;
		return;
	}

	const executableSuffix = process.platform === "win32" ? ".cmd" : "";
	const localVitest = join(webUiDirectoryPath, "node_modules", ".bin", `vitest${executableSuffix}`);
	const command = existsSync(localVitest) ? localVitest : `vitest${executableSuffix}`;
	process.exitCode = await spawnInherited(command, vitestArgs, webUiDirectoryPath, process.env);
}

void main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
	process.exitCode = 1;
});
