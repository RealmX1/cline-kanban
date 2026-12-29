import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { CockpitCollectionBusy, cockpitProgressPath, collectConfirmedCockpitRecords } from "./kanban-host-access";
import {
	createRecordsStorage,
	ensureRecordsRoot,
	fileExists,
	type RecordsStorage,
	readJsonFileIfPresent,
	resolveUserIntentRecordsRootDirectory,
	withRecordsFileLock,
	writeJsonFileAtomic,
} from "./records-storage";

const progressSchema = z
	.object({
		v: z.literal(1),
		status: z.enum(["caught_up", "busy", "blocked"]),
		checkedAt: z.string().datetime(),
	})
	.strict();

/** 只读最终状态。不能因进度文件不可用而影响独立的会话转录收录。 */
export async function readCockpitProgress(storage: RecordsStorage) {
	try {
		const path = cockpitProgressPath(storage);
		if (!(await fileExists(path))) return null;
		return progressSchema.parse(await readJsonFileIfPresent(path));
	} catch {
		return { status: "unreadable" as const };
	}
}

/** 同一运行时只跑一个补读。处理中又收到通知时，读完本轮再看一次末尾。 */
export function createCockpitBackfill(warn: (message: string) => void) {
	const storage = createRecordsStorage(resolveUserIntentRecordsRootDirectory());
	// 当前操作拿不到写锁时，交给可被停机打断的退避，避免占用其他收录器的等待预算。
	storage.withFileLock = (path, operation) => withRecordsFileLock(path, operation, { acquireTimeoutMs: 100 });
	const shutdown = new AbortController();
	const stopped = () => shutdown.signal.aborted;
	let requested = false;
	let running: Promise<void> | undefined;
	async function progress(status: z.infer<typeof progressSchema>["status"]) {
		try {
			await ensureRecordsRoot(storage);
			await writeJsonFileAtomic(
				cockpitProgressPath(storage),
				{
					v: 1,
					status,
					checkedAt: storage.now().toISOString(),
				},
				storage.rootDirectory,
			);
		} catch {
			warn("无法保存驾驶舱补读状态。");
		}
	}
	async function drain() {
		let backoff = 0;
		try {
			while (requested && !stopped()) {
				requested = false;
				try {
					const report = await collectConfirmedCockpitRecords(storage, stopped, () =>
						warn("驾驶舱有本人记录因提交时缺少所属实例未收录。"),
					);
					if (report.caughtUp) {
						const processed =
							report.collected + report.duplicate + report.ignored + report.filtered + report.missing_instance;
						const last = processed ? null : await readCockpitProgress(storage);
						if (processed || backoff || (last && last.status !== "caught_up")) await progress("caught_up");
					}
					backoff = 0;
				} catch (error) {
					if (stopped()) return;
					if (error instanceof CockpitCollectionBusy) {
						if (!backoff) {
							warn(error.message);
							await progress("busy");
						}
						backoff = Math.min(30000, backoff ? backoff * 2 : 250);
						await delay(backoff, undefined, { signal: shutdown.signal }).catch(() => {});
						requested = true;
						continue;
					}
					await progress("blocked");
					warn(error instanceof Error ? error.message : "驾驶舱本人记录补读已暂停。");
				}
			}
		} finally {
			running = undefined;
		}
	}
	return {
		request() {
			if (stopped()) return;
			requested = true;
			running ??= drain();
		},
		async idle() {
			await running;
		},
		async stop() {
			shutdown.abort();
			await running;
		},
	};
}
