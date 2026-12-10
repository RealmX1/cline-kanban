#!/usr/bin/env node
// Fail-closed 入口：在 Codex macOS Seatbelt / 断网沙箱或简化 RVF 审核席会话中拦截真实浏览器 E2E，
// 避免 Playwright 拉起 Chrome / WebKit / chrome-headless-shell 触发 SIGABRT/SIGTRAP 与宿主机「意外退出」弹窗。

import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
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

export function evaluateWebE2eSandboxGuard(env = process.env) {
	if (isTruthy(env.KANBAN_RVF_REVIEWER_SESSION)) {
		return {
			allowed: false,
			reasonCode: "rvf_reviewer_session",
			message:
				"[web-e2e-guard] 已拦截：当前处于简化 RVF 审核席会话（KANBAN_RVF_REVIEWER_SESSION=1），禁止运行真实浏览器 E2E。请改用静态检查与单文件 `npm run web:test -- <路径>`，并将需真实浏览器核验的项写入报告的「未检查部分」交由沙箱外主 agent 执行。",
		};
	}
	if (env.CODEX_SANDBOX?.trim().toLowerCase() === "seatbelt") {
		return {
			allowed: false,
			reasonCode: "codex_seatbelt_sandbox",
			message:
				"[web-e2e-guard] 已拦截：当前处于 Codex macOS Seatbelt 沙箱（CODEX_SANDBOX=seatbelt），运行 Playwright 真实浏览器会因 Mach / LaunchServices 被拒触发 SIGABRT/SIGTRAP 与宿主机「意外退出」弹窗。请在沙箱外执行 `npm --prefix web-ui run e2e`。",
		};
	}
	if (isTruthy(env.CODEX_SANDBOX_NETWORK_DISABLED)) {
		return {
			allowed: false,
			reasonCode: "codex_sandbox_network_disabled",
			message:
				"[web-e2e-guard] 已拦截：当前处于 Codex 断网沙箱（CODEX_SANDBOX_NETWORK_DISABLED=1），Playwright 无法监听本地开发服务器端口。请在沙箱外执行 `npm --prefix web-ui run e2e`。",
		};
	}
	return { allowed: true, reasonCode: null, message: null };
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
	const guard = evaluateWebE2eSandboxGuard(process.env);
	if (!guard.allowed) {
		process.stderr.write(`${guard.message}\n`);
		process.exitCode = 2;
		return;
	}

	const restArgs = process.argv.slice(2);
	const extraArgs = restArgs[0] === "--" ? restArgs.slice(1) : restArgs;
	const webUiDirectoryPath = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const executableSuffix = process.platform === "win32" ? ".cmd" : "";
	const overrideCommand = process.env.KANBAN_WEB_E2E_PLAYWRIGHT_BIN?.trim();
	const localPlaywright = join(webUiDirectoryPath, "node_modules", ".bin", `playwright${executableSuffix}`);
	const command = overrideCommand || (existsSync(localPlaywright) ? localPlaywright : `playwright${executableSuffix}`);

	process.exitCode = await spawnInherited(command, ["test", ...extraArgs], webUiDirectoryPath, process.env);
}

function isInvokedAsMainModule() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isInvokedAsMainModule()) {
	void main().catch((error) => {
		process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
		process.exitCode = 1;
	});
}
