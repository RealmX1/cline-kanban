import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { occupied, SyncError } from "./envelope";

export interface Relay {
	get(name: string): Promise<Buffer | null>;
	put(name: string, data: Buffer, first: boolean): Promise<void>;
}
export const aliasSchema = z.string().regex(/^kanban-config(?:-[a-z0-9_-]{1,48})?$/iu);
export const limit = 2 * 1024 * 1024;
const failure = "中转机连接或读写失败，请检查 SSH 别名、主机校验及权限";
const oversized = "同步文件超出大小限制";

export function sftp(alias: string, signal: AbortSignal): Relay {
	aliasSchema.parse(alias);
	async function transfer(name: string, data?: Buffer, first = false) {
		if (!/^[a-f0-9]{64}-[ab]\.bin$/u.test(name)) throw new SyncError(failure);
		if (data && data.length > limit) throw new SyncError(oversized);
		const cwd = await mkdtemp(join(tmpdir(), "kanban-sync-"));
		const file = join(cwd, "transfer.bin");
		const target = `/config/${name}`;
		const temporary = `/config/.tmp-${randomUUID()}`;
		async function batch(commands: string[], deadline = signal) {
			const child = spawn(
				"/usr/bin/sftp",
				[
					"-q",
					"-b",
					"-",
					"-oBatchMode=yes",
					"-oStrictHostKeyChecking=yes",
					"-oClearAllForwardings=yes",
					"-oConnectTimeout=10",
					"-oServerAliveInterval=10",
					"-oServerAliveCountMax=2",
					alias,
				],
				{
					cwd,
					stdio: ["pipe", "ignore", "pipe"],
					env: { LC_ALL: "C", PATH: "/usr/bin:/bin", SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK },
					signal: deadline,
				},
			);
			let tail = "",
				tooLarge = false;
			const monitor = setInterval(() => {
				void stat(file).then(
					(info) => {
						if (info.size > limit) {
							tooLarge = true;
							child.kill();
						}
					},
					() => undefined,
				);
			}, 100);
			try {
				const result = await new Promise<number | null>((resolve, reject) => {
					child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
						tail = (tail + chunk).slice(-2048);
					});
					child.once("error", reject);
					child.once("close", resolve);
					child.stdin.on("error", () => undefined);
					child.stdin.end(`${commands.join("\n")}\n`);
				});
				if (tooLarge) throw new SyncError(oversized);
				if (result === 0) return true;
				if (
					!data &&
					result === 1 &&
					tail.trim().endsWith(`/${name}" not found.`) &&
					tail.trim().split("\n").at(-1)?.startsWith('File "')
				)
					return false;
				if (/quota exceeded|no space left/iu.test(tail)) throw new SyncError("中转机空间不足");
				if (first && /file exists/iu.test(tail)) throw new SyncError(occupied);
				throw new SyncError(failure);
			} finally {
				clearInterval(monitor);
			}
		}
		try {
			if (data) {
				await writeFile(file, data, { mode: 0o600, flag: "wx" });
				// 首发必须以排他方式占位，不能使用会覆盖已有文件的 POSIX rename。
				try {
					await batch([
						`put transfer.bin ${temporary}`,
						// 仅远端密文可供另一受限账号读取，本地文件仍为 0600。
						`chmod 0644 ${temporary}`,
						...(first ? [`ln ${temporary} ${target}`, `-rm ${temporary}`] : [`rename ${temporary} ${target}`]),
					]);
				} catch (error) {
					if (!signal.aborted || signal.reason?.name === "TimeoutError")
						await batch([`-rm ${temporary}`], AbortSignal.timeout(5000)).catch(() => undefined);
					throw error;
				}
				return null;
			}
			if (!(await batch([`get ${target} transfer.bin`]))) return null;
			if ((await stat(file)).size > limit) throw new SyncError(oversized);
			return await readFile(file);
		} finally {
			await rm(cwd, { force: true, recursive: true });
		}
	}
	return {
		get: (name) => transfer(name),
		put: async (name, data, first) => {
			await transfer(name, data, first);
		},
	};
}
