import { on } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	InterWorkUnitRelationLedgerDatabaseWorkerClient,
	InterWorkUnitRelationLedgerUnavailableError,
} from "../../../src/inter-work-unit-relation-ledger/inter-work-unit-relation-ledger-database-worker-client";
import { createTempDir } from "../../utilities/temp-dir";

let fixture: ReturnType<typeof createTempDir>;
let databasePath: string;
let first: InterWorkUnitRelationLedgerDatabaseWorkerClient;
let second: InterWorkUnitRelationLedgerDatabaseWorkerClient;

beforeEach(() => {
	fixture = createTempDir("ledger-worker-startup-");
	vi.stubEnv("HOME", fixture.path);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", fixture.path);
	databasePath = join(fixture.path, "inter-work-unit-relation-ledger.sqlite");
	first = new InterWorkUnitRelationLedgerDatabaseWorkerClient(fixture.path);
	second = new InterWorkUnitRelationLedgerDatabaseWorkerClient(fixture.path);
});

afterEach(async () => {
	await Promise.all([first.close(), second.close()]);
	vi.unstubAllEnvs();
	fixture.cleanup();
});

describe("关系账本线程启动", () => {
	it("两个线程能同时首次打开同一个不存在的库", async () => {
		expect(await Promise.all([first.listCommittedEvents({}), second.listCommittedEvents({})])).toEqual([[], []]);
	});

	it.each(["SQLITE_BUSY", "SQLITE_BUSY_RECOVERY"])(
		"切换 WAL 遇到 %s，锁释放后完成初始化",
		async (busyCode) => {
			const blocker = new Database(databasePath);
			let worker: Worker | undefined;
			try {
				// 保持回滚日志模式，允许读取 user_version，但抢占切换 WAL 所需的写锁。
				blocker.exec("BEGIN IMMEDIATE");
				worker = new Worker(
					new URL(
						"../../../src/inter-work-unit-relation-ledger/inter-work-unit-relation-ledger-database-worker.mjs",
						import.meta.url,
					),
					{
						workerData: { directory: fixture.path, busyCode },
						execArgv: ["--import", new URL("./observe-wal-lock-contention.mjs", import.meta.url).href],
					},
				);
				worker.postMessage({ requestId: "close", command: "close" });
				for await (const [message] of on(worker, "message", { signal: AbortSignal.timeout(20_000) })) {
					if (message.busyCode === busyCode) blocker.exec("ROLLBACK");
					if (message.requestId === "close") {
						expect(message.result).toBe(true);
						break;
					}
				}
				expect(blocker.inTransaction).toBe(false);
				expect(blocker.pragma("journal_mode", { simple: true })).toBe("wal");
				expect(blocker.pragma("user_version", { simple: true })).toBe(1);
			} finally {
				blocker.close();
				await worker?.terminate();
			}
		},
		30_000,
	);

	it("线程错误跨线程传递时只剩 SQLite 错误码，所有在途请求仍收到带码的账本不可用说明", async () => {
		// better-sqlite3 的 SqliteError 在 Node 22 的 worker error 事件里只有 code，没有 message。
		writeFileSync(databasePath, "this is not a SQLite database");
		const results = await Promise.allSettled([first.listCommittedEvents({}), first.listCommittedEvents({})]);
		for (const result of results) {
			expect(result.status).toBe("rejected");
			if (result.status === "rejected") {
				expect(result.reason).toBeInstanceOf(InterWorkUnitRelationLedgerUnavailableError);
				expect(result.reason.message).toContain("SQLITE_NOTADB");
				expect(result.reason.ledgerUnavailableReason).toContain("SQLITE_NOTADB");
			}
		}
	});
});
