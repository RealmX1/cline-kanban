import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDir } from "../utilities/temp-dir";
import { createSpawnedChildProcessRegistrySigkilledAfterEachTest } from "./runtime-integration-test-spawned-child-process-lifecycle";

// 文件内核锁的目录按操作系统账号定位（不跟 HOME）：测试里定向到隔离 HOME，不在真实账号的锁目录留下数据库（F14）。
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOs>();
	return { ...original, userInfo: () => ({ ...original.userInfo(), homedir: original.homedir() }) };
});

const nativeFaults = vi.hoisted(() => ({ refuseThreadReadInHome: null as string | null }));

vi.mock("node:child_process", { spy: true });

// 原生回读用合成的 app-server：按各自 home 里的库回答 thread/read 与 thread/turns/list（与同机迁移测试同一口径）。
vi.mock("../../src/codex-native-session-protocol/codex-app-server-request-connection", () => ({
	withCodexAppServerRequestConnection: async (
		input: { codexConversationStorageHomeDirectoryPath: string },
		operation: (port: {
			request: (method: string, parameters: Record<string, unknown>) => Promise<unknown>;
		}) => Promise<unknown>,
	) =>
		operation({
			request: async (method, parameters) => {
				const home = input.codexConversationStorageHomeDirectoryPath;
				const id = parameters.threadId;
				if (method === "thread/read") {
					if (nativeFaults.refuseThreadReadInHome === home) throw new Error("隔离故障注入：原生回读失败");
					const state = new Database(join(home, "state_5.sqlite"));
					try {
						const row = state.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(id) as {
							rollout_path: string;
						};
						return { thread: { id, path: row.rollout_path } };
					} finally {
						state.close();
					}
				}
				if (method === "thread/turns/list") {
					const history = new Database(join(home, "thread_history_1.sqlite"));
					try {
						const turns = history
							.prepare("SELECT turn_id FROM thread_turns WHERE thread_id = ? ORDER BY turn_id")
							.all(id) as { turn_id: string }[];
						return {
							data: turns.map((turn, index) => ({
								id: turn.turn_id,
								status: "completed",
								items:
									index === 0
										? (
												history.prepare("SELECT item_id FROM thread_items WHERE thread_id = ?").all(id) as {
													item_id: string;
												}[]
											).map((item) => ({ id: item.item_id, type: "agentMessage" }))
										: [],
							})),
							nextCursor: null,
						};
					} finally {
						history.close();
					}
				}
				throw new Error(`测试未提供原生方法：${method}`);
			},
		}),
}));

