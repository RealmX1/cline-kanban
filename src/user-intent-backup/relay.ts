import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { digest } from "./snapshot";

export const relayStagingBytes = 64 * 1024 * 1024;

export class RelayQuotaError extends Error {}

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
				"-oClearAllForwardings=yes",
				"kanban-ledger-writer",
			],
			{
				cwd: directory,
				stdio: ["pipe", "ignore", "pipe"],
				env: { ...process.env, LC_ALL: "C" },
				timeout: 10 * 60_000,
				signal,
			},
		);
		// SFTP v3 也可能只返回 Failure。只有明确的远端空间错误才判满，不将诊断原文写入状态或日志。
		let full = false;
		let tail = "";
		sftp.stderr.setEncoding("utf8").on("data", (data: string) => {
			const text = tail + data;
			full ||= /remote[^\n]*(?:no space left|quota exceeded|ENOSPC|EDQUOT)/iu.test(text);
			tail = text.slice(-256);
		});
		sftp.on("error", reject);
		sftp.on("close", (code) => {
			if (code === 0) resolve();
			else reject(full ? new RelayQuotaError() : new Error("中转机传输失败"));
		});
		sftp.stdin.on("error", reject);
		sftp.stdin.end(batch);
	});
}

// 先在远端同目录写临时文件，版本名绑定时间与密文摘要。重试不会覆盖不同内容的旧版本。
export async function publishRelay(
	directory: string,
	time: number,
	ciphertext: string,
	send = transfer,
	signal?: AbortSignal,
) {
	const hash = digest(ciphertext);
	let destination = "/snapshots/" + time + "-" + hash + ".age";
	const temp = "/snapshots/.tmp-" + hash + ".age";
	const cwd = await mkdtemp(join(directory, "relay-"));
	try {
		await send(cwd, "-get " + destination + " check.age\n", signal);
		const downloaded = join(cwd, "check.age");
		if (existsSync(downloaded) && digest(await readFile(downloaded)) !== hash) {
			// 不覆盖损坏的远端文件，使用另一个可幂等重试的版本名。
			destination = "/snapshots/" + time + "-retry-" + hash + ".age";
			await rm(downloaded);
			await send(cwd, "-get " + destination + " check.age\n", signal);
		}
		if (!existsSync(downloaded)) {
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
		}
		if (digest(await readFile(join(cwd, "check.age"))) !== hash) throw new Error("中转机回读校验失败");
	} finally {
		await rm(cwd, { force: true, recursive: true });
	}
}
