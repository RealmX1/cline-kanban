import { stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
	parseTranscriptJsonRecord,
	readCompleteJsonLinesBackwards,
	readTranscriptRecord,
} from "./bounded-agent-transcript-reader";

// 触限的恢复时刻只有转录里有结构化来源：Claude Code 给这次错误写一条 isApiErrorMessage 记录，订阅限额带
// quotaLimits.resetsAt（秒）。hook 输入只有一句给人看的提示，刻意不解析它。
// 记录在 StopFailure hook 触发之后才落盘（实测晚 0.1–0.2 秒，与 hook 是否返回无关），所以要等一小会儿。
const ERROR_RECORD_FLUSH_WAIT_MS = 3_000;
const ERROR_RECORD_POLL_INTERVAL_MS = 150;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
// 记录的时间戳是错误发生的时刻，略早于 hook 进程启动。只认这一次失败的记录，不拿上一次触限的旧时刻冒充。
const ERROR_RECORD_PRECEDES_HOOK_BY_AT_MOST_MS = 10_000;

// undefined = 这次失败的记录还没落盘；null = 记录在，但没有恢复时刻（API key 登录的 429 就是这样）。
async function findUsageLimitResetsAtMs(
	transcriptPath: string,
	failureObservedAtMs: number,
): Promise<number | null | undefined> {
	const { size } = await stat(transcriptPath);
	for await (const line of readCompleteJsonLinesBackwards(transcriptPath, size, {
		maximumBytesToRead: TRANSCRIPT_TAIL_BYTES,
	})) {
		// 窗口里的第一行只给字节区间。失败记录前面总有本轮的提问，不会是第一行，所以不必回读。
		const record = typeof line === "string" ? parseTranscriptJsonRecord(line) : null;
		if (!record || record.isSidechain === true || typeof record.timestamp !== "string") continue;
		if (Date.parse(record.timestamp) < failureObservedAtMs - ERROR_RECORD_PRECEDES_HOOK_BY_AT_MOST_MS)
			return undefined;
		if (record.isApiErrorMessage !== true || record.error !== "rate_limit") continue;
		const resetsAtSeconds = readTranscriptRecord(record.quotaLimits)?.resetsAt;
		return typeof resetsAtSeconds === "number" && Number.isFinite(resetsAtSeconds) && resetsAtSeconds > 0
			? resetsAtSeconds * 1000
			: null;
	}
	return undefined;
}

// 读不到就返回 null：调用方退回固定的等待上限，不影响失败本身的展示与保护。
export async function readClaudeCodeUsageLimitResetsAtMs(input: {
	transcriptPath: string;
	failureObservedAtMs: number;
}): Promise<number | null> {
	const giveUpAtMs = Date.now() + ERROR_RECORD_FLUSH_WAIT_MS;
	while (true) {
		const resetsAtMs = await findUsageLimitResetsAtMs(input.transcriptPath, input.failureObservedAtMs).catch(
			() => undefined,
		);
		if (resetsAtMs !== undefined) return resetsAtMs;
		if (Date.now() >= giveUpAtMs) return null;
		await delay(ERROR_RECORD_POLL_INTERVAL_MS, undefined, { ref: false });
	}
}
