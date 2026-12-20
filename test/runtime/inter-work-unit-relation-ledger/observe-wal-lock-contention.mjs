import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

// 只在测试线程里拦截第一次真实的 WAL 锁冲突。通知持锁方后，模拟 SQLite 在恢复索引时返回的扩展忙码。
const pragma = Database.prototype.pragma;
Database.prototype.pragma = function (source, options) {
	try {
		return pragma.call(this, source, options);
	} catch (error) {
		if (source !== "journal_mode = WAL" || error.code !== "SQLITE_BUSY") throw error;
		Database.prototype.pragma = pragma;
		parentPort.postMessage({ busyCode: workerData.busyCode });
		throw new Database.SqliteError(error.message, workerData.busyCode);
	}
};
