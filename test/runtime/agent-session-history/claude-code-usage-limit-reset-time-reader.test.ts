import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readClaudeCodeUsageLimitResetsAtMs } from "../../../src/agent-session-history/claude-code-usage-limit-reset-time-reader";
import { createTempDir } from "../../utilities/temp-dir";

const RESETS_AT_SECONDS = 1_900_000_000;
const temporaryDirectories: ReturnType<typeof createTempDir>[] = [];
afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) directory.cleanup();
});

function line(record: Record<string, unknown>): string {
	return `${JSON.stringify(record)}\n`;
}

function usageLimitRecord(timestampMs: number, overrides: Record<string, unknown> = {}): string {
	return line({
		type: "assistant",
		timestamp: new Date(timestampMs).toISOString(),
		isApiErrorMessage: true,
		error: "rate_limit",
		apiErrorStatus: 429,
		quotaLimits: { status: "rejected", resetsAt: RESETS_AT_SECONDS, rateLimitType: "five_hour" },
		message: { role: "assistant", content: [{ type: "text", text: "测试用的限额提示" }] },
		...overrides,
	});
}

function userRecord(timestampMs: number): string {
	return line({ type: "user", timestamp: new Date(timestampMs).toISOString() });
}

async function transcript(content: string): Promise<string> {
	const directory = createTempDir("claude-usage-limit-reader-");
	temporaryDirectories.push(directory);
	const transcriptPath = join(directory.path, "session.jsonl");
	await writeFile(transcriptPath, content);
	return transcriptPath;
}

describe("Claude 触限恢复时刻读取", () => {
	it("取本次失败记录里的结构化时刻，后面还有别的记录也不影响", async () => {
		const failureObservedAtMs = Date.now();
		const transcriptPath = await transcript(
			userRecord(failureObservedAtMs - 60_000) +
				usageLimitRecord(failureObservedAtMs - 200) +
				line({ type: "system", timestamp: new Date(failureObservedAtMs + 5).toISOString() }),
		);
		expect(await readClaudeCodeUsageLimitResetsAtMs({ transcriptPath, failureObservedAtMs })).toBe(
			RESETS_AT_SECONDS * 1000,
		);
	});

	it("记录晚于 hook 落盘时等得到", async () => {
		const failureObservedAtMs = Date.now();
		const transcriptPath = await transcript(userRecord(failureObservedAtMs - 60_000));
		const reading = readClaudeCodeUsageLimitResetsAtMs({ transcriptPath, failureObservedAtMs });
		await appendFile(transcriptPath, usageLimitRecord(failureObservedAtMs - 50));
		expect(await reading).toBe(RESETS_AT_SECONDS * 1000);
	});

	it("API key 触限没有恢复时刻：立即返回 null，不空等", async () => {
		const failureObservedAtMs = Date.now();
		const transcriptPath = await transcript(
			userRecord(failureObservedAtMs - 60_000) +
				usageLimitRecord(failureObservedAtMs - 50, { quotaLimits: undefined }),
		);
		const startedAt = performance.now();
		expect(await readClaudeCodeUsageLimitResetsAtMs({ transcriptPath, failureObservedAtMs })).toBeNull();
		expect(performance.now() - startedAt).toBeLessThan(2_000);
	});

	it("不拿上一次触限、子代理触限或别的错误的记录充数；读不到转录也不抛错", async () => {
		const failureObservedAtMs = Date.now();
		const transcriptPath = await transcript(
			usageLimitRecord(failureObservedAtMs - 60 * 60_000) +
				usageLimitRecord(failureObservedAtMs - 40, { isSidechain: true }) +
				usageLimitRecord(failureObservedAtMs - 20, { error: "server_error" }),
		);
		const [unrelated, missing] = await Promise.all([
			readClaudeCodeUsageLimitResetsAtMs({ transcriptPath, failureObservedAtMs }),
			readClaudeCodeUsageLimitResetsAtMs({ transcriptPath: `${transcriptPath}.missing`, failureObservedAtMs }),
		]);
		expect(unrelated).toBeNull();
		expect(missing).toBeNull();
	});
});
