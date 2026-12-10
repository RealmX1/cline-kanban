import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";

// 进程内互斥表：防止同进程二次打开/关闭同一 SQLite 锁文件触发 POSIX fcntl 同进程释放锁语义。
const activeInProcessSqliteLockPaths = new Set<string>();

function isSqliteLockContentionError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = (error as { code?: unknown }).code;
	return (
		typeof code === "string" &&
		(code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || code.startsWith("SQLITE_BUSY_"))
	);
}

/**
 * 基于 OS 内核文件锁（SQLite BEGIN IMMEDIATE 持久锁库，从不删除或改名）的跨进程非阻塞互斥锁。
 * 崩溃或 SIGKILL 时由内核原子释放，消除目录锁 PID 复用与双回收竞态。
 */
export async function acquireSqliteKernelLock(
	lockDatabasePath: string,
): Promise<{ acquired: true; release: () => Promise<void> } | { acquired: false; lockDatabasePath: string }> {
	const canonicalPath = resolve(lockDatabasePath);
	await mkdir(dirname(canonicalPath), { recursive: true });

	if (activeInProcessSqliteLockPaths.has(canonicalPath)) {
		return { acquired: false, lockDatabasePath: canonicalPath };
	}

	activeInProcessSqliteLockPaths.add(canonicalPath);
	let database: Database.Database | null = null;
	try {
		database = new Database(canonicalPath, { timeout: 0 });
		database.pragma("busy_timeout = 0");
		database.exec("BEGIN IMMEDIATE");
	} catch (error) {
		if (database) {
			try {
				if (database.inTransaction) database.exec("ROLLBACK");
			} catch {
				// 忽略未开事务回滚错误
			}
			try {
				database.close();
			} catch {
				// 忽略关闭错误
			}
		}
		activeInProcessSqliteLockPaths.delete(canonicalPath);
		if (isSqliteLockContentionError(error)) {
			return { acquired: false, lockDatabasePath: canonicalPath };
		}
		throw error;
	}

	let released = false;
	return {
		acquired: true,
		release: async () => {
			if (released) return;
			released = true;
			try {
				if (database?.inTransaction) database.exec("ROLLBACK");
			} catch {
				// 忽略回滚错误
			}
			try {
				database?.close();
			} finally {
				activeInProcessSqliteLockPaths.delete(canonicalPath);
			}
		},
	};
}
