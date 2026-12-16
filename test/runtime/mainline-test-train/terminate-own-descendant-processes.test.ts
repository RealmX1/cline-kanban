import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const moduleUrl = new URL("../../../src/mainline-test-train/terminate-own-descendant-processes.ts", import.meta.url);

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

it("连同孙进程与独立进程组一起终止，忽略 SIGTERM 的也不留下", async () => {
	// 子进程（类似 npm）再启动一个独立进程组、忽略 SIGTERM 的孙进程（类似测试运行器或浏览器）
	const grandchild = `process.on("SIGTERM",()=>{});console.log(process.pid);setTimeout(()=>{},15000)`;
	const child = `const {spawn}=require("node:child_process");spawn(process.execPath,["-e",${JSON.stringify(grandchild)}],{detached:true,stdio:["ignore","inherit","ignore"]});setTimeout(()=>{},15000)`;
	const program = `
import { spawn } from "node:child_process";
import { terminateOwnDescendantProcessesSync } from ${JSON.stringify(moduleUrl.href)};
const child = spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: ["ignore", "pipe", "ignore"] });
child.stdout.once("data", (data) => {
	process.stdout.write(JSON.stringify([child.pid, Number(String(data).trim())]));
	terminateOwnDescendantProcessesSync(300);
	process.exit(0);
});
`;
	const owner = spawn(
		process.execPath,
		["--import", resolve("node_modules/tsx/dist/loader.mjs"), "--input-type=module", "-e", program],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	let output = "";
	let errors = "";
	owner.stdout.on("data", (data) => {
		output += data;
	});
	owner.stderr.on("data", (data) => {
		errors += data;
	});
	// 后代只连着中间管道且最多存活 15 秒：清理失效时用例照常失败，不会卡住或留下进程
	const exitCode = await new Promise((resolveExit) => owner.once("close", resolveExit));
	expect(errors).toBe("");
	expect(exitCode).toBe(0);
	const pids = JSON.parse(output) as number[];
	expect(pids).toHaveLength(2);
	try {
		expect(pids.filter(isAlive)).toEqual([]);
	} finally {
		for (const pid of pids.filter(isAlive)) process.kill(pid, "SIGKILL");
	}
}, 30_000);