import {
	CodexCrossInstanceConversationAlreadyPresentError,
	CodexCrossInstanceConversationDivergedError,
	type CodexCrossInstanceConversationFamilyDescriptor,
	CodexCrossInstanceDatabaseSchemaMismatchError,
	importCodexConversationFamilyFromStagingHome,
} from "../../src/codex-conversation-storage/codex-conversation-storage-cross-instance-transfer";
import { getManagedCodexConversationStorageHomeDirectoryPath } from "../../src/codex-conversation-storage/codex-conversation-storage-home";
import type { RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import {
	exportPeerTaskNativeConversationArchive,
	importPeerTaskNativeConversationArchive,
	peerTaskNativeConversationArchiveMetadataSchema,
} from "../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-native-conversation-transfer";
import {
	extractPortableFileSetArchive,
	readPortableFileSetArchiveHeader,
} from "../../src/peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";

const nativeSessionId = "01a15120-4476-78b0-8c56-5a7321338e0b";
const unrelatedSessionId = "01a15120-4476-78b0-8c56-5a7321338e0c";
const THREAD_SPAWN_EDGES_TABLE =
	"CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT);";
const THREADS_CWD_INDEX = "CREATE INDEX idx_threads_cwd ON threads(cwd);";
const STATE_SCHEMA = `CREATE TABLE _sqlx_migrations (version INTEGER PRIMARY KEY, checksum BLOB); INSERT INTO _sqlx_migrations VALUES (1, X'01'); CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER, archived_at INTEGER, project_id TEXT, thread_section_id TEXT, history_mode TEXT, cwd TEXT); ${THREAD_SPAWN_EDGES_TABLE} ${THREADS_CWD_INDEX}`;
const THREAD_TURNS_CLEANUP_TRIGGER =
	"CREATE TRIGGER thread_turns_cleanup AFTER DELETE ON thread_turns BEGIN DELETE FROM thread_items WHERE thread_id = OLD.thread_id; END;";
const HISTORY_SCHEMA = `CREATE TABLE _sqlx_migrations (version INTEGER PRIMARY KEY, checksum BLOB); INSERT INTO _sqlx_migrations VALUES (1, X'01'); CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, PRIMARY KEY (thread_id, turn_id)); CREATE TABLE thread_items (thread_id TEXT, item_id TEXT, item_json TEXT, PRIMARY KEY (thread_id, item_id)); ${THREAD_TURNS_CLEANUP_TRIGGER}`;
const IMPORTED_TRANSCRIPT_RELATIVE_PATH = [
	"sessions",
	"2026",
	"11",
	"28",
	`rollout-2026-11-28T05-41-28-${nativeSessionId}.jsonl`,
];

let fixture: ReturnType<typeof createTempDir>;
const fixtureChildProcesses = createSpawnedChildProcessRegistrySigkilledAfterEachTest();

function nativeWriterLockHelpers(): ChildProcess[] {
	return vi.mocked(spawn).mock.results.flatMap((result, index) => {
		const call = vi.mocked(spawn).mock.calls[index];
		return result.type === "return" &&
			call?.[0] === "python3" &&
			Array.isArray(call[1]) &&
			call[1].some((argument) => argument.includes("CODEX_NATIVE_WRITER_LOCK_ACQUIRED"))
			? [result.value]
			: [];
	});
}

async function createSourceCodexHome(home: string, worktreePath: string) {
	const sessionsDirectory = join(home, "sessions", "2026", "11", "28");
	await mkdir(sessionsDirectory, { recursive: true });
	const state = new Database(join(home, "state_5.sqlite"));
	state.exec(STATE_SCHEMA);
	const paths: Record<string, string> = {};
	for (const id of [nativeSessionId, unrelatedSessionId]) {
		const path = join(sessionsDirectory, `rollout-2026-11-28T05-41-28-${id}.jsonl`);
		await writeFile(path, `${JSON.stringify({ type: "session_meta", payload: { id, cwd: worktreePath } })}\n`);
		state
			.prepare("INSERT INTO threads VALUES (?, ?, 0, NULL, NULL, NULL, 'paginated', ?)")
			.run(id, path, worktreePath);
		paths[id] = path;
	}
	state.close();
	const history = new Database(join(home, "thread_history_1.sqlite"));
	history.exec(HISTORY_SCHEMA);
	history.prepare("INSERT INTO thread_turns VALUES (?, 'turn-1')").run(nativeSessionId);
	history.prepare("INSERT INTO thread_items VALUES (?, 'item-1', 'original-history')").run(nativeSessionId);
	history.prepare("INSERT INTO thread_turns VALUES (?, 'private-unrelated-turn')").run(unrelatedSessionId);
	history.close();
	return paths[nativeSessionId] as string;
}

// 本机 Codex 已初始化过的受管目录（缺省与来源同一版本的结构；historySchema 为 null 表示本机没有该库）。
async function initializeManagedCodexHome(
	options: { migrationChecksum?: string; stateSchema?: string; historySchema?: string | null } = {},
) {
	const migrationChecksum = options.migrationChecksum ?? "01";
	const managed = getManagedCodexConversationStorageHomeDirectoryPath();
	await mkdir(managed, { recursive: true });
	const state = new Database(join(managed, "state_5.sqlite"));
	state.exec((options.stateSchema ?? STATE_SCHEMA).replace("X'01'", `X'${migrationChecksum}'`));
	state.close();
	const historySchema = options.historySchema === undefined ? HISTORY_SCHEMA : options.historySchema;
	if (historySchema !== null) {
		const history = new Database(join(managed, "thread_history_1.sqlite"));
		history.exec(historySchema.replace("X'01'", `X'${migrationChecksum}'`));
		history.close();
	}
	return managed;
}

function importOwnershipMarkerPath(managed: string) {
	return join(managed, "kanban-peer-task-claim-imports", `${nativeSessionId}.json`);
}

// 受管目录里与本测试相关的全部可见状态：表行、结构、迁移记录、会话目录下的文件与归属标记。
function readManagedConversationState(managed: string) {
	const read = (name: string, sql: string) => {
		if (!existsSync(join(managed, name))) return null;
		const database = new Database(join(managed, name), { readonly: true, fileMustExist: true });
		try {
			return database.prepare(sql).all();
		} finally {
			database.close();
		}
	};
	const sessionsDirectory = join(managed, "sessions");
	return {
		threads: read("state_5.sqlite", "SELECT id, rollout_path FROM threads ORDER BY id"),
		stateSchema: read("state_5.sqlite", "SELECT type, name, sql FROM sqlite_master ORDER BY type, name"),
		stateMigrations: read("state_5.sqlite", "SELECT * FROM _sqlx_migrations ORDER BY version"),
		turns: read("thread_history_1.sqlite", "SELECT thread_id, turn_id FROM thread_turns ORDER BY thread_id, turn_id"),
		items: read("thread_history_1.sqlite", "SELECT thread_id, item_id FROM thread_items ORDER BY thread_id, item_id"),
		historySchema: read("thread_history_1.sqlite", "SELECT type, name, sql FROM sqlite_master ORDER BY type, name"),
		historyMigrations: read("thread_history_1.sqlite", "SELECT * FROM _sqlx_migrations ORDER BY version"),
		sessionFiles: existsSync(sessionsDirectory)
			? readdirSync(sessionsDirectory, { recursive: true, encoding: "utf8" })
					.filter((entry) => entry.includes(".jsonl"))
					.sort()
			: [],
		markerPresent: existsSync(importOwnershipMarkerPath(managed)),
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	nativeFaults.refuseThreadReadInHome = null;
	fixture = createTempDir("kanban-peer-codex-transfer-");
});
afterEach(async () => {
	for (const child of nativeWriterLockHelpers()) fixtureChildProcesses.register(child);
	await fixtureChildProcesses.sigkillEveryStillRunningChildProcessAndWaitForExit();
	vi.unstubAllEnvs();
	fixture.cleanup();
});

async function exportFromMachineA() {
	const homeA = join(fixture.path, "home-a");
	vi.stubEnv("HOME", homeA);
	vi.stubEnv("CODEX_HOME", "");
	const worktreeA = join(fixture.path, "machine-a", "worktrees", "task-a");
	await mkdir(worktreeA, { recursive: true });
	const sourceHome = join(homeA, ".codex");
	const transcriptPath = await createSourceCodexHome(sourceHome, worktreeA);
	const summary = {
		taskId: "task-a",
		state: "awaiting_review",
		mode: null,
		agentId: "codex",
		workspacePath: worktreeA,
		pid: null,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 3,
		reviewReason: "exit",
		exitCode: 0,
		lastHookAt: 4,
		latestHookActivity: null,
		turnOwner: "user",
		liveness: "exited",
		userTurnKind: "review",
		codexConversationStorageHomeDirectoryPath: sourceHome,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId,
			transcriptPath,
			observedAt: 1,
		},
	} as RuntimeTaskSessionSummary;
	const archivePath = join(fixture.path, "codex.bin");
	await exportPeerTaskNativeConversationArchive({
		summary,
		worktreePath: worktreeA,
		outputPath: archivePath,
		scratchDirectoryPath: join(fixture.path, "scratch-a"),
	});
	return { archivePath, transcriptPath, sourceHome };
}

