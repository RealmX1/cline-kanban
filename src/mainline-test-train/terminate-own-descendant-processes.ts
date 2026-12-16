import { spawnSync } from "node:child_process";

interface ProcessRow {
	pid: number;
	parentPid: number;
	isZombie: boolean;
}

function listProcesses(): ProcessRow[] {
	const output = spawnSync("ps", ["-axo", "pid=,ppid=,stat="], {
		encoding: "utf8",
		timeout: 5_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	if (output.status !== 0)
		process.stderr.write(
			`[train:run] 无法枚举进程，可能留下未终止的子进程：${output.error?.message ?? output.stderr}\n`,
		);
	return (output.stdout ?? "").split("\n").flatMap((line) => {
		const [pid, parentPid, state] = line.trim().split(/\s+/u);
		return pid && parentPid
			? [{ pid: Number(pid), parentPid: Number(parentPid), isZombie: state?.startsWith("Z") ?? false }]
			: [];
	});
}

function sendSignal(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(pid, signal);
	} catch {
		// 已退出
	}
}

/**
 * 同步终止本进程的全部后代（含 npm 之下的测试进程与浏览器），供进程收到终止信号、即将退出时调用。
 * 归因阶段的子进程不在阶段进程组登记之列，且只给直接子进程发信号时，孙进程会留下来继续改写隔离工作树。
 */
export function terminateOwnDescendantProcessesSync(graceMs = 2_000): void {
	const rows = listProcesses();
	const descendants = new Set<number>([process.pid]);
	for (let previousSize = 0; previousSize !== descendants.size; ) {
		previousSize = descendants.size;
		for (const { pid, parentPid } of rows) if (descendants.has(parentPid)) descendants.add(pid);
	}
	descendants.delete(process.pid);
	for (const pid of descendants) sendSignal(pid, "SIGTERM");
	const deadline = Date.now() + graceMs;
	const findAlive = () => listProcesses().filter(({ pid, isZombie }) => descendants.has(pid) && !isZombie);
	let alive = findAlive();
	while (alive.length > 0 && Date.now() < deadline) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		alive = findAlive();
	}
	for (const { pid } of alive) sendSignal(pid, "SIGKILL");
}
