// 跨实例认领时 Codex 原生会话族的导出与导入。
//
// 同机迁移（codex-conversation-storage-migration.ts）在一台机器上把会话族从一个 home 搬到受管 home；跨机时两端不共享
// 文件系统，所以拆成两半，中间隔着一个「暂存 home」：
//   A：来源 home 里停写的会话族 → 干净的暂存 home（rollout、分页读取依赖、各库里属于本族的行），用原生 thread/read
//      核对暂存 home 与来源一致；随后暂存 home 作为文件集材料交给 B。
//   B：材料解到 B 的暂存 home → 用同一套原语导入 B 的受管 home，再用原生 thread/read 核对受管 home 与暂存 home 一致。
// 暂存库只含本族的行，表结构与 _sqlx_migrations 从来源复制。来源是另一台机器，材料按不可信输入对待：
// - 结构指纹：导入前逐库核对，暂存里有的库、表、索引、触发器在本机都已存在且 SQL 完全相同，迁移记录也完全相同；
//   否则整体拒绝。复制原语因此在跨机路径上不会建任何结构对象，本机受管库只留本机 Codex 自己建的结构。
//   不比 Codex 版本号——复制原语真正依赖的是两端数据库结构一致。
// - 归属标记：受管 home 是 B 上所有任务共用的，导入要么整族落位，要么一行不留。写入前先登记「导入中」，
//   失败时撤回本族写下的行与转录；成功后改成「已导入」，同一归属（认领）重放时只做核对。
//   本机已有同 ID 的对话却没有本归属的标记时一律不覆盖。
//
// 探针结论（2026-11-28，codex-cli 0.172.0）：rollout 与数据库行在 B 的 home 里时，`codex -C <B 工作树> resume <id>`
// 可以续接，不要求转录里记录的 cwd 与执行目录一致，所以导入后不需要 thread/fork 到新路径。

