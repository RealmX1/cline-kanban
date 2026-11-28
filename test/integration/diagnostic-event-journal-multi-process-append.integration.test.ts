// 诊断 journal 的多进程共写：两个真实进程同时往同一个日分段追加超过 512 KiB 的大记录，每一行都必须完整可解析。
// 早期实现用 fs.promises.appendFile，它按 512 KiB 分块写，别的进程的行会插进大记录中间，读出来两行都坏。
import { spawn } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(async () => {
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
});

const RECORDS_PER_PROCESS = 6;
const RECORD_PAYLOAD_CHARACTERS = 1_100_000;

describe("诊断 journal 多进程共写同一日分段", { timeout: 90_000 }, () => {
	it("两个进程各写 6 条约 1.1 MB 的记录：12 行全部完整可解析", async (context) => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const journalRoot = join(fixture.fixtureRootDirectoryPath, "journals");
		const entryPath = join(fixture.fixtureRootDirectoryPath, "journal-writer-entry.ts");
		const bundlePath = join(fixture.fixtureRootDirectoryPath, "journal-writer.mjs");
		await writeFile(
			entryPath,
			`import { appendDiagnosticEventToRotatingJsonlJournal, waitForPendingDiagnosticEventJournalWrites } from ${JSON.stringify(
				resolve("src/diagnostics/rotating-jsonl-diagnostic-event-journal.ts"),
			)};
const writer = process.argv[2];
for (let index = 0; index < ${RECORDS_PER_PROCESS}; index += 1) {
	appendDiagnosticEventToRotatingJsonlJournal("task-session-abnormal-exit", { writer, index, blob: writer.repeat(${RECORD_PAYLOAD_CHARACTERS}) });
}
await waitForPendingDiagnosticEventJournalWrites();
`,
		);
		await build({
			entryPoints: [entryPath],
			outfile: bundlePath,
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node22",
			logLevel: "silent",
		});
		const writers = ["a", "b"].map((writer) =>
			children.register(
				spawn(process.execPath, [bundlePath, writer], {
					cwd: fixture.fixtureRootDirectoryPath,
					env: fixture.createIsolatedChildProcessEnvironment({
						KANBAN_DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR: journalRoot,
					}),
					stdio: ["ignore", "ignore", "pipe"],
				}),
			),
		);
		for (const writer of writers) {
			await waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(context, writer, {
				waitedForDescription: "journal 写入进程退出",
				softDeadlineMsExpectedOnUncontendedHost: 10_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 45_000,
			});
			expect(writer.exitCode).toBe(0);
		}
		const channelDirectory = join(journalRoot, "task-session-abnormal-exit");
		const lines: string[] = [];
		for (const fileName of await readdir(channelDirectory)) {
			lines.push(...(await readFile(join(channelDirectory, fileName), "utf8")).split("\n").filter(Boolean));
		}
		expect(lines).toHaveLength(RECORDS_PER_PROCESS * 2);
		const parsed = lines.map((line) => JSON.parse(line) as { writer: string; index: number; blob: string });
		for (const record of parsed) expect(record.blob).toBe(record.writer.repeat(RECORD_PAYLOAD_CHARACTERS));
		expect(parsed.filter((record) => record.writer === "a")).toHaveLength(RECORDS_PER_PROCESS);
	});
});
