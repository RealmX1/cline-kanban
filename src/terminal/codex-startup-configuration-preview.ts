import { constants } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { parse } from "smol-toml";
import { z } from "zod";
import { resolveUserCodexHomeDirectoryPath } from "../codex-conversation-storage/codex-conversation-storage-home";
import { withCodexAppServerRequestConnection } from "../codex-native-session-protocol/codex-app-server-request-connection";
import type { RuntimeTerminalAgentModelSelectionOptionsResponse } from "../core/api-contract";

const codexConfigurationReadResponseSchema = z.object({
	config: z.object({
		model: z.string().trim().min(1).nullish(),
		model_reasoning_effort: z.string().trim().min(1).nullish(),
		plan_mode_reasoning_effort: z.string().trim().min(1).nullish(),
	}),
});
const codexCollaborationModeListResponseSchema = z.object({
	data: z.array(z.object({ mode: z.string().nullish(), reasoning_effort: z.string().trim().min(1).nullish() })),
});

async function readCodexPreviewSnapshotSourceVersion(sourcePath: string) {
	try {
		const file = await stat(sourcePath, { bigint: true });
		if (!file.isFile()) throw new Error("Codex 状态库快照来源不是普通文件");
		return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function seedCodexStartupPreviewSqliteHome(workingDirectory: string, previewSqliteHome: string) {
	const codexHome = resolveUserCodexHomeDirectoryPath(process.env, workingDirectory);
	const stateDatabaseFilename = "state_5.sqlite";
	const snapshotFilenames = [
		stateDatabaseFilename,
		`${stateDatabaseFilename}-wal`,
		`${stateDatabaseFilename}-journal`,
	];
	const privateSnapshotPaths = snapshotFilenames.map((filename) => join(previewSqliteHome, filename));
	try {
		const userConfig = await readFile(join(codexHome, "config.toml"), "utf8").catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return "";
				throw error;
			},
		);
		const configuredSqliteHome = parse(userConfig).sqlite_home;
		const nativeSqliteHome =
			typeof configuredSqliteHome === "string" && configuredSqliteHome
				? resolve(codexHome, configuredSqliteHome)
				: resolve(workingDirectory, process.env.CODEX_SQLITE_HOME?.trim() || codexHome);
		const sourcePaths = snapshotFilenames.map((filename) => join(nativeSqliteHome, filename));
		const before = await Promise.all(sourcePaths.map(readCodexPreviewSnapshotSourceVersion));
		if (!before[0]) return;
		// SQLite 以只读方式打开 WAL 库也可能创建附属文件，因此只打开经双重核验的私有文件副本。
		for (const [index, filename] of snapshotFilenames.entries()) {
			if (before[index])
				await copyFile(
					join(nativeSqliteHome, filename),
					join(previewSqliteHome, filename),
					constants.COPYFILE_FICLONE,
				);
		}
		const after = await Promise.all(sourcePaths.map(readCodexPreviewSnapshotSourceVersion));
		if (before.some((version, index) => version !== after[index])) throw new Error("复制期间原生状态库发生变化");
		const previewDatabase = new Database(join(previewSqliteHome, stateDatabaseFilename), { fileMustExist: true });
		try {
			const backfill = previewDatabase.prepare<[], { status: string }>(
				"SELECT status FROM backfill_state WHERE id = 1",
			);
			if (backfill.get()?.status === "complete") return;
		} finally {
			previewDatabase.close();
		}
	} catch {}
	await Promise.all(
		[...privateSnapshotPaths, join(previewSqliteHome, `${stateDatabaseFilename}-shm`)].map((path) =>
			rm(path, { force: true }),
		),
	);
}

export async function readCodexStartupConfigurationPreview(
	workingDirectory: string,
): Promise<RuntimeTerminalAgentModelSelectionOptionsResponse["codexStartupPreview"]> {
	try {
		// 保留原生配置解析环境，隔离只读探测进程可能初始化的 SQLite 文件。
		const codexSqliteHomeDirectoryPath = await mkdtemp(join(tmpdir(), "kanban-codex-startup-preview-"));
		try {
			await seedCodexStartupPreviewSqliteHome(workingDirectory, codexSqliteHomeDirectoryPath);
			return await withCodexAppServerRequestConnection(
				{ workingDirectory, codexSqliteHomeDirectoryPath, experimentalApi: true },
				async (connection) => {
					const { config } = codexConfigurationReadResponseSchema.parse(
						await connection.request("config/read", { cwd: workingDirectory, includeLayers: false }),
					);
					const planModeReasoningEffort =
						config.plan_mode_reasoning_effort ??
						codexCollaborationModeListResponseSchema
							.parse(await connection.request("collaborationMode/list", {}))
							.data.find((preset) => preset.mode === "plan")?.reasoning_effort;
					if (!planModeReasoningEffort) return undefined;
					return {
						configuredModelId: config.model ?? null,
						normalModeReasoningEffort: config.model_reasoning_effort ?? null,
						planModeReasoningEffort,
					};
				},
			);
		} finally {
			await rm(codexSqliteHomeDirectoryPath, { recursive: true, force: true });
		}
	} catch {
		return undefined;
	}
}
