// 引导无需先加载 tsx。只在收到当前模块的就绪消息后放行，已开始或启动结果未知的命令绝不重试。
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mainControllerGitDirectory, observeAvailability, verifiedFallback } from "./train-controller.mjs";

const [, , role, ...argv] = process.argv;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readonly =
	role === "status" ||
	argv.includes("--rerun-root-tests") ||
	argv.some((arg) => ["--dry-run", "--help", "-h"].includes(arg));
const baseFlags = argv.flatMap((token, index) =>
	token === "--base-ref" ? [argv[index + 1] ?? ""] : token.startsWith("--base-ref=") ? [token.slice(11)] : [],
);
const common = baseFlags.every((ref) => ref === "main") ? mainControllerGitDirectory(root) : null;
const observe = (status) => {
	if (!readonly) observeAvailability(common, status);
};

function execute(command, handshake) {
	return new Promise((resolveExit, reject) => {
		const child = spawn(process.execPath, command, {
			stdio: handshake ? ["inherit", "inherit", "pipe", "ipc"] : "inherit",
		});
		let started = !handshake;
		let cancelled = false;
		let error = "";
		const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
		const cancel = (signal) => {
			cancelled = true;
			child.kill(signal);
		};
		for (const signal of signals) process.once(signal, cancel);
		const timeout = handshake ? setTimeout(() => cancel("SIGKILL"), 30_000) : undefined;
		child.stderr?.setEncoding("utf8").on("data", (data) => {
			if (started) process.stderr.write(data);
			else {
				error += data;
				if (error.length > 4096) error = `${error.slice(0, 2046)}\n…\n${error.slice(-2047)}`;
			}
		});
		child.once("message", (message) => {
			if (message !== "loaded" || cancelled || !child.connected) return;
			clearTimeout(timeout);
			// 先确定不再回退，即使此后通信中断也不得再次启动。
			started = true;
			observe("current");
			if (error) process.stderr.write(error);
			child.send("start");
		});
		child.once("error", reject);
		child.once("close", (code, signal) => {
			clearTimeout(timeout);
			for (const sig of signals) process.off(sig, cancel);
			if (started) resolveExit(code ?? (signal === "SIGTERM" ? 143 : signal === "SIGINT" ? 130 : 1));
			else if (code === 1 && !cancelled && !signal) resolveExit({ diagnostic: error });
			else {
				if (error) process.stderr.write(error);
				reject(new Error("列车载入中断或未收到就绪信号，未重新启动命令"));
			}
		});
	});
}

try {
	if (!["run", "status", "trigger"].includes(role)) throw new Error("列车引导入口仅支持 run、status 或 trigger");
	const mode = role === "trigger" ? "trigger" : "run";
	const entry = join(
		root,
		"scripts",
		mode === "trigger" ? "trigger-mainline-test-train-debounced.ts" : "run-mainline-test-train.ts",
	);
	const args = mode === "trigger" ? argv : [role, ...argv];
	const result = await execute(["--import", "tsx", entry, "--train-bootstrap", ...args], true);
	if (typeof result === "number") process.exitCode = result;
	else {
		let fallback;
		try {
			if (argv.includes("--rerun-root-tests"))
				throw new Error("当前入口无法加载，禁止回退到可能复用旧根收据的控制器");
			fallback = verifiedFallback(root, mode, common);
			if (!fallback) throw new Error("无法确认规范主仓入口加载故障，未重试命令");
		} catch (error) {
			// 原始载入原因只输出一次，不叠加复核探针的堆栈。
			if (result.diagnostic) process.stderr.write(`${result.diagnostic.trimEnd()}\n`);
			throw error;
		}
		// 兼容入口可用时也保留当前版本的故障原因，不将被替换版本的堆栈混入后续命令诊断。
		const cause = result.diagnostic.split(/\r?\n/u).find((line) => /^\w*Error(?: \[\w+\])?:/u.test(line));
		if (cause) process.stderr.write(`[train] 当前入口载入失败，${cause}\n`);
		observe("fallback");
		process.exitCode = await execute([fallback, ...args], false);
	}
} catch (error) {
	observe("unavailable");
	process.stderr.write(`[train] ${error.message}\n`);
	process.exitCode = 3;
}