async function switchToMachineB() {
	const homeB = join(fixture.path, "home-b");
	vi.stubEnv("HOME", homeB);
	const worktreeB = join(fixture.path, "machine-b", "other-user", "wt", "task-a");
	await mkdir(worktreeB, { recursive: true });
	return worktreeB;
}

// B 侧把材料解到一个暂存 home（与上层同一做法），之后直接对同一份暂存 home 反复导入。
async function stageOnMachineB(archivePath: string, stagingDirectoryName = "codex-staging") {
	const { header } = await readPortableFileSetArchiveHeader(archivePath);
	const metadata = peerTaskNativeConversationArchiveMetadataSchema.parse(header.metadata);
	if (metadata.agentId !== "codex") throw new Error("测试材料应是 Codex 会话。");
	const stagingHome = join(fixture.path, "scratch-b", stagingDirectoryName);
	await extractPortableFileSetArchive({ archivePath, targetRootDirectoryPath: stagingHome });
	return { stagingHome, descriptor: metadata.family };
}

function importStagedFamily(
	staged: { stagingHome: string; descriptor: CodexCrossInstanceConversationFamilyDescriptor },
	managed: string,
	options: { importOwnerKey?: string; scratchName?: string } = {},
) {
	return importCodexConversationFamilyFromStagingHome({
		stagingHomeDirectoryPath: staged.stagingHome,
		descriptor: staged.descriptor,
		targetHomeDirectoryPath: managed,
		scratchDirectoryPath: join(fixture.path, "scratch-b", options.scratchName ?? "codex-import"),
		importOwnerKey: options.importOwnerKey ?? "claim-1",
	});
}

function captureRejection(promise: Promise<unknown>) {
	return promise.then(
		() => {
			throw new Error("预期导入被拒绝，但它成功了。");
		},
		(error: unknown) => error,
	);
}

