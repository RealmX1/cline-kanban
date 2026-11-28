// Codex app-server 异常收场时保留的 stderr 尾部：脱敏后写进诊断 journal（用户决定：「进诊断 journal，先脱敏」）。
//
// app-server 的 stdout/stderr 写在本代启动目录里，而启动目录在宿主退出时整体删除（端点撤销的一部分）。
// 异常收场时，删除前先把日志尾部读出来：这是 app-server 报错与崩溃输出唯一能活下来的副本。

import { open, stat } from "node:fs/promises";

import { redactSecretShapedSubstringsInCommandLineText } from "../diagnostics/process-command-line-text-truncation-and-secret-redaction";

export const APP_SERVER_STDERR_TAIL_MAX_BYTES = 16 * 1024;
// 多读的余量：截点落在密钥中间时，先截断会让后半截失去可识别的前缀而逃过脱敏。多读一段、整体脱敏后
// 再截到上限，并丢掉开头那个残缺的行。
const APP_SERVER_STDERR_TAIL_REDACTION_MARGIN_BYTES = 4 * 1024;

export async function readAppServerStderrLogTail(
	logPath: string,
): Promise<{ stderrTailText: string | null; stderrLogByteSize: number | null }> {
	try {
		const { size } = await stat(logPath);
		if (size === 0) return { stderrTailText: null, stderrLogByteSize: 0 };
		const handle = await open(logPath, "r");
		try {
			const length = Math.min(
				size,
				APP_SERVER_STDERR_TAIL_MAX_BYTES + APP_SERVER_STDERR_TAIL_REDACTION_MARGIN_BYTES,
			);
			const buffer = Buffer.alloc(length);
			await handle.read(buffer, 0, length, size - length);
			const redacted = redactSecretShapedSubstringsInCommandLineText(buffer.toString("utf8"));
			const redactedBytes = Buffer.from(redacted, "utf8");
			let tail =
				redactedBytes.length <= APP_SERVER_STDERR_TAIL_MAX_BYTES
					? redacted
					: redactedBytes.subarray(redactedBytes.length - APP_SERVER_STDERR_TAIL_MAX_BYTES).toString("utf8");
			// 读的不是整个文件、或截过一次：开头那一行是残缺的，丢掉。
			if (length < size || redactedBytes.length > APP_SERVER_STDERR_TAIL_MAX_BYTES) {
				const firstLineBreakIndex = tail.indexOf("\n");
				if (firstLineBreakIndex >= 0) tail = tail.slice(firstLineBreakIndex + 1);
			}
			return { stderrTailText: tail, stderrLogByteSize: size };
		} finally {
			await handle.close();
		}
	} catch {
		return { stderrTailText: null, stderrLogByteSize: null };
	}
}
