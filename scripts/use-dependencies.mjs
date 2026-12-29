import { spawn } from "node:child_process";
import { constants } from "node:os";
import { reserveDependencies } from "./dependency-gate.mjs";

const [mode, ...args] = process.argv.slice(2);
if (mode !== "write" && mode !== "read") throw new Error("缺少依赖占用模式");
const release = await reserveDependencies(mode);
try {
	while (args.length) {
		const next = args.indexOf("--then");
		const [command, ...argv] = args.splice(0, next < 0 ? args.length : next);
		args.shift();
		const child = spawn(command, argv, { stdio: "inherit" });
		const forward = (signal) => {
			if (!child.pid) return;
			try {
				child.kill(signal);
			} catch (error) {
				if (error.code !== "ESRCH") throw error;
			}
		};
		const signals = ["SIGHUP", "SIGINT", "SIGTERM"];
		for (const signal of signals) process.on(signal, forward);
		let status;
		try {
			status = await new Promise((resolve, reject) => {
				child.once("error", reject);
				child.once("close", (code, signal) => resolve(signal ? 128 + constants.signals[signal] : code));
			});
		} finally {
			for (const signal of signals) process.off(signal, forward);
		}
		if (status !== 0) {
			process.exitCode = status ?? 1;
			break;
		}
	}
} finally {
	release();
}
