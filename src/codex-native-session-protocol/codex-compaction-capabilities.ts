import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { resolveCodexLaunchExecutable } from "../codex-conversation-storage/resolve-preferred-codex-binary";
import measured from "./codex-compaction-recovery-evidence.json" with { type: "json" };

const run = promisify(execFile);
const hookNotification = z.object({
	definitions: z.object({
		HookEventName: z.object({
			enum: z.array(z.string()).refine((names) => names.includes("preCompact") && names.includes("postCompact")),
		}),
	}),
	properties: z.object({
		threadId: z.object({ type: z.literal("string") }),
		turnId: z.object({
			type: z.union([z.literal("string"), z.array(z.string()).refine((ts) => ts.includes("string"))]),
		}),
	}),
});

async function probeHooks(binary: string, environment: NodeJS.ProcessEnv) {
	const dir = await mkdtemp(join(tmpdir(), "kanban-compaction-"));
	try {
		const env: NodeJS.ProcessEnv = {
			...environment,
			HOME: dir,
			CODEX_HOME: dir,
			CODEX_SQLITE_HOME: dir,
			NO_COLOR: "1",
		};
		delete env.CLICOLOR_FORCE;
		delete env.FORCE_COLOR;
		const options = { env, cwd: dir, timeout: 5000, killSignal: "SIGKILL" as const, maxBuffer: 128 * 1024 };
		// 老客户端可能把未知子命令当作启动 app-server。先确认它声明了导出入口。
		const help = await run(binary, ["app-server", "--help"], options);
		if (!/^\s*generate-json-schema(?:\s|$)/mu.test(stripVTControlCharacters(help.stdout))) return false;
		await run(binary, ["app-server", "generate-json-schema", "--experimental", "--out", dir], options);
		for (const event of ["HookStartedNotification", "HookCompletedNotification"]) {
			const file = join(dir, "v2", `${event}.json`);
			if (!hookNotification.safeParse(JSON.parse(await readFile(file, "utf8"))).success) return false;
		}
		return true;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

// 只有无损回退会降低空闲压缩保护阈值，不能从 thread/revert 接口存在推断行为。
// 复用隔离行为试验的二进制证据。文件大小只用于跳过不可能命中的读取。
async function verifiedRecovery(path: string, size: number) {
	const candidates = measured.filter(
		(entry) => entry.size === size && ["immediate", "after_turn", "fork"].every((k) => entry.verified.includes(k)),
	);
	if (!candidates.length) return false;
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024, signal: AbortSignal.timeout(5000) }))
		hash.update(chunk);
	const value = hash.digest("hex");
	return candidates.some((entry) => entry.sha256 === value);
}

const probes = new Map<string, { result: Promise<boolean>; expires: number }>();
export async function supportsCodexCompaction(
	capability: "phaseHooks" | "revertBeforeTurn",
	binary: string,
	environment: NodeJS.ProcessEnv,
	cwd: string,
) {
	if (process.platform === "win32") return false;
	const file = await resolveCodexLaunchExecutable(binary, environment, cwd);
	if (!file) return false;
	const key = JSON.stringify([capability, file]);
	const existing = probes.get(key);
	if (existing && existing.expires > Date.now()) return existing.result;
	const probe =
		capability === "phaseHooks"
			? probeHooks(file.invocationPath, environment)
			: verifiedRecovery(file.realpath, file.size);
	const entry = { result: probe.catch(() => false), expires: Infinity };
	if (probes.size >= 128) probes.delete(probes.keys().next().value ?? "");
	probes.set(key, entry);
	const supported = await entry.result;
	if (!supported) entry.expires = Date.now() + 30000;
	return supported;
}
