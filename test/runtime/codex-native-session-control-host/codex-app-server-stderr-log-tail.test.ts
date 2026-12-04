// app-server 异常收场留下的 stderr 尾部：先脱敏再截断，截点不会把密钥切成识别不了的半截。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	APP_SERVER_STDERR_TAIL_MAX_BYTES,
	readAppServerStderrLogTail,
} from "../../../src/codex-native-session-control-host/codex-app-server-stderr-log-tail";
import { createTempDir } from "../../utilities/temp-dir";

describe("readAppServerStderrLogTail", () => {
	let tempDir: { path: string; cleanup: () => void };

	beforeEach(() => {
		tempDir = createTempDir("kanban-app-server-stderr-tail-");
	});

	afterEach(() => {
		tempDir.cleanup();
	});

	it("截点恰好落在密钥中间时，密钥的后半截也不会原样留下；开头的残行被丢掉", async () => {
		const secret = `sk-${"A".repeat(40)}`;
		const filler = `${"x".repeat(79)}\n`.repeat(Math.ceil(APP_SERVER_STDERR_TAIL_MAX_BYTES / 80));
		const logPath = join(tempDir.path, "app-server.stderr.log");
		// 让 16 KiB 的截点落在密钥里：密钥之后的字节数比上限少一半密钥长度。
		const afterSecret = `${"y".repeat(APP_SERVER_STDERR_TAIL_MAX_BYTES - 20)}\n`;
		await writeFile(logPath, `${filler}token ${secret} leaked\n${afterSecret}`);
		const tail = await readAppServerStderrLogTail(logPath);
		expect(tail.stderrTailText).not.toContain("A".repeat(10));
		expect(Buffer.byteLength(tail.stderrTailText ?? "", "utf8")).toBeLessThanOrEqual(
			APP_SERVER_STDERR_TAIL_MAX_BYTES,
		);
		expect(tail.stderrTailText?.startsWith("y")).toBe(true);
	});

	it("小日志原样（脱敏后）返回；空日志与不存在的日志不抛错", async () => {
		const logPath = join(tempDir.path, "small.log");
		await writeFile(logPath, "boom: --api-key secret123\n");
		await expect(readAppServerStderrLogTail(logPath)).resolves.toEqual({
			stderrTailText: "boom: --api-key [REDACTED]\n",
			stderrLogByteSize: 26,
		});
		await writeFile(join(tempDir.path, "empty.log"), "");
		await expect(readAppServerStderrLogTail(join(tempDir.path, "empty.log"))).resolves.toEqual({
			stderrTailText: null,
			stderrLogByteSize: 0,
		});
		await expect(readAppServerStderrLogTail(join(tempDir.path, "missing.log"))).resolves.toEqual({
			stderrTailText: null,
			stderrLogByteSize: null,
		});
	});
});