import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, lstatSync } from "node:fs";
import { copyFile, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { withCodexAppServerRequestConnection } from "../codex-native-session-protocol/codex-app-server-request-connection";
import { lockedFileSystem } from "../fs/locked-file-system";
import { HARNESS_NATIVE_CONVERSATION_DIVERGED_ERROR_BRAND } from "../peer-kanban-instance-access/harness-portability/harness-portability-errors";
import { copyFilePreferringClone } from "../peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";
import { createConsistentCollapsedSqliteSnapshot } from "../peer-kanban-instance-access/task-capsule/sqlite-consistent-snapshot";
import { assertCodexStorageWritablePathInsideHome } from "./codex-conversation-storage-home";
import {
	assertDatabasePathsAreNotSharedLinks,
	assertTranscriptInsideCodexHome,
	countConversationRowsByTable,
	deleteConversationRowsFromDatabase,
	listNativeConversationFamily,
	migrationDatabaseNames,
	readNativeThreadRow,
	resolveConversationRowSelectionId,
	selectConversationTableRows,
	transferConversationDatabases,
	verifyCopiedNativeConversation,
	withConversationFamilyLocks,
} from "./codex-conversation-storage-migration";
import type { CodexNativeConversationFamilyWriterLockGuard } from "./codex-native-thread-writer-lock";
import {
	type CodexPaginatedHistoryRolloutSnapshot,
	copyCodexPaginatedHistoryReadDependencies,
	readCodexPaginatedHistoryLineage,
} from "./codex-paginated-history-lineage";

const nativeIdSchema = z.string().uuid();
const stagingRelativeTranscriptPathSchema = z
	.string()
	.regex(/^sessions\/(?:[^/\0]+\/)*[^/\0]+\.jsonl$/u, "暂存转录路径必须位于 sessions/ 下。")
	.refine((value) => !value.split("/").includes(".."), "暂存转录路径不能含 ..");

export const codexCrossInstanceConversationFamilyDescriptorSchema = z
	.object({
		schemaVersion: z.literal(1),
		rootNativeSessionId: nativeIdSchema,
		members: z
			.array(
				z.object({ nativeSessionId: nativeIdSchema, relativeTranscriptPath: stagingRelativeTranscriptPathSchema }),
			)
			.min(1)
			.max(1000),
	})
	.strict();
export type CodexCrossInstanceConversationFamilyDescriptor = z.infer<
	typeof codexCrossInstanceConversationFamilyDescriptorSchema
>;

// 原生回读只读历史；关掉记忆整理与后台分页迁移，避免它们趁机改写暂存或受管目录。
const READ_ONLY_APP_SERVER_ARGUMENTS = ["--disable", "memories", "--disable", "background_paginated_rollout_migration"];

export class CodexCrossInstanceDatabaseSchemaMismatchError extends Error {}

// 本机受管目录里已有同 ID 的对话，而它不是本归属（本次认领）写下的：例如任务曾从本机迁出，本机还留着旧副本。
export class CodexCrossInstanceConversationAlreadyPresentError extends Error {}

export interface CodexCrossInstanceConversationDivergenceDetail {
	nativeSessionId: string;
	reason:
		| "target_transcript_missing_with_db_traces"
		| "target_transcript_longer_than_incoming"
		| "target_transcript_bytes_diverged"
		| "target_has_extra_family_members"
		| "target_has_extra_history_turns"
		| "target_has_extra_database_state"
		| "target_rollout_path_outside_home";
	detail: string;
}

// 往返或重复认领时检测到目标机已有同 UUID 对话，且并非传入版本的严格前缀（存在真实内容分叉或孤立残留）。
// 继承 CodexCrossInstanceConversationAlreadyPresentError，确保旧调用方的 instanceof 捕获向后兼容，
// 同时携带 HARNESS_NATIVE_CONVERSATION_DIVERGED_ERROR_BRAND，统一归入 HarnessNativeConversationDivergedError。
export class CodexCrossInstanceConversationDivergedError extends CodexCrossInstanceConversationAlreadyPresentError {
	readonly [HARNESS_NATIVE_CONVERSATION_DIVERGED_ERROR_BRAND] = true as const;
	readonly agentId = "codex" as const;

	constructor(
		message: string,
		readonly divergences: readonly CodexCrossInstanceConversationDivergenceDetail[],
	) {
		super(message);
		this.name = "CodexCrossInstanceConversationDivergedError";
	}
}

const importOwnerKeySchema = z.string().min(1).max(512);
const IMPORT_OWNERSHIP_MARKER_DIRECTORY_NAME = "kanban-peer-task-claim-imports";
const FAST_FORWARD_BACKUP_DIRECTORY_NAME = "kanban-peer-task-claim-ff-backups";
const importOwnershipMarkerSchema = z.object({
	schemaVersion: z.literal(1),
	importOwnerKey: importOwnerKeySchema,
	rootNativeSessionId: nativeIdSchema,
	familyNativeSessionIds: z.array(nativeIdSchema).min(1).max(1000),
	stage: z.enum(["importing", "fast_forwarding", "imported"]),
	fastForwardBackupDirectoryPath: z.string().optional(),
	createdAt: z.number(),
	updatedAt: z.number(),
});
type CodexCrossInstanceImportOwnershipMarker = z.infer<typeof importOwnershipMarkerSchema>;

const fastForwardBackupManifestSchema = z.object({
	schemaVersion: z.literal(1),
	rootNativeSessionId: nativeIdSchema,
	databaseNames: z.array(z.string()),
	rollouts: z.array(
		z.object({
			nativeSessionId: nativeIdSchema,
			originalTargetTranscriptPath: z.string(),
			backupFileName: z.string(),
		}),
	),
	extraTargetHistorySegmentIds: z.array(nativeIdSchema).optional(),
	previousOwnershipMarker: importOwnershipMarkerSchema.nullable().optional(),
});
type FastForwardBackupManifest = z.infer<typeof fastForwardBackupManifestSchema>;

function toPosixRelativePath(path: string) {
	return path.split(sep).join("/");
}

async function pathExists(path: string) {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

// 暂存库在打包前收拢成单个文件：WAL 合并回主库并切回 DELETE 日志模式，材料里只需要带 *.sqlite 本身。
function collapseStagingDatabaseIntoSingleFile(path: string) {
	const database = new Database(path, { fileMustExist: true });
	try {
		database.pragma("wal_checkpoint(TRUNCATE)");
		database.pragma("journal_mode = DELETE");
	} finally {
		database.close();
	}
}

export async function exportStoppedCodexConversationFamilyIntoStagingHome(input: {
	sourceHomeDirectoryPath: string;
	nativeSessionId: string;
	stagingHomeDirectoryPath: string;
	scratchDirectoryPath: string;
	binary?: string;
}): Promise<{ descriptor: CodexCrossInstanceConversationFamilyDescriptor; stagingRelativeFilePaths: string[] }> {
	nativeIdSchema.parse(input.nativeSessionId);
	const binary = input.binary ?? "codex";
	// 与同机迁移同口径：库里记的转录路径按原样比，物理位置再按 realpath 比一次。
	const sourceHome = resolve(input.sourceHomeDirectoryPath);
	// 重试时从空目录重来：暂存 home 只是材料的中间形态。
	await rm(input.stagingHomeDirectoryPath, { recursive: true, force: true });
	await mkdir(input.stagingHomeDirectoryPath, { recursive: true, mode: 0o700 });
	const stagingHome = await realpath(input.stagingHomeDirectoryPath);
	const family = listNativeConversationFamily(sourceHome, input.nativeSessionId);
	const members: CodexCrossInstanceConversationFamilyDescriptor["members"] = [];
	await withConversationFamilyLocks(sourceHome, [...family].sort(), async (writerLockGuard) => {
		await assertDatabasePathsAreNotSharedLinks(sourceHome);
		const copied: Array<{ nativeSessionId: string; stagingTranscriptPath: string }> = [];
		for (const member of family) {
			const row = readNativeThreadRow(sourceHome, member);
			const sourceTranscriptPath = String(row.rollout_path);
			const child = assertTranscriptInsideCodexHome(sourceHome, sourceTranscriptPath);
			assertTranscriptInsideCodexHome(await realpath(sourceHome), await realpath(sourceTranscriptPath));
			const relativeTranscriptPath = stagingRelativeTranscriptPathSchema.parse(
				toPosixRelativePath(child).replace(/^archived_sessions(?=\/)/u, "sessions"),
			);
			const stagingTranscriptPath = join(stagingHome, ...relativeTranscriptPath.split("/"));
			await mkdir(dirname(stagingTranscriptPath), { recursive: true, mode: 0o700 });
			const lineage = await readCodexPaginatedHistoryLineage(sourceHome, sourceTranscriptPath, member);
			await transferConversationDatabases({
				sourceHome,
				targetHome: stagingHome,
				historyRolloutSegmentId: lineage[0].rolloutSegmentId,
				nativeSessionId: member,
				targetTranscriptPath: stagingTranscriptPath,
				backupDirectoryPath: join(input.scratchDirectoryPath, "export-backup", member),
				replaceExisting: false,
				writerLockGuard,
			});
			await copyCodexPaginatedHistoryReadDependencies({
				sourceHome,
				targetHome: stagingHome,
				lineage,
				ownedNativeSessionIds: family,
				writerLockGuard,
			});
			writerLockGuard.assertWriterLocksStillValid();
			await copyFile(sourceTranscriptPath, stagingTranscriptPath, constants.COPYFILE_EXCL);
			copied.push({ nativeSessionId: member, stagingTranscriptPath });
			members.push({ nativeSessionId: member, relativeTranscriptPath });
		}
		for (const item of copied)
			await verifyCopiedNativeConversation(
				binary,
				stagingHome,
				{
					nativeSessionId: item.nativeSessionId,
					sourceHomeDirectoryPath: sourceHome,
					targetTranscriptPath: item.stagingTranscriptPath,
				},
				writerLockGuard,
			);
	});
	const stagingRelativeFilePaths: string[] = [];
	for (const name of migrationDatabaseNames) {
		const databasePath = join(stagingHome, name);
		if (!(await pathExists(databasePath))) continue;
		collapseStagingDatabaseIntoSingleFile(databasePath);
		stagingRelativeFilePaths.push(name);
	}
	return {
		descriptor: codexCrossInstanceConversationFamilyDescriptorSchema.parse({
			schemaVersion: 1,
			rootNativeSessionId: input.nativeSessionId,
			members,
		}),
		stagingRelativeFilePaths,
	};
}

/**
 * 在线一致性快照模式（面向 Task Capsule v1 非冻结快照 / 外部增量备份）：
 * 先通过只读 SQLite Online Backup API 将源 home 各库拷贝到隔离暂存目录（绝不向源库写 WAL checkpoint、
 * 绝不抢占活进程的 writer lock），再按会话族抽取该族的库行、rollout 与分页读取依赖到 stagingHome 并折叠 WAL。
 */
export async function exportConsistentCodexConversationFamilySnapshotIntoStagingHome(input: {
	sourceHomeDirectoryPath: string;
	nativeSessionId: string;
	stagingHomeDirectoryPath: string;
	scratchDirectoryPath: string;
	createConsistentSqliteSnapshot?: typeof createConsistentCollapsedSqliteSnapshot;
}): Promise<{ descriptor: CodexCrossInstanceConversationFamilyDescriptor; stagingRelativeFilePaths: string[] }> {
	nativeIdSchema.parse(input.nativeSessionId);
	const sourceHome = resolve(input.sourceHomeDirectoryPath);
	const sourceHomeReal = await realpath(sourceHome);
	await assertDatabasePathsAreNotSharedLinks(sourceHome);
	await rm(input.stagingHomeDirectoryPath, { recursive: true, force: true });
	await mkdir(input.stagingHomeDirectoryPath, { recursive: true, mode: 0o700 });
	const stagingHome = await realpath(input.stagingHomeDirectoryPath);

	const readonlySnapshotHome = join(input.scratchDirectoryPath, `codex-readonly-snapshot-${randomUUID()}`);
	await mkdir(readonlySnapshotHome, { recursive: true, mode: 0o700 });
	const snapshotSqlite = input.createConsistentSqliteSnapshot ?? createConsistentCollapsedSqliteSnapshot;
	const noopReadOnlyGuard: CodexNativeConversationFamilyWriterLockGuard = {
		assertWriterLocksStillValid: () => undefined,
	};

	try {
		for (const name of migrationDatabaseNames) {
			const sourceDbPath = join(sourceHome, name);
			if (!(await pathExists(sourceDbPath))) {
				if (name === "state_5.sqlite") {
					throw new Error("Codex 会话主库 state_5.sqlite 不存在，无法导出一致快照。");
				}
				continue;
			}
			await snapshotSqlite({
				sourceDbPath,
				stagingDbPath: join(readonlySnapshotHome, name),
				allowedSourceRootDirectoryPath: sourceHomeReal,
			});
		}

		const family = listNativeConversationFamily(readonlySnapshotHome, input.nativeSessionId);
		const members: CodexCrossInstanceConversationFamilyDescriptor["members"] = [];
		for (const member of family) {
			const row = readNativeThreadRow(readonlySnapshotHome, member);
			const sourceTranscriptPath = String(row.rollout_path);
			const child = assertTranscriptInsideCodexHome(sourceHome, sourceTranscriptPath);
			assertTranscriptInsideCodexHome(sourceHomeReal, await realpath(sourceTranscriptPath));
			const relativeTranscriptPath = stagingRelativeTranscriptPathSchema.parse(
				toPosixRelativePath(child).replace(/^archived_sessions(?=\/)/u, "sessions"),
			);
			const stagingTranscriptPath = join(stagingHome, ...relativeTranscriptPath.split("/"));
			await mkdir(dirname(stagingTranscriptPath), { recursive: true, mode: 0o700 });
			const lineage = await readCodexPaginatedHistoryLineage(sourceHome, sourceTranscriptPath, member);
			await transferConversationDatabases({
				sourceHome: readonlySnapshotHome,
				targetHome: stagingHome,
				historyRolloutSegmentId: lineage[0].rolloutSegmentId,
				nativeSessionId: member,
				targetTranscriptPath: stagingTranscriptPath,
				backupDirectoryPath: join(input.scratchDirectoryPath, "export-snapshot-backup", member),
				replaceExisting: false,
				writerLockGuard: noopReadOnlyGuard,
			});
			await copyCodexPaginatedHistoryReadDependencies({
				sourceHome,
				targetHome: stagingHome,
				lineage,
				ownedNativeSessionIds: family,
				writerLockGuard: noopReadOnlyGuard,
			});
			await copyFile(sourceTranscriptPath, stagingTranscriptPath, constants.COPYFILE_EXCL);
			members.push({ nativeSessionId: member, relativeTranscriptPath });
		}

		const stagingRelativeFilePaths: string[] = [];
		for (const name of migrationDatabaseNames) {
			const databasePath = join(stagingHome, name);
			if (!(await pathExists(databasePath))) continue;
			collapseStagingDatabaseIntoSingleFile(databasePath);
			stagingRelativeFilePaths.push(name);
		}
		return {
			descriptor: codexCrossInstanceConversationFamilyDescriptorSchema.parse({
				schemaVersion: 1,
				rootNativeSessionId: input.nativeSessionId,
				members,
			}),
			stagingRelativeFilePaths,
		};
	} finally {
		await rm(readonlySnapshotHome, { recursive: true, force: true }).catch(() => undefined);
	}
}

// 只收暂存 home 里属于会话材料的文件：rollout、分页读取依赖，以及各库主文件。原生回读时 Codex 自己生成的日志库等不带。
export function isCodexStagingHomeRelativePathPartOfConversationMaterial(relativePath: string) {
	if (relativePath.endsWith(".pending-write")) return false;
	if ((migrationDatabaseNames as readonly string[]).includes(relativePath)) return true;
	return relativePath.startsWith("sessions/") || relativePath.startsWith("archived_sessions/");
}

function quoteSqliteIdentifier(identifier: string) {
	return `"${identifier.replaceAll('"', '""')}"`;
}

function describeError(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

interface CodexDatabaseSchemaObject {
	type: string;
	name: string;
	sql: string;
}

const SCHEMA_OBJECT_LABELS: Readonly<Record<string, string>> = { table: "表", index: "索引", trigger: "触发器" };

// 表、索引、触发器按「类型:名称」登记（触发器与表、索引不共用命名空间）。sqlite_sequence 由 SQLite 自己维护，复制原语也不碰它；
// sql 为 NULL 的是约束隐含的自动索引，随表定义一起比较。
function readSchemaObjects(database: Database.Database) {
	const objects = new Map<string, CodexDatabaseSchemaObject>();
	for (const object of database
		.prepare(
			"SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND sql IS NOT NULL AND name != 'sqlite_sequence'",
		)
		.all() as CodexDatabaseSchemaObject[])
		objects.set(`${object.type}:${object.name}`, object);
	return objects;
}

// 迁移记录按版本逐行比较。installed_on 与 execution_time 是各机执行迁移的时刻与耗时，两台机器天然不同，不参与比较；
// 其余列（版本、描述、成功标记、校验和等）必须完全相同。
function readMigrationRecords(database: Database.Database) {
	const columns = (database.prepare("PRAGMA table_info(_sqlx_migrations)").all() as { name: string }[])
		.map((column) => column.name)
		.filter((name) => name !== "installed_on" && name !== "execution_time");
	return JSON.stringify(
		database
			.prepare(`SELECT ${columns.map(quoteSqliteIdentifier).join(", ")} FROM _sqlx_migrations ORDER BY version`)
			.all()
			.map((row) => JSON.stringify(row, (_key, value) => (Buffer.isBuffer(value) ? value.toString("hex") : value))),
	);
}

// 材料解包只产出普通文件；暂存库是软链或目录说明暂存 home 被动过，按结构不符拒绝（否则后面改写暂存库会写到别处）。
function isStagingDatabasePresent(path: string) {
	try {
		if (!lstatSync(path).isFile())
			throw new CodexCrossInstanceDatabaseSchemaMismatchError(`会话材料里的 ${basename(path)} 不是普通文件。`);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function listStagingDatabaseNames(stagingHome: string) {
	const names = migrationDatabaseNames.filter((name) => isStagingDatabasePresent(join(stagingHome, name)));
	if (!names.includes("state_5.sqlite"))
		throw new CodexCrossInstanceDatabaseSchemaMismatchError("会话材料里没有 state_5.sqlite。");
	return names;
}

// Codex 懒建的库：本机 Codex 初始化时不建，第一次写分页历史时才建（codex-cli 0.172.0 实测）。B 升级后还没跑过
// Codex 就认领时本机会缺它。只在两端 state_5 的迁移记录完全一致（同一代存储结构）时，允许复制原语按来源的结构建这一个库；
// 其余情况仍从严。
const LAZILY_CREATED_CODEX_DATABASE_NAMES: ReadonlySet<string> = new Set(["thread_history_1.sqlite"]);

function doStateDatabaseMigrationRecordsMatch(stagingHome: string, targetHome: string) {
	const targetPath = join(targetHome, "state_5.sqlite");
	if (!existsSync(targetPath)) return false;
	const staging = new Database(join(stagingHome, "state_5.sqlite"), { readonly: true, fileMustExist: true });
	try {
		const target = new Database(targetPath, { readonly: true, fileMustExist: true });
		try {
			return readMigrationRecords(staging) === readMigrationRecords(target);
		} finally {
			target.close();
		}
	} finally {
		staging.close();
	}
}

function isMissingTargetDatabaseCreatableFromStaging(name: string, stagingHome: string, targetHome: string) {
	return (
		LAZILY_CREATED_CODEX_DATABASE_NAMES.has(name) && doStateDatabaseMigrationRecordsMatch(stagingHome, targetHome)
	);
}

// 导入前整体严格核对，不写任何东西：暂存里有的每个库本机都有；两边都有迁移记录且完全相同；暂存库里的每张表、
// 每个索引与触发器在本机都存在、同名且 SQL 完全相同。这样复制原语只往本机已有的结构里写行，不会建表、建索引、
// 建触发器，也不会把来源的迁移记录抄进本机。本机比暂存多出的对象不受影响。
export function assertCodexStagingDatabaseSchemasMatchTarget(stagingHome: string, targetHome: string) {
	for (const name of listStagingDatabaseNames(stagingHome)) {
		const targetPath = join(targetHome, name);
		if (!existsSync(targetPath) && isMissingTargetDatabaseCreatableFromStaging(name, stagingHome, targetHome))
			continue;
		if (!existsSync(targetPath))
			throw new CodexCrossInstanceDatabaseSchemaMismatchError(
				`本机 Codex 存储没有 ${name}，与来源的存储结构不一致，未导入。`,
			);
		const staging = new Database(join(stagingHome, name), { readonly: true, fileMustExist: true });
		try {
			const target = new Database(targetPath, { readonly: true, fileMustExist: true });
			try {
				const stagingObjects = readSchemaObjects(staging);
				const targetObjects = readSchemaObjects(target);
				if (!stagingObjects.has("table:_sqlx_migrations"))
					throw new CodexCrossInstanceDatabaseSchemaMismatchError(
						`会话材料里的 ${name} 没有迁移记录（_sqlx_migrations），无法确认结构版本，未导入。`,
					);
				if (!targetObjects.has("table:_sqlx_migrations"))
					throw new CodexCrossInstanceDatabaseSchemaMismatchError(
						`本机 Codex 存储的 ${name} 没有迁移记录（_sqlx_migrations），无法确认结构版本，未导入。`,
					);
				for (const [key, object] of stagingObjects) {
					const label = SCHEMA_OBJECT_LABELS[object.type] ?? object.type;
					const present = targetObjects.get(key);
					if (!present)
						throw new CodexCrossInstanceDatabaseSchemaMismatchError(
							`本机 Codex 数据库缺少来源有的${label}：${name}/${object.name}，两端 Codex 版本可能不一致。`,
						);
					if (present.sql !== object.sql)
						throw new CodexCrossInstanceDatabaseSchemaMismatchError(
							`来源与本机 Codex 数据库的${label}结构不同：${name}/${object.name}。`,
						);
				}
				if (readMigrationRecords(staging) !== readMigrationRecords(target))
					throw new CodexCrossInstanceDatabaseSchemaMismatchError(
						`来源与本机 Codex 数据库迁移版本不同（${name}），两端 Codex 版本可能不一致。`,
					);
			} finally {
				target.close();
			}
		} finally {
			staging.close();
		}
	}
}

// 本机从没跑过 Codex（或缺暂存里有的某个库）时：起一次 app-server 让本机 Codex 用自己的迁移建库，
// 绝不拿来源的表结构建库（那会把来源版本的结构塞进本机 Codex 的存储）。建完仍缺就按结构不符拒绝。
async function ensureTargetCodexStorageInitialized(binary: string, stagingHome: string, targetHome: string) {
	const requiredNames = listStagingDatabaseNames(stagingHome);
	const listMissingNames = async () => {
		const missing: string[] = [];
		for (const name of requiredNames)
			if (
				!(await pathExists(join(targetHome, name))) &&
				!isMissingTargetDatabaseCreatableFromStaging(name, stagingHome, targetHome)
			)
				missing.push(name);
		return missing;
	};
	if (!(await listMissingNames()).length) return;
	await withCodexAppServerRequestConnection(
		{
			binary,
			workingDirectory: targetHome,
			codexConversationStorageHomeDirectoryPath: targetHome,
			argumentsBeforeSubcommand: READ_ONLY_APP_SERVER_ARGUMENTS,
		},
		async () => undefined,
	);
	const missing = await listMissingNames();
	if (missing.length)
		throw new CodexCrossInstanceDatabaseSchemaMismatchError(
			`本机 Codex 存储初始化后仍没有 ${missing.join("、")}，与来源的存储结构不一致，未导入。`,
		);
}

// 暂存库的 threads.rollout_path 记的是来源机器上暂存 home 的绝对路径；解到本机后改指本机暂存 home 里的同一相对路径，
// 原生回读才能在暂存 home 上定位转录。只改本族的行，别的列不动。重复执行结果相同。
function rebaseStagingThreadRolloutPaths(
	stagingHome: string,
	descriptor: CodexCrossInstanceConversationFamilyDescriptor,
) {
	const database = new Database(join(stagingHome, "state_5.sqlite"), { fileMustExist: true });
	try {
		const update = database.prepare("UPDATE threads SET rollout_path = ? WHERE id = ?");
		database.transaction(() => {
			for (const member of descriptor.members) {
				const changed = update.run(
					join(stagingHome, ...member.relativeTranscriptPath.split("/")),
					member.nativeSessionId,
				);
				if (changed.changes !== 1) throw new Error("暂存库里缺少会话族成员的记录。");
			}
		})();
	} finally {
		database.close();
	}
}

function importOwnershipMarkerPath(targetHome: string, rootNativeSessionId: string) {
	return join(targetHome, IMPORT_OWNERSHIP_MARKER_DIRECTORY_NAME, `${rootNativeSessionId}.json`);
}

async function readImportOwnershipMarker(targetHome: string, rootNativeSessionId: string) {
	const path = importOwnershipMarkerPath(targetHome, rootNativeSessionId);
	await assertCodexStorageWritablePathInsideHome(targetHome, path);
	let contents: string;
	try {
		contents = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	let marker: CodexCrossInstanceImportOwnershipMarker | undefined;
	try {
		marker = importOwnershipMarkerSchema.parse(JSON.parse(contents));
	} catch {
		// 落到下面统一报错。
	}
	if (!marker || marker.rootNativeSessionId !== rootNativeSessionId)
		throw new Error("这段 Codex 对话的跨实例导入归属标记无法识别，保留现场。");
	return marker;
}

async function writeImportOwnershipMarker(
	targetHome: string,
	marker: CodexCrossInstanceImportOwnershipMarker,
	writerLockGuard: CodexNativeConversationFamilyWriterLockGuard,
) {
	const path = importOwnershipMarkerPath(targetHome, marker.rootNativeSessionId);
	writerLockGuard.assertWriterLocksStillValid();
	await assertCodexStorageWritablePathInsideHome(targetHome, path);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	writerLockGuard.assertWriterLocksStillValid();
	await lockedFileSystem.writeJsonFileAtomic(path, marker, { lock: null, durable: true, fileMode: 0o600 });
	writerLockGuard.assertWriterLocksStillValid();
}

async function removeImportOwnershipMarker(
	targetHome: string,
	rootNativeSessionId: string,
	writerLockGuard: CodexNativeConversationFamilyWriterLockGuard,
) {
	const path = importOwnershipMarkerPath(targetHome, rootNativeSessionId);
	writerLockGuard.assertWriterLocksStillValid();
	await assertCodexStorageWritablePathInsideHome(targetHome, path);
	await rm(path, { force: true });
}

interface StagedConversationFamilyMember {
	nativeSessionId: string;
	stagingTranscriptPath: string;
	targetTranscriptPath: string;
	// thread_history 的行按当前 rollout 分段 ID 记账，可能不等于原生 ID。
	historyRolloutSegmentId: string;
	lineage: CodexPaginatedHistoryRolloutSnapshot[];
}

// 只读暂存 home：定出每个成员在两边的转录路径与 history 分段。
async function planStagedFamilyImport(
	stagingHome: string,
	targetHome: string,
	descriptor: CodexCrossInstanceConversationFamilyDescriptor,
) {
	const members: StagedConversationFamilyMember[] = [];
	for (const member of descriptor.members) {
		const stagingTranscriptPath = join(stagingHome, ...member.relativeTranscriptPath.split("/"));
		const targetTranscriptPath = join(targetHome, ...member.relativeTranscriptPath.split("/"));
		await assertCodexStorageWritablePathInsideHome(targetHome, targetTranscriptPath);
		const lineage = await readCodexPaginatedHistoryLineage(
			stagingHome,
			stagingTranscriptPath,
			member.nativeSessionId,
		);
		members.push({
			nativeSessionId: member.nativeSessionId,
			stagingTranscriptPath,
			targetTranscriptPath,
			historyRolloutSegmentId: lineage[0].rolloutSegmentId,
			lineage,
		});
	}
	return members;
}

function conversationRowSelectionIdOf(databaseName: string, member: StagedConversationFamilyMember) {
	return resolveConversationRowSelectionId(databaseName, member.nativeSessionId, member.historyRolloutSegmentId);
}

// 本族成员在目标里的痕迹：各库里按复制原语同一规则选得出的行（thread_history 按分段 ID），以及目标转录路径上的文件。
// 祖先分段的分页读取依赖按祖先的分段 ID 记账，不算本族痕迹。
async function listFamilyTracesInTargetHome(targetHome: string, members: readonly StagedConversationFamilyMember[]) {
	const traces = new Set<string>();
	for (const name of migrationDatabaseNames) {
		const path = join(targetHome, name);
		if (!(await pathExists(path))) continue;
		const database = new Database(path, { readonly: true, fileMustExist: true });
		try {
			for (const member of members)
				for (const tableName of countConversationRowsByTable(
					database,
					name,
					conversationRowSelectionIdOf(name, member),
				).keys())
					traces.add(`${name}/${tableName}`);
		} finally {
			database.close();
		}
	}
	for (const member of members)
		if (await pathExists(member.targetTranscriptPath))
			traces.add(toPosixRelativePath(relative(targetHome, member.targetTranscriptPath)));
	return [...traces];
}

// 已导入的重放：每个成员的 threads 行都指向目标转录，且转录在位。
async function isFamilyFullyPresentInTargetHome(
	targetHome: string,
	members: readonly StagedConversationFamilyMember[],
) {
	const database = new Database(join(targetHome, "state_5.sqlite"), { readonly: true, fileMustExist: true });
	try {
		const select = database.prepare("SELECT rollout_path FROM threads WHERE id = ?");
		for (const member of members) {
			const row = select.get(member.nativeSessionId) as { rollout_path: unknown } | undefined;
			if (
				typeof row?.rollout_path !== "string" ||
				resolve(row.rollout_path) !== resolve(member.targetTranscriptPath)
			)
				return false;
		}
	} finally {
		database.close();
	}
	for (const member of members) if (!(await pathExists(member.targetTranscriptPath))) return false;
	return true;
}

// 撤回本族在目标里留下的行与转录：各库按复制原语同一规则删本族成员的行（不碰 _sqlx_migrations），再删目标转录
// 与落位半成品，最后确认痕迹清零。分页读取依赖保留：可能已被别的会话共用，留着也只是只读前缀。
async function removeFamilyResidueFromTargetHome(
	targetHome: string,
	members: readonly StagedConversationFamilyMember[],
	writerLockGuard: CodexNativeConversationFamilyWriterLockGuard,
	extraTranscriptPathsToRemove: readonly string[] = [],
	extraHistorySegmentIdsToRemove: readonly string[] = [],
) {
	const extraHistoryIds = [...new Set(extraHistorySegmentIdsToRemove)];
	for (const name of migrationDatabaseNames) {
		const path = join(targetHome, name);
		if (!(await pathExists(path))) continue;
		writerLockGuard.assertWriterLocksStillValid();
		const database = new Database(path, { fileMustExist: true });
		try {
			database.transaction(() => {
				// 外键（例如附件指向 threads）推迟到提交时检查，删除不受表的先后顺序影响。
				database.pragma("defer_foreign_keys = ON");
				// 本机 Codex 的触发器可能在删除时补写同一会话的行（例如队列修订号），删到一轮没有新删除为止。
				for (let pass = 0; ; pass++) {
					let deleted = 0;
					for (const member of members)
						deleted += deleteConversationRowsFromDatabase(
							database,
							name,
							conversationRowSelectionIdOf(name, member),
						);
					if (name === "thread_history_1.sqlite") {
						for (const extraSegmentId of extraHistoryIds) {
							deleted += deleteConversationRowsFromDatabase(database, name, extraSegmentId);
						}
					}
					if (!deleted) break;
					if (pass >= 8) throw new Error(`撤回 ${name} 里本次导入的行没有收敛，保留现场。`);
				}
				writerLockGuard.assertWriterLocksStillValid();
			})();
		} finally {
			database.close();
		}
	}
	const transcriptPaths = [
		...new Set([...members.map((member) => member.targetTranscriptPath), ...extraTranscriptPathsToRemove]),
	];
	for (const transcriptPath of transcriptPaths) {
		writerLockGuard.assertWriterLocksStillValid();
		await assertCodexStorageWritablePathInsideHome(targetHome, transcriptPath);
		await rm(transcriptPath, { force: true });
		const directory = dirname(transcriptPath);
		let entries: string[];
		try {
			entries = await readdir(directory);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		const pendingPrefix = `${basename(transcriptPath)}.`;
		for (const entry of entries) {
			if (!entry.startsWith(pendingPrefix) || !entry.endsWith(".pending-write")) continue;
			const pendingPath = join(directory, entry);
			await assertCodexStorageWritablePathInsideHome(targetHome, pendingPath);
			await rm(pendingPath, { force: true });
		}
	}
	const remaining = await listFamilyTracesInTargetHome(targetHome, members);
	if (remaining.length) throw new Error(`撤回后本机仍有这段 Codex 对话的残留（${remaining.join("、")}），保留现场。`);
}

type FilePrefixComparisonResult = "identical" | "strict_prefix" | "longer" | "diverged";

async function compareFilePrefixBytes(
	targetPath: string,
	incomingPath: string,
	incomingMaxByteLength?: number,
): Promise<FilePrefixComparisonResult> {
	const targetHandle = await open(targetPath, "r");
	const incomingHandle = await open(incomingPath, "r");
	try {
		const targetSize = (await targetHandle.stat()).size;
		const incomingFileSize = (await incomingHandle.stat()).size;
		const incomingSize =
			incomingMaxByteLength !== undefined ? Math.min(incomingMaxByteLength, incomingFileSize) : incomingFileSize;
		if (targetSize > incomingSize) return "longer";
		const left = Buffer.alloc(64 * 1024);
		const right = Buffer.alloc(left.length);
		let position = 0;
		while (position < targetSize) {
			const toRead = Math.min(left.length, targetSize - position);
			const leftRead = await targetHandle.read(left, 0, toRead, position);
			if (leftRead.bytesRead === 0) break;
			const rightRead = await incomingHandle.read(right, 0, leftRead.bytesRead, position);
			if (
				rightRead.bytesRead !== leftRead.bytesRead ||
				!left.subarray(0, leftRead.bytesRead).equals(right.subarray(0, rightRead.bytesRead))
			) {
				return "diverged";
			}
			position += leftRead.bytesRead;
		}
		return targetSize === incomingSize ? "identical" : "strict_prefix";
	} finally {
		await targetHandle.close();
		await incomingHandle.close();
	}
}

function serializeCodexDatabaseRowForComparison(row: Record<string, unknown>): string {
	const sortedKeys = Object.keys(row).sort();
	const normalized: Record<string, unknown> = {};
	for (const key of sortedKeys) {
		const value = row[key];
		normalized[key] = Buffer.isBuffer(value) ? { __hex: value.toString("hex") } : value;
	}
	return JSON.stringify(normalized);
}

function listNonMetadataTableNames(database: Database.Database): string[] {
	return (
		database
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('sqlite_sequence', '_sqlx_migrations')",
			)
			.all() as { name: string }[]
	).map((table) => table.name);
}

interface CodexFamilyPrefixInspectionResult {
	relationship: "identical" | "strict_prefix" | "diverged";
	divergences: CodexCrossInstanceConversationDivergenceDetail[];
	existingTargetTranscriptPathBySessionId: Map<string, string>;
	extraTargetHistorySegmentIds: string[];
}

/**
 * 确定性判定本机受管目录中的既有 Codex 会话族与传入暂存版本的前缀关系：
 * - identical：全部成员 rollout、分页历史、队列及目标状态均与传入版本完全一致；
 * - strict_prefix：本机每个既有成员均为传入版本的严格前缀（支持分页翻段与传入版本多出新子成员/轮次/项/队列），
 *   且无本机独有子分叉、反向父边、历史项、排队消息或目标记录；
 * - diverged：本机更长、字节分叉、多出子线程或外部父边、多出历史轮次/项/队列/目标状态，或存在孤立残留。
 */
async function inspectCodexFamilyPrefixRelationship(
	stagingHome: string,
	targetHome: string,
	members: readonly StagedConversationFamilyMember[],
): Promise<CodexFamilyPrefixInspectionResult> {
	const divergences: CodexCrossInstanceConversationDivergenceDetail[] = [];
	const existingTargetTranscriptPathBySessionId = new Map<string, string>();
	const extraTargetHistorySegmentIds = new Set<string>();
	const memberIdSet = new Set(members.map((member) => member.nativeSessionId));
	const statePath = join(targetHome, "state_5.sqlite");
	const stagingStatePath = join(stagingHome, "state_5.sqlite");

	// 1. 检查目标库是否在 thread_spawn_edges 中存在传入家族里没有的本地子线程或外部父线程边。
	if (await pathExists(statePath)) {
		const targetState = new Database(statePath, { readonly: true, fileMustExist: true });
		const stagingState = (await pathExists(stagingStatePath))
			? new Database(stagingStatePath, { readonly: true, fileMustExist: true })
			: null;
		try {
			const hasSpawnEdges = Boolean(
				targetState
					.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_spawn_edges'")
					.get(),
			);
			if (hasSpawnEdges) {
				const stagingHasSpawnEdges = Boolean(
					stagingState
						?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_spawn_edges'")
						.get(),
				);
				const stagingParentEdges = new Set<string>();
				if (stagingState && stagingHasSpawnEdges) {
					const selectStagingParents = stagingState.prepare(
						"SELECT parent_thread_id FROM thread_spawn_edges WHERE child_thread_id = ?",
					);
					for (const member of members) {
						for (const edge of selectStagingParents.all(member.nativeSessionId) as {
							parent_thread_id: string;
						}[]) {
							stagingParentEdges.add(`${edge.parent_thread_id}\u0000${member.nativeSessionId}`);
						}
					}
				}
				const selectChildren = targetState.prepare(
					"SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?",
				);
				const selectParents = targetState.prepare(
					"SELECT parent_thread_id FROM thread_spawn_edges WHERE child_thread_id = ?",
				);
				for (const member of members) {
					const children = selectChildren.all(member.nativeSessionId) as { child_thread_id: string }[];
					for (const child of children) {
						if (!memberIdSet.has(child.child_thread_id)) {
							divergences.push({
								nativeSessionId: member.nativeSessionId,
								reason: "target_has_extra_family_members",
								detail: `本机在会话 ${member.nativeSessionId} 下派生了传入版本不存在的子会话 ${child.child_thread_id}。`,
							});
						}
					}
					const parents = selectParents.all(member.nativeSessionId) as { parent_thread_id: string }[];
					for (const parent of parents) {
						if (
							!memberIdSet.has(parent.parent_thread_id) &&
							!stagingParentEdges.has(`${parent.parent_thread_id}\u0000${member.nativeSessionId}`)
						) {
							divergences.push({
								nativeSessionId: member.nativeSessionId,
								reason: "target_has_extra_family_members",
								detail: `本机会话 ${member.nativeSessionId} 挂接在传入版本不存在的父会话 ${parent.parent_thread_id} 下。`,
							});
						}
					}
				}
			}
		} finally {
			stagingState?.close();
			targetState.close();
		}
	}

	// 2. 逐成员检查 threads 行、rollout 文件字节前缀（含分页翻段）与各附属库全表状态子集关系。
	let hasStrictPrefix = false;
	for (const member of members) {
		let recordedRolloutPath: string | null = null;
		if (await pathExists(statePath)) {
			const targetState = new Database(statePath, { readonly: true, fileMustExist: true });
			try {
				const row = targetState
					.prepare("SELECT rollout_path FROM threads WHERE id = ?")
					.get(member.nativeSessionId) as { rollout_path?: unknown } | undefined;
				if (typeof row?.rollout_path === "string" && row.rollout_path.trim()) {
					recordedRolloutPath = row.rollout_path;
				}
			} finally {
				targetState.close();
			}
		}
		if (!recordedRolloutPath) {
			const memberTraces = await listFamilyTracesInTargetHome(targetHome, [member]);
			if (memberTraces.length === 0) {
				// 传入版本中新增的子成员在目标机尚无任何痕迹：视为合法的空前缀。
				hasStrictPrefix = true;
				continue;
			}
			divergences.push({
				nativeSessionId: member.nativeSessionId,
				reason: "target_transcript_missing_with_db_traces",
				detail: `本机存在孤立残留（${memberTraces.join("、")}），但缺少对应的 threads 记录。`,
			});
			continue;
		}
		try {
			assertTranscriptInsideCodexHome(targetHome, recordedRolloutPath);
			await assertCodexStorageWritablePathInsideHome(targetHome, recordedRolloutPath);
		} catch (error) {
			divergences.push({
				nativeSessionId: member.nativeSessionId,
				reason: "target_rollout_path_outside_home",
				detail: `本机 threads 记录的 rollout 路径不在受管目录内：${describeError(error)}`,
			});
			continue;
		}
		if (!(await pathExists(recordedRolloutPath))) {
			divergences.push({
				nativeSessionId: member.nativeSessionId,
				reason: "target_transcript_missing_with_db_traces",
				detail: `本机 threads 指向的 rollout 文件不存在：${recordedRolloutPath}`,
			});
			continue;
		}
		existingTargetTranscriptPathBySessionId.set(member.nativeSessionId, recordedRolloutPath);

		// 读取目标机自己的分页分段 ID：远端长会话可能发生分页翻段（targetSegmentId !== incomingSegmentId）。
		let targetHistorySegmentId = member.historyRolloutSegmentId;
		try {
			const targetLineage = await readCodexPaginatedHistoryLineage(
				targetHome,
				recordedRolloutPath,
				member.nativeSessionId,
			);
			targetHistorySegmentId = targetLineage[0].rolloutSegmentId;
		} catch (error) {
			divergences.push({
				nativeSessionId: member.nativeSessionId,
				reason: "target_transcript_bytes_diverged",
				detail: `无法解析本机会话 ${member.nativeSessionId} 的 rollout 分页元数据：${describeError(error)}`,
			});
			continue;
		}

		if (targetHistorySegmentId === member.historyRolloutSegmentId) {
			const prefixComparison = await compareFilePrefixBytes(recordedRolloutPath, member.stagingTranscriptPath);
			if (prefixComparison === "longer") {
				divergences.push({
					nativeSessionId: member.nativeSessionId,
					reason: "target_transcript_longer_than_incoming",
					detail: `本机会话 ${member.nativeSessionId} 的 rollout 字节长度大于传入版本。`,
				});
				continue;
			}
			if (prefixComparison === "diverged") {
				divergences.push({
					nativeSessionId: member.nativeSessionId,
					reason: "target_transcript_bytes_diverged",
					detail: `本机会话 ${member.nativeSessionId} 的 rollout 内容与传入版本发生分叉。`,
				});
				continue;
			}
			if (prefixComparison === "strict_prefix") {
				hasStrictPrefix = true;
			}
		} else {
			// 分页翻段：目标机的当前分段必须是传入 lineage 的某个祖先分片，且字节为该祖先分片的前缀。
			const ancestorSegment = member.lineage
				.slice(1)
				.find((segment) => segment.rolloutSegmentId === targetHistorySegmentId);
			if (!ancestorSegment) {
				divergences.push({
					nativeSessionId: member.nativeSessionId,
					reason: "target_transcript_bytes_diverged",
					detail: `本机会话 ${member.nativeSessionId} 的分页分段（${targetHistorySegmentId}）不在传入版本的 lineage 中。`,
				});
				continue;
			}
			const ancestorComparison = await compareFilePrefixBytes(
				recordedRolloutPath,
				ancestorSegment.transcriptPath,
				ancestorSegment.byteLength,
			);
			if (ancestorComparison === "longer") {
				divergences.push({
					nativeSessionId: member.nativeSessionId,
					reason: "target_transcript_longer_than_incoming",
					detail: `本机会话 ${member.nativeSessionId} 在旧分片 ${targetHistorySegmentId} 上的字节长度超过传入版本继承的前缀边界。`,
				});
				continue;
			}
			if (ancestorComparison === "diverged") {
				divergences.push({
					nativeSessionId: member.nativeSessionId,
					reason: "target_transcript_bytes_diverged",
					detail: `本机会话 ${member.nativeSessionId} 的旧分片 ${targetHistorySegmentId} 内容与传入版本继承的祖先前缀发生分叉。`,
				});
				continue;
			}
			extraTargetHistorySegmentIds.add(targetHistorySegmentId);
			hasStrictPrefix = true;
		}
		if (resolve(recordedRolloutPath) !== resolve(member.targetTranscriptPath)) {
			hasStrictPrefix = true;
		}

		// 检查全部非 state_5 附属库（thread_history_1、queue_1、goals_1）的所有非元数据表：
		// 确保目标机没有任何传入版本不存在的 thread_turns、thread_items、queued_items、goals 等状态。
		for (const dbName of migrationDatabaseNames) {
			if (dbName === "state_5.sqlite") continue;
			const targetDbPath = join(targetHome, dbName);
			const stagingDbPath = join(stagingHome, dbName);
			const targetDbExists = await pathExists(targetDbPath);
			const stagingDbExists = await pathExists(stagingDbPath);
			if (!targetDbExists && !stagingDbExists) continue;
			const targetDb = targetDbExists ? new Database(targetDbPath, { readonly: true, fileMustExist: true }) : null;
			const stagingDb = stagingDbExists
				? new Database(stagingDbPath, { readonly: true, fileMustExist: true })
				: null;
			try {
				const targetSelectionId = resolveConversationRowSelectionId(
					dbName,
					member.nativeSessionId,
					targetHistorySegmentId,
				);
				const stagingSelectionId =
					dbName === "thread_history_1.sqlite" ? targetHistorySegmentId : member.nativeSessionId;
				const tableNames = new Set<string>([
					...(targetDb ? listNonMetadataTableNames(targetDb) : []),
					...(stagingDb ? listNonMetadataTableNames(stagingDb) : []),
				]);
				for (const tableName of tableNames) {
					// queue_1.sqlite 的 queued_thread_revisions 是由触发器按本机自增修订号维护的缓存表，
					// 真实语义由 queued_items 表达；跳过本机自增修订号表，避免跨机修订号不同导致误报。
					if (dbName === "queue_1.sqlite" && tableName === "queued_thread_revisions") continue;
					const targetRows = targetDb
						? (selectConversationTableRows(targetDb, dbName, tableName, targetSelectionId)?.rows ?? [])
						: [];
					const stagingRows = stagingDb
						? (selectConversationTableRows(stagingDb, dbName, tableName, stagingSelectionId)?.rows ?? [])
						: [];

					if (dbName === "thread_history_1.sqlite" && tableName === "thread_history_projection_state") {
						if (targetRows.length === 0) {
							if (stagingRows.length > 0) hasStrictPrefix = true;
							continue;
						}
						if (stagingRows.length === 0) {
							divergences.push({
								nativeSessionId: member.nativeSessionId,
								reason: "target_has_extra_database_state",
								detail: `本机 ${dbName}/${tableName} 存在传入版本缺失的投影状态记录。`,
							});
							continue;
						}
						const targetStateRow = targetRows[0] as Record<string, unknown>;
						const stagingStateRow = stagingRows[0] as Record<string, unknown>;
						const targetOrdinal =
							typeof targetStateRow.next_rollout_ordinal === "number"
								? targetStateRow.next_rollout_ordinal
								: null;
						const stagingOrdinal =
							typeof stagingStateRow.next_rollout_ordinal === "number"
								? stagingStateRow.next_rollout_ordinal
								: null;
						const targetOffset =
							typeof targetStateRow.next_rollout_byte_offset === "number"
								? targetStateRow.next_rollout_byte_offset
								: null;
						const stagingOffset =
							typeof stagingStateRow.next_rollout_byte_offset === "number"
								? stagingStateRow.next_rollout_byte_offset
								: null;
						if (
							(targetOrdinal !== null && stagingOrdinal !== null && targetOrdinal > stagingOrdinal) ||
							(targetOffset !== null && stagingOffset !== null && targetOffset > stagingOffset)
						) {
							divergences.push({
								nativeSessionId: member.nativeSessionId,
								reason: "target_has_extra_database_state",
								detail: `本机 ${dbName}/${tableName} 投影水位领先于传入版本。`,
							});
						} else if (
							(targetOrdinal !== null && stagingOrdinal !== null && targetOrdinal < stagingOrdinal) ||
							(targetOffset !== null && stagingOffset !== null && targetOffset < stagingOffset)
						) {
							hasStrictPrefix = true;
						}
						continue;
					}

					const stagingRowCounts = new Map<string, number>();
					for (const row of stagingRows) {
						const key = serializeCodexDatabaseRowForComparison(row);
						stagingRowCounts.set(key, (stagingRowCounts.get(key) ?? 0) + 1);
					}
					let extraTargetRowCount = 0;
					const extraTurnIds: string[] = [];
					for (const row of targetRows) {
						const key = serializeCodexDatabaseRowForComparison(row);
						const remaining = stagingRowCounts.get(key) ?? 0;
						if (remaining > 0) {
							stagingRowCounts.set(key, remaining - 1);
						} else {
							extraTargetRowCount += 1;
							if (dbName === "thread_history_1.sqlite" && tableName === "thread_turns") {
								extraTurnIds.push(String(row.turn_id ?? ""));
							}
						}
					}
					if (extraTargetRowCount > 0) {
						if (dbName === "thread_history_1.sqlite" && tableName === "thread_turns") {
							divergences.push({
								nativeSessionId: member.nativeSessionId,
								reason: "target_has_extra_history_turns",
								detail: `本机 thread_history_1 含有传入版本不存在的轮次（${extraTurnIds.join("、")}）。`,
							});
						} else {
							divergences.push({
								nativeSessionId: member.nativeSessionId,
								reason: "target_has_extra_database_state",
								detail: `本机 ${dbName}/${tableName} 含有传入版本不存在的本地状态（共 ${extraTargetRowCount} 条）。`,
							});
						}
					} else if (stagingRows.length > targetRows.length) {
						hasStrictPrefix = true;
					}
				}
			} finally {
				stagingDb?.close();
				targetDb?.close();
			}
		}
	}

	if (divergences.length > 0) {
		return {
			relationship: "diverged",
			divergences,
			existingTargetTranscriptPathBySessionId,
			extraTargetHistorySegmentIds: [...extraTargetHistorySegmentIds],
		};
	}
	return {
		relationship: hasStrictPrefix ? "strict_prefix" : "identical",
		divergences: [],
		existingTargetTranscriptPathBySessionId,
		extraTargetHistorySegmentIds: [...extraTargetHistorySegmentIds],
	};
}

function fastForwardBackupDirectoryPathFor(
	targetHome: string,
	importOwnerKey: string,
	rootNativeSessionId: string,
): string {
	const ownerHash = createHash("sha256").update(importOwnerKey).digest("hex").slice(0, 16);
	return join(targetHome, FAST_FORWARD_BACKUP_DIRECTORY_NAME, `${ownerHash}-${rootNativeSessionId}`);
}

async function createFastForwardBackupOfTargetFamily(input: {
	targetHome: string;
	backupDirectoryPath: string;
	rootNativeSessionId: string;
	members: readonly StagedConversationFamilyMember[];
	existingTargetTranscriptPathBySessionId: ReadonlyMap<string, string>;
	extraTargetHistorySegmentIds: readonly string[];
	previousOwnershipMarker: CodexCrossInstanceImportOwnershipMarker | null;
	writerLockGuard: CodexNativeConversationFamilyWriterLockGuard;
}): Promise<FastForwardBackupManifest> {
	input.writerLockGuard.assertWriterLocksStillValid();
	await assertCodexStorageWritablePathInsideHome(input.targetHome, input.backupDirectoryPath);
	await rm(input.backupDirectoryPath, { recursive: true, force: true });
	await mkdir(input.backupDirectoryPath, { recursive: true, mode: 0o700 });
	const backedUpDatabaseNames: string[] = [];
	const extraHistoryIds = [...new Set(input.extraTargetHistorySegmentIds)];
	for (const name of migrationDatabaseNames) {
		const targetDbPath = join(input.targetHome, name);
		if (!(await pathExists(targetDbPath))) continue;
		input.writerLockGuard.assertWriterLocksStillValid();
		const targetDb = new Database(targetDbPath, { readonly: true, fileMustExist: true });
		const backupDbPath = join(input.backupDirectoryPath, name);
		const backupDb = new Database(backupDbPath);
		try {
			const tables = targetDb
				.prepare(
					"SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name != 'sqlite_sequence' AND sql IS NOT NULL",
				)
				.all() as { name: string; sql: string }[];
			const virtualTables = tables.filter((table) => /^CREATE\s+VIRTUAL\s+TABLE\b/iu.test(table.sql.trim()));
			const regularTables = tables.filter((table) => !/^CREATE\s+VIRTUAL\s+TABLE\b/iu.test(table.sql.trim()));
			backupDb.pragma("foreign_keys = OFF");
			backupDb.transaction(() => {
				for (const table of virtualTables) backupDb.exec(table.sql);
				// 虚拟表（如 FTS5）会自动创建 shadow tables，建普通表前跳过已存在的 shadow table 避免重定义报错。
				const alreadyCreatedTables = new Set(
					(
						backupDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
					).map((entry) => entry.name),
				);
				for (const table of regularTables) {
					if (alreadyCreatedTables.has(table.name)) continue;
					backupDb.exec(table.sql);
				}
				const seenRowKeysByTable = new Map<string, Set<string>>();
				for (const table of regularTables) {
					if (table.name === "_sqlx_migrations" || alreadyCreatedTables.has(table.name)) continue;
					const seen = seenRowKeysByTable.get(table.name) ?? new Set<string>();
					seenRowKeysByTable.set(table.name, seen);
					const selectionIds = [
						...new Set([
							...input.members.map((member) => conversationRowSelectionIdOf(name, member)),
							...(name === "thread_history_1.sqlite" ? extraHistoryIds : []),
						]),
					];
					for (const selectionId of selectionIds) {
						const selection = selectConversationTableRows(targetDb, name, table.name, selectionId);
						if (!selection) continue;
						for (const row of selection.rows) {
							const rowKey = JSON.stringify(row, (_k, value) =>
								Buffer.isBuffer(value) ? value.toString("hex") : value,
							);
							if (seen.has(rowKey)) continue;
							seen.add(rowKey);
							const keys = Object.keys(row);
							backupDb
								.prepare(
									`INSERT INTO ${selection.identifier} (${keys.map(quoteSqliteIdentifier).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
								)
								.run(...keys.map((column) => row[column]));
						}
					}
				}
			})();
			backedUpDatabaseNames.push(name);
		} finally {
			backupDb.close();
			targetDb.close();
		}
	}
	const rollouts: FastForwardBackupManifest["rollouts"] = [];
	for (const [nativeSessionId, originalPath] of input.existingTargetTranscriptPathBySessionId.entries()) {
		input.writerLockGuard.assertWriterLocksStillValid();
		const backupFileName = `${nativeSessionId}.jsonl.bak`;
		await copyFilePreferringClone(originalPath, join(input.backupDirectoryPath, backupFileName));
		rollouts.push({
			nativeSessionId,
			originalTargetTranscriptPath: originalPath,
			backupFileName,
		});
	}
	const manifest = fastForwardBackupManifestSchema.parse({
		schemaVersion: 1,
		rootNativeSessionId: input.rootNativeSessionId,
		databaseNames: backedUpDatabaseNames,
		rollouts,
		...(extraHistoryIds.length > 0 ? { extraTargetHistorySegmentIds: extraHistoryIds } : {}),
		previousOwnershipMarker: input.previousOwnershipMarker,
	});
	await lockedFileSystem.writeJsonFileAtomic(join(input.backupDirectoryPath, "manifest.json"), manifest, {
		lock: null,
		durable: true,
		fileMode: 0o600,
	});
	return manifest;
}

async function restoreTargetFamilyFromFastForwardBackup(input: {
	targetHome: string;
	backupDirectoryPath: string;
	members: readonly StagedConversationFamilyMember[];
	writerLockGuard: CodexNativeConversationFamilyWriterLockGuard;
}): Promise<FastForwardBackupManifest> {
	const manifestPath = join(input.backupDirectoryPath, "manifest.json");
	const manifest = fastForwardBackupManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
	const extraOriginalPaths = manifest.rollouts.map((entry) => entry.originalTargetTranscriptPath);
	await removeFamilyResidueFromTargetHome(
		input.targetHome,
		input.members,
		input.writerLockGuard,
		extraOriginalPaths,
		manifest.extraTargetHistorySegmentIds ?? [],
	);
	for (const name of manifest.databaseNames) {
		const backupDbPath = join(input.backupDirectoryPath, name);
		const targetDbPath = join(input.targetHome, name);
		if (!(await pathExists(backupDbPath)) || !(await pathExists(targetDbPath))) continue;
		input.writerLockGuard.assertWriterLocksStillValid();
		const backupDb = new Database(backupDbPath, { readonly: true, fileMustExist: true });
		const targetDb = new Database(targetDbPath, { fileMustExist: true });
		try {
			const tables = backupDb
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('sqlite_sequence', '_sqlx_migrations')",
				)
				.all() as { name: string }[];
			const orderedTables =
				name === "queue_1.sqlite"
					? [...tables].sort(
							(left, right) =>
								Number(left.name === "queued_thread_revisions") -
								Number(right.name === "queued_thread_revisions"),
						)
					: tables;
			targetDb.transaction(() => {
				targetDb.pragma("defer_foreign_keys = ON");
				for (const table of orderedTables) {
					const identifier = quoteSqliteIdentifier(table.name);
					const rows = backupDb.prepare(`SELECT * FROM ${identifier}`).all() as Record<string, unknown>[];
					if (name === "queue_1.sqlite" && table.name === "queued_thread_revisions") {
						for (const row of rows) {
							if (typeof row.thread_id === "string" && row.thread_id) {
								targetDb
									.prepare(
										`INSERT INTO ${identifier} ("thread_id") VALUES (?) ON CONFLICT("thread_id") DO NOTHING`,
									)
									.run(row.thread_id);
							}
						}
						continue;
					}
					for (const row of rows) {
						const keys = Object.keys(row);
						targetDb
							.prepare(
								`INSERT OR REPLACE INTO ${identifier} (${keys.map(quoteSqliteIdentifier).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
							)
							.run(...keys.map((column) => row[column]));
					}
				}
				input.writerLockGuard.assertWriterLocksStillValid();
			})();
		} finally {
			backupDb.close();
			targetDb.close();
		}
	}
	for (const rollout of manifest.rollouts) {
		input.writerLockGuard.assertWriterLocksStillValid();
		await assertCodexStorageWritablePathInsideHome(input.targetHome, rollout.originalTargetTranscriptPath);
		await mkdir(dirname(rollout.originalTargetTranscriptPath), { recursive: true, mode: 0o700 });
		const pendingPath = `${rollout.originalTargetTranscriptPath}.${randomUUID()}.pending-write`;
		await copyFilePreferringClone(join(input.backupDirectoryPath, rollout.backupFileName), pendingPath);
		await rename(pendingPath, rollout.originalTargetTranscriptPath);
	}
	return manifest;
}

async function copyStagedFamilyIntoTargetHome(input: {
	stagingHome: string;
	targetHome: string;
	scratchDirectoryPath: string;
	members: readonly StagedConversationFamilyMember[];
	writerLockGuard: CodexNativeConversationFamilyWriterLockGuard;
}) {
	const family = input.members.map((member) => member.nativeSessionId);
	for (const member of input.members) {
		await transferConversationDatabases({
			sourceHome: input.stagingHome,
			targetHome: input.targetHome,
			historyRolloutSegmentId: member.historyRolloutSegmentId,
			nativeSessionId: member.nativeSessionId,
			targetTranscriptPath: member.targetTranscriptPath,
			backupDirectoryPath: join(input.scratchDirectoryPath, "import-backup", member.nativeSessionId),
			replaceExisting: false,
			writerLockGuard: input.writerLockGuard,
		});
		await copyCodexPaginatedHistoryReadDependencies({
			sourceHome: input.stagingHome,
			targetHome: input.targetHome,
			lineage: member.lineage,
			ownedNativeSessionIds: family,
			writerLockGuard: input.writerLockGuard,
		});
		await mkdir(dirname(member.targetTranscriptPath), { recursive: true, mode: 0o700 });
		const pendingTranscriptPath = `${member.targetTranscriptPath}.${randomUUID()}.pending-write`;
		input.writerLockGuard.assertWriterLocksStillValid();
		await copyFile(member.stagingTranscriptPath, pendingTranscriptPath, constants.COPYFILE_EXCL);
		input.writerLockGuard.assertWriterLocksStillValid();
		await rename(pendingTranscriptPath, member.targetTranscriptPath);
	}
}

async function verifyImportedFamily(
	binary: string,
	stagingHome: string,
	targetHome: string,
	members: readonly StagedConversationFamilyMember[],
	writerLockGuard: CodexNativeConversationFamilyWriterLockGuard,
) {
	for (const member of members)
		await verifyCopiedNativeConversation(
			binary,
			targetHome,
			{
				nativeSessionId: member.nativeSessionId,
				sourceHomeDirectoryPath: stagingHome,
				targetTranscriptPath: member.targetTranscriptPath,
			},
			writerLockGuard,
		);
}

// 导入失败：撤回本族写下的一切并删掉归属标记。撤回本身失败时保留标记（仍是「导入中」），下次同一归属重放会先撤回。
async function withdrawFailedFamilyImport(input: {
	targetHome: string;
	rootNativeSessionId: string;
	members: readonly StagedConversationFamilyMember[];
	writerLockGuard: CodexNativeConversationFamilyWriterLockGuard;
	failure: unknown;
}) {
	try {
		await removeFamilyResidueFromTargetHome(input.targetHome, input.members, input.writerLockGuard);
		await removeImportOwnershipMarker(input.targetHome, input.rootNativeSessionId, input.writerLockGuard);
	} catch (withdrawalError) {
		throw new Error(
			`${describeError(input.failure)}；撤回本次导入的残留没有完成（${describeError(withdrawalError)}），归属标记已保留，同一认领重试时会先撤回再导入。`,
			{ cause: input.failure },
		);
	}
}

// 把暂存 home 里的会话族导入本机受管 home，整族要么落位并通过原生回读核对，要么一行不留。
// - importOwnerKey：本次导入的归属（上层传认领的 claimId）。同一归属重放幂等：已导入则只核对；上一轮中断在
//   「导入中」则先撤回残留再从头导入。
// - 本机已有本族任一成员的痕迹，却没有本归属的标记：抛 CodexCrossInstanceConversationAlreadyPresentError，不写任何东西。
export async function importCodexConversationFamilyFromStagingHome(input: {
	stagingHomeDirectoryPath: string;
	descriptor: CodexCrossInstanceConversationFamilyDescriptor;
	targetHomeDirectoryPath: string;
	scratchDirectoryPath: string;
	importOwnerKey: string;
	binary?: string;
}): Promise<{ rootTranscriptPath: string; alreadyImported: boolean }> {
	const descriptor = codexCrossInstanceConversationFamilyDescriptorSchema.parse(input.descriptor);
	const importOwnerKey = importOwnerKeySchema.parse(input.importOwnerKey);
	const binary = input.binary ?? "codex";
	const family = descriptor.members.map((member) => member.nativeSessionId);
	if (!family.includes(descriptor.rootNativeSessionId)) throw new Error("会话族描述里缺少根会话。");
	if (new Set(family).size !== family.length) throw new Error("会话族描述里有重复的成员。");
	const sortedFamily = [...family].sort();
	const stagingHome = await realpath(input.stagingHomeDirectoryPath);
	// 目标路径按调用方给的受管目录拼（与看板其余位置记录的形式一致）；物理归属由写入前的目录核验把关。
	const targetHome = resolve(input.targetHomeDirectoryPath);
	await assertDatabasePathsAreNotSharedLinks(targetHome);
	await ensureTargetCodexStorageInitialized(binary, stagingHome, targetHome);
	// 先核对结构再改写暂存库：通过核对后，暂存库里的触发器只可能是本机 Codex 自己也有的。
	assertCodexStagingDatabaseSchemasMatchTarget(stagingHome, targetHome);
	rebaseStagingThreadRolloutPaths(stagingHome, descriptor);
	return withConversationFamilyLocks(targetHome, sortedFamily, async (writerLockGuard) => {
		await assertDatabasePathsAreNotSharedLinks(targetHome);
		// 锁内再核一次：从锁外核对到取得写锁之间，本机 Codex 可能升级过。
		assertCodexStagingDatabaseSchemasMatchTarget(stagingHome, targetHome);
		const members = await planStagedFamilyImport(stagingHome, targetHome, descriptor);
		const root = members.find((member) => member.nativeSessionId === descriptor.rootNativeSessionId);
		if (!root) throw new Error("会话族描述里缺少根会话。");
		const marker = await readImportOwnershipMarker(targetHome, descriptor.rootNativeSessionId);
		const ownedMarker = marker?.importOwnerKey === importOwnerKey ? marker : null;
		if (
			ownedMarker &&
			JSON.stringify([...ownedMarker.familyNativeSessionIds].sort()) !== JSON.stringify(sortedFamily)
		)
			throw new Error("这段 Codex 对话的导入归属标记记的会话族与材料不符，保留现场。");
		if (ownedMarker?.stage === "imported") {
			// 重放：上一轮已整族导入并核对通过（激活在上层记下结果前中断）。不再写，只核对。
			if (!(await isFamilyFullyPresentInTargetHome(targetHome, members)))
				throw new Error("归属标记显示这段 Codex 对话已导入，但本机缺少部分成员，保留现场。");
			await verifyImportedFamily(binary, stagingHome, targetHome, members, writerLockGuard);
			return { rootTranscriptPath: root.targetTranscriptPath, alreadyImported: true };
		}
		let fastForwardBackupDir: string | null = null;
		let extraTargetTranscriptPathsToRemove: string[] = [];
		let extraTargetHistorySegmentIdsToRemove: string[] = [];
		if (ownedMarker?.stage === "fast_forwarding") {
			// 上一轮快进合并中途中断：若备份与清单完整，优先基于该备份重试快进（失败仍可无损回滚到备份）。
			if (
				ownedMarker.fastForwardBackupDirectoryPath &&
				(await pathExists(ownedMarker.fastForwardBackupDirectoryPath))
			) {
				fastForwardBackupDir = ownedMarker.fastForwardBackupDirectoryPath;
				const manifestRaw = await readFile(join(fastForwardBackupDir, "manifest.json"), "utf8").catch(() => null);
				if (!manifestRaw) {
					throw new Error("这段 Codex 对话上一次快进合并中断且备份清单缺失，保留现场。");
				}
				let parsedJson: unknown;
				try {
					parsedJson = JSON.parse(manifestRaw);
				} catch {
					throw new Error("这段 Codex 对话上一次快进合并的备份清单已损坏，保留现场。");
				}
				const parsedManifest = fastForwardBackupManifestSchema.safeParse(parsedJson);
				if (!parsedManifest.success) {
					throw new Error("这段 Codex 对话上一次快进合并的备份清单格式不合法，保留现场。");
				}
				extraTargetTranscriptPathsToRemove = parsedManifest.data.rollouts.map(
					(entry) => entry.originalTargetTranscriptPath,
				);
				extraTargetHistorySegmentIdsToRemove = parsedManifest.data.extraTargetHistorySegmentIds ?? [];
				await removeFamilyResidueFromTargetHome(
					targetHome,
					members,
					writerLockGuard,
					extraTargetTranscriptPathsToRemove,
					extraTargetHistorySegmentIdsToRemove,
				);
			} else {
				throw new Error("这段 Codex 对话上一次快进合并中断且备份已缺失，保留现场。");
			}
		} else if (ownedMarker) {
			// 上一轮中断在「导入中」：残留都是本归属写下的，先撤回再从头导入。
			await removeFamilyResidueFromTargetHome(targetHome, members, writerLockGuard);
		} else {
			// 关键崩溃窗口防线：若另一次认领的快进合并在删旧写新之间崩溃，此时 traces 可能为空，
			// 但目标机原有对话的唯一副本就在 marker.fastForwardBackupDirectoryPath 中；绝不能放行新认领覆盖该 marker。
			if (marker?.stage === "fast_forwarding") {
				throw new CodexCrossInstanceConversationAlreadyPresentError(
					`本机有另一次认领（${marker.importOwnerKey}）的 Codex 快进合并中途中断，原有对话备份仍保留在受管目录中，暂不覆盖。`,
				);
			}
			const traces = await listFamilyTracesInTargetHome(targetHome, members);
			if (traces.length) {
				if (marker?.stage === "importing") {
					throw new CodexCrossInstanceConversationAlreadyPresentError(
						`本机有另一次认领导入中断后留下的这段 Codex 对话（${traces.join("、")}），暂不覆盖。`,
					);
				}
				const prefixInspection = await inspectCodexFamilyPrefixRelationship(stagingHome, targetHome, members);
				if (prefixInspection.relationship === "diverged") {
					throw new CodexCrossInstanceConversationDivergedError(
						`本机已有这段 Codex 对话的另一份副本（${traces.join("、")}），且与传入版本存在分叉，暂不覆盖：${prefixInspection.divergences.map((item) => item.detail).join("；")}`,
						prefixInspection.divergences,
					);
				}
				if (
					prefixInspection.relationship === "identical" &&
					(await isFamilyFullyPresentInTargetHome(targetHome, members))
				) {
					try {
						await verifyImportedFamily(binary, stagingHome, targetHome, members, writerLockGuard);
						return { rootTranscriptPath: root.targetTranscriptPath, alreadyImported: true };
					} catch {
						// 若 DB 轮次与 rollout 不同步，降级为带备份的安全快进合并。
					}
				}
				// 严格前缀（或 rollout 一致但路径/元数据需刷新）：先原子备份旧状态，再快进替换并核验，失败自动回滚。
				fastForwardBackupDir = fastForwardBackupDirectoryPathFor(
					targetHome,
					importOwnerKey,
					descriptor.rootNativeSessionId,
				);
				extraTargetTranscriptPathsToRemove = [...prefixInspection.existingTargetTranscriptPathBySessionId.values()];
				extraTargetHistorySegmentIdsToRemove = prefixInspection.extraTargetHistorySegmentIds;
				await createFastForwardBackupOfTargetFamily({
					targetHome,
					backupDirectoryPath: fastForwardBackupDir,
					rootNativeSessionId: descriptor.rootNativeSessionId,
					members,
					existingTargetTranscriptPathBySessionId: prefixInspection.existingTargetTranscriptPathBySessionId,
					extraTargetHistorySegmentIds: extraTargetHistorySegmentIdsToRemove,
					previousOwnershipMarker: marker,
					writerLockGuard,
				});
			}
			// 没有任何痕迹且非未完成的快进备份时，别的归属留下的导入标记只是过期记录，由本次接管。
		}
		const importingMarker: CodexCrossInstanceImportOwnershipMarker = {
			schemaVersion: 1,
			importOwnerKey,
			rootNativeSessionId: descriptor.rootNativeSessionId,
			familyNativeSessionIds: family,
			stage: fastForwardBackupDir ? "fast_forwarding" : "importing",
			...(fastForwardBackupDir ? { fastForwardBackupDirectoryPath: fastForwardBackupDir } : {}),
			createdAt: ownedMarker?.createdAt ?? Date.now(),
			updatedAt: Date.now(),
		};
		await writeImportOwnershipMarker(targetHome, importingMarker, writerLockGuard);
		try {
			if (fastForwardBackupDir) {
				await removeFamilyResidueFromTargetHome(
					targetHome,
					members,
					writerLockGuard,
					extraTargetTranscriptPathsToRemove,
					extraTargetHistorySegmentIdsToRemove,
				);
			}
			await copyStagedFamilyIntoTargetHome({
				stagingHome,
				targetHome,
				scratchDirectoryPath: input.scratchDirectoryPath,
				members,
				writerLockGuard,
			});
			await verifyImportedFamily(binary, stagingHome, targetHome, members, writerLockGuard);
			const completedMarker: CodexCrossInstanceImportOwnershipMarker = {
				schemaVersion: 1,
				importOwnerKey,
				rootNativeSessionId: descriptor.rootNativeSessionId,
				familyNativeSessionIds: family,
				stage: "imported",
				createdAt: importingMarker.createdAt,
				updatedAt: Date.now(),
			};
			await writeImportOwnershipMarker(targetHome, completedMarker, writerLockGuard);
			if (fastForwardBackupDir) {
				await rm(fastForwardBackupDir, { recursive: true, force: true }).catch(() => undefined);
			}
		} catch (error) {
			if (fastForwardBackupDir) {
				try {
					const restoredManifest = await restoreTargetFamilyFromFastForwardBackup({
						targetHome,
						backupDirectoryPath: fastForwardBackupDir,
						members,
						writerLockGuard,
					});
					const markerToRestore =
						restoredManifest.previousOwnershipMarker !== undefined
							? restoredManifest.previousOwnershipMarker
							: marker && marker.importOwnerKey !== importOwnerKey
								? marker
								: null;
					// 先恢复或移除归属标记，确认磁盘不再处于 fast_forwarding 后再删除备份目录，
					// 避免两步之间崩溃留下指向已删除备份的悬空 fast_forwarding 标记。
					if (markerToRestore) {
						await writeImportOwnershipMarker(targetHome, markerToRestore, writerLockGuard);
					} else {
						await removeImportOwnershipMarker(targetHome, descriptor.rootNativeSessionId, writerLockGuard);
					}
					await rm(fastForwardBackupDir, { recursive: true, force: true }).catch(() => undefined);
				} catch (restoreError) {
					throw new Error(
						`${describeError(error)}；快进合并失败后从备份回滚未完成（${describeError(restoreError)}），备份与归属标记已保留。`,
						{ cause: error },
					);
				}
			} else {
				await withdrawFailedFamilyImport({
					targetHome,
					rootNativeSessionId: descriptor.rootNativeSessionId,
					members,
					writerLockGuard,
					failure: error,
				});
			}
			throw error;
		}
		return { rootTranscriptPath: root.targetTranscriptPath, alreadyImported: false };
	});
}
