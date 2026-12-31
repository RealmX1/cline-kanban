import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { digest } from "./snapshot";

export const relayStagingBytes = 64 * 1024 * 1024;
export class RelayQuotaError extends Error {}
export class RelayFileMissing extends Error {}

// OpenSSH 也可能只报告 Failure。只识别明确的远端错误，不把诊断原文写入状态或日志。
export function remoteQuotaExceeded(diagnostic: string) {
	return diagnostic
		.split(/\r?\n/u)
		.some(
			(line) =>
				/(?:remote\b|\/snapshots\/|^couldn.t (?:rename|close)\b)/iu.test(line) &&
				!/(?:write local|open local|local file|local close)/iu.test(line) &&
				/(?:no space left|quota exceeded|ENOSPC|EDQUOT)/iu.test(line),
		);
}

async function transfer(directory: string, batch: string, signal?: AbortSignal) {
	await new Promise<void>((resolve, reject) => {
		const sftp = spawn(
			"/usr/bin/sftp",
			[
				"-b",
				"-",
				"-oBatchMode=yes",
				"-oStrictHostKeyChecking=yes",
				"-oConnectTimeout=10",
				"-oServerAliveInterval=15",
				"-oServerAliveCountMax=3",
				"-oClearAllForwardings=yes",
				"kanban-ledger-writer",
			],
			{
				cwd: directory,
				stdio: ["pipe", "ignore", "pipe"],
				env: { ...process.env, LC_ALL: "C" },
				signal,
			},
		);
		let tail = "";
		sftp.stderr.setEncoding("utf8").on("data", (data: string) => {
			tail = (tail + data).slice(-4096);
		});
		sftp.on("error", reject);
		sftp.on("close", (code) => {
			const probe = /^get (\/snapshots\/[^ ]+) check\.age\n$/u.exec(batch);
			if (code === 0) resolve();
			else if (code === 1 && probe && tail.trim().endsWith('File "' + probe[1] + '" not found.'))
				reject(new RelayFileMissing());
			else reject(remoteQuotaExceeded(tail) ? new RelayQuotaError() : new Error("中转机传输失败"));
		});
		sftp.stdin.on("error", reject);
		sftp.stdin.end(batch);
	});
}

// 只有明确不存在才上传。下载失败或字节数不符时保留未知状态，避免只增不删的卷中出现重复副本。
export async function publishRelay(
	directory: string,
	time: number,
	ciphertext: string,
	send = transfer,
	signal?: AbortSignal,
) {
	const hash = digest(ciphertext);
	const temp = "/snapshots/.tmp-" + hash + ".age";
	const cwd = await mkdtemp(join(directory, "relay-"));
	const downloaded = join(cwd, "check.age");
	try {
		for (const suffix of ["-", "-retry-"]) {
			const destination = "/snapshots/" + time + suffix + hash + ".age";
			signal?.throwIfAborted();
			try {
				await send(cwd, "get " + destination + " check.age\n", signal);
			} catch (error) {
				if (!(error instanceof RelayFileMissing) || existsSync(downloaded)) throw error;
				await writeFile(join(cwd, "snapshot.age"), ciphertext, { mode: 0o600 });
				await send(
					cwd,
					[
						"put snapshot.age " + temp,
						"rename " + temp + " " + destination,
						"get " + destination + " check.age",
						"",
					].join("\n"),
					signal,
				);
				if (digest(await readFile(downloaded)) !== hash) throw new Error("中转机回读校验失败");
				return;
			}
			const data = await readFile(downloaded);
			if (data.length !== Buffer.byteLength(ciphertext)) throw new Error("中转机回读长度校验失败");
			if (digest(data) === hash) return;
			await rm(downloaded);
		}
		throw new Error("中转机回读校验失败");
	} finally {
		await rm(cwd, { force: true, recursive: true });
	}
}
