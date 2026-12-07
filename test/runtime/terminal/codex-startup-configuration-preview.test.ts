import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import type { CodexAppServerRequestPort } from "../../../src/codex-native-session-protocol/codex-native-conversation-history";
import { readCodexStartupConfigurationPreview } from "../../../src/terminal/codex-startup-configuration-preview";

const inspectPreviewSqliteHome = vi.hoisted(() => vi.fn<(directory: string) => void>());
vi.mock("../../../src/codex-native-session-protocol/codex-app-server-request-connection", () => ({
	withCodexAppServerRequestConnection: async (
		input: { codexSqliteHomeDirectoryPath: string },
		read: (connection: CodexAppServerRequestPort) => Promise<unknown>,
	) => {
		inspectPreviewSqliteHome(input.codexSqliteHomeDirectoryPath);
		return read({
			request: async () => ({ config: { model_reasoning_effort: "high", plan_mode_reasoning_effort: "xhigh" } }),
		});
	},
}));

it.each([
	{ backfillStatus: "complete", useClosedConfiguredDatabase: false },
	{ backfillStatus: "running", useClosedConfiguredDatabase: false },
	{ backfillStatus: "complete", useClosedConfiguredDatabase: true },
])(
	"原生回填为 $backfillStatus、配置库已关闭为 $useClosedConfiguredDatabase 时隔离私有快照",
	async ({ backfillStatus, useClosedConfiguredDatabase }) => {
		const isolatedHome = await mkdtemp(join(tmpdir(), "kanban-codex-startup-preview-test-"));
		const databaseDirectory = useClosedConfiguredDatabase
			? join(isolatedHome, "sqlite-configured-in-toml")
			: isolatedHome;
		await mkdir(databaseDirectory, { recursive: true });
		const sourceDatabasePath = join(databaseDirectory, "state_5.sqlite");
		const sourceDatabase = new Database(sourceDatabasePath);
		try {
			vi.stubEnv("HOME", isolatedHome);
			vi.stubEnv("CODEX_HOME", isolatedHome);
			vi.stubEnv("CODEX_SQLITE_HOME", isolatedHome);
			sourceDatabase.exec(
				"PRAGMA journal_mode = WAL; CREATE TABLE backfill_state (id INTEGER PRIMARY KEY, status TEXT);",
			);
			sourceDatabase.prepare("INSERT INTO backfill_state VALUES (1, ?)").run(backfillStatus);
			if (useClosedConfiguredDatabase) {
				sourceDatabase.close();
				await writeFile(join(isolatedHome, "config.toml"), `sqlite_home = ${JSON.stringify(databaseDirectory)}\n`);
				expect(await readdir(databaseDirectory)).toEqual(["state_5.sqlite"]);
			}
			const nativeBytes = await readFile(sourceDatabasePath);
			inspectPreviewSqliteHome.mockReset().mockImplementation((previewDirectory) => {
				expect(previewDirectory).not.toBe(isolatedHome);
				const previewDatabasePath = join(previewDirectory, "state_5.sqlite");
				if (backfillStatus !== "complete") {
					expect(existsSync(previewDatabasePath)).toBe(false);
					return;
				}
				const previewDatabase = new Database(previewDatabasePath, { fileMustExist: true });
				try {
					expect(previewDatabase.prepare("SELECT status FROM backfill_state").get()).toEqual({
						status: "complete",
					});
					previewDatabase.exec("DELETE FROM backfill_state");
				} finally {
					previewDatabase.close();
				}
			});

			expect(await readCodexStartupConfigurationPreview(isolatedHome)).toMatchObject({
				planModeReasoningEffort: "xhigh",
			});
			expect(inspectPreviewSqliteHome).toHaveBeenCalledTimes(1);
			const [previewDirectory] = inspectPreviewSqliteHome.mock.calls[0] ?? [];
			expect(existsSync(previewDirectory ?? "")).toBe(false);
			if (useClosedConfiguredDatabase) {
				expect(await readdir(databaseDirectory)).toEqual(["state_5.sqlite"]);
				expect((await readFile(sourceDatabasePath)).equals(nativeBytes)).toBe(true);
			} else {
				expect(sourceDatabase.prepare("SELECT status FROM backfill_state").get()).toEqual({
					status: backfillStatus,
				});
			}
		} finally {
			vi.unstubAllEnvs();
			if (sourceDatabase.open) sourceDatabase.close();
			await rm(isolatedHome, { recursive: true, force: true });
		}
	},
);
