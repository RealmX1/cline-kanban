import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";

// SQLite WAL 安全一致性快照工具：
// 1. 以 `{ readonly: true, fileMustExist: true }` 打开源库，通过 SQLite Online Backup API (`db.backup`)
//    获取事务级一致快照——绝不向源库或源目录写入任何 WAL checkpoint，不惊扰活进程。
// 2. 在独立暂存副本上执行 `PRAGMA wal_checkpoint(TRUNCATE)`、`PRAGMA journal_mode = DELETE` 与
//    `PRAGMA quick_check`，输出自包含单文件 `.sqlite`（无 `-wal` / `-shm` 残留）。
// 同时供 Task Capsule v1、Codex `online_consistent_snapshot` 与后续 Wave 2b Antigravity 单会话 DB 复用。

function isPathInsideOrEqual(rootRealPath: string, candidateRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function assertSourceDatabaseAndSidecarsAreSafe(input: {
	sourceDbPath: string;
	allowedRootDirectoryPath?: string;
}): Promise<void> {
	const dbStat = await lstat(input.sourceDbPath);
	if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
		throw new Error(`SQLite 源库必须是普通文件，拒绝软链或非普通文件：${input.sourceDbPath}`);
	}
	const allowedRootReal = input.allowedRootDirectoryPath ? await realpath(input.allowedRootDirectoryPath) : null;
	if (allowedRootReal) {
		const dbReal = await realpath(input.sourceDbPath);
		if (!isPathInsideOrEqual(allowedRootReal, dbReal)) {
			throw new Error(`SQLite 源库路径越出了允许的根目录：${input.sourceDbPath}`);
		}
	}
	for (const suffix of ["-wal", "-shm"] as const) {
		const sidecarPath = `${input.sourceDbPath}${suffix}`;
		const sidecarStat = await lstat(sidecarPath).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (!sidecarStat) continue;
		if (sidecarStat.isSymbolicLink() || !sidecarStat.isFile()) {
			throw new Error(`SQLite 伴生文件 ${suffix} 必须是普通文件，拒绝软链：${sidecarPath}`);
		}
		if (allowedRootReal) {
			const sidecarReal = await realpath(sidecarPath);
			if (!isPathInsideOrEqual(allowedRootReal, sidecarReal)) {
				throw new Error(`SQLite 伴生文件 ${suffix} 越出了允许的根目录：${sidecarPath}`);
			}
		}
	}
}

export interface CreateConsistentCollapsedSqliteSnapshotResult {
	stagingDbPath: string;
	totalPages: number;
	quickCheckPassed: true;
}

export async function createConsistentCollapsedSqliteSnapshot(input: {
	sourceDbPath: string;
	stagingDbPath: string;
	allowedSourceRootDirectoryPath?: string;
}): Promise<CreateConsistentCollapsedSqliteSnapshotResult> {
	const resolvedSourceDbPath = resolve(input.sourceDbPath);
	const resolvedStagingDbPath = resolve(input.stagingDbPath);
	await assertSourceDatabaseAndSidecarsAreSafe({
		sourceDbPath: resolvedSourceDbPath,
		allowedRootDirectoryPath: input.allowedSourceRootDirectoryPath,
	});
	await mkdir(dirname(resolvedStagingDbPath), { recursive: true, mode: 0o700 });
	const pendingPath = `${resolvedStagingDbPath}.${randomUUID()}.pending-write`;
	const sourceDb = new Database(resolvedSourceDbPath, { readonly: true, fileMustExist: true });
	let totalPages = 0;
	try {
		const metadata = await sourceDb.backup(pendingPath);
		totalPages = metadata.totalPages;
	} catch (error) {
		await rm(pendingPath, { force: true }).catch(() => undefined);
		await rm(`${pendingPath}-wal`, { force: true }).catch(() => undefined);
		await rm(`${pendingPath}-shm`, { force: true }).catch(() => undefined);
		throw error;
	} finally {
		sourceDb.close();
	}

	const stagingDb = new Database(pendingPath, { fileMustExist: true });
	try {
		stagingDb.pragma("wal_checkpoint(TRUNCATE)");
		stagingDb.pragma("journal_mode = DELETE");
		const checkRows = stagingDb.pragma("quick_check") as Array<{ quick_check?: string }>;
		const checkOk =
			Array.isArray(checkRows) &&
			checkRows.length === 1 &&
			String(checkRows[0]?.quick_check ?? "").toLowerCase() === "ok";
		if (!checkOk) {
			throw new Error(`SQLite 一致性快照 quick_check 失败：${JSON.stringify(checkRows)}`);
		}
	} catch (error) {
		stagingDb.close();
		await rm(pendingPath, { force: true }).catch(() => undefined);
		await rm(`${pendingPath}-wal`, { force: true }).catch(() => undefined);
		await rm(`${pendingPath}-shm`, { force: true }).catch(() => undefined);
		throw error;
	}
	stagingDb.close();

	// 清理暂存副本可能残留的 -wal / -shm 并原子落位到目标路径。
	await rm(`${pendingPath}-wal`, { force: true }).catch(() => undefined);
	await rm(`${pendingPath}-shm`, { force: true }).catch(() => undefined);
	await rm(`${resolvedStagingDbPath}-wal`, { force: true }).catch(() => undefined);
	await rm(`${resolvedStagingDbPath}-shm`, { force: true }).catch(() => undefined);
	await rename(pendingPath, resolvedStagingDbPath);

	return {
		stagingDbPath: resolvedStagingDbPath,
		totalPages,
		quickCheckPassed: true,
	};
}