describe.skipIf(process.platform === "win32")("Codex 原生会话族跨实例迁移", () => {
	it("A 只导出本族的行与转录；B 导入受管目录后原生回读一致，身份指向本机路径", async () => {
		const { archivePath, transcriptPath } = await exportFromMachineA();
		const worktreeB = await switchToMachineB();
		const managed = await initializeManagedCodexHome();
		const archiveImportInput = {
			archivePath,
			targetWorktreePath: worktreeB,
			now: 7,
			expectedTaskConversationSessionId: "task-a",
			expectedNativeSessionId: nativeSessionId,
			importOwnerKey: "claim-1",
		};
		const imported = await importPeerTaskNativeConversationArchive({
			...archiveImportInput,
			scratchDirectoryPath: join(fixture.path, "scratch-b"),
		});
		expect(imported.codexConversationStorageHomeDirectoryPath).toBe(managed);
		expect(imported.identity.transcriptPath).toBe(join(managed, ...IMPORTED_TRANSCRIPT_RELATIVE_PATH));
		expect(await readFile(imported.identity.transcriptPath as string, "utf8")).toBe(
			await readFile(transcriptPath, "utf8"),
		);
		const state = readManagedConversationState(managed);
		expect(state.threads).toEqual([{ id: nativeSessionId, rollout_path: imported.identity.transcriptPath }]);
		expect(state.turns).toEqual([{ thread_id: nativeSessionId, turn_id: "turn-1" }]);
		expect(JSON.parse(await readFile(importOwnershipMarkerPath(managed), "utf8"))).toMatchObject({
			schemaVersion: 1,
			importOwnerKey: "claim-1",
			rootNativeSessionId: nativeSessionId,
			familyNativeSessionIds: [nativeSessionId],
			stage: "imported",
		});
		// 重放（激活中断后再导一次）幂等。
		await importPeerTaskNativeConversationArchive({
			...archiveImportInput,
			scratchDirectoryPath: join(fixture.path, "scratch-b-replay"),
			now: 8,
		});
		expect(readManagedConversationState(managed)).toEqual(state);
	});

	it("同一份暂存 home 连续导入两次：第二次只做原生核对、不重复写；同内容不同归属直接复用", async () => {
		const { archivePath } = await exportFromMachineA();
		await switchToMachineB();
		const managed = await initializeManagedCodexHome();
		const staged = await stageOnMachineB(archivePath);
		const first = await importStagedFamily(staged, managed);
		expect(first).toEqual({
			rootTranscriptPath: join(managed, ...IMPORTED_TRANSCRIPT_RELATIVE_PATH),
			alreadyImported: false,
		});
		// 第一次导入已把暂存库的 rollout_path 改写成本机暂存 home 里的路径。
		const stagingState = new Database(join(staged.stagingHome, "state_5.sqlite"), { readonly: true });
		expect(stagingState.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(nativeSessionId)).toEqual({
			rollout_path: join(await realpath(staged.stagingHome), ...IMPORTED_TRANSCRIPT_RELATIVE_PATH),
		});
		stagingState.close();
		const afterFirst = readManagedConversationState(managed);
		expect(afterFirst.threads).toEqual([{ id: nativeSessionId, rollout_path: first.rootTranscriptPath }]);
		const markerAfterFirst = await readFile(importOwnershipMarkerPath(managed), "utf8");

		const second = await importStagedFamily(staged, managed, { scratchName: "codex-import-replay" });
		expect(second).toEqual({ rootTranscriptPath: first.rootTranscriptPath, alreadyImported: true });
		expect(readManagedConversationState(managed)).toEqual(afterFirst);
		expect(await readFile(importOwnershipMarkerPath(managed), "utf8")).toBe(markerAfterFirst);
		// 没有再走复制原语（它会先在 scratch 里留一份备份）。
		expect(existsSync(join(fixture.path, "scratch-b", "codex-import-replay", "import-backup"))).toBe(false);

		// 往返同内容（0 新增轮次，不同认领号 claim-2）：确定性识别为完全一致并直接复用，不重复写。
		const otherOwnerIdentical = await importStagedFamily(staged, managed, {
			importOwnerKey: "claim-2",
			scratchName: "codex-import-other-identical",
		});
		expect(otherOwnerIdentical).toEqual({ rootTranscriptPath: first.rootTranscriptPath, alreadyImported: true });
		expect(readManagedConversationState(managed)).toEqual(afterFirst);
		expect(await readFile(importOwnershipMarkerPath(managed), "utf8")).toBe(markerAfterFirst);
	});

	it("往返严格前缀快进合并成功，原生回读失败时无损回滚原库与原 rollout；真实分叉抛结构化 DivergedError", async () => {
		// 1) 先把初始版本（turn-1）导入目标受管目录，模拟 A→B 前留在 A 的旧副本
		const { archivePath: initialArchive } = await exportFromMachineA();
		const worktreeB = await switchToMachineB();
		const managed = await initializeManagedCodexHome();
		const initialStaged = await stageOnMachineB(initialArchive);
		const first = await importStagedFamily(initialStaged, managed, { importOwnerKey: "claim-initial" });
		const stateBeforeFastForward = readManagedConversationState(managed);
		const rolloutBeforeFastForward = await readFile(first.rootTranscriptPath, "utf8");
		const markerBeforeFastForward = await readFile(importOwnershipMarkerPath(managed), "utf8");

		// 2) 在另一台设备推进 turn-2（严格前缀追加 rollout 与 thread_turns）并导出
		const homeC = join(fixture.path, "home-c");
		const sourceHomeC = join(homeC, ".codex");
		await mkdir(join(sourceHomeC, "sessions", "2026", "11", "28"), { recursive: true });
		const advancedRolloutPath = join(sourceHomeC, ...IMPORTED_TRANSCRIPT_RELATIVE_PATH);
		await writeFile(
			advancedRolloutPath,
			`${rolloutBeforeFastForward}${JSON.stringify({ type: "response_item", payload: { turn: "turn-2" } })}\n`,
		);
		const stateC = new Database(join(sourceHomeC, "state_5.sqlite"));
		stateC.exec(STATE_SCHEMA);
		stateC
			.prepare("INSERT INTO threads VALUES (?, ?, 0, NULL, NULL, NULL, 'paginated', ?)")
			.run(nativeSessionId, advancedRolloutPath, worktreeB);
		stateC.close();
		const historyC = new Database(join(sourceHomeC, "thread_history_1.sqlite"));
		historyC.exec(HISTORY_SCHEMA);
		historyC.prepare("INSERT INTO thread_turns VALUES (?, 'turn-1')").run(nativeSessionId);
		historyC.prepare("INSERT INTO thread_turns VALUES (?, 'turn-2')").run(nativeSessionId);
		historyC.prepare("INSERT INTO thread_items VALUES (?, 'item-1', 'original-history')").run(nativeSessionId);
		historyC.prepare("INSERT INTO thread_items VALUES (?, 'item-2', 'advanced-history')").run(nativeSessionId);
		historyC.close();

		const advancedArchive = join(fixture.path, "codex-advanced.bin");
		await exportPeerTaskNativeConversationArchive({
			summary: {
				taskId: "task-a",
				state: "awaiting_review",
				mode: null,
				agentId: "codex",
				workspacePath: worktreeB,
				pid: null,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: 3,
				reviewReason: "exit",
				exitCode: 0,
				lastHookAt: 4,
				latestHookActivity: null,
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				codexConversationStorageHomeDirectoryPath: sourceHomeC,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "codex",
					nativeSessionId,
					transcriptPath: advancedRolloutPath,
					observedAt: 2,
				},
			} as RuntimeTaskSessionSummary,
			worktreePath: worktreeB,
			outputPath: advancedArchive,
			scratchDirectoryPath: join(fixture.path, "scratch-c"),
		});
		const advancedStaged = await stageOnMachineB(advancedArchive, "codex-staging-advanced");

		// 3) 注入原生回读失败：快进合并必须完整回滚到 turn-1，原 rollout、原 DB 与原 marker 无损
		nativeFaults.refuseThreadReadInHome = managed;
		await expect(
			importStagedFamily(advancedStaged, managed, { importOwnerKey: "claim-return", scratchName: "ff-fail" }),
		).rejects.toThrow("隔离故障注入：原生回读失败");
		expect(readManagedConversationState(managed)).toEqual(stateBeforeFastForward);
		expect(await readFile(first.rootTranscriptPath, "utf8")).toBe(rolloutBeforeFastForward);
		expect(await readFile(importOwnershipMarkerPath(managed), "utf8")).toBe(markerBeforeFastForward);

		// 4) 故障解除后快进合并成功：turn-2 完整落位且备份目录自动清理
		nativeFaults.refuseThreadReadInHome = null;
		const fastForwarded = await importStagedFamily(advancedStaged, managed, {
			importOwnerKey: "claim-return",
			scratchName: "ff-ok",
		});
		expect(fastForwarded.alreadyImported).toBe(false);
		expect(readManagedConversationState(managed).turns).toEqual([
			{ thread_id: nativeSessionId, turn_id: "turn-1" },
			{ thread_id: nativeSessionId, turn_id: "turn-2" },
		]);
		expect(await readFile(first.rootTranscriptPath, "utf8")).toContain("turn-2");

		// 5) 真实分叉：再试图导入更短或字节分叉的版本，必须抛 CodexCrossInstanceConversationDivergedError 且原库无损
		const stateAfterFastForward = readManagedConversationState(managed);
		const divergedError = await captureRejection(
			importStagedFamily(initialStaged, managed, { importOwnerKey: "claim-diverged", scratchName: "ff-diverged" }),
		);
		expect(divergedError).toBeInstanceOf(CodexCrossInstanceConversationDivergedError);
		expect(divergedError).toBeInstanceOf(CodexCrossInstanceConversationAlreadyPresentError);
		expect((divergedError as CodexCrossInstanceConversationDivergedError).divergences[0]?.reason).toBe(
			"target_transcript_longer_than_incoming",
		);
		expect(readManagedConversationState(managed)).toEqual(stateAfterFastForward);
	});

	it("queue_1.sqlite 含 queued_items 触发器与冲突 AUTOINCREMENT revision 时跨机导入无冲突", async () => {
		const QUEUE_SCHEMA = `
			CREATE TABLE _sqlx_migrations (version INTEGER PRIMARY KEY, checksum BLOB);
			INSERT INTO _sqlx_migrations VALUES (1, X'01');
			CREATE TABLE queued_items (
				id TEXT PRIMARY KEY NOT NULL,
				thread_id TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				queue_order INTEGER NOT NULL,
				created_at_ms INTEGER NOT NULL,
				updated_at_ms INTEGER NOT NULL
			);
			CREATE UNIQUE INDEX queued_items_thread_order_idx ON queued_items(thread_id, queue_order);
			CREATE TABLE queued_thread_revisions (
				revision INTEGER PRIMARY KEY AUTOINCREMENT,
				thread_id TEXT NOT NULL UNIQUE
			);
			CREATE TRIGGER queued_items_revision_after_insert
			AFTER INSERT ON queued_items
			BEGIN
				INSERT INTO queued_thread_revisions (thread_id)
				VALUES (NEW.thread_id)
				ON CONFLICT(thread_id) DO UPDATE
				SET revision = (SELECT COALESCE(MAX(revision), 0) + 1 FROM queued_thread_revisions);
			END;
			CREATE TRIGGER queued_items_revision_after_delete
			AFTER DELETE ON queued_items
			BEGIN
				INSERT INTO queued_thread_revisions (thread_id)
				VALUES (OLD.thread_id)
				ON CONFLICT(thread_id) DO UPDATE
				SET revision = (SELECT COALESCE(MAX(revision), 0) + 1 FROM queued_thread_revisions);
			END;
		`;
		const homeA = join(fixture.path, "home-q-a");
		vi.stubEnv("HOME", homeA);
		vi.stubEnv("CODEX_HOME", "");
		const worktreeA = join(fixture.path, "machine-q-a", "wt");
		await mkdir(worktreeA, { recursive: true });
		const sourceHome = join(homeA, ".codex");
		const transcriptPath = await createSourceCodexHome(sourceHome, worktreeA);
		const sourceQueue = new Database(join(sourceHome, "queue_1.sqlite"));
		sourceQueue.exec(QUEUE_SCHEMA);
		sourceQueue
			.prepare("INSERT INTO queued_items VALUES ('q1', ?, '{\"text\":\"queued\"}', 1, 100, 100)")
			.run(nativeSessionId);
		sourceQueue.close();

		const archivePath = join(fixture.path, "codex-queue.bin");
		await exportPeerTaskNativeConversationArchive({
			summary: {
				taskId: "task-q",
				state: "awaiting_review",
				mode: null,
				agentId: "codex",
				workspacePath: worktreeA,
				pid: null,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: 3,
				reviewReason: "exit",
				exitCode: 0,
				lastHookAt: 4,
				latestHookActivity: null,
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				codexConversationStorageHomeDirectoryPath: sourceHome,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "codex",
					nativeSessionId,
					transcriptPath,
					observedAt: 1,
				},
			} as RuntimeTaskSessionSummary,
			worktreePath: worktreeA,
			outputPath: archivePath,
			scratchDirectoryPath: join(fixture.path, "scratch-q-a"),
		});

		const worktreeB = await switchToMachineB();
		const managed = await initializeManagedCodexHome();
		// 在目标机预置一条无关线程占用 revision=1，制造跨机 AUTOINCREMENT 主键撞车
		const targetQueue = new Database(join(managed, "queue_1.sqlite"));
		targetQueue.exec(QUEUE_SCHEMA);
		targetQueue
			.prepare("INSERT INTO queued_items VALUES ('other-q', ?, '{\"text\":\"other\"}', 1, 50, 50)")
			.run(unrelatedSessionId);
		targetQueue.close();

		const imported = await importPeerTaskNativeConversationArchive({
			archivePath,
			targetWorktreePath: worktreeB,
			scratchDirectoryPath: join(fixture.path, "scratch-q-b"),
			now: 99,
			expectedTaskConversationSessionId: "task-q",
			expectedNativeSessionId: nativeSessionId,
			importOwnerKey: "claim-queue-1",
		});
		expect(imported.identity.nativeSessionId).toBe(nativeSessionId);
		const verifyQueue = new Database(join(managed, "queue_1.sqlite"), { readonly: true });
		try {
			const items = verifyQueue.prepare("SELECT id, thread_id FROM queued_items ORDER BY id").all() as Array<{
				id: string;
				thread_id: string;
			}>;
			expect(items).toEqual([
				{ id: "other-q", thread_id: unrelatedSessionId },
				{ id: "q1", thread_id: nativeSessionId },
			]);
			const revisions = verifyQueue
				.prepare("SELECT thread_id FROM queued_thread_revisions ORDER BY thread_id")
				.all() as Array<{ thread_id: string }>;
			expect(revisions.map((r) => r.thread_id).sort()).toEqual([nativeSessionId, unrelatedSessionId].sort());
		} finally {
			verifyQueue.close();
		}
	});

	it("原生回读核对失败：撤回本族写下的行、转录与归属标记；之后正常导入成功", async () => {
		const { archivePath } = await exportFromMachineA();
		await switchToMachineB();
		const managed = await initializeManagedCodexHome();
		const staged = await stageOnMachineB(archivePath);
		const before = readManagedConversationState(managed);
		expect(before.threads).toEqual([]);
		nativeFaults.refuseThreadReadInHome = managed;
		await expect(importStagedFamily(staged, managed)).rejects.toThrow("隔离故障注入：原生回读失败");
		expect(readManagedConversationState(managed)).toEqual(before);

		nativeFaults.refuseThreadReadInHome = null;
		const imported = await importStagedFamily(staged, managed);
		expect(imported.alreadyImported).toBe(false);
		const state = readManagedConversationState(managed);
		expect(state.threads).toEqual([{ id: nativeSessionId, rollout_path: imported.rootTranscriptPath }]);
		expect(state.turns).toEqual([{ thread_id: nativeSessionId, turn_id: "turn-1" }]);
		expect(state.items).toEqual([{ thread_id: nativeSessionId, item_id: "item-1" }]);
		expect(state.sessionFiles).toEqual([IMPORTED_TRANSCRIPT_RELATIVE_PATH.slice(1).join("/")]);
	});

	it("上一轮中断在「导入中」：同一归属先撤回残留再从头导入；其他归属不覆盖", async () => {
		const { archivePath } = await exportFromMachineA();
		await switchToMachineB();
		const managed = await initializeManagedCodexHome();
		const staged = await stageOnMachineB(archivePath);
		await importStagedFamily(staged, managed);
		const imported = readManagedConversationState(managed);
		// 模拟核对通过后、标记改成「已导入」前进程中断。
		const marker = JSON.parse(await readFile(importOwnershipMarkerPath(managed), "utf8"));
		await writeFile(importOwnershipMarkerPath(managed), JSON.stringify({ ...marker, stage: "importing" }));

		const otherOwner = await captureRejection(importStagedFamily(staged, managed, { importOwnerKey: "claim-2" }));
		expect(otherOwner).toBeInstanceOf(CodexCrossInstanceConversationAlreadyPresentError);
		expect((otherOwner as Error).message).toContain("中断");

		const replay = await importStagedFamily(staged, managed, { scratchName: "codex-import-replay" });
		expect(replay.alreadyImported).toBe(false);
		expect(readManagedConversationState(managed)).toEqual(imported);
		expect(JSON.parse(await readFile(importOwnershipMarkerPath(managed), "utf8"))).toMatchObject({
			importOwnerKey: "claim-1",
			stage: "imported",
			createdAt: marker.createdAt,
		});
	});

	it("本机还没有 Codex 懒建的 thread_history_1、state_5 迁移记录一致时：按来源结构建出这个库并导入", async () => {
		const { archivePath } = await exportFromMachineA();
		await switchToMachineB();
		const managed = await initializeManagedCodexHome({ historySchema: null });
		const staged = await stageOnMachineB(archivePath);
		const result = await importStagedFamily(staged, managed);
		expect(result.alreadyImported).toBe(false);
		const history = new Database(join(managed, "thread_history_1.sqlite"), { readonly: true });
		const turns = history.prepare("SELECT thread_id, turn_id FROM thread_turns").all();
		history.close();
		expect(turns).toEqual([{ thread_id: nativeSessionId, turn_id: "turn-1" }]);
	});

	it.each([
		{
			name: "本机缺少暂存里有的表",
			managedOptions: { stateSchema: STATE_SCHEMA.replace(THREAD_SPAWN_EDGES_TABLE, "") },
			message: "缺少来源有的表：state_5.sqlite/thread_spawn_edges",
		},
		{
			name: "同名索引的 SQL 不同",
			managedOptions: {
				stateSchema: STATE_SCHEMA.replace(
					THREADS_CWD_INDEX,
					"CREATE INDEX idx_threads_cwd ON threads(cwd, archived);",
				),
			},
			message: "索引结构不同：state_5.sqlite/idx_threads_cwd",
		},
		{
			name: "本机缺少暂存里有的触发器",
			managedOptions: { historySchema: HISTORY_SCHEMA.replace(THREAD_TURNS_CLEANUP_TRIGGER, "") },
			message: "缺少来源有的触发器：thread_history_1.sqlite/thread_turns_cleanup",
		},
		{
			name: "两端迁移记录不同",
			managedOptions: { migrationChecksum: "02" },
			message: "迁移版本不同（state_5.sqlite）",
		},
	])("$name：整体拒绝，本机受管目录一点不写", async ({ managedOptions, message }) => {
		const { archivePath } = await exportFromMachineA();
		await switchToMachineB();
		const managed = await initializeManagedCodexHome(managedOptions);
		const staged = await stageOnMachineB(archivePath);
		const before = readManagedConversationState(managed);
		const error = await captureRejection(importStagedFamily(staged, managed));
		expect(error).toBeInstanceOf(CodexCrossInstanceDatabaseSchemaMismatchError);
		expect((error as Error).message).toContain(message);
		expect(readManagedConversationState(managed)).toEqual(before);
		expect(before.threads).toEqual([]);
		expect(before.markerPresent).toBe(false);
	});

	it.each([
		{
			name: "同 ID 的 threads 行指向另一份转录",
			arrange: async (managed: string) => {
				const otherTranscriptPath = join(
					managed,
					"sessions",
					"2026",
					"10",
					"01",
					`rollout-2026-10-01T00-00-00-${nativeSessionId}.jsonl`,
				);
				await mkdir(join(otherTranscriptPath, ".."), { recursive: true });
				await writeFile(
					otherTranscriptPath,
					`${JSON.stringify({ type: "session_meta", payload: { id: nativeSessionId } })}\n`,
				);
				const state = new Database(join(managed, "state_5.sqlite"));
				state
					.prepare("INSERT INTO threads VALUES (?, ?, 0, NULL, NULL, NULL, 'paginated', '/elsewhere')")
					.run(nativeSessionId, otherTranscriptPath);
				state.close();
			},
			trace: "state_5.sqlite/threads",
		},
		{
			name: "目标转录路径上已有文件",
			arrange: async (managed: string) => {
				const path = join(managed, ...IMPORTED_TRANSCRIPT_RELATIVE_PATH);
				await mkdir(join(path, ".."), { recursive: true });
				await writeFile(path, `${JSON.stringify({ type: "session_meta", payload: { id: nativeSessionId } })}\n`);
			},
			trace: IMPORTED_TRANSCRIPT_RELATIVE_PATH.join("/"),
		},
		{
			name: "thread_history 里已有同一分段的行",
			arrange: async (managed: string) => {
				const history = new Database(join(managed, "thread_history_1.sqlite"));
				history.prepare("INSERT INTO thread_turns VALUES (?, 'independent-turn')").run(nativeSessionId);
				history.close();
			},
			trace: "thread_history_1.sqlite/thread_turns",
		},
	])("本机已有同 ID 的独立对话且没有本归属的标记（$name）：拒绝且不写入", async ({ arrange, trace }) => {
		const { archivePath } = await exportFromMachineA();
		await switchToMachineB();
		const managed = await initializeManagedCodexHome();
		await arrange(managed);
		const staged = await stageOnMachineB(archivePath);
		const before = readManagedConversationState(managed);
		const error = await captureRejection(importStagedFamily(staged, managed));
		expect(error).toBeInstanceOf(CodexCrossInstanceConversationAlreadyPresentError);
		expect((error as Error).message).toContain("本机已有这段 Codex 对话的另一份副本");
		expect((error as Error).message).toContain(trace);
		expect(readManagedConversationState(managed)).toEqual(before);
		expect(before.markerPresent).toBe(false);
	});

	it("F4：目标机含有独有 thread_items 或 queue_1 queued_items 时，即便 rollout 为严格前缀也判定真实分叉且保留目标数据", async () => {
		const {
			archivePath: initialArchive,
			sourceHome,
			transcriptPath: sourceTranscriptPath,
		} = await exportFromMachineA();
		await switchToMachineB();
		const managed = await initializeManagedCodexHome();
		const initialStaged = await stageOnMachineB(initialArchive, "staged-f4-v1");
		await importStagedFamily(initialStaged, managed, { importOwnerKey: "claim-f4-1" });

		// 在目标机已有 turn-1 下插入目标独有 thread_items
		const targetHistory = new Database(join(managed, "thread_history_1.sqlite"));
		targetHistory
			.prepare("INSERT INTO thread_items VALUES (?, 'target-only-item', '{\"kind\":\"local\"}')")
			.run(nativeSessionId);
		targetHistory.close();

		// 源机追加新内容（严格前缀扩展）
		await writeFile(
			sourceTranscriptPath,
			`${await readFile(sourceTranscriptPath, "utf8")}${JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } })}\n`,
		);
		const sourceHistory = new Database(join(sourceHome, "thread_history_1.sqlite"));
		sourceHistory.prepare("INSERT INTO thread_turns VALUES (?, 'turn-2')").run(nativeSessionId);
		sourceHistory.close();

		const extendedArchive = join(fixture.path, "codex-f4-v2.bin");
		await exportPeerTaskNativeConversationArchive({
			summary: {
				taskId: "task-f4",
				state: "awaiting_review",
				mode: null,
				agentId: "codex",
				workspacePath: join(fixture.path, "machine-a", "worktree"),
				pid: null,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: 3,
				reviewReason: "exit",
				exitCode: 0,
				lastHookAt: 4,
				latestHookActivity: null,
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				codexConversationStorageHomeDirectoryPath: sourceHome,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "codex",
					nativeSessionId,
					transcriptPath: sourceTranscriptPath,
					observedAt: 1,
				},
			} as RuntimeTaskSessionSummary,
			worktreePath: join(fixture.path, "machine-a", "worktree"),
			outputPath: extendedArchive,
			scratchDirectoryPath: join(fixture.path, "scratch-f4-v2"),
		});
		const extendedStaged = await stageOnMachineB(extendedArchive, "staged-f4-v2");
		const before = readManagedConversationState(managed);

		const error = await captureRejection(
			importStagedFamily(extendedStaged, managed, { importOwnerKey: "claim-f4-2", scratchName: "ff-f4-item" }),
		);
		expect(error).toBeInstanceOf(CodexCrossInstanceConversationDivergedError);
		expect(
			(error as CodexCrossInstanceConversationDivergedError).divergences.some(
				(d) => d.reason === "target_has_extra_database_state",
			),
		).toBe(true);
		expect(readManagedConversationState(managed)).toEqual(before);

		// 清除独有 thread_items，改为在目标机 queue_1.sqlite 写入独有 queued_items：同样必须拒绝分叉并保留排队消息
		const cleanupHistory = new Database(join(managed, "thread_history_1.sqlite"));
		cleanupHistory.prepare("DELETE FROM thread_items WHERE item_id = 'target-only-item'").run();
		cleanupHistory.close();
		const QUEUE_SQL = `
			CREATE TABLE _sqlx_migrations (version INTEGER PRIMARY KEY, checksum BLOB);
			INSERT INTO _sqlx_migrations VALUES (1, X'01');
			CREATE TABLE queued_items (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL);
		`;
		const targetQueue = new Database(join(managed, "queue_1.sqlite"));
		targetQueue.exec(QUEUE_SQL);
		targetQueue
			.prepare("INSERT INTO queued_items VALUES ('local-q1', ?, '{\"msg\":\"local\"}')")
			.run(nativeSessionId);
		targetQueue.close();

		const queueError = await captureRejection(
			importStagedFamily(extendedStaged, managed, { importOwnerKey: "claim-f4-3", scratchName: "ff-f4-queue" }),
		);
		expect(queueError).toBeInstanceOf(CodexCrossInstanceConversationDivergedError);
		expect(
			(queueError as CodexCrossInstanceConversationDivergedError).divergences.some(
				(d) => d.reason === "target_has_extra_database_state" && d.detail.includes("queue_1.sqlite"),
			),
		).toBe(true);
		const verifyQueue = new Database(join(managed, "queue_1.sqlite"), { readonly: true });
		expect(verifyQueue.prepare("SELECT id FROM queued_items WHERE thread_id = ?").all(nativeSessionId)).toEqual([
			{ id: "local-q1" },
		]);
		verifyQueue.close();
	});

	it("F5：快进合并删旧写新窗口崩溃（traces 为空但存在 fast_forwarding 标记）时，不同认领不得覆盖标记或丢失备份", async () => {
		const { archivePath } = await exportFromMachineA();
		await switchToMachineB();
		const managed = await initializeManagedCodexHome();
		const staged = await stageOnMachineB(archivePath, "staged-f5");
		// 模拟 claim-ff-1 写完 fast_forwarding 标记并删完旧 traces 后崩溃（此时 traces.length === 0）
		const backupDir = join(managed, "kanban-peer-task-claim-ff-backups", "fake-backup-owner");
		await mkdir(backupDir, { recursive: true });
		await writeFile(join(backupDir, "sentinel.txt"), "original-backup");
		await mkdir(join(importOwnershipMarkerPath(managed), ".."), { recursive: true });
		await writeFile(
			importOwnershipMarkerPath(managed),
			JSON.stringify({
				schemaVersion: 1,
				importOwnerKey: "claim-ff-1",
				rootNativeSessionId: nativeSessionId,
				familyNativeSessionIds: [nativeSessionId],
				stage: "fast_forwarding",
				fastForwardBackupDirectoryPath: backupDir,
				createdAt: 100,
				updatedAt: 200,
			}),
		);

		const error = await captureRejection(
			importStagedFamily(staged, managed, { importOwnerKey: "claim-ff-2", scratchName: "ff-f5-other" }),
		);
		expect(error).toBeInstanceOf(CodexCrossInstanceConversationAlreadyPresentError);
		expect((error as Error).message).toContain("快进合并中途中断");
		// 原 marker 与备份目录毫发无损
		expect(JSON.parse(await readFile(importOwnershipMarkerPath(managed), "utf8")).importOwnerKey).toBe("claim-ff-1");
		expect(await readFile(join(backupDir, "sentinel.txt"), "utf8")).toBe("original-backup");
		await rm(backupDir, { recursive: true, force: true });
	});
});
