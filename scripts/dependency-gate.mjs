// 构建和安装入口在加载项目代码之前参与宿主测试闸门，只用 Node 内置模块。
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export function resolveHostTestResourceGateRootDirectory(env = process.env) {
	const uid = typeof process.getuid === "function" ? String(process.getuid()) : "default";
	const base = process.platform === "win32" ? tmpdir() : "/tmp";
	return env.KANBAN_TEST_RESOURCE_GATE_DIR?.trim() || join(base, `cline-kanban-host-test-gate-${uid}`);
}

// 先发布唯一票据再查互斥方。若同时入场，至少一方能看到另一方。进程被杀时旧票按 PID 失效。
export function tryReserveDependencies(mode, root = resolveHostTestResourceGateRootDirectory()) {
	const directory = join(root, "dependencies");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const name = `${mode}-${process.pid}-${randomUUID()}`;
	const ticket = join(directory, name);
	writeFileSync(ticket, "", { mode: 0o600, flag: "wx" });
	const release = () => rmSync(ticket, { force: true });
	let held = false;
	try {
		for (const file of readdirSync(directory)) {
			if (file === name || (mode === "read" && file.startsWith("read-"))) continue;
			const match = /^(read|write)-(\d+)-[\da-f-]+$/u.exec(file);
			if (!match) continue;
			const pid = Number(match[2]);
			if (!Number.isSafeInteger(pid) || pid <= 0) return null;
			try {
				process.kill(pid, 0);
				return null;
			} catch (error) {
				if (error.code === "EPERM") return null;
				if (error.code !== "ESRCH") throw error;
				rmSync(join(directory, file), { force: true });
			}
		}
		held = true;
		return release;
	} finally {
		if (!held) release();
	}
}

export async function reserveDependencies(mode, root, signal) {
	const deadline = Date.now() + 60 * 60_000;
	do {
		const release = tryReserveDependencies(mode, root);
		if (release) return release;
		await sleep(500, undefined, { signal });
	} while (Date.now() < deadline);
	throw new Error("等待共享依赖空闲超时");
}
